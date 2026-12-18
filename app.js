(() => {
  'use strict';

  const STORAGE_KEY_LAST = 'canvas_crash_test_last_run_v1';
  const STORAGE_KEY_CRASH_COUNT = 'canvas_crash_test_reload_count_v1';

  const els = {
    statusBadge: document.getElementById('statusBadge'),
    lastCrashBox: document.getElementById('lastCrashBox'),
    lastCrashText: document.getElementById('lastCrashText'),
    memTotal: document.getElementById('memTotal'),
    memBreakdown: document.getElementById('memBreakdown'),
    canvasCount: document.getElementById('canvasCount'),
    canvasDim: document.getElementById('canvasDim'),
    failCount: document.getElementById('failCount'),
    elapsedTime: document.getElementById('elapsedTime'),
    allocSpeed: document.getElementById('allocSpeed'),
    modeSelect: document.getElementById('modeSelect'),
    sizeSelect: document.getElementById('sizeSelect'),
    intervalSelect: document.getElementById('intervalSelect'),
    startBtn: document.getElementById('startBtn'),
    stopBtn: document.getElementById('stopBtn'),
    resetBtn: document.getElementById('resetBtn'),
    clearHistoryBtn: document.getElementById('clearHistoryBtn'),
    countdownHint: document.getElementById('countdownHint'),
    deviceDetails: document.getElementById('deviceDetails'),
    logOutput: document.getElementById('logOutput'),
    webglHolder: document.getElementById('webglHolder'),
    canvasGrid: document.getElementById('canvasGrid'),
  };

  // URL パラメータ読み取り (?mode=hybrid&size=2048&interval=120&auto=1&instant=0)
  const params = new URLSearchParams(window.location.search);
  const autoStart = params.get('auto') !== '0';
  const instantStart = params.get('instant') === '1';

  if (params.get('mode') && els.modeSelect.querySelector(`option[value="${params.get('mode')}"]`)) {
    els.modeSelect.value = params.get('mode');
  }
  if (params.get('size') && els.sizeSelect.querySelector(`option[value="${params.get('size')}"]`)) {
    els.sizeSelect.value = params.get('size');
  }
  if (params.get('interval') && els.intervalSelect.querySelector(`option[value="${params.get('interval')}"]`)) {
    els.intervalSelect.value = params.get('interval');
  }

  // 状態管理（解放されないよう参照を明示的に保持）
  const state = {
    running: false,
    timerId: null,
    countdownId: null,
    startTime: 0,
    stepCount: 0,
    failCount: 0,
    canvasBytes: 0,
    bufferBytes: 0,
    webglBytes: 0,
    canvases: [],
    retainedBuffers: [],
    glCanvas: null,
    gl: null,
    glTextures: [],
    glProgram: null,
    rngSeed: (Date.now() ^ 0x9e3779b9) >>> 0,
  };

  // iOS Memory Compressor による圧縮を防ぐため、高エントロピーの乱数バッファを高速生成する
  // ベースとなる 256KB の真の乱数を事前生成し、書き込み時にページごとに XOR 変化させる
  const BASE_U32_LEN = 65536; // 256 KB
  const baseRandomU32 = new Uint32Array(BASE_U32_LEN);
  function initRandomBase() {
    const tmp = new Uint8Array(65536);
    for (let offset = 0; offset < baseRandomU32.byteLength; offset += 65536) {
      crypto.getRandomValues(tmp);
      new Uint8Array(baseRandomU32.buffer, offset, 65536).set(tmp);
    }
    // 全ピクセルの Alpha を 0xFF にして Premultiplied Alpha によるゼロ化を防ぐ
    for (let i = 0; i < baseRandomU32.length; i++) {
      baseRandomU32[i] = (baseRandomU32[i] | 0xff000000) >>> 0;
    }
  }
  initRandomBase();

  function nextSeed() {
    let x = state.rngSeed || 0x12345678;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    state.rngSeed = x >>> 0;
    return state.rngSeed;
  }

  function fillUncompressiblePixels(uint8Array) {
    const u32 = new Uint32Array(uint8Array.buffer, uint8Array.byteOffset, uint8Array.byteLength >>> 2);
    const len = u32.length;
    // 256KB の真の乱数ベースをネイティブ memcpy (.set) で高速コピーし、
    // 4KB (= 1024 uint32) ページごとに異なる開始位置＋一意のヘッダを書き込むことで
    // iOS の WKdm ページ圧縮と重複排除を完全に回避する
    for (let i = 0; i < len; i += 1024) {
      const seed = nextSeed();
      const srcOffset = seed & (BASE_U32_LEN - 1024);
      const count = Math.min(1024, len - i);
      u32.set(baseRandomU32.subarray(srcOffset, srcOffset + count), i);
      // 各 4KB ページを一意にし、さらに先頭ピクセルの Alpha を 0xFF にして描画検証を通す
      u32[i] = (seed | 0xff000000) >>> 0;
      if (count > 1) u32[i + 1] = ((seed ^ i) | 0xff000000) >>> 0;
      if (count > 512) u32[i + 512] = ((seed + i) | 0xff000000) >>> 0;
    }
  }

  function formatMB(bytes) {
    return `${(bytes / (1024 * 1024)).toFixed(0)} MB`;
  }

  function log(message) {
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const line = `[${ts}] ${message}`;
    els.logOutput.textContent = `${line}\n${els.logOutput.textContent}`.slice(0, 6000);
  }

  function setStatus(text, kind) {
    els.statusBadge.textContent = text;
    els.statusBadge.className = `badge ${kind}`;
  }

  function renderDeviceInfo() {
    const rows = [
      ['User-Agent', navigator.userAgent],
      ['画面 (CSS px)', `${window.screen.width} × ${window.screen.height}`],
      ['DPR', `${window.devicePixelRatio}`],
      ['物理推定解像度', `${Math.round(window.screen.width * window.devicePixelRatio)} × ${Math.round(window.screen.height * window.devicePixelRatio)}`],
      ['CPU コア数', `${navigator.hardwareConcurrency || '不明'}`],
      ['deviceMemory', navigator.deviceMemory ? `${navigator.deviceMemory} GB` : '非公開 (Safari)'],
    ];
    els.deviceDetails.innerHTML = rows
      .map(([k, v]) => `<dt>${k}</dt><dd>${escapeHtml(v)}</dd>`)
      .join('');
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function loadCrashHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_LAST);
      if (!raw) return;
      const data = JSON.parse(raw);
      if (data && data.running) {
        const crashCount = Number(localStorage.getItem(STORAGE_KEY_CRASH_COUNT) || '0') + 1;
        localStorage.setItem(STORAGE_KEY_CRASH_COUNT, String(crashCount));
        els.lastCrashBox.hidden = false;
        els.lastCrashText.textContent =
          `直前の実行は「${data.mode}」(${data.size}×${data.size}) で ` +
          `${data.count} 枚 / 約 ${data.totalMB} MB (Canvas ${data.canvasMB} MB + WebGL ${data.webglMB} MB + Buffer ${data.bufferMB} MB) ` +
          `に到達した時点で中断・クラッシュしました（検出回数: ${crashCount} 回）。`;
        log(`前回クラッシュ検出: ${data.count}枚 / 約 ${data.totalMB} MB 到達後に強制終了`);
      }
    } catch (_) {
      // localStorage 無効時は無視
    }
  }

  function saveProgress(isRunning) {
    try {
      const totalBytes = state.canvasBytes + state.bufferBytes + state.webglBytes;
      const payload = {
        running: isRunning,
        mode: els.modeSelect.value,
        size: Number(els.sizeSelect.value),
        count: state.stepCount,
        totalMB: Math.round(totalBytes / (1024 * 1024)),
        canvasMB: Math.round(state.canvasBytes / (1024 * 1024)),
        webglMB: Math.round(state.webglBytes / (1024 * 1024)),
        bufferMB: Math.round(state.bufferBytes / (1024 * 1024)),
        updatedAt: Date.now(),
      };
      localStorage.setItem(STORAGE_KEY_LAST, JSON.stringify(payload));
    } catch (_) {
      // ignore
    }
  }

  function updateStats() {
    const totalBytes = state.canvasBytes + state.bufferBytes + state.webglBytes;
    const elapsedSec = state.startTime ? (performance.now() - state.startTime) / 1000 : 0;
    const speedMBs = elapsedSec > 0.1 ? totalBytes / (1024 * 1024) / elapsedSec : 0;
    const dim = Number(els.sizeSelect.value);

    els.memTotal.textContent = formatMB(totalBytes);
    els.memBreakdown.textContent =
      `2D: ${formatMB(state.canvasBytes)} / GL: ${formatMB(state.webglBytes)} / Buf: ${formatMB(state.bufferBytes)}`;
    els.canvasCount.textContent = String(state.stepCount);
    els.canvasDim.textContent = `${dim} × ${dim} px`;
    els.failCount.textContent = String(state.failCount);
    els.elapsedTime.textContent = `${elapsedSec.toFixed(1)} s`;
    els.allocSpeed.textContent = `${speedMBs.toFixed(0)} MB/s`;
  }

  function ensureWebGL() {
    if (state.gl) return state.gl;
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    els.webglHolder.innerHTML = '';
    els.webglHolder.appendChild(canvas);

    const gl =
      canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true }) ||
      canvas.getContext('webgl', { antialias: false, preserveDrawingBuffer: true });

    if (!gl) {
      log('警告: WebGL コンテキストの作成に失敗しました');
      return null;
    }

    canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      log('WebGL context lost が発生しました（GPU メモリ限界付近）');
    });

    // テクスチャを実際に描画して GPU 側へ確実に常駐させる簡易シェーダ
    const vsSrc = `
      attribute vec2 a_pos;
      varying vec2 v_uv;
      void main() {
        v_uv = a_pos * 0.5 + 0.5;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;
    const fsSrc = `
      precision mediump float;
      uniform sampler2D u_tex;
      varying vec2 v_uv;
      void main() {
        gl_FragColor = texture2D(u_tex, v_uv);
      }
    `;
    const vs = gl.createShader(gl.VERTEX_SHADER);
    gl.shaderSource(vs, vsSrc);
    gl.compileShader(vs);

    const fs = gl.createShader(gl.FRAGMENT_SHADER);
    gl.shaderSource(fs, fsSrc);
    gl.compileShader(fs);

    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.useProgram(prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.uniform1i(gl.getUniformLocation(prog, 'u_tex'), 0);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    const loc = gl.getAttribLocation(prog, 'a_pos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    state.glCanvas = canvas;
    state.gl = gl;
    state.glProgram = prog;
    return gl;
  }

  function allocate2DCanvas(dim, retainImageData) {
    const canvas = document.createElement('canvas');
    canvas.width = dim;
    canvas.height = dim;
    const ctx = canvas.getContext('2d', { alpha: true });

    if (!ctx) {
      state.failCount += 1;
      log(`2D コンテキスト取得失敗 (#${state.stepCount + 1})`);
      return null;
    }

    const imgData = ctx.createImageData(dim, dim);
    fillUncompressiblePixels(imgData.data);
    ctx.putImageData(imgData, 0, 0);

    // 実際に描画されたか先頭ピクセルを検証（WebKit の 2D Canvas プール上限を超えると 0 になることがある）
    let backingAllocated = true;
    try {
      const check = ctx.getImageData(0, 0, 1, 1).data;
      if (check[3] === 0) {
        backingAllocated = false;
        state.failCount += 1;
        if (state.failCount === 1) {
          log(`WebKit 2D Canvas プール上限を検知 (${formatMB(state.canvasBytes)} 付近)。以降も確保を継続します。`);
        }
      }
    } catch (err) {
      backingAllocated = false;
      state.failCount += 1;
      log(`getImageData 検証エラー: ${err.message}`);
    }

    els.canvasGrid.appendChild(canvas);
    state.canvases.push(canvas);

    const byteSize = dim * dim * 4;
    if (backingAllocated) {
      state.canvasBytes += byteSize;
    }

    if (retainImageData) {
      state.retainedBuffers.push(imgData);
      state.bufferBytes += byteSize;
    }

    return { canvas, imgData, backingAllocated };
  }

  function allocateWebGLTexture(dim, sourcePixels) {
    const gl = ensureWebGL();
    if (!gl || gl.isContextLost()) return false;

    const pixels = sourcePixels || new Uint8Array(dim * dim * 4);
    if (!sourcePixels) {
      fillUncompressiblePixels(pixels);
    }

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, dim, dim, 0, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

    // 実際にドローコールを発行し、gl.finish() で遅延確保を防いで GPU メモリへ即コミット
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.finish();

    const err = gl.getError();
    if (err !== gl.NO_ERROR) {
      state.failCount += 1;
      log(`WebGL エラー検知: code=${err} (GPU メモリ上限到達の可能性)`);
      return false;
    }

    state.glTextures.push(tex);
    state.webglBytes += dim * dim * 4;
    return true;
  }

  function step() {
    if (!state.running) return;

    const mode = els.modeSelect.value;
    const dim = Number(els.sizeSelect.value);
    const interval = Number(els.intervalSelect.value);

    try {
      if (mode === 'hybrid') {
        // 2D Canvas 確保 + ImageData 保持 + WebGL GPU テクスチャ確保を同時実行
        // WebKit の 2D Canvas 384MB 上限を越えても GPU テクスチャとヒープで確実に Jetsam を誘発する
        const res = allocate2DCanvas(dim, true);
        allocateWebGLTexture(dim, res ? res.imgData.data : null);
      } else if (mode === '2d-retained') {
        allocate2DCanvas(dim, true);
      } else if (mode === '2d-pure') {
        allocate2DCanvas(dim, false);
      } else if (mode === 'webgl-only') {
        allocateWebGLTexture(dim, null);
      }

      state.stepCount += 1;
      updateStats();
      saveProgress(true);

      if (state.stepCount % 10 === 0) {
        const totalMB = Math.round(
          (state.canvasBytes + state.bufferBytes + state.webglBytes) / (1024 * 1024)
        );
        log(`${state.stepCount} 枚完了 — 推定確保量: ${totalMB} MB`);
      }
    } catch (err) {
      state.failCount += 1;
      log(`例外発生 (#${state.stepCount + 1}): ${err.name}: ${err.message}`);
      updateStats();
      saveProgress(true);
    }

    if (state.running) {
      state.timerId = window.setTimeout(step, interval);
    }
  }

  function start() {
    if (state.running) return;
    cancelCountdown();
    state.running = true;
    if (!state.startTime) {
      state.startTime = performance.now();
    }
    setStatus('メモリ確保実行中...', 'running');
    els.countdownHint.textContent = 'メモリ確保を実行中です。止める場合は「停止 (STOP)」を押してください。';
    log(
      `開始: mode=${els.modeSelect.value}, size=${els.sizeSelect.value}×${els.sizeSelect.value}, interval=${els.intervalSelect.value}ms`
    );
    saveProgress(true);
    step();
  }

  function stop() {
    cancelCountdown();
    if (!state.running) {
      setStatus('停止中', 'stopped');
      return;
    }
    state.running = false;
    if (state.timerId !== null) {
      clearTimeout(state.timerId);
      state.timerId = null;
    }
    saveProgress(false);
    setStatus('一時停止', 'stopped');
    log('ユーザー操作により停止しました');
  }

  function reset() {
    stop();

    // 2D Canvas を明示的に 0×0 にしてバッキングストア解放を促す
    for (const c of state.canvases) {
      c.width = 0;
      c.height = 0;
    }
    state.canvases = [];
    state.retainedBuffers = [];
    els.canvasGrid.innerHTML = '';

    // WebGL テクスチャ解放
    if (state.gl) {
      for (const tex of state.glTextures) {
        state.gl.deleteTexture(tex);
      }
      state.glTextures = [];
      const loseCtx = state.gl.getExtension('WEBGL_lose_context');
      if (loseCtx) loseCtx.loseContext();
      state.gl = null;
      state.glCanvas = null;
      els.webglHolder.innerHTML = '';
    }

    state.stepCount = 0;
    state.failCount = 0;
    state.canvasBytes = 0;
    state.bufferBytes = 0;
    state.webglBytes = 0;
    state.startTime = 0;

    saveProgress(false);
    updateStats();
    setStatus('リセット済み', 'idle');
    log('すべての Canvas / テクスチャ / バッファ参照を解放しました');
  }

  function cancelCountdown() {
    if (state.countdownId !== null) {
      clearInterval(state.countdownId);
      state.countdownId = null;
    }
  }

  function scheduleAutoStart() {
    if (!autoStart) {
      setStatus('手動待機中 (?auto=0)', 'idle');
      els.countdownHint.textContent = '自動開始は無効です。「開始 / 再開」ボタンで開始してください。';
      return;
    }

    if (instantStart) {
      start();
      return;
    }

    let remain = 1;
    setStatus(`自動開始まで ${remain} 秒...`, 'idle');
    els.countdownHint.textContent =
      `まもなく自動でメモリ確保を開始します（中止するには「停止」を押してください）。`;

    state.countdownId = window.setInterval(() => {
      remain -= 1;
      if (remain <= 0) {
        cancelCountdown();
        start();
      } else {
        setStatus(`自動開始まで ${remain} 秒...`, 'idle');
      }
    }, 1000);
  }

  // イベント登録
  els.startBtn.addEventListener('click', start);
  els.stopBtn.addEventListener('click', stop);
  els.resetBtn.addEventListener('click', reset);
  els.clearHistoryBtn.addEventListener('click', () => {
    localStorage.removeItem(STORAGE_KEY_LAST);
    localStorage.removeItem(STORAGE_KEY_CRASH_COUNT);
    els.lastCrashBox.hidden = true;
    log('クラッシュ履歴をクリアしました');
  });

  window.addEventListener('pagehide', () => {
    // 通常の離脱時は実行中フラグを下ろさない（クラッシュによるリロードと区別しにくいため維持しつつ、明示停止のみ false）
  });

  // 初期化
  renderDeviceInfo();
  loadCrashHistory();
  updateStats();
  scheduleAutoStart();
})();
