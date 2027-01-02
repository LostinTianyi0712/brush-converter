/* BrushConv Procreate built-in shape library subsystem (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  const SHAPE_LIB_PACKS = {
    lite: {
      key: 'lite',
      parts: ['Procreate内置笔尖图库_精简512.zip'],
      zipName: 'Procreate内置笔尖图库_精简512.zip',
      label: '精简版 · 最长边 512 px',
      doneText: '图库包已下载并导入',
      totalMB: 63,
    },
    full: {
      key: 'full',
      /* 【第302轮（作者：Claude）R302-03】并入 5.4.15 的 268 张原生分辨率图后 605,050,357B，切 8 卷（安卓端清理循环上限 8） */
      parts: ['Procreate内置笔尖图库_原图.zip.part1', 'Procreate内置笔尖图库_原图.zip.part2', 'Procreate内置笔尖图库_原图.zip.part3',
        'Procreate内置笔尖图库_原图.zip.part4', 'Procreate内置笔尖图库_原图.zip.part5', 'Procreate内置笔尖图库_原图.zip.part6',
        'Procreate内置笔尖图库_原图.zip.part7', 'Procreate内置笔尖图库_原图.zip.part8'],
      zipName: 'Procreate内置笔尖图库_原图.zip',
      label: '原图版 · 原始分辨率',
      doneText: '原图图库包已下载并导入',
      totalMB: 577,
    },
  };
  /* 原生壳（安卓 file:///android_asset、Electron file://）相对路径都取不到站点资源，
     统一用站点绝对地址；网页版仍用同源相对路径（可离线缓存）。 */
  const SITE_BASE = 'https://lostintianyi0712.github.io/brush-converter/';
  /* 国内直连 GitHub 实测很慢（0.1~2MB/s 大幅波动，raw/jsDelivr 直接连不上）：
     附上 gh 加速镜像（代理 raw.githubusercontent.com，带 CORS *、支持 Range 断点续传），
     下载时多源竞速，哪个快用哪个；镜像挂了也不影响直连兜底。 */
  const SITE_RAW_BASE = 'https://raw.githubusercontent.com/LostinTianyi0712/brush-converter/main/';
  /* 2026-11-07 实测（本机直连、无代理，取 512KB 片段）：
       Pages 直连 21.7 KB/s ｜ raw 直连 24.6 ｜ jsDelivr 17.3 ｜ gh-proxy 77.7 ｜ ghfast 78.9。
     单连接被限速，所以：① 镜像/jsd 排前面，直连只做兜底；② 单连接慢就靠多连接分段并发。 */
  const SITE_MIRRORS = ['https://gh-proxy.com/', 'https://gh-proxy.org/', 'https://ghfast.top/'];
  const SITE_CDN = ['https://cdn.jsdelivr.net/gh/LostinTianyi0712/brush-converter@main/'];

  function createShapeLib(deps) {
    deps = deps || {};
    const BC = deps.BC;
    const state = deps.state || {};
    const window = deps.window || defaultWin || {};
    const document = deps.document || defaultDoc || { getElementById: () => null, querySelector: () => null, createElement: () => null };
    const $ = deps.$ || (sel => document.querySelector ? document.querySelector(sel) : null);
    const location = deps.location || (typeof globalThis !== 'undefined' && globalThis.location) || { protocol: '' };
    const localStorage = deps.localStorage || (typeof globalThis !== 'undefined' ? globalThis.localStorage : undefined);
    const indexedDB = deps.indexedDB || window.indexedDB || (typeof globalThis !== 'undefined' ? globalThis.indexedDB : undefined);
    const fetch = deps.fetch || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
    const Blob = deps.Blob || (typeof globalThis !== 'undefined' ? globalThis.Blob : undefined);
    const File = deps.File || (typeof globalThis !== 'undefined' ? globalThis.File : undefined);
    const URL = deps.URL || (typeof globalThis !== 'undefined' ? globalThis.URL : undefined);
    const Image = deps.Image || (typeof globalThis !== 'undefined' ? globalThis.Image : undefined);
    const AbortController = deps.AbortController || (typeof globalThis !== 'undefined' ? globalThis.AbortController : undefined);
    const atob = deps.atob || (typeof globalThis !== 'undefined' ? globalThis.atob : undefined);
    const btoa = deps.btoa || (typeof globalThis !== 'undefined' ? globalThis.btoa : undefined);
    const createImageBitmap = deps.createImageBitmap || (typeof globalThis !== 'undefined' ? globalThis.createImageBitmap : undefined);
    const toast = deps.toast || (() => {});
    const pushLog = deps.pushLog || (() => {});
    const setProgress = deps.setProgress || (() => {});
    const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const isBusy = deps.isBusy || (() => false);
    const render = deps.render || (() => {});
    const schedulePrecheck = deps.schedulePrecheck || (() => {});
    const parseRecord = deps.parseRecord || (async () => {});
    const parsedTipLimit = deps.parsedTipLimit || (() => 512);
    const libraryResourceCount = deps.libraryResourceCount || (() => 0);
    const installHsjBytes = deps.installHsjBytes;
    const installHsjTexBytes = deps.installHsjTexBytes;
    const backfillHsjShapesInFiles = deps.backfillHsjShapesInFiles;

  /* ---------------- 内置笔尖图库（Procreate 内置 shape 资源） ----------------
     Procreate 内置笔刷的 Shape 图不随 .brushset 导出，包里只有资源名（bundledShapePath）。
     用户可以从自己的 Procreate 安装/备份里整理出这些图，打包成 ZIP 或直接选文件夹，
     导入时按文件名补回真图，避免退化成合成圆头。 */
  /* 图库已导入 → 下载按钮灰掉写「图库已安装」，别再让用户怀疑没生效又下一遍 32MB。
     换包/删包统一走下面的「删除已下载的图库」；已经装了精简档时仍可升到高清档。 */
  function syncShapeLibDownloadButtons() {
    const lite = document.getElementById('btnShapeLibDownload');
    const full = document.getElementById('btnShapeLibDownloadFull');
    const installed = !!(state.shapeLib && state.shapeLib.size);
    if (lite && lite.dataset && lite.dataset.label) {
      if (installed && state.shapeLibLegacyLite) {
        lite.hidden = false;
        lite.disabled = false;
        lite.textContent = '更新至 560 张（约 63MB）';
        lite.title = '原有 292 张可继续使用，无需先删除。';
      } else if (installed) {
        lite.disabled = true;
        lite.textContent = '图库已安装';
        lite.title = '图库已经导入（' + state.shapeLib.size + ' 张），不用再下载；要换或删见下面的「删除已下载的图库」';
      } else {
        lite.disabled = false;
        lite.hidden = false;
        lite.textContent = lite.dataset.label;
        lite.title = '';
      }
    }
    if (full && full.dataset && full.dataset.label) {
      if (installed) {
        // 不管装的是哪一档，216MB 那份都先别让点：重复下 216MB 既费流量又容易塞满手机
        full.disabled = true;
        full.textContent = state.shapeLibPackKey === 'full' ? '原图版已安装' : '原图版（先删除当前图库）';
        full.title = state.shapeLibPackKey === 'full'
          ? '已经在用原图高清图库，无需再下载'
          : '已经装了图库（' + state.shapeLib.size + ' 张）。想换 577MB 高清版，先点下面「删除已下载的图库」，再点这里下载';
      } else {
        full.disabled = false;
        full.textContent = full.dataset.label;
        full.title = '高清图库约 577MB，手机空间紧张时用上面的 63MB 版';
      }
    }
  }
  let shapeLibLoadingDepth = 0;
  function beginShapeLibLoading() {
    shapeLibLoadingDepth++;
    const becameLoading = !state.shapeLibLoading;
    state.shapeLibLoading = true;
    if (becameLoading) {
      updateShapeLibText();
      if (Array.isArray(state.files) && state.files.length) {
        render();
        schedulePrecheck();
      }
    }
  }
  function endShapeLibLoading() {
    shapeLibLoadingDepth = Math.max(0, shapeLibLoadingDepth - 1);
    const stillLoading = shapeLibLoadingDepth > 0;
    const changed = !!state.shapeLibLoading !== stillLoading;
    state.shapeLibLoading = stillLoading;
    if (changed) {
      updateShapeLibText();
      if (!stillLoading && Array.isArray(state.files) && state.files.length) {
        render();
        schedulePrecheck();
      }
    }
  }
  function updateShapeLibText() {
    syncShapeLibDownloadButtons();
    const el = $('#shapeLibText');
    if (!el) return;
    if (state.shapeLib && state.shapeLib.size) {
      el.textContent = '图库已加载：' + state.shapeLib.size + ' 张' +
        (state.shapeLibBytes ? '（' + Math.round(state.shapeLibBytes / 1048576) + 'MB）' : '');
    } else if (state.shapeLibLoading) {
      el.textContent = '正在加载图库，完成后会自动补回笔尖和颗粒原图…';
    } else {
      // 安卓壳 / 网页版都能直接下（安卓壳走站点绝对地址），把入口写在提示里，别让用户找按钮
      const canDownload = window.BrushNative || window.BrushDesktop || /^https?:/.test(location.protocol);
      if (state.shapeLibBuiltIn === false && state.shapeLibError) {
        el.textContent = canDownload
          ? '还没有图库：下面下载一份，或用「选择图库文件夹」导入'
          : '图库包没读到（' + state.shapeLibError + '）：可以点「选择图库文件夹」手动指定';

      } else {
        el.textContent = canDownload
          ? '还没有图库：下面下载一份，或用「选择图库文件夹」导入'
          : '还没有图库：把图库 zip 放到程序旁边，或点「选择图库 ZIP / 图片」';
      }
    }
  }
  /* ===== 内置笔尖图库包（单独分发，不塞进安装包）=====
     资源包来自 assets/shape-lib.zip（精简 512）或另做的「原图」包：560 张 Procreate IPA 内置 Shape（5.3.8 基线 + 5.4.15 Procreate_Library）。
     桌面版启动时去程序目录找这个 zip（主进程读文件 → IPC 传字节），找不到就等用户手动选。
     内存策略见 loadShapeLibrary：只留原始字节，core 用到才解码。 */
  let bundledLoading = null;
  /* 桌面版用户主动点过「删除图库」：记住这个选择，别下次启动又背地里下 63MB */
  function shapeLibUserCleared() {
    try { return localStorage.getItem('shapeLibUserCleared') === '1'; } catch (e) { return false; }
  }
  function setShapeLibUserCleared(v) {
    try {
      if (v) localStorage.setItem('shapeLibUserCleared', '1');
      else localStorage.removeItem('shapeLibUserCleared');
    } catch (e) { /* 没有 localStorage：按「没删过」处理 */ }
  }
  async function shapeLibFromZipBytes(bytes, onProgress) {
    const map = new Map();
    let deadline = Date.now() + 10;
    let index = null;
    const entries = BC.zip.read(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const base = String(e.name || '').split(/[\\/]/).pop().toLowerCase();
      if (base === 'index.json') {
        const data = e.data();
        try { index = JSON.parse(BC.util.utf8Decode(data)); } catch (err) { index = null; }
      } else if (/\.(png|jpe?g)$/i.test(base)) {
        map.set(base, e.data());
      }
      if (Date.now() >= deadline) {
        if (onProgress) onProgress(i + 1, entries.length);
        await sleep(0);
        deadline = Date.now() + 10;
      }
    }
    if (index && Number.isFinite(index.count) && index.count > map.size) {
      throw new Error('图库资源数量不足：声明 ' + index.count + ' 张，实际 ' + map.size + ' 张');
    }
    if (onProgress) onProgress(entries.length, entries.length);
    return { map: map, index: index };
  }
  async function bundledShapeLibBytes(onProgress) {
    // 安卓 App：图库包在 APK assets 里，或已下载到 App 私有目录；WebView 读不了 file://，走原生分块
    const native = window.BrushNative;
    if (native && typeof native.shapeLibLength === 'function' && typeof native.shapeLibChunk === 'function') {
      const total = Number(native.shapeLibLength());
      if (total <= 0) {
        // 安装包不带图库，不能默默去拉 32MB：直接告知，让用户自己选下载或手动选图库
        throw new Error('这个安装包没带内置图库（可在下面下载，或手动选图库文件夹）');
      }
      let source = 'asset';
      try { if (typeof native.shapeLibSource === 'function') source = String(native.shapeLibSource()); } catch (e) { /* ignore */ }
      if (total > 0) {
        const bytes = new Uint8Array(total);
        const CHUNK = 1024 * 1024; // 1MB 一块：atob/拷贝的单块耗时压到十几毫秒，界面才跟得上
        for (let off = 0; off < total; off += CHUNK) {
          const b64 = native.shapeLibChunk(off, Math.min(CHUNK, total - off));
          if (!b64) throw new Error('内置图库分块读取失败（offset ' + off + '）');
          const bin = atob(b64);
          const expected = Math.min(CHUNK, total - off);
          if (bin.length !== expected) throw new Error('内置图库分块长度不完整（offset ' + off + '）');
          const n = bin.length;
          for (let i = 0; i < n; i++) bytes[off + i] = bin.charCodeAt(i);
          if (onProgress) onProgress(off + n);
          // 33MB 一口气读完会把主线程堵死（安卓导入图库卡顿的主因之一）：每块让出一帧
          await sleep(0);
        }
        return { bytes: bytes, name: source === 'file' ? 'App 内已下载的图库包' : '应用内置图库包', path: source === 'file' ? 'files/shape-lib.zip' : 'assets/app/shape-lib.zip' };
      }
    }
    const desk = window.BrushDesktop;
    if (desk && typeof desk.readShapeLib === 'function') {
      try {
        const r = await desk.readShapeLib();
        if (r && r.ok) return { bytes: new Uint8Array(r.bytes), name: r.name || '', path: r.path || '' };
      } catch (e) { /* 程序目录没有图库包：下面走联网下载 */ }
      // 用户点过「删除已下载的图库」：下次启动别再偷偷下 32MB，等他主动点下载/导入
      if (shapeLibUserCleared()) {
        throw new Error('图库已删除：要用时点「下载精简版（约 63MB）」重新安装，或手动选图库文件');
      }
    }
    if (typeof fetch === 'function') {
      const hint = deps.libraryUpdateHint && await deps.libraryUpdateHint();
      if (hint) { toast(hint, 9000); throw Object.assign(new Error(hint), { updateRequired: true }); }
      const name = SHAPE_LIB_PACKS.lite.zipName;
      const urls = shapeLibSourceUrls(name);
      if (onProgress) onProgress(0);
      const blob = await raceDownloadBlob(urls, onProgress);
      return { bytes: new Uint8Array(await blob.arrayBuffer()), name: name, path: '' };
    }
    throw new Error('当前环境读不到内置图库');
  }
  async function loadBundledShapeLib(opts) {
    if (bundledLoading) return bundledLoading;
    bundledLoading = (async function () {
      const progressButton = (opts && opts.progressButton) || $('#btnShapeLibDownload');
      let downloadTick = null, loaded = false;
      if (typeof beginShapeLibLoading === 'function') beginShapeLibLoading();
      try {
        if (opts && opts.onStart) opts.onStart();
        const got = await bundledShapeLibBytes(function (n) {
          if (!downloadTick && shapeLibDlBusy && progressButton) {
            // 原生下载已结束、正在读包：照样给个会动的数，别让人以为卡死
            progressButton.textContent = '正在读取图库 ' + (n / 1048576).toFixed(1) + 'MB…';
          }
          if (!downloadTick && !shapeLibDlBusy && progressButton) {
            shapeLibDlBusy = true;
            progressButton.disabled = true;
            /* 这里读的是「本地已下好的包」（可能是 216MB 原图档），不是网络下载：
               总量优先用已记录的真实字节数，未知就传 0 交给 paint 兜底。 */
            const knownBytes = Number(state.shapeLibBytes) > 0 ? Number(state.shapeLibBytes) : 0;
            downloadTick = shapeDlProgressStart(progressButton, knownBytes, '正在读取图库');
          }
          if (downloadTick) downloadTick.set(n);
        });
        if (downloadTick) {
          if (shapeDlTick === downloadTick) shapeDlProgressStop();
          progressButton.textContent = '正在导入图库…';
        }
        // 解包里 560 张图是安卓导入卡顿的大头：分片让出主线程，顺便把张数报在按钮上
        const parsed = await shapeLibFromZipBytes(got.bytes, function (done, all) {
          if (progressButton && all) progressButton.textContent = '正在导入图库 ' + done + '/' + all + '…';
        });
        const map = parsed.map;
        if (!map.size) throw new Error('内置图库为空');
        const idx = parsed.index || {};
        const variant = idx.variant === 'original' ? '原始分辨率' : (idx.maxEdge ? idx.maxEdge + 'px 精简' : '');
        const hadShapeLib = !!(state.shapeLib && state.shapeLib.size);
        const forceReparse = !!(opts && opts.forceReparse) || hadShapeLib;
        state.shapeLib = map;
        state.shapeLibBuiltIn = true;
        state.shapeLibLabel = [got.name || '图库包', variant].filter(Boolean).join(' · ');
        state.shapeLibBytes = got.bytes.length;
        state.shapeLibLegacyLite = map.size === 292 && got.bytes.length === 33146896;
        state.shapeLibPackKey = got.bytes.length > 120 * 1048576 ? 'full' : 'lite';
        updateShapeLibText();
        let reparsed = 0;
        if (forceReparse) {
          reparsed = await reparseWithShapeLib(true);
        } else {
          const fixed = await reparseWithShapeLib();
          reparsed = fixed;
        }
        const fixed = reparsed + (typeof backfillHsjShapesInFiles === 'function' ? backfillHsjShapesInFiles() : 0);
        pushLog('图库包已加载 ' + map.size + ' 张 / ' + Math.round(got.bytes.length / 1048576) + 'MB / ' + state.shapeLibLabel);
        if (fixed) toast('图库已生效：补回 ' + fixed + ' 处笔尖/纹理原图', 8000);
        if (got.bytes.length > 120 * 1048576) {
          toast('已加载原图库包（' + Math.round(got.bytes.length / 1048576) + 'MB）。内存紧张时（手机/低配）请改用「精简512」包', 12000);
        }
        // 安卓 App 已经内置精简图库：把「下载精简512」按钮收起来，避免用户再去联网拉 32MB（手机上会很慢）
        if (window.BrushNative) {
          const liteBtn = document.getElementById('btnShapeLibDownload');
          if (liteBtn) liteBtn.hidden = !state.shapeLibLegacyLite;
        }
        loaded = true;
        return { ok: true, count: map.size, fixed: fixed, label: state.shapeLibLabel };
      } catch (e) {
        state.shapeLibError = e && e.message ? e.message : String(e);
        state.shapeLibBuiltIn = false;
        updateShapeLibText();
        pushLog('图库包加载失败：' + state.shapeLibError);
        return { ok: false, error: state.shapeLibError, updateRequired: !!e.updateRequired };
      } finally {
        if (downloadTick) {
          if (shapeDlTick === downloadTick) shapeDlProgressStop();
          progressButton.disabled = false;
          progressButton.textContent = loaded ? '图库已加载' : '下载失败，点这里重试';
          shapeLibDlBusy = false;
          syncShapeLibDownloadButtons(); // 已安装：让「图库已安装」灰态盖住临时文案
        }
        bundledLoading = null;
        if (typeof endShapeLibLoading === 'function') endShapeLibLoading();
      }
    })();
    return bundledLoading;
  }
  window.__loadBundledShapeLib = loadBundledShapeLib;
  const shapeDecodeLog = [];
  window.__shapeDecodeLog = shapeDecodeLog;
  async function decodeImageToRgba(name, bytes) {
    // 先用自带解码器（快、不依赖 DOM）；解不了（例如 progressive JPEG）再交给浏览器 canvas
    const diag = { name: name, bytes: bytes ? bytes.length : 0 };
    try {
      if (/\.png$/i.test(name)) {
        const im = BC.png.decode(bytes);
        diag.path = 'png'; shapeDecodeLog.push(diag);
        return { w: im.width, h: im.height, rgba: im.rgba };
      }
      if (/\.jpe?g$/i.test(name) && BC.jpeg && BC.jpeg.isJpeg(bytes)) {
        const im = BC.jpeg.decode(bytes);
        diag.path = 'jpeg'; shapeDecodeLog.push(diag);
        return { w: im.width, h: im.height, rgba: im.rgba };
      }
    } catch (e) { diag.builtinError = String(e && e.message ? e.message : e); }
    try {
      if (typeof createImageBitmap === 'function') {
        const bmp = await createImageBitmap(new Blob([bytes]));
        try {
          // 实测坑：个别 progressive JPEG 在这里会返回 0x0（不抛错），当成成功就会把空图存进图库
          if (!bmp || !bmp.width || !bmp.height) throw new Error('createImageBitmap 返回 ' + (bmp ? bmp.width + 'x' + bmp.height : 'null'));
          const cv = document.createElement('canvas');
          cv.width = bmp.width; cv.height = bmp.height;
          const ctx = cv.getContext('2d');
          ctx.drawImage(bmp, 0, 0);
          const data = ctx.getImageData(0, 0, bmp.width, bmp.height);
          diag.path = 'canvas'; diag.w = bmp.width; diag.h = bmp.height;
          shapeDecodeLog.push(diag);
          return { w: bmp.width, h: bmp.height, rgba: new Uint8Array(data.data) };
        } finally { if (bmp && bmp.close) bmp.close(); }
      }
      diag.canvasError = 'no createImageBitmap';
    } catch (e) { diag.canvasError = String(e && e.message ? e.message : e); }
    // 再用 <img> + objectURL 兜底（比 createImageBitmap 更老更稳，progressive JPEG 全靠它）
    try {
      if (typeof Image === 'function' && typeof URL !== 'undefined' && URL.createObjectURL) {
        const url = URL.createObjectURL(new Blob([bytes]));
        try {
          const img = new Image();
          await new Promise(function (res, rej) { img.onload = res; img.onerror = function () { rej(new Error('img onerror')); }; img.src = url; });
          const w = img.naturalWidth, h = img.naturalHeight;
          if (!w || !h) throw new Error('img ' + w + 'x' + h);
          const cv = document.createElement('canvas');
          cv.width = w; cv.height = h;
          const ctx = cv.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const data = ctx.getImageData(0, 0, w, h);
          diag.path = 'img'; diag.w = w; diag.h = h;
          shapeDecodeLog.push(diag);
          return { w: w, h: h, rgba: new Uint8Array(data.data) };
        } finally { URL.revokeObjectURL(url); }
      }
      diag.imgError = diag.imgError || 'no Image';
    } catch (e) { diag.imgError = String(e && e.message ? e.message : e); }
    diag.path = 'failed'; shapeDecodeLog.push(diag);
    return null;
  }
  /* 只看 JPEG 头里的 SOF 标记判断类型（不整张解码，几微秒）：
     baseline 交给 core 的 jpeg.js；progressive 它解不了，得先用 canvas 解出来再存成 PNG。 */
  function jpegScanKind(bytes) {
    if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return 'none';
    const n = Math.min(bytes.length, 65536);
    for (let i = 0; i < n - 1; i++) {
      if (bytes[i] !== 0xFF) continue;
      const m = bytes[i + 1];
      if (m === 0xC0 || m === 0xC1) return 'baseline';
      if (m === 0xC2) return 'progressive';
    }
    return 'jpeg';
  }
  /* strictPack（R202-01）：由「下载入口」置 true，要求整包完整可读，任一条目读失败就整包作废，
     绝不能把已读出的半张图库当成新图库提交，更不能让调用方拿原坏 ZIP 覆盖缓存。
     手动选择文件夹/多张独立图片时保持原来的部分成功策略（坏一张只记日志，不牵连其余）。 */
  async function loadShapeLibrary(fileList, libLabel, forceReparse, strictPack) {
    const list = Array.prototype.slice.call(fileList || []);
    if (!list.length) {
      if (strictPack) throw new Error('图库包没有内容');
      return;
    }
    if (typeof beginShapeLibLoading === 'function') beginShapeLibLoading();
    try {
    toast('正在读取图库…', 8000);
    const map = new Map();
    let undecoded = 0;
    const undecodedNames = [];
    let converted = 0;
    let inputBytes = 0;
    /* 关键：不要整包解成 RGBA 常驻（560 张原图 = 2GB+ 会直接崩）。
       PNG 与 baseline JPEG 只存原始字节，core 用到时才同步解码；
       只有 progressive JPEG 必须在这解一次，解完烘成灰度 PNG 存起来（同样不常驻 RGBA）。 */
    let hsjScriptBytes = null;
    let hsjTexScriptBytes = null;
    /* R205-01/02：每个输入文件先写进独立的 out，整包读全了才并进总 map / hsjScriptBytes。
       一个坏 ZIP 不会留下半张图，也不会把随包的笔尖库脚本装上去。 */
    function newOut() { return { map: new Map(), script: null, texScript: null, count: 0 }; }
    async function addOne(name, bytes, out) {
      const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
      if (base === 'hsj-shapes.js' && bytes && bytes.length > 1024) { out.script = bytes; return; }
      if (base === 'hsj-textures.js' && bytes && bytes.length > 1024) { out.texScript = bytes; return; }
      if (!/\.(png|jpe?g)$/i.test(base)) return;
      let entry = bytes;
      if (/\.jpe?g$/i.test(base) && jpegScanKind(bytes) === 'progressive') {
        const dec = await decodeImageToRgba(base, bytes);
        if (dec) {
          const gray = new Uint8Array(dec.w * dec.h);
          for (let i = 0; i < gray.length; i++) {
            const o = i * 4;
            const l = Math.max(dec.rgba[o], dec.rgba[o + 1], dec.rgba[o + 2]);
            gray[i] = dec.rgba[o + 3] === 255 ? l : Math.round((l * dec.rgba[o + 3]) / 255);
          }
          entry = BC.png.encodeGray(dec.w, dec.h, gray, 6);
          converted++;
        } else {
          /* 解码失败是设备解码能力问题，不是包被损坏：仍按原策略记日志降级，
             不让一台解不开 progressive JPEG 的设备连整个图库都装不上。
             ZIP/条目数据损坏（CRC 等）由外层 catch 走 strictPack 的整包失败。 */
          undecoded++;
          undecodedNames.push(base);
        }
      }
      out.map.set(base, entry);
    }
    let packError = null;
    let zipFailed = false;
    const pending = [];
    for (let fileIndex = 0; fileIndex < list.length; fileIndex++) {
      const f = list[fileIndex];
      const isZip = /\.zip$/i.test(f.name);
      try {
        if (isZip) {
          const raw = await f.arrayBuffer();
          const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          const entries = BC.zip.read(bytes);
          const out = newOut();
          let deadline = Date.now() + 10;
          /* R205-01：目录条目（name 以 / 结尾）没有 data()，7-Zip/资源管理器打的包几乎都带；
             以前无条件 entries[i].data() 一抛 TypeError，整个 ZIP 后面所有资源都读不到，
             下载入口严格模式还会把这种完全合法的包判成坏包。
             R205-01/02：先按名字筛再解压，index.json 之类的非资源条目不牵连整包。 */
          for (let i = 0; i < entries.length; i++) {
            const e = entries[i];
            if (e.dir) continue;
            const base = String(e.name || '').split(/[\\/]/).pop().toLowerCase();
            if (base === 'index.json') {
              const data = e.data();
              try {
                const idxText = (BC.util && typeof BC.util.utf8Decode === 'function')
                  ? BC.util.utf8Decode(data) : new TextDecoder().decode(data);
                const idx = JSON.parse(idxText);
                if (idx && (strictPack || idx.format === 'brushconv-shape-lib') && Number.isFinite(idx.count) && idx.count > 0) {
                  out.count = Math.max(out.count, idx.count);
                }
              } catch (err) { /* 旧包/自定义包索引不可用：按实际读到的资源数装载 */ }
              continue;
            }
            if (base === 'hsj-shapes.js' || base === 'hsj-textures.js' || /\.(png|jpe?g)$/i.test(base)) await addOne(base, e.data(), out);
            if (Date.now() >= deadline) {
              setProgress(0.15 + 0.5 * ((i + 1) / entries.length), '正在读取图库 ' + out.map.size + ' 张…');
              await sleep(0);
              deadline = Date.now() + 10;
            }
          }
          /* R205-03：发布包自带 index.json 声明资源数。少一张都说明这不是完整发布版，
             手动导入发布包和严格下载模式都必须整包作废——否则「合法但只剩 2 张图」的坏包照样替换 292 张旧图库。 */
          if (out.count && out.map.size < out.count) {
            throw new Error('图库资源数量不足：声明 ' + out.count + ' 张，实际 ' + out.map.size + ' 张');
          }
          for (const [k, v] of out.map) map.set(k, v);
          if (out.script) hsjScriptBytes = out.script;
          if (out.texScript) hsjTexScriptBytes = out.texScript;
          inputBytes += bytes.byteLength;
          setProgress(null);
        } else {
          // 散图按选择顺序提交，限制在途字节，ZIP 单独处理。
          if (!pending.length) {
            let size = 0;
            for (let j = fileIndex; j < list.length && pending.length < 6; j++) {
              const next = list[j];
              size += next.size || 0;
              if (/\.zip$/i.test(next.name) || (j > fileIndex && size > 12 * 1024 * 1024)) break;
              pending.push(Promise.resolve().then(() => next.arrayBuffer()).then(data => ({ data }), error => ({ error })));
            }
          }
          const result = await pending.shift();
          if ('error' in result) throw result.error;
          const imageBytes = new Uint8Array(result.data);
          const out = newOut();
          await addOne(f.name, imageBytes, out);
          for (const [k, v] of out.map) map.set(k, v);
          if (out.script) hsjScriptBytes = out.script;
          if (out.texScript) hsjTexScriptBytes = out.texScript;
          inputBytes += imageBytes.byteLength;
        }
      } catch (e) {
        if (isZip) setProgress(null);
        pushLog('图库读取失败 ' + f.name + '：' + e.message);
        if (!packError) packError = e;
        /* R205-02：散图保持「坏一张不牵连其余」，ZIP 必须整包不作废才算成功。
           否则半张图会提交成新图库，还会被 takeFiles 当成成功去覆盖持久化缓存。 */
        if (isZip) zipFailed = true;
        if (strictPack) break;
      }
    }
    /* R202-01 + R205-02：必须在提交 state.shapeLib、安装随包脚本、写任何缓存之前判定整包成败。
       以前外层 catch 只写日志，读到 b.png 的 CRC 错误后照样把 a.png 当新图库返回成功。 */
    if (strictPack && packError) {
      throw new Error('图库压缩包不完整（' + ((packError && packError.message) || packError) + '），未替换已有图库');
    }
    if (zipFailed) {
      toast('图库 ZIP 不完整，已忽略这批文件；原有图库保持不变', 8000);
      return false;
    }
    if (strictPack && state.shapeLibLegacyLite && map.size < 560) {
      throw new Error('下载的图库不足 560 张，原有图库保持不变');
    }
    if (hsjScriptBytes || hsjTexScriptBytes) {
      if (hsjScriptBytes && typeof installHsjBytes === 'function') {
        try { await installHsjBytes(hsjScriptBytes); } catch (e) { pushLog('画世界笔尖库读取失败：' + e.message); }
      }
      if (hsjTexScriptBytes && typeof installHsjTexBytes === 'function') {
        try { await installHsjTexBytes(hsjTexScriptBytes); } catch (e) { pushLog('画世界纹理库读取失败：' + e.message); }
      }
      if (!map.size) return !!((hsjScriptBytes && BC && BC.hsjShapes) || (hsjTexScriptBytes && BC && BC.hsjTextures));
    }
    if (!map.size) { toast('图库里没有 PNG/JPG：请选择包含内置笔尖图的 ZIP 或文件夹', 8000); return false; }
    if (converted) pushLog('图库里有 ' + converted + ' 张 progressive JPEG 已用 canvas 解出并转存为灰度 PNG');
    if (undecoded) pushLog('图库有 ' + undecoded + ' 张解不开：' + undecodedNames.slice(0, 12).join(', '));
    forceReparse = !!forceReparse || !!state.shapeLib;
    state.shapeLib = map;
    state.shapeLibBytes = inputBytes;
    state.shapeLibLegacyLite = map.size === 292 && inputBytes === 33146896 && list.length === 1;
    state.shapeLibBuiltIn = false; // 用户自己选的图库优先于内置（通常是原始高分辨率图）
    state.shapeLibLabel = libLabel || '自选图库';
    setShapeLibUserCleared(false); // 又装上了：恢复启动自动加载
    updateShapeLibText();
    refreshShapeLibStoreUI(); // 桌面：手动导入后也要显示「图库已装载」和删除按钮
    const fixed = (await reparseWithShapeLib(forceReparse)) + (typeof backfillHsjShapesInFiles === 'function' ? backfillHsjShapesInFiles() : 0);
    toast('图库已加载 ' + map.size + ' 张' + (fixed ? '；补回 ' + fixed + ' 处笔尖/纹理原图'
      : '；未匹配到新的缺失原图'), 8000);
    return true;
    } finally {
      if (typeof endShapeLibLoading === 'function') endShapeLibLoading();
    }
  }

  async function loadShapeLibraryBytes(bytes, label, forceReparse) {
    // Reuse downloaded bytes directly instead of File -> arrayBuffer copies.
    // R202-01：下载入口走严格模式；半包/CRC 错误必须整包失败，旧图库与旧缓存保持不动
    const loaded = await loadShapeLibrary([{ name: 'shape-library.zip', arrayBuffer: async function () { return bytes; } }], label, forceReparse, true);
    if (!loaded) throw new Error('图库读取失败，未替换已有图库');
  }

  /* #282：图库是后加载的，用户不该为此重新导入一遍笔刷——
     把「当时留着原始字节的 Procreate 记录」原地重新解析一次，卡片立刻从合成圆头变成图库补回。 */
  let relibRunning = false;
  let relibAgain = false;
  let relibForce = false;
  async function reparseWithShapeLib(force) {
    if (!state.shapeLib) return 0;
    relibForce = relibForce || !!force;
    if (relibRunning) { relibAgain = true; return relibRunning; }
    relibRunning = (async function () {
      // 先让出一次，确保无目标时也不会在 Promise 赋值前清空运行标记。
      await sleep(0);
      let fixed = 0;
      try {
        do {
          relibAgain = false;
          const library = state.shapeLib;
          const refreshAll = relibForce;
          relibForce = false;
          const targets = state.files.filter(function (rec) {
            return (rec.bytes || rec.sourceFile) && rec.brushes && rec.brushes.some(function (b) {
              return libraryResourceCount(b, refreshAll) > 0;
            });
          });
          for (let i = 0; i < targets.length; i++) {
            const rec = targets[i];
            const before = rec.brushes.reduce(function (n, b) { return n + libraryResourceCount(b, false); }, 0);
            setProgress(0.05 + 0.9 * (i / targets.length), '用图库补回原图：' + rec.name);
            await sleep(0);
            if (state.files.indexOf(rec) < 0) continue;
            const staged = Object.assign({}, rec, { warnings: [], brushes: null, error: null });
            try {
              const reuseFolders = new Map();
              if (rec.tipLimit === parsedTipLimit()) {
                for (const b of rec.brushes) {
                  if (b._brushsetFolder && !libraryResourceCount(b, true)) reuseFolders.set(b._brushsetFolder, b);
                }
              }
              await parseRecord(staged, rec.parseName || rec.name, rec.bytes, { reuseFolders }, rec.sourceFile);
              // 旧图库的异步结果不得覆盖新图库；最后一次刷新必须执行。
              if (state.shapeLib !== library) { relibAgain = true; relibForce = true; break; }
              if (staged.error || !staged.brushes || !staged.brushes.length) {
                throw new Error(staged.error || '笔刷列表变化，已保留原结果');
              }
              let matchedBrushes = null;
              const sameExact = staged.brushes.length === rec.brushes.length &&
                staged.brushes.every(function (b, n) { return b.name === rec.brushes[n].name; });
              if (sameExact) {
                matchedBrushes = staged.brushes;
              } else if (rec.brushes.length < staged.brushes.length) {
                // 用户通过「新建分组（从原分组移出）」移走部分笔刷后，rec.brushes 是原包的有序子集。
                // 仅在每个剩余笔刷都能无歧义映射到原包对应项时回补；有任何损坏或无法匹配项仍拒绝替换。
                const used = new Set();
                const folderIndex = new Map();
                const nameBuckets = new Map();
                const recNameCounts = new Map();
                for (let n = 0; n < staged.brushes.length; n++) {
                  const sb = staged.brushes[n];
                  if (sb && sb._brushsetFolder) {
                    const fkey = sb._brushsetFolder;
                    if (!folderIndex.has(fkey)) folderIndex.set(fkey, n);
                    else folderIndex.set(fkey, -1); // 重复目录标记为不可单独唯一定位
                  }
                  const nm = sb ? sb.name : '';
                  if (!nameBuckets.has(nm)) nameBuckets.set(nm, []);
                  nameBuckets.get(nm).push(n);
                }
                for (let n = 0; n < rec.brushes.length; n++) {
                  const nm = rec.brushes[n] ? rec.brushes[n].name : '';
                  recNameCounts.set(nm, (recNameCounts.get(nm) || 0) + 1);
                }
                const picked = [];
                for (let n = 0; n < rec.brushes.length; n++) {
                  const cur = rec.brushes[n];
                  let idx = -1;
                  if (cur && cur._brushsetFolder && folderIndex.has(cur._brushsetFolder)) {
                    const cand = folderIndex.get(cur._brushsetFolder);
                    if (cand >= 0 && !used.has(cand) && staged.brushes[cand].name === cur.name) idx = cand;
                  }
                  if (idx < 0 && cur && Number.isInteger(cur._sourceBrushIndex) &&
                      cur._sourceBrushIndex >= 0 && cur._sourceBrushIndex < staged.brushes.length) {
                    const cand = cur._sourceBrushIndex;
                    if (!used.has(cand) && staged.brushes[cand].name === cur.name) idx = cand;
                  }
                  if (idx < 0 && cur) {
                    const bucket = nameBuckets.get(cur.name) || [];
                    const avail = bucket.filter(function (ci) { return !used.has(ci); });
                    if (avail.length === 1 && bucket.length === 1) {
                      idx = avail[0];
                    } else if (avail.length > 0 && recNameCounts.get(cur.name) === bucket.length) {
                      idx = avail[0];
                    }
                  }
                  if (idx < 0) throw new Error('笔刷列表变化，已保留原结果');
                  used.add(idx);
                  const nextBrush = staged.brushes[idx];
                  nextBrush._sourceBrushIndex = idx;
                  picked.push(nextBrush);
                }
                matchedBrushes = picked;
              } else {
                throw new Error('笔刷列表变化，已保留原结果');
              }
              if (state.files.indexOf(rec) < 0) continue;
              matchedBrushes.forEach(function (b, n) {
                b.enabled = rec.brushes[n].enabled;
                if (Number.isInteger(rec.brushes[n]._sourceBrushIndex) && !Number.isInteger(b._sourceBrushIndex)) {
                  b._sourceBrushIndex = rec.brushes[n]._sourceBrushIndex;
                }
              });
              staged.brushes = matchedBrushes;
              staged.warnings = Array.from(new Set((rec.warnings || []).filter(function (w) {
                return String(w).indexOf('内置笔尖原图') < 0;
              }).concat(staged.warnings || [])));
              ['sizeBytes','baseName','kind','kindLabel','warnings','brushes','origBrushes','parseName','bytes','sourceFile','error','tipLimit'].forEach(function (key) {
                if (Object.prototype.hasOwnProperty.call(staged, key)) rec[key] = staged[key];
              });
            } catch (e) {
              pushLog('图库重解析失败 ' + rec.name + '：' + (e && e.message ? e.message : e));
              continue;
            }
            const after = rec.brushes.reduce(function (n, b) { return n + libraryResourceCount(b, false); }, 0);
            fixed += Math.max(0, before - after);
            render();
          }
        } while (relibAgain && state.shapeLib);
      } finally {
        relibRunning = false;
        relibForce = false;
        setProgress(null);
      }
      updateShapeLibText();
      return fixed;
    })();
    return relibRunning;
  }
  /* #301：网页版一键下载图库包并自动导入。
     选项区的常驻按钮和缺图笔刷提示里的指引按钮共用这一个流程：
     流式显示下载进度 → 喂给 loadShapeLibrary → 自动 reparse 补回真笔尖。
     #303：精简版（约 63MB 单文件）与原图版（约 577MB 分 8 卷，自动合并）两档可选。 */
  /* 图库包跨会话记忆：安装包/网页每次重开都要重下 32MB 太浪费，下过一次就存 IndexedDB。
     只存精简档（32MB）；原图 216MB 不存，避免撑爆配额。 */
  const ShapeLibStore = (function () {
    const DB_NAME = 'brushconv-shapelib', STORE = 'packs';
    let dbp = null;
    function open() {
      if (dbp) return dbp;
      let settledFailed = false;
      const promise = new Promise(function (resolve, reject) {
        const fail = function (err) {
          settledFailed = true;
          if (dbp === promise) dbp = null;
          reject(err);
        };
        const idb = window.indexedDB || indexedDB;
        if (!idb) return fail(new Error('当前环境不支持 IndexedDB'));
        try {
          const req = idb === indexedDB ? indexedDB.open(DB_NAME, 1) : idb.open(DB_NAME, 1);
          req.onupgradeneeded = function () { try { req.result.createObjectStore(STORE); } catch (e) { /* ignore */ } };
          req.onsuccess = function () {
            const db = req.result;
            if (db) {
              db.onclose = function () { if (dbp === promise) dbp = null; };
              db.onversionchange = function () {
                if (dbp === promise) dbp = null;
                try { if (typeof db.close === 'function') db.close(); } catch (e) { /* ignore */ }
              };
            }
            resolve(db);
          };
          req.onerror = function () { fail(req.error || new Error('IndexedDB 打开失败')); };
        } catch (e) {
          fail(e);
        }
      });
      if (!settledFailed) dbp = promise;
      return promise;
    }
    async function get(key) {
      try {
        const db = await open();
        return await new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE, 'readonly');
          const r = tx.objectStore(STORE).get(key || 'lite');
          r.onsuccess = function () { resolve(r.result || null); };
          r.onerror = function () { reject(r.error); };
        });
      } catch (e) { return null; }
    }
    async function put(bytes, key) {
      if (!bytes || bytes.byteLength > 120 * 1048576) return false;
      try {
        const db = await open();
        await new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).put(bytes, key || 'lite');
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error); };
        });
        return true;
      } catch (e) { pushLog('图库缓存写入失败：' + ((e && e.message) || e)); return false; }
    }
    async function clear() {
      try {
        const db = await open();
        await new Promise(function (resolve, reject) {
          const tx = db.transaction(STORE, 'readwrite');
          tx.objectStore(STORE).delete('lite');
          tx.objectStore(STORE).delete('full');
          tx.objectStore(STORE).delete('hsj');    // 画世界内置笔尖库（14MB），删除图库时一并释放
          tx.objectStore(STORE).delete('hsjTex'); // 画世界内置纹理库（31MB），删除图库时一并释放
          tx.oncomplete = function () { resolve(); };
          tx.onerror = function () { reject(tx.error); };
        });
        return true;
      } catch (e) { return false; }
    }
    return { get: get, put: put, clear: clear };
  })();
  window.__shapeLibCache = ShapeLibStore;

  function shapeLibSourceUrls(name) {
    if (/^(https?:)?\/\//.test(name)) return [name];
    const enc = encodeURI(name);
    const list = [];
    for (let i = 0; i < SITE_MIRRORS.length; i++) list.push(SITE_MIRRORS[i] + SITE_RAW_BASE + enc);
    for (let i = 0; i < SITE_CDN.length; i++) list.push(SITE_CDN[i] + enc);
    if (!(window.BrushNative || window.BrushDesktop)) list.push(enc); // 同源：可吃离线缓存，兜底
    list.push(SITE_BASE + enc);
    return list;
  }
  /* 原生壳传参格式：同一卷的多个候选源用 ';' 连接（卷与卷之间仍是 '|'），
     安卓原生按 ';' 逐源测速/换源重试 */
  function shapeLibUrl(name) { return shapeLibSourceUrls(name).join(';'); }
  let shapeLibDlBusy = false;
  /* 图库到底存在哪、占多大（安卓原生）：用户问「下载后图库去哪了」，界面直接读原生字段展示 */
  function nativeShapeLibInfo() {
    try {
      const n = window.BrushNative;
      if (n && typeof n.shapeLibInfo === 'function') return JSON.parse(String(n.shapeLibInfo()));
    } catch (e) { /* 老版本壳没有这个接口 */ }
    return null;
  }
  function refreshShapeLibStoreUI() {
    const box = document.getElementById('shapeLibStore');
    /* 学原神：先校验再决定要不要重下，别动不动整包重下 */
    const verify = document.getElementById('btnShapeLibVerify');
    if (verify && !verify.__wired) {
      verify.__wired = true;
      verify.addEventListener('click', function () {
        const n = window.BrushNative;
        if (!n || typeof n.shapeLibVerify !== 'function') return;
        const old = verify.textContent;
        verify.textContent = '校验中…';
        try {
          const r = String(n.shapeLibVerify(0) || '');
          if (r === 'ok:asset') {
            verify.textContent = '图库正常（安装包自带）';
            setTimeout(function () { verify.textContent = old; }, 2600);
            return;
          }
          if (r.indexOf('ok:') === 0) {
            verify.textContent = '图库正常（' + (Number(r.slice(3)) / 1048576).toFixed(1) + 'MB）';
            setTimeout(function () { verify.textContent = old; }, 2600);
            return;
          }
          verify.textContent = r === 'missing' ? '图库不在了，开始重新下载…' : '图库异常，开始修复…';
          const dl = document.getElementById('btnShapeLibDownload');
          if (dl) { dl.click(); setTimeout(function () { verify.textContent = old; }, 1500); }
          else verify.textContent = old;
        } catch (e) {
          verify.textContent = old;
        }
      });
    }
    const clear = document.getElementById('btnShapeLibClear');
    if (!box) return;
    const info = nativeShapeLibInfo();
    if (!info) {
      // 桌面版没有原生信息接口：图库在程序目录（下载或手动放进去的），有就显示一行 + 删除按钮
      const desk = window.BrushDesktop;
      if (desk && state.shapeLib && state.shapeLib.size) {
        box.hidden = false;
        box.textContent = '图库已装载：' + state.shapeLib.size + ' 张' +
          (state.shapeLibBytes ? '（' + (state.shapeLibBytes / 1048576).toFixed(1) + 'MB）' : '') +
          '，存在程序目录，卸载软件时一起删除。';
        if (clear) clear.hidden = false;
      } else {
        box.hidden = true;
        if (clear) clear.hidden = true;
      }
      return;
    }
    const mb = function (b) { return (b / 1048576).toFixed(1) + 'MB'; };
    // 诊断：区分「文件不在了」和「文件在但读不了」——清后台后要不要重下就靠这行判断
    const diag = [];
    if (info.privateBytes > 0) diag.push('files/ ' + mb(info.privateBytes));
    else diag.push('files/ 不存在');
    if (info.bakBytes > 0) diag.push('.bak ' + mb(info.bakBytes));
    if (info.extBytes > 0) diag.push('Android/data ' + mb(info.extBytes));
    if (info.asset) diag.push('安装包内置');
    if (info.readError) diag.push('读取错误：' + info.readError);
    if (window.__shapeLibDiagOnly) return;
    window.__shapeLibDiagText = '诊断：' + diag.join('；');
    try { if (diag.length && window.__shapeLibDiagLogged !== diag.join('|')) { window.__shapeLibDiagLogged = diag.join('|'); pushLog('图库诊断：' + diag.join('；')); } } catch (e) { /* ignore */ }
    const parts = [];
    // 只给一句结论：有没有图库、多大、卸载会删；存储细节只写进日志（诊断行）
    let when = '';
    if (info.mtime) {
      try {
        const d = new Date(Number(info.mtime));
        when = '，' + (d.getMonth() + 1) + '月' + d.getDate() + '日下载';
      } catch (e) { /* ignore */ }
    }
    const readyBytes = info.activeBytes > 0 ? info.activeBytes : info.privateBytes;
    if (readyBytes > 0) {
      parts.push('图库已就绪（' + mb(readyBytes) + '）' + when + '，卸载 App 时会一起删除');
    } else if (info.source === 'asset') parts.push('图库已就绪（安装包自带）');
    if (!parts.length) { box.hidden = true; if (clear) clear.hidden = true; return; }
    box.hidden = false;

    box.textContent = parts.join('；') + '。';
    if (clear) clear.hidden = !(info.privateBytes > 0 || info.active === 'ext');
    const vbtn = document.getElementById('btnShapeLibVerify');
    if (vbtn) vbtn.hidden = !(info.privateBytes > 0 || info.extBytes > 0 || info.asset);
  }
  window.__refreshShapeLibStoreUI = refreshShapeLibStoreUI;
  /* 安卓：走原生下载（WebView 自己 fetch 32MB 实测卡在 0/32MB），下载完直接读 App 私有目录。
     resume=true 时不重新发起下载，只接管已有任务（导入笔刷 / Activity 重建后进度不丢）。 */
  async function nativeShapeLibDownload(urls, btn, totalMB, resume) {
    const native = window.BrushNative;
    const list = Array.isArray(urls) ? urls : [urls];
    btn.textContent = '下载中 0/' + totalMB + 'MB…';
    let lastT = Date.now(), lastGot = null, speed = 0, stagnantSec = 0;
    if (!resume) {
      const started = list.length > 1
        ? (typeof native.shapeLibDownloadMultiStart === 'function' && native.shapeLibDownloadMultiStart(list.join('|')))
        : native.shapeLibDownloadStart(list[0]);
      if (!started) throw new Error('已有下载在进行');
    }
    const started = Date.now();
    for (;;) {
      await new Promise(function (r) { setTimeout(r, 400); });
      const raw = String(native.shapeLibDownloadStatus() || 'idle|0|-1');
      const parts = raw.split('|');
      const st = parts[0], got = Number(parts[1]) || 0, total = Number(parts[2]) || 0;
      if (st === 'done') { btn.textContent = '下载完成，正在导入…'; return; }
      if (st.indexOf('error') === 0) throw new Error(st.slice(6) || '下载失败');
      const nowT = Date.now();
      if (lastGot === null) { lastGot = got; lastT = nowT; }
      if (nowT - lastT >= 1500) {
        speed = Math.max(0, got - lastGot) / ((nowT - lastT) / 1000);
        /* 【第181轮】接管旧任务时加停滞检测：覆盖安装后原生状态可能卡在 running 且
           got 不再增长，界面会永久停在「下载中 141.0/32MB」。连续 12 秒没新字节就
           中止接管（Abort 只清 .part，不动已下好的图库），交给上层恢复界面。 */
        if (got > lastGot) stagnantSec = 0; else stagnantSec += (nowT - lastT) / 1000;
        if (resume && stagnantSec >= 12) {
          try { if (typeof native.shapeLibDownloadAbort === 'function') native.shapeLibDownloadAbort(); } catch (e) { /* ignore */ }
          throw new Error('上次的下载已停滞，停止接管');
        }
        lastT = nowT; lastGot = got;
      }
      const mbps = (speed / 1048576).toFixed(2) + 'MB/s';
      /* totalMB 传 0（接管分支）时不能除 0，也不能让「141.0/32MB」这种矛盾数字出现：
         原生 total 不可信时先用已下字节兜底，至少分母不会小于分子。 */
      const displayTotal = total >= got && total > 0 ? total : (totalMB > 0 ? totalMB * 1048576 : Math.max(got, 1));
      btn.textContent = '下载中 ' + Math.round(got / 1048576) +
        (displayTotal >= got ? '/' + Math.round(displayTotal / 1048576) : '') + 'MB · ' + mbps + '…';
      if (Date.now() - started > 15 * 60 * 1000) throw new Error('下载超时');
    }
  }
  /* 把图库字节分块写进 App 私有目录（安卓：内部 files/，外部 Android/data/<包名>/files）。
     按块走 base64，避免一次性复制几百 MB；大包只落盘、不进 IndexedDB（内存翻倍会崩）。 */
  async function nativePersistLibBytes(bytes, quiet) {
    const n = window.BrushNative;
    if (!n || typeof n.shapeLibSaveBegin !== 'function') return false;
    if (!bytes || !bytes.length) return false;
    try {
      if (!n.shapeLibSaveBegin()) throw new Error('无法创建文件');
      const CHUNK = 3 * 1024 * 1024;
      for (let off = 0; off < bytes.length; off += CHUNK) {
        const part = bytes.subarray(off, Math.min(CHUNK, bytes.length - off) + off);
        let bin = '';
        for (let i = 0; i < part.length; i++) bin += String.fromCharCode(part[i]);
        if (!n.shapeLibSaveChunk(btoa(bin))) { n.shapeLibSaveAbort(); throw new Error('写入失败'); }
        await sleep(0); // 落盘也分片让出，别边下载边卡界面
      }
      const res = String(n.shapeLibSaveEnd() || '');
      if (res.indexOf('ok:') !== 0) throw new Error(res.slice(6) || '保存失败');
      pushLog('图库已写入 App 私有目录：' + res.slice(3) + 'B（升级安装不丢，卸载一起删）');
      refreshShapeLibStoreUI();
      return true;
    } catch (e) {
      pushLog('图库落盘失败：' + ((e && e.message) || e));
      if (!quiet) toast('图库已加载，但没能存进 App 目录（下次启动需重下）：' + ((e && e.message) || e), 7000);
      return false;
    }
  }

  /* 多源竞速下载：并发请求所有候选地址，先开一个观察窗口（2.5s）比较各源到手的字节，
     之后只留最快的源继续读，其余掐掉；领先源卡死（10s 读不出一个字节）、报错或
     提前结束时，把已收字节入库，用 Range 到其余源上重开一轮竞速，直到凑齐总长。
     返回完整 Blob。 */
  /* 多连接分段下载：同一条链路被限速时（实测单连接 ~78KB/s），并发 4 段能叠加吞吐。
     先各源并发探一个字节拿 Content-Range 总长并计速；不支持 Range（非 206）就返回 null，
     由调用方退回单连接竞速。任何一段失败会换下一个源重试；拿不全也返回 null。 */
  async function parallelRangeBlob(urls, onProgress, opts) {
    urls = (urls || []).filter(Boolean);
    if (!urls.length || typeof fetch !== 'function') return null;
    opts = opts || {};
    const CHUNK = opts.chunkBytes || 4 * 1048576;
    const MAXP = Math.max(1, Math.min(8, opts.parallel || 4));
    /* 第200轮（AUDIT-20261111-02/04）：每个请求都有期限，并接受调用方的取消信号。
       以前预检 Promise.all 等全部源、分片也没有期限——一个永不返回的源就能让整次下载挂住；
       signal 也只是被传进来、从没用到，取消后照样发请求、照样把结果交给调用方安装。
       probeTimeoutMs：预检单个源的连接+读取期限；stallMs：分片「多久没收到新字节」算卡死；
       bodyTimeoutMs：环境不支持流式读取时，整段读取的总期限。 */
    const PROBE_MS = opts.probeTimeoutMs > 0 ? opts.probeTimeoutMs : 8000;
    const STALL_MS = opts.stallMs > 0 ? opts.stallMs : 20000;
    const BODY_MS = opts.bodyTimeoutMs > 0 ? opts.bodyTimeoutMs : Math.max(STALL_MS, 180000);
    const PROBE_GRACE_MS = opts.probeGraceMs >= 0 ? opts.probeGraceMs : 1500;
    const signal = opts.signal || null;
    const inflight = new Set();
    let stopped = false;
    function abortError() { const e = new Error('下载已取消'); e.name = 'AbortError'; return e; }
    function aborted() { return !!(signal && signal.aborted); }
    function checkAbort() { if (aborted()) throw abortError(); }
    function stopAll() { stopped = true; inflight.forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } }); }
    function onOuterAbort() { stopAll(); }
    if (signal && signal.addEventListener) signal.addEventListener('abort', onOuterAbort);
    /* 单个 Range 请求：连接期限 connectMs；流式读取时每次 read 都重新计时（只判「卡住」，不误杀慢而健康的源），
       不支持流式时按 bodyMs 限总时长。超时/取消都会 abort 底层请求，且不依赖 fetch 自己响应 abort。 */
    async function timedRange(u, range, connectMs, bodyMs) {
      checkAbort();
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      if (ctl) inflight.add(ctl);
      let timer = null, kill = null;
      const killed = new Promise(function (_, reject) { kill = reject; });
      killed.catch(function () { /* 由 race 消费 */ });
      function arm(ms, msg) {
        clearTimeout(timer);
        timer = setTimeout(function () { if (ctl) ctl.abort(); kill(new Error(msg)); }, ms);
      }
      function onAbort() { if (ctl) ctl.abort(); kill(abortError()); }
      if (signal && signal.addEventListener) signal.addEventListener('abort', onAbort);
      try {
        arm(connectMs, '下载源连接超时');
        const res = await Promise.race([
          fetch(u, { headers: { Range: range }, cache: 'no-store', signal: ctl ? ctl.signal : (signal || undefined) }),
          killed
        ]);
        if (res.status !== 206) {
          try { if (res.body && res.body.cancel) Promise.resolve(res.body.cancel()).catch(function () {}); } catch (e) { /* ignore */ }
          if (ctl) ctl.abort();
          return { res: res, bytes: null };
        }
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        let bytes;
        if (reader) {
          const parts = [];
          let len = 0;
          for (;;) {
            arm(connectMs, '下载源读取卡住');
            const r = await Promise.race([reader.read(), killed]);
            if (r.done) break;
            parts.push(r.value); len += r.value.length;
          }
          bytes = new Uint8Array(len);
          let off = 0;
          for (const p of parts) { bytes.set(p, off); off += p.length; }
        } else {
          arm(bodyMs, '下载源读取超时');
          bytes = new Uint8Array(await Promise.race([res.arrayBuffer(), killed]));
        }
        return { res: res, bytes: bytes };
      } catch (e) {
        if (aborted()) throw abortError();
        throw e;
      } finally {
        clearTimeout(timer);
        if (signal && signal.removeEventListener) signal.removeEventListener('abort', onAbort);
        if (ctl) inflight.delete(ctl);
      }
    }
    function contentRange(res) {
      const cr = (res.headers && res.headers.get && res.headers.get('content-range')) || '';
      const m = /^\s*bytes\s+(\d+)-(\d+)\/(\d+|\*)\s*$/i.exec(cr);
      return m ? { start: Number(m[1]), end: Number(m[2]), total: m[3] === '*' ? 0 : Number(m[3]) } : null;
    }
    /* R202-02：文件「版本身份」。等长 + Range 全对也不代表同一份文件——主站已发新版、
       镜像还缓存着等长的旧版时，各取一半会拼出一个谁都没发布过的混合文件。
       ETag（优先）/ Last-Modified 用来认版本；两者都没有的源记为 ''（未知）。 */
    function versionId(res) {
      const h = res && res.headers;
      if (!h || typeof h.get !== 'function') return '';
      const etag = h.get('etag');
      if (etag) return 'etag:' + String(etag).trim();
      const lm = h.get('last-modified');
      return lm ? 'lm:' + String(lm).trim() : '';
    }
    try {
      checkAbort();
      const score = new Map();
      let total = 0;
      const authUrl = urls.find(function (u) { return typeof u === 'string' && u.indexOf(SITE_BASE) === 0; });
      let readyNow = null;
      const ready = new Promise(function (r) { readyNow = r; });
      const probes = urls.map(async function (u) {
        const t0 = Date.now();
        try {
          const got = await timedRange(u, 'bytes=0-0', PROBE_MS, PROBE_MS);
          if (!got.bytes) return;
          const cr = contentRange(got.res);
          // 探测必须真的是第 0 字节；起点不对的源（错误缓存/代理乱回 Range）直接不参选
          if (!cr || cr.start !== 0 || cr.end !== 0 || got.bytes.length !== 1) return;
          score.set(u, { bytes: 1, ms: Math.max(1, Date.now() - t0), total: cr.total, ver: versionId(got.res) });
          // 发布源到了（或根本没有发布源时任一源到了），再给其余源一个短宽限就开始，不等慢源
          if (cr.total > 0 && (!authUrl || u === authUrl)) readyNow();
        } catch (e) { if (e && e.name === 'AbortError') throw e; /* 该源不支持/不可达/超时 */ }
      });
      const allProbes = Promise.all(probes);
      await Promise.race([
        allProbes,
        ready.then(function () { return new Promise(function (r) { setTimeout(r, PROBE_GRACE_MS); }); })
      ]);
      allProbes.catch(function () { /* 迟到的预检结果不再采用 */ });
      checkAbort();
      // 预检阶段结束：还没回来的探测一律掐掉，别和分片抢连接
      inflight.forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } });
      /* 选权威长度：原来直接取所有源里最大的 Content-Range，等于默认「旧缓存更大就是新版」。
         一旦新版比旧缓存小，就会静默把 CDN 旧文件当新版下载回来（没有任何报错）。
         按 SITE_BASE 前缀认出发布源，优先采信它的长度（不依赖候选顺序）；
         发布源不可达或调用方只给了自定义 URL 时，退回「票多者胜、平局取大」。 */
      const authoritative = authUrl && score.get(authUrl);
      if (authoritative && authoritative.total > 0) {
        total = authoritative.total;
      } else {
        const votes = new Map();
        for (const u of urls) {
          const s = score.get(u);
          if (s && s.bytes > 0 && s.total > 0) votes.set(s.total, (votes.get(s.total) || 0) + 1);
        }
        let best = 0, bestVotes = -1;
        for (const [len, cnt] of votes) {
          if (cnt > bestVotes || (cnt === bestVotes && len > best)) { best = len; bestVotes = cnt; }
        }
        total = best;
      }
      /* 只认同长度的源：镜像/CDN 可能缓存着旧版本（实测 gh-proxy 对同一路径返回 10,638,011B、
         Pages 与 ghfast 是 14,171,205B）。不同长度的源混进并发分块会拼出坏文件，直接剔除。 */
      /* R202-02：再按版本身份筛一遍。发布源优先当基准；没有发布源时取第一个带身份的源。
         基准存在时，身份不同或根本不报身份的源都不参与——「无法核实是同一版本」就不混拼，
         宁可少几个连接或退回单连接兜底，也不能把两版拼成一个文件。
         所有源都不报 ETag/Last-Modified 时保持原有行为（无法区分，仍按长度与 Range 校验）。 */
      let baseVer = authoritative && authoritative.ver ? authoritative.ver : '';
      if (!baseVer) {
        for (const u of urls) {
          const s = score.get(u);
          if (s && s.bytes > 0 && s.total === total && s.ver) { baseVer = s.ver; break; }
        }
      }
      const live = urls.filter(function (u) {
          const s = score.get(u);
          if (!s || !(s.bytes > 0) || s.total !== total) return false;
          return !baseVer || s.ver === baseVer;
      });
      if (baseVer) {
        const mixedVer = urls.filter(function (u) {
          const s = score.get(u);
          return s && s.bytes > 0 && s.total === total && s.ver !== baseVer;
        });
        if (mixedVer.length) pushLog('下载源版本不一致，已忽略：' + mixedVer.map(function (u) {
          return u + ' (' + (score.get(u).ver || '无版本标识') + ')';
        }).join('、'));
      }
      if (!total || !live.length) {
        const mixed = urls.filter(function (u) { return score.has(u) && score.get(u).total !== total; });
        if (mixed.length) pushLog('下载源长度不一致，已忽略：' + mixed.map(function (u) { return u + ' (' + score.get(u).total + 'B)'; }).join('、'));
        return null;
      }
      const n = Math.ceil(total / CHUNK);
      const parts = new Array(n);
      let got = 0, next = 0;
      function orderBy() {
        return live.slice().sort(function (a, b) {
            const sa = score.get(a), sb = score.get(b);
            return (sb.bytes / sb.ms) - (sa.bytes / sa.ms);
        });
      }
      async function oneChunk(i) {
        const start = i * CHUNK, end = Math.min(total, start + CHUNK) - 1, want = end - start + 1;
        let lastErr = null;
        for (const u of orderBy()) {
          if (stopped) break;
          checkAbort();
          const t0 = Date.now();
          try {
            const r = await timedRange(u, 'bytes=' + start + '-' + end, STALL_MS, BODY_MS);
            if (!r.bytes) throw new Error('range unsupported: ' + r.res.status);
            /* 第200轮（AUDIT-20261111-03）：长度对不等于内容对。CDN 错误缓存/代理乱处理 Range 时，
               会对 bytes=4-7 回 206 + 「bytes 0-3/8」+ 4 字节，以前照收，拼出 abcdabcd。
               起点/终点/总长三项必须与请求一致，否则拒收换源。 */
            const cr = contentRange(r.res);
            if (!cr || cr.start !== start || cr.end !== end || (cr.total && cr.total !== total)) {
              throw new Error('Content-Range 不符：请求 ' + start + '-' + end + '/' + total + '，返回 ' +
                ((r.res.headers && r.res.headers.get && r.res.headers.get('content-range')) || '无'));
            }
            /* R202-02：分片响应自己也要复核版本。文件可能在下载途中被更新，
               预检一致不代表此刻这一段还是同一版。 */
            const rver = versionId(r.res);
            if (baseVer && rver && rver !== baseVer) {
              throw new Error('下载源分片版本不一致：期望 ' + baseVer + '，返回 ' + rver);
            }
            const buf = r.bytes;
            if (buf.length !== want) throw new Error('short chunk ' + buf.length + '/' + want);
            const s = score.get(u) || { bytes: 0, ms: 1 };
            s.bytes += buf.length; s.ms += Math.max(1, Date.now() - t0);
            score.set(u, s);
            parts[i] = buf; got += buf.length;
            onProgress && onProgress(got);
            return;
          } catch (e) {
            if (e && e.name === 'AbortError') throw e;
            lastErr = e;
            // 出错/卡死的源降权：后面的分片先找别的源，不再每段都在它身上等满期限
            const s = score.get(u);
            if (s) s.ms += STALL_MS;
          }
        }
        throw lastErr || new Error('chunk ' + i + ' failed');
      }
      const workers = Math.min(MAXP, n);
      try {
        await Promise.all(Array.from({ length: workers }, async function () {
          for (;;) {
            if (stopped) return;
            const i = next++;
            if (i >= n) return;
            await oneChunk(i);
          }
        }));
      } catch (e) {
        stopAll(); // 一段彻底失败：其余并行分片立即停，不在后台继续耗流量
        if (aborted() || (e && e.name === 'AbortError')) throw abortError();
        return null;
      }
      checkAbort();
      if (got !== total) return null;
      return new Blob(parts);
    } finally {
      if (signal && signal.removeEventListener) signal.removeEventListener('abort', onOuterAbort);
      inflight.forEach(function (c) { try { c.abort(); } catch (e) { /* ignore */ } });
    }
  }

  async function raceDownloadBlob(urls, onProgress) {
    urls = (urls || []).filter(Boolean);
    if (!urls.length) throw new Error('没有可用的下载地址');
    let remaining = urls.slice();
    let chunks = [];      // 已确认字节（观察期 + 各轮领先源读到的数据）
    let chunksGot = 0;    // chunks 里的字节数（换源续传的起点）
    let expectTotal = 0;  // 按响应 Content-Length/Content-Range 算出的文件总长（0 = 未知）
    const EVAL_MS = 2500, EVAL_GRACE_MS = 3000, STALL_MS = 10000;
    /* R202-02：单连接竞速同样会「领先源读一半 → 带 Range 换源续传」，等长异版本也能拼成混合文件。
       并行分段被版本筛掉后会退回这里，所以兜底路径也要认版本：以**实际贡献了前一段字节的
       领先源**为基准（而不是最先返回响应头的源），续传轮只接同一版本的源。 */
    let raceVer = '';
    function versionId(res) {
      const h = res && res.headers;
      if (!h || typeof h.get !== 'function') return '';
      const etag = h.get('etag');
      if (etag) return 'etag:' + String(etag).trim();
      const lm = h.get('last-modified');
      return lm ? 'lm:' + String(lm).trim() : '';
    }

    function resLen(res) {
      const h = res.headers;
      if (!h || !h.get) return 0;
      if (res.status === 206) {
        const cr = h.get('content-range');
        if (cr) { const t = Number(String(cr).split('/')[1]); if (t > 0) return t; }
        return chunksGot + (Number(h.get('content-length')) || 0); // 206 无 content-range：CL 是剩余量
      }
      return Number(h.get('content-length')) || 0;
    }

    async function round() {
      const headers = chunksGot > 0 ? { Range: 'bytes=' + chunksGot + '-' } : {};
      const st = [], pending = [], requests = [];
      let accepting = true, t0 = 0, announceReady;
      const firstReady = new Promise(function (resolve) { announceReady = resolve; });
      // 观察窗口：所有源并发各读一段，比较字节量，选最快的；
      // 读过程不设每读定时器（不误杀健康的慢源）。窗口到点后对还在途的 read
      // 限时宽限（并行等）：宽限内落地的源连接干净、交给主循环接着读；
      // 仍不返回的源判挂死（skip）：连接掐掉、本轮不再参选——它 reader 上还有
      // 在途 read，此时接管会错位丢数据，只能等下一轮带 Range 换源重试。
      // 观察窗口里也要报进度：否则用户看到的是「一直不动，等一整卷下完才跳」。
      // 取各源已收字节的最大值（就是当前领先者），250ms 节流，避免刷 DOM。
      let lastReport = 0;
      function reportEval() {
        const now = Date.now();
        if (now - lastReport < 250) return;
        lastReport = now;
        let max = 0;
        for (let i = 0; i < st.length; i++) if (st[i].got > max) max = st[i].got;
        onProgress && onProgress(chunksGot + max);
      }
      // 每源在途 read 的 promise（宽限判定用）
      function step(s, i) {
        if (s.done || s.err || s.skip) return Promise.resolve();
        const p = s.reader.read().then(function (r) {
          pending[i] = null;
          if (s.skip) return; // 判挂死后才迟到的数据：放弃（连接已掐）
          if (r.done) { s.done = true; return; }
          s.chunks.push(r.value);
          s.got += r.value.length;
          reportEval();
          if (Date.now() - t0 < EVAL_MS) return step(s, i); // 窗口内继续读
        }, function (e) {
          pending[i] = null;
          if (!s.skip) s.err = e || true;
        });
        pending[i] = p;
        return p;
      }
      // Each response starts streaming as soon as its headers arrive. Waiting
      // for Promise.all(fetches) here let one stalled mirror freeze every source.
      const opened = Promise.all(remaining.map(async function (u) {
        const controller = typeof AbortController === 'function' ? new AbortController() : null;
        const request = { url: u, reader: null, cancel: null };
        requests.push(request);
        let timer;
        try {
          const res = await new Promise(function (resolve, reject) {
            request.cancel = function () {
              if (controller) controller.abort();
              reject(new Error('下载源连接超时'));
            };
            timer = setTimeout(request.cancel, 10000);
            fetch(u, { cache: 'default', headers: headers, signal: controller ? controller.signal : undefined })
              .then(resolve, reject);
          });
          clearTimeout(timer);
          const ver = versionId(res);
          const versionMismatch = chunksGot > 0 && raceVer && ver !== raceVer;
          const contentType = res.headers && res.headers.get ? String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() : '';
          const errorPage = /^(text\/html|application\/(xhtml\+xml|json|problem\+json))$/.test(contentType);
          if (!accepting || !res.ok || errorPage || (chunksGot > 0 && res.status !== 206) || versionMismatch) {
            if (controller) controller.abort();
            if (res.body && res.body.cancel) Promise.resolve(res.body.cancel()).catch(function () {});
            return;
          }
          const reader = res.body && res.body.getReader ? res.body.getReader() : null;
          request.reader = reader;
          const s = { reader: reader, response: res, url: u, got: 0, chunks: [], done: false, err: null, skip: false };
          const i = st.push(s) - 1;
          const len = resLen(res);
          if (!expectTotal && len > 0) expectTotal = len;
          if (!t0) t0 = Date.now();
          announceReady();
          if (reader) await step(s, i);
        } catch (e) { /* 本轮其余源继续，全部失败时统一报错 */ }
        finally { clearTimeout(timer); }
      }));
      await Promise.race([firstReady, opened]);
      if (!st.length) throw new Error('所有下载源都不可用');
      // Legacy browsers without streaming bodies still reuse the open response.
      if (!st[0].reader) {
        accepting = false;
        for (const req of requests) if (req.url !== st[0].url && req.cancel) req.cancel();
        const bytes = new Uint8Array(await st[0].response.arrayBuffer());
        onProgress && onProgress(chunksGot + bytes.length);
        return new Blob(chunks.concat([bytes]));
      }
      await Promise.race([
        opened,
        new Promise(function (res) { setTimeout(res, EVAL_MS); }) // 窗口到点
      ]);
      accepting = false;
      for (const req of requests) if (!req.reader && req.cancel) req.cancel();
      // 窗口结束：对仍在途的 read 并行限时宽限（settled 标记保证先落地的源
      // 不会被 3 秒后仍然到点的超时回调误杀——race 的输家回调照样会执行）
      await Promise.all(st.map(function (s, i) {
        if (s.done || s.err || s.skip || !pending[i]) return null;
        let settled = false;
        return Promise.race([
          pending[i].then(function () { settled = true; }),
          new Promise(function (res) { setTimeout(res, EVAL_GRACE_MS); }).then(function () {
            if (settled || s.done || s.err || s.skip) return;
            s.skip = true; // 宽限期内没落地：read 挂死
            try { s.reader.cancel(); } catch (e) { /* ignore */ }
          })
        ]);
      }));
      let best = -1;
      for (let i = 0; i < st.length; i++) {
        if (st[i].skip) continue; // 挂死源：reader 上还有在途 read，接管会错位丢数据
        if (st[i].err && st[i].got === 0) continue; // 一字节没到手就报错的源不值得留
        if (best < 0 || st[i].got > st[best].got) best = i;
      }
      if (best < 0) throw new Error('所有下载源都不可用');
      const leader = st[best];
      /* R205-04：expectTotal 以前是「最先返回响应头的源」报的长度。镜像/CDN 报的
         Content-Length 可能和真正贡献字节的 leader 不是同一份文件：leader 中途结束时，
         chunksGot >= 那个偏小的总长会提前判完成，把截断包当好包交给调用方。
         以 leader 自己的响应长度为准（206 取 Content-Range 的总长）。 */
      const leaderLen = resLen(leader.response);
      if (leaderLen > 0) expectTotal = leaderLen;
      if (!raceVer) raceVer = versionId(leader.response);
      const others = remaining.filter(function (u) { return u !== leader.url; });
      for (const req of requests) {
        if (req.url === leader.url) continue;
        if (req.reader) Promise.resolve(req.reader.cancel()).catch(function () {});
        if (req.cancel) req.cancel();
      }
      chunks = chunks.concat(leader.chunks);
      chunksGot += leader.got;
      onProgress && onProgress(chunksGot);
      function settle(failErr, knownDone) {
        if (expectTotal && chunksGot >= expectTotal) return new Blob(chunks);
        if (!expectTotal && knownDone) return new Blob(chunks); // 服务器没报总长：正常读到结尾按完成处理
        if (others.length) { remaining = others; return round(); }
        if (failErr) throw (failErr instanceof Error ? failErr : new Error(String(failErr)));
        throw new Error('下载不完整：' + chunksGot + (expectTotal ? '/' + expectTotal : '') + '，所有源都已用尽');
      }
      if (leader.done || leader.err) return settle(leader.err || undefined, leader.done);
      // 主循环：读领先源；卡死/出错就带着已收字节换源续传
      const reader = leader.reader;
      for (;;) {
        const readP = reader.read();
        const r = await Promise.race([
          readP.catch(function (e) { return { __err: e || true }; }),
          new Promise(function (res) { setTimeout(function () { res(null); }, STALL_MS); })
        ]);
        if (r === null) { // 卡死：掐掉，换源续传
          try { reader.cancel(); } catch (e) { /* ignore */ }
          if (!others.length) throw new Error('下载中断：所有源都无响应');
          remaining = others;
          return round();
        }
        if (r.__err) {
          try { reader.cancel(); } catch (e) { /* ignore */ }
          return settle(r.__err);
        }
        if (r.done) return settle(undefined, true);
        chunks.push(r.value);
        chunksGot += r.value.length;
        onProgress && onProgress(chunksGot);
      }
    }
    return round();
  }

  /* 下载进度显示：UI 自己每 200ms 重绘（转圈 + 百分比 + 速度），不依赖下载内核多久回调一次。
     多卷包以前看着就是「一整卷下完才跳一格」——内核只报整卷边界时，界面照样在动。 */
  let shapeDlTick = null;
  function shapeDlProgressStart(btn, totalBytes, label) {
    shapeDlProgressStop();
    /* label：这段既用于「下载」，也用于「读取本地已下好的包」，文案要分开，
       否则读 216MB 文件时用户看到的是「下载中」，以为还在下。
       total 允许传 0/未知：paint 里用 max(total, got) 兜底，绝不出现分母小于分子。 */
    const st = { got: 0, total: Number(totalBytes) > 0 ? Number(totalBytes) : 0,
      label: label || '下载中', t0: Date.now(), frame: 0, timer: null };
    const spin = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
    function paint() {
      if (!btn || btn.isConnected === false) { shapeDlProgressStop(); return; }
      const secs = Math.max(1, (Date.now() - st.t0) / 1000);
      const mb = st.got / 1048576;
      const rate = mb / secs;
      /* 分母兜底：total 可能是精简档的 32MB，而实际读/下的是 216MB 原图包。
         以前直接除，结果「206.0/32MB」—— 百分比早就 100%，数字却自相矛盾。 */
      /* total 未知（0，例如读本地包时还没拿到长度）也要有分母：用已读字节兜底，
         否则百分比整段消失，只剩「206.0MB」，看不出进度。 */
      const totalMB = Math.max(Math.ceil((st.total || 0) / 1048576), Math.ceil(mb), 0);
      const pct = totalMB > 0 ? Math.min(100, Math.floor(mb * 100 / totalMB)) : 0;
      const size = totalMB > 0 ? mb.toFixed(1) + '/' + totalMB + 'MB' : mb.toFixed(1) + 'MB';
      btn.textContent = spin[st.frame++ % spin.length] + ' ' + st.label + ' ' + (totalMB > 0 ? pct + '% · ' : '') + size + ' · ' + rate.toFixed(rate >= 10 ? 0 : 1) + 'MB/s…';
    }
    st.set = function (n) { n = Number(n) || 0; if (n > st.got) st.got = n; };
    st.paint = paint;
    shapeDlTick = st;
    paint();
    st.timer = setInterval(paint, 200);
    return st;
  }
  function shapeDlProgressStop() {
    const st = shapeDlTick;
    shapeDlTick = null;
    if (st && st.timer !== null && st.timer !== undefined) clearInterval(st.timer); // 定时器 id 可能是 0
    return st;
  }
  async function downloadShapeLibPack(btn, pack) {
    pack = pack || SHAPE_LIB_PACKS.lite;
    if (shapeLibDlBusy) return;
    if (state.shapeLib && !state.shapeLibLegacyLite && state.shapeLibPackKey === 'full' && pack.key === 'lite') { toast('已加载原图高清图库包，无需再下载精简版', 4000); return; }
    if (state.shapeLib && state.shapeLibPackKey === pack.key && !state.shapeLibLegacyLite) { toast('这个图库包已经加载过了，无需重复下载', 4000); return; }
    if (isBusy()) { toast('正在转换，稍后再下载图库包', 5000); return; }
    shapeLibDlBusy = true;
    if (typeof beginShapeLibLoading === 'function') beginShapeLibLoading();
    const label = btn.textContent;
    try {
      btn.disabled = true;
      const hint = deps.libraryUpdateHint && await deps.libraryUpdateHint();
      if (hint) { toast(hint, 9000); btn.textContent = label; btn.disabled = false; return; }
      const totalBytes = pack.totalMB * 1048576;
      // 安卓 App：原生下载（接口存在时优先），完成后再从私有目录读字节导入
      // 升级旧图库时先校验完整新包，避免原生下载提前覆盖本地旧文件。
      if (!state.shapeLibLegacyLite && window.BrushNative && typeof window.BrushNative.shapeLibDownloadStart === 'function') {
        // 单卷、多卷都交给原生：写盘 + Range 续传，关掉进程再点接着下（原神同款行为）
        // 原生失败（例如 CDN 乱发 gzip 触发的 ID1ID2）不要就此停住：清掉 .part，退回下面网页内下载重试
        try {
          await nativeShapeLibDownload(pack.parts.map(shapeLibUrl), btn, pack.totalMB);
          btn.textContent = '正在导入图库…';
          const got = await bundledShapeLibBytes();
          // AUDIT-20261111-01：先读通再写 IndexedDB（原生侧落盘前已做 ZIP 结构校验）
          const upgrade = !!(state.shapeLib && state.shapeLibPackKey !== pack.key);
          await loadShapeLibraryBytes(got.bytes, pack.label, upgrade);
          state.shapeLibPackKey = pack.key;
          // 安卓也存一份到 IndexedDB：它也是 App 数据（卸载会删），但能当私有目录的安全网——
          // 万一某次更新后 files/ 里的图库读不到，启动时能立即从缓存恢复，不用重下 32MB。
          try {
            if (got.bytes.length <= 120 * 1048576) {
              const cachedNative = await ShapeLibStore.put(got.bytes, pack.key);
              pushLog(cachedNative ? '图库同时存进 App 数据（' + got.bytes.length + 'B），更新后可直接恢复' : '图库缓存失败（不影响使用）');
            }
          } catch (e) { /* 缓存失败不影响本次使用 */ }
          btn.textContent = pack.doneText;
          toast('图库包已下载到 App 内（下次启动自动加载，卸载会一起删）', 5000);
          pushLog('图库包已通过原生下载保存：' + got.bytes.length + 'B');
          refreshShapeLibStoreUI();
          render();
          return;
        } catch (nativeErr) {
          const nativeMsg = (nativeErr && nativeErr.message) || String(nativeErr);
          pushLog('原生下载失败，改用网页内下载重试：' + nativeMsg);
          toast('正在换个方式重新下载…', 5000);
          try { if (typeof window.BrushNative.shapeLibDownloadAbort === 'function') window.BrushNative.shapeLibDownloadAbort(); } catch (e) { /* ignore */ }
          btn.disabled = false;
          if (btn.dataset && btn.dataset.label) btn.textContent = btn.dataset.label;
        }
      }
      let blob;
      shapeDlProgressStart(btn, totalBytes); // 网页内下载：进度由本地定时器驱动，始终在动
      if (pack.parts.length === 1) {
        // 先试多连接分段（镜像限速时能叠加吞吐），拿不到再退回单连接多源竞速
        const singleUrls = shapeLibSourceUrls(pack.parts[0]);
        blob = await parallelRangeBlob(singleUrls, function (n) {
          if (shapeDlTick) shapeDlTick.set(n);
        });
        if (!blob) blob = await raceDownloadBlob(singleUrls, function (n) {
          if (shapeDlTick) shapeDlTick.set(n);
        });
      } else {
        // 多卷包：逐卷竞速下载，跨卷累计进度，最后在浏览器里合并成一个 zip
        const chunks = [];
        let got = 0;
        for (const part of pack.parts) {
          const partUrls = shapeLibSourceUrls(part);
          let partBlob = await parallelRangeBlob(partUrls, function (n) {
            if (shapeDlTick) shapeDlTick.set(got + n);
          });
          if (!partBlob) partBlob = await raceDownloadBlob(partUrls, function (n) {
            if (shapeDlTick) shapeDlTick.set(got + n); // 跨卷累加：每卷都从上一卷的字节数接着走
          });
          chunks.push(new Uint8Array(await partBlob.arrayBuffer()));
          got += partBlob.size;
        }
        blob = new Blob(chunks);
      }
      shapeDlProgressStop();
      btn.textContent = '正在导入图库…';
      const packBytes = new Uint8Array(await blob.arrayBuffer());
      /* AUDIT-20261111-01：先在内存里把图库完整读一遍（ZIP + 资源），通过了才写任何持久化存储。
         以前是先写 App 私有目录 / IndexedDB / 桌面程序目录，再解析——坏包一来三处旧图库全被覆盖，
         页面报失败也回不去，下次启动还会读到坏缓存。loadShapeLibraryBytes 失败会抛错，落到下面 catch。
         精简→原图升级时已有笔刷不缺 tip，需要强制重建才能换上高清笔尖。 */
      const isUpgrade = !!(state.shapeLib && state.shapeLibPackKey !== pack.key);
      await loadShapeLibraryBytes(packBytes, pack.label, isUpgrade);
      state.shapeLibPackKey = pack.key;
      // 原神式落盘：写进 App 私有目录（外部优先），下次启动直接加载，升级安装不丢，卸载才删
      const savedNative = await nativePersistLibBytes(packBytes, true);
      if (packBytes.length <= 120 * 1048576) {
        // 小包再存一份 App 数据缓存（216MB 原图不存：内存和磁盘都翻倍，还容易 OOM）
        const cached = await ShapeLibStore.put(packBytes, pack.key);
        if (cached) pushLog('图库包已存入 App 数据（' + pack.key + '，' + Math.round(packBytes.length / 1048576) + 'MB）');
      }
      if (savedNative) window.__shapeLibCacheText = '已存进 App 私有目录（' + Math.round(packBytes.length / 1048576) + 'MB，升级不丢，卸载一起删）';
      else if (packBytes.length <= 120 * 1048576) window.__shapeLibCacheText = '已缓存 ' + Math.round(packBytes.length / 1048576) + 'MB（升级不丢，卸载一起删）';
      // 桌面版：顺手把包存到程序目录，下次启动自动加载（不用再下）
      if (window.BrushDesktop && typeof window.BrushDesktop.saveShapeLib === 'function') {
        try {
          const saved = await window.BrushDesktop.saveShapeLib(packBytes, pack.key === 'full' ? 'Procreate内置笔尖图库_原图.zip' : 'Procreate内置笔尖图库_精简512.zip');
          if (saved && saved.ok) {
            pushLog('图库包已存到程序目录：' + saved.path);
            toast('图库包已下载并保存到程序目录，下次启动自动加载：' + (saved.path || ''), 6000);
          } else if (saved) {
            pushLog('图库包保存失败：' + (saved.error || ''));
          }
        } catch (e) { pushLog('图库包保存异常：' + ((e && e.message) || e)); }
      }
      btn.textContent = pack.doneText;
      syncShapeLibDownloadButtons();
      refreshShapeLibStoreUI(); // 下完让「图库已装载」与删除按钮立即可见
      render(); // 刷新所有卡片：缺图提示里的下载按钮随图库就位一并消失
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      toast('图库下载失败，请重试；多次失败可在「高级选项」里手动选择图库文件', 9000);
      pushLog('图库包下载失败：' + msg);
      btn.disabled = false;
      // 失败原因留在按钮上，别静默还原——用户至少要看到为什么没下成（点一下就是重试）
      btn.textContent = '下载失败，点这里重试';
      btn.title = msg;
    } finally {
      shapeDlProgressStop();
      shapeLibDlBusy = false;
      syncShapeLibDownloadButtons(); // 下完/失败都把按钮状态摆正（已安装就灰掉）
      if (typeof endShapeLibLoading === 'function') endShapeLibLoading();
    }
  }

  function initShapeLib() {
    const input = $('#shapeLibInput');
    const btn = $('#btnShapeLib');
    const dirInput = $('#shapeLibDirInput');
    const dirBtn = $('#btnShapeLibDir');
    if (btn && input) btn.addEventListener('click', () => input.click());
    // #282：<input type=file> 选不了文件夹，必须另开 webkitdirectory 的入口（Windows 文件对话框里没有「选文件夹」）
    if (dirBtn && dirInput) dirBtn.addEventListener('click', () => dirInput.click());
    /* 把手动选的图库 ZIP 存进 App 私有目录：以前只存在内存，重启就「图库包没读到」，
       用户只能重选或重下 32MB（截图上就是这个状态）。 */
    async function persistPickedLib(files) {
      const native = window.BrushNative;
      if (!native || typeof native.shapeLibSaveBegin !== 'function') return false;
      const list = Array.prototype.slice.call(files || []);
      if (list.length !== 1 || !/\.zip$/i.test(list[0].name || '')) {
        toast('图库已加载。想下次启动自动加载，请用图库 ZIP（文件夹/散图不保存）', 6000);
        return false;
      }
      try {
        const bytes = new Uint8Array(await list[0].arrayBuffer());
        if (!bytes.length) return false;
        // 和下载落盘共用同一份分块写入实现（nativePersistLibBytes）
        const ok = await nativePersistLibBytes(bytes, true);
        if (!ok) throw new Error('写入失败');
        toast('已保存到 App 内，下次启动自动加载（卸载会一并删除）', 5000);
        return true;
      } catch (e) {
        pushLog('保存图库到 App 内失败：' + ((e && e.message) || e));
        toast('图库已加载，但保存失败（下次启动需重选）：' + ((e && e.message) || e), 6000);
        return false;
      }
    }
    async function takeFiles(el) {
      if (isBusy()) { if (el && el.target) el.target.value = ''; toast('正在转换，稍后再加载图库', 5000); return; }
      const picked = Array.from(el.target.files || []);
      el.target.value = '';
      if (window.BrushNative && picked.length === 1 && /\.zip$/i.test(picked[0].name)) {
        const file = picked[0];
        let data;
        picked[0] = { name: file.name, size: file.size, arrayBuffer: () => data || (data = file.arrayBuffer()) };
      }
      /* R205-02：只有本次完整装载成功才落盘。以前只看 state.shapeLib 非空——
         已经加载过图库的用户再选一个坏 ZIP，半包替换内存图库后，原始坏包照样写进
         App 私有目录/程序目录，下次启动又把坏缓存恢复出来。 */
      const loaded = await loadShapeLibrary(picked);
      if (loaded && state.shapeLib && state.shapeLib.size) await persistPickedLib(picked);
    }
    if (input) input.addEventListener('change', takeFiles);
    if (dirInput) dirInput.addEventListener('change', takeFiles);
    updateShapeLibText();
    // 网页版 / 安卓 App / 桌面：选项区常驻两档下载按钮（原生壳靠 shapeLibUrl() 走站点绝对地址；桌面下完会自动存回程序目录）
    if (/^https?:/.test(location.protocol) || window.BrushNative || window.BrushDesktop) {
      const dlBtn = $('#btnShapeLibDownload');
      if (dlBtn) {
        dlBtn.hidden = false;
        dlBtn.dataset.label = dlBtn.textContent; // 原始文案：下载失败/取消后要还原
        dlBtn.addEventListener('click', function () { downloadShapeLibPack(dlBtn, SHAPE_LIB_PACKS.lite); });
      }
      const dlFull = $('#btnShapeLibDownloadFull');
      if (dlFull) {
        dlFull.hidden = false;
        /* 原图分 8 卷：空闲时先做一次 HEAD 预检（异步，不阻塞界面），
           拿到每卷体积与是否支持 Range，点击时就能立刻开下，少一次握手等待 */
        (function preflightLibrary() {
          const n = window.BrushNative;
          if (!n || typeof n.shapeLibPreflightAsync !== 'function') return;
          const urls = SHAPE_LIB_PACKS.full.parts.map(shapeLibUrl);
          try { n.shapeLibPreflightAsync(urls.join('|')); } catch (e) { return; }
          if (typeof n.shapeLibPreflightState !== 'function') return;
          let tries = 0;
          const poll = function () {
            tries++;
            let info = null;
            try { const raw = String(n.shapeLibPreflightState() || ''); if (raw) info = JSON.parse(raw); } catch (e) { /* 还没好 */ }
            if (!info || !(info.total > 0)) {
              if (tries < 8) setTimeout(poll, 700);
              return;
            }
            window.__shapeLibPreflight = info;
            const mb = (info.total / 1048576).toFixed(1);
            if (!shapeLibDlBusy && dlFull.dataset.label && dlFull.textContent === dlFull.dataset.label) {
              dlFull.textContent = '下载原图版（约 ' + mb + 'MB）';
              dlFull.dataset.label = dlFull.textContent;
            }
            pushLog('图库预检：' + mb + 'MB，断点续传 ' + (info.ranges ? '可用' : '不可用（整卷重下）'));
          };
          setTimeout(poll, 500);
        })();
        dlFull.dataset.label = dlFull.textContent;
        dlFull.addEventListener('click', function () { downloadShapeLibPack(dlFull, SHAPE_LIB_PACKS.full); });
      }
      // 释放图库空间（用户问「卸载时要把图库一并卸载」——这里也能主动删）
      const clearBtn = $('#btnShapeLibClear');
      if (clearBtn) {
        clearBtn.addEventListener('click', async function () {
          const n = window.BrushNative;
          const desk = window.BrushDesktop;
          const canNative = !!(n && typeof n.shapeLibDownloadClear === 'function');
          const canDesk = !!(desk && typeof desk.clearShapeLib === 'function');
          if (!canNative && !canDesk) return;
          try {
            let ok = false;
            if (canNative) ok = Boolean(n.shapeLibDownloadClear());
            if (canDesk) {
              const r = await desk.clearShapeLib();
              if (r && r.ok) ok = true;
              else throw new Error((r && r.errors && r.errors[0]) || (r && r.error) || '删除失败');
              // 记住这次是用户主动删的：下次启动不要再自动下载
              setShapeLibUserCleared(true);
            }
            // App 数据里的缓存（可能是原图 216MB）也要删，不然「释放空间」是假的
            const cacheCleared = await ShapeLibStore.clear();
            if (ok || cacheCleared) {
              state.shapeLib = null;
              state.shapeLibPackKey = null;
              state.shapeLibLegacyLite = false;
              window.__shapeLibCacheText = null;
              // 原生侧已被叫停，这里把按钮文案也还原，别停在「下载中」
              shapeLibDlBusy = false;
              ['#btnShapeLibDownload', '#btnShapeLibDownloadFull'].forEach(function (sel) {
                const b = $(sel);
                if (!b) return;
                b.disabled = false;
                if (b.dataset && b.dataset.label) b.textContent = b.dataset.label;
              });
              // 安卓删完回落到当前安装包内置图库；桌面没有内置包，删完就是空着
              let fellBack = 0;
              if (canNative) {
                try {
                  const r = await loadBundledShapeLib();
                  fellBack = r && r.ok ? (r.count || 0) : 0;
                } catch (e) { /* 内置也没有就真的空着 */ }
              }
              updateShapeLibText();
              refreshShapeLibStoreUI();
              render();
              toast(fellBack > 0
                ? '已删除下载的图库和缓存，已加载安装包内置的' + (state.shapeLibPackKey === 'full' ? '原图' : '精简') + '图库（' + fellBack + ' 张）；内置部分随安装包保留'
                : '已删除图库和缓存（占用的空间已释放），下次要用再下载或导入', 6000);
            } else toast('删除失败：可能没有存储权限', 5000);
          } catch (e) { toast('删除失败：' + ((e && e.message) || e), 5000); }
        });
      }
    }
    refreshShapeLibStoreUI();
    // 桌面 / 安卓：图库包就在程序目录（或 APK 内置），启动就加载，用户什么都不用点（网页版要先下 32MB，改成用到才下）
    // 安装包 / 网页：如果上次下过精简图库（IndexedDB 缓存），直接恢复，不用每次重下 32MB
    async function restoreCachedShapeLib() {
      if (state.shapeLib) return;
      if (window.BrushDesktop) return; // 桌面走程序目录
      // An original library on disk or in the APK must win over an old lite
      // IndexedDB cache; otherwise an upgrade still reopens the lite library.
      try {
        const native = window.BrushNative;
        if (native && typeof native.shapeLibLength === 'function') {
          const bytes = Number(native.shapeLibLength());
          const original = bytes > 120 * 1048576;
          const custom = bytes > 0 && bytes !== 33146896 && typeof native.shapeLibSource === 'function' && native.shapeLibSource() === 'file';
          if (original || custom) return;
        }
      } catch (e) { /* a usable browser cache remains a fallback */ }
      try {
        // 原图档优先（用户下过原图就说明想要高清），其次精简档
        // 原图档不从 IndexedDB 恢复（太大）：它落在 App 私有目录里，启动时由 loadBundledShapeLib 读
        for (const key of ['lite']) {
          const cached = await ShapeLibStore.get(key);
          if (!cached) continue;
          const size = cached.size || cached.byteLength || 0;
          if (!size) continue;
          const name = key === 'full' ? SHAPE_LIB_PACKS.full.zipName : SHAPE_LIB_PACKS.lite.zipName;
          const file = new File([cached], name, { type: 'application/zip' });
          const loaded = await loadShapeLibrary([file], key === 'full' ? '上次下载的原图图库（已缓存）' : '上次下载的精简图库（已缓存）', false, true);
          if (loaded && state.shapeLib && state.shapeLib.size) {
            state.shapeLibPackKey = key;
            window.__shapeLibCacheText = 'App 数据已缓存下载过的图库（' + Math.round(size / 1048576) + 'MB，升级安装不丢，卸载一起删）';
            pushLog('启动时从 App 数据恢复图库 ' + key + '：' + state.shapeLib.size + ' 张 / ' + size + 'B');
            toast(state.shapeLibLegacyLite ? '已恢复 292 张旧图库，可在图库设置更新至 560 张' : '已恢复上次下载的图库（' + state.shapeLib.size + ' 张），不用重新下载', 5000);
            return;
          }
        }
      } catch (e) { pushLog('恢复缓存图库失败：' + ((e && e.message) || e)); }
    }
    if (!state.shapeLib && (window.BrushDesktop || window.BrushNative)) {
      // 先看 App 数据里有没有用户下载过的图库（原图优先），没有再退回安装包内置的精简档
      beginShapeLibLoading();
      restoreCachedShapeLib().then(function () {
        if (state.shapeLib) return null;
        return loadBundledShapeLib();
      }).then(function (r) {
        if (r && r.ok) pushLog('启动时已加载图库包 ' + r.count + ' 张');
      }).catch(function () { /* 异常已在内部记录 */ }).finally(function () {
        refreshShapeLibStoreUI();
        endShapeLibLoading();
      });
    } else if (!state.shapeLib) {
      beginShapeLibLoading();
      restoreCachedShapeLib().catch(function () { /* 忽略 */ }).finally(function () {
        refreshShapeLibStoreUI();
        endShapeLibLoading();
      });
    } else {
      refreshShapeLibStoreUI();
    }
    /* 导入笔刷/Activity 重建后：原生下载可能还在跑（现在是 static 状态），
       启动时先把界面接回去——否则用户看到的就是「下载被打断」。 */
    (function resumeNativeDownload() {
      const n = window.BrushNative;
      if (!n || typeof n.shapeLibDownloadStatus !== 'function') return;
      let st = 'idle';
      try { st = String(n.shapeLibDownloadStatus() || 'idle|0|-1').split('|')[0]; } catch (e) { return; }
      /* 【第181轮】done 不再"接管"。原生 dlState 是 static 的，下载完成（或覆盖安装）
         之后一直返回 done；旧代码把 done 也当未完成任务，于是每次启动都重新走一遍
         "接管→导入 216MB"，按钮还长期停在「下载中 141.0/32MB」（用户实测）。
         已完成就清掉原生状态直接返回——注意用 Abort（只清 .part）而不是 Clear（会删图库）。 */
      if (st === 'done') {
        try { if (typeof n.shapeLibDownloadAbort === 'function') n.shapeLibDownloadAbort(); } catch (e) { /* ignore */ }
        return;
      }
      if (st !== 'running') return;
      const dlBtn = $('#btnShapeLibDownloadFull') || $('#btnShapeLibDownload');
      if (!dlBtn) return;
      dlBtn.hidden = false;
      shapeLibDlBusy = true;
      beginShapeLibLoading();
      const originalLabel = dlBtn.textContent;   // 接管失败时恢复，别把「下载中」留在界面上
      let resumed = false;
      (async function () {
        try {
          dlBtn.disabled = true;
          await nativeShapeLibDownload('', dlBtn, 0, true);
          dlBtn.textContent = '正在导入图库…';
          const got = await bundledShapeLibBytes();
          const recoveredPack = got.bytes.length > 120 * 1048576 ? SHAPE_LIB_PACKS.full : SHAPE_LIB_PACKS.lite;
          await loadShapeLibraryBytes(got.bytes, recoveredPack.label, false);
          state.shapeLibPackKey = recoveredPack.key;
          dlBtn.textContent = recoveredPack.doneText;
          resumed = true;
          toast('上次没下完的图库包已接上并完成（不用重新下载）', 5000);
          pushLog('启动时接管了未完成的图库下载：' + got.bytes.length + 'B');
        } catch (e) {
          pushLog('接管图库下载失败：' + ((e && e.message) || e));
        } finally {
          shapeLibDlBusy = false;
          if (dlBtn) dlBtn.disabled = false;
          /* 没接管成功就把按钮文案还原成进入前的样子，避免界面停在「下载中…」 */
          if (dlBtn && !resumed) dlBtn.textContent = originalLabel;
          refreshShapeLibStoreUI();
          endShapeLibLoading();
        }
      })();
    })();
  }

    return {
      SHAPE_LIB_PACKS,
      SITE_BASE,
      SITE_RAW_BASE,
      SITE_MIRRORS,
      SITE_CDN,
      ShapeLibStore,
      shapeDecodeLog,
      syncShapeLibDownloadButtons,
      updateShapeLibText,
      shapeLibUserCleared,
      setShapeLibUserCleared,
      shapeLibFromZipBytes,
      bundledShapeLibBytes,
      loadBundledShapeLib,
      decodeImageToRgba,
      jpegScanKind,
      loadShapeLibrary,
      loadShapeLibraryBytes,
      reparseWithShapeLib,
      shapeLibSourceUrls,
      shapeLibUrl,
      nativeShapeLibInfo,
      refreshShapeLibStoreUI,
      nativeShapeLibDownload,
      nativePersistLibBytes,
      parallelRangeBlob,
      raceDownloadBlob,
      shapeDlProgressStart,
      shapeDlProgressStop,
      downloadShapeLibPack,
      initShapeLib
    };
  }

  const api = {
    SHAPE_LIB_PACKS,
    SITE_BASE,
    SITE_RAW_BASE,
    SITE_MIRRORS,
    SITE_CDN,
    createShapeLib
  };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { shapeLib: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
