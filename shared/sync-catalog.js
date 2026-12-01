/* 同步状态分层的共享契约：异常目录与轻量上报器（浏览器 / Node 共用）。
 *
 * 分层约定（各层只通过契约交换“可消费数据”与“待确认格式”）：
 *   WordStream   字流缓冲：字节/词残量跨回调保留，输出完整词序列；
 *   SyncMarker   标记识别：只回答“这 4 词是不是合法同步组”，不持有行/场状态；
 *   LineLock     行锁定：SAV 开行 / EAV 收行，输出可消费的行记录 LineRecord；
 *   FieldLock    场锁定：行按行号槽位累积为 Field，输出可配对的 FieldRecord；
 *   FramePublisher 像素发布：配对/单场 -> 帧图像与呈现时间，输出 Frame。
 *
 * 异常码目录是各层共同的“待确认格式”词汇表；Reporter 只负责计数、
 * 截断与落条，wordPos 由门面在词消费后统一推进，避免各层各自记账。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SyncCatalog = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const ANOMALY_INFO = Object.freeze({
    'invalid-fvh': { severity: 'error', label: '同步码 FVH 非法' },
    'fvh-field-mismatch': { severity: 'warning', label: 'FVH 场位与字场位不一致' },
    'fvh-h-mismatch': { severity: 'error', label: 'FVH H 位与 SAV/EAV 不符' },
    'sav-before-eav': { severity: 'error', label: '上一行未收到 EAV 即出现新 SAV' },
    'misplaced-sav': { severity: 'warning', label: '合法 SAV 出现在行内异常位置' },
    'eav-without-sav': { severity: 'error', label: 'EAV 之前没有对应 SAV' },
    'misplaced-eav': { severity: 'warning', label: '合法 EAV 出现在行内异常位置' },
    'line-number-mismatch': { severity: 'warning', label: '同步行号与像素行号不一致' },
    'field-flag-mismatch': { severity: 'warning', label: '同步场标志与像素场标志不一致' },
    'line-out-of-range': { severity: 'error', label: '行号超出所选时序范围' },
    'line-order-jump': { severity: 'warning', label: '场行号不连续' },
    'duplicate-line': { severity: 'error', label: '同一场内重复行号' },
    'vbit-mismatch': { severity: 'warning', label: 'V 消隐位与行位置不符' },
    'pixel-outside-active': { severity: 'warning', label: '像素出现在有效区之外' },
    'blank-in-active': { severity: 'warning', label: '有效区出现消隐样本' },
    'sample-position-gap': { severity: 'warning', label: '行内采样序号不连续' },
    'short-line': { severity: 'error', label: '行有效像素不足（提前 EAV）' },
    'orphan-data': { severity: 'error', label: '无同步标记的数据' },
    'truncated-bytes': { severity: 'warning', label: '输入末尾残留不足一个字' },
    'incomplete-field': { severity: 'warning', label: '场行数不足' },
    'missing-field': { severity: 'error', label: '缺失互补场' },
    'field-order-conflict': { severity: 'warning', label: '两场场序标志矛盾' },
    'motion-ambiguity': { severity: 'warning', label: '运动边界无法确认合场' },
    'pixel-count-mismatch': { severity: 'warning', label: '有效像素计数与格式不符' },
    'unexpected-sync-payload': { severity: 'warning', label: '同步组载荷不符' },
  });

  // 同步分层状态机的显式状态名。未收齐同步组时停留在 PENDING_MARKER，
  // 不得把残词伪装成已确认标记。
  const SYNC_PHASE = Object.freeze({
    IDLE: 'idle',                       // 尚未收到任何可判定数据
    PENDING_MARKER: 'pending-marker',   // 已有残词但不足/未构成同步组
    MARKER_LOCKED: 'marker-locked',     // 最近一次匹配到合法同步组
    LINE_OPEN: 'line-open',             // SAV 已开行，行内采样累积中
    LINE_CLOSED: 'line-closed',         // EAV 收行（行记录已交给场层）
    FIELD_ACCUMULATING: 'field-accumulating',
    FIELD_READY: 'field-ready',         // 场已完成、等待配对/成帧
  });

  function createReporter(opts) {
    opts = opts || {};
    const maxAnomalies = opts.maxAnomalies || 400;
    const anomalies = [];
    const anomalyCounts = {};
    let wordPos = 0;

    return {
      anomalies,
      anomalyCounts,
      setWordPos(pos) { wordPos = pos; },
      getWordPos() { return wordPos; },
      record(code, detail, ctx) {
        anomalyCounts[code] = (anomalyCounts[code] || 0) + 1;
        const info = ANOMALY_INFO[code] || { severity: 'warning', label: code };
        if (anomalies.length >= maxAnomalies) anomalies.shift();
        anomalies.push({
          code,
          severity: info.severity,
          label: info.label,
          detail,
          wordIndex: wordPos,
          lineNo: ctx && ctx.lineNo != null ? ctx.lineNo : null,
          slot: ctx && ctx.slot != null ? ctx.slot : null,
          fieldBit: ctx && ctx.fieldBit != null ? ctx.fieldBit : null,
          x: ctx && ctx.x != null ? ctx.x : null,
        });
      },
      snapshot() {
        return {
          anomalies: anomalies.slice(),
          anomalyCounts: Object.assign({}, anomalyCounts),
        };
      },
    };
  }

  return { ANOMALY_INFO, SYNC_PHASE, createReporter };
});
