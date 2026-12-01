#!/usr/bin/env node
/* 行场恢复辅助命令行。
 *
 * 主入口是浏览器面板（见 docs/line-recovery.md）；本 CLI 只用于离线核对：
 * 生成带同步标记 / 行号 / 异常位置的信号，解析并输出逐场、逐行与恢复像素摘要。
 *
 * 用法：
 *   node bin/line-recovery.js gen    [--format 625-50] [--frames 2] [--field-order odd-first]
 *                                    [--anomaly kind:field:line] [--flag-flip 0|1]
 *                                    [--content-skew slot:frames] [--truncate N] [--chunk N] -o sig.bin
 *   node bin/line-recovery.js parse  sig.bin [--format 625-50] [--chunk N] [--json]
 *   node bin/line-recovery.js dump-row sig.bin --slot 1 --line 23 [--format ...]
 *   node bin/line-recovery.js selftest
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const P = require(path.join(ROOT, 'shared/protocol.js'));
const G = require(path.join(ROOT, 'shared/signal-generator.js'));
const { FieldParser, formatTimecode } = require(path.join(ROOT, 'shared/parser.js'));

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-o' || a === '--out') out.out = argv[++i];
    else if (a === '--json') out.json = true;
    else if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next == null || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

function parseAnomaly(spec) {
  if (!spec || spec === true) return null;
  const parts = String(spec).split(':');
  const kind = parts[0];
  if (!G.ANOMALIES[kind]) throw new Error('未知异常类型: ' + kind + '\n可用: ' + Object.keys(G.ANOMALIES).join(', '));
  const anomaly = { kind };
  if (parts[1] != null && parts[1] !== '') anomaly.field = Number(parts[1]);
  if (parts[2] != null && parts[2] !== '') anomaly.lineNo = Number(parts[2]);
  if (parts[3] != null && parts[3] !== '') anomaly.x = Number(parts[3]);
  return anomaly;
}

function cmdGen(args) {
  const format = args.format || '625-50';
  const frames = Math.max(1, Number(args.frames || 2));
  const opts = {
    format,
    fieldOrder: args['field-order'] || 'odd-first',
    anomaly: parseAnomaly(args.anomaly),
  };
  if (args['flag-flip'] != null && args['flag-flip'] !== true) opts.flagFlipSlot = Number(args['flag-flip']);
  if (args['content-skew']) {
    const [slot, n] = String(args['content-skew']).split(':').map(Number);
    opts.contentSkew = { slot: slot || 0, frames: n || 1 };
  }
  const gen = G.makeGenerator(opts);
  let words = [];
  for (let f = 0; f < frames; f++) words = words.concat(gen.emitFrame(f));
  if (args.truncate) words = words.slice(0, Math.max(0, Number(args.truncate)));
  const bytes = G.toUint8Array(words);
  const out = args.out || 'signal.bin';
  fs.writeFileSync(out, bytes);
  console.log('已生成 %s：%s，%d 帧，%d 词（%d 字节）', out, gen.fmt.label, frames, words.length, bytes.length);
  if (opts.anomaly) console.log('异常注入：%s field=%s lineNo=%s', opts.anomaly.kind, opts.anomaly.field, opts.anomaly.lineNo);
  if (opts.flagFlipSlot != null) console.log('场标志翻转槽：%d', opts.flagFlipSlot);
  if (opts.contentSkew) console.log('场内容错帧：槽 %d 偏移 %d 帧', opts.contentSkew.slot, opts.contentSkew.frames);
  return 0;
}

function loadSignal(file) {
  const bytes = new Uint8Array(fs.readFileSync(file));
  return bytes;
}

function describeParser(parser) {
  const fmt = parser.fmt;
  console.log('格式 %s（%s）；%d 行/帧，%d 采样/行，有效区 x=%d..%d，有效行 %d',
    fmt.label, fmt.timecode, fmt.linesPerFrame, fmt.lineSamples, fmt.activeSampleStart,
    fmt.activeSampleStart + fmt.activeWidth - 1, fmt.imageHeight);
  const st = parser.getStats();
  console.log('\n== 解析统计 ==');
  console.log('词 %d；同步组 SAV=%d EAV=%d（损坏 %d）；越位 SAV %d',
    st.wordsIn, st.savGroups, st.eavGroups, st.corruptSyncGroups, st.misplacedSav);
  console.log('像素词 %d（存储 %d），消隐词 %d；无同步字 %d（像素 %d）',
    st.pixelWords, st.pixelStored, st.blankWords, st.orphanWords, st.orphanPixels);
  console.log('完成行 %d，有效区不足 %d，丢弃行 %d；完成场 %d，未单独成帧 %d，输出帧 %d',
    st.linesFinalized, st.linesIncomplete, st.linesDiscarded, st.fieldsCompleted, st.fieldsUnpaired, st.framesEmitted);

  console.log('\n== 帧 / 场 ==');
  for (const f of parser.getFrames()) {
    const fs0 = f.fields.map(x =>
      `槽${x.slot}(F${x.flag}/期望F${x.expectedFlag}) 行${x.lineCount}/${x.expectedLines} 有效行${x.activeLines}`).join(' | ');
    console.log('#%d %s %s %s 校验=%s 有效行=%d %s%s',
      f.index, f.kind.padEnd(13), f.timecode, f.fieldOrderConflict ? '[场序矛盾]' : '',
      f.checksum.toString(16), f.validRows.reduce((a, b) => a + b, 0), fs0,
      f.issues.length ? ' issues=' + f.issues.join(',') : '');
    if (f.pairings && f.pairings.retainedBoth) {
      console.log('   两种配对均已保留：natural(top=%s,bottom=%s) swapped(top=%s,bottom=%s)，%s',
        f.pairings.natural.topField, f.pairings.natural.bottomField,
        f.pairings.swapped.topField, f.pairings.swapped.bottomField,
        f.kind === 'interlaced' ? '运动边界=交织' : '运动边界不足=未知场');
    }
  }

  const counts = parser.getStats().anomalyCounts;
  const codes = Object.keys(counts);
  console.log('\n== 异常分类 ==');
  if (!codes.length) console.log('无');
  for (const code of codes.sort()) {
    const info = require(path.join(ROOT, 'shared/parser.js')).ANOMALY_INFO[code] || { severity: '?', label: code };
    console.log('  %s %s %s ×%d', code.padEnd(24), info.severity.padEnd(8), info.label.padEnd(26), counts[code]);
  }
  console.log('\n== 异常样本（前 12 条，含字位置）==');
  for (const a of parser.getAnomalies().slice(0, 12)) {
    console.log('  字%s %s %s', String(a.wordIndex).padEnd(8), a.code.padEnd(22), a.detail);
  }
}

function cmdParse(args) {
  const file = args._[0];
  if (!file) throw new Error('需要输入文件');
  const bytes = loadSignal(file);
  const parser = new FieldParser({ format: args.format || '625-50' });

  // 分包喂入：分包大小只影响传输，不改动结果。
  if (args.chunk) {
    const chunk = Math.max(1, Number(args.chunk));
    for (let i = 0; i < bytes.length; i += chunk) parser.pushBytes(bytes.subarray(i, i + chunk));
  } else {
    parser.pushBytes(bytes);
  }
  parser.flush();

  if (args.json) {
    const frames = parser.getFrames().map(f => ({
      index: f.index, kind: f.kind, timecode: f.timecode, timeMs: f.timeMs,
      checksum: f.checksum, validRows: f.validRows.reduce((a, b) => a + b, 0),
      fieldOrder: f.fieldOrder, fieldOrderConflict: f.fieldOrderConflict,
      conflictReason: f.conflictReason, pairings: f.pairings,
      fields: f.fields, issues: f.issues,
    }));
    console.log(JSON.stringify({ format: parser.fmt.id, stats: parser.getStats(), frames }, null, 2));
    return 0;
  }
  describeParser(parser);
  return 0;
}

function cmdDumpRow(args) {
  const file = args._[0];
  if (!file) throw new Error('需要输入文件');
  const slot = Number(args.slot);
  const lineNo = Number(args.line);
  const parser = new FieldParser({ format: args.format || '625-50', maxFrames: 4 });
  const bytes = loadSignal(file);
  parser.pushBytes(bytes);
  parser.flush();
  const fmt = parser.fmt;
  const frame = parser.getFrames().find(f => f.fields.some(x => x.slot === slot));
  if (!frame) { console.error('没有找到槽 ' + slot + ' 的帧'); return 2; }
  const fi = frame.fields.findIndex(x => x.slot === slot);
  const row = P.rowInField(fmt, slot, lineNo);
  const displayRow = fmt.kind === 'progressive' ? row : row * 2 + slot;
  const width = fmt.activeWidth;
  const samples = [];
  let validCount = 0;
  for (let x = 0; x < width; x++) {
    const v = frame.valid[displayRow * width + x];
    const s = frame.luma[displayRow * width + x];
    if (v) validCount++;
    if (x % 12 === 0) samples.push((v ? String(s) : '--').padStart(3));
  }
  console.log('槽 %d 行 %d -> 帧 #%d 显示行 %d（%s）', slot, lineNo, frame.index, displayRow, frame.kind);
  console.log('有效像素 %d/%d；行状态 %s', validCount, width,
    frame.fields[fi].rowState ? (frame.fields[fi].rowState[displayRow] === 1 ? 'ok' : '异常') : 'n/a');
  console.log('每 12 像素采样: ' + samples.join(' '));
  return 0;
}

function cmdSelftest() {
  const results = [];
  function check(name, fn) {
    try { fn(); results.push([true, name]); }
    catch (e) { results.push([false, name + ' :: ' + e.message]); }
  }
  const assert = (c, m) => { if (!c) throw new Error(m); };

  check('干净两帧可恢复 576 有效行', () => {
    const gen = G.makeGenerator({ format: '625-50' });
    let words = [];
    for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
    const p = new FieldParser({ format: '625-50' });
    p.pushWords(words); p.flush();
    assert(p.getFrames().length === 2, '帧数 ' + p.getFrames().length);
    for (const f of p.getFrames()) assert(f.validRows.reduce((a, b) => a + b, 0) === 576, '有效行不足');
    assert(Object.keys(p.getStats().anomalyCounts).length === 0, '出现异常');
  });

  check('干净逐行格式可恢复 576 行、单场成帧', () => {
    const gen = G.makeGenerator({ format: '625-progressive' });
    let words = [];
    for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
    const p = new FieldParser({ format: '625-progressive' });
    p.pushWords(words); p.flush();
    assert(p.getFrames().length === 2, '帧数 ' + p.getFrames().length);
    for (const f of p.getFrames()) {
      assert(f.kind === 'interlaced', '逐行应为整帧');
      assert(f.validRows.reduce((a, b) => a + b, 0) === 576, '有效行不足');
    }
  });

  check('场序矛盾 + 内容相邻 -> 保留两种配对并判交织', () => {
    const gen = G.makeGenerator({ format: '625-50', flagFlipSlot: 0 });
    let words = [];
    for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
    const p = new FieldParser({ format: '625-50' });
    p.pushWords(words); p.flush();
    const f = p.getFrames()[0];
    assert(f.fieldOrderConflict, '未标记场序矛盾');
    assert(f.pairings && f.pairings.natural && f.pairings.swapped, '未保留两种配对');
    assert(f.kind === 'interlaced', '应判为交织，实际 ' + f.kind);
    assert(f.validRows.reduce((a, b) => a + b, 0) === 576, '有效行不足');
  });

  check('场序矛盾 + 内容错帧 -> 标为未知场', () => {
    const gen = G.makeGenerator({ format: '625-50', flagFlipSlot: 0, contentSkew: { slot: 0, frames: 3 } });
    let words = [];
    for (let i = 0; i < 3; i++) words = words.concat(gen.emitFrame(i));
    const p = new FieldParser({ format: '625-50' });
    p.pushWords(words); p.flush();
    const unknown = p.getFrames().filter(f => f.kind === 'unknown-field');
    assert(unknown.length > 0, '未出现未知场');
    assert(p.getStats().anomalyCounts['motion-ambiguity'] > 0, '未记录运动歧义');
  });

  check('分包变化不改变像素结果', () => {
    const gen = G.makeGenerator({ format: '625-50', anomaly: { kind: 'line-number-wrong', field: 0, lineNo: 100 } });
    let words = [];
    for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
    const bytes = G.toUint8Array(words);
    const ref = new FieldParser({ format: '625-50' });
    ref.pushBytes(bytes); ref.flush();
    const refSums = ref.getFrames().map(f => f.checksum + ':' + f.timecode + ':' + f.validRows.reduce((a, b) => a + b, 0));
    for (const chunk of [1, 3, 7, 16, 333, 4096]) {
      const p = new FieldParser({ format: '625-50' });
      for (let i = 0; i < bytes.length; i += chunk) p.pushBytes(bytes.subarray(i, i + chunk));
      p.flush();
      const sums = p.getFrames().map(f => f.checksum + ':' + f.timecode + ':' + f.validRows.reduce((a, b) => a + b, 0));
      assert(JSON.stringify(sums) === JSON.stringify(refSums), '分包 ' + chunk + ' 结果不同');
    }
  });

  check('截断输入仍保留已解析内容并报告', () => {
    const gen = G.makeGenerator({ format: '625-50' });
    let words = [];
    for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
    const p = new FieldParser({ format: '625-50' });
    p.pushWords(words.slice(0, Math.floor(words.length * 0.6)));
    p.flush();
    assert(p.getFrames().length >= 1, '没有输出任何帧');
    const counts = p.getStats().anomalyCounts;
    assert(counts['truncated-bytes'] || counts['incomplete-field'] || counts['missing-field'], '未报告截断');
  });

  for (const kind of Object.keys(G.ANOMALIES)) {
    check('异常类型可检出: ' + kind, () => {
      const gen = G.makeGenerator({ format: '625-50', anomaly: { kind, field: 1, lineNo: 400 } });
      let words = [];
      for (let i = 0; i < 2; i++) words = words.concat(gen.emitFrame(i));
      const p = new FieldParser({ format: '625-50' });
      p.pushWords(words); p.flush();
      const counts = p.getStats().anomalyCounts;
      assert(Object.keys(counts).length > 0, '未检出任何异常');
      assert(!counts['short-line'] || p.frames.length > 0, '未恢复帧');
    });
  }

  let failed = 0;
  for (const [ok, name] of results) {
    console.log('%s %s', ok ? 'PASS' : 'FAIL', name);
    if (!ok) failed++;
  }
  console.log('\n%d/%d 通过', results.length - failed, results.length);
  return failed ? 1 : 0;
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv.shift();
  const args = parseArgs(argv);
  try {
    if (cmd === 'gen') return cmdGen(args);
    if (cmd === 'parse') return cmdParse(args);
    if (cmd === 'dump-row') return cmdDumpRow(args);
    if (cmd === 'selftest') return cmdSelftest();
    console.log('用法: line-recovery.js <gen|parse|dump-row|selftest> [选项]');
    return 2;
  } catch (e) {
    console.error('错误: ' + e.message);
    return 1;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { main };
