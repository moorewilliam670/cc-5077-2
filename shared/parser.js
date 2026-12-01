/* 行场恢复门面与兼容入口（浏览器 / Node 共用）。
 *
 * 本文件不再包含状态机实现，只把四个独立分层装配成一条流水线：
 *
 *   WordStream（字流缓存/分包残量）
 *     -> SyncMarker（跨包同步标记识别，无状态）
 *     -> LineLock（行锁定：SAV 开 / EAV 收，输出 LineRecord）
 *     -> FieldLock（场锁定：行槽累积 + 配对队列，与行锁定独立）
 *     -> FramePublisher（配对/运动边界/像素发布/呈现时间）
 *
 * 回调分包只影响 WordStream 的残量切分，永远不决定状态机边界；
 * 各层通过契约交换可消费数据（LineRecord / FieldRecord / Frame）与
 * 待确认格式（SyncMark / 未决残量 / 异常码）。
 *
 * 兼容性：FieldParser / parseBytes / ANOMALY_INFO / formatTimecode /
 * hashLuma 等旧入口与 getStats/getAnomalies/getFrames/clearFrames、
 * pushWords/pushBytes/flush 签名全部保留，旧调用方（CLI、测试、面板）
 * 无需改接即可运行；新调用方应直接使用各层工厂与 syncLayerStatus()。
 */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    // 浏览器兼容契约（重构前）：window.FieldParser 是整个 API 命名空间，
    // 面板以 window.FieldParser.FieldParser / .ANOMALY_INFO 访问。
    root.FieldParser = api;
    root.ParserLayers = api;
  }
})(typeof self !== 'undefined' ? self : this, function (root) {
  'use strict';

  const IS_NODE = typeof module === 'object' && module.exports;
  const P = IS_NODE ? require('./protocol.js') : root.BroadcastProtocol;
  const Catalog = IS_NODE ? require('./sync-catalog.js') : root.SyncCatalog;
  const WordStreamMod = IS_NODE ? require('./word-stream.js') : root.WordStream;
  const SyncMarkerMod = IS_NODE ? require('./sync-marker.js') : root.SyncMarker;
  const LineLockMod = IS_NODE ? require('./line-lock.js') : root.LineLock;
  const FieldLockMod = IS_NODE ? require('./field-lock.js') : root.FieldLock;
  const PublisherMod = IS_NODE ? require('./frame-publisher.js') : root.FramePublisher;

  const { ANOMALY_INFO, SYNC_PHASE, createReporter } = Catalog;
  const { createWordStream } = WordStreamMod;
  const { createSyncDetector } = SyncMarkerMod;
  const { createLineLock } = LineLockMod;
  const { createFieldLock } = FieldLockMod;
  const { createFramePublisher, hashLuma, formatTimecode,
          SEAM_THRESHOLD, SEAM_CROSS_ABS } = PublisherMod;

  class FieldParser {
    constructor(opts) {
      opts = opts || {};
      this.fmt = P.formatFor(opts.format || '625-50');
      this.seamThreshold = opts.seamThreshold != null ? opts.seamThreshold : SEAM_THRESHOLD;
      this.seamCrossAbs = opts.seamCrossAbs != null ? opts.seamCrossAbs : SEAM_CROSS_ABS;
      this.maxAnomalies = opts.maxAnomalies || 400;
      this.maxFrames = opts.maxFrames || 600;

      // 旧契约数据面：frames 仍是同一数组；anomalies / anomalyCounts
      // 通过 getter 指向 Reporter 的同一存储（旧调用方直接读 parser.anomalies）。
      this.frames = [];
      this.stats = {
        wordsIn: 0, syncGroups: 0, savGroups: 0, eavGroups: 0,
        corruptSyncGroups: 0, misplacedSav: 0, orphanWords: 0, orphanPixels: 0,
        pixelWords: 0, blankWords: 0, pixelStored: 0,
        linesFinalized: 0, linesIncomplete: 0, linesDiscarded: 0,
        fieldsCompleted: 0, fieldsUnpaired: 0, framesEmitted: 0,
      };

      this._wordPos = 0;
      this._reporter = createReporter({ maxAnomalies: this.maxAnomalies });
      Object.defineProperty(this, 'anomalies', {
        get() { return this._reporter.anomalies; },
        configurable: true,
      });
      Object.defineProperty(this, 'anomalyCounts', {
        get() { return this._reporter.anomalyCounts; },
        configurable: true,
      });

      // 兼容旧采集/调试脚本直接读取的内部轨迹字段（_carry 为完整尾词数组）。
      this._carry = [];
      this._bytes = null;

      this._detector = createSyncDetector({ protocol: P, format: this.fmt });
      this._publisher = createFramePublisher({
        protocol: P,
        format: this.fmt,
        reporter: this._reporter,
        stats: this.stats,
        frames: this.frames,
        maxFrames: this.maxFrames,
        seamThreshold: this.seamThreshold,
        seamCrossAbs: this.seamCrossAbs,
      });
      this._fieldLock = createFieldLock({
        protocol: P,
        format: this.fmt,
        reporter: this._reporter,
        stats: this.stats,
        publisher: this._publisher,
      });
      this._lineLock = createLineLock({
        protocol: P,
        format: this.fmt,
        reporter: this._reporter,
        stats: this.stats,
        onLineRecord: rec => this._fieldLock.accumulateLine(rec),
      });
      this._stream = createWordStream({
        detector: this._detector,
        onWordsDecoded: n => { this.stats.wordsIn += n; },
        onSync: (sync, firstWord) => {
          // 与旧实现同一时序：异常落条时 wordIndex 取同步组首词位置
          // （push 循环里 _wordPos += 4 发生在 _handleSync 返回之后）。
          this._reporter.setWordPos(this._wordPos);
          this._lineLock.handleSync(sync, firstWord);
          this._wordPos += 4;
          this._reporter.setWordPos(this._wordPos);
        },
        onWord: word => {
          this._reporter.setWordPos(this._wordPos);
          this._lineLock.feedWord(word);
          this._wordPos += 1;
          this._reporter.setWordPos(this._wordPos);
        },
        reportTruncatedBytes: n => {
          this._reporter.record('truncated-bytes',
            '输入末尾残留 ' + n + ' 字节', {});
        },
      });

      // 兼容旧测试/采集脚本直接读取的内部轨迹字段（只读镜像）。
      this._carry = [];
      this._bytes = null;
      this._syncLayer = {
        wordStream: this._stream,
        marker: this._detector,
        lineLock: this._lineLock,
        fieldLock: this._fieldLock,
        publisher: this._publisher,
      };
    }

    // ---- 旧公开 API（签名与行为冻结） -----------------------------------
    pushWords(words) {
      if (!words || words.length === 0) return this;
      this.stats.wordsIn += words.length;
      this._stream.pushWords(words);
      this._mirrorStreamResidual();
      return this;
    }

    pushBytes(bytes) {
      // 词计数由 WordStream 按“累计合并字节”解码后回调，与旧 pushBytes
      // 内部转 pushWords 的 wordsIn 口径完全一致；字节切分不改变状态边界。
      this._stream.pushBytes(bytes);
      this._mirrorStreamResidual();
      return this;
    }

    flush() {
      const residualWords = this._stream.flush();
      this._mirrorStreamResidual();
      for (const w of residualWords) {
        this._reporter.setWordPos(this._wordPos);
        this._lineLock.feedWord(w);
        this._wordPos += 1;
        this._reporter.setWordPos(this._wordPos);
      }
      this._lineLock.finishStream();
      this._fieldLock.finish();
      this._mirrorStreamResidual();
      return this;
    }

    getStats() {
      return Object.assign({}, this.stats, {
        anomalyCounts: Object.assign({}, this._reporter.anomalyCounts),
      });
    }

    getAnomalies() { return this._reporter.anomalies.slice(); }
    getFrames() { return this.frames; }
    clearFrames() { this.frames.length = 0; }

    // ---- 分层契约观测（新调用方 / 面板状态 / 测试） ----------------------
    syncLayerStatus() {
      const stream = this._stream.status();
      const line = this._lineLock.status();
      const field = this._fieldLock.status();
      const publisher = this._publisher.status();
      let phase = SYNC_PHASE.IDLE;
      if (line.phase === 'line-open') phase = SYNC_PHASE.LINE_OPEN;
      else if (field.phase === 'field-accumulating') phase = SYNC_PHASE.FIELD_ACCUMULATING;
      else if (field.phase === 'field-ready') phase = SYNC_PHASE.FIELD_READY;
      else if (line.lastSync) phase = SYNC_PHASE.MARKER_LOCKED;
      else if (stream.pendingMarker) phase = SYNC_PHASE.PENDING_MARKER;
      return {
        phase,
        pending: {
          markerIncomplete: stream.pendingMarker,
          carryWords: stream.carryWords,
          byteRemain: stream.byteRemain,
        },
        marker: line.lastSync ? {
          tag: line.lastSync.tag, lineNo: line.lastSync.lineNo,
          fieldBit: line.lastSync.fieldBit, x0: line.lastSync.x0,
        } : null,
        line,
        field,
        publisher,
      };
    }

    // 直接访问各层（迁移后的重建入口可按契约逐层驱动/断言）。
    getLayers() { return this._syncLayer; }

    _mirrorStreamResidual() {
      const s = this._stream.status();
      this._carry = s.carry;
      this._bytes = s.byteRemain ? new Uint8Array(s.byteRemain) : null;
    }
  }

  function parseBytes(bytes, opts) {
    const parser = new FieldParser(opts);
    parser.pushBytes(bytes);
    parser.flush();
    return parser;
  }

  // 分层工厂：供迁移后的重建入口与测试按契约直接装配。
  function createRecoveryPipeline(opts) {
    opts = opts || {};
    const fmt = P.formatFor(opts.format || '625-50');
    const stats = {
      wordsIn: 0, syncGroups: 0, savGroups: 0, eavGroups: 0,
      corruptSyncGroups: 0, misplacedSav: 0, orphanWords: 0, orphanPixels: 0,
      pixelWords: 0, blankWords: 0, pixelStored: 0,
      linesFinalized: 0, linesIncomplete: 0, linesDiscarded: 0,
      fieldsCompleted: 0, fieldsUnpaired: 0, framesEmitted: 0,
    };
    const frames = [];
    const reporter = createReporter({ maxAnomalies: opts.maxAnomalies || 400 });
    const detector = createSyncDetector({ protocol: P, format: fmt });
    const publisher = createFramePublisher({
      protocol: P, format: fmt, reporter, stats, frames,
      maxFrames: opts.maxFrames || 600,
      seamThreshold: opts.seamThreshold, seamCrossAbs: opts.seamCrossAbs,
    });
    const fieldLock = createFieldLock({
      protocol: P, format: fmt, reporter, stats, publisher,
    });
    const lineLock = createLineLock({
      protocol: P, format: fmt, reporter, stats,
      onLineRecord: rec => fieldLock.accumulateLine(rec),
    });
    let wordPos = 0;
    const stream = createWordStream({
      detector,
      onWordsDecoded: n => { stats.wordsIn += n; },
      onSync: sync => {
        reporter.setWordPos(wordPos);
        lineLock.handleSync(sync);
        wordPos += 4;
        reporter.setWordPos(wordPos);
      },
      onWord: word => {
        reporter.setWordPos(wordPos);
        lineLock.feedWord(word);
        wordPos += 1;
        reporter.setWordPos(wordPos);
      },
      reportTruncatedBytes: n => reporter.record('truncated-bytes', '输入末尾残留 ' + n + ' 字节', {}),
    });
    const pipeline = {
      fmt, stats, frames, reporter, stream, marker: detector,
      lineLock, fieldLock, publisher,
      pushWords(words) { stats.wordsIn += words.length; stream.pushWords(words); return pipeline; },
      pushBytes(bytes) { stream.pushBytes(bytes); return pipeline; },
      flush() {
        const rest = stream.flush();
        for (const w of rest) {
          reporter.setWordPos(wordPos);
          lineLock.feedWord(w);
          wordPos += 1;
          reporter.setWordPos(wordPos);
        }
        lineLock.finishStream();
        fieldLock.finish();
        return pipeline;
      },
      getFrames() { return frames; },
      getStats() { return Object.assign({}, stats, { anomalyCounts: Object.assign({}, reporter.anomalyCounts) }); },
      getAnomalies() { return reporter.anomalies.slice(); },
      status() {
        return {
          stream: stream.status(), line: lineLock.status(),
          field: fieldLock.status(), publisher: publisher.status(),
        };
      },
    };
    return pipeline;
  }

  return {
    FieldParser,
    parseBytes,
    createRecoveryPipeline,
    ANOMALY_INFO,
    SYNC_PHASE,
    formatTimecode,
    hashLuma,
    SEAM_THRESHOLD,
    SEAM_CROSS_ABS,
    LAYERS: {
      createReporter, createWordStream, createSyncDetector,
      createLineLock, createFieldLock, createFramePublisher,
    },
  };
});
