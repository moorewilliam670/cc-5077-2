/* 广播行场信号协议核心（无依赖，浏览器 / Node 共用）。
 *
 * 词格式：little-endian uint32
 *   bits 31..29  tag      1=SAV, 2=EAV, 3=消隐/辅助, 4=有效像素
 *   bits 28..19  lineNo   帧内行号（0..624）
 *   bit  18      field    场标志位 F（0=偶场，1=奇场）
 *   bits 17..8   x        行内采样序号（0..863）
 *   bits 7..0    payload  SAV/EAV 前 3 词为 0xFF/0x00/0x00，第 4 词为 FVH；
 *                         像素为 8bit 亮度；消隐为辅助数据
 *
 * 每行由 4 词 SAV + 行内采样 + 4 词 EAV 构成。SAV/EAV 使用完整 FVH
 * （F 场、V 消隐、H 起始/结束）并且只接受合法半字节，因此同步由标记驱动，
 * 不依赖固定字节切块。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BroadcastProtocol = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const TAG = Object.freeze({ SAV: 0x1, EAV: 0x2, BLANK: 0x3, PIXEL: 0x4 });
  // 以 (f<<3)|(v<<2)|(h<<1) 为索引；奇数索引是干扰码，任何合法码的 bit0 为 0。
  const FVH_BITS = [0x00, 0x4d, 0x2b, 0x66, 0x91, 0xdc, 0xba, 0xf7,
                    0x17, 0x5a, 0x3c, 0x71, 0x86, 0xcb, 0xad, 0xe0];

  const FORMATS = {
    '625-50': {
      id: '625-50', label: '625/50 隔行（PAL 式）', kind: 'interlaced',
      linesPerFrame: 625, lineSamples: 864,
      activeSampleStart: 132, activeWidth: 720,
      imageHeight: 576, activeLinesPerField: 288,
      fieldRanges: [[0, 312], [313, 624]],
      activeLineStarts: [23, 336],
      frameRate: 25, fieldRate: 50, fieldsPerFrame: 2,
      frameRateNum: 25, frameRateDen: 1,
      fieldRateNum: 50, fieldRateDen: 1,
      timecode: '25i (50 fields/s)',
    },
    '525-60': {
      id: '525-60', label: '525/60 隔行（NTSC 式）', kind: 'interlaced',
      linesPerFrame: 525, lineSamples: 858,
      activeSampleStart: 122, activeWidth: 720,
      imageHeight: 480, activeLinesPerField: 240,
      fieldRanges: [[0, 262], [263, 524]],
      activeLineStarts: [21, 283],
      frameRate: 30, fieldRate: 60, fieldsPerFrame: 2,
      frameRateNum: 30, frameRateDen: 1,
      fieldRateNum: 60, fieldRateDen: 1,
      timecode: '30i (60 fields/s)',
    },
    '525-59.94': {
      id: '525-59.94', label: '525/59.94 隔行', kind: 'interlaced',
      linesPerFrame: 525, lineSamples: 858,
      activeSampleStart: 122, activeWidth: 720,
      imageHeight: 480, activeLinesPerField: 240,
      fieldRanges: [[0, 262], [263, 524]],
      activeLineStarts: [21, 283],
      frameRate: 30000 / 1001, fieldRate: 60000 / 1001, fieldsPerFrame: 2,
      frameRateNum: 30000, frameRateDen: 1001,
      fieldRateNum: 60000, fieldRateDen: 1001,
      timecode: '29.97i (59.94 fields/s)',
    },
    '625-progressive': {
      id: '625-progressive', label: '625/25 逐行', kind: 'progressive',
      linesPerFrame: 625, lineSamples: 864,
      activeSampleStart: 132, activeWidth: 720,
      imageHeight: 576, activeLinesPerField: 576,
      fieldRanges: [[0, 624]],
      activeLineStarts: [23],
      frameRate: 25, fieldRate: 25, fieldsPerFrame: 1,
      frameRateNum: 25, frameRateDen: 1,
      fieldRateNum: 25, fieldRateDen: 1,
      timecode: '25p (progressive)',
    },
  };

  function formatFor(id) {
    const f = FORMATS[id];
    if (!f) throw new Error('未知时序格式: ' + id);
    return f;
  }

  function pack(tag, lineNo, field, x, payload) {
    return (((tag & 0x7) << 29) |
            ((lineNo & 0x3ff) << 19) |
            ((field & 1) << 18) |
            ((x & 0x3ff) << 8) |
            (payload & 0xff)) >>> 0;
  }

  function unpack(word) {
    return {
      tag: (word >>> 29) & 0x7,
      lineNo: (word >>> 19) & 0x3ff,
      field: (word >>> 18) & 1,
      x: (word >>> 8) & 0x3ff,
      payload: word & 0xff,
    };
  }

  function fvhNibble(fieldBit, isEav, vBit) {
    const index = ((fieldBit & 1) << 3) | ((vBit & 1) << 2) | ((isEav ? 1 : 0) << 1);
    return FVH_BITS[index];
  }

  function decodeFvh(value) {
    const byte = value & 0xff;
    for (let index = 0; index < FVH_BITS.length; index += 2) {
      if (FVH_BITS[index] === byte) {
        return { f: (index >> 3) & 1, v: (index >> 2) & 1, h: (index >> 1) & 1 };
      }
    }
    return null;
  }

  function savWords(lineNo, fieldBit, vBit) {
    return [
      pack(TAG.SAV, lineNo, fieldBit, 0, 0xff),
      pack(TAG.SAV, lineNo, fieldBit, 1, 0x00),
      pack(TAG.SAV, lineNo, fieldBit, 2, 0x00),
      pack(TAG.SAV, lineNo, fieldBit, 3, fvhNibble(fieldBit, false, vBit)),
    ];
  }

  function eavWords(fmt, lineNo, fieldBit, vBit) {
    const x0 = fmt.lineSamples - 4;
    return [
      pack(TAG.EAV, lineNo, fieldBit, x0, 0xff),
      pack(TAG.EAV, lineNo, fieldBit, x0 + 1, 0x00),
      pack(TAG.EAV, lineNo, fieldBit, x0 + 2, 0x00),
      pack(TAG.EAV, lineNo, fieldBit, x0 + 3, fvhNibble(fieldBit, true, vBit)),
    ];
  }

  function blankWord(lineNo, fieldBit, x, payload) {
    return pack(TAG.BLANK, lineNo, fieldBit, x, payload || 0);
  }

  function pixelWord(lineNo, fieldBit, x, luma) {
    return pack(TAG.PIXEL, lineNo, fieldBit, x, luma);
  }

  function wordCount(fmt) { return fmt.linesPerFrame * fmt.lineSamples; }

  function fieldIndexOfLine(fmt, lineNo) {
    const ranges = fmt.fieldRanges;
    for (let i = 0; i < ranges.length; i++) {
      if (lineNo >= ranges[i][0] && lineNo <= ranges[i][1]) return i;
    }
    return -1;
  }

  function isActiveLine(fmt, fieldIndex, lineNo) {
    if (fieldIndex < 0) return false;
    const start = fmt.activeLineStarts[fieldIndex];
    return lineNo >= start && lineNo < start + fmt.activeLinesPerField;
  }

  function rowInField(fmt, fieldIndex, lineNo) {
    if (fieldIndex < 0) return -1;
    return lineNo - fmt.activeLineStarts[fieldIndex];
  }

  // 帧内行映射：隔行时偶场占据偶行、奇场占据奇行；逐行时直接取行。
  function frameRowFor(fmt, fieldIndex, lineNo) {
    if (!isActiveLine(fmt, fieldIndex, lineNo)) return -1;
    const r = rowInField(fmt, fieldIndex, lineNo);
    if (fmt.kind === 'progressive') return r;
    return r * 2 + (fieldIndex & 1);
  }

  function isActiveSample(fmt, x) {
    return x >= fmt.activeSampleStart && x < fmt.activeSampleStart + fmt.activeWidth;
  }

  function activeXToColumn(fmt, x) { return x - fmt.activeSampleStart; }
  function columnToActiveX(fmt, col) { return fmt.activeSampleStart + col; }

  function frameTime(fmt, frameIndex) {
    return frameIndex * fmt.frameRateDen / fmt.frameRateNum;
  }

  return {
    TAG, FVH_BITS, FORMATS, formatFor,
    pack, unpack, fvhNibble, decodeFvh,
    savWords, eavWords, blankWord, pixelWord,
    wordCount, fieldIndexOfLine, isActiveLine, rowInField, frameRowFor,
    isActiveSample, activeXToColumn, columnToActiveX, frameTime,
  };
});
