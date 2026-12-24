/* BrushConv preview list, file cards & toolbar (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const defaultWin = typeof window !== 'undefined' ? window : null;
  const defaultDoc = typeof document !== 'undefined' ? document : null;

  /**
   * @param {{
   *   state: any,
   *   filesEl: any,
   *   emptyEl: any,
   *   $: (sel: string) => any,
   *   document?: any,
   *   window?: any,
   *   strokePreview: (brush: any, cv: any) => void,
   *   esc: (s: any) => string,
   *   fmtSize: (n: number) => string,
   *   isBusy: () => boolean,
   *   isImporting: () => boolean,
   *   toast: (msg: string, ms?: number) => void,
   *   syncOutputMode?: () => void,
   *   updateConvertButton: (refreshCards?: boolean) => void,
   *   schedulePrecheck: () => void,
   *   makeRecord?: (name: string, bytes: any, relDir?: string) => any,
   *   hsjTexReady?: () => boolean,
   *   needsHsjTexture?: (brush: any) => boolean,
   *   loadBundledShapeLib?: (opts?: any) => Promise<any>,
   *   downloadShapeLibPack?: (btn: any, pack: any) => Promise<any>,
   *   getShapeLibPacks?: () => any,
   *   matchesBrushFilter?: (b: any) => boolean,
   *   makeBrushItem?: (rec: any, b: any, bi: number, fi: number) => any
   * }} deps
   */
  function createPreviewList(deps) {
    const window = (deps && deps.window) || defaultWin || {};
    const document = (deps && deps.document) || defaultDoc;
    const {
      state, filesEl, emptyEl, $, strokePreview, esc, fmtSize,
      isBusy, isImporting, toast, syncOutputMode, updateConvertButton,
      schedulePrecheck, makeRecord, hsjTexReady, needsHsjTexture,
      loadBundledShapeLib, downloadShapeLibPack, getShapeLibPacks
    } = deps;

    const raf = typeof window.requestAnimationFrame === 'function'
      ? window.requestAnimationFrame.bind(window)
      : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn => setTimeout(fn, 16)));
    const caf = typeof window.cancelAnimationFrame === 'function'
      ? window.cancelAnimationFrame.bind(window)
      : (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout);
    const nowMs = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now() : Date.now());
    const IO = typeof window.IntersectionObserver !== 'undefined'
      ? window.IntersectionObserver
      : (typeof IntersectionObserver !== 'undefined' ? IntersectionObserver : undefined);

    function matchesBrushFilter(b) {
      if (!b) return false;
      const fk = state.filterKind || 'all';
      if (fk === 'dual' && !b.dualOn) return false;
      if (fk === 'textured' && !(b.hasTexture || b.hasGrain || b._grainRgba || b._patternPixels)) return false;
      if (fk === 'synth' && b.tipSource !== 'synth') return false;
      const q = String(state.searchQuery || '').trim().toLowerCase();
      if (q) {
        const name = String(b.name || '未命名').toLowerCase();
        const dualName = b.dualBrush && b.dualBrush.name ? String(b.dualBrush.name).toLowerCase() : '';
        if (name.indexOf(q) < 0 && dualName.indexOf(q) < 0) return false;
      }
      return true;
    }

    const matchesFilter = (deps && deps.matchesBrushFilter) || matchesBrushFilter;

    function updatePreviewToolbar(totalCount, selectedCount) {
      const tb = $ && $('#previewToolbar');
      const sum = $ && $('#previewSummary');
      if (!tb) return;
      tb.hidden = !state.files.length || !totalCount;
      if (sum) {
        sum.textContent = '共 ' + state.files.length + ' 个文件 · 已选 ' + selectedCount + ' / ' + totalCount + ' 支';
      }
      const busy = isBusy();
      const invBtn = $('#btnInvertSel');
      if (invBtn) invBtn.disabled = busy;
      const searchEl = $('#brushSearch');
      if (searchEl) searchEl.disabled = busy;
    }

    /* 预览绘制排队：只画进入可视区域的卡片，每帧少量 */
    let previewObserver = null;
    const previewQueue = [];
    let previewScheduled = false;

    function observePreview(cv, brush) {
      if (typeof IO === 'undefined') { schedulePreview(cv, brush); return; }
      if (!previewObserver) {
        previewObserver = new IO(function (entries, observer) {
          if (observer !== previewObserver) return;
          for (const en of entries) {
            if (!en.isIntersecting) continue;
            const t = en.target;
            previewObserver.unobserve(t);
            if (t._brush) schedulePreview(t, t._brush);
          }
        }, { rootMargin: '300px 0px' });
      }
      cv._brush = brush;
      previewObserver.observe(cv);
    }

    function schedulePreview(cv, brush) {
      previewQueue.push({ cv: cv, brush: brush });
      if (!previewScheduled) {
        previewScheduled = true;
        const run = function () {
          const t0 = nowMs();
          let n = 0;
          while (previewQueue.length && n < 3 && (nowMs() - t0 < 8)) {
            const it = previewQueue.shift();
            try { strokePreview(it.brush, it.cv); } catch (e) { /* 忽略单支失败 */ }
            n++;
          }
          if (previewQueue.length) raf(run);
          else previewScheduled = false;
        };
        raf(run);
      }
    }

    /* 批量选择后只同步已有 DOM，不重建整个列表 */
    function syncSelectionUI() {
      if (state.__brushUI) {
        state.__brushUI.forEach(function (ui) {
          const on = ui.brush.enabled !== false;
          ui.input.checked = on;
          ui.item.classList.toggle('off', !on);
        });
      }
      if (syncOutputMode) syncOutputMode();
      updateConvertButton();
      schedulePrecheck();
    }

    function makeBrushItem(rec, b, bi, fi) {
      const item = document.createElement('div');
      item.className = 'brush-item' + (b.enabled === false ? ' off' : '');
      const tipCv = document.createElement('canvas');
      tipCv.className = 'tip';
      tipCv.width = 260; tipCv.height = 96;
      observePreview(tipCv, b);
      const info = document.createElement('div');
      info.className = 'binfo';
      const tags = [];
      if (b.pressure) tags.push('<span class="tag">压感</span>');
      if (b.tipSource === 'synth') tags.push(b.bruProceduralTip ? '<span class="tag gray">参数化笔尖</span>'
        : b.source === 'bru' ? '<span class="tag gray">笔尖原图缺失</span>' : '<span class="tag gray">合成圆头</span>');
      if (b.shapeFromLibrary) tags.push('<span class="tag">图库补回</span>');
      if (b.hasTexture && (b._grainRgba || b._patternPixels || (hsjTexReady && hsjTexReady() && needsHsjTexture && needsHsjTexture(b)))) tags.push('<span class="tag teal">纹理</span>');
      else if (b.hasGrain) tags.push('<span class="tag gray">纹理略</span>');
      if (b.scatterOn && (b.scatterPct || 0) > 0) tags.push('<span class="tag">散布</span>');
      if (b.dualOn) {
        const di = b.dualBrush || {};
        const dt = '双笔刷：' + (di.name || '第二支笔尖') + ' · ' + (di.blend || '') +
          (di.diameter ? ' · ' + Math.round(di.diameter) + 'px' : '') +
          (di.useScatter ? ' · 散布' + Math.round(di.scatterPct || 0) + '%×' + (di.count || 1) : '');
        tags.push('<span class="tag" title="' + esc(dt) + '">双笔刷</span>');
      }
      const groups = Array.isArray(b.groupPath) ? b.groupPath : (b.group ? [b.group] : []);
      const trail = [rec.relDir].concat(groups).filter(Boolean).join(' / ');
      if (trail) {
        const chars = Array.from(trail);
        const label = chars.length > 26 ? chars.slice(0, 10).join('') + '…' + chars.slice(-14).join('') : trail;
        tags.unshift('<span class="tag gray" title="' + esc(trail) + '">目录：' + esc(label) + '</span>');
      }
      info.innerHTML = '<div class="bname" title="' + esc(trail ? trail + ' / ' + b.name : b.name) + '">' + (esc(b.name) || '未命名') + '</div>' +
        '<div class="bparams">尺寸 ' + Math.round(b.sizePx || 0) + 'px · 间距 ' + (b.spacingPct || 0).toFixed(1) + '% · 不透明度 ' +
        Math.round((b.opacity === undefined ? 1 : b.opacity) * 100) + '% ' + tags.join(' ') + '</div>';
      const toggle = document.createElement('label');
      toggle.className = 'tog';
      toggle.innerHTML = '<input type="checkbox" ' + (b.enabled === false ? '' : 'checked') + '><span>转换</span>';
      const inputEl = toggle.querySelector('input');
      inputEl.disabled = isBusy();
      const applyToggle = checked => {
        b.enabled = checked;
        inputEl.checked = checked;
        item.classList.toggle('off', !checked);
        if (syncOutputMode) syncOutputMode();
        updateConvertButton();
        schedulePrecheck();
      };
      inputEl.onchange = e => applyToggle(e.target.checked);
      item.addEventListener('click', e => {
        if (isBusy() || toggle.contains(e.target)) return;
        applyToggle(!inputEl.checked);
      });
      item.appendChild(tipCv);
      item.appendChild(info);
      item.appendChild(toggle);
      const uiKey = (rec.pkgId || ('f' + fi)) + ':' + bi;
      state.__brushUI.set(uiKey, { item: item, input: inputEl, brush: b });
      return item;
    }

    const makeItem = (deps && deps.makeBrushItem) || makeBrushItem;

    function appendBrushItems(grid, rec, fi, start, count, indices) {
      const end = Math.min(indices ? indices.length : rec.brushes.length, start + count);
      for (let i = start; i < end; i++) {
        const bi = indices ? indices[i] : i;
        grid.appendChild(makeItem(rec, rec.brushes[bi], bi, fi));
      }
    }

    // 只跟踪尚未生成预览的占位卡。筛选、删除等全量刷新也会重新登记它们。
    const pendingCards = new WeakMap();
    // 临时预览不进入 rec.brushes，避免未关联的双笔、副采样参与勾选、统计或导出。
    const liveViews = new WeakMap();

    function addLivePreview(rec, brush, index, count) {
      const card = pendingCards.get(rec);
      if (!card || !card.isConnected) return;
      let view = liveViews.get(rec);
      if (!view) {
        const panel = document.createElement('div');
        panel.className = 'live-preview';
        const label = document.createElement('div');
        label.className = 'live-status';
        const grid = document.createElement('div');
        grid.className = 'grid';
        panel.appendChild(label);
        panel.appendChild(grid);
        card.appendChild(panel);
        view = { panel, label, grid, queue: [], frame: 0 };
        liveViews.set(rec, view);
      }
      view.label.textContent = '实时笔尖预览 · ' + (count > 60 && index >= 60
        ? '预览前 60 项，继续解析中' : index + (count ? ' / ' + count : '')) +
        ' · 纹理和双笔将在解析完成后更新';
      view.queue.push({ brush, index });
      if (!view.frame) {
        const draw = function () {
          view.frame = 0;
          if (!view.panel.isConnected) return;
          const start = nowMs();
          do {
            const entry = view.queue.shift();
            const item = document.createElement('div');
            item.className = 'brush-item';
            const cv = document.createElement('canvas');
            cv.className = 'tip';
            const name = document.createElement('div');
            name.className = 'bname';
            name.textContent = (entry.brush.name || '笔尖 ' + entry.index) + (entry.brush.tip ? '' : '（参数示意）');
            try { strokePreview(entry.brush, cv); } catch (e) { cv.hidden = true; }
            item.appendChild(cv);
            item.appendChild(name);
            view.grid.appendChild(item);
          } while (view.queue.length && nowMs() - start < 6);
          if (view.queue.length) view.frame = raf(draw);
        };
        // 第一支在解析器下次让出主线程前画好，之后按帧预算批量绘制。
        if (!view.grid.childElementCount) draw();
        else view.frame = raf(draw);
      }
    }

    function clearLivePreview(rec) {
      const view = liveViews.get(rec);
      if (!view) return;
      if (view.frame) caf(view.frame);
      view.panel.remove();
      liveViews.delete(rec);
    }

    function refreshFileSummary() {
      if (syncOutputMode) syncOutputMode();
      emptyEl.style.display = state.files.length ? 'none' : 'block';
      updateConvertButton(true);
      schedulePrecheck();
    }

    function renderImportRecord(rec) {
      const fi = state.files.lastIndexOf(rec);
      if (fi < 0) return;
      const pending = pendingCards.get(rec);
      if (pending) {
        pendingCards.delete(rec);
        filesEl.replaceChild(makeFileCard(rec, fi), pending);
      } else {
        filesEl.appendChild(makeFileCard(rec, fi));
      }
      refreshFileSummary();
    }

    function render(changedRecord) {
      if (changedRecord) return renderImportRecord(changedRecord);
      if (previewObserver) { previewObserver.disconnect(); previewObserver = null; }
      filesEl.innerHTML = '';
      previewQueue.length = 0;
      // 已预约的帧会接管新队列，避免快速刷新时有多个绘制循环并行。
      state.__brushUI = new Map();
      state.files.forEach((rec, fi) => filesEl.appendChild(makeFileCard(rec, fi)));
      refreshFileSummary();
    }

    function makeFileCard(rec, fi) {
      const filtering = (state.filterKind && state.filterKind !== 'all') || String(state.searchQuery || '').trim().length > 0;
      const card = document.createElement('div');
      card.className = 'file-card card';
      const head = document.createElement('div');
      head.className = 'file-head';
      const matchedIndices = [];
      if (rec.brushes && rec.brushes.length && filtering) {
        for (let bi = 0; bi < rec.brushes.length; bi++) {
          if (matchesFilter(rec.brushes[bi])) matchedIndices.push(bi);
        }
      }
      const countText = rec.brushes
        ? (filtering ? '匹配 ' + matchedIndices.length + ' / ' + rec.brushes.length + ' 支' : rec.brushes.length + ' 支笔刷')
        : (rec.error ? '出错' : '');
      head.innerHTML = `
        <div class="fname" title="${esc(rec.name)}">${esc(rec.name)}</div>
        <div class="badge ${rec.error ? 'err' : (rec.kind || 'parsing')}">${rec.error ? '无法识别' : (rec.kind ? (rec.kindLabel || rec.kind) : (rec.parsing ? '解析中…' : '待解析'))}</div>
        <div class="fmeta">${rec.sizeBytes ? fmtSize(rec.sizeBytes) : (rec.bytes ? fmtSize(rec.bytes.length) : '')}</div>
        <div class="fmeta" title="${rec.parseMs ? '解析耗时 ' + Number(rec.parseMs) + ' ms' : ''}">${countText}</div>
        ${rec.brushes && rec.brushes.length ? '<button class="btn tiny ghost selall" title="全选本文件笔刷">全选</button><button class="btn tiny ghost selnone" title="取消本文件笔刷">取消选择</button>' : ''}
        <button class="btn tiny ghost remove" title="移除">✕</button>`;
      head.querySelector('.remove').onclick = () => {
        // #262 导入中删卡：同时停掉正在跑的导入，否则下一张卡会把它顶回来
        const stopImport = isImporting();
        if (stopImport) {
          state.importToken++;
          if (state.cancelImportWorker) state.cancelImportWorker();
          toast('已停止本次导入');
        }
        state.files.splice(fi, 1);
        // 移除已完成的文件也会停止当前批次，未完成的占位卡不会再收到解析结果。
        if (stopImport) state.files = state.files.filter(file => !file.parsing);
        render();
      };
      if (head.querySelector('.selall')) head.querySelector('.selall').onclick = () => {
        if (filtering) matchedIndices.forEach(bi => { rec.brushes[bi].enabled = true; });
        else rec.brushes.forEach(b => { b.enabled = true; });
        syncSelectionUI();
      };
      if (head.querySelector('.selnone')) head.querySelector('.selnone').onclick = () => {
        if (filtering) matchedIndices.forEach(bi => { rec.brushes[bi].enabled = false; });
        else rec.brushes.forEach(b => { b.enabled = false; });
        syncSelectionUI();
      };
      card.appendChild(head);
      const live = liveViews.get(rec);
      if (rec.parsing && live) card.appendChild(live.panel);

      if (rec.error) {
        const err = document.createElement('div');
        err.className = 'err';
        err.textContent = '无法转换：' + rec.error;
        card.appendChild(err);
      }
      if (rec.warnings && rec.warnings.length) {
        const wr = document.createElement('div');
        wr.className = 'warn';
        wr.innerHTML = '<b>提示：</b>' + rec.warnings.slice(0, 6).map(esc).join('；') +
          (rec.warnings.length > 6 ? ' …' : '');
        // #282：把「加载图库」直接放到提示里——用户看到「缺少内置笔尖原图」时就在这一行。
        // v2.5.66：桌面/安卓用随 App 自带的图库（一次点击就好）。
        // #302：网页版没有内置图库，缺图时直接给「一键下载图库包并自动导入」指引按钮，
        //       下载失败再提示去高级选项手动选；不再让用户自己摸索找入口。
        const missingShape = !state.shapeLib && rec.brushes && rec.brushes.some(function (b) { return b && !b.tip && b.bundledShapePath; });
        if (missingShape) {
          const isApp = !!(window.BrushDesktop || window.BrushNative);
          const libBtn = document.createElement('button');
          libBtn.type = 'button';
          libBtn.className = 'btn ghost';
          libBtn.style.marginTop = '8px';
          if (isApp) {
            const native = !!window.BrushNative;
            const desktop = !!window.BrushDesktop;
            libBtn.textContent = native ? '下载内置图库（63MB，联网）' : (desktop ? '加载内置图库（程序目录或联网下载）' : '用内置图库补回真笔尖');
            libBtn.onclick = async function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              libBtn.disabled = true;
              libBtn.textContent = '正在加载内置图库…';
              const r = await loadBundledShapeLib({
                progressButton: libBtn,
                onStart: function () {
                  toast(native ? '正在下载内置笔尖图库（约 63MB，仅首次，需联网）…'
                    : (desktop ? '先找程序目录的图库包，没有就联网下载（约 63MB）…' : '正在加载内置笔尖图库（约 63MB，仅首次）…'), 12000);
                }
              });
              libBtn.disabled = false;
              if (r && r.ok) {
                libBtn.textContent = '内置图库已加载（' + r.count + ' 张）';
                return;
              }
              libBtn.textContent = '加载内置笔尖图库（补回真图）';
              toast('内置图库不可用，请手动选择文件夹：' + ((r && r.error) || ''), 9000);
              const dirInput = $('#shapeLibDirInput');
              if (dirInput) dirInput.click();
              else { const zi = $('#shapeLibInput'); if (zi) zi.click(); }
            };
          } else {
            libBtn.textContent = '没有图库包？一键下载并自动导入（63MB）';
            libBtn.onclick = async function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              const packs = getShapeLibPacks ? getShapeLibPacks() : null;
              await downloadShapeLibPack(libBtn, packs && packs.lite);
            };
          }
          wr.appendChild(document.createElement('br'));
          wr.appendChild(libBtn);
          if (!window.BrushDesktop) {
            // 原图高清档：216MB 分 3 卷自动合并（网页与安卓 App 都可用，安卓壳走站点绝对地址）
            const fullBtn = document.createElement('button');
            fullBtn.type = 'button';
            fullBtn.className = 'btn ghost';
            fullBtn.style.marginTop = '8px';
            fullBtn.style.marginLeft = '8px';
            fullBtn.title = '原图高清 577MB，GitHub 限速分 8 卷，浏览器自动下载合并；建议电脑端使用';
            fullBtn.textContent = '或下载原图高清包（577MB）';
            fullBtn.onclick = async function (ev) {
              ev.preventDefault();
              ev.stopPropagation();
              const packs = getShapeLibPacks ? getShapeLibPacks() : null;
              await downloadShapeLibPack(fullBtn, packs && packs.full);
            };
            wr.appendChild(fullBtn);
          }
        } else if (state.shapeLib && state.shapeLib.size && rec.brushes &&
                   rec.brushes.some(function (b) { return b && !b.tip && b.bundledShapePath; })) {
          /* 【第287轮】图库**已经加载**，但里面没有这几张：
               Procreate 内置笔刷（Pelion / Huntsman / Shearwater 之类）的 Shape.png 只在
               Procreate App 里，导出的 brushset 只留引用（Procreate_Library/xxx_Shape.png）。
               内置图库来自 5.3.8，没有 5.4 的 Procreate_Library/*_Shape.png —— 所以「再下载一次图库」永远补不上。
               【第302轮（作者：Claude）R302-02】上面这句已过时：第301轮精简图库并入了 5.4.15 的 Procreate_Library；
               原图图库包仍只有 5.3.8 资源。所以提示里补一句「挂原图包的改用精简图库」。
               这里给的是真能补上的动作：把缺的 Shape.png 放进图库文件夹，重新挂一次。 */
          const missNames = rec.brushes.filter(function (b) { return b && !b.tip && b.bundledShapePath; })
            .map(function (b) { return String(b.bundledShapePath).split(/[\\/]/).pop(); });
          const uniqMiss = missNames.filter(function (v, i) { return missNames.indexOf(v) === i; });
          const note = document.createElement('div');
          note.className = 'hint';
          note.style.marginTop = '6px';
          note.textContent = '图库已加载（' + state.shapeLib.size + ' 张），但这 ' + uniqMiss.length +
            ' 张不在里面：' + uniqMiss.slice(0, 4).join('、') + (uniqMiss.length > 4 ? ' 等' : '') +
            ' —— 它们是 Procreate 内置笔刷自带的形状，笔刷包里只存了引用。' +
            'Procreate 导出笔刷时只写引用、不打包这些像素（再导一次也一样），原图只在 Procreate 安装包的 ' +
            'Procreate_Library/ 这组里：把它们放进图库文件夹并重新挂载图库就能补回真笔尖，拿不到就只能用合成圆头近似。' +
            '（精简内置图库已收录 Procreate 5.4.15 的这组图；如果你挂的是「原图图库包」，它目前只有 5.3.8 的资源，改用精简图库即可。）';
          wr.appendChild(document.createElement('br'));
          wr.appendChild(note);
          const fixBtn = document.createElement('button');
          fixBtn.type = 'button';
          fixBtn.className = 'btn ghost';
          fixBtn.style.marginTop = '8px';
          fixBtn.textContent = '选择图库文件夹（放入缺的 Shape.png）';
          fixBtn.onclick = function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            const dirInput = $('#shapeLibDirInput');
            if (dirInput) dirInput.click();
            else { const zi = $('#shapeLibInput'); if (zi) zi.click(); }
          };
          wr.appendChild(fixBtn);
        }
        card.appendChild(wr);
      }
      if (rec.brushes && rec.brushes.length) {
        const visibleCount = filtering ? matchedIndices.length : rec.brushes.length;
        if (!visibleCount) {
          const emptyMatch = document.createElement('div');
          emptyMatch.className = 'filter-empty';
          emptyMatch.textContent = '本文件内没有符合当前筛选/搜索条件的笔刷';
          card.appendChild(emptyMatch);
        } else {
          const grid = document.createElement('div');
          grid.className = 'grid';
          const LIMIT = 60;
          // #273：展开状态记在记录上，任何 render（改目标格式、勾选等）都不会把它折叠回 60 支
          const filterKey = JSON.stringify([state.filterKind || 'all', state.searchQuery || '']);
          if (filtering && rec._filteredKey !== filterKey) {
            rec._filteredKey = filterKey;
            rec._filteredShown = LIMIT;
          }
          let shown = Math.min(visibleCount, Math.max(LIMIT, (filtering ? rec._filteredShown : rec._shown) || LIMIT));
          appendBrushItems(grid, rec, fi, 0, shown, filtering ? matchedIndices : null);
          card.appendChild(grid);
          if (visibleCount > shown) {
            const bar = document.createElement('div');
            bar.className = 'show-more-bar';
            const more = document.createElement('button');
            more.className = 'btn ghost show-more';
            const expandAll = document.createElement('button');
            expandAll.className = 'btn tiny ghost';
            expandAll.textContent = '全部展开';
            const upd = function () {
              more.textContent = '显示更多（已显示 ' + shown + ' / ' + visibleCount + ' 支）';
              if (shown >= visibleCount) {
                more.style.display = 'none';
                expandAll.style.display = 'none';
                bar.style.display = 'none';
              } else if (visibleCount - shown <= 80) {
                expandAll.style.display = 'none';
              }
            };
            upd();
            more.onclick = function () {
              const next = Math.min(visibleCount, shown + 80);
              appendBrushItems(grid, rec, fi, shown, next - shown, filtering ? matchedIndices : null);
              shown = next;
              if (filtering) rec._filteredShown = next;
              else rec._shown = next;
              upd();
            };
            expandAll.onclick = function () {
              const next = visibleCount;
              appendBrushItems(grid, rec, fi, shown, next - shown, filtering ? matchedIndices : null);
              shown = next;
              if (filtering) rec._filteredShown = next;
              else rec._shown = next;
              upd();
            };
            bar.appendChild(more);
            bar.appendChild(expandAll);
            card.appendChild(bar);
          }
        }
      }
      if (rec.parsing) pendingCards.set(rec, card);
      return card;
    }

    /* ---------------- 全选 / 取消全选 ---------------- */
    function refreshSelAllLabel(count, selected) {
      const btnSelAll = document && document.getElementById ? document.getElementById('btnSelectAll') : null;
      if (btnSelAll) btnSelAll.textContent = count && count === selected ? '取消全选' : '全选笔刷';
    }

    /* ---------------- 笔刷预览搜索 / 特征筛选 / 反选 / 分组 ---------------- */
    function initPreviewToolbar() {
      const btnSelAll = document && document.getElementById ? document.getElementById('btnSelectAll') : null;
      if (btnSelAll) {
        btnSelAll.onclick = () => {
          const all = state.files.flatMap(r => r.brushes || []);
          if (!all.length) { toast('还没有可选的笔刷'); return; }
          const anyOff = all.some(b => b.enabled === false);
          all.forEach(b => { b.enabled = anyOff ? true : false; });
          syncSelectionUI();
          toast(anyOff ? ('已全选 ' + all.length + ' 支笔刷') : '已取消全选');
        };
      }
      const searchEl = $ && $('#brushSearch');
      const invBtn = $ && $('#btnInvertSel');
      const pills = document && document.querySelectorAll
        ? Array.prototype.slice.call(document.querySelectorAll('.pt-pill[data-filter]')) : [];
      let searchTimer = null;
      if (searchEl) {
        searchEl.addEventListener('input', function () {
          const val = searchEl.value || '';
          clearTimeout(searchTimer);
          searchTimer = setTimeout(function () {
            if (state.searchQuery === val) return;
            state.searchQuery = val;
            render();
          }, 120);
        });
      }
      pills.forEach(function (pill) {
        pill.addEventListener('click', function () {
          if (isBusy()) return;
          const fk = pill.getAttribute('data-filter') || 'all';
          if (state.filterKind === fk) return;
          state.filterKind = fk;
          pills.forEach(function (p) { p.classList.toggle('active', p === pill); });
          render();
        });
      });
      if (invBtn) {
        invBtn.addEventListener('click', function () {
          if (isBusy()) return;
          const filtering = (state.filterKind && state.filterKind !== 'all') || String(state.searchQuery || '').trim().length > 0;
          const list = [];
          state.files.forEach(function (rec) {
            (rec.brushes || []).forEach(function (b) {
              if (!filtering || matchesFilter(b)) list.push(b);
            });
          });
          if (!list.length) { toast('当前没有可反选的笔刷'); return; }
          list.forEach(function (b) { b.enabled = b.enabled === false; });
          syncSelectionUI();
          const onCount = list.filter(function (b) { return b.enabled !== false; }).length;
          toast('已反选（当前选中 ' + onCount + ' / ' + list.length + ' 支）');
        });
      }
      const groupNewBtn = $ && $('#btnGroupNew');
      if (groupNewBtn) {
        groupNewBtn.addEventListener('click', function () {
          if (isBusy()) return;
          const selected = [];
          state.files.forEach(function (rec) {
            (rec.brushes || []).forEach(function (b) {
              if (b && b.enabled !== false) selected.push({ rec: rec, brush: b });
            });
          });
          if (!selected.length) { toast('请先勾选至少一支笔刷'); return; }
          const old = document.querySelector('.modal-backdrop');
          if (old) old.remove();
          const back = document.createElement('div');
          back.className = 'modal-backdrop';
          const card = document.createElement('div');
          card.className = 'modal-card';
          card.innerHTML =
            '<h2>新建笔刷分组</h2>' +
            '<div class="modal-body">当前已勾选 <b>' + selected.length + '</b> 支笔刷，将把它们归入新的分组：' +
              '<div class="group-modal-field"><label for="gmNewName">新分组名称</label>' +
              '<input id="gmNewName" type="text" maxlength="60" placeholder="输入分组名称"></div>' +
              '<label class="group-modal-check"><input id="gmMoveOut" type="checkbox" checked> 从原分组移出（避免重复导出）</label>' +
            '</div>' +
            '<div class="modal-actions">' +
              '<button type="button" class="btn ghost" data-close>取消</button>' +
              '<button type="button" id="gmConfirmNew">确定新建</button>' +
            '</div>';
          back.appendChild(card);
          document.body.appendChild(back);
          const inp = card.querySelector('#gmNewName');
          const usedNames = new Set(state.files.map(function (r) { return String(r.baseName || r.name || ''); }));
          let defName = '自定义分组', idx = 1;
          while (usedNames.has(defName)) { idx++; defName = '自定义分组 ' + idx; }
          inp.value = defName;
          inp.focus();
          inp.select();
          const close = function () { back.remove(); };
          const submit = function () {
            const title = String(inp.value || '').trim();
            if (!title) { toast('请输入分组名称'); inp.focus(); return; }
            const moveOut = !!(card.querySelector('#gmMoveOut') && card.querySelector('#gmMoveOut').checked);
            const picked = selected.map(function (x) { return x.brush; });
            const pickedSet = new Set(picked);
            if (moveOut) {
              state.files.forEach(function (rec) {
                if (!Array.isArray(rec.brushes)) return;
                rec.brushes = rec.brushes.filter(function (b) { return !pickedSet.has(b); });
              });
              state.files = state.files.filter(function (rec) {
                return rec.error || rec.parsing || (Array.isArray(rec.brushes) && rec.brushes.length > 0);
              });
            }
            const rec = makeRecord(title, null, '');
            rec.baseName = title;
            rec.kind = picked[0] && picked[0].source ? picked[0].source : 'custom';
            rec.kindLabel = '自定义分组';
            rec.brushes = picked.slice();
            rec.warnings = [];
            close();
            render();
            updateConvertButton();
            toast('已将 ' + picked.length + ' 支笔刷归入新分组「' + title + '」', 4000);
          };
          card.querySelector('#gmConfirmNew').addEventListener('click', submit);
          inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
          back.addEventListener('click', function (e) {
            if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) close();
          });
        });
      }
      const groupRenameBtn = $ && $('#btnGroupRename');
      if (groupRenameBtn) {
        groupRenameBtn.addEventListener('click', function () {
          if (isBusy()) return;
          const valid = state.files.filter(function (r) { return r && Array.isArray(r.brushes) && r.brushes.length; });
          if (!valid.length) { toast('当前没有可改名的笔刷分组'); return; }
          const old = document.querySelector('.modal-backdrop');
          if (old) old.remove();
          const back = document.createElement('div');
          back.className = 'modal-backdrop';
          const card = document.createElement('div');
          card.className = 'modal-card';
          card.innerHTML =
            '<h2>分组改名</h2>' +
            '<div class="modal-body">修改分组名称后，导出打包和文件命名将同步使用新名称：' +
              '<div class="group-modal-list" id="gmRenameList"></div>' +
            '</div>' +
            '<div class="modal-actions">' +
              '<button type="button" class="btn ghost" data-close>取消</button>' +
              '<button type="button" id="gmConfirmRename">保存改名</button>' +
            '</div>';
          const listEl = card.querySelector('#gmRenameList');
          const inputs = valid.map(function (rec) {
            const row = document.createElement('div');
            row.className = 'group-modal-row';
            const inp = document.createElement('input');
            inp.type = 'text';
            inp.maxLength = 60;
            inp.value = rec.baseName || String(rec.name || '').replace(/\.[^.]+$/, '');
            const cnt = document.createElement('span');
            cnt.className = 'gm-count';
            cnt.textContent = rec.brushes.length + ' 支';
            row.appendChild(inp);
            row.appendChild(cnt);
            listEl.appendChild(row);
            return { rec: rec, inp: inp };
          });
          back.appendChild(card);
          document.body.appendChild(back);
          if (inputs[0]) { inputs[0].inp.focus(); inputs[0].inp.select(); }
          const close = function () { back.remove(); };
          const submit = function () {
            let changed = 0;
            inputs.forEach(function (pair) {
              const next = String(pair.inp.value || '').trim();
              const cur = pair.rec.baseName || String(pair.rec.name || '').replace(/\.[^.]+$/, '');
              if (next && next !== cur) {
                pair.rec.baseName = next;
                pair.rec.name = next;
                changed++;
              }
            });
            close();
            if (changed) {
              render();
              toast('已重命名 ' + changed + ' 个分组', 3000);
            }
          };
          card.querySelector('#gmConfirmRename').addEventListener('click', submit);
          back.addEventListener('click', function (e) {
            if (e.target === back || (e.target && e.target.hasAttribute('data-close'))) close();
          });
        });
      }
    }

    return {
      matchesBrushFilter,
      updatePreviewToolbar,
      observePreview,
      schedulePreview,
      syncSelectionUI,
      makeBrushItem,
      appendBrushItems,
      addLivePreview,
      clearLivePreview,
      refreshFileSummary,
      renderImportRecord,
      render,
      makeFileCard,
      refreshSelAllLabel,
      initPreviewToolbar
    };
  }

  const api = { createPreviewList };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { previewList: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
