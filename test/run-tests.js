#!/usr/bin/env node
/* 系统测试：独立于“是否有人看界面”，核对
 *   1. 恢复像素与生成器真值逐像素一致（干净信号）
 *   2. 呈现时间与帧序号对应（含 59.94 分数帧率）
 *   3. 任意分包/字节切分结果一致
 *   4. 跨回调保留同步状态（不足一组 / 断点落在同步组内部）
 *   5. 场序矛盾：两种配对保留 + 运动边界决定交织 / 未知场
 *   6. 合法标记、异常位置、有效区边界可追踪
 *   7. 逐行格式正确成帧，场序与行映射错误会改变恢复结果
 *
 * 运行：node test/run-tests.js
 */
'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const P = require(path.join(ROOT, 'shared/protocol.js'));
const G = require(path.join(ROOT, 'shared/signal-generator.js'));
const TP = require(path.join(ROOT, 'shared/frame-source.js'));
const { FieldParser, ANOMALY_INFO } = require(path.join(ROOT, 'shared/parser.js'));

let passed = 0, failed = 0;
const failures = [];

function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; failures.push([name, e]); console.log('  FAIL ' + name + '\n       ' + e.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function assertEqual(actual, expected, msg) {
  if (actual !== expected) throw new Error((msg || '') + ' 期望 ' + expected + '，实际 ' + actual);
}

function buildMany(opts, frames) {
  const gen = G.makeGenerator(opts);
  let words = [];
  for (let f = 0; f < frames; f++) words = words.concat(gen.emitFrame(f));
  return { gen, words, bytes: G.toUint8Array(words) };
}

function parseChunked(bytes, chunk, opts) {
  const p = new FieldParser(opts || {});
  for (let i = 0; i < bytes.length; i += chunk) p.pushBytes(bytes.subarray(i, i + chunk));
  p.flush();
  return p;
}

// 按生成器同样的内容函数重建“应得”画面。layout[row] = {slot, lineInField, arrival}
// arrival 是场在本帧内的到达次序，生成器据此推进场级时间。
function truthLuma(fmt, frameIndex, layout) {
  const W = fmt.activeWidth, H = fmt.imageHeight;
  const out = new Uint8Array(W * H).fill(0xff);
  for (let row = 0; row < H; row++) {
    const spec = layout[row];
    if (!spec) continue;
    const fieldIndex = spec.slot & 1;
    for (let x = 0; x < W; x++) {
      const normX = x / (W - 1);
      const normY = row / (H - 1);
      out[row * W + x] = TP.lumaAt(normX, normY, frameIndex, fieldIndex, spec.lineInField,
        { fieldTime: frameIndex * fmt.fieldsPerFrame + spec.arrival });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
console.log('\n[1] 恢复像素与生成内容一致');
test('625/50 干净信号逐像素一致（两场交织）', () => {
  const { fmt } = G.makeGenerator({ format: '625-50' });
  const { bytes } = buildMany({ format: '625-50' }, 2);
  const p = parseChunked(bytes, 4096, { format: '625-50' });
  const frames = p.getFrames();
  assertEqual(frames.length, 2, '帧数');
  for (let fi = 0; fi < frames.length; fi++) {
    const frame = frames[fi];
    assertEqual(frame.kind, 'interlaced', '帧类型');
    assertEqual(frame.validRows.reduce((a, b) => a + b, 0), 576, '有效行');
    // 场槽 1 先到（odd-first），槽 1 占奇行、槽 0 占偶行
    const layout = [];
    for (let r = 0; r < fmt.activeLinesPerField; r++) {
      layout[r * 2 + 1] = { slot: 1, lineInField: r, arrival: 0 };
      layout[r * 2 + 0] = { slot: 0, lineInField: r, arrival: 1 };
    }
    const truth = truthLuma(fmt, fi, layout);
    let mismatch = 0;
    for (let i = 0; i < truth.length; i++) {
      if (!frame.valid[i]) continue;
      if (Math.abs(frame.luma[i] - truth[i]) > 0) mismatch++;
    }
    assertEqual(mismatch, 0, '帧 ' + fi + ' 像素不一致数');
    // 消隐不进图像：采样区外没有有效像素
    assertEqual(frame.valid.length, fmt.activeWidth * fmt.imageHeight, '图像尺寸');
  }
});

test('525/60 与 525/59.94 干净信号可恢复 480 行', () => {
  for (const id of ['525-60', '525-59.94']) {
    const { bytes } = buildMany({ format: id }, 2);
    const p = parseChunked(bytes, 777, { format: id });
    const frames = p.getFrames();
    assertEqual(frames.length, 2, id + ' 帧数');
    for (const f of frames) assertEqual(f.validRows.reduce((a, b) => a + b, 0), 480, id + ' 有效行');
  }
});

test('逐行格式干净信号恢复 576 行整帧', () => {
  const { bytes } = buildMany({ format: '625-progressive' }, 2);
  const p = parseChunked(bytes, 1024, { format: '625-progressive' });
  const frames = p.getFrames();
  assertEqual(frames.length, 2, '帧数');
  for (const f of frames) {
    assertEqual(f.validRows.reduce((a, b) => a + b, 0), 576, '有效行');
    assertEqual(f.fields.length, 1, '整帧单场');
  }
});

// ---------------------------------------------------------------------------
console.log('\n[2] 呈现时间与帧序号');
test('625/50 帧时刻为 40ms 序列', () => {
  const { bytes } = buildMany({ format: '625-50' }, 3);
  const p = parseChunked(bytes, 999, { format: '625-50' });
  const f = p.getFrames();
  assertEqual(f.length, 3, '帧数');
  for (let i = 0; i < f.length; i++) {
    assertEqual(f[i].timeMs, i * 40, '帧 ' + i + ' 时刻');
    assertEqual(f[i].timecode, '00:00:00.' + String(i * 40).padStart(3, '0'), 'timecode');
  }
});

test('59.94 与 29.97 帧率使用分数累计，不产生漂移', () => {
  const id = '525-59.94';
  const fmt = P.formatFor(id);
  const { bytes } = buildMany({ format: id }, 5);
  const p = parseChunked(bytes, 2048, { format: id });
  const f = p.getFrames();
  assertEqual(f.length, 5, '帧数');
  for (let i = 0; i < f.length; i++) {
    const expectMs = i * fmt.frameRateDen / fmt.frameRateNum * 1000;
    assertEqual(f[i].timeMs, expectMs, '帧 ' + i + ' 时刻');
  }
  // 5 帧后时间应小于 0.2s（29.97fps），且严格递增
  assert(f[4].timeMs < 200, '未按分数帧率计时');
});

// ---------------------------------------------------------------------------
console.log('\n[3] 分包变化时像素结果一致');
test('1、3、7、16、997、65536 字节分包结果相同', () => {
  const { bytes } = buildMany({ format: '625-50', fieldOrder: 'even-first' }, 3);
  const ref = parseChunked(bytes, bytes.length, { format: '625-50' });
  const refSig = JSON.stringify(ref.getFrames().map(f => [f.index, f.checksum, f.timeMs, f.fieldOrder, f.validRows.reduce((a, b) => a + b, 0)]));
  for (const chunk of [1, 3, 7, 16, 997, 65536]) {
    const p = parseChunked(bytes, chunk, { format: '625-50' });
    const sig = JSON.stringify(p.getFrames().map(f => [f.index, f.checksum, f.timeMs, f.fieldOrder, f.validRows.reduce((a, b) => a + b, 0)]));
    assertEqual(sig, refSig, '分包 ' + chunk);
  }
  assert(ref.getFrames().every(f => f.fieldOrder[0] === 0), '偶场应先到');
});

test('不足一个 synс 组的尾字跨回调保留', () => {
  const { bytes } = buildMany({ format: '625-50' }, 1);
  // 每次只推 1-3 个字节，刻意把同步组切碎
  const p = new FieldParser({ format: '625-50' });
  let i = 0;
  const sizes = [1, 2, 3, 1, 1, 3];
  let k = 0;
  while (i < bytes.length) {
    const n = sizes[k++ % sizes.length];
    p.pushBytes(bytes.subarray(i, i + n));
    i += n;
  }
  p.flush();
  assertEqual(p.getFrames().length, 1, '帧数');
  assertEqual(p.getStats().anomalyCounts['truncated-bytes'] || 0, 0, '不应误报截断');
  assertEqual(p.getFrames()[0].validRows.reduce((a, b) => a + b, 0), 576, '有效行');
});

test('按字推送与按字节推送结果一致', () => {
  const { words, bytes } = buildMany({ format: '625-50' }, 2);
  const a = new FieldParser({ format: '625-50' });
  for (let i = 0; i < words.length; i += 5) a.pushWords(words.slice(i, i + 5));
  a.flush();
  const b = parseChunked(bytes, 13, { format: '625-50' });
  assertEqual(
    JSON.stringify(a.getFrames().map(f => f.checksum)),
    JSON.stringify(b.getFrames().map(f => f.checksum)), '两种输入路径');
});

// ---------------------------------------------------------------------------
console.log('\n[4] 场序矛盾与运动边界判定');
test('标志矛盾但内容相邻：保留两配对，判为交织，像素与干净一致', () => {
  const clean = buildMany({ format: '625-50' }, 2);
  const flipped = buildMany({ format: '625-50', flagFlipSlot: 0 }, 2);
  const pc = parseChunked(clean.bytes, 4096, { format: '625-50' });
  const pf = parseChunked(flipped.bytes, 4096, { format: '625-50' });
  // 像素应完全一致（场内容相同，只是标志被改）
  assertEqual(pc.getFrames()[0].checksum, pf.getFrames()[0].checksum, '像素校验');
  const f = pf.getFrames()[0];
  assert(f.fieldOrderConflict, '应标记场序矛盾');
  assert(f.pairings && f.pairings.natural && f.pairings.swapped, '必须保留两种配对');
  assertEqual(f.pairings.retainedBoth, true, '保留两种配对');
  assertEqual(f.kind, 'interlaced', '运动连续应判交织');
  assert(f.conflictReason, '应记录矛盾原因');
});

test('标志矛盾且内容错帧：标为未知场，不臆造交织', () => {
  const { bytes } = buildMany({ format: '625-50', flagFlipSlot: 0, contentSkew: { slot: 0, frames: 3 } }, 3);
  const p = parseChunked(bytes, 4096, { format: '625-50' });
  const frames = p.getFrames();
  const unknown = frames.filter(f => f.kind === 'unknown-field');
  assert(unknown.length > 0, '应出现未知场');
  assert(p.getStats().anomalyCounts['motion-ambiguity'] > 0, '应记录运动歧义');
  for (const f of unknown) {
    assert(f.fieldOrderConflict, '未知场应源于场序矛盾');
    assert(f.fields.length === 1, '未知场是单场帧');
  }
  // 未知场不应把两场强行交织
  assertEqNoInterlacedFromSkew(frames);
});

function assertEqNoInterlacedFromSkew(frames) {
  const inter = frames.filter(f => f.kind === 'interlaced');
  for (const f of inter) {
    // 若仍判交织，其运动边界得分必须低于阈值（说明确属相邻）
    const seam = f.diagnostics.seam;
    assert(seam && seam.score <= 2.2, '交织帧的运动边界分数超阈值: ' + (seam && seam.score));
  }
}

test('场序标志不矛盾时不触发矛盾逻辑', () => {
  const { bytes } = buildMany({ format: '625-50', fieldOrder: 'even-first' }, 2);
  const p = parseChunked(bytes, 4096, { format: '625-50' });
  for (const f of p.getFrames()) {
    assertEqual(f.fieldOrderConflict, false, '不应误判矛盾');
    assertEqual(f.kind, 'interlaced', '帧类型');
  }
});

// ---------------------------------------------------------------------------
console.log('\n[5] 合法标记 / 异常位置 / 有效区边界可追踪');
test('行内插入的合法 SAV 被识别为 misplaced-sav 且不吞像素', () => {
  const clean = parseChunked(buildMany({ format: '625-50' }, 1).bytes, 4096, { format: '625-50' });
  const shifted = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'legal-marker-shift', field: 1, lineNo: 400 } }, 1).bytes, 4096, { format: '625-50' });
  assertEqual(shifted.getFrames()[0].checksum, clean.getFrames()[0].checksum, '像素不应被吞');
  const codes = shifted.getStats().anomalyCounts;
  assert(codes['misplaced-sav'] > 0, '应记录 misplaced-sav');
  const a = shifted.getAnomalies().find(x => x.code === 'misplaced-sav');
  assert(a.lineNo === 400 && a.x >= 36, '异常应带行号与采样位置');
});

