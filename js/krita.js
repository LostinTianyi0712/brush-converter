/* Krita paint-op preset (.kpp): PNG container carrying the preset XML in a
   text chunk (key "preset") plus a 200x200 preview image.

   Krita 5 expects the modern preset schema:
     <Preset name="..." paintopid="paintbrush">
       <param name="paintop" type="string"><![CDATA[paintbrush]]></param>
       <param name="brush_definition" type="string"><![CDATA[<Brush ...>
            <MaskGenerator type="circle" diameter=".." ratio=".." hfade=".." vfade=".."/></Brush>]]></param>
       ... more params ...
     </Preset>
   The old (v2.3) writer emitted Krita-2 style params ("Brush/radius" ...) plus a
   non-standard embedded GBR resource, which Krita imports but cannot paint with. */
(function (root) {
  'use strict';

  /* 【第257轮】Krita 的 paint-op 引擎名白名单。读侧 parseKpp 已经把它存进 brush.paintop，
     写侧以前恒写 paintbrush（喷枪/调色刀/涂抹转回来全变普通画笔）。不认识的引擎名回落，
     避免把 Krita 不认识的值写进 Preset 导致整个预设打不开。 */
  const PAINTOPS = ['paintbrush', 'airbrush', 'smudge', 'colorsmudge', 'filter', 'grid',
    'hairy', 'deform', 'experiment', 'curve', 'tangentnormal', 'spray', 'particle',
    'clone', 'hatching', 'roundmarker', 'bristle',
    // Real paintopid values written by Krita (Krita 3/4 default resources, Moo and
    // other third-party bundles). Without these, forced rebuilds silently turned
    // them into the pixel brush.
    'hairybrush', 'gridbrush', 'experimentbrush', 'duplicate', 'deformbrush', 'particlebrush',
    'sketchbrush', 'curvebrush', 'spraybrush', 'hatchingbrush', 'dynabrush'];
  function safePaintop(v) {
    const t = String(v === undefined || v === null ? '' : v).trim();
    return PAINTOPS.indexOf(t) >= 0 ? t : 'paintbrush';
  }
  // Krita may keep ColorRate while the user has switched engines. Pixel
  // and Spray do not consume the Color Smudge engine's Color Rate option.
  function dormantSmudgeEngine(id) { return id === 'paintbrush' || id === 'spraybrush'; }
  // Pixel Build-up paints at full flow. A stored Wash level of zero
  // must not turn a visible preset into a blank brush in another engine.
  function dormantPixelFlow(brush, opts) {
    const saved = brush?._rawParsedFlags?.dormantFlow;
    return brush?.source === 'krita' && brush.paintop === 'paintbrush' &&
      Number.isFinite(saved) && brush.flowPct === saved && opts?.flowPct === undefined;
  }
  function colorRateForKritaWrite(brush) {
    const stored = brush._rawParsedFlags?.dormantColorRate;
    if (brush.source === 'krita' && !brush.smudgeOn && dormantSmudgeEngine(brush.paintop) && Number.isFinite(stored)) return stored;
    return Math.max(0, Math.min(1, brush.smudgeOn ? (brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount) : 0));
  }
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const ir = isNode ? require('./ir.js') : (root.BC && root.BC.ir);
  const png = isNode ? require('./png.js') : root.BC.png;
  const gimp = isNode ? require('./gimp.js') : root.BC.gimp;

  const PREVIEW = 200;
  function asciiEntities(str) {
    // Iterate whole code points: a UTF-16 code-unit regex splits astral characters
    // (emoji, CJK Ext-B) into lone surrogates and emits invalid XML character refs.
    let out = '';
    for (const ch of String(str)) {
      const cp = ch.codePointAt(0);
      out += cp < 0x80 ? ch : '&#x' + cp.toString(16).toUpperCase() + ';';
    }
    return out;
  }

  /* 写出端把整个 XML 压成 ASCII（PNG tEXt 是 Latin-1 口径），非 ASCII 全是数字实体。
     读取端必须解码回来，否则中文名经过「导出→导入」会变成 &#x4E07;... 垃圾（#280）。 */
  function decodeXmlEntities(str) {
    return String(str)
      .replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { try { return String.fromCodePoint(parseInt(h, 16)); } catch (e) { return _; } })
      .replace(/&#([0-9]+);/g, function (_, d) { try { return String.fromCodePoint(parseInt(d, 10)); } catch (e) { return _; } })
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }


  function isKpp(bytes) {
    if (!png.isPng(bytes)) return false;
    try {
      const t = png.readTextChunks(bytes);
      return !!(t && t.preset && /<Preset\b/.test(t.preset));
    } catch (e) {
      return false;
    }
  }

  function b64ToBytes(s) {
    s = String(s || '').replace(/\s+/g, '');
    if (!s) return null;
    try {
      if (isNode) return new Uint8Array(Buffer.from(s, 'base64'));
      const bin = atob(s);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    } catch (e) {
      return null;
    }
  }

  function bytesToB64(bytes) {
    if (isNode) return Buffer.from(bytes).toString('base64');
    const parts = [];
    for (let i = 0; i < bytes.length; i += 8192) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
    return btoa(parts.join(''));
  }

  /* Collect <param name="..." type="...">value</param> entries (flat text scan). */
  function collectParams(xml) {
    const params = {};
    const re = /<param\s+([^>]*?)\/?>([\s\S]*?)<\/param>/g;
    let m;
    while ((m = re.exec(xml))) {
      const attrs = m[1];
      const body = m[2];
      const nameM = /name="([^"]+)"/.exec(attrs);
      if (!nameM) continue;
      const name = nameM[1];
      const typeM = /type="([^"]+)"/.exec(attrs);
      const type = typeM ? typeM[1] : '';
      const raw = body.replace(/^\s*<!\[CDATA\[/, '').replace(/\]\]>\s*$/, '');
      const text = body.replace(/<!\[CDATA\[|\]\]>/g, ' ').replace(/<[^>]+>/g, ' ').trim();
      const nums = [];
      const numRe = /-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?/g;
      let nm;
      while ((nm = numRe.exec(text))) nums.push(parseFloat(nm[0]));
      params[name] = { type: type, text: text, raw: raw, nums: nums, value: nums.length ? nums[0] : NaN };
    }
    return params;
  }

  function pick(params, patterns) {
    for (const key of Object.keys(params)) {
      for (const pat of patterns) {
        if (pat.test(key)) return { key: key, value: params[key].value, item: params[key] };
      }
    }
    return null;
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  // Krita's neutral Subtract mask (bd6e8d0): 11/16/5 luma over
  // white, then cutoff=2 at [0,254]. Model full ink only; never
  // use this for the opacity at partial brush strength.
  function fullSubtractLevel(rgba, i) {
    const alpha = Math.fround(rgba[i+3] / 255);
    const gray = (11 * rgba[i] + 16 * rgba[i+1] + 5 * rgba[i+2]) >> 5;
    const mask = Math.fround(gray / 255 * alpha + Math.fround(1 - alpha));
    return mask > (254 / 255) ? 0 : 255 - Math.round(255 * mask);
  }

  // Only verified unit-scale, neutral Krita subtract controls. The BRU
  // fallback uses a single static mask, so do not take over other textures.
  function staticBruSubtractEligible(b, opts) {
    const g = b._grainRgba, flags = b._rawParsedFlags;
    return b.source === 'krita' && b.hasTexture && b.textureScale === 1 && b.textureDepth === 1 &&
      !b.textureInverted && (b.textureRotation === undefined || b.textureRotation === 0) &&
      !b.dualOn && !b.dualTip && !opts?.noTextureBake && opts?.grainBake !== false &&
      (!opts?.bruTexAsset || opts.bruTexAsset === 'off') &&
      !!(flags?.neutralSubtractTexture || flags?.gradedSubtractAlpha) &&
      g?.w > 0 && g.h > 0 && g.rgba?.length === g.w * g.h * 4;
  }

  function staticBruSubtractMask(b, opts) {
    if (!staticBruSubtractEligible(b, opts)) return null;
    const g = b._grainRgba, graded = b._rawParsedFlags.gradedSubtractAlpha === true;
    const mask = new Uint8Array(g.w * g.h);
    for (let i = 0; i < mask.length; i++) {
      const at = i * 4, a = g.rgba[at+3];
      if (a && ((!graded && a !== 255) || g.rgba[at] || g.rgba[at+1] || g.rgba[at+2])) return null;
      mask[i] = 255 - (graded ? fullSubtractLevel(g.rgba, at) : a);
    }
    return {w:g.w, h:g.h, mask};
  }

  // A full dab minus a white-backed black pattern retains the pattern's
  // alpha. Keep the source RGBA for native export and apply Invert later.
  function subtractCoverage(brush) {
    const flags = brush._rawParsedFlags, g = brush._grainRgba;
    const cutoff = flags?.gradedSubtractAlpha || flags?.tiledSubtractAlpha;
    if (!brush.hasTexture || (!flags?.neutralSubtractTexture && !cutoff) ||
        !g || g.rgba?.length !== g.w * g.h * 4) return null;
    const gray = new Uint8Array(g.w * g.h);
    let varies = false;
    for (let i = 0; i < gray.length; i++) {
      const p = i * 4, a = g.rgba[p+3];
      // Do not reinterpret an opaque or replacement colour image as an
      // alpha mask. The verified rectangular cutoff case includes luma.
      if (!flags.tiledSubtractAlpha && a && (g.rgba[p] || g.rgba[p+1] || g.rgba[p+2])) return null;
      gray[i] = cutoff ? fullSubtractLevel(g.rgba, p) : a;
      if (gray[i] !== gray[0]) varies = true;
    }
    return varies ? gray : null;
  }

  function tiledSubtractSide(g) {
    if (!g || !(g.w > 0) || !(g.h > 0) || g.w === g.h || g.rgba?.length !== g.w * g.h * 4) return 0;
    const side = Math.max(g.w, g.h);
    if (side > 2048 || side % Math.min(g.w, g.h) !== 0) return 0;
    let hasAlpha = false, varies = false;
    const first = fullSubtractLevel(g.rgba, 0);
    for (let i = 0; i < g.rgba.length; i += 4) {
      hasAlpha = hasAlpha || g.rgba[i+3] !== 255;
      varies = varies || fullSubtractLevel(g.rgba, i) !== first;
      if (hasAlpha && varies) return side;
    }
    return 0;
  }

  // A whole number of repeated source tiles fits the square asset. Padding
  // or interpolation would create a different pattern and visible seams.
  function tiledSubtractGrain(g) {
    const side = tiledSubtractSide(g);
    if (!side) return null;
    const levels = new Uint8Array(g.w * g.h);
    for (let i = 0; i < levels.length; i++) levels[i] = fullSubtractLevel(g.rgba, i * 4);
    const rgba = new Uint8Array(side * side * 4);
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const o = 4 * (y * side + x);
        rgba[o] = rgba[o+1] = rgba[o+2] = levels[(y % g.h) * g.w + (x % g.w)];
        rgba[o+3] = 255;
      }
    }
    return {w:side, h:side, rgba};
  }

  // Read or replace an existing spacing attribute, keeping its quotes and whitespace.
  // Consume complete quoted values so lookalike text in filenames is never edited.
  function spacingAttr(tag, key, replacement) {
    const attr = /\s([^\s=/>]+)\s*=\s*("[^"]*"|'[^']*')/g;
    let match;
    while ((match = attr.exec(tag))) {
      if (match[1] !== key) continue;
      const old = match[2].slice(1, -1);
      if (replacement === undefined) return old;
      const end = attr.lastIndex - 1;
      return tag.slice(0, end - old.length) + replacement + tag.slice(end);
    }
    return replacement === undefined ? null : tag;
  }

  // Krita cubic curves may mark an individual point as a sharp corner.
  function validMaskSoftnessCurve(curve) {
    const points = curve.trim().replace(/;$/, '').split(';');
    const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
    let lastX = -1;
    return points.length >= 2 && points.every(point => {
      const coords = point.split(',');
      if (coords.length !== 2 && !(coords.length === 3 && coords[2] === 'is_corner')) return false;
      if (!decimal.test(coords[0].trim()) || !decimal.test(coords[1].trim())) return false;
      const x = Number(coords[0]);
      const y = Number(coords[1]);
      if (!(x > lastX && x >= 0 && x <= 1 && y >= 0 && y <= 1)) return false;
      lastX = x;
      return true;
    });
  }

  function validMaskSpikes(spikes) {
    // The native Auto Brush editor supports whole spike counts from 2 to 20.
    return Number.isInteger(spikes) && spikes >= 2 && spikes <= 20;
  }

  function parseBrushDefinition(raw) {
    if (!raw) return null;
    const brushM = /<Brush\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/Brush>)/.exec(raw);
    if (!brushM) return null;
    const attrs = brushM[1];
    const inner = brushM[2] || '';
    const maskM = /<MaskGenerator\b([^>]*)\/?>/.exec(inner);
    const maskAttrs = maskM ? maskM[1] : '';
    const generator = spacingAttr(maskAttrs, 'id');
    const maskType = spacingAttr(maskAttrs, 'type');
    const softnessCurve = generator === 'soft' ? spacingAttr(maskAttrs, 'softness_curve') : null;
    const knownMaskShape = maskType === null || maskType === 'circle' || maskType === 'rect';
    const knownMaskGenerator = knownMaskShape && (generator === 'gauss' || (generator === 'soft' &&
      (softnessCurve === null || validMaskSoftnessCurve(softnessCurve))));
    const spikesAttr = spacingAttr(maskAttrs, 'spikes');
    const spikes = spikesAttr !== null && /^\+?\d+$/.test(spikesAttr.trim()) ? Number(spikesAttr) : NaN;
    const maskSpikes = knownMaskShape && (knownMaskGenerator || generator === null || generator === 'default') &&
      validMaskSpikes(spikes) && spikes !== 2 ? spikes : undefined;
    const hfade = spacingAttr(maskAttrs, 'hfade'), vfade = spacingAttr(maskAttrs, 'vfade');
    const radialFade = generator === 'gauss' && maskType === 'circle' && spikes === 2 &&
      hfade?.trim() && vfade?.trim() && Number(hfade) === Number(vfade) ? Number(hfade) : undefined;
    const edgeFlag = spacingAttr(maskAttrs, 'antialiasEdges');
    // KisMaskGenerator::fromXML defaults to off for an omitted edge flag
    // on its known generators; unknown generators take a different fallback.
    const knownEdgeFlag = !!maskM && (generator === null || /^(?:default|soft|gauss)$/.test(generator)) &&
      (edgeFlag === null || /^(?:0|1)$/.test(edgeFlag.trim()));
    function attr(s, name) {
      const m = new RegExp(name + '="([^"]*)"').exec(s || '');
      return m ? m[1] : null;
    }
    return {
      spacing: spacingAttr(attrs, 'spacing'),
      angle: attr(attrs, 'angle'),
      density: attr(attrs, 'density'),
      randomness: attr(attrs, 'randomness'),
      type: attr(maskAttrs, 'type') || attr(attrs, 'type'),
      maskType: knownMaskGenerator || maskSpikes !== undefined ? maskType : attr(maskAttrs, 'type'),
      maskGenerator: knownMaskGenerator ? {id:generator, softnessCurve, radialFade} : undefined,
      maskSpikes,
      brushType: spacingAttr(attrs, 'type'),
      diameter: spacingAttr(maskAttrs, 'diameter'),
      ratio: spacingAttr(maskAttrs, 'ratio'),
      hfade, vfade,
      maskAntialiasEdges: knownEdgeFlag ? edgeFlag?.trim() === '1' : undefined,
      filename: attr(attrs, 'filename') || attr(maskAttrs, 'filename'),
      scale: spacingAttr(attrs, 'scale'),
      version: attr(attrs, 'BrushVersion')
    };
  }

  // Krita 的采样笔尖用图像本身做蒙版。KDE/krita libs/brush/kis_brush.cpp
  // 的图像分支忽略 softnessFactor；Sharpness 是另一道阈值，不是边缘硬度。
  // 只有主笔的过程蒙版才用 hfade；不能拿传感器或副蒙版的值补它。
  function definitionHardnessMode(bd) {
    if (!bd) return 'unmapped';
    if (bd.brushType && bd.brushType !== 'auto_brush') {
      return bd.filename || /^(?:png|gbr|gih|svg|abr)_brush$/.test(bd.brushType) ? 'image' : 'unmapped';
    }
    return bd.hfade && bd.hfade.trim() && Number.isFinite(Number(bd.hfade)) ? 'mask' : 'unmapped';
  }

  function bundleHardnessMode(brush, opts, source = brush) {
    if (brush._rawXml && (!opts || (opts.fidelity !== false && !opts.forceRebuild))) {
      return definitionHardnessMode(parseBrushDefinition(paramOf(brush._rawXml, 'brush_definition')));
    }
    // Independent masking retains the procedural main brush; static baking replaces it with a PNG.
    return brush.tip || (brush.dualOn && brush.dualTip && !abrMask(brush, opts, source)) ? 'image' : 'mask';
  }

  // 只把可逆的单传感器、两个端点还原成标量。复合/非线性曲线留给原始 XML，
  // 不把第一个子传感器当作整条曲线。KisKritaSensorPack::read 先读 Sensor，
  // 再按 UseSameCurve（默认 true）决定是否以 commonCurve 覆盖。
  function linearSensor(params, key) {
    const sensor = params[key + 'Sensor'];
    const enabled = params[key + 'UseCurve'];
    if (!sensor || (enabled && !/^(true|1)$/i.test(enabled.text))) return null;
    const id = /<params\b[^>]*\bid="(pressure|fuzzy|fuzzystroke|drawingangle|ascension|declination)"/.exec(sensor.raw);
    const data = /<curve>([^<]*)<\/curve>/.exec(sensor.raw);
    if (!id || !data || /<ChildSensor\b/.test(sensor.raw)) return null;
    if ((id[1] === 'drawingangle' || id[1] === 'ascension') && key !== 'Rotation') return null;
    if (id[1] === 'declination' && key !== 'Size' && key !== 'Opacity') return null;
    const common = params[key + 'commonCurve'], same = params[key + 'UseSameCurve'];
    const text = common && (!same || /^(true|1)$/i.test(same.text)) ? common.text : data[1];
    const pts = text.trim().replace(/;$/, '').split(';').map(s => s.split(','));
    if (pts.length !== 2 || pts.some((p, i) => p.length !== 2 || !p[0].trim() || Number(p[0]) !== i ||
        !p[1].trim() || !(Number(p[1]) >= 0 && Number(p[1]) <= 1))) return null;
    return { id: id[1], start: Number(pts[0][1]), end: Number(pts[1][1]) };
  }

  // KDE KisKritaSensorPack::read / KisCurveOption::sizeLikeValue:
  // PressureSize enables the whole option (not necessarily a pressure sensor).
  // SizeValue is its multiplier, not a minimum. A shared curve defaults to
  // the last listed sensor's curve; a saved commonCurve takes precedence.
  // Pixel Opacity/Flow are NotCheckable (KisStandardOptionData.h): use
  // their own UseCurve and active sensors, not a saved Pressure* bit.
  function pixelSensorInfo(params, key, checked) {
    const value = key => params[key] && params[key].text;
    const enabled = key => !params[key] || /^(true|1)$/i.test(value(key));
    const raw = params[key + 'Sensor'] ? params[key + 'Sensor'].raw : '';
    const idOf = tag => (/\bid\s*=\s*["']([^"']+)["']/.exec(tag) || [])[1];
    const id = idOf((/<params\b[^>]*>/.exec(raw) || [''])[0]);
    const list = id === 'sensorslist';
    const nodes = list ? raw.match(/<ChildSensor\b[^>]*?(?:\/>|>[\s\S]*?<\/ChildSensor>)/g) || [] : [raw];
    const pressure = nodes.find(n => idOf(n) === 'pressure');
    const dynamic = checked && enabled(key + 'UseCurve');
    const defaultPressure = !raw.trim() || (key !== 'Size' && list && !nodes.length);
    const active = dynamic && (!!pressure || defaultPressure);
    const same = enabled(key + 'UseSameCurve');
    let pts = null, shared = '0,0;1,1;';
    if (active || same) {
      const node = same ? nodes[nodes.length - 1] : pressure;
      const match = /<curve>([^<]*)<\/curve>/.exec(node || '');
      let text = match ? match[1] : '';
      if (!raw.includes('<curve>') && params['Custom' + key] && enabled('Custom' + key)) text = value('Curve' + key);
      if (same && params[key + 'commonCurve']) text = value(key + 'commonCurve');
      const pairs = String(text || '0,0;1,1;').trim().replace(/;$/, '').split(';').map(row => row.split(','));
      if (pairs.every(p => (p.length === 2 || (p.length === 3 && p[2] === 'is_corner')) &&
          p[0].trim() && p[1].trim())) {
        const curve = sanitizeCurvePoints(pairs);
        if (active) pts = curve;
        if (same && curve) shared = curvePointsText(curve);
      }
    }
    const strength = Number(value(key + 'Value') || 1);
    return {
      active, pts, list, same, pressure, nodes, shared,
      other: dynamic && nodes.some(n => n && idOf(n) !== 'pressure'),
      strength: checked && Number.isFinite(strength) && strength >= 0 && strength <= 1 ? strength : 1,
      floor: !active ? 1 : pts && pts[0].x === 0 && pts[pts.length - 1].y === 1 ? pts[0].y : 0
    };
  }

  // Pixel Fuzzy (Dab) and Fuzzy Stroke use different clocks. Only a linear
  // per-dab curve has a scalar equivalent in the shared brush model.
  function readTipJitter(params, size, opacityInfo) {
    const out = {};
    // Pixel Mirror is one option with two axis switches. Accept the explicit
    // identity curve in Block_textured_1 and the shared curve with an empty
    // Fuzzy sensor in j)_WaterC_Flat_Decay_Tilt. A pressure mix, custom
    // response or per-stroke sensor is not a random mirror on every dab.
    const enabled = key => /^(true|1)$/i.test(params[key]?.text || '');
    if (enabled('PressureMirror') && enabled('MirrorUseCurve') &&
        Number(params.MirrorValue?.text) === 1) {
      const sensor = linearSensor(params, 'Mirror');
      const shared = enabled('MirrorUseSameCurve') && params.MirrorcommonCurve?.text === '0,0;1,1;' &&
        /<params\s+id="fuzzy"\s*\/>/.test(params.MirrorSensor?.raw || '');
      if (shared || (sensor?.id === 'fuzzy' && sensor.start === 0 && sensor.end === 1)) {
        if (enabled('HorizontalMirrorEnabled')) out.flipXJitter = true;
        if (enabled('VerticalMirrorEnabled')) out.flipYJitter = true;
      }
    }
    const rotation = linearSensor(params, 'Rotation');
    const strength = Number(params.RotationValue?.text ?? 1);
    if (/^(true|1)$/i.test(params.PressureRotation?.text || '') && strength > 0 && strength <= 1) {
      const identity = s => s?.start === 0 && s.end === 1;
      const line = s => identity(s) && s.id === 'drawingangle' &&
        !/\b(?:lockedAngleMode|angleOffset)\s*=\s*["'](?!0["'])/.test(params.RotationSensor.raw);
      if (identity(rotation) && rotation.id === 'fuzzy') out.angleJitterDeg = strength * 180;
      if (line(rotation) && strength === 1) out.dynamicsControlAngle = 6;
      if (identity(rotation) && rotation.id === 'ascension' && strength === 1) {
        out.shapeAzimuth = true;
        out.bruRotationMode = 5;
      }
      // Recognize only a pair of independent, linear per-dab sensors. A
      // locked heading, a pressure child or a shared custom curve is distinct.
      if (!rotation && params.RotationSensor) {
        const group = pixelSensorInfo(params, 'Rotation', true);
        if (group.list && !group.same && group.nodes.length === 2) {
          const sensors = group.nodes.map(child => linearSensor({
            RotationSensor:{raw:child.replace(/ChildSensor/g, 'params')},
            RotationUseCurve:params.RotationUseCurve
          }, 'Rotation'));
          if (sensors.some(line) && sensors.some(s => identity(s) && s.id === 'fuzzy')) {
            out.angleJitterDeg = strength * 180;
            out.dynamicsControlAngle = 6;
          } else if (sensors.some(s => identity(s) && s.id === 'ascension')) {
            out.shapeAzimuth = true;
            out.bruRotationMode = 5;
            const fz = sensors.find(s => s && s.id === 'fuzzy');
            if (fz && fz.end > fz.start) out.angleJitterDeg = clamp((fz.end - fz.start) * 180, 0, 180);
          }
        }
      }
    }
    const readAxisSensor = (info, key, targetId) => {
      if (!info?.other || info.strength !== 1) return null;
      const single = linearSensor(params, key);
      if (single?.id === targetId) return single;
      if (info.list && !info.same && Number(params[key + 'curveMode']?.text ?? 0) === 0) {
        for (const node of info.nodes) {
          const s = linearSensor({ [key + 'Sensor']: { raw: node.replace(/ChildSensor/g, 'params') } }, key);
          if (s?.id === targetId) return s;
        }
      }
      return null;
    };
    if (size?.other && size.strength === 1) {
      let range = linearSensor(params, 'Size');
      // With separate pressure and random curves Krita multiplies their
      // responses. Do not read a shared curve, stroke random or speed as size jitter.
      if (size.list && !size.same && size.pressure && size.nodes.length === 2 &&
          Number(params.SizecurveMode?.text ?? 0) === 0) {
        const other = size.nodes.find(node => node !== size.pressure);
        if (other) range = linearSensor({SizeSensor:{raw:other.replace(/ChildSensor/g, 'params')}}, 'Size');
      }
      if (range?.id === 'fuzzy' && range.start < 1 && range.end === 1)
        out.sizeJitterPct = (1 - range.start) * 100;
      const declSz = readAxisSensor(size, 'Size', 'declination');
      if (declSz && declSz.start < 1 && declSz.end === 1) out.tiltSizeDyn = clamp(1 - declSz.start, 0, 1);
    }
    const fuzzyOp = readAxisSensor(opacityInfo, 'Opacity', 'fuzzy');
    if (fuzzyOp && fuzzyOp.start < 1 && fuzzyOp.end === 1)
      out.opacityJitterPct = clamp((1 - fuzzyOp.start) * 100, 0, 100);
    const declOp = readAxisSensor(opacityInfo, 'Opacity', 'declination');
    if (declOp && declOp.start < 1 && declOp.end === 1) out.tiltOpacityDyn = clamp(1 - declOp.start, 0, 1);
    return out;
  }

  function readColorJitter(params) {
    const out = {};
    const clocks = {}, scopes = new Set();
    let strongest = 0;
    const PRESSURE_FIELDS = { h: 'colorPressureHue', s: 'colorPressureSaturation', v: 'colorPressureBrightness', Mix: 'colorPressureSecondary' };
    for (const [key, field] of COLOR_AXES) {
      const flag = params['Pressure' + key], strength = params[key + 'Value'];
      if (!flag || !/^(true|1)$/i.test(flag.text)) continue;
      if (strength && Number(strength.text) !== 1) continue;
      const single = linearSensor(params, key);
      const list = [];
      if (single) list.push(single);
      else if (params[key + 'Sensor']) {
        const group = pixelSensorInfo(params, key, true);
        if (group.list && !group.same) {
          for (const node of group.nodes) {
            const sub = linearSensor({ [key + 'Sensor']: { raw: node.replace(/ChildSensor/g, 'params') }, [key + 'UseCurve']: params[key + 'UseCurve'] }, key);
            if (sub) list.push(sub);
          }
        }
      }
      // Recover the effective amounts of a centered multiplicative pair.
      // An unrelated native curve must not be recentered or counted twice.
      if ((key === 's' || key === 'v') && list.length === 2 &&
          Number(params[key + 'curveMode']?.text ?? 0) === 0) {
        const fuzzy = list.find(s => s.id === 'fuzzy' || s.id === 'fuzzystroke');
        const pressure = list.find(s => s.id === 'pressure');
        if (pressure && fuzzy?.end === 1 && fuzzy.start < 1) {
          const center = (1 + fuzzy.start) / 2;
          if (Math.abs(pressure.start * center - 0.5) < 0.000002) {
            pressure.start = 0.5;
            pressure.end *= center;
            const span = 1 - fuzzy.start;
            fuzzy.start = (1 - span) / 2;
            fuzzy.end = (1 + span) / 2;
          }
        }
      }
      for (const s of list) {
        if (s.id === 'pressure') {
          if (key === 'Mix') {
            const type = params['ColorSource/Type'];
            if (!type || type.text === 'plain') {
              // Mix 为前景权重。旧预设的上升曲线在高压时回到前景色。
              const reversed = s.end === 1 && s.start < 1 - 0.001;
              if (reversed || (s.start === 1 && s.end < 1 - 0.001)) {
                out.colorPressureOn = true;
                out[PRESSURE_FIELDS[key]] = Math.abs(s.end - s.start);
                if (reversed) out.colorPressureSecondaryReversed = true;
              }
            }
          } else if (Math.abs(s.start - 0.5) < 0.02 && s.end > s.start + 0.001) {
            out.colorPressureOn = true;
            out[PRESSURE_FIELDS[key]] = clamp((s.end - 0.5) * 2, 0, 1);
          }
          continue;
        }
        if (s.id !== 'fuzzy' && s.id !== 'fuzzystroke') continue;
        const perTip = s.id === 'fuzzy';
        if (key === 'Mix') {
          const type = params['ColorSource/Type'];
          if ((type && type.text !== 'plain') || s.end !== 1) continue;
        } else if (Math.abs(s.start + s.end - 1) > 0.000002) continue;
        if (s.start >= s.end) continue;
        const amount = s.end - s.start;
        clocks[field] = perTip;
        scopes.add(perTip);
        out.colorDynamicsOn = true;
        out[field] = amount;
        // Single-clock destinations retain the amplitude of every readable axis,
        // while choosing the scope of the strongest axis (tie: per dab).
        if (amount > strongest + 0.000001 || (Math.abs(amount - strongest) <= 0.000001 && (perTip || !strongest))) {
          strongest = amount;
          out.colorPerTip = perTip;
        }
      }
    }
    if (scopes.size > 1) out._kritaColorClocks = { perTip: out.colorPerTip, fields: clocks };
    return out;
  }

  // In a KPP the top-level requiredBrushFilesList can name BOTH shapes.
  // Only the definition and that role's own requiredBrushFile identify it.
  const MASK_PREFIX = 'MaskingBrush/Preset/';
  const MAX_SAVED_TIP = 16 * 1024 * 1024, MAX_SAVED_TIPS = 64 * 1024 * 1024;
  function abrTexture(brush, opts) {
    if (brush.source !== 'abr' || !brush._rawPreset || !brush.hasTexture || !brush._patternPixels?.data?.length ||
        opts?.fidelity === false || opts?.noTextureBake === true) return undefined;
    return ir?.abrTextureToKrita(brush.textureBlendMode);
  }
  function readTextureMode(params) {
    const mode = params['Texture/Pattern/TexturingMode']?.text;
    const soft = params['Texture/Pattern/UseSoftTexturing']?.text;
    if ((soft !== 'true' && !(soft === 'false' && (mode === '14' || mode === '15'))) ||
        params['Texture/Strength/UseCurve']?.text !== 'false') return undefined;
    return ir?.kritaTextureToAbr(mode);
  }
  function abrMask(brush, opts, source = brush) {
    const d = brush.dualBrush, tip = brush.dualTip;
    if (brush.source !== 'abr' || !brush._rawPreset || !brush.dualOn ||
        !d?._abrNativeSampledDiameter || !d.enabled || !tip || brush.dualSubBrush ||
        opts?.fidelity === false || opts?.dualBake === false || opts?.noDualBake ||
        opts?.bakeDualBlendLegacy || opts?.dualBakeGuard === false) return null;
    const scatter = d.useScatter ? d.scatterPct : 0;
    const ratio = d.diameter / brush.sizePx;
    const op = ir?.DUAL_BLEND?.toKritaMask(brush.dualBlendMode);
    // With an oversized Overlay mask a static centre crop can nearly erase
    // a flat bristle. Keep the geometric approximation, paper and mask separate.
    const bristle = !brush.tip && brush.className === 'dBrush' && brush.bristle?.shape === 5 &&
      brush.bristle.physics && brush.hardness === brush.bristle.stiffness &&
      brush.hasTexture && brush.textureBlendMode === 'Hght' && !!brush._patternPixels?.data?.length &&
      op === 'overlay' && ratio >= 1 && !scatter && d.count === 1 && d.spacing >= 2;
    // Masking forces Wash. A Photoshop Rpt flag has no transferable timing
    // data. Never reinterpret a user change to the accumulation setting.
    if (!op || d.blend !== brush.dualBlendMode || (brush.buildUp && !brush._rawNormalized?.buildUp) ||
        (!brush.tip && !bristle && (!brush._abrComputedMain || brush.hasTexture || brush.sizePx > 4000)) ||
        (d.useScatter && (!Number.isInteger(d.count) || d.count < 1 || d.count > 16 || d.countJitterPct || d._abrScatterControl)) ||
        brush._abrSampledDualInterpolate === false ||
        d.flipX || d.flipY || !(d.roundness >= 5 && d.roundness <= 100) || !Number.isFinite(d.angle ?? 0) ||
        !(d.spacing >= 1 && d.spacing <= 1000 && scatter >= 0 && scatter <= 1000) ||
        !(ratio > 0 && ratio <= 10 && d.diameter <= 5000) ||
        ![1, 2].includes(tip.bpp) || !(tip.w > 0 && tip.h > 0 && tip.w * tip.h <= 16777216) ||
        tip.data?.length !== tip.w * tip.h * tip.bpp) return null;
    const count = d.useScatter ? d.count : 1;
    if ((bristle || d.flip || count > 1 || d.roundness !== 100 || (d.angle || 0) !== 0 || d.spacing < 2) &&
        source._rawDualState !== util.brushFingerprint({
      dualBrush:source.dualBrush, dualOn:source.dualOn, dualBlendMode:source.dualBlendMode
    })) return null;
    // Masking has no Count control. With a two-dab Multiply scatter, clipping
    // a 1.5% average step to 2% retains more ink than a static overlap.
    // Do not apply this to denser burn masks: they can go blank at low pressure.
    const step = d.spacing / count;
    const clipped = count === 2 && step >= 1.5 && step < 2 && op === 'multiply' && !!brush.tip;
    if (count > 1 && (!scatter || (step < 2 && !clipped) || opts?.spacingOverride > 0)) return null;
    if ((bristle || clipped) &&
        source._rawDualTipState !== util.brushFingerprint({ tip:source.dualTip })) return null;
    // KisBrush::setSpacing enforces 0.02. Round only an original, continuous
    // single-dab mask up to that value; never change an explicit override.
    if (d.spacing < 2 && (scatter || opts?.spacingOverride > 0)) return null;
    const range = ir.directionalMaskScatter(source, opts);
    const calibrated = range !== undefined && source.scatterPct === brush.scatterPct &&
      source._rawNormalized && source._rawBrushState === util.brushFingerprint(
        {...source, name:source._rawNormalized.name}, new WeakMap());
    return { op, ratio, scatter, count, spacing:Math.max(2, step),
      ...(calibrated ? {primaryScatter:range} : {}),
      ...(bristle ? {bristle:true} : {}), ...(clipped ? {spacingClipped:true} : {}) };
  }

  // Only expose a second tip when the XML really selects a supported PNG
  // alpha mask. Animated/pressure-dependent masks keep their native resource.
  function readPixelMask(params, file, sizePx, decode) {
    const get = key => params[MASK_PREFIX + key]?.text;
    const raw = params[MASK_PREFIX + 'brush_definition']?.raw;
    const def = parseBrushDefinition(raw);
    const ratio = Number(params['MaskingBrush/MasterSizeCoeff']?.text);
    const spacing = Number(def?.spacing) * 100;
    const scatter = get('PressureScatter') === 'true' ? Number(get('ScatterValue')) * 100 : 0;
    const axisX = get('Scattering/AxisX'), axisY = get('Scattering/AxisY');
    const mode = params['MaskingBrush/MaskingCompositeOp']?.text;
    const blend = ir?.DUAL_BLEND?.fromKritaMask(mode);
    const rawAngle = def?.angle === undefined || def.angle === null || def.angle === '' ? 0 : Number(def.angle);
    if (!blend || !['true','false'].includes(get('PressureMirror')) ||
        file?.kind !== 'png' || params.PaintOpAction?.text !== '2' ||
        params['MaskingBrush/UseMasterSize']?.text !== 'true' || !(ratio > 0 && ratio <= 10) ||
        !(spacing >= 2 && spacing <= 1000 && scatter >= 0 && scatter <= 1000) ||
        def?.type !== 'png_brush' || def.version !== '2' || !def.filename || !Number.isFinite(rawAngle) ||
        spacingAttr(raw, 'brushApplication') !== '0' || spacingAttr(raw, 'useAutoSpacing') !== '0' ||
        ['PressureSize','PressureRotation','OpacityUseCurve','FlowUseCurve',
          'ScatterUseCurve'].some(key => get(key) !== 'false') ||
        Number(get('FlowValue')) !== 1 || Number(get('OpacityValue')) !== 1 ||
        (scatter > 0 && axisX !== 'true' && !(axisX === 'false' && axisY === 'true'))) return null;
    const ratioOn = get('PressureRatio') === 'true';
    const roundness = ratioOn ? Number(get('RatioValue')) * 100 : 100;
    if (ratioOn ? get('RatioUseCurve') !== 'false' || !(roundness >= 5 && roundness <= 100)
        : get('PressureRatio') !== 'false') return null;
    const mirror = get('PressureMirror') === 'true';
    if (mirror && !(get('MirrorUseCurve') === 'true' && get('HorizontalMirrorEnabled') === 'true' &&
        get('VerticalMirrorEnabled') === 'false' && get('MirrorValue') === '1' &&
        get('MirrorUseSameCurve') === 'true' && get('MirrorcommonCurve') === '0,0;1,1;' &&
        /^(?:<!DOCTYPE params>\s*)?<params\s+id="fuzzy"\s*\/>$/.test(params[MASK_PREFIX + 'MirrorSensor']?.raw?.trim() || ''))) return null;
    const dualTip = decode(file.bytes);
    const maskAngle = Math.abs(rawAngle) < 1e-9 ? 0 : rawAngle * 180 / Math.PI;
    return {dualOn:true, dualTip, dualSizeRatio:ratio, dualBlendMode:blend,
      dualBrush:{enabled:true, blend, diameter:sizePx * ratio, spacing, angle:maskAngle, roundness,
        ...(mirror ? {flipXJitter:true} : {}), count:1, useScatter:scatter > 0,
        scatterPct:scatter, bothAxes:axisX === 'true' && axisY === 'true'}};
  }

  function tipReference(params, prefix) {
    const def = params[prefix + 'brush_definition'];
    const brush = def && parseBrushDefinition(def.raw);
    if (brush && brush.brushType === 'auto_brush') return '';
    const file = params[prefix + 'requiredBrushFile'];
    const name = (brush && brush.filename) || (file && file.text) || '';
    return decodeXmlEntities(name.trim()).replace(/\\/g, '/');
  }

  // 散装导入沿用 KPP 读端的主笔、副笔和纹理引用规则。
  function looseReferences(bytes) {
    const params = collectParams(png.readTextChunks(bytes).preset || '');
    const tips = [tipReference(params, ''), tipReference(params, MASK_PREFIX)].filter(Boolean);
    if (!tips.length) {
      const legacy = params.requiredBrushFilesList || params.requiredBrushFiles;
      if (legacy) tips.push(...legacy.text.split(/[,;]/).map(name => name.trim()).filter(Boolean));
    }
    const enabled = /^(true|1)$/i.test(params['Texture/Pattern/Enabled']?.text || '');
    const pattern = enabled && decodeXmlEntities(params['Texture/Pattern/PatternFileName']?.text || '');
    return { tips, pattern };
  }

  // Index brush resources separately: patterns/ and previews can have the
  // same basename. An ambiguous basename must not pick the first ZIP entry.
  function brushResourcePool() {
    const paths = new Map(), aliases = new Map(), patterns = new Map();
    function put(map, name, data) { map.set(name, map.has(name) ? null : data); }
    return {
      files: new WeakMap(), total: 0,
      add(name, data) {
        if (/^patterns\/[^/]+$/i.test(name)) {
          put(patterns, name.slice(9), data);
          return;
        }
        if (!/^brushes\/.+/i.test(name)) return;
        const key = name.slice(8);
        put(paths, key, data);
        put(aliases, key.split('/').pop(), data);
      },
      get(name) {
        const key = name.replace(/^brushes\//i, '');
        return paths.has(key) ? paths.get(key) : aliases.get(key);
      },
      getPattern(name) { return patterns.get(name); }
    };
  }

  function rawBrushFile(data, name, pool, decoded) {
    if (!data) return { issue: data === null ? '同名资源不明确' : '缺少原图' };
    if (data.length > MAX_SAVED_TIP) return { issue:'原图超过单项保留上限' };
    const ext = (/\.(png|gbr|gih)$/i.exec(name) || [])[1];
    if (!ext) return { issue:'原图格式暂不支持' };
    const kind = ext.toLowerCase();
    const cached = pool && pool.files.get(data);
    if (cached && cached.kind === kind) return cached;
    if (pool && pool.total + data.length > MAX_SAVED_TIPS) return { issue:'原图超过整包保留上限' };
    try {
      if (kind === 'png' && png.isPng(data) && data.length >= 24) {
        if (!decoded) {
          const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
          if (view.getUint32(16) * view.getUint32(20) > 16777216) return { issue:'蒙版图像过大' };
          png.decode(data);
        }
      } else if (kind === 'gbr' && gimp.isGbr(data)) {
        const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
        const end = view.getUint32(0) + view.getUint32(8) * view.getUint32(12) * view.getUint32(16);
        if (end > data.length) return { issue:'GBR 原图不完整' };
      } else if (kind === 'gih') {
        if (!decoded && !gimp.parseGih(data, name).brushes.length) return { issue:'GIH 未找到笔尖' };
      } else return { issue:'原图类型不匹配' };
    } catch (_) { return { issue:'原图无法解码' }; }
    // Uncompressed ZIP entries may be subarrays of the whole input. Never
    // retain the entire archive through a view of a single small brush.
    const bytes = data.byteLength === data.buffer.byteLength ? data : Uint8Array.from(data);
    const file = { bytes, kind, md5:util.md5(bytes) };
    if (pool) { pool.total += bytes.length; pool.files.set(data, file); }
    return file;
  }

  function linkedPatternDigest(params) {
    const direct = params['Texture/Pattern/PatternMD5Sum']?.text;
    if (direct) return /^[0-9a-f]{32}$/i.test(direct) ? direct.toLowerCase() : null;
    const encoded = params['Texture/Pattern/PatternMD5']?.text;
    if (!encoded) return undefined;
    let bytes = b64ToBytes(encoded);
    if (bytes && bytes.length !== 16) bytes = b64ToBytes(util.utf8Decode(bytes));
    return bytes?.length === 16 ? Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('') : null;
  }

  function preserveLinkedPattern(name, data, params, pool) {
    const file = rawBrushFile(data, name, pool, false);
    if (!file.bytes || file.kind !== 'png') return { issue:file.issue || '外链纹理格式未验证' };
    const digest = linkedPatternDigest(params);
    if (digest !== undefined && digest !== file.md5) return { issue:'外链纹理校验值不符' };
    return file;
  }

  function parseKpp(bytes, fileName, resourceMap, pool) {
    if (!bytes || !png.isPng(bytes)) throw new Error('不是有效的 Krita .kpp 笔刷（非 PNG 文件）');
    const warnings = [];
    const chunks = png.readTextChunks(bytes);
    const xml = chunks.preset || '';
    const rawXml = xml;
    const rootM = /<Preset\b([^>]*)>/.exec(xml);
    const rootAttrs = rootM ? rootM[1] : '';
    const nameAttr = /name="([^"]*)"/.exec(rootAttrs);
    const paintop = /paintopid="([^"]*)"/.exec(rootAttrs);
    const params = collectParams(xml);
    const truthyParam = function (p) {
      return !!p && (/^(true|1)$/i.test(String(p.text).trim()) || p.value === 1);
    };
    const airbrushOptOn = truthyParam(params['AirbrushOption/isAirbrushing']);
    const airbrushPaintOn = truthyParam(params['PaintOpSettings/isAirbrushing']);
    const airbrushRateParam = airbrushOptOn ? params['AirbrushOption/rate']
      : (airbrushPaintOn ? params['PaintOpSettings/rate'] : null);
    const airbrush = (airbrushOptOn || airbrushPaintOn)
      ? { rate: airbrushRateParam && Number.isFinite(airbrushRateParam.value) ? airbrushRateParam.value : null }
      : undefined;
    const bd = parseBrushDefinition(params.brush_definition ? params.brush_definition.raw : '');
    const canonicalAirbrushRate = params['PaintOpSettings/rate']?.text || '';
    const airbrushDabsPerSecond = Number(canonicalAirbrushRate);
    // Keep verified Pixel picture timing, not the similarly named legacy option.
    const pixelAirbrushTiming = paintop?.[1] === 'paintbrush' && params.paintop?.text === 'paintbrush' &&
      bd?.brushType === 'png_brush' && /^(?:true|1)$/i.test(params['PaintOpSettings/isAirbrushing']?.text || '') &&
      /^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(canonicalAirbrushRate) &&
      airbrushDabsPerSecond >= 1 && airbrushDabsPerSecond <= 1000 &&
      (!params['PaintOpSettings/ignoreSpacing'] || /^(?:false|0)$/i.test(params['PaintOpSettings/ignoreSpacing'].text))
      ? canonicalAirbrushRate : undefined;

    let sizePx = bd && bd.diameter ? parseFloat(bd.diameter) : 0;
    let spacingPct = bd && bd.spacing ? parseFloat(bd.spacing) * 100 : NaN;
    let angle = bd && bd.angle !== null && isFinite(parseFloat(bd.angle)) ? parseFloat(bd.angle) * 180 / Math.PI : NaN;
    let roundnessPct = bd && bd.ratio ? parseFloat(bd.ratio) * 100 : NaN;
    const hardness = definitionHardnessMode(bd) === 'mask' ? clamp(Number(bd.hfade), 0, 1) : undefined;
    // Automatic (procedural) tips: Krita's MaskGenerator type decides the shape
    // (circle/ellipse vs rectangle). Lossless raw export already keeps it; rebuild
    // writers need it so a rect preset is not turned into a circle.
    const maskType = bd && (bd.maskType === 'rect' || bd.maskType === 'circle') ? bd.maskType : undefined;

    if (!isFinite(sizePx) || !sizePx) {
      const radiusHit = pick(params, [/brush.*radius/i, /^radius$/i, /diameter/i, /size/i]);
      sizePx = radiusHit && isFinite(radiusHit.value) ? radiusHit.value : 0;
      if (/radius/i.test(radiusHit ? radiusHit.key : '')) sizePx = sizePx * 2;
    }
    if (!isFinite(sizePx) || sizePx <= 0) sizePx = 40;
    sizePx = clamp(sizePx, 1, 4000);

    if (!isFinite(spacingPct)) {
      const spacingHit = pick(params, [/spacing/i]);
      spacingPct = spacingHit && isFinite(spacingHit.value) ? spacingHit.value : 25;
      if (spacingPct > 0 && spacingPct <= 1.5) spacingPct = spacingPct * 100;
    }
    // Only the Brush attribute can establish an explicit zero. An unchecked
    // PressureSpacing or a malformed value such as "0junk" is not a step.
    if (zeroSpacingAttr(bd?.spacing)) spacingPct = 0;
    else spacingPct = spacingPct > 0 ? Math.min(spacingPct, 1000) : 1;

    const opacityHit = pick(params, [/^OpacityValue$/i]) || pick(params, [/^opacity$/i]);
    let opacity = opacityHit && isFinite(opacityHit.value) ? opacityHit.value : 1;
    if (opacity > 1.5) opacity = opacity / 100;
    opacity = clamp(opacity, 0, 1);
    const flowHit = pick(params, [/^FlowValue$/i]) || pick(params, [/^flow$/i]);
    let flowPct = flowHit && isFinite(flowHit.value) ? flowHit.value : 1;
    if (flowPct > 1.5) flowPct /= 100;
    flowPct = clamp(flowPct, 0, 1);

    if (!isFinite(angle)) {
      const angleHit = pick(params, [/angle/i, /rotation/i]);
      let v = angleHit && isFinite(angleHit.value) ? angleHit.value : 0;
      // 主路径的 brush_definition.angle 是 Krita 弧度口径，已 ×180/π；兜底参数来自同族引擎参数，
      // 同样是弧度存储。为不让已写成度的旧预设被放大 57.3 倍，只在 |v| <= 2π 时按弧度换算（#271）。
      if (Math.abs(v) <= Math.PI * 2 + 1e-6) v = v * 180 / Math.PI;
      angle = v;
    }
    if (!isFinite(roundnessPct)) {
      // A substring search for "ratio" also matches SaturationValue,
      // sensor metadata and the masking brush's independent RatioValue.
      const ratioHit = pick(params, [/^ratio$/i, /^roundness(?:Value)?$/i]);
      let r = ratioHit && isFinite(ratioHit.value) ? ratioHit.value : 1;
      if (r > 1.5) r = r / 100;
      if (paintop?.[1] === 'paintbrush' && /^(png_brush|gbr_brush)$/.test(bd?.brushType) &&
          /^(true|1)$/i.test(params.PressureRatio?.text) && params.RatioValue?.text) {
        const strength = Number(params.RatioValue.text);
        if (Number.isFinite(strength)) r = strength;
      }
      roundnessPct = clamp(r, 0.05, 1) * 100;
    }
    // 原生 auto_brush 可低至 1%。把 2% 读成 5% 会使后续显式改成 5% 被误判成未编辑。
    const isAutoBrush = !!(bd && bd.brushType === 'auto_brush');
    roundnessPct = clamp(roundnessPct, isAutoBrush && roundnessPct > 0 ? 1 : 5, 100);

    function pressureEnabled(flag, useCurve, sensor) {
      const explicit=params[flag];
      if(explicit)return /^(true|1)$/i.test(explicit.text.trim());
      return !!(params[useCurve] && /^(true|1)$/i.test(params[useCurve].text.trim()) &&
        params[sensor] && /pressure/i.test(params[sensor].raw));
    }
    const sizeChecked = pressureEnabled('PressureSize','SizeUseCurve','SizeSensor');
    const isPixel = paintop && paintop[1] === 'paintbrush';
    // Color Smudge uses the same Size option as Pixel. Old exports with
    // only a scalar lack the sensor data needed to distinguish the schema.
    const smudgeSize = paintop && paintop[1] === 'colorsmudge' &&
      params.SizeSensor && /<params\b/.test(params.SizeSensor.raw) && params.SizeUseCurve;
    const pixelSize = isPixel || smudgeSize ? pixelSensorInfo(params, 'Size', sizeChecked) : null;
    const sizeDyn = pixelSize ? pixelSize.active : sizeChecked;
    // A legacy flag alone can be all that is left in an older export.
    // Modern presets default to enabled even with PressureOpacity=false.
    const legacyOff = params.PressureOpacity && /^(false|0)$/i.test(params.PressureOpacity.text) &&
      !params.OpacityUseCurve && !params.OpacitySensor && !params.OpacityUseSameCurve &&
      !params.OpacitycommonCurve && !params.CustomOpacity && !params.CurveOpacity && !params.OpacitycurveMode;
    const pixelOpacity = isPixel ? pixelSensorInfo(params, 'Opacity', !legacyOff) : null;
    // Older generated presets may carry only the static FlowValue. Do not
    // invent a pressure curve without evidence of the dynamic setting.
    const pixelFlow = isPixel && (params.FlowSensor || params.FlowUseCurve || params.FlowcommonCurve || params.CustomFlow)
      ? pixelSensorInfo(params, 'Flow', true) : null;
    const opDyn = pixelOpacity ? pixelOpacity.active : pressureEnabled('PressureOpacity','OpacityUseCurve','OpacitySensor');
    const sizeValHit = params.SizeValue;
    const legacyMin = sizeValHit && isFinite(sizeValHit.value) && sizeValHit.value > 0 && sizeValHit.value <= 1
      ? clamp(sizeValHit.value, 0.01, 1) : 0.2;
    const minSizeRatioVal = pixelSize ? pixelSize.floor : sizeDyn ? legacyMin : 1;
    const scatterVal = params.ScatterValue && isFinite(params.ScatterValue.value) ? Math.max(0, params.ScatterValue.value) : 0;
    // Krita stores the scatter switch as PressureScatter and the two axes as
    // Scattering/AxisX|AxisY. Older files written by this tool used Scatter/Enabled
    // and Scatter/Y; keep reading those as a fallback only.
    const boolParam = function (name) { const p = params[name]; return p ? /^(true|1)$/i.test(p.text.trim()) : null; };
    const scatterFlagReal = boolParam('PressureScatter');
    const scatterFlagOld = boolParam('Scatter/Enabled');
    const scatterFlag = scatterFlagReal !== null ? scatterFlagReal : scatterFlagOld !== null ? scatterFlagOld : (scatterVal > 0.001);
    const scatterPctVal = scatterFlag ? clamp(scatterVal * 100, 0, 1000) : 0;
    const axisX = boolParam('Scattering/AxisX'), axisY = boolParam('Scattering/AxisY');
    const scatterAxes = axisX !== null || axisY !== null
      ? { x: axisX === null ? true : axisX, y: axisY === null ? true : axisY } : undefined;
    const scatterBothVal = scatterAxes ? (scatterAxes.x && scatterAxes.y)
      : (params['Scatter/Y'] ? !/^(false|0)$/i.test(params['Scatter/Y'].text.trim()) : true);
    const scatterCountVal = scatterFlag && params['Scatter/Count'] && isFinite(params['Scatter/Count'].value) ? Math.max(1, Math.min(16, Math.round(params['Scatter/Count'].value))) : 1;
    const dormantColorRate = dormantSmudgeEngine(paintop && paintop[1]);
    const colorRateVal = params.ColorRateValue && isFinite(params.ColorRateValue.value) ? clamp(params.ColorRateValue.value, 0, 1) : 0;
    // Real Krita eraser presets erase via CompositeOp=erase (EraserMode is absent
    // or false there); EraserMode=true is also honoured for engines that use it.
    const eraserFlag = !!(params.EraserMode && /^(true|1)$/i.test(params.EraserMode.text.trim()) ||
      (params.CompositeOp && /\berase\b/i.test(params.CompositeOp.text.trim())));
    const rawCompositeOp = params.CompositeOp ? params.CompositeOp.text.trim() : '';
    const canvasBlendMode = !eraserFlag && rawCompositeOp && !/^normal$/i.test(rawCompositeOp) && ir && ir.CANVAS_BLEND
      ? ir.CANVAS_BLEND.fromAny(rawCompositeOp, 'krita') : undefined;

    const textureOn = !!(params['Texture/Pattern/Enabled'] && /^(true|1)$/i.test(params['Texture/Pattern/Enabled'].text));
    const textureInvert = !!(params['Texture/Pattern/Invert'] && /^(true|1)$/i.test(params['Texture/Pattern/Invert'].text));
    const strength = params['Texture/Strength/Value'], textureScale = params['Texture/Pattern/Scale'];
    // In a Pixel preset the option switch controls the scalar too. Krita
    // uses full strength when it is off. Older KPPs can omit the switch.
    const disabledStrength = isPixel && textureOn && /^(?:false|0)$/i.test(params['PressureTexture/Strength/']?.text || '');
    const textureMode = textureOn && readTextureMode(params);
    const texN = (key, value) => !params['Texture/Pattern/' + key] || Number(params['Texture/Pattern/' + key].text) === value;
    const texOff = key => !params[key] || /^(?:false|0)$/i.test(params[key].text);
    const offsetRandom = axis => {
      const raw = params['Texture/Pattern/isRandomOffset' + axis]?.text;
      return /^(?:true|1)$/i.test(raw) ? true : /^(?:false|0)$/i.test(raw) ? false : undefined;
    };
    const rx = offsetRandom('X'), ry = offsetRandom('Y');
    const fixedOffset = (axis, random) => {
      const v = Number(params['Texture/Pattern/Offset' + axis]?.text);
      return random === false && Number.isSafeInteger(v) && v !== 0;
    };
    const textureOffset = textureOn && (rx !== undefined || ry !== undefined) ?
      {x:rx, y:ry, fixed:fixedOffset('X',rx) || fixedOffset('Y',ry)} : undefined;
    const neutralSubtract = textureOn && Number(params['Texture/Pattern/TexturingMode']?.text) === 1 &&
      Number(strength?.text) === 1 && texN('Brightness',0) && texN('Contrast',1) && texN('NeutralPoint',0.5) &&
      texN('OffsetX',0) && texN('OffsetY',0) && ['AutoInvertOnErase','UseSoftTexturing','isRandomOffsetX','isRandomOffsetY']
        .every(key => texOff('Texture/Pattern/' + key));
    // PixelArt_Dithering：只转换中性且固定的二值覆盖率。
    const neutralSubtractTexture = neutralSubtract && texN('Scale',1) && texN('CutoffPolicy',0) &&
      texOff('Texture/Strength/UseCurve');
    // 有原生压感曲线的灰阶减法纹理：仅转换全强度的静态蒙版，不写作动态等价。
    const texOn = key => /^(?:true|1)$/i.test(params[key]?.text || '');
    const strengthCurve = params['Texture/Strength/commonCurve']?.text;
    const strengthSensor = params['Texture/Strength/Sensor']?.raw;
    const gradedSubtract = neutralSubtract && texOff('Texture/Pattern/Invert') &&
      Number(params['Texture/Pattern/CutoffPolicy']?.text) === 2 && texN('CutoffLeft',0) &&
      Number(params['Texture/Pattern/CutoffRight']?.text) === 254 &&
      (textureScale === undefined || (Number.isFinite(textureScale.value) && textureScale.value > 0)) &&
      texOn('Texture/Strength/UseCurve') && texOn('Texture/Strength/UseSameCurve') &&
      /<params\s+id=["']pressure["'](?:[\s/>])/.test(strengthSensor || '') &&
      /(?:^|;)\s*1(?:\.0+)?\s*,\s*1(?:\.0+)?\s*;?\s*$/.test(strengthCurve || '');
    let gradedSubtractAlpha = false, tiledSubtractAlpha = false;
    let grain = null, rawLinkedPattern = null;
    if (textureOn) {
      const embedded = params['Texture/Pattern/Pattern'], filename = params['Texture/Pattern/PatternFileName'];
      const textureName = decodeXmlEntities(filename?.text || '').replace(/\\/g, '/').split('/').pop().trim();
      const externalOnly = !!textureName && !embedded?.text;
      const linked = textureName && (pool ? pool.getPattern(textureName) : resourceMap?.['patterns/' + textureName]);
      const candidates = [];
      if (embedded) {
        const outer = b64ToBytes(embedded.text);
        // 原生 KPP 有单层 PNG（Krita 3 Screentones）和双层 Base64 两种写法。
        if (outer) candidates.push(png.isPng(outer) ? outer : b64ToBytes(util.utf8Decode(outer)));
      }
      if (linked) candidates.push(linked);
      if (externalOnly) rawLinkedPattern = preserveLinkedPattern(textureName, linked, params, pool);
      else if (filename && resourceMap) candidates.push(resourceMap['patterns/' + filename.text] || resourceMap[filename.text]);
      for (const bytes of candidates) {
        if (!bytes || !png.isPng(bytes)) continue;
        try { const img = png.decode(bytes); grain = { w: img.width, h: img.height, rgba: img.rgba }; break; }
        catch (e) { /* try the paired resource */ }
      }
      if (!grain) warnings.push('Krita纹理已启用但缺少可解码原图，跨格式不能恢复该纹理');
      if (grain && gradedSubtract && grain.w === grain.h) {
        let before;
        let varies = false, black = true;
        for (let i = 0; i < grain.rgba.length; i += 4) {
          const a = grain.rgba[i+3];
          if (a && (grain.rgba[i] || grain.rgba[i+1] || grain.rgba[i+2])) { black = false; break; }
          const level = a > 1 ? a : 0;
          if (before === undefined) before = level;
          else if (before !== level) varies = true;
        }
        gradedSubtractAlpha = black && varies;
      } else if (grain && gradedSubtract) {
        tiledSubtractAlpha = tiledSubtractSide(grain) > 0;
      }
    }
    // Krita 5.3.5, Multiply, neutral point 0.5. R871 gray ramps:
    // alpha = .5 + (gray - .5 - brightness) * contrast. The shared
    // linear adjustment adds its offset *after* applying contrast.
    const textureTone = {};
    if (textureOn) {
      const b = params['Texture/Pattern/Brightness']?.value ?? 0;
      const c = params['Texture/Pattern/Contrast']?.value ?? 1;
      if (b !== 0 || c !== 1) {
        if (!textureInvert && texN('NeutralPoint',0.5) && texN('TexturingMode',0) &&
            Number.isFinite(b) && Math.abs(b) <= 1 && Number.isFinite(c) && c >= 0 && c <= 3) {
          textureTone.textureBrightness = Math.round(-b * c * 1e8) / 1e6 || 0;
          textureTone.textureContrast = Math.round((c - 1) * 1e8) / 1e6;
          if (c > 2 || Math.abs(b * c) > 1) warnings.push('Krita纹理调色超出部分目标软件的 ±100% 范围，导出时可能截断');
        } else warnings.push('Krita纹理的反相、混合方式或调色刻度未标定，跨格式未带入亮度和对比度');
      }
    }

    function normalizeKritaTipRgba(w, h, rgba, toMask) {
      let hasClearBg = false, minL = 255;
      for (let i = 0; i < rgba.length; i += 4) {
        if (rgba[i + 3] < 16) hasClearBg = true;
        const l = Math.round((rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3);
        if (l < minL) minL = l;
      }
      if (!hasClearBg && minL < 250) {
        const out = new Uint8Array(rgba.length);
        for (let i = 0; i < rgba.length; i += 4) {
          const l = Math.round((rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3);
          const a = rgba[i + 3];
          const cov = 255 - l;
          out[i] = 255; out[i + 1] = 255; out[i + 2] = 255;
          out[i + 3] = a === 255 ? cov : Math.round(cov * a / 255);
        }
        return { w: w, h: h, rgba: out };
      }
      return { w: w, h: h, rgba: toMask ? png.toMaskRgba(rgba) : rgba };
    }

    function decodeKritaTipPng(pngBytes) {
      const img = png.decode(pngBytes);
      return normalizeKritaTipRgba(img.width, img.height, img.rgba, true);
    }

    function isGihData(data, resName) {
      if (!data || data.length < 16) return false;
      if (/\.gih$/i.test(resName || '')) return true;
      const head = util.ascii(data, 0, Math.min(256, data.length));
      return /\bncells:/i.test(head);
    }

    function decodeBrushResource(data, resName) {
      if (!data) return null;
      if (gimp.isGbr(data)) {
        const parsed = gimp.parseGbr(data, resName);
        const t = parsed.brushes[0] && parsed.brushes[0].tip;
        if (t) return (t.bpp === 4 && t.rgba) ? normalizeKritaTipRgba(t.w, t.h, t.rgba, false) : t;
      } else if (gimp.parseGih && isGihData(data, resName)) {
        const parsed = gimp.parseGih(data, resName);
        const t = parsed.brushes[0] && parsed.brushes[0].tip;
        if (t) return (t.bpp === 4 && t.rgba) ? normalizeKritaTipRgba(t.w, t.h, t.rgba, false) : t;
      } else if (png.isPng(data)) {
        return decodeKritaTipPng(data);
      }
      return null;
    }

    // brush tip: embedded brush resource (Krita 4/5) -> bundle resourceMap (bd.filename + requiredBrushFiles)
    const mainName = tipReference(params, '');
    const maskName = tipReference(params, MASK_PREFIX);
    let tip = null;
    const resRe = /<resource\b([^>]*)>([\s\S]*?)<\/resource>/g;
    let rm;
    while ((rm = resRe.exec(xml))) {
      const attrs = rm[1];
      const typeM = /type="([^"]*)"/.exec(attrs);
      const type = typeM ? typeM[1] : '';
      if (!/brush/i.test(type)) continue;
      if (maskName) {
        // Do not use the first embedded resource if it may belong to the mask.
        const id = /\b(?:filename|name)="([^"]+)"/.exec(attrs);
        if (!id || decodeXmlEntities(id[1]) !== mainName) continue;
      }
      const data = b64ToBytes(rm[2].replace(/<!\[CDATA\[|\]\]>/g, ''));
      try {
        const t = decodeBrushResource(data, fileName);
        if (t) { tip = t; break; }
      } catch (e) { /* try next */ }
    }
    const nativeTips = mainName || maskName ? {
      mainName, maskName, maskOn: !!(params['MaskingBrush/Enabled'] && /^(true|1)$/i.test(params['MaskingBrush/Enabled'].text))
    } : null;
    function lookup(name) {
      if (!name || !resourceMap) return undefined;
      if (pool) return pool.get(name);
      return resourceMap['brushes/' + name] || resourceMap[name];
    }
    const sourceTip = tip;
    if (mainName) {
      const data = lookup(mainName);
      if (!tip && data) {
        try { tip = decodeBrushResource(data, mainName); } catch (_) { /* missing or unsupported resource */ }
      }
      nativeTips.main = rawBrushFile(data, mainName, pool, !!tip && !sourceTip);
      nativeTips.embedded = !!sourceTip;
    } else if (!tip && !isAutoBrush && resourceMap && !maskName) {
      // Legacy preset with only an unambiguous, single-role resource list.
      const list = params.requiredBrushFilesList || params.requiredBrushFiles;
      for (const name of (list ? list.text : '').split(/[,;]/)) {
        try { tip = decodeBrushResource(lookup(name.trim()), name.trim()); } catch (_) { /* next */ }
        if (tip) break;
      }
    }
    if (maskName) nativeTips.mask = rawBrushFile(lookup(maskName), maskName, pool, false);
    if (!tip && !isAutoBrush) {
      try {
        const img = png.decode(bytes);
        let hasTransparent = false;
        for (let i = 3; i < img.rgba.length; i += 4) {
          if (img.rgba[i] < 255) { hasTransparent = true; break; }
        }
        // 全不透明 200x200 是 Krita 预设图标缩略图而非笔尖图，避免压成实心黑方块
        if (hasTransparent || (img.width < 128 && img.height < 128)) {
          tip = { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
          warnings.push(mainName ? 'Krita 主笔尖缺少原图，原格式保留引用；跨格式使用预设缩略图，笔尖可能偏小。'
            : '该 KPP 未内嵌笔尖资源，使用预设缩略图作为笔尖（可能偏小）');
        }
      } catch (e) { /* no tip */ }
    }
    if (nativeTips) nativeTips.tipState = util.brushFingerprint({tip});
    if (bd && /^(png|gbr)_brush$/.test(bd.type) && Number(bd.scale)>0) {
      const legacyScale = !bd.version || Number(bd.version) === 1 ? 2 : 1;
      const baseDim = tip ? Math.max(tip.w, tip.h) : sizePx;
      sizePx=baseDim*Number(bd.scale)*legacyScale;
    }
    if (!bd) warnings.push('未找到 Krita 5 的 brush_definition，按旧版参数尽力解析');
    /* 【第409轮（作者：Lead）】Krita 的压力曲线在 *Sensor 里：
         <params id="pressure"><curve>0,0;0.41,0.33;0.67,0.77;1,1;</curve></params>
       点坐标已归一化 0..1；*commonCurve 是同一条曲线的「共享」点集，*curveMode 是模式。
       此前一个都没读 → 转出去的笔没有压力曲线。这里读 Size/Opacity/Flow 三条主传感器。 */
    // Return the pressure-child curve of a Krita *Sensor payload only:
    // - sensorslist payloads: pick <ChildSensor id="pressure">; an empty self-closing
    //   pressure child has no curve (never borrow the following speed/declination child);
    // - single sensor payloads: only id="pressure" counts; speed/declination/fuzzy/...
    //   curves are not pressure curves;
    // - payloads without <params id=...> (legacy/simple) keep the old direct-curve read.
    const pressureCurveRaw = function (raw) {
      if (!raw) return null;
      let text = null;
      const isList = /<ChildSensor\b/.test(raw) || /<params\b[^>]*\bid\s*=\s*["']sensorslist["']/.test(raw);
      if (isList) {
        const childRe = /<ChildSensor\b([^>]*?)(?:\/>|>([\s\S]*?)<\/ChildSensor>)/g;
        let cm;
        while ((cm = childRe.exec(raw))) {
          const id = /\bid\s*=\s*["']([^"']+)["']/.exec(cm[1] || '');
          if (!id || id[1] !== 'pressure') continue;
          const m = /<curve>([^<]*)<\/curve>/.exec(cm[2] || '');
          if (!m) return null;
          text = m[1];
          break;
        }
        if (text === null) return null;
      } else {
        const top = /<params\b([^>]*)>/.exec(raw);
        if (top) {
          const id = /\bid\s*=\s*["']([^"']+)["']/.exec(top[1] || '');
          if (id && id[1] !== 'pressure') return null;
        }
        const m = /<curve>([^<]*)<\/curve>/.exec(raw);
        if (!m) return null;
        text = m[1];
      }
      const pts = [];
      for (const seg of text.split(';')) {
        const ab = seg.split(',');
        if (ab.length !== 2) continue;
        const x = Number(ab[0]), y = Number(ab[1]);
        if (isFinite(x) && isFinite(y)) pts.push({ x: x, y: y });
      }
      return pts.length >= 2 ? pts : null;
    };
    const parseKritaCurve = function (paramName) {
      const item = params[paramName];
      if (!item) return null;
      return pressureCurveRaw(item.raw || '');
    };
    const kritaCurves = {};
    for (const sensor of ['Size', 'Opacity', 'Flow']) {
      const pixel = sensor === 'Size' ? pixelSize : sensor === 'Opacity' ? pixelOpacity : pixelFlow;
      const c = pixel ? pixel.pts : parseKritaCurve(sensor + 'Sensor');
      if (c) kritaCurves[sensor] = c;
    }
    // Extra pressure-curve families kept as compatible keys on the unified model
    // (additive; Size/Opacity/Flow above keep their existing names/semantics).
    // Only curves whose option checkbox is enabled are exposed.
    const extraCurveFamilies = [
      { key: 'TextureStrength', sensor: 'Texture/Strength/Sensor', gate: 'PressureTexture/Strength/' },
      { key: 'Scatter', sensor: 'ScatterSensor', gate: 'PressureScatter' }
    ];
    for (const fam of extraCurveFamilies) {
      const gate = params[fam.gate];
      if (!gate || !/^(true|1)$/i.test(gate.text.trim())) continue;
      if (fam.key === 'TextureStrength' && /^(?:false|0)$/i.test(params['Texture/Strength/UseCurve']?.text || '')) continue;
      if (fam.key === 'Scatter' && /^(?:false|0)$/i.test(params.ScatterUseCurve?.text || '')) continue;
      const pts = parseKritaCurve(fam.sensor);
      if (pts) kritaCurves[fam.key] = pts;
    }
    const jitter = isPixel ? readTipJitter(params, pixelSize, pixelOpacity) : {};
    if (pixelSize) {
      if (pixelSize.other && !jitter.sizeJitterPct) warnings.push(sizeDyn
        ? 'Krita：大小由多种传感器共同控制，跨格式只近似保留压力分量。'
        : 'Krita：大小由非压力传感器控制，跨格式未将它当作笔压。');
      if (!pixelSize.strength) warnings.push('Krita：大小强度为零，其他格式可能按最小非零笔径写出。');
      if (pixelSize.strength !== 1) sizePx = pixelSize.strength > 0 ? sizePx * pixelSize.strength : 0.1;
    }
    const pressureCurve = kritaCurves.Size || kritaCurves.Opacity || null;
    if (pixelOpacity && pixelOpacity.other) warnings.push(opDyn
      ? 'Krita：不透明度由多种传感器共同控制，跨格式只近似保留压力分量。'
      : 'Krita：不透明度未使用普通笔压传感器，跨格式未将其他控制当作笔压。');
    // A nonlinear or combined sensor has no independent minimum slider.
    // OpacityValue already supplied the static alpha; do not apply it again.
    const op = !pixelOpacity && opDyn && linearSensor(params, 'Opacity');
    const curve = pixelOpacity && pixelOpacity.pts;
    const singleLine = curve && !pixelOpacity.list && curve.length === 2 &&
      curve[0].x === 0 && curve[1].x === 1 && curve[1].y === 1;
    const minOpacityRatio = !opDyn ? 1 : singleLine ? curve[0].y :
      op && op.id === 'pressure' && op.end === 1 ? op.start : undefined;
    const fuzzyCentre = jitter.angleJitterDeg > 0 && jitter.angleJitterDeg < 180 &&
      !jitter.dynamicsControlAngle && !nativeTips?.maskOn &&
      (bd?.brushType === 'png_brush' || bd?.brushType === 'auto_brush');
    if (fuzzyCentre) angle = oppositeAngle(angle);
    const color = paintop && paintop[1] === 'paintbrush' ? readColorJitter(params) : {};
    const mask = isPixel && nativeTips?.maskOn && (isAutoBrush || (tip && (nativeTips.embedded || nativeTips.main?.bytes))) &&
      readPixelMask(params, nativeTips.mask, sizePx, decodeKritaTipPng);
    return {
      _rawXml: rawXml,
      _rawKppName: (fileName || 'brush.kpp'),
      brushes: [Object.assign({
        _rawKritaTips: nativeTips,
        // Keep an immutable input snapshot separate from cross-format clamps.
        // Other Krita controls remain editable without rewriting raw geometry.
        _rawKritaGeometry: {sizePx, spacingPct, angle, fuzzyCentre, roundness:roundnessPct, hardness,
          maskType: bd ? bd.maskType : undefined,
          maskVFade: bd && Number.isFinite(parseFloat(bd.vfade)) ? parseFloat(bd.vfade) : undefined},
        _rawXml: rawXml,
        _rawKppName: (fileName || 'brush.kpp'),
        ...(isAutoBrush && bd.maskGenerator ? {_rawKritaMaskGenerator:bd.maskGenerator} : {}),
        ...(isAutoBrush && /^(true|1)$/i.test(params.PressureSharpness?.text || '') &&
          /^(false|0)$/i.test(params.SharpnessUseCurve?.text || '') &&
          Number(params.SharpnessValue?.text) === 1 ? { _kritaFullSharpness: true } : {}),
        ...(isAutoBrush && bd.maskSpikes !== undefined ? {_rawKritaMaskSpikes:bd.maskSpikes} : {}),
        /* 解析出来的开关原值：写回时用来判断「这个布尔是源里本来就有的，还是用户改的」。
           PressureSize/PressureOpacity 在 Krita 里可以由 *UseCurve + *Sensor 曲线表达，
           源文件常常没有这两个 param；凭空补一条会让「源有/写有」清单失真。 */
        _rawParsedFlags: {
          nativeAutoTip: isAutoBrush,
          // 强制重建只信任解析时的原档，避免保留后来注入的 XML。
          nativeAutoXml: isAutoBrush ? rawXml : undefined,
          pixelAirbrushTiming,
          pixelPaintingMode: paintop?.[1] === 'paintbrush' &&
            /^[12]$/.test(params.PaintOpAction?.text || '') &&
            (!params['MaskingBrush/Enabled'] || /^(?:false|0)$/i.test(params['MaskingBrush/Enabled'].text))
            ? params.PaintOpAction.text : undefined,
          // Preserve the authored value and only project it at foreign export.
          // Unknown modes and active secondary masks are deliberately excluded.
          dormantFlow: isPixel && (!params.PaintOpAction || params.PaintOpAction.text === '1') &&
            (!params['MaskingBrush/Enabled'] || /^(?:false|0)$/i.test(params['MaskingBrush/Enabled'].text)) &&
            params.FlowValue && params.FlowValue.value === flowPct && flowPct < 1 ? flowPct : undefined,
          dormantColorRate: dormantColorRate && params.ColorRateValue && Number.isFinite(params.ColorRateValue.value) ? colorRateVal : undefined,
          neutralSubtractTexture: neutralSubtractTexture || undefined,
          ...(gradedSubtractAlpha ? {gradedSubtractAlpha:true} : {}),
          ...(tiledSubtractAlpha ? {tiledSubtractAlpha:true} : {}),
          pixelFlow: pixelFlow ? {
            // A stored Flow curve can be checked in Build-up but does not
            // modulate Pixel dabs there. Preserve it for native replay only.
            wash: params.PaintOpAction?.text === '2',
            other: pixelFlow.other, curve: pixelFlow.pts && curvePointsText(pixelFlow.pts)
          } : undefined,
          pressureFlow: pixelFlow ? pixelFlow.active : undefined,
          pixelOpacity: pixelOpacity ? {
            floor: minOpacityRatio, curve: pixelOpacity.pts && curvePointsText(pixelOpacity.pts)
          } : undefined,
          pixelSize: pixelSize ? {
            sizePx, strength: pixelSize.strength, floor: pixelSize.floor, curve: pixelSize.pts && curvePointsText(pixelSize.pts)
          } : undefined,
          pressureSize: !!sizeDyn,
          pressureOpacity: !!opDyn,
          scatterOn: scatterPctVal > 0.01 || scatterCountVal > 1,
          staticMaskScatter: mask && scatterFlagReal && axisX && axisY &&
            boolParam('ScatterUseCurve') === false ? scatterPctVal : undefined,
          scatterAxes: scatterAxes || undefined,
          scatterBothAxes: scatterBothVal,
          eraser: eraserFlag
        },
        name: (nameAttr ? decodeXmlEntities(nameAttr[1]) : (fileName || '').replace(/\.[^.]+$/, '')) || 'krita brush',
        ...(maskType ? { maskType: maskType } : {}),
        tip: tip,
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: opacity,
        flowPct: flowPct,
        hardness: hardness,
        /* 【第267轮】vfade 是「垂直羽化」，与 hfade 独立：以前写侧强制用 hardness 覆盖它，椭圆笔尖会变正圆 */
        maskVFade: (bd && bd.vfade !== null && bd.vfade !== undefined && isFinite(parseFloat(bd.vfade))) ? parseFloat(bd.vfade) : undefined,
        ...(isAutoBrush && bd.maskAntialiasEdges !== undefined ? { maskAntialiasEdges: bd.maskAntialiasEdges } : {}),
        angle: angle,
        roundness: roundnessPct,
        hasTexture: textureOn,
        textureDepth: disabledStrength ? 1 : strength && isFinite(strength.value) ? clamp(strength.value, 0, 1) : 0.5,
        textureScale: textureScale && isFinite(textureScale.value) ? textureScale.value : 1,
        textureInverted: textureInvert,
        ...textureTone,
        ...(grain && textureMode ? {textureBlendMode:textureMode} : {}),
        _grainRgba: grain,
        ...(rawLinkedPattern ? {_rawKritaLinkedPattern:rawLinkedPattern} : {}),
        ...(textureOffset ? {_kritaTextureOffset:textureOffset} : {}),
        ...(airbrush ? {_kritaAirbrush:airbrush} : {}),
        pressure: !!(sizeDyn || opDyn),
        /* 【第409轮】Krita 原生压力曲线（0..1 点集）；没有就留 undefined，不伪造 */
        pressureCurve: pressureCurve,
        kritaCurves: Object.keys(kritaCurves).length ? kritaCurves : undefined,
        pressureSize: !!sizeDyn,
        minSizeRatio: minSizeRatioVal,
        pressureOpacity: !!opDyn,
        // Independent Flow must never enable Size or Opacity via pressure.
        pressureFlow: pixelFlow ? pixelFlow.active : undefined,
        minOpacityRatio: minOpacityRatio,
        scatterOn: scatterPctVal > 0.01 || scatterCountVal > 1,
        scatterPct: scatterPctVal,
        scatterBothAxes: scatterBothVal,
        ...(scatterAxes ? { scatterAxes: scatterAxes } : {}),
        scatterCount: scatterCountVal,
        smudgeOn: !dormantColorRate && colorRateVal > 0.001,
        smudgeAmount: dormantColorRate ? 0 : colorRateVal,
        source: 'krita',
        eraser: eraserFlag,
        ...(paintop?.[1] === 'paintbrush' && params.PaintOpAction?.text === '1' ? { buildUp: true } : {}),
        ...(canvasBlendMode && canvasBlendMode !== 'normal' ? { canvasBlendMode: canvasBlendMode } : {}),
        paintop: paintop ? paintop[1] : ''
      }, color, jitter, mask || {})],
      warnings: warnings
    };
  }

  function maskRgbaFromTip(tip) {
    if (tip.rgba) return { rgba: tip.rgba, w: tip.w, h: tip.h };
    const w = tip.w, h = tip.h;
    const gray = util.tipGray8(tip) || tip.data;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = gray[i];
    }
    return { rgba: rgba, w: w, h: h };
  }

  /* 200x200 preview: the brush tip shown dark on transparent. */
  let previewBaseCache = null;
  function previewBase() {
    if (!previewBaseCache) {
      const b64 = isNode ? require('./kritaPreview.js') : root.BC.kritaPreview;
      const bytes = isNode ? new Uint8Array(Buffer.from(b64, 'base64')) : (function () {
        const bin = atob(b64); const a = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
        return a;
      })();
      previewBaseCache = png.decode(bytes);
    }
    return previewBaseCache;
  }

  /* Preview must never be blank: start from a real Krita preset preview and draw
     the converted brush tip (or a sample stroke) on top. */
  function makePreview(tip) {
    const base = previewBase();
    const rgba = new Uint8Array(base.rgba);
    return rgba; // NOTE: plain real-preview pixels register reliably in Krita 5.3
    const W = base.width, H = base.height;
    const src = (tip && (tip.rgba || tip.data)) ? maskRgbaFromTip(tip) : null;
    if (src) {
      const box = Math.round(W * 0.6);
      const scale = Math.min(box / src.w, box / src.h, 1);
      const dw = Math.max(1, Math.round(src.w * scale));
      const dh = Math.max(1, Math.round(src.h * scale));
      const tmp = png.resize(src.rgba, src.w, src.h, dw, dh);
      const ox = Math.round((W - dw) / 2), oy = Math.round((H - dh) / 2);
      for (let y = 0; y < dh; y++) {
        for (let x = 0; x < dw; x++) {
          const a = tmp[(y * dw + x) * 4 + 3];
          if (!a) continue;
          const di = ((oy + y) * W + (ox + x)) * 4;
          const f = a / 255;
          rgba[di] = Math.round(rgba[di] * (1 - f));
          rgba[di + 1] = Math.round(rgba[di + 1] * (1 - f));
          rgba[di + 2] = Math.round(rgba[di + 2] * (1 - f));
        }
      }
    } else {
      for (let y = Math.round(H * 0.25); y < H * 0.75; y++) {
        const t = (y - H * 0.25) / (H * 0.5);
        const cx = Math.round(W * (0.2 + 0.6 * t));
        const r = Math.max(2, Math.round(W * 0.03 * Math.sin(Math.PI * t)));
        for (let x = cx - r; x <= cx + r; x++) {
          if (x < 0 || x >= W) continue;
          const o = (y * W + x) * 4;
          rgba[o] = 30; rgba[o + 1] = 30; rgba[o + 2] = 30;
        }
      }
    }
    return rgba;
  }

  function esc(s) { return String(s == null ? '' : s).replace(/[<>&"]/g, ' ').slice(0, 80); }
  // Keep the existing fixed-width spelling whenever it is lossless.
  function fixedNum(value, digits) {
    const n = Number(value);
    const short = n.toFixed(digits);
    return Number(short) === n ? short : String(n);
  }

  function zeroSpacingAttr(text) {
    return typeof text === 'string' && /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[eE][+-]?\d+)?$/.test(text.trim());
  }

  function keepZeroSpacing(brush) {
    if (brush.spacingPct !== 0) return false;
    if (brush._rawKritaGeometry?.spacingPct !== 0 || !brush._rawXml) return false;
    const def = parseBrushDefinition(paramOf(brush._rawXml, 'brush_definition'));
    return zeroSpacingAttr(def?.spacing);
  }

  // Krita 5.3.4.1 loads both zero and 0.001 as 0.02. Preserve the file
  // value, while retaining the old per-tip defaults for unmarked zero.
  function presetSpacing(brush, fallback) {
    if (keepZeroSpacing(brush)) return '0.0000';
    const pct = brush.spacingPct === undefined ? 10 : brush.spacingPct;
    const step = pct > 0 ? Math.max(Number.MIN_VALUE, Math.min(5, pct / 100)) : fallback;
    const short = step.toFixed(4);
    return Number(short) === step ? short : fixedNum(step, 8);
  }

  function num(v, d) { return fixedNum(isFinite(v) ? v : d, 3); }

  /* ---------------- 原生 XML 保真写回 ----------------
     背景（第out轮审计）：`.kpp` 有两个写端——
       · writeBundle：有 `_rawXml` 时从源 XML 出发，只 setParam 已知字段，未知 <param> 原样保留；
       · writeKpp（单文件编码器）：**完全无视 `_rawXml`**，用 27 个模板参数重新拼一份 XML。
     实测 6 个原生 KPP（197/196/128/50… 个 param）经 writeKpp 往返：1053 → 150，丢 946 项。
     这正是「写侧换新模板把源值砸掉」那一类：读侧明明把整份 XML 存在 `_rawXml` 里，
     写侧却当成没有。下面把 bundle 那条保真链搬过来，只改「已知的笔形/控制字段」，
     其余 <param>（含 Krita 私有的曲线、传感器、MaskingBrush 复合块）逐字节保留。 */

  /* 数值等价就保留原文：源里写 diameter="50"，不要改成 "50.000"（字节会变）。 */
  function nearNum(cur, want) {
    if (!isFinite(cur) || !isFinite(want)) return false;
    return Math.abs(cur - want) <= Math.abs(want) * 1e-6 + 1e-6;
  }
  function patchAttrNum(tagHtml, attr, want) {
    if (!isFinite(want)) return tagHtml;
    if (attr === 'spacing' || attr === 'ratio' || attr === 'hfade' || attr === 'vfade' || attr === 'diameter') {
      const old = spacingAttr(tagHtml, attr);
      if (!old || !/^[0-9.eE+-]+$/.test(old) || Number(old) === want) return tagHtml;
      return spacingAttr(tagHtml, attr, String(want));
    }
    const re = new RegExp('(\\b' + attr + '=")([0-9.eE+-]+)(")');
    return tagHtml.replace(re, function (m, a, n, c) {
      if (Number(n) === want) return m;
      return a + String(want) + c;
    });
  }
  function paramOf(xml, name) {
    const esc2 = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const m = new RegExp('<param\\b[^>]*name="' + esc2 + '"[^>]*>[\\s\\S]*?</param>').exec(xml);
    return m ? m[0] : null;
  }
  function paramText(param) {
    if (!param) return null;
    return String(param).replace(/^[\s\S]*?>/, '').replace(/<\/param>$/, '')
      .replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').trim();
  }
  /* 只改数值、保持原文格式；值没变就不动字节 */
  function setParamNum(xml, name, want, digits) {
    if (!isFinite(want)) return xml;
    const p = paramOf(xml, name);
    if (p) {
      const cur = Number(paramText(p));
      if (nearNum(cur, want)) return xml;
    }
    return setParam(xml, name, fixedNum(want, digits === undefined ? 3 : digits));
  }
  function setParamBool(xml, name, want) {
    const p = paramOf(xml, name);
    const text = want ? 'true' : 'false';
    if (p && paramText(p).toLowerCase() === text) return xml;
    return setParam(xml, name, text);
  }
  /* 「源里没有这个 param」时不凭空造字段（第out轮审计：凭空补 Scatter/Enabled=false、
     PressureOpacity=false… 会让「源有/写有」清单失真，也可能覆盖目标软件的默认语义）。
     只有值确实偏离默认（=用户真的打开了这个功能）才补一条。 */
  function upsertNum(xml, name, want, dflt, digits) {
    if (!isFinite(want)) return xml;
    if (paramOf(xml, name)) return setParamNum(xml, name, want, digits);
    if (nearNum(want, dflt)) return xml;
    return setParam(xml, name, fixedNum(want, digits === undefined ? 3 : digits));
  }
  function upsertBool(xml, name, want, dflt, wasWant) {
    if (paramOf(xml, name)) return setParamBool(xml, name, want);
    /* 「源里没有该 param，且值就是解析出来的原值」⇒ 这个开关本来由曲线/传感器参数表达，
       补一条多余的布尔只会让「源有/写有」清单失真。只有用户真的改了它（want≠wasWant）才补。 */
    if (wasWant !== undefined ? !!wasWant === !!want : !!dflt === !!want) return xml;
    return setParam(xml, name, want ? 'true' : 'false');
  }

  /* Krita 4/5 有两套并行开关：旧的 PressureSize/PressureOpacity 与新的
     SizeUseCurve/OpacityUseCurve(+*Sensor 曲线)。真实 preset 里两者偶尔互相矛盾
     （Krita 5 以曲线为准，旧布尔是迁移残留）。这种情况下不要动它的曲线开关——
     写侧只该表达「用户改了压感」，不该替 Krita 决定哪一套是真的。 */
  function curvePairConsistent(xml, flagName, curveName) {
    const curve = paramOf(xml, curveName);
    if (!curve) return true;                       /* 源里没有曲线开关：按 need 写 */
    const flag = paramOf(xml, flagName);
    if (!flag) return false;                       /* 只有曲线：曲线是唯一真源，别动 */
    const a = (paramText(flag) || '').toLowerCase() === 'true';
    const b = (paramText(curve) || '').toLowerCase() === 'true';
    return a === b;
  }

  /* 从源 XML 出发时的曲线改写：源里的 Sensor 曲线与目标点集数值等价就**一个字节都不动**
     （`.kpp → .kpp` 往返不该让曲线文本抖动）；源里没有这条传感器就凭空不造
     （换 paintop 形态 / 老 preset 根本没有该族时，补一条可能被 Krita 判成别的语义）。
     有曲线但源里缺 UseSameCurve/curveMode 的，也不补——patch 路径只改值，不改形状。 */
  function syncCurveFamily(xml, prefix, pts) {
    if (!pts) return xml;
    const sensor = paramOf(xml, prefix + 'Sensor');
    if (!sensor) return xml;
    const cur = /<curve>([^<]*)<\/curve>/.exec(sensor);
    if (cur && sameCurveText(cur[1], pts)) return xml;
    return setParam(xml, prefix + 'Sensor', curveSensorInner(pts));
  }

  // A Pixel sensor list can be active for speed, tilt or fuzzy alone.
  // An unrelated edit must not switch those off or overwrite native strength.
  function patchPixelPressure(xml, brush, was, key, enabled) {
    const isSize = key === 'Size';
    const before = was['pixel' + key];
    const flag = 'Pressure' + key;
    let pts = sensorPointsFor(brush, key);
    const curveEdit = pts && curvePointsText(pts) !== before.curve;
    const floorEdit = isSize && Number.isFinite(brush.minSizeRatio) && brush.minSizeRatio !== before.floor;
    if (was['pressure' + key] === enabled && !(enabled && (curveEdit || floorEdit))) return xml;
    const params = collectParams(xml);
    const info = pixelSensorInfo(params, key, true);
    const other = info.nodes.filter(s => s && s !== info.pressure);
    if (!enabled) {
      // Removing just pressure must not change the shared curve supplied
      // implicitly by the last child of a list.
      if (info.list && other.length && info.pressure) {
        if (info.same && !params[key + 'commonCurve'] && before.curve) xml = setParam(xml, key + 'commonCurve', before.curve);
        return setParam(xml, key + 'Sensor', params[key + 'Sensor'].raw.replace(info.pressure, ''));
      }
      if (isSize || params[flag]) xml = setParamBool(xml, flag, false);
      return setParamBool(xml, key + 'UseCurve', false);
    }
    if (isSize || params[flag]) xml = setParamBool(xml, flag, true);
    xml = setParamBool(xml, key + 'UseCurve', true);
    if (info.pressure && !curveEdit && !floorEdit) return xml;
    if (!curveEdit) pts = sizeLine(floorEdit ? brush.minSizeRatio : 0);
    if (!other.length) {
      if (info.same && params[key + 'commonCurve']) xml = setParam(xml, key + 'commonCurve', curvePointsText(pts));
      return setParam(xml, key + 'Sensor', curveSensorInner(pts));
    }
    // A Flow list can mix fade and fuzzy children. With per-sensor
    // curves, replace only the selected child's curve, not the list.
    if (key === 'Flow' && info.list && info.pressure && !info.same && curveEdit) {
      const line = '<curve>' + curvePointsText(pts) + '</curve>';
      const node = info.pressure;
      const edited = /<curve>/.test(node) ? node.replace(/<curve>[^<]*<\/curve>/, () => line) :
        node.endsWith('/>') ? node.slice(0, -2) + '>' + line + '</ChildSensor>' :
        node.replace('</ChildSensor>', () => line + '</ChildSensor>');
      return setParam(xml, 'FlowSensor', params.FlowSensor.raw.replace(node, () => edited));
    }
    // Editing a single axis must not retarget a shared or non-pressure sensor.
    // Split the shared curve into equivalent per-sensor copies when necessary.
    const nodes = [];
    for (let node of other) {
      if (!info.list) node = node.slice(node.indexOf('<params')).replace(/<(\/?)params\b/g, '<$1ChildSensor').trim();
      if (info.same) {
        const line = '<curve>' + info.shared + '</curve>';
        if (/<curve>/.test(node)) node = node.replace(/<curve>[^<]*<\/curve>/, () => line);
        else if (node.endsWith('/>')) node = node.slice(0, -2) + '>' + line + '</ChildSensor>';
        else node = node.replace('</ChildSensor>', () => line + '</ChildSensor>');
      }
      nodes.push(node);
    }
    nodes.push('<ChildSensor id="pressure"><curve>' + curvePointsText(pts) + '</curve></ChildSensor>');
    xml = setParamBool(xml, key + 'UseSameCurve', false);
    return setParam(xml, key + 'Sensor', '<!DOCTYPE params> <params id="sensorslist">' + nodes.join(' ') + '</params>');
  }

  function disableMaskPressure(xml) {
    const all = collectParams(xml);
    if (!/^(true|1)$/i.test(all['MaskingBrush/Enabled']?.text || '')) return xml;
    const params = {};
    for (const name of Object.keys(all)) {
      if (name.startsWith(MASK_PREFIX)) params[name.slice(MASK_PREFIX.length)] = all[name];
    }
    if (!params.brush_definition) return xml;
    for (const key of ['Size', 'Opacity', 'Flow']) {
      const flag = 'Pressure' + key;
      const sensor = key + 'Sensor';
      const useCurve = key + 'UseCurve';
      const common = key + 'commonCurve';
      const enabled = name => /^(true|1)$/i.test(params[name]?.text || '');
      const knownFlow = params[sensor] || params[useCurve] || params[common] || params.CustomFlow;
      const legacyOpacityOff = params.PressureOpacity && !enabled('PressureOpacity') &&
        !params.OpacityUseCurve && !params.OpacitySensor && !params.OpacityUseSameCurve &&
        !params.OpacitycommonCurve && !params.CustomOpacity && !params.CurveOpacity && !params.OpacitycurveMode;
      const checked = key === 'Size' ? (params[flag] ? enabled(flag) :
        enabled(useCurve) && /pressure/i.test(params[sensor]?.raw || ''))
        : key === 'Flow' ? !!knownFlow : !legacyOpacityOff;
      const info = pixelSensorInfo(params, key, checked);
      if (!info.active) continue;
      const others = info.nodes.filter(node => node && node !== info.pressure);
      if (info.list && others.length && info.pressure) {
        // Krita can use the last child as an implicit shared curve. Pin it
        // before removing pressure so other sensors retain their behavior.
        if (info.same && !params[common]) xml = setParam(xml, MASK_PREFIX + common, info.shared);
        xml = setParam(xml, MASK_PREFIX + sensor, params[sensor].raw.replace(info.pressure, ''));
      } else {
        if (key === 'Size' || params[flag]) xml = setParamBool(xml, MASK_PREFIX + flag, false);
        xml = setParamBool(xml, MASK_PREFIX + useCurve, false);
      }
    }
    return xml;
  }

  function disablePixelAuxPressureAxis(xml, params, key) {
    const sensor = key + 'Sensor', common = key + 'commonCurve';
    if (!/^(true|1)$/i.test(params['Pressure' + key]?.text || '') || !params[sensor]) return xml;
    const info = pixelSensorInfo(params, key, true);
    // These options can also enable a static amount. Only remove the
    // evidenced pressure response, not the option itself.
    if (!info.active || !info.pressure) return xml;
    const others = info.nodes.filter(node => node && node !== info.pressure);
    if (info.list && others.length) {
      if (info.same && !params[common] && info.nodes[info.nodes.length - 1] === info.pressure) {
        const implicit = /<curve>([^<]*)<\/curve>/.exec(info.pressure)?.[1];
        xml = setParam(xml, common, implicit || info.shared);
      }
      return setParam(xml, sensor, params[sensor].raw.replace(info.pressure, ''));
    }
    return setParamBool(xml, key + 'UseCurve', false);
  }

  function disablePixelAuxPressure(xml) {
    const params = collectParams(xml);
    xml = disablePixelAuxPressureAxis(xml, params, 'Darken');
    xml = disablePixelAuxPressureAxis(xml, params, 'Scatter');
    xml = disablePixelAuxPressureAxis(xml, params, 'Rotation');
    if (/^(true|1)$/i.test(params.PressureRatio?.text || ''))
      xml = disablePixelAuxPressureAxis(xml, params, 'Ratio');
    xml = disablePixelAuxPressureAxis(xml, params, 'Spacing');
    if (/^(true|1)$/i.test(params['Texture/Pattern/Enabled']?.text || '')) {
      xml = disablePixelAuxPressureAxis(xml, params, 'Texture/Strength/');
    }
    return xml;
  }

  function disableNativeAuxPressure(xml, brush) {
    xml = disableMaskPressure(xml);
    if (brush.paintop === 'paintbrush') xml = disablePixelAuxPressure(xml);
    else if (brush.source === 'krita' && brush.paintop === 'colorsmudge') {
      const params = collectParams(xml);
      if (params.paintop?.text === 'colorsmudge') {
        // Leave unchecked/neutral amounts dormant and preserve non-pressure sensors.
        for (const key of ['SmudgeRate', 'ColorRate']) {
          const text = params[key + 'Value']?.text || '';
          if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) continue;
          const strength = Number(text);
          if (strength > 0 && strength <= 1) xml = disablePixelAuxPressureAxis(xml, params, key);
        }
      }
    }
    return xml;
  }

  // Krita stores scatter axes as two independent booleans. The unified model only
  // has scatterBothAxes; a native one-axis preset is preserved while untouched,
  // and false maps to X-only (same meaning as the old Scatter/Y=0).
  function scatterAxesFor(brush, was) {
    if (brush.scatterBothAxes !== false) return { x: true, y: true };
    // KisScatterOption uses motion coordinates. Photoshop's single axis
    // offsets marks perpendicular to the stroke on both primary and mask.
    if (brush.source === 'abr' && brush._rawPreset) return { x:false, y:true };
    const native = was && was.scatterAxes;
    if (native && (!!native.x !== !!native.y) && was.scatterBothAxes === brush.scatterBothAxes) {
      return { x: !!native.x, y: !!native.y };
    }
    return { x: true, y: false };
  }
  function rebuiltPixelPaintingMode(brush, pressureOff) {
    const mode = brush.source === 'krita' && brush.paintop === 'paintbrush' &&
      brush._rawParsedFlags?.pixelPaintingMode;
    if (mode === '1' || mode === '2') return mode;
    if (brush.source !== 'krita' && safePaintop(brush.paintop) === 'paintbrush' && brush.buildUp === true &&
        !((Number.isFinite(brush.flowPct) && brush.flowPct < 1) ||
          rebuildPoints(brush, 'Flow', pressureOff) || defaultFlowEnabled(brush, pressureOff))) {
      return '1';
    }
    return undefined;
  }

  // Krita Pixel applies independent Flow in Wash (2). With an omitted
  // mode an auto tip behaves like Build-up (1): changing FlowValue and
  // its pressure sensor has no effect even on isolated dabs. Keep native
  // presets, including missing/unknown modes, and non-Pixel engines alone.
  function pixelPaintingModeRows(brush, cdata, pressureOff) {
    let mode = rebuiltPixelPaintingMode(brush, pressureOff);
    if (brush.source !== 'krita' && safePaintop(brush.paintop) === 'paintbrush' &&
        ((Number.isFinite(brush.flowPct) && brush.flowPct < 1) ||
          rebuildPoints(brush, 'Flow', pressureOff) || defaultFlowEnabled(brush, pressureOff))) {
      mode = '2';
    }
    return mode === undefined ? [] : [['PaintOpAction', 'string', cdata(mode)]];
  }

  // Rebuilt auto_brush definitions: keep the procedural mask shape and the
  // independent vertical fade when the source preset carried them.
  function rebuiltMaskType(brush) {
    return brush && brush.maskType === 'rect' ? 'rect' : 'circle';
  }
  function rebuiltMaskVFade(brush, hardness) {
    const v = Number(brush && brush.maskVFade);
    return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : hardness;
  }
  function rebuiltMaskAntialiasEdges(brush) {
    return brush.source === 'krita' && brush.maskAntialiasEdges === false ? 0 : 1;
  }
  function rebuiltMaskSpikes(brush) {
    const spikes = brush.source === 'krita' && !brush.tip && brush._rawKritaMaskSpikes;
    return validMaskSpikes(spikes) ? spikes : 2;
  }

  // Krita 5.3.5 Gaussian Auto Brush. The alpha profile measured at three
  // matched fade settings is a normalized difference of two error functions.
  // Return a circular sample; the Adobe descriptor applies angle and ratio.
  function gaussSampleTip(brush, n, opts = {}) {
    // With a live PAT the target applies the pattern for each stamp.
    // Preserve the calibrated edge there; a second fade reduces coverage.
    if (brush.hasTexture && opts.textureMode === 'pattern') return null;
    const generator = brush._rawKritaMaskGenerator;
    const h = brush.hardness;
    if (brush.source !== 'krita' || brush.paintop !== 'paintbrush' || brush.tip ||
        generator?.id !== 'gauss' || generator.radialFade !== h ||
        !Number.isFinite(h) || h < 0 || h >= 1 || brush.maskVFade !== h ||
        brush.maskType !== 'circle' || brush.maskAntialiasEdges !== false ||
        (brush.maskSpikes !== undefined && brush.maskSpikes !== 2) ||
        opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.fidelity === false) return null;
    // Abramowitz and Stegun 7.1.26, sufficient for an 8-bit mask.
    function erf(x) {
      const t = 1 / (1 + 0.3275911 * Math.abs(x));
      const p = ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t -
        0.284496736) * t + 0.254829592) * t;
      return Math.sign(x) * (1 - p * Math.exp(-x * x));
    }
    const edge = 1 - 0.6761 * (1 - h), width = 0.3824 * (1 - h);
    const scale = 255 / (2 * erf(edge / width));
    // At full fixed sharpness Krita 5.3.5 fills the generator's support,
    // even where the unsharpened 8-bit Gaussian would quantize to zero.
    const binary = brush._kritaFullSharpness && !brush.hasTexture && !brush.dualOn;
    const rgba = new Uint8Array(n * n * 4).fill(255);
    for (let y = 0; y < n; y++) {
      const dy = (2 * y + 1) / n - 1;
      for (let x = 0; x < n; x++) {
        const dx = (2 * x + 1) / n - 1;
        const r = Math.sqrt(dx * dx + dy * dy);
        const alpha = r >= 1 ? 0 : binary ? 255 : scale * (erf((edge + r) / width) + erf((edge - r) / width));
        rgba[(y * n + x) * 4 + 3] = clamp(Math.round(alpha), 0, 255);
      }
    }
    return { w: n, h: n, rgba };
  }

  function rebuiltMaskGeneratorAttrs(brush) {
    // Keep the native generator independently of size, ratio and fade edits.
    const generator = brush.source === 'krita' && !brush.tip && brush._rawKritaMaskGenerator;
    if (generator?.id === 'gauss') return ' id="gauss"';
    if (generator?.id === 'soft') {
      // The omitted attribute has a native default; don't synthesize a new curve.
      return ' id="soft"' + (generator.softnessCurve === null ? '' :
        ' softness_curve="' + xmlEsc(generator.softnessCurve) + '"');
    }
    return ' id="default"';
  }

  function rebuiltScatterCurves(brush, pressureOff) {
    const fields = { ScatterUseCurve:'false' };
    // A static scattering amount does not imply a pressure sensor. Only
    // a native Pixel preset can provide the scatter sensor for this rebuild.
    if (!brush.scatterOn || brush.source !== 'krita' || brush.paintop !== 'paintbrush' || !brush._rawXml) return fields;
    let params = collectParams(brush._rawXml);
    if (!/^(true|1)$/i.test(params.PressureScatter?.text || '') || !/<params\b/.test(params.ScatterSensor?.raw || '')) return fields;
    if (pressureOff) params = collectParams(disablePixelAuxPressureAxis(brush._rawXml, params, 'Scatter'));
    fields.ScatterUseCurve = params.ScatterUseCurve ? params.ScatterUseCurve.raw : 'true';
    for (const key of ['ScatterSensor','ScatterUseSameCurve','ScattercurveMode',
                       'ScattercommonCurve','CustomScatter','CurveScatter']) {
      if (params[key]) fields[key] = params[key].raw;
    }
    return fields;
  }

  function scatterRowsFor(brush, axes, cdata, pressureOff) {
    const on = !!brush.scatterOn;
    return [
      ['ScatterValue', 'string', cdata(on ? fixedNum(Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)), 3) : '0')],
      ['PressureScatter', 'string', cdata(on ? 'true' : 'false')],
      ...Object.entries(rebuiltScatterCurves(brush, pressureOff)).map(([key, value]) => [key, 'string', cdata(value)]),
      ['Scattering/AxisX', 'string', cdata(axes.x ? 'true' : 'false')],
      ['Scattering/AxisY', 'string', cdata(axes.y ? 'true' : 'false')]
    ];
  }

  /* 从源 XML 出发做最小改写。只动这些：名字 / auto_brush 的几何 / 压力与不透明度等标量。
     资源型笔形（png_brush / gbr_brush，靠 filename 引用外部资源）不重算几何——
     `.kpp` 单文件里没有地方放那份资源，改了 scale/diameter 反而和资源对不上。 */
  function rawPresetXml(brush, opts) {
    const raw = String(brush._rawXml || '');
    if (!/<Preset\b/.test(raw)) return null;
    const skipDiameter = !!(opts && opts.skipDiameter);
    let xml = raw;
    if (brush.name) {
      xml = xml.replace(/(<Preset\b[^>]*?)(\bname=")([^"]*)(")/, function (m, head, a, _old, c) {
        return head + a + xmlEsc(brush.name) + c;
      });
    }
    const defParam = paramOf(xml, 'brush_definition');
    if (defParam) {
      // Read the nested Brush element before stripping any markup.
      const defBody = defParam.replace(/&lt;/g, '<').replace(/&quot;/g, '"');
      const geometry = brush._rawKritaGeometry;
      // The native patch retains the source sensor. Use its original
      // centre even when other controls have been edited.
      const degrees = Number.isFinite(brush.angle) ? brush.angle : 0;
      const angleRad = (geometry?.fuzzyCentre ? oppositeAngle(degrees) : degrees) * Math.PI / 180;
      function edited(key) {
        const value = brush[key];
        if (!Number.isFinite(value)) return false;
        if (!geometry || !Number.isFinite(geometry[key])) return true;
        if (key === 'spacingPct') return value !== geometry[key];
        const delta = value - geometry[key];
        // The general exporter wraps angles beyond one turn. Equivalent
        // orientations must not turn that operation into a native XML edit.
        return key === 'angle' ? Math.abs(delta - Math.round(delta / 360) * 360) > 1e-9 : Math.abs(delta) > 1e-9;
      }
      const isResource = /\btype="(png_brush|gbr_brush)"/.test(defBody) && !/<MaskGenerator\b/.test(defBody);
      // 原生单笔编辑和资源包的全局间距选项均支持 1000%，不套用重建模板的 500% 上限。
      const spacing = keepZeroSpacing(brush) ? 0 : brush.spacingPct > 0
        ? Math.max(Number.MIN_VALUE, Math.min(10, brush.spacingPct / 100)) : 0.001;
      function patchSpacing(tag) {
        if (!edited('spacingPct') || !/^<Brush\b/.test(tag)) return tag;
        const old = spacingAttr(tag, 'spacing');
        if (!old || !/^[0-9.eE+-]+$/.test(old)) return tag;
        // 单支修改同样属于手动间距；只改数值却保留自动间距，设置不会生效。
        return spacingAttr(patchAttrNum(tag, 'spacing', spacing), 'useAutoSpacing', '0');
      }
      if (isResource && brush.paintop === 'paintbrush' && edited('roundness')) {
        // Keep a native sensor when editing its strength. A dormant
        // sensor must not wake up when adding a constant ratio.
        const active = /^(true|1)$/i.test(paramText(paramOf(xml, 'PressureRatio')));
        xml = sampledRatio(xml, brush.roundness, active);
      }
      if (!isResource) {
        const pixel = brush._rawParsedFlags && brush._rawParsedFlags.pixelSize;
        const diameter = Math.max(1, Math.min(5000, (brush.sizePx || 40) / ((pixel && pixel.strength) || 1)));
        let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
        const nativeAuto = brush._rawParsedFlags && brush._rawParsedFlags.nativeAutoTip;
        ratio = Math.max(nativeAuto ? 0.01 : 0.05, Math.min(1, ratio));
        const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
        let inner = defParam;
        inner = inner.replace(/<(?:Brush|MaskGenerator)\b[^>]*>/g, function (tag) {
          let t = tag;
          if (opts?.rebuildMask && /^<MaskGenerator\b/.test(tag)) {
            // 全局倍率由资源包写端统一应用，保留原始直径避免重复缩放。
            const original = Number(spacingAttr(tag, 'diameter'));
            const size = skipDiameter && original > 0 && Number.isFinite(original) ? original : diameter;
            const mask = rebuiltMaskTag(brush, size, ratio, hardness);
            return /\/\s*>$/.test(tag) ? mask : mask.replace('/>', '>');
          }
          if (!skipDiameter && edited('sizePx') && (!pixel || pixel.sizePx !== brush.sizePx) && /<MaskGenerator\b/.test(t)) t = patchAttrNum(t, 'diameter', diameter);
          if (/<MaskGenerator\b/.test(t)) {
            if (brush.maskType && /^(circle|rect)$/.test(brush.maskType)) {
              const curType = spacingAttr(t, 'type');
              if (curType !== null && curType !== brush.maskType) t = spacingAttr(t, 'type', brush.maskType);
            }
            if (edited('hardness')) t = patchAttrNum(t, 'hfade', hardness);
            if (edited('maskVFade') || (edited('hardness') && brush.maskVFade === undefined))
              t = patchAttrNum(t, 'vfade', brush.maskVFade === undefined ? hardness : brush.maskVFade);
          }
          if (edited('roundness')) t = patchAttrNum(t, 'ratio', ratio);
          if (edited('angle')) t = patchAttrNum(t, 'angle', angleRad);
          t = patchSpacing(t);
          return t;
        });
        if (inner !== defParam) {
          xml = xml.replace(defParam, function () { return inner; });
        }
      } else if (edited('spacingPct') || edited('angle')) {
        const inner = defParam.replace(/<Brush\b[^>]*>/g, function (tag) {
          let t = tag;
          t = patchSpacing(t);
          if (edited('angle')) t = patchAttrNum(t, 'angle', angleRad);
          return t;
        });
        if (inner !== defParam) {
          xml = xml.replace(defParam, function () { return inner; });
        }
      }
    }
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const flow = Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct));
    const smudge = Math.max(0, Math.min(1, brush.smudgeOn ? (brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount) : 0));
    xml = upsertNum(xml, 'OpacityValue', opacity, 1, 3);
    xml = upsertNum(xml, 'FlowValue', flow, 1, 3);
    if (!Number.isFinite(brush._rawParsedFlags?.dormantColorRate)) xml = upsertNum(xml, 'ColorRateValue', smudge, 0, 3);
    const pressureOff = !!(opts && opts.pressureOff);
    const pressureSize = pressureOff ? false : (brush.pressureSize === undefined ? !!brush.pressure : !!brush.pressureSize);
    const pressureOpacity = pressureOff ? false : !!brush.pressureOpacity;
    const was = brush._rawParsedFlags || {};
    if (was.pixelSize) {
      xml = patchPixelPressure(xml, brush, was, 'Size', pressureSize);
    } else {
      const minSize = pressureSize ? Math.max(0.01, Math.min(1, brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio)) : 1;
      xml = upsertBool(xml, 'PressureSize', pressureSize, false, was.pressureSize);
      if (curvePairConsistent(xml, 'PressureSize', 'SizeUseCurve')) xml = upsertBool(xml, 'SizeUseCurve', pressureSize, false, was.pressureSize);
      xml = upsertNum(xml, 'SizeValue', minSize, 1, 3);
    }
    if (was.pixelOpacity) {
      xml = patchPixelPressure(xml, brush, was, 'Opacity', pressureOpacity);
    } else {
      xml = upsertBool(xml, 'PressureOpacity', pressureOpacity, false, was.pressureOpacity);
      if (curvePairConsistent(xml, 'PressureOpacity', 'OpacityUseCurve')) xml = upsertBool(xml, 'OpacityUseCurve', pressureOpacity, false, was.pressureOpacity);
    }
    if (was.pixelFlow) xml = patchPixelPressure(xml, brush, was, 'Flow', pressureOff ? false : (brush.pressureFlow ?? was.pressureFlow));
    if (brush.eraser !== undefined) {
      // Only touch eraser params when the eraser state actually changed: a native
      // eraser may carry CompositeOp=erase with EraserMode absent/false, and an
      // unrelated edit must keep its exact bytes.
      const wantE = !!brush.eraser, wasE = !!was.eraser;
      if (wantE !== wasE) {
        xml = upsertBool(xml, 'EraserMode', wantE, false, wasE);
        const comp = paramOf(xml, 'CompositeOp');
        if (wantE) xml = setParam(xml, 'CompositeOp', 'erase');
        else if (comp && /^erase$/i.test(paramText(comp))) xml = setParam(xml, 'CompositeOp', 'normal');
      }
    }
    if (brush.scatterOn !== undefined) {
      const wantOn = !!brush.scatterOn, wasOn = !!was.scatterOn;
      if (wantOn) {
        xml = upsertNum(xml, 'ScatterValue', Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)), 0, 3);
        xml = upsertBool(xml, 'PressureScatter', true, false, wasOn);
        const axes = scatterAxesFor(brush, was);
        // Real Krita keys. Fall back to forcing the axis only when the native
        // axis record is missing or the user changed the axis/gate.
        if (wantOn !== wasOn || !was.scatterAxes || axes.x !== was.scatterAxes.x) xml = setParamBool(xml, 'Scattering/AxisX', axes.x);
        if (wantOn !== wasOn || !was.scatterAxes || axes.y !== was.scatterAxes.y) xml = setParamBool(xml, 'Scattering/AxisY', axes.y);
        if ((brush.scatterCount || 1) > 1) xml = setParam(xml, 'Scatter/Count', String(Math.round(brush.scatterCount)));
      } else if (wasOn) {
        xml = upsertBool(xml, 'PressureScatter', false, false, wasOn);
      }
    }
    /* 曲线：源里已有同一组点就原样保留（put 不抖动），点集来源于 kritaCurves / pressureCurve / Procreate。 */
    for (const prefix of CURVE_PREFIXES) {
      if (was['pixel' + prefix]) continue;
      const pts = sensorPointsFor(brush, prefix);
      if (pts) xml = syncCurveFamily(xml, prefix, pts);
    }
    return xml;
  }

  // Read the primary before bundle assembly replaces a procedural dual
  // with its image. A direct KPP write still has the original pair here.
  function projectBruTransfer(item, opts) {
    if (item?.source !== 'bru' || item.kritaCurves || item.pressureCurve ||
        safePaintop(item.paintop) !== 'paintbrush') return item;
    const transfer = ir.bruLinkedTransfer(item, opts, util.brushFingerprint);
    if (!(transfer?.gain > 0)) return item;
    return {...item, pressureFlow:true, pressureOpacity:!transfer.flowOnly,
      kritaCurves:{Flow:sizeLine(1-transfer.gain)}};
  }

  // Rebuilt Size and Opacity curves also read the brush flags directly.
  // Keep non-pressure sensors and the original brush intact on direct writes.
  function presetInput(item, opts) {
    const pressureOff = opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off');
    const split = ir.separateFlowAxes(projectBruTransfer(item, opts));
    const brush = pressureOff ? { ...split, pressure:false, pressureSize:false, pressureOpacity:false, pressureFlow:false } : split;
    // Native Procreate shapeAngle is clockwise. Krita writes positive
    // angles counterclockwise. Keep the handoff in the native PC frame
    // for direct KPP, direct bundles and the application exporter alike.
    const signed = split.source === 'procreate' && split._rawArchive?.length &&
      split.tip && !split.dualOn && !split.dualSubBrush && !split.flipX && !split.flipY &&
      !split._params?.shapeAzimuth && !split._params?.shapeRoll && !split._params?.shapeRandomise &&
      safePaintop(split.paintop) === 'paintbrush' && Number.isFinite(split.angle) && split.angle &&
      opts.referenceFrame !== 'legacy' && opts.fidelity !== false && !opts.forceRebuild;
    return {brush:signed ? {...brush, angle:-split.angle} : brush, pressureOff};
  }

  /* Krita 5 preset writer: modern schema, circle/ellipse mask from brush params. */
  function writeKpp(item, opts) {
    opts = opts || {};
    const {brush, pressureOff} = presetInput(item, opts);
    /* 保真优先：源就是 .kpp 时从它的 XML 出发（只改已知字段），否则才用模板重建。
       判据与 writeBundle 一致：_rawXml 存在且没有明确要求重建。 */
    const forceRebuild = !!(opts.forceRebuild === true || brush?.forceRebuild === true);
    const lowFidelity = opts.fidelity === false || brush?.fidelity === false;
    const preserveOnForce = forceRebuild && !brush.tip && !brush.hasTexture && !brush.dualOn;
    let rawXml = brush && brush._rawXml && !lowFidelity && (!forceRebuild || preserveOnForce)
      ? rawPresetXml(brush, { pressureOff }) : null;
    if (rawXml) {
      if (opts.noTextureBake === true) rawXml = setParam(rawXml, 'Texture/Pattern/Enabled', 'false');
      if (pressureOff) rawXml = disableNativeAuxPressure(rawXml, brush);
      let tip = brush.tip || null;
      const preview = png.encode(PREVIEW, PREVIEW, makePreview(tip));
      return png.injectText(preview, { version: '2.2', preset: asciiEntities(rawXml) });
    }
    const name = esc(brush.name || 'brush');
    const diameter = Math.max(1, Math.min(4000, brush.sizePx || 40));
    const spacing = presetSpacing(brush, 0.01);
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
    const angleRad = rebuiltTipRadians(brush);
    let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
    ratio = Math.max(0.05, Math.min(1, ratio));
    const pressureSize = !pressureOff && !!brush.pressureSize;
    const pressureOpacity = !pressureOff && !!brush.pressureOpacity;
    const soft = Math.max(0, Math.min(1, 1 - hardness));

    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';

    const vfade = rebuiltMaskVFade(brush, hardness);
    const brushDef = '<Brush spacing="' + spacing + '" autoSpacingCoeff="1" angle="' + fixedNum(angleRad, 6) +
      '" BrushVersion="2" type="auto_brush" density="1" useAutoSpacing="0" randomness="0"> ' +
      '<MaskGenerator ratio="' + num(ratio, 1) + '" antialiasEdges="' + rebuiltMaskAntialiasEdges(brush) + '" spikes="' + rebuiltMaskSpikes(brush) + '" vfade="' + num(vfade, 1) +
      '" diameter="' + num(diameter, 40) + '"' + rebuiltMaskGeneratorAttrs(brush) + ' hfade="' + num(hardness, 1) + '" type="' + rebuiltMaskType(brush) + '"/> </Brush> ';

    const compositeOp = canvasCompositeOp(brush);
    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ...pixelPaintingModeRows(brush, cdata, pressureOff),
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata(compositeOp)],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(num(opacity, 1))],
      ['FlowValue', 'string', cdata(num(brush.flowPct === undefined ? 1 : brush.flowPct, 1))],
      ['ColorRateValue', 'string', cdata(num(colorRateForKritaWrite(brush), 0))],
      ...scatterRowsFor(brush, scatterAxesFor(brush, brush._rawParsedFlags), cdata, pressureOff),
      ['Scatter/Count', 'string', cdata(String(Math.max(1, Math.min(16, Math.round(brush.scatterCount || 1)))))],
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['Sharpness/softness', 'string', cdata(num(soft, 0))],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata(rebuiltSizeStrength(brush, pressureSize, 'kpp'))],
      ['requiredBrushFile', 'string', cdata('')],
      ['requiredBrushFilesList', 'string', cdata('')]
    ];
    curveRowPush(params, brush, curve, pressureOff);
    let xml = '<Preset name="' + name + '" paintopid="' + safePaintop(brush.paintop) + '"> ';
    for (const p of params) {
      xml += '<param name="' + p[0] + '" type="' + p[1] + '">' + p[2] + '</param> ';
    }
    xml += '</Preset>';

    let tip = brush.tip || null;
    xml = writePixelTipDynamics(xml, brush, pressureOff);
    const preview = png.encode(PREVIEW, PREVIEW, makePreview(tip));
    return png.injectText(preview, { version: '2.2', preset: asciiEntities(writeColorJitter(xml, brush, pressureOff)) });
  }

  function xmlEsc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function grayTip(tip) {
    if (!tip) return null;
    if (tip.data && tip.w && tip.h) return { w: tip.w, h: tip.h, data: util.tipGray8(tip) || tip.data };
    const w = tip.w, h = tip.h, rgba = tip.rgba;
    if (!w || !h || !rgba) return null;
    const gray = new Uint8Array(w * h);
    let hasAlpha = false;
    for (let i = 0; i < w * h; i++) { if (rgba[i * 4 + 3]) { hasAlpha = true; break; } }
    for (let i = 0; i < w * h; i++) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      gray[i] = hasAlpha ? a : lum;
    }
    return { w: w, h: h, data: gray };
  }

  /* 【第302轮（作者：Claude）R302-04】Procreate「压力 → 尺寸 / 不透明度」自定义曲线 → Krita 传感器曲线。
     Procreate 曲线点按原生顺序存（两端点在前），Krita 要求按 x 升序的 "x,y;x,y;"。
     只换曲线形状；像素笔刷的明确曲线优先，另给的最小直径不再叠进曲线。 */
  function procreateSensorCurveInner(brush, nativeKey) {
    const all = brush && brush.procreatePressureCurves;
    const pts = all && all[nativeKey];
    if (!Array.isArray(pts) || pts.length < 2) return null;
    const ok = pts.filter(function (p) { return Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]); })
      .map(function (p) { return [Math.max(0, Math.min(1, p[0])), Math.max(0, Math.min(1, p[1]))]; })
      .sort(function (a, b) { return a[0] - b[0]; });
    if (ok.length < 2) return null;
    const fmt = function (v) { return String(Math.round(v * 1e6) / 1e6); };
    return '<!DOCTYPE params> <params id="pressure"> <curve>' + ok.map(function (p) { return fmt(p[0]) + ',' + fmt(p[1]) + ';'; }).join('') + '</curve> </params> ';
  }
  /* 传感器曲线「六件套」写侧（第414轮）。
     原生 Krita 5 安装目录 16 个内置 preset 逐条核对（_probe/r414-krita-curve/dump_two.py）：
        <X>Sensor        string+CDATA  <!DOCTYPE params> <params id="pressure"> <curve>x,y;…</curve> </params>
        <X>UseCurve      string+CDATA  true/false
        <X>UseSameCurve  string+CDATA  true/false（曲线编辑器「使用同一曲线」勾选；与两条曲线是否真的相同无关——
                                       j)_WaterC_Basic_Lines-Wet-Pattern 的 Size/Opacity 曲线不同、两项却都是 true）
        <X>Value         string+CDATA  数值
        <X>commonCurve   string+CDATA  x,y;…（**可选**：a)_Eraser_Circle 与 b)_Basic-5_Size_default 这两个最老的
                                       内置 preset 整个文件里没有 commonCurve，所以这里也不发，免得和 Sensor 打架）
        <X>curveMode     string+CDATA  0（内置 16 个 + `_dl` 78 个里全是 0）
     没有曲线的传感器，原生写的是**空**传感器 `<params id="pressure"/>`（见 b) 的 Scatter/Ratio/Mirror…），
     不是直线——所以「没有曲线」时一个 param 都不补，保持与改动前逐字节一致。
     写侧以前只发 <X>Sensor（Flow 整族缺失、UseSameCurve/curveMode 从来没有），
     Krita 界面曲线控件读的正是这一族，缺项时曲线显示为空白。 */

  const CURVE_PREFIXES = ['Size', 'Opacity', 'Flow'];
  /* Procreate 侧没有 Flow 曲线键，所以 Flow 只能来自 Krita 源。 */
  const PROCREATE_CURVE_KEY = { Size: 'dynamicsPressureSizeCurve', Opacity: 'dynamicsPressureOpacityCurve' };

  /* 点集两种写法都收（[x,y] 与 {x,y}），一律钳到 0..1 并按 x 升序、去重。
     坐标越界直接整条拒绝：GoPaint 的 brush.pressureCurve 是 0..255 的 JSON 点集，
     和 Krita 的 0..1 归一化点同名，硬缩放等于替它猜单位。 */
  function sanitizeCurvePoints(points) {
    if (!Array.isArray(points) || points.length < 2 || points.length > 64) return null;
    const pts = [];
    for (const p of points) {
      const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
      const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
      if (!isFinite(x) || !isFinite(y)) return null;
      if (x < -1e-3 || x > 1.001 || y < -1e-3 || y > 1.001) return null;
      const point = { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
      if (Array.isArray(p) ? p[2] === 'is_corner' : p.corner === true) point.corner = true;
      pts.push(point);
    }
    pts.sort(function (a, b) { return a.x - b.x; });
    const out = [];
    for (const p of pts) {
      if (out.length && Math.abs(p.x - out[out.length - 1].x) < 1e-6) { out[out.length - 1] = p; continue; }
      out.push(p);
    }
    return out.length >= 2 ? out : null;
  }
  function curveIsLinear(pts) {
    return !!(pts && pts.length === 2 &&
      Math.abs(pts[0].x) < 1e-6 && Math.abs(pts[0].y) < 1e-6 &&
      Math.abs(pts[1].x - 1) < 1e-6 && Math.abs(pts[1].y - 1) < 1e-6);
  }
  function curvePointsText(pts) {
    const fmt = function (v) { return String(Math.round(v * 1e6) / 1e6); };
    return pts.map(function (p) {
      return fmt(p.x) + ',' + fmt(p.y) + (p.corner === true ? ',is_corner' : '') + ';';
    }).join('');
  }
  function curveSensorInner(pts, id) {
    return '<!DOCTYPE params> <params id="' + (id || 'pressure') + '"> <curve>' + curvePointsText(pts) + '</curve> </params> ';
  }
  /* 源文本里的曲线点与目标点集是否数值等价（源常写 0.413655，我们 round 到 1e-6，字符串比会误判）。 */
  function sameCurveText(text, pts) {
    const got = [];
    for (const seg of String(text || '').split(';')) {
      const ab = seg.split(',');
      if (ab.length !== 2 && !(ab.length === 3 && ab[2] === 'is_corner')) continue;
      const x = Number(ab[0]), y = Number(ab[1]);
      if (isFinite(x) && isFinite(y)) got.push({ x: x, y: y, corner: ab.length === 3 });
    }
    if (got.length !== pts.length) return false;
    for (let i = 0; i < pts.length; i++) {
      if (got[i].corner !== (pts[i].corner === true) ||
          Math.abs(got[i].x - pts[i].x) > 1e-5 || Math.abs(got[i].y - pts[i].y) > 1e-5) return false;
    }
    return true;
  }

  /* 一条传感器曲线的点集来源优先级：
       ① 该传感器自己的 Krita 原生曲线（kritaCurves.Size/Opacity/Flow）
       ② 统一模型的 pressureCurve（**仅当源不是 Krita**：Krita 源的 pressureCurve 是「Size 或 Opacity 二选一」
          的兜底值，拿它回填 Size 会把 Opacity 曲线写进 SizeSensor）
       ③ Procreate 源曲线（只有 Size/Opacity 两键） */
  function sensorPointsFor(brush, prefix) {
    if (!brush) return null;
    const kc = brush.kritaCurves;
    if (kc && kc[prefix]) {
      const p = sanitizeCurvePoints(kc[prefix]);
      if (p) return p;
    }
    // BRU f163 / GoPaint 全局曲线 / Procreate dynamicsPressureOverall 优先作为无单轴曲线时的全局回退。
    // Procreate 专用单轴曲线仍优先于全局曲线；像素画笔将下限复合进曲线 y 值。
    const key = PROCREATE_CURVE_KEY[prefix];
    if (key) {
      const all = brush.procreatePressureCurves;
      if (all && all[key]) {
        const p = sanitizeCurvePoints(all[key]);
        if (p) return p;
      }
    }
    const isGlobalCurveSource = ['bru', 'gopaint', 'procreate'].includes(brush.source);
    if (!kc && (prefix === 'Size' || (prefix === 'Opacity' && isGlobalCurveSource))) {
      const globalSrc = (Array.isArray(brush.pressureCurve) && brush.pressureCurve.length >= 2) ? brush.pressureCurve
        : (isGlobalCurveSource && Array.isArray(brush.gopaintPressureCurve) && brush.gopaintPressureCurve.length >= 2
            ? brush.gopaintPressureCurve.map(pt => ({ x: Number(pt.x) / 255, y: Number(pt.y) / 255 }))
            : (isGlobalCurveSource ? brush.procreatePressureCurves?.dynamicsPressureOverall : null));
      const pts = sanitizeCurvePoints(globalSrc);
      if (pts) {
        const linear = pts.length === 2 && Math.abs(pts[0].x) < 1e-5 && Math.abs(pts[0].y) < 1e-5 &&
          Math.abs(pts[1].x - 1) < 1e-5 && Math.abs(pts[1].y - 1) < 1e-5;
        if (!linear) {
          const min = prefix === 'Size' ? brush.minSizeRatio : brush.minOpacityRatio;
          if (isGlobalCurveSource && Number.isFinite(min) && min >= 0 && min <= 1 && safePaintop(brush.paintop) === 'paintbrush')
            return pts.map(p => ({ ...p, y: min + (1 - min) * p.y }));
          return pts;
        }
      }
    }
    return null;
  }

  function sizeLine(min) {
    return [{ x: 0, y: clamp(min, 0, 1) }, { x: 1, y: 1 }];
  }

  // 重建像素笔刷：SizeValue=1 保持满压尺寸，下限由曲线表达一次，明确曲线优先。
  function rebuiltSizeStrength(brush, pressureSize, variant) {
    if (safePaintop(brush.paintop) === 'paintbrush' || brush._rawParsedFlags?.pixelSize) return '1';
    // Retain the existing output for other, uncalibrated paint engines.
    if (variant === 'gbr') return pressureSize ? '0.200' : '1';
    if (!pressureSize) return variant === 'kpp' ? '1' : '1.000';
    return num(clamp(brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio, 0.01, 1), 0.2);
  }

  // Photoshop prVr.Mnm is the fraction of the static flow left at
  // minimum pressure. Pixel Flow uses a separate pressure sensor.
  function abrFlowFloor(brush) {
    if (brush.source !== 'abr' || brush.dynamicsControlFlow !== 2 || brush.pressureFlow === false ||
        safePaintop(brush.paintop) !== 'paintbrush') return;
    const min = brush.abrMinFlowRatio;
    if (min === undefined) return 0;
    if (Number.isFinite(min) && min >= 0 && min <= 1) return min;
  }

  function rebuildPoints(brush, prefix, pressureOff) {
    if (prefix === 'Flow' && (pressureOff || brush.pressureFlow === false)) return null;
    if (prefix === 'Flow' && ['procreate','gopaint','csp','mtd','bru'].includes(brush.source) &&
        safePaintop(brush.paintop) === 'paintbrush') {
      const flow = ir.flowResponse(brush);
      if (flow && !brush.kritaCurves?.Flow) {
        // Preserve each known control point. Smooth cubic interpolation can
        // dip below zero between two positive values on a steep knee. The
        // native corner flag gives a bounded piecewise-linear approximation.
        if ((brush.source === 'csp' || brush.source === 'mtd') && flow.points.length > 2)
          return flow.points.map((p, i, all) => i && i < all.length - 1 ? {...p,corner:true} : p);
        return flow.points;
      }
    }
    if (prefix === 'Flow' && brush.source === 'abr') {
      const floor = abrFlowFloor(brush);
      return !pressureOff && floor !== undefined ? sizeLine(floor) : null;
    }
    const pts = sensorPointsFor(brush, prefix);
    if (!pts && prefix === 'Size' && safePaintop(brush.paintop) === 'paintbrush' && brush.pressureSize) {
      return sizeLine(Number.isFinite(brush.minSizeRatio) ? brush.minSizeRatio : 0);
    }
    if (pts || prefix !== 'Opacity' || !brush.pressureOpacity) return pts;
    const min = brush.minOpacityRatio;
    return Number.isFinite(min) && min >= 0 && min <= 1 ? [{ x: 0, y: min }, { x: 1, y: 1 }] : null;
  }

  // Photoshop Shape Dynamics stores both jitter amounts in percent. An
  // inactive group can still retain nonzero sliders in the raw descriptor.
  function abrTipJitter(brush, field) {
    if (brush.source !== 'abr' || safePaintop(brush.paintop) !== 'paintbrush') return 0;
    const control = field === 'sizeJitterPct' ? brush.dynamicsControlSize : brush.dynamicsControlAngle;
    if (brush._rawPreset && control == null) return 0;
    const amount = brush[field];
    return Number.isFinite(amount) && amount > 0 && amount <= 100 ? amount / 100 : 0;
  }

  // Pixel's Fuzzy strength is a fraction of ±180 degrees. Photoshop is
  // percent-based, while the other inputs expose half-turn (0..180) or
  // full-turn (0..360) angular ranges.
  // A linked second tip can have its own frame, so don't rotate a flattened
  // pair as one mark. Preserve an explicit turn-off of either direction alias.
  function pixelTipSizeJitter(brush) {
    if (safePaintop(brush.paintop) !== 'paintbrush') return 0;
    if (brush.source === 'abr') return abrTipJitter(brush, 'sizeJitterPct');
    const amount = brush.sizeJitterPct;
    return Number.isFinite(amount) && amount > 0 && amount <= 100 ? amount / 100 : 0;
  }

  // Krita 5.3.5, Pixel. A lone Fuzzy (Dab) sensor rotates about
  // the opposite end of the tip. For a partial arc this changes every
  // stamp. Drawing Angle supplies its own centre. A full circle has
  // no preferred heading, so leave its native slider in place.
  function oppositeAngle(deg) {
    const angle = deg % 360;
    const opposite = angle < 0 ? angle + 180 : angle - 180;
    // Six decimal radians in a preset round π to 3.141593.
    return Math.abs(opposite) < .00003 ? 0 : opposite;
  }

  function rebuiltTipRadians(brush) {
    const degrees = Number.isFinite(brush.angle) ? brush.angle : 0;
    const {angle, follows} = pixelTipMotion(brush);
    const halfTurn = angle > 0 && angle < 1 && !follows && !brush.dualOn && !brush.dualSubBrush;
    return (halfTurn ? oppositeAngle(degrees) : degrees) * Math.PI / 180;
  }

  function pixelTipMotion(brush) {
    const source = brush.source;
    const single = !brush.dualOn && !brush.dualSubBrush;
    const go = single && source === 'gopaint';
    const pc = single && source === 'procreate';
    const bru = single && source === 'bru';
    const cspSingle = single && (source === 'csp' || source === 'mtd');
    const kritaSingle = single && source === 'krita';
    const imageSingle = single && source === 'image';
    // Procreate imports can reach ±360°. Saturate at Krita's ±180°
    // without dropping either the Fuzzy or the Drawing Angle sensor.
    const halfExtra = pc || (single && ['ibispaint', 'prbr', 'infpainter','mypaint'].includes(source));
    const fullTurn = single && source === 'sai2';
    const pixel = safePaintop(brush.paintop) === 'paintbrush';
    // Direct KPP and bundle entry points can bypass convert.forTarget.
    const deg = pc ? ir.procreateRotationDegrees(brush) : brush.angleJitterDeg;
    const canSpin = bru || cspSingle || kritaSingle || imageSingle || (go && brush._gopaintMappedMotion);
    const angle = fullTurn && pixel && Number.isFinite(deg) && deg > 0 && deg <= 360
      ? deg / 360
      : halfExtra && pixel && Number.isFinite(deg) && deg > 0 && deg <= 360
      ? Math.min(1, deg / 180)
      : canSpin && pixel && Number.isFinite(deg) && deg > 0 && deg <= 180
      ? deg / 180 : Math.min(1, 2 * abrTipJitter(brush, 'angleJitterDeg'));
    const direction = pc ? ir.procreateDirectionAliases(brush) : brush;
    const control = direction.dynamicsControlAngle;
    const mode = direction.bruRotationMode;
    const linkedCsp = (source === 'csp' || source === 'mtd') &&
      brush._cspStroke?.lineShapeRgba && !brush.dualOn;
    const ibisFollow = single && source === 'ibispaint' && brush.angleFollowStroke === true &&
      mode !== 0 && control !== 0;
    const follows = source === 'abr'
      ? control === 6 || (control === 7 && mode !== 0)
      : linkedCsp ? control === 6
      : ibisFollow ? true
      : (pc || go || bru || kritaSingle || imageSingle || fullTurn) && (control === 6 || (control == null && mode === 1)) &&
        (mode == null || mode === 1);
    return {angle, follows:pixel && follows && (!deg || angle > 0)};
  }

  // Photoshop's minimum roundness is independent of minimum diameter.
  // A full starting ratio avoids compounding the fixed ellipse or applying a
  // second squeeze to a composite tip. Jitter has a separate response.
  function abrRatioPoints(brush) {
    const floor = brush.minRoundnessRatio;
    if (brush.source !== 'abr' || brush.dynamicsControlRoundness !== 2 ||
        !Number.isFinite(floor) || floor < 0 || floor >= 1 || brush.roundness !== 100 ||
        brush.roundnessJitterPct || brush.dualOn || brush.dualSubBrush ||
        safePaintop(brush.paintop) !== 'paintbrush') return null;
    // Non-soft Height and Linear Height threshold the dab. Squeezing a
    // pressure-sized tip again after opacity and flow fall can erase light
    // strokes in Krita. Keep that combination at its original aspect.
    const mode = brush.hasTexture && ir?.abrTextureToKrita(brush.textureBlendMode);
    if ((mode === 14 || mode === 15) && brush.pressureSize && brush.pressureOpacity &&
        abrFlowFloor(brush) < 1) return null;
    return sizeLine(floor);
  }

  // Krita 3 defaults Texture_hair (Size) and Block_fuzzy (Rotation).
  // PressureSize/PressureRotation enable the option, not a pressure sensor.
  // Keep the original size floor and curve on a separate pressure child.
  function writePixelTipDynamics(xml, brush, pressureOff) {
    const pixel = safePaintop(brush.paintop) === 'paintbrush';
    const ratio = !pressureOff && abrRatioPoints(brush);
    const roundJit = (pixel && brush.source !== 'abr' && !brush.dualOn && !brush.dualSubBrush &&
      Number.isFinite(brush.roundnessJitterPct) && brush.roundnessJitterPct > 0 && brush.roundnessJitterPct <= 100)
      ? brush.roundnessJitterPct / 100 : 0;
    if (ratio || roundJit) {
      const fuzzyRatio = roundJit ? sizeLine(1 - roundJit) : null;
      xml = sampledRatio(xml, ratio ? 100 : (brush.roundness === undefined ? 100 : brush.roundness), true);
      xml = setParamBool(xml, 'PressureRatio', true);
      xml = setParamBool(xml, 'RatioUseCurve', true);
      xml = setParamBool(xml, 'RatioUseSameCurve', !(ratio && fuzzyRatio));
      if (ratio && fuzzyRatio) {
        xml = setParam(xml, 'RatioSensor',
          '<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="pressure"><curve>' +
          curvePointsText(ratio) + '</curve></ChildSensor><ChildSensor id="fuzzy"><curve>' +
          curvePointsText(fuzzyRatio) + '</curve></ChildSensor></params>');
      } else if (ratio) {
        xml = setParam(xml, 'RatioSensor', curveSensorInner(ratio));
      } else {
        xml = setParam(xml, 'RatioSensor', curveSensorInner(fuzzyRatio, 'fuzzy'));
      }
      xml = setParam(xml, 'RatiocommonCurve', curvePointsText(ratio || fuzzyRatio));
      xml = setParam(xml, 'RatiocurveMode', '0');
    }
    const size = pixelTipSizeJitter(brush);
    const {angle, follows} = pixelTipMotion(brush);
    const azimuth = pixel && !follows && !brush.dualOn && !brush.dualSubBrush &&
      (brush.bruRotationMode === 5 || brush.shapeAzimuth === true);
    // ABR's fixed flipX/flipY are already in the bitmap. Mirror jitter flags
    // across sources map directly to Krita's fuzzy mirror sensor.
    if (pixel && (brush.flipXJitter || brush.flipYJitter)) {
      xml = setParamBool(xml, 'PressureMirror', true);
      xml = setParamBool(xml, 'HorizontalMirrorEnabled', !!brush.flipXJitter);
      xml = setParamBool(xml, 'VerticalMirrorEnabled', !!brush.flipYJitter);
      xml = setParam(xml, 'MirrorSensor', '<!DOCTYPE params> <params id="fuzzy"/>');
      xml = setParamBool(xml, 'MirrorUseCurve', true);
      xml = setParamBool(xml, 'MirrorUseSameCurve', true);
      xml = setParam(xml, 'MirrorcommonCurve', '0,0;1,1;');
      xml = setParam(xml, 'MirrorcurveMode', '0');
      xml = setParam(xml, 'MirrorValue', '1');
    }
    const abrTiltSizeFloor = pixel && brush.source === 'abr' && brush.dynamicsControlSize === 3 &&
      Number.isFinite(brush.minSizeRatio) && brush.minSizeRatio >= 0 && brush.minSizeRatio < 1
      ? brush.minSizeRatio : null;
    if (size || abrTiltSizeFloor !== null) {
      const children = [];
      const pressure = pressureOff ? null : rebuildPoints(brush, 'Size');
      if (!pressureOff && brush.pressureSize && pressure) {
        children.push('<ChildSensor id="pressure"><curve>' + curvePointsText(pressure) + '</curve></ChildSensor>');
      }
      if (size) {
        children.push('<ChildSensor id="fuzzy"><curve>' + curvePointsText(sizeLine(1 - size)) + '</curve></ChildSensor>');
      }
      if (abrTiltSizeFloor !== null) {
        children.push('<ChildSensor id="declination"><curve>' + curvePointsText(sizeLine(abrTiltSizeFloor)) + '</curve></ChildSensor>');
      }
      const sensor = children.length > 1
        ? '<!DOCTYPE params> <params id="sensorslist">' + children.join('') + '</params>'
        : (size ? curveSensorInner(sizeLine(1 - size), 'fuzzy') : curveSensorInner(sizeLine(abrTiltSizeFloor), 'declination'));
      xml = setParam(xml, 'PressureSize', 'true');
      xml = setParam(xml, 'SizeSensor', sensor);
      xml = setParam(xml, 'SizeUseCurve', 'true');
      xml = setParam(xml, 'SizeUseSameCurve', children.length > 1 ? 'false' : 'true');
      xml = setParam(xml, 'SizecurveMode', '0');
    }
    // 非 Krita 源的不透明度随机（及画世界等无不透明度随机时的流量随机近似）与倾斜不透明度（直立 x=1 恒为 1.0）
    if (pixel && brush.source !== 'krita') {
      const abrDormantOp = brush.source === 'abr' && brush._rawPreset && brush.dynamicsControlOpacity == null && !brush.opacityJitterPct;
      const opJitPct = brush.opacityJitterPct === undefined && brush.source !== 'abr'
        ? brush.flowJitterPct : brush.opacityJitterPct;
      const opJit = !abrDormantOp && Number.isFinite(opJitPct) ? clamp(opJitPct / 100, 0, 1) : 0;
      const tiltOp = Number.isFinite(brush.tiltOpacityDyn) && brush.tiltOpacityDyn > 0
        ? Math.min(1, brush.tiltOpacityDyn)
        : (brush.dynamicsControlOpacity === 3 && Number.isFinite(brush.minOpacityRatio) && brush.minOpacityRatio >= 0 && brush.minOpacityRatio < 1
            ? Math.min(1, 1 - brush.minOpacityRatio) : 0);
      if (opJit > 0 || tiltOp > 0) {
        const opChildren = [];
        if (!pressureOff && brush.pressureOpacity) {
          const pPts = rebuildPoints(brush, 'Opacity', pressureOff) ||
            sizeLine(Number.isFinite(brush.minOpacityRatio) ? brush.minOpacityRatio : 0);
          opChildren.push('<ChildSensor id="pressure"><curve>' + curvePointsText(pPts) + '</curve></ChildSensor>');
        }
        if (opJit > 0) {
          opChildren.push('<ChildSensor id="fuzzy"><curve>' + curvePointsText(sizeLine(1 - opJit)) + '</curve></ChildSensor>');
        }
        if (tiltOp > 0) {
          opChildren.push('<ChildSensor id="declination"><curve>' + curvePointsText(sizeLine(1 - tiltOp)) + '</curve></ChildSensor>');
        }
        const opSensor = opChildren.length > 1
          ? '<!DOCTYPE params> <params id="sensorslist">' + opChildren.join('') + '</params>'
          : (opJit > 0 ? curveSensorInner(sizeLine(1 - opJit), 'fuzzy') : curveSensorInner(sizeLine(1 - tiltOp), 'declination'));
        xml = setParam(xml, 'PressureOpacity', 'true');
        xml = setParam(xml, 'OpacitySensor', opSensor);
        xml = setParam(xml, 'OpacityUseCurve', 'true');
        xml = setParam(xml, 'OpacityUseSameCurve', opChildren.length > 1 ? 'false' : 'true');
        xml = setParam(xml, 'OpacitycurveMode', '0');
      }
    }
    // KisCurveOption::rotationLikeValue adds strength-scaled Fuzzy to
    // the absolute drawing angle. RotationValue does not scale the heading.
    if (angle || follows || azimuth) {
      xml = setParam(xml, 'PressureRotation', 'true');
      const line = 'id="drawingangle" angleOffset="0" fanCornersEnabled="0" fanCornersStep="30" lockedAngleMode="0"';
      // Ascension shares RotationValue with fuzzy, unlike an absolute drawing
      // angle. Limit just the random input so the stylus still turns fully.
      const axis = follows ? line : 'id="ascension"';
      const jitter = azimuth && angle
        ? curvePointsText([{x:0, y:(1 - angle) / 2}, {x:1, y:(1 + angle) / 2}])
        : '0,0;1,1;';
      const sensor = follows || azimuth
        ? (angle
            ? '<!DOCTYPE params> <params id="sensorslist"><ChildSensor ' + axis +
              '><curve>0,0;1,1;</curve></ChildSensor><ChildSensor id="fuzzy" rotationModeEnabled="0"><curve>' +
              jitter + '</curve></ChildSensor></params>'
            : '<!DOCTYPE params> <params ' + axis + '><curve>0,0;1,1;</curve></params>')
        : curveSensorInner(sizeLine(0), 'fuzzy');
      xml = setParam(xml, 'RotationSensor', sensor);
      xml = setParam(xml, 'RotationUseCurve', 'true');
      xml = setParam(xml, 'RotationUseSameCurve', (follows || azimuth) ? 'false' : 'true');
      xml = setParam(xml, 'RotationValue', angle && !azimuth ? fixedNum(angle, 6) : '1');
    }
    return xml;
  }

  const COLOR_AXES = [
    ['h', 'colorJitterHue', 'Hue', 'Hue'],
    ['s', 'colorJitterSat', 'Saturation', 'Saturation'],
    ['v', 'colorJitterVal', 'Lightness', 'Brightness'],
    ['Mix', 'colorJitterFgBg']
  ];

  function colorJitterSensors(brush) {
    if (!brush.colorDynamicsOn || safePaintop(brush.paintop) !== 'paintbrush') return [];
    const pc = brush.source === 'procreate' && brush._params;
    const before = brush._rawNormalized || {};
    const sensors = [];
    for (const [key, field, jitter, pressure] of COLOR_AXES) {
      let amount = brush[field];
      let perTip = brush.colorPerTip !== false;
      const nativeClocks = brush._kritaColorClocks;
      if (nativeClocks && brush.colorPerTip === nativeClocks.perTip &&
          typeof nativeClocks.fields[field] === 'boolean') perTip = nativeClocks.fields[field];
      let collapsed = false;
      // Procreate 的统一 H/S/V 取了压力和随机的较大值。不能把纯压力变成随机；
      // 原来确有随机时只取该档的随机量。明确改过的统一值仍优先。
      const edited = Object.prototype.hasOwnProperty.call(before, field) && brush[field] !== before[field];
      if (pc && key === 'Mix' && !edited) {
        const stamp = Number(pc.jitterSecondary) || 0;
        const strokeRaw = Number(pc.jitterStrokeSecondary) || 0;
        const stroke = strokeRaw > 0.001
          ? (ir && typeof ir.secondaryToProcreate === 'function' ? ir.secondaryToProcreate(strokeRaw) : Math.pow(strokeRaw, 1 / 2.2))
          : 0;
        const scopeEdited = Object.prototype.hasOwnProperty.call(before, 'colorPerTip') &&
          brush.colorPerTip !== before.colorPerTip;
        if (scopeEdited) {
          // 明确修改统一频率时沿用原有覆盖行为。
          amount = perTip ? Math.max(stamp, stroke) : stroke;
        } else {
          // Krita 每个颜色选项各有传感器。双频副色只能近似时按强度选较强
          // 的原频率；平局用图章，不让无关颜色轴决定副色频率。
          collapsed = stamp > 0 && stroke > 0;
          perTip = stamp >= stroke;
          amount = perTip ? stamp : stroke;
        }
      } else if (pc && jitter && !edited && (pc['dynamicsPressure' + pressure] > 0 ||
          (key === 'v' && (pc.dynamicsJitterDarkness > 0 || pc.dynamicsJitterStrokeDarkness > 0)))) {
        amount = pc[(brush.colorPerTip === false ? 'dynamicsJitterStroke' : 'dynamicsJitter') + jitter];
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1) continue;
      sensors.push({ key, amount, perTip, collapsed });
    }
    return sensors;
  }

  function canvasCompositeOp(brush) {
    if (brush.eraser) return 'erase';
    const canon = ir && ir.CANVAS_BLEND ? ir.CANVAS_BLEND.fromBrush(brush) : undefined;
    if (!canon || canon === 'normal') return 'normal';
    return ir.CANVAS_BLEND.toKrita(canon) || 'normal';
  }

  function colorPressureSensors(brush, pressureOff) {
    if (pressureOff || brush.source === 'krita' || brush.source === 'procreate' || safePaintop(brush.paintop) !== 'paintbrush') return [];
    if (brush.colorPressureOn === false) return [];
    const rawVal = irKey => (Number.isFinite(brush[irKey]) ? clamp(brush[irKey], 0, 1) : 0);
    const abrMix = brush.source === 'abr' && brush.colorDynamicsOn !== false && brush.dynamicsControlColor === 2
      ? clamp(1 - (Number.isFinite(brush.colorMinRatio) ? brush.colorMinRatio : 0), 0, 1) : 0;
    const axes = [
      // 画世界 f111 按整圈计，Krita 的 0.5 → 1 只能正向偏移半圈。
      ['h', Math.min(1, rawVal('colorPressureHue') * (brush.source === 'bru' ? 2 : 1))],
      ['s', rawVal('colorPressureSaturation')],
      ['v', rawVal('colorPressureBrightness')],
      ['Mix', Math.max(rawVal('colorPressureSecondary'), abrMix)]
    ];
    return axes.filter(([, amt]) => amt > 0.001).map(([key, amount]) => ({ key, amount }));
  }

  // Krita 像素引擎：KisHSVOption 按 2*y-1 取有符号偏移（强度固定 1），
  // KisPlainColorSource::selectColor 的 Mix 是前景权重。按范围近似，非笔迹等效。
  // 依据 KDE/krita plugins/paintops/libpaintop/ 及 defaultpaintops/brush/KisBrushOpResources.cpp。
  function writeColorJitter(xml, brush, pressureOff) {
    const jitterMap = new Map(colorJitterSensors(brush).map(item => [item.key, item]));
    const pressMap = new Map(colorPressureSensors(brush, pressureOff).map(item => [item.key, item]));
    const keys = new Set([...jitterMap.keys(), ...pressMap.keys()]);
    for (const key of keys) {
      const jit = jitterMap.get(key);
      const prs = pressMap.get(key);
      const mix = key === 'Mix';
      if (mix) xml = setParam(xml, 'ColorSource/Type', 'plain');
      // 画世界 f114 随压力增加副色，在 Krita 应降低前景权重。
      const pressurePoints = prs && (mix
        ? (brush.source === 'bru' ? [{ x: 0, y: 1 }, { x: 1, y: 1 - prs.amount }] : sizeLine(1 - prs.amount))
        : [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 + prs.amount / 2 }]);
      xml = setParam(xml, 'Pressure' + key, 'true');
      xml = setParam(xml, key + 'UseCurve', 'true');
      xml = setParam(xml, key + 'curveMode', '0');
      xml = setParam(xml, key + 'Value', '1');
      if (jit && prs) {
        const jSensor = jit.perTip ? 'fuzzy' : 'fuzzystroke';
        // For saturation and value, Krita multiplies the pressure response
        // by the fuzzy factor. Center that product on the pressure-only
        // result. The maximum is bounded by 1. Hue uses a rotation instead.
        const scale = key === 's' || key === 'v';
        // Share the available range proportionally if both effects cannot fit.
        // Otherwise full jitter leaves both pressure endpoints stuck at 1.
        const span = scale ? jit.amount / Math.max(1, jit.amount + prs.amount) : jit.amount;
        const center = 1 - span / 2;
        const jPts = mix || scale ? sizeLine(1 - span)
          : [{ x: 0, y: (1 - jit.amount) / 2 }, { x: 1, y: (1 + jit.amount) / 2 }];
        const pPts = scale
          ? [{ x: 0, y: 0.5 / center }, { x: 1, y: Math.min(1, (0.5 + prs.amount / 2) / center) }]
          : pressurePoints;
        const combined = '<!DOCTYPE params> <params id="sensorslist"><ChildSensor id="' + jSensor + '"><curve>' +
          curvePointsText(jPts) + '</curve></ChildSensor><ChildSensor id="pressure"><curve>' +
          curvePointsText(pPts) + '</curve></ChildSensor></params>';
        xml = setParam(xml, key + 'Sensor', combined);
        xml = setParam(xml, key + 'UseSameCurve', 'false');
      } else if (jit) {
        const sensor = jit.perTip ? 'fuzzy' : 'fuzzystroke';
        const pts = [{ x: 0, y: mix ? 1 - jit.amount : (1 - jit.amount) / 2 }, { x: 1, y: mix ? 1 : (1 + jit.amount) / 2 }];
        xml = setParam(xml, key + 'Sensor', curveSensorInner(pts, sensor));
        xml = setParam(xml, key + 'UseSameCurve', 'true');
      } else {
        xml = setParam(xml, key + 'Sensor', curveSensorInner(pressurePoints, 'pressure'));
        xml = setParam(xml, key + 'UseSameCurve', 'true');
      }
    }
    return xml;
  }

  // Rebuilding the tip must not replace a Pixel Flow sensor list with
  // only its pressure child, or reactivate a disabled sensor. Keep the
  // whitelisted dynamic controls separate from the editable FlowValue.
  function nativeFlowFields(brush) {
    const was = brush._rawParsedFlags;
    if (!was || !was.pixelFlow || brush.source !== 'krita') return null;
    const active = brush.pressureFlow ?? was.pressureFlow;
    if (!brush._rawXml) return active ? null : {FlowUseCurve:'false'};
    const params = collectParams(patchPixelPressure(brush._rawXml, brush, was, 'Flow', active));
    const fields = { FlowUseCurve:'true', FlowUseSameCurve:'true' };
    for (const key of ['FlowSensor', 'FlowUseCurve', 'FlowUseSameCurve', 'FlowcurveMode',
                       'FlowcommonCurve', 'CustomFlow', 'CurveFlow', 'PressureFlow']) {
      if (params[key]) fields[key] = params[key].raw;
    }
    return fields;
  }

  function defaultFlowEnabled(brush, pressureOff) {
    if (pressureOff) return false;
    if (brush.pressureFlow !== undefined) return brush.pressureFlow === true;
    if ((brush.source === 'prbr' || brush.source === 'infpainter') &&
        brush._rawPrbrProps?.['dynamics-properties']?.['pressure - effects flow'] === true) return true;
    // A stale GoPaint switch or invalid Photoshop minimum is not a
    // request for the default full-strength pressure curve.
    if (brush.source === 'gopaint' && brush.gopaintPropBase?.dynamicsControlFlow === 2)
      return !!ir.flowResponse(brush);
    if (brush.source === 'abr') return abrFlowFloor(brush) !== undefined;
    return brush.dynamicsControlFlow === 2;
  }

  /* 模板用：某条传感器的完整曲线族。
     `legacyFallback` 是改动前模板里那一行 Sensor 的 CDATA 兜底（直线）。传了它就意味着
     「这条传感器原来恒定发一行 Sensor」；OpacityUseCurve 必须跟随实际开关。 */
  function curveFamilyRows(brush, prefix, legacyFallback, pressureOff) {
    const flow = prefix === 'Flow' && nativeFlowFields(brush);
    if (flow) return Object.entries(flow).map(([key, value]) => [key, 'string', '<![CDATA[' + value + ']]>']);
    const pts = rebuildPoints(brush, prefix, pressureOff);
    if (!pts && !legacyFallback) {
      // In the Pixel engine Flow is always checked. Without an explicit
      // UseCurve flag Krita applies its default pressure sensor, even if
      // the foreign source only supplied a fixed amount (KisKritaSensorPack).
      if (prefix === 'Flow' && safePaintop(brush.paintop) === 'paintbrush' &&
          (brush.source !== 'krita' || pressureOff)) {
        const enabled = defaultFlowEnabled(brush, pressureOff);
        return [['FlowUseCurve', 'string', '<![CDATA[' + enabled + ']]>']];
      }
      return [];
    }
    const enabled = prefix === 'Size' && safePaintop(brush.paintop) === 'paintbrush' ? !!brush.pressureSize :
      prefix !== 'Opacity' || !!brush.pressureOpacity;
    return [
      [prefix + 'Sensor', 'string', pts ? '<![CDATA[' + curveSensorInner(pts) + ']]>' : legacyFallback],
      [prefix + 'UseCurve', 'string', '<![CDATA[' + enabled + ']]>'],
      [prefix + 'UseSameCurve', 'string', '<![CDATA[true]]>'],
      [prefix + 'curveMode', 'string', '<![CDATA[0]]>']
    ];
  }

  /* 模板收尾：Size/Opacity 保留直线兜底；Flow 有源曲线走独立路径，
     无源像素笔刷也须明确静态或动态，不能借 Krita 的隐式默认压感。 */
  function curveRowPush(params, brush, legacyFallback, pressureOff) {
    const push = function (rows) { for (const r of rows) params.push(r); };
    push(curveFamilyRows(brush, 'Size', legacyFallback));
    push(curveFamilyRows(brush, 'Opacity', legacyFallback));
    push(curveFamilyRows(brush, 'Flow', null, pressureOff));
  }

  function sensorCurveCdata(brush, nativeKey, fallback) {    /* 先查统一来源（kritaCurves / pressureCurve / procreate），再退回旧的 Procreate 单键查找 */
    const prefix = nativeKey === 'dynamicsPressureOpacityCurve' ? 'Opacity'
      : (nativeKey === 'dynamicsPressureFlowCurve' ? 'Flow' : 'Size');
    const pts = sensorPointsFor(brush, prefix);
    if (pts) return '<![CDATA[' + curveSensorInner(pts) + ']]>';
    const inner = procreateSensorCurveInner(brush, nativeKey);
    return inner ? '<![CDATA[' + inner + ']]>' : fallback;
  }

  /* Preset XML using a procedural circle/ellipse mask (no external resource). */
  function rebuiltMaskTag(brush, diameter, ratio, hardness) {
    const vfade = rebuiltMaskVFade(brush, hardness);
    return '<MaskGenerator ratio="' + fixedNum(ratio, 3) + '" antialiasEdges="' + rebuiltMaskAntialiasEdges(brush) + '" spikes="' + rebuiltMaskSpikes(brush) + '" vfade="' + fixedNum(vfade, 3) +
      '" diameter="' + fixedNum(diameter, 3) + '"' + rebuiltMaskGeneratorAttrs(brush) + ' hfade="' + fixedNum(hardness, 3) + '" type="' + rebuiltMaskType(brush) + '"/>';
  }

  function circlePresetXml(brush, pressureOff) {
    const diameter = Math.max(1, Math.min(4000, brush.sizePx || 40));
    const spacing = presetSpacing(brush, 0.01);
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
    const angleRad = fixedNum(rebuiltTipRadians(brush), 6);
    let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
    ratio = Math.max(0.05, Math.min(1, ratio));
    const pressureSize = !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';
    const brushDef = '<Brush spacing="' + spacing + '" autoSpacingCoeff="1" angle="' + angleRad +
      '" BrushVersion="2" type="auto_brush" density="1" useAutoSpacing="0" randomness="0"> ' +
      rebuiltMaskTag(brush, diameter, ratio, hardness) + ' </Brush> ';
    const compositeOp = canvasCompositeOp(brush);
    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ...pixelPaintingModeRows(brush, cdata, pressureOff),
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata(compositeOp)],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(fixedNum(opacity, 3))],
      ['FlowValue', 'string', cdata(fixedNum(Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)), 3))],
      ['ColorRateValue', 'string', cdata(fixedNum(colorRateForKritaWrite(brush), 3))],
      ...scatterRowsFor(brush, scatterAxesFor(brush, brush._rawParsedFlags), cdata, pressureOff),
      ['Scatter/Count', 'string', cdata(String(Math.max(1, Math.min(16, Math.round(brush.scatterCount || 1)))))],
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata(rebuiltSizeStrength(brush, pressureSize))],
      ['requiredBrushFile', 'string', cdata('')],
      ['requiredBrushFilesList', 'string', cdata('')]
    ];
    curveRowPush(params, brush, curve, pressureOff);
    let xml = '<Preset name="' + xmlEsc(brush.name || 'brush') + '" paintopid="' + safePaintop(brush.paintop) + '"> ';
    for (const p of params) xml += '<param name="' + p[0] + '" type="' + p[1] + '">' + p[2] + '</param> ';
    xml += '</Preset>';
    return asciiEntities(writeColorJitter(xml, brush, pressureOff));
  }

  /* Preset XML for a bundle preset that references an image-brush resource. */
  function bundlePresetXml(brush, gbrName) {
    const spacing = presetSpacing(brush, 0.005);
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const angleRad = fixedNum(rebuiltTipRadians(brush), 6);
    const pressureSize = !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';
    const brushDef = '<Brush type="gbr_brush" BrushVersion="2" ColorAsMask="1" spacing="' + spacing +
      '" BrightnessAdjustment="0" AdjustmentMidPoint="127" useAutoSpacing="0" filename="' + xmlEsc(gbrName) +
      '" angle="' + angleRad + '" scale="1" brushApplication="0" ContrastAdjustment="0" autoSpacingCoeff="1"/>';
    const compositeOp = canvasCompositeOp(brush);
    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata(compositeOp)],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(fixedNum(opacity, 3))],
      ['FlowValue', 'string', cdata(fixedNum(Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)), 3))],
      ...scatterRowsFor(brush, scatterAxesFor(brush, brush._rawParsedFlags), cdata),
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata(rebuiltSizeStrength(brush, pressureSize, 'gbr'))],
      ['requiredBrushFile', 'string', cdata(gbrName)],
      ['requiredBrushFilesList', 'string', cdata(gbrName)]
    ];
    curveRowPush(params, brush, curve);
    let xml = '<Preset name="' + xmlEsc(brush.name || 'brush') + '" paintopid="' + safePaintop(brush.paintop) + '"> ';
    for (const p of params) xml += '<param name="' + p[0] + '" type="' + p[1] + '">' + p[2] + '</param> ';
    xml += '</Preset>';
    return asciiEntities(writeColorJitter(xml, brush));
  }


  /* PNG brush tip: Krita supports png_brush presets that reference a PNG resource. */
  function rebuiltSampledColorSmudge(brush) {
    if (brush.source !== 'krita' || brush.paintop !== 'colorsmudge' || brush.hasTexture) return null;
    const refs = brush._rawKritaTips;
    if (!refs?.main?.bytes || refs.embedded || refs.maskName || !/\.(?:png|gbr)$/i.test(refs.mainName)) return null;
    const raw = brush._rawXml || '';
    const root = /<Preset\b([^>]*)>/.exec(raw)?.[1] || '';
    const embedded = spacingAttr(root, 'embedded_resources');
    if (spacingAttr(root, 'paintopid') !== 'colorsmudge' || spacingAttr(root, 'name') === null ||
        (embedded !== null && embedded.trim() !== '0')) return null;
    const params = collectParams(raw);
    if (params.paintop?.text !== 'colorsmudge' ||
        /^(true|1)$/i.test(params['Texture/Pattern/Enabled']?.text || '') ||
        /^(true|1)$/i.test(params['MaskingBrush/Enabled']?.text || '')) return null;
    const def = parseBrushDefinition(params.brush_definition?.raw);
    if (!/^(png_brush|gbr_brush)$/.test(def?.brushType || '')) return null;
    const list = (params.requiredBrushFilesList?.text || '').split(/[,;]/).map(s => s.trim()).filter(Boolean);
    const main = params.requiredBrushFile?.text;
    if ((main && main !== refs.mainName) || list.some(file => file !== refs.mainName)) return null;
    return raw;
  }

  /* Nearest-neighbour resize: keeps hard, jagged tip edges (bilinear
     resampling is what made the pencil look smooth in Krita). */
  function nearestResize(tip, n) {
    const { w, h, data } = tip;
    const out = new Uint8Array(n * n);
    for (let y = 0; y < n; y++) {
      const sy = Math.min(h - 1, Math.floor(y * h / n));
      for (let x = 0; x < n; x++) {
        const sx = Math.min(w - 1, Math.floor(x * w / n));
        out[y * n + x] = data[sy * w + sx];
      }
    }
    return { w: n, h: n, data: out };
  }

  // Source speckles and low-alpha fibres may be intentional. Preserve them,
  // along with the source canvas and offset; do not guess which pixels are dirt.
  function prepareTipMask(tip) {
    return {w:tip.w,h:tip.h,data:new Uint8Array(tip.data)};
  }

  function pngTipPng(tip) {
    // Native AlphaMask applies inverse luminance as well as alpha: white RGB
    // produces no ink. Keep coverage in alpha and use black RGB (MASK3 native
    // import/stroke verified). Do not infer this from our alpha-only reader.
    const w = tip.w, h = tip.h;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 0; rgba[i * 4 + 1] = 0; rgba[i * 4 + 2] = 0;
      rgba[i * 4 + 3] = tip.data[i];
    }
    return png.encode(w, h, rgba);
  }

  function loadPresetTemplate() {
    if (pngPresetXml.tpl) return pngPresetXml.tpl;
    const xml = isNode ? require('./kritaPresetTemplate.js') : root.BC.kritaPresetTemplate;
    pngPresetXml.tpl = xml;
    return xml;
  }

  function loadPencilTemplate() {
    if (loadPencilTemplate.tpl) return loadPencilTemplate.tpl;
    const xml = isNode ? require('./kritaPresetTemplatePencil.js') : root.BC.kritaPresetTemplatePencil;
    loadPencilTemplate.tpl = xml;
    return xml;
  }

  function setParam(xml, name, value, type) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp('<param\\b[^>]*name="' + esc + '"[^>]*>[\\s\\S]*?</param>');
    const repl = '<param type="' + (type || 'string') + '" name="' + name + '"><![CDATA[' + value + ']]></param>';
    /* 第189轮：替换串里带的是用户数据（CDATA 内容），String.replace 会把 $&、$'、$`、$1
       当特殊模式解释，直接把 XML 写坏（x$&y → name="xname="Basic_circle"amp;y"）。
       一律用函数式替换：替换串按字面量处理，不再经过 $ 模式解析。 */
    if (re.test(xml)) return xml.replace(re, function () { return repl; });
    return xml.replace('</Preset>', function () { return repl + '</Preset>'; });
  }

  // Pixel paintop passes Ratio directly to KisDabShape.scaleY().
  // PressureRatio enables the option, RatioUseCurve controls its sensors.
  function sampledRatio(xml, percent, keepCurve) {
    if (!Number.isFinite(percent)) return xml;
    const ratio = clamp(percent / 100, 0.05, 1);
    if (!keepCurve && ratio === 1 && !paramOf(xml, 'PressureRatio')) return xml;
    xml = setParamBool(xml, 'PressureRatio', keepCurve || ratio !== 1);
    if (!keepCurve) xml = setParamBool(xml, 'RatioUseCurve', false);
    return setParamNum(xml, 'RatioValue', ratio, 8);
  }

  /* Clone a real Krita png_brush preset and swap tip file / scale / spacing / opacity. */
  function pngPresetXml(brush, tipName, tipWidth, tipHeight, pressureOff, preserveSmudge, opts) {
    const smudge = preserveSmudge ? rebuiltSampledColorSmudge(brush) : null;
    const tpl = smudge || loadPresetTemplate();
    const spacing = presetSpacing(brush, 0.005);
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const angleRad = fixedNum(rebuiltTipRadians(brush), 6);
    const tipSide = Math.max(1, tipWidth || 200, tipHeight || tipWidth || 200);
    const size = isFinite(brush.sizePx) && brush.sizePx > 0 ? brush.sizePx : 40;
    const scale = size / tipSide;
    const def = '<Brush type="png_brush" brushApplication="0" ColorAsMask="1" BrushVersion="2" filename="' + tipName + '" scale="' + scale +
      '" spacing="' + spacing + '" angle="' + angleRad + '" useAutoSpacing="0"/>';
    /* 第189轮：笔刷名直接当替换串时，$ 模式会被解释（x$&y 把匹配到的 name="…" 又插回来，
       Preset XML 直接断掉）。函数式替换，名字永远按字面量写入。 */
    const name = xmlEsc(brush.name || 'brush');
    let xml = smudge
      ? tpl.replace(/<Preset\b[^>]*>/, tag => spacingAttr(tag, 'name', name.replace(/'/g, '&apos;')))
      : tpl.replace(/name="[^"]*"/, () => 'name="' + name + '"');
    xml = setParam(xml, 'brush_definition', def);
    xml = setParam(xml, 'requiredBrushFile', tipName);
    xml = setParam(xml, 'requiredBrushFilesList', tipName);
    if (smudge) {
      // Keep the native engine options; compatibility still regenerates the PNG tip.
      if (!!brush.eraser !== !!brush._rawParsedFlags?.eraser) {
        xml = setParamBool(xml, 'EraserMode', !!brush.eraser);
        const current = paramText(paramOf(xml, 'CompositeOp'));
        if (brush.eraser || current === 'erase') xml = setParam(xml, 'CompositeOp', brush.eraser ? 'erase' : 'normal');
      }
      xml = upsertNum(xml, 'OpacityValue', opacity, 1, 3);
      xml = upsertNum(xml, 'FlowValue', Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)), 1, 3);
      xml = upsertNum(xml, 'ColorRateValue', colorRateForKritaWrite(brush), 0, 3);
      return asciiEntities(xml);
    }
    xml = sampledRatio(xml, brush.roundness, false);
    const mode = rebuiltPixelPaintingMode(brush, pressureOff);
    if (mode !== undefined) xml = setParamNum(xml, 'PaintOpAction', Number(mode), 0);
    const airbrush = brush.source === 'krita' && brush.paintop === 'paintbrush' && brush._rawParsedFlags?.pixelAirbrushTiming;
    if (airbrush) {
      xml = setParamBool(xml, 'PaintOpSettings/isAirbrushing', true);
      xml = setParam(xml, 'PaintOpSettings/rate', airbrush);
    }
    xml = setParam(xml, 'EraserMode', brush.eraser ? 'true' : 'false');
    xml = setParam(xml, 'CompositeOp', canvasCompositeOp(brush));
    xml = setParam(xml, 'OpacityValue', fixedNum(opacity, 3));
    xml = setParam(xml, 'FlowValue', fixedNum(Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)), 3));
    const pressureSize=brush.pressureSize===undefined?!!brush.pressure:!!brush.pressureSize;
    const pressureOpacity=!!brush.pressureOpacity;
    xml = setParam(xml,'PressureSize',String(pressureSize));
    xml = setParam(xml,'SizeUseCurve',String(pressureSize));
    xml = setParam(xml,'SizeValue',rebuiltSizeStrength(brush, pressureSize));
    xml = setParam(xml,'PressureOpacity',String(pressureOpacity));
    xml = setParam(xml,'OpacityUseCurve',String(pressureOpacity));
    /* 【第302轮（作者：Claude）R302-04】模板自带的 SizeSensor 曲线（0,0.49;1,1）换成源 Procreate 曲线 */
    const sizeCurve = pressureSize ? procreateSensorCurveInner(brush, 'dynamicsPressureSizeCurve') : null;
    if (sizeCurve) xml = setParam(xml, 'SizeSensor', sizeCurve);
    const opacityCurve = pressureOpacity ? procreateSensorCurveInner(brush, 'dynamicsPressureOpacityCurve') : null;
    if (opacityCurve) xml = setParam(xml, 'OpacitySensor', opacityCurve);
    /* 第414轮：曲线族补齐。模板文件里本来只有 Size/Opacity 的 Sensor+UseCurve，
       UseSameCurve / curveMode / Flow 整族都缺，Krita 界面曲线控件读这一族。
       点集来源统一走 sensorPointsFor（kritaCurves → pressureCurve → Procreate 曲线）。 */
    for (const prefix of CURVE_PREFIXES) {
      const flow = prefix === 'Flow' && nativeFlowFields(brush);
      if (flow) {
        for (const [key, value] of Object.entries(flow)) xml = setParam(xml, key, value);
        continue;
      }
      const pts = rebuildPoints(brush, prefix, pressureOff);
      if (!pts) {
        if (prefix === 'Flow' && !smudge && safePaintop(brush.paintop) === 'paintbrush' &&
            (brush.source !== 'krita' || pressureOff || brush.pressureFlow === false))
          xml = setParam(xml, 'FlowUseCurve', String(defaultFlowEnabled(brush, pressureOff)));
        continue;
      }
      xml = setParam(xml, prefix + 'Sensor', curveSensorInner(pts));
      xml = setParam(xml, prefix + 'UseCurve', prefix === 'Size' ? String(pressureSize) : prefix === 'Opacity' ? String(pressureOpacity) : 'true');
      xml = setParam(xml, prefix + 'UseSameCurve', 'true');
      xml = setParam(xml, prefix + 'curveMode', '0');
    }
    xml = setParam(xml,'ColorRateValue',fixedNum(colorRateForKritaWrite(brush), 3));
    for (const [key, value] of Object.entries(rebuiltScatterCurves(brush, pressureOff))) xml = setParam(xml, key, value);
    if (brush.scatterOn !== undefined) {
      const axes = scatterAxesFor(brush, brush._rawParsedFlags);
      const amount = brush._kritaMask?.primaryScatter ?? brush.scatterPct;
      xml = setParam(xml, 'ScatterValue', fixedNum(Math.max(0, Math.min(10, (brush.scatterOn ? (amount || 0) : 0) / 100)),
        brush._kritaMask?.primaryScatter !== undefined ? 6 : 3));
      xml = setParam(xml, 'PressureScatter', brush.scatterOn ? 'true' : 'false');
      if (brush.scatterOn) {
        xml = setParam(xml, 'Scattering/AxisX', axes.x ? 'true' : 'false');
        xml = setParam(xml, 'Scattering/AxisY', axes.y ? 'true' : 'false');
      }
      if ((brush.scatterCount || 1) > 1) xml = setParam(xml, 'Scatter/Count', String(Math.round(brush.scatterCount)));
    }
    return asciiEntities(writeColorJitter(xml, brush, pressureOff));
  }

  function writeBundlePattern(xml, brush, patternName, patternBytes, opts, grainPlan) {
    xml = setParam(xml, 'Texture/Pattern/Enabled', patternName ? 'true' : 'false');
    if (patternName) {
      // Native Krita KPP stores a base64 image inside a serialized QByteArray
      // (another base64 layer), plus a QByteArray containing the base64 MD5.
      const digest = Uint8Array.from(util.md5(patternBytes).match(/../g), function (h) { return parseInt(h, 16); });
      xml = setParam(xml, 'Texture/Pattern/Name', patternName.replace(/\.png$/i, ''));
      xml = setParam(xml, 'Texture/Pattern/PatternFileName', patternName);
      xml = setParam(xml, 'Texture/Pattern/Pattern', bytesToB64(util.utf8Encode(bytesToB64(patternBytes))), 'bytearray');
      xml = setParam(xml, 'Texture/Pattern/PatternMD5', bytesToB64(util.utf8Encode(bytesToB64(digest))), 'bytearray');
      xml = setParam(xml, 'Texture/Pattern/Scale', fixedNum((brush.textureScale === undefined ? 1 : brush.textureScale), 3));
      const strength = grainPlan?.strength ?? (brush.textureDepth === undefined ? 0.5 : brush.textureDepth);
      xml = setParam(xml, 'Texture/Strength/Value', fixedNum(Math.max(0, Math.min(1, strength)), 3));
      xml = setParam(xml, 'Texture/Strength/UseCurve', 'false');
      // A generic bitmap can specify an amount too. An unchecked option
      // ignores that value in Krita. Keep native effects and ABR blend
      // mappings on their own paths, including unsupported native modes.
      const staticPaper = brush.source !== 'krita' && brush.source !== 'abr' &&
        Number.isFinite(brush.textureDepth) && opts?.fidelity !== false;
      const mapped = staticPaper ? (grainPlan?.mode ?? ir?.textureModeToKrita(brush) ?? 0) : abrTexture(brush, opts);
      // At zero strength Overlay still hardens soft edges and non-soft Height
      // can suppress the entire nib. Soft Multiply preserves the original alpha.
      const mode = brush.textureDepth === 0 && (mapped === 5 || mapped === 14 || mapped === 15) ? 0 : mapped;
      if (mode !== undefined) {
        // Krita 5.3: the unchecked strength option ignores Value and runs
        // at 100%. UseCurve, independently, keeps the amount static.
        xml = setParam(xml, 'PressureTexture/Strength/', 'true');
        // KisMaskingBrushCompositeOp soft texturing attenuates the pattern.
        // Non-soft Multiply scales the whole dab by the texture strength.
        xml = setParam(xml, 'Texture/Pattern/TexturingMode', String(mode));
        // Krita 5.3 manual, Texture > Soft Texturing: Photoshop Height
        // and Linear Height use the non-soft strength calculation.
        xml = setParam(xml, 'Texture/Pattern/UseSoftTexturing', String(mode !== 14 && mode !== 15));
      }
      // The image already includes explicit inversion.
      const tone = grainPlan?.tone ?? patternTone(brush, opts);
      xml = setParam(xml, 'Texture/Pattern/Invert', 'false');
      xml = setParam(xml, 'Texture/Pattern/Brightness', String(tone.b));
      xml = setParam(xml, 'Texture/Pattern/Contrast', String(tone.c));
      if (brush.textureOffsetJitter || (brush.bruTexRandOffsetPct || 0) > 0) {
        xml = setParam(xml, 'Texture/Pattern/isRandomOffsetX', 'true');
        xml = setParam(xml, 'Texture/Pattern/isRandomOffsetY', 'true');
      }
    }
    return xml;
  }

  function patternTone(brush, opts) {
    const b = brush.textureBrightness, c = brush.textureContrast;
    const neutral = {b:0, c:1};
    if (!['abr','krita','brush','procreate','sut','csp'].includes(brush.source) ||
        (abrTexture(brush, opts) ?? 0) !== 0) return neutral;
    const offset = Number.isFinite(b) ? b / 100 : 0;
    const gain = Number.isFinite(c) ? 1 + c / 100 : 1;
    // A constant non-midgray pattern or a slider outside the native
    // range cannot be represented by these two controls. Bake it once.
    if (gain < 0 || gain > 3 || Math.abs(offset) > gain)
      return {...neutral, bake:g => clamp(Math.round(127.5 + offset * 255 + (g - 127.5) * gain), 0, 255)};
    return {b:gain ? -offset / gain : 0, c:gain};
  }

  function makePatternPng(texture) {
    const rgba = new Uint8Array(texture.w * texture.h * 4);
    for (let i = 0; i < texture.w * texture.h; i++) {
      const v = texture.gray[i], o = i * 4;
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
    }
    return png.encode(texture.w, texture.h, rgba);
  }

  function writePixelMask(xml, brush, mainName, maskName, mask) {
    const d = brush.dualBrush, tip = brush.dualTip;
    const scale = d.diameter / Math.max(tip.w, tip.h);
    const angleRad = fixedNum((Number.isFinite(d.angle) ? d.angle : 0) * Math.PI / 180, 6);
    const def = '<Brush type="png_brush" brushApplication="0" ColorAsMask="1" BrushVersion="2" filename="' +
      maskName + '" scale="' + scale + '" spacing="' + mask.spacing / 100 + '" angle="' + angleRad + '" useAutoSpacing="0"/>';
    xml = setParam(xml, 'PaintOpAction', '2');
    xml = setParam(xml, 'requiredBrushFilesList', mainName ? mainName + ';' + maskName : maskName);
    xml = setParamBool(xml, 'MaskingBrush/Enabled', true);
    xml = setParamBool(xml, 'MaskingBrush/UseMasterSize', true);
    xml = setParam(xml, 'MaskingBrush/MasterSizeCoeff', String(mask.ratio));
    xml = setParam(xml, 'MaskingBrush/MaskingCompositeOp', mask.op);
    const fields = {brush_definition:def, requiredBrushFile:maskName, requiredBrushFilesList:maskName,
      FlowValue:1, OpacityValue:1, FlowUseCurve:false, OpacityUseCurve:false,
      PressureSize:false, SizeUseCurve:false, PressureRatio:false, PressureRotation:false, PressureMirror:false,
      PressureScatter:mask.scatter > 0, ScatterUseCurve:false, ScatterValue:mask.scatter / 100,
      'Scattering/AxisX':!mask.scatter || !!d.bothAxes, 'Scattering/AxisY':!!mask.scatter || !!d.bothAxes};
    if (d.roundness !== 100) Object.assign(fields,{PressureRatio:true, RatioUseCurve:false, RatioValue:d.roundness / 100});
    if (d.flip) Object.assign(fields,{PressureMirror:true, HorizontalMirrorEnabled:true, VerticalMirrorEnabled:false,
      MirrorSensor:'<!DOCTYPE params> <params id="fuzzy"/>', MirrorUseCurve:true, MirrorUseSameCurve:true,
      MirrorcommonCurve:'0,0;1,1;', MirrorcurveMode:0, MirrorValue:1});
    for (const [key, value] of Object.entries(fields)) xml = setParam(xml, MASK_PREFIX + key, String(value));
    return xml;
  }

  function presetPreviewPng(tip) {
    return png.encode(PREVIEW, PREVIEW, makePreview(tip));
  }

  // File ownership is per source bundle, not per basename. Reserve broken
  // references too so a second preset cannot silently supply a missing tip.
  function nativeTipWriter(list, files, manifest, warnings) {
    const claims = new Map(), used = new Set(), written = new Map();
    const idOf = file => file && file.bytes ? file.md5 + ':' + file.bytes.length + ':' + file.kind : null;
    const baseOf = name => name.split('/').pop().toLowerCase();
    for (const brush of list) {
      const refs = brush._rawKritaTips;
      if (!refs) continue;
      for (const role of ['main', 'mask']) {
        const name = refs[role + 'Name'];
        if (!name) continue;
        const key = baseOf(name), id = idOf(refs[role]);
        claims.set(key, claims.has(key) && claims.get(key) !== id ? null : id);
      }
    }
    let total = 0;
    function store(file, original) {
      const id = idOf(file), key = baseOf(original);
      const saved = written.get(id);
      if (saved && (saved.data === file.bytes || saved.data.every((x,i) => x === file.bytes[i]))) return saved.name;
      if (total + file.bytes.length > MAX_SAVED_TIPS) return '';
      const safe = /^[a-z0-9_][a-z0-9_ .()-]{0,150}\.(png|gbr|gih)$/i.test(original) &&
        util.fileBase(original) === original && !/^bc_mask3_/i.test(original);
      let name = original;
      if (!safe || claims.get(key) !== id || used.has(key)) {
        const stem = 'bc_native_' + file.md5;
        let index = 0;
        do { name = stem + (index ? '_' + index : '') + '.' + file.kind; index++; }
        while (used.has(name) || (claims.has(name) && claims.get(name) !== id));
      }
      const path = 'brushes/' + name;
      total += file.bytes.length;
      used.add(name.toLowerCase());
      written.set(id, {name, data:file.bytes});
      files.push({name:path, data:file.bytes});
      manifest.push({path, type:'brushes', md5:file.md5});
      return name;
    }
    return function resolve(brush, xml, generated) {
      const refs = brush._rawKritaTips, params = collectParams(xml);
      const main = tipReference(params, ''), mask = tipReference(params, MASK_PREFIX);
      const changed = !!brush.tip && (!refs || refs.tipState !== util.brushFingerprint({tip:brush.tip}));
      function use(role, current) {
        if (!current) return '';
        const file = refs && current === refs[role + 'Name'] ? refs[role] : null;
        const name = file && file.bytes && store(file, current);
        if (!name && !(role === 'mask' && refs && !refs.maskOn) && !(role === 'main' && refs && refs.embedded)) {
          const issue = !file ? '无对应原图' : file.issue || '超出整包保留上限';
          const label = role === 'mask' ? '蒙版笔尖' : '主笔尖';
          warnings.push((brush.name || '未命名') + '：' + label + '「' + current + '」' + issue +
            '，保留原引用，请在 Krita 中补齐资源。');
        }
        return name || '';
      }
      let mainOut = '';
      if (changed && main) {
        const data = pngTipPng(prepareTipMask(grayTip(brush.tip)));
        mainOut = generated;
        while (claims.has(mainOut.toLowerCase()) || used.has(mainOut.toLowerCase())) mainOut = '_' + mainOut;
        used.add(mainOut.toLowerCase());
        files.push({name:'brushes/' + mainOut, data});
        manifest.push({path:'brushes/' + mainOut, type:'brushes', md5:util.md5(data)});
      } else mainOut = use('main', main);
      const maskOut = use('mask', mask);
      return patchTipNames(xml, params, main, mask, mainOut, maskOut, changed);
    };
  }

  // Never substitute names in arbitrary XML. The main list can include
  // both roles, whereas the masking prefix only owns the secondary list.
  function patchTipNames(xml, params, main, mask, mainOut, maskOut, changed) {
    if (!mainOut && !maskOut) return xml;
    for (const prefix of ['', MASK_PREFIX]) {
      if (prefix && !maskOut) continue;
      const original = prefix ? mask : main;
      const next = prefix ? maskOut : mainOut;
      const def = prefix + 'brush_definition';
      const single = prefix + 'requiredBrushFile';
      if (next) {
        if (params[def] && (next !== original || (!prefix && changed))) {
          const raw = params[def].raw.replace(/<Brush\b[^>]*>/, tag => {
            let updated = tag.replace(/\bfilename="[^"]*"/, () => 'filename="' + next + '"');
            if (!prefix && changed) updated = updated.replace(/\btype="gbr_brush"/, 'type="png_brush"');
            return updated;
          });
          xml = setParam(xml, def, raw);
        }
        if (!params[single] || params[single].text !== next) xml = setParam(xml, single, next);
      }
      const listKey = prefix + 'requiredBrushFilesList';
      const old = params[listKey] && params[listKey].text;
      if (!old && !next) continue;
      const tokens = (old || '').split(/[,;]/).map(x => x.trim()).filter(Boolean);
      const names = tokens.map(name => {
        if (!prefix && mainOut && name === main) return mainOut;
        if (maskOut && name === mask) return maskOut;
        return name;
      });
      if (next && !names.includes(next)) names.unshift(next);
      if (!prefix && maskOut && !names.includes(maskOut)) names.push(maskOut);
      if (names.length !== tokens.length || names.some((x, i) => x !== tokens[i])) {
        xml = setParam(xml, listKey, names.join(';'));
      }
    }
    return xml;
  }

  /* Krita resource bundle (.bundle) containing brush tips (GBR) + presets. */
  function writeBundle(brushList, opts) {
    opts = opts || {};
    const zip = isNode ? require('./zip.js') : root.BC.zip;
    const list = brushList || [];
    const files = [];
    const manifest = [];
    const warnings = [];
    const seen = {};
    const writeTips = nativeTipWriter(list, files, manifest, warnings);
    let bundleIndex = 0;
    function unique(base, ext) {
      let n = base || 'brush';
      n = n.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'brush';
      let name = n + ext, i = 2;
      while (seen[name.toLowerCase()]) { name = n + '_' + i + ext; i++; }
      seen[name.toLowerCase()] = true;
      return name;
    }
    const previewTip = list.find(function (b) { return b && (b.tip || b.tipData); });
    const previewBrush = previewTip || list[0] || null;
    let previewPng;
    try { previewPng = presetPreviewPng(previewBrush && previewBrush.tip ? previewBrush.tip : null); }
    catch (e) { previewPng = png.encode(PREVIEW, PREVIEW, makePreview(null)); }

    for (const item of list) {
      const {brush, pressureOff} = presetInput(item, opts);
      const base = brush.name || 'brush';
      const fpBrush = (brush.source === 'krita' && brush.buildUp === true && brush._rawParsedFlags?.pixelPaintingMode === '1')
        ? Object.assign({}, brush, { buildUp: undefined }) : brush;
      const resourceId = util.md5(util.utf8Encode(util.brushFingerprint(fpBrush))).slice(0, 20);
      const asciiBase = 'bc_mask3_' + resourceId + '_' + (++bundleIndex);
      // 还原优先：源是 .kpp 时直接复用它的预设 XML（有图片笔尖时才写新资源并替换文件名）
      // 原生像素笔只重建主蒙版，保留预设中的喷枪、传感器等独立设置。
      const rebuildMask = !!opts.forceRebuild && brush.source === 'krita' && brush.paintop === 'paintbrush' &&
        brush._rawParsedFlags?.nativeAutoTip && brush._rawParsedFlags.nativeAutoXml === brush._rawXml &&
        !brush.tip && !brush.hasTexture && !brush.dualOn &&
        /<MaskGenerator\b/.test(paramOf(brush._rawXml || '', 'brush_definition') || '');
      if (opts.fidelity !== false && (!opts.forceRebuild || rebuildMask) && brush._rawXml) {
        const scaleOverride=Number.isFinite(opts.sizeScale) && opts.sizeScale>0 && opts.sizeScale!==1;
        let xml = rawPresetXml(brush, { skipDiameter: scaleOverride, rebuildMask, pressureOff }) || brush._rawXml;
        // rawPresetXml 已处理显式橡皮编辑。旧预设可能仅有 CompositeOp，不能再补一条 EraserMode=false。
        if (opts.noTextureBake === true) xml = setParam(xml, 'Texture/Pattern/Enabled', 'false');
        else if (brush._rawKritaLinkedPattern?.bytes) {
          // A linked-only PNG was resolved from this same resource bundle.
          // Preserve its exact bytes in the native fallback, keeping the link
          // and all strength/scale controls; no alias or re-render is needed.
          xml = setParam(xml, 'Texture/Pattern/Pattern', bytesToB64(brush._rawKritaLinkedPattern.bytes));
        } else if (brush._rawKritaLinkedPattern?.issue) {
          warnings.push((brush.name || '未命名') + '：' + brush._rawKritaLinkedPattern.issue +
            '，保留 Krita 原纹理外链，导入端仍需提供对应纹理。');
        }
        // Apply only explicit export overrides; retain other native XML fields.
        /* 第201轮（第189轮审查 P2-#12）：原生 XML 透传乘倍数后也守 5000px 上限（与 convert.js GUARD_RULES 一致）。
           以前 sizeScale=1000 直接把 575px 写成 575000px，绕过崩溃防护也不提示。超了按比例钳到 5000 并给警告。 */
        // convert.js 的 withSizeAndSpacing 已把 sizePx 乘过倍数并钳到 5000，并记下实际生效的倍数 _sizeScaleApplied；
        // 直接调用 writeBundle（没经过 convert）时 sizePx 还是原值，按它自己算一遍上限。
        const applied = Number(brush._sizeScaleApplied);
        let sizeFactor = !scaleOverride ? 1 : (Number.isFinite(applied) && applied > 0 ? applied : opts.sizeScale);
        const baseSize = Number(brush.sizePx);
        if (scaleOverride && !(applied > 0) && Number.isFinite(baseSize) && baseSize > 0 && baseSize * sizeFactor > 5000) sizeFactor = 5000 / baseSize;
        if (scaleOverride && sizeFactor < opts.sizeScale - 1e-9) {
          warnings.push((brush.name || '未命名') + '：尺寸倍数 ×' + opts.sizeScale + ' 会超过 5000px 上限，已钳制到 5000px');
        }
        const spacingOverride=Number.isFinite(opts.spacingOverride) && opts.spacingOverride>0;
        const definition=collectParams(xml).brush_definition;
        if(definition) {
          const patched=definition.raw.replace(/<(?:Brush|MaskGenerator)\b[^>]*>/g,function(tag){
            if(scaleOverride){
              const diameter = spacingAttr(tag, 'diameter'), scale = spacingAttr(tag, 'scale');
              const numeric = value => value && /^[0-9.eE+-]+$/.test(value) && Number.isFinite(Number(value));
              if (numeric(diameter)) tag = spacingAttr(tag, 'diameter', fixedNum(Math.min(5000, Number(diameter) * sizeFactor), 3));
              if (numeric(scale)) tag = spacingAttr(tag, 'scale', fixedNum(Number(scale) * sizeFactor, 6));
            }
            if(spacingOverride){
              tag = spacingAttr(tag, 'spacing', fixedNum(Math.max(Number.MIN_VALUE, opts.spacingOverride / 100), 4));
              tag = spacingAttr(tag, 'useAutoSpacing', '0');
            }
            return tag;
          });
          xml=setParam(xml,'brush_definition',patched);
        }
        if (pressureOff) {
          xml = disableNativeAuxPressure(xml, brush);
        }
        if (opts.pressure !== undefined || pressureOff) {
          const pSize = pressureOff ? false : !!brush.pressureSize;
          const pOp = pressureOff ? false : !!brush.pressureOpacity;
          if (!(brush._rawParsedFlags && brush._rawParsedFlags.pixelSize)) {
            xml = setParam(xml, 'PressureSize', String(pSize));
            xml = setParam(xml, 'SizeUseCurve', String(pSize));
          }
          if (!(brush._rawParsedFlags && brush._rawParsedFlags.pixelOpacity)) {
            xml = setParam(xml, 'PressureOpacity', String(pOp));
            xml = setParam(xml, 'OpacityUseCurve', String(pOp));
          }
        }
        xml = writeTips(brush, xml, asciiBase + '_tip.png');
        const kppNameRaw = asciiBase + '.kpp';
        const kppBytesRaw = png.injectText(presetPreviewPng(brush.tip), { version: '2.2', preset: asciiEntities(xml) });
        files.push({ name: 'paintoppresets/' + kppNameRaw, data: kppBytesRaw });
        manifest.push({ path: 'paintoppresets/' + kppNameRaw, type: 'paintoppresets', md5: util.md5(kppBytesRaw) });
        continue;
      }
      const rawTip = grayTip(brush.tip);
      // Faithful conversion: keep the original tip resolution and orientation,
      // only remove stray specks + crop/center (fixes the thin-line artifact).
      const tip = rawTip ? prepareTipMask(rawTip) : null;
      let xml;
      if (tip) {
        const tipName = asciiBase + '_tip.png';
        const tipBytes = pngTipPng(tip);
        files.push({ name: 'brushes/' + tipName, data: tipBytes });
        manifest.push({ path: 'brushes/' + tipName, type: 'brushes', md5: util.md5(tipBytes) });
        xml = pngPresetXml(brush, tipName, tip.w, tip.h, pressureOff, !pressureOff && opts.pressure === undefined, opts);
      } else {
        xml = circlePresetXml(brush, pressureOff);
      }
      let patternName = null, patBytes = null, grainPlan;
      if (brush.hasTexture && opts.noTextureBake !== true && brush._kritaPattern) {
        const grain = brush.textureBlendMode ?? (brush.source === 'procreate'
          ? ir.procreateGrainName(brush.grainBlendMode) : undefined);
        if (opts.fidelity !== false) grainPlan = ir.kritaFixedGrain(brush, grain);
        const label = ir.kritaUnsupportedGrain(grain);
        if (label && brush.textureDepth > 0 &&
            (brush.source === 'procreate' || brush.source === 'gopaint')) {
          const target = grainPlan?.label ?? '正片叠底';
          warnings.push((brush.name || '未命名') + '：Krita 纹理没有「' + label + '」模式，已近似为' + target);
        }
        patternName = asciiBase + '_tex.png';
        const texture = brush._kritaPattern;
        // textureGray has already applied the source Invert switch. Only
        // reverse the effective grain for modes with opposite polarity.
        const bake = grainPlan?.invert ? g => 255 - g : patternTone(brush, opts).bake;
        patBytes = makePatternPng(bake ? {...texture, gray:Uint8Array.from(texture.gray, bake)} : texture);
        files.push({ name: 'patterns/' + patternName, data: patBytes });
        manifest.push({ path: 'patterns/' + patternName, type: 'patterns', md5: util.md5(patBytes) });
      } else if (brush.hasTexture && opts.noTextureBake !== true) {
        warnings.push((brush.name || '未命名') + '：缺少纹理原图，Krita重建时禁用纹理');
      }
      xml = writeBundlePattern(xml, brush, patternName, patBytes, opts, grainPlan);
      if (brush._kritaMask) {
        const maskName = asciiBase + '_mask.png';
        const maskBytes = pngTipPng(grayTip(brush.dualTip));
        files.push({name:'brushes/' + maskName, data:maskBytes});
        manifest.push({path:'brushes/' + maskName, type:'brushes', md5:util.md5(maskBytes)});
        xml = writePixelMask(xml, brush, tip && asciiBase + '_tip.png', maskName, brush._kritaMask);
      }
      xml = writePixelTipDynamics(xml, brush, pressureOff);
      const kppName = asciiBase + '.kpp';
      const kppBytes = png.injectText(presetPreviewPng(brush.tip), { version: '2.2', preset: xml });
      files.push({ name: 'paintoppresets/' + kppName, data: kppBytes });
      manifest.push({ path: 'paintoppresets/' + kppName, type: 'paintoppresets', md5: util.md5(kppBytes) });
    }

    const meta = '<?xml version="1.0" encoding="UTF-8"?>\n<meta:meta>\n <meta:generator>' + xmlEsc(opts.generator || 'BrushConverter') + '</meta:generator>\n <meta:bundle-version>1</meta:bundle-version>\n <dc:author>' + xmlEsc(opts.author || '') + '</dc:author>\n <dc:description>' + xmlEsc(opts.description || 'Converted brushes') + '</dc:description>\n</meta:meta>';
    let man = '<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0" manifest:version="1.2">\n <manifest:file-entry manifest:media-type="application/x-krita-resourcebundle" manifest:full-path="/"/>\n';
    for (const m of manifest) {
      if (m.type === 'paintoppresets') {
        man += ' <manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="' + m.path + '" manifest:md5sum="' + m.md5 + '">\n' +
          '  <manifest:tags>\n   <manifest:tag>BrushConverter</manifest:tag>\n  </manifest:tags>\n </manifest:file-entry>\n';
      } else {
        man += ' <manifest:file-entry manifest:media-type="' + m.type + '" manifest:full-path="' + m.path + '" manifest:md5sum="' + m.md5 + '"/>\n';
      }
    }
    man += ' <manifest:file-entry manifest:media-type="image/png" manifest:full-path="preview.png" manifest:md5sum="' + util.md5(previewPng) + '"/>\n</manifest:manifest>';

    const head = [
      { name: 'mimetype', data: util.utf8Encode('application/x-krita-resourcebundle') },
      { name: 'meta.xml', data: util.utf8Encode(meta) },
      { name: 'META-INF/manifest.xml', data: util.utf8Encode(man) },
      { name: 'preview.png', data: previewPng }
    ];
    const all = head.concat(files);
    const bytes = zip.write(all);
    return { bytes: bytes, count: list.length, files: all.length, warnings: warnings };
  }

  const api = { isKpp, parseKpp, looseReferences, brushResourcePool, writeKpp, writeBundle, projectBruTransfer, bundleHardnessMode, dormantPixelFlow, sensorPointsFor, abrFlowFloor, abrTipJitter, pixelTipSizeJitter, pixelTipMotion, abrMask, abrTexture, gaussSampleTip, colorJitterSensors, subtractCoverage, tiledSubtractGrain, staticBruSubtractEligible, staticBruSubtractMask };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { krita: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
