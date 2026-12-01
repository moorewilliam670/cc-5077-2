#!/usr/bin/env node
/* 重构前等价性证据采集（一次性工件，可重复运行）。
 *
 * 从 git 提交 de5ee60 抽取的旧版 shared/parser.js 加载到独立目录，
 * 对固定场景录制两类执行证据：
 *   1. pixelTrace  —— 每帧像素序列指纹（luma 全量 FNV-1a + valid 行数/校验）；
 *   2. wordTrace   —— 每次 push 的分包字节数、消费后 _wordPos、词缓冲余量，
 *                     以及最终统计与异常轨迹（含字位置）。
 *
 * 重构后的 test/layers.test.js 用同一批场景重放并逐字段比对本文件，
 * 保证“像素序列与字消费轨迹”双重等价；接口契约不允许伪报。
 *
 * 运行：node -I test/capture-evidence.js [old-parser-dir]
 * 默认旧解析器目录 /tmp/line-recovery-old（由采集前从 de5ee60 抽出）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OLD_DIR = process.argv[2] || '/tmp/line-recovery-old';

const P = require(path.join(ROOT, 'shared/protocol.js'));
const G = require(path.join(ROOT, 'shared/signal-generator.js'));
const Old = require(path.join(OLD_DIR, 'parser.js'));

function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

// 确定性分包调度：周期取 1,3,7,16,333,997,4096 字节，覆盖 1 字节片到
// 大分包；另在固定偏移插入一个 1 字节断点（落在同步组第 2 字）。
// 轨迹按紧凑数组记录：[bytes, wordPosAfter, carryWords, byteRemain, frames, wordPosDelta]。
const CHUNK_CYCLE = [1, 3, 7, 16, 333, 997, 4096];
const SPECIAL_CUT = 4 * 100 + 1;
function chunkPlan(total) {
  const sizes = [];
  let i = 0, k = 0;
  while (i < total) {
    let n = CHUNK_CYCLE[k++ % CHUNK_CYCLE.length];
    if (i === SPECIAL_CUT) n = 1; // 落在同步组第 2 字的固定断点
    n = Math.min(n, total - i);
    sizes.push(n);
    i += n;
  }
  return sizes;
}

function runScenario(name, bytes, opts) {
  const parser = new Old.FieldParser(opts);
  const trace = [];
  const sizes = chunkPlan(bytes.length);
  let off = 0;
  for (const n of sizes) {
    const before = parser._wordPos;
    parser.pushBytes(bytes.subarray(off, off + n));
    off += n;
    trace.push([
      n,
      parser._wordPos,
      parser._carry ? parser._carry.length : 0,
      parser._bytes ? parser._bytes.length : 0,
      parser.getFrames().length,
      parser._wordPos - before,
    ]);
  }
  parser.flush();

  const frames = parser.getFrames().map(f => ({
    index: f.index,
    kind: f.kind,
    checksum: f.checksum,
    lumaHash: fnv1a(f.luma),
    lumaLen: f.luma.length,
    validCount: f.valid.reduce((a, b) => a + b, 0),
    validRows: f.validRows.reduce((a, b) => a + b, 0),
    timeMs: f.timeMs,
    timecode: f.timecode,
    timeNum: f.timeNum,
    timeDen: f.timeDen,
    fieldOrder: f.fieldOrder.slice(),
    fieldOrderConflict: !!f.fieldOrderConflict,
    conflictReason: f.conflictReason || null,
    chosenMapping: f.chosenMapping || null,
    pairings: f.pairings ? JSON.parse(JSON.stringify(f.pairings)) : null,
    issues: f.issues.slice(),
    fields: f.fields.map(x => ({
      slot: x.slot, flag: x.flag, expectedFlag: x.expectedFlag,
      flagMismatch: x.flagMismatch, lineCount: x.lineCount,
      expectedLines: x.expectedLines, activeLines: x.activeLines,
      expectedActiveLines: x.expectedActiveLines, completeness: x.completeness,
      firstLine: x.firstLine, lastLine: x.lastLine, orderJumps: x.orderJumps,
      activePixels: x.activePixels, blankSamples: x.blankSamples,
      arrivalSeq: x.arrivalSeq, issues: x.issues.slice(),
    })),
    diagnostics: {
      fieldSlots: f.diagnostics.fieldSlots.slice(),
      flags: f.diagnostics.flags.slice(),
      expectedFlags: f.diagnostics.expectedFlags.slice(),
      lineCounts: f.diagnostics.lineCounts.slice(),
      completeness: f.diagnostics.completeness.slice(),
      seam: f.diagnostics.seam ? {
        cross: f.diagnostics.seam.cross, same: f.diagnostics.seam.same,
        score: f.diagnostics.seam.score, crossN: f.diagnostics.seam.crossN,
        sameN: f.diagnostics.seam.sameN,
      } : null,
    },
  }));

  const anomalies = parser.getAnomalies().map(a => ({
    code: a.code, severity: a.severity, wordIndex: a.wordIndex,
    lineNo: a.lineNo, slot: a.slot, fieldBit: a.fieldBit, x: a.x,
  }));

  return {
    name,
    format: opts.format,
    byteLength: bytes.length,
    chunkSizes: sizes,
    wordTrace: trace,
    stats: parser.getStats(),
    anomalies,
    pixelTrace: frames,
  };
}

// 构造“丢失半行同步”片段：删除目标行 SAV 整组及其后 3 个采样词，
// 使该行开头半行同步缺失；恢复后首场时间参考不得跳代。
function cutHalfLineSync(words, formatId, slot, lineNo) {
  const fmt = P.formatFor(formatId);
  let lineStart = -1;
  for (let i = 0; i + 4 < words.length; i++) {
    const w0 = words[i];
    const tag = (w0 >>> 29) & 0x7;
    const ln = (w0 >>> 19) & 0x3ff;
    const fb = (w0 >>> 18) & 1;
    const x0 = (w0 >>> 8) & 0x3ff;
    if (tag === P.TAG.SAV && ln === lineNo && fb === (slot & 1) && x0 === 0) {
      // 校验这是完整 SAV 组（后 3 词同标签同行号）
      const ok = [1, 2, 3].every(k => {
        const w = words[i + k];
        return ((w >>> 29) & 0x7) === P.TAG.SAV &&
          ((w >>> 19) & 0x3ff) === lineNo &&
          ((w >>> 18) & 1) === (slot & 1);
      });
      if (ok) { lineStart = i; break; }
    }
  }
  if (lineStart < 0) throw new Error('未定位到目标行 SAV: slot=' + slot + ' line=' + lineNo);
  const removeWords = 4 + 3; // SAV 4 词 + 后续 3 个采样
  return words.slice(0, lineStart).concat(words.slice(lineStart + removeWords));
}

function buildSignal(opts, frames) {
  const gen = G.makeGenerator(opts);
  let words = [];
  for (let f = 0; f < frames; f++) words = words.concat(gen.emitFrame(f));
  return { gen, words, bytes: G.toUint8Array(words) };
}

const scenarios = [];

{
  const { bytes } = buildSignal({ format: '625-50', fieldOrder: 'odd-first' }, 3);
  scenarios.push(runScenario('clean-625-50-odd-3frames', bytes, { format: '625-50' }));
}
{
  const { bytes } = buildSignal({
    format: '625-50', flagFlipSlot: 0, contentSkew: { slot: 0, frames: 3 },
  }, 3);
  scenarios.push(runScenario('conflict-skew-625-50-3frames', bytes, { format: '625-50' }));
}
{
  const { words } = buildSignal({ format: '625-50' }, 3);
  const cut = cutHalfLineSync(words, '625-50', 1, 400);
  const bytes = G.toUint8Array(cut);
  scenarios.push(runScenario('half-line-sync-loss-recovery', bytes, { format: '625-50' }));
}
{
  const { bytes } = buildSignal({ format: '525-59.94', fieldOrder: 'even-first' }, 3);
  scenarios.push(runScenario('clean-525-59.94-even-3frames', bytes, { format: '525-59.94' }));
}

const evidence = {
  version: 2,
  traceRow: ['bytes', 'wordPosAfter', 'carryWords', 'byteRemain', 'frames', 'wordPosDelta'],
  capturedAt: new Date().toISOString(),
  sourceCommit: 'de5ee60',
  oldParser: path.join(OLD_DIR, 'parser.js'),
  note: '重构前 FieldParser 的像素序列指纹与字消费轨迹；重构后 test/layers.test.js 逐场景比对。',
  scenarios,
};

const outDir = path.join(ROOT, 'test', 'evidence');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, 'golden-traces.json');
fs.writeFileSync(outFile, JSON.stringify(evidence) + '\n');
console.log('已写入 ' + outFile + ' (' + (fs.statSync(outFile).size / 1024).toFixed(0) + ' KiB)');
for (const s of scenarios) {
  console.log('  %s | 帧=%d 异常=%d 推送步=%d 分包=%d',
    s.name, s.pixelTrace.length, s.anomalies.length, s.wordTrace.length, s.chunkSizes.length);
}