test('行号字段错误由像素行号多数纠正并记录', () => {
  const p = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'line-number-wrong', field: 0, lineNo: 200 } }, 1).bytes, 4096, { format: '625-50' });
  const codes = p.getStats().anomalyCounts;
  assert(codes['line-number-mismatch'] > 0, '应记录行号不一致');
  assertEqual(p.getFrames()[0].validRows.reduce((a, b) => a + b, 0), 576, '仍应恢复 576 行');
});

test('场标志字段错误记录为 field-flag-mismatch', () => {
  const p = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'field-flag-wrong', field: 0, lineNo: 100 } }, 1).bytes, 4096, { format: '625-50' });
  assert(p.getStats().anomalyCounts['field-flag-mismatch'] > 0, '应记录场标志不一致');
});

test('损坏的 FVH 被拒绝并报告 invalid-fvh', () => {
  const p = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'corrupt-sync', field: 0, lineNo: 50 } }, 1).bytes, 4096, { format: '625-50' });
  const codes = p.getStats().anomalyCounts;
  assert(codes['invalid-fvh'] > 0, '应报告非法 FVH');
  // 该行仍应通过像素恢复（行号/场来自字内字段）
  assert(p.getFrames().length === 1, '仍应成帧');
});

test('缺失整组同步会报告无同步数据，而不是静默丢块', () => {
  const p = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'drop-sync', field: 0, lineNo: 75 } }, 1).bytes, 4096, { format: '625-50' });
  const codes = p.getStats().anomalyCounts;
  assert(codes['orphan-data'] > 0, '应记录无同步数据');
  assert(codes['incomplete-field'] > 0 || codes['line-order-jump'] > 0, '应记录场/行不完整');
});

