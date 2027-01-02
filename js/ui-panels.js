/* BrushConv mobile topbar collapse, output modes & option groups (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  // 手机端只移动第二排。保留整个顶栏的布局高度，避免滚动时正文和滚动条二次跳动。
  function initMobileTopbarCollapse(deps) {
    const window = (deps && deps.window) || defaultWin;
    const document = (deps && deps.document) || defaultDoc;
    if (!window || !document) return;
    const bar = document.querySelector('.topbar');
    if (!bar) return;
    const rows = Array.from(bar.querySelectorAll('.nav-row'));
    if (!rows.length) return;
    const mobile = window.matchMedia ? window.matchMedia('(max-width: 640px)') : null;
    const page = document.scrollingElement || document.documentElement;
    let distance = 0, shift = 0, previous = 0, settle;
    let touchY = null, virtualY = 0;
    function position() {
      // 忽略 iOS 到顶、到底后的橡皮筋回弹。
      return Math.max(0, Math.min(page.scrollTop || window.scrollY || 0, page.scrollHeight - page.clientHeight));
    }
    function move(next) {
      const value = Math.min(distance, Math.max(0, next));
      if (value === shift) return;
      shift = value;
      bar.style.setProperty('--tools-lift', shift + 'px');
    }
    function reveal() {
      window.clearTimeout(settle);
      bar.classList.remove('tools-settle');
      if (shift) move(0);
    }
    function measure() {
      let height = 0;
      if (mobile ? mobile.matches : window.innerWidth <= 640) {
        for (const row of rows) {
          if (!row.offsetHeight) continue;
          const gap = parseFloat(window.getComputedStyle(row).marginTop) || 0;
          height = Math.max(height, row.offsetHeight + gap);
        }
      }
      if (height === distance) return;
      const wasHidden = distance > 0 && shift === distance;
      reveal();
      distance = height;
      touchY = null;
      virtualY = 0;
      previous = position();
      if (!height) bar.style.removeProperty('--tools-lift');
      else if (wasHidden && previous >= distance) move(distance);
    }
    function follow(y) {
      const dy = y - previous;
      previous = y;
      if (!dy || document.body.classList.contains('workspace-drawer-open')) return;
      window.clearTimeout(settle);
      bar.classList.remove('tools-settle');
      // 按实际滚动距离平移，反向滑动无需先回页首。内层列表、试画手势不驱动顶栏。
      move(Math.min(y, shift + dy));
      if (shift > 0 && shift < distance) {
        settle = window.setTimeout(function () {
          bar.classList.add('tools-settle');
          move(dy > 0 && y >= distance ? distance : 0);
        }, 140);
      }
    }
    measure();
    window.addEventListener('scroll', function () {
      if (!distance) return;
      const y = position();
      if (y) virtualY = 0;
      if (!virtualY) follow(y);
    }, { passive: true, capture: true });
    // 部分 UC / 夸克内核滚动时始终报告 0。仅此时用单指位移估算页面位置。
    // 真实位置一旦可读就取代估算值，不能将触摸与滚动距离相加。
    window.addEventListener('touchstart', function (e) {
      touchY = null;
      if (!distance || e.touches.length !== 1 || position() || page.scrollHeight <= page.clientHeight) return;
      if (e.target.closest && e.target.closest('input, select, textarea, #studioTrial, [role="dialog"], .workspace-nav')) return;
      for (let el = e.target; el && el !== document.body; el = el.parentElement) {
        if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(window.getComputedStyle(el).overflowY)) return;
      }
      touchY = e.touches[0].clientY;
    }, { passive: true });
    window.addEventListener('touchmove', function (e) {
      if (touchY === null) return;
      if (e.touches.length !== 1 || e.defaultPrevented || position()) { touchY = null; return; }
      const dy = touchY - e.touches[0].clientY;
      touchY = e.touches[0].clientY;
      virtualY = Math.max(0, Math.min(virtualY + dy, page.scrollHeight - page.clientHeight));
      follow(virtualY);
    }, { passive: true });
    window.addEventListener('resize', measure);
    if (typeof window.ResizeObserver === 'function') {
      const observer = new window.ResizeObserver(measure);
      rows.forEach(row => observer.observe(row));
    }
    // 键盘访问时不能把焦点藏在第一排下面。侧栏沿展开后的顶栏底边对齐。
    rows.forEach(row => row.addEventListener('focusin', reveal));
    const menu = document.getElementById('workspaceMenu');
    if (menu) menu.addEventListener('click', reveal);
  }

  // 只在源本来就有分层时默认用笔刷库；普通笔刷仍走 .brushset。
  function initOutputModes(deps) {
    const { BC, state, $, canWriteNativeFolders } = deps;
    const OptionCtor = (deps && deps.Option) || (typeof Option !== 'undefined' ? Option : null);
    const EventCtor = (deps && deps.Event) || (typeof Event !== 'undefined' ? Event : null);
    const mode = $('#optMode'), target = $('#optTarget');
    if (!mode || !target || !OptionCtor) return () => {};
    const pack = Array.from(mode.options).find(o => o.value === 'pack');
    if (!pack) return () => {};
    const label = pack.text;
    const native = new OptionCtor('自动建组', 'native', true);
    const library = new OptionCtor('笔刷库 .brushlibrary（Procreate 5.4+）', 'library');
    const goGroups = new OptionCtor('按来源分组（每组一个 .gobrushes）', 'gogroups', true);
    let goMerged = false, perFile = false, nonLibrarySingle = mode.value === 'single';
    let outputKind = '', manualProcreate = '', procreateDefault = 'pack', hadFiles = false;
    function sync() {
      const anyFiles = state.files.length > 0;
      if (hadFiles && !anyFiles) { manualProcreate = ''; goMerged = false; perFile = false; }
      hadFiles = anyFiles;
      const kind = target.value === 'brushset' && typeof BC.convert.makeProcreateLibraryAsync === 'function'
        ? 'library' : canWriteNativeFolders(target.value) ? 'native'
        : target.value === 'gopaint_set' && state.files.some(r => !r.parsing && r.hasGoGroups) ? 'gogroups' : 'pack';
      let nativeLabelChanged = false;
      if (kind === 'native') {
        const text = target.value === 'bru' ? '自动建组（父组 + 一级子组）' : '自动建组（有层级时合并 ABR）';
        if (native.text !== text) { native.text = text; nativeLabelChanged = true; }
      }
      const kindChanged = kind !== outputKind;
      if (kindChanged) {
        if (outputKind !== 'library') nonLibrarySingle = mode.value === 'single';
        native.remove();
        library.remove();
        goGroups.remove();
        if (kind === 'gogroups') mode.add(goGroups, 0);
        else if (kind === 'library') mode.add(library, 0);
        else if (kind === 'native') mode.add(native, 0);
        outputKind = kind;
      }
      if (kind === 'library') {
        const nested = state.files.some(rec => {
          if (rec.parsing || !(rec.hasSourceSubfolders || rec.hasNativeSubfolders)) return false;
          const sourceFolders = rec.hasSourceSubfolders ||
            (rec.kind === 'procreate' && /\.brushlibrary$/i.test(rec.parseName));
          return rec.brushes?.some(b => b && b.enabled !== false &&
            (sourceFolders || b.groupPath?.length > 1));
        });
        const nextDefault = nested ? 'library' : 'pack';
        if (!kindChanged && procreateDefault === nextDefault && mode.value === (manualProcreate || nextDefault)) return;
        procreateDefault = nextDefault;
        library.text = nested ? '笔刷库 .brushlibrary（默认，Procreate 5.4+）' : '笔刷库 .brushlibrary（Procreate 5.4+）';
        pack.text = nested ? '笔刷组 .brushset（兼容旧版）' : '笔刷组 .brushset（默认）';
        pack.defaultSelected = !nested;
        library.defaultSelected = nested;
        mode.value = manualProcreate || procreateDefault;
      } else {
        if (!kindChanged) {
          if (nativeLabelChanged && EventCtor) mode.dispatchEvent(new EventCtor('input', { bubbles: true }));
          return;
        }
        pack.text = kind === 'native' ? '按原文件分别打包' : kind === 'gogroups' ? '合成一个组（每个原文件）' : label;
        pack.defaultSelected = kind === 'pack';
        mode.value = nonLibrarySingle ? 'single' : kind === 'native' && !perFile ? 'native'
          : kind === 'gogroups' && !goMerged ? 'gogroups' : 'pack';
      }
      // 更新设置摘要和「恢复默认」，不把自动选择记为人工覆盖。
      if (EventCtor) mode.dispatchEvent(new EventCtor('input', { bubbles: true }));
    }
    mode.addEventListener('change', function () {
      if (outputKind === 'library') manualProcreate = mode.value === procreateDefault ? '' : mode.value;
      else {
        nonLibrarySingle = mode.value === 'single';
        if (outputKind === 'gogroups') goMerged = mode.value === 'pack';
        else if (outputKind === 'native') perFile = mode.value === 'pack';
      }
    });
    sync();
    return sync;
  }

  /* ---------- 设置分组（第197轮）----------
     高级设置里的「格式专属」面板跟随目标格式显示；两个折叠组标题右侧显示当前取值摘要；
     改过默认值的组标「已改 N 项」，底部「恢复默认」。只改显示，不改任何选项的 id 与取值。 */
  function initOptionGroups(deps) {
    const document = (deps && deps.document) || defaultDoc;
    const { $, isBusy, toast } = deps;
    const EventCtor = (deps && deps.Event) || (typeof Event !== 'undefined' ? Event : null);
    const MutationObs = (deps && 'MutationObserver' in deps)
      ? deps.MutationObserver
      : (typeof MutationObserver === 'function' ? MutationObserver : undefined);
    const rootEl = $('#options');
    const target = $('#optTarget');
    if (!rootEl || !target) return;
    // 参与计数/恢复默认的设置项；目标格式本身不算
    const fields = Array.prototype.slice.call(rootEl.querySelectorAll('select[id^="opt"], input[id^="opt"]'))
      .filter(function (el) { return el.id !== 'optTarget'; });
    function defaultOf(el) {
      if (el.tagName === 'SELECT') {
        for (let i = 0; i < el.options.length; i++) if (el.options[i].defaultSelected) return el.options[i].value;
        return el.options.length ? el.options[0].value : '';
      }
      return el.defaultValue;
    }
    const defaults = new Map(fields.map(function (el) { return [el, defaultOf(el)]; }));
    function isChanged(el) { return !!(el.validity && el.validity.badInput) || el.value !== defaults.get(el); }
    function isFieldVisible(el) {
      for (let p = el; p && p !== rootEl; p = p.parentElement || p.parentNode || p.parent) {
        if (p.hidden) return false;
      }
      return true;
    }
    function setHidden(el, hide) { if (el && el.hidden !== hide) el.hidden = hide; }
    function setText(el, text) { if (el && el.textContent !== text) el.textContent = text; }

    function update() {
      const t = target.value;
      const mode = $('#optMode');
      if (mode) defaults.set(mode, defaultOf(mode));
      const names = [];
      rootEl.querySelectorAll('.fmt-panel').forEach(function (p) {
        const wanted = (p.getAttribute('data-for') || '').split(/\s+/).indexOf(t) >= 0;
        // 面板里的行可能被别处隐藏（如 SAI2 文件夹只在桌面版出现）；一行都不显示时整块不显示
        let anyRow = false;
        p.querySelectorAll('.opt-row > .opt').forEach(function (r) { if (!r.hidden) anyRow = true; });
        const show = wanted && anyRow;
        setHidden(p, !show);
        if (show) names.push(p.querySelector('.fmt-title').textContent.replace(/\s*专属$/, ''));
      });
      setHidden($('#fmtNone'), names.length > 0);

      // 「按来源分文件夹」只在每支单独文件且输出方式本身可用时生效
      const modeEl = $('#optMode');
      const modeAvailable = !!(modeEl && !(modeEl.dataset && modeEl.dataset.depOff === '1') && (isBusy() || !modeEl.disabled));
      const single = modeAvailable && modeEl.value === 'single';
      const grp = $('#optGroup');
      if (grp) {
        grp.dataset.depOff = single ? '' : '1';
        grp.disabled = !single || isBusy();
      }
      setHidden($('#optGroupHint'), !!single);

      rootEl.querySelectorAll('.opt-group').forEach(function (g) {
        const n = fields.filter(function (el) { return g.contains(el) && isFieldVisible(el) && isChanged(el); }).length;
        const badge = g.querySelector('.og-changed');
        setText(badge, '已改 ' + n + ' 项');
        setHidden(badge, n === 0);
      });
      const total = fields.filter(function (el) { return isFieldVisible(el) && isChanged(el); }).length;
      setText($('#optChangedText'), '有 ' + total + ' 项不是默认值');
      setHidden($('#optFoot'), total === 0);
    }

    const reset = $('#btnOptReset');
    if (reset) reset.addEventListener('click', function () {
      if (isBusy()) return;
      fields.forEach(function (el) {
        if (!isChanged(el)) return;
        const def = defaults.get(el);
        if (el.validity && el.validity.badInput) el.value = def === '' ? '0' : '';
        el.value = def;
        // 让 app.js 里监听这些选项的逻辑（按钮文案、预检等）跟着刷新
        if (EventCtor) {
          el.dispatchEvent(new EventCtor('input', { bubbles: true }));
          el.dispatchEvent(new EventCtor('change', { bubbles: true }));
        }
      });
      update();
      toast('已恢复默认设置');
    });
    rootEl.addEventListener('change', update);
    rootEl.addEventListener('input', update);
    // 其它代码切换某行的 hidden（SAI2 文件夹/列表）时同步面板；update 只在值变化时才写，不会自激
    if (typeof MutationObs === 'function') {
      new MutationObs(update).observe(rootEl, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
    }
    update();
  }

  const api = { initMobileTopbarCollapse, initOutputModes, initOptionGroups };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { uiPanels: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
