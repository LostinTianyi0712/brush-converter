/* Conversion pipeline: detect -> parse -> normalize -> write .bru */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const nodePath = isNode ? require('path') : null;
  const util = isNode ? require('./util.js') : root.BC.util;
  const ir = isNode ? require('./ir.js') : root.BC.ir;
  const png = isNode ? require('./png.js') : root.BC.png;
  const hsjModel = isNode ? require('./model-hsjpro.js') : root.BC.modelHsjpro;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const abr = isNode ? require('./abr.js') : root.BC.abr;
  const tpl = isNode ? require('./tpl.js') : root.BC.tpl;
  const procreate = isNode ? require('./procreate.js') : root.BC.procreate;
  const plist = isNode ? require('./plist.js') : root.BC.plist;
  const bplist = isNode ? require('./bplist.js') : root.BC.bplist;
  const bru = isNode ? require('./bru.js') : root.BC.bru;
  /* 【第454轮（作者：Lead）】Procreate「尺寸滑块三个预设档」的唯一一份定义。
     为什么需要它：Procreate 组合笔刷的 Sub01 常带着**合并前没动过滑块**的残留尺寸
     （24% / 50% / 100%），那不是作者特意设的副笔尺寸，不能当成真实尺寸比去缩放。
     以前这个判定在 `buildBruDualPairBrushes` 与 `bakeDualTip` 里各写一份、各用一套变量名，
     改一处忘另一处就会让两条路径给出相反的结论 —— 收敛到这里，判据只有一处。
     容差 1.5% 吸收 archive 的浮点噪声（实测 0.2399999 这类）。 */
  /* 转发到 model-hsjpro.js 的唯一事实源，消除重复定义。 */
  function isProcreateUiPresetSize(v) {
    return hsjModel.isProcreateUiPresetSize(v);
  }
  const gimp = isNode ? require('./gimp.js') : root.BC.gimp;
  const mypaint = isNode ? require('./mypaint.js') : root.BC.mypaint;
  const krita = isNode ? require('./krita.js') : root.BC.krita;
  const genericBrush = isNode ? require('./genericbrush.js') : root.BC.genericBrush;
  const csp = isNode ? require('./csp.js') : root.BC.csp;
  const sutWrite = isNode ? require('./sutWrite.js') : root.BC.sutWrite;
  const cspMaterial = isNode ? require('./cspMaterial.js') : root.BC.cspMaterial;
  const sqlite = isNode ? require('./sqlite.js') : root.BC.sqlite;
  const udongmanTemplate = isNode ? require('./udongmanTemplate.js') : root.BC.udongmanTemplate;
  const medibang = isNode ? require('./medibang.js') : root.BC.medibang;
  const medibangIni = isNode ? require('./medibangIni.js') : root.BC.medibangIni;
  const sai2read = isNode ? require('./sai2read.js') : root.BC.sai2read;
  const sai2dat = isNode ? require('./sai2dat.js') : root.BC.sai2dat;
  const sai2settings = isNode ? require('./sai2settings.js') : root.BC.sai2settings;
  const painterlib = isNode ? require('./painterlib.js') : root.BC.painterlib;
  const gobrush = isNode ? require('./gobrush.js') : root.BC.gobrush;
  const gobrushWrite = isNode ? require('./gobrushWrite.js') : root.BC.gobrushWrite;
  const sai2 = isNode ? require('./sai2.js') : root.BC.sai2;
  const infpainter = isNode ? require('./infpainter.js') : root.BC.infpainter;
  const ibispaint = isNode ? require('./ibispaint.js') : root.BC.ibispaint;

  function pressureSizeOn(brush) {
    return brush.pressureSize === undefined ? !!brush.pressure : !!brush.pressureSize;
  }

  // PS has just one set of dynamics. Prefer the original pen tail when
  // present, but never replace a user's edits with saved touch/pen values.
  function abrPencilTail(brush) {
    const p = brush._params, base = brush._rawNormalized;
    if (brush.source !== 'procreate' || brush._bruExtra || !base || !p ||
        !['taperOn','taperStartLength','taperEndLength','taperSize','taperOpacity'].every(k => brush[k] === base[k]) ||
        !(p.pencilTaperEndLength > 0) || !(p.pencilTaperSize > 0 || p.pencilTaperOpacity > 0)) return;
    if (![p.pencilTaperSize,p.pencilTaperOpacity,p.pencilTaperStartLength,p.pencilTaperEndLength]
        .every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return;
    return {size:p.pencilTaperSize, opacity:p.pencilTaperOpacity, end:p.pencilTaperEndLength};
  }

  /* 锥度→PS渐隐（Fade）近似：ABR 没有锥度字段，用「渐隐」（控制码 1 + fStp 步数）
     模拟收笔时尺寸/不透明度衰减。ABR 每个笔尖属性只能挂一个控制源，
     笔压/倾斜已占用时不覆盖（优先保压感）。 */
  function abrTaperFade(brush) {
    if (!brush || !brush.taperOn) return { applied: false };
    // Procreate stores the strength even if the taper has no length.
    // Require explicit zeroes for both input devices. Older archives can
    // omit the lengths and a user may have edited the normalized values.
    const p = brush._params;
    if (brush.source === 'procreate' && !brush._bruExtra &&
        brush.taperStartLength === 0 && brush.taperEndLength === 0 &&
        p?.taperStartLength === 0 && p.taperEndLength === 0 &&
        p.pencilTaperStartLength === 0 && p.pencilTaperEndLength === 0)
      return { applied: false, zeroLength: true };
    const bruFullMinSizeNoop = brush.source === 'bru' && brush.minSizeRatio >= 0.999 && !brush.sizeJitterPct;
    const srcCtlSize = brush.dynamicsControlSize == null ? (pressureSizeOn(brush) && !bruFullMinSizeNoop ? 2 : (brush.tiltSizeDyn > 0 ? 3 : 0)) : brush.dynamicsControlSize;
    const srcCtlOpacity = brush.dynamicsControlOpacity == null ? (brush.pressureOpacity ? 2 : (brush.tiltOpacityDyn > 0 ? 3 : 0)) : brush.dynamicsControlOpacity;
    const pen = abrPencilTail(brush);
    const taperSize = pen ? pen.size : Math.max(0, Math.min(1, brush.taperSize === undefined ? 0.5 : brush.taperSize));
    const taperOpacity = pen ? pen.opacity : Math.max(0, Math.min(1, brush.taperOpacity === undefined ? 0.5 : brush.taperOpacity));
    const out = { applied: false };
    if (pen) out.pen = pen;
    if (!srcCtlSize && taperSize > 0.001) {
      out.sizeCtl = 1;
      out.sizeSteps = Math.round(24 + 96 * taperSize);
      out.applied = true;
    }
    if (!srcCtlOpacity && taperOpacity > 0.001) {
      out.opacityCtl = 1;
      out.opacitySteps = Math.round(24 + 96 * taperOpacity);
      out.applied = true;
    }
    return out;
  }

  function rawBrushUnchanged(brush, opts) {
    opts = opts || {};
    if (opts.fidelity === false || opts.forceRebuild || !brush._rawBrushState ||
        brush._rawBrushState !== util.brushFingerprint(brush)) return false;
    if ((opts.sizeScale !== undefined && opts.sizeScale !== 1) || opts.spacingOverride > 0 || opts.pressure !== undefined) return false;
    return !['scatter','grainMode','textureDepth','minSizeRatio','minOpacityRatio',
      'flowPct','pressureCurve','pressureCurves','prop18'].some(function (key) { return opts[key] !== undefined; });
  }

  // A scalar Variant patch cannot replace the linked material.layer.
  // Compare content, including in-place byte edits and geometry, not object
  // identity. Paper is stored outside the public brush fingerprint.
  function sutTipMatches(b) {
    return b._sutTipState === undefined || b._sutTipState === util.brushFingerprint({tip:b.tip});
  }
  function sutPaperMatches(b) {
    return b._sutPaperState === undefined ||
      b._sutPaperState === util.brushFingerprint({paper:b._patternPixels});
  }

  // A SUT can contain current/initial variants. Preserve its private material
  // only when every parsed variant is selected and unchanged, including after
  // a Worker structured clone. A subset must never reintroduce hidden brushes.
  function rawSutGroup(brush, list, opts) {
    const group = brush && brush._rawSutGroup;
    if (!group || !group.bytes || (opts && (opts.noTextureBake === true || /^(on|off)$/.test(opts.pressureMode)))) return null;
    const members = list.filter(function (b) { return b._rawSutGroup === group; });
    if (members.length !== group.count) return null;
    const indices = new Set();
    for (const b of members) {
      if (!rawBrushUnchanged(b, opts) || !sutPaperMatches(b)) return null;
      indices.add(b._rawSutIndex);
    }
    return indices.size === group.count ? group : null;
  }

  /* 原生 SUT 被修改后，优先在原文件上原位改写 Variant 参数：
     这样 material.layer（真实笔尖/纹理）、Effector 压感曲线、内置素材引用都不会被丢掉。
     只在完整选择同一 SUT 的全部变体、且没有要求强制重建/切换压感时才走这条路。 */
  function nativeSutMembers(brush, list) {
    const group = brush && brush._rawSutGroup;
    if (!group || !group.bytes) return null;
    const members = [];
    for (const b of list) {
      if (b && b._rawSutGroup === group) {
        if (!sutTipMatches(b) || !sutPaperMatches(b)) return null;
        members.push({ brush: b, index: b._rawSutIndex });
      }
    }
    if (!members.length || members.length !== group.count ||
        new Set(members.map(m => m.index)).size !== group.count) return null;
    return { group: group, members: members };
  }

  function attachNativeSutGroup(result, bytes, filename, options) {
    if (!result.brushes.length) return result;
    const first = result.brushes[0];
    let name = first.name;
    if (first._rawSutNodeIndex === undefined && result.brushes.length > 1)
      name = name.replace(/ #\d+$/, ''); // Only remove suffixes added by legacy Variant fallback.
    const group = {
      bytes: new Uint8Array(bytes), count: result.brushes.length,
      name: name || (filename || '').replace(/^.*[\\/]/,'').replace(/\.sut$/i,'') || 'brush',
      includeInitialVariants: !!options?.includeInitialVariants
    };
    const pixelHashes = new WeakMap();
    result.brushes.forEach(function (b, i) {
      b._rawSutGroup = group;
      b._rawSutIndex = i;
      b._rawBrushState = util.brushFingerprint(b, pixelHashes);
      b._sutTipState = util.brushFingerprint({tip:b.tip}, pixelHashes);
      b._sutPaperState = util.brushFingerprint({paper:b._patternPixels}, pixelHashes);
    });
    return result;
  }

  function sutVariantTable(bytes) {
    const db = sqlite.read(bytes);
    return sqlite.getTable(db, 'Variant');
  }

  function filterSutParams(params, columns, dropped) {
    const out = {};
    for (const k in params) {
      if (columns.indexOf(k) >= 0) out[k] = params[k];
      else if (dropped && dropped.indexOf(k) < 0 && !(k === 'UseDualBrush' && !params[k])) dropped.push(k);
    }
    return out;
  }

  /* ---------- 写入口数值卫生（崩溃防护） ----------
     源文件可能畸形、截断或来自别的转换器，解析后得到 NaN / Infinity / 负值 /
     荒谬上限（例如 1e9 px 直径）。这些值一旦编进目标文件，目标软件读到就会
     分配巨型缓冲或断言失败（PS 的 sampledBrush 直径、Procreate 的
     ValkyrieStitcher 断言等都是这个路径）。
     这里只在「明显非法」时改动，合法值原样透传；各格式自己的上限钳制不变，
     钳制过的字段会挂在 _guardNotes 上，由写出口汇总成警告，不静默吞掉。 */
  const MIN_TEXTURE_SCALE = 0.01;
  const GUARD_RULES = [
    // [字段, 默认值, 下限, 上限]
    ['sizePx', null, 0.1, 5000],          // null = 用笔尖尺寸兜底
    ['spacingPct', 25, 0, 1000],
    ['roundness', 100, 0, 100],
    ['opacity', 1, 0, 1],
    ['flowPct', 1, 0, 1],
    ['hardness', 1, 0, 1],
    ['minSizeRatio', 0, 0, 1],
    ['minOpacityRatio', 0, 0, 1],
    ['sizeJitterPct', 0, 0, 100],
    ['angleJitterDeg', 0, 0, 360],
    ['roundnessJitterPct', 0, 0, 100],
    ['countJitterPct', 0, 0, 100],
    ['opacityJitterPct', 0, 0, 100],
    ['scatterPct', 0, 0, 1000],
    ['scatterCount', 1, 0, 100],
    /* textureDepth 不在这里兜底：NaN 由烘焙路径自己回退（round107 用例
       「非有限纹理深度回退默认值而不清空笔尖」验证过），写成 0 反而会改变
       烘焙后的笔尖 alpha。 */
    /* 【第269轮】textureScale 上限 100 是给 PS/Procreate 那种「平铺缩放百分比」的，
       但天生会画的 textureScale 是**从 grainScale 反推**出来的（第206轮实测
       tile ≈ 0.576 × grainScale²，再除以纹理像素宽），原生笔刷里 116/180/214 都是合法值。
       钳它的后果不是「数字变一点」：sanitizeBrushNumbers 会返回克隆对象，指纹随之变化，
       `rawBrushUnchanged` 立刻失效 —— 整包透传被跳过，变成整份重建，330KB 原生载荷全丢。
       实测证据：20 支的 `书法练习_*.gobrushes` 未改参数导出时 25.9MB → 14.6MB。 */
    ['textureScale', 1, MIN_TEXTURE_SCALE, 100, function (brush) {
      // BRU 的 f24 用 float32，合法下限再读回时略小于 JS 的 0.01。
      if (brush.source === 'bru' && brush.textureScale === Math.fround(MIN_TEXTURE_SCALE)) return true;
      /* 只放过「天生会画派生出来的有限值」（grainScale 上限 100 → 反推上限约 720px/纹理宽）：
         NaN / 越界值仍然回到通用钳制，别把保护一起丢掉。 */
      return !!(brush && brush.source === 'gopaint' && brush.gopaintGrainScale !== undefined &&
        Number.isFinite(brush.textureScale) && brush.textureScale > 0 && brush.textureScale <= 1000);
    }],
    ['textureRotate', 0, -360, 360],
    ['smoothingStrength', 0, 0, 1],
    ['dualDiameter', 30, 0.1, 5000],
    ['dualScatterPct', 0, 0, 1000],
    ['dualScatterCount', 1, 0, 100],
    ['dualFlow', 1, 0, 1],
    ['dualHardness', 1, 0, 1],
    /* [R2] 补齐只在个别写端兜底、无警告的字段：NaN/Infinity → 字段默认值并进 _guardNotes，
       越界值按同一范围钳制（与各写端既有上限一致）。范围已核对：
       spacingJitterPct（BRU ÷100 后上限 10 → 1000%）；flowJitterPct（÷100 上限 1 → 100）；
       taperSize/taperOpacity（0–1）；grainDepthJitter（0–1）；wetEdgesAmount（0–1）；
       colorJitterHue（0–1）；antialiasLevel（0 表示未启用，1–3 为有效档）；renderCount（BRU 最小 1，无上限故取 1000 防误伤）。
       textureDepth / textureBrightness / textureContrast / taperStartLength / taperEndLength 不进本表：
       各格式中性值或刻度不同（BRU 亮度中性 51、锥度 0–8/0–1/CSP 20+），留给写端有限化或后续单独评估。 */
    ['spacingJitterPct', 0, 0, 1000],
    ['flowJitterPct', 0, 0, 100],
    ['taperSize', 1, 0, 1],
    ['taperOpacity', 1, 0, 1],
    ['grainDepthJitter', 0, 0, 1],
    ['wetEdgesAmount', 0, 0, 1],
    ['colorJitterHue', 0, 0, 1],
    ['antialiasLevel', 0, 0, 3],
    ['renderCount', 1, 1, 1000]
  ];
  const GUARD_DUAL_RULES = [
    ['diameter', 30, 0.1, 5000],
    ['scatterPct', 0, 0, 1000],
    ['count', 1, 0, 100],
    ['flow', 1, 0, 1],
    ['hardness', 1, 0, 1],
    ['spacing', 25, 0, 1000]
  ];

  function tipFallbackSize(brush) {
    const t = brush && brush.tip;
    const n = t && Math.max(Number(t.w) || 0, Number(t.h) || 0);
    return Number.isFinite(n) && n > 0 ? n : 40;
  }

  function guardValue(holder, key, def, min, max, notes, label) {
    const raw = holder[key];
    if (raw === undefined || raw === null) return null;
    const n = typeof raw === 'number' ? raw : Number(raw);
    /* AUDIT-20261111-05：NaN/Infinity 走兜底值后也必须再过一次上下限。sizePx 的兜底值取笔尖实际边长，
       本身没有上限——6000×1 的笔尖配 sizePx=NaN，以前直接把 6000 写进 ABR Dmtr，越过 5000px 防线。 */
    let v = Number.isFinite(n) ? n : Number(def);
    if (!Number.isFinite(v)) v = min;
    if (v < min) v = min;
    else if (v > max) v = max;
    if (v === n) return null;
    notes.push((label || key) + ' ' + (Number.isFinite(n) ? n : String(raw)) + '→' + v);
    return v;
  }

  function sanitizeBrushNumbers(brush, procreateExportOpts, abrDualHardness) {
    if (!brush || typeof brush !== 'object' || brush instanceof Uint8Array) return brush;
    const notes = [];
    const patch = {};
    const sizeDefault = tipFallbackSize(brush);
    for (const rule of GUARD_RULES) {
      /* rule[4]：可选跳过判据。原生来源自己定义取值范围的字段（如天生会画的
         textureScale 由 grainScale 反推）不能被通用上限钳——钳了会改指纹，
         进而让「未改动就透传」失效，整包被迫重建（见 GUARD_RULES 里那条注释）。 */
      if (typeof rule[4] === 'function' && rule[4](brush)) continue;
      if (rule[0] === 'textureScale' && procreateExportOpts &&
          procreate.keepsLegacyTextureScale(brush, procreateExportOpts, MIN_TEXTURE_SCALE)) continue;
      const def = rule[1] === null ? sizeDefault : rule[1];
      const v = guardValue(brush, rule[0], def, rule[2], rule[3], notes);
      if (v !== null) patch[rule[0]] = v;
    }
    // 角度不像尺寸那样有上限，但荒谬角度会让部分写端乘出 Infinity；
    // 只在超出 ±360 时归一化，避免改动合法的大角度。
    if (typeof brush.angle === 'number') {
      if (!Number.isFinite(brush.angle)) { patch.angle = 0; notes.push('angle ' + brush.angle + '→0'); }
      else if (brush.angle > 360 || brush.angle < -360) {
        const a = ((brush.angle % 360) + 360) % 360;
        patch.angle = a; notes.push('angle ' + brush.angle + '→' + a);
      }
    }
    let dualPatch = null;
    if (brush.dualBrush && typeof brush.dualBrush === 'object') {
      const dn = [];
      const dp = {};
      for (const rule of GUARD_DUAL_RULES) {
        // 原生 ABR 局部修改：无效输入不是把副笔硬度改到 0% 或 100% 的意图。
        if (rule[0] === 'hardness' && Number.isFinite(abrDualHardness) && abrDualHardness >= 0 && abrDualHardness <= 1) {
          const h = brush.dualBrush.hardness;
          if (!Number.isFinite(h) || h < 0 || h > 1) {
            dp.hardness = abrDualHardness;
            dn.push('dualBrush.hardness 无效，保留原值 ' + abrDualHardness);
            continue;
          }
        }
        const def = rule[1] === null ? sizeDefault : rule[1];
        const v = guardValue(brush.dualBrush, rule[0], def, rule[2], rule[3], dn, 'dualBrush.' + rule[0]);
        if (v !== null) dp[rule[0]] = v;
      }
      if (dn.length) { dualPatch = dp; notes.push(...dn); }
    }
    if (!notes.length) return brush;
    const out = Object.assign({}, brush, patch);
    if (dualPatch) out.dualBrush = Object.assign({}, brush.dualBrush, dualPatch);
    Object.defineProperty(out, '_guardNotes', { value: notes, enumerable: false, configurable: true });
    return out;
  }

  function collectGuardNotes(list) {
    const notes = [];
    const arr = Array.isArray(list) ? list : [list];
    for (const b of arr) {
      if (b && b._guardNotes) for (const n of b._guardNotes) if (notes.indexOf(n) < 0) notes.push(n);
    }
    return notes;
  }

  /* 【第186轮】sizeScale 的乘法发生在 GUARD 之后。
     GUARD（sanitizeBrushNumbers）在写出口包装层只消毒「入参 brush」，
     而 sizeScale 是在这里才乘上去的——sizeScale=1000 时 40px → 40000px，
     完全绕过 GUARD 的 5000 上限（实测 ABR 回读 Dmtr=40000、sizeScale=1e5 时 4e6，
     PS/Procreate 读到就是分配巨型缓冲或断言失败）。乘法之后必须再收一次。
     BRU 那条路径（makeBru 内 Math.min(3000)）本来就有上限，不受影响。 */
  const SCALED_SIZE_MAX = 5000;
  function clampScaledSize(v, def) {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return def;
    return Math.min(SCALED_SIZE_MAX, Math.max(0.1, n));
  }
  function withSizeAndSpacing(brush, opts) {    opts = opts || {};
    const b = Object.assign({}, brush);
    const pitch = gobrush.stampDistancePct(brush, opts);
    if (pitch !== undefined) b.spacingPct = pitch;
    if (Number.isFinite(opts.sizeScale) && opts.sizeScale > 0) {
      b.sizePx = clampScaledSize((brush.sizePx || 40) * opts.sizeScale, clampScaledSize(brush.sizePx, 40));
      /* 第201轮：记下钳制后实际生效的倍数。原生 XML 透传的写端（Krita .kpp）不用 sizePx、而是直接给 XML 里的
         diameter/scale 乘倍数，必须用这个值才不会绕过 5000px 上限（第189轮审查 P2-#12）。 */
      const unscaled = Number(brush.sizePx);
      if (Number.isFinite(unscaled) && unscaled > 0) b._sizeScaleApplied = b.sizePx / unscaled;
      if (brush.dualBrush && brush.dualBrush.diameter > 0) {
        b.dualBrush = Object.assign({}, brush.dualBrush, {diameter:clampScaledSize(brush.dualBrush.diameter * opts.sizeScale, clampScaledSize(brush.dualBrush.diameter, 30))});
      }
      if(brush.dualSubBrush && brush.dualSubBrush.sizePx>0)b.dualSubBrush=Object.assign({},brush.dualSubBrush,{sizePx:clampScaledSize(brush.dualSubBrush.sizePx*opts.sizeScale, clampScaledSize(brush.dualSubBrush.sizePx, 30))});
    }
    if (Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0) {
      b.spacingPct = opts.spacingOverride;
      if(brush.dualBrush)b.dualBrush=Object.assign({},b.dualBrush,{spacing:opts.spacingOverride});
      if (brush.dualSubBrush) b.dualSubBrush = {...b.dualSubBrush, spacingPct:opts.spacingOverride};
    }
    return b;
  }

  function angleControlAliases(brush) {
    // A CSP main-shape direction is attested for one linked material.
    // Explicit zeroes, a replacement bitmap and compound shapes take priority.
    const linked = (brush.source === 'csp' || brush.source === 'mtd') && brush._cspStroke?.lineShapeRgba;
    if (linked && brush.dynamicsControlAngle === 6 &&
        (brush.bruRotationMode === 0 || brush.tip?.rgba !== linked || brush.tipSource === 'grain' ||
         brush.flipX || brush.flipY || brush.flipXJitter || brush.flipYJitter ||
         brush.cspRibbon || brush.scatterOn || brush.angleJitterDeg > 0 || !sutTipMatches(brush))) {
      return {...brush, dynamicsControlAngle:0};
    }
    // Photoshop 2026 的 angleDynamics.bVTy=7 表示跟随笔迹方向。
    // 只补跨格式的朝向别名；原生 7 仍用于 ABR 原位修改和重建。
    if (brush.source === 'abr' && brush.dynamicsControlAngle === 7 && brush.bruRotationMode === undefined) {
      return {...brush, bruRotationMode:1};
    }
    if (brush.source === 'procreate') brush = ir.procreateDirectionAliases(brush);
    if (brush.source === 'ibispaint') {
      const wasFollowing = brush._ipvMeta?.trial?.followRotation;
      if ((wasFollowing && (brush.bruRotationMode === 0 || brush.dynamicsControlAngle === 0)) ||
          (wasFollowing !== false && brush.angleFollowStroke === false &&
            (brush.bruRotationMode === 1 || brush.dynamicsControlAngle === 6)))
        return {...brush, angleFollowStroke:false, bruRotationMode:0, dynamicsControlAngle:0};
    }
    if (brush.angleFollowStroke === true && brush.bruRotationMode === undefined && brush.dynamicsControlAngle === undefined) {
      return Object.assign({}, brush, { bruRotationMode: 1, dynamicsControlAngle: 6 });
    }
    return brush;
  }
  function flowCurveInfluence(brush, opts) {
    if (brush.source === 'bru' || brush._bruExtra || brush.bruPressureFlowInfluence !== undefined ||
        (opts && opts.pressure === false) || !hsjModel || !hsjModel.curveToInfluencePct) return undefined;
    const pixel = brush.source === 'krita' && brush._rawParsedFlags && brush._rawParsedFlags.pixelFlow;
    const flow = brush.kritaCurves && brush.kritaCurves.Flow;
    // Do not repurpose a cached opacity curve when Pixel Flow is independent.
    // The model returns a panel percentage; bru.js encodes pct / 100 - 1.
    if (pixel) return brush.pressureFlow && pixel.wash ? hsjModel.curveToInfluencePct(flow) : undefined;
    return hsjModel.curveToInfluencePct(
      (brush.procreatePressureCurves && brush.procreatePressureCurves.dynamicsPressureOpacityCurve) || flow);
  }

  function withExportSettings(brush, opts) {
    opts = opts || {};
    const b = withSizeAndSpacing(angleControlAliases(brush), opts);
    b.pressureSize = opts.pressure === undefined ? pressureSizeOn(brush) : !!opts.pressure;
    b.pressureOpacity = opts.pressure === false ? false : !!brush.pressureOpacity;
    if (opts.pressure === false && b.pressureFlow) b.pressureFlow = false;
    if (opts.pressure === false && b.pressureSmudge) b.pressureSmudge = false;
    b.pressure = b.pressureSize || b.pressureOpacity;
    // Krita 的纹理随机偏移是两轴独立布尔，目标（Procreate/BRU f30/GoPaint）只有一个总开关；
    // 仅两轴相同时映射，且不覆盖显式/Procreate 原生的 textureOffsetJitter 偏好。
    if (b.source === 'krita' && b.hasTexture && b._kritaTextureOffset && typeof b.textureOffsetJitter !== 'boolean' &&
        typeof b._kritaTextureOffset.x === 'boolean' && b._kritaTextureOffset.x === b._kritaTextureOffset.y) {
      b.textureOffsetJitter = b._kritaTextureOffset.x;
    }
    return b;
  }

  function resolveOpaqueBruRgba(w, h, rgba) {
    const n = w * h;
    if (procreate.opaqueLightShape(w, h, rgba)) {
      const out = new Uint8Array(n * 4);
      for (let i = 0; i < n; i++) {
        const o = i * 4;
        out[o] = 255; out[o + 1] = 255; out[o + 2] = 255;
        out[o + 3] = Math.round((rgba[o] + rgba[o + 1] + rgba[o + 2]) / 3);
      }
      return out;
    }
    return rgba;
  }

  function tipToRGBA(brush, opts) {
    const tip = brush.tip;
    if (!tip) return null;
    if (tip.rgba) {
      if (opts && opts.maskOnly && brush.source === 'bru') return procreate.bruMaskTip(brush, tip);
      const rgba = (opts && opts.resolveOpaqueBru && brush.source === 'bru')
        ? resolveOpaqueBruRgba(tip.w, tip.h, tip.rgba)
        : tip.rgba;
      return { w: tip.w, h: tip.h, rgba };
    }
    if (tip.data) {
      const w = tip.w, h = tip.h;
      const gray = util.tipGray8(tip);
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        const o = i * 4;
        rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = gray[i];
      }
      return { w, h, rgba };
    }
    return null;
  }

  /* 无自定义笔尖位图但源语义明确为方形/矩形笔尖（Procreate Blank、Krita rect、画世界无图 f41=1）。 */
  function isProceduralSquareTip(brush) {
    if (!brush) return false;
    return hsjModel.isBlankSquareBundledShape(brush) ||
      brush.maskType === 'rect' ||
      (brush.source === 'bru' && !!brush.bruSquareTip && !brush.tip);
  }

  /* Krita 多角星形自动笔尖（spikes=3..20 且非纯圆：rect 或 roundness < 100）。 */
  function isKritaSpikedTip(brush) {
    if (!brush || brush.tip) return false;
    const rawSpikes = Number(brush.maskSpikes !== undefined ? brush.maskSpikes : brush._rawKritaMaskSpikes);
    if (!(Number.isInteger(rawSpikes) && rawSpikes > 2 && rawSpikes <= 20)) return false;
    return brush.maskType === 'rect' || (Number.isFinite(brush.roundness) && brush.roundness < 99.5);
  }

  function isProceduralShapedTip(brush) {
    return isProceduralSquareTip(brush) || isKritaSpikedTip(brush);
  }

  /* Synthesize a round brush tip when the source brush has no bitmap tip */
  /* Synthesize a simple round brush tip when the source brush has no bitmap tip.
     Uses hardness (edge falloff) and roundness (ellipse) only — no style guessing. */
  function synthTip(brush, n, opts) {
    n = n || 256;
    // Procreate 内置「Brush-Preset-Blank.png」是全白满格正方形（识别逻辑收拢在 model-hsjpro.js）。
    if (hsjModel.isBlankSquareBundledShape(brush)) {
      const sq = new Uint8Array(n * n * 4);
      sq.fill(255);
      return { w: n, h: n, rgba: sq };
    }
    const hard = Math.max(0.05, Math.min(1, brush.hardness === undefined ? 0.75 : brush.hardness));
    const round = Math.max(0.05, Math.min(1, (brush.roundness === undefined ? 100 : brush.roundness) / 100));
    // Krita 过程笔刷（MaskGenerator type="rect"）与画世界原生无图方形笔触（f41=1）是矩形/方形，不是椭圆。
    const rect = brush.maskType === 'rect' || (brush.source === 'bru' && !!brush.bruSquareTip && !brush.tip);
    const rawSpikes = Number(brush.maskSpikes !== undefined ? brush.maskSpikes : brush._rawKritaMaskSpikes);
    const spikes = Number.isInteger(rawSpikes) && rawSpikes > 2 && rawSpikes <= 20 ? rawSpikes : 2;
    const spikePeriod = spikes > 2 ? (2 * Math.PI) / spikes : 0;
    const angle = ((brush.angle || 0) * Math.PI) / 180;
    // 硬边正方直接填满全格 255，避免边缘 d === 1 削掉外圈 1px 导致转画世界无法触发 f41=1 或缺角。
    if (rect && spikes === 2 && hard >= 0.99 && round >= 0.999 && Math.abs(angle) < 1e-6) {
      const sq = new Uint8Array(n * n * 4);
      sq.fill(255);
      return { w: n, h: n, rgba: sq };
    }
    const rgba = new Uint8Array(n * n * 4);
    const cx = (n - 1) / 2;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x - cx) / cx, dy = (y - cx) / cx;
        const rx = dx * cos + dy * sin;
        const ry = -dx * sin + dy * cos;
        let fx = rx, fy = ry;
        if (spikes > 2) {
          // Krita KisCircleMaskGenerator / KisRectangleMaskGenerator 极角扇区折叠公式
          const r = Math.hypot(rx, ry);
          const th = Math.atan2(ry, rx);
          const folded = ((th % spikePeriod) + spikePeriod * 1.5) % spikePeriod - spikePeriod * 0.5;
          fx = r * Math.cos(folded);
          fy = r * Math.sin(folded);
        }
        const d = rect ? Math.max(Math.abs(fx), Math.abs(fy / round))
          : Math.sqrt(fx * fx + (fy / round) * (fy / round));
        let a;
        if (d >= 1) a = 0;
        else if (d <= hard) a = 1;
        else {
          const t2 = (1 - d) / (1 - hard);
          a = t2 * t2 * (3 - 2 * t2);   // smoothstep，接近 PS 柔边圆的高斯衰减
        }
        const o = (y * n + x) * 4;
        rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255;
        rgba[o + 3] = Math.max(0, Math.min(255, Math.round(a * 255)));
      }
    }
    return { w: n, h: n, rgba: rgba };
  }

  /* Bilinear sample of RGBA image (returns 0 alpha outside) */
  function sampleBilinear(rgba, w, h, x, y) {
    if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return [0, 0, 0, 0];
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
    const fx = x - x0, fy = y - y0;
    const out = [0, 0, 0, 0];
    for (let c = 0; c < 4; c++) {
      const p00 = rgba[(y0 * w + x0) * 4 + c], p10 = rgba[(y0 * w + x1) * 4 + c];
      const p01 = rgba[(y1 * w + x0) * 4 + c], p11 = rgba[(y1 * w + x1) * 4 + c];
      out[c] = p00 * (1 - fx) * (1 - fy) + p10 * fx * (1 - fy) + p01 * (1 - fx) * fy + p11 * fx * fy;
    }
    return out;
  }


  /* 文件系统安全的基名。第189轮审查 P2-#22：保留设备名（含 CONIN$/CONOUT$/CLOCK$ 与
     COM¹/LPT² 上标变体）、尾随点空格、控制字符、双向隔离字符 U+2066-2069、以及
     preserveFileName 完全不限长（300 字符原样落盘）都要收口；截断必须按码点，别切代理对。
     具体规则在 util.fileBase，SAI2 那条独立路径共用同一份实现。 */
  function sanitizeName(name, index, preserveFileName) {
    // NFD（macOS 解压）先在 util 里归一化成 NFC，避免同名被当成两份
    return util.fileBase(name, {
      maxLen: preserveFileName ? 120 : 60,
      collapse: !preserveFileName,
      fallback: 'brush_' + String(index + 1).padStart(3, '0')
    });
  }

  // 原格式内部名称不是文件名。未改名的原生条目在重打包时保留标点和
  // 连续空格；用户改名、跨格式、重建及不可见控制字符仍走原有清洗。
  // 同一包里重名笔刷：Procreate 里会显示多支同名，用户无法区分，统一去重
  // （#48 WorkBuddy 第106轮：与 ABR/GoPaint 共用大小写折叠和长度上限；原生显示名独立于文件名）
  function packDisplayName(b, i, target, opts, next) {
    const name = b && b.name;
    if (b && b.source === target && opts.fidelity !== false && !opts.forceRebuild &&
        typeof name === 'string' && name.trim() && name.length <= 60 &&
        !/[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(name)) {
      const native = target === 'bru' ? opts.keepRawMeta !== false && b._rawMeta && b._rawState?.name === name :
        b._rawArchive && b._rawNormalized?.name === name && !brushsetFgBgDyn(opts);
      // 去重器会把 / 前的文字当作目录，不计入 60 字的编号预算。这里只是
      // 显示名，暂用上面已排除的控制字符占位，避免带 / 的重名超长。
      if (native) return next(name.replace(/\//g, '\x01')).replace(/\x01/g, '/');
    }
    return next(sanitizeName(name, i));
  }

  /**
   * Convert one parsed brush to a .bru file.
   * opts: { maxTipSize, sizeScale, spacingOverride, pressure }
   */
  function genUuid() {
    const hex = '0123456789abcdef';
    let out = '';
    const rnd = util.randomBytes ? util.randomBytes(16) : null;
    for (let i = 0; i < 16; i++) {
      const b = rnd ? rnd[i] : Math.floor(Math.random() * 256);
      if (i === 4 || i === 6 || i === 8 || i === 10) out += '-';
      out += hex[b >> 4] + hex[b & 15];
    }
    return out;
  }

  /* 【第366轮 Phase 2】画世界 f35/f33 映射归口至 core/model-hsjpro.js（底层量程/中性由 core/ir.js 定义）。 */
  function bruTexBrightness(brush) { return hsjModel.bruTexBrightness(brush); }
  function bruTexContrast(brush) { return hsjModel.bruTexContrast(brush); }

  function bruProcreateColor(brush) {
    const raw = brush.source === 'procreate' && brush._params;
    if (!raw) return null;
    const ratio = v => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
    };
    const inheritedSec = brush._pcLinkedSecondary ? ratio(brush._pcInheritedSecondaryColor) : 0;
    const pressure = {
      hue: ratio(raw.dynamicsPressureHue),
      saturation: ratio(raw.dynamicsPressureSaturation),
      brightness: ratio(raw.dynamicsPressureBrightness),
      secondary: Math.max(ratio(raw.dynamicsPressureSecondaryColor), inheritedSec)
    };
    if (brush.bruDualEnabled && brush.bruDualRefUuid && Number.isFinite(brush._pcSecondaryLimit)) {
      pressure.secondary = Math.min(pressure.secondary, brush._pcSecondaryLimit);
    }
    if (pressure.secondary <= 0.001) pressure.secondary = 0;
    if (!pressure.hue && !pressure.saturation && !pressure.brightness && !pressure.secondary) return null;
    // The shared brush model combines pressure and random color for older targets.
    // BRU has separate controls, so take the random values from the source archive.
    const before = brush._rawNormalized || {};
    const random = (key, ...nativeKeys) => Object.prototype.hasOwnProperty.call(before, key) && brush[key] !== before[key]
      ? brush[key] : Math.max(...nativeKeys.map(k => ratio(raw[k])));
    const hue = random('colorJitterHue', 'dynamicsJitterHue', 'dynamicsJitterStrokeHue');
    const saturation = random('colorJitterSat', 'dynamicsJitterSaturation', 'dynamicsJitterStrokeSaturation');
    // BRU stores one unsigned random lightness range. Preserve magnitude
    // alongside separate pressure channels, not Procreate's dark-only bias.
    const brightness = random('colorJitterVal', 'dynamicsJitterLightness', 'dynamicsJitterStrokeLightness',
      'dynamicsJitterDarkness', 'dynamicsJitterStrokeDarkness');
    const enabled = brush.colorDynamicsOn !== before.colorDynamicsOn && before.colorDynamicsOn !== undefined
      ? brush.colorDynamicsOn : !!(hue || saturation || brightness || brush.colorJitterFgBg ||
        (brush._bruExtra && brush._bruExtra.colorDynamicsOn === true));
    return { pressure, hue, saturation, brightness, enabled };
  }

  function bruSecondaryJitter(brush) {
    const scale = ir.canonicalSecondary;
    const raw = brush.source === 'procreate' && brush._params;
    if (!raw) {
      // Retain the legacy contract for brush models without a source archive.
      const v = Math.max(scale(brush.secondaryColorAmount), scale(brush.colorJitterFgBg));
      return brush.source === 'procreate' && brush.colorPerTip === false ? ir.secondaryToProcreate(v) : v;
    }
    const before = brush._rawNormalized;
    const override = before && Object.prototype.hasOwnProperty.call(before, 'colorJitterFgBg') &&
      brush.colorJitterFgBg !== before.colorJitterFgBg;
    const hasSourceJitter = Number.isFinite(raw.jitterSecondary) || Number.isFinite(raw.jitterStrokeSecondary);
    const stroke = scale(raw.jitterStrokeSecondary);
    // Round 341 calibration: stroke storage is power 2.2; stamp storage
    // keeps its established linear approximation. Ignore native slider noise
    // before exponentiation, or numerical residue can become visible colour.
    const random = override || !hasSourceJitter ? scale(brush.colorJitterFgBg)
      : Math.max(scale(raw.jitterSecondary), stroke > 0.001 ? ir.secondaryToProcreate(stroke) : 0);
    const tiltOrRoll = 0.5 * Math.max(scale(raw.dynamicsTiltSecondaryColor), scale(raw.dynamicsRollSecondaryColor));
    // The target has one random secondary slider. Compare the translated
    // strengths; the pressure channel is written separately as f114.
    return Math.max(random, tiltOrRoll);
  }

  /* 从笔尖 alpha 轮廓估算硬边程度：纯二值边（只有 0/255）≈1，
     大面积半透明过渡（柔边圆笔）会显著降低。用于源笔刷没有 hardness 字段时，
     不要一律按 1（硬边）写 BRU。 */
  function hardnessFromAlpha(rgba, w, h) {
    if (!rgba || !w || !h) return 0.8;
    let solid = 0, mid = 0;
    for (let i = 0; i < w * h; i++) {
      const a = rgba[i * 4 + 3];
      if (a < 8) continue;
      if (a >= 250) solid++; else mid++;
    }
    const total = solid + mid;
    if (!total) return 0.8;
    const frac = mid / total;
    // 过渡像素占比越大越软；0.9 系数 + 0.15 下限让柔边落在 0.3~0.8 这一档，硬边≈1
    return Math.max(0.20, Math.min(1, 1 - Math.min(1, frac * 0.6)));
  }

  /* 【第206轮 R204-02（作者：Claude）】笔尖是不是「普通硬边实心圆」。
     画世界内置网点笔刷（官方「小方块」450B）不带笔尖图，用 App 的程序化圆头 + 内置纹理 ptN；
     转到 Procreate 时我们按 synthTip 合成了 256² 硬边圆当 Shape。回转时认出这张圆，
     就能还原成和官方一样的「无笔尖图 + 纹理引用」结构，而不是 USESHAPE + 一张圆图。
     判据：正方形、凡有覆盖处 RGB 全白、alpha 与同尺寸 hardness=1 的 synthTip 逐像素差 ≤ 8 的比例 ≥ 99.5%。 */
  function isPlainHardDisc(rgba, w, h) {
    if (!rgba || !(w > 0) || w !== h || w < 16 || rgba.length !== w * h * 4) return false;
    const ref = synthTip({ hardness: 1, roundness: 100, angle: 0 }, w);
    let bad = 0;
    const n = w * h, limit = Math.floor(n * 0.005);
    for (let i = 0; i < n; i++) {
      const o = i * 4, a = rgba[o + 3];
      if (a > 8 && (rgba[o] < 248 || rgba[o + 1] < 248 || rgba[o + 2] < 248)) return false;
      if (Math.abs(a - ref.rgba[o + 3]) > 8 && ++bad > limit) return false;
    }
    return true;
  }

  // Detect a repeating, axis-aligned soft-dot lattice from the pixels, not the
  // brush name. Both axes need the same dominant period; require the positive
  // cross term that distinguishes isolated dots from stripes or a checkerboard.
  function regularDotGrain(tex) {
    const n = 64;
    if (!tex || tex.w < 32 || tex.h < 32 || Math.abs(tex.w / tex.h - 1) > 0.02) return null;
    const x = new Float64Array(n), y = new Float64Array(n), tile = new Float64Array(n * n);
    let sum = 0, square = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const v = tex.gray[Math.floor((j + 0.5) * tex.h / n) * tex.w + Math.floor((i + 0.5) * tex.w / n)];
      tile[j*n+i] = v; x[i] += v / n; y[j] += v / n; sum += v; square += v * v;
    }
    const mean = sum / (n*n), variance = square / (n*n) - mean*mean;
    if (variance < 36) return null;
    function peak(axis) {
      let best = { k:0, power:0 };
      for (let k = 1; k <= Math.min(12, Math.floor(Math.min(tex.w,tex.h)/8)); k++) {
        let c = 0, s = 0;
        for (let i = 0; i < n; i++) {
          const a = 2 * Math.PI * k * (i + 0.5) / n;
          c += (axis[i] - mean) * Math.cos(a); s += (axis[i] - mean) * Math.sin(a);
        }
        const power = 2 * (c*c + s*s) / (n*n*variance);
        if (power > best.power) best = { k, power, phase: Math.atan2(s,c) };
      }
      return best;
    }
    const px = peak(x), py = peak(y);
    if (px.k !== py.k || px.power < 0.25 || py.power < 0.25 || px.power + py.power < 0.72) return null;
    const cx = new Float64Array(n), cy = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = 2 * Math.PI * px.k * (i + 0.5) / n;
      cx[i] = Math.cos(a - px.phase); cy[i] = Math.cos(a - py.phase);
    }
    let mixed = 0;
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) mixed += (tile[j*n+i] - mean) * cx[i] * cy[j];
    if (Math.abs(mixed) * 4 / (n*n) < Math.sqrt(variance) * 0.09) return null;
    return { repeats:px.k };
  }

  const BRU_MAX_SIZE_PX = hsjModel.BRU_MAX_SIZE_PX;
  const BRU_AUTO_SPACING_PCT = ir.BRU_AUTO_SPACING_PCT;
  const BRU_MIN_SPACING_PCT = ir.BRU_MIN_SPACING_PCT;
  const proceduralPaperGrainPng = hsjModel.proceduralPaperGrainPng;
  const stretchLowStdGrainBytes = hsjModel.stretchLowStdGrainBytes;
  const isLargeBundledPaperBrush = hsjModel.isLargeBundledPaperBrush;
  function bruIndependentTexture(brush, opts) {
    if (brush.source === 'bru' || opts.noTextureBake === true || opts.bruTexMatch === 'off' ||
        (opts.bruTexAsset && opts.bruTexAsset !== 'off')) return null;
    if (!brush.hasTexture) {
      if (isLargeBundledPaperBrush(brush, opts)) {
        const rawBytes = proceduralPaperGrainPng();
        return { custom: true, scale: 0.55, plain: { w: 512, h: 512 }, rawBytes, grainLayer: true,
          uiDepthOverride: 0.78, neutralTone: true, noInvert: true };
      }
      return null;
    }
    /* 【第224轮】带 _nativeTexFromBru 的 brushset（本工具从带纹理的 BRU 导出的）
       转回 bru 时无条件还原独立纹理层。第206轮「非规则纹理必须烘焙」是为原生 ABR/
       Procreate 纹理定的（不规则纹理在 BRU 里平铺会显重复），而往返场景的源本来就是
       BRU 的独立纹理，还原它才是对的。原生档案没有这个标记，口径不变。 */
    const plainForNative = brush._nativeTexFromBru
      ? textureGray(brush.textureInverted ? Object.assign({}, brush, { textureInverted:false }) : brush)
      : null;
    if (brush._nativeTexFromBru) {
      if (!plainForNative) return null;
      /* 双笔守卫：内嵌副笔尖的双笔（还行型）必须烘焙——224 轮实测双笔 + 自定义纹理层不出墨。
         注意只看 dualOn&&dualTip：链接型双笔（迟早/扁头描边：dualOn 但副笔尖是跨包引用，
         brushset 里没有 Sub01）在 mid 上 dualOn=false，走保留分支——其 keepNativeId 形式
         与源文件同构（UUID+源原始字节 / ptN 内置引用），不触发 224 的形态。 */
      if (brush.dualOn && brush.dualTip && opts._bruStaticBridge !== true) return null;
      /* 【第232轮·field-matrix】源 f6 本来就是内置引用（ptN）且 Grain 像素来自内置库时，
         直接沿用源 f6：Grain.png 的重编码会破坏逐像素指纹（Good铅笔 pt33 实测 bake），
         但 ptN 的真值在 App 内置库里。安全阀：导出时记下纹理灰度 md5（_grainFromBuiltinFp），
         重建时校验——Grain 被改过（halftone 测试的 1 像素改动）指纹对不上就回烘焙。 */
      if (/^pt/i.test(String(brush.texAssetId || '')) && brush._grainFromBuiltin) {
        const fp = plainForNative.gray ? util.md5(new Uint8Array(plainForNative.gray)) : null;
        if (fp && fp === brush._grainFromBuiltinFp) return { id: brush.texAssetId };
        return null;
      }
      /* 先试内置纹理库：命中 ptN 就写 f6 引用——比自定义纹理省体积，也让官方 450B
         那种「无笔尖图 + f6=pt65」的原生布局能照抄（第206轮依赖这一点）。 */
      const libN = isNode ? require('./hsj-textures-lib.js') : (root.BC && root.BC.hsjTextureLib);
      const hitN = libN && libN.matchKnown(plainForNative.w, plainForNative.h, plainForNative.gray);
      if (hitN) return { id: hitN };
      /* 【第231轮·真机复验见 _probe/verify230/report.md】单笔 + 笔尖 PNG + 自定义纹理在
         3.4.5 正常出墨，且保留独立纹理层对齐真源 98%/97%（纹理层是乘法调制，烘焙+归零反而
         把出墨放大 ~2.2 倍）。keepNativeId 要求「源 id 是 UUID 且源纹理原始字节在手」——
         id 与像素 md5 必须自洽（bru.js parse 与 App 端同口径）。 */
      if (!brush._rawBruTexture || !/^[0-9a-f]{32}$/i.test(String(brush.texAssetId || ''))) return null;
      return { custom: true, keepNativeId: true, plain: plainForNative };
    }
    let dense = hsjModel.denseGrainKind(brush, opts);
    let prePlain = null;
    if (!dense && brush.source === 'procreate' && !brush.grainFromLibrary && !brush.textureInverted &&
        brush.hasTexture && brush._rawGrain?.length && brush.grainBlendMode === 1 &&
        brush._params?.textureApplication === 0 &&
        (brush.textureDepth >= 0.9 || (brush.textureDepth >= 0.7 && brush.scatterCount > 1))) {
      prePlain = textureGray(brush);
      if (prePlain && prePlain.w >= 64 && prePlain.h >= 64) {
        const darkMean = hsjModel.textureMeanOfPlain(prePlain) < 100;
        const highContrast = brush.textureDepth >= 0.9 && hsjModel.grainStd(prePlain) >= 100;
        if (darkMean || highContrast) {
          dense = hsjModel.denseGrainKind(brush, Object.assign({}, opts, {
            _plainDarkMean: darkMean, _plainHighContrast: highContrast
          }));
        }
      }
    }
    const sprayRandomSpin = dense === 'spray' && brush.scatterOn && brush.scatterCount > 1 &&
      (brush.angleJitterDeg || 0) >= 180;
    if (dense && (dense !== 'spray' || sprayRandomSpin || Math.abs(brush.textureRotation || 0) <= 0.05)) {
      const plain = prePlain || textureGray(brush.textureInverted ? { ...brush, textureInverted:false } : brush);
      const minW = dense === 'moving' && !brush.grainFromLibrary && plain &&
        (hsjModel.textureMeanOfPlain(plain) < 100 || hsjModel.grainStd(plain) >= 100) ? 64 : 128;
      if (plain && plain.w >= minW && plain.h >= minW && grainHasPattern(plain)) {
        const fixed = dense === 'spray';
        // 第342/366轮：固定纸纹的画布周期为源图宽 × 比例 / √2，画世界则为图宽 × f24。
        // 精简图库只保留最长边 512 px，无法按缩略图倒推原宽。保留它及散布喷纹的旧标定。
        const fullPaper = fixed && !brush.scatterOn && !(brush.scatterCount > 1) &&
          brush._params.textureApplication === 1 && brush._params.textureScale > 0 &&
          !brush._patternPixels && !brush.textureRotation && !brush.grainRotationFollow &&
          (brush.grainFromLibrary ? Math.max(plain.w, plain.h) > 512 : brush._rawGrain?.length);
        const period = fixed ? (plain.w >= 1024 ? 900 : 256)
          : Math.min(BRU_MAX_SIZE_PX, brush.sizePx * (opts.sizeScale || 1));
        let scale = fullPaper ? Math.max(0.01, Math.min(20, brush.textureScale / Math.SQRT2))
          : period * brush.textureScale / plain.w;
        // 关闭缩放跟随的滚动纸纹转为静态时，用笔径与画布参考周期的几何平均，兼顾小笔径与纹理尺度。
        if (dense === 'moving' && brush._params.textureZoom === 0 && !brush.grainRotationFollow &&
            brush.grainFromLibrary && brush.textureScale > 1) scale = Math.sqrt(period * 256) * brush.textureScale / plain.w;
        let cells;
        if (dense === 'mist' && scale >= 0.01 && scale <= 20) {
          // 高散布逐印重叠时衰减纹理对比，独立层保留颗粒，避免烘进笔尖重复盖印。
          return { custom:true, plain, scale, grainLayer:true, dense, uiDepthOverride:brush.textureDepth / Math.SQRT2 };
        }
        if (dense === 'screen') {
          // 纹理缩放在源端为零但仍有图案，按笔径 5% 近似细网纹。
          cells = Math.min(16, Math.floor(Math.min(plain.w, plain.h) / 32));
          scale = Math.max(0.01, period * 0.05 * cells / plain.w);
        }
        if (dense === 'moving' && brush.grainFromLibrary && brush.textureScale < 0.5 &&
            brush.grainDepthJitter > 0 && !brush.grainRotationFollow) {
          // 滚动与固定之间的细纹，展开为多个相位，按原笔的缩放跟随量估计间距。
          const zoom = Math.max(0, Math.min(1, brush._params.textureZoom ?? 1));
          cells = 8;
          scale = cells * (period * zoom + 256 * (1 - zoom)) * brush.textureScale / plain.w;
        }
        if (dense === 'moving' && brush.grainRotationFollow) {
          // 随向滚动转为固定纹理时，大纹理容易留下整块的方向性条带。用多段相位近似。
          cells = 4;
          scale = Math.max(0.01, scale);
        }
        if (dense === 'fine') {
          // 在笔径跟随和固定画布参考周期之间插值。缩放下限作用在整张图，而非单个颗粒。
          const zoom = Math.max(0, Math.min(1, brush._params.textureZoom ?? 1));
          // 通用参数保护会先将零缩放抬到 1%。未手动编辑时从源记录识别零档。
          const zeroScale = brush._params.textureScale === 0 && brush.textureScale <= 0.01 &&
            brush._rawNormalized?.textureScale === 0;
          const effScale = !zeroScale && brush.textureScale > 0 ? brush.textureScale : 0.05;
          const pitch = (period * zoom + 256 * (1 - zoom)) * effScale;
          // 多印叠加的高反差纹理易因缩小而损失细线。保留更多原图像素，周期仍按 pitch 换算。
          const maxCells = brush.scatterOn && brush.scatterCount > 1 && brush.textureContrast >= 50 ? 8 : 32;
          cells = Math.min(maxCells, Math.floor(Math.min(plain.w, plain.h) / 32));
          scale = Math.max(0.01, pitch * cells / plain.w);
        }
        if (scale >= 0.01 && scale <= 20) {
          // 滚动改为固定纹理后，未做多相位展开的细纹更容易出现明显重复；
          // 已按多相位重排的油画干刷保留完整颗粒对比度，避免发糊变灰。
          const soften = !fixed && !cells && brush.grainFromLibrary && brush.textureScale < 0.5;
          const mean = soften ? hsjModel.textureMeanOfPlain(plain) / 255 : 1;
          const attenuation = soften ? 0.3 + 0.5 * Math.min(1, Math.max(0, brush.grainDepthJitter || 0)) : 0;
          const opacityRatio = 1 - attenuation * (1 - mean);
          // 逐印模式仅处理有原图的移动单笔。保留原生桥接、固定纸纹及双笔的原有路径。
          const canFollow = (opts.bruMoving === 'tip' || opts.bruMoving === 'split') && (dense === 'moving' || dense === 'fine') &&
            brush.source === 'procreate' && !brush._bruExtra && !brush._nativeTexFromBru &&
            !brush.dualOn && !brush.bruDualRefUuid && !brush._pcLinkedSecondary && !brush.dualSubBrush &&
            !brush.textureInverted && !brush._keepTipRgb && !brush.bruProceduralTip && brush.tip?.rgba &&
            brush.bruTexturePerTip === undefined && brush._params?.textureApplication === 0 &&
            (brush.textureMovement ?? brush._params.textureMovement) > 0;
          if (canFollow && opts.bruMoving === 'tip') {
            // 满墨油画仅靠降单印灰度仍会叠平，留出间隔并在整笔端限墨。手调间距优先。
            const oil = dense === 'moving' && cells && brush.grainFromLibrary && !brush.grainRotationFollow &&
              brush.textureDepth >= 0.99 && brush.tip.rgba.some((a, i) => i % 4 === 3 && a < 255);
            const step = opts.spacingOverride > 0 ? opts.spacingOverride : Math.max(oil ? 6 : 4, brush.spacingPct || 0);
            return { custom:true, plain, scale, grainLayer:true, dense, cells, perDab:true, step, oil,
              neutralTone:true, uiDepthOverride:1 };
          }
          return { custom:true, plain, scale, grainLayer:true, dense, cells, opacityRatio, split:canFollow,
            uiDepthOverride:(1 - attenuation) * brush.textureDepth / opacityRatio };
        }
      }
    }
    // A BRU texture reference carries no rotation. Preserve rotated grain by baking.
    if (brush.source === 'procreate' && (brush.grainRotationFollow || Math.abs(Number(brush.textureRotation) || 0) > 1e-4)) return null;
    const plain = textureGray(brush.textureInverted ? Object.assign({}, brush, { textureInverted:false }) : brush);
    if (!plain) return null;
    const lib = isNode ? require('./hsj-textures-lib.js') : (root.BC && root.BC.hsjTextureLib);
    const hit = lib && lib.matchKnown(plain.w, plain.h, plain.gray);
    if (hit) return { id:hit };
    // 第625、366轮：PS 图案和画世界纹理周期均为原图宽 × 缩放。
    // 密集落印烘焙后会填平纹理。按 TxtC 保留逐印或画布采样。
    // 第876轮 D000–004、E000：逐笔尖反相在 50%～100% 深度均无墨。
    // 将反相应用到独立灰度图一次，固定纸纹仍使用原图和原生开关。
    // 加深族用正片叠底近似。逐印颜色加深受笔尖覆盖率影响大，仍走原烘焙路径。
    if (brush.source === 'abr' && hsjModel.abrGrainLayer(brush, opts)) {
      const noInvert = brush.abrTextureCoverage && !!brush.textureInverted;
      if (noInvert) {
        for (let i = 0; i < plain.gray.length; i++) plain.gray[i] = 255 - plain.gray[i];
      }
      return { custom:true, plain, noInvert, scale:brush.textureScale, grainLayer:true, abrPerTip:brush.abrTextureCoverage,
        uiDepthOverride:brush.textureDepth, neutralTone:true };
    }
    // GoPaint has a 13-entry grain menu, independent of canvas blend.
    // Retain the real image and its polarity once. BRU per-dab sampling
    // approximates movement but cannot follow grain rotation or zoom.
    if (brush.source === 'gopaint' && !brush.dualOn && !brush._bruExtra &&
        !brush.gopaintGrainRotation && !brush.grainRotationFollow &&
        !opts.forceRebuild && opts.fidelity !== false && opts.referenceFrame !== 'legacy' &&
        brush.textureDepth > 0 && ir.bruGrainCode(brush) !== undefined &&
        brush.textureScale >= .01 && brush.textureScale <= 20 &&
        plain.gray.some(v => v !== plain.gray[0])) {
      // R874. HSJ Pro produced no ink with per-tip Dodge/Subtract at
      // 55, 85, 99 and 100%. Canvas sampling retained both f84 and depth.
      const mode = ir.bruGrainCode(brush);
      const perTip = brush.gopaintProps?.grainMode !== 1 && mode !== 5 && mode !== 9;
      return {custom:true, plain, scale:brush.textureScale, grainLayer:true,
        abrPerTip:perTip, uiDepthOverride:brush.textureDepth};
    }
    if (brush.source !== 'procreate') return null;
    // 【第366轮 Phase 2】纹理缩放换算归口至 core/model-hsjpro.js（实测 tile_px = tex_w × f24）。
    const isTexturized = !!(brush._params && Number(brush._params.textureApplication) === 1);
    const isHiRes = plain.w >= 1024 && !!brush._params && !brush._bruExtra;
    const scale = hsjModel.computeTextureScale(brush, plain.w, opts);
    if (!(scale >= 0.01 && scale <= 20)) return null;
    // Procreate measures the diagonal, BRU f24 the side. Retain the
    // existing wash calibration for edited, moving or replacement paper.
    const fixed = fixedGrainScale(brush);
    const measured = opts?.referenceFrame !== 'legacy' && opts?.textureScale === undefined &&
      !opts?.forceRebuild && opts?.grainMode !== 'tip' && fixed >= .01 && fixed <= 20 &&
      brush._params.textureScale === brush.textureScale && brush._grainRgba.w === plain.w &&
      brush._rawGrainState === util.brushFingerprint({tip:brush._grainRgba});
    const raster = measured && !brush.shapeFromLibrary && brush._rawShape?.length &&
      !brush.shapeInverted && brush.roundness === 100 &&
      brush._rawTipState === util.brushFingerprint({tip:brush.tip});
    if (hsjModel.fixedGrainMask(brush, plain, opts, raster)) {
      const paperScale = measured ? fixed :
        isHiRes && brush._params.textureZoom === 0 && brush._params.textureMovement === 0
          ? Math.min(20, 900 * brush.textureScale / plain.w) : scale;
      return { custom:true, scale:paperScale, plain, grainLayer:true, fixedPaperFill:true,
        uiDepthOverride:brush.textureDepth, neutralTone:true };
    }
    if (brush.textureDepth >= 0.8 && regularDotGrain(plain)) return { custom:true, scale, plain };
    /* 【第399轮（作者：Lead）】第388轮给 texApp=1 的小笔径（sizePx>=16、非双笔）放宽到 0.05：
       2048² 纸纹在 size=21 时 f24≈0.08，按老的 0.1 门槛会被判「不走独立层」而退烘焙。
       门槛改由 model-hsjpro.grainLayerMinScale 决定（普通 0.1 / 纹理化小笔径 0.05），
       GRAIN_LAYER_MIN_SCALE=0.1 的契约本身不破。 */
    if (scale >= (hsjModel.grainLayerMinScale ? hsjModel.grainLayerMinScale(brush) : GRAIN_LAYER_MIN_SCALE) &&
        grainLayerCandidate(brush, opts) && grainHasPattern(plain)) {
      // On Procreate 5.4.15 these fixed fabrics measure about 0.707 canvas px
      // per Grain pixel per scale unit. On multiply paper, changing pitch alone
      // moved the sampled wash from gray 133 to 181, so keep its calibrated scale.
      const blend = Number(brush.grainBlendMode);
      const nativeCanvasGrain = isTexturized && (blend === 8 || blend === 10) && brush._rawGrain && brush._rawGrain.length &&
        !brush._patternPixels && brush._params.textureScale > 0 && Number.isFinite(brush.textureScale) && brush.textureScale > 0;
      const layerScale = nativeCanvasGrain ? Math.max(0.01, Math.min(20, brush.textureScale / Math.SQRT2)) : scale;
      if (isTexturized && blend === 10 && grainStd(plain) < 22) {
        return { custom: true, scale: layerScale, plain, rawBytes: stretchLowStdGrainBytes(plain), grainLayer: true,
          uiDepthOverride: 0.85, neutralTone: true, contrastOverride: 20 };
      }
      // 同一层已恢复深度时，不能再套用浅层的暗纹亮度与不透明度修正。
      // 覆盖率 alpha * (1 - depth + depth * gray)。深度衰减后再降 alpha
      // 只能还原平均灰度，会压缩明暗范围。满深度硬圆铺纸直接保留源深度。
      if (hsjModel.isFixedPaperFill(brush, plain)) {
        return { custom:true, scale:layerScale, plain, grainLayer:true, fixedPaperFill:true,
          uiDepthOverride:brush.textureDepth, neutralTone:true };
      }
      return { custom:true, scale:layerScale, plain, grainLayer:true };
    }
    if (isLargeBundledPaperBrush(brush, opts) && grainHasPattern(plain)) {
      return { custom: true, scale: 0.54, plain, grainLayer: true, uiDepthOverride: 0.75, neutralTone: true };
    }
    /* 【第432轮（作者：Lead）】「颗粒本身就是图案」的 Procreate 笔刷（网点/格子：textureApplication=1、
       深度 100%、颗粒是高对比的周期性网格）必须写成**固定画布的独立纹理层**。
       旧的 `grainLayerCandidate` 把「深度 ≥ 1 且 grainBlend 不在 {1,8,10}」这类直接判否
       （默认它们在 15% 以内的点距下烘焙就够像）；但网点族的点距是 22.5%，而且 2048² 网格被压进
       几十像素的笔尖时会被**平均成一片实心** —— 真机实测：`网点(1).brushset` 画出来是一条
       14px 实心线（自相关峰 0.205；正常格子笔 0.92）。判据用「高对比 + 有图案」卡住纸纹/织物
       （它们 std 低），只放行网格/网点这种硬图案。 */
    const appModeNow = brush._params ? Number(brush._params.textureApplication) : 0;
    const highContrastPattern = grainHasPattern(plain) && grainStd(plain) >= 40;
    /* 只在「点距本来就超过烘焙上限」时才接管：那一档旧判据靠「烘进笔尖」已经完全救不回来
       （网点族 22.5% 点距、2048² 网格压进 46px 笔尖 → 平均成实心）。
       点距 ≤15% 的那一档保持第293轮真机结论不动（鱼鱼鱼那 7 支改成纹理层反而更差，已回退）。 */
    const spacingNow = Number(brush.spacingPct);
    const beyondBakeSpacing = spacingNow > GRAIN_LAYER_MAX_SPACING;
    if (brush.source === 'procreate' && !brush._bruExtra && appModeNow === 1 && beyondBakeSpacing &&
        Number(brush.textureDepth) >= GRAIN_LAYER_MIN_DEPTH && highContrastPattern &&
        opts.bruGrainLayer !== 'off' && opts.fidelity !== false &&
        scale >= (hsjModel.grainLayerMinScale ? hsjModel.grainLayerMinScale(brush) : GRAIN_LAYER_MIN_SCALE)) {
      const dotScale = hsjModel.staggeredDotScale(brush, plain);
      if (dotScale) return { custom: true, scale: dotScale, plain, grainLayer: true, staggeredDots: true };
      return { custom: true, scale, plain, grainLayer: true };
    }
    // 【第356轮】原生 Procreate 双笔主笔为 Moving(app=0) 非正片叠底、而 Sub01 携带画布锁定 Texturized(app=1) 颗粒
    // （如 #24 辉石岩 3.19MB 岩石裂纹）时，提升副笔 app=1 颗粒为画世界独立纹理层，避免双笔散布烘焙糊成纯色云。
    const sub = brush.dualSubBrush;
    // A linked secondary already renders its paper on its own BRU record.
    if (isHiRes && !isTexturized && !brush.bruDualRefUuid && sub && sub._params && Number(sub._params.textureApplication) === 1 &&
        sub._rawGrain && sub._rawGrain.length && Number(sub.textureDepth) >= GRAIN_LAYER_MIN_DEPTH &&
        Number(sub.textureDepth) < GRAIN_LAYER_MAX_SRC_DEPTH && (brush.sizePx || 0) >= 80 &&
        opts.bruGrainLayer !== 'off' && opts.fidelity !== false && !opts.noTextureBake &&
        !(opts.bruTexAsset && opts.bruTexAsset !== 'off')) {
      const spSub = Number(brush.spacingPct);
      const spGate = (brush._params && Number.isFinite(Number(brush._params.plotSpacing))) ? spSub / Math.SQRT2 : spSub;
      if (spGate > 0 && spGate <= GRAIN_LAYER_MAX_SPACING) {
        const subPlain = textureGray(sub.textureInverted ? Object.assign({}, sub, { textureInverted: false }) : sub);
        if (subPlain && subPlain.w >= 1024 && grainHasPattern(subPlain)) {
          /* 【第420轮（作者：Antigravity）】与 L1387 主笔固定画布颗粒（grainBlend 8/10）保持同一 Procreate 5.4.15 实测物理尺度
             textureScale / √2（#24 辉石岩 1.981/√2 = 1.401，修正旧式 450*scale/2048 = 0.435 缩窄 3.2 倍的问题）。 */
          const subBlend = Number(sub.grainBlendMode);
          const subScale = (subBlend === 8 || subBlend === 10) && Number.isFinite(sub.textureScale) && sub.textureScale > 0
            ? Math.max(0.01, Math.min(20, sub.textureScale / Math.SQRT2))
            : 450 * (sub.textureScale || 1) / subPlain.w;
          if (subScale >= GRAIN_LAYER_MIN_SCALE && subScale <= 20) {
            return { custom: true, scale: subScale, plain: subPlain, rawBytes: sub._rawGrain, grainLayer: true, fromSubGrain: true };
          }
        }
      }
    }
    return null;
  }

  /* 【第293轮（作者：Claude）R292-02】不规则颗粒（纸纹 / Willow 之类）写成画世界独立纹理层，不再烘进笔尖。
     真机（WorkBuddy，MuMu 画世界 Pro，_probe/claude-watercolor292/results/report.md）：「吹石-水彩铺色」颗粒烘进笔尖后
     跟着笔尖走，4.2% 间距叠十几次被抹平（grain 0.0135，平滑实心一片）；改独立纹理层、固定画布（f99=0）颗粒就出来了
     （grain 0.23）；「每个笔尖设置纹理」开 = 和烘焙一样平（0.0163）。纹理深度照搬源 80% 太碎太白，
     手调到画世界界面 55% 最像原图（grain 0.061 vs 参考 0.063）→ 界面深度 = 源深度 × 0.69。
     **只在一支笔上标定过**，用户 2026-11-17 拍板先只放这一类：颗粒深度 ≥ 0.75、间距 ≤ 15%（密到会把烘焙颗粒叠平）。
     其余照旧烘焙；放宽前要先真机测别的笔刷。双笔不拆也不烘（dualBake:false 内嵌）时不走：第224轮实测
     内嵌副笔尖双笔 + 自定义纹理层不出墨。 */
  /* 【第366轮 Phase 2】独立颗粒层阈值与路由判据已归口至 core/model-hsjpro.js（画世界Pro 3.4.5 模型）。 */
  const GRAIN_LAYER_MIN_DEPTH = hsjModel.GRAIN_LAYER_MIN_DEPTH;
  const GRAIN_LAYER_MAX_SPACING = hsjModel.GRAIN_LAYER_MAX_SPACING;
  const GRAIN_LAYER_DEPTH_RATIO = hsjModel.GRAIN_LAYER_DEPTH_RATIO;
  const GRAIN_LAYER_MAX_SRC_DEPTH = hsjModel.GRAIN_LAYER_MAX_SRC_DEPTH;
  const GRAIN_LAYER_MAX_UI_DEPTH = hsjModel.GRAIN_LAYER_MAX_UI_DEPTH;
  const GRAIN_LAYER_MIN_SCALE = hsjModel.GRAIN_LAYER_MIN_SCALE;
  const grainStd = hsjModel.grainStd;
  const grainHasPattern = hsjModel.grainHasPattern;
  const grainLayerCandidate = hsjModel.grainLayerCandidate;

  /* 【第436轮（作者：Lead）】把「颗粒路由」拆成三态，让预测与 makeBru 的实际路由一致：
   *   'layer'       —— 真的会写成画世界独立纹理层（bruIndependentTexture 返回 grainLayer 且非 fromSubGrain）；
   *   'subGrainTip' —— fromSubGrain：副笔固定画布颗粒提升独立层、**主笔移动颗粒仍烘进笔尖**（第419轮双保留方案），
   *                    所以主笔这一侧实际是「烘焙」，不是独立层；
   *   'none'        —— 不涉及颗粒层。
   * 旧写法把 'subGrainTip' 当成 'layer'，于是 dualNeedsPair 以为「颗粒要走独立层」而拒绝拆双笔。
   * 第436轮真机对照证明「不拆」这个结论是对的（拆对后 #22 band −2.1% → +45.2%、#24 +1.2% → +60.9%），
   * 所以这里不改结论、只把理由改对，并让它可测。 */
  function grainRouting(brush, opts) {
    if (!brush || brush.source !== 'procreate') return 'none';
    const normalized = sanitizeBrushNumbers(brush);
    if (!normalized.hasTexture && !isLargeBundledPaperBrush(normalized, opts)) return 'none';
    const hasSubApp1 = !!(normalized.dualSubBrush && normalized.dualSubBrush._params &&
      Number(normalized.dualSubBrush._params.textureApplication) === 1 && normalized.dualSubBrush._rawGrain);
    if (!hasSubApp1 && !hsjModel.denseGrainKind(normalized, opts) && !grainLayerCandidate(normalized, opts) && !isLargeBundledPaperBrush(normalized, opts)) return 'none';
    try {
      const match = bruIndependentTexture(normalized, opts || {});
      if (!match || !match.grainLayer) return 'none';
      return match.fromSubGrain ? 'subGrainTip' : 'layer';
    } catch (e) { return 'none'; }
  }

  /* 用写出侧的匹配规则预测是否会走已标定的颗粒层（真实路由口径）。 */
  function grainLayerWillApply(brush, opts) {
    return grainRouting(brush, opts) === 'layer';
  }

  /* 颗粒留在主笔尖里（fromSubGrain 的主笔侧）—— 与 R293-01「颗粒要写独立层的笔刷不能拆双笔」同类，
     拆出来会得到一个不透明无纹理的实心副笔尖把主笔颗粒压平。 */
  function grainStaysInTip(brush, opts) {
    return grainRouting(brush, opts) === 'subGrainTip';
  }

  // Recover only inactive, verifiable BRU material. A stale path alone is
  // not a texture, and must never switch the texture layer on.
  function dormantBruTexture(brush, opts) {
    const saved = brush._bruTexParams, before = brush._rawNormalized;
    if (brush.source !== 'procreate' || !brush._bruExtra || !saved || !before ||
        opts.noTextureBake || opts.grainBake === false || opts.fidelity === false || opts.forceRebuild ||
        opts.texAssetId || (opts.bruTexAsset && opts.bruTexAsset !== 'off') || opts.bruTexMatch === 'off' ||
        saved.hasTex !== false || brush.hasTexture || before.hasTexture || brush._rawGrain || brush._grainRgba ||
        brush._params?.grainDepth !== 0 || saved.procreateDepth !== 0 ||
        brush.textureDepth !== saved.depth || brush.texAssetId !== saved.texId) return null;
    const fields = brush._bruFieldSet;
    // A BRU can contain only a disabled resource name, or only an enable
    // switch. Preserve each independently, without supplying invented pixels.
    if (fields && !brush._rawBruTexture?.length && !brush.dualOn && !fields.includes(123) &&
        saved.depth === 0 && !brush.grain && !brush.hasGrain) {
      if (fields.includes(6) && !fields.includes(28) && typeof saved.texId === 'string' &&
          /^textures\/[A-Za-z0-9_-]{1,100}\.(?:png|jpe?g)$/i.test(saved.texId))
        return {id:saved.texId, unresolved:true};
      if (!fields.includes(6) && fields.includes(28) && !saved.texId && saved.missingSwitch === true)
        return {enabled:true, unresolved:true};
    }
    if (!saved.texId && fields?.includes(123) && !fields.includes(28) && !fields.includes(6) &&
        Number.isFinite(saved.depth) && saved.depth > 0 && saved.depth <= 1) return {depth:saved.depth};
    const data = brush._rawBruTexture;
    if (brush.dualOn || !data?.length || typeof saved.texId !== 'string' || !/^[0-9a-f]{32}$/i.test(saved.texId) ||
        util.md5(data).toLowerCase() !== saved.texId.toLowerCase()) return null;
    try {
      const jpeg = isNode ? require('./jpeg.js') : root.BC.jpeg;
      if (jpeg?.isJpeg(data)) jpeg.decode(data);
      else png.decode(data);
    } catch (_) { return null; }
    return {id:saved.texId, data, depth:saved.depth};
  }

  // 滚动颗粒在沿笔迹方向上存在局部相关性。BRU 不能记下未来轨迹，
  // 用水平参考笔迹对循环纹理做一次短距离曝光，保留原图的高频细节。
  function rollingGrain(gray, w, h, movement) {
    if (!(movement > 0) || w < 3) return gray;
    const out = new Uint8Array(gray.length);
    const weight = Math.min(1, movement) / 4;
    for (let y = 0; y < h; y++) {
      const base = y * w;
      for (let x = 0; x < w; x++) {
        const i = base + x, a = gray[i];
        const delta = gray[x ? i-1 : base+w-1] + gray[x+1 < w ? i+1 : base] - 2*a;
        const cross = gray[y ? i-w : i+w*(h-1)] + gray[y+1 < h ? i+w : x] - 2*a;
        // 纵向补偿细节，单点变化限制在灰阶范围的 1/8 内，防止黑白边缘过冲。
        const change = Math.max(-32, Math.min(32, weight * (delta - 0.75 * cross)));
        out[i] = Math.min(255, Math.max(0, Math.round(a + change)));
      }
    }
    return out;
  }

  // 随笔锋转动的源纹理不带固定角度。通过梯度结构张量估计纹理主轴，
  // 旋至参考行笔方向。各向接近均匀时不强行旋转。
  function grainAxis({ gray, w, h }) {
    let xx = 0, yy = 0, xy = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y*w+x, dx = gray[i+1] - gray[i-1], dy = gray[i+w] - gray[i-w];
      xx += dx*dx;
      xy += dx*dy;
      yy += dy*dy;
    }
    if (Math.hypot(xx-yy, 2*xy) <= 0.1 * (xx+yy)) return 0;
    return 0.5 * Math.atan2(2*xy, yy-xx);
  }

  // 将多段原纹理合成循环单元，用周期位移打散短距离对齐。
  function fineGrainTile(plain, angle, cells, movement) {
    const { gray, w, h } = plain;
    const tile = new Uint8Array(gray.length);
    const c = Math.round(cells * Math.cos(angle)), s = Math.round(cells * Math.sin(angle));
    // 环形网格上的连续相位偏移。固定种子保证同一张源纹理重复导出一致。
    const offsets = new Float32Array(cells * cells * 2);
    let seed = 0x4d595df4;
    for (let i = 0; i < offsets.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      offsets[i] = seed / 4294967296 - 0.5;
    }
    const mix = (a, b, t) => a + (b - a) * t;
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h, iy = Math.floor(v * cells), dy = v * cells - iy;
      const top = iy * cells, bottom = ((iy + 1) % cells) * cells;
      for (let x = 0; x < w; x++) {
        const u = (x + 0.5) / w, ix = Math.floor(u * cells), dx = u * cells - ix;
        const right = (ix + 1) % cells;
        const tl = 2 * (top + ix), tr = 2 * (top + right);
        const bl = 2 * (bottom + ix), br = 2 * (bottom + right);
        const a = c * u + s * v + mix(mix(offsets[tl], offsets[tr], dx), mix(offsets[bl], offsets[br], dx), dy);
        const b = c * v - s * u + mix(mix(offsets[tl+1], offsets[tr+1], dx), mix(offsets[bl+1], offsets[br+1], dx), dy);
        const px = (a - Math.floor(a)) * w, py = (b - Math.floor(b)) * h;
        // 在像素中心双线性取样，跨边界循环。减轻斜向旋转和相位重排造成的锯齿。
        const x0 = Math.floor(px - 0.5), y0 = Math.floor(py - 0.5);
        const u0 = (x0 + w) % w, u1 = (x0 + 1) % w;
        const v0 = ((y0 + h) % h) * w, v1 = ((y0 + 1) % h) * w;
        const fx = px - 0.5 - x0, fy = py - 0.5 - y0;
        const row0 = mix(gray[v0+u0], gray[v0+u1], fx);
        const row1 = mix(gray[v1+u0], gray[v1+u1], fx);
        tile[y * w + x] = Math.round(mix(row0, row1, fy));
      }
    }
    return png.encodeGray(w, h, rollingGrain(tile, w, h, movement));
  }

  // 沿行笔方向累积笔尖覆盖量，再按接触墨量给各横截面加权。
  // 透明留白不参与平均；斜向或扁平笔尖的实际重叠通常高于外框平均值。
  function contactSpan(brush) {
    const { rgba, w, h } = brush.tip;
    const angle = (brush.angle || 0) * Math.PI / 180;
    const sx = Math.sin(angle), sy = Math.cos(angle) * (brush.roundness || 100) / 100;
    const n = Math.min(256, w, h), bins = new Float64Array(2*n+2);
    let area = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const a = rgba[4*(y*w+x)+3] / 255;
      if (!a) continue;
      const v = n * (1 + sx*((x+0.5)/w-0.5) + sy*((y+0.5)/h-0.5));
      const k = Math.floor(v);
      bins[k] += a * (1 - (v-k));
      bins[k+1] += a * (v-k);
      area += a;
    }
    if (!area) return 0;
    let sum = 0;
    for (const v of bins) sum += v*v;
    return n * sum / (area*w*h);
  }

  // 逐印乘纹理时，满深度原图直接叠印会迅速填平空隙。由累计覆盖率反推
  // 单印所需的接触面积，按比例重映射灰阶，保留细线和中间调。
  function contactGrain(brush, match, gray) {
    const pastel = brush.grainFromLibrary && brush.textureScale > 1 && brush._params.textureZoom === 0;
    const tip = brush.tip.rgba;
    let area = 0;
    for (let i = 3; i < tip.length; i += 4) area += tip[i];
    const oil = match.oil;
    const fill = pastel || (oil && brush.pressureOpacity) ? contactSpan(brush) : area * 4 / (255 * tip.length);
    const count = brush.scatterOn ? Math.max(1, brush.scatterCount || 1) : 1;
    // 参考中等压感下的笔径和流量；低压边缘的有效重叠小于满压中心。
    const diameter = brush.pressureSize ? 0.5 + 0.5 * (brush.minSizeRatio || 0) : 1;
    const ink = (1 - 0.5 * Math.max(0, brush._params.dynamicsPressureOpacity || 0)) *
      (1 - 0.5 * Math.max(0, brush._params.dynamicsPressureOpacityTransfer || 0));
    const overlaps = Math.max(1, 100 * fill * count * (brush.flowPct ?? 1) * diameter * ink / match.step);
    const bins = new Uint32Array(256);
    for (const v of gray) bins[v]++;
    const contrast = 1 + (brush.textureContrast || 0) / 100, bias = (brush.textureBrightness || 0) / 100;
    let mean = 0;
    for (let j = 0; j < 256; j++) mean += bins[j] * Math.min(1, Math.max(0, 0.5 + bias + contrast * (j / 255 - 0.5)));
    const target = 1 - brush.textureDepth * (1 - mean / gray.length);
    // 高密度自带颗粒：独立纹理在连续落印时容易被填平。按重叠和散布数量分配笔尖接触点。
    const custom = !brush.grainFromLibrary && brush.textureDepth >= 0.99 && brush.grainBlendMode === 1 &&
      brush.scatterOn && brush.textureMovement > 0 && brush.spacingPct < 1 &&
      (brush.pressureSize || brush._params.textureScale === 0);
    let effective = overlaps;
    if (custom) {
      match.opacityRatio = Math.min(1, Math.max(0.45, target + 1.2 * hsjModel.grainStd(match.plain) / 255));
      match.contactFraction = Math.max(0.06, Math.min(0.42, 1.65 / Math.sqrt(overlaps * count)));
      // 固定笔径的零缩放颗粒反复覆盖同一位置。减半额外墨量，缩小接触面积以保留颗粒。
      if (!brush.pressureSize && brush._params.textureScale === 0) {
        match.opacityRatio = (match.opacityRatio + target) / 2;
        match.contactFraction *= 0.75;
      }
      // 将掩膜损失折入纹理透墨率，避免同一组孔隙被衰减两次。
      effective = Math.max(1, overlaps * match.contactFraction * 0.55);
    } else if ((pastel && overlaps > 1) || oil) {
      const spread = hsjModel.grainStd(match.plain) / 255;
      match.opacityRatio = Math.max(0.05, Math.min(1, target + 1.1 * spread));
      effective = Math.max(1, overlaps * (oil ? match.opacityRatio : 1) / (oil ? 6 : 3));
    }
    const coverage = 1 - Math.pow(Math.max(0, 1 - target / (match.opacityRatio || 1)), 1 / effective);
    // 从亮部保留接触点，利用阈值附近的灰度过渡保留中间调。
    if (pastel && match.opacityRatio && coverage < 1) {
      let lo = -1, hi = 1;
      const ramp = (v, cutoff) => Math.min(1, Math.max(0, (v/255 - cutoff) * 8));
      for (let k = 0; k < 16; k++) {
        const mid = (lo+hi)/2;
        let total = 0;
        for (let j = 0; j < 256; j++) total += bins[j] * ramp(j, mid);
        if (total / gray.length > coverage) lo = mid;
        else hi = mid;
      }
      return gray.map(v => Math.round(255 * ramp(v, lo)));
    }
    const lut = new Uint8Array(256);
    for (let j = 0; j < 256; j++) {
      const tone = Math.max(0, Math.min(1, 0.5 + bias + contrast * (j / 255 - 0.5)));
      const contact = 1 - brush.textureDepth * (1 - tone);
      lut[j] = contact > 0 ? Math.max(1, Math.min(255, Math.round(255 * coverage * contact / Math.max(1e-6, target)))) : 0;
    }
    return gray.map(v => lut[v]);
  }

  function bruTextureBytes(brush, match) {
    if (brush.source === 'bru') return brush._rawBruTexture;
    if (!match || !match.custom) return null;
    if (match.rawBytes && match.rawBytes.length) return match.rawBytes;
    if (match.dense === 'screen') {
      const { gray, w, h } = match.plain;
      const tile = new Uint8Array(gray.length);
      for (let y = 0; y < h; y++) {
        const offset = ((y * match.cells) % h) * w;
        for (let x = 0; x < w; x++) tile[y*w+x] = gray[offset + (x * match.cells) % w];
      }
      return png.encodeGray(w, h, tile);
    }
    if (match.perDab) {
      const { gray, w, h } = match.plain;
      const points = contactGrain(brush, match, gray);
      return match.cells ? fineGrainTile({gray:points, w, h}, brush.textureRotation || 0, match.cells, 0)
        : png.encodeGray(w, h, points);
    }
    // 仅处理正片叠底移动颗粒，其他混合模式下灰阶与透墨量不成正比。
    const movement = brush.grainBlendMode === 1 && brush._params?.textureApplication === 0
      ? (brush.textureMovement ?? brush._params.textureMovement) : 0;
    if (match.dense === 'fine' || (match.dense === 'moving' && match.cells)) {
      const angle = movement > 0 && brush.grainRotationFollow ? grainAxis(match.plain) : brush.textureRotation || 0;
      return fineGrainTile(match.plain, angle, match.cells, movement);
    }
    if (match.dense === 'moving' && movement > 0 && brush._params.textureZoom === 0 &&
        brush.grainFromLibrary && brush.textureScale > 1) {
      const { gray, w, h } = match.plain;
      return png.encodeGray(w, h, rollingGrain(gray, w, h, movement));
    }
    // BRU 没有纹理角度。微旋转的固定喷纹在原分辨率重采样一次，边界循环取样。
    if (match.dense === 'spray' && Math.abs(brush.textureRotation || 0) > 1e-4) {
      const { gray, w, h } = match.plain;
      const cos = Math.cos(brush.textureRotation), sin = Math.sin(brush.textureRotation);
      const rotated = new Uint8Array(gray.length);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const u = (x * cos + y * sin) / w, v = (y * cos - x * sin) / h;
          const sx = (u - Math.floor(u)) * w, sy = (v - Math.floor(v)) * h;
          const x0 = Math.floor(sx), x1 = (x0 + 1) % w, y0 = Math.floor(sy), y1 = (y0 + 1) % h;
          const dx = sx - x0, dy = sy - y0;
          const top = gray[y0*w+x0] * (1-dx) + gray[y0*w+x1] * dx;
          const bottom = gray[y1*w+x0] * (1-dx) + gray[y1*w+x1] * dx;
          rotated[y*w+x] = Math.round(top * (1-dy) + bottom * dy);
        }
      }
      return png.encodeGray(w, h, rotated);
    }
    if (match.staggeredDots) {
      // 仅写 BRU 时顺时针转 90°；原始 Grain 留给 Procreate 往返，反相由纹理开关处理。
      const { gray, w, h } = match.plain;
      const rotated = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) rotated[x * h + h - 1 - y] = gray[y * w + x];
      }
      return png.encodeGray(h, w, rotated);
    }
    /* 【第231轮】keepNativeId（BRU 往返单笔保留层）：优先回传源纹理原始字节——
       f6 保留源 UUID，而 App 侧 f6 即该字节块的 md5（bru.js parse 的校验口径），
       像素必须与 UUID 自洽，不能用重编码的 Grain PNG（md5 对不上）。 */
    if (match.keepNativeId && brush._rawBruTexture && brush._rawBruTexture.length) return brush._rawBruTexture;
    if (brush._rawGrain && brush._rawGrain.length && !brush._patternPixels) return brush._rawGrain;
    const t = match.plain, rgba = new Uint8Array(t.gray.length * 4);
    for (let i = 0; i < t.gray.length; i++) {
      const o = i * 4;
      rgba[o] = rgba[o + 1] = rgba[o + 2] = t.gray[i]; rgba[o + 3] = 255;
    }
    return png.encode(t.w, t.h, rgba);
  }

  /* 【第274轮】极小 + 二值 alpha 的笔尖按**最近邻**放大。
     Procreate 预设里有些笔尖是「Blank」这类 8×8 纯白方块（例如吹石「大号方块」），
     Procreate 放大时是硬边方块；我们原样把 8×8 交给目标软件，它用双线性/双三次放大，
     四角被磨圆、整体发虚 —— 用户看到的就是「方形笔尖变成圆的了」。
     只处理「边长 ≤32 且 alpha 只有 0/255」的图：这类图本来就没有软边信息，
     最近邻放大不引入任何损失；柔边笔尖（有中间灰度）一律不动。 */
  function expandTinyBinaryTip(brush, opts) {
    const t = brush && brush.tip;
    if (!t || !t.rgba || !(t.w > 0) || !(t.h > 0)) return brush;
    if (t.w > 32 || t.h > 32) return brush;
    /* 只处理正方形硬笔尖（Procreate 的 Blank/方头预设就是 8×8 方形）。
       窄长笔尖（3×1 之类）放大后采样点会变，属于另一类，不在这里顺手改。 */
    if (t.w !== t.h) return brush;
    let binary = true;
    for (let i = 3; i < t.rgba.length; i += 4) {
      const a = t.rgba[i];
      if (a !== 0 && a !== 255) { binary = false; break; }
    }
    if (!binary) return brush;
    const cap = Math.min(256, Math.max(64, (opts && opts.maxTipSize) || 256));
    const want = Math.max(64, Math.min(cap, Math.round((brush.sizePx || 64) * 2)));
    if (want <= Math.max(t.w, t.h)) return brush;
    const scale = want / Math.max(t.w, t.h);
    const nw = Math.max(1, Math.round(t.w * scale)), nh = Math.max(1, Math.round(t.h * scale));
    const out = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y++) {
      const sy = Math.min(t.h - 1, Math.floor(y * t.h / nh));
      for (let x = 0; x < nw; x++) {
        const sx = Math.min(t.w - 1, Math.floor(x * t.w / nw));
        const so = (sy * t.w + sx) * 4, o = (y * nw + x) * 4;
        out[o] = t.rgba[so]; out[o + 1] = t.rgba[so + 1]; out[o + 2] = t.rgba[so + 2]; out[o + 3] = t.rgba[so + 3];
      }
    }
    return Object.assign({}, brush, { tip: { w: nw, h: nh, rgba: out }, _tipNearestExpanded: true });
  }

  /* 仅对极小「满格纯二值正方形」（如 8×8 Procreate Blank 方块）且目标笔径确实大于笔尖边长时
     做最近邻预放大，不改动带透明边距的非满格小图或无需放大的小笔径笔刷。 */
  function expandTinySquareTip(brush, opts) {
    if (!brush || !isBinarySquareTip(brush.tip)) return brush;
    if (Number.isFinite(brush.sizePx) && brush.sizePx <= Math.max(brush.tip.w, brush.tip.h)) return brush;
    return expandTinyBinaryTip(brush, opts);
  }

  /* 【第289轮】笔尖是不是「纯二值正方形」——画世界笔尖页把它显示成「方形笔触」(f41)。
     判据：正方形 + alpha 只有 0/255 + 四角不透明（满格方块）。菱形/十字这类二值但
     四角透明的笔尖不算：它们的形状是「图里画出来的」，不能切成方形档（会变成一整块实心方）。 */
  function isBinarySquareTip(t) {
    if (!t || !t.rgba || !(t.w > 1) || t.w !== t.h || t.rgba.length !== t.w * t.h * 4) return false;
    for (let i = 3; i < t.rgba.length; i += 4) {
      const a = t.rgba[i];
      if (a !== 0 && a !== 255) return false;
    }
    const last = t.w - 1;
    return t.rgba[3] === 255 && t.rgba[last * 4 + 3] === 255 &&
      t.rgba[last * t.w * 4 + 3] === 255 && t.rgba[(last * t.w + last) * 4 + 3] === 255;
  }

  /* 单个 varint 字段的原始 wire 字节（f38/f141/f146 不在 BRU_KNOWN_FIELDS，走 _rawUnknown 原样写出） */
  function encodeBruVarint(n) {
    const bytes = [];
    while (n > 127) { bytes.push((n & 127) | 128); n = Math.floor(n / 128); }
    bytes.push(n);
    return bytes;
  }
  function rawVarintField(field, value) {
    return new Uint8Array(encodeBruVarint(field * 8).concat(encodeBruVarint(value)));
  }

  // 第550轮：f69 留在原始字段中，避免改变旧归档指纹或影响其他格式。
  // 缺省=正常；只读主记录中唯一、完整的 varint，未知或冲突不猜。
  function bruCanvasMode(brush) {
    let code;
    for (const raw of brush._rawUnknown || []) {
      const fields = pbScan(raw, 0, raw.length);
      for (const field of fields) {
        if (field.f !== 69) continue;
        if (code !== undefined || field.w !== 0 || fields.length !== 1 || field.end !== raw.length) return null;
        code = field.value;
      }
    }
    return hsjModel.procreateCanvasBlend(code ?? 0);
  }

  // 原生 Procreate 可能有画世界不支持的扩展值，未改时保留它。
  // 旧备份没有 f69 基线：明确的非零已标定值可用，缺省不能证明用户清零。
  function editedBruCanvas(brush, state) {
    const mode = bruCanvasMode(brush);
    if (mode === null || mode === state.canvas || (!Number.isInteger(state.canvas) && !mode)) return undefined;
    return mode;
  }

  function applyProcreateCanvas(brush, meta) {
    const mapped = hsjModel.mapCanvasBlendMode(brush);
    const edited = hsjModel.hasBridgedCanvasEdit(brush);
    if (!edited && mapped === null) return;
    const unknown = meta._rawUnknown || [];
    const bytes = util.concat(unknown), fields = pbScan(bytes, 0, bytes.length);
    if (bytes.length && (!fields.length || fields[fields.length - 1].end !== bytes.length)) return;
    if (!edited && fields.some(x => x.f === 69)) return;
    // 只有已确认的档案编辑才可取代原值。正常或无对应模式回到缺省；
    // 后者由 canvasBlendReport 告知。f84/f95/f122 及其他原字段不动。
    const next = edited ? fields.filter(x => x.f !== 69).map(x => bytes.subarray(x.start, x.end)) : unknown.slice();
    if (mapped !== null) next.push(rawVarintField(69, mapped));
    meta._rawUnknown = next;
  }

  // BRU limits metadata on subsequent records to 64 KiB. A private PNG chunk
  // carries source assets without changing the decoded BRU tip or texture layer.
  const PC_GRAIN_CHUNK = 'bcPG';
  const PC_GRAIN_HEADER = 12;
  const PC_GRAIN_ASSET_MAX = 32 * 1024 * 1024;
  /* 【第348轮（作者：Lead）】独立的极简标记 chunk：只存「源无 Shape.png」这类**事实**，
     不存任何图像，体积几十字节。 */
  const PC_MARK_CHUNK = 'bcMK';
  const PC_MARK_MAX = 1024;

  // Each family can be restored independently after editing a different BRU control.
  // The native enumerations and wet-mix settings are not invertible from BRU values.
  // Group, key and control order are part of the optional bcPS v1 render payload.
  const PC_PRESSURE_CONTROLS = ['pressure', 'pressureSize', 'pressureOpacity', 'bruPressureSizeInfluence',
    'bruPressureFlowInfluence', 'bruFingerPressurePct', 'speedPressure'];
  const PC_WET_CONTROLS = ['wetEdgesOn', 'wetEdgesAmount', 'wetEdgesDepth',
    'wetEdgesAccumulation', 'dynamicsWetnessJitter', 'smudgeOn', 'smudgeAmount', 'dynamicsMix',
    'dynamicsMixSoftening', 'dynamicsLoad', 'bruMixLen', 'bruMixWater', 'bruMixLight', 'bruMixTaper'];
  // Pressure Taper and Touch Taper are independent native paths. The
  // ordinary BRU approximation writes the same controls to both; when
  // disabling pressure, don't let those Touch values reactivate Pencil.
  const PC_PENCIL_TAPER_OFF = {
    pencilTaperStartLength:0, pencilTaperEndLength:0, pencilTaperSize:0, pencilTaperOpacity:0,
    pencilTaperShape:0, taperPressure:0, pencilTipAnimation:false, pencilTaperSizeLinked:false
  };
  // The Pencil azimuth flag and signed Touch rotation are independent
  // native inputs. An explicit direction edit supersedes both, unlike
  // a static tip angle, per-stamp scatter or a pressure switch.
  const PC_DIRECTION = {
    direction: true,
    sourceControls: ['bruRotationMode', 'dynamicsControlAngle'],
    controls: ['bruRotationMode', 'dynamicsControlAngle', 'bruLegacyDirection', '_bruModernRotationOff']
  };
  const PC_PLOT_CONTROLS = ['scatterOn', 'scatterBothAxes', 'scatterPct'];
  function samePlotControls(a, b) {
    return PC_PLOT_CONTROLS.every(key => a[key] === b[key]);
  }
  // BRU projects two position axes to one float. Validate that projection
  // (including its original count compensation), never invert it to guess
  // which axis moved. An edited f59 must not rescale either original axis.
  function projectedScatterPct(model, scatterScale) {
    const pct = hsjModel.compensateScatterPct({...model, source:'procreate'}, {scatterScale});
    return Math.fround(pct / 100) * 100;
  }
  function matchesPlotProjection(brush, values, shapeCount, scale) {
    const explicit = scale !== undefined;
    if (explicit && (!Number.isFinite(scale) || scale < 0 || scale > 1)) return false;
    // An explicit clear may also remove a dormant tiny amount. It cannot
    // enable a switch or recover a nonzero value from an inactive brush.
    if ((scale !== 0 && (!brush.scatterOn || !(brush.scatterPct > 0))) || brush._pcPlotConflict ||
        values[0] === null || !Number.isFinite(shapeCount) || shapeCount < 0 || shapeCount > 1) return false;
    const model = procreate.nativePlotJitter({plotJitter:values[0], plotJitterLongitudinal:values[1], shapeCount});
    if (model.scatterOn !== brush.scatterOn || !(model.scatterPct > 0) || model.scatterBothAxes !== brush.scatterBothAxes ||
        (!explicit && !(values[1] > 0) && model.scatterCount === 1)) return false;
    return projectedScatterPct(model, scale) === brush.scatterPct;
  }
  const PC_RENDER_GROUPS = [
    { keys: ['blendMode', 'extendedBlend', 'extendedBlend2', 'blendGammaCorrect'],
      controls: ['blendMode'] },
    { keys: ['dualBlendMode', 'dualBlendModeExtended'],
      controls: ['dualBlendMode', 'bruDualBlendMode', 'bruDualEnabled'], sourceControls: ['dualBlendMode', 'procreateDualBlendMode'] },
    { keys: ['burntEdgesAmount', 'burntEdgesBlendMode', 'burntEdgesBlendModeExtended'],
      controls: ['burntEdgesAmount', 'borderOn', 'borderBlend', 'borderBrightness', 'borderStrength', 'wetEdgesOn', 'wetEdgesDepth'] },
    { keys: ['wetEdgesAmount', 'dynamicsWetAccumulation', 'dynamicsWetnessJitter'],
      controls: ['wetEdgesOn', 'wetEdgesAmount', 'wetEdgesDepth', 'wetEdgesAccumulation', 'dynamicsWetnessJitter'] },
    { keys: ['dynamicsMix', 'dynamicsPressureMix', 'dynamicsMixSoftening', 'dynamicsLoad', 'dynamicsBlur', 'dynamicsBlurJitter',
             'renderingModulatedTransfer', 'renderingMaxTransfer', 'renderingRecursiveMixing'],
      controls: ['smudgeOn', 'smudgeAmount', 'dynamicsMix', 'dynamicsMixSoftening', 'dynamicsLoad', 'flowPct', 'opacity'],
      sourceControls: ['smudgeOn', 'smudgeAmount', 'dynamicsMix', 'dynamicsMixSoftening', 'dynamicsLoad'],
      usesPressure: true },
    // Append-only: earlier bcPS v1 chunks stop before these groups. BRU
    // pressure switches do not encode a Procreate strength, and flow jitter
    // and simulated pressure are not opacity jitter or signed speed.
    { keys: ['dynamicsPressureSize', 'dynamicsPressureSizeSpeed'],
      controls: ['bruPressureSizeInfluence'], usesPressure: true, usesSize: true, range: [0, 1] },
    { keys: ['dynamicsPressureOpacity', 'dynamicsPressureOpacityTransfer', 'dynamicsPressureOpacitySpeed'],
      controls: ['pressureOpacity', 'bruPressureFlowInfluence'], usesPressure: true, range: [0, 1] },
    { keys: ['paintOpacity', 'minOpacity', 'maxOpacity'],
      controls: ['opacity', 'minOpacityRatio', 'pressureOpacity'], usesPressure: true, range: [0, 1] },
    { keys: ['dynamicsJitterOpacity'], controls: ['opacityJitterPct'], range: [0, 1] },
    { keys: ['dynamicsSpeedSize'], controls: ['speedSizeDyn'], range: [-1, 1] },
    { keys: ['dynamicsSpeedOpacity'], controls: ['speedOpacityDyn'], range: [-1, 1] },
    // No BRU mapping is calibrated for native response or filtering. Keep
    // them across geometric edits without deriving either from stroke
    // stabilization, size, opacity, or a BRU simulated pressure value.
    { keys: ['dynamicsPressureResponse', 'dynamicsPressureSmoothing'],
      controls: PC_PRESSURE_CONTROLS, usesPressure: true, usesCurve: true, range: [0, 1] },
    // Apple Pencil Bleed is not static Wet Edges or Wet Mix. Those BRU
    // settings are edit guards, never a formula for a native pressure value.
    { keys: ['dynamicsPressureBleed', 'dynamicsPressureBleedSpeed'],
      controls: PC_PRESSURE_CONTROLS.concat(PC_WET_CONTROLS),
      usesPressure: true, usesCurve: true, bleed: true, range: [0, 1] },
    // Tilt is independent of pressure and static geometry. Save each
    // observed threshold verbatim; do not derive one angle from another.
    { keys: ['dynamicsTiltAngle', 'sizeTiltAngle', 'opacityTiltAngle', 'gradationTiltAngle', 'bleedTiltAngle'],
      controls: ['tiltAngleDeg'], range: [0, 1] },
    { keys: ['dynamicsTiltSize'], controls: ['tiltSizeDyn', 'tiltJitterPct', 'dynamicsControlSize'],
      directTilt: 'tiltSizeDyn', range: [0, 1] },
    { keys: ['dynamicsTiltOpacity'], controls: ['tiltOpacityDyn', 'dynamicsControlOpacity'],
      directTilt: 'tiltOpacityDyn', range: [0, 1] },
    { keys: ['dynamicsTiltBleed'], controls: PC_WET_CONTROLS, range: [0, 1] },
    // Neither native-only control has a BRU edit proxy.
    { keys: ['dynamicsTiltGradation'], controls: [], range: [0, 1] },
    { keys: ['dynamicsTiltCompression'], controls: [], toggle: true, range: [0, 1] },
    { keys: ['dynamicsTiltShapeRoundnessMinimum'],
      controls: ['tiltRoundnessDyn', 'dynamicsControlRoundness'], range: [0, 1] },
    // Compare each shared BRU control independently. A real edit uses the
    // existing two-path conversion for that control only, including zero.
    { keys: ['taperStartLength', 'pencilTaperStartLength'], controls: ['taperOn', 'taperStartLength'], range: [0, 1] },
    { keys: ['taperEndLength', 'pencilTaperEndLength'], controls: ['taperOn', 'taperEndLength'], range: [0, 1] },
    { keys: ['taperSize', 'pencilTaperSize'], controls: ['taperOn', 'taperSize'], range: [0, 1] },
    { keys: ['taperOpacity', 'pencilTaperOpacity'], controls: ['taperOn', 'taperOpacity'], range: [0, 1] },
    { keys: ['taperShape', 'pencilTaperShape'], controls: ['taperOn'], range: [0, 1] },
    { keys: ['taperPressure'], controls: ['taperOn'], pressureTaper: true, range: [0, 1] },
    // Changing either end drops the old linkage, never moves its sibling.
    { keys: ['taperSizeLinked', 'pencilTaperSizeLinked'],
      controls: ['taperOn', 'taperStartLength', 'taperEndLength'], bool: true },
    { keys: ['pencilTipAnimation'], controls: [], bool: true },
    { keys: ['taperVersion'], controls: [], toggle: true, range: [0, 1] },
    // Native archives contain all four filter flag/mode combinations.
    // Neither is inferred from BRU antialiasing. Randomise selects an
    // initial rotation per stroke, not scatter per stamp or direction.
    { keys: ['shapeFilter'], controls: [], bool: true },
    { keys: ['shapeFilterMode'], controls: [], toggle: true, range: [0, 1] },
    { keys: ['shapeRandomise'], controls: [], bool: true },
    { ...PC_DIRECTION, keys: ['shapeAzimuth'], bool: true },
    { ...PC_DIRECTION, keys: ['shapeRotation'], range: [-1, 1] },
    // Per-stamp rotation is unrelated to direction, the initial random
    // angle, and lateral/longitudinal stroke-path jitter.
    { keys: ['shapeScatter'], controls: ['angleJitterDeg'],
      sourceControls: ['angleJitterDeg', 'procreateRotationScatterPct'], stampRotation: true, range: [0, 2] },
    { keys: ['plotJitter', 'plotJitterLongitudinal'], controls: PC_PLOT_CONTROLS, position: true, range: [0, 10] }
  ];
  const PC_PLOT_INDEX = PC_RENDER_GROUPS.findIndex(group => group.position);
  function stampTipSignature(tip) {
    if (!tip || !tip.rgba) return null;
    return util.brushFingerprint({w:tip.w, h:tip.h, rgba:tip.rgba});
  }
  function renderControlValues(brush, group) {
    return group.controls.map(function (key) {
      // The raw BRU baseline and embedded children predate the alias
      // added to a top-level follow mode during import. Never mask 0.
      if (key === 'dynamicsControlAngle' && brush[key] === undefined && brush.bruRotationMode === 1) return 6;
      return brush[key] === undefined ? null : brush[key];
    });
  }
  function invalidRenderValues(group, values) {
    if (group.bool) return values.some(v => v !== null && typeof v !== 'boolean');
    return group.range && values.some(v => v !== null &&
      (!Number.isFinite(v) || v < group.range[0] || v > group.range[1] || (group.toggle && !Number.isInteger(v))));
  }
  function renderOverridden(group, brush, opts, keepSize) {
    return (group.usesPressure && opts.pressure !== undefined) || (group.usesSize && !keepSize) ||
      (group.usesCurve && (opts.pressureCurve !== undefined || opts.pressureCurves !== undefined));
  }
  // Preserve only the observed native three-point curve: endpoints first,
  // one canonical interior point. No arbitrary object graph enters bcPS.
  const BLEED_START = '{0.000000, 0.000000}', BLEED_END = '{1.000000, 1.000000}';
  function bleedPoint(text) {
    if (typeof text !== 'string' || !/^\{0\.\d{6}, (?:0\.\d{6}|1\.000000)\}$/.test(text)) return null;
    const point = procreate.parseCurvePoint(text);
    return point && point[0] > 0 ? point : null;
  }
  function nativeBleedPoint(params) {
    const curve = params.dynamicsPressureBleedCurve;
    const points = curve && curve.points && curve.points['NS.objects'];
    return Array.isArray(points) && points.length === 3 && points[0] === BLEED_START &&
      points[1] === BLEED_END && bleedPoint(points[2]) ? points[2] : null;
  }
  // Five-group sidecars lack pressure/jitter scalars; eleven-group
  // sidecars lack native pressure response and smoothing; twelve-group
  // sidecars lack Apple Pencil Bleed; thirteen-group sidecars lack tilt.
  // Twenty-group sidecars lack Taper, twenty-nine-group sidecars lack
  // Shape Filtering and Randomise; thirty-two lack azimuth/rotation.
  // Thirty-four lack per-stamp rotation; thirty-five lack the position
  // axes. Recover missing groups only
  // from a validated archive matching this physical layer (including its
  // pixels) after undoing just the spacing edit for the fingerprint check.
  function legacyRenderSettings(brush, opts) {
    const scalar = brush._pcScalar, backup = brush._nativeArchiveBackup;
    if (backup?.state?.version !== 2 || !scalar.spacingValid ||
        (!opts.forceRebuild && !(opts.spacingOverride > 0) && brush.spacingPct === scalar.baseline.spacingPct) ||
        !allowNativeProcreateRestore({...opts, forceRebuild:false, spacingOverride:undefined})) return null;
    const state = backup.state;
    if ((brush.bruDualRefUuid || null) !== (state.link || null) || brush.bruDualEnabled !== state.enabled ||
        editedBruCanvas(brush, state) !== undefined || editedArchiveDualMode(brush, state) !== undefined) return null;
    const original = {...brush, spacingPct:scalar.baseline.spacingPct};
    if (!state.fingerprint.startsWith(archiveLayerPrefix(original, 2))) return null;
    try {
      const native = plist.unarchive(backup.archive);
      if (Object.keys(changedPressureHSV(brush, state, backup.archive, native)).length) return null;
      return native;
    } catch (_) { return null; }
  }
  // Procreate 5.4 applies Alpha Threshold to rendered pixels, not to the
  // source image. BRU antialiasing, opacity and wet edges do not encode it.
  function hasNativeThreshold(p) {
    return typeof p.alphaThreshold === 'boolean' && Number.isFinite(p.alphaThresholdAmount) &&
      p.alphaThresholdAmount >= 0 && p.alphaThresholdAmount <= 1 && (p.alphaThreshold || p.alphaThresholdAmount > 0);
  }
  // BRU f80 is one maximum, not two independent amounts. Never infer a
  // split from it, including when an omitted field reads as legacy 0.2.
  function hasNativeStabilization(p) {
    return Number.isFinite(p.plotSmoothing) && p.plotSmoothing >= 0 && p.plotSmoothing <= 1 &&
      Number.isFinite(p.plotMovingAverageStabilization) && p.plotMovingAverageStabilization > 0 &&
      p.plotMovingAverageStabilization <= 1 && (p.plotFFTSmoothingAmount === undefined || p.plotFFTSmoothingAmount === 0) &&
      (p.plotFFTSmoothingBias === undefined || p.plotFFTSmoothingBias === 0);
  }
  // Smudge is a separate native tool. Its size is not a percentage:
  // genuine secondaries exceed 1; bound opaque values to the existing
  // procreate_smudge_tool_test fixture, not an inferred slider range.
  function hasNativeSmudgeTool(p) {
    return Number.isFinite(p.dynamicsMix) && p.dynamicsMix >= 0 && p.dynamicsMix <= 1 &&
      Number.isFinite(p.smudgeSize) && p.smudgeSize >= 0 && p.smudgeSize <= 7.45 &&
      Number.isFinite(p.smudgeOpacity) && p.smudgeOpacity >= 0 && p.smudgeOpacity <= 1 &&
      Number.isFinite(p.dynamicsSmudgeAccumulation) && p.dynamicsSmudgeAccumulation >= 0 &&
      p.dynamicsSmudgeAccumulation <= 1;
  }
  // Erase has its own tool state, not Paint, Smudge or saved slider
  // bookmarks. As with Smudge, native secondaries can exceed size 1.
  function hasNativeEraseTool(p) {
    return Number.isFinite(p.eraseSize) && p.eraseSize >= 0 && p.eraseSize <= 7.45 &&
      Number.isFinite(p.eraseOpacity) && p.eraseOpacity >= 0 && p.eraseOpacity <= 1;
  }
  // BRU shares a random clock across axes and records only an unsigned
  // brightness amplitude. Never infer stamp vs stroke or lighten vs darken
  // from that projection. Recover them only from the verified native layer.
  const STAMP_COLOR = ['dynamicsJitterHue', 'dynamicsJitterSaturation', 'dynamicsJitterLightness',
    'dynamicsJitterDarkness', 'jitterSecondary'];
  const STROKE_COLOR = ['dynamicsJitterStrokeHue', 'dynamicsJitterStrokeSaturation', 'dynamicsJitterStrokeLightness',
    'dynamicsJitterStrokeDarkness', 'jitterStrokeSecondary'];
  function hasNativeColorSplit(p) {
    const valid = key => Number.isFinite(p[key]) && p[key] >= 0 && p[key] <= 1;
    const active = key => p[key] > 0.001;
    return STAMP_COLOR.every(valid) && STROKE_COLOR.every(valid) &&
      (p.dynamicsJitterDarkness > 0.001 || p.dynamicsJitterStrokeDarkness > 0.001 ||
       (STAMP_COLOR.some(active) && STROKE_COLOR.some(active)));
  }
  function restoreNativeColorSplit(layer, verified, check, tip, restore) {
    if (!layer._nativeArchiveBackup.hasColorSplit || !layer.colorDynamicsOn) return;
    const p = verified || procreate.validatedNativeParams(layer._nativeArchiveBackup.archive);
    if (!p || !hasNativeColorSplit(p) || layer.colorPerTip !== STAMP_COLOR.some(key => p[key] > 0.001) ||
        util.md5(tip).toUpperCase() !== layer.oldTexId) return;
    const secondary = bruSecondaryJitter({source:'procreate', _params:p});
    const projected = {
      colorJitterHue: Math.fround(Math.max(p.dynamicsJitterHue, p.dynamicsJitterStrokeHue)),
      colorJitterSat: Math.fround(Math.max(p.dynamicsJitterSaturation, p.dynamicsJitterStrokeSaturation)),
      colorJitterVal: Math.fround(Math.max(p.dynamicsJitterLightness, p.dynamicsJitterStrokeLightness,
        p.dynamicsJitterDarkness, p.dynamicsJitterStrokeDarkness)),
      colorJitterFgBg: secondary > 0.001 ? Math.fround(secondary) : undefined
    };
    const edits = Object.keys(projected).filter(key => layer[key] !== projected[key]);
    // A single independent slider can change. Rebase that slider only for
    // fingerprint validation; never rebase the shared clock or the switch.
    if (verified && edits.length) return;
    if (!verified && (edits.length !== 1 || !legacyRenderSettings({...layer, ...projected}, check))) return;
    const changed = edits[0];
    if (changed !== undefined && !(changed === 'colorJitterFgBg' && layer[changed] === undefined) &&
        (!Number.isFinite(layer[changed]) || layer[changed] < 0 || layer[changed] > 1)) return;
    for (const keys of [STAMP_COLOR, STROKE_COLOR]) {
      if (changed !== 'colorJitterHue') restore[keys[0]] = p[keys[0]];
      if (changed !== 'colorJitterSat') restore[keys[1]] = p[keys[1]];
      if (changed !== 'colorJitterVal') {
        restore[keys[2]] = p[keys[2]];
        restore[keys[3]] = p[keys[3]];
      }
      // A BRU secondary may include tilt or barrel roll. Don't replace
      // that approximation by a smaller unrelated random amount.
      if (changed !== 'colorJitterFgBg' && !p.dynamicsTiltSecondaryColor && !p.dynamicsRollSecondaryColor)
        restore[keys[4]] = p[keys[4]];
    }
  }
  // The overall pressure graph and the Size/Opacity curves are separate
  // Procreate controls. BRU f138/f139 encode at most a single influence
  // per axis; do not invert this lossy projection to guess control points.
  const PC_PENCIL_CURVES = ['dynamicsPressureOverall', 'dynamicsPressureSizeCurve', 'dynamicsPressureOpacityCurve'];
  function nativePencilCurve(p, key) {
    const curve = p[key], array = curve && curve.points, text = array && array['NS.objects'];
    if (curve?.__class !== 'ValkyrieMagnitudinalCurve' || array?.__class !== 'NSMutableArray' ||
        !Array.isArray(text) || text.length < 3 || text.length > 64 ||
        text[0] !== BLEED_START || text[1] !== BLEED_END) return null;
    const points = [[0,0], [1,1]], seen = new Set();
    for (let i = 2; i < text.length; i++) {
      const point = bleedPoint(text[i]);
      if (!point || seen.has(point[0])) return null;
      seen.add(point[0]);
      points.push(point);
    }
    return {text, points};
  }
  function restorePencilCurves(layer, p, restore) {
    for (const key of PC_PENCIL_CURVES) {
      const curve = nativePencilCurve(p, key);
      if (!curve) continue;
      if (key !== 'dynamicsPressureOverall') {
        const size = key === 'dynamicsPressureSizeCurve';
        if (!(size ? layer.pressureSize : layer.pressureOpacity)) continue;
        const pct = hsjModel.curveToInfluencePct(curve.points) ?? 100;
        const projected = (Math.fround(pct / 100 - 1) + 1) * 100;
        const actual = size ? layer.bruPressureSizeInfluence : layer.bruPressureFlowInfluence;
        if (projected !== actual) continue;
      }
      // Keep endpoints first and all interior points in their native order.
      // Never copy arbitrary object graphs or change the pressure switches.
      restore[key] = {points:{'NS.objects':curve.text.slice()}};
    }
  }

  // An export multiplier is not a Pencil edit. The BRU minimum is the
  // effective light-pressure diameter, not the native slider's lower bound.
  // Verify the unchanged physical layer before separating them again.
  function pencilSizeForExport(layer, p, opts, restore) {
    const {native, baseline, sizeValid} = layer._pcScalar;
    if (sizeValid !== true ||
        !['sizePx','minSizeRatio','maxSizePx','pressureSize','pressure'].every(k => layer[k] === baseline[k]) ||
        !['paintSize','minSize','maxSize'].every(k => p[k] === native[k])) return;
    const range = procreate.nativeSizeRange(p);
    const full = procreate.nativeSizeDiameter(range, 1), round = p.shapeRoundness;
    if (!(full > 0 && range.high > range.low && range.slider > 0 && range.slider <= 1)) return;
    if (restore.paintSize !== undefined) {
      // The generic roundness was fitted against BRU's floor, before the
      // native bounds were restored. Respect the current BRU ellipse.
      if (Number.isFinite(round) && round >= 0 && round <= 1 &&
          Math.abs(100 * procreate.nativeSizeDiameter(range, round) / full - layer.roundness) < 1e-4)
        restore.shapeRoundness = round;
      return;
    }
    const strength = p.dynamicsPressureSize, speed = p.dynamicsPressureSizeSpeed;
    if (!Number.isFinite(opts.sizeScale) || opts.sizeScale <= 0 || opts.sizeScale === 1 ||
        !layer.pressureSize || !(layer.minSizeRatio < 0.999) ||
        !Number.isFinite(strength) || strength <= 0.05 || strength > 1 ||
        !Number.isFinite(speed) || speed < 0 || speed > 1 ||
        Math.abs(procreate.nativeSizeDiameter(range, 1 - strength) / full - layer.minSizeRatio) > 1e-6) return;
    // Size can still be changed by a parent's secondary-brush alias.
    const diameter = clampScaledSize(layer.sizePx * opts.sizeScale, layer.sizePx);
    return {diameter, floor:range.low * 256 / full, strength, speed};
  }

  function sameNativeGeometry(a, b) {
    return ['minSize','maxSize','paintSize','plotSpacing'].every(k =>
      Number.isFinite(a?.[k]) && a[k] === b?.[k]);
  }

  // Geometry by itself cannot tell two same-sized tips apart. Also reject
  // contradictory native blend and Pencil settings when the scalar copy
  // carries them. A missing group is not evidence of an edit.
  function toolArchiveMatches(scalar, native) {
    if (!sameNativeGeometry(scalar.native, native)) return false;
    return [1, 5, 6].every(i => {
      const record = scalar.render?.[i];
      if (record == null) return true;
      const keys = PC_RENDER_GROUPS[i].keys;
      return Array.isArray(record.values) && record.values.length === keys.length &&
        keys.every((key, j) => record.values[j] === (native[key] ?? null));
    });
  }

  // A spacing change or explicit pressure-off rebuild can accompany a
  // blend edit. Recover only tool memory, never the pressure channels.
  function editedModeTools(layer, opts) {
    const scalar = layer._pcScalar, controls = scalar.render?.[1]?.controls;
    const previous = controls?.[1], mode = layer.bruDualBlendMode, read = layer._rawState?.bruDualBlendMode;
    const names = ir.DUAL_BLEND.BRU_NAMES;
    const child = layer.dualSubBrush, saved = layer._nativeArchiveBackup;
    const override = Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0;
    const pressureOff = opts.pressure === false;
    if (!scalar.spacingValid || (!pressureOff && !override && layer.spacingPct === scalar.baseline.spacingPct) ||
        layer.spacingPct !== layer._rawState?.spacingPct || layer._bruSmudgeAmountField !== layer.smudgeOn ||
        !layer.dualOn || !layer.bruDualEnabled || !child?._nativeArchiveBackup ||
        !Number.isInteger(mode) || mode === previous || !names[mode] || names[mode] === 'linearHeight' ||
        !Number.isInteger(previous) || !names[previous] || controls[0] !== names[previous] || controls[2] !== true ||
        (read !== previous && read !== mode) || layer.dualBlendMode !== names[read] ||
        (saved.state.dualMode !== undefined && saved.state.dualMode !== previous)) return null;
    // Ignore output-only switches for the identity check, not the writer.
    const check = {...opts, spacingOverride:undefined};
    if (pressureOff) {
      check.pressure = undefined;
      if (scalesPair(opts)) check.sizeScale = undefined;
    }
    // The parsed selector can be the old one (a live edit) or the new one
    // (a reimport). Detect any other edit before rebasing f17 for proof only.
    if (!allowNativeProcreateRestore(check) ||
        layer._rawBrushState !== util.brushFingerprint({...layer, bruDualBlendMode:read})) return null;
    for (const b of [layer, child]) {
      const tip = b._rawTipPng || b.tip?.raw, raw = b._nativeArchiveBackup.archive;
      const ps = readPcScalar(tip), chunk = b._pcScalar?.chunk;
      if (!ps || !chunk || ps.chunk.buffer !== chunk.buffer || ps.chunk.byteOffset !== chunk.byteOffset ||
          !raw || raw.buffer !== tip.buffer || raw.byteOffset < tip.byteOffset ||
          raw.byteOffset + raw.byteLength > tip.byteOffset + tip.byteLength ||
          util.md5(tip).toUpperCase() !== b.oldTexId) return null;
      if (pressureOff && !sameNativeGeometry(ps.native, b._pcScalar.native)) return null;
      if (b === layer && (!ps.spacingValid || ps.baseline.spacingPct !== scalar.baseline.spacingPct ||
          ps.render?.[1]?.controls?.[1] !== previous)) return null;
    }
    const beforeMode = {...layer, bruDualBlendMode:previous};
    const original = {...beforeMode, spacingPct:scalar.baseline.spacingPct};
    // A valid PNG checksum alone cannot distinguish swapped archives.
    // Require two independent native ranges for this additional path.
    if (pressureOff && (!verifiedScaleLayer({...layer, spacingPct:original.spacingPct}, true) ||
        !verifiedScaleLayer(child, true) || sameNativeGeometry(scalar.native, child._pcScalar.native))) return null;
    if (eligibleNativeArchive(original, check, true) !== saved.archive) return null;
    return legacyRenderSettings(beforeMode, pressureOff ? {...check, forceRebuild:true} : opts);
  }
  function restoreNativeLayerSettings(layer, opts, restore, smoothing) {
    const saved = layer._nativeArchiveBackup, tip = layer._rawTipPng || layer.tip?.raw;
    // Pixel-identical helper layers are not interchangeable. Both chunks
    // must belong to this physical tip before testing its full fingerprint.
    const owns = data => data && tip && data.buffer === tip.buffer && data.byteOffset >= tip.byteOffset &&
      data.byteOffset + data.byteLength <= tip.byteOffset + tip.byteLength;
    if (!saved?.hasLayerSettings || !owns(saved.archive) || !owns(layer._pcScalar.chunk) ||
        !Number.isInteger(saved.state?.canvas) || bruCanvasMode(layer) !== saved.state.canvas) return;
    // Validate before the export-only pressure and size overrides. Only
    // spacing may be rebased for the check, not an opacity or blend edit.
    const check = {...opts,forceRebuild:true,pressure:undefined,sizeScale:undefined};
    const p = legacyRenderSettings(layer, check);
    restoreNativeColorSplit(layer, p, check, tip, restore);
    if (!p) {
      const tools = editedModeTools(layer, opts);
      if (tools) restoreNativeTools(layer, tools, restore);
      return;
    }
    if (hasNativeThreshold(p)) {
      restore.alphaThreshold = p.alphaThreshold;
      restore.alphaThresholdAmount = p.alphaThresholdAmount;
    }
    // Recheck the projected BRU value after handling field presence. This
    // does not affect the separate Pencil pressure/smoothing override.
    if (hasNativeStabilization(p) && smoothing === Math.fround(Math.max(p.plotSmoothing, p.plotMovingAverageStabilization))) {
      restore.plotSmoothing = p.plotSmoothing;
      restore.plotMovingAverageStabilization = p.plotMovingAverageStabilization;
    }
    // A re-signed foreign archive can otherwise put the main tool values
    // into Sub01. Compare native scalars before applying any export scale.
    const ps = layer._pcScalar;
    if (opts.pressure !== false || !ps.sizeValid || !ps.spacingValid || toolArchiveMatches(ps, p))
      restoreNativeTools(layer, p, restore);
    // Both Pencil projections must belong to the original, intact tip.
    if (opts.pressure !== undefined || opts.pressureCurve !== undefined || opts.pressureCurves !== undefined ||
        layer.pressureCurve !== undefined || layer.procreatePressureCurves !== undefined ||
        util.md5(tip).toUpperCase() !== layer.oldTexId) return;
    if (saved.hasPencilCurve && (layer.pressureSize || layer.pressureOpacity)) restorePencilCurves(layer, p, restore);
    return pencilSizeForExport(layer, p, opts, restore);
  }
  function restoreNativeTools(layer, p, restore) {
    if (hasNativeEraseTool(p)) {
      restore.eraseSize = p.eraseSize;
      restore.eraseOpacity = p.eraseOpacity;
    }
    // A genuine paint brush may itself have entered BRU's mix mode.
    // Only restore tool memory for its unchanged f103/f104 projection;
    // never derive that memory from the mix or change the paint engine.
    if (hasNativeSmudgeTool(p)) {
      // 旧文件可能启用了混色，新导出的载墨画笔仅保留强度。
      const active = p.dynamicsMix >= 0.5 && (layer.smudgeOn || !loadedProcreatePaint(p));
      const dormant = p.dynamicsMix > 0 && !active;
      const strengthMatches = active
        ? layer.smudgeAmount === (1 - Math.fround(1 - p.dynamicsMix))
        : dormant
          ? (layer._bruSmudgeAmountField === true && Math.abs((layer.smudgeAmount || 0) - p.dynamicsMix) <= 1e-5)
          : layer.smudgeAmount === 0;
      if (layer.smudgeOn === active &&
          (layer._bruSmudgeAmountField === active || (dormant && layer._bruSmudgeAmountField === true)) &&
          strengthMatches) {
        restore.smudgeSize = p.smudgeSize;
        restore.smudgeOpacity = p.smudgeOpacity;
        restore.dynamicsSmudgeAccumulation = p.dynamicsSmudgeAccumulation;
      }
    }
  }

  function restoreRenderSettings(brush, saved, opts, restore, keepSize, source) {
    if (!Array.isArray(saved)) return;
    // 32-, 34- and 35-group records lack only rotation or position inputs.
    // Verify the physical layer before export-only size/pressure changes;
    // the writer still applies both changes to the output.
    const legacy = [32, 34, 35].includes(saved.length) && (opts.pressure !== undefined || (opts.sizeScale || 1) !== 1)
      ? legacyRenderSettings(source || brush, {...opts, forceRebuild:true, pressure:undefined, sizeScale:undefined})
      : [5, 11, 12, 13, 20, 29, 32, 34, 35].includes(saved.length) && legacyRenderSettings(brush, opts);
    let pencilOff = opts.pressure === false;
    PC_RENDER_GROUPS.forEach(function (group, i) {
      if (renderOverridden(group, brush, opts, keepSize)) return;
      if (group.bleed && brush.procreatePressureCurves &&
          brush.procreatePressureCurves.dynamicsPressureBleedCurve !== undefined) return;
      const fromArchive = legacy && i >= saved.length;
      const record = saved[i];
      if (!fromArchive && (!record || !Array.isArray(record.controls) ||
          record.controls.length !== group.controls.length)) return;
      const values = fromArchive ? group.keys.map(k =>
        Number.isFinite(legacy[k]) || (group.bool && typeof legacy[k] === 'boolean') ? legacy[k] : null) : record.values;
      if (!Array.isArray(values) || values.length !== group.keys.length || invalidRenderValues(group, values)) return;
      if (!fromArchive && !renderControlValues(brush, group).every((v, j) => v === record.controls[j])) {
        if (group.pressureTaper && brush.taperOn === false && record.controls[0] === true && Number.isFinite(values[0])) {
          pencilOff = true;
        }
        return;
      }
      if (group.stampRotation && (brush._pcStampConflict || brush.angleJitterDeg !== 180 ||
          !(values[0] > 1))) return;
      const scale = group.position && !fromArchive ? record.scale : undefined;
      if (group.position && !matchesPlotProjection(brush, values, fromArchive ? legacy.shapeCount : record.shapeCount, scale)) return;
      if ((group.position || group.stampRotation) && !fromArchive &&
          (!record.tip || record.tip !== stampTipSignature(brush.tip))) return;
      // A later, explicit BRU pressure switch (f36 or f47) or export
      // override releases the one-way guard. It cannot invent a strength.
      if (group.pressureTaper && !fromArchive && record.pencilOff === true && values[0] === 0 &&
          opts.pressure !== true && brush._pcScalar.baseline.pressure === false &&
          brush.pressureSize === false && brush.pressureOpacity === false) pencilOff = true;
      group.keys.forEach(function (key, j) {
        const v = values[j];
        if (Number.isFinite(v) || typeof v === 'boolean') restore[key] = scale === undefined ? v : v * scale;
      });
      if (group.bleed && Number.isFinite(values[0])) {
        const point = fromArchive ? nativeBleedPoint(legacy) : record.bleedPoint;
        if (bleedPoint(point)) restore.dynamicsPressureBleedCurve = {points:{'NS.objects':[BLEED_START, BLEED_END, point]}};
      }
    });
    if (pencilOff) Object.assign(restore, PC_PENCIL_TAPER_OFF);
  }
  // Independent native settings, stamped against the quantized BRU.
  function readPcScalar(bytes) {
    if (!bytes || !png.isPng(bytes)) return null;
    for (let at = 8; at + 12 <= bytes.length;) {
      const n = util.u32(bytes, at), end = at + n + 12, type = util.ascii(bytes, at + 4, 4);
      if (end > bytes.length || type === 'IEND') return null;
      if (type === 'bcPS') {
        if (n > 8192 || util.u32(bytes, end - 4) !== util.crc32(bytes, at + 4, end - 4)) return null;
        try {
          const data = JSON.parse(util.utf8Decode(bytes.subarray(at + 8, end - 4)));
          if (data.version !== 1 || !data.native || !data.baseline) return null;
          for (const key of ['paintSize', 'minSize', 'maxSize', 'plotSpacing'])
            if (!Number.isFinite(data.native[key]) || data.native[key] < 0 || data.native[key] > 100) return null;
          for (const key of ['sizePx', 'minSizeRatio', 'maxSizePx', 'spacingPct'])
            if (!Number.isFinite(data.baseline[key])) return null;
          if (typeof data.baseline.pressureSize !== 'boolean' || typeof data.baseline.pressure !== 'boolean') return null;
          data.chunk = bytes.subarray(at, end);
          return data;
        } catch (_) { return null; }
      }
      at = end;
    }
    return null;
  }

  // Raw assets of a Procreate dual brush whose secondary was baked into the BRU tip.
  const PC_DUAL_CHUNK = 'bcPD';
  const PC_DUAL_MAX = 32 * 1024 * 1024;
  function dualBridgeRead(bytes) {
    if (!bytes || !png.isPng(bytes)) return null;
    for (let at = 8; at + 12 <= bytes.length;) {
      const n = util.u32(bytes, at), end = at + n + 12;
      if (end > bytes.length || util.ascii(bytes, at + 4, 4) === 'IEND') return null;
      if (util.ascii(bytes, at + 4, 4) === PC_DUAL_CHUNK) {
        if (n < 12 || n > PC_DUAL_MAX || util.u32(bytes, at + 8) !== 1 ||
            util.u32(bytes, end - 4) !== util.crc32(bytes, at + 4, end - 4)) return null;
        const len = util.u32(bytes, at + 12);
        if (len > 4096 || 16 + len >= n + 8) return null;
        try {
          const state = JSON.parse(util.utf8Decode(bytes.subarray(at + 16, at + 16 + len)));
          if (!state || typeof state.fingerprint !== 'string') return null;
          return { state, archive: bytes.subarray(at + 16 + len, end - 4), chunk: bytes.subarray(at, end) };
        } catch (_) { return null; }
      }
      at = end;
    }
    return null;
  }
  function dualBridgePresent(bytes) {
    if (!bytes || !png.isPng(bytes)) return false;
    for (let at = 8; at + 12 <= bytes.length;) {
      const n = util.u32(bytes, at), type = util.ascii(bytes, at + 4, 4);
      if (type === PC_DUAL_CHUNK) return true;
      if (type === 'IEND' || at + n + 12 > bytes.length) break;
      at += n + 12;
    }
    return false;
  }
  function dualBridgeState(brush) {
    const b = (brush._bruDepthAsUi || brush._procreateDualDepthUi) && brush.hasTexture ? Object.assign({}, brush, { textureDepth: 1 - brush.textureDepth }) : brush;
    // Existing bcPA/bcPD fingerprints predate pressure HSV. Keep their
    // layout and verify these three controls separately before restoration.
    const ignored = new Set(['name', 'sizePx', 'source', 'pkgId', 'bruUuid', 'enabled', 'tipSource', 'oldTexId', 'textureCanvasSpace',
      'colorPressureHue', 'colorPressureSaturation', 'colorPressureBrightness']);
    const normalized = withExportSettings(b, {}), state = {};
    Object.keys(normalized).forEach(function (key) {
      if (key[0] !== '_' && !ignored.has(key)) state[key] = normalized[key];
    });
    state.bridgeTextureBytes = b._rawBruTexture;
    state.bridgeGrainPixels = b._grainRgba;
    state.bridgePatternPixels = b._patternPixels;
    // Buffer and Uint8Array represent the same bytes at Node entry points.
    // Canonicalize without copying pixels so the writer and a file read agree.
    function canonical(v) {
      if (v instanceof Uint8Array && !(v instanceof Uint8ClampedArray)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
      if (!v || typeof v !== 'object' || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return v;
      if (Array.isArray(v)) return v.map(canonical);
      const out = {};
      Object.keys(v).forEach(function (key) {
        // v2.8.172 及以前的 BRU 读取器没有这四项。中性值沿用旧指纹，
        // 非零抖动和翻转仍参与比较，避免覆盖用户的实际修改。
        if (key === 'roundnessJitterPct' && v[key] === 0) return;
        if ((key === 'flipXJitter' || key === 'flipYJitter' || key === 'textureOffsetJitter') && v[key] === false) return;
        out[key] = canonical(v[key]);
      });
      return out;
    }
    return util.md5(util.utf8Encode(util.brushFingerprint(canonical(state))));

  }
  // Library references describe one physical layer. Pair resolution attaches
  // link metadata and a child after parsing, neither changes this layer.
  function libraryBridgeState(brush) {
    const layer = Object.assign({}, brush);
    for (const key of ['dualOn','dualTip','dualBrush','dualSubBrush','bruDualRefUuid','bruDualEnabled','bruDualBlendMode','dualBlendMode','bruLinkInfo','bruLinkTemplate','embeddedTips','dualSubName','bruVersion']) delete layer[key];
    return dualBridgeState(layer);
  }
  const PC_ARCHIVE_CHUNK = 'bcPA';
  const PC_ARCHIVE_MAX = 4 * 1024 * 1024;
  function archiveLayerPrefix(b, version) {
    let normalized = b;
    if (version === 2 && b.tip && b.tip.rgba) {
      normalized = Object.assign({}, normalized, {tip:{w:b.tip.w, h:b.tip.h, rgba:b.tip.rgba}});
    }
    if (b.dynamicsControlAngle === undefined && (b.bruRotationMode || 0) > 0) {
      normalized = Object.assign({}, normalized, {dynamicsControlAngle:({1:6,2:5,3:2})[b.bruRotationMode]});
    }
    return libraryBridgeState(normalized) + ':' + String(b.sizePx) + ':';
  }

  const PC_PREVIEW_MAX = 2 * 1024 * 1024;
  function validNativePreview(bytes) {
    if (!bytes || bytes.length > PC_PREVIEW_MAX || !procreateGrainPng(bytes)) return false;
    const width = util.u32(bytes, 16), height = util.u32(bytes, 20);
    if (width > 2048 || height > 2048 || width * height > 4 * 1024 * 1024) return false;
    const previewCache = util._pixelHashCache;
    if (previewCache && previewCache.has(bytes)) return previewCache.get(bytes);
    for (let at = 8; at + 12 <= bytes.length;) {
      const n = util.u32(bytes, at), end = at + n + 12;
      if (end > bytes.length || util.u32(bytes, end - 4) !== util.crc32(bytes, at + 4, end - 4)) {
        if (previewCache) previewCache.set(bytes, false);
        return false;
      }
      if (util.ascii(bytes, at + 4, 4) === 'IEND') {
        if (end !== bytes.length) {
          if (previewCache) previewCache.set(bytes, false);
          return false;
        }
        try {
          png.decode(bytes);
          if (previewCache) previewCache.set(bytes, true);
          return true;
        } catch (_) {
          if (previewCache) previewCache.set(bytes, false);
          return false;
        }
      }
      at = end;
    }
    if (previewCache) previewCache.set(bytes, false);
    return false;
  }
  function readNativeArchive(bytes) {
    if (!bytes || !png.isPng(bytes)) return null;
    for (let at=8; at+12<=bytes.length;) {
      const n=util.u32(bytes,at), end=at+n+12, type=util.ascii(bytes,at+4,4);
      if (end>bytes.length || type==='IEND') return null;
      if (type===PC_ARCHIVE_CHUNK) {
        if (n<12 || n>PC_ARCHIVE_MAX || util.u32(bytes,end-4)!==util.crc32(bytes,at+4,end-4)) return null;
        const version=util.u32(bytes,at+8), len=util.u32(bytes,at+12);
        if ((version!==1 && version!==2) || len>2048) return null;
        const start=version===2 ? at+20 : at+16;
        const archiveLength=version===2 ? util.u32(bytes,at+16) : end-4-(start+len);
        if (start+len+archiveLength>end-4 || !archiveLength || (version===1 && start+len+archiveLength!==end-4)) return null;
        try { const state=JSON.parse(util.utf8Decode(bytes.subarray(start,start+len)));
          if (!state || typeof state.fingerprint!=='string') return null;
          const archive=bytes.subarray(start+len,start+len+archiveLength);
          const native = util.ascii(archive,0,6)==='bplist' && procreate.validatedNativeParams(archive);
          if (!native) return null;
          const thumb=version===2 ? bytes.subarray(start+len+archiveLength,end-4) : null;
          const hasColorSplit = hasNativeColorSplit(native);
          const hasPencilCurve = PC_PENCIL_CURVES.some(key => nativePencilCurve(native, key));
          return {state,archive,thumbnail:validNativePreview(thumb) ? thumb : null,chunk:bytes.subarray(at,end),
            hasColorSplit, hasPencilCurve, hasLayerSettings:hasPencilCurve || hasColorSplit ||
              (native.shapeRoundness >= 0 && native.shapeRoundness < 1) ||
              (native.dynamicsPressureSize > 0.05 && Number.isFinite(native.dynamicsPressureSizeSpeed)) ||
              hasNativeThreshold(native) || hasNativeStabilization(native) ||
              hasNativeEraseTool(native) || hasNativeSmudgeTool(native)};
        } catch (_) {return null;}
      }
      at=end;
    }
    return null;
  }
  // f122 is a BRU index, not a Procreate index. Resolve its actual name:
  // reversing a many-to-one approximation can turn Lighten into Screen.
  function procreateModeFromBru(value) {
    return ir.DUAL_BLEND.toProcreateCode(ir.DUAL_BLEND.BRU_NAMES[value]);
  }
  function editedArchiveDualMode(brush, state) {
    if (!state.link) return undefined;
    // Older native archives recorded the original f122 in the render sidecar.
    const render = brush._pcScalar && brush._pcScalar.render;
    const controls = render && render[1] && render[1].controls;
    const raw = brush._rawState || {};
    const previous = state.dualMode ?? (controls && controls[1]) ?? raw.bruDualBlendMode;
    const current = brush.bruDualBlendMode;
    if (Number.isInteger(current) && current !== previous) {
      return procreateModeFromBru(current);
    }
    if (brush.dualBlendMode === raw.dualBlendMode || brush.dualBlendMode === undefined) return undefined;
    const mode = brush.dualBlendMode;
    return typeof mode === 'number' ? Math.min(30, Math.max(0, Math.round(mode))) :
      procreate.dualBlendCodes[String(mode).toLowerCase().replace(/[^a-z]/g, '')] || 0;
  }
  function allowNativeProcreateRestore(opts) {
    return opts.fidelity !== false && !opts.forceRebuild && !opts.noTextureBake &&
      opts.pressure === undefined && !(opts.spacingOverride > 0) && (opts.sizeScale === undefined || opts.sizeScale === 1) &&
      !(opts.fgBgDyn > 0) && opts.grainBake !== false && opts.grainMode !== 'tip' &&
      ['scatter','textureDepth','minSizeRatio','minOpacityRatio','flowPct','pressureCurve','pressureCurves','prop18'].every(k => opts[k] === undefined);
  }
  function bruPressureHSV(brush) {
    return pressureKeys.slice(0, 3).map(k => Number.isFinite(brush[k]) ? Math.fround(Math.max(0, Math.min(1, brush[k]))) : 0);
  }
  function changedPressureHSV(brush, state, archive, decoded) {
    // Old backups use the same linear transfer for these channels. Compare
    // effective strengths, not signed/out-of-range native values, so an
    // untouched preset keeps its original precision, curves and assets.
    const before = Array.isArray(state.pressureHSV) && state.pressureHSV.length === 3 ? state.pressureHSV : null;
    const raw = before ? null : decoded || plist.unarchive(archive);
    const changes = {};
    bruPressureHSV(brush).forEach((value, i) => {
      const key = 'dynamicsPressure' + pressureAxes[i];
      const previous = before ? before[i] : Math.fround(Math.max(0, Math.min(1, Number(raw[key]) || 0)));
      if (value !== previous) changes[key] = value;
    });
    return changes;
  }
  // The independent-layer writer copies these two controls directly (BRU
  // omits zero). A native grain backup must not undo later edits, including
  // clearing a formerly nonzero value. Never infer edits from a baked layer.
  function independentGrainEdit(brush) {
    const c = brush._procreateGrainChunk;
    if (!c || !c.grain || !c.targetSettings || !c.targetTextureMd5 || c.targetF123 === undefined ||
        !brush.hasTexture || !brush._rawBruTexture || c.targetTextureMd5 !== brush.texAssetId) return null;
    const p = c.params, changes = {}, previous = {};
    if (typeof p.textureOffsetJitter === 'boolean' && typeof brush.textureOffsetJitter === 'boolean' &&
        brush.textureOffsetJitter !== p.textureOffsetJitter) {
      previous.textureOffsetJitter = p.textureOffsetJitter;
      changes.textureOffsetJitter = brush.textureOffsetJitter;
    }
    const amount = brush.grainDepthJitter === undefined ? 0 : brush.grainDepthJitter;
    if (Number.isFinite(p.grainDepthJitter) && Number.isFinite(amount) && amount >= 0 && amount <= 1 &&
        Math.fround(amount) !== Math.fround(p.grainDepthJitter)) {
      previous.grainDepthJitter = Math.fround(p.grainDepthJitter) || undefined;
      changes.grainDepthJitter = amount;
    }
    if (!Object.keys(changes).length || util.md5(brush._rawBruTexture).toUpperCase() !== c.targetTextureMd5 ||
        brush._procreateGrainPixelState !== util.brushFingerprint({tip:brush.tip, grain:brush._grainRgba, pattern:brush._patternPixels})) return null;
    return {changes, previous};
  }

  // 这条路径的「原笔存档」和独立纸纹并非同一层。只允许整份双笔备份恢复，
  // 不用主笔旧档覆盖已编辑的画世界笔尖和副纸纹。旧版只在副图完全吻合时判定。
  function promotedSubPaper(brush) {
    const c = brush?._procreateGrainChunk;
    if (c?.targetSettings?.fromSubGrain === true) return true;
    const dual = brush?._procreateDualBridge;
    if (!dual || !c?.grain || !c.targetTextureMd5 || c.params.textureApplication !== 0 ||
        util.md5(c.grain).toUpperCase() === c.targetTextureMd5) return false;
    try {
      const sub = zip.read(dual.archive).filter(e => e.name === 'Sub01/Grain.png');
      return sub.length === 1 && sub[0].size <= PC_GRAIN_ASSET_MAX &&
        util.md5(sub[0].data()).toUpperCase() === c.targetTextureMd5;
    } catch (_) { return false; }
  }

  // BRU f12 is float32. Earlier exports stored the rounded whole-pixel
  // projection, which must remain recognisable for linked brush restores.
  function matchesProcreateMaximum(range, width) {
    const pixels = range.high * 256;
    return width === Math.fround(procreate.nativePixelValue(pixels)) || width === Math.round(pixels);
  }

  function eligibleNativeArchive(brush, opts, checkChild, displayName, spacedMode) {
    const saved=brush && brush._nativeArchiveBackup;
    if (typeof saved?.state?.fingerprint !== 'string' || !allowNativeProcreateRestore(opts) || promotedSubPaper(brush) ||
        (brush.bruDualRefUuid||null)!==(saved.state.link||null) || brush.bruDualEnabled!==saved.state.enabled) return null;
    if (saved.state.version !== undefined && saved.state.version !== 1 && saved.state.version !== 2) return null;
    let prefix = archiveLayerPrefix(brush, saved.state.version);
    let jitter;
    if (!saved.state.fingerprint.startsWith(prefix)) {
      jitter = independentGrainEdit(brush);
      if (!jitter) return null;
      prefix = archiveLayerPrefix({...brush, ...jitter.previous}, saved.state.version);
      if (!saved.state.fingerprint.startsWith(prefix)) return null;
    }
    if (checkChild && saved.state.link) {
      if (!brush.dualOn || !brush.dualSubBrush ||
          (brush.dualSubBrush.pkgId !== saved.state.link && brush.dualSubBrush.bruUuid !== saved.state.link) ||
          !eligibleNativeArchive(brush.dualSubBrush,opts,false) ||
          util.brushFingerprint({tip:brush.dualTip}) !== util.brushFingerprint({tip:brush.dualSubBrush.tip})) return null;
    }
    const name = String(displayName === undefined ? (brush.name || '') : displayName);
    const originalName = saved.state.fingerprint.slice(prefix.length);
    const previousName = brush._rawState && brush._rawState.name;
    const explicitRename = typeof previousName === 'string' && previousName !== name;
    const sameName = saved.state.nameHash ? util.md5(util.utf8Encode(name)) === saved.state.nameHash : name === originalName && !explicitRename;
    let mode = editedArchiveDualMode(brush, saved.state);
    const canvas = editedBruCanvas(brush, saved.state);
    try {
      let original;
      // bcPA normally shares its original f122 with bcPS. If the latter
      // was stripped, the newly parsed selector isn't evidence of the old
      // one. Project the verified native pair forward; never invert a tie
      // (e.g. both Procreate 18 and 19 produce BRU Darken).
      if (mode === undefined && checkChild && saved.state.link && saved.state.enabled === true &&
          saved.state.dualMode === undefined && !brush._pcScalar && brush.source === 'bru') {
        for (const layer of [brush, brush.dualSubBrush]) {
          const tip = layer._rawTipPng || layer.tip?.raw, archive = layer._nativeArchiveBackup.archive;
          if (!tip || !archive || archive.buffer !== tip.buffer || archive.byteOffset < tip.byteOffset ||
              archive.byteOffset + archive.byteLength > tip.byteOffset + tip.byteLength ||
              util.md5(tip).toUpperCase() !== layer.oldTexId) return null;
        }
        const current = brush.bruDualBlendMode, meta = brush._rawMeta;
        const fields = meta && pbScan(meta, 0, meta.length).filter(x => x.f === 122);
        // Normal may be omitted. Reject ambiguous or unsupported selectors.
        if (!fields || fields.length > 1 || (fields.length ? fields[0].w !== 0 || fields[0].value !== current : current !== 0) ||
            !Number.isInteger(current) || !ir.DUAL_BLEND.BRU_NAMES[current] || ir.DUAL_BLEND.BRU_NAMES[current] === 'linearHeight') return null;
        original = plist.unarchive(saved.archive);
        // The outer bcPA header alone cannot identify a transplanted
        // archive. Check the original filename and projected f12 as well.
        if (!original.name || sanitizeName(original.name, 0) !== originalName ||
            !matchesProcreateMaximum(procreate.nativeSizeRange(original), brush.maxSizePx)) return null;
        if (Number.isInteger(original.dualBlendMode) && ir.DUAL_BLEND.PROCREATE_NAMES[original.dualBlendMode] &&
            bru.dualBlendValue(original.dualBlendMode) !== current) mode = procreateModeFromBru(current);
      }
      const changes = changedPressureHSV(brush, saved.state, saved.archive, original);
      if (jitter) Object.assign(changes, jitter.changes);
      const clean = sameName && canvas === undefined && !Object.keys(changes).length;
      if (clean && mode === undefined) return saved.archive;
      // Older backups record only the cleaned BRU name. Preserve native punctuation
      // when it agrees with the original archive itself.
      const native = original || plist.unarchive(saved.archive);
      if (!sameName && (explicitRename || saved.state.nameHash || sanitizeName(name, 0) !== originalName || native.name !== name)) {
        changes.name = String(brush.name || '');
      }
      if ((mode !== undefined || canvas !== undefined) && native.alphaThreshold && hasNativeThreshold(native)) {
        // A blend edit can patch the otherwise intact archive directly.
        // Apply the same conservative conflict policy as the rebuilt path.
        changes.alphaThreshold = false;
        changes.alphaThresholdAmount = 0;
      }
      if (mode !== undefined) {
        changes.dualBlendMode = mode;
        if ('dualBlendModeExtended' in native) changes.dualBlendModeExtended = mode;
      }
      if (canvas !== undefined) {
        for (const key of ['blendMode', 'extendedBlend', 'extendedBlend2']) {
          if (key in native && native[key] !== canvas) changes[key] = canvas;
        }
      }
      // Patch geometry only on the actual backup. Defer a verified selector
      // change, never a rename, canvas, pressure or grain edit.
      if (spacedMode && clean && (original || (spacedMode.scaling && mode !== undefined))) {
        Object.assign(spacedMode.changes, changes);
        return saved.archive;
      }
      return Object.keys(changes).length ? bplist.patchKeyedArchive(saved.archive, changes) : saved.archive;
    } catch (_) { return null; }
  }
  function procreateGrainPng(bytes) {
    return bytes && bytes.length >= 45 && bytes.length <= PC_GRAIN_ASSET_MAX &&
      png.isPng(bytes) && util.u32(bytes, 8) === 13 && util.ascii(bytes, 12, 4) === 'IHDR' &&
      util.u32(bytes, 16) > 0 && util.u32(bytes, 16) <= 4096 &&
      util.u32(bytes, 20) > 0 && util.u32(bytes, 20) <= 4096 &&
      util.ascii(bytes, bytes.length - 8, 4) === 'IEND';
  }

  // A native Procreate preset may name a library texture without embedding its pixels.
  function procreateLibraryGrain(path) {
    return typeof path === 'string' && path.length > 0 && path.length <= 512 && path !== '$null';
  }

  function readProcreateGrainChunk(bytes) {
    if (!bytes || !png.isPng(bytes)) return null;
    for (let at = 8; at + 12 <= bytes.length;) {
      const size = util.u32(bytes, at);
      const end = at + size + 12;
      if (end > bytes.length || util.ascii(bytes, at + 4, 4) === 'IEND') return null;
      if (util.ascii(bytes, at + 4, 4) === PC_GRAIN_CHUNK) {
        const head = at + 8;
        if (size < PC_GRAIN_HEADER || util.u32(bytes, head) !== 1) return null;
        const paramsLength = util.u32(bytes, head + 4);
        const grainLength = util.u32(bytes, head + 8);
        const images = head + PC_GRAIN_HEADER + paramsLength;
        const payloadEnd = end - 4;
        if (paramsLength > 2048 || images + grainLength > payloadEnd) return null;
        const grain = bytes.subarray(images, images + grainLength);
        const shape = bytes.subarray(images + grainLength, payloadEnd);
        if ((grain.length && !procreateGrainPng(grain)) || (shape.length && !procreateGrainPng(shape)) ||
            util.u32(bytes, payloadEnd) !== util.crc32(bytes, at + 4, payloadEnd)) return null;
        try {
          const rawJson = JSON.parse(util.utf8Decode(bytes.subarray(head + PC_GRAIN_HEADER, images)));
          const params = procreate.grainArchiveScalars(rawJson);
          if (params.grainDepth === undefined) return null;
          if (!grain.length) {
            if (!procreateLibraryGrain(rawJson._bundledGrainPath)) return null;
            params.bundledGrainPath = rawJson._bundledGrainPath;
          }
          const noShape = rawJson && rawJson._noShape === true;
          const bundledShapePath = rawJson && typeof rawJson._bundledShapePath === 'string' && rawJson._bundledShapePath ? rawJson._bundledShapePath : undefined;
          return { grain: grain.length ? grain : null, shape, shapeInverted: rawJson._shapeInverted === true, params, noShape, bundledShapePath, targetF123: Number.isFinite(rawJson._bruF123) && rawJson._bruF123 >= 0 && rawJson._bruF123 <= 1 ? rawJson._bruF123 : undefined, targetTextureMd5: typeof rawJson._bruTextureMd5 === 'string' && /^[0-9a-f]{32}$/i.test(rawJson._bruTextureMd5) ? rawJson._bruTextureMd5.toUpperCase() : undefined, targetSettings: rawJson._bruSettings && typeof rawJson._bruSettings === 'object' ? rawJson._bruSettings : null, targetTextureAbsent: rawJson._bruTextureAbsent === true, chunk: bytes.subarray(at, end) };
        } catch (e) { return null; }
      }
      at = end;
    }
    return null;
  }

  /* 【第348轮（作者：Lead）】`bcMK` 标记 chunk 的读写。
     与 `bcPG` 分开：`bcPG` 背的是 grain 原图（大），`bcMK` 只背「源无 Shape」这个布尔事实（几十字节）。 */
  function buildMarkChunk(noShape, bundledShapePath, library) {
    if (!noShape && !bundledShapePath && !library) return null;
    const obj = {};
    if (noShape) obj._noShape = true;
    if (bundledShapePath) obj._bundledShapePath = bundledShapePath;
    if (library) obj.library = library;
    const payload = util.utf8Encode(JSON.stringify(obj));
    if (payload.length > PC_MARK_MAX) return null;
    const chunk = new Uint8Array(payload.length + 12);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, payload.length);
    chunk.set(util.utf8Encode(PC_MARK_CHUNK), 4);
    chunk.set(payload, 8);
    view.setUint32(chunk.length - 4, util.crc32(chunk, 4, chunk.length - 4));
    return chunk;
  }

  /* 从一个 Procreate 源笔刷推断标记（只在源确实没有 Shape 时产出）。 */
  function readProcreateMarkChunk(bytes) {
    if (!bytes || !png.isPng(bytes)) return null;
    for (let at = 8; at + 12 <= bytes.length;) {
      const size = util.u32(bytes, at);
      const end = at + size + 12;
      if (end > bytes.length || util.ascii(bytes, at + 4, 4) === 'IEND') return null;
      if (util.ascii(bytes, at + 4, 4) === PC_MARK_CHUNK) {
        const payloadEnd = end - 4;
        if (size > PC_MARK_MAX || util.u32(bytes, payloadEnd) !== util.crc32(bytes, at + 4, payloadEnd)) return null;
        try {
          const raw = JSON.parse(util.utf8Decode(bytes.subarray(at + 8, payloadEnd)));
          return {
            library: raw && raw.library && /^[0-9a-f]{32}$/.test(raw.library.fingerprint) &&
              (!raw.library.shapeRef || procreateLibraryGrain(raw.library.shapeRef)) &&
              (!raw.library.grainRef || procreateLibraryGrain(raw.library.grainRef)) &&
              (raw.library.shapeRef || raw.library.grainRef) ? {
                fingerprint:raw.library.fingerprint, version:raw.library.version, shapeRef:raw.library.shapeRef || null,
                grainRef:raw.library.grainRef || null, params:procreate.grainArchiveScalars(raw.library.params)
              } : null,
            noShape: !!(raw && raw._noShape === true),
            bundledShapePath: raw && typeof raw._bundledShapePath === 'string' && raw._bundledShapePath ? raw._bundledShapePath : undefined
          };
        } catch (e) { return null; }
      }
      at = end;
    }
    return null;
  }

  function procreateGrainState(brush) {
    const { tip, texAssetId, hasTexture, textureDepth, textureInverted, textureScale,
      textureBrightness, textureContrast, textureRotation, bruTextureBlendMode, bruShapeInverted } = brush;
    return util.brushFingerprint({ tip, texAssetId, hasTexture, textureDepth, textureInverted, textureScale,
      textureBrightness, textureContrast, textureRotation, grainRotationFollow: brush.grainRotationFollow, bruTextureBlendMode, bruShapeInverted });
  }

  function rememberProcreateGrain(brush, tipPng) {
    const carried = readProcreateGrainChunk(tipPng);
    if (!carried) return;
    brush._procreateGrainChunk = carried;
    brush._procreateGrainState = procreateGrainState(brush);
    brush._procreateGrainPixelState = util.brushFingerprint({tip:brush.tip, grain:brush._grainRgba, pattern:brush._patternPixels});
  }

  function unchangedProcreateGrain(brush) {
    const carried = brush._procreateGrainChunk;
    if (carried && !carried.grain && (brush.hasTexture || brush._rawBruTexture || brush._grainRgba ||
        brush._patternPixels || brush.texAssetId || brush.textureDepth > 0)) return null;
    return carried && brush._procreateGrainState === procreateGrainState(brush) ? carried : null;
  }
  /* 【第294轮（作者：Lead）】BRU 记录可以内嵌 **多张** PNG：主笔尖之后的「副笔尖 + 副笔纹理」。
     原生实测（珠宝装饰·金属勾线02/03、金边装饰05）：f121 里是两组 (纹理 md5, 副笔尖 md5)，
     记录尾部紧跟两张 PNG（副笔尖 11~21KB + 副笔纹理 806KB，后者与主纹理同图）。
     以前只写回 embeddedTips[0]，第二张被静默丢弃 → 画世界里副笔那层没有纹理，用户看到「转换后纹路没了」。
     现在按源顺序把全部内嵌 PNG 逐字节拼接写回；记录 +0x73 的长度本来就是整段长度，容器字段不用改。 */
  function bruEmbeddedSubPng(brush) {
    if (!brush || brush.source !== 'bru' || !brush.bruDualRefUuid) return undefined;
    const tips = brush.embeddedTips || [];
    if (!tips.length) return undefined;
    const parts = [];
    for (let i = 0; i < tips.length; i++) {
      const t = tips[i];
      if (t && t.raw && t.raw.length) { parts.push(new Uint8Array(t.raw)); continue; }
      if (t && t.rgba && t.w > 0 && t.h > 0 && t.rgba.length === t.w * t.h * 4) { parts.push(png.encode(t.w, t.h, t.rgba)); continue; }
      break;   /* 解不出来的那张之后不再拼，宁可少一段也不写坏 */
    }
    if (!parts.length) return undefined;
    if (parts.length === 1) return parts[0];
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].length;
    const out = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < parts.length; i++) { out.set(parts[i], at); at += parts[i].length; }
    return out;
  }

  /* 【第291轮（作者：Claude）R290-03】BRU 源双笔改「尺寸倍率」时，f121 里的副笔尺寸也按同倍率缩放。
     以前主笔 f8 放大了、f121 的副笔 f8 原样透传 → 描边类双笔（主笔 + 大一圈的深色副笔）框被主笔盖住消失。
     副笔的尺寸字段在 23 条原生 f121 里（楠 13 + 轻舟 10）全是 float32（wire 5），原位改 4 字节，长度不变，
     _rawMeta / bruLinkTemplate 其余字节逐字节保留。规则照主笔：f8×r（≤5000）、f9 同比例、
     f12 = max(新 f8, 原 f12)、f135 = f12/500、f136 = f8/f12；其它字段（f50 比例、f11 等）不动。 */
  function pbScan(buf, start, end) {
    const out = []; let i = start;
    const rv = function () { let s = 0, v = 0; for (;;) { if (i >= end) return -1; const c = buf[i++]; v += (c & 127) * Math.pow(2, s); if (!(c & 128)) return v; s += 7; if (s > 63) return -1; } };
    while (i < end) {
      const start = i, k = rv(); if (k < 0) break;
      const f = Math.floor(k / 8), w = k % 8;
      let off = i, value;
      if (w === 0) { value = rv(); if (value < 0) break; }
      else if (w === 5 || w === 1) { i += w === 5 ? 4 : 8; }
      else if (w === 2) { const len = rv(); if (len < 0) break; off = i; i += len; }
      else break;
      if (i > end) break;
      out.push({ f, w, start, off, len: i - off, end: i, value });
    }
    return out;
  }
  function scaleBruSubSizeInPlace(buf, start, end, ratio) {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const fl = {};
    pbScan(buf, start, end).forEach(function (x) { if (x.w === 5 && fl[x.f] === undefined) fl[x.f] = x.off; });
    if (fl[8] === undefined) return false;
    const get = function (f) { return dv.getFloat32(fl[f], true); };
    const set = function (f, v) { if (fl[f] !== undefined) dv.setFloat32(fl[f], v, true); };
    const w0 = get(8);
    if (!(w0 > 0)) return false;
    const w1 = Math.max(1, Math.min(5000, w0 * ratio));
    set(8, w1);
    if (fl[9] !== undefined) set(9, get(9) * (w1 / w0));
    const max0 = fl[12] !== undefined ? get(12) : 500;
    const max1 = Math.max(w1, max0 > 0 ? max0 : 500);
    set(12, max1);
    set(135, max1 / 500);
    set(136, w1 / max1);
    return true;
  }
  function scaleBruLinkTemplate(tpl, ratio) {
    if (!(tpl && tpl.length) || !(Math.abs(ratio - 1) > 1e-6)) return tpl;
    const out = new Uint8Array(tpl);
    return scaleBruSubSizeInPlace(out, 0, out.length, ratio) ? out : tpl;
  }
  function scaleBruF121InMeta(meta, ratio) {
    if (!(meta && meta.length) || !(Math.abs(ratio - 1) > 1e-6)) return meta;
    const f121 = pbScan(meta, 0, meta.length).filter(function (x) { return x.f === 121 && x.w === 2; })[0];
    if (!f121) return meta;
    const out = new Uint8Array(meta);
    return scaleBruSubSizeInPlace(out, f121.off, f121.off + f121.len, ratio) ? out : meta;
  }

  const pressureAxes = ['Hue', 'Saturation', 'Brightness', 'Secondary'];
  const pressureKeys = pressureAxes.map(axis => 'colorPressure' + axis);
  function nativePressureEdit(brush) {
    if (!brush || brush.source !== 'bru' || !brush._rawState) return undefined;
    let edit;
    for (const key of pressureKeys) {
      const value = brush[key];
      if (!Number.isFinite(value) || value < 0 || value > 1 || value === brush._rawState[key]) continue;
      if (!edit) edit = {};
      edit[key] = value;
    }
    return edit;
  }

  // The old bridge copied f110..114 plus f124 verbatim. A native Procreate
  // edit must replace the corresponding saved field, even when set to zero.
  // On an older export the three HSV channels were never written into the
  // archive: only a nonzero value or explicit disable proves an edit.
  function bridgedPressureEdit(brush, opts) {
    const raw = brush._params, ex = brush._bruExtra;
    if (brush.source !== 'procreate' || !raw || !ex) return undefined;
    const off = opts.pressure === false || (brush.colorDynamicsOn === false && brush._rawNormalized?.colorDynamicsOn === true);
    const edit = {};
    pressureAxes.forEach((axis, i) => {
      const v = raw['dynamicsPressure' + (i === 3 ? 'SecondaryColor' : axis)];
      if (!off && !Number.isFinite(v)) return;
      const value = off ? 0 : Math.max(0, Math.min(1, v));
      if (off || value || i === 3 || ex.mappedPressureHSV === true) edit[pressureKeys[i]] = value;
    });
    return edit;
  }

  function editedPressureFields(bytes, edit) {
    const fields = pbScan(bytes, 0, bytes.length);
    if (bytes.length && (!fields.length || fields[fields.length - 1].end !== bytes.length)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const raw = {};
    for (const field of fields) {
      if (field.f === 110 && field.w === 0) raw[field.f] = field.value;
      if (field.f >= 111 && field.f <= 114 && field.w === 5) raw[field.f] = view.getFloat32(field.off, true);
    }
    // f110 controls all four colour channels. f124 only disables opacity smoothing.
    const enable = !raw[110] && pressureKeys.some(k => edit[k] > 0);
    const replace = new Set(), extra = [];
    if (enable) {
      replace.add(110);
      extra.push(rawVarintField(110, 1));
    }
    pressureKeys.forEach((key, i) => {
      const field = i + 111;
      // Enabling one channel must not reactivate stored values on the other axes.
      if (edit[key] === undefined && !enable) return;
      const value = Math.fround(edit[key] || 0);
      if (!enable && value === (raw[110] ? Math.max(0, Math.min(1, raw[field] || 0)) : 0)) return;
      replace.add(field);
      if (!value) return;
      const strength = new Uint8Array(4);
      new DataView(strength.buffer).setFloat32(0, value, true);
      extra.push(util.concat([new Uint8Array(encodeBruVarint(field * 8 + 5)), strength]));
    });
    return fields.filter(x => !replace.has(x.f)).map(x => bytes.subarray(x.start, x.end)).concat(extra);
  }

  function nativeBruSubInkSource(brush) {
    const sub = brush.dualSubBrush, ref = brush._rawState?.bruDualRefUuid;
    const raw = brush._rawMeta, tpl = brush.bruLinkTemplate;
    if (brush.source !== 'bru' || sub?.source !== 'bru' || sub._rawMeta || !ref ||
        brush.bruDualRefUuid !== ref || sub._rawState?.pkgId !== ref || !raw?.length || !tpl?.length) return;
    const fields = pbScan(raw, 0, raw.length), link = fields.filter(x => x.f === 121);
    if (link.length !== 1 || link[0].w !== 2 || link[0].len !== tpl.length ||
        fields[fields.length - 1].end !== raw.length) return;
    for (let i = 0; i < tpl.length; i++) if (raw[link[0].off + i] !== tpl[i]) return;
    return tpl;
  }

  function bruV7DirectionOff(brush) {
    if (brush.source !== 'bru' || brush.bruVersion !== 8 || !brush._rawMeta?.length) return;
    const stillOff = layer => layer?.source === 'bru' && layer.bruVersion === 8 &&
      layer.bruProtoVer === 31 && layer._rawState?._bruModernRotationOff === true &&
      layer._rawState.bruLegacyDirection === true && layer.bruLegacyDirection === true &&
      layer.bruRotationMode === 0;
    const main = stillOff(brush);
    const sub = !!(brush.dualOn === true && brush._rawState?.bruDualEnabled === true &&
      stillOff(brush.dualSubBrush) && nativeBruSubInkSource(brush));
    return main || sub ? { main, sub } : undefined;
  }

  // 缺字段和非法值读回也可能像合法值。只采信与原始快照一致的单一合法 float32。
  // 保墨字段时使用当前值，不拿旧值盖过有效编辑；尺寸调用方另行检查几何是否未改。
  const nativeInkKeys = [[14, 'minOpacityRatio'], [26, 'bruSmallFlow']];
  const nativeBruWriteKeys = nativeInkKeys.concat([[9, '_bruNativeSmallWidth', 5000]]);
  const linkedInkKeys = nativeInkKeys.concat([[25, 'flowPct'], [51, 'minFlowRatio']]);
  function nativeBruFloatFields(brush, bytes, keys) {
    const out = {};
    if (brush.source !== 'bru' || !ArrayBuffer.isView(bytes) || !bytes.length) return out;
    const fields = pbScan(bytes, 0, bytes.length);
    if (!fields.length || fields[fields.length - 1].end !== bytes.length) return out;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (const [id, key, max = 1] of keys) {
      const value = brush[key];
      if (!Number.isFinite(value) || value < 0 || value > max) continue;
      const found = fields.filter(x => x.f === id);
      if (found.length !== 1 || found[0].w !== 5) continue;
      const original = view.getFloat32(found[0].off, true);
      if (original >= 0 && original <= max && original === brush._rawState?.[key]) out[key] = found[0];
    }
    return out;
  }

  function editEmbeddedPressure(meta, value, brush) {
    let inner = meta.bruLinkTemplate;
    if (!inner) return;
    // 合包复用原链接时副层不另走 makeBru。先原位改浮点，最后再按原生约定
    // 省略从非零改为零的 f14；f25/f26/f51 即使改为零也必须有各自的字段。
    const sub = brush.dualSubBrush, before = sub?._rawState;
    if (!meta.bruDualSubBrush && before && linkedInkKeys.some(([, key]) => sub[key] !== before[key])) {
      const fields = nativeBruFloatFields(sub, nativeBruSubInkSource(brush), linkedInkKeys);
      const edits = Object.keys(fields).filter(key => sub[key] !== before[key]);
      if (edits.length) {
        inner = new Uint8Array(inner);
        const view = new DataView(inner.buffer);
        for (const key of edits) view.setFloat32(fields[key].off, sub[key], true);
        if (edits.includes('minOpacityRatio') && sub.minOpacityRatio === 0) {
          const alpha = fields.minOpacityRatio;
          inner = util.concat([inner.subarray(0, alpha.start), inner.subarray(alpha.end)]);
        }
      }
    }
    if (inner === meta.bruLinkTemplate && value === undefined) return;
    if (value !== undefined) {
      const parts = editedPressureFields(inner, value);
      if (!parts) return;
      inner = util.concat(parts);
    }
    meta.bruLinkTemplate = inner;
    if (!meta._rawMeta) return;
    const bytes = meta._rawMeta, fields = pbScan(bytes, 0, bytes.length);
    const links = fields.filter(x => x.f === 121 && x.w === 2);
    if (links.length !== 1 || fields[fields.length - 1].end !== bytes.length) return;
    const link = links[0];
    const prefix = new Uint8Array(encodeBruVarint(121 * 8 + 2).concat(encodeBruVarint(inner.length)));
    meta._rawMeta = util.concat([bytes.subarray(0, link.start), prefix, inner, bytes.subarray(link.end)]);
  }

  /* 【第296轮（作者：Lead）】从原始 meta 里读 f7（笔尖图名字）——判据必须是源文件里的真值。 */
  function readMetaField7(meta) {
    if (!meta || !meta.length) return null;
    try {
      let i = 0;
      const n = meta.length;
      const rv = function () { let v = 0, sh = 0; for (;;) { if (i >= n) return -1; const x = meta[i++]; v += (x & 127) * Math.pow(2, sh); if (!(x & 128)) return v; sh += 7; if (sh > 63) return -1; } };
      while (i < n) {
        const tag = rv(); if (tag < 0) break;
        const f = Math.floor(tag / 8), w = tag % 8;
        if (w === 0) { if (rv() < 0) break; }
        else if (w === 5) i += 4;
        else if (w === 1) i += 8;
        else if (w === 2) {
          const len = rv(); if (len < 0 || i + len > n) break;
          if (f === 7) {
            let out = '';
            for (let k = i; k < i + len; k++) out += String.fromCharCode(meta[k]);
            return out;
          }
          i += len;
        } else break;
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  /* 【第297轮（作者：Lead）】源 BRU 记录的字段号集合（顶层 / f121 副笔子消息各一份）。
     用途：brushset 只能带「有 Procreate 对等位的参数」，源里**压根没有**的字段（f29/f32/f33/f35/f80/f87/f119/f120/f158）
     在转回 BRU 时会被写侧按默认值凭空写出——实测第296轮 C（brushset 往返）主笔多出 f33=100/f35=51，
     App 里「亮度 51 / 对比度 100」把纹理明暗差压平，这就是用户看到的「均匀色块」。
     记下存在性，转回时只写源里真有的字段，语义与原生「不写=取缺省」一致。 */
  function bruFieldNumberSet(meta) {
    if (!meta || !meta.length) return undefined;
    const out = Array.from(new Set(pbScan(meta, 0, meta.length).map(x => x.f)));
    return out.length ? out : undefined;
  }
  function bruSubFieldNumberSet(meta) {
    if (!meta || !meta.length) return undefined;
    const f121 = pbScan(meta, 0, meta.length).filter(function (x) { return x.f === 121 && x.w === 2; })[0];
    if (!f121) return undefined;
    return bruFieldNumberSet(meta.subarray(f121.off, f121.off + f121.len));
  }
  /* 写侧对这些字段有「不写 = 取缺省」的约定，因此可以安全地按源存在性省略。
     只登记这一类；f8/f9/f12 这种必写字段永远不进这张表。 */
  const BRU_OPTIONAL_FIELDS = [29, 32, 33, 35, 51, 65, 80, 83, 87, 95, 115, 119, 120, 158];
  function bruAbsentFields(fieldSet) {
    if (!Array.isArray(fieldSet) || !fieldSet.length) return undefined;
    const have = new Set(fieldSet);
    const out = BRU_OPTIONAL_FIELDS.filter(function (f) { return !have.has(f); });
    return out.length ? out : undefined;
  }
  /* 该字段在源 BRU 里是否「本来就没有」——只对 BRU_OPTIONAL_FIELDS 内的字段成立。 */
  function hasAbsent(brush, field) {
    if (!brush || BRU_OPTIONAL_FIELDS.indexOf(field) < 0) return false;
    if (Array.isArray(brush._bruAbsentFields) && brush._bruAbsentFields.indexOf(field) >= 0) return true;
    if (Array.isArray(brush._bruFieldSet) && brush._bruFieldSet.length) return brush._bruFieldSet.indexOf(field) < 0;
    return false;
  }
  /* 把源字段集合挂到 brushset 条目上（procreate.js 的 brushConvBruExtra 会写进 archive）。 */
  function attachBruFieldSets(b) {
    if (!b || b.source !== 'bru' || !b._rawMeta) return b;
    let out = b;
    if (out._bruExportFieldSet === undefined) {
      const fs1 = bruFieldNumberSet(out._rawMeta);
      if (fs1) out = Object.assign({}, out, { _bruExportFieldSet: fs1 });
    }
    if (out._bruExportSubFieldSet === undefined) {
      const fs2 = bruSubFieldNumberSet(out._rawMeta);
      if (fs2) out = Object.assign({}, out, { _bruExportSubFieldSet: fs2 });
    }
    return out;
  }

  /* 【第297轮（作者：Lead）】副笔纹理 PNG。
     源 BRU 的副笔记录尾部有**两张**内嵌图：副笔尖 + 副笔纹理（第295轮已把「两张都写回」修进 bruEmbeddedSubPng）。
     但走 brushset 往返时，Only Sub01 的形状能过去，第二张图无处存——第296轮真机 C 组实测
     `embeddedTotal` 2→1、`dual.texAssetId` 丢失、DB 副笔 texPath 被清空，副笔那层就成了纯色块。
     这里的关键事实（第296轮报告 §③-1）：**副笔纹理与主纹理常常是同一张图**
     （珠宝装饰 10 支全部 md5=6961E380，而主纹理块在往返里一直保留着）。
     所以只要 Extra 记下的 subTexId 与本次写出的主纹理 md5 相同，就把主纹理字节原样追加成第二张内嵌 PNG：
       · 同 md5 才拼，绝不造像素；
       · 顺序与原生一致（先副笔尖，后副笔纹理）；
       · f121 里副笔的 f6/f7 由 bru.js 按 sub.texId / embeddedSubPng 计算，与本函数自洽。 */
  function subEmbeddedPngFor(brush, textureBytes) {
    let base = brush.embeddedSubPng || bruEmbeddedSubPng(brush);
    if (base && base.length && brush._bruSubTipRaw && brush._bruSubTipRaw.length && !brush._bruSubBuiltinTipRef) {
      base = new Uint8Array(brush._bruSubTipRaw);
    }
    const wantId = brush._bruSubTexId ? String(brush._bruSubTexId).toUpperCase() : '';
    if (!wantId || !textureBytes || !textureBytes.length) return base;
    const needSubGrain = Number(brush._bruSubEmbeddedCount) >= 2 || !!brush._bruSubHasGrainPng;
    if (!needSubGrain) return base;
    if (util.md5(textureBytes).toUpperCase() !== wantId) return base;
    const tips = brush.embeddedTips || [];
    if (tips.length >= 2 || (tips.length === 1 && tips[0] && tips[0].isSubGrain)) return base;
    if (!base || !base.length) return new Uint8Array(textureBytes);
    const out = new Uint8Array(base.length + textureBytes.length);
    out.set(base, 0);
    out.set(textureBytes, base.length);
    return out;
  }

  /* 【第351/366轮】角度归一化归口至 core/ir.js（[0,360] 原样保留，含 360；越界值折入 [0,360)）。 */
  function normAngle360(v) {
    const res = ir.normalizeAngle(Number(v));
    return res === undefined ? v : res;
  }

  function bruTaperLength(brush, start) {
    const key = start ? 'taperStartLength' : 'taperEndLength';
    const current = brush[key];
    if (brush.source === 'bru') {
      // 原生刻度 0..8，不按百分比放大。关闭时仍可编辑休眠值；
      // 未改动的原生字段继续走原字节透传（重建时由 _rawUnknown 保留）。
      if (!Number.isFinite(current) || (current === brush._rawState?.[key] && brush._rawUnknown?.length)) return undefined;
      return Math.max(0, Math.min(8, current));
    }
    if (brush.source === 'image' || brush.source === 'gopaint') {
      // 素材制笔与天生会画均为 0..1 的滑块比例，只近似刻度，不等同于笔迹长度。
      if (!brush.taperOn || !Number.isFinite(current)) return undefined;
      // 天生会画读端在另一侧有值时把缺省端补成 0，不能凭空写出该端。
      if (brush.source === 'gopaint' && brush.gopaintProps &&
          brush.gopaintProps[start ? 'taperPressureHead' : 'taperPressureTail'] === undefined &&
          current === brush.gopaintPropBase?.[key]) return undefined;
      return Math.max(0, Math.min(1, current)) * 8;
    }
    // CSP 原始距离和 ABR Fade 步数没有已标定的滑块换算。
    if (brush.source !== 'procreate') return undefined;
    const before = brush._rawNormalized;
    if (before && current !== before[key] && Number.isFinite(current)) return Math.max(0, Math.min(1, current)) * 8;
    if (brush._bruExtra) {
      const baseline = brush._bruExtra.procreateTaperLengths;
      const native = brush._params;
      if (!Array.isArray(baseline) || !native) return undefined;
      const touch = start ? 0 : 1;
      const pencil = touch + 2;
      const indexes = brush._pcTaperUsesPencil ? [pencil, touch] : [touch, pencil];
      const names = ['taperStartLength', 'taperEndLength', 'pencilTaperStartLength', 'pencilTaperEndLength'];
      for (const index of indexes) {
        const v = native[names[index]];
        if (Number.isFinite(v) && Number.isFinite(baseline[index]) &&
            Math.abs(v - baseline[index]) > 1e-6) return Math.max(0, Math.min(1, v)) * 8;
      }
      return undefined;
    }
    const present = start ? brush._pcTaperStartPresent : brush._pcTaperEndPresent;
    return brush.taperOn && present !== false && Number.isFinite(current) ? Math.max(0, Math.min(1, current)) * 8 : undefined;
  }

  // CSP 的颜料混合可在空白层上色。画世界混色开关会改为揉涂已有颜色。
  // 只处理已识别的原生加色笔，显式改强度和纯涂抹仍按原设置写出。
  function cspPaintMix(brush) {
    const ink = brush.source === 'csp' && brush._cspStroke?.inkMixing?.params;
    return !!ink && brush.smudgeOn === true && ink.BrushMixColor > 0 && ink.BrushMixAlpha > 0 &&
      brush.smudgeAmount === (100 - ink.BrushMixColor) / 100;
  }
  const CSP_PAINT_MIX_WARNING = '画世界：为让 CSP 混色画笔在空白图层出墨，已保留混色强度并默认关闭混色。需要揉涂已有颜色时，可在画世界中开启混色。';

  // 原生递归混合画笔携带颜料，不能仅凭拉色强度把它当成空白层无墨的涂抹工具。
  function loadedProcreatePaint(p) {
    return p?.renderingRecursiveMixing === true && p.paintOpacity > 0 &&
      p.dynamicsLoad > 0 && p.dynamicsWetAccumulation > 0 && p.dynamicsMix >= 0.5;
  }
  const PC_PAINT_MIX_WARNING = '画世界：为让 Procreate 载墨画笔在空白图层出墨，已保留混色参数并默认关闭混色。需要揉涂已有颜色时可手动开启。';
  function bruMixSettings(brush) {
    const drag = ir.abrDragStrength(brush);
    if (drag !== undefined && brush.bruMixLen === undefined)
      return {on:true, amount:drag, defaults:true, dragOnly:true};
    const pc = brush.source === 'procreate', ex = pc && brush._bruExtra;
    const mix = brush.dynamicsMix, auto = pc && mix >= 0.5;
    const valid = v => Number.isFinite(v) && v >= 0 && v <= 1;
    const close = (x, y) => Math.abs(x - y) <= 1e-6;
    if (ex && valid(ex.smudgeAmount) && typeof ex.smudgeAmountField === 'boolean') {
      const modern = typeof ex.smudgeOn === 'boolean' && valid(ex.procreateMix);
      // Older writers mirrored active BRU strength into both remembered
      // smudge sliders. Never infer a switch from those sliders alone, nor
      // infer an enabled zero-strength brush from a missing legacy flag.
      const wasOn = modern ? ex.smudgeOn : ex.smudgeAmountField && ex.smudgeAmount > 0 &&
        close(brush.smudgeSize, ex.smudgeAmount) && close(brush.smudgeOpacity, ex.smudgeAmount);
      const saved = modern ? ex.procreateMix : (wasOn ? ex.smudgeAmount : 0);
      const native = brush._params && brush._params.dynamicsMix;
      const before = brush._rawNormalized;
      const parsedMix = before && valid(before.dynamicsMix) ? before.dynamicsMix : native;
      const supplied = valid(brush.smudgeAmount);
      const changed = valid(mix) && !close(mix, saved);
      // #37: normalized clients can supply just a new dynamicsMix. Do not
      // inherit an old f103 for that standalone edit. Trimming both aliases
      // alone (including after an edit in Brush.archive) is not a new edit.
      if (changed && typeof brush.smudgeOn !== 'boolean' && !supplied &&
          (!valid(parsedMix) || !close(mix, parsedMix))) {
        return {on:auto, amount:mix, defaults:auto && !wasOn};
      }
      const edited = changed && (Number.isFinite(native) || (before && before.dynamicsMix !== mix));
      const on = !!brush.smudgeOn || (edited ? (mix > 0 && (wasOn || auto)) : wasOn);
      const amount = supplied ? brush.smudgeAmount : ex.smudgeAmount;
      const previous = before && valid(before.smudgeAmount) ? before.smudgeAmount : ex.smudgeAmount;
      // Imported PC brushes have smudgeOn=false even if the BRU switch was
      // on. An explicitly selected Smudge control includes its zero value.
      const manual = supplied && (amount !== previous || (before && before.smudgeOn === false && brush.smudgeOn === true));
      return {on, amount:edited && !manual ? mix : amount, defaults:on && !wasOn};
    }
    if (pc && !ex && auto && brush.smudgeOn === false && brush._rawArchive?.length &&
        loadedProcreatePaint(brush._params) && brush.dynamicsLoad === brush._params.dynamicsLoad &&
        mix === brush._params.dynamicsMix) {
      return {on:false, amount:mix, defaults:true, pcPaint:true};
    }
    if (cspPaintMix(brush)) return {on:false, amount:brush.smudgeAmount, defaults:true, cspPaint:true};
    const on = auto || brush.smudgeOn;
    return {on, amount:auto && !(brush.smudgeAmount > 0) ? mix : brush.smudgeAmount,
      defaults:brush.source !== 'bru' && on};
  }

  function editedBruMixControls(brush, mix) {
    const ex = brush._bruExtra, raw = brush._params, before = brush._rawNormalized;
    const unit = v => Number.isFinite(v) && v >= 0 && v <= 1;
    if (!mix.on || brush.source !== 'procreate' || ex?.smudgeOn !== true ||
        !unit(ex.procreateMix) || !unit(ex.smudgeAmount) || typeof ex.smudgeAmountField !== 'boolean' ||
        !brush._rawArchive?.length || !before || typeof raw?.brushConvBruExtra !== 'string') return {};
    function edit(key, saved, slider, fallback, low) {
      const original = ex[saved], current = raw[slider];
      // Only an archived slider change on this layer overrides the saved
      // value; an explicit edit of the BRU alias itself has higher priority.
      if (brush[key] !== original || before[key] !== original || !unit(current) ||
          before[slider] !== current || brush[slider] !== current ||
          (original !== undefined && !(Number.isFinite(original) && original >= low && original <= 1))) return;
      const projected = original === undefined ? fallback : Math.max(0, Math.min(1, original));
      if (Math.abs(current - projected) > 1e-6) return current;
    }
    // Historical brushConvBruExtra stores the native values, not the two
    // Procreate projections. The writer's original clamp/defaults let us
    // detect an edit without activating mixing or converting untouched data.
    return {
      len: edit('bruMixLen', 'mixLen', 'dynamicsLoad', 0.5, -1),
      water: edit('bruMixWater', 'mixWater', 'dynamicsMixSoftening', 0, 0)
    };
  }

  // The period is expressed in source canvas pixels at the nominal
  // brush size. The exported nib is only one phase of that pattern.
  function stampKritaSubtract(rgba, w, h, brush, opts) {
    const tex = krita.staticBruSubtractMask(brush, opts);
    if (!tex || !(brush.sizePx > 0)) return false;
    const nominal = clampScaledSize(brush.sizePx * (opts.sizeScale || 1), brush.sizePx);
    const px = nominal / Math.max(w, h);
    const col = Int32Array.from({length:w}, (_, x) => Math.floor((x + 0.5) * px) % tex.w);
    const row = Int32Array.from({length:h}, (_, y) => (Math.floor((y + 0.5) * px) % tex.h) * tex.w);
    const alpha = new Uint8Array(w * h);
    let kept = false, changed = false;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, prior = rgba[i*4+3];
      const next = Math.max(0, prior - tex.mask[row[y] + col[x]]);
      alpha[i] = next;
      if (next !== prior) changed = true;
      if (next > 0) kept = true;
    }
    // A tiny nib may sample only one dark tile. Keep the old safe fallback
    // rather than write a completely empty tip (or claim an unused mask).
    if (!kept || !changed) return false;
    for (let i = 0; i < alpha.length; i++) rgba[i*4+3] = alpha[i];
    return true;
  }

  const MISSING_BRU_MATERIAL = '画世界：原始纹理缺少配图或可用的内置资源，无法确认原软件的实际纹理效果。';
  const SUB_PAPER_WARNING = '画世界：副笔纸纹保留为独立纹理，主笔颗粒按静态笔尖近似，无法逐笔还原移动和抖动。';
  function yieldTick() {
    return new Promise(function (resolve) {
      if (typeof setTimeout === 'function') setTimeout(resolve, 0);
      else resolve();
    });
  }

  function abortError() {
    const e = new Error('已取消');
    e.code = 'ABORTED';
    return e;
  }

  // F08_GRM_ZOOM (Procreate 5.4.15): 32px stripes on a 256px grain
  // produced a 21.33px period at 120px. Follow-size roll uses the
  // dab diagonal, not the width of a cropped pattern. Freeze the
  // reference period at export diameter for targets without this control.
  function rollingPaperScale(b) {
    const p = b._params, g = b._grainRgba;
    if (b.source !== 'procreate' || !b.hasTexture || b.dualOn || b.cspRibbon || b.scatterOn ||
        b._bruExtra || b._patternPixels || !(g?.w >= 64) || g.h !== g.w ||
        p?.textureApplication !== 0 || p.textureZoom !== 0 || p.textureMovement !== 1 ||
        !(p.textureScale > 0) || b.textureRotation || b.grainRotationFollow ||
        b.grainBlendMode !== 1 || b.textureDepth !== 1 || !(b.sizePx > 0) ||
        !(b.textureScale > 0) || !Number.isFinite(b.textureScale) ||
        b.textureScale !== b._rawNormalized?.textureScale ||
        !(b._rawGrain?.length || b.grainFromLibrary)) return;
    return b.sizePx * Math.SQRT2 * b.textureScale / g.w;
  }

  // On a 2048px embedded square grain, a 128px repeat at 1x measured
  // 90.50px on iPad at both 295 and 1024px diameters. The texture is
  // fixed to the canvas. Its period is independent of the tip diameter.
  // Edited, restored and thumbnail-only materials have no such guarantee.
  function fixedGrainScale(b) {
    const p = b?._params, g = b?._grainRgba;
    if (b?.source !== 'procreate' || !b.hasTexture || b.dualOn || b.cspRibbon ||
        b._bruExtra || b._patternPixels || b.grainFromLibrary || !b._rawGrain?.length ||
        p?.textureApplication !== 1 || p.importedFromABR || !(p.textureScale > 0) ||
        !(g?.w >= 64) || g.w !== g.h || b.textureRotation || b.grainRotationFollow ||
        !(b.textureScale > 0) || !Number.isFinite(b.textureScale) ||
        b.textureScale !== b._rawNormalized?.textureScale) return;
    return b.textureScale / Math.SQRT2;
  }

  // Retain the legacy reference for uncalibrated textures and call sites
  // that do not have the full native material.
  function canvasPaperScale(width, scale, brush) {
    const fixed = fixedGrainScale(brush);
    if (fixed !== undefined && brush._grainRgba.w === width) return fixed;
    const pixels = width >= 1024 ? 900 : 256;
    return pixels * Math.max(0.05, scale) / width;
  }

  /** 取笔刷纹理的灰度数据（ABR patt 像素优先，其次 Procreate Grain） */
  function textureGray(brush) {
    if (!brush) return null;
    const inv = !!brush.textureInverted;
    if (brush._patternPixels && brush._patternPixels.w > 0) {
      const pp = brush._patternPixels, w = pp.w, h = pp.h;
      const gray = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        if (pp.mode === 3) { const o = i * 3; gray[i] = Math.round((pp.data[o] + pp.data[o + 1] + pp.data[o + 2]) / 3); }
        else gray[i] = pp.data[i];
      }
      if (inv) { for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i]; }
      return { w: w, h: h, gray: gray };
    }
    if (brush._grainRgba && brush._grainRgba.w > 0) {
      const g = brush._grainRgba, w = g.w, h = g.h;
      let gray = brush.source === 'krita' && krita.subtractCoverage(brush);
      if (!gray) {
        gray = new Uint8Array(w * h);
        for (let i = 0; i < gray.length; i++) {
          const o = i * 4;
          gray[i] = Math.round((g.rgba[o] + g.rgba[o+1] + g.rgba[o+2]) * g.rgba[o+3] / 765);
        }
      }
      if (inv) for (let i = 0; i < gray.length; i++) gray[i] = 255 - gray[i];
      return { w, h, gray };
    }
    // Native GoPaint keeps its decoded, opaque RGB grain in a public field.
    // Bridge the image rather than dropping it at the common texture boundary.
    if (brush.grain && brush.grain.w > 0 && brush.grain.h > 0 && brush.grain.rgba) {
      const g = brush.grain, gray = new Uint8Array(g.w * g.h);
      if (g.rgba.length !== gray.length * 4) return null;
      for (let i = 0; i < gray.length; i++) {
        const o = i * 4, a = g.rgba[o + 3] / 255;
        const v = Math.round((g.rgba[o] + g.rgba[o + 1] + g.rgba[o + 2]) / 3 * a + 255 * (1 - a));
        gray[i] = inv ? 255 - v : v;
      }
      return { w: g.w, h: g.h, gray: gray };
    }
    /* 【第187轮】第四级来源：画世界 App 自带的 156 张内置纹理。
       画世界 BRU 的 f6 只存**资源 id**（`ptN`），不含像素；这类笔刷转到
       ABR / Procreate / Krita / GoPaint / SAI2 / SUT 时，过去一律按「缺纹理
       原图」降级，纹理被静默丢掉（用户反馈过网点笔刷变半透明块）。
       前面三级全是**用户素材**，任何覆盖都等于改坏原笔刷（第66/179轮踩过），
       所以内置库只垫在最末位，且必须：id 形如 ptN、库里真有这一号、用户没有
       显式关掉纹理（hasTexture === false）。
       解不开（progressive JPEG 等）时 hsj-textures-lib 返回 null，行为与改动前完全一致。 */
    if (brush.texAssetId && brush.hasTexture !== false) {
      const lib = isNode ? require('./hsj-textures-lib.js') : (root.BC && root.BC.hsjTextureLib);
      if (lib && typeof lib.gray === 'function') {
        const t = lib.gray(brush.texAssetId);
        if (t && t.w > 0 && t.h > 0 && t.gray && t.gray.length === t.w * t.h) {
          /* 一律复制：库内是 LRU 缓存数组，就地反相会污染下一个调用者 */
          const gray = new Uint8Array(t.gray.length);
          if (inv) { for (let i = 0; i < gray.length; i++) gray[i] = 255 - t.gray[i]; }
          else gray.set(t.gray);
          return { w: t.w, h: t.h, gray: gray, builtinTexture: String(brush.texAssetId) };
        }
      }
    }
    return null;
  }

  // Keep the native BRU soft primary and Color Burn pair together. An
  // explicit hardness, a replaced texture/secondary, or an edited blend
  // must use the normal path instead of the measured soft-tip model.
  function bruBurnPaper(brush, opts = {}) {
    return bruBurnPair(brush, opts, false);
  }

  function bruBurnFleckPaper(brush, opts = {}) {
    return bruBurnPair(brush, opts, true);
  }

  function bruBurnPair(brush, opts, flecks) {
    const raw = brush._rawState, sub = brush.dualSubBrush, shape = brush.dualTip, link = brush.dualBrush;
    if (!raw?._bruBurnSub || !raw._bruPaperState || !brush._rawMeta?.length ||
        !usesBruDabTexture(brush, opts) || brush.bruVersion !== 8 || brush._nativeArchiveBackup ||
        brush._carriedProcreateGrain || brush._procreateDualBridge || brush._patternPixels ||
        brush.bruShapeInverted || brush.bruShapeRgbOpacity || brush.textureInverted || brush.textureOffsetJitter ||
        brush.bruTextureBlendMode !== 14 || brush.bruDualBlendMode !== 3 || brush.dualBlendMode !== 'colorBurn' ||
        !brush.dualOn || !brush.bruDualEnabled || !brush.bruDualRefUuid || !link?.enabled ||
        link.blend !== 'colorBurn' || sub?.source !== 'bru' || sub.pkgId !== brush.bruDualRefUuid ||
        !sub._rawState || !sub.oldTexId || !shape?.rgba || !shape.raw?.length ||
        shape.w > 4096 || shape.h > 4096 || !brush._grainRgba?.rgba || !brush.texAssetId ||
        !(raw.textureDepth > 0 && raw.textureDepth < 1) || !(brush.textureScale > 0) ||
        link.diameter !== sub.sizePx || link.spacing !== sub.spacingPct ||
        link.useScatter || link.count !== 1 || opts.noDualBake || opts.dualBake === false ||
        opts.spacingOverride > 0 || opts.bakeDualBlendLegacy || opts.fidelity === false) return false;
    if (!flecks) {
      if (shape.w !== shape.h || brush.sizePx !== sub.sizePx) return false;
    } else {
      // The second family uses a near-equal diameter, a rectangular
      // secondary and a sparse high-contrast paper. Keep the source
      // aspect and independently accumulated spacing of both tracks.
      const g = brush._grainRgba, ratio = sub.sizePx / brush.sizePx;
      if (shape.w === shape.h || !(shape.w > 0 && shape.h > 0) ||
          shape.rgba.length !== shape.w * shape.h * 4 ||
          !(ratio >= .98 && ratio <= 1.02) || !(sub.spacingPct < brush.spacingPct) ||
          g.w !== g.h || !(g.w > 0 && g.w <= 4096) || g.rgba.length !== g.w * g.h * 4 ||
          !(brush.textureContrast > 0 && brush.textureContrast < 100) ||
          !(brush.opacity > 0 && brush.opacity <= 1) || brush.opacity !== raw.opacity ||
          brush.sizePx !== raw.sizePx || sub.sizePx !== sub._rawState.sizePx ||
          brush.grainDepthJitter !== raw.grainDepthJitter || sub.opacity !== 1 || sub.hasTexture ||
          link.angle || link.flip || link.flipX || link.flipY || link.roundness !== 100 ||
          link.opacity !== 1 || link.flowPct !== 1 || link.scatterOn || link.angleJitterDeg ||
          link.sizeJitterPct || link.spacingJitterPct || link.flipXJitter || link.flipYJitter ||
          brush.flipX || brush.flipY || sub.flipX || sub.flipY ||
          brush.flipXJitter || brush.flipYJitter || sub.flipXJitter || sub.flipYJitter) return false;
    }
    for (const b of [brush,sub]) {
      if (b.scatterOn || b.scatterCount !== 1 || b.angle || b.angleJitterDeg || b.sizeJitterPct ||
          b.spacingJitterPct || b.roundness !== 100 || b.bruShapeInverted || b.bruShapeRgbOpacity ||
          b.wetEdgesOn || b.smudgeOn || b.borderOn || b.flowPct !== 1 || !(b.spacingPct > 0 && b.spacingPct < 100) ||
          b.hardness !== b._rawState.hardness || b.spacingPct !== b._rawState.spacingPct) return false;
    }
    for (const k of ['bruDualRefUuid','bruDualEnabled','dualBlendMode','bruDualBlendMode',
        'texAssetId','hasTexture','textureInverted','textureScale','textureBrightness',
        'textureContrast','textureOffsetJitter','bruTextureBlendMode','bruTexturePerTip'])
      if (raw[k] !== brush[k]) return false;
    const depth = (brush._bruDepthAsUi || brush._bruPaperDepthUi) ? 1 - raw.textureDepth : raw.textureDepth;
    if (brush.textureDepth !== depth || sub.oldTexId !== sub._rawState.oldTexId) return false;
    const fields = pbScan(brush._rawMeta,0,brush._rawMeta.length);
    const single = (f,w,val) => {
      const hit = fields.filter(t => t.f === f);
      return hit.length === 1 && hit[0].w === w && (w !== 0 || hit[0].value === val);
    };
    if (fields[fields.length-1]?.end !== brush._rawMeta.length || fields.some(t => t.f === 23 || t.f === 99) ||
        !single(28,0,1) || !single(84,0,14) || !single(122,0,3) || !single(123,5)) return false;
    // A missing brightness is the neutral point in these native layers.
    // An explicit value (including zero) requires separate evidence.
    if (flecks) {
      if (fields.some(t => t.f === 35 || t.f === 155) || !single(33,0,brush.textureContrast) ||
          !single(119,0,1)) return false;
      const rgba = brush._grainRgba.rgba;
      let dark = 0;
      for (let i=0; i<rgba.length; i+=4) {
        if (rgba[i+3] !== 255 || rgba[i] !== rgba[i+1] || rgba[i] !== rgba[i+2]) return false;
        if (rgba[i] < 128) dark++;
      }
      if (!dark || dark >= rgba.length / 16) return false;
    }
    return util.md5(brush._rawBruTexture) === brush.texAssetId.toLowerCase() &&
      util.md5(shape.raw) === sub.oldTexId.toLowerCase() &&
      util.brushFingerprint({paper:brush._grainRgba}) === raw._bruPaperState &&
      util.brushFingerprint({tip:shape}) === raw._bruBurnSub &&
      (sub.tip === shape || util.brushFingerprint({tip:sub.tip}) === raw._bruBurnSub) &&
      (!link.tip || link.tip === shape || util.brushFingerprint({tip:link.tip}) === raw._bruBurnSub);
  }

  // A moving stamp hits each line at a set of phases spaced by its own
  // pitch. Accumulate the original alpha at each phase, then area-average
  // the transverse profile. A sparse secondary must not be downsampled
  // before accumulation or its narrow gaps will vanish.
  function bruBurnTrack(width, pitch, side, sample) {
    const stride = Math.min(width, Math.max(1, Math.round(width * pitch)));
    const phases = new Float64Array(stride);
    const values = new Float64Array(width);
    for (let y = 0; y < width; y++) {
      phases.fill(1);
      for (let x = 0; x < width; x++) phases[x % stride] *= 1 - sample(x, y);
      let empty = 0;
      for (let j = 0; j < stride; j++) empty += phases[j];
      values[y] = 1 - empty / stride;
    }
    const line = new Float64Array(side);
    for (let i = 0; i < side; i++) {
      const start = i * width, end = start + width;
      for (let j = Math.floor(start / side); j * side < end; j++) {
        const overlap = Math.min((j+1) * side, end) - Math.max(j * side, start);
        line[i] += values[j] * overlap / width;
      }
    }
    return line;
  }

  // A missing f23 has two measured falloffs. Both families are identified
  // by the caller before this function is used. Keep the secondary and
  // canvas paper independent for targets with native dual-brush support.
  function bruBurnFalloff(r2, flecks) {
    if (r2 >= 1) return 0;
    return flecks ? (Math.pow(10,-r2) - .1) / .9 : Math.exp(-5*r2) - Math.exp(-5);
  }

  function bruBurnTone(brush, flecks) {
    const depth = brush._rawState.textureDepth;
    const rawContrast = (brush._bruContrastAbsent || brush.textureContrast === 100) ? 0 : (brush.textureContrast || 0);
    const contrast = Math.max(-1, Math.min(1, rawContrast / 100));
    const slope = contrast > 0 ? 1 / Math.max(.0001,1-contrast) : 1 + contrast;
    if (flecks) {
      // The source brightness field is absent here. The no-secondary
      // control isolates the two ranges either side of midgray.
      const residual = (1-depth)*Math.max(0,Math.min(1,brush.grainDepthJitter || 0));
      return v => {
        const x = v/255;
        const field = x < .5 ? 1-x*x : .5+(.5-x)*slope;
        return Math.min(1,Math.max(0,field-residual));
      };
    }
    const bright = (brush.textureBrightness === 51 ? 0 : (brush.textureBrightness || 0)) / 100;
    return v => 1 - depth * Math.max(0, Math.min(1, .5+(v/255+bright-.5)*slope));
  }

  function bruBurnPrimary(brush, flecks, side, spanPx) {
    if (!Number.isInteger(side) || side < 1 || side > 2048) return;
    const tone = bruBurnTone(brush,flecks);
    const tile = spanPx === undefined ? null : fixedBruMask(brush,side,spanPx,tone);
    if (spanPx !== undefined && !tile) return;
    const rgba = new Uint8Array(4*side*side).fill(255);
    let ink = 0;
    for (let y=0; y<side; y++) for (let x=0; x<side; x++) {
      const u=(x*2+1)/side-1, v=(y*2+1)/side-1;
      const i=y*side+x;
      const value=Math.round(bruBurnFalloff(u*u+v*v, flecks) * (tile ? tile[i] : 255));
      rgba[4*i+3]=value;
      ink+=value;
    }
    if (ink) return {w:side,h:side,rgba};
  }

  // Call after bruBurnPaper has verified the original BRU controls.
  // H is the profile indexed by y for a horizontal stroke, V by x for
  // a vertical stroke. Neither has the two tool-opacity passes applied.
  function bruBurnProfiles(brush, side) {
    const sub = brush.dualTip;
    const pitch = brush.spacingPct / 100, subPitch = brush.dualBrush?.spacing / 100;
    if (!Number.isInteger(side) || side < 1 || side > 2048 ||
        !(pitch > 0 && subPitch > 0) || !sub || sub.w !== sub.h || !(sub.w > 0) ||
        sub.w > 4096) return null;
    const alpha = sub.rgba || sub.data, stride = sub.rgba ? 4 : 1;
    if (!alpha || alpha.length !== sub.w * sub.h * stride) return null;
    const texture = textureGray({...brush,textureInverted:false});
    if (!texture?.gray?.length) return null;
    const grain = bruDabMask(texture, side, brush.textureScale);
    const rawDepth = brush._rawState?.textureDepth;
    if (!(rawDepth > 0 && rawDepth < 1)) return null;
    const curve = bruBurnTone(brush,false);
    const tone = Float64Array.from({length:256}, (_,v) => curve(v));
    let mean = 0;
    for (const v of texture.gray) mean += tone[v];
    mean /= texture.gray.length;
    for (let i = 0; i < grain.length; i++) grain[i] = Math.round(tone[grain[i]] * 255);

    const sample = (x,y) => alpha[(y * sub.w + x + 1) * stride - 1] / 255;
    const subH = bruBurnTrack(sub.w, subPitch, side, sample);
    const subV = bruBurnTrack(sub.w, subPitch, side, (x,y) => sample(y,x));
    // The native no-texture control supports a soft circular footprint
    // for this missing-f23 family. Fit the falloff only here, never as a
    // default for other procedural tips or edited hardness values.
    const width = Math.max(256, Math.min(1024, side));
    const soft = bruBurnTrack(width, pitch, side, (x,y) => {
      const u = (2*x + 1) / width - 1, v = (2*y + 1) / width - 1;
      return bruBurnFalloff(u*u+v*v, false);
    });
    const main = soft.map(v => v * mean);
    const burn = track => track.map((v,i) => v > 0 ? Math.max(0, 1 - (1 - main[i]) / v) : 0);
    return {side, soft, main, subH, subV, horizontal:burn(subH), vertical:burn(subV), grain};
  }

  // Native BRU sparse-paper controls isolate the rectangular secondary
  // and a soft primary with no explicit hardness. The short dimension
  // sets the secondary step. Keep the transparent margins when centring
  // that shape in the primary stamp, without stretching it to a square.
  function bruBurnFleckProfiles(brush, side) {
    const shape = brush.dualTip, sub = brush.dualBrush, raw = brush._rawState;
    if (!Number.isInteger(side) || side < 1 || side > 2048 || !shape?.rgba ||
        !(shape.w > 0 && shape.h > 0) || shape.w === shape.h ||
        shape.rgba.length !== shape.w * shape.h * 4 || !sub) return null;
    const span = Math.max(shape.w, shape.h), short = Math.min(shape.w, shape.h);
    const ratio = sub.diameter / brush.sizePx;
    const pitch = brush.spacingPct / 100;
    const subPitch = sub.spacing / 100 * ratio * short / span;
    const contrast = brush.textureContrast / 100;
    if (span > 4096 || !(ratio >= .98 && ratio <= 1.02) ||
        !(pitch > 0 && subPitch > 0 && contrast > 0 && contrast < 1) ||
        !(raw?.textureDepth > 0 && raw.textureDepth < 1)) return null;
    const g = textureGray(brush);
    if (!g?.gray || !g.w || g.w !== g.h || g.w > 4096 || g.gray.length !== g.w * g.h) return null;
    const period = g.w * brush.textureScale;
    if (!(period > 1 && Number.isFinite(period))) return null;
    const sample = (x,y) => {
      const u = Math.floor((x+.5 - span/2) / ratio + shape.w/2);
      const v = Math.floor((y+.5 - span/2) / ratio + shape.h/2);
      if (u < 0 || v < 0 || u >= shape.w || v >= shape.h) return 0;
      return shape.rgba[(v * shape.w + u) * 4 + 3] / 255;
    };
    const subH = bruBurnTrack(span, subPitch, side, sample);
    const subV = bruBurnTrack(span, subPitch, side, (x,y) => sample(y,x));
    const width = Math.min(1024, Math.max(256, side));
    // The no-paper control fixes the radial falloff. The measured
    // half-width is wider than for the square secondary family.
    const soft = bruBurnTrack(width, pitch, side, (x,y) => {
      const u = (2*x+1) / width - 1, v = (2*y+1) / width - 1;
      return bruBurnFalloff(u*u+v*v, true);
    });

    const curve = bruBurnTone(brush,true);
    const lut = Uint8Array.from({length:256}, (_,i) => Math.round(255*curve(i)));
    const counts = new Uint32Array(256);
    const grain = g.gray;
    for (let i=0; i<grain.length; i++) counts[grain[i] = lut[grain[i]]]++;
    if (counts[0] === grain.length || !counts[0]) return null;
    // Apply Color Burn per paper tone, then average. Averaging the paper
    // before Color Burn can erase all the flecks on a near-white tile.
    function project(track) {
      return track.map((s,i) => {
        if (!(s > 0 && soft[i] > 0)) return 0;
        let sum = 0;
        for (let j=1; j<counts.length; j++) {
          if (counts[j]) sum += counts[j] * Math.max(0, 1 - (1 - soft[i] * j / 255) / s);
        }
        return sum / grain.length;
      });
    }
    const horizontal = project(subH), vertical = project(subV);
    if (!horizontal.some(Boolean) || !vertical.some(Boolean)) return null;
    return {side, soft, subH, subV, horizontal, vertical, grain, grainSize:g.w, period};
  }

  // A native BRU procedural pair can sample a canvas-anchored texture
  // even with the per-dab switch on. On the 3.5.0 source an 840px image
  // at .61 repeated every 512.4px. f29 selected the dark flecks. The
  // Multiply secondary limited both coverage and opacity. Do not apply
  // this to a replaced texture, an edited pair, or the Hard Mix variant.
  function fixedBruTexture(brush, opts = {}) {
    const raw = brush._rawState;
    if (!usesBruDabTexture(brush, opts) || !raw || !brush._rawMeta?.length ||
        brush._nativeArchiveBackup || brush._carriedProcreateGrain || brush._procreateDualBridge ||
        brush._patternPixels || brush.bruShapeInverted || !brush.textureInverted ||
        !brush.dualOn || !brush.dualTip || brush.dualBrush?.enabled !== true ||
        brush.dualBlendMode !== 'multiply' || brush.bruDualBlendMode !== 1 ||
        brush.bruTextureBlendMode !== 0 || !brush.bruDualRefUuid ||
        brush.dualSubBrush?.source !== 'bru' || brush.dualSubBrush.pkgId !== brush.bruDualRefUuid ||
        !brush._grainRgba?.rgba || brush._grainRgba.w !== brush._grainRgba.h || !raw._bruPaperState || !brush.texAssetId ||
        !(brush.textureScale > 0) || !Number.isFinite(brush.textureScale) ||
        opts.grainMode === 'tip' || opts.noDualBake || opts.dualBake === false) return false;
    for (const k of ['bruDualRefUuid','bruDualEnabled','dualBlendMode','bruDualBlendMode',
        'texAssetId','hasTexture','textureInverted','textureScale','textureBrightness',
        'textureContrast','textureOffsetJitter','bruTextureBlendMode','bruTexturePerTip']) {
      if (raw[k] !== brush[k]) return false;
    }
    const expectedDepth = (brush._bruDepthAsUi || brush._bruPaperDepthUi) ? 1 - raw.textureDepth : raw.textureDepth;
    if (brush.textureDepth !== expectedDepth) return false;
    const fields = pbScan(brush._rawMeta, 0, brush._rawMeta.length);
    if (fields[fields.length - 1]?.end !== brush._rawMeta.length ||
        fields.some(t => t.f === 99 || t.f === 123)) return false;
    const reverse = fields.filter(t => t.f === 29);
    return reverse.length === 1 && reverse[0].w === 0 && reverse[0].value === 1 &&
      util.md5(brush._rawBruTexture) === brush.texAssetId.toLowerCase() &&
      util.brushFingerprint({paper:brush._grainRgba}) === raw._bruPaperState;
  }

  // Fixed paper on a Multiply pair. BRU applies the brightness offset
  // before contrast and the inverse flag, in canvas coordinates. Sample
  // the full tile for a grain layer, or a centered region for targets that
  // only support a static tip. Tone is applied after bilinear sampling.
  function fixedBruMask(brush, side, spanPx, burnTone) {
    const g = textureGray({...brush, textureInverted:false});
    if (!g || g.w !== g.h || !(brush.textureScale > 0)) return;
    const period = g.w * brush.textureScale;
    if (side === undefined) side = g.w;
    if (spanPx === undefined) spanPx = period;
    if (!Number.isInteger(side) || side < 1 || side > 8192 ||
        !(spanPx > 0) || !Number.isFinite(spanPx)) return;
    const a = new Uint8Array(side * side);
    const bright = (brush.textureBrightness === 51 ? 0 : (brush.textureBrightness || 0)) / 100;
    const rawContrast = (brush._bruContrastAbsent || brush.textureContrast === 100) ? 0 : (brush.textureContrast || 0);
    const contrast = Math.max(-1, Math.min(1, rawContrast / 100));
    const gain = contrast < 0 ? 1 + contrast : 1 / Math.max(0.0001, 1 - contrast);
    const tone = function (gray) {
      if (burnTone) return Math.round(255 * burnTone(gray));
      const x = gray / 255 + bright - .5;
      const c = x < 0 && contrast > 0 ? 1 : .5 - x * gain;
      return Math.round(255 * Math.min(1, Math.max(0, c)));
    };
    if (side === g.w && spanPx === period) {
      const lut = Uint8Array.from({length:256}, (_,i) => tone(i));
      for (let i = 0; i < a.length; i++) a[i] = lut[g.gray[i]];
      return a;
    }
    const lo = new Uint32Array(side), hi = new Uint32Array(side), t = new Float64Array(side);
    for (let i = 0; i < side; i++) {
      const v = (g.w - 1) / 2 + (i + .5 - side / 2) * (spanPx / period) * g.w / side;
      const k = Math.floor(v);
      lo[i] = (k % g.w + g.w) % g.w;
      hi[i] = (lo[i]+1) % g.w;
      t[i] = v - k;
    }
    for (let y = 0; y < side; y++) {
      const u = lo[y] * g.w, v = hi[y] * g.w;
      for (let x = 0; x < side; x++) {
        const upper = (1-t[x])*g.gray[u+lo[x]] + t[x]*g.gray[u+hi[x]];
        const lower = (1-t[x])*g.gray[v+lo[x]] + t[x]*g.gray[v+hi[x]];
        a[y*side+x] = tone((1-t[y])*upper + t[y]*lower);
      }
    }
    return a;
  }

  // The BRU stamp's texture contributes to its coverage. The Procreate grain
  // layer cannot reproduce this compositing with an untextured round tip.
  function usesBruDabTexture(brush, opts) {
    return brush.source === 'bru' && brush.bruProceduralTip && brush.bruTexturePerTip &&
      !brush.tip && brush._rawBruTexture && brush.hasTexture && opts.noTextureBake !== true && opts.grainBake !== false;
  }

  /* 程序化颗粒（确定性噪声）：用于把"纹理/颗粒"烘焙进笔尖，或在 Procreate 里生成 Grain.png */
  function grainValue(x, y, seed) {
    let h = (x * 374761393 + y * 668265263 + seed * 2147483647) ^ 0x5bf03635;
    h = (h ^ (h >> 13)) * 1274126177;
    h = h ^ (h >> 16);
    return ((h >>> 0) % 1000) / 999;
  }

  /* ---------- 纯像素笔尖变换、双笔烘焙与纹理/颗粒烘焙（委托至 core/tip-bake.js，第470轮拆分） ---------- */
  const tipBakeMod = isNode ? require('./tip-bake.js') : root.BC.tipBake;
  const tipBakeHelpers = tipBakeMod.create({ ir, hsjModel, procreate, util, sampleBilinear, grainValue, textureGray });
  const { bruDabMask, bakeTipTransform, dualBlendCode, tipAlphaStats, bakeDualTip, grainNoise, bakeTextureIntoRGBA, bakeGrainIntoRGBA } = tipBakeHelpers;

  const convertReportMod = isNode ? require('./convert-report.js') : root.BC.convertReport;

  /* ---------- 笔刷格式检测、解析、补图与压缩包展开 ---------- */
  const parsePipelineMod = isNode ? require('./parse-pipeline.js') : root.BC.parsePipeline;
  const {
    detect, detectZipBlob, extLabel, parseMtd, builtinTipKey, restoreHsjTips, restoreProcreateBundled, parseFile,
    parseFileAsync, parseBlobAsync, matchCompanionPatterns, mergeLooseSplitFiles, expandArchive
  } = parsePipelineMod.create({
    root, isNode, util, png, zip, abr, tpl, procreate, bru, gimp, mypaint, krita, genericBrush, csp,
    medibang, medibangIni, sai2read, sai2dat, sai2settings, painterlib, gobrush, infpainter,
    ibispaint, rawBrushUnchanged, attachNativeSutGroup, samePlotControls, readPcScalar,
    dualBridgeRead, dualBridgePresent, readNativeArchive, readProcreateMarkChunk,
    rememberProcreateGrain
  });

  /* ---------- 画世界 Pro 双笔拆对、分组与整包导出 ---------- */
  const exportBruPackMod = isNode ? require('./export-bru-pack.js') : root.BC.exportBruPack;
  const {
    dualNeedsPair, autoAbrEmbedded, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus, resolveDualInfo,
    buildBruDualPairBrushes, makeBruDualPair,
    makeBruEmbedded, burntOutlineCandidate, nativeDualBorderCandidate, expandBurntOutlineVariants,
    applyBurntOutline, planBruGrouping, guardedPackOrigins, brushGroupPath, groupBrushBuckets,
    makeBruPack, makeBruPackAsync
  } = exportBruPackMod.create({
    util, png, hsjModel, procreate, bru, rawBrushUnchanged, MIN_TEXTURE_SCALE, sanitizeName,
    packDisplayName, genUuid, grainLayerWillApply, grainStaysInTip, rawVarintField,
    pressureKeys, nativePressureEdit,
    nativeBruSubInkSource, bruAbsentFields, CSP_PAINT_MIX_WARNING, PC_PAINT_MIX_WARNING,
    MISSING_BRU_MATERIAL, SUB_PAPER_WARNING, yieldTick, abortError, convertReportMod,
    // 报告与单支导出也使用双笔判断，等实际打包时再调用它们。
    abrTransferWarnings: (...args) => abrTransferWarnings(...args),
    kritaFlowWarnings: (...args) => kritaFlowWarnings(...args),
    makeBru: (...args) => makeBru(...args),
    bruPredictBakeProtection: (...args) => bruPredictBakeProtection(...args),
    bruBuiltinMainRef: (...args) => bruBuiltinMainRef(...args),
    nativeBruMainBitmapRequested: (...args) => nativeBruMainBitmapRequested(...args)
  });

  /* ---------- Photoshop ABR / TPL / PAT 导出管线 ---------- */
  const exportAbrMod = isNode ? require('./export-abr.js') : root.BC.exportAbr;
  const {
    makeAbrPassthrough, makeTexturePng, textureKey, makePatternFile, mergePatternFiles,
    abrDualBlendName, editableAbrComputedMain, keepAbrRaw, selectAbrPatterns, abrMaxGroupDepth,
    makeAbrPack, makeAbrPackAsync, makeTplPack, pureMyPaintSmudge, faintHeightTip
  } = exportAbrMod.create({
    isNode, util, ir, png, abr, tpl, pressureSizeOn, abrTaperFade, withExportSettings, tipToRGBA,
    isKritaSpikedTip, synthTip, sanitizeName, genUuid, resolveDualInfo, expandTinyBinaryTip,
    brushGroupPath, yieldTick, textureGray, bruDabMask, usesBruDabTexture, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnFleckPaper, bruBurnPrimary, bruBurnTone, canvasPaperScale, rollingPaperScale, bakeTextureIntoRGBA, hasTipPixels, uniqueNames
  });

  /* ---------- Krita、GIMP、ibisPaint、MyPaint、Painter、Infinite Painter、MediBang、PNG 与 SAI2 导出管线 ---------- */
  const exportFormatsMod = isNode ? require('./export-formats.js') : root.BC.exportFormats;
  const {
    nativeGimpTipFits, makeGbr, makeIbisPaintIpv, makeIbisPaintPack, makeGdyn, makeBs, makeMyb, makeGih, makeGihFiles,
    makePainter, makeIpcfg, withTipRGBA, withFixedTipFlips, makePrbr, makeMdp, makeMediBangIniPack,
    makeMediBangBrush, makeTipPng, brushParamInfo, brushParamText, makeTipPngPack, makeKritaBundle, sparseBurnPaper,
    makeSai2Files, makeSai2Pack
  } = exportFormatsMod.create({ ir,
    isNode, util, pbScan, png, hsjModel, gimp, mypaint, krita, genericBrush, medibang, medibangIni, sai2,
    infpainter, ibispaint, pressureSizeOn, rawBrushUnchanged, withSizeAndSpacing, withExportSettings,
    tipToRGBA, isProceduralSquareTip, isKritaSpikedTip, isProceduralShapedTip, synthTip, sanitizeName,
    expandTinySquareTip, textureGray, fixedGrainScale, bruDabMask, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnProfiles, bruBurnFleckPaper, bruBurnFleckProfiles, bakeTextureIntoRGBA, bakeTipTransform, dualBlendCode, bakeDualTip,
    kritaBurnTip:tipBakeHelpers.kritaBurnTip,
    // 报告模块依赖本组的 nativeGimpTipFits，导出时再读取已初始化的报告函数。
    abrTransferWarnings: (list, target, opts) => abrTransferWarnings(list, target, opts)
  });

  /* ---------- CSP / 优动漫导出管线（委托至 core/export-csp.js，第774轮拆分） ---------- */
  const exportCspMod = isNode ? require('./export-csp.js') : root.BC.exportCsp;
  const {
    makeUdongmanPack, sutPatchGroup, sutRibbonLoss, procreateSutStatus, makeUdongmanSutPack, makeUdongmanMtdPack
  } = exportCspMod.create({
    util, ir, zip, abr, procreate, csp, sutWrite, cspMaterial, udongmanTemplate,
    rawSutGroup, nativeSutMembers, sutVariantTable, filterSutParams, bruFieldNumberSet,
    angleControlAliases, withExportSettings, tipToRGBA, isKritaSpikedTip,
    isProceduralShapedTip, synthTip, sanitizeName, resolveDualInfo,
    expandTinySquareTip, textureGray, canvasPaperScale, rollingPaperScale, makeAbrPack, withFixedTipFlips
  });

  /* ---------- 华为天生会画（GoPaint）导出管线（委托至 core/export-gopaint.js，第774轮拆分） ---------- */
  const exportGopaintMod = isNode ? require('./export-gopaint.js') : root.BC.exportGopaint;
  const {
    makeGoPaintAbr, goPaintEditableForeignTip, goPaintNativeDualStructureCandidate,
    makeGoPaintBrush, makeGoPaintGroup, makeGoPaintSet
  } = exportGopaintMod.create({
    util, zip, gobrush, gobrushWrite, ir,
    rawBrushUnchanged, angleControlAliases, sanitizeName,
    expandTinySquareTip, textureGray, bruDabMask, usesBruDabTexture, fixedBruTexture, bruBurnPaper, bruBurnProfiles, bruBurnFleckPaper, bruBurnFleckProfiles, bruCoverage:procreate.bruCoverage, fixedGrainScale, makeAbrPack, withTipRGBA,
    uniqueNames, hasTipPixels
  });

  /* ---------- 报告、安装脚本与对照页（委托至 core/convert-report.js，第469轮拆分） ---------- */
  const reportHelpers = convertReportMod.create({ ir, pureMyPaintSmudge, faintHeightTip, sparseBurnPaper,
    util, png, hsjModel, zip, abr, tpl, procreate, bru, mypaint, krita, medibang, gobrush, sai2, ibisExportPitch, ibisAbrFrame,
    pressureSizeOn, abrTaperFade, bruTaperLength, cspPaintMix, bruMixSettings, rawBrushUnchanged, nativeGimpTipFits, rawSutGroup, sutPatchGroup, sutRibbonLoss, procreateSutStatus, withExportSettings, resolveDualInfo, flowCurveInfluence,
    builtinTipKey, synthTip, BRU_AUTO_SPACING_PCT, BRU_MIN_SPACING_PCT,
    bruIndependentTexture, textureGray, usesBruDabTexture, rollingPaperScale, dualBlendCode, abrDualBlendName, dualNeedsPair, autoAbrEmbedded, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus,
    goPaintEditableForeignTip, editableAbrComputedMain, goPaintNativeDualStructureCandidate
  });
  const { makeInstallScripts, conversionStatus, buildCompareHtml, tipSourceAudit, tipSourceHint, canvasBlendReport, abrTransferWarnings, kritaFlowWarnings, cspPcFlowWarnings, bruPcPressureWarnings, brushLossReport } = reportHelpers;

  /* 单支 BRU 写出依赖报告模块的跨格式警告，合包与双笔调度仍由本模块负责。 */
  const exportBruMod = isNode ? require('./export-bru.js') : root.BC.exportBru;
  const { makeBru, bruPredictBakeProtection, bruBuiltinMainRef, nativeBruMainBitmapRequested } = exportBruMod.create({ ir,
    util, png, hsjModel, procreate, bru, gobrush, pressureSizeOn, rawBrushUnchanged, sanitizeBrushNumbers,
    clampScaledSize, angleControlAliases, flowCurveInfluence, builtinTipKey, tipToRGBA,
    isKritaSpikedTip, synthTip, dualNeedsPair, autoAbrEmbedded, makeBruEmbedded, bruProcreateColor, bruSecondaryJitter,
    hardnessFromAlpha, isPlainHardDisc, BRU_MAX_SIZE_PX, BRU_AUTO_SPACING_PCT, BRU_MIN_SPACING_PCT,
    bruIndependentTexture, dormantBruTexture, bruTextureBytes, expandTinyBinaryTip, isBinarySquareTip,
    applyProcreateCanvas,
    burntOutlineCandidate,
    nativeDualBorderCandidate, applyBurntOutline, scaleBruLinkTemplate, scaleBruF121InMeta,
    nativePressureEdit, bridgedPressureEdit, editedPressureFields, bruV7DirectionOff,
    nativeBruWriteKeys, nativeBruFloatFields, editEmbeddedPressure, readMetaField7, bruFieldNumberSet,
    bruAbsentFields, hasAbsent, subEmbeddedPngFor, normAngle360, bruTaperLength,
    CSP_PAINT_MIX_WARNING, PC_PAINT_MIX_WARNING, bruMixSettings, editedBruMixControls,
    stampKritaSubtract, MISSING_BRU_MATERIAL, SUB_PAPER_WARNING, textureGray, bakeTipTransform,
    tipAlphaStats, bakeDualTip, bakeTextureIntoRGBA, convertReportMod, abrTransferWarnings,
    kritaFlowWarnings
  });

  /* Procreate 导出依赖上方报告模块提供的跨格式警告。 */
  const exportProcreateMod = isNode ? require('./export-procreate.js') : root.BC.exportProcreate;
  const {
    makeProcreateBrush, makeProcreateBrushset, makeProcreateBrushsetAsync, makeProcreateLibraryAsync,
    brushsetFgBgDyn, scalesPair, verifiedScaleLayer
  } = exportProcreateMod.create({
    util, ir, hsjModel, zip, plist, bplist, procreate, krita, convertReportMod,
    bruFieldNumberSet, bruSubFieldNumberSet, attachBruFieldSets, pbScan,
    dualBridgeState, libraryBridgeState, eligibleNativeArchive, matchesProcreateMaximum,
    allowNativeProcreateRestore, unchangedProcreateGrain, archiveLayerPrefix,
    PC_GRAIN_CHUNK, PC_MARK_CHUNK, PC_ARCHIVE_CHUNK, PC_MARK_MAX, PC_PREVIEW_MAX,
    PC_GRAIN_ASSET_MAX, PC_DUAL_MAX, PC_PLOT_INDEX, procreateLibraryGrain, buildMarkChunk,
    restoreRenderSettings, restoreNativeLayerSettings, editedBruCanvas, validNativePreview,
    changedPressureHSV, promotedSubPaper, independentGrainEdit, prepareBruForCrossFormat,
    stampTipSignature, samePlotControls, procreateModeFromBru, bruCanvasMode, builtinTipKey,
    tipToRGBA, isKritaSpikedTip, synthTip, textureGray, canvasPaperScale, bruDabMask, usesBruDabTexture, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnProfiles, bruBurnFleckPaper, bruBurnFleckProfiles, projectedScatterPct,
    withExportSettings, abrTransferWarnings, kritaFlowWarnings, cspPcFlowWarnings, bruPcPressureWarnings,
    toolArchiveMatches, sameNativeGeometry, sanitizeName, yieldTick, packDisplayName, brushGroupPath
  });

  function hasTipPixels(tip) {
    const n = tip && tip.w * tip.h;
    return !!(n > 0 && ((tip.rgba && tip.rgba.length >= n * 4) ||
      (!tip.rgba && tip.data && tip.data.length >= n * (tip.bpp || 1))));
  }

  function uniqueNames(brushes) {
    // #48（WorkBuddy 第106轮）：统一去重口径——大小写折叠（Windows/PS 文件名与预设名大小写不敏感，
    // 'ABC'/'abc' 会互相覆盖导致预设与采样错位）；加后缀后复核 60 字符上限。
    const nextName = util.createExportNamer(60);
    return brushes.map((b, i) => nextName(sanitizeName(b.name, i)));
  }

  const api = { bruGroupPrefixesSupported:true, bruMultiParentSupported:true, planBruGrouping, groupBrushBuckets, detect, detectZipBlob, parseFile, parseBlobAsync, restoreHsjTips, restoreProcreateBundled, builtinTipKey, expandArchive, matchCompanionPatterns, mergeLooseSplitFiles, synthTip, selectAbrPatterns, makeBru, makeBruPack, makeBruPackAsync, burntOutlineCandidate, expandBurntOutlineVariants, makeBruDualPair, buildBruDualPairBrushes, dualNeedsPair, autoAbrEmbedded, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus, makeAbrPack, makeAbrPackAsync, makeTplPack, makeUdongmanPack, makeUdongmanSutPack, makeUdongmanMtdPack, parseMtd, makeAbrPassthrough, makePatternFile, makeTexturePng, textureGray, textureKey, mergePatternFiles, grainNoise, bakeGrainIntoRGBA, bakeTextureIntoRGBA, makeInstallScripts, brushLossReport, buildCompareHtml, tipSourceAudit, tipSourceHint, brushParamInfo, brushParamText, parseFileAsync, makeProcreateBrush, makeProcreateBrushset, makeProcreateBrushsetAsync, makeProcreateLibraryAsync, makeGbr, makeGdyn, makeBs, makeMyb, makeIbisPaintIpv, makeIbisPaintPack, makeGih, makeGihFiles, makePainter, makeMdp, makeMediBangBrush, makeMediBangIniPack, makeIpcfg, makePrbr, packPrbrFiles:infpainter.writePack, makeGoPaintAbr, makeGoPaintBrush, makeGoPaintSet, makeGoPaintGroup, makeSai2Files, makeSai2Pack, makeKritaBundle, makeTipPng, makeTipPngPack, tipToRGBA, bakeTipTransform, sanitizeName, uniqueNames, extLabel };
  api.abrGroupPrefixesSupported = true;
  api.abrMaxGroupDepth = abrMaxGroupDepth;
  api.bruStampForExport = bruStampForExport;
  /* 写出口统一过一遍数值卫生（见 sanitizeBrushNumbers）。包装不改变函数签名：
     数组入口逐支处理，单支入口直接处理，字节/字符串入口原样放行。
     只有真的钳制过才替换参数并附加 warnings，合法样本走原路径零影响。 */
  const GUARDED_WRITERS = ['makeBru', 'makeBruPack', 'makeBruPackAsync', 'makeBruDualPair', 'makeAbrPack', 'makeAbrPackAsync', 'makeTplPack',
    'makeUdongmanPack', 'makeUdongmanSutPack', 'makeUdongmanMtdPack', 'makePatternFile', 'makeTexturePng',
    'makeProcreateBrush', 'makeProcreateBrushset', 'makeProcreateBrushsetAsync', 'makeProcreateLibraryAsync', 'makeGbr', 'makeGdyn', 'makeBs', 'makeMyb', 'makeIbisPaintIpv', 'makeIbisPaintPack', 'makeKpp', 'makeGih', 'makeGihFiles',
    'makePainter', 'makeMdp', 'makeMediBangBrush', 'makeMediBangIniPack', 'makeIpcfg', 'makePrbr',
    'makeGoPaintAbr', 'makeGoPaintBrush', 'makeGoPaintSet', 'makeGoPaintGroup',
    'makeSai2Files', 'makeSai2Pack', 'makeKritaBundle', 'makeTipPng', 'makeTipPngPack'];
  /* 【第198轮】画世界 BRU 的 f123 存的是「1 - 界面纹理深度」（真机：f123=0.21 ↔ 界面 79%，见 makeBru 注释），
     bru.js 读出的 textureDepth 是这个原始值，BRU→BRU 往返要靠它原样写回。
     但其它格式把 textureDepth 当「深度」用：画世界官方「小方块/网点」这类笔刷 f123 缺省(=0，界面 100%)，
     转出去成了深度 0，纹理整张丢掉，只剩一个实心圆糊成一坨。
     所以只在**非 BRU 写出口**换算成界面深度，并标记纹理按画布坐标采样（Procreate 写成「纹理化」）。 */
  const BRU_WRITERS = ['makeBru', 'makeBruPack', 'makeBruPackAsync', 'makeBruDualPair'];
  // Measured RGB/alpha plate on Paint World Pro 3.5.0, 44 swatches,
  // two stroke positions. Only full-strength blend 4 uses these curves.
  // Interpolate before rounding; count 2 is a second rendering pass.
  const bruEdgeInput = [0,5.858,14.767,15.760,16.211,17.656,19.100,19.596,20.544,
    21.988,23.455,26.828,28.351,32.333,33.225,38.100,39.776,42.975,47.322,93];
  const bruEdgeOnce = [0,0,3,5,7,15,25,30,39,56,74.5,125,150,200,210,242,248,253,254,254];
  const bruEdgeTwice = [0,0,5,10,13,26,44,52,69,100,133.5,206,229,251,253,254,254,254,254,254];
  function bruEdgeInk(d,curve) {
    if (!curve) return Math.round(d);
    let i=1;
    while (i < bruEdgeInput.length-1 && d > bruEdgeInput[i]) i++;
    const t=(d-bruEdgeInput[i-1])/(bruEdgeInput[i]-bruEdgeInput[i-1]);
    return Math.round(curve[i-1] + t*(curve[i]-curve[i-1]));
  }

  // The source's strong antialiasing filters alpha and premultiplied
  // intensity before the edge pass. Filtering the nonlinear result instead
  // loses thin metal details. Use a triangle the width of the output pixel.
  function bruStampPixels(b,curve,scale) {
    const {w,h,rgba:src}=b.tip;
    const diameter = Math.round(b.sizePx * scale);
    const ratio = b.antialiasLevel === 3 && diameter >= 16 && diameter < Math.max(w,h)
      ? diameter / Math.max(w,h) : 1;
    const width=Math.max(1,Math.round(w*ratio)), height=Math.max(1,Math.round(h*ratio));
    const rgba=new Uint8Array(width*height*4).fill(255);
    let peak=0;
    if (ratio === 1) {
      for (let o=0; o<src.length; o+=4) {
        const a=src[o+3]/255, g=(src[o]+src[o+1]+src[o+2])/765;
        const ink=bruEdgeInk(a*a*(93-91*a*g),curve);
        rgba[o+3]=ink;
        if (ink>peak) peak=ink;
      }
    } else {
      const dx=w/width, dy=h/height;
      for (let y=0;y<height;y++) {
        const cy=(y+.5)*dy-.5;
        const top=Math.max(0,Math.ceil(cy-dy)), bottom=Math.min(h-1,Math.floor(cy+dy));
        for (let x=0;x<width;x++) {
          const cx=(x+.5)*dx-.5;
          const left=Math.max(0,Math.ceil(cx-dx)), right=Math.min(w-1,Math.floor(cx+dx));
          let a=0,ag=0,n=0;
          for (let j=top;j<=bottom;j++) {
            const wy=dy-Math.abs(j-cy);
            for (let i=left;i<=right;i++) {
              const weight=wy*(dx-Math.abs(i-cx)), o=4*(j*w+i), u=weight*src[o+3];
              n+=weight; a+=u; ag+=u*(src[o]+src[o+1]+src[o+2]);
            }
          }
          a/=255*n;
          ag/=765*255*n;
          const ink=bruEdgeInk(a*a*(93-91*ag),curve);
          rgba[(y*width+x)*4+3]=ink;
          if (ink>peak) peak=ink;
        }
      }
    }
    return peak>2 ? {w:width,h:height,rgba} : null;
  }

  // BRU v8 f155 is independent of f42 (RGB to opacity). On a light
  // canvas its isolated, unbordered stamps follow an alpha-squared
  // response. Keep the original PNG for BRU and any unverified mode.
  function bruStampForExport(b, opts) {
    const original = b._rawState;
    if (!original?._bruRgbStamp || !b._rawTipPng?.length || !b._rawMeta?.length ||
        b.bruVersion !== 8 || b.bruShapeRgbOpacity || b.bruShapeInverted ||
        b.hasTexture || b.dualOn || b.dualTip || b.dualSubBrush || b.wetEdgesOn ||
        b.smudgeOn || b.colorDynamicsOn || b._nativeArchiveBackup ||
        b._procreateDualBridge || b._carriedProcreateGrain || b._pcScalar ||
        !b.tip?.rgba || !b.oldTexId || b.oldTexId !== original.oldTexId ||
        b.tip.rgba.length !== b.tip.w * b.tip.h * 4) return b;
    const fields = pbScan(b._rawMeta, 0, b._rawMeta.length);
    const switches = fields.filter(t => t.f === 155);
    if (fields[fields.length - 1]?.end !== b._rawMeta.length || switches.length !== 1 ||
        switches[0].w !== 0 || switches[0].value !== 1 ||
        util.md5(b._rawTipPng) !== b.oldTexId.toLowerCase() ||
        util.brushFingerprint({tip:b.tip}) !== original._bruRgbStamp) return b;
    // The unbordered single-pass medium AA stamps use the same
    // unfiltered RGB response as level 0. Keep their original frame.
    const medium = b.antialiasLevel === 2 && !b.borderOn && b.renderCount === 1;
    if (original.borderOn !== b.borderOn || original.antialiasLevel !== b.antialiasLevel ||
        original.renderCount !== b.renderCount || (!medium && ![0,3].includes(b.antialiasLevel)) ||
        ![1,2].includes(b.renderCount)) return b;
    if (b.borderOn && (b.borderBlend !== 4 || b.borderStrength !== 100 || b.borderBrightness !== 100 ||
        original.borderBlend !== 4 || original.borderStrength !== 100 || original.borderBrightness !== 100))
      return b;
    const curve = b.borderOn ? (b.renderCount===2 ? bruEdgeTwice : bruEdgeOnce) : null;
    const scale = Number(opts?.sizeScale);
    const tip = bruStampPixels(b,curve,scale>0 && Number.isFinite(scale) ? scale : 1);
    // A prepared stamp has to keep the original outer frame for spacing.
    if (!tip) return b;
    // Measure before converting the stamp RGB into opacity. Legacy spacing
    // uses the original rotated span, native spacing uses the short edge.
    const span = opts?.referenceFrame === 'legacy'
      ? procreate.tipAlongSpanRatio(b.tip, b.angle)
      : procreate.tipAlongSpanRatio(b.tip, 0, true);
    return {...b, tip, _bruStampSpan:span};
  }

  function prepareBruForCrossFormat(brush, opts, legacyStamp) {
    if (!brush || typeof brush !== 'object' || brush instanceof Uint8Array) return brush;
    if (brush.source !== 'bru') return brush;
    let out = legacyStamp ? brush : bruStampForExport(brush,opts);
    if (brush.hasTexture && !brush._bruDepthAsUi && !brush._bruPaperDepthUi) {
      const raw = Number(brush.textureDepth);
      out = Object.assign({}, brush, {
        textureDepth: 1 - (Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0),
        textureCanvasSpace: true
      });
      // Validate before converting the BRU depth scale. Rebase the snapshot
      // only when the source pixels and texture settings are still intact.
      // A clone for tip or name edits can lose the nonenumerable depth flag.
      if (brush._rawState?._bruPaperState) out._bruPaperDepthUi = true;
      if (brush._procreateGrainChunk) {
        out._procreateGrainState = unchangedProcreateGrain(brush) ? procreateGrainState(out) : undefined;
      }
      if (brush._procreateDualBridge || brush._nativeArchiveBackup || (brush._noShapeMark && brush._noShapeMark.library)) out._procreateDualDepthUi = true;
      Object.defineProperty(out, '_bruDepthAsUi', { value: true, enumerable: false, configurable: true });
    }
    const sub = brush.dualSubBrush;
    if (brush.dualOn && !brush.dualTip && sub && sub.bruProceduralTip) {
      if (out === brush) out = Object.assign({}, brush);
      out.dualTip = synthTip(Object.assign({}, sub, { angle: 0, roundness: 100 }));
    }
    return out;
  }
  // Procreate maps a Photoshop sample's aspect to its square Shape.
  // Remove the verified projection before the next writer sizes the tip.
  // Photoshop/TPL already do so in abrPackItem. Leave native saves alone.
  const PROJECTED_SHAPE_WRITERS = new Set(BRU_WRITERS.concat([
    'makeGoPaintBrush','makeGoPaintSet','makeGoPaintGroup',
    'makeUdongmanSutPack','makeUdongmanMtdPack','makeKpp','makeKritaBundle',
    // Bitmap consumers need the authored frame even when they flatten
    // the tip or export a collection. Parameter-only formats keep the
    // Procreate geometry, as they cannot carry the original sample.
    'makeGbr','makeGih','makeGihFiles','makeIbisPaintIpv','makeIbisPaintPack',
    'makePainter','makeMdp','makeMediBangBrush','makeMediBangIniPack','makePrbr',
    'makeSai2Files','makeSai2Pack','makeTipPng','makeTipPngPack'
  ]));
  // Convert at the original diameter. Export scaling then preserves the
  // step relative to the tip. Only Procreate's additive offsets depend
  // on the final diameter; its measured inverse also guards the size cap.
  function ibisExportPitch(b, opts, toProcreate) {
    if (!toProcreate && b.sizePx <= 30) return;
    const pitch = ibispaint.restoredSamplePitch(b, opts);
    if (pitch === undefined || !toProcreate) return pitch;
    const size = Math.min(4096, withSizeAndSpacing(b, opts).sizePx);
    return procreate.abrPitchForSize(procreate.inverseSamplePitch(pitch, size), size);
  }
  // Photoshop 27.2 quantizes sampled-tip spacing to an integer percent
  // of the short edge. A symmetric trim of transparent pixels can shorten
  // that edge without moving the center or changing the long-edge scale.
  function ibisAbrFrame(b, pitch, opts = {}) {
    const n = b.tip?.w;
    if (!(pitch > 0 && n >= 16 && n <= 512 && b.tip.h === n && b.tip.rgba?.length === 4*n*n) ||
        b._ipvMeta?.pitch || b.angle || b.angleFollowStroke || b.angleJitterDeg || b.scatterOn ||
        b.pressureSize || b.taperOn || b.speedSizeDyn || b.sizeJitterPct || b.spacingJitterPct || b.roundnessJitterPct ||
        b.dynamicsControlSize || b.dynamicsControlAngle || b.dynamicsControlRoundness ||
        opts.allowSubOneSpacing || opts.maxTipSize < n || opts.scatterScale !== undefined ||
        (opts.sizeScale !== undefined && opts.sizeScale !== 1) || !b._ipvMeta?.frameState ||
        b._ipvMeta.frameState !== util.brushFingerprint({...b,name:''})) return;
    const slider = Math.ceil(pitch);
    const desired = Math.round(n * (1 - pitch/slider) / 2);
    const error = Math.abs(Math.max(1, Math.round(pitch)) - pitch);
    if (!desired || error < 1e-5) return;
    const pixels = b.tip.rgba;
    let xPad = n, yPad = n;
    for (let y=0, i=3; y<n; y++) for (let x=0; x<n; x++, i+=4) {
      if (!pixels[i]) continue;
      xPad = Math.min(xPad, x, n-1-x);
      yPad = Math.min(yPad, y, n-1-y);
      if (xPad <= 2 && yPad <= 2) return;
    }
    if (xPad === n) return;
    // Keep two transparent texels for interpolation. Accept a partial
    // correction only when it beats the original rounded interval.
    const trim = Math.min(desired, Math.max(xPad, yPad) - 2);
    const side = n - 2*trim;
    // Photoshop rounds the rendered short side before applying spacing.
    // On small tips this can reverse the benefit of a fractional crop.
    const diameter = Math.round(b.sizePx);
    const rendered = Math.round(side * diameter / n);
    if (trim <= 0 || !rendered || Math.abs(slider*side/n - pitch) >= error ||
        Math.abs(slider*rendered/diameter - pitch) >= error) return;
    const w = xPad >= yPad ? side : n, h = xPad >= yPad ? n : side;
    return {w,h,slider,step:slider*rendered/100};
  }

  function applyIbisAbrFrame(b, frame) {
    const {w,h,slider} = frame, n = b.tip.w, rgba = new Uint8Array(4*w*h);
    let start = 2*((n-h)*n + n-w);
    for (let row=0; row<h; row++, start+=4*n)
      rgba.set(b.tip.rgba.subarray(start,start+4*w),row*4*w);
    return {...b, spacingPct:slider, tip:{...b.tip,w,h,rgba}};
  }

  const GO_NATIVE_WRITERS = new Set(['makeGoPaintBrush','makeGoPaintGroup','makeGoPaintSet']);
  // These destinations have separate native Flow and Opacity controls.
  // Photoshop, Procreate and the BRU writer have their own layer logic.
  const SEPARATE_FLOW_WRITERS = new Set([...GO_NATIVE_WRITERS,
    'makeUdongmanSutPack','makeUdongmanMtdPack']);
  // Only these public writers take a boolean pressure override and do not
  // already normalize this alias. Keep the original mode for native rebuild
  // decisions (notably SUT/MTD). BRU has its own native bridge guard.
  const PRESSURE_OFF_WRITERS = new Set([
    'makeAbrPack','makeAbrPackAsync','makeTplPack','makeGoPaintAbr','makeUdongmanPack',
    'makeUdongmanSutPack','makeUdongmanMtdPack','makeGoPaintBrush','makeGoPaintSet','makeGoPaintGroup',
    'makeProcreateBrush','makeProcreateBrushset','makeProcreateBrushsetAsync','makeProcreateLibraryAsync',
    'makeKpp','makeKritaBundle','makeGdyn','makeBs','makeMyb','makeIbisPaintIpv','makeIbisPaintPack','makePainter','makePrbr','makeIpcfg',
    'makeMediBangBrush','makeMediBangIniPack','makeSai2Files','makeSai2Pack'
  ]);
  for (const writerName of GUARDED_WRITERS) {
    const fn = api[writerName];
    if (typeof fn !== 'function') continue;
    const crossFormat = BRU_WRITERS.indexOf(writerName) < 0;
    api[writerName] = function (first) {
      const args = Array.prototype.slice.call(arguments);
      if (args[1]?.pressureMode === 'off' && args[1].pressure === undefined &&
          PRESSURE_OFF_WRITERS.has(writerName)) {
        args[1] = Object.assign({}, args[1], { pressure:false });
      }
      const geometry = PROJECTED_SHAPE_WRITERS.has(writerName);
      const layered = writerName.startsWith('makeProcreate') || writerName.startsWith('makeAbrPack') ||
        writerName === 'makeTplPack' || writerName === 'makeGoPaintAbr' || writerName === 'makeUdongmanPack';
      function forTarget(b) {
        // BRU exposes native and common tilt controls. Apply only explicit
        // edits, retaining untouched archive/pressure settings and zeroes.
        if (b?.source === 'bru' && b._rawState && !writerName.startsWith('makeBru')) {
          const saved = b._rawState, enabled = b.bruTiltOn;
          if (b.bruTiltAngleDeg !== saved.bruTiltAngleDeg && Number.isFinite(b.bruTiltAngleDeg))
            b = {...b,tiltAngleDeg:b.bruTiltAngleDeg};
          const axes = [['bruTiltSize','tiltSizeDyn'],['bruTiltOpacity','tiltOpacityDyn'],
            ['bruTiltGradation','tiltGradationDyn'],['bruTiltSpread','tiltSpreadDyn']];
          for (const [key,common] of axes) {
            if (b[key] === saved[key] && enabled === saved.bruTiltOn) continue;
            if (b[key] === undefined && b[common] === undefined) continue;
            b = {...b,[common]:enabled === false ? 0 : (b[key] ?? 0)};
          }
        }
        // The native GoPaint writer maps the original interval to a
        // quadratic slider, while its ABR export takes a linear step.
        if (b?.source === 'ibispaint' && !writerName.startsWith('makeIbisPaint') && !GO_NATIVE_WRITERS.has(writerName)) {
          const pitch = ibisExportPitch(b, args[1], writerName.startsWith('makeProcreate'));
          if (pitch !== undefined) {
            const frame = writerName.startsWith('makeAbrPack') && ibisAbrFrame(b, pitch, args[1] || {});
            b = frame ? applyIbisAbrFrame(b, frame) : {...b, spacingPct:pitch};
          }
        }
        if (b?.source === 'krita' && writerName !== 'makeKritaBundle' && writerName !== 'makeKpp' &&
            krita.dormantPixelFlow(b, args[1]))
          b = {...b, flowPct:1, _mappedBuildUpFlow:true};
        if (SEPARATE_FLOW_WRITERS.has(writerName)) b = ir.separateFlowAxes(b);
        // Some callers supply the blend only on the active secondary.
        // Resolve before native comparisons and retain explicit zero modes.
        if (layered && b?.dualOn && b.dualTip && b.dualBlendMode === undefined &&
            b.dualBrush?.enabled !== false && !(b.source === 'bru' && b.bruDualEnabled === false)) {
          const mode = b.dualBrush?.blend;
          if (typeof mode === 'string' && mode) b = {...b,dualBlendMode:mode};
          else if (Number.isInteger(mode)) {
            if (b.source === 'procreate' && mode >= 0 && mode <= 30) b = {...b,dualBlendMode:mode};
            if (b.source === 'bru' && b.bruDualBlendMode === mode && ir.DUAL_BLEND.BRU_NAMES[mode])
              b = {...b,dualBlendMode:ir.DUAL_BLEND.BRU_NAMES[mode]};
          }
        }
        if (b?.source === 'procreate' && !writerName.startsWith('makeProcreate')) {
          // Numeric dual modes changed in the target reference frame.
          // Keep the previous meaning for compatibility exports without
          // touching the input or the independent legacy bake switch.
          if (!layered && Number.isInteger(b.dualBlendMode) &&
              (args[1]?.referenceFrame === 'legacy' || args[1]?.fidelity === false || args[1]?.forceRebuild)) {
            const mode = ir.DUAL_BLEND.legacyPcPairCode(b.dualBlendMode);
            if (mode !== b.dualBlendMode) b = {...b, dualBlendMode:mode};
          }
          // Resolve before projecting the shape. GoPaint verifies the two
          // independently editable source values against its native axes.
          if (!GO_NATIVE_WRITERS.has(writerName)) {
            const degrees = ir.procreateRotationDegrees(b);
            if (degrees !== b.angleJitterDeg) b = {...b,angleJitterDeg:degrees};
          }
          // Verify the PS origin before the IPV writer fits or bakes the mask.
          // Only pass the percentage, never the restored PS geometry or jitter.
          if (writerName === 'makeIbisPaintIpv' || writerName === 'makeIbisPaintPack')
            b = ibispaint.projectedRotation(b, args[1]);
          // Krita converts the native PC angle at its writer, including direct KPP.
          const keepAngle = writerName === 'makeKpp' || writerName === 'makeKritaBundle';
          return geometry ? procreate.restoreAbrSampleAspect(b, false, args[1], keepAngle) : b;
        }
        if (b?.source === 'gopaint' && !GO_NATIVE_WRITERS.has(writerName)) {
          const motion = gobrush.scatterForExport(b,args[1]);
          if (motion) return {...b,...motion,_gopaintMappedMotion:true};
        }
        const legacyStamp = args[1]?.referenceFrame === 'legacy' &&
          (writerName.startsWith('makeProcreate') || writerName.startsWith('makeAbrPack') || writerName === 'makeTplPack');
        return crossFormat ? prepareBruForCrossFormat(b,args[1],legacyStamp) : b;
      }
      if (Array.isArray(first)) {
        const mapped = first.map(forTarget);
        if (mapped.some((b,i) => b !== first[i])) first = mapped;
      } else first = forTarget(first);
      args[0] = first;
      let sanitized = first;
      let touched = false;
      let rejectedNativeFlow = false;
      const writesProcreate = writerName.startsWith('makeProcreate');
      const sanitizeForExport = function (b) {
        const keepNativeProcreateScale = writesProcreate &&
          (writerName === 'makeProcreateBrush' || brushsetFgBgDyn(args[1] || {}) === 0);
        const rawAbrDual = (writerName === 'makeAbrPack' || writerName === 'makeAbrPackAsync') &&
          keepAbrRaw(args[1]) && !args[1]?._sampleComputedAbrTip && b?.source === 'abr' && b._rawPreset &&
          b._rawDualObjc && !b.dualSubBrush && b._abrComputedDual;
        const clean = sanitizeBrushNumbers(b, keepNativeProcreateScale ? (args[1] || {}) : undefined, rawAbrDual?.hardness);
        // 只有数值防护新建的副本需要转接原档资格。原笔仍在真正写入时核验像素。
        if (clean === b) return b;
        const flowGuard = writesProcreate && clean._guardNotes?.findIndex(note => note.startsWith('flowPct '));
        if (Number.isInteger(flowGuard) && flowGuard >= 0) {
          const baseline = procreate.nativeGlazedFlowBase(b);
          if (baseline) {
            // 不把通用数值防护的结果误作用户对原生流量的明确修改。
            clean.flowPct = baseline.flowPct;
            clean._guardNotes.splice(flowGuard, 1);
            rejectedNativeFlow = true;
          }
        }
        if ((writerName === 'makeBruPack' || writerName === 'makeBruPackAsync') &&
            args[1]?._compactPrimaries?.size) guardedPackOrigins.set(clean, b);
        return clean;
      };
      if (Array.isArray(first)) {
        sanitized = first.map(sanitizeForExport);
        touched = sanitized.some(function (b, i) { return b !== first[i]; });
      } else if (first && typeof first === 'object' && !(first instanceof Uint8Array)) {
        sanitized = sanitizeForExport(first);
        touched = sanitized !== first;
      }
      if (!touched) return fn.apply(this, args);
      args[0] = sanitized;
      const out = fn.apply(this, args);
      const notes = collectGuardNotes(sanitized);
      if (!notes.length && !rejectedNativeFlow) return out;
      const messages = notes.length ? ['源参数超出目标格式可接受范围，已钳制后再写出：' + notes.slice(0, 6).join('；') +
        (notes.length > 6 ? ' 等 ' + notes.length + ' 项' : '')] : [];
      if (rejectedNativeFlow) messages.push('Procreate：无效的通用流量设置未覆盖原生渲染流量。');
      /* 【第285轮】异步写出口（makeAbrPackAsync / makeProcreateBrushsetAsync / makeBruPackAsync）
         返回的是 Promise，「给 Promise 挂 warnings」等于什么都没做——告警会凭空消失。
         这里区分 thenable：先等结果，再往结果上追加告警。 */
      const attach = function (res) {
        if (res && typeof res === 'object') {
          res.warnings = (Array.isArray(res.warnings) ? res.warnings : []).concat(messages);
        }
        return res;
      };
      if (out && typeof out.then === 'function') return out.then(attach);
      return attach(out);
    };
  }

  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { convert: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);