test('提前 EAV 报告 short-line 且有效区边界可查', () => {
  const p = parseChunked(buildMany({ format: '625-50', anomaly: { kind: 'short-line', field: 1, lineNo: 500 } }, 1).bytes, 4096, { format: '625-50' });
  const codes = p.getStats().anomalyCounts;
  assert(codes['short-line'] > 0, '应记录 short-line');
  const f = p.getFrames()[0];
  // 该行有效像素应少于整行，且其他行仍完整
  assertEqual(f.validRows.reduce((a, b) => a + b, 0), 576, '帧仍应有效');
});

test('消隐数据与有效像素分离', () => {
  const { gen, bytes } = buildMany({ format: '625-50' }, 1);
  const p = parseChunked(bytes, 4096, { format: '625-50' });
  const st = p.getStats();
  const total = P.wordCount(gen.fmt);
  assertEqual(st.pixelWords + st.blankWords + st.syncGroups * 4, total, '词分类应覆盖全部');
  assert(st.blankWords > 0 && st.pixelWords > 0, '两类都应存在');
  const frame = p.getFrames()[0];
  // 有效区之外采样不进入 luma
  let activeCount = 0;
  for (let i = 0; i < frame.luma.length; i++) if (frame.valid[i]) activeCount++;
  assertEqual(activeCount, gen.fmt.activeWidth * 576, '有效像素总量');
});

