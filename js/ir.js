/* BrushConv IR（中间值）—— Phase 1 影子层（browser + node）
 *
 * 规范见 docs/IR_规范.md。这一层**只装物理量**：单位、量程、中性写死；
 * 任何「某个 App 会怎么歪」的补偿系数都不许进来（那是 core/models/<target>.js 的事）。
 *
 * 部分单位和物理量换算已由生产读写器共享。test/ir_shadow_test.js 比对仍有两处
 * 实现的路径。测试能发现实现漂移，物理尺度另用实绘标定。
 */
(/** @param {any} root */ function (root) {
  'use strict';

  /** @type {import('./types').BrushConvIR} */
  const ir = /** @type {any} */ ({});

  /* ---------- 画世界的硬边界（与 convert.js 同值，改一处必须改两处，影子测试会拦） ---------- */
  ir.BRU_MIN_SPACING_PCT = 0.1;   // 间距下限，低于它按 0.1% 写（第351轮真机：界面最小显示 1%）
  ir.BRU_AUTO_SPACING_PCT = 10;   // 源 spacing = 0（Procreate 的「自动间距」）按 10% 写
  ir.BRU_MAX_SPACING_PCT = 1000;

  /* ---------- 中性值与量程（§1） ---------- */
  ir.NEUTRAL = {
    brightness: 51,   // f35：0..100，51 中性，越大越深（第362轮三点真机）
    contrast: 0,      // f33：-100..100，0 中性（第355轮）
    textureDepth: 0   // 界面深度：0 = 无纹理
  };
  ir.RANGE = {
    angle: [0, 360],          // 360 ≡ 0，但**不许擅自折成 0**（原生 BRU 存在 360，第351轮踩过）
    spacing: [0, 1000],
    scatter: [0, 1000],
    scatterCount: [1, 16],
    roundness: [0, 100],
    unit: [0, 1],             // opacity / flow / minRatio / secondaryAmount
    brightness: [-100, 100],
    contrast: [-200, 100],    // BRU 源历史上有 < -100 的绝对值
    textureDepth: [0, 1]
  };

  /** @param {any} sub */
  function staticBruSecondary(sub) {
    return sub?.source === 'bru' && sub.flowPct === 1 &&
      sub._rawState?.pressureOpacity === false && sub.pressureOpacity === false &&
      sub.pressureFlow === undefined && !sub.dynamicsControlOpacity && !sub.dynamicsControlFlow &&
      (!sub.pressureSize || sub.minSizeRatio === 1);
  }

  // Native BRU f47 enables both ranges. The full f14 endpoint distinguishes
  // flow-only brushes from brushes with a separate opacity response.
  // A zero gain is a known constant. Leave signed curves and bridges alone.
  /** @param {any} b @param {'primary'} [layer] @returns {{gain:number, flowOnly:boolean} | undefined} */
  ir.bruFlowTransfer = function (b, layer) {
    if (b?.source !== 'bru' || !b._rawMeta || b._rawState?.pressureOpacity !== true ||
        (!b.pressureOpacity && b.pressureFlow !== true) || b.dynamicsControlOpacity != null ||
        b._pcScalar || b._pcScalarRestore ||
        b._rawArchive || b._nativeArchiveBackup || b._nativeArchiveRestore ||
        b._procreateDualBridge || b._procreateDualBridgeInvalid || b._carriedProcreateGrain ||
        b.dynamicsGlazedFlow !== undefined) return;
    const amount = b.flowPct, low = b.minFlowRatio, pct = b.bruPressureFlowInfluence;
    const enabled = b.pressureFlow !== false && (b.dynamicsControlFlow == null || b.dynamicsControlFlow === 2);
    if (!Number.isFinite(amount) || amount < 0 || amount > 1 ||
        !Number.isFinite(low) || low < 0 || low > 1 ||
        !Number.isFinite(pct) || pct < -100 || pct > 100 || (enabled && pct < 0)) return;
    // The imported switch establishes the shared control. The current
    // slider decides which range remains after a user edit.
    const flowOnly = b.minOpacityRatio === 1;
    // f51 is an absolute endpoint. Apply f139 once to the available range.
    const gain = enabled && low < amount ? (1 - low / amount) * pct / 100 : 0;
    if (layer !== 'primary' && (b.dualOn || b.dualSubBrush || b.bruDualRefUuid)) {
      const sub = b.dualSubBrush;
      if (b.bruVersion !== 8 || !b.dualOn || !b.bruDualEnabled || !b.dualBrush?.enabled ||
          !b.bruDualRefUuid || sub?.source !== 'bru' || sub.pkgId !== b.bruDualRefUuid ||
          b._rawState.bruDualRefUuid !== b.bruDualRefUuid) return;
      // A full-opacity primary has only one active pressure axis. Keep
      // that axis at 100% flow too. Below 100% and at 100% use the same
      // endpoint formula. A second active opacity response needs a static
      // child. Full-flow Color Burn with both responses has its own check
      // for the linked texture and calibrated blend in bruLinkedTransfer.
      if (!flowOnly && gain > 0 &&
          (!staticBruSecondary(sub) ||
           (amount === 1 && b.dualBlendMode === 'colorBurn' &&
            b.bruTextureBlendMode === 14 && b.bruDualBlendMode === 3))) return;
    }
    return {gain, flowOnly};
  };

  // A stationary, full-size hard-mix mask makes the primary's two-axis
  // spread visible. PS describes the complete span; Krita 5.3 projects
  // its ScatterValue to each side of the stroke. Keep the two conversion
  // directions together and leave dynamic and multi-stamp masks alone.
  ir.directionalMaskScatter = function (b, opts) {
    opts = opts || {};
    const d = b.dualBrush;
    if (!b.dualOn || !d?.enabled || !b.tip || !b.dualTip || b.hasTexture ||
        opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild ||
        opts.scatter !== undefined || opts.scatterScale !== undefined ||
        opts.noDualBake || opts.dualBake === false || opts.dualBakeGuard === false ||
        opts.bakeDualBlendLegacy || opts.spacingOverride > 0 ||
        !b.scatterOn || !b.scatterBothAxes || b.scatterCount !== 1 || b.countJitterPct ||
        b.dynamicsControlScatter || b.dynamicsControlCount || b.dynamicsControlRoundness ||
        b.angle || b.dynamicsControlAngle !== 6 || b.roundness !== 100 || b.roundnessJitterPct ||
        !Number.isFinite(b.scatterPct) || !Number.isFinite(d.diameter) ||
        !(b.sizePx > 0 && d.diameter >= b.sizePx && d.diameter <= 5000) ||
        d.angle || d.roundness !== 100 || d.spacing < 2 || d.scatterPct || d.countJitterPct ||
        d.count > 1 || d._abrScatterControl || d.blend !== b.dualBlendMode ||
        ir.DUAL_BLEND.toKritaMask(d.blend) !== 'hard_mix_photoshop') return;
    if (b.source === 'abr' && b._rawSample?.length && b._rawPreset?.length &&
        b.sourceFormat !== 'tpl' && b.scatterPct >= 1 && b.scatterPct <= 1000)
      return b.scatterPct / 2;
    if (b.source === 'krita' && b.paintop === 'paintbrush' &&
        b._rawParsedFlags?.staticMaskScatter === b.scatterPct &&
        b.scatterAxes?.x && b.scatterAxes.y && !b.kritaCurves?.Scatter &&
        b.scatterPct >= .5 && b.scatterPct <= 500) return b.scatterPct * 2;
  };

  // A native Color Burn pair may have one shared f47 on the primary.
  // Only read it as a single transfer while the link, both materials and
  // controls are intact. Do not remove the secondary from the output.
  /** @param {any} b @param {any} opts @param {import('./types').BrushConvUtil['brushFingerprint']} fingerprint */
  ir.bruLinkedTransfer = function (b, opts, fingerprint) {
    opts = opts || {};
    if (b?.source !== 'bru' || b.bruVersion !== 8 || !b.dualOn || !b.bruDualEnabled ||
        b.dualBrush?.enabled !== true || b.dualBlendMode !== 'colorBurn' ||
        b.bruTextureBlendMode !== 14 || b.bruDualBlendMode !== 3 || !b.bruDualRefUuid || b.flowPct !== 1 ||
        !b.pressureOpacity || b.pressureFlow !== undefined || b.dynamicsControlFlow !== undefined ||
        !b._rawBrushState || opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off') ||
        opts.fidelity === false || opts.noDualBake || opts.dualBake === false || opts.bakeDualBlendLegacy ||
        opts.noTextureBake || opts.grainBake === false || opts.forceRebuild ||
        opts.flowPct !== undefined || opts.minOpacityRatio !== undefined ||
        opts.pressureCurve !== undefined || opts.pressureCurves !== undefined) return;
    const raw = b._rawState, sub = b.dualSubBrush;
    if (!raw?._bruBurnSub || !raw._bruPaperState || raw.bruDualRefUuid !== b.bruDualRefUuid ||
        !staticBruSecondary(sub) || sub.pkgId !== b.bruDualRefUuid) return;
    const depth = b._bruDepthAsUi || b._bruPaperDepthUi ? 1 - raw.textureDepth : raw.textureDepth;
    if (b.textureDepth !== depth || raw._bruBurnSub !== fingerprint({tip:b.dualTip}) ||
        raw._bruPaperState !== fingerprint({paper:b._grainRgba}) ||
        b._rawBrushState !== fingerprint({...b,name:raw.name,textureDepth:raw.textureDepth,
          textureCanvasSpace:raw.textureCanvasSpace})) return;
    return ir.bruFlowTransfer({...b,dualOn:false,dualSubBrush:undefined,bruDualRefUuid:undefined});
  };

  // Relative flow as a function of pressure. Keep the static amount,
  // coverage/opacity and diameter independent. A dormant or mixed sensor
  // does not establish a one-dimensional pressure response.
  /** @param {any} b */
  ir.flowResponse = function (b) {
    if (!b || b.pressureFlow === false ||
        (b.dynamicsControlFlow != null && b.dynamicsControlFlow !== 2)) return;
    let raw, amplitude;
    if (b.source === 'gdyn' && b.pressureFlow === true) amplitude = 1;
    else if (b.source === 'procreate') {
      amplitude = b._params?.dynamicsPressureOpacityTransfer;
    } else if (b.source === 'gopaint') {
      const pct = b.gopaintProps?.pencilPressureFlow;
      const m = b.gopaintPropMeta?.pencilPressureFlow;
      const sub = typeof b._gopaintSubUuid === 'string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(b._gopaintSubUuid);
      if (b.dynamicsControlFlow !== 2 || !(b.gopaintPropBlock || (sub && b.gopaintPropBase)) ||
          m?.type !== 'VALUE' || m.group !== 'pencilPressure' || m.min !== -100 || m.max !== 100 ||
          !Number.isInteger(pct) || pct <= 0 || pct > 100) return;
      amplitude = pct / 100;
    } else if (b.source === 'bru') {
      amplitude = ir.bruFlowTransfer(b)?.gain;
    } else if (b.source === 'abr') {
      if (b.dynamicsControlFlow !== 2 || !Number.isFinite(b.abrMinFlowRatio)) return;
      amplitude = 1 - b.abrMinFlowRatio;
    } else if (b.source === 'krita') {
      const sensor = b._rawParsedFlags?.pixelFlow;
      if (b.paintop !== 'paintbrush' || b.pressureFlow !== true || !sensor?.wash || sensor.other) return;
      raw = b.kritaCurves?.Flow;
    } else if (b.source === 'csp' || b.source === 'mtd') {
      if (!b._rawSutGroup || !b._cspStroke?.flowEffector || b.flowPct !== b._cspStroke.flowPct) return;
      raw = b._cspStroke.flowResponse;
    } else return;
    if (!raw) {
      if (!Number.isFinite(amplitude) || amplitude <= 0 || amplitude > 1) return;
      return {points:[{x:0,y:1-amplitude},{x:1,y:1}], gain:amplitude, linear:true};
    }
    if (!Array.isArray(raw) || raw.length < 2 || raw.length > 64) return;
    /** @type {Array<{x:number,y:number}>} */
    const points = [];
    let monotone = true;
    for (const p of raw) {
      const x = Array.isArray(p) ? p[0] : p?.x, y = Array.isArray(p) ? p[1] : p?.y;
      const last = points[points.length - 1];
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 1 ||
          y < 0 || y > 1 || (last && x <= last.x)) return;
      if (last && y < last.y) monotone = false;
      points.push({x,y});
    }
    if (points[0].x !== 0 || points[points.length - 1].x !== 1) return;
    // Single-slider targets can express only y=1-gain*(1-p). Project
    // a monotone piecewise-linear response by integrating its squared
    // error exactly. Do not raise an intentionally limited upper end.
    if (!monotone || points[points.length - 1].y !== 1)
      return {points, gain:undefined, linear:false};
    let gain = 0;
    for (let i=1; i<points.length; i++) {
      const a=points[i-1], z=points[i];
      gain += (z.x-a.x) * ((1-a.y)*(3-2*a.x-z.x) + (1-z.y)*(3-a.x-2*z.x)) / 2;
    }
    gain = Math.max(0, Math.min(1, gain));
    const linear = points.every(p => Math.abs(1 - gain * (1-p.x) - p.y) < 1e-6);
    return {points,gain,linear};
  };

  // Split the BRU transfer gate only for destinations with separate axes.
  // The native record remains untouched and is still used for re-saving.
  /** @param {any} b */
  ir.separateFlowAxes = function (b) {
    const transfer = ir.bruFlowTransfer(b);
    if (!transfer) return b;
    const pressureOpacity = !!b.pressureOpacity && !transfer.flowOnly;
    return {...b, pressureOpacity, pressureFlow:transfer.gain > 0,
      pressure:!!b.pressureSize || pressureOpacity};
  };

  // GoPaint stores signed percentages. Its nonnegative common slider can
  // override them after import, including an edit to zero on a negative axis.
  ir.signedSpeed = function (brush, axis) {
    const size = axis === 'size';
    const pct = size ? brush.speedSizePct : brush.speedOpacityPct;
    const key = size ? 'speedSizeDyn' : 'speedOpacityDyn';
    const value = brush[key];
    const base = brush.source === 'gopaint' && brush.gopaintPropBase;
    const valid = Number.isFinite(value) && (!base || (value >= 0 && value <= 1));
    if (base && valid && value !== base[key]) return value;
    if (Number.isFinite(pct)) return pct / 100;
    if (brush.source === 'procreate' && (!valid || value === 0)) {
      const pcKey = size ? 'dynamicsSpeedSize' : 'dynamicsSpeedOpacity';
      const raw = Number(brush._params?.[pcKey]);
      if (Number.isFinite(raw) && raw >= -1 && raw < 0) return raw;
    }
    return valid ? value : 0;
  };

  // A Procreate import exposes the same path direction through different
  // controls. An edited control takes precedence over an unchanged alias.
  // Preserve independently supplied native controls when both changed.
  /** @param {any} b */
  ir.procreateDirectionAliases = function (b) {
    const before = b._rawNormalized;
    if (b.source !== 'procreate' || !before) return b;
    const modeChanged = b.bruRotationMode !== before.bruRotationMode;
    const controlChanged = b.dynamicsControlAngle !== before.dynamicsControlAngle;
    if (modeChanged && !controlChanged)
      return {...b, dynamicsControlAngle:b.bruRotationMode === 1 ? 6 : 0};
    if (controlChanged && !modeChanged)
      return {...b, bruRotationMode:b.dynamicsControlAngle === 6 ? 1 : 0};
    if (!modeChanged && !controlChanged && typeof b.angleFollowStroke === 'boolean' &&
        b.angleFollowStroke !== before.angleFollowStroke)
      return {...b, bruRotationMode:b.angleFollowStroke ? 1 : 0, dynamicsControlAngle:b.angleFollowStroke ? 6 : 0};
    return b;
  };

  // R893, Photoshop 27.2, unpressured path. Size jitter samples the
  // remaining diameter range. The next advance uses this dab's diameter.
  // The parser's static minSizeRatio=1 is not the native minimumDiameter.
  ir.abrDabVariation = function (jitterPct, floor) {
    if (!Number.isFinite(jitterPct) || jitterPct < 0 || jitterPct > 100 ||
        !Number.isFinite(floor) || floor < 0 || floor > 1) return;
    const span = jitterPct / 100 * (1 - floor);
    // Uniform random diameter in [1-span, 1]. The mean controls
    // distance. The second moment controls the variance of offsets.
    return {span, mean:1 - span / 2, rms:Math.sqrt(1 - span + span * span / 3)};
  };

  // R903 Q/B, iPad 5.4.15. Quantize the extra stamps before
  // randomization. At slider 3.5/15 with 10% jitter all 39 sites
  // gave three stamps. Quantizing afterwards would give four.
  ir.procreateStampCount = function (slider, jitter = 0, unit = 0) {
    const value = Number.isFinite(slider) ? Math.max(0, Math.min(1, slider)) : 0;
    const extra = Math.floor(Math.fround(Math.fround(value) * 15));
    return 1 + Math.floor(extra * (1 - jitter * unit));
  };

  // PS rounds a symmetric continuous offset, including empty sites.
  // With m extra stamps and positive jitter, Procreate can instead
  // sample an integer interval uniformly. Preserve the mean and the
  // pitch. Of the feasible symmetric intervals choose the smallest
  // 1D Wasserstein distance (sum of absolute CDF differences).
  ir.abrCountProjection = function (count, jitterPct) {
    if (!Number.isInteger(count) || count < 2 || count > 15 ||
        !Number.isFinite(jitterPct) || jitterPct <= 0 || jitterPct > 100) return;
    const amplitude = count * jitterPct / 100;
    const limit = Math.min(count - 1, 15 - count);
    let radius = 0, best = Infinity;
    for (let r = 0; r <= limit; r++) {
      let distance = 0;
      // Compare the upper tails. Symmetry makes the lower half identical.
      for (let k = 1; k <= Math.max(limit, Math.ceil(amplitude)); k++) {
        const source = Math.max(0, .5 - (k - .5) / (2 * amplitude));
        const target = Math.max(0, r - k + 1) / (2 * r + 1);
        distance += Math.abs(source - target);
      }
      if (distance < best) {
        best = distance;
        radius = r;
      }
    }
    // At zero jitter the upper boundary is inclusive. At positive
    // jitter the sampled interval is [count-radius, count+radius].
    const extra = radius ? count + radius : count - 1;
    return {slider:extra / 15, jitter:radius ? (2 * radius + 1) / extra : 0};
  };

  // Procreate 5.4.15, fixed advance in canvas pixels before size jitter.
  // Input is native plotSpacing, not normalized spacing percent.
  ir.procreateAdvance = function (diameter, plotSpacing) {
    return (plotSpacing + 1.5 / 256) * (Math.SQRT2 * diameter + 1) + .5;
  };

  // Photoshop 27.2 measured ±36° at 10%; SAI2 stores the full span
  // in angleJitterDeg. Convert to one-sided degrees before target clipping.
  ir.rotationHalfRange = function (b) {
    const value = ir.procreateRotationDegrees(b);
    if (!Number.isFinite(value) || value <= 0) return 0;
    if (b.source === 'abr') {
      if (b._rawPreset && b.dynamicsControlAngle == null) return 0;
      return Math.min(value, 100) * 3.6;
    }
    return Math.min(360, value) / (b.source === 'sai2' ? 2 : 1);
  };

  // The native percentage and degree controls are two views of one
  // angular range. An explicit edit in degrees takes precedence. Keep
  // the full source range here and let each writer apply its own limit.
  /** @param {any} b @returns {number | undefined} */
  ir.procreateRotationDegrees = function (b) {
    const prior = b._rawNormalized;
    const pct = b.procreateRotationScatterPct;
    if (b.source === 'procreate' && prior && b.angleJitterDeg === prior.angleJitterDeg &&
        pct !== prior.procreateRotationScatterPct && Number.isFinite(pct) && pct >= 0 && pct <= 200)
      return pct * 1.8;
    return b.angleJitterDeg;
  };

  /** @param {unknown} v @returns {number | undefined} */
  function num(v) { return (typeof v === 'number' && isFinite(v)) ? v : undefined; }
  /** @param {number} v @param {number} lo @param {number} hi @returns {number} */
  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  /** @param {number} v @param {[number, number]} r @returns {boolean} */
  function inRange(v, r) { return v >= r[0] && v <= r[1]; }

  /**
   * 角度归一化：只折 <0 或 >360，[0,360] 一律原样（含 360）。
   * 与 convert.js 的 normAngle360 用法一致；写成独立函数是为了让「谁在哪一步折」有唯一答案。
   * @param {number | undefined} deg
   * @returns {number | undefined}
   */
  ir.normalizeAngle = function (deg) {
    const n = num(deg);
    if (n === undefined) return undefined;
    if (n >= 0 && n <= 360) return n;
    return ((n % 360) + 360) % 360;
  };

  /**
   * 间距：把「源值」翻译成物理量，并记录这次翻译用到了哪条约定。
   * 返回 `{ pct, auto, notes }` —— `auto=true` 表示源是「自动间距」，`pct` 是按约定落到的值。
   * @param {number | undefined} spacingPct
   * @returns {import('./types').CanonicalSpacingResult}
   */
  ir.canonicalSpacing = function (spacingPct) {
    const raw = num(spacingPct);
    const notes = [];
    if (raw === undefined) { notes.push('missing'); return { pct: undefined, auto: false, notes: notes }; }
    let pct = raw;
    let auto = false;
    if (!(pct > 0)) { auto = true; pct = ir.BRU_AUTO_SPACING_PCT; notes.push('auto→' + pct); }
    else if (pct < ir.BRU_MIN_SPACING_PCT) { pct = ir.BRU_MIN_SPACING_PCT; notes.push('floor→' + pct); }
    pct = clamp(pct, 0, ir.BRU_MAX_SPACING_PCT);
    return { pct: pct, auto: auto, notes: notes };
  };

  /**
   * 纹理亮度（f35）。非 BRU 源：51 + b*0.5（第362轮）；BRU 源/往返：原样。
   * fromBru 由调用方给，因为它取决于来源标记（_bruTexParams / _nativeTexFromBru）。
   * @param {number | undefined} v
   * @param {boolean} [fromBru]
   * @returns {number}
   */
  ir.canonicalBrightness = function (v, fromBru) {
    const n = num(v);
    if (n === undefined) return fromBru ? ir.NEUTRAL.brightness : ir.NEUTRAL.brightness;
    if (fromBru) return n;
    return clamp(51 + n * 0.5, 10, 100);
  };
  /**
   * 纹理对比度（f33）。非 BRU 源钳制到 [-100, 100]；BRU 源/往返保留原值。
   * @param {number | undefined} v
   * @param {boolean} [fromBru]
   * @returns {number}
   */
  ir.canonicalContrast = function (v, fromBru) {
    const n = num(v);
    if (n === undefined) return ir.NEUTRAL.contrast;
    if (fromBru) return n;
    return clamp(n, -100, 100);
  };

  /**
   * 纹理深度：IR 存的是界面深度（0=无、1=满），而画世界 f123 存 `1 − 界面深度`。
   * @param {number | undefined} depth
   * @returns {number | undefined}
   */
  ir.depthToF123 = function (depth) { const n = num(depth); return n === undefined ? undefined : clamp(1 - n, 0, 1); };
  /**
   * 画世界 f123 转为界面纹理深度（`1 − f123`）。
   * @param {number | undefined} f123
   * @returns {number | undefined}
   */
  ir.f123ToDepth = function (f123) { const n = num(f123); return n === undefined ? undefined : clamp(1 - n, 0, 1); };

  /**
   * 副色强度：IR 存线性混合比；画世界 f109 直出，Procreate 出口才做 ^(1/2.2)（第341/348轮）。
   * @param {number | undefined} v
   * @returns {number}
   */
  ir.canonicalSecondary = function (v) { const n = num(v); return n === undefined ? 0 : clamp(n, 0, 1); };

  // Only a saved, single-layer Photoshop Smudge tool without Finger Painting.
  // Explicit mix edits must win over the original tool preset.
  ir.abrDragStrength = function (b) {
    const amount = b._abrNativeSmudge?.dragStrength;
    if (b.source === 'abr' && b.sourceFormat !== 'tpl' && amount > 0 && amount <= 1 &&
        !b.dualOn && !b.hasTexture && !b.eraser && b.smudgeOn === undefined &&
        b.smudgeAmount === undefined && b.dynamicsMix === undefined) return amount;
  };
  /**
   * 线性副色强度转为 Procreate power-2.2 刻度。
   * @param {number | undefined} v
   * @returns {number}
   */
  ir.secondaryToProcreate = function (v) { const n = ir.canonicalSecondary(v); return Math.pow(n, 1 / 2.2); };

  /**
   * 从已解析的笔刷对象读出规范物理量（仅翻译单位/口径，不做目标引擎补偿）。
   * @param {import('./types').Brush | null | undefined} brush
   * @returns {import('./types').CanonicalBrushIR | null}
   */
  ir.fromBrush = function (brush) {
    if (!brush) return null;
    const fromBru = !!(brush.source === 'bru' || brush._bruTexParams || brush._nativeTexFromBru);
    const notes = [];
    const rawAngle = num(brush.angle);
    const angle = ir.normalizeAngle(rawAngle);
    if (rawAngle !== undefined && angle !== rawAngle) notes.push('angle ' + rawAngle + '→' + angle);
    const sp = ir.canonicalSpacing(brush.spacingPct);
    for (const n of sp.notes) notes.push('spacing ' + n);
    if (num(brush.textureDepth) !== undefined) notes.push('textureDepth 按 f123 口径存储（界面深度 = 1 − ' + num(brush.textureDepth) + '）');
    return {
      size: num(brush.sizePx),
      spacing: sp.pct,
      spacingAuto: sp.auto,
      scatter: num(brush.scatterPct),
      scatterCount: num(brush.scatterCount),
      angle: angle,
      roundness: num(brush.roundness),
      opacity: num(brush.opacity),
      /* flow 在 BRU 读回的对象上已经是「补偿后」的值；这里不做反解，只标出来 */
      flow: num(brush.flowPct),
      flowCompensated: fromBru ? 'unknown' : false,
      texture: {
        has: !!brush.hasTexture,
        depth: ir.f123ToDepth(brush.textureDepth),
        brightness: ir.canonicalBrightness(brush.textureBrightness, fromBru),
        contrast: ir.canonicalContrast(brush.textureContrast, fromBru),
        scale: num(brush.textureScale)
      },
      color: { secondaryAmount: ir.canonicalSecondary(brush.secondaryColorAmount !== undefined ? brush.secondaryColorAmount : brush.colorJitterFgBg) },
      fromBru: fromBru,
      notes: notes
    };
  };

  /**
   * 规范值 → 画世界写出侧应有的数值（含钳位，不含补偿），给影子测试比对用。
   * @param {import('./types').CanonicalBrushIR | null | undefined} c
   * @returns {import('./types').BruCanonicalNumbers | null}
   */
  ir.toBruNumbers = function (c) {
    if (!c) return null;
    return {
      spacingPct: c.spacing,
      angle: c.angle,
      f123: ir.depthToF123(c.texture.depth),
      f35: c.texture.brightness,
      f33: c.texture.contrast,
      f109: c.color.secondaryAmount
    };
  };

  /**
   * 不变量检查：校验规范物理量是否落在 IR 定义的量程内。
   * @param {import('./types').CanonicalBrushIR | null | undefined} c
   * @returns {import('./types').IRViolation[]}
   */
  ir.violations = function (c) {
    /** @type {import('./types').IRViolation[]} */
    const out = [];
    if (!c) return out;
    /** @param {string} name @param {number | undefined} v @param {[number, number]} r */
    const chk = function (name, v, r) {
      if (num(v) === undefined) return;
      if (!inRange(v, r)) out.push({ field: name, value: v, range: r });
    };
    chk('angle', c.angle, ir.RANGE.angle);
    chk('spacing', c.spacing, [ir.BRU_MIN_SPACING_PCT, ir.BRU_MAX_SPACING_PCT]);
    chk('scatter', c.scatter, ir.RANGE.scatter);
    chk('scatterCount', c.scatterCount, ir.RANGE.scatterCount);
    chk('roundness', c.roundness, ir.RANGE.roundness);
    chk('opacity', c.opacity, ir.RANGE.unit);
    chk('flow', c.flow, ir.RANGE.unit);
    chk('texture.depth', c.texture.depth, ir.RANGE.textureDepth);
    chk('texture.brightness', c.texture.brightness, ir.RANGE.brightness);
    chk('texture.contrast', c.texture.contrast, ir.RANGE.contrast);
    chk('color.secondaryAmount', c.color.secondaryAmount, ir.RANGE.unit);
    return out;
  };

  // 已核对的 Photoshop 原生纹理 BlnM ID，非双笔刷枚举或跨格式默认值。
  // 原生 PAT 预设同时使用 charID 和长名，写回时保留原枚举拼写。
  const ABR_NATIVE_TEXTURE_MODE_IDS = new Set(['Hght', 'Sbtr', 'hardMix', 'linearHeight', 'linearBurn', 'CDdg']);
  /**
   * @param {string} value
   * @returns {boolean}
   */
  ir.hasNativeAbrTextureModeId = function (value) {
    return ABR_NATIVE_TEXTURE_MODE_IDS.has(value);
  };

  // CSP 5.1.5 factory Texture mode labels. Do not reuse the dual-brush
  // enum: e.g. Color burn is 7 for paper but 3 for the secondary dab.
  // Normal, Compare and Outline have no verified ABR texture counterpart.
  const CSP_TEXTURE_CODES = new Map([['Mltp',1], ['Sbtr',2], ['Ovrl',5], ['CDdg',6],
    ['CBrn',7], ['hardMix',8], ['Hght',9]]);
  ir.abrTextureToCsp = function (value) {
    return typeof value === 'string' ? CSP_TEXTURE_CODES.get(value) : undefined;
  };
  ir.cspTextureToAbr = function (value) {
    return Array.from(CSP_TEXTURE_CODES).find(([,id]) => id === value)?.[0];
  };

  // KisTextureOptionData::TexturingMode (Krita 5.3). Unlike dual-brush
  // aliases, Hght and linearHeight denote distinct Photoshop texture modes.
  const KRITA_TEXTURE_CODES = new Map([['Mltp',0], ['Sbtr',1], ['Drkn',4], ['Ovrl',5],
    ['CDdg',6], ['CBrn',7], ['linearDodge',8], ['linearBurn',9], ['hardMix',10], ['Hght',14], ['linearHeight',15]]);
  ir.abrTextureToKrita = function (value) {
    // Photoshop's short and long Linear Burn IDs refer to the same mode.
    return KRITA_TEXTURE_CODES.get(value === 'LBrn' ? 'linearBurn' : value);
  };
  ir.kritaTextureToAbr = function (value) {
    return Array.from(KRITA_TEXTURE_CODES).find(([,id]) => String(id) === String(value))?.[0];
  };
  // Procreate grainBlendMode (0..28) & 画世界 f84 纹理混合 → ABR 标准码，供 CSP / Krita 跨格式共享
  // iPad Procreate 5.4.15 (R872), Texturized. The texture menu has its own IDs.
  // Unsupported BlnM names remain descriptive here. The ABR writer accepts only its allowlist.
  const PROCREATE_GRAIN_TO_ABR = [
    'Nrml', 'Mltp', 'ScrN', 'linearDodge', 'Lghn', 'Excl', 'Dfrn', 'Sbtr', 'linearBurn',
    'CDdg', 'CBrn', 'Ovrl', 'HrdL', 'Colr', 'Lmns', 'H   ', 'Strt', 'SftL', 'Bhnd',
    'Drkn', 'hardMix', 'VlLt', 'LnrL', 'PnLt', 'lighterColor', 'darkerColor', 'div ', 'Hght', 'linearHeight'
  ];
  ir.procreateGrainName = code => Number.isInteger(code) ? PROCREATE_GRAIN_TO_ABR[code] : undefined;
  const GRAIN_TO_PC = new Map(PROCREATE_GRAIN_TO_ABR.map((name, i) => [name, i]));
  ir.grainToProcreate = mode => GRAIN_TO_PC.get(mode === 'LBrn' ? 'linearBurn' : mode === 'HrdM' ? 'hardMix' : mode);
  const KRITA_UNSUPPORTED_GRAINS = new Map([['Nrml','正常'], ['ScrN','滤色'], ['Lghn','变亮'], ['Excl','排除'],
    ['Dfrn','差值'], ['HrdL','强光'], ['Colr','颜色'], ['Lmns','明度'], ['H   ','色相'], ['Strt','饱和度'],
    ['SftL','柔光'], ['Bhnd','背后'], ['VlLt','亮光'], ['LnrL','线性光'], ['PnLt','点光'],
    ['lighterColor','浅色'], ['darkerColor','深色'], ['div ','划分']]);
  ir.kritaUnsupportedGrain = mode => KRITA_UNSUPPORTED_GRAINS.get(mode);
  // R873, iPad Procreate 5.4.15 → Krita 5.3.5. Measured at 50% and
  // 100% on fixed, neutral grain. Keep these lossy choices out of the
  // reversible ABR/Krita mode table and out of GoPaint's grain path.
  ir.kritaFixedGrain = function (brush, grain) {
    const d = brush.textureDepth, p = brush._params;
    if (brush.source !== 'procreate' || p?.textureApplication !== 1 ||
        brush.textureCanvasSpace === false || brush.textureBlendMode !== undefined ||
        brush._bruExtra || brush.dualOn || brush.dualTip || brush.dualSubBrush ||
        brush.textureBrightness || brush.textureContrast || p.grainDepthJitter || p.textureDepthTilt ||
        !Number.isFinite(d) || d <= 0 || d > 1) return;
    // Scale about black (not midgray). Krita applies brightness before contrast.
    const gain = c => ({c, b:(1 - c) / (2 * c)});
    switch (grain) {
      case 'Nrml': case 'ScrN': return {mode:8, strength:.75 * d, label:'线性减淡（原强度的 75%）'};
      case 'Lghn': return {mode:8, strength:.5 * d, label:'线性减淡（原强度的 50%）'};
      case 'Excl': return {mode:4, invert:true, label:'反相纹理变暗'};
      case 'Dfrn': return {mode:0, invert:true, label:'反相纹理正片叠底'};
      case 'div ': return {mode:6, invert:true, label:'反相纹理颜色减淡'};
      case 'HrdL': return {mode:0, tone:gain(2), label:'增亮纹理正片叠底'};
      case 'SftL': return {mode:0, tone:gain(1.5), label:'增亮纹理正片叠底'};
      case 'LnrL': return {mode:9, tone:gain(2), label:'增亮纹理线性加深'};
      case 'PnLt': return {mode:4, tone:gain(2), label:'增亮纹理变暗'};
      // Soft Overlay at partial strength lifts black towards white.
      // Contract around the neutral 50% gray instead to preserve the tip.
      case 'Ovrl': return {mode:5, strength:1, tone:{b:0, c:d}};
      case 'VlLt': return {mode:5, strength:1, tone:{b:0, c:1.5 * d}, label:'叠加（按深度调整对比度）'};
      case 'Colr': case 'Lmns': case 'H   ': case 'Strt': case 'Bhnd':
      case 'lighterColor': case 'darkerColor':
        return {mode:0, strength:0, label:'保留原笔尖透明度（纹理强度 0，保留图案）'};
    }
  };
  // GoPaint 16.0.0.256, R871. Grain and canvas are different menus.
  const GO_GRAIN = ['Mltp','Drkn','CBrn','linearBurn','Lghn','CDdg','Ovrl',
    'hardMix','Dfrn','Sbtr','div ','Hght','linearHeight'];
  ir.goGrainName = code => Number.isInteger(code) ? GO_GRAIN[code] : undefined;
  ir.goGrainCode = function (brush) {
    if (!brush.hasTexture) return undefined;
    const key = brush.textureBlendMode ?? (brush.source === 'procreate'
      ? ir.procreateGrainName(brush.grainBlendMode)
      : brush.source === 'bru' ? BRU_TEX_TO_ABR.get(brush.bruTextureBlendMode) : undefined);
    const i = GO_GRAIN.indexOf(({LBrn:'linearBurn', lBrn:'linearBurn', HrdM:'hardMix', hMix:'hardMix'})[key] || key);
    return i >= 0 ? i : undefined;
  };
  ir.bruGrainName = b => b.source === 'bru' ? BRU_TEX_TO_ABR.get(b.bruTextureBlendMode) : undefined;
  // R874. HSJ Pro f84 menu and 15 native swatches. 11/12 are the
  // legacy height algorithms, 13/14 the current ones in reverse order.
  const BRU_TEX_TO_ABR = new Map([
    [0,'Mltp'], [1,'Drkn'], [2,'CBrn'], [3,'linearBurn'], [4,'Lghn'], [5,'CDdg'],
    [6,'Ovrl'], [7,'hardMix'], [8,'Dfrn'], [9,'Sbtr'], [10,'div '],
    [11,'linearHeight'], [12,'Hght'], [13,'linearHeight'], [14,'Hght']
  ]);
  const ABR_TO_BRU_TEX = new Map(Array.from(BRU_TEX_TO_ABR, ([code,id]) => [id,code]));
  ir.bruGrainCode = function (b) {
    if (!b.hasTexture || b.source === 'bru' || b._bruExtra || b._nativeTexFromBru) return;
    const id = b.textureBlendMode ?? (b.source === 'procreate' ? ir.procreateGrainName(b.grainBlendMode)
      : b.source === 'gopaint' ? ir.goGrainName(b.gopaintProps?.grainBlendMode) : undefined);
    return ABR_TO_BRU_TEX.get(({LBrn:'linearBurn', lBrn:'linearBurn', HrdM:'hardMix', hMix:'hardMix'})[id] || id);
  };
  ir.textureModeToCsp = function (brush) {
    if (!brush) return undefined;
    if (typeof brush.textureBlendMode === 'string') {
      const m = ir.abrTextureToCsp(brush.textureBlendMode);
      if (m !== undefined) return m;
    }
    if (brush.source === 'procreate') {
      // Fixed full-depth Color Burn and Hard Mix use the separate CSP paper path.
      // Do not reintroduce it on a moving, edited, dual or unbound grain.
      const mode = brush.grainBlendMode;
      if (brush._bruExtra || !Number.isInteger(mode) || brush._params?.grainBlendMode !== mode ||
          mode === 10 || mode === 20) return undefined;
      return ir.abrTextureToCsp(ir.procreateGrainName(mode));
    }
    if (brush.source === 'bru' && Number.isInteger(brush.bruTextureBlendMode)) {
      const abr = BRU_TEX_TO_ABR.get(brush.bruTextureBlendMode);
      if (abr) return ir.abrTextureToCsp(abr);
    }
    return undefined;
  };
  ir.textureModeToKrita = function (brush) {
    if (!brush) return undefined;
    if (typeof brush.textureBlendMode === 'string') {
      const m = ir.abrTextureToKrita(brush.textureBlendMode);
      if (m !== undefined) return m;
    }
    if (typeof brush.grainBlendMode === 'number') {
      const abr = ir.procreateGrainName(Math.round(brush.grainBlendMode));
      if (abr) return ir.abrTextureToKrita(abr);
    }
    if (typeof brush.bruTextureBlendMode === 'number') {
      const abr = BRU_TEX_TO_ABR.get(Math.round(brush.bruTextureBlendMode));
      if (abr) return ir.abrTextureToKrita(abr);
    }
    return undefined;
  };

  // The Photoshop scatter slider specifies the full span. Along a steady
  // stroke, count / pitch impressions per diameter are distributed over
  // that span. The centre coverage is approximately 1 - exp(-hits).
  // Reserve continuous Color Burn for >=95% coverage inside the main tip.
  ir.denseAbrSecondary = function (b, gray) {
    const d = b?.dualBrush, tip = b?.dualTip;
    if (!d?.useScatter || !d.bothAxes || !(d.spacing > 0 && d.scatterPct >= 100 && d.diameter > 0) ||
        !Number.isInteger(d.count) || d.count < 2 || d.countJitterPct || d._abrScatterControl ||
        d.angle || d.roundness !== 100 || !(tip?.w > 0 && tip.h > 0) ||
        gray?.length !== tip.w * tip.h || !(d.diameter * (1 + d.scatterPct / 100) <= b.sizePx)) return false;
    let mass = 0;
    for (let i = 0; i < gray.length; i++) mass += gray[i];
    const coverage = mass / (255 * Math.max(tip.w, tip.h) ** 2);
    return coverage * d.count >= Math.log(20) * (d.spacing / 100) * (d.scatterPct / 100);
  };

  /* ---------- 跨格式双笔刷混合模式单一事实源（第469轮收拢） ----------
     统一 abr.js / bru.js / procreate.js / convert.js 四处双笔混合码与别名映射。 */
  // iPad dual brush panel, S01/S03. Codes 20 and 25 are Hard Mix and
  // Darker Color. For grayscale masks Darker Color reduces to Darken.
  // Keep 4 as Lighten. Layer and grain modes use separate registries.
  function legacyPcPairCode(value) {
    return value === 20 ? 4 : value === 25 ? 20 : value;
  }
  const DUAL_BLEND_PROCREATE_NAMES = Object.freeze([
    'normal', 'multiply', 'screen', 'add', 'lighten', 'exclusion',
    'difference', 'subtract', 'linearBurn', 'colorDodge', 'colorBurn', 'overlay',
    'hardLight', 'color', 'luminosity', 'hue', 'saturation', 'softLight',
    'darken', 'darken', 'hardMix', 'colorDodge', 'overlay', 'overlay',
    'overlay', 'darken', 'divide', 'normal', 'normal'
  ]);
  const DUAL_BLEND_PROCREATE_UNMAPPED_BRU = Object.freeze([2, 3, 5, 12, 13, 14, 15, 16, 17]);
  const DUAL_BLEND_BRU_NAMES = Object.freeze([
    'normal', 'multiply', 'darken', 'colorBurn', 'linearBurn',
    'lighten', 'colorDodge', 'overlay', 'hardMix', 'difference', 'subtract', 'divide', 'linearHeight'
  ]);
  const DUAL_BLEND_CSP_NAMES = Object.freeze([
    'normal', 'darken', 'multiply', 'colorBurn', 'linearBurn', 'subtract',
    'lighten', 'screen', 'colorDodge', 'linearDodge', 'linearDodge', 'overlay',
    'softLight', 'hardLight', 'difference', 'exclusion', 'hardMix', 'divide'
  ]);
  /** @type {Readonly<Record<string, number>>} */
  const DUAL_BLEND_CSP_INDEX = (function () {
    /** @type {Record<string, number>} */
    const map = {};
    for (let i = 0; i < DUAL_BLEND_CSP_NAMES.length; i++) {
      const k = DUAL_BLEND_CSP_NAMES[i].toLowerCase();
      if (map[k] === undefined) map[k] = i;
    }
    return Object.freeze(map);
  })();
  /** @type {Readonly<Record<string, number>>} */
  const DUAL_BLEND_BRU_INDEX = (function () {
    /** @type {Record<string, number>} */
    const map = {};
    for (let i = 0; i < DUAL_BLEND_BRU_NAMES.length; i++) map[DUAL_BLEND_BRU_NAMES[i].toLowerCase()] = i;
    return Object.freeze(map);
  })();
  /** @type {Readonly<Record<string, number>>} */
  const DUAL_BLEND_BRU_APPROX = Object.freeze({
    screen: 5,
    lineardodge: 6,
    exclusion: 9,
    hardlight: 7,
    softlight: 7
  });
  /** @type {Readonly<Record<string, string>>} */
  const DUAL_BLEND_ALIASES = Object.freeze({
    nrml: 'normal', normal: 'normal',
    mltp: 'multiply', multiply: 'multiply',
    drkn: 'darken', darken: 'darken',
    cbrn: 'colorburn', colorburn: 'colorburn',
    lbrn: 'linearburn', linearburn: 'linearburn',
    lghn: 'lighten', lighten: 'lighten',
    scrn: 'screen', screen: 'screen',
    cldg: 'colordodge', cddg: 'colordodge', cdiv: 'colordodge', colordodge: 'colordodge',
    add: 'lineardodge', lddg: 'lineardodge', lineardodge: 'lineardodge',
    ovrl: 'overlay', overlay: 'overlay',
    sftl: 'softlight', softlight: 'softlight',
    hrdl: 'hardlight', hardlight: 'hardlight',
    hmix: 'hardmix', hardmix: 'hardmix',
    diff: 'difference', dfrn: 'difference', difference: 'difference',
    xclu: 'exclusion', excl: 'exclusion', exclusion: 'exclusion',
    sub: 'subtract', sbtr: 'subtract', subtract: 'subtract',
    div: 'divide', divide: 'divide', blenddivide: 'divide',
    lhgt: 'linearheight', hght: 'linearheight', linearheight: 'linearheight'
  });
  /** @type {Readonly<Record<string, number>>} */
  const DUAL_BLEND_PROCREATE_CODES = Object.freeze({
    nrml: 0, normal: 0, mltp: 1, multiply: 1, scrn: 2, screen: 2,
    add: 3, lineardodge: 3, lddg: 3, lghn: 4, lighten: 4, excl: 5, xclu: 5, exclusion: 5,
    dfrn: 6, diff: 6, difference: 6, sub: 7, sbtr: 7, subtract: 7, linearburn: 8, lbrn: 8,
    cddg: 9, cldg: 9, colordodge: 9, cbrn: 10, colorburn: 10, ovrl: 11, overlay: 11,
    hrdl: 12, hardlight: 12, sftl: 17, softlight: 17, drkn: 19, darken: 19,
    hmix: 20, hardmix: 20, div: 26, divide: 26
  });
  const DUAL_BLEND_LEGACY_NUM_NAMES = Object.freeze([
    'normal', 'darken', 'multiply', 'colorBurn', 'linearBurn', 'lighten',
    'screen', 'hardMix', 'overlay', 'softLight', 'hardLight', 'difference'
  ]);
  // Photoshop 原生双笔的 BlnM 长名不是跨格式回退码。只有读取到的原值未改时才保留。
  const DUAL_BLEND_ABR_NATIVE_IDS = new Set(['hardMix', 'linearBurn', 'linearHeight', 'CDdg', 'blendDivide']);
  /** @type {Readonly<Record<string, string>>} */
  const DUAL_BLEND_ABR_ENUMS = Object.freeze({
    normal: 'Nrml', darken: 'Drkn', multiply: 'Mltp', colorburn: 'CBrn', linearburn: 'lBrn',
    lighten: 'Lghn', screen: 'Scrn', colordodge: 'Cldg', lineardodge: 'Lddg', hardmix: 'hMix',
    overlay: 'Ovrl', softlight: 'SftL', hardlight: 'HrdL', difference: 'Diff', exclusion: 'Xclu',
    subtract: 'Sbtr', divide: 'div ', linearheight: 'hMix'
  });
  /** @type {Readonly<Record<number, string>>} */
  const DUAL_BLEND_PROCREATE_BAKE = Object.freeze({
    0: 'nrml', 27: 'nrml', 28: 'nrml',
    1: 'mltp', 10: 'cbrn', 18: 'drkn', 19: 'drkn', 8: 'lbrn',
    2: 'scrn', 3: 'add', 4: 'lghn', 20: 'hmix', 9: 'cdiv', 21: 'cdiv', 26: 'div',
    5: 'excl', 6: 'diff', 7: 'sub',
    11: 'ovrl', 22: 'ovrl', 23: 'ovrl', 24: 'ovrl', 12: 'hrdl', 17: 'sftl', 25: 'drkn',
    13: 'nrml', 14: 'nrml', 15: 'nrml', 16: 'nrml'
  });
  /** @type {Readonly<Record<number, string>>} */
  const DUAL_BLEND_PROCREATE_BAKE_LEGACY = Object.freeze({ 1: 'mltp', 11: 'ovrl', 19: 'drkn' });
  /** @type {Readonly<Record<string, string>>} */
  const DUAL_BLEND_CANONICAL_TO_BAKE = Object.freeze({
    normal: 'nrml', multiply: 'mltp', darken: 'drkn', linearburn: 'lbrn', colorburn: 'cbrn',
    screen: 'scrn', lineardodge: 'add', lighten: 'lghn', colordodge: 'cdiv', divide: 'div',
    subtract: 'sub', difference: 'diff', exclusion: 'excl', overlay: 'ovrl',
    hardlight: 'hrdl', softlight: 'sftl', hardmix: 'hmix'
  });
  /** @param {string | number | null | undefined} value @returns {string} */
  function normalizeDualKey(value) {
    return String(value === undefined || value === null ? '' : value).toLowerCase().replace(/[^a-z]/g, '');
  }
  /** @param {string | number | null | undefined} value @returns {string} */
  function canonicalDualBlendName(value) {
    const k = normalizeDualKey(value);
    return DUAL_BLEND_ALIASES[k] || k;
  }
  // KDE/krita bd6e8d0, KisMaskingBrushCompositeOpFactory::supportedCompositeOpIds
  // and KoCompositeOpRegistry.h. The layer operation "hard mix" is different.
  const KRITA_MASK_IDS = new Map([['multiply','multiply'], ['hardmix','hard_mix_photoshop'],
    ['overlay','overlay'], ['linearburn','linear_burn'], ['colorburn','burn'], ['colordodge','dodge']]);
  /** @type {import('./types').DualBlendRegistry} */
  ir.DUAL_BLEND = Object.freeze({
    PROCREATE_NAMES: DUAL_BLEND_PROCREATE_NAMES,
    legacyPcPairCode,
    // W02 native ABR and iPad's dual brush panel agree. Do not assign
    // a shared fallback, a texture mode, or an unmeasured bake formula.
    ADOBE_LINEAR_HEIGHT: Object.freeze({name:'linearHeight', code:28}),
    PROCREATE_UNMAPPED_BRU: DUAL_BLEND_PROCREATE_UNMAPPED_BRU,
    PROCREATE_CODES: DUAL_BLEND_PROCREATE_CODES,
    BRU_NAMES: DUAL_BLEND_BRU_NAMES,
    CSP_NAMES: DUAL_BLEND_CSP_NAMES,
    ALIASES: DUAL_BLEND_ALIASES,
    canonicalName: canonicalDualBlendName,
    toKritaMask: function (value) {
      return KRITA_MASK_IDS.get(canonicalDualBlendName(value));
    },
    fromKritaMask: function (id) {
      const name = Array.from(KRITA_MASK_IDS).find(([,mode]) => mode === id)?.[0];
      return name ? DUAL_BLEND_ABR_ENUMS[name] : undefined;
    },
    fromCspCode: function (code) {
      return (typeof code === 'number' && DUAL_BLEND_CSP_NAMES[code]) ? DUAL_BLEND_CSP_NAMES[code] : 'normal';
    },
    toCspCode: function (value, source) {
      if (value === undefined || value === null || value === '') return 0;
      if (typeof value === 'number' && isFinite(value)) {
        if (source === 'csp' || source === 'csp-decrypted') return Math.max(0, Math.min(30, Math.round(value)));
        const name = DUAL_BLEND_PROCREATE_NAMES[Math.round(value)];
        const key = canonicalDualBlendName(name);
        return DUAL_BLEND_CSP_INDEX[key] !== undefined ? DUAL_BLEND_CSP_INDEX[key] : 0;
      }
      const key = canonicalDualBlendName(value);
      return DUAL_BLEND_CSP_INDEX[key] !== undefined ? DUAL_BLEND_CSP_INDEX[key] : 0;
    },
    toBruCode: function (value, fallback) {
      if (typeof value === 'number') value = DUAL_BLEND_PROCREATE_NAMES[value];
      const key = canonicalDualBlendName(value);
      const index = DUAL_BLEND_BRU_INDEX[key];
      if (index !== undefined) return index;
      const approx = DUAL_BLEND_BRU_APPROX[key];
      return approx !== undefined ? approx : (typeof fallback === 'number' ? fallback : 0);
    },
    toProcreateCode: function (value, legacy) {
      if (legacy && canonicalDualBlendName(value) === 'hardmix') return 25;
      const k = normalizeDualKey(value);
      if (DUAL_BLEND_PROCREATE_CODES[k] !== undefined) return DUAL_BLEND_PROCREATE_CODES[k];
      const canon = DUAL_BLEND_ALIASES[k];
      return (canon && DUAL_BLEND_PROCREATE_CODES[canon] !== undefined) ? DUAL_BLEND_PROCREATE_CODES[canon] : 0;
    },
    toAbrBlendName: function (value, source, fallback, legacy) {
      if (source === 'procreate' && legacy) value = legacyPcPairCode(value);
      const dflt = fallback || 'hardMix';
      if (typeof value === 'number') {
        const tbl = source === 'procreate' ? DUAL_BLEND_PROCREATE_NAMES : DUAL_BLEND_LEGACY_NUM_NAMES;
        return tbl[value] || dflt;
      }
      return value || dflt;
    },
    hasNativeAbrEnum: function (value) {
      return DUAL_BLEND_ABR_NATIVE_IDS.has(value);
    },
    toAbrEnum: function (value, fallback, nativeValue, adobeTarget) {
      if (nativeValue === value && DUAL_BLEND_ABR_NATIVE_IDS.has(nativeValue)) return nativeValue;
      const canon = canonicalDualBlendName(value === undefined || value === null || value === '' ? (fallback || 'hardMix') : value);
      // Adobe Action Manager's Color Dodge is CDdg. Old compatibility
      // ABR consumers and original native descriptors keep their existing IDs.
      if (adobeTarget === true && canon === 'colordodge') return 'CDdg';
      return DUAL_BLEND_ABR_ENUMS[canon] || fallback || 'hMix';
    },
    toBakeFamily: function (m, source, legacy) {
      if (m === undefined || m === null || m === '') return '';
      if (typeof m === 'number') {
        if (source === 'procreate') {
          const tbl = legacy ? DUAL_BLEND_PROCREATE_BAKE_LEGACY : DUAL_BLEND_PROCREATE_BAKE;
          if (tbl[m]) return tbl[m];
          if (!legacy) return 'mltp';
        }
        return ['nrml', 'drkn', 'mltp', 'drkn', 'mltp', 'lghn', 'scrn', 'mltp', 'ovrl', 'mltp', 'mltp', 'mltp'][m] || '';
      }
      const s = normalizeDualKey(m);
      const canon = DUAL_BLEND_ALIASES[s] || s;
      if (DUAL_BLEND_CANONICAL_TO_BAKE[canon]) return DUAL_BLEND_CANONICAL_TO_BAKE[canon];
      if (s.indexOf('nrml') >= 0 || s.indexOf('normal') >= 0) return 'nrml';
      if (s.indexOf('scrn') >= 0 || s.indexOf('screen') >= 0) return 'scrn';
      if (s.indexOf('lghn') >= 0 || s.indexOf('lighten') >= 0) return 'lghn';
      if (s.indexOf('ovrl') >= 0 || s.indexOf('overlay') >= 0) return 'ovrl';
      if (s.indexOf('drkn') >= 0 || s.indexOf('darken') >= 0) return 'drkn';
      return '';
    },
    /* 单一事实源静态契约门：对象/数组字面量含任一模式词或 switch 含 ≥2 模式词即检出，仅放行精确 file:hash64 白名单 */
    TABLE_SIGNATURES: Object.freeze([
      'abr.js:99e934e9d2b6c1e2',            // BLNM_MODES（PS 纹理混合白名单）
      'convert-report.js:634b22a06366e8fc', // 报告中文名称表
      'convert-report.js:567f20b41fec080c', // 报告中文名称表
      'convert-report.js:ad8e36e530aca893', // 报告近似说明表
      'krita.js:4f0d3d5dbd5b81e4'           // XML CompositeOp 默认参数元组
    ]),
    scanViolations: function (code, fname, extraSignatures) {
      const WORDS =
        'normal|multiply|darken|dken|lighten|screen|scrn|scren|overlay|ovrl|' +
        'colorburn|cbrn|linearburn|lbrn|colordodge|cldg|cddg|cdiv|lineardodge|lddg|' +
        'hardmix|hmix|hrdm|hardlight|hrdl|softlight|sftl|difference|diff|dfrn|' +
        'exclusion|xclu|excl|subtract|sbtr|sub|divide|div\\s*|linearheight|lhgt|hght|' +
        'nrml|mltp|drkn|lghn';
      const strRe = new RegExp('([\'"])(' + WORDS + ')\\1', 'i');
      const keyRe = new RegExp('(?:^|[{,\\s])(' + WORDS + ')\\s*:', 'i');
      const swRe = new RegExp('([\'"])(' + WORDS + ')\\1', 'gi');
      /** @param {string} s */
      function hash64(s) {
        let h1 = 0x811c9dc5 >>> 0, h2 = 0x01000193 >>> 0;
        for (let i = 0; i < s.length; i++) {
          const c = s.charCodeAt(i);
          h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
          h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
        }
        return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
      }
      /** @type {Record<string, boolean>} */
      const allow = {};
      const sigs = extraSignatures || this.TABLE_SIGNATURES || [];
      for (let a = 0; a < sigs.length; a++) allow[sigs[a]] = true;
      const clean = String(code || '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
      const file = String(fname || '?');
      const out = [];
      const lits = clean.match(/\{[^{}]{1,1500}\}|\[[^\[\]]{1,1500}\]/g) || [];
      for (let i = 0; i < lits.length; i++) {
        const lit = lits[i];
        if (lit.indexOf(';') >= 0) continue;
        if (!strRe.test(lit) && !keyRe.test(lit)) continue;
        const norm = lit.replace(/\s+/g, ' ').trim();
        const sig = file + ':' + hash64(norm);
        if (!allow[sig]) out.push(sig + ' ' + norm.slice(0, 80));
      }
      const swReBlock = /switch\s*\([^)]{0,80}\)\s*\{[^}]{0,1500}\}/g;
      let m;
      while ((m = swReBlock.exec(clean))) {
        const sw = m[0];
        const hits = sw.match(swRe) || [];
        if (hits.length < 2) continue;
        const swNorm = sw.replace(/\s+/g, ' ').trim();
        const swSig = file + ':' + hash64(swNorm);
        if (!allow[swSig]) out.push(swSig + ' ' + swNorm.slice(0, 80));
      }
      return out;
    }
  });

  /* ibisPaint 14.1.8 实测标定画布混合模式（第702-703轮6档 + 第715-719轮18档，共24档，仅收录原生实测枚举，不外推） */
  /** @type {Record<string, number>} */
  const IBIS_BLEND_TO_CODE = {
    normal: 0,
    add: 1, linear_dodge: 1, lineardodge: 1, plus: 1,
    multiply: 2,
    invert: 3,
    overlay: 5,
    subtract: 7,
    screen: 9,
    darken: 13,
    color_burn: 14, colorburn: 14,
    linear_burn: 15, linearburn: 15,
    darker_color: 16, darkercolor: 16,
    soft_light: 21, softlight: 21,
    hard_light: 22, hardlight: 22,
    linear_light: 24, linearlight: 24,
    pin_light: 25, pinlight: 25,
    difference: 27,
    exclusion: 28,
    divide: 29,
    luminosity: 37,
    hue: 39,
    saturation: 40,
    color: 41,
    vivid_light: 42, vividlight: 42,
    hard_mix: 43, hardmix: 43
  };
  /** @type {Record<number, string>} */
  const IBIS_CODE_TO_BLEND = {
    0: 'normal',
    1: 'add',
    2: 'multiply',
    3: 'invert',
    5: 'overlay',
    7: 'subtract',
    9: 'screen',
    13: 'darken',
    14: 'colorBurn',
    15: 'linearBurn',
    16: 'darkerColor',
    21: 'softLight',
    22: 'hardLight',
    24: 'linearLight',
    25: 'pinLight',
    27: 'difference',
    28: 'exclusion',
    29: 'divide',
    37: 'luminosity',
    39: 'hue',
    40: 'saturation',
    41: 'color',
    42: 'vividLight',
    43: 'hardMix'
  };
  /** @type {import('./types').IbisBlendRegistry} */
  ir.IBIS_BLEND = Object.freeze({
    toCode: function (name) {
      const k = String(name || '').toLowerCase().replace(/[\s-]+/g, '');
      return IBIS_BLEND_TO_CODE[k] !== undefined ? IBIS_BLEND_TO_CODE[k] : 0;
    },
    fromCode: function (code) {
      return IBIS_CODE_TO_BLEND[code] || 'normal';
    }
  });

  // 画布混合模式单一事实源（五端统一：Procreate / 画世界 f69 / Krita CompositeOp / Photoshop BlnM / ibisPaint）
  // R872. iPad Procreate 5.4.15, Rendering > Blend Mode. The numeric
  // selectors are separate from Grain and Dual Brush in Brush.archive.
  const CANVAS_PROCREATE = [
    ['normal', 0], ['multiply', 1], ['screen', 2], ['add', 3], ['lighten', 4],
    ['exclusion', 5], ['difference', 6], ['subtract', 7], ['linearBurn', 8],
    ['colorDodge', 9], ['colorBurn', 10], ['overlay', 11], ['hardLight', 12],
    ['color', 13], ['luminosity', 14], ['hue', 15], ['saturation', 16],
    ['softLight', 17], ['behind', 18], ['darken', 19], ['hardMix', 20],
    ['vividLight', 21], ['linearLight', 22], ['pinLight', 23], ['lighterColor', 24],
    ['darkerColor', 25], ['divide', 26]
  ];
  const GO_CANVAS = ['multiply','darken','colorBurn','linearBurn','darkerColor','normal',
    'lighten','screen','colorDodge','add','lighterColor','overlay','softLight','hardLight',
    'vividLight','linearLight','pinLight','hardMix','difference','exclusion','subtract',
    'divide','hue','saturation','color','luminosity','behind'];
  const CANVAS_BRU = [
    ['normal', 0], ['multiply', 1], ['screen', 2], ['add', 3], ['darken', 4],
    ['colorBurn', 5], ['colorDodge', 6], ['overlay', 7], ['softLight', 8],
    ['divide', 9], ['color', 10], ['luminosity', 11], ['saturation', 12]
  ];
  const CANVAS_KRITA = [
    ['normal', 'normal'], ['multiply', 'multiply'], ['screen', 'screen'], ['add', 'add'],
    ['darken', 'darken'], ['lighten', 'lighten'], ['overlay', 'overlay'],
    ['colorBurn', 'burn'], ['linearBurn', 'linear_burn'], ['colorDodge', 'dodge'],
    ['hardLight', 'hard_light'], ['softLight', 'soft_light_svg'], ['difference', 'diff'],
    ['exclusion', 'exclusion'], ['subtract', 'subtract'], ['divide', 'divide'],
    ['hue', 'hue'], ['saturation', 'saturation'], ['color', 'color'], ['luminosity', 'luminize'],
    ['darkerColor', 'darker color'], ['lighterColor', 'lighter color'],
    ['linearLight', 'linear light'], ['vividLight', 'vivid_light'], ['pinLight', 'pin_light'],
    ['hardMix', 'hard_mix_photoshop'], ['behind', 'behind']
  ];
  const CANVAS_PS = [
    ['normal', 'Nrml'], ['multiply', 'Mltp'], ['screen', 'Scrn'], ['add', 'Lddg'],
    ['darken', 'Drkn'], ['lighten', 'Lghn'], ['overlay', 'Ovrl'],
    ['colorBurn', 'CBrn'], ['linearBurn', 'lBrn'], ['colorDodge', 'CDdg'],
    ['hardLight', 'HrdL'], ['softLight', 'SftL'], ['difference', 'Dfrn'],
    ['exclusion', 'Xclu'], ['subtract', 'Sbtr'], ['divide', 'div '],
    ['hue', 'H   '], ['saturation', 'Strt'], ['color', 'Colr'], ['luminosity', 'Lmns'],
    ['darkerColor', 'dkCl'], ['lighterColor', 'lgCl'], ['linearLight', 'lLit'],
    ['vividLight', 'vLit'], ['pinLight', 'pLit'], ['hardMix', 'hMix']
  ];
  const PC_TO_CANVAS = new Map(CANVAS_PROCREATE.map(([k, v]) => [v, k]));
  const CANVAS_TO_PC = new Map(CANVAS_PROCREATE);
  const BRU_TO_CANVAS = new Map(CANVAS_BRU.map(([k, v]) => [v, k]));
  const CANVAS_TO_BRU = new Map(CANVAS_BRU);
  const KRITA_TO_CANVAS = new Map(CANVAS_KRITA.map(([k, v]) => [v, k]).concat([['soft_light', 'softLight'], ['color_burn', 'colorBurn'], ['color_dodge', 'colorDodge'], ['difference', 'difference']]));
  const CANVAS_TO_KRITA = new Map(CANVAS_KRITA);
  const PS_TO_CANVAS = new Map(CANVAS_PS.map(([k, v]) => [v.trim().toLowerCase(), k]).concat([['lbrn', 'linearBurn'], ['cldg', 'colorDodge'], ['hrdm', 'hardMix']]));
  const CANVAS_TO_PS = new Map(CANVAS_PS);
  const CANON_ALIAS = new Map(CANVAS_PROCREATE.map(([k]) => [k.toLowerCase(), k]).concat([
    ['lineardodge', 'add'], ['plus', 'add'], ['linear_dodge', 'add'],
    ['color_burn', 'colorBurn'], ['linear_burn', 'linearBurn'], ['color_dodge', 'colorDodge'],
    ['hard_light', 'hardLight'], ['soft_light', 'softLight'], ['soft_light_svg', 'softLight'],
    ['darker_color', 'darkerColor'], ['lighter_color', 'lighterColor'],
    ['linear_light', 'linearLight'], ['vivid_light', 'vividLight'], ['pin_light', 'pinLight'],
    ['hard_mix', 'hardMix'], ['diff', 'difference'], ['burn', 'colorBurn'], ['dodge', 'colorDodge'],
    ['invert', 'invert']
  ]));

  function canvasFromAny(val, source) {
    if (val === undefined || val === null || val === '') return undefined;
    if (typeof val === 'number' && Number.isFinite(val)) {
      const n = Math.round(val);
      if (source === 'gopaint') return Number.isInteger(val) ? GO_CANVAS[val] : undefined;
      if (source === 'bru') return BRU_TO_CANVAS.get(n);
      if (source === 'ibispaint') return ir.IBIS_BLEND.fromCode(n);
      return PC_TO_CANVAS.get(n);
    }
    const raw = String(val).trim();
    if (!raw) return undefined;
    if (source === 'krita') {
      const k = KRITA_TO_CANVAS.get(raw.toLowerCase());
      if (k) return k;
    }
    if (source === 'abr' || source === 'tpl') {
      const p = PS_TO_CANVAS.get(raw.toLowerCase());
      if (p) return p;
    }
    const lower = raw.toLowerCase().replace(/[\s-]+/g, '');
    return CANON_ALIAS.get(lower) || KRITA_TO_CANVAS.get(raw.toLowerCase()) || PS_TO_CANVAS.get(raw.toLowerCase());
  }

  function readBruCanvasCode(rawUnknown) {
    if (!Array.isArray(rawUnknown) || !rawUnknown.length) return undefined;
    let found;
    for (let i = 0; i < rawUnknown.length; i++) {
      const b = rawUnknown[i];
      if (!b || b.length < 3) continue;
      // protobuf varint field 69: tag = (69 << 3) | 0 = 552 = [0xa8, 0x04]
      if (b[0] !== 0xa8 || b[1] !== 0x04) continue;
      let val = 0, shift = 0, p = 2;
      while (p < b.length && shift < 35) {
        val |= (b[p] & 0x7f) << shift;
        if (!(b[p++] & 0x80)) break;
        shift += 7;
      }
      if (p !== b.length || found !== undefined) return undefined;
      found = val;
    }
    return found;
  }

  // R871: the eight Wet Mix sliders on Procreate and GoPaint use the
  // same order and sign. Neither Wet Edges nor pencil pressure gates them.
  const goWetSliders = [
    ['wetMixDilution','dynamicsMix'], ['wetMixCharge','dynamicsLoad'],
    ['wetMixAttack','dynamicsPressureMix'], ['wetMixPull','dynamicsWetAccumulation','wetEdgesAccumulation'],
    ['wetMixGrade','dynamicsMixSoftening'], ['wetMixBlur','dynamicsBlur'],
    ['wetMixBlurJitter','dynamicsBlurJitter'], ['wetMixWetnessJitter','dynamicsWetnessJitter']
  ];
  ir.goWetMix = function (brush) {
    const out = {}, toGo = brush.source === 'procreate';
    if (!toGo && brush.source !== 'gopaint') return out;
    for (const [go, pc, key = pc] of goWetSliders) {
      const n = toGo ? brush[key] : brush.gopaintProps?.[go];
      if (!Number.isFinite(n)) continue;
      const v = Math.max(go === 'wetMixGrade' ? -1 : 0, Math.min(1, toGo ? n : n / 100));
      if (toGo) out[go] = Math.round(v * 100);
      else out[pc] = v;
    }
    return out;
  };

  ir.CANVAS_BLEND = Object.freeze({
    fromAny: canvasFromAny,
    fromBrush: function (brush) {
      if (!brush) return undefined;
      if (brush.canvasBlendMode !== undefined) {
        const c = canvasFromAny(brush.canvasBlendMode);
        if (c !== undefined) return c;
      }
      if (brush.source === 'bru') {
        const code = readBruCanvasCode(brush._rawUnknown);
        if (code !== undefined) return BRU_TO_CANVAS.get(code);
      }
      if (brush.blendMode !== undefined) return canvasFromAny(brush.blendMode, brush.source);
      return undefined;
    },
    toGoPaint: function (val, source) {
      const i = GO_CANVAS.indexOf(canvasFromAny(val, source));
      return i >= 0 ? i : undefined;
    },
    toProcreate: function (val, source) {
      const c = canvasFromAny(val, source);
      return c !== undefined ? CANVAS_TO_PC.get(c) : undefined;
    },
    toBru: function (val, source) {
      const c = canvasFromAny(val, source);
      return c !== undefined ? CANVAS_TO_BRU.get(c) : undefined;
    },
    toKrita: function (val, source) {
      const c = canvasFromAny(val, source);
      return (c !== undefined && CANVAS_TO_KRITA.get(c)) || 'normal';
    },
    toPhotoshop: function (val, source) {
      const c = canvasFromAny(val, source);
      return (c !== undefined && CANVAS_TO_PS.get(c)) || 'Nrml';
    },
    toIbis: function (val, source) {
      const c = canvasFromAny(val, source);
      if (c !== undefined) return ir.IBIS_BLEND.toCode(c);
      return typeof val === 'string' ? ir.IBIS_BLEND.toCode(val) : 0;
    }
  });

  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = ir;
  else root.BC = Object.assign(root.BC || {}, { ir: ir });
})(typeof globalThis !== 'undefined' ? globalThis : this);
