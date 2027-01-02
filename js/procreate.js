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
  function b64ToBytes(s) {
    if (typeof Buffer !== 'undefined' && Buffer.from) return new Uint8Array(Buffer.from(s, 'base64'));
    const bin = atob(s), out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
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
  //      读取时 scatterPct 保留单侧幅度，系数为 100/√2 ≈ 70.71。PS 的散布滑块表示全宽，导出时按适用条件换算。
  const PROCREATE_SPACING_SCALE = Math.SQRT2;
  const PLOT_JITTER_PCT_PER_UNIT = 100 / Math.SQRT2;
  // Shared by the reader and the return bridge. The count only affects
  // the projected BRU strength; it is not a position axis.
  function nativePlotJitter(params) {
    const x = Number(params.plotJitter) || 0, y = Number(params.plotJitterLongitudinal) || 0;
    const scatterPct = Math.max(0, Math.min(1000, Math.max(x, y) * PLOT_JITTER_PCT_PER_UNIT));
    const scatterCount = ir.procreateStampCount(Number(params.shapeCount));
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

  function isAbrRawScatter(brush, opts) {
    if (opts && opts.referenceFrame === 'legacy') return false;
    const fromAbr = brush.source === 'abr' || !!brush._abrRawSubScatter;
    if (!fromAbr) return false;
    if (Array.isArray(brush._abrFittedPair) && brush._abrFittedPair[4] > 0) return false;
    return brush._abrScatterRange === undefined && !brush._abrDirectionalPad && !brush._abrMovingSpray;
  }

  function plotJitterForBrush(brush, longitudinal, opts) {
    const axes = nativeKritaScatterAxes(brush);
    // Krita X follows the path; its Y is perpendicular to the path.
    if (!brush.scatterOn || (axes ? !(longitudinal ? axes.x : axes.y) :
        (longitudinal && !brush.scatterBothAxes))) return 0;
    const span = !longitudinal && brush._abrMovingSpray && brush._abrMaskTransverse
      ? brush._abrMaskTransverse : brush.scatterPct;
    const half = isAbrRawScatter(brush, opts) ? (span || 0) / 2 : (span || 0);
    return Math.max(0, Math.min(10, half / PLOT_JITTER_PCT_PER_UNIT));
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
  function tipAlongSpanRatio(tip, angleDeg, shortEdge = false, threshold) {
    if (!tip || !(tip.w > 0) || !(tip.h > 0)) return 1;
    const w = tip.w, h = tip.h;
    const data = tip.rgba || util.tipGray8(tip);
    const stride = tip.rgba ? 4 : 1, offset = stride - 1, rowBytes = w * stride;
    if (!data || data.length < h * rowBytes) return 1;
    const thr = threshold ?? (shortEdge ? 0 : PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD);
    // 隔行采样会漏掉整条细线。先找首尾可见像素，再只检查每行尚可能扩展的两侧。
    let first = offset, last = h * rowBytes - 1;
    while (first <= last && data[first] <= thr) first += stride;
    if (first > last) return 1;
    while (last > first && data[last] <= thr) last -= stride;
    const minY = Math.floor(first / rowBytes), maxY = Math.floor(last / rowBytes);
    let leftByte = Math.min(first % rowBytes, last % rowBytes), rightByte = Math.max(first % rowBytes, last % rowBytes);
    for (let y = minY; y <= maxY && (leftByte > offset || rightByte < rowBytes - 1); y++) {
      const row = y * rowBytes;
      for (let x = offset; x < leftByte; x += stride) {
        if (data[row + x] > thr) { leftByte = x; break; }
      }
      for (let x = rowBytes - 1; x > rightByte; x -= stride) {
        if (data[row + x] > thr) { rightByte = x; break; }
      }
    }
    const rx = (rightByte - leftByte + stride) / rowBytes;
    const ry = (maxY - minY + 1) / h;
    if (shortEdge) return Math.min(rx*w,ry*h)/Math.max(w,h);
    const rad = ((Number(angleDeg) || 0) * Math.PI) / 180;
    const ca = Math.abs(Math.cos(rad)), sa = Math.abs(Math.sin(rad));
    const along = rx * ca + ry * sa;
    return Math.max(Math.min(rx, ry), Math.min(Math.max(rx, ry), along));
  }

  // A fixed, single Procreate stamp is spaced in diameters. BRU f90=1
  // uses the short visible edge instead. Keep the original sparse ribbon
  // rule separate: it is directional and also covers non-native presets.
  function fixedStamp(b) {
    return b.tip?.rgba && b.tip.w === b.tip.h && b.tip.w > 0 && b.tip.rgba.length === 4*b.tip.w*b.tip.h &&
      b.spacingPct >= 100 && b.angle === 0 && b.roundness === 100 && !b.bruRotationMode &&
      !b.dualOn && !b.dualTip && !b.dualSubBrush && !b._pcLinkedSecondary && !b.hasTexture &&
      !b.scatterOn && !b.scatterPct && b.scatterCount === 1 && !b.shapeInverted && !b.bruShapeInverted &&
      !b.pressureSize && !b.pressureOpacity && !b.taperOn && !b.dynamicsControlAngle &&
      !b.angleJitterDeg && !b.flipXJitter && !b.flipYJitter && !b.spacingJitterPct && !b.sizeJitterPct;
  }

  function nativeFixedStamp(b) {
    if (!fixedStamp(b) || b.shapeFromLibrary || !b._rawShape?.length || !b._rawNormalized ||
        !b._rawTipState || !b._params || b._nativeArchiveBackup || b._pcScalar ||
        ['sizePx','angle','roundness','spacingPct'].some(k => b[k] !== b._rawNormalized[k])) return false;
    const p = validatedNativeParams(b._rawArchive);
    if (!p || p.importedFromABR || p.plotSpacingVersion !== 1 || p.shapeOrientation !== 1 ||
        p.shapeRoundness !== 1 || p.shapeAngle !== 0 || p.shapeRotation !== 0 ||
        !Number.isFinite(p.plotSpacing) || Math.abs(b.spacingPct-p.plotSpacing*100*PROCREATE_SPACING_SCALE) > .0001 ||
        p.shapeRandomise || p.shapeAzimuth || p.shapeCount || p.shapeCountJitter || p.shapeScatter ||
        p.plotSpacingJitter || p.plotSpacingSpeed || p.plotJitter || p.plotJitterLongitudinal ||
        p.dynamicsPressureSize || p.dynamicsPressureOpacity || p.dynamicsJitterSize ||
        Object.keys(p).some(k => /^brushConv/i.test(k) || (/^(?:plot|shape|paintSize|dynamicsPressureSize)/.test(k) &&
          typeof p[k] !== 'object' && p[k] !== b._params[k]))) return false;
    return b._rawTipState === util.brushFingerprint({tip:b.tip});
  }

  // Optional private PNG chunk, version 1. Store only the BRU controls
  // and pixel checksum, never an alternate shape or source spacing.
  // An edited or stripped PNG takes the ordinary BRU import path.
  function markStampPitch(target, spacingPct) {
    const raw = target.pngBytes, chunk = new Uint8Array(28), v = new DataView(chunk.buffer);
    if (!png.isPng(raw) || util.ascii(raw,37,4) !== 'IDAT') return;
    v.setUint32(0,16);
    chunk.set(util.utf8Encode('bcSP'),4);
    v.setUint32(8,1);
    v.setFloat32(12,spacingPct/100);
    v.setFloat32(16,target.sizePx);
    v.setUint32(20,util.crc32(target.rgba));
    v.setUint32(24,util.crc32(chunk.subarray(4,24)));
    return util.concat([raw.subarray(0,33),chunk,raw.subarray(33)]);
  }

  function fixedStampPitch(b) {
    const raw = b._rawTipPng, before = b._rawState;
    if (!raw || raw.length < 73 || util.u32(raw,33) !== 16 || util.ascii(raw,37,4) !== 'bcSP' ||
        util.u32(raw,41) !== 1 || util.ascii(raw,65,4) !== 'IDAT' || !png.isPng(raw) ||
        !fixedStamp(b) || b.bruVersion !== 8 || b._bruNativeSpacingFormula !== 1 ||
        before?._bruNativeSpacingFormula !== 1 || before._bruShortStamp || b.bruShapeRgbOpacity ||
        !b._rawMeta?.length || !b.oldTexId || before.oldTexId !== b.oldTexId ||
        before.sizePx !== b.sizePx || before.spacingPct !== b.spacingPct ||
        b.tip.w !== util.u32(raw,16) || b.tip.h !== util.u32(raw,20)) return;
    const v = new DataView(raw.buffer,raw.byteOffset+33,28);
    if (v.getFloat32(12)*100 !== b.spacingPct || v.getFloat32(16) !== b.sizePx ||
        v.getUint32(24) !== util.crc32(raw.subarray(37,57)) ||
        v.getUint32(20) !== util.crc32(b.tip.rgba) || util.md5(raw) !== b.oldTexId.toLowerCase()) return;
    const ratio = tipAlongSpanRatio(b.tip,0,true,PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD);
    if (ratio >= PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO && ratio < 1) return b.spacingPct*ratio;
  }

  function stampForBru(brush, target, opts) {
    const base = brush.spacingPct, unchanged = {spacingPct:base};
    const returned = restoredBruStamp(brush, target, opts);
    if (returned) return returned;
    if (brush.source !== 'procreate' || brush._bruExtra || brush.dualOn || brush.dualSubBrush ||
        brush._pcLinkedSecondary || brush.scatterOn || brush.scatterCount > 1 ||
        !(base >= PROCREATE_CALIB.SPARSE_TIP_MIN_SPACING_PCT && base < 1000)) return unchanged;
    const span = tipAlongSpanRatio(brush.tip, brush.angle);
    // A sparse horizontal native stamp can be much wider than its
    // visible short edge. The directional correction below divides by
    // width; BRU f90=1 would multiply by height. Use the measured f90=0
    // canvas interval instead, keeping f17 and the entire stamp intact.
    if (opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false && !opts?.forceRebuild &&
        opts?.preserveRaw !== false && !(opts?.spacingOverride > 0) && opts?.pressure !== true &&
        !(opts?.pressure == null && opts?.pressureMode === 'on') && !brush.flipX && !brush.flipY &&
        !brush.wetEdgesOn && !brush.smudgeOn && !brush.tipEdgeGamma &&
        (opts?.tipEdgeGamma == null || opts.tipEdgeGamma === 1) && fixedStamp(brush) &&
        brush._rawNormalized && ['hasTexture','pressureSize','pressureOpacity','taperOn','scatterOn',
          'flipXJitter','flipYJitter','angleJitterDeg','sizeJitterPct','spacingJitterPct']
          .every(k => brush[k] === brush._rawNormalized[k])) {
      const edge = tipAlongSpanRatio(brush.tip,0,true,PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD);
      if (edge < Math.min(span,PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO) && nativeFixedStamp(brush) &&
          (target ? target.w === brush.tip.w && target.h === brush.tip.h &&
            util.crc32(target.rgba) === util.crc32(brush.tip.rgba)
            : brush.tip.w <= Math.max(16,Math.min(2048,opts?.maxTipSize || 2048))))
        return {spacingPct:base,canvasPitch:true};
    }
    if (span > .05 && span < PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO)
      return {spacingPct:Math.min(1000,base/span)};
    if (opts?.referenceFrame === 'legacy' || span < PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO ||
        !nativeFixedStamp(brush)) return unchanged;
    if (target && (target.w !== brush.tip.w || target.h !== brush.tip.h ||
        util.crc32(target.rgba) !== util.crc32(brush.tip.rgba))) return unchanged;
    const ratio = tipAlongSpanRatio(brush.tip,0,true,PROCREATE_CALIB.ALPHA_BBOX_THRESHOLD);
    if (ratio < PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO || ratio >= 1 || base/ratio > 1000) return unchanged;
    const spacingPct = base/ratio;
    const pngBytes = target && markStampPitch(target,spacingPct);
    if (target && !pngBytes) return unchanged;
    return {spacingPct,pngBytes};
  }

  function sparseStampBruSpacing(brush) {
    return stampForBru(brush).spacingPct;
  }

  // An optional source frame is useful only for the same artwork and
  // controls. Procreate itself always draws with the native plotSpacing.
  function bruStampSignature(params, marker) {
    // A native slider edit changes the target distance, not the axis.
    return scatterSignature({...params, axis:marker.engine, pitch:marker.spacing, image:marker.shape},
      ['axis','pitch','image','plotSpacingSpeed','plotSpacingJitter',...countControls,...scatterControls,
       'shapeAngle','shapeInverted','shapeScatter','plotSpacingVersion']);
  }

  const restoredBruTip = Symbol('restored BRU stamp');
  function restoredBruStamp(b, target, opts) {
    const marker = b._params?.brushConvBruStamp, saved = b._rawNormalized;
    if (b.source !== 'procreate' || typeof marker !== 'string' || marker.length > 256 ||
        !saved || !b._rawArchive?.length || !b._rawShape?.length || !b.tip?.rgba ||
        opts?.spacingOverride > 0 || opts?.fidelity === false || opts?.referenceFrame === 'legacy' ||
        opts?.forceRebuild || b.dualOn || b.dualSubBrush || b._pcLinkedSecondary || b.hasTexture ||
        b.scatterOn || b.scatterCount > 1 || b.shapeInverted || b._bruExtra ||
        b.roundness !== 100 || b.angle !== saved.angle ||
        (b[restoredBruTip] ?? b._rawTipState) !== util.brushFingerprint({tip:b.tip}, new WeakMap())) return;
    let m;
    try { m = JSON.parse(marker); } catch (_) { return; }
    if (m?.version !== 1 || typeof m.engine !== 'boolean' || !Number.isFinite(m.spacing) ||
        m.shape !== util.md5(b._rawShape)) return;
    const p = validatedNativeParams(b._rawArchive);
    if (!p || p.brushConvBruStamp !== marker || bruStampSignature(p,m) !== m.controls ||
        bruStampSignature(b._params,m) !== m.controls || !(saved.sizePx > 0) ||
        !Number.isFinite(p.plotSpacing) || !(p.plotSpacing > 0)) return;
    const modelEdit = b.spacingPct !== saved.spacingPct;
    const slider = modelEdit ? b.spacingPct / (100 * PROCREATE_SPACING_SCALE) : b._params.plotSpacing;
    if (!(slider > 0 && slider <= 10)) return;
    const tip = target || b.tip;
    if (!tip?.rgba || !(tip.w > 0 && tip.h > 0) || tip.rgba.length !== 4 * tip.w * tip.h) return;
    const span = bruVisibleSpan(tip, m.engine);
    // Only the thin X strip needs the physical bridge on edits.
    // Wider artwork keeps the existing direct manual percentage.
    if ((modelEdit || b._params.plotSpacing !== p.plotSpacing) && (m.engine || span > .05)) return;
    // Derive the step from the live slider. Reuse the original percentage
    // only if this image (including any resampling) gives the same pitch.
    const px = (slider + 1.5 / 256) * (Math.SQRT2 * saved.sizePx + 1) + .5;
    const pitchPct = 100 * px / saved.sizePx, step = pitchPct / span;
    // An edited interval can exceed ten occupied widths while
    // still fitting in the canvas-based spacing range (BRU f90=0).
    if (step > 1000.001 && pitchPct <= 1000 && !m.engine && span > 0)
      return {spacingPct:pitchPct, canvasPitch:true, pitchPct};
    if (!(step > 0 && step <= 1000.001)) return;
    return {spacingPct:Math.abs(step-m.spacing) < .001 ? m.spacing : step,
      bruEngineNew:m.engine, pitchPct};
  }

  function bruVisibleSpan(tip, shortEdge) {
    return shortEdge ? tipAlongSpanRatio(tip, 0, true) :
      tipAlongSpanRatio(tip, 0, false, 0) * tip.w / Math.max(tip.w,tip.h);
  }

  // R885–888. Physical pitch as a percentage of the long side, before
  // fitting either destination slider. The old stamp engine steps along
  // unrotated artwork width. The new engine uses the shorter visible edge.
  function nativeBruStampPitch(b, opts) {
    if (b.source === 'procreate') return restoredBruStamp(b, null, opts)?.pitchPct;
    const original = b._rawState, tip = b.tip;
    // R914: old fixed stamps step by the occupied X span,
    // even during a vertical stroke. Reuse the native pitch bridge
    // when the generic sparse-tip guard drops an extremely thin strip.
    // A V7 round trip writes V8 with the same legacy axis flags.
    const fixedX = !b.bruEngineNew && !b.bruRotationMode &&
      !b.angle && !b.angleJitterDeg && tip?.w === tip?.h && b._rawTipPng?.length;
    // The inverse projection can outgrow ten occupied widths. In that
    // case f90=0 already measures the pitch against the whole canvas.
    const canvas = fixedX && b._bruNativeSpacingFormula === 0;
    if (b.source !== 'bru' || !original || opts?.referenceFrame === 'legacy' ||
        opts?.fidelity === false || opts?.spacingOverride > 0 || opts?.forceRebuild ||
        !b._rawMeta?.length || !b.oldTexId || (!canvas && b._bruNativeSpacingFormula !== 1) ||
        !(canvas ? b.spacingPct > 0 : b.spacingPct >= PROCREATE_CALIB.SPARSE_TIP_MIN_SPACING_PCT) ||
        ![7,8].includes(b.bruVersion) || b.bruVersion === 7 && !b.bruEngineNew && !fixedX ||
        b.roundness !== 100 || b.scatterOn || b.scatterCount > 1 || b.dualOn || b.dualSubBrush ||
        b.hasTexture || b.smudgeOn || b.wetEdgesOn || b.bruShapeInverted || b.bruShapeRgbOpacity ||
        b.sizeJitterPct || b.spacingJitterPct || b.bruProceduralTip || b._carriedProcreateGrain ||
        b._bruFullStamp || b._bruFleckPair || b._nativeArchiveBackup || b._pcScalar || b._procreateDualBridge ||
        !tip?.rgba || !(tip.w > 0 && tip.h > 0) || tip.rgba.length !== 4 * tip.w * tip.h) return;
    if (['oldTexId','bruVersion','bruEngineNew','_bruNativeSpacingFormula','_bruShortStamp',
         'roundness','bruShapeInverted','bruShapeRgbOpacity','hasTexture','scatterOn']
        .some(key => b[key] !== original[key]) || (!fixedX && b.spacingPct !== original.spacingPct)) return;
    // f155 alone selects a colour response, not the newer engine. Older
    // colour stamps retain their existing near-square spacing conversion.
    const shortEdge = b.bruEngineNew;
    if (!shortEdge && (b._bruShortStamp || !original.bruLegacyDirection && !fixedX)) return;
    // A prepared RGB stamp has already been checked against its original
    // PNG. Never remeasure the ink mask after shading its border.
    if (canvas && original._bruRgbStamp) return;
    if (original._bruRgbStamp && b._bruStampSpan > 0 && b._bruStampSpan <= 1)
      return b.spacingPct * b._bruStampSpan;
    if (b._rawTipPng?.length) {
      if (util.ascii(b._rawTipPng,37,4) === 'bcSP' ||
          util.md5(b._rawTipPng) !== b.oldTexId.toLowerCase()) return;
      if (original._bruRgbStamp) {
        if (original._bruRgbStamp !== util.brushFingerprint({tip})) return;
      } else {
        let image;
        try { image = png.decode(b._rawTipPng); } catch (_) { return; }
        if (tip.w !== image.width || tip.h !== image.height ||
            util.crc32(tip.rgba) !== util.crc32(image.rgba)) return;
      }
    } else if (original._bruNativeBuiltinMain !== b.oldTexId ||
               b._bruNativeBuiltinTipState !== util.brushFingerprint({tip})) return;
    const span = bruVisibleSpan(tip, shortEdge);
    // Wide, near-full artwork can represent a manual percentage or a
    // calibrated short-edge stamp. Do not reinterpret it as a sparse X strip.
    if (fixedX && !original.bruLegacyDirection && b.bruVersion === 8 &&
        span >= PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO) return;
    if (canvas) return span > 0 && b.spacingPct / span > 1000.001 ? b.spacingPct : undefined;
    if (span > 0 && span <= 1) return b.spacingPct * span;
  }

  function bruStampSpacingPct(brush, opts) {
    const base = brush.spacingPct === undefined ? 10 : brush.spacingPct;
    // A projected fleck mask already includes the two original layers'
    // coverage and their sampling pitch. Its short edge is not a stamp.
    if (brush.source !== 'bru' || brush._carriedProcreateGrain || brush._bruFullStamp || brush._bruFleckPair) return base;
    if (brush._rawState?._bruNativeSpacingFormula === 0 && brush._bruNativeSpacingFormula === 0)
      return base;
    if (!(base >= PROCREATE_CALIB.SPARSE_TIP_MIN_SPACING_PCT)) return base;
    const fixed = opts?.referenceFrame === 'legacy' ? undefined : fixedStampPitch(brush);
    if (fixed !== undefined) return fixed;
    // The native engine uses the shorter nontransparent edge of a
    // square stamp, before rotation and before converting RGB into ink.
    // This also covers tightly cropped chains and marks below 5%.
    // Linked layers keep the original PNG on tip.raw after their metadata
    // has been folded into the primary. Apply the same pitch on both.
    const embedded = brush._rawMeta?.length && brush._rawTipPng?.length ||
      (brush.tip?.raw?.length && brush.oldTexId && util.md5(brush.tip.raw) === brush.oldTexId.toLowerCase());
    if (opts?.referenceFrame !== 'legacy' && brush.bruVersion === 8 && embedded && brush._rawState?._bruShortStamp && brush._bruNativeSpacingFormula === 1 &&
        brush._rawState?._bruNativeSpacingFormula === 1 && brush.tip?.rgba &&
        Math.min(brush.tip.w,brush.tip.h) >= .9*Math.max(brush.tip.w,brush.tip.h) && !brush.bruShapeInverted &&
        !brush._nativeArchiveBackup && !brush._procreateDualBridge && !brush._pcScalar &&
        !brush.hasTexture && !brush.scatterOn && !(brush.scatterCount > 1) &&
        brush.roundness === 100 && brush.oldTexId && brush.oldTexId === brush._rawState?.oldTexId) {
      const span = brush._bruStampSpan ?? tipAlongSpanRatio(brush.tip, 0, true);
      if (span > 0 && span <= 1) return base * span;
    }
    const useShortEdge = opts?.referenceFrame !== 'legacy' && brush.bruEngineNew === true &&
      brush._bruNativeSpacingFormula === 1 && (brush.bruVersion === 7 || brush.bruVersion === 8) &&
      !brush.bruShapeInverted && !brush.bruProceduralTip;
    const ratio = opts?.referenceFrame === 'legacy' && brush._bruStampSpan != null
      ? brush._bruStampSpan : (useShortEdge ? tipAlongSpanRatio(brush.tip, 0, true) : tipAlongSpanRatio(brush.tip, brush.angle));
    if (!(ratio > 0.05 && ratio < PROCREATE_CALIB.SPARSE_TIP_MAX_SPAN_RATIO)) return base;
    return base * ratio;
  }

  /* 画世界 BRU 源若开启大小压感但 minSizeRatio >= 0.999（最小尺寸=100%），压力对尺寸无实际缩小作用；
     若直接写 Procreate minSize = maxSize，既会锁死尺寸滑块，又会使 roundnessArchiveParam 的
     [minSize, maxSize] 插值跨度坍缩为 0，把扁笔刷（如 24% 亮片、53% 铁锈铺）强行变成 100% 正圆。
     改为写出 minSize=0 + dynamicsPressureSize=0（物理上同样恒为 sizePx 且滑块与圆度完全正常）。 */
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

  // Pencil Flow approximates the source's pressure range independently
  // of opacity and maximum flow. Photoshop prVr.Mnm is a relative minimum.
  // BRU f51 is an absolute endpoint, not a fraction of the current flow.
  // Signed gains and restored archives keep their own path.
  function foreignFlowPressure(brush, opts) {
    if (opts?.pressure === false || (opts?.pressure === undefined && opts?.pressureMode === 'off')) return;
    if (['csp','mtd','krita','gopaint','gdyn'].includes(brush.source)) {
      if (brush._pcScalarRestore || brush._nativeArchiveRestore || brush._procreateDualBridge) return;
      return ir.flowResponse(brush)?.gain;
    }
    if (brush.source === 'abr' && brush.dynamicsControlFlow === 2 && brush.pressureFlow !== false) {
      const floor = brush.abrMinFlowRatio;
      if (Number.isFinite(floor) && floor >= 0 && floor <= 1) return 1 - floor;
    }
    if (brush.source !== 'bru' || (!brush.pressureOpacity && brush.pressureFlow !== true) || brush.pressureFlow === false ||
        brush._pcScalar || brush._pcScalarRestore ||
        brush._rawArchive || brush._nativeArchiveBackup || brush._nativeArchiveRestore ||
        brush._procreateDualBridge || brush._procreateDualBridgeInvalid || brush._carriedProcreateGrain ||
        brush.dynamicsGlazedFlow !== undefined) return;
    const transfer = ir.bruFlowTransfer(brush, 'primary');
    if (transfer) return transfer.gain;
    if (!brush.pressureOpacity || (brush.dynamicsControlFlow != null && brush.dynamicsControlFlow !== 2)) return;
    const floor = brush.minFlowRatio, gain = brush.bruPressureFlowInfluence;
    if (Number.isFinite(floor) && floor >= 0 && floor < 1 && (brush.flowPct === 1 || floor === 0) &&
        Number.isFinite(gain) && gain >= 0 && gain <= 100) return (1 - floor) * gain / 100;
  }

  // O01–O06: direct ABR import uses Flow jitter, including an explicit
  // zero, for a sampled brush with pressure on Flow alone. The two random
  // ranges share a slider here. An edited opacity amount takes precedence.
  function abrJitterProjection(b, opts) {
    const before = b._rawNormalized, value = b.flowJitterPct;
    if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b._rawSample?.length ||
        !b._abrTransferJitters || !before || b.dualOn || b.hasTexture ||
        b.dynamicsControlFlow !== 2 || b.dynamicsControlOpacity !== 0 ||
        b.pressureOpacity || b.abrMinFlowRatio !== 0 || b._abrOpacityFloor !== 0 ||
        !Number.isFinite(value) || value < 0 || value > 100 || value === b.opacityJitterPct ||
        opts?.referenceFrame === 'legacy' || opts?.fidelity === false || opts?.forceRebuild) return;
    if (['opacityJitterPct','dynamicsControlFlow','dynamicsControlOpacity','minOpacityRatio',
         'abrMinFlowRatio','dualOn','hasTexture'].some(key=>b[key] !== before[key])) return;
    return value;
  }

  function bruPitchForProcreate(brush, opts) {
    if (brush.source !== 'bru' || !(brush.sizePx > 0 && brush.sizePx <= 4096)) return;
    const pitch = nativeBruStampPitch(brush, opts);
    // Older square embedded stamps already have a calibrated projection
    // (R715). Keep that slider if it gives the same source interval.
    if (pitch !== undefined && !brush.bruEngineNew && brush._bruNativeSpacingFormula !== 0 &&
        brush._rawTipPng?.length &&
        brush.tip.w === brush.tip.h && Math.abs(bruStampSpacingPct(brush, opts) - pitch) < .001) return;
    return pitch;
  }

  function plotSpacingForBrush(brush, opts) {
    if (brush._bruLinkedPlot > 0 && brush.source === 'bru') return brush._bruLinkedPlot;
    const pitch = bruPitchForProcreate(brush, opts);
    if (pitch !== undefined) {
      const adjusted = inverseSamplePitch(pitch, brush.sizePx);
      return Math.min(10, abrPitchForSize(adjusted, brush.sizePx) / (100 * PROCREATE_SPACING_SCALE));
    }
    let sp = bruStampSpacingPct(brush, opts);
    if (opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false && !opts?.forceRebuild &&
        !(opts?.spacingOverride > 0) && sp > 0 && !brush._abrPairedPitch && !brush._abrFittedPair &&
        !brush._abrSingleDiameter && !brush._abrPortraitDiameter && !brush._abrKeepNoInterval) {
      let scale = 1;
      if (Number.isFinite(brush._abrShortEdgeScale) && brush._abrShortEdgeScale > 0 && brush._abrShortEdgeScale < 1) {
        scale *= brush._abrShortEdgeScale;
      }
      if (Number.isFinite(brush._abrJitterMeanScale) && brush._abrJitterMeanScale > 0 && brush._abrJitterMeanScale < 1) {
        scale *= brush._abrJitterMeanScale;
      }
      if (scale < 1) {
        const sizePx = Number.isFinite(brush.sizePx) && brush.sizePx > 0 ? brush.sizePx : 100;
        const minPlot = sizePx > 256 ? 0.02 * Math.min(1, (sizePx / 256 - 1) / 15) : 0;
        const scaledPlot = (sp * scale) / (100 * PROCREATE_SPACING_SCALE);
        return Math.max(minPlot, Math.min(10, scaledPlot));
      }
    }
    return Math.max(0, Math.min(10, sp / (100 * PROCREATE_SPACING_SCALE)));
  }

  // Photoshop's minimum diameter is a pressure endpoint, not a width
  // floor for the short axis. When the two conflict, move the floor r
  // into pressure strength: D*(1-(1-r)*(1-q)) = D*(r+(1-r)*q).
  // q is the pressure curve output. Do not turn a zero Rndn into an
  // invisible dab, or a weak positive response into our reader's off band.
  function abrPressureGeometry(brush, sampled = false) {
    if (brush.source !== 'abr' || !brush.pressureSize || brush.dynamicsControlSize !== 2) return null;
    const r = brush.minSizeRatio;
    // The footprint also includes centred portrait, square and paired
    // samples. The native size floor must not round any of them at light pressure.
    const sample = brush._abrAspect;
    const projected = sampled ||
      (sample && !sample.content && sample.width > sample.height && sample.height > 0);
    if (!Number.isFinite(r) || !(r > 0 && r <= 1) || !Number.isFinite(brush.roundness) ||
        !(brush.roundness > 0 && brush.roundness < 100 * (projected ? 1 : r)) ||
        (r >= 0.95 && r < 1)) return null;
    return {strength:1 - r};
  }

  function sizeArchiveParams(brush, abrGeometry, spacing = plotSpacingForBrush(brush), opts = {}) {
    if (brush._abrLinkedSizeOverride) return brush._abrLinkedSizeOverride;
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
    // At a fixed primary's zero slider the mask must already be at its
    // intended size. A detached mask still opens at that same diameter.
    if (brush._abrDualSub && brush._abrFixedMaskFloor && !pressure && targetHigh < minMax)
      return {paintSize:0, maxSize:minMax, minSize:targetHigh};
    // A full primary would force a small secondary up to the 64 px floor.
    // Adopt the mask's slider, preserving the primary pressure curve:
    // both the floor and (maxSize - minSize) * paintSize stay unchanged.
    const linked = brush._abrLinkedMaskSlider;
    if (brush.source === 'abr' && pressure && linked > 0 && linked < 1 && targetHigh >= minMax) {
      const low = targetHigh * ratio, ceiling = low + (targetHigh - low) / linked;
      if (ceiling <= limit) return {paintSize:linked, maxSize:ceiling, minSize:low};
    }
    // PS Rndn=0 表示扁线。Procreate 的 minSize 同时限制长短轴，
    // 仅保留 1px 的可见下限，避免把整条线拓宽为最小直径。
    // 长轴仍从 D*r 到 D：1 + (D-1)*(1-strength) = D*r。
    const hairline = 1 / 256;
    if (brush.source === 'abr' && pressure && brush.dynamicsControlSize === 2 &&
        brush.roundness === 0 && targetHigh * ratio > hairline && (ratio < .95 || ratio === 1)) {
      const high = Math.max(minMax, targetHigh);
      return {paintSize:(targetHigh - hairline) / (high - hairline), maxSize:high, minSize:hairline,
        pressure:targetHigh * (1 - ratio) / (targetHigh - hairline)};
    }
    // 保持 maxSize >= minMax 并按 nativeSizeDiameter 公式反解 paintSize，避免小笔径被 Procreate 下限钳位。
    const carry = brush._carriedProcreateGrain;
    // Native BRU f12 is the editable ceiling, f8 is the current diameter.
    // Keep the existing range for separate pressure gains and restored archives.
    // The same inverse interpolation as for a small tip preserves both pressure
    // endpoints and the short axis, even when the ceiling is far above f8.
    let high = minMax;
    if (brush.source === 'bru' && brush._bruExportFieldSet?.includes(12) &&
        brush._rawState?.bruPressureSizeInfluence === 100 && brush.bruPressureSizeInfluence === 100 &&
        Number.isFinite(brush.maxSizePx) && !carry && !brush._pcScalar && !brush._pcScalarRestore &&
        !brush._nativeArchiveRestore && !brush._nativeArchiveBackup &&
        !brush._procreateDualBridge && !brush._procreateDualBridgeInvalid) {
      const scale = Number.isFinite(opts.sizeScale) && opts.sizeScale > 0 ? opts.sizeScale : 1;
      const requested = brush.maxSizePx * scale;
      high = Math.max(minMax, Math.min(limit, requested / 256));
      if (Number.isFinite(requested) && requested > limit * 256 + 0.5)
        opts._onSpacingClamp?.(`「${brush.name || '画笔'}」的笔径上限为 ${Math.round(requested)} px，Procreate 在当前间距下最多可用 ${Math.round(limit * 2560) / 10} px`);
    }
    if (brush.source !== 'procreate' && (!carry || carry.keepBruSizeFloor) && targetHigh < high && limit >= high) {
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
    if (brush.source === 'abr' && brush._abrRotationPct) return Math.min(2, brush._abrRotationPct / 50);
    const before = brush._rawNormalized;
    const aliasEdited = before && brush.procreateRotationScatterPct !== before.procreateRotationScatterPct && brush.angleJitterDeg === before.angleJitterDeg;
    const raw = aliasEdited || brush.angleJitterDeg === undefined
      ? (brush.procreateRotationScatterPct || 0) / 100
      : brush.angleJitterDeg / (brush.source === 'abr' ? 50 : brush.source === 'sai2' ? 360 : 180);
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
    const followEdited=before && typeof brush.angleFollowStroke==='boolean' && brush.angleFollowStroke!==before.angleFollowStroke;
    const azimuthEdited=before && brush.shapeAzimuth!==before.shapeAzimuth;
    if (!modeEdited && !controlEdited && !followEdited && !azimuthEdited && brush.source==='procreate' && brush._params) {
      return {shapeRotation:toRatio(brush._params.shapeRotation,0),shapeAzimuth:!!brush._params.shapeAzimuth};
    }
    const follows=modeEdited ? brush.bruRotationMode===1
      : controlEdited ? brush.dynamicsControlAngle===6
      : followEdited ? brush.angleFollowStroke
      : !brush._bruModernRotationOff && (brush.bruRotationMode===1 || brush.dynamicsControlAngle===6 ||
          (brush.angleFollowStroke===true && brush.bruRotationMode!==0 && brush.dynamicsControlAngle!==0));
    if (follows) return {shapeRotation:1,shapeAzimuth:false};
    const azimuth=modeEdited ? brush.bruRotationMode===5
      : (controlEdited || followEdited) ? false
      : (brush.bruRotationMode===5 || brush.shapeAzimuth===true);
    return {shapeRotation:0,shapeAzimuth:!!azimuth};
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

  function luminanceToTip(im, inverted, library = false) {
    // Procreate shape: white = opaque, black = transparent (luminance as coverage)
    // shapeInverted（笔刷工作室 → 形状 → 反转）翻转明暗，透明底仍保持透明
    const w = im.width, h = im.height;
    const rgba = new Uint8Array(w * h * 4);
    const src = im.rgba;
    let alpha;
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      let l = Math.max(src[o], src[o + 1], src[o + 2]);
      if (inverted) l = 255 - l;
      const a = src[o + 3] === 255 ? l : Math.round((l * src[o + 3]) / 255);
      if (library && src[o + 3] !== 255) {
        if (!alpha) alpha = new Uint8Array(w * h).fill(255);
        alpha[i] = src[o + 3];
      }
      rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = a;
    }
    return library ? {w,h,rgba,_pcInverted:inverted,_pcAlpha:alpha} : { w, h, rgba };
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

  // 两档图库的文件名相同，切换分辨率无法补齐缺少的引用。
  const NEWER_LIB_HINT = 'Procreate_Library/ 是 Procreate 5.4 及以上的内置资源路径。' +
    '当前精简版和原图版均含 560 张素材，收录了 5.3.8 和 5.4.15 中的形状与颗粒。';

  function missingShapeWarning(brush, withName, shapeResources, secondary = false) {
    const p = brush && brush.bundledShapePath;
    const prefix = withName ? String((brush && brush.name) || '未命名') + ': ' : '';
    if (!p) {
      return prefix + (withName ? '没有可解码Shape图；跨软件圆头仅为近似'
        : '该笔刷没有可解码Shape图；跨软件只能生成近似圆头，原笔尖未确认');
    }
    const libCount = shapeResources && typeof shapeResources.size === 'number' ? shapeResources.size : 0;
    const backfilled = !!(brush && (brush.shapeFromLibrary || brush.tip));
    // The app clears primary-tip messages once all primary tips are present.
    const missing = secondary ? '缺少副笔形状原图 ' : '缺少内置笔尖原图 ';
    if (libCount > 0 && !backfilled) {
      return prefix + missing + p + '：内置图库 ' + libCount + ' 张里没有这张' +
        '。该笔刷在 Procreate 导出时只保存了素材引用。' +
        (/^Procreate_Library\//i.test(p) ? NEWER_LIB_HINT : '') +
        (libCount === 292 ? '如果使用的是旧版图库，请更新转换器并下载 560 张图库。' : '') +
        '可将同名图片放进图库文件夹并重新加载。缺图时只能用合成圆头近似';
    }
    return prefix + missing + p + '；Procreate原生导出保留引用，跨软件圆头仅为近似';
  }

  // Keep the exact import messages so a later library can resolve these
  // references without discarding unrelated warnings from the same file.
  function reportMissingAssets(brush, warnings, withName, shapeResources) {
    const sub = brush.dualOn && brush.dualBrush?.enabled !== false && brush.dualSubBrush;
    const messages = [];
    if (!brush.tip) messages.push(missingShapeWarning(brush, withName, shapeResources));
    const name = brush.name || '未命名';
    if (sub && !sub.tip && sub.bundledShapePath && sub.bundledShapePath !== '$null') {
      messages.push(name + ' ' + missingShapeWarning(sub, false, shapeResources, true));
    }
    for (const layer of [brush, sub]) {
      if (!layer || !layer.bundledGrainPath || layer.bundledGrainPath === '$null' ||
          layer._grainRgba || !(layer.textureDepth > 0)) continue;
      const hint = shapeResources?.size
        ? '当前图库未能提供这张图，请补充同名素材'
        : '请导入 Procreate 素材库';
      messages.push(name + (layer === sub ? ' 副笔' : '') + ' 缺少内置颗粒 ' +
        layer.bundledGrainPath + '。' + hint + '，否则跨软件转换会丢失这层纹理。');
    }
    if (messages.length) {
      brush._pcAssetWarnings = {withName, messages};
      warnings.push(...messages);
    } else delete brush._pcAssetWarnings;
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
          // The original was a reference. Record the resolved pixels as
          // its baseline so later edits to either secondary alias win.
          if (!brush._rawShape && brush._rawNormalized?.bundledShapePath === shapePath &&
              brush._rawNormalized.tipSource === 'none') {
            brush._rawTipState = util.brushFingerprint({tip});
            if (brush.hardness === brush._rawNormalized.hardness) brush.hardness = undefined;
          }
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
      const hadGrain = !!sub._grainRgba;
      fixed += attachBundledAssets(sub, shapeResources);
      const link = brush.dualBrush;
      if (link && !hadTip && sub.tip && !link.tip && link.bundledShapePath === sub.bundledShapePath) {
        link.tip = sub.tip;
        link.tipSource = sub.tipSource;
        link.shapeFromLibrary = sub.shapeFromLibrary;
        link.resolvedShapePath = sub.resolvedShapePath;
        if (link.hardness === sub._rawNormalized?.hardness) link.hardness = sub.hardness;
        link._rawTipState = sub._rawTipState;
      }
      if (link && !hadGrain && sub._grainRgba && !link._grainRgba && link.bundledGrainPath === sub.bundledGrainPath) {
        link._grainRgba = sub._grainRgba;
        link.grainFromLibrary = sub.grainFromLibrary;
        link.hasGrain = sub.hasGrain;
        link.hasTexture = sub.hasTexture;
      }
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
    const tiltGradationDyn = Math.max(0, Number(params.dynamicsTiltGradation) || 0);
    const tiltSpreadDyn = Math.max(0, Number(params.dynamicsTiltBleed) || 0);
    // Apple Pencil > Tilt is a threshold, independent of rotation and azimuth.
    const tiltAngleDeg = Number.isFinite(params.dynamicsTiltAngle)
      ? 90 * Math.max(0, Math.min(1, params.dynamicsTiltAngle)) : undefined;
    // Procreate 5.4.15 实测标定（第342轮）：dynamicsTiltShapeRoundness=1 为 UI 0%（关闭），0 为 -100%（压扁）。
    // 统一模型 tiltRoundnessDyn 语义为「倾斜压扁强度 0..1」（0=关闭），故读侧取 1 - raw。
    const tiltRoundnessDyn = params.dynamicsTiltShapeRoundness === undefined
      ? 0 : Math.max(0, Math.min(1, 1 - Number(params.dynamicsTiltShapeRoundness)));
    const rawSpeedSize = Number(params.dynamicsSpeedSize) || 0;
    const rawSpeedOpacity = Number(params.dynamicsSpeedOpacity) || 0;
    const speedSizeDyn = Math.max(0, rawSpeedSize);
    const speedOpacityDyn = Math.max(0, rawSpeedOpacity);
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
    // Procreate 5.4.15 直导 PS 可写到 2（200%，±360°）。
    // 两种可编辑单位共用完整量程，避免把手动改回 100% 误认作未编辑。
    const plot = nativePlotJitter(params);
    const rotationScatter = Math.max(0, Math.min(2, shapeScatterRaw));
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
      tiltGradationDyn: tiltGradationDyn,
      tiltSpreadDyn: tiltSpreadDyn,
      tiltAngleDeg,
      tiltRoundnessDyn: tiltRoundnessDyn,
      shapeAzimuth: params.shapeAzimuth === true ? true : undefined,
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
      ...(nv('dynamicsPressureHue') > 0.001 ? { colorPressureHue: nv('dynamicsPressureHue') } : {}),
      ...(nv('dynamicsPressureSaturation') > 0.001 ? { colorPressureSaturation: nv('dynamicsPressureSaturation') } : {}),
      ...(nv('dynamicsPressureBrightness') > 0.001 ? { colorPressureBrightness: nv('dynamicsPressureBrightness') } : {}),
      ...(nv('dynamicsPressureSecondaryColor') > 0.001 ? { colorPressureSecondary: Math.min(1, nv('dynamicsPressureSecondaryColor')) } : {}),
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
      dynamicsPressureMix: nv('dynamicsPressureMix'),
      dynamicsBlurJitter: nv('dynamicsBlurJitter'),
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
      pressureCurve: (function () {
        const pc = readPressureCurves(params);
        const ov = pc && Array.isArray(pc.dynamicsPressureOverall) ? pc.dynamicsPressureOverall : null;
        if (!ov || ov.length < 2) return undefined;
        return ov.map(function (pt) { return { x: pt[0], y: pt[1] }; });
      })(),
      _params: params,
      _bruPressure: bruPressureData,
      _nativeDualFromBru: params.brushConvNativeDual === '1',
      _nativeTexFromBru: params.brushConvNativeTex === '1',
      _bruTexParams: (function () { try { return params.brushConvBruTex ? JSON.parse(params.brushConvBruTex) : null; } catch (e) { return null; } })(),
      _bruExtra: (function () { try { return params.brushConvBruExtra ? JSON.parse(params.brushConvBruExtra) : null; } catch (e) { return null; } })(),
      scatterOn: plot.scatterOn,
      angleJitterDeg: rotationScatter * 180,
      procreateRotationScatterPct: rotationScatter * 100,
      procreateJitterPct: plot.scatterPct,
      scatterPct: plot.scatterPct,
      scatterCount: plot.scatterCount,
      scatterBothAxes: plot.scatterBothAxes,
      countJitterPct: countJitterRaw * 100,
      source: 'procreate'
    };
    /* 【第224轮】旧版转换器将 BRU 纹理参数写在 archive 的 brushConvBruTex 里。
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
      if (budget.inflated > 2 * 1024 * 1024 * 1024 || paths.has(id) || /[\\:\x00-\x1f\x7f]|(^|\/)\.{1,2}(\/|$)|^\/|\/\//.test(id)) return null;
      paths.add(id);
      if (item.dir) continue;
      if (/\.(brush|brushset|brushlibrary|brushcategory|nib)$/i.test(id)) return null;
      if (/\.png$/i.test(id)) {
        const bytes = item.data(), header = readPngHeader(bytes);
        if (!header || !header.width || !header.height || util.ascii(bytes, bytes.length - 8, 4) !== 'IEND') return null;
        budget.pixels += header.width * header.height;
        if (budget.pixels > 512 * 1024 * 1024) return null;
        item.data = () => bytes;
      }
    }
    const member = name => files.find(e => !e.dir && e.name === name);
    const archive = member('Brush.archive');
    if (!archive || archive.size > 4 * 1024 * 1024) return null;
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
        reportMissingAssets(b, warnings, true, opts.shapeResources);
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
        reportMissingAssets(b, warnings, false, opts && opts.shapeResources);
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
          reportMissingAssets(b, warnings, true, opts && opts.shapeResources);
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

  /* Streaming Blob/File parser for large (>1GB) .brushset / .brushlibrary / .brush archives.
     Reads one brush folder at a time via Blob.slice(), never loading the whole archive into memory. */
  async function parseBlobAsync(blob, fileName, opts) {
    opts = opts || {};
    const report = opts.onProgress;
    const shouldCancel = opts.shouldCancel;
    const onBrushReady = typeof opts.onBrushReady === 'function' ? opts.onBrushReady : null;
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const entries = opts.entries || await zip.readBlob(blob);
    if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
    if (report) report(0, '解析 Procreate 笔刷');

    const brushes = [];
    const warnings = [];
    const baseName = (fileName || 'brush').replace(/\.(brush|brushset)$/i, '');
    const entryByName = new Map();
    for (const e of entries) {
      if (!entryByName.has(e.name)) entryByName.set(e.name, e);
    }

    const trimRawEntriesForLarge = blob && blob.size > 256 * 1024 * 1024;
    function trimRawEntries(brush) {
      if (!trimRawEntriesForLarge || !brush) return;
      if (Array.isArray(brush._rawEntries)) {
        brush._rawEntries = brush._rawEntries.filter(e => !/^QuickLook\//i.test(e.name));
      }
      if (brush.dualSubBrush && Array.isArray(brush.dualSubBrush._rawEntries)) {
        brush.dualSubBrush._rawEntries = brush.dualSubBrush._rawEntries.filter(e => !/^QuickLook\//i.test(e.name));
      }
    }

    async function materializeEntries(list) {
      const out = [];
      const map = new Map();
      for (const e of list) {
        if (e.dir) {
          out.push(e);
          continue;
        }
        // 大文件模式下跳过纯缩略图，减少不必要 I/O 与内存占用
        if (trimRawEntriesForLarge && /(?:^|\/)QuickLook\//i.test(e.name)) continue;
        const data = await e.readData();
        const wrapped = { name: e.name, size: e.size, dir: false, data: () => data };
        out.push(wrapped);
        if (!map.has(e.name)) map.set(e.name, wrapped);
      }
      return { list: out, map };
    }

    if (/\.brushlibrary$/i.test(fileName) && entries.some(e => !e.dir && /\.brush$/i.test(e.name))) {
      const members = folderLibraryMembers(entries);
      if (!members) throw new Error('没有识别到完整的 Procreate 笔刷组，请按组分享 .brushset 后导入。');
      const budget = { inflated: 0, pixels: 0 };
      let deadline = Date.now();
      for (let idx = 0; idx < members.length; idx++) {
        if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
        const { group, stem, entry } = members[idx];
        const name = entry.name;
        const raw = await entry.readData();
        const files = readFolderLibraryMember({ name, data: () => raw }, budget);
        if (!files) throw new Error('笔刷文件不完整或不符合已支持的库结构：' + name + '。请按组分享 .brushset 后导入。');
        const b = readBrushFolder(files, '', opts.shapeResources, null, files, undefined, group);
        if (!b || (!b.tip && (b._rawShape || !NATIVE_BUILTIN_SHAPE_REFS.has(b.bundledShapePath)))) {
          throw new Error('无法完整读取这支笔刷的形状：' + name);
        }
        reportMissingAssets(b, warnings, true, opts.shapeResources);
        if (!b.name) b.name = stem;
        b._brushsetFolder = name;
        b._brushsetName = group;
        trimRawEntries(b);
        if (onBrushReady) onBrushReady(b, warnings);
        brushes.push(b);
        if (opts.onBrush) opts.onBrush(b, brushes.length, members.length);
        if (report) report(brushes.length / members.length, '解析 Procreate 笔刷');
        if (Date.now() >= deadline) { await tick(); deadline = Date.now() + 12; }
      }
      warnings.push('已按文件夹读取笔刷组，按文件顺序排列；未验证 iPad 内的显示顺序。');
      if (report) report(1, '解析 Procreate 笔刷');
      return { brushes, warnings, kind: 'brushlibrary', name: fileName.split(/[\\/]/).pop().replace(/\.brushlibrary$/i, '') };
    }

    if (entryByName.has('Brush.archive')) {
      const mat = await materializeEntries(entries);
      const b = readBrushFolder(mat.list, '', opts.shapeResources, mat.map, mat.list);
      if (b) {
        if (!b.name) b.name = baseName;
        reportMissingAssets(b, warnings, false, opts && opts.shapeResources);
        trimRawEntries(b);
        if (onBrushReady) onBrushReady(b, warnings);
        brushes.push(b);
      }
      if (report) report(1, '解析 Procreate 笔刷');
      return { brushes, warnings, kind: 'brush' };
    }

    // .brushset: top-level folders ordered by brushset.plist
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
    const plistInfo = plistEntry ? parseBrushsetPlist(await plistEntry.readData()) : null;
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
    let deadline = Date.now();
    for (const folder of orderedFolders) {
      if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
      autoIndex++;
      const prefix = folder + '/';
      const previous = brushes.length;
      try {
        const previousBrush = opts.reuseFolders && opts.reuseFolders.get(folder);
        let b;
        if (previousBrush) {
          b = Object.assign({}, previousBrush);
        } else {
          const mat = await materializeEntries(entriesByFolder.get(folder) || []);
          b = readBrushFolder(mat.list, prefix, opts.shapeResources, mat.map, mat.list, undefined, setName);
        }
        if (b) {
          if (!b.name) b.name = /^[0-9A-Fa-f-]{20,}$/.test(folder) ? (setName + ' ' + autoIndex) : folder;
          b._brushsetFolder = folder;
          b._brushsetName = setName;
          reportMissingAssets(b, warnings, true, opts && opts.shapeResources);
          trimRawEntries(b);
          if (onBrushReady) onBrushReady(b, warnings);
          brushes.push(b);
        }
      } catch (e) {
        warnings.push('解析失败 ' + folder + ': ' + e.message);
      }
      if (opts.onBrush && brushes.length > previous) opts.onBrush(brushes[previous], autoIndex, orderedFolders.length);
      if (report) report(orderedFolders.length ? autoIndex / orderedFolders.length : 1, '解析 Procreate 笔刷 ' + autoIndex + '/' + orderedFolders.length);
      if (Date.now() >= deadline) { await tick(); deadline = Date.now() + 12; }
    }
    if (!brushes.length) {
      warnings.push('brushset 中没有可转换的笔刷（可能全部使用默认圆头，或只含参数设置）');
    }
    if (report) report(1, '解析 Procreate 笔刷');
    return { brushes, warnings, kind: 'brushset', name: setName };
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

  // Parsed coverage includes the former inversion. A switch edit on the
  // same tip needs the source luminance and alpha: 255 - coverage would
  // turn transparent pixels opaque. A replacement already has its own mask.
  function editedShapeTip(brush, samePixels, applyFlip = true) {
    const tip = brush.tip;
    const library = brush.shapeFromLibrary && typeof tip?._pcInverted === 'boolean';
    if ((!library && !brush._rawShape?.length) ||
        !!brush.shapeInverted === (library ? tip._pcInverted : !!brush._rawNormalized?.shapeInverted)) return null;
    if (samePixels === undefined) samePixels = brush._rawTipState === util.brushFingerprint({tip:brush.tip});
    if (!samePixels) return null;
    let decoded;
    if (library) {
      // For 8-bit luminance the two rounded coverages sum to the source
      // alpha, including translucent pixels. Opaque libraries need no copy.
      const {w,h,_pcAlpha} = tip, rgba = new Uint8Array(tip.rgba);
      for (let i=0; i<w*h; i++) rgba[4*i+3] = (_pcAlpha ? _pcAlpha[i] : 255) - rgba[4*i+3];
      decoded = {w,h,rgba};
    } else decoded = decodeShape({data:() => brush._rawShape}, brush.shapeInverted);
    return decoded && applyFlip ? fixedTipFlip(decoded, brush) : decoded;
  }

  function tipRGBA(brush, opts) {
    const tip = brush.tip;
    if (!tip) return synthRoundTip(brush, 256, opts);
    if (tip.rgba) return fixedTipFlip({ w: tip.w, h: tip.h, rgba: tip.rgba }, brush);
    if (tip.data) {
      const w = tip.w, h = tip.h;
      const gray = util.tipGray8(tip);
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        const a = gray[i];
        rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = a;
      }
      return fixedTipFlip({ w, h, rgba }, brush);
    }
    return null;
  }

  // For a landscape sample, the native short axis can carry its aspect
  // without changing a single pixel. On iPad a 458 x 304 sample at 32%
  // matched a padded square when its slider was 32% * 304/458. Preserve
  // the square fallback if the Pencil floor leaves insufficient travel.
  function abrSampleGeometry(brush, mask) {
    if (!(mask.w > mask.h && mask.h > 0)) return;
    const roundness = brush.roundness ?? 100;
    if (!(roundness > 0 && roundness <= 100)) return;
    const projected = roundness * mask.h / mask.w;
    if ((brush.pressureSize ?? brush.pressure) && projected <= 100 * (brush.minSizeRatio ?? .05) &&
        !abrPressureGeometry({...brush, roundness:projected})) return;
    return {...brush, roundness:projected, _abrAspect:{roundness, angle:brush.angle || 0}};
  }

  // Inverse projection belongs to a destination that interprets the
  // dimensions of a rectangular sample. Ordinary Procreate reads must
  // report the real geometry in Brush.archive, even if a marker exists.
  function originalAbrGeometry(b, allowTurn) {
    const marker = b?._params?.brushConvAbrAspect;
    if (b?.source !== 'procreate' || typeof marker !== 'string' || marker.length > 512 ||
        !b._rawArchive?.length || !b._rawShape?.length || !b._rawNormalized ||
        !b.tip?.rgba || b.shapeInverted || b.shapeFromLibrary ||
        b.roundness !== b._rawNormalized.roundness || !Number.isFinite(b.angle)) return;
    let m;
    try { m = JSON.parse(marker); } catch (_) { return; }
    if ((m?.version !== 1 && m?.version !== 2) || !Number.isInteger(m.width) || !Number.isInteger(m.height) ||
        m.width !== b.tip.w || m.height !== b.tip.h || !(m.width > 0 && m.height > 0) ||
        !Number.isFinite(m.roundness) || !(m.roundness >= 0 && m.roundness <= 100) ||
        !Number.isFinite(m.angle) ||
        util.md5(b._rawShape) !== m.shape || b._rawTipState !== util.brushFingerprint({tip:b.tip})) return;
    const p = validatedNativeParams(b._rawArchive);
    if (!p || p.brushConvAbrAspect !== marker ||
        ['shapeRoundness','shapeAngle','shapeOrientation','shapeInverted','minSize','maxSize','paintSize'].some(k => p[k] !== b._params[k])) return;
    const turned = b.angle !== b._rawNormalized.angle || Math.abs(b.angle - m.angle) > .001 ||
      (m.direction !== undefined && Math.fround(p.shapeAngle) !== Math.fround(m.angle * Math.PI / 180));
    if (turned) {
      // Rotation about the stamp centre leaves its local axes unchanged.
      // Require the original coordinate frame. Older files omit direction.
      // Only accept local edits on those files if the disk angle is intact.
      if (!allowTurn || m.content || !Number.isFinite(b._rawNormalized.angle) ||
          p.shapeOrientation !== 1 || p.shapeAzimuth || p.shapeRandomise ||
          !Number.isFinite(p.shapeAngle) || directionControls.some(k => p[k] !== b._params[k]) ||
          ['dualOn','dynamicsControlAngle','bruRotationMode','angleFollowStroke','flipX','flipY']
            .some(k => b[k] !== b._rawNormalized[k]) ||
          (m.direction === undefined ? Math.abs(b._rawNormalized.angle - m.angle) > .001 :
            (m.direction !== 0 && m.direction !== 1) || m.direction !== p.shapeRotation)) return;
    }
    let width = m.width, height = m.height;
    if (m.version === 2) {
      // A reduced rectangular mask is stored on its integer grid; the
      // editable roundness retains the actual aspect before rounding.
      if (m.content !== undefined || m.fullRange !== undefined ||
          !Array.isArray(m.sample) || m.sample.length !== 2) return;
      [width,height] = m.sample;
      if (!Number.isInteger(width) || !Number.isInteger(height) ||
          !(width > m.width && width <= 8192 && height > 0 && height < width) ||
          !(m.width >= 64 && m.width <= 2048 && m.height > 1 && m.width > m.height) ||
          Math.round(height * m.width / width) !== m.height ||
          height * m.width === width * m.height) return;
    } else if (m.sample !== undefined) return;
    if (!m.content) {
      if (m.width > m.height && m.roundness > 0 &&
          Math.abs(b.roundness - m.roundness * height / width) <= .001)
        // Recover the authored degrees too. Float32 radians can move a
        // rotated sample across an interpolation boundary on re-export.
        return {roundness:m.roundness,angle:turned ? b.angle : m.angle};
      return;
    }
    // Restore only padding we wrote. Samples can have deliberately blank
    // borders inside the source rectangle. Never infer a crop from its ink.
    const {w,h,left,top,pixels,columns=1,rows=1} = m.content;
    if (![w,h,left,top].every(Number.isInteger) || w < 1 || h < 1 || w === h) return;
    const side = Math.max(w,h);
    const oddGap = (side-Math.min(w,h))%2 && m.fullRange === undefined;
    // A half-pixel margin is represented on a doubled short axis. At the
    // size cap that axis can instead be one pixel longer or shorter.
    function axis(size, span, copies) {
      if (size > 2048) return false;
      if (copies === 1 && size === side) return true;
      return oddGap && span < side && ((copies === 2 && size === side*2) ||
        (copies === 1 && Math.abs(size-side) === 1));
    }
    if (!axis(m.width,w,columns) || !axis(m.height,h,rows) ||
        left !== Math.floor((m.width-w*columns)/2) || top !== Math.floor((m.height-h*rows)/2) ||
        Math.abs(b.roundness - m.roundness) > .001) return;
    const rgba = new Uint8Array(4*w*h), mask = new Uint8Array(w*h);
    for (let y = 0; y < m.height; y++) {
      const row = Math.floor((y-top)/rows);
      for (let x = 0; x < m.width; x++) {
        const i = (y*m.width+x)*4, alpha = b.tip.rgba[i+3];
        if (x < left || x >= left+w*columns || row < 0 || row >= h) {
          if (alpha !== 0) return;
        } else {
          const k = row*w+(x-left)/columns;
          // Only remove exact duplicate rows or columns from our output.
          if (columns === 2 && alpha !== b.tip.rgba[i+7]) return;
          if (rows === 2 && (y-top)%2 && alpha !== mask[k]) return;
          mask[k] = alpha;
          if (columns === 2) {
            for (let c=0; c<4; c++) rgba[4*k+c] = b.tip.rgba[i+c];
            x++;
          }
        }
      }
      if (columns === 1 && row >= 0 && row < h && (y-top)%rows === 0) {
        const i = (y*m.width+left)*4;
        rgba.set(b.tip.rgba.subarray(i,i+w*4),row*w*4);
      }
    }
    if (util.md5(mask) !== pixels) return;
    const geometry = {tip:{w,h,rgba}, roundness:m.roundness, angle:m.angle};
    if (Number.isFinite(m.fullRange) && m.fullRange >= 100 && m.fullRange <= 1000 &&
        b.scatterOn && b.scatterBothAxes && b.scatterPct === b._rawNormalized.scatterPct &&
        Math.abs(b.scatterPct*2 - m.fullRange) <= .001 && p.plotJitter === p.plotJitterLongitudinal &&
        p.plotJitter === b._params.plotJitter && p.plotJitterLongitudinal === b._params.plotJitterLongitudinal)
      geometry.scatterPct = m.fullRange;
    return geometry;
  }

  // Procreate 5.4.15, Dots D01–D06: invert the native minimum
  // (150/256 percent plus half a pixel) and diagonal for static samples.
  // Bound the correction to keep a positive input below one canvas pixel
  // unchanged and a larger one at least one pixel, without a jump to zero.
  function abrSingleSlider(pct, size, transverse = false) {
    // PS 27.2 single-axis offsets are close to uniform on [-R,R].
    // Procreate 5.4.15 still clusters near the path with the second
    // axis off. Model the absolute offset as U*|sin(theta)|, uniform U
    // on [0,1] and uniform angle. Its CDF 2*(asin x+x*acosh(1/x))/pi
    // reaches .95 at x=.8154263821. Widen by 1/x before calibration:
    // about 95% of centres stay in the PS range. This approximates the
    // distribution, and does not apply to pitch or two-axis jitter.
    if (transverse) pct *= 1.2263522765616182;
    const corrected = (size*(pct-150/256)-50)/(size+Math.SQRT1_2);
    return Math.max(Math.min(pct,100/size),corrected);
  }

  // Only lateral offsets: one stamp advances by the unscattered nominal
  // step. Keep the physical interval until the target applies its units.
  function sparseLateralPitchPx(b, opts) {
    if (!(b.spacingPct > 100 && b.source === 'procreate') ||
        b._rawNormalized?.source !== 'procreate' || !b._params ||
        !(b._rawArchive?.length >= 8) || util.ascii(b._rawArchive, 0, 8) !== 'bplist00' ||
        b.dualOn || b.dualSubBrush || b.dualTip || b.dualBrush || b._bruExtra ||
        b.bruDualRefUuid || b._nativeArchiveBackup || b._procreateDualBridge || b._pcStampConflict ||
        b._params.brushConvGoPressure === '1' || b._params.shapeRandomise || b._params.shapeScatterRoll ||
        b._params.shapeRoll || b._params.shapeAzimuth || opts?.spacingOverride > 0 ||
        !b.scatterOn || b.scatterBothAxes || b.scatterCount !== 1 ||
        b.countJitterPct || b.spacingJitterPct || b.roundness !== 100 || b.roundnessJitterPct ||
        b.tipSource !== 'shape' || !(b.tip?.w > 0 && b.tip.w === b.tip.h) || b.hasTexture ||
        b._pcLinkedSecondary || opts?.referenceFrame === 'legacy' ||
        opts?.forceRebuild || opts?.fidelity === false || !(b.sizePx > 0)) return;
    const base = b._rawNormalized;
    if (['spacingPct','sizePx','scatterOn','scatterBothAxes','scatterCount','scatterPct','roundness']
        .some(key => b[key] !== base[key])) return;
    const p = validatedNativeParams(b._rawArchive);
    if (!p || p.plotSpacingVersion !== 1 || !(p.plotSpacing > 0) ||
        Math.abs(p.plotSpacing * Math.SQRT2 * 100 - b.spacingPct) > 1e-4 ||
        !(p.plotJitter > 0) || p.plotJitterLongitudinal || p.plotSpacingJitter || p.plotSpacingSpeed ||
        p.shapeRotation || p.shapeRoundness !== 1 || p.shapeCountJitter ||
        p.shapeCountRoll || p.shapeCountTilt || p.plotJitterRoll || p.plotJitterTilt) return;
    // iPad Procreate 5.4.15: the slider offset precedes the diagonal
    // scale, and the final half-pixel offset applies to the canvas.
    return (p.plotSpacing + 1.5 / 256) * (Math.SQRT2 * b.sizePx + 1) + 0.5;
  }

  // On Procreate 5.4.15 single-stamp lines the 1.5/256 offset acts
  // on the plotSpacing slider before diagonal scaling. The effective
  // step in pixels is (slider + 1.5/256) * (sqrt(2)*diameter + 1) + .5.
  // Return a diameter percentage, before applying archive size limits.
  function inverseSamplePitch(pct, size) {
    return (size*pct - 50)/(size+Math.SQRT1_2) - Math.SQRT2*150/256;
  }

  // Preserve the Photoshop bridge's one-pixel guard and prior projections
  // so a slider edit cannot be mistaken for its original spacing.
  function abrSinglePitch(pct, size, measured) {
    if (!measured) return abrSingleSlider(pct, size);
    return Math.max(Math.min(pct,100/size),inverseSamplePitch(pct, size));
  }

  // Fixed diameter, including the spacing-dependent size cap.
  // A zero slider still gives a physical step on the iPad. When that
  // exceeds the PS short-edge pitch, approximate the missing deposits
  // by an integral count. Use one canvas pixel as the smallest target
  // step we can resolve. Never infer an unbounded subpixel dab rate.
  function abrSprayCount(size, pitch) {
    if (!(size > 0 && size <= 4096) || ![3,4].includes(pitch.length)) return 1;
    const [spacing,short,long] = pitch;
    const target = Math.max(1,size * spacing * short / long / 100);
    const minimum = .5 + (Math.SQRT2*size+1)*(1.5/256+sizeSpacingFloor(size));
    // Limit the approximation to a second dab. At large diameters
    // the physical floor alone can suggest extreme counts.
    return minimum / target >= 1.5 ? 2 : 1;
  }

  // A short pitch limits the active brush diameter to
  // 256 * (1 + 15 * min(1, plotSpacing/.02)). Retain the 0.05% minimum
  // used by the Adobe bridge. Round the lower bound UP to a writable
  // float32 slider value so a round-trip cannot fall below either limit.
  function sizeSpacingFloor(diameter) {
    return Math.max(0, (Math.fround(diameter / 256) - 1) * .02 / 15);
  }
  function abrPitchForSize(amount, diameter) {
    const scale = 100 * PROCREATE_SPACING_SCALE;
    const minimum = Math.max(.05 / scale, sizeSpacingFloor(diameter));
    if (amount >= .05 && Math.fround(amount / scale) >= minimum) return amount;
    const bound = Float32Array.of(minimum);
    if (bound[0] < minimum) new Uint32Array(bound.buffer)[0]++;
    return bound[0] * scale;
  }

  // The minimum archive range can exceed a small sampled layer's
  // diameter. A 42 px secondary may use a 64 px ceiling. Retain the
  // actual ratio only for a fully verified pair on this export. The
  // private token cannot come from a parsed archive or a JSON option.
  const restoredPair = Symbol('restored sampled layers');
  function restoredAbrDualRatio(b) {
    const pair = b?.[restoredPair], sub = b?.dualSubBrush, alias = b?.dualBrush;
    if (!pair || !sub || !alias || !b.dualOn || b.source !== 'procreate' ||
        b._rawArchive !== pair.main || sub._rawArchive !== pair.secondary ||
        b.tip !== pair.tip || b.dualTip !== pair.dual || sub.tip !== pair.dual ||
        b.dualBlendMode !== pair.mode || alias.blend !== pair.mode ||
        !(b.sizePx > 0 && Number.isFinite(b.sizePx)) || !Number.isFinite(sub.sizePx) ||
        alias.diameter !== sub.sizePx || alias.angle !== sub.angle || alias.roundness !== sub.roundness ||
        Math.abs(alias.diameter/b.sizePx-pair.ratio) > 1e-6) return;
    return pair.ratio;
  }

  // A newly imported file has no memory of the previous import's sliders.
  // Compare the stored native values at the archive's single precision.
  // Earlier files bound unrelated sliders into each digest. Keep checking
  // those exact digests. New projections bind each quantity to its own
  // controls so count, random flips and a fixed angle remain editable.
  const priorScatterControls = [
    'plotJitter','plotJitterLongitudinal','shapeCount','shapeCountJitter',
    'shapeAngle','shapeOrientation','shapeRoundness','shapeRotation','shapeScatter',
    'shapeAzimuth','shapeRandomise','shapeFlipXJitter','shapeFlipYJitter'
  ];
  const priorRotationControls = ['shapeScatter','shapeAngle','shapeRotation','shapeOrientation','shapeRandomise','shapeAzimuth'];
  const directionControls = ['shapeRotation','shapeOrientation','shapeRandomise','shapeAzimuth'];
  const scatterControls = ['plotJitter','plotJitterLongitudinal','shapeRoundness',...directionControls];
  const rotationControls = ['shapeScatter',...directionControls];
  const countControls = ['shapeCount','shapeCountJitter','paintSize','minSize','maxSize'];
  const intervalControls = ['plotSpacing','plotSpacingSpeed','plotSpacingJitter'];
  const restoredInterval = Symbol('restored spacing interpolation');
  function restoredAbrInterpolation(brush) { return brush[restoredInterval]; }
  const restoredRotation = Symbol('restored rotation');
  function restoredAbrRotation(brush) { return brush[restoredRotation]; }
  const depositControls = ['shapeCount','shapeCountJitter','plotJitter','plotJitterLongitudinal',
    'plotSpacing','plotSpacingJitter','paintSize','minSize','maxSize','shapeRoundness',
    'dualBlendMode','grainBlendMode','textureApplication'];
  function scatterSignature(params, keys = scatterControls) {
    const controls = keys.map(k => typeof params[k] === 'number' ? Math.fround(params[k]) : params[k]);
    return util.md5(util.utf8Encode(JSON.stringify(controls)));
  }

  // Only a linked, unchanged Photoshop projection can expand a scatter
  // half-range. Detached Sub01 files and independent native jitter pairs
  // have no such relationship. Check the two layers separately.
  function restoreAbrScatter(source, brush, opts) {
    const result = restoreAbrScatterControls(source, brush, opts);
    const marker = source?._params?.brushConvAbrFit;
    if (typeof marker !== 'string' || marker.length > 384 || source.source !== 'procreate' ||
        opts?.referenceFrame === 'legacy' || opts?.fidelity === false || opts?.forceRebuild ||
        !source.dualOn || !source._rawNormalized || !source._rawShape?.length ||
        !source._rawArchive?.length || !source._rawSubArchive?.length) return result;
    // The forward fit affects the shared slider and both advances.
    // Bind the inverse to the two exported shapes and native controls.
    // A changed archive falls back to its current values. Local slider
    // edits take priority individually, even while exporting a whole set.
    const sub = source.dualSubBrush, d = source.dualBrush;
    if (!result.dualBrush || !d || !sub?._rawNormalized || !sub._rawArchive?.length ||
        !sub._rawShape?.length || !result.dualSubBrush || source.shapeInverted ||
        source._rawTipState !== util.brushFingerprint({tip:source.tip}, new WeakMap()) ||
        source._rawDualTipState !== util.brushFingerprint({tip:source.dualTip}, new WeakMap()) ||
        sub._rawTipState !== util.brushFingerprint({tip:sub.tip}, new WeakMap())) return result;
    let fit;
    try { fit = JSON.parse(marker); } catch (_) { return result; }
    if (fit?.version !== 1 || !Array.isArray(fit.request) || fit.request.length !== 5 ||
        !fit.request.every(Number.isFinite) || fit.shape !== util.md5(source._rawShape) ||
        fit.mask !== util.md5(sub._rawShape) || fit.child !== util.md5(source._rawSubArchive) ||
        fit.child !== util.md5(sub._rawArchive)) return result;
    const p = validatedNativeParams(source._rawArchive);
    if (p?.importedFromABR !== true || marker !== p.brushConvAbrFit ||
        fit.controls !== scatterSignature(p,depositControls) ||
        depositControls.some(k => p[k] !== source._params[k])) return result;
    const [size, diameter, step, maskStep, spread] = fit.request;
    const initial = source._rawNormalized, mask = sub._rawNormalized;
    if (!(size >= 64 && size <= 4096 && diameter >= 1 && diameter <= 4096 &&
          step > 0 && step <= 1000 && maskStep > 0 && maskStep <= 1000 &&
          spread >= 0 && spread <= 1000)) return result;
    const restored = {...result,dualBrush:{...result.dualBrush},dualSubBrush:{...result.dualSubBrush}};
    if (source.sizePx === initial.sizePx && d.diameter === mask.sizePx && sub.sizePx === mask.sizePx) {
      restored.sizePx = size;
      restored.dualBrush.diameter = restored.dualSubBrush.sizePx = diameter;
    }
    if (source.spacingPct === initial.spacingPct) restored.spacingPct = step;
    if (d.spacing === mask.spacingPct && sub.spacingPct === mask.spacingPct)
      restored.dualBrush.spacing = restored.dualSubBrush.spacingPct = maskStep;
    if (spread && source.scatterOn && !source.scatterBothAxes &&
        source.scatterPct === initial.scatterPct && Math.abs(initial.scatterPct * 4 - spread) < .001)
      restored.scatterPct = spread;
    return restored;
  }

  function restoreAbrScatterControls(source, brush, opts) {
    const marker = source?._params?.brushConvAbrScatter;
    // Two fitted pitch checks and unrounded fractional controls can
    // exceed 512 characters. Keep the old bound for the prior form.
    if (typeof marker !== 'string' || marker.length > 640 || source.source !== 'procreate' ||
        !source._rawShape?.length || !source._rawArchive?.length || !source._rawNormalized ||
        opts?.referenceFrame === 'legacy' || opts?.fidelity === false || opts?.forceRebuild ||
        source._rawTipState !== util.brushFingerprint({tip:source.tip}, new WeakMap())) return brush;
    let m;
    try { m = JSON.parse(marker); } catch (_) { return brush; }
    if (m?.version !== 1 || m.shape !== util.md5(source._rawShape) ||
        (marker.length > 512 && ![m.primary,m.secondary].some(layer =>
          Array.isArray(layer?.pitch) && layer.pitch.length === 4))) return brush;
    const p = validatedNativeParams(source._rawArchive);
    if (p?.importedFromABR !== true || p.brushConvAbrScatter !== marker || p.shapeInverted ||
        source.shapeInverted || source.shapeFromLibrary) return brush;

    // Rotation and positional jitter can be edited independently. Only
    // restore the original percentage if the exported rotation still matches.
    const rot = m.rotation;
    function matches(saved, keys, prior) {
      const checked = saved === scatterSignature(p,keys) ? keys :
        saved === scatterSignature(p,prior) ? prior : null;
      return checked && checked.every(k => p[k] === source._params[k]);
    }
    // Two coincident deposits are decoded as an active Count. Restore
    // the unscattered PS brush only for the unchanged paired controls.
    if (m.secondary?.paperDabs && source.dualOn && source.dualSubBrush &&
        source._rawSubArchive?.length && m.secondary.archive === util.md5(source._rawSubArchive) &&
        p.dualBlendMode === 11 && p.grainBlendMode === 11 && p.textureApplication === 1 &&
        !p.plotJitter && !p.plotJitterLongitudinal && nativePlotJitter(p).scatterCount === 2 &&
        m.secondary.paperDabs === scatterSignature(p,depositControls) &&
        depositControls.every(k => p[k] === source._params[k]) &&
        ['scatterOn','scatterCount','scatterPct','scatterBothAxes','countJitterPct','spacingPct']
          .every(k => source[k] === source._rawNormalized[k]))
      brush = {...brush, scatterOn:false, scatterCount:1};
    // An older archive without this digest has no evidence that the user
    // disabled PS interpolation. Never infer it from the slider alone.
    if (m.noInterval && !m.secondary && !source.dualOn && !source.dualSubBrush &&
        !(opts?.spacingOverride > 0) && source.spacingPct === source._rawNormalized.spacingPct &&
        source.spacingJitterPct === source._rawNormalized.spacingJitterPct &&
        m.noInterval === scatterSignature(p,intervalControls) &&
        intervalControls.every(k => p[k] === source._params[k]))
      brush = {...brush,[restoredInterval]:false};
    if (rot && matches(rot.controls,rotationControls,priorRotationControls) &&
        ['angleJitterDeg','angleFollowStroke','dynamicsControlAngle','bruRotationMode','procreateRotationScatterPct']
          .every(k => source[k] === source._rawNormalized[k]) &&
        Number.isFinite(rot.pct) && rot.pct > 0 && rot.pct <= 100 &&
        (Math.fround(p.shapeScatter) === Math.fround(rot.pct / 50) ||
         // Earlier exports capped the native value at one. Only accept
         // that value if the saved signature and all controls still match.
         (rot.pct > 50 && rot.pct < 100 && p.shapeScatter === 1))) {
      brush = {...brush, [restoredRotation]:rot.pct};
    }

    // The shared options include BRU's scatterScale and GoPaint's scatter.
    // Neither is an Adobe override. Respect the edited model itself.
    const validRange = n => Number.isFinite(n) && n >= 0 && n <= 1000;
    const sameGeometry = b => ['roundness','angleFollowStroke','dynamicsControlAngle','bruRotationMode',
      'roundnessJitterPct','flipX','flipY'].every(k => b[k] === b._rawNormalized[k]);
    const validProjection = (b, params, amplitude, along, skipGeometry = false) =>
      b._rawNormalized.scatterOn && (amplitude === 0
        ? !b._rawNormalized.scatterBothAxes && b._rawNormalized.scatterCount > 1
        : params.plotJitter > 0) &&
      Math.abs(b._rawNormalized.scatterPct - amplitude) <= .001 &&
      (skipGeometry || sameGeometry(b)) &&
      (along === undefined
        ? params.plotJitterLongitudinal === (b._rawNormalized.scatterBothAxes ? params.plotJitter : 0)
        : b._rawNormalized.scatterBothAxes &&
          Math.abs(params.plotJitterLongitudinal * PLOT_JITTER_PCT_PER_UNIT - along) <= .001) &&
      params.plotJitter === b._params.plotJitter && params.plotJitterLongitudinal === b._params.plotJitterLongitudinal &&
      Math.abs(params.plotJitter * PLOT_JITTER_PCT_PER_UNIT - amplitude) <= .001;
    const diameter = m.primary?.diameter;
    const singleSample = diameter !== undefined && !m.secondary && !source.dualOn &&
      m.primary.roundness === 100 && Number.isFinite(diameter) && diameter > 0 && diameter <= 4096;
    if (diameter !== undefined && !singleSample) return brush;
    const measured = m.primary?.measuredStep;
    if (measured !== undefined && (measured !== true || !singleSample ||
        m.primary.range !== undefined || source._rawNormalized.scatterOn)) return brush;
    function originalSpacing(b, params, pitch, roundness, synced = false) {
      const single = !m.secondary && b === source && !source.dualOn && !source.dualSubBrush && !source.dualTip;
      if ((!single && (!source.dualOn || !source.dualBrush?.enabled || !source.dualSubBrush || !source.dualTip)) ||
          !Array.isArray(pitch) || ![3,4].includes(pitch.length) || opts?.spacingOverride > 0 ||
          b.spacingPct !== b._rawNormalized.spacingPct || b._params.plotSpacing !== params.plotSpacing) return;
      const [spacing,short,long] = pitch;
      if (!Number.isFinite(spacing) || spacing < 1 || spacing > 1000 || !Number.isInteger(short) ||
          !Number.isInteger(long) || short <= 0 || short > long || long > 8192) return;
      const raw = spacing * short / long * roundness / 100;
      const amount = singleSample ? abrSinglePitch(raw,diameter,measured) : raw;
      const scale = 100 * PROCREATE_SPACING_SCALE;
      const stored = Math.fround(params.plotSpacing);
      // A synchronized layer must have been shortened, never raised
      // to a size floor. Its archive and measured distance were checked.
      if (synced && pitch.length === 3 && stored <= Math.fround(amount / scale) &&
          Math.abs(b.spacingPct - stored * scale) <= .001) return spacing;
      if (pitch.length === 4) {
        // Fitted points are distinct from the unmodified three-field
        // projection. Never restore one using the other as a fallback.
        const fitted = pitch[3];
        if (fitted === stored && fitted * scale > amount && fitted * scale >= .05 &&
            fitted * scale <= abrPitchForSize(.05,4096) && Math.abs(b.spacingPct - fitted * scale) <= .001)
          return spacing;
        return;
      }
      if (amount >= .05 && Math.abs(b.spacingPct - amount) <= .001 &&
          stored === Math.fround(amount / scale)) return spacing;
    }
    const main = m.primary;
    // This projection uses the rasterized PS width. Check the original
    // slider independently so a manual pitch edit is never undone.
    function portraitPitchMatches() {
      if (main.range === undefined)
        return !source._rawNormalized.scatterOn && matches(main.controls,scatterControls,priorScatterControls);
      if (!singleSample || main.portrait !== diameter || !validRange(main.range) ||
          main.range < 100 || !sameGeometry(source)) return false;
      // The step depends on the rasterized tip, not on Count or the two
      // scatter sliders. Verify the saved direction and roundness with
      // the original projection. Never write it into the edited brush.
      const jitter = abrSingleSlider(main.range,diameter)/(2*PLOT_JITTER_PCT_PER_UNIT);
      const original = {...p, plotJitter:jitter, plotJitterLongitudinal:jitter};
      return main.controls === scatterSignature(original) &&
        scatterControls.every(k => p[k] === source._params[k]);
    }
    if (main?.portrait !== undefined && !m.secondary &&
        portraitPitchMatches() &&
        !(opts?.spacingOverride > 0) &&
        source.spacingPct === source._rawNormalized.spacingPct && p.plotSpacing === source._params.plotSpacing &&
        main.roundness === 100 &&
        Math.abs(brush.roundness-100) <= .001 && Array.isArray(main.pitch) && main.pitch.length === 3) {
      const [spacing,w,h] = main.pitch, size = main.portrait;
      if (Number.isInteger(w) && Number.isInteger(h) && w > 0 && w < h && h <= 8192 &&
          Number.isFinite(size) && size > 0 && size <= 4096 && Number.isFinite(spacing) &&
          spacing >= 1 && spacing <= 1000) {
        // The dense Initial Direction projection is limited to one pixel.
        const raw = Math.max(m.angle?.initial ? 100/size : 0, spacing * Math.max(1,Math.round(size*w/h)) / size);
        const amount = abrPitchForSize(inverseSamplePitch(raw,size), size);
        if (Math.fround(p.plotSpacing) === Math.fround(amount/(100*PROCREATE_SPACING_SCALE)) &&
            Math.abs(source.spacingPct-amount) <= .001) brush = {...brush,spacingPct:spacing};
      }
    }
    // A single stamp can project only its spacing. A scattered Smudge
    // also retains both native jitter sliders, without a range projection.
    if (main?.pitch && main.portrait === undefined && main.range === undefined && !m.secondary && !source.dualOn &&
        (!source._rawNormalized.scatterOn || (main.drag === true && source.scatterBothAxes &&
          source.scatterCount === 1 && p.smudgeOpacity > 0)) && main.roundness === 100 &&
        Math.abs(brush.roundness-100) <= .001 && matches(main.controls,scatterControls,priorScatterControls)) {
      const spacing = originalSpacing(source, p, main.pitch, main.roundness);
      if (spacing) brush = {...brush,spacingPct:spacing};
    }
    function primaryProjection() {
      if (main.half === true) return validProjection(source,p,main.range / 2,undefined,true);
      if (!singleSample) return validProjection(source,p,main.range * 50 / main.roundness);
      // Earlier diameter-based exports used the same radius on either
      // axis. The saved signature below must match both active sliders
      // before either projection can restore an original percentage.
      return validProjection(source,p,abrSingleSlider(main.range,diameter)/2) ||
        (source._rawNormalized.scatterBothAxes === false &&
          validProjection(source,p,abrSingleSlider(main.range,diameter,true)/2));
    }
    const mainRoundOk = main?.half === true || (Number.isFinite(main?.roundness) &&
        main.roundness > 0 && main.roundness <= 100 && Math.abs(main.roundness - brush.roundness) <= .001);
    if (validRange(main?.range) && mainRoundOk &&
        matches(main.controls,scatterControls,priorScatterControls) &&
        primaryProjection()) {
      if (['scatterPct','scatterOn','scatterBothAxes','dynamicsControlScatter']
          .every(k => source[k] === source._rawNormalized[k])) {
        brush = {...brush,scatterPct:main.range,scatterBothAxes:main.range === 0 || source.scatterBothAxes};
        // Procreate has no separate pressure slider for positional
        // scatter. Reconnect it only to the same unedited PS span.
        if (main.pressure === true && source.dualOn && source.dualBlendMode === 20 &&
            p.dualBlendMode === 20 && opts?.pressure !== false) brush.dynamicsControlScatter = 2;
      }
      const spacing = main.portrait === undefined && originalSpacing(source, p, main.pitch, main.roundness);
      if (spacing) {
        brush = {...brush,spacingPct:spacing};
        if (main.extraDabs && main.extraDabs === scatterSignature(p,countControls) &&
            !m.secondary && !source.dualOn && !singleSample && source.dynamicsControlAngle === 6 &&
            source.scatterBothAxes && source.scatterOn && main.range >= 100 && main.roundness === 100 &&
            ['scatterCount','countJitterPct','dynamicsControlCount','sizePx','scatterPct']
              .every(k => source[k] === source._rawNormalized[k]) &&
            source.scatterCount > 1 && source.scatterCount === abrSprayCount(source.sizePx,main.pitch))
          brush.scatterCount = 1;
      }
    }

    const link = m.secondary, sub = source.dualSubBrush, alias = source.dualBrush;
    if (typeof link?.flip !== 'boolean' || (link.range !== undefined && !validRange(link.range)) ||
        !source.dualOn || !source.dualTip || !alias?.enabled || !sub?._rawArchive?.length ||
        !sub._rawShape?.length || !sub._rawNormalized || !sub._params ||
        !source._rawSubArchive?.length || util.md5(sub._rawArchive) !== link.archive ||
        (source._rawSubArchive !== sub._rawArchive && util.md5(source._rawSubArchive) !== link.archive) ||
        util.md5(sub._rawShape) !== link.shape || alias.blend !== source.dualBlendMode ||
        alias.diameter !== sub.sizePx || alias.flipX || alias.flipY ||
        source._rawDualTipState !== util.brushFingerprint({tip:source.dualTip},new WeakMap()) ||
        (alias.tip && alias.tip !== sub.tip && sub._rawTipState !== util.brushFingerprint({tip:alias.tip},new WeakMap())) ||
        ['angle','roundness'].some(k => alias[k] !== sub[k])) return brush;
    // A changed Sub01 archive or bitmap invalidates the pair. For local
    // slider edits, verify all other fields against the original import
    // and restore each untouched control on its own.
    const before = sub._rawNormalized, base = {...sub};
    for (const k of ['spacingPct','scatterOn','scatterBothAxes','scatterPct','scatterCount',
        'countJitterPct','flipXJitter','flipYJitter']) base[k] = before[k];
    if (sub._rawBrushState !== util.brushFingerprint(base,new WeakMap())) return brush;
    const child = validatedNativeParams(sub._rawArchive);
    if (!child) return brush;
    const roundness = link.roundness ?? 100;
    const size = a => a.minSize + (a.maxSize - a.minSize) * a.paintSize;
    const count = nativePlotJitter(p).scatterCount;
    const raised = link.range > 0 && link.primaryCount === count &&
      before.scatterCount > count && before.scatterCount <= 6;
    function secondaryProjection() {
      if (link.half === true) return validProjection(base,child,link.range / 2,undefined,true);
      if (!raised || child.plotJitter === child.plotJitterLongitudinal)
        return validProjection(base,child,link.range * 50 / roundness);
      // Only the paired sparse mask may have a wider transverse axis.
      // Check that its original outer edge reaches the primary centres.
      const reach = main?.range * size(p) / size(child) - 100;
      let span = reach;
      if (before.scatterCount === 6) {
        // Recheck the coverage limit from the unchanged secondary.
        // Odd centring can duplicate rows or columns, never both.
        const {w,h,rgba} = base.tip, side = link.pitch?.[2];
        if (!(side > 0 && side <= 2048) || !rgba || !(child.plotSpacing > 0)) return false;
        const copies = w === side*2 || h === side*2 ? 2 : 1;
        let sum = 0;
        for (let i=3; i<rgba.length; i+=4) sum += rgba[i];
        const area = sum / (255 * side * side * copies);
        span = Math.min(reach, 600 * area / (Math.LN2 * child.plotSpacing * Math.SQRT2));
      }
      return link.perDab === 1 && p.dualBlendMode === 20 && roundness === 100 &&
        validRange(main?.range) && span >= link.range - .001 && reach <= 1000.001 &&
        validProjection(base,child,span/2,link.range/2);
    }
    const subRoundOk = link.half === true || (Number.isFinite(roundness) &&
        roundness > 0 && roundness <= 100 && Math.abs(brush.dualBrush.roundness-roundness) <= .001);
    if (link.range !== undefined && (!subRoundOk || !secondaryProjection())) return brush;
    const updated = {...brush.dualBrush};
    if (link.range !== undefined) {
      if (['scatterOn','scatterBothAxes','scatterPct'].every(k => sub[k] === before[k] && alias[k] === before[k]))
        Object.assign(updated, {scatterPct:link.range,
          scatterBothAxes:link.range === 0 || before.scatterBothAxes, bothAxes:link.range === 0 || before.scatterBothAxes});
    }
    // A stationary Hard Mix mask has a pitch but no scatter range.
    // Its archive, artwork and live spacing are checked independently.
    const stationary = link.range === undefined && roundness === 100 && sub.roundness === 100 &&
      !child.plotJitter && !child.plotJitterLongitudinal;
    if (link.range !== undefined || stationary) {
      // Check both layers in the original files before restoring an
      // independent Adobe step and count. Local edits win per control.
      const step = a => a.plotSpacing * size(a);
      const paired = link.perDab === 1 && main?.range > 0 &&
        (link.range > 0 || (stationary && link.flip && before.scatterCount === 1)) &&
        p.dualBlendMode === 20 && source.dualBlendMode === 20 &&
        p.shapeRoundness === 1 && child.shapeRoundness === 1 &&
        step(p) > 0 && Math.abs(step(child) / step(p) - 1) < 1e-5 &&
        [1,2].includes(count) && (count === before.scatterCount || raised);
      const spacing = originalSpacing(sub, child, link.pitch, roundness, paired);
      if (spacing && alias.spacing === sub.spacingPct) updated.spacing = spacing;
      if (paired && alias.count === undefined && alias.scatterCount === before.scatterCount &&
          sub.scatterCount === before.scatterCount) {
        updated.count = updated.scatterCount = link.perDab;
        // An enabled PS scatter panel can have zero spread. Keep the
        // original switch only when no native or local edit replaced it.
        if (stationary && alias.useScatter === undefined && alias.bothAxes === undefined &&
            ['scatterOn','scatterBothAxes','scatterPct'].every(k => sub[k] === before[k] && alias[k] === before[k]))
          updated.useScatter = true;
      }
    }
    if (link.flip === true && alias.flip === undefined && alias.flipXJitter && alias.flipYJitter &&
        sub.flipXJitter && sub.flipYJitter && child.shapeFlipXJitter && child.shapeFlipYJitter) updated.flip = true;
    return {...brush, dualBrush:updated};
  }

  // Use the stored PS coordinates only while this exact projection is
  // active. Older output, native iPad archives and manual rotations do
  // not carry a matching conversion, even with importedFromABR set.
  function originalAbrAngle(b, opts) {
    const marker = b._params?.brushConvAbrScatter;
    if (typeof marker !== 'string' || marker.length > 512 || !b._rawNormalized ||
        !b._rawArchive?.length || !b._rawShape?.length || b.shapeInverted || b.shapeFromLibrary ||
        opts?.referenceFrame === 'legacy' || opts?.forceRebuild || opts?.fidelity === false ||
        ['angle','angleFollowStroke','dynamicsControlAngle','bruRotationMode','flipX','flipY']
          .some(k => b[k] !== b._rawNormalized[k])) return;
    let link;
    try { link = JSON.parse(marker); } catch (_) { return; }
    const a = link?.angle;
    if (link?.version !== 1 || !Number.isFinite(a?.degrees) || (!a.degrees && !a.initial) || Math.abs(a.degrees) >= 180 ||
        ![0,1].includes(a.direction) || link.shape !== util.md5(b._rawShape) ||
        b._rawTipState !== util.brushFingerprint({tip:b.tip}, new WeakMap())) return;
    const p = validatedNativeParams(b._rawArchive);
    if (a.initial !== undefined && (a.initial !== true || a.direction !== 0 || p?.shapeScatter !== 0 ||
        b.angleJitterDeg !== 0 || b.procreateRotationScatterPct !== 0 || b.tiltAngleDyn)) return;
    if (p?.importedFromABR !== true || p.brushConvAbrScatter !== marker ||
        p.shapeOrientation !== 1 || p.shapeRotation !== a.direction || p.shapeAzimuth ||
        p.shapeInverted || p.shapeRandomise || p.oriented !== true ||
        [...directionControls,'oriented','shapeAngle'].some(k => b._params[k] !== p[k]) ||
        Math.abs(b.angle + a.degrees) > .001 ||
        Math.fround(p.shapeAngle) !== Math.fround(-a.degrees * Math.PI / 180)) return;
    return a;
  }

  function restoreAbrSampleAspect(brush, allowTurn = false, opts, keepAngle = false) {
    if (brush?.source !== 'procreate') return brush;
    const main = originalAbrGeometry(brush, allowTurn);
    const angle = keepAngle ? undefined : originalAbrAngle(brush, opts);
    let result = main ? {...brush,...main} : brush;
    // originalAbrGeometry has verified the entire padded image and its
    // source rectangle. Bind spacing to the recovered pixels from here on.
    if (main?.tip && brush._params?.brushConvBruStamp)
      result[restoredBruTip] = util.brushFingerprint({tip:main.tip}, new WeakMap());
    if (angle) {
      result = {...result,angle:angle.degrees};
      if (allowTurn && angle.initial) result.dynamicsControlAngle = 5;
    }
    const sub = brush.dualSubBrush, alias = brush.dualBrush;
    if (!brush.dualOn || !sub?._params?.brushConvAbrAspect || !brush.dualTip ||
        !alias || alias.roundness !== sub.roundness ||
        brush._rawDualTipState !== util.brushFingerprint({tip:brush.dualTip}) ||
        (alias.tip && alias.tip !== sub.tip && sub._rawTipState !== util.brushFingerprint({tip:alias.tip}))) return result;
    let layer = sub;
    if (alias.angle !== sub.angle) {
      const before = sub._rawNormalized?.angle;
      if (!allowTurn || !Number.isFinite(before) || (alias.angle !== before && sub.angle !== before)) return result;
      if (sub.angle === before) layer = {...sub,angle:alias.angle};
    }
    const child = originalAbrGeometry(layer, allowTurn);
    if (!child) return result;
    const restored = {...result, dualTip:child.tip || brush.dualTip, dualBrush:{...alias,...child},
      dualSubBrush:{...sub,...child}};
    if (main && brush._params.importedFromABR && !brush.hasTexture && !sub.hasTexture &&
        !brush._bruExtra && !sub._bruExtra && alias.enabled && alias.diameter === sub.sizePx &&
        brush.sizePx > 0 && sub.sizePx > 0 && sub.sizePx/brush.sizePx >= .05 && sub.sizePx/brush.sizePx <= 4 &&
        !sub.scatterOn && !(sub.scatterCount > 1) && !sub.angleJitterDeg && !sub.sizeJitterPct &&
        brush._rawBrushState === util.brushFingerprint(brush,new WeakMap()) &&
        sub._rawBrushState === util.brushFingerprint(sub)) {
      restored[restoredPair] = {main:brush._rawArchive,secondary:sub._rawArchive,
        tip:restored.tip,dual:restored.dualTip,mode:brush.dualBlendMode,ratio:sub.sizePx/brush.sizePx};
    }
    return restored;
  }

  function sampledMaskArea(rgba, w, h, nw, nh, square = false) {
    const mask = util.resizeMaskArea(rgba, w, h, nw, nh, {rgba:true, square});
    if (mask.some(Boolean)) return mask;
    // An extremely faint, narrow sample may lose every pixel to 8-bit
    // rounding. Reintegrate that case only; an empty source stays empty.
    return util.resizeMaskArea(rgba, w, h, nw, nh, {rgba:true, square, carryFaint:true});
  }

  function shapePng(tip, maxSize, invertedAlpha, square, projected, centerSample) {
    let w = tip.w, h = tip.h, rgba = tip.rgba;
    const maxSide = Math.max(w, h);
    const limit = Math.max(64, Math.min(2048, maxSize || 512));
    if (maxSide > limit) {
      // A projected image can round to a square or have a short edge
      // rounded to a single row. A rectangular bitmap cannot carry either
      // aspect faithfully at that resolution. Use the square frame.
      const side = Math.floor(limit);
      const shortSide = h * side / maxSide;
      const needsFrame = projected && (Math.round(shortSide) === side || Math.round(shortSide) <= 1);
      if ((square || needsFrame) && centerSample && !invertedAlpha) {
        // The two margins may start inside an output pixel. Integrate them
        // with the artwork instead of centring an already rounded rectangle.
        const pixels = sampledMaskArea(rgba, w, h, side, side, true);
        const left = Math.floor((maxSide-w)*side/(2*maxSide));
        const top = Math.floor((maxSide-h)*side/(2*maxSide));
        const shape = {png:png.encodeGray(side,side,pixels,side >= 128 ? 1 : undefined), w:side, h:side};
        // Retain partially covered edge pixels when the padding is removed
        // for a return trip. Do not trim transparent pixels of the source.
        if (left || top) {
          w = side-2*left; h = side-2*top;
          const content = new Uint8Array(w*h);
          for (let y=0; y<h; y++) {
            const at = (y+top)*side+left;
            content.set(pixels.subarray(at,at+w), y*w);
          }
          shape.content = {w,h,left,top,pixels:util.md5(content)};
        }
        return shape;
      }
      const sc = limit / maxSide;
      const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
      if (projected && !invertedAlpha && nw > nh) {
        // Integrate alpha over the whole source area, even for a one-column reduction.
        const mask = sampledMaskArea(rgba, w, h, nw, nh);
        return {png:png.encodeGray(nw,nh,mask,nw*nh >= 128*128 ? 1 : undefined), w:nw, h:nh};
      }
      rgba = png.resize(rgba, w, h, nw, nh);
      w = nw; h = nh;
    }
    const gray = new Uint8Array(w * h);
    for (let k = 0; k < w * h; k++) {
      const alpha = rgba[k * 4 + 3];
      gray[k] = invertedAlpha ? 255 - alpha : alpha;
    }
    // Native Procreate expands a rectangular Shape to fill the entire
    // square. Center imported ABR pixels in their diameter after limiting
    // resolution. Padding must not alter authored roundness or rotation.
    // Odd margins displace narrow strokes by half a sample (M01).
    // Give each original pixel two rows or columns on the short axis.
    const odd = square && centerSample && !invertedAlpha && Math.abs(w-h)%2;
    if (odd && 2*Math.max(w,h) <= limit) {
      if (w > h) {
        const height = 2*w, top = w-h, centered = new Uint8Array(w*height);
        for (let y=0; y<h; y++) {
          const row = gray.subarray(y*w,(y+1)*w), dst = (top+2*y)*w;
          centered.set(row,dst);
          centered.set(row,dst+w);
        }
        return {png:png.encodeGray(w,height,centered,w*height >= 128*128 ? 1 : undefined), w,h:height,
          content:{w,h,left:0,top,rows:2,pixels:util.md5(gray)}};
      }
      const width = 2*h, left = h-w, centered = new Uint8Array(width*h);
      for (let y = 0; y < h; y++) {
        let dst = y*width+left;
        for (let x = 0; x < w; x++, dst+=2)
          centered[dst] = centered[dst+1] = gray[y*w+x];
      }
      return {png:png.encodeGray(width,h,centered,width*h >= 128*128 ? 1 : undefined), w:width, h,
        content:{w,h,left,top:0,columns:2,pixels:util.md5(gray)}};
    }
    if (square && w !== h) {
      const side = Math.max(w, h);
      // At the output cap choose the nearest grid with matching parity.
      // This centres the unchanged pixels to within one cell of scale.
      const alternate = side+1 <= limit ? side+1 : side-1;
      const width = odd && w < h ? alternate : side;
      const height = odd && h < w ? alternate : side;
      const padded = new Uint8Array(width*height);
      if (invertedAlpha) padded.fill(255);
      const left = Math.floor((width-w)/2), top = Math.floor((height-h)/2);
      for (let y = 0; y < h; y++)
        padded.set(gray.subarray(y*w, (y+1)*w), (y+top)*width+left);
      return {png:png.encodeGray(width,height,padded,width*height >= 128*128 ? 1 : undefined), w:width, h:height,
        content:{w,h,left,top,pixels:util.md5(gray)}};
    }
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
      return luminanceToTip({ width: w, height: h, rgba: png.resize(image.rgba, image.w, image.h, w, h) }, !!inverted, true);
    }
    return luminanceToTip({ width: image.w, height: image.h, rgba: image.rgba }, !!inverted, true);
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
      textureMovement: [0, 1], textureApplication: [0, 1], grainBlendMode: [0, 28],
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
    if (brush._carriedProcreateGrain && !brush._carriedProcreateGrain.useCurrentPaper)
      return brush._carriedProcreateGrain.grain;
    if (brush._bruFixedPaper) {
      const paper = brush._bruFixedPaper, side = Math.sqrt(paper.length);
      return png.encodeGray(side, side, paper, side >= 128 ? 1 : undefined);
    }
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
    dynamicsPressureBleed:0, dynamicsPressureResponse:0, dynamicsPressureSmoothing:0,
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

  // A layer's Flow switch does not disable its other Pencil axes or its
  // maximum flow. Leave absent keys and dormant curves intact on patch.
  function nativeFlowOff(brush, target, archive) {
    if (brush.source !== 'procreate' || brush.pressureFlow !== false) return;
    const source = archive ? validatedNativeParams(archive) : target;
    const gain = source?.dynamicsPressureOpacityTransfer;
    if (Number.isFinite(gain) && gain !== 0) target.dynamicsPressureOpacityTransfer = 0;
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

  // Photoshop texture modes use BlnM, independently of Dual Brush.
  const multiplyGrain = ir.grainToProcreate('Mltp');
  const overlayGrain = ir.grainToProcreate('Ovrl');
  const burnGrain = ir.grainToProcreate('CBrn');
  const linearBurnGrain = ir.grainToProcreate('linearBurn');
  const hardMixGrain = ir.grainToProcreate('hardMix');

  // Imported, fixed Photoshop patterns use a different scale from BRU paper.
  // All 12 Texturized ABR grains in the native import set (9 distinct images)
  // fall on integer percentages times 1.41408. This agrees with the measured
  // D15/D16 period of (tile * scale / sqrt(2)). A separate native linear
  // burn import also retained that factor. Only use the observed modes
  // with an unambiguous two-way map and a verifiable, unedited material.
  const ABR_FIXED_GRAIN_FACTOR = 1.41408;
  function calibratedPaperOptions(opts) {
    return opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false && !opts?.forceRebuild &&
      !opts?.noTextureBake && opts?.grainMode !== 'tip' && opts?.textureScale === undefined;
  }

  function originalAbrPaperScale(brush, pixels, opts, role) {
    const mode = ir.grainToProcreate(brush.textureBlendMode ?? ir.bruGrainName(brush));
    // D15/D16 (256) and V08 (2048) measured this diagonal pitch
    // with Procreate grain mode 1. Moving stamps keep their input scale.
    const multiply = mode === multiplyGrain;
    const mix = role === 'overlay' && mode === hardMixGrain && calibratedPaperOptions(opts);
    if (role === 'overlay' && !mix) return;
    const stamp = role === 'stamp' && multiply;
    if (!brush._abrNativeTextureMode || (!multiply && !mix && mode !== overlayGrain && mode !== burnGrain && mode !== linearBurnGrain)) return;
    if (multiply && (!calibratedPaperOptions(opts) || (!stamp && pixels.w !== pixels.h) || brush.dualOn ||
        brush.dualSubBrush || brush.abrTextureCoverage !== stamp || brush._patternDepth !== 8)) return;
    const rec = brush._patternRecord, base = brush._rawNormalized;
    const tile = !rec && calibratedPaperOptions(opts) && brush._abrCompanionTile;
    const fallback = multiply ? undefined : 0;
    if ((multiply || mix || tile) && (brush.grainRotationFollow || brush.textureCanvasSpace === false ||
        brush.textureMovement !== undefined || brush.grainMode !== undefined)) return fallback;
    if (!base || !brush.textureId ||
        Math.abs(brush.textureScale * 100 - Math.round(brush.textureScale * 100)) > 1e-6 ||
        pixels.mode !== 1 ||
        brush.grainBlendMode !== undefined || brush.textureRotation || brush.textureOffsetJitter ||
        ['textureId','textureScale','textureDepth','textureBlendMode','textureInverted','textureBrightness',
          'textureContrast','abrTextureCoverage'].some(k => base[k] !== brush[k])) return fallback;
    if (!matchesAbrPaper(brush, pixels, rec, tile)) return fallback;
    return stamp ? brush.textureScale : brush.textureScale * ABR_FIXED_GRAIN_FACTOR;
  }

  function matchesAbrPaper(brush, pixels, rec, tile) {
    if (tile && tile.id === brush.textureId && tile.side === pixels.w && tile.side === pixels.h &&
        pixels.data.length === tile.side * tile.side && tile.pixels === util.md5(pixels.data))
      return true;
    if (!(rec?.data instanceof Uint8Array) || rec.data.length < 16 || rec.id !== brush.textureId ||
        rec.w !== pixels.w || rec.h !== pixels.h) return false;
    // planes.gray and pixels.data can alias the same editable array. Check
    // the original encoded record, without decoding unrelated patterns.
    if (util.u16(rec.data,12) !== pixels.h || util.u16(rec.data,14) !== pixels.w ||
        Math.ceil((util.u32(rec.data,0) + 4) / 4) * 4 !== rec.data.length) return false;
    const abr = isNode ? require('./abr.js') : root.BC.abr;
    const parsed = abr.splitPatternBlock(rec.data)[0];
    const gray = parsed?.planes?.gray;
    if (!gray || parsed.id !== rec.id || gray.length !== pixels.data.length) return false;
    for (let i = 0; i < gray.length; i++) if (gray[i] !== pixels.data[i]) return false;
    return true;
  }

  // R894: PS scatters each dab relative to its randomized diameter.
  // Single-axis offsets are uniform on a segment (variance S²/12).
  // Both axes use uniform angle and radius up to S/2 (variance S²/24).
  // The iPad uses a radial component even with only lateral jitter,
  // relative to the nominal diameter (variance R²/6).
  const variationScatterKeys = ['plotJitter','plotJitterLongitudinal','plotJitterTilt','plotJitterRoll'];
  // Earlier exports bound the scatter range to both the geometry
  // and count. Verify the complete original field set for those files.
  const priorVariationKeys = [...scatterControls,'shapeCount','shapeCountJitter',
    'plotJitterTilt','plotJitterRoll','shapeCountTilt','shapeCountRoll'];
  const variationCountKeys = ['shapeCount','shapeCountJitter','shapeCountTilt','shapeCountRoll'];
  // Angle and roundness have independent controllers in an ABR
  // descriptor. A zero Procreate response can otherwise turn a
  // selected stylus controller into Off on the first return.
  const variationAngleKeys = [...rotationControls,'shapeAngle','dynamicsTiltAngle'];
  const variationRoundKeys = ['shapeRoundness','jitterShapeRoundness','jitterShapeRoundnessX',
    'dynamicsPressureShapeRoundness','dynamicsPressureShapeRoundnessMinimum','dynamicsTiltShapeRoundness'];
  function projectVariableScatter(b, opts, p, stats, marker) {
    const base = b._rawNormalized;
    if (!b.scatterOn || !(b.scatterPct > 0 && b.scatterPct <= 1000) ||
        b._abrScatterRange !== undefined || b._abrPairedPitch || b._abrKeepNoInterval ||
        b.hasTexture || b.smudgeOn || b._abrNativeSmudge || !b._abrVariableSample ||
        opts.scatter !== undefined || opts.scatterScale !== undefined ||
        ['scatterOn','scatterPct','scatterBothAxes','scatterCount','countJitterPct',
          'dynamicsControlScatter','dynamicsControlCount'].some(k => b[k] !== base[k])) return;
    const old = plotJitterForBrush(b, false, opts);
    const oldLong = plotJitterForBrush(b, true, opts);
    if (Math.abs(p.plotJitter - old) > 1e-5 ||
        Math.abs((p.plotJitterLongitudinal || 0) - oldLong) > 1e-5) return;
    const next = (b.scatterPct / PLOT_JITTER_PCT_PER_UNIT) * stats.rms / (b.scatterBothAxes ? 2 : Math.SQRT2);
    if (!(next > .001 && next <= 10)) return;
    p.plotJitter = next;
    if (b.scatterBothAxes) p.plotJitterLongitudinal = next;
    marker.spread = b.scatterPct;
    marker.axes = !!b.scatterBothAxes;
    marker.spreadControl = b.dynamicsControlScatter;
    if ([2,3].includes(b.dynamicsControlCount))
      marker.count = [b.dynamicsControlCount, scatterSignature(p,variationCountKeys)];
    if ([2,3].includes(b.dynamicsControlAngle) && b.dynamicsControlAngle === base.dynamicsControlAngle)
      marker.angle = [b.dynamicsControlAngle, scatterSignature(p,variationAngleKeys)];
    if ([2,3].includes(b.dynamicsControlRoundness) && b.dynamicsControlRoundness === base.dynamicsControlRoundness)
      marker.round = [b.dynamicsControlRoundness, scatterSignature(p,variationRoundKeys)];
    marker.scatter = scatterSignature(p,variationScatterKeys);
    // Count pressure and tilt have their own native response. Do not
    // fold them into the random interval or reproject an edited slider.
    const counts = ir.abrCountProjection(b.scatterCount,b.countJitterPct);
    if (counts && !b.dynamicsControlCount && !p.shapeCountTilt && !p.shapeCountRoll &&
        ir.procreateStampCount(p.shapeCount) === b.scatterCount &&
        Math.abs(p.shapeCountJitter * 100 - b.countJitterPct) < .001) {
      p.shapeCount = counts.slider;
      p.shapeCountJitter = counts.jitter;
      marker.quantity = [b.scatterCount,b.countJitterPct];
    }
  }

  function originalVariableSpread(b, opts, p, stats, m) {
    const base = b._rawNormalized;
    const keys = m.scatter === scatterSignature(p,variationScatterKeys)
      ? variationScatterKeys : priorVariationKeys;
    if (!Number.isFinite(m.spread) || !(m.spread > 0 && m.spread <= 1000) ||
        typeof m.axes !== 'boolean' || b.scatterBothAxes !== m.axes || !b.scatterOn ||
        opts.scatter !== undefined || opts.scatterScale !== undefined ||
        ['scatterOn','scatterPct','scatterBothAxes'].some(k => b[k] !== base[k]) ||
        m.scatter !== scatterSignature(p,keys) || m.scatter !== scatterSignature(b._params,keys)) return;
    const expected = m.spread * stats.rms / (m.axes ? 2 : Math.SQRT2) / PLOT_JITTER_PCT_PER_UNIT;
    if (Math.abs(expected - p.plotJitter) < 1e-5 &&
        Math.abs((m.axes ? expected : 0) - (p.plotJitterLongitudinal || 0)) < 1e-5) return m.spread;
  }

  const sizeVariationKeys = ['dynamicsJitterSize','dynamicsPressureSize','minSize','maxSize','paintSize'];
  // R893, PS T01–T13 vs iPad Q. Procreate jitters the whole diameter
  // even at minSize == current size. Its spacing does not follow the
  // previous dab. Preserve mean advance where a full-size step is known.
  function projectAbrVariation(b, opts, p, shape) {
    const base = b._rawNormalized;
    if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !base || !shape || !b._rawPreset?.length ||
        b._rawArchive || b._pcScalarRestore || b._nativeArchiveRestore || b._abrSampleEdited ||
        opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.fidelity === false ||
        opts.pressure !== undefined || ![0,2].includes(b.dynamicsControlSize) || !(b.sizeJitterPct > 0) ||
        ['sizeJitterPct','minSizeRatio','pressureSize','dynamicsControlSize'].some(k=>b[k] !== base[k])) return;
    const stats = ir.abrDabVariation(b.sizeJitterPct, b._abrSizeFloor);
    if (!stats || b.dualOn || b.dualSubBrush || b.dualTip) return;
    p.dynamicsJitterSize = stats.span;
    const marker = {j:b.sizeJitterPct, floor:b._abrSizeFloor, control:b.dynamicsControlSize,
      shape:util.md5(shape), size:scatterSignature(p,sizeVariationKeys)};
    projectVariableScatter(b,opts,p,stats,marker);
    // Only project an unedited advance. Fixed-count scatter keeps
    // its nominal frame until the coupled transfer is calibrated.
    const scattered = marker.spread !== undefined && !p.plotSpacingJitter && !p.plotSpacingSpeed &&
      Math.abs(p.plotSpacing * 100 * PROCREATE_SPACING_SCALE - b.spacingPct) < .001;
    const fixed = !b.dynamicsControlRoundness && !b.roundnessJitterPct && b.roundness === 100 &&
      p.shapeRoundness === 1 && !b.scatterOn && !p.shapeCount;
    const d = b.sizePx, t = b.tip;
    if (b.spacingPct === base.spacingPct && !(opts.spacingOverride > 0) &&
        b.spacingPct > 0 && b.spacingPct <= 1000 && d > 0 && d <= 4096 &&
        t?.w > 0 && t.h > 0 && b._abrSampledMainInterpolate === true &&
        !b._abrPairedPitch && !b._abrKeepNoInterval && !b.spacingJitterPct &&
        (scattered || fixed) && Math.abs(nativeSizeDiameter(nativeSizeRange(p),1) - d) < .01) {
      // R893 T18/19 and R919. For random-count batches projected
      // onto a fixed grid, PS advances on the sampled short edge.
      // Keep scatter in the nominal (long-edge) coordinate system.
      const edge = scattered && !marker.quantity ? d :
        Math.max(1, Math.round(d * Math.min(t.w,t.h) / Math.max(t.w,t.h)));
      const pct = Math.max(1, Math.round(b.spacingPct)) * edge * stats.mean / d;
      const step = abrPitchForSize(inverseSamplePitch(pct,d),d) / (100 * PROCREATE_SPACING_SCALE);
      if (step > 0 && step <= 10 && step < p.plotSpacing) {
        p.plotSpacing = step;
        marker.pitch = b.spacingPct;
        marker.interval = scatterSignature(p,intervalControls);
      }
    }
    // R903–904. PS composites translucent dabs, including coincident
    // impressions in a single step. A maximum leaves the center too
    // light. Filter before accumulating so tiny gaps in the sampled
    // mask do not turn into high-contrast holes on reduced dabs.
    // R907/911. In the magnification-only regime the same pair
    // of switches did not reliably improve deposition. Keep the
    // original transfer when even the smallest dab fills the bitmap.
    const minDiameter = d * (1 - stats.span);
    // R918. Count variation is independent of spatial filtering.
    // Filter interpolated samples before the transfer stage. Turning
    // off maximum transfer at the same time overfills fine patterns.
    if (scattered && marker.pitch !== undefined && marker.quantity &&
        minDiameter < Math.max(t.w,t.h) && !p.shapeFilterMode &&
        !p.renderingRecursiveMixing) p.shapeFilter = true;
    if (scattered && marker.pitch !== undefined && b.spacingPct < 100 &&
        minDiameter < Math.max(t.w,t.h) &&
        b.scatterCount > 1 && !b.countJitterPct && !b.dynamicsControlCount &&
        !b.flowJitterPct && !b.opacityJitterPct && (b.opacity ?? 1) === 1 &&
        (b.flowPct ?? 1) === 1 && !b.dynamicsControlFlow &&
        !p.renderingModulatedTransfer && !p.renderingRecursiveMixing &&
        ['opacity','flowPct','flowJitterPct','opacityJitterPct','pressureOpacity',
          'dynamicsControlOpacity','dynamicsControlFlow'].every(k => b[k] === base[k]) &&
        softInkDominates(t)) {
      p.renderingMaxTransfer = false;
      p.shapeFilter = true;
    }
    if (b._abrSizeFloor > 0 || marker.pitch !== undefined || marker.spread !== undefined)
      p.brushConvAbrVariation = JSON.stringify(marker);
  }

  function restoredAbrVariation(b, opts) {
    const raw = b._params?.brushConvAbrVariation, base = b._rawNormalized;
    if (typeof raw !== 'string' || raw.length > 448 || !base || b.source !== 'procreate' ||
        !b._rawShape?.length || opts.referenceFrame === 'legacy' || opts.fidelity === false ||
        opts.forceRebuild || b.dualOn || b.dualSubBrush || b.dualTip) return;
    let m;
    try { m = JSON.parse(raw); } catch (_) { return; }
    const p = validatedNativeParams(b._rawArchive);
    const stats = ir.abrDabVariation(m?.j, m?.floor);
    if (!stats || ![0,2].includes(m.control) || !p?.importedFromABR || p.brushConvAbrVariation !== raw ||
        m.shape !== util.md5(b._rawShape) || b._rawTipState !== util.brushFingerprint({tip:b.tip}, new WeakMap()) ||
        Math.abs(stats.span - p.dynamicsJitterSize) > 1e-6 || m.size !== scatterSignature(p,sizeVariationKeys) ||
        m.size !== scatterSignature(b._params,sizeVariationKeys)) return;
    const pitch = Number.isFinite(m.pitch) && m.pitch > 0 && m.pitch <= 1000 &&
      !(opts.spacingOverride > 0) && b.spacingPct === base.spacingPct &&
      m.interval === scatterSignature(p,intervalControls) && m.interval === scatterSignature(b._params,intervalControls);
    // Spacing and size are independently editable. Never replay a control
    // over an explicit switch to pressure, tilt, or fade.
    const spacing = pitch ? m.pitch : undefined;
    const spread = originalVariableSpread(b, opts, p, stats, m);
    const controls = {spacing, spread};
    // A count edit must not overwrite jitter, or vice versa. Check both
    // the live model and the native archive before restoring each slider.
    if (Array.isArray(m.quantity) && m.quantity.length === 2 && b.scatterOn &&
        !p.shapeCountTilt && !p.shapeCountRoll && opts.scatter === undefined &&
        opts.scatterScale === undefined) {
      const [count,jitter] = m.quantity;
      const projected = ir.abrCountProjection(count,jitter);
      const unchanged = (key, expected) => p[key] === b._params[key] &&
        Number.isFinite(p[key]) && Math.abs(p[key] - expected) < 1e-6;
      if (projected && b.scatterCount === base.scatterCount && unchanged('shapeCount',projected.slider))
        controls.quantity = count;
      if (projected && b.countJitterPct === base.countJitterPct && unchanged('shapeCountJitter',projected.jitter))
        controls.quantityJitter = jitter;
    }
    // Restore controller identities only with an intact archive and
    // untouched pressure and tilt. No Pencil response is inferred.
    if (opts.pressure === undefined && b.pressureSize === base.pressureSize &&
        b.dynamicsControlSize === base.dynamicsControlSize) {
      if (spread !== undefined && b.dynamicsControlScatter === base.dynamicsControlScatter &&
          b.tiltSpreadDyn === base.tiltSpreadDyn && [0,2,3].includes(m.spreadControl))
        controls.spreadControl = m.spreadControl;
      const intact = (pair, keys, fields) => Array.isArray(pair) && [2,3].includes(pair[0]) &&
        pair[1] === scatterSignature(p,keys) && pair[1] === scatterSignature(b._params,keys) &&
        fields.every(k => b[k] === base[k]);
      if (b.scatterOn && [0,2,3].includes(b.dynamicsControlCount ?? 0) &&
          intact(m.count, variationCountKeys, ['scatterOn','dynamicsControlCount','countJitterPct']))
        controls.countControl = m.count[0];
      else if (spread !== undefined && !m.count && [0,2,3].includes(m.countControl) &&
          m.scatter === scatterSignature(p,priorVariationKeys) &&
          b.dynamicsControlCount === base.dynamicsControlCount && b.countJitterPct === base.countJitterPct)
        controls.countControl = m.countControl;
      if (intact(m.angle, variationAngleKeys, ['angle','angleJitterDeg','angleFollowStroke','tiltAngleDyn',
          'dynamicsControlAngle','bruRotationMode','procreateRotationScatterPct','tiltAngleDeg']))
        controls.angleControl = m.angle[0];
      if (intact(m.round, variationRoundKeys, ['roundness','roundnessJitterPct','minRoundnessRatio',
          'dynamicsControlRoundness','roundnessDynamics','tiltRoundnessDyn']))
        controls.roundControl = m.round[0];
    }
    const pressure = opts.pressure ?? b.pressureSize;
    // Pressure occupies the sole PS size controller. In that case a
    // secondary tilt/taper edit must not apply the diameter floor twice.
    if (b.dynamicsControlSize !== base.dynamicsControlSize ||
        (!pressure && ['tiltSizeDyn','taperOn','taperSize','taperStartLength',
          'taperEndLength','pencilTaperSize','pencilTaperStartLength','pencilTaperEndLength']
          .some(k => b[k] !== base[k]))) return controls;
    const switched = opts.pressure !== undefined || pressure !== base.pressureSize;
    const minimumEdited = b.minSizeRatio !== base.minSizeRatio;
    if (switched || minimumEdited || b.sizeJitterPct !== base.sizeJitterPct) {
      // Invert the effective range. An explicit minimum takes precedence
      // if the required jitter exceeds the Photoshop slider limit.
      const control = switched ? (pressure ? 2 : 0) : m.control;
      let floor = minimumEdited ? b.minSizeRatio : control === 2 && m.control === 2 ? m.floor : 0;
      if (!minimumEdited && b.sizeJitterPct > 100 * (1 - floor))
        floor = Math.max(0, 1 - b.sizeJitterPct / 100);
      const jitter = floor < 1 ? Math.min(100, b.sizeJitterPct / (1 - floor)) : b.sizeJitterPct;
      return {...controls, jitter, floor, control};
    }
    return {...controls, jitter:m.j, floor:m.floor, control:m.control};
  }

  // PS TxtC controls how depth is applied. The final iPad application
  // determines the coordinate system. A square Texturized tile of side N
  // repeats every N * scale / sqrt(2) pixels (R892–893). Moving uses a
  // different frame. Apply the change once, after selecting the mode.
  function projectAbrTile(brush, opts, params, grainBytes) {
    const tile = brush._patternPixels, base = brush._rawNormalized;
    if (brush.source !== 'abr' || brush.sourceFormat === 'tpl' || !calibratedPaperOptions(opts) ||
        !brush._abrNativeTextureMode || brush.abrTextureCoverage !== true || !brush.hasTexture ||
        brush.textureBlendMode !== 'Mltp' ||
        !base || !brush.textureId || !grainBytes || !tile || tile.w !== tile.h ||
        tile.w < 64 || tile.w > 2048 || tile.mode !== 1 || tile.data?.length !== tile.w * tile.h ||
        brush._patternDepth !== 8 || brush._grainRgba || brush.grain?.rgba || brush._carriedProcreateGrain ||
        brush._rawArchive || brush._nativeArchiveRestore || brush._pcScalarRestore ||
        brush.dualOn || brush.dualSubBrush || brush.dualTip ||
        params.textureApplication !== 1 || !(params.grainDepth > 0) || params.textureRotation ||
        params.textureScale !== brush.textureScale || brush.grainMode !== undefined ||
        brush.grainBlendMode !== undefined || brush.textureMovement !== undefined ||
        ['textureId','textureScale','abrTextureCoverage','textureBlendMode'].some(k => base[k] !== brush[k])) return;
    const scale = brush.textureScale * Math.SQRT2;
    if (!(scale >= .05 && scale <= PROCREATE_TEXTURE_SCALE_MAX) ||
        !matchesAbrPaper(brush, tile, brush._patternRecord, brush._abrCompanionTile)) return;
    params.textureScale = scale;
    params.brushConvAbrTile = util.md5(grainBytes);
  }

  // Only restore the source coordinate frame, never a saved scale over
  // the edited slider. Grain replacements invalidate this conversion.
  function restoredAbrTile(brush, opts) {
    if (!brush._params?.brushConvAbrTile || !calibratedPaperOptions(opts) || !brush._rawGrain?.length ||
        brush._patternPixels || brush.grainFromLibrary || !brush.hasTexture ||
        !brush._grainRgba || brush._rawGrainState !== util.brushFingerprint({tip:brush._grainRgba})) return;
    const p = validatedNativeParams(brush._rawArchive);
    if (p?.importedFromABR !== true || p.textureApplication !== 1 || brush._params.textureApplication !== 1 ||
        p.brushConvAbrTile !== brush._params.brushConvAbrTile || p.brushConvAbrTile !== util.md5(brush._rawGrain)) return;
    // The caller can request fixed coverage in Photoshop independently
    // of the source tile's pixel units. A changed native application above
    // invalidates the conversion, a per-tip coverage request does not.
    return {stamp:brush.textureCanvasSpace !== true, scale:brush.textureScale / Math.SQRT2};
  }

  function originalMultiplyMarker(brush, p) {
    if (!brush._rawGrain?.length || !p?.brushConvAbrFixedPaper || p.importedFromABR !== true ||
        p.textureApplication !== 1 || p.grainBlendMode !== multiplyGrain ||
        (p.grainBlendModeExtended !== undefined && p.grainBlendModeExtended !== multiplyGrain) ||
        ['brushConvAbrFixedPaper','textureScale','grainBlendMode','grainBlendModeExtended',
          'textureInverted','textureOffsetJitter','textureMovement','textureRotation','textureBrightness',
          'textureContrast','grainDepth'].some(k => p[k] !== brush._params?.[k])) return false;
    const percent = Math.round(p.textureScale * 100 / ABR_FIXED_GRAIN_FACTOR);
    return p.brushConvAbrFixedPaper === percent + ':' + util.md5(brush._rawGrain);
  }

  function restoredAbrPaperScale(brush, opts) {
    const base = brush._rawNormalized, mode = brush.grainBlendMode, image = brush._grainRgba;
    const multiply = mode === multiplyGrain;
    if (multiply && (!calibratedPaperOptions(opts) || !brush._params?.brushConvAbrFixedPaper ||
        brush.dualOn || brush.dualSubBrush || brush.textureBlendMode !== undefined)) return;
    if (!brush._params?.importedFromABR || !base || !image || image.w !== image.h ||
        (!multiply && mode !== overlayGrain && mode !== burnGrain && mode !== linearBurnGrain) || brush._patternPixels || brush.grainFromLibrary ||
        brush.textureRotation || brush.grainRotationFollow || brush.textureOffsetJitter !== false ||
        brush.textureCanvasSpace !== undefined || !brush._rawGrain?.length ||
        ['textureScale','textureDepth','textureInverted','textureBrightness','textureContrast',
          'grainBlendMode','textureMovement','textureOffsetJitter'].some(k => base[k] !== brush[k])) return;
    const p = validatedNativeParams(brush._rawArchive);
    if (p?.importedFromABR !== true || p.textureApplication !== 1 || p.textureOffsetJitter !== false ||
        p.grainBlendMode !== mode || p.textureScale !== brush.textureScale || p.grainDepth !== brush.textureDepth ||
        p.textureInverted !== brush.textureInverted ||
        brush._rawGrainState !== util.brushFingerprint({tip:image})) return;
    const percent = Math.round(p.textureScale * 100 / ABR_FIXED_GRAIN_FACTOR);
    // An arbitrary native Multiply grain may sit on the same slider value.
    // Restore only our unchanged material and its original percentage.
    if (multiply && !originalMultiplyMarker(brush,p)) return;
    if (percent > 0 && Math.abs(p.textureScale - percent * ABR_FIXED_GRAIN_FACTOR / 100) < 1e-6)
      return percent / 100;
  }

  // A fixed Photoshop paper and native Hard Mix both use mode 20. Verify
  // the tile and provenance before restoring the original ABR identifier.
  function restoredAbrSamplePaper(brush, opts) {
    const image = brush._grainRgba, mode = brush.grainBlendMode;
    if ((mode !== hardMixGrain && mode !== multiplyGrain) || brush.textureBlendMode !== undefined ||
        !brush._params?.brushConvAbrSamplePaper || brush._patternPixels || brush.grainFromLibrary ||
        !image || image.w !== image.h || !brush._rawGrain?.length ||
        opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild ||
        brush._rawGrainState !== util.brushFingerprint({tip:image})) return;
    const p = validatedNativeParams(brush._rawArchive);
    const stamp = mode === multiplyGrain;
    if (p?.importedFromABR !== true || p.textureApplication !== (stamp ? 0 : 1) ||
        p.grainBlendMode !== mode || p.grainBlendModeExtended !== mode ||
        p.brushConvAbrSamplePaper !== brush._params.brushConvAbrSamplePaper) return;
    const tag = /^(hardMix|HrdM|Mltp):([a-f0-9]{32})$/.exec(p.brushConvAbrSamplePaper);
    if (!tag || (tag[1] === 'Mltp') !== stamp || tag[2] !== util.md5(brush._rawGrain)) return;
    const factor = stamp ? 1 : ABR_FIXED_GRAIN_FACTOR;
    const scale = brush.textureScale >= .05 && brush.textureScale <= 4
      ? Math.round(brush.textureScale / factor * 10000) / 10000 : undefined;
    return {blend:tag[1], scale, stamp};
  }

  function softInkDominates(tip) {
    if (!tip || !(tip.w > 0 && tip.h > 0)) return false;
    // Weight by ink, so sparse dust around an opaque stamp cannot flip the mode.
    let soft = 0, total = 0;
    const rgba = tip.rgba;
    if (rgba && rgba.length === tip.w * tip.h * 4) {
      for (let i = 3; i < rgba.length; i += 4) {
        const alpha = rgba[i];
        if (alpha < 240) soft += alpha;
        total += alpha;
      }
      return total > 0 && soft > total / 2;
    }
    if (tip.data) {
      const gray = util.tipGray8(tip);
      if (!gray || gray.length !== tip.w * tip.h) return false;
      for (let i = 0; i < gray.length; i++) {
        const alpha = gray[i];
        if (alpha < 240) soft += alpha;
        total += alpha;
      }
      return total > 0 && soft > total / 2;
    }
    return false;
  }

  function archiveParams(brush, opts, secondary = false) {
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
    const sampled = opts.referenceFrame !== 'legacy' && opts.fidelity !== false && !opts.forceRebuild &&
      brush._rawSample?.length && !brush._abrSampleEdited &&
      brush.roundness === brush._rawNormalized?.roundness;
    const abrGeometry = abrPressureGeometry(brush, sampled);
    const nativePressure = nativeRebuildUneditedPressureParams(brush, opts);
    const flowPressure = foreignFlowPressure(brush, opts);
    // Full-depth Hard Mix paper clips the midtones of a shrinking Overlay
    // brush when Flow and Opacity both follow the Pencil. G03 builds up
    // the primary before that threshold. Keep the mask and fixed-size
    // iPad controls on their original modulated, capped transfer.
    const buildPaper = !secondary && brush._abrMixPaper && brush._abrOverlayPaper &&
      brush.textureDepth === 1 && (!brush.dynamicsControlTextureDepth || brush.grainDepthMinimum === 1) &&
      !brush.grainDepthJitter &&
      brush.pressureSize && brush.dynamicsControlSize === 2 && brush.minSizeRatio < 1 &&
      brush.minOpacityRatio < 1 && flowPressure > 0;
    const nativeRendering = nativeRebuildRendering(brush, opts) || ((brush._abrPairTransfer || brush._abrOverlayPaper) ? {
      renderingMaxTransfer:!buildPaper, renderingModulatedTransfer:true, renderingRecursiveMixing:false
    } : undefined);
    const sliders = nativeRebuildSliders(brush, opts, nativePressure || nativeRendering);
    // Disabling Pencil influence must not collapse independent toolbar ranges.
    const rangeSource = opts.pressure === false ? sliders : nativePressure;
    const nativeGeometry = nativeRebuildPressureGeometry(brush, opts, rangeSource) ||
      rebuildProjectedBruPencilSize(brush, opts);
    const nativeOpacity = nativeRebuildPressureOpacity(brush, rangeSource, opts.pressure === false);
    const preview = sliders?.previewSize;
    // An explicit output spacing already describes a percentage of the
    // whole diameter. Only source spacing needs BRU's visible-width correction.
    const plotSpacing = brush.source === 'bru' && Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0
      ? Math.min(10, opts.spacingOverride / (100 * PROCREATE_SPACING_SCALE)) : plotSpacingForBrush(brush, opts);
    const sizeParams = nativeGeometry || sizeArchiveParams(floor === undefined ? brush : {...brush, minSizeRatio:floor}, abrGeometry, plotSpacing, opts);
    // 对应百分比滑块近似换算，不推断笔压曲线、负向含义或流量控制。
    function strength(active, goKey, pcKey) {
      if (!active) return 0;
      const n = fromGoPaint ? fromGoPaint[goKey] / 100 : goReturn && brush._params[pcKey];
      return n > 0 && n <= 1 ? n : 1;
    }
    const bruGain = bruPencilSizeGain(brush, opts);
    // Linked CSP shapes are checked after resolving the main image below.
    // Do not let the generic direction alias reach Sub01 or a fallback tip.
    const linkedDirection = (brush.source === 'csp' || brush.source === 'mtd') &&
      brush._cspStroke?.lineShapeRgba && brush.dynamicsControlAngle === 6;
    const directionParams = linkedDirection ? {shapeRotation:0,shapeAzimuth:false} : directionArchiveParams(brush);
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
    const rawOpacity = Math.max(0, Math.min(1, brush.opacity === undefined ? 1 : brush.opacity));
    const cappedPair = brush.source === 'bru' && !secondary && !!(brush._bruFixedPaper || brush._bruBurnPair);
    const bruLowOp = brush.source === 'bru' && rawOpacity > 0 && rawOpacity < 1 && !cappedPair;
    const jitter = secondary ? undefined : abrJitterProjection(brush, opts);
    // A native BRU has one transfer switch (47) for two separate ranges.
    // With a full opacity minimum (14) and a lower flow minimum (51)
    // the Pencil should affect only Flow. Avoid setting a 100% Opacity
    // slider and then cancelling it with a 100% minimum on every round trip.
    const flowOnlyBru = ir.bruFlowTransfer(brush, 'primary')?.flowOnly ??
      (brush.source === 'bru' && brush._rawState?.pressureOpacity === true &&
        brush._rawState.minOpacityRatio === 1 && brush.minOpacityRatio === 1 &&
        flowPressure > 0 && brush.dynamicsControlOpacity == null && !brush._rawArchive);
    const opacityPressure = brush.pressureOpacity && !flowOnlyBru;
    // Photoshop & Paint World Pro (BRU) default to Porter-Duff per-dab buildup
    // rather than Procreate's single-dab Light Glaze (renderingMaxTransfer=true) ceiling.
    // Generalize buildup across all overlapping stamps (spacing < 100% or active scatter),
    // while strictly preserving calibrated physical boundaries:
    //  - native Procreate archives and calibrated nativeRendering / cappedPair tuples;
    //  - reduced ABR stroke opacity cap (rawOpacity < 1);
    //  - wet edges / smudge specialized pipelines;
    //  - isolated non-overlapping stamps (spacing >= 100% with no scatter overlap).
    const overlaps = (brush.spacingPct > 0 && brush.spacingPct < 100) ||
      (brush.scatterOn && (brush.scatterCount || 1) > 1);
    const abrCanAccumulate = !brush.smudgeOn && rawOpacity === 1 && overlaps;
    const accumulateAbrSub = secondary && !!brush._abrDualSub && abrCanAccumulate;
    const accumulateAbr = accumulateAbrSub || (brush.source === 'abr' && !secondary &&
      (flowPressure > 0 && rawOpacity === 1 || abrCanAccumulate));
    const modulateAbr = !accumulateAbrSub && accumulateAbr && (brush.pressureOpacity || brush.dynamicsControlOpacity > 0 ||
      brush.opacityJitterPct > 0);
    // ABR Fade (bVTy=1) maps approximately to end-only taper in Procreate when
    // fStp produces meaningful attenuation within a normal ~500px stroke.
    const abrFade = brush.source === 'abr' && !secondary && brush.taperOn === undefined &&
      (brush.dynamicsControlSize === 1 || brush.dynamicsControlOpacity === 1 || brush.dynamicsControlFlow === 1)
      ? (function () {
          const steps = brush.dynamicsControlSize === 1 ? brush.dynamicsFadeSteps?.size
            : (brush.dynamicsControlOpacity === 1 ? brush.dynamicsFadeSteps?.opacity : brush.dynamicsFadeSteps?.flow);
          const stepPx = Math.max(1, (brush.sizePx || 50) * Math.max(0.01, (brush.spacingPct || 25) / 100));
          const strokeSteps = 500 / stepPx;
          const frac = Number.isFinite(steps) && steps > 0 ? Math.min(1, strokeSteps / steps) : 0.5;
          if (frac < 0.25) return null;
          const end = Math.max(0.15, Math.min(0.85, frac));
          const sz = brush.dynamicsControlSize === 1 ? Math.max(0.1, Math.min(1, (1 - (Number.isFinite(brush.minSizeRatio) ? brush.minSizeRatio : 0)) * frac)) : 0;
          const op = brush.dynamicsControlOpacity === 1 ? Math.max(0.1, Math.min(1, (1 - (Number.isFinite(brush.minOpacityRatio) ? brush.minOpacityRatio : 0)) * frac))
            : (brush.dynamicsControlFlow === 1 ? Math.max(0.1, Math.min(1, (1 - (Number.isFinite(brush.abrMinFlowRatio) ? brush.abrMinFlowRatio : 0)) * frac)) : 0);
          return { end, size: sz, opacity: op };
        })() : null;
    // BRU border (f92..f95) maps approximately to Procreate burntEdgesAmount / burntEdgesBlendMode.
    const bruBurnt = brush.source === 'bru' && !secondary && brush.borderOn === true && brush.burntEdgesAmount === undefined
      ? {
          amount: Math.max(0.05, Math.min(1,
            ((Number.isFinite(brush.borderStrength) ? brush.borderStrength : 100) / 100) *
            (Number.isFinite(brush.borderBrightness) ? Math.max(0.2, brush.borderBrightness / 100) : 1))),
          blend: brush.borderBlend === 4 ? 19 : brush.borderBlend === 5 ? 10 : brush.borderBlend === 14 ? 8 : 1
        } : null;
    // 画世界 Pro 默认逐印累加（无浅釉整笔单印最大值封顶）。保留已标定的 cappedPair、
    // 桥接原档、湿边/涂抹和纯孤立印章；重叠笔刷（含主笔与 BRU 双笔副笔）统一走
    // 强烈混合·非钳制（renderingMaxTransfer=false, renderingRecursiveMixing=true）。
    const nativeBru = !brush._pcScalar && !brush._pcScalarRestore && !brush._nativeArchiveBackup &&
      !brush._procreateDualBridge;
    const isBruLayer = brush.source === 'bru' || (secondary && !!brush._bruDualSub);
    const paperChild = secondary && isBruLayer && brush._bruPaperSub && rawOpacity === 1;
    const bruCanAccumulate = nativeBru && !brush.smudgeOn && !brush.wetEdgesOn && overlaps;
    const accumulateBru = paperChild || bruLowOp || (!cappedPair && isBruLayer && rawOpacity === 1 &&
      bruCanAccumulate && !brush._carriedProcreateGrain && brush.dynamicsGlazedFlow === undefined);
    // A calibrated paper pair applies f13 to both masks. In Light Glaze
    // the measured peak on a dual is maxOpacity^6, versus f13² in BRU.
    // The projected fleck mask carries the two tracks in one layer,
    // so its single Light Glaze transfer must deliver f13 squared.
    const outMaxOpacity = cappedPair ? (brush._bruFleckPair ? Math.pow(rawOpacity, 2 / 3.5) : Math.cbrt(rawOpacity)) :
      bruLowOp ? Math.pow(rawOpacity, 1 / 2.5) : rawOpacity;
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
    // Procreate remembers Smudge separately. Never replace the Paint tool's
    // opacity or flow to imitate a transparent Smudge stroke on a blank layer.
    const abrDrag = secondary ? undefined : ir.abrDragStrength(brush);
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
      renderingMaxTransfer: nativeRendering?.renderingMaxTransfer ?? (cappedPair ? true : accumulateBru || accumulateAbr ? false : D.renderingMaxTransfer),
      renderingModulatedTransfer: nativeRendering?.renderingModulatedTransfer ?? (accumulateBru || cappedPair ? false :
        modulateAbr || D.renderingModulatedTransfer),
      renderingRecursiveMixing: nativeRendering?.renderingRecursiveMixing ?? (cappedPair ? false : accumulateBru ? true : D.renderingRecursiveMixing),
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
        // This pair needs two identical applications without turning
        // on random scatter or changing either tip's geometry or pitch.
        if (paperChild && brush._bruDoubleHit) return 1 / 15;
        if (brush._abrPaperDabs) return 1 / 15 + 1e-5;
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
        return plotJitterForBrush(brush, false, opts);
      })(),
      plotJitterLongitudinal: (function () {
        if (brush.source === 'procreate' && brush._params && brush._rawNormalized &&
            brush.scatterOn === brush._rawNormalized.scatterOn &&
            brush.scatterPct === brush._rawNormalized.scatterPct &&
            brush.scatterBothAxes === brush._rawNormalized.scatterBothAxes) {
          return Math.max(0, Math.min(10, Number(brush._params.plotJitterLongitudinal) || 0));
        }
        return plotJitterForBrush(brush, true, opts);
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
        // BRU 独立颗粒的中性亮度 51 不能变成 +51%，负的原生偏移也不能加 51。
        // 保留原生显式正偏移，避免把低亮度网点压成空白。已烘焙及恢复原档不重复调色。
        if (brush.source === 'bru' && brush.hasTexture && !opts.noTextureBake &&
            typeof brush._bruContrastAbsent === 'boolean')
          return brush.textureBrightness === 51 ? 0 : Math.max(-1, Math.min(1, brush.textureBrightness / 100));
        const raw = (brush.source === 'bru' && brush.textureBrightness < 0) ? 51 + brush.textureBrightness : brush.textureBrightness;
        const v = raw / 100;
        return ['procreate', 'abr', 'gopaint', 'csp', 'mtd'].includes(brush.source) ? Math.max(-1, Math.min(1, v)) : Math.max(0, Math.min(1, v));
      })(),
      textureContrast: (function () {
        if (brush.textureContrast === undefined) return D.textureContrast;
        if (brush.hasTexture && !opts.noTextureBake && typeof brush._bruContrastAbsent === 'boolean')
          return brush._bruContrastAbsent ? 0 : Math.max(-1, Math.min(1, brush.textureContrast / 100));
        const raw = (brush.source === 'bru' && brush.textureContrast < 0) ? 100 + brush.textureContrast : brush.textureContrast;
        const v = raw / 100;
        return ['procreate', 'abr', 'gopaint', 'csp', 'mtd'].includes(brush.source) ? Math.max(-1, Math.min(1, v)) : Math.max(0, Math.min(1, v));
      })(),
      textureRotation: (brush.grainRotationFollow && brush.textureRotation === undefined) ? -1 : (brush.textureRotation || 0),
      // BRU f32 leaves original tip pixels intact. Existing PC tips and
      // carried/baked masks already express their own shape polarity.
      shapeInverted: brush.source === 'bru' && !!brush.bruShapeInverted &&
        !brush.bruProceduralTip && !brush._bruSyntheticShape && !brush._bruGrainInTip && !brush._carriedProcreateGrain,
      shapeOrientation: 1,
      previewSize: Number.isFinite(preview) && preview >= 0 && preview <= 1 ? preview : 0.08,
      dynamicsPressureSize: abrGeometry ? abrGeometry.strength : nativeGeometry ? nativeGeometry.pressure :
        sizeParams.pressure ?? bruGain ?? strength((brush.pressureSize === undefined ? brush.pressure : brush.pressureSize) &&
          !bruFullMinSizeNoop(brush), 'pencilPressureSize', 'dynamicsPressureSize'),
      dynamicsPressureOpacity: nativeOpacity ? nativeOpacity.strength :
        strength(opacityPressure, 'pencilPressureAlpha', 'dynamicsPressureOpacity'),
      dynamicsJitterSize: Math.max(0, Math.min(1, (brush.sizeJitterPct || 0) / 100)),
      dynamicsJitterOpacity: Math.max(0, Math.min(1, (jitter ?? (brush.opacityJitterPct !== undefined
        ? (brush.opacityJitterPct || 0)
        : (brush.source === 'bru' && opts.fidelity !== false && (brush.flowJitterPct || 0) > 0 ? brush.flowJitterPct : 0))) / 100)),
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
      dynamicsTiltOpacity: Math.max(0, Math.min(1, brush.tiltOpacityDyn === undefined
        ? (brush.dynamicsControlOpacity === 3 ? 1 - (brush.minOpacityRatio === undefined ? 0 : brush.minOpacityRatio)
          : (brush.dynamicsControlFlow === 3 ? 1 - (brush.abrMinFlowRatio === undefined ? 0 : brush.abrMinFlowRatio) : 0))
        : brush.tiltOpacityDyn)),
      dynamicsTiltGradation: Math.max(0, Math.min(1, brush.tiltGradationDyn || 0)),
      dynamicsTiltBleed: Math.max(0, Math.min(1, brush.tiltSpreadDyn === undefined
        ? (brush.dynamicsControlScatter === 3 && brush.scatterOn && (brush.scatterPct || 0) > 0 ? Math.max(0.1, Math.min(1, brush.scatterPct / 100)) : 0)
        : brush.tiltSpreadDyn)),
      dynamicsTiltAngle: Number.isFinite(brush.tiltAngleDeg)
        ? Math.max(0, Math.min(1, brush.tiltAngleDeg / 90)) : D.dynamicsTiltAngle,
      // Procreate 5.4.15 实测标定（第342轮）：1=UI 0%（不压扁），0=UI -100%（触摸下压成 2px 细线）。
      dynamicsTiltShapeRoundness: 1 - Math.max(0, Math.min(1, brush.tiltRoundnessDyn !== undefined
        ? Math.max(brush.tiltRoundnessDyn, brush.dynamicsControlRoundness === 3 ? (brush.roundnessJitterPct || 0) / 100 : 0)
        : (brush.dynamicsControlRoundness === 3
            ? Math.max((brush.roundnessJitterPct || 0) / 100, Number.isFinite(brush.minRoundnessRatio) ? 1 - brush.minRoundnessRatio : 0) : 0))),
      dynamicsSpeedSize: nativeRebuildSpeedSize(brush, opts) ??
        (brush.source !== 'procreate' ? Math.max(-1, Math.min(1, ir.signedSpeed(brush, 'size'))) : Math.max(0, Math.min(1, brush.speedSizeDyn || 0))),
      dynamicsSpeedOpacity: brush.source !== 'procreate'
        ? Math.max(-1, Math.min(1, ir.signedSpeed(brush, 'opacity')))
        : (brush.speedOpacityDyn === 0 && Number.isFinite(brush._params?.dynamicsSpeedOpacity) &&
            brush._params.dynamicsSpeedOpacity >= -1 && brush._params.dynamicsSpeedOpacity < 0
            ? brush._params.dynamicsSpeedOpacity : Math.max(0, Math.min(1, brush.speedOpacityDyn || 0))),
      minOpacity: nativeOpacity ? nativeOpacity.minOpacity :
        opacityPressure && !opacityCurveFloor ? outMaxOpacity * (brush.minOpacityRatio === undefined ? 0 : Math.max(0, Math.min(1, brush.minOpacityRatio))) : 0,
      grainDepth: brush.hasTexture ? Math.max(0, Math.min(1, brush.textureDepth === undefined ? (brush.grainStrength === undefined ? 0.6 : brush.grainStrength) : brush.textureDepth)) : 0,
      /* 【第198轮】画世界纹理层与 PS 纹理都按画布坐标采样，对应 Procreate 的「纹理化」颗粒
         （textureApplication=1；鱼鱼鱼/吹石样本里背景质感、杂色纹理、质感叠加这类全是 1）。
         默认的「移动」(0) 会让网点/方格纹理跟着每个笔尖挪，间距 8% 时相邻笔尖错位叠加，糊成一坨。 */
      textureApplication: brush.hasTexture && (brush.textureCanvasSpace || brush.source === 'bru' || brush.source === 'abr') ? 1 : D.textureApplication,
      grainBlendMode: (function () {
        if (typeof brush.grainBlendMode === 'number' && isFinite(brush.grainBlendMode) && brush.grainBlendMode >= 0 && brush.grainBlendMode <= 28) return Math.round(brush.grainBlendMode);
        const mode = ir.grainToProcreate(brush.textureBlendMode ?? ir.bruGrainName(brush));
        if (mode !== undefined) return mode;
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
      taperSize: abrFade ? abrFade.size : taperArchiveVal(brush, 'taperSize', 'taperSize', 0.5, keepTaperParams),
      taperOpacity: abrFade ? abrFade.opacity : taperArchiveVal(brush, 'taperOpacity', 'taperOpacity', 0.5, keepTaperParams),
      taperStartLength: abrFade ? 0 : taperArchiveVal(brush, 'taperStartLength', 'taperStartLength', 0.2, keepTaperParams),
      taperEndLength: abrFade ? abrFade.end : taperArchiveVal(brush, 'taperEndLength', 'taperEndLength', 0.3, keepTaperParams),
      pencilTaperSize: abrFade ? abrFade.size : taperArchiveVal(brush, 'taperSize', 'pencilTaperSize', 0.5, keepTaperParams),
      pencilTaperOpacity: abrFade ? abrFade.opacity : taperArchiveVal(brush, 'taperOpacity', 'pencilTaperOpacity', 0.5, keepTaperParams),
      pencilTaperStartLength: abrFade ? 0 : taperArchiveVal(brush, 'taperStartLength', 'pencilTaperStartLength', 0.2, keepTaperParams),
      pencilTaperEndLength: abrFade ? abrFade.end : taperArchiveVal(brush, 'taperEndLength', 'pencilTaperEndLength', 0.3, keepTaperParams),
      ...(bruBurnt ? { burntEdgesAmount: bruBurnt.amount, burntEdgesBlendMode: bruBurnt.blend } : {}),
      wetEdgesAmount: brush.wetEdgesOn ? Math.max(0, Math.min(1, brush.wetEdgesAmount === undefined ? 0.4 : brush.wetEdgesAmount)) : 0,
      smudgeSize: brush.smudgeSize ?? (abrDrag !== undefined ? sizeParams.paintSize : brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount ?? 0.3)) : 0),
      smudgeOpacity: brush.smudgeOpacity ?? abrDrag ?? (brush.smudgeOn ? Math.max(0, Math.min(1, brush.smudgeAmount ?? 0.3)) : 0),
      // The archived BRU mix amount is not Smudge tool memory while its
      // switch is off. Retain the native Procreate tool value when available.
      dynamicsSmudgeAccumulation: brush.procreateSmudgeAccumulation !== undefined
        ? brush.procreateSmudgeAccumulation
        : (dormantBruSmudge ? 0 : (brush.smudgeAmount === undefined ? 0.5 : brush.smudgeAmount)),
      dynamicsMix: brush.dynamicsMix !== undefined ? Math.max(0, Math.min(1, Number(brush.dynamicsMix) || 0)) : (brush.smudgeOn && brush.source !== 'procreate' ? Math.max(0, Math.min(1, brush.smudgeAmount === undefined ? 0.3 : brush.smudgeAmount)) : D.dynamicsMix),
      dynamicsLoad: brush.dynamicsLoad !== undefined ? Math.max(0, Math.min(1, Number(brush.dynamicsLoad) || 0)) : (bruMixEnabled && Number.isFinite(brush.bruMixLen) ? Math.max(0, Math.min(1, brush.bruMixLen)) : D.dynamicsLoad),
      dynamicsPressureMix: Math.max(0, Math.min(1, brush.dynamicsPressureMix ?? D.dynamicsPressureMix)),
      dynamicsBlurJitter: Math.max(0, Math.min(1, brush.dynamicsBlurJitter ?? D.dynamicsBlurJitter)),
      dynamicsWetnessJitter: Math.max(0, Math.min(1, brush.dynamicsWetnessJitter ?? D.dynamicsWetnessJitter)),
      dynamicsMixSoftening: brush.dynamicsMixSoftening !== undefined ? Math.max(-1, Math.min(1, Number(brush.dynamicsMixSoftening) || 0)) : (bruMixEnabled && Number.isFinite(brush.bruMixWater) ? Math.max(0, Math.min(1, brush.bruMixWater)) : D.dynamicsMixSoftening),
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
      blendMode: (typeof brush.blendMode === 'number' && isFinite(brush.blendMode) && brush.blendMode >= 0 && brush.blendMode <= 30)
        ? Math.round(brush.blendMode)
        : (ir && ir.CANVAS_BLEND ? (ir.CANVAS_BLEND.toProcreate(ir.CANVAS_BLEND.fromBrush(brush)) ?? 0) : 0),
      dualBlendMode: (function () {
        if (typeof brush.dualBlendMode === 'number' && isFinite(brush.dualBlendMode) && brush.dualBlendMode >= 0 && brush.dualBlendMode <= 30) return Math.round(brush.dualBlendMode);
        const legacy = opts.referenceFrame === 'legacy' || opts.fidelity === false || !!opts.forceRebuild;
        const height = ir.DUAL_BLEND.ADOBE_LINEAR_HEIGHT;
        const child = brush.dualBrush;
        if (!legacy && brush.source === 'bru' && brush.dualOn && brush.bruDualBlendMode === 12 &&
            (brush.dualBlendMode === height.name || brush._rawNormalized?.bruDualBlendMode !== 12)) return height.code;
        if (!legacy && brush.source === 'abr' && brush.dualOn && brush.tip && brush.dualTip &&
            child?.enabled && child._abrNativeBlendMode === height.name &&
            brush.dualBlendMode === height.name && child.blend === height.name) return height.code;
        return ir.DUAL_BLEND.toProcreateCode(brush.dualBlendMode || child?.blend || '', legacy);
      })(),
      importedFromABR: brush.source === 'abr' || (secondary && !!brush._abrPairTransfer),
      name: brush.name || 'brush'
    };
    if (brush.source === 'abr' && brush._abrNativeTextureMode && brush.hasTexture &&
        !opts.noTextureBake && modeledParams.grainDepth > 0) {
      // All 19 non-reset imported ABR archives with an active embedded grain
      // have offset jitter off and movement 1. Explicit overrides win below.
      modeledParams.textureOffsetJitter = false;
      if (!secondary && brush._abrStampPaper) {
        modeledParams.textureApplication = 0;
        modeledParams.textureMovement = 1;
        modeledParams.renderingModulatedTransfer = true;
      }
      const single = !secondary && !brush.dualOn && !brush.dualSubBrush && !brush.dualTip;
      // Texturized ignores depth jitter. For individual stamps at least a
      // full square diagonal apart (plotSpacing 1), the per-tip variation can
      // run in Moving without breaking the phase of an overlapping pattern.
      if (single && brush.abrTextureCoverage === true && !brush.textureCanvasSpace &&
          modeledParams.grainDepthJitter > 0 && brush.dynamicsControlTextureDepth === 0 &&
          plotSpacing >= 1 && !modeledParams.plotSpacingJitter && !modeledParams.shapeCount &&
          !modeledParams.plotJitter && !modeledParams.plotJitterLongitudinal) {
        modeledParams.textureApplication = 0;
        modeledParams.textureMovement = 1;
      }
      // Photoshop Subtract: max(0, a-g) = Linear Burn(a, 1-g).
      // Invert the grain and signed brightness together. Leave composite
      // masks alone because Dual Brush can apply them in a different order.
      if (single && brush.textureBlendMode === 'Sbtr' && brush.grainBlendMode === undefined) {
        modeledParams.grainBlendMode = linearBurnGrain;
        modeledParams.textureInverted = !modeledParams.textureInverted;
        if (modeledParams.textureBrightness)
          modeledParams.textureBrightness = -modeledParams.textureBrightness;
      }
    }
    // High imported scatter can exceed our validated 0..10 archive range.
    // Compare the actual emitted axes, so disabled controls and a native
    // layer that is about to be restored do not get a clipping warning.
    if (brush._abrPairedPitch && opts._onSpacingClamp) {
      const [spacing, short, long] = brush._abrPairedPitch;
      const raw = spacing * short / long * brush.roundness / 100;
      const d = brush._abrPortraitDiameter;
      const nominal = d ? inverseSamplePitch(Math.max(100,spacing * Math.max(1,Math.round(d*short/long))) / d, d) : brush._abrSingleDiameter
        ? abrSinglePitch(raw,brush._abrSingleDiameter,brush._abrMeasuredStep) : raw;
      const actual = modeledParams.plotSpacing * 100 * PROCREATE_SPACING_SCALE;
      const before = Number(nominal.toFixed(2)), after = Number(actual.toFixed(2));
      if (after > before) {
        const reason = actual <= .050001 ? '避免印章过密' :
          '保留 ' + Number(brush.sizePx.toFixed(2)) + ' px 的笔径';
        opts._onSpacingClamp('「' + (brush.name || '画笔') + '」的' + (secondary ? '副笔' : '主笔') +
          '间距由' + (before ? ' ' + before + '%' : '小于 0.01%') + ' 调至 ' + after + '%，以' + reason + '。');
      }
    }
    if (brush.scatterOn && brush.scatterPct > 0 && opts._onSpacingClamp &&
        (brush.source === 'abr' || brush.source === 'bru' || (secondary && !brush.source)) &&
        !brush._nativeArchiveRestore && !brush._pcScalarRestore && !brush._carriedProcreateGrain) {
      const expected = isAbrRawScatter(brush, opts) ? brush.scatterPct / 2 : brush.scatterPct;
      const actual = nativePlotJitter(modeledParams).scatterPct;
      if (actual + .01 < expected)
        opts._onSpacingClamp('「' + (brush.name || '画笔') + '」的' + (secondary ? '副笔' : '主笔') +
          '位置散布为 ' + Number(brush.scatterPct.toFixed(2)) + '%，本次写入 Procreate 时已限制到 ' +
          Number((isAbrRawScatter(brush, opts) ? actual * 2 : actual).toFixed(2)) + '%');
    }
    if (flowPressure !== undefined) modeledParams.dynamicsPressureOpacityTransfer = flowPressure;
    // In Photoshop clVr, pressure or tilt controls the range above the minimum.
    // Keep the independent random amount on its own tip or stroke clock.
    if (brush.source === 'abr' && brush.colorDynamicsOn === true && opts.referenceFrame !== 'legacy' &&
        Number.isFinite(brush.colorMinRatio) && brush.colorMinRatio >= 0 && brush.colorMinRatio <= 1) {
      if (brush.dynamicsControlColor === 2 && opts.pressure !== false)
        modeledParams.dynamicsPressureSecondaryColor = 1 - brush.colorMinRatio;
      if (brush.dynamicsControlColor === 3)
        modeledParams.dynamicsTiltSecondaryColor = 1 - brush.colorMinRatio;
    }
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
    if (brush._bruFleckPair) modeledParams.textureFilter = brush.textureFilter ?? false;
    if (fromGoPaint || goReturn) modeledParams.brushConvGoPressure = '1';
    const params = Object.assign(D, modeledParams, ir.goWetMix(brush));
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
    if (!params.textureOffsetJitter && (brush.bruTexRandOffsetPct || 0) > 0) params.textureOffsetJitter = true;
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
    if (opts.pressure !== false && !curves.dynamicsPressureOverall) {
      const srcCurve = Array.isArray(brush.pressureCurve) && brush.pressureCurve.length >= 2 ? brush.pressureCurve
        : (Array.isArray(brush.gopaintPressureCurve) && brush.gopaintPressureCurve.length >= 2
            ? brush.gopaintPressureCurve.map(function (pt) { return { x: (Number(pt.x) || 0) / 255, y: (Number(pt.y) || 0) / 255 }; }) : null);
      if (srcCurve) {
        const clean = [];
        for (const p of srcCurve) {
          const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
          const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
          if (!isFinite(x) || !isFinite(y) || x < 0 || x > 1 || y < 0 || y > 1) { clean.length = 0; break; }
          clean.push([x, y]);
        }
        clean.sort(function (a, b) { return a[0] - b[0]; });
        const linear = clean.length === 2 && Math.abs(clean[0][0]) < 1e-5 && Math.abs(clean[0][1]) < 1e-5 &&
          Math.abs(clean[1][0] - 1) < 1e-5 && Math.abs(clean[1][1] - 1) < 1e-5;
        if (clean.length >= 2 && !linear) curves.dynamicsPressureOverall = clean;
      }
    }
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
    } else nativeFlowOff(brush, params);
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
        Object.keys(native).some(key => /^brushConv/i.test(key) &&
          (key !== 'brushConvAbrFixedPaper' || !originalMultiplyMarker(brush,native)))) return false;
    const fingerprint = util.brushFingerprint({tip:brush._grainRgba});
    if (!brush.grainFromLibrary) return !!brush._rawGrain?.length && brush._rawGrainState === fingerprint;
    const path = native.bundledGrainPath;
    if (brush._rawGrain?.length || typeof path !== 'string' || path === '$null' || !path ||
        brush.bundledGrainPath !== path || brush._rawNormalized?.bundledGrainPath !== path) return false;
    return (brush._rawNormalized.grainFromLibrary && brush._rawGrainState === fingerprint) ||
      (brush._pcLateLibraryGrain?.path === path && brush._pcLateLibraryGrain.fingerprint === fingerprint);
  }

  // R913–915. The Procreate slider for a partially opaque BRU
  // layer is a rendering correction, not a new native opacity.
  const bruInkKeys = ['maxOpacity','paintOpacity','minOpacity','dynamicsGlazedFlow',
    'dynamicsPressureOpacity','dynamicsPressureOpacityTransfer','renderingMaxTransfer',
    'renderingModulatedTransfer','renderingRecursiveMixing','shapeInverted'];

  function writeBruPairOpacity(b, opts, p, shape, secondary) {
    const a = b.opacity;
    if (b.source !== 'bru' || !shape?.length || (!secondary && !b.dualOn) ||
        opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
        !(a > 0 && a < 1) || p.renderingMaxTransfer || !p.renderingRecursiveMixing ||
        Math.abs(p.maxOpacity - Math.pow(a, .4)) > 1e-6) return;
    p.brushConvBruPairOpacity = JSON.stringify({opacity:a, secondary:!!secondary,
      tip:util.md5(shape), controls:scatterSignature(p,bruInkKeys)});
  }

  function restoredBruPairOpacity(b, opts, secondary) {
    const text = b?._params?.brushConvBruPairOpacity, base = b?._rawNormalized;
    if (typeof text !== 'string' || text.length > 256 || !base || !b._rawShape?.length ||
        opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
        ['opacity','flowPct','pressureOpacity','minOpacityRatio','minFlowRatio',
          'shapeInverted'].some(k=>b[k] !== base[k]) ||
        b._rawTipState !== util.brushFingerprint({tip:b.tip}, new WeakMap())) return;
    let m;
    try { m = JSON.parse(text); } catch (_) { return; }
    if (!Number.isFinite(m?.opacity) || !(m.opacity > 0 && m.opacity < 1) ||
        m.secondary !== !!secondary || m.tip !== util.md5(b._rawShape)) return;
    const p = validatedNativeParams(b._rawArchive);
    if (p?.brushConvBruPairOpacity !== text || p.renderingMaxTransfer || !p.renderingRecursiveMixing ||
        !Number.isFinite(p.maxOpacity) || Math.abs(p.maxOpacity - Math.pow(m.opacity, .4)) > 1e-6 ||
        m.controls !== scatterSignature(p,bruInkKeys) ||
        m.controls !== scatterSignature(b._params,bruInkKeys)) return;
    return m.opacity;
  }

  function buildArchive(brush, opts, shapeBytes, grainBytes, secondary, shapeRef, entries) {
    // A parsed BRU keeps dynamicsMix as an alias of its active strength.
    // After an explicit switch/amount edit that alias may still be stale.
    const base = brush.source === 'bru' && brush._rawState;
    if (base && (brush.smudgeOn !== base.smudgeOn || brush.smudgeAmount !== base.smudgeAmount)) {
      brush = {...brush, dynamicsMix:brush.smudgeOn ? brush.smudgeAmount : 0};
    } else if (base && brush.smudgeOn && changedBridgeNumber(brush.dynamicsMix, base.dynamicsMix) &&
               brush.dynamicsMix >= 0 && brush.dynamicsMix <= 1) {
      brush = {...brush, smudgeAmount:brush.dynamicsMix, smudgeOn:brush.dynamicsMix > 0};
    }
    const params = archiveParams(brush, opts, secondary);
    writeBruPairOpacity(brush,opts,params,shapeBytes,secondary);
    if (!secondary) {
      projectAbrTile(brush, opts, params, grainBytes);
      projectAbrVariation(brush, opts, params, shapeBytes);
    }
    if (base && !secondary && shapeBytes && !grainBytes && bruPitchForProcreate(brush,opts) !== undefined) {
      const stamp = {version:1, engine:!!(brush.bruEngineNew || brush._bruShortStamp),
        spacing:brush.spacingPct, shape:util.md5(shapeBytes)};
      params.brushConvBruStamp = JSON.stringify({...stamp, controls:bruStampSignature(params,stamp)});
    }
    if (brush.source === 'abr' && brush._abrFixedPaperScale && grainBytes && params.textureApplication === 1 &&
        params.grainBlendMode === multiplyGrain && !secondary)
      params.brushConvAbrFixedPaper = Math.round(100 * brush._abrFixedPaperScale) + ':' + util.md5(grainBytes);
    if (!secondary && brush.source === 'abr' && grainBytes && (brush._abrMixPaper || brush._abrStampPaper))
      params.brushConvAbrSamplePaper = brush.textureBlendMode + ':' + util.md5(grainBytes);
    const rawMainScatter = !secondary && brush.source === 'abr' && shapeBytes &&
      isAbrRawScatter(brush, opts) && brush.scatterOn &&
      Number.isFinite(brush.scatterPct) && brush.scatterPct > 0 && brush.scatterPct <= 1000 &&
      !params.brushConvAbrVariation && brush._abrScatterRange === undefined && !brush._abrPairedPitch;
    const rawSubCandidate = !secondary && brush.source === 'abr' && shapeBytes && entries &&
      brush.dualOn && brush.dualTip && opts?.referenceFrame !== 'legacy' &&
      !brush._abrMovingSpray && brush._abrSecondaryScatter?.range === undefined
      ? secondaryBrush(brush) : null;
    const rawSubScatter = !!(rawSubCandidate && rawSubCandidate.scatterOn &&
      Number.isFinite(rawSubCandidate.scatterPct) && rawSubCandidate.scatterPct > 0 && rawSubCandidate.scatterPct <= 1000);
    if (!secondary && brush.source === 'abr' && shapeBytes &&
        (brush._abrScatterRange !== undefined || brush._abrPairedPitch || entries || brush._abrRotationPct ||
         brush._abrFixedAngle || brush._abrKeepNoInterval || rawMainScatter || rawSubScatter)) {
      const noInterval = brush._abrKeepNoInterval ? scatterSignature(params,intervalControls) : undefined;
      const angle = brush._abrFixedAngle ? {...brush._abrFixedAngle,direction:params.shapeRotation} : undefined;
      const paperDabs = brush._abrPaperDabs ? scatterSignature(params,depositControls) : undefined;
      const rotation = brush._abrRotationPct ? {pct:brush._abrRotationPct,
        controls:scatterSignature(params, rotationControls)} : undefined;
      const primary = brush._abrScatterRange !== undefined || brush._abrPairedPitch
        ? {range:brush._abrScatterRange, roundness:brush._abrScatterRoundness ?? brush.roundness, diameter:brush._abrSingleDiameter,
           measuredStep:brush._abrMeasuredStep, portrait:brush._abrPortraitDiameter, drag:brush._abrDragPitch,
           extraDabs:brush._abrExtraDabs ? scatterSignature(params,countControls) : undefined,
           pressure:brush._abrMovingSpray && brush.dynamicsControlScatter === 2 ? true : undefined,
           controls:scatterSignature(params), pitch:brush._abrPairedPitch}
        : rawMainScatter ? {range:brush.scatterPct, half:true, controls:scatterSignature(params)} : undefined;
      const archive = entries?.find(e => e.name === 'Brush.archive')?.data;
      const image = entries?.find(e => e.name === 'Shape.png')?.data;
      const childMeta = rawSubScatter
        ? {...(brush._abrSecondaryScatter || {flip:false}), range:rawSubCandidate.scatterPct, half:true}
        : brush._abrSecondaryScatter;
      const child = archive && image ? {...childMeta, paperDabs,
        archive:util.md5(archive),shape:util.md5(image)} : undefined;
      if (child && brush._abrFittedPair) params.brushConvAbrFit = JSON.stringify({
        version:1, request:brush._abrFittedPair, controls:scatterSignature(params,depositControls),
        shape:util.md5(shapeBytes), child:child.archive, mask:child.shape});
      const scatterChild = (brush._abrSecondaryScatter || rawSubScatter) ? child : undefined;
      if (primary || scatterChild || rotation || angle || noInterval) params.brushConvAbrScatter = JSON.stringify({
        version:1, shape:util.md5(shapeBytes), primary, secondary:scatterChild, rotation, angle, noInterval});
    }
    if (brush._abrAspect && shapeBytes) {
      const {width, height, roundness, angle, content, sample} = brush._abrAspect;
      params.brushConvAbrAspect = JSON.stringify({version:sample ? 2 : 1, width, height, roundness, angle, content, sample,
        direction:content ? undefined : params.shapeRotation, fullRange:brush._abrFullRange, shape:util.md5(shapeBytes)});
    }
    if (shapeRef) {
      params.bundledShapePath = shapeRef;
      params.shapeInverted = !!brush.shapeInverted;
    } else if (shapeBytes && brush.source === 'procreate' && brush._bundledShapeLookupDeferred) {
      params.bundledShapePath = null;
    }
    // Plain-tip output must not carry a hidden copy of an excluded BRU
    // texture. Keep the unrelated native round-trip and shape metadata.
    // Editable main-tip follow, not grain rotation or continuous Ribbon warp.
    // The CSP parser attests the linked single material. A cached older
    // import may only have the native marker and no unified direction.
    const cspLine = (brush.source === 'csp' || brush.source === 'mtd') && brush._cspStroke?.lineShapeRgba;
    if (!secondary && shapeBytes && cspLine && brush.tip?.rgba === cspLine && brush.tipSource !== 'grain' &&
        (brush.bruRotationMode === undefined || brush.bruRotationMode === 1) &&
        (brush.dynamicsControlAngle === undefined || brush.dynamicsControlAngle === 6) &&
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
    dynamicsPressureMix:'dynamicsPressureMix',dynamicsBlurJitter:'dynamicsBlurJitter',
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
      dynamicsControlAngle:['shapeRotation','shapeAzimuth'],bruRotationMode:['shapeRotation','shapeAzimuth'],angleFollowStroke:['shapeRotation','shapeAzimuth'],
      pressure:['dynamicsPressureSize'],pressureSize:['dynamicsPressureSize'],pressureOpacity:['dynamicsPressureOpacity'],
      scatterOn:['plotJitter','plotJitterLongitudinal'],scatterPct:['plotJitter','plotJitterLongitudinal'],
      scatterBothAxes:['plotJitterLongitudinal'],scatterCount:['shapeCount'],
      angleJitterDeg:['shapeScatter'],procreateRotationScatterPct:['shapeScatter'],
      countJitterPct:['shapeCountJitter'],spacingJitterPct:['plotSpacingJitter'],falloffPct:['dynamicsFalloff'],
      flipXJitter:['shapeFlipXJitter'],flipYJitter:['shapeFlipYJitter'],smoothingStrength:['plotSmoothing'],
      sizeJitterPct:['dynamicsJitterSize'],opacityJitterPct:['dynamicsJitterOpacity'],
      roundnessJitterPct:['jitterShapeRoundness'],minRoundnessRatio:['dynamicsPressureShapeRoundnessMinimum'],
      tiltSizeDyn:['dynamicsTiltSize'],tiltOpacityDyn:['dynamicsTiltOpacity'],
      tiltGradationDyn:['dynamicsTiltGradation'],tiltSpreadDyn:['dynamicsTiltBleed'],
      shapeAzimuth:['shapeAzimuth'],
      tiltAngleDeg:['dynamicsTiltAngle'],tiltRoundnessDyn:['dynamicsTiltShapeRoundness'],speedSizeDyn:['dynamicsSpeedSize'],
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
    } else nativeFlowOff(brush, changes, brush._rawArchive);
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


  // Explicit target controls override edits to the native child, which
  // in turn override copies flattened when the brush was first parsed.
  const secondaryEdits = [
    ['useScatter','scatterOn'],['bothAxes','scatterBothAxes'],['count','scatterCount',0,100],
    ['spacing','spacingPct',0,1000],['diameter','sizePx',.1,5000],
    ['scatterPct','scatterPct',0,1000],['countJitterPct','countJitterPct',0,100],
    ['angle','angle',-360,360],['roundness','roundness',0,100],['shapeInverted','shapeInverted'],
    ['flowPct','flowPct',0,1],['opacity','opacity',0,1],['minOpacityRatio','minOpacityRatio',0,1],
    ['pressureOpacity','pressureOpacity'],['pressureFlow','pressureFlow'],
    ['hasTexture','hasTexture'],['textureInverted','textureInverted'],['textureScale','textureScale',0,4],
    ['textureDepth','textureDepth',0,1],['textureRotation','textureRotation',-Math.PI*2,Math.PI*2],
    ['textureBrightness','textureBrightness',-100,100],['textureContrast','textureContrast',-100,100]
  ];
  // In modern Normal pairs a library child may still carry the neutral
  // R926 iPad 真机隔块留出实测：Procreate 双笔组合副笔实际直径由主笔 paintSize 驱动，
  // 遵循 256 * (sub.minSize + (sub.maxSize - sub.minSize) * main.paintSize)（含历史上
  // 从 ABR 导入并保存为 Procreate 笔刷的双笔）。仅排除本转换器带签名的无损往返档与手改副径。
  function adobeLinkedSecondarySize(b, opts) {
    opts = opts || {};
    const child = b?.dualSubBrush, p = b?._params, sub = child?._params;
    const hasConv = o => !!o && Object.keys(o).some(k => /^brushConv/i.test(k));
    if (b?.source !== 'procreate' || !b.dualOn || !b.dualBrush || b.dualBrush.enabled === false ||
        !p || !sub || b._bruExtra || b._nativeDualFromBru ||
        restoredAbrDualRatio(b) !== undefined || hasConv(p) || hasConv(sub) ||
        opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.fidelity === false ||
        (opts._sampleComputedAbrTip && !opts._adobeToolPreset)) return;
    if (!Number.isFinite(p.paintSize) || p.paintSize < 0 ||
        !Number.isFinite(sub.minSize) || !Number.isFinite(sub.maxSize) ||
        sub.minSize < 0 || sub.maxSize < sub.minSize) return;
    // 用户显式编辑过副径或主径时尊重用户编辑，不覆盖。
    if (child._rawNormalized && child.sizePx !== child._rawNormalized.sizePx) return;
    if (b.dualBrush.diameter !== undefined && child.sizePx !== undefined &&
        Math.abs(b.dualBrush.diameter - child.sizePx) > 1e-6) return;
    const range = nativeSizeRange(sub);
    const size = nativePixelValue(nativeSizeDiameter({ ...range, slider: p.paintSize }, 1));
    if (Number.isFinite(size) && size >= 1 &&
        (child.sizePx === undefined || Math.abs(size - child.sizePx) > 0.01)) return size;
  }

  // Dense recursive paint can accumulate beyond one dab's alpha. In PS
  // the tool opacity would cap the entire path instead. Only reuse this
  // value as flow when the original flow channel is fully open and idle.
  function adobeRecursiveFlow(b, opts) {
    const p = b?._params, raw = b?._rawNormalized;
    if (b?.source !== 'procreate' || !b._rawArchive?.length || !b.tip || !b.hasTexture ||
        b.dualOn || b.dualTip || b.smudge || b.eraser || b.textureBlendMode ||
        b.grainBlendMode !== 8 || p?.grainBlendMode !== 8 || p.grainBlendModeExtended !== 8 ||
        p.version !== 4 || p.importedFromABR !== false || p.textureApplication !== 0 ||
        !p.renderingRecursiveMixing || p.renderingMaxTransfer !== false || p.renderingModulatedTransfer !== false ||
        p.dynamicsGlazedFlow !== 1 || p.dynamicsPressureOpacityTransfer !== 0 ||
        b.flowPct !== 1 || b.flowJitterPct || b.pressureFlow || b.dynamicsControlFlow ||
        p.paintOpacity !== 1 || !(b.opacity > 0 && b.opacity < 1) || b.opacity !== p.maxOpacity ||
        b.opacity !== raw?.opacity || b.flowPct !== raw.flowPct ||
        !(b.spacingPct > 0 && b.spacingPct < 1) || b.spacingPct !== raw.spacingPct ||
        opts?.referenceFrame === 'legacy' || opts?.forceRebuild || opts?.fidelity === false ||
        opts?.opacity != null || opts?.flowPct != null || opts?.spacingOverride > 0 ||
        opts?.textureMode === 'bake' || (opts?._sampleComputedAbrTip && !opts?._adobeToolPreset)) return;
    return b.opacity;
  }

  // Two layers can reference one image at different pitches. Require
  // at least one output pixel of relative drift across the common radius.
  // Avoid assuming the child diameter when the parent links its slider.
  function distinctAdobeGrainPitches(b, s, opts) {
    if (!b.grainFromLibrary ||
        b._params.textureApplication !== 0 || b.textureCanvasSpace ||
        b.textureRotation || b.grainRotationFollow ||
        b.dualBrush.diameter !== s.sizePx) return false;
    for (const layer of [b,s]) {
      if (!(layer.textureScale > 0) || layer.textureScale !== layer._params.textureScale ||
          !(layer.sizePx > 0) || layer.sizePx !== layer._rawNormalized?.sizePx) return false;
    }
    const scale = opts.sizeScale ?? 1;
    if (b.dualBlendMode === 0 && adobeLinkedSecondarySize(b, opts) !== undefined) return false;
    const primary = b.sizePx * b.textureScale * scale;
    const secondary = s.sizePx * s.textureScale * scale;
    // Count only the zoom-following fraction of the offset. A shared
    // paper anchored almost entirely to the canvas can otherwise produce
    // isolated rounding noise without a resolvable second pitch.
    const radius = Math.min(b.sizePx, s.sizePx) * scale * s._params.textureZoom / 2;
    return Math.min(primary, secondary) >= 2 &&
      radius * Math.abs(primary - secondary) >= Math.max(primary, secondary);
  }

  // Some library pairs retain import or legacy switches even though the
  // visible shapes and papers now come entirely from Procreate. Require
  // both original library layers, including late-loaded assets. Never
  // retexture an embedded Photoshop sample or a replacement mask.
  function intactAdobeLibraryPair(b, s) {
    if (s.dualOn || s.dualSubBrush || b.dualBrush.diameter !== s.sizePx ||
        b._rawDualTipState !== util.brushFingerprint({tip:b.dualTip})) return false;
    for (const layer of [b,s]) {
      const p = layer._params, raw = layer._rawNormalized;
      if (!layer.shapeFromLibrary || !layer.grainFromLibrary || !layer.tip?.rgba ||
          !layer._grainRgba?.rgba || layer._rawShape?.length || layer._rawGrain?.length ||
          layer._patternPixels || layer._rawPreset || layer._rawAbrPack ||
          !p.bundledGrainPath || p.bundledGrainPath !== layer.bundledGrainPath ||
          p.bundledShapePath !== layer.bundledShapePath || layer.sizePx !== raw?.sizePx ||
          layer.textureScale !== p.textureScale || layer.textureRotation !== p.textureRotation ||
          layer._rawTipState !== util.brushFingerprint({tip:layer.tip})) return false;
      const grain = layer._pcLateLibraryGrain?.fingerprint || layer._rawGrainState;
      if (grain !== util.brushFingerprint({tip:layer._grainRgba})) return false;
    }
    return true;
  }

  // A Photoshop dual sample has no second pattern slot. Preserve the
  // tip-relative component of a moving grain at one reproducible phase.
  function adobeSecondaryGrain(b, opts, calibration) {
    opts = opts || {};
    const s = b?.dualSubBrush, p = b?._params, q = s?._params, g = s?._grainRgba;
    if (b?.source !== 'procreate' || !b.dualOn || !b.dualBrush?.enabled ||
        !b.tip || !(b.dualTip?.w > 0 && b.dualTip.h > 0) || !s?.hasTexture ||
        !b._rawArchive?.length || !b._rawSubArchive?.length || b._bruExtra || b._nativeDualFromBru ||
        !b.bundledShapePath || !s.bundledShapePath || !s.grainFromLibrary ||
        !s.bundledGrainPath ||
        !(g?.w > 0 && g.h > 0) || g.rgba?.length !== g.w * g.h * 4 || s._patternPixels ||
        opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.fidelity === false ||
        opts.noTextureBake || opts.grainBake === false || (opts._sampleComputedAbrTip && !opts._adobeToolPreset) ||
        ![0,1,4,8,9,10,11,26,28].includes(b.dualBlendMode) || b.dualBlendMode !== b.dualBrush.blend ||
        p?.dualBlendMode !== b.dualBlendMode || p.dualBlendModeExtended !== b.dualBlendMode) return;
    for (const layer of [p,q]) {
      if (layer?.version !== 4 || typeof layer.importedFromABR !== 'boolean' ||
          typeof layer.legacyNormalDual !== 'boolean') return;
    }
    const mode = b.dualBlendMode, shared = b.bundledGrainPath === s.bundledGrainPath;
    // A leaf has no dual of its own. Only accept a legacy child in
    // Normal when both of its saved blend fields explicitly agree.
    if (p.legacyNormalDual && ![11,26,28].includes(mode)) return;
    if (mode === 0 && q.legacyNormalDual &&
        (q.dualBlendMode !== 0 || q.dualBlendModeExtended !== 0)) return;
    const rectangular = b.dualTip.w !== b.dualTip.h || g.w !== g.h;
    const needsLibrary = rectangular || p.importedFromABR || q.importedFromABR ||
      (p.legacyNormalDual && mode !== 28) || (mode === 0 && (q.legacyNormalDual || shared));
    // Do not enable a diameter, opacity or primary-depth correction
    // outside its independently calibrated domain.
    if (calibration && (needsLibrary || mode === 4 || mode === 26 ||
        p.legacyNormalDual || q.textureZoom !== 1 || shared ||
        s.textureOffsetJitter !== true || s.grainBlendMode === 10)) return;
    if (shared && !distinctAdobeGrainPitches(b,s,opts)) return;
    // No random offset means a fixed registration, not a disabled grain.
    // Only keep aligned frames with an explicit zero rotation.
    if (s.textureOffsetJitter !== true && !(s.textureOffsetJitter === false &&
        q.textureOffsetJitter === false && [0,4,8,26,28].includes(mode) &&
        q.textureRotation === 0 && q.textureFilterMode === 0)) return;
    if (calibration === 'depth' && (q.legacyNormalDual || s.textureMovement !== 1 || s.textureScale < 1)) return;
    if (calibration !== 'depth' && !g.rgba.some(v => v !== 255)) return;
    if (q.textureApplication !== 0 || s.textureCanvasSpace ||
        !Number.isFinite(q.textureZoom) || !(q.textureZoom > 0 && q.textureZoom <= 1) ||
        !(s.textureMovement > 0 && s.textureMovement <= 1) ||
        s.textureRotation !== 0 || s.grainRotationFollow || q.textureDepthTilt !== false ||
        q.textureOrientation !== 1 ||
        q.grainOrientation !== 1 || !Number.isFinite(s.textureScale) ||
        !(s.textureScale > 0) || Math.max(b.dualTip.w,b.dualTip.h) * s.textureScale *
          Math.min(g.w,g.h) / Math.max(g.w,g.h) < 2 ||
        !(s.textureDepth > 0 && s.textureDepth <= 1) || ![1,8,10].includes(s.grainBlendMode) ||
        q.grainBlendMode !== s.grainBlendMode || q.grainBlendModeExtended !== s.grainBlendMode) return;
    if (needsLibrary && !intactAdobeLibraryPair(b,s)) return;
    return s;
  }

  // PS 27.2 loses thin marks when a moving linear-burn pattern shrinks
  // against a second multiply mask. Attenuate the adjustable depth range
  // by the square root of the pattern period ratio. Linear attenuation
  // overfilled the 48/96 px trials. Leave the original diameter alone.
  function adobeReducedGrainDepth(b, opts) {
    const scale = opts?.sizeScale, p = b?._params, raw = b?._rawNormalized;
    if (!Number.isFinite(scale) || !(scale > 0 && scale < 1) || !raw ||
        !b.hasTexture || b.textureBlendMode || b.grainBlendMode !== 8 ||
        p?.grainBlendMode !== 8 || p.grainBlendModeExtended !== 8 ||
        b.dualBlendMode !== 28 || !p.renderingRecursiveMixing ||
        p.textureApplication !== 0 || p.textureZoom !== 1 || p.textureDepthTilt !== false ||
        b.textureMovement !== 1 || !b.textureOffsetJitter || b.textureCanvasSpace ||
        !(b.textureScale >= 1 && b.sizePx > 48) || !Number.isFinite(b.sizePx) ||
        !(b.grainDepthMinimum > 0 && b.grainDepthMinimum < b.textureDepth && b.textureDepth <= 1) ||
        opts.textureMode === 'bake' || opts.spacingOverride > 0 ||
        !adobeSecondaryGrain(b, opts, 'depth')) return;
    for (const k of ['sizePx','textureDepth','grainDepthMinimum','grainDepthJitter',
                     'textureScale','textureMovement','textureOffsetJitter','spacingPct']) {
      if (b[k] !== raw[k]) return;
    }
    const period = size => Math.max(48, Math.min(256, size));
    const ratio = period(b.sizePx * scale) / period(b.sizePx);
    if (ratio < 1) return b.grainDepthMinimum + (b.textureDepth - b.grainDepthMinimum) * Math.sqrt(ratio);
  }

  function resolveSecondaryEdits(b, nativeOutput = false) {
    if (b?.source !== 'procreate' || !b._rawNormalized) return b;
    // Native writing can keep an embedded shape and patch its switch.
    // Other formats need the new coverage before their own flip/rotation.
    const main = !nativeOutput && editedShapeTip(b, undefined, false);
    if (main) b = {...b,tip:main};
    if (!b.dualOn || !b.dualBrush || !b._rawNormalized.dualOn) return b;
    const a = b.dualBrush, s = b.dualSubBrush, before = s?._rawNormalized;
    if (a.enabled === false) return {...b,dualOn:false};
    if (!before || !s._rawArchive?.length || !b._rawSubArchive?.length ||
        (s._rawArchive !== b._rawSubArchive && util.md5(s._rawArchive) !== util.md5(b._rawSubArchive))) return b;
    let child = s, link = a, tip = b.dualTip;
    function sync(field, value, key = field) {
      if (s[field] !== value) {
        if (child === s) child = {...s};
        child[field] = value;
      }
      if (a[field] !== value || (a[key] !== undefined && a[key] !== value)) {
        if (link === a) link = {...a};
        link[field] = link[key] = value;
      }
    }
    for (const [key,field,min,max] of secondaryEdits) {
      const original = field === 'hasTexture' && s._pcLateLibraryGrain ? before.textureDepth > 0 : before[field];
      // Distinct, explicit rotations invalidate the saved sample frame.
      // Preserve both so restoreAbrSampleAspect can detect the conflict.
      if (field === 'angle' && a.angle !== s.angle && a.angle !== original && s.angle !== original &&
          Number.isFinite(a.angle) && Number.isFinite(s.angle)) continue;
      const explicit = a[key] !== undefined && (key !== field || key === 'scatterPct' || key === 'countJitterPct') &&
        (key === 'useScatter' || key === 'bothAxes' || key === 'count' || a[key] !== original);
      let value = explicit ? a[key] : s[field] !== original ? s[field] : a[field];
      if (value !== original && (min === undefined ? typeof value !== 'boolean' :
          !Number.isFinite(value) || value < min || value > max)) value = original;
      if (value !== undefined) sync(field, value, key);
    }
    // Compare pixels only when separate snapshots disagree. A compressed
    // parent image is also an explicit replacement and takes precedence.
    const hashes = new WeakMap();
    function changed(image, state) {
      const pixels = image && image.w * image.h;
      return pixels > 0 && (image.rgba ? image.rgba.length >= 4*pixels :
        image.data?.length >= pixels*(image.bpp || 1)) && util.brushFingerprint({tip:image}, hashes) !== state;
    }
    if (tip && (tip !== s.tip || tip !== a.tip) && b._rawDualTipState === s._rawTipState) {
      if (!changed(tip,b._rawDualTipState)) {
        if (changed(s.tip,s._rawTipState)) tip = s.tip;
        else if (changed(a.tip,s._rawTipState)) tip = a.tip;
      }
      if (changed(tip,b._rawDualTipState)) sync('tip',tip);
    }
    if (!nativeOutput && tip === child.tip) {
      const edited = editedShapeTip(child, undefined, false);
      if (edited) sync('tip',tip = edited);
    }
    if (s._grainRgba !== a._grainRgba) {
      const base = s._pcLateLibraryGrain?.fingerprint || s._rawGrainState;
      if (changed(s._grainRgba,base)) sync('_grainRgba',s._grainRgba);
      else if (changed(a._grainRgba,base)) sync('_grainRgba',a._grainRgba);
    }
    return child === s && link === a && tip === b.dualTip ? b :
      {...b,dualSubBrush:child,dualBrush:link,dualTip:tip};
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
      ...(brush.source === 'bru' ? {_bruDualSub:true} : {}),
      ...(brush.source === 'bru' && (brush._bruFixedPaper || brush._bruBurnPair) ? {_bruPaperSub:true, _bruDoubleHit:!!brush._bruDoubleHit} : {}),
      ...(brush.source === 'abr' && !brush._abrPairTransfer ? {_abrDualSub:true} : {}),
      ...(brush.source === 'abr' && brush._abrSecondaryScatter?.range === undefined && !brush._abrMovingSpray ? {_abrRawSubScatter:true} : {}),
      ...(brush.source === 'abr' && (!brush._rawDualState || brush._rawDualState === util.brushFingerprint({dualBrush:info, dualOn:brush.dualOn, dualBlendMode:brush.dualBlendMode})) ? {_abrSubUneditedSpacing:true} : {}),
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

  // R890. A linked alpha backing and its luminance detail share a frame
  // in Paint World. With separate floors the backing grew from 46 to 53
  // pixels on iPad. Match their absolute floors, keeping both standalone
  // diameters and the common maximum. Leave independently edited layers alone.
  function linkedStampFloor(main, sub, opts) {
    const link = main.dualBrush, scale = opts.sizeScale ?? 1;
    if (!link?.enabled || link.blend !== 'normal' || main.dualBlendMode !== 'normal' ||
        !main._rawMeta?.length || !main.bruLinkTemplate?.length ||
        !main.bruShapeRgbOpacity || sub.bruShapeRgbOpacity || !main.bruDualEnabled ||
        link._rawState?.oldTexId !== sub.oldTexId || link.diameter !== sub.sizePx ||
        !(main.minSizeRatio > 0 && main.minSizeRatio < 1) || sub.minSizeRatio !== main.minSizeRatio ||
        link.minSizeRatio !== sub.minSizeRatio || main.maxSizePx !== sub.maxSizePx ||
        !(sub.sizePx <= sub.maxSizePx && sub.maxSizePx <= 4096) ||
        main.tip?.w !== sub.tip?.w || main.tip?.h !== sub.tip?.h ||
        main.tip?.w !== main.tip?.h || main.dualSubBrush.tip !== main.dualTip) return;
    for (const b of [main,sub]) {
      const old = b._rawState, raw = b._rawTipPng || b.tip?.raw;
      if (!raw?.length || !b.tip?.rgba || !b.pressureSize || b.roundness !== 100 ||
          b.bruShapeInverted || b.sizeJitterPct || b.flipX || b.flipY || b.bruRotationMode !== 1 ||
          b.sizePx !== old.sizePx * scale || b.opacity !== 1 || b.flowPct !== 1 ||
          ['oldTexId','bruUuid','bruShapeRgbOpacity','pressureSize','minSizeRatio','maxSizePx',
           'roundness','bruRotationMode'].some(k => b[k] !== old[k]) ||
          !b.oldTexId || util.md5(raw) !== b.oldTexId.toLowerCase()) return;
      let img;
      try { img = png.decode(raw); } catch (_) { return; }
      if (img.width !== b.tip.w || img.height !== b.tip.h ||
          util.crc32(img.rgba) !== util.crc32(b.tip.rgba)) return;
    }
    return main.minSizeRatio * main.sizePx / sub.sizePx;
  }

  // Procreate drives both layers with the primary size slider. Solve
  // both intervals at that position even when the masks are independent.
  function linkedStampPitch(main, opts) {
    if (main.source !== 'bru' || !main.dualOn || !main.dualSubBrush ||
        opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
        opts.pressure !== undefined || opts.spacingOverride > 0) return;
    const sub = secondaryBrush(main);
    if (main._bruExportSubFieldSet) sub._bruExportFieldSet = main._bruExportSubFieldSet;
    if (!(sub.sizePx > main.sizePx && main.sizePx > 0 && sub.sizePx <= 4096) ||
        sub.spacingPct !== main.spacingPct || sub.angle !== main.angle ||
        ![main,sub].every(b => b.source === 'bru' && b.bruVersion === 8 && b.bruEngineNew &&
          b._rawState?._bruShortStamp && b._bruNativeSpacingFormula === 1 &&
          b.spacingPct === b._rawState.spacingPct && b.angle === b._rawState.angle &&
          b.spacingPct > 100 && !b.angleJitterDeg && !b.scatterOn && !b.hasTexture &&
          !b.spacingJitterPct && !b._rawArchive && !b._nativeArchiveRestore)) return;
    const pitch = bruStampSpacingPct(main, opts);
    if (!(pitch > 0 && pitch < main.spacingPct) || Math.abs(bruStampSpacingPct(sub, opts)-pitch) > .001) return;
    const primary = sizeArchiveParams(main, null, .02, opts);
    const child = sizeArchiveParams(sub, null, .02, opts);
    const effective = 256 * (child.minSize + (child.maxSize-child.minSize) * primary.paintSize);
    if (!(effective > main.sizePx && effective <= sub.sizePx)) return;
    const amount = size => inverseSamplePitch(pitch * main.sizePx / size, size) / (100 * PROCREATE_SPACING_SCALE);
    const a = amount(main.sizePx), b = amount(effective);
    const floor = linkedStampFloor(main, sub, opts);
    if (floor && a >= .02 && a <= 10) return [a,a,floor];
    if (b >= .02 && a <= 10) return [a,b];
  }

  function brushEntries(brush, opts, secondary = false, resetSource) {
    opts = opts || {};
    if (!secondary) brush = resolveSecondaryEdits(brush, true);
    const pairPitch = secondary ? undefined : linkedStampPitch(brush, opts);
    if (pairPitch) brush = {...brush,_bruLinkedPlot:pairPitch[0]};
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
      if (pairPitch) {
        b._bruLinkedPlot = pairPitch[1];
        if (pairPitch[2]) b.minSizeRatio = pairPitch[2];
      }
      if (brush.source === 'bru' && b.source === 'bru' && brush._bruExportSubFieldSet)
        b._bruExportFieldSet = brush._bruExportSubFieldSet;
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
        const rebuilt = editedShapeTip(brush, samePixels) || tipRGBA(brush, opts);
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
    const edited = brush.source === 'procreate' && brush._rawNormalized && !brush._nativeArchiveRestore &&
      !brush._carriedProcreateGrain && editedShapeTip(brush);
    const tip = edited || tipRGBA(brush, opts);
    if (!tip) throw new Error('该笔刷没有笔尖图像，无法写入 Procreate 格式');
    const mask = bruMaskTip(brush, tip);
    const shapeRef = nativeRebuildShapeReference(brush, opts);
    const omitShape = !!shapeRef || brush._carriedProcreateGrain?.noShape;
    // The built-in BRU decoder extracts coverage from alpha only. When
    // f42 is off, applying f32 to that alpha as luminance would turn the
    // transparent margins into a solid square. Encode for the live switch.
    const invertedAlpha = brush.source === 'bru' && !secondary && brush.bruShapeInverted &&
      !brush.bruShapeRgbOpacity && brush._rawState?.bruShapeInverted &&
      brush._bruNativeBuiltinMain && brush._bruNativeBuiltinMain === brush.oldTexId &&
      brush._tipFromBuiltin === brush.oldTexId && !brush._rawTipPng && !brush._carriedProcreateGrain &&
      !brush._nativeArchiveRestore && !brush._bruGrainInTip && !brush.bruProceduralTip &&
      brush._bruNativeBuiltinTipState === util.brushFingerprint({tip:brush.tip});
    const sampledChild = secondary && brush._abrNativeSampledDiameter && !brush._rawArchive;
    const sampledAbr = (brush.source === 'abr' && brush._rawSample?.length) || sampledChild;
    // Moving or rotating sampled marks preserves their local frame.
    // The raw edit guard also covers small differences between sides.
    const correctSample = opts.referenceFrame !== 'legacy' && sampledAbr &&
      !brush._abrSampleEdited && !omitShape;
    // Under a directional Hard Mix spray, the two roundness controls
    // change coverage of overlapping dabs. Center those masks instead.
    // Smudge projects the pitch alone. Keep the non-square mask and its
    // size-pressure response used by the original tool.
    let projected = correctSample && !brush._abrDirectionalPad && !brush._abrMovingSpray &&
      (!brush._abrPairedPitch || brush._abrDragPitch) && !brush._abrSingleDiameter &&
      abrSampleGeometry(brush, mask);
    // R885 F0: a 96 px stroke was 24 px wide in BRU and 98 px in
    // Procreate. Center the v7 rectangle using the reversible sample frame.
    const bruFrame = !secondary && !omitShape && brush.source === 'bru' && brush.bruVersion === 7 &&
      brush.bruEngineNew && brush.bruSquareTip && !brush.bruShapeSecondaryColor && brush._rawTipPng?.length &&
      mask.w !== mask.h && bruPitchForProcreate(brush, opts) !== undefined &&
      tipAlongSpanRatio(mask, 0, true, 0) === Math.min(mask.w,mask.h) / Math.max(mask.w,mask.h);
    const shape = omitShape ? null : shapePng(mask, opts.maxTipSize || 2048, invertedAlpha,
      bruFrame || correctSample && !projected, !!projected, !brush._abrDirectionalPad && !invertedAlpha);
    if (projected && shape.w === shape.h) projected = undefined;
    if (projected) {
      projected._abrAspect.width = shape.w;
      projected._abrAspect.height = shape.h;
      // Keep the original short axis when only the raster was rounded.
      // The area-filtered pixels and the requested output limit stay intact.
      if (shape.w < mask.w && mask.w <= 8192 && shape.h > 1 &&
          (!(brush.pressureSize && brush.minSizeRatio > 0) || abrPressureGeometry(projected)) &&
          shape.w * mask.h !== shape.h * mask.w && Math.round(mask.h * shape.w / mask.w) === shape.h)
        projected._abrAspect.sample = [mask.w,mask.h];
      else projected.roundness = projected._abrAspect.roundness * shape.h / shape.w;
    } else if (shape?.content) {
      projected = {...brush, _abrAspect:{width:shape.w, height:shape.h, content:shape.content,
        roundness:brush.roundness ?? 100, angle:brush.angle || 0}};
    }
    const preview = shapeRef && brush._rawEntries?.find(e => e.name === 'QuickLook/Thumbnail.png')?.data;
    const thumb = brush._nativeArchiveRestore && brush._nativeThumbnailRestore ? brush._nativeThumbnailRestore :
      preview && png.isPng(preview) ? new Uint8Array(preview) : thumbPng(mask, { spacingPct: brush.spacingPct, opacity: brush.opacity });
    // R926 Procreate 双笔副径联动反解 + 通用 ABR 非方短边/随机大小均距步距因子
    let mainForArchive = projected || brush;
    const allowAbrProj = !secondary && brush.source === 'abr' && brush.sourceFormat !== 'tpl' &&
      opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false && !opts?.forceRebuild &&
      !brush._rawArchive && !brush._pcScalarRestore && !brush._nativeArchiveRestore;
    if (allowAbrProj && !(opts?.spacingOverride > 0) && !brush._abrSampleEdited &&
        (!brush._rawNormalized || brush.spacingPct === brush._rawNormalized.spacingPct) &&
        !brush._abrPairedPitch && !brush._abrFittedPair && !brush._abrSingleDiameter &&
        !brush._abrPortraitDiameter && !brush._abrKeepNoInterval) {
      const shortScale = !projected && mask.w > 0 && mask.h > 0 && mask.w !== mask.h
        ? Math.min(mask.w, mask.h) / Math.max(mask.w, mask.h) : 1;
      // 与 projectAbrVariation 互斥：后者会自己处理单笔无双笔的 sizeJitterPct 步距投影，
      // 其余（双笔、带纹理、非常规控制等）在此通过通用期望步距因子对齐 PS 物理步距。
      const handledByVar = !!(brush._rawPreset?.length && [0, 2].includes(brush.dynamicsControlSize) &&
        brush.sizeJitterPct > 0 && !brush.dualOn && !brush.dualSubBrush && !brush.dualTip &&
        !brush.spacingJitterPct && brush._abrSampledMainInterpolate === true &&
        brush._rawNormalized && ['sizeJitterPct','minSizeRatio','pressureSize','dynamicsControlSize'].every(k => brush[k] === brush._rawNormalized[k]) &&
        ((!brush.dynamicsControlRoundness && !brush.roundnessJitterPct && brush.roundness === 100 && !brush.scatterOn && !(brush.scatterCount > 1)) ||
         (brush.scatterOn && brush._abrVariableSample && !brush.hasTexture && !brush.smudgeOn && !brush._abrNativeSmudge)));
      let jitterScale = 1;
      if (!handledByVar && brush.sizeJitterPct > 0) {
        const jSz = Math.max(0, Math.min(1, brush.sizeJitterPct / 100));
        const rawFloor = brush._abrSizeFloor !== undefined ? brush._abrSizeFloor
          : (brush.dynamicsControlSize === 0 ? 0 : brush.minSizeRatio);
        const floorSz = Number.isFinite(rawFloor) ? Math.max(0, Math.min(1, rawFloor)) : 0;
        jitterScale = 1 - 0.5 * jSz * (1 - floorSz);
      }
      if (shortScale < 1 || jitterScale < 1) {
        mainForArchive = Object.assign({}, mainForArchive,
          shortScale < 1 ? { _abrShortEdgeScale: shortScale } : null,
          jitterScale < 1 ? { _abrJitterMeanScale: jitterScale } : null);
      }
    }
    if (secondary && brush._abrDualSub && brush._abrSubUneditedSpacing &&
        opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false &&
        !opts?.forceRebuild && !(opts?.spacingOverride > 0) && !projected &&
        !brush._abrPairedPitch && !brush._abrFittedPair && mask.w > 0 && mask.h > 0 && mask.w !== mask.h) {
      mainForArchive = Object.assign({}, mainForArchive, { _abrShortEdgeScale: Math.min(mask.w, mask.h) / Math.max(mask.w, mask.h) });
    }
    let subForLink = !secondary && brush.dualOn && brush.dualTip ? subBrush() : null;
    if (allowAbrProj && subForLink && !brush._abrLinkedMaskSlider && !brush._abrFixedMaskFloor &&
        !brush._abrFittedPair && Number.isFinite(mainForArchive.sizePx) && mainForArchive.sizePx > 0 &&
        Number.isFinite(subForLink.sizePx) && subForLink.sizePx > 0 && !subForLink._rawArchive) {
      const mPlot = plotSpacingForBrush(mainForArchive, opts);
      const sTip = tipRGBA(subForLink, opts);
      const sMask = sTip ? bruMaskTip(subForLink, sTip) : null;
      const sShort = sMask && sMask.w > 0 && sMask.h > 0 && sMask.w !== sMask.h &&
        !abrSampleGeometry(subForLink, sMask) ? Math.min(sMask.w, sMask.h) / Math.max(sMask.w, sMask.h) : 1;
      const sPlot = plotSpacingForBrush(sShort < 1 ? { ...subForLink, _abrShortEdgeScale: sShort } : subForLink, opts);
      const mLimit = 1 + 15 * Math.min(1, mPlot / 0.02);
      const sLimit = 1 + 15 * Math.min(1, sPlot / 0.02);
      const minMax = PROCREATE_CALIB.MIN_UNCLAMPED_MAX_SIZE;
      const sampled = !brush._abrSampleEdited && brush._rawSample?.length &&
        brush.roundness === brush._rawNormalized?.roundness;
      const abrGeom = abrPressureGeometry(mainForArchive, sampled);
      const mBase = sizeArchiveParams(mainForArchive, abrGeom, mPlot, opts);
      const mTarget = Math.min(mLimit, Math.max(0.2, mainForArchive.sizePx) / 256);
      const sTarget = Math.min(sLimit, Math.max(0.2, subForLink.sizePx) / 256);
      const mLow = mBase.minSize;
      // 仅当默认独立计算的联动副径与目标副径存在显著偏差时反解联动滑块
      const defaultLinkedSub = 256 * (0 + Math.max(minMax, sTarget) * mBase.paintSize);
      if (Math.abs(defaultLinkedSub - subForLink.sizePx) > Math.max(0.5, subForLink.sizePx * 0.02) &&
          !mBase.pressure) {
        if (sTarget < minMax && mBase.paintSize * minMax > sTarget + 1e-4 && mLimit > mLow) {
          const wantP = sTarget / minMax;
          const minP = (mTarget - mLow) / (mLimit - mLow);
          const p = Math.max(wantP, minP);
          if (p > 0 && p < 1) {
            const newMMax = Math.min(mLimit, mLow + (mTarget - mLow) / p);
            mainForArchive = { ...mainForArchive, _abrLinkedSizeOverride: { paintSize: p, maxSize: newMMax, minSize: mLow } };
            subForLink = { ...subForLink, _abrLinkedSizeOverride: { paintSize: p, maxSize: minMax, minSize: 0 } };
          }
        } else if (mBase.paintSize > 0 && mBase.paintSize < 1) {
          const reqSubMax = sTarget / mBase.paintSize;
          if (reqSubMax >= minMax && reqSubMax <= sLimit) {
            subForLink = { ...subForLink, _abrLinkedSizeOverride: { paintSize: mBase.paintSize, maxSize: reqSubMax, minSize: 0 } };
          }
        }
      }
    }
    // Bind the inverse to the serialized secondary, including its active settings.
    const needsLinked = !!(subForLink && (brush._abrSecondaryScatter || brush._abrFittedPair ||
      (!secondary && brush.source === 'abr' && opts?.referenceFrame !== 'legacy' && !brush._abrMovingSpray &&
       subForLink.scatterOn && Number.isFinite(subForLink.scatterPct) && subForLink.scatterPct > 0)));
    const linked = needsLinked ? snapshotBrushEntries(subForLink, opts, true) : undefined;
    const archive = buildArchive(mainForArchive, opts, shape ? shape.png : null, grain, secondary, shapeRef, linked);
    const entries = [
      { name: 'Brush.archive', data: brush._nativeArchiveRestore || archive },
      { name: 'QuickLook/Thumbnail.png', data: thumb }
    ];
    if (shape) entries.splice(1, 0, { name: 'Shape.png', data: shape.png });
    if (grain) entries.push({ name: 'Grain.png', data: grain });
    if (brush.dualOn && brush.dualTip) {
      (linked || snapshotBrushEntries(subForLink || subBrush(), opts, true)).forEach(function (e) {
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

  const api = { isProcreate, folderLibraryMembers, writeFolderLibraryAsync, parse, parseAsync, parseBlobAsync, writeBrush, writeBrushset, writeBrushsetAsync, buildArchive, shapePng, thumbPng,
    nativeBruStampPitch,
    restoredBruPairOpacity, restoredAbrVariation, restoredAbrTile, restoredAbrSamplePaper, adobeLinkedSecondarySize, adobeSecondaryGrain, adobeRecursiveFlow, adobeReducedGrainDepth,
    originalAbrPaperScale, restoredAbrPaperScale, restoreAbrSampleAspect, restoreAbrScatter, restoredAbrInterpolation, restoredAbrRotation, restoredAbrDualRatio, abrPitchForSize, inverseSamplePitch, abrSingleSlider, abrSinglePitch, abrSprayCount, nativePairCandidates, myPaintNonRandomBrightnessKind, bruPencilSizeGain, foreignFlowPressure, abrJitterProjection, bruStampSpacingPct, plotSpacingForBrush, nativePlotJitter, plotJitterForBrush, abrPressureGeometry,
    unchanged, isValidNativeArchive, validatedNativeParams, sparseLateralPitchPx, keepsLegacyTextureScale, nativeGlazedFlowBase, patchArchive, secondaryBrush, resolveSecondaryEdits, attachBundledAssets, reportMissingAssets, previewTip, nativeSizeRange, nativeSizeDiameter, nativePixelValue, dualBlendCodes,
    orientationDegrees, rotationArchiveParam, parseCurvePoint, curveAverage, tipFromDecodedImage, decodeShape, grainArchiveScalars, stampForBru, sparseStampBruSpacing, tipAlongSpanRatio, isShadedRgbaBruTip, bruCoverage, bruMaskTip, opaqueLightShape, PROCREATE_CALIB };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { procreate: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
