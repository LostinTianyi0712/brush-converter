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
    'clone', 'hatching', 'roundmarker', 'bristle'];
  function safePaintop(v) {
    const t = String(v === undefined || v === null ? '' : v).trim();
    return PAINTOPS.indexOf(t) >= 0 ? t : 'paintbrush';
  }
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const png = isNode ? require('./png.js') : root.BC.png;
  const gimp = isNode ? require('./gimp.js') : root.BC.gimp;

  const PREVIEW = 200;
  function asciiEntities(str) {
    return String(str).replace(/[\u0080-\uffff]/g, function (c) { return '&#x' + c.codePointAt(0).toString(16).toUpperCase() + ';'; });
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

  function parseBrushDefinition(raw) {
    if (!raw) return null;
    const brushM = /<Brush\b([^>]*?)(?:\s*\/>|>([\s\S]*?)<\/Brush>)/.exec(raw);
    if (!brushM) return null;
    const attrs = brushM[1];
    const inner = brushM[2] || '';
    const maskM = /<MaskGenerator\b([^>]*)\/?>/.exec(inner);
    const maskAttrs = maskM ? maskM[1] : '';
    function attr(s, name) {
      const m = new RegExp(name + '="([^"]*)"').exec(s || '');
      return m ? m[1] : null;
    }
    return {
      spacing: attr(attrs, 'spacing'),
      angle: attr(attrs, 'angle'),
      density: attr(attrs, 'density'),
      randomness: attr(attrs, 'randomness'),
      type: attr(maskAttrs, 'type') || attr(attrs, 'type'),
      brushType: attr(attrs, 'type'),
      diameter: attr(maskAttrs, 'diameter'),
      ratio: attr(maskAttrs, 'ratio'),
      hfade: attr(maskAttrs, 'hfade'),
      vfade: attr(maskAttrs, 'vfade'),
      filename: attr(attrs, 'filename') || attr(maskAttrs, 'filename'),
      scale: attr(attrs, 'scale'),
      version: attr(attrs, 'BrushVersion')
    };
  }

  // 只把可逆的单传感器、两个端点还原成标量。复合/非线性曲线留给原始 XML，
  // 不把第一个子传感器当作整条曲线。KisKritaSensorPack::read 先读 Sensor，
  // 再按 UseSameCurve（默认 true）决定是否以 commonCurve 覆盖。
  function linearSensor(params, key) {
    const sensor = params[key + 'Sensor'];
    const enabled = params[key + 'UseCurve'];
    if (!sensor || (enabled && !/^(true|1)$/i.test(enabled.text))) return null;
    const id = /<params\b[^>]*\bid="(pressure|fuzzy|fuzzystroke)"/.exec(sensor.raw);
    const data = /<curve>([^<]*)<\/curve>/.exec(sensor.raw);
    if (!id || !data || /<ChildSensor\b/.test(sensor.raw)) return null;
    const common = params[key + 'commonCurve'], same = params[key + 'UseSameCurve'];
    const text = common && (!same || /^(true|1)$/i.test(same.text)) ? common.text : data[1];
    const pts = text.trim().replace(/;$/, '').split(';').map(s => s.split(','));
    if (pts.length !== 2 || pts.some((p, i) => p.length !== 2 || !p[0].trim() || Number(p[0]) !== i ||
        !p[1].trim() || !(Number(p[1]) >= 0 && Number(p[1]) <= 1))) return null;
    return { id: id[1], start: Number(pts[0][1]), end: Number(pts[1][1]) };
  }

  function readColorJitter(params) {
    const out = {};
    for (const [key, field] of COLOR_AXES) {
      const flag = params['Pressure' + key], strength = params[key + 'Value'];
      if (!flag || !/^(true|1)$/i.test(flag.text)) continue;
      const s = linearSensor(params, key);
      if (!s || s.id === 'pressure' || (strength && Number(strength.text) !== 1)) continue;
      const perTip = s.id === 'fuzzy';
      if (key === 'Mix') {
        const type = params['ColorSource/Type'];
        if ((type && type.text !== 'plain') || s.end !== 1) continue;
      } else if (Math.abs(s.start + s.end - 1) > 0.000002) continue;
      if (s.start >= s.end) continue;
      // 统一模型只能表示一种作用范围，不能把不同传感器静默拼成同一档。
      if (out.colorPerTip !== undefined && out.colorPerTip !== perTip) return {};
      out.colorDynamicsOn = true;
      out.colorPerTip = perTip;
      out[field] = s.end - s.start;
    }
    return out;
  }

  function parseKpp(bytes, fileName, resourceMap) {
    const warnings = [];
    const chunks = png.readTextChunks(bytes);
    const xml = chunks.preset || '';
    const rawXml = xml;
    const rootM = /<Preset\b([^>]*)>/.exec(xml);
    const rootAttrs = rootM ? rootM[1] : '';
    const nameAttr = /name="([^"]*)"/.exec(rootAttrs);
    const paintop = /paintopid="([^"]*)"/.exec(rootAttrs);
    const params = collectParams(xml);
    const bd = parseBrushDefinition(params.brush_definition ? params.brush_definition.raw : '');

    let sizePx = bd && bd.diameter ? parseFloat(bd.diameter) : 0;
    let spacingPct = bd && bd.spacing ? parseFloat(bd.spacing) * 100 : NaN;
    let angle = bd && bd.angle !== null && isFinite(parseFloat(bd.angle)) ? parseFloat(bd.angle) * 180 / Math.PI : NaN;
    let roundnessPct = bd && bd.ratio ? parseFloat(bd.ratio) * 100 : NaN;
    let hardness = bd && bd.hfade !== null && isFinite(parseFloat(bd.hfade)) ? parseFloat(bd.hfade) : NaN;

    if (!isFinite(sizePx) || !sizePx) {
      const radiusHit = pick(params, [/brush.*radius/i, /^radius$/i, /diameter/i, /size/i]);
      sizePx = radiusHit && isFinite(radiusHit.value) ? radiusHit.value : 0;
      if (/radius/i.test(radiusHit ? radiusHit.key : '')) sizePx = sizePx * 2;
    }
    if (!isFinite(sizePx) || !sizePx) sizePx = 40;
    sizePx = clamp(sizePx, 1, 4000);

    if (!isFinite(spacingPct)) {
      const spacingHit = pick(params, [/spacing/i]);
      spacingPct = spacingHit && isFinite(spacingHit.value) ? spacingHit.value : 25;
      if (spacingPct > 0 && spacingPct <= 1.5) spacingPct = spacingPct * 100;
    }
    spacingPct = clamp(spacingPct, 1, 1000);

    const opacityHit = pick(params, [/^OpacityValue$/i]) || pick(params, [/^opacity$/i]);
    let opacity = opacityHit && isFinite(opacityHit.value) ? opacityHit.value : 1;
    if (opacity > 1.5) opacity = opacity / 100;
    opacity = clamp(opacity, 0, 1);
    const flowHit = pick(params, [/^FlowValue$/i]) || pick(params, [/^flow$/i]);
    let flowPct = flowHit && isFinite(flowHit.value) ? flowHit.value : 1;
    if (flowPct > 1.5) flowPct /= 100;
    flowPct = clamp(flowPct, 0, 1);

    if (!isFinite(hardness)) {
      const softHit = pick(params, [/softness/i, /sharpness/i]);
      hardness = 1;
      if (softHit && isFinite(softHit.value)) {
        hardness = /softness/i.test(softHit.key) ? 1 - softHit.value : softHit.value;
        if (hardness > 1.5) hardness = hardness / 100;
      }
    }
    hardness = clamp(hardness, 0, 1);
    if (!isFinite(angle)) {
      const angleHit = pick(params, [/angle/i, /rotation/i]);
      let v = angleHit && isFinite(angleHit.value) ? angleHit.value : 0;
      // 主路径的 brush_definition.angle 是 Krita 弧度口径，已 ×180/π；兜底参数来自同族引擎参数，
      // 同样是弧度存储。为不让已写成度的旧预设被放大 57.3 倍，只在 |v| <= 2π 时按弧度换算（#271）。
      if (Math.abs(v) <= Math.PI * 2 + 1e-6) v = v * 180 / Math.PI;
      angle = v;
    }
    if (!isFinite(roundnessPct)) {
      const ratioHit = pick(params, [/ratio/i, /roundness/i]);
      let r = ratioHit && isFinite(ratioHit.value) ? ratioHit.value : 1;
      if (r > 1.5) r = r / 100;
      roundnessPct = clamp(r, 0.05, 1) * 100;
    }
    roundnessPct = clamp(roundnessPct, 5, 100);

    function pressureEnabled(flag, useCurve, sensor) {
      const explicit=params[flag];
      if(explicit)return /^(true|1)$/i.test(explicit.text.trim());
      return !!(params[useCurve] && /^(true|1)$/i.test(params[useCurve].text.trim()) &&
        params[sensor] && /pressure/i.test(params[sensor].raw));
    }
    const sizeDyn = pressureEnabled('PressureSize','SizeUseCurve','SizeSensor');
    const opDyn = pressureEnabled('PressureOpacity','OpacityUseCurve','OpacitySensor');
    const sizeValHit = params.SizeValue;
    const minSizeRatioVal = sizeDyn ? (sizeValHit && isFinite(sizeValHit.value) && sizeValHit.value > 0 && sizeValHit.value <= 1 ? clamp(sizeValHit.value, 0.01, 1) : 0.2) : 1;
    const scatterVal = params.ScatterValue && isFinite(params.ScatterValue.value) ? Math.max(0, params.ScatterValue.value) : 0;
    const scatterFlag = params['Scatter/Enabled'] ? /^(true|1)$/i.test(params['Scatter/Enabled'].text.trim()) : (scatterVal > 0.001);
    const scatterPctVal = scatterFlag ? clamp(scatterVal * 100, 0, 1000) : 0;
    const scatterBothVal = params['Scatter/Y'] ? !/^(false|0)$/i.test(params['Scatter/Y'].text.trim()) : true;
    const scatterCountVal = scatterFlag && params['Scatter/Count'] && isFinite(params['Scatter/Count'].value) ? Math.max(1, Math.min(16, Math.round(params['Scatter/Count'].value))) : 1;
    const colorRateVal = params.ColorRateValue && isFinite(params.ColorRateValue.value) ? clamp(params.ColorRateValue.value, 0, 1) : 0;

    const textureOn = !!(params['Texture/Pattern/Enabled'] && /^(true|1)$/i.test(params['Texture/Pattern/Enabled'].text));
    const textureInvert = !!(params['Texture/Pattern/Invert'] && /^(true|1)$/i.test(params['Texture/Pattern/Invert'].text));
    const strength = params['Texture/Strength/Value'], textureScale = params['Texture/Pattern/Scale'];
    let grain = null;
    if (textureOn) {
      const embedded = params['Texture/Pattern/Pattern'], filename = params['Texture/Pattern/PatternFileName'];
      const candidates = [];
      if (embedded) {
        const outer = b64ToBytes(embedded.text);
        if (outer) candidates.push(b64ToBytes(util.utf8Decode(outer)));
      }
      if (filename && resourceMap) candidates.push(resourceMap['patterns/' + filename.text] || resourceMap[filename.text]);
      for (const bytes of candidates) {
        if (!bytes || !png.isPng(bytes)) continue;
        try { const img = png.decode(bytes); grain = { w: img.width, h: img.height, rgba: img.rgba }; break; }
        catch (e) { /* try the paired resource */ }
      }
      if (!grain) warnings.push('Krita纹理已启用但缺少可解码原图，跨格式不能恢复该纹理');
      const brightness = params['Texture/Pattern/Brightness'], contrast = params['Texture/Pattern/Contrast'];
      if ((brightness && brightness.value !== 0) || (contrast && contrast.value !== 1))
        warnings.push('Krita纹理亮度/对比度采用原生刻度，跨格式暂不映射其调色效果');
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
    let tip = null;
    const resRe = /<resource\b([^>]*)>([\s\S]*?)<\/resource>/g;
    let rm;
    while ((rm = resRe.exec(xml))) {
      const attrs = rm[1];
      const typeM = /type="([^"]*)"/.exec(attrs);
      const type = typeM ? typeM[1] : '';
      if (!/brush/i.test(type)) continue;
      const data = b64ToBytes(rm[2].replace(/<!\[CDATA\[|\]\]>/g, ''));
      try {
        const t = decodeBrushResource(data, fileName);
        if (t) { tip = t; break; }
      } catch (e) { /* try next */ }
    }
    if (!tip && resourceMap) {
      // 资源包（.bundle）：同时检索 brush_definition.filename 与 requiredBrushFiles
      const wanted = [];
      if (bd && bd.filename) wanted.push(bd.filename.trim());
      const nameRe = /name="requiredBrushFiles?(?:List)?"[^>]*>\s*<!\[CDATA\[([^\]]*)\]\]/g;
      let mm;
      while ((mm = nameRe.exec(xml))) {
        String(mm[1] || '').split(/[,;]/).forEach(function (n) { n = n.trim(); if (n && wanted.indexOf(n) < 0) wanted.push(n); });
      }
      for (const name2 of wanted) {
        const base2 = name2.replace(/^.*\//, '');
        const raw = resourceMap[name2] || resourceMap['brushes/' + base2] || resourceMap[base2];
        if (!raw) continue;
        try {
          const t = decodeBrushResource(raw, name2);
          if (t) { tip = t; break; }
        } catch (e) { /* next */ }
      }
    }
    const isAutoBrush = !!(bd && bd.brushType === 'auto_brush');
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
          warnings.push('该 KPP 未内嵌笔尖资源，使用预设缩略图作为笔尖（可能偏小）');
        }
      } catch (e) { /* no tip */ }
    }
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
    const parseKritaCurve = function (paramName) {
      const item = params[paramName];
      if (!item) return null;
      const m = /<curve>([^<]*)<\/curve>/.exec(item.raw || '');
      if (!m) return null;
      const pts = [];
      for (const seg of m[1].split(';')) {
        const ab = seg.split(',');
        if (ab.length !== 2) continue;
        const x = Number(ab[0]), y = Number(ab[1]);
        if (isFinite(x) && isFinite(y)) pts.push({ x: x, y: y });
      }
      return pts.length >= 2 ? pts : null;
    };
    const kritaCurves = {};
    for (const sensor of ['Size', 'Opacity', 'Flow']) {
      const c = parseKritaCurve(sensor + 'Sensor');
      if (c) kritaCurves[sensor] = c;
    }
    const pressureCurve = kritaCurves.Size || kritaCurves.Opacity || null;
    const op = opDyn && linearSensor(params, 'Opacity');
    const minOpacityRatio = !opDyn ? 1 : op && op.id === 'pressure' && op.end === 1 ? op.start : undefined;
    const color = paintop && paintop[1] === 'paintbrush' ? readColorJitter(params) : {};
    return {
      _rawXml: rawXml,
      _rawKppName: (fileName || 'brush.kpp'),
      brushes: [Object.assign({
        _rawXml: rawXml,
        _rawKppName: (fileName || 'brush.kpp'),
        /* 解析出来的开关原值：写回时用来判断「这个布尔是源里本来就有的，还是用户改的」。
           PressureSize/PressureOpacity 在 Krita 里可以由 *UseCurve + *Sensor 曲线表达，
           源文件常常没有这两个 param；凭空补一条会让「源有/写有」清单失真。 */
        _rawParsedFlags: {
          pressureSize: !!sizeDyn,
          pressureOpacity: !!opDyn,
          scatterOn: scatterPctVal > 0.01 || scatterCountVal > 1,
          eraser: !!(params.EraserMode && /^(true|1)$/i.test(params.EraserMode.text.trim()))
        },
        name: (nameAttr ? decodeXmlEntities(nameAttr[1]) : (fileName || '').replace(/\.[^.]+$/, '')) || 'krita brush',
        tip: tip,
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: opacity,
        flowPct: flowPct,
        hardness: hardness,
        /* 【第267轮】vfade 是「垂直羽化」，与 hfade 独立：以前写侧强制用 hardness 覆盖它，椭圆笔尖会变正圆 */
        maskVFade: (bd && bd.vfade !== null && bd.vfade !== undefined && isFinite(parseFloat(bd.vfade))) ? parseFloat(bd.vfade) : undefined,
        angle: angle,
        roundness: roundnessPct,
        hasTexture: textureOn,
        textureDepth: strength && isFinite(strength.value) ? clamp(strength.value, 0, 1) : 0.5,
        textureScale: textureScale && isFinite(textureScale.value) ? textureScale.value : 1,
        textureInverted: textureInvert,
        _grainRgba: grain,
        pressure: !!(sizeDyn || opDyn),
        /* 【第409轮】Krita 原生压力曲线（0..1 点集）；没有就留 undefined，不伪造 */
        pressureCurve: pressureCurve,
        kritaCurves: Object.keys(kritaCurves).length ? kritaCurves : undefined,
        pressureSize: !!sizeDyn,
        minSizeRatio: minSizeRatioVal,
        pressureOpacity: !!opDyn,
        minOpacityRatio: minOpacityRatio,
        scatterOn: scatterPctVal > 0.01 || scatterCountVal > 1,
        scatterPct: scatterPctVal,
        scatterBothAxes: scatterBothVal,
        scatterCount: scatterCountVal,
        smudgeOn: colorRateVal > 0.001,
        smudgeAmount: colorRateVal,
        source: 'krita',
        eraser: !!(params.EraserMode && /^(true|1)$/i.test(params.EraserMode.text.trim())),
        paintop: paintop ? paintop[1] : ''
      }, color)],
      warnings: warnings
    };
  }

  function maskRgbaFromTip(tip) {
    if (tip.rgba) return { rgba: tip.rgba, w: tip.w, h: tip.h };
    const w = tip.w, h = tip.h;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = tip.data[i];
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
  function num(v, d) { return (isFinite(v) ? v : d).toFixed(3); }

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
  function trimNum(v) { return String(Number(Number(v).toFixed(6))); }
  function patchAttrNum(tagHtml, attr, want) {
    if (!isFinite(want)) return tagHtml;
    const re = new RegExp('(\\b' + attr + '=")([0-9.eE+-]+)(")');
    return tagHtml.replace(re, function (m, a, n, c) {
      if (nearNum(Number(n), want)) return m;
      return a + trimNum(want) + c;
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
    return setParam(xml, name, Number(want).toFixed(digits === undefined ? 3 : digits));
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
    return setParam(xml, name, Number(want).toFixed(digits === undefined ? 3 : digits));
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
      const defBody = paramText(defParam);
      const bodyStart = defParam.indexOf('?>');
      const isResource = /\btype="(png_brush|gbr_brush)"/.test(defBody) && !/<MaskGenerator\b/.test(defBody);
      if (!isResource) {
        const diameter = Math.max(1, Math.min(5000, brush.sizePx || 40));
        let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
        ratio = Math.max(0.05, Math.min(1, ratio));
        const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
        const angleRad = (isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180;
        const spacing = Math.max(0.001, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
        let inner = defParam;
        inner = inner.replace(/<(?:Brush|MaskGenerator)\b[^>]*>/g, function (tag) {
          let t = tag;
          if (!skipDiameter && /<MaskGenerator\b/.test(t)) t = patchAttrNum(t, 'diameter', diameter);
          t = patchAttrNum(t, 'hfade', hardness);
          t = patchAttrNum(t, 'vfade', brush.maskVFade === undefined ? hardness : brush.maskVFade);
          t = patchAttrNum(t, 'ratio', ratio);
          t = patchAttrNum(t, 'angle', angleRad);
          t = patchAttrNum(t, 'spacing', spacing);
          return t;
        });
        if (inner !== defParam) {
          xml = xml.replace(defParam, function () { return inner; });
        }
      } else if (brush.spacingPct !== undefined || isFinite(brush.angle)) {
        const angleRad = (isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180;
        const spacing = Math.max(0.001, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
        const inner = defParam.replace(/<Brush\b[^>]*>/g, function (tag) {
          let t = tag;
          if (brush.spacingPct !== undefined) t = patchAttrNum(t, 'spacing', spacing);
          if (isFinite(brush.angle)) t = patchAttrNum(t, 'angle', angleRad);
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
    xml = upsertNum(xml, 'ColorRateValue', smudge, 0, 3);
    const pressureSize = brush.pressureSize === undefined ? !!brush.pressure : !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const was = brush._rawParsedFlags || {};
    const minSize = pressureSize ? Math.max(0.01, Math.min(1, brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio)) : 1;
    xml = upsertBool(xml, 'PressureSize', pressureSize, false, was.pressureSize);
    if (curvePairConsistent(xml, 'PressureSize', 'SizeUseCurve')) xml = upsertBool(xml, 'SizeUseCurve', pressureSize, false, was.pressureSize);
    xml = upsertNum(xml, 'SizeValue', minSize, 1, 3);
    xml = upsertBool(xml, 'PressureOpacity', pressureOpacity, false, was.pressureOpacity);
    if (curvePairConsistent(xml, 'PressureOpacity', 'OpacityUseCurve')) xml = upsertBool(xml, 'OpacityUseCurve', pressureOpacity, false, was.pressureOpacity);
    if (brush.eraser !== undefined) xml = upsertBool(xml, 'EraserMode', !!brush.eraser, false, was.eraser);
    if (brush.scatterOn !== undefined) {
      if (brush.scatterOn) {
        xml = upsertNum(xml, 'ScatterValue', Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)), 0, 3);
        xml = upsertBool(xml, 'Scatter/Enabled', true, false, was.scatterOn);
        xml = upsertBool(xml, 'Scatter/X', true, true);
        xml = upsertBool(xml, 'Scatter/Y', brush.scatterBothAxes !== false, true);
        if ((brush.scatterCount || 1) > 1) xml = setParam(xml, 'Scatter/Count', String(Math.round(brush.scatterCount)));
      } else {
        xml = upsertBool(xml, 'Scatter/Enabled', false, false, was.scatterOn);
      }
    }
    /* 曲线：源里已有同一组点就原样保留（put 不抖动），点集来源于 kritaCurves / pressureCurve / Procreate。 */
    for (const prefix of CURVE_PREFIXES) {
      const pts = sensorPointsFor(brush, prefix);
      if (pts) xml = syncCurveFamily(xml, prefix, pts);
    }
    return xml;
  }

  /* Krita 5 preset writer: modern schema, circle/ellipse mask from brush params. */
  function writeKpp(brush) {
    /* 保真优先：源就是 .kpp 时从它的 XML 出发（只改已知字段），否则才用模板重建。
       判据与 writeBundle 一致：_rawXml 存在且没有明确要求重建。 */
    const rawXml = brush && brush._rawXml && brush.fidelity !== false && brush.forceRebuild !== true
      ? rawPresetXml(brush) : null;
    if (rawXml) {
      let tip = brush.tip || null;
      const preview = png.encode(PREVIEW, PREVIEW, makePreview(tip));
      return png.injectText(preview, { version: '2.2', preset: asciiEntities(rawXml) });
    }
    const name = esc(brush.name || 'brush');
    const diameter = Math.max(1, Math.min(4000, brush.sizePx || 40));
    const spacing = Math.max(0.01, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
    const angleRad = (isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180;
    let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
    ratio = Math.max(0.05, Math.min(1, ratio));
    const pressureSize = !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const soft = Math.max(0, Math.min(1, 1 - hardness));

    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';

    const brushDef = '<Brush spacing="' + num(spacing, 0.1) + '" autoSpacingCoeff="1" angle="' + angleRad.toFixed(6) +
      '" BrushVersion="2" type="auto_brush" density="1" useAutoSpacing="0" randomness="0"> ' +
      '<MaskGenerator ratio="' + num(ratio, 1) + '" antialiasEdges="1" spikes="2" vfade="' + num(hardness, 1) +
      '" diameter="' + num(diameter, 40) + '" id="default" hfade="' + num(hardness, 1) + '" type="circle"/> </Brush> ';

    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata('normal')],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(num(opacity, 1))],
      ['FlowValue', 'string', cdata(num(brush.flowPct === undefined ? 1 : brush.flowPct, 1))],
      ['ColorRateValue', 'string', cdata(num(brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : 0, 0))],
      ['ScatterValue', 'string', cdata(num(brush.scatterOn ? Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)) : 0, 0))],
      ['Scatter/Enabled', 'string', cdata(brush.scatterOn ? 'true' : 'false')],
      ['Scatter/X', 'string', cdata('1')],
      ['Scatter/Y', 'string', cdata(brush.scatterBothAxes === false ? '0' : '1')],
      ['Scatter/Count', 'string', cdata(String(Math.max(1, Math.min(16, Math.round(brush.scatterCount || 1)))))],
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['Sharpness/softness', 'string', cdata(num(soft, 0))],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata(pressureSize ? num(Math.max(0.01, Math.min(1, brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio)), 0.2) : '1')],
      ['requiredBrushFile', 'string', cdata('')],
      ['requiredBrushFilesList', 'string', cdata('')]
    ];
    curveRowPush(params, brush, curve);
    let xml = '<Preset name="' + name + '" paintopid="' + safePaintop(brush.paintop) + '"> ';
    for (const p of params) {
      xml += '<param name="' + p[0] + '" type="' + p[1] + '">' + p[2] + '</param> ';
    }
    xml += '</Preset>';

    let tip = brush.tip || null;
    const preview = png.encode(PREVIEW, PREVIEW, makePreview(tip));
    return png.injectText(preview, { version: '2.2', preset: asciiEntities(writeColorJitter(xml, brush)) });
  }

  function xmlEsc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function grayTip(tip) {
    if (!tip) return null;
    if (tip.data && tip.w && tip.h) return { w: tip.w, h: tip.h, data: tip.data };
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
     只换曲线形状；最小尺寸仍由 SizeValue 承担（与改动前一致），所以是近似映射。没有 Procreate 曲线时返回 null，调用方保持直线。 */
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
      pts.push({ x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) });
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
    return pts.map(function (p) { return fmt(p.x) + ',' + fmt(p.y) + ';'; }).join('');
  }
  function curveSensorInner(pts, id) {
    return '<!DOCTYPE params> <params id="' + (id || 'pressure') + '"> <curve>' + curvePointsText(pts) + '</curve> </params> ';
  }
  /* 源文本里的曲线点与目标点集是否数值等价（源常写 0.413655，我们 round 到 1e-6，字符串比会误判）。 */
  function sameCurveText(text, pts) {
    const got = [];
    for (const seg of String(text || '').split(';')) {
      const ab = seg.split(',');
      if (ab.length !== 2) continue;
      const x = Number(ab[0]), y = Number(ab[1]);
      if (isFinite(x) && isFinite(y)) got.push({ x: x, y: y });
    }
    if (got.length !== pts.length) return false;
    for (let i = 0; i < pts.length; i++) {
      if (Math.abs(got[i].x - pts[i].x) > 1e-5 || Math.abs(got[i].y - pts[i].y) > 1e-5) return false;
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
    if (!kc && prefix === 'Size') {
      const p = sanitizeCurvePoints(brush.pressureCurve);
      if (p) return p;
    }
    const key = PROCREATE_CURVE_KEY[prefix];
    if (key) {
      const all = brush.procreatePressureCurves;
      if (all && all[key]) {
        const p = sanitizeCurvePoints(all[key]);
        if (p) return p;
      }
    }
    return null;
  }

  // 只在重建时补下限；原生局部回写仍只同步明确给出的源曲线。
  function rebuildPoints(brush, prefix) {
    const pts = sensorPointsFor(brush, prefix);
    if (pts || prefix !== 'Opacity' || !brush.pressureOpacity) return pts;
    const min = brush.minOpacityRatio;
    return Number.isFinite(min) && min >= 0 && min <= 1 ? [{ x: 0, y: min }, { x: 1, y: 1 }] : null;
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
      // Procreate 的统一 H/S/V 取了压力和随机的较大值。不能把纯压力变成随机；
      // 原来确有随机时只取该档的随机量。明确改过的统一值仍优先。
      const edited = Object.prototype.hasOwnProperty.call(before, field) && brush[field] !== before[field];
      if (pc && jitter && !edited && (pc['dynamicsPressure' + pressure] > 0 ||
          (key === 'v' && (pc.dynamicsJitterDarkness > 0 || pc.dynamicsJitterStrokeDarkness > 0)))) {
        amount = pc[(brush.colorPerTip === false ? 'dynamicsJitterStroke' : 'dynamicsJitter') + jitter];
      }
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1) continue;
      sensors.push({ key, amount });
    }
    return sensors;
  }

  // Krita 像素引擎：KisHSVOption 按 2*y-1 取有符号偏移（强度固定 1），
  // KisPlainColorSource::selectColor 的 Mix 是前景权重。按范围近似，非笔迹等效。
  // 依据 KDE/krita plugins/paintops/libpaintop/ 及 defaultpaintops/brush/KisBrushOpResources.cpp。
  function writeColorJitter(xml, brush) {
    const sensor = brush.colorPerTip === false ? 'fuzzystroke' : 'fuzzy';
    for (const { key, amount } of colorJitterSensors(brush)) {
      const mix = key === 'Mix';
      const pts = [{ x: 0, y: mix ? 1 - amount : (1 - amount) / 2 }, { x: 1, y: mix ? 1 : (1 + amount) / 2 }];
      if (mix) xml = setParam(xml, 'ColorSource/Type', 'plain');
      xml = setParam(xml, 'Pressure' + key, 'true');
      xml = setParam(xml, key + 'Sensor', curveSensorInner(pts, sensor));
      xml = setParam(xml, key + 'UseCurve', 'true');
      xml = setParam(xml, key + 'UseSameCurve', 'true');
      xml = setParam(xml, key + 'curveMode', '0');
      xml = setParam(xml, key + 'Value', '1');
    }
    return xml;
  }

  /* 模板用：某条传感器的完整曲线族。
     `legacyFallback` 是改动前模板里那一行 Sensor 的 CDATA 兜底（直线）。传了它就意味着
     「这条传感器原来恒定发一行 Sensor」；OpacityUseCurve 必须跟随实际开关。 */
  function curveFamilyRows(brush, prefix, legacyFallback) {
    const pts = rebuildPoints(brush, prefix);
    if (!pts && !legacyFallback) return [];
    const enabled = prefix !== 'Opacity' || !!brush.pressureOpacity;
    return [
      [prefix + 'Sensor', 'string', pts ? '<![CDATA[' + curveSensorInner(pts) + ']]>' : legacyFallback],
      [prefix + 'UseCurve', 'string', '<![CDATA[' + enabled + ']]>'],
      [prefix + 'UseSameCurve', 'string', '<![CDATA[true]]>'],
      [prefix + 'curveMode', 'string', '<![CDATA[0]]>']
    ];
  }

  /* 三个模板共用的收尾：把 Size/Opacity 的曲线族（带改动前的直线兜底）与 Flow 的曲线族
     （只在真有 Flow 曲线时才发，否则保持改动前「没有 Flow 族」的样子）追加到 param 行数组尾部。
     行顺序不影响 Krita 解析。 */
  function curveRowPush(params, brush, legacyFallback) {
    const push = function (rows) { for (const r of rows) params.push(r); };
    push(curveFamilyRows(brush, 'Size', legacyFallback));
    push(curveFamilyRows(brush, 'Opacity', legacyFallback));
    push(curveFamilyRows(brush, 'Flow', null));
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
  function circlePresetXml(brush) {
    const diameter = Math.max(1, Math.min(4000, brush.sizePx || 40));
    const spacing = Math.max(0.01, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const hardness = Math.max(0, Math.min(1, brush.hardness === undefined ? 1 : brush.hardness));
    const angleRad = ((isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180).toFixed(6);
    let ratio = brush.roundness === undefined ? 1 : brush.roundness / 100;
    ratio = Math.max(0.05, Math.min(1, ratio));
    const pressureSize = !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';
    const brushDef = '<Brush spacing="' + spacing.toFixed(4) + '" autoSpacingCoeff="1" angle="' + angleRad +
      '" BrushVersion="2" type="auto_brush" density="1" useAutoSpacing="0" randomness="0"> ' +
      '<MaskGenerator ratio="' + ratio.toFixed(3) + '" antialiasEdges="1" spikes="2" vfade="' + hardness.toFixed(3) +
      '" diameter="' + diameter.toFixed(3) + '" id="default" hfade="' + hardness.toFixed(3) + '" type="circle"/> </Brush> ';
    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata('normal')],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(opacity.toFixed(3))],
      ['FlowValue', 'string', cdata(Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)).toFixed(3))],
      ['ColorRateValue', 'string', cdata(Math.max(0, Math.min(1, brush.smudgeOn ? (brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount) : 0)).toFixed(3))],
      ['ScatterValue', 'string', cdata((brush.scatterOn ? Math.max(0, Math.min(1, (brush.scatterPct || 0) / 100)) : 0).toFixed(3))],
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata((pressureSize ? Math.max(0.01, Math.min(1, brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio)) : 1).toFixed(3))],
      ['requiredBrushFile', 'string', cdata('')],
      ['requiredBrushFilesList', 'string', cdata('')]
    ];
    curveRowPush(params, brush, curve);
    let xml = '<Preset name="' + xmlEsc(brush.name || 'brush') + '" paintopid="' + safePaintop(brush.paintop) + '"> ';
    for (const p of params) xml += '<param name="' + p[0] + '" type="' + p[1] + '">' + p[2] + '</param> ';
    xml += '</Preset>';
    return asciiEntities(writeColorJitter(xml, brush));
  }

  /* Preset XML for a bundle preset that references an image-brush resource. */
  function bundlePresetXml(brush, gbrName) {
    const spacing = Math.max(0.005, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const angleRad = ((isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180).toFixed(6);
    const pressureSize = !!brush.pressureSize;
    const pressureOpacity = !!brush.pressureOpacity;
    const cdata = function (s) { return '<![CDATA[' + s + ']]>'; };
    const curve = '<![CDATA[<!DOCTYPE params> <params id="pressure"> <curve>0,0;1,1;</curve> </params> ]]>';
    const brushDef = '<Brush type="gbr_brush" BrushVersion="2" ColorAsMask="1" spacing="' + spacing.toFixed(4) +
      '" BrightnessAdjustment="0" AdjustmentMidPoint="127" useAutoSpacing="0" filename="' + xmlEsc(gbrName) +
      '" angle="' + angleRad + '" scale="1" brushApplication="0" ContrastAdjustment="0" autoSpacingCoeff="1"/>';
    const params = [
      ['paintop', 'string', cdata(safePaintop(brush.paintop))],
      ['brush_definition', 'string', cdata(brushDef)],
      ['Texture/Pattern/Enabled', 'string', cdata('false')],
      ['CompositeOp', 'string', cdata('normal')],
      ['EraserMode', 'string', cdata(brush.eraser ? 'true' : 'false')],
      ['OpacityValue', 'string', cdata(opacity.toFixed(3))],
      ['FlowValue', 'string', cdata(Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)).toFixed(3))],
      ['PaintOpSettings/ignoreSpacing', 'string', cdata('false')],
      ['PressureSize', 'string', cdata(pressureSize ? 'true' : 'false')],
      ['PressureOpacity', 'string', cdata(pressureOpacity ? 'true' : 'false')],
      ['PressureSpacing', 'string', cdata('false')],
      ['SizeValue', 'string', cdata(pressureSize ? '0.200' : '1')],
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

  /* Clone a real Krita png_brush preset and swap tip file / scale / spacing / opacity. */
  function pngPresetXml(brush, tipName, tipWidth, tipHeight, patternName, patternBytes) {
    const tpl = loadPresetTemplate();
    const spacing = Math.max(0.005, Math.min(5, (brush.spacingPct === undefined ? 10 : brush.spacingPct) / 100));
    const opacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const angleRad = ((isFinite(brush.angle) ? brush.angle : 0) * Math.PI / 180).toFixed(6);
    const tipSide = Math.max(1, tipWidth || 200, tipHeight || tipWidth || 200);
    const size = isFinite(brush.sizePx) && brush.sizePx > 0 ? brush.sizePx : 40;
    const scale = size / tipSide;
    const def = '<Brush type="png_brush" brushApplication="0" ColorAsMask="1" BrushVersion="2" filename="' + tipName + '" scale="' + scale +
      '" spacing="' + spacing.toFixed(4) + '" angle="' + angleRad + '" useAutoSpacing="0"/>';
    /* 第189轮：笔刷名直接当替换串时，$ 模式会被解释（x$&y 把匹配到的 name="…" 又插回来，
       Preset XML 直接断掉）。函数式替换，名字永远按字面量写入。 */
    let xml = tpl.replace(/name="[^"]*"/, function () { return 'name="' + xmlEsc(brush.name || 'brush') + '"'; });
    xml = setParam(xml, 'brush_definition', def);
    xml = setParam(xml, 'requiredBrushFile', tipName);
    xml = setParam(xml, 'requiredBrushFilesList', tipName);
    xml = setParam(xml, 'EraserMode', brush.eraser ? 'true' : 'false');
    xml = setParam(xml, 'CompositeOp', 'normal');
    xml = setParam(xml, 'OpacityValue', opacity.toFixed(3));
    xml = setParam(xml, 'FlowValue', Math.max(0, Math.min(1, brush.flowPct === undefined ? 1 : brush.flowPct)).toFixed(3));
    const pressureSize=brush.pressureSize===undefined?!!brush.pressure:!!brush.pressureSize;
    const pressureOpacity=!!brush.pressureOpacity;
    xml = setParam(xml,'PressureSize',String(pressureSize));
    xml = setParam(xml,'SizeUseCurve',String(pressureSize));
    xml = setParam(xml,'SizeValue',(pressureSize ? Math.max(0.01, Math.min(1, brush.minSizeRatio === undefined ? 0.2 : brush.minSizeRatio)) : 1).toFixed(3));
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
      const pts = rebuildPoints(brush, prefix);
      if (!pts) continue;
      xml = setParam(xml, prefix + 'Sensor', curveSensorInner(pts));
      xml = setParam(xml, prefix + 'UseCurve', prefix === 'Opacity' ? String(pressureOpacity) : 'true');
      xml = setParam(xml, prefix + 'UseSameCurve', 'true');
      xml = setParam(xml, prefix + 'curveMode', '0');
    }
    xml = setParam(xml,'ColorRateValue',Math.max(0, Math.min(1, brush.smudgeOn ? (brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount) : 0)).toFixed(3));
    if (brush.scatterOn) {
      xml = setParam(xml, 'ScatterValue', Math.max(0, Math.min(10, (brush.scatterPct || 0) / 100)).toFixed(3));
      xml = setParam(xml, 'Scatter/Enabled', 'true');
      xml = setParam(xml, 'Scatter/X', '1');
      xml = setParam(xml, 'Scatter/Y', brush.scatterBothAxes === false ? '0' : '1');
      if ((brush.scatterCount || 1) > 1) xml = setParam(xml, 'Scatter/Count', String(Math.round(brush.scatterCount)));
    }
    xml = setParam(xml, 'Texture/Pattern/Enabled', patternName ? 'true' : 'false');
    if (patternName) {
      // Native Krita KPP stores a base64 image inside a serialized QByteArray
      // (another base64 layer), plus a QByteArray containing the base64 MD5.
      const digest = Uint8Array.from(util.md5(patternBytes).match(/../g), function (h) { return parseInt(h, 16); });
      xml = setParam(xml, 'Texture/Pattern/Name', patternName.replace(/\.png$/i, ''));
      xml = setParam(xml, 'Texture/Pattern/PatternFileName', patternName);
      xml = setParam(xml, 'Texture/Pattern/Pattern', bytesToB64(util.utf8Encode(bytesToB64(patternBytes))), 'bytearray');
      xml = setParam(xml, 'Texture/Pattern/PatternMD5', bytesToB64(util.utf8Encode(bytesToB64(digest))), 'bytearray');
      xml = setParam(xml, 'Texture/Pattern/Scale', (brush.textureScale === undefined ? 1 : brush.textureScale).toFixed(3));
      xml = setParam(xml, 'Texture/Strength/Value', Math.max(0, Math.min(1, brush.textureDepth === undefined ? 0.5 : brush.textureDepth)).toFixed(3));
      xml = setParam(xml, 'Texture/Strength/UseCurve', 'false');
      // The original image already includes explicit inversion. Native tone
      // controls have a different range; retain neutral settings until calibrated.
      xml = setParam(xml, 'Texture/Pattern/Invert', 'false');
      xml = setParam(xml, 'Texture/Pattern/Brightness', '0');
      xml = setParam(xml, 'Texture/Pattern/Contrast', '1');
    }
    return asciiEntities(writeColorJitter(xml, brush));
  }

  function makePatternPng(texture) {
    const rgba = new Uint8Array(texture.w * texture.h * 4);
    for (let i = 0; i < texture.w * texture.h; i++) {
      const v = texture.gray[i], o = i * 4;
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
    }
    return png.encode(texture.w, texture.h, rgba);
  }

  function presetPreviewPng(tip) {
    return png.encode(PREVIEW, PREVIEW, makePreview(tip));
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

    for (const brush of list) {
      const base = brush.name || 'brush';
      const resourceId = util.md5(util.utf8Encode(util.brushFingerprint(brush))).slice(0, 20);
      const asciiBase = 'bc_mask3_' + resourceId + '_' + (++bundleIndex);
      // 还原优先：源是 .kpp 时直接复用它的预设 XML（有图片笔尖时才写新资源并替换文件名）
      if (opts.fidelity !== false && !opts.forceRebuild && brush._rawXml) {
        let tipName = null;
        if (brush.tip) {
          tipName = asciiBase + '_tip.png';
          const tipBytes = pngTipPng(prepareTipMask(grayTip(brush.tip)));
          files.push({ name: 'brushes/' + tipName, data: tipBytes });
          manifest.push({ path: 'brushes/' + tipName, type: 'brushes', md5: util.md5(tipBytes) });
        }
        const scaleOverride=Number.isFinite(opts.sizeScale) && opts.sizeScale>0 && opts.sizeScale!==1;
        let xml = rawPresetXml(brush, { skipDiameter: scaleOverride }) || brush._rawXml;
        if (brush.eraser !== undefined) xml = setParam(xml, 'EraserMode', brush.eraser ? 'true' : 'false');
        if (opts.noTextureBake === true) xml = setParam(xml, 'Texture/Pattern/Enabled', 'false');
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
              tag=tag.replace(/(\bdiameter=")([0-9.eE+-]+)(")/g,function(_,a,n,c){return a+Math.min(5000,Number(n)*sizeFactor).toFixed(3)+c;});
              tag=tag.replace(/(\bscale=")([0-9.eE+-]+)(")/g,function(_,a,n,c){return a+(Number(n)*sizeFactor).toFixed(6)+c;});
            }
            if(spacingOverride){
              tag=tag.replace(/(\bspacing=")[^"]*(")/g,function(_,a,c){return a+(opts.spacingOverride/100).toFixed(4)+c;});
              tag=tag.replace(/\buseAutoSpacing="[^"]*"/g,'useAutoSpacing="0"');
            }
            if (tipName) tag=tag.replace(/\bfilename="[^"]*"/g,function(){return 'filename="'+tipName+'"';});
            return tag;
          });
          xml=setParam(xml,'brush_definition',patched);
        }
        if(opts.pressure!==undefined) {
          xml=setParam(xml,'PressureSize',String(!!brush.pressureSize));
          xml=setParam(xml,'SizeUseCurve',String(!!brush.pressureSize));
          xml=setParam(xml,'PressureOpacity',String(!!brush.pressureOpacity));
          xml=setParam(xml,'OpacityUseCurve',String(!!brush.pressureOpacity));
        }
        const oldName = (function () {
          const m = /requiredBrushFile">\s*<!\[CDATA\[([^\]]*)\]\]/.exec(xml) || /requiredBrushFile">([^<]*)</.exec(xml);
          return m ? m[1].trim() : '';
        })();
        if (oldName && tipName) xml = xml.split(oldName).join(tipName);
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
        let patternName = null, patBytes = null;
        if (brush.hasTexture && opts.noTextureBake !== true && brush._kritaPattern) {
          patternName = asciiBase + '_tex.png';
          patBytes = makePatternPng(brush._kritaPattern);
          files.push({ name: 'patterns/' + patternName, data: patBytes });
          manifest.push({ path: 'patterns/' + patternName, type: 'patterns', md5: util.md5(patBytes) });
        } else if (brush.hasTexture && opts.noTextureBake !== true) {
          warnings.push((brush.name || '未命名') + '：缺少纹理原图，Krita重建时禁用纹理');
        }
        xml = pngPresetXml(brush, tipName, tip.w, tip.h, patternName, patBytes);
      } else {
        xml = circlePresetXml(brush);
        if (brush.hasTexture && opts.noTextureBake !== true) warnings.push((brush.name || '未命名') + '：Krita过程笔尖分支未附加纹理图');
      }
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

  const api = { isKpp, parseKpp, writeKpp, writeBundle, sensorPointsFor, colorJitterSensors };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { krita: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
