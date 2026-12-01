/* 字流缓冲层（WordStream）：把字节/词回调整理成“完整词序列”，
 * 并在序列上做同步组探测分派。它不持有行、场或帧状态——
 * 回调分包大小与字节切分永远不能决定状态机边界。
 *
 * 契约：
 *   pushWords(words) / pushBytes(bytes)
 *   push 过程中对每个 4 词同步组调用 sink.onSync(sync, firstWord, consumedWords)，
 *   对每个普通词调用 sink.onWord(word)；同步组一次前进 4 个词。
 *   flush(residualReporter) 收尾不足一个词的字节（上报 truncated-bytes），
 *   并返回不足一组的尾词数组，由门面逐词交给行锁定层。
 *   status() 暴露跨回调保留的待确认残量（契约化的未决状态）。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.WordStream = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function createWordStream(deps) {
    deps = deps || {};
    const detector = deps.detector;                 // SyncMarker.trySync(seq, i)
    const onSync = deps.onSync || function () {};
    const onWord = deps.onWord || function () {};
    const onWordsDecoded = deps.onWordsDecoded || function () {};
    const reportTruncatedBytes = deps.reportTruncatedBytes || function () {};

    let carry = [];   // 不足一组、跨 push 保留的尾词（≤3 词）
    let bytes = null; // 不足一个 uint32 的尾字节（0..3）

    function pushWords(words) {
      const incoming = Array.isArray(words) ? words : Array.from(words);
      const seq = carry.length ? carry.concat(incoming) : incoming;
      let i = 0;
      while (i < seq.length) {
        if (seq.length - i >= 4) {
          const sync = detector ? detector.trySync(seq, i) : null;
          if (sync) {
            onSync(sync, seq[i]);
            i += 4;
            continue;
          }
        }
        if (seq.length - i < 4) break;
        onWord(seq[i]);
        i += 1;
      }
      carry = seq.slice(i);
      return this;
    }

    function pushBytes(input) {
      const incoming = input instanceof Uint8Array ? input : new Uint8Array(input);
      let merged;
      if (bytes && bytes.length) {
        merged = new Uint8Array(bytes.length + incoming.length);
        merged.set(bytes, 0);
        merged.set(incoming, bytes.length);
      } else {
        merged = incoming;
      }
      const n = Math.floor(merged.length / 4);
      if (n > 0) {
        const words = new Array(n);
        const dv = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
        for (let i = 0; i < n; i++) words[i] = dv.getUint32(i * 4, true);
        onWordsDecoded(n);
        pushWords(words);
      }
      const rem = merged.length - n * 4;
      bytes = rem ? merged.slice(merged.length - rem) : null;
      return this;
    }

    // 收尾：先处理残字节（与旧实现一致，先于尾词归档），再交出尾词。
    function flush() {
      if (bytes && bytes.length) {
        reportTruncatedBytes(bytes.length);
        bytes = null;
      }
      const rest = carry;
      carry = [];
      return rest;
    }

    function status() {
      return {
        carryWords: carry.length,
        carry: carry.slice(),
        byteRemain: bytes ? bytes.length : 0,
        pendingMarker: carry.length > 0 || (bytes && bytes.length > 0),
      };
    }

    function reset() { carry = []; bytes = null; }

    return { pushWords, pushBytes, flush, status, reset };
  }

  return { createWordStream };
});
