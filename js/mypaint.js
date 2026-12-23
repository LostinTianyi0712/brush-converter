/* MyPaint brush format: .myb (JSON settings document) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;

  function isMyb(bytes) {
    if (!bytes || bytes.length < 8) return false;
    // JSON object with a "settings" object
    let txt;
    try {
      txt = util.utf8Decode(bytes.subarray(0, Math.min(bytes.length, 4096)));
    } catch (e) {
      return false;
    }
    const t = txt.replace(/^\uFEFF/, '').trim();
    if (t.charAt(0) !== '{') return false;
    return /"settings"\s*:/.test(txt) && /"(version|parent_brush_name|comment)"\s*:/.test(txt);
  }

  function num(settings, key, fallback) {
    const item = settings && settings[key];
    if (item === undefined || item === null) return fallback;
    const v = typeof item === 'number' ? item : (item && typeof item.base_value === 'number' ? item.base_value : NaN);
    return isFinite(v) ? v : fallback;
  }

  function curveRange(settings, key) {
    const item = settings && settings[key];
    const inputs = item && item.inputs;
    const pressure = inputs && inputs.pressure;
    if (!pressure || !pressure.length) return null;
    let lo = Infinity, hi = -Infinity;
    for (const pt of pressure) {
      if (!pt || pt.length < 2) continue;
      if (pt[1] < lo) lo = pt[1];
      if (pt[1] > hi) hi = pt[1];
    }
    if (!isFinite(lo) || !isFinite(hi)) return null;
    return { lo: lo, hi: hi };
  }

  // libmypaint adds each input's curve value to base_value.
  function pressurePoints(settings, key) {
    const item=settings && settings[key], pts=item && item.inputs && item.inputs.pressure;
    return Array.isArray(pts) ? pts.filter(function(p){return Array.isArray(p) && p.length>=2 && Number.isFinite(p[0]) && Number.isFinite(p[1]);}) : [];
  }
  function atPressure(settings, key, p, fallback) {
    const base=num(settings,key,fallback), pts=pressurePoints(settings,key);
    if(pts.length<2)return base;
    let i=1;
    while(i<pts.length-1 && p>pts[i][0])i++;
    const a=pts[i-1],b=pts[i];
    return base+(a[0]===b[0]?a[1]:a[1]+(b[1]-a[1])*(p-a[0])/(b[0]-a[0]));
  }

  // libmypaint brushsettings.json: 0..200 dabs per axis. count_dabs_to
  // adds both rates when actual radius equals base radius. Prefer actual
  // radius for new presets, keeping pressure-dependent spacing where possible.
  function dabRates(spacing, previousBasic) {
    const pct = spacing === undefined ? 10 : spacing > 0 ? clamp(spacing, 0.125, 200) : 1;
    const total = 50 / pct;
    const basic = clamp(previousBasic, Math.max(0, total - 200), Math.min(200, total));
    return {actual:total - basic, basic};
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* smudge 的压感曲线点：校验形状（2..64 点、有限值、x 单调）并复制，避免共享源数组。 */
  function validSmudgePoints(pts) {
    if (!Array.isArray(pts) || pts.length < 2 || pts.length > 64) return null;
    const out = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (!Array.isArray(p) || p.length < 2 || !isFinite(p[0]) || !isFinite(p[1])) return null;
      if (i > 0 && p[0] < out[i - 1][0]) return null;
      out.push([Number(p[0]), Number(p[1])]);
    }
    if (!(out[0][0] < out[out.length - 1][0])) return null;
    return out;
  }

  /* 有效响应点：在压力 0/1 与每个原始节点处求 base + 曲线，再夹到 libmypaint 的 0..1。
     仅用于读侧事实展示和后续标定，不拿来猜目标软件曲线。 */
  function effectiveSmudgePoints(base, points) {
    const pts = validSmudgePoints(points);
    if (!pts) return [];
    const xs = new Map();
    xs.set(0, 0);
    xs.set(1, 1);
    for (const p of pts) {
      const x = clamp(p[0], 0, 1);
      xs.set(x, 0);
    }
    const tmp = { smudge: { base_value: base, inputs: { pressure: pts } } };
    const exact = new Map();
    for (const p of pts) {
      const x = clamp(p[0], 0, 1);
      if (p[0] >= 0 && p[0] <= 1 && !exact.has(x)) exact.set(x, p[1]);
    }
    return Array.from(xs.keys()).sort(function (a, b) { return a - b; }).map(function (x) {
      /* 节点处直接取原始 y，避免折线插值在端点产生 2.7e-17 的浮点噪声。 */
      const y = exact.has(x) ? exact.get(x) : atPressure(tmp, 'smudge', x, base);
      return [x, clamp(base + y, 0, 1)];
    });
  }

  function samePointList(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!Array.isArray(a[i]) || !Array.isArray(b[i]) || a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
    }
    return true;
  }

  /* 最小直径的 MyPaint 表示：0 不能直接写成 log(0)（JSON 会变 null）；
     用 1e-7 作为可编码的“零半径”端点，读取时 ≤1e-6 归回 0。 */
  const MIN_SIZE_RATIO_REPR = 1e-7;
  const MIN_SIZE_RATIO_ZERO_READ = 1e-6;

  function parseMyb(bytes, fileName) {
    const warnings = [];
    let doc;
    try {
      doc = JSON.parse(util.utf8Decode(bytes));
    } catch (e) {
      throw new Error('MyPaint 笔刷 JSON 解析失败：' + e.message);
    }
    const settings = doc.settings || {};
    const radiusLog = num(settings, 'radius_logarithmic', 1.0);
    const radius = Math.exp(radiusLog);
    let sizePx = clamp(radius * 2, 1, 4000);
    const hardness = clamp(num(settings, 'hardness', 0.5), 0, 1);
    const {opacity, minOpacity, flowPct} = opacitySamples(settings);
    const dabs = num(settings, 'dabs_per_actual_radius', 5.82)+num(settings,'dabs_per_basic_radius',0);
    const spacingPct = clamp(100 / (2 * Math.max(0.05, dabs)), 0.125, 200);
    const smudge = num(settings, 'smudge', 0);
    // Pressure modifiers are additive and may activate smudge at base_value=0.
    // Track the presence separately for reports; do not guess a static replacement.
    const smudgePoints = pressurePoints(settings, 'smudge');
    const smudgeRawPoints = validSmudgePoints(smudgePoints.length === (settings.smudge && settings.smudge.inputs && Array.isArray(settings.smudge.inputs.pressure) ? settings.smudge.inputs.pressure.length : -1) ? smudgePoints : null) || [];
    const smudgePressure = smudgeRawPoints.length >= 2 && curveVaries(smudgeRawPoints);
    const smudgePressureBase = clamp(smudge, 0, 1);
    const smudgeEffective = smudgeRawPoints.length ? effectiveSmudgePoints(smudgePressureBase, smudgeRawPoints) : [];
    const eraser = num(settings, 'eraser', 0);
    const ratio = num(settings, 'elliptical_dab_ratio', 1);
    const angle = num(settings, 'elliptical_dab_angle', 90);
    const roundness = clamp(100 / Math.max(1,ratio), 5, 100);
    const sizeCurve = curveRange(settings, 'radius_logarithmic');
    const opacityVaries = opacity-minOpacity>0.000001;
    let minSizeRatio = 1;
    let minOpacityRatio = 1;
    let pressure = false;
    if (sizeCurve) {
      const loR = Math.exp(sizeCurve.lo), hiR = Math.exp(sizeCurve.hi);
      if (hiR > loR) {
        const sizeRatio = loR / hiR;
        /* 0 半径在 log 轴上无法写成 -Infinity：≤1e-6 的端点统一读回 0；
           其余值按原比例保留（旧版 0.02 下限会把 0 / 1% 的最小直径读成 2%）。 */
        minSizeRatio = !isFinite(sizeRatio) || sizeRatio <= MIN_SIZE_RATIO_ZERO_READ
          ? 0 : clamp(sizeRatio, 0, 1);
        pressure = true;
      }
      sizePx=clamp(Math.exp(radiusLog+sizeCurve.hi)*2,1,4000);
    }
    if (opacityVaries) {
      minOpacityRatio = opacity>0 ? clamp(minOpacity/opacity,0,1) : 1;
      pressure = true;
    }
    // 本工具导出的文件用 parent_brush_name='brushconv/<名字>' 存显示名；真实 MyPaint 文件里
    // parent_brush_name 是内置父笔刷名（如 ink），应以文件名为主，避免整批被冠成同一个名字。
    const parentRaw = doc.parent_brush_name ? String(doc.parent_brush_name) : '';
    // 只剥本工具的前缀 'brushconv/'；不能 split('/').pop()，否则名字本身含 '/'（如「勾线/草稿」）会被截成后半截（#281）
    const parentName = parentRaw.replace(/^brushconv\//, '');
    const name = (/^brushconv\//.test(parentRaw) ? parentName : (fileName || parentName || 'mypaint'))
      .replace(/\.[^.]+$/, '');
    if (smudge > 0) warnings.push('MyPaint 混色比例已读取；跨引擎混色效果仍需验证');
    if (eraser > 0) warnings.push('MyPaint 橡皮模式已读取；不支持该模式的目标需手动切换橡皮工具');
    if(num(settings,'dabs_per_second',0)>0)warnings.push('该 MyPaint 笔刷含按时间喷点，静态间距只按基础/实际半径采样密度估算');
    const offsetRandom = Math.max(0, num(settings, 'offset_by_random', 0));
    const scatterPct = clamp(offsetRandom * 100, 0, 1000);
    const sizeJitterPct = clamp(Math.max(0, num(settings, 'radius_by_random', 0)) * 100, 0, 100);
    const colorJitterHue = clamp(Math.abs(num(settings, 'change_color_h', 0)), 0, 1);
    const colorJitterSat = clamp(Math.max(Math.abs(num(settings, 'change_color_hsl_s', 0)), Math.abs(num(settings, 'change_color_hsv_s', 0))), 0, 1);
    const colorJitterVal = clamp(Math.max(Math.abs(num(settings, 'change_color_v', 0)), Math.abs(num(settings, 'change_color_l', 0))), 0, 1);
    const colorDynamicsOn = colorJitterHue > 0.001 || colorJitterSat > 0.001 || colorJitterVal > 0.001;
    const smoothingStrength = clamp(Math.max(0, num(settings, 'slow_tracking', 0)) / 2, 0, 1);
    const result = {
      brushes: [{
        name: name,
        tip: null,
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: opacity,
        ...(flowPct === undefined ? {} : {flowPct}),
        hardness: hardness,
        angle: angle,
        roundness: roundness,
        pressure: pressure,
        pressureSize: !!sizeCurve && sizeCurve.hi>sizeCurve.lo,
        minSizeRatio: minSizeRatio,
        pressureOpacity: opacityVaries,
        minOpacityRatio: minOpacityRatio,
        scatterOn: scatterPct > 0.01,
        scatterPct: scatterPct,
        sizeJitterPct: sizeJitterPct,
        colorDynamicsOn: colorDynamicsOn,
        colorJitterHue: colorJitterHue,
        colorJitterSat: colorJitterSat,
        colorJitterVal: colorJitterVal,
        smoothingStrength: smoothingStrength,
        smudgeOn: smudge > 0,
        smudgeAmount: clamp(smudge, 0, 1),
        smudgePressureBase: smudgePressureBase,
        smudgePressurePointsRaw: smudgeRawPoints,
        smudgeEffectivePoints: smudgeEffective,
        smudgeLength: num(settings, 'smudge_length', 0.5),
        smudgeRadiusLog: num(settings, 'smudge_radius_log', 0),
        ...(smudgePressure ? { _mypaintPressureSmudge: true } : {}),
        eraser: eraser > 0,
        eraserAmount: eraser > 0 ? clamp(eraser, 0, 1) : undefined,
        _mybFlowEditable: flowPct !== undefined || unityGate(settings, pressurePoints(settings, 'opaque_multiply')),
        _rawMyb: bytes,
        source: 'mypaint'
      }],
      warnings: warnings
    };
    result.brushes[0]._rawBrushState = util.brushFingerprint(result.brushes[0]);
    return result;
  }

  function setting(base, inputs) {
    return { base_value: base, inputs: inputs || {} };
  }

  function near(a, b, tol) {
    return Math.abs(a - b) <= (tol || 1e-4) * Math.max(1, Math.abs(a), Math.abs(b));
  }

  function deepEq(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b) return false;
    if (!a || !b || typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      if (ka[i] !== kb[i]) return false;
      if (!deepEq(a[ka[i]], b[kb[i]])) return false;
    }
    return true;
  }

  /* 常数曲线不是「压感响应」而是固定偏移（或落笔门控）。关压感时把这类曲线
     一起摘掉会改笔刷外形，所以只在曲线真的随压感变化时才摘。 */
  function curveVaries(points) {
    if (!points || !points.length) return false;
    let lo = Infinity, hi = -Infinity;
    for (const p of points) {
      if (!p || p.length < 2 || !isFinite(p[1])) continue;
      if (p[1] < lo) lo = p[1];
      if (p[1] > hi) hi = p[1];
    }
    return isFinite(lo) && isFinite(hi) && hi - lo > 1e-9;
  }

  /* 【第302轮（作者：Claude）R302-04】Procreate 压感曲线工具：按 x 排序、折线求值、挑 ≤max 个采样点 */
  function procreateCurve(brush, key) {
    const all = brush && brush.procreatePressureCurves;
    const pts = all && all[key];
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const out = pts.filter(function (p) { return Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]); })
      .map(function (p) { return [clamp(p[0], 0, 1), clamp(p[1], 0, 1)]; })
      .sort(function (a, b) { return a[0] - b[0]; });
    return out.length >= 2 ? out : null;
  }
  function curveAt(pts, x) {
    if (x <= pts[0][0]) return pts[0][1];
    for (let i = 1; i < pts.length; i++) {
      if (x <= pts[i][0]) {
        const a = pts[i - 1], b = pts[i], span = b[0] - a[0];
        return span > 1e-12 ? a[1] + (b[1] - a[1]) * (x - a[0]) / span : b[1];
      }
    }
    return pts[pts.length - 1][1];
  }
  function curveXs(pts, max) {
    let xs = [0].concat(pts.map(function (p) { return p[0]; }), [1]);
    xs = xs.filter(function (x, i) { return xs.indexOf(x) === i; }).sort(function (a, b) { return a - b; });
    if (xs.length > max) {
      const keep = [];
      for (let i = 0; i < max; i++) keep.push(xs[Math.round(i * (xs.length - 1) / (max - 1))]);
      xs = keep.filter(function (x, i) { return keep.indexOf(x) === i; });
    }
    return xs;
  }

  function dropCurve(settings, key) {
    const cur = settings[key];
    if (cur && typeof cur === 'object' && cur.inputs && cur.inputs.pressure) delete cur.inputs.pressure;
  }

  function addCurve(settings, key, points) {
    const cur = settings[key];
    if (cur && typeof cur === 'object') {
      if (!cur.inputs) cur.inputs = {};
      cur.inputs.pressure = points;
    } else {
      settings[key] = { base_value: typeof cur === 'number' ? cur : 0, inputs: { pressure: points } };
    }
  }

  function setBase(settings, key, value) {
    const cur = settings[key];
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) { cur.base_value = value; return; }
    settings[key] = { base_value: value, inputs: {} };
  }

  function encodeMinSizeRatio(v) {
    const r = Number(v);
    if (!isFinite(r) || r <= 0) return MIN_SIZE_RATIO_REPR;
    return clamp(r, 0, 1);
  }

  // With linearization off libmypaint computes per-dab alpha = opaque * opaque_multiply.
  // Keep the latter constant after pen-down. Only split this exact, independent
  // response; native pressure/speed curves may instead modulate combined opacity.
  function flowGate(flow) {
    return setting(flow, {pressure: [[0, -flow], [0.0001, 0], [1, 0]]});
  }
  function unityGate(settings, pts) {
    const mul = settings.opaque_multiply;
    return num(settings, 'opaque_linearize', NaN) === 0 && num(settings, 'opaque_multiply', NaN) === 0 &&
      pts.length === 3 && mul.inputs.pressure.length === 3 && Object.keys(mul.inputs).length === 1 &&
      pts[0][0] === 0 && pts[0][1] === 0 && pts[1][0] === 0.0001 && pts[1][1] === 1 &&
      pts[2][0] === 1 && pts[2][1] === 1;
  }
  function dabFlow(settings, pts) {
    const mul = settings.opaque_multiply, f = num(settings, 'opaque_multiply', NaN);
    if (num(settings, 'opaque_linearize', NaN) !== 0 || !(f >= 0 && f <= 1) ||
        pts.length !== 3 || mul.inputs.pressure.length !== 3 || Object.keys(mul.inputs).length !== 1 ||
        pts[0][0] !== 0 || pts[0][1] !== -f || pts[1][0] !== 0.0001 || pts[1][1] !== 0 ||
        pts[2][0] !== 1 || pts[2][1] !== 0) return undefined;
    return f;
  }

  /* 与 parseMyb 的不透明度采样完全同口径：供 patchMyb 改 opacity / minOpacityRatio
     时求当前响应、缩 full response、重映射最小端，避免只动 base 或整条乘系数算错。 */
  function opacitySamples(settings) {
    const opPts = pressurePoints(settings, 'opaque');
    const mulPts = pressurePoints(settings, 'opaque_multiply');
    const flowPct = dabFlow(settings, mulPts);
    const multiplier = p => flowPct === undefined ? atPressure(settings, 'opaque_multiply', p, 1) : 1;
    const gate = flowPct !== undefined || mulPts.length >= 3 && mulPts[0][0] === 0 && mulPts[0][1] === 0 &&
      mulPts[1][0] > 0 && mulPts[1][0] <= 0.0001;
    const minPressure = gate ? mulPts[1][0] : 0;
    const pressures = [minPressure, 1].concat(opPts.concat(mulPts).map(function (p) { return p[0]; }))
      .filter(function (p) { return p >= minPressure && p <= 1; });
    // Between native control points both factors are affine, so their product
    // can peak inside a segment. Include the vertex before clipping alpha.
    if (opPts.length >= 2 && mulPts.length >= 2 && flowPct === undefined) {
      const knots = [...new Set(pressures)].sort((a,b) => a-b);
      for (let i = 1; i < knots.length; i++) {
        const x = knots[i-1], y = knots[i];
        const a = atPressure(settings, 'opaque', x, 1), b = multiplier(x);
        const da = atPressure(settings, 'opaque', y, 1) - a, db = multiplier(y) - b;
        if (da * db >= 0) continue;
        const t = -(a * db + b * da) / (2 * da * db);
        if (t > 0 && t < 1) pressures.push(x + t * (y - x));
      }
    }
    const raw = pressures.map(function (p) {
      return Math.max(0, atPressure(settings, 'opaque', p, 1)) * multiplier(p);
    });
    const observed = raw.map(function (v) { return clamp(v, 0, 1); });
    const mults = pressures.map(multiplier);
    return {
      pressures: pressures, observed: observed, flowPct, multiplier,
      opacity: Math.max.apply(null, observed), minOpacity: Math.min.apply(null, observed),
      maxRaw: Math.max.apply(null, raw), maxMultiply: Math.max.apply(null, mults)
    };
  }

  /* 缩放某条加性响应的 base 与各 pressure 点（opaque 只缩放它自己，不碰乘积另一侧）。 */
  function scaleResponse(settings, key, factor) {
    if (!isFinite(factor) || factor < 0) return;
    const cur = settings[key];
    if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
      if (typeof cur.base_value === 'number') cur.base_value *= factor;
      const pts = cur.inputs && cur.inputs.pressure;
      if (Array.isArray(pts)) {
        for (const p of pts) {
          if (Array.isArray(p) && p.length >= 2 && typeof p[1] === 'number' && isFinite(p[1])) p[1] *= factor;
        }
      }
    } else {
      const base = typeof cur === 'number' && isFinite(cur) ? cur : 1;
      settings[key] = { base_value: base * factor, inputs: {} };
    }
  }

  function ensureCurveItem(settings, key) {
    let cur = settings[key];
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
      cur = { base_value: typeof cur === 'number' && isFinite(cur) ? cur : 1, inputs: {} };
      settings[key] = cur;
    }
    if (!cur.inputs || typeof cur.inputs !== 'object') cur.inputs = {};
    return cur;
  }

  /* 把某条压力响应的最小/最大映射到 newLo/newHi，保持最大端与最小端对应压力点不动。
     优先保住原 base（曲线点值非负、且能保住落笔门控）；否则以 newLo 为新 base。
     原响应恒定时按 pMin→pMax 线性构造曲线（包括在 opaque_multiply 上新建曲线）。 */
  function remapResponseRange(settings, key, pMin, pMax, newLo, newHi) {
    const item = ensureCurveItem(settings, key);
    const baseOld = num(settings, key, 1);
    const oldPts = pressurePoints(settings, key).map(function (p) { return [p[0], p[1]]; });
    const oldAtMin = atPressure(settings, key, pMin, 1);
    const oldAtMax = atPressure(settings, key, pMax, 1);
    const span = oldAtMax - oldAtMin;
    const ptsMap = new Map();
    if (!(Math.abs(span) > 1e-12)) {
      /* 响应恒定：保留 pMin 之前的门控点，在 pMin..pMax 上线性铺开新范围。 */
      const newBase = newLo;
      for (const p of oldPts) {
        if (p[0] < pMin - 1e-12) {
          ptsMap.set(p[0], p[1]);
        } else if (p[0] <= pMax + 1e-12) {
          ptsMap.set(p[0], (newHi - newLo) * clamp((p[0] - pMin) / (pMax - pMin), 0, 1));
        } else {
          ptsMap.set(p[0], newHi - newLo);
        }
      }
      ptsMap.set(pMin, 0);
      ptsMap.set(pMax, newHi - newLo);
      item.base_value = newBase;
    } else {
      const keepBase = newLo >= baseOld - 1e-12 && newHi >= baseOld - 1e-12;
      const newBase = keepBase ? baseOld : newLo;
      const mapOld = function (v) { return newLo + (v - oldAtMin) * ((newHi - newLo) / span); };
      for (const p of oldPts) {
        if (p[0] < pMin - 1e-12) {
          ptsMap.set(p[0], p[1]);
        } else if (p[0] <= pMax + 1e-12) {
          /* 点上的实际响应 = baseOld + 曲线值（曲线加成在 base 上）。 */
          ptsMap.set(p[0], mapOld(baseOld + p[1]) - newBase);
        } else {
          ptsMap.set(p[0], mapOld(baseOld + p[1]) - newBase);
        }
      }
      ptsMap.set(pMin, newLo - newBase);
      ptsMap.set(pMax, newHi - newBase);
      item.base_value = newBase;
    }
    item.inputs.pressure = Array.from(ptsMap.entries())
      .sort(function (a, b) { return a[0] - b[0]; })
      .map(function (e) { return [e[0], e[1]]; });
  }

  function remapMinOpacityRatio(settings, desiredRatio) {
    const st = opacitySamples(settings);
    if (!(st.opacity > 1e-9)) return;
    const ps = st.pressures, obs = st.observed;
    let iMin = 0, iMax = 0;
    for (let i = 1; i < ps.length; i++) {
      if (obs[i] < obs[iMin] - 1e-12 || (Math.abs(obs[i] - obs[iMin]) <= 1e-12 && ps[i] < ps[iMin])) iMin = i;
      if (obs[i] > obs[iMax] + 1e-12 || (Math.abs(obs[i] - obs[iMax]) <= 1e-12 && ps[i] > ps[iMax])) iMax = i;
    }
    let pMin = ps[iMin], pMax = ps[iMax];
    if (!(pMax > pMin)) { pMin = 0; pMax = 1; }
    const effOpaque = function (p) { return Math.max(0, atPressure(settings, 'opaque', p, 1)); };
    const effMultiply = st.multiplier;
    const rangeOf = function (fn) {
      let lo = Infinity, hi = -Infinity;
      for (const p of ps) { const v = fn(p); if (v < lo) lo = v; if (v > hi) hi = v; }
      return hi - lo;
    };
    const oRange = rangeOf(effOpaque), mRange = rangeOf(effMultiply);
    /* 优先改当前真正承担压力变化的一侧；两侧都恒定时改 opaque_multiply。 */
    const key = st.flowPct === undefined && ((mRange >= oRange && mRange > 1e-12) || oRange <= 1e-12)
      ? 'opaque_multiply' : 'opaque';
    const otherIsOpaque = key === 'opaque_multiply';
    const otherAtMin = otherIsOpaque ? effOpaque(pMin) : effMultiply(pMin);
    const otherAtMax = otherIsOpaque ? effOpaque(pMax) : effMultiply(pMax);
    if (!(otherAtMin > 1e-9) || !(otherAtMax > 1e-9)) return;
    const targetMin = st.opacity * clamp(desiredRatio, 0, 1);
    const newLo = targetMin / otherAtMin;
    const newHi = st.opacity / otherAtMax;
    if (!isFinite(newLo) || !isFinite(newHi) || newHi < newLo - 1e-9) return;
    remapResponseRange(settings, key, pMin, pMax, newLo, newHi);
  }

  /* 源文档缩进/结尾换行照抄，未改动时能逐字节还原 */
  function docLayout(text) {
    const m = /\n([ \t]+)/.exec(text);
    return {
      indent: m ? m[1] : '    ',
      eol: /\n$/.test(text) ? '\n' : '',
      /* MyPaint 自己的 writer 在逗号后留一个空格（`, \n`）：照抄这个习惯，
         改动过的笔刷重新导出时 diff 才只剩真正改了的字段 */
      commaSpace: /,\s\n/.test(text)
    };
  }

  /* 原位改写：源是 .myb 时只改「与 brush 参数对得上」的那几项，其余键（
     压感曲线、随机输入、元数据、MyPaint 新增设置）原样保留。
     直接整份重建会丢掉源文档 400+ 项（真实样本 Blender.myb 574 项只剩 154 项），
     压感/速度/角度曲线全没，等于把笔刷压扁成一个圆点。 */
  function patchMyb(brush, opts) {
    const raw = brush._rawMyb;
    const text = util.utf8Decode(raw);
    const doc = JSON.parse(text);
    if (!doc.settings || typeof doc.settings !== 'object') doc.settings = {};
    const settings = doc.settings;
    const src = parseMyb(raw).brushes[0];
    const layout = docLayout(text);
    // Read-back values are intentionally generalized; they can be clamped
    // or combine multiple native slots. Only actual edits may replace them.
    const changed = key => brush[key] !== undefined && (typeof brush[key] === 'number' && typeof src[key] === 'number'
      ? !near(brush[key], src[key], 1e-9) : brush[key] !== src[key]);

    /* 压感开关：pressureSize/pressureOpacity=false 表示「这次导出不要压感」，
       必须真把源曲线摘掉（否则强制关压感的导出会原样留下源曲线）。
       摘曲线时把曲线带来的偏移折进 base，否则尺寸/不透明度会跟着曲线一起飞。 */
    const sizePress = brush.pressureSize === undefined ? brush.pressure : brush.pressureSize;
    /* 不透明度这里只认「导出时明确要求关压感」：
       MyPaint 的 opaque_multiply 很多笔刷自带一个落笔门控曲线（0→1 立刻拉满），
       读侧算出来 pressureOpacity=false（因为整条笔刷不透明度不随压感变），
       拿它当「用户关掉了压感」去摘曲线，会把门控一起摘掉——落笔会多一个圆点。
       明确关压感只有一条可靠信号：调用方传了 opts.pressure === false。 */
    const opPress = (opts && opts.pressure === false) || (src.pressureOpacity === true && brush.pressureOpacity === false) ? false : true;

    /* 半径：保留源曲线形状，只平移/缩放让顶部落在目标尺寸 */
    const sizePx = clamp(brush.sizePx === undefined ? src.sizePx : brush.sizePx, 1, 4000);
    const radius = sizePx / 2;
    const item = settings.radius_logarithmic;
    const pts = item && item.inputs && Array.isArray(item.inputs.pressure) && item.inputs.pressure.length
      ? item.inputs.pressure : null;
    let hi = -Infinity, lo = Infinity;
    if (pts) {
      for (const p of pts) {
        if (!p || p.length < 2 || !isFinite(p[1])) continue;
        if (p[1] > hi) hi = p[1];
        if (p[1] < lo) lo = p[1];
      }
    }
    if (!Number.isFinite(hi) || !Number.isFinite(lo)) { hi = 0; lo = 0; }
    const baseOld = num(settings, 'radius_logarithmic', 1.0);
    const sizeCurveVaries = !!pts && hi - lo > 1e-9;
    /* 关压感且曲线确实在动：曲线摘掉，偏移折进 base。
       关压感但曲线是常数：曲线留着（那是固定偏移/门控），偏移照常折进 base。 */
    const baseNew = (sizePress === false && sizeCurveVaries)
      ? Math.log(radius)
      : changed('sizePx') ? baseOld + Math.log(sizePx / src.sizePx) : baseOld;
    /* 没改动就别碰：1e-16 的浮点噪声也算「改了」，会让未编辑的笔刷重新导出后
       与源文件不一致，还会把 diff 工具刷成红的。 */
    if (!near(baseNew, baseOld, 1e-12)) setBase(settings, 'radius_logarithmic', baseNew);
    if (pts && sizePress === false) {
      if (sizeCurveVaries) dropCurve(settings, 'radius_logarithmic');
    } else if (sizeCurveVaries && changed('minSizeRatio')) {
      const minR = encodeMinSizeRatio(brush.minSizeRatio === undefined ? src.minSizeRatio : brush.minSizeRatio);
      const loNew = Math.log(radius * minR) - baseNew;
      const k = (hi - loNew) / (hi - lo);
      if (Math.abs(k - 1) > 1e-9 || Math.abs(loNew - lo) > 1e-9) {
        for (const p of pts) {
          if (p && p.length >= 2 && isFinite(p[1])) p[1] = loNew + (p[1] - lo) * k;
        }
      }
    } else if (!pts && sizePress === true) {
      const rawMinR = clamp(brush.minSizeRatio === undefined ? src.minSizeRatio : brush.minSizeRatio, 0, 1);
      const minR = encodeMinSizeRatio(rawMinR);
      if (rawMinR < 0.995) addCurve(settings, 'radius_logarithmic', [[0, Math.log(minR)], [1, 0]]);
    }

    if (changed('spacingPct')) {
      const basic = num(settings, 'dabs_per_basic_radius', 0);
      const rates = dabRates(brush.spacingPct === undefined ? src.spacingPct : brush.spacingPct, basic);
      if (!near(rates.basic, basic, 1e-9)) setBase(settings, 'dabs_per_basic_radius', rates.basic);
      if (!near(rates.actual, num(settings, 'dabs_per_actual_radius', 5.82), 1e-9))
        setBase(settings, 'dabs_per_actual_radius', rates.actual);
    }

    /* 不透明度 */
    const writeFlow = src._mybFlowEditable && changed('flowPct') && Number.isFinite(brush.flowPct);
    if (writeFlow) {
      const gate = flowGate(clamp(brush.flowPct, 0, 1));
      settings.opaque_multiply.base_value = gate.base_value;
      settings.opaque_multiply.inputs.pressure = gate.inputs.pressure;
    }
    const opacity = clamp(brush.opacity === undefined ? src.opacity : brush.opacity, 0, 1);
    const minOp = clamp(brush.minOpacityRatio === undefined ? src.minOpacityRatio : brush.minOpacityRatio, 0, 1);
    if (opPress === false) {
      const mult = settings.opaque_multiply;
      const mp = mult && mult.inputs && Array.isArray(mult.inputs.pressure) ? mult.inputs.pressure : null;
      if (!writeFlow && src.flowPct === undefined && curveVaries(mp)) {
        dropCurve(settings, 'opaque_multiply');
        if (!near(num(settings, 'opaque_multiply', 1), 1, 1e-9)) setBase(settings, 'opaque_multiply', 1);
      }
      const op = settings.opaque;
      const opPts = op && op.inputs && Array.isArray(op.inputs.pressure) ? op.inputs.pressure : null;
      if (curveVaries(opPts)) dropCurve(settings, 'opaque');
      if (!near(num(settings, 'opaque', 1), opacity, 1e-9)) setBase(settings, 'opaque', opacity);
    } else {
      /* 先按源响应曲线的实际最大端缩放整条 opaque 响应，把最大不透明度落到目标；
         再在最小端重映射承担变化的曲线，使最小/最大比等于目标。只动 base 或在
         min 编辑时整条乘系数都会把最大不透明度一起改掉。 */
      const opacityChanged = !near(opacity, src.opacity, 1e-6);
      const minOpChanged = !near(minOp, src.minOpacityRatio, 1e-6);
      if (opacityChanged || minOpChanged) {
        let st = opacitySamples(settings);
        if (opacityChanged) {
          if (st.maxRaw > 1e-12) {
            scaleResponse(settings, 'opaque', opacity / st.maxRaw);
          } else if (opacity > 1e-9) {
            /* 源完全不透明为 0：先抬 opaque，并把恒为 0 的 multiply 抬到 1。 */
            let multMax = st.maxMultiply;
            if (!(multMax > 1e-12)) {
              setBase(settings, 'opaque_multiply', 1);
              multMax = 1;
            }
            setBase(settings, 'opaque', opacity / Math.max(1e-12, multMax));
          }
          st = opacitySamples(settings);
        }
        if (minOpChanged && st.opacity > 1e-9) {
          const currentRatio = st.minOpacity / st.opacity;
          if (!near(currentRatio, minOp, 1e-6)) remapMinOpacityRatio(settings, minOp);
        }
      }
    }

    const hardNew = clamp(brush.hardness === undefined ? src.hardness : brush.hardness, 0, 1);
    if (changed('hardness') && !near(hardNew, num(settings, 'hardness', src.hardness), 1e-12)) setBase(settings, 'hardness', hardNew);

    /* 散布：MyPaint 的 offset_by_random 是「半径倍数」，可以 >1（样本里 1.54），
       不能按百分比钳到 100 —— 那是重写路径的老 bug。 */
    const scatter = brush.scatterOn ? Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)) : 0;
    if ((changed('scatterOn') || changed('scatterPct')) && !near(scatter, num(settings, 'offset_by_random', 0), 1e-9))
      setBase(settings, 'offset_by_random', scatter);
    const jitter = clamp(Math.max(0, brush.sizeJitterPct || 0) / 100, 0, 1);
    if (changed('sizeJitterPct') && !near(jitter, num(settings, 'radius_by_random', 0), 1e-9))
      setBase(settings, 'radius_by_random', jitter);

    const colorChanged = changed('colorDynamicsOn');
    for (const [key, settingName] of [
      ['colorJitterHue', 'change_color_h'], ['colorJitterSat', 'change_color_hsl_s'], ['colorJitterVal', 'change_color_v']
    ]) {
      if (colorChanged || changed(key)) setBase(settings, settingName, brush.colorDynamicsOn ? clamp(brush[key] || 0, 0, 1) : 0);
    }
    if (changed('smoothingStrength')) {
      setBase(settings, 'slow_tracking', clamp(brush.smoothingStrength * 2, 0, 10));
    }
    // 关闭混色时所有输入都可能给零基值叠加混色量。仅关闭压感时仍保留速度等输入。
    const smudgeOff = (changed('smudgeOn') && brush.smudgeOn === false) ||
      (changed('smudgeAmount') && brush.smudgeOn === false && Number(brush.smudgeAmount) === 0);
    if (smudgeOff) {
      setBase(settings, 'smudge', 0);
      settings.smudge.inputs = {};
    } else {
      if (changed('smudgeOn') || changed('smudgeAmount')) {
        setBase(settings, 'smudge', brush.smudgeOn ? clamp(brush.smudgeAmount === undefined ? 0.4 : brush.smudgeAmount, 0, 1) : 0);
      }
      /* 源曲线默认原样保留；只有调用方显式替换了规范化点数组时才重写。 */
      if (Array.isArray(brush.smudgePressurePointsRaw)) {
        const pts = brush.smudgePressurePointsRaw.length ? validSmudgePoints(brush.smudgePressurePointsRaw) : [];
        if (pts && !samePointList(pts, src.smudgePressurePointsRaw)) {
          if (!pts.length) dropCurve(settings, 'smudge');
          else {
            let cur = settings.smudge;
            if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
              cur = { base_value: typeof cur === 'number' && isFinite(cur) ? cur : 0, inputs: {} };
              settings.smudge = cur;
            }
            if (!cur.inputs || typeof cur.inputs !== 'object') cur.inputs = {};
            cur.inputs.pressure = pts;
          }
        }
      }
    }
    if (changed('smudgeLength')) {
      const v = Number(brush.smudgeLength);
      if (Number.isFinite(v)) setBase(settings, 'smudge_length', v);
    }
    if (changed('smudgeRadiusLog')) {
      const v = Number(brush.smudgeRadiusLog);
      if (Number.isFinite(v)) setBase(settings, 'smudge_radius_log', v);
    }
    if (changed('eraser') || changed('eraserAmount')) {
      setBase(settings, 'eraser', brush.eraser ? clamp(brush.eraserAmount === undefined ? 1 : brush.eraserAmount, 0, 1) : 0);
    }
    if (changed('roundness')) {
      setBase(settings, 'elliptical_dab_ratio', 100 / Math.max(5, Math.min(100, brush.roundness)));
    }
    if (changed('angle')) {
      const delta = brush.angle - src.angle;
      if (Math.abs(delta - Math.round(delta / 360) * 360) > 1e-9) setBase(settings, 'elliptical_dab_angle', brush.angle);
    }

    // These native inputs add to the existing base value. "All pressure off"
    // removes the variable pressure response, not the static setting or any
    // independent speed, direction, or stroke-state input.
    if (opts && opts.pressure === false) {
      for (const key of ['hardness', 'smudge', 'offset_by_random']) {
        const points = settings[key]?.inputs?.pressure;
        if (validSmudgePoints(points) && points.every(p => p.length === 2 &&
            Number.isFinite(p[0]) && Number.isFinite(p[1])) && curveVaries(points)) {
          dropCurve(settings, key);
        }
      }
    }

    /* parent_brush_name 在真实 MyPaint 文件里是「派生自哪支内置笔刷」（如 Dieterle/Blender），
       是分组语义，不能拿文件名覆盖。只有本工具自己写过前缀的文件才跟着改名。 */
    if (brush.name && brush.name !== src.name && /^brushconv\//.test(String(doc.parent_brush_name || ''))) {
      doc.parent_brush_name = 'brushconv/' + brush.name;
    }

    /* 语义没变就原样返回源字节：重排一次 JSON 会把 MyPaint 的 `0.0` 写成 `0`、
       浮点写成别的形式，未编辑的笔刷没必要承受这种噪声。 */
    if (deepEq(JSON.parse(text), doc)) return util.utf8Encode(text);

    let out = JSON.stringify(doc, null, layout.indent) + layout.eol;
    if (layout.commaSpace) out = out.replace(/,\n/g, ', \n');
    return util.utf8Encode(out);
  }

  /* Write a minimal .myb from normalized brush params. */
  function writeMyb(brush, opts) {
    if (brush && brush._rawMyb && brush._rawMyb.length) {
      try { return patchMyb(brush, opts); } catch (e) { /* 源文档结构异常：退回整份生成 */ }
    }
    return generateMyb(brush, opts);
  }

  function weakNativePencilSizeRatio(brush, opts) {
    const before = brush._rawNormalized;
    if (brush.source !== 'procreate' || opts?.pressure !== undefined ||
        (opts?.pressureMode !== undefined && opts.pressureMode !== 'auto') ||
        !before || before.pressureSize !== false || brush.pressureSize !== false ||
        before.minSizeRatio !== 1 || brush.minSizeRatio !== 1 ||
        brush.procreatePressureCurves?.dynamicsPressureSizeCurve ||
        brush.procreatePressureCurves?.dynamicsPressureOverall ||
        brush._nativeArchiveBackup || brush._nativeArchiveRestore || brush._pcScalarRestore) return null;
    // Check the parsed slider before decoding again. Native zeros and
    // near-zero serializer noise aren't evidence of meaningful pressure.
    const strength = brush._params?.dynamicsPressureSize;
    if (!Number.isFinite(strength) || strength < 0.01 || strength > 0.05) return null;
    const pc = isNode ? require('./procreate.js') : root.BC?.procreate;
    const p = pc?.validatedNativeParams(brush._rawArchive);
    if (!p || p.version !== 2 || p.plotSpacingVersion !== 1 ||
        p.dynamicsPressureSize !== strength ||
        Object.keys(p).some(key => /^brushConv/i.test(key)) ||
        !['minSize','maxSize','paintSize','plotSpacing'].every(k => Number.isFinite(p[k]) && p[k] >= 0) ||
        p.minSize >= p.maxSize || !(p.paintSize > 0 && p.paintSize <= 1)) return null;
    const linear = curve => {
      const raw = curve?.points?.['NS.objects'];
      if (!Array.isArray(raw) || raw.length !== 2) return false;
      const pts = raw.map(pc.parseCurvePoint);
      return pts.some(x => x?.[0] === 0 && x[1] === 0) && pts.some(x => x?.[0] === 1 && x[1] === 1);
    };
    if (!linear(p.dynamicsPressureSizeCurve) ||
        (p.dynamicsPressureOverall !== undefined && !linear(p.dynamicsPressureOverall))) return null;
    const range = pc.nativeSizeRange(p);
    const full = pc.nativeSizeDiameter(range, 1), light = pc.nativeSizeDiameter(range, 1 - strength);
    // Preserve relative response even after the caller changes output size.
    return light > 0 && full > light && light / full <= 0.995 ? light / full : null;
  }

  function generateMyb(brush, opts) {
    /* 仅有原始 .myb 时才可判定“用户显式关了 smudge”：从 on 改成 off，或 off 时把数值清到 0。
       不能把解析出的 smudgeOn=false（官方 smudge 样本基值为 0）误当成关闭，否则曲线会被抹掉。 */
    let srcSmudge = null;
    if (brush && brush._rawMyb && brush._rawMyb.length) {
      try { srcSmudge = parseMyb(brush._rawMyb).brushes[0]; } catch (e) { srcSmudge = null; }
    }
    const smudgeFieldChanged = function (key) {
      if (!srcSmudge || brush[key] === undefined) return false;
      if (typeof brush[key] === 'number' && typeof srcSmudge[key] === 'number') return !near(brush[key], srcSmudge[key], 1e-9);
      return brush[key] !== srcSmudge[key];
    };
    const smudgeExplicitOff = !!srcSmudge && ((brush.smudgeOn === false && smudgeFieldChanged('smudgeOn')) ||
      (brush.smudgeOn === false && Number(brush.smudgeAmount) === 0 && smudgeFieldChanged('smudgeAmount')));
    const rawSmudgePts = validSmudgePoints(brush.smudgePressurePointsRaw) || [];
    const smudgeBase = smudgeExplicitOff ? 0.0
      : (brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.4 : brush.smudgeAmount)) : 0.0);
    const smudgeSetting = setting(smudgeBase, rawSmudgePts.length && !smudgeExplicitOff ? { pressure: rawSmudgePts } : undefined);
    const smudgeLen = (typeof brush.smudgeLength === 'number' && Number.isFinite(brush.smudgeLength)) ? brush.smudgeLength : 0.5;
    const smudgeRad = (typeof brush.smudgeRadiusLog === 'number' && Number.isFinite(brush.smudgeRadiusLog)) ? brush.smudgeRadiusLog : 0.0;
    const sizePx = Math.max(1, Math.min(4000, brush.sizePx || 40));
    const radius = sizePx / 2;
    const rates = dabRates(brush.spacingPct, 0);
    const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 0.7 : brush.hardness));
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const settings = {
      anti_aliasing: setting(1.0),
      change_color_h: setting(brush.colorDynamicsOn ? Math.max(0, Math.min(1, brush.colorJitterHue || 0)) : 0.0),
      change_color_hsl_s: setting(brush.colorDynamicsOn ? Math.max(0, Math.min(1, brush.colorJitterSat || 0)) : 0.0),
      change_color_hsv_s: setting(0.0),
      change_color_l: setting(0.0),
      change_color_v: setting(brush.colorDynamicsOn ? Math.max(0, Math.min(1, brush.colorJitterVal || 0)) : 0.0),
      color_h: setting(0.0),
      color_s: setting(0.0),
      color_v: setting(0.0),
      colorize: setting(0.0),
      custom_input: setting(0.0),
      custom_input_slowness: setting(0.0),
      dabs_per_actual_radius: setting(rates.actual),
      dabs_per_basic_radius: setting(rates.basic),
      dabs_per_second: setting(0.0),
      direction_filter: setting(2.0),
      elliptical_dab_angle: setting(brush.angle === undefined ? 90 : brush.angle),
      elliptical_dab_ratio: setting(100 / Math.max(5, Math.min(100, brush.roundness === undefined ? 100 : brush.roundness))),
      eraser: setting(brush.eraser ? clamp(brush.eraserAmount === undefined ? 1 : brush.eraserAmount, 0, 1) : 0),
      hardness: setting(hardness),
      lock_alpha: setting(0.0),
      offset_by_random: setting(brush.scatterOn ? Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)) : 0.0),
      offset_by_speed: setting(0.0),
      offset_by_speed_slowness: setting(1.0),
      opaque: setting(opacity),
      opaque_linearize: setting(0.0),
      opaque_multiply: setting(0.0,{pressure:[[0,0],[0.0001,1],[1,1]]}),
      radius_by_random: setting(Math.max(0, Math.min(1, (brush.sizeJitterPct || 0) / 100))),
      radius_logarithmic: setting(Math.log(radius)),
      restore_color: setting(0.0),
      slow_tracking: setting(Math.max(0, Math.min(10, (brush.smoothingStrength || 0) * 2))),
      slow_tracking_per_dab: setting(0.0),
      smudge: smudgeSetting,
      smudge_length: setting(smudgeLen),
      smudge_radius_log: setting(smudgeRad),
      speed1_gamma: setting(1.0),
      speed1_slowness: setting(0.0),
      speed2_gamma: setting(1.0),
      speed2_slowness: setting(0.0),
      stroke_duration_logarithmic: setting(4.0),
      stroke_holdtime: setting(0.0),
      stroke_threshold: setting(0.0),
      tracking_noise: setting(0.0)
    };
    // pressure mapping for size / opacity
    /* 【第302轮（作者：Claude）R302-04】源是 Procreate 且带自定义「压力 → 尺寸/不透明度」曲线时，
       按曲线形状取点（最多 8 点，MyPaint 每条输入的上限），否则保持原来的直线。
       语义按「最小值 + (1 - 最小值) × 曲线」近似，Procreate 曲线本身是平滑样条，这里按折线取样。 */
    const sizeCurve = procreateCurve(brush, 'dynamicsPressureSizeCurve');
    const opacityCurve = procreateCurve(brush, 'dynamicsPressureOpacityCurve');
    const weakNativeRatio = weakNativePencilSizeRatio(brush, opts);
    if (weakNativeRatio !== null) {
      // MyPaint stores additive log-radius. Keep both native diameter
      // endpoints and sample the small linear change between them.
      settings.radius_logarithmic.inputs = {pressure:[0, 0.25, 0.5, 0.75, 1].map(x =>
        [x, Math.log(weakNativeRatio + (1 - weakNativeRatio) * x)])};
    } else if (brush.pressureSize === undefined ? brush.pressure : brush.pressureSize) {
      const rawMinR = Math.max(0, Math.min(1, brush.minSizeRatio === undefined ? 0.3 : brush.minSizeRatio));
      const minR = encodeMinSizeRatio(rawMinR);
      const lo = Math.log(radius * minR);
      const hi = Math.log(radius);
      if (sizeCurve && hi > lo) {
        const floor = Math.exp(lo - hi);
        settings.radius_logarithmic.inputs = {
          pressure: curveXs(sizeCurve, 8).map(function (x) {
            return [x, Math.log(Math.max(floor, minR + (1 - minR) * curveAt(sizeCurve, x)))];
          })
        };
      } else if (hi > lo) {
        settings.radius_logarithmic.inputs = {
          pressure: [[0.0, lo-hi], [1.0, 0]]
        };
      }
    }
    if (brush.pressureOpacity) {
      const lo = Math.max(0, Math.min(1, brush.minOpacityRatio === undefined ? 0.3 : brush.minOpacityRatio));
      if (opacityCurve) {
        /* 第一个点 (0,0) 是落笔门控（压力为 0 不出墨），保留 */
        const xs = curveXs(opacityCurve, 7).map(function (x) { return x <= 0 ? 0.0001 : x; });
        settings.opaque_multiply.inputs.pressure = [[0, 0]].concat(xs.map(function (x) {
          return [x, Math.max(0, Math.min(1, lo + (1 - lo) * curveAt(opacityCurve, x)))];
        }));
      } else {
        settings.opaque_multiply.inputs.pressure = [[0,0],[0.0001,lo],[0.5,1],[1,1]];
      }
    }
    if (Number.isFinite(brush.flowPct)) {
      if (brush.pressureOpacity) {
        const response = settings.opaque_multiply.inputs.pressure.slice(1)
          .map(([x, y]) => [x, opacity * (y - 1)]);
        response.unshift([0, response[0][1]]);
        settings.opaque.inputs.pressure = response;
      }
      settings.opaque_multiply = flowGate(clamp(brush.flowPct, 0, 1));
    }
    const doc = {
      comment: 'BrushConv exported MyPaint brush',
      group: '',
      parent_brush_name: 'brushconv/' + (brush.name || 'brush'),
      settings: settings,
      version: 3
    };
    return util.utf8Encode(JSON.stringify(doc, null, 1));
  }

  const api = { isMyb, parseMyb, writeMyb };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { mypaint: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
