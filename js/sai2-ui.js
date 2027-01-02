/* BrushConv SAI2 desktop folder detection, auto-save & installed brush list UI (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  function createSai2Ui(deps) {
    deps = deps || {};
    const BC = deps.BC || {};
    const state = deps.state || { files: [] };
    const window = deps.window || defaultWin || {};
    const document = deps.document || defaultDoc || { getElementById: () => null, querySelector: () => null, createElement: () => null };
    const $ = deps.$ || (sel => document.querySelector ? document.querySelector(sel) : null);
    const btoa = deps.btoa || (typeof globalThis !== 'undefined' ? globalThis.btoa : undefined);
    const toast = deps.toast || (() => {});
    const pushLog = deps.pushLog || (() => {});
    const isBusy = deps.isBusy || (() => false);
    const schedulePrecheck = deps.schedulePrecheck || (() => {});

  /* SAI2 笔刷文件夹（桌面版）：自动定位 文档\SYSTEMAX Software Development，
     转换 SAI2 时把 scatter/brushtex 文件直接写进去，省掉下载解压拖拽。 */
  const SAI2_DIR = { ok: false, dir: '', settings: '' };
  function sai2DirEls() {
    return {
      row: document.getElementById('sai2DirRow'),
      text: document.getElementById('sai2DirText'),
      auto: document.getElementById('chkSai2Auto'),
      detect: document.getElementById('btnSai2Detect'),
      choose: document.getElementById('btnSai2Choose')
    };
  }
  function sai2Desktop() {
    return !!(window.BrushDesktop && typeof window.BrushDesktop.sai2Folder === 'function');
  }
  function renderSai2Dir(info, error) {
    const el = sai2DirEls();
    if (el.row) el.row.hidden = !sai2Desktop();
    if (!el.text) return;
    if (info && info.ok) {
      SAI2_DIR.ok = true; SAI2_DIR.dir = info.dir || ''; SAI2_DIR.settings = info.settings || '';
      el.text.textContent = '已找到：' + (info.settings || info.dir) +
        (info.exists === false ? '（首次写入会自动创建）' : '');
    } else {
      SAI2_DIR.ok = false; SAI2_DIR.dir = ''; SAI2_DIR.settings = '';
      el.text.textContent = (error || (info && info.error) || '未找到 SAI2 笔刷文件夹') +
        '。可以点「选择文件夹」手动指定「文档」所在目录。';
    }
  }
  async function refreshSai2Folder() {
    if (!sai2Desktop()) return null;
    const el = sai2DirEls();
    if (el.row) el.row.hidden = false;
    try {
      const r = await window.BrushDesktop.sai2Folder();
      renderSai2Dir(r);
      return r;
    } catch (e) { renderSai2Dir(null, '检测失败：' + (e.message || e)); return null; }
  }
  async function chooseSai2Folder() {
    if (!sai2Desktop()) return null;
    try {
      const r = await window.BrushDesktop.sai2ChooseFolder();
      if (r && r.canceled) return null;
      renderSai2Dir(r);
      if (r && r.ok) toast('SAI2 笔刷文件夹已指定', 3000);
      return r;
    } catch (e) { renderSai2Dir(null, '选择失败：' + (e.message || e)); return null; }
  }
  function sai2AutoOn() {
    const el = sai2DirEls();
    return !!(el.auto && el.auto.checked && !el.auto.disabled);
  }
  function sai2BytesToB64(bytes) {
    const parts = [];
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(bytes.length, i + CH))));
    }
    return btoa(parts.join(''));
  }
  /* 转换 SAI2 时调用：满足「桌面版 + 勾了自动写入 + 找到目录」就直接落盘 */
  async function autoSaveSai2ToFolder(list, opts) {
    if (!sai2Desktop() || !sai2AutoOn()) return null;
    if (!SAI2_DIR.ok) { const r = await refreshSai2Folder(); if (!r || !r.ok) return null; }
    try {
      const made = BC.convert.makeSai2Files(list, opts || {});
      if (!made || !made.files || !made.files.length) return null;
      /* 自动写入不产生 ZIP，makeSai2Files 的警告没有别的出口，这里补记到日志 */
      for (const w of made.warnings || []) pushLog('SAI2：' + w);
      /* 只落 SAI2 真正会读的 SAIv2/settings 素材。SAI2参数记录.txt 是给 ZIP 用户看的兼容文本，
         写进 SAI2 用户目录既不生效，又会在每次转换被重名顺延成 _2/_3，堆出一串垃圾文件。 */
      const payload = made.files
        .filter(function (f) { return /^SAIv2\/settings\//i.test(f.rel); })
        .map(function (f) { return { rel: f.rel, base64: sai2BytesToB64(f.data) }; });
      if (!payload.length) return null;
      const res = await window.BrushDesktop.sai2Save(payload);
      if (!res) { pushLog('SAI2：写入笔刷文件夹无返回'); return null; }
      const written = res.written || [];
      const errors = res.errors || [];
      const skipped = res.skipped || [];
      const renamed = written.filter(function (w) { return w.renamed; }).length;
      const why = res.error || errors.join('；');
      /* 部分写入成功后 IPC 会返回 ok:false，但文件其实已经落盘了。
         一律提示「失败」会让用户重复导入，在 SAI2 目录里堆出更多 _2/_3。 */
      if (written.length) {
        pushLog('SAI2：已写入 ' + written.length + ' 个文件到 ' + res.settings +
          (renamed ? '（' + renamed + ' 个重名自动加 _2）' : '') +
          (errors.length || skipped.length ? '；' + errors.length + ' 个失败、' + skipped.length + ' 个跳过' : ''));
        if (why || skipped.length) pushLog('SAI2：' + [why, skipped.length ? skipped.length + ' 个路径被跳过' : ''].filter(Boolean).join('；'));
        toast('已保存到 SAI2 笔刷文件夹（' + written.length + ' 个文件' +
          (errors.length ? '，' + errors.length + ' 个失败' : '') + '）', 4200);
      } else {
        pushLog('SAI2：写入笔刷文件夹失败 ' + (why || '未知错误'));
        toast('写入 SAI2 文件夹失败：' + (why || '未知错误'), 6000);
      }
      return res;
    } catch (e) {
      pushLog('SAI2：写入笔刷文件夹异常 ' + (e.message || e));
      return null;
    }
  }

  /* ---------- 目标 = SAI2 时，列出本机 SAI2 已装的散布笔刷 ---------- */
  const SAI2_LIST = { loaded: false, dir: '', items: [], error: null };
  function sai2ListEls() {
    return {
      panel: document.getElementById('sai2ListPanel'),
      count: document.getElementById('sai2ListCount'),
      body: document.getElementById('sai2ListBody'),
      hint: document.getElementById('sai2ListHint'),
      search: document.getElementById('sai2ListSearch'),
      refresh: document.getElementById('btnSai2ListRefresh')
    };
  }
  function sai2OutputNames() {
    /* 本次将要写进 SAI2 的名字（含去重后的 _2），用来标「重名」 */
    const names = new Set();
    (state.files || []).forEach(function (rec) {
      (rec.brushes || []).forEach(function (b) {
        if (!b || b.enabled === false) return;   // 取消勾选的笔刷不会输出，不做重名提示
        names.add(String(b.sai2ShapeName || b.name || '').trim().toLowerCase());
      });
    });
    return names;
  }
  function renderSai2List() {
    const el = sai2ListEls();
    if (!el.body) return;
    const q = (el.search && el.search.value || '').trim().toLowerCase();
    const dup = sai2OutputNames();
    const items = SAI2_LIST.items.filter(function (it) {
      return !q || String(it.name).toLowerCase().indexOf(q) >= 0;
    });
    el.body.innerHTML = '';
    items.slice(0, 300).forEach(function (it) {
      const row = document.createElement('div');
      row.className = 'sai2-row';
      const nm = document.createElement('span'); nm.className = 'nm'; nm.textContent = it.name;
      const sz = document.createElement('span'); sz.className = 'sz';
      sz.textContent = it.bytes ? (Math.round(it.bytes / 1024) + 'KB') : '';
      row.appendChild(nm); row.appendChild(sz);
      if (dup.has(String(it.name).toLowerCase())) {
        const d = document.createElement('span'); d.className = 'dup'; d.textContent = '重名 → 会存为 _2';
        row.appendChild(d);
      }
      el.body.appendChild(row);
    });
    if (el.count) el.count.textContent = SAI2_LIST.error ? '' : ('（' + SAI2_LIST.items.length + ' 支）');
    if (el.hint) {
      el.hint.textContent = SAI2_LIST.error
        ? ('读取失败：' + SAI2_LIST.error)
        : (SAI2_LIST.dir ? ('目录：' + SAI2_LIST.dir) : '目标格式选 SAI2 时会自动读取这个列表');
    }
  }
  async function loadSai2Brushes(force) {
    const el = sai2ListEls();
    const target = $('#optTarget') ? $('#optTarget').value : '';
    if (!el.panel) return;
    if (target !== 'sai2') { el.panel.hidden = true; return; }
    if (!(window.BrushDesktop && typeof window.BrushDesktop.sai2List === 'function')) {
      el.panel.hidden = true;   // 网页/安卓没有本地 SAI2 目录
      return;
    }
    el.panel.hidden = false;
    if (SAI2_LIST.loaded && !force) { renderSai2List(); return; }
    if (el.hint) el.hint.textContent = '正在读取本机 SAI2 笔刷…';
    try {
      const r = await window.BrushDesktop.sai2List();
      if (r && r.ok) {
        SAI2_LIST.items = r.brushes || [];
        SAI2_LIST.dir = r.dir || '';
        SAI2_LIST.error = null;
      } else {
        SAI2_LIST.items = []; SAI2_LIST.dir = '';
        SAI2_LIST.error = (r && r.error) || '未知错误';
      }
    } catch (e) {
      SAI2_LIST.items = []; SAI2_LIST.error = e.message || String(e);
    }
    SAI2_LIST.loaded = true;
    renderSai2List();
  }
  function initSai2ListUi() {
    const el = sai2ListEls();
    if (el.refresh) el.refresh.addEventListener('click', function () { loadSai2Brushes(true); });
    if (el.search) el.search.addEventListener('input', renderSai2List);
    const sel = $('#optTarget');
    if (sel) sel.addEventListener('change', function () { SAI2_LIST.loaded = false; loadSai2Brushes(); });
    loadSai2Brushes();          // 默认目标就是 SAI2 时立刻拉一次
  }

  /* SAI2 笔刷文件夹：桌面版启动时检测一次，按钮可重新检测/手动指定 */
  function initSai2Native() {
    const mode = $('#optSai2Native'), target = $('#optTarget'), row = $('#sai2NativeRow');
    if (!mode || !target || !row) return;
    function sync() {
      row.hidden = target.value !== 'sai2';
      const active = !row.hidden && mode.value === 'tools';
      $('#sai2ProfilePanel').hidden = !active;
      for (const id of ['#chkSai2Auto', '#optBatchN', '#optMode']) {
        const auto = $(id);
        if (!auto) continue;
        auto.dataset.depOff = active ? '1' : '';
        auto.disabled = active || isBusy();
      }
      schedulePrecheck();
    }
    mode.addEventListener('change', sync);
    target.addEventListener('change', sync);
    sync();
  }

  function initSai2DirUi() {
    if (!sai2Desktop()) return;
    const el = sai2DirEls();
    if (el.detect) el.detect.addEventListener('click', function () { refreshSai2Folder(); });
    if (el.choose) el.choose.addEventListener('click', function () { chooseSai2Folder(); });
    refreshSai2Folder();
  }

    return {
      SAI2_DIR,
      SAI2_LIST,
      sai2DirEls,
      sai2Desktop,
      renderSai2Dir,
      refreshSai2Folder,
      chooseSai2Folder,
      sai2AutoOn,
      sai2BytesToB64,
      autoSaveSai2ToFolder,
      sai2ListEls,
      sai2OutputNames,
      renderSai2List,
      loadSai2Brushes,
      initSai2ListUi,
      initSai2Native,
      initSai2DirUi
    };
  }

  const api = { createSai2Ui };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { sai2Ui: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
