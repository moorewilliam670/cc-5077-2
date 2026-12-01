#!/usr/bin/env node
/* 同步状态分层的契约测试与重构差分证据。
 *
 * 覆盖：
 *   A. 层契约：各层工厂可独立装配；WordStream/Marker/LineLock/FieldLock/
 *      Publisher 的输入输出契约与未决状态（同步字未收齐不得确认）；
 *   B. 半行同步丢失片段：注入删除半行同步的片段，恢复后首场时间参考
 *      严格接续、不跳代，且恢复帧像素与干净信号同帧一致；
 *   C. 跨包标记 + 交错场号的前后差分：用重构前采集的
 *      test/evidence/golden-traces.json 逐场景比对像素序列指纹、
 *      字消费轨迹、统计与异常轨迹（等价性由这两类执行证据限定）；
 *   D. 旧入口兼容适配：FieldParser / parseBytes 与分层流水线结果一致，
 *      旧测试样例（CLI 同款场景）可运行到底；
 *   E. 契约不允许伪报：异常目录完整、状态快照与实际输出一致。
 *
 * 运行：node test/layers.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const P = require(path.join(ROOT, 'shared/protocol.js'));
const G = require(path.join(ROOT, 'shared/signal-generator.js'));
const ParserMod = require(path.join(ROOT, 'shared/parser.js'));
const {
  FieldParser, parseBytes, createRecoveryPipeline, ANOMALY_INFO, SYNC_PHASE, LAYERS,
} = ParserMod;

let passed = 0, failed = 0;
const failures = [];

function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; failures.push([name, e]); console.log('  FAIL ' + name + '\n       ' + e.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(expected) +
    '，实际 ' + JSON.stringify(actual));
}

function buildSignal(opts, frames) {
  const gen = G.makeGenerator(opts);
  let words = [];
  for (let f = 0; f < frames; f++) words = words.concat(gen.emitFrame(f));
  return { gen, words, bytes: G.toUint8Array(words) };
}

// 与 test/capture-evidence.js 完全相同的确定性分包调度。
const CHUNK_CYCLE = [1, 3, 7, 16, 333, 997, 4096];
const SPECIAL_CUT = 4 * 100 + 1;
function chunkPlan(total) {
  const sizes = [];
  let i = 0, k = 0;
  while (i < total) {
    let n = CHUNK_CYCLE[k++ % CHUNK_CYCLE.length];
    if (i === SPECIAL_CUT) n = 1;
    n = Math.min(n, total - i);
    sizes.push(n);
    i += n;
  }
  return sizes;
}

function replayWithTrace(ParserCtor, bytes, opts) {
  const parser = new ParserCtor(opts);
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
  return { parser, trace };
}

function fnv1a(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function frameSignature(f) {
  return {
    index: f.index, kind: f.kind, checksum: f.checksum,
    lumaHash: fnv1a(f.luma),
    lumaLen: f.luma.length,
    validCount: f.valid.reduce((a, b) => a + b, 0),
    validRows: f.validRows.reduce((a, b) => a + b, 0),
    timeMs: f.timeMs, timecode: f.timecode, timeNum: f.timeNum, timeDen: f.timeDen,
    fieldOrder: f.fieldOrder.slice(),
    fieldOrderConflict: !!f.fieldOrderConflict,
    conflictReason: f.conflictReason || null,
    chosenMapping: f.chosenMapping || null,
    pairings: f.pairings ? JSON.parse(JSON.stringify(f.pairings)) : null,
    issues: f.issues.slice(),
    fields: f.fields.map(x => ({
      slot: x.slot, flag: x.flag, expectedFlag: x.expectedFlag, flagMismatch: x.flagMismatch,
      lineCount: x.lineCount, expectedLines: x.expectedLines, activeLines: x.activeLines,
      expectedActiveLines: x.expectedActiveLines, completeness: x.completeness,
      firstLine: x.firstLine, lastLine: x.lastLine, orderJumps: x.orderJumps,
      activePixels: x.activePixels, blankSamples: x.blankSamples, arrivalSeq: x.arrivalSeq,
      issues: x.issues.slice(),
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
  };
}

function anomalySignature(a) {
  return {
    code: a.code, severity: a.severity, wordIndex: a.wordIndex,
    lineNo: a.lineNo, slot: a.slot, fieldBit: a.fieldBit, x: a.x,
  };
}

// 构造“丢失半行同步”片段：删除目标行 SAV 整组 + 其后 3 个采样词。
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
      const ok = [1, 2, 3].every(k => {
        const w = words[i + k];
        return ((w >>> 29) & 0x7) === P.TAG.SAV &&
          ((w >>> 19) & 0x3ff) === lineNo &&
          ((w >>> 18) & 1) === (slot & 1);
      });
      if (ok) { lineStart = i; break; }
    }
  }
  assert(lineStart >= 0, '未定位到目标行 SAV');
  const removeWords = 7;
  return words.slice(0, lineStart).concat(words.slice(lineStart + removeWords));
}

// ---------------------------------------------------------------------------
console.log('\n[A] 分层契约与未决状态');

test('五个层工厂都可独立装配且导出契约函数', () => {
  for (const name of ['createReporter', 'createWordStream', 'createSyncDetector',
    'createLineLock', 'createFieldLock', 'createFramePublisher']) {
    assertEqual(typeof LAYERS[name], 'function', name + ' 应为工厂函数');
  }
  const rep = LAYERS.createReporter({});
  assertEqual(typeof rep.record, 'function', 'reporter.record');
  assertEqual(typeof rep.snapshot, 'function', 'reporter.snapshot');
  const det = LAYERS.createSyncDetector({ protocol: P, format: P.formatFor('625-50') });
  assertEqual(typeof det.trySync, 'function', 'detector.trySync');
});

test('同步字未收齐时明确保留未决状态，不确认标记', () => {
  const fmt = P.formatFor('625-50');
  const det = LAYERS.createSyncDetector({ protocol: P, format: fmt });
  const sav = P.savWords(400, 1, 0);
  // 只给前 2 词：窗口不足 4，识别器必须返回 null（待确认）。
  assertEqual(det.trySync(sav.slice(0, 2).concat([0, 0]), 0), null, '2 词窗口不应成组');
  // 给齐 4 词但把第 4 词 FVH 改坏：仍是“结构同步组”，fvh=null 交由行层判异常。
  const bad = sav.slice(); bad[3] = P.pack(P.TAG.SAV, 400, 1, 3, 0x5a);
  const mark = det.trySync(bad, 0);
  assert(mark && mark.tag === P.TAG.SAV, '结构完整的组应识别');
  assertEqual(mark.fvh, null, '坏 FVH 必须解码为 null');
  // 完整合法组契约字段。
  const ok = det.trySync(sav, 0);
  assert(ok && ok.positionOk === true && ok.hOk === true && ok.fOk === true, '合法 SAV 契约');
  assertEqual(ok.lineNo, 400); assertEqual(ok.fieldBit, 1); assertEqual(ok.x0, 0);
});

test('WordStream 跨回调保留残量并在组边界分派（分包不决定边界）', () => {
  const fmt = P.formatFor('625-50');
  const det = LAYERS.createSyncDetector({ protocol: P, format: fmt });
  const events = [];
  const stream = LAYERS.createWordStream({
    detector: det,
    onSync: s => events.push(['sync', s.tag, s.lineNo]),
    onWord: w => events.push(['word', (w >>> 29) & 0x7]),
    reportTruncatedBytes: () => events.push(['trunc-bytes']),
  });
  const sig = P.savWords(7, 0, 1).concat([P.pixelWord(7, 0, 4, 123)]);
  // 第一次只推前 3 词（同步组被切断）：不应有任何事件，残量 3 词。
  stream.pushWords(sig.slice(0, 3));
  assertEqual(events.length, 0, '残组未收齐不得分派');
  assertEqual(stream.status().carryWords, 3, '保留 3 个尾词');
  assertEqual(stream.status().pendingMarker, true, '标记未决');
  // 第二次补第 4 个 SAV 词：拼接成完整组并分派；此时序列恰为 4 词，无尾词。
  stream.pushWords(sig.slice(3, 4));
  assertEqual(events.length, 1, '补齐组后应分派 1 个同步事件，实际 ' + events.length);
  assertEqual(events[0][0], 'sync');
  assertEqual(events[0][1], P.TAG.SAV);
  assertEqual(events[0][2], 7);
  assertEqual(stream.status().carryWords, 0, '组消费后无尾词');
  // 第三次推尾随像素词：单词不足探测窗口，进入尾词（契约上由 flush 交出）。
  stream.pushWords(sig.slice(4));
  assertEqual(events.length, 1, '单个普通词不触发同步探测');
  assertEqual(stream.status().carryWords, 1, '像素词保留为 1 个尾词');
  const rest = stream.flush();
  assertEqual(rest.length, 1, 'flush 返回 1 个尾词');
  events.push(['word', (rest[0] >>> 29) & 0x7]);
  assertEqual(events.length, 2, '尾词经门面路径分派为普通词');
  assertEqual(events[1][0], 'word');
  assertEqual(events[1][1], P.TAG.PIXEL);
});

test('syncLayerStatus 暴露 phase 与各层契约状态，且随推进迁移', () => {
  const { bytes } = buildSignal({ format: '625-50' }, 1);
  const p = new FieldParser({ format: '625-50' });
  const st0 = p.syncLayerStatus();
  assertEqual(st0.phase, SYNC_PHASE.IDLE, '空输入 idle');
  p.pushBytes(bytes.subarray(0, 1)); // 1 个残字节
  const st1 = p.syncLayerStatus();
  assertEqual(st1.phase, SYNC_PHASE.PENDING_MARKER, '残字节 -> pending-marker');
  assertEqual(st1.pending.byteRemain, 1);
  // 推到第一个 SAV 组之后（约 4 词 = 16 字节 + 残 1 字节合并）。
  p.pushBytes(bytes.subarray(1, 20));
  const st2 = p.syncLayerStatus();
  assert([SYNC_PHASE.MARKER_LOCKED, SYNC_PHASE.LINE_OPEN].includes(st2.phase),
    '收到标记后应 marker-locked/line-open，实际 ' + st2.phase);
  p.pushBytes(bytes.subarray(20));
  p.flush();
  const st3 = p.syncLayerStatus();
  assertEqual(p.getFrames().length, 1, '完整信号成 1 帧');
  assert(st3.publisher.framesEmitted === 1, '发布层计数');
});

test('行锁定与场锁定是独立状态：行层输出 LineRecord，场层才配对', () => {
  const pipeline = createRecoveryPipeline({ format: '625-50' });
  const records = [];
  const rep = LAYERS.createReporter({});
  const stats = { linesFinalized: 0 };
  const lineLock = LAYERS.createLineLock({
    protocol: P, format: P.formatFor('625-50'), reporter: rep,
    stats, onLineRecord: rec => records.push(rec),
  });
  const gen = G.makeGenerator({ format: '625-50' });
  const words = gen.emitFrame(0);
  const detector = LAYERS.createSyncDetector({ protocol: P, format: pipeline.fmt });
  const stream = LAYERS.createWordStream({
    detector,
    onSync: (s, w) => lineLock.handleSync(s, w),
    onWord: w => lineLock.feedWord(w),
  });
  stream.pushWords(words);
  const rest = stream.flush();
  for (const w of rest) lineLock.feedWord(w);
  lineLock.finishStream();
  // 未接 FieldLock 时，行层仍独立产出全部 LineRecord（一帧信号 = 两场各 313 行 = 625）。
  assertEqual(records.length, 625, '行层独立产出 625 条行记录，实际 ' + records.length);
  assert(records.every(r => typeof r.lineNo === 'number' && r.samples instanceof Uint8Array),
    'LineRecord 契约字段');
  assert(records.some(r => r.activePosition && r.validCount > 0), '含有效行记录');

  // 重新以真实接线跑整条流水线，确认两层解耦后仍产出完整帧。
  const p2 = createRecoveryPipeline({ format: '625-50' });
  p2.pushWords(words);
  p2.flush();
  assertEqual(p2.getFrames().length, 1, '625-50 一帧信号含两场 -> 1 帧');
  assertEqual(p2.getFrames()[0].validRows.reduce((a, b) => a + b, 0), 576, '576 有效行');
});

// ---------------------------------------------------------------------------
console.log('\n[B] 半行同步丢失与时间参考不跳代');

test('删除半行同步片段：恢复后时间接续、不跳代，恢复帧像素与干净同帧一致', () => {
  const clean = buildSignal({ format: '625-50' }, 3);
  const cutWords = cutHalfLineSync(clean.words, '625-50', 1, 400);
  const cutBytes = G.toUint8Array(cutWords);

  const pWhole = parseBytes(cutBytes, { format: '625-50' });
  const frames = pWhole.getFrames();
  assertEqual(frames.length, 3, '丢失片段仍应发布 3 帧（不丢时间代）');
  // 时间序列严格 0/40/80，恢复后首场（帧 #1）不得按行号重锚或跳代。
  assertEqual(frames.map(f => f.timeMs).join(','), '0,40,80', '时间参考跳代: ' +
    frames.map(f => f.timeMs).join(','));
  assertEqual(frames.map(f => f.index).join(','), '0,1,2', '帧序号连续');

  const fmt = P.formatFor('625-50');
  const targetDisplayRow = P.rowInField(fmt, 1, 400) * 2 + 1; // slot1 奇场占奇行
  const f0 = frames[0];
  let targetValidF0 = 0;
  for (let x = 0; x < f0.width; x++) if (f0.valid[targetDisplayRow * f0.width + x]) targetValidF0++;
  assertEqual(targetValidF0, 0, '被删半行同步的目标显示行应无有效像素');
  const f1 = frames[1];
  let targetValidF1 = 0;
  for (let x = 0; x < f1.width; x++) if (f1.valid[targetDisplayRow * f1.width + x]) targetValidF1++;
  assertEqual(targetValidF1, f1.width, '恢复后目标行应满宽');

  // 恢复后首场（片段内第 2 个发布帧 = 全局帧 1）像素必须与干净信号帧 1 完全一致。
  const cleanP = parseBytes(clean.bytes, { format: '625-50' });
  assertEqual(f1.checksum, cleanP.getFrames()[1].checksum, '恢复帧像素校验与干净同帧一致');
  assertEqual(frames[2].checksum, cleanP.getFrames()[2].checksum, '后续帧一致');

  // 异常轨迹必须如实记录半行丢失的后果（契约不允许伪报“无异常”）。
  const codes = pWhole.getStats().anomalyCounts;
  for (const code of ['orphan-data', 'eav-without-sav', 'line-order-jump',
    'incomplete-field', 'pixel-count-mismatch']) {
    assert(codes[code] > 0, '半行丢失应记录 ' + code);
  }

  // 极小分包（1/2/3 字节）重放结果与整段一致：跨包标记不改变边界。
  const pTiny = new FieldParser({ format: '625-50' });
  const sizes = [1, 2, 3, 1, 1, 3];
  let i = 0, k = 0;
  while (i < cutBytes.length) {
    const n = sizes[k++ % sizes.length];
    pTiny.pushBytes(cutBytes.subarray(i, i + n));
    i += n;
  }
  pTiny.flush();
  assertEqual(JSON.stringify(pTiny.getFrames().map(f => f.checksum)),
    JSON.stringify(frames.map(f => f.checksum)), '碎分包像素一致');
  assertEqual(pTiny.getFrames().map(f => f.timeMs).join(','), '0,40,80', '碎分包时间不跳代');
});

// ---------------------------------------------------------------------------
console.log('\n[C] 重构前后差分：像素序列 + 字消费轨迹等价证据');

const evidenceFile = path.join(ROOT, 'test', 'evidence', 'golden-traces.json');
const evidence = JSON.parse(fs.readFileSync(evidenceFile, 'utf8'));

for (const scenario of evidence.scenarios) {
  test('差分等价 [' + scenario.name + '] 像素序列/字轨迹/统计/异常与重构前一致', () => {
    // 重建该场景输入字节。
    let bytes;
    if (scenario.name.startsWith('half-line')) {
      const base = buildSignal({ format: '625-50' }, 3);
      bytes = G.toUint8Array(cutHalfLineSync(base.words, '625-50', 1, 400));
    } else if (scenario.name.startsWith('clean-625-50')) {
      bytes = buildSignal({ format: '625-50', fieldOrder: 'odd-first' }, 3).bytes;
    } else if (scenario.name.startsWith('conflict-skew')) {
      bytes = buildSignal({
        format: '625-50', flagFlipSlot: 0, contentSkew: { slot: 0, frames: 3 },
      }, 3).bytes;
    } else if (scenario.name.startsWith('clean-525')) {
      bytes = buildSignal({ format: '525-59.94', fieldOrder: 'even-first' }, 3).bytes;
    } else {
      throw new Error('未知证据场景: ' + scenario.name);
    }
    assertEqual(bytes.length, scenario.byteLength, '场景字节长度');

    const { parser, trace } = replayWithTrace(FieldParser, bytes, { format: scenario.format });

    // 1) 字消费轨迹逐推送步一致（分包调度、wordPos、残量、帧计数）。
    assertEqual(JSON.stringify(trace), JSON.stringify(scenario.wordTrace),
      '字消费轨迹不一致（首个差异步 ' + trace.findIndex((row, i) =>
        JSON.stringify(row) !== JSON.stringify(scenario.wordTrace[i])) + '）');
    assertEqual(trace.length, scenario.chunkSizes.length, '推送步数');

    // 2) 统计一致。
    const stats = parser.getStats();
    assertEqual(JSON.stringify(stats), JSON.stringify(scenario.stats), '统计不一致');

    // 3) 异常轨迹一致（含字位置与分类上下文）。
    const anomalies = parser.getAnomalies().map(anomalySignature);
    assertEqual(JSON.stringify(anomalies), JSON.stringify(scenario.anomalies),
      '异常轨迹不一致: 新=' + anomalies.length + ' 旧=' + scenario.anomalies.length);

    // 4) 像素序列指纹与帧契约逐字段一致。
    const sigs = parser.getFrames().map(frameSignature);
    assertEqual(sigs.length, scenario.pixelTrace.length, '帧数');
    for (let i = 0; i < sigs.length; i++) {
      const a = sigs[i], b = scenario.pixelTrace[i];
      assertEqual(a.checksum, b.checksum, '帧 ' + i + ' checksum');
      assertEqual(a.lumaHash, b.lumaHash, '帧 ' + i + ' luma 全量哈希');
      assertEqual(a.lumaLen, b.lumaLen, '帧 ' + i + ' luma 长度');
      assertEqual(a.validCount, b.validCount, '帧 ' + i + ' 有效样本数');
      assertEqual(a.validRows, b.validRows, '帧 ' + i + ' 有效行数');
      assertEqual(a.timeMs, b.timeMs, '帧 ' + i + ' timeMs');
      assertEqual(a.timecode, b.timecode, '帧 ' + i + ' timecode');
      assertEqual(JSON.stringify(a.fieldOrder), JSON.stringify(b.fieldOrder), '帧 ' + i + ' fieldOrder');
      assertEqual(a.kind, b.kind, '帧 ' + i + ' kind');
      assertEqual(a.fieldOrderConflict, b.fieldOrderConflict, '帧 ' + i + ' conflict 标志');
      assertEqual(a.conflictReason, b.conflictReason, '帧 ' + i + ' conflictReason');
      assertEqual(a.chosenMapping, b.chosenMapping, '帧 ' + i + ' chosenMapping');
      assertEqual(JSON.stringify(a.pairings), JSON.stringify(b.pairings), '帧 ' + i + ' pairings');
      assertEqual(JSON.stringify(a.issues), JSON.stringify(b.issues), '帧 ' + i + ' issues');
      assertEqual(JSON.stringify(a.fields), JSON.stringify(b.fields), '帧 ' + i + ' fields 摘要');
      assertEqual(JSON.stringify(a.diagnostics), JSON.stringify(b.diagnostics), '帧 ' + i + ' diagnostics');
    }
  });
}

// ---------------------------------------------------------------------------
console.log('\n[D] 旧入口兼容适配：旧样例运行到底');

test('parseBytes 旧入口与分层 createRecoveryPipeline 结果一致', () => {
  const { bytes, words } = buildSignal({
    format: '625-50', anomaly: { kind: 'line-number-wrong', field: 0, lineNo: 200 },
  }, 1);
  const legacy = parseBytes(bytes, { format: '625-50' });
  const pipe = createRecoveryPipeline({ format: '625-50' });
  pipe.pushWords(words);
  pipe.flush();
  assertEqual(JSON.stringify(legacy.getFrames().map(f => f.checksum)),
    JSON.stringify(pipe.getFrames().map(f => f.checksum)), '两种入口像素一致');
  assertEqual(legacy.getStats().anomalyCounts['line-number-mismatch'] > 0, true, '旧入口仍报行号矛盾');
});

test('CLI 旧样例场景（flag-flip + content-skew）经兼容入口运行到底', () => {
  const { bytes } = buildSignal({
    format: '625-50', flagFlipSlot: 0, contentSkew: { slot: 0, frames: 3 },
  }, 3);
  const p = new FieldParser({ format: '625-50' });
  for (let i = 0; i < bytes.length; i += 333) p.pushBytes(bytes.subarray(i, i + 333));
  p.flush();
  const unknown = p.getFrames().filter(f => f.kind === 'unknown-field');
  assert(unknown.length > 0, '应出现未知场');
  assert(p.getStats().anomalyCounts['motion-ambiguity'] > 0, '应记录运动歧义');
  // 旧脚本访问 parser.fmt / parser.frames 的兼容面仍然可用。
  assertEqual(p.fmt.id, '625-50');
  assert(p.frames.length >= 6, '帧记录保留在 parser.frames');
});

test('浏览器全局形态：UMD 导出 FieldParser 与 ParserLayers（静态核对加载契约）', () => {
  // Node 下 module.exports 即浏览器挂到 window 的同一 api 对象。
  assertEqual(typeof FieldParser, 'function');
  assertEqual(typeof ParserMod.createRecoveryPipeline, 'function');
  assertEqual(typeof ParserMod.LAYERS.createFramePublisher, 'function');
  // 面板 app.js 依赖的 window.FieldParser + ANOMALY_INFO 均在导出面。
  assert(ParserMod.ANOMALY_INFO && ParserMod.ANOMALY_INFO['misplaced-sav']);
});

// ---------------------------------------------------------------------------
console.log('\n[E] 契约不允许伪报');

test('全部异常码有中文说明与严重级，且证据中的异常码都在目录内', () => {
  for (const [code, info] of Object.entries(ANOMALY_INFO)) {
    assert(info.label && info.label !== code, code + ' 缺少说明');
    assert(info.severity === 'error' || info.severity === 'warning', code + ' 严重级非法');
  }
  for (const s of evidence.scenarios) {
    for (const a of s.anomalies) assert(ANOMALY_INFO[a.code], '证据异常码未入契约目录: ' + a.code);
  }
});

test('状态快照的 phase 与实际输出/统计自洽（不伪报锁定）', () => {
  const { bytes } = buildSignal({ format: '625-50' }, 1);
  const p = new FieldParser({ format: '625-50' });
  p.pushBytes(bytes);
  // 未 flush 时已有帧可能已在中途发布（配对完成即发布），但快照不得声称
  // 比实际更靠后的阶段：phase 必须是枚举内值。
  const st = p.syncLayerStatus();
  assert(Object.values(SYNC_PHASE).includes(st.phase), '非法 phase: ' + st.phase);
  p.flush();
  const stf = p.syncLayerStatus();
  assertEqual(stf.publisher.framesEmitted, p.getFrames().length, '发布计数与帧数一致');
  assertEqual(stf.field.queueLength, 0, 'flush 后配对队列必须排空');
  assertEqual(stf.line.lineOpen, false, 'flush 后不得残留打开行');
});

test('空输入与非 4 字节分片在分层下不崩溃且不误报截断', () => {
  const p = new FieldParser({ format: '625-50' });
  p.pushBytes(new Uint8Array(0));
  p.flush();
  assertEqual(p.getFrames().length, 0);
  const { bytes } = buildSignal({ format: '625-50' }, 1);
  const p2 = new FieldParser({ format: '625-50' });
  for (let i = 0; i < bytes.length; i += 3) p2.pushBytes(bytes.subarray(i, i + 3));
  p2.flush();
  assertEqual(p2.getFrames().length, 1, '3 字节分片仍成帧');
  assertEqual(p2.getStats().anomalyCounts['truncated-bytes'] || 0, 0, '不应误报截断');
});

// ---------------------------------------------------------------------------
console.log('\n==============================');
console.log('分层契约测试：通过 %d，失败 %d', passed, failed);
if (failed) {
  for (const [name, e] of failures) console.log('\nFAILED: ' + name + '\n  ' + e.stack);
  process.exitCode = 1;
}
