/* BrushConv Brush Studio workspace (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';

  /**
   * @param {{
   *   BC: any,
   *   state: any,
   *   $: (sel: string) => any,
   *   toast: (msg: string, ms?: number) => void,
   *   isBusy: () => boolean,
   *   isImporting: () => boolean,
   *   render: (changedRecord?: any) => void,
   *   convertAll: (records?: any, options?: any) => Promise<void>,
   *   updateConvertButton: (refreshCards?: boolean) => void,
   *   tipToCanvas: (brush: any, cv: any, opts?: any) => void,
   *   isExternalFileDrag: (e: any) => boolean,
   *   makeRecord: (name: string, bytes: any, relDir?: string) => any,
   *   setProgress: (p: number | null, text?: string) => void,
   *   sleep: (ms: number) => Promise<void>,
   *   renderWarnings: (hasOutput?: boolean) => void
   * }} deps
   */
  function initBrushStudio(deps) {
    const {
      BC, state, $, toast, isBusy, isImporting, render, convertAll,
      updateConvertButton, tipToCanvas, isExternalFileDrag, makeRecord,
      setProgress, sleep, renderWarnings
    } = deps;

    const convertTab = $('#workspaceConvert'), studioTab = $('#workspaceMake');
    const menu = $('#workspaceMenu'), nav = $('#workspaceNav');
    const shell = nav.parentElement, scrim = $('#workspaceScrim'), content = $('#workspaceContent');
    const header = $('.topbar'), actions = $('.topbar .actions');
    const narrowScreen = window.matchMedia('(max-width: 720px)');
    const input = $('#studioFile'), drop = $('#studioDrop'), status = $('#studioStatus');
    const pick = $('#studioPick'), queue = $('#studioQueue'), remove = $('#studioRemove');
    const settings = $('#studioSettings'), add = $('#studioAdd'), format = $('#studioFormat'), packName = $('#studioPackName');
    const tipLimit = $('#studioTipLimit'), exportButton = $('#studioExport'), cancel = $('#studioCancel');
    const name = $('#studioName'), mask = $('#studioMask');
    const tipCanvas = $('#studioTip'), sample = $('#studioStroke'), trial = $('#studioTrial');
    const trialCtx = trial.getContext('2d'), sampleCtx = sample.getContext('2d');
    const clear = $('#studioClear');
    const parameterGroups = $('#studioParameterGroups');
    // Each entry:
    // - checkbox: [id, label, undefined, undefined, defaultBool?, undefined, undefined, dependency?]
    // - select:   [id, label, 'select', optionsArray, defaultValue, '', undefined, dependency?]
    // - range:    [id, label, min, max, defaultValue, unit, divisor?, dependency?]
    const parameters = {
      sizePx: ['Size', '大小', 4, 500, 48, ' px'],
      spacingPct: ['Spacing', '间距', 1, 200, 15, '%'],
      opacity: ['Opacity', '不透明度', 1, 100, 100, '%', 100],
      angle: ['Angle', '笔尖角度', -180, 180, 0, '°'],
      roundness: ['Roundness', '圆度', 5, 100, 100, '%'],
      hardness: ['Hardness', '硬度', 0, 100, 100, '%', 100],
      flowPct: ['Flow', '流量', 0, 100, 100, '%', 100],
      bruSquareTip: ['SquareTip', '方形笔触（不按内切圆裁切）'],
      bruRotationMode: ['RotationMode', '笔尖朝向', 'select', [
        [0, '固定角度'], [1, '跟随笔迹方向'], [2, '初始方向'], [3, '笔压控制'], [4, '笔杆侧旋']
      ], 0, ''],
      flipXJitter: ['FlipXJitter', '随机水平翻转'],
      flipYJitter: ['FlipYJitter', '随机垂直翻转'],
      pressureSize: ['Pressure', '笔压控制大小'],
      minSizeRatio: ['MinSize', '最小压感大小', 1, 100, 20, '%', 100, 'pressureSize'],
      pressureOpacity: ['PressureOpacity', '笔压控制不透明度'],
      minOpacityRatio: ['MinOpacity', '最小压感不透明度', 0, 100, 0, '%', 100, 'pressureOpacity'],
      minFlowRatio: ['MinFlow', '最小压感流量', 0, 100, 100, '%', 100],
      bruFlowSmooth: ['FlowSmooth', '流量平滑'],
      bruFadeInOut: ['FadeInOut', '起笔收笔淡入淡出'],
      speedPressure: ['SpeedPressure', '速度影响压感'],
      sizeJitterPct: ['SizeJitter', '大小抖动', 0, 100, 0, '%'],
      opacityJitterPct: ['OpacityJitter', '不透明度抖动', 0, 100, 0, '%'],
      flowJitterPct: ['FlowJitter', '流量抖动', 0, 100, 0, '%'],
      spacingJitterPct: ['SpacingJitter', '间距抖动', 0, 100, 0, '%'],
      angleJitterDeg: ['AngleJitter', '旋转散布', 0, 180, 0, '°'],
      roundnessJitterPct: ['RoundnessJitter', '圆度抖动', 0, 100, 0, '%'],
      minRoundnessRatio: ['MinRoundness', '最小圆度', 5, 100, 25, '%', 100],
      scatterPct: ['Scatter', '位置散布', 0, 100, 0, '%'],
      scatterBothAxes: ['ScatterBothAxes', '两轴散布'],
      scatterCount: ['ScatterCount', '笔尖数量', 1, 16, 1, ''],
      countJitterPct: ['CountJitter', '数量抖动', 0, 100, 0, '%'],
      tiltSizeDyn: ['TiltSize', '倾斜控制大小', 0, 100, 0, '%', 100],
      tiltOpacityDyn: ['TiltOpacity', '倾斜控制不透明度', 0, 100, 0, '%', 100],
      tiltAngleDyn: ['TiltAngle', '倾斜控制角度', 0, 100, 0, '%', 100],
      tiltRoundnessDyn: ['TiltRoundness', '倾斜控制圆度', 0, 100, 0, '%', 100],
      speedSizeDyn: ['SpeedSize', '速度控制大小', 0, 100, 0, '%', 100],
      speedOpacityDyn: ['SpeedOpacity', '速度控制不透明度', 0, 100, 0, '%', 100],
      smoothingStrength: ['Smoothing', '平滑强度', 0, 100, 0, '%', 100],
      falloffPct: ['Falloff', '笔迹衰减', 0, 100, 0, '%'],
      antialiasLevel: ['Antialias', '抗锯齿等级', 0, 3, 2, ''],
      taperOn: ['Taper', '启用锥度'],
      taperStartLength: ['TaperStart', '起笔长度', 0, 100, 20, '%', 100, 'taperOn'],
      taperEndLength: ['TaperEnd', '收笔长度', 0, 100, 30, '%', 100, 'taperOn'],
      taperSize: ['TaperSize', '锥度大小强度', 0, 100, 50, '%', 100, 'taperOn'],
      taperOpacity: ['TaperOpacity', '锥度不透明度强度', 0, 100, 50, '%', 100, 'taperOn'],
      wetEdgesOn: ['WetEdges', '启用湿边'],
      wetEdgesAmount: ['WetEdgesAmount', '湿边强度', 0, 100, 40, '%', 100, 'wetEdgesOn'],
      wetEdgesDepth: ['WetEdgesDepth', '湿边深度', 0, 100, 50, '%', 100, 'wetEdgesOn'],
      smudgeOn: ['Smudge', '启用混色 / 涂抹'],
      smudgeAmount: ['SmudgeAmount', '混色强度', 0, 100, 30, '%', 100, 'smudgeOn'],
      bruMixLen: ['MixLen', '混色载墨长度', 0, 100, 60, '%', 100, 'smudgeOn'],
      bruMixWater: ['MixWater', '混色稀释度', 0, 100, 0, '%', 100, 'smudgeOn'],
      burntEdgesAmount: ['BurntEdges', '烧边强度', 0, 100, 0, '%', 100],
      hollowPct: ['Hollow', '中空程度', 0, 100, 0, '%'],
      borderOn: ['Border', '启用混边'],
      borderBrightness: ['BorderBrightness', '混边亮度', 0, 100, 50, '%', undefined, 'borderOn'],
      borderStrength: ['BorderStrength', '混边强度', 0, 100, 50, '%', undefined, 'borderOn'],
      colorDynamicsOn: ['ColorDynamics', '启用颜色动态'],
      colorPerTip: ['ColorPerTip', '每笔尖独立变色', undefined, undefined, false, undefined, undefined, 'colorDynamicsOn'],
      colorJitterHue: ['ColorHue', '色相抖动', 0, 100, 0, '%', 100, 'colorDynamicsOn'],
      colorJitterSat: ['ColorSat', '饱和度抖动', 0, 100, 0, '%', 100, 'colorDynamicsOn'],
      colorJitterVal: ['ColorVal', '明度抖动', 0, 100, 0, '%', 100, 'colorDynamicsOn'],
      colorJitterFgBg: ['ColorFgBg', '前景/辅助色抖动', 0, 100, 0, '%', 100, 'colorDynamicsOn'],
      eraser: ['Eraser', '设为橡皮擦笔刷']
    };
    const photoshopGroups = [
      ['画笔笔尖形状', 'sizePx spacingPct angle roundness hardness flipXJitter flipYJitter'],
      ['形状动态', 'pressureSize minSizeRatio sizeJitterPct angleJitterDeg roundnessJitterPct minRoundnessRatio bruRotationMode'],
      ['散布', 'scatterPct scatterBothAxes scatterCount countJitterPct'],
      ['传递与流量', 'opacity flowPct pressureOpacity minOpacityRatio opacityJitterPct flowJitterPct minFlowRatio'],
      ['倾斜与速度', 'tiltSizeDyn tiltOpacityDyn tiltAngleDyn tiltRoundnessDyn speedSizeDyn speedOpacityDyn'],
      ['颜色动态', 'colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg'],
      ['湿边、混色与平滑', 'wetEdgesOn wetEdgesAmount smudgeOn smudgeAmount smoothingStrength falloffPct eraser']
    ];
    const formats = {
      bru: { ext: 'bru', groups: [
        ['笔尖与笔迹', 'sizePx spacingPct angle roundness hardness opacity flowPct bruRotationMode bruSquareTip flipXJitter flipYJitter'],
        ['压力与流畅', 'pressureSize minSizeRatio pressureOpacity minOpacityRatio minFlowRatio bruFlowSmooth bruFadeInOut speedPressure'],
        ['随机与散布', 'sizeJitterPct spacingJitterPct opacityJitterPct flowJitterPct angleJitterDeg roundnessJitterPct scatterPct scatterBothAxes scatterCount countJitterPct'],
        ['倾斜与速度', 'tiltSizeDyn tiltOpacityDyn tiltAngleDyn tiltRoundnessDyn speedSizeDyn speedOpacityDyn'],
        ['锥度与平滑', 'taperOn taperStartLength taperEndLength taperSize taperOpacity smoothingStrength falloffPct antialiasLevel'],
        ['湿边、混色与边缘', 'wetEdgesOn wetEdgesAmount wetEdgesDepth smudgeOn smudgeAmount bruMixLen bruMixWater burntEdgesAmount hollowPct borderOn borderBrightness borderStrength'],
        ['颜色动态与工具', 'colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg eraser']
      ] },
      abr: { ext: 'abr', groups: photoshopGroups },
      tpl: { ext: 'tpl', groups: photoshopGroups },
      brushset: { ext: 'brushset', groups: [
        ['描边路径', 'spacingPct spacingJitterPct scatterPct scatterBothAxes falloffPct'],
        ['形状', 'angle roundness hardness angleJitterDeg roundnessJitterPct minRoundnessRatio scatterCount countJitterPct flipXJitter flipYJitter bruRotationMode'],
        ['属性与渲染', 'sizePx opacity flowPct burntEdgesAmount wetEdgesOn wetEdgesAmount smudgeOn smudgeAmount eraser'],
        ['Apple Pencil 与倾斜', 'pressureSize minSizeRatio pressureOpacity minOpacityRatio minFlowRatio tiltSizeDyn tiltOpacityDyn tiltAngleDyn tiltRoundnessDyn'],
        ['动态与速度', 'sizeJitterPct opacityJitterPct flowJitterPct speedSizeDyn speedOpacityDyn'],
        ['稳定性与锥度', 'smoothingStrength taperOn taperStartLength taperEndLength taperSize taperOpacity'],
        ['颜色动态', 'colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg']
      ] },
      gopaint_set: { ext: 'gobrushes', groups: [
        ['笔尖与路径', 'sizePx spacingPct angle roundness hardness opacity flowPct flipXJitter flipYJitter'],
        ['压感与动态', 'pressureSize minSizeRatio pressureOpacity minOpacityRatio minFlowRatio sizeJitterPct opacityJitterPct flowJitterPct'],
        ['散布与抖动', 'scatterPct scatterBothAxes scatterCount countJitterPct angleJitterDeg spacingJitterPct roundnessJitterPct'],
        ['倾斜与速度', 'tiltSizeDyn tiltOpacityDyn tiltAngleDyn tiltRoundnessDyn speedSizeDyn speedOpacityDyn'],
        ['湿边、混色与平滑', 'wetEdgesOn wetEdgesAmount smudgeOn smudgeAmount smoothingStrength taperOn taperStartLength taperEndLength taperSize taperOpacity'],
        ['颜色动态', 'colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg']
      ] },
      kbundle: { ext: 'bundle', groups: [
        ['画笔笔尖', 'sizePx spacingPct angle roundness hardness flipXJitter flipYJitter'],
        ['不透明度与流量', 'opacity flowPct pressureOpacity minOpacityRatio opacityJitterPct flowJitterPct minFlowRatio'],
        ['大小与压感', 'pressureSize minSizeRatio sizeJitterPct angleJitterDeg roundnessJitterPct tiltSizeDyn tiltOpacityDyn'],
        ['散布与抖动', 'scatterPct scatterBothAxes scatterCount countJitterPct spacingJitterPct'],
        ['混色、平滑与工具', 'smudgeOn smudgeAmount wetEdgesOn wetEdgesAmount smoothingStrength taperOn taperSize taperOpacity eraser'],
        ['颜色动态', 'colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg']
      ] },
      painter: { ext: 'brushcategory', label: 'Corel Painter .brushcategory', groups: [
        ['常规与大小', 'sizePx opacity flowPct spacingPct hardness'],
        ['笔尖形状', 'angle roundness angleJitterDeg roundnessJitterPct flipXJitter flipYJitter'],
        ['压感与动态', 'pressureSize minSizeRatio pressureOpacity minOpacityRatio sizeJitterPct opacityJitterPct flowJitterPct'],
        ['散布与平滑', 'scatterPct scatterBothAxes scatterCount countJitterPct spacingJitterPct smoothingStrength'],
        ['混色与颜色动态', 'smudgeOn smudgeAmount wetEdgesOn wetEdgesAmount colorDynamicsOn colorPerTip colorJitterHue colorJitterSat colorJitterVal colorJitterFgBg']
      ] }
    };
    const MAX_OPEN_GROUPS = 2;
    const drafts = [];
    const openGroups = [];
    let current = -1, material, tip, activeStroke, previewId = 0, exporting = false;
    let trialSeed = (Date.now() ^ 0x9e3779b9) >>> 0;
    let sidebarOpen = false;

    for (const option of $('#optTarget').options) {
      const profile = formats[option.value];
      if (profile) format.add(new Option(profile.label || option.textContent, option.value));
    }
    format.value = 'bru';

    function syncDrawer() {
      const modal = sidebarOpen && narrowScreen.matches;
      content.inert = modal;
      actions.inert = modal;
      document.body.classList.toggle('workspace-drawer-open', modal);
    }
    function setMenu(open) {
      sidebarOpen = open;
      shell.classList.toggle('sidebar-open', open);
      nav.inert = !open;
      menu.setAttribute('aria-expanded', String(open));
      syncDrawer();
    }
    function closeMenu() {
      menu.focus();
      setMenu(false);
    }
    menu.addEventListener('click', () => {
      if (sidebarOpen) { closeMenu(); return; }
      setMenu(true);
      nav.querySelector('[aria-current="page"]').focus({ preventScroll: true });
    });
    scrim.addEventListener('click', closeMenu);
    document.addEventListener('keydown', event => {
      if (event.key !== 'Escape' || !sidebarOpen || event.defaultPrevented) return;
      const compareModal = $('#compareModal');
      if (document.querySelector('.modal-backdrop') || (compareModal && compareModal.style.display === 'flex')) return;
      if (typeof Element !== 'undefined' && event.target instanceof Element && event.target.closest('.modal-backdrop, #compareModal')) return;
      event.preventDefault();
      closeMenu();
    });
    if (narrowScreen.addEventListener) narrowScreen.addEventListener('change', syncDrawer);
    else narrowScreen.addListener(syncDrawer);
    function updateHeaderHeight() {
      shell.style.setProperty('--workspace-header-height', header.getBoundingClientRect().height + 'px');
    }
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateHeaderHeight).observe(header);
    else window.addEventListener('resize', updateHeaderHeight);
    updateHeaderHeight();

    function switchWorkspace(studio) {
      if (narrowScreen.matches && sidebarOpen) closeMenu();
      const conversion = $('#conversionWorkspace');
      if (conversion.hidden === studio) return;
      conversion.hidden = studio;
      actions.hidden = studio;
      $('#studioWorkspace').hidden = !studio;
      document.body.classList.toggle('studio-open', studio);
      (studio ? convertTab : studioTab).removeAttribute('aria-current');
      (studio ? studioTab : convertTab).setAttribute('aria-current', 'page');
      updateHeaderHeight();
      window.scrollTo(0, 0);
    }
    convertTab.addEventListener('click', () => switchWorkspace(false));
    studioTab.addEventListener('click', () => switchWorkspace(true));

    function setStatus(message, error) {
      const show = !!error && !!message;
      status.textContent = show ? message : '';
      status.dataset.error = String(show);
      status.hidden = !show;
    }

    function clearTrial() {
      activeStroke = null;
      trialCtx.clearRect(0, 0, trial.width, trial.height);
      clear.disabled = true;
    }
    clear.addEventListener('click', clearTrial);

    function parameterValue(draft, key) {
      const descriptor = parameters[key];
      const value = draft && draft.params[key];
      if (value !== undefined) return value;
      return descriptor[2] === undefined ? !!descriptor[4] : descriptor[4];
    }

    function makeBrush(draft, brushTip, profile) {
      const brush = {
        name: draft.name.trim() || draft.base, source: 'image', enabled: true, tip: brushTip,
        angle: 0, pressureSize: false, pressureOpacity: false
      };
      for (const [, keys] of profile.groups) for (const key of keys.split(' ')) {
        const [, , , , , , divisor, dependency] = parameters[key];
        if (dependency && !parameterValue(draft, dependency)) continue;
        const value = parameterValue(draft, key);
        brush[key] = divisor ? value / divisor : value;
      }
      brush.pressure = brush.pressureSize || brush.pressureOpacity;
      brush.scatterOn = brush.scatterPct > 0 || brush.scatterCount > 1;
      if (brush.bruRotationMode !== undefined && brush.dynamicsControlAngle === undefined) {
        brush.dynamicsControlAngle = ({ 0: 0, 1: 6, 2: 5, 3: 2, 4: 0 })[brush.bruRotationMode] || 0;
      }
      if (brush.bruRotationMode === 1 && brush.angleFollowStroke === undefined) {
        brush.angleFollowStroke = true;
      }
      return brush;
    }

    function newStroke(ctx, x, y, canvasScale, pressureValue, initialSeed) {
      const brush = makeBrush(drafts[current], tip, formats[format.value]);
      const scale = brush.sizePx * canvasScale / Math.max(tipCanvas.width, tipCanvas.height);
      const w = tipCanvas.width * scale, h = tipCanvas.height * scale * (brush.roundness || 100) / 100;
      const step = Math.max(1, brush.sizePx * brush.spacingPct / 100) * canvasScale;
      let seed = initialSeed === undefined ? 12345 : (initialSeed >>> 0);
      const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 0x100000000;
      const jitter = (amount, rand) => 1 - (amount || 0) / 100 * rand;
      const minOpacity = format.value === 'bru'
        ? Math.min(brush.opacity, brush.minOpacityRatio || 0) : brush.opacity * (brush.minOpacityRatio || 0);
      const minRound = Number.isFinite(brush.minRoundnessRatio) ? Math.max(0.05, Math.min(1, brush.minRoundnessRatio)) : 0.05;
      const useEraser = ctx === trialCtx && !!brush.eraser;
      const dab = (px, py, force, dirDeg) => {
        const pressureScale = brush.pressureSize ? brush.minSizeRatio + (1 - brush.minSizeRatio) * force : 1;
        const opacity = brush.pressureOpacity ? minOpacity + (brush.opacity - minOpacity) * force : brush.opacity;
        const spread = brush.sizePx * canvasScale * (brush.scatterPct || 0) / 100;
        const count = Math.max(1, Math.round((brush.scatterCount || 1) * jitter(brush.countJitterPct, random())));
        for (let i = 0; i < count; i++) {
          const factor = pressureScale * jitter(brush.sizeJitterPct, random());
          if (factor === 0) continue;
          const baseAngle = brush.angle + (brush.bruRotationMode === 1 ? (dirDeg || 0) : 0);
          const angle = baseAngle + (2 * random() - 1) * (brush.angleJitterDeg || 0);
          const roundFactor = Math.max(minRound, jitter(brush.roundnessJitterPct, random()));
          const flipX = brush.flipXJitter && random() < 0.5 ? -1 : 1;
          const flipY = brush.flipYJitter && random() < 0.5 ? -1 : 1;
          const flow = (brush.flowPct === undefined ? 1 : brush.flowPct) * jitter(brush.flowJitterPct, random());
          ctx.save();
          if (useEraser) ctx.globalCompositeOperation = 'destination-out';
          ctx.globalAlpha = Math.max(0, Math.min(1, opacity * flow * jitter(brush.opacityJitterPct, random())));
          ctx.translate(px + (brush.scatterBothAxes === false ? 0 : (random() - 0.5) * spread),
            py + (random() - 0.5) * spread);
          if (angle) ctx.rotate(angle * Math.PI / 180);
          if (flipX < 0 || flipY < 0) ctx.scale(flipX, flipY);
          ctx.drawImage(tipCanvas, -w * factor / 2, -h * factor * roundFactor / 2, w * factor, h * factor * roundFactor);
          ctx.restore();
        }
      };
      let next = step;
      dab(x, y, pressureValue, 0);
      return function (px, py, force) {
        const dx = px - x, dy = py - y;
        const distance = Math.hypot(dx, dy);
        const dirDeg = distance > 0 ? Math.atan2(dy, dx) * 180 / Math.PI : 0;
        while (next <= distance) {
          dab(x + dx * next / distance, y + dy * next / distance, force, dirDeg);
          next += step * Math.max(0.25, jitter(brush.spacingJitterPct, random()));
        }
        next -= distance;
        x = px; y = py;
      };
    }

    function updateSample() {
      sampleCtx.clearRect(0, 0, sample.width, sample.height);
      if (!tip) return;
      const scale = Math.min(1, 60 / parameterValue(drafts[current], 'sizePx'));
      const draw = newStroke(sampleCtx, 34, sample.height / 2, scale, 0.25, 12345);
      for (let x = 35; x <= sample.width - 34; x++) {
        const t = (x - 34) / (sample.width - 68);
        draw(x, sample.height / 2 + 17 * Math.sin(t * Math.PI * 2), 0.25 + 0.75 * Math.sin(t * Math.PI));
      }
    }

    function syncParameters() {
      const draft = drafts[current];
      parameterGroups.querySelectorAll('input, select').forEach(control => {
        const key = control.dataset.parameter;
        const [, , kind, , , unit, , dependency] = parameters[key];
        const value = parameterValue(draft, key);
        if (control.type === 'checkbox') control.checked = !!value;
        else if (kind === 'select') control.value = String(value);
        else {
          control.value = value;
          control.labels[0].querySelector('.studio-param-value').textContent = value + unit;
          control.setAttribute('aria-valuetext', value + unit);
        }
        control.labels[0].hidden = !!dependency && !parameterValue(draft, dependency);
      });
    }

    function updateFormat() {
      const profile = formats[format.value];
      parameterGroups.replaceChildren();
      openGroups.length = 0;
      profile.groups.forEach(([title, keys], index) => {
        const group = document.createElement('details');
        const summary = document.createElement('summary');
        const fields = document.createElement('div');
        group.open = index === 0;
        if (group.open) openGroups.push(group);
        group.addEventListener('toggle', () => {
          const pos = openGroups.indexOf(group);
          if (group.open) {
            if (pos >= 0) openGroups.splice(pos, 1);
            openGroups.push(group);
            while (openGroups.length > MAX_OPEN_GROUPS) {
              const oldest = openGroups.shift();
              if (oldest && oldest !== group && oldest.open) oldest.open = false;
            }
          } else if (pos >= 0) {
            openGroups.splice(pos, 1);
          }
        });
        summary.textContent = title;
        fields.className = 'studio-parameter-fields';
        for (const key of keys.split(' ')) {
          const [id, text, min, max] = parameters[key];
          const field = document.createElement('label');
          const isSelect = min === 'select';
          const control = document.createElement(isSelect ? 'select' : 'input');
          control.id = 'studio' + id;
          control.dataset.parameter = key;
          field.id = control.id + 'Field';
          field.htmlFor = control.id;
          if (min === undefined) {
            field.className = 'studio-param-checkbox';
            control.type = 'checkbox';
            field.append(control, text);
          } else if (isSelect) {
            field.className = 'opt';
            for (const [optVal, optLabel] of max) control.add(new Option(optLabel, String(optVal)));
            field.append(text, control);
          } else {
            const caption = document.createElement('span');
            const readout = document.createElement('span');
            field.className = 'opt';
            control.type = 'range';
            control.min = min; control.max = max;
            readout.id = control.id + 'Value';
            readout.className = 'studio-param-value';
            readout.setAttribute('aria-hidden', 'true');
            caption.append(text + ' ', readout);
            field.append(caption, control);
          }
          fields.appendChild(field);
        }
        group.append(summary, fields);
        parameterGroups.appendChild(group);
      });
      syncParameters();
      updateSample();
    }
    format.addEventListener('change', updateFormat);
    const onStudioParamChange = event => {
      const draft = drafts[current];
      const control = event.target, key = control.dataset.parameter;
      if (!draft || !key) return;
      draft.params[key] = control.type === 'checkbox' ? control.checked : Number(control.value);
      syncParameters();
      updateSample();
    };
    parameterGroups.addEventListener('input', onStudioParamChange);
    parameterGroups.addEventListener('change', onStudioParamChange);
    name.addEventListener('input', () => {
      const draft = drafts[current];
      if (!draft) return;
      draft.name = name.value;
      queue.options[current].textContent = draft.name.trim() || draft.base;
    });

    function makeTip(image, mode) {
      const { width, height, data } = image.pixels;
      const useAlpha = mode === 'alpha' || (mode === 'auto' && image.transparent);
      const gray = new Uint8Array(width * height);
      let hasInk = false;
      for (let i = 0; i < data.length; i += 4) {
        let alpha = data[i + 3];
        if (!useAlpha && alpha) {
          const luminance = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
          alpha = Math.round(alpha * (1 - luminance / 255));
        }
        gray[i / 4] = alpha;
        if (alpha) hasInk = true;
      }
      return hasInk ? { w: width, h: height, data: gray } : null;
    }

    function updateTip() {
      if (!material) return;
      activeStroke = null;
      tip = makeTip(material, mask.value);
      if (tip) {
        tipToCanvas({ tip: tip }, tipCanvas, { maxPreviewPx: 256 });
      } else tipCanvas.width = tipCanvas.height = 1;
      setStatus(tip ? '' : drafts[current].file.name + ' · 没有可用的笔尖像素，请切换提取方式或更换图片', !tip);
      syncControls();
      updateSample();
    }
    mask.addEventListener('change', () => {
      if (drafts[current]) drafts[current].mask = mask.value;
      updateTip();
    });

    async function readMaterial(file, limit) {
      const url = URL.createObjectURL(file);
      let cv = null;
      try {
        const img = new Image();
        await new Promise((resolve, reject) => {
          img.onload = resolve;
          img.onerror = reject;
          img.src = url;
        });
        const side = Math.max(img.naturalWidth, img.naturalHeight);
        if (!side) throw new Error('空图片');
        const scale = Math.min(1, limit / side);
        cv = document.createElement('canvas');
        cv.width = Math.max(1, Math.round(img.naturalWidth * scale));
        cv.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = cv.getContext('2d');
        if (!ctx) throw new Error('无法初始化画布');
        ctx.drawImage(img, 0, 0, cv.width, cv.height);
        const pixels = ctx.getImageData(0, 0, cv.width, cv.height);
        let transparent = false;
        for (let i = 3; i < pixels.data.length; i += 4) {
          if (pixels.data[i] <= 240) { transparent = true; break; }
        }
        return { pixels: pixels, transparent: transparent };
      } finally {
        if (cv) { cv.width = 0; cv.height = 0; }
        URL.revokeObjectURL(url);
      }
    }

    function syncControls() {
      pick.disabled = exporting;
      queue.disabled = exporting || !drafts.length;
      remove.disabled = exporting || current < 0 || !drafts.length;
      format.disabled = tipLimit.disabled = packName.disabled = exporting;
      settings.disabled = exporting || current < 0;
      add.disabled = exporting || !tip;
      exportButton.disabled = exporting || !drafts.length;
      cancel.hidden = !exporting;
    }

    function renderQueue() {
      queue.replaceChildren();
      drafts.forEach((draft, i) => queue.add(new Option(draft.name.trim() || draft.base, i)));
      queue.selectedIndex = current;
      $('#studioCount').textContent = '笔刷列表 · ' + drafts.length + ' 支';
      exportButton.textContent = drafts.length ? '制作并下载（' + drafts.length + ' 支）' : '制作并下载';
      syncControls();
    }

    async function selectDraft(index) {
      const id = ++previewId;
      current = index;
      queue.selectedIndex = index;
      material = tip = null;
      tipCanvas.width = tipCanvas.height = 1;
      clearTrial();
      syncControls();
      const draft = drafts[index];
      syncParameters();
      if (!draft) {
        name.value = '';
        setStatus('', false);
        updateSample();
        return;
      }
      name.value = draft.name;
      mask.value = draft.mask;
      updateSample();
      setStatus('', false);
      try {
        const image = await readMaterial(draft.file, Number(tipLimit.value));
        if (id !== previewId) return;
        material = image;
        updateTip();
      } catch (e) {
        if (id === previewId) setStatus('无法读取「' + draft.file.name + '」，导出时将跳过', true);
      }
    }

    function importMaterials(files) {
      if (exporting) return;
      const first = drafts.length;
      const skipped = [];
      for (const file of files) {
        if (!/\.(png|jpe?g|webp)$/i.test(file.name) && !/^image\/(png|jpeg|webp)$/.test(file.type)) {
          skipped.push(file.name);
          continue;
        }
        const base = (file.name.replace(/\.[^.]+$/, '').trim() || '自制笔刷').slice(0, name.maxLength);
        drafts.push({ file: file, base: base, name: base, mask: 'auto', params: {} });
      }
      if (skipped.length) toast('已跳过不支持的图片：' + skipped.join('、'));
      if (first === drafts.length) return;
      renderQueue();
      selectDraft(first);
    }

    queue.addEventListener('change', () => selectDraft(queue.selectedIndex));
    tipLimit.addEventListener('change', () => { if (current >= 0) selectDraft(current); });
    remove.addEventListener('click', () => {
      if (exporting || current < 0 || current >= drafts.length) return;
      drafts.splice(current, 1);
      current = Math.min(current, drafts.length - 1);
      renderQueue();
      selectDraft(current);
    });
    pick.addEventListener('click', () => input.click());
    input.addEventListener('change', () => {
      importMaterials(input.files);
      input.value = '';
    });
    ['dragover', 'dragleave', 'drop'].forEach(type => drop.addEventListener(type, e => {
      if (type === 'dragleave') {
        if (e.relatedTarget && drop.contains(e.relatedTarget)) return;
        drop.classList.remove('over');
        return;
      }
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      if (exporting) {
        drop.classList.remove('over');
        if (type === 'drop') {
          e.stopPropagation();
          toast('正在导出笔刷，请等待完成后再导入素材');
        }
        return;
      }
      drop.classList.toggle('over', type === 'dragover');
      if (type !== 'drop') return;
      e.stopPropagation();
      importMaterials(e.dataTransfer.files);
    }));

    function trialPoint(e) {
      const rect = trial.getBoundingClientRect();
      const scale = trial.width / rect.width;
      return { x: (e.clientX - rect.left) * scale, y: (e.clientY - rect.top) * trial.height / rect.height, scale: scale };
    }
    trial.addEventListener('pointerdown', e => {
      if (!tip || activeStroke || e.button !== 0) return;
      try {
        if (typeof trial.setPointerCapture === 'function') trial.setPointerCapture(e.pointerId);
      } catch (err) { /* ignore synthetic/detached pointer capture failure */ }
      const { x, y, scale } = trialPoint(e);
      const force = e.pointerType === 'pen' ? e.pressure : 1;
      trialSeed = (trialSeed + 0x9e3779b9) >>> 0;
      activeStroke = { id: e.pointerId, draw: newStroke(trialCtx, x, y, scale, force, trialSeed) };
      clear.disabled = false;
    });
    trial.addEventListener('pointermove', e => {
      if (!activeStroke || activeStroke.id !== e.pointerId) return;
      const { x, y } = trialPoint(e);
      activeStroke.draw(x, y, e.pointerType === 'pen' ? e.pressure : 1);
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach(type => trial.addEventListener(type, e => {
      if (activeStroke && activeStroke.id === e.pointerId) activeStroke = null;
    }));

    add.addEventListener('click', () => {
      if (!tip || exporting) return;
      if (isBusy() || isImporting()) { toast('请等待当前任务完成后再加入笔刷'); return; }
      const draft = drafts[current];
      if (!draft) return;
      const clonedTip = { w: tip.w, h: tip.h, data: tip.data.slice() };
      const brush = makeBrush(draft, clonedTip, formats[format.value]);
      const rec = makeRecord(draft.file.name, null, '');
      rec.kind = 'image';
      rec.kindLabel = '素材制笔';
      rec.baseName = brush.name || draft.base;
      rec.pkgId = (BC && BC.util && typeof BC.util.uid === 'function')
        ? BC.util.uid() : ('studio-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      rec.sizeBytes = (draft.file && Number.isFinite(draft.file.size) && draft.file.size > 0)
        ? draft.file.size : clonedTip.data.length;
      rec.brushes = [brush];
      const search = $('#brushSearch');
      if (search) {
        search.value = '';
        if (typeof search.dispatchEvent === 'function') {
          search.dispatchEvent(typeof Event === 'function' ? new Event('input') : { type: 'input' });
        }
      }
      state.searchQuery = '';
      switchWorkspace(false);
      let rendered = false;
      const allFilter = $('#previewToolbar [data-filter="all"]');
      if (state.filterKind && state.filterKind !== 'all') {
        if (allFilter && typeof allFilter.click === 'function') {
          allFilter.click();
          if (state.filterKind === 'all') rendered = true;
        }
        state.filterKind = 'all';
      }
      (sidebarOpen ? convertTab : menu).focus();
      if (!rendered) render();
      toast('已加入「' + brush.name + '」，可选择目标格式后转换');
    });

    cancel.addEventListener('click', () => {
      state.cancelRequested = true;
      cancel.disabled = true;
      cancel.textContent = '取消中…';
    });
    exportButton.addEventListener('click', async () => {
      if (exporting || !drafts.length) return;
      if (isBusy() || isImporting()) { toast('请等待当前任务完成后再制作'); return; }
      const target = format.value, profile = formats[target];
      const limit = Number(tipLimit.value);
      const base = packName.value.trim() || '自制笔刷';
      const brushes = [], warnings = [];
      ++previewId;
      exporting = state.studioPreparing = true;
      state.cancelRequested = false;
      cancel.disabled = false;
      cancel.textContent = '取消';
      syncControls();
      updateConvertButton();
      try {
        for (const [index, draft] of drafts.entries()) {
          setProgress(index / drafts.length, '正在制作 ' + (index + 1) + '/' + drafts.length + '：' + draft.file.name);
          try {
            const image = index === current && material ? material : await readMaterial(draft.file, limit);
            if (state.cancelRequested) { toast('已取消制作'); return; }
            const brushTip = makeTip(image, draft.mask);
            if (brushTip) {
              const built = makeBrush(draft, brushTip, profile);
              // Studio slider is 0..180° while ABR/TPL treats source:'image' angleJitterDeg as 0..100%.
              if ((target === 'abr' || target === 'tpl') && Number.isFinite(built.angleJitterDeg)) {
                built.angleJitterDeg = Math.max(0, Math.min(100, built.angleJitterDeg / 1.8));
              }
              brushes.push(built);
            }
            else warnings.push(draft.file.name + '：没有可用的笔尖像素，已跳过');
          } catch (e) {
            warnings.push(draft.file.name + '：无法读取图片，已跳过');
          }
          if (state.cancelRequested) { toast('已取消制作'); return; }
          await sleep(0);
          if (state.cancelRequested) { toast('已取消制作'); return; }
        }
        if (!brushes.length) {
          state.lastWarnings = warnings;
          renderWarnings(false);
          toast('没有可导出的笔刷，请检查列表里的图片和提取方式');
          return;
        }
        state.studioPreparing = false;
        await convertAll([{ name: base, baseName: base, kind: 'image', brushes: brushes }], {
          target: target, tipSize: limit, prefix: '', goScatter: 'auto', pressureMode: 'auto',
          textureMode: 'pattern', mode: 'pack', packOut: false, compareReport: false,
          initialWarnings: warnings
        });
      } finally {
        exporting = state.studioPreparing = false;
        syncControls();
        updateConvertButton();
        setProgress(null);
      }
    });
    updateFormat();
    syncControls();
  }

  const api = { initBrushStudio };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { studio: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
