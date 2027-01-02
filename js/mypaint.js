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

  // Only a pure blender can be a no-pigment Smudge Tool. A MYB brush
  // can paint even at smudge=1 when an input subtracts from that value.
  function pureSmudge(settings) {
    if (settings.smudge?.base_value !== 1) return false;
    for (const key of ['eraser','lock_alpha','colorize','paint_mode','posterize']) {
      const s = settings[key];
      if (s != null && (num(settings, key, NaN) !== 0 || Object.keys(s.inputs || {}).length)) return false;
    }
    const inputs = settings.smudge.inputs || {};
    return Object.entries(inputs).every(([axis, points]) =>
      ['pressure','stroke','random'].includes(axis) && Array.isArray(points) &&
      points.length >= 2 && points[0]?.[0] === 0 && points[points.length-1]?.[0] === 1 &&
      points.every((pt, i) => Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1]) &&
        pt[1] >= 0 && (!i || pt[0] >= points[i-1][0])));
  }

  // libmypaint measures travel in the rotated ellipse's local frame. A
  // direction curve of +1 degree/degree keeps that relative angle fixed.
  // Photoshop spaces the square sample by diameter, regardless of Rndn.
  function ellipseMotion(settings, angle, roundness, spacingPct) {
    if (!(roundness > 0 && roundness < 100)) return;
    // Photoshop paint strokes cannot alternate erasing and laying down
    // pigment. Packing these dabs closer together only increases coverage.
    if (num(settings, 'eraser', 0) || Object.keys(settings.eraser?.inputs || {}).length) return;
    const inputs = settings.elliptical_dab_angle?.inputs || {};
    const ratioInputs = settings.elliptical_dab_ratio?.inputs || {};
    const wet = num(settings, 'smudge', 0);
    const washes = wet > 0 && wet < 1 && !Object.keys(settings.smudge?.inputs || {}).length &&
      !num(settings, 'offset_by_random', 0) && !Object.keys(settings.offset_by_random?.inputs || {}).length &&
      !inputs.direction && inputs.random?.[0]?.[1] === -180 && num(settings, 'opaque_linearize', 0) > 0;
    if (Object.keys(inputs).some(key => key !== 'direction' && key !== 'random') ||
        Object.keys(ratioInputs).some(key => key !== 'random' && !(washes && key === 'speed1'))) return;
    const direction = inputs.direction, random = inputs.random;
    function linear(points, end, offset, slope) {
      return Array.isArray(points) && points.length >= 2 &&
        points[0]?.[0] === 0 && points[points.length-1]?.[0] === end &&
        points.every((p, i) => Array.isArray(p) && Number.isFinite(p[0]) &&
          Number.isFinite(p[1]) && (!i || p[0] > points[i-1][0]) &&
          Math.abs(p[1] - (offset + slope * p[0])) < 1e-5);
    }
    if (direction && !linear(direction, 180, 0, 1)) return;
    const range = Math.abs(random?.[0]?.[1]);
    if (random && (!(range > 0 && range <= 180) || !linear(random, 1, -range, 2 * range))) return;
    const ratio = 100 / roundness, radians = angle * Math.PI / 180;
    // For an unknown heading choose the geometric mean step over all
    // directions. This balances relative oversampling and undersampling.
    const factor = direction && !random
      ? 1 / Math.hypot(Math.cos(radians), ratio * Math.sin(radians))
      : 2 / (1 + ratio);
    return { angle, roundness, spacingPct, factor, follows: !!direction,
      jitterPct: random ? range / 3.6 : 0, washes };
  }

  // Static reference for an Adobe preset without a velocity channel.
  // libmypaint 1.6.1 speed probes cross 0.5 at 45 px/s, slope .015.
  // Use the midpoint of a 384 px stroke at 400 px/s, 4 px input steps.
  function speedInput(settings, axis, travel) {
    const gamma = num(settings, axis + '_gamma', NaN);
    const tau = num(settings, axis + '_slowness', NaN);
    if (!(gamma >= 0 && gamma <= 8 && tau >= 0 && tau <= 2)) return NaN;
    const velocity = 400 * travel * (tau ? 1 - Math.exp(-.48 / tau) : 1);
    const g = 45 + Math.exp(gamma);
    return .5 + .015 * g * Math.log1p((velocity - 45) / g);
  }

  function validRadiusPoints(points) {
    return Array.isArray(points) && points.length >= 2 && points.every((p,i) =>
      Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) && (!i || p[0] > points[i-1][0]));
  }

  // Centered log jitter with equal rates: for every radius ratio u the
  // reciprocal pair of step lengths B*u/(a*(1+u)), B/(a*(1+u)) sums to
  // B/a. Splitting opacity into independent dabs avoids a stroke-wide cap.
  function balancedSpray(settings, b, axes, a, d, hi, lo) {
    if (a !== d || !(a > 0 && a <= 200) || hi !== -lo ||
        Object.keys(axes).length !== 1 || b.roundness !== 100 ||
        !b.scatterOn || !(b.opacity > 0 && b.opacity < 1) || b.flowPct !== undefined ||
        ['dabs_per_second','tracking_noise','opaque_linearize','offset_by_speed'].some(k =>
          num(settings, k, 0) !== 0 || Object.keys(settings[k]?.inputs || {}).length) ||
        Object.keys(settings.elliptical_dab_ratio?.inputs || {}).length ||
        Object.keys(settings.opaque?.inputs || {}).length ||
        Object.keys(settings.opaque_multiply?.inputs || {}).some(k => k !== 'pressure')) return;
    const pressure = settings.opaque_multiply?.inputs?.pressure;
    if (!pressure || !validRadiusPoints(pressure) || pressure[pressure.length-1][0] !== 1 ||
        pressure.some(p => p[1] > pressure[pressure.length-1][1])) return;
    let offset = num(settings, 'offset_by_random', NaN);
    for (const [axis, pts] of Object.entries(settings.offset_by_random?.inputs || {})) {
      if (!validRadiusPoints(pts)) return;
      if (pts.every(p => p[1] === pts[0][1])) offset += pts[0][1];
      else if (axis === 'direction' && pts.length === 2 && pts[0][0] === 0 && pts[1][0] === 180) {
        offset += (pts[0][1] + pts[1][1]) / 2;
      } else if ((axis === 'speed1' || axis === 'speed2') && pts.length === 2 &&
          !Object.keys(settings[axis + '_gamma']?.inputs || {}).length &&
          !Object.keys(settings[axis + '_slowness']?.inputs || {}).length) {
        const x = speedInput(settings, axis, 1);
        offset += pts[0][1] + (x - pts[0][0]) * (pts[1][1] - pts[0][1]) / (pts[1][0] - pts[0][0]);
      } else return;
    }
    if (!(offset > 0 && offset <= 10)) return;
    const scale = Math.exp(hi);
    return { scale, floor: Math.exp(lo - hi), step: 50 / ((a + d) * scale),
      spread: Math.min(1000, 100 * Math.sqrt(3) * offset / scale),
      flow: b.opacity, ceiling: 1, opacity: b.opacity, size: b.sizePx, pitch: b.spacingPct,
      originalAngle: b.angle, originalRoundness: b.roundness, roundness: b.roundness,
      scatter: b.scatterPct, minimum: b.minSizeRatio, pressure: b.pressureSize };
  }

  function speedRadius(settings, b, axes, a, d, hi, lo) {
    if ((!axes.speed1 && !axes.speed2) || !(b.opacity > 0)) return;
    const fixed = ['speed1_gamma','speed2_gamma','speed1_slowness','speed2_slowness',
      'tracking_noise','opaque_linearize','dabs_per_second'];
    if (fixed.some(k => Object.keys(settings[k]?.inputs || {}).length ||
        (settings[k] != null && !Number.isFinite(num(settings, k, NaN))))) return;
    if (axes.pressure && (!validRadiusPoints(axes.pressure) || axes.pressure[0][0] !== 0 ||
        axes.pressure[axes.pressure.length-1][0] !== 1)) return;
    for (const k of ['offset_by_random','elliptical_dab_ratio','opaque','opaque_multiply']) {
      if (Object.entries(settings[k]?.inputs || {}).some(([axis,pts]) =>
        axis !== 'pressure' || !validRadiusPoints(pts) || pts[pts.length-1][0] !== 1)) return;
    }
    const base = Math.exp(num(settings, 'radius_logarithmic', NaN));
    const noise = num(settings, 'tracking_noise', 0);
    // Approximate extra path length from independent lateral tracking noise.
    const travel = Math.hypot(1, Math.SQRT2 * noise * base / 4);
    if (!(base > 0 && travel <= 2 && noise >= 0)) return;
    let logRadius = atPressure(settings, 'radius_logarithmic', 1, NaN);
    for (const axis of ['speed1','speed2']) {
      const pts = axes[axis];
      if (!pts) continue;
      const x = speedInput(settings, axis, travel);
      if (!validRadiusPoints(pts) || !Number.isFinite(x)) return;
      let i = 1;
      while (i < pts.length-1 && x > pts[i][0]) i++;
      // The native mapping extrapolates the terminal segment.
      const p = pts[i-1], q = pts[i];
      logRadius += p[1] + (q[1] - p[1]) * (x - p[0]) / (q[0] - p[0]);
    }
    if (!(logRadius + lo >= -2 && logRadius + hi <= 6)) return;
    const floor = Math.exp(lo - hi);
    // Equal second moments for log-uniform MYB and uniform PS radii.
    const area = Math.expm1(2 * (lo - hi)) / (2 * (lo - hi));
    const radius = Math.exp(logRadius + hi) * Math.sqrt(3 * area / (1 + floor + floor * floor));
    const ratio = atPressure(settings, 'elliptical_dab_ratio', 1, 1);
    const angles = settings.elliptical_dab_angle?.inputs || {};
    // Treat random rotation as free only if the sampled directions can
    // cover a full turn. Retain the previous projection for narrow arcs.
    if (Object.entries(angles).some(([axis, pts]) =>
        !['random','direction','speed1','speed2','stroke'].includes(axis) || !validRadiusPoints(pts))) return;
    const span = pts => pts.reduce((max, p) => Math.max(max, p[1]), -Infinity) -
      pts.reduce((min, p) => Math.min(min, p[1]), Infinity);
    const rotating = angles.random && span(angles.random) > 0 &&
      Object.values(angles).reduce((sum, pts) => sum + span(pts), 0) >= 360;
    if (!(ratio >= 1 && ratio <= 20) || (ratio > 1 && !rotating)) return;
    const density = a * 2 / (1 + floor) + d * radius / base;
    const rate = num(settings, 'dabs_per_second', 0);
    if (rate < 0 || rate > 200 || a > 200 || d > 200) return;
    const step = 50 / (density * travel * (ratio + 1) / 2 + rate * radius / 400);
    const offset = Math.max(0, atPressure(settings, 'offset_by_random', 1, 0));
    // Native lateral tracking variance at 400 px/s with 4 px events.
    // Filtered speed is correlated with the random input displacement.
    let tracking = noise;
    const lag = num(settings, 'offset_by_speed_slowness', NaN);
    const velocityOffset = atPressure(settings, 'offset_by_speed', 1, 0);
    if (lag === 1 && noise > 0 && Math.abs(velocityOffset) <= 1 &&
        !Object.keys(settings.offset_by_speed_slowness?.inputs || {}).length &&
        Object.entries(settings.offset_by_speed?.inputs || {}).every(([axis, pts]) =>
          axis === 'pressure' && validRadiusPoints(pts) && pts[pts.length-1][0] === 1)) {
      tracking *= Math.sqrt(.37 + (.595 + 6.11 * velocityOffset) ** 2);
    }
    const spread = clamp(100 * Math.sqrt(3) * Math.hypot(offset, tracking) * base / radius, 0, 1000);
    const linear = num(settings, 'opaque_linearize', 0);
    const n = 1 + linear * Math.max(0, 2 * (a + d) - 1);
    // Independent scattered dabs can accumulate beyond a single stamp.
    const uncapped = spread > .01 && (n > 1 || b.opacity < 1);
    const flow = n > 1 ? 1 - Math.pow(1 - b.opacity, 1 / n) : (uncapped ? b.opacity : undefined);
    // Without lateral scatter the line stays continuous. A two-pass
    // opacity ceiling approximates the overlap of large and small dots
    // without applying the original opacity twice (flow and whole stroke).
    const ceiling = uncapped ? 1 : n > 1 && b.opacity < 1 ? 1 - (1 - b.opacity) ** 2 : undefined;
    return { scale: 2 * radius / b.sizePx, spread, step, floor, flow, ceiling,
      roundness: 100 / ratio, angleJitterPct: rotating ? 50 : undefined,
      originalAngle: b.angle, originalRoundness: b.roundness,
      size: b.sizePx, pitch: b.spacingPct, opacity: b.opacity, scatter: b.scatterPct,
      minimum: b.minSizeRatio, pressure: b.pressureSize };
  }

  // PS scales both scatter and spacing by the jittered diameter. With
  // uniform size u, area-weighted displacement scales by sqrt(E[u⁴]/E[u²]).
  function uniformScatterScale(u) {
    return u >= 1 ? 1 : Math.sqrt(5 * (1 - u ** 3) / (3 * (1 - u ** 5)));
  }

  function scatterProjection(dab, b, area) {
    if (!(dab.spread > .01)) return dab;
    const factor = uniformScatterScale(dab.floor);
    dab.spread = Math.min(1000, dab.spread * factor);
    const pitch = b.sizePx * dab.scale * dab.step / 100;
    if (pitch >= 1) dab.step *= factor;
    else if (pitch > 0 && dab.flow > 0 && dab.flow < 1 && b.hardness > 0) {
      // PS 27.2 under-deposits subpixel scatter. One group per pixel,
      // adjusted for the integrated native and smoothstep mask areas.
      const h = b.hardness;
      const load = area * h / ((h + .3 * (1 - h) ** 2) * pitch);
      if (load >= 1.5 && load <= 16) {
        dab.count = Math.round(load);
        dab.groupFlow = Math.min(1, dab.flow * load / dab.count);
        dab.hardness = h;
      }
    }
    return dab;
  }

  // A linear random *log* radius gives a log-uniform diameter. Adobe
  // size jitter only shrinks a dab, so start at the upper endpoint.
  function randomRadius(settings, b) {
    const axes = settings.radius_logarithmic?.inputs || {};
    const r = axes.random;
    if (!Array.isArray(r) || r.length !== 2 || r[0]?.[0] !== 0 || r[1]?.[0] !== 1 ||
        !r.every(p => Number.isFinite(p[1])) ||
        Object.keys(axes).some(k => !['random','pressure','speed1','speed2'].includes(k)) ||
        b._mybEllipse || b.smudgeOn || b.eraser || b.sizeJitterPct ||
        ['eraser','smudge','radius_by_random','dabs_per_basic_radius','dabs_per_actual_radius']
          .some(k => Object.keys(settings[k]?.inputs || {}).length)) return;
    const hi = Math.max(r[0][1], r[1][1]), lo = Math.min(r[0][1], r[1][1]);
    const a = num(settings, 'dabs_per_actual_radius', 0);
    const d = num(settings, 'dabs_per_basic_radius', 0);
    if (!(hi > 0 && hi <= 2 && hi > lo && lo >= -2 && a >= 0 && d >= 0 && a + d > 0)) return;
    const dynamic = speedRadius(settings, b, axes, a, d, hi, lo);
    if (dynamic) return scatterProjection(dynamic, b, 1);
    const spray = balancedSpray(settings, b, axes, a, d, hi, lo);
    if (spray) {
      const u = spray.floor;
      const area = 3 * (1 - u * u) / (2 * (hi - lo) * (1 + u + u * u));
      return scatterProjection(spray, b, area);
    }
    const scale = Math.exp(hi), floor = Math.exp(lo - hi);
    const step = 50 / (a + d * scale);
    // Add only constant offsets. Neither direction nor speed can be
    // inferred from a single static Photoshop slider.
    let offset = b.scatterPct;
    for (const points of Object.values(settings.offset_by_random?.inputs || {})) {
      const value = points?.[0]?.[1];
      if (Array.isArray(points) && points.length >= 2 && Number.isFinite(value) &&
          points.every(p => p?.[1] === value)) offset += 100 * value;
    }
    let spread = clamp(offset * Math.sqrt(3) / scale, 0, 1000);
    let flow;
    const linear = num(settings, 'opaque_linearize', 0);
    if (!a && d >= .5 && linear > 0 && linear <= 1 && b.opacity > 0 &&
        ['opaque', 'opaque_multiply', 'opaque_linearize'].every(k =>
          Object.keys(settings[k]?.inputs || {}).every(axis => axis === 'pressure'))) {
      // Fixed dab count: match the second moment of the log-uniform
      // radius to PS's uniform size jitter, after opacity linearization.
      const area = (1 - floor * floor) / (2 * (hi - lo));
      const alpha = 1 - Math.pow(1 - b.opacity, 1 / (1 + linear * (2 * d - 1)));
      flow = alpha * area * 3 / (1 + floor + floor * floor);
      if (!Object.keys(axes).some(k => k !== 'random') &&
          !Object.keys(settings.offset_by_random?.inputs || {}).length)
        spread = Math.min(1000, spread * uniformScatterScale(floor));
    }
    return { scale, step, spread, floor, flow, opacity: b.opacity, size: b.sizePx, pitch: b.spacingPct,
      scatter: b.scatterPct, minimum: b.minSizeRatio, pressure: b.pressureSize };
  }

  // A uniform random opacity is added BEFORE saturation and linearization.
  // Integrate the per-dab opacity, including both clipped tails.
  function randomDabOpacity(settings, n, step) {
    const r = settings.opaque?.inputs?.random;
    if (!Array.isArray(r) || r.length !== 2 || r[0]?.[0] !== 0 || r[1]?.[0] !== 1 ||
        !Number.isFinite(r[0][1]) || !Number.isFinite(r[1][1]) ||
        Object.keys(settings.opaque.inputs).some(k => k !== 'pressure' && k !== 'random') ||
        Object.keys(settings.opaque_multiply?.inputs || {}).some(k => k !== 'pressure') ||
        atPressure(settings, 'opaque_multiply', 1, 1) !== 1) return;
    const value = atPressure(settings, 'opaque', 1, 1);
    const lo = value + Math.min(r[0][1], r[1][1]);
    const hi = value + Math.max(r[0][1], r[1][1]);
    if (!(hi - lo > 1e-6 && hi > 0 && lo < 1)) return;
    function meanAlpha(power) {
      const integral = x => Math.max(0, x) + Math.pow(clamp(1 - x, 0, 1), power) / power;
      return (integral(hi) - integral(lo)) / (hi - lo);
    }
    const mean = meanAlpha(1 + 1 / n);
    if (hi <= 1 || n <= 1 || mean < .01) return { flow: mean, ceiling: Math.min(1, hi) };
    // Fully saturated outliers make a sparse dark pattern. Match both
    // moments with fewer, stronger dabs: p*f=E[a], p*f²=E[a²].
    const second = 2 * mean - meanAlpha(1 + 2 / n);
    const flow = clamp(second / mean, mean, 1);
    let ceiling = 1;
    const pickup = settings.smudge?.inputs?.speed1;
    if (validRadiusPoints(pickup) && pickup.length === 2 && pickup[0][0] === 0 && pickup[0][1] === 0 &&
        Object.keys(settings.smudge.inputs).length === 1 && num(settings, 'smudge', 0) === 0 &&
        !Object.keys(settings.speed1_gamma?.inputs || {}).length &&
        !Object.keys(settings.speed1_slowness?.inputs || {}).length) {
      const v = speedInput(settings, 'speed1', 1);
      const wet = pickup[1][1] * v / pickup[1][0];
      if (v <= pickup[1][0] && wet > 0 && wet < 1) ceiling = 1 - wet;
    }
    return { flow, ceiling, step: step * flow / mean };
  }

  // White-paper estimate for dense, freely rotating, fully loaded wet
  // nibs. With pickup fraction k the steady darkness is (1-s)/(1-s*k).
  // Approximate the painted:fresh area ratio from the native hardness
  // sweep. Keep the simpler deposit estimate outside this calibration.
  function wetDab(settings, b, density) {
    if (b.opacity !== 1 || b.smudgeRadiusLog !== 0 || b.smudgeLength !== .5 ||
        density < 8 || density > 25 || b.roundness > 20 || b.smudgeAmount < .5 ||
        ['smudge_radius_log','smudge_length'].some(k => Object.keys(settings[k]?.inputs || {}).length) ||
        Object.keys(settings.hardness?.inputs || {}).some(k => k !== 'pressure')) return;
    const hard = atPressure(settings, 'hardness', 1, .5);
    if (!(hard >= .25 && hard <= 1)) return;
    const overlap = density * Math.pow(hard, 1.5) / 2;
    const fresh = 1 - b.smudgeAmount;
    return fresh * (1 + overlap) / (1 + fresh * overlap);
  }

  // Project a full-pressure dab onto Photoshop's fixed spacing and flow.
  // Keep the MYB model and its original curves intact for other writers.
  function adobeDabs(settings, b) {
    const e = b._mybEllipse;
    const radius = settings.radius_logarithmic?.inputs || {};
    const actual = num(settings, 'dabs_per_actual_radius', 0);
    const basic = num(settings, 'dabs_per_basic_radius', 0);
    if (!e || actual < 0 || basic < 0 || actual + basic <= 0 ||
        Object.keys(radius).some(k => k !== 'pressure') ||
        ['dabs_per_actual_radius','dabs_per_basic_radius','opaque_linearize','radius_by_random']
          .some(k => Object.keys(settings[k]?.inputs || {}).length) || b.sizeJitterPct) return;
    const peak = curveRange(settings, 'radius_logarithmic')?.hi ?? 0;
    if (!Number.isFinite(peak) || peak < 0 || peak > 6 ||
        (radius.pressure && peak !== radius.pressure[radius.pressure.length - 1]?.[1])) return;
    const scale = Math.exp(peak);
    // Basic dabs are counted per base radius, actual dabs per current radius.
    const step = (actual + basic) / (actual + basic * scale);
    const result = { step, pressureSize: b.pressureSize, opacity: b.opacity,
      scatter: b.scatterPct, wet: b.smudgeAmount, hardness: b.hardness,
      smudgeLength: b.smudgeLength, smudgeRadiusLog: b.smudgeRadiusLog };
    // A full-pressure bar that follows the stroke can have a projected
    // step below the 1% PS limit. Recover the pressure end of its fringe.
    if (e.follows && !e.jitterPct && !b.smudgeOn && !b.scatterOn && b.opacity === 1 &&
        b.flowPct === undefined && e.spacingPct * e.factor * step < 1 &&
        !num(settings, 'opaque_linearize', 0) && Object.keys(settings.hardness?.inputs || {}).every(k => k === 'pressure')) {
      const h = atPressure(settings, 'hardness', 1, .5);
      if (h >= 0 && h <= 1) result.peakHardness = h;
    }
    if (e.jitterPct !== 50 || e.follows || b.flowPct !== undefined) return result;
    const linear = num(settings, 'opaque_linearize', 0);
    if (!(linear > 0 && linear <= 1 && b.opacity > 0)) return result;
    if (b.scatterOn && !b.smudgeOn && !Object.keys(settings.offset_by_random?.inputs || {}).length) {
      // Native offset sigma is relative to base radius. A uniform PS
      // interval needs sqrt(3) times that half-width for the same variance.
      result.spread = Math.min(1000, b.scatterPct * Math.sqrt(3) / scale);
    } else if (!e.washes) return result;
    const n = 1 + linear * (Math.max(1, 2 * (actual + basic)) - 1);
    if (['opaque', 'opaque_multiply'].some(k =>
        Object.keys(settings[k]?.inputs || {}).some(axis => axis !== 'pressure'))) {
      if (b.scatterOn && !b.smudgeOn)
        Object.assign(result, randomDabOpacity(settings, n, step));
      return result;
    }
    // An ellipse with a uniformly varying aspect ratio covers more area
    // than one at its mean ratio. Integrate 1/ratio for the fixed PS nib.
    let area = 1;
    const r = settings.elliptical_dab_ratio?.inputs?.random;
    if (r?.length === 2 && r[0]?.[0] === 0 && r[1]?.[0] === 1 && r[0][1] === -r[1][1]) {
      const d = Math.abs(r[0][1]) * b.roundness / 100;
      if (d > 0 && d < 1) area = Math.atanh(d) / d;
    }
    // A translucent ellipse that varies all the way to a circle can
    // exchange its flow correction for an equivalent short-axis area.
    // Fully opaque dabs have no flow correction to give up.
    if (result.spread && b.opacity < 1 && area > 1 && 100 / b.roundness - Math.abs(r[0][1]) === 1) {
      result.roundness = b.roundness * area;
      area = 1;
    }
    result.flow = 1 - Math.pow(1 - b.opacity, area / n);
    // A paint tool cannot pick up color. Approximate three successive
    // pigment deposits on white, keeping a stroke-wide opacity ceiling.
    if (e.washes) {
      const ceiling = wetDab(settings, b, actual + basic * scale);
      result.ceiling = ceiling ?? b.opacity * (1 - b.smudgeAmount ** 3);
      if (ceiling !== undefined) result.peakHardness = b.hardness;
      if (result.flow > 0 && result.flow < 1 && b.roundness <= 20)
        result.softWash = true;
    }
    return result;
  }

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
    // The embedded brush name is already a display name. Treat a period
    // as an extension separator only on the input file (e.g. "Ink 1.5.myb").
    const name = /^brushconv\//.test(parentRaw) ? parentName :
      (fileName ? fileName.replace(/\.myb$/i, '') : parentName || 'mypaint');
    if (smudge > 0) warnings.push('MyPaint 混色比例已读取；跨引擎混色效果仍需验证');
    if (eraser > 0) warnings.push('MyPaint 橡皮模式已读取；不支持该模式的目标需手动切换橡皮工具');
    if(num(settings,'dabs_per_second',0)>0)warnings.push('该 MyPaint 笔刷含按时间喷点，静态间距只按基础/实际半径采样密度估算');
    const offsetRandom = Math.max(0, num(settings, 'offset_by_random', 0));
    const scatterPct = clamp(offsetRandom * 100, 0, 1000);
    const sizeJitterPct = clamp(Math.max(0, num(settings, 'radius_by_random', 0)) * 100, 0, 100);
    const randHalf = key => {
      const arr = settings[key]?.inputs?.random;
      if (!Array.isArray(arr) || arr.length < 2) return 0;
      let lo = Infinity, hi = -Infinity;
      for (const p of arr) {
        if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[1])) {
          if (p[1] < lo) lo = p[1];
          if (p[1] > hi) hi = p[1];
        }
      }
      return hi > lo ? (hi - lo) / 2 : 0;
    };
    const colorAmt = keys => {
      const base = Math.max(...keys.map(k => Math.abs(num(settings, k, 0))));
      if (base > 1e-6) return clamp(base, 0, 1);
      return clamp(Math.max(...keys.map(randHalf)), 0, 1);
    };
    const colorJitterHue = colorAmt(['change_color_h']);
    const colorJitterSat = colorAmt(['change_color_hsl_s', 'change_color_hsv_s']);
    const colorJitterVal = colorAmt(['change_color_v', 'change_color_l']);
    const colorDynamicsOn = colorJitterHue > 0.001 || colorJitterSat > 0.001 || colorJitterVal > 0.001;
    const smoothingStrength = clamp(Math.max(0, num(settings, 'slow_tracking', 0)) / 2, 0, 1);
    const inputPts = (key, axis) => {
      const arr = settings[key]?.inputs?.[axis];
      if (!Array.isArray(arr) || arr.length < 2) return null;
      const pts = [];
      for (const p of arr) {
        if (Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1])) pts.push([p[0], p[1]]);
      }
      return pts.length >= 2 ? pts : null;
    };
    const evalInput = (pts, x) => {
      if (!pts || !pts.length) return 0;
      const sorted = pts.slice().sort((a, b) => a[0] - b[0]);
      if (x <= sorted[0][0]) return sorted[0][1];
      if (x >= sorted[sorted.length - 1][0]) return sorted[sorted.length - 1][1];
      for (let i = 1; i < sorted.length; i++) {
        if (x <= sorted[i][0]) {
          const [x0, y0] = sorted[i - 1], [x1, y1] = sorted[i];
          const t = x1 === x0 ? 0 : (x - x0) / (x1 - x0);
          return y0 + (y1 - y0) * t;
        }
      }
      return sorted[sorted.length - 1][1];
    };
    const extraDyn = {};
    // 角度：仅严格 1:1 线性 0..180° 方向曲线视为跟随笔迹方向（非线性曲线不可当作方向跟随）
    const angDir = inputPts('elliptical_dab_angle', 'direction');
    const angAz = inputPts('elliptical_dab_angle', 'tilt_ascension');
    const angRand = inputPts('elliptical_dab_angle', 'random');
    const isLinearDirection = pts => pts && pts.length >= 2 &&
      Math.abs(evalInput(pts, 0)) <= 1 && Math.abs(evalInput(pts, 180) - 180) <= 1 &&
      pts.every(([x, y]) => Math.abs(y - x) <= 1.5);
    if (isLinearDirection(angDir)) {
      extraDyn.angleFollowStroke = true;
      extraDyn.dynamicsControlAngle = 6;
      extraDyn.bruRotationMode = 1;
    } else if (angAz && curveVaries(angAz)) {
      extraDyn.shapeAzimuth = true;
      extraDyn.bruRotationMode = 5;
    }
    if (angRand && curveVaries(angRand)) {
      const ys = angRand.map(p => p[1]);
      const halfDeg = (Math.max(...ys) - Math.min(...ys)) / 2;
      if (halfDeg > 0.5) extraDyn.angleJitterDeg = clamp(halfDeg, 0, 180);
    }
    // 圆度：随机与压感
    const ratioRand = inputPts('elliptical_dab_ratio', 'random');
    if (ratioRand && curveVaries(ratioRand)) {
      const ys = ratioRand.map(p => p[1]);
      const delta = Math.max(...ys) - Math.min(...ys);
      if (delta > 0.01) {
        const minRound = 100 / Math.max(1, ratio + delta);
        extraDyn.roundnessJitterPct = clamp((1 - minRound / roundness) * 100, 0, 100);
      }
    }
    const ratioPress = inputPts('elliptical_dab_ratio', 'pressure');
    if (ratioPress && curveVaries(ratioPress)) {
      const delta = evalInput(ratioPress, 0) - evalInput(ratioPress, 1);
      if (delta > 0.01) {
        const minRound = 100 / Math.max(1, ratio + delta);
        extraDyn.dynamicsControlRoundness = 2;
        extraDyn.minRoundnessRatio = clamp(minRound / roundness, 0.05, 1);
      }
    }
    // 不透明度随机
    const opRand = inputPts('opaque', 'random');
    if (opRand && curveVaries(opRand) && opacity > 0) {
      const ys = opRand.map(p => p[1]);
      const span = Math.max(...ys) - Math.min(...ys);
      if (span > 0.005) extraDyn.opacityJitterPct = clamp((span / opacity) * 100, 0, 100);
    }
    // 倾斜（libmypaint v1.6.1：90°=直立、0°=平放）
    const tiltSz = inputPts('radius_logarithmic', 'tilt_declination');
    if (tiltSz && curveVaries(tiltSz)) {
      const delta = evalInput(tiltSz, 0) - evalInput(tiltSz, 90);
      if (delta > 0.01) {
        extraDyn.tiltSizeDyn = clamp((Math.exp(delta) - 1) / 1.5, 0, 1);
        const knee = tiltSz.find(p => p[0] > 0 && p[0] < 90 && Math.abs(p[1]) < 1e-4);
        if (knee) extraDyn.tiltAngleDeg = clamp(knee[0], 0, 90);
      }
    }
    const tiltOp = inputPts('opaque', 'tilt_declination');
    if (tiltOp && curveVaries(tiltOp) && opacity > 0) {
      const delta = evalInput(tiltOp, 90) - evalInput(tiltOp, 0);
      if (delta > 0.005) {
        extraDyn.tiltOpacityDyn = clamp(delta / opacity, 0, 1);
        if (extraDyn.tiltAngleDeg === undefined) {
          const knee = tiltOp.find(p => p[0] > 0 && p[0] < 90 && Math.abs(p[1]) < 1e-4);
          if (knee) extraDyn.tiltAngleDeg = clamp(knee[0], 0, 90);
        }
      }
    }
    // 速度（speed1，高速相对静止偏移）
    const spdSz = inputPts('radius_logarithmic', 'speed1');
    if (spdSz && curveVaries(spdSz)) {
      const delta = evalInput(spdSz, 4) - evalInput(spdSz, 0);
      if (Math.abs(delta) > 0.01) {
        const amt = clamp((Math.exp(delta) - 1) / 0.8, -1, 1);
        extraDyn.speedSizePct = Math.round(amt * 100);
        if (amt >= 0) extraDyn.speedSizeDyn = amt;
      }
    }
    const spdOp = inputPts('opaque', 'speed1');
    if (spdOp && curveVaries(spdOp) && opacity > 0) {
      const delta = evalInput(spdOp, 4) - evalInput(spdOp, 0);
      if (Math.abs(delta) > 0.005) {
        const amt = clamp(delta / opacity, -1, 1);
        extraDyn.speedOpacityPct = Math.round(amt * 100);
        if (amt >= 0) extraDyn.speedOpacityDyn = amt;
      }
    }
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
        ...extraDyn,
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
        _mybPureSmudge: pureSmudge(settings),
        _mybEllipse: ellipseMotion(settings, angle, roundness, spacingPct),
        ...(Object.keys(extraDyn).length ? { _mybParsedDyn: Object.assign({}, extraDyn) } : {}),
        _rawMyb: bytes,
        source: 'mypaint'
      }],
      warnings: warnings
    };
    result.brushes[0]._mybAdobeDabs = adobeDabs(settings, result.brushes[0]);
    result.brushes[0]._mybRandomRadius = randomRadius(settings, result.brushes[0]);
    if (Object.keys(settings.radius_logarithmic?.inputs || {}).some(k => k !== 'pressure'))
      warnings.push('MyPaint 含随机、速度或其他动态半径。跨格式只能近似笔径范围，实际粗细会随运笔方式变化。');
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
  function globalPressureCurve(brush) {
    const raw = (Array.isArray(brush && brush.pressureCurve) && brush.pressureCurve.length >= 2) ? brush.pressureCurve
      : (Array.isArray(brush && brush.gopaintPressureCurve) && brush.gopaintPressureCurve.length >= 2
          ? brush.gopaintPressureCurve.map(function (p) { return { x: Number(p.x) / 255, y: Number(p.y) / 255 }; })
          : procreateCurve(brush, 'dynamicsPressureOverall'));
    if (!raw || raw.length < 2) return null;
    const out = [];
    for (const p of raw) {
      const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
      const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      out.push([clamp(x, 0, 1), clamp(y, 0, 1)]);
    }
    out.sort(function (a, b) { return a[0] - b[0]; });
    const linear = out.length === 2 && Math.abs(out[0][0]) < 1e-5 && Math.abs(out[0][1]) < 1e-5 &&
      Math.abs(out[1][0] - 1) < 1e-5 && Math.abs(out[1][1] - 1) < 1e-5;
    return linear ? null : out;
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

  // libmypaint interpolates in log space. Keep source knots and spend the
  // remaining input slots where straight log segments shrink the radius most.
  function logSizeCurve(curve, floor) {
    const radius = x => floor + (1 - floor) * curveAt(curve, x);
    const points = curveXs(curve, 8).map(x => [x, Math.log(radius(x))]);
    while (points.length < 8) {
      let worst = 0.001, insert = 0, extra;
      for (let i = 1; i < points.length; i++) {
        const [x0, y0] = points[i - 1], [x1, y1] = points[i];
        const x = (x0 + x1) / 2;
        const target = radius(x);
        const error = target - Math.exp((y0 + y1) / 2);
        if (error > worst && x > x0 && x < x1) {
          worst = error;
          insert = i;
          extra = [x, Math.log(target)];
        }
      }
      if (!extra) break;
      points.splice(insert, 0, extra);
    }
    return points;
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
    const pressureOff = !!(opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')));
    const sizePress = pressureOff ? false : (brush.pressureSize === undefined ? brush.pressure : brush.pressureSize);
    /* 不透明度这里只认「导出时明确要求关压感」：
       MyPaint 的 opaque_multiply 很多笔刷自带一个落笔门控曲线（0→1 立刻拉满），
       读侧算出来 pressureOpacity=false（因为整条笔刷不透明度不随压感变），
       拿它当「用户关掉了压感」去摘曲线，会把门控一起摘掉——落笔会多一个圆点。
       明确关压感只有一条可靠信号：调用方传了 opts.pressure === false。 */
    const opPress = pressureOff || (src.pressureOpacity === true && brush.pressureOpacity === false) ? false : true;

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
      const splitFlow = writeFlow || src.flowPct !== undefined;
      const dropMultiplier = !splitFlow && curveVaries(mp);
      if (dropMultiplier) {
        dropCurve(settings, 'opaque_multiply');
        if (!near(num(settings, 'opaque_multiply', 1), 1, 1e-9)) setBase(settings, 'opaque_multiply', 1);
      }
      const op = settings.opaque;
      const opPts = op && op.inputs && Array.isArray(op.inputs.pressure) ? op.inputs.pressure : null;
      const dropOpacity = curveVaries(opPts);
      if (dropOpacity) dropCurve(settings, 'opaque');
      if (dropMultiplier || dropOpacity || changed('opacity')) {
        // The imported peak already contains any static opaque_multiply
        // and constant input offsets. Do not apply them a second time.
        let factor = splitFlow ? 1 : atPressure(settings, 'opaque_multiply', 1, 1);
        if (factor <= 0 && opacity > 0) {
          setBase(settings, 'opaque_multiply', num(settings, 'opaque_multiply', 1) + 1 - factor);
          factor = 1;
        }
        const base = num(settings, 'opaque', 1);
        const offset = atPressure(settings, 'opaque', 1, 1) - base;
        if (factor > 0 && !near((base + offset) * factor, opacity, 1e-9))
          setBase(settings, 'opaque', opacity / factor - offset);
      }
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
    if (changed('scatterOn') && brush.scatterOn === false) {
      setBase(settings, 'offset_by_random', 0);
      settings.offset_by_random.inputs = {};
    } else if ((changed('scatterOn') || changed('scatterPct')) && !near(scatter, num(settings, 'offset_by_random', 0), 1e-9))
      setBase(settings, 'offset_by_random', scatter);
    const jitter = clamp(Math.max(0, brush.sizeJitterPct || 0) / 100, 0, 1);
    if (changed('sizeJitterPct') && !near(jitter, num(settings, 'radius_by_random', 0), 1e-9))
      setBase(settings, 'radius_by_random', jitter);

    const colorChanged = changed('colorDynamicsOn');
    if (colorChanged && brush.colorDynamicsOn === false) {
      // Both HSV and HSL can contribute at once, including through
      // speed and random inputs even when a channel's base is zero.
      for (const key of ['change_color_h','change_color_hsl_s','change_color_hsv_s','change_color_v','change_color_l']) {
        if (settings[key] === undefined) continue;
        setBase(settings, key, 0);
        settings[key].inputs = {};
      }
    } else {
      for (const [key, settingName] of [
        ['colorJitterHue', 'change_color_h'], ['colorJitterSat', 'change_color_hsl_s'], ['colorJitterVal', 'change_color_v']
      ]) {
        if (colorChanged || changed(key)) setBase(settings, settingName, brush.colorDynamicsOn ? clamp(brush[key] || 0, 0, 1) : 0);
      }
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
    if (pressureOff) {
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
    const pressureOff = !!(opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')));
    const rawSmudgePts = pressureOff ? [] : (validSmudgePoints(brush.smudgePressurePointsRaw) || []);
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
    const colorRand = v => {
      const amt = brush.colorDynamicsOn ? clamp(v || 0, 0, 1) : 0;
      return amt > 0 ? setting(0.0, { random: [[0, -amt], [1, amt]] }) : setting(0.0);
    };
    const settings = {
      anti_aliasing: setting(1.0),
      change_color_h: colorRand(brush.colorJitterHue),
      change_color_hsl_s: colorRand(brush.colorJitterSat),
      change_color_hsv_s: setting(0.0),
      change_color_l: setting(0.0),
      change_color_v: colorRand(brush.colorJitterVal),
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
       按曲线形状取点（最多 8 点，MyPaint 每条输入的上限），否则回退全局压感曲线（画世界 f163 /
       天生会画全局曲线 / Procreate dynamicsPressureOverall），再无则保持直线。
       语义按「最小值 + (1 - 最小值) × 曲线」近似。 */
    const globalCurve = globalPressureCurve(brush);
    const sizeCurve = procreateCurve(brush, 'dynamicsPressureSizeCurve') || globalCurve;
    const opacityCurve = procreateCurve(brush, 'dynamicsPressureOpacityCurve') || globalCurve;
    const weakNativeRatio = pressureOff ? null : weakNativePencilSizeRatio(brush, opts);
    if (weakNativeRatio !== null) {
      // MyPaint stores additive log-radius. Keep both native diameter
      // endpoints and sample the small linear change between them.
      settings.radius_logarithmic.inputs = {pressure:[0, 0.25, 0.5, 0.75, 1].map(x =>
        [x, Math.log(weakNativeRatio + (1 - weakNativeRatio) * x)])};
    } else if (!pressureOff && (brush.pressureSize === undefined ? brush.pressure : brush.pressureSize)) {
      const rawMinR = Math.max(0, Math.min(1, brush.minSizeRatio === undefined ? 0.3 : brush.minSizeRatio));
      const minR = encodeMinSizeRatio(rawMinR);
      const lo = Math.log(radius * minR);
      const hi = Math.log(radius);
      if (sizeCurve && hi > lo) {
        settings.radius_logarithmic.inputs = { pressure: logSizeCurve(sizeCurve, minR) };
      } else if (hi > lo && brush.source === 'ibispaint' && opts?.fidelity !== false &&
          opts?.referenceFrame !== 'legacy') {
        // A two-point log-radius ramp collapses a zero minimum at half
        // pressure. Sample the linear diameter response before taking logs.
        settings.radius_logarithmic.inputs = {
          pressure: [0, 1/64, 1/16, 1/8, 1/4, 1/2, 3/4, 1].map(x =>
            [x, x === 0 ? lo - hi : Math.log(rawMinR + (1 - rawMinR) * x)])
        };
      } else if (hi > lo) {
        settings.radius_logarithmic.inputs = {
          pressure: [[0.0, lo-hi], [1.0, 0]]
        };
      }
    }
    if (!pressureOff && brush.pressureOpacity) {
      const lo = Math.max(0, Math.min(1, brush.minOpacityRatio === undefined ? 0.3 : brush.minOpacityRatio));
      if (opacityCurve) {
        /* 第一个点 (0,0) 是落笔门控（压力为 0 不出墨），保留并去重 x=0.0001 */
        const xs = curveXs(opacityCurve, 7).map(function (x) { return x <= 0 ? 0.0001 : x; })
          .filter(function (x, i, a) { return a.indexOf(x) === i; });
        settings.opaque_multiply.inputs.pressure = [[0, 0]].concat(xs.map(function (x) {
          return [x, Math.max(0, Math.min(1, lo + (1 - lo) * curveAt(opacityCurve, x)))];
        }));
      } else {
        settings.opaque_multiply.inputs.pressure = [[0,0],[0.0001,lo],[0.5,1],[1,1]];
      }
    }
    if (Number.isFinite(brush.flowPct)) {
      if (!pressureOff && brush.pressureOpacity) {
        const response = settings.opaque_multiply.inputs.pressure.slice(1)
          .map(([x, y]) => [x, opacity * (y - 1)]);
        response.unshift([0, response[0][1]]);
        settings.opaque.inputs.pressure = response;
      }
      settings.opaque_multiply = flowGate(clamp(brush.flowPct, 0, 1));
    }
    // 跨格式原生动态近似映射（直立/静止零偏移，不干扰无倾斜无速度的基准压感笔迹）：
    // 1. 不透明度随机（或源无不透明度随机但带流量随机时近似投影）→ opaque.inputs.random
    const opJitSrc = brush.opacityJitterPct === undefined ? brush.flowJitterPct : brush.opacityJitterPct;
    if (Number.isFinite(opJitSrc) && opJitSrc > 0 && opacity > 0) {
      const jitAmt = clamp(opJitSrc / 100, 0, 1);
      settings.opaque.inputs.random = [[0, -opacity * jitAmt], [1, 0]];
    }
    // 2. 角度随机 / 跟随笔迹方向 / 手写笔方位角 → elliptical_dab_angle.inputs
    const halfAngleDeg = Number.isFinite(brush.angleJitterDeg) && brush.angleJitterDeg > 0
      ? clamp(brush.source === 'abr' ? brush.angleJitterDeg * 3.6
        : brush.source === 'sai2' ? brush.angleJitterDeg / 2 : brush.angleJitterDeg, 0, 180)
      : 0;
    if (halfAngleDeg > 0.5) {
      settings.elliptical_dab_angle.inputs.random = [[0, -halfAngleDeg], [1, halfAngleDeg]];
    }
    const followsDir = !brush._bruModernRotationOff && (brush.bruRotationMode === 1 || brush.dynamicsControlAngle === 6 ||
      (brush.angleFollowStroke === true && brush.bruRotationMode !== 0 && brush.dynamicsControlAngle !== 0));
    if (followsDir) {
      settings.elliptical_dab_angle.inputs.direction = [[0, 0], [180, 180]];
    } else if (brush.bruRotationMode === 5 || brush.shapeAzimuth === true) {
      settings.elliptical_dab_angle.inputs.tilt_ascension = [[-180, -180], [180, 180]];
    }
    // 3. 圆度随机 / 圆度压感 → elliptical_dab_ratio.inputs
    if (Number.isFinite(brush.roundnessJitterPct) && brush.roundnessJitterPct > 0) {
      const baseRound = Math.max(5, Math.min(100, brush.roundness === undefined ? 100 : brush.roundness));
      const baseRatio = 100 / baseRound;
      const minRound = Math.max(5, baseRound * (1 - clamp(brush.roundnessJitterPct / 100, 0, 0.95)));
      const ratioDelta = Math.max(0, Math.min(9, 100 / minRound - baseRatio));
      if (ratioDelta > 0.01) settings.elliptical_dab_ratio.inputs.random = [[0, 0], [1, ratioDelta]];
    }
    if (!pressureOff && brush.dynamicsControlRoundness === 2 &&
        Number.isFinite(brush.minRoundnessRatio) && brush.minRoundnessRatio >= 0 && brush.minRoundnessRatio < 1) {
      const baseRound = Math.max(5, Math.min(100, brush.roundness === undefined ? 100 : brush.roundness));
      const baseRatio = 100 / baseRound;
      const minRound = Math.max(5, baseRound * brush.minRoundnessRatio);
      const ratioDelta = Math.max(0, Math.min(9, 100 / minRound - baseRatio));
      if (ratioDelta > 0.01) settings.elliptical_dab_ratio.inputs.pressure = [[0, ratioDelta], [1, 0]];
    }
    // Krita 喷枪速率（_kritaAirbrush.rate / PaintOpSettings/rate）→ dabs_per_second
    if (brush.source === 'krita') {
      const airRate = Number(brush._kritaAirbrush?.rate ?? brush._rawParsedFlags?.pixelAirbrushTiming);
      if (Number.isFinite(airRate) && airRate > 0) {
        settings.dabs_per_second = setting(clamp(airRate, 0, 100));
      }
    }
    // 4. 倾斜大小 / 不透明度 → tilt_declination（MyPaint 90°=直立、0°=平放，直立处恒 0 偏移）
    const tiltSizeAmt = Number.isFinite(brush.tiltSizeDyn) && brush.tiltSizeDyn > 0
      ? clamp(brush.tiltSizeDyn, 0, 1)
      : (brush.dynamicsControlSize === 3 && Number.isFinite(brush.minSizeRatio) && brush.minSizeRatio < 1
          ? clamp(1 - brush.minSizeRatio, 0, 1) : 0);
    const tiltOpAmt = Number.isFinite(brush.tiltOpacityDyn) && brush.tiltOpacityDyn > 0
      ? clamp(brush.tiltOpacityDyn, 0, 1)
      : (brush.dynamicsControlOpacity === 3 && Number.isFinite(brush.minOpacityRatio) && brush.minOpacityRatio < 1
          ? clamp(1 - brush.minOpacityRatio, 0, 1) : 0);
    // libmypaint v1.6.1: 90 - 60 * hypot(xtilt, ytilt). Keep the neutral
    // segment above the source elevation. A zero threshold has no active span.
    const elevation = Number.isFinite(brush.tiltAngleDeg) ? clamp(brush.tiltAngleDeg, 0, 90) : 60;
    function tiltCurve(amount) {
      return elevation < 90 ? [[0, amount], [elevation, 0], [90, 0]] : [[0, amount], [90, 0]];
    }
    if (tiltSizeAmt > 0 && elevation > 0) {
      settings.radius_logarithmic.inputs.tilt_declination = tiltCurve(Math.log(1 + tiltSizeAmt * 1.5));
    }
    if (tiltOpAmt > 0 && opacity > 0 && elevation > 0) {
      settings.opaque.inputs.tilt_declination = tiltCurve(-opacity * tiltOpAmt);
    }
    // speed1 is logarithmic and can be negative at low speeds. libmypaint
    // extrapolates both end segments, so keep each end flat.
    const ir = isNode ? require('./ir.js') : root.BC.ir;
    const speedSzAmt = clamp(ir.signedSpeed(brush, 'size'), -1, 1);
    const speedOpAmt = clamp(ir.signedSpeed(brush, 'opacity'), -1, 1);
    const speedCurve = delta => [[-2, 0], [0, 0], [4, delta], [5, delta]];
    if (Math.abs(speedSzAmt) > 1e-3) {
      settings.radius_logarithmic.inputs.speed1 = speedCurve(Math.log(1 + speedSzAmt * 0.8));
    }
    if (Math.abs(speedOpAmt) > 1e-3 && opacity > 0) {
      const delta = clamp(opacity * speedOpAmt, -opacity, 1 - opacity);
      if (delta) settings.opaque.inputs.speed1 = speedCurve(delta);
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
