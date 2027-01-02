/* BrushConv pure pixel tip transform, dual-brush bake, and texture/grain bake (browser + node)
 * Extracted from core/convert.js (Round 470) — zero state coupling, pixel-in/pixel-out.
 */
(function (root) {
  "use strict";

  function create(deps) {
    const { ir, hsjModel, util, sampleBilinear, grainValue, textureGray } = deps;
    function isProcreateUiPresetSize(v) {
      return hsjModel.isProcreateUiPresetSize(v);
    }

    /* Apply Photoshop-style angle / roundness / flip to a sampled tip, so the
       transformed appearance is baked into the pixels (画世界Pro does not apply a tip transform).
       Uses an expanded canvas to avoid clipping, then crops to the alpha bounding box. */
    function bakeTipTransform(img, brush, keepFrame) {
      const angle = ((brush.angle || 0) % 360) * Math.PI / 180;
      const round = brush.roundness === undefined ? 1 : Math.max(0.05, Math.min(1, brush.roundness / 100));
      const flipX = !!brush.flipX, flipY = !!brush.flipY;
      const cos = Math.abs(Math.cos(angle)) < 1e-12 ? 0 : Math.cos(angle);
      const sin = Math.abs(Math.sin(angle)) < 1e-12 ? 0 : Math.sin(angle);
      const rotNeeded = Math.abs(sin) > 0.001 || Math.abs(cos - 1) > 0.001;
      if (!rotNeeded && round >= 0.995 && !flipX && !flipY) return img;
      const w = img.w, h = img.h, src = img.rgba;
      // A mirror changes pixel positions, not the brush canvas or its center.
      // Cropping the alpha bounds here would enlarge sparse/off-center stamps.
      if (!rotNeeded && round >= 0.995) {
        const out = new Uint8Array(src.length);
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const i = ((flipY ? h - 1 - y : y) * w + (flipX ? w - 1 - x : x)) * 4;
          out.set(src.subarray(i, i + 4), (y * w + x) * 4);
        }
        return { w, h, rgba: out };
      }
      // required half extents after squash+rotation of the canvas rect
      let maxX = 0, maxY = 0;
      const cx0 = (w - 1) / 2, cy0 = (h - 1) / 2;
      for (const sx of [-cx0, cx0]) {
        for (const sy of [-cy0, cy0]) {
          const sY = sy * round;
          const rx = cos * sx - sin * sY;
          const ry = sin * sx + cos * sY;
          if (Math.abs(rx) > maxX) maxX = Math.abs(rx);
          if (Math.abs(ry) > maxY) maxY = Math.abs(ry);
        }
      }
      let outW = Math.max(w, Math.ceil(maxX * 2) + 3);
      let outH = Math.max(h, Math.ceil(maxY * 2) + 3);
      // Align the two centres on the same pixel lattice. With a padded
      // stamp, rotating around the centre must not turn a dot into a disk.
      if (keepFrame) {
        outW += (outW - w) & 1;
        outH += (outH - h) & 1;
      }
      const ocx = (outW - 1) / 2, ocy = (outH - 1) / 2;
      const out = new Uint8Array(outW * outH * 4);
      let minX = outW, minY = outH, maxBX = -1, maxBY = -1;
      for (let y = 0; y < outH; y++) {
        for (let x = 0; x < outW; x++) {
          let dx = x - ocx, dy = y - ocy;
          if (flipX) dx = -dx;
          if (flipY) dy = -dy;
          // inverse of (squash Y by roundness, then rotate by angle)
          const rx = cos * dx + sin * dy;
          const ry = -sin * dx + cos * dy;
          const sx = rx + cx0;
          const sy = ry / round + cy0;
          const px = sampleBilinear(src, w, h, sx, sy);
          if (px[3] <= 1) continue;
          const o = (y * outW + x) * 4;
          out[o] = px[0]; out[o + 1] = px[1]; out[o + 2] = px[2]; out[o + 3] = px[3];
          if (x < minX) minX = x;
          if (y < minY) minY = y;
          if (x > maxBX) maxBX = x;
          if (y > maxBY) maxBY = y;
        }
      }
      if (maxBX < 0) return img;
      // Retain a centred diameter when all rotated ink fits. Keep the
      // expanded content path if the rotated corners would be cut off.
      if (keepFrame) {
        const left = (outW - w) / 2, top = (outH - h) / 2;
        if (minX >= left && minY >= top && maxBX < left + w && maxBY < top + h) {
          minX = left; minY = top; maxBX = left + w - 1; maxBY = top + h - 1;
        }
      }
      const cw = maxBX - minX + 1, ch = maxBY - minY + 1;
      if (cw === outW && ch === outH) return { w: outW, h: outH, rgba: out };
      const cropped = new Uint8Array(cw * ch * 4);
      for (let y = 0; y < ch; y++) {
        const srcOff = ((minY + y) * outW + minX) * 4;
        cropped.set(out.subarray(srcOff, srcOff + cw * 4), y * cw * 4);
      }
      return { w: cw, h: ch, rgba: cropped };
    }

    /* 转发到 core/ir.js DUAL_BLEND 单一事实源（消除 convert/abr/bru/procreate 四处重复映射表）。 */
    function dualBlendCode(m, source, legacy) {
      return ir.DUAL_BLEND.toBakeFamily(m, source, legacy);
    }
  
    /* 统计双笔刷单层在 256×256 归一化网格上的覆盖率、实心占比与深层核心占比（用于识别
       Procreate 正常模式下的互补双色描边/气泡底板笔刷，避免把前景与底板同色合并成黑块）。 */
    function dualLayerStats256(w, h, getAlpha) {
      const N = 256;
      const opGrid = new Uint8Array(N * N);
      const solidGrid = new Uint8Array(N * N);
      let op = 0, solid = 0;
      for (let y = 0; y < N; y++) {
        const sy = Math.min(h - 1, Math.floor(y * h / N));
        for (let x = 0; x < N; x++) {
          const sx = Math.min(w - 1, Math.floor(x * w / N));
          const a = getAlpha(sx, sy);
          const k = y * N + x;
          if (a >= 32 / 255) { op++; opGrid[k] = 1; }
          if (a >= 220 / 255) { solid++; solidGrid[k] = 1; }
        }
      }
      const d = 8;
      let deep8 = 0;
      for (let y = d; y < N - d; y++) {
        for (let x = d; x < N - d; x++) {
          const k = y * N + x;
          if (solidGrid[k] && solidGrid[k - d] && solidGrid[k + d] &&
              solidGrid[(y - d) * N + x] && solidGrid[(y + d) * N + x] &&
              solidGrid[(y - d) * N + x - d] && solidGrid[(y + d) * N + x + d]) {
            deep8++;
          }
        }
      }
      return {
        op: op,
        opGrid: opGrid,
        solidRatio: solid / (op || 1),
        d8: deep8 / (solid || 1)
      };
    }
  
    /* 笔尖的 alpha 均值与标准差（0..1）。均值判断副笔烘焙有没有把墨量吃掉；
       标准差用来区分「有结构的笔尖」和「一整块均匀的实心/半透明笔尖」——
       均匀笔尖相乘只等于整体调不透明度，是有意的合成，不该被保护阀拦下。 */
    function tipAlphaStats(img) {
      if (!img || !img.rgba || !img.rgba.length) return { mean: 0, sd: 0 };
      const n = img.w * img.h;
      if (!n) return { mean: 0, sd: 0 };
      let sum = 0, sum2 = 0;
      for (let i = 3; i < n * 4; i += 4) { const a = img.rgba[i]; sum += a; sum2 += a * a; }
      const mean = sum / n;
      const sd = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
      return { mean: mean / 255, sd: sd / 255 };
    }
  
    // For a wide two-axis cloud the scatter percentage describes the
    // full span, not the offset on either side. Only use this calibration
    // when that span exceeds both the secondary diameter and the main step.
    // Compare the input before the optional texture bake changes the tip.
    function nativeBurnSpread(source, brush, gray, opts) {
      const d = brush.dualBrush, original = source?._rawNormalized;
      if (!original || !source._rawBrushState || !source._rawPreset || !d.enabled || !source.uuid || !d.uuid ||
          !(d.scatterPct > 100 && d.diameter * d.scatterPct > brush.sizePx * brush.spacingPct) ||
          opts?.dualBakeGuard === false || opts?.spacingOverride > 0 || opts?.referenceFrame === 'legacy' ||
          opts?.scatter !== undefined || opts?.scatterScale !== undefined ||
          (opts?.sizeScale != null && opts.sizeScale !== 1) || opts?.forceRebuild) return false;
      // A primary that also scatters or changes its footprint does not
      // trace one steady centre line. Independent angle jitter is allowed.
      if (source.scatterOn || source.scatterCount > 1 || source.countJitterPct ||
          source.dynamicsControlCount || source.dynamicsControlScatter || source.sizeJitterPct ||
          source.roundness !== 100 || source.roundnessJitterPct || source.dynamicsControlRoundness ||
          source.angle || source.dynamicsControlAngle || source.dynamicsControlAngleRaw ||
          source.flipXJitter || source.flipYJitter || source.poseOn || source.tiltJitterPct ||
          source._rawBrushState !== util.brushFingerprint({...source, name:original.name})) return false;
      return ir.denseAbrSecondary(brush, gray);
    }

    // Static Color Burn approximation for a scattered secondary. Its
    // coverage, not the inverse of the Flip flag, is the burn divisor.
    function scatteredBurn(tip, brush, gray, opts, source, continuous = false) {
      const d = brush.dualTip, info = brush.dualBrush;
      if (!info?.useScatter || !info.bothAxes || !(info.scatterPct > 0) ||
          !Number.isInteger(info.count) || info.count < 2 || info.countJitterPct ||
          info._abrScatterControl || info.angle || info.roundness !== 100 ||
          !(info.diameter > 0 && info.spacing > 0 && brush.sizePx > 0 && brush.spacingPct > 0)) return null;
      const { w, h } = tip;
      const steps = Math.max(1, Math.round(brush.sizePx * brush.spacingPct / (info.diameter * info.spacing)));
      let n = steps * info.count;
      const diameter = Math.max(w, h) * info.diameter / brush.sizePx;
      const scale = diameter / Math.max(d.w, d.h);
      const sw = Math.max(1, Math.round(d.w * scale)), sh = Math.max(1, Math.round(d.h * scale));
      const span = diameter * info.scatterPct / 100;
      // Bound both the footprint and the work for a heavily repeated stamp.
      if (!(n <= 1024 && sw * sh * n <= 16 * 1024 * 1024 && w * h <= 4096 * 4096 &&
            span > 0 && Number.isFinite(span))) return null;
      // Preserve the original single-step approximation if even one axis
      // would be clipped, or if a full span exceeds the sampling budget.
      const count = Math.round(info.scatterPct / info.spacing) * info.count;
      const wide = count > n && count <= 1024 && sw * sh * count <= 16 * 1024 * 1024 &&
        span + sw <= w && span + sh <= h && nativeBurnSpread(source, brush, gray, opts);
      if (continuous && !wide) return null;
      const radius = wide ? span / 2 : span;
      if (wide) n = count;
      const cell = util.resizeMaskArea(gray, d.w, d.h, sw, sh);
      const mask = new Uint8Array(w * h);
      for (let i = 1; i <= n; i++) {
        // R2 low-discrepancy offsets cover the two scatter axes reproducibly.
        const dx = 2 * ((0.5 + i * 0.7548776662466927) % 1) - 1;
        const dy = 2 * ((0.5 + i * 0.5698402909980532) % 1) - 1;
        const left = Math.round((w - sw) / 2 + radius * dx);
        const top = Math.round((h - sh) / 2 + radius * dy);
        const mirror = !!info.flipX !== !!(info.flip && i % 2 === 0);
        for (let y = Math.max(0, top); y < Math.min(h, top + sh); y++) {
          const row = (info.flipY ? sh - 1 - (y - top) : y - top) * sw;
          for (let x = Math.max(0, left); x < Math.min(w, left + sw); x++) {
            const m = cell[row + (mirror ? sw - 1 - (x - left) : x - left)];
            const pos = y * w + x;
            mask[pos] += Math.round((255 - mask[pos]) * m / 255);
          }
        }
      }
      if (continuous) {
        // The Pixel preset keeps paper separate. Put the burn divisor
        // across the overlapping primary dabs in one secondary footprint:
        // n applications of m^(1/n) give m, rather than m^n.
        const hits = (span + diameter) * 100 / (Math.max(w,h) * brush.spacingPct);
        const strength = Uint8Array.from({length:256}, (_, i) => Math.round(255 * (i/255) ** (1/hits)));
        for (let i=0; i<mask.length; i++) mask[i] = strength[mask[i]];
      }
      const rgba = new Uint8Array(tip.rgba);
      let visible = false;
      for (let i = 0; i < mask.length; i++) {
        const p = i * 4 + 3;
        rgba[p] = mask[i] ? Math.max(0, Math.round(255 - (255 - rgba[p]) * 255 / mask[i])) : 0;
        if (rgba[p]) visible = true;
      }
      return visible ? { w, h, rgba, wideBurn:wide } : null;
    }

    // A dense BRU Color Burn pair blends two accumulated strokes. Applying
    // Burn to two coincident, unrotated stamps can leave almost no ink.
    // Integrate the rotating secondary over a line, then share the surviving
    // optical depth between the primary stamps. Only use a near-opaque mask:
    // the phase of a sparse or narrow secondary cannot be baked this way.
    function denseBruBurn(tip, b, opts) {
      const sub=b.dualSubBrush, link=b.dualBrush, d=b.dualTip;
      if (!opts || opts.fidelity===false || opts.noDualBake || opts.dualBake===false ||
          opts.spacingOverride>0 || opts.bakeDualBlendLegacy || opts.dualBakeGuard===false ||
          opts.flowPct!==undefined || opts.opacity!==undefined ||
          b.bruVersion!==8 || !b._rawBrushState || !b.dualOn || !b.bruDualEnabled ||
          b.dualBlendMode!=='colorBurn' || !link?.enabled || link.blend!==b.dualBlendMode ||
          !b._bruNativeBuiltinMain || b._tipFromBuiltin!==b._bruNativeBuiltinMain ||
          !b._subBuiltinTip || !sub?._tipFromBuiltin || sub.bruBuiltinTipRef!==sub._tipFromBuiltin ||
          b._nativeArchiveBackup || b._carriedProcreateGrain || !d?.rgba ||
          b.tip?.w!==tip.w || tip.w!==tip.h || d.w!==d.h ||
          !(tip.w>=64 && tip.w<=1024 && d.w>=64 && d.w<=1024) ||
          sub.angleJitterDeg!==180 || b.angleJitterDeg || b.roundness!==100 ||
          !(sub.roundness>=50 && sub.roundness<=100) || !(b.flowPct>0 && b.flowPct<=1) ||
          !(b.spacingPct>0 && b.spacingPct<=2) || !(sub.spacingPct>0 && sub.spacingPct<=10) ||
          !(b.sizePx>0 && sub.sizePx>=2*b.sizePx) || sub.sizePx!==link.diameter ||
          sub.spacingPct!==link.spacing || !b.bruDualRefUuid || sub.pkgId!==b.bruDualRefUuid) return;
      for (const z of [b,sub]) {
        if (z.opacity!==1 || z.scatterOn || z.angle || z.sizeJitterPct || z.spacingJitterPct ||
            z.bruShapeInverted || z.bruShapeRgbOpacity || z.wetEdgesOn || z.borderOn ||
            z.smudgeOn || z.colorDynamicsOn || z.flipX || z.flipY) return;
      }
      // The cross-format adapter inverts the main BRU texture slider and
      // adds canvas space. Undo exactly that change for the edit guard.
      const raw=b._rawState;
      const src=b._bruDepthAsUi && b.textureCanvasSpace===true &&
        b.textureDepth===1-raw?.textureDepth
        ? {...b,textureDepth:raw.textureDepth,textureCanvasSpace:raw.textureCanvasSpace} : b;
      if (b._rawBrushState!==util.brushFingerprint(raw?.name ? {...src,name:raw.name} : src)) return;
      const ratio=sub.sizePx/b.sizePx, squash=sub.roundness/100;
      // Conservative flow bound. Divide the transformed alpha in each
      // annulus by its full area to average out the random rotation.
      const flow=sub.flowPct*(1-(sub.flowJitterPct||0)/100)*
        (sub.hasTexture ? 1-sub.textureDepth : 1);
      if (!(flow>0 && flow<=1)) return;
      const n=Math.min(128,d.w>>1), radial=new Float64Array(n);
      for(let y=0,i=3;y<d.h;y++){
        const sy=((y+.5)/d.h-.5)*squash;
        for(let x=0;x<d.w;x++,i+=4){
          const sx=(x+.5)/d.w-.5;
          radial[Math.floor(n*Math.sqrt(sx*sx+sy*sy))]+=d.rgba[i];
        }
      }
      const scale=flow*squash*n*n/(Math.PI*255*d.w*d.h);
      for(let i=0;i<n;i++) radial[i]=Math.min(.999,radial[i]*scale/(2*i+1));
      const w=tip.w, rows=new Float64Array(w), cols=new Float64Array(w);
      const f=b.flowPct/255, rate=100/(b.spacingPct*w);
      for(let y=0,i=3;y<w;y++) for(let x=0;x<w;x++,i+=4){
        const depth=-Math.log1p(-Math.min(.999999,tip.rgba[i]*f))*rate;
        rows[y]+=depth;cols[x]+=depth;
      }
      for(let k=0;k<w;k++){
        const offset=((k+.5)/w-.5)/ratio;
        let depth=0;
        for(let j=0;j<n;j++){
          const u=(j+.5)/n;
          const r=Math.floor(Math.sqrt(offset*offset+u*u)*n);
          if(r<n) depth-=Math.log1p(-radial[r]);
        }
        const mask=-Math.expm1(-depth*200/(n*sub.spacingPct));
        if (!(mask>.8)) return;
        // Burn(A,B) = max(0,1-(1-A)/B), so add log(B) in depth space.
        const loss=Math.log(mask);
        rows[k]=rows[k]>0 ? Math.max(0,1+loss/rows[k]) : 0;
        cols[k]=cols[k]>0 ? Math.max(0,1+loss/cols[k]) : 0;
      }
      const rgba=new Uint8Array(tip.rgba);
      let total=0,kept=0;
      for(let y=0,i=3;y<w;y++) for(let x=0;x<w;x++,i+=4){
        if(!rgba[i]) continue;
        total+=rgba[i];
        const share=Math.sqrt(rows[y]*cols[x]);
        rgba[i]=share===0 ? 0 : Math.round(-Math.expm1(Math.log1p(-rgba[i]*f)*share)/f);
        kept+=rgba[i];
      }
      if (total>0 && kept>=.95*total) return {w,h:w,rgba,_bruContinuousBurn:true};
    }

    // A dense sampled Color Burn secondary can exceed Krita's minimum
    // mask step. On 5.3.5 forcing the mask dropped entire light strokes.
    // Use the full-span approximation only for a saturated, fixed paper
    // pair; this path must never replace the ordinary static fallback.
    function kritaBurnTip(tip, brush, source, opts) {
      const d = brush.dualBrush;
      if (source?.source !== 'abr' || !brush._kritaPattern || !brush.buildUp ||
          brush.abrTextureCoverage !== false || !['LBrn','linearBurn'].includes(brush.textureBlendMode) ||
          d?.blend !== 'CBrn' || brush.dualBlendMode !== d.blend || !(d.spacing / d.count < 2) ||
          !brush.dualTip?.data || brush.dualTip.rgba || brush.dualSubBrush ||
          opts.fidelity === false || opts.bakeDualBlendLegacy || opts.noTextureBake) return;
      return scatteredBurn(tip, brush, util.tipGray8(brush.dualTip), opts, source, true);
    }

    function bakeDualTip(tip, brush, legacyBlend, filterBurn = false, options, source) {
      const d = brush.dualTip;
      if (!d || !tip || !tip.rgba) return tip;
      if (!d.rgba && !d.data) return tip;
      const info = brush.dualBrush || {};
      const dGray = !d.rgba && d.data && util && util.tipGray8 ? util.tipGray8(d) : d.data;
      const bpp = !d.rgba && dGray !== d.data ? 1 : (d.bpp || 1);
      const raw = function (x, y) {
        const o = y * d.w + x;
        if (d.rgba) return d.rgba[o * 4 + 3] / 255;
        if (bpp >= 3) return (dGray[o * bpp] + dGray[o * bpp + 1] + dGray[o * bpp + 2]) / 3 / 255;
        return dGray[o] / 255;
      };
      const w = tip.w, h = tip.h;
      const blend = dualBlendCode(brush.dualBlendMode !== undefined ? brush.dualBlendMode : info.blend, brush.source, legacyBlend);
      if (!legacyBlend && brush.source==='bru' && blend==='cbrn') {
        const dense=denseBruBurn(tip,brush,options);
        if (dense) return {...dense,_dualBlendFamily:blend};
      }
      if (filterBurn && !legacyBlend && brush.source === 'abr' && blend === 'cbrn' &&
          bpp === 1 && !d.rgba && dGray?.length === d.w * d.h) {
        const scattered = scatteredBurn(tip, brush, dGray, options, source);
        if (scattered) return {...scattered, _dualBlendFamily:blend};
      }
      const out = new Uint8Array(w * h * 4);
      const subB = brush.dualSubBrush;
      const mMax = brush._params && Number(brush._params.maxSize) || 0;
      const sMax = subB && subB._params && Number(subB._params.maxSize) || 0;
      // Imported rectangular pairs can have a clamped archive ceiling.
      // Use their verified active diameters before the native preset rule.
      const sampledRatio = !legacyBlend && options?.fidelity !== false
        ? deps.procreate?.restoredAbrDualRatio?.(brush) : undefined;
      const uneditedProcreateSub = sampledRatio === undefined && brush.source === 'procreate' && mMax > 0 && sMax > 0 &&
        (!subB._rawNormalized || subB.sizePx === subB._rawNormalized.sizePx) &&
        (!info.diameter || info.diameter === subB.sizePx);
      /* 【第421轮（作者：Antigravity）】正片叠底/变暗烘焙双笔中，若副笔带有显式非默认且小于主笔的 paintSize
         （如 #31 画布涂抹 main=137px/0.193 配 sub=79px/0.111，同 maxSize=2.764），不得用 sMax/mMax=1.0
         把小副笔遮罩强行拉大到主笔全幅（会造成 +46%/+68% 爆宽），应按实际副笔/主笔尺寸比裁切。 */
      const subPSzB = subB && subB._params ? Number(subB._params.paintSize) : NaN;
      const mainPSzB = brush._params ? Number(brush._params.paintSize) : NaN;
      const subPSzIsStale = isProcreateUiPresetSize(subPSzB);
      const useExplicitSmallerSubRatio = !!(uneditedProcreateSub && (blend === 'mltp' || blend === 'drkn') &&
        subB.sizePx > 0 && brush.sizePx > 0 && subB.sizePx < brush.sizePx * 0.85 &&
        Number.isFinite(subPSzB) && Number.isFinite(mainPSzB) && !subPSzIsStale && subPSzB < mainPSzB);
      const ratio = sampledRatio !== undefined ? sampledRatio : useExplicitSmallerSubRatio
        ? (subB.sizePx / brush.sizePx)
        : (uneditedProcreateSub
          ? (sMax / mMax)
          : (info.diameter > 0 && brush.sizePx > 0 ? info.diameter / brush.sizePx : 1));
      // Convert logical diameter into main-image pixels, then into secondary-image
      // coordinates. Changing the secondary image resolution must not resize it.
      let scale = Math.max(w, h) * ratio / Math.max(d.w, d.h);
      // A single reduced Photoshop Color Burn tip needs area sampling.
      // Otherwise sparse marks disappear and the clear border leaks ink.
      const reducedBurn = filterBurn && brush.source === 'abr' && !legacyBlend &&
        blend === 'cbrn' && bpp === 1 && !d.rgba && dGray?.length === d.w * d.h &&
        !info.angle && !(info.count > 1) && scale > 0 && scale < 1;
      /* 【第185轮】Procreate 的 dual brush angle 是「副笔每个 dab 的旋转」，
         不是整张副笔图的重采样旋转。烘焙成单 dab 图案时若整图旋转，多笔尖布局
         会被翻到对角——用户「喘气 1」实测：5 个气泡的描边环全部错位到对面。
         副笔 dab 自身的旋转已由 BRU 的笔尖角度字段表达，这里不应用。 */
      const ang = 0;
      const round = Math.max(0.05, Math.min(1, (info.roundness === undefined ? 100 : info.roundness) / 100));
      // Photoshop's Dual Brush "Flip" randomizes orientation. A static
      // impression keeps the source orientation, including explicit mirrors.
      // Reversing coverage instead turns the empty border into solid ink.
      // A moving secondary cannot generally be reduced to one centred
      // impression. Keep existing approximations outside the modes below.
      const abrOverlay = filterBurn && brush.source === 'abr' && !legacyBlend &&
        blend === 'ovrl' && !(info.scatterPct > 0 || info.count > 1 || info.countJitterPct);
      const abrMask = reducedBurn || abrOverlay || (brush.source === 'abr' || sampledRatio !== undefined) && !legacyBlend &&
        !(info.scatterPct > 0 || info.count > 1) &&
        (blend === 'hmix' || blend === 'cdiv' || blend === 'mltp');
      const flipX = !!info.flipX, flipY = !!info.flipY, invert = !abrMask && !!info.flip;
      const cx = w / 2, cy = h / 2;
      const dw = reducedBurn ? Math.max(1, Math.round(d.w * scale)) : d.w;
      const dh = reducedBurn ? Math.max(1, Math.round(d.h * scale)) : d.h;
      const dRgba = d.rgba || null;
      const dData = reducedBurn ? util.resizeMaskArea(dGray, d.w, d.h, dw, dh) : dGray || null;
      if (reducedBurn) scale = Math.max(w, h) * ratio / Math.max(dw, dh);
      const tipRgba = tip.rgba;
      // ang 恒为 0：u 只依赖 px，v 只依赖 py，提前映射整行/整列坐标避免每像素做除法与三角函数
      const sxMap = new Int32Array(w);
      for (let px = 0; px < w; px++) {
        let u = (px + 0.5 - cx) / scale + dw / 2 - 0.5;
        if (flipX) u = dw - 1 - u;
        const sx = Math.round(u);
        sxMap[px] = (sx >= 0 && sx < dw) ? sx : -1;
      }
      const syMap = new Int32Array(h);
      const scaleRound = scale * round;
      for (let py = 0; py < h; py++) {
        let v = (py + 0.5 - cy) / scaleRound + dh / 2 - 0.5;
        if (flipY) v = dh - 1 - v;
        const sy = Math.round(v);
        syMap[py] = (sy >= 0 && sy < dh) ? sy : -1;
      }
      const INV255 = 1 / 255;
      const INV765 = 1 / 765;
      const dualAlpha = function (px, py) {
        const sx = sxMap[px], sy = syMap[py];
        if (sx < 0 || sy < 0) return 0;
        const o = sy * dw + sx;
        let a;
        if (dRgba) a = dRgba[o * 4 + 3] * INV255;
        else if (bpp >= 3) a = (dData[o * bpp] + dData[o * bpp + 1] + dData[o * bpp + 2]) * INV765;
        else a = dData[o] * INV255;
        return invert ? 1 - a : a;
      };
      let nrmlMode = 'over';
      if (blend === 'nrml' && w >= 64 && h >= 64) {
        const ms = dualLayerStats256(w, h, function (x, y) { return tipRgba[(y * w + x) * 4 + 3] * INV255; });
        const ss = dualLayerStats256(w, h, dualAlpha);
        let ov = 0;
        for (let k = 0; k < 256 * 256; k++) {
          if (ms.opGrid[k] && ss.opGrid[k]) ov++;
        }
        const minOp = Math.min(ms.op || 1, ss.op || 1);
        const maxOp = Math.max(ms.op || 1, ss.op || 1);
        const ovRatio = ov / minOp;
        const isComplementary = (ovRatio < 0.25) || (ov / maxOp < 0.25 && ss.op >= ms.op * 1.5 && ss.solidRatio >= 0.50);
        if (ms.op > 0 && ss.op > 0 && isComplementary) {
          /* 【第183轮】「互补双笔」有两种相反的语义，用「主笔有多少落在副笔之外」区分：
             a) 主笔是**完整图案**，有大量内容伸出副笔（星星/爱心/尖角/笔画主体）
                → **只用主笔**。并集会把底板合进来变黑块，差集(a2-a1)会把实心挖成空心。
                  用户「黄土笔刷」的「唔～呜」实测 outsideRatio=0.879，原图实心，旧逻辑出空心。
             b) 主笔是**细线框**、完全嵌在副笔实心块里（文字印章 / 气泡对话框底板）
                → 差集(a2-a1)：只留副笔超出主笔的部分，主笔位置镂空。
                  第237轮的两个回归用例就是这种，outsideRatio≈0。
             阈值 0.10 两边余量都很大（0.879 vs ≈0）。 */
          let onlyMain = 0;
          for (let k = 0; k < 256 * 256; k++) if (ms.opGrid[k] && !ss.opGrid[k]) onlyMain++;
          const outsideRatio = onlyMain / (ms.op || 1);
          /* 再分一层：副笔是不是「底板」。
             底板的指纹是**有深层实心核心**（ss.d8 高：成片实心，8px 窗口都实）；
             而「实心笔画」太细，d8 接近 0。实测：
               · 用户「唔～呜」副笔（菱形底板）d8=0.135、outsideRatio=0.879 → 只用主笔
               · 237b「颤抖」副笔（十字笔画）d8≈0                 → 走差集
               · 237c 气泡底板 d8 也高，但主笔（文字）全在底板内 outsideRatio≈0 → 走差集 */
          if (outsideRatio > 0.10 && ss.d8 >= 0.10) {
            nrmlMode = 'main';
          } else if (ss.solidRatio >= 0.50) {
            nrmlMode = 'sub_cutout';
          } else if (ms.solidRatio >= 0.50) {
            nrmlMode = 'over';
          }
        }
      }
      // 一次性拷贝 RGB，像素循环只需计算 alpha 通道
      out.set(tipRgba);
      // 将混合模式选择外提到像素循环外
      let blendFn;
      if (blend === 'nrml') {
        if (nrmlMode === 'sub_cutout') blendFn = function (a1, a2) { return a2 > a1 ? a2 - a1 : 0; };
        else if (nrmlMode === 'main_cutout') blendFn = function (a1, a2) { return a1 > a2 ? a1 - a2 : 0; };
        else if (nrmlMode === 'sub') blendFn = function (a1, a2) { return a2; };
        else if (nrmlMode === 'main') blendFn = function (a1) { return a1; };
        else blendFn = function (a1, a2) { return 1 - (1 - a1) * (1 - a2); };
      } else if (blend === 'scrn') blendFn = function (a1, a2) { return 1 - (1 - a1) * (1 - a2); };
      else if (blend === 'add') blendFn = function (a1, a2) { const s = a1 + a2; return s < 1 ? s : 1; };
      else if (blend === 'lghn') blendFn = function (a1, a2) { return a1 >= a2 ? a1 : a2; };
      else if (blend === 'div') blendFn = function (a1, a2) { return a2 > 0 ? Math.min(1, a1 / a2) : (a1 > 0 ? 1 : 0); };
      else if (blend === 'cdiv') blendFn = function (a1, a2) { return a2 < 1 ? Math.min(1, a1 / (1 - a2)) : (a1 > 0 ? 1 : 0); };
      else if (blend === 'sub') blendFn = function (a1, a2) { return a1 > a2 ? a1 - a2 : 0; };
      else if (blend === 'diff') blendFn = function (a1, a2) { return Math.abs(a1 - a2); };
      else if (blend === 'excl') blendFn = function (a1, a2) { return Math.max(0, Math.min(1, a1 + a2 - 2 * a1 * a2)); };
      else if (blend === 'lbrn') blendFn = function (a1, a2) { const v = a1 + a2 - 1; return v > 0 ? v : 0; };
      // Color Burn divides by the source mask itself. The common
      // intersection guard below handles zero source coverage.
      else if (reducedBurn) blendFn = function (a1, a2) { return Math.max(0, 1 - (1 - a1) / a2); };
      else if (blend === 'cbrn') blendFn = function (a1, a2) { return a2 < 1 ? Math.max(0, 1 - Math.min(1, (1 - a1) / (1 - a2))) : a1; };
      else if (blend === 'hmix') {
        // Multiplying complementary bytes by 1/255 can undershoot the
        // inclusive Hard Mix threshold by one rounding unit (11 + 244).
        // Legacy exports project a different Procreate mode to Hard Mix.
        // Only extend the inclusive threshold to the native Hard Mix pair.
        const pcHardMix = brush.source === 'procreate' &&
          brush.dualBlendMode === ir.DUAL_BLEND.PROCREATE_CODES.hardmix &&
          brush.procreateDualBlendMode === brush.dualBlendMode;
        const threshold = abrMask || pcHardMix ? 1 - Number.EPSILON : 1;
        blendFn = function (a1, a2) { return (a1 + a2 >= threshold) ? 1 : 0; };
      }
      // W3C Overlay is Hard Light with swapped inputs. In a static Adobe
      // intersection the light branch can exceed the secondary's grey
      // value. The zero-coverage guard below still excludes the exterior.
      else if (abrOverlay) blendFn = function (a1, a2) {
        return a1 < .5 ? 2 * a1 * a2 : 1 - 2 * (1 - a1) * (1 - a2);
      };
      else if (blend === 'drkn') blendFn = function (a1, a2) { return a1 <= a2 ? a1 : a2; };
      /* 【第419轮（作者：Antigravity）】Overlay 遮罩模式：a1<0.5 保持 2·a1·a2（a2=0 时自然为 0，且满足 77/255→47 契约），
         a1>=0.5 钳制到不超过副笔遮罩 a2（= min(a2, 1-2(1-a1)(1-a2))），在 a1=0.5 连续无跳变，
         彻底消除原式在副笔透明区（a2=0）漏出 2·a1-1 灰晕的失真（#25 锡、#33 颗粒涂抹）。 */
      else if (blend === 'ovrl' || blend === 'hrdl' || blend === 'sftl') blendFn = function (a1, a2) { return a1 < 0.5 ? 2 * a1 * a2 : a2; };
      else blendFn = function (a1, a2) { return a1 * a2; };
  
      for (let y = 0; y < h; y++) {
        const sy = syMap[y];
        const rowOff = y * w;
        const dRow = sy >= 0 ? sy * dw : -1;
        for (let x = 0; x < w; x++) {
          const o = (rowOff + x) * 4;
          const a1 = tipRgba[o + 3] * INV255;
          let a2 = 0;
          if (dRow >= 0) {
            const sx = sxMap[x];
            if (sx >= 0) {
              const di = dRow + sx;
              if (dRgba) a2 = dRgba[di * 4 + 3] * INV255;
              else if (bpp >= 3) a2 = (dData[di * bpp] + dData[di * bpp + 1] + dData[di * bpp + 2]) * INV765;
              else a2 = dData[di] * INV255;
              if (invert) a2 = 1 - a2;
            }
          }
          // Adobe Dual Brush only marks the intersection of the two strokes.
          // In particular Hard Mix at (0,1) or (1,0) otherwise produces 1.
          const a = abrMask && (!a1 || !a2) ? 0 : blendFn(a1, a2);
          out[o + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
        }
      }
      // A moving sub-brush can entirely miss a static imprint. Preserve
      // the previous approximation if this slice has no surviving ink.
      if ((reducedBurn || abrOverlay) && !out.some((v, i) => i % 4 === 3 && v))
        return bakeDualTip(tip, brush, legacyBlend);
      const resTip = { w: w, h: h, rgba: out };
      /* 【第444轮（作者：Lead）】把合成族带出去：保墨阀要知道这一族**本来就该减墨**。
         `subtract`/`difference`/`exclusion` 的定义就是从主笔里减掉内容，掉墨不是失真而是语义；
         用统一 50% 阈值会把正确结果当「吃掉笔尖」挡掉，等于映射修了不生效（第444轮实测：
         残卷｜质感 sub 后 α 0.0642 / 旧 mltp 0.1270，都低于 before 0.2577×0.5 ⇒ 两版一起被拒）。 */
      resTip._dualBlendFamily = blend;
      if (useExplicitSmallerSubRatio) {
        resTip._pcSmallerSubMask = true;
        resTip._pcSmallerSubRatio = ratio;
      }
      return resTip;
    }

    function grainNoise(w, h, seed, scale) {
      scale = Math.max(1, Math.round(scale || 3));
      const out = new Float32Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          // 低频 + 高频混合，接近纸纹/颗粒
          const lf = grainValue(Math.floor(x / scale), Math.floor(y / scale), seed);
          const hf = grainValue(x, y, seed + 7);
          out[y * w + x] = Math.max(0, Math.min(1, lf * 0.65 + hf * 0.35));
        }
      }
      return out;
    }
  
    // Adobe Texture > Scale is a percentage of the pattern's original
    // dimensions. A 10 px PAT at 100% tiles five times across a 50 px
    // brush, whether its embedded tip image has 50 or 256 pixels.
    // This is a nominal-size static stamp, not canvas phase or pressure.
    function abrTileForStamp(tex, w, h, brush) {
      const diameter = Math.max(1, brush.abrPatternDiameter);
      const scale = brush.textureScale;
      if (!Number.isFinite(diameter) || !(scale >= 0.01 && scale <= 10) ||
          brush.textureRotation || Math.max(tex.w, tex.h) * scale > diameter) return null;
      const step = diameter / (Math.max(w, h) * scale);
      const periodX = tex.w / step, periodY = tex.h / step;
      // Keep the existing full-pattern fallback when a tile is larger
      // than the brush (unknown crop/phase), or too fine to resolve.
      if (periodX < 2 || periodY < 2) return null;
      // A standalone IPV can retain a large tip even at a small nominal
      // diameter. Downsample the PAT by area to its intended size, then
      // interpolate pixel centres across repeating edges. Retain fractional
      // periods separately so that each repetition stays in phase.
      if (brush.abrFilterPattern && step <= 1 && scale < 1) {
        const tw = Math.round(tex.w * scale), th = Math.round(tex.h * scale);
        if (tw >= 2 && th >= 2 && (tw < tex.w || th < tex.h)) {
          const pat = util.resizeMaskArea(tex.gray, tex.w, tex.h, tw, th);
          const gray = new Uint8Array(w * h);
          for (let y = 0; y < h; y++) {
            const v = (y + 0.5) * th / periodY - 0.5;
            const t = (Math.floor(v) + th) % th * tw, b = (t + tw) % pat.length;
            const fy = v - Math.floor(v);
            for (let x = 0; x < w; x++) {
              const u = (x + 0.5) * tw / periodX - 0.5;
              const l = (Math.floor(u) + tw) % tw, r = (l + 1) % tw;
              const fx = u - Math.floor(u);
              const top = pat[t + l] * (1 - fx) + pat[t + r] * fx;
              const bottom = pat[b + l] * (1 - fx) + pat[b + r] * fx;
              gray[y * w + x] = Math.round(top * (1 - fy) + bottom * fy);
            }
          }
          return { w, h, gray, periodX:w, periodY:h };
        }
      }
      if (step <= 1) return { ...tex, periodX, periodY };

      // A sparse point sample can hit the same source column on every
      // repeat. Filter the tile once before shrinking, not on every stamp
      // pixel. Keep fractional periods separate to avoid accumulating drift.
      const tw = Math.round(periodX), th = Math.round(periodY);
      const gray = new Uint8Array(tw * th);
      for (let y = 0; y < th; y++) {
        const y0 = Math.floor(y * tex.h / th), y1 = Math.floor((y + 1) * tex.h / th);
        for (let x = 0; x < tw; x++) {
          const x0 = Math.floor(x * tex.w / tw), x1 = Math.floor((x + 1) * tex.w / tw);
          let total = 0;
          for (let iy = y0; iy < y1; iy++) {
            const base = iy * tex.w;
            for (let ix = x0; ix < x1; ix++) total += tex.gray[base + ix];
          }
          gray[y * tw + x] = Math.round(total / ((y1 - y0) * (x1 - x0)));
        }
      }
      return { w: tw, h: th, gray, periodX, periodY };
    }

    /* 用源笔刷的真实纹理（ABR 图案 / Procreate Grain）烘焙；没有真实像素时保持原样，
       不生成程序化噪声（伪造纹理会让笔刷图案偏离原笔刷）。 */
    function bakeTextureIntoRGBA(rgba, w, h, brush, strength, tone, alphaFloor, directMultiply = false) {
      const rawStrength = strength === undefined ? 0.35 : Number(strength);
      // NaN/Infinity 经 Math.min/max 仍是 NaN，写入 Uint8Array 后会变成 0，
      // 导致整支笔尖透明；非有限输入按既有默认强度处理。
      const k = Number.isFinite(rawStrength) ? Math.max(0, Math.min(1, rawStrength)) : 0.35;
      const tex = textureGray(brush);
      if (!tex) return rgba;
      // Use the same midpoint adjustment as the stroke lab's grain preview.
      const toneCurve = tone && (tone.brightness || tone.contrast)
        ? Float64Array.from({ length: 256 }, function (_, i) {
            return Math.max(0, Math.min(1, 0.5 + tone.brightness / 100 + (1 + tone.contrast / 100) * (i / 255 - 0.5)));
          })
        : null;
      /* Procreate 的「纹理缩放」与「深度最小值」以前没参与烘焙：
         - textureScale > 1 → 纹理更大，< 1 → 更细（坐标缩放 + 平铺）；
         - grainDepthMinimum → 纹理暗部不应完全透明（否则整条笔迹发黑）；
         未指定时保持旧行为（0.15 底部 + 不缩放），避免改变已有笔刷的观感。 */
      const scale = Math.max(0.02, Math.min(20, brush && brush.textureScale ? brush.textureScale : 1));
      const useScale = Math.abs(scale - 1) > 0.001;
      /* 原生 Procreate 存弧度，采样向量要作反向旋转；其它来源沿用旧输入单位。 */
      // Procreate's textureRotation=-1 is the Follow Stroke sentinel, not a
      // fixed angle; baking must not rotate the texture by "minus one radian".
      const rotRaw = brush && !brush.grainRotationFollow && brush.textureRotation ? Number(brush.textureRotation) : 0;
      const rotRad = brush && brush.textureRotationIsRadians ? -rotRaw
        : (Math.abs(rotRaw) <= 1 ? rotRaw * Math.PI * 2 : rotRaw * Math.PI / 180);
      const useRot = Math.abs(rotRad) > 1e-4;
      // Photoshop minimumDepth limits dynamic Depth (e.g. with pressure); it is
      // not the minimum alpha of dark pattern pixels. For an ABR stamp baked
      // statically for BRU, use the source's nominal Depth (k) with our usual
      // pixel floor. In particular 100% minimum + 100% depth must not erase
      // the pattern. Leave legacy floors for other callers and sources intact.
      const floorInput = brush && !brush.abrDepthControlFloor ? brush.grainDepthMinimum : undefined;
      const minDepth = directMultiply ? 0 : floorInput > 0 ? Math.max(0, Math.min(1, floorInput)) : 0.15;
      const invScale = useScale ? 1 / scale : 1;
      /* 【第400轮（作者：Lead）】alphaFloor：烘焙至少要保留多少笔尖 alpha。
         先空扫一遍拿实际保留率 ratio，再按 s=(1-floor)/(1-ratio) 等比减弱衰减后写盘，
         使最终保留率精确落在 floor。floor=1（ABR / BRU / 非 Procreate 源）时跳过空扫、
         写盘分支与旧版逐字节相同（不引入 1-x 的浮点误差）。 */
      const __floor = Number.isFinite(alphaFloor) ? Math.max(0.05, Math.min(1, alphaFloor)) : 1;
      let cosR = useRot ? Math.cos(rotRad) : 1, sinR = useRot ? Math.sin(rotRad) : 0;
      // A stored float32 quarter turn can land just below an integer texel
      // and floor() then samples the previous column. Snap only cardinal angles.
      if (useRot && brush.snapQuarterTurns && brush.textureRotationIsRadians &&
          Math.abs(rotRad - Math.round(rotRad / (Math.PI / 2)) * (Math.PI / 2)) < 2e-7) {
        cosR = Math.round(cosR);
        sinR = Math.round(sinR);
      }
      const cx = (w - 1) / 2, cy = (h - 1) / 2;
      const tile = brush.abrPatternDiameter ? abrTileForStamp(tex, w, h, brush) : null;
      const { w: tw, h: th, gray: texGray } = tile || tex;
      const maxW = Math.max(1, w), maxH = Math.max(1, h);
      // 预计算 256 级灰度→调制系数查找表，消除循环内 toneCurve 分支与重复乘加
      const factorTable = new Float64Array(256);
      for (let g = 0; g < 256; g++) {
        const v = toneCurve ? toneCurve[g] : g / 255;
        factorTable[g] = 1 - k + k * (minDepth + (1 - minDepth) * v);
      }
      // 无旋转时预计算 x/y 纹理坐标映射，消除两遍扫描里的全部浮点除法与取模
      let txMap = null, tyRowMap = null;
      if (tile) {
        txMap = Int32Array.from({ length: w }, (_, x) => Math.floor((x + 0.5) * tw / tile.periodX) % tw);
        tyRowMap = Int32Array.from({ length: h }, (_, y) => (Math.floor((y + 0.5) * th / tile.periodY) % th) * tw);
      } else if (!useRot) {
        txMap = new Int32Array(w);
        for (let x = 0; x < w; x++) {
          let tx = Math.floor(x * tw / maxW * invScale);
          txMap[x] = useScale ? (((tx % tw) + tw) % tw) : Math.min(tw - 1, tx);
        }
        tyRowMap = new Int32Array(h);
        for (let y = 0; y < h; y++) {
          let ty = Math.floor(y * th / maxH * invScale);
          tyRowMap[y] = (useScale ? (((ty % th) + th) % th) : Math.min(th - 1, ty)) * tw;
        }
      }
      let __sumBefore = 0, __sumRawAfter = 0;
      if (__floor < 1) {
        if (!useRot) {
          for (let y = 0; y < h; y++) {
            const tyRow = tyRowMap[y];
            const rowOff = y * w;
            for (let x = 0; x < w; x++) {
              const a = rgba[(rowOff + x) * 4 + 3];
              if (!a) continue;
              const factor = factorTable[texGray[tyRow + txMap[x]]];
              __sumBefore += a;
              __sumRawAfter += Math.max(0, Math.min(255, Math.round(a * factor)));
            }
          }
        } else {
          for (let y = 0; y < h; y++) {
            const dy = y - cy;
            const rowOff = y * w;
            for (let x = 0; x < w; x++) {
              const a = rgba[(rowOff + x) * 4 + 3];
              if (!a) continue;
              const dx = x - cx;
              const sx = dx * cosR - dy * sinR + cx;
              const sy = dx * sinR + dy * cosR + cy;
              const tx = ((Math.floor(sx * tw / maxW * invScale) % tw) + tw) % tw;
              const ty = ((Math.floor(sy * th / maxH * invScale) % th) + th) % th;
              const factor = factorTable[texGray[ty * tw + tx]];
              __sumBefore += a;
              __sumRawAfter += Math.max(0, Math.min(255, Math.round(a * factor)));
            }
          }
        }
      }
      const __rawRatio = __sumBefore > 0 ? __sumRawAfter / __sumBefore : 1;
      const __damp = (__floor < 1 && __rawRatio < __floor) ? (1 - __floor) / (1 - __rawRatio) : 1;
      const finalFactor = __damp === 1 ? factorTable : Float64Array.from(factorTable, function (f) { return 1 - __damp * (1 - f); });
      __sumBefore = 0;
      let __sumAfter = 0;
      // PS PAT copied into a BRU stamp. These operations depend on both
      // coverage and grain, so a table of multiplication factors alone
      // cannot represent them. Depth mixes the result back into the nib.
      const blend = brush.abrStampBlend, paired = brush.abrPairedBurn;
      const overlay = blend === 'Ovrl' && paired, subtract = blend === 'Sbtr' && paired;
      // 普通减法没有完整纸纹时仍走原先的保护。这里的双笔只保留真实 PAT，
      // 纸纹大于笔尖而无相位时，以图心为锚点按文档像素取样，避免整幅压缩。
      if (!useRot && brush.abrPatternDiameter && k > 0 && (!toneCurve || subtract) && __floor === 1 &&
          (overlay || subtract || blend === 'linearBurn' || blend === 'CDdg' || blend === 'hardMix' || (blend === 'Sbtr' && tile))) {
        if (paired && !tile && Math.max(tw, th) * brush.textureScale > brush.abrPatternDiameter) {
          const step = brush.abrPatternDiameter / (Math.max(w, h) * brush.textureScale);
          for (let x = 0; x < w; x++) txMap[x] = ((Math.floor(tw/2 + (x-cx)*step) % tw) + tw) % tw;
          for (let y = 0; y < h; y++) tyRowMap[y] = (((Math.floor(th/2 + (y-cy)*step) % th) + th) % th) * tw;
        }
        const alpha = new Uint8Array(w * h);
        // 低流量减法纸纹直接逐印烘焙会被密集落印填满。透明率按乘积累积，
        // 对数厚度可直接相加。估计横、纵两向的覆盖，再将减去纸纹后的余量
        // 分回每一印。原笔径、点距、流量和副笔像素均保持独立可编辑。
        const flow = paired?.flow, spacing = paired?.spacing;
        let along, across, optical;
        if (subtract && flow > 0 && flow < 1 && spacing > 0 && spacing < 100) {
          const step = Math.max(w, h) * spacing / 100;
          along = new Float64Array(h);
          across = new Float64Array(w);
          optical = Float64Array.from({length:256}, (_,i) => -Math.log1p(-flow * (i / 255)));
          for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
            const depth = optical[rgba[(y*w+x)*4+3]] / step;
            along[y] += depth;
            across[x] += depth;
          }
        }
        function stampAt(total, a, g, single) {
          if (total <= optical[a] || !g) return single;
          const ink = -Math.expm1(-total);
          const paper = ink - k * Math.min(ink, g / 255);
          if (paper >= 1) return a;
          return Math.min(a, -255 * Math.expm1(Math.log1p(-paper) * optical[a] / total) / flow);
        }
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = y * w + x, a = rgba[i * 4 + 3];
            if (!a) continue;
            const raw = texGray[tyRowMap[y] + txMap[x]];
            const g = toneCurve ? 255 * toneCurve[raw] : raw;
            const mixed = overlay ? (a < 128 ? 2 * a * g / 255 : 255 - 2 * (255 - a) * (255 - g) / 255) :
              blend === 'linearBurn' ? Math.max(0, a + g - 255) :
              blend === 'Sbtr' ? Math.max(0, a - g) :
              blend === 'CDdg' ? (g === 255 ? 255 : Math.min(255, a * 255 / (255 - g))) :
              (a + g >= 255 ? 255 : 0);
            const single = a + (mixed - a) * k;
            alpha[i] = Math.round(along
              ? (stampAt(along[y], a, g, single) + stampAt(across[x], a, g, single)) / 2 : single);
            __sumBefore += a;
            __sumAfter += alpha[i];
          }
        }
        // Preserve the original fallback if a mask would lose every mark.
        if (__sumAfter) {
          for (let i = 0; i < alpha.length; i++) rgba[i * 4 + 3] = alpha[i];
          rgba.__bakeAlphaRatio = __sumAfter / __sumBefore;
          rgba.__bakeRawRatio = rgba.__bakeAlphaRatio;
          rgba.__bakeDampScale = 1;
          return rgba;
        }
        __sumBefore = 0;
      }
      if (!useRot) {
        for (let y = 0; y < h; y++) {
          const tyRow = tyRowMap[y];
          const rowOff = y * w;
          for (let x = 0; x < w; x++) {
            const idx = (rowOff + x) * 4 + 3;
            const a = rgba[idx];
            if (!a) continue;
            const __newA = Math.max(0, Math.min(255, Math.round(a * finalFactor[texGray[tyRow + txMap[x]]])));
            rgba[idx] = __newA;
            __sumBefore += a;
            __sumAfter += __newA;
          }
        }
      } else {
        for (let y = 0; y < h; y++) {
          const dy = y - cy;
          const rowOff = y * w;
          for (let x = 0; x < w; x++) {
            const idx = (rowOff + x) * 4 + 3;
            const a = rgba[idx];
            if (!a) continue;
            const dx = x - cx;
            const sx = dx * cosR - dy * sinR + cx;
            const sy = dx * sinR + dy * cosR + cy;
            const tx = ((Math.floor(sx * tw / maxW * invScale) % tw) + tw) % tw;
            const ty = ((Math.floor(sy * th / maxH * invScale) % th) + th) % th;
            const __newA = Math.max(0, Math.min(255, Math.round(a * finalFactor[texGray[ty * tw + tx]])));
            rgba[idx] = __newA;
            __sumBefore += a;
            __sumAfter += __newA;
          }
        }
      }
      rgba.__bakeAlphaRatio = __sumBefore > 0 ? __sumAfter / __sumBefore : 1;
      rgba.__bakeRawRatio = __rawRatio;   /* 阻尼前的原始保留率（诊断用） */
      rgba.__bakeDampScale = __damp;      /* 衰减被等比减弱的比例，1 = 未阻尼 */
      return rgba;
    }
  
    function bakeGrainIntoRGBA(rgba, w, h, strength, seed) {
      const noise = grainNoise(w, h, seed || 1, 3);
      const rawStrength = strength === undefined ? 0.35 : Number(strength);
      const k = Number.isFinite(rawStrength) ? Math.max(0, Math.min(1, rawStrength)) : 0.35;
      for (let i = 0; i < w * h; i++) {
        const a = rgba[i * 4 + 3];
        if (!a) continue;
        const n = 1 - k + k * noise[i];
        rgba[i * 4 + 3] = Math.max(0, Math.min(255, Math.round(a * n)));
      }
      return rgba;
    }

    // A procedural BRU dab uses its light pixels as coverage. The per-tip
    // texture is tiled around the dab center, without a circular clip.
    // Keep the continuous scale until a sample's final integer coordinate.
    function bruDabMask(texture, side, textureScale) {
      const scale = Math.max(0.02, Math.min(20, textureScale || 1));
      const span = Math.max(texture.w, texture.h), halfPeriod = side * scale;
      const sampleAxis = function (pixel, length) {
        const offset = (2 * pixel + 1 - side) * span;
        const index = Math.floor((length * halfPeriod + offset) / (2 * halfPeriod));
        return (index % length + length) % length;
      };
      const sampleX = new Uint32Array(side);
      for (let x = 0; x < side; x++) sampleX[x] = sampleAxis(x, texture.w);
      const mask = new Uint8Array(side * side);
      for (let y = 0; y < side; y++) {
        const row = sampleAxis(y, texture.h) * texture.w;
        for (let x = 0; x < side; x++) mask[y * side + x] = texture.gray[row + sampleX[x]];
      }
      return mask;
    }

    return {
      bruDabMask,
      bakeTipTransform,
      dualBlendCode,
      dualLayerStats256,
      tipAlphaStats,
      bakeDualTip, kritaBurnTip,
      grainNoise,
      bakeTextureIntoRGBA,
      bakeGrainIntoRGBA
    };
  }

  const api = { create };
  if (typeof module !== "undefined" && module.exports && typeof process !== "undefined") module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { tipBake: api });
})(typeof globalThis !== "undefined" ? globalThis : this);
