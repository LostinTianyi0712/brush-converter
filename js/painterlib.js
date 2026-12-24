/* Corel Painter 笔刷库（.brushlibrary / .brushcategory）读取
 *  - 本质是 ZIP：<序号 分类>/<笔刷>.{xml,nib,stk}
 *  - .xml 是完整参数（radius / min-radius-fraction / advance / opacity / flow / base-angle / thinness / random-size …）
 *  - .nib 是小尺寸 JPEG（暗色 dab 画在浅灰底），反相取 alpha 得到笔尖
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const jpeg = isNode ? require('./jpeg.js') : root.BC.jpeg;

  const generic = isNode ? require('./genericbrush.js') : root.BC.genericBrush;

  function isLegacyDefinition(bytes) {
    return generic.isPainterXml(bytes) &&
      /<(?:brush|brushvariant|variant)(?=[\s/>])/i.test(util.utf8Decode(bytes.subarray(0, 8192)));
  }

  function hasDefinitions(entries) {
    const files = entries.filter(e => !e.dir);
    const paths = new Set(files.map(e => e.name.toLowerCase()));
    const xml = files.filter(e => /\.xml$/i.test(e.name));
    if (xml.some(e => paths.has(e.name.slice(0, -4).toLowerCase() + '.nib'))) return true;
    // A library can start with a manifest. Bound decompression during detection.
    let budget = 4 * 1024 * 1024;
    for (const e of xml) {
      if (e.size > Math.min(budget, 1024 * 1024)) continue;
      budget -= e.size;
      try {
        const bytes = e.data();
        if (isDefinition(bytes) || isLegacyDefinition(bytes)) return true;
      } catch (_) { /* Another entry can still carry a usable brush. */ }
    }
    return false;
  }

  function isLibraryZip(bytes, entries) {
    if (!zip.isZip(bytes)) return false;
    try { entries = entries || zip.read(bytes); } catch (e) { return false; }
    return entries.some(e => !e.dir && /\.(brushlibrary|brushcategory)$/i.test(e.name)) || hasDefinitions(entries);
  }

  // Keep the original XML for editing. Match complete quoted values so
  // comments and vendor strings cannot supply brush parameters.
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<([\w:.-]+)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/g;
  const attributes = /\s([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  function isDefinition(bytes) {
    const text = util.utf8Decode(bytes.subarray(0, 8192));
    const head = text.replace(/<!--[\s\S]*?-->|<\?[\s\S]*?\?>/g, '');
    return /^\s*(?:<!DOCTYPE\s+painter-brush-definition[^>]*>\s*)?<painter-brush-definition(?=[\s/>])/.test(head);
  }

  function parameterSections(xml) {
    const sections = Object.create(null);
    for (const [tag, name] of xml.matchAll(tags)) {
      if (!name || sections[name]) continue;
      const fields = Object.create(null);
      for (const [, key, , double, single] of tag.matchAll(attributes)) fields[key] = double ?? single;
      sections[name] = fields;
    }
    // Flat fragments are also accepted by the legacy parameter reader.
    const fallback = sections['painter-brush-definition'] || Object.values(sections)[0] || {};
    return {
      format: sections['format-control-parameters'] || fallback,
      physical: sections['physical-brush-parameters'] || fallback,
      dab: sections['dab-application-parameters'] || fallback,
      stroke: sections['stroke-path-parameters'] || fallback
    };
  }
  function num(v, d) { const n = Number(v); return isFinite(n) ? n : d; }
  function flowPctOf(v) {
    const n = Number(v);
    if (!isFinite(n)) return NaN;
    return Math.max(0, Math.min(1, n > 1 ? n / 400 : n));
  }

  // Values through 1 are read as fractions. Keep that form when the
  // 400-point scale would overlap it, and avoid rounding back across 1.
  function encodeFlow(flowPct) {
    const fraction = flowPct === undefined ? 1 : Math.max(0, Math.min(1, flowPct));
    const scaled = fraction * 400;
    if (scaled <= 1) return String(fraction);
    const rounded = scaled.toFixed(1);
    return Number(rounded) === scaled ? rounded : String(scaled);
  }

  function nibAlpha(bytes) {
    let img;
    try { img = jpeg.decode(bytes); } catch (e) { return null; }
    const w = img.width, h = img.height, n = w * h;
    const rgba = new Uint8Array(n * 4);
    // 背景色取全图最大亮度：某些 nib 的角落就是深色 dab（实心/满覆盖纹理），
    // 取 (0,0) 会把整张笔尖清零。全图最大值对绝大多数 nib 与原行为一致
    // （David Gell 573 支实测平均差 0.9/255，仅 2 支从全零恢复动态范围）。
    let bg = 0;
    for (let i = 0; i < n; i++) {
      const lum = (img.rgba[i * 4] + img.rgba[i * 4 + 1] + img.rgba[i * 4 + 2]) / 3;
      if (lum > bg) bg = lum;
    }
    // A fully opaque black dab may cover every pixel: there is no background
    // sample in that NIB. The generated NIB convention uses a 220-gray backing.
    if (bg <= 8) bg = 220;
    const scale = 255 / bg;
    for (let i = 0; i < n; i++) {
      const lum = (img.rgba[i * 4] + img.rgba[i * 4 + 1] + img.rgba[i * 4 + 2]) / 3;
      const a = Math.max(0, Math.min(255, Math.round((bg - lum) * scale)));
      rgba[i * 4] = 0; rgba[i * 4 + 1] = 0; rgba[i * 4 + 2] = 0; rgba[i * 4 + 3] = a;
    }
    return { w: w, h: h, rgba: rgba };
  }

  function parseXml(xml, categories) {
    const {format, physical, dab, stroke} = parameterSections(String(xml));
    const cat = format['variant-name'] || '';
    const radius = num(physical.radius, 8);
    const minFrac = num(physical['min-radius-fraction'], 1);
    const advance = String(stroke.advance ?? '').trim() === '' ? 0.1 : num(stroke.advance, 0.1);
    const opacity = num(dab.opacity, 1);
    const flow = num(stroke.flow, 100);
    const angle = num(physical['base-angle'], 0);
    const thinness = num(physical.thinness, 1);
    const spread = num(physical.spread, 1);
    const jitter = num(stroke.jitter, 0);
    const randomSize = num(physical['random-size'], 0);
    const hardness = num(physical.hardness, 1);
    const smoothing = num(dab.smoothing, 1);
    const grain = num(dab.grain, 0);
    const wetness = num(dab.wetness, 0);
    const sizePx = Math.max(1, Math.min(3000, radius * 2));
    return {
      sizePx,
      spacingPct: advance >= 0 ? Math.min(1000, advance * 100) : 1,
      opacity: Math.max(0, Math.min(1, opacity)),
      flowPct: flowPctOf(flow),
      minSizeRatio: Math.max(0, Math.min(1, minFrac)),
      minOpacityRatio: 0,
      angle: angle,
      roundness: Math.max(1, Math.min(100, thinness * 100)),
      hardness: Math.max(0, Math.min(1, hardness)),
      sizeJitterPct: Math.max(0, Math.min(200, randomSize * 100)),
      scatterPct: Math.max(0, Math.min(1000, jitter * 100)),
      scatterOn: jitter > 0.01,
      smoothingStrength: Math.max(0, Math.min(1, smoothing / 2)),
      hasTexture: grain > 0.01,
      textureDepth: Math.max(0, Math.min(1, grain)),
      wetEdgesOn: wetness > 0.5,
      pressureSize: minFrac < 0.99,
      spread: spread,
      _painterVariant: cat
    };
  }

  function parseDefinition(bytes, fileName) {
    const name = (fileName || 'Painter').split(/[\\/]/).pop().replace(/\.[^.]+$/, '');
    const brush = Object.assign(parseXml(util.utf8Decode(bytes)), {
      name, source:'painter', tip:null, _painterXml:bytes, _painterRaw:{xml:bytes}
    });
    brush._rawBrushState = util.brushFingerprint(brush);
    return {brushes:[brush], warnings:['单独的 Painter XML 缺少配套 NIB，转换时按参数生成笔尖']};
  }

  function parseLibrary(bytes, fileName) {
    let z = bytes;
    let entries = zip.read(z);
    // 外层 ZIP 里套 .brushlibrary
    const innerEntry = entries.find(function (e) { return /\.(brushlibrary|brushcategory)$/i.test(e.name); });
    if (innerEntry) {
      z = innerEntry.data();
      entries = zip.read(z);
    }
    const files = Object.create(null), nibNames = new Map(), warnings = [];
    for (const e of entries) {
      if (e.dir || !/\.(xml|nib)$/i.test(e.name)) continue;
      if (/\.nib$/i.test(e.name)) nibNames.set(e.name.toLowerCase(), e.name);
      files[e.name] = e.data();
    }
    const brushes = [];
    const names = Object.keys(files).filter(function (n) { return /\.xml$/i.test(n); });
    for (const path of names) {
      const base = path.replace(/^.*\//, '').replace(/\.xml$/i, '');
      const dir = path.indexOf('/') >= 0 ? path.slice(0, path.lastIndexOf('/')) : '';
      const category = dir.replace(/^\d+\s*/, '') || 'Painter';
      const nibKey = path.replace(/\.xml$/i, '.nib');
      const nibPath = files[nibKey] ? nibKey : nibNames.get(nibKey.toLowerCase());
      const tip = files[nibPath] ? nibAlpha(files[nibPath]) : null;
      if (!isDefinition(files[path])) {
        if (isLegacyDefinition(files[path])) {
          const parsed = generic.parsePainter(files[path], path);
          for (const b of parsed.brushes) brushes.push({...b, category, tip});
          for (const warning of parsed.warnings) if (!warnings.includes(warning)) warnings.push(warning);
          continue;
        }
        if (!nibPath) continue;
      }
      const params = parseXml(util.utf8Decode(files[path]));
      const one = Object.assign({
        name: base,
        category: category,
        tip: tip,
        source: 'painter',
        _painterPath: path,
        _painterRaw: { xml: files[path], nib: files[nibPath] || null, category: category }
      }, params, { name: base, category: category, tip: tip });
      /* 【minor-fix】convert.makePainter 在「参数被改过」时会显式清掉 _painterRaw
         （否则原 XML 会把编辑吞掉），于是写侧只能退回 brushXml 骨架——
         除本工具映射的 12 个属性外，delta-angle / spread / bristle-fraction /
         min-grain / max-grain / wet / merge-mode / stroke-opacity / damping
         以及引擎私有子元素全部被写常量砸掉（实测改一项参数 17/40 失真）。
         这里把「原始 XML 文本 + NIB 字节」另存一份下划线字段（fingerprint 不计入），
         写侧就能在原 XML 上做属性级 patch，而不是整块重建。 */
      one._painterXml = files[path];
      one._painterNib = files[nibPath] || null;
      one._painterNibTipState = tip ? util.brushFingerprint({ tip: tip }) : null;
      brushes.push(one);
    }
    brushes.forEach(function (b) { b._rawBrushState = util.brushFingerprint(b); });
    return {
      brushes: brushes,
      warnings: brushes.length ? warnings : ['Painter 库里没有读到笔刷 XML']
    };
  }

  // A zero step cannot advance the stroke. Keep the legacy 1% fallback
  // for zero, but retain positive sub-percent advances in the XML.
  function strokeAdvance(brush) {
    const pct = brush.spacingPct === undefined ? 25 : brush.spacingPct;
    return pct > 0 ? Math.max(0.001, pct / 100) : 0.01;
  }

  // Preserve the usual decimal spelling for simple settings, with extra
  // places when truncation would move a slider or zero a weak setting.
  function decimal(value, places) {
    const short = value.toFixed(places);
    return Math.abs(Number(short) - value) < 1e-9 ? short : value.toFixed(8);
  }

  /* 生成 Painter 真实结构的笔刷 XML（subset；nib 无法凭空生成，写入时附 PNG 素材） */
  function brushXml(brush) {
    const radius = Math.max(0.5, (brush.sizePx || 40) / 2);
    const minFrac = brush.minSizeRatio === undefined ? 1 : brush.minSizeRatio;
    const advance = strokeAdvance(brush);
    const opacity = brush.opacity === undefined ? 1 : brush.opacity;
    const flow = encodeFlow(brush.flowPct);
    const angle = brush.angle || 0;
    const thin = (brush.roundness === undefined ? 100 : brush.roundness) / 100;
    const hardness = brush.hardness === undefined ? 1 : brush.hardness;
    const grain = brush.textureDepth === undefined ? 0 : brush.textureDepth;
    const randSize = (brush.sizeJitterPct || 0) / 100;
    const jitter = (brush.scatterPct || 0) / 100;
    const NL = String.fromCharCode(10);
    const a = function (k, v) { return '		' + k + '="' + v + '"'; };
    return [
      '<?xml version="1.0"?>',
      '<!-- Painter Brush Definition (generated by brushconv) -->',
      '<painter-brush-definition>',
      '	<format-control-parameters substitution-table="-1" substitution-index="-1" version-number="10.0" variant-name="' + esc(brush.name || 'brush') + '">',
      '	</format-control-parameters>',
      '	<brush-type-parameters dab-type="Circular" dab-flags="NewFormat" brush-source="Color" stroke-type="Single" pen-type="Drop" behavior-flags="' + (grain > 0 ? 'Grain' : '') + '" pen-control-flags="">',
      '	</brush-type-parameters>',
      '	<physical-brush-parameters',
      a('radius', decimal(radius, 2)),
      a('min-radius-fraction', decimal(minFrac, 3)),
      a('radius-log', '1.05'),
      a('base-angle', decimal(angle, 1)),
      a('delta-angle', '0.0'),
      a('thinness', decimal(thin, 2)),
      a('spread', '1.0'),
      a('bristle-fraction', '0.5'),
      a('random-size', decimal(randSize, 2)),
      a('hardness', decimal(hardness, 2)),
      '		dab-opacity="' + decimal(opacity, 2) + '">',
      '	</physical-brush-parameters>',
      '	<dab-application-parameters',
      '		opacity="' + decimal(opacity, 2) + '"',
      '		grain="' + decimal(grain, 2) + '"',
      '		min-grain="0.0" max-grain="1.0"',
      '		smoothing="1.0"',
      '		wet="False"',
      '		merge-mode="0" stroke-opacity="1.0">',
      '	</dab-application-parameters>',
      '	<stroke-path-parameters',
      '		advance="' + decimal(advance, 3) + '"',
      '		flow="' + flow + '"',
      '		jitter="' + decimal(jitter, 2) + '"',
      '		damping="0.5">',
      '	</stroke-path-parameters>',
      '</painter-brush-definition>'
    ].join(NL);
  }

  function esc(x) { return String(x).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'); }

  // Only patch changed controls. In particular, a missing optional
  // attribute is not an invitation to write the reader's fallback value.
  function patchPainterXml(xmlText, brush) {
    const original = parseXml(xmlText);
    const changes = new Map();
    function put(section, key, field, encode) {
      const value = brush[field];
      if (!Number.isFinite(value) || Math.abs(value - original[field]) < 1e-9) return;
      if (!changes.has(section)) changes.set(section, new Map());
      changes.get(section).set(key, encode(value));
    }
    const physical = 'physical-brush-parameters';
    const dab = 'dab-application-parameters';
    const stroke = 'stroke-path-parameters';
    put(physical, 'radius', 'sizePx', v => decimal(Math.max(0.5, v / 2), 2));
    put(physical, 'min-radius-fraction', 'minSizeRatio', v => decimal(v, 3));
    put(physical, 'base-angle', 'angle', v => decimal(v, 1));
    put(physical, 'thinness', 'roundness', v => decimal(v / 100, 2));
    put(physical, 'random-size', 'sizeJitterPct', v => decimal(v / 100, 2));
    put(physical, 'hardness', 'hardness', v => decimal(v, 2));
    put(dab, 'opacity', 'opacity', v => decimal(v, 2));
    put(dab, 'grain', 'textureDepth', v => decimal(v, 2));
    put(stroke, 'advance', 'spacingPct', () => decimal(strokeAdvance(brush), 3));
    put(stroke, 'flow', 'flowPct', encodeFlow);
    put(stroke, 'jitter', 'scatterPct', v => decimal(v / 100, 2));
    if (!changes.size) return xmlText;

    function additions(fields) {
      return Array.from(fields, ([key, value]) => ' ' + key + '="' + value + '"').join('');
    }
    const xml = xmlText.replace(tags, (tag, name) => {
      const fields = changes.get(name);
      if (!fields) return tag;
      changes.delete(name);
      const patched = tag.replace(attributes, (attr, key, quoted) => {
        if (!fields.has(key)) return attr;
        const value = fields.get(key);
        fields.delete(key);
        return attr.slice(0, 1 - quoted.length) + value + quoted[0];
      });
      return patched.replace(/\/?>$/, end => additions(fields) + end);
    });
    if (!changes.size) return xml;
    const sections = Array.from(changes, ([name, fields]) => '<' + name + additions(fields) + '/>').join('');
    return xml.replace(/<\/painter-brush-definition\s*>/, end => sections + end);
  }

  /* 把笔尖 alpha 画成 Painter nib 约定：浅灰底 + 深色 dab，再编码成 JPEG */
  function nibFromTip(tip, size) {
    let jpegEncode;
    try { jpegEncode = isNode ? require('./jpegEncode.js') : root.BC.jpegEncode; } catch (e) { return null; }
    if (!jpegEncode || !tip || !tip.rgba) return null;
    const n = size || 30;
    const rgba = new Uint8Array(n * n * 4);
    const src = tip.rgba, sw = tip.w, sh = tip.h;
    // 非正方形笔尖（如细长条、扁刷）等比居中放入方形 nib，保留长宽比不再强行拉伸。
    const side = Math.max(sw, sh);
    const ox = (side - sw) / 2, oy = (side - sh) / 2;
    for (let y = 0; y < n; y++) {
      const sy = Math.floor((y + 0.5) * side / n - oy);
      for (let x = 0; x < n; x++) {
        const sx = Math.floor((x + 0.5) * side / n - ox);
        const a = (sx >= 0 && sx < sw && sy >= 0 && sy < sh)
          ? src[(sy * sw + sx) * 4 + 3] / 255 : 0;
        const v = Math.round(220 - 220 * a);
        const o = (y * n + x) * 4;
        rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255;
      }
    }
    try { return { w: n, h: n, bytes: jpegEncode.encode(n, n, rgba, 60) }; } catch (e) { return null; }
  }

  function writeLibrary(brushes, categoryName) {
    const zipMod = isNode ? require('./zip.js') : root.BC.zip;
    const pngMod = isNode ? require('./png.js') : root.BC.png;
    /* ZIP 成员名按落盘基名清洗：反斜杠/斜杠/控制字符/保留设备名在这里都是
       路径或解压安全问题（Painter 库是整包导入，不能出现 ..\..\ 或 CON.xml）。 */
    const cat = util.fileBase(String(categoryName || 'BrushConv'), { illegal: '_', maxLen: 120, collapse: false, fallback: 'BrushConv' });
    const files = [];
    const readme = ['Corel Painter 笔刷分类（brushconv 生成）', '', '把整个 zip 改名为 .brushcategory 后拖进 Painter 窗口导入。', '说明：本包内每支笔刷都带 .xml 和 .nib（JPEG 笔尖），来自 Painter 的笔刷会原样复用原始 nib（无损）。', ''].join(String.fromCharCode(13, 10));
    files.push({ name: '说明.txt', data: util.utf8Encode(readme) });
    brushes.forEach(function (b, i) {
      const fallbackName = 'brush' + (i + 1);
      const nm = util.fileBase(String(b.name || fallbackName), { illegal: '_', maxLen: 120, collapse: false, fallback: fallbackName });
      const dir = (i + 1) + ' ' + cat;
      const raw = b._painterRaw;
      /* 源 XML 有三个来源，优先级从高到低：
         ① _painterRaw（未改参数，convert 保留）→ 原样复用；
         ② _painterXml（改过参数，convert 会清掉 ①）→ 在原 XML 上做属性级 patch；
         ③ 无源（外来笔刷）→ brushXml 骨架。 */
      const srcXml = (raw && raw.xml) || b._painterXml || null;
      if (srcXml) {
        const xmlOut = (raw && raw.xml)
          ? raw.xml                                   // ① 逐字节原样
          : util.utf8Encode(patchPainterXml(util.utf8Decode(srcXml), b));
        files.push({ name: dir + '/' + nm + '.xml', data: xmlOut });
        /* NIB 也尽量保原字节：笔尖像素没变（指纹一致）时没必要重新 JPEG 压一遍。 */
        const tipState = b.tip ? util.brushFingerprint({ tip: b.tip }) : null;
        const keepNib = (raw && raw.nib) ||
          (b._painterNib && b._painterNibTipState && tipState === b._painterNibTipState ? b._painterNib : null);
        if (keepNib) { files.push({ name: dir + '/' + nm + '.nib', data: keepNib }); return; }
        const tn0 = b.tip ? Math.max(b.tip.w || 0, b.tip.h || 0) : 0;
        const nib0 = nibFromTip(b.tip, tn0 >= 96 ? 50 : 30);
        if (nib0) files.push({ name: dir + '/' + nm + '.nib', data: nib0.bytes });
        else if (b.tip && b.tip.rgba) {
          const img = { w: b.tip.w, h: b.tip.h, rgba: b.tip.rgba };
          files.push({ name: dir + '/' + nm + '_tip.png', data: pngMod.encode(img.w, img.h, img.rgba) });
        }
        return;
      }
      files.push({ name: dir + '/' + nm + '.xml', data: util.utf8Encode(brushXml(b)) });
      const tn = b.tip ? Math.max(b.tip.w || 0, b.tip.h || 0) : 0;
      const nib = nibFromTip(b.tip, tn >= 96 ? 50 : 30);
      if (nib) files.push({ name: dir + '/' + nm + '.nib', data: nib.bytes });
      else if (b.tip && b.tip.rgba) {
        const img = { w: b.tip.w, h: b.tip.h, rgba: b.tip.rgba };
        files.push({ name: dir + '/' + nm + '_tip.png', data: pngMod.encode(img.w, img.h, img.rgba) });
      }
    });
    return zipMod.write(files);
  }

  const api = { hasDefinitions, isLegacyDefinition, isDefinition, parseDefinition, isLibraryZip, parseLibrary, parseXml, nibAlpha, writeLibrary, brushXml, nibFromTip, patchPainterXml };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { painterlib: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
