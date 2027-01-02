/* BrushConv 画世界 Pro 单支 BRU 导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      ir,      util, png, hsjModel, procreate, bru, gobrush, pressureSizeOn, rawBrushUnchanged, sanitizeBrushNumbers,
      clampScaledSize, angleControlAliases, flowCurveInfluence, builtinTipKey, tipToRGBA,
      isKritaSpikedTip, synthTip, dualNeedsPair, autoAbrEmbedded, makeBruEmbedded, bruProcreateColor, bruSecondaryJitter,
      hardnessFromAlpha, isPlainHardDisc, BRU_MAX_SIZE_PX, BRU_AUTO_SPACING_PCT, BRU_MIN_SPACING_PCT,
      bruIndependentTexture, dormantBruTexture, bruTextureBytes, expandTinyBinaryTip, isBinarySquareTip,
      applyProcreateCanvas, burntOutlineCandidate,
      nativeDualBorderCandidate, applyBurntOutline, scaleBruLinkTemplate, scaleBruF121InMeta,
      nativePressureEdit, bridgedPressureEdit, editedPressureFields, bruV7DirectionOff,
      nativeBruWriteKeys, nativeBruFloatFields, editEmbeddedPressure, readMetaField7, bruFieldNumberSet,
      bruAbsentFields, hasAbsent, subEmbeddedPngFor, normAngle360, bruTaperLength,
      CSP_PAINT_MIX_WARNING, PC_PAINT_MIX_WARNING, bruMixSettings, editedBruMixControls,
      stampKritaSubtract, MISSING_BRU_MATERIAL, SUB_PAPER_WARNING, textureGray, bakeTipTransform,
      tipAlphaStats, bakeDualTip, bakeTextureIntoRGBA, convertReportMod, abrTransferWarnings,
      kritaFlowWarnings
    } = deps;

    function makeBru(brush, opts) {
      return util.withPixelHashCache(function () { return makeBruInner(brush, opts); });
    }
    function prepareBruBrushForTip(brush, opts) {
      brush = angleControlAliases(brush);
      if ((brush.source === 'csp' || brush.source === 'mtd') && brush._cspStroke?.lineShapeRgba &&
          brush.dynamicsControlAngle === 6 && brush.bruRotationMode === undefined)
        brush = {...brush, bruRotationMode:1};
      // Match Procreate's native writer for an explicit slider-only edit.
      // A direct degree edit takes precedence. Keep the source range
      // intact here. The BRU serializer limits the final angle to 180°.
      const rawPc = brush.source === 'procreate' && !brush._bruExtra && !brush._bruTexParams && brush._rawNormalized;
      if (rawPc && Number.isFinite(brush.procreateRotationScatterPct) &&
          brush.procreateRotationScatterPct !== rawPc.procreateRotationScatterPct &&
          brush.angleJitterDeg === rawPc.angleJitterDeg) {
        brush = {...brush, angleJitterDeg:brush.procreateRotationScatterPct * 1.8};
      }
      /* 【第496轮（作者：Lead）】记下「这支笔已走双笔黑框套壳」：下面的 bruBorder 用
         !burntOutlineCandidate(brush) 做混边豁免，而 applyBurntOutline 会给 brush 加上
         bruDualSubBrush / bruDualRefUuid，让 burntOutlineCandidate 自己变成 false —— 豁免因此失效，
         无纹理单笔会同时拿到「双笔黑框 + f92 混边」，正是 BURNT_EDGE_BORDER_MAP 自述的反例。 */
      let burntOutlineApplied = false;
      if (brush && !brush._burntOutlineDone && opts.burntOutline !== 'off' && burntOutlineCandidate(brush, opts)) {
        brush = applyBurntOutline(brush, opts);
        burntOutlineApplied = true;
      }
      /* 非 BRU 源才放大：BRU 原生往返要逐字节一致，动它的笔尖等于破坏透传。 */
      if (brush && brush.source !== 'bru' && opts.fidelity !== false) brush = expandTinyBinaryTip(brush, opts);
      return { brush, burntOutlineApplied };
    }

    function prepareBruTip(brush, opts) {
      const bridgedShapeFlag = brush._bruExtra && typeof brush._bruExtra.procreateShapeInverted === 'boolean';
      const nativeShape = bridgedShapeFlag && brush._rawShape && brush._rawShape.length &&
        brush._rawTipState === util.brushFingerprint({tip: brush.tip})
        ? procreate.decodeShape({data: function () { return brush._rawShape; }}, false) : null;
      let tipImg = nativeShape || tipToRGBA(brush);
      const synthesizedTip = !tipImg;
      // 下列来源的静态角度/圆度已写入 BRU f20/f22。保留采样画布，
      // 无图圆头也使用中性几何，避免画世界再次旋转、压扁同一笔尖。
      const nativeTipGeometry = brush.source === 'procreate' || brush.source === 'abr' ||
        brush.source === 'csp' || brush.source === 'csp-decrypted' || brush.source === 'gopaint' ||
        brush.source === 'image' || brush.source === 'krita' || brush.source === 'mypaint' ||
        brush.source === 'sai2' || brush.source === 'painter' ||
        (brush.source === 'ibispaint' && opts?.referenceFrame !== 'legacy' && opts?.fidelity !== false) ||
        (brush.source === 'mtd' && Number.isInteger(brush._rawSutVariantId));
      // 【第356轮】Procreate 内置 Brush-Preset-Flat-Ink 缺失时若回退为斜椭圆会丢失扁平直方笔头（如 #25 锡｜亮色叠加）；
      // 主笔无 Shape.png 且自身或未拆双笔的 Sub01 引用 Flat-Ink 时合成水平扁平笔头，避免 554px 斜灰块失真。
      const subFlatInk = !!(synthesizedTip && brush.source === 'procreate' && !brush._bruExtra &&
        brush.dualSubBrush && hsjModel.isFlatInkBundledShape(brush.dualSubBrush) &&
        !dualNeedsPair(brush, opts));
      const selfFlatInk = !!(synthesizedTip && brush.source === 'procreate' && !brush._bruExtra &&
        hsjModel.isFlatInkBundledShape(brush));
      if (!tipImg) {
        if (selfFlatInk || subFlatInk) {
          const n = 256, rgbaF = new Uint8Array(n * n * 4);
          const x0 = Math.floor(n * 0.43), x1 = Math.ceil(n * 0.57);
          const y0 = Math.floor(n * 0.14), y1 = Math.ceil(n * 0.86);
          for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
            const ax = x < x0 ? Math.max(0, 1 - (x0 - x) / 6) : (x > x1 ? Math.max(0, 1 - (x - x1) / 6) : 1);
            const ay = y < y0 ? Math.max(0, 1 - (y0 - y) / 14) : (y > y1 ? Math.max(0, 1 - (y - y1) / 14) : 1);
            const br = 0.82 + 0.18 * Math.sin(y * 0.65) * Math.cos(y * 0.23);
            const o = (y * n + x) * 4;
            rgbaF[o] = 255; rgbaF[o + 1] = 255; rgbaF[o + 2] = 255; rgbaF[o + 3] = Math.round(255 * ax * ay * br);
          }
          tipImg = { w: n, h: n, rgba: rgbaF };
        } else {
          const spiked = isKritaSpikedTip(brush);
          const synthSrc = nativeTipGeometry
            ? Object.assign({}, brush, { angle: 0, roundness: spiked ? brush.roundness : 100 })
            : brush;
          tipImg = synthTip(synthSrc, 256, opts);
        }
      }
      return { tipImg, synthesizedTip, nativeTipGeometry, subFlatInk, bridgedShapeFlag, nativeShape };
    }

    // A shared bitmap can have different pitches. For Normal and Burn the static
    // companion uses the maxSize ratio, while the main BRU paper repeats
    // every image width times f24. Require at least a pixel of relative
    // displacement over their common radius before treating them separately.
    function distinctGrainPitches(brush, s, opts, match) {
      if ((brush.dualBlendMode !== 0 && !(brush.dualBlendMode === 10 && s.grainBlendMode === 7)) ||
          brush._params?.textureApplication !== 0 ||
          brush.textureScale === s.textureScale || brush.textureRotation || s.textureRotation ||
          brush.grainRotationFollow || s.grainRotationFollow ||
          !(brush._params.maxSize > 0 && s._params.maxSize > 0) ||
          !(brush.textureScale > 0 && s.textureScale > 0) ||
          brush.textureScale !== brush._params.textureScale || s.textureScale !== s._params.textureScale ||
          brush.dualBrush.diameter !== s.sizePx) return false;
      const diameter = clampScaledSize(brush.sizePx * (opts.sizeScale || 1), brush.sizePx);
      const ratio = s._params.maxSize / brush._params.maxSize;
      const main = match.plain?.w * match.scale, sub = diameter * ratio * s.textureScale;
      const radius = diameter * Math.min(1, ratio) / 2;
      return Math.min(main, sub) >= 2 && radius * Math.abs(main - sub) >= Math.max(main, sub);
    }

    function applyBruDualBake(tipImg, brush, opts, subFlatInk, match) {
      const bakingDual = !subFlatInk && !brush.bruDualRefUuid && opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data) && opts.noDualBake !== true;
      if (bakingDual) {
        const baked = bakeDualTip(tipImg, brush, !!(opts && opts.bakeDualBlendLegacy));
        const before = tipAlphaStats(tipImg), after = tipAlphaStats(baked);
        const structured = before.sd > 0.01;
        const isProcreateOverlayMask = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
          Number(brush.procreateDualBlendMode) === 11 && after.mean > 0.05;
        const isProcreateSmallerSubMask = !!(baked && baked._pcSmallerSubMask && after.mean > 0.015);
        if (baked === tipImg || opts.dualBakeGuard === false || !structured || isProcreateOverlayMask || isProcreateSmallerSubMask || after.mean >= before.mean * 0.5) {
          return { tip: baked, protected: false, applied: baked !== tipImg, bakingDual };
        }
        return { tip: tipImg, protected: true, bakingDual };
      }
      return { tip: tipImg, protected: false, bakingDual };
    }

    // Predict only the fallback's bake guard, not success of an embedded pair.
    // This uses the same input tip and alpha test as the BRU writer, but does
    // not allocate/encode a BRU, an archive backup, or a thumbnail.
    function bruPredictBakeProtection(brush, opts, outcome) {
      if (opts.dualBakeGuard === false) return false;
      return util.withPixelHashCache(function () {
        const prepared = prepareBruBrushForTip(sanitizeBrushNumbers(brush), opts);
        const initial = prepareBruTip(prepared.brush, opts);
        const match = brush.source === 'procreate' && outcome && bruIndependentTexture(prepared.brush, opts);
        const result = applyBruDualBake(initial.tipImg, prepared.brush, opts, initial.subFlatInk, match);
        return result.protected;
      });
    }

    function bruBuiltinMainRef(brush) {
      const id = brush._bruNativeBuiltinMain;
      return brush.source === 'bru' && typeof id === 'string' && id === brush.oldTexId &&
        brush._rawMeta?.length && !brush._rawTipPng?.length ? id : undefined;
    }

    function bruOutputTipCap(opts) {
      return Math.max(16, Math.min(2048, opts.maxTipSize || 2048));
    }

    function requestedBruTipGamma(brush, opts) {
      const value = Number(opts.tipEdgeGamma !== undefined ? opts.tipEdgeGamma : brush.tipEdgeGamma);
      return Number.isFinite(value) && value >= 0.2 && value <= 4 && Math.abs(value - 1) > 1e-3 ? value : undefined;
    }

    function nativeBruMainBitmapRequested(brush, opts, nativeRef) {
      const tip = brush.tip;
      if (!nativeRef || !(tip?.w > 0) || !(tip.h > 0)) return false;
      const area = tip.w * tip.h;
      const pixels = tip.rgba ? tip.rgba.length === area * 4
        : tip.data?.length === area * (tip.bpp === 2 ? 2 : 1);
      return pixels && (requestedBruTipGamma(brush, opts) !== undefined ||
        Math.max(tip.w, tip.h) > bruOutputTipCap(opts) ||
        brush._bruNativeBuiltinTipState !== util.brushFingerprint({ tip }));
    }

    // Only calibrate untouched sampled tips. A uniform scale can change
    // the rasterized short edge, so project after scaling in the writer.
    function unchangedAbrSingle(b, opts) {
      return b.source === 'abr' && b.sourceFormat !== 'tpl' && !b._bruExtra &&
        b._abrSampledMainInterpolate && b._rawNormalized && b._rawPreset && b._rawSample?.length &&
        !b.dualOn && !b.dualTip && !b.dualSubBrush && !b.bruDualEnabled && !b.bruDualRefUuid &&
        !b._pcLinkedSecondary && !b.wetEdgesOn && !b.buildUp && b.roundness === 100 && !b.angle &&
        !b.flipX && !b.flipY && !b.shapeInverted && !b.spacingJitterPct &&
        opts.referenceFrame !== 'legacy' && opts.scatterScale == null && opts.tipEdgeGamma == null &&
        opts.textureScale == null && !opts.noTextureBake && opts.bruDensity !== 'auto' &&
        rawBrushUnchanged({...b,name:b._rawNormalized.name},{...opts,sizeScale:1});
    }

    function abrDabFit(b, opts) {
      if (b.source !== 'abr' || b.scatterCount !== 1 ||
          !(b.tip?.w > b.tip?.h && b.tip.h > 0) || !unchangedAbrSingle(b,opts)) return;
      // R891. On large downsampled photo tips the same short pitch
      // behaves differently under Multiply paper. Adding impressions
      // without the paper raised ink from 4 to 43 (PS 11.7). Preserve
      // the tile and ease only the depth of the static BRU bake.
      if (!b.scatterOn && b.dynamicsControlAngle === 5 && b.sizeJitterPct >= 50 &&
          b.roundnessJitterPct >= 25 && !b.dynamicsControlSize && b._abrSizeFloor >= .5 &&
          b.sizePx * (opts.sizeScale ?? 1) <= b.tip.w / 2 && b.angleJitterDeg <= 5) {
        if (!b.hasTexture && b.spacingPct >= 50 && b.spacingPct <= 100) return {step:.5};
        if (b.textureBlendMode === 'Mltp' && b.textureDepth === 1 && b.abrTextureCoverage &&
            b.grainDepthMinimum >= .8 && !b.textureInverted && b.spacingPct <= 30)
          return {depth:.6};
      }
      if (!b.scatterOn || b.tip.w < 2*b.tip.h || b.hasTexture) return;
      // A strip of separate dabs already carries soft edges in alpha.
      // In HSJ an additional radial falloff erased the two outer dabs.
      // Once those marks are visible again they contribute to width.
      // The 3-lobe control matched PS at 1/sqrt(2) spread and 3 times
      // the deposit rate. Keep the original bitmap and one stamp per dab.
      if (!b.scatterBothAxes && b.dynamicsControlScatter === 2 && !b.dynamicsControlAngle &&
          b.tip.w >= 6*b.tip.h && b.angleJitterDeg > 0 && !b.sizeJitterPct &&
          !b.roundnessJitterPct && b.hardness === undefined && b.scatterPct > 0 && b.scatterPct <= 50) {
        const {w,h,bpp,data} = b.tip;
        if (bpp !== 1 || data?.length !== w*h) return;
        let groups = 0, previous = false;
        for (let x=0; x<w; x++) {
          let active = false;
          for (let y=0; y<h; y++) {
            if (data[y*w+x] >= 32) { active = true; break; }
          }
          if (active && !previous) groups++;
          previous = active;
        }
        if (groups === 3) return {range:b.scatterPct * Math.SQRT1_2, step:1/3, hardness:1};
      }
      if (!b.scatterBothAxes || b.dynamicsControlScatter !== 0 ||
          !(b.scatterPct > 0 && b.scatterPct <= 50) || b.angleJitterDeg > 10) return;
      const aspect = b.tip.h / b.tip.w;
      // R891. Simultaneous size and roundness jitter overshoot the
      // nominal band. Anchor the size at the middle of the PS jitter
      // range and keep both random controls and the short-side pitch.
      if (b.dynamicsControlAngle === 6 && b.sizeJitterPct >= 90 && b.roundnessJitterPct >= 50 &&
          b.dynamicsControlSize === 2 && b.minSizeRatio < .25 && b.spacingPct <= 30)
        return {range:b.scatterPct * aspect, scale:(1+b.minSizeRatio)/2};
      // With neither jitter, projecting spread alone reduced both the
      // band and its coverage. Two impressions at half pitch retained
      // the measured column variation without widening it again.
      if (b.dynamicsControlAngle === 0 && !b.sizeJitterPct && !b.roundnessJitterPct &&
          b.dynamicsControlSize === 2 && b.minSizeRatio === 1 && b.angleJitterDeg > 0 &&
          b.spacingPct >= 20 && b.spacingPct <= 30)
        return {range:b.scatterPct * aspect, step:.5};
    }

    // At small diameters HSJ missed whole rows of a tall bristle tip.
    // Sample over one output pixel vertically, before applying the paper.
    // Use a fresh mask so the original remains editable and reusable.
    function abrBristleTip(b, opts) {
      const t = b.tip;
      if (b.source !== 'abr' || !t?.data || t.bpp !== 1 || t.data.length !== t.w*t.h ||
          !(t.w > 0 && t.h >= 5*t.w && t.h <= 8*t.w && t.h <= bruOutputTipCap(opts)) ||
          !(t.h >= 1.5*b.sizePx && t.h <= 8*b.sizePx) || (opts.sizeScale ?? 1) !== 1 ||
          b.tipEdgeGamma != null || !b.hasTexture || !b._patternPixels || !(b.textureDepth > 0 && b.textureDepth <= .4) ||
          b.dynamicsControlFlow !== 2 || b.scatterOn || b.sizeJitterPct || b.roundnessJitterPct ||
          b.angleJitterDeg || !(b.spacingPct >= 5 && b.spacingPct <= 10) ||
          !unchangedAbrSingle(b,opts)) return b;
      const initial = b.dynamicsControlAngle === 5 && b.textureBlendMode === 'linearHeight';
      const follow = b.dynamicsControlAngle === 6 && b.textureBlendMode === 'Hght';
      if (!initial && !follow) return b;
      const {w,h} = t;
      const sizePx = b.sizePx * Math.SQRT2;
      const pitch = Math.max(1,Math.round(b.sizePx*w/h)*b.spacingPct/100);
      const projected = {...b,sizePx,spacingPct:100*pitch/sizePx};
      // A continuous height texture already has a bristle on every row.
      // Retain the mask and use the measured edge curve after the bake.
      if (follow) return {...projected,tipEdgeGamma:.2};
      const radius = Math.round(h/(2*b.sizePx));
      const data = new Uint8Array(t.data);
      for (let i=0; i<data.length; i++) {
        const y = Math.floor(i/w);
        const lo = Math.max(-radius,-y), hi = Math.min(radius,h-1-y);
        for (let j=lo; j<=hi; j++) data[i] = Math.max(data[i],t.data[i+j*w]);
      }
      return {...projected,tip:{...t,data}};
    }

    function makeBruInner(brush, opts) {
      opts = opts || {};
      brush = procreate.resolveSecondaryEdits(brush);
      // 外来笔的直接调用可只给 pressureMode。与界面一致，显式布尔优先。
      // 显式要求关闭压感 (pressureMode:'off') 同样覆盖原生 BRU；pressureMode:'on' 仅作用于外来笔。
      if (opts.pressure === undefined && opts.pressureMode === 'off') {
        opts = {...opts, pressure:false};
      } else if (opts.pressure === undefined && opts.pressureMode === 'on' &&
          brush.source !== 'bru' && !brush._rawBru && !brush._bruExtra && !brush._bruPressure &&
          !brush._nativeDualFromBru && !brush._nativeTexFromBru && !brush._bruTexParams) {
        opts = {...opts, pressure:true};
      }
      // Procreate imports from our BRU bridge normally reconstruct the original
      // native pair. An explicit static output is not that default: detach the
      // live link, but keep the secondary mask for the existing guarded blend.
      const explicitStaticBridge = opts.bruStaticForeignDual === true && brush.source === 'procreate' &&
        brush._nativeDualFromBru === true && brush.dualOn === true;
      const missingStaticTip = explicitStaticBridge &&
        (!(brush.dualTip?.rgba?.length || brush.dualTip?.data?.length) ||
         (brush.dualSubBrush?.tipSource === 'none' && !brush.dualSubBrush.tip));
      if (explicitStaticBridge) {
        brush = {...brush, _nativeDualFromBru: false, bruDualRefUuid: undefined, bruDualSubBrush: undefined,
          embeddedSubPng: undefined, bruDualEnabled: false, dualTip: missingStaticTip ? undefined : brush.dualTip};
        // The output no longer has a live dual, so a verified main grain can
        // stay separate instead of being flattened along with it.
        opts = {...opts, _bruStaticBridge: true, embedSubTip: false};
      }
      if (autoAbrEmbedded(brush, opts)) {
        return makeBruEmbedded(brush, {...opts, forceEmbedSubTip:true});
      }
      const prepared = prepareBruBrushForTip(brush, opts);
      brush = prepared.brush;
      const burntOutlineApplied = prepared.burntOutlineApplied;
      /* 【第236轮·清理】这里原本写着第227轮的「全字段快照还原」方案——那段代码当年实测红 21 项，
         已回滚删除，注释却留了下来，容易让人以为存在「一次兜住所有字段」的路。
         现在的保真策略是两条腿：① 逐字段 Extra（brushConvBruExtra / brushConvBruTex / brushConvBruPressure）；
         ② 白名单外的未知字段原样透传（bru.js 的 BRU_KNOWN_FIELDS + _rawUnknown）。 */
      /* 【第224轮】带 _nativeDualFromBru 标记的 brushset（本工具从画世界原生双笔导出的）

         转回 bru 时还原内嵌副笔，而不是把副笔烘进主笔。第181轮那条「非 BRU 源禁止内嵌」

         是为了避开原生 Procreate 副笔的重影（真机实测），原生档案没有这个标记，行为不变。 */

      if (brush && brush.dualTip && (opts.embedSubTip || brush._nativeDualFromBru)) {
        /* 【第276轮】BRU 源的双笔刷**不要**走内嵌重建：它自己的 f121 链接已经是画世界原生的
           「主笔→副笔条目」结构，重建会把链接换成新 UUID，整包回读后 13 支里只剩 1 支还挂着双笔
           （R275-02 的实测：`makeBruPack(楠.bru 全量, {embedSubTip:true})` → dualOn 13→1；
           而 `embedSubTip:false` 走原路径 → 13→13）。非 BRU 源没有原生链接，才需要内嵌。 */
        /* 只跳过「**启用中 + 带原生链接 + 链接目标确实在这个包里**」的情况；
           `f119=0`（画世界关了双笔但缓存副图）、`forceEmbedSubTip`、单支导出（目标不在包里）
           都必须继续内嵌，否则副笔图会丢（bru_embedded_test / bru_embedded_ui_test 锁着）。 */
        if (brush.source === 'bru' && brush.bruDualRefUuid && brush.bruDualEnabled !== false &&
            !opts.forceEmbedSubTip && opts._linkTargetPresent === true) {
          return makeBru(brush, Object.assign({}, opts, { embedSubTip: false }));
        }
        return makeBruEmbedded(brush, Object.assign({}, opts, { forceEmbedSubTip: brush._nativeDualFromBru ? true : opts.forceEmbedSubTip }));

      }
      /* 同格式直抄：源就是 .bru、目标也是 .bru，且尺寸/间距/压感/烘焙等选项都没动过
         —— 原样返回源字节。画世界内置笔刷常常没有内嵌位图（450B 那类），任何重新
         生成都会换掉笔尖图案；透传是唯一能保证「导入后和原来一模一样」的路径。 */
      /* _noFilePassthrough：makeBruPack 合多支时用。整文件透传的结果是一个完整的单支 .bru，
         没有 meta/PNG，不能当包内条目（AUDIT-20261111-06）；合包时改走重建，仍保留 _rawMeta 字段级原样。 */
      const nativeMainRef = bruBuiltinMainRef(brush);
      const nativeMainBitmap = nativeBruMainBitmapRequested(brush, opts, nativeMainRef);
      if (brush._rawBru && brush._rawBru.length && !opts._noFilePassthrough && !nativeMainBitmap && rawBrushUnchanged(brush, opts)) {
        return { bytes: new Uint8Array(brush._rawBru), pngBytes: null, meta: null,
          tipW: 0, tipH: 0, passthrough: true };
      }
      const pairedBurn = brush.source === 'abr' && opts.fidelity !== false && !opts.bakeDualBlendLegacy &&
        brush.bruDualEnabled && brush._abrBurnSubUuid && brush._abrBurnSubUuid === brush.bruDualSubBrush?.bruUuid;
      const dabFit = abrDabFit(brush,opts);
      brush = abrBristleTip(brush,opts);
      if (dabFit?.scale) brush = {...brush,sizePx:brush.sizePx*dabFit.scale};
      const initialTip = prepareBruTip(brush, opts);
      let { tipImg } = initialTip;
      const { synthesizedTip, nativeTipGeometry, subFlatInk, bridgedShapeFlag, nativeShape } = initialTip;
      const match = bruIndependentTexture(brush, opts);
      const bake = applyBruDualBake(tipImg, brush, opts, subFlatInk, match);
      tipImg = bake.tip;
      const dualBakeProtected = bake.protected;
      const bakingDual = bake.bakingDual;
      if (brush.source !== 'bru' && !synthesizedTip) {
        // 固定镜像仍烘入像素一次，与画世界的随机翻转无关。
        const transform = nativeTipGeometry ? Object.assign({}, brush, { angle: 0, roundness: 100 }) : brush;
        tipImg = bakeTipTransform(tipImg, transform);
      }
      const maxTip = bruOutputTipCap(opts);
      let w = tipImg.w, h = tipImg.h, rgba = tipImg.rgba;
      const maxSide = Math.max(w, h);
      if (maxSide > maxTip) {
        const scale = maxTip / maxSide;
        const nw = Math.max(1, Math.round(w * scale));
        const nh = Math.max(1, Math.round(h * scale));
        rgba = png.resize(rgba, w, h, nw, nh);
        w = nw; h = nh;
      }
      // Use a separate native texture block for regular dots; unmatched textures
      // still fall back to baking. Never enable an empty independent layer.
      /* 【第206轮 R204-02（作者：Claude）】源纹理与画世界内置纹理逐像素相同 → 写 f6=ptN 独立纹理，不烘进笔尖。
         背景：网点类纹理烘进笔尖后每次落印网格跟着笔尖走，8% 间距连续落印把空隙填平（GIMP 长线中段 0% 亮格、
         MuMu 画世界长线 59,150 像素全实心，见第204轮）。官方原版是「无笔尖图 + pt65」，网格固定在画布上。
         bruTexMatch：'auto'（默认）= 精确匹配且是普通硬边圆，或高置信度的规则软网点。
         普通硬边圆单支用原生无图布局；多支保留笔尖 PNG 并独立引用纹理。第207轮实绘确认，
         带笔尖 PNG 的 B5 修正 f35 编码后可以出墨。'always' 允许非圆笔尖使用精确命中的纹理；
         'off' = 旧行为（烘焙）。用户显式选了 bruTexAsset（pt24 等）时让位给用户选项。
         只用预计算指纹表反查（hsj-textures-lib.matchKnown），不解码整库、不要求先下载纹理库。 */
      const dormant = match ? null : dormantBruTexture(brush, opts);
      const customTexture = dormant?.data || bruTextureBytes(brush, match);
      const disc = match && !match.custom && !bakingDual && isPlainHardDisc(rgba, w, h);
      /* 【第432轮（作者：Lead）】Procreate 里没有真实 Shape 的笔刷（`_rawShape` 为空、笔尖是合成出来的），
         内置纹理引用在 'auto' 模式下以前一律被「必须普通硬边圆」这条挡掉，于是纹理彻底消失：
         `网点(1).brushset` 的 2048² 网格正好命中内置纹理表（matchKnown），引用被丢 → 只剩烘焙进合成笔尖的
         一张平均成实心的图。真机实测：该笔刷画出来是一条 14px 实心线（自相关峰 0.205，正常格子笔 0.92）。
         没有真实 Shape 时根本不存在「形状自己带纹样」这一说，放行引用是安全的。 */
      const noRealShape = brush.source === 'procreate' && !brush._rawShape;
      const texRefAllowed = disc || noRealShape;
      const texMatchId = match && (match.custom ? (customTexture && util.md5(customTexture).toUpperCase())
        : ((brush._nativeTexFromBru || opts.bruTexMatch === 'always' || texRefAllowed) && match.id));
      const texMatchNoShape = !!(texMatchId && disc && !opts._packMember);
      // The brushset shape is a stand-in for these BRU nibs. If it was edited
      // or the original texture must be baked, keep the resulting bitmap.
      const nativeProcedural = brush.source === 'bru' && !brush.tip;
      const bridgeExtra = brush._bruExtra;
      const fallbackHash = bridgeExtra && (bridgeExtra.fallbackShapeHash || bridgeExtra.procShapeHash);
      const bridgeTipUnchanged = bridgeExtra && opts.fidelity !== false && !opts.forceRebuild &&
        !brush.flipX && !brush.flipY && (!brush.shapeInverted || !!nativeShape) && (!brush.hasTexture || !!texMatchId) &&
        brush._rawTipState === util.brushFingerprint({tip: brush.tip}) &&
        (!fallbackHash || (brush._rawShape && util.md5(brush._rawShape) === fallbackHash));
      const keepNoShape = !!(brush.bruProceduralTip && !bakingDual && (nativeProcedural || bridgeTipUnchanged));
      const builtinRef = builtinTipKey(brush);
      const bridgeBuiltin = !!(builtinRef && bridgeExtra && (bridgeExtra.builtinTipRef === builtinRef || brush._tipFromBuiltin === brush.oldTexId));
      const wetGlaze = opts.pressure !== false && !(match && match.grainLayer) &&
        brush.bruDualEnabled && brush.bruDualRefUuid && brush.bruDualSubBrush &&
        hsjModel.isWetOverlayGlaze(brush);
      const wetEdge = wetGlaze && brush._wetOverlayEdgeSub &&
        brush._wetOverlayEdgeSub === brush.bruDualSubBrush.bruUuid &&
        opts.tipEdgeGamma == null && brush.tipEdgeGamma == null && !(opts.spacingOverride > 0);
      const edgeGamma = wetEdge ? hsjModel.wetOverlayEdge.gamma : requestedBruTipGamma(brush, opts);
      // The native resource and an explicitly changed bitmap are mutually
      // exclusive. Never point attached new bytes back at the old psN.
      const nativeBuiltinMain = nativeMainRef && builtinRef && !nativeMainBitmap &&
        !bakingDual && edgeGamma === undefined && !brush.flipX && !brush.flipY &&
        (brush.tip
          ? maxSide <= maxTip && brush._bruNativeBuiltinTipState === util.brushFingerprint({ tip: brush.tip })
          : maxTip === 2048) ? nativeMainRef : undefined;
      const keepBuiltinTip = !nativeMainBitmap &&
        !!(nativeBuiltinMain || (!bakingDual && ((bridgeBuiltin && bridgeTipUnchanged) || brush._bruForceBuiltinTipRef)));
      // Archive tone values are signed offsets. A brushset exported from BRU
      // can carry absolute BRU values in the same normalized fields.
      const grainTone = brush.source === 'procreate' && brush._params && !brush._bruTexParams && !brush._nativeTexFromBru
        ? { brightness: Math.max(-100, Math.min(100, Number(brush.textureBrightness) || 0)),
            contrast: Math.max(-100, Math.min(100, Number(brush.textureContrast) || 0)) }
        : null;
      let textureBaked = false, kritaStaticSubtract = false;
      let edgeGammaOn = false;
      /* 【第435轮（作者：Lead）】本次输出实际使用的纹理深度：烘焙深度被截断时（`_bakeDepthCap`）用它写
         f123，而不改 brush.textureDepth 本身。 */
      let texDepthEff = brush.textureDepth;
      // 反相或关闭烘焙后，不能沿用上一次导出对深色纹理的不透明度补偿。
      let bakeDepthCap = null, wetTexture = null, movingLimit = 1;
      /* 【第401轮（作者：Lead）】#119：hardness 由笔尖 alpha 反推（L2847 hardnessFromAlpha），
         而烘焙会改变 alpha 分布 → 烘焙越强硬度越低。这里在烘焙前留一份原始笔尖引用，
         供硬度反推使用。 */
      let tipForHardness;
      if (match?.perDab && match.opacityRatio && customTexture) {
        // 逐印重叠会抹平纹理。把原图的低透墨部分刻进笔尖本身，跟随旋转和缩放。
        // 以实际笔径限制采样密度，避免 2K 笔尖缩到几十像素时小孔消失。
        const paper = match.plain;
        const side = Math.max(12, Math.min(512, Math.round(brush.sizePx * (opts.sizeScale || 1))));
        // 自带颗粒已含散布，不再额外加宽。其余笔尖横向错开约一个颗粒。
        const drift = match.contactFraction ? 0 : Math.min(5, 150 / side);
        // 限制额外的纵向间距抖动，避免大笔径的落印距离忽长忽短。
        const pitchPx = side * match.step / 100;
        match.stepJitter = Math.min(22, 100 * 1.55 / pitchPx);
        // 按局部颗粒明暗排序，分区保留透墨点，避免全图阈值形成整条空带。
        const contact = new Float32Array(side * side);
        const fraction = match.contactFraction ?? (match.oil ? 0.35 : 0.47);
        for (let y = 0; y < side; y += 4) for (let x = 0; x < side; x += 4) {
          const block = [];
          for (let j = y; j < Math.min(y + 4, side); j++) {
            const sy = Math.floor((j + 0.5) * paper.h / side);
            for (let i = x; i < Math.min(x + 4, side); i++) {
              const sx = Math.floor((i + 0.5) * paper.w / side);
              block.push({index:j * side + i, tone:paper.gray[sy * paper.w + sx]});
            }
          }
          block.sort((a, b) => b.tone - a.tone);
          const keep = fraction * block.length;
          // 相同亮度共用同一透墨率，以免纯色块按扫描顺序变成条带。
          for (let i = 0; i < block.length;) {
            let end = i + 1;
            while (end < block.length && block[end].tone === block[i].tone) end++;
            const alpha = Math.min(1, Math.max(0, (keep - i) / (end - i)));
            while (i < end) contact[block[i++].index] = alpha;
          }
        }
        // 用相邻格的接触密度修正透墨率，降低跨分区相连的斑块。
        const adjusted = new Float32Array(contact.length);
        for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
          const i = y * side + x;
          const left = y * side + (x + side - 1) % side, right = y * side + (x + 1) % side;
          const up = (i + contact.length - side) % contact.length, down = (i + side) % contact.length;
          const nearby = (contact[left] + contact[right] + contact[up] + contact[down]) / 4;
          adjusted[i] = Math.max(0, Math.min(1, contact[i] + 0.12 * (fraction - nearby)));
        }
        contact.set(adjusted);
        tipForHardness = rgba;
        rgba = new Uint8Array(rgba);
        for (let y = 0; y < h; y++) {
          const row = Math.floor((y+0.5)*side/h)*side;
          for (let x = 0; x < w; x++) {
            const i = (y*w+x)*4+3;
            rgba[i] = Math.round(rgba[i] * contact[row + Math.floor((x+0.5)*side/w)]);
          }
        }
        if (!rgba.some((v, i) => i % 4 === 3 && v)) rgba = tipForHardness;
        else if (opts.scatterScale === undefined || opts.scatterScale === 1) match.drift = drift;
      }
      if (match?.split && customTexture) {
        // 纹理层维持笔芯颗粒，笔尖坐标中的接触图随每次落印移动、缩放及转向。
        // 按局部明暗调制半透明区，完全透明和完全不透明处不变。
        const { gray, w:tw, h:th } = match.plain;
        const roll = Math.min(1, brush.textureMovement ?? brush._params.textureMovement);
        const pitch = Math.max(0.05, brush.textureScale || 0.05);
        const angle = brush.textureRotation || 0, cs = Math.cos(angle), sn = Math.sin(angle);
        tipForHardness = rgba;
        rgba = new Uint8Array(rgba);
        const amount = roll * brush.textureDepth;
        const center = hsjModel.textureMeanOfPlain(match.plain) / 255;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const i = (y*w+x)*4+3;
          if (!rgba[i]) continue;
          const u = ((x+0.5)/w - 0.5) / pitch, v = ((y+0.5)/h - 0.5) / pitch;
          const a = u*cs+v*sn+0.5, b = v*cs-u*sn+0.5;
          const value = gray[Math.floor((b-Math.floor(b))*th)*tw+Math.floor((a-Math.floor(a))*tw)] / 255;
          const alpha = rgba[i] / 255;
          const relief = (value - center) * amount * alpha * (1 - alpha);
          rgba[i] = Math.round(255 * (alpha + relief));
        }
      }
      /* 【第419轮（作者：Antigravity）】保留 fromSubGrain 时主笔移动颗粒烘进主笔尖（满足移动主颗粒+固定副纸纹双保留），
         把真正的衰减根因归口到下方两处：独立纹理层亮度/对比/反相改读 sub 源参数，以及 flow 补偿不再被 fromSubGrain 屏蔽。 */
      if (brush.source !== 'bru' && brush.hasTexture && opts.noTextureBake !== true && (!texMatchId || (match && match.fromSubGrain))) {
        const texture = textureGray(brush);
        if (texture) {
          if (brush.wetEdgesOn) wetTexture = texture;
          if (!match) movingLimit = hsjModel.bakedMovingLimit(brush, texture, opts);
          tipForHardness = rgba;   /* 【第401轮】烘焙前的原始笔尖（下一行起 rgba 会被换成副本） */
          const paired = pairedBurn
            ? { flow:brush.flowPct, spacing:opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct } : null;
          // Calibrated on actual linked strokes. Only soften the static
          // paper bake, leaving the source PAT, mask and flow unchanged.
          const halfPaper = brush.source === 'abr' && brush.bruDualEnabled && brush._abrPaperSubUuid &&
            brush._abrPaperSubUuid === brush.bruDualSubBrush?.bruUuid && opts.textureDepth === undefined;
          const depth = halfPaper ? brush.textureDepth / 2 : (dabFit?.depth ?? brush.textureDepth ?? 0.35);
          // BRU 内嵌副笔不再另挂自定义纸纹。静态笔尖取压力范围中点，
          // 显式关压力时按原笔满压深度处理。
          const pressureOff = opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off');
          const bakeDepth = paired && !pressureOff && brush.dynamicsControlTextureDepth === 2
            ? depth * (1 + (brush.grainDepthMinimum || 0)) / 2 : depth;
          const bakeTone = paired ? {
            brightness: brush.textureBrightness || 0, contrast: brush.textureContrast || 0
          } : grainTone;
          /* 【第435轮（作者：Lead）】把烘焙参数提成变量，供「深度截断」重烘复用（原为内联字面量）。 */
          const bakeOpts = {
            _patternPixels: { w: texture.w, h: texture.h, mode: 1, data: texture.gray },
            /* 以前这里只传像素， textureScale / grainDepthMinimum / textureRotation 全部丢失，
               导致「纹理缩放」在 BRU 路径上根本不生效（对着色世界就是这个路径）。 */
            textureScale: brush.textureScale,
            grainDepthMinimum: brush.grainDepthMinimum,
            abrDepthControlFloor: brush.source === 'abr',
            abrPairedBurn: paired,
            // Only the static fallback needs a pixel blend. Do not modify
            // separate texture layers, legacy bakes or edited tone controls.
            abrStampBlend: brush.source === 'abr' && brush._rawPreset && opts.fidelity !== false &&
              !opts.bakeDualBlendLegacy && brush._patternPixels?.mode === 1 &&
              (paired || (!brush.textureBrightness && !brush.textureContrast)) &&
              brush._rawNormalized?.textureBlendMode === brush.textureBlendMode
              ? brush.textureBlendMode : undefined,
            // Photoshop scales an actual PAT in document pixels, not as a
            // fraction of the tip bitmap. Pass the nominal BRU diameter only
            // for an ABR specifying the pattern scale and its source pixels.
            abrPatternDiameter: brush.source === 'abr' && brush._patternPixels &&
              Number.isFinite(brush.textureScale) && Number.isFinite(brush.sizePx)
              ? clampScaledSize(brush.sizePx * (opts.sizeScale || 1), brush.sizePx) : undefined,
            textureRotation: brush.textureRotation,
            grainRotationFollow: brush.grainRotationFollow,
            textureRotationIsRadians: !!grainTone
          };
          /* 【第400轮】只有 Procreate 源且纹理烘进笔尖时才限制烘焙强度；ABR 路径（L3599）不传，行为不变。 */
          const bakeFloor = hsjModel.bakeAlphaFloor(brush);
          rgba = new Uint8Array(rgba);
          kritaStaticSubtract = stampKritaSubtract(rgba, w, h, brush, opts);
          if (!kritaStaticSubtract) bakeTextureIntoRGBA(rgba, w, h, bakeOpts, bakeDepth, bakeTone, bakeFloor);
          textureBaked = true;
          /* 【第400轮】把阻尼信息挂到笔刷上，供测试与损失报告引用（不改任何输出字段）。
             rawRatio = 阻尼前的原始保留率；damp = 衰减被等比减弱的比例；ratio = 最终保留率。 */
          if (rgba.__bakeDampScale !== undefined && rgba.__bakeDampScale !== 1) {
            brush._bakeDamped = { rawRatio: rgba.__bakeRawRatio, damp: rgba.__bakeDampScale, ratio: rgba.__bakeAlphaRatio };
          }
          /* 【第435轮（作者：Lead）】烘焙深度截断 —— 与第400轮的「阻尼」是同一目标的两种手段：
             阻尼保证最终 alpha 保留率 ≥ floor，但代价是纹理调制幅度被等比压到 s 倍；对满深度烘焙压掉
             2/3 以上 alpha 的笔刷（rawRatio < 0.35），纹理几乎被抹平、墨量只能靠 f25 补，而 f25 已到
             [0,1] 上限 ⇒ 笔迹成了均匀浅灰（✨流光纱2 就是极端例：rawRatio 0.169）。
             做法：从烘焙前的笔尖重来一遍，把纹理深度降到 0.35（衰减变轻），并让 compensateOpacity 把
             这支笔的不透明度按源 1.0 处理（`_bakeDepthCap` 标记）——墨量与纹理同时回来。
             真机单变量对照见 `_probe/r435-muse-ink-topup/report.md`：✨流光纱2 gray +61.3/+81.0 →
             +17.0/+36.6，极淡像素(>200) 159383 → 13594（iPad 原生 18487）。 */
          const rawDepthRatio = rgba.__bakeRawRatio;
          const capDepth = hsjModel.textureDepthCap(brush, rawDepthRatio);
          if (capDepth !== null && capDepth < bakeDepth) {
            rgba = new Uint8Array(tipForHardness);
            bakeTextureIntoRGBA(rgba, w, h, bakeOpts, capDepth, bakeTone, bakeFloor);
            bakeDepthCap = { rawRatio: rawDepthRatio, sourceDepth: bakeDepth, depth: capDepth };
            /* 只把截断后的深度交给**本次输出**（f123），绝不写回 brush.textureDepth ——
               同一个 brush 对象会被多次转换（关纹理、开纹理、打包），写回会让后一次调用读到被改过的源值
               （`bru_periodic_grain_test` 第 61 行就是这么被打红的）。 */
            texDepthEff = capDepth;
            if (rgba.__bakeDampScale !== undefined && rgba.__bakeDampScale !== 1) {
              brush._bakeDamped = { rawRatio: rawDepthRatio, damp: rgba.__bakeDampScale, ratio: rgba.__bakeAlphaRatio };
            } else {
              delete brush._bakeDamped;
            }
          }
        }
      }
      /* 【第405轮（作者：Lead）】笔尖边缘 gamma（**opt-in，默认关闭**）。
         为什么需要它：烘焙只改「纹理深浅」，改不了笔尖轮廓的边缘坡度；而第404轮真机实测证明
         画世界的软硬观感主项就是边缘坡度 —— 程序化笔尖（无 PNG）时 hardness 行程满（厚度 +50%），
         烘焙 PNG 笔尖时只剩 ±4%，因为坡度已经写死在 PNG 的 alpha 里。
         所以「想让 Procreate 转出来的笔更软/更硬」唯一有效的旋钮是这里：a' = 255·(a/255)^γ
           γ > 1 → 边缘更软更宽、实心核更小；γ < 1 → 边缘更硬更窄。
         除软边双笔罩染补偿外，仅按用户显式设置调整。 */
      if (edgeGamma !== undefined) {
        const lut = new Uint8Array(256);
        for (let i = 0; i < 256; i++) {
          lut[i] = Math.max(0, Math.min(255, Math.round(255 * Math.pow(i / 255, edgeGamma))));
        }
        const gammaRgba = new Uint8Array(rgba);
        for (let i = 3; i < gammaRgba.length; i += 4) if (gammaRgba[i]) gammaRgba[i] = lut[gammaRgba[i]];
        rgba = gammaRgba;
        edgeGammaOn = true;
        if (!wetEdge) brush._tipEdgeGamma = edgeGamma;
      }
      // Keep native BRU RGB and its inversion flag together. Cross-format masks
      // already encode coverage in alpha: do not force shape inversion to repair
      // an unrelated missing texture. Native f29 and f32 are separate controls.
      // 画世界内置纹理（f6 资源 id + f28 开关）：默认关（App 版本不同，材质 id 可能缺失 →
      // 开了未知 id 的纹理笔迹几乎不出墨）。打开后 App 按文档空间采样材质，与烘进笔尖的预粒叠加。
      const texAssetReq = opts.bruTexAsset === undefined || opts.bruTexAsset === null || opts.bruTexAsset === '' ? 'off' : String(opts.bruTexAsset);
      const texAssetId = (brush.source !== 'bru' && texAssetReq !== 'off' && textureBaked)
        ? (texAssetReq === 'auto' ? 'pt24' : texAssetReq) : null;
      // 画世界 UI 的「纹理深度」= 1 - f123（真机原生导出 f123=0.21 时 UI 显示 79%），
      // 把源预粒深度映射到 UI 70%~90%（源 0 → 70%，源 1 → 90%）再取反写回。
      // 真机实测：UI 64% → hf 6.08，UI 79% → hf 7.05（同支笔刷无纹理时只有 2.69）。
      const texUiDepth = texAssetId
        ? Math.max(0, Math.min(0.9, 0.70 + 0.25 * Math.max(0, Math.min(1, texDepthEff === undefined ? 0.35 : texDepthEff)))) : null;
      const outTextureDepth = texAssetId ? (1 - texUiDepth) : texDepthEff;
      // 没有纹理层（非原生 BRU、也没有内置材质 id）时不要写 f123：
      // 画世界会把它当成「有纹理深度」而套默认材质，笔迹会比原笔刷花。
      let effectiveTextureDepth = (texAssetId || brush.source === 'bru') ? outTextureDepth : dormant?.depth;
      /* 【第366轮 Phase 2】纹理深度计算与 f123=1-uiDepth 换算归口至 core/model-hsjpro.js + core/ir.js。 */
      if (texMatchId) {
        const uiDepth = hsjModel.computeGrainUiDepth(
          texDepthEff === brush.textureDepth ? brush : Object.assign({}, brush, { textureDepth: texDepthEff }), match, opts);
        effectiveTextureDepth = hsjModel.depthToF123(uiDepth);
      }
      const nativeGrainJitter = brush.source === 'bru' ||
        (brush._bruTexParams && Number.isFinite(brush._bruTexParams.depthJitter));
      /* 【第419轮（作者：Antigravity）】match.fromSubGrain 把副笔的固定画布颗粒（sub._rawGrain）提升为独立纹理层时，
         该层的亮度/对比/反相必须读自副笔自身（sub），不能把主笔的负亮度/零对比错套到副笔暗纹理上（#22 流光纱2 Sub 亮度 +34.8/对比 +38.4 曾被 Main -13.9/0 覆盖）。 */
      const subLayerBrush = (match && match.fromSubGrain && brush.dualSubBrush) ? brush.dualSubBrush : null;
      const layerSource = subLayerBrush || brush;
      const subtractGrain = !!texMatchId && hsjModel.isProcreateSubtractGrain(layerSource);
      // Native A/B (round 509): BRU Hard Mix fills the ink core and leaves holes
      // only on the rim. Multiply preserves this converted coverage mask.
      const effectiveTextureBlendMode = subtractGrain ? 0 : (layerSource.bruTextureBlendMode ??
        (texMatchId && !match?.dense && !match?.fixedPaperFill && !match?.noInvert &&
          opts.referenceFrame !== 'legacy' && ['procreate','gopaint'].includes(layerSource.source)
          ? ir.bruGrainCode(layerSource) : undefined));
      // Procreate Subtract grain here encodes ink darkness; BRU texture pixels encode
      // coverage. Convert polarity once.
      const effectiveTextureInverted = match && match.noInvert ? false
        : (subtractGrain ? !layerSource.textureInverted : layerSource.textureInverted);
      const subLayerTone = subLayerBrush && subLayerBrush._params && !subLayerBrush._bruTexParams && !subLayerBrush._nativeTexFromBru
        ? { brightness: Math.max(-100, Math.min(100, Number(subLayerBrush.textureBrightness) || 0)),
            contrast: Math.max(-100, Math.min(100, Number(subLayerBrush.textureContrast) || 0)) }
        : null;
      const baseGrainTone = (texMatchId || texAssetId) && (subLayerTone || grainTone);
      // Round 514 native A/B (网点 #117): flipping polarity without negating
      // brightness turns negative source brightness (-0.39 -> f35=31) into a
      // uniform gray veil (midFrac 66.6% -> 4.0% after negating to f35=71).
      const mappedGrainTone = subtractGrain && baseGrainTone && Number(baseGrainTone.brightness)
        ? { brightness: -baseGrainTone.brightness, contrast: baseGrainTone.contrast }
        : baseGrainTone;
      // Undo the dark encoding of older bridge shapes. New bridge masks already
      // use positive coverage, and white RGB with that alpha preserves it.
      let encodeRgba = rgba;
      if (brush.source !== 'bru' && brush._bruExtra && brush.bruShapeRgbOpacity === true &&
          !brush._bruExtra.rgbOpacityLightShape && brush._bruRgbOpacityDark !== false) {
        encodeRgba = new Uint8Array(rgba.length);
        for (let i = 0; i < rgba.length; i += 4) {
          const a = rgba[i + 3];
          const v = a === 0 ? 0 : 255 - a;          // 形状外写黑（源就是这么存的），其余反相 → 图案进 RGB 暗部
          encodeRgba[i] = v; encodeRgba[i + 1] = v; encodeRgba[i + 2] = v;
          encodeRgba[i + 3] = a === 0 ? 0 : 255;    // alpha 只保留形状
        }
      } else if (brush.source !== 'bru' && !brush._keepTipRgb) {
        /* _keepTipRgb：第290轮焦边描边的深色副笔，靠笔尖自身 RGB（f38「颜色」）画出深框，不能规整成白 */
        encodeRgba = png.toMaskRgba(rgba);
        // 大幅旋转的散布印章在缩小后易产生锯齿。对高分辨率单印遮罩做轻量覆盖采样。
        if (brush.source === 'procreate' && !brush._bruExtra && !brush.dualOn && !textureBaked &&
            match?.dense === 'spray' && brush.scatterCount === 1 && brush.scatterPct >= 50 &&
            brush.angleJitterDeg > 180 && brush.sizePx > 0 && opts.fidelity !== false &&
            Math.min(w, h) >= 4 * brush.sizePx * (opts.sizeScale || 1)) {
          const mask = encodeRgba;
          encodeRgba = new Uint8Array(mask);
          const r = Math.min(3, Math.floor(Math.min(w, h) / (2 * brush.sizePx * (opts.sizeScale || 1))));
          const area = (2 * r + 1) ** 2;
          for (let y = r; y < h - r; y++) for (let x = r; x < w - r; x++) {
            const i = 4 * (y * w + x) + 3;
            let sum = 0;
            for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) sum += mask[i + 4 * (dy * w + dx)];
            encodeRgba[i] = Math.round(sum / area);
          }
        }
      }
      /* 【第405轮】edgeGammaOn 时不能复用源笔尖原字节 —— 那就把刚算出的 gamma 结果丢掉了。 */
      const canRestoreTipRaw = !match?.perDab && !match?.split && !bakingDual && !textureBaked && !edgeGammaOn && (opts.sizeScale || 1) === 1 && (
        (brush._bruTipRaw && brush._bruTipRaw.length && bridgeTipUnchanged &&
          (!brush._bruTipShapeHash || (brush._rawShape && util.md5(brush._rawShape) === brush._bruTipShapeHash))) ||
        (brush._rawTipPng && brush._rawTipPng.length && brush._bruForceRawTipPng)
      );
      const encodedTip = canRestoreTipRaw
        ? new Uint8Array(brush._bruTipRaw || brush._rawTipPng)
        // 中大图降低无损压缩强度，笔尖像素及尺寸保持不变。
        : png.encode(w, h, encodeRgba, w * h >= 128 * 128 ? 1 : undefined);
      const sizeScale = opts.sizeScale || 1;
      let sizePx = (brush.sizePx || 100) * sizeScale;
      /* 【第421轮（作者：Antigravity）】画世界Pro 会将 PNG 笔尖的非透明外接框自动拉满至 f8（sizePx），
         因此正片叠底/变暗更小副笔裁切后需同步按实际副笔/主笔尺寸比收缩 f8（#31 画布涂抹 137→79px）。 */
      if (tipImg && tipImg._pcSmallerSubMask && tipImg._pcSmallerSubRatio > 0.1 && tipImg._pcSmallerSubRatio < 1) {
        sizePx *= tipImg._pcSmallerSubRatio;
      }
      if (!isFinite(sizePx) || sizePx <= 0) sizePx = Math.max(4, Math.max(w, h));
      /* 【第229轮】不再把尺寸 round 到 2 位：源 BRU 的 f8 是 float32（70.12000274658203），
         round 之后往返变成 70，59 支笔刷各偏 0.005~0.12px。f32 原样存得住，交给编码器取整。 */
      /* 【第251轮】上限从 3000 提到 5000：珠宝装饰套里有 4003 / 3952 / 3648 px 的大笔刷，
         3000 的上限把它们直接截断（写侧 f8 是 float32，本来就存得下）。与 buildMetadata 的 5000 对齐。 */
      sizePx = Math.max(1, Math.min(BRU_MAX_SIZE_PX, sizePx));
      const maxSizePx = Math.max(sizePx, brush.source === 'procreate' && brush.maxSizePx > 0
        ? Math.min(BRU_MAX_SIZE_PX, brush.maxSizePx * sizeScale)
        : brush.maxSizePx || brush._rawMaxWidth || 500);
      // BRU 同时记录像素尺寸与归一化刻度。保留未编辑的原生刻度，编辑后让写侧按新尺寸计算。
      const nativeSize = brush.source === 'bru' ? brush._rawState : bridgeExtra;
      const keepMaxRatio = sizeScale === 1 && (!nativeSize || !Number.isFinite(nativeSize.maxSizePx) ||
        maxSizePx === nativeSize.maxSizePx);
      const keepSizeRatio = keepMaxRatio && (!nativeSize || sizePx === nativeSize.sizePx);
      const stamp = brush.source === 'procreate' && !match?.perDab && !(opts.spacingOverride > 0)
        ? procreate.stampForBru(brush, {w,h,rgba:encodeRgba,pngBytes:encodedTip,sizePx}, opts) : null;
      const pngBytes = stamp?.pngBytes || encodedTip;
      let spacingPct = match?.perDab ? match.step : opts.spacingOverride > 0 ? opts.spacingOverride :
        gobrush.stampDistancePct(brush, opts) ?? stamp?.spacingPct ?? brush.spacingPct;
      const uneditedAbrSpacing = !brush._rawNormalized || brush._rawNormalized.spacingPct === spacingPct;
      // PS 27.2 steps on the shorter rasterized side of a sampled tip.
      // A pair of independent sprays has no reliable single-stamp
      // period when tilt drives both axes or a fixed main tip seeds a
      // cluster. Also preserve the measured dense multiply paper pair.
      const pair = brush.dualOn || brush.bruDualEnabled ? brush.dualBrush : null;
      const independentSpray = brush.scatterOn && brush.scatterPct > 0 && pair?.scatterPct > 0 &&
        ((brush.dynamicsControlSize === 3 && brush.dynamicsControlAngle === 3) ||
         (pair.count > 1 && !brush.dynamicsControlSize && !brush.dynamicsControlAngle &&
          !brush.sizeJitterPct && !brush.angleJitterDeg));
      const densePaper = pair?.blend === 'Mltp' && brush.textureBlendMode === 'CBrn' &&
        brush.textureInverted && brush.grainDepthJitter > 0 && spacingPct <= 10;
      // The BRU image brush steps on its horizontal span before rotation.
      // Only project the main tip, after resizing, and keep explicit pitches.
      if (brush.source === 'abr' && brush.sourceFormat !== 'tpl' && opts.fidelity !== false &&
          opts.referenceFrame !== 'legacy' &&
          brush._abrSampledMainInterpolate === true && brush._rawSample?.length &&
          uneditedAbrSpacing && !(opts.spacingOverride > 0) &&
          !brush._bruExtra && !brush._rawBru && !canRestoreTipRaw && !synthesizedTip &&
          !match?.perDab && !match?.split && !subFlatInk &&
            !independentSpray && !densePaper && !brush._pcLinkedSecondary &&
            brush.roundness > 0 && brush.tip?.w > brush.tip.h &&
          w > h && spacingPct > 0) {
        const shortPx = Math.max(1, Math.round(sizePx * brush.tip.h / brush.tip.w));
        const step = Math.max(1, shortPx * spacingPct / 100);
        if (step < sizePx * spacingPct / 100) {
          let left = w, right = -1;
          for (let y = 0; y < h && (left || right < w - 1); y++) {
            const start = y * w;
            for (let x = 0; x < left; x++) {
              if (encodeRgba[(start + x) * 4 + 3]) { left = x; break; }
            }
            for (let x = w - 1; x > right; x--) {
              if (encodeRgba[(start + x) * 4 + 3]) { right = x; break; }
            }
          }
          const span = right - left + 1;
          if (span > 0) {
            spacingPct = Math.min(spacingPct, 100 * step * w / (sizePx * span) * (dabFit?.step ?? 1));
          }
        }
      }
      // R918 PS 27.2.0 U/V 组实测：Photoshop 随机大小抖动（sizeJitterPct）按每枚随机缩放后直径
      // 推进步距，平均物理步距为标称值的 [1 - 0.5 * J * (1 - floor)]；画世界 Pro 按固定直径推进，
      // 跨软件导出时按通用期望步距因子换算（保留用户手动覆盖/已标定缩放对与 legacy 参考系）。
      if (brush.source === 'abr' && brush.sourceFormat !== 'tpl' && opts.fidelity !== false &&
          opts.referenceFrame !== 'legacy' && uneditedAbrSpacing && !(opts.spacingOverride > 0) &&
          !brush._bruExtra && !brush._rawBru && !match?.perDab && !dabFit?.step &&
          !brush._pcLinkedSecondary && brush.sizeJitterPct > 0 && spacingPct > 0) {
        const jSz = Math.max(0, Math.min(1, brush.sizeJitterPct / 100));
        const rawFloor = brush._abrSizeFloor !== undefined ? brush._abrSizeFloor
          : (brush.dynamicsControlSize === 0 ? 0 : brush.minSizeRatio);
        const floorSz = Number.isFinite(rawFloor) ? Math.max(0, Math.min(1, rawFloor)) : 0;
        const jitterMean = 1 - 0.5 * jSz * (1 - floorSz);
        if (jitterMean > 0 && jitterMean < 1) spacingPct *= jitterMean;
      }
      // f90=1 时，扁平主笔的实测点距还要乘短边比例和 f22。
      // 用图幅尺寸补偿，不改变笔尖像素、圆度、副笔点距或手动指定的间距。
      if (pairedBurn && !match?.perDab && !(opts.spacingOverride > 0) && w > 0 && w <= h &&
          brush.roundness > 0 && brush.roundness < 100 && !brush.angle && !brush.angleJitterDeg &&
          !brush.dynamicsControlRoundness && !brush.roundnessJitterPct && !brush.sizeJitterPct &&
          brush._rawNormalized && ['roundness', 'angle', 'spacingPct', 'sizePx'].every(k => brush[k] === brush._rawNormalized[k])) {
        const step = spacingPct * (100 / brush.roundness) * (h / w);
        if (step > 0 && step <= 1000) spacingPct = step;
      }
      // R837 iPad Procreate 5.4.15 + R885–888/R927 画世界 Pro 通用物理步距投影：
      // Procreate 固定物理步距为 (plotSpacing + 1.5/256)*(√2*D*rd + 1) + 0.5；
      // 画世界 Pro 新引擎 (f90=1) 按 D * rd * (有效短边 / max(w,h)) * (spacingPct/100) 推进。
      // 对所有未手改、未走稀疏图幅投影/往返恢复的 Procreate 主/副笔统一换算（含 plotSpacing=0）。
      const pcNative = brush.source === 'procreate' ? brush._params : null;
      const pcHasConvMarker = !!pcNative && Object.keys(pcNative).some(k => /^brushConv/i.test(k));
      if (pcNative && !brush._bruExtra && !brush._rawBru && !brush._nativeArchiveBackup &&
          !brush._bruPressure && !keepNoShape && !texMatchNoShape &&
          opts.fidelity !== false && opts.referenceFrame !== 'legacy' && !opts.forceRebuild &&
          !match?.perDab && !(opts.spacingOverride > 0) &&
          !stamp?.pngBytes && !stamp?.canvasPitch && (!stamp || stamp.spacingPct === brush.spacingPct) &&
          Number.isFinite(pcNative.plotSpacing) && pcNative.plotSpacing >= 0 &&
          spacingPct < 100 &&
          !pcHasConvMarker &&
          !pcNative.plotSpacingSpeed && !pcNative.plotSpacingJitter &&
          (!brush._rawNormalized || (brush.spacingPct === brush._rawNormalized.spacingPct &&
            brush.roundness === brush._rawNormalized.roundness)) &&
          Math.abs(pcNative.plotSpacing * 100 * Math.SQRT2 - spacingPct) < 0.01 &&
          sizePx > 0) {
        const rd = Math.max(0.05, Math.min(1, (brush.roundness === undefined ? 100 : brush.roundness) / 100));
        let spanRatio = 1;
        if (encodeRgba && w > 0 && h > 0 && encodeRgba.length === w * h * 4 &&
            !brush.bruShapeInverted && !brush.shapeInverted) {
          let left = w, right = -1, top = h, bottom = -1;
          for (let y = 0; y < h; y++) {
            const row = y * w;
            let x = 0;
            while (x < w && !encodeRgba[4 * (row + x) + 3]) x++;
            if (x === w) continue;
            if (y < top) top = y;
            bottom = y;
            if (x < left) left = x;
            for (let end = w - 1; end > right; end--) {
              if (encodeRgba[4 * (row + end) + 3]) { right = end; break; }
            }
          }
          if (right >= left) {
            const visSpan = (brush.bruEngineNew || brush._bruShortStamp)
              ? Math.min(right - left + 1, bottom - top + 1)
              : (right - left + 1);
            spanRatio = Math.max(0.05, visSpan / Math.max(w, h));
          }
        }
        const effSizePx = (brush._pcLinkedEffSize > 0 ? brush._pcLinkedEffSize * sizeScale : sizePx);
        const physPx = ir.procreateAdvance(effSizePx * rd, pcNative.plotSpacing);
        const bruPitch = 100 * physPx / (effSizePx * rd * spanRatio);
        if (Number.isFinite(bruPitch) && bruPitch > 0) {
          spacingPct = Math.max(BRU_MIN_SPACING_PCT, Math.min(1000, bruPitch));
        }
      }
      /* 【第186轮】Procreate 的 spacing 最小可调值是 1%，存成 0 表示「自动间距」而不是
         「无限密」。以前一律钳到 BRU 下限 0.1%，画世界按 dab 逐个盖印，256px 笔尖
         每 0.25px 落一次，网格/网点/描边这类低 alpha 笔尖的间隙被相邻 dab 填满，
         整支笔刷糊成一坨（用户实测两张截图：先黑带、后被我错误归一再变淡块）。
         自动间距一般按 10% 处理，实心小线笔用 1%；明确的小值仍保 0.1 下限。 */
      if (!(spacingPct > 0)) spacingPct = hsjModel.autoLineSpacing(brush, BRU_AUTO_SPACING_PCT, match);
      spacingPct = Math.max(BRU_MIN_SPACING_PCT, Math.min(1000, spacingPct));
      // 原笔只由压力控制流量时，开启传递并保持整笔不透明度恒定（避免与固定喷纹湿边限墨叠加过度减墨）。
      const pencilTransfer = hsjModel.pencilTransfer(brush, opts, match);
      const flowTransfer = brush.pressureFlow === false ||
        (brush.dynamicsControlFlow != null && brush.dynamicsControlFlow !== 2)
        ? 0 : brush._params?.dynamicsPressureOpacityTransfer || 0;
      // ABR 的 opVr 与 prVr 独立，BRU 共用 f47。未启用的那一路需保持恒定，
      // 否则单独的不透明度压力会额外触发默认的流量衰减，反之亦然。
      const abrFlow = hsjModel.abrFlowFloor(brush, opts);
      const projectedFlow = hsjModel.projectedFlowFloor(brush, opts);
      const transferFloor = abrFlow ?? projectedFlow;
      const separateFlowOnly = (transferFloor !== undefined || pencilTransfer?.gain > 0) && !brush.pressureOpacity;
      // Opening the shared pressure gate for Opacity alone must not turn
      // on a default flow range when the source explicitly had none.
      const pixel = brush.source === 'krita' && brush._rawParsedFlags?.pixelFlow;
      const independentFlowOff = ['gopaint','csp','mtd','krita'].includes(brush.source) &&
        (brush.pressureFlow === false || (brush.dynamicsControlFlow != null && brush.dynamicsControlFlow !== 2));
      const fixedFlow = pencilTransfer?.gain === 0 || brush.source === 'abr' || independentFlowOff ||
        (pixel && !pixel.wash) || (brush.source === 'gopaint' && !brush.dualOn &&
          brush.gopaintPropBlock && brush.gopaintProps?.pencilPressureFlow === 0);
      const muteFlow = hsjModel.mutedFlowEdit(brush, opts);
      const separateOpacityOnly = brush.pressureOpacity && transferFloor === undefined &&
        brush.minFlowRatio === undefined && (muteFlow || (fixedFlow && brush.bruPressureFlowInfluence === undefined));
      const fullTransfer = match?.dense === 'moving' && opts.pressure !== false && brush.pressureOpacity &&
        flowTransfer === 1 && brush.minFlowRatio === undefined &&
        brush.bruPressureFlowInfluence === undefined;
      const usePressure = opts.pressure === undefined ? (pressureSizeOn(brush) || !!brush.pressureOpacity || separateFlowOnly) : !!opts.pressure;
      const preservedPencilFloor = brush.source === 'procreate' && brush.pressureSize &&
        opts.pressure !== false && Number.isFinite(brush._bruPcProjectedSizeFloor) &&
        brush.minSizeRatio === brush._rawNormalized?.minSizeRatio &&
        opts.minSizeRatio === undefined && opts.pressureCurve === undefined && opts.pressureCurves === undefined
        ? brush._bruPcProjectedSizeFloor : undefined;
      const bruPressure = brush.source === 'procreate' && opts.pressure === undefined ? brush._bruPressure : null;
      const useOriginalMinOpacity = bruPressure && brush._rawNormalized &&
        brush.minOpacityRatio === brush._rawNormalized.minOpacityRatio;
      const nativeInk = nativeBruFloatFields(brush, brush._rawMeta || brush._bruInkSource, nativeBruWriteKeys);
      const nativeMinOpacity = nativeInk.minOpacityRatio ? brush.minOpacityRatio : undefined;
      const opacityFloor = pencilTransfer?.opacityFloor ?? hsjModel.opacityOnlyFloor(brush, opts, match, textureBaked);
      const inkFloor = opacityFloor ?? hsjModel.flowEditOpacityFloor(brush, opts, match, textureBaked);
      // 精细移动颗粒常同时保存触摸和笔端锥度，BRU 只支持一套。保留手动修改。
      const pencil = brush._params;
      // 压力可能只控制流量，此时尺寸和不透明度开关都为关。
      const penDynamics = usePressure || (opts.pressure !== false && flowTransfer > 0);
      const wetPen = brush.source === 'procreate' && !brush._bruExtra && !brush.dualOn &&
        !brush._pcLinkedSecondary && !brush.dualSubBrush && !brush.bruDualEnabled && brush.wetEdgesOn &&
        brush.scatterOn && brush.scatterCount === 1 &&
        brush.grainDepthJitter === 0 && pencil?.textureApplication === 0 && flowTransfer === 1 &&
        brush.spacingPct > 0.1 && opts.fidelity !== false;
      const usePenTaper = (match?.dense === 'fine' || match?.dense === 'moving' || match?.dense === 'screen' || match?.dense === 'spray' || wetPen ||
        (brush.source === 'procreate' && !brush._bruExtra && !brush.dualOn && !brush._pcLinkedSecondary &&
          !brush.dualSubBrush && !brush.bruDualEnabled && opts.fidelity !== false &&
          (brush.pressureSize || brush.pressureOpacity || flowTransfer >= 0.9))) && penDynamics && brush.taperOn &&
        brush._rawNormalized && ['taperOn', 'taperSize', 'taperOpacity', 'taperStartLength', 'taperEndLength']
          .every(key => brush[key] === brush._rawNormalized[key]) &&
        (pencil.pencilTaperSize > 0.001 || pencil.pencilTaperOpacity > 0.001) &&
        [pencil.pencilTaperSize, pencil.pencilTaperOpacity, pencil.pencilTaperStartLength, pencil.pencilTaperEndLength]
          .every(v => Number.isFinite(v) && v >= 0 && v <= 1);
      // Procreate 的触摸和手写笔可有不同的锥度。仅明确关闭压感且原档触摸四值全为零时，
      // 保留手写笔的两个长度和两个强度，但不打开画世界唯一的锥度开关。
      const dormantPencilTaper = opts.pressure === false && opts.fidelity !== false &&
        brush.source === 'procreate' && !brush._bruExtra && brush._rawArchive?.length &&
        !brush.dualOn && !brush.dualSubBrush && !brush.bruDualEnabled && !brush._pcLinkedSecondary &&
        brush._pcTaperUsesPencil && brush.taperOn && brush._rawNormalized?.taperOn &&
        (pencil?.pencilTaperSize > 0.001 || pencil?.pencilTaperOpacity > 0.001) &&
        (pencil.pencilTaperStartLength > 0 || pencil.pencilTaperEndLength > 0) &&
        ['Size','Opacity','StartLength','EndLength'].every(suffix => {
          const key = 'taper' + suffix, value = pencil['pencilTaper' + suffix];
          return pencil[key] === 0 && Number.isFinite(value) && value >= 0 && value <= 1 &&
            value === brush[key] && value === brush._rawNormalized[key];
        });
      // 画世界单独保有 f9 和 f50；两者不是可互相重算的同一个参数。
      // 同格式重建只在原几何不动时留住 f9；缩放、改比例和改压感仍走原计算路径。
      const beforeSize = brush._rawState;
      const nativeSmallWidth = nativeInk._bruNativeSmallWidth && keepSizeRatio && beforeSize &&
        opts.pressure === undefined && opts.minSizeRatio === undefined &&
        opts.pressureCurve === undefined && opts.pressureCurves === undefined &&
        brush._bruNativeSmallWidth === beforeSize._bruNativeSmallWidth &&
        brush.minSizeRatio === beforeSize.minSizeRatio &&
        pressureSizeOn(brush) === beforeSize.pressureSize && brush.pressureOpacity === beforeSize.pressureOpacity
        ? brush._bruNativeSmallWidth : undefined;
      // 笔迹浓度归一（画世界）：真机标定发现画世界按每个笔尖累加 alpha——间距 4.2% 时同一位置叠约 24 次，
      // α=0.18 的笔尖最终覆盖 1-(0.82)^24≈99%，必然画成纯黑（实测亮度 26.8、颇粒 hf 2.68），
      // 而 Procreate 原样张是中灰的半透明颇粒（原标定按剩余透光率 0.6，即覆盖率 0.4）。
      // 实测同一支笔刷：不透明度 22% → 亮度 144.1、hf 9.01、颇孔 4.2%。
      // 所以这里按「目标覆盖度」反算每个笔尖应有的 alpha，再折成不透明度。
      /* 【第185轮撤回】曾在这里对 spacingPct<2 的笔刷强制开启浓度归一，
         结果 opacity 被反算到 0.05，网点/描边/双色笔刷整支变成半透明淡块
         （用户实测截图：像喷枪糊了一片）。归一的前提是「笔尖实心、叠加变黑」，
         而这些笔刷的笔尖本来就是低 alpha 的网纹/描边，归一等于把它抹平。
         恢复为只按用户选项决定。 */
      // Estimate overlapping stamps from the step written to field 17.
      const outputSpacing = subFlatInk ? Math.min(spacingPct, 2)
        : ((brush.source === 'bru' || brush._bruExtra) ? spacingPct
          : hsjModel.spacingForBrushSize(spacingPct, sizePx));
      const densityMode = opts.bruDensity === 'auto' ? 'auto' : 'off';
      let densityOpacity = null, densityInfo = null;
      if (brush.source !== 'bru' && densityMode !== 'off') {
        // The calibrated default left 60% transmission. Explicit targets are coverage.
        const target = Math.max(0.2, Math.min(1, Number(opts.bruDensityTarget) || 0.4));
        const dabs = Math.max(1, Math.min(2000, 60 / outputSpacing)); // 标定系数：实测有效叠加次数≈60/间距%（100/间距%偏高 1.7 倍）
        let alphaMean = 0;
        for (let i = 3; i < rgba.length; i += 4) alphaMean += rgba[i];
        alphaMean = alphaMean / (rgba.length / 4) / 255;
        const wanted = 1 - Math.pow(1 - target, 1 / dabs);
        const baseOpacity = brush.opacity === undefined ? 1 : brush.opacity;
        if (dabs >= 3 && alphaMean > 0.004 && wanted < alphaMean) {
          const norm = Math.max(0.05, Math.min(1, wanted / alphaMean));
          if (norm < 0.98) {
            // 只能压不能抬：源不透明度为 0（显式零）时必须保持 0，不能凭空抬到地板值
            densityOpacity = Math.min(baseOpacity, Math.max(0.02, baseOpacity * norm));
            densityInfo = { dabs: Math.round(dabs), tipAlpha: Math.round(alphaMean * 1000) / 1000, target: target, opacity: Math.round(densityOpacity * 100) / 100 };
          }
        }
      }
      const sourceOpacity = brush.opacity ?? 1;
      // 将低载荷折减从整笔透明度移到单次流量，轻压处保留湿边，重压可继续累积。
      const calibratedOpacity = wetGlaze ? sourceOpacity : hsjModel.compensateOpacity(bakeDepthCap ? Object.assign({}, brush, { _bakeDepthCap: bakeDepthCap }) : brush,
        sourceOpacity, match);
      // Both adjustments limit opacity. Use the stricter limit once.
      const sparseWetSpray = opts.fidelity !== false && brush.source === 'procreate' && !brush._bruExtra && !brush.dualOn &&
        brush.scatterOn && brush.scatterCount > 1 && brush.scatterPct >= 50 && !brush.hasTexture &&
        (opts.spacingOverride || brush.spacingPct) >= 5 && brush.wetEdgesAmount > 0 && brush.wetEdgesAmount < 0.6;
      const procreateWetEdgeSuppressed = !!(!wetGlaze && brush.source === 'procreate' && !brush._bruExtra && brush.wetEdgesOn &&
        ((match && match.grainLayer && !(match.dense === 'fine' && brush.grainBlendMode === 19)) ||
         (brush.scatterOn && (brush.scatterPct || 0) >= 10) ||
         Number(brush.wetEdgesAmount || 0) < 0.6));
      // 颗粒已单独乘入墨量。横向散布超过笔径时覆盖稀疏，不再套满墨区的湿边上限。
      const mistLimit = match?.dense === 'mist' || (sparseWetSpray && procreateWetEdgeSuppressed) ? hsjModel.wetCoreLimit(brush.wetEdgesAmount *
        Math.max(0, 1 - (brush.scatterPct / 100) ** 2)) : undefined;
      const wetLimit = mistLimit !== undefined ? mistLimit : procreateWetEdgeSuppressed && match?.dense
        ? hsjModel.wetCoreLimit(brush.wetEdgesAmount)
        : procreateWetEdgeSuppressed && !match && opts.fidelity !== false
        ? hsjModel.wetInkLimit(brush, wetTexture, outputSpacing) : 1;
      const projectedOpacity = calibratedOpacity * (match?.opacityRatio ?? 1);
      const baseOpacity = densityOpacity === null ? projectedOpacity : Math.min(densityOpacity, projectedOpacity);
      const outputOpacity = Math.min(baseOpacity, wetLimit, movingLimit);
      if (densityInfo) densityInfo.opacity = Math.round(outputOpacity * 100) / 100;
      // 单色白底的描边走 applyBurntOutline。已标定的原生双色对沿用画世界变暗、亮度和强度 100% 的默认值。
      const automaticBorder = opts._linkTargetPresent && nativeDualBorderCandidate(brush, opts);
      const burntBorder = (!brush.borderOn && !automaticBorder && !burntOutlineApplied && !burntOutlineCandidate(brush, opts) &&
        hsjModel && hsjModel.resolveBurntEdgeBorder)
        ? hsjModel.resolveBurntEdgeBorder(brush, opts, match) : null;
      const bruBorder = burntBorder || { on: !!(brush.borderOn || automaticBorder), blend: brush.borderBlend, brightness: brush.borderBrightness, strength: brush.borderStrength };
      const color = bruProcreateColor(brush);
      // Krita 的压力和随机传感器互相独立。画世界色相按整圈计，
      // 只支持随压力增加副色，不能把高压回到前景色的曲线反向写出。
      const kritaPressure = brush.source === 'krita' && brush.colorPressureOn === true && opts.pressure !== false;
      const colorPressure = {};
      if (kritaPressure || brush.source === 'gopaint') {
        for (const axis of ['Hue', 'Saturation', 'Brightness', 'Secondary']) {
          if (kritaPressure && axis === 'Secondary' && brush.colorPressureSecondaryReversed) continue;
          const amount = brush['colorPressure' + axis];
          if (Number.isFinite(amount) && amount > 0) {
            colorPressure[axis.toLowerCase()] = Math.min(1, amount) * (kritaPressure && axis === 'Hue' ? 0.5 : 1);
          }
        }
      }
      const hasColorPressure = Object.keys(colorPressure).length > 0;
      // 3.5.0 关闭笔压支持时颜色始终取满压。只启用颜色压力时，把最小笔径锁在 100%。
      const abrColorPressure = brush.source === 'abr' && brush.colorDynamicsOn === true &&
        brush.dynamicsControlColor === 2 && opts.pressure !== false
        ? 1 - (Number.isFinite(brush.colorMinRatio) ? Math.max(0, Math.min(1, brush.colorMinRatio)) : 0) : 0;
      const activeColorPressure = opts.pressure === false ? undefined
        : brush.colorDynamicsOn !== false && color?.pressure ? color.pressure
        : hasColorPressure ? colorPressure : abrColorPressure > 0 ? {secondary:abrColorPressure} : undefined;
      const colorNeedsPressure = !!activeColorPressure && opts.pressure === undefined && !pressureSizeOn(brush) &&
        !brush._bruExtra;
      // 第930轮 MuMu 1 画世界 Pro 3.5.0 真机实测（BC930P05-07 vs BC930P21-26）+ 原生 35/35 样本一致：
      // f36 是画世界真实手写笔压感总闸门；f36=0 时即使 f47=1 也会忽略手写笔压感，退化为固定渐入。
      // 跨软件纯不透明度/流量压感笔须同时写 f36=1 与 f50=1.0（保持尺寸恒定 100%，不引入大小变化）。
      const wantOpacityTransfer = opts.pressure === false ? false : separateFlowOnly || !!brush.pressureOpacity;
      const transferNeedsPressure = wantOpacityTransfer && opts.pressure === undefined && !pressureSizeOn(brush) &&
        brush.source !== 'bru' && !brush._bruExtra;
      const gateNeedsPressure = colorNeedsPressure || transferNeedsPressure;
      const keepFlowFixed = colorNeedsPressure && !brush.pressureFlow && brush.minFlowRatio === undefined;
      const mix = bruMixSettings(brush);
      const mixEdit = editedBruMixControls(brush, mix);
      // The random clock (f65) and the input's slider units are independent.
      const dualColorAmount = bruSecondaryJitter(brush);
      // A separately stored secondary still draws with the primary.
      // Pair preparation clears dualOn to skip baking.
      const linkedPrimary = brush.source === 'procreate' && !brush.dualOn &&
        brush.bruDualEnabled === true && brush.bruDualRefUuid && brush.bruDualSubBrush;
      const flowBrush = linkedPrimary ? Object.assign({}, brush, { dualOn: true }) : brush;
      // Flow compensation changes the ceiling. BRU f51 is the absolute
      // low endpoint against that final f25. Manual panel values stay literal.
      const outputFlow = wetGlaze ? (wetEdge ? hsjModel.wetOverlayEdge.flow : hsjModel.WET_OVERLAY_FLOW)
        : hsjModel.compensateFlowPct(flowBrush, outputSpacing, sizePx, textureBaked, bruPressure,
          textureBaked ? { bakeAlphaRatio:rgba && rgba.__bakeAlphaRatio, hasTexLayer:!!(texMatchId && !(match && match.fromSubGrain)) } : undefined);
      const relativeFloor = pencilTransfer?.gain > 0
        ? (brush.bruPressureFlowInfluence === undefined ? 1 - pencilTransfer.gain : 0)
        : transferFloor ?? (keepFlowFixed ? 1 : undefined);
      const projectedLow = relativeFloor !== undefined && brush.minFlowRatio === undefined
        ? (outputFlow ?? 1) * relativeFloor : undefined;
      let writtenDualMode = brush.bruDualBlendMode;
      const rawMode = brush.source === 'bru' && brush._rawState;
      if (rawMode && writtenDualMode === rawMode.bruDualBlendMode &&
          brush.dualBlendMode !== undefined && brush.dualBlendMode !== rawMode.dualBlendMode) {
        writtenDualMode = bru.dualBlendValue(brush.dualBlendMode, writtenDualMode);
      }
      const nativeProcreateMixLow = brush.source === 'procreate' && !brush._bruExtra &&
        Number.isFinite(brush.dynamicsMix) && brush.dynamicsMix > 0 && brush.dynamicsMix < 0.5;
      const scatter = dabFit?.range ?? hsjModel.compensateScatterPct(brush, opts, subFlatInk);
      // Photoshop bVTy=3 uses a minimum, whereas BRU stores the amount of tilt.
      // The range transfers approximately. A pressure switch does not disable tilt.
      const tiltRange = (control, minimum) => brush.source === 'abr' && control === 3
        ? Math.max(0, Math.min(1, 1 - (Number.isFinite(minimum) ? minimum : 0))) : undefined;
      const tiltSize = brush.tiltSizeDyn ?? tiltRange(brush.dynamicsControlSize, brush.minSizeRatio)
        ?? (brush.source === 'abr' && (brush.tiltJitterPct || 0) > 0 ? Math.max(0, Math.min(1, brush.tiltJitterPct / 100)) : undefined);
      const tiltOpacity = brush.tiltOpacityDyn ?? tiltRange(brush.dynamicsControlOpacity, brush.minOpacityRatio)
        ?? tiltRange(brush.dynamicsControlFlow, brush.abrMinFlowRatio);
      const tiltSpread = brush.tiltSpreadDyn ?? (brush.source === 'abr' && brush.dynamicsControlScatter === 3 &&
        brush.scatterOn && (brush.scatterPct || 0) > 0 ? Math.max(0.1, Math.min(1, brush.scatterPct / 100)) : undefined);
      const tiltOn = brush.bruTiltOn ?? ([tiltSize, tiltOpacity, brush.tiltGradationDyn, tiltSpread]
        .some(v => v > 1e-6) || undefined);
      const abrFade = brush.source === 'abr' && brush.taperOn === undefined &&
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
      const meta = {
        name: brush.name || '',
        bruShapeInverted: bridgedShapeFlag ? !!nativeShape && !!brush.shapeInverted : !!brush.bruShapeInverted,
        /* 【第289轮】方形笔尖 → 画世界「方形笔触」(f41)。原生 BRU 源读出来的值原样保留；
           非 BRU 源只在笔尖确实是「纯二值正方形」时置 true，柔边/异形笔尖一律不动。 */
        bruSquareTip: hsjModel.inferSquareTip(brush, opts, isBinarySquareTip),
        pkgId: brush.pkgId || opts.pkgId,
        /* f7(MASKTEXPATH) = 笔尖图在 App 里的文件名。第179轮用 exportBrushes 的两支
           原生样本验证：App 导出时 oldTexId 逐字节等于内嵌 PNG 的 md5，导入时 App 就
           按这个值在 textures/ 下建文件。据此定规则：
           · 源自己的 mask 名仍然对得上（_tipFromBuiltin === oldTexId，含 psN 占位）
             → 原样保留，别无谓改写用户文件；
           · 笔尖是补回来的内置图 / 重新烘焙过的 → 用内容 md5，保证名字与图一一对应；
           · 绝不能写空：v2.8.53 曾把内置来源的 f7 留空，App 没有文件名可用，
             导入后笔刷空白（这正是「导出还是不行」的原因之一）。 */
        /* 【第231轮】keepNativeId：无笔尖图布局的 f7 保持空串（源「眼睛」f7 就是空），
           其余照旧（笔尖 PNG 内容 md5 / 源内置占位名）。 */
        /* 【第238轮】原条件只认 `source === 'bru'`，可 brushset 往返回来 source 已变 procreate，
           于是永远写重编码 md5、App 认不出内置笔尖名 → 回退实心。放开到「带 _bruExtra 的往返笔刷」。 */
        /* 【第239轮】第238轮那版还要求 `_tipFromBuiltin === oldTexId`，可 `_tipFromBuiltin` 只有
           在「从内置库取到笔尖像素」（restoreHsjTips）时才赋值；本例源 oldTexId 是 32 字符 md5，
           builtinTipKey 判不出内置名 → 恒 undefined → 条件恒假 → 修了等于没修（verify238 实测）。
           现在只要求：来自 BRU 往返 + 源里有 f7，就沿用源名。 */
        /* 【第296轮（作者：Lead）】f7 必须与**实际写出的 PNG 字节**一致：App 就是拿 f7 去
           textures/ 里找图（第179轮实测：原生 oldTexId 逐字节等于内嵌 PNG 的 md5）。以前 BRU 源
           与往返源一律沿用 oldTexId，可写出口每次都会 png.encode() 重新编码，字节和 md5 都变了
           → f7 指向一张不存在的图，App 找不到笔尖/副笔图只能回退，用户看到「转换后还是不行」。
           规则：oldTexId 是 32 位 md5（内容指纹）→ 一律换成新 pngBytes 的 md5；
                oldTexId 不是 md5（App 内置资源占位名，如 psN/ptN）→ 保持原名，App 从自己库取。 */
        texId: nativeMainBitmap ? util.md5(pngBytes).toUpperCase()
          : nativeBuiltinMain || (keepNoShape ? '' : (function () {
          const oldId = brush.oldTexId || '';
          const keepNative = ((brush.source === 'bru' || !!brush._bruExtra) && oldId && (!bridgeBuiltin || keepBuiltinTip) && opts.fidelity !== false && !opts.forceRebuild) || (!!brush._bruForceBuiltinTipRef && !!oldId);
          /* 判据用**源 meta 里的真 f7**（oldTexId 可能来自别处，第296轮实测 #11/#14 的 oldTexId=ps22
             而原生 f7 其实是 32 位 md5）：源 f7 是 md5 → 一律换成本次写出的 PNG md5；
             源 f7 是内置占位名（psN/ptN）→ 保持原名，App 从自己库里取。 */
          const rawF7 = readMetaField7(brush._rawMeta);
          const src = rawF7 || oldId;
          const srcIsMd5 = /^[0-9a-f]{32}$/i.test(src);
          if (keepNative && !srcIsMd5) return src;
          return util.md5(pngBytes).toUpperCase();
        })()),
        sizePx: subFlatInk && brush.dualSubBrush && brush.dualSubBrush.sizePx > 0
          ? Math.max(1, Math.min(sizePx, Math.round(brush.dualSubBrush.sizePx * 0.86)))
          : sizePx,
        /* 【第195轮】优先用公开字段 maxSizePx（BRU 解析侧现在会回填 f12），再用私有 _rawMaxWidth 兜底。
           旧写法只认 _rawMaxWidth，导致 maxSizePx=800 的笔刷被压到 500，f12/f135/f136 全部失真。 */
        maxSizePx,
        /* 【第465轮（作者：Lead）】非 BRU 源转画世界时，按「间距—落点直径」传递函数把过密的间距抬到
           保住直径所需的下限（sp ≥ (0.9×0.84×f8/426)²，上限 4%）。真机依据见 model-hsjpro.SPACING_KNEE：
           同一支笔 1% 只出 0.46×f8、4% 才到 0.84×f8；而芯部墨量在 1%~8% 之间恒定（122.3/255 不变），
           所以抬间距是「尽量保住直径、同时不丢密度」的那条路。BRU 源（含 _bruExtra 往返）一律不动，
           保证同格式往返逐字节不变。 */
        spacingPct: outputSpacing,
        opacity: outputOpacity,
        minSizeRatio: usePressure && !gateNeedsPressure ? (preservedPencilFloor ?? (brush.minSizeRatio === undefined ? 0.1 : brush.minSizeRatio)) : 1,
        _bruNativeSmallWidth: brush._bruNativeSmallWidthFromSource && sizeScale === 1 ? brush._bruNativeSmallWidth
          : nativeSmallWidth ?? ((keepNoShape || keepBuiltinTip) && bridgeTipUnchanged && !brush._bruPcSizeEdited && opts.pressure === undefined &&
            sizeScale === 1 && brush.sizePx === bridgeExtra.sizePx && brush.minSizeRatio === bridgeExtra.nativeMinSizeRatio
            ? bridgeExtra.nativeSmallWidth : undefined),
        /* 【第297轮】源字段存在性（brushset 往返时由 brushConvBruExtra 带回）：
           写侧据此不再把「源里没有的字段」按默认值补出来。 */
        _bruAbsentFields: (function () {
          const fromSet = bruAbsentFields(brush._bruFieldSet);
          const fromExtra = Array.isArray(brush._bruAbsentFields) ? brush._bruAbsentFields : null;
          /* 原生 BRU 直接重建（fidelity:false / forceRebuild）没有 brushset 的
             _bruFieldSet；从源 _rawMeta 取字段存在性，避免把源里缺失的 f35/f33
             等按解析兜底写回（会压平纹理）。显式编辑由下方 EDIT_KEYS 移除缺失态。 */
          const rawFields = brush.source === 'bru' && brush._rawMeta && brush._rawState
            ? bruFieldNumberSet(brush._rawMeta) : undefined;
          const fromRaw = bruAbsentFields(rawFields);
          const keepNativeRotationOff = brush._bruModernRotationOff && brush._rawState &&
            brush.bruRotationMode === brush._rawState.bruRotationMode;
          const out = keepNativeRotationOff ? [115] : [];
          // 内嵌副笔重建时只有核对过主副引用的 f121 来源。仅借它判断 f26
          // 是否缺省，不能把副笔模板当作新条目的完整字段表。
          const inkFields = rawFields ?? (brush.source === 'bru' && brush._pcLinkedSecondary && brush._rawState
            ? bruFieldNumberSet(brush._bruInkSource) : undefined);
          if (inkFields && !inkFields.includes(26)) out.push(26);
          // The three independent controls can be absent even on an active
          // brush. Preserve omission only at their native default (see bru.js).
          const ex = brush.source === 'procreate' && brush._bruExtra;
          if (ex && bruPressure && brush._bruFieldSet?.length && !brush._bruFieldSet.includes(26) &&
              bruPressure.smallFlow === undefined && brush.bruSmallFlow === undefined &&
              brush.flowPct === brush._rawNormalized?.flowPct && brush.minFlowRatio === undefined &&
              opts.fidelity !== false && !opts.forceRebuild) out.push(26);
          if (ex && ex.wetStrengthField === false) out.push(101);
          if (ex && ex.smudgeAmountField === false) out.push(104);
          if (ex && ex.wetDepthField === false) out.push(129);
          (fromRaw || []).concat(fromSet || []).concat(fromExtra || []).forEach(function (f) { if (out.indexOf(f) < 0) out.push(f); });
          return out.length ? out : undefined;
        })(),
        minOpacityRatio: separateFlowOnly ? 1 : nativeMinOpacity ?? inkFloor ?? (usePressure ? (brush.minOpacityRatio === undefined ? 0.25 : brush.minOpacityRatio) : 1),
        bruSmallAlpha: useOriginalMinOpacity ? bruPressure.minOpacity : nativeMinOpacity,
        pressure: usePressure,
        // 把能写进 .bru 的其它参数一起带上（纹理/散布/抖动/锥度/湿边/混色/颜色动态/圆度硬度/流量）
        pressureSize: opts.pressure === undefined ? pressureSizeOn(brush) || gateNeedsPressure : !!opts.pressure,
        pressureOpacity: wantOpacityTransfer,
        /* 第194轮：压力页标定字段（f67/f117/f134/f138/f139）。默认值 = 画世界面板默认，
           undefined 时 bru.js 不写这些字段，输出与旧版完全一致。 */
        bruFlowSmooth: brush.bruFlowSmooth,
        bruFingerPressurePct: brush.bruFingerPressurePct,
        /* 【第356轮实机实证】画世界 f134（淡入淡出）不写时默认开启，会在无压感/手指划笔的起笔收笔强行把压感降到 0，
           导致带 f114 压力副色的 Procreate 双色笔（#05/#06/#15/#16/#19/#20/#23/#33/#34）两端长出多余黑色尖端/黑团；
           原生 Procreate 无锥度(!taperOn)时显式置 false（写 f134=1 关闭淡入淡出），不损真压感通道 f114。 */
        bruFadeInOut: hsjModel.defaultFadeInOut(brush),
        // 第930轮真机实测（BC930P04/P08/P24）：f138/f139 是围绕 p=0.5 的中心缩放，降到 <100% 会砍掉满压 100% 并抬高轻压；
        // 源端非线性压感曲线由下方原生 f163 (bruPressureCurve) 精确承载，不再通过 curveToInfluencePct 破坏性降幅。
        bruPressureSizeInfluence: brush.bruPressureSizeInfluence,
        // With a live f14 and a stored f51 below f25, only the 0% Flow
        // influence (native f139 = -1) can keep both endpoints unchanged.
        bruPressureFlowInfluence: muteFlow && brush.minFlowRatio < (outputFlow ?? 1) ? 0 :
          brush.bruPressureFlowInfluence,
        flowPct: outputFlow,
        minFlowRatio: projectedLow ?? transferFloor ?? (separateOpacityOnly ? 1 :
          fullTransfer ? 0 : opacityFloor !== undefined && brush.minFlowRatio === undefined ? 1 : wetGlaze && brush.minFlowRatio === undefined
          ? Math.max(0, 1 - brush._params.dynamicsPressureOpacityTransfer)
          : (brush.minFlowRatio === undefined && bruPressure ? bruPressure.minFlow : brush.minFlowRatio)),
        // 真机单变量样本中 f25 或 f51 改变时 f26 可以保持不变。原生来源单独保留它；
        // 其余仍走原 brushset 过桥和缺省逻辑，不由 f26 反推任何面板值。
        // For a new projection retain the former f26 value, without
        // multiplying the already absolute endpoint by the ceiling again.
        bruSmallFlow: nativeInk.bruSmallFlow ? brush.bruSmallFlow : projectedLow !== undefined ? projectedLow :
          bruPressure && brush.minFlowRatio === undefined &&
          (brush.flowPct === undefined || Math.abs(brush.flowPct - bruPressure.flow) <= 1e-6)
          ? bruPressure.smallFlow : undefined,
        bruLegacyMinWidth: opts.pressure === undefined && pressureSizeOn(brush) &&
          (brush.source === 'bru' ? brush.bruLegacyMinWidth : !!(bruPressure && bruPressure.legacyMinWidth)),
        roundness: isKritaSpikedTip(brush) ? 100 : brush.roundness,
        roundnessJitterPct: brush.roundnessJitterPct || 0,
        minRoundnessRatio: (function () {
          if (brush.minRoundnessRatio === undefined) return undefined;
          if (brush.source === 'bru') return brush.minRoundnessRatio;
          if (Array.isArray(brush._bruFieldSet) && brush._bruFieldSet.length) {
            const hadF137 = brush._bruFieldSet.indexOf(137) >= 0;
            const edited = brush._rawNormalized && Object.prototype.hasOwnProperty.call(brush._rawNormalized, 'minRoundnessRatio') && brush.minRoundnessRatio !== brush._rawNormalized.minRoundnessRatio;
            return (hadF137 || edited) ? brush.minRoundnessRatio : undefined;
          }
          return ((brush.roundnessJitterPct || 0) > 0 || brush.dynamicsControlRoundness || (brush.tiltRoundnessDyn || 0) > 0 ||
            (brush.roundnessDynamics !== undefined && brush.roundnessDynamics < 0.99)) && brush.minRoundnessRatio < 1
            ? brush.minRoundnessRatio : undefined;
        })(),
        flipXJitter: !!brush.flipXJitter,
        flipYJitter: !!brush.flipYJitter,
        /* 【第401轮（作者：Lead）】#119：优先用烘焙前的笔尖反推硬度，避免烘焙把硬度带偏（实测差 19%）。 */
        hardness: texMatchNoShape && !nativeBuiltinMain ? 1 : (brush.hardness === undefined
          ? dabFit?.hardness ?? hardnessFromAlpha(tipForHardness || rgba, w, h)
          : brush.hardness),
        smoothingStrength: brush.smoothingStrength,
        /* 【第351轮】画世界「旋转」滑杆区间是 0–360，**收到负值一律按 0 处理**（第351轮真机实测：
           -35.37° / -269.44° / -1.17° 界面全显示 0°，旋转彻底丢失）。而 Procreate 的 shapeAngle
           本来就可以落在 [0,360) 之外——`🌗序章｜上色柔` 是 -35.37°（≡324.63°）、`✨晶冻` 的 Sub01
           是 -269.44°（≡90.56°）。原样写出等于把旋转写成 0。
           非 BRU 源统一归一化到 [0,360)；BRU 源原样保留（同格式 patch/透传不改用户文件）。
           已经在 [0,360] 内的值也原样保留——原生 BRU 里有 `angle = 360` 的笔刷（轻舟`毛流笔`），
           折成 0 会让往返基线多出一条假差异。 */
        angle: subFlatInk ? 0 : ((brush.source === 'bru' || !(brush.angle < 0 || brush.angle > 360)) ? brush.angle : normAngle360(brush.angle)),
        // ABR jitter is percent of a full circle; SAI2 reads 0..360; BRU stores the +/- degree range (0..180).
        angleJitterDeg: brush.source === 'abr' && brush.angleJitterDeg !== undefined
          ? Math.min(180, ir.rotationHalfRange(brush))
          : brush.source === 'sai2' && Number.isFinite(brush.angleJitterDeg)
          ? Math.max(0, Math.min(180, brush.angleJitterDeg / 2))
          : (['procreate', 'ibispaint', 'infpainter', 'prbr'].includes(brush.source)
          ? Math.max(0, Math.min(180, brush.angleJitterDeg || 0)) : brush.angleJitterDeg),
        // Native UI calibration: 0 off, 1 direction, 2 initial, 3 pressure, 4 stylus side rotation, 5 stylus azimuth.
        // Procreate/Krita/MyPaint 等来源没有「跟随笔迹方向」这个控制：之前留 undefined 会落到写入端默认值 1
        // （笔迹方向），把角度随机（Procreate 的 Shape Scatter）在视觉上吞掉——同一支包浆从 .abr 进来是
        // mode 0、从 .brushset 进来却是 1。无显式值时一律 0（关）；3.5.0 新增 5=手写笔方向对接 Azimuth。
        bruRotationMode: (function () {
          const base = brush._rawNormalized || brush._rawState;
          const userEdited = base && brush.bruRotationMode !== base.bruRotationMode;
          if (brush.bruRotationMode !== undefined && (brush.bruRotationMode !== 0 || userEdited || !brush.shapeAzimuth)) {
            return brush.bruRotationMode;
          }
          if (brush.shapeAzimuth === true || brush._params?.shapeAzimuth === true || brush.gopaintProps?.shapeAzimuth === 1) return 5;
          if (brush.bruRotationMode !== undefined) return brush.bruRotationMode;
          if (brush.source === 'abr') return ({0:0,2:3,4:4,5:2,6:1,7:1}[brush.dynamicsControlAngle || 0] || 0);
          return (brush.dynamicsControlAngle === 6 || brush.angleFollowStroke === true) ? 1 : 0;
        })(),
        opacityJitterPct: (brush.opacityJitterPct || 0) > 0 ? brush.opacityJitterPct : undefined,
        bruRibbon: brush.bruRibbon !== undefined ? !!brush.bruRibbon : (brush.cspRibbon === true ? true : undefined),
        bruRoundnessHoriz: brush.bruRoundnessHoriz,
        bruTaperEffect: brush.bruTaperEffect,
        bruTexSampleCenter: brush.bruTexSampleCenter,
        bruTexRandOffsetPerStroke: brush.bruTexRandOffsetPerStroke,
        bruTexRandOffsetPct: brush.bruTexRandOffsetPct,
        bruTexDragOffsetPct: brush.bruTexDragOffsetPct,
        bruTextureRotationDeg: brush.bruTextureRotationDeg !== undefined ? brush.bruTextureRotationDeg
          : ((!textureBaked && !opts.noTextureBake && Number.isFinite(brush.textureRotation) && Math.abs(brush.textureRotation) > 1e-6)
              ? (((brush.textureRotation * 180 / Math.PI) % 360) + 360) % 360 : undefined),
        bruColorMinPressure: brush.bruColorMinPressure !== undefined ? brush.bruColorMinPressure
          : (brush.source === 'abr' && brush.colorDynamicsOn === true && brush.dynamicsControlColor === 2 &&
             opts.pressure !== false && Number.isFinite(brush.colorMinRatio)
             ? Math.max(0, Math.min(1, brush.colorMinRatio)) : undefined),
        bruShapeSecondaryColor: brush.bruShapeSecondaryColor,
        bruOpacitySmooth: brush.bruOpacitySmooth,
        _bruDropF124: brush.source === 'bru' && brush._rawState?.bruOpacitySmooth === false && brush.bruOpacitySmooth === true,
        bruPaintCursor: brush.bruPaintCursor,
        bruHoverCursor: brush.bruHoverCursor,
        bruEngineNew: stamp?.bruEngineNew ?? brush.bruEngineNew,
        bruTiltOn: tiltOn,
        _bruRawTiltAngle: (brush.source === 'bru' && brush._rawState && brush.bruTiltAngleDeg === brush._rawState.bruTiltAngleDeg)
          ? brush._bruRawTiltAngle : undefined,
        bruTiltAngleDeg: brush.bruTiltAngleDeg ?? (tiltOn ? brush.tiltAngleDeg : undefined),
        bruTiltOpacity: brush.bruTiltOpacity ?? tiltOpacity,
        bruTiltGradation: brush.bruTiltGradation ?? brush.tiltGradationDyn,
        bruTiltSpread: brush.bruTiltSpread ?? tiltSpread,
        bruTiltSize: brush.bruTiltSize ?? tiltSize,
        bruPressureCurve: (function () {
          if (opts.pressure === false) return undefined;
          if (Array.isArray(brush.bruPressureCurve) && brush.bruPressureCurve.length >= 2) return brush.bruPressureCurve;
          const isNonIdentity = arr => {
            if (!Array.isArray(arr) || arr.length < 2) return false;
            const pts = [];
            for (const p of arr) {
              const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
              const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
              if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
              pts.push([x, y]);
            }
            return !(pts.length === 2 && Math.abs(pts[0][0]) < 1e-3 && Math.abs(pts[0][1]) < 1e-3 &&
              Math.abs(pts[1][0] - 1) < 1e-3 && Math.abs(pts[1][1] - 1) < 1e-3);
          };
          const pcCurves = brush.procreatePressureCurves;
          const pcFallback = pcCurves && (
            (isNonIdentity(pcCurves.dynamicsPressureOverall) && pcCurves.dynamicsPressureOverall) ||
            (brush.pressureSize && isNonIdentity(pcCurves.dynamicsPressureSizeCurve) && pcCurves.dynamicsPressureSizeCurve) ||
            (brush.pressureOpacity && isNonIdentity(pcCurves.dynamicsPressureOpacityCurve) && pcCurves.dynamicsPressureOpacityCurve) ||
            (brush.pressureFlow && isNonIdentity(pcCurves.dynamicsPressureOpacityTransferCurve) && pcCurves.dynamicsPressureOpacityTransferCurve) ||
            null
          );
          const src = Array.isArray(brush.pressureCurve) && brush.pressureCurve.length >= 2 ? brush.pressureCurve
            : (pcFallback
                ? pcFallback
                : (Array.isArray(brush.gopaintPressureCurve) && brush.gopaintPressureCurve.length >= 2
                    ? brush.gopaintPressureCurve.map(pt => ({ x: (Number(pt.x) || 0) / 255, y: (Number(pt.y) || 0) / 255 })) : null));
          if (!src) return undefined;
          const pts = [];
          for (const p of src) {
            const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
            const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
            if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
            pts.push({ x: Math.max(0, Math.min(100, x * 100)), y: Math.max(0, Math.min(100, y * 100)) });
          }
          const isIdentity = pts.length === 2 && Math.abs(pts[0].x) < 1e-3 && Math.abs(pts[0].y) < 1e-3 &&
            Math.abs(pts[1].x - 100) < 1e-3 && Math.abs(pts[1].y - 100) < 1e-3;
          return isIdentity ? undefined : pts;
        })(),
        sizeJitterPct: brush.sizeJitterPct,
        spacingJitterPct: match?.stepJitter && !(opts.spacingOverride > 0) ? Math.max(brush.spacingJitterPct || 0, match.stepJitter) : brush.spacingJitterPct,
        flowJitterPct: brush.flowJitterPct,
        countJitterPct: brush.countJitterPct,
        scatterOn: subFlatInk ? false : match?.drift ? true : brush.scatterOn,
        // 跨引擎散布补偿由 model-hsjpro.js 按来源、印章数量和动态状态计算。
        scatterPct: match?.drift && !subFlatInk ? Math.max(match.drift, scatter || 0) : scatter,
        scatterBothAxes: brush.scatterBothAxes,
        scatterCount: hsjModel.compensateScatterCount(brush),
        // App 内置纹理库资源 id（f6）：只在目标不是原生 BRU 且调用方/源笔刷指定了 id 时才写。
        // 原生 BRU 进来的笔刷原样保留自己已有的 id（raw 元数据路径会保持）。
        /* 【第231轮】keepNativeId：f6 沿用源 UUID（画世界私有材质 id，App 端纹理按此 id 存取；
           像素走 bruTextureBytes 的源原始字节，md5 与 UUID 自洽），不再被重编码 md5 改写。
           非 keep 路径：仅在「有纹理、未烘焙、ptN 引用或像素可附带」时透传源 texAssetId——
           烘焙输出再写 f6 会让 App 叠加/引用一份不该存在的纹理；无像素的 UUID 是空引用（224 轮不出墨）。 */
        texAssetId: (match && match.keepNativeId && brush.texAssetId) ? brush.texAssetId
          : (texMatchId || texAssetId || dormant?.id
             /* 【第297轮】副笔（f121 子记录）显式带回的源 f6：副笔 hasTexture 恒 false，
                下面那条 hasTexture 闸门永远过不去，所以这条必须排在它前面。 */
             || (brush._bruForcedTexId && brush.texAssetId ? String(brush.texAssetId) : undefined)
             || (brush.source === 'bru' && brush.texAssetId)   // BRU 同格式重建：沿袭源 f6（227 轮口径；ptN 无像素、路径型悬空引用均照旧）
             || (((brush.hasTexture && !textureBaked && !opts.noTextureBake) && brush.texAssetId && (/^pt/i.test(String(brush.texAssetId)) || customTexture)) ? brush.texAssetId : undefined)
             || (opts && opts.texAssetId)),
        /* 【第227轮】f84 纹理混合模式：以前 meta 里根本没有这个键，bru.js 写侧收不到，
           往返后一律变 0（203 支 BRU 源里 45 支失真）。 */
        bruTextureBlendMode: effectiveTextureBlendMode,
        bruTextureBytes: customTexture,
        hasTexture: brush.source === 'bru' ? brush.hasTexture : !!(texAssetId || texMatchId || dormant?.enabled),
        // Fixed texture keeps the same dot grid through successive dabs. Native
        // A/B strokes of the original Huangtu bitmap reproduce the difference.
        /* 【第231轮】f99（bruTexturePerTip 的反相存储位）按源值写：源有值跟源，
           源没有（非 BRU 语义的 custom 纹理）才按既有推断置 false。 */
        // 固定纸纹没有移动模式的抖动。主笔移动颗粒已合成，不把它的随机值移给副纸纹。
        textureOffsetJitter: !subLayerBrush && !match?.fixedPaperFill && match?.dense !== 'spray' && !!brush.textureOffsetJitter,
        // 逐印跟随使用画世界原生的每笔尖纹理开关。f99 反向存储，开启时省略。
        bruTexturePerTip: match?.abrPerTip !== undefined ? match.abrPerTip : match?.perDab ? true :
          (match && match.custom && brush.bruTexturePerTip === undefined ? false : brush.bruTexturePerTip),
        // 第206轮：内置纹理精确命中时照抄原生结构（见上方 texMatch 注释）；未命中时这三项都是 undefined/false，输出不变
        noShape: !nativeMainBitmap && (keepNoShape || (texMatchNoShape && !nativeBuiltinMain)) || undefined,
        bruBuiltinTipRef: keepBuiltinTip,
        _bruNativeBuiltinMain: nativeBuiltinMain,
        _bruProceduralOmissions: nativeBuiltinMain ? brush._bruProceduralOmissions
          : bridgeTipUnchanged ? bridgeExtra.procOmissions : undefined,
        /* 第293轮：不规则颗粒纹理层不套第206轮网点那套「黑色 + f42」（真机测的是 f16=-1、f42 关） */
        bruColor: brush.bruColor !== undefined ? brush.bruColor : (texMatchId && !(match && match.grainLayer) ? -16777216 : undefined),

        bruShapeRgbOpacity: brush.bruShapeRgbOpacity !== undefined ? brush.bruShapeRgbOpacity : (texMatchId && !(match && match.grainLayer) ? true : undefined),
        textureInverted: effectiveTextureInverted,
        /* 【第224轮】往返场景用源里存下的 textureScale，不再按「笔刷尺寸/纹理宽」重算，

           否则 11px 的小笔刷把 512 纹理缩到 0.0215，平铺密到肉眼看就是不出墨。 */

        textureScale: match && match.custom && !brush._nativeTexFromBru ? match.scale : brush.textureScale,
        /* 【第224轮】往返场景的 textureBrightness/Contrast 是**绝对值**（源里读出来就是 51/100），

           不能再按「中性值 + 偏移」算一遍 —— 51+51 clamp 成 100、100+100 成 200，纹理会过曝变白，

           实测「还行」就是这样变得看不出墨。 */

        /* 【第366轮 Phase 2】纹理亮度 f35 与对比度 f33 补偿归口至 core/model-hsjpro.js。 */
        textureBrightness: hsjModel.compensateTextureBrightness(brush, match, mappedGrainTone, hasAbsent(brush, 35)),
        textureContrast: hsjModel.compensateTextureContrast(brush, match, mappedGrainTone, hasAbsent(brush, 33)),
        textureDepth: effectiveTextureDepth,
        grainDepthJitter: !subLayerBrush && (nativeGrainJitter || (brush.grainDepthJitter > 0 && (texMatchId || texAssetId)))
          ? brush.grainDepthJitter : undefined,
        taperOn: dormantPencilTaper ? false : (abrFade ? true : brush.taperOn),
        _bruMappedTaperStart: abrFade ? 0 : (usePenTaper ? 8 * pencil.pencilTaperStartLength : bruTaperLength(brush, true)),
        _bruMappedTaperEnd: abrFade ? 8 * abrFade.end : (usePenTaper ? 8 * pencil.pencilTaperEndLength : bruTaperLength(brush, false)),
        /* 【第232轮】源 BRU 显式带 f77/f78 的标记必须传下去：bru.js 的写侧靠它决定
           「锥度开关关着也要把尺寸/透明度写出来」。少了这个键，轻舟「色块平铺」f77=0.36 往返成 1。 */
        _bruTaperFields: brush._bruTaperFields === true || !!dormantPencilTaper,
        /* 【第232轮·field-matrix】字段存在性旗标与原值：写侧「源有字段就写」靠它们
           （f59/f77/f78/f87/f104/f109——源里出现过的字段不再因开关关闭而消失）。 */
        _bruScatterCountField: brush._bruScatterCountField === true,
        _bruSmudgeAmountField: brush._bruSmudgeAmountField === true || nativeProcreateMixLow || mix.cspPaint === true || mix.pcPaint === true,
        _bruWetStrengthField: brush._bruWetStrengthField === true ||
          (procreateWetEdgeSuppressed && Number.isFinite(brush.wetEdgesAmount)),
        _bruWetDepthField: brush._bruWetDepthField === true,
        _bruF109: brush._bruF109,
        _bruF87Raw: brush._bruF87Raw,
        _bruF31Field: brush._bruF31Field === true,
        _bruHollowAlpha: brush._bruHollowAlpha,
        _bruF135: keepMaxRatio ? brush._bruF135 : undefined,
        _bruF136: keepSizeRatio ? brush._bruF136 : undefined,
        taperSize: abrFade ? abrFade.size : (usePenTaper ? pencil.pencilTaperSize : brush.taperSize),
        taperOpacity: abrFade ? abrFade.opacity : (usePenTaper ? pencil.pencilTaperOpacity : brush.taperOpacity),
        /* 【第355轮实机对照】画世界湿边 f100=1 在固定画布颗粒层(#07/#13/#16)、高散布粒子(#33/#34) 及
           Procreate 轻湿边(<0.6, 受 f101 反向压黑)下会产生硬黑边/整条变黑；强湿边(>=0.6)非颗粒非散步笔保留湿边，
           且 f129 默认置 0（wetEdgesDepth=1）对齐画世界软水彩。BRU 源与 _bruExtra 往返完全不动。 */
        wetEdgesOn: procreateWetEdgeSuppressed ? false : brush.wetEdgesOn,
        _bruNativeWetOmission: brush.source === 'bru' && brush._rawMeta?.length && brush._rawState?.wetEdgesOn === true
          ? { strength: brush._bruWetStrengthField === false, depth: brush._bruWetDepthField === false } : undefined,
        wetEdgesAmount: brush.wetEdgesAmount,
        wetEdgesDepth: (brush.source === 'procreate' && !brush._bruExtra && brush.wetEdgesDepth === undefined)
          ? 1 : brush.wetEdgesDepth,
        hollowPct: brush.hollowPct,
        antialiasLevel: brush.antialiasLevel,
        borderOn: bruBorder.on,
        borderBlend: bruBorder.blend,
        borderBrightness: bruBorder.brightness,
        borderStrength: bruBorder.strength,
        renderCount: brush.renderCount,
        speedPressure: !!brush.speedPressure,
        // #37 & 【第352轮真机实证】：画世界 mixColOpen=1 且无 mixColLen 时在纯白画布上 0 墨且禁用锥度/防抖；
        // 仅 Procreate 重度混色(dynamicsMix>=0.5)才自动开混色模式，轻湿混(<0.5)保持普通绘图笔正常出墨。
        smudgeOn: mix.on,
        smudgeAmount: (!mix.on && nativeProcreateMixLow) ? brush.dynamicsMix : mix.amount,
        // R882: zero load drags the existing layer without adding foreground ink.
        bruMixLen: mix.dragOnly ? 0 : mixEdit.len !== undefined ? mixEdit.len : brush.bruMixLen !== undefined ? brush.bruMixLen : (mix.defaults
          ? (brush.dynamicsLoad > 0 ? Math.max(0.1, Math.min(1, brush.dynamicsLoad)) : (brush.wetEdgesAccumulation > 0 ? Math.max(0.1, Math.min(1, brush.wetEdgesAccumulation)) : 0.6))
          : undefined),
        bruMixWater: mixEdit.water !== undefined ? mixEdit.water : brush.bruMixWater !== undefined ? brush.bruMixWater : (mix.defaults
          ? (brush.dynamicsMixSoftening > 0 ? Math.max(0, Math.min(1, brush.dynamicsMixSoftening)) : 0)
          : undefined),
        bruMixLight: brush.bruMixLight !== undefined ? brush.bruMixLight : (mix.defaults ? 0.5 : undefined),
        bruMixTaper: (function () {
          const pcBlur = brush.source === 'procreate' && Number.isFinite(brush.dynamicsBlur)
            ? Math.max(0, Math.min(1, brush.dynamicsBlur)) : undefined;
          const exBlur = brush._bruExtra && Number.isFinite(brush._bruExtra.procreateBlur)
            ? brush._bruExtra.procreateBlur : undefined;
          if (pcBlur !== undefined && exBlur !== undefined && Math.abs(pcBlur - exBlur) > 1e-6) return pcBlur;
          if (brush.bruMixTaper !== undefined) return brush.bruMixTaper;
          if (pcBlur !== undefined && exBlur === undefined && (brush.dynamicsMix > 0 || pcBlur > 0)) return pcBlur;
          return mix.defaults ? (!mix.dragOnly && (brush.taperOn || brush.pressureSize) ? 0.5 : 0) : undefined;
        })(),
        colorDynamicsOn: brush.colorDynamicsOn === false ? false : ((color ? color.enabled : brush.colorDynamicsOn) || dualColorAmount > 0.001),
        colorPerTip: brush.colorPerTip,
        colorJitterHue: color ? color.hue : brush.colorJitterHue,
        colorJitterSat: color ? color.saturation : brush.colorJitterSat,
        colorJitterVal: color ? color.brightness : brush.colorJitterVal,
        bruColorPressure: activeColorPressure,
        colorJitterFgBg: brush.colorDynamicsOn === false ? 0 : (dualColorAmount > 0.001 ? dualColorAmount : brush.colorJitterFgBg),
        bruUuid: brush.bruUuid,
        bruDualRefUuid: brush.bruDualRefUuid,
        dualSubName: brush.dualSubName,
        bruDualSubBrush: brush.bruDualSubBrush,
        bruDualEnabled: (bakingDual || (brush.source === 'bru' && brush.dualOn === false && !brush.bruDualSubBrush && brush._rawState && brush.bruDualEnabled === brush._rawState.bruDualEnabled)) ? false : brush.bruDualEnabled,
        /* 【第290轮（作者：Claude）】BRU 源的「记录内嵌副笔尖」重转时别丢：f121 走 _rawMeta 原样带过去，
           副笔尖 PNG 却只在 embeddedTips 里（解码后的像素），以前没人写回 → 重转后副笔没有图。
           焦边描边的深色副笔（只有内嵌、包里没有独立副笔条目）重转一次框就没了；楠/轻舟的内嵌副图也一并被丢。
           按像素重编码写回（RGB 原样，BRU 源不走白遮罩）。 */
        embeddedSubPng: subEmbeddedPngFor(brush, customTexture),
        bruLinkTemplate: brush.source === 'bru' ? scaleBruLinkTemplate(brush.bruLinkTemplate, brush.sizePx > 0 ? sizePx / brush.sizePx : 1) : brush.bruLinkTemplate,
        dualBlendMode: brush.dualBlendMode === undefined ? (brush.dualBrush && brush.dualBrush.blend) : brush.dualBlendMode,
        bruDualBlendMode: writtenDualMode,
        /* 【第233轮】审计出的三个「写侧恒用常量」字段：源值必须透到写侧 */
        bruProtoVer: brush.bruProtoVer, hollowColor: brush.hollowColor,
        _bruNativeSpacingFormula: brush.source === 'bru' ? brush._bruNativeSpacingFormula :
          (stamp?.canvasPitch ? 0 : undefined),
        bruLegacyDirection: brush.bruLegacyDirection,
        _bruV7DirectionOff: bruV7DirectionOff(brush),
        oldTexId: brush.oldTexId,
        /* 第291轮 R290-03：改尺寸倍率时 f121 副笔尺寸同比例（见 scaleBruF121InMeta） */
        _rawMeta: opts.fidelity !== false && !opts.forceRebuild ? (brush.source === 'bru' ? scaleBruF121InMeta(brush._rawMeta, brush.sizePx > 0 ? sizePx / brush.sizePx : 1) : brush._rawMeta) : undefined,
        /* 【第232轮】未知字段原样透传（field-matrix D 表）：rebuild/brushset 路径靠它过桥。 */
        _rawUnknown: brush._rawUnknown,
        _rawOriginalName:brush._rawState && brush._rawState.name
      };
      // 仅保留有原始 wire 证据的显式零；用户由非零改成零仍走原生省略约定。
      if (nativeMinOpacity === 0 && brush._rawState.minOpacityRatio === 0) meta._bruKeepZeroSmallAlpha = true;
      const bridged = bridgedPressureEdit(brush, opts);
      const pressureEdit = bridged || nativePressureEdit(brush);
      if (pressureEdit !== undefined) {
        const parts = editedPressureFields(util.concat(brush._rawUnknown || []), pressureEdit);
        if (parts) {
          meta._rawUnknown = parts;
          // The merged block already owns f110..114.
          meta.bruColorPressure = undefined;
        }
      }
      if ((brush.source === 'procreate' || brush.canvasBlendMode !== undefined ||
          (brush.source !== 'bru' && brush.blendMode && brush.blendMode !== 'normal')) &&
          !brush._pcLinkedSecondary) applyProcreateCanvas(brush, meta);
      const embeddedEdit = nativePressureEdit(brush.dualSubBrush);
      editEmbeddedPressure(meta, embeddedEdit === undefined ? opts._linkedPressureEdit : embeddedEdit, brush);
      /* 【第297轮（作者：Lead）】显式改动优先于「源里没有」：用户/调用方改过的字段一律写出去，
         不能因为「源 BRU 本来没有 f29/f35/f80/f115」就把改动吞掉
         （`bru_version_contract_test.js` 的「eye 改参数」用例锁的就是这一条）。
         对比基线取解析时的快照：BRU 源是 `_rawState`，brushset 源是 `_rawNormalized`。 */
      {
        const absentIn = meta._bruAbsentFields;
        if (absentIn && absentIn.length) {
          const base = brush._rawState || brush._rawNormalized || {};
          const EDIT_KEYS = {
            textureInverted: [29], bruShapeInverted: [32], textureContrast: [33], textureBrightness: [35],
            flowPct: [51], minFlowRatio: [51], colorPerTip: [65], smoothingStrength: [80],
            borderBlend: [95], bruRotationMode: [115], bruDualEnabled: [119],
            bruUuid: [120], bruDualRefUuid: [120]
          };
          // A native Procreate edit is already in its reader snapshot. An
          // omitted f29/f32 from the original BRU cannot erase that new value.
          const keep = absentIn.filter(f => !(f === 29 && brush._bruPcTextureInversionEdited) &&
            !(f === 32 && brush._bruPcShapeInversionEdited));
          Object.keys(EDIT_KEYS).forEach(function (k) {
            /* 只在快照里**确实记过这个键**时才判定「改过」：快照缺键说明解析时本来就没这个语义，
               此时 meta 里的 false/0 只是 convert 侧兜底，不能当成用户改动（否则 f32/f51 会被全量补写）。 */
            if (!Object.prototype.hasOwnProperty.call(base, k)) return;
            if (meta[k] === base[k]) return;
            EDIT_KEYS[k].forEach(function (f) {
              const at = keep.indexOf(f);
              if (at >= 0) keep.splice(at, 1);
            });
          });
          meta._bruAbsentFields = keep.length ? keep : undefined;
        }
      }
      if(meta._rawMeta){
        const old=brush._rawState||{},fields=new Set();
        const mapping={name:[3],pkgId:[2],sizePx:[8,9,12,50,135,136],spacingPct:[17],opacity:[13,14],minSizeRatio:[9,50],minOpacityRatio:[14],
          pressure:[36,47,9,50,14],pressureSize:[36],pressureOpacity:[47],bruShapeInverted:[32],flowPct:[25,26,51],minFlowRatio:[26,51],angle:[20],angleJitterDeg:[21],bruRotationMode:[19,115],
          roundness:[22],roundnessJitterPct:[130],minRoundnessRatio:[137],flipXJitter:[126],flipYJitter:[127],hardness:[23],sizeJitterPct:[10],spacingJitterPct:[18],flowJitterPct:[27],countJitterPct:[60],
          /* 【第232轮】保真导出（原生 BRU 改参数再导出）只重写 mapping 里登记过的字段。
             f84 纹理混合模式、f43 速度压感、f16 画笔颜色以前都没登记，改了等于没改。 */
          bruTextureBlendMode:[84],speedPressure:[43],bruColor:[16],bruProtoVer:[37],hollowColor:[82],bruLegacyDirection:[19],bruSquareTip:[41],
          hasTexture:[28,123],texAssetId:[6],bruTexturePerTip:[99],textureInverted:[29],textureOffsetJitter:[30],textureDepth:[123],grainDepthJitter:[125],textureScale:[24],textureBrightness:[35],textureContrast:[33],scatterOn:[56,57,58,59],
          scatterPct:[58],scatterCount:[59],scatterBothAxes:[57],taperOn:[74,77,78],taperSize:[77],taperOpacity:[78],wetEdgesOn:[100,101,129],
          colorDynamicsOn:[61,62,63,64,109,110,111,112,113,114],colorPerTip:[65],
          colorJitterHue:[61,62],colorJitterSat:[61,63],colorJitterVal:[61,64],colorJitterFgBg:[61,109],
          wetEdgesAmount:[101],wetEdgesDepth:[129],borderOn:[92],borderBlend:[95],borderBrightness:[93],borderStrength:[94],renderCount:[97],
          bruUuid:[120],bruDualRefUuid:[119,120,121,122],dualSubName:[121],bruDualEnabled:[119],dualBlendMode:[122],bruDualBlendMode:[122],
          smudgeOn:[103,104,105,106,107,108],smudgeAmount:[104],bruMixLen:[105],bruMixWater:[106],bruMixLight:[107],bruMixTaper:[108],smoothingStrength:[80],hollowPct:[44],antialiasLevel:[96],
          bruFlowSmooth:[67],bruFingerPressurePct:[117],bruFadeInOut:[134],
          bruPressureSizeInfluence:[138],bruPressureFlowInfluence:[139],
          opacityJitterPct:[15],bruRoundnessHoriz:[66],bruTaperEffect:[79],bruPaintCursor:[85],bruHoverCursor:[86],
          bruColorMinPressure:[118],bruOpacitySmooth:[124],bruEngineNew:[128],bruTexRandOffsetPct:[131],
          bruTextureRotationDeg:[132],bruTexSampleCenter:[143],bruTexDragOffsetPct:[144],bruTexRandOffsetPerStroke:[145],
          bruShapeSecondaryColor:[155],bruRibbon:[156],
          bruTiltOn:[157],bruTiltAngleDeg:[158],bruTiltOpacity:[159],bruTiltGradation:[160],bruTiltSpread:[161],bruTiltSize:[162]};
        Object.keys(mapping).forEach(k=>{if(meta[k]!==old[k])mapping[k].forEach(f=>fields.add(f));});
        if (JSON.stringify(meta.bruPressureCurve || null) !== JSON.stringify(brush._rawBruPressureCurve || null)) {
          if (meta.bruPressureCurve || brush.bruPressureCurve !== undefined) fields.add(163);
        }
        if (nativeInk.bruSmallFlow && meta.bruSmallFlow !== old.bruSmallFlow) fields.add(26);
        if (pressureEdit !== undefined) {
          for (let f = 110; f <= 114; f++) fields.add(f);
        }
        if (Number.isFinite(meta._bruMappedTaperStart) && meta._bruMappedTaperStart !== old.taperStartLength) fields.add(75);
        if (Number.isFinite(meta._bruMappedTaperEnd) && meta._bruMappedTaperEnd !== old.taperEndLength) fields.add(76);
        if (brush.maxSizePx !== old.maxSizePx) [12, 135, 136].forEach(f => fields.add(f));
        if(meta.texId!==brush.oldTexId)fields.add(7);
        if (nativeMainBitmap) fields.add(31);
        if(brush.bruDualSubBrush)fields.add(121);
        meta._rawPatchFields=Array.from(fields);
      }
      const bytes = bru.writeBrush(Object.assign({ png: pngBytes }, meta), opts);
      const warnings = abrTransferWarnings([brush], 'bru', opts).concat(kritaFlowWarnings([brush], 'bru', opts));
      if (mix.cspPaint) warnings.push(CSP_PAINT_MIX_WARNING);
      if (mix.pcPaint) warnings.push(PC_PAINT_MIX_WARNING);
      if (subLayerBrush && texMatchId) warnings.push(SUB_PAPER_WARNING);
      if (brush.source === 'procreate' && brush._bruExtra && brush._bruTexParams &&
          !opts.noTextureBake && opts.grainBake !== false && !textureBaked &&
          (dormant?.unresolved || (!meta.hasTexture && !meta.texAssetId)) && !brush._rawBruTexture && !brush._grainRgba &&
          (brush._bruTexParams.texId || brush._bruFieldSet?.includes(28))) warnings.push(MISSING_BRU_MATERIAL);
      if (kritaStaticSubtract) warnings.push(convertReportMod.KRITA_BRU_SUBTRACT_WARNING);
      // 只用于对照报告；不是 BRU 格式字段。
      if (dualBakeProtected) meta.dualBakeProtected = true;
      if (dualBakeProtected && brush.source === 'abr') {
        // The UI consumes this outcome before showing its static-bake message.
        meta.bruStaticDualOutcome = {route:'main', reason:'护墨回退', guardApplied:true};
      }
      if (explicitStaticBridge) {
        if (missingStaticTip) meta.bruStaticDualOutcome = {route:'main', reason:'缺少副笔图像', missingTip:true};
        else if (dualBakeProtected) meta.bruStaticDualOutcome = {route:'main', reason:'护墨回退', guardApplied:true};
        else if (bake.applied) meta.bruStaticDualOutcome = {route:'bake', reason:'已选择静态合成'};
        else meta.bruStaticDualOutcome = {route:'main', reason:'副笔无法安全合成'};
      }
      return { bytes, pngBytes, meta, tipW: w, tipH: h, textureBaked, density: densityInfo, warnings };
    }

    return { makeBru, bruPredictBakeProtection, bruBuiltinMainRef, nativeBruMainBitmapRequested };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportBru: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
