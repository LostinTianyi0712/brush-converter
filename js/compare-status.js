/* BrushConv precheck, status feedback & compare modal (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;
  const defaultNav = typeof navigator !== 'undefined' ? navigator : null;

  /* 提示条（toast）：停留时间统一收短——默认 2.2s、最长 3.2s，点一下也能立刻关。
     以前有 5~12s 的长提示（下载图库、发现新版本等），手机上会一直挡着内容。 */
  const TOAST_DEFAULT_MS = 2200;
  const TOAST_MAX_MS = 3200;

  /* 事前预检：覆盖全部已勾选笔刷；参数级判断不代表视觉还原。 */
  // SUT / MTD 写端接收与 commonOpts 相同的 pressure 布尔值，不能将 UI
  // 的 pressureMode 当作强制重建开关，否则原位改参会误报飘带丢失。
  function reportOptions(opts) {
    if ((opts.target === 'udongman_sut' || opts.target === 'udongman_mtd') &&
        (opts.pressureMode === 'on' || opts.pressureMode === 'off')) {
      return { ...opts, pressure: opts.pressureMode === 'on', pressureMode: 'auto' };
    }
    return opts;
  }

  function splitLostItems(text) {
    const out = [];
    let depth = 0, start = 0;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === '(' || ch === '（') depth++;
      else if (ch === ')' || ch === '）') depth = Math.max(0, depth - 1);
      else if (ch === '、' && depth === 0) {
        out.push(text.slice(start, i));
        start = i + 1;
      }
    }
    out.push(text.slice(start));
    return out;
  }

  /* Prepare visible links before the next tap; conversion itself may outlive
     the user activation needed by mobile download/share UI. */
  function formatSize(n) {
    if (!n && n !== 0) return '';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  /**
   * @param {{
   *   BC: any,
   *   state: any,
   *   $: (sel: string) => any,
   *   progressEl?: any,
   *   window?: any,
   *   document?: any,
   *   navigator?: any,
   *   sleep?: (ms: number) => Promise<void>,
   *   getOpts: () => any,
   *   importTipResolutionNotice?: (brushes: any[], limit: number) => string,
   *   abrTipAuditList?: (brushes: any[], opts: any) => any[],
   *   goPaintCompareKey?: (opts: any) => string,
   *   pushLog?: (line: string) => void,
   *   shareButtonLabel?: () => string,
   *   syncShareButtons?: () => void,
   *   getPanUrls?: () => any,
   *   getLastSavedFiles?: () => any,
   *   getPreparedShare?: () => any,
   *   setPreparedShare?: (v: any) => void,
   *   getPreparedShareSource?: () => any,
   *   setPreparedShareSource?: (v: any) => void
   * }} deps
   */
  function createCompareStatus(deps) {
    const window = (deps && deps.window) || defaultWin || {};
    const document = (deps && deps.document) || defaultDoc;
    const navigator = (deps && deps.navigator) || defaultNav || { userAgent: '' };
    const {
      BC, state, $, progressEl, getOpts, importTipResolutionNotice, abrTipAuditList,
      goPaintCompareKey, pushLog, shareButtonLabel, syncShareButtons, getPanUrls,
      getLastSavedFiles, getPreparedShare, setPreparedShare,
      getPreparedShareSource, setPreparedShareSource
    } = deps;
    const sleep = (deps && deps.sleep) || (ms => new Promise(r => setTimeout(r, ms)));

    let precheckVersion = 0;
    function schedulePrecheck() {
      precheckVersion++;
      clearTimeout(state._precheckT);
      state._precheckT = setTimeout(updatePrecheck, 120);
    }

    async function updatePrecheck() {
      const version = ++precheckVersion;
      const el = $('#precheck');
      if (!el) return;
      const sel = $('#optTarget');
      const target = sel ? sel.value : 'bru';
      const brushes = [];
      for (const rec of state.files) {
        for (const b of (rec.brushes || [])) {
          if (b && b.enabled !== false) brushes.push(b);
        }
      }
      if (!brushes.length || !BC.convert.brushLossReport) { el.style.display = 'none'; return; }
      try {
        // SUT 透传和 GIH 选帧都依赖整组选中状态，不能把四格预检批次当成用户选区。
        const opts = reportOptions(getOpts()), reports = [], summary = {};
        const whole = ['sut', 'udongman_sut', 'mtd', 'udongman_mtd'].includes(target) ||
          (target === 'gih' && brushes.some(b => b._rawKind === 'gih'));
        const batch = whole ? brushes.length : 4;
        let deadline = Date.now() + 8;
        for (let i = 0; i < brushes.length; i += batch) {
          if (Date.now() >= deadline || state.converting) {
            do {
              await sleep(state.converting ? 150 : 0);
              if (version !== precheckVersion) return;
            } while (state.converting);
            deadline = Date.now() + 8;
          }
          reports.push(BC.convert.brushLossReport(brushes.slice(i, i + batch), [target], opts, summary));
        }
        const txt = reports.join('\n');
        const lines = txt.split(String.fromCharCode(10));
        const lostLines = lines.filter(function (l) { return /^\s+丢失：/.test(l); });
        const names = [];
        lostLines.forEach(function (ln) {
          splitLostItems(ln.replace(/^\s+丢失：/, '')).forEach(function (x) {
            const nm = x.split('(')[0].trim();
            if (nm && names.indexOf(nm) < 0) names.push(nm);
          });
        });
        // 混合批次里飘带不一定在第一支，勿让断线风险被前八项截掉。
        const ribbon = names.findIndex(n => n.startsWith('CSP 飘带'));
        if (ribbon >= 8) names.unshift(names.splice(ribbon, 1)[0]);
        let text = '预检：已检查 ' + brushes.length + ' 支，目标格式 ' + target;
        if (summary.bruFallbackBaked) text += '，' + summary.bruFallbackBaked + ' 支将静态合成';
        if (summary.bruFallbackMain) text += '，' + summary.bruFallbackMain + ' 支仅保留主笔';
        if (summary.goPaintDualPending) text += '，' + summary.goPaintDualPending + ' 支的副笔保留情况需看导出结果';
        if (summary.goPaintDualMain) text += '，' + summary.goPaintDualMain + ' 支仅保留主笔';
        if (names.length) {
          text += '；存在近似/未完整写入/丢失 ' + names.length + ' 类参数（' + names.slice(0, 8).join('、') + (names.length > 8 ? '…' : '') + '），详见转换报告';
        } else if (!summary.bruFallbackBaked && !summary.bruFallbackMain && !summary.goPaintDualPending && !summary.goPaintDualMain) {
          text += ' 未发现已知未写入项；参数检查不保证笔触一致';
        }
        el.textContent = text;
        el.style.display = '';
      } catch (e) { el.style.display = 'none'; }
      // 没有笔尖（shape）图的笔刷在预检里也要说清楚：转出后是参数生成的圆形/椭圆笔尖。
      try {
        if (version !== precheckVersion) return;
        const opts = getOpts();
        const tipResolutionNotice = opts.target === 'texture_png' ? '' : (importTipResolutionNotice ? importTipResolutionNotice(brushes, opts.tipSize) : '');
        if (tipResolutionNotice && el.style.display !== 'none') el.textContent += '；' + tipResolutionNotice;
        const list = opts.target === 'abr' && abrTipAuditList ? abrTipAuditList(brushes, opts) : brushes;
        const audit = BC.convert.tipSourceAudit ? BC.convert.tipSourceAudit(list, opts) : null;
        /* 【第271轮】预检只提「需要用户动手」的项：
           · 引用了素材库笔尖却没取到 → 去导图库
           · 画世界内置纹理没载入 → 去下纹理库
           · 画世界参数化笔尖（源里没有图、也没引用）→ **不提**，任何图库都补不了，
             以前那句「N 支没有笔尖图、会用参数生成笔尖」只会让人以为图库没生效 */
        const needLib = (state.hsjShapesLoading && !BC.hsjShapes) ? 0 : ((audit && (audit.noTipRef || []).length) || 0);
        const texMissing = (state.hsjTexLoading && !BC.hsjTextures) ? 0 : ((audit && (audit.bruTexMissing || []).length) || 0);
        const procreateMissing = (state.shapeLibLoading && !(state.shapeLib && state.shapeLib.size)) ? 0 : ((audit && (audit.procreateBundledMissing || []).length) || 0);
        const kritaMissing = (audit && (audit.kritaMissing || []).length) || 0;
        const otherNoTip = (audit && (audit.noTipOther || []).length) || 0;
        if (audit && (needLib || texMissing || procreateMissing || kritaMissing || otherNoTip) && el.style.display !== 'none') {
          const parts = [];
          if (needLib) parts.push(needLib + ' 支的笔尖图没从素材库取到（导入笔尖图库后重试）');
          if (texMissing) parts.push(texMissing + ' 支画世界内置纹理未载入（需下载纹理库）');
          if (procreateMissing) parts.push(procreateMissing + ' 支 Procreate 笔刷缺少内置素材（需导入 Procreate 笔尖图库）');
          if (kritaMissing) parts.push(kritaMissing + ' 支 Krita 笔刷缺少主笔尖素材（需补齐源包素材）');
          if (otherNoTip) parts.push(otherNoTip + ' 支没有笔尖图、会按参数生成');
          el.textContent += '；另 ' + parts.join('，');
        }
      } catch (e) { /* ignore */ }
    }

    function toast(msg, ms) {
      if (!document) return;
      let el = document.getElementById('toast');
      if (!el) {
        el = document.createElement('div');
        el.id = 'toast';
        document.body.appendChild(el);
      }
      if (!el.getAttribute || !el.getAttribute('role')) el.setAttribute('role', 'status');
      if (!el.getAttribute || !el.getAttribute('aria-live')) el.setAttribute('aria-live', 'polite');
      if (!el._toastBound) {
        el._toastBound = true;
        el.addEventListener('click', function () { clearTimeout(el._t); });
        el.addEventListener('click', function () { el.classList.remove('show'); });
      }
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) ms = TOAST_DEFAULT_MS;
      const wait = Math.max(500, Math.min(ms || TOAST_DEFAULT_MS, TOAST_MAX_MS));
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(el._t);
      el._t = setTimeout(() => el.classList.remove('show'), wait);
    }

    /* 【第290轮（作者：Claude）】输出位置可点击：桌面版直接打开保存文件夹，安卓打开系统「下载」。
       网页版拿不到真实路径（浏览器下载 / showDirectoryPicker 都不给路径），保持纯文字。 */
    let outputOpenTarget = null;
    let outputLocVersion = 0;
    let outputLocInited = false;
    let warnPanelInited = false;
    let compareInited = false;
    function canOpenLocation(loc) {
      if (!loc) return false;
      if (loc.kind === 'desktop') return !!(loc.dir && window.BrushDesktop && typeof window.BrushDesktop.openFolder === 'function');
      if (loc.kind === 'android') return !!(window.BrushNative && typeof window.BrushNative.openDownloads === 'function');
      return false;
    }
    function lastSaveLocation() {
      return window.BCSaver && window.BCSaver.lastLocation ? window.BCSaver.lastLocation : null;
    }
    function setOutputLocation(text, loc) {
      outputLocVersion++;
      const el = document && document.getElementById ? document.getElementById('outPathText') : null;
      if (!el) return;
      el.textContent = text || '已取消保存';
      /* 不传 loc = 刚保存完：取保存器记下的位置（调用点不加新标识符，测试里抠出 convertAllOnce 的桩不用改） */
      if (loc === undefined) loc = lastSaveLocation();
      outputOpenTarget = text && canOpenLocation(loc) ? loc : null;
      el.classList.toggle('openable', !!outputOpenTarget);
      if (outputOpenTarget) {
        el.title = '点击打开这个文件夹';
        el.setAttribute('role', 'button');
        el.tabIndex = 0;
      } else {
        el.removeAttribute('title');
        el.removeAttribute('role');
        el.removeAttribute('tabindex');
      }
    }
    async function openOutputLocation() {
      const loc = outputOpenTarget;
      if (!loc) return;
      try {
        if (loc.kind === 'desktop') {
          const r = await window.BrushDesktop.openFolder(loc.dir);
          if (!r || !r.ok) toast('打不开文件夹：' + ((r && r.error) || '未知原因'), 5000);
        } else if (loc.kind === 'android') {
          if (!window.BrushNative.openDownloads()) toast('打不开系统「下载」，请到 文件管理 → 下载 / 画世界笔刷 查看', 6000);
        }
      } catch (e) {
        toast('打不开文件夹：' + (e && e.message ? e.message : e), 5000);
      }
    }
    function defaultOutputHint() {
      const ua = (navigator.userAgent || '').toLowerCase();
      const isIOS = /iphone|ipad|ipod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
      if (isIOS) return '「文件」App → 下载项';
      if (window.BrushNative) return '下载 / 画世界笔刷 /（安卓）';
      if (window.BrushDesktop) return '转换时选择文件夹（桌面版）';
      return '浏览器默认下载目录';
    }
    function initOutputLocation() {
      if (outputLocInited) return;
      outputLocInited = true;
      setOutputLocation(defaultOutputHint(), null);
      const locVersion = outputLocVersion;
      /* 【第290轮】桌面版已记住保存目录时，一打开就显示真实路径并可点击打开 */
      if (window.BrushDesktop && typeof window.BrushDesktop.getOutputFolder === 'function') {
        Promise.resolve(window.BrushDesktop.getOutputFolder()).then(function (dir) {
          if (dir && locVersion === outputLocVersion) setOutputLocation('保存到 ' + dir, { kind: 'desktop', dir: dir });
        }).catch(function () { /* 拿不到就保留默认提示 */ });
      }
      const el = document && document.getElementById ? document.getElementById('outPathText') : null;
      if (!el) return;
      el.addEventListener('click', openOutputLocation);
      el.addEventListener('keydown', function (e) {
        if (!outputOpenTarget) return;
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openOutputLocation(); }
      });
    }

    function setProgress(p, text) {
      if (!progressEl) return;
      const bar = progressEl.querySelector ? progressEl.querySelector('.bar') : null;
      const ptext = progressEl.querySelector ? progressEl.querySelector('.ptext') : null;
      if (p === null) {
        // 有文字时保留面板显示阶段提示（解压中/解析中）；无文字才隐藏进度条
        if (!text) { progressEl.classList.add('hidden'); return; }
        progressEl.classList.remove('hidden');
        if (bar) bar.style.width = '0%';
        if (ptext) ptext.textContent = text;
        return;
      }
      const ratio = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0;
      progressEl.classList.remove('hidden');
      if (bar) bar.style.width = Math.round(ratio * 100) + '%';
      if (ptext) ptext.textContent = text || '';
    }

    /* #264 转换提示常驻面板：警告/失败原因不再一闪而过 */
    function renderWarnings(hasOutput = true) {
      const panel = $('#warnPanel');
      const list = $('#warnList');
      const head = $('#warnHead');
      if (!panel || !list) return;
      const items = (state.lastWarnings || []).filter(function (w) { return w && String(w).trim(); });
      if (!items.length) {
        panel.style.display = 'none';
        list.innerHTML = '';
        return;
      }
      panel.style.display = '';
      head.textContent = '转换提示（' + items.length + ' 条，可能影响目标软件里的显示效果）';
      list.innerHTML = '';
      items.slice(0, 30).forEach(function (w) {
        const row = document.createElement('div');
        row.className = 'result-item result-warn';
        const name = document.createElement('span');
        name.className = 'result-name';
        name.textContent = String(w);
        row.appendChild(name);
        list.appendChild(row);
      });
      if (items.length > 30) {
        // A conversion can have warnings without producing a report. Keep
        // the remaining notes in the panel, with native keyboard disclosure.
        const more = document.createElement('details');
        more.className = 'result-item result-warn';
        more.style.display = 'block';
        const summary = document.createElement('summary');
        summary.className = 'result-name';
        summary.style.cursor = 'pointer';
        summary.textContent = '另有 ' + (items.length - 30) + ' 条提示' +
          (hasOutput ? '（展开查看）' : '（本次没有输出文件，展开查看）');
        const rest = document.createElement('div');
        rest.className = 'result-name';
        rest.style.whiteSpace = 'pre-wrap';
        rest.style.marginTop = '6px';
        rest.textContent = items.slice(30).join('\n');
        more.appendChild(summary);
        more.appendChild(rest);
        list.appendChild(more);
      }
    }

    function initWarnPanel() {
      if (warnPanelInited) return;
      const btn = $('#btnWarnClose');
      if (!btn) return;
      warnPanelInited = true;
      btn.addEventListener('click', function () { const p = $('#warnPanel'); if (p) p.style.display = 'none'; });
    }

    function renderResultPanel() {
      const panel = $('#resultPanel');
      const list = $('#resultList');
      if (!panel || !list) return;
      const files = (getLastSavedFiles && getLastSavedFiles()) || [];
      const webOnly = !window.BrushNative && !window.BrushDesktop;
      const saver = window.BCSaver;
      if (!files.length || !webOnly) {
        if (saver && saver.releaseDownloads) saver.releaseDownloads();
        if (setPreparedShare) setPreparedShare(null);
        if (setPreparedShareSource) setPreparedShareSource(null);
        if (syncShareButtons) syncShareButtons();
        panel.style.display = 'none';
        list.innerHTML = '';
        return;
      }
      panel.style.display = '';
      list.innerHTML = '';
      let share = getPreparedShare ? getPreparedShare() : null;
      const shareSource = getPreparedShareSource ? getPreparedShareSource() : null;
      if (shareSource !== files) {
        if (shareSource && saver && saver.releaseDownloads) saver.releaseDownloads();
        if (setPreparedShareSource) setPreparedShareSource(files);
        share = null;
        if (saver && saver.prepareShare) {
          try { share = saver.prepareShare(files); }
          catch (e) { if (pushLog) pushLog('SHARE 准备失败：' + (e.message || e)); }
        }
        if (setPreparedShare) setPreparedShare(share);
      }
      if (syncShareButtons) syncShareButtons();
      const iosWebKit = window.BCSaver && typeof window.BCSaver.isIOSWebKit === 'function'
        ? window.BCSaver.isIOSWebKit() : false;
      if (iosWebKit) {
        const iosNote = document.createElement('div');
        iosNote.className = 'result-item result-warn';
        const iosTxt = document.createElement('span');
        iosTxt.className = 'result-name';
        iosTxt.textContent = '苹果：下载后到「文件」App 查看。' +
          (share ? '也可用「' + (shareButtonLabel ? shareButtonLabel() : '分享保存') + '」存到文件。' : '');
        iosNote.appendChild(iosTxt);
        list.appendChild(iosNote);
      }
      const hostile = window.BCSaver && typeof window.BCSaver.downloadHostileName === 'function'
        ? window.BCSaver.downloadHostileName() : '';
      if (hostile) {
        const note = document.createElement('div');
        note.className = 'result-item result-warn';
        const txt = document.createElement('span');
        txt.className = 'result-name';
        txt.textContent = share
          ? (share.zipped ? '没反应就用「分享ZIP保存」。' : '没反应就用「分享保存」。')
          : '这个浏览器可能拦下载，请用系统浏览器打开后重试。';
        note.appendChild(txt);
        if (!iosWebKit) {
          const panUrls = getPanUrls ? getPanUrls() : null;
          const quarkUrl = panUrls && panUrls.quark;
          if (/^https?:\/\//i.test(String(quarkUrl || ''))) {
            const appLink = document.createElement('a');
            appLink.className = 'btn primary';
            appLink.setAttribute('data-quark-download', '');
            appLink.href = String(quarkUrl);
            appLink.target = '_blank';
            appLink.rel = 'noopener noreferrer';
            appLink.textContent = '安卓版 App（夸克网盘）';
            note.appendChild(appLink);
          }
        }
        list.appendChild(note);
      }
      const mobileDownloads = saver && saver.isMobileBrowser && saver.isMobileBrowser();
      files.forEach(function (f) {
        const row = document.createElement('div');
        row.className = 'result-item';
        const name = document.createElement('span');
        name.className = 'result-name';
        const save = document.createElement('a');
        save.className = 'btn ghost';
        save.textContent = /\.zip$/i.test(f.name) ? '下载ZIP' : '下载';
        let link = null;
        try { if (saver && saver.prepareDownload) link = saver.prepareDownload(f); }
        catch (e) { if (pushLog) pushLog('DOWNLOAD 准备失败：' + (e.message || e)); }
        // 手机浏览器下载散件时只使用文件名，来源目录不是下载路径。
        const downloadName = mobileDownloads && link ? link.name : f.name;
        const source = downloadName !== f.name ? f.name.split(/[\\/]/).slice(0, -1).join('/') : '';
        name.textContent = downloadName + '（' + formatSize(f.data ? f.data.length : 0) + '）' +
          (source ? ' · 来源：' + source : '');
        if (link) {
          save.href = link.url;
          save.download = link.name;
          save.rel = 'noopener';
        } else save.setAttribute('aria-disabled', 'true');
        save.addEventListener('click', function (e) {
          if (!link) { e.preventDefault(); toast('下载链接未能生成，请分批转换或换浏览器重试', 7000); return; }
          // Let the anchor's default action run on this real tap.
          toast('已请求下载：' + link.name, 3000);
        });
        row.appendChild(name);
        row.appendChild(save);
        list.appendChild(row);
      });
    }

    // 参数对比预览（转换前也能看）
    function initCompare() {
      if (compareInited) return;
      const btn = $('#btnCompare');
      const modal = $('#compareModal');
      const frame = $('#compareFrame');
      const close = $('#compareClose');
      if (!btn || !modal || !frame) return;
      compareInited = true;
      frame.setAttribute('sandbox', '');
      btn.addEventListener('click', function () {
        const sel = $('#optTarget');
        const target = sel ? sel.value : 'bru';
        const brushes = [];
        for (const rec of state.files) {
          for (const b of (rec.brushes || [])) if (b && b.enabled !== false) brushes.push(b);
        }
        if (!brushes.length) { toast('先添加笔刷文件'); return; }
        try {
          const opts = getOpts(), previous = state.lastGoPaintCompare;
          const same = previous && goPaintCompareKey && previous.key === goPaintCompareKey(opts) && previous.shapeLib === state.shapeLib &&
            previous.selection.length === brushes.length && previous.selection.every((b, i) => b === brushes[i]);
          if (!same) state.lastGoPaintCompare = null;
          const html = BC.convert.buildCompareHtml(brushes.slice(0, 20), target, {
            options: reportOptions(opts), selection: brushes, goPaintOutcomes: same ? previous.outcomes : undefined
          });
          frame.srcdoc = html;
          modal.style.display = 'flex';
          try { (close || modal).focus(); } catch (e) { /* ignore */ }
        } catch (e) { toast('生成对比失败：' + e.message); }
      });
      if (close) close.addEventListener('click', closeCompare);
      modal.addEventListener('click', function (ev) { if (ev.target === modal) closeCompare(); });
      // #265 以前只能点按钮/背板关，ESC 无效，也没有焦点圈禁
      function closeCompare() {
        modal.style.display = 'none';
        frame.srcdoc = '';
        try { btn.focus(); } catch (e) { /* ignore */ }
      }
      if (document) {
        document.addEventListener('keydown', function (ev) {
          if (ev.defaultPrevented || ev.key !== 'Escape' || modal.style.display !== 'flex') return;
          ev.preventDefault();
          closeCompare();
        });
      }
      modal.addEventListener('keydown', function (ev) {
        if (ev.defaultPrevented || ev.key !== 'Tab') return;
        const focusables = modal.querySelectorAll('button, [href], input, select, textarea, iframe, [tabindex]:not([tabindex="-1"])');
        if (!focusables.length) return;
        const first = focusables[0], last = focusables[focusables.length - 1];
        if (ev.shiftKey && document && document.activeElement === first) { ev.preventDefault(); last.focus(); }
        else if (!ev.shiftKey && document && document.activeElement === last) { ev.preventDefault(); first.focus(); }
      });
    }

    return {
      reportOptions,
      schedulePrecheck,
      updatePrecheck,
      toast,
      canOpenLocation,
      setOutputLocation,
      openOutputLocation,
      lastSaveLocation,
      defaultOutputHint,
      initOutputLocation,
      setProgress,
      formatSize,
      renderWarnings,
      initWarnPanel,
      renderResultPanel,
      initCompare
    };
  }

  const api = { createCompareStatus, reportOptions, formatSize, TOAST_DEFAULT_MS, TOAST_MAX_MS };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { compareStatus: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
