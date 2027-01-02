/* BrushConv web UI */
(function () {
  'use strict';
  const BC = window.BC;
  const $ = sel => document.querySelector(sel);
  const filesEl = $('#files');
  const emptyEl = $('#empty');
  const dz = $('#dropzone');
  const fileInput = $('#fileInput');
  const btnConvert = $('#btnConvert');
  const btnClear = $('#btnClear');
  const progressEl = $('#progress');

  const state = { files: [], converting: false, activeJob: false, saving: false, studioPreparing: false, cancelRequested: false,
    shapeLibLoading: false, hsjShapesLoading: false, hsjTexLoading: false,
    // #262 导入中也能「清空」：用 token 让正在跑的导入循环立即停手，不再把卡片塞回来
    importToken: 0, clearToken: 0, importing: 0, lastWarnings: [], searchQuery: '', filterKind: 'all' };
  function isBusy() { return state.converting || state.activeJob || state.saving || state.studioPreparing; }
  function isImporting() { return state.importing > 0; }

  const directoryControls = $('#saveDirectoryControls');
  const directoryButton = $('#btnSaveDirectory');
  const directoryText = $('#saveDirectoryText');
  async function refreshDirectory() {
    try {
      const dir = await window.BCSaver.getDirectory();
      directoryText.textContent = dir ? '保存目录：' + dir : '未设置保存目录';
      directoryButton.textContent = dir ? '更改保存目录' : '选择保存目录';
    } catch (e) { directoryText.textContent = '读取保存目录失败：' + e.message; }
  }
  if (directoryControls && window.BCSaver && window.BCSaver.supportsDirectory && window.BCSaver.supportsDirectory()) {
    directoryControls.hidden = false;
    const exportRow = document.getElementById('exportRow');
    if (exportRow) exportRow.hidden = false;
    refreshDirectory();
    directoryButton.addEventListener('click', async function () {
      if (isBusy()) return;
      state.saving = true;
      updateConvertButton();
      try { await window.BCSaver.chooseDirectory(); await refreshDirectory(); }
      catch (e) { toast('选择保存目录失败：' + e.message, 7000); }
      finally { state.saving = false; updateConvertButton(); }
    });
  }

  /* ---------------- helpers ---------------- */
  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(2) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

  function readFileBytes(file, opts) {
    const shouldCancel = opts && typeof opts.shouldCancel === 'function' ? opts.shouldCancel : null;
    if (!file) return Promise.reject(new Error('读取文件失败'));
    // 大文件分块读取：避免一次性分配两份内存，支持中途取消并显示进度
    if (file.size <= 32 * 1024 * 1024 || typeof file.slice !== 'function') {
      return new Promise((resolve, reject) => {
        if (shouldCancel && shouldCancel()) return reject(new Error('已停止本次导入'));
        const fr = new FileReader();
        fr.onload = () => {
          if (shouldCancel && shouldCancel()) return reject(new Error('已停止本次导入'));
          resolve(new Uint8Array(fr.result));
        };
        fr.onerror = () => reject(new Error('读取文件失败'));
        fr.readAsArrayBuffer(file);
      });
    }
    const CHUNK = file.size > 256 * 1024 * 1024 ? 16 * 1024 * 1024 : 8 * 1024 * 1024;
    return new Promise(function (resolve, reject) {
      let out;
      try {
        out = new Uint8Array(file.size);
      } catch (e) {
        reject(new Error('Array buffer allocation failed: ' + ((e && e.message) || e)));
        return;
      }
      let offset = 0;
      function next() {
        if (shouldCancel && shouldCancel()) {
          setProgress(null);
          reject(new Error('已停止本次导入'));
          return;
        }
        if (offset >= file.size) {
          setProgress(null);
          resolve(out);
          return;
        }
        const blob = file.slice(offset, Math.min(file.size, offset + CHUNK));
        const accept = function (buf) {
          if (shouldCancel && shouldCancel()) {
            setProgress(null);
            reject(new Error('已停止本次导入'));
            return;
          }
          if (!blob.size || buf.byteLength !== blob.size) {
            setProgress(null); reject(new Error('读取文件不完整')); return;
          }
          out.set(new Uint8Array(buf), offset);
          offset += blob.size;
          setProgress(Math.min(0.99, offset / file.size), '读取中：' + file.name + '（' + fmtSize(offset) + ' / ' + fmtSize(file.size) + '）');
          next();
        };
        if (typeof blob.arrayBuffer === 'function') {
          blob.arrayBuffer().then(accept, function () { setProgress(null); reject(new Error('读取文件失败')); });
          return;
        }
        const fr = new FileReader();
        fr.onload = function () { accept(fr.result); };
        fr.onerror = function () { setProgress(null); reject(new Error('读取文件失败')); };
        fr.readAsArrayBuffer(blob);
      }
      next();
    });
  }

  /* ---------------- brush preview canvas ---------------- */
  const { tipToCanvas, strokePreview, textureCanvas } = (window.BCApp && window.BCApp.preview)
    ? window.BCApp.preview.createPreviewCanvas({ BC, document })
    : { tipToCanvas: () => {}, strokePreview: () => {}, textureCanvas: () => null };

  /* ---------------- rendering & status modules ---------------- */
  let syncOutputMode = () => {};
  let shapeLibMod = null, hsjLibMod = null, updateUiMod = null, sai2UiMod = null;
  const compareStatusMod = (window.BCApp && window.BCApp.compareStatus)
    ? window.BCApp.compareStatus.createCompareStatus({
      BC, state, $, progressEl, window, document, navigator, sleep, getOpts,
      importTipResolutionNotice, abrTipAuditList, goPaintCompareKey, pushLog,
      shareButtonLabel, syncShareButtons,
      getPanUrls: () => (updateUiMod && updateUiMod.PAN_URLS) || (window.BCApp && window.BCApp.updateUi && window.BCApp.updateUi.PAN_URLS) || {},
      getLastSavedFiles: () => lastSavedFiles,
      getPreparedShare: () => preparedShare,
      setPreparedShare: v => { preparedShare = v; },
      getPreparedShareSource: () => preparedShareSource,
      setPreparedShareSource: v => { preparedShareSource = v; }
    }) : null;
  function reportOptions(opts) {
    return compareStatusMod ? compareStatusMod.reportOptions(opts) : opts;
  }
  function schedulePrecheck() {
    if (compareStatusMod) compareStatusMod.schedulePrecheck();
  }
  async function updatePrecheck() {
    if (compareStatusMod) return compareStatusMod.updatePrecheck();
  }

  const previewListMod = (window.BCApp && window.BCApp.previewList)
    ? window.BCApp.previewList.createPreviewList({
      state, filesEl, emptyEl, $, document, window, strokePreview, esc, fmtSize,
      isBusy, isImporting, toast, syncOutputMode: () => syncOutputMode(),
      updateConvertButton, schedulePrecheck, makeRecord, hsjTexReady, needsHsjTexture,
      loadBundledShapeLib, downloadShapeLibPack,
      getShapeLibPacks: () => (shapeLibMod && shapeLibMod.SHAPE_LIB_PACKS) || (window.BCApp && window.BCApp.shapeLib && window.BCApp.shapeLib.SHAPE_LIB_PACKS) || {}
    }) : null;
  let cardInputsLocked = false;
  function updateConvertButton(refreshCards) {
    let count = 0, total = 0;
    for (const rec of state.files) {
      if (!rec.brushes) continue;
      count += rec.brushes.length;
      for (const brush of rec.brushes) if (brush.enabled !== false) total++;
    }
    const sel = $('#optTarget');
    const fmtLabel = sel && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex].text : '';
    const packMode = $('#optPack') ? $('#optPack').value !== 'files' : true;
    const outText = packMode ? '转换并下载' : '转换并保存文件';
    const busy = isBusy();
    // #262 导入没完成前不能开转，否则解析中的卡片跟输出对不上
    btnConvert.disabled = !total || busy || isImporting();
    fileInput.disabled = busy;
    const folderInput = $('#folderInput');
    if (folderInput) folderInput.disabled = busy;
    btnClear.disabled = busy;
    ['#btnLog', '#btnShare', '#btnShareResult', '#btnSelectAll', '#btnSaveDirectory', '#btnCompare', '#btnPickBrush', '#btnPickFolder'].forEach(function (id) { const el=$(id); if(el)el.disabled=busy; });
    // data-dep-off：由设置分组按其它选项暂时禁用的项（如「按来源分文件夹」只在单独文件模式可用），转换结束后不能被这里重新放开
    document.querySelectorAll('#options input, #options select').forEach(function (el) { el.disabled = busy || el.dataset.depOff === '1'; });
    filesEl.classList.toggle('locked', busy);
    // 按键也能触发卡片操作；忙中重绘后重新锁住新卡片上的控件。
    if (cardInputsLocked !== busy || (busy && refreshCards)) {
      cardInputsLocked = busy;
      filesEl.querySelectorAll('input, .file-head button').forEach(function (el) { el.disabled = busy; });
    }
    dz.setAttribute('aria-disabled', String(busy));
    btnConvert.textContent = total ? outText + ' · ' + total + ' 支' : (count ? '请勾选笔刷' : outText);
    btnConvert.title = total ? '目标格式：' + fmtLabel : '';
    updatePreviewToolbar(count, total);
    refreshSelAllLabel(count, total);
  }

  function matchesBrushFilter(b) { return previewListMod ? previewListMod.matchesBrushFilter(b) : !!b; }
  function updatePreviewToolbar(totalCount, selectedCount) { if (previewListMod) previewListMod.updatePreviewToolbar(totalCount, selectedCount); }
  function observePreview(cv, brush) { if (previewListMod) previewListMod.observePreview(cv, brush); }
  function syncSelectionUI() { if (previewListMod) previewListMod.syncSelectionUI(); }
  function makeBrushItem(rec, b, bi, fi) { return previewListMod ? previewListMod.makeBrushItem(rec, b, bi, fi) : document.createElement('div'); }
  function appendBrushItems(grid, rec, fi, start, count, indices) { if (previewListMod) previewListMod.appendBrushItems(grid, rec, fi, start, count, indices); }
  function addLivePreview(rec, brush, index, count) { if (previewListMod) previewListMod.addLivePreview(rec, brush, index, count); }
  function clearLivePreview(rec) { if (previewListMod) previewListMod.clearLivePreview(rec); }
  function makeFileCard(rec, fi) { return previewListMod ? previewListMod.makeFileCard(rec, fi) : document.createElement('div'); }
  function refreshSelAllLabel(count, selected) { if (previewListMod) previewListMod.refreshSelAllLabel(count, selected); }
  function render(changedRecord) {
    if (previewListMod) return previewListMod.render(changedRecord);
    filesEl.innerHTML = '';
    state.__brushUI = new Map();
    state.files.forEach(rec => {
      const card = document.createElement('div');
      card.innerHTML = esc(rec.name) + ' ' + (rec.error ? '无法识别 ' + esc(rec.error) : (rec.parsing ? '解析中…' : ''));
      filesEl.appendChild(card);
    });
    syncOutputMode();
    emptyEl.style.display = state.files.length ? 'none' : 'block';
    updateConvertButton(true);
    schedulePrecheck();
  }

  /* ---------------- loading ---------------- */
  function kindLabel(kind) {
    return {
      abr: 'Photoshop ABR',
      tpl: 'Photoshop TPL',
      procreate: 'Procreate',
      bru: '画世界Pro BRU',
      zip: '压缩包',
      sut: 'CSP / 优动漫 SUT',
      mtd: '优动漫 MTD',
      udongman: '优动漫 ABR',
      gobrush: '天生会画 GoBrush',
      gobrushSet: '天生会画笔刷组',
      kbundle: 'Krita BUNDLE',
      kpp: 'Krita KPP',
      gbr: 'GIMP GBR',
      gih: 'GIMP GIH',
      gdyn: 'GIMP 动态 .gdyn', bs: 'MediBang 脚本 .bs',
      myb: 'MyPaint MYB',
      prbr: 'Infinite Painter PRBR',
      ibispaint: '爱笔思画 IPV',
      painter: 'Corel Painter',
      painterlib: 'Painter 笔刷库',
      mdp: 'MediBang MDP',
      mbini: 'MediBang INI',
      mbini_set: 'MediBang 云笔刷包',
      sai2pack: 'SAI2 素材包',
      sai2ini: 'SAI2 笔刷 INI',
      sai2tool: 'SAI2 toolnrm',
      pat: 'Photoshop PAT',
      'csp-decrypted': 'CSP 解密目录'
    }[kind] || '未知';
  }

  function makeRecord(name, bytes, relDir) {
    /* relDir：从文件夹拖入/选择时的相对子目录（不带首尾斜杠），转出时按它还原目录结构 */
    const rec = { name: name, size: bytes ? bytes.length : 0, bytes: bytes, brushes: null, warnings: [], error: null,
      relDir: String(relDir || '').replace(/^\/+|\/+$/g, '') };
    // 目录选择/拖入包含最外层目录名；只选中它本身不算子文件夹。
    rec.hasSourceSubfolders = rec.relDir.split('/').filter(Boolean).length > 1;
    state.files.push(rec);
    return rec;
  }

  function libraryResourceCount(brush, force) {
    if (!brush) return 0;
    let count = brush.bundledShapePath && (force || !brush.tip) ? 1 : 0;
    if (brush.bundledGrainPath && (force || !brush._grainRgba)) count++;
    if (brush.dualSubBrush) count += libraryResourceCount(brush.dualSubBrush, force);
    return count;
  }

  /* 【第187轮】解析落地前按「笔尖最大边长」降采样。
     53 支 Procreate brushset 解析完是 939 个 ArrayBuffer / 1437MB（其中原始
     15.5MB 字节被 495 个视图共享），转 .brushset 时还要再翻一份，内存峰值直接
     把浏览器/WebView 压崩——用户报的「转出 Procreate 有概率崩溃」就是这个。
     默认上限 512 与设置里一致；用户显式选了更大值就按他的来（并自行承担内存）。 */
  function parsedTipLimit() {
    let cap = 512;
    try {
      const el = document.getElementById('optTipSize');
      const v = Number(el && el.value);
      if (v > 0) cap = Math.max(64, Math.min(5000, v));
    } catch (e) { /* 用默认 512 */ }
    return cap;
  }
  // 笔尖上限不控制纸纹。共用的主副图只计一次，实际解码量超过预算
  // 才缩小后续大颗粒，并向用户说明哪些素材可能丢失细节。
  function createImportImageBudget() {
    const desktop = typeof window !== 'undefined' && window.BrushDesktop;
    const budget = (desktop ? 1800 : 768) * 1024 * 1024;
    const counted = new WeakSet(), grains = new WeakMap();
    let used = 0;
    function count(image, bytes) {
      if (!image || typeof image !== 'object' || counted.has(image)) return;
      counted.add(image);
      used += bytes || 0;
    }
    function grain(t, warnings) {
      if (!t || !t.rgba || !t.w || !t.h) return t;
      if (grains.has(t)) return grains.get(t);
      const bytes = t.rgba.byteLength || (t.w * t.h * 4), side = Math.max(t.w,t.h);
      if (!counted.has(t) && side > 512 && used + bytes > budget) {
        const w = Math.max(1, Math.round(t.w * 512 / side)), h = Math.max(1, Math.round(t.h * 512 / side));
        let rgba;
        try { rgba = BC.png.resize(t.rgba, t.w, t.h, w, h); }
        catch (e) {
          count(t,bytes);
          if (Array.isArray(warnings)) warnings.push('颗粒纹理缩小失败，已保留原图：' + (e.message || e));
          return t;
        }
        const small = { w, h, rgba };
        grains.set(t,small);
        count(small,rgba.byteLength);
        const note = '解码图像已达到内存预算，部分颗粒纹理已缩小至最长边 512px。若需保留原图，请分批导入。';
        if (Array.isArray(warnings) && !warnings.includes(note)) warnings.push(note);
        return small;
      }
      count(t,bytes);
      return t;
    }
    function apply(b, warnings) {
      for (const layer of [b,b.dualSubBrush,b.dualBrush]) {
        if (layer?.tip?.rgba) count(layer.tip,layer.tip.rgba.byteLength);
        else if (layer?.tip?.data) count(layer.tip,layer.tip.data.byteLength);
        if (layer?._grainRgba) layer._grainRgba = grain(layer._grainRgba,warnings);
      }
      if (b.dualTip?.rgba) count(b.dualTip,b.dualTip.rgba.byteLength);
      else if (b.dualTip?.data) count(b.dualTip,b.dualTip.data.byteLength);
    }
    return {count, apply, grain, reached:() => used >= budget};
  }

  function downsampleParsedTips(parsed, shouldCancel) {
    const cap = parsedTipLimit();
    const list = (parsed && parsed.brushes) || [];
    const images = createImportImageBudget();
    const warnings = parsed && (parsed.warnings || (parsed.warnings = []));
    const resized = new WeakMap();
    let scaled = 0;
    function shrink(t) {
      if (!t || !t.rgba || !t.w || !t.h) return t;
      const side = Math.max(t.w, t.h);
      if (side <= cap) return t;
      if (resized.has(t)) return resized.get(t);
      const k = cap / side;
      const nw = Math.max(1, Math.round(t.w * k)), nh = Math.max(1, Math.round(t.h * k));
      try {
        const rgba = BC.png.resize(t.rgba, t.w, t.h, nw, nh);
        scaled++;
        const small = { w: nw, h: nh, rgba: rgba };
        resized.set(t, small);
        return small;
      } catch (e) { return t; }
    }
    // 只在大批缩图超出时间预算时暂停，小包可以同步完成。
    const token = state.importToken;
    const cancelled = typeof shouldCancel === 'function' ? shouldCancel : function () { return token !== state.importToken; };
    let index = 0;
    function run() {
      if (cancelled()) return cap;
      const deadline = Date.now() + 12;
      while (index < list.length) {
        const b = list[index++];
        if (!b) continue;
        const sourceTip = b.tip, sourceDual = b.dualTip;
        b.tip = shrink(sourceTip);
        b.dualTip = shrink(sourceDual);
        if (b.dualSubBrush) {
          if (b.dualSubBrush.tip) b.dualSubBrush.tip = shrink(b.dualSubBrush.tip);
        }
        if (b.dualBrush) {
          if (b.dualBrush.tip) b.dualBrush.tip = shrink(b.dualBrush.tip);
        }
        images.apply(b, warnings);
        if (b.tip !== sourceTip || (b.dualOn && b.dualTip !== sourceDual)) {
          b._importTipLimit = Math.min(cap, b._importTipLimit || cap);
        }
        if (b.embeddedTips && b.embeddedTips.length) b.embeddedTips = b.embeddedTips.map(function (t) {
          const small = t?.isSubGrain ? images.grain(t, warnings) : shrink(t);
          if (!t?.isSubGrain) {
            if (small && small.rgba) images.count(small, small.rgba.byteLength);
            else if (small && small.data) images.count(small, small.data.byteLength);
          }
          // BRU 的 f121 仍按原图 MD5 寻址。预览缩图共用原始压缩字节，不拷贝大图。
          if (small !== t && t.raw) small.raw = t.raw;
          if (small !== t && t.isSubGrain) small.isSubGrain = true;
          return small;
        });
        if (index < list.length && Date.now() >= deadline) {
          setProgress(0.95 + 0.04 * index / list.length, '整理笔尖 ' + index + '/' + list.length);
          return sleep(0).then(run);
        }
      }
      if (scaled) pushLog('解析后按 ' + cap + 'px 上限压缩了 ' + scaled + ' 张笔尖（防止内存峰值崩溃）');
      return cap;
    }
    return run();
  }

  async function adoptParsed(rec, bytes, parsed, displayName, sourceFile, shouldCancel) {
    const token = state.importToken;
    const cancelled = typeof shouldCancel === 'function' ? shouldCancel : function () { return token !== state.importToken; };
    try {
      const limit = downsampleParsedTips(parsed, cancelled);
      rec.tipLimit = typeof limit === 'number' ? limit : await limit;
    } catch (e) { pushLog('笔尖压缩失败（继续用原图）：' + ((e && e.message) || e)); }
    if (cancelled()) return;
    rec.sizeBytes = (bytes && bytes.byteLength) || (sourceFile && sourceFile.size) || rec.sizeBytes || 0;
    rec.pkgId = BC.util.uid();
    rec.baseName = (displayName || rec.name).replace(/\.[^.]+$/, '').split('/').pop();
    rec.kind = parsed.kind;
    const mappedLabel = kindLabel(parsed.kind);
    rec.kindLabel = mappedLabel !== '未知' ? mappedLabel : (parsed.kindLabel || '未知');
    rec.warnings = (rec.warnings || []).concat(parsed.warnings || []);
    rec.brushes = parsed.brushes.map(b => {
      const copy = Object.assign({}, b);
      copy.enabled = true;
      if (!b.tip) copy.tipSource = 'synth';
      return copy;
    });
    rec.origBrushes = parsed.brushes.length;
    rec.parseName = displayName || rec.name;
    rec.hasNativeSubfolders = rec.kind === 'procreate' && /\.brushlibrary$/i.test(rec.parseName) ||
      rec.brushes.some(b => Array.isArray(b.groupPath) && b.groupPath.length > 1);
    // 只在同一来源有不同组或嵌套路径时拆分天生会画。单组带一个组名仍属平级。
    const firstGroup = rec.brushes[0]?.groupPath?.[0] || rec.brushes[0]?.group || '';
    rec.hasGoGroups = rec.brushes.some(b => b.groupPath?.length > 1 ||
      (b.groupPath?.[0] || b.group || '') !== firstGroup);
    // 原始字节只在解析时需要：释放它，几百支的批量解析能省下大量内存。
    // 内置资源引用需保留原始输入，后加载/换图库才能补回主副笔尖和纹理；
    // 大文件或已转移给 Worker 的 detached 视图，保留原始 Blob/File 引用而不把字节常驻内存。
    const waitingShape = parsed.kind === 'procreate' && parsed.brushes.some(function (b) { return libraryResourceCount(b, true) > 0; });
    if (waitingShape && sourceFile && typeof sourceFile.slice === 'function' && (!bytes || !bytes.byteLength || bytes.length > 16 * 1024 * 1024)) {
      rec.sourceFile = sourceFile;
      rec.bytes = null;
    } else {
      rec.bytes = (waitingShape || parsed.kind === 'pat') && bytes && bytes.byteLength ? bytes : null;
      if (!waitingShape) rec.sourceFile = null;
    }
  }

  /* 大文件用 Worker 解析（不卡界面）；失败自动回退到主线程分块解析 */
  let workerSeq = 0;
  let worker = null;
  let workerBroken = false;
  function workerUrl() {
    const scripts = Array.from(document.scripts || []);
    const inJsDir = scripts.some(function (sc) { return /\/js\/app\.js(\?|$)/.test(sc.src || ''); });
    return inJsDir ? 'js/parse-worker.js' : 'parse-worker.js';
  }
  /* 第201轮（第189轮审查 P2-#18）：超时以前只 reject、不 terminate——卡住的 Worker 继续占内存，
     后面排队的任务全挂在它上面，各自再干等 180s。现在超时/出错都终止这个 Worker，
     把排在它上面的任务一起失败（让它们回退主线程解析），下一个任务新建 Worker。 */
  const workerJobs = new Map();
  function killWorker(reason) {
    const w = worker;
    worker = null;
    if (w) { try { w.terminate(); } catch (e) { /* ignore */ } }
    const jobs = Array.from(workerJobs.values());
    workerJobs.clear();
    jobs.forEach(function (job) { job.cleanup(); job.reject(new Error(reason)); });
  }
  function cancelWorkerJob(id, reason) {
    const job = workerJobs.get(id);
    if (!job) return false;
    job.cleanup();
    if (worker) {
      try { worker.postMessage({ type: 'cancel', id: id }); } catch (e) { /* ignore */ }
    }
    job.reject(new Error(reason || '已停止本次导入'));
    return true;
  }
  function cancelAllWorkerJobs(reason) {
    if (!workerJobs.size) return;
    if (worker) {
      try { worker.postMessage({ type: 'cancelAll' }); } catch (e) { /* ignore */ }
    }
    const jobs = Array.from(workerJobs.values());
    workerJobs.clear();
    jobs.forEach(function (job) { job.cleanup(); job.reject(new Error(reason || '已停止本次导入')); });
  }
  function parseViaWorker(name, bytes, opts, onProgress, onPreview, transferInput, onJobId) {
    return new Promise(function (resolve, reject) {
      if (!window.Worker || workerBroken) return reject(new Error('worker unavailable'));
      try {
        if (!worker) worker = new Worker(workerUrl());
      } catch (e) { workerBroken = true; return reject(e); }
      const w = worker;
      const id = ++workerSeq;
      if (typeof onJobId === 'function') onJobId(id);
      let timer = setTimeout(function () { killWorker('worker timeout'); }, 180000);
      function resetTimer() {
        clearTimeout(timer);
        timer = setTimeout(function () { killWorker('worker timeout'); }, 180000);
      }
      function cleanup() {
        clearTimeout(timer);
        workerJobs.delete(id);
        w.removeEventListener('message', onMsg);
        w.removeEventListener('error', onErr);
      }
      function onMsg(ev) {
        const m = ev.data || {};
        if (m.id !== id) return;
        if (m.preview) {
          resetTimer();
          if (onPreview) onPreview(m.preview, m.index, m.count);
          return;
        }
        if (typeof m.progress === 'number') {
          resetTimer();
          if (onProgress) onProgress(m.progress, m.stage);
          return;
        }
        cleanup();
        if (m.ok) resolve(m.result);
        else {
          const err = new Error(m.error || '解析失败');
          err.workerParseError = true;
          reject(err);
        }
      }
      function onErr(ev) {
        workerBroken = true;
        killWorker('worker error: ' + ((ev && ev.message) || 'unknown'));
      }
      workerJobs.set(id, { id: id, reject: reject, cleanup: cleanup });
      w.addEventListener('message', onMsg);
      w.addEventListener('error', onErr);
      const copy = transferInput ? bytes : bytes.slice ? bytes.slice() : new Uint8Array(bytes);
      w.postMessage({ id: id, name: name, bytes: copy, opts: opts || {}, preview: !!onPreview }, [copy.buffer]);
    });
  }

  /* 把常见的英文技术报错翻译成中文提示（保留原文便于排查） */
  function friendlyError(msg) {
    const t = String(msg || '');
    if (/worker timeout/i.test(t)) return '后台解析超时，请改用桌面版或拆分文件';
    if (/not a zip|invalid zip|end of central directory/i.test(t)) return '压缩包结构异常或文件不完整（' + t + '）';
    if (/out of memory|allocation failed|Array buffer allocation/i.test(t)) return '内存不足：文件太大，请用桌面版处理（' + t + '）';
    if (/Unsupported|unsupported/i.test(t)) return '该文件的子类型暂不支持（' + t + '）';
    if (/Cannot read|undefined is not/i.test(t)) return '文件内容不完整或格式变体未覆盖（' + t + '）';
    if (/RangeError/i.test(t)) return '文件数据越界，可能已损坏（' + t + '）';
    return t;
  }

  /* ---------------- 画世界库 / SAI2 目录委托（app/hsj-lib.js、app/sai2-ui.js） ---------------- */
  function hsjTexReady() { return hsjLibMod ? hsjLibMod.hsjTexReady() : !!BC.hsjTextures; }
  function needsHsjTexture(brush) { return hsjLibMod ? hsjLibMod.needsHsjTexture(brush) : false; }
  function needsHsjBuiltinTip(b) { return hsjLibMod ? hsjLibMod.needsHsjBuiltinTip(b) : false; }
  function backfillHsjShapesInFiles() { return hsjLibMod ? hsjLibMod.backfillHsjShapesInFiles() : 0; }
  async function restoreHsjShapes(parsed) { if (hsjLibMod) return hsjLibMod.restoreHsjShapes(parsed); }
  async function restoreHsjResources(parsed) { if (hsjLibMod) return hsjLibMod.restoreHsjResources(parsed); }
  async function autoSaveSai2ToFolder(list, opts) { return sai2UiMod ? sai2UiMod.autoSaveSai2ToFolder(list, opts) : null; }
  async function loadBundledShapeLib(opts) { return shapeLibMod ? shapeLibMod.loadBundledShapeLib(opts) : { ok: false, error: '图库模块未加载' }; }
  async function downloadShapeLibPack(btn, pack) { if (shapeLibMod) return shapeLibMod.downloadShapeLibPack(btn, pack); }
  async function checkForUpdate(opts) { return updateUiMod ? updateUiMod.checkForUpdate(opts) : null; }

  async function parseRecord(rec, displayName, bytes, opts, sourceFile) {
    const isReparse = !rec.parsing || !!(opts && opts.reparse);
    const token = isReparse ? state.clearToken : state.importToken;
    const shouldCancel = () => token !== (isReparse ? state.clearToken : state.importToken);
    const onPreview = rec.parsing ? (b, i, n) => { if (!shouldCancel()) addLivePreview(rec, b, i, n); } : undefined;
    try {
      // 大文件图库重解析：无内存 bytes 时走流式 Blob 解析
      if ((!bytes || !bytes.byteLength) && sourceFile && typeof sourceFile.slice === 'function' && BC.convert && typeof BC.convert.parseBlobAsync === 'function') {
        if (state.shapeLib && (!opts || opts.shapeResources !== state.shapeLib)) {
          opts = Object.assign({}, opts || {}, { shapeResources: state.shapeLib });
        }
        const limiter = typeof createStreamingTipLimiter === 'function' ? createStreamingTipLimiter(sourceFile.size) : null;
        const parsed = await BC.convert.parseBlobAsync(displayName, sourceFile, rec.kind || 'procreate', Object.assign({}, opts, {
          onPreview: onPreview,
          onBrushReady: limiter ? limiter.onBrushReady : undefined,
          onSampleReady: limiter ? limiter.onSampleReady : undefined,
          onProgress: function (p, text) { if (!shouldCancel()) setProgress(p * 0.95, text + '：' + displayName); },
          shouldCancel: shouldCancel
        }));
        if (shouldCancel()) return;
        setProgress(null);
        await restoreHsjResources(parsed);
        if (shouldCancel()) return;
        await adoptParsed(rec, null, parsed, displayName, sourceFile, shouldCancel);
        return;
      }
      // Photoshop 采样不需要图库。其余格式保留主线程图库引用，避免复制整库。
      const abrInput = /\.abr$/i.test(displayName) && BC.convert.detect(displayName, bytes) === 'abr';
      if (abrInput) {
        if (opts && opts.shapeResources) opts = Object.assign({}, opts, { shapeResources: undefined });
      } else if (state.shapeLib && (!opts || opts.shapeResources !== state.shapeLib)) {
        opts = Object.assign({}, opts || {}, { shapeResources: state.shapeLib });
      }
      const standaloneBuf = bytes && bytes.byteLength === bytes.buffer.byteLength;
      if (abrInput && standaloneBuf) {
        opts = Object.assign({}, opts || {}, { ownsAbrInput: true });
      }
      const big = bytes && bytes.length > 8 * 1024 * 1024;
      // 独立文件可移交输入所有权给 Worker 零拷贝解析；失败才重读 File，ZIP 内的共享视图不能移交。
      const transferInput = sourceFile instanceof Blob && standaloneBuf;
      const useWorker = !(opts && opts.shapeResources) && big && (transferInput || bytes.length <= 256 * 1024 * 1024) &&
        window.Worker && !workerBroken && /^https?:/.test(location.protocol);
      if (useWorker) {
        let activeJobId = null;
        try {
          setProgress(0, '后台解析：' + displayName);
          if (rec.parsing) {
            state.cancelImportWorker = () => activeJobId !== null
              ? cancelWorkerJob(activeJobId, '已停止本次导入')
              : cancelAllWorkerJobs('已停止本次导入');
          }
          const parsed = await parseViaWorker(displayName, bytes, opts, function (p, stage) {
            if (!shouldCancel()) setProgress(p * 0.95, (stage || '后台解析') + '：' + displayName);
          }, onPreview, transferInput, function (id) { activeJobId = id; });
          if (shouldCancel()) return;
          setProgress(null);
          await restoreHsjResources(parsed);
          if (shouldCancel()) return;
          await adoptParsed(rec, bytes, parsed, displayName, sourceFile, shouldCancel);
          return;
        } catch (e) {
          if (rec.parsing) state.cancelImportWorker = null;
          if (shouldCancel()) return;
          if (e && e.workerParseError) throw e;
          clearLivePreview(rec);
          if (transferInput && !bytes.byteLength) {
            bytes = await readFileBytes(sourceFile, { shouldCancel: shouldCancel });
            if (shouldCancel()) return;
          }
          // #266：以前这里静默回退，用户盯着「后台解析」几分钟后界面又冻结却不知道发生了什么。
          pushLog('WORKER 回退：' + (e && e.message ? e.message : e));
          toast('后台解析未能完成，已改为主线程重新解析（大文件会短暂卡顿）：' + friendlyError(e && e.message ? e.message : e), 9000);
        } finally {
          if (rec.parsing) state.cancelImportWorker = null;
        }
        setProgress(null);
      }
      // 压缩后的 brushset 即使不到 8MB，也可能有许多高分辨率笔尖。
      // .brushlibrary 也可能来自 Painter；仅按 ZIP 目录识别到 Procreate 才走分块解析。
      if ((big || /\.(?:bru|abr|brush|brushset)$/i.test(displayName) ||
          (/\.brushlibrary$/i.test(displayName) && BC.convert.detect(displayName, bytes) === 'procreate')) && BC.convert.parseFileAsync) {
        const parsed = await BC.convert.parseFileAsync(displayName, bytes, Object.assign({}, opts, {
          onPreview: onPreview,
          onProgress: function (p, text) { if (!shouldCancel()) setProgress(p * 0.95, text + '：' + displayName); },
          shouldCancel: shouldCancel
        }));
        if (shouldCancel()) return;
        setProgress(null);
        await restoreHsjResources(parsed);
        if (shouldCancel()) return;
        await adoptParsed(rec, bytes, parsed, displayName, sourceFile, shouldCancel);
      } else {
        const parsed = BC.convert.parseFile(displayName, bytes, opts);
        await restoreHsjResources(parsed);
        if (shouldCancel()) return;
        await adoptParsed(rec, bytes, parsed, displayName, sourceFile, shouldCancel);
      }
    } catch (e) {
      if (shouldCancel()) return;
      setProgress(null);
      rec.error = friendlyError(e.message);
    } finally {
      clearLivePreview(rec);
    }
  }

  /* Expand a zip into one record per brush file found inside. */
  async function addZip(name, bytes, depth, batchToken, outerDir) {
    depth = depth || 0;
    /* 第201轮（第189轮审查 P2-#19）：记下进入时的导入批次。用户中途点「清空」/停止导入会让 importToken 变，
       以前这里的循环不看它，后面的条目照样 makeRecord 进清空后的新列表。
       R202-04：批次由 addFiles 在读盘前就取好并传进来——清空若发生在「读盘」这个 await 里，
       这里再读 state.importToken 会拿到清空后的新 token，等于把旧文件认成新批次。
       未传 batchToken 的调用方（旧入口/测试）仍按进入时的 token 处理。 */
    const token = batchToken === undefined ? state.importToken : batchToken;
    let res;
    try {
      res = BC.convert.expandArchive(name, bytes, depth);
    } catch (e) {
      if (token !== state.importToken) return 0; // 清空后不再给旧批次建错误卡片
      const rec = makeRecord(name, bytes);
      // #267：全站错误都走 friendlyError，唯独 ZIP 把裸英文丢给用户
      rec.error = friendlyError(e && e.message ? e.message : e) || '压缩包解析失败';
      rec.kindLabel = '压缩包';
      render(rec);
      return 0;
    }
    let added = 0;
    let shownArchiveWarnings = false;
    for (const inner of res.files) {
      if (token !== state.importToken) break;
      // 只采集实际成员目录；外层 ZIP 名不是分组。嵌套压缩包按包名作为一层。
      const parts = String(inner.name).replace(/\\/g, '/').replace(/\.zip \/ /gi, '/').split('/');
      const leaf = parts.pop();
      const relDir = [outerDir].concat(parts).filter(Boolean).join('/');
      const rec = makeRecord(name + ' / ' + inner.name, inner.bytes, relDir);
      rec.archiveScope = inner.archiveScope;
      if (parts.some(Boolean)) rec.hasSourceSubfolders = true;
      const innerOpts = inner.decrypted || inner.abrCompanionPatterns || inner.gimpTool
        ? { gimpTool: inner.gimpTool, decrypted: inner.decrypted, abrCompanionPatterns: inner.abrCompanionPatterns } : null;
      // 大文件会走 Worker/异步分块解析：必须 await 后重新 render，否则卡片停在「解析中」
      // 且首次导入时转换按钮一直禁用。
      rec.parsing = true;
      render(rec);
      await parseRecord(rec, leaf, inner.bytes, innerOpts);
      if (token !== state.importToken) break;
      rec.parsing = false;
      rec.fromZip = name;
      // Reports about a whole ZIP belong on one readable member, not in the failure count.
      if (!shownArchiveWarnings && res.warnings?.length && rec.brushes?.length) {
        rec.warnings = [...new Set(res.warnings.concat(rec.warnings || []))];
        shownArchiveWarnings = true;
      }
      added++;
      render(rec);
      await sleep(0);
    }
    // 可读笔刷仍加入队列；校验失败或不能解开的成员用原有错误卡片单独列明。
    const failures = res.failed || [];
    for (const item of failures.slice(0, 24)) {
      if (token !== state.importToken) break;
      const rec = makeRecord(name + ' / ' + item.name, null);
      rec.kindLabel = '压缩包成员';
      rec.error = friendlyError(item.error) || '无法读取此成员';
      render(rec);
    }
    if (token === state.importToken && failures.length > 24) {
      const rec = makeRecord(name, null);
      rec.kindLabel = '压缩包';
      rec.error = '另有 ' + (failures.length - 24) + ' 个成员无法读取，建议分包后重试。';
      render(rec);
    }
    if (token === state.importToken && failures.length && typeof toast === 'function') {
      toast(failures.length + ' 个压缩包成员未读取，已列在文件列表', 6000);
    }
    if (!added && !failures.length && token === state.importToken) {
      const rec = makeRecord(name, bytes);
      rec.kindLabel = '压缩包';
      rec.error = (res.warnings && res.warnings[0]) || '压缩包里没有可识别的笔刷文件';
      render(rec);
    }
    return added;
  }

  function reconcileCompanionPatterns() {
    if (!BC.convert || typeof BC.convert.matchCompanionPatterns !== 'function') return null;
    const abrRecs = state.files.filter(function (r) { return r && r.kind === 'abr' && Array.isArray(r.brushes) && r.brushes.length; });
    const patRecs = state.files.filter(function (r) { return r && r.kind === 'pat' && r.bytes; });
    if (!abrRecs.length || !patRecs.length) return null;
    // 按相对目录分组匹配，保证 ZIP/文件夹导入时不跨子目录误借同名或同 ID 纹理；散文件同属根目录 '' 正常匹配
    const scopes = new Map();
    const dirKey = function (r) {
      if (!scopes.has(r.archiveScope)) scopes.set(r.archiveScope, scopes.size);
      return scopes.get(r.archiveScope) + '/' + String(r.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
    };
    const abrByDir = new Map(), patByDir = new Map();
    abrRecs.forEach(function (r) { const k = dirKey(r); if (!abrByDir.has(k)) abrByDir.set(k, []); abrByDir.get(k).push(r); });
    patRecs.forEach(function (r) { const k = dirKey(r); if (!patByDir.has(k)) patByDir.set(k, []); patByDir.get(k).push(r); });
    let totalMatched = 0, totalLinked = 0;
    const allMatchedPats = [];
    abrByDir.forEach(function (abrs, k) {
      const pats = patByDir.get(k);
      if (!pats || !pats.length) return;
      // 同次检查的标记和数量都相同才可复用。删除有冲突的 PAT 后，
      // 即使只是追加其他格式，也要重新检查剩下的配套图案。
      const prev = abrs[0]._patBatch;
      if (prev && prev.dir === k && prev.abrCount === abrs.length && prev.patCount === pats.length &&
          abrs.every(ar => ar._patBatch === prev) && pats.every(pr => pr._patBatch === prev)) return;
      const r = BC.convert.matchCompanionPatterns(abrs, pats);
      const batch = {dir:k, abrCount:abrs.length, patCount:pats.length};
      abrs.forEach(ar => { ar._patBatch = batch; });
      pats.forEach(pr => { pr._patBatch = batch; });
      if (!r || (!r.matchedBrushes && !r.linkedBrushes)) return;
      totalMatched += r.matchedBrushes || 0;
      totalLinked += r.linkedBrushes || 0;
      (r.matchedPats || []).forEach(function (pr) { if (allMatchedPats.indexOf(pr) < 0) allMatchedPats.push(pr); });
    });
    if (!totalMatched && !totalLinked) return { matchedBrushes: 0, linkedBrushes: 0, matchedPats: [] };
    let newlyPairedPats = 0;
    allMatchedPats.forEach(function (pr) {
      if (!pr._autoPairedToAbr) {
        pr._autoPairedToAbr = true;
        newlyPairedPats++;
        if (Array.isArray(pr.brushes)) {
          pr.brushes.forEach(function (b) { if (b) b.enabled = false; });
        }
        pr.warnings = pr.warnings || [];
        const note = '已自动匹配到 ABR 纹理（默认不单独导出，如需当作笔尖可手动勾选）。';
        if (pr.warnings.indexOf(note) < 0) pr.warnings.unshift(note);
      }
    });
    if (totalMatched > 0 || newlyPairedPats > 0) {
      // 把已自动匹配变灰的配套 PAT 沉到列表底部，让真正待导出的 ABR 笔刷组留在最前面
      state.files.sort(function (a, b) {
        const ap = a && a._autoPairedToAbr ? 1 : 0;
        const bp = b && b._autoPairedToAbr ? 1 : 0;
        return ap - bp;
      });
      render();
      syncSelectionUI();
      const count = totalMatched || totalLinked;
      toast('已自动将配套 PAT 纹理匹配到 ' + count + ' 支 ABR 笔刷', 5000);
    }
    return { matchedBrushes: totalMatched, linkedBrushes: totalLinked, matchedPats: allMatchedPats };
  }

  async function addFiles(fileList) {
    /* 两种输入：拖文件夹走 {file, relDir}；<input webkitdirectory> 用 webkitRelativePath */
    const arr = Array.from(fileList || []).map(function (x) {
      if (x && x.file) return { file: x.file, relDir: x.relDir || '' };
      const rel = (x && x.webkitRelativePath) || '';
      const cut = rel.lastIndexOf('/');
      return { file: x, relDir: cut > 0 ? rel.slice(0, cut) : '' };
    }).filter(function (x) { return x.file; });
    if (!arr.length) return;
    // #262 导入中再拖/再选：不静默失败，也不允许两批交错塞卡片
    if (isImporting() || isBusy()) { toast(isBusy() ? '正在转换，完成后再添加文件' : '正在导入上一个文件，稍等'); return; }
    const token = ++state.importToken;
    state.importing++;
    updateConvertButton();
    try {
    // 散装多文件拆包自动合并（如 Procreate 散装解包、SAI2 散装 .ini+.bmp、Krita 散装 .kpp+.pat/.gbr）
    let workList = arr.map(function (it) { return { file: it.file, name: it.file.name, relDir: it.relDir || '', bytes: null }; });
    const hasSplitCandidates = workList.length >= 2 && workList.some(function (it) {
      return /(?:^|\/)(?:brush\.archive|toolnrm)|\.(?:ini|bmp|kpp|gtp)$/i.test((it.relDir ? it.relDir + '/' : '') + it.name);
    });
    if (hasSplitCandidates && BC.convert && typeof BC.convert.mergeLooseSplitFiles === 'function') {
      const splitMatcher = /(?:^|\/)(?:brush\.archive|toolnrm|(?:shape|grain|thumbnail)\.(?:png|jpe?g))|\.(?:ini|bmp|kpp|gtp|pat|gbr|gih|png)$/i;
      const isSplitCandidate = function (it) {
        const base = String(it.name || '').toLowerCase();
        if (!base || base.startsWith('.') || base === 'desktop.ini' || base === 'thumbs.db') return false;
        if (it.file && typeof it.file.size === 'number' && it.file.size > 32 * 1024 * 1024) return false;
        return splitMatcher.test((it.relDir ? it.relDir + '/' : '') + it.name);
      };
      const candidateItems = workList.filter(isSplitCandidate);
      const totalLooseSize = candidateItems.reduce(function (s, it) { return s + (it.file && it.file.size ? it.file.size : 0); }, 0);
      if (candidateItems.length >= 2 && totalLooseSize <= 256 * 1024 * 1024) {
        const loaded = [];
        for (const it of workList) {
          if (token !== state.importToken) break;
          if (!isSplitCandidate(it)) {
            loaded.push({ file: it.file, name: it.name, relDir: it.relDir, bytes: null });
            continue;
          }
          const b = await readFileBytes(it.file, { shouldCancel: () => token !== state.importToken }).catch(function () { return null; });
          loaded.push({ file: it.file, name: it.name, relDir: it.relDir, bytes: b });
        }
        if (token === state.importToken) {
          const merged = BC.convert.mergeLooseSplitFiles(loaded);
          workList = merged.items;
          if (merged.mergedNotes && merged.mergedNotes.length) toast(merged.mergedNotes.join('；'), 5000);
        }
      }
    }
    const shouldCancelImport = function () { return token !== state.importToken; };
    for (const item of workList) {
      const f = item.file || { name: item.name, path: null };
      // #262 用户点了「清空」/单卡✕：token 变了就停手，不再往新列表里 push
      if (token !== state.importToken) break;
      let rec = null;
      let streamNotified = false;
      try {
        // 大文件（>64MB，含 >1GB 超大包）：优先用 Blob.slice() 流式按需读取，不一次性把整文件塞进 Uint8Array
        if (!item.bytes && f && typeof f.size === 'number' && f.size > STREAM_BLOB_THRESHOLD &&
            typeof f.slice === 'function' && BC.util && typeof BC.util.readBlobSlice === 'function') {
          const sizeText = typeof fmtSize === 'function' ? fmtSize(f.size) : (Math.round(f.size / 1048576) + ' MB');
          if (f.size > 150 * 1024 * 1024) {
            window.__brushLogs = window.__brushLogs || [];
            window.__brushLogs.push(new Date().toISOString() + ' 流式导入大文件 ' + f.name + ' ' + sizeText);
            toast('正在流式读取大文件（' + sizeText + '），请稍候…', 5000);
            streamNotified = true;
          }
          const probe = await probeBlobKind(f);
          if (token !== state.importToken) break;
          if (probe.isZip && BC.zip && typeof BC.zip.readBlob === 'function') {
            setProgress(null, '读取压缩包目录：' + f.name + '（' + sizeText + '）');
            await sleep(0);
            if (token !== state.importToken) break;
            let entries = null;
            try {
              entries = await BC.zip.readBlob(f);
            } catch (e) {
              if (token !== state.importToken) break;
              rec = makeRecord(f.name, null, item.relDir);
              rec.sizeBytes = f.size;
              rec.kindLabel = '压缩包';
              rec.error = friendlyError(e && e.message ? e.message : e) || '压缩包解析失败';
              render(rec);
              setProgress(null);
              continue;
            }
            if (token !== state.importToken) break;
            const zipKind = BC.convert && typeof BC.convert.detectZipBlob === 'function'
              ? await BC.convert.detectZipBlob(f.name, entries) : null;
            if (token !== state.importToken) break;
            if (!zipKind) {
              try {
                await addZipBlob(f.name, f, entries, 0, token, item.relDir);
                setProgress(null);
              } catch (e) {
                if (token !== state.importToken) break;
                rec = makeRecord(f.name, null, item.relDir);
                rec.sizeBytes = f.size;
                rec.kindLabel = '压缩包';
                rec.error = friendlyError(e && e.message ? e.message : e) || '压缩包解析失败';
                render(rec);
                setProgress(null);
              }
              continue;
            }
            if (zipKind === 'procreate' && BC.convert && typeof BC.convert.parseBlobAsync === 'function') {
              rec = makeRecord(f.name, null, item.relDir);
              rec.sizeBytes = f.size;
              rec.parsing = true;
              render(rec);
              await sleep(0);
              if (token !== state.importToken) break;
              const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
              setProgress(0, '流式解析：' + f.name + '（' + sizeText + '）');
              await parseBlobRecord(rec, f.name, f, 'procreate', null, entries);
              if (token !== state.importToken) break;
              rec.parsing = false;
              rec.parseMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
              setProgress(null);
              render(rec);
              await sleep(0);
              continue;
            }
            // 非 Procreate 的特种 ZIP（如 Krita/SAI2/MTD/Painter）：回退整包读取前先释放目录与进度条
            entries = null;
            setProgress(null);
          } else if ((probe.kind === 'abr' || probe.kind === 'bru') &&
              BC.convert && typeof BC.convert.parseBlobAsync === 'function') {
            rec = makeRecord(f.name, null, item.relDir);
            rec.sizeBytes = f.size;
            rec.parsing = true;
            render(rec);
            await sleep(0);
            if (token !== state.importToken) break;
            const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
            setProgress(0, '流式解析：' + f.name + '（' + sizeText + '）');
            await parseBlobRecord(rec, f.name, f, probe.kind, null, null);
            if (token !== state.importToken) break;
            rec.parsing = false;
            rec.parseMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
            setProgress(null);
            render(rec);
            await sleep(0);
            continue;
          }
        }
        const preloadedBytes = item.bytes;
        item.bytes = null;
        const bytes = preloadedBytes || await readFileBytes(f, { shouldCancel: shouldCancelImport }).catch(function (e) {
          if (e && /已停止本次导入/.test(e.message)) return null;
          if (e && /out of memory|allocation failed|Array buffer allocation/i.test(e.message)) throw e;
          return null;
        });
        /* R202-04：读盘是外层第一个异步边界。清空可能就发生在这次等待里，
           那时 importToken 已经变了，后面再建卡/再展开 ZIP 都会把旧文件塞进新列表。 */
        if (token !== state.importToken) break;
        if (!bytes) {
          rec = makeRecord(f.name, null, item.relDir);
          rec.error = '读取文件失败';
          render(rec);
          continue;
        }
        const mb = Math.round(bytes.length / 1048576);
        if (bytes.length > 1024 * 1024 * 1024) toast('该单文件超过 1GB，网页版可能内存紧张；若失败可改用桌面版或调低笔尖最大边长', 8000);
        if (bytes.length > 150 * 1024 * 1024 && !streamNotified) {
          window.__brushLogs = window.__brushLogs || [];
          window.__brushLogs.push(new Date().toISOString() + ' 大文件 ' + f.name + ' ' + mb + 'MB');
          toast('文件较大（' + mb + 'MB）：正在读取与解析，大文件可能需要 1~2 分钟', 5000);
        }
        let kind = null;
        try {
          kind = BC.convert.detect(f.name, bytes);
        } catch (e) {
          kind = null;
        }
        let opts = item.gimpTool ? {gimpTool:item.gimpTool} : null;
        if (kind === 'sut' && f.path && window.BrushDesktop && window.BrushDesktop.sutDecrypted) {
          try {
            const dec = await window.BrushDesktop.sutDecrypted(f.path);
            if (dec && dec.json) opts = { decrypted: dec };
          } catch (e) { /* fall back to plain .sut */ }
        }
        if (!kind && BC.zip.isZip(bytes)) {
          try {
            setProgress(null, '解压中：' + f.name + (mb > 100 ? '（大压缩包请稍候…）' : ''));
            await sleep(0);
            if (token !== state.importToken) break;
            await addZip(f.name, bytes, 0, token, item.relDir);
            setProgress(null);
          } catch (e) {
            setProgress(null);
            if (token !== state.importToken) break;
            rec = makeRecord(f.name, null, item.relDir);
            rec.error = friendlyError(e.message) || '压缩包解析失败';
            render(rec);
          }
          continue;
        }
        // 先建卡片再解析：大文件解析要一会儿，界面能立刻看到进度
        if (token !== state.importToken) break; // SUT 解密等异步边界之后也要复核批次
        rec = makeRecord(f.name, null, item.relDir);
        rec.sizeBytes = bytes.length;
        rec.parsing = true;
        render(rec);
        await sleep(0);
        if (token !== state.importToken) break;
        if (!kind) {
          rec.parsing = false;
          rec.error = '无法识别的文件格式（支持 .abr/.tpl/.bru/.brush/.brushset/.sut/.mtd/.gobrush/.gbr/.gih/.gdyn/.bs/.myb/.prbr/.kpp/.bundle/.brushcategory、toolnrm 等，或包含笔刷的 ZIP）';
          render(rec);
          continue;
        }
        const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        setProgress(null, '解析中：' + f.name + (mb > 100 ? '（大文件，请稍候…）' : ''));
        await sleep(0);
        if (token !== state.importToken) break;
        if (kind === 'abr' || kind === 'procreate' || kind === 'bru') await parseRecord(rec, f.name, bytes, opts, f);
        else await parseRecord(rec, f.name, bytes, opts);
        if (token !== state.importToken) break;
        rec.parsing = false;
        rec.parseMs = Math.max(1, Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0));
        setProgress(null);
        render(rec);
        await sleep(0);
      } catch (e) {
        if (token !== state.importToken) break;
        if (!rec) {
          try { rec = makeRecord(f.name, null); } catch (e2) { rec = null; }
        }
        if (rec) {
          rec.parsing = false;
          rec.error = friendlyError(e && e.message ? e.message : String(e));
          render(rec);
        }
        setProgress(null);
        toast('导入失败：' + (e && e.message ? e.message : e), 6000);
      } finally {
        item.bytes = null;
      }
    }
    if (token === state.importToken) reconcileCompanionPatterns();
    } finally {
      state.importing = Math.max(0, state.importing - 1);
      if (token === state.importToken) setProgress(null);
      updateConvertButton();
    }
  }

  /* ---------------- 大文件流式导入（>64MB，支持 >1GB 文件不整包读入内存） ---------------- */
  const STREAM_BLOB_THRESHOLD = 64 * 1024 * 1024;
  const STREAM_SKIP_NON_BRUSH_EXT = /\.(?:mp4|mov|avi|mkv|wmv|flv|webm|m4v|mp3|wav|flac|aac|ogg|m4a|pdf|docx?|xlsx?|pptx?|txt|md|rtf|url|lnk|html?|css|js|exe|dmg|pkg|apk|ipa|psd|psb|clip|procreate|sai2?|afdesign|afphoto|ai|eps|svg|jpe?g|webp|gif|tiff?|heic|avif|ico|ttf|otf|woff2?)$/i;

  async function probeBlobKind(blob) {
    const head = await BC.util.readBlobSlice(blob, 0, Math.min(16, blob.size));
    if (BC.zip && BC.zip.isZip(head)) return { isZip: true, kind: null };
    if (BC.bru && typeof BC.bru.isBru === 'function' && BC.bru.isBru(head)) return { isZip: false, kind: 'bru' };
    if (BC.abr && typeof BC.abr.isAbr === 'function' && BC.abr.isAbr(head)) return { isZip: false, kind: 'abr' };
    const lower = String(blob.name || '').toLowerCase();
    if (lower.endsWith('.abr') && head.length >= 4) return { isZip: false, kind: 'abr' };
    if (lower.endsWith('.bru') && head.length >= 6) return { isZip: false, kind: 'bru' };
    return { isZip: false, kind: null };
  }

  function createStreamingTipLimiter(fileSize) {
    const baseCap = typeof parsedTipLimit === 'function' ? parsedTipLimit() : 2048;
    const images = createImportImageBudget();
    let autoCapped = false;
    const resized = new WeakMap();
    const countImageBytes = images.count;

    function currentCap() {
      if (fileSize > 512 * 1024 * 1024 && images.reached() && baseCap > 512) {
        autoCapped = true;
        return 512;
      }
      return baseCap;
    }

    function shrinkRgbaTip(t) {
      if (!t || !t.rgba || !t.w || !t.h) return t;
      if (resized.has(t)) return resized.get(t);
      const cap = currentCap();
      const side = Math.max(t.w, t.h);
      if (side <= cap) {
        countImageBytes(t, t.rgba.byteLength || (t.w * t.h * 4));
        return t;
      }
      const k = cap / side;
      const nw = Math.max(1, Math.round(t.w * k)), nh = Math.max(1, Math.round(t.h * k));
      try {
        const rgba = BC.png.resize(t.rgba, t.w, t.h, nw, nh);
        const small = { w: nw, h: nh, rgba: rgba };
        resized.set(t, small);
        countImageBytes(small, rgba.byteLength);
        return small;
      } catch (e) {
        countImageBytes(t, t.rgba.byteLength || (t.w * t.h * 4));
        return t;
      }
    }

    function onSampleReady(t) {
      if (!t || !t.data || !t.w || !t.h) return t;
      if (resized.has(t)) return resized.get(t);
      const cap = currentCap();
      const side = Math.max(t.w, t.h);
      if (side <= cap) {
        countImageBytes(t, t.data.byteLength || (t.w * t.h));
        return t;
      }
      const k = cap / side;
      const nw = Math.max(1, Math.round(t.w * k)), nh = Math.max(1, Math.round(t.h * k));
      try {
        const gray8 = BC.util.tipGray8(t);
        if (gray8 && typeof BC.util.resizeGray8 === 'function') {
          const data = BC.util.resizeGray8(gray8, t.w, t.h, nw, nh);
          const small = { w: nw, h: nh, bpp: 1, data: data, _importTipLimit: cap };
          resized.set(t, small);
          countImageBytes(small, data.byteLength);
          return small;
        }
      } catch (e) { /* keep original */ }
      countImageBytes(t, t.data.byteLength || (t.w * t.h));
      return t;
    }

    function onBrushReady(b, warnings) {
      if (!b) return;
      const capBefore = currentCap();
      const srcTip = b.tip, srcDual = b.dualTip;
      b.tip = shrinkRgbaTip(srcTip);
      b.dualTip = shrinkRgbaTip(srcDual);
      if (b.dualSubBrush) {
        if (b.dualSubBrush.tip) b.dualSubBrush.tip = shrinkRgbaTip(b.dualSubBrush.tip);
      }
      if (b.dualBrush) {
        if (b.dualBrush.tip) b.dualBrush.tip = shrinkRgbaTip(b.dualBrush.tip);
      }
      images.apply(b, warnings);
      if (b.tip !== srcTip || (b.dualOn && b.dualTip !== srcDual)) {
        b._importTipLimit = Math.min(capBefore, b._importTipLimit || capBefore);
      }
      if (b.embeddedTips && b.embeddedTips.length) {
        b.embeddedTips = b.embeddedTips.map(function (t) {
          const small = t?.isSubGrain ? images.grain(t, warnings) : shrinkRgbaTip(t);
          if (small !== t && t.raw) small.raw = t.raw;
          if (small !== t && t.isSubGrain) small.isSubGrain = true;
          return small;
        });
      }
      if (autoCapped && Array.isArray(warnings)) {
        const note = '文件体积较大，为防止内存溢出，部分后续高分辨率笔尖已按 512px 自动整理；如需原图请分批或调小单次导入体积。';
        if (warnings.indexOf(note) < 0) warnings.push(note);
      }
    }

    return { onBrushReady, onSampleReady };
  }

  async function parseBlobRecord(rec, displayName, blob, kind, opts, entries) {
    const importToken = state.importToken;
    const shouldCancel = function () { return importToken !== state.importToken; };
    const onPreview = rec.parsing ? function (brush, index, count) {
      if (!shouldCancel() && typeof addLivePreview === 'function') addLivePreview(rec, brush, index, count);
    } : undefined;
    try {
      if (kind !== 'abr' && state.shapeLib && (!opts || opts.shapeResources !== state.shapeLib)) {
        opts = Object.assign({}, opts || {}, { shapeResources: state.shapeLib });
      }
      const limiter = createStreamingTipLimiter(blob.size);
      const parsed = await BC.convert.parseBlobAsync(displayName, blob, kind, Object.assign({}, opts, {
        entries: entries || undefined,
        onPreview: onPreview,
        onBrushReady: limiter.onBrushReady,
        onSampleReady: limiter.onSampleReady,
        onProgress: function (p, text) { if (!shouldCancel()) setProgress(p * 0.95, (text || '流式解析') + '：' + displayName); },
        shouldCancel: shouldCancel
      }));
      if (shouldCancel()) return;
      setProgress(null);
      if (typeof restoreHsjResources === 'function') await restoreHsjResources(parsed);
      if (shouldCancel()) return;
      await adoptParsed(rec, null, parsed, displayName, blob, shouldCancel);
    } catch (e) {
      if (shouldCancel()) return;
      setProgress(null);
      rec.error = friendlyError(e && e.message ? e.message : String(e));
    } finally {
      if (typeof clearLivePreview === 'function') clearLivePreview(rec);
    }
  }

  async function addZipBlob(name, blob, entries, depth, batchToken, outerDir) {
    depth = depth || 0;
    const token = batchToken === undefined ? state.importToken : batchToken;
    if (depth > 3) {
      const rec = makeRecord(name, null, outerDir);
      rec.kindLabel = '压缩包';
      rec.error = '压缩包嵌套过深，已停止: ' + name;
      render(rec);
      return 0;
    }
    if (entries.length > 20000) {
      const rec = makeRecord(name, null, outerDir);
      rec.kindLabel = '压缩包';
      rec.error = '压缩包条目过多';
      render(rec);
      return 0;
    }
    const archiveScope = {};
    const failed = [];
    const skipped = [];
    const warnings = [];
    let added = 0;
    let firstReadableRec = null;

    function bytesToB64(u8) {
      if (typeof Buffer !== 'undefined') return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength).toString('base64');
      let bin = '';
      for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
      return btoa(bin);
    }

    // 预扫 CSP 解密侧车（仅按需读取 .params.json，tips/*.png 延后按引用读取）与 GIMP .gtp
    const gimpToolsByDir = new Map();
    const decryptedGroups = new Map();
    const invalidSidecars = new Set();
    const sutEntriesMeta = [];
    for (const entry of entries) {
      if (token !== state.importToken) return added;
      if (entry.dir) continue;
      const norm = entry.name.replace(/\\/g, '/');
      const lower = norm.toLowerCase();
      const parts = lower.split('/');
      const base = parts.pop();
      if (parts.includes('__macosx') || lower.endsWith('.ds_store') || !base || base.startsWith('.')) continue;
      if (lower.endsWith('.gtp') && entry.size <= 2 * 1024 * 1024) {
        try {
          const dir = parts.join('/');
          const stem = base.slice(0, -4);
          const key = dir + '\0' + stem;
          const bytes = await entry.readData();
          gimpToolsByDir.set(key, gimpToolsByDir.has(key) ? null : bytes);
        } catch (e) { failed.push({ name: entry.name, error: e.message || String(e) }); }
        continue;
      }
      if (/\.params\.json$/i.test(norm) && entry.size <= 8 * 1024 * 1024) {
        const origParts = norm.split('/');
        const idx = origParts.lastIndexOf('_decrypted');
        if (idx >= 0 && origParts[idx + 1] && idx + 2 < origParts.length) {
          const groupRoot = origParts.slice(0, idx + 2).join('/');
          try {
            const jsonBytes = await entry.readData();
            const meta = JSON.parse(BC.util.utf8Decode(jsonBytes));
            if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('CSP 配套参数不是有效的对象');
            const leaf = origParts[idx + 1];
            const metaSut = typeof meta.sut === 'string' ? meta.sut.replace(/\\/g, '/').split('/').pop().toLowerCase() : '';
            const names = new Set([leaf.toLowerCase()]);
            if (/\.sut$/.test(metaSut)) names.add(metaSut.slice(0, -4));
            decryptedGroups.set(groupRoot, {
              jsonBytes: jsonBytes, entriesByRel: new Map(), meta: meta,
              directory: origParts.slice(0, idx).join('/'), leaf: leaf, names: names
            });
          } catch (e) {
            invalidSidecars.add(entry);
            failed.push({ name: entry.name, error: e && e.message ? e.message : String(e) });
          }
          continue;
        }
      }
      if (lower.endsWith('.sut')) {
        const origParts = norm.split('/');
        const leaf = origParts.pop();
        sutEntriesMeta.push({ entry: entry, directory: origParts.join('/'), base: leaf.toLowerCase().replace(/\.sut$/, '') });
      }
    }
    if (decryptedGroups.size) {
      for (const entry of entries) {
        if (entry.dir) continue;
        const norm = entry.name.replace(/\\/g, '/');
        for (const [groupRoot, grp] of decryptedGroups) {
          if (!norm.startsWith(groupRoot + '/')) continue;
          grp.entriesByRel.set(norm.slice(groupRoot.length + 1), entry);
          break;
        }
      }
    }
    const decryptedBySutEntry = new Map();
    const usedDecryptedGroups = new Set();
    function bindDecryptedGroups(sameDirectory) {
      const key = (directory, nm) => (sameDirectory ? directory + '\0' : '') + nm;
      const sutCounts = new Map(), byKey = new Map();
      for (const info of sutEntriesMeta) {
        if (decryptedBySutEntry.has(info.entry)) continue;
        const k = key(info.directory, info.base);
        sutCounts.set(k, (sutCounts.get(k) || 0) + 1);
      }
      for (const group of decryptedGroups.values()) {
        if (usedDecryptedGroups.has(group)) continue;
        for (const nm of group.names) {
          const k = key(group.directory, nm);
          if (byKey.has(k)) byKey.set(k, null);
          else byKey.set(k, group);
        }
      }
      let ambiguous = false;
      for (const info of sutEntriesMeta) {
        if (decryptedBySutEntry.has(info.entry)) continue;
        const k = key(info.directory, info.base), group = byKey.get(k);
        if (group === undefined) continue;
        if (!group || [...group.names].reduce((n, nm) => n + (sutCounts.get(key(group.directory, nm)) || 0), 0) !== 1) {
          ambiguous = true;
          continue;
        }
        decryptedBySutEntry.set(info.entry, group);
        usedDecryptedGroups.add(group);
      }
      return ambiguous;
    }
    if (decryptedGroups.size) {
      bindDecryptedGroups(true);
      if (bindDecryptedGroups(false)) {
        warnings.push('压缩包里的同名 CSP 笔刷和配套素材无法唯一对应，已分开载入，没有猜测配对。');
      }
    }
    async function loadDecryptedPayload(grp) {
      const mats = Array.isArray(grp.meta.materials) ? grp.meta.materials : [];
      const tips = [], loaded = new Map();
      grp.warnings = [];
      for (const m of mats) {
        if (token !== state.importToken) return null;
        const prev = m && m.previews && m.previews[0];
        if (!prev || !prev.file) { tips.push(null); continue; }
        const rel = String(prev.file).replace(/\\/g, '/').replace(/^\/+/, '');
        if (!loaded.has(rel)) {
          const hit = grp.entriesByRel.get(rel);
          let image = null;
          if (!hit) grp.warnings.push('找不到 CSP 配套笔尖：' + rel);
          else {
            try { image = bytesToB64(await hit.readData()); }
            catch (e) { grp.warnings.push('CSP 配套笔尖解压失败（' + hit.name + '）：' + (e && e.message || e)); }
          }
          loaded.set(rel,image);
        }
        tips.push(loaded.get(rel));
      }
      return {
        json: grp.jsonBytes,
        tips: tips,
        name: (typeof grp.meta.brush_name === 'string' ? grp.meta.brush_name.trim() : '') || grp.leaf
      };
    }

    const totalEntries = entries.length;
    for (let idx = 0; idx < totalEntries; idx++) {
      if (token !== state.importToken) break;
      const entry = entries[idx];
      if (entry.dir || invalidSidecars.has(entry)) continue;
      const normName = entry.name.replace(/\\/g, '/');
      const lower = normName.toLowerCase();
      const parts = lower.split('/');
      const base = parts.pop();
      if (parts.includes('__macosx') || lower.endsWith('.ds_store') || !base || base.startsWith('.')) continue;
      if (lower.endsWith('.gtp')) continue;
      // 属于 _decrypted/<name>/ 内部的文件归侧车消费，不作为独立笔刷或无关文件
      let inDecryptedGroup = false;
      if (decryptedGroups.size) {
        for (const groupRoot of decryptedGroups.keys()) {
          if (normName.startsWith(groupRoot + '/')) { inDecryptedGroup = true; break; }
        }
      }
      if (inDecryptedGroup) continue;
      // 流式模式下直接跳过明显非笔刷的无关大附件（如视频、文档、原画图片），避免无谓解压
      if (STREAM_SKIP_NON_BRUSH_EXT.test(base)) {
        skipped.push(entry.name);
        continue;
      }

      setProgress(idx / Math.max(1, totalEntries), '流式展开 ' + (idx + 1) + '/' + totalEntries + '：' + base);
      await sleep(0);
      if (token !== state.importToken) break;

      const origParts = normName.split('/');
      const leaf = origParts.pop();
      const relDir = [outerDir].concat(origParts).filter(Boolean).join('/');

      // Stored（无压缩）超大成员可直接零拷贝切子 Blob 接力流式解析/展开
      if (entry.size > STREAM_BLOB_THRESHOLD && entry.method === 0 && typeof entry.sliceBlob === 'function') {
        try {
          const subBlob = await entry.sliceBlob();
          if (token !== state.importToken) break;
          if (subBlob) {
            subBlob.name = leaf;
            const probe = await probeBlobKind(subBlob);
            if (token !== state.importToken) break;
            if (probe.isZip) {
              const subEntries = await BC.zip.readBlob(subBlob);
              const subKind = await BC.convert.detectZipBlob(leaf, subEntries);
              if (token !== state.importToken) break;
              if (!subKind) {
                const childDir = [relDir, leaf.replace(/\.zip$/i, '')].filter(Boolean).join('/');
                added += await addZipBlob(name + ' / ' + entry.name, subBlob, subEntries, depth + 1, token, childDir);
                continue;
              }
              if (subKind === 'procreate') {
                const rec = makeRecord(name + ' / ' + entry.name, null, relDir);
                rec.sizeBytes = entry.size;
                rec.archiveScope = archiveScope;
                if (origParts.some(Boolean)) rec.hasSourceSubfolders = true;
                rec.parsing = true;
                render(rec);
                await parseBlobRecord(rec, leaf, subBlob, 'procreate', null, subEntries);
                if (token !== state.importToken) break;
                rec.parsing = false;
                rec.fromZip = name;
                if (!firstReadableRec && rec.brushes && rec.brushes.length) firstReadableRec = rec;
                added++;
                render(rec);
                await sleep(0);
                continue;
              }
            } else if (probe.kind === 'abr' || probe.kind === 'bru') {
              const rec = makeRecord(name + ' / ' + entry.name, null, relDir);
              rec.sizeBytes = entry.size;
              rec.archiveScope = archiveScope;
              if (origParts.some(Boolean)) rec.hasSourceSubfolders = true;
              rec.parsing = true;
              render(rec);
              await parseBlobRecord(rec, leaf, subBlob, probe.kind, null, null);
              if (token !== state.importToken) break;
              rec.parsing = false;
              rec.fromZip = name;
              if (!firstReadableRec && rec.brushes && rec.brushes.length) firstReadableRec = rec;
              added++;
              render(rec);
              await sleep(0);
              continue;
            }
          }
        } catch (e) {
          failed.push({ name: entry.name, error: e && e.message ? e.message : String(e) });
          continue;
        }
      }

      let data;
      try {
        data = await entry.readData();
      } catch (e) {
        failed.push({ name: entry.name, error: e && e.message ? e.message : String(e) });
        continue;
      }
      if (token !== state.importToken) break;

      let kind = null;
      try { kind = BC.convert.detect(entry.name, data); } catch (e) { kind = null; }
      if (!kind && BC.zip.isZip(data)) {
        if (depth >= 3) {
          failed.push({ name: entry.name, error: '压缩包嵌套过深，未展开这个成员' });
          continue;
        }
        try {
          const childDir = [relDir, leaf.replace(/\.zip$/i, '')].filter(Boolean).join('/');
          if (data.length > STREAM_BLOB_THRESHOLD && typeof Blob !== 'undefined') {
            const subBlob = new Blob([data]);
            data = null;
            const subEntries = await BC.zip.readBlob(subBlob);
            added += await addZipBlob(name + ' / ' + entry.name, subBlob, subEntries, depth + 1, token, childDir);
          } else {
            added += await addZip(name + ' / ' + entry.name, data, depth + 1, token, childDir);
          }
        } catch (e) {
          failed.push({ name: entry.name, error: e && e.message ? e.message : String(e) });
        }
        continue;
      }
      if (!kind) {
        skipped.push(entry.name);
        continue;
      }

      // Deflate 解出的超大笔刷成员转 Blob 走流式限流解析，并立即释放原 Uint8Array
      if (data.length > STREAM_BLOB_THRESHOLD && (kind === 'procreate' || kind === 'abr' || kind === 'bru') &&
          typeof Blob !== 'undefined' && BC.convert && typeof BC.convert.parseBlobAsync === 'function') {
        const subBlob = new Blob([data]);
        subBlob.name = leaf;
        const sizeBytes = data.length;
        data = null;
        const rec = makeRecord(name + ' / ' + entry.name, null, relDir);
        rec.sizeBytes = sizeBytes;
        rec.archiveScope = archiveScope;
        if (origParts.some(Boolean)) rec.hasSourceSubfolders = true;
        rec.parsing = true;
        render(rec);
        await parseBlobRecord(rec, leaf, subBlob, kind, null, null);
        if (token !== state.importToken) break;
        rec.parsing = false;
        rec.fromZip = name;
        if (!firstReadableRec && rec.brushes && rec.brushes.length) firstReadableRec = rec;
        added++;
        render(rec);
        await sleep(0);
        continue;
      }

      const rec = makeRecord(name + ' / ' + entry.name, null, relDir);
      rec.sizeBytes = data.length;
      rec.archiveScope = archiveScope;
      if (origParts.some(Boolean)) rec.hasSourceSubfolders = true;
      const gtpKey = (kind === 'gbr' || kind === 'gih')
        ? parts.join('/') + '\0' + base.replace(/\.(?:gbr|gih)$/i, '') : '';
      const gimpTool = gtpKey ? gimpToolsByDir.get(gtpKey) : null;
      const decGrp = kind === 'sut' ? decryptedBySutEntry.get(entry) : null;
      const decrypted = decGrp ? await loadDecryptedPayload(decGrp) : null;
      if (token !== state.importToken) break;
      if (decGrp) rec.warnings = (rec.warnings || []).concat(decGrp.warnings);
      const innerOpts = (gimpTool || decrypted) ? { gimpTool: gimpTool || undefined, decrypted: decrypted || undefined } : null;
      rec.parsing = true;
      render(rec);
      await parseRecord(rec, leaf, data, innerOpts);
      data = null; // 解析完立即释放单成员字节
      if (token !== state.importToken) break;
      rec.parsing = false;
      rec.fromZip = name;
      if (!firstReadableRec && rec.brushes && rec.brushes.length) firstReadableRec = rec;
      added++;
      render(rec);
      await sleep(0);
    }

    // 未配对到 .sut 的孤立 _decrypted 侧车作为独立 CSP 解密笔刷载入（对齐 expandArchive）
    for (const [groupRoot, grp] of decryptedGroups) {
      if (token !== state.importToken) break;
      if (usedDecryptedGroups.has(grp)) continue;
      const payload = await loadDecryptedPayload(grp);
      if (token !== state.importToken) break;
      const leafName = (payload.name || 'csp') + '.params.json';
      const relDir = [outerDir, groupRoot].filter(Boolean).join('/');
      const rec = makeRecord(name + ' / ' + groupRoot + '/' + leafName, null, relDir);
      rec.sizeBytes = grp.jsonBytes.length;
      rec.warnings = (rec.warnings || []).concat(grp.warnings);
      rec.archiveScope = archiveScope;
      if (groupRoot) rec.hasSourceSubfolders = true;
      rec.parsing = true;
      render(rec);
      await parseRecord(rec, leafName, grp.jsonBytes, { decrypted: payload });
      if (token !== state.importToken) break;
      rec.parsing = false;
      rec.fromZip = name;
      if (!firstReadableRec && rec.brushes && rec.brushes.length) firstReadableRec = rec;
      added++;
      render(rec);
      await sleep(0);
    }

    for (const item of failed.slice(0, 24)) {
      if (token !== state.importToken) break;
      const rec = makeRecord(name + ' / ' + item.name, null);
      rec.kindLabel = '压缩包成员';
      rec.error = friendlyError(item.error) || '无法读取此成员';
      render(rec);
    }
    if (token === state.importToken && failed.length > 24) {
      const rec = makeRecord(name, null);
      rec.kindLabel = '压缩包';
      rec.error = '另有 ' + (failed.length - 24) + ' 个成员无法读取，建议分包后重试。';
      render(rec);
    }
    if (token === state.importToken && failed.length && typeof toast === 'function') {
      toast(failed.length + ' 个压缩包成员未读取，已列在文件列表', 6000);
    }
    if (token === state.importToken && skipped.length && added) {
      warnings.push('压缩包内 ' + skipped.length + ' 个不相关文件已忽略（' + skipped.slice(0, 3).join(', ') + (skipped.length > 3 ? '…' : '') + '）');
    }
    if (token === state.importToken && warnings.length && firstReadableRec) {
      firstReadableRec.warnings = Array.from(new Set(warnings.concat(firstReadableRec.warnings || [])));
      render(firstReadableRec);
    }
    if (!added && !failed.length && token === state.importToken) {
      const rec = makeRecord(name, null, outerDir);
      rec.sizeBytes = blob.size;
      rec.kindLabel = '压缩包';
      rec.error = warnings[0] || '压缩包里没有可识别的笔刷文件';
      render(rec);
    }
    return added;
  }

  /* ---------------- convert ---------------- */
  function canWriteNativeFolders(target) {
    if (target === 'abr') return BC.convert.abrGroupPrefixesSupported === true;
    return target === 'bru' && BC.convert.bruGroupPrefixesSupported === true &&
      typeof BC.convert.planBruGrouping === 'function';
  }

  // 原生 computedBrush 主笔由描述符定义，不需要采样图。只在 ABR 还原路径排除；
  // 缺失采样图、兼容重建和跨格式仍使用原有笔尖诊断。
  function abrTipAuditList(brushes, opts) {
    const nativeAbr = opts.mode === 'pack' && opts.textureMode === 'pattern' && opts.fidelity !== false;
    return nativeAbr ? brushes.filter(b => !(b && b.source === 'abr' && b._abrComputedMain &&
      b._rawPreset && !b._rawSample && !b.tip)) : brushes;
  }

  function importTipResolutionNotice(brushes, limit) {
    return brushes.some(b => b && b._importTipLimit > 0 && b._importTipLimit < limit)
      ? '所选笔刷有笔尖在导入时已经缩小。提高上限不会恢复缩掉的像素；要保留原图，请先调高上限再重新导入。原样保留的素材不受影响。' : '';
  }

  function getOpts() {
    const tipSize = parseInt($('#optTipSize').value, 10) || 2048;   // 第199轮：默认取上限，避免缩笔尖
    const sizeScale = Math.max(0.05, Math.min(10, parseFloat($('#optSizeScale').value) || 1));
    const spacingVal = parseFloat($('#optSpacing').value);
    const spacingOverride = isFinite(spacingVal) && spacingVal > 0 ? spacingVal : 0;
    const pressureMode = $('#optPressure').value;
    const prefix = $('#optPrefix').value || '';
    const groupBySource = $('#optGroup') ? $('#optGroup').value === '1' : false;
    const selection = $('#optMode') ? $('#optMode').value : 'pack';
    const target = $('#optTarget') ? $('#optTarget').value : 'bru';
    const ibisBakePaper = target === 'ibispaint' && $('#optIbisPaper')?.value === 'stamp';
    const smallSize = target === 'ibispaint' && $('#optIbisSmallSize');
    const smallSizeRaw = smallSize ? String(smallSize.value ?? '').trim() : '';
    const ibisSmallSizePx = smallSize?.validity?.badInput ? NaN
      : (smallSizeRaw === '' ? 0 : (Number(smallSizeRaw) === 0 ? NaN : Number(smallSizeRaw)));
    const library = selection === 'library' && target === 'brushset';
    const goGroups = selection === 'gogroups' && target === 'gopaint_set';
    const sai2Native = target === 'sai2' && $('#optSai2Native')?.value === 'tools';
    const mode = sai2Native || selection === 'native' || selection === 'library' || goGroups ? 'pack' : selection;
    const nativeFolders = selection === 'native' && canWriteNativeFolders(target);
    const packOut = $('#optPack') ? $('#optPack').value !== 'files' : true;
    const goScatter = $('#optGoScatter') ? $('#optGoScatter').value : 'auto';
    const grainBake = $('#optGrainBake') ? $('#optGrainBake').value !== 'off' : true;
    const fidelity = $('#optFidelity') ? $('#optFidelity').value !== 'off' : true;
    const referenceFrame = $('#optReferenceFrame')?.value === 'legacy' ? 'legacy' : 'target';
    const textureMode = $('#optTextureMode') ? $('#optTextureMode').value : 'pattern';
    const bruTexAsset = $('#optBruTex') ? $('#optBruTex').value : 'off';
    /* 【第412轮（作者：Lead）】第405轮的笔尖边缘 gamma 旋钮接进界面；1 = 不改 */
    const tipEdgeGamma = $('#optTipEdge') ? Number($('#optTipEdge').value) : 1;
    const bruMoving = $('#optBruMoving')?.value || 'auto';
    const bruDensity = $('#optBruDensity') ? $('#optBruDensity').value : 'off';
    const scatterScale = $('#optScatterScale') && $('#optScatterScale').value !== 'auto' ? Number($('#optScatterScale').value) / 100 : undefined;
    const autoBatch = $('#optAutoBatch') ? $('#optAutoBatch').value !== '0' : true;
    const rawDualBake = $('#optDualBake') ? $('#optDualBake').value !== '0' : true;
    const dualCompanion = $('#optDualCompanion') ? $('#optDualCompanion').value !== '0' : false;
    const dualPair = $('#optDualPair') ? $('#optDualPair').value !== '0' : true;
    const dualBake = target === 'bru' && !dualPair ? true : rawDualBake;
    const bruSingleEntry = dualPair && $('#optBruEmbed')?.value === 'compact';
    const bruEmbed = !dualPair || $('#optBruEmbed')?.value !== '0';
    const compareReport = $('#optCompareReport') ? $('#optCompareReport').value === '1' : false;
    const burntOutline = $('#optBurntOutline') && $('#optBurntOutline').value === 'off' ? 'off' : 'outline';
    const gimpPreset = $('#optGimpPreset')?.value === '1';
    return { ipPack:$('#optIpPack')?.value === 'native', gimpPreset, sai2Native, tipSize, sizeScale, ibisSmallSizePx, ibisBakePaper, spacingOverride, pressureMode, prefix, groupBySource, mode, nativeFolders, library, goGroups, target, packOut, goScatter, tipEdgeGamma, grainBake, fidelity, referenceFrame, textureMode, bruTexAsset, bruMoving, bruDensity, scatterScale, autoBatch, dualBake, dualCompanion, dualPair, bruEmbed, bruSingleEntry, compareReport, burntOutline };
  }

  /* 提示条（toast） */
  function toast(msg, ms) {
    if (compareStatusMod) return compareStatusMod.toast(msg, ms);
    const el = document.getElementById('toast');
    if (el) el.textContent = msg;
  }

  // 输出 ZIP 的文件名前缀：按目标格式命名，不能一律叫"画世界笔刷"
  function outputBundleLabel(target) {
    switch (target) {
      case 'bru': return '画世界笔刷';
      case 'abr': return 'Photoshop笔刷';
      case 'tpl': return 'Photoshop工具预设';
      case 'udongman': return '优动漫笔刷';
      case 'udongman_sut': return '优动漫SUT笔刷';
      case 'udongman_mtd': return '优动漫MTD笔刷';
      case 'gopaint_abr': return '天生会画ABR';
      case 'brushset': case 'brush': return 'Procreate笔刷';
      case 'kbundle': return 'Krita笔刷';
      case 'gbr': case 'gih': return 'GIMP笔刷';
      case 'gdyn': return 'GIMP动态';
      case 'bs': return 'MediBang脚本';
      case 'myb': return 'MyPaint笔刷';
      case 'prbr': return 'Infinite Painter笔刷';
      case 'ibispaint': return '爱笔思画笔刷';
      case 'painter': return 'Painter笔刷';
      case 'gopaint': case 'gopaint_set': return '天生会画笔刷';
      case 'medibang': case 'mbini': return 'MediBang笔刷';
      case 'sai2': return 'SAI2笔刷';
      case 'png': return '笔尖PNG';
      case 'texture_png': return '纹理PNG';
      case 'all': return '全部格式笔刷';
      default: return '笔刷包';
    }
  }
  function setOutputLocation(text, loc) { if (compareStatusMod) compareStatusMod.setOutputLocation(text, loc); }
  async function openOutputLocation() { if (compareStatusMod) return compareStatusMod.openOutputLocation(); }
  function defaultOutputHint() { return compareStatusMod ? compareStatusMod.defaultOutputHint() : '浏览器默认下载目录'; }

  function setProgress(p, text) {
    if (compareStatusMod) return compareStatusMod.setProgress(p, text);
    if (!progressEl) return;
    if (p === null && !text) { progressEl.classList.add('hidden'); return; }
    progressEl.classList.remove('hidden');
    progressEl.querySelector('.bar').style.width = (p === null ? 0 : Math.round(p * 100)) + '%';
    progressEl.querySelector('.ptext').textContent = text || '';
  }

  // Report cancellation once, after all completed batches are collected.
  // A partially converted group is not a completed brush count.
  function cancellationSummary(count) {
    return count ? '已取消转换，仅保留已生成的 ' + count + ' 个文件。' : '已取消转换，本次没有生成文件。';
  }

  async function convertAllOnce(sink, force, recordsOverride, optionsOverride, directoryMap) {
    if (state.converting && !force) return;
    const clearToken = state.clearToken;
    const opts = optionsOverride ? { ...optionsOverride } : getOpts();
    if (opts.sai2Native) {
      const files = $('#sai2SettingsFolder')?.files;
      if (!files?.length) throw new Error('原生工具组需要先选择 SAIv2 下的 settings 文件夹');
      opts.sai2Profile = await BC.sai2settings.nativeProfile(files, readFileBytes);
    }
    // 分批转换只传入本批记录，不改 state.files：否则卡片列表会整体变成本批、
    // 勾选计数与进度条反复归零（#258）。
    const records = (recordsOverride || state.files).filter(r => r.brushes && r.brushes.some(b => b.enabled !== false));
    const totalBrushes = records.reduce((s, r) => s + r.brushes.filter(b => b.enabled !== false).length, 0);
    if (!records.length || !totalBrushes) { toast('没有可转换的笔刷'); return; }
    state.converting = true;
    if (!force) state.cancelRequested = false;
    if (typeof btnCancel !== 'undefined' && btnCancel) { btnCancel.style.display = ''; btnCancel.disabled = false; btnCancel.textContent = '取消'; }
    if (typeof needsHsjBuiltinTip === 'function' && typeof restoreHsjShapes === 'function') {
      for (const rec of records) {
        if (rec && rec.brushes && rec.brushes.some(needsHsjBuiltinTip)) {
          await restoreHsjShapes(rec);
          rec.brushes.forEach(function (b) {
            if (b && b.tip && b.tipSource === 'synth') delete b.tipSource;
          });
        }
      }
    }
    render();
    const outFiles = [];
    const failed = [];
    const sai2AutoQueue = [];
    let sai2AutoOpts = null;
    const warnings = (opts.initialWarnings || []).slice();
    const tipResolutionNotice = opts.target === 'texture_png' ? '' : importTipResolutionNotice(
      records.flatMap(r => r.brushes.filter(b => b.enabled !== false)), opts.tipSize);
    if (tipResolutionNotice) warnings.push(tipResolutionNotice);
    const singleDual = b => BC.convert.bruCompactSource(b, opts);
    const bruOutcomes = new Map(), bruInkOutcomes = new Map(), goPaintOutcomes = new Map();
    const gihFrames = new Map();
    function noteGoPaint(format, list, made) {
      // 只转交刚写出的结果，不在 UI 猜测实际是否保留了副笔。
      const outcomes = format === 'gopaint_set' ? (made.goPaintDualOutcomes || []) : [made.goPaintDualOutcome];
      for (let i = 0; i < list.length; i++) {
        if (!outcomes[i]) continue;
        const brush = list[i];
        if (!goPaintOutcomes.has(brush)) goPaintOutcomes.set(brush, {});
        goPaintOutcomes.get(brush)[format] = outcomes[i];
      }
      for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
    }
    let skippedTexture = 0, skippedAbr = 0;
    function bruFallbackBrush(b, fallback) {
      return fallback.missingTip && b.dualTip ? { ...b, dualTip: undefined } : b;
    }
    function noteBruFallback(b, fallback, written) {
      if (fallback.route === 'bake' && written?.dualBakeProtected) {
        fallback = { ...fallback, route: 'main', guardApplied: true };
      } else if (fallback.route === 'bake' && written?.bruStaticSecondaryGrain) {
        fallback = { ...fallback, secondaryGrain: true, staticTransfer: written.bruStaticTransfer };
      }
      bruOutcomes.set(b, fallback);
      warnings.unshift('画世界「' + (b.name || '未命名') + '」：' + BC.convert.bruCompactFallbackStatus(fallback));
    }
    // 源文件没有 shape（笔尖/形状）图的笔刷：转出时需要明确提示（用户反馈：以前只阴在解析日志里）
    try {
      /* 库已经在手时，导出前再补挂一次：解析时机不该决定导出效果 */
      if (state.shapeLib && BC.convert.restoreProcreateBundled) {
        for (const rec of records) {
          if (rec && Array.isArray(rec.brushes)) BC.convert.restoreProcreateBundled(rec, { shapeResources: state.shapeLib });
        }
      }
    } catch (e) { /* 补挂失败不影响转换 */ }
    try {
      const auditList = [];
      for (const rec of records) for (const b of (rec.brushes || [])) if (b && b.enabled !== false) auditList.push(b);
      if (BC.convertReport?.sourceExportWarnings) warnings.push(...BC.convertReport.sourceExportWarnings(auditList, opts.target, opts));
      if (BC.convert.tipSourceHint) {
        const list = opts.target === 'abr' ? abrTipAuditList(auditList, opts) : auditList;
        const auditOpts = Object.assign({}, opts, {
          shapeLibLoading: !!(state.shapeLibLoading && !(state.shapeLib && state.shapeLib.size)),
          hsjShapesLoading: !!(state.hsjShapesLoading && !BC.hsjShapes),
          hsjTexLoading: !!(state.hsjTexLoading && !BC.hsjTextures)
        });
        BC.convert.tipSourceHint(BC.convert.tipSourceAudit(list, auditOpts)).forEach(function (m) { warnings.push(m); });
      }
    } catch (e) { /* 提示失败不影响转换 */ }
    // ABR 目标：真实纹理按「来源笔刷组」各出一批 PAT，命名「先导入这个-组名-纹理.pat」（同组多张加 #2），
    // 与笔刷同包/同目录，不散出 PNG。烘焙模式仅附纹理备用；图案模式才把 PAT 的引用传给 ABR。
    let commonPatRefs = null;
    // Explicit texture off wins over Photoshop's PAT/bake sub-option.
    const includeAbrPatterns = opts.grainBake !== false && (opts.target === 'abr' || opts.target === 'all');
    // 独立 TPL 的图案模式内嵌纹理；仅选了烘焙＋备用合集才另附 PAT。
    const includeTplBackup = opts.grainBake !== false && opts.target === 'tpl' && opts.textureMode === 'bake';
    if (includeAbrPatterns || includeTplBackup) {
      try {
        const groups = new Map(); // 组名 -> 本组里还没出过 PAT 的纹理笔刷
        const seenTexture = new Map();
        let missingTextures = 0;
        for (const rec of records) {
          const base = rec.baseName || String(rec.name || '').replace(/\.[^.]+$/, '') || '笔刷组';
          const gname = BC.convert.sanitizeName((opts.prefix || '') + base, 0, true);
          for (const b of (rec.brushes || [])) {
            if (!b || b.enabled === false || !b.hasTexture) continue;
            // Match the writer's blank-tile guard before assigning a group.
            // A known blank needs no PAT. An unresolved reference needs a warning.
            const key = BC.convert.textureKey(b);
            if (!key) {
              if (!BC.convert.textureGray(b)) missingTextures++;
              continue;
            }
            // A later native BRU can use the same raw tile with different
            // paper levels. Keep it in the first tile's group for one PAT.
            if (seenTexture.has(key)) {
              if (b.source === 'bru' && includeAbrPatterns && opts.textureMode === 'pattern' &&
                  opts.referenceFrame !== 'legacy' && opts.fidelity !== false)
                groups.get(seenTexture.get(key)).push(b);
              continue;
            }
            seenTexture.set(key,gname);
            if (!groups.has(gname)) groups.set(gname, []);
            groups.get(gname).push(b);
          }
        }
        let patCount = 0, patFileCount = 0;
        for (const [gname, list] of groups) {
          const pat = BC.convert.makePatternFile(list, { ...opts, size: 256, groupName: gname });
          if (opts.textureMode === 'pattern') {
            if (!commonPatRefs) commonPatRefs = new Map();
            pat.refs.forEach(function (v, k) { commonPatRefs.set(k, v); });
            if (Array.from(pat.refs.values()).some(v => v.bruPaper?.length))
              warnings.push('已为画世界固定纸纹保留原图，并附带匹配墨量的图案。使用匹配图案的 PS 笔刷将亮度和对比度归零。');
          }
          for (const f of (pat.files || [])) { outFiles.push({ name: f.name + '.pat', data: f.bytes }); patFileCount++; }
          patCount += pat.count;
        }
        if (patFileCount && opts.textureMode === 'pattern') {
          warnings.push('已把 ' + patCount + ' 张纹理打包成 ' + patFileCount + ' 个 PAT：' +
            '先在 PS「图案」面板导入 PAT，再导入笔刷，纹理自动关联，不用逐支选');
        }
        if (missingTextures) warnings.push(missingTextures + ' 支笔刷缺少原纹理图片，未收入本次 PAT。请同时载入原图案或配套 PAT 后重试。');
      } catch (e) { warnings.push('纹理 PAT 生成失败：' + e.message); }
    }
    // 保真下不能悄悄把原生可调纹理替成像素。明确报告烘焙没有执行，
    // TPL 和 ABR 同走原生描述符；关闭保真时不再误报保留了原引用。
    if (opts.grainBake !== false && opts.textureMode === 'bake' && opts.fidelity !== false &&
        (opts.target === 'abr' || opts.target === 'tpl' || opts.target === 'all')) {
      let refCount = 0;
      for (const rec of records) {
        for (const b of rec.brushes) {
          if (b && b.enabled !== false && b.hasTexture && b._rawPreset) refCount++;
        }
      }
      if (refCount > 0) warnings.push('还原优先：' + refCount + ' 支原生笔刷保留原纹理设置，未烘焙进笔尖；有原纹理图时，请关闭「还原优先」再导出即可烘焙');
    }
    /* 【第190轮审批】texture_png **故意不放进 ALL_FORMATS**：它是「把某支笔刷的纹理图导出来看」
       的辅助目标，不是一种笔刷格式。放进批量清单会让用户点「全部格式」时每支笔刷多产一个
       _纹理.png，而且没有纹理的笔刷各刷一条「没有纹理，已跳过」——79 支的包里能刷出几十条
       噪音，把真正重要的警告（丢参数、近似映射）淹掉。用户需要时在目标下拉里单独选。 */
    const ALL_FORMATS = ['bru', 'abr', 'tpl', 'udongman', 'gopaint', 'gopaint_set', 'brushset', 'brush', 'gbr', 'gih',
      'myb', 'kbundle', 'sai2', 'png', 'painter', 'medibang', 'mbini'];
    const uniqueFile = BC.util.createOutputFileNamer();
    const gimpKey = '\0gimp-names';
    const gimpNames = directoryMap || new Map();
    if (opts.gimpPreset && !gimpNames.has(gimpKey))
      gimpNames.set(gimpKey, BC.util.createExportNamer(120, { underscore: true }));
    const gimpNamer = opts.gimpPreset && gimpNames.get(gimpKey);
    const nextGimpStem = gimpNamer && BC.util.createExportNamer(120);
    function appendPrbr(made, base, allocate) {
      const name = allocate(base, '.prbr');
      outFiles.push({name, data:made.bytes});
      if (made.headPng) outFiles.push({name:uniqueFile(name.slice(0, -5), '.head.png'), data:made.headPng});
    }
    function appendGimp(made, base, ext, allocate) {
      // GBR and GIH share one tool-presets folder, even across output batches.
      const stem = nextGimpStem ? nextGimpStem(base) : base;
      const name = allocate(stem, ext);
      outFiles.push({ name, data: made.bytes });
      if (made.toolPreset) outFiles.push({ name: uniqueFile(name.slice(0, -4), '.gtp'), data: made.toolPreset });
    }
    let hasFolders = false, splitGroups = false;
    function groupPath(b) {
      return Array.isArray(b.groupPath) ? b.groupPath : (b.group ? [b.group] : []);
    }
    // 每层独立清洗并分配目录名；不同原名清洗后相同也不合并。同一轮各批共用映射。
    const folders = directoryMap || new Map();
    const goGroupTarget = opts.target === 'gopaint_set';
    const goGroupOutput = goGroupTarget || opts.target === 'all';
    const goGroupKey = name => name.trim().normalize('NFC').toLowerCase();
    if (goGroupOutput && !folders.has(null)) {
      // 原生组（含不分批只选部分成员）保留原名。先为它们留位，
      // 后输出的跨格式分组或无组文件不得抢同名。分批共用全轮的名字表。
      const names = new Map();
      const scope = force && recordsOverride ? state.files : records;
      for (const rec of scope) {
        const chosen = (rec.brushes || []).filter(b => b.enabled !== false);
        if (opts.mode === 'pack') {
          const raw = chosen[0]?._rawGoGroup;
          if (raw?.name && chosen.every(b => b._rawGoGroup === raw)) {
            names.set(goGroupKey(BC.util.cutUtf16((opts.prefix || '') + raw.name, 40)), 1);
          }
        } else for (const brush of chosen) {
          const name = originalSingleGoGroupName(brush);
          if (name) names.set(goGroupKey(BC.util.cutUtf16(name, 40)), 1);
        }
      }
      folders.set(null, names);
    }
    function folderNamer(parent, source, originalLabels) {
      let dir = parent || '';
      return function (segment) {
        if (!folders.has(dir)) {
          const reserved = new Set();
          folders.set(dir, { names:new Map(), reserved, labelSources:new WeakSet(), next:BC.util.createOutputFileNamer(reserved) });
        }
        const level = folders.get(dir);
        if (originalLabels && !level.labelSources.has(originalLabels)) {
          // 生成的编号不能抢占后面还没写到的原生名（如本来叫 Ink (2)）。
          for (const node of originalLabels.values()) {
            level.reserved.add(BC.convert.sanitizeName(node.name, 0, true).normalize('NFC').toLowerCase());
          }
          level.labelSources.add(originalLabels);
        }
        // 同名源文件可以来自不同的包；同一来源分批后仍使用同一目录。
        const key = source || segment;
        if (!level.names.has(key)) {
          let diskName = BC.convert.sanitizeName(segment, 0, true);
          // 同一路径不能同时是目录和成组包；后缀尤其可能来自导入 ZIP 的现有目录。
          if (goGroupTarget && /\.gobrushes$/i.test(diskName)) {
            const suffix = ' (目录)';
            diskName = BC.util.cutUtf16(diskName, 120 - suffix.length) + suffix;
            const note = '天生会画：以 .gobrushes 结尾的文件夹已加「(目录)」，以免与笔刷组文件同名。';
            if (!warnings.includes(note)) warnings.push(note);
          }
          level.names.set(key, level.next(diskName));
        }
        const name = level.names.get(key);
        dir += name + '/';
        return name;
      };
    }
    function groupDir(parts, parent) {
      return parts.length ? parts.map(folderNamer(parent)).join('/') + '/' : '';
    }
    // 单支模式原本就能原样写回这类单成员原包，避让它，不为消歧而重建。
    function originalSingleGoGroupName(brush) {
      const raw = brush._rawGoGroup;
      return raw?.count === 1 && brush._rawGoIndex === 0 && raw.name === brush.name ? raw.name : '';
    }
    // ZIP 路径能区分同名末级组，导入后只看组名则不能。编号跨批共享，按现有
    // .gobrushes 写出器的 40 单元预算裁切；组名不是文件路径，不清洗内部字符。
    function goGroupName(label, numbered) {
      // 目录键都是字符串；null 用于这次导出共享的应用内组名。
      if (!folders.has(null)) folders.set(null, new Map());
      const names = folders.get(null);
      const base = BC.util.cutUtf16(label, 40);
      const key = goGroupKey(base);
      let n = names.get(key) || 1;
      const firstSuffix = ' (' + n + ')';
      let name = numbered ? BC.util.cutUtf16(base, 40 - firstSuffix.length) + firstSuffix : base;
      while (names.has(goGroupKey(name))) {
        const suffix = ' (' + (++n) + ')';
        name = BC.util.cutUtf16(base, 40 - suffix.length) + suffix;
      }
      names.set(key, n);
      names.set(goGroupKey(name), 1);
      return name;
    }
    // 文件分包（兼容 .brushset 或 BRU 的 ZIP 退路）不能把显示路径相同
    // 的两个组当成一个；只从已验证的原生层级表取它们各自的身份。
    // 文件夹命名跨批共用，对应的原生组身份也必须跨批是同一个对象。
    const groupOriginsKey = '\0native-group-origins';
    if (!folders.has(groupOriginsKey)) folders.set(groupOriginsKey, new WeakMap());
    const nativeGroupOrigins = folders.get(groupOriginsKey);
    function nativeExportGroupPath(brush, path, format) {
      const layout = brush._bruLayout || brush._rawAbrPack;
      if (!layout || (!layout.groups && !layout.groupRuns)) return null;
      if (!nativeGroupOrigins.has(layout)) {
        const rows = [], levels = new Map(), slots = [];
        function slot(name, parent) {
          if (!levels.has(parent)) levels.set(parent, new Map());
          const level = levels.get(parent), key = name.normalize('NFC').toLowerCase();
          const match = level.get(key), node = { name, repeated:!!match, used:false, labels:level };
          if (match) match.repeated = true;
          else level.set(key, node);
          slots.push(node);
          return node;
        }
        function remember(index, parts) {
          rows[index] = parts;
          for (const node of parts) node.used = true;
        }
        if (layout.groups) {
          for (const group of layout.groups) {
            const parent = slot(group.name, null);
            for (const section of group.sections) {
              const parts = section.name === null ? [parent] : [parent, slot(section.name, parent)];
              for (const i of section.brushes) remember(i, parts);
            }
          }
        } else {
          const stack = [];
          for (const run of layout.groupRuns) {
            const depth = run.groupPath.length;
            while (stack.length < depth) stack.push(slot(run.groupPath[stack.length], stack.at(-1) || null));
            stack.length = depth;
            for (let i = 0; i < run.count; i++) remember(rows.length, stack.slice());
          }
        }
        nativeGroupOrigins.set(layout, { rows, empty:slots.some(node => !node.used) });
      }
      const original = nativeGroupOrigins.get(layout);
      if (original.empty) {
        const note = format === 'bru' ? '画世界：ZIP 分包只生成含已选笔刷的文件，不写入源空组。'
          : 'Procreate：兼容 .brushset 不写入原文件的空组。';
        if (!warnings.includes(note)) warnings.push(note);
      }
      const row = original.rows[brush._bruLayout ? brush._bruLayoutIndex : brush._rawAbrIndex];
      return row?.length === path.length && row.every((node, i) => node.name === path[i]) ? row : null;
    }
    function nativeExportGroupBuckets(groups, list, format) {
      const result = [], order = new Map(list.map((b, i) => [b, i]));
      for (const bucket of groups) {
        const path = groupPath(bucket), occurrences = new Map();
        for (const brush of bucket.list) {
          const native = nativeExportGroupPath(brush, path, format);
          const key = native?.at(-1) || null;
          if (!occurrences.has(key)) occurrences.set(key, { ...bucket, native, list: [] });
          occurrences.get(key).list.push(brush);
        }
        result.push(...occurrences.values());
      }
      return result.sort((a, b) => order.get(a.list[0]) - order.get(b.list[0]));
    }
    let splitGo = false;
    // 原生 BRU 只在写出器能完整建组时合包，否则保留分组文件和外层目录。
    function outputJobs(list, targets, dir, base, groupedBru, rec) {
      const jobs = [];
      const groups = list.some(b => groupPath(b).length) ? BC.convert.groupBrushBuckets(list) : [];
      for (const fmt of targets) {
        // 实采 .gobrushes 仅有一个组名，不杜撰嵌套标记。单组/同格式原包保持原路线。
        const groupedGo = fmt === 'gopaint_set' && groups.length &&
          (rec.hasGoGroups || groups.length > 1 || groups[0].groupPath.length > 1);
        const separate = groupedGo && opts.goGroups;
        if (separate) splitGo = true;
        else if (groupedGo) {
          const note = opts.target === 'all'
            ? '天生会画：「全部格式」的成组包不保留子分组。要分组分别输出，请切换到天生会画 .gobrushes，再选「按来源分组」。'
            : '天生会画：合组输出不保留子分组。可选「按来源分组」分别输出。';
          if (!warnings.includes(note)) warnings.push(note);
        }
        if (((fmt === 'bru' && !groupedBru) || fmt === 'brushset' || separate) && groups.length) {
          splitGroups = true;
          const compatible = fmt === 'brushset' && opts.target === 'brushset';
          const fallbackBru = fmt === 'bru' && opts.target === 'bru' && !groupedBru && (bruFallback || deepBruSources.has(rec));
          const planned = compatible || fallbackBru ? nativeExportGroupBuckets(groups, list, fmt) : groups;
          for (const bucket of planned) {
            const path = groupPath(bucket);
            let parent = dir;
            const names = bucket.native ? path.map((segment, i) => {
              const node = bucket.native[i];
              const name = folderNamer(parent, node.repeated ? node : undefined, node.labels)(segment);
              parent += name + '/';
              return name;
            }) : path.map(folderNamer(dir));
            const leaf = names.pop();
            const originalLeaf = path[path.length - 1];
            const repeatLeaf = bucket.native?.length &&
              leaf !== BC.convert.sanitizeName(originalLeaf, 0, true);
            jobs.push({ fmt, list: bucket.list, dir: names.length ? dir + names.join('/') + '/' : dir,
              setName: path.length ? (opts.prefix || '') + (repeatLeaf ? leaf : originalLeaf) : base,
              base: leaf ? BC.convert.sanitizeName((opts.prefix || '') + leaf, 0, true) : base });
          }
        } else jobs.push({ fmt, list, dir, base });
      }
      return jobs;
    }
    let doneCount = 0;
    let outBytes = 0;

    /* 【第190轮】「纹理 PNG」目标：逐支调用 makeTexturePng（它内部会让 textureGray
       兜底到画世界内置纹理库）。没有纹理的笔刷不能静默掉，必须给一条跳过警告。
       输出名走 uniqueFile + sanitizeName，与其它格式完全一致。 */
    function emitTexturePng(b, nameBase) {
      const made = BC.convert.makeTexturePng(b);
      if (made && made.bytes && made.bytes.length) {
        outFiles.push({ name: uniqueFile(nameBase + '_纹理', '.png'), data: made.bytes });
        return true;
      }
      skippedTexture++;
      warnings.push((b.name || '未命名') + '：没有纹理，已跳过');
      return false;
    }
    function pressureOpt() {
      return opts.pressureMode === 'on' ? true : opts.pressureMode === 'off' ? false : undefined;
    }
    function commonOpts(rec, format) {
      // This setting is visible only for GoPaint. A hidden saved value must
      // not force a native brush in another format through its rebuild path.
      const goPaint = format === 'gopaint' || format === 'gopaint_set' || format === 'gopaint_abr';
      const scatter = goPaint && opts.goScatter !== 'auto' ? Number(opts.goScatter) : NaN;
      // "全部格式" 中的优动漫兼容包也用 .abr 扩展名，但不读 Photoshop 的 PAT 设置。
      const photoshop = format === 'abr' || format === 'tpl';
      return {
        ...(gimpNamer && (format === 'gbr' || format === 'gih') ? { gimpPreset: true, gimpNamer } : {}),
        sai2Profile: opts.sai2Profile,
        sai2Native: opts.sai2Native,
        maxTipSize: opts.tipSize,
        sizeScale: opts.sizeScale,
        ibisSmallSizePx: opts.ibisSmallSizePx,
        ibisBakePaper: opts.ibisBakePaper,
        spacingOverride: opts.spacingOverride,
        pressure: pressureOpt(),
        pkgId: rec.pkgId,
        scatter: Number.isFinite(scatter) ? scatter : undefined,
        scatterScale: opts.scatterScale,
        dualBake: opts.dualBake,
        bruStaticForeignDual: opts.dualPair === false,
        noTextureBake: opts.grainBake === false,
        patternRefs: photoshop ? commonPatRefs : null,
        fidelity: opts.fidelity === false ? false : undefined,
        referenceFrame: opts.referenceFrame,
        textureMode: photoshop ? opts.textureMode : undefined,
        bruTexAsset: opts.bruTexAsset && opts.bruTexAsset !== 'off' ? opts.bruTexAsset : undefined,
        /* 第293轮（作者：Claude）R292-01：以前选「实验浓度归一」传的是 undefined，内核按 off 处理，选了等于没选 */
        bruMoving: opts.bruMoving,
        bruDensity: opts.bruDensity === 'auto' ? 'auto' : 'off',
        /* 【第412轮】只对 Procreate → BRU 有效；1 视为未传，内核整段不执行 */
        tipEdgeGamma: (opts.tipEdgeGamma && opts.tipEdgeGamma !== 1) ? opts.tipEdgeGamma : undefined,
        burntOutline: opts.burntOutline === 'off' ? 'off' : 'outline'
      };
    }
    // 只按成功写出的记录报告。沙纸选项控制额外叠加，不代表自动匹配的纹理层开关。
    // 整包可能含拆出的辅助条目，不能把元数据条数当成源笔刷数。
    const bruTextureNotes = new Set();
    function noteBruTexture(sources, made) {
      for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
      if (sources.some(b => b.source === 'bru')) return;
      const rows = Array.isArray(made.meta) ? made.meta : (made.meta ? [made.meta] : []);
      const layer = rows.some(row => row.hasTexture);
      const textured = sources.filter(b => b.hasTexture);
      if (layer) {
        const sandpaper = opts.bruTexAsset && opts.bruTexAsset !== 'off' &&
          rows.some(row => row.hasTexture && row.texAssetId === 'pt24');
        bruTextureNotes.add(sandpaper
          ? '画世界：已在烘焙后的笔尖上叠加内置沙纸（pt24）。若导入后不出墨，请将「额外叠加沙纸」改回关。'
          : '画世界：已写入独立纹理层，导入后可在画笔设置里调整纹理深度。');
      }
      if (!textured.length) return;
      if (opts.grainBake === false) {
        bruTextureNotes.add('画世界：已关闭纹理处理，转换时不写入源纹理。');
        return;
      }
      // 单支写出可直接确认烘焙；整包和拆分双笔没有逐项烘焙结果，不推断全部已烘焙。
      if (made.textureBaked && !layer) bruTextureNotes.add('画世界：有纹理已近似烘焙进笔尖，不能单独调整。');
      else if (!layer && made.textureBaked === undefined) {
        bruTextureNotes.add('画世界：未匹配独立纹理层时，可用的纹理会近似烘焙进笔尖。');
      }
      // 不为提示重复解码素材，外部纹理引用也不能直接判成缺图。
      if (textured.some(b => !b._grainRgba && !b._patternPixels && !b.grain && !b.texAssetId)) {
        bruTextureNotes.add('画世界：有笔刷未附带纹理图，请在导入后检查纹理是否完整。');
      }
    }
    function noteBurntOutline(list, co) {
      if (!BC.convert.burntOutlineCandidate || co.burntOutline === 'off') return;
      const hit = list.filter(function (b) { return b && BC.convert.burntOutlineCandidate(b, co); });
      if (!hit.length) return;
      const names = hit.map(function (b) { return '「' + (b.name || '未命名') + '」'; }).join('、');
      const msg = '画世界没有 Procreate 的焦边，' + names + ' ' +
        '用双笔刷模拟描边：大一圈的深色「辅助」副笔垫底，框固定深色、芯跟画笔颜色（别删双笔里的「辅助」）';
      if (warnings.indexOf(msg) < 0) warnings.push(msg);
    }

    // 只合并输出任务。原记录和指纹不动，纹理、报告仍按真实来源收集。
    let outputRecords = records;
    if (opts.sai2Native) {
      const label = opts.sai2Profile.label + '_SAI2原生工具组';
      outputRecords = [{ name: label, baseName: label, brushes: records.flatMap(r => r.brushes) }];
    }
    let folderFallback = false;
    const nativeAbr = opts.nativeFolders && opts.target === 'abr' && opts.mode === 'pack' &&
      BC.convert.abrGroupPrefixesSupported === true;
    let bruFallback = '';
    let sameNativeParent = false;
    function canKeepBruGroups(groups) {
      return groups && (groups.length === 1 || BC.convert.bruMultiParentSupported === true);
    }
    const nativeBru = opts.nativeFolders && opts.target === 'bru' && opts.mode === 'pack' && canWriteNativeFolders('bru');
    const deepBruSources = new Set();
    const bruFolders = nativeBru && force && recordsOverride ? records.filter(r => {
      // 该来源本次选区里有深组时，后续只剩父级散笔的一小批也仍按同一外部目录保存。
      // 没有深组的其它来源仍参与正常 BRU 原生合包。
      const original = r.batchSource || r;
      const depth = original.relDir ? original.relDir.split('/').length : 0;
      if (!(original.brushes || []).some(b => b.enabled !== false && depth + groupPath(b).length > 2)) return true;
      deepBruSources.add(r);
      return false;
    }) : records;
    if (nativeBru && bruFolders.some(r => r.relDir || r.brushes.some(b => b.enabled !== false && groupPath(b).length))) {
      // 仅向内核传物理目录；原生分组由内核合成，不改原笔、也不把 ZIP 名再套一层。
      const brushes = [], prefixes = [], owners = new Map();
      for (const r of bruFolders) {
        const path = r.relDir ? r.relDir.split('/') : [];
        for (const b of r.brushes) if (b.enabled !== false) {
          brushes.push(b);
          prefixes.push(path);
          // 同一物理目录的散笔应当合并；不同原包自带的同名组不能仅凭名字认作同一组。
          const native = groupPath(b);
          if (native.length) {
            const key = JSON.stringify(path.concat(native[0]));
            if (owners.has(key) && owners.get(key) !== r) sameNativeParent = true;
            owners.set(key, r);
          }
        }
      }
      const first = bruFolders[0];
      const sharedArchive = first.fromZip && bruFolders.every(r => r.fromZip === first.fromZip);
      const root = sharedArchive ? first.fromZip.replace(/\.zip$/i, '') : bruFolders.length === 1 ? first.baseName : '';
      const plan = BC.convert.planBruGrouping(brushes, { bruGroupPrefixes: prefixes, bruGroupName: root });
      if (sameNativeParent) {
        bruFallback = '不同来源含同名原生分组，为避免误合并';
      } else if (canKeepBruGroups(plan.groups)) {
        const label = plan.groups.length === 1 ? plan.groups[0].name : root || '画世界笔刷';
        const merged = { name: label, baseName: label, batchGroup: first.batchGroup, brushes,
          bruGroupPrefixes: prefixes, bruGroupName: root };
        outputRecords = records.flatMap(r => r === first ? [merged] : deepBruSources.has(r) ? [r] : []);
      } else if (plan.groups || plan.warning) {
        bruFallback = plan.reason || '现有分组无法完整写入一个 BRU';
      }
    }
    if (nativeAbr) {
      // 有数量分批时也按整个勾选范围判断：仅含根级笔刷的一批仍要合成一个包。
      const scope = force && recordsOverride ? state.files : records;
      const grouped = scope.some(r => (r.brushes || []).some(b =>
        b.enabled !== false && (r.relDir || groupPath(b).length)));
      if (grouped) {
        // A/1、B/1、A/2 也只建一个物理 A；同目录内保留原笔序，原生同名子组由写出器区分。
        const tree = { children: new Map(), items: [] };
        for (let index = 0; index < records.length; index++) {
          const r = records[index], path = r.relDir ? r.relDir.split('/') : [];
          const list = r.brushes.filter(b => b.enabled !== false);
          const depth = BC.convert.abrMaxGroupDepth ? BC.convert.abrMaxGroupDepth(list) :
            list.reduce((n, b) => Math.max(n, groupPath(b).length), 0);
          if (path.length + depth > 64 || path.some(s => !s || s === '.' || s === '..' || /[\\\x00-\x1f\x7f]/.test(s))) {
            folderFallback = true;
            break;
          }
          let node = tree;
          for (const name of path) {
            if (!node.children.has(name)) {
              const child = { children: new Map(), items: [] };
              node.children.set(name, child);
              node.items.push(child);
            }
            node = node.children.get(name);
          }
          node.items.push({ path, index, list });
        }
        if (folderFallback) {
          warnings.push('来源目录名称无效或层级超过 64 层，已改按原文件打包，外部目录不会自动写入 ABR。');
        } else {
          const brushes = [], prefixes = [], sourceIds = [];
          function collect(node) {
            for (const item of node.items) {
              if (item.children) collect(item);
              else for (const b of item.list) {
                brushes.push(b);
                prefixes.push(item.path);
                sourceIds.push(item.index);
              }
            }
          }
          collect(tree);
          const first = records[0];
          const archive = first.fromZip && records.every(r => r.fromZip === first.fromZip) ? first.fromZip.replace(/\.zip$/i, '') : '';
          const top = prefixes[0][0];
          const label = archive || (top && prefixes.every(p => p[0] === top) ? top : '') ||
            (records.length === 1 ? first.baseName : '') || 'Photoshop笔刷';
          outputRecords = [{ name: label, baseName: label, batchGroup: first.batchGroup, brushes,
            abrGroupPrefixes: prefixes, abrGroupSourceIds: sourceIds }];
        }
      }
    }

    if (opts.library && opts.target === 'brushset' && opts.mode === 'pack') {
      const brushes = [], librarySources = [], first = records[0];
      records.forEach((r, sourceId) => {
        const source = { sourceId, prefix:r.relDir ? r.relDir.split('/') : [],
          libraryName:r.kind === 'procreate' && /\.brushlibrary$/i.test(r.name) ? r.baseName : '' };
        for (const b of r.brushes) if (b.enabled !== false) {
          brushes.push(b);
          librarySources.push(source);
        }
      });
      const archive = first.fromZip && records.every(r => r.fromZip === first.fromZip) ? first.fromZip.replace(/\.zip$/i, '') : '';
      const libraryName = archive || (records.length === 1 ? first.baseName : '') || 'Procreate 笔刷';
      let fallback;
      try {
        const result = await BC.convert.makeProcreateLibraryAsync(brushes,
          { ...commonOpts(first, 'brushset'), libraryName, librarySources }, {
            shouldAbort:() => state.cancelRequested,
            onBrush:(i, n, name) => setProgress(0.9 * (i + 1) / n, '正在整理笔刷库 ' + (i + 1) + '/' + n + '：' + name)
          });
        fallback = result.fallback;
        if (!fallback && !state.cancelRequested) {
          // ZIP 名或目录名可能已带库后缀，只规范外部文件名，不改包内分组。
          const output = result.libraries.map(lib => ({
            name:uniqueFile(BC.convert.sanitizeName((opts.prefix || '') +
              lib.name.replace(/(?:\.brushlibrary)+$/i, ''), 0, true), '.brushlibrary'),
            data:lib.bytes
          }));
          outFiles.push(...output);
          doneCount = brushes.length;
          outputRecords = [];
          warnings.unshift('笔刷库 .brushlibrary 适用于 Procreate 5.4 及以上；只写入已选笔刷所在的组，不包含空组。旧版或导入失败时，请选 .brushset。');
          for (const note of result.warnings) if (!warnings.includes(note)) warnings.push(note);
        }
      } catch (e) {
        if (e && e.code === 'ABORTED') state.cancelRequested = true;
        else fallback = '笔刷库写出失败：' + (e && e.message || e);
      }
      if (state.cancelRequested) outputRecords = [];
      else if (fallback) warnings.unshift('Procreate：' + fallback + '，已改用 .brushset 按组输出；空组无法写入。');
    }

    for (let recIdx = 0; recIdx < outputRecords.length; recIdx++) {
      if (state.cancelRequested) break;
      const rec = outputRecords[recIdx];
      try { btnConvert.textContent = '转换中 ' + (recIdx + 1) + '/' + outputRecords.length + ' …'; } catch (e) { /* ignore */ }
      await new Promise(function (r) { setTimeout(r, 0); });
      const list = rec.brushes.filter(b => b.enabled !== false);
      if (!list.length) continue;
      const targetSupportsDual = ['bru', 'abr', 'tpl', 'udongman', 'udongman_sut', 'udongman_mtd',
        'gopaint', 'gopaint_set', 'gopaint_abr', 'brush', 'brushset', 'kbundle', 'ibispaint', 'painter', 'all']
        .includes(opts.target || 'bru');
      if (targetSupportsDual && !(opts.target === 'bru' && opts.dualPair === false && opts.dualBake === false) &&
          list.some(function (b) { return b.dualOn && !b.dualTip && !(b.dualSubBrush && b.dualSubBrush.bruProceduralTip); })) {
        const dualMissMsg = '部分双笔刷缺少副笔图像，无法完整写出；请提供含主副笔资源的原始整包';
        if (!warnings.includes(dualMissMsg)) warnings.push(dualMissMsg);
      }
      const targets = opts.target === 'all' ? ALL_FORMATS : [opts.target || 'bru'];
      const relDir = String(rec.relDir || '').replace(/^\/+|\/+$/g, '');
      const outer = relDir ? relDir.split('/').map(folderNamer()).join('/') + '/' : '';
      if (outer) hasFolders = true;
      /* 【第184轮】转 .bru 时不再额外附带 .abr。
         那个 ABR 是早年 BRU 还不支持双笔刷时的兜底，现在单支 BRU 已能内嵌副笔
         （f119 + 记录末尾副图），画世界自己就能表达双笔；而额外那个 ABR 在画世界
         里打开会闪退。实测反馈后直接移除这条出口。 */
      if (opts.mode === 'pack') {
        // whole set -> one file per target format
        setProgress(doneCount / totalBrushes, '正在打包 ' + (rec.baseName || rec.name) + '（' + list.length + ' 支）…');
        await sleep(0);
        const sourceName = rec.baseName || rec.name.replace(/\.[^.]+$/, '') || '笔刷集';
        /* 【第418轮】按分组拆包时，组名就是文件名（画世界导入后组名取自 .bru 文件名），
           所以文件名用「来源名-分组名」，导入后一眼能看出层级归属，便于拖进同一个文件夹。 */
        const groupTag = rec.batchGroup ? String(rec.batchGroup).trim() : '';
        const packLabel = groupTag && groupTag !== sourceName
          ? sourceName + '-' + groupTag
          : (groupTag || sourceName);
        const packBase = BC.convert.sanitizeName(opts.prefix + packLabel, 0, true);
        const allocate = uniqueFile;
        // 按原文件输出时，原生 BRU 自己能保留的顺序与空子组不能被拆散。
        let nativePrefixes = rec.bruGroupPrefixes;
        if (sameNativeParent && !deepBruSources.has(rec) && rec.kind !== 'bru' && list.some(b => groupPath(b).length)) {
          // 每一包自己的原生组仍可写入 BRU；物理目录留给外层 ZIP，只保留一次。
          const paths = list.map(() => []);
          const own = BC.convert.planBruGrouping(list, { bruGroupPrefixes: paths, bruGroupName: rec.baseName });
          if (canKeepBruGroups(own.groups)) nativePrefixes = paths;
        }
        const groupedBru = nativePrefixes || (opts.target === 'bru' && !deepBruSources.has(rec) && rec.kind === 'bru' &&
          canWriteNativeFolders('bru') && canKeepBruGroups(BC.convert.planBruGrouping(list, {}).groups));
        for (const job of outputJobs(list, targets, outer, packBase, groupedBru, rec)) {
          const { fmt, list, base } = job;
          if (job.dir) hasFolders = true;
          const uniqueFile = (name, ext) => allocate(job.dir + name, ext);
          /* 【第273轮】每个目标格式开始前让出一次线程并检查取消。
             整包写出（.bru/.abr/.brushset）是一次同步重活，这段以前没有任何让出点：
             用户点「取消」必须等整包算完才轮得到事件循环，表现就是按钮没反应。 */
          if (state.cancelRequested) break;
          await sleep(0);
          if (state.cancelRequested) break;
          try {
            if (fmt === 'brushset') {
              // 组名必须用包名（文件名），否则会回落到 brushList[0].name，
              // 导入 Procreate 后整包显示成第一支笔刷的名字（如「感谢支持」）。
              const bsOpts = Object.assign(commonOpts(rec, fmt), { setName: job.setName || base });
              /* 【第285轮】整包 brushset 改走逐支 await 的异步版：建包逻辑同一套（产出与同步版逐字节相同，
                 见 _probe/abr-async285/compare2.js 的分进程验证），但每支之间让出线程，取消按钮才点得动。 */
              let made;
              if (BC.convert.makeProcreateBrushsetAsync) {
                made = await BC.convert.makeProcreateBrushsetAsync(list, bsOpts, {
                  onBrush: function (i, n) {
                    const nm = list[i] && list[i].name ? list[i].name : '';
                    setProgress(Math.min(0.98, (doneCount + (i + 1) / Math.max(1, n) * list.length) / Math.max(1, totalBrushes)),
                      '正在打包 brushset ' + (i + 1) + '/' + n + (nm ? '：' + nm : ''));
                  },
                  shouldAbort: function () { return state.cancelRequested; }
                });
              } else {
                made = BC.convert.makeProcreateBrushset(list, bsOpts);
              }
              outFiles.push({ name: uniqueFile(base, '.brushset'), data: made.bytes });
              for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
            } else if (fmt === 'prbr' && opts.ipPack) {
              const nextName = BC.util.createExportNamer(60);
              const presets = [];
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const name = nextName(BC.convert.sanitizeName(opts.prefix + (b.name || 'brush'), 0, false));
                  const made = BC.convert.makePrbr({...b, name}, { ...commonOpts(rec, fmt), ipPack:true });
                  presets.push({ name, data:made.bytes });
                  for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
              if (!state.cancelRequested && presets.length) {
                const file = uniqueFile(base, '.przp');
                const group = file.split('/').pop().slice(0, -5);
                outFiles.push({name:file, data:BC.convert.packPrbrFiles(group, presets)});
              }
            } else if (['brush', 'gbr', 'myb', 'prbr', 'gdyn', 'bs'].includes(fmt)) {
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const co = commonOpts(rec, fmt);
                  const made = fmt === 'brush'
                    ? BC.convert.makeProcreateBrush(b, co)
                    : fmt === 'gbr' ? BC.convert.makeGbr(b, co)
                    : fmt === 'gdyn' ? BC.convert.makeGdyn(b, co)
                    : fmt === 'bs' ? BC.convert.makeBs(b, co)
                    : fmt === 'myb' ? BC.convert.makeMyb(b, co)
                    : BC.convert.makePrbr(b, co);
                  const bname = BC.convert.sanitizeName(opts.prefix + (b.name || 'brush'), 0, true);
                  const path = fmt === 'brush' ? groupDir(groupPath(b), outer) : '';
                  if (path) hasFolders = true;
                  if (fmt === 'gbr') appendGimp(made, job.dir + path + bname, '.gbr', allocate);
                  else if (fmt === 'prbr') appendPrbr(made, job.dir + bname, allocate);
                  else outFiles.push({ name: uniqueFile(path + bname, '.' + fmt), data: made.bytes });
                  for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
            } else if (fmt === 'sai2') {
              const sai2Opts = commonOpts(rec, fmt);
              const made = BC.convert.makeSai2Pack(list, sai2Opts);
              outFiles.push({ name: uniqueFile(base, '.zip'), data: made.bytes });
              if (made.warnings && made.warnings.length) warnings.push(...made.warnings);
              if (!opts.sai2Native) {
                sai2AutoQueue.push(...list);
                if (!sai2AutoOpts) sai2AutoOpts = sai2Opts;
              }
            } else if (fmt === 'kbundle') {
              const made = BC.convert.makeKritaBundle(list, commonOpts(rec));
              outFiles.push({ name: uniqueFile(base, '.bundle'), data: made.bytes });
              if (made.warnings && made.warnings.length) warnings.push(...made.warnings);
            } else if (fmt === 'gih') {
              /* 【第189轮】GIMP 的 .gih 是「一支笔刷的多 cell 数组」，GIMP 内部
                 gimp_brush_pipe_select_brush 每次落笔只从里面挑一个 cell 给画笔用。
                 以前把整组塞进一个 pipe，用户在 GIMP 里只拿到一支「每次落笔换图案」的笔刷，
                 不是 N 支笔刷。改成逐支输出（同名自动加 _2 后缀）。
                 单支笔刷若开了散布，makeGih 内部会做成「N 个偏移副本 + sel0:random」。 */
              const made = BC.convert.makeGihFiles(list, commonOpts(rec, fmt));
              for (const f of made.files) {
                if (f.frame && list[f.sourceIndex]) gihFrames.set(list[f.sourceIndex], f.frame);
                const name = opts.prefix ? BC.convert.sanitizeName(opts.prefix + f.name, 0, true) : f.name;
                appendGimp(f, job.dir + name, '.gih', allocate);
              }
              for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
            } else if (fmt === 'painter') {
              const made = BC.convert.makePainter(list, commonOpts(rec), sourceName);
              outFiles.push({ name: uniqueFile(base, '.brushcategory'), data: made.bytes });
              for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
            } else if (fmt === 'ibispaint') {
              const made = BC.convert.makeIbisPaintPack(list, commonOpts(rec));
              outFiles.push({ name: uniqueFile(base, made.ext || '.ipv'), data: made.bytes });
              for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
            } else if (fmt === 'mbini') {
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const made = BC.convert.makeMediBangIniPack([b], commonOpts(rec));
                  for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
                  const bname = BC.convert.sanitizeName(opts.prefix + (b.name || 'medibang'), 0, true);
                  outFiles.push({ name: uniqueFile(bname, '.zip'), data: made.bytes });
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
            } else if (fmt === 'medibang') {
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const made = BC.convert.makeMediBangBrush(b, commonOpts(rec));
                  for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
                  const bname = BC.convert.sanitizeName(opts.prefix + (b.name || 'medibang'), 0, true);
                  outFiles.push({ name: uniqueFile(bname, '.zip'), data: made.bytes });
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
            } else if (fmt === 'png') {
              const made = BC.convert.makeTipPngPack(list, commonOpts(rec));
              outFiles.push({ name: uniqueFile(base, '.zip'), data: made.bytes });
              for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
            } else if (fmt === 'texture_png') {
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const bname = BC.convert.sanitizeName(opts.prefix + (b.name || 'brush'), 0, true);
                  emitTexturePng(b, bname);
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
            } else if (fmt === 'gopaint_set') {
              // 文件名可带导出的日期；不能在未要求改名时把它写成 App 内的组名。
              const rawGroup = list[0]?._rawGoGroup;
              const knownNative = rawGroup?.name && list.every(b => b._rawGoGroup === rawGroup);
              const label = (opts.prefix || '') + (knownNative ? rawGroup.name : (rec.batchGroup || sourceName));
              // 明确分批时每份拥有不同内组名（从 1 编起），避免导入时看成同一个组。
              // 只勾原生组的一部分而不分批时，仍用原组名，不能换成带日期的文件名。
              const groupName = job.setName ? goGroupName(job.setName, false)
                : rec.batchSubset ? goGroupName(label, true)
                : !knownNative ? goGroupName(label, false) : label;
              const made = BC.convert.makeGoPaintGroup(list, Object.assign({}, commonOpts(rec, fmt), { groupName }));
              outFiles.push({ name: uniqueFile(base, '.gobrushes'), data: made.bytes });
              noteGoPaint(fmt, list, made);
            } else if (fmt === 'gopaint') {
              for (const b of list) {
                if (state.cancelRequested) break;
                await sleep(0);
                if (state.cancelRequested) break;
                try {
                  const made = BC.convert.makeGoPaintBrush(b, commonOpts(rec, fmt));
                  outFiles.push({ name: uniqueFile(BC.convert.sanitizeName(opts.prefix + (b.name || 'gopaint'), 0, true), '.gobrush'), data: made.bytes });
                  noteGoPaint(fmt, [b], made);
                } catch (e) {
                  if (e && e.code === 'ABORTED') { state.cancelRequested = true; break; }
                  failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
                }
              }
            } else if (fmt === 'gopaint_abr') {
              const made = BC.convert.makeGoPaintAbr(list, commonOpts(rec, fmt));
              outFiles.push({ name: uniqueFile(base, '.abr'), data: made.bytes });
            } else if (fmt === 'udongman') {
              const made = BC.convert.makeUdongmanPack(list, commonOpts(rec));
              outFiles.push({ name: uniqueFile(base, '.abr'), data: made.bytes });
              outFiles.push({ name: uniqueFile(base + '_优动漫导入说明', '.txt'), data: BC.util.utf8Encode(made.importGuide) });
              warnings.push(...made.warnings);
            } else if (fmt === 'udongman_sut') {
              const made = BC.convert.makeUdongmanSutPack(list, commonOpts(rec));
              // 第201轮（第189轮审查 P2-#21）：目录名也走 uniqueFile，两个同名源各自一个目录，不再混在一起互相覆盖
              const dir = uniqueFile(base + '_优动漫SUT', '/');
              for (const f of made.files) {
                const file = { name: dir + f.name, data: f.data };
                if (sink) file.batchSutDir = dir;
                outFiles.push(file);
              }
              const guide = BC.util.utf8Encode(made.importGuide);
              if (sink && made.files.length) {
                outFiles.push({ name: dir + '导入说明.txt', data: guide, batchSutDir: dir });
              } else {
                outFiles.push({ name: uniqueFile(base + '_优动漫SUT导入说明', '.txt'), data: guide });
              }
              warnings.push(...made.warnings);
            } else if (fmt === 'udongman_mtd') {
              const made = BC.convert.makeUdongmanMtdPack(list, commonOpts(rec));
              outFiles.push({ name: uniqueFile(base, '.mtd'), data: made.bytes });
              outFiles.push({ name: uniqueFile(base + '_优动漫MTD导入说明', '.txt'), data: BC.util.utf8Encode(made.importGuide) });
              warnings.push(...made.warnings);
            } else if (fmt === 'tpl') {
              const made=BC.convert.makeTplPack(list,commonOpts(rec, fmt));
              outFiles.push({name:uniqueFile(base,'.tpl'),data:made.bytes});
              warnings.push(...made.warnings);
            } else if (fmt === 'abr') {
              // 源就是 .abr 且整包导出时：原样透传，100% 保留文件夹分组 / 动态 / 计算画笔
              const isAbrSource = /^abr$/i.test(rec.kind || '') || /\.abr$/i.test(rec.name || '');
              const allSelected = !rec.batchSubset && rec.brushes && list.length === rec.brushes.length;
              const rebindTextures = opts.textureMode === 'pattern' && commonPatRefs &&
                list.some(function (b) { return b.hasTexture && commonPatRefs.has(BC.convert.textureKey(b)); });
              const disableActiveTexture = opts.grainBake === false && list.some(b => b.hasTexture);
              const unchangedSettings = opts.sizeScale === 1 && !(opts.spacingOverride > 0) &&
                opts.pressureMode === 'auto' && opts.fidelity !== false && !disableActiveTexture;
              const unchangedBrushes=list.every(function(b){return b._rawBrushState && b._rawBrushState===BC.util.brushFingerprint(b);});
              // An explicit bake layout still needs a brush file. The
              // unchanged-source skip applies only to the default layout.
              const exportBakeLayout = opts.textureMode === 'bake' && (opts.target === 'abr' ||
                (opts.target === 'all' && opts.grainBake !== false && list.some(b => b.hasTexture)));
              if (!rec.abrGroupPrefixes && !folderFallback && isAbrSource && allSelected && unchangedSettings &&
                  unchangedBrushes && !rebindTextures && !exportBakeLayout) {
                // 明确选择 ABR 时，原样也是有效输出。需确认同一原包的每支都在原位，
                // 且仍是解析时的指纹；不能只看文件名和当前列表长度。
                const pack = list[0]._rawAbrPack;
                if (opts.target === 'abr' && opts.textureMode === 'pattern' && !rec.batchSubset &&
                    pack?.bytes?.length && pack.count === list.length && list.every((b, i) =>
                      b.source === 'abr' && b._rawAbrPack === pack && b._rawAbrIndex === i && b._rawAbrBase === b._rawBrushState)) {
                  const original = BC.convert.makeAbrPassthrough(pack.bytes);
                  outFiles.push({ name: uniqueFile(base, '.abr'), data: original.bytes });
                  // 还原优先保留原采样图，用户主动调低上限时不能让人误以为已缩小。
                  const limit = opts.tipSize;
                  const exceeds = tip => tip && Math.max(tip.w, tip.h) > limit;
                  const overLimit = limit > 0 && limit < 2048 && list.some(b =>
                    (b._rawSample && exceeds(b.tip)) || (b.dualBrush?.uuid && exceeds(b.dualTip)));
                  if (overLimit) {
                    warnings.push((rec.name || 'ABR') +
                      '：已原样导出整包 ABR，未应用 ' + limit + ' px 上限；如需缩小采样图，请关闭「还原优先」再导出');
                  }
                } else {
                  skippedAbr += list.length;
                  warnings.push((rec.name || 'ABR') + '：源文件已经是 .abr 且整包导出，跳过（如需筛选/拆分，请只勾选部分笔刷）');
                }
              } else {
                /* 【第285轮】ABR 整包同样改走逐支 await 的异步版：容器仍是一次写出，
                   但每支之间让出线程 —— 503 支的大包以前点取消要等整包算完才轮得到事件循环。 */
                const abrOpts = commonOpts(rec, fmt);
                if (rec.abrGroupPrefixes) {
                  abrOpts.abrGroupPrefixes = rec.abrGroupPrefixes;
                  abrOpts.abrGroupSourceIds = rec.abrGroupSourceIds;
                }
                let made;
                if (BC.convert.makeAbrPackAsync) {
                  made = await BC.convert.makeAbrPackAsync(list, abrOpts, {
                    onBrush: function (i, n) {
                      const nm = list[i] && list[i].name ? list[i].name : '';
                      setProgress(Math.min(0.98, (doneCount + (i + 1) / Math.max(1, n) * list.length) / Math.max(1, totalBrushes)),
                        '正在打包 abr ' + (i + 1) + '/' + n + (nm ? '：' + nm : ''));
                    },
                    shouldAbort: function () { return state.cancelRequested; }
                  });
                } else {
                  made = BC.convert.makeAbrPack(list, abrOpts);
                }
                if (exportBakeLayout && (!(made?.count > 0) || !made.bytes?.length)) {
                  throw new Error('没有生成可导出的 ABR 笔刷');
                }
                outFiles.push({ name: uniqueFile(base, '.abr'), data: made.bytes });
                if (made.patternWarning && !warnings.includes(made.patternWarning)) warnings.push(made.patternWarning);
                for (const w of made.warnings || []) if (!warnings.includes(w)) warnings.push(w);
                if (rec.abrGroupPrefixes && list.some((b, i) => rec.abrGroupPrefixes[i].length || groupPath(b).length)) {
                  warnings.push('已将目录和原有分组写入 ABR。请在 Photoshop 的「画笔」面板导入 .abr 文件。');
                }
              }
            } else {
              let packList = list;
              let packPrefixes = nativePrefixes;
              let pairNote = false;
              const compactPrimaries = new Set();
              const compactSources = new Map();
              const fallbackBrushes = new Map();
              // 默认每支输出一条，安全时内嵌，否则用原始笔刷回退。
              /* 【第293轮 R293-01（WorkBuddy 真机）】颗粒要写成独立纹理层的笔刷**不拆双笔**——
                 拆出来的辅助笔是不透明无纹理的实心尖，会把颗粒整片压平（0.0622 → 0.0232）。
                 判据要看 bruGrainLayer / fidelity / sizeScale，所以把 commonOpts 传进去。 */
              const coForPair = commonOpts(rec, fmt);
              if (!opts.dualPair) coForPair.dualBake = true;
              const autoPair = opts.dualPair !== false && BC.convert.dualNeedsPair &&
                list.some(function (b) { return singleDual(b) || BC.convert.dualNeedsPair(b, coForPair); });
              if ((opts.bruEmbed === false || autoPair) && opts.dualPair !== false && BC.convert.buildBruDualPairBrushes) {
                /* 【第275轮修正（WorkBuddy 复核 P1）】以前只要 autoPair 为真，这段就把**所有** dualOn 的
                   笔刷都拆开——连 BRU 原生双笔（f119+f121 本来就自洽）也一起拆，混包里凭空多出条目。
                   现在逐支判定：只有「非 BRU 源」才拆；只有用户显式选「主笔+辅助条目」(bruEmbed=false)
                   时才拆全部。 */
                const splitAllDual = opts.bruEmbed === false;
                packList = [];
                if (packPrefixes) packPrefixes = [];
                for (let i = 0; i < list.length; i++) {
                  const b = list[i];
                  if (packPrefixes) packPrefixes.push(nativePrefixes[i]);
                  const compact = singleDual(b);
                  const fallback = compact ? BC.convert.bruCompactFallback(b, coForPair) : null;
                  const shouldSplit = b && b.dualOn && b.dualTip &&
                    (compact ? !fallback : splitAllDual || (BC.convert.dualNeedsPair && BC.convert.dualNeedsPair(b, coForPair)));
                  if (shouldSplit) {
                    const pair = BC.convert.buildBruDualPairBrushes(b, coForPair);
                    if (pair) {
                      packList.push(pair.primary, pair.secondary);
                      if (compact) {
                        compactPrimaries.add(pair.primary);
                        compactSources.set(pair.primary, b);
                      } else pairNote = true;
                      if (packPrefixes) packPrefixes.push(nativePrefixes[i]);
                      continue;
                    }
                  }
                  if (compact) {
                    const info = fallback || BC.convert.bruCompactFallback(b, coForPair, true);
                    const entry = bruFallbackBrush(b, info);
                    fallbackBrushes.set(entry, { brush: b, info });
                    packList.push(entry);
                  } else packList.push(b);
                }
              }
              /* 【第281轮】整包导出改走**逐支 await** 的异步版本：
                 同一套建包逻辑（产出与同步版逐字节相同），但每支之间让出线程，取消按钮才点得动。
                 以前这里是一次同步重活，点取消要等整包算完才排得上队。 */
              const bruOpts = Object.assign({}, coForPair, { embedSubTip: opts.bruEmbed !== false });
              if (compactPrimaries.size) bruOpts._compactPrimaries = compactPrimaries;
              if (packPrefixes) {
                if (packList.length > 3000) throw new Error('拆分双笔后超过 3000 支，请改为每 100 支一包再试');
                bruOpts.bruGroupPrefixes = packPrefixes;
                bruOpts.bruGroupName = rec.bruGroupName || rec.baseName;
              } else if ((bruFallback || deepBruSources.has(rec)) && !groupedBru) bruOpts.bruGrouping = false;
              noteBurntOutline(packList, bruOpts);
              // 仅替换本轮生成的失败对：主条目原位回退，移除辅助条目及它的分组索引。
              let made;
              while (packList.length) {
                if (BC.convert.makeBruPackAsync) {
                  made = await BC.convert.makeBruPackAsync(packList, bruOpts, {
                    onBrush: function (i, n) {
                      const nm = packList[i] && packList[i].name ? packList[i].name : '';
                      setProgress(Math.min(0.98, (doneCount + (i + 1) / Math.max(1, n) * packList.length) / Math.max(1, totalBrushes)),
                        '正在转换 ' + (i + 1) + '/' + n + (nm ? '：' + nm : ''));
                    },
                    shouldAbort: function () { return state.cancelRequested; }
                  });
                } else {
                  made = BC.convert.makeBruPack(packList, bruOpts);
                }
                if (!compactPrimaries.size || made.compactDualCount === compactPrimaries.size) break;
                const entries = new Map((made.meta || []).map(item => [item.bruUuid, item]));
                const omit = new Set(), replacements = new Map();
                for (const primary of compactPrimaries) {
                  const sub = primary.bruDualSubBrush;
                  const main = entries.get(primary.bruUuid);
                  if (main?.bruDualEnabled && main.embeddedSubPng?.length && !entries.has(sub.bruUuid)) continue;
                  const source = compactSources.get(primary);
                  const info = BC.convert.bruCompactFallback(source, coForPair, true);
                  const entry = bruFallbackBrush(source, info);
                  replacements.set(primary, entry);
                  omit.add(sub);
                  compactPrimaries.delete(primary);
                  fallbackBrushes.set(entry, { brush: source, info });
                }
                if (!replacements.size) throw new Error('双笔单条写出数量不一致');
                if (packPrefixes) bruOpts.bruGroupPrefixes = packPrefixes = packPrefixes.filter((_, i) => !omit.has(packList[i]));
                packList = packList.filter(item => !omit.has(item)).map(item => replacements.get(item) || item);
              }
              if (!packList.length) continue;
              if (packPrefixes && !made.bruGroups) throw new Error('未能保留分组，请改用「按原文件分别打包」或分批导出');
              outFiles.push({ name: uniqueFile(base, '.bru'), data: made.bytes });
              if (made.bruGroups && !bruFallback) {
                const message = '已把分组写入 BRU。请在画世界 Pro 3.5.0 中导入 .bru 文件。';
                if (!warnings.includes(message)) warnings.unshift(message);
              }
              noteBruTexture(list, made);
              if (opts.dualPair === false && packList === list && made.count === list.length &&
                  Array.isArray(made.meta) && made.meta.length === list.length) {
                made.meta.forEach((row, i) => {
                  if (row?.bruStaticDualOutcome) noteBruFallback(list[i], row.bruStaticDualOutcome, row);
                });
              }
              // 仅为附带的参数对比页记录最终湿边/混色开关，不保留图像或重新解码。
              // 内嵌时校验两层 UUID；拆对、回退、透传或输出顺序不明时继续按预检说明。
              if (opts.compareReport && opts.target === 'bru' && !pairNote && !fallbackBrushes.size &&
                  made.count === list.length && Array.isArray(made.meta) && made.meta.length === list.length &&
                  (made.compactDualCount || 0) === compactPrimaries.size) {
                const ink = row => ({ wetEdgesOn: row.wetEdgesOn, smudgeOn: row.smudgeOn });
                for (let i = 0, j = 0; i < list.length; i++) {
                  const source = list[i], row = made.meta[i], primary = packList[j++];
                  const paired = compactPrimaries.has(primary), helper = paired && packList[j++];
                  if (!row || row._rawMeta || source.source !== 'procreate' || source._bruExtra || source._nativeDualFromBru) continue;
                  if (!paired) {
                    if (list.length === 1 && source === primary && !source.dualOn && !row.bruDualSubBrush)
                      bruInkOutcomes.set(source, { main: ink(row) });
                    continue;
                  }
                  const sub = row.bruDualSubBrush;
                  if (compactSources.get(primary) !== source || !primary.bruUuid || row.bruUuid !== primary.bruUuid ||
                      !row.bruDualEnabled || !row.embeddedSubPng?.length || !row.bruDualRefUuid ||
                      !helper?.bruUuid || sub?.bruUuid !== helper.bruUuid || sub.pkgId !== row.bruDualRefUuid || sub._rawMeta) continue;
                  bruInkOutcomes.set(source, { main: ink(row), sub: ink(sub) });
                }
              }
              if (fallbackBrushes.size) {
                const helpers = new Set(Array.from(compactPrimaries, p => p.bruDualSubBrush));
                let written = 0;
                for (const brush of packList) {
                  if (helpers.has(brush)) continue;
                  const fallback = fallbackBrushes.get(brush);
                  if (fallback) noteBruFallback(fallback.brush, fallback.info, made.meta?.[written]);
                  written++;
                }
              }
              const nativeDual = list.some(b => b.source === 'bru' && b.dualOn && b.dualTip);
              if (pairNote) warnings.push('画世界双笔刷：主笔旁的「原笔刷名_副笔尖」是关联辅助笔尖，请选择主笔使用；辅助条目并非重复笔刷，删除会影响双笔效果');
              else if (!opts.bruSingleEntry && opts.bruEmbed !== false &&
                  list.some(b => b.dualOn && b.dualTip && !bruOutcomes.has(b))) {
                /* 【第274轮】这句以前对所有双笔刷都说「已内嵌副笔尖」，但非 BRU 源（Procreate/ABR）
                   走的是**烘焙**：第181轮真机实测，把 Procreate 副笔直接内嵌成画世界双笔会「重影」
                   （Procreate 副笔是与主笔混合，画世界双笔是各落一次），所以非 BRU 源一律烘进笔尖 + 关 f119。
                   提示必须说实话，否则用户以为拿到了原生双笔。 */
                const proDual = list.filter(b => b.dualOn && b.dualTip && b.source !== 'bru' &&
                  !b._nativeDualFromBru && !bruOutcomes.has(b)).length;
                if (proDual) {
                  warnings.push('画世界：' + proDual + (opts.dualPair && !opts.dualBake
                    ? ' 支双笔刷已关闭合成，仅保留主笔。'
                    : ' 支双笔刷的副笔按「与主笔混合」烘进了笔尖（静态合成），不再是独立双层。') +
                    (opts.dualPair ? '这是为了保留笔尖纹理。' : '可将「Procreate / PS 双笔处理」恢复为默认。') +
                    '要画世界原生双笔，把「双笔刷写法」改成「主笔+辅助条目」');
                } else if (!nativeDual) {
                  warnings.push('画世界双笔刷已内嵌副笔尖，不额外增加辅助笔刷条目；整包文件仍可包含多支主笔刷。');
                }
              }
            }
          } catch (e) {
            /* 取消是正常路径：不要把「已取消」当成一支支失败列出来 */
            if (e && e.code === 'ABORTED') {
              state.cancelRequested = true;
              break;
            }
            list.forEach(b => {
              failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
              if (fmt === 'bru') bruOutcomes.set(b, { route: 'failed', reason: e.message });
            });
          }
          await sleep(0);
        }
        if (state.cancelRequested) break;
        doneCount += list.length;
        setProgress(doneCount / totalBrushes, '已完成 ' + doneCount + '/' + totalBrushes);
        await sleep(0);
        continue;
      }
      // 逐支：原目录 / 用户勾选的来源文件夹 / 笔刷自带分组。网页散件下载不能保留目录。
      const sourceDir = opts.groupBySource && rec.baseName
        ? outer + folderNamer(outer, rec.batchSource || rec)(rec.baseName) + '/' : outer;
      for (let i = 0; i < list.length; i++) {
        /* 【第273轮】逐支检查取消：非打包路径也要能被「取消」打断（整包路径见上面的 fmt 循环） */
        if (state.cancelRequested) break;
        await sleep(0);
        if (state.cancelRequested) break;
        const b = list[i];
        setProgress((doneCount + 0.5) / totalBrushes, '正在转换 ' + (doneCount + 1) + '/' + totalBrushes + '：' + (b.name || ''));
        const brushTag = (b.name || '').trim();
        const composed = (opts.prefix || '') + (brushTag || rec.baseName || ('笔刷 ' + String(i + 1).padStart(2, '0')));
        const base = BC.convert.sanitizeName(composed, doneCount, true);
        const groups = groupPath(b);
        for (const fmt of targets) {
          // Let a cancellation reach us between formats of the same brush.
          if (fmt !== targets[0]) await sleep(0);
          if (state.cancelRequested) break;
          // 逐支 ABR 内保留完整原生层级，brushset 内只存末级名，不能重复加到 ZIP。
          const external = fmt === 'abr' ? [] : fmt === 'brushset' ? groups.slice(0, -1) : groups;
          const folder = sourceDir + groupDir(external, sourceDir);
          if (folder) hasFolders = true;
          try {
            if (fmt === 'texture_png') { emitTexturePng(b, folder + base); continue; }
            const co = commonOpts(rec, fmt);
            if (fmt === 'bru' && !opts.dualPair) co.dualBake = true;
            const compact = fmt === 'bru' && singleDual(b);
            const fallback = compact ? BC.convert.bruCompactFallback(b, co) : null;
            if (fmt === 'bru' && opts.dualPair !== false && BC.convert.dualNeedsPair &&
                (compact ? !fallback : BC.convert.dualNeedsPair(b, co)) && BC.convert.makeBruDualPair) {
              if (compact) co.bruSingleEntry = true;
              const autoPair = BC.convert.makeBruDualPair(b, co);
              if (autoPair && (!compact || autoPair.count === 1)) {
                outFiles.push({ name: uniqueFile(folder + base, '.bru'), data: autoPair.bytes });
                noteBruTexture([b], autoPair);
                if (!compact) warnings.push('Procreate/PS 双笔刷已输出为主笔 + 「' + base + '_副笔尖」辅助条目，请选主笔使用，别删辅助条目');
                continue;
              }
            }
            if (compact) {
              const finalFallback = fallback || BC.convert.bruCompactFallback(b, co, true);
              const made = BC.convert.makeBru(bruFallbackBrush(b, finalFallback), Object.assign({}, co, { embedSubTip: false }));
              outFiles.push({ name: uniqueFile(folder + base, '.bru'), data: made.bytes });
              noteBruTexture([b], made);
              noteBruFallback(b, finalFallback, made.meta);
              continue;
            }
            if (fmt === 'bru' && opts.bruEmbed !== false && b.dualTip && BC.convert.makeBru) {
              const made = BC.convert.makeBru(b, Object.assign({}, co, { embedSubTip: true }));
              outFiles.push({ name: uniqueFile(folder + base, '.bru'), data: made.bytes });
              noteBruTexture([b], made);
              if (made.meta?.bruStaticDualOutcome) noteBruFallback(b, made.meta.bruStaticDualOutcome, made.meta);
              else if (b.source !== 'bru' && !b._nativeDualFromBru) warnings.push('副笔已合成进单一笔尖，不再是独立双层。');
              continue;
            }
            if (fmt === 'bru' && opts.dualPair !== false && b.dualOn && b.dualTip && BC.convert.makeBruDualPair) {
              const pair = BC.convert.makeBruDualPair(b, co);
              if (pair) {
                outFiles.push({ name: uniqueFile(folder + base, '.bru'), data: pair.bytes });
                noteBruTexture([b], pair);
                warnings.push('双笔刷已输出为主笔及「原笔刷名_副笔尖」辅助条目，请选择主笔使用，保留关联辅助条目');
                continue;
              }
            }
            const made = fmt === 'udongman'
              ? BC.convert.makeUdongmanPack([b], co)
              : fmt === 'udongman_sut'
              ? BC.convert.makeUdongmanSutPack([b], co)
              : fmt === 'udongman_mtd'
              ? BC.convert.makeUdongmanMtdPack([b], co)
              : fmt === 'abr'
              ? BC.convert.makeAbrPack([b], co)
              : fmt === 'tpl' ? BC.convert.makeTplPack([b],co)
              : fmt === 'gopaint' ? BC.convert.makeGoPaintBrush(b, co)
              : fmt === 'gopaint_set' ? BC.convert.makeGoPaintGroup([b], Object.assign({}, co, {
                groupName: originalSingleGoGroupName(b) || goGroupName(b.name || '笔刷组', false)
              }))
              : fmt === 'gopaint_abr' ? BC.convert.makeGoPaintAbr([b], co)
              : fmt === 'brushset' ? BC.convert.makeProcreateBrushset([b], Object.assign({}, co, { setName: groups[groups.length - 1] }))
              : fmt === 'brush' ? BC.convert.makeProcreateBrush(b, co)
              : fmt === 'gbr' ? BC.convert.makeGbr(b, co)
              : fmt === 'prbr' ? BC.convert.makePrbr(b, co)
              : fmt === 'gdyn' ? BC.convert.makeGdyn(b, co)
              : fmt === 'bs' ? BC.convert.makeBs(b, co)
              : fmt === 'myb' ? BC.convert.makeMyb(b, co)
              : fmt === 'ibispaint' ? BC.convert.makeIbisPaintPack([b], co)
              : fmt === 'sai2' ? BC.convert.makeSai2Pack([b], co)
              : fmt === 'kbundle' ? BC.convert.makeKritaBundle([b], co)
              : fmt === 'gih' ? BC.convert.makeGih([b], co)
              : fmt === 'painter' ? BC.convert.makePainter([b], co, b.name)
              : fmt === 'mbini' ? BC.convert.makeMediBangIniPack([b], co)
              : fmt === 'medibang' ? BC.convert.makeMediBangBrush(b, co)
              : fmt === 'png' ? BC.convert.makeTipPng(b, co)
              : BC.convert.makeBru(b, co);
            const extOut = { painter: '.brushcategory', kbundle: '.bundle', sai2: '.zip', medibang: '.zip', mbini: '.zip',
              ibispaint: made.ext || '.ipv',
              udongman: '.abr', udongman_sut: '.sut', udongman_mtd: '.mtd', gopaint: '.gobrush', gopaint_abr: '.abr', gopaint_set: '.gobrushes' }[fmt] || ('.' + fmt);
            if (fmt === 'gih' && made.frame) gihFrames.set(b, made.frame);
            if (fmt === 'gbr' || fmt === 'gih') appendGimp(made, folder + base, extOut, uniqueFile);
            else if (fmt === 'prbr') appendPrbr(made, folder + base, uniqueFile);
            else outFiles.push({ name: uniqueFile(folder + base, extOut), data: made.bytes });
            if (fmt === 'bru') {
              noteBruTexture([b], made);
              if (made.meta?.bruStaticDualOutcome) noteBruFallback(b, made.meta.bruStaticDualOutcome, made.meta);
              noteBurntOutline([b], co);
            }
            if (fmt === 'sai2' && !opts.sai2Native) {
              sai2AutoQueue.push(b);
              if (!sai2AutoOpts) sai2AutoOpts = co;
            }
            if (fmt === 'abr' && made.patternWarning && warnings.indexOf(made.patternWarning) < 0) warnings.push(made.patternWarning);
            /* 第165轮：所有 writer 的不可保真提示统一收集（原先只有 tpl）。
               GIH/MDP 等纯位图格式回读会静默重置尺寸与间距，互转时尤其需要提示。 */
            if (fmt === 'gopaint' || fmt === 'gopaint_set') noteGoPaint(fmt, [b], made);
            else if (made.warnings && made.warnings.length) made.warnings.forEach(w => { if (warnings.indexOf(w) < 0) warnings.push(w); });
            if (fmt === 'udongman') {
              if (!outFiles.some(f => f.name === '优动漫导入说明.txt')) outFiles.push({ name: '优动漫导入说明.txt', data: BC.util.utf8Encode(made.importGuide) });
              made.warnings.forEach(w => { if (warnings.indexOf(w) < 0) warnings.push(w); });
            }
            if (fmt === 'udongman_sut') {
              if (!outFiles.some(f => f.name === '优动漫SUT导入说明.txt')) outFiles.push({ name: '优动漫SUT导入说明.txt', data: BC.util.utf8Encode(made.importGuide) });
              made.warnings.forEach(w => { if (warnings.indexOf(w) < 0) warnings.push(w); });
            }
            if (fmt === 'udongman_mtd') {
              if (!outFiles.some(f => f.name === '优动漫MTD导入说明.txt')) outFiles.push({ name: '优动漫MTD导入说明.txt', data: BC.util.utf8Encode(made.importGuide) });
              made.warnings.forEach(w => { if (warnings.indexOf(w) < 0) warnings.push(w); });
            }
            if (fmt === 'png') {
              // 说明用本次导出的实际画幅和建议参数，不把画笔直径误当成 PNG 尺寸。
              const manual = { ...b, tip: { w: made.w, h: made.h },
                sizePx: made.meta.sizePx, spacingPct: made.meta.spacingPct,
                pressureSize: co.pressure ?? (b.pressureSize === undefined ? !!b.pressure : !!b.pressureSize),
                pressureOpacity: co.pressure === false ? false : b.pressureOpacity };
              const guide = 'PNG 只保存笔尖图像；画笔尺寸、间距和压感需在目标软件中手动设置。\n\n';
              outFiles.push({
                name: uniqueFile(folder + base + '_参数', '.txt'),
                data: BC.util.utf8Encode(guide + BC.convert.brushParamText([manual]))
              });
            }
          } catch (e) {
            if (e && e.code === 'ABORTED') {
              state.cancelRequested = true;
              break;
            }
            failed.push((b.name || '未命名') + '（.' + fmt + '）：' + e.message);
            if (fmt === 'bru') bruOutcomes.set(b, { route: 'failed', reason: e.message });
          }
        }
        if (state.cancelRequested) break;
        doneCount++;
        if (i % 3 === 2) await sleep(0);
      }
      if (state.cancelRequested) break;
      setProgress(doneCount / totalBrushes, '已完成 ' + doneCount + '/' + totalBrushes);
      await sleep(0);
    }

    if (!sink && typeof btnCancel !== 'undefined' && btnCancel) btnCancel.style.display = 'none';
    if (outputRecords !== records && state.cancelRequested && !deepBruSources.size) {
      // 取消整个原生包时不能只把未配套的 PAT 或报告当作成功结果。
      // 超层来源的 ZIP 成员各自独立，这种混合批次不丢已完成的独立文件。
      outFiles.length = 0;
      warnings.unshift(opts.library ? '已取消当前笔刷库' : opts.target === 'bru' ? '已取消当前 BRU 包' : '已取消当前 ABR 包');
    }
    if (state.cancelRequested && outFiles.length && outFiles.every(function (f) { return isAuxOutFile(f.name); })) {
      outFiles.length = 0;
    }
    // 取消后保留已完成的下载，清空或取消都不能再写入 SAI2 目录。
    if (!state.cancelRequested && state.clearToken === clearToken &&
        !opts.sai2Native && sai2AutoQueue.length && outFiles.length) {
      await autoSaveSai2ToFolder(sai2AutoQueue, sai2AutoOpts || {}).catch(function () { /* 已在内部记日志 */ });
    }
    warnings.push(...bruTextureNotes);
    try {
      if (outFiles.length && opts.compareReport !== false && BC.convert.buildCompareHtml) {
        const cmpHtml = BC.convert.buildCompareHtml(
          records.flatMap(r => r.brushes.filter(b => b.enabled !== false)),
          opts.target,
          { fileName: records.map(r => r.name).join(' + '), options: {...reportOptions(opts), gihFrames}, bruOutcomes, bruInkOutcomes, goPaintOutcomes }
        );
        outFiles.unshift({ name: '参数对比.html', data: new TextEncoder().encode(cmpHtml) });
      }
    } catch (e) { /* 对比页失败不影响转换 */ }
    if (!force) avoidOutputFolderConflicts(outFiles, warnings);
    setProgress(0.99, opts.packOut === false ? '正在保存文件…' : '正在准备输出文件…');
    await sleep(10);
    const onlyAux = outFiles.length > 0 && outFiles.every(function (f) { return isAuxOutFile(f.name); });
    const cancelled = !sink && state.cancelRequested && cancellationSummary(outFiles.length);
    if (!outFiles.length) {
      // 空批也要汇总：否则末批全部失败或跳过时，前一批的成功提示会掩盖问题。
      if (sink) {
        sink.push({ payload: [], warnings, doneCount, skippedTexture, skippedAbr, failed, fileCount: 0 });
        return;
      }
      // No downloadable report exists for an empty result. Replace the previous
      // batch's notes, and retain this batch's reasons after the toast goes away.
      const reason = failed[0] || warnings[0] || '请勾选至少一支笔刷，或确认源文件没有被全部跳过';
      const message = (failed.length ? '转换失败：' : '没有产生输出文件：') + reason;
      const notes = failed.map(failure => '转换失败：' + failure).concat(warnings);
      if (cancelled) notes.unshift(cancelled);
      else if (!notes.length) notes.push(message);
      state.lastWarnings = [...new Set(notes)];
      renderWarnings(false);
      if (cancelled) { toast(cancelled); return; }
      state.converting = false;
      try { if (typeof btnCancel !== 'undefined' && btnCancel) btnCancel.style.display = 'none'; } catch (e) { /* ignore */ }
      setProgress(null);
      render();
      toast(message, 8000);
      return;
    }
    if (onlyAux) {
      // 只生成了辅助文件（例如纹理 .pat / 参数文本）。原先这里直接 return，
      // 会把已生成的 .pat 丢掉、安装说明与报告也永远不落盘（#261）。
      warnings.push('本次没有生成笔刷文件，只生成了辅助文件（如纹理 .pat / 参数文本）；已按辅助文件打包');
    }
    // 输出体积提示：几百支大笔刷时提醒分批，避免浏览器内存爆掉
    let totalOut = 0;
    for (const f of outFiles) totalOut += (f.data && f.data.length) || 0;
    if (totalOut > 500 * 1024 * 1024) {
      warnings.push('本次输出约 ' + (totalOut / 1048576).toFixed(0) + 'MB，可能超出浏览器内存，建议分 2~3 批转换（每批 50~100 支）');
    } else if (totalOut > 200 * 1024 * 1024) {
      warnings.push('本次输出约 ' + (totalOut / 1048576).toFixed(0) + 'MB，若保存失败请分批转换');
    }
    // 网页散件下载、安卓 MediaStore 都只写文件名。真实目录可直写时仍走原路径。
    const bruFolderFallback = bruFallback || (deepBruSources.size ? '只支持父组和一级子组，超层的来源仍按原目录' : '');
    let folderZip = !!bruFolderFallback;
    if (bruFolderFallback) {
      warnings.unshift('画世界：' + bruFolderFallback + '，已改用 ZIP 分包。请先解压，再按目录导入。');
    } else if (!window.BrushDesktop && ((hasFolders && outFiles.some(f => f.name.indexOf('/') >= 0)) ||
               (splitGo && opts.packOut !== false && (sink || outFiles.length > 1)))) {
      const saver = window.BCSaver;
      const canChoose = !window.BrushNative && saver && saver.supportsDirectory && saver.supportsDirectory();
      const direct = canChoose && (opts.packOut === false || (saver.getDirectory && await saver.getDirectory()));
      folderZip = !direct;
      if (folderZip && !splitGo) warnings.unshift('已用 ZIP 保留子文件夹。请先解压，再按目录导入；压缩包目录不等于软件内的原生分组。');
    }
    if (splitGo) warnings.unshift('天生会画：' + (folderZip ? '请先解压 ZIP，' : '') +
      '按来源分组分别导入 .gobrushes。空组不生成，同名组加编号；文件夹不代表应用内嵌套。');
    if (hasFolders && !folderZip && (opts.target === 'bru' || opts.target === 'brushset' || opts.target === 'brush')) {
      warnings.unshift('输出目录已保留；尚未验证目标软件能自动建立多级分组，导入后可能需要手动整理。');
    } else if (!folderZip && splitGroups && !hasFolders && (opts.target === 'bru' || opts.target === 'brushset') &&
               outFiles.filter(f => f.name.endsWith('.' + opts.target)).length > 1) {
      warnings.push('已按组输出独立文件。请分别导入；目标软件内可能还需手动整理。');
    }
    let payload;
    if ((opts.packOut === false && !folderZip) || sink) {
      payload = outFiles;
    } else {
      // Count every output, including PAT and reports: 1–3 direct, 4+ ZIP.
      const mobileWeb = !window.BrushNative && !window.BrushDesktop && window.BCSaver &&
        window.BCSaver.isMobileBrowser && window.BCSaver.isMobileBrowser();
      if (!folderZip && exportWithoutZip(outFiles, onlyAux, mobileWeb, totalOut)) {
        // All platforms: 1–3 actual output files save directly, including PAT/reports.
        payload = outFiles.slice();
      } else {
      const ts = new Date();
      const pad = n => String(n).padStart(2, '0');
      const stamp = ts.getFullYear() + pad(ts.getMonth() + 1) + pad(ts.getDate()) + '_' + pad(ts.getHours()) + pad(ts.getMinutes());
      const bundleName = records.length === 1
        ? BC.convert.sanitizeName((opts.prefix || '') + (records[0].baseName || records[0].name.replace(/\.[^.]+$/, '') || '笔刷集'), 0, true)
        : outputBundleLabel(opts.target) + '_' + stamp;
      payload = packZipVolumes(outFiles, bundleName, opts.autoBatch !== false, warnings);
      }
    }
    const goPaintSaved = goPaintOutcomes.size ? {
      key: goPaintCompareKey(opts), selection: records.flatMap(r => r.brushes.filter(b => b.enabled !== false)),
      shapeLib: state.shapeLib, outcomes: goPaintOutcomes
    } : null;
    const dedupWarnings = () => {
      const seen = new Set();
      let write = 0;
      for (let i = 0; i < warnings.length; i++) {
        const w = warnings[i];
        if (!w || seen.has(w)) continue;
        seen.add(w);
        warnings[write++] = w;
      }
      warnings.length = write;
    };
    if (sink) {
      dedupWarnings();
      // 分批模式：只把这一批的结果交出去，由外层统一保存
      sink.push({ payload, folderZip, warnings, doneCount, skippedTexture, skippedAbr, failed, fileCount: outFiles.length, goPaintSaved });
      state.lastWarnings = warnings.slice();
      renderWarnings();
      state.converting = !!force;   // 分批时保持转换中，防止重复点击
      setProgress(null);
      render();
      return;
    }
    setProgress(0.995, opts.packOut === false ? '正在保存文件…' : '正在准备输出文件…');
    // #264 提示不再只活在 toast 里：转完就落盘到面板，保存失败也能看到
    if (cancelled) warnings.unshift(cancelled);
    dedupWarnings();
    state.lastWarnings = warnings.slice();
    renderWarnings();
    let savedMsg = '';
    try {
      lastSavedFiles = payload;
      savedMsg = await saveOutputs(payload, { packOut: folderZip || opts.packOut !== false });
    } catch (e) {
      setOutputLocation('本次保存失败', null);
      toast('保存失败：' + (e && e.message ? e.message : e), 7000);
      state.converting = false;
      setProgress(null);
      render();
      return;
    }
    state.converting = false;
    setProgress(null);
    render();
    if (savedMsg === null) { setOutputLocation('本次已取消保存', null); toast('已取消保存'); return; }
    if (savedMsg && String(savedMsg).indexOf('ERROR') === 0) {
      setOutputLocation('本次保存失败', null);
      toast('保存失败：' + String(savedMsg).slice(6), 7000);
      return;
    }
    if (goPaintSaved && !cancelled) state.lastGoPaintCompare = goPaintSaved;
    let msg = onlyAux ? '仅保存了 ' + outFiles.length + ' 个辅助文件，未生成笔刷' :
      '完成：' + outFiles.length + ' 个文件（共 ' + doneCount + ' 支笔刷）';
    if (cancelled) msg = cancelled;
    if (failed.length) msg += '，' + failed.length + ' 支失败';
    if (!cancelled && warnings.length) msg += '｜' + warnings[0] + (warnings.length > 1 ? ' 等 ' + warnings.length + ' 条提示' : '');
    toast(msg + (savedMsg ? '｜' + savedMsg : ''), 9000);
    setOutputLocation(savedMsg);
    renderResultPanel();
  }

  function goPaintCompareKey(opts) {
    const batch = typeof $ === 'function' && $('#optBatchN');
    return JSON.stringify([opts, batch?.value || '0']);
  }

  // An output file must not occupy the same path as a retained source folder.
  // Name conflicts are resolved once, after gathering the whole export (all batches).
  function avoidOutputFolderConflicts(files, warnings) {
    const key = name => name.normalize('NFC').toLowerCase();
    const dirs = new Set(), reserved = new Set();
    for (const file of files) {
      const name = key(file.name);
      reserved.add(name);
      for (let slash = name.lastIndexOf('/'); slash > 0; slash = name.lastIndexOf('/', slash - 1)) {
        dirs.add(name.slice(0, slash));
      }
    }
    for (const dir of dirs) reserved.add(dir);
    const next = BC.util.createOutputFileNamer(reserved);
    let changed = 0, changedGoGroups = 0;
    for (const file of files) {
      const name = key(file.name);
      if (!dirs.has(name)) continue;
      const match = file.name.match(/^(.*?)(\.[^./]+)$/);
      const base = match ? match[1] : file.name, ext = match ? match[2] : '';
      let candidate;
      do { candidate = next(base, ext); } while (reserved.has(key(candidate)));
      file.name = candidate;
      reserved.add(key(candidate));
      if (ext.toLowerCase() === '.gobrushes') changedGoGroups++;
      else changed++;
    }
    if (changed) warnings.push('有 ' + changed + ' 个输出文件与文件夹同名，文件已加编号，目录未改名。');
    if (changedGoGroups) warnings.push('天生会画：与输出文件夹同名的 .gobrushes 文件已加编号，目录未改名。');
    return !!(changed || changedGoGroups);
  }

  function packZipVolumes(files, bundleName, autoBatch, warnings) {
    let totalOut = 0;
    for (const f of files) totalOut += (f.data && f.data.length) || 0;
    const LIMIT = 120 * 1024 * 1024;
    if (autoBatch !== false && totalOut > 200 * 1024 * 1024) {
      // 大输出自动分卷：每卷最多 120MB，避免浏览器一次分配超大 Buffer
      const vols = [];
      let cur = [], curSize = 0;
      for (const f of files) {
        const sz = (f.data && f.data.length) || 0;
        if (cur.length && curSize + sz > LIMIT) { vols.push(cur); cur = []; curSize = 0; }
        cur.push(f); curSize += sz;
      }
      if (cur.length) vols.push(cur);
      const out = vols.map(function (volFiles, i) {
        return { name: bundleName + '_' + (i + 1) + 'of' + vols.length + '.zip', data: BC.zip.write(volFiles) };
      });
      if (Array.isArray(warnings)) warnings.push('输出较大，已自动分成 ' + vols.length + ' 个 ZIP（每卷约 120MB）');
      return out;
    }
    return [{ name: bundleName + '.zip', data: BC.zip.write(files) }];
  }

  /* 每 N 支一个包 */
  /* n === 'group' 时按来源分组拆包 */
  function buildBrushChunks(n) {
    const flat = [];
    state.files.forEach(function (rec, ri) {
      const list = (rec.brushes || []).filter(function (b) { return b && b.enabled !== false; });
      list.forEach(function (b) { flat.push({ ri: ri, b: b }); });
    });
    if (!flat.length) return [];
    const toRecords = function (slice) {
      const byRec = new Map();
      slice.forEach(function (it) {
        if (!byRec.has(it.ri)) byRec.set(it.ri, { rec: state.files[it.ri], brushes: [] });
        byRec.get(it.ri).brushes.push(it.b);
      });
      const records = [];
      byRec.forEach(function (v) {
        records.push(Object.assign({}, v.rec, { batchSource: v.rec, brushes: v.brushes, batchSubset: v.brushes.length !== v.rec.brushes.length }));
      });
      return records;
    };
    /* 【第418轮（作者：Lead）】按分组拆包：画世界新版画笔库有「文件夹/子文件夹」，
       而组名取自 .bru 文件名 —— 每组一个包，导入后各自成群，便于收进同一文件夹。
       分组键由内核 groupBrushBuckets 决定（b.group → 未分组），保持出现顺序。 */
    if (n === 'group') {
      const options = getOpts();
      const byFolder = options.nativeFolders || options.library;
      const byBrush = new Map();
      const buckets = BC.convert.groupBrushBuckets(flat.map(function (it) {
        const dir = byFolder && state.files[it.ri].relDir;
        const native = Array.isArray(it.b.groupPath) ? it.b.groupPath : (it.b.group ? [it.b.group] : []);
        const key = dir ? { groupPath: dir.split('/').concat(native) } : it.b;
        byBrush.set(key, it);
        return key;
      }));
      const chunks = [];
      buckets.forEach(function (bk) {
        const slice = bk.list.map(function (b) { return byBrush.get(b); }).filter(Boolean);
        if (!slice.length) return;
        const records = toRecords(slice);
        if (bk.group) records.forEach(function (r) { r.batchGroup = bk.group; });
        chunks.push(records);
      });
      return chunks;
    }
    const chunks = [];
    for (let i = 0; i < flat.length; i += n) {
      chunks.push(toRecords(flat.slice(i, i + n)));
    }
    return chunks;
  }

  async function convertAllBatches() {
    if (state.converting) return;
    const sel = $('#optBatchN');
    const raw = sel ? String(sel.value || '') : '';
    /* 【第418轮（作者：Lead）】raw === 'group' 时按来源分组拆包：画世界新版画笔库支持
       「文件夹/子文件夹」，而组名取自 .bru 文件名 —— 每组一个包，导入后各自成群，
       用户拖一次就能收进同一个文件夹。其余取值仍是原来的「每 N 支一个包」。 */
    const byGroup = raw === 'group';
    const n = byGroup ? 0 : (Number(raw) || 0);
    if (!byGroup && n <= 0) return convertAllOnce(null);
    const chunks = buildBrushChunks(byGroup ? 'group' : n);
    if (chunks.length <= 1) return convertAllOnce(null);
    const orig = state.files;
    const sink = [];
    const directoryMap = new Map();
    const batchTarget = ($('#optTarget') || {}).value;
    const goPaintOutput = batchTarget === 'gopaint' || batchTarget === 'gopaint_set' || batchTarget === 'all';
    state.converting = true;
    state.cancelRequested = false;
    if (typeof btnCancel !== 'undefined' && btnCancel) { btnCancel.style.display = ''; btnCancel.disabled = false; btnCancel.textContent = '取消'; }
    render();
    try {
      for (let i = 0; i < chunks.length; i++) {
        if (state.cancelRequested) break;
        await convertAllOnce(sink, true, chunks[i], null, directoryMap);
      }
    } finally {
      state.files = orig;
      state.converting = false;
      if (typeof btnCancel !== 'undefined' && btnCancel) btnCancel.style.display = 'none';
    }
    const all = [];
    const nameKey = name => name.normalize('NFC').toLowerCase();
    // CSP writes members, not explicit directory entries. Name the whole
    // directory once per batch so the .sut files and their guide stay together.
    const reservedDirs = new Set();
    for (const batch of sink) {
      for (const file of batch.payload) if (file.batchSutDir) reservedDirs.add(nameKey(file.batchSutDir));
    }
    const uniqueDir = BC.util.createOutputFileNamer(reservedDirs);
    // Reserve numbered originals before allocating a common stem for a
    // resource and its optional preset. A raw tip can share the base name.
    const prbrStems = new Set();
    for (const batch of sink) for (const file of batch.payload)
      if (/\.prbr$/i.test(file.name)) prbrStems.add(nameKey(file.name.slice(0, -5)));
    const uniquePrbr = BC.util.createExportNamer(120, {reserved:prbrStems});
    const gimpStems = new Set();
    for (const batch of sink) for (const file of batch.payload)
      if (/\.(?:gbr|gih|gtp)$/i.test(file.name)) gimpStems.add(nameKey(file.name.slice(0, -4)));
    const uniqueGimp = BC.util.createExportNamer(120, {reserved:gimpStems});
    const pairedGimp = sink.some(batch => batch.payload.some(f => /\.gtp$/i.test(f.name)));
    for (const batch of sink) {
      const heads = new Map();
      for (const file of batch.payload) {
        if (!/\.prbr$/i.test(file.name)) continue;
        const stem = file.name.slice(0, -5);
        heads.set(stem, uniquePrbr(stem));
      }
      const dirs = new Map(), stamps = new Map();
      for (const file of batch.payload) {
        // Keep the resource suffix after the duplicate counter, even
        // when only some brushes have an embedded head.
        const pair = /^(.*)\.(prbr|head\.png)$/i.exec(file.name);
        if (pair && heads.has(pair[1])) {
          all.push({name:heads.get(pair[1]) + '.' + pair[2], data:file.data});
          continue;
        }
        if (pairedGimp && /\.(?:gbr|gih|gtp)$/i.test(file.name)) {
          const stem = file.name.slice(0, -4);
          if (!stamps.has(stem)) stamps.set(stem, uniqueGimp(stem));
          all.push({name:stamps.get(stem) + file.name.slice(-4), data:file.data});
          continue;
        }
        const dir = file.batchSutDir;
        if (!dir) { all.push(file); continue; }
        if (!dirs.has(dir)) dirs.set(dir, uniqueDir(dir.slice(0, -1), '/'));
        all.push({ name: dirs.get(dir) + file.name.slice(dir.length), data: file.data });
      }
      // 合并后立即释放各批 payload 引用，降低大批量转换的内存峰值
      batch.payload = null;
    }
    // 分批时每个组各有一批「先导入这个-组名-纹理.pat」：先按内容去掉完全重复的，其它保留（ABR 里的图案 ID 不会失效）
    const patKeys = new Set();
    for (let i = all.length - 1; i >= 0; i--) {
      if (!/\.pat$/i.test(all[i].name)) continue;
      const key = BC.util.md5(all[i].data);
      if (patKeys.has(key)) { all.splice(i, 1); continue; }
      patKeys.add(key);
    }
    // Different batches of the same source group have fresh pattern IDs, so
    // byte dedup alone cannot produce the one-PAT-per-group output contract.
    const groupPats = new Map(), mergedAway = new Set();
    for (const f of all) if (/\.pat$/i.test(f.name)) {
      const key = f.name.toLowerCase();
      if (!groupPats.has(key)) groupPats.set(key, []);
      groupPats.get(key).push(f);
    }
    for (const files of groupPats.values()) if (files.length > 1) {
      files[0].data = BC.convert.mergePatternFiles(files.map(f => f.data)).bytes;
      files.slice(1).forEach(f => mergedAway.add(f));
    }
    for (let i=all.length-1;i>=0;i--) if (mergedAway.has(all[i])) all.splice(i,1);
    all.sort(function (a, b) {
      const ap = /\.pat$/i.test(a.name) ? 0 : 1, bp = /\.pat$/i.test(b.name) ? 0 : 1;
      return ap - bp;
    });
    // Keep original names, including existing numbered names, across batches.
    const reservedNames = new Set(all.map(f => nameKey(f.name)));
    const uniqueFile = BC.util.createOutputFileNamer(reservedNames);
    all.forEach(function (f) {
      if (f.name.endsWith('/')) {
        f.name = uniqueFile(f.name.slice(0, -1), '/');
        return;
      }
      const m = f.name.match(/^(.*?)(\.[^./]+)$/);
      f.name = m ? uniqueFile(m[1], m[2]) : uniqueFile(f.name);
    });
    const warns = [];
    let done = 0, failedCount = 0, skippedTexture = 0, skippedAbr = 0;
    let firstFailure = '';
    sink.forEach(function (r) {
      r.warnings.forEach(function (w) { if (warns.indexOf(w) < 0) warns.push(w); });
      done += r.doneCount || 0;
      skippedTexture += r.skippedTexture || 0;
      skippedAbr += r.skippedAbr || 0;
      failedCount += (r.failed || []).length;
      if (!firstFailure && r.failed && r.failed.length) firstFailure = r.failed[0];
    });
    avoidOutputFolderConflicts(all, warns);
    // 汇总总输出体积并补充超大体积提示
    let totalOut = 0;
    for (const f of all) totalOut += (f.data && f.data.length) || 0;
    if (totalOut > 500 * 1024 * 1024) {
      const note = '本次输出约 ' + (totalOut / 1048576).toFixed(0) + 'MB，可能超出浏览器内存，建议分 2~3 批转换（每批 50~100 支）';
      if (warns.indexOf(note) < 0) warns.push(note);
    } else if (totalOut > 200 * 1024 * 1024) {
      const note = '本次输出约 ' + (totalOut / 1048576).toFixed(0) + 'MB，若保存失败请分批转换';
      if (warns.indexOf(note) < 0) warns.push(note);
    }
    // 只数去重后的实际文件（含说明等附件），一支多格式可能对应多项失败。
    const files = all.length;
    const issues = [];
    if (skippedTexture) issues.push('无纹理跳过 ' + skippedTexture + ' 支');
    if (skippedAbr) issues.push('原样 ABR 跳过 ' + skippedAbr + ' 支');
    if (failedCount) issues.push(failedCount + ' 项转换失败');
    const cancelled = state.cancelRequested && cancellationSummary(files);
    if (firstFailure) warns.unshift('转换失败：' + firstFailure);
    if (issues.length) warns.unshift(issues.join('，'));
    if (cancelled) warns.unshift(cancelled);
    else if (!files) warns.unshift('没有产生输出文件：' + (warns.shift() || '请检查所选笔刷'));
    if (warns.length) toast(warns[0], 6000);
    state.converting = false;
    setProgress(null);
    render();
    try {
      const folderZip = sink.some(batch => batch.folderZip);
      // Each child batch previews its own notes. The final panel must show
      // the complete set, even when a normal batch saved every brush.
      state.lastWarnings = Array.from(new Set(warns));
      renderWarnings(!!files);
      if (!all.length) return;
      const packOutMode = folderZip || !$('#optPack') || $('#optPack').value !== 'files';
      let outAll = all;
      // 汇总 ZIP 不同于各批格式本身生成的独立 ZIP。
      const combinedZip = packOutMode && (folderZip || files >= 4);
      if (combinedZip) {
        const ts = new Date();
        const pad = n => String(n).padStart(2, '0');
        const stamp = ts.getFullYear() + pad(ts.getMonth() + 1) + pad(ts.getDate()) + '_' + pad(ts.getHours()) + pad(ts.getMinutes());
        const bundleName = orig.length === 1
          ? BC.convert.sanitizeName((($('#optPrefix') || {}).value || '') + (orig[0].baseName || String(orig[0].name || '').replace(/\.[^.]+$/, '') || '笔刷集'), 0, true)
          : outputBundleLabel($('#optTarget') ? $('#optTarget').value : '') + '_' + stamp;
        const autoBatch = !$('#optAutoBatch') || $('#optAutoBatch').value !== '0';
        outAll = packZipVolumes(all, bundleName, autoBatch, warns);
        state.lastWarnings = Array.from(new Set(warns));
        renderWarnings(!!files);
      }
      lastSavedFiles = outAll;
      const savedMsg = await saveOutputs(outAll, { packOut: packOutMode });
      if (savedMsg === null) {
        setOutputLocation('本次已取消保存', null);
        toast('已取消保存');
        return;
      }
      if (savedMsg && String(savedMsg).indexOf('ERROR') === 0) throw new Error(String(savedMsg).slice(6));
      if (!cancelled && goPaintOutput) {
        const saved = sink.map(batch => batch.goPaintSaved).filter(Boolean);
        const first = saved[0];
        if (first && saved.every(part => part.key === first.key && part.shapeLib === first.shapeLib)) {
          state.lastGoPaintCompare = {
            ...first,
            selection: orig.flatMap(r => (r.brushes || []).filter(b => b.enabled !== false)),
            outcomes: new Map(saved.flatMap(part => [...part.outcomes]))
          };
        }
      }
      let msg = cancelled;
      if (!cancelled) {
        msg = all.every(f => isAuxOutFile(f.name))
          ? sink.length + ' 批仅生成 ' + files + ' 个辅助文件，未生成笔刷'
          : sink.length + ' 批，输入 ' + done + ' 支笔刷，生成 ' + files + ' 个文件';
        if (combinedZip) msg += '（已打成 ' + outAll.length + ' 个 ZIP）';
        else {
          const archives = all.reduce((n, f) => n + (/\.zip$/i.test(f.name) ? 1 : 0), 0);
          if (archives) msg += '（其中 ' + archives + ' 个 ZIP）';
        }
      }
      if (issues.length) msg += '，' + issues.join('，');
      toast(msg + (savedMsg ? '｜' + savedMsg : ''), 9000);
      setOutputLocation(savedMsg);
    } catch (e) {
      setOutputLocation('本次保存失败', null);
      toast('保存失败：' + (e && e.message ? e.message : e), 7000);
    }
  }

  async function convertAll(records, options) {
    if (isBusy()) return;
    state.activeJob = true;
    // Release the previous ZIP before allocating the next conversion output.
    lastSavedFiles = null;
    state.lastGoPaintCompare = null;
    // The status next to the new batch must not inherit an earlier save.
    setOutputLocation('本次尚未保存', null);
    renderResultPanel();
    updateConvertButton();
    try {
      if (records) await convertAllOnce(null, false, records, options);
      else if (getOpts().sai2Native) await convertAllOnce();
      else await convertAllBatches();
    } catch (e) {
      pushLog('CONVERT ' + (e && e.message ? e.message : e));
      toast('转换失败：' + friendlyError(e && e.message ? e.message : e), 7000);
    } finally {
      state.activeJob = false;
      state.converting = false;
      if (btnCancel) btnCancel.style.display = 'none';
      setProgress(null);
      render();
      renderResultPanel();
    }
  }

  /* Output saving is delegated to the environment adapter (window.BCSaver):
     web / desktop / android builds all load save-legacy.js
     （小红书小工具容器版已于 v2.5.57 停止支持，save-minitool.js 已删除） */
  async function saveOutputs(files, saveOpts) {
    const saver = window.BCSaver;
    if (!saver || typeof saver.save !== 'function') {
      toast('当前环境不支持保存文件', 7000);
      return 'ERROR: 当前环境不支持保存文件';
    }
    if (state.saving) throw new Error('上一批文件仍在保存，请等待完成');
    state.saving = true;
    updateConvertButton();
    try {
      const result = await saver.save(files, saveOpts || {}, {
        progress: function (p, text) { setProgress(0.99 + 0.009 * p, text); }
      });
      if (directoryControls && !directoryControls.hidden) await refreshDirectory();
      return result;
    } finally {
      state.saving = false;
      if (!state.activeJob) setProgress(null);
      updateConvertButton();
    }
  }
  function formatSize(n) {
    if (compareStatusMod) return compareStatusMod.formatSize(n);
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }
  function renderWarnings(hasOutput = true) {
    if (typeof compareStatusMod !== 'undefined' && compareStatusMod) return compareStatusMod.renderWarnings(hasOutput);
  }
  (function initWarnPanel() {
    if (compareStatusMod) compareStatusMod.initWarnPanel();
  })();

  function renderResultPanel() {
    if (compareStatusMod) compareStatusMod.renderResultPanel();
  }

  /* ---------------- built-in sample brushes ---------------- */
  /* 运行时生成的示例笔刷（原先给小红书小工具容器用；容器版已停止支持，
     这里保留能力，供页面按钮或调试脚本调用 window.BCDemo.loadSample()）。 */
  window.BCDemo = {
    loadSample: function () {
      if (isBusy() || isImporting()) return;
      const demos = [
        { name: '圆头硬笔', sizePx: 40, spacingPct: 5, opacity: 1, pressure: true, minSizeRatio: 0.25, hardness: 0.95, roundness: 1 },
        { name: '软毛刷', sizePx: 120, spacingPct: 12, opacity: 0.75, pressure: true, minSizeRatio: 0.1, hardness: 0.35, roundness: 1 },
        { name: '扁笔', sizePx: 90, spacingPct: 8, opacity: 0.9, pressure: true, minSizeRatio: 0.4, hardness: 0.8, roundness: 0.55 },
        { name: '纹理笔', sizePx: 130, spacingPct: 20, opacity: 0.85, pressure: false, minSizeRatio: 1, hardness: 0.6, roundness: 0.9 }
      ];
      const rec = {
        name: '内置示例笔刷', baseName: '内置示例笔刷', kind: 'demo', kindLabel: '示例',
        pkgId: BC.util.uid(), bytes: null, size: 0, brushes: [],
        warnings: ['内置示例笔刷：不依赖文件选择，用来直接体验转换；真实笔刷文件请在桌面版 / 安卓版导入。']
      };
      demos.forEach(function (d) {
        rec.brushes.push(Object.assign({ source: 'demo', enabled: true }, d));
      });
      state.files.push(rec);
      render();
      toast('已载入内置示例笔刷（4 支），可直接选择目标格式转换', 5000);
    }
  };

  /* ---------------- 全选 / 预览工具栏（搜索、筛选、反选、分组） ---------------- */
  if (previewListMod) previewListMod.initPreviewToolbar();

  /* ---------------- 首次打开公告弹窗 ---------------- */
