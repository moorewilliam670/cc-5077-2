/* 同步标记识别层（SyncMarker）：无状态地判定一个 4 词窗口是否为
 * SAV/EAV 同步组。它只输出“已确认标记”的结构化描述（可消费数据），
 * 不判断行是否打开、场属于哪个槽——那些是 LineLock / FieldLock 的契约。
 *
 * 识别依据：前导码 FF 00 00 + 四词同标签/同行号/同场位 + x 连续 +
 * 第 4 词合法 FVH。位置是否落在行首/行末只写入 positionOk，
 * 供行锁定层决定“合法标记、异常位置”，识别层本身不丢弃任何窗口。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.SyncMarker = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function createSyncDetector(deps) {
    const P = deps.protocol;
    const fmt = deps.format;

    // 返回 null 表示该窗口不是同步组；否则返回 SyncMark 契约：
    // { tag, lineNo, fieldBit, x0, fvh, hOk, fOk, v, positionOk, expectedX }
    function trySync(seq, i) {
      const w0 = seq[i], w1 = seq[i + 1], w2 = seq[i + 2], w3 = seq[i + 3];
      const tag = (w0 >>> 29) & 0x7;
      if (tag !== P.TAG.SAV && tag !== P.TAG.EAV) return null;
      if (((w1 >>> 29) & 0x7) !== tag || ((w2 >>> 29) & 0x7) !== tag ||
          ((w3 >>> 29) & 0x7) !== tag) return null;
      if ((w0 & 0xff) !== 0xff || (w1 & 0xff) !== 0x00 || (w2 & 0xff) !== 0x00) return null;

      const lineNo = (w0 >>> 19) & 0x3ff;
      const fieldBit = (w0 >>> 18) & 1;
      if (((w1 >>> 19) & 0x3ff) !== lineNo || ((w2 >>> 19) & 0x3ff) !== lineNo ||
          ((w3 >>> 19) & 0x3ff) !== lineNo) return null;
      if (((w1 >>> 18) & 1) !== fieldBit || ((w2 >>> 18) & 1) !== fieldBit ||
          ((w3 >>> 18) & 1) !== fieldBit) return null;

      const x0 = (w0 >>> 8) & 0x3ff;
      if (((w1 >>> 8) & 0x3ff) !== x0 + 1 ||
          ((w2 >>> 8) & 0x3ff) !== x0 + 2 ||
          ((w3 >>> 8) & 0x3ff) !== x0 + 3) return null;

      const fvh = P.decodeFvh(w3 & 0xff);
      const isEav = tag === P.TAG.EAV;
      const expectedX = isEav ? fmt.lineSamples - 4 : 0;
      return {
        tag, lineNo, fieldBit, x0,
        fvh,
        hOk: !!(fvh && fvh.h === (isEav ? 1 : 0)),
        fOk: !!(fvh && fvh.f === fieldBit),
        v: fvh ? fvh.v : null,
        positionOk: x0 === expectedX,
        expectedX,
      };
    }

    // 仅识别“同步组尚未收齐”的候选窗口（供未决状态契约与测试使用）：
    // 给定从 i 开始的可用词，返回已看到的前导特征进度 0..3。
    function pendingProgress(seq, i) {
      const have = Math.min(4, seq.length - i);
      let matched = 0;
      for (let k = 0; k < have; k++) {
        const w = seq[i + k];
        const tag = (w >>> 29) & 0x7;
        if (k === 0) {
          if (tag !== P.TAG.SAV && tag !== P.TAG.EAV) return 0;
          if ((w & 0xff) !== 0xff) return 0;
        } else {
          const w0 = seq[i];
          if (((w >>> 29) & 0x7) !== ((w0 >>> 29) & 0x7)) break;
          if (k === 1 && (w & 0xff) !== 0x00) break;
          if (k === 2 && (w & 0xff) !== 0x00) break;
        }
        matched++;
      }
      return matched;
    }

    return { trySync, pendingProgress };
  }

  return { createSyncDetector };
});
