/* 行锁定层（LineLock）：把已确认同步标记与行内采样累计成 LineRecord。
 *
 * 这是与“场锁定”独立的状态机：行锁定只关心 SAV/EAV 与一行之内的采样，
 * 不假设行属于哪个场、不做场配对。跨包标记（同步组可被分包切断）由
 * WordStream 的残量拼接保证，本层看到的永远是完整同步组与完整词流。
 *
 * 输入契约：onSync(sync, word) / feedWord(word) / finishStream()
 * 输出契约：onLineRecord(rec) —— rec 是可被 FieldLock 消费的行记录
 *   { lineNo, slot, fieldBit, v, samples, valid, validCount, activePosition,
 *     blankCount, pixelCount, issues, flagMismatch }
 * 未决契约：status() 暴露当前行状态与孤儿突发计数；同步组未收齐时
 * WordStream 保留残词，本层不会收到半个标记。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LineLock = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  function createLineLock(deps) {
    const P = deps.protocol;
    const fmt = deps.format;
    const reporter = deps.reporter;
    const stats = deps.stats;
    const onLineRecord = deps.onLineRecord || function () {};

    let line = null;
    let orphanBurst = 0;
    let orphanPixels = 0;
    let lastSync = null; // 最近一次已确认同步标记（状态可见性用）

    function anomaly(code, detail, ctx) { reporter.record(code, detail, ctx); }

    function endOrphanBurst() {
      if (orphanBurst > 0) {
        anomaly('orphan-data', '无同步标记的数据 ' + orphanBurst +
          ' 字（其中像素 ' + orphanPixels + '）',
          { words: orphanBurst, pixels: orphanPixels });
        orphanBurst = 0;
        orphanPixels = 0;
      }
    }

    function handleSync(sync, word) {
      lastSync = { tag: sync.tag, lineNo: sync.lineNo, fieldBit: sync.fieldBit, x0: sync.x0 };
      stats.syncGroups++;
      if (sync.tag === P.TAG.SAV) stats.savGroups++;
      else stats.eavGroups++;
      endOrphanBurst();

      if (!sync.fvh) {
        stats.corruptSyncGroups++;
        anomaly('invalid-fvh', '同步组第 4 字载荷 0x' + (word & 0xff).toString(16) +
          ' 不是合法 FVH', { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
      } else {
        if (!sync.hOk) {
          anomaly('fvh-h-mismatch', 'FVH H 位与 ' +
            (sync.tag === P.TAG.EAV ? 'EAV' : 'SAV') + ' 不符',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        }
        if (!sync.fOk) {
          anomaly('fvh-field-mismatch', 'FVH F 位与字内场位不一致',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        }
      }

      if (!sync.positionOk) {
        if (sync.tag === P.TAG.SAV) {
          // 行内合法 SAV：可追踪地拒绝它，不打断当前行。
          stats.misplacedSav++;
          anomaly('misplaced-sav', '行 ' + sync.lineNo + ' 的 x=' + sync.x0 +
            ' 出现 SAV（合法标记、异常位置），按数据忽略',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit, x: sync.x0 });
          if (line) line.issues.push('misplaced-sav');
          return;
        }
        anomaly('misplaced-eav', '行 ' + sync.lineNo + ' 的 x=' + sync.x0 +
          ' 出现 EAV（合法标记、异常位置）',
          { lineNo: sync.lineNo, fieldBit: sync.fieldBit, x: sync.x0 });
        if (line) line.issues.push('misplaced-eav');
        return;
      }

      if (sync.tag === P.TAG.SAV) openLine(sync);
      else closeLine(sync);
    }

    function openLine(sync) {
      if (line) {
        const sameLine = line.syncLineNo === sync.lineNo &&
                         line.syncFieldBit === sync.fieldBit;
        if (sameLine) {
          stats.misplacedSav++;
          line.issues.push('misplaced-sav');
          const atX = line.lastX;
          anomaly('misplaced-sav', '行 ' + sync.lineNo + ' 在采样 x≈' + atX +
            ' 处又收到 SAV（合法标记、异常位置），按数据忽略',
            { lineNo: sync.lineNo, slot: line.slotHint, x: atX });
          return;
        }
        anomaly('sav-before-eav', '行 ' + line.syncLineNo + ' 未收到 EAV 即被新 SAV 截断',
          { lineNo: line.syncLineNo });
        finishLine(null, 'sav-before-eav');
      }
      line = {
        syncLineNo: sync.lineNo,
        syncFieldBit: sync.fieldBit,
        v: sync.v,
        samples: new Uint8Array(fmt.activeWidth),
        valid: new Uint8Array(fmt.activeWidth),
        validCount: 0,
        sampleLineVotes: new Map(),
        sampleFieldVotes: [0, 0],
        sampleCount: 0,
        blankCount: 0,
        pixelCount: 0,
        lastX: -1,
        issues: [],
        slotHint: P.fieldIndexOfLine(fmt, sync.lineNo),
      };
    }

    function closeLine(sync) {
      if (!line) {
        anomaly('eav-without-sav', '收到 EAV 但没有对应 SAV（行 ' + sync.lineNo + '）',
          { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        return;
      }
      finishLine(sync);
    }

    function feedWord(word) {
      const tag = (word >>> 29) & 0x7;
      const lineNo = (word >>> 19) & 0x3ff;
      const fieldBit = (word >>> 18) & 1;
      const x = (word >>> 8) & 0x3ff;
      const payload = word & 0xff;

      if (!line) {
        stats.orphanWords++;
        if (tag === P.TAG.PIXEL) {
          stats.orphanPixels++;
          orphanPixels++;
        }
        orphanBurst++;
        return;
      }

      line.sampleCount++;
      line.sampleLineVotes.set(lineNo, (line.sampleLineVotes.get(lineNo) || 0) + 1);
      line.sampleFieldVotes[fieldBit]++;
      if (line.lastX >= 0 && x !== line.lastX + 1) {
        line.issues.push('sample-position-gap');
        anomaly('sample-position-gap', '行 ' + line.syncLineNo + ' 采样序号 ' +
          line.lastX + '→' + x, { lineNo: line.syncLineNo, x });
      }
      line.lastX = x;

      if (tag === P.TAG.PIXEL) {
        stats.pixelWords++;
        line.pixelCount++;
        if (P.isActiveSample(fmt, x)) {
          const col = P.activeXToColumn(fmt, x);
          if (col >= 0 && col < fmt.activeWidth) {
            line.samples[col] = payload;
            line.valid[col] = 1;
            line.validCount++;
            stats.pixelStored++;
          }
        } else {
          line.issues.push('pixel-outside-active');
          anomaly('pixel-outside-active', '行 ' + line.syncLineNo + ' 在 x=' + x +
            ' 出现像素', { lineNo: line.syncLineNo, x });
        }
      } else if (tag === P.TAG.BLANK) {
        stats.blankWords++;
        line.blankCount++;
      } else {
        anomaly('orphan-data', '行内出现未知标签 0x' + tag.toString(16),
          { lineNo: line.syncLineNo, x });
      }
    }

    // 流结束：若仍有打开的行，按“无 EAV”收尾（与旧 flush 一致传 null）。
    function finishStream() {
      if (line) finishLine(null);
      endOrphanBurst();
    }

    function finishLine(eavSync, reason) {
      const current = line;
      line = null;
      if (!current) return;

      // 以像素字多数决定行号/场位；同步字只作为另一票。
      let lineNo = current.syncLineNo;
      let lineVotes = 0;
      for (const [n, c] of current.sampleLineVotes) {
        if (c > lineVotes) { lineVotes = c; lineNo = n; }
      }
      const fieldBit = current.sampleFieldVotes[1] > current.sampleFieldVotes[0] ? 1 : 0;
      if (current.sampleCount > 0 && lineNo !== current.syncLineNo) {
        current.issues.push('line-number-mismatch');
        anomaly('line-number-mismatch',
          '同步行号 ' + current.syncLineNo + '，像素行号 ' + lineNo + '，取多数',
          { sync: current.syncLineNo, majority: lineNo });
      }
      if (current.sampleCount > 0 && fieldBit !== current.syncFieldBit) {
        current.issues.push('field-flag-mismatch');
        anomaly('field-flag-mismatch',
          '同步场位 ' + current.syncFieldBit + '，像素场位 ' + fieldBit + '，取多数',
          { sync: current.syncFieldBit, majority: fieldBit });
      }

      const slot = P.fieldIndexOfLine(fmt, lineNo);
      if (slot < 0) {
        stats.linesDiscarded++;
        anomaly('line-out-of-range', '行号 ' + lineNo + ' 不在 0..' +
          (fmt.linesPerFrame - 1), { lineNo });
        return;
      }

      const activePosition = P.isActiveLine(fmt, slot, lineNo);
      const expectedV = activePosition ? 0 : 1;
      if (current.v != null && current.v !== expectedV) {
        current.issues.push('vbit-mismatch');
        anomaly('vbit-mismatch',
          '行 ' + lineNo + ' V=' + current.v + '，按行位置应为 ' + expectedV,
          { lineNo, slot });
      }
      if (current.v == null) current.issues.push('invalid-fvh');

      if (reason === 'sav-before-eav') current.issues.push('short-line');

      if (activePosition && current.validCount < fmt.activeWidth) {
        current.issues.push('short-line');
        stats.linesIncomplete++;
        anomaly('short-line', '行 ' + lineNo + ' 有效像素 ' + current.validCount +
          '/' + fmt.activeWidth, { lineNo, slot, validCount: current.validCount });
      }

      const flagMismatch = fieldBit !== (slot & 1);
      if (flagMismatch) current.issues.push('field-flag-slot');

      const rec = {
        lineNo, slot, fieldBit, v: current.v,
        samples: current.samples,
        valid: current.valid,
        validCount: activePosition ? current.validCount : 0,
        activePosition,
        blankCount: current.blankCount,
        pixelCount: current.pixelCount,
        issues: current.issues,
        flagMismatch,
      };

      stats.linesFinalized++;
      if (eavSync && eavSync.v != null && current.v != null && eavSync.v !== current.v) {
        anomaly('vbit-mismatch', 'SAV/EAV 的 V 位不一致（行 ' + lineNo + '）', { lineNo });
      }
      onLineRecord(rec);
    }

    function status() {
      return {
        phase: line ? 'line-open' : (lastSync ? 'marker-locked' : 'idle'),
        lineOpen: !!line,
        syncLineNo: line ? line.syncLineNo : null,
        syncFieldBit: line ? line.syncFieldBit : null,
        lastSync,
        orphanBurst,
        orphanPixels,
      };
    }

    return { handleSync, feedWord, finishStream, status };
  }

  return { createLineLock };
});
