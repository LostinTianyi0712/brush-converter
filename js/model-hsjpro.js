/* BrushConv 目标引擎模型：画世界Pro 3.4.5（Phase 2，browser + node）
 *
 * 规范见 docs/IR_规范.md §0.2 / §3。
 * 这一层集中存放所有「画世界Pro 引擎行为补偿 / 图层路由 / 阈值」，按目标 + 版本隔离，
 * 使 core/ir.js 只装物理量、core/convert.js 只做流水线调度。
 *
 * 三根核心轴实测依据（第366轮，MuMu 画世界Pro 3.4.5）：
 *   1. scatter × cnt（14 支 × 2 次 = 28 条划笔，D=40 & D=100）：
 *      画世界扩宽系数 K_hsj 只随 cnt 变、完全不随 scatter 变（D=40/100 尺度不变）：
 *        cnt=1 → K_span=1.000 (K_95=0.99)
 *        cnt=3 → K_span=2.53  (K_95=2.29)
 *        cnt=6 → K_span=3.94  (K_95=3.51)
 *      结合 Procreate 侧 5 支多数量笔实测带宽，跨引擎折算收敛为单一连续函数 `1 / √cnt`，
 *      淘汰第355轮 `÷(1+0.55(cnt-1))` 与第363轮 `0.42→0.22` 分段冲突。
 *   2. textureScale / f24（6 支单变量条纹图，w=256..2048 × f24=0.5/1.0 × D=100/220）：
 *      精确恒等 `tile_px = tex_w × f24`（0.0px 误差，与笔径 sizePx 完全无关）。
 *   3. f123 ↔ 界面深度（6 档 256² 棋盘格，f123 = 0.00..0.95）：
 *      精确线性 `ink = f123 + (1 - f123) × tex = (1 - uiDepth) + uiDepth × tex`（0.002 误差）。
 *
 * 说明：因 build_bundles.js / hsj_missing_core_test.js / source_syntax_test.js 要求 core/ 扁平布局，
 * 引擎模型文件按 core/model-<target>.js 命名（语义对应 IR 规范里的 core/models/<target>.js）。
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const ir = isNode ? require('./ir.js') : (root.BC && root.BC.ir);
  const png = isNode ? require('./png.js') : (root.BC && root.BC.png);

  const m = {};

  m.ENGINE = {
    id: 'hsjpro',
    version: '3.4.5',
    calibratedDate: '2026-11-25'
  };

  /* ---------- 独立颗粒纹理层标定常量（第293/354/356/361/362/363轮） ---------- */
  m.BRU_MAX_SIZE_PX = 5000;
  m.GRAIN_LAYER_MIN_DEPTH = 0.75;
  m.GRAIN_LAYER_MAX_SPACING = 15;
  m.GRAIN_LAYER_DEPTH_RATIO = 0.69;
  m.GRAIN_LAYER_MAX_SRC_DEPTH = 1.0;
  m.GRAIN_LAYER_MAX_UI_DEPTH = 0.55;
  m.GRAIN_LAYER_HIRES_UI_DEPTH = 0.90;
  m.GRAIN_LAYER_MIN_SCALE = 0.1;
  m.GRAIN_LAYER_TEXTURIZED_MIN_SCALE = 0.05;

  /* ---------- 非饱和烘焙流量守恒标定常量（第387轮轴 C 实测） ----------
     Procreate 纹理烘焙将笔尖 alpha 乘以平均衰减比 bakeAlphaRatio < 1；
     非饱和间距(>=3%)且无独立颗粒层时，实测造成 +17.4~+35.5 L* 芯部变淡，
     用 effFlow / max(0.667, bakeAlphaRatio)（安全上限 1.5x）对冲烘焙衰减。 */
  m.GRAIN_BAKE_FLOW_MIN_SPACING = 3;
  m.GRAIN_BAKE_FLOW_RATIO_FLOOR = 0.667;
  m.GRAIN_BAKE_FLOW_MAX_SRC = 0.85;
  m.GRAIN_BAKE_FLOW_RATIO_TRIGGER = 0.90;

  /* ---------- 主笔画布混合模式 f69（已真机标定全 12 项：第384/389轮 MuMu 3.4.5 三底色带 0.4 RGB 精度实测） ---------- */
  m.PROCREATE_CANVAS_BLEND_TO_BRU = {
    1: 1,   // Multiply 正片叠底 (RMS 0.21)
    2: 2,   // Screen 滤色 (RMS 0.3)
    3: 3,   // Add / Linear Dodge 线性减淡·添加 (RMS 0.00)
    4: 4,   // Darken 变暗 (RMS 0.00)
    9: 5,   // Color Burn 颜色加深 (RMS 0.3)
    10: 6,  // Color Dodge 颜色减淡 (RMS 0.3)
    11: 7,  // Overlay 叠加 (RMS 0.3)
    17: 8,  // Soft Light 柔光 (R384+R389 实测)
    21: 9,  // Divide 划分 (RMS 0.4)
    13: 10, // Color 颜色 (R389 实测)
    14: 11, // Luminosity 明度 (R389 实测)
    16: 12  // Saturation 饱和度 (R389 实测)
  };
  m.PROCREATE_CANVAS_BLEND_NAMES = {
    1: '正片叠底', 2: '滤色', 3: '线性减淡（添加）', 4: '变暗', 5: '排除', 6: '差值',
    7: '变亮', 8: '线性加深', 9: '颜色加深', 10: '颜色减淡', 11: '叠加', 12: '强光',
    13: '颜色', 14: '明度', 15: '色相', 16: '饱和度', 17: '柔光', 18: '深色', 19: '浅色',
    20: '减去', 21: '划分', 22: '线性光', 23: '亮光', 24: '点光', 25: '实色混合',
    26: '更深的颜色', 27: '更浅的颜色'
  };

  function hasConsistentProcreateCanvasBlend(brush) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra || brush._pcLinkedSecondary) return false;
    const pc = brush._params;
    const mode = Number(brush.blendMode);
    if (!pc || !(mode > 0) || Number(pc.blendMode) !== mode) return false;
    if (pc.extendedBlend !== undefined && Number(pc.extendedBlend) !== mode) return false;
    if (pc.extendedBlend2 !== undefined && Number(pc.extendedBlend2) !== mode) return false;
    return true;
  }

  m.mapCanvasBlendMode = function (brush) {
    if (!hasConsistentProcreateCanvasBlend(brush)) return null;
    const mapped = m.PROCREATE_CANVAS_BLEND_TO_BRU[Number(brush.blendMode)];
    return mapped === undefined ? null : mapped;
  };

  m.canvasBlendUnmappedName = function (brush) {
    if (!hasConsistentProcreateCanvasBlend(brush)) return null;
    const mode = Number(brush.blendMode);
    if (m.PROCREATE_CANVAS_BLEND_TO_BRU[mode] !== undefined) return null;
    return m.PROCREATE_CANVAS_BLEND_NAMES[mode] || ('模式 ' + mode);
  };

  /* ---------- 烘焙强度 × flow 补偿能力配对（第400轮） ----------
   * grainBake 是乘性衰减，flow 侧最多只能补 ×1/GRAIN_BAKE_FLOW_RATIO_FLOOR = ×1.5。
   * 若烘焙把笔尖 alpha 压到 floor 以下，flow 无论怎么调都补不满（第400轮实跑：
   * ✨流光纱3 烘焙 0.303 → 补满需 flow 1.966，超 BRU 上限 1.0，实际只到 45.4%）。
   * 反过来：只要最终保留率 ≥ floor，compensateFlowPct 的 efFlow/ratio 就恰好等于守恒解。
   * 所以这里把「烘焙至少保留多少 alpha」定成策略常量，交给烘焙侧执行。
   * 只对会走 isUnsatGrainBake 的族群（Procreate 源、非 BRU 往返标记）生效；
   * ABR / BRU / 其它来源返回 1（不阻尼），保证这些路径的笔尖逐字节不变。 */
  m.bakeAlphaFloor = function (brush) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra) return 1;
    return m.GRAIN_BAKE_FLOW_RATIO_FLOOR;
  };

  /* ---------- 烘焙深度截断（第435轮） ----------
   * 与 bakeAlphaFloor 同一目标的另一条手段：floor 是「等比减弱衰减」，代价是把纹理调制幅度压到
   * s=(1-floor)/(1-rawRatio) 倍；rawRatio 越低，纹理被抹得越干净（✨流光纱2 rawRatio 0.169 ⇒ s 0.401）。
   * 对 rawRatio < BAKE_DEPTH_CAP_RATIO 的笔刷，改成把「纹理深度」本身降到 0.35 重烘（衰减变轻），
   * 并在 compensateOpacity 里把不透明度按源 1.0 处理 —— 真机对照见 _probe/r435-muse-ink-topup。 */
  m.BAKE_DEPTH_CAP_RATIO = 0.35;
  m.BAKE_DEPTH_CAP_VALUE = 0.35;

  m.textureDepthCap = function (brush, rawRatio) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra) return null;
    if (!brush.hasTexture) return null;
    const r = Number(rawRatio);
    if (!(r > 0) || r >= m.BAKE_DEPTH_CAP_RATIO) return null;
    const depth = brush.textureDepth === undefined ? 0.35 : Number(brush.textureDepth);
    if (!(depth > m.BAKE_DEPTH_CAP_VALUE)) return null;
    return m.BAKE_DEPTH_CAP_VALUE;
  };

  m.grainLayerMinScale = function (brush) {
    const isTexturized = !!(brush && brush._params && Number(brush._params.textureApplication) === 1);
    if (isTexturized && !brush.dualOn && (brush.sizePx || 0) >= 16) {
      return m.GRAIN_LAYER_TEXTURIZED_MIN_SCALE;
    }
    return m.GRAIN_LAYER_MIN_SCALE;
  };

  /* ---------- 轴 1：scatter × cnt（第366轮 14 支实测标定） ----------
     画世界 Pro 3.4.5 实测 K_hsj(cnt) ≈ cnt^0.70（独立于 scatter 与 D）；
     Procreate 侧多数量极值扩散约 cnt^0.20；跨引擎比值 K_hsj / K_pc ≈ √cnt。 */
  m.scatterDivisorProcreate = function (cnt) {
    const n = Math.max(1, Math.round(Number(cnt) || 1));
    return n > 1 ? Math.sqrt(n) : 1;
  };

  m.compensateScatterPct = function (brush, opts, subFlatInk) {
    if (subFlatInk) return 0;
    if (!brush || brush.scatterPct === undefined) return undefined;
    /* 【第419轮（作者：Antigravity）】Procreate Overlay（dualBlend=11）烘焙双笔，若副笔本身无散布（scatterPct<1），
       在原软件中副笔将主笔约束在窄带内（如 #25 锡主 35.3% 配副 0%）；烘焙合并为单笔后保留主笔大散布会爆宽 +153%。 */
    if (brush.source === 'procreate' && !brush._bruExtra && brush.dualOn && !brush.bruDualRefUuid &&
        brush._params && Number(brush.procreateDualBlendMode) === 11 &&
        brush.dualSubBrush && brush.dualSubBrush._params &&
        (!brush.dualSubBrush.scatterOn || Number(brush.dualSubBrush.scatterPct || 0) < 1)) {
      return 0;
    }
    let sc = 1;
    if (brush.source !== 'bru') {
      if (opts && opts.scatterScale !== undefined) sc = opts.scatterScale;
      else if (brush.source === 'abr') sc = 0.15;
      else if (brush.source === 'procreate' && !brush._bruExtra) {
        sc = 1 / m.scatterDivisorProcreate(brush.scatterCount);
      }
    }
    return Math.min(1000, brush.scatterPct * sc);
  };

  /* 【第424轮（作者：Antigravity）】第366轮真机实测已证：画世界Pro 3.4.5 的 f59（数量）扩宽系数
     K_hsj(cnt) 独立于 f58（散布），即使 f58 低至 0.25% 仍会按 cnt 将线宽拉爆 +14%~+59%
     （实测 #06 cnt=7 +39%、#13/#14 cnt=3 +15%、#15/#16 cnt=8 +59%）。
     Procreate 源在极小散布（<=6%）下多数量仅用于同点叠墨而不扩宽，且密集间距（0.8%~5%）
     已可保证充分覆盖，此处将 f59 归并至 1 消除画世界虚假扩宽。 */
  m.compensateScatterCount = function (brush) {
    if (!brush || brush.scatterCount === undefined) return brush && brush.scatterCount;
    const cnt = Math.round(Number(brush.scatterCount) || 1);
    if (brush.source === 'procreate' && !brush._bruExtra && !brush._pcLinkedSecondary && !!brush._params &&
        cnt >= 3 && (brush.sizePx || 0) >= 60 &&
        Number(brush.scatterPct || 0) <= 6 &&
        Number(brush.spacingPct || 0) >= 0.8 && Number(brush.spacingPct || 0) <= 5) {
      return 1;
    }
    return brush.scatterCount;
  };

  /* ---------- 轴 2：textureScale / f24（第366轮精确恒等 tile_px = tex_w × f24） ----------
     目标平铺周期 targetTilePx = refPx × brush.textureScale，
     再按画世界精确恒等式换算 f24 = targetTilePx / plainW。 */
  m.computeTextureScale = function (brush, plainW, opts) {
    if (!brush || !(plainW > 0)) return null;
    const isTexturized = !!(brush._params && Number(brush._params.textureApplication) === 1);
    const isHiRes = plainW >= 1024 && !!brush._params && !brush._bruExtra;
    const isDenseMultiplyWash = isHiRes && Number(brush.grainBlendMode) === 1 &&
      (brush.sizePx || 0) >= 60 && (Number(brush.spacingPct) || 99) <= 2;
    const sizeScale = (opts && opts.sizeScale) || 1;
    const refPx = (isHiRes && ((isTexturized && (brush.sizePx || 0) >= 40) || isDenseMultiplyWash))
      ? 900
      : (isTexturized ? 256 : Math.max(1, Math.min(m.BRU_MAX_SIZE_PX, (brush.sizePx || 100) * sizeScale)));
    const targetTilePx = refPx * (brush.textureScale || 1);
    return targetTilePx / plainW;
  };

  /* ---------- 轴 3：f123 ↔ 界面深度（第366轮精确线性 ink = f123 + (1-f123)×tex） ---------- */
  m.computeGrainUiDepth = function (brush, match) {
    let uiDepth = Math.max(0, Math.min(1, brush.textureDepth === undefined ? 1 : Number(brush.textureDepth) || 0));
    if (match && match.grainLayer) {
      if (match.uiDepthOverride > 0) {
        uiDepth = match.uiDepthOverride;
      } else {
        const hiResDeep = !!(brush._params && !brush._bruExtra && !match.fromSubGrain &&
          Number(brush._params.textureApplication) === 1 &&
          match.plain && match.plain.w >= 1024 && Number(brush.textureDepth) >= 0.90);
        const maxUi = hiResDeep ? m.GRAIN_LAYER_HIRES_UI_DEPTH : m.GRAIN_LAYER_MAX_UI_DEPTH;
        uiDepth = Math.min(maxUi, hiResDeep ? uiDepth * m.GRAIN_LAYER_HIRES_UI_DEPTH : uiDepth * m.GRAIN_LAYER_DEPTH_RATIO);
        uiDepth = Math.round(uiDepth * 10000) / 10000;
      }
    }
    return uiDepth;
  };

  m.depthToF123 = function (uiDepth) {
    const f123 = ir ? ir.depthToF123(uiDepth) : Math.max(0, Math.min(1, 1 - uiDepth));
    return Math.round(f123 * 10000) / 10000;
  };

  /* ---------- 纹理亮度 f35 与对比度 f33（第355/356/361/362/363轮） ---------- */
  m.bruTexBrightness = function (brush) {
    const v = brush && brush.textureBrightness;
    const fromBru = !!(brush && (brush.source === 'bru' || brush._bruTexParams || brush._nativeTexFromBru));
    if (v === undefined || !Number.isFinite(Number(v))) return ir ? ir.NEUTRAL.brightness : 51;
    const n = Number(v);
    if (fromBru) return Math.max(-100, Math.min(100, Math.round(n * 100) / 100));
    return Math.round(ir ? ir.canonicalBrightness(n, false) : Math.max(10, Math.min(100, 51 + n * 0.5)));
  };

  m.bruTexContrast = function (brush) {
    const v = brush && brush.textureContrast;
    const fromBru = !!(brush && (brush.source === 'bru' || brush._bruTexParams || brush._nativeTexFromBru));
    if (v === undefined || !Number.isFinite(Number(v))) return fromBru ? 100 : (ir ? ir.NEUTRAL.contrast : 0);
    const n = Number(v);
    return Math.max(fromBru ? -200 : -100, Math.min(100, Math.round(n * 100) / 100));
  };

  m.compensateTextureBrightness = function (brush, match, mappedGrainTone, absent35) {
    if (absent35) return undefined;
    if (match && match.neutralTone) return ir ? ir.NEUTRAL.brightness : 51;
    /* 【第436轮（作者：Lead）】暗颗粒补偿：`f35=51` 这个「中性」是在纸纹类颗粒（mean≈128±20）
       上标定的；网点/格子这类暗格纹（实测 布鲁格子plus 30 的颗粒 mean=87.8）用同一个 51 等于
       整体提亮一档 —— MuMu 实测 meanGray 144.8（源颗粒 87.8）、深色像素只剩 5.2%（源 11.7%），
       把 f35 压到 34 就回到 127.7 / 15.0%。规则：只对**独立纹理层**、只压不抬，斜率 0.42
       （128−87.8=40.2 → 51−16.9=34.1，正是实测最优档）；亮颗粒（mean≥128）完全不动。
       注意不能只改 `custom` 分支：Procreate 源带 `_params` 的笔刷走的是 `mappedGrainTone` 分支，
       那里的亮度同样是 `canonicalBrightness(0)=51` —— 普查时 4 套包 0 命中就是这么发现的。 */
    const darkAdjust = function (v, neutralSource) {
      if (v === undefined || !neutralSource || !match || !match.grainLayer) return v;
      /* 只认「硬图案」：纹理深度拉满(≥0.99) 且颗粒本身对比高(std≥40) —— 网点/格子这一族。
         纸纹/织物（std≈10–20）与已经过真机标定的双笔副笔尖都不在射程内。 */
      if (Number(brush.textureDepth) < 0.99 || !match.plain) return v;
      /* 【第441轮（作者：Lead）】再加一条边界：**只对正片叠底（`grainBlendMode === 1`）**下压。
         第440/441 轮真机 A/B 实证：`grainBlend=1` 的族（布鲁 4 支、缪斯锡）f35 一压就变深
         （Δgray −11～−15）；而 `grainBlend=7` 的网点族不但 f35 无效（Δgray +1.4/+4.1），
         连「同时压 f33」都是反向的（f33 80→0 使 meanGray +15.1、std −24.7）。
         这两族在规则里混着走，等于给网点 20 行改了个不生效的旋钮。 */
      if (Number(brush.grainBlendMode) !== 1) return v;
      if (m.grainStd(match.plain) < m.GRAIN_TONE_DARK_MIN_STD) return v;
      const mean = m.textureMeanOfPlain(match.plain);
      if (mean === null) return v;
      const drop = Math.min(m.GRAIN_TONE_DARK_MAX_DROP, Math.max(0, 128 - mean) * m.GRAIN_TONE_DARK_SLOPE);
      if (drop <= 0) return v;
      return Math.max(10, Math.min(100, Math.round((v - drop) * 100) / 100));
    };
    if (mappedGrainTone) {
      const v = Math.round(ir ? ir.canonicalBrightness(mappedGrainTone.brightness, false)
        : Math.max(10, Math.min(100, 51 + mappedGrainTone.brightness * 0.5)));
      /* 源自己给了色调（brightness≠0）就不动 —— 那是它要的，再压就是双重计数。 */
      return darkAdjust(v, Math.abs(Number(mappedGrainTone.brightness) || 0) < 1e-6);
    }
    if (match && match.custom && !brush._nativeTexFromBru && !brush._bruTexParams) {
      const n = Number(brush.textureBrightness) || 0;
      return darkAdjust(Math.round(ir ? ir.canonicalBrightness(n, false) : Math.max(10, Math.min(100, 51 + n * 0.5))),
        Math.abs(n) < 1e-6);
    }
    return m.bruTexBrightness(brush);
  };

  /* 独立纹理层暗颗粒补偿的斜率/上限与灰度均值工具（第436轮）
     上限 20：缪斯 `✨晶冻_副笔尖` 的颗粒接近纯黑（mean≈31），不设上限会被压到 clamp 底 10，
     那是「改笔」不是「纠偏」；限到 20 后最暗也只到 31，仍在画世界可解释范围内。 */
  m.GRAIN_TONE_DARK_SLOPE = 0.42;
  m.GRAIN_TONE_DARK_MAX_DROP = 20;
  /* 只认「硬图案」：颗粒自身对比 std ≥ 40 —— 网点/格子这一族（布鲁30 = 47.2、布鲁38 = 104）；
     纸纹/织物 std≈10–20，不动。 */
  m.GRAIN_TONE_DARK_MIN_STD = 40;
  m.textureMeanOfPlain = function (plain) {
    if (!plain || !plain.gray || !plain.gray.length) return null;
    let s = 0;
    const g = plain.gray;
    for (let i = 0; i < g.length; i++) s += g[i];
    return s / g.length;
  };

  m.compensateTextureContrast = function (brush, match, mappedGrainTone, absent33) {
    if (absent33) return undefined;
    if (match && match.neutralTone) return match.contrastOverride || 0;
    const clampFabricContrast = !!(match && match.grainLayer && brush._params && !brush._bruExtra &&
      Number(brush._params.textureApplication) === 1 && (Number(brush.grainBlendMode) === 8 || Number(brush.grainBlendMode) === 10));
    if (mappedGrainTone) {
      const c = Math.max(-100, Math.min(100, Math.round(mappedGrainTone.contrast)));
      return clampFabricContrast && c > 0 ? 0 : c;
    }
    if (match && match.custom && !brush._nativeTexFromBru && !brush._bruTexParams) {
      const c = Math.max(-100, Math.min(100, Math.round(Number(brush.textureContrast) || 0)));
      return clampFabricContrast && c > 0 ? 0 : c;
    }
    return m.bruTexContrast(brush);
  };

  /* ---------- 流量四项引擎补偿（第356/361/363/387/388轮） ----------
     ① 高散布/双笔密亮片（flow × 0.65）
     ② 单笔多数量云雾涂抹流量守恒（flow / cnt，下限 0.08）
     ③ 极低点距浅釉烘焙叠印补偿（min(flow, spacing × 0.2)，下限 0.05）
     ④ 非饱和间距(>=3%)无独立颗粒层的纹理烘焙流量守恒（flow / max(0.667, bakeRatio)，上限 1.5x） */
  m.compensateFlowPct = function (brush, spacingPct, sizePx, textureBaked, bruPressure, extra) {
    const baseFlow = brush.flowPct === undefined && bruPressure ? bruPressure.flow : brush.flowPct;
    const effFlow = baseFlow === undefined ? 1 : baseFlow;
    const cnt = Math.max(1, Math.round(Number(brush.scatterCount) || 1));
    const isDenseGlitter = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      cnt >= 5 && Number(brush.spacingPct) >= 15 && (!!brush.dualOn || Number(brush.scatterPct || 0) >= 40);
    if (isDenseGlitter) return Math.max(0.05, effFlow * 0.65);
    const isMultiCountCloud = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      !brush.dualOn && cnt >= 5 && spacingPct >= 4 && spacingPct < 15 &&
      !!brush._params.renderingModulatedTransfer && textureBaked && effFlow > 0.15 && effFlow <= 0.85;
    if (isMultiCountCloud) return Math.max(0.08, Math.round((effFlow / cnt) * 1000) / 1000);
    const isUltraDenseLightGlaze = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      !!brush._params.renderingMaxTransfer && !!brush._params.renderingModulatedTransfer &&
      !brush._params.renderingRecursiveMixing && Number(brush._params.textureApplication) === 0 &&
      textureBaked && spacingPct <= 0.5 && sizePx >= 30 && Number(brush.textureDepth) >= 0.99 && effFlow >= 0.5;
    if (isUltraDenseLightGlaze) return Math.max(0.05, Math.min(effFlow, Math.round(spacingPct * 200) / 1000));
    const bakeRatio = extra && Number.isFinite(extra.bakeAlphaRatio) ? extra.bakeAlphaRatio : 1;
    const hasTexLayer = !!(extra && extra.hasTexLayer);
    const isUnsatGrainBake = brush.source === 'procreate' && !brush._bruExtra && !brush._pcLinkedSecondary &&
      !!brush._params && textureBaked && !hasTexLayer &&
      spacingPct >= m.GRAIN_BAKE_FLOW_MIN_SPACING &&
      effFlow < m.GRAIN_BAKE_FLOW_MAX_SRC &&
      bakeRatio > 0 && bakeRatio < m.GRAIN_BAKE_FLOW_RATIO_TRIGGER;
    if (isUnsatGrainBake) {
      return Math.min(1, Math.round((effFlow / Math.max(m.GRAIN_BAKE_FLOW_RATIO_FLOOR, bakeRatio)) * 1000) / 1000);
    }
    return baseFlow;
  };

  /* ---------- 低载荷浅釉 / 极密浅釉纹理层 / 亮色叠加 / 递归混色多数量不透明度补偿（第356/419/420轮） ---------- */
  m.compensateOpacity = function (brush, baseOp, match) {
    /* 【第435轮（作者：Lead）】烘焙深度被截断（`_bakeDepthCap`）的笔刷：衰减已被降下来，源不透明度
       不应再被烘焙压淡「省」掉。按源 1.0 进入下面的既有分支（isLowLoadGlaze / Overlay 罩染等仍生效，
       与真机对照包里「源 opacity 置 1」完全同构）。 */
    if (brush && brush._bakeDepthCap && baseOp > 0 && baseOp < 1) baseOp = 1;
    const isLowLoadGlaze = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      !!brush._params.renderingModulatedTransfer && Number(brush._params.dynamicsLoad) > 0 &&
      Number(brush._params.dynamicsLoad) <= 0.15 && Number(brush._params.dynamicsPressureOpacity) > 0.1 &&
      !(match && match.grainLayer);
    if (isLowLoadGlaze) return Math.max(0.05, baseOp * 0.65);
    /* 【第420轮（作者：Antigravity）】Procreate 浅釉模式（MaxTransfer + ModulatedTransfer + 非递归）在极低间距（<=1%）
       且低载荷（<=0.20）+ 压力不透明度（>0.1）下即使挂载了独立纹理层，画世界逐点累加仍会把半透明水彩压成死黑
       （实测 #08 圣匣 gray -89.9、#11 槲寄生 gray -42.8）。按压力不透明度与载荷连续折算整笔不透明度封顶。 */
    const sp = Number(brush.spacingPct);
    const dynLoad = brush._params ? Number(brush._params.dynamicsLoad) : 0;
    const pOp = brush._params ? Number(brush._params.dynamicsPressureOpacity) : 0;
    const isDenseLightGlazeGrain = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      !!(match && match.grainLayer) &&
      !!brush._params.renderingMaxTransfer && !!brush._params.renderingModulatedTransfer &&
      !brush._params.renderingRecursiveMixing &&
      sp > 0 && sp <= 1.0 && dynLoad > 0 && dynLoad <= 0.20 && pOp > 0.1;
    if (isDenseLightGlazeGrain) {
      const glazeScale = Math.max(0.45, Math.min(0.82, 1 - 0.95 * pOp * (1 - dynLoad)));
      return Math.max(0.05, Math.round(baseOp * glazeScale * 1000) / 1000);
    }
    /* 【第420轮（作者：Antigravity）】Procreate 亮色/相加画笔混合（blendMode=3）配 Overlay 双笔在浅底上呈通透薄罩染，
       画世界正常模式按 1.00 不透明度直出显著偏深（#25 锡 gray -61/-71）。 */
    const isAddOverlayWash = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      Number(brush._params.blendMode) === 3 && !!brush.dualOn && Number(brush.procreateDualBlendMode) === 11 &&
      baseOp > 0.7;
    if (isAddOverlayWash) return Math.max(0.05, Math.round(baseOp * 0.55 * 1000) / 1000);
    /* 【第421轮（作者：Antigravity）】Procreate 差值（dualBlend=6）双笔按 |a1-a2| 镂空减墨，而画世界 f122=9
       在黑墨细线上不削减整笔透明度（实测 #03 糸｜用力空心 gray -106.3 死黑）。按副笔不透明度折算净透度上限。 */
    const hollowSub = brush.dualSubBrush || brush.bruDualSubBrush;
    if (brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
        (brush.dualOn || brush.bruDualEnabled) &&
        Number(brush.procreateDualBlendMode) === 6 && hollowSub && baseOp > 0.6) {
      const subOp = hollowSub.opacity === undefined ? 1 : Number(hollowSub.opacity);
      if (subOp >= 0.4) {
        return Math.max(0.25, Math.round(baseOp * Math.max(0.35, 1 - subOp * 0.75) * 1000) / 1000);
      }
    }
    /* 【第421轮（作者：Antigravity）】Procreate 固定画布正片叠底暗纸纹（texApp=1, grainBlend=1, depth>=0.99, mean<120）
       在极低间距（<=1.5%）满不透明满流量下由纸纹亮度封顶，画世界按逐笔尖叠印会把非零纸纹区全部压成死黑
       （实测 #07 游离 gray -51.7、#13 潺潺 gray -31.0）。按暗纸纹平均亮度封顶 f13（保留含星点拆对的独立路径）。 */
    const effFlowOp = brush.flowPct === undefined ? 1 : Number(brush.flowPct);
    if (brush.source === 'procreate' && !brush._bruExtra && !!brush._params && !brush.bruDualRefUuid &&
        !!(match && match.grainLayer && match.plain && match.plain.gray && match.plain.gray.length) &&
        Number(brush._params.textureApplication) === 1 && Number(brush.grainBlendMode) === 1 &&
        Number(brush.textureDepth) >= 0.99 && sp > 0 && sp <= 1.5 && baseOp >= 0.95 && effFlowOp >= 0.95) {
      const g = match.plain.gray, n = g.length, step = Math.max(1, Math.floor(n / 65536));
      let s = 0, k = 0;
      for (let i = 0; i < n; i += step) { s += g[i]; k++; }
      const gMean = k > 0 ? s / k : 255;
      if (gMean < 120) {
        return Math.max(0.55, Math.min(0.75, Math.round((gMean / 255 + 0.28) * 1000) / 1000));
      }
    }
    /* 【第419轮（作者：Antigravity）】Procreate 递归混色 + 多数量（cnt>=8）低不透明度（<0.75）会随同点多次叠印
       向上累积不透明度，而画世界 f13 是整笔硬封顶（实测 #22 流光纱2 op=0.49/cnt=16 配合纹理层直接发白 +90 灰阶）。 */
    const isRecursiveMultiCount = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
      !!brush._params.renderingRecursiveMixing && Math.round(Number(brush.scatterCount) || 1) >= 8 &&
      baseOp > 0.1 && baseOp < 0.75;
    if (isRecursiveMultiCount) return Math.min(0.88, Math.round((1 - Math.pow(1 - baseOp, 2)) * 1000) / 1000);
    return baseOp;
  };

  /* ---------- 淡入淡出默认护栏 f134（第356轮）与方形笔触 f41（第289/350轮） ---------- */
  m.defaultFadeInOut = function (brush) {
    if (brush.bruFadeInOut !== undefined) return brush.bruFadeInOut;
    return (brush.source === 'procreate' && !brush._bruExtra && brush._params && !brush.taperOn) ? false : undefined;
  };

  m.inferSquareTip = function (brush, opts, isBinarySquareTip) {
    if (brush.bruSquareTip !== undefined) return !!brush.bruSquareTip;
    return brush.source !== 'bru' && (!opts || opts.fidelity !== false) && isBinarySquareTip(brush.tip);
  };

  /* ---------- 纹理统计、低方差拉伸、无缝程序化纸纹与颗粒层路由 ---------- */
  m.grainStd = function (plain) {
    if (!plain || !(plain.w >= 64) || !(plain.h >= 64) || !plain.gray) return 0;
    const g = plain.gray, n = g.length, step = Math.max(1, Math.floor(n / 65536));
    let s = 0, s2 = 0, k = 0;
    for (let i = 0; i < n; i += step) { s += g[i]; s2 += g[i] * g[i]; k++; }
    const mean = s / k;
    return Math.sqrt(Math.max(0, s2 / k - mean * mean));
  };

  m.grainHasPattern = function (plain) {
    return m.grainStd(plain) >= 8;
  };

  let _cachedProcPaperPng = null;
  m.proceduralPaperGrainPng = function () {
    if (_cachedProcPaperPng) return _cachedProcPaperPng;
    const n = 512;
    const hash = function (x, y, s) {
      let h = (x * 374761393 + y * 668265263 + s * 1442695041) | 0;
      h = Math.imul(h ^ (h >>> 13), 1274126177);
      return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
    };
    const sample = function (x, y, period, seed) {
      const fx = (x / n) * period, fy = (y / n) * period;
      const x0 = Math.floor(fx), y0 = Math.floor(fy);
      const tx = fx - x0, ty = fy - y0;
      const ux = tx * tx * (3 - 2 * tx), uy = ty * ty * (3 - 2 * ty);
      const xm0 = ((x0 % period) + period) % period, xm1 = (xm0 + 1) % period;
      const ym0 = ((y0 % period) + period) % period, ym1 = (ym0 + 1) % period;
      const a = hash(xm0, ym0, seed), b = hash(xm1, ym0, seed);
      const c = hash(xm0, ym1, seed), d = hash(xm1, ym1, seed);
      return (a * (1 - ux) + b * ux) * (1 - uy) + (c * (1 - ux) + d * ux) * uy;
    };
    const rgba = new Uint8Array(n * n * 4);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const v = 0.22 * sample(x, y, 24, 1)
                + 0.30 * sample(x, y, 64, 2)
                + 0.28 * sample(x, y, 128, 3)
                + 0.20 * hash(x, y, 4);
        const g = Math.max(0, Math.min(255, Math.round((v - 0.5) * 340 + 145)));
        const o = (y * n + x) * 4;
        rgba[o] = rgba[o + 1] = rgba[o + 2] = g;
        rgba[o + 3] = 255;
      }
    }
    _cachedProcPaperPng = png.encode(n, n, rgba);
    return _cachedProcPaperPng;
  };

  m.stretchLowStdGrainBytes = function (plain) {
    const g = plain.gray, n = g.length;
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[g[i]]++;
    let lo = 0, hi = 255, acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= n * 0.02) { lo = v; break; } }
    acc = 0;
    for (let v = 255; v >= 0; v--) { acc += hist[v]; if (acc >= n * 0.02) { hi = v; break; } }
    const span = Math.max(1, hi - lo);
    const rgba = new Uint8Array(n * 4);
    for (let i = 0; i < n; i++) {
      const v = Math.max(0, Math.min(255, Math.round((g[i] - lo) * 255 / span)));
      const o = i * 4;
      rgba[o] = rgba[o + 1] = rgba[o + 2] = v;
      rgba[o + 3] = 255;
    }
    return png.encode(plain.w, plain.h, rgba);
  };

  m.isLargeBundledPaperBrush = function (brush, opts) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra || brush._nativeTexFromBru || !brush._params) return false;
    if (opts && (opts.bruGrainLayer === 'off' || opts.fidelity === false || opts.noTextureBake === true ||
        opts.bruTexMatch === 'off' || (opts.bruTexAsset && opts.bruTexAsset !== 'off'))) return false;
    if (Math.abs(Number(brush.textureRotation) || 0) > 1e-4) return false;
    if (Math.round(Number(brush.scatterCount) || 1) < 4 || (brush.sizePx || 0) < 200) return false;
    if (Number(brush.textureDepth) < 0.90 || !brush.textureInverted || Number(brush.grainBlendMode) !== 1) return false;
    if (!/paper|grain|noise|charcoal|parchment/i.test(String(brush.bundledGrainPath || ''))) return false;
    const sp = Number(brush.spacingPct);
    const spGate = Number.isFinite(Number(brush._params.plotSpacing)) ? sp / Math.SQRT2 : sp;
    if (!(spGate > 0 && spGate <= m.GRAIN_LAYER_MAX_SPACING)) return false;
    if (opts && opts.spacingOverride > m.GRAIN_LAYER_MAX_SPACING) return false;
    if (brush.dualOn && brush.dualTip && !brush.bruDualRefUuid && opts &&
        (opts.dualBake === false || opts.noDualBake === true)) return false;
    if (brush.embeddedSubPng && brush.embeddedSubPng.length) return false;
    return true;
  };

  m.grainLayerCandidate = function (brush, opts) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra || brush._nativeTexFromBru) return false;
    if (opts && (opts.bruGrainLayer === 'off' || opts.fidelity === false)) return false;
    if (!(Number(brush.textureDepth) >= m.GRAIN_LAYER_MIN_DEPTH)) return false;
    const appMode = brush._params ? Number(brush._params.textureApplication) : 0;
    const gbm = Number(brush.grainBlendMode);
    const isMultiplyTexturized = !!(brush._params && appMode === 1 && gbm === 1);
    const isCanvasFabricTexturized = !!(brush._params && appMode === 1 && (gbm === 8 || gbm === 10) &&
      brush._rawGrain && brush._rawGrain.length);
    if (!isMultiplyTexturized && !isCanvasFabricTexturized && Number(brush.textureDepth) >= m.GRAIN_LAYER_MAX_SRC_DEPTH) return false;
    const sp = Number(brush.spacingPct);
    const spForGate = (brush._params && Number.isFinite(Number(brush._params.plotSpacing))) ? sp / Math.SQRT2 : sp;
    if (!(spForGate > 0 && spForGate <= m.GRAIN_LAYER_MAX_SPACING)) return false;
    if (brush._params && appMode === 0 && Math.round(Number(brush.scatterCount) || 1) >= 4 &&
        Number(brush.scatterPct || 0) >= 30 && spForGate >= 10) return false;
    if (opts && opts.spacingOverride > m.GRAIN_LAYER_MAX_SPACING) return false;
    if (brush.dualOn && brush.dualTip && !brush.bruDualRefUuid && opts &&
        (opts.dualBake === false || opts.noDualBake === true)) return false;
    if (brush.embeddedSubPng && brush.embeddedSubPng.length) return false;
    return true;
  };

  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = m;
  else root.BC = Object.assign(root.BC || {}, { modelHsjpro: m });
})(typeof globalThis !== 'undefined' ? globalThis : this);
