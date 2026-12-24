/* BrushConv IR（中间值）—— Phase 1 影子层（browser + node）
 *
 * 规范见 docs/IR_规范.md。这一层**只装物理量**：单位、量程、中性写死；
 * 任何「某个 App 会怎么歪」的补偿系数都不许进来（那是 core/models/<target>.js 的事）。
 *
 * Phase 1 的定位：**影子模式**。生产代码不调用它；由 test/ir_shadow_test.js 拿它和真实
 * 写出结果逐项比对，用来发现「有人改了 convert.js 的换算式但没同步这里」的漂移。
 * 它证明的是**两处实现一致**，不是「标定正确」——后者只能靠真机读数。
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

  /* ---------- 跨格式双笔刷混合模式单一事实源（第469轮收拢） ----------
     统一 abr.js / bru.js / procreate.js / convert.js 四处双笔混合码与别名映射。 */
  const DUAL_BLEND_PROCREATE_NAMES = Object.freeze([
    'normal', 'multiply', 'screen', 'add', 'lighten', 'exclusion',
    'difference', 'subtract', 'linearBurn', 'colorDodge', 'colorBurn', 'overlay',
    'hardLight', 'color', 'luminosity', 'hue', 'saturation', 'softLight',
    'darken', 'darken', 'lighten', 'colorDodge', 'overlay', 'overlay',
    'overlay', 'hardMix', 'divide', 'normal', 'normal'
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
    div: 'divide', divide: 'divide',
    lhgt: 'linearheight', hght: 'linearheight', linearheight: 'linearheight'
  });
  /** @type {Readonly<Record<string, number>>} */
  const DUAL_BLEND_PROCREATE_CODES = Object.freeze({
    nrml: 0, normal: 0, mltp: 1, multiply: 1, scrn: 2, screen: 2,
    add: 3, lineardodge: 3, lddg: 3, lghn: 4, lighten: 4, excl: 5, xclu: 5, exclusion: 5,
    dfrn: 6, diff: 6, difference: 6, sub: 7, sbtr: 7, subtract: 7, linearburn: 8, lbrn: 8,
    cddg: 9, cldg: 9, colordodge: 9, cbrn: 10, colorburn: 10, ovrl: 11, overlay: 11,
    hrdl: 12, hardlight: 12, sftl: 17, softlight: 17, drkn: 19, darken: 19,
    hmix: 25, hardmix: 25, div: 26, divide: 26
  });
  const DUAL_BLEND_LEGACY_NUM_NAMES = Object.freeze([
    'normal', 'darken', 'multiply', 'colorBurn', 'linearBurn', 'lighten',
    'screen', 'hardMix', 'overlay', 'softLight', 'hardLight', 'difference'
  ]);
  // Photoshop 原生双笔的 BlnM 长名不是跨格式回退码。只有读取到的原值未改时才保留。
  const DUAL_BLEND_ABR_NATIVE_IDS = new Set(['hardMix', 'linearBurn', 'linearHeight', 'CDdg']);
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
    2: 'scrn', 3: 'add', 4: 'lghn', 20: 'lghn', 9: 'cdiv', 21: 'cdiv', 26: 'div',
    5: 'excl', 6: 'diff', 7: 'sub',
    11: 'ovrl', 22: 'ovrl', 23: 'ovrl', 24: 'ovrl', 12: 'hrdl', 17: 'sftl', 25: 'hmix',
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
  /** @type {import('./types').DualBlendRegistry} */
  ir.DUAL_BLEND = Object.freeze({
    PROCREATE_NAMES: DUAL_BLEND_PROCREATE_NAMES,
    PROCREATE_UNMAPPED_BRU: DUAL_BLEND_PROCREATE_UNMAPPED_BRU,
    PROCREATE_CODES: DUAL_BLEND_PROCREATE_CODES,
    BRU_NAMES: DUAL_BLEND_BRU_NAMES,
    CSP_NAMES: DUAL_BLEND_CSP_NAMES,
    ALIASES: DUAL_BLEND_ALIASES,
    canonicalName: canonicalDualBlendName,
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
    toProcreateCode: function (value) {
      const k = normalizeDualKey(value);
      if (DUAL_BLEND_PROCREATE_CODES[k] !== undefined) return DUAL_BLEND_PROCREATE_CODES[k];
      const canon = DUAL_BLEND_ALIASES[k];
      return (canon && DUAL_BLEND_PROCREATE_CODES[canon] !== undefined) ? DUAL_BLEND_PROCREATE_CODES[canon] : 0;
    },
    toAbrBlendName: function (value, source, fallback) {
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
      'export-abr.js:05f096727bc3a819',     // pcToPs（纹理混合模式映射）
      'procreate.js:2c2fc0820a18fa62',      // psMap（纹理混合模式映射）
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

  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = ir;
  else root.BC = Object.assign(root.BC || {}, { ir: ir });
})(typeof globalThis !== 'undefined' ? globalThis : this);
