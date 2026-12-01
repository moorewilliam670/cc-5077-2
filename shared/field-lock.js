/* 场锁定层（FieldLock）：消费 LineLock 输出的 LineRecord，按行号槽位
 * 累积为独立的 FieldRecord，并负责“相邻异槽场”的配对队列。
 *
 * 关键分层决定（对照过两种实现后选定）：
 *   旧实现把“行锁定”嵌套在“场累积”里（_line/_field 互相隐式驱动，
 *   槽切换与行收尾耦合）；本实现把行锁定与场锁定拆成两个独立状态：
 *   LineLock 只输出行记录，FieldLock 只决定行属于哪个场槽、何时完成、
 *   何时配对。回调分包只喂 WordStream，无法越过这两层改变边界。
 *
 * 输入契约：accumulateLine(rec) / finish(reason)（流结束时冲刷队列）
 * 输出契约：
 *   onField(field)           单场即整帧（逐行格式）或成对/未知场判定后的交付；
 *   配对判定所需的运动边界评分在 FramePublisher 内完成（它拥有像素），
 *   FieldLock 只负责队列与“同槽去重/异槽配对”的结构边界。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FieldLock = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function createFieldLock(deps) {
    const P = deps.protocol;
    const fmt = deps.format;
    const reporter = deps.reporter;
    const stats = deps.stats;
    const publisher = deps.publisher; // FramePublisher：consumeField / emitUnknown

    let field = null;
    let queue = [];
    let arrivalSeq = 0;

    function anomaly(code, detail, ctx) { reporter.record(code, detail, ctx); }

    function newField(slot) {
      const range = fmt.fieldRanges[slot];
      return {
        slot,
        lines: new Map(),
        expectedLines: range[1] - range[0] + 1,
        firstLine: null,
        lastLine: null,
        activeLines: 0,
        expectedActiveLines: fmt.activeLinesPerField,
        flagVotes: [0, 0],
        flagMismatch: 0,
        activePixels: 0,
        blankSamples: 0,
        auxSamples: 0,
        issues: [],
        arrivalSeq: arrivalSeq++,
        orderJumps: 0,
      };
    }

    function accumulateLine(rec) {
      // 若行号已属于另一槽，切换场。
      if (field && field.slot !== rec.slot) {
        completeField('slot-change');
      }
      if (!field) field = newField(rec.slot);
      if (field.lines.has(rec.lineNo)) {
        completeField('duplicate-line');
        field = newField(rec.slot);
      }
      const current = field;
      if (current.firstLine == null) current.firstLine = rec.lineNo;
      if (current.lastLine != null && rec.lineNo > current.lastLine + 1) {
        current.orderJumps++;
        anomaly('line-order-jump', '场 ' + current.slot + ' 行号 ' +
          current.lastLine + '→' + rec.lineNo, { slot: current.slot, lineNo: rec.lineNo });
      }
      current.lastLine = rec.lineNo;
      current.lines.set(rec.lineNo, rec);
      current.flagVotes[rec.fieldBit]++;
      if (rec.flagMismatch) current.flagMismatch++;
      if (rec.activePosition) current.activeLines++;
      current.activePixels += rec.validCount;
      current.blankSamples += rec.blankCount;
    }

    function completeField(reason) {
      const completed = field;
      field = null;
      if (!completed || completed.lines.size === 0) return;
      completed.reason = reason;
      completed.lineCount = completed.lines.size;
      completed.completeness = completed.lineCount / completed.expectedLines;
      completed.majorityFlag = completed.flagVotes[1] > completed.flagVotes[0] ? 1 : 0;
      completed.expectedFlag = completed.slot & 1;
      if (completed.completeness < 1) {
        completed.issues.push('incomplete-field');
        anomaly('incomplete-field',
          '场槽 ' + completed.slot + ' 行数 ' + completed.lineCount +
          '/' + completed.expectedLines, { slot: completed.slot });
      }
      if (completed.flagMismatch) completed.issues.push('field-flag-slot');
      if (completed.expectedActiveLines &&
          completed.activeLines !== completed.expectedActiveLines) {
        anomaly('pixel-count-mismatch',
          '场槽 ' + completed.slot + ' 有效行 ' + completed.activeLines +
          '/' + completed.expectedActiveLines, { slot: completed.slot });
      }
      stats.fieldsCompleted++;
      if (fmt.kind === 'progressive' || fmt.fieldsPerFrame === 1 ||
          fmt.fieldRanges.length === 1) {
        // 单场即整帧的格式：直接成帧，不进入配对队列。
        publisher.consumeProgressive(completed);
        return;
      }
      queue.push(completed);
      drainQueue(false);
    }

    function drainQueue(final) {
      while (queue.length >= 2) {
        const a = queue[0];
        const b = queue[1];
        if (a.slot === b.slot) {
          queue.shift();
          publisher.emitUnknown(a, 'missing-field');
          continue;
        }
        queue.shift();
        queue.shift();
        publisher.consumePair(a, b);
      }
      if (final) {
        while (queue.length) {
          publisher.emitUnknown(queue.shift(), 'truncated-stream');
        }
      }
    }

    // 流结束冲刷：先收尾当前累积场（与旧 flush 一致），再排空配对队列。
    function finish() {
      if (field) completeField('flush');
      drainQueue(true);
    }

    function status() {
      return {
        phase: field ? 'field-accumulating' : (queue.length ? 'field-ready' : 'idle'),
        currentSlot: field ? field.slot : null,
        currentLines: field ? field.lines.size : 0,
        queueLength: queue.length,
        queueSlots: queue.map(f => f.slot),
        arrivalSeq: arrivalSeq,
      };
    }

    return { accumulateLine, completeField, finish, status };
  }

  return { createFieldLock };
});
