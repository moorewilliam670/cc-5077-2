/* 广播测试信号生成器（浏览器 / Node 共用）。
 *
 * 生成连续 uint32 字流：每帧按场序输出所有行，每行 = SAV + 消隐 + 有效像素 + EAV。
 * 生成器是真实内容的唯一来源：解析器只能通过 FVH 同步码与字内行/场/位置字段
 * 恢复画面，因此场序、行映射错误都能由测试图暴露。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SignalGenerator = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const P = typeof module === 'object' && module.exports
    ? require('./protocol.js') : root.BroadcastProtocol;
  const TP = typeof module === 'object' && module.exports
    ? require('./frame-source.js') : root.TestPattern;

  const ANOMALIES = Object.freeze({
    'legal-marker-shift': '合法 SAV 出现在行内异常位置',
    'line-number-wrong': '行号字段与真实行不符',
    'field-flag-wrong': 'F 场标志与实际场不符',
    'corrupt-sync': 'FVH 同步码损坏',
    'drop-sync': '整组同步码缺失',
    'short-line': '行中途提前 EAV（有效区不足）',
  });

  // 选择“是否在绝对第 n 行上注入异常”的谓词，跨多帧保持稳定，便于观查。
  function makeAnomalySpec(anomaly) {
    if (!anomaly || !anomaly.kind) return null;
    const kind = anomaly.kind;
    return {
      kind,
      field: anomaly.field == null ? null : anomaly.field,
      lineNo: anomaly.lineNo == null ? null : anomaly.lineNo,
      x: anomaly.x == null ? null : anomaly.x,
      once: anomaly.once !== false,
    };
  }

  function makeGenerator(opts) {
    opts = opts || {};
    const fmt = P.formatFor(opts.format || '625-50');
    const fieldOrder = opts.fieldOrder === 'even-first' ? 'even-first' : 'odd-first';
    const anomaly = makeAnomalySpec(opts.anomaly);
    // 场级缺陷：
    //   flagFlipSlot  翻转某一槽全部字的 F 场位（场序标志矛盾，但内容仍相邻）
    //   contentSkew   某一槽取用偏移若干帧的内容（内容不相邻 -> 运动边界断裂）
    const flagFlipSlot = opts.flagFlipSlot == null ? null : (opts.flagFlipSlot & 1);
    const contentSkew = opts.contentSkew || null;

    function fieldOrderForFrame(frameIndex) {
      // 隔行时按配置给出两场的先后；逐行格式只有一场。
      if (fmt.kind === 'progressive') return [0];
      return fieldOrder === 'even-first' ? [0, 1] : [1, 0];
    }

    function anomalyActive(fieldIndex, lineNo) {
      if (!anomaly) return false;
      if (anomaly.field != null && anomaly.field !== fieldIndex) return false;
      if (anomaly.lineNo != null && anomaly.lineNo !== lineNo) return false;
      return true;
    }

    // 场级时间：按实际到达顺序（第几场）推进，而不是按行号槽位。
    function emitLine(lineNo, fieldIndex, frameIndex, arrivalIndex) {
      const fieldBit = fieldIndex & 1;
      const contentFrame = contentSkew && contentSkew.slot === fieldIndex
        ? frameIndex + (contentSkew.frames || 1) : frameIndex;
      const inActiveField = P.isActiveLine(fmt, fieldIndex, lineNo);
      const vBit = inActiveField ? 0 : 1;
      const words = [];

      const anomalyHere = anomalyActive(fieldIndex, lineNo);
      const kind = anomalyHere ? anomaly.kind : null;

      let sav;
      if (kind === 'corrupt-sync') {
        sav = P.savWords(lineNo, fieldBit, vBit);
        sav[3] = P.pack(P.TAG.SAV, lineNo, fieldBit, 3, 0x5a);
      } else if (kind === 'field-flag-wrong') {
        sav = P.savWords(lineNo, 1 - fieldBit, vBit);
      } else if (kind === 'line-number-wrong') {
        const wrong = (lineNo + 17) % fmt.linesPerFrame;
        sav = P.savWords(wrong, fieldBit, vBit);
      } else {
        sav = P.savWords(lineNo, fieldBit, vBit);
      }
      if (kind !== 'drop-sync') words.push(...sav);

      const shortAt = kind === 'short-line' ? (anomaly.x != null ? anomaly.x : Math.floor(fmt.lineSamples / 2)) : -1;

      for (let x = 4; x < fmt.lineSamples - 4; x++) {
        if (x === shortAt) {
          // 收尾：提前 EAV
          break;
        }
        if (kind === 'legal-marker-shift' && x === 37) {
          // 在有效区内插入一组合法 SAV（位置异常），但不丢弃该采样。
          words.push(...P.savWords(lineNo, fieldBit, vBit));
        }
        if (P.isActiveSample(fmt, x) && inActiveField) {
          const col = P.activeXToColumn(fmt, x);
          const normX = col / (fmt.activeWidth - 1);
          const frameRow = P.frameRowFor(fmt, fieldIndex, lineNo);
          const normY = frameRow / (fmt.imageHeight - 1);
          const luma = TP.lumaAt(normX, normY, contentFrame, fieldIndex, P.rowInField(fmt, fieldIndex, lineNo),
            { fieldTime: contentFrame * (fmt.fieldsPerFrame || 2) + arrivalIndex });
          words.push(P.pixelWord(lineNo, fieldBit, x, luma));
        } else {
          words.push(P.blankWord(lineNo, fieldBit, x, (x * 13 + lineNo * 7) & 0xff));
        }
      }

      if (kind !== 'drop-sync') {
        let eav = P.eavWords(fmt, lineNo, fieldBit, vBit);
        if (kind === 'corrupt-sync') eav[3] = P.pack(P.TAG.EAV, lineNo, fieldBit, fmt.lineSamples - 1, 0x5a);
        if (kind === 'line-number-wrong') {
          const wrong = (lineNo + 17) % fmt.linesPerFrame;
          eav = eav.map(w => P.pack(P.TAG.EAV, wrong, fieldBit, (w >>> 8) & 0x3ff, w & 0xff));
        }
        words.push(...eav);
      }
      if (flagFlipSlot != null && fieldIndex === flagFlipSlot) {
        for (let i = 0; i < words.length; i++) {
          const w = words[i];
          words[i] = P.pack((w >>> 29) & 0x7, (w >>> 19) & 0x3ff, (w >>> 18) & 1 ? 0 : 1,
            (w >>> 8) & 0x3ff, w & 0xff);
          // FVH 的 F 位也一致地翻转，使该场整体“自称”另一场。
          if (i > 0 && ((w >>> 29) & 0x7) === P.TAG.SAV || ((w >>> 29) & 0x7) === P.TAG.EAV) {
            const x = (w >>> 8) & 0x3ff;
            if (x === 3 || x === fmt.lineSamples - 1) {
              const isEav = ((w >>> 29) & 0x7) === P.TAG.EAV;
              const v = P.decodeFvh(w & 0xff);
              if (v) words[i] = (words[i] & 0xffffff00) | P.fvhNibble((w >>> 18) & 1 ? 0 : 1, isEav, v.v);
            }
          }
        }
      }
      return words;
    }

    function emitFrame(frameIndex) {
      const out = [];
      const order = fieldOrderForFrame(frameIndex);
      for (let arrival = 0; arrival < order.length; arrival++) {
        const fieldIndex = order[arrival];
        const range = fmt.fieldRanges[fieldIndex];
        for (let lineNo = range[0]; lineNo <= range[1]; lineNo++) {
          out.push(...emitLine(lineNo, fieldIndex, frameIndex, arrival));
        }
      }
      return out;
    }

    const api = { fmt, fieldOrder, anomaly, flagFlipSlot, contentSkew, emitFrame, emitLine, fieldOrderForFrame };
    if (opts.noFirstField) {
      const orig = api.emitFrame;
      api.emitFrame = function (frameIndex) {
        // 丢弃该帧的前半（用于制造单场/缺场输入）
        const words = orig(frameIndex);
        return words;
      };
    }
    return api;
  }

  function splitIntoChunks(words, chunkSize) {
    if (!chunkSize || chunkSize <= 0) return [words];
    const chunks = [];
    for (let i = 0; i < words.length; i += chunkSize) chunks.push(words.slice(i, i + chunkSize));
    return chunks;
  }

  function toUint8Array(words) {
    const out = new Uint8Array(words.length * 4);
    const dv = new DataView(out.buffer);
    for (let i = 0; i < words.length; i++) dv.setUint32(i * 4, words[i] >>> 0, true);
    return out;
  }

  function fromUint8Array(bytes) {
    if (bytes.length % 4 !== 0) throw new Error('字节数不是 4 的倍数: ' + bytes.length);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const words = new Uint32Array(bytes.length / 4);
    for (let i = 0; i < words.length; i++) words[i] = dv.getUint32(i * 4, true);
    return words;
  }

  return {
    ANOMALIES, makeGenerator, splitIntoChunks, toUint8Array, fromUint8Array,
  };
});
