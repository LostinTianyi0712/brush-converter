/* Infinite Painter brush: .prbr = zip { properties.json, preview?, head?, texture? }
   properties.json layout (observed on real files):
     display-name, head-properties{spacing, softness, angle, flow, structure, ...},
     stroke-properties{paint-size, paint-opacity, size-maximum, ...},
     blend-properties{flow, strength, smudge-amount, mix-in}, dynamics-properties{pressure profiles} */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const png = isNode ? require('./png.js') : root.BC.png;

  const HEAD_ENTRY = 'head';

  function isPrbr(bytes) {
    if (!bytes || !zip.isZip(bytes)) return false;
    try {
      const entries = zip.read(bytes);
      const hasProps = entries.some(function (e) { return /(^|\/)properties\.json$/i.test(e.name); });
      return hasProps;
    } catch (e) {
      return false;
    }
  }

  function num(obj, path, fallback) {
    let cur = obj;
    for (const key of path) {
      if (!cur || typeof cur !== 'object') return fallback;
      cur = cur[key];
    }
    return (typeof cur === 'number' && isFinite(cur)) ? cur : fallback;
  }

  function bool(obj, path, fallback) {
    let cur = obj;
    for (const key of path) {
      if (!cur || typeof cur !== 'object') return fallback;
      cur = cur[key];
    }
    return typeof cur === 'boolean' ? cur : fallback;
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  /* Pressure profile = flat [x0,y0,x1,y1,...] in 0..1. Return min/max y. */
  function profileRange(profile) {
    if (!profile || !profile.length) return null;
    let lo = Infinity, hi = -Infinity;
    for (let i = 1; i < profile.length; i += 2) {
      const y = profile[i];
      if (typeof y !== 'number' || !isFinite(y)) continue;
      if (y < lo) lo = y;
      if (y > hi) hi = y;
    }
    if (!isFinite(lo) || !isFinite(hi)) return null;
    return { lo: lo, hi: hi };
  }

  function safeResource(name) {
    return typeof name === 'string' && !/[\\:\x00-\x1f]/.test(name) &&
      name.split('/').every(p => p && !/[. ]$/.test(p)) &&
      !/(^|\/)(properties\.json|preview(?:\.png)?)$/i.test(name);
  }

  function parsePrbr(bytes, fileName) {
    const entries = zip.read(bytes);
    const warnings = [];
    let props = null;
    let propsRawText = null;
    let preview = null;
    const resources = [];
    for (const e of entries) {
      if (e.dir) continue;
      if (/(^|\/)properties\.json$/i.test(e.name)) {
        propsRawText = util.utf8Decode(e.data());
        try { props = JSON.parse(propsRawText); } catch (err) { throw new Error('.prbr 的 properties.json 解析失败'); }
      } else if (/(^|\/)preview(?:\.png)?$/i.test(e.name)) {
        preview = e.data();
      } else if (safeResource(e.name)) {
        resources.push({name:e.name, data:e.data()});
      } else warnings.push('Infinite Painter 已跳过路径异常的附件。');
    }
    if (!props) throw new Error('.prbr 缺少 properties.json');
    const head = props['head-properties'] || {};
    const stroke = props['stroke-properties'] || {};
    const blend = props['blend-properties'] || {};
    const dyn = props['dynamics-properties'] || {};
    const jitter = props['jitter-properties'] || {};
    const tex = props['texture-properties'] || {};

    const name = String(props['display-name'] || (fileName || '').replace(/\.[^.]+$/, '') || 'infinite painter brush');
    const sizeRaw = num(stroke, ['paint-size'], 0);
    /* size-maximum 是尺寸倍数（写侧 322 行保留不映射），不是像素兜底：
       paint-size 缺失/≤0 时用默认像素尺寸，不能把 1~3 倍当成 1~3px 笔刷。 */
    let sizePx = sizeRaw > 0 ? sizeRaw : 40;
    // very large values are likely relative units; clamp to sane brush px
    sizePx = clamp(sizePx, 0.1, 2000);
    const spacingPct = readSpacing(num(head, ['spacing'], 0.1));
    const opacity = clamp(num(stroke, ['paint-opacity'], 1), 0, 1);
    const softness = clamp(num(head, ['softness'], 0), 0, 1);
    const hardness = 1 - softness;
    const angleRad = num(head, ['angle'], 0);
    const angle = angleRad * 180 / Math.PI;
    const pressureSize = bool(dyn, ['pressure - effects size'], false);
    const pressureFlow = bool(dyn, ['pressure - effects flow'], false);
    const sizeProfile = profileRange(dyn['pressure profile - size']);
    const flowProfile = profileRange(dyn['pressure profile - flow']);
    let minSizeRatio = 1;
    if (pressureSize && sizeProfile && sizeProfile.hi > sizeProfile.lo) {
      /* 下限放到 0：sai_2.prbr 的尺寸曲线本来就是 0→1（零点完全消失），
         钳到 0.02 会让「原样导出」把曲线中段从 0.544 抬到 0.553。 */
      minSizeRatio = clamp(sizeProfile.lo / Math.max(0.001, sizeProfile.hi), 0, 1);
    }
    let minOpacityRatio = 1;
    if (pressureFlow && flowProfile && flowProfile.hi > flowProfile.lo) {
      minOpacityRatio = clamp(flowProfile.lo / Math.max(0.001, flowProfile.hi), 0, 1);
    }
    // Custom brushes can contain a root-level black RGBA 'head' PNG.
    // The profile affects rendering, not the source alpha mask itself.
    const source = props['source-properties'] || {};
    const headName = source.head || (source['custom-head'] ? 'custom' : 'round');
    const image = resources.find(item => item.name === HEAD_ENTRY);
    let tip = null;
    if (source['custom-head'] && image) {
      try {
        const bitmap = png.decode(image.data);
        const color = source['head - color'] === true;
        const rgba = color ? bitmap.rgba : png.toMaskRgba(bitmap.rgba);
        tip = {w:bitmap.width, h:bitmap.height, rgba};
        if (color || JSON.stringify(source['head - profile'] || [0,1,1,0]) !== '[0,1,1,0]')
          warnings.push('Infinite Painter 已读取自定义笔尖，颜色及色调曲线跨格式效果待核对。');
      } catch (err) { warnings.push('Infinite Painter 自定义笔尖解码失败，保留原资源。'); }
    }
    if (!tip) warnings.push(source['custom-head']
      ? 'Infinite Painter 自定义笔尖缺失或不可读，跨格式暂用合成圆头。'
      : 'Infinite Painter 内置笔尖（' + headName + '）未随文件保存，转换时根据硬度合成圆头。');
    /* 【minor-fix】smudge-amount 过去只出现在告警文案里，值本身没有进 brush：
       「读了但没落到任何字段」等于跨格式必然丢。这里落到通用的混色字段上，
       写侧再按同一个键写回（见 writePrbr），本格式往返与跨格式都能带上。 */
    const wet = clamp(num(blend, ['smudge-amount'], 0), 0, 1);
    if (wet > 0.5) warnings.push('该 Infinite Painter 笔刷含较强混色/涂抹（smudge=' + wet.toFixed(2) + '），转换后只保留基础笔迹');
    /* 【minor-fix】以下四组同属「源里有、过去一律不读」：
       head.flow（0..1 流量）、stroke.wet-edges（0..1 湿边）、
       jitter.size/angle/scatter（抖动，0..1 与角度制）、texture.structure（纹理强度）。
       写回键与读键一一对应，单位按已观测样本（见 _probe/minor-fix/report.md）。 */
    const headFlow = num(head, ['flow'], 1);
    const useTrajectory = bool(head, ['use-trajectory'], false);
    const wetEdges = num(stroke, ['wet-edges'], 0);
    const lazyStroke = clamp(num(stroke, ['lazy-stroke'], 0), 0, 1);
    const jitSize = num(jitter, ['size'], 0);
    const jitAngle = num(jitter, ['angle'], 0);
    const jitScatter = num(jitter, ['scatter'], 0);
    const jitFlow = clamp(num(jitter, ['flow'], 0), 0, 1);
    const jitTexPos = clamp(num(jitter, ['texture-position'], 0), 0, 1);
    const tipH = clamp(num(jitter, ['color-hue'], 0), 0, 1);
    const tipS = clamp(num(jitter, ['color-saturation'], 0), 0, 1);
    const tipV = clamp(num(jitter, ['color-brightness'], 0), 0, 1);
    const strH = clamp(num(jitter, ['color-start hue'], 0), 0, 1);
    const strS = clamp(num(jitter, ['color-start saturation'], 0), 0, 1);
    const strV = clamp(num(jitter, ['color-start brightness'], 0), 0, 1);
    const hasTipColor = tipH > 0 || tipS > 0 || tipV > 0;
    const hasStrokeColor = strH > 0 || strS > 0 || strV > 0;
    const tiltGrad = clamp(num(dyn, ['tilt - gradation'], 0), 0, 1);
    const texInvert = bool(tex, ['invert'], false);
    const texAngle = num(tex, ['angle'], 0);
    const texScale = num(tex, ['scale'], 1);
    // Preserve native x/y pairs without assuming whether x increases
    // with pen elevation or with its complement.
    const painterProfiles = {};
    for (const [key, points] of Object.entries(dyn)) {
      const m = /^(tilt|velocity) profile - (size|flow|scatter|texture|head depth|dilution)$/.exec(key);
      if (!m || !Array.isArray(points) || points.length < 4 || points.length > 512 ||
          points.length % 2 || !points.every(Number.isFinite)) continue;
      const flag = m[1] + ' - effects ' + m[2];
      painterProfiles[key] = {points:points.slice(), enabled:dyn[flag] === true};
    }
    if (Object.values(painterProfiles).some(p => p.enabled) || stroke.blendmode || stroke['glaze-strokes'])
      warnings.push('Infinite Painter 的倾斜、速度曲线及混合与釉色保留原生值，跨格式效果待验证');
    return {
      brushes: [{
        name: name,
        tip,
        ...(tip ? {_prbrTipState:util.brushFingerprint({tip})} : {}),
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: opacity,
        flowPct: clamp(headFlow, 0, 1),
        hardness: hardness,
        angle: angle,
        roundness: 100,
        ...(useTrajectory ? { angleFollowStroke: true, bruRotationMode: 1, dynamicsControlAngle: 6 } : {}),
        ...(lazyStroke > 0 ? { smoothingStrength: lazyStroke } : {}),
        pressure: pressureSize || pressureFlow,
        pressureSize: pressureSize,
        minSizeRatio: minSizeRatio,
        pressureOpacity: pressureFlow,
        minOpacityRatio: minOpacityRatio,
        smudgeOn: wet > 0.001,
        smudgeAmount: wet,
        wetEdgesOn: wetEdges > 0.001,
        wetEdgesAmount: clamp(wetEdges, 0, 1),
        sizeJitterPct: clamp(jitSize, 0, 1) * 100,
        angleJitterDeg: clamp(Math.abs(jitAngle), 0, 360),
        ...(jitFlow > 0 ? { flowJitterPct: jitFlow * 100 } : {}),
        ...(hasTipColor || hasStrokeColor ? {
          colorDynamicsOn: true,
          colorPerTip: hasTipColor ? true : false,
          colorJitterHue: hasTipColor ? tipH : strH,
          colorJitterSat: hasTipColor ? tipS : strS,
          colorJitterVal: hasTipColor ? tipV : strV
        } : {}),
        ...(tiltGrad > 0 ? { tiltGradationDyn: tiltGrad } : {}),
        scatterOn: jitScatter > 0,
        scatterPct: clamp(jitScatter, 0, 1) * 100,
        textureDepth: clamp(num(tex, ['structure'], 0), 0, 1),
        ...(jitTexPos > 0 ? { textureOffsetJitter: true } : {}),
        ...(texInvert ? { textureInverted: true } : {}),
        ...(Math.abs(texAngle) > 1e-6 ? { textureRotation: texAngle } : {}),
        ...(texScale > 0 && Math.abs(texScale - 1) > 1e-6 ? { textureScale: texScale } : {}),
        source: 'infpainter',
        ...(Object.keys(painterProfiles).length ? {painterProfiles} : {}),
        ...(Number.isInteger(stroke.blendmode) ? {painterBlendMode:stroke.blendmode} : {}),
        ...(Number.isFinite(stroke['glaze-strokes']) ? {painterGlazeStrokes:stroke['glaze-strokes']} : {}),
        headName: headName,
        /* 【minor-fix】源 properties.json 全量快照：写侧只覆盖自己映射过的键，
           其余原样写回（第 232 轮纪律：只透传未知、不覆盖已知）。 */
        ...(resources.length ? {_rawPrbrResources:resources} : {}),
        _rawPrbrProps: props,
        _rawPrbrPropsText: propsRawText,
        /* 【minor-fix 2】源 preview 原图（512×512 缩略图）。写侧以前总是用合成笔尖重新渲染，
           4900B 的预览被换成 1.6KB 的小图，Infinite Painter 笔刷列表里能直接看出糊了。 */
        _rawPrbrPreview: preview || undefined
      }],
      warnings: warnings
    };
  }

  /* ---------- write ---------- */
  function defaultProps() {
    return {
      'blend-properties': { 'flow': 1, 'mix-in': 0, 'mix-in dilution': 0, 'mix-wet': false, 'smudge-amount': 0, 'strength': 0.2 },
      'display-name': 'brush',
      'dynamics-properties': {
        'pressure - effects dilution': false,        'pressure - effects flow': false,
        'pressure - effects head depth': false,
        'pressure - effects scatter': false,
        'pressure - effects size': false,
        'pressure - effects texture': false,
        'pressure profile - dilution': [0, 0, 0.5, 0.5, 1, 1],
        'pressure profile - flow': [0, 0, 0.5, 0.5, 1, 1],
        'pressure profile - head depth': [0, 0, 0.5, 0.5, 1, 1],
        'pressure profile - scatter': [0, 0, 0.5, 0.5, 1, 1],
        'pressure profile - size': [0, 1, 0.5, 0.5, 1, 0],
        'pressure profile - texture': [0, 0, 0.5, 0.5, 1, 1],
        'tilt - effects dilution': false,
        'tilt - effects flow': false,
        'tilt - effects head depth': false,
        'tilt - effects scatter': false,
        'tilt - effects size': false,
        'tilt - effects texture': false,
        'tilt - gradation': 0,
        'tilt - offset': 0,
        'tilt profile - dilution': [0, 0, 0.5, 0.5, 1, 1],
        'tilt profile - flow': [0, 0, 0.5, 0.5, 1, 1],
        'tilt profile - head depth': [0, 0, 0.5, 0.5, 1, 1],
        'tilt profile - scatter': [0, 0, 0.5, 0.5, 1, 1],
        'tilt profile - size': [0, 0, 0.5, 0.5, 1, 1],
        'tilt profile - texture': [0, 0, 0.5, 0.5, 1, 1],
        'velocity - effects dilution': false,
        'velocity - effects flow': false,
        'velocity - effects head depth': false,
        'velocity - effects scatter': false,
        'velocity - effects size': false,
        'velocity - effects texture': false,
        'velocity profile - dilution': [0, 0, 0.5, 0.5, 1, 1],
        'velocity profile - flow': [0, 0, 0.5, 0.5, 1, 1],
        'velocity profile - head depth': [0, 0, 0.5, 0.5, 1, 1],
        'velocity profile - scatter': [0, 0, 0.5, 0.5, 1, 1],
        'velocity profile - size': [0, 0, 0.5, 0.5, 1, 1],
        'velocity profile - texture': [0, 0, 0.5, 0.5, 1, 1]
      },
      'head-properties': {
        'angle': 0, 'depth': 0, 'flow': 1, 'rotation': 0, 'screen-aligned': false,
        'softness': 0, 'spacing': 0.1, 'structure': 0, 'style': 0, 'use-trajectory': false
      },
      'jitter-properties': {
        'angle': 0, 'color-brightness': 0, 'color-hue': 0, 'color-saturation': 0,
        'color-start brightness': 0, 'color-start hue': 0, 'color-start saturation': 0,
        'flow': 0, 'scatter': 0, 'size': 0, 'start-angle': 0, 'texture-angle': 0,
        'texture-position': 0, 'texture-scale': 0, 'texture-start-position': 0
      },
      'parent': 2,
      'source-properties': {
        'custom-head': '', 'custom-stroke texture': '', 'head': '', 'head - color': false,
        'head - colorize': 1, 'head - conversion format': 1, 'head - profile': [0, 1, 1, 0], 'stroke texture': '',
        'stroke texture - color': false, 'stroke texture - colorize': 1, 'stroke texture - profile': [0, 1, 1, 0]
      },
      'stroke-properties': {
        'adhesion': 0, 'blend-opacity': 1, 'blend-size': 1, 'blendmode': 0, 'blendmode-intensity': 1,
        'erase-opacity': 1, 'erase-size': 1, 'flow-profile': [], 'glaze-strokes': 0,
        'has-flow-profile': false, 'has-size-profile': false, 'lazy-stroke': 0, 'paint-opacity': 1,
        'paint-size': 16, 'size-maximum': 1, 'size-profile': [], 'wet-edges': 0
      },
      'texture-properties': {
        'angle': 0, 'invert': false, 'pressure': 0, 'scale': 1, 'scale-size': 1,
        'softness': 0, 'stretch': 0, 'structure': 0, 'style': 0
      }
    };
  }

  /* 【minor-fix】写侧基座过去恒是 defaultProps()：106 个 properties 叶子只有 8 个
     会被覆写，其余全部退回模板默认值（.prbr→.prbr 往返实测 72/218 失真，
     smudge-amount / 6 条压力曲线 / texture.structure / parent 等全灭）。
     现在改成「默认值打底 + 源快照只透传未知键」：
       · MANAGED 里的键 = 本工具真正映射的键，写侧用 brush 值覆盖（行为与过去一致）；
       · 其余键（含 source-properties 全部子键、parent、blend-properties.strength、
         stroke-properties.blend-size/erase-size/lazy-stroke …）原样沿用源值；
       · 源里没有快照（非 .prbr 来源）时与过去完全一致。 */
  const MANAGED = {
    'blend-properties': ['smudge-amount'],
    'dynamics-properties': [
      'pressure - effects size', 'pressure - effects flow',
      'pressure profile - size', 'pressure profile - flow'
    ],
    'head-properties': ['angle', 'flow', 'softness', 'spacing'],
    'jitter-properties': ['angle', 'scatter', 'size'],
    'stroke-properties': ['paint-opacity', 'paint-size', 'wet-edges']
  };

  function sortedJson(v) {
    if (Array.isArray(v)) return '[' + v.map(sortedJson).join(',') + ']';
    if (v && typeof v === 'object') {
      return '{' + Object.keys(v).sort().map(function (k) { return JSON.stringify(k) + ':' + sortedJson(v[k]); }).join(',') + '}';
    }
    return JSON.stringify(v);
  }

  function cloneProps(p) {
    try { return JSON.parse(JSON.stringify(p)); } catch (e) { return null; }
  }
  function overlayUnknown(target, source) {
    if (!source || typeof source !== 'object') return target;
    for (const section of Object.keys(source)) {
      if (section === '__proto__' || section === 'constructor' || section === 'prototype') continue;
      const val = source[section];
      if (val === null || typeof val !== 'object' || Array.isArray(val)) {
        /* 顶层标量（display-name / parent）不受 MANAGED 段落表约束：
           只要源里有就沿用，写侧真正要改的键在下面显式赋新值。 */
        if (section !== 'display-name') target[section] = val;
        continue;
      }
      if (!Object.prototype.hasOwnProperty.call(target, section) || !target[section] || typeof target[section] !== 'object' || Array.isArray(target[section])) {
        target[section] = cloneProps(val) || {};
        continue;
      }
      const managed = MANAGED[section] || [];
      for (const key of Object.keys(val)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype' || managed.indexOf(key) >= 0) continue;
        target[section][key] = cloneProps(val[key]);
      }
    }
    return target;
  }
  // The minimum is a ratio of the observed peak. A rename or an edit to
  // another control must leave both the peak and all control points intact.
  function rescaleProfile(profile, min) {
    if (!Array.isArray(profile) || profile.length < 4 || profile.length % 2 ||
        !profile.every(Number.isFinite)) return null;
    const { lo, hi } = profileRange(profile);
    if (lo < 0 || hi > 1) return null;
    if (hi === lo) return min === 1 ? profile.slice() : null;
    if (Math.abs(lo / Math.max(0.001, hi) - min) < 1e-9) return profile.slice();
    const floor = min * hi;
    return profile.map((value, i) => i % 2 === 0 ? value :
      floor + (value - lo) / (hi - lo) * (hi - floor));
  }

  // Infinite Painter Head / Spacing is 0–200%. Keep the legacy reader
  // for files storing percentages directly, outside the fraction range.
  function readSpacing(value) {
    return value < 0 ? 1 : value <= 2 ? value * 100 : Math.min(value, 1000);
  }

  function spacingForExport(brush) {
    const pct = Number.isFinite(brush.spacingPct) ? brush.spacingPct : 10;
    const native = brush._rawPrbrProps?.['head-properties']?.spacing;
    if (Number.isFinite(native) && native >= 0 && native <= 2 && readSpacing(native) === pct) return native;
    return clamp(pct / 100, 0.001, 2);
  }

  // Scale the original canvas, not the bounds of non-transparent pixels.
  // On a small head a fractional row can be a large part of the brush.
  // Integrate alpha over each output row and keep the horizontal samples
  // intact. Integer magnification gives small stamps room for subpixel edges.
  function headMask(tip, roundness, limit) {
    const ratio = Number.isFinite(roundness) ? clamp(roundness / 100, 0.01, 1) : 1;
    const span = Math.max(tip.w, tip.h);
    const scale = ratio === 1 ? 1 : Math.max(1, Math.floor(Math.min(256, limit || 256) / span));
    const side = span * scale, height = scale * ratio;
    const gray = new Uint8Array(side * side);
    const left = Math.floor((side - tip.w * scale) / 2), top = ratio === 1 ? Math.floor((side - tip.h) / 2) : (side - tip.h * height) / 2;
    const row = new Float64Array(tip.w);
    for (let y = Math.floor(top); y < side - top; y++) {
      row.fill(0);
      const start = Math.max(0, Math.floor((y - top) / height));
      const end = Math.min(tip.h, Math.ceil((y + 1 - top) / height));
      for (let j = start; j < end; j++) {
        const edge = top + j * height;
        const weight = Math.min(y + 1, edge + height) - Math.max(y, edge);
        const offset = j * tip.w;
        for (let i = 0; i < tip.w; i++) row[i] += weight * tip.rgba[(offset + i) * 4 + 3];
      }
      let pos = y * side + left;
      for (let i = 0; i < tip.w; i++, pos += scale) {
        const value = Math.round(row[i]);
        if (scale === 1) gray[pos] = value;
        else gray.fill(value, pos, pos + scale);
      }
    }
    return {side, gray};
  }

  function writePrbr(brush, opts, headBytes) {
    const src = cloneProps(brush && brush._rawPrbrProps);
    const props = src ? overlayUnknown(defaultProps(), src) : defaultProps();
    /* 段落缺失（截断/外来文件）时补壳，避免下行直接抛错 */
    for (const section of ['blend-properties', 'dynamics-properties', 'head-properties', 'jitter-properties', 'source-properties', 'stroke-properties', 'texture-properties']) {
      if (!props[section] || typeof props[section] !== 'object') props[section] = defaultProps()[section];
    }
    if (headBytes) {
      // Observed custom heads use a separate 128-hex resource identifier.
      // Allocate a new ID only for a new bitmap, never for a scalar edit.
      const source = props['source-properties'];
      source['custom-head'] = Array.from(util.randomBytes(64), b => b.toString(16).padStart(2, '0')).join('');
      source.head = '';
      source['head - color'] = false;
      source['head - conversion format'] = 1;
    }
    props['display-name'] = String(brush.name || 'brush');
    if (brush.textureDepth !== undefined && Number.isFinite(Number(brush.textureDepth))) {
      props['texture-properties']['structure'] = clamp(Number(brush.textureDepth), 0, 1);
    }
    const sizePx = clamp(brush.sizePx || 16, 0.1, 2000);
    props['stroke-properties']['paint-size'] = sizePx;
    /* size-maximum 是「最大尺寸倍数」，本工具不映射它：
       源里有就原样保留（不动源数值才谈得上往返一致），没有则用中性 1。 */
    if (!(src && src['stroke-properties'] && isFinite(Number(src['stroke-properties']['size-maximum'])))) {
      props['stroke-properties']['size-maximum'] = 1;
    }
    props['stroke-properties']['paint-opacity'] = clamp(brush.opacity === undefined ? 1 : brush.opacity, 0, 1);
    props['head-properties']['spacing'] = spacingForExport(brush, opts);
    props['head-properties']['softness'] = Math.max(0, Math.min(1, 1 - (brush.hardness === undefined ? 1 : brush.hardness)));
    props['head-properties']['angle'] = ((brush.angle || 0) * Math.PI / 180);
    props['head-properties']['flow'] = clamp(brush.flowPct === undefined ? 1 : brush.flowPct, 0, 1);
    // The reader treats native amounts up to .001 as effectively off.
    // Preserve those on unrelated edits, while respecting an explicit disable.
    const nativeWet = src?.['stroke-properties']?.['wet-edges'];
    const keepWeakWet = nativeWet <= .001 && nativeWet === brush.wetEdgesAmount;
    props['stroke-properties']['wet-edges'] = brush.wetEdgesOn === false && !keepWeakWet ? 0 :
      clamp(brush.wetEdgesAmount === undefined ? (brush.wetEdgesOn ? 1 : 0) : brush.wetEdgesAmount, 0, 1);
    props['blend-properties']['smudge-amount'] = clamp(brush.smudgeOn === false ? 0 : (brush.smudgeAmount === undefined ? 0 : brush.smudgeAmount), 0, 1);
    props['jitter-properties']['size'] = clamp((brush.sizeJitterPct || 0) / 100, 0, 1);
    props['jitter-properties']['angle'] = clamp(
      brush.source === 'abr' ? (brush.angleJitterDeg || 0) * 3.6
      : brush.source === 'sai2' ? (brush.angleJitterDeg || 0) / 2
      : (brush.angleJitterDeg || 0), 0, 360);
    props['jitter-properties']['scatter'] = clamp(brush.scatterOn === false ? 0 : (brush.scatterPct || 0) / 100, 0, 1);
    // 非原生 .prbr 或显式改动时写入极性 100% 明确的原生扩展键；未改动的原生 .prbr 由 overlayUnknown 保持逐字节不变
    const srcHead = (src && src['head-properties']) || {};
    const srcStroke = (src && src['stroke-properties']) || {};
    const srcJitter = (src && src['jitter-properties']) || {};
    const srcDynObj = (src && src['dynamics-properties']) || {};
    const followsDir = !brush._bruModernRotationOff && (brush.bruRotationMode === 1 || brush.dynamicsControlAngle === 6 ||
      (brush.angleFollowStroke === true && brush.bruRotationMode !== 0 && brush.dynamicsControlAngle !== 0));
    const explicitDirOff = brush.angleFollowStroke === false || brush.bruRotationMode === 0 || brush.dynamicsControlAngle === 0;
    if (!src) {
      props['head-properties']['use-trajectory'] = !!followsDir;
    } else if (followsDir && !srcHead['use-trajectory']) {
      props['head-properties']['use-trajectory'] = true;
    } else if (explicitDirOff && srcHead['use-trajectory']) {
      props['head-properties']['use-trajectory'] = false;
    }
    if (Number.isFinite(brush.smoothingStrength)) {
      const nextLazy = clamp(brush.smoothingStrength, 0, 1);
      if (!src || Math.abs(nextLazy - num(srcStroke, ['lazy-stroke'], 0)) > 1e-6) {
        props['stroke-properties']['lazy-stroke'] = nextLazy;
      }
    }
    const flowJit = brush.flowJitterPct !== undefined
      ? clamp(Number(brush.flowJitterPct) / 100, 0, 1)
      : (!src && opts?.fidelity !== false && Number.isFinite(brush.opacityJitterPct) && brush.opacityJitterPct > 0
          ? clamp(brush.opacityJitterPct / 100, 0, 1) : undefined);
    if (flowJit !== undefined && (!src || Math.abs(flowJit - num(srcJitter, ['flow'], 0)) > 1e-6)) {
      props['jitter-properties']['flow'] = flowJit;
    }
    if (!src && brush.colorDynamicsOn) {
      const perTip = brush.colorPerTip !== false;
      const h = clamp(Number(brush.colorJitterHue) || 0, 0, 1);
      const s = clamp(Number(brush.colorJitterSat) || 0, 0, 1);
      const v = clamp(Number(brush.colorJitterVal) || 0, 0, 1);
      if (perTip) {
        props['jitter-properties']['color-hue'] = h;
        props['jitter-properties']['color-saturation'] = s;
        props['jitter-properties']['color-brightness'] = v;
      } else {
        props['jitter-properties']['color-start hue'] = h;
        props['jitter-properties']['color-start saturation'] = s;
        props['jitter-properties']['color-start brightness'] = v;
      }
    } else if (src && brush.colorDynamicsOn === false) {
      for (const k of ['color-hue', 'color-saturation', 'color-brightness', 'color-start hue', 'color-start saturation', 'color-start brightness']) {
        props['jitter-properties'][k] = 0;
      }
    }
    if (!src) {
      if (Number.isFinite(brush.bruTexRandOffsetPct) && brush.bruTexRandOffsetPct > 0) {
        props['jitter-properties']['texture-position'] = clamp(brush.bruTexRandOffsetPct / 100, 0, 1);
      } else if (brush.textureOffsetJitter === true) {
        props['jitter-properties']['texture-position'] = 1;
      }
      if (brush.hasTexture) {
        if (brush.textureInverted !== undefined) props['texture-properties']['invert'] = !!brush.textureInverted;
        if (Number.isFinite(brush.textureRotation) && !brush.grainRotationFollow) props['texture-properties']['angle'] = brush.textureRotation;
        if (Number.isFinite(brush.textureScale) && brush.textureScale > 0) props['texture-properties']['scale'] = brush.textureScale;
      }
    }
    if (Number.isFinite(brush.tiltGradationDyn) && brush.tiltGradationDyn > 0) {
      const nextGrad = clamp(brush.tiltGradationDyn, 0, 1);
      if (!src || Math.abs(nextGrad - num(srcDynObj, ['tilt - gradation'], 0)) > 1e-6) {
        props['dynamics-properties']['tilt - gradation'] = nextGrad;
      }
    } else if (src && brush.tiltGradationDyn === 0 && num(srcDynObj, ['tilt - gradation'], 0) > 0) {
      props['dynamics-properties']['tilt - gradation'] = 0;
    }
    /* 压力曲线：源的形状（中间控制点、点数）优先，只把端点缩放到新的下限；
       源没有曲线时才写过去的两点直线。开关关闭时曲线原样保留源值。 */
    const srcDyn = (src && src['dynamics-properties']) || {};
    function profileFor(key, on, min) {
      const source = srcDyn[key];
      if (!on) return Array.isArray(source) ? source.slice() : props['dynamics-properties'][key];
      return rescaleProfile(source, min) || [0, 1, 0.5, (1 + min) / 2, 1, min];
    }
    const pressureOff = !!(opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')));
    const pressureSize = pressureOff ? false : !!brush.pressureSize;
    props['dynamics-properties']['pressure - effects size'] = pressureSize;
    props['dynamics-properties']['pressure profile - size'] = profileFor('pressure profile - size',
      pressureSize, Math.max(0, Math.min(1, brush.minSizeRatio === undefined ? 0.3 : brush.minSizeRatio)));
    // The native flow channel is also used for an opacity approximation.
    // Prefer an actual flow response when converting a foreign brush.
    const response = !pressureOff && !src && (isNode ? require('./ir.js') : root.BC.ir)?.flowResponse(brush);
    const pressureFlow = !pressureOff && !!(response?.gain || brush.pressureOpacity);
    props['dynamics-properties']['pressure - effects flow'] = pressureFlow;
    props['dynamics-properties']['pressure profile - flow'] = profileFor('pressure profile - flow',
      pressureFlow, response?.gain ? 1 - response.gain : Math.max(0, Math.min(1, brush.minOpacityRatio === undefined ? 0.3 : brush.minOpacityRatio)));
    if (pressureOff) {
      for (const k of ['pressure - effects dilution', 'pressure - effects head depth',
          'pressure - effects scatter', 'pressure - effects texture']) {
        props['dynamics-properties'][k] = false;
      }
    }
    if (src) {
      for (const [key, profile] of Object.entries(brush.painterProfiles || {})) {
        const m = /^(tilt|velocity) profile - (size|flow|scatter|texture|head depth|dilution)$/.exec(key);
        if (!m || !Array.isArray(srcDyn[key])) continue;
        const axis = m[1] + ' - effects ' + m[2];
        if (typeof profile?.enabled === 'boolean' && profile.enabled !== (srcDyn[axis] === true))
          props['dynamics-properties'][axis] = profile.enabled;
        const points = profile?.points;
        if (!Array.isArray(points) || JSON.stringify(points) === JSON.stringify(srcDyn[key])) continue;
        if (points.length < 4 || points.length > 512 || points.length % 2 ||
            !points.every((v,i) => Number.isFinite(v) && v >= 0 && v <= 1 && (i % 2 || i < 2 || points[i-2] <= v)))
          throw new Error('Infinite Painter 曲线须由横坐标递增的 0 到 1 坐标对组成');
        props['dynamics-properties'][key] = points.slice();
      }
      const target = props['stroke-properties'];
      if (Number.isInteger(brush.painterBlendMode)) target.blendmode = brush.painterBlendMode;
      if (Number.isFinite(brush.painterGlazeStrokes)) target['glaze-strokes'] = brush.painterGlazeStrokes;
    }
    // preview: 源自带缩略图就原样带回去（Infinite Painter 列表直接显示它），
    // 只有跨格式转进来的笔刷（没有源预览）才用笔尖渲染一张。
    const tip = brush.tip;
    let previewPng = null;
    if (!headBytes && brush._rawPrbrPreview && brush._rawPrbrPreview.length) {
      previewPng = brush._rawPrbrPreview;
    } else if (tip && tip.rgba) {
      try { previewPng = renderPreview(tip); } catch (e) { previewPng = null; }
    }
    /* 语义没变就把源 properties.json 原文本带回去：重排一次 JSON（缩进 3 空格、
       键序变化）会让 4.8KB 的文档涨到 5.8KB，用户看到的「文件被改过」全是假象。 */
    let propsText = null;
    if (brush._rawPrbrPropsText && src && sortedJson(props) === sortedJson(src)) {
      propsText = brush._rawPrbrPropsText;
    }
    if (propsText === null) propsText = JSON.stringify(props, null, 3);
    const entries = [{ name: 'properties.json', data: util.utf8Encode(propsText) }];
    if (previewPng) entries.push({ name: 'preview', data: previewPng });
    if (headBytes) entries.push({name:HEAD_ENTRY, data:headBytes});
    if (src) for (const item of brush._rawPrbrResources || []) {
      if (headBytes && item.name === HEAD_ENTRY) continue;
      if (safeResource(item.name) && ArrayBuffer.isView(item.data)) entries.push(item);
    }
    return zip.write(entries);
  }

  function renderPreview(tip) {
    const W = 256, H = 128;
    const rgba = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) { rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = 255; }
    const maxSide = 56;
    const sc = Math.min(1, maxSide / Math.max(tip.w, tip.h));
    const sw = Math.max(1, Math.round(tip.w * sc)), sh = Math.max(1, Math.round(tip.h * sc));
    const stamp = png.resize(tip.rgba, tip.w, tip.h, sw, sh);
    const step = Math.max(2, sw * 0.25);
    for (let x = 10; x < W - 10; x += step) {
      const t = (x - 10) / Math.max(1, W - 20);
      const cy = H / 2 + Math.sin(t * Math.PI * 1.6) * 22;
      const s = 0.5 + 0.5 * Math.sin(t * Math.PI);
      const dw = Math.max(1, Math.round(sw * s)), dh = Math.max(1, Math.round(sh * s));
      for (let yy = 0; yy < dh; yy++) {
        const dy = Math.round(cy - dh / 2 + yy);
        if (dy < 0 || dy >= H) continue;
        for (let xx = 0; xx < dw; xx++) {
          const dx = Math.round(x - dw / 2 + xx);
          if (dx < 0 || dx >= W) continue;
          const sx = Math.min(sw - 1, Math.floor(xx * sw / dw));
          const sy = Math.min(sh - 1, Math.floor(yy * sh / dh));
          const a = stamp[(sy * sw + sx) * 4 + 3] / 255;
          if (a <= 0) continue;
          const o = (dy * W + dx) * 4;
          rgba[o] = Math.round(rgba[o] * (1 - a) + 30 * a);
          rgba[o + 1] = Math.round(rgba[o + 1] * (1 - a) + 30 * a);
          rgba[o + 2] = Math.round(rgba[o + 2] * (1 - a) + 30 * a);
        }
      }
    }
    return png.encode(W, H, rgba);
  }

  // Native .przp packs use the index names as paths relative to Brushes/.
  // Keep a complete standalone PRBR (including its head and texture) per entry.
  function writePack(name, files) {
    if (!files.length) throw new Error('Infinite Painter 笔刷组为空');
    const used = new Set();
    const brushes = files.map(function (file) {
      const key = file.name.normalize('NFC').toLowerCase();
      if (!key || /[\\/\x00-\x1f]/.test(key) || /^\.+$/.test(key) || used.has(key))
        throw new Error('Infinite Painter 笔刷名称无效或重复');
      used.add(key);
      return { hidden:false, id:0, name:file.name };
    });
    const index = { 'brush-folders':[{brushes, name, selected:0, version:3}], version:1 };
    return zip.write([{name:'index.json', data:util.utf8Encode(JSON.stringify(index))},
      ...files.map(f => ({name:'Brushes/' + f.name + '.prbr', data:f.data}))]);
  }

  const api = { writePack, isPrbr, parsePrbr, writePrbr, spacingForExport, headMask };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { infpainter: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
