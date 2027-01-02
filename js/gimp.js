/* GIMP brush formats: .gbr (single brush) and .gih (brush pipe).
   Spec (GIMP gimpbrush-header.h): header_size, version, width, height,
   bytes, magic ("GIMP" as u32), spacing, name (NUL-terminated), pixel data.
   A .gih starts with a text line (pipe name), a line with the brush count
   (plus optional cell parameters), then that many .gbr-style entries. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;

  const MAGIC = 0x47494d50; // 'GIMP'
  const MAX_DIM = 10000;
  const BASE = 28;
  const V1_SPACING = 10;
  const PIPE_LINE_BYTES = 1024;

  function u32(b, o) { return util.u32(b, o); }
  function be32(n) { return new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]); }

  function readHeader(bytes, pos) {
    if (pos + 20 > bytes.length) return null;
    const headerSize = u32(bytes, pos);
    const version = u32(bytes, pos + 4);
    if (version < 1 || version > 3) return null;
    const minimum = version === 1 ? 20 : BASE;
    if (headerSize < minimum || headerSize > bytes.length - pos) return null;
    const width = u32(bytes, pos + 8);
    const height = u32(bytes, pos + 12);
    const bpp = u32(bytes, pos + 16);
    if (version >= 2 && u32(bytes, pos + 20) !== MAGIC) return null;
    if (!width || !height || width > MAX_DIM || height > MAX_DIM) return null;
    if (bpp !== 1 && bpp !== 2 && bpp !== 4) return null;
    let spacing = V1_SPACING;
    let nameStart = pos + 20;
    if (version >= 2) {
      spacing = u32(bytes, pos + 24);
      nameStart = pos + 28;
    }
    const nameLen = headerSize - (nameStart - pos);
    const nameBytes = bytes.subarray(nameStart, nameStart + Math.max(0, nameLen));
    let z = 0;
    while (z < nameBytes.length && nameBytes[z] !== 0) z++;
    const name = util.utf8Decode(nameBytes.subarray(0, z));
    return {
      headerSize: headerSize, version: version, width: width, height: height,
      bpp: bpp, spacing: spacing, name: name,
      dataStart: pos + headerSize
    };
  }

  function isGbr(bytes) {
    const h = readHeader(bytes, 0);
    return !!h;
  }

  /* 【第out轮】bpp=4 的 GIMP 笔刷是「彩色笔刷」（RGBA，落笔自带颜色），
     旧实现一律只取 alpha 通道压成灰度蒙版，等于把彩色笔刷静默降级成单色笔尖。
     GIMP 2.10 `gimpbrush-load.c` 对 bpp==4 走 gimp_brush_load_RGBA：四个通道全部保留。
     这里把原始 RGBA 原样交给上层（tip.rgba），灰度蒙版仍可用（tipToRGBA 会取 alpha），
     写回时由 writeGbr/writeGih 依据 pixelsOf 还原 bpp，不再假造 bpp=1。 */
  function toTip(bytes, h, warnings) {
    const count = h.width * h.height;
    const need = count * h.bpp;
    if (h.dataStart + need > bytes.length) {
      warnings.push('GIMP 笔刷像素数据不完整');
      return null;
    }
    const src = bytes.subarray(h.dataStart, h.dataStart + need);
    if (h.bpp === 4) {
      return { w: h.width, h: h.height, bpp: 4, rgba: new Uint8Array(src) };
    }
    const gray = new Uint8Array(count);
    if (h.bpp === 1) gray.set(src);
    else if (h.bpp === 2) { for (let i = 0; i < count; i++) gray[i] = src[i * 2]; }
    return { w: h.width, h: h.height, bpp: 1, data: gray };
  }

  function brushOf(h, tip, name) {
    const spacing = h.spacing > 0 ? h.spacing : 10;
    return {
      name: name || h.name || 'gimp brush',
      tip: tip,
      sizePx: tip ? Math.max(tip.w, tip.h) : Math.max(1, h.width, h.height),
      spacingPct: Math.max(1, Math.min(1000, spacing)),
      opacity: 1,
      hardness: 1,
      angle: 0,
      roundness: 100,
      pressure: false,
      pressureSize: false,
      minSizeRatio: 1,
      _rawGbrBpp: h.bpp,
      source: 'gimp'
    };
  }

  function parseGbr(bytes, fileName) {
    const warnings = [];
    const h = readHeader(bytes, 0);
    if (!h) throw new Error('不是有效的 GIMP .gbr 笔刷');
    const tip = toTip(bytes, h, warnings);
    if (!tip) warnings.push('笔刷像素解码失败');
    const one = brushOf(h, tip, h.name || (fileName || '').replace(/\.[^.]+$/, ''));
    one._rawFile = bytes;
    one._rawKind = 'gbr';
    one._rawBrushState = util.brushFingerprint(one);
    return { brushes: [one], warnings: warnings };
  }

  // Read just the first emitted cell. Dynamically generated pipes share
  // a canvas and spacing across all frames. Native groups can have mixed
  // cells and must not use this as a summary.
  function writtenFrame(bytes) {
    const titleEnd = bytes.indexOf(10);
    if (titleEnd < 0 || titleEnd > PIPE_LINE_BYTES) return;
    const end = bytes.indexOf(10, titleEnd+1);
    if (end < 0 || end-titleEnd > PIPE_LINE_BYTES+1) return;
    const h = readHeader(bytes, end+1);
    if (!h || h.version !== 2) return;
    return {w:h.width, h:h.height, spacing:h.spacing};
  }

  function parseGih(bytes, fileName) {
    const warnings = [];
    // text header: first line = pipe name, second line = count (+ params)
    let z = 0;
    while (z < bytes.length && bytes[z] !== 0x0a && z < PIPE_LINE_BYTES) z++;
    if (z >= bytes.length || bytes[z] !== 0x0a) throw new Error('不是有效的 GIMP .gih 笔刷（缺少文本头）');
    const pipeName = util.utf8Decode(bytes.subarray(0, z)).trim();
    let line2Start = z + 1;
    z = line2Start;
    while (z < bytes.length && bytes[z] !== 0x0a && z < line2Start + PIPE_LINE_BYTES) z++;
    if (z >= bytes.length || bytes[z] !== 0x0a) throw new Error('GIMP .gih 笔刷参数行不完整或过长');
    const line2 = util.utf8Decode(bytes.subarray(line2Start, z)).trim();
    const m = /^(\d+)/.exec(line2);
    if (!m) throw new Error('GIMP .gih 笔刷数量无效');
    const count = parseInt(m[1], 10);
    if (!count || count > 1000) throw new Error('GIMP .gih 笔刷数量异常');
    let pos = z + 1;
    const brushes = [];
    let cellW = 0, cellH = 0;
    for (let i = 0; i < count; i++) {
      const h = readHeader(bytes, pos);
      if (!h) { warnings.push('第 ' + (i + 1) + ' 个 GIH 笔刷头损坏，已停止'); break; }
      const tip = toTip(bytes, h, warnings);
      if (!tip) break; // Don't treat a truncated last cell as a complete native pipe.
      const fallback = (pipeName || (fileName || '').replace(/\.[^.]+$/, '')) + '-' + (i + 1);
      const name = h.name || fallback;
      const cell = brushOf(h, tip, name);
      /* 写回时要还原 cell 头的版本：v1 头没有 magic/spacing，长度也不同 */
      cell._cellVersion = h.version;
      /* cell 名可能是空串（GIMP 导出的 pipe 常见）：空名 + NUL 就是 headerSize=29。
         旧写端用「管道名-序号」补出一个名字，头立刻从 29 变成 29+长度，
         整条 pipe 的字节全部偏移。这里记住原始名，只有用户真的改过名字才用新名。 */
      cell._cellName = h.name;
      cell._nameAuto = fallback;
      if (i === 0) { cellW = h.width; cellH = h.height; }
      brushes.push(cell);
      pos = h.dataStart + h.width * h.height * h.bpp;
    }
    if (!brushes.length) warnings.push('GIH 中没有可用笔刷');
    /* 【第189轮】sel0:random 且多 cell 的 pipe 是「散布笔刷」：这些 cell 是同一个笔尖的
       偏移副本，GIMP 里仍然是**一支**笔刷（每次落笔随机挑一个 cell）。
       上层据此区分「N 个 cell」与「N 支笔刷」——否则散布笔刷会被误当成多支。 */
    const scatterPipe = /sel0:random/i.test(line2) && count > 1;
    /* 头部参数表随管道一起保存：写回时要按源 token 原样还原
       （sel0/step/dim/cols/rows/placement/未知项），不再一律套常量模板。 */
    const params = parsePipeParams(line2);
    const rawGroup = { bytes: bytes, count: brushes.length, declaredCount: count, name: pipeName, line2: line2, params: params, cellW: cellW, cellH: cellH, cellsStart: z + 1 };
    brushes.forEach(function (b, index) {
      b._rawFile = bytes; b._rawKind = 'gih';
      b._rawGroup = rawGroup; b._rawGroupIndex = index;
      b._rawBrushState = util.brushFingerprint(b);
    });
    // A GIH is a single logical resource. Keep every frame available to
    // editors and native passthrough, including recoverable partial pipes.
    const gihPipe = describeGihPipe(rawGroup);
    const singleAxis = gihPipe.complete && gihPipe.validLayout && gihPipe.dimensions === 1 && count > 1;
    return { brushes, warnings, pipeName, scatterPipe, gihPipe,
      ...(singleAxis && gihPipe.selectors[0] === 'pressure' ? {pressurePipe:true} : {}),
      ...(singleAxis && gihPipe.selectors[0] === 'angular' ? {directionPipe:true} : {}) };
  }

  function describeGihPipe(group) {
    const {map, tokens} = group.params;
    const integer = v => /^[0-9]+$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : 0;
    const dimensions = integer(map.dim);
    const ranks = [], selectors = [];
    // The bounded token list, not an untrusted dimension field, limits iteration.
    const fields = tokens.filter(t => /^(dim|ncells|rank[0-9]+|sel[0-9]+)$/.test(t.key));
    const axes = fields.filter(t => /^sel/.test(t.key)).length;
    let valid = dimensions > 0 && dimensions === axes &&
      fields.filter(t => /^rank/.test(t.key)).length === axes &&
      new Set(fields.map(t => t.key)).size === fields.length &&
      (map.ncells === undefined || integer(map.ncells) === group.declaredCount);
    let product = 1;
    for (let i = 0; i < Math.min(dimensions, axes); i++) {
      const rank = integer(map['rank' + i]), selector = map['sel' + i] || '';
      ranks.push(rank);
      selectors.push(selector);
      product *= rank;
      if (!rank || !/^(constant|incremental|angular|velocity|random|pressure|xtilt|ytilt)$/.test(selector)) valid = false;
    }
    return { name:group.name, frameCount:group.count, declaredCount:group.declaredCount,
      complete:group.count === group.declaredCount, dimensions, ranks, selectors,
      validLayout:valid && product === group.declaredCount };
  }

  // GIH can contain differently sized GBRs. Edit the big-endian spacing
  // fields directly instead of rebuilding/cropping any frame. The separate
  // "step" header token is not the brush spacing GIMP loads from the first GBR.
  function patchGihSpacing(group, spacing) {
    const src = group.bytes;
    let pos = group.cellsStart;
    if (!src || !Number.isInteger(pos)) return null;
    const fields = [];
    for (let i = 0; i < group.declaredCount; i++) {
      const h = readHeader(src, pos);
      if (!h || h.version !== 2) return null;
      fields.push(pos + 24);
      pos = h.dataStart + h.width * h.height * h.bpp;
      if (pos > src.length) return null;
    }
    const out = new Uint8Array(src);
    const view = new DataView(out.buffer);
    const value = Math.max(1, Math.min(1000, Math.round(spacing)));
    for (const field of fields) view.setUint32(field, value, false);
    return out;
  }

  function cstr(str) {
    const b = util.utf8Encode(String(str || ''));
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
  }

  /* 笔尖像素的「原样形态」：彩色笔刷走 RGBA(bpp4)，其余走 8-bit 灰度(bpp1)。
     旧写端一律 be32(1)，把彩色笔刷写成灰度蒙版 —— 这是「写侧恒用常量」的典型：
     读侧明明还有 rgba，写侧硬编码 bpp=1，往返一次颜色就没了。 */
  function pixelsOf(brush) {
    const tip = brush && brush.tip;
    if (!tip) throw new Error('该笔刷没有笔尖图像');
    if (tip.data && tip.w > 0 && tip.h > 0) return { w: tip.w, h: tip.h, bpp: 1, data: util.tipGray8(tip) || tip.data };
    if (tip.rgba && tip.w > 0 && tip.h > 0) {
      /* 只有**源本身就是彩色 GBR/GIH**（_rawGbrBpp===4）才保留 RGBA；其余一律按笔尖蒙版写灰度——
         这是项目既有约定（GIMP 里落笔用前景色而不是笔刷自带颜色），不能按像素是否带色自动升级。 */
      const keepColor = brush._rawGbrBpp === 4;
      if (!keepColor) {
        const n = tip.w * tip.h, gray = new Uint8Array(n);
        for (let i = 0; i < n; i++) gray[i] = tip.rgba[i * 4 + 3];
        return { w: tip.w, h: tip.h, bpp: 1, data: gray };
      }
      return { w: tip.w, h: tip.h, bpp: 4, data: tip.rgba };
    }
    throw new Error('该笔刷没有笔尖图像');
  }

  function buildGbrPixels(name, w, h, spacing, bpp, data, version) {
    /* 空名是合法的（GIMP 导出的 pipe cell 常常只有 NUL）：不能把 '' 兜底成 'brush'，
       否则 headerSize 从 29 变成 34，后面每个 cell 的偏移全部错位。 */
    const nm = (name === undefined || name === null) ? 'brush' : String(name);
    const nameBytes = cstr(Array.from(nm).slice(0, 120).join(''));
    /* 旧版（version 1）GBR 头只有 header_size/version/w/h/bpp 五个 u32 + 名字，
       没有 magic 和 spacing。GIMP 2.10 仍然直接读 v1，Krita 自带的若干 pipe
       （moo-bubbler / vegetal_stylised / RGBA anim …）就是 v1 cell。
       旧写端恒写 v2，往返一次头就从 20+N 变成 28+N，字节不再一致。 */
    if (version === 1) {
      const headerSize1 = 20 + nameBytes.length;
      const head1 = util.concat([be32(headerSize1), be32(1), be32(w), be32(h), be32(bpp)]);
      return util.concat([head1, nameBytes, data]);
    }
    const headerSize = BASE + nameBytes.length;
    const head = util.concat([
      be32(headerSize),
      be32(2), // version
      be32(w), be32(h),
      be32(bpp),
      be32(MAGIC),
      be32(spacing)
    ]);
    return util.concat([head, nameBytes, data]);
  }

  function buildGbr(brush) {
    const px = pixelsOf(brush);
    const w = px.w, h = px.h, bpp = px.bpp, data = px.data;
    if (data.length !== w * h * bpp) throw new Error('笔尖数据尺寸不符');
    const spacing = Math.max(1, Math.min(1000, Math.round(brush.spacingPct === undefined ? 10 : brush.spacingPct)));
    return buildGbrPixels(brush.name || 'brush', w, h, spacing, bpp, data);
  }

  function writeGbr(brush) { return buildGbr(brush); }

  // At full tool strength GIMP's gimp_gegl_combine_mask_weird updates the
  // canvas mask by d += (1-d)*a. A flat stamp repeated n times therefore
  // deposits 1-(1-a)^n. Approximate a separate stroke opacity by solving
  // that equation at the mean mask coverage, not by multiplying every dab
  // by the stroke opacity. A single gain preserves the relative mask tones.
  function strokeOpacityGain(brush, singleGbr = false) {
    const { opacity, spacingPct, tip } = brush;
    // Without an explicit deposition rate leave the original mask intact.
    const flow = brush.flowPct;
    if (brush.source === 'gimp' || brush._rawGbrBpp === 4 ||
        !Number.isFinite(flow) || !Number.isFinite(opacity) || !Number.isFinite(spacingPct) ||
        !(opacity > 0 && opacity < 1 && flow > 0 && flow <= 1 && spacingPct > 0)) return null;
    const repeats = 100 / Math.max(1, Math.round(spacingPct));
    // One unpaired GBR loses position jitter entirely. A single lateral
    // stamp is spread over a band 1 + 2 * radius diameters wide. Use
    // that lower source hit density, while the output still overprints
    // at the original interval. A GIH already has displaced cells.
    let spread = 1;
    if (brush.scatterOn) {
      if (!singleGbr || brush.dualOn || brush.scatterBothAxes || brush.scatterCount !== 1 ||
          brush.countJitterPct || !(brush.scatterPct > 0) || !Number.isFinite(brush.scatterPct)) return null;
      spread += 2 * brush.scatterPct / 100;
    }
    if (repeats / spread < 2) return null;
    const { w, h } = tip;
    const alpha = tip.rgba || tip.data;
    const stride = tip.rgba ? 4 : 1;
    if (!alpha || alpha.length !== w * h * stride) return null;
    const area = Math.max(w, h) ** 2;
    let coverage = 0, peak = 0, count = 0, mx = 0, my = 0;
    for (let p = 0, i = stride - 1; i < alpha.length; p++, i += stride) {
      const v = alpha[i];
      if (!v) continue;
      mx += (p % w + 0.5) * v;
      my += (Math.floor(p / w) + 0.5) * v;
      peak = Math.max(peak, v);
      coverage += v;
      count++;
    }
    // A sparse or displaced motif may never overlap its next impression.
    // Require two expected hits and a centroid within one equivalent radius.
    if (count * repeats < Math.max(2, spread) * area) return null;
    const offsetSq = (mx / coverage - w / 2) ** 2 + (my / coverage - h / 2) ** 2;
    if (Math.PI * offsetSq > coverage / peak) return null;
    const mean = coverage / (255 * area);
    const deposited = -Math.expm1(repeats / spread * Math.log1p(-mean * flow));
    const gain = -Math.expm1(Math.log1p(-opacity * deposited) / repeats) / mean;
    return gain > 0 && gain < flow && peak * gain >= 0.5 ? gain : null;
  }

  // Horizontal and vertical line integrals of the final raster estimate
  // how much repeated stamping will fill in a low-coverage grain. Two
  // neighbouring supports need enough area to overlap before this model
  // is useful. Keep sparse stamps and their single-impression values.
  function grainOpacityMask(brush, base, movement) {
    const {w, h, rgba} = brush.tip;
    const flow = brush.flowPct ?? 1;
    const size = Math.max(w, h), area = size * size;
    const spread = brush.scatterOn ? 1 + 2 * (brush.scatterPct || 0) / 100 : 1;
    // GimpBrushCore switches to pixel stripes below a one-pixel step.
    // On an axial stroke at most one mark falls in each pixel column.
    const repeats = Math.min(size, 100 / Math.max(1, Math.round(brush.spacingPct))) / spread;
    if (!(repeats >= 2 && repeats <= 100 && flow > 0 && flow <= 1) ||
        !base?.rgba || !rgba || base.w !== w || base.h !== h) return null;
    function project(data) {
      const profile = new Float64Array(w + h);
      let sum = 0, peak = 0, count = 0;
      for (let i = 0; i < w * h; i++) {
        const v = data[4 * i + 3];
        if (!v) continue;
        sum += v;
        peak = Math.max(peak, v);
        count++;
        profile[i % w] += v;
        profile[w + Math.floor(i / w)] += v;
      }
      const scale = flow / (255 * size);
      const ink = gain => profile.reduce((s, v) =>
        s - Math.expm1(repeats * Math.log1p(-Math.min(1, gain * v * scale))), 0);
      return {sum, peak, count, ink};
    }
    const plain = project(base.rgba), marked = project(rgba);
    if (Math.min(plain.count, marked.count) <= area / 2 || !(marked.sum < plain.sum)) return null;
    const hits = repeats * marked.count / area;
    if (hits < 2) return null;
    const current = marked.ink(1);
    const ratio = marked.sum / plain.sum * (plain.ink(1) / current);
    if (!(ratio > 0 && ratio < 1)) return null;
    // One of the expected hits is the initial mark. The remaining hits
    // reproduce the ongoing stroke. Balance relative single and cumulative
    // errors in log space. The two terms are monotone in the mask gain.
    const target = current * Math.pow(ratio, movement);
    let low = 0, high = 1;
    for (let i = 0; i < 14; i++) {
      const v = (low + high) / 2;
      if (Math.log(v) + (hits - 1) * Math.log(marked.ink(v) / target) > 0) high = v;
      else low = v;
    }
    return scaledCoverage(rgba, flow, high * flow, marked);
  }

  // BRU f10 and f27 vary diameter and flow. A bare GBR has neither
  // control. For a scatter group with no reliable overlap estimate,
  // approximate its mean deposited area at the unmodified outer size.
  function scatterDoseMask(brush) {
    const {tip, opacity, flowPct:flow, scatterCount:count} = brush;
    const size = brush.sizeJitterPct / 100, jitter = (brush.flowJitterPct ?? 0) / 100;
    if (brush.source !== 'bru' || !brush.scatterOn || !(brush.scatterPct > 0) ||
        !(size > 0 && size <= 1 && jitter >= 0 && jitter <= 1) ||
        !(flow > 0 && flow <= 1 && opacity > 0 && opacity <= 1) ||
        !Number.isInteger(count) || count < 1 || count > 16 || brush.countJitterPct ||
        !tip.rgba || brush._rawGbrBpp === 4) return null;
    // Assuming uniform independent draws, E[(1-sU)^2] = 1-s+s²/3.
    const factor = count * opacity * (1 - size + size * size / 3) * (1 - jitter / 2);
    if (!(factor > 0 && factor < 1)) return null;
    let sum = 0, peak = 0, marks = 0;
    for (let i = 3; i < tip.rgba.length; i += 4) {
      const v = tip.rgba[i];
      if (v) { sum += v; peak = Math.max(peak, v); marks++; }
    }
    return sum ? scaledCoverage(tip.rgba, flow, factor * flow, {sum, peak, count:marks}) : null;
  }

  // ABR minimumDiameter bounds the Size Jitter range even without a
  // pressure sensor. A static stamp cannot choose a new size at every dab.
  // Integrate over diameters with Simpson's rule, exact for the area of a
  // uniformly scaled tip. Never add ink outside the original artwork.
  function sizeJitterMask(brush) {
    const {tip, spacingPct, sizeJitterPct, _abrSizeFloor:floor} = brush;
    if (brush.source !== 'abr' || brush.dualOn || brush.hasTexture || brush.scatterCount !== 1 ||
        brush.countJitterPct || (brush.scatterOn && brush._abrSampledMainInterpolate === false) ||
        (brush.dynamicsControlSize !== 0 && brush.dynamicsControlSize !== 2) ||
        !(floor >= 0 && floor < 1) || !Number.isFinite(floor) || !(sizeJitterPct > 0 && sizeJitterPct <= 100) ||
        !(spacingPct > 0 && spacingPct <= 100) || (brush.flowPct !== undefined && brush.flowPct !== 1) ||
        (brush.opacity !== undefined && brush.opacity !== 1) || !tip.rgba || brush._rawGbrBpp === 4) return null;
    const {w,h,rgba} = tip;
    const range = (1 - floor) * sizeJitterPct / 100;
    if (Math.min(w, h) * range < 4) return null;
    const data = new Uint8Array(w * h);
    let mass = 0, count = 0, peak = 0;
    for (let i = 0; i < data.length; i++) {
      const v = data[i] = rgba[4 * i + 3];
      if (v) {mass += v; count++; peak = Math.max(peak, v);}
    }
    const area = 1 - range + range * range / 3;
    if (mass * area < 255 + count / 2 || peak * area < 2) return null;
    let dose = area;
    if (brush.scatterOn && brush.scatterPct > 0) {
      // A broad spray can already deposit more ink than the same stamp
      // moving down one narrow track. In that case keep its original tone.
      const spread = 1 + 2 * brush.scatterPct / 100;
      const repeats = 100 / Math.max(1, Math.round(spacingPct));
      const mean = mass / (255 * Math.max(w, h) ** 2);
      const line = -spread * Math.expm1(repeats * Math.log1p(-mean * area / spread));
      if (!(line > 0 && line < -Math.expm1(repeats * Math.log1p(-mean)))) return null;
      const gain = -Math.expm1(Math.log1p(-line) / repeats) / mean;
      dose = Math.sqrt(area * gain);
    }
    const mid = centeredMask(data, w, h, 1 - range / 2);
    const low = centeredMask(data, w, h, 1 - range);
    const weight = (v,i) => (v + 4 * Math.min(v,mid[i]) + Math.min(v,low[i])) / 6;
    let integral = 0;
    for (let i = 0; i < data.length; i++) integral += weight(data[i],i);
    // Reallocate the part clipped by holes as a convex mixture with the
    // original stamp. Preserve every nonzero sample and its upper bound.
    const target = mass * dose;
    const mix = target > integral ? (target - integral) / (mass - integral) : 0;
    const gain = Math.min(1, target / integral);
    const out = new Uint8Array(rgba);
    for (let i = 0; i < data.length; i++) {
      if (data[i]) out[4 * i + 3] = Math.max(1, Math.round(mix * data[i] + (1 - mix) * gain * weight(data[i],i)));
    }
    return out;
  }

  function scaledCoverage(rgba, flow, desired, marked) {
    // Keep at least one fully covered pixel's worth of ink where available.
    // At 255 or more nonzero pixels the per-pixel floor already does this.
    // A smaller stamp can lose half a byte per pixel to rounding.
    const clickFloor = marked.count >= 255 ? 0 : (255 + marked.count / 2) / marked.sum;
    const gain = Math.max(desired, 2 / marked.peak, clickFloor);
    if (!(gain < flow)) return null;
    const out = new Uint8Array(rgba);
    let changed = false;
    for (let i = 3; i < out.length; i += 4) {
      if (!out[i]) continue;
      out[i] = Math.max(1, Math.round(out[i] * gain));
      if (out[i] < Math.round(rgba[i] * flow)) changed = true;
    }
    return changed ? out : null;
  }

  // A narrow, direction-following roller can be nearly transparent and
  // still leave disjoint marks. Its contact length is the short axis.
  // At a step at least that wide the stroke cap applies once per stamp.
  function rollerOpacityMask(brush) {
    const {tip, opacity, flowPct:flow, spacingPct} = brush;
    if (brush.source !== 'bru' || brush.bruRotationMode !== 1 || brush.dynamicsControlAngle !== 6 ||
        brush.angle || brush.angleJitterDeg || brush.sizeJitterPct || brush.spacingJitterPct ||
        brush.scatterOn || brush.dualOn || brush.flowJitterPct || brush.opacityJitterPct ||
        brush.roundness !== 100 || (brush.pressureSize && brush.minSizeRatio !== 1) ||
        brush._rawGbrBpp === 4 || !tip?.rgba || !(opacity > 0 && opacity < 1) ||
        !(flow > 0 && flow <= 1 && spacingPct > 0 && spacingPct <= 50) ||
        tip.w * 100 > tip.h * Math.min(spacingPct, Math.round(spacingPct))) return null;
    let sum = 0, peak = 0, count = 0;
    for (let i = 3; i < tip.rgba.length; i += 4) {
      const v = tip.rgba[i];
      if (v) { sum += v; peak = Math.max(peak, v); count++; }
    }
    return sum ? scaledCoverage(tip.rgba, flow, opacity * flow, {sum, peak, count}) : null;
  }

  function strokeOpacityMask(brush, singleGbr = false) {
    const gain = strokeOpacityGain(brush, singleGbr);
    if (gain === null || !brush.tip.rgba) return null;
    const { opacity, flowPct:flow } = brush;
    const { rgba } = brush.tip;
    const lut = new Uint8Array(256);
    for (let v = 1; v <= 255; v++) {
      const before = Math.max(1, Math.round(v * flow));
      // Keep all nonzero support. Also bound the single-click error:
      // |after - opacity*before| must be no larger than |before - opacity*before|.
      const clickFloor = Math.ceil((2 * opacity - 1) * before);
      lut[v] = Math.min(before, Math.max(1, clickFloor, Math.round(v * gain)));
    }
    const out = new Uint8Array(rgba);
    let changed = false;
    for (let i = 3; i < rgba.length; i += 4) {
      const v = rgba[i];
      if (!v) continue;
      out[i] = lut[v];
      if (out[i] < Math.max(1, Math.round(v * flow))) changed = true;
    }
    return changed ? out : null;
  }

  // A pipe's name is a single line, a GBR name is a C string. The GTP
  // reference must use that embedded name, not the sanitized disk name.
  // Only use an unambiguous pair within one directory (or one ZIP layer).
  function pairTools(items, bind) {
    const groups = new Map();
    for (const item of items) {
      const path = String(item.name || '').replace(/\\/g, '/').toLowerCase();
      if (!/\.(gbr|gih|gtp)$/.test(path)) continue;
      const stem = path.slice(0, -4);
      if (!groups.has(stem)) groups.set(stem, {tips:[], tools:[]});
      groups.get(stem)[path.endsWith('.gtp') ? 'tools' : 'tips'].push(item);
    }
    for (const {tips, tools} of groups.values()) {
      if (tips.length === 1 && tools.length === 1) bind(tips[0], tools[0]);
    }
  }

  // Read a bounded subset of GimpConfig. Never evaluate an expression, follow
  // a path, or let a nested property shadow one on the paint tool.
  function readConfig(bytes, limit) {
    if (!bytes || !bytes.length || bytes.length > limit) return null;
    const text = util.utf8Decode(bytes);
    const token = /\s+|#[^\r\n]*|[()]|"(?:[^"\\]|\\.)*"|[^\s()#"]+/gy;
    const stack = [[]];
    let offset = 0, spacingToken = null;
    while (offset < text.length) {
      const hit = token.exec(text);
      if (!hit) return null;
      offset = token.lastIndex;
      const value = hit[0], row = stack[stack.length-1];
      if (/^[\s#]/.test(value)) continue;
      if (value === '(') {
        if (stack.length > 12) return null;
        const child = [];
        row.push(child);
        stack.push(child);
      } else if (value === ')') {
        if (stack.length < 2 || !row.length) return null;
        stack.pop();
      } else {
        if (stack.length === 3 && stack[1][0] === 'tool-options' && row.length === 1 && row[0] === 'brush-spacing') {
          spacingToken = {start:hit.index, end:offset};
        }
        row.push(value);
      }
    }
    if (stack.length !== 1) return null;
    function props(rows) {
      const map = new Map();
      for (const row of rows) {
        if (!Array.isArray(row) || typeof row[0] !== 'string' || map.has(row[0])) return new Map();
        map.set(row[0], row.slice(1));
      }
      return map;
    }
    function scalar(map, key) {
      const args = map.get(key);
      return args && args.length === 1 && typeof args[0] === 'string' ? args[0] : null;
    }
    return {root:props(stack[0]), props, scalar, text, spacingToken};
  }

  // Dynamics are a separate GIMP resource. A round preview is only a
  // carrier for a dynamics file, never a tip extracted from the file.
  const dynamicOutputs = ['opacity','size','angle','color','force','hardness','aspect-ratio','spacing','rate','flow','jitter'];
  const dynamicSensors = ['pressure','velocity','direction','tilt','wheel','random','fade'];
  function parseGdyn(bytes) {
    const file = readConfig(bytes, 1024 * 1024);
    const invalid = () => { throw new Error('GIMP 动态文件无效或超出读取限制'); };
    if (!file) invalid();
    const {root, props, scalar} = file;
    const quoted = scalar(root,'name');
    if (!quoted || quoted.length > 1024 || !quoted.startsWith('"') || !quoted.endsWith('"')) invalid();
    const name = quoted.slice(1,-1).replace(/\\(["\\])/g,'$1');
    if (!name.trim()) invalid();
    const active = [], warnings = ['GIMP 动态文件不含笔尖、尺寸和间距，预览使用示意圆笔'];
    let count = 0, curves = false;
    for (const output of dynamicOutputs) {
      const rows = root.get(output + '-output');
      if (!rows) continue;
      const p = props(rows);
      if (!p.size) invalid();
      for (const sensor of dynamicSensors) {
        const key = 'use-' + sensor;
        if (!p.has(key)) continue;
        const value = scalar(p,key);
        if (value !== 'yes' && value !== 'no') invalid();
        count++;
        if (value === 'yes') {
          active.push(output + '/' + sensor);
          if (p.has(sensor + '-curve')) curves = true;
        }
      }
    }
    if (!count) invalid();
    const on = key => active.includes(key);
    const pressureSize = on('size/pressure'), pressureOpacity = on('opacity/pressure');
    const brush = {name, source:'gdyn', sizePx:30, spacingPct:10, roundness:100, hardness:1,
      opacity:1, pressureSize, pressureOpacity, pressure:pressureSize || pressureOpacity,
      pressureFlow:on('flow/pressure'), angleFollowStroke:on('angle/direction'),
      dynamicsControlAngle:on('angle/direction') ? 6 : 0, _rawGdyn:new Uint8Array(bytes)};
    const other = active.filter(k => !['size/pressure','opacity/pressure','flow/pressure','angle/direction'].includes(k));
    if (other.length || curves) warnings.push('仅原样保存 .gdyn 时保留原生曲线及其他联动' + (other.length ? '（' + other.join('、') + '）' : ''));
    return {brushes:[brush], warnings};
  }

  function writeGdyn(b) {
    const name = String(b.name || 'Dynamics').replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,200) || 'Dynamics';
    const lines = ['# GIMP dynamics file', '', '(name ' + JSON.stringify(name) + ')'];
    const follow = b.angleFollowStroke === true ||
      (b.angleFollowStroke !== false && b.dynamicsControlAngle === 6);
    const bindings = {size:b.pressureSize, opacity:b.pressureOpacity, flow:b.pressureFlow};
    for (const output of dynamicOutputs) {
      const enabled = output === 'angle' ? follow && 'direction' : bindings[output] && 'pressure';
      lines.push('(' + output + '-output');
      for (const key of dynamicSensors) lines.push('    (use-' + key + ' ' + (key === enabled ? 'yes' : 'no') + ')');
      lines[lines.length - 1] += ')';
    }
    lines.push('', '# end of GIMP dynamics file', '');
    return {bytes:util.utf8Encode(lines.join('\n')), count:1,
      warnings:['.gdyn 是独立动态资源，需在 GIMP 中另选笔尖。重建仅保留大小、不透明度、流量的压感开关及方向跟随，不含原生曲线和最小值。']};
  }

  function readToolPreset(bytes, name) {
    const config = readConfig(bytes, 65536);
    if (!config) return null;
    const {root, props, scalar, text, spacingToken} = config;
    const tool = root.get('tool-options');
    if (!tool || scalar(root,'use-brush') !== 'yes') return null;
    const airbrush = tool[0] === '"GimpAirbrushOptions"';
    if (!airbrush && tool[0] !== '"GimpPaintOptions"') return null;
    const opt = props(tool.slice(1));
    const toolId = airbrush ? '"gimp-airbrush-tool"' : '"gimp-paintbrush-tool"';
    if (scalar(opt,'tool') !== toolId || scalar(opt,'brush') !== JSON.stringify(name)) return null;
    const values = {};
    const warnings = [];
    function set(key, dest, low, high, scale) {
      if (!opt.has(key)) return true;
      const raw = scalar(opt,key), n = Number(raw);
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !(n >= low && n <= high)) return false;
      values[dest] = n * scale;
      return true;
    }
    if (airbrush && !set('flow','flowPct',0,100,0.01)) return null;
    if (scalar(root,'use-opacity-paint-mode') === 'yes' && !set('opacity','opacity',0,1,1)) return null;
    if (scalar(opt,'brush-link-size') === 'no' && !set('brush-size','sizePx',1,MAX_DIM,1)) return null;
    if (scalar(opt,'brush-link-spacing') === 'no' && !set('brush-spacing','spacingPct',0.01,50,100)) return null;
    if (scalar(opt,'brush-link-angle') === 'no' && !set('brush-angle','angle',-180,180,1)) return null;
    if (scalar(opt,'brush-link-aspect-ratio') === 'no' && opt.has('brush-aspect-ratio')) {
      // A negative aspect in [-20, 0) compresses X; IR roundness only represents Y compression.
      // Keep the rest of the preset instead of rejecting the whole .gtp.
      const raw = scalar(opt, 'brush-aspect-ratio'), n = Number(raw);
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw) || !(n >= -20 && n <= 20)) return null;
      if (n < 0) {
        warnings.push('GIMP 工具预设含负纵横比（brush-aspect-ratio=' + raw + '，横向压缩），通用圆度仅表示纵向压缩，已忽略纵横比并保留其余参数。');
      } else {
        values.roundness = 100 - n * 5;
      }
    }
    if (scalar(opt,'brush-link-hardness') === 'no' && !set('brush-hardness','hardness',0,1,1)) return null;
    // GimpPaintOptions calls the UI's “Smooth stroke” switch use-smoothing.
    // Retain read compatibility with presets exported before round 866.
    const smoothing = scalar(opt,'use-smoothing');
    if (smoothing === 'no') values.smoothingStrength = 0;
    else if (smoothing === 'yes') {
      if (!set('smoothing-quality','smoothingStrength',1,100,0.01)) return null;
      if (!opt.has('smoothing-quality')) values.smoothingStrength = 0.2;
    } else if (!opt.has('use-smoothing') && scalar(opt,'smooth-stroke') === 'yes' &&
               !set('smooth-stroke-quality','smoothingStrength',1,100,0.01)) return null;
    if (scalar(opt,'use-jitter') === 'yes' && opt.has('jitter-amount')) {
      if (!set('jitter-amount','scatterPct',0,50,100)) return null;
      values.scatterOn = values.scatterPct > 0;
    }
    return (Object.keys(values).length || warnings.length) ? {values, text, spacingToken, warnings} : null;
  }

  // Only replace the validated paint-tool property, leaving comments,
  // unknown options and nested properties in the original preset intact.
  function patchToolSpacing(bytes, name, spacing) {
    const tool = readToolPreset(bytes, name);
    if (!tool || !tool.spacingToken || tool.values.spacingPct === undefined) return null;
    const {start, end} = tool.spacingToken;
    const step = Number(Math.max(0.01, Math.min(50, spacing / 100)).toFixed(10));
    return util.utf8Encode(tool.text.slice(0, start) + step + tool.text.slice(end));
  }

  function applyToolPreset(result, bytes) {
    if (!bytes || !result.brushes.length) return result;
    const tool = readToolPreset(bytes, result.pipeName || result.brushes[0].name);
    if (!tool) result.warnings.push('GIMP 工具预设与笔尖不匹配、无支持的画笔参数或内容无效，已保留笔尖本身的参数。');
    else {
      if (tool.warnings && tool.warnings.length) result.warnings.push(...tool.warnings);
      for (const brush of result.brushes) {
        Object.assign(brush, tool.values);
        brush._gimpTool = bytes;
        brush._rawBrushState = util.brushFingerprint(brush);
      }
    }
    return result;
  }

  function resourceName(value, pipe) {
    const name = String(value || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim() || 'brush';
    if (!pipe) return util.cutUtf16(name, 120);
    // Match the byte limit used by parseGih without splitting a UTF-8 character.
    const bytes = util.utf8Encode(name);
    if (bytes.length <= PIPE_LINE_BYTES) return name;
    let end = PIPE_LINE_BYTES;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return util.utf8Decode(bytes.subarray(0, end)).trimEnd();
  }

  // GIMP gimpbrush-load.c sets the two bitmap axes to half-width and
  // half-height. gimpbrushcore.c samples a uniform radius and random
  // direction. For square tips its RMS is jitter * diameter / (2√3).
  // Match the same static RMS R/√6 as the unpaired GIH frames below.
  function sparseStampSettings(b, opts = {}, tip) {
    if (b?.source !== 'procreate' || opts.scatter !== undefined ||
        opts.scatterScale !== undefined || (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
        !(b.sizePx >= 1 && b.sizePx <= MAX_DIM)) return;
    const pc = isNode ? require('./procreate.js') : root.BC.procreate;
    const step = pc.sparseLateralPitchPx(b,opts);
    if (!step) return;
    if (opts.gimpPreset) {
      if (step <= 50*b.sizePx) return {spacingPct:100*step/b.sizePx, scatterPct:Math.SQRT2*b.scatterPct};
    } else if (tip?.w === Math.round(b.sizePx) && tip.w === tip.h && step <= 10*tip.w) {
      // A standalone GBR stores an integer percentage of its actual bitmap.
      return {spacingPct:Math.round(100*step/tip.w)};
    }
  }

  // GIMP 2.10 and 3.0: GimpContext.opacity is a fraction, whereas
  // GimpPaintOptions.brush-spacing is in diameters (0.01..50).
  // gimp_airbrush_motion passes flow / 100 to _gimp_paintbrush_motion.
  // With motion-only and zero rate, holding the pen still adds no timed dabs.
  function writeToolPreset(name, brush) {
    const side = Math.max(brush.tip.w, brush.tip.h);
    const diameter = Number.isFinite(brush.sizePx) && brush.sizePx > 0 ? brush.sizePx : side;
    const size = Math.max(1, Math.min(MAX_DIM, diameter));
    const spacing = Number.isFinite(brush.spacingPct) ? brush.spacingPct : 10;
    const step = Math.max(0.01, Math.min(50, spacing / 100));
    const opacity = Number.isFinite(brush.opacity) ? Math.max(0, Math.min(1, brush.opacity)) : 1;
    // GIMP's raster transform compresses Y by 1 - aspect / 20.
    // PaintOptions converts degrees to negative turns, then the matrix
    // rotates by -2*pi*turns, matching bakeTipTransform's direction.
    const angle = Number.isFinite(brush.angle) ? brush.angle % 360 : 0;
    const degrees = angle > 180 ? angle - 360 : angle < -180 ? angle + 360 : angle;
    const round = Number.isFinite(brush.roundness) ? Math.max(5, Math.min(100, brush.roundness)) : 100;
    const jitter = brush.scatterOn && Number.isFinite(brush.scatterPct)
      ? Math.max(0, Math.min(50, brush.scatterPct / 100)) : 0;
    const hasHardness = Number.isFinite(brush.hardness);
    const hardness = hasHardness ? Math.max(0, Math.min(1, brush.hardness)) : 1;
    const smoothOn = Number.isFinite(brush.smoothingStrength) && brush.smoothingStrength > 0.001;
    const smoothClamped = smoothOn ? Math.max(0, Math.min(1, brush.smoothingStrength)) : 0;
    const smoothQuality = smoothOn ? Math.max(1, Math.min(100, Math.round(smoothClamped * 100))) : 20;
    const smoothWeight = smoothOn ? Math.round(10 + smoothClamped * 190) : 50;
    const airbrush = Number.isFinite(brush.flowPct);
    const tool = airbrush ? 'airbrush' : 'paintbrush';
    const quote = JSON.stringify(name);
    const decimal = n => String(Number(n.toFixed(10)));
    return util.utf8Encode([
      '# GIMP tool preset file', '', '(icon-name "gimp-tool-' + tool + '")',
      '(name ' + quote + ')', airbrush ? '(tool-options "GimpAirbrushOptions"' : '(tool-options "GimpPaintOptions"',
      '    (tool "gimp-' + tool + '-tool")', '    (brush ' + quote + ')',
      ...(airbrush ? ['    (motion-only yes)', '    (rate 0)',
        '    (flow ' + decimal(Math.max(0, Math.min(1, brush.flowPct)) * 100) + ')'] : []),
      '    (opacity ' + decimal(opacity) + ')',
      '    (brush-link-size no)', '    (brush-link-spacing no)',
      '    (brush-link-angle no)', '    (brush-link-aspect-ratio no)',
      ...(hasHardness ? ['    (brush-link-hardness no)', '    (brush-hardness ' + decimal(hardness) + ')'] : []),
      '    (brush-angle ' + decimal(degrees) + ')', '    (brush-aspect-ratio ' + decimal((100-round)/5) + ')',
      '    (use-jitter ' + (jitter > 0 ? 'yes' : 'no') + ')', '    (jitter-amount ' + decimal(jitter) + ')',
      ...(smoothOn ? ['    (use-smoothing yes)', '    (smoothing-quality ' + smoothQuality + ')',
        '    (smoothing-factor ' + smoothWeight + ')'] : []),
      '    (brush-size ' + decimal(size) + ')', '    (brush-spacing ' + decimal(step) + '))',
      '(use-fg-bg no)', '(use-opacity-paint-mode yes)', '(use-brush yes)',
      '(use-dynamics no)', '(use-gradient no)', '(use-pattern no)',
      '(use-palette no)', '(use-font no)', '', '# end of GIMP tool preset file', ''
    ].join('\n'));
  }

  function buildGbrGray(name, w, h, spacing, gray) {
    return buildGbrPixels(name, w, h, spacing, 1, gray);
  }

  /* ---- pipe 头部（line 2）参数表 ----
     真实 GIMP 导出的 line 2 形如：
       "5 ncells:5 cellwidth:200 cellheight:195 step:0 dim:1 cols:1 rows:1 placement:constant rank0:5 sel0:random"
     旧写端把这一整行**重算**成常量模板：sel0 一律 incremental、step 换成 cell 的 spacing、
     dim/cols/rows/placement 补成默认、未知 token 全丢。于是：
       · sel0:random 的散布管道 → 写成 incremental（GIMP 里从「随机挑 cell」变成「依次轮换」）；
       · step:0（管道踏步，0=不指定）→ 被写成 20，间距被静默改掉；
       · 多维 pipe（cols/rows）被压平。
     现在把源头部按 token 原样带到写侧，只改「确实变了」的那几项。 */
  function parsePipeParams(line2) {
    const tokens = [];
    const map = Object.create(null);
    for (const part of String(line2 || '').trim().split(/\s+/)) {
      if (!part) continue;
      const i = part.indexOf(':');
      if (i < 0) { tokens.push({ key: null, value: part }); continue; }
      const key = part.slice(0, i), value = part.slice(i + 1);
      tokens.push({ key: key, value: value });
      if (!(key in map)) map[key] = value;
    }
    return { tokens: tokens, map: map };
  }

  function pipeHeaderLine(n, w, h, spacing, sel, src, sameLayout) {
    /* 源头部只在「整组的每个 cell 都来自同一个 pipe 且数量未变」时才可比对；
       writeGih 的调用方（convert.makeGih / makeGihFiles / scatterCells）会传不同粒度，
       这里自己再校验一遍，避免把 4 个 cell 的头部套到 1 个 cell 的文件上。 */
    const usable = src && src.tokens && src.tokens.length;
    if (!usable) {
      return n + ' ncells:' + n + ' cellwidth:' + w + ' cellheight:' + h +
        ' step:' + spacing + ' dim:1 cols:1 rows:1 placement:constant rank0:' + n + ' sel0:' + sel;
    }
    const out = [];
    for (const tok of src.tokens) {
      if (!tok.key) { out.push(out.length ? tok.value : String(n)); continue; }
      let v = tok.value;
      switch (tok.key) {
        case 'ncells': v = String(n); break;
        /* cell 画布没变就不要重算：GIMP 的 cellwidth/cellheight 是声明值，
           真实尺寸以每个 cell 自己的 GBR 头为准。原生文件里两者可以不一致
           （A_herbs.gih 声明 168×514、实际 cell 128×256），重算等于改掉源声明。 */
        case 'cellwidth': if (!sameLayout) v = String(w); break;
        case 'cellheight': if (!sameLayout) v = String(h); break;
        case 'step': v = String(spacing); break;
        case 'sel0': v = String(sel); break;
        // A source header is only used when all cells retain their order.
        // Pixel dimensions may change without changing the selection axes.
        default: break;
      }
      out.push(tok.key + ':' + v);
    }
    // 首项必须是裸数字。短头部没有 ncells 时也不要在计数前插入字段。
    return out.join(' ');
  }

  function writeGih(brushes, pipeName, opts) {
    if (!brushes || !brushes.length) throw new Error('没有可写入 GIH 的笔刷');
    const px = brushes.map(pixelsOf);
    let w = 1, h = 1;
    for (const t of px) { w = Math.max(w, t.w); h = Math.max(h, t.h); }
    const n = brushes.length;
    const spacing = Math.max(1, Math.min(1000, Math.round(brushes[0].spacingPct === undefined ? 10 : brushes[0].spacingPct)));
    /* 整组同源的 pipe 头部：每个 cell 都来自同一个 _rawGroup、下标对齐、数量不变才算「同源」 */
    const g0 = brushes[0] && brushes[0]._rawGroup;
    let srcParams = null;
    if (g0 && g0.params && g0.count === g0.declaredCount && g0.count === n && brushes.every(function (b, i) {
      return b && b._rawGroup === g0 && b._rawGroupIndex === i;
    })) srcParams = g0.params;
    const sameLayout = !!srcParams && Number(g0.cellW) === w && Number(g0.cellH) === h;
    const srcSel = srcParams && srcParams.map.sel0 && /^(constant|incremental|angular|velocity|random|pressure|xtilt|ytilt)$/.test(srcParams.map.sel0)
      ? srcParams.map.sel0 : null;
    const sel = (opts && typeof opts.sel === 'string') ? opts.sel : (srcSel || 'incremental');
    /* step（管道踏步）与 cell 的 spacing 是两个字段：源里 step:0 表示不指定，
       旧实现用 cell spacing 覆盖它等于改掉了笔刷间距。 */
    const step = (opts && opts.step !== undefined) ? opts.step
      : (srcParams && srcParams.map.step !== undefined ? srcParams.map.step : spacing);
    // 原生白色 RGBA 印章也必须保留颜色，不能变成使用前景色的灰度蒙版。
    const bpp = px.every(t => t.bpp === 4) ? 4 : 1;
    const LF = new Uint8Array([0x0a]);
    const line1 = util.utf8Encode(resourceName(pipeName || 'brushconv', true));
    const line2 = util.utf8Encode(pipeHeaderLine(n, w, h, step, sel, srcParams, sameLayout));
    const parts = [line1, LF, line2, LF];
    for (let i = 0; i < n; i++) {
      const t = px[i];
      // The pipe's declared grid is independent of each embedded GBR.
      // Padding changes the nominal diameter and therefore the stamp spacing.
      let data = t.data;
      if (bpp === 1 && t.bpp === 4) {
        data = new Uint8Array(t.w * t.h);
        for (let k = 0; k < data.length; k++) data[k] = t.data[k * 4 + 3];
      }
      const cellSpacing = Math.max(1, Math.min(1000, Math.round(brushes[i].spacingPct === undefined ? 10 : brushes[i].spacingPct)));
      // v1 没有间距字段。仅需写入新间距的原生 v1 帧升级为 v2，保留其余帧的版本。
      const cellVersion = srcParams && brushes[i]._cellVersion === 1 && cellSpacing === V1_SPACING ? 1 : 2;
      const cellName = (brushes[i]._cellName !== undefined && brushes[i]._nameAuto !== undefined &&
        brushes[i].name === brushes[i]._nameAuto) ? brushes[i]._cellName : brushes[i].name;
      parts.push(buildGbrPixels(cellName, t.w, t.h, cellSpacing, bpp, data, cellVersion));
    }
    return util.concat(parts);
  }

  // With geometric size jitter S uniform in [0,2], visible ink is
  // weighted by S². One equivalent diameter preserves the second moment
  // of the ink (E[S⁴]/E[S²]); adjust the dose back to E[S²]. The two
  // radii reproduce the second and fourth moments of uniform transverse
  // scatter scaled by S. A random GIH cannot follow the stroke normal.
  function sparseSprayCells(b, opts, aspect, alpha) {
    const {w,h,bpp,data} = pixelsOf(b);
    const d = Math.max(w,h), spread = b.scatterPct / 200;
    const pitch = d * b.spacingPct * aspect / 100;
    if (bpp !== 1 || d < 6 || data.length !== w*h ||
        !(spread > 0 && spread <= 2.5 && pitch > 0 && pitch <= d && alpha > 0 && alpha < 1)) return null;
    const mass = data.reduce((sum,v) => sum+v, 0);
    if (mass > w*h*255*.15 || mass*alpha < 8) return null;
    const scale = Math.sqrt(12/5), r2 = (2/3) * (d*spread*scale)**2;
    const draws = [];
    let side = 0;
    for (let i=0; i<4; i++) {
      // Put the outer ring on diagonals with axis-aligned tips. This
      // reduces padding and the pitch error from integer GIH spacing.
      const phase = i*Math.PI/4, r = Math.sqrt(r2*(1+(i%2 ? 1 : -1)*Math.sqrt(3/7)));
      const dx = r*Math.cos(phase), dy = r*Math.sin(phase);
      const turn = 3*(i+1)*Math.PI/4, c = Math.cos(turn), s = Math.sin(turn);
      // Include the footprint of the interpolation filter.
      side = Math.max(side, 2*Math.abs(dx)+scale*((w+1)*Math.abs(c)+(h+1)*Math.abs(s)),
        2*Math.abs(dy)+scale*((h+1)*Math.abs(c)+(w+1)*Math.abs(s)));
      draws.push({dx,dy,c,s});
    }
    side = Math.ceil(side);
    const budget = 4*1024*1024;
    if (8*side*side > budget && opts.scatterCells === undefined) {
      // Four equidistant angles still preserve the second moment.
      const delta = Math.sqrt(r2/2);
      draws.length = 0;
      draws.push({dx:delta,dy:delta,c:0,s:-1},{dx:-delta,dy:delta,c:-1,s:0});
    }
    const limit = Math.min(opts.maxTipSize || 2048, 2048, Math.floor(Math.sqrt(budget/(2*draws.length))));
    if (side > limit || pitch*100 < side) return null;
    const step = Math.round(100*pitch/side);
    side = Math.max(side, Math.min(limit, Math.round(100*pitch/step)));
    const gain = alpha * (4/3) / (scale*scale) * (side*step/100) / pitch;
    if (!(gain > 0 && gain < 1)) return null;
    const cells = [];
    const pixel = (x,y) => x>=0 && x<w && y>=0 && y<h ? data[y*w+x] : 0;
    const mid = (side-1)/2;
    // A one-level change in a tiny mask may disappear on interpolation.
    const quantum = data.some(v=>v*gain>=2) ? 1 : 2;
    for (const {dx,dy,c,s} of draws) {
      const mask = new Uint8Array(side*side);
      let residual = 0, peak = 0;
      for (let y=0; y<side; y++) for (let x=0; x<side; x++) {
        const u = (w-1)/2 + ((x-mid-dx)*c+(y-mid-dy)*s)/scale;
        const v = (h-1)/2 + ((y-mid-dy)*c-(x-mid-dx)*s)/scale;
        if (u<=-1 || u>=w || v<=-1 || v>=h) continue;
        const ix=Math.floor(u), iy=Math.floor(v), fx=u-ix, fy=v-iy;
        const top=pixel(ix,iy)*(1-fx)+pixel(ix+1,iy)*fx;
        const bottom=pixel(ix,iy+1)*(1-fx)+pixel(ix+1,iy+1)*fx;
        // Carry rounding error so pale small tips do not lose their ink.
        const sample=gain*(top*(1-fy)+bottom*fy)+residual;
        const level=mask[y*side+x]=quantum*Math.round(sample/quantum);
        residual=sample-level;
        peak=Math.max(peak,level);
      }
      if (peak < 2) return null;
      cells.push(mask);
    }
    // Opposite frames are exact mirrors through the centre, including
    // quantization, so the mean stamp retains its original anchor.
    return cells.concat(cells.map(m=>m.slice().reverse())).map((mask,i)=>({
      name:(b.name || 'brush')+' #'+(i+1), spacingPct:step, stratified:true,
      shortSidePitch:true, tip:{w:side,h:side,data:mask}
    }));
  }

  // Single-frame targets need at least three particles to keep the
  // projected variance balanced on both axes.
  function fixedParticleGroup(b, opts = {}) {
    if (b?.source !== 'csp' || !b._cspStroke?.fixedSpray || !(b._cspStroke.sprayBias <= 0) ||
        opts.bakeDualBlendLegacy || opts.dualBakeGuard === false || opts.gihDirection) return;
    const csp = isNode ? require('./csp.js') : root.BC.csp;
    const spray = csp.adobeFixedSpray(b, opts);
    if (!spray || spray.count < 3) return;
    const layout = fixedParticleLayout(b, spray, opts);
    if (!layout) return;
    return {spray, layout, radius:(layout.side-layout.width)/2};
  }

  function fixedSpraySettings(b, opts = {}) {
    if (!opts.gimpPreset) return;
    const group = fixedParticleGroup(b, opts);
    if (!group) return;
    const {spray, layout, radius} = group;
    const {side, width, spacingPct} = layout;
    // For hemisphere radius R the mean squared displacement is 2R²/3.
    // With group jitter uniform from 0 to J, solve (R-J)² + J²/3 = 2R²/3.
    const jitter = radius*(3-Math.sqrt(5))/4;
    const ring = radius-jitter;
    if (2*ring*Math.sin(Math.PI/spray.count) < Math.SQRT2*(width+1)) return;
    return {sizePx:side, spacingPct, scatterPct:200*jitter/side, scatterOn:jitter>0,
      opacity:b.opacity, flowPct:b.flowPct, ring, layout, spray};
  }

  function fixedParticleLayout(b, spray, opts) {
    const side = Math.round(spray.area), count = spray.count, p = spray.particle;
    const n = opts.scatterCells === undefined ? 8 : opts.scatterCells;
    const ratio = b.roundness / 100, spacingPct = spray.interval * p / side;
    const {w,h} = b.tip;
    if (![4,8].includes(n) || side > Math.min(2048, opts.maxTipSize || 2048) ||
        side*side*n > 4*1024*1024 || w !== h || w < 8*p || !(ratio > 0 && ratio <= 1) ||
        p*ratio < 1 || spacingPct < 1 || spacingPct > 1000 || p*Math.sqrt(count) > side/2) return;
    let width = Math.ceil(p*Math.hypot(1,ratio));
    width += (side-width) & 1;
    return {side, count, p, n, ratio, spacingPct, width};
  }

  // CSP sprays place several particles per interval. Integrate a dense
  // source alpha mask into a much smaller particle. The importer excludes
  // reversed patterns and dynamic thickness and particle controls.
  function fixedParticleCells(b, spray, opts = {}, single) {
    opts = opts || {};
    const layout = single?.layout || fixedParticleLayout(b, spray, opts);
    if (!layout) return;
    const {side, count, p, n, ratio, spacingPct, width} = layout;
    const {w,h,rgba} = b.tip;
    const angle = spray.angle * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
    const coverage = new Float64Array(width*width);
    const dose = single || opts.gimpPreset ? 1 : b.opacity*b.flowPct;
    const gain = 255 * dose / spray.peak * (p/w) * (p/h) * ratio;
    for (let y=0; y<h; y++) {
      const v = ((y+.5)/h-.5)*p;
      for (let x=0; x<w; x++) {
        const a = rgba[(y*w+x)*4+3];
        if (!a) continue;
        const u = ((x+.5)/w-.5)*p*ratio;
        const i = Math.floor(width/2 + u*cos - v*sin);
        const j = Math.floor(width/2 + u*sin + v*cos);
        coverage[j*width+i] += a*gain;
      }
    }
    const mask = Uint8ClampedArray.from(coverage);
    if (!mask.some(Boolean)) return;
    if (single) {
      const data = new Uint8Array(side*side), mid = (side-width)/2;
      for (let j=0; j<count; j++) {
        const phase = (2*j+.5)*Math.PI/count;
        const x = mid + Math.round(single.ring*Math.cos(phase));
        const y = mid + Math.round(single.ring*Math.sin(phase));
        for (let row=0; row<width; row++)
          data.set(mask.subarray(row*width,(row+1)*width),(y+row)*side+x);
      }
      return [{...single,tip:{w:side,h:side,data}}];
    }
    // Approximate a wide spray by projecting equally weighted points on a
    // hemisphere. This gives a uniform transverse range in any direction.
    // Opposite frames balance the centroid without mirroring the artwork.
    const cells = [], pairs = n/2, radius = (side-width)/2;
    for (let k=0; k<pairs; k++) {
      for (const sign of [-1,1]) {
        const data = new Uint8Array(side*side);
        for (let j=0; j<count; j++) {
          const z = (j+(k+.5)/pairs)/count, r = radius*Math.sqrt(1-z*z);
          const phase = k*Math.PI/pairs + j*Math.PI*(3-Math.sqrt(5));
          const left = radius + sign*Math.round(r*Math.cos(phase));
          const top = radius + sign*Math.round(r*Math.sin(phase));
          for (let y=0; y<width; y++) for (let x=0; x<width; x++) {
            const i = (top+y)*side+left+x;
            data[i] += Math.round((255-data[i])*mask[y*width+x]/255);
          }
        }
        cells.push({name:(b.name || 'brush')+' #'+(cells.length+1),spacingPct,tip:{w:side,h:side,data}});
      }
    }
    return cells;
  }

  // Opposite pairs of regular polygons keep each group centred. Samples
  // on a sphere projected into the brush plane have uniform marginals
  // on every axis. Correct the midpoint variance of the sampled heights.
  function groupedSprayCells(b, opts, cap, scale, outline) {
    const spread = b.scatterPct / 100, count = b.scatterCount, pitch = b.spacingPct / 100;
    if (!(cap > 0 && cap < 1 && scale > 0 && scale <= 1 && pitch > 0 && pitch <= scale &&
          spread >= scale && spread <= 5 && Number.isInteger(count) && count >= 2 && count <= 8)) return null;
    const {w,h,bpp,data} = pixelsOf(b);
    if (bpp !== 1 || w !== h || w < 8 || data.length !== w*h) return null;
    let width = w - 2 * Math.round(w * (1-scale) / 2);
    if (width < 4) return null;
    // A per-tip texture may fill even the transparent corners of a
    // procedural disk. Preserve the estimated stamp area when clipping
    // that texture to the actual source footprint.
    const area = m => m.reduce((a,v) => a+v, 0) / 255;
    let shape;
    if (outline) {
      const tip = pixelsOf({tip:outline});
      if (tip.bpp !== 1 || tip.w !== tip.h || tip.data.length !== tip.w*tip.h) return null;
      const fill = area(tip.data) / (tip.w*tip.h);
      if (!(fill > 0 && fill <= 1)) return null;
      width += 2 * Math.round(width * (1/Math.sqrt(fill) - 1) / 2);
      if (width > w) return null;
      shape = util.resizeMaskArea(tip.data, tip.w, tip.h, width, width);
    }
    const mask = width === w ? new Uint8Array(data) : util.resizeMaskArea(data, w, h, width, width);
    if (area(mask) < width*width*.9) return null;
    if (shape) {
      for (let i=0; i<mask.length; i++) mask[i] = Math.round(mask[i]*shape[i]/255);
    }
    const coverage = shape ? area(mask)/(w*w) : (width/w)**2;
    const layers = count * coverage / (pitch * spread);
    if (layers < 1 || layers > 32) return null;
    // Distribute the optical depth over the expected number of hits.
    const gain = -Math.expm1(Math.log1p(-cap) / layers);
    if (gain < .05) return null;
    const radius = w * spread / 2, side = width + 2 * Math.ceil(radius);
    for (const n of opts.scatterCells === undefined ? [8,4] : [opts.scatterCells]) {
      if (n !== 8 && n !== 4) continue;
      const limit = Math.min(opts.maxTipSize || 2048, 2048, Math.floor(Math.sqrt(4 * 1024 * 1024 / n)));
      let step = Math.round(b.spacingPct * w / side);
      if (side > limit || step < 1) continue;
      let size = Math.round(b.spacingPct * w / step);
      size += (size - width) & 1;
      // After widening the disk, the nearest integer percentage can be
      // too large. Extra transparent space at the next lower percentage
      // can retain the same nominal pitch without clipping the new tip.
      if (shape && size < side && step > 1) {
        let padded = Math.round(b.spacingPct * w / (step-1));
        padded += (padded - width) & 1;
        if (padded >= side && padded <= limit && padded <= side*1.1) {
          step--;
          size = padded;
        }
      }
      if (size < side || size > limit || size > side * 1.1) size = side;
      const rings = n / 2, cells = [];
      for (let i = 0; i < rings; i++) {
        const z = (i+.5) / Math.sqrt(rings*rings-.25);
        const r = radius * Math.sqrt(1-z*z);
        const phase = (i+.5) * Math.PI / (count*rings);
        for (const sign of [-1,1]) {
          const frame = new Uint8Array(size*size);
          for (let j = 0; j < count; j++) {
            const theta = phase + j * 2 * Math.PI / count;
            const x0 = (size-width)/2 + sign*Math.round(r*Math.cos(theta));
            const y0 = (size-width)/2 + sign*Math.round(r*Math.sin(theta));
            for (let y=0; y<width; y++) for (let x=0; x<width; x++) {
              const idx = (y0+y)*size+x0+x;
              frame[idx] += Math.round((255-frame[idx])*gain*mask[y*width+x]/255);
            }
          }
          if (!frame.some(Boolean)) return null;
          cells.push({name:(b.name || 'brush')+' #'+(cells.length+1), spacingPct:b.spacingPct,
            stratified:true,grouped:true,tip:{w:size,h:size,data:frame}});
        }
      }
      return cells;
    }
    return null;
  }

  // A pipe can pick one cell at random on each impression. Use opposite
  // offsets in pairs, with centred, equally probable samples of both axes.
  // (2i+1)/sqrt(n²-1), with either sign, has second moment 1/3. On a
  // one-axis brush the pipe cannot rotate the offsets with the path, so
  // split its radial variance over both axes instead of doubling it.
  function adobeSprayCells(b, tip, opts, pitch) {
    if (b.source !== 'abr' || b.dualOn || b.hasTexture || tip.bpp !== 1 ||
        b.dynamicsControlScatter !== 0 || b.dynamicsControlCount !== 0 ||
        typeof b.scatterBothAxes !== 'boolean' || !(b.scatterPct > 0 && b.scatterPct <= 500) ||
        b._abrSampledMainInterpolate === false || b._abrComputedMain?.interpolate === false ||
        opts.fidelity === false || opts._limitGihFrames || opts.spacingOverride > 0 ||
        opts.scatter !== undefined || !(pitch > 0 && pitch <= 1000)) return null;
    const radius = Math.max(tip.w,tip.h) * b.scatterPct / 100;
    if (radius < 2) return null;
    const floor = b._abrSizeFloor;
    const range = b.dynamicsControlSize === 0 && floor >= 0 && floor < 1 &&
      b.sizeJitterPct > 0 && b.sizeJitterPct <= 100 ? (1 - floor) * b.sizeJitterPct / 100 : 0;
    // Photoshop 27.2 measured ±36° at 10% (50% reaches full ±180° / ±π).
    const angle = b.dynamicsControlAngle === 0 && b.angleJitterDeg > 0 && b.angleJitterDeg <= 100
      ? Math.min(Math.PI, b.angleJitterDeg * Math.PI / 50) : 0;
    return pairedSprayCells(b, tip, opts, pitch, radius, range, angle);
  }

  function procreateSprayCells(b, tip, opts) {
    if (b.source !== 'procreate' || tip.bpp !== 1 || tip.w !== tip.h ||
        opts._limitGihFrames || opts.scatter !== undefined || Math.round(b.sizePx) !== tip.w) return null;
    const pc = isNode ? require('./procreate.js') : root.BC.procreate;
    const step = pc.sparseLateralPitchPx(b, opts);
    if (!step) return null;
    // iPad lateral displacement is concentrated near the path (RMS R/√6).
    // The paired frames below sample a uniform interval (RMS r/√3).
    // Preserve the total squared offset, not a full interval on each axis.
    const radius = b.sizePx * b.scatterPct / 100 / Math.SQRT2;
    if (radius < 2) return null;
    const cells = pairedSprayCells(b, tip, opts, 100*step/tip.w, radius, 0, 0);
    if (cells) for (const cell of cells) cell.pitchPx = step;
    return cells;
  }

  function pairedSprayCells(b, tip, opts, pitch, radius, range, angle) {
    const {w,h,data} = tip, d = Math.max(w,h);
    for (const n of opts.scatterCells === undefined ? [8,4] : [opts.scatterCells]) {
      if (n !== 8 && n !== 4) continue;
      const pairs = n / 2, unit = radius / Math.sqrt((n * n - 1) * (b.scatterBothAxes ? 1 : 2));
      // Opposite positions get the same diameter to keep their mass
      // centred. Interleave the diameters so size does not grow with radius.
      const draws = [];
      let side = d;
      for (let i = 0; i < pairs; i++) {
        const dx = Math.round((2*i+1) * unit);
        const dy = (i%2 ? -1 : 1) * Math.round((2*(i^1)+1) * unit);
        const index = i%2 ? pairs-i : i;
        const fraction = .5 + (index + .5 - pairs/2) / Math.sqrt(pairs*pairs-1);
        const scale = 1 - range * fraction;
        const sw = w - 2 * Math.round(w * (1 - scale) / 2);
        const sh = h - 2 * Math.round(h * (1 - scale) / 2);
        if (sw < 1 || sh < 1) break;
        const turn = angle * (2*i+1) / Math.sqrt(n*n-1);
        const cos = Math.cos(turn), sin = Math.sin(turn);
        const reachX = angle ? Math.ceil(Math.abs(cos)*sw + Math.abs(sin)*sh) + 2 : sw;
        const reachY = angle ? Math.ceil(Math.abs(sin)*sw + Math.abs(cos)*sh) + 2 : sh;
        side = Math.max(side, reachX + 2*dx, reachY + 2*Math.abs(dy));
        draws.push({dx,dy,sw,sh,cos,sin});
      }
      const cap = Math.min(opts.maxTipSize || 2048, 2048, Math.floor(Math.sqrt(4 * 1024 * 1024 / n)));
      if (draws.length !== pairs || side > cap || pitch*d < side) continue;
      // Where possible let the extra transparent margin absorb the
      // rounding error of GIMP's integer spacing, preserving physical pitch.
      const nearest = Math.floor(pitch*d/side);
      const exact = Math.round(pitch*d/nearest);
      if (exact <= cap && exact <= side * 1.25) side = Math.max(side,exact);
      const cw = side - ((side - w) & 1), ch = side - ((side - h) & 1);
      const cells = [];
      for (const {dx,dy,sw,sh,cos,sin} of draws) {
        const mask = sw===w && sh===h ? data : util.resizeMaskArea(data,w,h,sw,sh);
        const pixel = (x,y) => x>=0 && x<sw && y>=0 && y<sh ? mask[y*sw+x] : 0;
        for (const sign of [-1,1]) {
          const frame = new Uint8Array(cw * ch);
          const mx=(cw-1)/2+sign*dx, my=(ch-1)/2+sign*dy;
          if (!angle) {
            const left = mx-(sw-1)/2, top = my-(sh-1)/2;
            for (let j=0;j<sh;j++) frame.set(mask.subarray(j*sw,(j+1)*sw),(top+j)*cw+left);
          } else {
            const reach = Math.ceil(Math.hypot(sw,sh)/2)+1;
            for (let y=Math.max(0,Math.floor(my-reach));y<=Math.min(ch-1,my+reach);y++) {
              for (let x=Math.max(0,Math.floor(mx-reach));x<=Math.min(cw-1,mx+reach);x++) {
                const u=(sw-1)/2+cos*(x-mx)+sign*sin*(y-my);
                const v=(sh-1)/2-sign*sin*(x-mx)+cos*(y-my);
                const ix=Math.floor(u),iy=Math.floor(v), fx=u-ix,fy=v-iy;
                const above=pixel(ix,iy)*(1-fx)+pixel(ix+1,iy)*fx;
                const below=pixel(ix,iy+1)*(1-fx)+pixel(ix+1,iy+1)*fx;
                frame[y*cw+x]=Math.round(above*(1-fy)+below*fy);
              }
            }
          }
          if (!frame.some(Boolean)) return null;
          cells.push({name:(b.name || 'brush') + ' #' + (cells.length+1),spacingPct:b.spacingPct,
            stratified:true,sizeVariation:range>0,angleVariation:angle>0,tip:{w:cw,h:ch,data:frame}});
        }
      }
      return cells;
    }
    return null;
  }

  /* 【第189轮】把一个笔尖拆成 N 个「偏移副本」当 pipe 的 cell，用 sel0:random 在落笔时
     随机挑一个——这是 GIMP 表达散布的唯一机制（它没有 ABR 那种 jitter 参数）。
     做法：把画布放大到 笔尖 + 2×散布半径，每次把笔尖画在随机偏移的位置；没画到的地方是 0（无墨）。
     代价：GIMP 里这支笔刷的显示尺寸会变成放大后的画布（GIMP 按 cell 尺寸当笔刷尺寸），
     所以半径上限压在笔尖的 0.5 倍，避免糊成一大团。
     偏移用确定性伪随机：同一支笔刷每次导出结果一致，测试才能断言。 */
  function scatterCells(brush, opts, pitch = brush.spacingPct) {
    opts = opts || {};
    const tip = pixelsOf(brush);
    const w = tip.w, h = tip.h;
    const pct = Number(brush.scatterPct);
    if (!(pct > 0) || !(w > 0 && h > 0)) return null;
    const spray = adobeSprayCells(brush, tip, opts, pitch) || procreateSprayCells(brush, tip, opts);
    if (spray) return spray;
    const n = Math.max(2, Math.min(8, Math.round(opts.scatterCells || 4)));
    const ratio = Math.min(0.5, (pct / 100) * 0.5);
    const r = Math.max(1, Math.round(Math.max(w, h) * ratio));
    const cw = w + r * 2, ch = h + r * 2;
    if (cw * ch * n * tip.bpp > 64 * 1024 * 1024) return null;   /* 防御：4 倍放大 + 8 cell 仍超 64MB 就不做 */
    function rnd(k, salt) {
      let x = (k * 1103515245 + salt * 12345 + 0x9e3779b9) >>> 0;
      x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0;
      x ^= x >>> 13; x = Math.imul(x, 3266489917) >>> 0;
      x ^= x >>> 16;
      return (x >>> 0) / 4294967296;
    }
    const cells = [];
    const baseName = String(brush.name || 'brush');
    for (let k = 0; k < n; k++) {
      const dx = Math.round((rnd(k, 1) * 2 - 1) * r);
      const dy = Math.round((rnd(k, 2) * 2 - 1) * r);
      const cell = new Uint8Array(cw * ch * tip.bpp);            /* 0 = 无墨 */
      const ox = r + dx, oy = r + dy;
      for (let y = 0; y < h; y++) {
        const ty = oy + y;
        const row = w * tip.bpp;
        cell.set(tip.data.subarray(y * row, (y + 1) * row), (ty * cw + ox) * tip.bpp);
      }
      cells.push({
        name: baseName + ' #' + (k + 1),
        spacingPct: brush.spacingPct,
        _rawGbrBpp: tip.bpp,
        tip: tip.bpp === 4 ? { w: cw, h: ch, rgba: cell } : { w: cw, h: ch, data: cell }
      });
    }
    return cells;
  }

  // Keep the parity of both axes so the ink centre cannot move by half
  // a pixel between neighbouring size levels.
  function centeredMask(data, w, h, scale) {
    const x = Math.round(w * (1 - scale) / 2), y = Math.round(h * (1 - scale) / 2);
    if (!x && !y) return data;
    const sw = w - 2 * x, sh = h - 2 * y;
    const mask = new Uint8Array(w * h);
    if (sw > 0 && sh > 0 && scale > 0) {
      const small = util.resizeMaskArea(data, w, h, sw, sh);
      for (let row = 0; row < sh; row++) mask.set(small.subarray(row * sw, (row + 1) * sw), (row + y) * w + x);
    }
    return mask;
  }

  // BRU f36 enables pressure size, f50 is the minimum diameter fraction,
  // and f138 sets the influence. Only map the full linear range. Keep
  // the canvas fixed because GIMP sizes each frame to the brush diameter.
  function pressureCells(brush, opts) {
    const ratio = brush.minSizeRatio;
    if (brush.source !== 'bru' || brush.pressureSize !== true || brush.pressure === false ||
        opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off') ||
        brush.bruPressureSizeInfluence !== 100 || !(ratio > 0 && ratio < 1) ||
        brush.scatterOn || brush.dualOn || brush._rawGbrBpp === 4) return null;
    const { w, h, data } = pixelsOf(brush);
    const range = Math.max(w, h) * (1 - ratio);
    const count = w * h <= 512 * 512 && range >= 14 ? 8 : 4;
    if (w * h * count > 4 * 1024 * 1024 || Math.min(w, h) * ratio < 1 || range < 6) return null;
    const cells = [];
    for (let i = 0; i < count; i++) {
      const scale = ratio + (1 - ratio) * i / (count - 1);
      const mask = centeredMask(data, w, h, scale);
      if (!mask.some(Boolean)) return null;
      cells.push({name:(brush.name || 'brush') + ' #' + (i + 1), spacingPct:brush.spacingPct,
        tip:{w,h,data:mask}});
    }
    return cells;
  }

  // GIMP 3, Animated Brushes: angular rank zero is up, then clockwise.
  // A horizontal stroke uses rank N/4, so it must receive the original
  // rightward stamp including its fixed angle and mirrors.
  function angularCells(brush, opts) {
    const follows = brush.source === 'procreate'
      ? brush.bruRotationMode === 1 && brush._params?.shapeRotation === 1
      : brush.source === 'abr' && brush.bruRotationMode !== 0 &&
        // Photoshop 2026 direction is 7. Keep the existing IR alias 6.
        (brush.dynamicsControlAngle === 7 || brush.dynamicsControlAngle === 6);
    if (!follows || brush.angleFollowStroke === false || brush.angleJitterDeg ||
        brush.flipXJitter || brush.flipYJitter || brush.scatterOn || brush.dualOn ||
        !(brush.spacingPct > 0 && brush.spacingPct <= 100) ||
        brush._abrSampledMainInterpolate === false || brush._rawGbrBpp === 4) return null;
    const { w, h, data } = pixelsOf(brush), size = Math.max(w, h);
    const cx = (w - 1) / 2, cy = (h - 1) / 2;
    // Pad to the rotating ink bounds, not just the current frame. Keep
    // centres aligned and avoid expanding a stamp with transparent corners.
    let radius2 = 0;
    for (let i = 0; i < data.length; i++) {
      if (!data[i]) continue;
      const x = Math.abs(i % w - cx) + .5, y = Math.abs(Math.floor(i / w) - cy) + .5;
      radius2 = Math.max(radius2, x * x + y * y);
    }
    let side = Math.max(size, Math.ceil(2 * Math.sqrt(radius2)));
    side += (side - size) & 1;
    // Limit an automatic pipe to 4 MiB of uncompressed grey masks.
    const count = side <= 512 ? 16 : 8;
    if (!radius2 || side > (opts.maxTipSize || 2048) || side * side * count > 4 * 1024 * 1024) return null;
    const spacingPct = brush.spacingPct * size / side;
    if (spacingPct < .5 || (opts.spacingOverride > 0 && size !== side)) return null;
    const mid = (side - 1) / 2;
    const pixel = (x,y) => x >= 0 && y >= 0 && x < w && y < h ? data[y * w + x] : 0;
    const cells = [];
    for (let i = 0; i < count; i++) {
      const radians = (i / count - .25) * 2 * Math.PI;
      const cos = Math.cos(radians), sin = Math.sin(radians);
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
        const u = cx + cos * (x - mid) + sin * (y - mid);
        const v = cy - sin * (x - mid) + cos * (y - mid);
        const left = Math.floor(u), top = Math.floor(v);
        const fx = u - left, fy = v - top;
        const a = pixel(left, top) * (1 - fx) + pixel(left + 1, top) * fx;
        const b = pixel(left, top + 1) * (1 - fx) + pixel(left + 1, top + 1) * fx;
        mask[y * side + x] = Math.round(a * (1 - fy) + b * fy);
      }
      if (!mask.some(Boolean)) return null;
      cells.push({name:(brush.name || 'brush') + ' #' + (i + 1), spacingPct,
        tip:{w:side,h:side,data:mask}});
    }
    return cells;
  }

  const api = { parseGdyn, writeGdyn, isGbr, parseGbr, parseGih, writeGbr, writeGih, writtenFrame, patchGihSpacing, patchToolSpacing, scatterCells, groupedSprayCells, fixedParticleGroup, fixedSpraySettings, fixedParticleCells, sparseSprayCells, angularCells, pressureCells, resourceName, sparseStampSettings, writeToolPreset, pairTools, applyToolPreset, rollerOpacityMask, strokeOpacityMask, strokeOpacityGain, grainOpacityMask, scatterDoseMask, sizeJitterMask };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { gimp: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
