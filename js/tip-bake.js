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
    function bakeTipTransform(img, brush) {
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
      const outW = Math.max(w, Math.ceil(maxX * 2) + 3);
      const outH = Math.max(h, Math.ceil(maxY * 2) + 3);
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
      // crop to content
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
  
    function bakeDualTip(tip, brush, legacyBlend) {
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
      const out = new Uint8Array(w * h * 4);
      const blend = dualBlendCode(brush.dualBlendMode !== undefined ? brush.dualBlendMode : info.blend, brush.source, legacyBlend);
      const subB = brush.dualSubBrush;
      const mMax = brush._params && Number(brush._params.maxSize) || 0;
      const sMax = subB && subB._params && Number(subB._params.maxSize) || 0;
      const uneditedProcreateSub = brush.source === 'procreate' && mMax > 0 && sMax > 0 &&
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
      const ratio = useExplicitSmallerSubRatio
        ? (subB.sizePx / brush.sizePx)
        : (uneditedProcreateSub
          ? (sMax / mMax)
          : (info.diameter > 0 && brush.sizePx > 0 ? info.diameter / brush.sizePx : 1));
      // Convert logical diameter into main-image pixels, then into secondary-image
      // coordinates. Changing the secondary image resolution must not resize it.
      const scale = Math.max(w, h) * ratio / Math.max(d.w, d.h);
      /* 【第185轮】Procreate 的 dual brush angle 是「副笔每个 dab 的旋转」，
         不是整张副笔图的重采样旋转。烘焙成单 dab 图案时若整图旋转，多笔尖布局
         会被翻到对角——用户「喘气 1」实测：5 个气泡的描边环全部错位到对面。
         副笔 dab 自身的旋转已由 BRU 的笔尖角度字段表达，这里不应用。 */
      const ang = 0;
      const round = Math.max(0.05, Math.min(1, (info.roundness === undefined ? 100 : info.roundness) / 100));
      const flipX = !!info.flipX, flipY = !!info.flipY, invert = !!info.flip;
      const cx = w / 2, cy = h / 2;
      const dw = d.w, dh = d.h;
      const dRgba = d.rgba || null, dData = dGray || null;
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
      else if (blend === 'cbrn') blendFn = function (a1, a2) { return a2 < 1 ? Math.max(0, 1 - Math.min(1, (1 - a1) / (1 - a2))) : a1; };
      else if (blend === 'hmix') blendFn = function (a1, a2) { return (a1 + a2 >= 1) ? 1 : 0; };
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
          const a = blendFn(a1, a2);
          out[o + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
        }
      }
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
    function bakeTextureIntoRGBA(rgba, w, h, brush, strength, tone, alphaFloor) {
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
      const minDepth = floorInput > 0 ? Math.max(0, Math.min(1, floorInput)) : 0.15;
      const invScale = useScale ? 1 / scale : 1;
      /* 【第400轮（作者：Lead）】alphaFloor：烘焙至少要保留多少笔尖 alpha。
         先空扫一遍拿实际保留率 ratio，再按 s=(1-floor)/(1-ratio) 等比减弱衰减后写盘，
         使最终保留率精确落在 floor。floor=1（ABR / BRU / 非 Procreate 源）时跳过空扫、
         写盘分支与旧版逐字节相同（不引入 1-x 的浮点误差）。 */
      const __floor = Number.isFinite(alphaFloor) ? Math.max(0.05, Math.min(1, alphaFloor)) : 1;
      const cosR = useRot ? Math.cos(rotRad) : 1, sinR = useRot ? Math.sin(rotRad) : 0;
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

    return {
      bakeTipTransform,
      dualBlendCode,
      dualLayerStats256,
      tipAlphaStats,
      bakeDualTip,
      grainNoise,
      bakeTextureIntoRGBA,
      bakeGrainIntoRGBA
    };
  }

  const api = { create };
  if (typeof module !== "undefined" && module.exports && typeof process !== "undefined") module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { tipBake: api });
})(typeof globalThis !== "undefined" ? globalThis : this);
