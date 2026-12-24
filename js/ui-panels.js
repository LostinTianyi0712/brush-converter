/* BrushConv mobile topbar collapse, output modes & option groups (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  /* 手机竖屏：顶栏随上划逐渐收起（#307 / #308）
     —— 标题行和「转换并下载」始终钉住不动；
     —— 上面那层（「全选笔刷 / 参数对比」，data-nav-row=1）**先**消失，
        然后才是「分享保存 / 清空」（data-nav-row=2）；
     —— 跟手：进度 = 滚动位置的纯函数，起点只有 8px、180px 收完；触摸位移直接驱动（不等 scroll 事件）；
     —— 不重叠：每行只在自己的高度里收缩，不互相压盖；
     —— 收高与淡出同时进行（收高稍晚 15%），极端情况下允许行内裁剪，避免「卡一下再跳」。 */
  function initMobileTopbarCollapse(deps) {
    const window = (deps && deps.window) || defaultWin;
    const document = (deps && deps.document) || defaultDoc;
    if (!window || !document) return;
    const bar = document.querySelector('.topbar');
    if (!bar) return;
    const rows = Array.prototype.slice.call(bar.querySelectorAll('.nav-row'));
    if (!rows.length) return;
    const mq = window.matchMedia ? window.matchMedia('(max-width: 640px)') : null;
    const isMobile = function () { return mq ? mq.matches : window.innerWidth <= 640; };
    const scrollTop = function () {
      const se = document.scrollingElement || document.documentElement;
      return (window.scrollY || window.pageYOffset || 0) || (se && se.scrollTop) || (document.body && document.body.scrollTop) || 0;
    };
    const clamp01 = function (v) { return v < 0 ? 0 : v > 1 ? 1 : v; };
    // 收起顺序：行号小的先收（1 = 全选/参数对比 → 2 = 分享/清空）
    const order = rows.slice().sort(function (a, b) {
      return Number(a.getAttribute('data-nav-row') || 0) - Number(b.getAttribute('data-nav-row') || 0);
    });
    const START = 44, DIST = 300;   // 降低灵敏度：先划 44px 再开始收，300px 内收完（1:1 跟随）
    let bases = [];
    const resetRow = function (el) {
      el.style.height = '';
      el.style.opacity = '';
      el.style.transform = '';
      el.style.marginTop = '';
      el.style.pointerEvents = '';
    };
    const measure = function () {
      order.forEach(resetRow);
      if (!isMobile()) { bases = []; return; }
      bases = order.map(function (el) { return el.offsetHeight; });
      apply(scrollTop());
    };
    const apply = function (y) {
      if (!isMobile()) { order.forEach(resetRow); return; }
      const p = clamp01((y - START) / DIST);
      const n = order.length;
      order.forEach(function (el, i) {
        const from = i / n, span = 1 / n;
        const seg = clamp01((p - from) / span);
        /* 高度与滚动 1:1 收缩（滚多少收多少，最跟手），不位移所以不会压到下一行；
           透明度在每段前 40% 就归零，之后收的那截是透明的，基本看不到被裁的半截按钮。 */
        const fade = clamp01(seg / 0.4);
        const h = bases[i] || 0;
        el.style.opacity = String(1 - fade);
        el.style.transform = 'none';
        el.style.height = (h * (1 - seg)).toFixed(1) + 'px';
        el.style.marginTop = (8 * (1 - seg)).toFixed(1) + 'px';
        el.style.pointerEvents = fade > 0.5 ? 'none' : '';
      });
    };
    measure();
    window.addEventListener('load', measure);            // 字体/布局就绪后校准
    window.addEventListener('orientationchange', measure);
    if (mq && mq.addEventListener) mq.addEventListener('change', measure);
    else window.addEventListener('resize', measure);
    let ticking = false;
    let virtY = 0;
    const onScroll = function () {
      if (ticking) return;
      ticking = true;
      (window.requestAnimationFrame || function (f) { return setTimeout(f, 16); })(function () {
        ticking = false;
        const y = scrollTop();
        // 安卓/夸克：滚动时 scrollY 可能一直是 0；这种情况下不要用它把触摸累积量冲掉
        if (y > 0 || virtY === 0) virtY = y;
        apply(virtY);
      });
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    /* 触摸位移直接驱动进度（不等 scroll 事件），保证「跟手」 */
    let touchY = 0;
    window.addEventListener('touchstart', function (e) {
      if (!isMobile() || !e.touches || !e.touches.length) return;
      touchY = e.touches[0].clientY;
      virtY = Math.max(virtY, scrollTop());
    }, { passive: true });
    window.addEventListener('touchmove', function (e) {
      if (!isMobile() || !e.touches || !e.touches.length) return;
      const dy = touchY - e.touches[0].clientY;     // >0 = 手指上移 = 向下翻内容
      touchY = e.touches[0].clientY;
      if (!dy) return;
      const st = scrollTop();
      virtY = Math.max(0, (st > 0 ? st : virtY) + dy);
      apply(virtY);
    }, { passive: true });
    apply(scrollTop());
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
      if (hadFiles && !anyFiles) { manualProcreate = ''; goMerged = false; }
      hadFiles = anyFiles;
      const kind = target.value === 'brushset' && typeof BC.convert.makeProcreateLibraryAsync === 'function'
        ? 'library' : canWriteNativeFolders(target.value) ? 'native'
        : target.value === 'gopaint_set' && state.files.some(r => !r.parsing && r.hasGoGroups) ? 'gogroups' : 'pack';
      if (kind === 'native') {
        const text = target.value === 'bru' ? '自动建组（父组 + 一级子组）' : '自动建组（有层级时合并 ABR）';
        if (native.text !== text) native.text = text;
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
        if (!kindChanged) return;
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
      else if (outputKind === 'gogroups') goMerged = mode.value === 'pack';
      else perFile = mode.value === 'pack';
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
    function isChanged(el) { return el.value !== defaults.get(el); }
    function shortText(id) {
      const el = document && document.getElementById ? document.getElementById(id) : null;
      if (!el || el.selectedIndex < 0) return '';
      return el.options[el.selectedIndex].text.replace(/[（(].*$/, '').trim();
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

      // 「按来源分文件夹」只在每支单独文件时生效
      const single = $('#optMode') && $('#optMode').value === 'single';
      const grp = $('#optGroup');
      if (grp) {
        grp.dataset.depOff = single ? '' : '1';
        grp.disabled = !single || isBusy();
      }
      setHidden($('#optGroupHint'), !!single);

      setText($('#advSum'), (names.length ? names.join(' / ') + ' 专属 · ' : '') + '还原与近似 · 素材库');
      setText($('#outSum'), t === 'sai2' && $('#optSai2Native')?.value === 'tools' ? '原生工具组 · 合并为一个 ZIP' : [shortText('optMode'), shortText('optPack'), shortText('optBatchN')].filter(Boolean).join(' · '));

      rootEl.querySelectorAll('.opt-group').forEach(function (g) {
        const n = fields.filter(function (el) { return g.contains(el) && isChanged(el); }).length;
        const badge = g.querySelector('.og-changed');
        setText(badge, '已改 ' + n + ' 项');
        setHidden(badge, n === 0);
      });
      const total = fields.filter(isChanged).length;
      setText($('#optChangedText'), '有 ' + total + ' 项不是默认值');
      setHidden($('#optFoot'), total === 0);
    }

    const reset = $('#btnOptReset');
    if (reset) reset.addEventListener('click', function () {
      if (isBusy()) return;
      fields.forEach(function (el) {
        if (!isChanged(el)) return;
        el.value = defaults.get(el);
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