const APP_VERSION = '2.8.191';
/* 检查更新总开关：已开启（顶部横幅 + 公告式下载弹窗 + 底栏手动检查）；
   放在文件顶部是为了避免 TDZ（加载期引用后声明的 const 会直接抛错）。 */
const UPDATE_ENABLED = true;
  let lastSavedFiles = null;
  let preparedShare = null;
  let preparedShareSource = null;

  /* 初始化输出位置提示 */
  if (compareStatusMod) compareStatusMod.initOutputLocation();
  if (window.BCApp && window.BCApp.modals) window.BCApp.modals.initNotice();

  /* 底部「名词解释」与「赞赏码」弹窗（与公告并列，点开查看） */
  if (window.BCApp && window.BCApp.modals) window.BCApp.modals.initFooterModals();

  if (window.BCApp && window.BCApp.studio) {
    window.BCApp.studio.initBrushStudio({
      BC, state, $, toast, isBusy, isImporting, render, convertAll,
      updateConvertButton, tipToCanvas, isExternalFileDrag, makeRecord,
      setProgress, sleep, renderWarnings
    });
  }

  /* ---------------- events ---------------- */
  // 文件夹按钮和两个原生 input 的点击也会冒泡，不能再打开普通文件选择器。
  dz.addEventListener('click', e => {
    if (isBusy() || e.target.closest('input, #btnPickFolder')) return;
    fileInput.click();
  });
  fileInput.addEventListener('change', e => {
    if (isBusy()) { fileInput.value = ''; return; }
    addFiles(e.target.files);
    fileInput.value = '';
  });
  let localDrag = false;
  let dropScan = null;
  let dropLeaveTimer = 0;
  function isExternalFileDrag(e) {
    const dt = e.dataTransfer;
    // 被保护的 dragenter / dragover 中 files 可能为空；不要拦截文本、链接或软件内部拖拽。
    return !!(!localDrag && dt && (Array.from(dt.types || []).includes('Files') ||
      Array.from(dt.items || []).some(item => item.kind === 'file') || (dt.files && dt.files.length)));
  }
  function clearDropFeedback() {
    clearTimeout(dropLeaveTimer);
    dropLeaveTimer = 0;
    document.body.classList.remove('brush-file-drag');
    dz.classList.remove('over');
  }
  /* #263 目录保留相对路径；没有目录接口的浏览器继续使用 FileList。 */
  async function collectDroppedFiles(dt, shouldStop) {
    if (!dt) return [];
    const plain = Array.from(dt.files || []);
    const items = Array.from(dt.items || []).filter(item => item.kind === 'file');
    const roots = items.map((item, i) => {
      let entry = null, file = null;
      try { entry = typeof item.webkitGetAsEntry === 'function' ? item.webkitGetAsEntry() : null; }
      catch (e) { /* Safari 等浏览器仍可用普通文件接口 */ }
      if (!entry || entry.isFile) {
        // 顶层文件直接读取 DataTransfer 中的 File；部分浏览器对同一项的 entry.file 会失败。
        try { file = typeof item.getAsFile === 'function' ? item.getAsFile() : null; }
        catch (e) { /* 再用 FileList 原项 */ }
        if (!file) {
          const same = plain[i];
          file = entry ? (same && same.name === entry.name ? same : plain.find(f => f.name === entry.name)) : same;
        }
      }
      return { entry, file };
    });
    if (!roots.some(r => r.entry)) return plain;
    const out = [];
    async function walk(entry) {
      if (!entry || shouldStop()) return;
      if (entry.isFile) {
        const f = await new Promise(function (res) { try { entry.file(res, function () { res(null); }); } catch (e) { res(null); } });
        if (f && !shouldStop()) {
          /* entry.fullPath 形如 /子目录/文件.bru：记下相对目录，转出时还原结构 */
          const full = String(entry.fullPath || '');
          const cut = full.lastIndexOf('/');
          out.push({ file: f, relDir: cut > 0 ? full.slice(1, cut) : '' });
        }
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        while (!shouldStop()) {
          const batch = await new Promise(function (res) { try { reader.readEntries(res, function () { res([]); }); } catch (e) { res([]); } });
          if (!batch || !batch.length) break;
          for (const e of batch) await walk(e);
        }
      }
    }
    for (const root of roots) {
      if (shouldStop()) break;
      if (root.file) out.push(root.file);
      else if (root.entry) await walk(root.entry);
    }
    return out;
  }
  /* 「选择文件夹」：webkitdirectory 拿到的 File 带 webkitRelativePath，addFiles 会据此还原目录 */
  (function initFolderPick() {
    const btn = document.getElementById('btnPickFolder');
    const inp = document.getElementById('folderInput');
    if (btn && inp) btn.addEventListener('click', function () {
      if (isBusy()) return;
      inp.click();
    });
    if (inp) inp.addEventListener('change', function () {
      if (isBusy()) { inp.value = ''; return; }
      if (!inp.files || !inp.files.length) return;
      addFiles(inp.files);
      inp.value = '';           // 允许连续选同一个文件夹
    });
  })();

  // 本地日志（不联网）：记录错误/警告，便于反馈
  window.__brushLogs = window.__brushLogs || [];
  function pushLog(line) { window.__brushLogs.push(new Date().toISOString() + ' ' + line); }
  window.addEventListener('error', function (e) { pushLog('ERROR ' + (e.message || e.type)); });
  window.addEventListener('unhandledrejection', function (e) { pushLog('REJECT ' + (e.reason && e.reason.message ? e.reason.message : e.reason)); });
  const btnLog = $('#btnLog');
  if (btnLog) btnLog.addEventListener('click', async function () {
    if (isBusy()) return;
    const NL = String.fromCharCode(10);
    const head = '笔刷转换器 ' + ($('#ver') ? $('#ver').textContent : '') + NL + 'UA: ' + navigator.userAgent + NL + '时间: ' + new Date().toISOString() + NL;
    const body = (window.__brushLogs || []).join(NL) || '(无日志)';
    const data = BC.util.utf8Encode(head + body);
    const saver = window.BCSaver;
    if (saver && saver.save) {
      try { await saveOutputs([{ name: '运行日志.txt', data: data }], {}); }
      catch (e) { toast('保存日志失败：' + e.message); }
    }
    else toast('当前环境不支持保存日志');
  });
  btnConvert.addEventListener('click', () => convertAll());
  // 参数对比预览（转换前也能看）
  if (compareStatusMod) compareStatusMod.initCompare();
  const btnCancel = $('#btnCancel');
  if (btnCancel) btnCancel.addEventListener('click', function () {
    /* 【第273轮】以前点了只置一个内部标志：按钮文字不变、也没有任何反馈，
       遇上「单文件整包」这种一次算几十秒的活，用户看到的就是「按了没反应」。
       现在立刻把按钮改成「取消中…」，并说明会在哪一步停。 */
    state.cancelRequested = true;
    btnCancel.disabled = true;
    btnCancel.textContent = '取消中…';
    toast('正在取消：当前这一步算完就停，已转换的部分仍会打包', 5000);
  });
  document.addEventListener('change', function (ev) {
    const t = ev.target;
    if (t && (t.tagName === 'SELECT' || t.tagName === 'INPUT')) {
      state.lastGoPaintCompare = null;
      updateConvertButton();
      schedulePrecheck();
    }
  });
  /* 必须等脚本全部求值完再跑：checkForUpdate → updateSources() 会读 SITE_BASE，
     而 const SITE_BASE 声明在本文件更靠后。在加载期直接调用会踩 TDZ（ReferenceError 被 catch 吞掉，
     表现成「检查更新永远不会自动触发」）。挂到 load 事件上就绕开了。 */
  if (UPDATE_ENABLED) window.addEventListener('load', function () {
    (async function checkVersion() {
      try {
        await checkForUpdate({ silent: true });
      } catch (e) { /* 离线/本地文件忽略 */ }
    })();
  });
  /* ---------------- Wave 3 子系统装配（shape-lib / hsj-lib / update-ui / sai2-ui） ---------------- */
  if (window.BCApp && window.BCApp.shapeLib) {
    shapeLibMod = window.BCApp.shapeLib.createShapeLib({
      BC, state, $, window, document, location, toast, pushLog, setProgress, sleep,
      isBusy, render, schedulePrecheck, parseRecord, parsedTipLimit, libraryResourceCount,
      async libraryUpdateHint() {
        // 版本服务不可达时仍可从可用镜像下载，本地缓存无需联网检查。
        let timer, info;
        try {
          info = updateUiMod?.UPDATE.latest || await Promise.race([checkForUpdate({ silent: true }), new Promise(resolve => {
            timer = setTimeout(() => resolve(null), 3000);
          })]);
        } finally { clearTimeout(timer); }
        if (!info || !BC.update.isNewer(info.version, APP_VERSION)) return '';
        return window.BrushNative || window.BrushDesktop
          ? '请先更新笔刷转换器至 v' + info.version + '，再下载图库。已有图库仍可使用。'
          : '请刷新网页更新至 v' + info.version + '，再下载图库。已有图库仍可使用。';
      },
      installHsjBytes: (bytes, signal, runToken) => hsjLibMod ? hsjLibMod.installHsjBytes(bytes, signal, runToken) : false,
      installHsjTexBytes: (bytes, signal, runToken) => hsjLibMod ? hsjLibMod.installHsjTexBytes(bytes, signal, runToken) : false,
      backfillHsjShapesInFiles: () => backfillHsjShapesInFiles()
    });
  }
  if (window.BCApp && window.BCApp.hsjLib) {
    const sl = shapeLibMod || (window.BCApp && window.BCApp.shapeLib) || {};
    hsjLibMod = window.BCApp.hsjLib.createHsjLib({
      BC, state, window, document, toast, pushLog, render, schedulePrecheck, isBusy,
      ShapeLibStore: shapeLibMod && shapeLibMod.ShapeLibStore,
      parallelRangeBlob: shapeLibMod && shapeLibMod.parallelRangeBlob,
      SITE_BASE: sl.SITE_BASE, SITE_RAW_BASE: sl.SITE_RAW_BASE,
      SITE_MIRRORS: sl.SITE_MIRRORS, SITE_CDN: sl.SITE_CDN
    });
  }
  if (window.BCApp && window.BCApp.sai2Ui) {
    sai2UiMod = window.BCApp.sai2Ui.createSai2Ui({
      BC, state, $, window, document, toast, pushLog, isBusy, schedulePrecheck
    });
    sai2UiMod.initSai2ListUi();
  }
  if (window.BCApp && window.BCApp.updateUi) {
    const sl = shapeLibMod || (window.BCApp && window.BCApp.shapeLib) || {};
    updateUiMod = window.BCApp.updateUi.createUpdateUi({
      BC, APP_VERSION, UPDATE_ENABLED, window, document, location, navigator, toast,
      SITE_BASE: sl.SITE_BASE, SITE_RAW_BASE: sl.SITE_RAW_BASE,
      SITE_MIRRORS: sl.SITE_MIRRORS, SITE_CDN: sl.SITE_CDN
    });
    updateUiMod.initUpdateUi();
  }

  const btnShare = $('#btnShare');
  const btnShareResult = $('#btnShareResult');
  const shareButtons = [btnShare, btnShareResult].filter(Boolean);
  function shareButtonLabel() {
    return preparedShare && preparedShare.zipped ? '分享ZIP保存' : '分享保存';
  }
  function syncShareButtons() {
    // 能分享网页不代表能分享这批文件，按当前结果更新两个入口。
    shareButtons.forEach(function (button) {
      button.hidden = !preparedShare;
      button.textContent = shareButtonLabel();
      const row = button.closest ? button.closest('.nav-row') : null;
      if (!row) return;
      if (preparedShare) row.classList.remove('is-single');
      else row.classList.add('is-single');
    });
  }
  syncShareButtons();
  let sharing = false;
  shareButtons.forEach(function (button) {
    button.addEventListener('click', async function () {
      if (sharing || isBusy()) return;
      if (!lastSavedFiles || !lastSavedFiles.length) { toast('还没有可分享的转换结果'); return; }
      if (!preparedShare) { toast('这个浏览器不支持分享，请点下方结果文件的「下载」', 3000); return; }
      sharing = true;
      try {
        await navigator.share({ files: preparedShare.files, title: '笔刷转换结果' });
        toast('已交给系统分享；请在接收应用或「文件」中确认是否保存', 7000);
      } catch (e) {
        if (e && e.name === 'AbortError') toast('已取消分享，转换结果仍在下方');
        else { pushLog('SHARE ' + (e && e.message || e)); toast('分享失败，请用下方结果列表里的下载链接重试', 3000); }
      } finally {
        sharing = false;
      }
    });
  });
  if ($('#optTarget')) $('#optTarget').addEventListener('change', function () { render(); });
  if ($('#optFidelity')) $('#optFidelity').addEventListener('change', schedulePrecheck);
  $('#optReferenceFrame')?.addEventListener('change', schedulePrecheck);
  const btnDemo = $('#btnDemo');
  if (btnDemo) btnDemo.addEventListener('click', function (e) { e.stopPropagation(); window.BCDemo.loadSample(); });
  btnClear.addEventListener('click', () => {
    // #262 导入中清空：token+1 让正在跑的循环立即停手，清空后不会再冒卡片
    state.importToken++;
    state.clearToken = (state.clearToken || 0) + 1;
    if (state.cancelImportWorker) state.cancelImportWorker();
    state.searchQuery = '';
    state.filterKind = 'all';
    const searchEl = typeof $ === 'function' ? $('#brushSearch') : null;
    if (searchEl) searchEl.value = '';
    if (typeof document !== 'undefined' && document && typeof document.querySelectorAll === 'function') {
      document.querySelectorAll('.pt-pill').forEach(function (p) {
        if (p && p.classList) p.classList.toggle('active', !!(p.dataset && p.dataset.filter === 'all'));
      });
    }
    setProgress(null);
    state.files = [];
    render();
    updateConvertButton();
  });

  /* 转换页内统一走一条文件拖入路径。素材制笔框的文件处理保留，不读取拖入的网址。 */
  document.addEventListener('dragstart', () => { localDrag = true; clearDropFeedback(); }, true);
  document.addEventListener('dragend', () => { localDrag = false; clearDropFeedback(); }, true);
  window.addEventListener('blur', clearDropFeedback);
  function scanIsPending() { return dropScan && dropScan.token === state.importToken; }
  function showDropFeedback(e) {
    if (e.defaultPrevented || !isExternalFileDrag(e)) return;
    e.preventDefault(); // 不让 Chromium 把外部文件作为页面打开。
    if ($('#conversionWorkspace').hidden || isBusy() || isImporting() || scanIsPending()) {
      clearDropFeedback();
      return;
    }
    clearTimeout(dropLeaveTimer);
    e.dataTransfer.dropEffect = 'copy';
    document.body.classList.add('brush-file-drag');
    dz.classList.add('over');
  }
  document.addEventListener('dragenter', showDropFeedback);
  document.addEventListener('dragover', showDropFeedback);
  document.addEventListener('dragleave', e => {
    if (!document.body.classList.contains('brush-file-drag') || e.relatedTarget) return;
    // 某些 Chromium 事件跨子元素时 relatedTarget 也为空；下一次 dragover 可取消这次清除。
    clearTimeout(dropLeaveTimer);
    dropLeaveTimer = setTimeout(clearDropFeedback, 70);
  });
  document.addEventListener('drop', async e => {
    clearDropFeedback();
    if (e.defaultPrevented || !isExternalFileDrag(e)) return;
    e.preventDefault();
    if ($('#conversionWorkspace').hidden) { toast('把图片拖到素材导入框里'); return; }
    if (isBusy()) { toast('正在转换，完成后再添加文件'); return; }
    if (isImporting() || scanIsPending()) { toast('正在导入上一个文件，稍等'); return; }
    const job = { token: state.importToken };
    dropScan = job;
    const shouldStop = () => state.importToken !== job.token || $('#conversionWorkspace').hidden;
    try {
      const files = await collectDroppedFiles(e.dataTransfer, shouldStop);
      // 文件夹展开也是异步的；清空或重新导入之后，旧目录不能再回填卡片。
      if (shouldStop()) return;
      if (!files.length) { toast('没读到文件：文件夹里的笔刷请打包成 ZIP 再拖入'); return; }
      await addFiles(files);
    } catch (e) {
      if (!shouldStop()) toast('没能读取拖入的文件：' + friendlyError(e && e.message || e));
    } finally {
      if (dropScan === job) dropScan = null;
    }
  });

  /* 辅助文件（安装说明、报告、ABR 配套纹理 .pat、参数文本…）：它们不是笔刷本体，导出决策要看它们脸色 */
  function isAuxOutFile(name) {
    const s = String(name || '');
    return /(?:^|\/)(?:先导入这个-.*-纹理\.pat|纹理图案_.*\.pat)$/i.test(s) ||
      /(?:^|\/)(?:安装\/|转换报告\.txt$|参数对比(?: \(\d+\))?\.html$|.*_?优动漫(?:SUT|MTD)?导入说明\.txt$|导入说明\.txt$|.*_参数\.txt$)/i.test(s);
  }
  /* 输出全是 .brushset 时直接给文件，不套 ZIP。手机浏览器例外（多文件逐个下载体验差），
     体积过大时也例外（回到分卷 ZIP）。 */
  function exportWithoutZip(outFiles, onlyAux, mobileWeb, totalOut) {
    return !!outFiles && outFiles.length > 0 && outFiles.length < 4;
  }
  function updateShapeLibText() {
    if (shapeLibMod) shapeLibMod.updateShapeLibText();
  }
  if (shapeLibMod) shapeLibMod.initShapeLib();

  /* 手机竖屏：顶栏随上划逐渐收起（#307 / #308） */
  if (window.BCApp && window.BCApp.uiPanels) {
    window.BCApp.uiPanels.initMobileTopbarCollapse({ window, document });
  }

  /* SAI2 / 画世界内置库面板初始化 */
  if (sai2UiMod) {
    sai2UiMod.initSai2Native();
    sai2UiMod.initSai2DirUi();
  }
  if (hsjLibMod) {
    hsjLibMod.initHsjLibUi();
    hsjLibMod.initHsjTextures();
    if (typeof hsjLibMod.initHsjImportUi === 'function') hsjLibMod.initHsjImportUi();
  }

  // 输出模式与设置分组面板
  if (window.BCApp && window.BCApp.uiPanels) {
    syncOutputMode = window.BCApp.uiPanels.initOutputModes({
      BC, state, $, canWriteNativeFolders,
      Option: typeof Option !== 'undefined' ? Option : null,
      Event: typeof Event !== 'undefined' ? Event : null
    }) || syncOutputMode;
    window.BCApp.uiPanels.initOptionGroups({
      $, document, isBusy, toast,
      Event: typeof Event !== 'undefined' ? Event : null,
      MutationObserver: typeof MutationObserver !== 'undefined' ? MutationObserver : undefined
    });
  }

  $('#ver').textContent = 'v' + APP_VERSION;
  render();
})();
