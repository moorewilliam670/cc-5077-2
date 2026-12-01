#!/usr/bin/env node
/* 浏览器加载路径冒烟：在 vm 上下文里按 app/index.html 的 <script> 顺序
 * 加载全部共享 UMD 模块（走 root.Window 全局分支而非 module.exports），
 * 验证面板脚本 app.js 能在最小 DOM 桩下完成初始化，并驱动一次真实接收。
 *
 * 这不是完整浏览器渲染测试（环境无 Chromium/jsdom），但能捕获：
 *   - UMD 浏览器全局导出名不匹配（window.FieldParser / BroadcastProtocol ...）；
 *   - 新分层模块在浏览器全局形态下的跨模块 require 回退；
 *   - app.js 引用的元素 id / 渲染函数在接线后不抛错。
 *
 * 运行：node test/browser-smoke.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');

function makeEl(id) {
  const listeners = {};
  const el = {
    id,
    innerHTML: '',
    textContent: '',
    value: '',
    checked: false,
    disabled: false,
    className: '',
    title: '',
    style: {},
    width: 720,
    height: 576,
    children: [],
    dataset: {},
    _listeners: listeners,
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    setAttribute() {},
    getContext() {
      return {
        fillRect() {}, clearRect() {}, createImageData(w, h) {
          return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
        },
        putImageData() {}, drawImage() {},
      };
    },
    createElement(tag) { return makeEl('created-' + tag); },
    querySelectorAll() { return []; },
    click() {
      (listeners.click || []).forEach(fn => fn({}));
      if (typeof el.onclick === 'function') el.onclick({});
    },
  };
  return el;
}

const ids = [
  'format', 'anomalyKind', 'fieldOrder', 'frames', 'chunk', 'wordsPerTick',
  'truncate', 'loop', 'flagFlip', 'contentSkew', 'anomalyField', 'anomalyLine',
  'btnStart', 'btnPause', 'btnStep', 'btnReset', 'btnApply', 'btnPrev', 'btnNext',
  'runState', 'stats', 'syncDot', 'syncPhase', 'syncLayers', 'syncPending',
  'screen', 'screenBadge', 'framePill', 'frameMeta', 'timeline',
  'fieldSel', 'marker', 'markerNote', 'anomSummary', 'anomTable',
];
const registry = {};
for (const id of ids) registry[id] = makeEl(id);

const documentStub = {
  getElementById(id) {
    if (!registry[id]) registry[id] = makeEl(id);
    return registry[id];
  },
  createElement(tag) { return makeEl('created-' + tag); },
  addEventListener(type, fn) { (this._docListeners = this._docListeners || {})[type] = fn; },
};

const windowStub = {
  document: documentStub,
  performance: { now: () => Date.now() },
  setInterval: () => 0,
  clearInterval: () => {},
  setTimeout: (fn) => 0,
  addEventListener() {},
};
windowStub.self = windowStub;
windowStub.window = windowStub;

const context = vm.createContext(windowStub);

const scripts = [
  'shared/protocol.js',
  'shared/frame-source.js',
  'shared/signal-generator.js',
  'shared/sync-catalog.js',
  'shared/word-stream.js',
  'shared/sync-marker.js',
  'shared/line-lock.js',
  'shared/field-lock.js',
  'shared/frame-publisher.js',
  'shared/parser.js',
  'app/app.js',
];

let failures = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS ' + name); }
  else { failures++; console.log('  FAIL ' + name + (detail ? ' :: ' + detail : '')); }
}

for (const rel of scripts) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  try {
    vm.runInContext(code, context, { filename: rel });
    console.log('  loaded ' + rel);
  } catch (e) {
    console.log('  FAIL 加载 ' + rel + ' :: ' + e.stack);
    process.exit(1);
  }
}

// 浏览器全局契约。
check('window.BroadcastProtocol 存在', !!windowStub.BroadcastProtocol);
check('window.SignalGenerator 存在', !!windowStub.SignalGenerator);
check('window.SyncCatalog 存在', !!windowStub.SyncCatalog);
check('window.WordStream 存在', !!windowStub.WordStream);
check('window.SyncMarker 存在', !!windowStub.SyncMarker);
check('window.LineLock 存在', !!windowStub.LineLock);
check('window.FieldLock 存在', !!windowStub.FieldLock);
check('window.FramePublisher 存在', !!windowStub.FramePublisher);
check('window.FieldParser 是 API 命名空间（旧面板契约）',
  typeof windowStub.FieldParser === 'object' &&
  typeof windowStub.FieldParser.FieldParser === 'function');
check('window.ParserLayers.LAYERS 完整',
  !!(windowStub.ParserLayers && windowStub.ParserLayers.LAYERS.createFramePublisher));
check('window.FieldParser.ANOMALY_INFO 经模块导出可用',
  !!windowStub.FieldParser.ANOMALY_INFO['field-order-conflict']);

// 用浏览器全局形态的 FieldParser 构造器跑一条真实信号。
const P = windowStub.BroadcastProtocol;
const G = windowStub.SignalGenerator;
const BrowserFieldParser = windowStub.FieldParser.FieldParser;
const gen = G.makeGenerator({ format: '625-50', fieldOrder: 'odd-first' });
let words = [];
for (let f = 0; f < 2; f++) words = words.concat(gen.emitFrame(f));
const bytes = G.toUint8Array(words);
const parser = new BrowserFieldParser({ format: '625-50' });
for (let i = 0; i < bytes.length; i += 1000) parser.pushBytes(bytes.subarray(i, i + 1000));
parser.flush();
check('浏览器全局解析 2 帧', parser.getFrames().length === 2, '实际 ' + parser.getFrames().length);
check('浏览器全局帧 576 有效行',
  parser.getFrames()[0].validRows.reduce((a, b) => a + b, 0) === 576);
const st = parser.syncLayerStatus();
check('syncLayerStatus 返回分层 phase', typeof st.phase === 'string' && !!st.line && !!st.field && !!st.publisher,
  JSON.stringify(st && st.phase));
check('flush 后队列排空、无打开行', st.field.queueLength === 0 && st.line.lineOpen === false);

// app.js 初始化时调用了 initFormats/bind/renderAll：格式下拉应被填充选项。
check('面板格式下拉已填充 4 个时序', registry.format.children.length === 4,
  '实际 ' + registry.format.children.length);
check('异常类型下拉已填充', registry.anomalyKind.children.length === Object.keys(G.ANOMALIES).length);
check('初始同步状态渲染写入 syncPhase', registry.syncPhase.textContent.indexOf('idle') >= 0,
  registry.syncPhase.textContent);
check('初始统计渲染写入 stats', registry.stats.innerHTML.indexOf('状态') >= 0 || registry.stats.innerHTML.length > 0);

// 模拟点击“开始接收”：readConfig 读取的桩值需合法。
registry.format.value = '625-50';
registry.fieldOrder.value = 'odd-first';
registry.frames.value = '2';
registry.chunk.value = '1024';
registry.wordsPerTick.value = '8192';
registry.truncate.value = '0';
registry.loop.checked = false;
registry.flagFlip.value = '-1';
registry.contentSkew.value = '';
registry.anomalyKind.value = '';
registry.anomalyField.value = '1';
registry.anomalyLine.value = '400';
try {
  registry.btnStart.click();
  check('点击开始接收不抛错', true);
} catch (e) {
  check('点击开始接收不抛错', false, e.stack);
}
// 桩 setInterval 不驱动 tick；start 后尚未推送，分层处于 idle。
check('开始后 runState 含同步分层', registry.runState.textContent.indexOf('同步分层') >= 0,
  registry.runState.textContent);
check('开始后 syncLayers 渲染五个分层 + 异常关联行',
  (registry.syncLayers.innerHTML.match(/class="layer"/g) || []).length === 6,
  'layer 行数=' + ((registry.syncLayers.innerHTML.match(/class="layer"/g) || []).length));
check('开始后 syncPhase 显示 idle', registry.syncPhase.textContent.indexOf('idle') >= 0,
  registry.syncPhase.textContent);

// 驱动一次单步（step 会读 queue；start 已 enqueue），推送约 32KB。
try {
  registry.btnStep.click();
  check('单步回调不抛错', true);
} catch (e) {
  check('单步回调不抛错', false, e.stack);
}
check('单步后 syncPhase 离开 idle（分层状态真实迁移）',
  registry.syncPhase.textContent.indexOf('idle') < 0, registry.syncPhase.textContent);
check('单步后 runState 记录字节与分层',
  registry.runState.textContent.indexOf('单步回调') >= 0 &&
  registry.runState.textContent.indexOf('同步分层') >= 0, registry.runState.textContent);
check('单步后统计/标记面板仍可渲染',
  registry.stats.innerHTML.length > 0 && registry.markerNote.textContent.length > 0);

// 帧导航按钮绑定可用（当前可能尚无完整选中帧，不应抛错）。
try {
  registry.btnNext.click();
  registry.btnPrev.click();
  check('帧导航按钮绑定可用', true);
} catch (e) {
  check('帧导航按钮绑定可用', false, e.stack);
}

console.log('\n浏览器冒烟：' + (failures ? ('失败 ' + failures) : '全部通过'));
process.exitCode = failures ? 1 : 0;
