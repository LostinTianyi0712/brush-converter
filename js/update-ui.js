/* BrushConv version update check, top banner & download modal UI (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  /* 网盘与 GitHub 下载源：发现新版本时通过公告式弹窗展示 */
  const defaults = {
    baidu: 'https://pan.baidu.com/s/1vfaOx9ka-9Nn6xhL1v45kw?pwd=vhn8',
    baiduCode: 'vhn8',
    quark: 'https://pan.quark.cn/s/e9e0ef86c883',
    github: 'https://github.com/LostinTianyi0712/brush-converter/releases/latest'
  };

  const browserUrls = { ...defaults };

  // 只允许两个网盘的 HTTPS 分享地址。百度链接与提取码必须配套。
  function downloadUrls(value) {
    const urls = { ...defaults };
    if (!value || typeof value !== 'object') return urls;
    if (typeof value.quark === 'string' && /^https:\/\/pan\.quark\.cn\/s\/[A-Za-z0-9_-]+$/.test(value.quark)) {
      urls.quark = value.quark;
    }
    const match = typeof value.baidu === 'string' &&
      /^https:\/\/pan\.baidu\.com\/s\/[A-Za-z0-9_-]+(?:\?pwd=([A-Za-z0-9]{4}))?$/.exec(value.baidu);
    if (match && typeof value.baiduCode === 'string' && /^[A-Za-z0-9]{4}$/.test(value.baiduCode) &&
        (!match[1] || match[1] === value.baiduCode)) {
      urls.baiduCode = value.baiduCode;
      urls.baidu = value.baidu.split('?')[0] + '?pwd=' + value.baiduCode;
    }
    return urls;
  }

  function createUpdateUi(deps) {
    const PAN_URLS = isNode ? { ...defaults } : browserUrls;
    deps = deps || {};
    const BC = deps.BC || {};
    const APP_VERSION = deps.APP_VERSION || '';
    const UPDATE_ENABLED = deps.UPDATE_ENABLED !== false;
    const window = deps.window || defaultWin || {};
    const document = deps.document || defaultDoc || { getElementById: () => null, querySelector: () => null, createElement: () => null, body: { appendChild: () => {} } };
    const location = deps.location || (typeof globalThis !== 'undefined' ? globalThis.location : null);
    const navigator = deps.navigator || (typeof globalThis !== 'undefined' ? globalThis.navigator : {});
    const fetch = deps.fetch || (typeof globalThis !== 'undefined' ? globalThis.fetch : undefined);
    const AbortControllerCtor = deps.AbortController || (typeof globalThis !== 'undefined' ? globalThis.AbortController : undefined);
    const UPDATE_TIMEOUT_MS = deps.updateTimeoutMs > 0 ? deps.updateTimeoutMs : 8000;
    const toast = deps.toast || (() => {});
    const SITE_BASE = deps.SITE_BASE || 'https://lostintianyi0712.github.io/brush-converter/';
    const SITE_RAW_BASE = deps.SITE_RAW_BASE || 'https://raw.githubusercontent.com/LostinTianyi0712/brush-converter/main/';
    const SITE_MIRRORS = deps.SITE_MIRRORS || ['https://gh-proxy.com/', 'https://gh-proxy.org/', 'https://ghfast.top/'];
    const SITE_CDN = deps.SITE_CDN || ['https://cdn.jsdelivr.net/gh/LostinTianyi0712/brush-converter@main/'];

  /* ---------- 检查更新（网页 / 桌面 EXE / 安卓共用一套） ---------- */
  const UPDATE = { checking: false, latest: null, error: null };
  function updateEls() {
    return {
      btn: document.getElementById('btnCheckUpdate'),
      go: document.getElementById('btnUpdateGo'),
      text: document.getElementById('updateText'),
      current: document.getElementById('updateCurrent')
    };
  }
  function updateNative() { return !!(window.BrushNative || window.BrushDesktop); }
  function updateSources() {
    const lib = BC.update;
    const local = updateNative() || location?.protocol === 'file:';
    return lib.sources({
      siteBase: SITE_BASE, rawBase: SITE_RAW_BASE,
      mirrors: SITE_MIRRORS, cdn: SITE_CDN, native: local
    }).filter(url => !local || url !== 'version.json');
  }
  async function fetchLatestVersion() {
    const urls = updateSources();
    let lastErr = null;
    for (const u of urls) {
      const ctl = typeof AbortControllerCtor === 'function' ? new AbortControllerCtor() : null;
      let timer = null;
      let onTimeout = null;
      const timeoutPromise = new Promise(function (_, reject) {
        onTimeout = function () {
          if (ctl) { try { ctl.abort(); } catch (e) { /* ignore */ } }
          reject(new Error('请求超时'));
        };
      });
      timeoutPromise.catch(function () { /* 由 race 消费 */ });
      try {
        timer = setTimeout(onTimeout, UPDATE_TIMEOUT_MS);
        const res = await Promise.race([
          fetch(BC.update.bust(u), { cache: 'no-store', signal: ctl ? ctl.signal : undefined }),
          timeoutPromise
        ]);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const json = await Promise.race([res.json(), timeoutPromise]);
        const info = BC.update.normalize(json);
        if (!info || !/^\d+\.\d+(?:\.\d+)?$/.test(info.version)) throw new Error('内容不是版本信息');
        // 镜像可报告版本，但不能改变下载目的地。离线包内的 version.json 也不参与覆盖。
        const source = new URL(res.url || u, location?.href || SITE_BASE);
        if (source.origin + source.pathname === SITE_BASE + 'version.json') {
          info.downloads = json.downloads;
        }
        return info;
      } catch (e) { lastErr = e; }
      finally { clearTimeout(timer); }
    }
    throw lastErr || new Error('没有可用的更新源');
  }
  /* 安卓：直接下最新 APK（发布脚本会把它传到站点的 apk/brushconv-latest.apk）；
     桌面/网页：打开下载页（网页本身就是新版本，点「刷新页面」即可）。 */
  /* 注意：SITE_BASE 惰性求值，避免加载期 TDZ 风险。 */
  function apkLatestUrl() { return SITE_BASE + 'apk/brushconv-latest.apk'; }
  function updateTarget() {
    if (window.BrushNative) return { native: true, url: apkLatestUrl() };
    if (window.BrushDesktop) return { native: true, url: SITE_BASE };
    return { native: false, url: SITE_BASE };
  }
  function openDownloadPage() {
    const t = updateTarget();
    try {
      if (window.BrushNative && typeof window.BrushNative.openUrl === 'function') { window.BrushNative.openUrl(t.url); return; }
      if (window.BrushDesktop && typeof window.BrushDesktop.openUrl === 'function') { window.BrushDesktop.openUrl(t.url); return; }
    } catch (e) { /* 落到下面的 window.open */ }
    try { window.open(t.url, '_blank'); } catch (e) { /* 忽略 */ }
  }
  function updateReload() { try { location.reload(); } catch (e) { /* 忽略 */ } }
  let updateBannerDismissed = false;
  function openExternal(url) {
    try {
      if (window.BrushDesktop && typeof window.BrushDesktop.openUrl === 'function') { window.BrushDesktop.openUrl(url); return; }
      if (window.BrushNative && typeof window.BrushNative.openUrl === 'function') { window.BrushNative.openUrl(url); return; }
    } catch (e) { /* 落到 window.open */ }
    try { window.open(url, '_blank'); } catch (e) { /* 忽略 */ }
  }
  async function copyQuarkLink(hintEl) {
    const link = PAN_URLS.quark;
    const hint = hintEl || document.getElementById('ulHint');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(link);
        if (hint) hint.textContent = '已复制夸克链接：' + link;
        toast('夸克链接已复制', 3000);
        return;
      }
      throw new Error('no clipboard');
    } catch (e) {
      if (hint) hint.textContent = '夸克链接：' + link + '（长按复制）';
      toast('夸克链接：' + link, 6000);
    }
  }
  function showUpdateModal(info) {
    const ver = (info && info.version) || (UPDATE.latest && UPDATE.latest.version) || '';
    const old = document.querySelector('.modal-backdrop');
    if (old) { if (typeof old._closeModal === 'function') old._closeModal(); else old.remove(); }
    const back = document.createElement('div');
    back.className = 'modal-backdrop';
    const card = document.createElement('div');
    card.className = 'modal-card';
    card.innerHTML =
      '<h2>发现新版本' + (ver ? ' v' + ver : '') + '</h2>' +
      '<div class="modal-body">当前版本：<b>v' + APP_VERSION + '</b>，请选择任一方式下载最新版（电脑版 / 安卓版）：' +
        '<div class="update-modal-list">' +
          '<div class="update-modal-item is-rec">' +
            '<div class="update-modal-meta">' +
              '<div class="update-modal-title">夸克网盘 <span class="rec-tag">（推荐）</span></div>' +
              '<div class="update-modal-sub">无需提取码，国内下载更快</div>' +
            '</div>' +
            '<div class="update-modal-btns">' +
              '<button type="button" class="btn primary" data-um="quark">前往下载</button>' +
              '<button type="button" class="btn ghost" data-um="quark-copy">复制链接</button>' +
            '</div>' +
          '</div>' +
          '<div class="update-modal-item">' +
            '<div class="update-modal-meta">' +
              '<div class="update-modal-title">百度网盘</div>' +
              '<div class="update-modal-sub">提取码：<b id="updateBaiduCode">' + PAN_URLS.baiduCode + '</b></div>' +
            '</div>' +
            '<div class="update-modal-btns">' +
              '<button type="button" class="btn ghost" data-um="baidu">前往下载</button>' +
            '</div>' +
          '</div>' +
          '<div class="update-modal-item">' +
            '<div class="update-modal-meta">' +
              '<div class="update-modal-title">GitHub 下载源</div>' +
              '<div class="update-modal-sub">官方 Releases 完整安装包与源码</div>' +
            '</div>' +
            '<div class="update-modal-btns">' +
              '<button type="button" class="btn ghost" data-um="github">前往下载</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="update-modal-hint" id="updateModalHint"></div>' +
      '</div>' +
      '<div class="modal-note">如使用网页版，直接刷新页面即可自动更新到最新版。</div>' +
      '<div class="modal-actions"><button type="button" data-close>我知道了</button></div>';
    back.appendChild(card);
    document.body.appendChild(back);
    const modalHint = card.querySelector('#updateModalHint');
    card.addEventListener('click', function (e) {
      const btn = e.target && e.target.closest ? e.target.closest('[data-um]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-um');
      if (act === 'quark') openExternal(PAN_URLS.quark);
      else if (act === 'quark-copy') copyQuarkLink(modalHint);
      else if (act === 'baidu') openExternal(PAN_URLS.baidu);
      else if (act === 'github') openExternal(PAN_URLS.github);
    });
    let closed = false;
    const onKey = function (e) {
      if (back.isConnected === false) { close(); return; }
      if (e && e.key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        close();
      }
    };
    const close = function () {
      if (closed) return;
      closed = true;
      if (document && typeof document.removeEventListener === 'function') document.removeEventListener('keydown', onKey);
      back.remove();
    };
    back._closeModal = close;
    if (document && typeof document.addEventListener === 'function') document.addEventListener('keydown', onKey);
    back.addEventListener('click', function (e) {
      if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) close();
    });
  }
  function renderUpdateLinks(newer, info) {
    const banner = document.getElementById('updateBanner');
    if (banner) {
      const showBanner = !!(newer && !updateBannerDismissed);
      banner.hidden = !showBanner;
      if (newer) {
        const bv = document.getElementById('ubVer');
        if (bv) bv.textContent = 'v' + (info && info.version ? info.version : '');
        const bc = document.getElementById('ubCur');
        if (bc) bc.textContent = 'v' + APP_VERSION;
      }
    }
    const box = document.getElementById('updateLinks');
    if (!box) return;
    box.hidden = true;
    if (!newer) return;
    const ver = document.getElementById('ulVer');
    if (ver) ver.textContent = 'v' + (info && info.version ? info.version : '');
    const hint = document.getElementById('ulHint');
    if (hint) hint.textContent = '百度网盘提取码：' + PAN_URLS.baiduCode + '；夸克可直接打开，也可复制链接';
  }
  function initUpdateLinks() {
    const bind = function (id, fn) {
      const el = document.getElementById(id);
      if (el) el.addEventListener('click', fn);
    };
    bind('ulSite', function () { openDownloadPage(); });
    bind('ulBaidu', function () { openExternal(PAN_URLS.baidu); });
    bind('ulQuark', function () { openExternal(PAN_URLS.quark); });
    bind('ulQuarkCopy', function () { copyQuarkLink(); });
    bind('btnUpdateDownload', function () { showUpdateModal(UPDATE.latest); });
    bind('btnUpdateClose', function () {
      updateBannerDismissed = true;
      const banner = document.getElementById('updateBanner');
      if (banner) banner.hidden = true;
    });
  }
  function renderUpdate(state, info, err) {
    const el = updateEls();
    if (el.current) el.current.textContent = APP_VERSION;
    if (el.btn) {
      el.btn.disabled = state === 'checking';
      /* 窄屏只显示图标（↻），宽屏显示文字：文案写到 .lbl 里，别覆盖掉图标节点 */
      const lbl = el.btn.querySelector('.lbl');
      const txt = state === 'checking' ? '检查中…' : '检查更新';
      if (lbl) lbl.textContent = txt; else el.btn.textContent = txt;
      el.btn.title = txt;
      el.btn.setAttribute('aria-label', txt);
    }
    const newer = !!(info && BC.update.isNewer(info.version, APP_VERSION));
    if (el.go) {
      el.go.hidden = !newer;
      el.go.textContent = window.BrushNative ? '下载新版 APK' : (window.BrushDesktop ? '打开下载页' : '刷新页面');
    }
    if (!el.text) return;
    if (state === 'checking') { el.text.textContent = '正在检查更新…'; return; }
    if (state === 'error') {
      el.text.textContent = '检查失败：' + ((err && (err.message || err)) || '网络不可用') + '（可稍后再试）';
      return;
    }
    const day = info && info.date ? '（' + String(info.date).slice(0, 10) + '）' : '';
    if (el.text.classList) el.text.classList.toggle('is-new', newer);
    renderUpdateLinks(newer, info);
    if (newer) {
      el.text.textContent = '发现新版本 v' + info.version + day + '，当前 v' + APP_VERSION +
        (updateNative() ? '。点「打开下载页」取新包' : '。点「刷新页面」即可更新');
    } else {
      el.text.textContent = '';
    }
  }
  function applyDownloads(value) {
    Object.assign(PAN_URLS, downloadUrls(value));
    for (const link of document.querySelectorAll?.('a[data-quark-download]') || []) {
      link.href = PAN_URLS.quark;
    }
    const button = document.getElementById('ulBaidu');
    if (button) button.textContent = '百度网盘（提取码 ' + PAN_URLS.baiduCode + '）';
    const code = document.getElementById('updateBaiduCode');
    if (code) code.textContent = PAN_URLS.baiduCode;
    for (const id of ['ulHint', 'updateModalHint']) {
      const hint = document.getElementById(id);
      if (hint) hint.textContent = '';
    }
  }
  async function checkForUpdate(opts) {
    opts = opts || {};
    if (!UPDATE_ENABLED) return null;          // 关闭时任何调用都静默退出
    if (UPDATE.checking) return UPDATE.latest;
    UPDATE.checking = true;
    if (!opts.silent) renderUpdate('checking');
    try {
      const info = await fetchLatestVersion();
      // 手动检查按本次结果刷新，缺配置时恢复内置值。后台仅取得镜像版本时保留当前链接。
      // 只有官方响应会写入 downloads 属性，官方撤下配置时也应清除旧地址。
      if (!opts.silent || Object.prototype.hasOwnProperty.call(info, 'downloads')) applyDownloads(info.downloads);
      UPDATE.latest = info; UPDATE.error = null;
      const newer = BC.update.isNewer(info.version, APP_VERSION);
      /* 静默检查只在「有新版」时写底栏，避免每次启动都多一行字 */
      if (!opts.silent || newer) renderUpdate('done', info);
      if (newer) {
        if (!opts.silent) updateBannerDismissed = false;
        renderUpdate('done', info);
        toast('发现新版本 v' + info.version + '（当前 v' + APP_VERSION + '），可点击顶部「下载」获取新版', 8000);
      } else if (!opts.silent) {
        toast('已是最新版本 v' + APP_VERSION, 2600);
      }
      return info;
    } catch (e) {
      if (!opts.silent) applyDownloads(null);
      UPDATE.error = e;
      if (!opts.silent) renderUpdate('error', null, e);
      if (!opts.silent) toast('检查更新失败：' + (e.message || e), 5000);
      return null;
    } finally { UPDATE.checking = false; }
  }
  function initUpdateUi() {
    initUpdateLinks();
    if (!UPDATE_ENABLED) {
      /* 暂时关闭：按钮/状态/面板一律隐藏，也不绑任何点击事件（页面底部只剩声明区） */
      ['updateBanner', 'btnCheckUpdate', 'btnUpdateGo', 'updateText', 'updateLinks'].forEach(function (id) {
        const node = document.getElementById(id);
        if (node) { node.hidden = true; node.style.display = 'none'; }
      });
      return;
    }
    const el = updateEls();
    if (el.current) el.current.textContent = APP_VERSION;
    /* 底栏自带 vX，状态行初始留空（空字符串有 :empty 样式，不占位） */
    if (el.text) el.text.textContent = '';
    if (el.btn) el.btn.addEventListener('click', function () { checkForUpdate({ silent: false }); });
    if (el.go) el.go.addEventListener('click', function () { if (updateNative()) showUpdateModal(UPDATE.latest); else updateReload(); });
  }

    return {
      PAN_URLS,
      UPDATE,
      updateEls,
      updateNative,
      updateSources,
      fetchLatestVersion,
      apkLatestUrl,
      updateTarget,
      openDownloadPage,
      updateReload,
      openExternal,
      copyQuarkLink,
      showUpdateModal,
      renderUpdateLinks,
      renderUpdate,
      checkForUpdate,
      initUpdateLinks,
      initUpdateUi
    };
  }

  const api = { PAN_URLS: browserUrls, createUpdateUi };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { updateUi: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
