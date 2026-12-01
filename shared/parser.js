/* 行场解析状态机（浏览器 / Node 共用）。
 *
 * 解析器完全由 FVH 同步组驱动，不做固定字节切块：
 *   - 跨 push 调用保留不足一组的尾字（≤3 字），因此任意分包/字节切分结果一致。
 *   - SAV 开行，EAV 收行；消隐样本与有效像素分流，消隐不进入图像。
 *   - 行号、场标志、采样位置三者交叉校验；像素字与同步字矛盾时取多数并记录异常。
 *   - 场按行号范围确定槽位，跨场完成；相邻异槽场配对。
 *   - 场序标志矛盾时同时评估 natural / swapped 两种配对，用运动边界（跨场行邻接
 *     差分与场内行差分之比）决定交织，否则把两场分别标为未知场。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FieldParser = api;
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const P = typeof module === 'object' && module.exports
    ? require('./protocol.js') : root.BroadcastProtocol;

  const SEAM_THRESHOLD = 2.2;
  const SEAM_CROSS_ABS = 60;
  const INCOMPLETE_FIELD_RATIO = 0.5;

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

  class FieldParser {
    constructor(opts) {
      opts = opts || {};
      this.fmt = P.formatFor(opts.format || '625-50');
      this.seamThreshold = opts.seamThreshold != null ? opts.seamThreshold : SEAM_THRESHOLD;
      this.seamCrossAbs = opts.seamCrossAbs != null ? opts.seamCrossAbs : SEAM_CROSS_ABS;
      this.maxAnomalies = opts.maxAnomalies || 400;
      this.maxFrames = opts.maxFrames || 600;

      this.frames = [];
      this.anomalies = [];
      this.anomalyCounts = {};
      this.stats = {
        wordsIn: 0, syncGroups: 0, savGroups: 0, eavGroups: 0,
        corruptSyncGroups: 0, misplacedSav: 0, orphanWords: 0, orphanPixels: 0,
        pixelWords: 0, blankWords: 0, pixelStored: 0,
        linesFinalized: 0, linesIncomplete: 0, linesDiscarded: 0,
        fieldsCompleted: 0, fieldsUnpaired: 0, framesEmitted: 0,
      };

      this._carry = [];
      this._bytes = null;
      this._wordPos = 0;
      this._orphanBurst = 0;
      this._orphanPixels = 0;

      this._line = null;
      this._field = null;
      this._queue = [];
      this._fieldArrivalSeq = 0;
      this._presentationTicks = 0; // 以场为单位
      this._frameIndex = 0;
    }

    // ---- 公开 API -------------------------------------------------------
    pushWords(words) {
      if (!words || words.length === 0) return this;
      this.stats.wordsIn += words.length;
      const seq = this._carry.length
        ? this._carry.concat(Array.isArray(words) ? words : Array.from(words))
        : (Array.isArray(words) ? words : Array.from(words));
      let i = 0;
      while (i < seq.length) {
        if (seq.length - i >= 4) {
          const sync = this._trySync(seq, i);
          if (sync) {
            this._handleSync(sync, seq[i]);
            this._wordPos += 4;
            i += 4;
            continue;
          }
        }
        if (seq.length - i < 4) break;
        this._feedWord(seq[i]);
        this._wordPos += 1;
        i += 1;
      }
      this._carry = seq.slice(i);
      return this;
    }

    pushBytes(bytes) {
      const incoming = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
      let merged;
      if (this._bytes && this._bytes.length) {
        merged = new Uint8Array(this._bytes.length + incoming.length);
        merged.set(this._bytes, 0);
        merged.set(incoming, this._bytes.length);
      } else {
        merged = incoming;
      }
      const n = Math.floor(merged.length / 4);
      if (n > 0) {
        const words = new Array(n);
        const dv = new DataView(merged.buffer, merged.byteOffset, merged.byteLength);
        for (let i = 0; i < n; i++) words[i] = dv.getUint32(i * 4, true);
        this.pushWords(words);
      }
      const rem = merged.length - n * 4;
      this._bytes = rem ? merged.slice(merged.length - rem) : null;
      return this;
    }

    flush() {
      if (this._bytes && this._bytes.length) {
        this._anomaly('truncated-bytes', '输入末尾残留 ' + this._bytes.length + ' 字节', {});
        this._bytes = null;
      }
      if (this._carry.length) {
        const rest = this._carry;
        this._carry = [];
        for (const w of rest) {
          this._feedWord(w);
          this._wordPos += 1;
        }
      }
      if (this._line) {
        this._finishLine(null);
      }
      this._endOrphanBurst();
      if (this._field) {
        this._completeField('flush');
      }
      while (this._queue.length) {
        const f = this._queue.shift();
        this._emitUnknownField(f, 'truncated-stream');
      }
      return this;
    }

    getStats() { return Object.assign({}, this.stats, { anomalyCounts: Object.assign({}, this.anomalyCounts) }); }
    getAnomalies() { return this.anomalies.slice(); }
    getFrames() { return this.frames; }
    clearFrames() { this.frames.length = 0; }

    // ---- 同步组识别 -----------------------------------------------------
    // 依据前导码 FF 00 00 + 连续 x + 标签识别同步组；位置只作合法性判断，
    // 这样“合法标记出现在异常位置”也能被发现，而不是被当作普通数据吞掉。
    _trySync(seq, i) {
      const w0 = seq[i], w1 = seq[i + 1], w2 = seq[i + 2], w3 = seq[i + 3];
      const tag = (w0 >>> 29) & 0x7;
      if (tag !== P.TAG.SAV && tag !== P.TAG.EAV) return null;
      if (((w1 >>> 29) & 0x7) !== tag || ((w2 >>> 29) & 0x7) !== tag || ((w3 >>> 29) & 0x7) !== tag) return null;
      if ((w0 & 0xff) !== 0xff || (w1 & 0xff) !== 0x00 || (w2 & 0xff) !== 0x00) return null;

      const lineNo = (w0 >>> 19) & 0x3ff;
      const fieldBit = (w0 >>> 18) & 1;
      if (((w1 >>> 19) & 0x3ff) !== lineNo || ((w2 >>> 19) & 0x3ff) !== lineNo || ((w3 >>> 19) & 0x3ff) !== lineNo) return null;
      if (((w1 >>> 18) & 1) !== fieldBit || ((w2 >>> 18) & 1) !== fieldBit || ((w3 >>> 18) & 1) !== fieldBit) return null;

      const x0 = (w0 >>> 8) & 0x3ff;
      if (((w1 >>> 8) & 0x3ff) !== x0 + 1 ||
          ((w2 >>> 8) & 0x3ff) !== x0 + 2 ||
          ((w3 >>> 8) & 0x3ff) !== x0 + 3) return null;

      const fvh = P.decodeFvh(w3 & 0xff);
      const isEav = tag === P.TAG.EAV;
      const expectedX = isEav ? this.fmt.lineSamples - 4 : 0;
      return {
        tag, lineNo, fieldBit, x0,
        fvh,
        hOk: !!(fvh && fvh.h === (isEav ? 1 : 0)),
        fOk: !!(fvh && fvh.f === fieldBit),
        v: fvh ? fvh.v : null,
        positionOk: x0 === expectedX,
      };
    }

    _handleSync(sync, word) {
      this.stats.syncGroups++;
      if (sync.tag === P.TAG.SAV) this.stats.savGroups++;
      else this.stats.eavGroups++;
      this._endOrphanBurst();

      if (!sync.fvh) {
        this.stats.corruptSyncGroups++;
        this._anomaly('invalid-fvh', '同步组第 4 字载荷 0x' + (word & 0xff).toString(16) + ' 不是合法 FVH',
          { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
      } else {
        if (!sync.hOk) {
          this._anomaly('fvh-h-mismatch', 'FVH H 位与 ' + (sync.tag === P.TAG.EAV ? 'EAV' : 'SAV') + ' 不符',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        }
        if (!sync.fOk) {
          this._anomaly('fvh-field-mismatch', 'FVH F 位与字内场位不一致',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        }
      }

      if (!sync.positionOk) {
        if (sync.tag === P.TAG.SAV) {
          // 行内合法 SAV：可追踪地拒绝它，不打断当前行。
          this.stats.misplacedSav++;
          this._anomaly('misplaced-sav', '行 ' + sync.lineNo + ' 的 x=' + sync.x0 +
            ' 出现 SAV（合法标记、异常位置），按数据忽略',
            { lineNo: sync.lineNo, fieldBit: sync.fieldBit, x: sync.x0 });
          if (this._line) this._line.issues.push('misplaced-sav');
          return;
        }
        this._anomaly('misplaced-eav', '行 ' + sync.lineNo + ' 的 x=' + sync.x0 +
          ' 出现 EAV（合法标记、异常位置）',
          { lineNo: sync.lineNo, fieldBit: sync.fieldBit, x: sync.x0 });
        if (this._line) this._line.issues.push('misplaced-eav');
        return;
      }

      if (sync.tag === P.TAG.SAV) this._onSav(sync);
      else this._onEav(sync);
    }

    _onSav(sync) {
      if (this._line) {
        const sameLine = this._line.syncLineNo === sync.lineNo &&
                         this._line.syncFieldBit === sync.fieldBit;
        if (sameLine) {
          this.stats.misplacedSav++;
          this._line.issues.push('misplaced-sav');
          const atX = this._line.lastX;
          this._anomaly('misplaced-sav', '行 ' + sync.lineNo + ' 在采样 x≈' + atX +
            ' 处又收到 SAV（合法标记、异常位置），按数据忽略',
            { lineNo: sync.lineNo, slot: this._line.slotHint, x: atX });
          return;
        }
        this._anomaly('sav-before-eav', '行 ' + this._line.syncLineNo + ' 未收到 EAV 即被新 SAV 截断',
          { lineNo: this._line.syncLineNo });
        this._finishLine(null, 'sav-before-eav');
      }
      this._line = {
        syncLineNo: sync.lineNo,
        syncFieldBit: sync.fieldBit,
        v: sync.v,
        samples: new Uint8Array(this.fmt.activeWidth),
        valid: new Uint8Array(this.fmt.activeWidth),
        validCount: 0,
        sampleLineVotes: new Map(),
        sampleFieldVotes: [0, 0],
        sampleCount: 0,
        blankCount: 0,
        pixelCount: 0,
        lastX: -1,
        issues: [],
        slotHint: P.fieldIndexOfLine(this.fmt, sync.lineNo),
      };
    }

    _onEav(sync) {
      if (!this._line) {
        this._anomaly('eav-without-sav', '收到 EAV 但没有对应 SAV（行 ' + sync.lineNo + '）',
          { lineNo: sync.lineNo, fieldBit: sync.fieldBit });
        return;
      }
      this._finishLine(sync);
    }

    _feedWord(word) {
      const tag = (word >>> 29) & 0x7;
      const lineNo = (word >>> 19) & 0x3ff;
      const fieldBit = (word >>> 18) & 1;
      const x = (word >>> 8) & 0x3ff;
      const payload = word & 0xff;

      if (!this._line) {
        this.stats.orphanWords++;
        if (tag === P.TAG.PIXEL) {
          this.stats.orphanPixels++;
          this._orphanPixels++;
        }
        this._orphanBurst++;
        return;
      }

      const line = this._line;
      line.sampleCount++;
      line.sampleLineVotes.set(lineNo, (line.sampleLineVotes.get(lineNo) || 0) + 1);
      line.sampleFieldVotes[fieldBit]++;
      if (line.lastX >= 0 && x !== line.lastX + 1) {
        line.issues.push('sample-position-gap');
        this._anomaly('sample-position-gap', '行 ' + line.syncLineNo + ' 采样序号 ' + line.lastX + '→' + x,
          { lineNo: line.syncLineNo, x });
      }
      line.lastX = x;

      if (tag === P.TAG.PIXEL) {
        this.stats.pixelWords++;
        line.pixelCount++;
        if (P.isActiveSample(this.fmt, x)) {
          const col = P.activeXToColumn(this.fmt, x);
          if (col >= 0 && col < this.fmt.activeWidth) {
            line.samples[col] = payload;
            line.valid[col] = 1;
            line.validCount++;
            this.stats.pixelStored++;
          }
        } else {
          line.issues.push('pixel-outside-active');
          this._anomaly('pixel-outside-active', '行 ' + line.syncLineNo + ' 在 x=' + x + ' 出现像素',
            { lineNo: line.syncLineNo, x });
        }
      } else if (tag === P.TAG.BLANK) {
        this.stats.blankWords++;
        line.blankCount++;
      } else {
        this._anomaly('orphan-data', '行内出现未知标签 0x' + tag.toString(16),
          { lineNo: line.syncLineNo, x });
      }
    }

    _endOrphanBurst() {
      if (this._orphanBurst > 0) {
        this._anomaly('orphan-data', '无同步标记的数据 ' + this._orphanBurst +
          ' 字（其中像素 ' + this._orphanPixels + '）',
          { words: this._orphanBurst, pixels: this._orphanPixels });
        this._orphanBurst = 0;
        this._orphanPixels = 0;
      }
    }

    // ---- 行结束 ---------------------------------------------------------
    _finishLine(eavSync, reason) {
      const line = this._line;
      this._line = null;
      if (!line) return;

      // 以像素字多数决定行号/场位；同步字只作为另一票。
      let lineNo = line.syncLineNo;
      let lineVotes = 0;
      for (const [n, c] of line.sampleLineVotes) {
        if (c > lineVotes) { lineVotes = c; lineNo = n; }
      }
      const fieldBit = line.sampleFieldVotes[1] > line.sampleFieldVotes[0] ? 1 : 0;
      if (line.sampleCount > 0 && lineNo !== line.syncLineNo) {
        line.issues.push('line-number-mismatch');
        this._anomaly('line-number-mismatch',
          '同步行号 ' + line.syncLineNo + '，像素行号 ' + lineNo + '，取多数',
          { sync: line.syncLineNo, majority: lineNo });
      }
      if (line.sampleCount > 0 && fieldBit !== line.syncFieldBit) {
        line.issues.push('field-flag-mismatch');
        this._anomaly('field-flag-mismatch',
          '同步场位 ' + line.syncFieldBit + '，像素场位 ' + fieldBit + '，取多数',
          { sync: line.syncFieldBit, majority: fieldBit });
      }

      const slot = P.fieldIndexOfLine(this.fmt, lineNo);
      if (slot < 0) {
        this.stats.linesDiscarded++;
        this._anomaly('line-out-of-range', '行号 ' + lineNo + ' 不在 0..' + (this.fmt.linesPerFrame - 1),
          { lineNo });
        return;
      }

      const activePosition = P.isActiveLine(this.fmt, slot, lineNo);
      const expectedV = activePosition ? 0 : 1;
      if (line.v != null && line.v !== expectedV) {
        line.issues.push('vbit-mismatch');
        this._anomaly('vbit-mismatch',
          '行 ' + lineNo + ' V=' + line.v + '，按行位置应为 ' + expectedV,
          { lineNo, slot });
      }
      if (line.v == null) line.issues.push('invalid-fvh');

      if (reason === 'sav-before-eav') line.issues.push('short-line');

      if (activePosition && line.validCount < this.fmt.activeWidth) {
        line.issues.push('short-line');
        this.stats.linesIncomplete++;
        this._anomaly('short-line', '行 ' + lineNo + ' 有效像素 ' + line.validCount + '/' + this.fmt.activeWidth,
          { lineNo, slot, validCount: line.validCount });
      }

      const flagMismatch = fieldBit !== (slot & 1);
      if (flagMismatch) {
        line.issues.push('field-flag-slot');
      }

      const rec = {
        lineNo, slot, fieldBit, v: line.v,
        samples: line.samples,
        valid: line.valid,
        validCount: activePosition ? line.validCount : 0,
        activePosition,
        blankCount: line.blankCount,
        pixelCount: line.pixelCount,
        issues: line.issues,
        flagMismatch,
      };

      this.stats.linesFinalized++;
      this._accumulateLine(rec);
      if (eavSync && eavSync.v != null && line.v != null && eavSync.v !== line.v) {
        this._anomaly('vbit-mismatch', 'SAV/EAV 的 V 位不一致（行 ' + lineNo + '）', { lineNo });
      }
    }

    _newField(slot) {
      const range = this.fmt.fieldRanges[slot];
      return {
        slot,
        lines: new Map(),
        expectedLines: range[1] - range[0] + 1,
        firstLine: null,
        lastLine: null,
        activeLines: 0,
        expectedActiveLines: this.fmt.activeLinesPerField,
        flagVotes: [0, 0],
        flagMismatch: 0,
        activePixels: 0,
        blankSamples: 0,
        auxSamples: 0,
        issues: [],
        arrivalSeq: this._fieldArrivalSeq++,
        orderJumps: 0,
      };
    }

    _accumulateLine(rec) {
      // 若行号已属于另一槽，切换场。
      if (this._field && this._field.slot !== rec.slot) {
        this._completeField('slot-change');
      }
      if (!this._field) this._field = this._newField(rec.slot);
      if (this._field.lines.has(rec.lineNo)) {
        this._completeField('duplicate-line');
        this._field = this._newField(rec.slot);
      }
      const field = this._field;
      if (field.firstLine == null) field.firstLine = rec.lineNo;
      if (field.lastLine != null && rec.lineNo > field.lastLine + 1) {
        field.orderJumps++;
        this._anomaly('line-order-jump', '场 ' + field.slot + ' 行号 ' + field.lastLine + '→' + rec.lineNo,
          { slot: field.slot, lineNo: rec.lineNo });
      }
      field.lastLine = rec.lineNo;
      field.lines.set(rec.lineNo, rec);
      field.flagVotes[rec.fieldBit]++;
      if (rec.flagMismatch) field.flagMismatch++;
      if (rec.activePosition) field.activeLines++;
      field.activePixels += rec.validCount;
      field.blankSamples += rec.blankCount;
    }

    _completeField(reason) {
      const field = this._field;
      this._field = null;
      if (!field || field.lines.size === 0) return;
      field.reason = reason;
      field.lineCount = field.lines.size;
      field.completeness = field.lineCount / field.expectedLines;
      field.majorityFlag = field.flagVotes[1] > field.flagVotes[0] ? 1 : 0;
      field.expectedFlag = field.slot & 1;
      if (field.completeness < 1) {
        field.issues.push('incomplete-field');
        this._anomaly('incomplete-field',
          '场槽 ' + field.slot + ' 行数 ' + field.lineCount + '/' + field.expectedLines,
          { slot: field.slot });
      }
      if (field.flagMismatch) {
        field.issues.push('field-flag-slot');
      }
      if (field.expectedActiveLines && field.activeLines !== field.expectedActiveLines) {
        this._anomaly('pixel-count-mismatch',
          '场槽 ' + field.slot + ' 有效行 ' + field.activeLines + '/' + field.expectedActiveLines,
          { slot: field.slot });
      }
      this.stats.fieldsCompleted++;
      if (this.fmt.kind === 'progressive' || this.fmt.fieldsPerFrame === 1 || this.fmt.fieldRanges.length === 1) {
        // 单场即整帧的格式：直接成帧，不进入配对队列。
        this._emitProgressiveField(field);
        return;
      }
      this._queue.push(field);
      this._drainQueue(false);
    }

    _drainQueue(final) {
      while (this._queue.length >= 2) {
        const a = this._queue[0];
        const b = this._queue[1];
        if (a.slot === b.slot) {
          this._queue.shift();
          this._emitUnknownField(a, 'missing-field');
          continue;
        }
        this._queue.shift();
        this._queue.shift();
        this._emitPair(a, b);
      }
      if (final) {
        while (this._queue.length) {
          this._emitUnknownField(this._queue.shift(), 'truncated-stream');
        }
      }
    }

    // ---- 合场与运动边界 -------------------------------------------------
    _fieldConflict(a, b) {
      if (a.flagMismatch > 0 || b.flagMismatch > 0) return 'field-flag-conflict';
      if (a.majorityFlag === b.majorityFlag) return 'same-field-flag';
      if (a.majorityFlag !== a.expectedFlag || b.majorityFlag !== b.expectedFlag) return 'field-flag-conflict';
      return null;
    }

    // 运动边界评分。
    //
    // 交织画面里，两场在同一“场内行号”r 上垂直相邻：偶场第 r 行正位于奇场
    // 第 r 行上方。若两场同属一帧，跨场差分应接近同场相邻行差分；若内容错帧，
    // 跨场差分显著偏大。两种交织顺序只是交换哪一场占偶数显示行，垂直邻接对
    // 集合不变，因此本指标与顺序无关；顺序由场序标志表达，标志矛盾时两者都
    // 保留，本指标只回答“是否属于同一帧”。
    _seamScore(a, b) {
      const W = this.fmt.activeWidth;
      const H = this.fmt.imageHeight;
      const rowsA = new Map();
      const rowsB = new Map();
      for (const [lineNo, rec] of a.lines) {
        if (!rec.activePosition) continue;
        const r = P.rowInField(this.fmt, a.slot, lineNo);
        if (r >= 0 && r < this.fmt.activeLinesPerField) rowsA.set(r, rec);
      }
      for (const [lineNo, rec] of b.lines) {
        if (!rec.activePosition) continue;
        const r = P.rowInField(this.fmt, b.slot, lineNo);
        if (r >= 0 && r < this.fmt.activeLinesPerField) rowsB.set(r, rec);
      }
      const nRows = this.fmt.activeLinesPerField;
      // 排除顶部彩条、右侧行码与底部帧号等“逐行变化但仍应稳定”的区域，
      // 只测量画面主体的运动纹理。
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

    _diffPair(ra, rb, x0, x1) {
      if (!ra || !rb) return null;
      let sum = 0, n = 0;
      for (let x = x0; x < x1; x++) {
        const va = ra.valid[x], vb = rb.valid[x];
        if (!va || !vb) continue;
        sum += Math.abs(ra.samples[x] - rb.samples[x]);
        n++;
      }
      return n ? { sum, n } : null;
    }

    _emitPair(a, b) {
      const conflictReason = this._fieldConflict(a, b);
      const seam = this._seamScore(a, b);
      const incomplete = a.completeness < INCOMPLETE_FIELD_RATIO || b.completeness < INCOMPLETE_FIELD_RATIO;

      if (incomplete) {
        this._anomaly('incomplete-field', '合场被拒：场完整性不足（槽 ' + a.slot + '=' +
          a.completeness.toFixed(2) + '，槽 ' + b.slot + '=' + b.completeness.toFixed(2) + '）',
          { slots: [a.slot, b.slot] });
        this._emitUnknownField(a, 'incomplete-field', { seam });
        this._emitUnknownField(b, 'incomplete-field', { seam });
        return;
      }

      if (!conflictReason) {
        this._emitInterlaced(a, b, false, {
          conflict: false, seam, chosen: 'natural',
          pairings: {
            natural: { mapping: 'natural', score: seam.score },
            swapped: { mapping: 'swapped', score: seam.score },
            chosen: 'natural', retainedBoth: false,
          },
        });
        return;
      }

      // 场序标志矛盾：两种配对都保留在记录里；顺序无法由标志判定，
      // 只能借运动边界判断这两场是否属于同一帧。
      this._anomaly('field-order-conflict', '两场场序标志矛盾（' + conflictReason + '），保留两种配对',
        { slots: [a.slot, b.slot], fields: [a.majorityFlag, b.majorityFlag] });
      const pairings = {
        natural: { mapping: 'natural', topField: a.slot, bottomField: b.slot, score: seam.score },
        swapped: { mapping: 'swapped', topField: b.slot, bottomField: a.slot, score: seam.score },
        chosen: 'unresolved', retainedBoth: true,
      };
      const acceptable = Number.isFinite(seam.score) && seam.score <= this.seamThreshold &&
                         seam.cross <= this.seamCrossAbs && seam.crossN > 0 && seam.sameN > 0;
      if (acceptable) {
        this._emitInterlaced(a, b, false, {
          conflict: true, conflictReason, pairings, seam, chosen: 'unresolved',
        });
      } else {
        this._anomaly('motion-ambiguity',
          '运动边界不连续（cross=' + seam.cross.toFixed(2) + '，same=' + seam.same.toFixed(2) +
          '，score=' + (Number.isFinite(seam.score) ? seam.score.toFixed(2) : '∞') + '），两场标为未知场',
          { slots: [a.slot, b.slot] });
        this._emitUnknownField(a, 'field-order-conflict', { pairings, seam });
        this._emitUnknownField(b, 'field-order-conflict', { pairings, seam });
      }
    }

    _emitProgressiveField(field) {
      const image = this._renderWeave([field], false, 'progressive');
      const summaries = [Object.assign(this._fieldSummary(field), {
        rowLine: image.fieldRows[0].rowLine,
        rowState: image.fieldRows[0].rowState,
      })];
      const time = this._takeTime(1);
      const frame = {
        index: this._frameIndex++,
        kind: 'interlaced',
        format: this.fmt.id,
        width: this.fmt.activeWidth,
        height: this.fmt.imageHeight,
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
          expectedActiveLines: this.fmt.activeLinesPerField,
          completeness: [field.completeness],
        },
        issues: this._frameIssues([field]),
      };
      this._pushFrame(frame);
      this._releaseFields([field]);
    }

    _emitInterlaced(a, b, swap, diag) {
      const source = [a, b];
      const image = this._renderWeave(source, swap, 'interlaced');
      const summaries = source.map((f, i) => Object.assign(this._fieldSummary(f), {
        rowLine: image.fieldRows[i].rowLine,
        rowState: image.fieldRows[i].rowState,
      }));
      const time = this._takeTime(1);
      const frame = {
        index: this._frameIndex++,
        kind: 'interlaced',
        format: this.fmt.id,
        width: this.fmt.activeWidth,
        height: this.fmt.imageHeight,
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
          expectedActiveLines: this.fmt.activeLinesPerField,
          completeness: [a.completeness, b.completeness],
        },
        issues: this._frameIssues([a, b]),
      };
      this._pushFrame(frame);
      this._releaseFields([a, b]);
    }

    _emitUnknownField(field, reason, extra) {
      const image = this._renderWeave([field], false, 'unknown-field', true);
      const summaries = [Object.assign(this._fieldSummary(field), {
        rowLine: image.fieldRows[0].rowLine,
        rowState: image.fieldRows[0].rowState,
      })];
      const time = this._takeTime(1);
      const info = {
        seam: extra && extra.seam ? extra.seam : null,
        pairings: extra && extra.pairings ? extra.pairings : null,
      };
      const frame = {
        index: this._frameIndex++,
        kind: 'unknown-field',
        format: this.fmt.id,
        width: this.fmt.activeWidth,
        height: this.fmt.imageHeight,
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
          expectedActiveLines: this.fmt.activeLinesPerField,
          completeness: [field.completeness],
        },
        issues: this._frameIssues([field], reason),
      };
      this.stats.fieldsUnpaired++;
      this._pushFrame(frame);
      this._releaseFields([field]);
    }

    _renderWeave(fields, swap, kind, single) {
      const W = this.fmt.activeWidth;
      const H = this.fmt.imageHeight;
      const luma = new Uint8Array(W * H);
      const valid = new Uint8Array(W * H);
      const validRows = new Uint8Array(H);
      const rowLine = new Uint16Array(H).fill(0xffff);
      const rowState = new Uint8Array(H);
      let rowsWritten = 0;
      const fieldRows = fields.map(() => ({ rowState: new Uint8Array(H), rowLine: new Uint16Array(H).fill(0xffff) }));
      let fieldIdx = -1;
      for (const f of fields) {
        fieldIdx++;
        for (const [lineNo, rec] of f.lines) {
          if (!rec.activePosition) continue;
          let row;
          if (this.fmt.kind === 'progressive') {
            row = P.rowInField(this.fmt, f.slot, lineNo);
          } else if (single) {
            row = P.rowInField(this.fmt, f.slot, lineNo) * 2 + f.slot;
          } else {
            row = P.rowInField(this.fmt, f.slot, lineNo) * 2 + (f.slot ^ (swap ? 1 : 0));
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
          if (rec.validCount < this.fmt.activeWidth) fs.rowState[row] = 3;
          rowState[row] = fs.rowState[row];
        }
      }
      return { luma, valid, validRows, rowsWritten, rowLine, rowState, fieldRows };
    }

    _frameIssues(fields, reason) {
      const issues = new Set();
      if (reason) issues.add(reason);
      for (const f of fields) {
        for (const i of f.issues) issues.add(i);
        if (f.flagMismatch) issues.add('field-flag-slot');
        if (f.completeness < 1) issues.add('incomplete-field');
        // 行级问题记在每行记录里，汇总到帧，界面才能按帧提示异常。
        if (f.lines) {
          for (const rec of f.lines.values()) {
            for (const i of rec.issues) issues.add(i);
          }
        }
      }
      return Array.from(issues);
    }

    _fieldSummary(f) {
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

    // 呈现时间以帧为单位：每输出一帧推进一个帧周期（隔行两场 = 1 帧）。
    _takeTime(frames) {
      const ticks = this._presentationTicks;
      this._presentationTicks += frames;
      const num = ticks * this.fmt.frameRateDen;
      const den = this.fmt.frameRateNum;
      return { num, den, ms: (num / den) * 1000 };
    }

    _pushFrame(frame) {
      this.stats.framesEmitted++;
      this.frames.push(frame);
      if (this.frames.length > this.maxFrames) this.frames.shift();
    }

    _releaseFields(fields) {
      for (const f of fields) { f.lines = null; }
    }

    _anomaly(code, detail, ctx) {
      this.anomalyCounts[code] = (this.anomalyCounts[code] || 0) + 1;
      const info = ANOMALY_INFO[code] || { severity: 'warning', label: code };
      if (this.anomalies.length >= this.maxAnomalies) this.anomalies.shift();
      this.anomalies.push({
        code, severity: info.severity, label: info.label,
        detail, wordIndex: this._wordPos,
        lineNo: ctx && ctx.lineNo != null ? ctx.lineNo : null,
        slot: ctx && ctx.slot != null ? ctx.slot : null,
        fieldBit: ctx && ctx.fieldBit != null ? ctx.fieldBit : null,
        x: ctx && ctx.x != null ? ctx.x : null,
      });
    }
  }

  function parseBytes(bytes, opts) {
    const parser = new FieldParser(opts);
    parser.pushBytes(bytes);
    parser.flush();
    return parser;
  }

  return {
    FieldParser, parseBytes, ANOMALY_INFO, SEAM_THRESHOLD, SEAM_CROSS_ABS,
    formatTimecode, hashLuma,
  };
});
