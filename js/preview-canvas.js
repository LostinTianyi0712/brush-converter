/* BrushConv brush preview canvas renderer (browser + node) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';

  /* 纹理遮罩画布（无纹理返回 null） */
  const textureCache = new WeakMap();

  /**
   * @param {{ BC: any, document?: Document }} deps
   */
  function createPreviewCanvas(deps) {
    const BC = deps && deps.BC;
    const doc = (deps && deps.document) || (typeof document !== 'undefined' ? document : null);

    function tipToCanvas(brush, cv, opts) {
      if (!brush || !cv) return null;
      const tip = brush.tip || (BC && BC.convert && typeof BC.convert.synthTip === 'function'
        ? BC.convert.synthTip(Object.assign({}, brush, { angle: 0 }), 96) : null);
      if (!tip || !Number.isFinite(tip.w) || !Number.isFinite(tip.h) || tip.w <= 0 || tip.h <= 0) return null;
      const { rgba, w, h } = tip;
      const hasRgba = !!(rgba && rgba.length >= w * h * 4);
      const gray8 = !hasRgba && tip.data && BC && BC.util && typeof BC.util.tipGray8 === 'function'
        ? BC.util.tipGray8(tip) : null;
      if (!hasRgba && (!gray8 || gray8.length < w * h)) return null;
      /* 【第182轮】预览降采样：以前按原始尺寸建 canvas 并跑 w*h 次循环，
         一支 2048² 的笔尖就是 419 万次 + 16MB 像素；解析 53 支（黄土笔刷那种 brushset）
         等于 2.2 亿次循环、数百 MB 内存，主线程被占满，界面点两下就没响应。
         预览只需要 260×96 的画布，笔尖按 256 上限抽样即可，视觉上无差别。 */
      const coverage = BC && BC.procreate && typeof BC.procreate.bruCoverage === 'function'
        ? BC.procreate.bruCoverage(brush, tip) : null;
      const colorStamp = brush.source === 'gimp' && brush._rawGbrBpp === 4 && hasRgba;
      const MAXP = (opts && opts.maxPreviewPx) || 256;
      const scale = Math.max(1, Math.ceil(Math.max(w, h) / MAXP));
      const dw = Math.max(1, Math.floor(w / scale)), dh = Math.max(1, Math.floor(h / scale));
      cv.width = dw; cv.height = dh;
      const ctx = cv.getContext('2d');
      const img = ctx.createImageData(dw, dh);
      // paint dark on light background so shape is visible（最邻近抽样，保留 alpha 对比）
      for (let y = 0; y < dh; y++) {
        const sy = y * scale;
        for (let x = 0; x < dw; x++) {
          const si = ((sy * w) + (x * scale)) * 4 + 3;
          const di = (y * dw + x) * 4;
          img.data[di] = colorStamp ? rgba[si - 3] : 30;
          img.data[di + 1] = colorStamp ? rgba[si - 2] : 30;
          img.data[di + 2] = colorStamp ? rgba[si - 1] : 30;
          img.data[di + 3] = coverage ? coverage(si - 3) : hasRgba ? rgba[si] : gray8[si >> 2];
        }
      }
      ctx.putImageData(img, 0, 0);
      return cv;
    }

    function strokePreview(brush, cv) {
      const W = cv.width = 260, H = cv.height = 96;
      const ctx = cv.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, W, H);
      const tipCv = doc.createElement('canvas');
      if (!tipToCanvas(brush, tipCv, {})) return;
      // Scale only sampled stroke dabs. The material thumbnail keeps its
      // original canvas. Synthetic tips already have roundness baked in.
      const mask = brush.tip;
      const pc = brush.source === 'procreate' && (brush.tipSource === 'shape' || brush.tipSource === 'library');
      const sampled = mask && (pc || (brush.tipSource !== 'dTips-heightmap' &&
        ['abr','bru','gopaint','krita','csp','csp-decrypted','mtd'].includes(brush.source)));
      // Procreate fills a square before applying Shape roundness. Other
      // sampled canvases retain their ratio. The normalised angle already
      // contains the native orientation, so rotate exactly once below.
      const tipW = sampled ? (pc ? 1 : mask.previewWidth || mask.w) : tipCv.width || 1;
      const tipH = sampled ? (pc ? 1 : mask.previewHeight || mask.h) : tipCv.height || 1;
      const round = sampled && Number.isFinite(brush.roundness) && brush.roundness >= 0 && brush.roundness <= 100
        ? Math.max(.01, brush.roundness / 100) : 1;
      const sizePx = Math.max(4, Math.min(70, (brush.sizePx || 60) * 0.55));
      const spacing = Number.isFinite(brush.spacingPct)
        ? Math.max(0.02, Math.min(2, brush.spacingPct / 100)) : 0.1;
      const alpha = brush.opacity === undefined ? 1 : brush.opacity;
      const step = Math.max(1.5, sizePx * spacing);
      // 真实笔迹预览：按间距盖章，并模拟散布/大小随机/角度随机/压感（起笔细、中段粗、收笔细）
      const scatter = brush.scatterOn ? Math.max(0, Math.min(1, (brush.scatterPct || 0) / 100)) : 0;
      const count = brush.scatterOn ? Math.max(1, Math.min(12, brush.scatterCount || 1)) : 1;
      const sizeJit = Math.max(0, Math.min(1, (brush.sizeJitterPct || 0) / 100));
      // Adobe sample angles increase counterclockwise. Canvas and
      // Procreate use a downward-positive Y axis. Keep the thumbnail raw.
      const psSample = sampled && brush.source === 'abr' && brush.sourceFormat !== 'tpl';
      const fixedAngle = (brush.angle || 0) * (psSample ? -1 : 1);
      // ABR stores a percentage of one turn. Procreate imports already
      // contain degrees, including 270 and 360 on iPad direct imports.
      const angle = brush.angleJitterDeg || 0;
      const angleJit = psSample && (brush.dynamicsControlAngle === 0 || brush.dynamicsControlAngle === 6)
        ? Math.max(0, Math.min(100, angle)) * 3.6
        : Math.max(0, Math.min(pc ? 360 : 90, angle));
      const minSize = brush.minSizeRatio === undefined ? 1 : Math.max(0.1, Math.min(1, brush.minSizeRatio));
      const pressure = !!brush.pressureSize || !!brush.pressure;
      // 离屏层画笔迹；有纹理时用纹理做遮罩（近似真实颗粒）
      const layer = doc.createElement('canvas');
      layer.width = W; layer.height = H;
      const lctx = layer.getContext('2d');
      lctx.save();
      lctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      for (let x = 12; x < W - 12; x += step) {
        const t = (x - 12) / (W - 24);
        const y0 = H / 2 + Math.sin(t * Math.PI * 1.6) * 14;
        // 压感模拟：两端细中间粗
        const press = pressure ? (0.35 + 0.65 * Math.sin(t * Math.PI)) : 1;
        const diameter = Math.min(62, sizePx * (2.2 + 1.6 * (1 - minSize) * press));
        const baseScale = diameter / Math.max(tipW, tipH);
        for (let c = 0; c < count; c++) {
          const jitter = (Math.sin(x * 12.9898 + c * 78.233) * 43758.5453) % 1;
          const jitter2 = (Math.sin(x * 39.425 + c * 11.135) * 24634.6345) % 1;
          const jSize = 1 - sizeJit * Math.abs(jitter);
          // JavaScript's remainder is signed. Use the fractional part
          // for the angle so the random offset stays within both limits.
          const turn = jitter2 - Math.floor(jitter2);
          const ang = (fixedAngle + angleJit * (turn - 0.5) * 2) * Math.PI / 180;
          const sx = x + (scatter ? (jitter - 0.5) * sizePx * scatter * 1.4 : 0);
          const sy = y0 + (scatter ? (jitter2 - 0.5) * sizePx * scatter * 1.4 : 0);
          const w = tipW * baseScale * press * jSize;
          const h = tipH * baseScale * press * jSize * round;
          lctx.save();
          lctx.translate(sx, sy);
          if (ang) lctx.rotate(ang);
          lctx.drawImage(tipCv, -w / 2, -h / 2, w, h);
          lctx.restore();
        }
      }
      lctx.restore();
      const tex = textureCanvas(brush);
      if (tex) {
        lctx.globalCompositeOperation = 'destination-in';
        lctx.fillStyle = lctx.createPattern(tex, 'repeat');
        lctx.fillRect(0, 0, W, H);
        lctx.globalCompositeOperation = 'source-over';
      }
      ctx.drawImage(layer, 0, 0);
    }

    function textureCanvas(brush) {
      if (!brush || brush.hasTexture === false) return null;
      const pp = brush._patternPixels, g = brush._grainRgba;
      const invert = !!brush.textureInverted;
      const hsjTexRef = BC && BC.hsjTextures ? BC.hsjTextures : null;
      const cached = textureCache.get(brush);
      if (cached && cached.grainRgba === g && cached.patternPixels === pp &&
          cached.inverted === invert && cached.texAssetId === brush.texAssetId &&
          cached.hsjTexRef === hsjTexRef) {
        return cached.cv;
      }
      let w = 0, h = 0, get = null;
      /* 【第453轮（作者：Lead）】Procreate 的 Grain.png 把纹理信息放在 **RGB**、alpha 恒 255
         （实测「布鲁格子plus」2048² 颗粒：alpha min/max/mean = 255/255/255，R = 0..255 均值 75.6）。
         以前这里只取 alpha 通道 ⇒ 遮罩整片不透明 ⇒ destination-in 等于没遮 ⇒
         **所有 Procreate 源笔刷的预览都渲染成同一条没有颗粒的「默认笔刷」**（用户 2026-12-03 报的就是这个）。
         改成与烘焙同源的 convert.textureGray（RGB×alpha 的覆盖率），预览才和实际写出的纹理一致。 */
      // 只读取预览实际采样的像素，避免先生成整张灰度图。
      if (pp && pp.w > 0) {
        w = pp.w; h = pp.h;
        get = function (x, y) {
          const i = y * w + x, o = i * 3;
          const v = pp.mode === 3 ? Math.round((pp.data[o] + pp.data[o + 1] + pp.data[o + 2]) / 3) : pp.data[i];
          return invert ? 255 - v : v;
        };
      } else if (g && g.w > 0) {
        w = g.w; h = g.h;
        get = function (x, y) {
          const o = (y * w + x) * 4, a = g.rgba;
          const v = Math.round((a[o] + a[o + 1] + a[o + 2]) * a[o + 3] / 765);
          return invert ? 255 - v : v;
        };
      } else {
        const tg = BC.convert.textureGray(brush);
        if (!tg) return null;
        w = tg.w; h = tg.h;
        get = function (x, y) { return tg.gray[y * w + x]; };
      }
      const n = 128;
      const cv = doc.createElement('canvas');
      cv.width = n; cv.height = n;
      const c2 = cv.getContext('2d');
      const img = c2.createImageData(n, n);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) {
          const sx = Math.min(w - 1, Math.floor(x * w / n));
          const sy = Math.min(h - 1, Math.floor(y * h / n));
          const v = get(sx, sy);
          const o = (y * n + x) * 4;
          img.data[o] = 255; img.data[o + 1] = 255; img.data[o + 2] = 255; img.data[o + 3] = v;
        }
      }
      c2.putImageData(img, 0, 0);
      textureCache.set(brush, { cv, grainRgba: g, patternPixels: pp, inverted: invert, texAssetId: brush.texAssetId, hsjTexRef });
      return cv;
    }

    return { tipToCanvas, strokePreview, textureCanvas };
  }

  const api = { createPreviewCanvas };
  if (isNode) module.exports = api;
  else root.BCApp = Object.assign(root.BCApp || {}, { preview: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
