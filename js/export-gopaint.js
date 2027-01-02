/* BrushConv 华为天生会画（GoPaint .gobrush / .gobrushes）导出管线 (browser + node)
 * Extracted from core/convert.js (Round 774) — 保持与原实现逐字节语义一致。
 */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, zip, gobrush, gobrushWrite, ir,
      rawBrushUnchanged, angleControlAliases, sanitizeName,
      expandTinySquareTip, textureGray, bruDabMask, usesBruDabTexture, fixedBruTexture, bruBurnPaper, bruBurnProfiles, bruBurnFleckPaper, bruBurnFleckProfiles, bruCoverage, fixedGrainScale, makeAbrPack, withTipRGBA,
      uniqueNames, hasTipPixels
    } = deps;

    function makeGoPaintAbr(brushList, opts) {
      return makeAbrPack(brushList, {...opts, _sampleComputedAbrTip:true});
    }

    function goNativeDualOutcome(brush, reason) {
      if (!brush.dualOn) return null;
      const sub = brush.dualSubBrush?._gopaintSubUuid;
      return brush.source === 'gopaint' && sub && sub !== brush.gopaintUuid
        ? {route:'native', reason} : {route:'unknown', reason:'native-incomplete'};
    }

    function goPaintDualWarning(brush, outcome) {
      if (!outcome) return null;
      const prefix = '天生会画「' + sanitizeName(brush.name || '未命名', 0, true) + '」：';
      if (outcome.route === 'native') return outcome.reason === 'retained-structure'
        ? prefix + '已保留原生的两层，没有合成笔尖。UUID 不变，导入时不保证另出现一支。' : null;
      if (outcome.route === 'unknown') return prefix + '沿用原容器，但无法确认原生副笔层是否完整。';
      if (outcome.reason === 'continuous-burn') return prefix +
        '按连续落笔时旋转副笔的覆盖范围近似颜色加深。单击和笔端会有差异，副笔与其纹理无法单独调整。';
      if (outcome.route === 'noEffect') return prefix + '静态合成未改变导出的笔尖图像，未保留原来的独立副笔。';
      if (outcome.reason === 'burn-flecks') return prefix +
        '已按原笔迹合成主副笔尖，保留独立纸纹。亮片的边缘和浓淡为近似效果，副笔与随机深度无法单独调整。';
      if (outcome.reason === 'secondary-color') return prefix +
        '已合成亮度笔尖，副笔按中性灰近似，不能随画世界当前辅助色或笔压改变。';
      if (outcome.route === 'bake') {
        const percent = Number.isFinite(outcome.alphaRatio) ? '（笔尖像素 Alpha 总量为仅主笔的 ' +
          (outcome.alphaRatio * 100).toFixed(1) + '%，不等于实际出墨量）' : '';
        return prefix + '仅静态合成主副笔尖，未保留独立副笔及其动态' + percent + '。';
      }
      if (outcome.reason === 'disabled') return prefix + '已关闭近似合成，只保留主笔。';
      if (outcome.reason === 'empty') return prefix + '静态合成会产生全透明笔尖，已保留主笔。';
      if (outcome.reason === 'identity-rebuild') return prefix + '组内笔刷身份重建时仅写出主笔。';
      return prefix + '缺少可用的副笔尖图像，只保留主笔。';
    }

    function noteGoPaintDual(result, brush, outcome) {
      if (!outcome) return result;
      result.goPaintDualOutcome = outcome;
      const warning = goPaintDualWarning(brush, outcome);
      if (warning) result.warnings = (result.warnings || []).concat(warning);
      return result;
    }

    // MuMu 3.5 and GoPaint 16: a cropped, rotated rectangle was stretched
    // to a square. Keep the bitmap and its transparent perimeter intact.
    // Modes 2/3 still use the static angle, not native dynamic rotation.
    function bruGraphAngle(brush) {
      return brush.source === 'bru' && brush.tip?.w > 0 && brush.tip.w === brush.tip.h &&
        ((brush.bruRotationMode === 2 && brush.dynamicsControlAngle === 5) ||
         (brush.bruRotationMode === 3 && brush.dynamicsControlAngle === 2));
    }

    // Fixed paper uses the square of an integer slider as its width.
    // Fit a small number of complete repetitions when a single tile
    // would shift the pitch by over 1%. Limit the projected grid both
    // to one pixel per canvas unit and to the requested texture budget.
    function fleckPaper(tracks, opts) {
      const {grain,grainSize:w,period} = tracks;
      let peak = 0;
      for (const value of grain) peak = Math.max(peak,value);
      if (!peak) return;
      // Linear filtering turned bright, isolated particles into a haze
      // at small scales. A peak-relative fourth power preserved highlights
      // and the measured gaps at both 34 and 151 px. Compensate its mean
      // in the stamp, so the transfer is applied exactly once.
      const lut = Uint8Array.from({length:256},(_,i) =>
        Math.round(255*Math.min(1,Math.pow(i/peak,4))));
      const mask = grain.map(v=>lut[v]);
      const mean = mask.reduce((sum,v)=>sum+v,0)/(255*mask.length);
      if (!(mean>0)) return;
      let repeat=1, size=w, scale=period/w;
      if (opts.grainScale == null && opts.prop18?.grainScale == null &&
          opts.prop18?.grainMode == null && !opts.prop18?.grainUsingPaperScale) {
        let best=Infinity;
        const limit=Math.min(1024,opts.maxTextureSize || 2048);
        for (let n=1;n<=10;n++) {
          const side=Math.round(Math.sqrt(period*n))**2;
          if (side>limit) break;
          const error=Math.abs(Math.log(side/(period*n)));
          if (error<best) { best=error; repeat=n; size=side; }
          if (error<.01) break;
        }
        if (repeat===1 || size<64) { repeat=1; size=w; }
        else scale=1;
      }
      function sample(side, n) {
        const rgba = new Uint8Array(4*side*side).fill(255);
        const pick = Uint32Array.from({length:side},(_,x)=>Math.floor((x+.5)*n*w/side)%w);
        let ink=0;
        for (let i=0;i<side;i++) for (let j=0;j<side;j++) {
          const a=mask[pick[i]*w+pick[j]], offset=(i*side+j)*4;
          rgba[offset]=rgba[offset+1]=rgba[offset+2]=a;
          ink+=a;
        }
        if (ink) return {w:side,h:side,rgba};
      }
      let tile=sample(size,repeat);
      if (!tile && repeat>1) { tile=sample(w,1); scale=period/w; }
      if (tile) return {tile,mean,scale};
    }

    // A soft BRU primary is accumulated before the Color Burn operation.
    // Balance the horizontal and vertical optical depths at the original
    // spacing, keeping the paper as a separate, canvas-anchored resource.
    function burnStamp(brush, opts) {
      if (opts.grainMode === 'tip') return;
      const flecks = bruBurnFleckPaper(brush,opts);
      if (!flecks && !bruBurnPaper(brush,opts)) return;
      const size = Math.min(2048, Math.ceil(Math.max(64,brush._grainRgba.w,brush.sizePx)));
      const tracks = flecks ? bruBurnFleckProfiles(brush,size) : bruBurnProfiles(brush,size);
      if (!tracks) return;
      const paper = flecks && fleckPaper(tracks,opts);
      if (flecks && !paper) return;
      const mean = flecks ? paper.mean : tracks.grain.reduce((a,v)=>a+v,0)/(255*tracks.grain.length);
      if (!(mean>0)) return;
      const depth = v => -Math.log(Math.max(flecks ? .001 : .01,1-v/mean));
      const x = tracks.vertical.map(depth), y = tracks.horizontal.map(depth);
      const sum = a => a.reduce((s,v)=>s+v,0);
      const norm = Math.sqrt(sum(x)*sum(y));
      if (!(norm>0)) return;
      const factor = size*(brush.spacingPct/100)/norm;
      const rgba = new Uint8Array(4*size*size).fill(255);
      let ink = 0;
      for (let i=0;i<size;i++) for (let j=0;j<size;j++) {
        const value = Math.round(-255*Math.expm1(-factor*y[i]*x[j]));
        rgba[(i*size+j)*4+3] = value;
        ink += value;
      }
      if (!ink) return;
      const opacity = brush.opacity ?? 1;
      const projected = {...brush, tip:{w:size,h:size,rgba}, bruProceduralTip:false, _bruFullStamp:true,
        opacity:opacity*opacity, dualOn:false, dualBrush:undefined, dualTip:undefined, dualSubBrush:undefined,
        _gopaintCanvasGrain:true,
        ...(flecks ? {grain:paper.tile, _grainRgba:paper.tile, textureInverted:false, textureBrightness:0,
          textureContrast:0, textureDepth:1, grainDepthJitter:0, textureScale:paper.scale, _gopaintFlecks:true}
          : {textureInverted:true,
            textureDepth:brush._rawState.textureDepth})};
      // A dynamic child cannot stand in for two primary axes. A verified
      // flow-only primary still has its own endpoints. Drop the baked link
      // so the writer can read that range instead of assuming full pressure.
      const sub = brush.dualSubBrush;
      const childTransfer = sub.pressureOpacity || sub.pressureFlow || sub.dynamicsControlOpacity || sub.dynamicsControlFlow;
      if (childTransfer && !ir.bruFlowTransfer(brush)?.flowOnly) return projected;
      return ir.separateFlowAxes({...projected, bruDualEnabled:false, bruDualRefUuid:undefined});
    }

    // In a single-channel destination we cannot bind the secondary
    // colour to the user's palette. Use a neutral half-tone for that
    // layer, preserving the luminance of the foreground independently.
    function secondaryStamp(b, opts) {
      const sub = b.dualSubBrush, link = b.dualBrush, state = b._rawState;
      if (!state?._bruTintPair || opts.noDualBake || opts.dualBake === false || opts.fidelity === false ||
          !gobrushWrite.alignedBruLayers(b) || !b.bruShapeRgbOpacity || sub.bruShapeRgbOpacity ||
          b.hasTexture || sub.hasTexture || b.dualBlendMode !== 'normal' || link.blend !== 'normal' ||
          sub.bruShapeInverted || sub.colorPressureSecondary !== 1 || sub._rawState?.colorPressureSecondary !== 1 ||
          !b.bruDualRefUuid || sub.pkgId !== b.bruDualRefUuid || link.spacing !== sub.spacingPct ||
          !b.tip.rgba || !b.dualTip.rgba || !b._rawTipPng || !b.dualTip.raw ||
          util.md5(b._rawTipPng) !== b.oldTexId?.toLowerCase() ||
          util.md5(b.dualTip.raw) !== sub.oldTexId?.toLowerCase() ||
          util.brushFingerprint({tip:b.tip,dualTip:b.dualTip}) !== state._bruTintPair ||
          (sub.tip !== b.dualTip && util.brushFingerprint({tip:b.tip,dualTip:sub.tip}) !== state._bruTintPair))
        return;
      const main = bruCoverage(b,b.tip);
      if (!main) return;
      const {w,h}=b.tip, rgba=new Uint8Array(4*w*h).fill(255);
      for (let o=3;o<rgba.length;o+=4) {
        const a=main(o-3);
        rgba[o]=Math.round(a + (255-a) * .5 * b.dualTip.rgba[o]/255);
      }
      return {...b, tip:{w,h,rgba}, bruShapeRgbOpacity:false, dualOn:false, dualBrush:undefined,
        dualTip:undefined, dualSubBrush:undefined};
    }

    // A BRU scatter radius spans both sides of the path. GoPaint uses a
    // nonlinear jitter slider and deposits one flattened shape at a time.
    // Measured on 120 px stamps. Limit the correction to native controls
    // with independent evidence; user-specified export values always win.
    function bruScatterSettings(b, opts) {
      const base = b._rawState;
      if (b.source !== 'bru' || b.bruVersion !== 8 || !base || !b._rawMeta?.length ||
          !b.scatterOn || !b.hasTexture || !b.bruTexturePerTip || b._nativeArchiveBackup ||
          b._carriedProcreateGrain || b._procreateDualBridge || b.bruShapeInverted ||
          opts.fidelity === false || opts.noTextureBake || opts.grainMode === 'tip') return opts;
      for (const key of ['scatterOn','scatterPct','scatterBothAxes','scatterCount','spacingPct',
          'angleJitterDeg','sizeJitterPct','flowPct','hasTexture','textureInverted','texAssetId'])
        if (base[key] !== b[key]) return opts;
      let jitter, spacing, flow;
      if (b._bruNativePositionScatterOnly && b.bruProceduralTip && b.textureInverted &&
          b.dualOn && b.dualBlendMode === 'hardMix' && b.bruTextureBlendMode === 2 &&
          b.bruDualBlendMode === 8 && b.dualSubBrush?.source === 'bru' && b.dualBrush?.enabled &&
          !b.dualSubBrush.scatterOn && b.scatterBothAxes && b.scatterCount === 3 && !b.angleJitterDeg &&
          b.spacingPct >= 20 && b.spacingPct <= 30 && b.scatterPct >= 175 && b.scatterPct <= 235 &&
          !opts.noDualBake && opts.dualBake !== false) {
        // Three-position Hard Mix group at 207%: jitter 103 gave nearly
        // 500 px of ink spread instead of 284. Jitter 69 restores the span.
        jitter = 4.8*Math.sqrt(b.scatterPct);
        spacing = 7.2*Math.sqrt(b.spacingPct);
      } else if (!b.dualOn && !b.dualTip && b._bruNativeBuiltinTipState && b.tip?.rgba &&
          !b.scatterBothAxes && b.scatterCount === 1 && b.bruRotationMode === 1 &&
          b.angleJitterDeg === 180 && b.spacingPct >= 60 && b.spacingPct <= 85 &&
          b.scatterPct >= 80 && b.scatterPct <= 110 && b.flowPct > .3 && b.flowPct <= .5 &&
          b.colorDynamicsOn && b.colorPerTip && b.colorJitterVal > .5 && !b.textureInverted &&
          util.brushFingerprint({tip:b.tip}) === b._bruNativeBuiltinTipState) {
        // With a full random rotation, low flow and a separate lightness
        // jitter, the destination applies a second attenuation to each dab.
        jitter = 5.3*Math.sqrt(b.scatterPct);
        spacing = 7.9*Math.sqrt(b.spacingPct);
        flow = 2*b.flowPct;
      } else return opts;
      const tuned = {...opts};
      if (opts.jitterPct === undefined && opts.prop18?.strokeJitter === undefined)
        tuned.jitterPct = Math.round(jitter);
      if (!(opts.spacingOverride > 0) && opts.prop18?.strokeSpacing === undefined)
        tuned.spacingOverride = Math.round(spacing);
      if (flow !== undefined && opts.flowPct === undefined && opts.prop18?.renderingFlow === undefined)
        tuned.flowPct = flow;
      return tuned;
    }

    // A raw edit to spacing, flow, colour or grain must not switch the
    // geometry backend. Keep the original precedence for explicit shape
    // and size axes, including zero-valued native overrides.
    function overridesTipGeometry(opts) {
      return !!opts?.prop18 && Object.keys(opts.prop18).some(key =>
        key.startsWith('shape') || key === 'propertiesMaxSize' ||
        key === 'propertiesMinSize' || key === 'pencilPressureSize');
    }

    function procreatePathFrame(b, opts) {
      return b.source === 'procreate' && b._rawArchive && !b._bruExtra && !b._nativeArchiveBackup &&
        b.tipSource === 'shape' && b.tip?.w > 0 && b.tip.w === b.tip.h &&
        b._params?.shapeRotation === 1 && !b._params.shapeAzimuth && !b.shapeInverted &&
        b.dynamicsControlAngle === 6 && b.bruRotationMode === 1 && (b.roundness ?? 100) === 100 &&
        !b.dualOn && !b.dualSubBrush && !b.flipX && !b.flipY && !b.flipXJitter && !b.flipYJitter &&
        !b.angleJitterDeg && !b.roundnessJitterPct && !overridesTipGeometry(opts) && opts.grainMode !== 'tip';
    }

    function goPaintEditableForeignTip(brush, opts) {
      const angle = brush.angle === undefined ? 0 : brush.angle;
      const roundness = brush.roundness === undefined ? 100 : brush.roundness;
      if (!Number.isFinite(angle) || !Number.isFinite(roundness) || roundness < 5 || roundness > 100 ||
          (angle % 360 === 0 && roundness === 100)) return false;
      const sampled = hasTipPixels(brush.tip);
      // These readers expose geometry separately from the synthesized round mask.
      const procedural = !brush.tip && (brush.source === 'krita' ||
        (brush.source === 'painter' && brush._painterXml && !brush._painterNib) ||
        (brush.source === 'prbr' && brush._rawPrbrProps));
      if (!sampled && !procedural) return false;
      // A validated single CSP bitmap stores random rotation independently
      // of the static angle and compression. Keep its editable geometry.
      const cspRotation = (brush.source === 'csp' || brush.source === 'mtd') && brush._cspStroke?.randomTip &&
        brush.angleJitterDeg <= 180;
      if (brush.dualOn || brush.dualSubBrush || brush.flipX || brush.flipY || brush.flipXJitter || brush.flipYJitter ||
          ((brush.bruRotationMode || brush.dynamicsControlAngle) && !bruGraphAngle(brush)) || brush.dynamicsControlRoundness ||
          (brush.angleJitterDeg > 0 && !cspRotation) || brush.roundnessJitterPct > 0 ||
          opts?.grainMode === 'tip' || overridesTipGeometry(opts)) return false;
      // 只接已分离原生位图和静态几何的入口。组合笔尖、动态旋转和从往返标记复原的图先保持旧路。
      if (brush.source === 'abr') return !!brush._rawSample;
      if (brush.source === 'bru') return !!brush._rawMeta && !brush.bruShapeInverted &&
        !brush._nativeArchiveBackup && !brush._carriedProcreateGrain && !brush._procreateDualBridge;
      if (brush.source === 'procreate') {
        const params = brush._params;
        return !!brush._rawArchive && brush.tipSource === 'shape' && !brush._bruExtra && !brush.shapeInverted &&
          !!params && !params.shapeRotation && !params.shapeAzimuth &&
          (params.shapeOrientation === undefined || params.shapeOrientation === 1);
      }
      // For static tips the same untransformed mask enters the shape PNG.
      // Krita procedural tips are synthesized at full roundness by withTipRGBA.
      // Keep native GoPaint, inversions and already composed tips on their own path.
      if (brush.source === 'gopaint' || brush.shapeInverted || brush._rawGobrush ||
          brush._nativeArchiveBackup || brush._bruSyntheticShape) return false;
      return !!procedural || brush.source === 'krita' || brush.source === 'csp' || cspRotation ||
        (sampled && !brush._rawFile && !brush._rawArchive && !brush._rawMeta);
    }

    // GoPaint's shape writer copies the final tip alpha to all four PNG
    // channels. Compare after the same transform and size limit on both paths.
    function goPaintDualDelta(main, baked) {
      let equal = main.w === baked.w && main.h === baked.h;
      if (equal && main.rgba === baked.rgba) return {route:'noEffect',reason:'pixel-identical'};
      let base = 0, sum = 0;
      for (let i = 3; i < main.rgba.length; i += 4) base += main.rgba[i];
      for (let i = 3; i < baked.rgba.length; i += 4) {
        const a = baked.rgba[i];
        sum += a;
        if (equal && a !== main.rgba[i]) equal = false;
      }
      if (equal) return {route:'noEffect',reason:'pixel-identical'};
      if (base > 0 && sum === 0) return {route:'main',reason:'empty'};
      return {route:'bake', ...(base > 0 ? {alphaRatio:sum / base} : {})};
    }

    // 独立确认副层确实是原生的全量路径跟随开关，不把部分旋转、侧旋或镜像组合当成 0/100。
    function goPaintNativeSubFollow(bytes, uuid) {
      if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid || '')) return undefined;
      try {
        const file = 'brush_' + uuid.toLowerCase() + '.info';
        const entries = zip.read(bytes).filter(e => !e.dir && e.name.toLowerCase() === file);
        if (entries.length !== 1) return undefined;
        const {meta, values} = gobrush.extractProps(entries[0].data());
        const axis = meta.shapeRotation, current = values.shapeRotation;
        if (axis?.type === 'VALUE' && axis.group === 'shapeAction' && axis.min === -100 && axis.max === 100 &&
            (current === 0 || current === 100) &&
            ['shapeControl','shapeAzimuth','shapeFixRollAngle','shapeFlipX','shapeFlipY'].every(k => values[k] === 0)) return current;
      } catch (e) { /* 无法验证原生控制，保持此前的兼容路径。 */ }
      return undefined;
    }

    function goPaintSubFollowOnly(brush, baseline, opts) {
      const sub = brush.dualSubBrush, pair = brush.dualBrush, before = sub?.gopaintPropBase;
      if (!before || !pair || opts.dualBake === false || opts.noDualBake === true ||
          (opts.sizeScale !== undefined && Number(opts.sizeScale) !== 1) ||
          (opts.canvasDpi !== undefined && Number(opts.canvasDpi) !== 300) ||
          ['pressure','pressureCurve','pressureCurves','maxSizePct','minSizeRatio','minOpacityRatio',
            'opacity','flowPct','textureDepth','grainScale','scatter','scatterScale','jitterPct','falloffPct']
            .some(k => opts[k] !== undefined)) return null;
      const original = before.bruRotationMode;
      if (!(original === 1 ? before.dynamicsControlAngle === 6 :
          original === 0 && (before.dynamicsControlAngle === undefined || before.dynamicsControlAngle === 0))) return null;
      const to = original === 1 ? {bruRotationMode:0,dynamicsControlAngle:0} : {bruRotationMode:1,dynamicsControlAngle:6};
      let touched = false;
      for (const layer of [sub, pair]) {
        for (const key of Object.keys(to)) {
          if (layer[key] === before[key]) continue;
          if (layer[key] !== to[key]) return null;
          touched = true;
        }
      }
      const from = {bruRotationMode:original,dynamicsControlAngle:before.dynamicsControlAngle};
      if (!touched || brush._rawBrushState !== util.brushFingerprint({
        ...baseline, dualSubBrush:{...sub,...from}, dualBrush:{...pair,...from}
      })) return null;
      if (goPaintNativeSubFollow(brush._rawGobrush, sub._gopaintSubUuid) !== original * 100) return null;
      return {subRotation:to.bruRotationMode * 100};
    }

    function goPaintImagesWithinCap(brush, opts) {
      opts = opts || {};
      const maxShape = Math.max(1, Math.min(2048, opts.maxTipSize || opts.tipSize || 2048));
      const maxGrain = Math.max(1, Math.min(2048, opts.maxTextureSize || 2048));
      const shapes = [brush.tip, brush.dualTip, brush.dualSubBrush && brush.dualSubBrush.tip];
      const grains = [brush.grain, brush.dualSubBrush && brush.dualSubBrush.grain];
      if (shapes.some(img => img && img.w > 0 && img.h > 0 && Math.max(img.w, img.h) > maxShape)) return false;
      if (grains.some(img => img && img.w > 0 && img.h > 0 && Math.max(img.w, img.h) > maxGrain)) return false;
      return true;
    }

    function goPaintOptsAllowPassthrough(brush, opts) {
      opts = opts || {};
      if (!rawBrushUnchanged(brush, opts)) return false;
      if (opts.grainScale !== undefined || opts.noTextureBake === true || opts.preserveRaw === false) return false;
      if (opts.opacity !== undefined || opts.jitterPct !== undefined || opts.falloffPct !== undefined ||
          opts.maxSizePct !== undefined) return false;
      if (opts.scatterScale !== undefined && Number(opts.scatterScale) !== 1) return false;
      if (opts.canvasDpi !== undefined && Number(opts.canvasDpi) !== 300) return false;
      if (opts.pressureMode === 'on' || opts.pressureMode === 'off') return false;
      if (opts.dualBake === false || opts.noDualBake === true) return false;
      return goPaintImagesWithinCap(brush, opts);
    }

    // 手动要求重建时也先保护已验证的原生双层，但只允许不需要更换素材的操作。
    // 显式逐层换图或镜像等编辑不能用原容器覆盖；最终检查由写端对原始 ZIP 执行。
    function goPaintNativeDualStructureCandidate(brush, opts) {
      opts = opts || {};
      if (brush.source !== 'gopaint' || !brush._rawGobrush?.length || !brush._rawBrushState ||
          !brush.dualOn || brush.dualBrush?.enabled === false || !hasTipPixels(brush.dualTip) ||
          !hasTipPixels(brush.tip) || !hasTipPixels(brush.dualSubBrush?.tip) ||
          !brush.dualSubBrush?._gopaintSubUuid || brush.gopaintProps?.doubleBrushSwitch !== 1 ||
          !brush.gopaintPropBase || (!opts.forceRebuild && opts.fidelity !== false) ||
          opts.noTextureBake === true || opts.grainBake === false || opts.grainMode !== undefined ||
          opts.preserveRaw === false || opts.prop18 !== undefined || opts._goNativeDualUuidTaken ||
          brush.textureInverted ||
          !Number.isFinite(brush.spacingPct) || brush.spacingPct < 0 || brush.spacingPct > 100 ||
          opts.spacingOverride > 100) return null;
      if (!goPaintImagesWithinCap(brush, opts)) return null;
      const base = brush.gopaintPropBase;
      const baseline = {...brush, name:base.name, spacingPct:base.spacingPct};
      // 原有改名/主间距规则不变；新的例外只接受明确改过的副笔方向。
      if (brush._rawBrushState === util.brushFingerprint(baseline)) return {};
      return goPaintSubFollowOnly(brush, baseline, opts);
    }

    function patchAsciiEqualBytes(buf, oldStr, newStr) {
      const a = util.utf8Encode(oldStr), b = util.utf8Encode(newStr);
      if (!a.length || a.length !== b.length) return buf;
      const out = new Uint8Array(buf);
      const aLow = new Uint8Array(a.length);
      for (let i = 0; i < a.length; i++) aLow[i] = (a[i] >= 65 && a[i] <= 90) ? a[i] + 32 : a[i];
      for (let i = 0; i <= out.length - a.length; i++) {
        let hit = true;
        for (let j = 0; j < a.length; j++) {
          let c = out[i + j];
          if (c >= 65 && c <= 90) c += 32;
          if (c !== aLow[j]) { hit = false; break; }
        }
        if (hit) {
          out.set(b, i);
          i += a.length - 1;
        }
      }
      return out;
    }

    function rekeyGoPaintSubUuid(bytes, mainUuid, oldSubUuid) {
      if (!bytes || !bytes.length || !oldSubUuid || typeof oldSubUuid !== 'string') return null;
      const cleanOld = oldSubUuid.trim();
      if (!/^[0-9a-f-]{16,64}$/i.test(cleanOld)) return null;
      const rawUuid = (util.uuid ? util.uuid() : (Date.now().toString(16) + Math.random().toString(16).slice(2))).toLowerCase();
      let newSub = cleanOld.indexOf('-') >= 0 ? rawUuid : rawUuid.replace(/-/g, '');
      while (newSub.length < cleanOld.length) newSub += '0';
      newSub = newSub.slice(0, cleanOld.length);
      if (newSub.toLowerCase() === cleanOld.toLowerCase() || (mainUuid && newSub.toLowerCase() === String(mainUuid).toLowerCase())) {
        const flip = newSub[0] === 'a' ? 'b' : 'a';
        newSub = flip + newSub.slice(1);
      }
      const nameRe = new RegExp(cleanOld.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig');
      try {
        const entries = zip.read(bytes).filter(e => !e.dir).map(e => ({
          name: e.name.replace(nameRe, newSub),
          data: /\.(info|json)$/i.test(e.name) ? patchAsciiEqualBytes(e.data(), cleanOld, newSub) : e.data()
        }));
        return zip.writeGopaint(entries, mainUuid || newSub);
      } catch (_) {
        return null;
      }
    }

    /** 天生会画（GoPaint）原生 .gobrush：ZIP含独立shape/grain、内嵌资源及快照。 */
    function makeGoPaintBrush(brush, opts) {
      opts = opts || {};
      const fileName = (sanitizeName(brush.name || 'brush', 0) || 'brush') + '.gobrush';
      const needRekeySub = !!(opts._goNativeDualUuidTaken && brush.dualOn);
      const subUuid = brush.dualSubBrush && brush.dualSubBrush._gopaintSubUuid;
      // 还原优先：源就是 .gobrush 时原样输出；同组重复原生双笔则同步重铸副笔 UUID，避免两支共享副笔冲突
      if (brush._rawGobrush && brush._rawGobrush.length &&
          goPaintOptsAllowPassthrough(brush, opts)) {
        const outBytes = needRekeySub
          ? rekeyGoPaintSubUuid(brush._rawGobrush, brush.gopaintUuid, subUuid)
          : new Uint8Array(brush._rawGobrush);
        if (outBytes) {
          return noteGoPaintDual({ bytes:outBytes, fileName, uuid:brush.gopaintUuid, count:1, passthrough:true },
            brush, goNativeDualOutcome(brush, 'passthrough'));
        }
      }
      /* 【第303轮】改过参数的原生 .gobrush 优先原位改写：未改笔尖/纹理图且未 forceRebuild 时，
         直接原位改写主 brush_<uuid>.info 里的 0xb0 参数块与 0xc0 属性块，逐字节保住 0xd0
         高分辨率资源载荷、副笔刷 .info、滑块上下限元数据（0x15）与原 UUID，不再整份重建。 */
      const goBase = brush.source === 'gopaint' && brush.gopaintProps && brush.gopaintPropBase;
      const canPatchNative = !!(
        brush._rawGobrush && brush._rawGobrush.length &&
        !opts.forceRebuild && opts.fidelity !== false &&
        opts.preserveRaw !== false &&
        opts.noTextureBake !== true && opts.grainMode !== 'tip' &&
        !brush.textureInverted &&
        goPaintImagesWithinCap(brush, opts) &&
        (goBase && goBase.angle !== undefined || !brush.angle) &&
        (goBase && goBase.roundness !== undefined || brush.roundness === undefined || brush.roundness === 100) &&
        (!brush._rawTipState || brush._rawTipState === util.brushFingerprint({ tip: brush.tip })) &&
        (!brush._rawGrainState || brush._rawGrainState === util.brushFingerprint({ grain: brush.grain })) &&
        (!brush._rawDualTipState || brush._rawDualTipState === util.brushFingerprint({ dualTip: brush.dualTip, subTip: brush.dualSubBrush && brush.dualSubBrush.tip })) &&
        (!brush._rawDualGrainState || brush._rawDualGrainState === util.brushFingerprint({ grain: brush.dualSubBrush && brush.dualSubBrush.grain }))
      );
      if (canPatchNative) {
        const patched = gobrushWrite.makeGobrush(brush, Object.assign({}, opts, { _patchNative: true }));
        if (patched && patched.nativePatched) {
          const outBytes = needRekeySub
            ? rekeyGoPaintSubUuid(patched.bytes, patched.uuid, subUuid)
            : patched.bytes;
          if (outBytes) {
            return noteGoPaintDual({ bytes:outBytes, fileName, uuid:patched.uuid, count:1, nativePatched:true,
              ...(patched.warnings && patched.warnings.length ? { warnings:patched.warnings } : {}) },
              brush, goNativeDualOutcome(brush, 'patch'));
          }
        }
      }
      const nativeStructure = goPaintNativeDualStructureCandidate(brush, opts);
      if (nativeStructure) {
        const settings = { ...opts, maxTipSize:opts.maxTipSize || opts.tipSize, _verifyNativeDual:true };
        const retained = gobrushWrite.makeGobrush(brush, settings);
        // 有意修改的方向必须已写进副层，不能仅因保住 ZIP 结构就报告成功。
        if (retained && retained.nativePatched && (nativeStructure.subRotation === undefined ||
            goPaintNativeSubFollow(retained.bytes, brush.dualSubBrush._gopaintSubUuid) === nativeStructure.subRotation)) {
          return noteGoPaintDual({bytes:retained.bytes, fileName, uuid:retained.uuid, count:1, nativePatched:true,
            ...(retained.warnings && retained.warnings.length ? { warnings:retained.warnings } : {})},
            brush, goNativeDualOutcome(brush, 'retained-structure'));
        }
      }
      /* 仅当确实无法原位改写而走整份重建（如 forceRebuild、改动了笔尖/纹理/翻转，
         或原 .info 结构异常）时，才发出整份重建告警。 */
      const rebuildingNative = !!(brush._rawGobrush && brush._rawGobrush.length);
      // 目标的原生图表和素材分存：能独立表达的固定角度/圆度不栅格化。
      // 显式镜像、双笔与未校正的组合仍按旧路走，避免改变变换次序。
      // BRU f99 on a procedural tip can make the texture itself the stamp.
      // For the reverse-texture option f29, only an independent grain layer
      // is reversed. Apply the raw dab once (native references, r220/222).
      const tinted = secondaryStamp(brush,opts);
      if (tinted) return noteGoPaintDual(makeGoPaintBrush(tinted,opts),brush,{route:'bake',reason:'secondary-color'});
      opts = bruScatterSettings(brush,opts);
      const projected = burnStamp(brush,opts);
      if (projected) {
        const made = makeGoPaintBrush(projected,opts);
        return noteGoPaintDual(made,brush,{route:'bake',reason:projected._gopaintFlecks ? 'burn-flecks' : 'color-burn'});
      }
      const fixedPair = fixedBruTexture(brush, opts);
      let dabBaked = false;
      if (!fixedPair && usesBruDabTexture(brush, opts) && brush.textureInverted && opts.grainMode !== 'tip' &&
          !brush._nativeArchiveBackup && !brush._carriedProcreateGrain && !brush.bruShapeInverted) {
        const raw = textureGray({...brush, textureInverted:false});
        if (raw && raw.gray.some(Boolean)) {
          // Sample the f99 tile at the original spacing, around the dab
          // center, before any sub-brush or aspect transform. Do not
          // re-rasterize a unit-scale stamp or write a second grain layer.
          const scale = brush.textureScale;
          const repeat = scale > 0 && Number.isFinite(scale) && scale !== 1;
          const cap = Math.max(64, Math.min(2048, Math.floor(opts.maxTipSize || opts.tipSize || 2048)));
          const side = Math.min(cap, Math.ceil(Math.max(64, raw.w, raw.h, brush.maxSizePx || 0, brush.sizePx || 0)));
          let mask = repeat ? bruDabMask(raw, side, scale) : raw.gray;
          // A magnified empty part of an otherwise usable stamp must not
          // turn an entire brush transparent.
          if (repeat && !mask.some(Boolean)) mask = raw.gray;
          const w = mask === raw.gray ? raw.w : side, h = mask === raw.gray ? raw.h : side;
          const rgba = new Uint8Array(mask.length * 4).fill(255);
          for (let i=0; i<mask.length; i++) rgba[4*i+3] = mask[i];
          brush = {...brush, tip:{w,h,rgba}, hasTexture:false, textureInverted:false,
            grain:null, textureDepth:0, textureBrightness:0, textureContrast:0};
          dabBaked = true;
        }
      }
      const foreignGraph = goPaintEditableForeignTip(brush, opts);
      const keepGraph = foreignGraph || !!goBase;
      const tipOpts = {...opts, maxTipSize:opts.maxTipSize || 2048};
      // GoPaint writes coverage, not a colored Shape. An explicit native
      // BRU RGB-to-alpha switch makes RGB part of that coverage. Use the
      // verified mask path (including the all-black RGB/alpha fallback)
      // only for an ordinary single tip, not inverse/dual or return assets.
      const explicitBruRgb = brush.source === 'bru' && brush.bruShapeRgbOpacity === true &&
        !brush.bruShapeInverted && !brush.dualOn && !brush._carriedProcreateGrain && !brush._nativeArchiveBackup;
      // A BRU stamp is sized by its whole square, including transparent
      // margins. For path-following tips the fixed angle is baked first.
      const keepFrame = gobrushWrite.alignedBruLayers(brush) || procreatePathFrame(brush, opts) ||
        brush.source === 'bru' && !brush.dualOn && !brush.dualSubBrush &&
        !brush._nativeArchiveBackup && !brush._carriedProcreateGrain && !brush.bruShapeInverted &&
        brush.tip?.w > 0 && brush.tip.w === brush.tip.h && (brush.roundness ?? 100) === 100 &&
        (brush.bruRotationMode === 1 || brush.dynamicsControlAngle === 6);
      const tipFlags = {transform:!keepGraph, nativeGeometry:keepGraph, maskOnly:explicitBruRgb, areaMask:true, keepFrame};
      const tipSource = brush.source !== 'gopaint' && opts.fidelity !== false ? expandTinySquareTip(brush, tipOpts) : brush;
      let b2, dualOutcome;
      if (brush.dualOn) {
        const main = withTipRGBA(tipSource, tipOpts, {...tipFlags, dual:false});
        if (opts.dualBake === false || opts.noDualBake === true) {
          b2 = main;
          dualOutcome = {route:'main',reason:'disabled'};
        } else if (!hasTipPixels(brush.dualTip)) {
          b2 = main;
          dualOutcome = {route:'main',reason:'missing-tip'};
        } else {
          b2 = withTipRGBA(tipSource, tipOpts, tipFlags);
          dualOutcome = goPaintDualDelta(main.tip, b2.tip);
          if (b2._bruContinuousBurn) dualOutcome={...dualOutcome,route:'bake',reason:'continuous-burn'};
          if (dualOutcome.reason === 'empty') b2 = main;
        }
      } else b2 = withTipRGBA(tipSource, tipOpts, tipFlags);
      // transform:true 已把固定镜像烘进像素；清掉字段，防止 writer 再写 shapeFlipX/Y 造成二次翻转。
      if (!keepGraph) {
        const bakedFlip = !!(b2.flipX || b2.flipY);
        b2 = Object.assign({}, b2, { flipX: false, flipY: false, _gopaintBakedFlipSource: bakedFlip || undefined });
      }
      if (goBase && !keepGraph) b2 = Object.assign({}, b2, { angle: 0, roundness: 100 });
      const texture = dabBaked || opts.noTextureBake === true ? null : textureGray(b2);
      if (texture && (!b2.grain || b2.textureInverted)) {
        const rgba = new Uint8Array(texture.w * texture.h * 4);
        for (let i = 0; i < texture.gray.length; i++) rgba.set([texture.gray[i], texture.gray[i], texture.gray[i], 255], i * 4);
        b2 = Object.assign({}, b2, { grain: { w: texture.w, h: texture.h, rgba: rgba } });
      }
      b2 = Object.assign({}, b2, { hasTexture: !!brush.hasTexture && opts.noTextureBake !== true && (!!texture || opts.grainMode === 'tip') });
      if (fixedPair && b2.grain && b2.hasTexture) {
        // The source applies opacity to both layers (46% → 54/255; the
        // main alone peaks at 116/255). The secondary clips lateral scatter.
        // The fixed GoPaint grain already has its RGB polarity reversed.
        const opacity = b2.opacity ?? 1;
        b2 = {...b2, textureDepth:1,
          textureContrast:brush.textureContrast ?? 0, _gopaintCanvasGrain:true,
          opacity:opacity * opacity};
        if (!brush.dualSubBrush.scatterOn && opts.jitterPct === undefined)
          opts = {...opts, jitterPct:0};
      }
      // Keep a fixed iPad grain on the canvas. With a moving grain the
      // overlapping deposits can obscure practically all midtones. Pass
      // the mode independently of prop18 so the native size fitting stays on.
      const paper = b2.hasTexture && b2.grain && opts.grainMode === undefined &&
        opts.prop18?.grainMode === undefined ? fixedGrainScale(brush) : undefined;
      if (paper !== undefined && b2.grain.w === brush._grainRgba.w && b2.grain.h === brush._grainRgba.h)
        b2 = {...b2, textureScale:paper, _gopaintCanvasGrain:true};
      if (b2.source !== 'gopaint') b2 = angleControlAliases(b2);
      const made = gobrushWrite.makeGobrush(b2, opts, foreignGraph, brush);
      const nativeWarnings = rebuildingNative ? ['天生会画：改过参数的原生 .gobrush 会整份重建——' +
        '容器内原始资源（brush_*.info 原始载荷、高分辨率 shape/grain）不保留，' +
        (made.nativeSizeRangeRetained ? '保留了原生尺寸滑块范围，' : '尺寸滑块范围采用兼容重建的默认范围，') +
        'UUID 会换新（App 里会多一支）；' +
        '只想保原样请不改参数直接导出，或用「原样导出」'] : null;
      const out = { bytes: made.bytes, fileName:fileName, uuid:made.uuid, count: 1 };
      if (nativeWarnings) out.warnings = nativeWarnings.concat(made.warnings || []);
      else if (made.warnings && made.warnings.length) out.warnings = made.warnings;
      if (foreignGraph && bruGraphAngle(brush)) {
        const control = brush.bruRotationMode === 2 ? '初始方向' : '笔压';
        out.warnings = (out.warnings || []).concat('天生会画「' + sanitizeName(brush.name || 'brush', 0, true) +
          '」：按原笔尖外框保留固定角度，' + control + '驱动的旋转未转换。');
      }
      return noteGoPaintDual(out, brush, dualOutcome);
    }

    /** 整个笔刷集 -> 单个 .gobrushes 文件（GoPaint 原生笔刷组） */
    function makeGoPaintGroup(brushList, opts) {
      opts = opts || {};
      const rawGroup = brushList.length && brushList[0]._rawGoGroup;
      const groupName = opts.groupName || (rawGroup && rawGroup.name) ||
        (brushList.length && brushList.every(function (b) { return b.group === brushList[0].group; }) && brushList[0].group) || '笔刷组';
      const fileName = (sanitizeName(String(groupName), 0) || '笔刷组') + '.gobrushes';
      // 还原优先：整组来自同一个 .gobrushes 时原样输出
      if (rawGroup && rawGroup.count === brushList.length && groupName === rawGroup.name &&
          brushList.every(function (b, i) { return b._rawGoGroup === rawGroup && b._rawGoIndex === i && goPaintOptsAllowPassthrough(b, opts); })) {
        const goPaintDualOutcomes = brushList.map(b => goNativeDualOutcome(b, 'passthrough'));
        const warnings = brushList.map((b, i) => goPaintDualWarning(b, goPaintDualOutcomes[i])).filter(Boolean);
        return {bytes:new Uint8Array(rawGroup.bytes), fileName, count:brushList.length, passthrough:true,
          goPaintDualOutcomes, ...(warnings.length ? {warnings:[...new Set(warnings)]} : {})};
      }
      let rebuiltNative = false;
      const goPaintDualOutcomes = Array(brushList.length).fill(null), warnings = new Set();
      const exportedIds = new Set();
      const made = gobrushWrite.makeGobrushes(brushList, Object.assign({}, opts, {
        groupName: groupName,
        _rawGroupBytes: (rawGroup && groupName === rawGroup.name) ? rawGroup.bytes : undefined,
        _rawGroupName: rawGroup ? rawGroup.name : undefined
      }), function (b) {
        // 结构保护使用原主副 UUID；重复主 UUID 仍走已有的重建/改身份规则，不假装原身份不变。
        return makeGoPaintBrush(b, exportedIds.has(b.gopaintUuid) ? {...opts, _goNativeDualUuidTaken:true} : opts);
      }, function (written, i, rebuiltIdentity) {
        exportedIds.add(written.uuid);
        for (const warning of written.warnings || []) warnings.add(warning);
        const b = brushList[i];
        if (b._rawGobrush && b._rawGobrush.length && !written.passthrough && !written.nativePatched) rebuiltNative = true;
        const outcome = rebuiltIdentity && b.dualOn ? {route:'main',reason:'identity-rebuild'} : written.goPaintDualOutcome;
        goPaintDualOutcomes[i] = outcome || null;
        const note = goPaintDualWarning(b, outcome);
        if (note) warnings.add(note);
      });
      const out = {bytes:made.bytes, fileName, count:made.count, goPaintDualOutcomes};
      /* 组内只有存在「无法原位改写而走整份重建的原生笔刷」时才带原生资源警告。 */
      if (rebuiltNative)
        warnings.add('天生会画：整包里有改过的原生笔刷，重建会丢掉它们各自的 brush_*.info 原始载荷与高分辨率 shape/grain，UUID 也会换新');
      if (warnings.size) out.warnings = [...warnings];
      return out;
    }

    /** 整个笔刷集 -> 多个 .gobrush 文件（GoPaint 原生格式） */
    function makeGoPaintSet(brushList, opts) {
      const files = [];
      const names = uniqueNames(brushList);
      const warnings = [];
      const seenWarn = new Set(), goPaintDualOutcomes = [];
      for (let i = 0; i < brushList.length; i++) {
        const b = brushList[i];
        const made = makeGoPaintBrush(b, opts);
        goPaintDualOutcomes.push(made.goPaintDualOutcome || null);
        files.push({ name: names[i] + '.gobrush', data: made.bytes });
        if (made.warnings && made.warnings.length) {
          for (const w of made.warnings) {
            if (!seenWarn.has(w)) { seenWarn.add(w); warnings.push(w); }
          }
        }
      }
      const out = { files:files, count:files.length, goPaintDualOutcomes };
      if (warnings.length) out.warnings = warnings;
      return out;
    }

    return {
      makeGoPaintAbr,
      goPaintEditableForeignTip,
      goPaintNativeDualStructureCandidate,
      makeGoPaintBrush,
      makeGoPaintGroup,
      makeGoPaintSet
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportGopaint: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