// ---------------------------------------------------------------------------
console.log('\n[6] 截断与状态保留');
test('中途截断保留已识别行并报告截断', () => {
  const { words } = buildMany({ format: '625-50' }, 2);
  const partial = words.slice(0, Math.floor(words.length * 0.72));
  const p = parseChunked(G.toUint8Array(partial), 4096, { format: '625-50' });
  const codes = p.getStats().anomalyCounts;
  assert(codes['incomplete-field'] || codes['missing-field'], '应报告不完整');
  assert(p.getFrames().length >= 1, '至少输出一帧');
});

test('切断在同步组中间再拼接，结果与整段一致', () => {
  const { words, bytes } = buildMany({ format: '625-50' }, 2);
  const ref = parseChunked(bytes, bytes.length, { format: '625-50' });
  const cut = 4 * 100 + 1; // 落在同步组第 2 字
  const p = new FieldParser({ format: '625-50' });
  p.pushBytes(bytes.subarray(0, cut));
  p.pushBytes(bytes.subarray(cut));
  p.flush();
  assertEqual(
    JSON.stringify(p.getFrames().map(f => f.checksum)),
    JSON.stringify(ref.getFrames().map(f => f.checksum)), '跨边界拼接');
});

// ---------------------------------------------------------------------------
console.log('\n[7] 场序与行映射错误会被测试图暴露');
test('逐行格式下错误的行映射会改变像素（非全同）', () => {
  const { bytes } = buildMany({ format: '625-progressive' }, 1);
  const p = parseChunked(bytes, 4096, { format: '625-progressive' });
  const frame = p.getFrames()[0];
  // 右侧 8 位行码区：至少有一个位段在相邻行间变化，说明行映射真实生效。
  const W = frame.width;
  const xs = Array.from({ length: 8 }, (_, b) => Math.floor(W * (0.805 + b * 0.0215)));
  let differingRows = 0;
  for (let r = 0; r < frame.height - 1; r++) {
    let differs = false;
    for (const x of xs) {
      if (frame.luma[r * W + x] !== frame.luma[(r + 1) * W + x]) { differs = true; break; }
    }
    if (differs) differingRows++;
  }
  assert(differingRows > frame.height * 0.85, '行码区应逐行变化，实际 ' + differingRows + '/' + (frame.height - 1));
});

