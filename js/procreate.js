/* Procreate .brush / .brushset parser -> normalized brushes */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const ir = isNode ? require('./ir.js') : root.BC.ir;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const png = isNode ? require('./png.js') : root.BC.png;
  const jpeg = isNode ? require('./jpeg.js') : root.BC.jpeg;
  const plist = isNode ? require('./plist.js') : root.BC.plist;
  const bplist = isNode ? require('./bplist.js') : root.BC.bplist;
  const defaultsApi = isNode ? require('./procreateDefaults.js') : root.BC.proDefaults;
  /* 【第231轮】BRU 纹理原始字节的 base64 搬运（brushConvBruTex.texRaw）：bplist 里以 JSON 字符串
     存放，Node/浏览器两侧都能编解码。 */
  /* 【第339轮】把一条 Procreate 动态曲线（ValkyrieMagnitudinalCurve）折算成 0..1 上的平均值。
     缺省曲线是 `{0,0} → {1,1}`（线性），均值 0.5；点坐标是 `{x, y}` 字符串。
     解析失败或点不足时返回 0.5（线性默认值）——绝不返回 0 把整支笔刷的副色抹掉。
     副色（Secondary Color）可以由压力/倾斜/滚轮驱动，画世界只有一个静态辅助颜色强度，
     靠这个均值把「压力从小到大都在混副色」折算成一个等效比例。 */
  function curveAverage(curve) {
    const raw = curve && curve.points && Array.isArray(curve.points['NS.objects']) ? curve.points['NS.objects'] : null;
    if (!raw || raw.length < 2) return 0.5;
    const pts = [];
    for (let i = 0; i < raw.length; i++) {
      const mm = /^\{\s*(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)\s*\}$/.exec(String(raw[i]));
      if (!mm) return 0.5;
      const x = Number(mm[1]), y = Number(mm[2]);
      if (!isFinite(x) || !isFinite(y)) return 0.5;
      pts.push([x, y]);
    }
    pts.sort(function (a, b) { return a[0] - b[0]; });
    let area = 0;
    for (let i = 1; i < pts.length; i++) {
      const dx = pts[i][0] - pts[i - 1][0];
      if (dx > 0) area += dx * (pts[i][1] + pts[i - 1][1]) / 2;
    }
    const span = pts[pts.length - 1][0] - pts[0][0];
    if (!(span > 0)) return 0.5;
    return Math.max(0, Math.min(1, area / span));
  }
  function bytesToB64(bytes) {
    if (typeof Buffer !== 'undefined' && Buffer.from) return Buffer.from(bytes).toString('base64');
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }
  function b64ToBytes(s) {
    if (typeof Buffer !== 'undefined' && Buffer.from) return new Uint8Array(Buffer.from(s, 'base64'));
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /* 【第291轮（作者：Claude）R290-04】副笔尖 RGB 是否「单一非白色」（如焦边描边的深色副笔 07050a）。
     Procreate 的 Shape 只有灰度，副笔尖颜色出去就没了；只在颜色单一时记成 [r,g,b] 带回，彩色笔尖不处理。 */
  function uniformTipRgb(tip) {
    const px = tip && tip.rgba;
    if (!px || !(tip.w > 0) || !(tip.h > 0) || px.length !== tip.w * tip.h * 4) return undefined;
    let r = -1, g = -1, b = -1;
    for (let i = 0; i < px.length; i += 4) {
      if (!px[i + 3]) continue;
      if (r < 0) { r = px[i]; g = px[i + 1]; b = px[i + 2]; continue; }
      if (px[i] !== r || px[i + 1] !== g || px[i + 2] !== b) return undefined;
    }
    if (r < 0 || (r === 255 && g === 255 && b === 255)) return undefined;
    return [r, g, b];
  }
  function isProcreate(bytes) {
    if (!zip.isZip(bytes)) return false;
    try {
      const entries = zip.read(bytes);
      return entries.some(e => /Brush\.archive$/i.test(e.name));
    } catch (e) { return false; }
  }

  function toRatio(v, def) {
    if (typeof v !== 'number' || !isFinite(v)) return def;
    return v;
  }

  // BRU values without a native Procreate control travel in a namespaced
  // scalar for reimport into the converter, leaving native switches intact.
  function readBruPressure(params) {
    const raw = params.brushConvBruPressure;
    if (typeof raw !== 'string' || raw.length > 512) return null;
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data.legacyMinWidth !== 'boolean') return null;
      if (![data.minOpacity, data.nativeMinOpacity, data.flow, data.minFlow].every(v => Number.isFinite(v) && v >= 0 && v <= 1)) return null;
      if (data.smallFlow !== undefined && (!Number.isFinite(data.smallFlow) || data.smallFlow < 0 || data.smallFlow > 1)) return null;
      /* 【第232轮】判定「用户在 Procreate 里改过最小不透明度」不能用 ===：
         brushConvBruPressure 是 JSON 字符串（精确 double），params.minOpacity 走 bplist float32
         （bplist.js + plist.js 七位美化），两者差 1e-8 量级，=== 恒假 —— 于是每次导出都被当成
         「改过」，绝对 alpha 被塞进本该放比例的字段，f14 被写成 opacity×ratio（0.15/0.14/0.09）。 */
      const nativeMinOpacity = Number.isFinite(params.minOpacity) ? Math.max(0, Math.min(1, params.minOpacity)) : data.nativeMinOpacity;
      const changed = Math.abs(nativeMinOpacity - data.nativeMinOpacity) >
        Math.max(1e-5, Math.abs(data.nativeMinOpacity) * 1e-5);   // float32 相对精度 1e-7，1e-5 只吞存储噪声
      let minOpacity = data.minOpacity;
      if (changed) {
        /* params.minOpacity 是绝对 alpha（scaledOpacity 下限）；BRU 的 f14 是面板比例。
           换算口径与读侧 minOpacityRatio = minOpacity / opacity 完全一致。 */
        const maxOp = Number.isFinite(params.maxOpacity) ? Math.max(0, Math.min(1, params.maxOpacity)) : 1;
        const paintOp = Number.isFinite(params.paintOpacity) ? Math.max(0, Math.min(1, params.paintOpacity)) : 1;
        const opacity = Math.max(0.01, Math.min(1, nativeMinOpacity + (maxOp - nativeMinOpacity) * paintOp));
        minOpacity = opacity > 0.001 ? Math.max(0, Math.min(1, nativeMinOpacity / opacity)) : 0;
      }
      // f25 is the maximum flow. In old exports the target slider used
      // the template default (1) at zero, and a floor of .01 otherwise.
      // Compare with the actual exported value before restoring the BRU
      // original; f26 and f51 are independent lower settings.
      const savedFlow = Number.isFinite(data.nativeFlow) && data.nativeFlow >= 0 && data.nativeFlow <= 1
        ? data.nativeFlow : (data.flow > 0 ? Math.max(.01, data.flow) : 1);
      const nativeFlow = Number.isFinite(params.dynamicsGlazedFlow)
        ? Math.max(0, Math.min(1, params.dynamicsGlazedFlow)) : savedFlow;
      const flow = changedBridgeNumber(nativeFlow, savedFlow) ? nativeFlow : data.flow;
      return { legacyMinWidth: data.legacyMinWidth, minOpacity, flow,
        minFlow: data.minFlow, smallFlow: data.smallFlow, nativeMinOpacity, nativeFlow };
    } catch (e) { return null; }
  }

  // 5.3.8 (50521) native lerpAndClampSize + particleQuad: radius is
  // 128 * lerp(min,max,slider); the nominal tip side/diameter is 2 * radius.
  // Default shape rotation cancels the quad's pi/4 basis. AA padding is not size.
  function nativeSizeRange(params) {
    const limit = 1 + 15 * Math.max(0, Math.min(1, toRatio(params.plotSpacing, 0) / 0.02));
    return {
      low: Math.max(0, Math.min(limit, toRatio(params.minSize, 0.05))),
      high: Math.max(0, Math.min(limit, toRatio(params.maxSize, 1))),
      slider: Math.max(0, toRatio(params.paintSize, 0.25))
    };
  }
  // Retain continuous slider values. Suppress only float32 noise near an
  // integer, rather than quantising the active diameter or its ceiling.
  function nativePixelValue(px) {
    const nearest = Math.round(px);
    return Math.abs(px - nearest) <= Math.max(1e-6, px * 3e-7) ? nearest : px;
  }
  function nativeSizeDiameter(range, factor) {
    const radius = Math.min(range.high * 128, Math.max(range.low,
      128 * (range.low + (range.high - range.low) * range.slider * factor)));
    return Math.max(0, radius * 2);
  }
  // Procreate 5.4.15 真机标定常数（第342轮，iPad 2048x1536 画布）：
  //   1) 描边点距 = √2 × 直径 × plotSpacing（因 particleQuad 带 π/4 旋转基），
  //      而画世界Pro(0.984) / PS ABR(1.0) / Krita(1.0) 均按 1.0 × 直径 × (spacingPct/100)；
  //   2) 横向抖动 plotJitter 纯垂直笔迹方向，单侧最大幅度 ≈ (√2/2) × plotJitter × 直径，
  //      与画世界Pro/PS/Krita 的 scatterPct（单侧幅度 = scatterPct/100 × 直径）换算系数为 100/√2 ≈ 70.71。
  const PROCREATE_SPACING_SCALE = Math.SQRT2;
  const PLOT_JITTER_PCT_PER_UNIT = 100 / Math.SQRT2;
  // Shared by the reader and the return bridge. The count only affects
  // the projected BRU strength; it is not a position axis.
  function nativePlotJitter(params) {
    const x = Number(params.plotJitter) || 0, y = Number(params.plotJitterLongitudinal) || 0;
    const scatterPct = Math.max(0, Math.min(1000, Math.max(x, y) * PLOT_JITTER_PCT_PER_UNIT));
    // Native options count = trunc(float32(raw * 15)); plotting adds one stamp.
    const shapeCountRaw = Number(params.shapeCount) || 0;
    const scatterCount = Math.max(1, Math.min(16, Math.floor(Math.fround(Math.fround(shapeCountRaw) * 15)) + 1));
    return { scatterPct, scatterCount, scatterOn:scatterPct > 0.01 || scatterCount > 1,
      scatterBothAxes:x > 0.001 && y > 0.001 };
  }


  function nativeKritaScatterAxes(brush) {
    const before = brush.source === 'krita' && brush._rawParsedFlags;
    const native = before?.scatterAxes, axes = brush.scatterAxes;
    const known = a => typeof a?.x === 'boolean' && typeof a?.y === 'boolean';
    if (!known(native) || !known(axes)) return null;
    if (axes.x === native.x && axes.y === native.y &&
        typeof brush.scatterBothAxes === 'boolean' && typeof before.scatterBothAxes === 'boolean' &&
        brush.scatterBothAxes !== before.scatterBothAxes) {
      // The native Krita writer also uses stroke-wise X for a new one-axis selection.
      return { x: true, y: brush.scatterBothAxes };
    }
    return axes;
  }

  function plotJitterForBrush(brush, longitudinal) {
    const axes = nativeKritaScatterAxes(brush);
    // Krita X follows the path; its Y is perpendicular to the path.
    if (!brush.scatterOn || (axes ? !(longitudinal ? axes.x : axes.y) :
        (longitudinal && !brush.scatterBothAxes))) return 0;
    return Math.max(0, Math.min(10, (brush.scatterPct || 0) / PLOT_JITTER_PCT_PER_UNIT));
  }

  const PROCREATE_CALIB = Object.freeze({
    MIN_UNCLAMPED_MAX_SIZE: 0.25,     // Procreate 5.4.15 小于此 maxSize 会触发内部下限钳位（64px）
    SPARSE_TIP_MIN_SPACING_PCT: 20,   // 仅对间距 ≥20% 的链条/花边/印章笔尖做有效包围盒折算
    SPARSE_TIP_MAX_SPAN_RATIO: 0.72,  // 非透明内容沿笔迹方向占比 <72% 才视为含大片透明留白
    ALPHA_BBOX_THRESHOLD: 16,         // 判定有效笔尖像素的 alpha 下限
    SHADED_TIP_MIN_LUM_STD: 15,       // RGBA 立体灰度笔尖（如珍珠/金属配件）有效像素 RGB 亮度标准差下限
    SHADED_TIP_MIN_OPAQUE_RATIO: 0.55,// 有效像素中 alpha >= 240 占比下限（说明明暗靠 RGB 而非 alpha 承载）
    SHADED_TIP_MIN_PIXELS: 32         // 有效采样像素数下限
  });

  /* 识别「靠 RGB 明暗承载立体光影、alpha 仅作外轮廓」的画世界 RGBA 笔尖（如珍珠/钻石/金属配件，
     f42=false 但 RGB 亮度标准差显著）。Procreate Shape.png 只有单通道灰度，直接取 alpha 会把
     所有高光与立体切面抹平为实心剪影；用 (255 - lum) * alpha 编码后，白底深色画笔可保留立体明暗。 */
  function isShadedRgbaBruTip(tip) {
    if (!tip || !(tip.w > 0) || !(tip.h > 0) || !tip.rgba) return false;
    const rgba = tip.rgba;
    const nPix = tip.w * tip.h;
    const stride = nPix >= 65536 ? 4 : 1;
    const thr = PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD;
    let vis = 0, opaque = 0, lSum = 0, lSq = 0;
    for (let i = 0; i < nPix; i += stride) {
      const o = i * 4;
      const a = rgba[o + 3];
      if (a > thr) {
        vis++;
        if (a >= 240) opaque++;
        const l = (rgba[o] + rgba[o + 1] + rgba[o + 2]) / 3;
        lSum += l;
        lSq += l * l;
      }
    }
    if (vis < PROCREATE_CALIB.SHADED_TIP_MIN_PIXELS) return false;
    if (opaque / vis < PROCREATE_CALIB.SHADED_TIP_MIN_OPAQUE_RATIO) return false;
    const mean = lSum / vis;
    const std = Math.sqrt(Math.max(0, lSq / vis - mean * mean));
    return std >= PROCREATE_CALIB.SHADED_TIP_MIN_LUM_STD;
  }

  /* 计算笔尖图沿笔迹方向的有效内容包围盒占比（0..1）。
     画世界Pro 的链条/花边等装饰笔刷常在 1024² 画布中央只占 25%–35% 宽（四周大片透明留白），
     画世界按有效图形步进，而 Procreate 按整张 Shape.png 画布宽度的 √2×plotSpacing 步进，
     直接透传 spacingPct 会导致链条在 Procreate 里拉稀 2.5–3.7 倍而断开。 */
  function tipAlongSpanRatio(tip, angleDeg) {
    if (!tip || !(tip.w > 0) || !(tip.h > 0)) return 1;
    const w = tip.w, h = tip.h;
    const rgba = tip.rgba, data = tip.data;
    if (!rgba && !data) return 1;
    const bpp = tip.bpp || 1;
    const thr = PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD;
    let minX = w, maxX = -1, minY = h, maxY = -1;
    const step = (w >= 512 || h >= 512) ? 2 : 1;
    for (let y = 0; y < h; y += step) {
      const row = y * w;
      for (let x = 0; x < w; x += step) {
        const idx = row + x;
        const a = rgba ? rgba[idx * 4 + 3] : (bpp >= 3 ? Math.max(data[idx * bpp], data[idx * bpp + 1], data[idx * bpp + 2]) : data[idx]);
        if (a > thr) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return 1;
    const rx = Math.min(1, (maxX - minX + step) / w);
    const ry = Math.min(1, (maxY - minY + step) / h);
    const rad = ((Number(angleDeg) || 0) * Math.PI) / 180;
    const ca = Math.abs(Math.cos(rad)), sa = Math.abs(Math.sin(rad));
    const along = rx * ca + ry * sa;
    return Math.max(Math.min(rx, ry), Math.min(Math.max(rx, ry), along));
  }

  function bruToProcreateSpacingPct(brush) {
    const base = brush.spacingPct === undefined ? 10 : brush.spacingPct;
    if (brush.source !== 'bru' || brush._carriedProcreateGrain) return base;
    if (!(base >= PROCREATE_CALIB.SPARSE_TIP_MIN_SPACING_PCT)) return base;
    const ratio = tipAlongSpanRatio(brush.tip, brush.angle);
    if (!(ratio > 0.05 && ratio < PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO)) return base;
    return base * ratio;
  }

  /* 画世界 BRU 源若开启大小压感但 minSizeRatio >= 0.999（最小尺寸=100%），压力对尺寸无实际缩小作用；
     若直接写 Procreate minSize = maxSize，既会锁死尺寸滑块，又会使 roundnessArchiveParam 的
     [minSize, maxSize] 插值跨度坍缩为 0，把扁笔刷（如 24% 亮片、53% 铁锈铺）强行变成 100% 正圆。
     改为写出 minSize=0 + dynamicsPressureSize=0（物理上同样恒为 sizePx 且滑块与圆度完全正常），
     并在 brushConvBruExtra 记 fullMinSizeNoop 保证 BRU↔brushset 往返无损。 */
  function bruFullMinSizeNoop(brush) {
    if (!brush || brush.source !== 'bru' || brush._carriedProcreateGrain) return false;
    const pressure = brush.pressureSize === undefined ? brush.pressure : brush.pressureSize;
    if (!pressure) return false;
    const ratio = brush.minSizeRatio === undefined ? 0.05 : brush.minSizeRatio;
    return Number.isFinite(ratio) && ratio >= 0.999;
  }

  // BRU exposes its pressure gain separately from its physical width floor.
  // Only project the active modern control in the nonnegative range.
  function bruPencilSizeGain(brush, opts) {
    const before = brush._rawState, gain = brush.bruPressureSizeInfluence;
    if (brush.source === 'bru' && before?.pressureSize === true &&
        opts.pressure === undefined && !/^(on|off)$/.test(opts.pressureMode) &&
        opts.pressureCurve === undefined && opts.pressureCurves === undefined &&
        !brush._pcScalarRestore && !brush._pcScaledPencilSize && !brush._carriedProcreateGrain &&
        !brush.bruLegacyMinWidth && brush.pressureSize && !bruFullMinSizeNoop(brush) &&
        !before.bruLegacyMinWidth && Number.isFinite(before.bruPressureSizeInfluence) &&
        Number.isFinite(brush.minSizeRatio) && brush.minSizeRatio > 0 && brush.minSizeRatio < 0.999 &&
        Number.isFinite(gain) && gain >= 0 && gain < 100) return gain / 100;
  }

  function plotSpacingForBrush(brush) {
    return Math.max(0, Math.min(10, bruToProcreateSpacingPct(brush) / (100 * PROCREATE_SPACING_SCALE)));
  }

  // Photoshop's minimum diameter is a pressure endpoint, not a width
  // floor for the short axis. When the two conflict, move the floor r
  // into pressure strength: D*(1-(1-r)*(1-q)) = D*(r+(1-r)*q).
  // q is the pressure curve output. Do not turn a zero Rndn into an
  // invisible dab, or a weak positive response into our reader's off band.
  function abrPressureGeometry(brush) {
    if (brush.source !== 'abr' || !brush.pressureSize || brush.dynamicsControlSize !== 2) return null;
    const r = brush.minSizeRatio;
    if (!Number.isFinite(r) || r > 1 || !Number.isFinite(brush.roundness) ||
        !(brush.roundness > 0 && brush.roundness < 100 * r) || (r >= 0.95 && r < 1)) return null;
    return {strength:1 - r};
  }

  function sizeArchiveParams(brush, abrGeometry, spacing = plotSpacingForBrush(brush)) {
    const limit = 1 + 15 * Math.min(1, spacing / 0.02);
    const size = typeof brush.sizePx === 'number' && isFinite(brush.sizePx) && brush.sizePx > 0 ? brush.sizePx : 100;
    const targetHigh = Math.min(limit, Math.max(0.2, size) / 256);
    const pressure = (brush.pressureSize === undefined ? brush.pressure : brush.pressureSize) && !bruFullMinSizeNoop(brush);
    // Pixel SizeSensor already includes its low-pressure endpoint. Applying
    // the same floor again via minSize compresses the curve a second time.
    const pixel = brush.source === 'krita' && brush._rawParsedFlags && brush._rawParsedFlags.pixelSize;
    const curveFloor = pixel && brush.kritaCurves && brush.kritaCurves.Size && brush.minSizeRatio === pixel.floor;
    const ratio = curveFloor ? 0 : Math.max(0, Math.min(1, brush.minSizeRatio === undefined ? 0.05 : brush.minSizeRatio));
    const minMax = PROCREATE_CALIB.MIN_UNCLAMPED_MAX_SIZE;
    if (abrGeometry) {
      const high = Math.max(minMax, targetHigh);
      return { paintSize:targetHigh / high, maxSize:high, minSize:0 };
    }
    // 保持 maxSize >= minMax 并按 nativeSizeDiameter 公式反解 paintSize，避免小笔径被 Procreate 下限钳位。
    const carry = brush._carriedProcreateGrain;
    if (brush.source !== 'procreate' && (!carry || carry.keepBruSizeFloor) && targetHigh < minMax && limit >= minMax) {
      const high = minMax;
      const low = pressure ? targetHigh * ratio : 0;
      const slider = Math.max(0, Math.min(1, (targetHigh - low) / (high - low)));
      return { paintSize: slider, maxSize: high, minSize: low };
    }
    return { paintSize: 1, maxSize: targetHigh, minSize: pressure ? targetHigh * ratio : 0 };
  }
  function changedBridgeNumber(value, baseline) {
    // Keyed archives store float32; the JSON snapshot stores the original JS double.
    return Number.isFinite(value) && Number.isFinite(baseline) &&
      Math.abs(value - baseline) > Math.max(1e-6, Math.abs(baseline) * 1e-6);
  }
  function bridgeSizeEdits(ex, params, fullSize) {
    const saved = ex.procreateSize;
    if (saved && typeof saved === 'object') {
      const max = changedBridgeNumber(params.maxSize, saved.maxSize);
      const size = max || changedBridgeNumber(params.minSize, saved.minSize) ||
        changedBridgeNumber(params.paintSize, saved.paintSize);
      return {size, max, pressure: changedBridgeNumber(params.dynamicsPressureSize, saved.dynamicsPressureSize)};
    }
    // Older exports did not store the native controls. Rebuild the known
    // bounds, and only discard the exact source diameter for a visible change.
    if (!(ex.sizePx > 0) || !Number.isFinite(params.plotSpacing)) return {size: false, max: false, pressure: false};
    const spacing = Number.isFinite(ex.procreatePlotSpacing) ? ex.procreatePlotSpacing : params.plotSpacing;
    const generated = sizeArchiveParams({
      source: 'bru', sizePx: ex.sizePx, spacingPct: spacing * 100 * PROCREATE_SPACING_SCALE,
      minSizeRatio: ex.nativeMinSizeRatio, pressureSize: params.dynamicsPressureSize > 0.05
    });
    const expected = nativeSizeDiameter(nativeSizeRange(Object.assign({plotSpacing: spacing}, generated)), 1);
    const max = changedBridgeNumber(params.maxSize, generated.maxSize);
    const size = Math.abs(fullSize - expected) > 0.51;
    return {size, max, pressure: false};
  }

  function readProjectedBruPencilSize(ex, params, sizeRange, fullSize) {
    const saved = ex.procreateSize;
    if (ex.sizeGainProjected !== true || ex.fullMinSizeNoop || !saved ||
        !Number.isFinite(ex.sizeInfluence) || !(ex.sizeInfluence >= 0 && ex.sizeInfluence < 100) ||
        !Number.isFinite(saved.dynamicsPressureSize) ||
        changedBridgeNumber(saved.dynamicsPressureSize, ex.sizeInfluence / 100) ||
        !Number.isFinite(ex.nativeMinSizeRatio) || !(ex.nativeMinSizeRatio > 0 && ex.nativeMinSizeRatio < 0.999) ||
        !['minSize','maxSize','paintSize','plotSpacing'].every(k => Number.isFinite(saved[k]) && Number.isFinite(params[k])))
      return null;
    const gain = params.dynamicsPressureSize;
    if (!Number.isFinite(gain) || gain < 0 || gain > 1) return {gain:100};
    // An edited zero disables pressure. A BRU that started at zero still owns its floor.
    if (gain === 0 && ex.sizeInfluence !== 0) return {gain:0};
    const linear = key => {
      const curve = params[key];
      if (curve === undefined) return true;
      const pts = curve?.points?.['NS.objects'];
      return Array.isArray(pts) && pts.length === 2 && pts.some(v => parseCurvePoint(v)?.every(x => x === 0)) &&
        pts.some(v => parseCurvePoint(v)?.every(x => x === 1));
    };
    if (!linear('dynamicsPressureOverall') || !linear('dynamicsPressureSizeCurve') ||
        !Number.isFinite(fullSize) || fullSize <= 0 || sizeRange.low >= sizeRange.high ||
        sizeRange.slider <= 0 || sizeRange.slider > 1) return {gain:100};
    const floor = 256 * sizeRange.low / fullSize;
    if (!Number.isFinite(floor) || !(floor > 0 && floor < 1)) return {gain:100};
    return {
      gain: changedBridgeNumber(gain, saved.dynamicsPressureSize) ? gain * 100 : ex.sizeInfluence,
      floor: changedBridgeNumber(floor, ex.nativeMinSizeRatio) ? floor : ex.nativeMinSizeRatio
    };
  }

  function roundnessArchiveParam(brush, range) {
    const span = (range.high - range.low) * range.slider;
    if (!(span > 0)) return 1;
    const ratio = Math.max(0, Math.min(1, (brush.roundness === undefined ? 100 : brush.roundness) / 100));
    return Math.max(0, Math.min(1, (ratio * nativeSizeDiameter(range, 1) / 256 - range.low) / span));
  }
  function nativeClippedSlider(p) {
    return p.version === 2 && p.plotSpacingVersion === 1 && Math.fround(p.paintSize) === p.paintSize &&
      p.paintSize > 1 && p.paintSize * (1 - .5 * p.dynamicsPressureSize) < 1;
  }
  // Native lerpAndClampSize caps BOTH bounds as a function of plotSpacing.
  // Editing only spacing must keep the effective range and current diameter
  // whenever they fit the new cap; do not wake previously clamped bounds.
  function nativeSpacingGeometry(brush, opts, plotSpacing) {
    const before = brush._rawNormalized;
    if (brush.source !== 'procreate' || !before || brush._nativeArchiveBackup || brush._nativeArchiveRestore ||
        brush._carriedProcreateGrain || brush._pcScalarRestore ||
        (opts.pressure !== false && (opts.pressure !== undefined || /^(on|off)$/.test(opts.pressureMode) ||
          brush.pressureSize !== before.pressureSize)) ||
        (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
        !['sizePx','maxSizePx','minSizeRatio','roundness'].every(k => brush[k] === before[k])) return null;
    const p = validatedNativeParams(brush._rawArchive);
    if (!p || Object.keys(p).some(k => /^brushConv/i.test(k)) || !Number.isFinite(plotSpacing) ||
        !['minSize','maxSize','paintSize','shapeRoundness','dynamicsPressureSize','plotSpacing'].every(k => Number.isFinite(p[k])) ||
        p.minSize < 0 || p.maxSize < p.minSize || p.paintSize < 0 ||
        (p.paintSize > 1 && (!(opts.forceRebuild || opts.fidelity === false) || !nativeClippedSlider(p))) ||
        p.shapeRoundness < 0 || p.shapeRoundness > 1 || p.dynamicsPressureSize < 0 || p.dynamicsPressureSize > 1 ||
        p.plotSpacing < 0) return null;
    const oldRange = nativeSizeRange(p);
    const newCap = nativeSizeRange({...p, plotSpacing, maxSize:16}).high;
    const low = Math.min(oldRange.low, newCap), high = Math.min(oldRange.high, newCap);
    // Spacing changes the size ceiling. Below it, the original v2
    // float32 overshoot still describes the whole pressure response.
    if (p.paintSize > 1 && opts.pressure !== false && high === p.maxSize && low === p.minSize) {
      return {values:{minSize:low, maxSize:high, paintSize:p.paintSize,
        shapeRoundness:p.shapeRoundness, dynamicsPressureSize:p.dynamicsPressureSize}, native:p};
    }
    const oldSize = nativeSizeDiameter(oldRange, 1), size = Math.min(oldSize, high * 256);
    const slider = high > low && (high !== oldRange.high || low !== oldRange.low || p.paintSize > 1)
      ? Math.max(0, Math.min(1, (size / 256 - low) / (high - low))) : Math.min(1, p.paintSize);
    let shapeRoundness = p.shapeRoundness;
    const diameterClamped = oldSize - size > 0.01;
    if ((diameterClamped || p.paintSize > 1) && oldSize > 0) {
      const roundness = 100 * nativeSizeDiameter(oldRange, p.shapeRoundness) / oldSize;
      shapeRoundness = roundnessArchiveParam({roundness}, {low, high, slider});
    }
    const from = Math.round(oldSize * 10) / 10, to = Math.round(size * 10) / 10;
    const name = '「' + (brush.name || '未命名笔刷') + '」';
    if (diameterClamped) opts._onSpacingClamp?.(name + '原笔径 ' + from +
      ' px 超过 Procreate 新间距下的尺寸上限，实际为 ' + to + ' px');
    else if ((oldRange.high - high) * 256 > 0.1)
      opts._onSpacingClamp?.(name + '当前笔径保持不变，新间距下可调上限由 ' +
        Math.round(oldRange.high * 2560) / 10 + ' px 降至 ' + Math.round(high * 2560) / 10 + ' px');
    // A clipped v2 slider cannot be represented exactly after normalizing
    // to 100%. Match both pressure endpoints and flag the changed midrange.
    let strength = opts.pressure === false ? 0 : p.dynamicsPressureSize;
    if (p.paintSize > 1 && strength && size > low * 256) {
      const light = nativeSizeDiameter(oldRange, 1 - strength);
      strength = Math.max(0, Math.min(1, (size - light) / (size - low * 256)));
      opts._onSpacingClamp?.(name + '旧版笔径滑块超过 100%，重建后中段压感为近似值');
    }
    return {values:{minSize:low, maxSize:high, paintSize:slider, shapeRoundness,
      dynamicsPressureSize:strength}, native:p};
  }

  function rotationArchiveParam(brush) {
    const before = brush._rawNormalized;
    const aliasEdited = before && brush.procreateRotationScatterPct !== before.procreateRotationScatterPct && brush.angleJitterDeg === before.angleJitterDeg;
    const raw = aliasEdited || brush.angleJitterDeg === undefined
      ? (brush.procreateRotationScatterPct || 0) / 100
      : brush.angleJitterDeg / (brush.source === 'abr' ? 100 : 180);
    return Math.max(0, Math.min(2, raw));
  }
  // Brush options call ValkyrieDocument.angleFromOrientation:, not UIKit's
  // same-named helpers: 1/2/3/4 -> 0/180/90/-90 degrees (5.3.8 native code).
  function orientationDegrees(params) {
    return ({2:180,3:90,4:-90})[params.shapeOrientation] || 0;
  }
  function directionArchiveParams(brush) {
    const before=brush._rawNormalized || brush._rawState;
    const modeEdited=before && brush.bruRotationMode!==before.bruRotationMode;
    const controlEdited=before && brush.dynamicsControlAngle!==before.dynamicsControlAngle;
    if (!modeEdited && !controlEdited && brush.source==='procreate' && brush._params) {
      return {shapeRotation:toRatio(brush._params.shapeRotation,0),shapeAzimuth:!!brush._params.shapeAzimuth};
    }
    const follows=modeEdited ? brush.bruRotationMode===1 : controlEdited ? brush.dynamicsControlAngle===6
      : !brush._bruModernRotationOff && (brush.bruRotationMode===1 || brush.dynamicsControlAngle===6);
    return {shapeRotation:follows?1:0,shapeAzimuth:false};
  }

  function opaqueLightShape(w, h, rgba) {
    let minA = 255, maxL = 0, borderL = 0, borderN = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const a = rgba[o + 3];
        if (a < minA) minA = a;
        if (minA < 250) return false;
        const l = (rgba[o] + rgba[o + 1] + rgba[o + 2]) / 3;
        if (l > maxL) maxL = l;
        if (x === 0 || y === 0 || x === w - 1 || y === h - 1) { borderL += l; borderN++; }
      }
    }
    return borderN > 0 && borderL / borderN < 24 && maxL > 32;
  }

  // RGB 影响透明度的笔尖按亮处着墨。无此标志时先区分黑底亮形与彩色立体图案，
  // 后者用暗部表现阴影。Alpha 只乘一次，原始像素留给原生往返。
  function bruCoverage(brush, tip) {
    if (brush.source !== 'bru' || !tip || !tip.rgba) return null;
    const { w, h, rgba } = tip;
    let light = brush.bruShapeRgbOpacity;
    if (!light) {
      if (brush._carriedProcreateGrain) return null;
      light = opaqueLightShape(w, h, rgba);
      if (!light && !isShadedRgbaBruTip(tip)) return null;
    }
    const read = function (o) {
      const v = Math.max(rgba[o], rgba[o + 1], rgba[o + 2]);
      return Math.round((light ? v : 255 - v) * rgba[o + 3] / 255);
    };
    // 第345轮楠.bru 黑色 RGB + Alpha：亮度结果全空时仍按原 Alpha 着墨。
    for (let i = 0; i < rgba.length; i += 4) if (read(i)) return read;
    return null;
  }

  function bruMaskTip(brush, tip) {
    const read = bruCoverage(brush, tip);
    if (!read) return tip;
    const rgba = new Uint8Array(tip.rgba.length).fill(255);
    for (let i = 0; i < rgba.length; i += 4) rgba[i + 3] = read(i);
    return { w: tip.w, h: tip.h, rgba };
  }

  function luminanceToTip(im, inverted) {
    // Procreate shape: white = opaque, black = transparent (luminance as coverage)
    // shapeInverted（笔刷工作室 → 形状 → 反转）翻转明暗，透明底仍保持透明
    const w = im.width, h = im.height;
    const rgba = new Uint8Array(w * h * 4);
    const src = im.rgba;
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      let l = Math.max(src[o], src[o + 1], src[o + 2]);
      if (inverted) l = 255 - l;
      const a = src[o + 3] === 255 ? l : Math.round((l * src[o + 3]) / 255);
      rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = a;
    }
    return { w, h, rgba };
  }

  function decodeShape(entry, inverted) {
    if (!entry) return null;
    try {
      const im = png.decode(entry.data());
      return luminanceToTip(im, !!inverted);
    } catch (e) { return null; }
  }

  function previewTip(brush) {
    const tip = brush.tip;
    if (!tip || brush.shapeInverted || brush.bruShapeRgbOpacity !== true ||
        brush._bruExtra?.rgbOpacityLightShape || brush._bruRgbOpacityDark === false ||
        !brush._bruTipRaw || !brush._rawShape || !brush._bruTipShapeHash) return tip;
    if (util.md5(brush._rawShape) !== brush._bruTipShapeHash) return tip;
    try {
      // Older bridge archives can retain the source BRU image alongside an inverted Shape.png.
      const source = luminanceToTip(png.decode(brush._bruTipRaw), false);
      if (source.w === tip.w && source.h === tip.h) return source;
      return { w: tip.w, h: tip.h, rgba: png.resize(source.rgba, source.w, source.h, tip.w, tip.h) };
    } catch (e) { return tip; }
  }

  /* 从内置图库里按文件名找一张图（Shape 或 Grain 共用）：支持 .png/.jpg 同 stem、
     预先解码的 rgba（浏览器 canvas 解 progressive JPEG 后传入）与原始字节两种。 */
  function lookupLibraryImage(bundledPath, shapeResources) {
    if (!bundledPath || !shapeResources) return null;
    const base = String(bundledPath).split(/[\\/]/).pop().toLowerCase();
    const stem = base.replace(/\.[a-z0-9]+$/i, '');
    // 先尝试精确文件名和常见扩展名，命中时不再遍历整套图库。
    function* candidates() {
      yield base;
      yield stem + '.png';
      yield stem + '.jpg';
      yield stem + '.jpeg';
      yield stem;
      if (shapeResources.keys) {
        for (const k of shapeResources.keys()) {
          if (String(k).toLowerCase().replace(/\.[a-z0-9]+$/i, '') === stem) yield k;
        }
      }
    }
    const seen = new Set();
    for (const k of candidates()) {
      if (seen.has(k)) continue;
      seen.add(k);
      const lib = shapeResources.get ? shapeResources.get(k) : shapeResources[k];
      if (!lib) continue;
      try {
        if (lib.rgba && lib.w && lib.h && lib.rgba.length >= lib.w * lib.h * 4) {
          return { w: lib.w, h: lib.h, rgba: lib.rgba };
        }
        const bytes = lib.data ? lib.data() : lib;
        if (!bytes || !bytes.length) continue;
        const im = jpeg && jpeg.isJpeg(bytes) ? jpeg.decode(bytes) : png.decode(bytes);
        return { w: im.width, h: im.height, rgba: im.rgba };
      } catch (e) { /* 这张解不开就换下一个候选 */ }
    }
    return null;
  }

  /* 【第287轮】缺图提示统一出口。
     起因（真实用户反馈）：图库明明已加载（卡片上已有「图库补回」标签），提示却仍是
     「缺少内置笔尖原图 Procreate_Library/Pelion_Shape.png；…跨软件圆头仅为近似」，
     用户只能理解成「下载图库没生效」。真因是**内置图库 292 张里没有任何 *_Shape.png**——
     Procreate 内置笔刷（Pelion / Huntsman / Shearwater 之类）的 Shape 只在 App 内，
     导出包里只留引用（Procreate_Library/xxx_Shape.png）。所以必须把两种原因分开报：
       库没装     → 去下载（现有按钮）
       库在场但没这张 → 下载一百次也没有，得从 Procreate 导出该笔刷，或把 Shape.png 放进图库文件夹
     判定不需要新增字段：库是否非空、有没有引用、tip/shapeFromLibrary 是否已补上，提示点全都拿得到。 */
  /* 【第300轮】Procreate_Library/ 前缀的引用来自 Procreate 5.4 及以上的内置库。
     单看「库里没有」还不足以解释「为什么我的内置图库也没有」——本工具这份图库是从 5.3.8 提的，
     5.3.8 的 622 个资源里既没有 Procreate_Library 这个前缀，也没有 Pelion 这批新笔刷。
     【第302轮（作者：Claude）R302-02】第301轮后精简图库已并入 5.4.15 的 Procreate_Library，
     「图库取自 5.3.8、再下载也补不上」对精简图库不再成立。还会缺图的只剩两种：挂的是原图图库包
     （仍只有 5.3.8 资源），或笔刷来自比 5.4.15 更新的 Procreate。 */
  const NEWER_LIB_HINT = '注意：Procreate_Library/ 前缀是 Procreate 5.4 及以上的内置资源命名。' +
    '精简内置图库已收录 Procreate 5.4.15 的这组图，仍然缺图通常是两种情况：' +
    '① 挂的是「原图图库包」（目前只有 5.3.8 的资源）——改用精简图库即可补上；' +
    '② 笔刷来自比 5.4.15 更新的 Procreate，新增的内置图图库里还没有。';

  function missingShapeWarning(brush, withName, shapeResources) {
    const p = brush && brush.bundledShapePath;
    const prefix = withName ? String((brush && brush.name) || '未命名') + ': ' : '';
    if (!p) {
      return prefix + (withName ? '没有可解码Shape图；跨软件圆头仅为近似'
        : '该笔刷没有可解码Shape图；跨软件只能生成近似圆头，原笔尖未确认');
    }
    const libCount = shapeResources && typeof shapeResources.size === 'number' ? shapeResources.size : 0;
    const backfilled = !!(brush && (brush.shapeFromLibrary || brush.tip));
    if (libCount > 0 && !backfilled) {
      return prefix + '缺少内置笔尖原图 ' + p + '：内置图库 ' + libCount + ' 张里没有这张' +
        '（它是 Procreate 内置笔刷自带的形状，Procreate 导出笔刷时只写引用、不打包像素——' +
        '所以再导一次也一样）。' + NEWER_LIB_HINT + '原图只在 Procreate 安装包里（Procreate_Library/ 这组 xxx_Shape.png）：' +
        '取出来后放进图库文件夹并重新挂载图库就能补回；拿不到就只能用合成圆头近似';
    }
    return prefix + '缺少内置笔尖原图 ' + p + '；Procreate原生导出保留引用，跨软件圆头仅为近似';
  }

  /* 【第272轮】事后补挂内置素材。
     适用于「先导入笔刷、后导入/下载素材库」的顺序：解析那一刻 shapeResources 还没到位，
     bundledShapePath / bundledGrainPath 解析不出像素，笔刷就被定型成「无笔尖 / 无纹理」，
     之后再导库也不会回头补 —— 用户看到的就是「导入了图库仍然没有纹理」。
     这里按同一套 lookupLibraryImage 规则重试一遍，成功就把 tip / _grainRgba / hasTexture 补上。
     返回补到的项数（0 表示库里确实没有这些图）。 */
  function attachBundledAssets(brush, shapeResources) {
    if (!brush || brush.source !== 'procreate' || !shapeResources) return 0;
    let fixed = 0;
    const shapePath = typeof brush.bundledShapePath === 'string' ? brush.bundledShapePath : '';
    if (!brush.tip && shapePath && shapePath !== '$null' &&
        !/(^|[\\/])(?:\.\.|QuickLook|Signature)([\\/]|$)|(^|[\\/])Grain\.png$/i.test(shapePath)) {
      brush._bundledShapeLookupDeferred = false;
      const image = lookupLibraryImage(shapePath, shapeResources);
      if (image) {
        const tip = tipFromDecodedImage(image, brush.shapeInverted === true);
        if (tip) {
          brush.tip = tip;
          brush.tipSource = 'library';
          brush.shapeFromLibrary = true;
          brush.resolvedShapePath = shapePath;
          fixed++;
        }
      }
    }
    const grainPath = typeof brush.bundledGrainPath === 'string' ? brush.bundledGrainPath : '';
    if (!brush._grainRgba && grainPath && grainPath !== '$null') {
      brush._bundledGrainLookupDeferred = false;
      const image = lookupLibraryImage(grainPath, shapeResources);
      if (image) {
        brush._grainRgba = { w: image.w, h: image.h, rgba: image.rgba };
        brush._pcLateLibraryGrain = {path:grainPath, fingerprint:util.brushFingerprint({tip:brush._grainRgba})};
        brush.grainFromLibrary = true;
        brush.hasGrain = true;
        brush.hasTexture = Number(brush.textureDepth) > 0;
        fixed++;
      }
    }
    const sub = brush.dualOn && brush.dualSubBrush;
    if (sub) {
      const hadTip = !!sub.tip;
      fixed += attachBundledAssets(sub, shapeResources);
      // Replace the parser's temporary round tip only while it is unedited.
      if (!hadTip && sub.tip && (!brush.dualTip || brush._rawDualTipState === util.brushFingerprint({ tip: brush.dualTip }))) {
        brush.dualTip = sub.tip;
        brush._rawDualTipState = util.brushFingerprint({ tip: sub.tip });
      }
    }
    return fixed;
  }

  function readBrushFolder(entries, prefix, shapeResources, entryByName, folderEntries, initialPixelHashes, setName) {
    // Only share fingerprints while initializing this brush and its sub-brush.
    // Export must hash again to detect in-place pixel edits.
    initialPixelHashes = initialPixelHashes || new WeakMap();
    // prefix like 'UUID/' ('' for single-file .brush)
    // brushset 解析时传入一次性索引，避免每支笔刷都扫描整个 ZIP。
    const pool = folderEntries || entries;
    const find = suffix => entryByName ? entryByName.get(prefix + suffix) : entries.find(e => e.name === prefix + suffix);
    const arcEntry = find('Brush.archive');
    if (!arcEntry) return null;
    let params = {};
    try { params = plist.unarchive(arcEntry.data()) || {}; } catch (e) { params = {}; }
    let name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name || name === '$null') name = '';
    let subArcEntry = null, subShapeEntry = null;
    const subArcCandidates = pool.filter(function (e) {
      return e.name.indexOf(prefix) === 0 && /^Sub\d+\/Brush\.archive$/.test(e.name.slice(prefix.length));
    });
    if (subArcCandidates.length) {
      const subPrefix = subArcCandidates[0].name.replace(/Brush\.archive$/, '');
      subArcEntry = subArcCandidates[0];
      subShapeEntry = (entryByName ? entryByName.get(subPrefix + 'Shape.png') : pool.find(function (e) { return e.name === subPrefix + 'Shape.png'; })) || null;
    }
    let shapeEntry = find('Shape.png');
    const bundledShapePath = typeof params.bundledShapePath === 'string' && params.bundledShapePath !== '$null' ? params.bundledShapePath : '';
    let resolvedShapePath = '';
    let shapeFromLibrary = false;
    let shapeLookupDeferred = false;
    const shapeInverted = params.shapeInverted === true;
    let tipFromShape = decodeShape(shapeEntry, shapeInverted);
    if (!tipFromShape && bundledShapePath && !/(^|[\\/])(?:\.\.|QuickLook|Signature)([\\/]|$)|(^|[\\/])Grain\.png$/i.test(bundledShapePath)) {
      // Resolve only an explicit source reference, never a thumbnail or Grain.
      const resource = find(bundledShapePath) || (entryByName ? entryByName.get(bundledShapePath) : entries.find(e=>e.name===bundledShapePath));
      shapeLookupDeferred = !resource && !shapeEntry && !shapeResources;
      if (resource) {
        try {
          const bytes=resource.data();
          const im=jpeg && jpeg.isJpeg(bytes) ? jpeg.decode(bytes) : png.decode(bytes);
          const raw=(jpeg && jpeg.isJpeg(bytes)) || im.width > 2048 || im.height > 2048 ? sourceShapePng(im.width,im.height,im.rgba) : bytes;
          shapeEntry={name:prefix+'Shape.png',data:()=>raw};
          tipFromShape=decodeShape(shapeEntry,shapeInverted);
          resolvedShapePath=bundledShapePath;
        } catch(e) { /* retain the unresolved reference; no substitute image */ }
      }
      // 用户自带的内置笔尖图库（Procreate App 内置资源，导出笔刷包时不会被打包）
      if (!tipFromShape && shapeResources) {
        const image = lookupLibraryImage(bundledShapePath, shapeResources);
        if (image) {
          tipFromShape = tipFromDecodedImage(image, shapeInverted);
          resolvedShapePath = bundledShapePath;
          shapeFromLibrary = true;
        }
      }
    }
    const grainEntry = find('Grain.png');
    // Grain is an independent texture, never a substitute for a bundled Shape.
    const tipFromGrain = null;
    const tip = tipFromShape || tipFromGrain;
    /* Procreate 自带纹理（bundledGrainPath）：导出 brushset 时不会打包，只留文件名
       （如 Brush-Artery-Willow-Grain.jpg / European-Paper.jpg）。以前只解析 Shape 的
       内置图引用，漏了 Grain，导致这类笔刷转出来全是实心笔画（用户截图「左实心、右有颗粒」）。 */
    const bundledGrainPath = typeof params.bundledGrainPath === 'string' && params.bundledGrainPath !== '$null' ? params.bundledGrainPath : '';
    let grainFromLibrary = false;
    let grainRgba = null;
    if (grainEntry) {
      try {
        const im = png.decode(grainEntry.data());
        grainRgba = { w: im.width, h: im.height, rgba: im.rgba };
      } catch (e) { grainRgba = null; }
    }
    if (!grainRgba && bundledGrainPath && shapeResources) {
      const fromLib = lookupLibraryImage(bundledGrainPath, shapeResources);
      if (fromLib) { grainRgba = fromLib; grainFromLibrary = true; }
    }
    const tipSource = tipFromShape ? (shapeFromLibrary ? 'library' : 'shape') : (tipFromGrain ? 'grain' : 'none');
    const sizeRange = nativeSizeRange(params);
    // 天生会画真样有 4% 的笔压；未带来源标记的 Procreate 仍沿用原阈值。
    const fromGoPaint = params.brushConvGoPressure === '1';
    const pressureCutoff = fromGoPaint ? 0 : 0.05;
    const pressSize = toRatio(params.dynamicsPressureSize, 0);
    const pressOpacity = toRatio(params.dynamicsPressureOpacity, 0);
    const maxOpacity = toRatio(params.maxOpacity, 1);
    const paintOpacity = toRatio(params.paintOpacity, 1);
    const minOpacity = toRatio(params.minOpacity, 0);
    const spacing = toRatio(params.plotSpacing, 0);
    const fullSize = nativeSizeDiameter(sizeRange, 1);
    const sizePx = Math.max(0.2, Math.min(4096, nativePixelValue(fullSize)));
    // Native scaledOpacity interpolates BOTH bounds, then clamps to 1%..100%.
    // This is the nominal alpha parameter, not the renderer's final pixel alpha.
    const opacity = Math.max(0.01, Math.min(1, minOpacity + (maxOpacity - minOpacity) * paintOpacity));
    const minSizeRatio = pressSize > pressureCutoff && fullSize > 0 ? Math.max(0, Math.min(1,
      nativeSizeDiameter(sizeRange, 1 - Math.min(1, pressSize)) / fullSize)) : 1;
    const minOpacityRatio = pressOpacity > pressureCutoff ? Math.max(0, Math.min(1, minOpacity / opacity)) : 1;
    const nv = function (k, d) { const raw = params[k]; if (raw === null || raw === undefined || raw === '') return d === undefined ? 0 : d; const v = Number(raw); return isFinite(v) ? v : (d === undefined ? 0 : d); };
    // Procreate 的 shapeAngle 存的是弧度（真实样本 -1.5708 = -90°）
    const angleDeg = nv('shapeAngle') * 180 / Math.PI + orientationDegrees(params);
    // Native image rotation is shapeRotation * tangent. Stylus azimuth
    // suppresses the tangent input, so it must never enable direction mode.
    const followsDirection = !params.shapeAzimuth && Math.abs(nv('shapeRotation') - 1) < 0.000001;
    const roundnessPct = fullSize > 0 ? Math.max(0, Math.min(100,
      nativeSizeDiameter(sizeRange, Math.max(0, Math.min(1, nv('shapeRoundness', 1)))) / fullSize * 100)) : 100;
    const touchTaperActive = nv('taperSize') > 0.001 || nv('taperOpacity') > 0.001;
    const pencilTaperActive = nv('pencilTaperSize') > 0.001 || nv('pencilTaperOpacity') > 0.001;
    const usePencilTaper = !touchTaperActive && (pencilTaperActive || (
      !(nv('taperStartLength') > 0.001 || nv('taperEndLength') > 0.001) &&
      (nv('pencilTaperStartLength') > 0.001 || nv('pencilTaperEndLength') > 0.001)
    ));
    const taperSizeV = usePencilTaper ? nv('pencilTaperSize') : nv('taperSize');
    const taperOpacityV = usePencilTaper ? nv('pencilTaperOpacity') : nv('taperOpacity');
    const taperStartKey = usePencilTaper ? 'pencilTaperStartLength' : 'taperStartLength';
    const taperEndKey = usePencilTaper ? 'pencilTaperEndLength' : 'taperEndLength';
    const taperStartLen = nv(taperStartKey);
    const taperEndLen = nv(taperEndKey);
    const taperOn = taperSizeV > 0.001 || taperOpacityV > 0.001;
    const wetAmount = nv('wetEdgesAmount');
    const smudgeSizeV = nv('smudgeSize'), smudgeOpacityV = nv('smudgeOpacity');
    // Paint/Smudge/Erase are separate tools. Their remembered size/opacity
    // does not select the Smudge tool or make this a pure smudging brush.
    const smudgeOnV = false;
    const smudgeAmount = 0;
    const wetAccum = nv('dynamicsWetAccumulation');
    const grainDepthV = nv('grainDepth', 0);
    const grainDepthJitter = nv('grainDepthJitter');
    const grainDepthMin = nv('grainDepthMinimum');
    const texScaleV = nv('textureScale', 1);
    // Procreate stores signed offsets. Both omitted settings are neutral (0).
    const texBrightV = nv('textureBrightness');
    const texContrastV = nv('textureContrast');
    const plotJitterV = nv('plotJitter');
    // 第342轮标定：Procreate 有三套独立稳定器（StreamLine / 稳定化 / 运动过滤），取最大强度供跨格式平滑使用
    const smoothingV = Math.max(nv('plotSmoothing'), nv('plotMovingAverageStabilization'), nv('plotFFTSmoothingAmount'));
    const hueDyn = Math.max(nv('dynamicsPressureHue'), nv('dynamicsJitterHue'), nv('dynamicsJitterStrokeHue'));
    const satDyn = Math.max(nv('dynamicsPressureSaturation'), nv('dynamicsJitterSaturation'), nv('dynamicsJitterStrokeSaturation'));
    const briDyn = Math.max(
      nv('dynamicsPressureBrightness'),
      nv('dynamicsJitterLightness'), nv('dynamicsJitterStrokeLightness'),
      nv('dynamicsJitterDarkness'), nv('dynamicsJitterStrokeDarkness')
    );
    const fgBgDyn = Math.max(nv('jitterSecondary'), nv('jitterStrokeSecondary'));
    /* 【第339轮】副色（Procreate「Secondary Color」＝画世界「辅助颜色」）不止随机驱动。
       Procreate 的 Color Dynamics 里 Secondary Color 有 5 个输入源：每笔尖随机
       (jitterSecondary)、整笔随机 (jitterStrokeSecondary)、压力、倾斜、滚轮。
       缪斯之梦整包的 🌗 双色笔刷与 ✨ 亮晶晶笔刷用的是**压力**驱动
       （dynamicsPressureSecondaryColor = 1.0 / 0.99 / 0.69 / 0.50，jitter 只有 0~0.28），
       旧解析只看 jitter，于是 colorDynamicsOn 算成 false，转画世界时既不写 f61 也不写 f109
       —— 整包双色笔刷落地成单色（用户报的「丢失双色笔刷」就是这个）。
       secondaryColorAmount 记录统一模型中的折算强度。压力按曲线在 0..1 上的均值积分，
       倾斜和滚轮按半行程折算。BRU 写出从原档分别取得压力副色和其他驱动。 */
    const secJitter = fgBgDyn;
    const secPressure = nv('dynamicsPressureSecondaryColor') * curveAverage(params.dynamicsPressureSecondaryColorCurve);
    const secTilt = nv('dynamicsTiltSecondaryColor') * 0.5;
    const secRoll = nv('dynamicsRollSecondaryColor') * 0.5;
    const secInputDyn = Math.max(secPressure, secTilt, secRoll);
    const secondaryAmount = Math.max(secJitter, secInputDyn);
    const hasPerTipColor = nv('dynamicsJitterHue') > 0.001 || nv('dynamicsJitterSaturation') > 0.001 || nv('dynamicsJitterLightness') > 0.001 || nv('dynamicsJitterDarkness') > 0.001 || nv('jitterSecondary') > 0.001;
    const hasStrokeColor = nv('dynamicsJitterStrokeHue') > 0.001 || nv('dynamicsJitterStrokeSaturation') > 0.001 || nv('dynamicsJitterStrokeLightness') > 0.001 || nv('dynamicsJitterStrokeDarkness') > 0.001 || nv('jitterStrokeSecondary') > 0.001;
    const sizeJitV = nv('dynamicsJitterSize');
    const pressureRound = nv('dynamicsPressureShapeRoundness');
    const dualBlendMode = Number(params.dualBlendMode) || 0;
    const tiltSizeDyn = Math.max(0, Number(params.dynamicsTiltSize) || 0);
    const tiltOpacityDyn = Math.max(0, Number(params.dynamicsTiltOpacity) || 0);
    const tiltAngleDyn = Math.max(0, Number(params.dynamicsTiltAngle) || 0);
    // Procreate 5.4.15 实测标定（第342轮）：dynamicsTiltShapeRoundness=1 为 UI 0%（关闭），0 为 -100%（压扁）。
    // 统一模型 tiltRoundnessDyn 语义为「倾斜压扁强度 0..1」（0=关闭），故读侧取 1 - raw。
    const tiltRoundnessDyn = params.dynamicsTiltShapeRoundness === undefined
      ? 0 : Math.max(0, Math.min(1, 1 - Number(params.dynamicsTiltShapeRoundness)));
    const speedSizeDyn = Math.max(0, Number(params.dynamicsSpeedSize) || 0);
    const speedOpacityDyn = Math.max(0, Number(params.dynamicsSpeedOpacity) || 0);
    // Procreate 参数语义（与官方 Brush Studio 一致）：
    //   Stroke Path 的 Jitter(plotJitter) = 位置散布；Shape 的 Scatter(shapeScatter) = 每颗笔尖随机旋转
    //   过去把 shapeScatter 当位置散布会写出过大的 PS 散布（包浆笔刷 2 → 200%），必须分开映射。
    let brushSubRaw = null;
    const shapeScatterRaw = Number(params.shapeScatter) || 0;
    const countJitterRaw = Number(params.shapeCountJitter) || 0;
    let dualOn = false, dualTip = null, dualSubName = '', dualBlendNum = 0, subBrush = null;
    if (subArcEntry) {
      try {
        const subParams = plist.unarchive(subArcEntry.data()) || {};
        subBrush = readBrushFolder(entries, subArcEntry.name.slice(0, -'Brush.archive'.length), shapeResources, null, null, initialPixelHashes);
        dualOn = true;
        dualSubName = typeof subParams.name === 'string' ? subParams.name : '';
        dualBlendNum = Number(params.dualBlendMode) || 0;
        if (subBrush) dualTip = subBrush.tip;
        if (!dualTip && subShapeEntry) dualTip = decodeShape(subShapeEntry, subParams.shapeInverted === true);
        if (!dualTip) dualTip = roundTip(96);
        brushSubRaw = { archive: subArcEntry.data(), shape: subShapeEntry ? subShapeEntry.data() : null };
      } catch (e) { /* ignore */ }
    }
    // 第342轮真机标定：plotJitter 纯垂直笔迹方向，plotJitterLongitudinal 纯沿笔迹方向，
    // 单侧最大幅度 ≈ (√2/2) × val × 直径，故统一模型 scatterPct = val × (100/√2)；
    // shapeScatter 在 Procreate 5.4.15 UI 为线性 ×100%（0.5 → 50%，1.0 → 100%）。
    const plot = nativePlotJitter(params);
    const rotationScatterPct = Math.max(0, Math.min(100, shapeScatterRaw * 100));
    /* 【第350轮】BRU 往返标记要在对象字面量之前读出来：`flowPct` 的取值依赖它，
       原先写在字面量里只能靠 `params.brushConvBruPressure` 猜「有没有标记」。 */
    const bruPressureData = readBruPressure(params);
    const brush = {
      name,
      tip,
      tipSource,
      bundledShapePath,
      bundledGrainPath,
      grainFromLibrary,
      shapeFromLibrary,
      resolvedShapePath,
      _rawArchive: arcEntry.data(),
      _rawShape: shapeEntry ? shapeEntry.data() : null,
      _rawGrain: grainEntry ? grainEntry.data() : null,
      _grainRgba: grainRgba,
      _bundledShapeLookupDeferred: shapeLookupDeferred,
      _bundledGrainLookupDeferred: !!bundledGrainPath && !grainEntry && !shapeResources,
      _nativeGrainReadFailed: !!grainEntry && !grainRgba,
      sizePx,
      maxSizePx: Math.max(sizePx, nativePixelValue(sizeRange.high * 256)),
      spacingPct: Math.max(0, Math.min(1000, spacing * 100 * PROCREATE_SPACING_SCALE)),
      opacity,
      minSizeRatio,
      minOpacityRatio,
      procreateDualBlendMode: dualBlendMode,
      tiltSizeDyn: tiltSizeDyn,
      tiltOpacityDyn: tiltOpacityDyn,
      tiltAngleDyn: tiltAngleDyn,
      tiltRoundnessDyn: tiltRoundnessDyn,
      speedSizeDyn: speedSizeDyn,
      speedOpacityDyn: speedOpacityDyn,
      dualOn: dualOn || undefined,
      dualTip: dualTip || undefined,
      dualBlendMode: dualOn ? dualBlendNum : undefined,
      dualBrush: dualOn ? Object.assign({}, subBrush || {}, {
        enabled: true, name: dualSubName, blend: dualBlendNum,
        diameter: subBrush ? subBrush.sizePx : undefined,
        spacing: subBrush ? subBrush.spacingPct : undefined
      }) : undefined,
      dualSubBrush: subBrush || undefined,
      _rawSubArchive: brushSubRaw ? brushSubRaw.archive : undefined,
      _rawSubShape: brushSubRaw ? brushSubRaw.shape : undefined,
      _rawSubGrain: subBrush ? subBrush._rawGrain : undefined,
      pressure: pressSize > pressureCutoff || pressOpacity > pressureCutoff,
      pressureSize: pressSize > pressureCutoff,
      pressureOpacity: pressOpacity > pressureCutoff,
      hasGrain: !!(grainEntry || grainFromLibrary),
      hardness: tip ? undefined : 0.8,
      hasTexture: !!(grainEntry || grainFromLibrary) && grainDepthV > 0,
      angle: angleDeg,
      dynamicsControlAngle: followsDirection ? 6 : undefined,
      bruRotationMode: followsDirection ? 1 : 0,
      roundness: roundnessPct,
      taperOn: taperOn,
      taperSize: taperSizeV,
      taperOpacity: taperOpacityV,
      taperStartLength: taperStartLen,
      taperEndLength: taperEndLen,
      _pcTaperStartPresent: typeof params[taperStartKey] === 'number' && Number.isFinite(params[taperStartKey]),
      _pcTaperEndPresent: typeof params[taperEndKey] === 'number' && Number.isFinite(params[taperEndKey]),
      _pcTaperUsesPencil: usePencilTaper,
      wetEdgesOn: wetAmount > 0.001,
      wetEdgesAmount: wetAmount,
      smudgeOn: smudgeOnV,
      smudgeSize: smudgeSizeV,
      smudgeOpacity: smudgeOpacityV,
      procreateSmudgeAccumulation: nv('dynamicsSmudgeAccumulation', 0.5),
      smudgeAmount: smudgeAmount,
      textureDepth: Math.max(0, Math.min(1, grainDepthV)),
      grainDepthMinimum: grainDepthMin,
      grainDepthJitter: grainDepthJitter,
      textureScale: texScaleV,
      textureBrightness: texBrightV * 100,
      textureContrast: texContrastV * 100,
      /* 【第251轮】上限从 100 放宽到 200：BRU 的 f18 允许更大值（珠宝「气氛点缀03」=157%），
         以前被钳到 100 就丢了一截。 */
      spacingJitterPct: Math.max(0, Math.min(200, nv('plotSpacingJitter') * 100)),
      falloffPct: Math.max(0, Math.min(100, nv('dynamicsFalloff') * 100)),
      smoothingStrength: smoothingV,
      colorDynamicsOn: hueDyn > 0.001 || satDyn > 0.001 || briDyn > 0.001 || secondaryAmount > 0.001,
      colorJitterFgBg: fgBgDyn,
      /* 【第339轮】副色的等效静态量（含压力/倾斜/滚轮驱动）：BRU 写出侧取它与 colorJitterFgBg 的大者。
         colorJitterFgBg 保持「纯随机」语义，Procreate↔Procreate 往返不被污染。 */
      secondaryColorAmount: secondaryAmount > 0.001 ? Math.min(1, secondaryAmount) : undefined,
      colorPerTip: hasStrokeColor && !hasPerTipColor ? false : (hasPerTipColor ? true : undefined),
      colorJitterHue: hueDyn,
      colorJitterSat: satDyn,
      colorJitterVal: briDyn,
      sizeJitterPct: sizeJitV * 100,
      opacityJitterPct: Math.max(0, Math.min(100, nv('dynamicsJitterOpacity') * 100)),
      roundnessJitterPct: Math.max(0, Math.min(100, Math.max(nv('jitterShapeRoundness'), nv('jitterShapeRoundnessX')) * 100)),
      minRoundnessRatio: Math.max(0, Math.min(1, nv('dynamicsPressureShapeRoundnessMinimum', 0.25))),
      roundnessDynamics: pressureRound,
      flipXJitter: !!params.shapeFlipXJitter,
      flipYJitter: !!params.shapeFlipYJitter,
      wetEdgesAccumulation: wetAccum,
      burntEdgesAmount: nv('burntEdgesAmount'),
      grainBlendMode: params.grainBlendMode,
      textureMovement: nv('textureMovement', 1),
      textureOffsetJitter: params.textureOffsetJitter === undefined ? undefined : !!params.textureOffsetJitter,
      textureRotation: nv('textureRotation') === -1 ? undefined : nv('textureRotation'),
      // Procreate 5.4.15 Grain > Moving > Rotation's Follow Stroke endpoint
      // exports textureRotation=-1.0 (fixed 0% exports ≈0). Keep it out of the
      // fixed-radian field so baking/conversion never rotates by "minus one radian".
      grainRotationFollow: nv('textureRotation') === -1 || undefined,
      textureInverted: !!params.textureInverted,
      // 源笔刷的「反转」已烘焙进 tip 像素（见 luminanceToTip），跨格式输出直接用它
      shapeInverted: shapeInverted || undefined,
      dynamicsLoad: nv('dynamicsLoad'),
      dynamicsGlazedFlow: nv('dynamicsGlazedFlow', 1),
      /* 【第350轮】`flowPct` 必须在回读时就给出来，不能因为有 BRU 往返标记就留空：
         留空会让「BRU → brushset → 回读」的这支笔自己不知道流量，拿去再转 ABR/Krita
         时流量默认成 1（`all_formats_cross165_test` 的 `bru -> brushset` 就是栽在这）。
         有标记时优先用标记里的精确 double（与 `bruSmallFlow` 同源），否则退回档案自己的
         `dynamicsGlazedFlow`。 */
      flowPct: (function () {
        if (bruPressureData && Number.isFinite(bruPressureData.flow)) return bruPressureData.flow;
        // Explicit full flow is a setting. Only an absent/invalid key is unknown.
        const flow = nv('dynamicsGlazedFlow', NaN);
        return Number.isFinite(flow) ? Math.max(0, Math.min(1, flow)) : undefined;
      })(),
      dynamicsMix: nv('dynamicsMix'),
      dynamicsMixSoftening: nv('dynamicsMixSoftening'),
      dynamicsBlur: nv('dynamicsBlur'),
      dynamicsWetnessJitter: nv('dynamicsWetnessJitter'),
      dynamicsJitterDarkness: nv('dynamicsJitterDarkness'),
      dynamicsJitterStrokeHue: nv('dynamicsJitterStrokeHue'),
      dynamicsJitterStrokeSaturation: nv('dynamicsJitterStrokeSaturation'),
      dynamicsJitterStrokeLightness: nv('dynamicsJitterStrokeLightness'),
      dynamicsJitterStrokeDarkness: nv('dynamicsJitterStrokeDarkness'),
      jitterSecondary: nv('jitterSecondary'),
      jitterStrokeSecondary: nv('jitterStrokeSecondary'),
      blendMode: params.blendMode,
      _procreateBlendExt: readBlendExt(params),
      alphaThreshold: params.alphaThreshold === true || params.alphaThreshold === 1,
      alphaThresholdAmount: Number.isFinite(Number(params.alphaThresholdAmount))
        ? Math.max(0, Math.min(1, Number(params.alphaThresholdAmount))) : undefined,
      procreatePressureCurves: readPressureCurves(params),
      _params: params,
      _bruPressure: bruPressureData,
      _nativeDualFromBru: params.brushConvNativeDual === '1',
      _nativeTexFromBru: params.brushConvNativeTex === '1',
      _bruTexParams: (function () { try { return params.brushConvBruTex ? JSON.parse(params.brushConvBruTex) : null; } catch (e) { return null; } })(),
      _bruExtra: (function () { try { return params.brushConvBruExtra ? JSON.parse(params.brushConvBruExtra) : null; } catch (e) { return null; } })(),
      scatterOn: plot.scatterOn,
      angleJitterDeg: Math.max(0, Math.min(360, shapeScatterRaw * 180)),
      procreateRotationScatterPct: rotationScatterPct,
      procreateJitterPct: plot.scatterPct,
      scatterPct: plot.scatterPct,
      scatterCount: plot.scatterCount,
      scatterBothAxes: plot.scatterBothAxes,
      countJitterPct: countJitterRaw * 100,
      source: 'procreate'
    };
    /* 【第224轮】brushset 不存 BRU 的纹理参数，导出时写在 archive 的 brushConvBruTex 里。
       读回后立刻落到公开字段上（而不是等 makeBru 再 patch）—— 否则调用方显式改过的
       textureInverted / textureDepth 会被存档里的旧值覆盖回去，f29/f123 全写错。 */
    if (fromGoPaint && pressSize > 0 && fullSize > 0) {
      // Stored slider bound, not the pressure-weighted nominal width at light touch.
      brush._goPaintSizeFloor = Math.min(1, 256 * sizeRange.low / fullSize);
    }
    if (brush._bruExtra) {
      const ex = brush._bruExtra;
      const edits = bridgeSizeEdits(ex, params, fullSize);
      const sizeBridge = readProjectedBruPencilSize(ex, params, sizeRange, fullSize);
      const hasSplitSize = Number.isFinite(sizeBridge?.floor);
      const clippedSizeEdit = hasSplitSize && changedBridgeNumber(params.plotSpacing, ex.procreateSize.plotSpacing) &&
        changedBridgeNumber(fullSize, nativeSizeDiameter(nativeSizeRange(ex.procreateSize), 1));
      brush._bruPcSizeEdited = edits.size || clippedSizeEdit || (edits.pressure && !hasSplitSize);
      if (hasSplitSize) {
        // Do not replace minSizeRatio here: other targets want the effective
        // light-pressure diameter. Only the BRU writer uses the split floor.
        brush._bruPcProjectedSizeFloor = sizeBridge.floor;
        if (pressSize >= 0 && pressSize <= pressureCutoff) {
          brush.pressureSize = brush.pressure = true;
          brush.minSizeRatio = nativeSizeDiameter(sizeRange, 1 - pressSize) / fullSize;
        }
      }
      brush._bruPcMaxSizeEdited = edits.max;
      // 原 BRU 线性值只对应写出时的满档滑块，不能覆盖用户后来调整的画笔不透明度。
      if (paintOpacity === 1 && Number.isFinite(ex.opacity) && Number.isFinite(ex.procreateMaxOpacity) &&
          Math.abs(maxOpacity - ex.procreateMaxOpacity) <= 1e-4) {
        brush.opacity = ex.opacity;
      }
      if (Number.isFinite(ex.spacingPct) && Number.isFinite(ex.procreatePlotSpacing) &&
          Math.abs(nv('plotSpacing', 0) - ex.procreatePlotSpacing) <= 1e-4) {
        brush.spacingPct = ex.spacingPct;
      }
      if (!edits.size && !edits.pressure && ex.fullMinSizeNoop === true &&
          nv('minSize', 0) <= 1e-4 && nv('dynamicsPressureSize', 0) <= 1e-4) {
        brush.pressureSize = true;
        brush.pressure = true;
        brush.minSizeRatio = Number.isFinite(ex.nativeMinSizeRatio) ? ex.nativeMinSizeRatio : 1;
      }
      if (Number.isFinite(ex.hardness)) brush.hardness = ex.hardness;
      if (!edits.max && Number.isFinite(ex.maxSizePx)) brush.maxSizePx = ex.maxSizePx;
      if (Number.isFinite(ex.scatterPct)) brush.scatterPct = ex.scatterPct;
      if (Number.isFinite(ex.scatterCount)) brush.scatterCount = ex.scatterCount;
      if (ex.scatterOn === false && countJitterRaw === 0 &&
          Number.isFinite(ex.dormantScatterCountJitter) &&
          ex.dormantScatterCountJitter >= 0 && ex.dormantScatterCountJitter <= 100)
        brush.countJitterPct = ex.dormantScatterCountJitter;
      if (Number.isFinite(ex.antialiasLevel)) brush.antialiasLevel = ex.antialiasLevel;
      // BRU can keep a disabled strength (and a separate depth). Compare the
      // visible Procreate slider, not the dormant BRU value. Earlier exports
      // wrote zero when disabled and otherwise projected the saved strength.
      const savedWet = Number.isFinite(ex.procreateWetEdgesAmount) ? ex.procreateWetEdgesAmount :
        (ex.wetEdgesOn ? (Number.isFinite(ex.wetEdgesAmount) ? ex.wetEdgesAmount : 0.4) : 0);
      const wetEdit = Number.isFinite(params.wetEdgesAmount) && wetAmount >= 0 && wetAmount <= 1 &&
        changedBridgeNumber(wetAmount, savedWet);
      if (!wetEdit) {
        if (typeof ex.wetEdgesOn === 'boolean') brush.wetEdgesOn = ex.wetEdgesOn;
        if (Number.isFinite(ex.wetEdgesAmount)) brush.wetEdgesAmount = ex.wetEdgesAmount;
      } else {
        brush.wetEdgesOn = wetAmount > 0;
      }
      if (Number.isFinite(ex.wetEdgesDepth)) brush.wetEdgesDepth = ex.wetEdgesDepth;
      if (typeof ex.procreateShapeInverted === 'boolean') {
        brush.bruShapeInverted = shapeInverted;
        brush._bruPcShapeInversionEdited = shapeInverted !== ex.procreateShapeInverted;
      } else if (ex.shapeInverted) brush.bruShapeInverted = true;
      if (ex.flowSmooth) brush.bruFlowSmooth = true;
      if (Number.isFinite(ex.blendMode)) brush.bruTextureBlendMode = ex.blendMode;
      if (typeof ex.perTip === 'boolean') brush.bruTexturePerTip = ex.perTip;
      if (sizeBridge) brush.bruPressureSizeInfluence = sizeBridge.gain;
      else if (Number.isFinite(ex.sizeInfluence)) brush.bruPressureSizeInfluence = ex.sizeInfluence;
      if (Number.isFinite(ex.flowInfluence)) brush.bruPressureFlowInfluence = ex.flowInfluence;
      if (Number.isFinite(ex.flowJitter)) brush.flowJitterPct = ex.flowJitter;
      if (typeof ex.fadeInOut === 'boolean') brush.bruFadeInOut = ex.fadeInOut;
      if (Number.isFinite(ex.color)) brush.bruColor = ex.color;
      if (typeof ex.rgbOpacity === 'boolean') brush.bruShapeRgbOpacity = ex.rgbOpacity;
      if (typeof ex.procTip === 'boolean') brush.bruProceduralTip = ex.procTip;
      /* 【第232轮】未知字段透传还原（base64 → 原始 wire 字节数组）。 */
      if (Array.isArray(ex.rawFields)) brush._rawUnknown = ex.rawFields.map(b64ToBytes);
      /* 【第232轮·field-matrix】字段存在性旗标与原值还原（f59/f77/f78/f87/f104/f109 的「源有就写」）。 */
      if (ex.scatterCountField === true) brush._bruScatterCountField = true;
      if (ex.smudgeAmountField === true) brush._bruSmudgeAmountField = true;
      if (ex.wetDepthField === true) brush._bruWetDepthField = true;
      if (Number.isFinite(ex.smudgeAmount)) brush.smudgeAmount = ex.smudgeAmount;
      if (Number.isFinite(ex.mixLen)) brush.bruMixLen = ex.mixLen;
      if (Number.isFinite(ex.mixWater)) brush.bruMixWater = ex.mixWater;
      if (Number.isFinite(ex.mixLight)) brush.bruMixLight = ex.mixLight;
      if (Number.isFinite(ex.mixTaper)) brush.bruMixTaper = ex.mixTaper;
      if (Number.isFinite(ex.f109)) brush._bruF109 = ex.f109;
      if (typeof ex.f87Raw === 'string' && ex.f87Raw) brush._bruF87Raw = b64ToBytes(ex.f87Raw);
      if (ex.f31Field === true) brush._bruF31Field = true;
      /* 【第229轮】同上：BRU 独有标量读回，往返才能逐值一致 */
      if (!edits.size && Number.isFinite(ex.sizePx)) brush.sizePx = ex.sizePx;
      if (ex.modernRotationOff !== true && Number.isFinite(ex.rotationMode)) brush.bruRotationMode = ex.rotationMode;
      if (typeof ex.bothAxes === 'boolean') brush.scatterBothAxes = ex.bothAxes;
      if (Number.isFinite(ex.roundness)) brush.roundness = ex.roundness;
      /* 【第230轮】只恢复 BRU 的数字枚举；Procreate 侧的 dualBlendMode 是数字下标，
         改成 BRU 名字串会破坏 makeProcreateBrush 的往返（fidelity_test 锁着）。 */
      if (Number.isFinite(ex.dualBlendMode)) brush.bruDualBlendMode = ex.dualBlendMode;
      if (Number.isFinite(ex.borderBlend)) brush.borderBlend = ex.borderBlend;
      if (Number.isFinite(ex.borderBrightness)) brush.borderBrightness = ex.borderBrightness;
      if (Number.isFinite(ex.borderStrength)) brush.borderStrength = ex.borderStrength;
      if (typeof ex.scatterOn === 'boolean') brush.scatterOn = ex.scatterOn;
      if (typeof ex.speedPressure === 'boolean') brush.speedPressure = ex.speedPressure;
      if (typeof ex.borderOn === 'boolean') brush.borderOn = ex.borderOn;
      if (typeof ex.squareTip === 'boolean') brush.bruSquareTip = ex.squareTip;
      /* 【第291轮】双笔副笔的颜色 / 精确尺寸 / 名字（转回 BRU 时 buildBruDualPairBrushes 用） */
      if (Array.isArray(ex.subTipRgb) && ex.subTipRgb.length === 3 && ex.subTipRgb.every(function (v) { return Number.isInteger(v) && v >= 0 && v <= 255; })) brush._bruSubTipRgb = ex.subTipRgb.slice();
      if (Number.isFinite(ex.subSizePx) && ex.subSizePx > 0) brush._bruSubSizePx = ex.subSizePx;
      if (typeof ex.subName === 'string' && ex.subName) brush._bruSubName = ex.subName;
      if (typeof ex.dualEnabled === 'boolean') brush.bruDualEnabled = ex.dualEnabled;
      if (typeof ex.dualRef === 'string' && ex.dualRef) brush.bruDualRefUuid = ex.dualRef;
      if (Number.isFinite(ex.fingerPressurePct)) brush.bruFingerPressurePct = ex.fingerPressurePct;
      if (Number.isFinite(ex.taperSize)) brush.taperSize = ex.taperSize;
      if (Number.isFinite(ex.taperOpacity) && !brush.taperOn) brush.taperOpacity = ex.taperOpacity;
      if (Number.isFinite(ex.protoVer)) brush.bruProtoVer = ex.protoVer;
      if (Number.isFinite(ex.hollowColor)) brush.hollowColor = ex.hollowColor;
      if (typeof ex.legacyDirection === 'boolean') brush.bruLegacyDirection = ex.legacyDirection;
      if (typeof ex.oldTexId === 'string') brush.oldTexId = ex.oldTexId;
      if (typeof ex.tipFromBuiltin === 'string') brush._tipFromBuiltin = ex.tipFromBuiltin;
      if (Number.isFinite(ex.renderCount)) brush.renderCount = ex.renderCount;
      if (typeof ex.colorDynamicsOn === 'boolean') brush.colorDynamicsOn = ex.colorDynamicsOn || hasPerTipColor || hasStrokeColor;
      if (Number.isFinite(ex.angle)) brush.angle = ex.angle;
      if (typeof ex.taperFields === 'boolean') brush._bruTaperFields = ex.taperFields;
      /* 【第297轮（作者：Lead）】第297轮补的四项回读。
         nativeSmallWidth 之前**只写不读**——Extra 里第231轮就存了，读侧漏了这一行，
         于是 brushset 往返后 f9 退回 sizePx×minSizeRatio（珠宝装饰副笔 7 → 43.45、5 → 87.45，放大 5~17 倍）。 */
      if (!brush._bruPcSizeEdited && Number.isFinite(ex.nativeSmallWidth) && ex.nativeSmallWidth >= 0 && ex.nativeSmallWidth <= 5000) {
        brush._bruNativeSmallWidth = ex.nativeSmallWidth;
        brush._bruNativeSmallWidthFromSource = true;
      }
      if (Number.isFinite(ex.subNativeSmallWidth) && ex.subNativeSmallWidth >= 0 && ex.subNativeSmallWidth <= 5000) { brush._bruSubNativeSmallWidth = ex.subNativeSmallWidth; }
      if (typeof ex.subTexId === 'string' && ex.subTexId) brush._bruSubTexId = ex.subTexId;
      if (Number.isFinite(ex.subEmbeddedCount)) brush._bruSubEmbeddedCount = ex.subEmbeddedCount;
      if (Array.isArray(ex.fieldSet)) brush._bruFieldSet = ex.fieldSet.filter(function (v) { return Number.isFinite(v); });
      if (ex.modernRotationOff === true) {
        // Preserve native omission on an untouched return, but honor a new
        // full-direction rotation setting made in the Procreate archive.
        if (!followsDirection) brush._bruAbsentFields = [115];
        else if (brush._bruFieldSet && !brush._bruFieldSet.includes(115)) brush._bruFieldSet.push(115);
      }
      if (Array.isArray(ex.subFieldSet)) brush._bruSubFieldSet = ex.subFieldSet.filter(function (v) { return Number.isFinite(v); });
      if (typeof ex.rgbOpacityDark === 'boolean') brush._bruRgbOpacityDark = ex.rgbOpacityDark;
      if (typeof ex.tipRaw === 'string' && ex.tipRaw) brush._bruTipRaw = b64ToBytes(ex.tipRaw);
      if (typeof ex.tipShapeHash === 'string' && ex.tipShapeHash) brush._bruTipShapeHash = ex.tipShapeHash;
      if (Number.isFinite(ex._bruHollowAlpha)) brush._bruHollowAlpha = ex._bruHollowAlpha;
      if (ex.wetStrengthField) brush._bruWetStrengthField = true;
      if (Number.isFinite(ex.f135)) brush._bruF135 = ex.f135;
      if (Number.isFinite(ex.f136)) brush._bruF136 = ex.f136;
      if (Number.isFinite(ex.subF135)) brush._bruSubF135 = ex.subF135;
      if (Number.isFinite(ex.subF136)) brush._bruSubF136 = ex.subF136;
      if (typeof ex.subOldTexId === 'string' && ex.subOldTexId) brush._bruSubOldTexId = ex.subOldTexId;
      if (typeof ex.subBuiltinTipRef === 'string' && ex.subBuiltinTipRef) brush._bruSubBuiltinTipRef = ex.subBuiltinTipRef;
      if (ex.subHasGrainPng === true) brush._bruSubHasGrainPng = true;
      if (typeof ex.subTipRaw === 'string' && ex.subTipRaw) brush._bruSubTipRaw = b64ToBytes(ex.subTipRaw);
    }
    if (brush._bruTexParams) {
      const tp = brush._bruTexParams;
      const savedScale = Number.isFinite(tp.procreateScale) ? tp.procreateScale : boundGrainScale(tp.scale);
      if (Number.isFinite(tp.scale) && !changedBridgeNumber(params.textureScale, savedScale)) brush.textureScale = tp.scale;
      if (Number.isFinite(tp.bright)) brush.textureBrightness = tp.bright;
      // 新档有独立颗粒的可见值快照。未编辑仍用源整数（可超出目标量程）；
      // 旧档的负数曾加 100，不能拿新公式倒推编辑。
      const contrastEdited = changedBridgeNumber(params.textureContrast, tp.procreateContrast);
      if (contrastEdited) brush._bruPcContrastEdited = true;
      else if (Number.isFinite(tp.contrast)) brush.textureContrast = tp.contrast;
      if (Number.isFinite(tp.procreateContrast)) {
        if (tp.contrastAbsent === true && !contrastEdited) {
          brush._bruAbsentFields = [...(brush._bruAbsentFields || []), 33];
        } else if (brush._bruFieldSet && !brush._bruFieldSet.includes(33)) {
          brush._bruFieldSet.push(33);
        }
      }
      const savedInverted = typeof tp.procreateInverted === 'boolean' ? tp.procreateInverted : tp.inverted;
      if (typeof tp.inverted === 'boolean') {
        if (typeof params.textureInverted !== 'boolean' || params.textureInverted === savedInverted) brush.textureInverted = tp.inverted;
        else brush._bruPcTextureInversionEdited = true;
      }
      // Zero can be the visible depth of an old, baked export rather than
      // an intentional edit. Without a snapshot, only infer positive edits
      // when there is an actual, non-procedural source grain to compare.
      const savedDepth = Number.isFinite(tp.procreateDepth) ? tp.procreateDepth
        : (tp.hasTex && brush.hasGrain && !brush.bruProceduralTip && params.grainDepth > 0 ? tp.depth : undefined);
      if (Number.isFinite(tp.depth) && !changedBridgeNumber(params.grainDepth, savedDepth)) brush.textureDepth = tp.depth;
      if (Number.isFinite(tp.blend)) brush.bruTextureBlendMode = tp.blend;
      /* 【第231轮】BRU 纹理语义还原：源 f6（UUID/ptN）、源纹理原始字节、烘焙前的 hasTexture。
         eye 类笔刷在导出时被逐笔尖烘焙强行 hasTexture=false/depth=0，没有这三条就回不去。 */
      if (typeof tp.texId === 'string' && tp.texId) brush.texAssetId = tp.texId;
      if (typeof tp.texRaw === 'string' && tp.texRaw) brush._rawBruTexture = b64ToBytes(tp.texRaw);
      if (tp.hasTex) brush.hasTexture = true;
      /* 【第232轮】Grain 像素来自内置纹理库（ptN）时打标记：重建可沿用源 f6 引用，
         不依赖重编码后的逐像素指纹（Good铅笔 pt33 实测指纹失配）。 */
      if (tp.grainBuiltin === true) brush._grainFromBuiltin = true;
      if (typeof tp.grainBuiltinFp === 'string') brush._grainFromBuiltinFp = tp.grainBuiltinFp;
    }
    // A restored Procreate dual can carry just the two Huashijie palette
    // colours. Its native layers still use the ordinary Procreate converter.
    if (Number.isInteger(params.brushConvBruColor)) brush.bruColor = params.brushConvBruColor;
    if (Number.isInteger(params.brushConvBruHollowColor)) brush.hollowColor = params.brushConvBruHollowColor;
    // The set is one named group. Attach it before fingerprinting the
    // primary; UUIDs, Sub01 and Reset are not user-visible groups.
    if (setName) {
      brush.group = setName;
      brush.groupPath = [setName];
    }
    brush._rawNormalized = {};
    Object.keys(brush).forEach(function(key){const v=brush[key];if(key[0]!=='_' && (v===null || ['number','boolean','string'].indexOf(typeof v)>=0))brush._rawNormalized[key]=v;});
    brush._rawTipState=util.brushFingerprint({tip:brush.tip}, initialPixelHashes);
    brush._rawDualTipState=util.brushFingerprint({tip:brush.dualTip}, initialPixelHashes);
    brush._rawGrainState=util.brushFingerprint({tip:brush._grainRgba}, initialPixelHashes);
    brush._rawBrushState=util.brushFingerprint(brush, initialPixelHashes);
    brush._rawEntries=pool.filter(e=>!e.dir && e.name.startsWith(prefix)).map(e=>({name:e.name.slice(prefix.length),data:e.data()}));
    return brush;
  }

  function xmlUnescape(s) {
    return String(s || '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
  }

  function xmlEscape(s) {
    return String(s || '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }

  function parseBrushsetPlist(bytes) {
    if (!bytes || !bytes.length) return null;
    try {
      if (plist.isBinaryPlist(bytes)) {
        const obj = plist.parsePlain(bytes);
        if (obj && typeof obj === 'object') {
          return {
            name: typeof obj.name === 'string' ? obj.name : '',
            brushes: Array.isArray(obj.brushes) ? obj.brushes.filter(x => typeof x === 'string') : []
          };
        }
      }
    } catch (e) { /* try XML plist below */ }
    try {
      const txt = util.utf8Decode(bytes);
      if (txt.indexOf('<plist') < 0) return null;
      const nameMatch = /<key>\s*name\s*<\/key>\s*<string>([\s\S]*?)<\/string>/i.exec(txt);
      const arrMatch = /<key>\s*brushes\s*<\/key>\s*<array>([\s\S]*?)<\/array>/i.exec(txt);
      const list = [];
      if (arrMatch) {
        const re = /<string>([\s\S]*?)<\/string>/gi;
        let m;
        while ((m = re.exec(arrMatch[1])) !== null) {
          const id = xmlUnescape(m[1]).trim();
          if (id) list.push(id);
        }
      }
      return { name: nameMatch ? xmlUnescape(nameMatch[1]).trim() : '', brushes: list };
    } catch (e) { return null; }
  }

  function buildBrushsetPlist(name, uuids) {
    const safeName = xmlEscape(name || 'Procreate Brushes');
    const items = (uuids || []).map(u => '\t\t<string>' + xmlEscape(u) + '</string>').join('\n');
    const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0">\n<dict>\n\t<key>brushes</key>\n\t<array>\n' +
      (items ? items + '\n' : '') +
      '\t</array>\n\t<key>name</key>\n\t<string>' + safeName + '</string>\n</dict>\n</plist>\n';
    return util.utf8Encode(xml);
  }

  // A creator-distributed 5.4 layout: one set folder, then complete
  // .brush ZIPs. No assumptions about app-exported metadata or order.
  // Ambiguous, mixed or larger ZIPs retain the existing expansion path.
  function folderLibraryMembers(entries) {
    if (!entries.length || entries.length > 128) return null;
    const members = [], seen = new Set(), groups = new Map(), markers = new Set();
    // detect() runs on the UI thread. Never read a member's data here.
    let total = 0;
    for (const entry of entries) {
      // ZIP repackers may include a zero-byte Set/ record. Keep the
      // library boundary instead of expanding its brushes as loose files.
      if (entry.dir) {
        if (entry.method !== 0 || entry.size !== 0 || entry.compSize !== 0 || entry.crc !== 0 ||
            (entry.flags & ~0x800) || markers.has(entry.name)) return null;
        markers.add(entry.name);
        continue;
      }
      total += entry.size;
      const match = /^([^/]+)\/([^/]+)\.brush$/i.exec(entry.name);
      if (!match || entry.dir || entry.method !== 0 || entry.compSize !== entry.size ||
          entry.size < 128 || total > 64 * 1024 * 1024) return null;
      const [, group, stem] = match;
      if ([group, stem].some(s => !s.trim() || s.trim() !== s || s.startsWith('.') ||
          /[\\:\x00-\x1f\x7f]/.test(s) || /^__MACOSX$/i.test(s))) return null;
      const key = group.normalize('NFC').toLowerCase(), file = entry.name.normalize('NFC').toLowerCase();
      if ((groups.has(key) && groups.get(key) !== group) || seen.has(file)) return null;
      groups.set(key, group);
      seen.add(file);
      members.push({ group, stem, entry });
    }
    // Only redundant markers qualify, not empty, nested or aliased sets.
    for (const group of groups.values()) markers.delete(group + '/');
    return markers.size ? null : members;
  }

  // Only parseSteps may adopt a brush. Validate each nested ZIP, its
  // images and native archive there, yielding between members.
  function readFolderLibraryMember(entry, budget) {
    const raw = entry.data();
    if (!zip.isZip(raw)) return null;
    const files = zip.read(raw);
    if (files.length > 128) return null;
    const paths = new Set();
    for (const item of files) {
      budget.inflated += item.size;
      const id = item.name.normalize('NFC').toLowerCase();
      if (budget.inflated > 128 * 1024 * 1024 || paths.has(id) || /[\\:\x00-\x1f\x7f]|(^|\/)\.{1,2}(\/|$)|^\/|\/\//.test(id)) return null;
      paths.add(id);
      if (item.dir) continue;
      if (/\.(brush|brushset|brushlibrary|brushcategory|nib)$/i.test(id)) return null;
      if (/\.png$/i.test(id)) {
        const bytes = item.data(), header = readPngHeader(bytes);
        if (!header || !header.width || !header.height || util.ascii(bytes, bytes.length - 8, 4) !== 'IEND') return null;
        budget.pixels += header.width * header.height;
        if (budget.pixels > 32 * 1024 * 1024) return null;
        item.data = () => bytes;
      }
    }
    const member = name => files.find(e => !e.dir && e.name === name);
    const archive = member('Brush.archive');
    if (!archive || archive.size > 1024 * 1024) return null;
    const params = archive.data();
    const preset = validatedNativeParams(params);
    if (preset?.__class !== 'SilicaBrush') return null;
    // A native .brush can rely on an installed shape instead of carrying a bitmap.
    if (!member('Shape.png') && !NATIVE_BUILTIN_SHAPE_REFS.has(preset.bundledShapePath)) return null;
    archive.data = () => params;
    return files;
  }

  function* parseSteps(bytes, fileName, opts) {
    opts = opts || {};
    yield 0;
    if (!zip.isZip(bytes)) throw new Error('不是 Procreate 笔刷文件（ZIP 容器）');
    const entries = zip.read(bytes);
    // 同一次解析中，解码、原始素材备份和双笔可能读取同一条目。仅缓存校验成功的字节。
    for (const entry of entries) {
      if (entry.dir) continue;
      const read = entry.data;
      entry.data = function () {
        const data = read.call(entry);
        entry.data = () => data;
        return data;
      };
    }
    const brushes = [];
    const warnings = [];
    const baseName = (fileName || 'brush').replace(/\.(brush|brushset)$/i, '');
    const entryByName = new Map();
    for (const e of entries) {
      // 与 Array.find 一样保留首个同名条目，避免重名 ZIP 的行为变化。
      if (!entryByName.has(e.name)) entryByName.set(e.name, e);
    }

    if (/\.brushlibrary$/i.test(fileName) && entries.some(e => !e.dir && /\.brush$/i.test(e.name))) {
      const members = folderLibraryMembers(entries);
      if (!members) throw new Error('没有识别到完整的 Procreate 笔刷组，请按组分享 .brushset 后导入。');
      const budget = { inflated:0, pixels:0 };
      for (const { group, stem, entry } of members) {
        const name = entry.name, files = readFolderLibraryMember(entry, budget);
        if (!files) throw new Error('笔刷文件不完整或不符合已支持的库结构：' + name + '。请按组分享 .brushset 后导入。');
        const b = readBrushFolder(files, '', opts.shapeResources, null, files, undefined, group);
        if (!b || (!b.tip && (b._rawShape || !NATIVE_BUILTIN_SHAPE_REFS.has(b.bundledShapePath))))
          throw new Error('无法完整读取这支笔刷的形状：' + name);
        if (!b.tip) warnings.push(missingShapeWarning(b, true, opts.shapeResources));
        if (!b.name) b.name = stem;
        b._brushsetFolder = name;
        b._brushsetName = group;
        brushes.push(b);
        if (opts.onBrush) opts.onBrush(b, brushes.length, members.length);
        if (brushes.length < members.length) yield brushes.length / members.length;
      }
      warnings.push('已按文件夹读取笔刷组，按文件顺序排列；未验证 iPad 内的显示顺序。');
      return { brushes, warnings, kind:'brushlibrary', name:fileName.split(/[\\/]/).pop().replace(/\.brushlibrary$/i, '') };
    }

    // single .brush: Brush.archive at root
    if (entryByName.has('Brush.archive')) {
      const b = readBrushFolder(entries, '', opts.shapeResources, entryByName, entries);
      if (b) {
        if (!b.name) b.name = baseName;
        if (!b.tip) warnings.push(missingShapeWarning(b, false, opts && opts.shapeResources));
        brushes.push(b);
      }
      return { brushes, warnings, kind: 'brush' };
    }

    // .brushset: top-level folders (ordered by brushset.plist when present)
    const discoveredFolders = new Set();
    const entriesByFolder = new Map();
    for (const e of entries) {
      const m = /^([^/]+)\//.exec(e.name);
      if (m && !m[1].startsWith('.')) {
        discoveredFolders.add(m[1]);
        if (!entriesByFolder.has(m[1])) entriesByFolder.set(m[1], []);
        entriesByFolder.get(m[1]).push(e);
      }
    }
    const plistEntry = entryByName.get('brushset.plist');
    const plistInfo = plistEntry ? parseBrushsetPlist(plistEntry.data()) : null;
    const orderedFolders = [];
    const seenFolders = new Set();
    if (plistInfo && Array.isArray(plistInfo.brushes)) {
      for (const id of plistInfo.brushes) {
        if (discoveredFolders.has(id) && !seenFolders.has(id)) {
          orderedFolders.push(id);
          seenFolders.add(id);
        }
      }
    }
    for (const f of discoveredFolders) {
      if (!seenFolders.has(f)) {
        orderedFolders.push(f);
        seenFolders.add(f);
      }
    }
    const setName = (plistInfo && plistInfo.name) ? plistInfo.name : baseName.split(/[\\/]/).pop();
    let autoIndex = 0;
    for (const folder of orderedFolders) {
      autoIndex++;
      const prefix = folder + '/';
      const previous = brushes.length;
      try {
        // 只在同一文件重新挂载图库时复用不依赖图库的目录，按原始目录而非显示名区分重名笔刷。
        const previousBrush = opts.reuseFolders && opts.reuseFolders.get(folder);
        const b = previousBrush ? Object.assign({}, previousBrush)
          : readBrushFolder(entries, prefix, opts.shapeResources, entryByName, entriesByFolder.get(folder), undefined, setName);
        if (b) {
          if (!b.name) b.name = /^[0-9A-Fa-f-]{20,}$/.test(folder) ? (setName + ' ' + autoIndex) : folder;
          // 整包组名：导出 .brushset 时写回 brushset.plist（否则会退回第一支笔刷名）
          b._brushsetFolder = folder;
          b._brushsetName = setName;
          if (!b.tip) warnings.push(missingShapeWarning(b, true, opts && opts.shapeResources));
          brushes.push(b);
        }
      } catch (e) {
        warnings.push('解析失败 ' + folder + ': ' + e.message);
      }
      if (opts.onBrush && brushes.length > previous) opts.onBrush(brushes[previous], autoIndex, orderedFolders.length);
      if (autoIndex < orderedFolders.length) yield autoIndex / orderedFolders.length;
    }
    if (!brushes.length) {
      warnings.push('brushset 中没有可转换的笔刷（可能全部使用默认圆头，或只含参数设置）');
    }
    return { brushes, warnings, kind: 'brushset', name: setName };
  }

  function parse(bytes, fileName, opts) {
    const steps = parseSteps(bytes, fileName, opts);
    const report = opts && opts.onProgress;
    let step = steps.next();
    for (; !step.done; step = steps.next()) {
      if (report) report(step.value, '解析 Procreate 笔刷');
    }
    if (report) report(1, '解析 Procreate 笔刷');
    return step.value;
  }

  async function parseAsync(bytes, fileName, opts) {
    opts = opts || {};
    const report = opts.onProgress;
    const steps = parseSteps(bytes, fileName, opts);
    let deadline = Date.now();
    let step = steps.next();
    for (; !step.done; step = steps.next()) {
      if (report) report(step.value, '解析 Procreate 笔刷');
      if (Date.now() >= deadline) {
        await new Promise(resolve => setTimeout(resolve, 0));
        deadline = Date.now() + 12;
      }
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
    }
    // Keep the terminal notification after parsing, including for single brushes.
    if (report) report(1, '解析 Procreate 笔刷');
    return step.value;
  }

  /* ================= Procreate writer ================= */

  function synthRoundTip(brush, n) {
    n = n || 256;
    const hard = Math.max(0.05, Math.min(1, brush.hardness === undefined ? 0.75 : brush.hardness));
    // Shape geometry is applied by shapeRoundness/shapeAngle in the archive.
    const round = 1;
    const rgba = new Uint8Array(n * n * 4);
    const c = (n - 1) / 2;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x - c) / c, dy = (y - c) / (c * round);
        const d = Math.sqrt(dx * dx + dy * dy);
        let a;
        if (d >= 1) a = 0;
        else if (d <= hard) a = 1;
        else a = (1 - d) / (1 - hard);
        const o = (y * n + x) * 4;
        rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255;
        rgba[o + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
      }
    }
    return { w: n, h: n, rgba };
  }

  // Procreate's flip-jitter flags are random options, not fixed mirrors.
  // Bake a requested fixed mirror into the resource without cropping its canvas.
  function fixedTipFlip(tip, brush) {
    if (!tip || (!brush.flipX && !brush.flipY)) return tip;
    const w=tip.w,h=tip.h,rgba=new Uint8Array(tip.rgba.length);
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){
      const i=((brush.flipY?h-1-y:y)*w+(brush.flipX?w-1-x:x))*4;
      rgba.set(tip.rgba.subarray(i,i+4),(y*w+x)*4);
    }
    return {w,h,rgba};
  }

  function tipRGBA(brush, opts) {
    const tip = brush.tip;
    if (!tip) return synthRoundTip(brush, 256, opts);
    if (tip.rgba) return fixedTipFlip({ w: tip.w, h: tip.h, rgba: tip.rgba }, brush);
    if (tip.data) {
      const w = tip.w, h = tip.h, bpp = tip.bpp || 1;
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        const a = bpp === 2 ? tip.data[i * 2] : tip.data[i];
        rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = a;
      }
      return fixedTipFlip({ w, h, rgba }, brush);
    }
    return null;
  }

  function shapePng(tip, maxSize) {
    let w = tip.w, h = tip.h, rgba = tip.rgba;
    const maxSide = Math.max(w, h);
    const limit = Math.max(64, Math.min(2048, maxSize || 512));
    if (maxSide > limit) {
      const sc = limit / maxSide;
      const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
      rgba = png.resize(rgba, w, h, nw, nh);
      w = nw; h = nh;
    }
    const gray = new Uint8Array(w * h);
    for (let k = 0; k < w * h; k++) gray[k] = rgba[k * 4 + 3];
    return { png: png.encodeGray(w, h, gray, w * h >= 128 * 128 ? 1 : undefined), w, h };
  }

  function thumbPng(tip, opts) {
    const W = 256, H = 128;
    const bg = new Uint8Array(W * H * 4);
    for (let i = 0; i < W * H; i++) { bg[i * 4] = 255; bg[i * 4 + 1] = 255; bg[i * 4 + 2] = 255; bg[i * 4 + 3] = 255; }
    const tipW = tip.w, tipH = tip.h;
    const stampMax = 64;
    const sc = stampMax / Math.max(tipW, tipH);
    const sw = Math.max(1, Math.round(tipW * sc)), sh = Math.max(1, Math.round(tipH * sc));
    const stamp = png.resize(tip.rgba, tipW, tipH, sw, sh);
    const spacing = Math.max(0.05, Math.min(1, (opts.spacingPct === undefined ? 10 : opts.spacingPct) / 100));
    const step = Math.max(1.5, sw * spacing);
    const alpha = Math.max(0, Math.min(1, opts.opacity === undefined ? 1 : opts.opacity));
    for (let x = 8; x < W - 8; x += step) {
      const t = (x - 8) / (W - 16);
      const cy = H / 2 + Math.sin(t * Math.PI * 1.7) * 26;
      const s = 0.55 + 0.45 * Math.sin(t * Math.PI);
      const dw = Math.max(1, Math.round(sw * s)), dh = Math.max(1, Math.round(sh * s));
      const px = Math.round(x), py = Math.round(cy);
      for (let yy = 0; yy < dh; yy++) {
        const dy = Math.round(py - dh / 2 + yy);
        if (dy < 0 || dy >= H) continue;
        for (let xx = 0; xx < dw; xx++) {
          const dx = Math.round(px - dw / 2 + xx);
          if (dx < 0 || dx >= W) continue;
          const sx = Math.min(sw - 1, Math.floor((xx * sw) / dw));
          const sy = Math.min(sh - 1, Math.floor((yy * sh) / dh));
          const a = (stamp[(sy * sw + sx) * 4 + 3] / 255) * alpha;
          if (a <= 0) continue;
          const o = (dy * W + dx) * 4;
          bg[o] = Math.round(bg[o] * (1 - a) + 45 * a);
          bg[o + 1] = Math.round(bg[o + 1] * (1 - a) + 45 * a);
          bg[o + 2] = Math.round(bg[o + 2] * (1 - a) + 50 * a);
        }
      }
    }
    return png.encode(W, H, bg, 1);
  }

  /* 圆头笔尖（给没有 Shape 的默认圆头笔刷做缩略图） */
  function roundTip(sizePx) {
    const n = Math.max(32, Math.min(256, Math.round(sizePx || 128)));
    const rgba = new Uint8Array(n * n * 4);
    const r = n / 2;
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const d = Math.sqrt((x - r + 0.5) * (x - r + 0.5) + (y - r + 0.5) * (y - r + 0.5)) / r;
        const a = Math.max(0, Math.min(1, 1 - d)) * 255;
        const o = (y * n + x) * 4;
        rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = Math.round(a);
      }
    }
    return { w: n, h: n, rgba: rgba };
  }

  function readPngHeader(bytes) {
    if (!bytes || bytes.length < 29 || !png.isPng(bytes)) return null;
    if (util.ascii(bytes, 12, 4) !== 'IHDR') return null;
    return {
      width: util.u32(bytes, 16),
      height: util.u32(bytes, 20),
      bitDepth: bytes[24],
      colorType: bytes[25]
    };
  }

  // Source lookup must retain its alpha separately from luminance until the
  // archive's inversion is applied. Gray normalization happens in the writer.
  /* 【第280轮】素材库里的图已经是解码好的 {w,h,rgba}：直接走亮度→笔尖，
     不要再「编成 PNG 再解回来」。以前这条路上每张 2048² 图都要 encode+decode 各一次，
     解析一套 10 支的笔刷包光这一项就多花 2~3 秒（吹石 brushset 实测 5s 里的大头）。 */
  function tipFromDecodedImage(image, inverted) {
    if (!image || !(image.w > 0) || !(image.h > 0) || !image.rgba) return null;
    /* 保持原来 sourceShapePng 的上限语义：超过 2048 先缩到 2048（Procreate 的最大边长） */
    const maxSide = Math.max(image.w, image.h);
    if (maxSide > 2048) {
      const scale = 2048 / maxSide;
      const w = Math.max(1, Math.round(image.w * scale)), h = Math.max(1, Math.round(image.h * scale));
      return luminanceToTip({ width: w, height: h, rgba: png.resize(image.rgba, image.w, image.h, w, h) }, !!inverted);
    }
    return luminanceToTip({ width: image.w, height: image.h, rgba: image.rgba }, !!inverted);
  }

  function sourceShapePng(w, h, rgba) {
    const scale=Math.min(1,2048/Math.max(w,h));
    const width=Math.max(1,Math.round(w*scale)),height=Math.max(1,Math.round(h*scale));
    return png.encode(width,height,png.resize(rgba,w,h,width,height), width * height >= 128 * 128 ? 1 : undefined);
  }

  function encodeNormalizedGrain(w, h, rgba) {
    // Every texture follows the same square, <=2048px grayscale resource rule.
    const side = Math.max(1, Math.min(2048, Math.max(w, h)));
    const buf = (w === side && h === side) ? rgba : png.resize(rgba, w, h, side, side);
    const gray = new Uint8Array(side * side);
    for (let i = 0; i < side * side; i++) {
      const o = i * 4;
      const lum = Math.round((buf[o] + buf[o + 1] + buf[o + 2]) / 3);
      const a = buf[o + 3];
      gray[i] = a === 255 ? lum : Math.round((lum * a) / 255);
    }
    return png.encodeGray(side, side, gray, side * side >= 128 * 128 ? 1 : undefined);
  }

  function nativeGrayPng(header) {
    return !!(header && header.bitDepth === 8 && header.colorType === 0 &&
      header.width >= 1 && header.height >= 1 && header.width <= 2048 && header.height <= 2048);
  }
  function normalizeRawGrain(rawBytes, keepNativeAspect) {
    if (!rawBytes || !rawBytes.length) return null;
    const hdr = readPngHeader(rawBytes);
    if (nativeGrayPng(hdr) && (keepNativeAspect || hdr.width === hdr.height)) {
      return new Uint8Array(rawBytes);
    }
    try {
      const im = jpeg && jpeg.isJpeg(rawBytes) ? jpeg.decode(rawBytes) : png.decode(rawBytes);
      return encodeNormalizedGrain(im.width, im.height, im.rgba);
    } catch (e) {
      return new Uint8Array(rawBytes);
    }
  }

  // Native scalar controls associated with a carried Grain.png. Validate them
  // again on read since the containing BRU may have been supplied externally.
  function grainArchiveScalars(params) {
    const out = {};
    if (!params || typeof params !== 'object') return out;
    const ranges = {
      grainDepth: [0, 1], grainDepthMinimum: [0, 1], grainDepthJitter: [0, 1],
      textureScale: [0, 4], textureRotation: [-Math.PI * 2, Math.PI * 2],
      textureContrast: [-1, 1], textureBrightness: [-1, 1], textureZoom: [0, 1],
      textureMovement: [0, 1], textureApplication: [0, 1], grainBlendMode: [1, 28],
      textureFilterMode: [0, 2], textureDepthTiltAngle: [0, 1]
    };
    for (const key of Object.keys(ranges)) {
      const value = params[key];
      const [min, max] = ranges[key];
      if (Number.isFinite(value) && value >= min && value <= max) out[key] = value;
    }
    for (const key of ['textureInverted', 'textureOffsetJitter', 'textureFilter', 'textureDepthTilt']) {
      if (typeof params[key] === 'boolean') out[key] = params[key];
    }
    return out;
  }

  function normalizeRawShape(rawBytes, maxSize, inverted) {
    if (!rawBytes || !rawBytes.length) return null;
    const hdr = readPngHeader(rawBytes);
    if (hdr && hdr.width >= 1 && hdr.height >= 1 && hdr.width <= 2048 && hdr.height <= 2048 && hdr.bitDepth === 8 && hdr.colorType === 0) {
      return { bytes: new Uint8Array(rawBytes), inverted: !!inverted };
    }
    try {
      const im = jpeg && jpeg.isJpeg(rawBytes) ? jpeg.decode(rawBytes) : png.decode(rawBytes);
      return { bytes: shapePng(luminanceToTip(im, inverted), maxSize || 2048).png, inverted: false };
    } catch (e) {
      return { bytes: new Uint8Array(rawBytes), inverted: !!inverted };
    }
  }

  // Grain assets are unflipped; inversion remains on the native archive.
  function plainGrainGray(brush) {
    const conv = isNode ? require('./convert.js') : root.BC.convert;
    return conv && typeof conv.textureGray === 'function'
      ? conv.textureGray(brush.textureInverted ? Object.assign({}, brush, {textureInverted: false}) : brush) : null;
  }

  /* Grain.png：优先用源笔刷真实纹理（Procreate Grain / ABR 图案）。 */
  function grainPng(brush) {
    if (brush._carriedProcreateGrain) return brush._carriedProcreateGrain.grain;
    if (brush._grainRgba && brush._grainRgba.w > 0) {
      const g = brush._grainRgba;
      return encodeNormalizedGrain(g.w, g.h, g.rgba);
    }
    if (brush.grain && brush.grain.w > 0 && brush.grain.h > 0 && brush.grain.rgba && brush.grain.rgba.length === brush.grain.w * brush.grain.h * 4) {
      const g = brush.grain;
      return encodeNormalizedGrain(g.w, g.h, g.rgba);
    }
    if (brush._patternPixels && brush._patternPixels.w > 0) {
      const pp = brush._patternPixels, w = pp.w, h = pp.h;
      const out = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        let v;
        if (pp.mode === 3) { const o = i * 3; v = Math.round((pp.data[o] + pp.data[o + 1] + pp.data[o + 2]) / 3); }
        else v = pp.data[i];
        out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
      }
      return encodeNormalizedGrain(w, h, out);
    }
    // A missing source image cannot be reconstructed from a texture flag.
    if (brush._rawGrain) return brush._nativeGrainReadFailed ? null : normalizeRawGrain(brush._rawGrain);
    /* 【第194轮】第四级兜底：走 convert 的 textureGray 收口。
       实测 楠.bru 的 46 支带纹理笔刷里，有 8 支 texAssetId 是 ptN（画世界内置库能解出像素），
       但上面三级都取不到，于是 Grain.png 一个都没写出来（Grain 数 = 0），
       转出的 brushset 在 Procreate 里就等于「无纹理」——用户看到的就是笔尖发糊/发花。
       第187轮已经在 textureGray 里接了内置纹理库，这里没接上，属于漏掉的一环。
       无法还原的更彻底：另 38 支的 texAssetId 是 32 位 UUID（画世界私有材质，不在库里），
       只能由上层给「纹理缺失」警告，不在这里伪造。 */
    try {
      const t = plainGrainGray(brush);
      if (t && t.w > 0 && t.h > 0 && t.gray && t.gray.length === t.w * t.h) {
        const out = new Uint8Array(t.w * t.h * 4);
        for (let i = 0; i < t.gray.length; i++) {
          const v = t.gray[i];
          out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
        }
        return encodeNormalizedGrain(t.w, t.h, out);
      }
    } catch (e) { /* 收口不可用：保持原行为（无 Grain） */ }
    return null;
  }

  // Procreate 的纹理缩放上限；越界时它自己的 UI 也不会给出这种值
  const PROCREATE_TEXTURE_SCALE_MAX = 4;
  function boundGrainScale(value) {
    return Number.isFinite(value) ? Math.max(0.01, Math.min(PROCREATE_TEXTURE_SCALE_MAX, value)) : undefined;
  }
  const PROCREATE_EPOCH = 978307200; // 2001-01-01T00:00:00Z（NSDate 纪元）

  /* 【第302轮（作者：Claude）R302-01】混合模式成对字段。
     version 4 档案（Procreate 5.4.15 内置 394 支 + 吹石2026 24 支）每种混合都存两份，且永远相等；
     唯一例外是新值超出旧枚举（如 34），旧字段写 19 当退路。version 2 老档案（鱼鱼鱼）没有新字段。
     以前我们只写旧字段，新建档案的新字段留模板默认值、补丁档案的新字段保持源值——原生没有这种组合。
     「新字段才是生效值」是按文件规律推断的，没上 iPad 实测。 */
  const BLEND_TWINS = [
    { tag: 'main', legacy: ['blendMode', 'extendedBlend'], ext: 'extendedBlend2' },
    { tag: 'grain', legacy: ['grainBlendMode'], ext: 'grainBlendModeExtended' },
    { tag: 'dual', legacy: ['dualBlendMode'], ext: 'dualBlendModeExtended' },
    { tag: 'burnt', legacy: ['burntEdgesBlendMode'], ext: 'burntEdgesBlendModeExtended' }
  ];
  /** 读端：只记「新值与旧值不同」的那几组（如 19/34），往返时据此把 34 写回去。 */
  function readBlendExt(params) {
    let out;
    BLEND_TWINS.forEach(function (t) {
      const lv = params[t.legacy[0]], ev = params[t.ext];
      if (typeof lv === 'number' && typeof ev === 'number' && isFinite(ev) && ev !== lv) {
        (out = out || {})[t.tag] = { legacy: lv, ext: ev };
      }
    });
    return out;
  }
  /** 写端：以旧字段为准补齐同组字段。旧值没被改动（仍等于源旧值）时沿用源新值。
      has(key) 为假的字段不写（补丁 version 2 档案时用）。 */
  function syncBlendTwins(target, ext, has) {
    BLEND_TWINS.forEach(function (t) {
      const v = target[t.legacy[0]];
      if (typeof v !== 'number' || !isFinite(v)) return;
      t.legacy.slice(1).forEach(function (k) { if (!has || has(k)) target[k] = v; });
      const keep = ext && ext[t.tag];
      if (!has || has(t.ext)) target[t.ext] = keep && keep.legacy === v ? keep.ext : v;
    });
  }

  /* 【第302轮（作者：Claude）R302-04】「Apple Pencil → 压力」各项的自定义曲线（ValkyrieMagnitudinalCurve）。
     5.4.15 内置 394 支里 119 支带本地样本没见过的 19 个曲线字段（涂抹拉力、载色、稀释、起笔……），
     以前全部不读：强制重建 brushset 时被模板的直线覆盖，转别的格式时静默丢掉。
     这里只收「不是 (0,0)-(1,1) 直线」的曲线，键名保持原生字段名（写回时直接用），点按原生顺序保存
     （原生顺序是两端点在前、中间点在后；用的时候再按 x 排序）。 */
  /* 【第332轮】dynamicsPressureOverall（压力总曲线）不以 Curve 结尾，旧正则漏读：
       实测「吹石-水溶铅笔」源是 3 点（0,0 / 1,1 / 0.494,0.531），往返后变 2 点直线。 */
  const PRESSURE_CURVE_RE = /^dynamicsPressure[A-Za-z]*Curve$|^dynamicsPressureCharge$|^dynamicsPressurePlotSpacingJitter$|^dynamicsPressureOverall$/;
  function parseCurvePoint(s) {
    const m = /^\{\s*(-?[\d.eE+-]+)\s*,\s*(-?[\d.eE+-]+)\s*\}$/.exec(String(s));
    if (!m) return null;
    const x = Number(m[1]), y = Number(m[2]);
    return isFinite(x) && isFinite(y) ? [x, y] : null;
  }
  function readPressureCurves(params) {
    let out;
    Object.keys(params || {}).forEach(function (key) {
      if (!PRESSURE_CURVE_RE.test(key)) return;
      const v = params[key];
      const raw = v && v.points && Array.isArray(v.points['NS.objects']) ? v.points['NS.objects'] : null;
      if (!raw || raw.length < 2 || raw.length > 64) return;
      const pts = raw.map(parseCurvePoint);
      if (pts.some(function (p) { return !p; })) return;
      const linear = pts.length === 2 && pts.some(function (p) { return p[0] === 0 && p[1] === 0; }) &&
        pts.some(function (p) { return p[0] === 1 && p[1] === 1; });
      if (linear) return;
      (out = out || {})[key] = pts;
    });
    return out;
  }
  function curvePointText(p) { return '{' + p[0].toFixed(6) + ', ' + p[1].toFixed(6) + '}'; }

  /* 【第414轮（作者：Lead）】Krita 源的压力曲线 → Procreate 的 dynamicsPressure*Curve。
     Krita 的曲线是 *Sensor 里的 0..1 归一化点集（krita.js 收进 brush.kritaCurves.Size/Opacity/Flow），
     Procreate 同语义字段是 `{points:{NS.objects:['{x, y}',…]}}`，同样是 0..1 归一化，
     所以只做端点顺序与精度转换，不做单位换算（这条链路的刻度没有任何一侧需要标定）。
     只桥 Size/Opacity：Procreate 没有 Flow 曲线键（procreateDefaults.js 的曲线族里没有 Flow）。
     直线（0,0)/(1,1）不写 —— readPressureCurves 也把直线当「没有自定义曲线」，两边口径一致。
     原生 Procreate 源的曲线本来就在 procreatePressureCurves 里，这里直接跳过。 */
  const KRITA_CURVE_BRIDGE = {
    Size: ['dynamicsPressureSizeCurve'],
    Opacity: ['dynamicsPressureOpacityCurve'],
    TextureStrength: ['dynamicsPressureGrainDepthCurve']
  };
  function kritaCurvesAsProcreate(brush) {
    const kc = brush && brush.kritaCurves;
    if (!kc || brush.source === 'procreate') return null;
    const out = {};
    function put(keys, pts) {
      if (!Array.isArray(pts) || pts.length < 2 || pts.length > 64) return;
      const clean = [];
      for (const p of pts) {
        const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
        const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
        if (!isFinite(x) || !isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) return;
        clean.push([x, y]);
      }
      clean.sort(function (a, b) { return a[0] - b[0]; });
      if (clean.length < 2) return;
      const linear = clean.length === 2 && clean[0][0] === 0 && clean[0][1] === 0 &&
        clean[1][0] === 1 && clean[1][1] === 1;
      if (linear) return;
      for (const key of keys) out[key] = clean;
    }
    Object.keys(KRITA_CURVE_BRIDGE).forEach(function (k) { put(KRITA_CURVE_BRIDGE[k], kc[k]); });
    // Krita 的 ScatterSensor 是一条压力曲线、两轴共用：AxisY(垂直笔迹)→plotJitter，
    // AxisX(沿笔迹)→plotJitterLongitudinal（轴语义见 Krita 5.3.4.1 / Procreate 5.4 标定文档）。
    const nativeScatterAxes = nativeKritaScatterAxes(brush);
    if (kc.Scatter && (!nativeScatterAxes || brush.scatterOn !== false)) {
      const axes = nativeScatterAxes || brush.scatterAxes ||
        (brush.scatterBothAxes === false ? { x: true, y: false } : { x: true, y: true });
      const keys = [];
      if (axes.y) keys.push('dynamicsPressurePlotJitterCurve');
      if (axes.x) keys.push('dynamicsPressurePlotJitterLongitudinalCurve');
      put(keys, kc.Scatter);
    }
    return Object.keys(out).length ? out : null;
  }

  // Procreate SilicaBlendMode codes, sourced from core/ir.js single source of truth.
  const dualBlendCodes = ir.DUAL_BLEND.PROCREATE_CODES;
  function taperArchiveVal(brush, key, srcKey, dflt, keep) {
    if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
        brush.taperOn === brush._rawNormalized.taperOn && brush[key] === brush._rawNormalized[key]) {
      const raw = Number(brush._params[srcKey]);
      if (isFinite(raw)) return Math.max(0, Math.min(1, raw));
    }
    const val = brush[key];
    if (brush.source === 'bru' && (key === 'taperStartLength' || key === 'taperEndLength')) {
      // Approximate relative slider position, not a measured stroke-length ratio.
      if (Number.isFinite(val)) return keep ? Math.max(0, Math.min(1, val / 8)) : 0;
      const other = key === 'taperStartLength' ? brush.taperEndLength : brush.taperStartLength;
      if (Number.isFinite(other)) return 0; // a missing opposite end must not grow a taper
    }
    return Math.max(0, Math.min(1, val === undefined ? (brush.taperOn ? dflt : 0) : (keep ? val : 0)));
  }

  const NATIVE_COLOR_DYNAMICS = [
    'dynamicsJitterHue', 'dynamicsJitterSaturation', 'dynamicsJitterLightness', 'dynamicsJitterDarkness',
    'dynamicsJitterStrokeHue', 'dynamicsJitterStrokeSaturation', 'dynamicsJitterStrokeLightness', 'dynamicsJitterStrokeDarkness',
    'dynamicsPressureHue', 'dynamicsPressureSaturation', 'dynamicsPressureBrightness', 'dynamicsPressureLightness', 'dynamicsPressureDarkness',
    'dynamicsPressureSecondaryColor', 'dynamicsTiltSecondaryColor', 'dynamicsRollSecondaryColor',
    'jitterSecondary', 'jitterStrokeSecondary'
  ];

  const NATIVE_STROKE_COLOR_ALIASES = {
    dynamicsJitterStrokeHue:['colorJitterHue','dynamicsJitterHue'],
    dynamicsJitterStrokeSaturation:['colorJitterSat','dynamicsJitterSaturation'],
    dynamicsJitterStrokeLightness:['colorJitterVal','dynamicsJitterLightness'],
    jitterStrokeSecondary:['colorJitterFgBg','jitterSecondary']
  };
  function editedNativeStrokeColor(brush, key) {
    const before = brush._rawNormalized, keys = NATIVE_STROKE_COLOR_ALIASES[key];
    if (!keys || brush.source !== 'procreate' || brush.colorPerTip !== false || before?.colorPerTip !== false)
      return undefined;
    const [alias, stamp] = keys, value = brush[alias];
    // The two native clocks are separate even when an edit arrives as one
    // normalized slider. Keep the independent stamp parameter unchanged.
    if (Number.isFinite(value) && value >= 0 && value <= 1 && value !== before[alias]) return stamp;
    return undefined;
  }

  // Native stamp and stroke jitter have independent clocks. The shared HSL
  // controls collapse them (and Pencil influence); do not reproject an
  // untouched native axis when rebuilding a single physical layer.
  function restoreNativeRandomColorClocks(brush, opts, params, nativePressure) {
    const before = brush._rawNormalized;
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild) || !before ||
        brush.colorPerTip !== before.colorPerTip || brush.colorDynamicsOn !== before.colorDynamicsOn ||
        brush._nativeArchiveBackup || brush._nativeArchiveRestore || brush._pcScalarRestore ||
        brush._carriedProcreateGrain) return;
    const native = nativePressure || validatedNativeParams(brush._rawArchive);
    if (!native || Object.keys(native).some(key => /^brushConv/i.test(key))) return;
    for (const [alias, stamp, stroke, extra] of [
      ['colorJitterHue', 'dynamicsJitterHue', 'dynamicsJitterStrokeHue', []],
      ['colorJitterSat', 'dynamicsJitterSaturation', 'dynamicsJitterStrokeSaturation', []],
      ['colorJitterVal', 'dynamicsJitterLightness', 'dynamicsJitterStrokeLightness',
        ['dynamicsJitterDarkness', 'dynamicsJitterStrokeDarkness']]
    ]) {
      if ([alias, stamp, stroke, ...extra].some(key => brush[key] !== before[key])) continue;
      if (![stamp, stroke].every(key => Number.isFinite(native[key]) && native[key] >= 0 && native[key] <= 1)) continue;
      params[stamp] = native[stamp];
      params[stroke] = native[stroke];
    }
  }

  // The native Pencil controls are independent of the normalized Size/
  // Opacity switches. A weak nonzero value may already look “off” there.
  // Keep Touch, tilt, random, curves, response speeds and unknown keys intact.
  // Procreate 5.4.15: both roundness endpoints 1 are the native 0%
  // Pressure Roundness setting. The Tilt Roundness fields are independent.
  const NEUTRAL_PRESSURE_ROUNDNESS = {
    dynamicsPressureShapeRoundness:1, dynamicsPressureShapeRoundnessMinimum:1
  };
  const NATIVE_PENCIL_OFF = {
    ...NEUTRAL_PRESSURE_ROUNDNESS,
    dynamicsPressureSize:0, dynamicsPressureOpacity:0, dynamicsPressureOpacityTransfer:0,
    dynamicsPressureMix:0, dynamicsPressureBleed:0, dynamicsPressureResponse:0, dynamicsPressureSmoothing:0,
    dynamicsPressureHue:0, dynamicsPressureSaturation:0, dynamicsPressureBrightness:0,
    dynamicsPressureSecondaryColor:0, pencilTaperStartLength:0, pencilTaperEndLength:0,
    pencilTaperSize:0, pencilTaperOpacity:0, pencilTaperShape:0, taperPressure:0,
    pencilTipAnimation:false, pencilTaperSizeLinked:false
  };
  // An explicit "plain tip" export must suppress the actual grain source
  // and its depth controls, not just skip baking. A bundled resource can
  // remain active in Procreate without a Grain.png in the output.
  const NATIVE_GRAIN_OFF = {grainDepth:0, grainDepthMinimum:0, grainDepthJitter:0, textureDepthTilt:false};
  function nativeGrainOff(source, target) {
    for (const [key, neutral] of Object.entries(NATIVE_GRAIN_OFF)) {
      if (typeof source[key] !== typeof neutral || source[key] === neutral) continue;
      if (!target) return true;
      target[key] = neutral;
    }
    const path = source.bundledGrainPath;
    if (typeof path === 'string' && path && path !== '$null') {
      if (!target) return true;
      target.bundledGrainPath = null;
    }
    return false;
  }

  // Position jitter on either axis has an optional Pencil curve but only
  // one base strength per axis. Keep those base values and the tilt/roll.
  const JITTER_PENCIL_CURVES = ['dynamicsPressurePlotJitterCurve', 'dynamicsPressurePlotJitterLongitudinalCurve'];
  function jitterPencilCurves(params) {
    return JITTER_PENCIL_CURVES.filter(key => Array.isArray(params?.[key]?.points?.['NS.objects']));
  }

  function nativePencilOff(source, target, keepRoundnessFloor) {
    if (!target && jitterPencilCurves(source).length) return true;
    for (const [key, neutral] of Object.entries(NATIVE_PENCIL_OFF)) {
      if (keepRoundnessFloor && key === 'dynamicsPressureShapeRoundnessMinimum') continue;
      const value = target && key in target ? target[key] : source[key];
      if (typeof value !== typeof neutral || value === neutral) continue;
      if (!target) return true;
      target[key] = neutral;
    }
    return false;
  }

  function nativeRebuildUneditedPressureParams(brush, opts) {
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild) ||
        opts.pressure !== undefined || /^(on|off)$/.test(opts.pressureMode) ||
        opts.pressureCurve !== undefined || opts.pressureCurves !== undefined) return null;
    const p = validatedNativeParams(brush._rawArchive);
    return p && !p.brushConvBruExtra && !p.brushConvGoPressure ? p : null;
  }

  // A native brush's size floor affects BOTH axes, and the separate Pencil
  // influence changes pressure response before that floor. Its slider range
  // is also independent of that influence, including when it is zero, weak,
  // or full. Replacing maxSize with the current diameter loses larger sizes.
  function nativeRebuildPressureGeometry(brush, opts, p, projectedBru = false) {
    if (!p || opts.spacingOverride > 0) return null;
    const before = brush._rawNormalized;
    if (!before || (opts.pressure !== false && brush.pressureSize !== before.pressureSize) ||
        !['maxSizePx','minSizeRatio','roundness','spacingPct'].every(k => brush[k] === before[k]))
      return null;
    const scale = opts.sizeScale === undefined ? 1 : opts.sizeScale;
    if (!Number.isFinite(scale) || !(scale > 0) || !(before.sizePx > 0) ||
        brush.sizePx !== before.sizePx * scale) return null;
    if (!['minSize','maxSize','paintSize','shapeRoundness','dynamicsPressureSize','plotSpacing'].every(k => Number.isFinite(p[k])) ||
        p.dynamicsPressureSize < 0 || p.dynamicsPressureSize > 1 || p.minSize < 0 || p.maxSize <= p.minSize ||
        p.paintSize <= 0 || p.shapeRoundness < 0 || p.shapeRoundness > 1 || p.plotSpacing < 0 ||
        Math.abs(p.plotSpacing - plotSpacingForBrush(brush)) > 1e-7) return null;
    const unscaledNative = () => scale === 1 && !brush._nativeArchiveBackup && !brush._nativeArchiveRestore &&
      !brush._carriedProcreateGrain && !brush._pcScalarRestore && !Object.keys(p).some(key => /^brushConv/i.test(key));
    // Older native v2 brushes can hold a float32 slider slightly above 1.
    // The radius clips at full pressure but still responds below the ceiling.
    // Preserve that native curve on unchanged rebuilds, not fully pegged or
    // uncalibrated values. Spacing overrides are checked in nativeSpacingGeometry.
    if (p.paintSize > 1 && (!unscaledNative() || !nativeClippedSlider(p))) return null;
    // A verified BRU projection stores the floor separately even at weak pressure.
    const weakProjection = projectedBru && p.dynamicsPressureSize <= 0.05;
    if (!weakProjection && (p.dynamicsPressureSize <= 0.05 || p.dynamicsPressureSize === 1) && !unscaledNative()) return null;
    const maxSize = p.maxSize * scale, minSize = p.minSize * scale;
    const limit = 1 + 15 * Math.min(1, plotSpacingForBrush(brush) / 0.02);
    // Native archives store maxSize as float32; a double-derived limit can sit
    // a few ULPs below the legal rounded ceiling. Reject only material overshoot.
    const limitEps = 1e-5;
    if (p.maxSize > limit + limitEps || maxSize > limit + limitEps ||
        (scale !== 1 && maxSize < PROCREATE_CALIB.MIN_UNCLAMPED_MAX_SIZE)) return null;
    if (opts.pressure === false && p.paintSize > 1) {
      return {paintSize:1, maxSize, minSize, pressure:0,
        shapeRoundness:Math.min(1, p.shapeRoundness * p.paintSize)};
    }
    return { paintSize:p.paintSize, maxSize, minSize,
      shapeRoundness:p.shapeRoundness, pressure:opts.pressure === false ? 0 : p.dynamicsPressureSize };
  }

  // A detected BRU projection is not a general native-archive exemption.
  // Restore only this layer's width tuple on an otherwise unchanged rebuild.
  function rebuildProjectedBruPencilSize(brush, opts) {
    if (brush.source !== 'procreate' || !Number.isFinite(brush._bruPcProjectedSizeFloor) ||
        opts.pressure !== undefined || /^(on|off)$/.test(opts.pressureMode) ||
        opts.pressureCurve !== undefined || opts.pressureCurves !== undefined) return null;
    const p = validatedNativeParams(brush._rawArchive);
    return nativeRebuildPressureGeometry(brush, opts, p, true);
  }

  // Pencil influence (including 0% and 100%) does not define the opacity
  // slider's range. Preserve the whole native tuple on an unedited rebuild,
  // even if its current value hits the reader's 1% nominal opacity floor.
  function nativeRebuildPressureOpacity(brush, p, pressureOff) {
    const before = brush._rawNormalized;
    if (!p || !before || (!pressureOff && brush.pressureOpacity !== before.pressureOpacity) ||
        !['opacity','minOpacityRatio'].every(k => brush[k] === before[k]) ||
        !['dynamicsPressureOpacity','minOpacity','maxOpacity','paintOpacity'].every(k =>
          Number.isFinite(p[k]) && p[k] >= 0 && p[k] <= 1) ||
        p.minOpacity > p.maxOpacity) return null;
    const nominal = p.minOpacity + (p.maxOpacity - p.minOpacity) * p.paintOpacity;
    if (!Number.isFinite(brush.opacity) || Math.abs(Math.max(0.01, nominal) - brush.opacity) > 1e-7) return null;
    return { minOpacity:p.minOpacity, maxOpacity:p.maxOpacity, paintOpacity:p.paintOpacity,
      strength:pressureOff ? 0 : p.dynamicsPressureOpacity };
  }

  // Procreate's signed Dynamics > Speed > Size is independent of Pencil
  // pressure. The shared model remains nonnegative for foreign formats;
  // recover a valid negative setting only when regenerating its own archive.
  function nativeRebuildSpeedSize(brush, opts) {
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild) ||
        brush._rawNormalized?.speedSizeDyn !== 0 || brush.speedSizeDyn !== 0 ||
        !(brush._params?.dynamicsSpeedSize < 0)) return undefined;
    const p = validatedNativeParams(brush._rawArchive);
    if (p && !p.brushConvBruExtra && !p.brushConvGoPressure &&
        Number.isFinite(p.dynamicsSpeedSize) && p.dynamicsSpeedSize >= -1 && p.dynamicsSpeedSize < 0)
      return p.dynamicsSpeedSize;
    return undefined;
  }

  // Only a verified native archive can supply independent slider values.
  function nativeRebuildSliders(brush, opts, validated) {
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild) ||
        brush._nativeArchiveBackup || brush._nativeArchiveRestore || brush._carriedProcreateGrain || brush._pcScalarRestore)
      return null;
    const p = validated || validatedNativeParams(brush._rawArchive);
    return p && !Object.keys(p).some(key => /^brushConv/i.test(key)) ? p : null;
  }

  // Rendering mode is a native tuple, separate from Flow, Pencil and
  // blend-mode enums. Rebuilding the same format must preserve the whole
  // tuple, not replace it with the foreign-output default or infer a mode.
  function nativeRebuildRendering(brush, opts) {
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild)) return null;
    const p = validatedNativeParams(brush._rawArchive);
    return p && typeof p.renderingMaxTransfer === 'boolean' &&
      typeof p.renderingModulatedTransfer === 'boolean' &&
      typeof p.renderingRecursiveMixing === 'boolean' ? p : null;
  }

  // 只有真实原生档上的正常流量轴才接受通用流量编辑；回转标记与外来来源走原规则。
  function nativeGlazedFlowBase(brush) {
    const before = brush._rawNormalized;
    if (brush.source !== 'procreate' || !Number.isFinite(before?.dynamicsGlazedFlow) ||
        !(before.dynamicsGlazedFlow >= 0 && before.dynamicsGlazedFlow <= 1) ||
        brush._nativeArchiveBackup || brush._nativeArchiveRestore || brush._carriedProcreateGrain || brush._pcScalarRestore)
      return null;
    const native = validatedNativeParams(brush._rawArchive);
    if (!native || native.dynamicsGlazedFlow !== before.dynamicsGlazedFlow ||
        Object.keys(native).some(k => /^brushConv/i.test(k))) return null;
    return {flowPct:before.flowPct, importedFromABR:native.importedFromABR};
  }

  function editedNativeGlazedFlow(brush) {
    const before = brush._rawNormalized, value = brush.flowPct;
    if (!before || !Number.isFinite(value) || value < 0 || value > 1 || value === before.flowPct ||
        brush.dynamicsGlazedFlow !== before.dynamicsGlazedFlow) return undefined;
    const base = nativeGlazedFlowBase(brush);
    return base ? {value, importedFromABR:base.importedFromABR} : undefined;
  }

  function myPaintNonRandomBrightnessKind(brush) {
    if (brush.source !== 'mypaint' || !brush._rawMyb?.length || brush._rawMyb.length > 1024 * 1024 ||
        !(brush.colorJitterVal > 0) || brush.colorPerTip !== undefined) return '';
    let settings;
    try {
      settings = JSON.parse(util.utf8Decode(brush._rawMyb)).settings;
    } catch (e) { return ''; }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return '';
    let original = 0, pressureDriven = false;
    for (const key of ['change_color_l', 'change_color_v']) {
      const value = settings[key];
      if (value === undefined) continue;
      if (!value || !Number.isFinite(value.base_value) || !value.inputs ||
          typeof value.inputs !== 'object' || Array.isArray(value.inputs)) return '';
      // These verified source cases apply a constant or a pressure-only
      // offset; neither is random. Unknown or mixed sensors retain old behavior.
      if (Object.keys(value.inputs).some(sensor => sensor !== 'pressure')) return '';
      const points = value.inputs.pressure;
      if (points !== undefined && (!Array.isArray(points) ||
          points.some(point => !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)))) {
        return '';
      }
      pressureDriven ||= !!points?.some(point => point[1] !== points[0][1]);
      original = Math.max(original, Math.abs(value.base_value));
    }
    // Let a real edit to the user-facing jitter take priority over its alias.
    if (!(original > 0) || brush.colorJitterVal !== Math.min(1, original)) return '';
    return pressureDriven ? 'pressure' : 'fixed';
  }

  function archiveParams(brush, opts) {
    const D = defaultsApi.defaults();
    const fromGoPaint = brush.source === 'gopaint' && brush.gopaintProps;
    const kritaOffset = brush.source === 'krita' && brush.hasTexture && brush._grainRgba?.rgba?.length &&
      !opts.noTextureBake && brush._kritaTextureOffset;
    // Krita offsets are independent; Procreate has only one switch. Do not
    // replace template/explicit output preferences for missing or unequal axes.
    const kritaOffsetJitter = kritaOffset && typeof kritaOffset.x === 'boolean' && kritaOffset.x === kritaOffset.y
      ? (typeof brush.textureOffsetJitter === 'boolean' ? brush.textureOffsetJitter : kritaOffset.x) : undefined;
    const goReturn = brush.source === 'procreate' && brush._params && brush._params.brushConvGoPressure === '1';
    const useStoredFloor = goReturn && Number.isFinite(brush._goPaintSizeFloor) && brush._rawNormalized &&
      brush.minSizeRatio === brush._rawNormalized.minSizeRatio;
    // Restore the raw floor only for geometry. Keep the effective BRU
    // minimum on the source brush so a later return still sees its ratio.
    const scaled = brush.source === 'bru' && brush.pressureSize && opts.pressure === undefined &&
      brush._pcScaledPencilSize?.diameter === brush.sizePx ? brush._pcScaledPencilSize : null;
    const floor = scaled ? scaled.floor : useStoredFloor ? brush._goPaintSizeFloor : undefined;
    const abrGeometry = abrPressureGeometry(brush);
    const nativePressure = nativeRebuildUneditedPressureParams(brush, opts);
    const nativeRendering = nativeRebuildRendering(brush, opts);
    const sliders = nativeRebuildSliders(brush, opts, nativePressure || nativeRendering);
    // Disabling Pencil influence must not collapse independent toolbar ranges.
    const rangeSource = opts.pressure === false ? sliders : nativePressure;
    const nativeGeometry = nativeRebuildPressureGeometry(brush, opts, rangeSource) ||
      rebuildProjectedBruPencilSize(brush, opts);
    const nativeOpacity = nativeRebuildPressureOpacity(brush, rangeSource, opts.pressure === false);
    const preview = sliders?.previewSize;
    const plotSpacing = plotSpacingForBrush(brush);
    const sizeParams = nativeGeometry || sizeArchiveParams(floor === undefined ? brush : {...brush, minSizeRatio:floor}, abrGeometry, plotSpacing);
    // 对应百分比滑块近似换算，不推断笔压曲线、负向含义或流量控制。
    function strength(active, goKey, pcKey) {
      if (!active) return 0;
      const n = fromGoPaint ? fromGoPaint[goKey] / 100 : goReturn && brush._params[pcKey];
      return n > 0 && n <= 1 ? n : 1;
    }
    const bruGain = bruPencilSizeGain(brush, opts);
    const directionParams = directionArchiveParams(brush);
    /* 【第216轮】副色动态（双色）。opts.fgBgDyn 是「用户明确要求开副色动态」的意图，
       必须压过 nativeFields 对源档案旧值的保留：Procreate 原生笔刷在 procreate.js:412
       解析时就带着 jitterSecondary/jitterStrokeSecondary（通常 0），保留循环会把刚算出的
       0.8 覆盖回 0。BRU/ABR 源没有这两个字段，所以以前只在 Procreate 源上复现。
       不传 fgBgDyn 时 fgBgDynOverride 为 0，下面两处表达式与改动前完全一致。 */
    const fgBgDynOverride = (opts && opts.fgBgDyn !== undefined && opts.fgBgDyn !== null && isFinite(Number(opts.fgBgDyn)))
      ? Math.max(0, Math.min(1, Number(opts.fgBgDyn))) : 0;
    const colorDynOff = brush.colorDynamicsOn === false && fgBgDynOverride <= 0;
    const randomLightness = myPaintNonRandomBrightnessKind(brush) ? 0 :
      Math.max(0, Math.min(1, brush.colorJitterVal || 0));
    const fgBgDynValue = colorDynOff ? 0 : (fgBgDynOverride > 0 ? fgBgDynOverride : Math.max(0, Math.min(1, brush.colorJitterFgBg || 0)));
    const kritaClocks = brush.source === 'krita' && brush._kritaColorClocks;
    const onTip = field => kritaClocks && brush.colorPerTip === kritaClocks.perTip &&
      !(field === 'colorJitterFgBg' && fgBgDynOverride > 0) && typeof kritaClocks.fields[field] === 'boolean'
      ? kritaClocks.fields[field] : brush.colorPerTip !== false;
    const taperTurnedOff = brush.taperOn === false && !!(brush._rawNormalized && brush._rawNormalized.taperOn);
    const keepTaperParams = !taperTurnedOff && !!(brush.taperOn || brush.source === 'procreate');
    // 第345轮真机实测（楠.bru）：画世界 f13 是线性可叠加不透明度，而 Procreate 默认浅釉
    // (renderingMaxTransfer=true) 服从 α = maxOpacity^3.5 且整笔钳制，导致 op ≤ 0.15 时四舍五入为 0/255 完全不出墨。
    // 对 BRU 源且 0 < opacity < 1 的笔刷，改用强烈混合·非钳制（renderingMaxTransfer=false, renderingRecursiveMixing=true，
    // 第342轮实测单章 α ≈ maxOpacity^2.5 且支持重叠累积），并按 op^(1/2.5) 折算 maxOpacity；
    // 源线性值同时记录在 brushConvBruExtra.opacity 供 BRU↔brushset 往返无损还原。
    const rawOpacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const bruLowOp = brush.source === 'bru' && rawOpacity > 0 && rawOpacity < 1;
    const outMaxOpacity = bruLowOp ? Math.pow(rawOpacity, 1 / 2.5) : rawOpacity;
    // A Pixel opacity curve already carries its own low-pressure endpoint.
    const pixelOpacity = brush.source === 'krita' && brush._rawParsedFlags && brush._rawParsedFlags.pixelOpacity;
    const opacityCurveFloor = pixelOpacity && brush.kritaCurves && brush.kritaCurves.Opacity &&
      brush.minOpacityRatio === pixelOpacity.floor;
    // Photoshop stores minimumDepth and textureDepthDynamics even when
    // "Texture Each Tip" (TxtC) is off; those fields are dormant there.
    // Do not activate them in Procreate's grain dynamics for a TxtC=false source.
    const abrTextureDormant = brush.source === 'abr' && brush.abrTextureCoverage === false;
    // BRU and Photoshop retain the count sliders when their Scattering
    // switch is off. Procreate's count instead always affects live stamps.
    const dormantScatter = brush.scatterOn === false && (brush.source === 'bru' || brush.source === 'abr');
    // A disabled BRU mix still stores its f105/f106 sliders. Keep those
    // in the round-trip metadata, not in the target's active Wet Mix.
    const bruMixEnabled = brush.source === 'bru' && brush.smudgeOn === true;
    const dormantBruSmudge = brush.source === 'bru' && brush.smudgeOn === false &&
      brush._bruSmudgeAmountField === true;
    const modeledParams = {
      version: 2,
      plotSpacingVersion: 1,
      paintSize: sizeParams.paintSize,
      maxSize: sizeParams.maxSize,
      minSize: sizeParams.minSize,
      maxOpacity: nativeOpacity ? nativeOpacity.maxOpacity : outMaxOpacity,
      paintOpacity: nativeOpacity ? nativeOpacity.paintOpacity : 1,
      renderingMaxTransfer: nativeRendering?.renderingMaxTransfer ?? (bruLowOp ? false : D.renderingMaxTransfer),
      renderingModulatedTransfer: nativeRendering?.renderingModulatedTransfer ?? (bruLowOp ? false : D.renderingModulatedTransfer),
      renderingRecursiveMixing: nativeRendering?.renderingRecursiveMixing ?? (bruLowOp ? true : D.renderingRecursiveMixing),
      // Procreate 间距允许 >100%（印章笔样本 121%），不要钳到 100；
      // 第342轮实测点距 = √2 × D × plotSpacing，故写回时除以 √2 与跨格式 1.0×D 对齐；
      // 画世界链条/花边等大片透明留白笔尖按有效内容包围盒占比折算，避免 Procreate 拉稀断开。
      plotSpacing,
      // PS 圆度 0% 是合法值（扁线），不要抬到 5%
      shapeRoundness: nativeGeometry ? nativeGeometry.shapeRoundness :
        roundnessArchiveParam(brush, {low:sizeParams.minSize, high:sizeParams.maxSize, slider:sizeParams.paintSize}),
      shapeAngle: ((brush.angle || 0) * Math.PI / 180),
      shapeRotation: directionParams.shapeRotation,
      shapeAzimuth: directionParams.shapeAzimuth,
      shapeScatter: rotationArchiveParam(brush),
      // Native value represents 0..15 additional stamps, plus the base stamp.
      // 第342轮真机实测：Procreate 5.4.15 对 3/15=0.2 等边界值做 float32 向下截断会少 1 个（显示 3 而非 4），
      // 对中间档 2..15 补 +1e-5 即可避免向下截断且保持在 1e-4 精度内。
      shapeCount: (function () {
        if (dormantScatter) return 0;
        // 多个原生滑块位置对应同一印章数。未改数量时不要吸附到档位起点。
        const raw = sliders?.shapeCount;
        if (Number.isFinite(raw) && raw >= 0 && raw <= 1 &&
            brush.scatterCount === brush._rawNormalized?.scatterCount &&
            brush.scatterOn === brush._rawNormalized?.scatterOn &&
            nativePlotJitter(sliders).scatterCount === brush.scatterCount) return raw;
        const n = Math.max(1, Math.min(16, Math.round(brush.scatterCount || 1)));
        if (n <= 1) return 0;
        if (n >= 16) return 1;
        return Math.min(1, (n - 1) / 15 + 1e-5);
      })(),
      shapeCountJitter: dormantScatter ? 0 : Math.max(0, Math.min(1, (brush.countJitterPct || 0) / 100)),
      shapeFlipXJitter: !!brush.flipXJitter,
      shapeFlipYJitter: !!brush.flipYJitter,
      plotJitter: (function () {
        if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
            brush.scatterOn === brush._rawNormalized.scatterOn &&
            brush.scatterPct === brush._rawNormalized.scatterPct) {
          return Math.max(0, Math.min(10, Number(brush._params.plotJitter) || 0));
        }
        return plotJitterForBrush(brush);
      })(),
      plotJitterLongitudinal: (function () {
        if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
            brush.scatterOn === brush._rawNormalized.scatterOn &&
            brush.scatterPct === brush._rawNormalized.scatterPct &&
            brush.scatterBothAxes === brush._rawNormalized.scatterBothAxes) {
          return Math.max(0, Math.min(10, Number(brush._params.plotJitterLongitudinal) || 0));
        }
        return plotJitterForBrush(brush, true);
      })(),
      /* 【第251轮】与读回侧同步放宽到 2：BRU f18 允许 >100%，以前写进 archive 就被钳到 1。 */
      plotSpacingJitter: Math.max(0, Math.min(2, (brush.spacingJitterPct || 0) / 100)),
      plotSmoothing: (function () {
        if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
            brush.smoothingStrength === brush._rawNormalized.smoothingStrength) {
          return Math.max(0, Math.min(1, Number(brush._params.plotSmoothing) || 0));
        }
        return Math.max(0, Math.min(1, brush.smoothingStrength === undefined ? 0 : brush.smoothingStrength));
      })(),
      dynamicsFalloff: Math.max(0, Math.min(1, (brush.falloffPct || 0) / 100)),
      grainDepthMinimum: abrTextureDormant ? 0 : Math.max(0, Math.min(1, brush.grainDepthMinimum === undefined ? 0 : brush.grainDepthMinimum)),
      grainDepthJitter: abrTextureDormant ? 0 : Math.max(0, Math.min(1, brush.grainDepthJitter || 0)),
      // Procreate 自身纹理缩放范围是 0.01..4（IPA 内置 18 支 + 真实导出 1 支，最大值正好 4.000）
      textureScale: boundGrainScale(brush.textureScale) ?? 1,
      /* Procreate 源的亮度与对比度是 [-1,1] 的偏移，缺省用档案模板的中性值。
         BRU 的显式亮度与对比度继续按原有规则写入，BRU 往返用纹理快照恢复。 */
      textureBrightness: (function () {
        if (brush.textureBrightness === undefined) return D.textureBrightness;
        const raw = (brush.source === 'bru' && brush.textureBrightness < 0) ? 51 + brush.textureBrightness : brush.textureBrightness;
        const v = raw / 100;
        return (brush.source === 'procreate' || brush.source === 'abr' || brush.source === 'gopaint') ? Math.max(-1, Math.min(1, v)) : Math.max(0, Math.min(1, v));
      })(),
      textureContrast: (function () {
        if (brush.textureContrast === undefined) return D.textureContrast;
        if (brush.hasTexture && !opts.noTextureBake && typeof brush._bruContrastAbsent === 'boolean')
          return brush._bruContrastAbsent ? 0 : Math.max(-1, Math.min(1, brush.textureContrast / 100));
        const raw = (brush.source === 'bru' && brush.textureContrast < 0) ? 100 + brush.textureContrast : brush.textureContrast;
        const v = raw / 100;
        return (brush.source === 'procreate' || brush.source === 'abr' || brush.source === 'gopaint') ? Math.max(-1, Math.min(1, v)) : Math.max(0, Math.min(1, v));
      })(),
      textureRotation: (brush.grainRotationFollow && brush.textureRotation === undefined) ? -1 : (brush.textureRotation || 0),
      // BRU f32 leaves original tip pixels intact. Existing PC tips and
      // carried/baked masks already express their own shape polarity.
      shapeInverted: brush.source === 'bru' && !!brush.bruShapeInverted &&
        !brush.bruProceduralTip && !brush._bruSyntheticShape && !brush._bruGrainInTip && !brush._carriedProcreateGrain,
      shapeOrientation: 1,
      previewSize: Number.isFinite(preview) && preview >= 0 && preview <= 1 ? preview : 0.08,
      dynamicsPressureSize: abrGeometry ? abrGeometry.strength : nativeGeometry ? nativeGeometry.pressure :
        bruGain ?? strength((brush.pressureSize === undefined ? brush.pressure : brush.pressureSize) &&
          !bruFullMinSizeNoop(brush), 'pencilPressureSize', 'dynamicsPressureSize'),
      dynamicsPressureOpacity: nativeOpacity ? nativeOpacity.strength :
        strength(brush.pressureOpacity, 'pencilPressureAlpha', 'dynamicsPressureOpacity'),
      dynamicsJitterSize: Math.max(0, Math.min(1, (brush.sizeJitterPct || 0) / 100)),
      dynamicsJitterOpacity: Math.max(0, Math.min(1, (brush.opacityJitterPct || 0) / 100)),
      jitterShapeRoundness: (function () {
        if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
            brush.roundnessJitterPct === brush._rawNormalized.roundnessJitterPct) {
          return Math.max(0, Math.min(1, Number(brush._params.jitterShapeRoundness) || 0));
        }
        return Math.max(0, Math.min(1, (brush.roundnessJitterPct || 0) / 100));
      })(),
      // A PS preset can store a roundness floor while that axis is explicitly off.
      // Do not use such dormant values for Procreate's Pressure Roundness control.
      // Keep active, jitter-only, and unclassified (older) source records unchanged.
      dynamicsPressureShapeRoundnessMinimum:
        brush.minRoundnessRatio === undefined ||
        (brush.source === 'abr' && brush.dynamicsControlRoundness === 0 && brush.roundnessJitterPct === 0)
          ? D.dynamicsPressureShapeRoundnessMinimum
          : Math.max(0, Math.min(1, brush.minRoundnessRatio)),
      dynamicsTiltSize: Math.max(0, Math.min(1, brush.tiltSizeDyn === undefined ? Math.max((brush.tiltJitterPct || 0) / 100, brush.dynamicsControlSize === 3 ? 1 - (brush.minSizeRatio === undefined ? 0 : brush.minSizeRatio) : 0) : brush.tiltSizeDyn)),
      dynamicsTiltOpacity: Math.max(0, Math.min(1, brush.tiltOpacityDyn === undefined ? (brush.dynamicsControlOpacity === 3 ? 1 - (brush.minOpacityRatio === undefined ? 0 : brush.minOpacityRatio) : 0) : brush.tiltOpacityDyn)),
      dynamicsTiltAngle: Math.max(0, Math.min(1, Math.max(brush.tiltAngleDyn || 0, brush.dynamicsControlAngle === 3 ? (brush.angleJitterDeg || 0) / 180 : 0))),
      // Procreate 5.4.15 实测标定（第342轮）：1=UI 0%（不压扁），0=UI -100%（触摸下压成 2px 细线）。
      dynamicsTiltShapeRoundness: 1 - Math.max(0, Math.min(1, Math.max(brush.tiltRoundnessDyn || 0, brush.dynamicsControlRoundness === 3 ? (brush.roundnessJitterPct || 0) / 100 : 0))),
      dynamicsSpeedSize: nativeRebuildSpeedSize(brush, opts) ?? Math.max(0, Math.min(1, brush.speedSizeDyn || 0)),
      dynamicsSpeedOpacity: Math.max(0, Math.min(1, brush.speedOpacityDyn || 0)),
      minOpacity: nativeOpacity ? nativeOpacity.minOpacity :
        brush.pressureOpacity && !opacityCurveFloor ? outMaxOpacity * (brush.minOpacityRatio === undefined ? 0 : Math.max(0, Math.min(1, brush.minOpacityRatio))) : 0,
      grainDepth: brush.hasTexture ? Math.max(0, Math.min(1, brush.textureDepth === undefined ? (brush.grainStrength === undefined ? 0.6 : brush.grainStrength) : brush.textureDepth)) : 0,
      /* 【第198轮】画世界纹理层与 PS 纹理都按画布坐标采样，对应 Procreate 的「纹理化」颗粒
         （textureApplication=1；鱼鱼鱼/吹石样本里背景质感、杂色纹理、质感叠加这类全是 1）。
         默认的「移动」(0) 会让网点/方格纹理跟着每个笔尖挪，间距 8% 时相邻笔尖错位叠加，糊成一坨。 */
      textureApplication: brush.hasTexture && (brush.textureCanvasSpace || brush.source === 'bru' || brush.source === 'abr') ? 1 : D.textureApplication,
      grainBlendMode: (function () {
        if (typeof brush.grainBlendMode === 'number' && isFinite(brush.grainBlendMode) && brush.grainBlendMode >= 0 && brush.grainBlendMode <= 28) return Math.round(brush.grainBlendMode);
        if (typeof brush.textureBlendMode === 'string') {
          const psMap = { Nrml: 0, Mltp: 1, Drkn: 2, CBrn: 3, LBrn: 4, Lghn: 5, ScrN: 6, HrdM: 7, Ovrl: 8, SftL: 9, HrdL: 10, Dfrn: 11, Excl: 12, 'H   ': 13, Strt: 14, Colr: 15, Lmns: 16, LnrL: 19, VlLt: 20, PnLt: 21 };
          if (psMap[brush.textureBlendMode] !== undefined) return psMap[brush.textureBlendMode];
        }
        return 1;
      })(),
      textureInverted: !!brush.textureInverted,
      alphaThreshold: brush.alphaThreshold === true,
      alphaThresholdAmount: (brush.alphaThreshold === true || brush.source === 'procreate') &&
        Number.isFinite(Number(brush.alphaThresholdAmount))
        ? Math.max(0, Math.min(1, Number(brush.alphaThresholdAmount))) : 0,
      ...(kritaOffsetJitter === undefined ? {} : {textureOffsetJitter:kritaOffsetJitter}),
      dynamicsGlazedFlow: (brush.dynamicsGlazedFlow === undefined && Number.isFinite(brush.flowPct) && brush.flowPct < 1)
        ? Math.max(0, Math.min(1, brush.flowPct)) : D.dynamicsGlazedFlow,
      /* 【第331轮】锥度四参数改为「源里有值就用源值」，只在源缺失时才看 taperOn 决定默认值。
         旧写法以 taperOn 为前提，开关关着但参数有值的笔刷（实测「石英线」taperEndLength 0.103、
         「上色三号」0.08）往返后被清零，用户再打开锥度时参数已经没了。
         与 bru.js 第230轮对 f77/f78 的处理一致（「开关为真、或任一锥度参数存在就写出」）。 */
      taperSize: taperArchiveVal(brush, 'taperSize', 'taperSize', 0.5, keepTaperParams),
      taperOpacity: taperArchiveVal(brush, 'taperOpacity', 'taperOpacity', 0.5, keepTaperParams),
      taperStartLength: taperArchiveVal(brush, 'taperStartLength', 'taperStartLength', 0.2, keepTaperParams),
      taperEndLength: taperArchiveVal(brush, 'taperEndLength', 'taperEndLength', 0.3, keepTaperParams),
      pencilTaperSize: taperArchiveVal(brush, 'taperSize', 'pencilTaperSize', 0.5, keepTaperParams),
      pencilTaperOpacity: taperArchiveVal(brush, 'taperOpacity', 'pencilTaperOpacity', 0.5, keepTaperParams),
      pencilTaperStartLength: taperArchiveVal(brush, 'taperStartLength', 'pencilTaperStartLength', 0.2, keepTaperParams),
      pencilTaperEndLength: taperArchiveVal(brush, 'taperEndLength', 'pencilTaperEndLength', 0.3, keepTaperParams),
      wetEdgesAmount: brush.wetEdgesOn ? Math.max(0, Math.min(1, brush.wetEdgesAmount === undefined ? 0.4 : brush.wetEdgesAmount)) : 0,
      smudgeSize: brush.smudgeSize === undefined ? (brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : 0) : brush.smudgeSize,
      smudgeOpacity: brush.smudgeOpacity === undefined ? (brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : 0) : brush.smudgeOpacity,
      // The archived BRU mix amount is not Smudge tool memory while its
      // switch is off. Retain the native Procreate tool value when available.
      dynamicsSmudgeAccumulation: brush.procreateSmudgeAccumulation !== undefined
        ? brush.procreateSmudgeAccumulation
        : (dormantBruSmudge ? 0 : (brush.smudgeAmount === undefined ? 0.5 : brush.smudgeAmount)),
      dynamicsMix: brush.dynamicsMix !== undefined ? Math.max(0, Math.min(1, Number(brush.dynamicsMix) || 0)) : (brush.smudgeOn && brush.source !== 'procreate' ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : D.dynamicsMix),
      dynamicsLoad: brush.dynamicsLoad !== undefined ? Math.max(0, Math.min(1, Number(brush.dynamicsLoad) || 0)) : (bruMixEnabled && Number.isFinite(brush.bruMixLen) ? Math.max(0, Math.min(1, brush.bruMixLen)) : D.dynamicsLoad),
      dynamicsMixSoftening: brush.dynamicsMixSoftening !== undefined ? Math.max(0, Math.min(1, Number(brush.dynamicsMixSoftening) || 0)) : (bruMixEnabled && Number.isFinite(brush.bruMixWater) ? Math.max(0, Math.min(1, brush.bruMixWater)) : D.dynamicsMixSoftening),
      dynamicsWetAccumulation: brush.wetEdgesAccumulation !== undefined ? Math.max(0, Math.min(1, Number(brush.wetEdgesAccumulation) || 0)) : (brush.smudgeOn && brush.source !== 'procreate' ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : D.dynamicsWetAccumulation),
      ...((brush.source === 'bru' && !Number.isFinite(brush.dynamicsBlur) && !Number.isFinite(brush.bruMixTaper))
        ? {}
        : { dynamicsBlur: Number.isFinite(brush.dynamicsBlur)
          ? Math.max(0, Math.min(1, brush.dynamicsBlur))
          : (brush.source === 'bru' && Number.isFinite(brush.bruMixTaper)
            ? Math.max(0, Math.min(1, brush.bruMixTaper)) : D.dynamicsBlur) }),
      dynamicsJitterHue: (colorDynOff || !onTip('colorJitterHue')) ? 0 : Math.max(0, Math.min(1, brush.colorJitterHue || 0)),
      dynamicsJitterSaturation: (colorDynOff || !onTip('colorJitterSat')) ? 0 : Math.max(0, Math.min(1, brush.colorJitterSat || 0)),
      dynamicsJitterLightness: (colorDynOff || !onTip('colorJitterVal')) ? 0 : randomLightness,
      dynamicsJitterStrokeHue: colorDynOff ? 0 : (!onTip('colorJitterHue') ? Math.max(0, Math.min(1, brush.colorJitterHue || 0)) : D.dynamicsJitterStrokeHue),
      dynamicsJitterStrokeSaturation: colorDynOff ? 0 : (!onTip('colorJitterSat') ? Math.max(0, Math.min(1, brush.colorJitterSat || 0)) : D.dynamicsJitterStrokeSaturation),
      dynamicsJitterStrokeLightness: colorDynOff ? 0 : (!onTip('colorJitterVal') ? randomLightness : D.dynamicsJitterStrokeLightness),
      jitterSecondary: colorDynOff ? 0 : (!onTip('colorJitterFgBg') ? D.jitterSecondary : fgBgDynValue),
      // Procreate 5.4.15 stores this stroke slider on a power-2.2 scale.
      jitterStrokeSecondary: colorDynOff ? 0 : (!onTip('colorJitterFgBg') ? Math.pow(fgBgDynValue, 2.2) : D.jitterStrokeSecondary),
      blendMode: (typeof brush.blendMode === 'number' && isFinite(brush.blendMode) && brush.blendMode >= 0 && brush.blendMode <= 30) ? Math.round(brush.blendMode) : 0,
      dualBlendMode: (function () {
        if (typeof brush.dualBlendMode === 'number' && isFinite(brush.dualBlendMode) && brush.dualBlendMode >= 0 && brush.dualBlendMode <= 30) return Math.round(brush.dualBlendMode);
        return ir.DUAL_BLEND.toProcreateCode(brush.dualBlendMode || (brush.dualBrush && brush.dualBrush.blend) || '');
      })(),
      importedFromABR: brush.source === 'abr',
      name: brush.name || 'brush'
    };
    // Pressure colour is independent of random colour, including on a BRU
    // where f61 is off. Do not fold these into the tip/stroke jitter clocks.
    if ((brush.source === 'bru' || brush.source === 'gopaint') && opts.pressure !== false) {
      for (const axis of ['Hue', 'Saturation', 'Brightness', 'Secondary']) {
        const amount = brush['colorPressure' + axis];
        if (Number.isFinite(amount) && amount > 0) {
          modeledParams['dynamicsPressure' + (axis === 'Secondary' ? 'SecondaryColor' : axis)] = Math.min(1, amount);
        }
      }
    }
    if (fromGoPaint || goReturn) modeledParams.brushConvGoPressure = '1';
    const params = Object.assign(D, modeledParams);
    // Preserve already parsed native fields without inventing cross-engine
    // mappings. Leave template defaults intact when the source lacks a field.
    let nativeColors = nativePressure || nativeRendering;
    Object.keys(nativeFields).forEach(function(key){
      if(brush[key] === undefined) return;
      // 显式要求开副色动态时，这两个字段以上面的计算结果为准（见 fgBgDynOverride 注释）
      if(fgBgDynOverride > 0 && (key === 'jitterSecondary' || key === 'jitterStrokeSecondary')) return;
      const independentStamp = !colorDynOff && editedNativeStrokeColor(brush, key);
      if (independentStamp) {
        if (!nativeColors) nativeColors = validatedNativeParams(brush._rawArchive);
        const stamp = nativeColors?.[independentStamp];
        if (Number.isFinite(stamp) && stamp >= 0 && stamp <= 1) params[independentStamp] = stamp;
        // An unchanged native value must not cancel the normalized edit.
        // A caller who also changed this exact native field takes priority.
        if (brush[key] === brush._rawNormalized[key]) return;
      }
      params[nativeFields[key]]=brush[key];
    });
    // 流量别名显式更改且原生键未动时，别让后者的旧快照盖回去。
    const flowEdit = editedNativeGlazedFlow(brush);
    if (flowEdit) {
      params.dynamicsGlazedFlow = flowEdit.value;
      if (typeof flowEdit.importedFromABR === 'boolean') params.importedFromABR = flowEdit.importedFromABR;
    }
    if (brush._carriedProcreateGrain) {
      Object.assign(params, brush._carriedProcreateGrain.params);
      if (brush._carriedProcreateGrain.bundledShapePath) params.bundledShapePath = brush._carriedProcreateGrain.bundledShapePath;
    }
    // 【第302轮（作者：Claude）R302-01】新字段跟着旧字段走，见 BLEND_TWINS
    syncBlendTwins(params, brush._procreateBlendExt);
    // 【第302轮（作者：Claude）R302-04】源里的自定义压感曲线写回（新建档案原本只有模板直线）
    // 【第414轮】Krita 源（kritaCurves）在这里并入同一张表；原生 Procreate 曲线的同名键优先。
    const curves = Object.assign({}, kritaCurvesAsProcreate(brush), brush.procreatePressureCurves || {});
    if (Object.keys(curves).length) {
      Object.keys(curves).forEach(function (key) {
        const pts = curves[key];
        if (!PRESSURE_CURVE_RE.test(key) || !Array.isArray(pts) || pts.length < 2) return;
        if (!pts.every(function (p) { return Array.isArray(p) && isFinite(p[0]) && isFinite(p[1]); })) return;
        params[key] = { points: { 'NS.objects': pts.map(curvePointText) } };
      });
    }
    // 真实画笔的 creationDate 是 NSDate 秒；没有它就少一个 Procreate 自己会写的字段
    params.creationDate = { 'NS.time': Math.round((Date.now() / 1000 - PROCREATE_EPOCH) * 1000) / 1000 };
    /* 【第330轮（作者：DSH Lead）】源档案标量透传。
       写侧原来只覆盖 modeledParams 里建模的 71 个 archive 字段，其余一律落
       procreateDefaults 的默认值 —— 实测 Procreate→BRU→Procreate 往返，113 个字段
       发生 566 处变化，其中 71 个字段（392 处）纯粹是「没建模被默认值顶掉」。
       这里把源里存在、我们没建模的**标量**原样带回去。对象/数组仍走默认值：
       {points}/{NS.objects}/NSDate 这类结构能否被 writeKeyedArchive 正确编码未验证，不冒险。
       BRU/ABR 源没有 _params，本段不执行，行为不变。 */
    if (brush.source === 'procreate' && brush._params && typeof brush._params === 'object') {
      const modeled = new Set(Object.keys(modeledParams));
      Object.keys(nativeFields).forEach(function (k) { if (brush[k] !== undefined) modeled.add(nativeFields[k]); });
      Object.keys(brush.procreatePressureCurves || {}).forEach(function (k) { modeled.add(k); });
      Object.keys(brush._params).forEach(function (k) {
        if (k === '__class' || modeled.has(k)) return;
        if (PRESSURE_CURVE_RE.test(k) || /^brushConv/.test(k)) return;
        const v = brush._params[k];
        const t = typeof v;
        if (t === 'number' || t === 'boolean' || t === 'string') { params[k] = v; return; }
        /* 【第332轮】字节型也透传：color 是 16 字节，源全 0，旧逻辑落 D 的默认值（末 4 字节 3f80 = 1.0）。
           bplist 用 {__data:[...]} 表示字节串，与 procreateDefaults 里 color 的写法一致。 */
        if (v instanceof Uint8Array || (v && v.constructor && v.constructor.name === 'Uint8Array')) {
          params[k] = { __data: Array.from(v) };
        }
      });
      /* 【第332轮】源档案没有 paintPressure 就不写：D 里默认 1，旧逻辑给每支都标上「旧压感开」。 */
      if (brush._params.paintPressure === undefined) delete params.paintPressure;
    }
    if (brush.source === 'procreate' && brush._params) {
      if (Number.isInteger(brush._params.brushConvBruColor)) params.brushConvBruColor = brush.bruColor;
      if (Number.isInteger(brush._params.brushConvBruHollowColor)) params.brushConvBruHollowColor = brush.hollowColor;
    }
    if (brush._pcScalarRestore) {
      const restore = brush._pcScalarRestore;
      // Older native archives may have only the legacy selector. The rebuilt
      // archive also has its modern twin, which must express the same choice.
      for (const twin of BLEND_TWINS) {
        const value = restore[twin.legacy[0]];
        if (!Number.isFinite(value)) continue;
        for (const key of twin.legacy.concat(twin.ext)) params[key] = restore[key] === undefined ? value : restore[key];
      }
      Object.assign(params, restore);
      if (scaled) {
        params.dynamicsPressureSize = scaled.strength;
        params.dynamicsPressureSizeSpeed = scaled.speed;
      }
    }
    restoreNativeRandomColorClocks(brush, opts, params, nativePressure);
    // An explicit off applies to the current native layer, even when the
    // Pencil override is left on Auto. Clear after restoring raw scalars.
    const nativeColorTurnedOff = brush.source === 'procreate' && colorDynOff &&
      brush._rawNormalized?.colorDynamicsOn === true;
    if (nativeColorTurnedOff) {
      for (const key of NATIVE_COLOR_DYNAMICS) if (Number.isFinite(params[key])) params[key] = 0;
    }
    // The global pressure switch applies to generated archives too.
    // Cross-format taper geometry can still be used for Touch without
    // creating active Pencil Taper for a user who explicitly disabled it.
    if (opts.pressure === false) {
      // A generated Photoshop floor can belong to tilt or random roundness,
      // not to Pencil pressure. Keep only that independent floor.
      const independentAbrRoundness = brush.source === 'abr' &&
        (brush.dynamicsControlRoundness === 3 ||
          (brush.dynamicsControlRoundness === 0 && brush.roundnessJitterPct > 0));
      nativePencilOff(params, params, independentAbrRoundness);
      for (const key of JITTER_PENCIL_CURVES) delete params[key];
    }
    if (opts.pressure === false && brush.source === 'procreate') {
      // Normalized HSV includes pressure. Rebuilding must not convert that
      // contribution into random stamp colour, or erase a real smaller jitter.
      const raw = brush._params, before = brush._rawNormalized;
      if (!nativeColorTurnedOff && raw && before && brush.colorDynamicsOn !== false &&
          brush.colorPerTip === before.colorPerTip) {
        for (const [axis, key, channel] of [['Hue','colorJitterHue','Hue'],
          ['Saturation','colorJitterSat','Saturation'], ['Brightness','colorJitterVal','Lightness']]) {
          if (!(raw['dynamicsPressure' + axis] > 0) || brush[key] !== before[key]) continue;
          const jitter = 'dynamicsJitter' + channel;
          params[jitter] = Number.isFinite(raw[jitter]) ? raw[jitter] : 0;
        }
      }
    }
    return params;
  }
  // Exact native grain paths independently present in original SilicaBrush
  // archives and identifiable in the shipped 5.3.8 / 5.4.15 resource index.
  // The lite ZIP repack converts JPEG assets to PNG, so keep the original
  // archive's spelling and extension. Never infer from a general prefix.
  const NATIVE_BUILTIN_SHAPE_REFS = new Set([
    'Acrylic-Dab-2.png', 'Brush-Pocket-Brick.png', 'Brush-Pocket-Intense-Water.jpg',
    'Brush-Preset-Blank.png', 'Brush-Preset-Bleed.jpg', 'Brush-Preset-Blotch.jpg',
    'Brush-Preset-Hard.png', 'Brush-Preset-Ink-Sponge.png', 'Brush-Preset-Medium-Hard.png',
    'Brush-Preset-Paint-Dab-1.jpg', 'Brush-Preset-Paint-Dab-2.jpg', 'Brush-Preset-Slim-Oval.png',
    'Brush-Small-Point.png', 'Gouache-Drop.jpg'
  ]);

  // When the library was never loaded the converter may have supplied a
  // round placeholder. Do not let it override a verified built-in shape.
  function nativeRebuildShapeReference(brush, opts) {
    const path = brush.bundledShapePath;
    if (!brush._bundledShapeLookupDeferred || !NATIVE_BUILTIN_SHAPE_REFS.has(path) ||
        brush._rawShape || brush.resolvedShapePath || brush.tipSource !== 'none' ||
        (brush.tip && !brush._bruSyntheticShape) || brush.flipX || brush.flipY ||
        brush._rawNormalized?.bundledShapePath !== path) return null;
    const native = nativeRebuildSliders(brush, opts);
    return native?.bundledShapePath === path ? path : null;
  }

  const NATIVE_BUILTIN_GRAIN_REFS = new Set([
    'Brush-Artery-Charcoal-6B.jpg', 'Brush-Artery-Charcoal-Block.jpg', 'Brush-Artery-Charcoal-Burnt.jpg',
    'Brush-Artery-Charcoal-Corse.jpg', 'Brush-Artery-Clouds-2.png', 'Brush-Artery-Clouds.jpg',
    'Brush-Artery-Noise.jpg', 'Brush-Artery-Rust-3.jpg', 'Brush-Artery-Splatters.png',
    'Brush-Artery-Textured-Ink.png', 'Brush-Artery-Willow-Grain.jpg', 'Brush-Preset-Blank.png',
    'Brush-Preset-Bonobo.png', 'Brush-Preset-Dirty-Paper.jpg', 'Brush-Preset-Grunge.jpg',
    'Brush-Preset-Sketch-Paper.jpg', 'Brush-Preset-Stained-Paper-2.jpg', 'Distressed-Canvas.jpg',
    'European-Paper.jpg', 'Stone-Wall-2.png'
  ]);
  function nativeRebuildGrainReference(brush, opts) {
    const before = brush._rawNormalized, path = brush.bundledGrainPath;
    if (brush.source !== 'procreate' || !(opts.fidelity === false || opts.forceRebuild) ||
        opts.noTextureBake || opts.grainBake === false || opts.grainMode === 'tip' ||
        brush._bundledGrainLookupDeferred !== true || !NATIVE_BUILTIN_GRAIN_REFS.has(path) ||
        !before || brush.hasTexture !== false || brush._rawGrain || brush._grainRgba || brush.grainFromLibrary ||
        brush.resolvedShapePath ||
        brush._nativeArchiveBackup || brush._nativeArchiveRestore || brush._carriedProcreateGrain || brush._pcScalarRestore ||
        brush.textureCanvasSpace !== before.textureCanvasSpace ||
        !['hasTexture','bundledGrainPath','textureDepth','textureBrightness','textureContrast',
          'textureRotation','textureInverted','grainDepthMinimum','grainDepthJitter','grainBlendMode'].every(k => brush[k] === before[k])) return null;
    const p = validatedNativeParams(brush._rawArchive);
    // 没装图库时转换器会生成备用圆头。独立纹理仍可引用原档中已核实的内置资源。
    const embedded = brush._rawShape?.length && brush.tipSource === 'shape';
    const linked = !brush._rawShape && brush.tipSource === 'none' && brush._bruSyntheticShape === true &&
      !brush.shapeFromLibrary && brush.bundledShapePath === before.bundledShapePath &&
      brush.bundledShapePath === p?.bundledShapePath && /^[^/\\:]+\.(?:jpg|png)$/i.test(brush.bundledShapePath) &&
      path !== 'Brush-Preset-Blank.png';
    if (!embedded && !linked) return null;
    if (!p || Object.keys(p).some(key => /^brushConv/i.test(key)) || p.bundledGrainPath !== path ||
        !(p.grainDepth > 0 && p.grainDepth <= 1 && Number.isFinite(p.grainDepth)) ||
        p.grainDepth !== before.textureDepth || (p.textureApplication !== 0 && p.textureApplication !== 1)) return null;
    return p;
  }

  // A native Texturized grain stays fixed on the canvas; replacing its
  // mode with Moving changes the stroke even when Grain.png is unchanged.
  // Carry the mode only with the same active inline or resolved original
  // grain. The latter must still match its archive reference and pixels.
  function nativeTexturizedGrain(brush) {
    if (brush.source !== 'procreate' || !brush.hasTexture || !(brush.textureDepth > 0) ||
        brush.textureCanvasSpace !== undefined || brush._params?.textureApplication !== 1 ||
        !brush._grainRgba?.rgba?.length || brush._nativeArchiveBackup || brush._nativeArchiveRestore ||
        brush._carriedProcreateGrain || brush._pcScalarRestore) return false;
    const native = validatedNativeParams(brush._rawArchive);
    if (native?.textureApplication !== 1 || !(native.grainDepth > 0) ||
        Object.keys(native).some(key => /^brushConv/i.test(key))) return false;
    const fingerprint = util.brushFingerprint({tip:brush._grainRgba});
    if (!brush.grainFromLibrary) return !!brush._rawGrain?.length && brush._rawGrainState === fingerprint;
    const path = native.bundledGrainPath;
    if (brush._rawGrain?.length || typeof path !== 'string' || path === '$null' || !path ||
        brush.bundledGrainPath !== path || brush._rawNormalized?.bundledGrainPath !== path) return false;
    return (brush._rawNormalized.grainFromLibrary && brush._rawGrainState === fingerprint) ||
      (brush._pcLateLibraryGrain?.path === path && brush._pcLateLibraryGrain.fingerprint === fingerprint);
  }

  function buildArchive(brush, opts, shapeBytes, grainBytes, secondary, shapeRef) {
    // A parsed BRU keeps dynamicsMix as an alias of its active strength.
    // After an explicit switch/amount edit that alias may still be stale.
    const base = brush.source === 'bru' && brush._rawState;
    if (base && (brush.smudgeOn !== base.smudgeOn || brush.smudgeAmount !== base.smudgeAmount)) {
      brush = {...brush, dynamicsMix:brush.smudgeOn ? brush.smudgeAmount : 0};
    } else if (base && brush.smudgeOn && changedBridgeNumber(brush.dynamicsMix, base.dynamicsMix) &&
               brush.dynamicsMix >= 0 && brush.dynamicsMix <= 1) {
      brush = {...brush, smudgeAmount:brush.dynamicsMix, smudgeOn:brush.dynamicsMix > 0};
    }
    const params = archiveParams(brush, opts);
    if (shapeRef) {
      params.bundledShapePath = shapeRef;
      params.shapeInverted = !!brush.shapeInverted;
    } else if (shapeBytes && brush.source === 'procreate' && brush._bundledShapeLookupDeferred) {
      params.bundledShapePath = null;
    }
    // Plain-tip output must not carry a hidden copy of an excluded BRU
    // texture. Keep the unrelated native round-trip and shape metadata.
    const keepBruGrainBackup = opts.noTextureBake !== true;
    // Editable main-tip follow, not grain rotation or continuous Ribbon warp.
    // The CSP parser attests the linked single material; keep it on this
    // Procreate-only path, without propagating a rotation enum to other formats.
    const cspLine = (brush.source === 'csp' || brush.source === 'mtd') && brush._cspStroke?.lineShapeRgba;
    if (!secondary && shapeBytes && cspLine && brush.tip?.rgba === cspLine && brush.tipSource !== 'grain' &&
        brush.bruRotationMode === undefined && brush.dynamicsControlAngle === undefined &&
        !brush.flipX && !brush.flipY && !brush.flipXJitter && !brush.flipYJitter && !brush.cspRibbon &&
        !brush.scatterOn && !(brush.angleJitterDeg > 0)) {
      params.shapeRotation = 1;
      params.shapeAzimuth = false;
    }
    if (opts.spacingOverride > 0 && !brush._nativeArchiveRestore) {
      const geometry = nativeSpacingGeometry(brush, opts, params.plotSpacing);
      if (geometry) Object.assign(params, geometry.values);
    }
    if (grainBytes && nativeTexturizedGrain(brush)) params.textureApplication = 1;
    const grainRef = !grainBytes && nativeRebuildGrainReference(brush, opts);
    if (grainRef) {
      params.bundledGrainPath = grainRef.bundledGrainPath;
      params.grainDepth = grainRef.grainDepth;
      params.textureApplication = grainRef.textureApplication;
    }
    if (opts.noTextureBake === true && brush.source === 'procreate') nativeGrainOff(params, params);
    if (brush.source === 'bru' && Number.isFinite(brush.minOpacityRatio) && Number.isFinite(brush.flowPct) && Number.isFinite(brush.minFlowRatio)) {
      params.brushConvBruPressure = JSON.stringify({ legacyMinWidth: !!brush.bruLegacyMinWidth && !!brush.pressureSize,
        minOpacity: brush.minOpacityRatio, flow: brush.flowPct, minFlow: brush.minFlowRatio,
        smallFlow: brush.bruSmallFlow, nativeMinOpacity: params.minOpacity, nativeFlow: params.dynamicsGlazedFlow });
    } else if (brush._bruPressure) {
      params.brushConvBruPressure = JSON.stringify(brush._bruPressure);
    }
    /* 【第224轮】标记「这副笔来自画世界原生双笔」，让 brushset 转回 bru 时能还原内嵌副笔。
       第181轮确认「Procreate 副笔是混合、画世界双笔是各画一笔」，直接把原生 Procreate 副笔
       内嵌会重影（黄土笔刷真机实测），所以那条路径必须保持烘焙。但我们自己从 BRU 导出的
       brushset，Sub01 本来就是画世界双笔的等价映射，转回来应该还原而不是烘掉。
       用一个只在本工具内部认的字段区分两者，原生 Procreate 档案没有它 → 行为不变。 */
    if (brush.source === 'bru' && brush.bruDualRefUuid) params.brushConvNativeDual = '1';
    /* 同理标记「这支笔刷的纹理来自 BRU 的独立纹理层」，转回时据此还原纹理层。 */
    if (keepBruGrainBackup && brush.source === 'bru' && !brush._carriedProcreateGrain && (brush.hasTexture || brush._bruGrainInTip) && (brush._rawBruTexture || brush.texAssetId)) params.brushConvNativeTex = '1';
    /* 纹理的 BRU 参数（缩放/亮度/对比度/反相/深度/混合）Procreate 侧没有对等存储位，
       不存下来转回 bru 时会被重置成默认值 —— 实测「还行」textureScale 1 → 0.0215
       （缩到 1/46、平铺密到看不见，肉眼看就是「不出墨」），brightness 51→100。 */
    /* 【第225轮·真机】BRU 有一组数值 Procreate 没有对等存储位，不存下来转回时会被重算而失真：
       「蜡笔」hardness 0.39 → 0.988（软笔变硬笔，墨量涨 4~5 倍）、maxSizePx 500 → 70、
       「34亮片」scatterPct 207 → 100（散布收紧，墨芯深一倍）。真机像素量化已确认这些是主因。 */
    /* 【第236轮·清理】这里以前每支都写一份 78 键的 `brushConvBruFull` 快照，
       但全仓没有任何读取点（第227轮的「全字段还原」方案已回滚）。属于纯死变量，
       白占 archive 体积（每支几百字节到 1KB），删除。字段保真现在走两条路：
       逐字段 `brushConvBruExtra` + 白名单外的未知字段原样透传。 */
    if (brush.source === 'bru') {
      const bruLowOpExtra = typeof brush.opacity === 'number' && isFinite(brush.opacity) && brush.opacity >= 0 && brush.opacity < 1;
      const rawSpacingPct = brush.spacingPct === undefined ? 10 : brush.spacingPct;
      const bruScaledSpacingExtra = Math.abs(bruToProcreateSpacingPct(brush) - rawSpacingPct) > 1e-6;
      const gain = bruPencilSizeGain(brush, opts);
      const sizeGainProjected = gain !== undefined && gain === params.dynamicsPressureSize;
      params.brushConvBruExtra = JSON.stringify({
        opacity: bruLowOpExtra ? brush.opacity : undefined,
        procreateMaxOpacity: bruLowOpExtra ? params.maxOpacity : undefined,
        spacingPct: bruScaledSpacingExtra ? rawSpacingPct : undefined,
        procreatePlotSpacing: bruScaledSpacingExtra ? params.plotSpacing : undefined,
        hardness: brush.hardness, maxSizePx: brush.maxSizePx,
        scatterPct: brush.scatterPct, scatterCount: brush.scatterCount,
        // The target is inactive; keep the original dormant BRU slider
        // separately so returning without editing does not reset it.
        dormantScatterCountJitter: brush.scatterOn === false && Number.isFinite(brush.countJitterPct) &&
          brush.countJitterPct > 0 && brush.countJitterPct <= 100 ? brush.countJitterPct : undefined,
        antialiasLevel: brush.antialiasLevel,
        wetEdgesOn: !!brush.wetEdgesOn,
        procreateWetEdgesAmount: params.wetEdgesAmount,
        wetEdgesDepth: brush.wetEdgesDepth,
        procreateBlur: params.dynamicsBlur,
        shapeInverted: !!brush.bruShapeInverted || !!brush.shapeInverted,
        procreateShapeInverted: !brush.bruProceduralTip && !brush._bruSyntheticShape &&
          !brush._bruGrainInTip && !brush._carriedProcreateGrain ? params.shapeInverted : undefined,
        flowSmooth: !!brush.bruFlowSmooth,
        // The older "blendMode" backup is texture f84, not canvas f69.
        procreateCanvasBlend: params.blendMode,
        blendMode: brush.bruTextureBlendMode, perTip: !!brush.bruTexturePerTip,
        /* 【第231轮】程序化笔尖（无笔尖图 + f99 语义）原样带回，否则往返后 bruProceduralTip 全丢。 */
        procTip: !!brush.bruProceduralTip,
        fallbackShapeHash: (brush.bruProceduralTip || brush._bruBuiltinTipRef) && shapeBytes ? util.md5(shapeBytes) : undefined,
        builtinTipRef: brush._bruBuiltinTipRef || undefined,
        procOmissions: brush._bruProceduralOmissions,
        nativeSmallWidth: brush._bruNativeSmallWidth,
        nativeMinSizeRatio: brush.minSizeRatio,
        fullMinSizeNoop: bruFullMinSizeNoop(brush) ? true : undefined,
        sizeInfluence: brush.bruPressureSizeInfluence, flowInfluence: brush.bruPressureFlowInfluence,
        flowJitter: brush.flowJitterPct, fadeInOut: !!brush.bruFadeInOut,
        color: brush.bruColor, rgbOpacity: brush.bruShapeRgbOpacity,
        /* 【第229轮】brushset 没有对等存储位的 BRU 标量：尺寸只有整数精度、
           旋转控制/两轴散布/圆度/双笔混合模式在 Procreate 侧根本没有承载物，
           不存下来往返必丢（sizePx 59 支、rotationMode 34、bothAxes 13、roundness 12、dualBlend 10）。 */
        sizePx: brush.sizePx, rotationMode: brush.bruRotationMode,
        sizeGainProjected: sizeGainProjected || undefined,
        procreateSize: {paintSize: params.paintSize, minSize: params.minSize, maxSize: params.maxSize,
          dynamicsPressureSize: params.dynamicsPressureSize, plotSpacing:sizeGainProjected ? params.plotSpacing : undefined},
        modernRotationOff: brush._bruModernRotationOff && params.shapeRotation === 0 ? true : undefined,
        bothAxes: brush.scatterBothAxes === undefined ? undefined : !!brush.scatterBothAxes,
        roundness: brush.roundness, dualBlendMode: brush.bruDualBlendMode,
        /* 【第229轮·第二批】混边四件套 + 散布开关 + 速度压感同样没有 Procreate 承载物：
           不存下来往返就整组丢失（borderBlend 16→4、scatterOn false→true、speedPressure true→false）。 */
        scatterOn: brush.scatterOn, speedPressure: !!brush.speedPressure,
        borderOn: !!brush.borderOn, borderBlend: brush.borderBlend,
        borderBrightness: brush.borderBrightness, borderStrength: brush.borderStrength,
        /* 【第289轮】笔尖页「方形笔触」f41：Procreate 没有对应概念，不存下来 BRU↔brushset 往返会丢。 */
        squareTip: !!brush.bruSquareTip,
        /* 【第291轮（作者：Claude）R290-04】画世界双笔的副笔：笔尖颜色（单一非白色时）、精确尺寸、名字。
           brushset 的 Sub01 形状只有灰度、直径按整数存，不记下来转回 BRU 时深色副笔变白（描边框消失）、
           ×1.0526 的比例被取整成 88/84、副笔名「辅助」变成「_副笔尖」。 */
        subTipRgb: brush.bruDualRefUuid ? uniformTipRgb(brush.dualTip) : undefined,
        subSizePx: brush.bruDualRefUuid && brush.dualBrush && brush.dualBrush.sizePx > 0 ? brush.dualBrush.sizePx : undefined,
        subName: brush.bruDualRefUuid && brush.dualSubName ? String(brush.dualSubName) : undefined,
        /* 【第230轮】双笔三件套：f119 开关、f121 引用的副笔 uuid、f122 混合模式。
           brushset 没有对等结构，不存下来往返后 f119/f122 整组消失（10 支双笔：enabled true→false、blend 3→0）。 */
        dualEnabled: brush.bruDualEnabled, dualRef: brush.bruDualRefUuid || undefined,
        /* 【第230轮·第二批】零星 trio：手指压力强度 f117、锥度尺寸 f77、角度 f20（源 360° 会被
           Procreate 的角度表示 wrap 成 0，不存下来往返就成了 0.00001°）。 */
        fingerPressurePct: brush.bruFingerPressurePct, taperSize: brush.taperSize, angle: brush.angle,
        taperFields: !!brush._bruTaperFields,
        // Distinguish a native slider edit from defaults introduced by this
        // export. Preserve untouched BRU wire bytes, including a missing end.
        procreateTaperLengths: [params.taperStartLength, params.taperEndLength,
          params.pencilTaperStartLength, params.pencilTaperEndLength],
        /* 【第232轮·field-matrix】字段存在性旗标与原值：写侧「源有字段就写」靠它们
           （f59/f77/f78/f87/f104/f109——源里出现过的字段不再因开关关闭而消失）。 */
        scatterCountField: !!brush._bruScatterCountField,
        smudgeAmountField: !!brush._bruSmudgeAmountField,
        wetDepthField: !!brush._bruWetDepthField,
        taperOpacity: brush.taperOpacity,
        // f103 is independent of f104; a real BRU can have the switch on
        // with zero (or missing) strength. This is not Procreate's Smudge tool.
        smudgeOn: typeof brush.smudgeOn === 'boolean' ? brush.smudgeOn : undefined,
        procreateMix: params.dynamicsMix,
        smudgeAmount: brush.smudgeAmount,
        mixLen: brush.bruMixLen,
        mixWater: brush.bruMixWater,
        mixLight: brush.bruMixLight,
        mixTaper: brush.bruMixTaper,
        f109: brush._bruF109,
        f87Raw: brush._bruF87Raw ? bytesToB64(brush._bruF87Raw) : undefined,
        f31Field: !!brush._bruF31Field,
        /* 【第232轮·field-matrix D 表】未知字段原样透传（base64 数组）：
           楠.bru 59 支实测单支未知字段总量最大 ~200B，4KB/支安全阀几乎不会触发；
           超限跳过并在 makeProcreateBrushset 里告警，防 brushset 体积失控。 */
        rawFields: (function () {
          const arr = brush._rawUnknown;
          if (!arr || !arr.length) return undefined;
          let total = 0;
          for (const u of arr) total += u && u.length ? u.length : 0;
          if (total > 4096) { brush._rawUnknownSkipped = total; return undefined; }
          return arr.map(bytesToB64);
        })(),
        /* 【第232轮】taperOpacity 必须和 taperSize 一起往返：archiveParams 对 taperOn=false 的笔刷
           一律写 taperOpacity:0，不存源值的话读回就是 0，补上 f78 反而会把 1 写成 0。 */
        taperOpacity: brush.taperOpacity,
        /* 【第233轮】审计三连：容器协议版本、中空色、旧跟随方向位——brushset 没有承载位 */
        protoVer: brush.bruProtoVer, hollowColor: brush.hollowColor, legacyDirection: brush.bruLegacyDirection,
        /* 【第238轮】f7 笔尖 id：App 的内置笔尖查找按源 id 来，重编码 Shape 的 md5 它认不出，
           查不到就回退实心方块（verify235 plain 组真机实锤）。源名与「是否内置名」必须一起带过去。 */
        oldTexId: brush.oldTexId, tipFromBuiltin: brush._tipFromBuiltin,
        /* 【第297轮（作者：Lead）】brushset 往返保真的四个缺口（第296轮真机 C 组实测）：
           ① 源 BRU 的字段存在性（fieldSet/subFieldSet）——不带过去，转回时 f29/f32/f33/f35 等
              会被按默认值凭空写出，App 里「亮度 51 / 对比度 100」把纹理明暗差压平；
           ② 副笔的纹理资源 id（f6）——Procreate 的 Sub01 没有纹理位，不带过去 f121 里就没有 f6，
              副笔那层在画世界里没有纹理（DB texPath 被清空）；
           ③ 副笔的原生小宽度（f9）——不带过去会按 sizePx×minSizeRatio 重算，放大 5~17 倍。 */
        fieldSet: brush._bruExportFieldSet,
        subFieldSet: brush._bruExportSubFieldSet,
        subTexId: keepBruGrainBackup && brush.dualBrush && brush.dualBrush.texAssetId ? String(brush.dualBrush.texAssetId) : undefined,
        subNativeSmallWidth: (function () {
          const d = brush.dualBrush;
          if (!d) return undefined;
          const v = Number(d._bruNativeSmallWidth);
          return Number.isFinite(v) && v >= 0 && v <= 5000 ? v : undefined;
        })(),
        /* 源记录尾部的内嵌图张数：1 = 只有副笔尖，2 = 副笔尖 + 副笔纹理。
           转回 BRU 时只在**源确实是两张**的情况下补第二张（否则等于凭空造一张图，字节面就不忠实了）。 */
        subEmbeddedCount: Array.isArray(brush.embeddedTips)
          ? (keepBruGrainBackup ? brush.embeddedTips.length : brush.embeddedTips.filter(t => t && !t.isSubGrain).length)
          : undefined,
        subOldTexId: brush.dualBrush && brush.dualBrush.oldTexId ? String(brush.dualBrush.oldTexId) : undefined,
        subBuiltinTipRef: brush.dualBrush && (brush.dualBrush._bruBuiltinTipRef || brush.dualBrush.bruBuiltinTipRef || (/^ps\d+$/i.test(brush.dualBrush.oldTexId || '') ? brush.dualBrush.oldTexId : undefined)),
        subHasGrainPng: keepBruGrainBackup && Array.isArray(brush.embeddedTips) && (brush.embeddedTips.length >= 2 || (brush.embeddedTips.length === 1 && !!(brush.embeddedTips[0] && brush.embeddedTips[0].isSubGrain))) ? true : undefined,
        subTipRaw: (function () {
          const st = Array.isArray(brush.embeddedTips) ? brush.embeddedTips.find(function (t) { return t && !t.isSubGrain; }) : null;
          return st && st.raw && st.raw.length <= 262144 ? bytesToB64(st.raw) : undefined;
        })(),
        rgbOpacityLightShape: brush.bruShapeRgbOpacity ? true : undefined,
        tipRaw: (function (t, raw) {
          if (!raw || !raw.length || raw.length > 1048576 || !t || !t.rgba) return undefined;
          let hasRgb = false;
          for (let i = 0; i < t.rgba.length; i += 4) {
            if (t.rgba[i + 3] > 0 && (t.rgba[i] < 255 || t.rgba[i + 1] < 255 || t.rgba[i + 2] < 255)) { hasRgb = true; break; }
          }
          return hasRgb ? bytesToB64(raw) : undefined;
        })(brush.tip, brush._rawTipPng),
        tipShapeHash: (brush._rawTipPng && shapeBytes) ? util.md5(shapeBytes) : undefined,
        _bruHollowAlpha: brush._bruHollowAlpha,
        wetStrengthField: !!brush._bruWetStrengthField,
        wetEdgesAmount: brush.wetEdgesAmount,
        f135: brush._bruF135,
        f136: brush._bruF136,
        subF135: brush.dualBrush && Number.isFinite(brush.dualBrush._bruF135) ? brush.dualBrush._bruF135 : undefined,
        subF136: brush.dualBrush && Number.isFinite(brush.dualBrush._bruF136) ? brush.dualBrush._bruF136 : undefined,
        /* 【第251轮】f97 渲染数量：brushset 没有承载位，回程取默认 1。
           App 里 2 = 同一笔分两次落墨（更柔、更有层次），1 = 一次全量落墨（更实更深）。
           珠宝装饰套 31/79 支是 2，丢了就会被看成「转换后颜色偏深」。 */
        renderCount: brush.renderCount,
        /* 【第251轮】颜色动态开关：源里 colorDyn=true 但 hue/sat/val 全 0 的笔刷（「金属亮片04」）
           在回程会被 `hueDyn > 0.001 || …` 反推成 false，必须把开关本身带过去。 */
        // Earlier archives stored active HSV only as raw BRU bytes. Their
        // native zeroes cannot distinguish a deliberate clear from omission.
        mappedPressureHSV: true,
        colorDynamicsOn: brush.colorDynamicsOn
      });
    }
    if (brush.source === 'procreate' && opts.pressure === undefined && Number.isFinite(brush._bruPcProjectedSizeFloor) &&
        brush.minSizeRatio === brush._rawNormalized?.minSizeRatio &&
        Number.isFinite(params.dynamicsPressureSize) && params.dynamicsPressureSize >= 0 && params.dynamicsPressureSize < 1 &&
        params.dynamicsPressureSize === brush._params?.dynamicsPressureSize) {
      // Only the currently serialized size fields are safe to copy into a
      // rebuilt Procreate archive. Don't resurrect old BRU tips or textures.
      const range = nativeSizeRange(params), full = nativeSizeDiameter(range, 1);
      if (full > 0 && !changedBridgeNumber(256 * range.low / full, brush._bruPcProjectedSizeFloor)) {
        params.brushConvBruExtra = JSON.stringify({
          sizeGainProjected:true, sizeInfluence:params.dynamicsPressureSize * 100,
          nativeMinSizeRatio:brush._bruPcProjectedSizeFloor, sizePx:brush.sizePx,
          nativeSmallWidth:opts.sizeScale === undefined || opts.sizeScale === 1 ? brush._bruNativeSmallWidth : undefined,
          procreateSize:{paintSize:params.paintSize, minSize:params.minSize, maxSize:params.maxSize,
            dynamicsPressureSize:params.dynamicsPressureSize, plotSpacing:params.plotSpacing}
        });
      }
    }
    /* 【第228轮】烘焙回退（`bruIndependentTexture` 对自定义纹理返回 null）之后 hasTexture 已变 false，
       原条件会让 BRU 的纹理参数整组丢失，读回时 brightness 只能取 Procreate 的 0.45 → 往返 -6 变 45。
       源是 BRU 且带任一纹理参数时就存，和设备侧是否还能保留独立纹理层无关。 */
    if (brush.source === 'bru' && !brush._carriedProcreateGrain && (brush.hasTexture || brush._bruGrainInTip || brush.textureBrightness !== undefined ||
        brush.textureContrast !== undefined || brush.textureScale !== undefined || brush.textureDepth !== undefined)) {
      /* 【第231轮】纹理语义存档：
         · depth/hasTex 用烘焙前原值（_bruTexOrig），f123 往返才能回到源值；
         · texId 带回源 f6（画世界私有材质 UUID，不能被 md5 改写）；
         · texRaw 带回源纹理原始字节（base64）：f6=UUID 时像素 md5 必须与 UUID 自洽
           （bru.js parse 与 App 端都按这个口径），重编码的 Grain PNG 对不上。 */
      const texOrig = brush._bruTexOrig || null;
      const signedContrast = brush.hasTexture && !opts.noTextureBake && typeof brush._bruContrastAbsent === 'boolean';
      params.brushConvBruTex = JSON.stringify({
        scale: brush.textureScale, bright: brush.textureBrightness, contrast: brush.textureContrast,
        procreateScale: params.textureScale, procreateDepth: params.grainDepth,
        procreateContrast: signedContrast ? params.textureContrast : undefined,
        contrastAbsent: signedContrast && brush._bruContrastAbsent ? true : undefined,
        inverted: !!brush.textureInverted,
        procreateInverted: params.textureInverted,
        depth: (texOrig && Number.isFinite(texOrig.textureDepth)) ? texOrig.textureDepth : brush.textureDepth,
        depthJitter: brush.grainDepthJitter,
        blend: brush.bruTextureBlendMode,
        perTip: !!brush.bruTexturePerTip,
        hasTex: keepBruGrainBackup && !!(texOrig ? texOrig.hasTexture : brush.hasTexture),
        missingSwitch: keepBruGrainBackup && brush._bruMissingSwitch || undefined,
        texId: keepBruGrainBackup ? brush.texAssetId || undefined : undefined,
        texRaw: (keepBruGrainBackup && brush._rawBruTexture && brush._rawBruTexture.length && /^[0-9a-f]{32}$/i.test(String(brush.texAssetId || '')))
          ? bytesToB64(brush._rawBruTexture) : undefined,
        /* 【第232轮】Grain 像素来自内置纹理库（textureGray 第四级、ptN 引用）时打标记：
           Grain.png 的重编码会破坏逐像素指纹（Good铅笔 pt33 实测），但 ptN 真值在 App
           内置库里，BRU 往返可以直接沿用源 f6 引用。指纹（灰度 md5，与重建侧
           plainForNative 同口径取非反相灰度）用于校验 Grain 未被改动。 */
        grainBuiltin: !keepBruGrainBackup ? undefined : (function () {
          try {
            const t = plainGrainGray(brush);
            return !!(t && t.builtinTexture);
          } catch (e) { return false; }
        })(),
        grainBuiltinFp: !keepBruGrainBackup ? undefined : (function () {
          try {
            const t = plainGrainGray(brush);
            return t && t.gray ? util.md5(new Uint8Array(t.gray)) : undefined;
          } catch (e) { return undefined; }
        })()
      });
    }
    return bplist.writeKeyedArchive(params, 'SilicaBrush', ['SilicaBrush', 'ValkyrieBrush', 'NSObject']);
  }

  function validatedNativeParams(rawBytes) {
    if (!rawBytes || rawBytes.length < 40) return null;
    try {
      const p = plist.unarchive(rawBytes);
      if (!p || typeof p !== 'object') return null;
      if (p.__class && p.__class !== 'SilicaBrush') return null;
      if (typeof p.maxSize !== 'number' || typeof p.paintSize !== 'number') return null;
      if (!p.dynamicsPressureOpacityCurve || typeof p.dynamicsPressureOpacityCurve !== 'object') return null;
      return p;
    } catch (e) {
      return null;
    }
  }

  function isValidNativeArchive(rawBytes) {
    return !!validatedNativeParams(rawBytes);
  }

  // Existing SilicaBrush archives may carry a legacy scale below the
  // current slider minimum. Only keep the parsed and unedited source value
  // when retaining the original archive; a rebuilt or changed value is new.
  function keepsLegacyTextureScale(brush, opts, min) {
    if (brush.source !== 'procreate' || brush._bruTexParams || brush._bruExtra ||
        opts?.fidelity === false || opts?.forceRebuild ||
        !(brush.textureScale >= 0 && brush.textureScale < min) ||
        brush._rawNormalized?.textureScale !== brush.textureScale) return false;
    const raw = validatedNativeParams(brush._rawArchive);
    return !!raw && raw.textureScale === brush.textureScale;
  }

  function unchanged(brush,opts) {
    opts=opts||{};
    function imageKept(bytes) { return !bytes || nativeGrayPng(readPngHeader(bytes)); }
    if (opts.fidelity === false || opts.forceRebuild) return false;
    const raw = validatedNativeParams(brush._rawArchive);
    return !!raw && !(opts.pressure === false && brush.source === 'procreate' && nativePencilOff(raw)) &&
      !(opts.noTextureBake === true && (brush._rawGrain?.length || nativeGrainOff(raw))) &&
      !brush.resolvedShapePath && !brush.shapeFromLibrary && !brush.grainFromLibrary &&
      imageKept(brush._rawShape) && imageKept(brush._rawGrain) &&
      (!brush.dualSubBrush || unchanged(brush.dualSubBrush, opts)) &&
      brush._rawBrushState===util.brushFingerprint(brush) &&
      brush._rawGrainState===util.brushFingerprint({tip:brush._grainRgba});
  }

  const nativeFields={wetEdgesAccumulation:'dynamicsWetAccumulation',burntEdgesAmount:'burntEdgesAmount',
    dynamicsLoad:'dynamicsLoad',dynamicsGlazedFlow:'dynamicsGlazedFlow',dynamicsMix:'dynamicsMix',
    dynamicsMixSoftening:'dynamicsMixSoftening',dynamicsBlur:'dynamicsBlur',dynamicsWetnessJitter:'dynamicsWetnessJitter',
    textureMovement:'textureMovement',textureOffsetJitter:'textureOffsetJitter',blendMode:'blendMode',
    roundnessDynamics:'dynamicsPressureShapeRoundness',
    alphaThreshold:'alphaThreshold', alphaThresholdAmount:'alphaThresholdAmount',
    dynamicsJitterDarkness:'dynamicsJitterDarkness',
    dynamicsJitterStrokeHue:'dynamicsJitterStrokeHue',
    dynamicsJitterStrokeSaturation:'dynamicsJitterStrokeSaturation',
    dynamicsJitterStrokeLightness:'dynamicsJitterStrokeLightness',
    dynamicsJitterStrokeDarkness:'dynamicsJitterStrokeDarkness',
    jitterSecondary:'jitterSecondary',
    jitterStrokeSecondary:'jitterStrokeSecondary'};
  function patchArchive(brush, opts, extraChanges, preservedSizeRange) {
    const before=brush._rawNormalized||{},params=archiveParams(brush,opts),changes={};
    const mapping={sizePx:['paintSize'],spacingPct:['plotSpacing'],name:['name'],opacity:['maxOpacity','paintOpacity'],
      minSizeRatio:['minSize'],minOpacityRatio:['minOpacity'],angle:['shapeAngle'],roundness:['shapeRoundness'],
      dynamicsControlAngle:['shapeRotation','shapeAzimuth'],bruRotationMode:['shapeRotation','shapeAzimuth'],
      pressure:['dynamicsPressureSize'],pressureSize:['dynamicsPressureSize'],pressureOpacity:['dynamicsPressureOpacity'],
      scatterOn:['plotJitter','plotJitterLongitudinal'],scatterPct:['plotJitter','plotJitterLongitudinal'],
      scatterBothAxes:['plotJitterLongitudinal'],scatterCount:['shapeCount'],
      angleJitterDeg:['shapeScatter'],procreateRotationScatterPct:['shapeScatter'],
      countJitterPct:['shapeCountJitter'],spacingJitterPct:['plotSpacingJitter'],falloffPct:['dynamicsFalloff'],
      flipXJitter:['shapeFlipXJitter'],flipYJitter:['shapeFlipYJitter'],smoothingStrength:['plotSmoothing'],
      sizeJitterPct:['dynamicsJitterSize'],opacityJitterPct:['dynamicsJitterOpacity'],
      roundnessJitterPct:['jitterShapeRoundness'],minRoundnessRatio:['dynamicsPressureShapeRoundnessMinimum'],
      tiltSizeDyn:['dynamicsTiltSize'],tiltOpacityDyn:['dynamicsTiltOpacity'],
      tiltAngleDyn:['dynamicsTiltAngle'],tiltRoundnessDyn:['dynamicsTiltShapeRoundness'],speedSizeDyn:['dynamicsSpeedSize'],
      speedOpacityDyn:['dynamicsSpeedOpacity'],hasTexture:['grainDepth'],textureDepth:['grainDepth'],textureScale:['textureScale'],
      grainDepthMinimum:['grainDepthMinimum'],grainDepthJitter:['grainDepthJitter'],
      textureBrightness:['textureBrightness'],textureContrast:['textureContrast'],textureRotation:['textureRotation'],
      grainRotationFollow:['textureRotation'],
      textureInverted:['textureInverted'],grainBlendMode:['grainBlendMode'],dualBlendMode:['dualBlendMode'],
      taperOn:['taperSize','taperOpacity','taperStartLength','taperEndLength','pencilTaperSize','pencilTaperOpacity','pencilTaperStartLength','pencilTaperEndLength'],taperSize:['taperSize'],taperOpacity:['taperOpacity'],
      taperStartLength:['taperStartLength'],taperEndLength:['taperEndLength'],
      wetEdgesOn:['wetEdgesAmount'],wetEdgesAmount:['wetEdgesAmount'],smudgeOn:['smudgeSize','smudgeOpacity'],
      smudgeAmount:['smudgeSize','smudgeOpacity'],smudgeSize:['smudgeSize'],smudgeOpacity:['smudgeOpacity'],
      procreateSmudgeAccumulation:['dynamicsSmudgeAccumulation'],
      colorJitterFgBg:['jitterSecondary','jitterStrokeSecondary'],
      colorPerTip:['dynamicsJitterHue','dynamicsJitterSaturation','dynamicsJitterLightness','dynamicsJitterStrokeHue','dynamicsJitterStrokeSaturation','dynamicsJitterStrokeLightness','jitterSecondary','jitterStrokeSecondary'],
      colorJitterHue:['dynamicsJitterHue','dynamicsJitterStrokeHue'],colorJitterSat:['dynamicsJitterSaturation','dynamicsJitterStrokeSaturation'],
      colorJitterVal:['dynamicsJitterLightness','dynamicsJitterStrokeLightness']};
    if ('brushConvBruColor' in params) mapping.bruColor = ['brushConvBruColor'];
    if ('brushConvBruHollowColor' in params) mapping.hollowColor = ['brushConvBruHollowColor'];
    Object.keys(nativeFields).forEach(key=>{mapping[key]=[nativeFields[key]];});
    Object.keys(mapping).forEach(function(key){if(brush[key]!==before[key])mapping[key].forEach(k=>{changes[k]=params[k];});});
    if (editedNativeGlazedFlow(brush) !== undefined) changes.dynamicsGlazedFlow = params.dynamicsGlazedFlow;
    if (brush.smoothingStrength !== before.smoothingStrength) {
      changes.plotMovingAverageStabilization = 0;
      changes.plotFFTSmoothingAmount = 0;
    }
    if (brush.colorDynamicsOn !== before.colorDynamicsOn && brush.colorDynamicsOn === false) {
      NATIVE_COLOR_DYNAMICS.forEach(k => { changes[k] = 0; });
    }
    if(changes.shapeAngle!==undefined)changes.shapeAngle-=orientationDegrees(plist.unarchive(brush._rawArchive))*Math.PI/180;
    // Native slider and bounds are coupled. Never patch normalized slider units
    // with pixels / 400 while leaving bounds from the source archive behind.
    if(changes.paintSize!==undefined || changes.minSize!==undefined || preservedSizeRange){
      Object.assign(changes,sizeArchiveParams(brush));
      changes.shapeRoundness=params.shapeRoundness;
      if (preservedSizeRange) {
        const source = nativeSizeRange(preservedSizeRange);
        const maxSize = brush.maxSizePx === before.maxSizePx ? preservedSizeRange.maxSize : brush.maxSizePx / 256;
        const high = nativeSizeRange(Object.assign({},preservedSizeRange,{maxSize})).high;
        const active = Math.min(high, brush.sizePx / 256);
        // The native pressure strength already contributes to the diameter at
        // light pressure. Scale the original lower bound with the active size.
        const low = Math.min(active, source.low * active / (nativeSizeDiameter(source,1) / 256));
        const slider = high > low ? (active-low)/(high-low) : 1;
        Object.assign(changes,{minSize:low,maxSize,paintSize:slider,
          shapeRoundness:roundnessArchiveParam(brush,{low,high,slider})});
      } else {
        const rawSrc = plist.unarchive(brush._rawArchive) || {};
        const effPress = changes.dynamicsPressureSize !== undefined
          ? Math.max(0, Math.min(1, Number(changes.dynamicsPressureSize) || 0))
          : Math.max(0, Math.min(1, toRatio(rawSrc.dynamicsPressureSize, 0)));
        if (effPress > 0.05 && effPress < 0.999999) {
          const targetRatio = Math.max(0, Math.min(1, brush.minSizeRatio === undefined ? 0.05 : brush.minSizeRatio));
          const high = changes.maxSize;
          const active = changes.minSize + (high - changes.minSize) * changes.paintSize;
          if (targetRatio >= 1 - effPress - 1e-6) {
            const rawLowRatio = Math.max(0, Math.min(1, (targetRatio - (1 - effPress)) / effPress));
            const low = active * rawLowRatio;
            changes.minSize = low;
            changes.paintSize = high > low ? Math.max(0, Math.min(1, (active - low) / (high - low))) : 1;
          } else {
            changes.dynamicsPressureSize = 1;
          }
          changes.shapeRoundness = roundnessArchiveParam(brush, { low: changes.minSize, high: high, slider: changes.paintSize });
        }
      }
    } else if(changes.shapeRoundness!==undefined) {
      changes.shapeRoundness=roundnessArchiveParam(brush,nativeSizeRange(plist.unarchive(brush._rawArchive)));
    }
    if (changes.plotSpacing !== undefined && changes.paintSize === undefined &&
        changes.maxSize === undefined && changes.minSize === undefined &&
        changes.shapeRoundness === undefined && !preservedSizeRange) {
      const geometry = nativeSpacingGeometry(brush, opts, changes.plotSpacing);
      if (geometry) for (const [key,value] of Object.entries(geometry.values)) {
        if (value !== geometry.native[key]) changes[key] = value;
      }
    }
    if(changes.maxOpacity!==undefined || changes.minOpacity!==undefined) {
      Object.assign(changes,{paintOpacity:params.paintOpacity,maxOpacity:params.maxOpacity,minOpacity:params.minOpacity});
    }
    if(extraChanges)Object.assign(changes,extraChanges);
    const omitRootKeys = [];
    if (opts.pressure === false && brush.source === 'procreate') {
      const native = plist.unarchive(brush._rawArchive);
      nativePencilOff(native, changes);
      omitRootKeys.push(...jitterPencilCurves(native));
    }
    /* 【第302轮（作者：Claude）R302-01】改了旧混合字段就同步新字段；源档案没有的新字段（version 2）不凭空加。 */
    const twinChanged=BLEND_TWINS.filter(t=>changes[t.legacy[0]]!==undefined);
    if(twinChanged.length){
      const raw=plist.unarchive(brush._rawArchive)||{},has=k=>Object.prototype.hasOwnProperty.call(raw,k),sub={};
      twinChanged.forEach(t=>{sub[t.legacy[0]]=changes[t.legacy[0]];});
      syncBlendTwins(sub,brush._procreateBlendExt,has);
      Object.assign(changes,sub);
    }
    return bplist.patchKeyedArchive(brush._rawArchive,changes,omitRootKeys);
  }


  function secondaryBrush(brush) {
    const sub = brush.dualSubBrush || {};
    const info = brush.dualBrush || {};
    // For a BRU the parent aliases were captured from the original child.
    // That snapshot still belongs to the parent after replacing its child.
    const before = (brush.source === 'bru' && info._rawState) || sub._rawNormalized;
    // Parsed dualBrush aliases are snapshots of the secondary. Do not let an
    // unchanged snapshot erase a later edit of the actual secondary brush.
    // Explicitly changed aliases still take priority, as for imported ABR data.
    function value(alias,key,fallback) {
      if (before && sub[key] !== undefined && sub[key] !== before[key] && info[alias] === before[key]) return sub[key];
      return info[alias] === undefined ? (sub[key] === undefined ? fallback : sub[key]) : info[alias];
    }
    function nameValue() {
      // ABR 双笔副刷缺 `Nm  ` 时解析结果是空串（不是 undefined），
      // 直接用 value() 会把旧的「<主刷名> 2」回退链跳掉（#270）。
      // 规则：显式改过的二次解析名 > 非空快照名 > 非空二次解析名 > 主刷名 + " 2"。
      const fromInfo = info.name;
      const fromSub = sub.name;
      const nonEmpty = function (v) { return v !== undefined && v !== null && String(v).trim() !== ''; };
      if (before && fromSub !== undefined && fromSub !== before.name && fromInfo === before.name && nonEmpty(fromSub)) return fromSub;
      if (nonEmpty(fromInfo)) return fromInfo;
      if (nonEmpty(fromSub)) return fromSub;
      return brush.name + ' 2';
    }
    return Object.assign({}, info, sub, {
      name: nameValue(),
      // The parent dualTip can be a cross-format round fallback or an older
      // snapshot. Until explicitly replaced, prefer the actual native child.
      tip: sub._rawArchive && brush._rawDualTipState===util.brushFingerprint({tip:brush.dualTip}) ? sub.tip : brush.dualTip,
      sizePx: value('diameter','sizePx',brush.sizePx || 100),
      spacingPct: value('spacing','spacingPct',25),
      scatterOn: info.useScatter === undefined ? !!(sub.scatterOn ?? info.scatterOn) : !!value('useScatter','scatterOn'),
      scatterCount: info.count === undefined ? (sub.scatterCount || info.scatterCount || 1) : value('count','scatterCount'),
      scatterBothAxes: info.bothAxes === undefined ? !!(sub.scatterBothAxes || info.scatterBothAxes) : !!value('bothAxes','scatterBothAxes'),
      scatterPct: value('scatterPct','scatterPct',undefined),
      dualOn: false, dualTip: undefined, dualSubBrush: undefined,
      _rawArchive: sub._rawArchive || brush._rawSubArchive,
      _rawShape: sub._rawShape || brush._rawSubShape,
      _rawGrain: sub._rawGrain || brush._rawSubGrain
    });
  }

  function writeBrush(brush, opts, secondary = false) {
    return zip.write(brushEntries(brush, opts, secondary));
  }

  // Do not zip, unzip and zip again just to put a .brush inside a set or
  // Sub01. Snapshot these small, known member lists before yielding: raw
  // archives can alias editable input. Keep the checked ZIP round-trip for
  // unusual/native extras, large entries and nonstandard byte containers.
  function snapshotBrushEntries(brush, opts, secondary, resetSource) {
    const entries = brushEntries(brush, opts, secondary, resetSource);
    if (entries.length > 10 || entries.some(e =>
        !(e.data instanceof Uint8Array) || e.data.length > 64 * 1024 * 1024 ||
        !/^(?:Sub01\/)?(?:Brush\.archive|Shape\.png|Grain\.png|QuickLook\/Thumbnail\.png|\.empty)$/.test(e.name))) {
      return zip.read(zip.write(entries)).map(e => ({ name:e.name, data:e.data() }));
    }
    return entries.map(e => ({ name:e.name, data:new Uint8Array(e.data) }));
  }

  // Reset is an authored snapshot, not a duplicate live brush. Keep the
  // exact native tree for an untouched same-format export. Refuse incomplete,
  // unknown or ambiguous trees instead of manufacturing a reset point.
  function nativeResetEntries(brush, opts) {
    const members = (brush._rawEntries || []).filter(e => e.name.startsWith('Reset/'));
    if (!members.length || members.length > 48 || brush.source !== 'procreate' ||
        opts.noTextureBake || opts.pressure !== undefined || opts.spacingOverride > 0 ||
        (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
        (brush._params && Object.keys(brush._params).some(key => /^brushConv/i.test(key))) ||
        !unchanged(brush, opts)) return [];
    const allowed = /^Reset\/(?:Sub01\/(?:Reset\/)?)?(?:\.empty|Brush\.archive|Shape\.png|Grain\.png|QuickLook\/(?:\.empty|Thumbnail\.png)|AuthorPicture\/(?:\.empty|AuthorPicture\.png)|Signature\/(?:\.empty|SignaturePicture\.png))$/;
    const seen = new Set();
    let total = 0;
    for (const {name, data} of members) {
      if (!allowed.test(name) || seen.has(name) || !(data instanceof Uint8Array)) return [];
      seen.add(name);
      if ((total += data.length) > 64 * 1024 * 1024) return [];
      if (name.endsWith('/.empty')) {
        if (data.length) return [];
      } else if (name.endsWith('/Brush.archive')) {
        if (data.length > 1024 * 1024 || !isValidNativeArchive(data)) return [];
      } else {
        const pngInfo = readPngHeader(data);
        if (!pngInfo || !pngInfo.width || !pngInfo.height ||
            util.ascii(data, data.length - 8, 4) !== 'IEND') return [];
        if (/\/(?:Shape|Grain)\.png$/.test(name) && opts.maxTipSize > 0 &&
            Math.max(pngInfo.width, pngInfo.height) > opts.maxTipSize) return [];
      }
    }
    if (!seen.has('Reset/Brush.archive') ||
        (members.some(e => e.name.startsWith('Reset/Sub01/')) && !seen.has('Reset/Sub01/Brush.archive')) ||
        (members.some(e => e.name.startsWith('Reset/Sub01/Reset/')) && !seen.has('Reset/Sub01/Reset/Brush.archive'))) return [];
    return members;
  }

  function brushEntries(brush, opts, secondary = false, resetSource) {
    opts = opts || {};
    // Fresh/rebuilt archives must agree with the resources actually included.
    // Native raw archives retain their existing resource/parameter semantics,
    // unless the raw archive is a broken legacy converter artifact.
    const native = opts.fidelity !== false && !opts.forceRebuild ? validatedNativeParams(brush._rawArchive) : null;
    const rawPath = !!native;
    const grainDisabled = opts.noTextureBake === true && brush.source === 'procreate';
    /* 【第231轮】_bruGrainInTip（逐笔尖纹理已烘进 Shape 的 BRU 源）也要写 Grain.png：
       Procreate 侧 archive 的纹理开关是关的不会重复施加，但 brushset 里必须留有纹理像素，
       BRU 往返才能还原独立纹理层（否则 楠.bru 26 支程序化笔尖的纹理在 brushset 里彻底丢失）。 */
    const grain = !rawPath && (brush.hasTexture || brush._bruGrainInTip || brush._carriedProcreateGrain) && !opts.noTextureBake ? grainPng(brush) : null;
    // Report the layer actually serialized, before a missing image turns off
    // its depth. Rechecking the source later misses Sub01 and raw PNGs.
    if (!rawPath && !opts.noTextureBake && brush.hasTexture && typeof opts._onGrainWrite === 'function')
      opts._onGrainWrite(brush, !!grain, secondary);
    if (!rawPath && brush.hasTexture && !grain) {
      // The original BRU may have an enabled switch with no asset at all.
      // Keep that fact separate from Procreate's actual (empty) grain.
      const fields = brush._bruExportFieldSet;
      const missingSwitch = brush.source === 'bru' && !opts.noTextureBake && opts.grainBake !== false &&
        !brush.texAssetId && !brush._rawBruTexture?.length && fields?.includes(28) &&
        !fields.includes(6) && !fields.includes(123);
      brush = {...brush, hasTexture:false, textureDepth:0, _bruMissingSwitch:!!missingSwitch};
    }
    function subBrush(){const b=secondaryBrush(brush);
      const nativeSub=brush.dualSubBrush, info=brush.dualBrush || {};
      if (nativeSub && (opts._keepLibraryReferences || nativeSub._dualBridgeOriginalName) && nativeSub._rawNormalized && nativeSub._rawNormalized.name === '' &&
          nativeSub.name === '' && (!info.name || info.name === '')) b.name = '';
      if(opts.spacingOverride>0)b.spacingPct=opts.spacingOverride;
      if(opts.pressure!==undefined){b.pressureSize=!!opts.pressure;b.pressureOpacity=opts.pressure===false?false:!!b.pressureOpacity;b.pressure=b.pressureSize||b.pressureOpacity;}
      return b;}
    // 还原优先：源就是 Procreate 且没有改过参数时，原样复用 archive/Shape/Grain
    if (rawPath) {
      const entries = (brush._rawEntries||[]).filter(e=>!['Brush.archive','Shape.png','Grain.png','QuickLook/Thumbnail.png'].includes(e.name)&&!e.name.startsWith('Sub01/')&&!e.name.startsWith('Reset/'));
      entries.push(...nativeResetEntries(resetSource || brush, opts));
      const samePixels=brush._rawTipState===util.brushFingerprint({tip:brush.tip});
      const sameTip=samePixels && !brush.flipX && !brush.flipY;
      const rawShape=brush._rawShape&&brush._rawShape.length?brush._rawShape:null;
      const keepRawShape=sameTip&&rawShape;
      const preserveLibraryShape=!!(opts._keepLibraryReferences && sameTip && !rawShape && brush.shapeFromLibrary && brush.bundledShapePath && brush.bundledShapePath !== '$null' && !!brush.shapeInverted === !!(brush._rawNormalized||{}).shapeInverted);
      const preserveLibraryGrain=!!(opts._keepLibraryReferences && !brush._rawGrain && brush.grainFromLibrary && brush.bundledGrainPath && brush.bundledGrainPath !== '$null' && brush._rawGrainState===util.brushFingerprint({tip:brush._grainRgba}) && ['textureDepth','textureScale','textureBrightness','textureContrast','textureInverted','textureRotation','hasTexture'].every(k=>brush[k] === (brush._rawNormalized||{})[k]));
      const normalizedShape=keepRawShape ? normalizeRawShape(brush._rawShape,opts.maxTipSize||2048,brush.shapeInverted) : null;
      // 重生成 Shape.png 时像素已烘焙反转，archive 必须关掉以免二次反相；
      // 像素没变、只切换标志时则尊重新值，并继续复用原 Shape.png。
      let archiveChanges=null;
      /* 【第280轮】`shapeFromLibrary`（像素来自素材库、没有 _rawShape 字节）也要按「重新生成 Shape」处理：
         tip 里的像素已经把源反转烘进去了，archive 必须把 shapeInverted 关掉，否则二次反相。
         以前这条路靠 `sourceShapePng` 现编一份 _rawShape 才走得到，跳过编解码优化后要显式补上。 */
      if(!preserveLibraryShape&&!keepRawShape&&((!sameTip&&brush.tip)||(!rawShape&&(!brush.bundledShapePath||brush.shapeFromLibrary))))archiveChanges={shapeInverted:false};
      else if(keepRawShape&&!!brush.shapeInverted!==!!(brush._rawNormalized||{}).shapeInverted)
        archiveChanges={shapeInverted:!!brush.shapeInverted};
      if(normalizedShape && normalizedShape.inverted!==!!brush.shapeInverted)archiveChanges={shapeInverted:normalizedShape.inverted};
      const recoveredGrain = brush.grainFromLibrary && brush._grainRgba;
      if(brush._rawGrain&&brush._rawGrain.length===0&&!recoveredGrain)archiveChanges=Object.assign({},archiveChanges,{grainDepth:0});
      if (grainDisabled && nativeGrainOff(native)) {
        archiveChanges = archiveChanges || {};
        nativeGrainOff(native, archiveChanges);
      }
      entries.push({name:'Brush.archive',data:brush._nativeArchiveRestore || patchArchive(brush,opts,archiveChanges)});
      if(keepRawShape)entries.push({name:'Shape.png',data:normalizedShape.bytes});
      else if(!preserveLibraryShape && ((!sameTip && brush.tip) || (!rawShape && (!brush.bundledShapePath || brush.shapeFromLibrary)))){
        let rebuilt=tipRGBA(brush,opts);
        // The decoded pixels include the original inversion. If only scalar
        // edits changed it, apply that delta before freezing it into Shape.
        if(samePixels && !!brush.shapeInverted!==!!(brush._rawNormalized||{}).shapeInverted){
          // Decode the original luminance and alpha together: complementing
          // normalized coverage would fill originally transparent pixels.
          const decoded=brush._rawShape && decodeShape({data:function(){return brush._rawShape;}},brush.shapeInverted);
          if(decoded)rebuilt=fixedTipFlip(decoded,brush);
        }
        entries.push({name:'Shape.png',data:shapePng(rebuilt,opts.maxTipSize||2048).png});
      }
      const sameGrain=brush._rawGrainState===util.brushFingerprint({tip:brush._grainRgba});
      if(!grainDisabled && sameGrain && !recoveredGrain && brush._rawGrain && brush._rawGrain.length) {
        // Native presets can contain rectangular grains (770 x 514 in Tin's
        // secondary). Editing an unrelated control must not stretch those pixels.
        const grainBytes = brush._dualBridgeOriginalGrain ? brush._rawGrain : normalizeRawGrain(brush._rawGrain, true);
        entries.push({name:'Grain.png',data:grainBytes});
      }
      else if(!grainDisabled && brush.hasTexture && !preserveLibraryGrain){const g=grainPng(brush);if(g)entries.push({name:'Grain.png',data:g});}
      if (brush.hasTexture && !opts.noTextureBake && typeof opts._onGrainWrite === 'function' &&
          brush._bruUnmappedOffsets && entries.some(e => e.name === 'Grain.png'))
        opts._onGrainWrite(brush, true, secondary);
      if (brush.dualOn && brush.dualTip) {
        // Reconstructing the live child fills several normalized aliases.
        // For an untouched pair, validate its reset against the parsed child.
        const child = brush.dualSubBrush;
        const originalChild = child?._rawEntries?.some(e => e.name.startsWith('Reset/')) && unchanged(brush, opts) ? child : undefined;
        snapshotBrushEntries(subBrush(), opts, true, originalChild).forEach(e => entries.push({name:'Sub01/'+e.name, data:e.data}));
      }
      /* 【第188轮】缩略图优先复用源包的，不再因为有笔尖就重画。
         实测源包主笔 Thumbnail 是 327×100 灰度+alpha(ct4)、副笔 1060×324 RGBA(ct6)；
         我们重画成 256×128 RGBA(ct6)，是整包与原生唯一的实质差异。
         缩略图只是 Procreate 笔刷条里的预览，复用原图最安全（Procreate 会按需重算）。 */
      const originalThumb = (brush._rawEntries || []).find(e=>e.name==='QuickLook/Thumbnail.png');
      if (originalThumb) entries.push({name:'QuickLook/Thumbnail.png',data:new Uint8Array(originalThumb.data)});
      else {
        let tipRaw = brush.tip ? tipRGBA(brush,opts) : null;
        if (!tipRaw) tipRaw = roundTip(brush.sizePx || 128);
        entries.push({ name: 'QuickLook/Thumbnail.png', data: thumbPng(tipRaw, { spacingPct: brush.spacingPct, opacity: brush.opacity }) });
      }
      return entries;
    }
    const tip = tipRGBA(brush, opts);
    if (!tip) throw new Error('该笔刷没有笔尖图像，无法写入 Procreate 格式');
    const mask = bruMaskTip(brush, tip);
    const shapeRef = nativeRebuildShapeReference(brush, opts);
    const omitShape = !!shapeRef || brush._carriedProcreateGrain?.noShape;
    const shape = omitShape ? null : shapePng(mask, opts.maxTipSize || 2048);
    const preview = shapeRef && brush._rawEntries?.find(e => e.name === 'QuickLook/Thumbnail.png')?.data;
    const thumb = brush._nativeArchiveRestore && brush._nativeThumbnailRestore ? brush._nativeThumbnailRestore :
      preview && png.isPng(preview) ? new Uint8Array(preview) : thumbPng(mask, { spacingPct: brush.spacingPct, opacity: brush.opacity });
    const archive = buildArchive(brush, opts, shape ? shape.png : null, grain, secondary, shapeRef);
    const entries = [
      { name: 'Brush.archive', data: brush._nativeArchiveRestore || archive },
      { name: 'QuickLook/Thumbnail.png', data: thumb }
    ];
    if (shape) entries.splice(1, 0, { name: 'Shape.png', data: shape.png });
    if (grain) entries.push({ name: 'Grain.png', data: grain });
    if (brush.dualOn && brush.dualTip) {
      snapshotBrushEntries(subBrush(), opts, true).forEach(function (e) {
        entries.push({ name: 'Sub01/' + e.name, data: e.data });
      });
    }
    return entries;
  }

  // The BRU pack needs two physical records for a split dual brush. If both
  // records are selected and the linked Sub01 really restores the same
  // Procreate archive and assets, don't also list the helper as a top-level brush.
  function nativePairCandidates(brushList) {
    const packages = new Map();
    brushList.forEach(function (brush, index) {
      if (brush.source !== 'bru' || !brush.pkgId) return;
      if (!packages.has(brush.pkgId)) packages.set(brush.pkgId, []);
      packages.get(brush.pkgId).push(index);
    });
    const matches = [];
    for (const [id, pair] of packages) {
      if (pair.length !== 2) continue;
      const i = pair.find(index => {
        const b = brushList[index], link = b.bruLinkInfo, child = b.dualSubBrush;
        return b.bruUuid && b.dualOn && b.bruDualRefUuid === id && link && link.enabled &&
          link.primary === b.bruUuid && link.packageId === id && b._nativeArchiveBackup && child;
      });
      if (i === undefined) continue;
      const j = pair[0] === i ? pair[1] : pair[0];
      const main = brushList[i], helper = brushList[j];
      if (!helper.bruUuid || helper.bruUuid === main.bruUuid || helper.dualOn || helper.bruDualRefUuid ||
          !helper._rawState || helper.name !== helper._rawState.name || main.bruLinkInfo.name !== helper.name ||
          !helper._nativeArchiveBackup) continue;
      matches.push([i, j]);
    }
    return matches;
  }

  function nativePairHelpers(brushList, slots) {
    const omitted = new Set();
    const equalBytes = (a, b) => a === b || (!!a && !!b && a.length === b.length && a.every((v, i) => v === b[i]));
    for (const [i, j] of nativePairCandidates(brushList)) {
      const main = brushList[i], helper = brushList[j];
      if (!main._nativeArchiveRestore || !main.dualSubBrush._nativeArchiveRestore || !helper._nativeArchiveRestore) continue;
      const left = new Map(slots[i].entries.filter(e => e.name.startsWith('Sub01/'))
        .map(e => [e.name.slice(6), e.data]));
      const right = new Map(slots[j].entries.map(e => [e.name, e.data]));
      // A regenerated preview is not part of brush behaviour. Every other member,
      // including archive, images and optional resources, must match byte-for-byte.
      left.delete('QuickLook/Thumbnail.png');
      right.delete('QuickLook/Thumbnail.png');
      if (left.has('Brush.archive') && left.size === right.size &&
          [...left].every(([k, v]) => right.has(k) && equalBytes(v, right.get(k)))) omitted.add(j);
    }
    return omitted;
  }

  function collectBrushset(brushList, slots, opts) {
    const omitted = nativePairHelpers(brushList, slots);
    if (omitted.size && typeof opts._onNativePairHelpers === 'function') opts._onNativePairHelpers(omitted.size);
    const files = [], uuids = [];
    slots.forEach(function (slot, i) {
      if (omitted.has(i)) return;
      if (slot.grains) for (const grain of slot.grains) opts._onGrainWrite(...grain);
      if (slot.spacingClamps) for (const warning of slot.spacingClamps) opts._onSpacingClamp(warning);
      uuids.push(slot.uuid);
      for (const entry of slot.entries) files.push({name:slot.uuid + '/' + entry.name, data:entry.data});
    });
    if (!files.length) throw new Error('没有可写入 Procreate 的笔刷（都缺少笔尖图像）');
    const first = brushList.find((_, i) => !omitted.has(i));
    // A .brushset stores one name, not a nested library. Only inherit
    // the leaf when the exported brushes share their entire group path.
    const groupOf = b => Array.isArray(b.groupPath) && b.groupPath.length ? b.groupPath : [b.group];
    const path = groupOf(first), leaf = path[path.length - 1];
    const common = typeof leaf === 'string' && leaf.trim() && brushList.every((b, i) => {
      if (omitted.has(i)) return true;
      const other = groupOf(b);
      return other.length === path.length && path.every((part, j) => part === other[j]);
    });
    const setName = opts.setName || opts.name || (common && leaf) || first._brushsetName || first.name || 'Procreate Brushes';
    // Native archive layout has brushset.plist last.
    files.push({name:'brushset.plist',data:buildBrushsetPlist(setName, uuids)});
    return files;
  }

  function brushsetSlot(brush, opts) {
    // Defer reports until duplicate native helpers have been folded into Sub01.
    const grains = typeof opts._onGrainWrite === 'function' ? [] : null;
    const spacingClamps = typeof opts._onSpacingClamp === 'function' ? [] : null;
    const settings = {...opts};
    if (grains) settings._onGrainWrite = (...args) => grains.push(args);
    if (spacingClamps) settings._onSpacingClamp = message => spacingClamps.push(message);
    return {uuid:proUuid(),grains,spacingClamps,entries:snapshotBrushEntries(brush, settings)};
  }

  function writeBrushset(brushList, opts) {
    opts = opts || {};
    return zip.write(collectBrushset(brushList, brushList.map(b => brushsetSlot(b, opts)), opts));
  }

  /* 逐支写出时保留取消能力；同步与异步共用去重与归档目录逻辑。 */
  async function writeBrushsetAsync(brushList, opts, hooks) {
    opts = opts || {};
    hooks = hooks || {};
    const tick = hooks.yieldTick || function () { return new Promise(function (r) { setTimeout(r, 0); }); };
    const checkAbort = function () {
      if (hooks.shouldAbort && hooks.shouldAbort()) {
        const err = new Error('已取消');
        err.code = 'ABORTED';
        throw err;
      }
    };
    const slots = [];
    for (let i = 0; i < brushList.length; i++) {
      checkAbort();
      await tick();
      checkAbort();
      slots.push(brushsetSlot(brushList[i], opts));
    }
    checkAbort();
    return await zip.writeAsync(collectBrushset(brushList, slots, opts), hooks);
  }

  // Creator-distributed 5.4 directory layout only. Keep the accepted input
  // envelope symmetric: bounded, complete .brush ZIPs and one set per folder.
  // No guessed metadata, empty directory placeholders or flattened paths.
  async function writeFolderLibraryAsync(sets, opts, hooks) {
    const members = [], names = util.createExportNamer(60);
    const budget = { inflated:0, pixels:0 };
    let bytes = 0, skipped = 0;
    const warnings = new Set();
    const pause = async function () {
      await hooks.yieldTick();
      if (hooks.shouldAbort && hooks.shouldAbort()) throw Object.assign(new Error('已取消'), { code:'ABORTED' });
    };
    for (const set of sets) {
      const slots = [];
      for (const brush of set.list) {
        await pause();
        const slot = brushsetSlot(brush, opts);
        // Validate before accumulating the rest of a potentially large set.
        const data = zip.write(slot.entries);
        bytes += data.length;
        if (bytes > 64 * 1024 * 1024) return { fallback:'单库超过 64 MB' };
        if (!readFolderLibraryMember({ data:() => data }, budget))
          return { fallback:'笔尖、参数或图像总量不符合实验库限制' };
        slots.push({ ...slot, data });
      }
      // A genuine linked helper may be omitted only within its own set.
      const omitted = nativePairHelpers(set.list, slots);
      skipped += omitted.size;
      slots.forEach(function (slot, i) {
        if (omitted.has(i)) return;
        if (slot.grains) for (const grain of slot.grains) opts._onGrainWrite(...grain);
        if (slot.spacingClamps) for (const warning of slot.spacingClamps) opts._onSpacingClamp(warning);
        // 内部名称可含斜杠、冒号或重复空格；只有 ZIP 叶子名在这里按文件规则清洗。
        const stem = util.fileBase(set.list[i].name, { fallback:'brush_' + String(i + 1).padStart(3, '0') });
        const safe = stem.startsWith('.') || /^__MACOSX$/i.test(stem) ? '_' + stem : stem;
        const name = names(set.name + '/' + safe, '.brush');
        if (name !== set.name + '/' + set.list[i].name + '.brush') warnings.add('已处理隐藏、不安全或重名的笔刷文件名。');
        members.push({ name, data:slot.data });
      });
    }
    const data = await zip.writeAsync(members, hooks);
    if (!folderLibraryMembers(zip.read(data))) return { fallback:'目录结构不符合实验库读取条件' };
    return { bytes:data, skipped, warnings:[...warnings] };
  }

  function proUuid() {
    const hex = '0123456789ABCDEF';
    const b = util.randomBytes(16);
    /* 【第188轮】必须生成合法的 RFC 4122 UUID v4。
       原来 16 字节纯随机，第 3 段首字符（version）和第 4 段首字符（variant）
       不受约束：实测源 .brushset 的 53 个目录 UUID 里 version 位 100% 是 '4'，
       而我们生成的是 0~F 乱分布（只有约 1/16 碰巧是 4）。
       Procreate 读 brushset 时按 UUID 语义处理这些键值，拿到非法值会崩，
       所以表现为「转出 Procreate 有概率崩溃」。 */
    b[6] = (b[6] & 0x0f) | 0x40;  // version 4
    b[8] = (b[8] & 0x3f) | 0x80;  // variant 10xx
    let s = '';
    for (let i = 0; i < 16; i++) {
      if (i === 4 || i === 6 || i === 8 || i === 10) s += '-';
      s += hex[b[i] >> 4] + hex[b[i] & 15];
    }
    return s;
  }

  const api = { isProcreate, folderLibraryMembers, writeFolderLibraryAsync, parse, parseAsync, writeBrush, writeBrushset, writeBrushsetAsync, buildArchive, shapePng, thumbPng,
    nativePairCandidates, myPaintNonRandomBrightnessKind, bruPencilSizeGain, plotSpacingForBrush, nativePlotJitter, plotJitterForBrush, abrPressureGeometry,
    unchanged, isValidNativeArchive, validatedNativeParams, keepsLegacyTextureScale, nativeGlazedFlowBase, patchArchive, secondaryBrush, attachBundledAssets, previewTip, nativeSizeRange, nativeSizeDiameter, nativePixelValue, dualBlendCodes,
    orientationDegrees, parseCurvePoint, curveAverage, tipFromDecodedImage, decodeShape, grainArchiveScalars, tipAlongSpanRatio, isShadedRgbaBruTip, bruCoverage, bruMaskTip, opaqueLightShape, PROCREATE_CALIB };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { procreate: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
