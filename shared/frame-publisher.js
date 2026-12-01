/* 像素发布层（FramePublisher）：消费 FieldLock 交付的场，完成场配对判定、
 * 运动边界评分、交织/未知场渲染与呈现时间累计，输出不可变帧记录。
 *
 * 时间参考契约（半行同步丢失恢复后不得跳代）：
 *   呈现 ticks 只在“实际发布一帧”时 +1，与行号、场槽、同步是否丢失无关。
 *   因此片段删除半行同步导致某帧少行/成未知场，时间序列仍严格按发布
 *   序号递增；恢复后首场的 timeMs 接续上一发布帧，不会按信号内行号重锚。
 *
 * 等价性边界：本层输出的 frame.luma / frame.checksum / 时间与旧
 * FieldParser 逐字段一致（test/layers.test.js 用 golden-traces.json 锁定）。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FramePublisher = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const SEAM_THRESHOLD = 2.2;
  const SEAM_CROSS_ABS = 60;
  const INCOMPLETE_FIELD_RATIO = 0.5;

  function hashLuma(luma) {
    let h = 0x811c9dc5;
    for (let i = 0; i < luma.length; i++) {
      h ^= luma[i];
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }

  function formatTimecode(ms) {
    const total = Math.max(0, ms);
    const h = Math.floor(total / 3600000);
    const m = Math.floor(total / 60000) % 60;
    const s = Math.floor(total / 1000) % 60;
    const msec = Math.floor(total) % 1000;
    const pad = (n, w) => String(n).padStart(w || 2, '0');
    return pad(h) + ':' + pad(m) + ':' + pad(s) + '.' + pad(msec, 3);
  }

  function createFramePublisher(deps) {
    const P = deps.protocol;
    const fmt = deps.format;
    const reporter = deps.reporter;
    const stats = deps.stats;
    const frames = deps.frames || [];
    const maxFrames = deps.maxFrames || 600;
    const seamThreshold = deps.seamThreshold != null ? deps.seamThreshold : SEAM_THRESHOLD;
    const seamCrossAbs = deps.seamCrossAbs != null ? deps.seamCrossAbs : SEAM_CROSS_ABS;

    let frameIndex = 0;
    let presentationTicks = 0; // 以发布帧为单位

    function anomaly(code, detail, ctx) { reporter.record(code, detail, ctx); }

    // ---- 运动边界评分（与旧实现逐行一致） ----
    function seamScore(a, b) {
      const W = fmt.activeWidth;
      const nRows = fmt.activeLinesPerField;
      const rowsA = new Map();
      const rowsB = new Map();
      for (const [lineNo, rec] of a.lines) {
        if (!rec.activePosition) continue;
        const r = P.rowInField(fmt, a.slot, lineNo);
        if (r >= 0 && r < nRows) rowsA.set(r, rec);
      }
      for (const [lineNo, rec] of b.lines) {
        if (!rec.activePosition) continue;
        const r = P.rowInField(fmt, b.slot, lineNo);
        if (r >= 0 && r < nRows) rowsB.set(r, rec);
      }
      // 排除顶部彩条、右侧行码与底部帧号等逐行变化但应稳定的区域。
      const x0 = Math.floor(W * 0.05), x1 = Math.floor(W * 0.78);
      const r0 = Math.floor(nRows * 0.03), r1 = Math.floor(nRows * 0.96);
      let crossSum = 0, crossN = 0, sameSum = 0, sameN = 0;
      for (let r = r0; r < r1; r++) {
        const ra = rowsA.get(r), rb = rowsB.get(r);
        if (ra && rb) {
          for (let x = x0; x < x1; x++) {
            if (!ra.valid[x] || !rb.valid[x]) continue;
            crossSum += Math.abs(ra.samples[x] - rb.samples[x]);
            crossN++;
          }
        }
        const ra2 = rowsA.get(r + 1);
        if (ra && ra2) {
          for (let x = x0; x < x1; x++) {
            if (!ra.valid[x] || !ra2.valid[x]) continue;
            sameSum += Math.abs(ra.samples[x] - ra2.samples[x]);
            sameN++;
          }
        }
        const rb2 = rowsB.get(r + 1);
        if (rb && rb2) {
          for (let x = x0; x < x1; x++) {
            if (!rb.valid[x] || !rb2.valid[x]) continue;
            sameSum += Math.abs(rb.samples[x] - rb2.samples[x]);
            sameN++;
          }
        }
      }
      const cross = crossN ? crossSum / crossN : 0;
      const same = sameN ? sameSum / sameN : 0;
      const score = crossN && sameN ? cross / (same + 0.5) : Infinity;
      return { cross, same, score, crossN, sameN };
    }

    function fieldConflict(a, b) {
      if (a.flagMismatch > 0 || b.flagMismatch > 0) return 'field-flag-conflict';
      if (a.majorityFlag === b.majorityFlag) return 'same-field-flag';
      if (a.majorityFlag !== a.expectedFlag || b.majorityFlag !== b.expectedFlag) {
        return 'field-flag-conflict';
      }
      return null;
    }

    // ---- 对外三种交付入口（由 FieldLock 调用） ----
    function consumeProgressive(field) {
      emitProgressive(field);
    }

    function consumePair(a, b) {
      const conflictReason = fieldConflict(a, b);
      const seam = seamScore(a, b);
      const incomplete = a.completeness < INCOMPLETE_FIELD_RATIO ||
                         b.completeness < INCOMPLETE_FIELD_RATIO;

      if (incomplete) {
        anomaly('incomplete-field', '合场被拒：场完整性不足（槽 ' + a.slot + '=' +
          a.completeness.toFixed(2) + '，槽 ' + b.slot + '=' + b.completeness.toFixed(2) + '）',
          { slots: [a.slot, b.slot] });
        emitUnknown(a, 'incomplete-field', { seam });
        emitUnknown(b, 'incomplete-field', { seam });
        return;
      }

      if (!conflictReason) {
        emitInterlaced(a, b, false, {
          conflict: false, seam, chosen: 'natural',
          pairings: {
            natural: { mapping: 'natural', score: seam.score },
            swapped: { mapping: 'swapped', score: seam.score },
            chosen: 'natural', retainedBoth: false,
          },
        });
        return;
      }

      // 场序标志矛盾：两种配对都保留；顺序无法由标志判定，只能借运动边界
      // 判断这两场是否属于同一帧。
      anomaly('field-order-conflict', '两场场序标志矛盾（' + conflictReason + '），保留两种配对',
        { slots: [a.slot, b.slot], fields: [a.majorityFlag, b.majorityFlag] });
      const pairings = {
        natural: { mapping: 'natural', topField: a.slot, bottomField: b.slot, score: seam.score },
        swapped: { mapping: 'swapped', topField: b.slot, bottomField: a.slot, score: seam.score },
        chosen: 'unresolved', retainedBoth: true,
      };
      const acceptable = Number.isFinite(seam.score) && seam.score <= seamThreshold &&
                         seam.cross <= seamCrossAbs && seam.crossN > 0 && seam.sameN > 0;
      if (acceptable) {
        emitInterlaced(a, b, false, {
          conflict: true, conflictReason, pairings, seam, chosen: 'unresolved',
        });
      } else {
        anomaly('motion-ambiguity',
          '运动边界不连续（cross=' + seam.cross.toFixed(2) + '，same=' + seam.same.toFixed(2) +
          '，score=' + (Number.isFinite(seam.score) ? seam.score.toFixed(2) : '∞') + '），两场标为未知场',
          { slots: [a.slot, b.slot] });
        emitUnknown(a, 'field-order-conflict', { pairings, seam });
        emitUnknown(b, 'field-order-conflict', { pairings, seam });
      }
    }

    function emitUnknown(field, reason, extra) {
      const image = renderWeave([field], false, 'unknown-field', true);
      const summaries = [Object.assign(fieldSummary(field), {
        rowLine: image.fieldRows[0].rowLine,
        rowState: image.fieldRows[0].rowState,
      })];
      const time = takeTime(1);
      const info = {
        seam: extra && extra.seam ? extra.seam : null,
        pairings: extra && extra.pairings ? extra.pairings : null,
      };
      const frame = {
        index: frameIndex++,
        kind: 'unknown-field',
        format: fmt.id,
        width: fmt.activeWidth,
        height: fmt.imageHeight,
        luma: image.luma,
        valid: image.valid,
        checksum: hashLuma(image.luma),
        validRows: image.validRows,
        timeNum: time.num, timeDen: time.den, timeMs: time.ms,
        timecode: formatTimecode(time.ms),
        fields: summaries,
        fieldOrder: [field.slot],
        fieldOrderConflict: reason === 'field-order-conflict',
        conflictReason: reason,
        pairings: info.pairings,
        chosenMapping: null,
        diagnostics: {
          seam: info.seam,
          fieldSlots: [field.slot],
          flags: [field.majorityFlag],
          expectedFlags: [field.expectedFlag],
          lineCounts: [field.lines.size],
          expectedLineCounts: [field.expectedLines],
          activeLines: [field.activeLines],
          expectedActiveLines: fmt.activeLinesPerField,
          completeness: [field.completeness],
        },
        issues: frameIssues([field], reason),
      };
      stats.fieldsUnpaired++;
      pushFrame(frame);
      releaseFields([field]);
      return frame;
    }

    function emitProgressive(field) {
      const image = renderWeave([field], false, 'progressive');
      const summaries = [Object.assign(fieldSummary(field), {
        rowLine: image.fieldRows[0].rowLine,
        rowState: image.fieldRows[0].rowState,
      })];
      const time = takeTime(1);
      const frame = {
        index: frameIndex++,
        kind: 'interlaced',
        format: fmt.id,
        width: fmt.activeWidth,
        height: fmt.imageHeight,
        luma: image.luma,
        valid: image.valid,
        checksum: hashLuma(image.luma),
        validRows: image.validRows,
        timeNum: time.num, timeDen: time.den, timeMs: time.ms,
        timecode: formatTimecode(time.ms),
        fields: summaries,
        fieldOrder: [field.slot],
        fieldOrderConflict: false,
        conflictReason: null,
        pairings: null,
        chosenMapping: null,
        diagnostics: {
          seam: null,
          fieldSlots: [field.slot],
          flags: [field.majorityFlag],
          expectedFlags: [field.expectedFlag],
          lineCounts: [field.lines.size],
          expectedLineCounts: [field.expectedLines],
          activeLines: [field.activeLines],
          expectedActiveLines: fmt.activeLinesPerField,
          completeness: [field.completeness],
        },
        issues: frameIssues([field]),
      };
      pushFrame(frame);
      releaseFields([field]);
      return frame;
    }

    function emitInterlaced(a, b, swap, diag) {
      const source = [a, b];
      const image = renderWeave(source, swap, 'interlaced');
      const summaries = source.map((f, i) => Object.assign(fieldSummary(f), {
        rowLine: image.fieldRows[i].rowLine,
        rowState: image.fieldRows[i].rowState,
      }));
      const time = takeTime(1);
      const frame = {
        index: frameIndex++,
        kind: 'interlaced',
        format: fmt.id,
        width: fmt.activeWidth,
        height: fmt.imageHeight,
        luma: image.luma,
        valid: image.valid,
        checksum: hashLuma(image.luma),
        validRows: image.validRows,
        timeNum: time.num, timeDen: time.den, timeMs: time.ms,
        timecode: formatTimecode(time.ms),
        fields: summaries,
        fieldOrder: [a.slot, b.slot],
        fieldOrderConflict: !!diag.conflict,
        conflictReason: diag.conflictReason || null,
        pairings: diag.pairings || null,
        chosenMapping: diag.chosen || 'natural',
        diagnostics: {
          seam: diag.seam,
          fieldSlots: [a.slot, b.slot],
          flags: [a.majorityFlag, b.majorityFlag],
          expectedFlags: [a.expectedFlag, b.expectedFlag],
          lineCounts: [a.lines.size, b.lines.size],
          expectedLineCounts: [a.expectedLines, b.expectedLines],
          activeLines: [a.activeLines, b.activeLines],
          expectedActiveLines: fmt.activeLinesPerField,
          completeness: [a.completeness, b.completeness],
        },
        issues: frameIssues([a, b]),
      };
      pushFrame(frame);
      releaseFields([a, b]);
      return frame;
    }

    // ---- 渲染（与旧 _renderWeave 一致） ----
    function renderWeave(fieldsList, swap, kind, single) {
      const W = fmt.activeWidth;
      const H = fmt.imageHeight;
      const luma = new Uint8Array(W * H);
      const valid = new Uint8Array(W * H);
      const validRows = new Uint8Array(H);
      const rowLine = new Uint16Array(H).fill(0xffff);
      const rowState = new Uint8Array(H);
      let rowsWritten = 0;
      const fieldRows = fieldsList.map(() => ({
        rowState: new Uint8Array(H),
        rowLine: new Uint16Array(H).fill(0xffff),
      }));
      let fieldIdx = -1;
      for (const f of fieldsList) {
        fieldIdx++;
        for (const [lineNo, rec] of f.lines) {
          if (!rec.activePosition) continue;
          let row;
          if (fmt.kind === 'progressive') {
            row = P.rowInField(fmt, f.slot, lineNo);
          } else if (single) {
            row = P.rowInField(fmt, f.slot, lineNo) * 2 + f.slot;
          } else {
            row = P.rowInField(fmt, f.slot, lineNo) * 2 + (f.slot ^ (swap ? 1 : 0));
          }
          if (row < 0 || row >= H) continue;
          const base = row * W;
          for (let x = 0; x < W; x++) {
            if (rec.valid[x]) { luma[base + x] = rec.samples[x]; valid[base + x] = 1; }
          }
          if (rec.validCount > 0) { validRows[row] = 1; rowsWritten++; }
          rowLine[row] = lineNo;
          const fs = fieldRows[fieldIdx];
          fs.rowLine[row] = lineNo;
          fs.rowState[row] = rec.issues.length ? 2 : 1;
          if (rec.validCount < fmt.activeWidth) fs.rowState[row] = 3;
          rowState[row] = fs.rowState[row];
        }
      }
      return { luma, valid, validRows, rowsWritten, rowLine, rowState, fieldRows };
    }

    function frameIssues(fieldsList, reason) {
      const issues = new Set();
      if (reason) issues.add(reason);
      for (const f of fieldsList) {
        for (const i of f.issues) issues.add(i);
        if (f.flagMismatch) issues.add('field-flag-slot');
        if (f.completeness < 1) issues.add('incomplete-field');
        if (f.lines) {
          for (const rec of f.lines.values()) {
            for (const i of rec.issues) issues.add(i);
          }
        }
      }
      return Array.from(issues);
    }

    function fieldSummary(f) {
      return {
        slot: f.slot,
        flag: f.majorityFlag,
        expectedFlag: f.expectedFlag,
        flagMismatch: f.flagMismatch,
        lineCount: f.lines ? f.lines.size : f.lineCount,
        expectedLines: f.expectedLines,
        activeLines: f.activeLines,
        expectedActiveLines: f.expectedActiveLines,
        completeness: f.completeness,
        firstLine: f.firstLine,
        lastLine: f.lastLine,
        orderJumps: f.orderJumps,
        activePixels: f.activePixels,
        blankSamples: f.blankSamples,
        arrivalSeq: f.arrivalSeq,
        issues: f.issues.slice(),
      };
    }

    // 呈现时间以发布帧为单位：每输出一帧推进一个帧周期
    // （隔行两场 = 1 帧；未成帧的单场也占一个帧周期）。
    function takeTime(frames) {
      const ticks = presentationTicks;
      presentationTicks += frames;
      const num = ticks * fmt.frameRateDen;
      const den = fmt.frameRateNum;
      return { num, den, ms: (num / den) * 1000 };
    }

    function pushFrame(frame) {
      stats.framesEmitted++;
      frames.push(frame);
      if (frames.length > maxFrames) frames.shift();
    }

    function releaseFields(fieldsList) {
      for (const f of fieldsList) { f.lines = null; }
    }

    function status() {
      return {
        phase: frames.length ? 'publishing' : 'idle',
        framesEmitted: frames.length,
        presentationTicks,
        frameIndex,
      };
    }

    return {
      consumeProgressive, consumePair, emitUnknown,
      status, hashLuma, formatTimecode,
      SEAM_THRESHOLD, SEAM_CROSS_ABS, INCOMPLETE_FIELD_RATIO,
    };
  }

  return { createFramePublisher, hashLuma, formatTimecode, SEAM_THRESHOLD, SEAM_CROSS_ABS };
});
