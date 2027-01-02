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

  // R384/R389 measured the BRU operations. R872 confirmed the separate
  // Procreate IDs on iPad. Convert in both directions using ir.CANVAS_BLEND.
  const pcCanvasNames = [
    '正常', '正片叠底', '滤色', '添加', '变亮', '排除', '差值', '减去', '线性加深',
    '颜色减淡', '颜色加深', '叠加', '强光', '颜色', '明度', '色相', '饱和度', '柔光',
    '背后', '变暗', '实色混合', '亮光', '线性光', '点光', '浅色', '深色', '划分'
  ];
  m.canvasLabel = code => pcCanvasNames[code];
  m.procreateCanvasBlend = function (code) {
    if (!Number.isInteger(code)) return null;
    return ir.CANVAS_BLEND.toProcreate(code, 'bru') ?? null;
  };

  function hasConsistentProcreateCanvasBlend(brush) {
    if (!brush || brush.source !== 'procreate' || brush._pcLinkedSecondary) return false;
    const pc = brush._params;
    const mode = Number(brush.blendMode);
    if (!pc || Number(pc.blendMode) !== mode) return false;
    if (brush._bruExtra) {
      if (!Number.isInteger(brush.blendMode) || mode < 0 || pc.blendMode !== mode) return false;
      // 旧版没有基线，写出的「正常」可能只是回退，不能清掉原 f69。
      const before = brush._bruExtra.procreateCanvasBlend;
      if (!Number.isInteger(before) || before === mode) return false;
    } else if (!(mode > 0)) return false;
    if (pc.extendedBlend !== undefined && Number(pc.extendedBlend) !== mode) return false;
    if (pc.extendedBlend2 !== undefined && Number(pc.extendedBlend2) !== mode) return false;
    return true;
  }

  m.hasBridgedCanvasEdit = function (brush) {
    return !!(brush && brush._bruExtra) && hasConsistentProcreateCanvasBlend(brush);
  };

  m.mapCanvasBlendMode = function (brush) {
    if (hasConsistentProcreateCanvasBlend(brush)) {
      const mapped = ir.CANVAS_BLEND.toBru(Number(brush.blendMode), 'procreate');
      return mapped === undefined ? null : mapped;
    }
    if (brush && brush.source !== 'procreate' && brush.source !== 'bru') {
      const raw = brush.canvasBlendMode !== undefined ? brush.canvasBlendMode : brush.blendMode;
      if (raw !== undefined && raw !== null && raw !== '' && raw !== 0 && raw !== 'normal' && ir && ir.CANVAS_BLEND) {
        const mapped = ir.CANVAS_BLEND.toBru(raw, brush.source);
        if (mapped !== undefined && mapped > 0) return mapped;
      }
    }
    return null;
  };

  m.canvasBlendUnmappedName = function (brush) {
    if (!hasConsistentProcreateCanvasBlend(brush)) return null;
    const mode = Number(brush.blendMode);
    if (!mode || ir.CANVAS_BLEND.toBru(mode, 'procreate') !== undefined) return null;
    return pcCanvasNames[mode] || ('模式 ' + mode);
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
    const p = brush._params || {};
    // 高混色无载荷涂抹笔（如 Soft Round Blender）本身低不透明度出墨，不能拉高到 1.0 变成实心黑棒。
    if (Number(p.dynamicsMix) >= 0.5 && !(Number(p.dynamicsLoad) > 0)) return null;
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

  // 第366轮实测数量 1/3/6 的 K95 为 0.99/2.29/3.51。归一单枚后，
  // 在相邻档之间按幂律插值，6 枚以上沿用实测拟合指数 0.70 外推。
  // 以 Photoshop 标称散布半径为目标。数量抖动保留独立控制，按最大数量估算。
  function abrMultiScatterScale(count) {
    const factor = count <= 3 ? Math.pow(count, Math.log(2.29) / Math.log(3))
      : count <= 6 ? 2.29 * Math.pow(count / 3, Math.log2(3.51 / 2.29))
      : 3.51 * Math.pow(count / 6, 0.70);
    return Math.round(1000 / factor) / 1000;
  }

  // 画世界实测 100% 单轴偏移 145.1/144.4 px，第366轮单枚 K=1、多枚 K_hsj(cnt) 见 abrMultiScatterScale。
  // 与 BRU→PS 使用相同的直径百分比。所有真实 ABR 散布笔均按画世界物理扩宽定律 1/K_hsj(cnt) 换算，
  // 不因存在压感散布/数量控制或双笔组合而跌回历史 0.15 兜底。
  m.abrScatterScale = function (b, dualRoute) {
    const single = !b.dualOn && !b.dualTip && !b.dualSubBrush && !b.bruDualEnabled && !b.bruDualRefUuid;
    if (b.scatterOn === true && b.source === 'abr' && b._rawPreset && !b._pcLinkedSecondary) {
      const cnt = Math.max(1, Math.round(Number(b.scatterCount) || 1));
      if (cnt <= 1) return 1;
      if (cnt <= 16) return abrMultiScatterScale(cnt);
    }
    return b.scatterOn === true && b.scatterCount === 1 && b.dynamicsControlScatter === 0 &&
      b.dynamicsControlCount === 0 && single ? 1 : 0.15;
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
      else if (brush.source === 'abr') sc = m.abrScatterScale(brush);
      else if (brush.source === 'procreate' && !brush._bruExtra) {
        // 数量已合并到一枚时，用实际写出的数量计算扩宽补偿。
        sc = 1 / m.scatterDivisorProcreate(m.compensateScatterCount(brush));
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
  /* 【第462轮（作者：Lead）】把「深纹档位」的两个例外改成**规则表**，不再写成嵌套 if。
     为什么：第451/453 轮各加了一条例外，代码变成了「常量 + 两个 if + 三处注释」；
     以后再加一族，又是第三个 if。改成表以后，新规则只是往数组里加一条（判据 + 上限 + 证据），
     求值器只有一份，且可以按 id 单测。
     证据要求：每条规则必须写 `why`（哪一轮、哪个真机实验、结论是什么），没有证据的不许进表。 */
  m.DEEP_GRAIN_THRESHOLDS = {
    /* 烧边强度 ≥ 0.8：第451轮真机（_probe/r451-hires-depth）15/16 两支从 90%→55% 后
       gray +37.9/+29.1 → +11.9/+1.7、cDE 15.9/13.6 → 5.4/3.9，band 不动。 */
    burntStrong: 0.8
  };
  /* 规则表：自上而下，**第一条命中即生效**（后续规则不覆盖）；都不命中 ⇒ hiResDeep 用 0.90、其余用 0.55。 */
  m.GRAIN_DEPTH_RULES = [
    {
      id: 'burnt-outline',
      cap: function () { return m.GRAIN_LAYER_MAX_UI_DEPTH; },
      when: function (b) {
        return !!(b && b._params && Number(b._params.burntEdgesAmount) >= m.DEEP_GRAIN_THRESHOLDS.burntStrong);
      },
      why: '烧边族：Procreate 的烧边是描边算子，画世界当独立纹理层用会整片啃墨（第451轮真机 2/2 改善）'
    },
    {
      id: 'single-brush',
      cap: function () { return m.GRAIN_LAYER_MAX_UI_DEPTH; },
      when: function (b) {
        return !!(b && !(b.dualOn || b.dualSubBrush || b._nativeDualFromBru));
      },
      why: '单笔没有副笔分摊墨量：90% 纹理调制把芯部墨量压到 37/255、边缘爬升 215px（第453轮真机）'
    }
  ];
  /* 命中规则的上限；没有命中返回 null（交给调用方用默认档） */
  m.grainDepthRuleCap = function (brush) {
    for (let i = 0; i < m.GRAIN_DEPTH_RULES.length; i++) {
      const r = m.GRAIN_DEPTH_RULES[i];
      if (r.when(brush)) return r.cap();
    }
    return null;
  };

  // Procreate Subtract (7) is an ink mask in the calibrated samples. The
  // 2026-12-11 iPad reference has clear holes at depth=1; the wash depth cap
  // adds a uniform gray floor. Round 509 native strokes require coverage
  // multiplication: BRU Hard Mix saturates the core instead.
  // Explicit target settings and BRU round trips already use BRU conventions.
  m.isProcreateSubtractGrain = function (brush) {
    return !!(brush && brush.source === 'procreate' && brush.hasTexture &&
      !brush._bruExtra && !brush._bruTexParams && !brush._nativeTexFromBru &&
      brush.bruTextureBlendMode === undefined && Number(brush.grainBlendMode) === 7);
  };

  // 交错点阵在 (fx, fy) 和 (fx, -fy) 同时有峰。单向斜线缺一峰，
  // 旋转过的交叉格两峰的轴向频率不一致。只对候选纹理做局部频谱检查。
  function hasPairedDotPeaks(gray, w, periodX, periodY) {
    const count = 2048;
    const values = new Float64Array(count);
    const xs = new Uint32Array(count), ys = new Uint32Array(count);
    let seed = 1, sum = 0, sum2 = 0;
    // 均匀散采，避免规则采样网格和纹理同周期。
    function coordinate() {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor(seed * w / 4294967296);
    }
    for (let i = 0; i < count; i++) {
      xs[i] = coordinate(); ys[i] = coordinate();
      const v = gray[ys[i] * w + xs[i]];
      values[i] = v;
      sum += v; sum2 += v * v;
    }
    const energy = count * sum2 - sum * sum;
    if (!energy) return false;
    for (let i = 0; i < count; i++) values[i] -= sum / count;
    function waves(coords, period) {
      const center = Math.round(w / period);
      const radius = Math.min(8, Math.ceil(w * 0.6 / (period * (period - 0.6))));
      const result = [];
      for (let k = center - radius; k <= center + radius; k++) {
        const cos = new Float64Array(count), sin = new Float64Array(count);
        const step = 2 * Math.PI * k / w;
        for (let i = 0; i < count; i++) {
          cos[i] = Math.cos(step * coords[i]);
          sin[i] = Math.sin(step * coords[i]);
        }
        result.push({ cos, sin });
      }
      return result;
    }
    const horizontal = waves(xs, periodX), vertical = waves(ys, periodY);
    let strongest = 0, paired = 0;
    for (const x of horizontal) for (const y of vertical) {
      let cc = 0, cs = 0, sc = 0, ss = 0;
      for (let i = 0; i < count; i++) {
        const a = values[i] * x.cos[i], b = values[i] * x.sin[i];
        cc += a * y.cos[i]; cs += a * y.sin[i];
        sc += b * y.cos[i]; ss += b * y.sin[i];
      }
      const positive = (cc - ss) ** 2 + (sc + cs) ** 2;
      const negative = (cc + ss) ** 2 + (sc - cs) ** 2;
      strongest = Math.max(strongest, positive, negative);
      paired = Math.max(paired, Math.min(positive, negative));
    }
    return paired > 0.01 * energy && paired > 0.25 * strongest;
  }

  // 交错网点沿横纵轴平移整周期应重合，沿单轴移半周期应错开，
  // 两轴同时移半周期又重合。只检测密集、近方形的点阵，排除条纹和普通方格。
  m.staggeredDotScale = function (brush, plain) {
    const p = brush._params;
    if (!m.isProcreateSubtractGrain(brush) || !p || Number(p.textureApplication) !== 1 ||
        Number(p.textureOrientation) !== 1 || !brush._rawGrain || brush._patternPixels ||
        brush.dualOn || !(brush.textureDepth >= 0.99) || !(brush.textureScale > 0) ||
        !plain || plain.w !== plain.h || plain.w < 128) return null;
    const { w, gray } = plain;
    const maxPeriod = Math.min(48, Math.floor(w / 8));
    const offsets = new Uint32Array(1024);
    let sum = 0, sum2 = 0;
    for (let i = 0; i < offsets.length; i++) {
      const x = Math.floor((i % 32 + (i >> 5) / 32) * (w - maxPeriod) / 32);
      const y = Math.floor(((i >> 5) + (i % 32) / 32) * (w - maxPeriod) / 32);
      offsets[i] = y * w + x;
      const v = gray[offsets[i]];
      sum += v; sum2 += v * v;
    }
    const energy = sum2 - sum * sum / offsets.length;
    if (energy < 40 * 40 * offsets.length) return null;
    function error(delta) {
      let diff = 0;
      for (const at of offsets) {
        const d = gray[at] - gray[at + delta];
        diff += d * d;
      }
      return diff / energy;
    }
    function period(step) {
      for (let k = 6; k <= maxPeriod; k++) {
        const ek = error(k * step);
        const eh = error(Math.round(k / 2) * step);
        // 细点的亚像素偏差会放大整数平移误差。先找候选周期，再独立验证双向频率。
        if (ek < 0.8 && eh > 1 && ek < eh * 0.4 && (k === maxPeriod || ek <= error((k + 1) * step))) return { k, eh };
      }
      return null;
    }
    const x = period(1);
    if (!x) return null;
    const y = period(w);
    if (!y || Math.abs(x.k - y.k) > 0.15 * Math.max(x.k, y.k)) return null;
    const ediag = error(Math.round(y.k / 2) * w + Math.round(x.k / 2));
    if (ediag > 0.8 || ediag > Math.min(x.eh, y.eh) * 0.4) return null;
    if (!hasPairedDotPeaks(gray, w, x.k, y.k)) return null;
    // 第529轮 iPad 3000² 原图：14.93 px × 0.848448 / √2 = 8.95 px，
    // 固定纹理与笔径无关。画世界同尺寸实绘的横纵周期与原画互换。
    return Math.max(0.01, Math.min(20, brush.textureScale / Math.SQRT2));
  };

  // 满深度、无压感的硬圆铺纸只靠独立纹理表现明暗。排除暗底、反相、
  // 烧边及已调色图案，避免覆盖绘画笔原有的真机补偿。
  m.isFixedPaperFill = function (b, plain) {
    if (!plain || plain.w < 1024 || plain.h < 1024 || !plain.gray?.length ||
        b.source !== 'procreate' || b._bruExtra || b._nativeTexFromBru || b._bruTexParams ||
        !b.shapeFromLibrary || !/(?:^|[\\/])Brush-Preset-Hard[.]png$/i.test(b.bundledShapePath) ||
        b.dualOn || b.bruDualRefUuid || b._pcLinkedSecondary || b.scatterOn || b.scatterCount > 1 ||
        b.pressureSize || b.pressureOpacity || b.taperOn || b.wetEdgesOn || b.textureInverted ||
        b.textureBrightness || b.textureContrast || b._params?.burntEdgesAmount ||
        b._params?.textureApplication !== 1 || b.grainBlendMode !== 1 || b.textureDepth !== 1 ||
        b.opacity !== 1 || b.flowPct !== 1 || !(b.spacingPct > 0 && b.spacingPct <= 1.5)) return false;
    const mean = m.textureMeanOfPlain(plain);
    return mean >= 0.4 * 255 && mean <= 0.8 * 255;
  };

  // A rasterized round tip no longer carries a library path. Verify
  // concentric alpha contours before treating it as a neutral round dab.
  // Reject holes, offset stamps, flattened tips and irregular edges.
  function roundMaskKind(tip) {
    const n = tip?.w, pixels = tip?.rgba;
    if (!(n >= 64 && n <= 2048 && n === tip.h && pixels?.length === n*n*4)) return;
    const levels = [32,128,224], outer = [0,0,0], inner = [n*n,n*n,n*n];
    for (let y=0, i=3; y<n; y++) {
      const dy = y + .5 - n/2;
      for (let x=0; x<n; x++, i+=4) {
        if (pixels[i] > 8 && (pixels[i-3]<248 || pixels[i-2]<248 || pixels[i-1]<248)) return;
        const dx = x + .5 - n/2, r = dx*dx + dy*dy;
        for (let j=0; j<levels.length; j++) {
          if (pixels[i] >= levels[j]) outer[j] = Math.max(outer[j],r);
          else inner[j] = Math.min(inner[j],r);
        }
      }
    }
    for (let j=0; j<levels.length; j++) {
      outer[j] = Math.sqrt(outer[j]);
      inner[j] = Math.sqrt(inner[j]);
    }
    // Allow two antialiasing pixels plus 1% for the sampled perimeter.
    if (outer.some((r,j) => r - inner[j] > 2 + .01*n) ||
        outer[0] > n/2 + 1 || outer[0] < .35*n || inner[2] < .05*n) return;
    if (inner[2] > .32*n && outer[0] - inner[2] < .08*n) return 'hard';
    if (outer[2] < .25*n && inner[1] > .15*n && outer[1] < .35*n) return 'soft';
  }

  // 固定图案的黑区就是留白。f123 非零会给留白铺底，降低亮度也消不掉这层底色。
  // 仅覆盖满深度、无调色的单笔。区分高反差图案和低反差的满幅硬圆铺纸。
  m.fixedGrainMask = function (b, plain, opts, raster) {
    if (b.source !== 'procreate' || b._params?.textureApplication !== 1 || b.grainBlendMode !== 1 ||
        !b._rawGrain?.length || b._patternPixels || b._bruExtra || b._bruTexParams || b._nativeTexFromBru ||
        b.dualOn || b.dualSubBrush || b.bruDualRefUuid || b._pcLinkedSecondary ||
        b.scatterOn || b.scatterCount > 1 || b.taperOn || b.wetEdgesOn || b._params.burntEdgesAmount ||
        b.textureInverted || b.textureBrightness || b.textureContrast || b.textureDepth !== 1 ||
        b.grainDepthJitter || b.opacity !== 1 || b.flowPct !== 1 ||
        !(plain.w >= 512 && plain.h >= 512 && plain.gray?.length) ||
        opts?.bruGrainLayer === 'off' || opts?.fidelity === false ||
        (opts?.spacingOverride || b.spacingPct || 0) > m.GRAIN_LAYER_MAX_SPACING) return false;
    // 细条纹周期可能正好等于抽样步长。软圆压感纸纹在近似纯色时复核全部像素。
    let std = m.grainStd(plain);
    if (std < 8 && b.pressureOpacity) std = m.grainStd(plain, true);
    if (std < 8) return false;
    const round = raster && roundMaskKind(b.tip);
    const hard = round === 'hard' || b.shapeFromLibrary && /(?:^|[\\/])Brush-Preset-Hard[.]png$/i.test(b.bundledShapePath);
    // 软圆满深度纸纹若仅有透明度压感，压感只调笔迹，不应回填纹理暗部。
    if (b.pressureOpacity) return !!((round === 'soft' || b.shapeFromLibrary && /(?:^|[\\/])Brush-Preset-Soft[.]png$/i.test(b.bundledShapePath)) &&
      !b.pressureSize && !b.textureRotation &&
      b._params.dynamicsPressureOpacity === 1 && b._params.dynamicsPressureOpacityTransfer === 0);
    if (hard && !b.pressureSize && std < 40) return true;
    if (std < 40) return false;
    const pixels = plain.gray, stride = Math.max(1, Math.floor(pixels.length / 65536));
    let dark = 0, count = 0;
    for (let i = 0; i < pixels.length; i += stride) {
      if (pixels[i] < 16) dark++;
      count++;
    }
    return dark >= count * 0.1 || (hard && !b.pressureSize);
  };

  // 极密笔印会将烘入笔尖的颗粒重复覆盖。BRU 无沿轨迹滚动的等价参数，
  // 仅在单笔密集叠印时保留独立纹理，周期以源笔径估计，移动退化为每笔偏移。
  m.denseGrainKind = function (b, opts) {
    if (b.source !== 'procreate' || !b._params || b._bruExtra || b._nativeTexFromBru || b._bruTexParams ||
        b.dualOn || b.dualSubBrush || b.bruDualRefUuid || b._pcLinkedSecondary || b.embeddedSubPng?.length ||
        !b.hasTexture || !(b.textureDepth >= 0.5) ||
        opts?.bruGrainLayer === 'off' || opts?.fidelity === false || opts?.noTextureBake) return null;
    const spacing = opts?.spacingOverride || b.spacingPct;
    // 高流量极细线性加深移动颗粒若烘进笔尖会被密集叠印抹平，改走细颗粒独立层。
    if (b._params.textureApplication === 0 && b._params.textureMovement === 1 && !b.textureInverted &&
        b.grainBlendMode === 19 && b._rawGrain?.length && b.wetEdgesOn && b.wetEdgesAmount >= 0.9 &&
        b.flowPct > 0.9 && b.textureScale > 0 && b.textureScale < 0.05 && spacing > 0 && spacing <= 10) return 'fine';
    // 自定义暗底（含多印叠印的 0.7+ 深度）或满深度二值高反差移动颗粒若走烘焙会被密集叠印盖死，改走独立层。
    if (b._params.textureApplication === 0 && !b.grainFromLibrary && !b.textureInverted &&
        b.grainBlendMode === 1 && b._rawGrain?.length && spacing >= 0 && spacing <= 15 &&
        ((opts?._plainDarkMean && (b.textureDepth >= 0.9 || (b.textureDepth >= 0.7 && b.scatterCount > 1))) ||
         (opts?._plainHighContrast && b.textureDepth >= 0.9))) {
      return b.textureScale < 0.05 ? 'fine' : 'moving';
    }
    if (!(b.textureDepth >= 0.9)) return null;
    if ((b._params.textureApplication === 0 || b._params.textureApplication === 1) &&
        b._params.textureScale === 0 && b.textureScale <= 0.01 &&
        b._params.textureMovement === 0 && b.textureDepth === 1 && b._rawGrain?.length &&
        b.grainBlendMode === 1 && !b.textureInverted && b.taperOn && !b.wetEdgesOn &&
        b.angleJitterDeg >= 180 && spacing === 0) return 'screen';
    // 源缩放为零的满深度超密滚动颗粒若烘进笔尖会被彻底抹平，改走细颗粒独立层。
    if (b._params.textureApplication === 0 && b._params.textureScale === 0 && b.textureScale <= 0.01 &&
        b._params.textureMovement === 1 && b.textureDepth === 1 && b._rawGrain?.length &&
        b.grainBlendMode === 1 && !b.textureInverted && b.scatterOn && b.taperOn &&
        b.flowPct === 1 && !b.pressureSize && !b.pressureOpacity && spacing > 0 && spacing <= 1) return 'fine';
    if (!(b.textureScale > 0)) return null;
    // 湿喷笔有独立纸纹时，不将同一块颗粒反复烘进随机转动的笔印。
    if (b._params.textureApplication === 0 && b._params.textureMovement === 1 && !b.textureInverted &&
        b.grainBlendMode === 1 && b.grainFromLibrary && b.scatterOn && b.scatterPct >= 10 &&
        b.wetEdgesAmount >= 0.6 && b.wetEdgesOn && !b.pressureSize && !b.pressureOpacity &&
        b.flowPct > 0 && b.flowPct < 1 && spacing >= 0 && spacing <= 1) return 'mist';
    // 无散布的满深度固定画布纸纹（如水粉/干刷叠加或颜色加深），密集叠印时保留独立纸纹层。
    if (b._params.textureApplication === 1 && !b.grainRotationFollow && !b.textureInverted &&
        (b.grainBlendMode === 10 || b.grainBlendMode === 20) && !b.scatterOn &&
        b.textureDepth >= 0.99 && spacing >= 0 && spacing <= 1.5) return 'spray';
    // 递归混色的满深度正片叠底图库颗粒，满流量重复盖印会填平原纹理。
    // 沿用独立层的周期换算；不支持滚动，避免在有方向性的纸纹上套用。
    // 只对无载荷的密集混色笔放宽锥度限制。按 bruMixSettings 的混色门槛，
    // 避免把有载荷的水粉或不混色的铅笔切换到独立层（第293轮实绘）。
    const taperedMixer = b._params.dynamicsLoad === 0 && b.dynamicsLoad === 0 &&
      b.dynamicsMix >= 0.5 && b._params.textureMovement > 0 &&
      b._params.dynamicsPressureOpacityTransfer === 0 && spacing > 0 && spacing <= 2;
    if (b._params.renderingRecursiveMixing && !b._params.renderingMaxTransfer && !b._params.renderingModulatedTransfer &&
        b._params.textureApplication === 0 && b.grainFromLibrary && b.grainBlendMode === 1 && (!b.taperOn || taperedMixer) &&
        !b.textureInverted && !b.grainRotationFollow && !b.textureRotation && !b.scatterOn && !b.wetEdgesOn &&
        b.textureDepth >= 0.99 && b.flowPct === 1 && spacing >= 0 && spacing <= 15) return 'moving';
    if (!(spacing > 0 && spacing <= 10)) return null;
    if (b._params.textureApplication === 0 && b._params.textureMovement === 1 && !b.textureInverted &&
        b.grainBlendMode === 20 && b._rawGrain?.length && b.scatterOn && b.textureScale < 0.1 &&
        b.taperOn && b.flowPct === 1 && spacing < 0.1) return 'fine';
    // 反相图库纸纹仍写原图，反相只交给 BRU 开关。
    if (b.textureInverted) {
      if (b._params.textureApplication === 1 && !b.grainRotationFollow && !b.textureRotation &&
          b.grainBlendMode === 10 && b.grainFromLibrary && b.scatterOn && b.pressureSize &&
          b.taperOn && !b.wetEdgesOn && b.textureDepth === 1 && spacing <= 1) return 'spray';
      return null;
    }
    // 亮底或多印高散布的满深度固定画布喷纹按画布固定，烘进笔尖会随笔印转动或叠黑。
    if (b._params.textureApplication === 1 && !b.grainRotationFollow && b.grainBlendMode === 1 &&
        b.scatterOn && b.scatterCount > 1 && b.pressureSize &&
        b.textureDepth === 1 && b._rawGrain?.length && !(b._params.burntEdgesAmount >= 0.1) &&
        (b.textureBrightness > 0 || b.scatterPct >= 50)) return 'spray';
    if (b._params.textureApplication === 1 && !b.grainRotationFollow && b.grainBlendMode === 20 && b.scatterOn &&
        (b.grainFromLibrary || (b.wetEdgesAmount >= 0.9 && b.scatterCount >= 4))) return 'spray';
    // 极密的细颗粒散布笔若烘进笔尖会叠成实色。
    if (b._params.textureApplication === 0 && b._params.textureMovement === 1 &&
        b._rawGrain?.length && b.grainBlendMode === 1 && b.scatterOn && b.flowPct === 1 &&
        !b.wetEdgesOn && !b.pressureOpacity && b.textureScale < 1 && spacing < 0.1) return 'fine';
    // 普通图库笔保留原有烘焙，完全滚动且每个笔径叠印至少 500 次时例外。
    const rolling = b.grainFromLibrary && b._params.textureMovement === 1 && b.textureScale > 1 && spacing <= 0.2;
    if (b._params.textureApplication === 0 && spacing <= 2 && b.grainBlendMode === 1 &&
        b.flowPct >= 0.5 && !(b.scatterPct > 10) && (rolling || b.grainRotationFollow ||
          b.grainDepthJitter > 0 || b.scatterCount > 1)) return 'moving';
    return null;
  };

  // 只在单笔且纹理参数均可表达时使用独立层。第224轮内嵌双笔和自定义纹理会无墨。
  m.abrGrainLayer = function (b, opts = {}) {
    const p = b._patternPixels, spacing = opts.spacingOverride > 0 ? opts.spacingOverride : b.spacingPct;
    if (opts.fidelity === false || opts.grainBake === false || opts.bruGrainLayer === 'off' || opts.texAssetId || b.texAssetId ||
        b.dualOn || b.dualTip || b.dualSubBrush || b.bruDualEnabled || b.bruDualRefUuid || b._pcLinkedSecondary ||
        b.scatterOn || b.wetEdgesOn || b.bruTextureBlendMode !== undefined || b.bruTexturePerTip !== undefined ||
        typeof b.abrTextureCoverage !== 'boolean' || b.textureBrightness || b.textureContrast ||
        b.textureRotation || b.grainRotationFollow || b.dynamicsControlTextureDepth ||
        !(spacing > 0 && spacing <= m.GRAIN_LAYER_MAX_SPACING) ||
        !(b.textureDepth > 0 && b.textureDepth <= 1 && b.textureScale >= 0.01 && b.textureScale <= 20) ||
        !p || p.mode !== 1 || !(p.w > 0 && p.h > 0 && p.w <= 2048 && p.h <= 2048) ||
        p.data?.length !== p.w * p.h) return false;
    const mode = b.textureBlendMode;
    return mode === 'Mltp' || mode === 'linearBurn' || mode === 'LBrn' || (mode === 'CBrn' && !b.abrTextureCoverage);
  };

  // Photoshop prVr.Mnm and the projected response below are relative
  // to full pressure. Convert once against the final f25 at export time.
  // A caller-supplied BRU minFlowRatio is already an absolute f51 value.
  m.abrFlowFloor = function (b, opts) {
    if (b.source !== 'abr' || b.dynamicsControlFlow !== 2 || b.pressureFlow === false ||
        opts?.pressure === false || (opts?.pressure === undefined && opts?.pressureMode === 'off')) return;
    const floor = b.minFlowRatio !== undefined ? b.minFlowRatio : b.abrMinFlowRatio;
    if (floor === undefined) return 0;
    if (Number.isFinite(floor) && floor >= 0 && floor <= 1) return floor;
  };

  // BRU's shared transfer switch gates f14 and f51. Map one valid
  // flow response to the latter only, leaving the f139 strength neutral.
  // Preserve explicit target edits, native bridges and dual layer layouts.
  m.projectedFlowFloor = function (b, opts) {
    if (!['csp','mtd','gopaint','krita','gdyn'].includes(b.source) ||
        b._bruExtra || b._bruPressure || b._rawBru || b.dualOn || b.dualSubBrush ||
        b.bruDualEnabled || b._gopaintSubUuid || b.bruDualRefUuid ||
        opts?.pressure === false || (opts?.pressure === undefined && opts?.pressureMode === 'off')) return;
    const gain = ir?.flowResponse(b)?.gain;
    if (!(gain > 0 && gain <= 1)) return;
    const manual = b.minFlowRatio, influence = b.bruPressureFlowInfluence;
    if (manual !== undefined) {
      if (Number.isFinite(manual) && manual >= 0 && manual <= 1) return manual;
      return;
    }
    if (influence !== undefined) {
      if (Number.isFinite(influence) && Math.abs(influence) <= 100) return 0;
      return;
    }
    return 1 - gain;
  };

  // A user can keep an edited BRU floor or influence while disabling a
  // previously active independent Flow. Do not treat an untouched native
  // off switch, a Studio brush or a shared BRU gate as that edit.
  m.mutedFlowEdit = function (b, opts = {}) {
    if (!b.pressureOpacity || opts.pressure === false ||
        (!Number.isFinite(b.minFlowRatio) && !Number.isFinite(b.bruPressureFlowInfluence)) ||
        (b.pressureFlow !== false && (b.dynamicsControlFlow == null || b.dynamicsControlFlow === 2)) ||
        !['abr','procreate','krita','csp','mtd','gopaint'].includes(b.source) ||
        b.dualOn || b.dualSubBrush || b.bruDualEnabled || b.bruDualRefUuid || b._gopaintSubUuid ||
        b._pcLinkedSecondary || b._bruExtra || b._bruPressure || b._rawBru) return false;
    const base = b.source === 'gopaint' ? b.gopaintPropBase :
      b.source === 'krita' ? b._rawParsedFlags : b._rawNormalized;
    const original = {...b, pressureFlow:base?.pressureFlow, dynamicsControlFlow:base?.dynamicsControlFlow};
    // Check whether the source had Flow, without restoring its old ceiling
    // to the export when the user also moved the static slider.
    if (b.source === 'csp' || b.source === 'mtd') original.flowPct = b._cspStroke?.flowPct;
    if (b.source === 'abr') original.abrMinFlowRatio = base?.abrMinFlowRatio ?? 0;
    return ir.flowResponse(original)?.gain > 0;
  };

  // Only a separately written Procreate layer has its own f47, f14 and
  // f51. Avoid applying a child's response to a flattened tip, and leave
  // special pair ink corrections and native BRU returns on their own paths.
  function independentPencilLayer(b) {
    const base = b._rawNormalized;
    if (!b._rawArchive?.length || !base || b.dualOn || b._nativeDualFromBru ||
        b._wetOverlayEdgeSub || b._pcScatterFlowApplied || b._pcGlazeOpacityApplied ||
        b._nativeTexFromBru || b._bruTexParams || b._bruFieldSet || b._pcPairInkAdjusted) return false;
    if (b._pcLinkedSecondary) return !b.bruDualEnabled && !b.bruDualRefUuid;
    const child = b.bruDualSubBrush;
    return !!(b.bruDualEnabled && b.bruDualRefUuid && child?._pcLinkedSecondary &&
      child.source === 'procreate' && !child._bruExtra &&
      (b.bruDualRefUuid === child.pkgId || b.bruDualRefUuid === child.bruUuid));
  }

  // Apple Pencil supplies independent response strengths, not BRU
  // endpoints. A disabled Flow must still leave Opacity usable.
  m.pencilTransfer = function (b, opts, match) {
    const p = b._params;
    if (b.source !== 'procreate' || b._bruExtra || b._bruPressure || b._rawBru ||
        (match?.dense === 'spray' && b.wetEdgesOn) || opts.pressure === false || opts.fidelity === false ||
        !Number.isFinite(p?.dynamicsPressureOpacityTransfer)) return;
    const alpha = p.dynamicsPressureOpacity;
    const opacityFloor = b.pressureOpacity && alpha > 0 && alpha <= 1 &&
      Number.isFinite(b.minOpacityRatio) && b.minOpacityRatio === b._rawNormalized?.minOpacityRatio
      ? 1 - alpha * (1 - b.minOpacityRatio) : undefined;
    if (b.dualOn || b.dualSubBrush || b.bruDualEnabled || b.bruDualRefUuid || b._pcLinkedSecondary) {
      if (!independentPencilLayer(b)) return;
      // Keep the other channel live when the user disables Opacity, and
      // keep Flow fixed when only the minimum Opacity was edited.
      if (alpha !== 0 || b.pressureOpacity) {
        if (!(alpha > 0 && alpha <= 1) || (!b.pressureOpacity && !b._rawNormalized?.pressureOpacity) ||
            m.isWetOverlayGlaze(b)) return;
        if (p.dynamicsPressureOpacityTransfer === 0 && b.pressureOpacity &&
            !b.pressureFlow && b.minFlowRatio === undefined && b.bruPressureFlowInfluence === undefined)
          return {gain:0, opacityFloor};
      }
    }
    if (!(p.dynamicsPressureOpacityTransfer > 0 && p.dynamicsPressureOpacityTransfer <= 1)) return;
    return {gain:ir.flowResponse(b)?.gain ?? 0, opacityFloor};
  };

  // 有些散布笔、固定纸纹笔和递归混色笔只让压力控制不透明度。将压力系数折到最小不透明度，
  // 并保持流量恒定，避免同一压力被乘两次。
  m.opacityOnlyFloor = function (b, opts, match, textureBaked) {
    const p = b._params;
    // f47 同时启用两路传递。颗粒烘入笔尖后（往返时可能只剩笔尖），
    // 源端明确关闭流量压感仍要将 f51 置为 100%，避免默认最小流量再乘一次压力。
    const tipOnly = (textureBaked || !b.hasTexture || opts.noTextureBake) &&
      !b._bruPressure && !b._nativeTexFromBru && !b._bruTexParams &&
      !b.dualSubBrush && !b.bruDualEnabled && !b.wetEdgesOn && !b.pressureFlow;
    const recursivePaper = match?.dense && p?.renderingRecursiveMixing && !p.renderingMaxTransfer &&
      !p.renderingModulatedTransfer && b.grainFromLibrary && !b.wetEdgesOn;
    if (b.source !== 'procreate' || b._bruExtra || b.dualOn || b.bruDualRefUuid || b._pcLinkedSecondary ||
        (!tipOnly && !b.scatterOn && !match?.fixedPaperFill && !recursivePaper) ||
        !b.pressureOpacity || opts.pressure === false || opts.fidelity === false ||
        !(p?.dynamicsPressureOpacity > 0 && p.dynamicsPressureOpacity <= 1) ||
        p.dynamicsPressureOpacityTransfer !== 0 || b.minFlowRatio !== undefined ||
        b.bruPressureFlowInfluence !== undefined || !Number.isFinite(b.minOpacityRatio)) return undefined;
    return 1 - p.dynamicsPressureOpacity * (1 - b.minOpacityRatio);
  };

  // A Flow edit cancels the fixed f51 above, but not an untouched
  // Pencil opacity response. Re-evaluate only f14 using the imported
  // Flow settings so all paper, pressure and fidelity guards still apply.
  m.flowEditOpacityFloor = function (b, opts, match, textureBaked) {
    const base = b._rawNormalized;
    if (b.source !== 'procreate' || !base?.pressureOpacity || !b.pressureOpacity ||
        b._params?.dynamicsPressureOpacityTransfer !== 0 || b.opacity !== base.opacity ||
        b.minOpacityRatio !== base.minOpacityRatio || b.dualSubBrush || b.bruDualEnabled ||
        b._rawBru || b._bruPressure || b._nativeTexFromBru || b._bruTexParams ||
        (b.pressureFlow === base.pressureFlow && b.minFlowRatio === base.minFlowRatio &&
          b.bruPressureFlowInfluence === base.bruPressureFlowInfluence)) return;
    return m.opacityOnlyFloor({...b, pressureFlow:base.pressureFlow, minFlowRatio:base.minFlowRatio,
      bruPressureFlowInfluence:base.bruPressureFlowInfluence}, opts, match, textureBaked);
  };

  // 自动间距的高散布喷点在通用 10% 下容易断开，保留手动间距和普通印章。
  function isAutoSpray(b) {
    return b.source === 'procreate' && !b._bruExtra && !b.dualOn && !b.bruDualRefUuid &&
      !b._pcLinkedSecondary && b.spacingPct === 0 && b.scatterOn && b.scatterPct >= 100 &&
      b.sizeJitterPct >= 50 && b.scatterCount > 1;
  }

  // 湿边关闭时近似满墨区的透射损失。仅用于原本会压黑的单笔，保留已标定双笔和低流量。
  m.wetCoreLimit = function (amount) {
    return 1 - Math.abs(Math.sin(4.5) / 4.5) * Math.min(1, amount || 0);
  };
  m.wetInkLimit = function (b, texture, spacing) {
    if (b.source !== 'procreate' || !b._params || b._bruExtra || b.dualOn || b.bruDualRefUuid ||
        b._pcLinkedSecondary || !b.wetEdgesOn || !(b.wetEdgesAmount > 0) ||
        b.opacity !== 1 || b.pressureOpacity || b._params.renderingMaxTransfer) return 1;
    const core = m.wetCoreLimit(b.wetEdgesAmount);
    if (b.scatterOn && b.scatterPct >= 10) return core;
    if (!texture?.gray?.length || b._params.textureApplication !== 0 || b.grainBlendMode !== 1 ||
        b.textureDepth < 0.5 || b.flowPct < 0.4 || spacing > 10) return 1;
    // 密集笔印会反复覆盖烘入形状的暗纹。用调色后的平均透墨量限制饱和区。
    return core * Math.max(0.15, meanTransmission(b, texture));
  };

  // 密集的移动颗粒烘进每枚笔印后，叠印会逐渐填满透明区。
  // 单层高流量散布笔用源纹理平均透墨量限制饱和区，不叠加湿边补偿。
  m.bakedMovingLimit = function (b, texture, opts) {
    if (b.source !== 'procreate' || b._params?.textureApplication !== 0 || b._bruExtra ||
        b.dualOn || b.dualSubBrush || b._pcLinkedSecondary || b.bruDualRefUuid ||
        !b.scatterOn || !(b._rawGrain?.length || (b.grainFromLibrary && b.scatterPct >= 50 && b._grainRgba?.rgba?.length)) ||
        b.textureInverted || opts.fidelity === false ||
        b._params.renderingMaxTransfer || !texture?.gray?.length || texture.w < 128 || texture.h < 128) return 1;
    const spacing = opts.spacingOverride || b.spacingPct;
    // 原始缩放为零时导出已被钳到 1%。密集压感笔的细纹仍会被反复填平。
    const pencil = !b.wetEdgesOn && b.pressureOpacity && b.pressureSize && b.grainBlendMode === 1 &&
      b._params.textureScale === 0 && b.textureScale <= 0.01 && b.flowPct === 1 && spacing <= 1;
    const fineWet = b.wetEdgesOn && b.wetEdgesAmount >= 0.9 && b.grainBlendMode === 19 &&
      b.flowPct > 0.9 && b.textureScale > 0 && b.textureScale < 0.05 && spacing <= 10;
    if ((pencil || fineWet) && b.opacity === 1 && b.textureDepth >= 0.5 && spacing > 0 && m.grainStd(texture) >= 8) {
      return Math.max(0.15, meanTransmission(b, texture));
    }
    const maxSp = b.scatterPct >= 50 ? 8 : 5;
    if (b.wetEdgesOn ||
        b._params.textureMovement !== 1 ||
        b.grainBlendMode !== 1 || b.flowPct !== 1 || b.opacity !== 1 || b.pressureOpacity ||
        !(b.textureDepth >= 0.7 && b.textureScale > 0 && spacing > 0 && spacing <= maxSp)) return 1;
    if (m.grainStd(texture) < 8) return 1;
    return Math.max(0.15, meanTransmission(b, texture));
  };

  function meanTransmission(b, texture) {
    const pixels = texture.gray, stride = Math.max(1, Math.floor(pixels.length / 65536));
    const contrast = 1 + (b.textureContrast || 0) / 100, offset = (b.textureBrightness || 0) / 100;
    let sum = 0, count = 0;
    for (let i = 0; i < pixels.length; i += stride) {
      sum += Math.min(1, Math.max(0, 0.5 + offset + contrast * (pixels[i] / 255 - 0.5)));
      count++;
    }
    return 1 - b.textureDepth * (1 - sum / count);
  }

  // 双层均使用强湿边、低载荷叠加时，保留主笔湿边。已有流量折减负责抑制叠印。
  // 第792轮 84px 曲线与 25/60/100% 定压线的模拟折中，尚未做目标软件标定。
  m.WET_OVERLAY_FLOW = 0.38;
  m.isWetOverlayGlaze = function (b) {
    const p = b._params, sub = b.dualSubBrush;
    return b.source === 'procreate' && !b._bruExtra && !b._nativeDualFromBru &&
      (b.dualOn || (b.bruDualEnabled && b.bruDualRefUuid)) && b.procreateDualBlendMode === 11 &&
      b.wetEdgesOn && b.wetEdgesAmount >= 0.9 && sub?.wetEdgesOn && sub.wetEdgesAmount >= 0.9 &&
      b.pressureOpacity && b.flowPct === 1 && b.opacity === 1 && p?.renderingMaxTransfer && p.renderingModulatedTransfer &&
      p.dynamicsLoad > 0 && p.dynamicsLoad <= 0.15 && p.dynamicsPressureOpacity >= 0.9 &&
      p.dynamicsPressureOpacityTransfer >= 0.9 && b.scatterOn && b.scatterPct >= 10 &&
      b.scatterPct < 40 && b.scatterCount >= 5 && b.spacingPct >= 15 && !p.burntEdgesAmount;
  };

  // 第793轮，软边叠加罩染。保留可信的副尖几何与不透明度，流量只折减一次。
  // 主笔边缘覆盖和流量联合取值来自模拟，不能单独套在其他湿边笔上。
  m.wetOverlayEdge = Object.freeze({gamma:0.40, flow:0.22});
  m.useWetOverlayEdge = function (b, sub, diameter, opts) {
    if (!m.isWetOverlayGlaze(b) || opts?.pressure === false || opts?.tipEdgeGamma != null ||
        b.tipEdgeGamma != null || opts?.spacingOverride > 0 || b.textureDepth > 0.5 ||
        !(sub?._params?.dynamicsLoad > 0) || !Number.isFinite(sub._params.paintSize) || sub.scatterOn || sub.flowPct !== 1 || sub.opacity !== 1 ||
        sub.pressureOpacity || sub._params.dynamicsLoad > 0.15 ||
        m.isProcreateUiPresetSize(sub._params.paintSize) ||
        !(diameter > b.sizePx && diameter <= 1.5 * b.sizePx && diameter <= m.BRU_MAX_SIZE_PX)) return false;
    const rgba = b.tip?.rgba;
    if (!rgba?.length || b.tip.w * b.tip.h * 4 !== rgba.length) return false;
    let soft = 0;
    for (let i = 3; i < rgba.length; i += 4) if (rgba[i] > 0 && rgba[i] < 128) soft++;
    return soft >= rgba.length / 4 * 0.2;
  };

  // 固定纸纹的颜色加深不能直接用正片叠底的同一深度。第366轮实测
  // 正片叠底下透墨率为 1 - depth*(1-gray)。用原图和压力范围估计单次
  // 覆盖，保留完整灰阶图，避免改笔尖或在无实测的情况下猜写 f84 枚举。
  m.fixedBurnPaperDepth = function (b, match, opts = {}) {
    const p = b._params, raw = b._rawNormalized, gray = match?.plain?.gray;
    if (match?.dense !== 'spray' || !match.grainLayer || match.uiDepthOverride !== 1 || !gray?.length ||
        b.source !== 'procreate' || !b.grainFromLibrary || !b.hasTexture || b._bruTexParams || b._nativeTexFromBru ||
        b.bruTextureBlendMode !== undefined || b.scatterOn || b.dualOn || b.dualSubBrush || b.wetEdgesOn ||
        (b.grainBlendMode !== 10 && b.grainBlendMode !== 20) || raw?.grainBlendMode !== b.grainBlendMode ||
        b.textureDepth !== 1 || raw.textureDepth !== 1 || p?.grainDepth !== 1 || p.textureApplication !== 1 ||
        !p.renderingRecursiveMixing || p.renderingMaxTransfer || p.renderingModulatedTransfer ||
        p.dynamicsLoad !== 0 || p.dynamicsMix !== 0 || b.opacity !== 1 || b.flowPct !== 1 ||
        b.textureInverted || b.textureRotation || b.textureContrast || b.textureBrightness || b.grainDepthJitter ||
        b.procreatePressureCurves?.dynamicsPressureOpacityCurve || b.procreatePressureCurves?.dynamicsPressureSizeCurve ||
        opts.noTextureBake || opts.bruGrainLayer === 'off' || opts.minSizeRatio !== undefined ||
        opts.pressureCurve !== undefined || opts.pressureCurves !== undefined) return undefined;
    const floor = m.opacityOnlyFloor(b, opts, match, false), minSize = b.pressureSize ? b.minSizeRatio : 1;
    if (!(floor >= 0 && floor < 1 && minSize >= 0 && minSize <= 1)) return undefined;
    const bins = new Uint32Array(256);
    for (let i = 0; i < gray.length; i++) bins[gray[i]]++;
    if (bins[0] + bins[255] === gray.length) return undefined;
    // 最小二乘拟合 a - depth*a*(1-g) ≈ max(0,1-(1-a)/g)。
    // 取等距压力中点，按线宽加权。每支笔只扫描一次纸纹，后续仅处理直方图。
    let xy = 0, xx = 0;
    for (let i = 0; i < 64; i++) {
      const pressure = (i + 0.5) / 64;
      const a = floor + (1 - floor) * pressure, width = minSize + (1 - minSize) * pressure;
      for (let j = 0; j < 255; j++) {
        if (!bins[j]) continue;
        const g = j / 255, x = a * (1 - g), weight = bins[j] * width;
        const burn = g > 0 ? Math.max(0, 1 - (1 - a) / g) : 0;
        xy += weight * x * (a - burn);
        xx += weight * x * x;
      }
    }
    const depth = xy / xx;
    return depth > 0 && depth < 1 ? depth : undefined;
  };

  m.computeGrainUiDepth = function (brush, match, opts) {
    let uiDepth = Math.max(0, Math.min(1, brush.textureDepth === undefined ? 1 : Number(brush.textureDepth) || 0));
    // 主笔移动纹理已烘焙，副笔纸纹又衰减一次。只限制同为模式 8 的深纹双笔。
    // 第519轮辉石岩，保留纸纹方向，画世界深度 55% → 25%。
    const sub = match && match.fromSubGrain && brush.dualSubBrush;
    if (sub && brush.source === 'procreate' && !brush._bruExtra && !brush._nativeDualFromBru &&
        Number(brush.procreateDualBlendMode) === 0 && Number(brush.grainBlendMode) === 8 &&
        Number(sub.grainBlendMode) === 8 && uiDepth >= 0.9 && Number(sub.textureDepth) >= 0.9 &&
        !(match.uiDepthOverride > 0)) return Math.min(0.25, Number(sub.textureDepth) * 0.25);
    // 主笔深度只参与上面的双深纹标定。独立层来自副笔时，按副笔自身的
    // 深度应用原有纸纹补偿，不能重复使用主笔烘焙深度或其截断值。
    if (sub && Number.isFinite(sub.textureDepth)) uiDepth = Math.max(0, Math.min(1, sub.textureDepth));
    if (match && match.grainLayer && !match.fromSubGrain && m.isProcreateSubtractGrain(brush)) return uiDepth;
    if (match && match.grainLayer) {
      if (match.uiDepthOverride > 0) {
        uiDepth = m.fixedBurnPaperDepth(brush, match, opts) ?? match.uiDepthOverride;
      } else {
        const hiResDeep = !!(brush._params && !brush._bruExtra && !match.fromSubGrain &&
          Number(brush._params.textureApplication) === 1 &&
          match.plain && match.plain.w >= 1024 && Number(brush.textureDepth) >= 0.90);
        /* 高分辨率深纹默认 0.90；被规则表命中的（烧边族 / 单笔）改用 0.55。 */
        const ruleCap = m.grainDepthRuleCap(brush);
        const hiresCap = ruleCap === null ? m.GRAIN_LAYER_HIRES_UI_DEPTH : ruleCap;
        const maxUi = hiResDeep ? hiresCap : m.GRAIN_LAYER_MAX_UI_DEPTH;
        uiDepth = Math.min(maxUi, hiResDeep ? uiDepth * hiresCap : uiDepth * m.GRAIN_LAYER_DEPTH_RATIO);
        uiDepth = Math.round(uiDepth * 10000) / 10000;
      }
    }
    return uiDepth;
  };

  /* ---------- 画世界「间距—落点直径」传递函数（第465轮真机标定） ----------
     机制（_probe/r465-spacing-knee/report.md，MuMu 实例1，3000² 画布，每档 2 遍）：
       同一支笔（f8=2000）只改 spacing：1% → 426、2% → 599、3% → 730、4% → 840、6% → 1021、8% → 1173。
       六个点严格落在 band = 426 × spacing^0.49 上（幂律，指数 0.49 ≈ 1/2）；
       而 f8（924/1600/2000）、笔尖像素（512/924/1024）、f12（MAXWIDTH）都不改变它
       —— 极密间距下画世界按「间距」决定落点直径，名义直径只在上限处生效：
         **渲染直径 = min(0.84 × f8, 426 × √spacing)**。
     所以「转出来变小」的根因是**间距太密**，不是尺寸字段写错；反解 f8 无效（已实测排除）。
     保住直径所需的最小间距： sp ≥ (r × 0.84 × f8 / 426)²，r 为「愿意接受的比例」（默认 0.9）。
     427/599/730/840/1021/1173 这些常数来自真机，不许当魔法数改动；要重标就重跑上面那组扫 spacing。 */
  m.SPACING_KNEE = {
    stampAtOnePercent: 426,   // spacing=1% 时的落点直径（真机，笔尖 512² 的这族）
    exponent: 0.5,            // band ∝ spacing^0.49，取 0.5
    acceptRatio: 0.9,         // 愿意接受「目标直径」的 90%
    capPct: 4                 // 只在 ≤4% 区间内抬（真机 4% 已到 0.84×f8，再高无收益）
  };
  // 小号实心线笔在放大后也要连续。除下列专门处理外沿用原自动间距。
  m.autoLineSpacing = function (brush, fallback, match) {
    if (isAutoSpray(brush)) return 4;
    // 硬圆差值双笔的细轮廓易断裂。只缩小主笔的自动间距，不改副笔步进和标定墨量。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        brush.procreateDualBlendMode === 6 && (brush.dualOn || brush.bruDualEnabled) && brush.dualSubBrush && !brush.scatterOn &&
        brush.shapeFromLibrary && /(?:^|[\\/])Brush-Preset-Hard[.]png$/i.test(brush.bundledShapePath)) return 4;
    // 无散布的满深度固定画布纸纹（水粉/干刷），纸纹在独立画布层，2% 间距保持连续不露圆盘锯齿。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        !brush.dualOn && !brush.scatterOn && !(brush.scatterCount > 1) && brush.hasTexture &&
        brush._params?.textureApplication === 1 && !brush.grainRotationFollow && !brush.textureInverted &&
        (brush.grainBlendMode === 10 || brush.grainBlendMode === 20) && brush.textureDepth >= 0.99) return 2;
    // 已走独立移动/细颗粒纹理层的低散布自动间距笔，纹理在画布层无烘焙糊死风险，按 4% 连续步进。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        !brush.dualOn && !(brush.scatterPct > 5) && !(brush.scatterCount > 1) &&
        match?.grainLayer && (match.dense === 'moving' || match.dense === 'fine')) return 4;
    const blankTex = !brush.hasTexture || (!brush.textureInverted &&
      brush._grainRgba?.rgba?.length && brush._grainRgba.rgba.every(v => v === 255));
    // 无纹理或极浅平滑纸纹（均值>=220、标准差<8）的纯流量压感连续发丝/绘线笔，按 4% 自动步进，避免 1% 叠黑或 10% 断稀。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        !brush.dualOn && !brush.scatterOn && !(brush.scatterCount > 1) && brush.tip &&
        (brush._params?.dynamicsPressureOpacityTransfer || 0) >= 0.9 && !brush.pressureSize && !brush.pressureOpacity) {
      let nearBlank = blankTex;
      if (!nearBlank && !brush.textureInverted && brush._grainRgba?.rgba?.length >= 16) {
        const g = brush._grainRgba.rgba, n = g.length / 4;
        const step = Math.max(1, Math.floor(n / 4096));
        let sum = 0, sum2 = 0, cnt = 0;
        for (let i = 0; i < n; i += step) { const v = g[i * 4]; sum += v; sum2 += v * v; cnt++; }
        const mean = sum / cnt, sd = Math.sqrt(Math.max(0, sum2 / cnt - mean * mean));
        if (mean >= 220 && sd < 8) nearBlank = true;
      }
      if (nearBlank) return 4;
    }
    // 小号实心线笔保持 1% 连续间距（纯白空白纹理含内置 Blank 与 8×8 空白占位）；内置柔边小线笔按 4% 连续步进。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        brush.sizePx > 0 && brush.sizePx <= 16 && !brush.dualOn && !brush.scatterOn &&
        !(brush.scatterCount > 1) && (brush.pressureSize || brush.shapeFromLibrary) && blankTex) {
      const image = brush.tip;
      if (image?.rgba && image.rgba.length === image.w * image.h * 4) {
        let solid = 0, maxA = 0;
        for (let i = 3; i < image.rgba.length; i += 4) {
          const a = image.rgba[i];
          if (a >= 192) solid++;
          if (a > maxA) maxA = a;
        }
        if (solid >= image.w * image.h * 0.25) return 1;
        if (brush.shapeFromLibrary && !brush.pressureSize && maxA >= 96) return 4;
      }
    }
    // 无有效纹理（或极浅纹理 <0.2）的大中号压感绘图笔，自动间距按 2% 保持连续饱满，避免 10% 露珠偏淡。
    if (brush.source === 'procreate' && brush.spacingPct === 0 && !brush._bruExtra &&
        !brush.dualOn && !brush.scatterOn && !(brush.scatterCount > 1) &&
        brush.sizePx > 16 && (brush.pressureSize || brush.pressureOpacity) &&
        (blankTex || (brush.textureDepth || 0) < 0.2)) return 2;
    return fallback;
  };

  /* 保住直径所需的最小间距，不降低原间距。 */
  m.spacingForBrushSize = function (spacingPct, sizePx) {
    const sp = Number(spacingPct);
    const s = Number(sizePx);
    if (!(sp > 0) || !(s > 0)) return spacingPct;
    const k = m.SPACING_KNEE;
    if (sp >= k.capPct) return spacingPct;                    // 上限只限制补偿，不能压低原间距
    const target = k.acceptRatio * 0.84 * s;                 // 想要的落点直径
    const need = Math.pow(target / k.stampAtOnePercent, 1 / k.exponent);
    if (!(need > sp)) return spacingPct;                     // 现有间距已经够
    return Math.max(sp, Math.round(Math.min(k.capPct, need) * 100) / 100);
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
      if (v === undefined || !neutralSource || !match || !match.grainLayer || match.dense) return v;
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
    // 第529轮 F 档只限制过高的正对比度，保留更低的设置和明暗补偿。
    if (match && match.staggeredDots && mappedGrainTone && mappedGrainTone.contrast > 50) return 50;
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
  m.FLOW_RULES = [
    {
      id: 'dense-glitter',
      scope: 'Procreate 原生多数量(cnt>=5)且大间距(>=15%)的双笔或高散布(>=40%)笔刷',
      counterexample: '单数量或低散布笔刷不适用',
      why: '高数量叠印在画世界流量偏浓，按 0.65 折算',
      when: function (b, ctx) {
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          ctx.cnt >= 5 && Number(b.spacingPct) >= 15 && (!!b.dualOn || Number(b.scatterPct || 0) >= 40);
      },
      apply: function (b, ctx) { return b._pcScatterFlowApplied ? ctx.effFlow : reducedInk(ctx.effFlow, ctx.effFlow * 0.65); }
    },
    {
      id: 'multi-count-cloud',
      scope: 'Procreate 原生单笔、cnt>=5、间距 4~15%、调制传输+纹理烘焙、流量 0.15~0.85',
      counterexample: '双笔刷或满流量(>0.85)笔刷不适用',
      why: '同点多数量叠印与单章流量叠加偏深，按 1/cnt 归一',
      when: function (b, ctx) {
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          !b.dualOn && ctx.cnt >= 5 && ctx.spacingPct >= 4 && ctx.spacingPct < 15 &&
          !!b._params.renderingModulatedTransfer && ctx.textureBaked && ctx.effFlow > 0.15 && ctx.effFlow <= 0.85;
      },
      apply: function (b, ctx) { return Math.max(0.08, Math.round((ctx.effFlow / ctx.cnt) * 1000) / 1000); }
    },
    {
      id: 'ultra-dense-light-glaze',
      scope: 'Procreate 浅釉(MaxTransfer+Modulated,!Recursive)、移动颗粒(texApp=0)、depth>=0.99、spacing<=0.5%、size>=30',
      counterexample: '固定画布纹理(texApp=1)或大间距(>0.5%)不适用',
      why: '极密间距逐章叠加会压黑，按 spacingPct×0.2 封顶流量',
      when: function (b, ctx) {
        const srcSp = Number.isFinite(Number(b.spacingPct)) ? Number(b.spacingPct) : ctx.spacingPct;
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          !!b._params.renderingMaxTransfer && !!b._params.renderingModulatedTransfer &&
          !b._params.renderingRecursiveMixing && Number(b._params.textureApplication) === 0 &&
          ctx.textureBaked && srcSp <= 0.5 && ctx.spacingPct <= 5 && ctx.sizePx >= 30 && Number(b.textureDepth) >= 0.99 && ctx.effFlow >= 0.5;
      },
      apply: function (b, ctx) {
        const srcSp = Number.isFinite(Number(b.spacingPct)) ? Number(b.spacingPct) : ctx.spacingPct;
        return Math.max(0.05, Math.min(ctx.effFlow, Math.round(srcSp * 200) / 1000));
      }
    },
    {
      id: 'unsat-grain-bake',
      scope: 'Procreate 非独立纹理层的纹理烘焙笔刷，spacing>=minSpacing、flow<maxSrc、bakeAlphaRatio<trigger',
      counterexample: '走独立纹理层或副笔不适用',
      why: '纹理烘焙削弱单章覆盖率，反补流量维持墨量守恒',
      when: function (b, ctx) {
        return b.source === 'procreate' && !b._bruExtra && !b._pcLinkedSecondary &&
          !!b._params && ctx.textureBaked && !ctx.hasTexLayer &&
          !(b._pcNativeGlazeTransfer && b.flowPct !== b._rawNormalized?.flowPct) &&
          ctx.spacingPct >= m.GRAIN_BAKE_FLOW_MIN_SPACING &&
          ctx.effFlow < m.GRAIN_BAKE_FLOW_MAX_SRC &&
          ctx.bakeRatio > 0 && ctx.bakeRatio < m.GRAIN_BAKE_FLOW_RATIO_TRIGGER;
      },
      apply: function (b, ctx) {
        return Math.min(1, Math.round((ctx.effFlow / Math.max(m.GRAIN_BAKE_FLOW_RATIO_FLOOR, ctx.bakeRatio)) * 1000) / 1000);
      }
    }
  ];

  m.compensateFlowPct = function (brush, spacingPct, sizePx, textureBaked, bruPressure, extra) {
    const baseFlow = brush.flowPct === undefined && bruPressure ? bruPressure.flow : brush.flowPct;
    const ctx = {
      effFlow: baseFlow === undefined ? 1 : baseFlow,
      cnt: Math.max(1, Math.round(Number(brush.scatterCount) || 1)),
      spacingPct: spacingPct,
      sizePx: sizePx,
      textureBaked: !!textureBaked,
      bakeRatio: extra && Number.isFinite(extra.bakeAlphaRatio) ? extra.bakeAlphaRatio : 1,
      hasTexLayer: !!(extra && extra.hasTexLayer)
    };
    for (let i = 0; i < m.FLOW_RULES.length; i++) {
      const rule = m.FLOW_RULES[i];
      if (rule.when(brush, ctx)) return rule.apply(brush, ctx);
    }
    return baseFlow;
  };

  // The 5% floor limits reduction. It must never create or increase ink.
  function reducedInk(value, scaled) {
    return Math.min(value, Math.max(0.05, scaled));
  }

  function lowLoadGlaze(value) {
    return reducedInk(value, value * 0.65);
  }

  m.OPACITY_RULES = [
    {
      id: 'low-load-glaze',
      scope: 'Procreate 调制传输+低载荷(<=0.15)+压力不透明度(>0.1)且非独立纹理层',
      counterexample: '独立纹理层笔刷由 dense-light-glaze-grain 单独处理',
      why: '低载荷浅釉在画世界按满不透明直出偏深，×0.65',
      when: function (b, match) {
        const p = b._params || {};
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          !!p.renderingModulatedTransfer && Number(p.dynamicsLoad) > 0 &&
          Number(p.dynamicsLoad) <= 0.15 && Number(p.dynamicsPressureOpacity) > 0.1 &&
          !(match && match.grainLayer);
      },
      apply: function (b, baseOp) { return b._pcGlazeOpacityApplied || b._pcNativeGlazeTransfer ? baseOp : lowLoadGlaze(baseOp); }
    },
    {
      id: 'dense-light-glaze-grain',
      scope: 'Procreate 浅釉+独立纹理层+极低间距(<=1%)+低载荷(<=0.20)+压力不透明度(>0.1)',
      counterexample: '间距 >1% 或递归混色笔刷不适用',
      why: '极密浅釉逐章累加偏黑，按载荷与压力不透明度连续折算',
      when: function (b, match) {
        const p = b._params || {};
        const sp = Number(b.spacingPct);
        return b.source === 'procreate' && !b._bruExtra && !!b._params && !!(match && match.grainLayer) &&
          !!p.renderingMaxTransfer && !!p.renderingModulatedTransfer && !p.renderingRecursiveMixing &&
          sp > 0 && sp <= 1.0 && Number(p.dynamicsLoad) > 0 && Number(p.dynamicsLoad) <= 0.20 &&
          Number(p.dynamicsPressureOpacity) > 0.1;
      },
      apply: function (b, baseOp) {
        const p = b._params || {};
        const dynLoad = Number(p.dynamicsLoad) || 0, pOp = Number(p.dynamicsPressureOpacity) || 0;
        const glazeScale = Math.max(0.45, Math.min(0.82, 1 - 0.95 * pOp * (1 - dynLoad)));
        return reducedInk(baseOp, Math.round(baseOp * glazeScale * 1000) / 1000);
      }
    },
    {
      id: 'add-overlay-wash',
      scope: 'Procreate 相加混合(blendMode=3)+Overlay 双笔(11)且 baseOp>0.7',
      counterexample: '非相加主混合或非 Overlay 副笔不适用',
      why: '浅底相加薄罩染在画世界按 1.0 直出偏深，×0.55',
      when: function (b) {
        const p = b._params || {};
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          Number(p.blendMode) === 3 && !!b.dualOn && Number(b.procreateDualBlendMode) === 11;
      },
      apply: function (b, baseOp) { return baseOp > 0.7 ? Math.max(0.05, Math.round(baseOp * 0.55 * 1000) / 1000) : baseOp; }
    },
    {
      id: 'hollow-difference-sub',
      scope: 'Procreate 差值双笔(dualBlend=6)且副笔不透明度>=0.4、baseOp>0.6',
      counterexample: '副笔不透明度 <0.4 或非差值双笔不适用',
      why: '差值镂空减墨在画世界细线上不降整笔透明度，按副笔不透明度折算',
      when: function (b) {
        const hollowSub = b.dualSubBrush || b.bruDualSubBrush;
        const subOp = hollowSub && hollowSub.opacity !== undefined ? Number(hollowSub.opacity) : 1;
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          (b.dualOn || b.bruDualEnabled) && Number(b.procreateDualBlendMode) === 6 && !!hollowSub && subOp >= 0.4;
      },
      apply: function (b, baseOp) {
        const hollowSub = b.dualSubBrush || b.bruDualSubBrush;
        const subOp = hollowSub && hollowSub.opacity !== undefined ? Number(hollowSub.opacity) : 1;
        // 满流量的宽副笔与细副笔挖空不同。两层实心区已在差值混合时抵消，
        // 再按副笔透明度减墨会把剩余细边减半。仅限无散布的硬圆自动间距。
        if (b.spacingPct === 0 && b.shapeFromLibrary && !b.scatterOn &&
            /(?:^|[\\/])Brush-Preset-Hard[.]png$/i.test(b.bundledShapePath) &&
            b.flowPct === 1 && hollowSub.flowPct === 1 && subOp === 1 &&
            b.sizePx > 0 && hollowSub.sizePx >= b.sizePx && !hollowSub.scatterOn) return baseOp;
        /* 【第512轮真机标定】MuMu 3000px 实绘：原 0.75 系数使 op=0.467→灰 216.9（iPad 165.0，Δ+51.9 过淡），
           op=1.0→灰 62.6（Δ-102.4 过黑）；按两点实绘线性标定为 0.50（op≈0.645）。 */
        return baseOp > 0.6 ? Math.max(0.25, Math.round(baseOp * Math.max(0.35, 1 - subOp * 0.50) * 1000) / 1000) : baseOp;
      }
    },
    {
      id: 'dark-paper-cap',
      scope: 'Procreate 固定画布正片叠底暗纸纹(texApp=1,grainBlend=1,depth>=0.99,gMean<120)+极低间距(<=1.5%)+满流量',
      counterexample: '非正片叠底(grainBlend!=1，如网点族=7)或浅纸纹(gMean>=120)不适用',
      why: '暗纸纹逐章叠印易压成死黑，按纸纹均值封顶不透明度',
      when: function (b, match) {
        const p = b._params || {};
        const sp = Number(b.spacingPct);
        const effFlowOp = b.flowPct === undefined ? 1 : Number(b.flowPct);
        return b.source === 'procreate' && !b._bruExtra && !!b._params && !b.bruDualRefUuid &&
          !!(match && match.grainLayer && match.plain && match.plain.gray && match.plain.gray.length) &&
          Number(p.textureApplication) === 1 && Number(b.grainBlendMode) === 1 &&
          Number(b.textureDepth) >= 0.99 && sp > 0 && sp <= 1.5 && effFlowOp >= 0.95;
      },
      apply: function (b, baseOp, match) {
        if (baseOp < 0.95 || match.fixedPaperFill) return baseOp;
        const g = match.plain.gray, n = g.length, step = Math.max(1, Math.floor(n / 65536));
        let s = 0, k = 0;
        for (let i = 0; i < n; i += step) { s += g[i]; k++; }
        const gMean = k > 0 ? s / k : 255;
        if (gMean >= 120) return baseOp;
        return Math.max(0.55, Math.min(0.75, Math.round((gMean / 255 + 0.28) * 1000) / 1000));
      }
    },
    {
      id: 'recursive-multi-count',
      scope: 'Procreate 递归混色+高数量(cnt>=8)+中低不透明度(0.1~0.75)',
      counterexample: '单数量或高不透明度(>=0.75)笔刷不适用',
      why: '同点多次叠印累积在画世界被整笔封顶偏淡，按 1-(1-op)^2 补偿',
      when: function (b) {
        const p = b._params || {};
        return b.source === 'procreate' && !b._bruExtra && !!b._params &&
          !!p.renderingRecursiveMixing && Math.round(Number(b.scatterCount) || 1) >= 8;
      },
      apply: function (b, baseOp) {
        return (baseOp > 0.1 && baseOp < 0.75)
          ? Math.min(0.88, Math.round((1 - Math.pow(1 - baseOp, 2)) * 1000) / 1000)
          : baseOp;
      }
    }
  ];

  m.compensateOpacity = function (brush, baseOp, match) {
    if (brush && brush._bakeDepthCap && baseOp > 0 && baseOp < 1) baseOp = 1;
    for (let i = 0; i < m.OPACITY_RULES.length; i++) {
      const rule = m.OPACITY_RULES[i];
      if (rule.when(brush, match, baseOp)) return rule.apply(brush, baseOp, match);
    }
    return baseOp;
  };

  /* ---------- Procreate 内置笔尖识别与默认尺寸判定（统一单一事实源） ---------- */
  m.PROCREATE_SIZE_UI_PRESETS = [0.24, 0.5, 1.0];
  m.PROCREATE_SIZE_UI_PRESET_TOL = 0.015;
  m.isProcreateUiPresetSize = function (v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return false;
    for (let i = 0; i < m.PROCREATE_SIZE_UI_PRESETS.length; i++) {
      if (Math.abs(n - m.PROCREATE_SIZE_UI_PRESETS[i]) <= m.PROCREATE_SIZE_UI_PRESET_TOL) return true;
    }
    return false;
  };

  function bundledShapeStr(brushOrPath) {
    if (typeof brushOrPath === 'string') return brushOrPath;
    return String((brushOrPath && brushOrPath.bundledShapePath) || '');
  }
  m.isBlankSquareBundledShape = function (brushOrPath) {
    const bsp = bundledShapeStr(brushOrPath).toLowerCase();
    return bsp === 'brush-preset-blank.png' || bsp.endsWith('/brush-preset-blank.png');
  };
  m.isFlatInkBundledShape = function (brushOrPath) {
    return /flat[-_ ]?ink/i.test(bundledShapeStr(brushOrPath));
  };

  m.DUAL_PAIR_RULES = [
    {
      id: 'sync-stale-sub-size',
      scope: 'Procreate <=500px 非镂空组合笔，副笔大于主笔或停留在 UI 默认档(0.24/0.5/1.0)',
      counterexample: '镂空双笔(6/7)或 >500px 超大组合笔不适用',
      why: '对齐 Sub01 残留的合并前默认尺寸到主笔尺寸',
      when: function (c) {
        return c.isNativeProDual && !c.subSizeEdited && !c.isHollowDual && c.mainSize > 0 && c.mainSize <= 500 &&
          (c.rawSubSize > c.mainSize || (c.subHasStaleDefaultPSz && c.mainSpacing > 0));
      },
      apply: function (c, out) {
        out.subSize = c.preciseSize ? c.mainSize : Math.max(1, Math.round(c.mainSize));
        out.sizeSynced = true;
      }
    },
    {
      id: 'scale-large-stale-sub-size',
      scope: '>500px 非镂空离散外围副笔，停留在默认 paintSize 且不足主笔一半',
      counterexample: '非离散副笔或 <=500px 笔刷不适用',
      why: '按主副 maxSize 比对齐超大组合笔的副笔滑块位置',
      when: function (c) {
        return !c.subSizeEdited && !c.isHollowDual && c.isDiscreteOuterSub && c.mainSize > 500 &&
          c.subHasStaleDefaultPSz && c.rawSubSize < c.mainSize * 0.5 &&
          c.subMaxSize > 0 && c.mainMaxSize > 0;
      },
      apply: function (c, out) {
        const size = c.mainSize * (c.subMaxSize / c.mainMaxSize);
        out.subSize = c.preciseSize ? size : Math.max(1, Math.min(m.BRU_MAX_SIZE_PX, Math.round(size)));
        out.sizeSynced = true;
      }
    },
    {
      id: 'clip-sub-scatter',
      scope: '无散布主笔(scatterPct<2%)配非星点(blend!=7,9)副笔',
      counterexample: '星点/高闪副笔(7/9)或主笔本身带散布(>=2%)不适用',
      why: '防止画世界副笔散布触发 K_hsj(cnt) 爆宽，归零副笔散布',
      when: function (c) {
        return c.isNativeProDual && !c.isSparkleSub && (!c.brush.scatterOn || (c.brush.scatterPct || 0) < 2);
      },
      apply: function (c, out) { out.clipSubScatter = true; }
    },
    {
      id: 'inherit-pressure-secondary-color',
      scope: '主笔开启压力副色(>0.001)的非镂空、非离散外围组合笔',
      counterexample: '镂空/离散外围副笔或副笔已自带压力副色不适用',
      why: 'Sub01 无颜色动态面板，继承主笔压力副色避免外圈纯黑毛边',
      when: function (c) {
        return c.isNativeProDual && !c.isHollowDual && !c.isDiscreteOuterSub &&
          Number.isFinite(c.mainSecPressure) && c.mainSecPressure > 0.001 &&
          !(Number.isFinite(c.subSecPressure) && c.subSecPressure > 0.001);
      },
      apply: function (c, out) { out.inheritedSecPressure = Math.min(1, c.mainSecPressure); }
    },
    {
      id: 'dense-hard-mix-pair',
      scope: '移动实色混合主笔与移动副笔叠加，极密点距且主笔低流量',
      counterexample: '固定网点、无压感不透明度、关闭流量和原生画世界往返不参与',
      why: '第519轮流光纱实绘，保留颗粒极性，有限补偿主笔流量',
      when: function (c) {
        return c.isNativeProDual && m.isProcreateSubtractGrain(c.brush) &&
          Number(c.brush.procreateDualBlendMode) === 0 && Number(c.p.textureApplication) === 0 &&
          c.sub.hasTexture && Number(c.sp.textureApplication) === 0 && c.p.renderingModulatedTransfer &&
          Number(c.p.dynamicsPressureOpacity) > 0 && c.mainSpacing > 0 && c.mainSpacing <= 0.5 &&
          c.priFlowBase > 0 && c.priFlowBase < 0.4;
      },
      apply: function (c, out) {
        out.priFlow = Math.min(0.4, c.priFlowBase * 2);
        // 双层都带压力副色时，满触控下画世界几乎用副色填满笔芯。
        if (c.mainSecPressure > 0 && c.subSecPressure > 0 && !c.brush.textureInverted &&
            Number(c.sub.grainBlendMode) === 1) out.priSecondaryLimit = 0.32;
      }
    },
    {
      id: 'inverted-dense-color-pair',
      scope: '零点距反相深纹主笔，正片叠底散布副笔，双层满压力副色',
      counterexample: '单笔、非反相、未提供点距或已有画世界参数时保留原值',
      why: '第522轮同色触控实绘，保留原颗粒方向，限制笔芯副色占比',
      when: function (c) {
        return c.isNativeProDual && !c.brush._bruExtra && c.brush.procreateDualBlendMode === 0 &&
          c.brush.spacingPct === 0 && c.brush.hasTexture && c.brush.textureInverted &&
          c.brush.grainBlendMode === 10 && c.brush.textureDepth >= 0.99 &&
          c.sub.hasTexture && c.sub.grainBlendMode === 1 && c.sub.scatterOn && c.sub.scatterCount > 1 &&
          c.mainSecPressure === 1 && c.subSecPressure === 1;
      },
      apply: function (c, out) { out.priSecondaryLimit = 0.68; }
    },
    {
      id: 'dense-secondary-color-glaze',
      scope: '低载荷、极密移动颗粒、满压力副色的浅釉组合笔',
      counterexample: '保留显式低不透明度、压力不透明度和独立纸纹的原设置',
      why: '主副笔密集叠印使浅釉偏黑，限制主笔不透明度。第519轮序章横线灰阶 135 → 166，原生 169。',
      when: function (c) {
        return c.isNativeProDual && !c.brush._bruExtra && Number(c.brush.procreateDualBlendMode) === 28 &&
          c.p.renderingModulatedTransfer && !c.p.renderingMaxTransfer && c.mainLoad > 0 && c.mainLoad <= 0.15 &&
          c.mainSpacing > 0 && c.mainSpacing <= 0.5 && c.mainSecPressure === 1 &&
          Number(c.p.dynamicsPressureOpacity) === 0 && c.priOpacityBase === 1 && c.priFlowBase === 1 &&
          c.brush.hasTexture && c.sub.hasTexture && Number(c.p.textureApplication) === 0 && Number(c.sp.textureApplication) === 0;
      },
      apply: function (c, out) { out.priOpacity = 0.85; }
    },
    {
      id: 'low-load-glaze-pair',
      scope: '调制传输+低载荷(<=0.15)+压力不透明度(>0.1)组合笔',
      counterexample: '高载荷(>0.15)或无压力不透明度不适用',
      why: '低载荷浅釉双笔副笔同步按 0.65 折算不透明度与流量',
      when: function (c) {
        return c.isNativeProDual && !!c.p.renderingModulatedTransfer &&
          c.mainLoad > 0 && c.mainLoad <= 0.15 && Number(c.p.dynamicsPressureOpacity) > 0.1;
      },
      apply: function (c, out) {
        out.secOpacity = lowLoadGlaze(c.secOpacityBase);
        out.secFlow = lowLoadGlaze(c.secFlowBase);
      }
    },
    {
      id: 'linear-burn-synth-main',
      scope: '线性加深(8)组合笔、主笔缺位图(回退实心圆头)且载荷<0.85',
      counterexample: '有位图主笔(含图库补回后)或满载荷(>=0.85)不适用',
      why: '回退实心圆头满流量叠加会糊死干擦副笔，按载荷折算主副流量',
      when: function (c) {
        return c.isNativeProDual && Number(c.brush.procreateDualBlendMode) === 8 &&
          !(c.brush.tip && c.brush.tip.rgba) && c.mainLoad > 0 && c.mainLoad < 0.85;
      },
      apply: function (c, out) {
        // 合成圆头仅需减墨。原来的下限用于限制减幅，不能让 1% 反升到 20%～40%。
        function reduceInk(value, scale, floor) {
          return Math.min(value, Math.max(floor, Math.round(value * scale * 1000) / 1000));
        }
        out.secOpacity = reduceInk(c.secOpacityBase, 0.88, 0.25);
        out.secFlow = reduceInk(c.secFlowBase, Math.min(0.65, (c.subLoad > 0 ? c.subLoad : 0.5) * 1.1), 0.2);
        out.priOpacity = reduceInk(c.priOpacityBase, 0.90, 0.4);
        out.priFlow = reduceInk(c.priFlowBase, Math.min(0.6, c.mainLoad * 0.8), 0.2);
      }
    },
    {
      id: 'dense-main-discrete-sub-opacity',
      scope: '密集主笔(spacing<10%)+离散多数量副笔(cnt>=4,spacing>=15,scatter>=25)',
      counterexample: '已命中低载荷浅釉或线性加深折算时不重复压低',
      why: '防离散多数量副笔满不透明叠印过曝，星点×0.65/其余×0.45',
      when: function (c) {
        return c.isDiscreteOuterSub && Math.round(Number(c.sub.scatterCount) || 1) >= 4 &&
          c.mainSpacing > 0 && c.mainSpacing < 10;
      },
      apply: function (c, out) {
        if (out.matched.indexOf('low-load-glaze-pair') >= 0 || out.matched.indexOf('linear-burn-synth-main') >= 0) return;
        out.secOpacity = reducedInk(c.secOpacityBase, Math.round(c.secOpacityBase * (c.isSparkleSub ? 0.65 : 0.45) * 1000) / 1000);
      }
    },
    {
      id: 'dense-glitter-sub-flow',
      scope: '高数量闪片主笔(cnt>=5,spacing>=15%)组合笔',
      counterexample: '已命中低载荷浅釉或线性加深折算时不重复折算',
      why: '防高数量闪片副笔叠印过曝，流量×0.65',
      when: function (c) {
        return c.isNativeProDual && Math.round(Number(c.brush.scatterCount) || 1) >= 5 && c.mainSpacing >= 15;
      },
      apply: function (c, out) {
        if (out.matched.indexOf('low-load-glaze-pair') >= 0 || out.matched.indexOf('linear-burn-synth-main') >= 0) return;
        out.secFlow = reducedInk(c.secFlowBase, c.secFlowBase * 0.65);
        out.scatterFlowApplied = true;
      }
    }
  ];

  m.computeDualPairAdjustments = function (brush, info, sub) {
    info = info || {};
    sub = sub || {};
    const p = (brush && brush._params) || {};
    const sp = (sub && sub._params) || {};
    const isNativeProDual = !!(brush && brush.source === 'procreate' && !brush._nativeDualFromBru &&
      brush._params && sub && sub._params);
    // Native Procreate slider values and BRU f8 both support fractional pixels.
    // Round/clamp neither layer before the common export scale. A deliberately
    // resized child is no longer a stale preset, even if larger than the parent.
    const preciseSize = isNativeProDual && !brush._bruExtra && !sub._bruExtra &&
      Number.isFinite(sub._rawNormalized?.sizePx) && Number.isFinite(info.diameter) && info.diameter > 0;
    const rawSubSize = preciseSize ? info.diameter : Math.max(1, Math.round(info.diameter || (brush && brush.sizePx) || 100));
    const subPSz = Number(sp.paintSize);
    const ctx = {
      brush: brush || {},
      info: info,
      sub: sub,
      p: p,
      sp: sp,
      isNativeProDual: isNativeProDual,
      preciseSize,
      subSizeEdited: preciseSize && info.diameter !== sub._rawNormalized.sizePx,
      rawSubSize: rawSubSize,
      mainSize: Number(brush && brush.sizePx) || 0,
      mainSpacing: Number(brush && brush.spacingPct) || 0,
      mainMaxSize: Number(p.maxSize) || 0,
      subMaxSize: Number(sp.maxSize) || 0,
      subHasStaleDefaultPSz: m.isProcreateUiPresetSize(subPSz),
      isHollowDual: !!(brush && (brush.procreateDualBlendMode === 6 || brush.procreateDualBlendMode === 7 ||
        brush.dualBlendMode === 'difference' || brush.dualBlendMode === 'subtract')),
      isDiscreteOuterSub: isNativeProDual && Number(sub.spacingPct || 0) >= 15 && Number(sub.scatterPct || 0) >= 25,
      isSparkleSub: isNativeProDual && (Number(brush.procreateDualBlendMode) === 7 || Number(brush.procreateDualBlendMode) === 9),
      mainLoad: isNativeProDual ? Number(p.dynamicsLoad) : 0,
      subLoad: isNativeProDual ? Number(sp.dynamicsLoad) : 0,
      mainSecPressure: isNativeProDual ? Number(p.dynamicsPressureSecondaryColor) : 0,
      subSecPressure: isNativeProDual ? Number(sp.dynamicsPressureSecondaryColor) : 0,
      priOpacityBase: brush && brush.opacity !== undefined ? brush.opacity : 1,
      priFlowBase: brush && brush.flowPct !== undefined ? brush.flowPct : 1,
      secOpacityBase: info.opacity ?? sub.opacity ?? 1,
      secFlowBase: sub.flowPct === undefined ? 1 : sub.flowPct
    };
    const out = {
      subSize: rawSubSize,
      sizeSynced: false,
      clipSubScatter: false,
      inheritedSecPressure: undefined,
      secOpacity: ctx.secOpacityBase,
      secFlow: sub.flowPct,
      priOpacity: undefined,
      priFlow: undefined,
      matched: []
    };
    for (let i = 0; i < m.DUAL_PAIR_RULES.length; i++) {
      const rule = m.DUAL_PAIR_RULES[i];
      if (rule.when(ctx)) {
        rule.apply(ctx, out);
        out.matched.push(rule.id);
      }
    }
    return out;
  };

  /* ---------- 淡入淡出默认护栏 f134（第356轮）与方形笔触 f41（第289/350/467轮） ---------- */
  m.defaultFadeInOut = function (brush) {
    if (brush.bruFadeInOut !== undefined) return brush.bruFadeInOut;
    return (brush.source === 'procreate' && !brush._bruExtra && brush._params && !brush.taperOn) ? false : undefined;
  };

  m.inferSquareTip = function (brush, opts, isBinarySquareTip) {
    if (brush.bruSquareTip !== undefined) return !!brush.bruSquareTip;
    if (brush.source === 'bru' || (opts && opts.fidelity === false)) return false;
    const hardRect = !brush.tip && brush.maskType === 'rect' &&
      (brush.hardness === undefined || brush.hardness >= 0.99);
    return isBinarySquareTip(brush.tip) || m.isBlankSquareBundledShape(brush) || hardRect;
  };

  /* ---------- 纹理统计、低方差拉伸、无缝程序化纸纹与颗粒层路由 ---------- */
  m.grainStd = function (plain, full = false) {
    if (!plain || !(plain.w >= 64) || !(plain.h >= 64) || !plain.gray) return 0;
    const g = plain.gray, n = g.length, step = full ? 1 : Math.max(1, Math.floor(n / 65536));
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

  m.BURNT_EDGE_BORDER_MAP = Object.freeze({
    8: Object.freeze({ blend: 14, name: 'LINEAR_BURN', scope: 'Procreate linearBurn 焦边（>=40%）-> 画世界 f95=14 线性加深混边', counterexample: '无纹理单笔走双笔黑框套壳；overlay/colorDodge 及大覆盖干画笔不适用' }),
    10: Object.freeze({ blend: 5, name: 'COLOR_BURN', scope: 'Procreate colorBurn 焦边（>=40%）-> 画世界 f95=5 颜色加深混边', counterexample: '无纹理单笔走双笔黑框套壳；overlay/colorDodge 及大覆盖干画笔不适用' })
  });

  m.resolveBurntEdgeBorder = function (brush, opts, textureMatch) {
    if (!brush || brush.source !== 'procreate' || brush._bruExtra) return null;
    if (opts && (opts.fidelity === false || opts.burntOutline === 'off')) return null;
    if (brush.borderOn !== undefined || brush.borderBlend !== undefined ||
        brush.borderBrightness !== undefined || brush.borderStrength !== undefined) return null;
    if (Number(brush.hollowPct) > 0) return null;
    const p = brush._params || {};
    const burnt = Number(p.burntEdgesAmount !== undefined ? p.burntEdgesAmount : brush.burntEdgesAmount);
    if (!(burnt >= 0.4)) return null;
    const rawMode = p.burntEdgesBlendModeExtended !== undefined ? p.burntEdgesBlendModeExtended :
      (p.burntEdgesBlendMode !== undefined ? p.burntEdgesBlendMode :
        (brush.burntEdgesBlendModeExtended !== undefined ? brush.burntEdgesBlendModeExtended : brush.burntEdgesBlendMode));
    const entry = m.BURNT_EDGE_BORDER_MAP[Number(rawMode)];
    if (!entry) return null;
    // R511: on dense wet strokes with an independent multiply grain, the
    // native burn modes also darken the interior of the stroke. Preserve the
    // watercolor coverage and leave the equivalent border settings editable.
    const spacing = Number(brush.spacingPct);
    const denseWetPaper = textureMatch && textureMatch.grainLayer && !textureMatch.fromSubGrain &&
      Number(brush.grainBlendMode) === 1 && Number(brush.textureDepth) >= 0.99 &&
      Number(p.wetEdgesAmount) > 0 && spacing > 0 && spacing <= 1.5;
    return {
      on: !denseWetPaper,
      blend: entry.blend,
      brightness: Math.round(Math.max(20, Math.min(100, burnt * 100))),
      strength: 100
    };
  };

  m.curveToInfluencePct = function (pts) {
    if (!Array.isArray(pts) || pts.length < 2) return undefined;
    const clean = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
      const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
      if (!isFinite(x) || !isFinite(y)) return undefined;
      clean.push([Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))]);
    }
    clean.sort(function (a, b) { return a[0] - b[0]; });
    let area = 0;
    if (clean[0][0] > 0) area += clean[0][0] * clean[0][1];
    for (let i = 1; i < clean.length; i++) {
      area += (clean[i][0] - clean[i - 1][0]) * (clean[i][1] + clean[i - 1][1]) * 0.5;
    }
    if (clean[clean.length - 1][0] < 1) area += (1 - clean[clean.length - 1][0]) * clean[clean.length - 1][1];
    if (area >= 0.47) return undefined;
    return Math.max(-100, Math.min(100, Math.round(100 - (0.5 - area) * 400)));
  };

  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = m;
  else root.BC = Object.assign(root.BC || {}, { modelHsjpro: m });
})(typeof globalThis !== 'undefined' ? globalThis : this);
