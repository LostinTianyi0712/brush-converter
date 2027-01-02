/* BrushConv Krita、GIMP、ibisPaint、MyPaint、Painter、Infinite Painter、MediBang、PNG 与 SAI2 导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      ir,      isNode, util, pbScan, png, hsjModel, gimp, mypaint, krita, genericBrush, medibang, medibangIni, sai2,
      infpainter, ibispaint, pressureSizeOn, rawBrushUnchanged, withSizeAndSpacing,
      withExportSettings, tipToRGBA, isProceduralSquareTip, isKritaSpikedTip, isProceduralShapedTip,
      synthTip, sanitizeName, expandTinySquareTip, textureGray, fixedGrainScale, bruDabMask, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnProfiles,
      bruBurnFleckPaper, bruBurnFleckProfiles, bakeTextureIntoRGBA, bakeTipTransform, dualBlendCode,
      bakeDualTip, kritaBurnTip, abrTransferWarnings
    } = deps;

    /* 单笔目标极小正片叠底副笔平铺救墨：主笔较实、副笔尺寸 < 主笔 1/4 且居中单贴正片叠底后
       平均覆盖率掉到原主笔 5% 以下时，在主笔轮廓内错行平铺副笔颗粒，避免天生会画/Krita/GIMP/
       MediBang/SAI2/Infinite Painter/Painter 产出几乎空白的空气笔。 */
    function recoverTinyMultiplyDualTip(brush, mainTip, bakedTip, opts) {
      const info = brush && brush.dualBrush;
      const subRaw = brush && brush.dualTip;
      const subSize = info && (info.diameter || info.sizePx);
      if (!brush || !brush.dualOn || !mainTip || !mainTip.rgba || !bakedTip || !bakedTip.rgba || !subRaw ||
          !(subSize > 0 && brush.sizePx > 0 && subSize < brush.sizePx / 4) ||
          info?.flip || info?.flipX || info?.flipY ||
          (opts && (opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy || opts.dualBakeGuard === false))) return null;
      const blend = dualBlendCode(brush.dualBlendMode !== undefined ? brush.dualBlendMode : info.blend, brush.source, false);
      if (blend !== 'mltp') return null;
      const sub = subRaw.rgba ? subRaw : tipToRGBA({ tip: subRaw });
      if (!sub || !sub.rgba || sub.w !== sub.h) return null;
      const coverage = ibisMeanAlpha(mainTip);
      if (coverage < 64 || ibisMeanAlpha(bakedTip) >= coverage * 0.05 || ibisMeanAlpha(sub) < 12) return null;
      const w = bakedTip.w, h = bakedTip.h;
      const period = Math.max(2, Math.round(Math.max(w, h) * subSize / brush.sizePx));
      const rgba = mainTip.w === w && mainTip.h === h
        ? new Uint8Array(mainTip.rgba) : png.resize(mainTip.rgba, mainTip.w, mainTip.h, w, h);
      const grainSpan = Math.min(Math.max(w, h), Math.round(period * sub.w / subSize));
      const coarse = Math.max(period, grainSpan);
      for (let y = 0; y < h; y++) {
        const sy = Math.floor((y % period) * sub.h / period);
        const gy = Math.floor((y % coarse) * sub.h / coarse);
        const shift = Math.floor(y / period) % 2 ? Math.floor(period / 2) : 0;
        for (let x = 0; x < w; x++) {
          const sx = Math.floor(((x + shift) % period) * sub.w / period);
          const a = sub.rgba[(sy * sub.w + sx) * 4 + 3] / 255;
          const i = (y * w + x) * 4 + 3;
          const gx = Math.floor((x % coarse) * sub.w / coarse);
          const grain = sub.rgba[(gy * sub.w + gx) * 4 + 3] / 255;
          const coverageAtPixel = Math.min(1, 0.025 + 0.35 * a + 1.12 * grain);
          rgba[i] = Math.round(rgba[i] * coverageAtPixel);
        }
      }
      return { w, h, rgba };
    }

    /* 把双笔刷的第二支笔尖按 alpha 合成进主笔尖（近似，非 PS 的双笔尖混合算法） */
    function bakedTipFor(brush, opts, source) {
      opts = opts || {};
      let tip = tipToRGBA(brush, { resolveOpaqueBru: true }) || synthTip(brush, 256, opts);
      if (opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data) && opts.noDualBake !== true) {
        const continuous = source && kritaBurnTip(tip, brush, source, opts);
        if (continuous) return continuous;
        const baked = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy);
        tip = recoverTinyMultiplyDualTip(brush, tip, baked, opts) || baked;
      }
      return tip;
    }

    /* 双笔混合模式归一：Procreate 解析出的是数字 0–11，其它格式可能是 'Mltp'/'scrn' 等 PS 码或英文名。
       旧的烘焙分支只对字符串做 substr 匹配，数字与 0(normal) 全落到 multiply。 */
    // Native Procreate modes independently calibrated on the two drawing apps.
    // The other numeric table predates these archives and uses different indices.
    /* 【第443轮（作者：Lead）】Procreate 副混合码 → 烘焙合成族**全表**。
       改前只有 {1:mltp, 11:ovrl, 19:drkn} 三条，其余码落到下面那张 **BRU 12 元数组**上按
       Procreate 的编号去索引 —— 两套编号不是一回事，于是 42 支 Procreate 双笔里 13 支（31%）
       合成方向反了（普查 `_probe/r443-dual-semantics/census_all.json`）：
         · difference(6) → 数组[6]='scrn'  ⇒ 差值镂空被当成屏幕提亮（#03 糸｜用力空心，
           第421轮专门写 `compensateOpacity` 救它，根因就在这行）
         · subtract(4) → 数组[4]='mltp'  ⇒ 减算被当成乘积
         · divide(7)/colorDodge(9) → 'mltp' ⇒ 提亮被当成变暗
         · linearDodge(8) → 数组[8]='ovrl' ⇒ 加法被当成叠加对比
         · normal3(28) → 数组无此项 ⇒ '' ⇒ 落 `a1*a2` 乘积，而 normal 该走 `nrml` 分支里那套
           互补双笔形态判定（第183/237轮的 main / sub_cutout / over，w>=64 才启用）
       α 层可精确表达的族：nrml / mltp / drkn / scrn=add / lghn / ovrl / sub / diff / excl。
       颜色族（color/lum/hue/sat）与对比族（hardLight/softLight）在单 alpha 通道里没有对应运算，
       这里给最近族并已在 `brushLossReport` 记明近似关系 —— 不是静默落 normal。 */
    /* 【第445轮（作者：Lead）】**更正**：第443轮这张表是照一份手写的码→名表填的，而那份手写表
       与源码自身的两张权威表对不上 —— `procreate.dualBlendCodes`（名字→码）与 `bru.PRO_DUAL_BLEND_NAMES`
       （码→名字，注释写明「经真机双端实绘核实」）互相一致，只有我那张错。错位三处最要命：
         码 4 是 **lighten**（我当成 subtract）｜码 7 是 **subtract**（我当成 divide）｜
         码 8 是 **linearBurn**（我当成 linearDodge）｜码 26 才是 divide（我漏了）。
       ⇒ 第443轮这张表与 443 的 39 项测试期望值**同时**建立在错语义上（测试拿同一张错表推期望，
       典型的自己考自己）。本轮按源码权威表 + W3C Compositing 公开 alpha 公式重建。 */

    // The recommended 2048 setting (or absent opts) keeps existing native
    // passthrough. Selecting a smaller limit is an explicit resize request.
    function nativeGimpTipFits(brush, limit) {
      return !brush.tip || !Number.isFinite(limit) || limit <= 0 || limit >= 2048 ||
        Math.max(brush.tip.w, brush.tip.h) <= Math.max(1, limit);
    }

    // 灰度笔尖按面积分配覆盖率。彩色印章保留原生 RGB 和独立 Alpha。
    function resizeCoverage(src, sw, sh, dw, dh) {
      const gray = util.resizeMaskArea(src, sw, sh, dw, dh, {rgba:true});
      const out = new Uint8Array(dw * dh * 4).fill(255);
      for (let i = 0; i < gray.length; i++) out[4 * i + 3] = gray[i];
      return out;
    }

    // BRU's procedural per-tip pattern is the shape itself. The BRU reference
    // in export-procreate uses white as ink and applies Reverse Texture only
    // to a separate texture layer. Keep that polarity before dual masking.
    function bruDabShape(brush, opts) {
      const tex = textureGray({...brush, textureInverted:false});
      if (!tex || !tex.gray.length) return brush;
      const extent = Math.max(tex.w, tex.h);
      const side = Math.max(1, Math.round(Math.min(2048, opts.maxTipSize || 2048,
        Math.max(extent, brush.sizePx || 0, brush.maxSizePx || 0))));
      const data = bruDabMask(tex, side, brush.textureScale);
      return data.some(Boolean) ? {...brush, tip:{w:side,h:side,data}} : brush;
    }

    const bruBurnWarning = '按画世界原始主副笔间距合成颜色加深效果。两个方向的连续笔迹为近似值，单击或改变尺寸后会有差异。';

    // Turn independent cumulative profiles into one static impression.
    // Optical depth is additive for repeated alpha-over stamps. Integrate
    // over a pitch first so a narrow strip cannot alias on every dab.
    function burnDepth(profile, gain, pitch) {
      const total = new Float64Array(profile.length+1);
      let first = 0, second = 0;
      for (let i = 0; i < profile.length; i++) {
        const v = -Math.log1p(-Math.min(1 - Number.EPSILON, gain * profile[i]));
        total[i+1] = total[i] + v;
        first += (i+.5)*v;
        second += (i+.5)**2*v;
      }
      const mass = total[profile.length];
      if (!mass) return new Float64Array(profile.length);
      const centre = first / mass;
      const variance = Math.max(0, second / mass - centre*centre);
      // The RMS projection of a pitch onto either axis is pitch / sqrt(2).
      // Compensate the box filter's variance (width²/12) before blurring
      // so smoothing the phases doesn't inflate the stroke width.
      const width = Math.min(pitch * Math.SQRT1_2, Math.sqrt(6 * variance));
      if (width < 1) return profile.map((_,i) => total[i+1] - total[i]);
      const scale = Math.sqrt(1 - width*width / (12*variance));
      const integral = v => {
        if (v <= 0) return 0;
        if (v >= profile.length) return total[profile.length];
        const i = Math.floor(v);
        return total[i] + (total[i+1] - total[i]) * (v-i);
      };
      return profile.map((_,i) => {
        const v = centre + (i+.5-centre) / scale;
        return (integral(v + width/(2*scale)) - integral(v - width/(2*scale))) / width;
      });
    }

    function bruBurnStamp(b, opts, separateOpacity, separateTexture = false, profiles) {
      if (!(b.opacity > 0 && b.opacity <= 1 && b.sizePx > 0)) return;
      const n = Math.min(1024, Math.floor(opts.maxTipSize || 2048), Math.max(256, Math.round(b.sizePx)));
      const p = profiles || bruBurnProfiles(b, n);
      if (!p) return;
      const gain = b.opacity * (separateOpacity ? 1 : b.opacity);
      const pitch = n * b.spacingPct / 100;
      // A companion IPV contains the original grain. The tip alone models
      // the no-texture control with the same secondary coverage.
      const plain = sub => sub.map((v,i) => v > 0 ? Math.max(0, 1 - (1-p.soft[i])/v) : 0);
      const rows = burnDepth(separateTexture ? plain(p.subH) : p.horizontal, gain, pitch);
      const cols = burnDepth(separateTexture ? plain(p.subV) : p.vertical, gain, pitch);
      const sum = arr => arr.reduce((a,v) => a+v, 0);
      const norm = Math.sqrt(sum(rows) * sum(cols)), mean = sum(p.grain) / p.grain.length;
      if (!(norm > 0 && mean > 0)) return;
      // The geometric mean treats both stroke directions symmetrically.
      // Grain modulates local coverage around its already projected mean.
      const k = pitch / norm;
      const data = new Uint8Array(n*n);
      for (let y=0; y<n; y++) for (let x=0; x<n; x++) {
        const i = y*n+x;
        const depth = k * rows[y] * cols[x] * (separateTexture ? 1 : p.grain[i] / mean);
        data[i] = Math.round(-255 * Math.expm1(-depth));
      }
      if (!data.some(Boolean)) return;
      return {...b, dualOn:false, tip:{w:n,h:n,data}, bruBurnApproximation:true,
        ...(separateTexture ? {textureImg:{w:p.grainSize || n,h:p.grainSize || n,data:p.grain},textureInverted:false,textureDepth:1} : {})};
    }

    const bruFleckWarning = '画世界的稀疏纸纹与长方形副笔按原间距和颜色加深近似合成，纹理位置与连续笔迹有差异。';

    // Average Color Burn over the whole source tile. For a given gray,
    // row and column coverage are separable. Match a pitch of ink by
    // reducing weak flecks first, leaving the strongest shade intact.
    function fleckTransfer(p, step) {
      const counts = new Uint32Array(256);
      let peak = 0;
      for (const g of p.grain) {
        counts[g]++;
        if (g>peak) peak=g;
      }
      const sum = a => a.reduce((s,v) => s+v,0);
      const expected = p.side * step * Math.sqrt(sum(p.horizontal)*sum(p.vertical));
      const mass = new Float64Array(256);
      let top = 0;
      for (let g=1; g<=peak; g++) {
        if (!counts[g]) continue;
        let x=0,y=0,hi=0,vi=0;
        for (let i=0; i<p.side; i++) {
          const q = 1 - p.soft[i]*g/255;
          const a = p.subH[i] > q ? 1 - q/p.subH[i] : 0;
          const b = p.subV[i] > q ? 1 - q/p.subV[i] : 0;
          x+=a; y+=b;
          hi=Math.max(hi,a); vi=Math.max(vi,b);
        }
        top=Math.max(top,hi*vi);
        mass[g]=counts[g]*x*y/p.grain.length;
      }
      if (!(top >= 1/255 && expected > 0)) return;
      let lo=0, hi=64;
      for (let i=0; i<16; i++) {
        const power = (lo+hi)/2;
        let total = 0;
        for (let g=1; g<=peak; g++) if (mass[g]) total+=mass[g]*Math.pow(g/peak,power);
        if (total>expected*top) lo=power;
        else hi=power;
      }
      return Float64Array.from({length:256},(_,g) => g && g<=peak ? Math.pow(g/peak,lo)/top : 0);
    }

    // A fixed paper cannot follow both the canvas and a moving impression.
    // Sample at the physical tile period. Compare the cumulative ink along
    // both axes with the source profiles to avoid a blank or clumped crop.
    function bruFleckStamp(brush, b, opts, separateOpacity, separateTexture = false) {
      if (!(b.opacity > 0 && b.opacity <= 1 && b.sizePx > 0)) return;
      const n = Math.min(1024, Math.floor(opts.maxTipSize || 2048), Math.max(256, Math.round(b.sizePx)));
      const p = bruBurnFleckProfiles(brush, n);
      if (!p) return;
      if (separateTexture) {
        const plain = bruBurnStamp(b, opts, separateOpacity, true, p);
        return plain && {...plain, bruFleckApproximation:true};
      }
      const period = p.period, tile = p.grainSize, span = tile * b.sizePx / period;
      const gain = b.opacity * (separateOpacity ? 1 : b.opacity);
      const step = b.spacingPct / 100;
      if (!(step > 0 && span > 0 && Number.isFinite(span))) return;
      const transfer = fleckTransfer(p, step);
      if (!transfer) return;
      function patch(size) {
        const axis = new Int32Array(size), radius = new Float64Array(size);
        const h = new Float64Array(size), v = new Float64Array(size);
        const targetH = new Float64Array(size), targetV = new Float64Array(size);
        const row = new Float64Array(size), col = new Float64Array(size);
        for (let i=0; i<size; i++) {
          const u = (i+.5)/size - .5, k = Math.floor((u+.5)*n);
          axis[i] = Math.floor(u*span);
          radius[i] = p.soft[k];
          h[i] = p.subH[k];
          v[i] = p.subV[k];
          targetH[i] = step * size * p.horizontal[k];
          targetV[i] = step * size * p.vertical[k];
        }
        const xs = new Uint32Array(size);
        const wrap = x => (x%tile + tile)%tile;
        function difference(actual, target) {
          let left=0, right=0, error=0;
          for (let i=0,j=size-1; i<size; i++,j--) {
            left += actual[i] - target[i];
            right += actual[j] - target[j];
            error += left*left + right*right;
          }
          return error / size + left*left;
        }
        return (cx,cy,data) => {
          row.fill(0);
          col.fill(0);
          for (let x=0; x<size; x++) xs[x]=wrap(cx+axis[x]);
          for (let y=0; y<size; y++) {
            const line = tile * wrap(cy+axis[y]);
            if (!h[y]) continue;
            for (let x=0; x<size; x++) {
              const g = p.grain[line+xs[x]];
              if (!transfer[g] || !v[x]) continue;
              const vertical = 1 - (1 - radius[x]*g/255) / v[x];
              const horizontal = 1 - (1 - radius[y]*g/255) / h[y];
              if (horizontal <= 0 || vertical <= 0) continue;
              const ink = Math.min(1,horizontal*vertical*transfer[g]);
              if (data) data[y*size+x] = Math.round(ink * 255 * gain);
              else { row[y]+=ink; col[x]+=ink; }
            }
          }
          return difference(row,targetH) + difference(col,targetV);
        };
      }
      const steps = Math.max(4,Math.min(24,Math.ceil(2*period/(step*b.sizePx))));
      const evaluate = patch(Math.min(n,160,Math.floor(2000/steps)));
      let cx=0,cy=0,best=Infinity;
      for (let j=0; j<steps; j++) for (let i=0; i<steps; i++) {
        const x=Math.floor((i+.5)*tile/steps), y=Math.floor((j+.5)*tile/steps);
        const err=evaluate(x,y);
        if (err<best) {best=err; cx=x; cy=y;}
      }
      const data = new Uint8Array(n*n);
      patch(n)(cx,cy,data);
      if (!data.some(Boolean)) return;
      return {...b, dualOn:false, tip:{w:n,h:n,data}, bruFleckApproximation:true};
    }

    // Static artwork must be sampled on its final pixel grid. Compressing a
    // precomputed sparse patch afterwards can skip an entire row of flecks.
    // A bare GBR needs the angle baked in. IPV keeps a native initial angle.
    function projectedPaperMask(b, side, paper, frame, rotate) {
      const {n, tile, density, cover, strength} = paper;
      const {ratio, step, band, cos, sin, px, py} = frame;
      const short = ratio*band;
      const sourceBand = b._bruNativeSpacingFormula === 1 ? Math.min(1, step) : band;
      const wrap = x => (x%n + n)%n;

      function width95(profile, mass) {
        let lo=0, hi=profile.length-1, left=0, right=0;
        while (lo<hi && (left+=profile[lo])<mass*.025) lo++;
        while (hi>lo && (right+=profile[hi])<mass*.025) hi--;
        return hi-lo+1;
      }

      // A 1–2 px band can straddle the row centres. Integrate its
      // fractional coverage on a 2x grid without enlarging the output.
      const samples = short*side<3 ? 2 : 1;
      function sampler(size) {
        const grid=size*samples;
        // Pixel centres inside the band fit a rectangle enlarged by one
        // pixel diagonal on each dimension. Keep the sparse lookup bounded.
        const count = Math.min(grid*grid, Math.ceil((grid+2)*(short*grid+2)));
        const xs=new Float64Array(count), ys=new Float64Array(count);
        const bin=new Uint16Array(count), dest=new Uint32Array(count);
        const actual=new Float64Array(size), target=new Float64Array(size);
        let length=0;
        for (let y=0; y<grid; y++) {
          const dy=((y+.5)/grid-.5)*(b.flipY ? -1 : 1);
          if (!rotate && Math.abs(dy)>short/2) continue;
          for (let x=0; x<grid; x++) {
            const dx=((x+.5)/grid-.5)*(b.flipX ? -1 : 1);
            const u=rotate ? cos*dx+sin*dy : dx;
            const v=(rotate ? cos*dy-sin*dx : dy)/ratio;
            if (Math.abs(v)>band/2 || u*u+v*v>.25) continue;
            xs[length]=wrap((cos*u-sin*v*ratio)*px);
            ys[length]=wrap((sin*u+cos*v*ratio)*py);
            bin[length]=Math.min(size-1, Math.floor((u+.5)*size));
            dest[length++]=Math.floor(y/samples)*size+Math.floor(x/samples);
          }
        }
        // f90 steps on the short edge. Integrate the visible portion of
        // the ellipse over one pitch before switching to a static tip.
        const mean=density*cover*short*size*samples*samples;
        for (let k=0; k<size; k++) {
          const f=2*(k+.5)/size-1;
          target[k]=mean*Math.min(1, Math.sqrt(1-f*f)/sourceBand);
        }
        const mass=target.reduce((a,v)=>a+v,0), width=width95(target,mass);
        function evaluate(cx, cy, output) {
          actual.fill(0);
          let total=0;
          for (let i=0; i<length; i++) {
            const x=(cx+xs[i])|0, y=(cy+ys[i])|0;
            const value=tile[(y<n ? y : y-n)*n + (x<n ? x : x-n)];
            if (!value) continue;
            total+=value;
            actual[bin[i]]+=value;
            if (output) output[dest[i]]+=value;
          }
          // Compare cumulative coverage from both ends, total ink, and
          // the span of the central 95% so a single clump cannot win.
          if (!total) return Infinity;
          // Excess ink can be attenuated after projection. Account for that
          // option without discarding the original concentration preference.
          const pixel=255*samples*samples;
          const scale=total>mass+pixel ? Math.max(mass,pixel)/total : 1;
          let left=0, right=0, error=0;
          for (let i=0,j=size-1; i<size; i++,j--) {
            left+=actual[i]*scale-target[i];
            right+=actual[j]*scale-target[j];
            error+=left*left+right*right;
          }
          const delta=width95(actual,total)-width;
          return error/size+left*left+(delta*mass/size)**2 + .5*((1-scale)*mass)**2;
        }
        // A single isolated dot can fall between every sampled phase.
        // Align one real pixel with the tile peak as a last resort.
        function align(peak) {
          let site=length>>1;
          while (site+1<length && dest[site]%size<(size-1)/2) site++;
          return [wrap(peak%n+.5-xs[site]), wrap(Math.floor(peak/n)+.5-ys[site])];
        }
        return {evaluate, length, mass, align};
      }

      // A regular grid can miss every stripe. Cover the space between its
      // points with a bounded Halton sequence, then check full-size finalists.
      function phase(i, base) {
        let x=0, unit=n;
        while (i>0) {unit/=base; x+=(i%base)*unit; i=Math.floor(i/base);}
        return x;
      }
      const steps = width => Math.max(3, Math.min(32, Math.ceil(n/(Math.abs(px)*width))));
      const nx=steps(Math.hypot(cos,sin*short)), ny=steps(Math.hypot(sin,cos*short));
      const probe=Math.min(side,192,Math.ceil(Math.sqrt(4e6/(nx*ny))));
      const coarse=sampler(probe), picks=[];
      const limit=Math.max(2,Math.min(12,Math.floor(2e6/(side*side*short))));
      function tryPhase(x,y) {
        const error=coarse.evaluate(x,y);
        if (!Number.isFinite(error) || (picks.length===limit && error>=picks[limit-1].error)) return;
        picks.push({x,y,error});
        picks.sort((a,b)=>a.error-b.error);
        if (picks.length>limit) picks.pop();
      }
      for (let j=0; j<ny; j++) for (let i=0; i<nx; i++) tryPhase((i+.5)*n/nx,(j+.5)*n/ny);
      const count=Math.min(4096, Math.floor(8e6/Math.max(1,coarse.length)));
      for (let i=1; i<=count; i++) tryPhase(phase(i,2),phase(i,3));
      const full=probe===side ? coarse : sampler(side);
      const radius=full.length*picks.length*9<=3e6 ? 1 : 0;
      let cx=0, cy=0, best=Infinity;
      for (const q of picks) for (let j=-radius; j<=radius; j++) for (let i=-radius; i<=radius; i++) {
        const x=wrap(q.x+i), y=wrap(q.y+j);
        const error=full.evaluate(x,y);
        if (error<best) {best=error;cx=x;cy=y;}
      }
      if (!full.length) return;
      if (!Number.isFinite(best)) [cx,cy]=full.align(paper.peak);
      const data=new Uint8Array(side*side);
      const raw=samples===1 ? data : new Uint16Array(side*side);
      full.evaluate(cx,cy,raw);
      // A patch shorter than one stripe period may paint a full stripe on
      // every dab. Allow for one missing pixel and 8-bit rounding first.
      let total=0, hits=0;
      for (let i=0; i<data.length; i++) {
        const v=data[i]=Math.round(raw[i]*strength/(samples*samples));
        if (v) {total+=v; hits++;}
      }
      const expected=full.mass*strength/(samples*samples);
      if (total>expected+255*strength+hits/2 && expected>0) {
        // A sub-pixel fleck should leave one printable mark, not round
        // to zero and trigger the texture-free fallback.
        const scale=Math.max(expected,255*strength)/total;
        for (let i=0; i<data.length; i++) data[i]=Math.round(data[i]*scale);
      }
      if (data.some(Boolean)) return data;
    }

    const fixedBruWarning = '画世界的固定纸纹与正片叠底副笔已合成亮片笔尖，纸纹会随落点移动，疏密和连续叠色是近似值。';

    // Fixed BRU paper has canvas coordinates. A static tip gets one patch
    // at the native scale. Choose a representative phase by comparing the
    // coverage along the tip with the entire tile, including empty areas.
    function fixedBruStamp(b, opts, separateOpacity, separateTexture = false, raster) {
      const diameter = b.sizePx, ratio = (b.roundness ?? 100) / 100;
      const step = b.spacingPct / 100, opacity = b.opacity;
      const period = b._grainRgba.w * b.textureScale;
      const sub = b.dualTip, subStep = b.dualBrush.spacing / 100;
      if (!(diameter > 0 && ratio > 0 && ratio <= 1 && step > 0 &&
            opacity > 0 && opacity <= 1 && period > 0 && subStep > 0)) return;
      const alpha = sub.rgba || sub.data, stride = sub.rgba ? 4 : 1;
      if (!alpha || alpha.length !== sub.w * sub.h * stride) return;
      let sum = 0;
      for (let i = stride - 1; i < alpha.length; i += stride) sum += alpha[i];
      if (!sum) return;
      // The continuous secondary crosses the main stroke independently.
      // Both passes receive tool opacity. GTP and IPV retain one native pass.
      const cover = 1 - Math.pow(1 - sum / (255 * sub.w * sub.h), Math.max(1, 1 / subStep));
      const strength = opacity * (separateOpacity ? 1 : opacity);
      const n = Math.min(1024, Math.max(1, Math.round(period)));
      const tile = fixedBruMask(b, n, period);
      if (!tile) return;
      let ink = 0, peak = 0;
      for (let i = 0; i < tile.length; i++) {
        ink += tile[i];
        if (tile[i] > tile[peak]) peak = i;
      }
      if (!ink) return;
      const density = ink / tile.length;
      const side = Math.max(1, Math.min(1024, Math.floor(opts.maxTipSize || 2048), Math.round(diameter)));
      // Limit overlapping impressions to one interval's worth of paper.
      const span = n * diameter / period;
      const band = Math.min(1, step / ratio);
      // Counter the subsequent stamp rotation to keep the sampled paper
      // upright at the source angle.
      const angle = (b.angle || 0) * Math.PI / 180;
      const cos = Math.cos(angle), sin = Math.sin(angle);
      const px = b.flipX ? -span : span, py = b.flipY ? -span : span;
      if (raster && !separateTexture && ratio>=.05 && side*Math.min(step,ratio)>=1) {
        const rotate = raster === 'gbr';
        const mask = projectedPaperMask(b, side, {n,tile,density,cover,strength,peak},
          {ratio,step,band,cos,sin,px,py}, rotate);
        if (mask) return {...b, dualOn:false, tip:{w:side,h:side,data:mask}, fixedBruApproximation:true,
          roundness:100, angle:rotate ? 0 : b.angle, flipX:false, flipY:false};
      }
      const data = new Uint8Array(side * side);
      function project(size, cx, cy, output) {
        const difference = new Float64Array(size);
        for (let y = 0; y < size; y++) {
          const v = (y + .5) / size - .5;
          if (Math.abs(v) > band / 2) continue;
          for (let x = 0; x < size; x++) {
            const u = (x + .5) / size - .5;
            if (u*u + v*v > .25) continue;
            const ix = (Math.floor(cx + (cos*u - sin*v*ratio)*px) % n + n) % n;
            const iy = (Math.floor(cy + (sin*u + cos*v*ratio)*py) % n + n) % n;
            const value = separateTexture ? 255 : tile[iy*n + ix];
            if (output) {
              output[y*size+x] = Math.round(value * strength);
            } else {
              difference[x] += value - density * cover;
            }
          }
        }
        // Compare cumulative ink from both ends. This also rejects a
        // single central clump with the right total but the wrong width.
        let left = 0, right = 0, error = 0;
        for (let i = 0; i < size; i++) {
          left += difference[i];
          right += difference[size-1-i];
          error += left * left + right * right;
        }
        return error / size + left * left;
      }
      let cx = n / 2, cy = n / 2, best = Infinity;
      if (!separateTexture) {
        // Sweep the tile with a grid based on the projected footprint.
        // Narrow strokes need more positions across than along their length.
        const short = ratio * band;
        const steps = width => Math.max(3, Math.min(32, Math.ceil(period / (diameter * width))));
        const nx = steps(Math.hypot(cos, sin*short)), ny = steps(Math.hypot(sin, cos*short));
        const probe = Math.min(side, 192, Math.ceil(Math.sqrt(4e6 / (nx * ny))));
        for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
          const x = (i + .5) * n / nx, y = (j + .5) * n / ny;
          const err = project(probe, x, y);
          if (err < best) {best = err; cx = x; cy = y;}
        }
      }
      project(side, cx, cy, data);
      if (!data.some(Boolean)) project(side, peak % n + .5, Math.floor(peak / n) + .5, data);
      if (!data.some(Boolean)) return;
      return {...b, dualOn:false, tip:{w:side,h:side,data}, fixedBruApproximation:true,
        ...(separateTexture ? {textureImg:{w:n,h:n,data:tile},textureInverted:false} : {})};
    }

    // A maximum-transfer paper stays fixed while the head moves. Folding
    // that tile into every impression would fill its holes on turns. Keep
    // the head and point to the separate artwork at its calibrated scale.
    function independentPaperNote(brush, opts, ipv = false) {
      if (opts.fidelity === false || opts.noTextureBake || opts.grainBake === false ||
          brush?._params?.renderingMaxTransfer !== true || !(brush.textureDepth > 0) ||
          typeof fixedGrainScale !== 'function') return;
      const scale = fixedGrainScale(brush);
      if (!(scale > 0)) return;
      const pixels = Math.round(brush._grainRgba.w * scale);
      if (!(pixels > 0 && Number.isSafeInteger(pixels))) return;
      return '独立笔尖无法保留画布固定纸纹。' + (ipv ? '请使用配套纹理作品。' :
        '可另选“纹理图片 .png”导出原图作为蒙版。') + '按原比例，整张纹理在画布上约宽 ' + pixels + ' 像素。';
    }

    const paperStampWarning = '原固定纸纹在独立笔尖中按原图采样，按连续盖印估算整笔不透明度。纹理会随笔尖移动，单击浓度可能变浅。';
    const paperPresetWarning = '配套笔尖按单次盖印保留原始纸纹明暗，工具预设保留原流量和不透明度。纹理会随笔尖移动，连续画线可能偏浓。';

    // A bare stamp has no canvas texture layer. For an accumulating Multiply
    // stroke with neutral opacity and flow, keep the actual grain in the mask.
    // Estimate its repeated coverage by the horizontal and vertical profiles
    // and compensate the excess at stroke level. A maximum-transfer brush
    // does not obey this accumulation rule.
    function paperStamp(brush, standaloneIpv, preset) {
      const raw = brush._params;
      if (brush.source !== 'procreate' || raw?.textureApplication !== 1 ||
          raw.renderingMaxTransfer !== false || brush.grainBlendMode !== 1 ||
          raw.grainDepthJitter || raw.textureDepthTilt || brush.grainDepthJitter ||
          brush.textureBrightness || brush.textureContrast || brush.textureRotation ||
          !(brush.textureScale > 0) || brush.opacity !== 1 || brush.flowPct !== 1 ||
          brush.scatterOn || brush.pressureSize || brush.angleJitterDeg || brush.sizeJitterPct ||
          !(brush.spacingPct > 0 && brush.spacingPct <= 50) ||
          brush.tip.w !== brush.tip.h || brush.tip.w > 4096) return brush;
      const tip = tipToRGBA(brush);
      const tex = textureGray(brush);
      if (!tip || !tex || !tex.gray.length || brush.textureDepth > 1) return brush;
      const side = tip.w;
      const period = side * brush.textureScale;
      const unit = period / Math.max(tex.w, tex.h);
      // Downsample the original tile once, without stretching a rectangular grain.
      const tw = Math.round(tex.w * unit), th = Math.round(tex.h * unit);
      if (!(tw >= 2 && th >= 2 && unit <= 1)) return brush;
      const tile = unit === 1 ? tex.gray : util.resizeMaskArea(tex.gray, tex.w, tex.h, tw, th);
      const depth = brush.textureDepth;
      const sample = (i, n) => ((i + Math.round((n - side) / 2)) % n + n) % n;
      const data = new Uint8Array(side * side);
      const base = new Float64Array(2 * side), marked = new Float64Array(2 * side);
      for (let y = 0; y < side; y++) {
        const row = sample(y, th) * tw;
        for (let x = 0; x < side; x++) {
          const i = y * side + x;
          const a = tip.rgba[i * 4 + 3];
          data[i] = Math.round(a * (1 - depth + depth * tile[row + sample(x, tw)] / 255));
          base[y] += a; base[side + x] += a;
          marked[y] += data[i]; marked[side + x] += data[i];
        }
      }
      const masked = {w:side,h:side,data};
      if (preset && data.some(Boolean)) {
        return {...brush, tip:masked, paperPresetStamp:true};
      }
      const step = standaloneIpv ? brush.spacingPct : Math.round(brush.spacingPct);
      const repeats = 100 / Math.max(1, step);
      const ink = profile => profile.reduce((sum, line) =>
        sum - Math.expm1(repeats * Math.log1p(-line / (255 * side))), 0);
      const mean = tile.reduce((sum, v) => sum + v, 0) / (255 * tile.length);
      const opacity = ink(base) * (1 - depth + depth * mean) / ink(marked);
      if (!(opacity >= 0.01 && opacity < 1)) return brush;
      if (standaloneIpv) return {...brush, tip:masked, opacity, paperStampApproximation:true};
      const gain = gimp.strokeOpacityGain({...brush, tip:masked, opacity});
      if (gain === null) return brush;
      // In a bare GIMP stamp, compensate the repeated base deposit while
      // keeping each positive grain deviation at its original amplitude.
      // Work on the original grid before filtering the stamp to its GBR size.
      for (let y = 0; y < side; y++) {
        const row = sample(y, th) * tw;
        for (let x = 0; x < side; x++) {
          const i = y * side + x;
          if (!data[i]) continue;
          const g = tile[row + sample(x, tw)] / 255;
          const highlight = tip.rgba[i * 4 + 3] * depth * Math.max(0, g - mean);
          const v = Math.round(gain * data[i] + (1 - gain) * highlight);
          data[i] = Math.max(1, Math.min(data[i], v));
        }
      }
      return {...brush, tip:masked, paperStampApproximation:true};
    }

    const wideBurnWarning = '双轴散布副笔按原始散布全宽合成单印，连续笔迹与单次点击的浓度和落点分布会有差异。';
    const burnPatternWarning = '已先按原图案的实际比例和深度处理主笔，再与副笔颜色加深。图案以中心取样，随笔尖重复，不能保留画布上的相位。';

    const colorBurnPatternWarning = '颜色加深图案按原比例和标称深度居中采样，已合入单印笔尖。图案会随笔尖重复，深度抖动无法保留。';

    // A single Colour Burn texture divides by the grain directly. With a
    // dual brush, Subtract and Linear Burn act before the secondary divisor.
    // A PAT may be wider than the brush. Sample its centre at native scale
    // instead of fitting a complete tile into the available tip rectangle.
    function burnPattern(brush, opts) {
      const blend = brush.textureBlendMode, scale = brush.textureScale;
      const pat = brush._patternPixels, local = !brush.dualOn;
      if (brush.source !== 'abr' || !brush.tip || !pat || brush.dynamicsControlTextureDepth ||
          brush.textureRotation || !(brush.textureDepth < 1 && scale >= .01 && scale <= 10) ||
          !(brush.sizePx > 0 && Number.isFinite(brush.sizePx))) return brush;
      if (local) {
        if (blend !== 'CBrn' || !brush.abrTextureCoverage || brush.dynamicsControlTextureDepth !== 0 ||
            brush.wetEdgesOn || ![1,3].includes(pat.mode) ||
            pat.data?.length !== pat.w * pat.h * pat.mode) return brush;
      } else if (!brush.dualTip?.data || opts.noDualBake || opts.dualBake === false || opts.bakeDualBlendLegacy ||
          brush.dualBrush?.enabled === false || (blend !== 'Sbtr' && blend !== 'linearBurn') ||
          dualBlendCode(brush.dualBlendMode ?? brush.dualBrush?.blend, brush.source, false) !== 'cbrn') return brush;
      const tex = textureGray(brush), tip = tipToRGBA(brush);
      if (!tip || !tex || !tex.w || !tex.h || tex.gray.length !== tex.w * tex.h) return brush;
      const {w, h} = tip;
      const step = brush.sizePx / (scale * Math.max(w, h));
      if (!(step > 0 && step <= 1)) return brush;
      const axis = (n, len) => Uint32Array.from({length:n}, (_, i) => {
        const pos = Math.floor((i + .5 - n / 2) * step + len / 2);
        return (pos % len + len) % len;
      });
      const xs = axis(w, tex.w), ys = axis(h, tex.h);
      const brightness = (brush.textureBrightness || 0) / 100;
      const contrast = 1 + (brush.textureContrast || 0) / 100;
      const tones = Float64Array.from({length:256}, (_, i) => {
        const tone = Math.min(1, Math.max(0, .5 + brightness + contrast * (i / 255 - .5)));
        return local ? tone : 255 * (blend === 'Sbtr' ? tone : 1 - tone);
      });
      const rgba = new Uint8Array(tip.rgba);
      let peak = 0, sum = 0;
      for (let y = 0; y < h; y++) {
        const row = ys[y] * tex.w;
        for (let x = 0; x < w; x++) {
          const p = 4 * (y * w + x) + 3, a = rgba[p];
          if (!a) continue;
          const tone = tones[tex.gray[row + xs[x]]];
          const remove = local ? a - (tone ? Math.max(0, 255 - (255 - a) / tone) : 0) : Math.min(a, tone);
          rgba[p] = Math.round(a - brush.textureDepth * remove);
          peak = Math.max(peak, rgba[p]);
          sum += rgba[p];
        }
      }
      // Preserve a faint original if downsampling could erase the new marks.
      if (!peak || (local && sum < Math.max(w, h) ** 2)) return brush;
      return {...brush, tip:{w,h,rgba}, burnPatternApproximation:local ? colorBurnPatternWarning : burnPatternWarning};
    }

    function bakeDabTexture(brush, opts, standaloneIpv = false, multiFrame = false) {
      if (opts.noTextureBake || opts.grainBake === false || opts.fidelity === false ||
          !brush.hasTexture || !(brush.textureDepth > 0)) return brush;
      const bruDab = brush.source === 'bru' && brush.bruTexturePerTip;
      if (bruDab && !brush.tip && brush.bruProceduralTip && brush._rawBruTexture && brush.textureDepth === 1)
        return bruDabShape(brush, opts);
      if (brush.dualOn || (brush.source === 'abr' && brush.textureBlendMode === 'CBrn')) return burnPattern(brush, opts);
      if (!brush.tip) return brush;
      const bru = bruDab && brush.bruTextureBlendMode === 0;
      if (!multiFrame && brush.source === 'procreate' && brush._params?.textureApplication === 1)
        return paperStamp(brush, standaloneIpv, !standaloneIpv && opts.gimpPreset);
      const pc = brush.source === 'procreate' && brush._params?.textureApplication === 0 && brush.grainBlendMode === 1;
      const abr = brush.source === 'abr' && brush.abrTextureCoverage && brush.textureBlendMode === 'Mltp';
      if (!bru && !pc && !abr) return brush;
      const tip = tipToRGBA(brush);
      if (!tip) return brush;
      const tone = {
        brightness: bru && brush.textureBrightness === 51 ? 0 : brush.textureBrightness || 0,
        contrast: bru && (brush._bruContrastAbsent || brush.textureContrast === 100) ? 0 : brush.textureContrast || 0
      };
      // A full-strength Multiply grain on Procreate's opaque Blank shape
      // is the stamp itself. Retain the native image grid and its zeroes.
      if (pc && hsjModel.isBlankSquareBundledShape(brush) && brush.textureDepth === 1 &&
          brush.textureScale === 1 && !brush.textureRotation && !tone.brightness && !tone.contrast &&
          tip.w === tip.h && tip.rgba.every((value, i) => i % 4 !== 3 || value === 255)) {
        const grain = textureGray(brush);
        if (grain && grain.w === grain.h && grain.gray.some(value => value > 0)) {
          return {...brush, tip:{w:grain.w, h:grain.h, data:grain.gray},
            ...(standaloneIpv && brush.grainRotationFollow && brush.angleFollowStroke !== false &&
              brush._rawNormalized?.bruRotationMode === brush.bruRotationMode
              ? {angleFollowStroke:true} : {})};
        }
      }
      const rgba = new Uint8Array(tip.rgba);
      // A static stamp uses nominal Depth. Minimum Depth limits dynamic
      // variation in Photoshop and Procreate, not individual pixel alpha.
      // PAT Scale is relative to the pattern's original pixel dimensions.
      const stamp = abr || pc ? {...brush, grainDepthMinimum:undefined,
        textureRotationIsRadians:pc, snapQuarterTurns:pc,
        abrFilterPattern:abr && standaloneIpv && Math.max(tip.w, tip.h) <= Math.min(opts.maxTipSize || 2048, 512),
        abrPatternDiameter:abr && brush._patternPixels ? brush.sizePx : undefined} : brush;
      // A full-depth Adobe pattern can preserve true black in a reduced
      // GIMP head when a complete tile fits at native scale and the input
      // resolves every texel. Otherwise retain the previous safety floor.
      const pat = brush._patternPixels, scale = brush.textureScale;
      const resolved = abr && !standaloneIpv && brush.textureDepth === 1 && brush.grainDepthMinimum === 1 &&
        brush.dynamicsControlTextureDepth === 0 && !brush.textureRotation &&
        !tone.brightness && !tone.contrast && scale >= .01 && scale < 1 && pat &&
        [1,3].includes(pat.mode) && pat.data?.length === pat.w * pat.h * pat.mode &&
        Math.max(pat.w, pat.h) * scale <= brush.sizePx && brush.sizePx <= Math.max(tip.w,tip.h) * scale &&
        Math.min(pat.w,pat.h) * scale >= 2;
      const direct = (pc && brush._params.grainDepth === brush.textureDepth) ||
        (bru && (brush._rawBruTexture || brush.texAssetId) && !brush.bruShapeInverted && !brush.textureInverted) ||
        (abr && brush._patternPixels && brush.textureDepth < 1) || resolved;
      bakeTextureIntoRGBA(rgba, tip.w, tip.h, stamp, brush.textureDepth, tone, undefined, direct);
      if (direct && (resolved ? ibisMeanAlpha({w:tip.w,h:tip.h,rgba}) < 1 : !rgba.some((v, i) => i % 4 === 3 && v))) {
        rgba.set(tip.rgba);
        bakeTextureIntoRGBA(rgba, tip.w, tip.h, stamp, brush.textureDepth, tone);
      }
      return {...brush, tip:{...tip, rgba}};
    }

    const sizeJitterWarning = '静态 GIMP 笔尖按随机笔径和最小直径近似分配着墨量，无法逐印改变大小。';
    const gimpOpacityWarning = 'GIMP 单独灰度笔尖已按间距估算连续盖印的整笔不透明度。单击、改变间距或笔压时可能有偏差，配套 .gtp 可独立保留不透明度。';

    const scatterOpacityWarning = '单独 GBR 无法保留位置散布，已按横向散布的宽度估算连续盖印浓度，笔迹会更集中。需要保留散布时建议配套 .gtp。';
    const dualPitchWarning = '连续硬圆主笔与副笔合成单一笔尖，按副笔的实际印距重复。边缘和转弯处仍有近似。';

    // In a dense hard round, the centre stays at full coverage. For a
    // Linear Burn intersection, 1 + secondary - 1 leaves the sampled
    // secondary as the visible pattern. Repeating the merged stamp at
    // the main interval would paint over that pattern many times.
    function secondaryPitch(b, opts) {
      const d = b.dualBrush;
      if (b.source !== 'abr' || !b.computed || b.tip || b.hardness !== 1 || b.roundness !== 100 ||
          !b.dualOn || !d || d.enabled === false || !(b.dualTip?.data || b.dualTip?.rgba) ||
          b._abrComputedMain?.interpolate === false || b._abrSampledDualInterpolate === false ||
          opts.noDualBake || opts.dualBake === false || opts.bakeDualBlendLegacy || opts.fidelity === false ||
          opts.spacingOverride > 0 || (b._rawNormalized && b.spacingPct !== b._rawNormalized.spacingPct) ||
          b.pressureSize || b.sizeJitterPct || b.scatterOn || b.hasTexture || b.poseOn ||
          d.scatterPct || d.count !== 1 || d.countJitterPct || d.flip || d.angle ||
          !(b.spacingPct > 0 && b.spacingPct <= 25 && b.sizePx > 0 && d.diameter > 0 && d.spacing > 0) ||
          dualBlendCode(b.dualBlendMode ?? d.blend, b.source, false) !== 'lbrn') return null;
      const pitch = d.diameter * d.spacing / b.sizePx;
      return pitch > b.spacingPct && pitch <= 100 ? pitch : null;
    }

    const rollerOpacityWarning = '窄长随线笔尖的原始间距不小于接触宽度，已将流量和不透明度合入单次印记。转向重叠时浓度会有差异。';
    const repeatedGrainWarning = '单独笔尖按连续盖印估算了颗粒的浓度，单击可能偏浅。配套 .gtp 保留原单印浓度。';

    // Only approximate grain deposition on a moving full-depth Multiply
    // pattern, or a sampled Photoshop per-tip Multiply with fixed depth.
    function grainMovement(b) {
      if (b.dualOn || !b.tip || b.tip.w * b.tip.h > 4096 * 4096 ||
          (b.opacity ?? 1) !== 1 || (b.roundness ?? 100) !== 100 ||
          b.flipX || b.flipY || b.smudgeOn || b._rawGbrBpp === 4 ||
          !(b.spacingPct >= 0 && b.spacingPct <= 50)) return 0;
      if (b.source === 'abr') return b.abrTextureCoverage && b.textureBlendMode === 'Mltp' &&
        !b.dynamicsControlTextureDepth && b.textureDepth > 0 && b.textureDepth < 1 &&
        b._patternPixels && !b.scatterOn && !b.textureRotation && !b.wetEdgesOn &&
        b._abrSampledMainInterpolate !== false ? 1 : 0;
      const raw = b._params;
      if (b.source !== 'procreate' || raw?.textureApplication !== 0 ||
          b.grainBlendMode !== 1 || b.textureDepth !== 1 || raw.grainDepth !== 1 ||
          raw.renderingMaxTransfer !== false || raw.textureDepthTilt ||
          (raw.grainDepthJitter && raw.grainDepthMinimum !== 1) ||
          !(b.textureMovement > 0 && b.textureMovement <= 1 && b.flowPct > 0 && b.flowPct <= 1)) return 0;
      return b.textureMovement;
    }

    function gimpStamp(brush, opts, preset, keepFrameSize, frameCount = 0) {
      const multiFrame = frameCount > 1;
      let b = withSizeAndSpacing(brush, opts);
      const pitch = !multiFrame && secondaryPitch(b, opts);
      if (pitch) b = {...b,spacingPct:pitch,secondaryPitchApproximation:true};
      if (b.source !== 'gimp' && (!opts || opts.fidelity !== false)) b = expandTinySquareTip(b, opts);
      const base = b;
      const fixed = opts.fidelity !== false && !opts.bakeDualBlendLegacy && fixedBruTexture(brush, opts) &&
        fixedBruStamp(b, opts, preset, false, !preset && 'gbr');
      const burn = !multiFrame && bruBurnPaper(brush, opts) && bruBurnStamp(b, opts, preset);
      const flecks = !multiFrame && bruBurnFleckPaper(brush, opts) && bruFleckStamp(brush, b, opts, preset);
      b = fixed || burn || flecks || bakeDabTexture(b, opts, false, multiFrame);
      const flags = {transform:true, fit:!keepFrameSize, maskOnly:true, areaMask:b._rawGbrBpp !== 4,
        dual:!opts.noDualBake, filterBurn:opts.fidelity !== false, dualSource:multiFrame ? undefined : brush,
        keepFrame:b.dualOn || (b.tip && b.tip.w === b.tip.h)};
      const stamp = withTipRGBA(preset ? {...b, angle:0, roundness:100} : b, opts, flags);
      // A preset controls both quantities at paint time. A single bare
      // stamp can approximate stroke opacity only for overlapping dabs.
      const paper = b.paperStampApproximation || b.paperPresetStamp || b.fixedBruApproximation || b.bruBurnApproximation || b.bruFleckApproximation;
      if (paper && !opts.noTextureBake && !stamp.tip.rgba.some((v, i) => i % 4 === 3 && v)) {
        return gimpStamp(brush, {...opts, noTextureBake:true}, preset, keepFrameSize, frameCount);
      }
      const approximate = !paper && !preset && !multiFrame && opts.fidelity !== false;
      const movement = approximate && !b.wetEdgesOn && base !== b && grainMovement(base);
      const grain = movement && gimp.grainOpacityMask(stamp, withTipRGBA(base, opts, flags).tip, movement);
      const roller = !grain && approximate && gimp.rollerOpacityMask(stamp);
      const stroke = grain || roller || (approximate && gimp.strokeOpacityMask(stamp, frameCount === 0));
      const dose = !stroke && approximate && frameCount === 0 && gimp.scatterDoseMask(stamp);
      const sized = !stroke && !dose && approximate && (frameCount === 0 || !stamp.scatterOn) &&
        gimp.sizeJitterMask(stamp);
      const adjusted = stroke || dose || sized;
      stamp.sizeJitterApproximation = !!sized;
      stamp.scatterDoseApproximation = !!dose;
      stamp.rollerOpacityApproximation = !!roller;
      stamp.repeatedGrainApproximation = !!grain;
      stamp.gimpOpacityApproximation = !!adjusted || !!b.paperStampApproximation;
      if (adjusted) {
        stamp.tip = {...stamp.tip, rgba:adjusted};
      } else if (!preset && b._rawGbrBpp !== 4 && b.flowPct > 0 && b.flowPct < 1) {
        const rgba = new Uint8Array(stamp.tip.rgba);
        for (let i = 3; i < rgba.length; i += 4) if (rgba[i]) rgba[i] = Math.max(1, Math.round(rgba[i] * b.flowPct));
        stamp.tip = {...stamp.tip, rgba};
      }
      return preset ? {...stamp, angle:b.angle, roundness:b.roundness} : stamp;
    }

    function attachGimpTool(result, name, source, stamp, opts) {
      const spray = gimp.sparseStampSettings(source, opts);
      if (spray) {
        const note = '配套 GTP 按原笔径换算点距，横向散布近似为径向抖动，偏移不会随笔迹转向。';
        result.warnings = [...(result.warnings || []), note];
      }
      result.toolPreset = gimp.writeToolPreset(name, spray ? {...stamp,...spray} : stamp);
    }

    /** Convert one brush to a GIMP .gbr file (8-bit gray tip). */
    function makeGbr(brush, opts) {
      opts = opts || {};
      // 还原优先：源就是 .gbr 时直接原样输出
      if (brush._rawKind === 'gbr' && brush._rawFile && (!brush._gimpTool || opts.gimpPreset) && nativeGimpTipFits(brush, opts.maxTipSize) && rawBrushUnchanged(brush, opts)) {
        return { bytes: new Uint8Array(brush._rawFile), count: 1, passthrough: true,
          ...(opts.gimpPreset && brush._gimpTool ? {toolPreset:brush._gimpTool} : {}) };
      }
      const label = gimp.resourceName(brush.name, false);
      const name = opts.gimpPreset && opts.gimpNamer ? opts.gimpNamer(label) : label;
      const group = gimp.fixedSpraySettings(brush,opts);
      const stamp = group && gimp.fixedParticleCells(brush,group.spray,opts,group)?.[0];
      if (stamp) {
        const warnings = ['GBR 将 CSP 喷涂近似为固定粒子组，增强主笔尖遮罩，副笔、纸纹及独立压感未保留。'];
        warnings.push('请选择配套 GTP 保留组间距、不透明度和流量。粒子整组随机位移，单用底图会形成平行线，建议用 GIH 获得更多位置变化。');
        return {bytes:gimp.writeGbr({...stamp,name}),toolPreset:gimp.writeToolPreset(name,stamp),count:1,warnings};
      }
      const b2 = gimpStamp(brush, opts, opts.gimpPreset);
      const pitch = !opts.gimpPreset && gimp.sparseStampSettings(brush, opts, b2.tip);
      const result = { bytes: gimp.writeGbr(Object.assign({}, b2, pitch, { name })), count: 1 };
      if (b2.fixedBruApproximation) result.warnings = [fixedBruWarning];
      if (b2.bruBurnApproximation) result.warnings = [bruBurnWarning];
      if (b2.bruFleckApproximation) result.warnings = [bruFleckWarning];
      if (b2.paperPresetStamp) result.warnings = [paperPresetWarning];
      if (b2.gimpOpacityApproximation) {
        result.opacityApproximation = true;
        result.warnings = [b2.sizeJitterApproximation ? sizeJitterWarning : b2.scatterDoseApproximation ?
          '单独 GBR 按散布组的平均大小与流量估算着墨量。位置、大小和流量不会逐印变化。' :
          b2.rollerOpacityApproximation ? rollerOpacityWarning :
          b2.repeatedGrainApproximation ? repeatedGrainWarning :
          b2.paperStampApproximation ? paperStampWarning :
          b2.scatterOn ? scatterOpacityWarning : gimpOpacityWarning];
      }
      if (b2.secondaryPitchApproximation) result.warnings = [...(result.warnings || []), dualPitchWarning];
      if (b2.burnPatternApproximation) result.warnings = [...(result.warnings || []), b2.burnPatternApproximation];
      if (b2.wideBurnApproximation) result.warnings = [...(result.warnings || []), wideBurnWarning];
      const note = independentPaperNote(brush, opts);
      if (note) result.warnings = [...(result.warnings || []), note];
      if (pitch) result.warnings = [...(result.warnings || []), '单独 GBR 按实际笔尖宽度换算点距，无法保存横向散布。'];
      if (opts.gimpPreset) attachGimpTool(result,name,brush,b2,opts);
      return result;
    }

    // A single Hard Mix threshold discards translucent primary marks
    // before a continuous, scattered secondary has accumulated. Only
    // recover a collapsed stamp (under one opaque pixel at brush size).
    function ibisContinuousMask(b, main, baked, opts, original) {
      const sub = b.dualBrush, d = b.dualTip;
      if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b.dualOn ||
          dualBlendCode(b.dualBlendMode, b.source, false) !== 'hmix' ||
          !b.tip || !main || main.w * main.h > 2048 * 2048 || !sub?.enabled || !sub.useScatter || !sub.bothAxes || sub.count !== 1 ||
          sub.countJitterPct || sub.flip || sub.flipX || sub.flipY || sub.angle || sub.roundness !== 100 ||
          !(sub.scatterPct > 0 && sub.scatterPct <= 100) || sub._abrScatterControl ||
          !(sub.diameter > 0 && sub.diameter <= b.sizePx) ||
          !(sub.spacing >= 1 && sub.spacing <= 10 && b.spacingPct >= 1 && b.spacingPct <= 10) ||
          b.scatterOn || b._abrSampledMainInterpolate !== true || b._abrSampledDualInterpolate !== true ||
          ![1,2].includes(d?.bpp) || d.w !== d.h || d.w > 2048 || d.data?.length !== d.w*d.h*d.bpp ||
          opts.dualBakeGuard === false || opts.bakeDualBlendLegacy || opts.fidelity === false ||
          opts.forceRebuild || opts.spacingOverride > 0 || opts.scatter !== undefined || opts.kind === 'texture') return;
      const after = ibisMeanAlpha(baked);
      if (after*b.sizePx*b.sizePx >= 255 || after >= .05*ibisMeanAlpha(main) ||
          !rawBrushUnchanged({...original,name:original._rawNormalized?.name ?? original.name}, {})) return;

      // Average the secondary over its two-axis travel, including
      // transparent space outside its frame. At a given point the
      // remaining transparency after n independent hits is (1-a)^n.
      const gray = util.tipGray8(d);
      const side = d.w, stride = side+1, sums = new Uint32Array(stride*stride);
      for (let y=0; y<side; y++) {
        let row = 0;
        for (let x=0; x<side; x++) {
          row += gray[y*side+x];
          sums[(y+1)*stride+x+1] = sums[y*stride+x+1]+row;
        }
      }
      const hits = 100/sub.spacing;
      // The least opacity that can accumulate to the last nonzero
      // transparency level over the primary's own pass.
      const floor = -255*Math.expm1(Math.log(1/255)*b.spacingPct/100);
      if (!sums[sums.length-1]) return;
      const span = Math.max(1, Math.round(side*sub.scatterPct/100));
      const {w,h} = main, rgba = new Uint8Array(main.rgba);
      const scale = side*b.sizePx/(Math.max(w,h)*sub.diameter);
      const offset = (side-span)/2;
      const round = (b.roundness ?? 100)/100;
      let ink = 0, crossed = false;
      for (let y=0; y<h; y++) {
        const sy = Math.round(offset+(y+.5-h/2)*scale*round);
        const y0 = Math.max(0,sy)*stride, y1 = Math.min(side,sy+span)*stride;
        for (let x=0; x<w; x++) {
          const i = (y*w+x)*4+3;
          if (!rgba[i]) continue;
          const sx = Math.round(offset+(x+.5-w/2)*scale);
          const x0 = Math.max(0,sx), x1 = Math.min(side,sx+span);
          if (x1<=x0 || y1<=y0) { rgba[i]=0; continue; }
          const sum = sums[y1+x1]-sums[y1+x0]-sums[y0+x1]+sums[y0+x0];
          const a = sum/(span*span*255);
          const depth = -hits*Math.log1p(-a);
          const soft = -rgba[i]*Math.expm1(-depth);
          // Hard Mix activates when the remaining transparency falls
          // below the original primary alpha. Only count the part of
          // the pass after that first crossing.
          const active = depth > 0 ? Math.max(0,1+Math.log(rgba[i]/255)/depth) : 0;
          if (active > 0) crossed = true;
          rgba[i] = Math.round(soft+active*(Math.max(floor,rgba[i])-soft));
          ink += rgba[i];
        }
      }
      if (crossed && ink > after*w*h) return {w,h,rgba};
    }

    // When the main tip follows a straight stroke, its pixels keep
    // their distance from the centre line. Apply Color Burn to the
    // accumulated coverage at that distance, preserving primary gaps.
    function ibisBurnPass(b, main, baked, opts) {
      const sub = b.dualBrush, d = b.dualTip;
      if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b.dualOn ||
          dualBlendCode(b.dualBlendMode,b.source,false) !== 'cbrn' ||
          b._abrSampledMainInterpolate !== true || b._abrSampledDualInterpolate !== true ||
          b.tip?.bpp !== 1 || !(b.sizePx > 0 && b.sizePx <= 1000) || !Number.isFinite(b.angle) || b.angleJitterDeg ||
          b.dynamicsControlAngle !== 6 || !(b.roundness >= 5 && b.roundness < 100) ||
          b.scatterOn || b.sizeJitterPct || b.roundnessJitterPct || b.dynamicsControlRoundness ||
          b.pressureSize || b.dynamicsControlSize || b.spacingJitterPct || b.flipX || b.flipY || b.flipXJitter || b.flipYJitter ||
          b.poseOn || b.wetEdgesOn || b.buildUp || !(b.spacingPct > 0 && b.spacingPct <= 100) ||
          main.w > 2048 || main.h > 2048 || d?.bpp !== 1 || d.w > 2048 || d.h > 2048 || d.data?.length !== d.w*d.h ||
          !sub?.enabled || !sub.useScatter || !sub.bothAxes || sub.count !== 1 ||
          sub.countJitterPct || sub._abrScatterControl || sub.angle || sub.roundness !== 100 ||
          sub.flip || sub.flipX || sub.flipY || !(sub.scatterPct > 0 && sub.scatterPct < 100) ||
          !(sub.diameter > 0 && sub.diameter < b.sizePx && sub.spacing > 0 && sub.spacing <= 100) ||
          opts.referenceFrame === 'legacy' || b.abrTextureCoverage ||
          opts.dualBakeGuard === false || opts.bakeDualBlendLegacy || opts.kind === 'texture' ||
          opts.scatterScale !== undefined || opts.pressureMode === 'off' || !b._rawNormalized ||
          !rawBrushUnchanged({...b,name:b._rawNormalized.name},opts)) return;
      const after=ibisMeanAlpha(baked);
      if (after >= .1*ibisMeanAlpha(main)) return;
      const {w,h}=main, round=b.roundness/100, unit=b.sizePx/Math.max(w,h);
      // PS 27.2 measured 41 and 37 px at 28% and 44% roundness.
      // The sample's original short edge sets the interval before squash.
      const step=unit*Math.min(w,h)*b.spacingPct/100;
      const spacingPct=100*step/Math.min(30,b.sizePx);
      const ratio=sub.diameter/Math.max(d.w,d.h), span=sub.diameter*sub.scatterPct/100;
      const subStep=Math.min(d.w,d.h)*ratio*sub.spacing/100;
      const angle=b.angle*Math.PI/180, sin=Math.sin(angle), cos=Math.cos(angle);
      const length=unit*(w*Math.abs(cos)+h*round*Math.abs(sin));
      if (!(step >= 1 && step < length && spacingPct <= 500 && subStep < d.w*ratio)) return;

      // Cumulative secondary mask area. Its difference across the full
      // scatter span gives expected ink per unit travel on a straight line.
      const sums=new Float64Array(d.h+1);
      for (let y=0; y<d.h; y++) {
        let row=0;
        for (let x=0; x<d.w; x++) row+=d.data[y*d.w+x];
        sums[y+1]=sums[y]+row*ratio*ratio/255;
      }
      const integral = distance => {
        const y=distance/ratio+d.h/2;
        if (y<=0) return 0;
        if (y>=d.h) return sums[d.h];
        const k=Math.floor(y);
        return sums[k]+(y-k)*(sums[k+1]-sums[k]);
      };
      const rgba=new Uint8Array(main.rgba), depth=Float64Array.from({length:256},
        (_,a)=>-Math.log1p(-Math.min(a,254)/255));
      // Distribute the projected area over adjacent bins. Each source
      // pixel covers unit² * round in the squashed, rotated stamp.
      const dx=sin, dy=cos*round;
      const scale=Math.hypot(dx,dy), pitch=scale*unit;
      const bins=Math.ceil((w*Math.abs(dx)+h*Math.abs(dy))/scale)+2;
      const gain=new Float64Array(bins), mid=(bins-1)/2;
      const across=(x,y)=>mid+((x+.5-w/2)*dx+(y+.5-h/2)*dy)/scale;
      for (let y=0, i=3; y<h; y++) for (let x=0; x<w; x++, i+=4) {
        const p=across(x,y), k=Math.floor(p), u=p-k, v=depth[rgba[i]];
        gain[k]+=v*(1-u);
        gain[k+1]+=v*u;
      }
      for (let k=0; k<bins; k++) {
        const center=(k-mid)*pitch;
        const mass=integral(center+span/2)-integral(center-span/2);
        const divisor=-Math.expm1(-mass/(subStep*span));
        const total=gain[k]*unit*round/(scale*step);
        // Color Burn divides the remaining transparency by the
        // secondary. In optical depth this adds log(divisor).
        gain[k]=total && divisor ? Math.max(0,1+Math.log(divisor)/total) : 0;
      }
      let ink=0;
      for (let y=0, i=3; y<h; y++) for (let x=0; x<w; x++, i+=4) {
        const p=across(x,y), k=Math.floor(p), u=p-k;
        const factor=gain[k]*(1-u)+gain[k+1]*u;
        rgba[i]=Math.round(-255*Math.expm1(-depth[rgba[i]]*factor));
        ink+=rgba[i];
      }
      if (ink>after*w*h) return {tip:{w,h,rgba},spacingPct};
    }

    function ibisMeanAlpha(img) {
      let sum = 0;
      for (let i = 3; i < img.rgba.length; i += 4) sum += img.rgba[i];
      return sum / (img.w * img.h);
    }

    // ibisPaint registers one repeated stamp. A very small multiply sub-tip
    // can erase almost all of the primary mask when baked only at its centre.
    // Retain its local grain across the footprint only for severe measured loss.
    function recoverIbisDualGrain(source, baked, opts) {
      const sub = source.dualTip;
      const size = source.dualBrush && (source.dualBrush.diameter || source.dualBrush.sizePx);
      if (!source.dualOn || source.dualBlendMode !== 1 || !sub || !sub.rgba || sub.w !== sub.h ||
          source.dualBrush?.flip || source.dualBrush?.flipX || source.dualBrush?.flipY ||
          !source.tip || !source.tip.rgba || !(size > 0 && size < source.sizePx / 4) ||
          opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
          opts.dualBakeGuard === false) return false;
      const main = source.tip;
      const tip = baked.tip;
      const coverage = ibisMeanAlpha(main);
      if (coverage < 64 || ibisMeanAlpha(tip) >= coverage * 0.05 || ibisMeanAlpha(sub) < 12) return false;
      const period = Math.max(2, Math.round(Math.max(tip.w, tip.h) * size / source.sizePx));
      const rgba = main.w === tip.w && main.h === tip.h
        ? new Uint8Array(main.rgba) : png.resize(main.rgba, main.w, main.h, tip.w, tip.h);
      // Sub-pixel grain averages to flat grey at drawing size. Also sample the
      // same grain at roughly one source texel per output pixel, keeping the
      // smaller staggered dabs as detail. No random seed or new texture file.
      const grainSpan = Math.min(Math.max(tip.w, tip.h), Math.round(period * sub.w / size));
      const coarse = Math.max(period, grainSpan);
      for (let y = 0; y < tip.h; y++) {
        const sy = Math.floor((y % period) * sub.h / period);
        const gy = Math.floor((y % coarse) * sub.h / coarse);
        const shift = Math.floor(y / period) % 2 ? Math.floor(period / 2) : 0;
        for (let x = 0; x < tip.w; x++) {
          const sx = Math.floor(((x + shift) % period) * sub.w / period);
          const a = sub.rgba[(sy * sub.w + sx) * 4 + 3] / 255;
          const i = (y * tip.w + x) * 4 + 3;
          const gx = Math.floor((x % coarse) * sub.w / coarse);
          const grain = sub.rgba[(gy * sub.w + gx) * 4 + 3] / 255;
          const coverageAtPixel = Math.min(1, 0.025 + 0.35 * a + 1.12 * grain);
          rgba[i] = Math.round(rgba[i] * coverageAtPixel);
        }
      }
      tip.rgba = rgba;
      return true;
    }

    function tuneIbisInk(source, b, opts, warnings) {
      if (source.source !== 'procreate' || !source.tip) return;
      const recovered = recoverIbisDualGrain(source, b, opts);
      if (recovered) warnings.push('「' + (source.name || '未命名') + '」的副笔遮罩会使主笔几乎无墨，已在主笔范围内按两种尺度铺开副笔颗粒，无法独立调节副笔。');
      if (Number.isFinite(source.flowPct) || source.smudgeOn || source.dynamicsMix > 0 ||
          source.wetEdgesOn || source.taperOn || source.hollowPct > 0) return;
      if (recovered) {
        b.flowPct = 0.9;
        b.angleJitterDeg = source.angleJitterDeg || source.dualBrush.angleJitterDeg || 0;
        return;
      }
      if (source.dualOn || !(source.spacingPct > 0 && source.spacingPct <= 15)) return;
      // A rotating grain mask fills its own holes when all dabs use full flow.
      const step = source.spacingPct / 100;
      if (source.hasTexture && source.angleJitterDeg >= 270 && source.textureDepth > 0 &&
          source.textureDepth < 0.5 && source.textureScale > 0 && source.textureScale < 0.15) {
        b.flowPct = Math.min(1, step * 2);
        b.textureDepth = Math.sqrt(source.textureDepth);
      } else if (!source.hasTexture && source.pressureSize && source.pressureOpacity &&
          Math.abs(Math.abs(source.angle) - 90) < 15 && source.angleJitterDeg < 30 &&
          ibisMeanAlpha(b.tip) < 32) {
        // Sparse bristles overlap heavily along the long axis of the stamp.
        b.flowPct = Math.min(1, step * 1.6);
      }
    }

    // Paired native swipes: f10=1 produces 0..2x stamps, and f90=1
    // measures the next step on the actual short edge. In the sparse
    // Color Burn case the primary opacity is applied twice. Keep this
    // confined to the verified two-bitmap, per-tip texture setup.
    function bruSparseSpray(brush, stamp, opts) {
      const raw=brush._rawState, sub=brush.dualBrush, tip=brush.tip, dual=brush.dualTip;
      if (brush.source !== 'bru' || brush.bruVersion !== 8 || !raw ||
          !brush._rawBrushState || !brush._rawMeta?.length || !brush._rawTipPng?.length ||
          !brush._rawBruTexture?.length || !brush.hasTexture || brush.textureInverted ||
          !brush.bruTexturePerTip || brush.bruTextureBlendMode !== 14 || !brush._bruDepthAsUi ||
          brush.textureDepth !== 1 || raw.textureDepth !== 0 || !brush.textureCanvasSpace ||
          brush.bruProceduralTip || !tip?.rgba || tip.w === tip.h || !dual?.rgba || !dual.raw?.length ||
          !brush.dualOn || !brush.bruDualEnabled || brush.bruDualBlendMode !== 3 ||
          dualBlendCode(brush.dualBlendMode, 'bru', false) !== 'cbrn' || !sub?.enabled ||
          sub.hasTexture || sub.scatterOn || sub.opacity !== 1 || sub.flowPct !== 1 ||
          sub.roundness !== 100 || sub.sizeJitterPct !== 100 || sub.angleJitterDeg !== 180 ||
          sub.flowJitterPct !== brush.flowJitterPct || brush.bruShapeInverted || brush.angle ||
          brush.scatterCount !== 1 || brush.scatterBothAxes !== false || brush.angleJitterDeg !== 180 ||
          brush.sizeJitterPct !== 100 || brush.countJitterPct || brush.spacingJitterPct ||
          !(brush.flowJitterPct > 0 && brush.flowJitterPct <= 100) || brush.flowPct !== 1 ||
          brush.roundness !== 100 || brush.minSizeRatio < .99999 || brush.borderOn ||
          brush.smudgeOn || brush.wetEdgesOn || brush.taperOn || !(brush.opacity > 0 && brush.opacity < 1) ||
          opts._limitGihFrames || opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
          opts.grainBake === false || opts.noTextureBake || opts.kind === 'tip' || opts.kind === 'texture' ||
          (opts.scatterCells !== undefined && opts.scatterCells !== 8)) return;
      const base = {...brush,name:raw.name,textureDepth:raw.textureDepth,textureCanvasSpace:raw.textureCanvasSpace};
      if (!rawBrushUnchanged(base, {...opts,sizeScale:undefined}) ||
          util.md5(brush._rawTipPng) !== brush.oldTexId?.toLowerCase() ||
          util.md5(brush._rawBruTexture) !== brush.texAssetId?.toLowerCase() ||
          util.md5(dual.raw) !== brush.dualSubBrush?.oldTexId?.toLowerCase()) return;
      const meta=brush._rawMeta, fields=pbScan(meta,0,meta.length);
      if (fields[fields.length-1]?.end !== meta.length ||
          fields.some(t=>[29,57,99,100,155].includes(t.f))) return;
      for (const [field,value] of [[28,1],[31,1],[56,1],[59,1],[84,14],[90,1],[119,1],[122,3]]) {
        const found=fields.filter(t=>t.f===field);
        if (found.length!==1 || found[0].w!==0 || found[0].value!==value) return;
      }
      const view=new DataView(meta.buffer,meta.byteOffset,meta.byteLength);
      for (const [field,value] of [[10,1],[13,brush.opacity],[17,brush.spacingPct/100],
        [21,180],[27,brush.flowJitterPct/100],[58,brush.scatterPct/100]]) {
        const found=fields.filter(t=>t.f===field);
        if (found.length!==1 || found[0].w!==5 ||
            view.getFloat32(found[0].off,true)!==Math.fround(value)) return;
      }
      const jitter=brush.colorDynamicsOn && brush.colorPerTip ? brush.colorJitterVal : 0;
      if (!(jitter >= 0 && jitter <= 1) || (brush.colorDynamicsOn && !brush.colorPerTip)) return;
      const aspect=Math.min(tip.w,tip.h)/Math.max(tip.w,tip.h);
      return gimp.sparseSprayCells(stamp,opts,aspect,brush.opacity**2*(1-jitter/2));
    }

    // A dense BRU texture on an oversized Hard Mix secondary can
    // produce a solid square after conversion to a single mask. Only
    // approximate this combination on preserved, unedited native layers.
    function bruGroupedSpray(brush, stamp, opts) {
      const raw = brush._rawState, sub = brush.dualBrush, tip = brush.dualTip;
      if (brush.source !== 'bru' || brush.bruVersion !== 8 || !raw?._bruPaperState ||
          !brush._rawBrushState || !brush._rawMeta?.length || !brush._rawBruTexture?.length ||
          !brush._bruPaperDepthUi || brush.textureDepth !== 1 || raw.textureDepth !== 0 ||
          !brush.hasTexture || !brush.textureInverted || !brush.bruTexturePerTip ||
          brush.bruTextureBlendMode !== 2 || !brush.bruProceduralTip || brush.tip ||
          brush.bruDualBlendMode !== 8 || !brush.dualOn || !brush.bruDualEnabled ||
          dualBlendCode(brush.dualBlendMode, 'bru', false) !== 'hmix' || !sub?.enabled ||
          !tip?.rgba || !tip.raw?.length || tip.w !== tip.h || !(sub.diameter >= brush.sizePx * 2) ||
          sub.scatterOn || sub.angleJitterDeg || sub.hasTexture || sub.flowPct !== 1 ||
          sub.opacity !== 1 || sub.roundness !== 100 || sub.spacing !== brush.spacingPct ||
          !brush.scatterBothAxes || !brush._bruNativePositionScatterOnly ||
          !brush._bruNativeRandomAngleOff || brush.sizeJitterPct || brush.countJitterPct ||
          brush.angleJitterDeg || brush.spacingJitterPct || brush.flowJitterPct ||
          brush.angle || brush.roundness !== 100 || brush.opacity !== 1 || brush.flowPct !== 1 ||
          brush.minSizeRatio !== 1 || brush.borderOn || brush.smudgeOn || !brush.wetEdgesOn ||
          !brush._bruWetDepthField || brush._bruWetStrengthField || brush.wetEdgesAmount !== 1 ||
          opts._limitGihFrames || opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
          opts.grainBake === false || opts.noTextureBake || opts.kind === 'tip' || opts.kind === 'texture' ||
          (opts.scatterCells !== undefined && ![4,8].includes(opts.scatterCells))) return;
      const base = {...brush, name:raw.name, textureDepth:raw.textureDepth, textureCanvasSpace:raw.textureCanvasSpace};
      if (!rawBrushUnchanged(base, {...opts, sizeScale:undefined}) ||
          raw._bruPaperState !== util.brushFingerprint({paper:brush._grainRgba}) ||
          util.md5(brush._rawBruTexture) !== brush.texAssetId?.toLowerCase() ||
          util.md5(tip.raw) !== brush.dualSubBrush?.oldTexId?.toLowerCase()) return;
      const fields = pbScan(brush._rawMeta, 0, brush._rawMeta.length);
      if (fields[fields.length-1]?.end !== brush._rawMeta.length ||
          fields.some(t => [23,99,101,155].includes(t.f))) return;
      for (const [field,value] of [[28,1],[29,1],[56,1],[57,1],[84,2],[100,1],[119,1],[122,8]]) {
        const found = fields.filter(t => t.f === field);
        if (found.length !== 1 || found[0].w !== 0 || found[0].value !== value) return;
      }
      const jitter = brush.colorDynamicsOn && brush.colorPerTip ? brush.colorJitterVal : 0;
      if (!(jitter >= 0 && jitter <= 1) || (brush.colorDynamicsOn && !brush.colorPerTip)) return;
      // Isolated scatter-off swipes: RMS transverse width 0.205 diameters,
      // equivalent to a uniform band 0.71 diameters wide. Changing grain
      // scale did not change width. Removing wet edges changed the solid
      // interior from 169 to 253, hence the 2/3 cap before value jitter.
      const outline = brush.bruSquareTip === false && brush.hardness === 1 &&
        !isProceduralShapedTip(brush) ? synthTip(brush, 256, opts) : null;
      return gimp.groupedSprayCells(stamp, opts, 2 / 3 * (1 - jitter / 2), .71, outline);
    }

    // A smaller working size and a different name do not change the
    // sampled geometry. Keep every other edit in the normal comparison.
    function ibisSampleUnchanged(b, opts) {
      const before = b._rawNormalized, scale = opts.sizeScale;
      if (opts.referenceFrame === 'legacy' || opts.textureKey || !before ||
          !(Number.isFinite(b.sizePx) && b.sizePx >= 1 && b.sizePx <= before.sizePx) ||
          (scale !== undefined && !(Number.isFinite(scale) && scale > 0 && scale <= 1))) return false;
      return rawBrushUnchanged({...b,name:before.name,sizePx:before.sizePx},{...opts,sizeScale:undefined});
    }

    // Photoshop emits a group at each interval. An IPV pen or random
    // GIH pipe draws one impression at a time. Distribute the expected
    // number of impressions over the original distance.
    function scatterGroupPitch(b, opts, ibisSource) {
      const count = b.scatterCount, jitter = b.countJitterPct ?? 0;
      if (b.source !== 'abr' || b.dualOn || !b.scatterOn ||
          !Number.isFinite(b.scatterPct) || b.scatterPct <= 0 || b.scatterPct > 500 ||
          !Number.isInteger(count) || count < 2 || count > 16 ||
          !Number.isFinite(jitter) || jitter < 0 || jitter > 100 ||
          b._abrSampledMainInterpolate === false || b._abrComputedMain?.interpolate === false ||
          opts.spacingOverride > 0 || (b._rawNormalized && b.spacingPct !== b._rawNormalized.spacingPct) ||
          !Number.isFinite(b.spacingPct)) return null;
      // Retain the existing static two-axis projection for GIH and IPV.
      // A lateral group also loses its extra dabs in IPV. Approximate
      // pressure by its full value only without simultaneous count jitter.
      // Tilt and mixed count controls lack a single calibrated mean.
      if (!b.scatterBothAxes || b.dynamicsControlCount || b.dynamicsControlScatter) {
        if (!ibisSource || b.sourceFormat === 'tpl' || b.scatterOn !== true ||
            ![0,2].includes(b.dynamicsControlCount) || ![0,2].includes(b.dynamicsControlScatter) ||
            (b.dynamicsControlCount && jitter) ||
            opts.forceRebuild || opts.scatter !== undefined || opts.scatterScale !== undefined ||
            opts.pressure === false || opts.pressureMode === 'off') return null;
        // A diameter-only edit also preserves a pressure-controlled
        // two-axis group. Keep the existing pressure and jitter guards.
        const smaller = typeof b.scatterBothAxes === 'boolean' && b._rawSample?.length &&
          b._abrSampledMainInterpolate === true && ibisSource.sizePx < ibisSource._rawNormalized?.sizePx;
        if (smaller ? !ibisSampleUnchanged(ibisSource, opts) :
            !rawBrushUnchanged({...ibisSource,name:ibisSource._rawNormalized?.name ?? ibisSource.name}, {})) return null;
      }
      const mean = (count + Math.max(1, count * (1 - jitter / 100))) / 2;
      const pitch = b.spacingPct / mean;
      return pitch >= 1 && pitch <= 1000 ? pitch : null;
    }

    // A PS lateral spray can vary size even with its size sensor off.
    // Spread is the full span. The trial pen takes a radius and emits
    // one dab per interval. Approximate the loss in deposited area over
    // the size range instead of spacing every dab as a full-size stamp.
    function ibisLateralSpray(b, raw, opts, pitch) {
      const {w,h} = b.tip || {}, floor = b._abrSizeFloor;
      if (b.scatterBothAxes !== false || !(b.scatterPct > 100) || b.countJitterPct ||
          b.dynamicsControlScatter || b.dynamicsControlCount || b.dynamicsControlSize ||
          b.pressureSize || b.spacingJitterPct || b.hasTexture || b.roundness !== 100 ||
          b.roundnessJitterPct || b.dynamicsControlRoundness || b.poseOn || b.buildUp ||
          !b._rawSample?.length || b._abrSampledMainInterpolate !== true ||
          !(w > 0 && h > 0 && b.sizePx >= 1 && b.sizePx <= 1000 &&
            floor > 0 && floor < 1 && b.sizeJitterPct > 0 && b.sizeJitterPct <= 100) ||
          !ibisSampleUnchanged(raw, opts)) return false;
      const range = (1 - floor) * b.sizeJitterPct / 100;
      const area = 1 - range + range * range / 3;
      const interval = pitch * area * b.sizePx * Math.min(w,h) / Math.max(w,h);
      const spacing = interval / Math.min(30,b.sizePx);
      if (!(spacing >= 1 && spacing <= 500)) return false;
      b.spacingPct = spacing;
      b.sizeJitterPct = range * 100;
      b.scatterPct /= 2;
      b._ipvWideSpray = b.sizePx * (1 + 2*b.scatterPct/100) > 256;
      return true;
    }

    // For multiply with a fixed, continuous hard circle, PS clips the
    // scattered marks to a strip one secondary diameter wide. IPV has
    // one impression per step. Keep the authored number of impressions
    // and use the secondary radius as the transverse limit (full pressure).
    function ibisClippedSpray(b, original, opts, warnings) {
      const sub = b.dualBrush, count = b.scatterCount;
      if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b.dualOn || !b.tip || !b.dualTip ||
          !b.scatterOn || !b.scatterBothAxes || b.dynamicsControlScatter || b.countJitterPct ||
          (b.dynamicsControlCount && b.dynamicsControlCount !== 2) ||
          !Number.isInteger(count) || count < 2 || count > 16 ||
          b._abrSampledMainInterpolate !== true || b._abrComputedDual?.interpolate !== true ||
          !sub?.enabled || sub.hardness !== 1 || sub.roundness !== 100 || sub._abrScatterControl ||
          sub.count > 1 || sub.countJitterPct || sub.scatterPct || sub.flip ||
          dualBlendCode(b.dualBlendMode, b.source, false) !== 'mltp' ||
          !(sub.spacing >= 1 && sub.spacing <= 10 && b.sizePx > 0 && b.spacingPct > 0) ||
          opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
          opts.spacingOverride > 0 || opts.scatter !== undefined || opts.scatterScale !== undefined ||
          opts.pressure === false || opts.dualBakeGuard === false ||
          opts.pressureMode === 'off' || opts.forceRebuild) return;
      const width = sub.diameter / b.sizePx;
      // A smaller circle also clips the primary stamp at rest. Its
      // coverage cannot be reproduced by a scatter limit alone.
      if (!(width >= Math.SQRT2 && width <= 5 && b.scatterPct > 100*width && b.scatterPct <= 1000)) return;
      const step = b.spacingPct / count;
      if (!(step >= 1 && step <= 500) ||
          !rawBrushUnchanged({...original,name:original._rawNormalized?.name ?? original.name}, {})) return;
      b.spacingPct = step;
      b.scatterPct = 50*width;
      warnings.push('固定硬圆副笔限制了散布宽度，已按每组满压印次换算间距。单击效果和数量压感仍有差异。');
    }

    // A moving Multiply secondary can have enough ink to cover its
    // transverse sweep even when one centred stamp misses almost all
    // primary marks. Preserve the primary image and project the fraction
    // of a group inside that sweep onto the spacing of a single IPV pen.
    function ibisMovingPair(b, main, baked, opts) {
      const sub = b.dualBrush, d = b.dualTip, count = b.scatterCount;
      if (opts.dualBake === false || opts.noDualBake || b.source !== 'abr' || b.sourceFormat === 'tpl' || !b.dualOn || !b.tip ||
          !b.scatterOn || !b.scatterBothAxes || b.dynamicsControlScatter ||
          !Number.isInteger(count) || count < 1 || count > 16 ||
          (count > 1 && b.dynamicsControlCount) ||
          b._abrSampledMainInterpolate !== true || b._abrSampledDualInterpolate !== true ||
          b.angle || b.roundness !== 100 || b.spacingJitterPct || b.flipX || b.flipY || b.flipXJitter || b.flipYJitter ||
          b.hasTexture || b.wetEdgesOn || b.buildUp || b.poseOn ||
          !(b.sizePx >= 1 && b.sizePx <= 1000 && b.spacingPct > 0 && b.spacingPct <= 500) ||
          !(b.scatterPct > 0 && b.scatterPct <= 1000 && main.w > main.h && main.w <= 2048) ||
          !sub?.enabled || !sub.useScatter || sub.bothAxes !== false || sub._abrScatterControl ||
          sub.countJitterPct || !Number.isInteger(sub.count) || sub.count < 2 || sub.count > 16 ||
          sub.roundness !== 100 || sub.angle || sub.flip || sub.flipX || sub.flipY ||
          !(sub.scatterPct > 0 && sub.scatterPct <= 1000 && sub.diameter > 0 &&
            sub.diameter < b.sizePx && sub.spacing >= 1 && sub.spacing <= 100) ||
          d?.bpp !== 1 || d.w > d.h || d.h > 2048 || d.data?.length !== d.w*d.h ||
          dualBlendCode(b.dualBlendMode,b.source,false) !== 'mltp' ||
          opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
          opts.dualBakeGuard === false || opts.bakeDualBlendLegacy || opts.kind === 'texture' ||
          opts.spacingOverride > 0 || opts.scatter !== undefined || opts.scatterScale !== undefined ||
          opts.pressure === false || opts.pressureMode === 'off' ||
          (opts.sizeScale !== undefined && opts.sizeScale !== 1)) return;
      const short = b.sizePx * main.h/main.w;
      const step = short*b.spacingPct/(100*count);
      const secondaryStep = sub.diameter*d.w/d.h*sub.spacing/(100*sub.count);
      if (secondaryStep >= step || ibisMeanAlpha(baked) >= .05*ibisMeanAlpha(main) ||
          !rawBrushUnchanged({...b,name:b._rawNormalized?.name ?? b.name},{})) return;
      // Measure the occupied height of the secondary. Integrated mask
      // area per unit of travel must cover at least one full sweep.
      const scale = sub.diameter / d.h;
      let top = d.h, bottom = 0, sum = 0;
      for (let y=0; y<d.h; y++) {
        let row = 0;
        for (let x=0; x<d.w; x++) row += d.data[y*d.w+x];
        if (row) {
          top = Math.min(top,y);
          bottom = y+1;
          sum += row;
        }
      }
      const sweep = sub.diameter*sub.scatterPct/100 + (bottom-top)*scale;
      if (!sum || sum*scale*scale/(255*secondaryStep) < sweep) return;
      // Use the full authored group. Estimate the retained fraction
      // against the scatter field in diameter units. The short edge
      // bounds transverse travel and determines the primary interval.
      const travel = b.sizePx*b.scatterPct/100;
      const span = Math.min(short*b.scatterPct/100,sweep);
      const pitch = 100*step/(Math.min(30,b.sizePx)*Math.min(1,sweep/travel));
      if (!(pitch >= 1 && pitch <= 500 && span > 0)) return;
      return {spacingPct:pitch,scatterPct:50*span/b.sizePx};
    }

    // IPV has one taper profile. An untouched Procreate import can carry
    // separate touch and Pencil profiles. Keep all four Pencil values together.
    function ibisPencilTaper(b, opts, warnings) {
      const raw = b._params, initial = b._rawNormalized;
      if (b.source !== 'procreate' || b.dualOn || !raw || !initial || !b.taperOn ||
          b._bruExtra || b.taperStartLen != null || b.taperEndLen != null || b.taperEndSize != null ||
          opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')) return;
      const profile = {
        taperStartLength:raw.pencilTaperStartLength, taperEndLength:raw.pencilTaperEndLength,
        taperSize:raw.pencilTaperSize, taperOpacity:raw.pencilTaperOpacity
      };
      const keys = Object.keys(profile);
      if (b.taperOn !== initial.taperOn || keys.some(k => b[k] !== initial[k]) ||
          keys.every(k => b[k] === profile[k]) ||
          !Object.values(profile).every(v => Number.isFinite(v) && v >= 0 && v <= 1) ||
          !(profile.taperSize || profile.taperOpacity) ||
          !(profile.taperStartLength || profile.taperEndLength)) return;
      Object.assign(b, profile);
      warnings.push('爱笔思画只保留一套起收笔设置，已采用 Apple Pencil 的长度、粗细和不透明度。');
    }

    // Burn and Dodge can leave a small, off-centre part of the source tip.
    // Squeeze that stamp inside the original frame. Fitting its nonzero
    // pixels to the diameter would enlarge it and lose its offset.
    function ibisKeepFrame(b, opts) {
      if (b.source !== 'abr' || !b.dualOn || !b.dualTip || opts.noDualBake || opts.dualBake === false) return true;
      const d = b.dualBrush;
      if (opts.fidelity === false || opts.bakeDualBlendLegacy || !b.tip || !d || d.enabled === false ||
          !(d.diameter > 0) || d.angle) return false;
      const mode = dualBlendCode(b.dualBlendMode ?? d.blend, b.source, false);
      if (mode === 'cbrn' || mode === 'cdiv') return true;
      // Other intersections keep the established stationary-tip condition.
      if (d.scatterPct || d.count > 1 || d.countJitterPct || d.flip ||
          (b.pressureSize ?? b.pressure) || b.scatterOn || b.scatterCount > 1 || b.countJitterPct ||
          b.sizeJitterPct || b.angleJitterDeg || b.roundnessJitterPct || b.tiltJitterPct || b.poseOn ||
          b.flipXJitter || b.flipYJitter || b.dynamicsControlSize || b.dynamicsControlRoundness ||
          b.dynamicsControlAngle || b.dynamicsControlAngleRaw || b.dynamicsControlScatter || b.dynamicsControlCount)
        return false;
      return mode === 'mltp' || mode === 'hmix';
    }

    // PS 27.2 measures the interval on the short sampled edge in either
    // direction. The ibisPaint trial pen pads the tip to a square, but
    // uses at most 30 px for spacing: 25% measured 7.51 px at diameters
    // 60, 120 and 309, while 100% at 20 measured 20 px. Keep the bitmap
    // and the diameter intact. Dynamic and grouped strokes are separate.
    function ibisSamplePitch(b, opts) {
      const {w,h} = b.tip || {}, step = b.spacingPct;
      if (b.source !== 'abr' || !b._rawSample?.length || !b._rawPreset?.length ||
          b._abrSampledMainInterpolate !== true || b.dualOn || b.dualTip || b.dualSubBrush ||
          b.dualBrush?.enabled || b.hasTexture || b.buildUp || b.wetEdgesOn || b.poseOn ||
          b.scatterOn || b.scatterCount !== 1 || b.countJitterPct || b.spacingJitterPct ||
          b.dynamicsControlScatter || b.dynamicsControlCount || b.dynamicsControlAngle ||
          b.dynamicsControlRoundness || b.dynamicsControlSize || b.pressureSize ||
          b.angle !== 0 || b.roundness !== 100 || b.angleJitterDeg || b.roundnessJitterPct ||
          b.sizeJitterPct || b.flipXJitter || b.flipYJitter ||
          !(w > 0 && h > 0 && Number.isFinite(b.sizePx) && b.sizePx >= 1 && step >= 1 && step <= 1000) ||
          !ibisSampleUnchanged(b, opts)) return;
      // Only a smaller working diameter and the name may differ. The
      // interval in full-diameter units is independent of either edit.
      return step * Math.min(w,h) / Math.max(w,h);
    }

    // PS stamps a zero-roundness computed tip along its one-pixel
    // short edge. IPV radial jitter uses a radius, PS a full span.
    function ibisLineSpray(b, original, opts, warnings) {
      if (b.source !== 'abr' || b.sourceFormat === 'tpl' || !b.computed || b.tip || b.dualOn ||
          b._abrComputedMain?.interpolate !== true || b.roundness !== 0 || b.hardness !== 1 ||
          b.dynamicsControlRoundness || b.roundnessJitterPct || b.hasTexture || b.sizeJitterPct ||
          !b.scatterOn || !b.scatterBothAxes || b.scatterCount !== 1 ||
          b.dynamicsControlCount || b.dynamicsControlScatter ||
          !(b.scatterPct > 0 && b.scatterPct <= 1000 && b.sizePx > 1 && b.sizePx <= 1000 &&
            b.spacingPct > 0 && b.spacingPct <= 1000) ||
          opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.spacingOverride > 0 ||
          opts.scatter !== undefined || opts.scatterScale !== undefined ||
          (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
          !rawBrushUnchanged({...original, name:original._rawNormalized?.name ?? original.name}, {})) return;
      b.spacingPct = Math.max(1, 100 / b.sizePx, b.spacingPct / b.sizePx);
      b.scatterPct /= 2;
      warnings.push('零圆度线状笔尖已按短边点距和双轴散布半径换算，随机线条的落点会有差异。');
    }

    // IPV has one pattern per step. Keep the native group as one
    // impression, so the nominal step need not go below one canvas pixel.
    function ibisParticleGroup(brush, source, opts, warnings) {
      if (brush.source !== 'csp' || !brush._cspStroke?.fixedSpray || opts.kind === 'texture' ||
          opts.noTextureBake || opts.grainBake === false || source.sizePx !== brush.sizePx ||
          source.scatterOn !== true || source.spacingPct !== brush.spacingPct) return;
      const group = gimp.fixedParticleGroup(brush,opts);
      if (!group) return;
      const {spray,layout,radius} = group;
      const {side,width,count} = layout;
      const step = spray.particle*spray.interval/100;
      const spacingPct = 100*step/Math.min(30,side);
      // Reserve twice the ring radius for group motion. Even at half
      // that excursion the central tracks can still overlap. Reject
      // touching particles, unsupported steps and undersampled canvases.
      const ring = radius/3;
      if (side !== source.sizePx || side > Math.min(opts.maxTipSize || 2048, 512) ||
          step < 1 || spacingPct < 1 || spacingPct > 500 ||
          2*ring*Math.sin(Math.PI/count) < Math.SQRT2*(width+1)) return;
      const cell = gimp.fixedParticleCells(brush, spray, opts, {layout,ring})?.[0];
      if (!cell) return;
      const note = '已按原喷幅和组距近似 CSP 喷涂，增强主笔尖遮罩。组内粒子位置固定，压感缩小时粒子也会变小。颜色加深副笔及副流量未保留，笔迹可能偏淡。';
      if (!warnings.includes(note)) warnings.push(note);
      return {...source,tip:cell.tip,angle:0,roundness:100,spacingPct,
        scatterPct:100*(radius-ring)/side,dualOn:false,dualTip:null,dualBrush:null,dualSubBrush:null};
    }

    function prepareIbisPaintBrush(brush, opts, includeTexture, warnings) {
      let source = withExportSettings(brush, opts);
      const textureOnly = !source.tip && source._ipvMeta && source._ipvMeta.artType === 4;
      const pitch = opts.kind !== 'texture' && secondaryPitch(source, opts);
      if (pitch) {
        source.spacingPct = pitch;
        source.secondaryPitchApproximation = true;
        warnings.push(dualPitchWarning);
      }
      if (!textureOnly && opts.kind !== 'texture' && opts.fidelity !== false) {
        source = ibisParticleGroup(brush,source,opts,warnings) || source;
        ibisPencilTaper(source, opts, warnings);
        ibisLineSpray(source, brush, opts, warnings);
        const fixedPitch = ibisSamplePitch(brush, opts);
        if (fixedPitch) source = ibispaint.calibratedSamplePitch(source, fixedPitch, warnings);
        if (source.source === 'bru' && source.opacityJitterPct == null &&
            Number.isFinite(source.flowJitterPct) && source.flowJitterPct > 0 && source.flowJitterPct <= 100) {
          source.opacityJitterPct = source.flowJitterPct;
          warnings.push('画世界的流量抖动近似写入不透明度抖动，单印流量与整笔不透明度保留原值。');
        }
        ibisClippedSpray(source, brush, opts, warnings);
        const scatterPitch = scatterGroupPitch(source, opts, brush);
        if (scatterPitch && ibisLateralSpray(source, brush, opts, scatterPitch)) {
          const warning = '单轴多印散布已按最小直径、随机笔径和平均着墨面积估算点距。随机位置改为径向分布，大幅缩小笔径时请同步调小间距。';
          if (!warnings.includes(warning)) warnings.push(warning);
        } else if (scatterPitch) {
          source.spacingPct = scatterPitch;
          warnings.push(source.dynamicsControlCount || source.dynamicsControlScatter
            ? '散布数量按原设置和数量抖动折算为较短的间距。散布或印次随压力变化的效果无法保留。'
            : '散布数量按每组平均印次折算为较短的笔尖间距，单击效果和落点分布仍有差异。');
        }
      }
      if (!textureOnly && opts.kind !== 'texture' && opts.noTextureBake && source.hasTexture) {
        source = {...source, hasTexture:false, textureImg:null};
      }
      if (!textureOnly && source.source !== 'ibispaint' && opts.fidelity !== false) {
        source = expandTinySquareTip(source, opts);
      }
      // A pack normally keeps the editable companion. Suppress it only
      // after the standalone path actually incorporated the Adobe paper.
      const separateTexture = includeTexture || !!opts.textureKey;
      const embedPaper = includeTexture && opts.ibisBakePaper === true && source.source === 'abr' &&
        opts.kind !== 'texture' && opts.referenceFrame !== 'legacy' && !opts.textureKey &&
        source.hasTexture && source._patternPixels?.data && !source.dynamicsControlTextureDepth &&
        (source.dualOn ? source.textureBlendMode === 'linearBurn' : source.abrTextureCoverage);
      let embedded = false;
      const fixed = !textureOnly && opts.fidelity !== false && !opts.bakeDualBlendLegacy &&
        fixedBruTexture(brush, opts) && fixedBruStamp(source, opts, true, separateTexture, 'ipv');
      const burn = !textureOnly && bruBurnPaper(brush, opts) &&
        bruBurnStamp(source, opts, true, separateTexture);
      const flecks = !textureOnly && bruBurnFleckPaper(brush, opts) &&
        bruFleckStamp(brush, source, opts, true, separateTexture);
      if (flecks) {
        source = flecks;
        warnings.push(bruFleckWarning);
      } else if (burn) {
        source = burn;
        warnings.push(bruBurnWarning);
      } else if (fixed) {
        source = fixed;
        const separateNote = includeTexture
          ? '固定纸纹按原反相与明暗保存为独立亮片纹理，笔尖不再叠加纸纹。'
          : '笔刷引用指定的独立亮片纹理，笔尖不再叠加固定纸纹。';
        warnings.push(separateTexture ? separateNote : fixedBruWarning);
      } else if ((!separateTexture || embedPaper) && !textureOnly) {
        const base = source;
        const note = !embedPaper && independentPaperNote(brush, opts, true);
        if (note) warnings.push(note);
        source = bakeDabTexture(source, opts, true);
        embedded = embedPaper && source !== base;
        const movement = source !== base && grainMovement(base);
        if (movement) {
          source._ipvRollingBase = base.tip;
          source._ipvGrainMovement = movement;
        }
      }
      if (source.paperStampApproximation) warnings.push(paperStampWarning);
      // BRU f42 的亮度需先写入单笔尖的 Alpha，避免 IPV 丢弃 RGB 后把暗背景也当作墨迹。
      const explicitBruRgb = source.source === 'bru' && source.bruShapeRgbOpacity === true &&
        !source.bruShapeInverted && !source.dualOn && !source._carriedProcreateGrain && !source._nativeArchiveBackup;
      // 爱笔思画有原生 initialAngle，但无独立圆度/固定翻转字段：只烘焙圆度与镜像，保留 angle 由原生字段表达（并避免合成圆头双重旋转）。
      const b = textureOnly ? Object.assign({}, source)
        : Object.assign(withTipRGBA(Object.assign({}, source, { angle: 0 }), opts, {
          dual: !opts.noDualBake, transform: true, skipTinyDualTile: true, maskOnly: explicitBruRgb,
          ibisWarnings: warnings,
          filterBurn:opts.fidelity !== false, dualSource:brush,
          keepFrame: ibisKeepFrame(brush, opts),
          // IPV 按最终画布一次缩放，双笔仍先限制合成图尺寸再处理颗粒。
          deferResize: !source.dualOn
        }), { angle: source.angle });
      if (b.burnPatternApproximation && !warnings.includes(b.burnPatternApproximation)) warnings.push(b.burnPatternApproximation);
      if (b.wideBurnApproximation && !warnings.includes(wideBurnWarning)) warnings.push(wideBurnWarning);
      // A dense secondary cloud is already included in each stamp.
      // On the rotating Linear Burn pair, using 9% of 30 px instead
      // of the original short edge overprinted even a paperless pass.
      if (b.wideBurnApproximation && brush.source === 'abr' && brush.sourceFormat !== 'tpl' &&
          brush._abrSampledMainInterpolate === true && brush._abrSampledDualInterpolate === true &&
          brush.abrTextureCoverage === false && brush.buildUp && brush.angleJitterDeg > 0 &&
          brush.textureBlendMode === 'linearBurn' && b.hasTexture && brush._patternPixels?.data &&
          brush.textureDepth > 0 && brush.textureDepth < 1 && !brush.dynamicsControlTextureDepth &&
          brush.sizePx > 30 && brush.sizePx <= 1000 && !brush.spacingJitterPct &&
          (includeTexture || b.burnPatternApproximation) && !opts.textureKey && brush._rawNormalized &&
          opts.pressureMode !== 'off' && rawBrushUnchanged({...brush,name:brush._rawNormalized.name},opts)) {
        const {w,h}=brush.tip;
        const pitch=brush.spacingPct*brush.sizePx*Math.min(w,h)/(30*Math.max(w,h));
        if (pitch >= 1 && pitch <= 500) {
          b.spacingPct=pitch;
          const note='双笔散布已按导出笔径换算点距，大幅缩小笔径时请同步调小间距。';
          if (!warnings.includes(note)) warnings.push(note);
        }
      }
      if (!textureOnly && opts.kind !== 'texture') tuneIbisInk(source, b, opts, warnings);
      // A solid mask converted to white RGBA still represents full coverage.
      if (brush.tip && brush.tip.data && !brush.tip.rgba) b.tip.alphaMask = true;
      if (embedded) {
        const note = '已合成的 Photoshop 纸纹会随笔尖移动，使用这些笔刷时无需另选纹理。';
        if (!warnings.includes(note)) warnings.push(note);
        return {...b, hasTexture:false, textureImg:null};
      }
      if (!fixed && !burn && !flecks && (includeTexture || textureOnly) && b.hasTexture) {
        const tg = textureGray(b);
        if (tg && tg.w > 0 && tg.h > 0 && tg.gray) {
          // Convert gray to coverage while sampling, without a second full-size buffer.
          b.textureImg = { w: tg.w, h: tg.h, data: tg.gray };
          b.textureInverted = true;
        }
      }
      return b;
    }

    function makeIbisPaintIpv(brush, opts) {
      opts = opts || {};
      const warnings = [];
      const b = prepareIbisPaintBrush(brush, opts, opts.kind === 'texture', warnings);
      const maxSize = Math.min(opts.maxTipSize || 2048, 512);
      const bytes = ibispaint.writeIpv(b, Object.assign({}, opts, { maxSize: maxSize, ipvWarnings:warnings }));
      return { bytes: bytes, count: 1, ext: '.ipv', warnings: warnings };
    }

    function makeIbisPaintPack(brushList, opts) {
      opts = opts || {};
      const maxSize = Math.min(opts.maxTipSize || 2048, 512);
      const warnings = [];
      const pack = ibispaint.writeIpvPack(brushList, Object.assign({}, opts, { maxSize: maxSize }), function (brush) {
        return prepareIbisPaintBrush(brush, opts, true, warnings);
      }, warnings);
      if (pack.textureCount > 0) {
        warnings.push('爱笔思画 .ipv 导出已将 ' + pack.textureCount + ' 份自定义纹理保存为独立图案作品：请先在爱笔思画中打开纹理作品并返回图库完成注册，再在笔刷纹理中选用。');
      }
      return Object.assign({}, pack, { warnings: warnings });
    }

    function makeGdyn(brush, opts) {
      if (brush._rawGdyn && rawBrushUnchanged(brush, opts))
        return {bytes:new Uint8Array(brush._rawGdyn), count:1, passthrough:true};
      const b = withExportSettings(brush, opts);
      const split = ir.separateFlowAxes(b);
      const off = opts?.pressure === false || (opts?.pressure === undefined && opts?.pressureMode === 'off');
      return gimp.writeGdyn({...split, pressureFlow:!off && (split.pressureFlow ?? (ir.flowResponse(b)?.gain > 0))});
    }

    function makeBs(brush, opts) {
      const b = withExportSettings(brush, opts);
      const tex = b.hasTexture && !opts?.noTextureBake ? textureGray(b) : null;
      // A full-strength white grid still punches gaps between the 52
      // dabs. Zero depth must use the ordinary, continuous ellipse.
      return medibang.writeScript(b, b.textureDepth === 0 ? null : tex);
    }

    /** Convert one brush to a MyPaint .myb file. */
    function makeMyb(brush, opts) {
      opts = opts || {};
      // 还原优先：源就是 .myb 时原样输出
      if (brush._rawMyb && brush._rawMyb.length && rawBrushUnchanged(brush, opts)) {
        return { bytes: new Uint8Array(brush._rawMyb), count: 1, passthrough: true };
      }
      const b = withExportSettings(brush, opts);
      // libmypaint prepare_and_draw_dab samples independent offsets per
      // axis with unit variance (helpers.c rand_gauss), in base radii.
      // Match the iPad lateral RMS R/√6 with √2 * radius * offset.
      if (brush.source === 'procreate' && !brush._rawMyb &&
          opts.scatter === undefined && opts.scatterScale === undefined &&
          (opts.sizeScale === undefined || opts.sizeScale === 1) &&
          b.sizePx === brush.sizePx && b.sizePx >= 1 && b.sizePx <= 4000 &&
          b.scatterOn && b.scatterPct === brush.scatterPct && b.spacingPct === brush.spacingPct) {
        const pc = isNode ? require('./procreate.js') : root.BC.procreate;
        const step = pc.sparseLateralPitchPx(brush,opts);
        if (step && step <= 2*b.sizePx) {
          const mapped = {...b, spacingPct:100*step/b.sizePx, scatterPct:b.scatterPct/Math.sqrt(3)};
          return {bytes:mypaint.writeMyb(mapped,opts),count:1,
            warnings:['MyPaint 按原笔径折算点距，横向散布近似为双轴随机偏移，参数化笔尖无法保留原印章图像。']};
        }
      }
      // MYB stores parameterized dabs; it cannot carry the baked image here.
      const bytes = mypaint.writeMyb(b, opts);
      const warning = ibispaint.substituteTipWarning(brush, 'myb');
      return { bytes, count: 1, ...(warning ? {warnings:[warning]} : {}) };
    }

    /** One brush -> Krita .kpp (best-effort preset). */
    function makeKpp(brush, opts) {
      const b2 = withTipRGBA(withExportSettings(brush, opts), opts);
      if (opts?.pressure === false) b2.pressureFlow = false;
      return { bytes: krita.writeKpp(b2, opts), count: 1, warnings:abrTransferWarnings([brush], 'kpp', opts) };
    }

    function cspSprayPipe(brush, opts) {
      if (brush?.source !== 'csp' || !brush._cspStroke?.fixedSpray || !(brush._cspStroke.sprayBias <= 0) ||
          opts._limitGihFrames || opts.bakeDualBlendLegacy || opts.dualBakeGuard === false || opts.gihDirection) return;
      // Reuse the unchanged low-coverage color-burn pair verified for ABR.
      const csp = isNode ? require('./csp.js') : root.BC.csp;
      const spray = csp.adobeFixedSpray(brush, opts);
      if (!spray) return;
      const cells = gimp.fixedParticleCells(brush, spray, opts);
      if (!cells) return;
      const label = gimp.resourceName((opts.name && String(opts.name).trim()) || brush.name || 'brushconv', true);
      const name = opts._gimpFixedName || (opts.gimpPreset && opts.gimpNamer ? opts.gimpNamer(label) : label);
      const bytes = gimp.writeGih(cells,name,{sel:'random'});
      const frame = {...gimp.writtenFrame(bytes),fixedSpray:true};
      const warnings = ['GIH 按原粒径和每次粒子数近似 CSP 喷涂，使用随机帧和增强的主笔尖遮罩。副笔、纸纹及独立压感未保留。'];
      const result = {bytes, frame, count:1, cells:cells.length, scatterPipe:true, stratifiedScatter:true, resourceName:name, warnings};
      if (opts.gimpPreset) {
        // Position, thickness and direction are in the pixels already.
        frame.toolSpacing = cells[0].spacingPct;
        result.toolPreset = gimp.writeToolPreset(name, {...cells[0],sizePx:frame.w,
          opacity:brush.opacity,flowPct:brush.flowPct});
        warnings.push('请选用配套 GTP 保留笔刷间距、不透明度和流量，单独使用 GIH 会有差异。');
      } else warnings.push('单独 GIH 的间距只能取整数百分比，已按帧宽折算并取整。');
      return result;
    }

    /** Brush list -> one GIMP .gih pipe. */
    function makeGih(brushList, opts) {
      opts = opts || {};
      // 还原优先：整组来自同一个 .gih 时原样输出
      const rawGroup = brushList.length && brushList[0]._rawGroup;
      const complete = rawGroup && rawGroup.count === rawGroup.declaredCount && rawGroup.count === brushList.length &&
        brushList.every((b, i) => b._rawKind === 'gih' && b._rawGroup === rawGroup && b._rawGroupIndex === i);
      const sharedTool = complete && opts.gimpPreset && brushList.length > 1 && brushList[0]._gimpTool &&
        brushList.every(b => b._gimpTool === brushList[0]._gimpTool);
      if (complete && (opts.name === undefined || String(opts.name).trim() === rawGroup.name)) {
        if ((!brushList[0]._gimpTool || opts.gimpPreset || brushList.length > 1) &&
            brushList.every(b => nativeGimpTipFits(b, opts.maxTipSize) && rawBrushUnchanged(b, opts))) {
          return { bytes: new Uint8Array(rawGroup.bytes), count: brushList.length, passthrough: true,
            ...(opts.gimpPreset && brushList[0]._gimpTool ? {toolPreset:brushList[0]._gimpTool} : {}) };
        }
        if ((!opts.gimpPreset || brushList.length > 1) && (!brushList[0]._gimpTool || sharedTool) &&
            Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0) {
          const spacingOnly = {...opts, spacingOverride: undefined};
          const limit = Math.max(1, Math.min(2048, opts.maxTipSize || 2048));
          if (brushList.every(b => b.tip && Math.max(b.tip.w, b.tip.h) <= limit && rawBrushUnchanged(b, spacingOnly))) {
            const bytes = gimp.patchGihSpacing(rawGroup, opts.spacingOverride);
            if (sharedTool) {
              const toolPreset = gimp.patchToolSpacing(brushList[0]._gimpTool, rawGroup.name, opts.spacingOverride);
              // Linked-off tool spacing also works on v1 cells without a spacing field.
              if (toolPreset) return { bytes: bytes || new Uint8Array(rawGroup.bytes), count: brushList.length, toolPreset };
            } else if (bytes) return { bytes, count: brushList.length };
          }
        }
      }
      // A shared tool controls the brush diameter, not individual frame sizes.
      // Never collapse distinct edits or invent a preset for an unpaired pipe.
      const controls = ['sizePx','spacingPct','angle','roundness','opacity','flowPct','scatterOn','scatterPct'];
      const paired = sharedTool && brushList.every(b => controls.every(k => b[k] === brushList[0][k]));
      const preset = opts.gimpPreset && (brushList.length === 1 || paired);
      const spray = brushList.length === 1 && cspSprayPipe(brushList[0],opts);
      if (spray) return spray;
      const list = brushList.map(b => gimpStamp(b, opts, preset, paired, brushList.length));
      const label = gimp.resourceName((opts.name && String(opts.name).trim()) || (rawGroup && rawGroup.name) ||
        (list.length && list[0].name) || 'brushconv', true);
      const name = opts._gimpFixedName || (preset && opts.gimpNamer ? opts.gimpNamer(label) : label);
      const warnings = [];
      const note = brushList.length === 1 && independentPaperNote(brushList[0], opts);
      if (note) warnings.push(note);
      if (list.some(b => b.fixedBruApproximation)) warnings.push(fixedBruWarning);
      if (list.some(b => b.bruBurnApproximation)) warnings.push(bruBurnWarning);
      if (list.some(b => b.bruFleckApproximation)) warnings.push(bruFleckWarning);
      for (const msg of new Set(list.map(b => b.burnPatternApproximation))) if (msg) warnings.push(msg);
      if (list.some(b => b.wideBurnApproximation)) warnings.push(wideBurnWarning);
      if (list.some(b => b.repeatedGrainApproximation)) warnings.push(repeatedGrainWarning);
      /* 【第189轮】单支笔刷 + 开启散布 → 用「同一个笔尖的 N 个偏移副本」当 pipe 的 cell，
         并把 sel0 写成 random。依据 GIMP 2.10 `app/core/gimpbrushpipe.c`：
         PIPE_SELECT_RANDOM 的实现是 `g_random_int_range(0, rank[i])`，即每次落笔随机挑一个
         cell。配套 .gtp 直接控制位置抖动，不再叠加偏移副本。
         注意 pipe 永远是**一支**笔刷（select_brush 在内部 N 个 cell 之间切换），所以这里只
         在单支导出时启用——多支笔刷各自成文件由 makeGihFiles 负责。 */
      if (!preset && list.length === 1 && list[0] && list[0].scatterOn && Number(list[0].scatterPct) > 0) {
        const group = scatterGroupPitch(list[0], opts);
        const cells = bruGroupedSpray(brushList[0], list[0], opts) ||
          bruSparseSpray(brushList[0], list[0], opts) ||
          gimp.scatterCells(list[0], opts, group || list[0].spacingPct);
        if (cells && cells.length > 1) {
          // GIMP measures the spacing against the padded frame. Keep
          // the original physical step unless the user set a percentage.
          const single = list[0];
          if (cells[0].shortSidePitch) {
            warnings.push('颜色加深双笔的稀疏散点按主笔两层透明度和原短边间距折算。笔径抖动以等效大小近似，间距取整数百分比。');
          } else if (single.source !== 'gimp' && opts.fidelity !== false && !(opts.spacingOverride > 0) &&
              (!single._rawNormalized || single._rawNormalized.spacingPct === single.spacingPct) &&
              Number.isFinite(single.spacingPct) && single.spacingPct > 0) {
            const from = Math.max(single.tip.w, single.tip.h);
            const to = Math.max(cells[0].tip.w, cells[0].tip.h);
            const pitch = cells[0].pitchPx ? 100 * cells[0].pitchPx / to : (group || single.spacingPct) * from / to;
            for (const cell of cells) cell.spacingPct = pitch;
            warnings.push(group ? '已按原笔径和每组平均印次折算散布间距，单击只印一帧。' :
              '已按原笔径折算散布间距，受 GIMP 的整数百分比精度限制。');
          }
          if (cells[0].grouped) {
            warnings.push('画世界实色混合散布每帧保留原组印次，按湿边与明度变化估算浓度。颜色、散布位置和笔触边缘为近似效果。');
          } else if (cells[0].stratified) {
            if (!single.scatterBothAxes) warnings.push('单轴散布以多个方向的等效半径近似，偏移不会随笔迹旋转。');
            if (cells[0].sizeVariation || cells[0].angleVariation) {
              const axes = [cells[0].sizeVariation && '大小',cells[0].angleVariation && '角度'].filter(Boolean);
              warnings.push('各帧按原' + axes.join('和') + '抖动范围取样，位置和形状会一同切换。');
            }
          }
          const scatterLabel = cells[0].grouped ? ' 组印章' : ' 个偏移副本';
          warnings.push('GIH：散布用「' + cells.length + scatterLabel + ' + 随机选取」表达（单独 GIH 无工具级位置抖动参数）；' +
            '笔刷在 GIMP 里的显示尺寸会变成放大后的 cell 尺寸');
          const bytes = gimp.writeGih(cells, name, { sel: 'random' });
          return {
            bytes, frame:gimp.writtenFrame(bytes),
            /* count 是「笔刷数」不是 cell 数：散布 pipe 在 GIMP 里仍然是一支笔刷 */
            count: 1,
            cells: cells.length,
            scatterPipe: true,
            ...(cells[0].stratified ? {stratifiedScatter:true} : {}),
            warnings: warnings
          };
        }
      }
      const lossy = list.some(function (b) {
        return b && ((!preset && b.flowPct !== undefined) || b.hardness !== undefined || b.hasTexture ||
          (b.scatterOn && (b.scatterPct || b.scatterCount)));
      });
      if (lossy) warnings.push(preset ? 'GIH：配套 .gtp 使用画笔位置抖动，不保存独立硬度和纹理参数'
        : 'GIH：GIMP 位图笔刷不保存流量、硬度、散布与纹理参数，再导入时会重置为默认值');
      const automatic = !preset && list.length === 1 && opts.fidelity !== false && !opts._limitGihFrames;
      // GIMP suppresses a stationary dab in angular pipes. Preserve single
      // clicks unless the caller explicitly chooses direction tracking.
      const directions = automatic && opts.gihDirection === true && gimp.angularCells(list[0], opts);
      const pressure = automatic && !directions && gimp.pressureCells(list[0], opts);
      const cells = directions || pressure;
      const result = {bytes:cells ? gimp.writeGih(cells, name, {sel:directions ? 'angular' : 'pressure'}) : gimp.writeGih(list, name),
        count:list.length, warnings};
      if (cells) result.frame = gimp.writtenFrame(result.bytes);
      if (pressure) {
        result.cells = pressure.length;
        result.pressurePipe = true;
        warnings.push('GIH 以 ' + pressure.length + ' 档压力近似原笔径，间距固定，未叠加随机大小、方向或流量变化。');
      }
      if (directions) {
        result.cells = directions.length;
        result.directionPipe = true;
        warnings.push('GIH 按笔迹方向切换 ' + directions.length + ' 帧，旋转留边可能增大显示尺寸。请拖动落笔。GIMP 2.10 无方向的单击不着墨，点按请用默认 GIH 或单独 GBR。');
      }
      if (list.length === 1 && list[0].secondaryPitchApproximation) warnings.push(dualPitchWarning);
      if (list.length === 1 && list[0].paperPresetStamp) warnings.push(paperPresetWarning);
      if (list.length === 1 && list[0].gimpOpacityApproximation) {
        result.opacityApproximation = true;
        if (!list[0].repeatedGrainApproximation)
          warnings.push(list[0].sizeJitterApproximation ? sizeJitterWarning :
            list[0].rollerOpacityApproximation ? rollerOpacityWarning :
            list[0].paperStampApproximation ? paperStampWarning : gimpOpacityWarning);
      }
      if (preset) attachGimpTool(result,name,brushList[0],list[0],opts);
      return result;
    }

    /* 【第189轮】多支笔刷 → 多个 .gih 文件（每支一个）。
       为什么必须拆：GIMP 的 `.gih` 是「一支笔刷的 n 维 cell 数组」，`gimp_brush_pipe_select_brush`
       永远只返回其中一个 cell 给画笔用。把 5 支笔刷塞进一个 pipe，用户在 GIMP 里只得到
       **一支**每次落笔换图案的笔刷，而不是 5 支笔刷。旧实现在这一点上是错的。
       单支导出仍走 makeGih（它会顺带处理散布 pipe）。 */
    function makeGihFiles(brushList, opts) {
      opts = opts || {};
      const files = [];
      const warnings = [];
      const nextName = util.createExportNamer(120, { underscore: true });
      if (opts.gimpPreset && !opts.gimpNamer) opts = {...opts, gimpNamer:util.createExportNamer(120)};
      const grouped = new Map(), emitted = new Set();
      const pipeOf = b => b && b._rawKind === 'gih' && b._rawGroup && b._rawGroup.declaredCount > 1
        ? b._rawGroup : null;
      for (const b of (brushList || [])) {
        const pipe = pipeOf(b);
        if (!pipe) continue;
        if (!grouped.has(pipe)) grouped.set(pipe, []);
        grouped.get(pipe).push(b);
      }
      const complete = new Map();
      // Keep the greatest number of complete automatic pipes within 16 MiB.
      // Compare actual encoded sizes. An equal-cost tie is resolved by file
      // contents, never by input position. Ordinary and native pipes are exempt.
      const jobs = [], funded = [];
      const pipeLimit = 16 * 1024 * 1024;
      let used = 0, limited = 0;
      function larger(a, b) {
        const x = a.made.bytes, y = b.made.bytes;
        if (x.length !== y.length) return x.length > y.length;
        for (let i = x.length - 1; i >= 0; i--) {
          if (x[i] !== y[i]) return x[i] > y[i];
        }
        return false;
      }
      for (const [pipe, selected] of grouped) {
        const byIndex = selected.slice().sort((a, b) => a._rawGroupIndex - b._rawGroupIndex);
        if (pipe.count === pipe.declaredCount && byIndex.length === pipe.count && byIndex.every((b, i) => b._rawGroupIndex === i)) {
          complete.set(pipe, byIndex);
        } else {
          warnings.push('GIH「' + (pipe.name || '未命名') + '」：笔尖只选了部分或源管道不完整，已按所选笔尖单独导出；不保留原管道的随机、顺序或笔压/倾斜切换。');
        }
      }
      for (const [sourceIndex, b] of (brushList || []).entries()) {
        const pipe = pipeOf(b);
        const members = complete.get(pipe);
        if (members && emitted.has(pipe)) continue;
        if (members) emitted.add(pipe);
        const selected = members || [b];
        const made = makeGih(selected, opts);
        const name = members ? (opts.name || pipe.name || b.name) : b && b.name;
        const uniq = nextName(sanitizeName(String(name || 'brush'), 0, true));
        const job = {selected, made, uniq, sourceIndex};
        jobs.push(job);
        if (!(made.directionPipe || made.pressurePipe || made.stratifiedScatter)) continue;
        used += made.bytes.length;
        // Keep ascending order so repeated equal-size masks do not force a
        // full scan of all previously funded pixels at each overflow.
        let lo = 0, hi = funded.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (larger(funded[mid], job)) hi = mid;
          else lo = mid + 1;
        }
        funded.splice(lo, 0, job);
        if (used <= pipeLimit) continue;
        // One eviction is enough because the previous total fit. Rebuild
        // only that job so its fallback retains the normal conversion rules.
        const removed = funded.pop();
        used -= removed.made.bytes.length;
        removed.made = makeGih(removed.selected, {
          ...opts,
          _limitGihFrames: true,
          ...(removed.made.resourceName ? { _gimpFixedName: removed.made.resourceName } : {})
        });
        limited++;
      }
      if (limited) warnings.push('为控制文件大小，' + limited + ' 支画笔超出自动分帧的 16 MiB 总预算，已改用单帧或普通散布。');
      for (const {made, uniq, sourceIndex} of jobs) {
        files.push({ name: uniq, bytes: made.bytes, scatterPipe: !!made.scatterPipe,
          ...(made.frame ? {sourceIndex, frame:made.frame} : {}),
          ...(made.directionPipe ? {directionPipe:true,cells:made.cells} : {}),
          ...(made.pressurePipe ? {pressurePipe:true,cells:made.cells} : {}),
          ...(made.opacityApproximation ? {opacityApproximation:true} : {}),
          ...(made.toolPreset ? {toolPreset:made.toolPreset} : {}) });
        if (made.warnings && made.warnings.length) for (const w of made.warnings) if (warnings.indexOf(w) < 0) warnings.push(w);
      }
      return { files: files, count: files.length, warnings: warnings };
    }

    /** Brush list -> Corel Painter .brushcategory XML (heuristic). */
    function makePainter(brushList, opts, name) {
      const painter = isNode ? require('./painterlib.js') : root.BC.painterlib;
      opts = opts || {};
      // 没有真实笔尖的笔刷先合成一个，保证每支都能生成 .nib
      const list = (brushList || []).map(function (b) {
        // Raw Painter XML must not swallow explicit edits or export overrides.
        const source = b._painterRaw && !rawBrushUnchanged(b, opts)
          ? Object.assign({}, b, { _painterRaw: undefined }) : b;
        try {
          const settings = withExportSettings(source, opts);
          // Painter encodes size response in the radius fraction itself.
          if (opts?.pressure === false || (opts?.pressure === undefined && source.pressureSize === false &&
              source.source !== 'painter')) settings.minSizeRatio = 1;
          const stamp = bruBitmap(source,settings,opts,true);
          const flags = {nativeGeometry:true, areaRGBA:true, dual:!opts.noDualBake && opts.kind !== 'tip'};
          const prepared = withTipRGBA(stamp,opts,flags);
          if (stamp.bruBitmapApproximation) {
            // The library serializes a 30/50 px grayscale JPEG. Do not
            // trade a faint but usable original for a uniform NIB.
            const t=prepared.tip;
            const nib=painter.nibFromTip(t,Math.max(t.w,t.h)>=96 ? 50 : 30);
            const check=nib && painter.nibAlpha(nib.bytes,true);
            if (!check || !check.rgba.some((v,i)=>i%4===3 && v!==check.rgba[3])) {
              return withFixedTipFlips(withTipRGBA(settings,opts,flags));
            }
            prepared.hasTexture=false;
            prepared.textureDepth=0;
          }
          return withFixedTipFlips(prepared);
        } catch (e) { return source; }
      });
      try {
        const composite=list.some(b=>b.bruBitmapApproximation);
        return { bytes: painter.writeLibrary(list, name || 'BrushConv'), count: list.length,
          ...(composite ? {warnings:[bruBitmapWarning,'Painter 的 JPEG 笔尖尺寸有限，细小亮片可能变淡。']} : {}) };
      } catch (e) {
        return { bytes: genericBrush.writePainter(list, name || 'BrushConv'), count: list.length };
      }
    }

    /* 第189轮：这里原本还有一份 `makeMdp(brushList, opts, name)`（走 genericBrush.writeMdp）。
       函数声明提升让下面那份覆盖了它，这一份永远不可达，属死代码——已删除。
       真正生效的实现见下方「One brush -> MediBang .mdp material」。 */

    /** One brush -> .ipcfg JSON (ibisPaint-style config exchange). */
    function makeIpcfg(brush, opts) {
      return { bytes: genericBrush.writeIpcfg(withExportSettings(brush, opts)), count: 1 };
    }

    // Integrate fractional pixel areas in premultiplied color. Transparent
    // padding must not tint a narrow, partly covered line when it shrinks.
    function resizeColorArea(src, sw, sh, dw, dh) {
      const out = new Uint8Array(dw * dh * 4);
      for (let y = 0; y < dh; y++) {
        const top = y * sh, bottom = top + sh;
        for (let x = 0; x < dw; x++) {
          const left = x * sw, right = left + sw;
          let a = 0, r = 0, g = 0, b = 0;
          for (let sy = Math.floor(top / dh); sy * dh < bottom; sy++) {
            const wy = Math.min((sy + 1) * dh, bottom) - Math.max(sy * dh, top);
            for (let sx = Math.floor(left / dw); sx * dw < right; sx++) {
              const wx = Math.min((sx + 1) * dw, right) - Math.max(sx * dw, left);
              const p = (sy * sw + sx) * 4, weight = wx * wy * src[p + 3];
              a += weight;
              r += weight * src[p];
              g += weight * src[p + 1];
              b += weight * src[p + 2];
            }
          }
          if (!a) continue;
          const i = (y * dw + x) * 4;
          out[i] = Math.round(r / a);
          out[i + 1] = Math.round(g / a);
          out[i + 2] = Math.round(b / a);
          out[i + 3] = Math.round(a / (sw * sh));
        }
      }
      return out;
    }

    /** Attach a prepared RGBA tip to a copy of the brush.
        - flags.nativeGeometry: synthesize a neutral tip when the target has
          native angle/roundness fields;
        - flags.transform: apply fixed mirrors, roundness and angle once;
        - flags.fit: scale the tip to brush.sizePx so pixel-sized brush formats
          (GBR/GIH/MDP/PRBR) keep the intended brush size. */
    function withTipRGBA(brush, opts, flags) {
      opts = opts || {};
      flags = flags || {};
      const spiked = isKritaSpikedTip(brush);
      let continuousMask;
      let tip = tipToRGBA(brush, { maskOnly: flags.maskOnly, resolveOpaqueBru: true }) || synthTip(flags.transform || flags.nativeGeometry
        ? Object.assign({}, brush, { angle: 0, roundness: spiked ? brush.roundness : 100 }) : brush, 256, opts);
      // 目标格式没有"双笔刷"时：把第二支笔尖按 alpha 混合进主笔尖，保留大致外观
      if (flags.dual !== false && opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data)) {
        const baked = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy, flags.filterBurn, opts, flags.dualSource);
        if (flags.ibisWarnings) continuousMask = ibisContinuousMask(brush, tip, baked, opts, flags.dualSource);
        if (continuousMask) flags.ibisWarnings.push('单次硬混合几乎无墨，已按副笔散布范围和连续步距估算遮罩。独立落点与混合阈值仍有差异。');
        const sweep = flags.ibisWarnings && !continuousMask && ibisMovingPair(flags.dualSource, tip, baked, opts);
        if (sweep) {
          brush = {...brush,...sweep};
          continuousMask = tip;
          flags.ibisWarnings.push('副笔横向移动时单次相交几乎无墨，已保留主笔图案，按副笔覆盖范围和原始印次估算散布与点距。数量抖动、单击及大幅变径效果有差异。');
        }
        const pass = flags.ibisWarnings && !continuousMask && ibisBurnPass(flags.dualSource, tip, baked, opts);
        if (pass) {
          brush = {...brush,spacingPct:pass.spacingPct};
          continuousMask = pass.tip;
          flags.ibisWarnings.push('单次颜色加深几乎无墨，已按主副笔点距和散布范围估算连续遮罩。单击和转弯时会有差异，大幅缩小笔径时请同步调小间距。');
        }
        tip = continuousMask || (!flags.skipTinyDualTile && recoverTinyMultiplyDualTip(brush, tip, baked, opts)) || baked;
        if (tip.wideBurn) brush = {...brush, wideBurnApproximation:true};
      }
      const limit = Math.max(1, Math.min(2048, opts.maxTipSize || 2048));
      const continuous = tip._bruContinuousBurn;
      if (flags.transform) tip = bakeTipTransform(tip, spiked ? Object.assign({}, brush, { roundness: 100 }) : brush, flags.keepFrame || !!continuousMask);
      let w = tip.w, h = tip.h, rgba = tip.rgba;
      const maxSide = Math.max(w, h);
      let target = null;
      if (flags.fit && brush.sizePx) target = Math.max(1, Math.min(limit, Math.round(brush.sizePx)));
      if (!target && maxSide > limit && !flags.deferResize) target = limit;
      if (target && maxSide !== target) {
        const sc = target / maxSide;
        const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
        let resize = png.resize;
        if (sc < 1 && flags.areaRGBA) resize = resizeColorArea;
        else if (sc < 1 && (flags.areaMask ?? flags.maskOnly)) resize = resizeCoverage;
        rgba = resize(rgba, w, h, nw, nh);
        w = nw; h = nh;
      }
      return Object.assign({}, brush, spiked && flags.nativeGeometry ? { roundness: 100 } : null,
        continuous ? {_bruContinuousBurn:true} : null, { tip: { w, h, rgba } });
    }

    // Keep angle/roundness for the target's native fields, bake only mirrors.
    // NOTE: the flags are cleared after baking — the mirror is now in the pixels, so any
    // later bakeTipTransform/withTipRGBA on this copy must not mirror a second time
    // (double mirror == no mirror). Krita path already cleared them explicitly.
    function withFixedTipFlips(brush) {
      if ((!brush.flipX && !brush.flipY) || !brush.tip) return brush;
      const tip = bakeTipTransform(tipToRGBA(brush, { resolveOpaqueBru: true }), { flipX: brush.flipX, flipY: brush.flipY });
      return Object.assign({}, brush, { tip, flipX: false, flipY: false });
    }

    /** One brush -> Infinite Painter .prbr */
    function makePrbr(brush, opts = {}) {
      const stamp=bruBitmap(brush,withExportSettings(brush,opts),opts,true);
      const raw=stamp.bruBitmapApproximation ? {...stamp,hasTexture:false,textureDepth:0} : stamp;
      const b = raw.source !== 'infpainter' && opts.fidelity !== false ? expandTinySquareTip(raw, opts) : raw;
      const dual=!opts.noDualBake && opts.kind !== 'tip';
      const b2 = withTipRGBA(b, opts, { transform:true, fit:true, dual });
      const warnings = raw.bruBitmapApproximation ? [bruBitmapWarning] : [];
      const spiked = isKritaSpikedTip(raw);
      const shaped = !spiked && Number.isFinite(raw.roundness) && raw.roundness !== 100;
      const editedTip = raw.tip && raw._prbrTipState !== util.brushFingerprint({tip:raw.tip});
      const proceduralShaped = !raw.tip && isProceduralShapedTip(raw);
      const needsHead = editedTip || proceduralShaped || (shaped && (!raw._rawPrbrProps || raw.tip)) || (raw.tip && (raw.flipX || raw.flipY));
      let headPng, embedded;
      if (needsHead) {
        // Keep the angle and softness as editable parameters. Render only
        // fixed shape geometry into the bitmap, on a centered square canvas.
        const tip = withTipRGBA({...b, angle:0, roundness:spiked ? b.roundness : 100, hardness:1}, opts, {transform:true, maskOnly:true, dual}).tip;
        const mask = infpainter.headMask(tip, spiked ? 100 : b.roundness, opts.maxTipSize);
        embedded = png.encodeBlackMask(mask.side, mask.side, png.grayToRgba(mask.gray, mask.side, mask.side));
        if (!opts.ipPack) headPng = png.encodeGray(mask.side, mask.side, mask.gray);
        const aspect = shaped ? '圆度 ' + b.roundness + '% 已烘入位图，不保留独立滑块。' : '';
        warnings.push('Infinite Painter「' + b.name + '」已写入自定义笔尖。' + aspect +
          (opts.ipPack ? '如需备用笔尖，请改选逐支导出。' : '如未自动识别，请在 Head 页导入同名 .head.png。'));
      } else if (shaped) {
        warnings.push('Infinite Painter 未取得原始笔尖，不能烘入圆度，已保留原引用。');
      }
      const written = infpainter.spacingForExport(b2, opts);
      if (Number.isFinite(b2.spacingPct) && Math.abs(b2.spacingPct - written * 100) > 1e-8)
        warnings.push('Infinite Painter 间距从 ' + b2.spacingPct + '% 调整到 ' + Number((written * 100).toFixed(8)) + '%。');
      return { bytes:infpainter.writePrbr(b2, opts, embedded), count:1, ...(headPng ? {headPng} : {}), ...(warnings.length ? {warnings} : {}) };
    }

    const bruBitmapWarning = '画世界的纸纹和副笔已合入静态笔尖。连续笔迹中的纹理会随笔尖移动，附加纸纹无需再叠加。';

    // Static media receive the primary and secondary together only for
    // intact BRU originals. Undo the writer's internal depth convention
    // for the fingerprint. The model-specific checks verify the live depth
    // and private paper pixels separately. Renaming does not alter a tip.
    function bruBitmap(brush, b, opts, separateOpacity) {
      const raw = brush._rawState;
      if (brush.source !== 'bru' || !raw?._bruPaperState || !brush._rawBrushState ||
          opts.kind === 'tip' || opts.kind === 'texture' || opts.grainMode !== undefined ||
          opts.fidelity === false || opts.noTextureBake || opts.grainBake === false ||
          opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
          opts.spacingOverride > 0 || opts.textureDepth !== undefined || opts.flowPct !== undefined ||
          opts.scatter !== undefined || opts.forceRebuild) return b;
      const original = {...brush, name:raw.name, textureDepth:raw.textureDepth,
        textureCanvasSpace:raw.textureCanvasSpace};
      if (!rawBrushUnchanged(original,{})) return b;
      let output;
      if (fixedBruTexture(brush,opts)) output=fixedBruStamp(b,opts,separateOpacity);
      else if (bruBurnPaper(brush,opts)) output=bruBurnStamp(b,opts,separateOpacity);
      else if (bruBurnFleckPaper(brush,opts)) output=bruFleckStamp(brush,b,opts,separateOpacity);
      return output ? {...output,bruBitmapApproximation:true} : b;
    }

    // A square, uncompressed stamp rotates around the original canvas
    // center. Squashed and rectangular materials still use tight dimensions.
    function mediBangTip(brush, opts, fit, maskOnly) {
      const tip = brush.tip;
      const squashed = brush.roundness != null && brush.roundness !== 100;
      const keepFrame = tip && tip.w === tip.h && (!squashed || brush.bruBitmapApproximation);
      // Both native readers expose a white preview mask. Recover the
      // matching artwork before transforms, never over a replacement tip.
      if ((brush.source === 'medibang' || brush.source === 'mdp') && tip?.rgba) {
        let rgba;
        if (brush._rawMdp && tip.rgb?.length === tip.rgba.length &&
            tip.rgba.every((v, i) => v === (i % 4 === 3 ? tip.rgb[i] : 255))) {
          rgba = tip.rgb;
        } else if (brush._medibangBitmap && (fit || brush.angle || squashed || brush.flipX || brush.flipY ||
            Math.max(tip.w, tip.h) > (opts.maxTipSize || 2048)) &&
            brush._medibangTipState === util.brushFingerprint({tip})) {
          rgba = png.decode(brush._medibangBitmap).rgba;
        }
        if (rgba) brush = {...brush, tip:{w:tip.w, h:tip.h, rgba}};
      }
      return withTipRGBA(brush, opts, {transform:true, fit, maskOnly, keepFrame, areaRGBA:true,
        dual:!opts.noDualBake && opts.kind !== 'tip'});
    }

    /** One brush -> MediBang .mdp material (stamp document). */
    function makeMdp(brushList, opts) {
      opts = opts || {};
      const list = Array.isArray(brushList) ? brushList : [brushList];
      /* 【第265轮】原样透传：单支 + 源就是 .mdp + 没有任何字段被改过 + 没强制重建，
         直接把原始字节吐回去。以前每支都会重建 zip（layerBin/thumbBin 重新编码），
         217 支内置样本原样往返时字节全变（内容等价但文件不同）。 */
      if (list.length === 1) {
        const one = list[0];
        if (one && one._rawMdp && one._rawMdp.length && rawBrushUnchanged(one, opts)) {
          return { bytes: new Uint8Array(one._rawMdp), count: 1, passthrough: true, warnings: [] };
        }
      }
      const chunks = [];
      /* 第189轮：同名笔刷过去会产出两个同名 .mdp，批量保存时后者覆盖前者（只剩一支）。
         与 makeTipPngPack / makeGihFiles 同一口径：NFC 归一 + 大小写折叠去重，
         重名追加 _2/_3；追加后仍守住 60 字符上限（按码点截断，不切代理对）。 */
      const nextName = util.createExportNamer(60, { underscore: true });
      let composite = false;
      for (const b of list) {
        // The MDP stores pixels only. Apply geometry once, including to synthetic tips.
        // Match writeMdp's ceiling up front so it never scales a second time.
        const capped = {...opts, maxTipSize:Math.min(opts.maxTipSize || 500, 500)};
        const stamp = bruBitmap(b,withExportSettings(b,opts),capped,false);
        const b2 = mediBangTip(stamp, capped, true, false);
        if (stamp.bruBitmapApproximation) composite = true;
        const name = nextName(sanitizeName(b2.name || 'material', 0));
        chunks.push({ name: name + '.mdp', data: medibang.writeMdp(b2) });
      }
      /* 第165轮：.mdp 是「材质/图章文档」，XML 只带图像宽高，不存任意笔刷参数；
         parseMdp 回读时 sizePx 由裁切后的位图反推、spacingPct 固定 25。
         互转时这些值每跳都会重置，必须明确告知。 */
      const warnings = ['MDP：MediBang 材质文件只保存笔尖图像，不保存尺寸、间距、流量等笔刷参数；再导入时会按位图重新推算并重置为默认值'];
      if (composite) warnings.push(bruBitmapWarning);
      if (chunks.length === 1) return { bytes: chunks[0].data, count: 1, warnings: warnings };
      return { files: chunks, count: chunks.length, warnings: warnings };
    }

    /* 【第191轮·缺口⑨】MediBang 纹理写出——只做能标定的部分，不编造字段值。
       标定结论（证据见 test/medibang_texture_write_test.js 开头与结论汇报）：
         · bs_texture / bs_textureid **不是 Brush2.ini 的键**。唯一「读取」在
           medibangIni.js:134 的 parseBsScript()，是对 .bs **Lua 笔刷脚本源码**做的
           存在性正则 /bs_texture|bs_textureid/，只产出布尔 hasTexture，不解析值/类型/路径；
           parseIni 也不读这两个键。
         · 本机 6 个真实 .bs 样本（MediBang APK 的 assets/brush_files/*.bs）、APK dex、
           5 支真实 .mdp 标定文档（参考/格式标定/07）里都没有这两个标识符的取值样本，
           公开资料也无可用的格式规范。第187轮方案文档把它们写成「.ini 的键」与代码不符。
         → 类型（文件名 / id / 路径 / 数字）、取值格式、纹理引用路径**均未标定**。
           按任务「标定不到的就不要写，别猜」：这里**不写** bs_texture / bs_textureid，
           也**不**在 .ini 里引用纹理 PNG。写错的键会让 MediBang 打不开文件，比不写更糟。
       能确定、且不依赖上述未标定项的部分：
         · 走 textureGray 收口拿灰度像素（BRU 声明的 ptN 内置纹理会自动补位），编成 PNG；
         · 纹理 PNG 作为**附加素材**放进唯一已知的图像目录 brush_bitmap/（读端
           decodeBitmap 也在此查找），追加在笔尖 PNG 之后，不被 MediBang 自动引用；
         · 在 warnings 里如实说明「MediBang 不支持写出纹理」。 */
    function medibangTexturePng(brush, opts) {
      if (opts?.noTextureBake === true || opts?.grainBake === false) return null;
      const t = textureGray(brush);
      if (!t || !(t.w > 0) || !(t.h > 0) || !t.gray || t.gray.length !== t.w * t.h) return null;
      const rgba = new Uint8Array(t.w * t.h * 4);
      for (let i = 0; i < t.gray.length; i++) {
        const v = t.gray[i];
        rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
      }
      return { bytes: png.encode(t.w, t.h, rgba), w: t.w, h: t.h };
    }
    /* 未标定 → 不写。这条警告同时是给用户和给后续维护者的说明。 */
    const MEDIBANG_TEX_WARNING = 'MediBang 不支持写出纹理：bs_texture/bs_textureid 字段语义未标定（仅见于 .bs 脚本标识符，无值样本、无格式规范），已把纹理灰度 PNG 作为附加素材放进 brush_bitmap/，MediBang 不会自动引用';

    function medibangWarnings(texture) {
      return texture ? [MEDIBANG_TEX_WARNING] : [];
    }

    // Keep the requested values accessible without guessing at undocumented
    // bitmap options. This note is never parsed as a native brush setting.
    function mediBangCheckList(brushes, opts) {
      const lines = [];
      const number = v => Number(v.toFixed(8));
      brushes.forEach(function (b, i) {
        // Native entries already carry their own options.
        if (b._medibangEntry && !(opts.spacingOverride > 0)) return;
        const fields = [];
        if (Number.isFinite(b.spacingPct)) fields.push(b.spacingPct === 0 ? '间距 0%（自动或连续）' : '间距 ' + number(b.spacingPct) + '%');
        if (Number.isFinite(b.sizePx) && (!Number.isInteger(b.sizePx) || b.sizePx > 1000))
          fields.push('笔径 ' + number(b.sizePx) + ' px');
        if (Number.isFinite(b.flowPct)) fields.push('流量 ' + number(b.flowPct * 100) + '%');
        if (fields.length) lines.push((i + 1) + '. ' + String(b.name || 'brush').replace(/[\r\n]/g, ' ') + '  ' + fields.join('，'));
      });
      if (!lines.length) return null;
      const note = ['MediBang 笔刷参数核对',
        '以下是应用导出选项后的目标值。此文本不会自动导入。',
        '普通位图的绘图间隔按笔径百分比写入，编辑器可选 2–100 的整数。其他类型保留原设置。',
        '笔径保留小数，新设宽度上限为 1000 px。普通位图按流量缩放笔尖透明通道（MediBang 不提供独立的流量与静态几何滑块）。', ''];
      return {name:'参数核对.txt',data:util.utf8Encode(note.concat(lines).join('\r\n'))};
    }

    // MediBang 29.1 (R876). Bitmap masks with white RGB drew nothing
    // at both tested resolutions. Retain original artwork and coverage.
    function mediBangMask(tip, whiteOnly) {
      const src = tip.rgba;
      for (let i = 0; i < src.length; i += 4) {
        if (!src[i + 3]) continue;
        if (src[i] !== src[i + 1] || src[i] !== src[i + 2] ||
            (whiteOnly && src[i] < 254)) return tip;
      }
      const rgba = new Uint8Array(src.length);
      for (let i = 3; i < src.length; i += 4) rgba[i] = src[i];
      return { w:tip.w, h:tip.h, rgba };
    }

    function makeMediBangIniPack(brushList, opts) {
      opts = opts || {};
      // 保证每支都有笔尖（程序笔刷也转成位图笔刷，否则缺少 .bs 脚本无法被 MediBang 识别）
      const list = (brushList || []).map(function (b) {
        try {
          let src = withExportSettings(b, opts);
          if (src.source !== 'medibang' && opts.fidelity !== false) src = expandTinySquareTip(src, opts);
          const out = mediBangTip(bruBitmap(b,src,opts,true), opts, false, false);
          if (!out.eraser && src.source !== 'medibang' && src.source !== 'mdp')
            out.tip = mediBangMask(out.tip, true);
          return out;
        } catch (e) { return b; }
      });
      /* 逐支按 textureGray 收口导出纹理 PNG；命名带 _texture 后缀，排在笔尖 PNG 之后。 */
      const extraImages = [];
      let anyTexture = false;
      (brushList || []).forEach(function (b, i) {
        const tex = medibangTexturePng(b, opts);
        if (!tex) return;
        anyTexture = true;
        extraImages.push({ name: 'brush_bitmap/brushconv_' + (i + 1) + '_texture.png', data: tex.bytes });
      });
      const check = mediBangCheckList(list, opts);
      if (check) extraImages.push(check);
      const made = medibangIni.writeIniPack(list, Object.assign({}, opts, { extraImages: extraImages }));
      /* 未标定的 bs_texture / bs_textureid 在此保持「不写」，见上面的注释。 */
      const warnings = (made.warnings || []).concat(medibangWarnings(anyTexture));
      if (list.some(b=>b.bruBitmapApproximation)) warnings.push(bruBitmapWarning);
      return Object.assign({}, made, { warnings });
    }

    /** Build a MediBang Paint brush package: tip PNG + Brush2.ini entry.
        Install: copy the PNG into %LOCALAPPDATA%\\Medibang\\CloudAlpaca\\brush_bitmap\\
        and append the ini snippet to Brush2.ini, then restart MediBang. */
    function makeMediBangBrush(brush, opts) {
      opts = opts || {};
      /* 用原始 brush 走 textureGray 收口（含 BRU 的 ptN 内置纹理补位）。*/
      const tex = medibangTexturePng(brush, opts);
      brush = bruBitmap(brush,withExportSettings(brush,opts),opts,true);
      if (brush.source !== 'medibang' && opts.fidelity !== false) brush = expandTinySquareTip(brush, opts);
      const b2 = mediBangTip(brush, opts, true, true);
      const w = b2.tip.w, h = b2.tip.h;
      const pngBytes = medibangIni.encodeBitmap(b2, mediBangMask(b2.tip, false));
      const base = 'bc_' + String(brush.name || 'brush').replace(/[^A-Za-z0-9\u4e00-\u9fff_-]+/g, '_').slice(0, 40) + '_' + Date.now().toString(36);
      const pngName = base + '.png';
      const EOL = '\n';
      const EOL_CRLF = String.fromCharCode(13) + String.fromCharCode(10);
      const opacity = medibangIni.unitText(brush.opacity, 1);
      const warnings = medibangWarnings(tex);
      if (brush.bruBitmapApproximation) warnings.push(bruBitmapWarning);
      const width = medibangIni.exportWidth(brush.sizePx, 40, warnings);
      const erase = brush.eraser === true;
      if (erase) warnings.push('MediBang 橡皮仅支持软硬圆头。自定义笔尖保留为备用图，间距和流量不写入橡皮。');
      const section = '[' + (opts.index === undefined ? 100 : opts.index) + ']' + EOL +
        'name=' + (brush.name || 'brush') + EOL +
        (erase ? 'type=eraser' + EOL + 'pEdge=' + (brush.hardness < 0.5) : 'type=bitmap') + EOL +
        'group=-1' + EOL +
        'width=' + width + EOL +
        'min=' + medibangIni.unitText(brush.minSizeRatio, 0) + EOL +
        'opacity=' + opacity + EOL +
        'pSize=' + (pressureSizeOn(brush) ? 'true' : 'false') + EOL +
        'pAlpha=' + (brush.pressureOpacity ? 'true' : 'false') + EOL +
        'cloudId=-1' + EOL +
        'cloudUuid=' + EOL +
        (erase ? '' : 'bitmapFile=' + pngName + EOL +
        'option=' + medibangIni.exportSpacing(brush.spacingPct, warnings) + EOL + 'option2=0' + EOL + 'option3=50' + EOL);
      const readme = [
        'MediBang Paint 笔刷安装说明',
        erase ? '1. 橡皮使用内置圆头，备用 PNG 不需要安装。' : '1. 把 ' + pngName + ' 复制到 brush_bitmap 目录（%LOCALAPPDATA%\\Medibang\\CloudAlpaca\\brush_bitmap\\）',
        '2. 打开同目录下的 Brush2.ini，在文件末尾追加 Brush2.ini.snippet.txt 里的内容',
        '3. 完全退出并重新打开 MediBang Paint Pro，笔刷列表最后会出现「' + (brush.name || 'brush') + '」'
      ].join('\r\n');
      const installBat = [
        '@echo off',
        'chcp 65001 >nul',
        'echo MediBang Paint brush install',
        'powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"',
        'echo.',
        'pause',
        ''
      ].join(String.fromCharCode(13, 10));
      const installPs1 = String.raw`
$ErrorActionPreference = 'Stop'
$dst = Join-Path $env:LOCALAPPDATA 'Medibang\CloudAlpaca'
if (-not (Test-Path $dst)) { Write-Host ('not found: ' + $dst); exit 1 }
$snip = Get-Content (Join-Path $PSScriptRoot 'Brush2.ini.snippet.txt') -Raw -Encoding UTF8
if ($snip -match '(?m)^type=bitmap\s*$') {
$png = Get-ChildItem (Join-Path $PSScriptRoot 'brush_bitmap') -Filter *.png | Where-Object { $_.Name -notlike '*_texture.png' } | Select-Object -First 1
if (-not $png) { Write-Host 'missing brush_bitmap/*.png'; exit 1 }
Copy-Item $png.FullName (Join-Path $dst 'brush_bitmap') -Force
$snip = [regex]::Replace($snip, '(?m)^bitmapFile=.*$', 'bitmapFile=' + $png.Name)
}
$ini = Join-Path $dst 'Brush2.ini'
if (-not (Test-Path $ini)) { New-Item -ItemType File -Path $ini | Out-Null }
$text = Get-Content $ini -Raw -Encoding UTF8
if ($null -eq $text) { $text = '' }
$max = 0
foreach ($m in [regex]::Matches($text, '(?m)^\[(\d+)\]')) { $n = [int]$m.Groups[1].Value; if ($n -gt $max) { $max = $n } }
$next = $max + 1
$snip = [regex]::Replace($snip, '^\[\d+\]', '[' + $next + ']')
Add-Content -Path $ini -Value $snip -Encoding UTF8
Write-Host ('installed section [' + $next + ']')
Write-Host 'restart MediBang Paint Pro'
`;
      const zipMod = isNode ? require('./zip.js') : root.BC.zip;
      const zipFiles = [
        { name: 'brush_bitmap/' + pngName, data: pngBytes },
        { name: 'Brush2.ini.snippet.txt', data: util.utf8Encode(section) },
        { name: '安装.bat', data: util.utf8Encode(installBat) },
        { name: 'install.ps1', data: util.utf8Encode(String.fromCharCode(0xfeff) + installPs1) },
        { name: '安装说明.txt', data: util.utf8Encode(readme) }
      ];
      /* 纹理 PNG 作为附加素材排在笔尖之后；.ini 段里不写未标定的 bs_texture / bs_textureid。 */
      const check = mediBangCheckList([brush], opts);
      if (check) zipFiles.push(check);
      if (tex) zipFiles.push({ name: 'brush_bitmap/' + base + '_texture.png', data: tex.bytes });
      const bytes = zipMod.write(zipFiles);
      return { bytes: bytes, name: pngName, section: section, count: 1,
        warnings };
    }

    /** 天生会画(GoPaint) 目前只支持导入 .abr 与原生 .gobrush；这里按 ABR 导出。 */
    /** Export the brush tip as a standalone PNG (material for apps without a brush-file import:
        MediBang Paint / Infinite Painter: create a custom brush from an image). */
    function makeTipPng(brush, opts) {
      opts = opts || {};
      const maxTip = Math.max(64, Math.min(2048, opts.maxTipSize || 2048));
      const options = {...opts,maxTipSize:maxTip};
      const adjusted = bruBitmap(brush,withExportSettings(brush,opts),options,true);
      const img = withTipRGBA(adjusted, options, {transform:true, maskOnly:true,
        keepFrame:!!adjusted.bruBitmapApproximation, dual:!opts.noDualBake && opts.kind !== 'tip'}).tip;
      return {
        bytes: png.encode(img.w, img.h, png.toMaskRgba(img.rgba)),
        w: img.w, h: img.h,
        ...(adjusted.bruBitmapApproximation ? {warnings:[bruBitmapWarning]} : {}),
        meta: { name: adjusted.name || 'brush', sizePx: adjusted.sizePx, spacingPct: adjusted.spacingPct, opacity: adjusted.opacity }
      };
    }

    /** 提取可读的笔刷参数（用于 PNG 导出时附带的参数说明） */
    function brushParamInfo(b) {
      const r = (v, d) => (v === undefined || v === null || (typeof v === 'number' && !isFinite(v))) ? d : v;
      const num = (v, d, digits) => {
        const x = r(v, d);
        return typeof x === 'number' ? Math.round(x * Math.pow(10, digits === undefined ? 2 : digits)) / Math.pow(10, digits === undefined ? 2 : digits) : x;
      };
      return {
        名称: b.name || '',
        笔尖尺寸: b.tip ? (b.tip.w + '×' + b.tip.h) : '',
        画笔尺寸: num(b.sizePx, ''),
        间距百分比: num(b.spacingPct, ''),
        角度: num(b.angle, 0, 0),
        圆度: num(b.roundness, 100, 0),
        硬度: b.hardness === undefined ? '' : num(b.hardness * 100, '', 0),
        不透明度百分比: num((b.opacity === undefined ? 1 : b.opacity) * 100, '', 0),
        流量百分比: b.flowPct === undefined ? '' : num(b.flowPct * 100, '', 0),
        最小直径百分比: b.minSizeRatio === undefined ? '' : num(b.minSizeRatio * 100, '', 0),
        最小不透明度百分比: b.minOpacityRatio === undefined ? '' : num(b.minOpacityRatio * 100, '', 0),
        大小随机百分比: num(b.sizeJitterPct, 0, 0),
        间距随机百分比: num(b.spacingJitterPct, 0, 0),
        流量随机百分比: num(b.flowJitterPct, 0, 0),
        角度随机: num(b.angleJitterDeg, 0, 0),
        散布: b.scatterOn ? '开' : '关',
        散布强度百分比: b.scatterOn ? num(b.scatterPct, 0, 0) : '',
        散布数量: b.scatterOn ? num(b.scatterCount, 1, 0) : '',
        /* 【第190轮】textureGray 命中内置库时会带 builtinTexture=ptN（BRU 的 f6 只有
           资源 id、没有像素）。信息面板必须把它和「源文件自带像素」区分开，否则用户
           以为导出的纹理是原笔刷自带的。用户素材优先，取不到 builtinTexture 就按原样
           只报「有」，绝不误标成内置库。 */
        纹理: (function () {
          const t = textureGray(b);
          if (t && t.builtinTexture) return '内置库 ' + t.builtinTexture + '（画世界自带，非源文件自带像素）';
          return b.hasTexture ? '有' : '无';
        })(),
        压感大小: (b.pressureSize === undefined ? b.pressure : b.pressureSize) ? '是' : '否',
        压感不透明度: b.pressureOpacity ? '是' : '否',
        来源格式: b.source || ''
      };
    }

    function brushParamText(brushList) {
      const TAB = String.fromCharCode(9); const NL = String.fromCharCode(10);
      const rows = brushList.map(function (b) { return brushParamInfo(b); });
      const keys = ['名称', '笔尖尺寸', '画笔尺寸', '间距百分比', '角度', '圆度', '硬度', '不透明度百分比', '流量百分比',
        '最小直径百分比', '最小不透明度百分比', '大小随机百分比', '间距随机百分比', '流量随机百分比', '角度随机',
        '散布', '散布强度百分比', '散布数量', '纹理', '压感大小', '压感不透明度', '来源格式'];
      const out = [];
      out.push('笔刷参数表（与同目录 PNG 笔尖一一对应）');
      out.push('========================================');
      out.push('说明：间距为画笔直径的百分比；角度/角度随机单位为度；随机/散布为百分比；空值表示该来源没有此参数。');
      out.push('');
      out.push(['序号'].concat(keys).join(TAB));
      rows.forEach(function (row, i) {
        out.push([i + 1].concat(keys.map(function (k) { return row[k] === '' || row[k] === undefined ? '-' : row[k]; })).join(TAB));
      });
      return out.join(NL);
    }

    function makeTipPngPack(brushList, opts) {
      opts = opts || {};
      const zipMod = isNode ? require('./zip.js') : root.BC.zip;
      const entries = [];
      const nextName = util.createExportNamer(120);
      let composite = false;
      brushList.forEach(function (b, i) {
        const made = makeTipPng(b, opts);
        if (made.warnings?.includes(bruBitmapWarning)) composite = true;
        const name = nextName(sanitizeName(b.name, i, true));
        entries.push({ name: name + '.png', data: made.bytes });
      });
      const lines = [
        '笔尖/素材 PNG 导出（v2.4）',
        '============================',
        '这些 PNG 是笔尖形状图（白底+透明度），可直接导入：',
        '  · MediBang Paint：素材/画笔 → 用图片新建自定义笔刷',
        '  · Infinite Painter：笔刷库 → 创建 → 以图片创建笔刷',
        'PNG保留笔尖素材分辨率（受最大边长限制），不等于画笔绘画直径。',
        '随附参数已应用整体尺寸倍数和间距覆盖；导入图片后请在目标软件手动设置尺寸、间距和压感。'
      ];
      if (composite) lines.push(bruBitmapWarning);
      entries.push({ name: '说明.txt', data: util.utf8Encode(lines.join('\n')) });
      const adjusted = brushList.map(function (b) { return withExportSettings(b, opts); });
      entries.push({ name: '笔刷参数.txt', data: util.utf8Encode(brushParamText(adjusted)) });
      entries.push({ name: '笔刷参数.json', data: util.utf8Encode(JSON.stringify(adjusted.map(function (b) {
        const info = brushParamInfo(b); const obj = {}; for (const k in info) obj[k] = info[k] === '' ? null : info[k]; return obj;
      }), null, 2)) });
      return { bytes: zipMod.write(entries), count: brushList.length,
        ...(composite ? {warnings:[bruBitmapWarning]} : {}) };
    }

    /** Brush list -> Krita resource bundle (.bundle) with GBR tips + presets. */
    // Krita 5.3.5, R876. At 32 px full Color Burn on dark paper can
    // remove the entire combined mask. Limit this approximation to sparse
    // dual tips (mean alpha <= 1%) and dark paper (average <= 1/3).
    function sparseBurnPaper(b, opts, baked, texture) {
      if (b.source !== 'gopaint' || b.textureBlendMode !== 'CBrn' || b.textureDepth !== 1 ||
          !b.hasTexture || !b.dualOn || !b.dualTip || opts?.noTextureBake ||
          opts?.dualBake === false || opts?.noDualBake || opts?.fidelity === false) return false;
      const gray = (texture || textureGray(b))?.gray;
      if (!gray?.length) return false;
      let sum = 0;
      for (let i = 0; i < gray.length; i++) sum += gray[i];
      if (sum > gray.length * 85) return false;
      const rgba = (baked || bakedTipFor({...b, angle:0, roundness:100}, opts, b))?.rgba;
      if (!rgba?.length) return false;
      let alpha = 0;
      for (let i = 3; i < rgba.length; i += 4) alpha += rgba[i];
      return alpha > 0 && alpha <= rgba.length / 4 * 2.55;
    }

    function makeKritaBundle(brushList, opts) {
      const sparseWarnings = [];
      let wideBurn = false;
      const list = (brushList || []).map(function (source) {
        let b = Object.assign({}, withExportSettings(krita.projectBruTransfer(source, opts), opts));
        b._kritaPattern = b.hasTexture && !(opts && opts.noTextureBake === true) ? textureGray(b) : null;
        if (!b.tip && isProceduralSquareTip(b)) {
          b.maskType = 'rect';
          if (hsjModel.isBlankSquareBundledShape(b) && b.hardness === undefined) b.hardness = 1;
        }
        const native = b._rawXml && (!opts || (opts.fidelity !== false && !opts.forceRebuild));
        b._kritaMask = krita.abrMask(b, opts, source);
        if (!native && b._kritaMask?.bristle)
          b.tip = synthTip({...b, angle:0, roundness:100}, 256, opts || {});
        if (!native && !b._kritaMask && b.dualOn && b.dualTip) {
          b.tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: 100 }), opts, source);
          if (b.tip.wideBurn) wideBurn = true;
          if (sparseBurnPaper(b, opts, b.tip, b._kritaPattern)) {
            b.textureBlendMode = 'Mltp';
            sparseWarnings.push((b.name || '未命名') + '：稀疏双笔的暗纹理由颜色加深改为正片叠底，避免小笔径不出墨，大笔径的颗粒对比会变化');
          }
        }
        // The pixel engine compresses Y before rotation via its Ratio
        // option. Keep the full mask and bake only the mirrors. Retained
        // Color Smudge presets use their original engine controls.
        if (b.tip && !native) {
          if (b.source !== 'krita' && (!opts || opts.fidelity !== false)) b = expandTinySquareTip(b, opts);
          const smudge = b.source === 'krita' && b.paintop === 'colorsmudge';
          b.tip = bakeTipTransform(tipToRGBA(b, { resolveOpaqueBru: true }),
            {...b, angle:0, roundness:smudge ? b.roundness : 100});
          if (smudge) b.roundness = 100;
          b.flipX = false; b.flipY = false;
        }
        return b;
      });
      const made = krita.writeBundle(list, opts || {});
      made.warnings = (made.warnings || []).concat(sparseWarnings, abrTransferWarnings(list, 'kbundle', opts));
      if (wideBurn) made.warnings.push(wideBurnWarning);
      return made;
    }

    /* 源有纹理引用却拿不到纹理像素（画世界内置材质 / Procreate 内置 Grain 等）时，
       SAI2 只会静默不写 brushtex。打包与「自动写入 SAI2 文件夹」两条路都要如实报告，
       否则桌面端用户完全看不到这条警告。 */
    function sai2TextureWarnings(list, opts) {
      if (opts && (opts.noTextureBake || opts.grainBake === false)) return [];
      return (list || []).filter(function (b) {
        return b && b.hasTexture && !b._sai2Texture && !b._sai2FlatTexture;
      }).map(function (b) {
        return (b.name || '未命名') + '：有纹理但缺纹理像素，未输出配套纹理 BMP（需在 SAI2 工具设置里手动选择纹理）';
      });
    }

    /* 大面积纯色笔尖不是真正的形状：Krita auto_brush、Procreate 空形状等来源会给出
       200x200 / 1000x1000 的全白占位图，直接写进 SAI2 就是一支实心方块笔刷。
       小尺寸实心笔尖（2px square 之类）本身合法，保持原样。 */
    function blankSai2Tip(tip) {
      if (!tip || !tip.rgba) return true;
      if (tip.w * tip.h < 64 * 64) return false;
      const first = tip.rgba[3];
      for (let i = 3; i < tip.rgba.length; i += 4) if (tip.rgba[i] !== first) return false;
      return true;
    }
    function flatSai2Texture(texture) {
      if (!texture || !texture.gray || !texture.gray.length) return false;
      const first = texture.gray[0];
      for (let i = 1; i < texture.gray.length; i++) if (texture.gray[i] !== first) return false;
      return true;
    }

    /* 两个 SAI2 出口（ZIP 包 / 桌面自动写入）共用同一套导出前预处理。 */
    function sai2ExportList(brushList, opts) {
      opts = opts || {};
      const warnings = [];
      const list = (brushList || []).map(function (source) {
        const settings = withExportSettings(source, opts);
        try {
          // SAI2 can keep the original brushtex for later editing. Use
          // zero strength initially, since the mask already contains it.
          const stamp=bruBitmap(source,settings,opts,true);
          const b=stamp.bruBitmapApproximation ? {...stamp,textureDepth:0} : stamp;
          const spiked = isKritaSpikedTip(b);
          const tipOptions=opts.kind === 'tip' ? {...opts,dualBake:false} : opts;
          let tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: spiked ? b.roundness : 100 }), tipOptions);
          let flatTex = false;
          let synthTipUsed = false;
          if (blankSai2Tip(tip) && !isProceduralShapedTip(b)) {
            tip = synthTip(Object.assign({}, b, { roundness: 100, angle: 0 }), 256, opts || {});
            synthTipUsed = true;
            warnings.push(ibispaint.substituteTipWarning(source, 'sai2') ||
              (b.name || '未命名') + '：源笔尖是空白占位图，已按硬度/圆度合成 SAI2 形状（原自动笔刷参数无法完整还原）');
          }
          /* SAI2 的 brushtex 是纹理素材原图，反相由工具参数 texinvf 决定（toolnrm 里会写）。
             这里若把 textureInverted 烘焙进 BMP，回读时解析器又会带着 texinvf=1 再烘焙一次，
             导出→导入→再导出就在「正/反」之间无限震荡；SAI2 里也会双重反相。 */
          const texSource = Object.assign({}, b, { textureInverted: false });
          let texture = !opts.noTextureBake && opts.grainBake !== false && b.hasTexture ? textureGray(texSource) : null;
          if (flatSai2Texture(texture)) {
            texture = null;
            flatTex = true;
            warnings.push((b.name || '未命名') + '：纹理是纯色图，已跳过 brushtex（纯色纹理在 SAI2 里不产生质感）');
          }
          const out = Object.assign({}, b, spiked ? { roundness: 100 } : null, { tip: { w: tip.w, h: tip.h, rgba: tip.rgba }, _sai2Texture: texture });
          /* 幂等：占位图这批笔刷的硬度是「合成出来」的，不是外格式原生字段。INI 写侧
             （sai2.js EdgeHardness）按 nativeSource+moved 判定，本就只对外格式来源省键，
             合成路径若也省掉，回读后该笔刷变成 SAI2 原生来源、第二轮会补写 EdgeHardness，
             于是 导出→导入→再导出 出不了逐字节收敛（第163轮定点用例 118 项）。 */
          if (synthTipUsed) out._sai2SynthTip = true;
          if (flatTex) out._sai2FlatTexture = true;
          if (b.bruBitmapApproximation && !warnings.includes(bruBitmapWarning)) warnings.push(bruBitmapWarning);
          return withFixedTipFlips(out);
        } catch (e) { return settings; }
      });
      return { list: list, warnings: warnings };
    }

    /** 桌面版「保存到 SAI2 笔刷文件夹」用：只算文件清单，不打包。
        返回 { files:[{rel, data}], count, warnings }，rel 形如 SAIv2/settings/scatter/x.bmp。 */
    function makeSai2Files(brushList, opts) {
      const prep = sai2ExportList(brushList, opts);
      const made = sai2.makeSai2Files(prep.list, opts || {});
      made.warnings = (made.warnings || []).concat(prep.warnings, sai2TextureWarnings(prep.list, opts));
      if (made.record) made.files = made.files.concat([{ rel: 'SAI2参数记录.txt', data: made.record }]);
      return made;
    }

    /** Brush list -> SAI2 scatter brush files (bmp + ini), zipped. */
    function makeSai2Pack(brushList, opts) {
      const prep = sai2ExportList(brushList, opts);
      const made = sai2.makeSai2Pack(prep.list, opts || {});
      made.warnings = (made.warnings || []).concat(prep.warnings, sai2TextureWarnings(prep.list, opts));
      return made;
    }

    return {
      nativeGimpTipFits, makeGbr, makeIbisPaintIpv, makeIbisPaintPack, makeGdyn, makeBs, makeMyb, makeGih, makeGihFiles,
      makePainter, makeIpcfg, withTipRGBA, withFixedTipFlips, makePrbr, makeMdp, makeMediBangIniPack,
      makeMediBangBrush, makeTipPng, brushParamInfo, brushParamText, makeTipPngPack, makeKritaBundle, sparseBurnPaper,
      makeSai2Files, makeSai2Pack
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportFormats: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
