/* BrushConv Huashijie Pro built-in shape & texture library loader (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  function createHsjLib(deps) {
    deps = deps || {};
    const BC = deps.BC || {};
    const state = deps.state || {};
    const window = deps.window || defaultWin || {};
    const document = deps.document || defaultDoc || { getElementById: () => null, scripts: [], createElement: () => null, head: { appendChild: () => {} } };
    const URL = deps.URL || (typeof globalThis !== 'undefined' ? globalThis.URL : undefined);
    const Blob = deps.Blob || (typeof globalThis !== 'undefined' ? globalThis.Blob : undefined);
    const fetch = deps.fetch || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
    const AbortController = deps.AbortController || (typeof globalThis !== 'undefined' ? globalThis.AbortController : undefined);
    const toast = deps.toast || (() => {});
    const pushLog = deps.pushLog || (() => {});
    const render = deps.render;
    const schedulePrecheck = deps.schedulePrecheck || (() => {});
    const isBusy = deps.isBusy || (() => false);
    const ShapeLibStore = deps.ShapeLibStore;
    const parallelRangeBlob = deps.parallelRangeBlob || (async () => null);
    const SITE_BASE = deps.SITE_BASE || 'https://lostintianyi0712.github.io/brush-converter/';
    const SITE_RAW_BASE = deps.SITE_RAW_BASE || 'https://raw.githubusercontent.com/LostinTianyi0712/brush-converter/main/';
    const SITE_MIRRORS = deps.SITE_MIRRORS || ['https://gh-proxy.com/', 'https://gh-proxy.org/', 'https://ghfast.top/'];
    const SITE_CDN = deps.SITE_CDN || ['https://cdn.jsdelivr.net/gh/LostinTianyi0712/brush-converter@main/'];

  /* 画世界内置笔尖库（core/hsj-shapes.js，14MB base64 图）：
     安装包不内置该文件，缺库时按需加载——先用上次缓存的字节，再依次试同源、站点绝对地址、
     gh 镜像与 jsDelivr；全都拿不到就提示用户去设置里点「下载笔尖库」。 */
  const HSJ_LIB_KEY = 'hsj';
  let hsjLibState = 'unknown';       // unknown | missing | loading | ready
  const hsjFailedSources = Object.create(null);
  let hsjTipNotified = false;

  function hsjLibElements() {
    return {
      text: document.getElementById('hsjLibText'),
      btn: document.getElementById('btnHsjDownload')
    };
  }
  function renderHsjLibState(msg) {
    const wasLoading = !!state.hsjShapesLoading;
    const nowLoading = hsjLibState === 'loading';
    state.hsjShapesLoading = nowLoading;
    const el = hsjLibElements();
    const label = '下载笔尖库（14MB）';
    if (el.btn) {
      /* 下载中按钮变成「取消」且可点（原来 disabled，14MB 卡住时没法停） */
      el.btn.disabled = false;
      el.btn.textContent = hsjLibState === 'loading' ? '取消下载' : label;
      el.btn.hidden = hsjLibState === 'ready';
    }
    if (el.text) {
      if (hsjLibState === 'ready') el.text.textContent = '已就绪：画世界 ps* 内置笔尖可直接回填（随 App 或已下载）';
      else if (hsjLibState === 'loading') el.text.textContent = msg || '正在下载画世界内置笔尖库…';
      else if (hsjLibState === 'missing') el.text.textContent = '未安装：画世界 BRU 缺内置笔尖时只能留空，点右侧按钮下载（14MB，仅一次）';
      else el.text.textContent = '可选：画世界 BRU 的内置笔尖（ps*）需要它来回填原图';
    }
    if (wasLoading !== nowLoading && Array.isArray(state.files) && state.files.length) schedulePrecheck();
  }
  /* 本地优先：网页版是 js/hsj-shapes.js，安卓/桌面壳是同包内的 ../core/hsj-shapes.js
     （安装包不内置该文件，缺库时按需联网下载）。 */
  function hsjLocalSrc() {
    const scripts = Array.prototype.slice.call(document.scripts || []);
    const inJsDir = scripts.some(function (sc) { return /\/js\/app\.js(\?|$)/.test(sc.src || ''); });
    return inJsDir ? 'js/hsj-shapes.js' : '../core/hsj-shapes.js';
  }
  /* 线上仓库根就是网页包内容，该文件在仓库里是 js/hsj-shapes.js（core/ 不在线上，实测 404），
     所以镜像与 CDN 都拼 js/ 路径——2026-11-08 用 curl 实测：Pages 200、raw 200、gh-proxy 200、jsDelivr 403。 */
  function hsjShapesCandidates() {
    const name = 'js/hsj-shapes.js';
    const list = [hsjLocalSrc()];
    list.push(SITE_BASE + name);                          // 站点绝对地址（安卓/桌面壳兜底）
    for (let i = 0; i < SITE_MIRRORS.length; i++) list.push(SITE_MIRRORS[i] + SITE_RAW_BASE + name);
    for (let i = 0; i < SITE_CDN.length; i++) list.push(SITE_CDN[i] + name);
    return list;
  }
  function loadHsjScript(url) {
    return new Promise(function (resolve, reject) {
      const s = document.createElement('script');
      s.src = url;
      s.onload = function () { resolve(true); };
      s.onerror = function () { s.remove(); reject(new Error('加载失败')); };
      document.head.appendChild(s);
    });
  }
  async function loadHsjFromBlob(bytes) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
    try { await loadHsjScript(url); } finally { URL.revokeObjectURL(url); }
    return !!BC.hsjShapes;
  }
  function hasHsjStockPen() {
    return !!(BC.hsjShapes && BC.hsjShapes.get('textures/gb.png'));
  }
  async function ensureHsjShapes(stockPen) {
    const ready = function () { return stockPen ? hasHsjStockPen() : !!BC.hsjShapes; };
    if (ready()) { hsjLibState = 'ready'; renderHsjLibState(); return true; }
    hsjLibState = 'loading'; renderHsjLibState('正在加载画世界笔尖库…');
    try {
      const cached = BC.hsjShapes ? null : await ShapeLibStore.get(HSJ_LIB_KEY);
      if (cached) {
        try {
          await loadHsjFromBlob(cached);
          if (ready()) { hsjLibState = 'ready'; renderHsjLibState(); if (typeof backfillHsjShapesInFiles === 'function') backfillHsjShapesInFiles(); return true; }
        } catch (e) { hsjFailedSources.cache = true; }
      }
    } catch (e) { /* 缓存不可用：继续在线 */ }
    const urls = hsjShapesCandidates().map(function (u) {
      return stockPen && /^https?:/.test(u) ? u + '?v=2.8.95' : u;
    }).filter(function (u) { return !hsjFailedSources[u]; });
    for (const u of urls) {
      try { await loadHsjScript(u); } catch (e) { hsjFailedSources[u] = true; continue; }
      if (ready()) { hsjLibState = 'ready'; renderHsjLibState(); if (typeof backfillHsjShapesInFiles === 'function') backfillHsjShapesInFiles(); return true; }
      hsjFailedSources[u] = true;
    }
    hsjLibState = BC.hsjShapes ? 'ready' : 'missing'; renderHsjLibState();
    return false;
  }
  async function installHsjBytes(bytes, signal, runToken) {
    if (!bytes || !bytes.length) throw new Error('空文件');
    // AUDIT-20261111-01：先载入、确认注册了 hsjShapes 再写缓存，坏文件不覆盖旧缓存
    /* R202-03：脚本载入是异步的。取消/新一次下载可能发生在「拿到字节 → 载入 → 写缓存」之间，
       以前载入完无条件提交，取消后仍写一次 IndexedDB 并把状态从 unknown 改回 ready。
       每次提交前都确认仍是同一批次且未取消；手动导入图库里的 hsj-shapes.js 不带批次号，行为不变。 */
    if (hsjInstallCancelled(signal, runToken)) return false;
    const bcRef = typeof BC !== 'undefined' && BC ? BC : null;
    const hadPrev = !!(bcRef && Object.prototype.hasOwnProperty.call(bcRef, 'hsjShapes'));
    const prevShapes = bcRef ? bcRef.hsjShapes : undefined;
    const winRef = typeof window !== 'undefined' && window ? window : null;
    const winBC = winRef && winRef.BC && winRef.BC !== bcRef ? winRef.BC : null;
    const hadWinPrev = !!(winBC && Object.prototype.hasOwnProperty.call(winBC, 'hsjShapes'));
    const prevWinShapes = winBC ? winBC.hsjShapes : undefined;
    function rollbackShapes() {
      if (hsjLibState === 'ready') return;
      if (bcRef) {
        if (hadPrev) bcRef.hsjShapes = prevShapes;
        else delete bcRef.hsjShapes;
      }
      if (winBC) {
        if (hadWinPrev) winBC.hsjShapes = prevWinShapes;
        else delete winBC.hsjShapes;
      }
    }
    if (await loadHsjFromBlob(bytes)) {
      if (hsjInstallCancelled(signal, runToken)) { rollbackShapes(); return false; }
      await ShapeLibStore.put(bytes, HSJ_LIB_KEY);
      if (hsjInstallCancelled(signal, runToken)) { rollbackShapes(); return false; }
      hsjLibState = 'ready'; renderHsjLibState();
      const fixed = typeof backfillHsjShapesInFiles === 'function' ? backfillHsjShapesInFiles() : 0;
      toast('画世界内置笔尖库已就绪（14MB，已缓存）' + (fixed ? '，已补回 ' + fixed + ' 支笔尖' : ''), 3500);
      return true;
    }
    if (hsjInstallCancelled(signal, runToken)) { rollbackShapes(); return false; }
    throw new Error('脚本载入后没有注册 hsjShapes');
  }
  let hsjAbort = null;
  /* R202-03：每次开始下载、每次取消都换一个批次号。安装阶段（载入脚本、写缓存、
     提交界面状态）跨多个 await，旧任务在这些边界上必须被认出来，不能覆盖新任务或取消结果。 */
  let hsjRunToken = 0;
  let hsjTexRunToken = 0;
  function hsjInstallCancelled(signal, runToken) {
    if (runToken !== undefined && runToken !== hsjRunToken) return true;
    return hsjCancelled(signal);
  }
  /* 本次下载是否已被用户取消。取消后清掉 cancel 标记再返回，避免影响下一次下载。
     笔尖库与纹理库共用：传各自的 signal 和失败表。 */
  function hsjCancelled(signal, failed) {
    if (!signal || !signal.aborted) return false;
    (failed || hsjFailedSources).cancel = false;
    return true;
  }
  function cancelHsjDownload() {
    if (hsjAbort) { try { hsjAbort.abort(); } catch (e) { /* 忽略 */ } }
    hsjAbort = null;
    hsjRunToken++;
    hsjLibState = 'unknown';
    hsjFailedSources.cancel = true;
    renderHsjLibState();
    toast('已取消下载笔尖库', 2500);
  }
  async function downloadHsjLib(btn) {
    if (hsjLibState === 'loading') { cancelHsjDownload(); return false; }
    const runToken = ++hsjRunToken;
    hsjLibState = 'loading';
    hsjAbort = (typeof AbortController === 'function') ? new AbortController() : null;
    const signal = hsjAbort ? hsjAbort.signal : undefined;
    renderHsjLibState('连接中…');
    const urls = hsjShapesCandidates();
    let lastErr = null;
    /* 1) 多源并发分块：Pages 单连接实测约 21KB/s，4 路分块能到 250KB/s 以上 */
    try {
      const blob = await parallelRangeBlob(urls, function (got) {
        renderHsjLibState('下载中 ' + (got / 1048576).toFixed(1) + 'MB');
      }, { chunkBytes: 2 * 1048576, parallel: 4, signal: signal });
      // AUDIT-20261111-04：拿到字节时用户可能已经点了取消——不安装、也不退回单连接重下
      if (hsjCancelled(signal)) return false;
      if (blob && blob.size) {
        try { return await installHsjBytes(new Uint8Array(await blob.arrayBuffer()), signal, runToken); }
        catch (e) { lastErr = e; }
      }
    } catch (e) {
      if (hsjCancelled(signal) || (e && e.name === 'AbortError')) { hsjFailedSources.cancel = false; return false; }
      lastErr = e;
    }
    /* 2) 单连接兜底：源不支持 Range 时走流式读取 */
    for (const u of urls) {
      if (hsjCancelled(signal)) return false;
      try {
        renderHsjLibState('下载中…');
        const res = await fetch(u, { cache: 'no-store', signal: signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const total = Number(res.headers.get('content-length')) || 0;
        let got = 0;
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        let bytes;
        if (reader) {
          const parts = [];
          for (;;) {
            const r = await reader.read();
            if (r.done) break;
            parts.push(r.value); got += r.value.length;
            const pct = total ? Math.min(99, Math.round(got * 100 / total)) : null;
            renderHsjLibState(pct === null ? ('下载中 ' + (got / 1048576).toFixed(1) + 'MB') : ('下载中 ' + pct + '%'));
          }
          bytes = new Uint8Array(got);
          let off = 0;
          parts.forEach(function (part) { bytes.set(part, off); off += part.length; });
        } else {
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (hsjCancelled(signal)) return false;
        return await installHsjBytes(bytes, signal, runToken);
      } catch (e) {
        if (e && e.name === 'AbortError') { hsjAbort = null; return false; }
        lastErr = e; hsjFailedSources[u] = true;
      }
    }
    hsjAbort = null;
    if (hsjFailedSources.cancel) { hsjFailedSources.cancel = false; return false; }
    hsjLibState = 'missing'; renderHsjLibState();
    toast('下载失败：' + ((lastErr && lastErr.message) || '网络不可用') + '，可稍后重试', 6000);
    return false;
  }

  /* 【第187轮】画世界内置纹理库（core/hsj-textures.js，31MB，156 张 ptN）。
     与笔尖库同一套懒加载策略：IndexedDB 缓存 → 同源 → 站点绝对地址 → gh 镜像 → jsDelivr。
     单独写一份而不去改造笔尖库那套：那套已经稳定运行、又被多个测试锁着，为复用动它不值。
     注意 SITE_* 常量声明在文件后部，只能**在函数内**引用——顶层读会 TDZ ReferenceError，
     v2.8.45 就因为这个一路带 5 个版本没人发现（图库按钮消失、检查更新失效）。 */
  const HSJ_TEX_KEY = 'hsjTex';
  const HSJ_TEX_NAME = 'js/hsj-textures.js';
  const HSJ_TEX_MB = 31;
  let hsjTexState = 'unknown';        // unknown | missing | loading | ready
  const hsjTexFailed = Object.create(null);
  let hsjTexAbort = null;

  function hsjTexReady() { return !!BC.hsjTextures; }
  function hsjTexElements() {
    return {
      text: document.getElementById('hsjTexText'),
      btn: document.getElementById('btnHsjTexDownload')
    };
  }
  function renderHsjTexState(msg) {
    const wasLoading = !!state.hsjTexLoading;
    const nowLoading = hsjTexState === 'loading';
    state.hsjTexLoading = nowLoading;
    const el = hsjTexElements();
    const label = '下载纹理库（' + HSJ_TEX_MB + 'MB）';
    if (el.btn) {
      el.btn.disabled = false;
      el.btn.textContent = hsjTexState === 'loading' ? '取消下载纹理' : label;
      el.btn.hidden = hsjTexState === 'ready';
    }
    if (el.text) {
      if (hsjTexState === 'ready') el.text.textContent = '已就绪：画世界 BRU 的内置纹理（pt*）可直接补像素（随 App 或已下载）';
      else if (hsjTexState === 'loading') el.text.textContent = msg || '正在下载画世界内置纹理库…';
      else if (hsjTexState === 'missing') el.text.textContent = '未安装：BRU 带纹理引用却没有像素时纹理只能留空，点右侧按钮下载（' + HSJ_TEX_MB + 'MB，仅一次）';
      else el.text.textContent = '画世界内置纹理库（可选）：BRU 的纹理（pt*，156 张）需要它补上纹理像素';
    }
    if (wasLoading !== nowLoading && Array.isArray(state.files) && state.files.length) schedulePrecheck();
  }
  function hsjTexLocalSrc() {
    const scripts = Array.prototype.slice.call(document.scripts || []);
    const inJsDir = scripts.some(function (sc) { return /\/js\/app\.js(\?|$)/.test(sc.src || ''); });
    return inJsDir ? HSJ_TEX_NAME : '../core/hsj-textures.js';
  }
  /* 线上仓库根就是网页包内容，文件在 js/ 下（core/ 不在线上，实测 404），
     所以镜像与 CDN 一律拼 js/ 路径。 */
  function hsjTexCandidates() {
    const list = [hsjTexLocalSrc()];
    list.push(SITE_BASE + HSJ_TEX_NAME);
    for (let i = 0; i < SITE_MIRRORS.length; i++) list.push(SITE_MIRRORS[i] + SITE_RAW_BASE + HSJ_TEX_NAME);
    for (let i = 0; i < SITE_CDN.length; i++) list.push(SITE_CDN[i] + HSJ_TEX_NAME);
    return list;
  }
  async function loadScriptFromBytes(bytes) {
    const url = URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));
    try { await loadHsjScript(url); } finally { URL.revokeObjectURL(url); }
  }
  async function ensureHsjTextures() {
    if (hsjTexReady()) { hsjTexState = 'ready'; renderHsjTexState(); return true; }
    hsjTexState = 'loading'; renderHsjTexState('正在加载画世界纹理库…');
    try {
      const cached = await ShapeLibStore.get(HSJ_TEX_KEY);
      if (cached) {
        try {
          await loadScriptFromBytes(cached);
          if (hsjTexReady()) {
            hsjTexState = 'ready'; renderHsjTexState();
            if (typeof render === 'function') render();
            return true;
          }
        } catch (e) { hsjTexFailed.cache = true; }
      }
    } catch (e) { /* 缓存不可用：继续在线 */ }
    const urls = hsjTexCandidates().filter(function (u) { return !hsjTexFailed[u]; });
    for (const u of urls) {
      try { await loadHsjScript(u); } catch (e) { hsjTexFailed[u] = true; continue; }
      if (hsjTexReady()) {
        hsjTexState = 'ready'; renderHsjTexState();
        if (typeof render === 'function') render();
        return true;
      }
      hsjTexFailed[u] = true;
    }
    hsjTexState = 'missing'; renderHsjTexState();
    return false;
  }
  async function installHsjTexBytes(bytes, signal, runToken) {
    if (!bytes || !bytes.length) throw new Error('空文件');
    // AUDIT-20261111-01：先载入、确认注册了 hsjTextures 再写缓存
    /* R202-03：与笔尖库同一处竞态——载入脚本期间取消后，旧任务不得写缓存/把状态改回 ready，也不得污染全局 BC.hsjTextures。 */
    function stale() {
      return (runToken !== undefined && runToken !== hsjTexRunToken) || hsjCancelled(signal, hsjTexFailed);
    }
    if (stale()) return false;
    const bcRef = typeof BC !== 'undefined' && BC ? BC : null;
    const hadPrev = !!(bcRef && Object.prototype.hasOwnProperty.call(bcRef, 'hsjTextures'));
    const prevTex = bcRef ? bcRef.hsjTextures : undefined;
    const winRef = typeof window !== 'undefined' && window ? window : null;
    const winBC = winRef && winRef.BC && winRef.BC !== bcRef ? winRef.BC : null;
    const hadWinPrev = !!(winBC && Object.prototype.hasOwnProperty.call(winBC, 'hsjTextures'));
    const prevWinTex = winBC ? winBC.hsjTextures : undefined;
    function rollbackTex() {
      if (hsjTexState === 'ready') return;
      if (bcRef) {
        if (hadPrev) bcRef.hsjTextures = prevTex;
        else delete bcRef.hsjTextures;
      }
      if (winBC) {
        if (hadWinPrev) winBC.hsjTextures = prevWinTex;
        else delete winBC.hsjTextures;
      }
    }
    await loadScriptFromBytes(bytes);
    if (hsjTexReady()) {
      if (stale()) { rollbackTex(); return false; }
      await ShapeLibStore.put(bytes, HSJ_TEX_KEY);
      if (stale()) { rollbackTex(); return false; }
      hsjTexState = 'ready'; renderHsjTexState();
      if (typeof render === 'function') render();
      toast('画世界内置纹理库已就绪（' + HSJ_TEX_MB + 'MB，已缓存，156 张纹理可用）', 3500);
      return true;
    }
    if (stale()) { rollbackTex(); return false; }
    throw new Error('脚本载入后没有注册 hsjTextures');
  }
  function cancelHsjTexDownload() {
    if (hsjTexAbort) { try { hsjTexAbort.abort(); } catch (e) { /* 忽略 */ } }
    hsjTexAbort = null;
    hsjTexRunToken++;
    hsjTexState = 'unknown';
    hsjTexFailed.cancel = true;
    renderHsjTexState();
    toast('已取消下载纹理库', 2500);
  }
  async function downloadHsjTexLib(btn) {
    if (hsjTexState === 'loading') { cancelHsjTexDownload(); return false; }
    const runToken = ++hsjTexRunToken;
    hsjTexState = 'loading';
    hsjTexAbort = (typeof AbortController === 'function') ? new AbortController() : null;
    const signal = hsjTexAbort ? hsjTexAbort.signal : undefined;
    renderHsjTexState('连接中…');
    const urls = hsjTexCandidates();
    let lastErr = null;
    /* 1) 多源并发分块：大文件走 4 路 Range 才跑得动（单连接实测约 21KB/s） */
    try {
      const blob = await parallelRangeBlob(urls, function (got) {
        renderHsjTexState('下载中 ' + (got / 1048576).toFixed(1) + 'MB / ' + HSJ_TEX_MB + 'MB');
      }, { chunkBytes: 2 * 1048576, parallel: 4, signal: signal });
      if (hsjCancelled(signal, hsjTexFailed)) return false;
      if (blob && blob.size) {
        try { return await installHsjTexBytes(new Uint8Array(await blob.arrayBuffer()), signal, runToken); }
        catch (e) { lastErr = e; }
      }
    } catch (e) {
      if (hsjCancelled(signal, hsjTexFailed) || (e && e.name === 'AbortError')) { hsjTexFailed.cancel = false; return false; }
      lastErr = e;
    }
    /* 2) 单连接兜底：源不支持 Range 时流式读取 */
    for (const u of urls) {
      if (hsjCancelled(signal, hsjTexFailed)) return false;
      try {
        renderHsjTexState('下载中…');
        const res = await fetch(u, { cache: 'no-store', signal: signal });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const total = Number(res.headers.get('content-length')) || 0;
        let got = 0;
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        let bytes;
        if (reader) {
          const parts = [];
          for (;;) {
            const r = await reader.read();
            if (r.done) break;
            parts.push(r.value); got += r.value.length;
            const pct = total ? Math.min(99, Math.round(got * 100 / total)) : null;
            renderHsjTexState(pct === null ? ('下载中 ' + (got / 1048576).toFixed(1) + 'MB') : ('下载中 ' + pct + '%'));
          }
          bytes = new Uint8Array(got);
          let off = 0;
          parts.forEach(function (part) { bytes.set(part, off); off += part.length; });
        } else {
          bytes = new Uint8Array(await res.arrayBuffer());
        }
        if (hsjCancelled(signal, hsjTexFailed)) return false;
        return await installHsjTexBytes(bytes, signal, runToken);
      } catch (e) {
        if (e && e.name === 'AbortError') { hsjTexAbort = null; return false; }
        lastErr = e; hsjTexFailed[u] = true;
      }
    }
    hsjTexAbort = null;
    if (hsjTexFailed.cancel) { hsjTexFailed.cancel = false; return false; }
    hsjTexState = 'missing'; renderHsjTexState();
    toast('纹理库下载失败：' + ((lastErr && lastErr.message) || '网络不可用') + '，可稍后重试', 6000);
    return false;
  }

  let hsjShapesLoading = null;
  let hsjShapesLoadingStock = false;
  function needsHsjShape(b, wanted) {
    if (!b || b.source !== 'bru') return false;
    const matches = function (layer) {
      if (!layer || layer.tip) return false;
      const key = BC.convert && typeof BC.convert.builtinTipKey === 'function'
        ? BC.convert.builtinTipKey(layer)
        : (/^ps(?:[1-9]|[1-9][0-9]|1[0-7][0-9]|18[0-4])$/.test(layer.oldTexId || '') && layer.oldTexId);
      return wanted ? key === wanted : !!key;
    };
    return matches(b) || (!b.dualTip && !(b.dualBrush && b.dualBrush.tip) && matches(b.dualSubBrush));
  }
  function needsHsjBuiltinTip(b) {
    return needsHsjShape(b);
  }
  function backfillHsjShapesInFiles() {
    const hasLib = !!BC.hsjShapes;
    const shapeRes = typeof state !== 'undefined' && state && state.shapeLib ? state.shapeLib : null;
    if ((!hasLib && !shapeRes) || typeof state === 'undefined' || !state || !Array.isArray(state.files)) return 0;
    let fixed = 0;
    const opts = shapeRes ? { shapeResources: shapeRes } : undefined;
    for (let i = 0; i < state.files.length; i++) {
      const rec = state.files[i];
      if (!rec || !Array.isArray(rec.brushes)) continue;
      /* 【第272轮】Procreate 内置素材（bundledShapePath / bundledGrainPath）也要回补：
         用户常见顺序是「先导笔刷包、后导/下载素材库」，解析那一刻库还没到位，
         笔刷被定型成无笔尖/无纹理，之后再导库不会自动回头补。 */
      let count = BC.convert.restoreHsjTips(rec, opts);
      if (shapeRes && BC.convert.restoreProcreateBundled) {
        const n2 = BC.convert.restoreProcreateBundled(rec, { shapeResources: shapeRes });
        if (n2 > 0) count += n2;
      }
      if (count > 0) {
        fixed += count;
        rec.brushes.forEach(function (b) {
          if (b && b.tip && b.tipSource === 'synth') delete b.tipSource;
        });
        if (Array.isArray(rec.warnings) && rec.brushes.every(function (b) { return !b || !!b.tip; })) {
          rec.warnings = rec.warnings.filter(function (w) {
            const t = String(w);
            return t.indexOf('没有笔尖') < 0 && t.indexOf('内置笔尖') < 0 &&
              t.indexOf('笔尖图在素材库里没取到') < 0;
          });
        }
      }
    }
    if (fixed > 0 && typeof render === 'function') render();
    return fixed;
  }
  async function restoreHsjShapes(parsed) {
    const shapeRes = typeof state !== 'undefined' && state && state.shapeLib;
    if (shapeRes) BC.convert.restoreHsjTips(parsed, { shapeResources: shapeRes });
    const needed = parsed && parsed.brushes && parsed.brushes.some(needsHsjBuiltinTip);
    if (!needed) return;
    const stockPen = parsed.brushes.some(function (b) {
      return needsHsjShape(b, 'textures/gb.png');
    });
    try {
      if (!BC.hsjShapes || (stockPen && !hasHsjStockPen())) {
        let ok = false;
        if (hsjShapesLoading) {
          const hadStock = hsjShapesLoadingStock;
          ok = await hsjShapesLoading;
          // 并发时若前序请求未拉取 stockPen，而后到请求需要 stockPen 且仍未就绪，则自动补齐
          if (stockPen && !hadStock && !hasHsjStockPen()) {
            if (!hsjShapesLoading || !hsjShapesLoadingStock) {
              const p = ensureHsjShapes(true);
              hsjShapesLoading = p;
              hsjShapesLoadingStock = true;
              try { ok = await p; }
              finally {
                if (hsjShapesLoading === p) { hsjShapesLoading = null; hsjShapesLoadingStock = false; }
              }
            } else {
              ok = await hsjShapesLoading;
            }
          }
        } else {
          const p = ensureHsjShapes(stockPen);
          hsjShapesLoading = p;
          hsjShapesLoadingStock = !!stockPen;
          try { ok = await p; }
          finally {
            if (hsjShapesLoading === p) { hsjShapesLoading = null; hsjShapesLoadingStock = false; }
          }
        }
        if (!ok && (!BC.hsjShapes || (stockPen && !hasHsjStockPen())) && !hsjTipNotified && !state.hsjShapesLoading && !state.shapeLibLoading) {
          hsjTipNotified = true;
          toast('有笔刷缺画世界内置笔尖：可在「设置」里点「下载笔尖库（14MB）」补回', 6500);
        }
      }
      if (BC.hsjShapes) BC.convert.restoreHsjTips(parsed, shapeRes ? { shapeResources: shapeRes } : undefined);
      else pushLog('画世界内置笔尖库未载入');
    } catch (e) { pushLog(String(e.message || e)); }
  }

  let hsjTexturesLoading = null;
  function needsHsjTexture(brush) {
    if (!brush || brush.source !== 'bru') return false;
    const matches = function (layer) {
      return !!(layer && layer.hasTexture && !layer._grainRgba && !layer._patternPixels &&
        /^pt[1-9][0-9]*$/.test(layer.texAssetId || ''));
    };
    return matches(brush) || !!(brush.dualSubBrush && matches(brush.dualSubBrush));
  }
  async function restoreHsjResources(parsed) {
    await restoreHsjShapes(parsed);
    if (hsjTexReady() || !parsed.brushes.some(needsHsjTexture)) return;
    if (!hsjTexturesLoading) hsjTexturesLoading = ensureHsjTextures().finally(function () { hsjTexturesLoading = null; });
    await hsjTexturesLoading;
  }

  /* 画世界内置笔尖库：设置区按钮 + 首次状态渲染 */
  function initHsjLibUi() {
    renderHsjLibState();
    const btn = document.getElementById('btnHsjDownload');
    if (!btn) return;
    btn.addEventListener('click', function () { downloadHsjLib(btn); });
    /* 已内置的包直接置 ready，省得用户白点 */
    if (BC.hsjShapes) { hsjLibState = 'ready'; renderHsjLibState(); return; }
    if (typeof ShapeLibStore !== 'undefined' && ShapeLibStore && typeof ShapeLibStore.get === 'function') {
      hsjLibState = 'loading';
      renderHsjLibState('正在加载画世界笔尖库…');
      ShapeLibStore.get(HSJ_LIB_KEY).then(function (cached) {
        if (!cached || BC.hsjShapes) return;
        return loadHsjFromBlob(cached).then(function (ok) {
          if (ok) {
            hsjLibState = 'ready';
            renderHsjLibState();
            if (typeof backfillHsjShapesInFiles === 'function') backfillHsjShapesInFiles();
          }
        });
      }).catch(function () { /* 忽略缓存读取异常 */ }).finally(function () {
        if (hsjLibState === 'loading') {
          hsjLibState = BC.hsjShapes ? 'ready' : 'unknown';
          renderHsjLibState();
        }
      });
    }
  }

  /* 【第187轮】纹理库初始化：随 App 内置的包直接置 ready；只有 IndexedDB 里已有缓存时才
     静默载入。31MB 一律不主动联网——必须用户自己点按钮，避免开页面就吃流量。 */
  function initHsjTextures() {
    const btn = document.getElementById('btnHsjTexDownload');
    if (!btn) return;
    btn.addEventListener('click', function () { downloadHsjTexLib(btn); });
    if (BC.hsjTextures) { hsjTexState = 'ready'; renderHsjTexState(); return; }
    if (typeof ShapeLibStore !== 'undefined' && ShapeLibStore && typeof ShapeLibStore.get === 'function') {
      hsjTexState = 'loading';
      renderHsjTexState('正在加载画世界纹理库…');
      ShapeLibStore.get(HSJ_TEX_KEY).then(function (cached) {
        if (!cached || BC.hsjTextures) return;
        return loadScriptFromBytes(cached).then(function () {
          if (BC.hsjTextures) {
            hsjTexState = 'ready';
            renderHsjTexState();
            if (typeof render === 'function') render();
          }
        });
      }).catch(function () { /* 忽略缓存读取异常 */ }).finally(function () {
        if (hsjTexState === 'loading') {
          hsjTexState = BC.hsjTextures ? 'ready' : 'unknown';
          renderHsjTexState();
        }
      });
    }
  }

  /* 手动导入画世界内置笔尖库（hsj-shapes.js）与纹理库（hsj-textures.js）：
     支持直接选单个或多个 .js 文件，也支持包含它们的 .zip；先按尾部注册签名校验，
     只放行合法库脚本，坏文件或无关脚本绝不执行也不覆盖已有缓存。 */
  function hsjScriptSnippet(bytes, start, end) {
    let out = '';
    const lo = Math.max(0, start), hi = Math.min(bytes.length, end);
    for (let i = lo; i < hi; i++) out += String.fromCharCode(bytes[i]);
    return out;
  }
  function detectHsjScriptKind(bytes, name) {
    if (!bytes || bytes.length <= 1024) return null;
    const tail = hsjScriptSnippet(bytes, bytes.length - 512, bytes.length);
    const hasShapes = /\{\s*['"]?hsjShapes['"]?\s*:\s*api\s*\}/.test(tail) || /['"]?\bhsjShapes['"]?\s*:\s*api\b/.test(tail);
    const hasTextures = /\{\s*['"]?hsjTextures['"]?\s*:\s*api\s*\}/.test(tail) || /['"]?\bhsjTextures['"]?\s*:\s*api\b/.test(tail);
    if (hasShapes && !hasTextures) return 'shapes';
    if (hasTextures && !hasShapes) return 'textures';
    const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
    if (hasShapes && base.indexOf('shape') >= 0) return 'shapes';
    if (hasTextures && base.indexOf('tex') >= 0) return 'textures';
    return null;
  }
  async function importHsjFiles(fileList) {
    const list = Array.prototype.slice.call(fileList || []);
    const res = { ok: false, shapes: false, textures: false, errors: [] };
    if (!list.length) return res;
    let shapesBytes = null;
    let texturesBytes = null;
    let zipFailed = false;
    function takeCandidate(name, bytes, bucket) {
      const kind = detectHsjScriptKind(bytes, name);
      if (kind === 'shapes') bucket.shapes = bytes;
      else if (kind === 'textures') bucket.textures = bytes;
      return kind;
    }
    const collected = { shapes: null, textures: null };
    for (let i = 0; i < list.length; i++) {
      const f = list[i];
      if (!f) continue;
      const fname = String(f.name || '');
      const isZip = /\.zip$/i.test(fname);
      try {
        const raw = await f.arrayBuffer();
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
        if (!bytes.length) { res.errors.push(fname + '：空文件'); continue; }
        if (isZip) {
          if (!BC || !BC.zip || typeof BC.zip.read !== 'function') throw new Error('ZIP 读取模块未就绪');
          const entries = BC.zip.read(bytes);
          // 先收集到 ZIP 局部缓存，确认整包无 CRC/解压失败后再合并提交，绝不让损坏 ZIP 的半包覆盖旧缓存
          const zipBucket = { shapes: null, textures: null };
          let foundInZip = false;
          for (let j = 0; j < entries.length; j++) {
            const e = entries[j];
            if (e.dir) continue;
            const entryData = e.data();
            const base = String(e.name || '').split(/[\\/]/).pop().toLowerCase();
            if (!/\.js$/i.test(base)) continue;
            if (takeCandidate(base, entryData, zipBucket)) foundInZip = true;
          }
          if (!foundInZip) {
            res.errors.push(fname + '：未找到画世界笔尖库或纹理库脚本');
          } else {
            if (zipBucket.shapes) collected.shapes = zipBucket.shapes;
            if (zipBucket.textures) collected.textures = zipBucket.textures;
          }
        } else {
          if (!takeCandidate(fname, bytes, collected)) res.errors.push(fname + '：不是有效的画世界笔尖库或纹理库文件');
        }
      } catch (e) {
        if (isZip) zipFailed = true;
        const msg = (e && e.message) || String(e);
        res.errors.push(fname + '：' + msg);
        pushLog('画世界素材库读取失败 ' + fname + '：' + msg);
      }
    }
    shapesBytes = collected.shapes;
    texturesBytes = collected.textures;
    if (zipFailed && !shapesBytes && !texturesBytes) {
      toast('压缩包读取失败，已忽略这批文件；原有画世界素材库保持不变', 6000);
      return res;
    }
    if (!shapesBytes && !texturesBytes) {
      toast('未识别到画世界笔尖库（hsj-shapes.js）或纹理库（hsj-textures.js），原有素材库保持不变', 6500);
      return res;
    }
    if (shapesBytes) {
      if (hsjLibState === 'loading') cancelHsjDownload();
      const token = ++hsjRunToken;
      try {
        res.shapes = !!(await installHsjBytes(shapesBytes, undefined, token));
      } catch (e) {
        const msg = (e && e.message) || String(e);
        res.errors.push('笔尖库安装失败：' + msg);
        pushLog('画世界笔尖库导入失败：' + msg);
      }
    }
    if (texturesBytes) {
      if (hsjTexState === 'loading') cancelHsjTexDownload();
      const token = ++hsjTexRunToken;
      try {
        res.textures = !!(await installHsjTexBytes(texturesBytes, undefined, token));
      } catch (e) {
        const msg = (e && e.message) || String(e);
        res.errors.push('纹理库安装失败：' + msg);
        pushLog('画世界纹理库导入失败：' + msg);
      }
    }
    res.ok = res.shapes || res.textures;
    if (res.shapes && res.textures) {
      toast('画世界笔尖库和纹理库均已导入并缓存，下次启动自动加载', 4500);
    } else if (!res.ok) {
      toast('画世界素材库导入失败：' + (res.errors[0] || '文件无效') + '；原有素材库保持不变', 6500);
    }
    return res;
  }
  function initHsjImportUi() {
    const btn = document.getElementById('btnHsjImport');
    const input = document.getElementById('hsjLibInput');
    if (!btn || !input) return;
    btn.addEventListener('click', function () {
      if (isBusy()) { toast('正在转换，稍后再导入画世界素材库', 5000); return; }
      input.click();
    });
    input.addEventListener('change', function (e) {
      const files = Array.prototype.slice.call((e && e.target && e.target.files) || []);
      if (e && e.target) e.target.value = '';
      if (!files.length) return;
      if (isBusy()) { toast('正在转换，稍后再导入画世界素材库', 5000); return; }
      importHsjFiles(files);
    });
  }

    return {
      HSJ_LIB_KEY,
      HSJ_TEX_KEY,
      HSJ_TEX_NAME,
      HSJ_TEX_MB,
      hsjLibElements,
      renderHsjLibState,
      hsjLocalSrc,
      hsjShapesCandidates,
      loadHsjScript,
      loadHsjFromBlob,
      hasHsjStockPen,
      ensureHsjShapes,
      installHsjBytes,
      hsjInstallCancelled,
      hsjCancelled,
      cancelHsjDownload,
      downloadHsjLib,
      hsjTexReady,
      hsjTexElements,
      renderHsjTexState,
      hsjTexLocalSrc,
      hsjTexCandidates,
      loadScriptFromBytes,
      ensureHsjTextures,
      installHsjTexBytes,
      cancelHsjTexDownload,
      downloadHsjTexLib,
      needsHsjShape,
      needsHsjBuiltinTip,
      backfillHsjShapesInFiles,
      restoreHsjShapes,
      needsHsjTexture,
      restoreHsjResources,
      initHsjLibUi,
      initHsjTextures,
      detectHsjScriptKind,
      importHsjFiles,
      initHsjImportUi
    };
  }

  const api = { createHsjLib };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { hsjLib: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