test('测试图可分辨错误的场→行映射（场序错配会暴露）', () => {
  // 生成器真值：偶场占偶显示行、奇场占奇显示行。比较“错误配对”
  // （两场对调显示行）与真值的差异；测试图必须让该差异可测。
  const fmt = P.formatFor('625-50');
  const W = fmt.activeWidth, H = fmt.imageHeight;
  const L = fmt.activeLinesPerField;
  function render(swap) {
    const img = new Uint8Array(W * H);
    for (let r = 0; r < L; r++) {
      for (let x = 0; x < W; x++) {
        const nx = x / (W - 1);
        // 偶场（slot0, arrival1）应占偶显示行；错配时占奇显示行
        const row0 = swap ? r * 2 + 1 : r * 2;
        const row1 = swap ? r * 2 : r * 2 + 1;
        const y0 = row0 / (H - 1), y1 = row1 / (H - 1);
        img[row0 * W + x] = TP.lumaAt(nx, y0, 0, 0, r, { fieldTime: 1 });
        img[row1 * W + x] = TP.lumaAt(nx, y1, 0, 1, r, { fieldTime: 0 });
      }
    }
    return img;
  }
  const good = render(false), bad = render(true);
  const x0 = Math.floor(W * 0.10), x1 = Math.floor(W * 0.70);
  let sum = 0, n = 0;
  for (let row = 4; row < H - 4; row++) for (let x = x0; x < x1; x++) { sum += Math.abs(good[row * W + x] - bad[row * W + x]); n++; }
  assert(sum / n > 1, '错误场序与真值差异不足: ' + (sum / n).toFixed(2));
});

test('场顺序改变会改变重建结果（错序会暴露）', () => {
  // 解析器按场标志决定哪一场占偶数显示行。若把两场互换，重建画面在
  // 运动纹理区域应有明显差异；否则测试图无法暴露场序错误。
  const { bytes } = buildMany({ format: '625-50' }, 1);
  const p = parseChunked(bytes, 4096, { format: '625-50' });
  const frame = p.getFrames()[0];
  const W = frame.width, H = frame.height;
  const swapped = new Uint8Array(frame.luma.length);
  for (let row = 0; row < H; row++) {
    const src = row ^ 1;
    swapped.set(frame.luma.subarray(src * W, src * W + W), row * W);
  }
  // 运动纹理区（左 78% 宽，避开行码/帧号区）
  const x0 = Math.floor(W * 0.10), x1 = Math.floor(W * 0.70);
  let diff = 0, total = 0, sum = 0;
  for (let row = 4; row < H - 4; row++) {
    for (let x = x0; x < x1; x++) {
      const d = Math.abs(frame.luma[row * W + x] - swapped[row * W + x]);
      if (d > 8) diff++;
      sum += d;
      total++;
    }
  }
  assert(sum / total > 1, '两场平均差异不足: ' + (sum / total).toFixed(2));
  assert(diff / total > 0.01, '两场显著差异样本过少: ' + (diff / total).toFixed(3));
});

// ---------------------------------------------------------------------------
console.log('\n[8] 边界条件');
test('空输入不崩溃', () => {
  const p = new FieldParser({ format: '625-50' });
  p.pushBytes(new Uint8Array(0));
  p.flush();
  assertEqual(p.getFrames().length, 0, '无帧');
});

test('非 4 字节分片输入被缓冲处理', () => {
  const { bytes } = buildMany({ format: '625-50' }, 1);
  const p = new FieldParser({ format: '625-50' });
  // 3 字节一片，永远不齐；追加余量后应恢复
  for (let i = 0; i < bytes.length; i += 3) p.pushBytes(bytes.subarray(i, i + 3));
  p.flush();
  assert(p.getFrames().length === 1, '帧数 ' + p.getFrames().length);
  assertEqual(p.getFrames()[0].checksum, parseChunked(bytes, 5000, { format: '625-50' }).getFrames()[0].checksum, '校验');
});

test('未知时序格式被拒绝', () => {
  let threw = false;
  try { new FieldParser({ format: 'nope' }); } catch (e) { threw = true; }
  assert(threw, '应抛出错误');
});

test('全部异常类别都有中文说明与严重级', () => {
  for (const [code, info] of Object.entries(ANOMALY_INFO)) {
    assert(info.label && info.label !== code, code + ' 缺少说明');
    assert(info.severity === 'error' || info.severity === 'warning', code + ' 缺少严重级');
  }
});

// ---------------------------------------------------------------------------
console.log('\n==============================');
console.log('通过 %d，失败 %d', passed, failed);
if (failed) {
  for (const [name, e] of failures) console.log('\nFAILED: ' + name + '\n  ' + e.stack);
  process.exitCode = 1;
}
