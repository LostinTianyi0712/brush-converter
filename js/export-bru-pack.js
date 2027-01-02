/* BrushConv 画世界 Pro 双笔拆对、分组与整包导出 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, png, hsjModel, procreate, bru, rawBrushUnchanged, sanitizeName,
      packDisplayName, genUuid, grainLayerWillApply, grainStaysInTip, rawVarintField,
      pressureKeys, nativePressureEdit,
      nativeBruSubInkSource, bruAbsentFields, CSP_PAINT_MIX_WARNING, PC_PAINT_MIX_WARNING,
      MISSING_BRU_MATERIAL, SUB_PAPER_WARNING, yieldTick, abortError, convertReportMod,
      abrTransferWarnings, kritaFlowWarnings, makeBru, bruPredictBakeProtection, bruBuiltinMainRef,
      nativeBruMainBitmapRequested
    } = deps;

    /* 【第275轮】非 BRU 源的双笔刷**默认**要拆成「主笔 + 辅助条目」，不再等用户选写法。
       理由：Procreate/PS 的副笔语义是「与主笔混合」，画世界的双笔是「两支各落一次」；
       第181轮真机实测过把非 BRU 副笔直接内嵌会**重影**。而「拆成主笔+辅助条目」是画世界
       自己的原生双笔结构（主笔 f119=1 + f121 指向副笔），不会重影，且副笔参数可单独调。
       所以：BRU 原生双笔 → 仍走内嵌（真原生）；非 BRU 双笔 → 默认走 pair。 */
    function dualNeedsPair(brush, opts) {
      brush = procreate.resolveSecondaryEdits(brush);
      if (!brush || !brush.dualOn || !brush.dualTip) return false;
      if (brush.source === 'bru' || brush._nativeDualFromBru) return false;
      const d = brush.dualTip;
      if (!(d.rgba || d.data)) return false;
      /* 【第293轮 R293-01（WorkBuddy 真机）】颗粒要写成独立纹理层的笔刷**不能拆双笔**：
         拆出来的辅助条目是一支不透明、无纹理的实心尖，混合模式「叠加」，会把主笔的颗粒整片压平
         （同一支笔：拆 = grain 0.0232，不拆（副笔烘进笔尖）= 0.0622，与源缩略图 0.0632 基本重合；
         把「双重笔刷」一关立刻回到 0.0625 —— 压平颗粒的就是辅助笔本身）。
         【第420轮（作者：Antigravity）】但若 Procreate 副笔本身是**离散高散布外围云团**（sub.spacing>=15 且 scatter>=25，非 Overlay 遮罩）
         或**减色/排除星点挖空**（dualBlend=7/9，如 🌗潺潺 亮/暗色背景用、✨神奇涂抹），将其静烘进主笔尖会彻底抹掉所有离散星点与外围蕾丝；
         此类离散副笔不会压平主笔纹理，必须保持双笔关联对。 */
      if (!grainLayerWillApply(brush, opts)) {
        /* 【第436轮（作者：Lead）】不预测独立颗粒层时还要看一种例外：`fromSubGrain`（副笔固定画布颗粒
           走独立层、主笔移动颗粒烘进笔尖）—— 这类笔刷的主笔侧颗粒必须留在笔尖里，拆对会得到一个
           不透明无纹理的实心副笔尖，把主笔颗粒整片压平（第293轮 R293-01 同类）；真机实测拆对后
           ✨流光纱2 band −2.1% → +45.2%、✨辉石岩 +1.2% → +60.9%，明确更差。 */
        if (grainStaysInTip(brush, opts)) return false;
        return true;
      }
      const sub = brush.dualSubBrush;
      if (brush.source === 'procreate' && !brush._bruExtra && sub && sub._params) {
        const db = Number(brush.procreateDualBlendMode);
        if (db === 7 || db === 9) return true;
        if (db !== 11 && Number(sub.spacingPct || 0) >= 15 && Number(sub.scatterPct || 0) >= 25) return true;
      }
      return false;
    }

    function abrMaskPairUnchanged(b, d, tip) {
      return typeof tip.data.some === 'function' && typeof b.tip.data.some === 'function' &&
        tip.data.some(Boolean) && b.tip.data.some(Boolean) &&
        b._rawDualState === util.brushFingerprint({dualBrush:d, dualOn:b.dualOn, dualBlendMode:b.dualBlendMode}) &&
        b._rawTipState === util.brushFingerprint({tip:b.tip}) &&
        b._rawDualTipState === util.brushFingerprint({tip:b.dualTip});
    }

    // 居中的硬圆可以包住主笔尖的整张图。逐印相乘不会裁掉任何像素，
    // 但散布到圆外的主笔仍应被遮住。保持副笔独立，沿用已标定的数量与散布。
    function abrScatteredInsideDisk(b, d, tip) {
      const disk = b._abrComputedDual, raw = b._rawNormalized;
      if (!raw || !disk?.interpolate || disk.hardness !== 1 || d.hardness !== 1 ||
          b.hasTexture || b._abrComputedMain || b._nativeDualFromBru || b.dualBlendMode !== 'Mltp' || d.blend !== 'Mltp' ||
          d.flip || d.flipX || d.flipY || !d.useScatter || d.count !== 1 || d.countJitterPct || d.scatterPct ||
          d._abrScatterControl || !(d.spacing > 0 && d.spacing <= 100) ||
          !b.scatterOn || b.dynamicsControlScatter || !b.scatterBothAxes || b.countJitterPct ||
          !(Number.isInteger(b.scatterCount) && b.scatterCount > 1 && b.scatterCount <= 16) ||
          !(b.sizePx > 0 && d.diameter >= Math.SQRT2 * b.sizePx &&
            b.scatterPct * b.sizePx > 100 * d.diameter && b.scatterPct <= 1000) ||
          b.tip?.bpp !== 1 || !b.tip.data?.length || b.tip.data.length !== b.tip.w * b.tip.h) return false;
      return ['sizePx','spacingPct','dualSizeRatio','scatterOn','scatterPct','scatterBothAxes','scatterCount',
        'dynamicsControlScatter','dynamicsControlCount','countJitterPct','hasTexture'].every(k => raw[k] === b[k]) &&
        abrMaskPairUnchanged(b, d, tip);
    }

    // 单枚颜色加深遮罩也沿自己的轨迹落印。静态叠成一张会丢失点距和散布。
    // 仅自动处理原生双采样、固定半径以及能按实图近似的两种 PAT。保留手改和显式策略。
    function abrScatteredBurn(b, opts) {
      opts = opts || {};
      if (b.source !== 'abr' || !b._rawPreset || b.dualBlendMode !== 'CBrn' || !b.hasTexture || !b.dualOn ||
          b.dualSubBrush || b._nativeDualFromBru || b.bruDualRefUuid || b.bruDualEnabled === false || opts.fidelity === false ||
          opts.dualPair === false || opts.bruStaticForeignDual || opts.bakeDualBlendLegacy) return false;
      const d = b.dualBrush, tip = b.dualTip, pat = b._patternPixels, raw = b._rawNormalized;
      if (!d?.enabled || !d._abrNativeSampledDiameter || d.blend !== 'CBrn' || !raw || !b._abrNativeTextureMode ||
          !tip || tip.bpp !== 1 || !tip.data?.length || tip.data.length !== tip.w * tip.h || d.angle || d.roundness !== 100 ||
          (d.scatterSpacing !== undefined && d.scatterSpacing !== d.spacing) ||
          opts.noTextureBake || opts.grainBake === false || opts.grainMode !== undefined ||
          opts.textureDepth !== undefined || opts.texAssetId || b.texAssetId ||
          (opts.bruTexAsset && opts.bruTexAsset !== 'off') || b.bruTextureBlendMode !== undefined ||
          !d.useScatter || d.count !== 1 || d.countJitterPct || d._abrScatterControl ||
          !(d.scatterPct > 0 && d.scatterPct <= 1000 && d.diameter >= 1 && d.diameter < b.sizePx && d.spacing > 0) ||
          d.flip || d.flipX || d.flipY || b.scatterOn || b.grainDepthJitter || b.textureRotation || b.grainRotationFollow ||
          b.tip?.bpp !== 1 || !b.tip.data?.length || b.tip.data.length !== b.tip.w * b.tip.h ||
          pat?.mode !== 1 || b._patternDepth !== 8 ||
          !pat.data?.length || pat.data.length !== pat.w * pat.h || pat.data !== b._patternRecord?.planes?.gray ||
          !(b.textureScale >= 0.01 && b.textureScale <= 10 && b.textureDepth > 0 && b.textureDepth <= 1)) return false;
      const overlay = b.textureBlendMode === 'Ovrl' && b.abrTextureCoverage === false &&
        !b.textureBrightness && !b.textureContrast && (!b.dynamicsControlTextureDepth || b.dynamicsControlTextureDepth === 2);
      const subtract = b.textureBlendMode === 'Sbtr' && b.abrTextureCoverage === true &&
        !b.dynamicsControlTextureDepth && Math.abs(b.textureBrightness ?? 0) <= 100 &&
        Math.abs(b.textureContrast ?? 0) <= 100;
      if (!overlay && !subtract) return false;
      if (['sizePx','dualSizeRatio','flowPct','spacingPct','minSizeRatio','pressureSize','hasTexture','textureScale',
           'textureBlendMode','textureDepth','textureInverted','textureBrightness','textureContrast',
           'abrTextureCoverage','dynamicsControlTextureDepth','grainDepthMinimum','grainDepthJitter',
           'textureId'].some(k => raw[k] !== b[k])) return false;
      return abrMaskPairUnchanged(b, d, tip);
    }

    // HSJ 3.5.0 applies an independent mask over a primary which already
    // contains the paper. In these dense sampled pairs this cuts coverage
    // twice. Keep single-tip bakes, edited dynamics and other PATs separate.
    function abrPairedPaper(b, opts = {}) {
      const d = b.dualBrush;
      if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b._rawNormalized ||
          !b._abrNativeTextureMode || !b.hasTexture || b._patternDepth !== 8 ||
          !b._patternPixels?.data?.length || b._patternPixels.data !== b._patternRecord?.planes?.gray ||
          !b.dualOn || !d?.enabled || !d._abrNativeSampledDiameter || b.dualSubBrush ||
          b.scatterOn || b.wetEdgesOn || !(b.spacingPct > 0 && b.spacingPct <= 10) ||
          !(b.textureDepth >= .75 && b.textureDepth <= 1) ||
          opts.fidelity === false || opts.textureDepth !== undefined ||
          opts.noTextureBake || opts.grainBake === false || opts.bakeDualBlendLegacy ||
          opts.bruStaticForeignDual || opts.referenceFrame === 'legacy' ||
          (opts.scatterScale !== undefined && opts.scatterScale !== 1)) return false;
      const fixed = b.abrTextureCoverage === false && b.dynamicsControlFlow === 2 &&
        b.dynamicsControlOpacity === 2 && (
          (b.textureBlendMode === 'hardMix' && d.blend === 'Ovrl' && b.pressureSize && b.grainDepthMinimum === 1) ||
          (b.textureBlendMode === 'linearBurn' && d.blend === 'CBrn' && b.buildUp && d.count > 1));
      const perTip = b.abrTextureCoverage === true && (
        (b.textureBlendMode === 'CBrn' && d.blend === 'Mltp' && b.textureInverted && b.grainDepthJitter > 0) ||
        (b.textureBlendMode === 'Sbtr' && d.blend === 'CBrn' && b.buildUp && b.flowPct > 0 && b.flowPct < 1));
      return (fixed || perTip) && rawBrushUnchanged({...b,name:b._rawNormalized.name}, opts);
    }

    // The paired calibrations tested at reduced diameters allow the
    // common export scale, while still rejecting all other overrides.
    function abrPairUnchanged(b, opts, allowReduction) {
      const k = opts.sizeScale;
      const reduced = allowReduction && Number.isFinite(k) && k > 0 && k < 1;
      return rawBrushUnchanged({...b,name:b._rawNormalized.name}, reduced ? {...opts,sizeScale:1} : opts);
    }

    // Linked masks in HSJ 3.5.0 accumulate separately from the primary.
    // R889 compares both ink and width against PS 27.2 at the original
    // diameter. Do not carry the calibration over to edited or baked pairs.
    function abrLinkedInk(b, main, mask, opts = {}) {
      const d = b.dualBrush;
      if (b.sourceFormat === 'tpl' || !b._rawNormalized || !b._rawPreset ||
          !b._abrSampledMainInterpolate || !b._abrNativeTextureMode || !b.hasTexture ||
          !b.dualOn || !d?.enabled || b.dualBlendMode !== d.blend || !d.useScatter ||
          d.countJitterPct || b.dualSubBrush || b.bruDualEnabled === false ||
          b.bruDualRefUuid || b._nativeDualFromBru || !b.pressureSize ||
          !b.tip?.data?.length || b.tip.bpp !== 1 || b.tip.data.length !== b.tip.w * b.tip.h ||
          !b.dualTip?.data?.length || b.dualTip.bpp !== (b.wetEdgesOn ? 2 : 1) || b._patternPixels?.mode !== 1 ||
          !b._patternPixels.data?.length || b._patternPixels.data !== b._patternRecord?.planes?.gray ||
          opts.dualPair === false || opts.noTextureBake || opts.grainBake === false || opts.bakeDualBlendLegacy ||
          opts.bruStaticForeignDual || opts.referenceFrame === 'legacy' || opts.bruDensity === 'auto' ||
          opts.pressureMode === 'off' || opts.pressureMode === 'on' ||
          opts.texAssetId || (opts.bruTexAsset && opts.bruTexAsset !== 'off') ||
          (opts.scatterScale !== undefined && opts.scatterScale !== 1)) return;

      if (b.wetEdgesOn) {
        // R890: a small, repeated Color Burn mask bounds the PS watercolor
        // stroke. HSJ still paints the full scattered primary outside it.
        // Constrain that primary while keeping each independently editable
        // helper, both nominal sizes, the tilt response and both pitches.
        const ratio = d.diameter / b.sizePx;
        if (b._patternDepth !== 16 || !b._abrSampledDualInterpolate ||
            d.blend !== 'CBrn' || !d._abrNativeSampledDiameter || d.roundness !== 100 ||
            !(d.count > 1 && d.count === mask.scatterCount && d.bothAxes && !d.scatterPct) ||
            !(d.spacing >= 20 && d.spacing <= 30 && ratio >= .3 && ratio <= .4) ||
            !b.buildUp || b.textureBlendMode !== 'Mltp' || b.abrTextureCoverage || b.textureInverted ||
            !(b.textureDepth > 0 && b.textureDepth <= .5 && b.spacingPct > 0 && b.spacingPct <= 1) ||
            !b.scatterOn || b.scatterBothAxes || b.scatterCount !== 1 || !(b.scatterPct > 0 && b.scatterPct <= 25) ||
            b.dynamicsControlAngle !== 3 || b.dynamicsControlRoundness || b.roundnessJitterPct !== 100 ||
            !(b.roundness >= 100 * ratio && b.roundness <= 50 && b.flowJitterPct > 0 && b.flowJitterPct <= 100) ||
            (b.opacity !== undefined && b.opacity !== 1) ||
            !rawBrushUnchanged({...b,name:b._rawNormalized.name}, opts)) return;
        main.roundness = 50 * ratio;
        main.scatterPct = b.scatterPct * ratio;
        // With closely spaced impressions flow saturates. Use the mean
        // of the tool's flow jitter as the stroke opacity ceiling.
        main.opacity = 1 - b.flowJitterPct / 200;
        return;
      }

      // A scattered pair can magnify the dodge response twice. Keep both
      // counts and both scatter controls, limit only the helper's ink.
      const scatteredDodge = d.blend === 'CDdg' && d._abrNativeSampledDiameter &&
        b.scatterOn && b.scatterCount === 2 && d.count === 2 && b.scatterPct >= 100 &&
        d.scatterPct >= 100 && d.spacing >= 50 && b.sizeJitterPct === 100 &&
        b.textureBlendMode === 'linearHeight' && b.abrTextureCoverage && b.textureDepth <= .25;
      if (d.count !== 1 && !scatteredDodge) return;
      const follows = b.dynamicsControlAngle === 6 && !b.scatterOn;
      const dodge = follows && d.blend === 'CDdg' && d._abrNativeSampledDiameter &&
        b.textureBlendMode === 'linearBurn' && !b.abrTextureCoverage && b.textureInverted &&
        b.spacingPct <= 5 && d.spacing > 0 && d.spacing <= 1 && !d.scatterPct &&
        d.diameter < b.sizePx / 4 && d.roundness <= 50 && b.roundness <= 50 &&
        b.flowJitterPct > 0 && b.opacityJitterPct > 0 && !b.tip.data.some(a => a >= 128);
      const softBurn = follows && d.blend === 'CBrn' && b._abrComputedDual?.interpolate &&
        b._abrComputedDual.hardness === 0 && d.roundness === 100 && d.diameter <= b.sizePx &&
        d.diameter >= .75 * b.sizePx && d.spacing >= 25 && d.spacing <= 50 && d.scatterPct > 0 &&
        b.textureBlendMode === 'Ovrl' && b.abrTextureCoverage && b.textureInverted &&
        b.textureDepth === 1 && b.tip.w < b.tip.h && b.spacingPct <= 10;
      const spray = main._abrBurnSubUuid && main._abrPaperSubUuid && b.textureBlendMode === 'Sbtr' &&
        b.buildUp && b.abrTextureCoverage && b.flowPct > 0 && b.flowPct < 1 &&
        mask.flowPct === b.flowPct && d.spacing >= 5 && d.spacing <= 15;
      const paper = follows && main._abrPaperSubUuid && d.blend === 'Ovrl' &&
        b.textureBlendMode === 'hardMix' && d.diameter < b.sizePx / 2 && !d.scatterPct;
      const wide = b.scatterOn && b.scatterCount === 1 && b.scatterPct <= 10 && !b.dynamicsControlAngle &&
        d._abrNativeSampledDiameter && d.blend === 'Ovrl' && b.textureBlendMode === 'Ovrl' &&
        !b.abrTextureCoverage && b.textureInverted && b.spacingPct >= 75 && b.tip.w > 3 * b.tip.h &&
        b.tip.w === b.dualTip.w && b.tip.h === b.dualTip.h && d.diameter > b.sizePx &&
        (b.tip.data === b.dualTip.data || util.md5(b.tip.data) === util.md5(b.dualTip.data));
      const thinDodge = dodge && b.dynamicsControlRoundness === 2 && b.roundnessJitterPct === 100 &&
        b.minRoundnessRatio === b.roundness / 100;
      if (!(scatteredDodge || dodge || softBurn || spray || paper || wide) ||
          !abrPairUnchanged(b, opts, thinDodge)) return;

      if (dodge || scatteredDodge) {
        // A dense Color Dodge mask saturates even a faint primary.
        mask.flowPct = scatteredDodge ? .25 : .05;
        if (thinDodge) {
          // R890: reducing flow alone leaves a 32 px halo around a 12 px
          // line. Suppress the faint tail before baking the paper, then
          // restore the centre with the independent mask flow.
          const src = b.tip.data;
          let peak = 0;
          for (let i = 0; i < src.length; i++) if (src[i] > peak) peak = src[i];
          const floor = Math.round(peak / 5);
          if (floor > 0) {
            const data = new Uint8Array(src.length);
            for (let i = 0; i < data.length; i++) data[i] = Math.max(0, src[i] - floor);
            main.tip = {...b.tip,data};
            mask.flowPct = .15;
          }
        }
      } else if (spray) {
        // The toolbar flow already limits the whole spray. Applying it
        // again to the mask opens holes in the centre of the stroke.
        mask.flowPct = 1;
        mask.spacingPct = 3;
      } else {
        // A soft round Color Burn mask removes most of each stamp. It
        // needs a continuous track and more buildup than sampled overlays.
        // Compose coverage before the paper bake, preserving empty pixels.
        const deposits = softBurn ? 10 : 3;
        const lut = new Uint8Array(256);
        for (let i = 0; i < lut.length; i++)
          lut[i] = Math.round(255 * (1 - (1 - i / 255) ** deposits));
        const data = new Uint8Array(b.tip.data.length);
        for (let i = 0; i < data.length; i++) data[i] = lut[b.tip.data[i]];
        main.tip = {...b.tip,data};
        if (softBurn) mask.spacingPct = 1;
        // The same wide shape gates the baked paper a second time.
        if (wide) main.textureDepth = b.textureDepth / 4;
      }
    }

    // R891, PS 27.2 and HSJ 3.5. The effective scattered band can be set
    // by the short edge of a wide stamp or by a smaller linked burn mask.
    // Both relationships survive uniform scaling of the two diameters.
    function abrLinkedScatter(b, main, mask, opts = {}) {
      const d = b.dualBrush, t = b.tip, s = b.dualTip;
      if (!b._rawNormalized || !b._rawPreset || b.sourceFormat === 'tpl' || b._bruExtra ||
          !b._abrSampledMainInterpolate || !b._abrSampledDualInterpolate ||
          !d?.enabled || !d._abrNativeSampledDiameter || !b.dualOn || b.dualSubBrush ||
          b.bruDualEnabled === false || b.bruDualRefUuid || b.dualBlendMode !== d.blend ||
          !d.useScatter || d.countJitterPct || b.dynamicsControlScatter ||
          b.wetEdgesOn || d.roundness !== 100 ||
          t?.bpp !== 1 || s?.bpp !== 1 || !(t.w > 0 && t.h > 0 && s.w > 0 && s.h > 0) ||
          opts.dualPair === false || opts.bruStaticForeignDual || opts.bakeDualBlendLegacy ||
          opts.referenceFrame === 'legacy' || opts.bruDensity === 'auto' ||
          opts.pressureMode === 'on' || opts.pressureMode === 'off' ||
          (opts.scatterScale !== undefined && opts.scatterScale !== 1)) return;
      const ratio = d.diameter / b.sizePx;
      // R892. With only the secondary scattering, the flattened rotating
      // Burn pair spread well beyond its mask (90 vs 51 px). The opposite
      // happened on the long Height primary (71 vs 87 px). Keep the two
      // diameters proportional. Steady flat stamps use their own geometry.
      if (!b.scatterOn && b.hasTexture && b._abrNativeTextureMode && b.pressureOpacity &&
          d.count === 1 && b.scatterCount === 1 && d.scatterPct > 0 &&
          !opts.noTextureBake && opts.grainBake !== false && !opts.texAssetId &&
          (!opts.bruTexAsset || opts.bruTexAsset === 'off')) {
        const flatBurn = d.blend === 'CBrn' && d.bothAxes && d.scatterPct < 50 &&
          !b.pressureSize && b.dynamicsControlAngle === 6 && b.angleJitterDeg >= 30 &&
          b.roundness >= 35 && b.roundness < 50 && t.w > t.h && s.h > s.w &&
          b.textureBlendMode === 'Ovrl' && b.textureDepth > .75 && ratio > .2 && ratio < .35;
        const height = d.blend === 'linearHeight' && !d.bothAxes && d.scatterPct >= 300 &&
          b.pressureSize && b.dynamicsControlAngle === 5 && b.roundness === 100 &&
          t.w >= 4*t.h && b.textureBlendMode === 'Hght' && b.textureDepth > 0 &&
          b.textureDepth <= .15 && ratio > .3 && ratio < .5;
        // The same tip on dark, strongly modulated paper already carries
        // enough ink. Increasing its diameter overshot PS by 32%.
        if (height) {
          const paper = b._patternPixels;
          if (paper?.mode !== 1 || !paper.data?.length || paper.data.length !== paper.w * paper.h) return;
          let sum = 0;
          for (const value of paper.data) sum += value;
          if (sum < 102 * paper.data.length) return;
        }
        if ((flatBurn || height) && abrPairUnchanged(b, opts, true)) {
          const scale = flatBurn ? .6 : 1.25;
          if (Math.max(main.sizePx, mask.sizePx) * scale > 5000) return;
          main.sizePx *= scale;
          mask.sizePx *= scale;
        }
        return;
      }
      if (!b.pressureSize || b.roundness !== 100) return;
      // The two scattered layers leave gaps between leaf clusters.
      // Restore the band and shorten only the primary's projected pitch.
      if (d.count !== 1 || b.scatterCount !== 1) {
        if (d.count === 2 && b.scatterCount === 2 && d.blend === 'Mltp' &&
            b.scatterOn && b.scatterBothAxes && !d.bothAxes && !b.hasTexture &&
            b.dynamicsControlAngle === 6 && b.countJitterPct > 0 &&
            b.scatterPct >= 200 && d.scatterPct > 0 && d.spacing <= 5 &&
            t.w > 1.5*t.h && s.h >= s.w && ratio > .5 && ratio < 1 &&
            Math.max(main.sizePx, mask.sizePx) * 1.125 <= 5000 && abrPairUnchanged(b,opts,true)) {
          main.scatterPct *= t.h/t.w;
          main.sizePx *= 1.125;
          mask.sizePx *= 1.125;
          main.spacingPct *= .75 * t.h/t.w;
        }
        return;
      }
      const primaryOnly = !b.hasTexture && b.scatterOn && !d.scatterPct && !d.bothAxes;
      const wideMix = primaryOnly && d.blend === 'hardMix' && t.w > t.h && s.w > s.h && b.scatterBothAxes &&
        b.dynamicsControlAngle === 6 && b.scatterPct >= 100 && !b.sizeJitterPct &&
        ratio > 1 && ratio <= 1.5 && d.spacing >= 2 * b.spacingPct;
      const narrowBurn = primaryOnly && d.blend === 'CBrn' && t.w < t.h && s.w < s.h && !b.scatterBothAxes &&
        !b.dynamicsControlAngle && b.scatterPct > 0 && b.sizeJitterPct > 0 && b.angleJitterDeg > 0 &&
        ratio >= .5 && ratio < 1 && d.spacing === b.spacingPct;
      const charcoal = d.blend === 'Ovrl' && !b.hasTexture && !b.scatterOn && !d.bothAxes &&
        d.scatterPct > 0 && d.spacing === b.spacingPct && ratio > .25 && ratio < .5 &&
        b.dynamicsControlAngle === 6 && !b.angleJitterDeg && t.w > 2 * t.h && s.w > s.h;
      const sharedMultiply = d.blend === 'Mltp' && b.hasTexture && b.textureBlendMode === 'CBrn' &&
        b.textureDepth > 0 && b.textureDepth <= .25 && !opts.noTextureBake && opts.grainBake !== false &&
        !opts.texAssetId && (!opts.bruTexAsset || opts.bruTexAsset === 'off') &&
        b.scatterOn && b.scatterPct > 0 && !b.scatterBothAxes && d.bothAxes && !d.scatterPct &&
        d.spacing === b.spacingPct && ratio > 1 && ratio <= 1.5 && !b.dynamicsControlAngle &&
        t.w > t.h && t.w === s.w && t.h === s.h &&
        (t.data === s.data || util.md5(t.data) === util.md5(s.data));
      if (!(wideMix || narrowBurn || charcoal || sharedMultiply) || !abrPairUnchanged(b, opts, true)) return;
      if (narrowBurn) {
        // Halving scatter alone left W95 at 120 px (PS 91). Compress
        // the paired footprint and fill the centre on the primary only.
        main.scatterPct *= ratio;
        main.sizePx *= .7;
        mask.sizePx *= .7;
        main.spacingPct *= .55;
        return;
      }
      // Width and density diverge. Keep the mask ratio for both the small
      // Overlay helper and the repeated Multiply shape. In the latter case
      // increasing only the helper still painted less than half the band.
      const scale = sharedMultiply ? 2 : charcoal ? 1.25 : 1;
      if (Math.max(main.sizePx, mask.sizePx) * scale > 5000) return;
      main.sizePx *= scale;
      mask.sizePx *= scale;
      if (!charcoal) main.scatterPct *= t.h / t.w;
      // The large Hard Mix mask retains its own pitch. A tighter band
      // on the primary reduced excess width without thinning the centre.
      if (wideMix) main.scatterPct *= .75;
      // Explicit pitch replaces the automatic short-edge projection.
      main.spacingPct *= .5 * t.h / t.w;
    }

    // R891. A tall directional hatch under a larger scattered Multiply
    // mask painted at ~2/3 of the PS width in HSJ. The tested main size
    // recovers the band. Halve its nominal advance to fill the gaps in
    // the mask, leaving the secondary's geometry and dynamics untouched.
    function abrPortraitPair(b, main, opts = {}) {
      const d = b.dualBrush;
      if (b.sourceFormat === 'tpl' || !b._rawNormalized || !b._rawPreset ||
          !b._abrSampledMainInterpolate || !b._abrSampledDualInterpolate ||
          b._bruExtra || !b.dualOn || b.dualSubBrush || !d?.enabled ||
          b.dualBlendMode !== 'Mltp' || d.blend !== 'Mltp' || !d._abrNativeSampledDiameter ||
          !d.useScatter || d.bothAxes || !(d.scatterPct > 0 && d.count > 1) ||
          !(d.diameter >= b.sizePx && d.diameter <= 1.5 * b.sizePx) ||
          !b.scatterBothAxes || !b.scatterOn || !(b.scatterPct > 0 && b.scatterPct <= 10) ||
          b.scatterCount !== 1 || b.sizeJitterPct || b.roundnessJitterPct ||
          !(b.tip?.h >= 3 * b.tip?.w && b.tip.w > 0) || b.angle || b.roundness !== 100 ||
          b.dynamicsControlAngle !== 6 || b.angleJitterDeg > 5 ||
          b.hasTexture || b.wetEdgesOn || !(b.spacingPct >= 5 && b.spacingPct <= 10) ||
          !(b.sizePx > 0 && b.sizePx <= 5000 / Math.SQRT2) ||
          opts.referenceFrame === 'legacy' || opts.scatterScale != null ||
          !rawBrushUnchanged({...b,name:b._rawNormalized.name},opts)) return;
      main.sizePx = b.sizePx * Math.SQRT2;
      main.spacingPct = b.spacingPct / (2 * Math.SQRT2);
    }

    // Preserve independent sampled masks in a single entry for callers
    // requesting fidelity without specifying an application dual strategy.
    // Explicit static, main-only and UI pair choices remain authoritative.
    function autoAbrEmbedded(b, opts) {
      if (b?.source !== 'abr' || opts?.fidelity !== true || !b._rawPreset || (!b.tip && (!b._abrComputedMain || b.hasTexture)) ||
          !b.dualOn || b.dualSubBrush || b.bruDualRefUuid || b.bruDualEnabled === false ||
          opts._compactPrimaries || opts.bruStaticForeignDual || opts.bakeDualBlendLegacy ||
          ['dualPair','dualBake','noDualBake','embedSubTip','forceEmbedSubTip','bruSingleEntry','bruEmbed']
            .some(k => opts[k] !== undefined)) return false;
      const d = b.dualBrush, tip = b.dualTip;
      if (!d?.enabled || !tip || tip.bpp !== 1 ||
          !(tip.w > 0 && tip.h > 0) || tip.data?.length !== tip.w * tip.h ||
          !(d.diameter > 0 && d.roundness === 100 && !d.angle) || !dualNeedsPair(b,opts)) return false;
      if (!d._abrNativeSampledDiameter) return abrScatteredInsideDisk(b, d, tip);
      // Do not replace a separate texture with a solid auxiliary stamp.
      // A small, scattered multi-dab secondary requires its own trajectory.
      return !b.hasTexture || abrScatteredBurn(b, opts) ||
        (!!b._patternPixels?.data?.length && b.abrTextureCoverage === false &&
        d.useScatter && d.bothAxes && d.scatterPct > 0 && d.count > 1 && d.diameter < b.sizePx);
    }

    function bruCompactSourceType(brush) {
      if (!brush) return false;
      if (['procreate', 'abr', 'gopaint'].includes(brush.source)) return true;
      // 只接已从 SUT（或含原生 SUT 的 MTD）读到真实副图的图层，不按名字猜测双笔。
      const sub = brush.dualSubBrush || brush.bruDualSubBrush;
      return !!(sub?.tip && (brush.source === 'csp' && brush._rawSutGroup ||
        brush.source === 'mtd' && Number.isInteger(brush._rawSutVariantId)));
    }

    function bruCompactSource(brush, opts) {
      return !!(brush && opts && opts.bruSingleEntry && opts.dualPair !== false && brush.dualOn &&
        !brush._nativeDualFromBru && bruCompactSourceType(brush));
    }

    // 让文件写出、预检和对照页使用同一降级策略。
    // 失败的内嵌候选回到原始笔刷，而不是拿已改写的辅助条目重烘。
    function bruCompactFallback(brush, opts, rejected, predictBakeProtection) {
      brush = procreate.resolveSecondaryEdits(brush);
      const tip = brush.dualTip;
      const sub = brush.dualSubBrush;
      // Procreate 导入在没有真实副尖时会补临时圆形，不能当成已找到素材。
      if (!tip || !(tip.rgba || tip.data) ||
          (brush.source === 'procreate' && sub?.tipSource === 'none' && !sub.tip)) {
        return { route: 'main', reason: '缺少副笔图像', missingTip: true };
      }
      if (!rejected && dualNeedsPair(brush, opts)) return null;
      const result = {
        route: opts.dualBake === false || opts.noDualBake === true ? 'main' : 'bake',
        secondaryGrainMode: sub?.grainBlendMode,
        reason: rejected ? '未通过副笔内嵌写出校验' : '内嵌副笔可能破坏原有颗粒'
      };
      if (predictBakeProtection && result.route === 'bake' && bruPredictBakeProtection(brush, opts, result)) {
        return { ...result, route: 'main', guardApplied: true };
      }
      return result;
    }

    function bruCompactFallbackStatus(info) {
      if (info.route === 'failed') return '转换失败（' + info.reason + '）';
      if (info.guardApplied) return '近似（静态合成会损失过多墨量，已保留主笔尖和可写入的纹理，未保留独立副笔）';
      if (info.route === 'bake' && info.secondaryGrain)
        return '近似（主颗粒保留在纹理层，副颗粒已烘入副笔尖再静态合成，未保留独立副笔）' +
          ([20,27,28].includes(info.secondaryGrainMode)
            ? '。副颗粒模式 ' + info.secondaryGrainMode + ' 仅近似纹理覆盖，未还原独立混合方式与运动。' : '') +
          (info.staticTransfer === 'coincident' ? '。同形双笔密集叠印，按两层不透明度抖动后均值中的较低值限制墨量。' :
            info.staticTransfer === 'rollingDetail' ? '。已按主笔尖等效宽度缩径并降低主纹深度。导出纹理副本增强了缩小时损失的细纹，仍可单独调节，原图库未改动。' :
            info.staticTransfer === 'rolling' ? '。已按主笔尖旋转后的等效宽度缩小基准直径，降低主纹深度以近似多次叠印。' :
            info.staticTransfer ? '。已按直径抖动峰值缩小基准直径，按两层不透明度的几何平均值限制墨量。' : '');
      return info.route === 'bake'
        ? '近似（' + info.reason + '；静态合成单一笔尖，未保留独立副笔）'
        : '未完整写入（' + info.reason + '；仅保留主笔）';
    }

    function resolveDualInfo(brush) {
      const info = (brush && brush.dualBrush) || {};
      const sub = (brush && brush.dualSubBrush) || {};
      const before = sub._rawNormalized;
      const out = Object.assign({}, info);
      const pairs = [
        ['diameter', 'sizePx'], ['spacing', 'spacingPct'], ['angle', 'angle'], ['roundness', 'roundness'],
        ['opacity', 'opacity'], ['hardness', 'hardness'], ['useScatter', 'scatterOn'],
        ['scatterPct', 'scatterPct'], ['count', 'scatterCount'], ['bothAxes', 'scatterBothAxes']
      ];
      for (let i = 0; i < pairs.length; i++) {
        const ik = pairs[i][0], sk = pairs[i][1];
        if (sub[sk] === undefined) continue;
        if (info[ik] === undefined || (before && sub[sk] !== before[sk] && info[ik] === before[sk])) {
          out[ik] = sub[sk];
        }
      }
      return out;
    }


    // 垂直于行笔方向的宽条纹连续叠印时，前后两次减法会擦空彼此的缝隙。
    // 用副笔的墨量重心定位一个印距的条纹，两端平滑交接。非条纹笔尖沿用原补偿。
    function stripeWindow(tip, sub, spacing) {
      const { w, h, rgba } = tip;
      if (!rgba || w !== h || w < 32 || rgba.length !== w * h * 4 ||
          !(spacing >= 15 && spacing <= 30) || !(sub.angleJitterDeg <= 5) ||
          Math.abs(sub.angle % 180) !== 90 || sub.bruRotationMode !== 1) return null;
      let moment = 0, total = 0, stripes = 0, inside = false, first = h, last = -1;
      for (let y = 0; y < h; y++) {
        const start = y * w * 4;
        const solid = rgba[start + Math.floor(w / 2) * 4 + 3] >= 128;
        if (solid && !inside) stripes++;
        inside = solid;
        if (solid) {
          first = Math.min(first, y);
          last = y;
        }
        for (let i = start + 3; i < start + w * 4; i += 4) {
          moment += y * rgba[i];
          total += rgba[i];
        }
      }
      const step = spacing * h / 100;
      if (stripes < 4 || last - first <= step || !total) return null;
      const mid = moment / total;
      const out = new Uint8Array(rgba);
      // 将相邻一印的少量覆盖折入空隙，给副笔点距变化留出衔接余量。
      const jump = 4 * w * Math.round(step);
      for (let y = 0; y < h; y++) {
        const gain = Math.max(0, Math.min(1, 0.5 + (step / 2 - Math.abs(y - mid)) / (step * 0.16)));
        for (let i = y * w * 4 + 3; i < (y + 1) * w * 4; i += 4) {
          const other = Math.max(rgba[i - jump] || 0, rgba[i + jump] || 0);
          out[i] = Math.round((rgba[i] + 0.04 * other * (1 - rgba[i] / 255)) * gain);
        }
      }
      return { w, h, rgba:out };
    }

    // 同步旋转的减法双笔在整层相减时，相邻副印会把前一印的细缝填实。
    // 先在相同的笔尖坐标系逐像素相减，将线条留在随主笔旋转的遮罩中。
    // 只处理实心底与镂空副笔重合的情形。空结果、稀疏或独立的图案保留原双笔。
    function subtractStamp(a, b) {
      if (!a?.rgba || !b?.rgba || !a.w || a.w !== b.w || a.h !== b.h || a.w !== a.h ||
          a.rgba.length !== a.w * a.h * 4 || b.rgba.length !== a.rgba.length) return null;
      const rgba = new Uint8Array(a.rgba);
      let ink = 0, remaining = 0, center = 0;
      // 两层导出时使用同一印径，直接按归一化坐标配准。
      for (let i = 3; i < rgba.length; i += 4) {
        ink += rgba[i];
        rgba[i] = Math.max(0, rgba[i] - b.rgba[i]);
        remaining += rgba[i];
      }
      if (ink < a.w * a.h * 255 * 0.25 || remaining < ink * 0.04 || remaining > ink * 0.5) return null;
      // 只剩外圈时不能再次扣除中心。
      const lo = Math.floor(a.w / 4), hi = a.w - lo;
      for (let y = lo; y < hi; y++) {
        for (let x = lo; x < hi; x++) center += rgba[(y * a.w + x) * 4 + 3];
      }
      if (center < remaining * 0.02) return null;
      // 外圈包围中心细线时，沿半径渐隐一个扇区，开口随主笔旋转，避免每印留下完整圆环。
      if (remaining - center > remaining / 2 && a.w >= 32) {
        // 在连续的宽环内侧引入副笔的弧线断口，保留主笔外沿和中央细线。
        for (let y = 0; y < a.h; y++) {
          const v = y / a.h - 0.5;
          for (let x = 0; x < a.w; x++) {
            const i = (y * a.w + x) * 4 + 3;
            if (!rgba[i]) continue;
            const u = x / a.w - 0.5;
            const r = Math.sqrt(u * u + v * v);
            const weight = Math.min(1, (r - 0.19) * 24, (0.345 - r) * 30);
            if (weight <= 0) continue;
            // 从副笔稍靠内、错开约 8° 的位置采样，用原有纹路打断环带。
            const row = Math.floor((0.5 + v * 0.87 + u * 0.12) * a.h);
            const col = Math.floor((0.5 + u * 0.87 - v * 0.12) * a.w);
            const j = row * a.w + col;
            rgba[i] = Math.round(rgba[i] * (1 - weight * b.rgba[4 * j + 3] / 255 * 0.42));
          }
        }
        // 在外环另一侧错开一个较窄的断口，随旋转打散相邻印迹的同心弧。
        for (let y = 0; y < a.h * 0.5; y++) {
          const dy = 0.5 - y / a.h;
          for (let x = 0; x < a.w; x++) {
            const i = (y * a.w + x) * 4 + 3;
            const edge = Math.abs(x / a.w - 0.5 - dy * 0.6) - dy * 0.18;
            if (dy > 0.12 && edge < 0.02) {
              rgba[i] = Math.round(rgba[i] * Math.max(0, edge * 25 + 0.5));
            }
          }
        }
        for (let y = Math.ceil(a.h / 2); y < a.h; y++) {
          const dy = y / a.h - 0.5;
          for (let x = 0; x < a.w; x++) {
            const i = (y * a.w + x) * 4 + 3;
            const edge = Math.abs(x / a.w - 0.5) - dy * 0.19;
            rgba[i] = Math.round(rgba[i] * Math.min(1, Math.max(0, edge * 24 + 0.5)));
          }
        }
      }
      return {w:a.w, h:a.h, rgba};
    }

    // R908/913, HSJ 3.5. In dense Overlay pairs the measured
    // ceiling is q² * min(1, 2q); a single brush tracks q. Invert
    // this response only on an untouched native glaze. Other blends,
    // existing ink corrections and user edits retain their own levels.
    function overlayCeiling(b, main, sub) {
      const p = b.opacity;
      if (b.procreateDualBlendMode !== 11 || !(p > 0 && p < 1) ||
          main.opacity !== p || main._pcPairInkAdjusted || b.flowPct !== 1 ||
          sub.flowPct !== 1 || sub.opacity !== 1 ||
          [b,sub].some(layer => layer.opacity !== layer._rawNormalized.opacity ||
            layer.flowPct !== layer._rawNormalized.flowPct)) return;
      main.opacity = p < .25 ? Math.cbrt(p / 2) : Math.sqrt(p);
    }

    // R895, HSJ 3.5. A glaze loading factor applied to main opacity,
    // mask opacity and mask flow suppresses both inputs of Overlay and
    // Color Burn before the nonlinear blend. Preserve the two transfers
    // independently. Normal and secondary-color strokes failed controls.
    function nativeGlazeTransfer(b, main, mask, opts = {}) {
      const sub = b.dualSubBrush;
      if (![10, 11].includes(b.procreateDualBlendMode) || b.dualBlendMode !== b.procreateDualBlendMode ||
          !b.dualOn || b.bruDualEnabled === false || b.bruDualRefUuid || b._bruExtra || sub?._bruExtra ||
          !b._rawNormalized || !b._rawArchive || !sub?._rawArchive || b.colorDynamicsOn ||
          b._params.dynamicsPressureSecondaryColor > 0 || !b._params.renderingMaxTransfer ||
          !sub._params.renderingMaxTransfer || !sub._params.renderingModulatedTransfer ||
          sub.pressureOpacity || opts.bruDensity === 'auto' || opts.bruStaticForeignDual ||
          opts.bakeDualBlendLegacy || opts.pressureMode === 'off' || opts.pressureMode === 'on' ||
          opts.fidelity === false || opts.forceRebuild || !sub._rawNormalized) return;
      // Ignore only valid ink edits when checking the original geometry.
      // resolveSecondaryEdits has already reconciled the two child views.
      const valid = v => Number.isFinite(v) && v >= 0 && v <= 1;
      if (![b.opacity, b.flowPct, sub.opacity, sub.flowPct].every(valid)) return;
      const restore = (layer, base) => ({...layer, opacity:base.opacity, flowPct:base.flowPct});
      const check = {...restore(b, b._rawNormalized), name:b._rawNormalized.name,
        dualBrush:restore(b.dualBrush, sub._rawNormalized),
        dualSubBrush:restore(sub, sub._rawNormalized)};
      if (!rawBrushUnchanged(check, opts)) return;
      // R918/923/928: Procreate 双笔主笔位图已自带边缘渐变，避免反推硬度二次削边。
      if (b.hardness === undefined && main.hardness === undefined && b._rawShape?.length &&
          b.tip?.rgba && !b.bruProceduralTip) main.hardness = 1;
      // Preserve the existing pressure response. The legacy "applied"
      // marker also disables independent pressure on the main layer.
      main._pcNativeGlazeTransfer = true;
      overlayCeiling(b, main, sub);
      mask.opacity = sub.opacity;
      mask.flowPct = sub.flowPct;
    }

    const abrBruGroupOwners = new WeakMap();
    function buildBruDualPairBrushes(brush, opts) {
      brush = procreate.resolveSecondaryEdits(brush);
      if (brush.source === 'procreate' && !brush.dualOn && brush.dualBrush?.enabled === false) return null;
      const d = brush.dualTip;
      if (!d || (!d.rgba && !d.data)) return null;
      let tip;
      if (d.rgba) tip = { w: d.w, h: d.h, rgba: d.rgba };
      else {
        const gray = util.tipGray8(d);
        const rgba = new Uint8Array(d.w * d.h * 4);
        for (let i = 0; i < d.w * d.h; i++) {
          rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = gray[i];
        }
        tip = { w: d.w, h: d.h, rgba: rgba };
      }
      const info = resolveDualInfo(brush);
      const secUuid = genUuid();
      const priUuid = genUuid();
      const pkgUuid = genUuid();
      const sub = brush.dualSubBrush || {};
      const isNativeProDual = brush.source === 'procreate' && !brush._nativeDualFromBru &&
        !!brush._params && !!(sub && sub._params);
      // 所有画世界Pro 双笔拆对补偿已收拢至 core/model-hsjpro.js: DUAL_PAIR_RULES
      const pairAdj = hsjModel.computeDualPairAdjustments(brush, info, sub);
      const keepWetEdge = hsjModel.useWetOverlayEdge(brush, sub, info.diameter, opts);
      if (keepWetEdge) {
        pairAdj.subSize = info.diameter;
        pairAdj.sizeSynced = false;
        pairAdj.secOpacity = info.opacity ?? sub.opacity;
      }
      const clipSubScatter = pairAdj.clipSubScatter;
      // 仅一次同步配对共享像素摘要；写包与下次导出仍会重新验证原地改图。
      const pcLinkedEffSize = (isNativeProDual && Number.isFinite(brush._params.paintSize) &&
        Number.isFinite(sub._params.minSize) && Number.isFinite(sub._params.maxSize) &&
        sub._params.maxSize >= sub._params.minSize)
        ? 256 * (sub._params.minSize + (sub._params.maxSize - sub._params.minSize) * brush._params.paintSize)
        : undefined;
      const sec = Object.assign({}, info, sub, {
        group: brush.group, groupPath: brushGroupPath(brush),
        _pcLinkedSecondary: true,
        _pcLinkedEffSize: pcLinkedEffSize > 0 ? pcLinkedEffSize : undefined,
        // Linked pairs can meet both the main and secondary low-load glaze predicates.
        _pcGlazeOpacityApplied: pairAdj.matched.includes('low-load-glaze-pair'),
        _pcScatterFlowApplied: pairAdj.scatterFlowApplied === true,
        _pcInheritedSecondaryColor: pairAdj.inheritedSecPressure,
        source: sub.source || brush.source,
        name: util.cutUtf16(sanitizeName(brush.name || 'brush', 0), 54) + '_副笔尖',
        tip: tip,
        // Native BRU stores fractional diameters. Round only the foreign
        // projection, otherwise the error is magnified by sizeScale.
        sizePx: brush.source === 'bru' && Number.isFinite(info.diameter) && info.diameter > 0
          ? info.diameter : pairAdj.subSize,
        _pcScalarSyncedSize: pairAdj.sizeSynced && !!sub._rawNormalized && sub.sizePx === sub._rawNormalized.sizePx &&
          (info.diameter === undefined || info.diameter === sub._rawNormalized.sizePx),
        spacingPct: info.spacing !== undefined ? info.spacing : (brush.spacingPct === undefined ? 10 : brush.spacingPct),
        opacity: pairAdj.secOpacity,
        flowPct: pairAdj.secFlow,
        angle: info.angle || 0,
        roundness: info.roundness === undefined ? 100 : info.roundness,
        dualOn: false,
        dualTip: undefined,
        dualBrush: undefined,
        dualSubBrush: undefined,
        scatterOn: clipSubScatter ? false : (info.useScatter === undefined ? !!sub.scatterOn : !!info.useScatter),
        /* 【第424轮（作者：Antigravity）】clipSubScatter 关闭副笔散布时必须同步归零 scatterCount/scatterBothAxes，
           否则 bru.js 因 scatterCount>1 仍写出 f56=1 + f59=cnt，触发画世界Pro K_hsj(cnt) 爆宽（#23 流光纱3 +45%/+105%）。 */
        scatterCount: clipSubScatter ? 1 : (info.count === undefined ? sub.scatterCount : info.count),
        scatterBothAxes: clipSubScatter ? false : (info.bothAxes === undefined ? sub.scatterBothAxes : info.bothAxes),
        scatterPct: clipSubScatter ? 0 : (info.scatterPct === undefined ? sub.scatterPct : info.scatterPct),
        bruUuid: secUuid,
        bruDualRefUuid: null,
        pkgId: pkgUuid
      });
      // 第927轮真机方章（A01–A07）实锤：画世界 Pro 忽略 sub.f8，按 (main.f8 / main.f12) * sub.f12 联动计算副笔直径。
      // 跨软件双笔（如 ABR/GoPaint/Krita/CSP → BRU）若副笔没有自带 maxSizePx，必须按与主笔直径比写入 sub.maxSizePx，
      // 否则 sub.f12 落回默认 500 会把副笔强行拉成与主笔 1:1 同径。
      if (brush.source !== 'bru' && !Number.isFinite(sub.maxSizePx) &&
          Number.isFinite(brush.sizePx) && brush.sizePx > 0 &&
          Number.isFinite(sec.sizePx) && sec.sizePx > 0) {
        const mainMax = Math.max(brush.sizePx, brush.maxSizePx || brush._rawMaxWidth || 500);
        sec.maxSizePx = Math.max(1, Math.min(5000, mainMax * (sec.sizePx / brush.sizePx)));
      }
      // PS 的工具流量和大小压力属于整支笔。固定单枚散布按既有实测模型折算，
      // 未知控制仍走保守默认值。显式散布倍率、压力开关由主副笔各自的写出器处理。
      const pairedBurn = !clipSubScatter && abrScatteredBurn(brush, opts);
      if (pairedBurn) {
        sec.dynamicsControlScatter = 0;
        sec.dynamicsControlCount = 0;
        if (sec.flowPct === undefined && brush.flowPct > 0 && brush.flowPct <= 1) sec.flowPct = brush.flowPct;
        if (brush.pressureSize && brush.minSizeRatio >= 0 && brush.minSizeRatio <= 1) {
          sec.pressure = sec.pressureSize = true;
          sec.minSizeRatio = brush.minSizeRatio;
        }
      }
      // f121 的副笔解析后没有独立 _rawMeta。只借原子消息核对 f14/f26，
      // 不把整份模板当作独立笔刷的元数据，否则会覆盖新分配的引用。
      const inkSource = nativeBruSubInkSource(brush);
      if (inkSource) {
        sec._bruInkSource = inkSource;
        // An invalid edit must not replace a valid native ink control.
        for (const key of ['flowPct','minFlowRatio','bruSmallFlow']) {
          const original = sub._rawState[key];
          if (sec[key] !== undefined && !(Number.isFinite(sec[key]) && sec[key] >= 0 && sec[key] <= 1))
            sec[key] = original;
        }
      }
      let cutTip;
      // 满流量的减法副笔叠印后会擦空笔芯。保留双笔关系，让每次落印仅扣除部分墨量。
      if (isNativeProDual && Number(brush.procreateDualBlendMode) === 7 && !brush._bruExtra &&
          (brush.dualBlendMode === 7 || brush.dualBlendMode === 'subtract') &&
          brush.angleJitterDeg >= 180 && sub.sizePx >= brush.sizePx && brush.sizePx > 0 &&
          !brush.hasTexture && !sub.hasTexture && !brush.shapeFromLibrary && !sub.shapeFromLibrary &&
          sec.flowPct === 1 && sec.opacity === 1 && sec.spacingPct > 0 && opts?.fidelity !== false) {
        if (sub.sizePx > 2 * brush.sizePx) {
          const windowed = !(opts?.spacingOverride > 0) && !brush.bruDualRefUuid &&
            stripeWindow(tip, sub, sec.spacingPct);
          if (windowed) {
            sec.tip = windowed;
            // 保留间距抖动，降低错位叠印时每次减去的墨量。
            sec.flowPct = 0.805;
            sec.spacingJitterPct = Math.max(sec.spacingJitterPct || 0, 9);
          } else {
            sec.flowPct = 0.72;
            if (!(opts?.spacingOverride > 0)) sec.spacingPct = Math.max(sec.spacingPct, 32);
          }
        } else {
          // 相近笔径的旋转副笔连续重叠时，限制整层擦除量，拉开落印以保留卷曲边缘。
          // 仅对中等间距的同步双笔使用实绘标定，密集或离散笔尖沿用原来的限流。
          if (sec.spacingPct >= 20 && sec.spacingPct <= 35 && Math.abs(brush.spacingPct - sec.spacingPct) < 1) {
            if (!(opts?.spacingOverride > 0) && sub.sizePx <= 1.25 * brush.sizePx && !brush.bruDualRefUuid) {
              cutTip = subtractStamp(brush.tip, tip);
            }
            if (cutTip) {
              // 原副笔仍可编辑。对齐印径并限制整层擦除，给相邻发丝保留透墨空间。
              sec.sizePx = brush.sizePx;
              // 限制旋转副笔累计擦除量，保留断弧之间的发丝。
              sec.opacity = 0.72;
              sec.spacingPct *= 0.75;
              sec.spacingJitterPct = Math.max(sec.spacingJitterPct || 0, 23);
            } else {
              sec.flowPct = 0.8;
              sec.opacity = 0.96;
              if (!(opts?.spacingOverride > 0)) sec.spacingPct *= 1.18;
            }
          } else {
            sec.flowPct = 0.65;
          }
          if (!cutTip) sec.sizePx = Math.max(brush.sizePx, sec.sizePx * 0.9);
        }
      }
      /* 【第291轮（作者：Claude）R290-04】本工具从画世界双笔导出的 brushset 转回 BRU：
         Procreate 形状只有灰度、直径只存整数，靠 brushConvBruExtra 记下的副笔颜色 / 精确尺寸 / 名字还原。
         深色副笔（焦边描边、f38「颜色」）要按原色涂回并跳过白遮罩，否则框变白看不见。
         尺寸只在「直径没被改过」（取整后相等）时才用精确值。 */
      if (brush._nativeDualFromBru) {
        const rgb = brush._bruSubTipRgb;
        if (Array.isArray(rgb) && rgb.length === 3 && sec.tip && sec.tip.rgba) {
          const px = new Uint8Array(sec.tip.rgba);
          for (let i = 0; i < px.length; i += 4) { px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2]; }
          sec.tip = { w: sec.tip.w, h: sec.tip.h, rgba: px };
          sec._keepTipRgb = true;
        }
        const exact = Number(brush._bruSubSizePx);
        if (!(sub && sub._bruPcSizeEdited) && exact > 0 && Math.round(exact) === sec.sizePx) sec.sizePx = exact;
        if (typeof brush._bruSubName === 'string' && brush._bruSubName) sec.name = util.cutUtf16(brush._bruSubName, 60);
      }
      /* 【第297轮（作者：Lead）】brushset 往返的副笔两件套：
         ① 副笔纹理资源 id（f6）——Procreate 的 Sub01 没有纹理位，源值只存在 brushConvBruExtra 里。
            以前这里不接，f121 子消息里就没有 f6，DB 的副笔 texPath 被清空 → 副笔那层是纯色（用户看到的均匀色块）。
            注意不能只靠 `info.texAssetId`：makeBru 的 f6 链要求 hasTexture，而副笔的 hasTexture 恒为 false，
            所以显式打 _bruForcedTexId 让写侧绕过这条门。 */
      if (typeof brush._bruSubTexId === 'string' && brush._bruSubTexId) {
        sec.texAssetId = brush._bruSubTexId;
        sec._bruForcedTexId = true;
      }
      /* ② 副笔原生小宽度 f9：不带回去会按 sizePx×minSizeRatio 重算（第296轮 7 → 43.45）。 */
      {
        const nw = Number.isFinite(brush._bruSubNativeSmallWidth) ? brush._bruSubNativeSmallWidth
          : (sub && Number.isFinite(sub._bruNativeSmallWidth) ? sub._bruNativeSmallWidth : undefined);
        if (!(sub && sub._bruPcSizeEdited) && Number.isFinite(nw) && nw >= 0 && nw <= 5000) {
          sec._bruNativeSmallWidth = nw;
          sec._bruNativeSmallWidthFromSource = true;
        }
      }
      /* ③ 副笔子消息的字段存在性：写侧据此不凭空补 f29/f32/f33/f35/f80/f119/f120。 */
      if (Array.isArray(brush._bruSubFieldSet) && brush._bruSubFieldSet.length) {
        const ab = bruAbsentFields(brush._bruSubFieldSet);
        // Sub01 自己的对比度编辑不能被主笔保存的 f121 缺省表覆盖。
        if (ab) sec._bruAbsentFields = sub._bruPcContrastEdited ? ab.filter(f => f !== 33) : ab;
      }
      {
        const subBuiltin = brush._bruSubBuiltinTipRef || (sub && (sub.bruBuiltinTipRef || sub._bruBuiltinTipRef));
        if (typeof subBuiltin === 'string' && subBuiltin) {
          sec.oldTexId = subBuiltin;
          sec._bruForceBuiltinTipRef = true;
        } else if (typeof brush._bruSubOldTexId === 'string' && brush._bruSubOldTexId && !sec.oldTexId) {
          sec.oldTexId = brush._bruSubOldTexId;
        }
        if (!(sub && sub._bruPcMaxSizeEdited) && Number.isFinite(brush._bruSubF135)) sec._bruF135 = brush._bruSubF135;
        if (!(sub && sub._bruPcSizeEdited) && Number.isFinite(brush._bruSubF136)) sec._bruF136 = brush._bruSubF136;
        if (brush._bruSubTipRaw && brush._bruSubTipRaw.length) {
          sec._rawTipPng = brush._bruSubTipRaw;
          sec._bruForceRawTipPng = true;
        }
      }
      const primary = Object.assign({}, brush, {
        bruUuid: priUuid,
        bruDualRefUuid: pkgUuid,
        dualSubName: sec.name,
        bruDualSubBrush: sec,
        bruDualEnabled: true,
        pkgId: pkgUuid,
        dualOn: false,
        dualTip: undefined
      });
      // 自动内嵌和 UI 主副条目走同一份换算。用户改关联后不再借用旧副笔判据。
      if (pairedBurn) primary._abrBurnSubUuid = secUuid;
      if (abrPairedPaper(brush, opts)) primary._abrPaperSubUuid = secUuid;
      if (brush.source === 'abr') {
        abrLinkedInk(brush, primary, sec, opts);
        abrLinkedScatter(brush, primary, sec, opts);
        abrPortraitPair(brush, primary, opts);
      }
      if (cutTip) {
        primary.tip = cutTip;
        primary.spacingJitterPct = Math.max(primary.spacingJitterPct || 0, 38);
      }
      if (keepWetEdge) primary._wetOverlayEdgeSub = secUuid;
      if (pairAdj.priFlow !== undefined) primary.flowPct = pairAdj.priFlow;
      if (pairAdj.priOpacity !== undefined) primary.opacity = pairAdj.priOpacity;
      // Separate calibrated pair corrections from a user's slider edit.
      // Only the former need to keep the old transfer calibration.
      if (isNativeProDual) {
        // R918/923/927/928 实测通用规律：Procreate 双笔主笔自带完整灰度渐变位图，
        // 统一保持主硬度 1.0，避免被灰度反推的硬度二次削窄边缘（不再锁死在窄特判里）。
        if (brush.hardness === undefined && primary.hardness === undefined && brush._rawShape?.length &&
            brush.tip?.rgba && !brush.bruProceduralTip) primary.hardness = 1;
        if (primary.opacity !== brush.opacity || primary.flowPct !== brush.flowPct) primary._pcPairInkAdjusted = true;
        if (sec.opacity !== sub.opacity || sec.flowPct !== sub.flowPct) sec._pcPairInkAdjusted = true;
        if (sec._pcGlazeOpacityApplied) {
          if (!keepWetEdge && !primary._pcGlazeOpacityApplied && !pairAdj.scatterFlowApplied)
            nativeGlazeTransfer(brush, primary, sec, opts);
        }
      }
      if (brush.source === 'procreate') {
        const mainOpacity = procreate.restoredBruPairOpacity(brush, opts, false);
        const subOpacity = procreate.restoredBruPairOpacity(sub, opts, true);
        if (mainOpacity !== undefined) primary.opacity = mainOpacity;
        if (subOpacity !== undefined) sec.opacity = subOpacity;
      }
      if (pairAdj.priSecondaryLimit !== undefined) primary._pcSecondaryLimit = pairAdj.priSecondaryLimit;
      // 这两种满焦边、满压力副色的原生组合，画世界的变暗混边能保住双色笔的深外缘。
      // 记录此次生成的副笔身份，换关联后仍尊重用户选的新笔。
      if (isNativeProDual && brush.dualOn && brush.bruDualEnabled !== false && !brush.bruDualRefUuid &&
          !brush._bruExtra && brush._rawArchive && sub._rawArchive &&
          brush._params.burntEdgesAmount === 1 && brush._params.dynamicsPressureSecondaryColor === 1) {
        const mode = brush._params.burntEdgesBlendModeExtended ?? brush._params.burntEdgesBlendMode;
        if (mode === 9 || mode === 19) primary._pcBurntBorderSubUuid = secUuid;
      }
      if (brush.source === 'abr' && brush._rawAbrPack?.groupRuns) abrBruGroupOwners.set(sec, brush);
      return { primary: primary, secondary: sec, primaryUuid: priUuid, secondaryUuid: secUuid, pkgUuid: pkgUuid };
    }

    function makeBruDualPair(brush, opts) {
      const pair = buildBruDualPairBrushes(brush, opts);
      if (!pair) return null;
      const opts2 = Object.assign({}, opts, { pkgId: pair.pkgUuid });
      if (opts2.bruSingleEntry) opts2._compactPrimaries = new Set([pair.primary]);
      const made = makeBruPack([pair.primary, pair.secondary], opts2);
      return { bytes: made.bytes, count: made.count, primaryUuid: pair.primaryUuid, secondaryUuid: pair.secondaryUuid, warnings:made.warnings };
    }

    /* 单支 BRU + 记录末尾内嵌副笔尖 PNG（画世界 3.x 原生单支布局） */
    function makeBruEmbedded(brush, opts) {
      /* 第181轮：双笔刷语义不同 —— Procreate 的副笔是「与主笔混合」，画世界的双笔刷是
         「副笔尖各画一笔」（位置/尺寸独立）。把 Procreate 副笔直接内嵌成画世界双笔，
         一次落笔会出现主笔 + 副笔两层墨 = 用户实测的「重影」（黄土笔刷）。
         非 BRU 源一律跳过内嵌、走烘焙路径：副笔合成进笔尖，并显式关闭 f119 双笔开关。
         只有源本来就是 BRU（画世界自己的原生双笔）才保留内嵌语义。 */
      /* 显式 forceEmbedSubTip 时保留内嵌能力（测试/高级用法），否则非 BRU 源一律烘焙。 */
      if (brush.source !== 'bru' && !(opts && opts.forceEmbedSubTip)) {
        return makeBru(brush, Object.assign({}, opts, { embedSubTip: false }));
      }
      // A detached child cannot supply controls for an existing embedded
      // image. Keep that record's own f121 and PNG together. A standalone
      // reference without embedded artwork still needs the full writer.
      if (brush.source === 'bru' && !opts?.forceEmbedSubTip && brush.bruLinkTemplate?.length &&
          brush.bruDualRefUuid === brush._rawState?.bruDualRefUuid &&
          brush.embeddedTips?.some(t => t === brush.dualTip && !t.isSubGrain && t.raw?.length) &&
          brush.dualSubBrush && !nativeBruSubInkSource(brush)) {
        return makeBru(brush, Object.assign({}, opts, {embedSubTip:false}));
      }
      const pair = buildBruDualPairBrushes(brush, opts);
      if (!pair || !pair.secondary || !pair.secondary.tip) return makeBru(brush, Object.assign({}, opts, { embedSubTip: false }));
      // 原生 BRU 自带内嵌副图且未修改、未超导出尺寸上限时，透传原 PNG 字节，既完整执行 f121 规范化又避免无谓重编码。
      const maxTip = Math.max(16, Math.min(2048, (opts && opts.maxTipSize) || 2048));
      const d = brush.dualTip;
      if (brush.source === 'bru' && !(opts && opts.forceEmbedSubTip) &&
          !pair.secondary._rawTipPng && d && d.raw && d.raw.length &&
          Math.max(d.w || 0, d.h || 0) <= maxTip &&
          (!brush._rawDualTipState || brush._rawDualTipState === util.brushFingerprint({ tip: d }))) {
        pair.secondary._rawTipPng = d.raw;
        pair.secondary._bruForceRawTipPng = true;
      }
      // Use the same conversion path as a standalone secondary. This supplies
      // its image ID and applies scale/spacing/pressure/size limits exactly once.
      const sub = makeBru(pair.secondary, Object.assign({}, opts, { embedSubTip: false }));
      const enabled = brush.dualOn !== false && brush.bruDualEnabled !== false;
      const primary = Object.assign({}, pair.primary, {
        embeddedSubPng: sub.meta.noShape || sub.meta.bruBuiltinTipRef ? null : sub.pngBytes,
        bruDualSubBrush: sub.meta,
        bruDualEnabled: enabled,
        dualSubName: sub.meta.name,
        pkgId: pair.pkgUuid,
        /* 【第224轮】拆分主/副笔时会丢掉「从 brushset 转回来」的标记，主笔的纹理参数
           就退回默认值（还行：bright 51→100、contrast 100→200、blend 14→0）。这里显式带回。 */
        _bruTexParams: brush._bruTexParams,
        _nativeTexFromBru: brush._nativeTexFromBru,
        _nativeDualFromBru: brush._nativeDualFromBru
      });
      return makeBru(primary, Object.assign({}, opts, { embedSubTip: false }));
    }
    /* 【第290轮（作者：Claude）】Procreate「焦边」→ 画世界「双笔：主笔 + 大一圈的深色辅助副笔」。
       画世界没有焦边。真机试验（2026-11-17，用户逐支试画四轮）：
         · 混边（各模式、亮度 1~40%）、湿边深度 40~100%：都不出框；
         · 中空 20：出框，但框 = 主颜色、芯 = 副颜色，蓝笔就是蓝框，且框太厚 → 用户否决；
         · 照用户给的原生参考「空心卡通」做双笔：副笔 = 同笔尖、RGB 涂成近黑 ff07050a、开「颜色」(f38，
           按笔尖自身颜色画)、比主笔大 53/50.35 倍 → **芯 = 画笔颜色、框固定深色**，1.05 倍厚度与参考一致（1.10/1.20 偏厚）；
         · 单笔「笔尖自带深边 + 颜色」：画出来是笔尖原色（白芯灰边），不乘画笔颜色 → 不可行。
       判据：非 BRU 源、不是 BRU 往返回来的（_bruExtra）、焦边 ≥ 0.5、没有纹理/颗粒
       （质感叠加这类纹理笔焦边=1 但原图没有明显框，不加）、本身不是双笔、源没自带中空、fidelity 没关。 */
    const BURNT_OUTLINE_RATIO = 53 / 50.35;        // 参考「空心卡通」副笔 f8 / 主笔 f8
    const BURNT_OUTLINE_COLOR = -16317174;         // 0xff07050a，参考的 f82（HOLLOWCOLOR）
    const BURNT_OUTLINE_RGB = [7, 5, 10];
    const BURNT_OUTLINE_SUB_NAME = '辅助';
    const BURNT_OUTLINE_SUFFIX = '-描边版';  function burntOutlineCandidate(brush, opts) {
      if (!brush || brush.source === 'bru' || brush._bruExtra) return false;
      if (opts && opts.fidelity === false) return false;
      if (brush.dualOn || brush.dualTip || brush.bruDualSubBrush || brush.bruDualRefUuid) return false;
      if (!(Number(brush.burntEdgesAmount) >= 0.5)) return false;
      if (brush.hasTexture || brush.hasGrain) return false;
      if (Number(brush.hollowPct) > 0) return false;
      return true;
    }
    function nativeDualBorderCandidate(brush, opts) {
      const sub = brush && brush.bruDualSubBrush;
      return !!(sub && brush._pcBurntBorderSubUuid && sub.bruUuid === brush._pcBurntBorderSubUuid &&
        brush.bruDualEnabled && brush.bruDualRefUuid === sub.pkgId && brush.burntEdgesAmount === 1 &&
        brush.burntEdgesBlendMode === undefined && brush.burntEdgesBlendModeExtended === undefined &&
        (brush.colorPressureSecondary === undefined ||
          (brush.source === 'procreate' && brush.colorPressureSecondary === brush._rawNormalized?.colorPressureSecondary)) &&
        brush.borderOn === undefined && brush.borderBlend === undefined &&
        brush.borderStrength === undefined && brush.borderBrightness === undefined &&
        opts.fidelity !== false && opts.pressure !== false && opts.burntOutline !== 'off');
    }
    function nativeBorderSubInPack(brush, list) {
      const linked = list.filter(s => s && s !== brush && (s.pkgId === brush.bruDualRefUuid || s.bruUuid === brush.bruDualRefUuid));
      return linked.length === 1 && linked[0].bruUuid === brush._pcBurntBorderSubUuid ? linked[0] : null;
    }
    function expandBurntOutlineVariants(list) {
      return list;
    }
    /* 主笔不动（仍用画笔颜色），另建一支副笔：同笔尖但 RGB 涂深、关湿边、开 f38「颜色」+ f141 辅助 + f146，
       尺寸 ×BURNT_OUTLINE_RATIO，内嵌成画世界原生双笔（f119=1 + f121）。uuid/pkgId 关系照 buildBruDualPairBrushes。 */
    function applyBurntOutline(brush, opts) {
      const pkg = genUuid(), pri = genUuid(), sec = genUuid();
      let darkTip = brush.tip;
      if (darkTip && darkTip.rgba && darkTip.rgba.length === darkTip.w * darkTip.h * 4) {
        const r = new Uint8Array(darkTip.rgba);
        for (let i = 0; i < r.length; i += 4) { r[i] = BURNT_OUTLINE_RGB[0]; r[i + 1] = BURNT_OUTLINE_RGB[1]; r[i + 2] = BURNT_OUTLINE_RGB[2]; }
        darkTip = { w: darkTip.w, h: darkTip.h, rgba: r };
      } else if (darkTip && darkTip.data && darkTip.w > 0 && darkTip.h > 0) {
        const gray = util.tipGray8(darkTip);
        if (gray && gray.length === darkTip.w * darkTip.h) {
          const r = new Uint8Array(darkTip.w * darkTip.h * 4);
          for (let i = 0; i < gray.length; i++) {
            r[i * 4] = BURNT_OUTLINE_RGB[0];
            r[i * 4 + 1] = BURNT_OUTLINE_RGB[1];
            r[i * 4 + 2] = BURNT_OUTLINE_RGB[2];
            r[i * 4 + 3] = gray[i];
          }
          darkTip = { w: darkTip.w, h: darkTip.h, rgba: r };
        }
      }
      const subSrc = Object.assign({}, brush, {
        name: BURNT_OUTLINE_SUB_NAME, tip: darkTip,
        sizePx: (Number(brush.sizePx) > 0 ? Number(brush.sizePx) : 100) * BURNT_OUTLINE_RATIO,
        wetEdgesOn: false, wetEdgesAmount: 0,
        hollowColor: BURNT_OUTLINE_COLOR,
        bruUuid: sec, bruDualRefUuid: null, pkgId: pkg,
        _burntOutlineDone: true, _burntOutlineHelper: true, _keepTipRgb: true,
        _rawUnknown: [rawVarintField(38, 1), rawVarintField(141, 1), rawVarintField(146, 1)]
      });
      const sub = makeBru(subSrc, Object.assign({}, opts, { embedSubTip: false }));
      return Object.assign({}, brush, {
        bruUuid: pri, bruDualRefUuid: pkg, pkgId: pkg,
        dualSubName: BURNT_OUTLINE_SUB_NAME, bruDualSubBrush: sub.meta, embeddedSubPng: sub.pngBytes, bruDualEnabled: true,
        hollowColor: BURNT_OUTLINE_COLOR,
        _rawUnknown: (Array.isArray(brush._rawUnknown) ? brush._rawUnknown : []).concat([rawVarintField(146, 1)]),
        _burntOutlineDone: true
      });
    }
    /**
     * Convert a list of parsed brushes into ONE multi-brush .bru pack
     * (画世界Pro keeps the whole set together when importing a single .bru).
     */
    /* 【第281轮】把 makeBruPack 拆成「建包上下文 → 逐支转换 → 收尾 → 写盘」四步，
       让 async 版本可以在**每支之间**让出线程。目的不是好看：
       整包导出是一段同步重活，用户点「取消」的事件要等它算完才排得上队（第273轮遗留）。
       拆开之后，app 用 makeBruPackAsync 逐支 await，取消按钮才真的点得动。 */
    function uniqueOwner(byId, id) {
      const owners = id && byId.get(id);
      if (!owners || owners.size !== 1) return null;
      for (const b of owners) return b;
      return null;
    }
    function hasOtherOwner(byId, id, self) {
      const owners = id && byId.get(id);
      if (!owners) return false;
      for (const b of owners) if (b !== self) return true;
      return false;
    }
    function matchingPressureLink(brush, byId) {
      const ref = brush && brush.bruDualRefUuid, sub = brush && brush.dualSubBrush;
      if (!ref || !sub || !sub._rawState || !brush._rawState || brush._rawState.bruDualRefUuid !== ref) return null;
      const linked = uniqueOwner(byId, ref) || uniqueOwner(byId, sub.bruUuid);
      if (!linked || linked === brush || !linked._rawState || (ref !== linked.pkgId && ref !== linked.bruUuid)) return null;
      const from = linked._rawState, nested = sub._rawState;
      if (from.pkgId !== ref && from.bruUuid !== ref) return null;
      if (from.bruUuid && nested.bruUuid && from.bruUuid !== nested.bruUuid) return null;
      return pressureKeys.every(key => (from[key] || 0) === (nested[key] || 0)) ? linked : null;
    }
    function bruPackContext(brushList, opts) {
      opts = opts || {};
      const packOpts = Object.assign({}, opts, { _noFilePassthrough: true, _packMember: brushList.length > 1 });
      const byId = new Map();
      brushList.forEach(function (b) {
        if (!b) return;
        for (const id of [b.pkgId, b.bruUuid]) {
          if (!id) continue;
          let owners = byId.get(id);
          if (!owners) { owners = new Set(); byId.set(id, owners); }
          owners.add(b);
        }
      });
      const embeddedEdits = new Map();
      if (brushList.some(b => nativePressureEdit(b && b.dualSubBrush) !== undefined)) {
        for (const b of brushList) {
          const linked = matchingPressureLink(b, byId);
          if (!linked || nativePressureEdit(linked) !== undefined) continue;
          const edit = nativePressureEdit(b.dualSubBrush);
          // Shared records inherit only an edit that every originally matching
          // parent agrees on. A parent left untouched counts as a distinct choice.
          const prior = embeddedEdits.get(linked);
          const agrees = !embeddedEdits.has(linked) ||
            (prior !== null && pressureKeys.every(key => prior?.[key] === edit?.[key]));
          embeddedEdits.set(linked, agrees ? edit : null);
        }
      }
      const layout = planBruGrouping(brushList, opts);
      // Real two-parent exports allow the same brush name under each parent.
      const names = [];
      if (layout.groups && layout.groups.length > 1) {
        for (const group of layout.groups) {
          const next = util.createExportNamer(60);
          for (const section of group.sections) for (const i of section.brushes) names[i] = next;
        }
      }
      return { opts: opts, packOpts: packOpts, byId, embeddedEdits, layout, names, nextName: util.createExportNamer(60), items: [] };
    }

    function bruPackAddItem(ctx, brushList, brush, i) {
      const ref = brush && brush.bruDualRefUuid;
      const itemOpts = Object.assign({}, ctx.packOpts, { _linkTargetPresent: !!ref && hasOtherOwner(ctx.byId, ref, brush) });
      if (brush && brush._pcBurntBorderSubUuid) {
        itemOpts._linkTargetPresent = !!nativeBorderSubInPack(brush, brushList);
      }
      const linked = matchingPressureLink(brush, ctx.byId);
      if (linked) itemOpts._linkedPressureEdit = nativePressureEdit(linked);
      const edit = ctx.embeddedEdits.get(brush);
      const entry = edit ? Object.assign({}, brush, edit) : brush;
      const made = makeBru(entry, itemOpts);
      if (made.warnings?.includes(CSP_PAINT_MIX_WARNING)) ctx.cspPaintMix = true;
      if (made.warnings?.includes(PC_PAINT_MIX_WARNING)) ctx.pcPaintMix = true;
      if (made.warnings?.includes(SUB_PAPER_WARNING)) ctx.subPaper = true;
      if (made.warnings?.includes(MISSING_BRU_MATERIAL)) ctx.missingBruMaterial = true;
      if (made.warnings?.includes(convertReportMod.KRITA_BRU_SUBTRACT_WARNING)) ctx.kritaStaticSubtract = true;
      const name = packDisplayName(brush, i, 'bru', ctx.opts, ctx.names[i] || ctx.nextName);
      ctx.items.push(Object.assign({}, made.meta, { name: name, png: made.pngBytes }));
      void brushList;
    }

    function nativeBruPack(list, opts) {
      const source = list.length && list[0]._bruLayout;
      if (!source || !source.bytes || source.count !== list.length ||
          source.signature !== JSON.stringify(source.groups) || opts.bruGrouping !== undefined ||
          (opts.bruGroupPrefixes !== undefined && (!Array.isArray(opts.bruGroupPrefixes) ||
            opts.bruGroupPrefixes.length !== list.length || opts.bruGroupPrefixes.some(p => !Array.isArray(p) || p.length))) ||
          opts.keepRawMeta === false || opts.embedSubTip === false || opts.forceEmbedSubTip ||
          opts.bruDensity === 'auto' || (opts.bruTexAsset && opts.bruTexAsset !== 'off') ||
          opts.pressureMode === 'on' || opts.pressureMode === 'off') return null;
      if (!list.every((b, i) => b._bruLayout === source && b._bruLayoutIndex === i &&
          !(opts.maxTipSize > 0 && b.tip && Math.max(b.tip.w, b.tip.h) > opts.maxTipSize) &&
          !nativeBruMainBitmapRequested(b, opts, bruBuiltinMainRef(b)) &&
          rawBrushUnchanged(b, opts))) return null;
      return { bytes:new Uint8Array(source.bytes), count:list.length, bruGroups:source.groups,
        meta:null, passthrough:true };
    }

    // Replay a verified PS table instead of deriving occurrence identity
    // from visible names. Generated dual companions follow their source preset.
    function originalAbrBruLayout(list, paths, prefixes, opts) {
      if (!prefixes) return null;
      const prefix = prefixes[0];
      if (prefix.length > 1 || prefixes.some(p => p.length !== prefix.length || p.some((x, i) => x !== prefix[i]))) return null;
      const source = list[0]._rawAbrPack;
      if (!Array.isArray(source?.groupRuns) || !Number.isInteger(source.count) || source.count <= 0) return null;
      const members = new Map();
      let earlier = -1;
      for (let i = 0; i < list.length; i++) {
        const linked = abrBruGroupOwners.get(packOrigin(list[i]));
        const brush = linked || list[i], index = brush._rawAbrIndex;
        if (brush.source !== 'abr' || brush._rawAbrPack !== source || !Number.isInteger(index) ||
            index < 0 || index >= source.count || (linked ? index !== earlier : index <= earlier)) return null;
        if (!linked) { earlier = index; members.set(index, []); }
        members.get(index).push(i);
      }
      const complete = members.size === source.count;
      const parents = [], stack = [];
      const valid = s => typeof s === 'string' && !!s.trim() && s.length <= 256 &&
        s !== '.' && s !== '..' && !/[\/\\\x00-\x1f\x7f]/.test(s);
      function parent(name) {
        const item = {name,children:[],root:{name:null,brushes:[]}};
        parents.push(item);
        return item;
      }
      const external = prefix.length ? parent(prefix[0]) : null;
      let loose = null, brushIndex = 0;
      for (const run of source.groupRuns) {
        const path = run.groupPath, d = path.length;
        if (d + prefix.length > 2 || path.some(x => !valid(x))) return null;
        if (d === stack.length + 1 && run.count === 0) {
          if (stack.some((node, i) => node.name !== path[i])) return null;
          const name = path[d - 1];
          if (d + prefix.length === 1) {
            const next = parent(name);
            stack.push({name,parent:next,section:next.root});
          } else {
            const next = external || stack[0].parent;
            const section = {name,brushes:[]};
            next.children.push(section);
            stack.push({name,parent:next,section});
          }
        } else if (d === stack.length - 1 && run.count === 0) {
          stack.pop();
          if (stack.some((node, i) => node.name !== path[i])) return null;
        } else if (d === stack.length && run.count === 1 && stack.every((node,i) => node.name === path[i])) {
          const indices = members.get(brushIndex++);
          if (!indices) continue;
          const expected = prefix.concat(path);
          if (indices.some(i => paths[i].length !== expected.length || paths[i].some((v,k) => v !== expected[k]))) return null;
          let section = stack.at(-1)?.section;
          if (!section) {
            if (!external && !loose) {
              if (!valid(opts.bruGroupName)) return null;
              loose = parent(opts.bruGroupName);
            }
            section = (external || loose).root;
          }
          section.brushes.push(...indices);
        } else return null;
      }
      if (brushIndex !== source.count || stack.length) return null;
      // BRU puts the parent's loose brushes last. Empty user folders only
      // travel with a complete selection; do not export deselected groups.
      const result = parents.map(p => ({name:p.name,sections:[...p.children,p.root]
        .filter(s => complete || s.brushes.length)})).filter(g => g.sections.length);
      const parentNames = new Set();
      const distinct = result.some(group => {
        if (parentNames.has(group.name) || group.sections.every(s => !s.brushes.length)) return true;
        parentNames.add(group.name);
        const children = new Set();
        return group.sections.some(section => {
          if (section.name === null) return false;
          if (!section.brushes.length || children.has(section.name)) return true;
          children.add(section.name);
          return false;
        });
      });
      return distinct ? result : null;
    }

    function planBruGrouping(list, opts) {
      opts = opts || {};
      const none = { groups:null, warning:null };
      const fallback = msg => ({ groups:null, reason:msg, warning:'画世界：' + msg + '，已回退到普通笔刷包，不自动建组。' });
      const plan = input => {
        const groups = bru.checkedGroups(input, list.length, true);
        return groups ? { groups, warning:null } : fallback('分组名称或成员索引无效');
      };
      if (!list.length || opts.bruGrouping === false) return none;
      if (list.length > 3000) return fallback('单个文件最多 3000 支，请分批导出');
      if (opts.bruGrouping) return plan(Array.isArray(opts.bruGrouping) ? opts.bruGrouping : [opts.bruGrouping]);
      const prefixes = opts.bruGroupPrefixes, snapshot = list[0]._bruLayout;
      if (prefixes === undefined && !list.some(b => b._bruLayout)) return none;
      if (prefixes !== undefined && (!Array.isArray(prefixes) || prefixes.length !== list.length)) {
        return fallback('分组数量与笔刷数量不符');
      }
      const paths = [];
      let exact = snapshot && snapshot.count === list.length;
      for (let i = 0; i < list.length; i++) {
        const b = list[i], prefix = prefixes ? prefixes[i] : [];
        if (!Array.isArray(prefix)) return fallback('目录信息无效');
        const path = prefix.concat(brushGroupPath(b));
        if (path.length > 2) return fallback('只支持父组和一级子组');
        if (path.some(x => typeof x !== 'string' || !x.trim() || x.length > 256 ||
            x === '.' || x === '..' || /[\/\\\x00-\x1f\x7f]/.test(x))) return fallback('目录名无效或过长');
        if (prefix.length || b._bruLayout !== snapshot || b._bruLayoutIndex !== i) exact = false;
        paths.push(path);
      }
      if (paths.every(p => !p.length)) return none;
      const abrLayout = originalAbrBruLayout(list, paths, prefixes, opts);
      if (abrLayout) return plan(abrLayout);
      // Empty sections and namesakes are meaningful; only reuse the source
      // layout for the complete original selection, never for a subset.
      if (exact && snapshot.groups.every(g => g.sections.every(s => s.brushes.every(i =>
          paths[i][0] === g.name && (paths[i][1] || null) === s.name)))) return plan(snapshot.groups);
      const origins = new Set(list.map(b => b._bruLayout));
      if (origins.size > 1) {
        // A source-level fallback keeps each complete BRU intact rather than
        // silently merging namesakes or dropping empty native sections.
        const owners = new Map();
        for (let i = 0; i < list.length; i++) {
          const origin = list[i]._bruLayout, parent = paths[i][0] || opts.bruGroupName;
          if (owners.has(parent) && owners.get(parent) !== origin) return fallback('不同原生来源含同名父组');
          owners.set(parent, origin);
        }
        for (const origin of origins) {
          if (origin && origin.groups.some(g => g.sections.some(s => s.name !== null && !s.brushes.length))) {
            return fallback('混合来源无法保留原生空子组');
          }
        }
      }
      const parents = new Map();
      for (let i = 0; i < paths.length; i++) {
        const parent = paths[i][0] || opts.bruGroupName;
        if (!parent) return fallback('根目录笔刷缺少父组名称');
        if (!parents.has(parent)) parents.set(parent, new Map());
        const sections = parents.get(parent), name = paths[i][1] || null;
        if (!sections.has(name)) sections.set(name, { name, brushes:[] });
        sections.get(name).brushes.push(i);
      }
      return plan(Array.from(parents, ([name, sections]) => ({ name, sections:Array.from(sections.values()) })));
    }

    // 数值防护可能复制主笔或副笔。只认本次打包在写入口生成的副本，不按名称、
    // 包 ID 或相似像素猜配对；数值和最终 f121 一律取钳制后的版本。
    const guardedPackOrigins = new WeakMap();
    const packOrigin = item => guardedPackOrigins.get(item) || item;

    // Only fold a freshly generated helper from a supported source. Keep the calibrated f121
    // payload and move the original images, never rebuild or rebake either tip.
    function compactBruPairs(ctx, brushList) {
      const {items, layout} = ctx, groups = layout.groups || [];
      const owners = [], indices = [], kept = [];
      for (const group of groups) for (const section of group.sections) {
        for (const i of section.brushes) owners[i] = section;
      }
      const hasPixels = item => item && !item.noShape && !item.bruBuiltinTipRef && item.png?.length &&
        !item._rawMeta && !item.embeddedSubPng;
      for (let i = 0; i < items.length; i++) {
        const main = items[i], sub = items[i+1], input = brushList[i];
        indices[i] = kept.length;
        kept.push(main);
        if (!ctx.opts._compactPrimaries.has(packOrigin(input)) || !bruCompactSourceType(input) ||
            input._nativeDualFromBru || !hasPixels(main) || !hasPixels(sub) ||
            input.bruDualSubBrush !== packOrigin(brushList[i+1]) || !brushList[i+1]._pcLinkedSecondary ||
            main.bruDualSubBrush !== sub || !main.bruDualEnabled || !main.bruDualRefUuid ||
            main.bruDualRefUuid !== sub.pkgId || owners[i] !== owners[i+1] ||
            sub.bruDualRefUuid || sub.bruDualSubBrush || sub.texId !== util.md5(sub.png).toUpperCase()) continue;
        const texture = sub.bruTextureBytes;
        if (texture?.length ? sub.texAssetId !== util.md5(texture).toUpperCase() : sub.hasTexture) continue;
        main.embeddedSubPng = texture?.length ? util.concat([sub.png, texture]) : sub.png;
        i++;
      }
      const count = items.length - kept.length;
      if (count && groups.length) {
        layout.groups = groups.map(group => ({...group, sections:group.sections.map(section => ({
          ...section, brushes:section.brushes.filter(i => indices[i] !== undefined).map(i => indices[i])
        }))}));
      }
      return {items:kept, count};
    }


    function bruPackFinalize(ctx, brushList) {
      let items = ctx.items;
      if (!items.length) throw new Error('没有可打包的笔刷');
      // Build embedded secondary metadata from the very same converted parameters
      // used for its standalone record (including scatter/size calibration).
      items.forEach(function (item, i) {
        if (!item.bruDualSubBrush) return;
        const sub = item.bruDualSubBrush;
        if (item.embeddedSubPng || sub.texId !== undefined) {
          // makeBruEmbedded has already converted the secondary metadata.
          item.dualSubName = sub.name;
          return;
        }
        const guardedLink = ctx.opts._compactPrimaries?.has(packOrigin(brushList[i])) &&
          guardedPackOrigins.get(brushList[i + 1]) === sub;
        let ix = guardedLink ? i + 1 : brushList.indexOf(sub);
        if (ix < 0 && sub.bruUuid) {
          ix = items.findIndex(function (x, k) { return k !== i && x && x.bruUuid === sub.bruUuid; });
        }
        item.bruDualSubBrush = ix >= 0 ? items[ix] : makeBru(sub, ctx.packOpts).meta;
        item.dualSubName = item.bruDualSubBrush.name;
      });
      const opts = ctx.opts;
      const layout = ctx.layout;
      const compact = opts._compactPrimaries?.size ? compactBruPairs(ctx, brushList) : null;
      if (compact) items = compact.items;
      const bytes = bru.writePack(items, { bruGroups: layout.groups, pkgId: opts.pkgId, fidelity: opts.fidelity, keepRawMeta: opts.keepRawMeta, spacingOverride: opts.spacingOverride, pressure: opts.pressure, noTextureBake: opts.noTextureBake });
      const warnings = abrTransferWarnings(brushList, 'bru', opts).concat(kritaFlowWarnings(brushList, 'bru', opts));
      if (layout.warning) warnings.push(layout.warning);
      if (ctx.cspPaintMix) warnings.push(CSP_PAINT_MIX_WARNING);
      if (ctx.pcPaintMix) warnings.push(PC_PAINT_MIX_WARNING);
      if (ctx.subPaper) warnings.push(SUB_PAPER_WARNING);
      if (ctx.missingBruMaterial) warnings.push(MISSING_BRU_MATERIAL);
      if (ctx.kritaStaticSubtract) warnings.push(convertReportMod.KRITA_BRU_SUBTRACT_WARNING);
      if (compact?.count) warnings.push('画世界：' + compact.count + ' 支双笔刷已把副笔内嵌到主笔中。若出现重影，请切回「自动」重新转换。');
      if (compact && compact.count < opts._compactPrimaries.size) warnings.push('部分双笔刷无法安全内嵌，已保留辅助条目，请勿删除。');
      const result = { bytes, count:items.length, meta:items, warnings };
      if (compact) result.compactDualCount = compact.count;
      if (layout.groups) result.bruGroups = layout.groups;
      return result;
    }

      /* 【第418轮（作者：Lead）】按分组切分笔刷列表 —— 画世界新版画笔库支持「文件夹/子文件夹」，
       而 App 的组名取自 .bru 的文件名。把来源分组各自成包，导入后每组独立成群，
       用户拖一次就能收进同一个文件夹。
       保留完整层级，旧调用方仍可用 group 读取末级名。 */
    function brushGroupPath(brush) {
      const path = brush && brush.groupPath, name = String(brush && brush.group || '');
      if (!Array.isArray(path)) return name ? [name] : [];
      // A legacy editor may rename just the original leaf without updating
      // groupPath. An explicitly edited path (including []) takes priority.
      const old = brush._bruOriginalGroup || (brush.source === 'abr' && brush._rawNormalized && brush._rawNormalized.group);
      if (old && path[path.length - 1] === old && name !== old)
        return name ? path.slice(0, -1).concat(name) : [];
      return path.slice();
    }
    function groupBrushBuckets(list, nameOf) {
      const buckets = new Map();
      (list || []).forEach(function (b) {
        const path = brushGroupPath(b);
        if (path.length === 1 && !Array.isArray(b.groupPath)) {
          path[0] = path[0].trim();
          if (!path[0]) path.pop();
        }
        const key = JSON.stringify(path);
        if (!buckets.has(key)) buckets.set(key, { group: path[path.length - 1] || '', groupPath: path, list: [] });
        buckets.get(key).list.push(b);
      });
      return Array.from(buckets.values());
    }

    function canSingleBruPassthrough(brush, opts) {
      if (!brush || !brush._rawBru || !brush._rawBru.length || opts._noFilePassthrough) return false;
      if (opts.bruGrouping || opts.bruGroupPrefixes || brush._bruLayout) return false;
      const effOpts = (opts.pressure === undefined && opts.pressureMode === 'off')
        ? Object.assign({}, opts, { pressure: false })
        : (opts.pressure === undefined && opts.pressureMode === 'on' &&
          brush.source !== 'bru' && !brush._rawBru && !brush._bruExtra && !brush._bruPressure &&
          !brush._nativeDualFromBru && !brush._nativeTexFromBru && !brush._bruTexParams)
          ? Object.assign({}, opts, { pressure: true }) : opts;
      if (effOpts.bruStaticForeignDual === true && brush.source === 'procreate' &&
          brush._nativeDualFromBru === true && brush.dualOn === true) return false;
      if (autoAbrEmbedded(brush, effOpts)) return false;
      if (!brush._burntOutlineDone && effOpts.burntOutline !== 'off' && burntOutlineCandidate(brush, effOpts)) return false;
      if (brush.dualTip && (effOpts.embedSubTip || brush._nativeDualFromBru)) return false;
      if (nativeBruMainBitmapRequested(brush, effOpts, bruBuiltinMainRef(brush))) return false;
      return rawBrushUnchanged(brush, effOpts);
    }

    function makeBruPack(brushList, opts) {
      return util.withPixelHashCache(function () {
      opts = opts || {};
      brushList = expandBurntOutlineVariants(brushList, opts);
      const native = nativeBruPack(brushList, opts);
      if (native) return native;
      if (brushList.length === 1 && !opts.bruGrouping && !opts.bruGroupPrefixes && !brushList[0]._bruLayout &&
          canSingleBruPassthrough(brushList[0], opts)) {
        return { bytes: new Uint8Array(brushList[0]._rawBru), count: 1, meta: null, passthrough: true };
      }
      const ctx = bruPackContext(brushList, opts);
      brushList.forEach(function (brush, i) { bruPackAddItem(ctx, brushList, brush, i); });
      return bruPackFinalize(ctx, brushList);
      });
    }

    /* 逐支 await 的整包导出：产出与 makeBruPack **逐字节相同**（同一套 addItem/finalize），
       只是每支之间让出线程，让取消按钮与进度条真正生效。
       hooks: { onBrush(i,total), shouldAbort() } —— shouldAbort 返回真时抛 code='ABORTED'。 */
    async function makeBruPackAsync(brushList, opts, hooks) {
      opts = opts || {};
      hooks = hooks || {};
      const exportCache = new WeakMap();
      brushList = util.withPixelHashCache(function () { return expandBurntOutlineVariants(brushList, opts); }, exportCache);
      if (brushList.length && brushList[0]._bruLayout) {
        await yieldTick();
        if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
        const native = util.withPixelHashCache(() => nativeBruPack(brushList, opts), exportCache);
        if (native) return native;
      }
      if (brushList.length === 1 && !opts.bruGrouping && !opts.bruGroupPrefixes && !brushList[0]._bruLayout) {
        /* 单支也走异步：先让出线程并检查取消，再决定走原生透传还是单次转换，避免吞取消、双次转换或进度条卡 0% */
        await yieldTick();
        if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
        const canPass = util.withPixelHashCache(function () { return canSingleBruPassthrough(brushList[0], opts); }, exportCache);
        if (canPass) {
          if (hooks.onBrush) hooks.onBrush(0, 1);
          return { bytes: new Uint8Array(brushList[0]._rawBru), count: 1, meta: null, passthrough: true };
        }
        const ctxOne = bruPackContext(brushList, opts);
        util.withPixelHashCache(function () { bruPackAddItem(ctxOne, brushList, brushList[0], 0); }, exportCache);
        if (hooks.onBrush) hooks.onBrush(0, 1);
        await yieldTick();
        if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
        return bruPackFinalize(ctxOne, brushList);
      }
      const ctx = bruPackContext(brushList, opts);
      for (let i = 0; i < brushList.length; i++) {
        if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
        await yieldTick();
        util.withPixelHashCache(function () { bruPackAddItem(ctx, brushList, brushList[i], i); }, exportCache);
        if (hooks.onBrush) hooks.onBrush(i, brushList.length);
      }
      await yieldTick();
      if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
      return bruPackFinalize(ctx, brushList);
    }

    return {
      dualNeedsPair, autoAbrEmbedded, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus, resolveDualInfo,
      buildBruDualPairBrushes, makeBruDualPair,
      makeBruEmbedded, burntOutlineCandidate, nativeDualBorderCandidate, expandBurntOutlineVariants,
      applyBurntOutline, planBruGrouping, guardedPackOrigins, brushGroupPath, groupBrushBuckets,
      makeBruPack, makeBruPackAsync
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportBruPack: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
