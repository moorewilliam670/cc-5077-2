/* 行场恢复面板前端：驱动真实生成器与解析器，展示行场标记与重建视频。 */
'use strict';

(function () {
  const P = window.BroadcastProtocol;
  const G = window.SignalGenerator;
  const PARSE = window.FieldParser;

  const $ = id => document.getElementById(id);

  const state = {
    parser: null,
    gen: null,
    format: '625-50',
    config: null,
    running: false,
    timer: null,
    queue: [],          // 剩余待推送的字节
    queuePos: 0,
    framesProduced: 0,
    targetFrames: 4,
    selectedFrame: 0,
    selectedField: 0,
    totalBytes: 0,
    sentBytes: 0,
    emittedFrames: 0,
    loop: true,
    lastRenderAt: 0,
  };

  // ---- 初始化控件 ------------------------------------------------------
  function initFormats() {
    const sel = $('format');
    for (const id of Object.keys(P.FORMATS)) {
      const opt = document.createElement('option');
      opt.value = id; opt.textContent = P.FORMATS[id].label;
      sel.appendChild(opt);
    }
    sel.value = state.format;
    sel.addEventListener('change', () => { state.format = sel.value; });

    const ak = $('anomalyKind');
    for (const [kind, desc] of Object.entries(G.ANOMALIES)) {
      const opt = document.createElement('option');
      opt.value = kind; opt.textContent = kind + ' — ' + desc;
      ak.appendChild(opt);
    }
  }

  function readConfig() {
    const truncate = Math.max(0, Number($('truncate').value) || 0);
    const flagFlipRaw = Number($('flagFlip').value);
    const skewRaw = $('contentSkew').value.trim();
    let contentSkew = null;
    if (skewRaw) {
      const [slot, fr] = skewRaw.split(':').map(Number);
      contentSkew = { slot: Number.isFinite(slot) ? slot : 0, frames: Number.isFinite(fr) ? fr : 1 };
    }
    const anomalyKind = $('anomalyKind').value;
    const anomaly = anomalyKind ? {
      kind: anomalyKind,
      field: Number($('anomalyField').value),
      lineNo: $('anomalyLine').value === '' ? null : Number($('anomalyLine').value),
    } : null;
    return {
      format: $('format').value,
      fieldOrder: $('fieldOrder').value,
      targetFrames: Math.max(1, Number($('frames').value) || 4),
      chunk: Math.max(1, Number($('chunk').value) || 1024),
      wordsPerTick: Math.max(64, Number($('wordsPerTick').value) || 8192),
      truncate,
      loop: $('loop').checked,
      anomaly,
      flagFlipSlot: Number.isFinite(flagFlipRaw) && flagFlipRaw >= 0 ? flagFlipRaw : null,
      contentSkew,
    };
  }

  // ---- 接收控制 --------------------------------------------------------
  function buildSignal(cfg, startFrame) {
    const gen = G.makeGenerator({
      format: cfg.format,
      fieldOrder: cfg.fieldOrder,
      anomaly: cfg.anomaly,
      flagFlipSlot: cfg.flagFlipSlot,
      contentSkew: cfg.contentSkew,
    });
    let words = [];
    const base = startFrame || 0;
    for (let f = 0; f < cfg.targetFrames; f++) words = words.concat(gen.emitFrame(base + f));
    if (cfg.truncate > 0) words = words.slice(0, cfg.truncate);
    const bytes = G.toUint8Array(words);
    return { gen, bytes, wordCount: words.length };
  }


  function enqueueChunks(bytes, cfg) {
    const chunkBytes = cfg.chunk * 4;
    const list = [];
    for (let i = 0; i < bytes.length; i += chunkBytes) {
      list.push(bytes.subarray(i, Math.min(i + chunkBytes, bytes.length)));
    }
    // 记录本批分包范围，避免把上一批的残留混入
    state.queue = list;
    state.queuePos = 0;
  }

  function start() {
    stopTimer();
    const cfg = state.config = readConfig();
    state.format = cfg.format;
    const built = buildSignal(cfg);
    state.gen = built.gen;
    state.parser = new PARSE.FieldParser({ format: cfg.format });
    state.framesProduced = 0;
    state.totalBytes = built.bytes.length;
    state.sentBytes = 0;
    state.selectedFrame = 0;
    state.selectedField = 0;
    state.parser.clearFrames();
    // 按“分包大小”切分，模拟网络分包；每回调按字节预算消费若干分包。
    enqueueChunks(built.bytes, cfg);
    state.running = true;
    $('btnStart').disabled = true;
    $('btnPause').disabled = false;
    $('btnStep').disabled = false;
    $('runState').textContent = '接收中… 共 ' + state.totalBytes + ' 字节，待推送 ' + state.queue.length + ' 个分包。';
    renderAll();
    scheduleTick();
  }

  function scheduleTick() {
    stopTimer();
    state.timer = setInterval(tick, 16);
  }

  function stopTimer() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  function tick() {
    if (!state.running || !state.parser) return;
    const cfg = state.config;
    const perTick = cfg.wordsPerTick * 4;
    let pushed = 0;
    while (state.queuePos < state.queue.length && pushed < perTick) {
      const chunk = state.queue[state.queuePos++];
      state.parser.pushBytes(chunk);
      pushed += chunk.length;
    }
    state.sentBytes += pushed;
    if (state.queuePos >= state.queue.length) {
      state.parser.flush();
      if (state.loop && cfg.loop) {
        // 重新生成下一批，继续接收。
        const rebuilt = buildSignal(cfg, state.framesProduced);
        state.framesProduced += cfg.targetFrames;
        state.totalBytes = rebuilt.bytes.length;
        state.sentBytes = 0;
        enqueueChunks(rebuilt.bytes, cfg);
      } else {
        state.running = false;
        stopTimer();
        $('btnStart').disabled = false;
        $('btnPause').disabled = true;
        $('btnStep').disabled = true;
        $('runState').textContent = '接收完成：' + state.sentBytes + ' 字节，输出 ' +
          state.parser.getFrames().length + ' 帧。';
      }
    }
    // 渲染成本随帧面积增长；高频回调下限制到约 8fps，避免界面刷新拖慢接收。
    const now = performance.now();
    if (state.queuePos >= state.queue.length || now - state.lastRenderAt > 120) {
      state.lastRenderAt = now;
      renderAll();
    }
  }

  function pause() {
    state.running = false;
    stopTimer();
    $('btnStart').disabled = false;
    $('btnPause').disabled = true;
    $('runState').textContent = '已暂停。已推送 ' + state.sentBytes + ' / ' + state.totalBytes + ' 字节，待推送 ' +
      (state.queue.length - state.queuePos) + ' 个分包。';
  }

  function step() {
    if (!state.parser || state.queuePos >= state.queue.length) return;
    if (state.running) pause();
    const cfg = state.config;
    const perTick = cfg.wordsPerTick * 4;
    let pushed = 0;
    while (state.queuePos < state.queue.length && pushed < perTick) {
      const chunk = state.queue[state.queuePos++];
      state.parser.pushBytes(chunk);
      pushed += chunk.length;
    }
    state.sentBytes += pushed;
    if (state.queuePos >= state.queue.length) state.parser.flush();
    $('runState').textContent = '单步：推送 ' + pushed + ' 字节，已输出 ' + state.parser.getFrames().length + ' 帧。';
    renderAll();
  }

  function reset() {
    stopTimer();
    state.running = false;
    state.parser = null;
    state.gen = null;
    state.queue = [];
    state.queuePos = 0;
    state.sentBytes = 0;
    state.totalBytes = 0;
    state.selectedFrame = 0;
    $('btnStart').disabled = false;
    $('btnPause').disabled = true;
    $('btnStep').disabled = true;
    $('runState').textContent = '已清空。';
    renderAll();
  }

  // ---- 渲染 ------------------------------------------------------------
  function currentFrames() {
    return state.parser ? state.parser.getFrames() : [];
  }

  function renderAll() {
    renderStats();
    renderScreen();
    renderTimeline();
    renderMarkers();
    renderAnomalies();
  }

  function renderStats() {
    const box = $('stats');
    const frames = currentFrames();
    if (!state.parser) {
      box.innerHTML = '<div><span class="k">状态</span><span class="v">无输入</span></div>';
      return;
    }
    const st = state.parser.getStats();
    const fmt = state.parser.fmt;
    const rows = [
      ['格式', fmt.timecode],
      ['接收字节', state.sentBytes + ' / ' + state.totalBytes],
      ['词', st.wordsIn],
      ['同步组', st.syncGroups + (st.corruptSyncGroups ? '（坏 ' + st.corruptSyncGroups + '）' : '')],
      ['SAV / EAV', st.savGroups + ' / ' + st.eavGroups],
      ['有效像素', st.pixelStored],
      ['消隐/辅助词', st.blankWords],
      ['无同步字', st.orphanWords],
      ['完成行', st.linesFinalized],
      ['不足行', st.linesIncomplete],
      ['完成场', st.fieldsCompleted],
      ['输出帧', frames.length],
    ];
    box.innerHTML = rows.map(([k, v]) =>
      '<div><span class="k">' + k + '</span><span class="v">' + v + '</span></div>').join('');
  }

  function frameSeverity(frame) {
    if (!frame) return 'ok';
    if (frame.kind === 'unknown-field') return 'err';
    let worst = 'ok';
    for (const code of frame.issues) {
      const sev = (PARSE.ANOMALY_INFO && PARSE.ANOMALY_INFO[code] && PARSE.ANOMALY_INFO[code].severity) || 'warning';
      if (sev === 'error') worst = 'warn'; // 单帧内错误按警告显示，未知场才升级为红
      else if (sev === 'warning' && worst === 'ok') worst = 'warn';
    }
    return worst;
  }

  function renderScreen() {
    const canvas = $('screen');
    const ctx = canvas.getContext('2d');
    const frames = currentFrames();
    const fmt = state.parser ? state.parser.fmt : P.FORMATS[state.format];
    canvas.width = fmt.activeWidth;
    canvas.height = fmt.imageHeight;
    ctx.fillStyle = '#0b0f14';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const frame = frames[state.selectedFrame];
    const badge = $('screenBadge');
    const pill = $('framePill');
    if (!frame) {
      badge.className = 'badge';
      badge.textContent = state.parser ? '等待同步…' : '—';
      pill.className = 'pill';
      pill.textContent = '无帧';
      $('frameMeta').textContent = '';
      return;
    }
    const W = frame.width, H = frame.height;
    const img = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x, o = i * 4;
        const v = frame.valid[i];
        const l = frame.luma[i];
        if (v) {
          // 有效行：正常灰度；异常行轻微染色，便于定位。
          img.data[o] = l; img.data[o + 1] = l; img.data[o + 2] = l; img.data[o + 3] = 255;
        } else {
          img.data[o] = 11; img.data[o + 1] = 15; img.data[o + 2] = 20; img.data[o + 3] = 255;
        }
      }
    }
    ctx.putImageData(img, 0, 0);
    const sev = frameSeverity(frame);
    badge.className = 'badge' + (frame.kind === 'unknown-field' ? ' unknown' : frame.fieldOrderConflict ? ' conflict' : '');
    badge.textContent = '帧 #' + frame.index + ' · ' + frame.kind + ' · ' + frame.timecode;
    pill.className = 'pill ' + (sev === 'ok' ? 'ok' : sev === 'warn' ? 'warn' : 'err');
    pill.textContent = sev === 'ok' ? '正常' : sev === 'warn' ? '有异常' : '未知/矛盾';
    const fieldsTxt = frame.fields.map(f =>
      '槽' + f.slot + ' F' + f.flag + ' 行' + f.lineCount + (f.flagMismatch ? '⚠' : '')).join(' + ');
    $('frameMeta').textContent = fieldsTxt + ' · 有效行 ' + frame.validRows.reduce((a, b) => a + b, 0) +
      ' · 帧 ' + (state.selectedFrame + 1) + '/' + frames.length;
  }

  function renderTimeline() {
    const tl = $('timeline');
    const frames = currentFrames();
    tl.innerHTML = '';
    if (!frames.length) { tl.innerHTML = '<span class="empty">尚无重建帧。</span>'; return; }
    frames.slice(-80).forEach((f, i) => {
      const idx = frames.length > 80 ? frames.length - 80 + i : i;
      const el = document.createElement('button');
      const sev = frameSeverity(f);
      el.className = 'thumb ' + (idx === state.selectedFrame ? 'active ' : '') + (sev === 'warn' ? 'warn' : sev === 'err' ? 'err' : '');
      el.textContent = '#' + f.index + ' ' + (f.kind === 'interlaced' ? '交织' : '未知') + ' ' + f.timecode.slice(3);
      el.title = f.fields.map(x => '槽' + x.slot + ' F' + x.flag).join(' / ') + (f.issues.length ? '\n' + f.issues.join(', ') : '');
      el.onclick = () => { state.selectedFrame = idx; renderAll(); };
      tl.appendChild(el);
    });
  }

  let _markerFrameKey = null;
  function renderMarkers() {
    const marker = $('marker');
    const sel = $('fieldSel');
    const frames = currentFrames();
    const frame = frames[state.selectedFrame];
    if (!frame) {
      marker.innerHTML = '';
      sel.innerHTML = '';
      _markerFrameKey = null;
      $('markerNote').textContent = '选择一帧后显示该帧两场的行号 / 有效区 / 场标志状态。';
      return;
    }
    const fmt = P.FORMATS[frame.format];

    // 仅当帧或场列表变化时重建选择按钮，避免循环接收时元素被反复替换
    // 导致点击被吞、选中态丢失。
    const key = frame.index + ':' + frame.fields.map(f => f.slot + '' + f.flag).join(',');
    if (key !== _markerFrameKey) {
      _markerFrameKey = key;
      sel.innerHTML = '';
      if (state.selectedField >= frame.fields.length) state.selectedField = 0;
      frame.fields.forEach((f, i) => {
        const b = document.createElement('button');
        b.textContent = '槽 ' + f.slot + ' · F' + f.flag + (f.flagMismatch ? ' ⚠' : '');
        b.className = i === state.selectedField ? 'active' : '';
        b.onclick = () => { state.selectedField = i; _markerFrameKey = null; renderMarkers(); };
        sel.appendChild(b);
      });
    } else {
      Array.from(sel.children).forEach((b, i) => {
        b.className = i === state.selectedField ? 'active' : '';
      });
    }
    marker.innerHTML = '';

    const field = frame.fields[state.selectedField] || frame.fields[0];
    const W = frame.width, H = fmt.imageHeight;
    // 列出该场各行在帧内的显示行号与真实行号；每格标注行号，
    // 并给出该显示行有效像素覆盖的宽度比例（有效区边界）。
    const rows = [];
    for (let r = 0; r < fmt.activeLinesPerField; r++) {
      const lineNo = fmt.activeLineStarts[field.slot] + r;
      const displayRow = fmt.kind === 'progressive' ? r : r * 2 + field.slot;
      if (displayRow >= H) continue;
      let validPixels = 0;
      for (let x = 0; x < W; x++) if (frame.valid[displayRow * W + x]) validPixels++;
      const rowLine = field.rowLine ? field.rowLine[displayRow] : 0xffff;
      rows.push({ r, lineNo, displayRow, validPixels, seen: rowLine !== 0xffff });
    }
    const step = Math.max(1, Math.ceil(rows.length / 30));
    const shown = [];
    for (let i = 0; i < rows.length; i += step) shown.push(rows[i]);

    const cols = 6;
    const head = '<div class="hcell"></div>' +
      Array.from({ length: cols }, (_, c) => '<div class="hcell">列' + Math.round(c * (W - 1) / (cols - 1)) + '</div>').join('') +
      '<div class="hcell">覆盖</div>';
    const body = shown.map(row => {
      const cells = [];
      for (let c = 0; c < cols; c++) {
        const x = Math.round(c * (W - 1) / (cols - 1));
        const v = row.seen && frame.valid[row.displayRow * W + x];
        let cls = 'cell';
        if (!row.seen) cls += ' err';
        else if (v) cls += frame.kind === 'unknown-field' ? ' valid unknown' : (frame.fieldOrderConflict ? ' valid conflict' : ' valid');
        else cls += ' active';
        cells.push('<div class="' + cls + '">' + (v ? '■' : '·') + '</div>');
      }
      const cover = Math.round(row.validPixels / W * 100);
      const coverCls = cover >= 98 ? 'cell valid' : cover > 0 ? 'cell issue' : 'cell err';
      return '<div class="rowhead">帧行' + row.displayRow + '<br>L' + row.lineNo + '</div>' +
        cells.join('') + '<div class="' + coverCls + '">' + cover + '%</div>';
    }).join('');
    marker.innerHTML = head + body;

    const confTxt = frame.fieldOrderConflict
      ? '；场序矛盾：两种配对均保留，' + (frame.kind === 'interlaced' ? '运动边界判为交织' : '运动边界不足，标为未知场')
      : '';
    $('markerNote').textContent = '槽 ' + field.slot + '：行 ' + (field.lineCount || 0) + '/' + field.expectedLines +
      '，有效行 ' + field.activeLines + '/' + field.expectedActiveLines +
      '，F 标志 ' + field.flag + '（期望 ' + field.expectedFlag + '）' +
      (field.flagMismatch ? '，不一致 ' + field.flagMismatch + ' 行' : '') +
      '；每 30 行抽样显示，覆盖列为该帧行有效像素宽度占比' + confTxt + '。';
  }

  function renderAnomalies() {
    const summary = $('anomSummary');
    const table = $('anomTable');
    summary.innerHTML = '';
    if (!state.parser) {
      table.innerHTML = '<div class="empty">尚未接收信号。</div>';
      return;
    }
    const st = state.parser.getStats();
    const counts = st.anomalyCounts;
    const codes = Object.keys(counts).sort();
    if (!codes.length) {
      summary.innerHTML = '<span class="pill ok">无异常</span>';
    } else {
      const info = PARSE.ANOMALY_INFO;
      const errorCount = codes.filter(c => (info[c] || {}).severity === 'error').reduce((a, c) => a + counts[c], 0);
      const warnCount = codes.filter(c => (info[c] || {}).severity !== 'error').reduce((a, c) => a + counts[c], 0);
      if (errorCount) summary.innerHTML += '<span class="pill err">错误 ' + errorCount + '</span>';
      if (warnCount) summary.innerHTML += '<span class="pill warn">警告 ' + warnCount + '</span>';
    }
    const items = state.parser.getAnomalies().slice(-60).reverse();
    if (!items.length) { table.innerHTML = '<div class="empty">无异常记录。</div>'; return; }
    const info = PARSE.ANOMALY_INFO;
    const head = '<table><thead><tr><th>字位置</th><th>类别</th><th>说明</th></tr></thead><tbody>';
    const body = items.map(a => {
      const meta = info[a.code] || { severity: 'warning', label: a.code };
      return '<tr><td class="code">' + a.wordIndex + '</td>' +
        '<td class="code ' + (meta.severity === 'error' ? 'sev-error' : 'sev-warning') + '">' + a.code + '</td>' +
        '<td>' + escapeHtml(a.detail) + '</td></tr>';
    }).join('');
    table.innerHTML = head + body + '</tbody></table>';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  }

  // ---- 事件绑定 --------------------------------------------------------
  function bind() {
    $('btnStart').onclick = start;
    $('btnPause').onclick = pause;
    $('btnStep').onclick = step;
    $('btnReset').onclick = reset;
    $('btnApply').onclick = () => { if (state.running) { pause(); } start(); };
    $('btnPrev').onclick = () => { if (state.selectedFrame > 0) { state.selectedFrame--; renderAll(); } };
    $('btnNext').onclick = () => {
      const n = currentFrames().length;
      if (state.selectedFrame < n - 1) { state.selectedFrame++; renderAll(); }
    };
    document.addEventListener('keydown', e => {
      if (e.key === 'ArrowLeft') $('btnPrev').click();
      if (e.key === 'ArrowRight') $('btnNext').click();
    });
  }

  initFormats();
  bind();
  renderAll();
})();
