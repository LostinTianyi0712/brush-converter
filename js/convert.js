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

  /* 锥度→PS渐隐（Fade）近似：ABR 没有锥度字段，用「渐隐」（控制码 1 + fStp 步数）
     模拟收笔时尺寸/不透明度衰减。ABR 每个笔尖属性只能挂一个控制源，
     笔压/倾斜已占用时不覆盖（优先保压感）。 */
  function abrTaperFade(brush) {
    if (!brush || !brush.taperOn) return { applied: false };
    const srcCtlSize = brush.dynamicsControlSize == null ? (pressureSizeOn(brush) ? 2 : (brush.tiltSizeDyn > 0 ? 3 : 0)) : brush.dynamicsControlSize;
    const srcCtlOpacity = brush.dynamicsControlOpacity == null ? (brush.pressureOpacity ? 2 : (brush.tiltOpacityDyn > 0 ? 3 : 0)) : brush.dynamicsControlOpacity;
    const taperSize = Math.max(0, Math.min(1, brush.taperSize === undefined ? 0.5 : brush.taperSize));
    const taperOpacity = Math.max(0, Math.min(1, brush.taperOpacity === undefined ? 0.5 : brush.taperOpacity));
    const out = { applied: false };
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
      if (!rawBrushUnchanged(b, opts)) return null;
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
      if (b && b._rawSutGroup === group) members.push({ brush: b, index: b._rawSutIndex });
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
    result.brushes.forEach(function (b, i) {
      b._rawSutGroup = group;
      b._rawSutIndex = i;
      b._rawBrushState = util.brushFingerprint(b);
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
    // Photoshop 2026 的 angleDynamics.bVTy=7 表示跟随笔迹方向。
    // 只补跨格式的朝向别名；原生 7 仍用于 ABR 原位修改和重建。
    if (brush.source === 'abr' && brush.dynamicsControlAngle === 7 && brush.bruRotationMode === undefined) {
      return {...brush, bruRotationMode:1};
    }
    // Procreate exposes both target aliases. A changed control must not be
    // overwritten by the unchanged snapshot of the other target's setting.
    if (brush.source==='procreate' && brush._rawNormalized) {
      const before=brush._rawNormalized;
      if (brush.bruRotationMode!==before.bruRotationMode && brush.dynamicsControlAngle===before.dynamicsControlAngle) return Object.assign({},brush,{dynamicsControlAngle:brush.bruRotationMode===1?6:0});
      if (brush.dynamicsControlAngle!==before.dynamicsControlAngle && brush.bruRotationMode===before.bruRotationMode) return Object.assign({},brush,{bruRotationMode:brush.dynamicsControlAngle===6?1:0});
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
    if (pixel) return brush.pressureFlow ? hsjModel.curveToInfluencePct(flow) : undefined;
    return hsjModel.curveToInfluencePct(
      (brush.procreatePressureCurves && brush.procreatePressureCurves.dynamicsPressureOpacityCurve) || flow);
  }

  function withExportSettings(brush, opts) {
    opts = opts || {};
    const b = withSizeAndSpacing(angleControlAliases(brush), opts);
    b.pressureSize = opts.pressure === undefined ? pressureSizeOn(brush) : !!opts.pressure;
    b.pressureOpacity = opts.pressure === false ? false : !!brush.pressureOpacity;
    if (opts.pressure === false && b.pressureFlow) b.pressureFlow = false;
    b.pressure = b.pressureSize || b.pressureOpacity;
    // Krita 的纹理随机偏移是两轴独立布尔，目标（Procreate/BRU f30/GoPaint）只有一个总开关；
    // 仅两轴相同时映射，且不覆盖显式/Procreate 原生的 textureOffsetJitter 偏好。
    if (b.source === 'krita' && b.hasTexture && b._kritaTextureOffset && typeof b.textureOffsetJitter !== 'boolean' &&
        typeof b._kritaTextureOffset.x === 'boolean' && b._kritaTextureOffset.x === b._kritaTextureOffset.y) {
      b.textureOffsetJitter = b._kritaTextureOffset.x;
    }
    return b;
  }

  // A .brushlibrary may come from Painter or Procreate. Only claim a
  // Painter ZIP on its own evidence, even inside another ZIP.
  function painterLibraryXml(bytes) {
    return painterlib.isDefinition(bytes) || painterlib.isLegacyDefinition(bytes);
  }

  function painterLibraryEntries(entries) {
    if (entries.some(e => !e.dir && /\.(brush|brushset)$/i.test(e.name))) return false;
    return painterlib.hasDefinitions(entries);
  }

  function detect(name, bytes) {
    const lower = (name || '').toLowerCase();
    const safe = function (fn) { try { return !!fn(); } catch (e) { return false; } };
    if (/\.params\.json$/.test(lower)) return 'csp-decrypted';
    if (medibangIni && safe(function () { return medibangIni.isIni(bytes); })) return 'mbini';
    if (sai2read && safe(function () { return sai2read.isToolnrm(bytes); })) return 'sai2tool';
    if (sai2read.isBrushIni(bytes)) return 'sai2ini';
    if (sai2dat && safe(function () { return sai2dat.isSai2Preset(bytes); })) return 'sai2preset';
    if (bru && safe(function () { return bru.isBru(bytes); })) return 'bru';
    if (csp && safe(function () { return csp.isSut(bytes); })) return 'sut';
    if (gobrush && safe(function () { return gobrush.isGobrush(lower); })) return 'gobrush';
    if (zip && safe(function () { return zip.isZip(bytes); })) {
      let zentries = null;
      try { zentries = zip.read(bytes); } catch (e) { /* ignore */ }
      if (zentries) {
        if (zentries.some(e => /^brush2\.ini$/i.test(e.name.replace(/^.*\//, '')))) return 'mbini_set';
        if (sai2settings && safe(function () { return sai2settings.isSettingsPack(bytes); })) return 'sai2settings';
        if (sai2read.isSai2Pack(bytes,zentries)) return 'sai2pack';
        if (zentries.some(e => /^paintoppresets\/[^/]+\.kpp$/i.test(e.name))) return 'kbundle';
        // Resource-only Krita bundles must not be interpreted as Painter's
        // brushes just because they also contain manifest.xml and meta.xml.
        const bundleMime = zentries.find(e => !e.dir && e.name === 'mimetype' && e.size <= 128);
        if (bundleMime && safe(() => util.utf8Decode(bundleMime.data()).trim() === 'application/x-krita-resourcebundle'))
          return 'kbundle';
        if (lower.endsWith('.mtd')) return 'mtd'; // 优动漫绘画助手素材包（zip 壳），须先于 Painter 库判定
        /* 第201轮（第189轮审查 P2-#15）：Procreate 判定提到 Painter 之前。Painter 库的判定条件是「有任意 .xml」，
           带 readme.xml 之类附件的 .brushset 以前会被当成 Painter 库解析失败；Painter 库里不会有 Brush.archive。 */
        if (lower.endsWith('.brushlibrary') && zentries.some(e => !e.dir && /\.brush$/i.test(e.name)))
          return safe(() => procreate.folderLibraryMembers(zentries)) ? 'procreate' : null;
        if (zentries.some(e => /Brush\.archive$/i.test(e.name))) return 'procreate';
        // A folder ZIP can contain independent sets and an XML readme.
        // Leave it to expandArchive rather than inventing a Painter preset.
        if (zentries.some(e => !e.dir && /\.(brush|brushset)$/i.test(e.name))) return null;
        const libraries = zentries.filter(e => !e.dir && /\.brushlibrary$/i.test(e.name));
        if (libraries.length) {
          // Large or multi-library wrappers also use ordinary ZIP expansion.
          if (libraries.length !== 1 || libraries[0].size > 16 * 1024 * 1024) return null;
          return safe(() => painterLibraryEntries(zip.read(libraries[0].data()))) ? 'painter' : null;
        }
        if (lower.endsWith('.brushlibrary')) return safe(() => painterLibraryEntries(zentries)) ? 'painter' : null;
        if (painterlib && safe(function () { return painterlib.isLibraryZip(bytes, zentries); })) return 'painter';
        if (lower.endsWith('.mtd')) return 'mtd';
        /* 第164轮：Infinite Painter .prbr 与 ZIP 壳的 .mdp 各自已有 reader，
           但过去 detect() 没接线，导致「转出到 .prbr/.mdp 后无法再转入」。
           放在所有容器特征之后，避免抢走 SAI2 / Procreate / Krita / 优动漫包。 */
        if (infpainter && safe(function () { return infpainter.isPrbr(bytes); })) return 'prbr';
        if (/\.mdp$/i.test(lower) && genericBrush && safe(function () { return genericBrush.isMdp(bytes, name); })) return 'mdpzip';
      }
      if (lower.endsWith('.prbr')) return 'prbr';
      if (lower.endsWith('.mdp')) return 'mdpzip';
      return null;
    }
    if (tpl && safe(function(){return tpl.isTpl(bytes);})) return 'tpl';
    /* MediBang 原生 .mdp 是 'mdipack' 魔数的二进制材质，不是 ZIP；reader 早已存在。 */
    if (medibang && safe(function () { return medibang.isMdp(bytes); })) return 'mdp';
    if (bytes && bytes.length > 10 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x54) return 'pat';
    if (abr && safe(function () { return abr.isAbr(bytes); })) return 'abr';
    if (krita && safe(function () { return krita.isKpp(bytes); })) return 'kpp';
    if (gimp && safe(function () { return gimp.isGbr(bytes); })) return /.gih$/i.test(lower) ? 'gih' : 'gbr';
    if (mypaint && safe(function () { return mypaint.isMyb(bytes); })) return 'myb';
    if (ibispaint && safe(function () { return ibispaint.isIpv(bytes); })) return 'ibispaint';
    if (lower.endsWith('.brushlibrary')) return safe(() => painterLibraryXml(bytes)) ? 'painter' : null;
    if (safe(() => painterlib.isDefinition(bytes)) || safe(() => genericBrush.isPainterXml(bytes))) return 'painter';
    // extension fallbacks
    if (lower.endsWith('.abr')) return 'abr';
    if (lower.endsWith('.tpl')) return 'tpl';
    if (lower.endsWith('.bru')) return 'bru';
    if (lower.endsWith('.brush') || lower.endsWith('.brushset')) return 'procreate';
    if (lower.endsWith('.kpp')) return 'kpp';
    if (lower.endsWith('.gbr')) return 'gbr';
    if (lower.endsWith('.gih')) return 'gih';
    if (lower.endsWith('.myb')) return 'myb';
    if (lower.endsWith('.brushcategory')) return 'painter';
    if (lower.endsWith('.sut')) return 'sut';
    if (lower.endsWith('.mtd')) return 'mtd';
    if (lower.endsWith('.gobrush') || lower.endsWith('.gobrushes')) return 'gobrush';
    if (lower.endsWith('.prbr')) return 'prbr';
    if (lower.endsWith('.ipv')) return 'ibispaint';
    return null;
  }

  function extLabel(kind) {
    return {
      abr: 'Photoshop ABR',
      tpl: 'Photoshop 工具预设 TPL',
      procreate: 'Procreate 笔刷',
      bru: '画世界Pro BRU',
      kpp: 'Krita KPP',
      gbr: 'GIMP GBR',
      gih: 'GIMP GIH',
      myb: 'MyPaint MYB',
      ibispaint: '爱笔思画 IPV',
      painter: 'Corel Painter',
      mdp: 'MediBang MDP',
      prbr: 'Infinite Painter PRBR',
      mdpzip: 'MediBang MDP 笔刷包（ZIP）',
      sut: '优动漫 / CSP SUT（部分读取）',
      udongman: '优动漫 / CSP（ABR兼容）',
      gobrush: '天生会画 GoBrush',
      kbundle: 'Krita 资源包 BUNDLE',
      'csp-decrypted': 'CSP 解密目录',
      mbini: 'MediBang 云笔刷 Brush2.ini',
      'mbini_set': 'MediBang 云笔刷包',
      sai2pack: 'SAI 2 素材包',
      sai2ini: 'SAI 2 笔刷 ini',
      sai2tool: 'SAI 2 笔刷预设 toolnrm',
      sai2preset: 'SAI 2 原生工具预设（只读识别）',
      sai2settings: 'SAI 2 设置包（工具+素材，只读）',
      pat: 'Photoshop 图案 PAT',
      gobrushSet: '天生会画笔刷组'
    }[kind] || kind;
  }

  /** Krita resource bundle (.bundle): collect every paintoppresets/*.kpp. */
  function parseKritaBundle(name, bytes) {
    const entries = zip.read(bytes);
    const presets = entries.filter(e => !e.dir && /^paintoppresets\/[^/]+\.kpp$/i.test(e.name));
    if (!presets.length) throw new Error('该 Krita 资源包没有笔刷预设（.kpp），无法转换为笔刷');
    const brushes = [];
    const warnings = [];
    const resourceMap = Object.create(null);
    const pool = krita.brushResourcePool();
    for (const e of entries) {
      try {
        const d = e.data();
        const buf = d instanceof Uint8Array ? d : new Uint8Array(d);
        resourceMap[e.name] = buf;
        pool.add(e.name, buf);
        const base = String(e.name).replace(/^.*\//, '');
        if (!resourceMap[base]) resourceMap[base] = buf;
      } catch (err) { /* skip */ }
    }
    for (const entry of presets) {
      // 第一轮已经解压并做过 CRC 校验，直接复用，避免同一 KPP 再 inflate 一次。
      const data = resourceMap[entry.name];
      if (!data) { warnings.push(entry.name + ' 读取失败'); continue; }
      try {
        const r = krita.parseKpp(data, entry.name, resourceMap, pool);
        (r.brushes || []).forEach(function (b) {
          b.source = 'krita';
          b.bundle = name;
          brushes.push(b);
        });
        (r.warnings || []).forEach(function (w) { warnings.push(w); });
      } catch (e) {
        warnings.push(entry.name + ': ' + e.message);
      }
    }
    if (!brushes.length) throw new Error('Krita 资源包里没有可用预设');
    return { brushes, warnings };
  }

  function b64ToBytes(s) {
    if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(s), 'base64'));
    const bin = atob(String(s));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  /** 优动漫 .mtd（绘画助手素材包，实测与逆向确认的 zip 壳）。两种形态：
   *  1) 内含 .sut 成员 → 逐个 parseSut，参数真实可转换；
   *  2) 仅 CSP 素材文件夹（catalog.xml + data/material.layer + thumbnail）→
   *     material.layer 是 C2F 私有加密容器（实测高熵，无法解出参数），
   *     此时诚实报错并给出解锁路径，不产出假笔刷。 */
  function parseMtd(name, bytes, options) {
    let entries;
    try { entries = zip.read(bytes); } catch (e) { throw new Error('这个 .mtd 不是有效的 zip 素材包：' + e.message); }
    const warnings = [];
    const sutEntries = [];
    let catalogXml = null;
    let hasMaterialLayer = false;
    for (const e of entries) {
      if (e.dir) continue;
      const norm = e.name.replace(/\\/g, '/');
      const base = norm.split('/').pop();
      if (/\.sut$/i.test(base)) sutEntries.push({ name: base, data: e.data() });
      else if (/^catalog\.xml$/i.test(base)) {
        // 取最浅层（zip 可能包一层 uuid 目录）
        if (!catalogXml || norm.split('/').length < catalogXml.path.split('/').length) catalogXml = { data: e.data(), path: norm };
      } else if (/material\.layer$/i.test(norm)) hasMaterialLayer = true;
    }
    if (sutEntries.length) {
      const brushes = [];
      for (const s of sutEntries) {
        let r;
        try {
          r = csp.parseSut(s.data, s.name, options);
          // MTD 中的每个 SUT 仍是一个独立的原生源；改 source 后才记录快照。
          for (const b of r.brushes) b.source = 'mtd';
          attachNativeSutGroup(r, s.data, s.name, options);
        } catch (err) { warnings.push('跳过无法解析的 ' + s.name + '：' + err.message); continue; }
        brushes.push(...r.brushes);
        if (r.warnings && r.warnings.length) warnings.push(...r.warnings);
      }
      if (!brushes.length) throw new Error('这个 .mtd 里的 .sut 都无法解析');
      // 多个 .sut 的读取限制警告通常逐个重复，去重后再展示
      const dedup = [];
      for (const w of warnings) if (dedup.indexOf(w) < 0) dedup.push(w);
      dedup.unshift('已从优动漫素材包' + (name ? '「' + name + '」' : '') + '内的 ' + sutEntries.length + ' 个 .sut 解析出笔刷');
      return { brushes: brushes, warnings: dedup };
    }
    if (catalogXml || hasMaterialLayer) {
      let matName = '';
      if (catalogXml) {
        try {
          const text = util.utf8Decode(catalogXml.data);
          const m = text.match(/<name>([\s\S]*?)<\/name>/);
          if (m) matName = m[1].trim();
        } catch (e) { void e; }
      }
      throw new Error(
        '这是优动漫「绘画助手」导出的加密素材包（.mtd）：笔刷参数存于 CELSYS 私有加密容器（material.layer），本工具无法读取' +
        (matName ? '（素材名：' + xmlUnescape(matName) + '）' : '') + '。' +
        '要转换参数请：双击 .mtd 用绘画助手安装到优动漫 PAINT → 在子工具面板选中该笔刷 → 面板菜单导出子工具（.sut）→ 再把 .sut 拖入本工具。'
      );
    }
    throw new Error('.mtd 里既没有 .sut 也没有 CSP 素材结构（catalog.xml / material.layer），无法识别');
  }

  function xmlUnescape(s) {
    return String(s || '')
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&');
  }

  /* BRU f7 引用内置 psN 或预设自带的 textures/ 文件。纹理 f6 与笔尖独立。 */
  function builtinTipKey(b) {
    if (!b) return null;
    const old = String(b.oldTexId || '').replace(/\u0000+$/, '').replace(/\\/g, '/').toLowerCase();
    return /^(?:ps[1-9][0-9]*|textures\/[a-z0-9_-]+\.png)$/.test(old) ? old : null;
  }

  function restoreHsjTips(result, opts) {
    if (!result || !result.brushes) return 0;
    // 主笔有图不代表副笔也有图。只补显式内置引用，不改用户已有的副笔尖。
    const missing = result.brushes.filter(function (b) {
      if (!b || b.source !== 'bru') return false;
      const sub = b.dualSubBrush;
      return (!b.tip && builtinTipKey(b)) ||
        (sub && !sub.tip && !b.dualTip && !(b.dualBrush && b.dualBrush.tip) && builtinTipKey(sub));
    });
    if (!missing.length) return 0;
    let lib = null;
    if (isNode) {
      /* 小包版/网页包可能不带 core/hsj-shapes.js（14MB）。缺文件按「没有内置库」处理：
         浏览器端 root.BC.hsjShapes 为空时本来就 return 0，Node 端不该反过来抛
         MODULE_NOT_FOUND 把整次解析带崩。其它 require 错误照常抛出。 */
      try { lib = require('./hsj-shapes.js'); }
      catch (e) { if (!e || e.code !== 'MODULE_NOT_FOUND') throw e; }
    } else lib = root.BC.hsjShapes;
    const resMap = opts && opts.shapeResources && typeof opts.shapeResources.get === 'function' ? opts.shapeResources : null;
    if (!lib && !resMap) return 0;
    function loadTip(b, main) {
      const key = builtinTipKey(b);
      if (!key) return null;
      const raw = lib ? lib.get(key) : null;
      const file = key.startsWith('textures/') ? key.slice('textures/'.length) : key + '.png';
      const bytes = raw ? b64ToBytes(raw) : resMap && resMap.get(file);
      if (!(bytes instanceof Uint8Array)) return null;
      try {
        const image = png.decode(bytes);
        const tip = { w: image.width, h: image.height, rgba: png.toMaskRgba(image.rgba) };
        // A user-supplied replacement that happens to use the same filename
        // is not evidence that this still is the built-in brush shape.
        if (main && raw && b._bruNativeBuiltinMain === b.oldTexId) {
          b._bruNativeBuiltinTipState = util.brushFingerprint({ tip });
        }
        return tip;
      } catch (e) { return null; }
    }
    let count = 0;
    missing.forEach(function (b) {
      const sub = b.dualSubBrush;
      const mainTip = !b.tip && loadTip(b, true);
      const subTip = sub && !sub.tip && !b.dualTip && !(b.dualBrush && b.dualBrush.tip) && loadTip(sub);
      if (!mainTip && !subTip) return;
      const pristine = (b._rawBru || b._bruLayout) && rawBrushUnchanged(b);
      if (mainTip) {
        b.tip = mainTip;
        b._tipFromBuiltin = b.oldTexId;
        if (b.tipSource === 'synth') delete b.tipSource;
        count++;
      }
      if (subTip) {
        sub.tip = b.dualTip = subTip;
        sub._tipFromBuiltin = sub.oldTexId;
        if (b.dualBrush) {
          b.dualBrush.tip = subTip;
          b.dualBrush._tipFromBuiltin = sub.oldTexId;
        }
        if (Array.isArray(result.warnings)) {
          const i = result.warnings.indexOf(b.name + ': 双笔刷副笔参数已读取，但包内缺少对应笔尖图像');
          if (i >= 0) result.warnings.splice(i, 1);
        }
        count++;
      }
      // 迟到的图库不算用户改笔；已有编辑绝不能被回填刷新成未改状态。
      if (pristine) b._rawBrushState = util.brushFingerprint(b);
    });
    return count;
  }

  /* 【第272轮】Procreate 内置素材的事后补挂（restoreHsjTips 的同族）：
     用户的常见顺序是「先导笔刷包、再导/下载素材库」。解析那一刻库还没到位，
     `bundledShapePath`/`bundledGrainPath` 解析不出图，笔刷被定型成无笔尖/无纹理；
     之后再导库不会自动回头补 —— 表现就是「导入了图库，转出来还是实色」。
     这里在库可用时统一回补一次，返回补到的项数。 */
  function restoreProcreateBundled(result, opts) {
    if (!result || !result.brushes || !procreate || typeof procreate.attachBundledAssets !== 'function') return 0;
    const resMap = opts && opts.shapeResources && typeof opts.shapeResources.get === 'function' ? opts.shapeResources : null;
    if (!resMap) return 0;
    let count = 0;
    for (const b of result.brushes) count += procreate.attachBundledAssets(b, resMap);
    return count;
  }

  function parseFile(name, bytes, opts) {
    return parseDetected(name, bytes, opts, detect(name, bytes));
  }

  const unknownLibrary = '未识别这个笔刷库的内容。如果来自 Procreate，请按组分享 .brushset 或单独分享 .brush 后导入。';
  function parseDetected(name, bytes, opts, kind, decoded) {
    if (!kind && /\.brushlibrary$/i.test(name)) throw new Error(unknownLibrary);
    if (!kind) throw new Error('无法识别的文件格式（支持 .bru/.abr/.tpl/.brush/.brushset/.gobrush/.gobrushes/.sut/.mtd/.kpp/.gbr/.gih/.myb/.prbr/.mdp/.brushcategory/.brushlibrary，或包含笔刷的 ZIP）');
    let result;
    if (kind === 'sai2settings') {
      /* SAI2 设置包（custool + 素材目录）：结构可读，参数语义未标定，本版只给清单。 */
      let sum = null;
      try { sum = sai2settings.readSettingsPack(bytes); } catch (e) { sum = null; }
      throw new Error('SAI2 设置包：' + (sum ? sai2settings.summarize(sum) : '可识别') +
        '；本版只读清单，暂不转换为其它格式（字段语义未标定）');
    } else if (kind === 'sai2preset') {
      /* 第153轮：SAI2 原生工具预设（.saitdat/.saitgrp/.saitset/.saitlnk）结构已解开，
         但字段语义（cursize 刻度等）尚未原生标定，本版只做识别与说明，不猜映射。 */
      const info = sai2dat.identify(bytes);
      const label = sai2dat.KIND_LABEL[info.kind] || '预设';
      throw new Error('SAI2 原生' + label + (info.name ? '「' + info.name + '」' : '') +
        '：文件结构可读，但字段语义尚未标定，本版不提供转换（可用 _testout/native153/sai2/saitdat_tool.js dump 查看字段）');
    } else if (kind === 'bru') {
      result = decoded || bru.parseBru(bytes);
      let linkedByTip;
      result.brushes.forEach(function (b) {
        rememberProcreateGrain(b, b._rawTipPng);
        b._pcScalar = readPcScalar(b._rawTipPng);
        b._nativeArchiveBackup = readNativeArchive(b._rawTipPng);
        b._procreateDualBridge = dualBridgeRead(b._rawTipPng);
        if (!b._procreateDualBridge && dualBridgePresent(b._rawTipPng)) b._procreateDualBridgeInvalid = true;
        // The resolved secondary is a separate object, even when it also has
        // a standalone BRU record. An embedded tip takes precedence over it.
        if (b.dualSubBrush) {
          const embedded = (b.embeddedTips || []).find(function (tip) { return !tip.isSubGrain; });
          const secondaryPng = embedded ? embedded.raw : b.dualSubBrush._rawTipPng;
          const id = String(b.dualSubBrush.texAssetId || '').toUpperCase();
          const grainCandidates = (b.embeddedTips || []).filter(function (tip) {
            return tip !== embedded && tip.raw && /^[0-9A-F]{32}$/.test(id) && util.md5(tip.raw).toUpperCase() === id;
          });
          if (grainCandidates.length === 1) {
            const grain = grainCandidates[0];
            b.dualSubBrush._rawBruTexture = grain.raw;
            b.dualSubBrush._grainRgba = {w:grain.w, h:grain.h, rgba:grain.rgba};
          }
          if (b.dualSubBrush._rawBruTexture) {
            if (/^[0-9A-F]{32}$/.test(id) && util.md5(b.dualSubBrush._rawBruTexture).toUpperCase() === id) {
              b.dualSubBrush.source = 'bru';
            } else {
              delete b.dualSubBrush._rawBruTexture;
              delete b.dualSubBrush._grainRgba;
            }
          }
          rememberProcreateGrain(b.dualSubBrush, secondaryPng);
          b.dualSubBrush._pcScalar = readPcScalar(secondaryPng);
          // A linked helper provides pixels, but f121 owns this instance's
          // settings. Do not mix conflicting rotation or position sources.
          const sub = b.dualSubBrush;
          if (!embedded && sub._pcScalar && (sub.angleJitterDeg === 180 || sub.scatterOn)) {
            if (!linkedByTip) linkedByTip = new Map(result.brushes.map(item => [item._rawTipPng, item]));
            const linked = linkedByTip.get(secondaryPng);
            const mismatch = !linked || linked.oldTexId !== sub.oldTexId;
            if (sub.angleJitterDeg === 180 && (mismatch || linked.angleJitterDeg !== sub.angleJitterDeg)) sub._pcStampConflict = true;
            if (sub.scatterOn && (mismatch || !samePlotControls(linked, sub))) sub._pcPlotConflict = true;
          }
          b.dualSubBrush._nativeArchiveBackup = readNativeArchive(secondaryPng);
          b.dualSubBrush._noShapeMark = readProcreateMarkChunk(secondaryPng);
        }
        /* 【第348轮（作者：Lead）】极简标记（源无 Shape / bundledShapePath），与 grain chunk 独立。 */
        const mark = readProcreateMarkChunk(b._rawTipPng);
        if (mark) b._noShapeMark = mark;
      });
      result.brushes = result.brushes.map(b => Object.assign({}, b, { source: 'bru' }));
      restoreHsjTips(result, opts);
      // #23（WorkBuddy 第106轮）：BRU f115（旋转方式）→ PS 角度控制源逆映射。
      // 1=跟随笔迹方向(6)、2=初始方向(5)、3=笔压(2)；0=固定不映射。
      // BRU→BRU 写出仍直接用 bruRotationMode，不受影响。
      result.brushes.forEach(function (b) {
        if (b.dynamicsControlAngle === undefined && (b.bruRotationMode || 0) > 0) {
          const inv = { 1: 6, 2: 5, 3: 2 }[b.bruRotationMode];
          if (inv) b.dynamicsControlAngle = inv;
        }
      });
      /* 画世界的官方/内置笔刷经常【没有内嵌笔尖位图】（实测「小方块」只有 450B，
         f7 与图长都是空），笔尖由 App 内部资源提供。这种文件重新生成一遍必然
         变样 —— 单支且参数没被改过时直接抄回原字节，图案与导入前逐字节相同。
         多支合计成一个文件时不能拿整包字节顶单支，所以只给单支挂。 */
      if (result.brushes.length === 1) result.brushes[0]._rawBru = new Uint8Array(bytes);
      result.brushes.forEach(function (b) { b._rawBrushState = util.brushFingerprint(b); });
    } else if (kind === 'csp-decrypted') {
      if (!(opts && opts.decrypted && opts.decrypted.json)) {
        throw new Error('这是 CSP 解密目录里的参数文件；请把整个 _decrypted 目录（或包含它的压缩包）导入');
      }
      const dec = opts.decrypted;
      const tips = (dec.tips || []).map(function (b64) {
        if (!b64) return null;
        try {
          const img = png.decode(b64ToBytes(b64));
          return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
        } catch (e) { return null; }
      });
      result = csp.parseDecryptedAssets(dec.json, tips, dec.name || name.replace(/\.params\.json$/i, ''));
    } else if (kind === 'tpl') {
      result = tpl.parse(bytes);
    } else if (kind === 'pat') {
      const patReader = isNode ? require('./patRead.js') : root.BC.patRead;
      const pats = patReader.readPat(bytes);
      if (!pats.length) throw new Error('这个 .pat 里没有可读取的图案');
      result = {
        brushes: pats.map(function (pt) {
          const n = pt.width * pt.height;
          const rgba = new Uint8Array(n * 4);
          for (let i = 0; i < n; i++) {
            const v = pt.gray[i];
            rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = v;
          }
          return {
            name: pt.name || 'pattern',
            tip: { w: pt.width, h: pt.height, rgba: rgba },
            sizePx: Math.max(pt.width, pt.height),
            spacingPct: 100,
            // 图案本身就是笔尖形状：若再挂 hasTexture，makeBru/makeAbr 会把同一份像素
            // 当纹理再烘一遍，笔尖被二次压暗。保留 _patternPixels 供其它分析使用，
            // 但不再声明“独立纹理”。
            hasTexture: false,
            _patternPixels: { w: pt.width, h: pt.height, mode: 1, data: pt.gray },
            source: 'pat'
          };
        }),
        warnings: ['图案文件按笔尖图像导入：图案即笔尖形状，不再叠加为独立纹理（避免双重烘焙压暗）', ...(pats.warnings || [])]
      };
    } else if (kind === 'mbini' || kind === 'mbini_set') {
      let text = util.utf8Decode(bytes);
      let files = null;
      if (kind === 'mbini_set') {
        files = {};
        let iniBytes = null;
        for (const e of zip.read(bytes)) {
          if (e.dir) continue;
          const data = e.data();
          const base = e.name.replace(/^.*\//, '');
          files[base] = data;
          files[e.name] = data;
          if (/^brush2\.ini$/i.test(base)) iniBytes = data;
        }
        if (!iniBytes) throw new Error('压缩包里没有 Brush2.ini');
        text = util.utf8Decode(iniBytes);
      }
      result = medibangIni.parseIni(text, files, name);
    } else if (kind === 'painterlib') {
      result = painterlib.parseLibrary(bytes, name);
    } else if (kind === 'sai2tool') {
      result = sai2read.parseToolnrm(bytes);
    } else if (kind === 'sai2pack') {
      result = sai2read.parsePack(bytes, name);
    } else if (kind === 'sai2ini') {
      result = sai2read.parseBrushIni(bytes, name);
    } else if (kind === 'kbundle') {
      result = parseKritaBundle(name, bytes);
    } else if (kind === 'procreate') {
      result = decoded || procreate.parse(bytes, name, opts);
      if (!result.brushes.length && /\.brushlibrary$/i.test(name)) throw new Error(unknownLibrary);
    } else if (kind === 'kpp') {
      result = krita.parseKpp(bytes, name);
    } else if (kind === 'gbr') {
      result = gimp.applyToolPreset(gimp.parseGbr(bytes, name), opts && opts.gimpTool);
    } else if (kind === 'gih') {
      result = gimp.applyToolPreset(gimp.parseGih(bytes, name), opts && opts.gimpTool);
    } else if (kind === 'myb') {
      result = mypaint.parseMyb(bytes, name);
    } else if (kind === 'ibispaint') {
      result = ibispaint.parseIpv(bytes, name);
    } else if (kind === 'painter') {
      if (zip.isZip(bytes)) {
        result = painterlib.parseLibrary(bytes, name);
      } else {
        result = painterlib.isDefinition(bytes) ? painterlib.parseDefinition(bytes, name) : genericBrush.parsePainter(bytes, name);
      }
    } else if (kind === 'gobrush') {
      result = gobrush.parse(bytes, name);
    } else if (kind === 'prbr') {
      /* 第164轮：补上「转出 → 转入」闭环，reader 本来就在 core/infpainter.js。 */
      result = infpainter.parsePrbr(bytes, name);
      result.brushes = (result.brushes || []).map(b => Object.assign({}, b, { source: 'prbr' }));
    } else if (kind === 'mdp') {
      result = medibang.parseMdp(bytes, name);
      result.brushes = (result.brushes || []).map(function (b) {
        const native = Object.assign({}, b, { source: 'mdp' });
        native._rawBrushState = util.brushFingerprint(native);
        return native;
      });
    } else if (kind === 'mdpzip') {
      result = genericBrush.parseMdp(bytes, name);
      result.brushes = (result.brushes || []).map(b => Object.assign({}, b, { source: 'mdpzip' }));
    } else if (kind === 'mtd') {
      result = parseMtd(name, bytes, opts);
    } else if (kind === 'sut') {
      // Prefer a decrypted companion dump when it exists next to the .sut:
      // <dir>/_decrypted/<basename>/<name>.params.json + real material tips.
      const original = csp.parseSut(bytes, name, opts);
      const companionOptions = { currentVariantIds: original.brushes.map(b => b._rawSutVariantId) };
      let companion, decryptedDir = null;
      if (isNode && opts && opts.path) decryptedDir = csp.findDecryptedFor(opts.path);
      try {
        if (decryptedDir) {
          companion = csp.parseDecrypted(decryptedDir, companionOptions);
        } else if (opts && opts.decrypted && opts.decrypted.json) {
          // Desktop renderer sends the decrypted dump via IPC (params + base64 tips).
          const dec = opts.decrypted;
          const tips = (dec.tips || []).map(function (b64) {
            if (!b64) return null;
            try {
              const img = png.decode(b64ToBytes(b64));
              return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
            } catch (e) { return null; }
          });
          companion = csp.parseDecryptedAssets(dec.json, tips, (dec.name || name).replace(/\.[^.]+$/, ''), companionOptions);
        }
      } catch (e) {
        // This catch only covers the optional sidecar, not the original SUT.
        if (!original.brushes.length) throw e;
        original.warnings.push('CSP 配套解密素材无法读取，已按原 .sut 导入。');
      }
      if (companion) {
        let used = false;
        // 从伴随文件只补素材，不覆盖原始 SUT 的当前设置、重置关系或笔刷身份。
        for (const b of original.brushes) {
          let asset = b._rawSutVariantId == null ? null :
            companion.brushes.find(p => p._rawSutVariantId === b._rawSutVariantId);
          if (!asset && original.brushes.length === 1 && companion.brushes.length === 1 &&
              companion.brushes[0]._rawSutVariantId == null) asset = companion.brushes[0];
          if (!asset) continue;
          if (asset.tip) { b.tip = asset.tip; used = true; }
          if (b.dualOn && b.dualBrush && asset.dualTip) {
            b.dualTip = asset.dualTip;
            b.dualBrush.tip = asset.dualTip;
            if (b.dualSubBrush) b.dualSubBrush.tip = asset.dualTip;
            used = true;
          }
        }
        if (used) original.warnings.push(...companion.warnings);
        else original.warnings.push('CSP 配套解密素材没有可对应的笔尖，已按原 .sut 导入。');
      }
      result = attachNativeSutGroup(original, bytes, name, opts);
    } else {
      result = decoded || abr.parse(bytes);
      if (kind === 'abr') restoreAbrCompanionGrain(result, opts && opts.abrCompanionPatterns);
      /* 【第266轮】整包透传：记下原始字节与序号，makeAbrPack 在「原封不动」时直接回吐 */
      if (result && result.brushes && result.brushes.length) {
        const pack = { bytes: opts && opts.ownsAbrInput ? bytes : new Uint8Array(bytes), count: result.brushes.length };
        if (result._abrGroupRuns) {
          pack.groupRuns = result._abrGroupRuns;
          pack.groupCrc = util.crc32(pack.bytes);
        }
        result.brushes.forEach(function (b, i) {
          b._rawAbrPack = pack;
          b._rawAbrIndex = i;
          /* 【第270轮】基线必须在这里（解析收尾处）就记下。
             以前只在 makeAbrPack 里「首次遇到时懒初始化」，而那时拿到的是**已经被用户改过**
             的指纹 —— 于是「打开 .abr → 改尺寸 → 导出」判定成「没动过」，直接回吐原始字节，
             用户的修改被整段吞掉（实测 control.abr 第0支 10px 改 15px，导出后回读还是 10px、
             输出与源文件逐字节相同）。基线放在 parseFile 收尾处，才能反映「用户动没动」。 */
          b._rawAbrBase = b._rawBrushState || util.brushFingerprint(b);
        });
      }
    }
    const out = { kind, kindLabel: extLabel(kind), brushes: result.brushes, warnings: result.warnings || [] };
    /* 【第189轮】散布 pipe（sel0:random 多 cell）里 cell 数 ≠ 笔刷数，透传这个标记，
       上层才不会把「4 个偏移副本」当成「4 支笔刷」。 */
    if (result.scatterPipe) out.scatterPipe = true;
    if (result.bruGroups) out.bruGroups = result.bruGroups;
    // Procreate .brushset 的组名（brushset.plist 的 name）：导出时原样写回，避免退回第一支笔刷名
    if (result.name !== undefined) out.name = result.name;
    return out;
  }

  // 预览只携带笔尖覆盖率。独立的小缓冲区可以从 Worker 转移，原图留给最终转换。
  function previewBrush(brush) {
    const out = {};
    for (const key of ['name', 'sizePx', 'spacingPct', 'angle', 'opacity', 'pressureSize',
      'pressure', 'minSizeRatio', 'scatterOn', 'scatterPct', 'scatterCount', 'sizeJitterPct', 'angleJitterDeg']) {
      if (brush[key] !== undefined) out[key] = brush[key];
    }
    const tip = brush.tip;
    if (!tip || !(tip.w > 0 && tip.h > 0) || !(tip.rgba || tip.data)) return out;
    const coverage = procreate.bruCoverage(brush, tip);
    const scale = Math.max(1, Math.ceil(Math.max(tip.w, tip.h) / 128));
    const w = Math.max(1, Math.floor(tip.w / scale)), h = Math.max(1, Math.floor(tip.h / scale));
    const data = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * tip.w + x) * scale;
        data[y * w + x] = coverage ? coverage(4 * i) : tip.rgba ? tip.rgba[4 * i + 3] : tip.data[i * (tip.bpp || 1)];
      }
    }
    out.tip = { w, h, data, bpp: 1 };
    return out;
  }

  async function parseFileAsync(name, bytes, opts) {
    opts = opts || {};
    const kind = detect(name, bytes);
    let shown = 0;
    const onBrush = opts.onPreview ? function (brush, index, count) {
      if (count === 1 || shown >= 60) return;
      shown++;
      opts.onPreview(previewBrush(brush), index, count);
    } : undefined;
    let decoded;
    if (kind === 'abr') {
      decoded = await abr.parseAsync(bytes, { onBrush, onProgress: opts.onProgress, shouldCancel: opts.shouldCancel });
    } else if (kind === 'procreate') {
      decoded = await procreate.parseAsync(bytes, name, Object.assign({}, opts, { onBrush }));
    } else if (kind === 'bru') {
      const steps = bru.parseBruSteps(bytes);
      let deadline = 0;
      let step = steps.next();
      while (!step.done) {
        const { brush, index, count } = step.value;
        if (onBrush) onBrush(brush, index, count);
        if (count !== 1 && Date.now() >= deadline) {
          if (opts.onProgress) opts.onProgress(count ? Math.min(1, index / count) : 0, '解析画世界笔刷 ' + index);
          await new Promise(resolve => setTimeout(resolve, 0));
          deadline = Date.now() + 12;
        }
        if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
        step = steps.next();
      }
      decoded = step.value;
    }
    return parseDetected(name, bytes, opts, kind, decoded);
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
      const w = tip.w, h = tip.h, data = tip.data;
      const bpp = tip.bpp || 1;
      const rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        let a;
        if (bpp === 2) a = data[i * 2]; // 16-bit: take high byte
        else a = data[i];
        const o = i * 4;
        rgba[o] = 255; rgba[o + 1] = 255; rgba[o + 2] = 255; rgba[o + 3] = a;
      }
      return { w, h, rgba };
    }
    return null;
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
    // Krita 过程笔刷：MaskGenerator type="rect" 是矩形，不是椭圆。
    const rect = brush.maskType === 'rect';
    const rgba = new Uint8Array(n * n * 4);
    const cx = (n - 1) / 2;
    const angle = ((brush.angle || 0) * Math.PI) / 180;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        const dx = (x - cx) / cx, dy = (y - cx) / cx;
        const rx = dx * cos + dy * sin;
        const ry = -dx * sin + dy * cos;
        const d = rect ? Math.max(Math.abs(rx), Math.abs(ry / round))
          : Math.sqrt(rx * rx + (ry / round) * (ry / round));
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

  /* 【第275轮】非 BRU 源的双笔刷**默认**要拆成「主笔 + 辅助条目」，不再等用户选写法。
     理由：Procreate/PS 的副笔语义是「与主笔混合」，画世界的双笔是「两支各落一次」；
     第181轮真机实测过把非 BRU 副笔直接内嵌会**重影**。而「拆成主笔+辅助条目」是画世界
     自己的原生双笔结构（主笔 f119=1 + f121 指向副笔），不会重影，且副笔参数可单独调。
     所以：BRU 原生双笔 → 仍走内嵌（真原生）；非 BRU 双笔 → 默认走 pair。 */
  function dualNeedsPair(brush, opts) {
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
      reason: rejected ? '未通过副笔内嵌写出校验' : '内嵌副笔可能破坏原有颗粒'
    };
    if (predictBakeProtection && result.route === 'bake' && bruPredictBakeProtection(brush, opts)) {
      return { ...result, route: 'main', guardApplied: true };
    }
    return result;
  }

  function bruCompactFallbackStatus(info) {
    if (info.route === 'failed') return '转换失败（' + info.reason + '）';
    if (info.guardApplied) return '近似（静态合成会损失过多墨量，已保留主笔尖和可写入的纹理，未保留独立副笔）';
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

  // Only the short-lived clone made by this export call may cross the
  // second check at the dual-pair split. Never trust a supplied pair flag.
  const guardedScalePairs = new WeakSet();
  function nativePairScaleClamp(before, clean) {
    const child = before.dualSubBrush;
    if (!before.dualOn || !child || !before.dualTip || before.dualTip !== child.tip ||
        !(before.textureScale > 0 && before.textureScale < MIN_TEXTURE_SCALE) ||
        clean.textureScale !== MIN_TEXTURE_SCALE || !before._rawGrain || before._rawArchive === child._rawArchive ||
        before._pcNativeArchiveEligible !== undefined || before._pcNativePairState !== undefined ||
        !nativeArchiveUntouched(before) || !nativeArchiveUntouched(child) ||
        before._rawBrushState !== util.brushFingerprint({...clean, textureScale:before.textureScale}) ||
        !Array.isArray(before._rawEntries)) return false;
    // The visible fingerprint deliberately skips private fields. Cross-check
    // both original layers, their own records, and their decoded materials.
    for (const [layer, prefix] of [[before, ''], [child, 'Sub01/']]) {
      if (!layer._rawShape || !layer._params || !Array.isArray(layer._rawEntries) ||
          layer.textureScale !== layer._rawNormalized?.textureScale) return false;
      for (const [file, data] of [['Brush.archive', layer._rawArchive], ['Shape.png', layer._rawShape], ['Grain.png', layer._rawGrain]]) {
        const entries = before._rawEntries.filter(e => e.name === prefix + file);
        if (data ? entries.length !== 1 || data !== entries[0].data : entries.length) return false;
        if (prefix) {
          const own = layer._rawEntries.filter(e => e.name === file);
          if (data ? own.length !== 1 || data !== own[0].data : own.length) return false;
        }
      }
      const native = procreate.validatedNativeParams(layer._rawArchive);
      if (!native || native.textureScale !== layer.textureScale ||
          JSON.stringify(native) !== JSON.stringify(layer._params)) return false;
      const tip = procreate.decodeShape({data:() => layer._rawShape}, false);
      if (!tip || util.brushFingerprint({tip}) !== layer._rawTipState) return false;
      if (layer._rawGrain) {
        if (!procreateGrainPng(layer._rawGrain)) return false;
        const g = png.decode(layer._rawGrain);
        if (util.brushFingerprint({tip:{w:g.width,h:g.height,rgba:g.rgba}}) !== layer._rawGrainState) return false;
      } else if (layer._grainRgba) return false;
    }
    return true;
  }


  const abrBruGroupOwners = new WeakMap();
  function buildBruDualPairBrushes(brush, opts) {
    const d = brush.dualTip;
    if (!d || (!d.rgba && !d.data)) return null;
    let tip;
    if (d.rgba) tip = { w: d.w, h: d.h, rgba: d.rgba };
    else {
      const bpp = d.bpp || 1;
      const rgba = new Uint8Array(d.w * d.h * 4);
      for (let i = 0; i < d.w * d.h; i++) {
        const a = bpp >= 3 ? Math.max(d.data[i * bpp], d.data[i * bpp + 1], d.data[i * bpp + 2]) : d.data[i];
        rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = a;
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
    const clipSubScatter = pairAdj.clipSubScatter;
    // 仅一次同步配对共享像素摘要；写包与下次导出仍会重新验证原地改图。
    const pixelHashes = new WeakMap();
    const sec = Object.assign({}, info, sub, {
      group: brush.group, groupPath: brushGroupPath(brush),
      _pcNativeArchiveEligible: nativeArchiveUntouched(sub, pixelHashes),
      _pcLinkedSecondary: true,
      // Linked pairs can meet both the main and secondary low-load glaze predicates.
      _pcGlazeOpacityApplied: pairAdj.matched.includes('low-load-glaze-pair'),
      _pcScatterFlowApplied: pairAdj.scatterFlowApplied === true,
      _pcInheritedSecondaryColor: pairAdj.inheritedSecPressure,
      source: sub.source || brush.source,
      name: util.cutUtf16(sanitizeName(brush.name || 'brush', 0), 54) + '_副笔尖',
      tip: tip,
      sizePx: pairAdj.subSize,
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
    // f121 的副笔解析后没有独立 _rawMeta。只借原子消息核对 f14/f26，
    // 不把整份模板当作独立笔刷的元数据，否则会覆盖新分配的引用。
    const inkSource = nativeBruSubInkSource(brush);
    if (inkSource) sec._bruInkSource = inkSource;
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
      _pcNativeArchiveEligible: nativeArchiveUntouched(brush, pixelHashes) || (guardedScalePairs.has(brush) &&
        brush._pcNativePairState === util.brushFingerprint(brush, pixelHashes)),
      bruUuid: priUuid,
      bruDualRefUuid: pkgUuid,
      dualSubName: sec.name,
      bruDualSubBrush: sec,
      bruDualEnabled: true,
      pkgId: pkgUuid,
      dualOn: false,
      dualTip: undefined
    });
    if (pairAdj.priFlow !== undefined) primary.flowPct = pairAdj.priFlow;
    if (pairAdj.priOpacity !== undefined) primary.opacity = pairAdj.priOpacity;
    if (pairAdj.priSecondaryLimit !== undefined) primary._pcSecondaryLimit = pairAdj.priSecondaryLimit;
    // 这两种满焦边、满压力副色的原生组合，画世界的变暗混边能保住双色笔的深外缘。
    // 记录此次生成的副笔身份，换关联后仍尊重用户选的新笔。
    if (isNativeProDual && brush.dualOn && brush.bruDualEnabled !== false && !brush.bruDualRefUuid &&
        !brush._bruExtra && brush._rawArchive && sub._rawArchive &&
        brush._params.burntEdgesAmount === 1 && brush._params.dynamicsPressureSecondaryColor === 1) {
      const mode = brush._params.burntEdgesBlendModeExtended ?? brush._params.burntEdgesBlendMode;
      if (mode === 9 || mode === 19) primary._pcBurntBorderSubUuid = secUuid;
    }
    if (primary._pcNativeArchiveEligible) primary._pcNativePairState = util.brushFingerprint(primary, pixelHashes);
    if (sec._pcNativeArchiveEligible) sec._pcNativePairState = util.brushFingerprint(sec, pixelHashes);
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
    const pair = buildBruDualPairBrushes(brush, opts);
    if (!pair || !pair.secondary || !pair.secondary.tip) return makeBru(brush, Object.assign({}, opts, { embedSubTip: false }));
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
    // A BRU texture reference carries no rotation. Preserve rotated grain by baking.
    if (brush.source === 'procreate' && (brush.grainRotationFollow || Math.abs(Number(brush.textureRotation) || 0) > 1e-4)) return null;
    const plain = textureGray(brush.textureInverted ? Object.assign({}, brush, { textureInverted:false }) : brush);
    if (!plain) return null;
    const lib = isNode ? require('./hsj-textures-lib.js') : (root.BC && root.BC.hsjTextureLib);
    const hit = lib && lib.matchKnown(plain.w, plain.h, plain.gray);
    if (hit) return { id:hit };
    if (brush.source !== 'procreate') return null;
    // 【第366轮 Phase 2】纹理缩放换算归口至 core/model-hsjpro.js（实测 tile_px = tex_w × f24）。
    const isTexturized = !!(brush._params && Number(brush._params.textureApplication) === 1);
    const isHiRes = plain.w >= 1024 && !!brush._params && !brush._bruExtra;
    const scale = hsjModel.computeTextureScale(brush, plain.w, opts);
    if (!(scale >= 0.01 && scale <= 20)) return null;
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
    if (!hasSubApp1 && !grainLayerCandidate(normalized, opts) && !isLargeBundledPaperBrush(normalized, opts)) return 'none';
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

  function bruTextureBytes(brush, match) {
    if (brush.source === 'bru') return brush._rawBruTexture;
    if (!match || !match.custom) return null;
    if (match.rawBytes && match.rawBytes.length) return match.rawBytes;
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
    const want = Math.max(64, Math.min(256, Math.round((brush.sizePx || 64) * 2)));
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
  const BURNT_OUTLINE_SUFFIX = '-描边版';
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
     不存任何图像，体积几十字节。它不受 `opts.procreateGrainBridge` 影响——那个开关控制的是
     grain 原图备份（缪斯之梦 74MB），而这一条只是让「精简版」也能在回写时知道源本来没有 Shape，
     不至于凭空补一个合成硬圆把笔尖改硬。 */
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
      controls: ['tiltAngleDyn'], directTilt: 'tiltAngleDyn', range: [0, 1] },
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
    // Only control 3 drives angle from tilt. A BRU rotation alias (2/5/6)
    // is resolved after the baseline is captured and is not a tilt edit.
    return (group.directTilt === 'tiltAngleDyn' && brush.dynamicsControlAngle === 3) ||
      (group.usesPressure && opts.pressure !== undefined) || (group.usesSize && !keepSize) ||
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
  function savedRenderSettings(brush, baseline, opts, keepSize) {
    const taperOff = brush.taperOn === false && brush._rawNormalized.taperOn === true;
    const pencilOff = opts.pressure === false || taperOff;
    return PC_RENDER_GROUPS.map(function (group) {
      // The generated burnt-edge helper copies main settings, but
      // has no native Sub01 direction of its own.
      if ((group.direction || group.stampRotation || group.position) && brush._burntOutlineHelper) return null;
      if (renderOverridden(group, brush, opts, keepSize)) return null;
      if (!(pencilOff && group.pressureTaper) &&
          (group.sourceControls || group.controls).some(key =>
            key !== group.directTilt && brush[key] !== brush._rawNormalized[key])) return null;
      const values = group.keys.map(function (key) {
        const v = brush._params[key];
        if (!Number.isFinite(v) && typeof v !== 'boolean') return null;
        return pencilOff ? (PC_PENCIL_TAPER_OFF[key] ?? v) : v;
      });
      // These normalized values use the same 0..1 units as the first
      // native field. Preserve an explicit pre-export edit (including 0),
      // without guessing per-channel trigger angles after a global change.
      const key = group.directTilt;
      if (key && brush[key] !== brush._rawNormalized[key]) {
        if (!Number.isFinite(brush[key]) || !Number.isFinite(values[0])) return null;
        values.fill(null);
        values[0] = brush[key];
      }
      if (invalidRenderValues(group, values) || !values.some(v => v !== null)) return null;
      const record = { values, controls: renderControlValues(baseline, group) };
      if (group.stampRotation) {
        // Only the clipped interval needs a backup; lower values retain
        // the regular f21 conversion, including a deliberately cleared 0.
        if (!(values[0] > 1) || baseline.angleJitterDeg !== 180) return null;
      }
      if (group.position) {
        if (!matchesPlotProjection(baseline, values, brush._params.shapeCount, opts.scatterScale)) return null;
        record.shapeCount = brush._params.shapeCount;
        if (opts.scatterScale !== undefined) record.scale = opts.scatterScale;
      }
      if (group.stampRotation || group.position) {
        record.tip = stampTipSignature(baseline.tip);
        if (!record.tip) return null;
      }
      // A native zero slider alone does not mean "disable Pencil Taper".
      // Retain that explicit intent across a later Touch slider adjustment.
      if (group.pressureTaper && opts.pressure === false && baseline.pressure === false && values[0] === 0) {
        record.pencilOff = true;
      }
      if (group.bleed) {
        const text = nativeBleedPoint(brush._params);
        const current = brush.procreatePressureCurves && brush.procreatePressureCurves.dynamicsPressureBleedCurve;
        if (text && Array.isArray(current) && current.length === 3 &&
            [[0, 0], [1, 1], bleedPoint(text)].every(([x, y], i) =>
              Array.isArray(current[i]) && current[i].length === 2 && current[i][0] === x && current[i][1] === y)) {
          record.bleedPoint = text;
        }
      }
      return record;
    });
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
      const active = p.dynamicsMix >= 0.5;
      const dormantLow = p.dynamicsMix > 0 && p.dynamicsMix < 0.5;
      const strengthMatches = active
        ? layer.smudgeAmount === (1 - Math.fround(1 - p.dynamicsMix))
        : dormantLow
          ? (layer._bruSmudgeAmountField === true && Math.abs((layer.smudgeAmount || 0) - p.dynamicsMix) <= 1e-5)
          : layer.smudgeAmount === 0;
      if (layer.smudgeOn === active &&
          (layer._bruSmudgeAmountField === active || (dormantLow && layer._bruSmudgeAmountField === true)) &&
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
  function writePcScalar(brush, baseline, opts) {
    const p = brush._params, before = brush._rawNormalized;
    if (!p || !before || !baseline) return null;
    const native = {}, snapshot = {};
    for (const key of ['paintSize', 'minSize', 'maxSize', 'plotSpacing']) {
      if (!Number.isFinite(p[key]) || p[key] < 0 || p[key] > 100) return null;
      native[key] = p[key];
    }
    for (const key of ['sizePx', 'minSizeRatio', 'maxSizePx', 'spacingPct']) {
      if (!Number.isFinite(baseline[key])) return null;
      snapshot[key] = baseline[key];
    }
    snapshot.pressureSize = !!baseline.pressureSize; snapshot.pressure = !!baseline.pressure;
    snapshot.canvas = bruCanvasMode(baseline);
    // Do not capture stale source settings after an in-memory edit.
    const sizeValid = opts.pressure === undefined && (opts.sizeScale || 1) === 1 && ['sizePx', 'minSizeRatio', 'maxSizePx', 'pressureSize', 'pressure'].every(k =>
      (k === 'sizePx' && brush._pcScalarSyncedSize) || brush[k] === before[k]);
    const spacingValid = !(opts.spacingOverride > 0) && brush.spacingPct === before.spacingPct;
    const render = savedRenderSettings(brush, baseline, opts, sizeValid);
    const data = util.utf8Encode(JSON.stringify({version: 1, native, baseline: snapshot, sizeValid, spacingValid, render}));
    if (data.length > 8192) return null;
    const chunk = new Uint8Array(data.length + 12), view = new DataView(chunk.buffer);
    view.setUint32(0, data.length); chunk.set(util.utf8Encode('bcPS'), 4); chunk.set(data, 8);
    view.setUint32(chunk.length - 4, util.crc32(chunk, 4, chunk.length - 4));
    return chunk;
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
  function nativeArchiveUntouched(b, pixelHashes) {
    // A Procreate archive rebuilt from a native BRU already carries the BRU
    // metadata and tip for its return trip. Appending a second backup changes
    // the tip's content ID while its original BRU metadata still refers to it.
    return !!(b && b.source === 'procreate' && !b._bruExtra && !b._bruTexParams && !b._bruPressure &&
      !b.shapeInverted && !b.flipX && !b.flipY && b._rawArchive && b._rawArchive.length <= PC_ARCHIVE_MAX &&
      b._rawBrushState === util.brushFingerprint(b, pixelHashes) && b._rawGrainState === util.brushFingerprint({tip:b._grainRgba}, pixelHashes));
  }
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
  function sourceNativePreview(brush) {
    const entries = brush && brush._rawEntries;
    if (!Array.isArray(entries) ||
        brush._rawTipState !== util.brushFingerprint({tip:brush.tip}) ||
        brush._rawGrainState !== util.brushFingerprint({tip:brush._grainRgba})) return null;
    const matches = entries.filter(e => e.name === 'QuickLook/Thumbnail.png');
    return matches.length === 1 && validNativePreview(matches[0].data) ? matches[0].data : null;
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
  function writeNativeArchive(brush, baseline, opts) {
    const archive=brush._rawArchive;
    if (!archive || archive.length>PC_ARCHIVE_MAX) return null;
    const name = String(baseline.name || '');
    const fileName = sanitizeName(name, 0);
    const record = {version:2, fingerprint:archiveLayerPrefix(baseline, 2) + fileName,
      link:baseline.bruDualRefUuid || null, enabled:baseline.bruDualEnabled, canvas:bruCanvasMode(baseline), pressureHSV:bruPressureHSV(baseline)};
    if (record.link && Number.isInteger(baseline.bruDualBlendMode)) {
      const scalar = baseline._pcScalar || readPcScalar(baseline._rawTipPng);
      const dual = scalar && scalar.render && scalar.render[1];
      if (!dual || !Array.isArray(dual.controls) || dual.controls[1] !== baseline.bruDualBlendMode) record.dualMode = baseline.bruDualBlendMode;
    }
    if (name !== fileName) {
      const writtenName = opts._noFilePassthrough ? fileName : name;
      record.nameHash = util.md5(util.utf8Encode(writtenName));
    }
    const state=util.utf8Encode(JSON.stringify(record));
    let thumbnail=sourceNativePreview(brush);
    if (thumbnail && 12+state.length+archive.length+thumbnail.length>PC_ARCHIVE_MAX) thumbnail=null;
    const version=thumbnail ? 2 : 1, header=version===2 ? 12 : 8;
    const n=header+state.length+archive.length+(thumbnail ? thumbnail.length : 0);
    if (state.length>2048 || n>PC_ARCHIVE_MAX) return null;
    const out=new Uint8Array(n+12), view=new DataView(out.buffer);
    view.setUint32(0,n);out.set(util.utf8Encode(PC_ARCHIVE_CHUNK),4);view.setUint32(8,version);view.setUint32(12,state.length);
    if (version===2) view.setUint32(16,archive.length);
    out.set(state,8+header);out.set(archive,8+header+state.length);
    if (thumbnail) out.set(thumbnail,8+header+state.length+archive.length);
    view.setUint32(out.length-4,util.crc32(out,4,out.length-4));return out;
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
    return opts.fidelity !== false && !opts.forceRebuild && !opts.noTextureBake && opts.procreateGrainBridge !== false &&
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
      // (e.g. both Procreate 4 and 20 produce BRU Lighten).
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
  function unchangedNativePreviewLayer(layer) {
    if (!layer) return false;
    const fingerprint = util.brushFingerprint(layer);
    return layer._rawBrushState === fingerprint ||
      (!!layer._pcNativeArchiveEligible && layer._pcNativePairState === fingerprint);
  }
  function dualBridgeWrite(brush, baseline, previewOriginal) {
    try {
      const generated = zip.read(procreate.writeBrush(brush, { _keepLibraryReferences: true }));
      const entries = [], allowed = /^(?:Sub01\/)?(?:Brush\.archive|Shape\.png|Grain\.png)$/;
      const sourcePair = previewOriginal || brush;
      let total = 0;
      for (const e of generated) {
        if (!allowed.test(e.name)) continue;
        total += e.size;
        if (total > PC_DUAL_MAX || e.size > (e.name.endsWith('Brush.archive') ? 4 * 1024 * 1024 : PC_GRAIN_ASSET_MAX)) return null;
        let data = e.data();
        const sub = e.name.startsWith('Sub01/');
        const original = sub ? brush.dualSubBrush : brush;
        const sourceLayer = sub ? sourcePair.dualSubBrush : sourcePair;
        if (sourceLayer && e.name.endsWith('Brush.archive') && sourceLayer._rawArchive &&
            unchangedNativePreviewLayer(sourceLayer) &&
            sourceLayer._rawTipState === util.brushFingerprint({tip:sourceLayer.tip}) &&
            sourceLayer._rawGrainState === util.brushFingerprint({tip:sourceLayer._grainRgba})) data = sourceLayer._rawArchive;
        if (original && e.name.endsWith('Grain.png') && original._rawGrain &&
            original._rawGrainState === util.brushFingerprint({tip: original._grainRgba})) data = original._rawGrain;
        if (original && e.name.endsWith('Shape.png') && original._rawShape &&
            original._rawTipState === util.brushFingerprint({tip: original.tip}) && !original.flipX && !original.flipY &&
            !!original.shapeInverted === !!(original._rawNormalized || {}).shapeInverted) data = original._rawShape;
        if (e.name.endsWith('.png') && !procreateGrainPng(data)) return null;
        entries.push({name: e.name, data});
      }
      for (const pair of [['', sourcePair], ['Sub01/', sourcePair.dualSubBrush]]) {
        const layer = pair[1], preview = sourceNativePreview(layer);
        if (preview && unchangedNativePreviewLayer(layer) && total + preview.length <= PC_DUAL_MAX) {
          entries.push({name:pair[0] + 'QuickLook/Thumbnail.png', data:preview});
          total += preview.length;
        }
      }
      if (!entries.some(e => e.name === 'Brush.archive') || !entries.some(e => e.name === 'Sub01/Brush.archive')) return null;
      const archive = zip.write(entries);
      const state = util.utf8Encode(JSON.stringify({ fingerprint: dualBridgeState(baseline),
        sizePx: baseline.sizePx, name: baseline.name, bruColor: baseline.bruColor,
        colorJitterFgBg: baseline.colorJitterFgBg, canvas: bruCanvasMode(baseline), pressureHSV: bruPressureHSV(baseline) }));
      const n = 8 + state.length + archive.length;
      if (n > PC_DUAL_MAX || state.length > 4096) return null;
      const chunk = new Uint8Array(n + 12), view = new DataView(chunk.buffer);
      view.setUint32(0, n); chunk.set(util.utf8Encode(PC_DUAL_CHUNK), 4);
      view.setUint32(8, 1); view.setUint32(12, state.length);
      chunk.set(state, 16); chunk.set(archive, 16 + state.length);
      view.setUint32(chunk.length - 4, util.crc32(chunk, 4, chunk.length - 4));
      return chunk;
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
  function writeProcreateMarkChunk(brush) {
    const noShape = !!(brush && !brush._rawShape && !brush.shapeFromLibrary && brush.tipSource === 'none');
    const bundled = brush && typeof brush.bundledShapePath === 'string' && brush.bundledShapePath ? brush.bundledShapePath : undefined;
    return buildMarkChunk(noShape, bundled);
  }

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

  function writeProcreateGrainChunk(brush, unbakedTip, originalBrush, targetF123, targetTexture, targetSettings, targetHasTexture) {
    if (brush.source !== 'procreate' || brush._bruExtra || brush._bruTexParams) return null;
    const libraryOnly = !brush._rawGrain && procreateLibraryGrain(brush.bundledGrainPath) &&
      ((!brush._grainRgba && !brush.hasTexture) || brush.grainFromLibrary);
    if (!libraryOnly && !procreateGrainPng(brush._rawGrain)) return null;
    const grain = libraryOnly ? new Uint8Array(0) : brush._rawGrain;
    const params = procreate.grainArchiveScalars(brush._params);
    params.grainDepth = (libraryOnly || brush.hasTexture) ? (brush.textureDepth === undefined ? 0.6 : brush.textureDepth) : 0;
    if (Number.isFinite(targetF123) && targetF123 >= 0 && targetF123 <= 1 && targetTexture && targetTexture.length &&
        targetSettings && [targetSettings.scale, targetSettings.brightness, targetSettings.contrast].every(Number.isFinite)) {
      params._bruF123 = targetF123;
      params._bruTextureMd5 = util.md5(targetTexture).toUpperCase();
      params._bruSettings = targetSettings;
    }
    if (!targetHasTexture) params._bruTextureAbsent = true;
    if (libraryOnly) params._bundledGrainPath = brush.bundledGrainPath;
    // 第347轮（缺陷清单 L824）：源 Procreate 笔刷原本无 Shape.png（如缪斯之梦主笔「无 Shape、只有 Grain」）时，
    // 记录 _noShape 标记（及可选 bundledShapePath），经 BRU 往返回写 brushset 时不再凭空补合成硬圆 Shape.png。
    if (!brush._rawShape && !brush.shapeFromLibrary && brush.tipSource === 'none') {
      params._noShape = true;
      if (brush.bundledShapePath) params._bundledShapePath = brush.bundledShapePath;
    }
    let shape = new Uint8Array(0);
    const original = originalBrush || brush;
    if (libraryOnly && original.grainFromLibrary && original._rawShape &&
        original._rawTipState === util.brushFingerprint({tip:original.tip}) && !original.flipX && !original.flipY) {
      shape = original._rawShape;
      params._shapeInverted = !!original.shapeInverted;
    } else if (unbakedTip) {
      const { w, h, rgba } = unbakedTip;
      const gray = new Uint8Array(w * h);
      for (let i = 0; i < gray.length; i++) gray[i] = rgba[i * 4 + 3];
      shape = png.encodeGray(w, h, gray);
    }
    if (shape.length && !procreateGrainPng(shape)) return null;
    const data = util.utf8Encode(JSON.stringify(params));
    const payloadLength = PC_GRAIN_HEADER + data.length + grain.length + shape.length;
    const chunk = new Uint8Array(payloadLength + 12);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, payloadLength);
    chunk.set(util.utf8Encode(PC_GRAIN_CHUNK), 4);
    view.setUint32(8, 1);
    view.setUint32(12, data.length);
    view.setUint32(16, grain.length);
    chunk.set(data, 20);
    chunk.set(grain, 20 + data.length);
    chunk.set(shape, 20 + data.length + grain.length);
    view.setUint32(chunk.length - 4, util.crc32(chunk, 4, chunk.length - 4));
    return chunk;
  }

  function addProcreateGrainChunk(bytes, chunk) {
    return util.concat([bytes.subarray(0, bytes.length - 12), chunk, bytes.subarray(bytes.length - 12)]);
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
  function burntOutlineCandidate(brush, opts) {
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
      brush.colorPressureSecondary === undefined && brush.borderOn === undefined && brush.borderBlend === undefined &&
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

  function editedPressureFields(bytes, edit, bridge) {
    const fields = pbScan(bytes, 0, bytes.length);
    if (bytes.length && (!fields.length || fields[fields.length - 1].end !== bytes.length)) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const raw = {};
    for (const field of fields) {
      if ((field.f === 110 || field.f === 124) && field.w === 0) raw[field.f] = field.value;
      if (field.f >= 111 && field.f <= 114 && field.w === 5) raw[field.f] = view.getFloat32(field.off, true);
    }
    const enableHSV = pressureKeys.slice(0, 3).some(k => edit[k] > 0);
    const enable = !raw[110] && (enableHSV || (!raw[124] && edit.colorPressureSecondary > 0));
    const replace = new Set(), extra = [];
    if (enable) {
      replace.add(110);
      extra.push(rawVarintField(110, 1));
    }
    pressureKeys.forEach((key, i) => {
      const field = i + 111, active = raw[110] || (field === 114 && raw[124]);
      // Activating one channel in Procreate must not also activate stale
      // values in the old BRU. Preserve an already active f124 secondary.
      const waking = enable && !active && (bridge || enableHSV);
      if (edit[key] === undefined && !waking) return;
      const value = Math.fround(edit[key] || 0);
      if (!waking && value === (active ? Math.max(0, Math.min(1, raw[field] || 0)) : 0)) return;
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

  // A native Procreate paint brush only enters BRU's blank-canvas smudge
  // mode at >= 50% mix. A returning BRU has its own independent f103 switch.
  function bruMixSettings(brush) {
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
  function makeBru(brush, opts) {
    return util.withPixelHashCache(function () { return makeBruInner(brush, opts); });
  }
  function prepareBruBrushForTip(brush, opts) {
    brush = angleControlAliases(brush);
    // Match Procreate's native writer for an explicit slider-only edit.
    // Never replace an edited degree value, or an untouched 180–360° source
    // value with the capped 100% display alias.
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
        const synthSrc = nativeTipGeometry ? Object.assign({}, brush, { angle: 0, roundness: 100 }) : brush;
        tipImg = synthTip(synthSrc, 256, opts);
      }
    }
    return { tipImg, synthesizedTip, nativeTipGeometry, subFlatInk, bridgedShapeFlag, nativeShape };
  }

  function applyBruDualBake(tipImg, brush, opts, subFlatInk) {
    const bakingDual = !subFlatInk && !brush.bruDualRefUuid && opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data) && opts.noDualBake !== true;
    if (bakingDual) {
      /* 【第219轮】副笔烘焙的保护阀。
         画世界的副笔是「另一笔画一遍」（位置/尺寸独立），Procreate 的副笔是「与主笔混合」，
         烘焙只能按 alpha 相乘去近似。对「主笔本身很稀」的笔尖（亮片/闪光粉粒），相乘等于把
         主笔再乘一次不到 0.3 的副笔覆盖 —— 实测楠.bru：
           · #35「13亮片」主笔 cov33.49 → 烘后 1.47（掉 96%）
           · #57「35亮片」主笔 cov7.60 → 烘后 5.67、alpha 均值 3.15 → 0.89（掉 72%）
         这类结果已不是「近似」，而是把笔尖吃掉。既然非 BRU 源无论如何都不会把副笔写成
         画世界原生双笔（第181轮：会「重影」），烘焙掉一半以上墨量时直接不烘更接近原笔。
         阈值 0.5 依据：楠.bru 11 支带副笔的笔刷里，掉墨少的 4 支（#50 等）只掉 18%，
         其余全部掉 51%~96%，中间没有样本，落点不敏感。 */
      const baked = bakeDualTip(tipImg, brush, !!(opts && opts.bakeDualBlendLegacy));
      const before = tipAlphaStats(tipImg), after = tipAlphaStats(baked);
      /* 只在「笔尖有结构」时启用：均匀笔尖（整块实心/纯 alpha）相乘等于整体调不透明度，
         那是第237轮锁定的正常合成，不能拦。
         【第419轮（作者：Antigravity）】Procreate Overlay（dualBlend=11）的窄副笔塑形遮罩（如 #25 锡
         用窄 Flat-Ink 裁切宽 Mess 云团）刻意收窄整体覆盖，只要保留有效墨量（after.mean > 0.05）应放行。 */
      const structured = before.sd > 0.01;
      const isProcreateOverlayMask = brush.source === 'procreate' && !brush._bruExtra && !!brush._params &&
        Number(brush.procreateDualBlendMode) === 11 && after.mean > 0.05;
      const isProcreateSmallerSubMask = !!(baked && baked._pcSmallerSubMask && after.mean > 0.015);
      /* 【第444轮（作者：Lead）】曾经试过给减墨族（subtract/difference/exclusion）放行 50% 阈值，
         **真机否掉，已回退**：残卷｜质感（subtract, 1075px）对 iPad 参照 #30 —— 横线
         band +44.79%→+42.24%、gray +25.33→**+62.44**、cDE 9.533→**22.629**；
         弧线 band +31.80%→−5.57%、gray +36.26→**+60.91**、cDE 11.453→**21.512**。
         带误差变好但灰阶/颜色大退 —— Procreate 的 subtract 作用在**渲染后的笔迹颜色**上，
         不是笔尖 alpha；把它烘成 alpha 等于凭空减掉原笔没有减掉的墨。
         所以这一族保持「烘不动就退回不烘」，阈值对所有族统一（第219轮楠.bru 11 支的依据不变）。 */
      if (baked === tipImg || opts.dualBakeGuard === false || !structured || isProcreateOverlayMask || isProcreateSmallerSubMask || after.mean >= before.mean * 0.5) return { tip: baked, protected: false, applied: baked !== tipImg, bakingDual };
      return { tip: tipImg, protected: true, bakingDual };
    }
    return { tip: tipImg, protected: false, bakingDual };
  }

  // Predict only the fallback's bake guard, not success of an embedded pair.
  // This uses the same input tip and alpha test as the BRU writer, but does
  // not allocate/encode a BRU, an archive backup, or a thumbnail.
  function bruPredictBakeProtection(brush, opts) {
    if (opts.dualBakeGuard === false) return false;
    return util.withPixelHashCache(function () {
      const prepared = prepareBruBrushForTip(sanitizeBrushNumbers(brush), opts);
      const initial = prepareBruTip(prepared.brush, opts);
      return applyBruDualBake(initial.tipImg, prepared.brush, opts, initial.subFlatInk).protected;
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

  function makeBruInner(brush, opts) {
    opts = opts || {};
    const originalBrush = brush;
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
    const initialTip = prepareBruTip(brush, opts);
    let { tipImg } = initialTip;
    const { synthesizedTip, nativeTipGeometry, subFlatInk, bridgedShapeFlag, nativeShape } = initialTip;
    const bake = applyBruDualBake(tipImg, brush, opts, subFlatInk);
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
    const match = bruIndependentTexture(brush, opts);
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
    const edgeGamma = requestedBruTipGamma(brush, opts);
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
    let unbakedTip;
    /* 【第435轮（作者：Lead）】本次输出实际使用的纹理深度：烘焙深度被截断时（`_bakeDepthCap`）用它写
       f123 / bcPG chunk，而不改 brush.textureDepth 本身。 */
    let texDepthEff = brush.textureDepth;
    // 反相或关闭烘焙后，不能沿用上一次导出对深色纹理的不透明度补偿。
    let bakeDepthCap = null;
    /* 【第401轮（作者：Lead）】#119：hardness 由笔尖 alpha 反推（L2847 hardnessFromAlpha），
       而烘焙会改变 alpha 分布 → 烘焙越强硬度越低。这里在烘焙前留一份原始笔尖引用，
       供硬度反推使用；单独开变量是为了不动 unbakedTip 的语义（它还给 writeProcreateGrainChunk 用）。 */
    let tipForHardness;
    /* 【第419轮（作者：Antigravity）】保留 fromSubGrain 时主笔移动颗粒烘进主笔尖（满足移动主颗粒+固定副纸纹双保留），
       把真正的衰减根因归口到下方两处：独立纹理层亮度/对比/反相改读 sub 源参数，以及 flow 补偿不再被 fromSubGrain 屏蔽。 */
    if (brush.source !== 'bru' && brush.hasTexture && opts.noTextureBake !== true && (!texMatchId || (match && match.fromSubGrain))) {
      const texture = textureGray(brush);
      if (texture) {
        if (brush.source === 'procreate' && procreateGrainPng(brush._rawGrain)) unbakedTip = { w, h, rgba };
        tipForHardness = rgba;   /* 【第401轮】烘焙前的原始笔尖（下一行起 rgba 会被换成副本） */
        const bakeDepth = brush.textureDepth === undefined ? 0.35 : brush.textureDepth;
        /* 【第435轮（作者：Lead）】把烘焙参数提成变量，供「深度截断」重烘复用（原为内联字面量）。 */
        const bakeOpts = {
          _patternPixels: { w: texture.w, h: texture.h, mode: 1, data: texture.gray },
          /* 以前这里只传像素， textureScale / grainDepthMinimum / textureRotation 全部丢失，
             导致「纹理缩放」在 BRU 路径上根本不生效（对着色世界就是这个路径）。 */
          textureScale: brush.textureScale,
          grainDepthMinimum: brush.grainDepthMinimum,
          abrDepthControlFloor: brush.source === 'abr',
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
        if (!kritaStaticSubtract) bakeTextureIntoRGBA(rgba, w, h, bakeOpts, bakeDepth, grainTone, bakeFloor);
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
          bakeTextureIntoRGBA(rgba, w, h, bakeOpts, capDepth, grainTone, bakeFloor);
          bakeDepthCap = { rawRatio: rawDepthRatio, sourceDepth: bakeDepth, depth: capDepth };
          /* 只把截断后的深度交给**本次输出**（f123 / bcPG chunk），绝不写回 brush.textureDepth ——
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
       默认（未传 tipEdgeGamma，或传 1）时**整段不执行**，rgba / encodeRgba / pngBytes 与旧版逐字节相同。 */
    if (edgeGamma !== undefined) {
      const lut = new Uint8Array(256);
      for (let i = 0; i < 256; i++) {
        lut[i] = Math.max(0, Math.min(255, Math.round(255 * Math.pow(i / 255, edgeGamma))));
      }
      const gammaRgba = new Uint8Array(rgba);
      for (let i = 3; i < gammaRgba.length; i += 4) if (gammaRgba[i]) gammaRgba[i] = lut[gammaRgba[i]];
      rgba = gammaRgba;
      edgeGammaOn = true;
      brush._tipEdgeGamma = edgeGamma;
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
        texDepthEff === brush.textureDepth ? brush : Object.assign({}, brush, { textureDepth: texDepthEff }), match);
      effectiveTextureDepth = hsjModel.depthToF123(uiDepth);
    }
    const nativeGrainJitter = brush.source === 'bru' ||
      (brush._bruTexParams && Number.isFinite(brush._bruTexParams.depthJitter));
    /* 【第419轮（作者：Antigravity）】match.fromSubGrain 把副笔的固定画布颗粒（sub._rawGrain）提升为独立纹理层时，
       该层的亮度/对比/反相必须读自副笔自身（sub），不能把主笔的负亮度/零对比错套到副笔暗纹理上（#22 流光纱2 Sub 亮度 +34.8/对比 +38.4 曾被 Main -13.9/0 覆盖）。 */
    const subLayerBrush = (match && match.fromSubGrain && brush.dualSubBrush) ? brush.dualSubBrush : null;
    const layerSource = subLayerBrush || brush;
    const hardMixGrain = !!texMatchId && hsjModel.isProcreateHardMixGrain(layerSource);
    // Native A/B (round 509): BRU Hard Mix fills the ink core and leaves holes
    // only on the rim. Multiply preserves this converted coverage mask.
    const effectiveTextureBlendMode = hardMixGrain ? 0 : brush.bruTextureBlendMode;
    // Procreate hard-mix Grain encodes ink darkness; BRU texture pixels encode
    // coverage. Convert polarity once, while retaining source Grain in bcPG.
    const effectiveTextureInverted = match && match.noInvert ? false
      : (hardMixGrain ? !layerSource.textureInverted : layerSource.textureInverted);
    const subLayerTone = subLayerBrush && subLayerBrush._params && !subLayerBrush._bruTexParams && !subLayerBrush._nativeTexFromBru
      ? { brightness: Math.max(-100, Math.min(100, Number(subLayerBrush.textureBrightness) || 0)),
          contrast: Math.max(-100, Math.min(100, Number(subLayerBrush.textureContrast) || 0)) }
      : null;
    const baseGrainTone = (texMatchId || texAssetId) && (subLayerTone || grainTone);
    // Round 514 native A/B (网点 #117): flipping polarity without negating
    // brightness turns negative source brightness (-0.39 -> f35=31) into a
    // uniform gray veil (midFrac 66.6% -> 4.0% after negating to f35=71).
    const mappedGrainTone = hardMixGrain && baseGrainTone && Number(baseGrainTone.brightness)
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
    }
    /* 【第405轮】edgeGammaOn 时不能复用源笔尖原字节 —— 那就把刚算出的 gamma 结果丢掉了。 */
    const canRestoreTipRaw = !bakingDual && !textureBaked && !edgeGammaOn && (opts.sizeScale || 1) === 1 && (
      (brush._bruTipRaw && brush._bruTipRaw.length && bridgeTipUnchanged &&
        (!brush._bruTipShapeHash || (brush._rawShape && util.md5(brush._rawShape) === brush._bruTipShapeHash))) ||
      (brush._rawTipPng && brush._rawTipPng.length && brush._bruForceRawTipPng)
    );
    let pngBytes = canRestoreTipRaw
      ? new Uint8Array(brush._bruTipRaw || brush._rawTipPng)
      // 中大图降低无损压缩强度，笔尖像素及尺寸保持不变。
      : png.encode(w, h, encodeRgba, w * h >= 128 * 128 ? 1 : undefined);
    const predecodedTip = !canRestoreTipRaw ? { w, h, rgba: encodeRgba } : null;
        /* 【第340轮（作者：Lead）】`keepNoShape`（程序化笔尖、无 Shape.png）以前会连 Procreate 的
       grain chunk 一起跳过 —— 缪斯之梦主笔正是这种（无 Shape、有 Grain.png），于是
       brushset → BRU → brushset 回来「颗粒来源」空白。App 侧仍然按 noShape 用内置笔尖、
       忽略这张 PNG，但 chunk 留在 PNG 上，我们自己的 parseBru 能读回来。 */
    /* 【第340轮（作者：Lead）】`opts.procreateGrainBridge === false` 关闭 chunk 写出。
       chunk 里是源 Grain.png 的原样副本，是 brushset → BRU → brushset 唯一能原图回写的途径，
       但对「只想在画世界Pro 里用」的人是纯冗余：缪斯之梦 34 支转出 84MB，带上后 158MB。
       默认仍然写（保住往返能力），要精简产物时显式关掉。 */
    if ((!keepNoShape || procreateGrainPng(brush._rawGrain) || procreateLibraryGrain(brush.bundledGrainPath)) &&
        !texMatchNoShape && opts.fidelity !== false &&
        !opts.noTextureBake && opts.procreateGrainBridge !== false) {
      const carried = brush.source === 'bru' && !canRestoreTipRaw && unchangedProcreateGrain(brush);
      const chunk = carried ? carried.chunk : writeProcreateGrainChunk(brush, unbakedTip, originalBrush, effectiveTextureDepth, customTexture, {
        scale: match && match.custom && !brush._nativeTexFromBru ? match.scale : brush.textureScale,
        brightness: hsjModel.compensateTextureBrightness(brush, match, mappedGrainTone, hasAbsent(brush, 35)),
        contrast: hsjModel.compensateTextureContrast(brush, match, mappedGrainTone, hasAbsent(brush, 33)),
        inverted: !!effectiveTextureInverted,
        fromSubGrain: subLayerBrush ? true : undefined,
        perTip: match && match.custom && brush.bruTexturePerTip === undefined ? false : !!brush.bruTexturePerTip,
        blend: Number(effectiveTextureBlendMode || 0)
      }, !!(texAssetId || texMatchId));
      if (chunk) pngBytes = addProcreateGrainChunk(pngBytes, chunk);
    }
    /* 【第348轮（作者：Lead）】标记 chunk 独立于 `procreateGrainBridge`：那个开关管的是 74MB 的 grain
       原图备份，这个只背「源无 Shape」这个事实（几十字节），所以永远尝试写。
       `canRestoreTipRaw` 时 pngBytes 已经是源字节（本身带标记），不重复插。 */
    if (opts.fidelity !== false && !canRestoreTipRaw && !(brush.source === 'procreate' && (brush.shapeFromLibrary || brush.grainFromLibrary) && opts.procreateGrainBridge !== false)) {
      const markChunk = brush.source === 'bru'
        ? (brush._noShapeMark ? buildMarkChunk(brush._noShapeMark.noShape, brush._noShapeMark.bundledShapePath, brush._noShapeMark.library) : null)
        : writeProcreateMarkChunk(brush);
      if (markChunk) pngBytes = addProcreateGrainChunk(pngBytes, markChunk);
    }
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
    let spacingPct = opts.spacingOverride > 0 ? opts.spacingOverride : brush.spacingPct;
    /* 【第186轮】Procreate 的 spacing 最小可调值是 1%，存成 0 表示「自动间距」而不是
       「无限密」。以前一律钳到 BRU 下限 0.1%，画世界按 dab 逐个盖印，256px 笔尖
       每 0.25px 落一次，网格/网点/描边这类低 alpha 笔尖的间隙被相邻 dab 填满，
       整支笔刷糊成一坨（用户实测两张截图：先黑带、后被我错误归一再变淡块）。
       现在 0（或负值/非数）按 10% 自动间距处理；明确的小值仍保 0.1 下限。 */
    if (!(spacingPct > 0)) spacingPct = BRU_AUTO_SPACING_PCT;
    spacingPct = Math.max(BRU_MIN_SPACING_PCT, Math.min(1000, spacingPct));
    const usePressure = opts.pressure === undefined ? (pressureSizeOn(brush) || !!brush.pressureOpacity) : !!opts.pressure;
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
    const calibratedOpacity = hsjModel.compensateOpacity(bakeDepthCap ? Object.assign({}, brush, { _bakeDepthCap: bakeDepthCap }) : brush,
      sourceOpacity, match);
    // Both adjustments limit opacity. Use the stricter limit once.
    const outputOpacity = densityOpacity === null ? calibratedOpacity : Math.min(densityOpacity, calibratedOpacity);
    if (densityInfo) densityInfo.opacity = Math.round(outputOpacity * 100) / 100;
    const rawUnchanged = !brush._rawState || Object.keys(brush._rawState).every(function (key) { return brush[key] === brush._rawState[key]; });
    // 单色白底的描边走 applyBurntOutline。已标定的原生双色对沿用画世界变暗、亮度和强度 100% 的默认值。
    const automaticBorder = opts._linkTargetPresent && nativeDualBorderCandidate(brush, opts);
    const burntBorder = (!brush.borderOn && !automaticBorder && !burntOutlineApplied && !burntOutlineCandidate(brush, opts) &&
      hsjModel && hsjModel.resolveBurntEdgeBorder)
      ? hsjModel.resolveBurntEdgeBorder(brush, opts, match) : null;
    const bruBorder = burntBorder || { on: !!(brush.borderOn || automaticBorder), blend: brush.borderBlend, brightness: brush.borderBrightness, strength: brush.borderStrength };
    const color = bruProcreateColor(brush);
    const mix = bruMixSettings(brush);
    const mixEdit = editedBruMixControls(brush, mix);
    // The random clock (f65) and the input's slider units are independent.
    const dualColorAmount = bruSecondaryJitter(brush);
    // A separately stored secondary still draws with the primary.
    // Pair preparation clears dualOn to skip baking.
    const linkedPrimary = brush.source === 'procreate' && !brush.dualOn &&
      brush.bruDualEnabled === true && brush.bruDualRefUuid && brush.bruDualSubBrush;
    const flowBrush = linkedPrimary ? Object.assign({}, brush, { dualOn: true }) : brush;
    let writtenDualMode = brush.bruDualBlendMode;
    const rawMode = brush.source === 'bru' && brush._rawState;
    if (rawMode && writtenDualMode === rawMode.bruDualBlendMode &&
        brush.dualBlendMode !== undefined && brush.dualBlendMode !== rawMode.dualBlendMode) {
      writtenDualMode = bru.dualBlendValue(brush.dualBlendMode, writtenDualMode);
    }
    const nativeProcreateMixLow = brush.source === 'procreate' && !brush._bruExtra &&
      Number.isFinite(brush.dynamicsMix) && brush.dynamicsMix > 0 && brush.dynamicsMix < 0.5;
    const procreateWetEdgeSuppressed = !!(brush.source === 'procreate' && !brush._bruExtra && brush.wetEdgesOn &&
      ((match && match.grainLayer) || (brush.scatterOn && (brush.scatterPct || 0) >= 10) ||
       Number(brush.wetEdgesAmount || 0) < 0.6));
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
        ? Math.max(1, Math.min(sizePx, Math.round(brush.dualSubBrush.sizePx * 0.86))) : sizePx,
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
      minSizeRatio: usePressure ? (preservedPencilFloor ?? (brush.minSizeRatio === undefined ? 0.1 : brush.minSizeRatio)) : 1,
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
        const fromRaw = brush.source === 'bru' && brush._rawMeta && brush._rawState
          ? bruAbsentFields(bruFieldNumberSet(brush._rawMeta)) : null;
        const keepNativeRotationOff = brush._bruModernRotationOff && brush._rawState &&
          brush.bruRotationMode === brush._rawState.bruRotationMode;
        const out = keepNativeRotationOff ? [115] : [];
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
      minOpacityRatio: nativeMinOpacity ?? (usePressure ? (brush.minOpacityRatio === undefined ? 0.25 : brush.minOpacityRatio) : 1),
      bruSmallAlpha: useOriginalMinOpacity ? bruPressure.minOpacity : nativeMinOpacity,
      pressure: usePressure,
      // 把能写进 .bru 的其它参数一起带上（纹理/散布/抖动/锥度/湿边/混色/颜色动态/圆度硬度/流量）
      pressureSize: opts.pressure === undefined ? pressureSizeOn(brush) : !!opts.pressure,
      pressureOpacity: opts.pressure === false ? false : !!brush.pressureOpacity,
      /* 第194轮：压力页标定字段（f67/f117/f134/f138/f139）。默认值 = 画世界面板默认，
         undefined 时 bru.js 不写这些字段，输出与旧版完全一致。 */
      bruFlowSmooth: brush.bruFlowSmooth,
      bruFingerPressurePct: brush.bruFingerPressurePct,
      /* 【第356轮实机实证】画世界 f134（淡入淡出）不写时默认开启，会在无压感/手指划笔的起笔收笔强行把压感降到 0，
         导致带 f114 压力副色的 Procreate 双色笔（#05/#06/#15/#16/#19/#20/#23/#33/#34）两端长出多余黑色尖端/黑团；
         原生 Procreate 无锥度(!taperOn)时显式置 false（写 f134=1 关闭淡入淡出），不损真压感通道 f114。 */
      bruFadeInOut: hsjModel.defaultFadeInOut(brush),
      bruPressureSizeInfluence: brush.bruPressureSizeInfluence !== undefined
        ? brush.bruPressureSizeInfluence
        : ((brush.source !== 'bru' && !brush._bruExtra && opts.pressure !== false && hsjModel && hsjModel.curveToInfluencePct)
          ? hsjModel.curveToInfluencePct(
            (brush.procreatePressureCurves && brush.procreatePressureCurves.dynamicsPressureSizeCurve) ||
            (brush.kritaCurves && brush.kritaCurves.Size))
          : undefined),
      bruPressureFlowInfluence: brush.bruPressureFlowInfluence !== undefined
        ? brush.bruPressureFlowInfluence
        : flowCurveInfluence(brush, opts),
      /* 【第399轮（作者：Lead）】接上第388轮烘焙流量守恒补偿：把烘焙后 alpha 保留率交给模型层，
         它据此在稀疏点距区间上调 flowPct，抵消 grainBake 的乘性压淡。
         hasTexLayer=true 表示纹理走了独立层、没烘进笔尖，不该补偿。 */
      flowPct: hsjModel.compensateFlowPct(flowBrush, outputSpacing, sizePx, textureBaked, bruPressure,
        textureBaked ? { bakeAlphaRatio: rgba && rgba.__bakeAlphaRatio, hasTexLayer: !!(texMatchId && !(match && match.fromSubGrain)) } : undefined),
      minFlowRatio: brush.minFlowRatio === undefined && bruPressure ? bruPressure.minFlow : brush.minFlowRatio,
      // 真机单变量样本中 f25 或 f51 改变时 f26 可以保持不变。原生来源单独保留它；
      // 其余仍走原 brushset 过桥和缺省逻辑，不由 f26 反推任何面板值。
      bruSmallFlow: nativeInk.bruSmallFlow ? brush.bruSmallFlow : bruPressure && brush.minFlowRatio === undefined &&
        (brush.flowPct === undefined || Math.abs(brush.flowPct - bruPressure.flow) <= 1e-6)
        ? bruPressure.smallFlow : undefined,
      bruLegacyMinWidth: opts.pressure === undefined && pressureSizeOn(brush) &&
        (brush.source === 'bru' ? brush.bruLegacyMinWidth : !!(bruPressure && bruPressure.legacyMinWidth)),
      roundness: brush.roundness,
      roundnessJitterPct: brush.roundnessJitterPct || 0,
      minRoundnessRatio: (function () {
        if (brush.minRoundnessRatio === undefined) return undefined;
        if (brush.source === 'bru') return brush.minRoundnessRatio;
        if (Array.isArray(brush._bruFieldSet) && brush._bruFieldSet.length) {
          const hadF137 = brush._bruFieldSet.indexOf(137) >= 0;
          const edited = brush._rawNormalized && Object.prototype.hasOwnProperty.call(brush._rawNormalized, 'minRoundnessRatio') && brush.minRoundnessRatio !== brush._rawNormalized.minRoundnessRatio;
          return (hadF137 || edited) ? brush.minRoundnessRatio : undefined;
        }
        return ((brush.roundnessJitterPct || 0) > 0 || brush.dynamicsControlRoundness || (brush.tiltRoundnessDyn || 0) > 0) && brush.minRoundnessRatio < 1
          ? brush.minRoundnessRatio : undefined;
      })(),
      flipXJitter: !!brush.flipXJitter,
      flipYJitter: !!brush.flipYJitter,
      /* 【第401轮（作者：Lead）】#119：优先用烘焙前的笔尖反推硬度，避免烘焙把硬度带偏（实测差 19%）。 */
      hardness: texMatchNoShape && !nativeBuiltinMain ? 1 : (brush.hardness === undefined
        ? hardnessFromAlpha(tipForHardness || rgba, w, h)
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
      // ABR jitter is percent of a full circle; BRU stores the +/- degree range.
      angleJitterDeg: brush.source === 'abr' && brush.angleJitterDeg !== undefined ? Math.max(0, Math.min(180, brush.angleJitterDeg * 1.8)) : (brush.source === 'procreate' ? Math.max(0, Math.min(180, brush.angleJitterDeg || 0)) : brush.angleJitterDeg),
      // Native UI calibration: 0 off, 1 direction, 2 initial, 3 pressure, 4 stylus side rotation.
      // Procreate/Krita/MyPaint 等来源没有「跟随笔迹方向」这个控制：之前留 undefined 会落到写入端默认值 1
      // （笔迹方向），把角度随机（Procreate 的 Shape Scatter）在视觉上吞掉——同一支包浆从 .abr 进来是
      // mode 0、从 .brushset 进来却是 1。无显式值时一律 0（关）。
      bruRotationMode: brush.bruRotationMode !== undefined ? brush.bruRotationMode : (brush.source === 'abr' ? ({0:0,2:3,5:2,6:1,7:1}[brush.dynamicsControlAngle || 0] || 0) : 0),
      sizeJitterPct: brush.sizeJitterPct,
      spacingJitterPct: brush.spacingJitterPct,
      flowJitterPct: brush.flowJitterPct,
      countJitterPct: brush.countJitterPct,
      scatterOn: subFlatInk ? false : brush.scatterOn,
      // 【第366轮 Phase 2】散布跨引擎补偿归口至 core/model-hsjpro.js（14 支实测：Procreate→画世界Pro = 1/√cnt，ABR 沿用 0.15）。
      scatterPct: hsjModel.compensateScatterPct(brush, opts, subFlatInk),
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
      textureOffsetJitter: !subLayerBrush && !!brush.textureOffsetJitter,
      bruTexturePerTip: match && match.custom && brush.bruTexturePerTip === undefined ? false : brush.bruTexturePerTip,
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
      taperOn: brush.taperOn,
      _bruMappedTaperStart: bruTaperLength(brush, true),
      _bruMappedTaperEnd: bruTaperLength(brush, false),
      /* 【第232轮】源 BRU 显式带 f77/f78 的标记必须传下去：bru.js 的写侧靠它决定
         「锥度开关关着也要把尺寸/透明度写出来」。少了这个键，轻舟「色块平铺」f77=0.36 往返成 1。 */
      _bruTaperFields: brush._bruTaperFields === true,
      /* 【第232轮·field-matrix】字段存在性旗标与原值：写侧「源有字段就写」靠它们
         （f59/f77/f78/f87/f104/f109——源里出现过的字段不再因开关关闭而消失）。 */
      _bruScatterCountField: brush._bruScatterCountField === true,
      _bruSmudgeAmountField: brush._bruSmudgeAmountField === true || nativeProcreateMixLow,
      _bruWetStrengthField: brush._bruWetStrengthField === true ||
        (procreateWetEdgeSuppressed && Number.isFinite(brush.wetEdgesAmount)),
      _bruWetDepthField: brush._bruWetDepthField === true,
      _bruF109: brush._bruF109,
      _bruF87Raw: brush._bruF87Raw,
      _bruF31Field: brush._bruF31Field === true,
      _bruHollowAlpha: brush._bruHollowAlpha,
      _bruF135: keepMaxRatio ? brush._bruF135 : undefined,
      _bruF136: keepSizeRatio ? brush._bruF136 : undefined,
      taperSize: brush.taperSize,
      taperOpacity: brush.taperOpacity,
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
      bruMixLen: mixEdit.len !== undefined ? mixEdit.len : brush.bruMixLen !== undefined ? brush.bruMixLen : (mix.defaults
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
        return mix.defaults ? (brush.taperOn || brush.pressureSize ? 0.5 : 0) : undefined;
      })(),
      colorDynamicsOn: brush.colorDynamicsOn === false ? false : ((color ? color.enabled : brush.colorDynamicsOn) || dualColorAmount > 0.001),
      colorPerTip: brush.colorPerTip,
      colorJitterHue: color ? color.hue : brush.colorJitterHue,
      colorJitterSat: color ? color.saturation : brush.colorJitterSat,
      colorJitterVal: color ? color.brightness : brush.colorJitterVal,
      bruColorPressure: (brush.colorDynamicsOn !== false && color && opts.pressure !== false) ? color.pressure : undefined,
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
      _bruNativeSpacingFormula: brush.source === 'bru' ? brush._bruNativeSpacingFormula : undefined,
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
      const parts = editedPressureFields(util.concat(brush._rawUnknown || []), pressureEdit, !!bridged);
      if (parts) {
        meta._rawUnknown = parts;
        // The merged block owns f110..114. A second generated f110 would
        // switch on dormant HSV for a native secondary-only (f124) brush.
        meta.bruColorPressure = undefined;
      }
    }
    if (brush.source === 'procreate' && !brush._pcLinkedSecondary) applyProcreateCanvas(brush, meta);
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
        bruPressureSizeInfluence:[138],bruPressureFlowInfluence:[139]};
      Object.keys(mapping).forEach(k=>{if(meta[k]!==old[k])mapping[k].forEach(f=>fields.add(f));});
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
    if (brush.source === 'bru' && brush._pcScalar && !canRestoreTipRaw && opts.fidelity !== false &&
        !opts.noTextureBake && opts.procreateGrainBridge !== false) {
      const previousHash = util.md5(pngBytes).toUpperCase();
      pngBytes = addProcreateGrainChunk(pngBytes, brush._pcScalar.chunk);
      if (meta.texId === previousHash) meta.texId = util.md5(pngBytes).toUpperCase();
    }
    if (brush.source === 'bru' && !canRestoreTipRaw && brush._nativeArchiveBackup) {
      const archive = eligibleNativeArchive(brush, opts, true);
      if (archive) {
        const saved = brush._nativeArchiveBackup;
        const baseline = writtenDualMode === brush.bruDualBlendMode ? brush : Object.assign({}, brush, {bruDualBlendMode:writtenDualMode});
        const chunk = archive === saved.archive ? saved.chunk : writeNativeArchive({_rawArchive:archive}, baseline, opts);
        if (chunk) {
          const previousHash = util.md5(pngBytes).toUpperCase();
          pngBytes = addProcreateGrainChunk(pngBytes, chunk);
          if (meta.texId === previousHash) meta.texId = util.md5(pngBytes).toUpperCase();
        }
      }
    }
    let cachedBaselineSingle = null, cachedBaselinePack = null;
    function getBaseline(asPack) {
      if (asPack && cachedBaselinePack) return cachedBaselinePack;
      if (!asPack && cachedBaselineSingle) return cachedBaselineSingle;
      const item = Object.assign({ png: pngBytes }, meta);
      const provisional = asPack ? bru.writePack([item], opts) : bru.writeBrush(item, opts);
      const parsed = bru.parseBru(provisional, predecodedTip ? { _predecodedTip: predecodedTip } : undefined).brushes[0];
      if (asPack) cachedBaselinePack = parsed;
      else cachedBaselineSingle = parsed;
      return parsed;
    }
    function syncBaselinePng(nextPng) {
      if (cachedBaselineSingle) { cachedBaselineSingle._rawTipPng = nextPng; delete cachedBaselineSingle._pcScalar; }
      if (cachedBaselinePack) { cachedBaselinePack._rawTipPng = nextPng; delete cachedBaselinePack._pcScalar; }
    }
    if (brush.source === 'procreate' && brush._rawArchive && !brush._bruExtra && !brush._bruTexParams && opts.fidelity !== false &&
        !opts.noTextureBake && opts.procreateGrainBridge !== false) {
      try {
        const baseline = getBaseline(false);
        const chunk = writePcScalar(brush, baseline, opts);
        if (chunk) {
          const previousHash = util.md5(pngBytes).toUpperCase();
          pngBytes = addProcreateGrainChunk(pngBytes, chunk);
          if (meta.texId === previousHash) meta.texId = util.md5(pngBytes).toUpperCase();
          syncBaselinePng(pngBytes);
        }
      } catch (_) { /* A missing sidecar must never prevent conversion. */ }
    }
    if (brush.source === 'bru' && !canRestoreTipRaw && brush._procreateDualBridge &&
        opts.fidelity !== false && !opts.noTextureBake && opts.procreateGrainBridge !== false) {
      const previousHash = util.md5(pngBytes).toUpperCase();
      pngBytes = addProcreateGrainChunk(pngBytes, brush._procreateDualBridge.chunk);
      if (meta.texId === previousHash) meta.texId = util.md5(pngBytes).toUpperCase();
      syncBaselinePng(pngBytes);
    }
    if (brush.source === 'procreate' && (bakingDual || subFlatInk) && brush.dualSubBrush &&
        opts.fidelity !== false && !opts.noTextureBake && opts.procreateGrainBridge !== false &&
        (opts.sizeScale === undefined || opts.sizeScale === 1) && !(opts.spacingOverride > 0) && opts.pressure === undefined) {
      // Parse the exact bytes that will be written to obtain the native unit and
      // quantization state. Pixel and texture edits invalidate restoration.
      try {
        const baseline = getBaseline(!!opts._noFilePassthrough);
        const chunk = baseline && dualBridgeWrite(brush, baseline, allowNativeProcreateRestore(opts) ? originalBrush : brush);
        if (chunk) {
          const previousHash = util.md5(pngBytes).toUpperCase();
          pngBytes = addProcreateGrainChunk(pngBytes, chunk);
          if (meta.texId === previousHash) meta.texId = util.md5(pngBytes).toUpperCase();
          syncBaselinePng(pngBytes);
        }
      } catch (_) { /* Keep the valid drawing if a backup cannot be made. */ }
    }
    if (brush.source === 'procreate' && opts.fidelity !== false && !opts.noTextureBake && opts.procreateGrainBridge !== false && !bakingDual && !subFlatInk) {
      const shapeRef = !brush._rawShape && brush.shapeFromLibrary && procreateLibraryGrain(brush.bundledShapePath) && brush._rawTipState === util.brushFingerprint({tip:brush.tip}) && !brush.flipX && !brush.flipY && !!brush.shapeInverted === !!(brush._rawNormalized || {}).shapeInverted ? brush.bundledShapePath : null;
      const grainRef = !brush._rawGrain && brush.grainFromLibrary && procreateLibraryGrain(brush.bundledGrainPath) && brush._rawGrainState === util.brushFingerprint({tip:brush._grainRgba}) && ['textureDepth','textureScale','textureBrightness','textureContrast','textureInverted','textureRotation','hasTexture'].every(k => brush[k] === (brush._rawNormalized || {})[k]) ? brush.bundledGrainPath : null;
      if (shapeRef || grainRef) try {
        const baseline = getBaseline(false);
        const library = { version:2, fingerprint: libraryBridgeState(baseline), shapeRef, grainRef, params: procreate.grainArchiveScalars(brush._params) };
        const chunk = buildMarkChunk(false, undefined, library);
        if (chunk) { const old = util.md5(pngBytes).toUpperCase(); pngBytes = addProcreateGrainChunk(pngBytes, chunk); if (meta.texId === old) meta.texId = util.md5(pngBytes).toUpperCase(); syncBaselinePng(pngBytes); }
      } catch (_) { /* keep the rendered BRU on backup failure */ }
    }
    if (brush.source === 'procreate' && ((brush._pcNativeArchiveEligible && originalBrush && originalBrush._pcNativePairState === util.brushFingerprint(originalBrush)) || nativeArchiveUntouched(originalBrush)) &&
        opts.fidelity !== false && !opts.forceRebuild && !opts.noTextureBake && opts.procreateGrainBridge !== false &&
        opts.pressure === undefined && !(opts.spacingOverride > 0) && (opts.sizeScale === undefined || opts.sizeScale === 1)) {
      try {
        const baseline = getBaseline(false);
        const chunk = writeNativeArchive(brush, baseline, opts);
        if (chunk) { const old=util.md5(pngBytes).toUpperCase();pngBytes=addProcreateGrainChunk(pngBytes,chunk);if(meta.texId===old)meta.texId=util.md5(pngBytes).toUpperCase(); syncBaselinePng(pngBytes); }
      } catch (_) { /* native archive backup is optional */ }
    }
    const bytes = bru.writeBrush(Object.assign({ png: pngBytes }, meta), opts);
    const warnings = abrTransferWarnings([brush], 'bru', opts).concat(kritaFlowWarnings([brush], 'bru', opts));
    if (subLayerBrush && texMatchId) warnings.push(SUB_PAPER_WARNING);
    if (brush.source === 'procreate' && brush._bruExtra && brush._bruTexParams &&
        !opts.noTextureBake && opts.grainBake !== false && !textureBaked &&
        (dormant?.unresolved || (!meta.hasTexture && !meta.texAssetId)) && !brush._rawBruTexture && !brush._grainRgba &&
        (brush._bruTexParams.texId || brush._bruFieldSet?.includes(28))) warnings.push(MISSING_BRU_MATERIAL);
    if (kritaStaticSubtract) warnings.push(convertReportMod.KRITA_BRU_SUBTRACT_WARNING);
    // 只用于对照报告；不是 BRU 格式字段。
    if (dualBakeProtected) meta.dualBakeProtected = true;
    if (explicitStaticBridge) {
      if (missingStaticTip) meta.bruStaticDualOutcome = {route:'main', reason:'缺少副笔图像', missingTip:true};
      else if (dualBakeProtected) meta.bruStaticDualOutcome = {route:'main', reason:'护墨回退', guardApplied:true};
      else if (bake.applied) meta.bruStaticDualOutcome = {route:'bake', reason:'已选择静态合成'};
      else meta.bruStaticDualOutcome = {route:'main', reason:'副笔无法安全合成'};
    }
    return { bytes, pngBytes, meta, tipW: w, tipH: h, textureBaked, density: densityInfo, warnings };
  }

  /**
   * Convert a list of parsed brushes into ONE multi-brush .bru pack
   * (画世界Pro keeps the whole set together when importing a single .bru).
   */
  /* 【第281轮】把 makeBruPack 拆成「建包上下文 → 逐支转换 → 收尾 → 写盘」四步，
     让 async 版本可以在**每支之间**让出线程。目的不是好看：
     整包导出是一段同步重活，用户点「取消」的事件要等它算完才排得上队（第273轮遗留）。
     拆开之后，app 用 makeBruPackAsync 逐支 await，取消按钮才真的点得动。 */
  function matchingPressureLink(brush, byId) {
    const ref = brush && brush.bruDualRefUuid, sub = brush && brush.dualSubBrush;
    if (!ref || !sub || !sub._rawState || !brush._rawState || brush._rawState.bruDualRefUuid !== ref) return null;
    const linked = byId.get(ref) || byId.get(sub.bruUuid);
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
        if (id) byId.set(id, byId.has(id) && byId.get(id) !== b ? null : b);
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
    const itemOpts = Object.assign({}, ctx.packOpts, { _linkTargetPresent: !!ref && ctx.byId.has(ref) });
    if (brush && brush._pcBurntBorderSubUuid) {
      itemOpts._linkTargetPresent = !!nativeBorderSubInPack(brush, brushList);
    }
    const linked = matchingPressureLink(brush, ctx.byId);
    if (linked) itemOpts._linkedPressureEdit = nativePressureEdit(linked);
    const edit = ctx.embeddedEdits.get(brush);
    const entry = edit ? Object.assign({}, brush, edit) : brush;
    const made = makeBru(entry, itemOpts);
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
      if (item.embeddedSubPng || sub.noShape || sub.bruBuiltinTipRef) {
        // makeBruEmbedded has already converted the secondary metadata.
        item.dualSubName = sub.name;
        return;
      }
      const guardedLink = ctx.opts._compactPrimaries?.has(packOrigin(brushList[i])) &&
        guardedPackOrigins.get(brushList[i+1]) === sub;
      const ix = guardedLink ? i + 1 : brushList.indexOf(sub);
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

function makeBruPack(brushList, opts) {
    return util.withPixelHashCache(function () {
    opts = opts || {};
    brushList = expandBurntOutlineVariants(brushList, opts);
    const native = nativeBruPack(brushList, opts);
    if (native) return native;
    if (brushList.length === 1 && !opts.bruGrouping && !opts.bruGroupPrefixes && !brushList[0]._bruLayout) {
      const only = makeBru(brushList[0], opts);
      if (only.passthrough) return { bytes: only.bytes, count: 1, meta: null, passthrough: true };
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
      /* 单支也走异步：那一次同步重活最长（2048² 纹理烘焙），不让出的话取消照样点不到 */
      const only = util.withPixelHashCache(function () { return makeBru(brushList[0], opts); }, exportCache);
      if (only.passthrough) return { bytes: only.bytes, count: 1, meta: null, passthrough: true };
      await yieldTick();
      if (hooks.shouldAbort && hooks.shouldAbort()) throw abortError();
      const ctxOne = bruPackContext(brushList, opts);
      util.withPixelHashCache(function () { bruPackAddItem(ctxOne, brushList, brushList[0], 0); }, exportCache);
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

  /**
   * Convert a list of parsed brushes into ONE .abr (v6) file.
   * v2 输出已移除：PS 2026 拒绝 v2，画世界Pro/PS 均支持 v6。
   */
  /** ABR -> ABR 直接原样导出：完全保留文件夹分组、动态参数、计算画笔等，
      是唯一能 100% 还原原版外观与分组的方式。 */
  function makeAbrPassthrough(bytes) {
    if (!bytes || !bytes.length) throw new Error('没有可导出的 ABR 数据');
    return { bytes: bytes, count: 0, passthrough: true };
  }

  /** 导出笔刷的真实纹理为 PNG（PS 里可「编辑→定义图案」手动指定，实现可调纹理） */
  function makeTexturePng(brush) {
    if (!brush) return null;
    // 独立 PNG 没有反相开关。与 PAT 共用覆盖率换算，只在输出副本上应用一次。
    if (brush.textureInverted) {
      const t = textureGray(brush);
      if (t) return { bytes: png.encodeGray(t.w, t.h, t.gray), w: t.w, h: t.h };
    }
    if (brush._grainRgba && brush._grainRgba.w > 0) {
      return { bytes: png.encode(brush._grainRgba.w, brush._grainRgba.h, brush._grainRgba.rgba), w: brush._grainRgba.w, h: brush._grainRgba.h };
    }
    if (brush.grain && brush.grain.w > 0 && brush.grain.h > 0 && brush.grain.rgba && brush.grain.rgba.length === brush.grain.w * brush.grain.h * 4) {
      const g = brush.grain;
      return { bytes: png.encode(g.w, g.h, g.rgba), w: g.w, h: g.h };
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
      return { bytes: png.encode(w, h, out), w: w, h: h };
    }
    /* 【第187轮】前三路都是「笔刷自带像素」。BRU 的纹理只有资源 id（f6=ptN），
       没有像素，所以「导出纹理 PNG」对这类笔刷一直是空的。这里让 textureGray
       兜底（它会走到内置纹理库），导出的 PNG 才是用户真正看到的那张纹理。 */
    const t = textureGray(brush);
    if (t && t.w > 0 && t.h > 0 && t.gray && t.gray.length === t.w * t.h) {
      const out = new Uint8Array(t.w * t.h * 4);
      for (let i = 0; i < t.gray.length; i++) {
        const v = t.gray[i];
        out[i * 4] = v; out[i * 4 + 1] = v; out[i * 4 + 2] = v; out[i * 4 + 3] = 255;
      }
      return { bytes: png.encode(t.w, t.h, out), w: t.w, h: t.h };
    }
    return null;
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
      const gray = new Uint8Array(w * h);
      for (let i = 0; i < w * h; i++) {
        const o=i*4;
        const coverage=Math.round((g.rgba[o]+g.rgba[o+1]+g.rgba[o+2])*g.rgba[o+3]/765);
        gray[i]=inv?255-coverage:coverage;
      }
      return { w: w, h: h, gray: gray };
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

  /* 纹理内容指纹：同内容只生成一个图案 */
  function textureKey(brush) {
    const t = textureGray(brush);
    if (!t) return '';
    return String(t.w) + 'x' + String(t.h) + ':' + util.md5(t.gray);
  }

  /** 生成 .pat 图案文件（PS 图案面板导入后，ABR 里的纹理引用才能解析）
      支持多纹理：按内容去重，一张纹理一个图案，全部打进同一个 .pat */
  function makePatternFile(brushList, opts) {
    opts = opts || {};
    const patMod = isNode ? require('./pat.js') : root.BC.pat;
    const seen = {};
    const list = [];
    for (const b of (brushList || [])) {
      const t = textureGray(b);
      if (!t) continue;
      const key = String(t.w) + 'x' + String(t.h) + ':' + util.md5(t.gray);
      if (seen[key]) continue;
      seen[key] = 1;
      list.push({ key: key, t: t, name: (b.textureName || 'brushconv-texture'), brushName: b.name });
    }
    // 文件名加「先导入这个-」前缀提醒用户先载入图案：同一个组的所有纹理合成一个 .pat（多图案）
    const groupFileBase = '先导入这个-' + sanitizeName(String(opts.groupName || '').trim() || '纹理图案', 0) + '-纹理';
    if (!list.length) {
      const made = patMod.buildGrainPat({ size: opts.size || 256, seed: opts.seed || 11 });
      return { bytes: made.bytes, count: 1, refs: new Map(), ref: { id: made.id, name: made.name }, width: made.width, height: made.height,
        files: [{ name: groupFileBase, bytes: made.bytes }] };
    }
    const records = [];
    const refs = new Map();
    let i = 0;
    for (const item of list) {
      i++;
      let base = String(item.name || 'texture').replace(/^.*=/, '');
      if (!base || base === 'brushconv-texture') base = String(item.brushName || ('纹理 ' + i));
      const nm = (base || ('纹理 ' + i)).slice(0, 26) + ' ' + item.t.w + 'x' + item.t.h + (i > 1 ? (' #' + i) : '');
      const p = patMod.buildPattern(nm, item.t.w, item.t.h, [item.t.gray, item.t.gray, item.t.gray], undefined, true);
      records.push(p);
      refs.set(item.key, { id: p.id, name: p.name, inversionBaked: true });
    }
    const bytes = patMod.buildPat(records);
    // 自检：用内置 .pat 读取器回读，确认图案数量/尺寸与预期一致（不需要真实 PS）
    let selfCheck = { ok: true, readCount: records.length, names: records.map(function (r) { return r.name; }) };
    try {
      const reader = isNode ? require('./patRead.js') : root.BC.patRead;
      if (reader && reader.readPat) {
        const back = reader.readPat(bytes);
        selfCheck.readCount = back.length;
        let pixelsOk = back.length === records.length;
        if (pixelsOk) {
          for (let idx = 0; idx < list.length; idx++) {
            const want = list[idx].t.gray, got = back[idx] && back[idx].gray;
            if (!got || got.length !== want.length) { pixelsOk = false; break; }
            for (let k = 0; k < want.length; k++) { if (want[k] !== got[k]) { pixelsOk = false; break; } }
            if (!pixelsOk) break;
          }
        }
        selfCheck.pixelsOk = pixelsOk;
        selfCheck.ok = pixelsOk && back.every(function (pt, idx) {
          return pt.width === list[idx].t.w && pt.height === list[idx].t.h;
        });
        selfCheck.names = back.map(function (x) { return x.name; });
      }
    } catch (e) { selfCheck.ok = false; selfCheck.error = e.message; }
    // 同一个组的所有图案放进这一个 PAT；图案 ID/名字就是各 ABR 里引用的那份，不需要再拆
    return { bytes: bytes, count: records.length, refs: refs, ref: records[0] ? { id: records[0].id, name: records[0].name, inversionBaked: true } : null, width: list[0].t.w, height: list[0].t.h, selfCheck: selfCheck, files: [{ name: groupFileBase, bytes: bytes }] };
  }

  // Batch outputs share one PAT. Preserve pixels, names and IDs, since
  // the matching ABRs/TPLs have already been written with those references.
  function mergePatternFiles(files) {
    const records = [], ids = new Map();
    const patMod = isNode ? require('./pat.js') : root.BC.pat;
    const reader = isNode ? require('./patRead.js') : root.BC.patRead;
    for (const bytes of files) {
      if (util.ascii(bytes,0,4) !== '8BPT' || util.u16(bytes,4) !== 1) throw Error('无效的 PAT 合集');
      const parts = reader.readPat(bytes);
      if (parts.length !== util.u32(bytes,6)) throw Error('PAT 图案记录不完整');
      for (const part of parts) {
        if (!part.id || !part.width || !part.height || part.gray.length !== part.width*part.height) throw Error('PAT 图案记录不完整');
        const key = part.width+'x'+part.height+':'+util.md5(part.gray);
        if (ids.has(part.id)) {
          if (ids.get(part.id) !== key) throw Error('PAT 图案 ID 冲突');
          continue;
        }
        ids.set(part.id,key);
        records.push(patMod.buildPattern(part.name,part.width,part.height,[part.gray,part.gray,part.gray],part.id,true));
      }
    }
    return {bytes:patMod.buildPat(records), count:records.length};
  }

  // Only callers that explicitly opt in supply physical directories. Never
  // infer one from a brush, archive or set filename. Snapshot before yielding.
  function abrDirectoryPlan(list, opts) {
    const paths = opts.abrGroupPrefixes, path = opts.abrGroupPrefix, ids = opts.abrGroupSourceIds;
    if (paths === undefined && path === undefined && ids === undefined) return null;
    const aligned = a => Array.isArray(a) && a.length === list.length;
    if ((paths !== undefined && !aligned(paths)) || (ids !== undefined && !aligned(ids)))
      throw new Error('ABR 分组路径或来源与笔刷数量不符');
    const plan = [];
    for (let i = 0; i < list.length; i++) {
      const prefix = paths !== undefined ? paths[i] : (path === undefined ? [] : path);
      if (!Array.isArray(prefix) || prefix.length > 64)
        throw new Error('ABR 目录必须是路径数组且不能超过 64 层');
      for (const s of prefix) {
        if (typeof s !== 'string' || !s || s === '.' || s === '..' || /[\\/\x00-\x1f\x7f]/.test(s))
          throw new Error('ABR 目录名称无效');
      }
      if (ids !== undefined && !Number.isSafeInteger(ids[i])) throw new Error('ABR 来源序号无效');
      plan.push({ prefix: prefix.slice(), id: ids && ids[i] });
    }
    return plan;
  }

  /* 【第285轮】原包透传判定：同步/异步两条导出路径共用同一套判断（从 makeAbrPack 提出） */
  function abrPackPassthrough(brushList, opts, plan) {
    if (plan && plan.some(row => row.id !== plan[0].id || row.prefix.length !== plan[0].prefix.length ||
        row.prefix.some((s,i) => s !== plan[0].prefix[i]))) return null;
    /* 【第266轮】原包透传：输入正好是源 .abr 的全部笔刷、顺序一致、且没有任何字段被改过
       → 直接回吐原始字节。以前每次导出都重建容器（头 + section 布局），
       66 / 503 支样本原样往返时字节全变。 */
    if (!(brushList.length && brushList[0] && brushList[0]._rawAbrPack &&
        opts.forceRebuild !== true && opts.fidelity !== false && opts.preserveRaw !== false &&
        // 整包无改动才可透传：导出覆盖项不在每支笔刷的指纹里。
        opts.pressure === undefined && !(opts.spacingOverride > 0) &&
        !(Number.isFinite(opts.sizeScale) && opts.sizeScale > 0 && opts.sizeScale !== 1) &&
        /* 重新绑定图案（textureMode=pattern / patternRefs）时必须重建，否则 PAT ID 换不掉 */
        opts.textureMode !== 'pattern' && !opts.patternRefs && !opts.patternRef)) return null;
    if (opts.noTextureBake === true && brushList.some(b => b && b.hasTexture)) return null;
    const pack = brushList[0]._rawAbrPack;
    if (brushList.length !== pack.count) return null;
    if (!brushList.every(function (b, i) { return b && b._rawAbrPack === pack && b._rawAbrIndex === i; })) return null;
    for (const b of brushList) {
      /* 基线在 parseFile 收尾时记（见那里的注释）。这里是「比对」不是「初始化」：
         没有基线就说明不是同一次解析出来的对象，一律走重建，绝不能懒初始化——
         那会把「用户改过的当前值」当成原始值，导出等于什么都没改。 */
      if (b._rawAbrBase === undefined || b._rawAbrBase !== util.brushFingerprint(b)) return null;
    }
    if (plan && plan[0].prefix.length) {
      if (!abr.wrapGroupPrefix || opts.abrFlipY || opts.allowSubOneSpacing || opts.textureMode ||
          (opts.maxTipSize > 0 && brushList.some(b => [b.tip, b.dualTip].some(t =>
            t && Math.max(t.w, t.h) > opts.maxTipSize)))) return null;
      const bytes = abr.wrapGroupPrefix(pack, plan[0].prefix);
      return bytes ? { bytes, count: pack.count, hierarchyOnly: true } : null;
    }
    return { bytes: new Uint8Array(pack.bytes), count: pack.count, passthrough: true };
  }

  // BRU f122 和通用混合名在读取时同步，编辑后可能不同。只让明确改过的
  // 原生选择（含 0）优先；名称单独改动、非 BRU 和未识别编号仍走原路径。
  function abrDualBlendName(brush) {
    const mode = brush.bruDualBlendMode;
    if (brush.source === 'bru' && Number.isInteger(brush._rawState?.bruDualBlendMode) &&
        mode !== brush._rawState.bruDualBlendMode && Number.isInteger(mode) && ir.DUAL_BLEND.BRU_NAMES[mode]) {
      return ir.DUAL_BLEND.BRU_NAMES[mode];
    }
    return ir.DUAL_BLEND.toAbrBlendName(
      brush.dualBlendMode,
      (brush.source === 'procreate' || brush.procreateDualBlendMode !== undefined) ? 'procreate' : brush.source,
      'hardMix'
    );
  }

  // 计算主笔不因存在独立副图而失去可编辑硬度。只接收能核对原生 UUID 和图像的副采样。
  function editableAbrComputedMain(brush, opts, dualTipChanged) {
    const allowed = !opts?._sampleComputedAbrTip && !opts?.abrFlipY && !opts?.abrUuids &&
      brush.source === 'abr' && !!brush._rawPreset && !!brush._abrComputedMain && !brush._rawSample &&
      !brush.tip && !brush.dualSubBrush && !brush.hasTexture &&
      Number.isFinite(brush.hardness) && brush.hardness >= 0 && brush.hardness <= 1 &&
      Number.isFinite(brush.sizePx) && brush.sizePx > 0 && brush.sizePx <= 5000 &&
      Number.isFinite(brush.angle) && Number.isFinite(brush.roundness) && brush.roundness >= 0 && brush.roundness <= 100;
    if (!allowed) return false;
    if (!brush.dualOn && !brush.dualBrush?.enabled && !brush.dualTip) return true;
    const id = brush._abrSampledDualUuid, dual = brush.dualBrush;
    return brush.dualOn === true && dual?.enabled === true && !!id &&
      typeof dual.uuid === 'string' && dual.uuid.toLowerCase() === id &&
      !!brush._rawDualObjc && brush._sampleMap instanceof Map && brush._sampleMap.has(id) && hasTipPixels(brush.dualTip) &&
      !(dualTipChanged ?? (brush._rawDualTipState !== util.brushFingerprint({tip:brush.dualTip})));
  }

  function keepAbrRaw(opts) {
    return opts?.preserveRaw !== false && opts?.fidelity !== false && !opts?.forceRebuild;
  }

  /* 【第285轮】单支笔刷 → ABR 条目（原 makeAbrPack 里 forEach 回调体的原样搬移） */
  function verifiedAdobeEraser(source) {
    if (source.source !== 'abr' || source.sourceFormat === 'tpl' || !source._rawPreset ||
        !source._abrNativeEraser || source.dualOn) return false;
    if (source.hasTexture === false) return true;
    const pixels = source._patternPixels;
    return source.hasTexture === true && typeof source.textureId === 'string' &&
      source._patternRecord?.id === source.textureId && pixels?.w > 0 && pixels.h > 0 && !!pixels.data?.length;
  }

  function abrPackItem(source, i, names, opts) {
    let brush=withExportSettings(source,opts);
    // Explicit pure-tip export disables the texture, not just its pixel baking.
    if (opts.noTextureBake === true) brush.hasTexture = false;
    /* 【第286轮】Procreate 的 8×8 纯白方块（Blank 预设）写进 ABR 是「采样笔刷」：PS 会把 8×8 双线性放大到
       目标直径，硬边糊成软头（实测：吹石-大号方块 117px 笔尖在产物里仍是 8×8）。BRU 出口第274轮已处理
       （expandTinyBinaryTip），ABR 这条路一直没接。只在没有原生样本可透传时放大——带 _rawPreset 的
       情况要逐字节保留原始样本，动了反而是破坏保真。 */
    if (source.source !== 'bru' && !source._rawPreset && opts.fidelity !== false) {
      brush = expandTinyBinaryTip(brush, opts);
    }
    if(opts.pressure!==undefined){
      brush.dynamicsControlSize=opts.pressure?2:(source.dynamicsControlSize===2?0:source.dynamicsControlSize);
      if(opts.pressure===false && source.dynamicsControlOpacity===2)brush.dynamicsControlOpacity=0;
      if (opts.pressure === false) {
        ['Angle','Roundness','Scatter','Count','Flow'].forEach(k=>{if(source['dynamicsControl'+k]===2)brush['dynamicsControl'+k]=0;});
        // 只关闭启用中的笔压控制，不关闭整组颜色/纹理或其他传感器。
        if (brush.colorDynamicsOn === true && brush.dynamicsControlColor === 2) brush.dynamicsControlColor = 0;
        if (brush.hasTexture === true && brush.dynamicsControlTextureDepth === 2 &&
            !(source.source === 'abr' && brush.abrTextureCoverage === false)) brush.dynamicsControlTextureDepth = 0;
      }
    }
    const keepRaw = keepAbrRaw(opts);
    // The compatibility targets intentionally emit a generic brush tip, not
    // an Adobe Smudge Tool preset; only the same native ABR route carries it.
    const rawToolState = source._rawNormalized;
    const nativeSmudge = source._rawPreset && rawToolState && source.source === 'abr' && source.sourceFormat !== 'tpl' && !opts._sampleComputedAbrTip &&
      opts.preserveRaw !== false && !brush.hasTexture && !brush.dualOn &&
      brush.flowPct === rawToolState.flowPct && brush.opacity === rawToolState.opacity &&
      brush.smoothingStrength === rawToolState.smoothingStrength ? source._abrNativeSmudge : undefined;
    const nativeAdobeEraser = verifiedAdobeEraser(source) && !brush.dualOn &&
      (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true);
    const tipChanged=!!source._rawPreset && source._rawTipState!==util.brushFingerprint({tip:brush.tip});
    const dualTipChanged=!!source._rawPreset && source._rawDualTipState!==util.brushFingerprint({tip:brush.dualTip});
    const dualChanged=!!source._rawPreset && source._rawDualState!==util.brushFingerprint({dualBrush:brush.dualBrush,dualOn:brush.dualOn,dualBlendMode:brush.dualBlendMode});
    const paths=new Set(),before=source._rawNormalized||{};
    if (source.source === 'abr' && source._rawNormalized && opts.pressure === undefined) {
      // 用户只改通用压感开关时，旧的原生控制码不能盖回去。
      // 显式改控制码则以新码为准；关闭笔压不抹除倾斜等其他控制。
      for (const axis of ['Size', 'Opacity']) {
        const control = 'dynamicsControl' + axis, toggle = 'pressure' + axis;
        if (brush[control] !== before[control] || brush[toggle] === before[toggle]) continue;
        if (brush[toggle]) brush[control] = 2;
        else if (brush[control] === 2) brush[control] = 0;
      }
    }
    const mapping={sizePx:['Brsh.Dmtr'],spacingPct:['Brsh.Spcn'],angle:['Brsh.Angl'],roundness:['Brsh.Rndn'],
      name:['Nm  ','Brsh.Nm  '],flipX:['Brsh.flipX'],flipY:['Brsh.flipY'],flipXJitter:['useTipDynamics','flipX'],flipYJitter:['useTipDynamics','flipY'],hardness:['Brsh.Hrdn'],
      // 已有独立尺寸开关时，pressure 是两轴的或值；只改透明度不能写回尺寸滑块、甚至新增 szVr。
      pressure:before.pressureSize === undefined ? ['useTipDynamics','szVr.bVTy','minimumDiameter'] : [],
      pressureSize:['useTipDynamics','szVr.bVTy'],
      pressureOpacity:['usePaintDynamics','opVr.bVTy'],minSizeRatio:['minimumDiameter'],minOpacityRatio:['opVr.Mnm '],
      abrMinFlowRatio:['prVr.Mnm '],
      dynamicsControlSize:['useTipDynamics','szVr.bVTy'],dynamicsControlOpacity:['usePaintDynamics','opVr.bVTy'],
      sizeJitterPct:['useTipDynamics','szVr.jitter'],opacityJitterPct:['usePaintDynamics','opVr.jitter'],
      flowPct:['toolOptions.flow'],opacity:['toolOptions.Opct'],
      hasTexture:['useTexture'],textureDepth:['textureDepth'],grainDepthMinimum:['minimumDepth'],grainDepthJitter:['textureDepthDynamics.jitter'],dynamicsControlTextureDepth:['textureDepthDynamics.bVTy'],textureScale:['textureScale'],textureBrightness:['textureBrightness'],textureContrast:['textureContrast'],textureInverted:['InvT']};
    Object.assign(mapping,{dynamicsControlAngle:['useTipDynamics','angleDynamics.bVTy'],dynamicsControlRoundness:['useTipDynamics','roundnessDynamics.bVTy'],
      dynamicsControlScatter:['scatterDynamics.bVTy'],dynamicsControlCount:['countDynamics.bVTy'],dynamicsControlFlow:['usePaintDynamics','prVr.bVTy'],
      angleJitterDeg:['useTipDynamics','angleDynamics.jitter'],roundnessJitterPct:['useTipDynamics','roundnessDynamics.jitter'],
      tiltJitterPct:['useTipDynamics','ttlVr.jitter'],minRoundnessRatio:['minimumRoundness'],
      scatterOn:['useScatter'],scatterPct:['scatterDynamics.jitter'],scatterCount:['Cnt ','useScatter'],scatterBothAxes:['bothAxes'],
      countJitterPct:['countDynamics.jitter','useScatter'],flowJitterPct:['prVr.jitter','usePaintDynamics'],
      colorDynamicsOn:['useColorDynamics'],colorJitterFgBg:['clVr.jitter'],colorPerTip:['colorDynamicsPerTip'],colorJitterHue:['H   '],colorJitterSat:['Strt'],colorJitterVal:['Brgh'],
      /* 【第277轮】clVr 的「控制源 / 最小值」以前没进补丁表：改了它们，keepRaw 路径不会重写
         clVr.bVTy / clVr.Mnm，导出后回读变回 null/undefined（实测 control.abr：设 5 / 0.42 → 回读 null）。
         同第270轮 ABR 基线那类「改了等于没改」，只是这次发生在属性子字段上。 */
      dynamicsControlColor:['clVr.bVTy'],colorMinRatio:['clVr.Mnm '],
      noise:['Nose'],buildUp:['Rpt '],wetEdgesOn:['Wtdg'],poseOn:['useBrushPose']});
    if (source.source === 'abr' && typeof brush.abrTextureCoverage === 'boolean') {
      mapping.abrTextureCoverage = ['TxtC'];
    }
    // 已启用的 PS 纹理单独改模式时也要触发局部更新。缺省值不拿其它格式的模式回填。
    if (source.source === 'abr' && before.hasTexture === true && brush.hasTexture === true &&
        typeof brush.textureBlendMode === 'string' && brush.textureBlendMode) {
      mapping.textureBlendMode = ['textureBlendMode'];
    }
    if(keepRaw && source._rawPreset)Object.keys(mapping).forEach(k=>{if(brush[k]!==before[k])mapping[k].forEach(p=>paths.add(p));});
    // 关着的传递组可携带旧的控制码和抖动。无关编辑保留原描述符；
    // 首次单独启用一项时同步其余开关，避免打开整组后把旧轴也激活。
    if (source._abrPaintOff && paths.has('usePaintDynamics') &&
        (brush.dynamicsControlOpacity || brush.opacityJitterPct || brush.dynamicsControlFlow || brush.flowJitterPct)) {
      for (const key of ['opVr', 'prVr']) {
        paths.add(key + '.bVTy');
        paths.add(key + '.jitter');
      }
    }
    const computedMain = editableAbrComputedMain(brush, opts, dualTipChanged) ? brush._abrComputedMain : null;
    if (tipChanged) {
      if (!opts._sampleComputedAbrTip && brush._abrComputedMain && hasTipPixels(brush.tip)) {
        // 更换实际图像时整体切换笔尖类，不让新的采样引用挂在 computedBrush 下。
        for (const p of paths) if (p.startsWith('Brsh.')) paths.delete(p);
        paths.add('Brsh');
      } else paths.add('Brsh.sampledData');
    }
    if(keepRaw && source._rawPreset && source._rawFadeState!==JSON.stringify(brush.dynamicsFadeSteps||{}))
      ['szVr','opVr','angleDynamics','roundnessDynamics','ttlVr','scatterDynamics','countDynamics','prVr'].forEach(p=>paths.add(p+'.fStp'));
    const sub = brush.dualBrush;
    const nativeDual = source.source === 'abr' && source._rawPreset && !brush.dualSubBrush && source._abrComputedDual;
    const rawComputedDual = keepRaw && !opts._sampleComputedAbrTip && nativeDual && brush._rawDualObjc;
    const replaceComputedDual = rawComputedDual && dualTipChanged && brush.dualOn && sub?.enabled && hasTipPixels(brush.dualTip);
    if (replaceComputedDual) {
      // 不能把 sampledData 塞进旧的计算类；只替换副笔尖，不改外层散布和混合设置。
      paths.add('dualBrush.Brsh');
    } else if (dualChanged || dualTipChanged) {
      const dualPaths = ['useDualBrush','Brsh.Dmtr','Brsh.Angl','Brsh.Rndn','Brsh.Spcn','Brsh.sampledData','Brsh.flipX','Brsh.flipY'];
      // 计算副笔的散布独立按原生类型补丁，不复制重建模板的缺省控制。
      if (!rawComputedDual) dualPaths.push('useScatter','Cnt ','bothAxes','scatterDynamics.jitter','countDynamics.jitter');
      dualPaths.forEach(p=>paths.add('dualBrush.'+p));
    }
    if(brush.dualBlendMode!==before.dualBlendMode)paths.add('dualBrush.BlnM');
    let tipImg = computedMain ? null : tipToRGBA(brush, { maskOnly: true });
    if (!tipImg && !computedMain) {
      // ABR Angl/Rndn 已记录静态几何。仅无素材的 BRU 程序圆头合成正圆，
      // 对现存位图（包括旧版可能已烘过的 BRU）不猜测、也不尝试逆变换。
      const shape = brush.source === 'bru' && brush.bruProceduralTip
        ? Object.assign({}, brush, { angle: 0, roundness: 100 }) : brush;
      tipImg = synthTip(shape, 256, opts);
    }
    // 原生计算副笔的 dualTip 是跨格式用的近似图。在 ABR 重建时保留可编辑硬度，
    // 但用户若已替换副笔图像，仍按新的采样笔尖导出。
    const editableDual = nativeDual && !dualTipChanged && brush.dualOn && brush.dualTip && sub?.enabled && !sub.uuid &&
      Number.isFinite(sub.diameter) && sub.diameter > 0 &&
      Number.isFinite(sub.hardness) && sub.hardness >= 0 && sub.hardness <= 1;
    // 按原刻度比较，避免只改间距时把 7% 写成 7.000000000000001%。
    if (rawComputedDual && editableDual && dualChanged && sub.hardness !== nativeDual.hardness) {
      paths.add('dualBrush.Brsh.Hrdn');
    }
    const computedDual = !keepRaw && editableDual && nativeDual;
    const synthesizeDual = rawComputedDual ? replaceComputedDual :
      !computedDual && brush.dualOn && brush.dualTip && (!keepRaw || !brush._rawDualObjc || dualTipChanged);
    /* 【第534轮 #8】Photoshop CS6+/CC ABR v6（subversion=2）原生支持最大 5000px 采样笔尖，
       与 Dmtr / SCALED_SIZE_MAX=5000 对齐；显式传入 maxTipSize 时仍按用户上限缩放，不传时保留 ≤5000px 原图。 */
    const ABR_MAX_TIP = 5000;
    const maxTip = Math.max(64, Math.min(ABR_MAX_TIP, opts.maxTipSize || ABR_MAX_TIP));
    const dualCap = {};   // 副笔尖缩放后的实际尺寸（写 dualW/dualH 用）
    let w = tipImg?.w || 0, h = tipImg?.h || 0, rgba = tipImg?.rgba;
    const maxSide = Math.max(w, h);
    if (maxSide > maxTip) {
      const scale = maxTip / maxSide;
      w = Math.max(1, Math.round(w * scale));
      h = Math.max(1, Math.round(h * scale));
      rgba = png.resize(rgba, tipImg.w, tipImg.h, w, h);
    }
    const name = String(names[i] || brush.name || ('brush_' + (i + 1)));
    // 纹理：ABR 现在可以写真实 patt 图案块；只有关闭 psTexture 时才退化为烘焙
    // 默认策略（越还原越好）：
    //  · 源有原始描述符（保留引用路径）→ 保留原纹理引用
    //  · 需要重建描述符（其他格式来源）→ 把纹理烘焙进笔尖（PS 不会从 ABR 导入图案，写图案引用会变空）
    const willUseRaw = keepRaw && !!brush._rawPreset;
    // 合并多个原生 ABR 时，编号在参数比较之后才生成。仅补预设显示名，
    // 不要改独立的笔尖名、采样引用或未编辑的原生属性。原包透传在入口已单独处理。
    if (willUseRaw && name !== brush.name && name !== sanitizeName(brush.name, i)) paths.add('Nm  ');
    const textureMode = opts.textureMode === 'pattern';
    const patternRef = (brush.hasTexture && (textureMode || willUseRaw) &&
      ((opts.patternRefs && opts.patternRefs.get(textureKey(brush))) || opts.patternRef)) || null;
    // A new brush can only enable an independent texture with a real PAT
    // reference. Native presets may still retain their original reference.
    const usePsTexture = !!brush.hasTexture && (willUseRaw || (textureMode && !!patternRef));
    // Native presets otherwise pass through with their old Txtr ID, even
    // though the companion PAT owns a new ID. Patch just the binding fields.
    if (willUseRaw && patternRef) {
      ['Txtr', 'useTexture'].forEach(p => paths.add(p));
    }
    /* 引用了已烘入反转的 PAT 时 InvT 必须是 false；而 raw 源的原值本来就是 true，
       不把它列进 rawPatchPaths 的话 desc.patchDescriptor 根本不会改这个字段（#260）。 */
    const effectiveTextureInverted = patternRef && patternRef.inversionBaked ? false : !!brush.textureInverted;
    if (keepRaw && brush._rawPreset && effectiveTextureInverted !== !!brush.textureInverted) paths.add('InvT');
    // 只有拿到真实纹理像素才烘焙：纹理开关 + 缺原图时伪造程序化噪声会直接改变笔刷图案
    // （与第66轮 BRU「空纹理保持关闭、不用噪声兜底」的策略一致）。
    // 烘焙前复制 rgba：bakeTextureIntoRGBA 就地修改，否则会污染 brush.tip.rgba，
    // 同一支笔刷重复导出 ABR 会反复叠加，同一次运行里后续格式也会继承被烘焙的笔尖。
    let hasBakedPatternMask = false;
    if (brush.hasTexture && !usePsTexture && !textureMode && opts.noTextureBake !== true && textureGray(brush)) {
      const original = rgba;
      rgba = new Uint8Array(rgba);
      bakeTextureIntoRGBA(rgba, w, h, brush, brush.textureDepth === undefined ? (brush.grainStrength === undefined ? 0.35 : brush.grainStrength) : brush.textureDepth);
      if (opts.textureMode === 'bake' && opts.fidelity === false && tipImg) {
        // 只取有限样点；未观察到确实变化时，不清理旧图案。
        const step = Math.max(1, Math.ceil(rgba.length / 4096)) * 4;
        for (let i = 3; i < rgba.length; i += step) {
          if (rgba[i] !== original[i]) {
            hasBakedPatternMask = true;
            break;
          }
        }
      }
    }
    const fade = abrTaperFade(brush); // 锥度→渐隐（无压感占用时），报告状态与写出共用同一判定
    const resolvedDual = (brush.dualBrush || brush.dualSubBrush) ? resolveDualInfo(brush) : undefined;
    const nativePose = source.source === 'abr' && brush.poseOn ? source._abrPoseOverrides : undefined;
    return ({
      name: name, w: w, h: h, gray: tipImg ? abr.maskFromRGBA(rgba) : undefined,
      computedMain: computedMain,
      nativeAbrMainInterpolate: source.source === 'abr' && !tipChanged ? source._abrSampledMainInterpolate : undefined,
      nativeAbrDualInterpolate: source.source === 'abr' && !dualTipChanged && !brush.dualSubBrush ? source._abrSampledDualInterpolate : undefined,
      nativeAbrUseBrushSize: source.source === 'abr' ? source._abrUseBrushSize : undefined,
      sizePx: brush.sizePx, spacingPct: brush.spacingPct,
      angle: brush.angle, roundness: brush.roundness,
      flipY: !!opts.abrFlipY,
      brushFlipX: !!brush.flipX,
      brushFlipY: !!brush.flipY,
      flipXJitter: !!brush.flipXJitter,
      flipYJitter: !!brush.flipYJitter,
      pressureSize: pressureSizeOn(brush),
      pressureOpacity: !!brush.pressureOpacity,
      dynamicsControlSize: fade.sizeCtl !== undefined ? fade.sizeCtl : (brush.dynamicsControlSize == null ? (pressureSizeOn(brush) ? 2 : (brush.tiltSizeDyn > 0 ? 3 : 0)) : brush.dynamicsControlSize),
      dynamicsControlOpacity: fade.opacityCtl !== undefined ? fade.opacityCtl : (brush.dynamicsControlOpacity == null ? (brush.pressureOpacity ? 2 : (brush.tiltOpacityDyn > 0 ? 3 : 0)) : brush.dynamicsControlOpacity),
      dynamicsControlAngle: brush.dynamicsControlAngle === undefined ? (brush.tiltAngleDyn > 0 ? 3 : undefined) : brush.dynamicsControlAngle,
      dynamicsControlRoundness: brush.dynamicsControlRoundness === undefined ? (brush.tiltRoundnessDyn > 0 ? 3 : undefined) : brush.dynamicsControlRoundness,
      dynamicsControlScatter: brush.dynamicsControlScatter,
      dynamicsControlCount: brush.dynamicsControlCount,
      dynamicsControlFlow: opts.pressure === false && brush.dynamicsControlFlow === 2 ? 0 : brush.dynamicsControlFlow,
      dynamicsFadeSteps: (fade.sizeSteps !== undefined || fade.opacitySteps !== undefined)
        ? Object.assign({}, brush.dynamicsFadeSteps,
            fade.sizeSteps !== undefined ? { size: fade.sizeSteps } : null,
            fade.opacitySteps !== undefined ? { opacity: fade.opacitySteps } : null)
        : brush.dynamicsFadeSteps,
      smoothingStrength: brush.smoothingStrength,
      nativeAbrToolSmoothing: source.source === 'abr' && brush.smoothingStrength === before.smoothingStrength &&
        (!source._abrToolSmoothing?.onlySwitch ||
          (source.sourceFormat !== 'tpl' && (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true)))
        ? source._abrToolSmoothing : undefined,
      nativeAbrBrushProjection: source.source === 'abr' && source._abrNativeProjection === true,
      nativeAbrSmudgeTool: nativeSmudge,
      nativeAbrSmudgePressure: opts.pressure,
      adobeNativeEraser: !!nativeAdobeEraser,
      nativeAbrEraserTool: nativeAdobeEraser && rawToolState && brush.flowPct === rawToolState.flowPct &&
        brush.opacity === rawToolState.opacity && brush.smoothingStrength === rawToolState.smoothingStrength
        ? source._abrNativeEraser : undefined,
      // Only verified Krita paintbrush erasers to Photoshop ABR. TPL and
      // Udonman intentionally keep the existing generic tool path.
      adobeKritaEraser: source.source === 'krita' && source.paintop === 'paintbrush' && brush.eraser === true &&
        !source.hasTexture && !source.dualOn && !opts._sampleComputedAbrTip,
      nativeAbrTiltScale: source.source === 'abr' && brush.dynamicsControlSize === 3 ? source._abrNativeTiltScale : undefined,
      minRoundnessRatio: brush.minRoundnessRatio,
      opacityJitterPct: brush.opacityJitterPct,
      roundnessJitterPct: brush.roundnessJitterPct,
      tiltJitterPct: brush.tiltJitterPct,
      // ABR has one control source per parameter. Approximate a standalone
      // Procreate tilt amount by its equivalent minimum, never by random jitter.
      minSizeRatio: !pressureSizeOn(brush) && brush.tiltSizeDyn > 0
        ? Math.min(brush.minSizeRatio === undefined ? 1 : brush.minSizeRatio, 1 - Math.min(1, brush.tiltSizeDyn))
        : source.source === 'abr' && Number.isFinite(source._abrSizeFloor) && !before.dynamicsControlSize &&
          brush.minSizeRatio === before.minSizeRatio ? source._abrSizeFloor : brush.minSizeRatio,
      minOpacityRatio: !brush.pressureOpacity && brush.tiltOpacityDyn > 0
        ? Math.min(brush.minOpacityRatio === undefined ? 1 : brush.minOpacityRatio, 1 - Math.min(1, brush.tiltOpacityDyn))
        : source.source === 'abr' && !before.dynamicsControlOpacity && brush.minOpacityRatio === before.minOpacityRatio
          ? (source._abrOpacityFloor === undefined ? 0 : source._abrOpacityFloor) : brush.minOpacityRatio,
      abrMinFlowRatio: brush.abrMinFlowRatio,
      // BRU f21 和 Procreate 在这里都是度；与反向刻度对齐，不推断实绘分布相同。
      angleJitterDeg: brush.source === 'procreate' || brush.source === 'bru'
        ? Math.max(0, Math.min(100, (brush.angleJitterDeg || 0) / 1.8)) : (brush.angleJitterDeg || 0),
      sizeJitterPct: brush.sizeJitterPct || 0,
      flowJitterPct: brush.flowJitterPct || 0,
      countJitterPct: brush.countJitterPct || 0,
      scatterOn: !!brush.scatterOn,
      scatterPct: brush.scatterPct || 0,
      scatterBothAxes: !!brush.scatterBothAxes,
      scatterCount: brush.scatterCount || 1,
      flowPct: brush.flowPct === undefined ? 1 : brush.flowPct,
      opacityPct: brush.opacity === undefined ? 1 : brush.opacity,
      dualUuid: synthesizeDual ? genUuid() : (dualChanged && brush.dualBrush ? brush.dualBrush.uuid : undefined),
      dualGray: synthesizeDual ? (function () {
        let t2 = brush.dualTip;
        if (t2 && !t2.rgba && t2.data) {
          const bpp = t2.bpp || 1;
          const rgba = new Uint8Array(t2.w * t2.h * 4);
          for (let i = 0; i < t2.w * t2.h; i++) {
            const a = bpp >= 3 ? Math.max(t2.data[i * bpp], t2.data[i * bpp + 1], t2.data[i * bpp + 2]) : t2.data[i];
            rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = a;
          }
          t2 = { w: t2.w, h: t2.h, rgba: rgba };
        }
        if (!t2 || !t2.rgba) return null;
        /* 副笔尖也必须遵守「笔尖最大边长」：以前直接写原图（Procreate 常见 2048²），
           一个采样就是 4MB，画世界 Pro 导入会在 BrushSectionParser 抛 NPE（实测）。 */
        let w2 = t2.w, h2 = t2.h, rgba2 = t2.rgba;
        const maxSide2 = Math.max(w2, h2);
        if (maxSide2 > maxTip) {
          const sc2 = maxTip / maxSide2;
          const nw2 = Math.max(1, Math.round(w2 * sc2)), nh2 = Math.max(1, Math.round(h2 * sc2));
          rgba2 = png.resize(rgba2, w2, h2, nw2, nh2);
          w2 = nw2; h2 = nh2;
        }
        dualCap.w = w2; dualCap.h = h2;
        return abr.maskFromRGBA(rgba2);
      })() : undefined,
      dualW: synthesizeDual ? (dualCap.w || (brush.dualTip && brush.dualTip.w)) : undefined,
      dualH: synthesizeDual ? (dualCap.h || (brush.dualTip && brush.dualTip.h)) : undefined,
      dualDiameter: resolvedDual && resolvedDual.diameter ? resolvedDual.diameter : undefined,
      dualBlend: abrDualBlendName(brush),
      adobeDualBlendCodes: source.source !== 'abr' && (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true),
      dualName: (brush.dualBrush && brush.dualBrush.name) || ((brush.name || 'brush') + ' 2'),
      dualInfo: resolvedDual,
      computedDual: computedDual,
      hardness: brush.hardness,
      wetEdgesOn: !!brush.wetEdgesOn,
      // BRU v8 keeps f101 even when the separate f100 switch is off.
      wetEdgesAmount: source.source === 'bru' && source.bruVersion === 8 && source._rawMeta?.length &&
        source._bruWetStrengthField === true && brush.wetEdgesOn === false &&
        (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true) ? undefined : brush.wetEdgesAmount,
      noise: !!brush.noise,
      buildUp: !!brush.buildUp,
      poseOn: !!brush.poseOn,
      poseOverrideAngle: nativePose?.angle,
      poseOverrideTiltX: nativePose?.tiltX,
      poseOverrideTiltY: nativePose?.tiltY,
      poseOverridePressure: nativePose?.pressure,
      poseAngle: brush.poseAngle,
      poseTiltX: brush.poseTiltX,
      poseTiltY: brush.poseTiltY,
      posePressure: brush.posePressure,
      wetnessDynamics: brush.wetnessDynamics,
      mixDynamics: brush.mixDynamics,
      colorDynamicsOn: !!brush.colorDynamicsOn,
      colorJitterFgBg: brush.colorJitterFgBg,
      /* 第262轮：颜色动态控制源/最小值透传（abr.js 写侧 clVr 的 bVTy/Mnm 回填用） */
      dynamicsControlColor: brush.dynamicsControlColor,
      colorMinRatio: brush.colorMinRatio,
      colorPerTip: brush.colorPerTip,
      colorJitterHue: brush.colorJitterHue,
      colorJitterSat: brush.colorJitterSat,
      colorJitterVal: brush.colorJitterVal,
      colorJitterPurity: brush.colorJitterPurity,
      psTexture: usePsTexture,
      patternRef: patternRef,
      hasBakedPatternMask,
      abrTextureCoverage: brush.source === 'abr' ? brush.abrTextureCoverage : undefined,
      nativeAbrTextureMode: brush.source === 'abr' && brush._abrNativeTextureMode === true,
      textureDepth: brush.textureDepth,
      grainDepthMinimum: brush.grainDepthMinimum,
      grainDepthJitter: brush.grainDepthJitter,
      dynamicsControlTextureDepth: brush.dynamicsControlTextureDepth,
      textureScale: brush.textureScale,
      textureBrightness: brush.source === 'bru'
        ? ((brush.textureBrightness === undefined || brush.textureBrightness === 51) ? 0 : Math.round((brush.textureBrightness - 51) * 2))
        : brush.textureBrightness,
      textureContrast: brush.source === 'bru'
        ? ((brush.textureContrast === undefined || brush.textureContrast === 100) ? 0 : Math.round(brush.textureContrast))
        : brush.textureContrast,
      textureBlendMode: (function () {
        if (brush.textureBlendMode) return brush.textureBlendMode;
        if (typeof brush.grainBlendMode === 'number' && isFinite(brush.grainBlendMode)) {
          const pcToPs = { 0: 'Nrml', 1: 'Mltp', 2: 'Drkn', 3: 'CBrn', 4: 'LBrn', 5: 'Lghn', 6: 'ScrN', 7: 'HrdM', 8: 'Ovrl', 9: 'SftL', 10: 'HrdL', 11: 'Dfrn', 12: 'Excl', 13: 'H   ', 14: 'Strt', 15: 'Colr', 16: 'Lmns', 19: 'LnrL', 20: 'VlLt', 21: 'PnLt' };
          return pcToPs[Math.round(brush.grainBlendMode)];
        }
        return undefined;
      })(),
      textureEnabled: !!brush.hasTexture,
      // PatternRef 里的 .pat 已经烘入了“是否需要反转”（inversionBaked），所以只要引用了它，
      // InvT 就必须是 false；否则 PS 会把已反转的图案再反转一次，纹理回到未反转原貌。
      // 以前多了 !willUseRaw 前置，只修了非 raw 重建路径，漏了 raw 源「改了参数→走重建」的兄弟路径（#260）。
      textureInverted: effectiveTextureInverted,
      // 源就是 ABR 时，保留原始描述符/样本字节（部分导出也能保住 PS 原版特性）
      rawPreset: keepRaw ? brush._rawPreset : undefined,
      rawPatchPaths: Array.from(paths), mainTipChanged:tipChanged,
      rawSample: keepRaw && !tipChanged ? brush._rawSample : undefined,
      /* 【第287轮 R270-02】保留原 preset（computedBrush 这类），而源**本来就没有**采样条目时，
         明确告诉写侧「别合成样本」：否则每支 computedBrush 都会被塞进一张 500×500 灰度图（实测整包
         41396B → 258056B），而 desc 里根本没有任何 sampledData 指向它。 */
      noSample: !!(computedMain || (keepRaw && !tipChanged && brush._rawPreset && !brush._rawSample)),
      keepSampleUuids: keepRaw && !dualTipChanged && brush.dualBrush && brush.dualBrush.uuid ? [brush.dualBrush.uuid] : [],
      sampleMap: brush._sampleMap,
      rawDualObjc: keepRaw ? brush._rawDualObjc : undefined,
      rawComputedDualScatter: rawComputedDual && dualChanged && brush.dualOn && sub?.enabled && hasTipPixels(brush.dualTip)
        ? sub : undefined,
      rawDualChanged:dualChanged || dualTipChanged,
      dualOn: !!brush.dualOn,
      rle: opts.abrRle !== false,
      uuid: (opts.abrUuids && opts.abrUuids[i]) || (keepRaw && !tipChanged && brush._rawPreset ? brush.uuid : undefined)
    });
  }

  /* 【第287轮 R287-01】挑出「这批笔刷真正引用到的」纹理图案记录。
   * 以前的做法：合计超过 32MB 就**整块丢弃**（只留一条 console.warn）。实测代价很大 ——
   * `个人用.abr` 503 支改一支尺寸导出时，patt 段 149,558,936B → 196,884B，纹理图案全没了。
   * 而 PS 自己导出的这个源文件本来就是**一个 149MB 的 patt 段**，说明「32MB 上限」是我们自己的
   * 保守猜测，不是格式限制。现在照写：体积大只提示（PS 首次载入会慢），不再丢东西。
   * 只有「一条记录都没精确匹配到、但源里有整块 patt」时才退回保留源块（否则 Txtr 引用会悬空）。
   */
  const ABR_PATT_NOTICE_BYTES = 32 * 1024 * 1024;
  function selectAbrPatterns(brushList, opts, items) {
    const out = { records: null, block: null, warning: null, bytes: 0 };
    if (opts && (opts.preserveRaw === false || opts.noTextureBake === true)) return out;
    // 明确选烘焙、关闭还原且每支活动纹理都确实写进采样图时，源 patt 没有仍在使用的引用。
    // 原生 TPL 可能还有不可见的工具块引用；零深度、缺图或无采样的笔保守留原资源。
    if (opts?.textureMode === 'bake' && opts.fidelity === false && items && items.length === brushList.length &&
        items.some(it => it.hasBakedPatternMask) &&
        items.every((it, i) => !it.psTexture && !it.patternRef && !it.rawPreset &&
          !brushList[i]._tplOptions && (!brushList[i].hasTexture || it.hasBakedPatternMask))) return out;
    const seen = Object.create(null);
    const picked = [];
    for (const b of (brushList || [])) {
      const rec = b && b._patternRecord;
      if (!rec || !rec.data) continue;
      const key = (rec.id || '') + '|' + (rec.name || '');
      if (seen[key]) continue;
      seen[key] = 1;
      picked.push(rec);
    }
    if (picked.length) {
      let total = 0;
      for (const r of picked) total += r.data.length;
      out.records = picked;
      out.bytes = total;
      if (total > ABR_PATT_NOTICE_BYTES) {
        out.warning = '引用的纹理图案合计 ' + Math.round(total / 1048576) + 'MB，已随包写出（原来会整块跳过；体积大时 PS 首次载入会慢一些）';
      }
      return out;
    }
    const withPatt = (brushList || []).find(function (b) { return b && b._pattBlock && b._pattBlock.length; });
    if (withPatt) {
      out.block = withPatt._pattBlock;
      out.bytes = withPatt._pattBlock.length;
      if (out.bytes > ABR_PATT_NOTICE_BYTES) {
        out.warning = '源文件的纹理图案块 ' + Math.round(out.bytes / 1048576) + 'MB，已原样随包写出（原来超过 32MB 会被丢掉）';
      }
    }
    return out;
  }

  // Empty groups and repeated native names have information that brush paths
  // alone can't express. Replay the verified table only for a complete,
  // contiguous, un-reordered BRU source with unchanged group paths.
  function replayBruGroupsForAbr(brushList, start, plan, prefix) {
    const first = brushList[start], layout = first && first.source === 'bru' && first._bruLayout;
    if (!layout || first._bruLayoutIndex !== 0 || !(layout.count > 0) ||
        start + layout.count > brushList.length || (!plan && layout.count !== brushList.length) ||
        !Array.isArray(layout.groups) || layout.signature !== JSON.stringify(layout.groups)) return null;
    const parents = new Set();
    const needsReplay = layout.groups.some(group => {
      if (parents.has(group.name) || group.sections.every(s => !s.brushes.length)) return true;
      parents.add(group.name);
      const children = new Set();
      return group.sections.some(section => {
        if (section.name === null) return false; // several loose sections still have the same parent
        if (!section.brushes.length || children.has(section.name)) return true;
        children.add(section.name);
        return false;
      });
    });
    if (!needsReplay) return null;
    const runs = [];
    let index = start;
    for (const parent of layout.groups) {
      if (runs.length) runs.push({ groupPath: prefix, count: 0 });
      const parentPath = prefix.concat(parent.name);
      if (parentPath.length > 64) return null;
      runs.push({ groupPath: parentPath, count: 0 });
      for (const section of parent.sections) {
        const path = section.name === null ? [parent.name] : [parent.name, section.name];
        const groupPath = prefix.concat(path);
        if (groupPath.length > 64) return null;
        for (const member of section.brushes) {
          const i = index++, b = brushList[i];
          if (member !== i - start || !b || b._bruLayout !== layout || b._bruLayoutIndex !== member ||
              b.source !== 'bru' || b.group !== path[path.length - 1]) return null;
          const current = brushGroupPath(b);
          if (current.length !== path.length || path.some((v,j) => v !== current[j])) return null;
          if (plan && (plan[i].id !== plan[start].id || plan[i].prefix.length !== prefix.length ||
              prefix.some((v,j) => v !== plan[i].prefix[j]))) return null;
        }
        // Move back to the parent between sections. Two native siblings can
        // have the same name; keeping that move prevents the ABR merging them.
        if (section.name !== null) runs.push({ groupPath: parentPath, count: 0 });
        if (section.name !== null || section.brushes.length)
          runs.push({ groupPath, count: section.brushes.length });
      }
    }
    return index === start + layout.count ? runs : null;
  }

  function abrPackGroups(brushList, plan) {
    const runs = [];
    for (let start = 0; start < brushList.length;) {
      const first = brushList[start], pack = first && first._rawAbrPack;
      const prefix = plan ? plan[start].prefix : [];
      // Two sets may share the same native name. At source boundaries keep
      // only the common physical ancestors; never merge their native leaves.
      if (plan && start && plan[start].id !== plan[start - 1].id) {
        const prev = plan[start - 1].prefix;
        let n = 0;
        while (n < prev.length && n < prefix.length && prev[n] === prefix[n]) n++;
        runs.push({ groupPath: prefix.slice(0, n), count: 0 });
      }
      // Replay only an intact original set, even when embedded in a larger
      // export. Its zero-count transitions encode empty and same-name groups.
      if (pack && pack.groupRuns && first._rawAbrIndex === 0 && pack.count > 0 &&
          (plan ? start + pack.count <= brushList.length : pack.count === brushList.length)) {
        let index = start;
        const intact = pack.groupRuns.every(run => {
          if (!run.count) return true;
          const i = index++, brush = brushList[i], path = run.groupPath;
          if (!brush || brush._rawAbrPack !== pack || brush._rawAbrIndex !== i - start ||
              brush.group !== path[path.length - 1]) return false;
          if (plan && (plan[i].id !== plan[start].id || plan[i].prefix.length !== prefix.length ||
              prefix.some((v,j) => v !== plan[i].prefix[j]))) return false;
          const current = brush.groupPath === undefined ? [] : brush.groupPath;
          return Array.isArray(current) && current.length === path.length && path.every((v,j) => v === current[j]);
        });
        if (intact && index === start + pack.count) {
          if (!plan) return pack.groupRuns;
          for (const run of pack.groupRuns) runs.push({ groupPath: prefix.concat(run.groupPath), count: run.count });
          start = index;
          continue;
        }
      }
      const bruRuns = replayBruGroupsForAbr(brushList, start, plan, prefix);
      if (bruRuns) {
        for (const run of bruRuns) runs.push(run);
        start += first._bruLayout.count;
        continue;
      }
      runs.push({ groupPath: prefix.concat(brushGroupPath(first)), count: 1 });
      start++;
    }
    return runs.some(run => run.groupPath.length) ? runs : null;
  }

  function abrMaxGroupDepth(brushList) {
    const runs = abrPackGroups(brushList);
    return runs ? runs.reduce((max, r) => Math.max(max, r.groupPath.length), 0) : 0;
  }

  /* 【第285轮】条目就绪后的收尾：分组、图案块、写容器（原 makeAbrPack 后半段原样搬移） */
  function abrPackFinalize(items, brushList, opts, plan) {
    if (!items.length) throw new Error('没有可写入 ABR 的笔刷');
    const pat = selectAbrPatterns(brushList, opts, items);
    const bytes = abr.writeAbrV6(items, { groups: abrPackGroups(brushList, plan), patternBlock: pat.block, patternRecords: pat.records, allowSubOneSpacing: !!opts.allowSubOneSpacing });
    if (pat.warning && !opts._patternWarned) { opts._patternWarned = true; console.warn(pat.warning); }
    return { bytes: bytes, count: items.length, meta: items, patternWarning: pat.warning || null, patternBytes: pat.bytes || 0 };
  }

  function makeAbrPack(brushList, opts) {
    opts = opts || {};
    const plan = abrDirectoryPlan(brushList, opts);
    const pass = abrPackPassthrough(brushList, opts, plan);
    if (pass) return pass;
    // 重名会让 Photoshop 导入时去重/合并，导致预设与采样错位（画出来变成别的笔刷），
    // 这里统一给重名加序号
    const names = uniqueNames(brushList);
    const items = [];
    brushList.forEach(function (source, i) { items.push(abrPackItem(source, i, names, opts)); });
    return abrPackFinalize(items, brushList, opts, plan);
  }

  async function abrPackFinalizeAsync(items, brushList, opts, hooks, plan) {
    const pat = selectAbrPatterns(brushList, opts, items);
    const bytes = await abr.writeAbrV6Async(items,
      { groups: abrPackGroups(brushList, plan), patternBlock: pat.block, patternRecords: pat.records, allowSubOneSpacing: !!opts.allowSubOneSpacing },
      { shouldAbort: hooks && hooks.shouldAbort, yieldTick: yieldTick });
    if (pat.warning && !opts._patternWarned) { opts._patternWarned = true; console.warn(pat.warning); }
    return { bytes: bytes, count: items.length, meta: items, patternWarning: pat.warning || null, patternBytes: pat.bytes || 0 };
  }

  /* 【第285轮 / 第304轮】可取消的 ABR 整包：逐支 await 且写容器阶段也走 writeAbrV6Async
     （在 samp 编码、desc 编码与最终合包各阶段定期让出线程并检查 shouldAbort），输出与同步版逐字节一致。 */
  async function makeAbrPackAsync(brushList, opts, hooks) {
    opts = opts || {};
    hooks = hooks || {};
    const plan = abrDirectoryPlan(brushList, opts);
    const pass = abrPackPassthrough(brushList, opts, plan);
    if (pass) {
      if (hooks.onBrush) hooks.onBrush(brushList.length - 1, brushList.length, null);
      return pass;
    }
    const names = uniqueNames(brushList);
    const items = [];
    const total = brushList.length;
    for (let i = 0; i < total; i++) {
      if (hooks.shouldAbort && hooks.shouldAbort()) {
        const err = new Error('已取消');
        err.code = 'ABORTED';
        throw err;
      }
      /* 与 makeBruPackAsync 同一约定：onBrush(i, total, name) 0 基索引，帧间 await yieldTick 让出线程 */
      await yieldTick();
      items.push(abrPackItem(brushList[i], i, names, opts));
      if (hooks.onBrush) hooks.onBrush(i, total, names[i]);
    }
    return await abrPackFinalizeAsync(items, brushList, opts, hooks, plan);
  }

  /** Supported import route documented by Udonman/CELSYS: ABR, not renamed SUT. */
  function makeTplPack(brushList, opts) {
    opts=opts||{};
    const textured=opts.noTextureBake===true?[]:brushList.filter(b=>b.hasTexture&&textureGray(b));
    const pattern=opts.textureMode!=='bake'&&textured.length?makePatternFile(textured,{}):null;
    const settings=Object.assign({},opts,{textureMode:opts.textureMode==='bake'?'bake':'pattern',patternRefs:pattern?pattern.refs:undefined,patternRef:undefined,_sampleComputedAbrTip:true,_adobeToolPreset:true});
    const made=makeAbrPack(brushList,settings);
    return {bytes:tpl.fromAbr(made.bytes,brushList,pattern&&pattern.bytes,brushList.map(verifiedAdobeEraser)),count:made.count,
      warnings:['TPL 请从 Photoshop「工具预设」面板载入；跨软件的混色、擦除等工具行为需要在 PS 实际核对']};
  }

  /** Supported import route documented by Udonman/CELSYS: ABR, not renamed SUT. */
  function makeUdongmanPack(brushList, opts) {
    opts = opts || {};
    const made = makeAbrPack(brushList, Object.assign({}, opts, { allowSubOneSpacing: opts.allowSubOneSpacing !== false, _sampleComputedAbrTip:true }));
    made.format = 'abr';
    made.target = 'udongman';
    made.importGuide = [
      '优动漫 PAINT / CLIP STUDIO PAINT：ABR 兼容导入',
      '优动漫 PAINT 1.10.5 及以上：在子工具面板菜单选择「载入子工具」，导入本包 .abr。',
      '不要在画布打开 ABR；导入后选择新笔刷，检查尺寸、间距、双笔和纹理，再对照原笔刷试画。',
      '这是 ABR 兼容格式，不是原生 SUT；不同引擎的动态、混色、双笔和纹理效果可能不同。',
      '需要原生 .sut（单色主笔尖/纹理素材）时请改用「优动漫 CSP 原生 .sut（实验）」目标，并核对其动态与混合限制。',
      '官方说明：https://www.udongman.cn/resource/details/doc/25050',
      'CSP：https://help.clip-studio.com/en-us/manual_en/150_tools/Importing_tools.htm'
    ].join('\n');
    // 前置本目标特有的提醒，但保留 makeAbrPack 自己的警告（纹理烘焙/间距钳位等）
    made.warnings = ['优动漫/CSP通过ABR兼容导入；动态/混色/双笔/纹理效果需在目标软件核对'].concat(made.warnings || []);
    return made;
  }

  /* 通用笔刷模型 → CSP Variant 列值（仅标量；模板缺列由 sutWrite 覆写时报错前过滤）。 */
  /* Effector blob: 48 B neutral (off) or 92 B with a linear pressure curve (on), copied
     from the structure of real CSP exports (三角 ok.sut BrushSizeEffector). */
  /* 【第423轮（作者：Lead）】Effector 里的**曲线**才是 CSP 真正读的那条。
     实测依据（`_probe/r423-csp-effector/scan_records.py`）：
       · 老格式 v126（`A_我们写出.sut` / `Astereacae.sut`）：曲线在 `Manager.PressureGraph`（124 B，7 点），
         `BrushSizeEffector` 只有 40 B 头、没有曲线记录。
       · 新格式 v142（`_dl/sample.sut`，187 列）：`Manager.PressureGraph` 是 **NULL**，
         `BrushSizeEffector` 180 B 里含 `[12][3][16]` = 3 点 `(0,0)(0.0044,1)(1,1)` —— 笔压曲线在这里。
       · v145（`C_CSP原生再导出.sut`，192 列）：Effector 48 B 纯头，没有曲线记录（该笔刷曲线是直线，CSP 省略）。
     写侧以前恒发 `[12][2][16] + (0,0)(1,1)` 的直线，所以 CSP 界面「笔压设置」里画出来就是一条对角直线
     （用户 2026-11-30 截图实测），我们写进 `Manager.PressureGraph` 的点根本没被 1.5 采用。
     `curve` 走 `csp.encodePressureGraph()`（同一种 `12 + n×16` 编码），传 null 就退回原来的 2 点直线。 */
  function sutEffectorBlob(on, minRatio, curve) {
    /* 【第425轮（作者：Lead）】头里的第 9 个 int32 是**第一条曲线记录的字节长度**。
       实测对照（`_probe/r424-csp-uuid/dump_effector_hex.py`）：
         · CSP 原生 `_dl/sample.sut`：头 `[44,240,144,10,100,0,0,0,60,76,500]`，
           记录1 = 12+3×16 = **60**、记录2 = 12+4×16 = **76** —— 两个数正好对上。
         · 我们原来恒定写 44：2 点记录（12+2×16=44）恰好正确 → PLAIN 能导入；
           5 点记录是 92 B，头里还写 44 → CSP 按 44 字节读一条 92 字节记录 → **判文件坏、静默不收**。
       所以这里必须按实际曲线长度写 head[8]。 */
    let curveBytes = null;
    if (on) {
      if (curve && typeof csp.encodePressureGraph === 'function') curveBytes = csp.encodePressureGraph(curve);
      if (!curveBytes) {
        const fallback = [12, 2, 16, 0, 0, 0, 0, 1072693248, 0, 1072693248, 0];
        curveBytes = new Uint8Array(fallback.length * 4);
        const dvf = new DataView(curveBytes.buffer);
        fallback.forEach(function (w, i) { dvf.setUint32(i * 4, w, false); });
      }
    }
    const head = on
      ? [48, 240, 16, Math.round(Math.max(0, Math.min(1, minRatio)) * 100), 100, 0, 0, 0, curveBytes.length, 0, 500, 0]
      : [48, 240, 0, 0, 100, 0, 0, 0, 0, 0, 500, 0];
    const headBytes = new Uint8Array(head.length * 4);
    const dvh = new DataView(headBytes.buffer);
    head.forEach(function (w, i) { dvh.setUint32(i * 4, w, false); });
    if (!on) return headBytes;
    const out = new Uint8Array(headBytes.length + curveBytes.length);
    out.set(headBytes, 0);
    out.set(curveBytes, headBytes.length);
    return out;
  }

  /* 取某条传感器的曲线点（Effector 用）：Procreate 曲线 → Krita 曲线 → pressureCurve。
     与 sutManagerParams 同源，但按传感器分开取，不再一律用 Size。 */
  function sutSensorCurve(brush, kind) {
    if (!brush) return null;
    const pc = brush.procreatePressureCurves;
    const key = kind === 'Opacity' ? 'dynamicsPressureOpacityCurve' : 'dynamicsPressureSizeCurve';
    if (pc && pc[key] && pc[key].length >= 2) return pc[key];
    if (brush.kritaCurves && brush.kritaCurves[kind] && brush.kritaCurves[kind].length >= 2) return brush.kritaCurves[kind];
    if (kind === 'Size' && Array.isArray(brush.pressureCurve) && brush.pressureCurve.length >= 2) return brush.pressureCurve;
    return null;
  }

  /* 【第428轮（作者：Lead）】CSP 1.5 不读 `Manager.PressureGraph` —— 这一列**停写**。
     界面层依据（用户 2026-11-30 两份截图，两份文件只差这一个字段）：
       · `R427_PGKEEP.sut`：Effector 5 点锯齿 + `Manager.PressureGraph` 92 B
       · `R427_PGNULL.sut`：同一份，只把 `PressureGraph` 置 NULL
       「工具高级选项 → 笔刷尺寸 → 控制源设置 → 笔压设置」两份画出**完全相同**的锯齿折线
       ⇒ 曲线显示只由 `BrushSizeEffector` 决定，那 92 B 是无用数据。
     结构侧独立依据（`_probe/r427-effector-inventory/report.md`）：187 列 `_dl/sample.sut`、
     189 列 `SanJiaoOk.sut`、192 列 `证据_第137轮/A_、C_CSP原生再导出.sut` 的
     `Manager.PressureGraph` **全是 NULL**（`PressureGraphInitialized` 都是 2）；
     只有老 v126 结构才把曲线放在这里。
     函数与 `managerParams` 管线保留（`sutWrite` / `cspMaterial` 仍在用），返回 undefined = 不覆写，
     `sutWrite` 会用模板原值（模板这一列本来就是 NULL）。曲线本体继续走
     `sutEffectorBlob` + `sutSensorCurve`（第423轮）。 */
  function sutManagerParams(brush) {
    void brush;
    return undefined;
  }

  function variantParamsForSut(brush) {
    const clamp = function (v, a, b) { return v < a ? a : (v > b ? b : v); };
    const num = function (v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; };
    const p = {};
    // Variant stores both diameters and intervals as REAL, including manual dual settings.
    p.BrushSize = clamp(num(brush.sizePx, 80), 1, 4000);
    p.BrushSizeUnit = 0;
    p.BrushInterval = clamp(num(brush.spacingPct, 10), 0.1, 1000);
    // 模板 G笔 的原始间距是「自动」（BrushAutoIntervalType=2），此时 CSP 忽略 BrushInterval；
    // 必须切成 0（手动）我们写的间距才生效。
    p.BrushAutoIntervalType = 0;
    p.Opacity = Math.round(clamp(num(brush.opacity, 1), 0, 1) * 100);
    p.BrushFlow = Math.round(clamp(num(brush.flowPct, 1), 0, 1) * 100);
    p.BrushHardness = Math.round(clamp(num(brush.hardness, 1), 0, 1) * 100);
    p.BrushThickness = clamp(Math.round(num(brush.roundness, 100)), 1, 100);
    // CSP native SUT rotation runs opposite to the common/ABR angle.
    let ang = (360 - num(brush.angle, 0)) % 360;
    if (ang < 0) ang += 360;
    p.BrushRotation = ang;
    // Pressure dynamics: every native Variant carries Size/Opacity Effector blobs;
    // header u32[2] bit 0x10 = pressure on, u32[3] = minimum percent (samples: 三角 ok.sut).
    p.BrushSizeEffector = sutEffectorBlob(!!brush.pressureSize, num(brush.minSizeRatio, 0.2), sutSensorCurve(brush, 'Size'));
    p.BrushOpacityEffector = sutEffectorBlob(!!brush.pressureOpacity, num(brush.minOpacityRatio, 0.3), sutSensorCurve(brush, 'Opacity'));
    // Taper: BrushUseIn / BrushUseOut toggle fade-in / fade-out (lengths in px-like units).
    {
      const explicitEnds = brush.taperStartLength !== undefined || brush.taperEndLength !== undefined;
      p.BrushUseIn = brush.taperOn && (!explicitEnds || num(brush.taperStartLength, 0) > 0) ? 1 : 0;
      p.BrushUseOut = brush.taperOn && (!explicitEnds || num(brush.taperEndLength, 0) > 0) ? 1 : 0;
      if (brush.taperStartLength !== undefined) p.BrushInLength = clamp(Math.round(num(brush.taperStartLength, 0) * 10) / 10, 0, 1000);
      if (brush.taperEndLength !== undefined) p.BrushOutLength = clamp(Math.round(num(brush.taperEndLength, 0) * 10) / 10, 0, 1000);
    }
    if (brush.colorDynamicsOn) {
      const hJ = clamp(Math.round(num(brush.colorJitterHue, 0) * 360), 0, 360);
      const sJ = clamp(Math.round(num(brush.colorJitterSat, 0) * 100), 0, 100);
      const vJ = clamp(Math.round(num(brush.colorJitterVal, 0) * 100), 0, 100);
      if (hJ > 0 || sJ > 0 || vJ > 0) {
        p.BrushChangePatternColor = 1;
        p.BrushHueChange = hJ;
        p.BrushSaturationChange = sJ;
        p.BrushValueChange = vJ;
      } else {
        p.BrushChangePatternColor = 0;
      }
    } else if (brush.colorDynamicsOn === false) {
      p.BrushChangePatternColor = 0;
    }
    if (brush.wetEdgesOn && num(brush.wetEdgesAmount, 0) > 0.001) {
      p.BrushUseWaterEdge = 1;
      p.BrushWaterEdgeAlphaPower = clamp(Math.round(num(brush.wetEdgesAmount, 0) * 100), 1, 100);
    } else if (brush.wetEdgesOn === false) {
      p.BrushUseWaterEdge = 0;
    }
    if (num(brush.smoothingStrength, 0) > 0.001) {
      p.BrushUseRevision = 1;
      p.BrushRevision = clamp(Math.round(num(brush.smoothingStrength, 0) * 100), 1, 100);
    } else if (brush.smoothingStrength !== undefined) {
      p.BrushUseRevision = 0;
      p.BrushRevision = 0;
    }
    {
      const rot = brush.grainRotationFollow ? NaN : num(brush.textureRotation, NaN);
      if (isFinite(rot)) {
        const deg = ((rot * 180 / Math.PI) % 360 + 360) % 360;
        p.TextureRotate = Math.round(deg * 10) / 10;
      }
    }
    if (brush.scatterOn && num(brush.scatterCount, 1) > 1) {
      p.BrushUseSpray = 1;
      p.BrushSprayDensity = clamp(Math.round(num(brush.scatterCount, 1)), 1, 16);
      const sprayPct = clamp(num(brush.scatterPct, 0), 0, 1000);
      if (sprayPct > 0) p.BrushSpraySize = clamp(Math.round(p.BrushSize * sprayPct / 100 * 10) / 10, 0.1, 4000);
    } else if (brush.scatterOn === false) {
      p.BrushUseSpray = 0;
    }
    /* 双笔刷（副笔）：参考样本 sample_ceshi2.sut（UseDualBrush=1 / DualSize=30 / DualFlow=31 /
       DualHardness=80 / DualInterval=100 / DualSizeUnit=0），单位与主笔一致（0=px）。
       重建时副笔笔尖用 CSP 内置（DualUsePatternImage=0）；任意素材图块写入尚未接入。 */
    const dual = brush.dualOn && (brush.dualBrush || brush.dualTip || brush.dualSubBrush);
    if (dual) {
      const info = resolveDualInfo(brush);
      const sub = brush.dualSubBrush || {};
      const mainPx = p.BrushSize;
      let subPx = num(info.diameter, 0);
      if (!subPx && num(info.ratio, 0) > 0) subPx = mainPx * num(info.ratio, 1);
      if (!subPx && num(sub.sizePx, 0) > 0) subPx = sub.sizePx;
      p.UseDualBrush = 1;
      p.DualSizeUnit = 0;
      p.DualSize = clamp(subPx || Math.max(1, mainPx * 0.5), 1, 4000);
      p.DualFlow = Math.round(clamp(num(info.opacity, num(sub.opacity, num(info.flowPct, num(info.flow, 1)))), 0, 1) * 100);
      p.DualHardness = Math.round(clamp(num(info.hardness, num(sub.hardness, 1)), 0, 1) * 100);
      p.DualInterval = clamp(num(info.spacing, num(brush.spacingPct, 10)), 0.1, 1000);
      p.DualAutoIntervalType = 0; // 与主笔一致：手动间距，否则 CSP 忽略 DualInterval
      p.DualThickness = clamp(Math.round(num(info.roundness, 100)), 1, 100);
      let dAng = (360 - num(info.angle, num(brush.angle, 0))) % 360;
      if (dAng < 0) dAng += 360;
      p.DualRotation = dAng;
      p.DualUsePatternImage = 0;
      p.DualAdjustFlowByInterval = 0;
      // BRU stores the secondary switch independently of its dormant spray values.
      // Preserve an explicit parent edit; use a child edit if the parent is unchanged.
      const bruScatter = brush.source === 'bru' && sub.source === 'bru' ? sub._rawState : null;
      const nativeBruScatter = typeof bruScatter?.scatterOn === 'boolean' && typeof info.useScatter === 'boolean';
      const nativeCspScatter = (brush.source === 'csp' || brush.source === 'mtd') && brush._rawSutGroup &&
        typeof brush._cspDualSprayOn === 'boolean' && typeof info.useScatter === 'boolean';
      const nativeSpraySwitch = nativeBruScatter || nativeCspScatter;
      const originalSwitch = nativeBruScatter ? bruScatter.scatterOn : brush._cspDualSprayOn;
      const editedSubSwitch = nativeSpraySwitch && info.useScatter === originalSwitch &&
        typeof sub.scatterOn === 'boolean' && sub.scatterOn !== originalSwitch;
      const editedSubCount = nativeBruScatter && Number.isFinite(bruScatter.scatterCount) &&
        info.count === bruScatter.scatterCount && Number.isFinite(sub.scatterCount) &&
        sub.scatterCount !== bruScatter.scatterCount;
      const dualCnt = clamp(Math.round(num(editedSubCount ? sub.scatterCount : info.count,
        num(info.scatterCount, num(sub.scatterCount, 1)))), 1, 16);
      const dualScPct = num(info.scatterPct, num(sub.scatterPct, 0));
      const dualSprayOn = nativeSpraySwitch ? (editedSubSwitch ? sub.scatterOn : info.useScatter)
        : !!(info.useScatter || sub.scatterOn || dualCnt > 1 || dualScPct > 0);
      p.DualUseSpray = dualSprayOn ? 1 : 0;
      if (dualSprayOn || (nativeBruScatter && sub._bruScatterCountField === true)) p.DualSprayDensity = dualCnt;
      // 合成模式：有源值就透传，否则显式写 0（通常），不要沿用模板的 1——
      // 实测模板默认 1 时画出来只剩副笔/很细，0 才是主副笔正常叠加。
      p.DualBrushCompositeMode = (brush.dualCompositeMode !== undefined && isFinite(brush.dualCompositeMode))
        ? clamp(Math.round(brush.dualCompositeMode), 0, 30)
        : (ir && ir.DUAL_BLEND ? ir.DUAL_BLEND.toCspCode(brush.dualBlendMode, brush.source) : 0);
    } else {
      p.UseDualBrush = 0;
    }
    return p;
  }

  /** 优动漫 / CSP 原生 .sut 输出：以内嵌「G笔 2」（CSP 5.1.5 自己导出的新版结构）为模板做参数级覆写。
      真实写入：尺寸/间距(手动)/不透明度/流量/硬度/厚扁/旋转 + 笔刷名 + 双笔刷副笔参数（内置圆头副笔尖）。
      已知限制（写入 warnings 与随包说明）：
      · 有图主笔尖/纹理写入原分辨率单色素材；无笔尖图时用 CSP 内置圆形；
      · 副笔素材、彩色素材与复杂纹理混合尚未映射；
      · 压感动态（Effector 曲线 blob）暂未写入，模板里保留中性默认值。 */
  /** 在原生 SUT 上原位改写参数（保留 material.layer 笔尖/纹理、Effector 动态、素材引用）。 */
  function patchNativeSut(nat, opts, name, droppedCols) {
    const bytes = nat.group.bytes;
    const vt = sutVariantTable(bytes);
    if (!vt || !vt.rows.length) throw new Error('原 SUT 没有 Variant 表');
    const originals = csp.parseSut(bytes, nat.group.name, nat.group).brushes;
    const overrides = [];
    function sameVariant(a, b) {
      return vt.columns.every(function (key) {
        if (key === 'VariantID') return true;
        const x = a[key], y = b[key];
        if (x instanceof Uint8Array && y instanceof Uint8Array) {
          return x.length === y.length && x.every(function (v, i) { return v === y[i]; });
        }
        return x === y;
      });
    }
    nat.members.forEach(function (m) {
      const original = originals.find(b => b._rawSutVariantId === m.brush._rawSutVariantId &&
        b._rawSutNodeIndex === m.brush._rawSutNodeIndex);
      const row = vt.rows.filter(function (r) { return r.VariantID === m.brush._rawSutVariantId; })[0];
      if (!original || !row) throw new Error('找不到变体在原文件中的 Variant 行');
      const before = variantParamsForSut(original);
      const after = variantParamsForSut(withExportSettings(m.brush, opts));
      const changes = {};
      // Comparing the normalized projections identifies intentional edits.
      // Never round-trip untouched values: native units, subpixel precision,
      // automatic spacing and secondary compensation are not generic defaults.
      Object.keys(after).forEach(function (key) {
        const a = after[key], b = before[key];
        const same = (a instanceof Uint8Array && b instanceof Uint8Array)
          ? (a.length === b.length && a.every(function (v, i) { return v === b[i]; })) : a === b;
        if (!same) changes[key] = a;
      });
      // The calibrated native Flow record only enables pressure. Turning
      // it off in-place keeps the original curve dormant, not discarded.
      if ((opts.pressure === false || m.brush.pressureFlow === false) &&
          original._cspStroke?.flowEffector && row.BrushFlowEffector instanceof Uint8Array) {
        const disabled = new Uint8Array(row.BrushFlowEffector);
        new DataView(disabled.buffer).setUint32(8, 0, false);
        changes.BrushFlowEffector = disabled;
      }
      // Texture pressure belongs to the live, original paper material,
      // not primary ink Flow. An off setting keeps its curve dormant.
      if ((opts.pressure === false || opts.noTextureBake === true) &&
          original._cspNativeTexture?.densityEffector && row.TextureDensityEffector instanceof Uint8Array) {
        const disabled = new Uint8Array(row.TextureDensityEffector);
        new DataView(disabled.buffer).setUint32(8, 0, false);
        changes.TextureDensityEffector = disabled;
      }
      // Minimum changes do not replace the original curve or other controls.
      ['BrushSizeEffector', 'BrushOpacityEffector'].forEach(function (key) {
        const native = row[key], changed = changes[key];
        if (!(native instanceof Uint8Array) || native.length < 16 || !(changed instanceof Uint8Array)) return;
        const src = new DataView(native.buffer, native.byteOffset, native.byteLength);
        const next = new DataView(changed.buffer, changed.byteOffset, changed.byteLength);
        if ((src.getUint32(8, false) & 16) !== (next.getUint32(8, false) & 16)) return;
        const patched = new Uint8Array(native);
        new DataView(patched.buffer).setUint32(12, next.getUint32(12, false), false);
        changes[key] = patched;
      });
      if (changes.BrushSize !== undefined) changes.BrushSizeUnit = after.BrushSizeUnit;
      if (changes.DualSize !== undefined) changes.DualSizeUnit = after.DualSizeUnit;
      // 指定的间距等于自动档的休眠值时，主笔与启用的副笔也要切到手动。
      if (Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0) {
        changes.BrushInterval = after.BrushInterval;
        if (after.UseDualBrush === 1) {
          if (row.DualInterval !== after.DualInterval) changes.DualInterval = after.DualInterval;
          if (row.DualAutoIntervalType != null && row.DualAutoIntervalType !== after.DualAutoIntervalType)
            changes.DualAutoIntervalType = after.DualAutoIntervalType;
        }
      }
      if (changes.BrushInterval !== undefined) changes.BrushAutoIntervalType = after.BrushAutoIntervalType;
      if (changes.DualInterval !== undefined) changes.DualAutoIntervalType = after.DualAutoIntervalType;
      // Explicitly disabling texture clears its active native references,
      // even if its image was encrypted or the secondary is currently off.
      // Preserve the reset rows, all other references, and the material data.
      if (opts.noTextureBake === true) {
        for (const key of ['TextureImage', 'DualTextureImage']) {
          if (row[key] != null) changes[key] = null;
        }
      }
      const params = filterSutParams(changes, vt.columns, droppedCols);
      // True linked Nodes keep their reset settings intact, even if they were
      // identical to the original active settings. Legacy Variant fallback
      // retains its existing behavior for the files without readable links.
      const linked = original._rawSutNodeIndex !== undefined;
      if (linked && Object.keys(params).length &&
          originals.filter(b => b._rawSutVariantId === original._rawSutVariantId).length > 1)
        throw new Error('多个 CSP 子工具共用当前参数，不能安全地只改当前笔刷');
      let last;
      vt.rows.forEach(function (candidate, index) {
        if (candidate === row || (!linked && sameVariant(row, candidate))) {
          last = { params: params, variantIndex: index };
          overrides.push(last);
        }
      });
      if (last && m.brush.name !== original.name && (linked || nat.group.count === 1)) {
        last.nodeName = m.brush.name;
        if (linked) last.nodeIndex = original._rawSutNodeIndex;
      }
    });
    if (!overrides.length) throw new Error('没有可写入的参数');
    if (opts.noTextureBake === true && overrides.every(o => o.nodeName === undefined && !Object.keys(o.params).length))
      return bytes;
    return sutWrite.buildSut(bytes, overrides);
  }

  function sutPatchGroup(brush, list, opts) {
    if (brush.flipX || brush.flipY || opts.forceRebuild || opts.fidelity === false ||
        /^(on|off)$/.test(String(opts.pressureMode || ''))) return null;
    return nativeSutMembers(brush, list);
  }

  function sutRibbonLoss(brush, list, opts, rebuilding) {
    // 预检按原位资格判断；真写入若退回重建，则以最终素材路径为准。
    if (!rebuilding && sutPatchGroup(brush, list, opts || {})) return { mainLost: false, subLost: false };
    const tip = brush.tip;
    const spray = brush.scatterOn && Number.isFinite(brush.scatterCount) && brush.scatterCount > 1;
    return {
      mainLost: !!(brush.cspRibbon && (spray || !tip || !(tip.rgba || tip.data))),
      subLost: !!(brush.cspDualRibbon && brush.dualOn)
    };
  }

  function procreateSutTipDirection(layer) {
    if (!layer || layer.source !== 'procreate') return null;
    const b = angleControlAliases(layer), p = b._params, before = b._rawNormalized;
    const follows = b.bruRotationMode === 1 || (b.bruRotationMode === undefined && b.dynamicsControlAngle === 6);
    // Raw partial/reverse rotation is visibly different from full line follow.
    // A user who changed the direction aliases is not still requesting it.
    if (!follows) {
      const edited = before && (b.bruRotationMode !== before.bruRotationMode ||
        b.dynamicsControlAngle !== before.dynamicsControlAngle);
      return !edited && p && !p.shapeAzimuth && Number.isFinite(p.shapeRotation) &&
        Math.abs(p.shapeRotation) > 1e-6 && Math.abs(p.shapeRotation - 1) > 1e-6 ? 'other' : null;
    }
    if ((b.dynamicsControlAngle !== undefined && b.dynamicsControlAngle !== 6) ||
        (p && (p.shapeAzimuth || p.shapeRandomise || p.shapeRoll || p.shapeRollMode)) ||
        b.angleJitterDeg > 0 || b.procreateRotationScatterPct > 0) return 'other';
    return 'line';
  }

  function rebuiltSutParams(brush, opts, loss, textureWritable) {
    const params = variantParamsForSut(brush);
    const staticGbr = brush.source === 'gimp' && brush._rawKind === 'gbr' && brush._rawFile?.length;
    const nativeGo = brush.source === 'gopaint' && brush._rawGobrush?.length && brush.gopaintProps;
    const noGoStabilization = nativeGo && nativeGo.stabilizationNumber === 0 && Number.isFinite(brush.smoothingStrength);
    if (staticGbr || noGoStabilization) {
      // Do not inherit the G-pen template's adaptive hand smoothing when
      // the source is a stamp or when GoPaint explicitly disables it.
      params.FlickerReduction = 0;
      params.FlickerReductionBySpeed = 0;
      params.BrushRevisionBySpeed = 0;
      params.BrushRevisionByViewScale = 0;
      if (brush.smoothingStrength === undefined) params.BrushUseRevision = 0;
    }
    const noGoTaper = nativeGo && !brush.dualOn && brush.taperOn === false &&
      ['Head', 'Tail', 'Size', 'Alpha'].every(key => nativeGo['taperPressure' + key] === 0) &&
      ['taperStartLength', 'taperEndLength', 'taperSize', 'taperOpacity'].every(key => brush[key] === 0);
    if (staticGbr || noGoTaper) params.Stickness = 0;
    if (brush.source === 'procreate') {
      const knownStabilization = Number.isFinite(brush.smoothingStrength) && (!brush._params ||
        ['plotSmoothing', 'plotMovingAverageStabilization', 'plotFFTSmoothingAmount']
          .some(key => Number.isFinite(brush._params[key])) ||
        (brush._rawNormalized && brush.smoothingStrength !== brush._rawNormalized.smoothingStrength));
      if (knownStabilization) {
        // Procreate smoothness is already bridged to post correction above.
        // Don't add the unrelated G-pen template's hand and speed/zoom effects.
        params.FlickerReduction = 0;
        params.FlickerReductionBySpeed = 0;
        params.BrushRevisionBySpeed = 0;
        params.BrushRevisionByViewScale = 0;
      }
      const knownNoTaper = !brush.dualOn && brush.taperOn === false && brush._params &&
        ['taperSize', 'taperOpacity', 'taperStartLength', 'taperEndLength',
          'pencilTaperSize', 'pencilTaperOpacity', 'pencilTaperStartLength', 'pencilTaperEndLength']
          .every(key => brush._params[key] === 0) &&
        ['taperSize', 'taperOpacity', 'taperStartLength', 'taperEndLength']
          .every(key => brush[key] === undefined || brush[key] === 0);
      // The G-pen template extends the tail after pen-up. Do not introduce
      // that effect when the native Procreate archive explicitly disables both tapers.
      if (knownNoTaper) params.Stickness = 0;
      if (brush.hasTexture && textureWritable) {
        const percent = value => Math.round(Math.max(-100, Math.min(100, value)));
        if (Number.isFinite(brush.textureBrightness)) params.TextureBrightness = percent(brush.textureBrightness);
        if (Number.isFinite(brush.textureContrast)) params.TextureContrast = percent(brush.textureContrast);
      }
    }
    // 主笔可写图案且未开喷涂时保留有效飘带。重建副笔只有内置圆头。
    if (brush.cspRibbon && !loss.mainLost) {
      params.BrushRibbon = 1;
      params.BrushUseSpray = 0;
    }
    const stroke = brush._cspStroke;
    if (!stroke || (brush.source !== 'csp' && brush.source !== 'mtd')) return params;
    if (brush._rawSutGroup && stroke.antiAlias !== undefined) params.AntiAlias = stroke.antiAlias;
    if (brush._rawSutGroup && stroke.flowEffector && brush.flowPct === stroke.flowPct &&
        brush.pressureFlow !== false && opts.pressure === undefined &&
        !/^(on|off)$/.test(String(opts.pressureMode || '')) && opts.flowPct === undefined &&
        opts.pressureCurve === undefined && opts.pressureCurves === undefined)
      params.BrushFlowEffector = stroke.flowEffector;
    if (brush._rawSutGroup && (stroke.thicknessAxis === 0 || stroke.thicknessAxis === 1))
      params.BrushVerticalThicknes = stroke.thicknessAxis;
    if (brush._rawSutGroup && params.BrushUseSpray === 1) {
      if (stroke.sprayAngle) Object.assign(params, stroke.sprayAngle);
      if (stroke.sprayBias !== undefined) params.BrushSprayBias = stroke.sprayBias;
    }
    if (brush._rawSutGroup && brush.cspVersion === 142 && stroke.sizeEffectorV142 &&
        brush.pressureSize === true && brush.sizePx === stroke.sizePx && brush.minSizeRatio === stroke.sizeEffectorMin &&
        opts.pressure === undefined && !/^(on|off)$/.test(String(opts.pressureMode || '')) &&
        opts.minSizeRatio === undefined && opts.pressureCurve === undefined && opts.pressureCurves === undefined &&
        !sutSensorCurve(brush, 'Size')) {
      params.BrushSizeEffector = stroke.sizeEffectorV142;
    }
    const ink = brush._rawSutGroup && brush.cspVersion === 145 && stroke.inkMixing;
    if (ink && brush.smudgeOn === false) {
      params.BrushUseWaterColor = 0;
      params.BrushUseWaterColor2 = 0;
    } else if (ink && brush.smudgeOn === true && Number.isFinite(brush.smudgeAmount) &&
        brush.smudgeAmount >= 0 && brush.smudgeAmount <= 1) {
      Object.assign(params, ink.params);
      // In this native mode the common mixing amount is 1 minus paint amount.
      params.BrushMixColor = Math.round((1 - brush.smudgeAmount) * 100);
      if (opts.pressure !== false && opts.pressureMode !== 'off') Object.assign(params, ink.effectors);
    }
    // Keep these independent native settings when rebuilding the same format.
    // Otherwise the G-pen template introduces stabilization and a tail after pen-up.
    const correction = stroke.correction;
    if (correction) for (const key of ['FlickerReduction', 'FlickerReductionBySpeed',
      'FlickerReductionBySpeedType', 'Stickness']) {
      if (correction[key] !== undefined) params[key] = correction[key];
    }
    // 只复制未编辑的主笔控制值；下面的纯数字固定间距块是限定版本的原生例外。
    if (stroke.spacingPct === brush.spacingPct && !(opts.spacingOverride > 0)) {
      if (stroke.autoIntervalType === 0 || stroke.autoIntervalType === 2) params.BrushAutoIntervalType = stroke.autoIntervalType;
      if (Number.isFinite(stroke.interval) && stroke.interval > 0 && stroke.interval <= 1000) params.BrushInterval = stroke.interval;
      if (stroke.adjustFlowByInterval === 0 || stroke.adjustFlowByInterval === 1) params.BrushAdjustFlowByInterval = stroke.adjustFlowByInterval;
      if (stroke.continuousPlot === 0 || stroke.continuousPlot === 1) params.BrushContinuousPlot = stroke.continuousPlot;
      // Manager 136 的这一种纯数字块可原样放进同格式的素材模板；
      // 裸模板、显式改点距/压感、不认识的布局都不带回。
      if (brush._rawSutGroup && brush.cspVersion === 136 && brush.tip &&
          stroke.autoIntervalType === 0 && opts.pressure === undefined &&
          !/^(on|off)$/.test(String(opts.pressureMode || '')) &&
          opts.pressureCurve === undefined && opts.pressureCurves === undefined &&
          brush.pressureSize === stroke.pressureSize && brush.pressureOpacity === stroke.pressureOpacity &&
          brush.pressure === (stroke.pressureSize || stroke.pressureOpacity) &&
          csp.knownNativeIntervalEffector(stroke.intervalEffector)) {
        params.BrushIntervalEffector = stroke.intervalEffector;
      }
    }
    // Active native secondary cadence is independent of the primary.
    // An explicitly unified interval (even at the cached value) remains manual.
    const dualStroke = brush._cspDualStroke;
    if (params.UseDualBrush === 1 && dualStroke?.spacingPct !== undefined &&
        !(opts.spacingOverride > 0) && resolveDualInfo(brush).spacing === dualStroke.spacingPct &&
        (brush.dualSubBrush?.spacingPct === undefined || brush.dualSubBrush.spacingPct === dualStroke.spacingPct) &&
        (dualStroke.autoIntervalType === 0 || dualStroke.autoIntervalType === 2)) {
      params.DualInterval = dualStroke.interval;
      params.DualAutoIntervalType = dualStroke.autoIntervalType;
      if (dualStroke.adjustFlowByInterval === 0 || dualStroke.adjustFlowByInterval === 1)
        params.DualAdjustFlowByInterval = dualStroke.adjustFlowByInterval;
    }
    if (stroke.angle === brush.angle && Number.isInteger(stroke.rotationEffector) &&
        stroke.rotationEffector >= 0 && stroke.rotationEffector <= 255) {
      params.BrushRotationEffector = stroke.rotationEffector;
      if (Number.isFinite(stroke.rotationRandomScale) && stroke.rotationRandomScale >= 0 && stroke.rotationRandomScale <= 100)
        params.BrushRotationRandomScale = stroke.rotationRandomScale;
    }
    return params;
  }

  function makeUdongmanSutPack(brushList, opts) {
    opts = opts || {};
    if (!sutWrite || !udongmanTemplate) throw new Error('优动漫原生 SUT 组件未加载（sutWrite/udongmanTemplate）');
    const tpl = udongmanTemplate.getBytes();
    const files = [];
    // One case-folded namespace for passthrough, native edits and rebuilt SUTs.
    const nextName = util.createExportNamer(60, {spaceSuffix:true});
    const skipped = [];
    const srcList = Array.isArray(brushList) ? brushList : [];
    const preserved = new Set();
    let rebuiltCount = 0;
    let materialTipCount = 0, writtenTextureCount = 0, missingTextureCount = 0;
    let lostMainRibbon = 0, lostDualRibbon = 0, lostProcreateDirection = 0, lostProcreateSubDirection = 0;
    let patchedCount = 0;
    const patchFails = [];
    const droppedCols = [];
    let dualCount = 0;
    for (const rawBrush of srcList) {
      let name, bytes;
      try {
        const native = rawSutGroup(rawBrush, srcList, opts);
        if (native && preserved.has(native)) continue;
        if (native) {
          preserved.add(native);
          const base = sanitizeName(native.count === 1 ? rawBrush.name : native.name, 0) || 'brush';
          name = nextName(base);
          files.push({name:name + '.sut', data:new Uint8Array(native.bytes)});
          continue;
        }
        const brush = withExportSettings(rawBrush, opts);
        if (!brush) continue;
        // 原生 SUT 被改过：先在原文件上原位改参数，保住笔尖/纹理/动态；
        // 只在结构不支持（旧版本列缺失、强制重建、切换压感）时才退回模板重建。
        // CSP 没有「固定翻转」字段：源带 flipX/flipY 时必须重建（把镜像烘进素材像素），
        // 原位改写会保留原来的笔尖像素，翻转等于没写。
        const hasFlip = !!(brush.flipX || brush.flipY);
        const nat = sutPatchGroup(rawBrush, srcList, opts);
        if (nat && preserved.has(nat.group)) continue;
        const base0 = sanitizeName(nat && nat.group.count > 1 ? (nat.group.name || brush.name) : (brush.name || 'brush'), 0) || 'brush';
        name = nextName(base0);
        if (nat) {
          try {
            bytes = patchNativeSut(nat, opts, name, droppedCols);
            preserved.add(nat.group);
            files.push({ name: name + '.sut', data: bytes });
            if (bytes !== nat.group.bytes) patchedCount++;
            continue;
          } catch (e) {
            patchFails.push((rawBrush && rawBrush.name || '未命名') + '：' + e.message);
          }
        }
        let tip = tipToRGBA(brush, { resolveOpaqueBru: true });
        // 固定翻转烘进笔尖素材（CSP 侧没有翻转开关，素材像素就是唯一载体）
        if (tip && hasFlip) {
          const flipped = withFixedTipFlips({ tip: { w: tip.w, h: tip.h, rgba: tip.rgba }, flipX: !!brush.flipX, flipY: !!brush.flipY });
          tip = tipToRGBA(flipped);
        }
        if (tip) cspMaterial.validateSource(tip.w,tip.h,tip.rgba,4);
        const useTexture = brush.hasTexture && opts.noTextureBake !== true;
        if (useTexture) {
          const pp=brush._patternPixels,g=brush._grainRgba;
          if (pp && pp.w>0) cspMaterial.validateSource(pp.w,pp.h,pp.data,pp.mode===3?3:1);
          else if (g && g.w>0) cspMaterial.validateSource(g.w,g.h,g.rgba,4);
        }
        const nativeTexture = (brush.source === 'csp' || brush.source === 'mtd') && useTexture &&
          brush._cspNativeTexture?.pixels === brush._patternPixels ? brush._cspNativeTexture : null;
        // The original CSP mask and its inversion switch are independent.
        // Only a directly linked native texture can keep both editable;
        // other sources continue using the established baked polarity.
        const texture = useTexture
          ? textureGray(nativeTexture && brush.textureInverted ? {...brush, textureInverted:false} : brush)
          : null;
        const loss = sutRibbonLoss(brush, srcList, opts, true);
        const params = rebuiltSutParams(brush, opts, loss, !!texture);
        if (opts.noTextureBake === true) { params.TextureImage = null; params.DualTextureImage = null; }
        if (nativeTexture && texture) {
          Object.assign(params, nativeTexture.params);
          if (brush._rawSutGroup && nativeTexture.densityEffector &&
              opts.pressure !== false && opts.pressureMode !== 'off')
            params.TextureDensityEffector = nativeTexture.densityEffector;
        }
        const mainDirection = procreateSutTipDirection(brush);
        const canWriteDirection = mainDirection === 'line' && !!tip && brush.tipSource !== 'grain' &&
          !hasFlip && !brush.flipXJitter && !brush.flipYJitter && !brush.cspRibbon && !params.BrushUseSpray;
        // CSP 5.1.5 native A/B: Angle dynamics None → Direction of line changed only
        // the active main BrushRotationEffector (3 → 67). Static angle, dual
        // sub-tip fields and material pixels were unchanged. Don't copy 67 to the sub.
        if (canWriteDirection) params.BrushRotationEffector = 67;
        if (tip || texture) {
          bytes = cspMaterial.build({name:name,params:params,managerParams:sutManagerParams(brush),
            tip:tip ? {w:tip.w,h:tip.h,mask:abr.maskFromRGBA(tip.rgba)} : null,
            texture:texture ? {w:texture.w,h:texture.h,mask:texture.gray} : null,
            textureInverted:!!(nativeTexture && brush.textureInverted),
            textureDensity:Math.round(Math.max(0,Math.min(1,brush.textureDepth===undefined?1:brush.textureDepth))*100),
            textureScale:Math.max(1,Math.min(2000,(brush.textureScale===undefined?1:brush.textureScale)*100))});
          if(tip)materialTipCount++;
          if(texture)writtenTextureCount++;
        } else {
          bytes = sutWrite.buildSut(tpl, [{params:params,nodeName:name,managerParams:sutManagerParams(brush)}]);
        }
        if (loss.mainLost) lostMainRibbon++;
        if (loss.subLost) lostDualRibbon++;
        if (mainDirection && !canWriteDirection) lostProcreateDirection++;
        if (brush.source === 'procreate' && brush.dualOn && procreateSutTipDirection(brush.dualSubBrush))
          lostProcreateSubDirection++;
        if(useTexture && !texture)missingTextureCount++;
      } catch (e) {
        // 单支失败不拖垮整包（#283）：跳过并记录，其余笔刷照常导出
        skipped.push((rawBrush && rawBrush.name || '未命名') + '：' + e.message);
        continue;
      }
      files.push({ name: name + '.sut', data: bytes });
      rebuiltCount++;
      if (rawBrush.dualOn) dualCount++;
    }
    if (!files.length) {
      throw new Error(skipped.length
        ? '没有可导出的笔刷（' + skipped.slice(0, 3).join('；') + (skipped.length > 3 ? ' 等 ' + skipped.length + ' 支' : '') + '）'
        : '没有可导出的笔刷');
    }
    const warnings = rebuiltCount ? [
      '优动漫原生 .sut（实验）：尺寸/间距/不透明度/流量/硬度/厚扁/旋转已写入；有图主笔尖和纹理写入单色素材，无笔尖图时用内置圆形；压感动态、彩色与复杂混合仍需核对'
    ] : [];
    if (lostMainRibbon) warnings.push('SUT 重建：' + lostMainRibbon + ' 支主笔缺少可用图案或启用了喷涂，无法保留飘带，笔迹可能断开');
    if (lostDualRibbon) warnings.push('SUT 重建：' + lostDualRibbon + ' 支副笔改用内置圆头，无法保留飘带，笔迹可能断开');
    if (lostProcreateDirection) warnings.push('SUT 重建：' + lostProcreateDirection +
      ' 支 Procreate 主笔的方向动态（含「随笔划转向」）未映射；已写入静态角度，请在 CSP 的「笔尖 → 角度 → 控制源」中核对。');
    if (lostProcreateSubDirection) warnings.push('SUT 重建：' + lostProcreateSubDirection +
      ' 支 Procreate 副笔的方向动态（含「随笔划转向」）未映射；副笔的原生方向设置尚未验证。');
    if (opts.noTextureBake === true) warnings.push('SUT 目标：已按导出选项关闭主笔和副笔的纸纹；原位导出的重置设置及其素材仍保留。');
    if (patchedCount) warnings.push('已修改的原生 SUT 在原文件上改写参数，笔尖与未编辑的素材引用保持不变' +
      (opts.pressure === undefined ? '，压感/角度动态保持不变' :
        '；压感开关已按导出选项改写，原压感 Effector 曲线改用标准曲线'));
    if (patchFails.length) warnings.push('部分原生 SUT 无法原位改写，已退回模板重建（只写可读素材，原生动态不保留）：' + patchFails.slice(0, 3).join('；'));
    if (droppedCols.length) warnings.push('原 SUT 缺少列，未写入：' + droppedCols.slice(0, 8).join('、') + (droppedCols.length > 8 ? ' 等' : ''));
    if (materialTipCount) warnings.push('SUT 目标：' + materialTipCount + ' 支主笔尖已写入真实单色素材图块，保留原图分辨率；不代表动态和混合完全还原');
    if (writtenTextureCount) warnings.push('SUT 目标：' + writtenTextureCount + ' 支纹理已写入独立素材；强度/比例为跨软件近似，需在目标软件核对');
    if (missingTextureCount) warnings.push('SUT 目标：' + missingTextureCount + ' 支带纹理笔刷缺少可读纹理图片，纹理未写入，导入后可手动添加');
    if (dualCount) warnings.push('SUT 目标：' + dualCount + ' 支双笔刷已写入副笔参数（尺寸/流量/硬度/间距/角度），副笔笔尖用 CSP 内置圆形');
    if (skipped.length) warnings.unshift('已跳过 ' + skipped.length + ' 支无法写出 SUT 的笔刷：' + skipped.slice(0, 5).join('；') + (skipped.length > 5 ? ' 等' : ''));
    const textureInstruction = opts.noTextureBake === true ? '已关闭当前主笔和副笔纸纹。原位导出的重置设置及其素材仍保留。\n' : '';
    return {
      files: files,
      count: files.length,
      bytes: files.length ? files[0].data : new Uint8Array(0),
      fileName: files.length ? files[0].name : 'brush.sut',
      format: 'sut',
      target: 'udongman_sut',
      importGuide: textureInstruction + (!rebuiltCount ? (patchedCount
        ? '原生 SUT 参数级导出：在原始文件上改写已选参数，保留笔尖和未编辑的素材引用。在 CLIP STUDIO PAINT / 优动漫子工具面板中载入 .sut。'
        : '原生 SUT 未改动，已原样保留笔尖、纹理、动态及全部文件内容。在 CLIP STUDIO PAINT / 优动漫子工具面板中载入 .sut。') : [
        '优动漫 PAINT / CLIP STUDIO PAINT：原生 SUT 导入（实验性）',
        '1）解压后得到若干 .sut（每支笔刷一个文件）',
        '2）优动漫 PAINT：子工具面板 → 面板菜单 → 「载入子工具」，选择 .sut 导入（也可把 .sut 直接拖进子工具面板）',
        '3）导入后选中笔刷先试画核对',
        '',
        '重要说明（参数级导出的已知限制）：',
        '· 尺寸/间距/不透明度/流量/硬度/厚扁/旋转等参数已真实写入',
        '· 有图主笔尖/纹理写入独立单色素材，保留原图分辨率（上限4096×4096）；没有笔尖图时使用内置圆形',
        '· 彩色素材未映射；纹理强度/比例属于近似，复杂混合效果需在目标软件核对',
        '· 双笔刷：副笔的尺寸/流量/硬度/间距/角度会写入，副笔笔尖为内置圆形（尚未写入素材副笔尖）',
        '· 压感/角度等动态曲线暂未写入，导入后需按实际效果调整',
        '官方说明：https://www.udongman.cn/resource/details/doc/25050'
      ].join('\n')),
      warnings: warnings
    };
  }

  /** 优动漫 .mtd（绘画助手素材包）：把生成的 .sut 打进 zip 壳，双击可被绘画助手识别导入。
   *  实验性：官方 mtd 亦可能为「素材文件夹」形态（catalog.xml+加密 material.layer），
   *  该形态因 C2F 加密无法程序化生成参数，此处不做；zip+sut 形态未真机验证。 */
  function makeUdongmanMtdPack(brushList, opts) {
    const inner = makeUdongmanSutPack(brushList, opts);
    if (!inner.files.length) throw new Error('没有可导出的笔刷');
    const entries = inner.files.map(function (f) { return { name: f.name, data: f.data }; });
    const bytes = zip.write(entries);
    return {
      bytes: bytes,
      files: [{ name: 'brushes.mtd', data: bytes }],
      count: inner.count,
      fileName: (inner.fileName || 'brush.sut').replace(/\.sut$/i, '.mtd'),
      format: 'mtd',
      target: 'udongman_mtd',
      importGuide: [
        '优动漫 PAINT：.mtd 绘画助手素材包导入（实验性）',
        '1）双击 .mtd（需已安装优动漫「绘画助手」），或打开绘画助手 → 素材 → 本地管理 → 导入',
        '2）导入成功后素材出现在优动漫 PAINT 的素材库「下载」分类',
        '3）笔刷素材：素材面板拖到子工具面板即可使用；导入后先试画核对',
        '',
        '重要说明：',
        (opts?.noTextureBake === true ? '· 已关闭包内笔刷的当前纸纹；原位导出的重置配置和素材仍保留。' :
          '· 包内为 .sut（同「优动漫 CSP 原生 .sut」目标的限制）：有图主笔尖/纹理写入单色素材，无笔尖图时用内置圆形，压感动态暂不写入'),
        '· 此导出未经优动漫官方真机验证；如绘画助手拒绝导入，请改用「优动漫 CSP 原生 .sut」直接拖入子工具面板，或「优动漫 CSP .abr（兼容）」目标'
      ].join('\n'),
      warnings: [
        '优动漫 .mtd（实验）：zip+sut 壳，未经真机导入验证；素材/参数限制同 .sut 目标'
      ].concat(inner.warnings || [])
    };
  }

  // The BRU stamp's texture contributes to its coverage. The Procreate grain
  // layer cannot reproduce this compositing with an untextured round tip.
  function usesBruDabTexture(brush, opts) {
    return brush.source === 'bru' && brush.bruProceduralTip && brush.bruTexturePerTip &&
      !brush.tip && brush._rawBruTexture && brush.hasTexture && opts.noTextureBake !== true && opts.grainBake !== false;
  }

  function appSavedSmoothing(brush, fields) {
    // In 3.4.5 an omitted f80 displays 0%. Honour explicit edits made
    // after parsing, even though the legacy BRU reader defaults to 0.2.
    return fields && !fields.includes(80) && brush.smoothingStrength === (brush._rawState || {}).smoothingStrength
      ? 0 : brush.smoothingStrength;
  }
  function withSavedLayerSmoothing(brush, metadata) {
    if (!metadata || brush.bruProtoVer !== 31 || !(brush._nativeArchiveBackup || brush._procreateDualBridge)) return brush;
    const smoothingStrength = appSavedSmoothing(brush, bruFieldNumberSet(metadata));
    return smoothingStrength === brush.smoothingStrength ? brush : Object.assign({}, brush, {smoothingStrength});
  }
  function appSavedChanges(brush, previous, native, fields) {
    const changes = {};
    if (brush.bruColor !== previous.bruColor) changes.brushConvBruColor = brush.bruColor;
    if (brush.hollowColor !== previous.hollowColor) changes.brushConvBruHollowColor = brush.hollowColor;
    const smooth = appSavedSmoothing(brush, fields);
    if (Math.fround(smooth) !== previous.smoothingStrength) {
      if (smooth > previous.smoothingStrength) changes.plotSmoothing = smooth;
      else for (const key of ['plotSmoothing','plotMovingAverageStabilization','plotFFTSmoothingAmount']) {
        if (Number(native[key]) > smooth) changes[key] = smooth;
      }
    }
    return changes;
  }
  function verifiedLibraryReference(brush, library) {
    if (!library) return null;
    if (library.version !== 2) return dualBridgeState(brush) === library.fingerprint ? library : null;
    if (libraryBridgeState(brush) === library.fingerprint) return library;
    const fields = bruFieldNumberSet(brush._rawMeta);
    if (brush.bruProtoVer !== 31 || !fields || fields.includes(19) || fields.includes(80)) return null;
    // Native sharing replaces the default palette and omits zero-valued controls.
    // Validate the original layer, including all tip and texture pixels. Only the
    // source materials come from the backup; current drawing controls stay live.
    const previous = Object.assign({}, brush, {bruColor:-1, hollowColor:-1,
      bruLegacyDirection:brush.bruLegacyDirection ?? false, smoothingStrength:0});
    return libraryBridgeState(previous) === library.fingerprint ? library : null;
  }
  // Huashijie 3.4.5 writes the current palette on export and omits disabled
  // flags. Reconstruct the old BRU state only to verify all other controls
  // and pixels. The returned preset keeps the values observed on the device.
  function mergeAppSavedDual(brush, state, original, opts) {
    const fields = bruFieldNumberSet(brush._rawMeta);
    if (!fields || fields.includes(119) || brush.bruDualEnabled !== undefined || brush.bruDualRefUuid || brush.dualOn ||
        !Number.isInteger(state.bruColor) || !Number.isInteger(brush.bruColor) ||
        !Number.isInteger(brush.hollowColor) || !Number.isFinite(brush.smoothingStrength)) return false;
    const previous = Object.assign({}, brush, {
      bruColor: state.bruColor, hollowColor: original.hollowColor ?? -1,
      bruDualEnabled: false, bruLegacyDirection: brush.bruLegacyDirection ?? false,
      smoothingStrength: Math.fround(original.smoothingStrength)
    });
    if (dualBridgeState(previous) !== state.fingerprint) return false;
    const archive = eligibleNativeArchive(previous, opts, false) || original._rawArchive;
    const native = plist.unarchive(archive);
    const changes = appSavedChanges(brush, previous, native, fields);
    original._rawArchive = Object.keys(changes).length ? bplist.patchKeyedArchive(archive, changes) : archive;
    return true;
  }

  function sharedLayerArchive(brush, metadata, opts, isSecondary) {
    const saved = brush._nativeArchiveBackup, scalar = brush._pcScalar;
    const fields = bruFieldNumberSet(metadata);
    if (!saved || !scalar || !fields || !brush._rawState ||
        !Number.isInteger(brush.bruColor) || !Number.isInteger(brush.hollowColor)) return null;
    const native = plist.unarchive(saved.archive);
    const previous = Object.assign({}, brush, {
      bruDualRefUuid:saved.state.link, bruDualEnabled:saved.state.enabled,
      bruLegacyDirection:brush.bruLegacyDirection ?? false,
      bruColor:native.brushConvBruColor ?? -1, hollowColor:native.brushConvBruHollowColor ?? -1,
      smoothingStrength:Math.fround(Math.max(native.plotSmoothing || 0, native.plotMovingAverageStabilization || 0, native.plotFFTSmoothingAmount || 0)),
      sizePx:scalar.baseline.sizePx, spacingPct:scalar.baseline.spacingPct
    });
    // Sharing a linked sub-brush exposes its active diameter and its adjustable
    // maximum (f12) independently. Only reconstruct the old maximum to verify
    // the fingerprint, then apply the current value to the verified archive.
    const sourceRange = isSecondary && scalar.sizeValid && fields.includes(12) && procreate.nativeSizeRange(native);
    const canResize = sourceRange && sourceRange.slider <= 1 && procreate.nativeSizeDiameter(sourceRange,1) > 0 &&
      matchesProcreateMaximum(sourceRange, scalar.baseline.maxSizePx) && Number.isFinite(brush.maxSizePx) &&
      brush.sizePx > 0 && brush.maxSizePx >= brush.sizePx &&
      ['minSizeRatio','pressureSize','pressure','spacingPct'].every(key => brush[key] === scalar.baseline[key]);
    if (canResize) previous.maxSizePx = scalar.baseline.maxSizePx;
    let archive = eligibleNativeArchive(previous, opts, false);
    // Sharing also elides a zero f33. The legacy reader supplies 100 when it is
    // absent. Try the old explicit zero only for validation against all pixels
    // and controls; an edited texture contrast must keep the normal writer.
    if (!archive && !fields.includes(33) && brush.textureContrast === 100 && brush.textureContrast === brush._rawState.textureContrast) {
      previous.textureContrast = 0;
      archive = eligibleNativeArchive(previous, opts, false);
    }
    if (!archive) return null;
    const changes = appSavedChanges(brush, previous, native, fields);
    const resizeInRange = canResize && (brush.sizePx !== previous.sizePx || brush.maxSizePx !== previous.maxSizePx);
    if (!resizeInRange && brush.sizePx === previous.sizePx && brush.spacingPct === previous.spacingPct) {
      return Object.keys(changes).length ? bplist.patchKeyedArchive(archive, changes) : archive;
    }
    const before = Object.assign({}, brush, {sizePx:previous.sizePx, maxSizePx:previous.maxSizePx, spacingPct:previous.spacingPct});
    return procreate.patchArchive(Object.assign({}, brush, {_rawArchive:archive, _rawNormalized:before}), opts, changes,
      resizeInRange ? native : undefined);
  }

  function restoreSharedLinkedBrush(brush, output, opts) {
    const sub = brush.dualSubBrush, saved = brush._nativeArchiveBackup;
    if (!saved?.state?.link || saved.state.enabled !== true || saved.state.link === brush.bruDualRefUuid || !allowNativeProcreateRestore(opts) ||
        !brush.dualOn || !brush.bruDualEnabled || !sub || !output.dualSubBrush || !sub._nativeArchiveBackup ||
        brush.bruProtoVer !== 31 || brush.bruDualRefUuid !== brush.pkgId || sub.pkgId !== brush.pkgId ||
        !brush.bruLinkInfo || brush.bruLinkInfo.primary !== brush.bruUuid || brush.bruLinkInfo.packageId !== brush.pkgId ||
        !brush._rawState || brush._rawState.bruDualRefUuid !== brush.bruDualRefUuid || !brush.embeddedTips) return output;
    const stamp = brush.embeddedTips.find(tip => !tip.isSubGrain);
    if (!stamp || !stamp.raw || !sub.tip || !brush.dualTip || !brush._rawTipPng || util.md5(brush._rawTipPng).toUpperCase() !== brush.oldTexId ||
        util.md5(stamp.raw).toUpperCase() !== sub.oldTexId ||
        (brush.dualTip !== sub.tip && util.brushFingerprint({tip:brush.dualTip}) !== util.brushFingerprint({tip:sub.tip}))) return output;
    const selected = procreate.secondaryBrush(brush);
    const layer = Object.assign({}, sub, {tip:{w:sub.tip.w, h:sub.tip.h, rgba:sub.tip.rgba}});
    for (const key of ['name','sizePx','spacingPct','scatterOn','scatterCount','scatterBothAxes','scatterPct']) {
      if (selected[key] !== undefined) layer[key] = selected[key];
    }
    if (brush.embeddedTips.length > 1) {
      const texture = brush.embeddedTips[1];
      if (brush.embeddedTips.length !== 2 || !texture.raw || util.md5(texture.raw).toUpperCase() !== sub.texAssetId) return output;
      layer._rawBruTexture = sub._rawBruTexture || texture.raw;
      layer._grainRgba = sub._grainRgba || {w:texture.w, h:texture.h, rgba:texture.rgba};
    }
    const primaryArchive = sharedLayerArchive(brush, brush._rawMeta, opts);
    const secondaryArchive = primaryArchive && sharedLayerArchive(layer, brush.bruLinkTemplate, opts, true);
    if (!secondaryArchive) return output;
    const result = Object.assign({}, output, {_nativeArchiveRestore:primaryArchive,
      dualSubBrush:Object.assign({}, output.dualSubBrush, {_nativeArchiveRestore:secondaryArchive})});
    const old = layer._pcScalar.baseline;
    if (old.sizePx !== layer.sizePx || old.maxSizePx !== layer.maxSizePx) {
      const {plotSpacing} = plist.unarchive(secondaryArchive);
      const limit = 256 * procreate.nativeSizeRange({plotSpacing,maxSize:16}).high;
      if (Math.max(layer.sizePx,layer.maxSizePx) > limit + 0.5) {
        result._sharedSubSizeWarning = `「${brush.name}」的副笔当前笔径为 ${Math.round(layer.sizePx)} px、可调上限为 ${Math.round(layer.maxSizePx)} px，Procreate 在保存的点距下最多可用 ${Math.round(limit*10)/10} px`;
      }
    }
    return result;
  }

  // A reference-only bcPG has no pixels to rotate. On a geometry or
  // pressure override, verify the *input* BRU layer against its bcPA archive
  // before reusing either native code. Never apply these to a replacement
  // bitmap or a changed texture. A baked BRU tip must be replaced by a
  // verified clean Shape reference, never layered under its own grain.
  function verifiedBundledGrain(source, carried, opts, library) {
    if (!source || carried.grain || carried.shape.length || !carried.targetTextureAbsent ||
        source._rawGrain || source.dualOn || source.dualSubBrush || source.bruDualRefUuid ||
        source._nativeArchiveBackup?.state?.version !== 2) return null;
    const scalar = source._pcScalar;
    const spacingEdit = scalar?.spacingValid === true && source.spacingPct !== scalar.baseline.spacingPct;
    if (!library && !spacingEdit && allowNativeProcreateRestore(opts)) return null;
    if (library && (library.version !== 2 || !library.shapeRef || source.hasTexture ||
        source.texAssetId || source._rawBruTexture || source._grainRgba || source._patternPixels)) return null;
    const p = carried.params;
    if (!p.bundledGrainPath || p.textureRotation !== 0 || !(p.grainDepth > 0) ||
        (p.textureApplication !== 0 && p.textureApplication !== 1)) return null;
    // These BRU-only controls are not represented by the v2 fingerprint.
    const fields = bruFieldNumberSet(source._rawMeta);
    if (!fields || fields.some(f => f === 131 || f === 143 || f === 144 || f === 145)) return null;
    // Undo an actual f17 edit only for the signature check. The writer
    // keeps the edited spacing, not the copy in the native archive.
    const input = spacingEdit ? {...source, spacingPct:scalar.baseline.spacingPct} : source;
    const archive = eligibleNativeArchive(input, {...opts, spacingOverride:undefined,
      sizeScale:undefined, pressure:undefined}, false);
    if (archive !== source._nativeArchiveBackup.archive) return null;
    try {
      const native = plist.unarchive(archive);
      if (native.bundledGrainPath !== p.bundledGrainPath) return null;
      const saved = procreate.grainArchiveScalars(native);
      if (Object.keys(p).length !== Object.keys(saved).length + 1 ||
          Object.keys(saved).some(k => saved[k] !== p[k])) return null;
      if (library) {
        if (native.bundledShapePath !== library.shapeRef || native.shapeInverted ||
            (library.grainRef && library.grainRef !== p.bundledGrainPath) ||
            Object.keys(library.params).length !== Object.keys(saved).length ||
            Object.keys(saved).some(k => saved[k] !== library.params[k])) return null;
        // bcMK predates the f115=1 → control 6 alias added on import. bcPA
        // above has already verified both the actual mode and the alias.
        // Drop only this redundant value when checking the older fingerprint.
        const exact = source._nativeArchiveBackup.state.fingerprint.startsWith(library.fingerprint + ':');
        if (!exact && (input.bruRotationMode !== 1 || input.dynamicsControlAngle !== 6 ||
            libraryBridgeState({...input, dynamicsControlAngle:undefined}) !== library.fingerprint)) return null;
      }
      const params = {...p};
      for (const key of ['grainOrientation', 'textureOrientation']) {
        if (native[key] === 1 || native[key] === 3) params[key] = native[key];
      }
      return {...carried, params};
    } catch (_) { return null; }
  }

  // Missing/broken bcMK in an old single-layer BRU. Do not trust the broken
  // payload or infer the original shape from a filename. Only a complete,
  // unedited native backup plus the independent grain backup can be tried.
  // f7 is a final content consistency check, not authentication.
  function recoverLibraryMark(source, candidate, opts) {
    const bytes = source?._rawTipPng, backup = source?._nativeArchiveBackup;
    if (!bytes || bytes.length > 4 * 1024 * 1024 || !source._pcScalar?.chunk || source._noShapeMark ||
        !backup?.chunk || !candidate.chunk || backup.state?.version !== 2 || !/^[A-F0-9]{32}$/i.test(source.oldTexId) ||
        source._rawState?.oldTexId !== source.oldTexId || source.flipX || source.flipY ||
        source.bruShapeInverted || source.bruShapeRgbOpacity || source.dualOn || source.dualTip ||
        source._procreateDualBridgeInvalid || source._rawGrain || source._rawShape || source.bruLinkTemplate ||
        source.bruDualRefUuid || source.dualSubBrush || source._procreateDualBridge ||
        candidate.noShape || candidate.shape.length || candidate.grain || !candidate.targetTextureAbsent ||
        unchangedProcreateGrain(source) !== candidate) return null;
    const original = eligibleNativeArchive(source, {...opts, spacingOverride:undefined}, false);
    if (original !== backup.archive || !backup.state.fingerprint.startsWith(archiveLayerPrefix(source, 2))) return null;
    // Only the original writer's bounded sequence is eligible. Reject added
    // data, duplicate chunks and damaged backups. Never modify the input PNG.
    let at = 8, left, right;
    for (const kind of ['IHDR', 'IDAT', PC_GRAIN_CHUNK, 'bcPS', PC_MARK_CHUNK, PC_ARCHIVE_CHUNK, 'IEND']) {
      if (at + 12 > bytes.length) return null;
      const end = at + 12 + util.u32(bytes, at);
      if (end > bytes.length) return null;
      const name = util.ascii(bytes, at + 4, 4);
      if (kind === PC_MARK_CHUNK) {
        left = at;
        right = name === kind ? end : at;
        if (name !== kind) continue;
        if (end - at > PC_MARK_MAX + 12 || util.u32(bytes, end - 4) === util.crc32(bytes, at + 4, end - 4)) return null;
      } else if (name !== kind || util.u32(bytes, end - 4) !== util.crc32(bytes, at + 4, end - 4)) return null;
      const chunk = kind === PC_GRAIN_CHUNK ? candidate.chunk :
        kind === PC_ARCHIVE_CHUNK ? backup.chunk : kind === 'bcPS' ? source._pcScalar.chunk : null;
      if (chunk && (chunk.buffer !== bytes.buffer || chunk.byteOffset !== bytes.byteOffset + at || chunk.length !== end - at)) return null;
      at = end;
    }
    if (at !== bytes.length) return null;
    const native = procreate.validatedNativeParams(original);
    const shapeRef = native?.bundledShapePath, grain = native?.bundledGrainPath;
    if (![shapeRef, grain].every(v => procreateLibraryGrain(v) && /^[^:\/\\\x00-\x1f]+[.](?:png|jpe?g)$/i.test(v)) ||
        native.shapeInverted || grain !== candidate.params.bundledGrainPath) return null;
    const params = procreate.grainArchiveScalars(native);
    const fingerprints = new Set([backup.state.fingerprint.slice(0, 32)]);
    if (source.bruRotationMode === 1 && source.dynamicsControlAngle === 6)
      fingerprints.add(libraryBridgeState({...source, dynamicsControlAngle:undefined}));
    const matches = [];
    for (const fingerprint of fingerprints) {
      for (const grainRef of [grain, null]) {
        const library = {version:2, fingerprint, shapeRef, grainRef, params};
        const chunk = buildMarkChunk(false, undefined, library);
        if (!chunk) continue;
        const restored = util.concat([bytes.subarray(0, left), chunk, bytes.subarray(right)]);
        if (util.md5(restored).toUpperCase() === source.oldTexId.toUpperCase()) matches.push(library);
      }
    }
    return matches.length === 1 ? matches[0] : null;
  }

  // Only warn for a BRU rebuilt with both a written shape and an active
  // reference-only grain. A native archive can supply the latter without bcPG.
  function uncertainLibraryGrain(b) {
    const carried = b._carriedProcreateGrain, pg = b._procreateGrainChunk;
    if (b.source !== 'bru' || b._noShapeMark || !b._rawTipPng || !b.tip || b._rawArchive ||
        b.dualOn || b.dualSubBrush || b.bruDualRefUuid || b._rawBruTexture || b.texAssetId || b._grainRgba ||
        carried?.noShape || (pg && (pg.noShape || pg.grain || pg.shape.length || !pg.targetTextureAbsent))) return false;
    const native = b._nativeArchiveRestore ? procreate.validatedNativeParams(b._nativeArchiveRestore) : null;
    const active = native || carried?.params;
    if (!active || !(active.grainDepth > 0) || !procreateLibraryGrain(active.bundledGrainPath)) return false;
    const saved = native || (b._nativeArchiveBackup && procreate.validatedNativeParams(b._nativeArchiveBackup.archive));
    if (saved) return procreateLibraryGrain(saved.bundledShapePath);
    return !!(pg && b._pcScalar && b._rawTipPng.length <= 4 * 1024 * 1024 && /^[a-f0-9]{32}$/i.test(b.oldTexId) &&
      b.oldTexId.toUpperCase() !== util.md5(b._rawTipPng).toUpperCase());
  }

  const LIBRARY_GRAIN_WARNING = '保留了当前笔尖和原生颗粒，但旧存档无法确认笔尖是否已含这层纹理。请保留原 BRU，在 Procreate 中对比试画。';
  function procreateKritaSubtractGrain(brush, opts) {
    const g = brush._grainRgba;
    if (brush.source !== 'krita' || !brush.hasTexture || opts.noTextureBake || brush.textureDepth !== 1 ||
        !g || !g.w || !g.h || g.rgba?.length !== g.w * g.h * 4) return brush;
    if (brush._rawParsedFlags?.tiledSubtractAlpha && !brush.textureInverted) {
      const tiled = krita.tiledSubtractGrain(g);
      if (tiled) return {...brush, _grainRgba:tiled};
    }
    const graded = brush._rawParsedFlags?.gradedSubtractAlpha && !brush.textureInverted && g.w === g.h;
    if (!(graded || brush._rawParsedFlags?.neutralSubtractTexture)) return brush;
    // Krita 先按 alpha 合在白底，再用 SUBTRACT 从不透明笔尖扣蒙版。
    // 黑图在全强度的剩余覆盖率取 alpha。灰阶路径中，Krita 的 float 蒙版
    // 在 254/255 上限会将 alpha=0 或 1 截至空格；保留其余真实的灰阶层次。
    let base, varies = false;
    const level = a => graded && a <= 1 ? 0 : a;
    for (let i = 0; i < g.rgba.length; i += 4) {
      const a = g.rgba[i+3];
      if (a && ((!graded && a !== 255) || g.rgba[i] || g.rgba[i+1] || g.rgba[i+2])) return brush;
      const v = level(a);
      if (base === undefined) base = v;
      else if (base !== v) varies = true;
    }
    if (!varies) return brush;
    const rgba = new Uint8Array(g.rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = rgba[i+1] = rgba[i+2] = level(g.rgba[i+3]);
      rgba[i+3] = 255;
    }
    // 原生反相单独保留给 Brush.archive，不能把同一个开关再烘一次。
    return {...brush, _grainRgba:{w:g.w, h:g.h, rgba}};
  }

  function procreateExportTip(brush, opts, isSecondary, source, originalChild) {
    if (opts.fidelity !== false && brush._rawArchive && !opts.forceRebuild) return brush;
    brush = procreateKritaSubtractGrain(brush, opts);
    if (brush.source === 'bru') {
      brush = withSavedLayerSmoothing(brush, brush._rawMeta);
      if (brush.dualSubBrush && brush.bruLinkTemplate) {
        const sub = withSavedLayerSmoothing(brush.dualSubBrush, brush.bruLinkTemplate);
        if (sub !== brush.dualSubBrush) brush = Object.assign({}, brush, {dualSubBrush:sub});
      }
    }
    if (brush.source === 'bru' && brush._pcScalar && opts.fidelity !== false && !opts.noTextureBake) {
      const saved = brush._pcScalar, base = saved.baseline, native = saved.native, restore = {};
      const keepSize = opts.pressure === undefined && (opts.sizeScale === undefined || opts.sizeScale === 1) && saved.sizeValid &&
        ['sizePx', 'minSizeRatio', 'maxSizePx', 'pressureSize', 'pressure'].every(k => brush[k] === base[k]);
      if (keepSize) Object.assign(restore, {paintSize: native.paintSize, minSize: native.minSize, maxSize: native.maxSize});
      if (!(opts.spacingOverride > 0) && saved.spacingValid && brush.spacingPct === base.spacingPct)
        restore.plotSpacing = native.plotSpacing;
      // Only the position group is absent from r578. Verify an older
      // child's unscaled layer without changing its output size or assets.
      const before = isSecondary && saved.render && saved.render.length === 35 &&
        originalChild && originalChild._pcScalar === saved ? originalChild : source;
      restoreRenderSettings(brush, saved.render, opts, restore, keepSize, before);
      let scaledPencilSize;
      if (brush._nativeArchiveBackup?.hasLayerSettings && !brush._pcLayerConflict) {
        const layer = isSecondary ? originalChild : source;
        if (layer && layer._pcScalar === saved)
          scaledPencilSize = restoreNativeLayerSettings(layer, opts, restore, brush.smoothingStrength);
      }
      const canvas = !isSecondary ? editedBruCanvas(brush, base) : undefined;
      if (canvas !== undefined && brush.blendMode === undefined) {
        Object.assign(restore, {blendMode:canvas, extendedBlend:canvas, extendedBlend2:canvas});
      }
      brush = Object.assign({}, brush, { _pcScalarRestore:restore, _pcScaledPencilSize:scaledPencilSize });
    }
    if (brush.source === 'bru' && brush._procreateDualBridge && allowNativeProcreateRestore(opts)) {
      const backup = brush._procreateDualBridge, state = backup.state;
      const same = dualBridgeState(brush) === state.fingerprint;
      const colorEdit = Number.isFinite(state.colorJitterFgBg) && Number.isFinite(brush.colorJitterFgBg) &&
        brush.colorJitterFgBg >= 0 && brush.colorJitterFgBg <= 1 && brush.colorJitterFgBg !== state.colorJitterFgBg &&
        dualBridgeState(Object.assign({}, brush, {colorJitterFgBg:state.colorJitterFgBg})) === state.fingerprint;
      if (same || colorEdit || (brush.bruDualEnabled === undefined && !brush.bruDualRefUuid && !brush.dualOn)) {
        try {
          const entries = zip.read(backup.archive);
          let total = 0;
          const names = new Set(entries.map(function (e) { return e.name; }));
          if (names.size !== entries.length || !names.has('Brush.archive') || !names.has('Sub01/Brush.archive')) throw new Error('invalid bridge assets');
          if (entries.length < 2 || entries.length > 8 || entries.some(function (e) {
            total += e.size;
            return !/^(?:Sub01\/)?(?:Brush\.archive|Shape\.png|Grain\.png|QuickLook\/Thumbnail\.png)$/.test(e.name) ||
              e.size > (e.name.endsWith('Brush.archive') ? 4 * 1024 * 1024 :
                e.name.endsWith('QuickLook/Thumbnail.png') ? PC_PREVIEW_MAX : PC_GRAIN_ASSET_MAX);
          }) || total > PC_DUAL_MAX) throw new Error('invalid bridge assets');
          const usable = entries.filter(function (e) {
            if (!e.name.endsWith('QuickLook/Thumbnail.png')) return true;
            try { return validNativePreview(e.data()); } catch (_) { return false; }
          });
          const archive = usable.length === entries.length ? backup.archive :
            zip.write(usable.map(e => ({name:e.name, data:e.data()})));
          const original = procreate.parse(archive, 'restored.brush', {}).brushes[0];
          if (original && original.dualSubBrush && (same || colorEdit || mergeAppSavedDual(brush, state, original, opts))) {
            if (colorEdit) {
              const key = brush.colorPerTip === false ? 'jitterStrokeSecondary' : 'jitterSecondary';
              const native = plist.unarchive(original._rawArchive);
              if (!Object.prototype.hasOwnProperty.call(native, key)) throw new Error('missing source color field');
              const value = brush.colorPerTip === false ? Math.pow(brush.colorJitterFgBg, 2.2) : brush.colorJitterFgBg;
              original._rawArchive = bplist.patchKeyedArchive(original._rawArchive, {[key]:value});
            }
            const canvas = editedBruCanvas(brush, state);
            const changedCanvas = canvas !== undefined && canvas !== original.blendMode;
            if (changedCanvas) original.blendMode = canvas;
            const pressureChanges = changedPressureHSV(brush, state, original._rawArchive);
            const pressureEdited = !!Object.keys(pressureChanges).length;
            if (pressureEdited) original._rawArchive = bplist.patchKeyedArchive(original._rawArchive, pressureChanges);
            if (!same || brush.sizePx !== state.sizePx || changedCanvas || pressureEdited) {
              for (const layer of [original, original.dualSubBrush]) {
                if (Array.isArray(layer._rawEntries)) layer._rawEntries = layer._rawEntries.filter(e => e.name !== 'QuickLook/Thumbnail.png');
              }
            }
            // The original archive may be reused byte-for-byte even though
            // offset controls live outside the native fingerprint.
            if (brush.hasTexture && brush.textureDepth > 0)
              original._bruUnmappedOffsets = bruGrainOffsets(brush);
            original._dualBridgeOriginalGrain = true;
            original.dualSubBrush._dualBridgeOriginalGrain = true;
            if (original.dualSubBrush.name === '') original.dualSubBrush._dualBridgeOriginalName = true;
            // Only transfer edits made after BRU export; original Procreate
            // settings remain authoritative when BRU quantization did not change.
            for (const key of ['sizePx', 'name']) {
              if (brush[key] !== state[key] && brush[key] !== undefined) original[key] = brush[key];
            }
            return original;
          }
        } catch (_) { /* Damaged backup: keep the current BRU appearance. */ }
      }
    }
    if (brush.source === 'bru' && opts.fidelity !== false && !opts.noTextureBake && !promotedSubPaper(brush)) {
      const mark = brush._noShapeMark;
      let lib = verifiedLibraryReference(brush, mark && mark.library);
      let carried = lib && brush._procreateGrainChunk ? brush._procreateGrainChunk : (mark && mark.library && !lib ? null : unchangedProcreateGrain(brush));
      const candidate = brush._procreateGrainChunk;
      const reference = mark?.library || (!isSecondary && !mark && candidate && candidate === carried &&
        recoverLibraryMark(source, candidate, opts));
      if (reference?.shapeRef && candidate) {
        const verified = verifiedBundledGrain(source, candidate, opts, reference);
        if (verified) {
          // This changes the material source, not the requested size range.
          carried = lib ? verified : {...verified, keepBruSizeFloor:true};
          lib = reference;
        }
      }
      if (candidate && candidate.targetTextureAbsent && brush.hasTexture) {
        carried = null;
        lib = null;
      }
      const currentF123 = 1 - brush.textureDepth;
      const target = candidate && candidate.targetSettings;
      const settingsMatch = target && Number.isFinite(target.scale) && Number.isFinite(target.brightness) &&
        Number.isFinite(target.contrast) && Math.abs(brush.textureScale - target.scale) < 1e-5 &&
        Math.abs(brush.textureBrightness - target.brightness) < 1e-5 && Math.abs(brush.textureContrast - target.contrast) < 1e-5 &&
        !!brush.textureInverted === target.inverted && !!brush.bruTexturePerTip === target.perTip &&
        Number(brush.bruTextureBlendMode || 0) === target.blend;
      const textureMatches = candidate && candidate.targetTextureMd5 && brush.hasTexture && brush._rawBruTexture &&
        util.md5(brush._rawBruTexture).toUpperCase() === candidate.targetTextureMd5;
      if (candidate && candidate.targetF123 !== undefined && (!brush.hasTexture ||
          (!brush._rawBruTexture && (!isSecondary || Math.abs(currentF123 - candidate.targetF123) > 1e-6)) ||
          (brush._rawBruTexture && (!textureMatches || !settingsMatch)))) carried = null;
      const editedDepth = candidate && settingsMatch && candidate.targetF123 !== undefined && candidate.targetTextureMd5 &&
        brush.hasTexture && brush._rawBruTexture && util.md5(brush._rawBruTexture).toUpperCase() === candidate.targetTextureMd5 &&
        brush._procreateGrainPixelState === util.brushFingerprint({tip:brush.tip, grain:brush._grainRgba, pattern:brush._patternPixels}) &&
        Number.isFinite(currentF123) && Math.abs(currentF123 - candidate.targetF123) > 1e-6;
      if (carried && settingsMatch && textureMatches) {
        const jitter = independentGrainEdit(brush);
        if (jitter) carried = {...carried, params:{...carried.params, ...jitter.changes}, jitterEdits:jitter.changes};
      }
      if (editedDepth && carried) {
        carried = Object.assign({}, carried, {params:Object.assign({}, carried.params, {grainDepth:Math.max(0, Math.min(1, 1 - currentF123))})});
      }
      if (lib) {
        const params = Object.assign({}, carried ? carried.params : lib.params);
        if (lib.grainRef) params.bundledGrainPath = lib.grainRef;
        const restored = Object.assign({}, carried || {grain:null,shape:new Uint8Array(0)}, {params, noShape:!!lib.shapeRef, bundledShapePath:lib.shapeRef || undefined});
        let tip = brush.tip;
        if (!lib.shapeRef && carried && carried.shape.length) {
          const shape = procreate.decodeShape({data:function () { return carried.shape; }}, !!carried.shapeInverted);
          if (shape) tip = shape;
        }
        brush = Object.assign({}, brush, {tip, bruShapeRgbOpacity:false, hasTexture:params.grainDepth > 0, textureDepth:params.grainDepth, _carriedProcreateGrain:restored});
      } else if (carried) {
        carried = verifiedBundledGrain(source, carried, opts) || carried;
        let tip = brush.tip;
        if (carried.shape.length) {
          const shape = procreate.decodeShape({ data: function () { return carried.shape; } }, false);
          if (shape) tip = shape;
        }
        /* 第340轮（Lead）：以前只在「没有 shape」或「tip 被换掉」时才挂 _carriedProcreateGrain，
           于是 shape 与 tip 恰好相同时 Grain.png 不会被写回——缪斯之梦这种「无 Shape.png、只有 Grain」
           的主笔正好命中最坏分支，转回来颗粒来源就空白。改为只要 chunk 在就挂上。 */
          brush = Object.assign({}, brush, {
            tip, bruShapeRgbOpacity: false, hasTexture: carried.params.grainDepth > 0,
            textureDepth: carried.params.grainDepth, _carriedProcreateGrain: carried,
            _bruDormantGrain: !brush.hasTexture || brush.textureDepth <= 0
          });

      } else {
        /* 【第348轮（作者：Lead）】精简版（不含 grain chunk）但带了 `bcMK` 标记时：回写必须知道
           「源本来就没有 Shape.png」，否则会凭空补一个合成硬圆、把笔尖改硬。
           这里构一个「只有标记、没有 grain」的 carried —— grainDepth 记 0，所以也不会写 Grain.png
           （精简版本来就不背 grain 原图，那是 74MB 的取舍）。 */
        if (mark && !mark.library && (mark.noShape || mark.bundledShapePath)) {
          brush = Object.assign({}, brush, {
            hasTexture: false, textureDepth: 0,
            _carriedProcreateGrain: {
              grain: null, shape: new Uint8Array(0), params: { grainDepth: 0 },
              noShape: mark.noShape === true, bundledShapePath: mark.bundledShapePath, chunk: null
            }
          });
        }
      }
    }
    if (!isSecondary && brush.source === 'bru' && brush.dualSubBrush) {
      const sub = brush.dualSubBrush;
      let normalized = prepareBruForCrossFormat(sub);
      if (sub._nativeArchiveBackup?.hasLayerSettings && brush.dualTip !== sub.tip &&
          stampTipSignature(brush.dualTip) !== stampTipSignature(sub.tip)) {
        normalized = {...normalized, _pcLayerConflict:true};
      }
      if (sub._pcScalar && sub.scatterOn) {
        // The parent may override an unchanged child's scatter controls.
        const selected = procreate.secondaryBrush(brush);
        if (!samePlotControls(selected, sub) || (selected.tip !== sub.tip &&
            stampTipSignature(selected.tip) !== stampTipSignature(sub.tip))) {
          normalized = {...normalized, _pcPlotConflict:true};
        }
      }
      const restored = opts.fidelity !== false && !opts.noTextureBake &&
        (sub._procreateGrainChunk || sub._pcScalar || sub._noShapeMark)
        ? procreateExportTip(normalized, opts, true, undefined, source && source.dualSubBrush) : null;
      if (restored && (restored._carriedProcreateGrain || restored._pcScalarRestore)) {
        brush = Object.assign({}, brush, {dualSubBrush: restored, dualTip: restored.tip});
      } else if (normalized !== sub) {
        // Sub01 is serialized recursively without another converter entry.
        brush = Object.assign({}, brush, {dualSubBrush: normalized});
      }
    }
    // A changed f122 wins over the old display name on rebuilds too.
    // Leave unchanged native equivalents and edits to the name alone.
    if (!isSecondary && brush.source === 'bru' && brush.dualOn && brush.bruDualEnabled !== false &&
        Number.isInteger(brush._rawState?.bruDualBlendMode) && Number.isInteger(brush.bruDualBlendMode) &&
        brush.bruDualBlendMode !== brush._rawState.bruDualBlendMode) {
      const mode = procreateModeFromBru(brush.bruDualBlendMode);
      brush = {...brush, _pcScalarRestore:{...brush._pcScalarRestore, dualBlendMode:mode, dualBlendModeExtended:mode}};
    }
    // 只在备份与素材校验完成后为主笔绑定画布模式，不污染 BRU 的其他导出路径。
    if (!isSecondary && brush.source === 'bru' && brush.blendMode === undefined) {
      const mode = bruCanvasMode(brush);
      if (mode === null) brush = Object.assign({}, brush, {_unknownBruCanvas:true});
      else if (mode) brush = Object.assign({}, brush, {blendMode:mode});
    }
    if (brush.source === 'bru' && (!brush.tip || brush._tipFromBuiltin === brush.oldTexId)) {
      const builtinRef = builtinTipKey(brush);
      if (builtinRef) brush = Object.assign({}, brush, { _bruBuiltinTipRef: builtinRef });
    }
    const tip = tipToRGBA(brush);
    if (tip) return Object.assign({}, brush, { tip });
    const shape = Object.assign({}, brush, { angle: 0, roundness: 100 });
    if (!usesBruDabTexture(brush, opts)) {
      return Object.assign({}, brush, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
    }
    const texture = textureGray(brush);
    if (!texture) return Object.assign({}, brush, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
    const brightnessBlend = brush.bruTextureBlendMode === 14;
    const histogram = new Uint32Array(256);
    for (const value of texture.gray) histogram[brightnessBlend ? 255 - value : value]++;
    // Suppress the background of a photographic grain so each dab keeps its
    // particles and has transparent gaps. The brightness mode uses dark grain
    // details as ink on a light canvas, observed in the BRU reference strokes.
    let background = 0;
    let total = histogram[0];
    const cutoff = texture.gray.length * (brightnessBlend ? 0.55 : 0.15);
    while (total < cutoff && background < 254) total += histogram[++background];
    if (background >= 254) return Object.assign({}, brush, { tip: synthTip(shape, 256, opts) });
    /* 【第219轮】曲线口径分两种：
       · 亮度混合（f14/亮度）：源纹理是「浅底 + 深色细节」，投影到笔尖时要压掉底色、拉对比，
         所以走 level² 的平方曲线（22 支实测已还原，保持原样）；
       · 其它混合（正片叠底/正常）：纹理本身已经是「墨在透明底上」，平方曲线会把本来就很暗的
         亮点再压一次。楠.bru「35亮片闪光粉粒效果」实测：纹理反相后 mean 4.78 / cov 9.96% / p99 157，
         平方曲线输出 mean 1.39 / cov 3.70% / p99 59（缩略图里几乎看不到亮片，用户报「还是没还原」），
         改走线性后 mean 4.12 / cov 9.94% / p99 135，与源纹理一致。 */
    const curve = new Uint8Array(256);
    const brightness = Number.isFinite(brush.textureBrightness) && brush.textureBrightness !== 51 ? brush.textureBrightness / 200 : 0;
    const contrast = Number.isFinite(brush.textureContrast) && brush.textureContrast !== 100 ? brush.textureContrast / 100 : 0;
    for (let i = background + 1; i < curve.length; i++) {
      const level = (i - background) / (255 - background);
      const adjusted = Math.max(0, Math.min(1, level * (1 + contrast + brightness)));
      curve[i] = Math.round(255 * (brightnessBlend ? adjusted * adjusted : adjusted));
    }
    /* 【第223轮】按需取采样边长，不再一律 2048。

       第199轮固定 512 把 241 支大笔尖压糊，第221轮改成固定 2048 又走向另一个极端：

       楠.bru 59 支全部 maxW=500、sizePx 最大 499，源纹理最大 840，却每支都生成 2048² 的

       Shape.png（59 个共 36.5MB，整个 brushset 45MB）。Shape 的分辨率只需要覆盖

       「源纹理细节」和「笔刷最大显示尺寸」两者的较大值，超过就是纯浪费。

       上限仍是 Procreate 的 2048。 */

    const capTip = Math.max(64, Math.min(2048, opts.maxTipSize || 2048));

    const needTip = Math.max(texture.w, texture.h, brush.maxSizePx || 0, brush.sizePx || 0);

    const side = Math.max(64, Math.min(capTip, needTip));
    const scale = Math.max(0.02, Math.min(20, brush.textureScale || 1));
    const sampleSpan = Math.max(texture.w, texture.h) / scale;
    const sampleAxis = function (pixel, length) {
      const coord = 0.5 + ((pixel + 0.5) / side - 0.5) * sampleSpan / length;
      return Math.min(length - 1, Math.floor((coord - Math.floor(coord)) * length));
    };
    const sampleX = new Uint32Array(side);
    for (let x = 0; x < side; x++) sampleX[x] = sampleAxis(x, texture.w);
    /* 【第220轮】逐笔尖纹理（f99=1 / bruTexturePerTip）是「落墨遮罩」：白 = 满墨，Dab 就是纹理本身。
       原版 楠.bru #56~#59（34/35/36/37亮片）的 _grainRgba 是 840×840、alpha 全 255、RGB 均值 250.2
       （大面积白 + 稀疏暗点），画出来是用户截图里的「块」。
       旧实现按「照片类纹理」处理：先按 f29 反转、再压 background、再套亮度/对比度曲线、最后乘一层
       圆形 synthTip 遮罩 —— 实测把墨压掉 96%（sampled 均值 4.76 → stamp cov 7.60% → 往返后 4.0%/3.1），
       变成「稀疏颗粒」。这里对非亮度混合的逐笔尖纹理改成**正相直通**：
         · 用未反转的纹理覆盖率（REVERSETEX 只影响独立的纹理层，不影响逐笔尖落墨遮罩）
         · 不压 background、不做亮度/对比度曲线、不乘圆盘遮罩
       亮度混合（f14）那条分支是第198/219轮为「浅底+深色细节」定的，保持原样不动。 */
    /* 【第222轮】亮度混合（f14）也并入正相直通。判据不是混合模式，而是「这颗纹理是不是笔尖落墨遮罩」：

       usesBruDabTexture 为真时白=满墨、Dab 就是纹理本身，压背景和平方曲线都会吃掉浅底。

       楠.bru 里 34/35/36/37（f2）先前已修成块状，而 6/12/19/33 等 f14 的仍是稀疏颗粒——同一批笔刷被分成两种样子。

       实测 idx54「33亮片」源纹理 m232 c100%，旧平方曲线只出 m14.8 c15%，直通后恢复浅底满墨。

       f14 的平方曲线保留在下方（已不可达），作为需要时改回来的对照。 */

    {
      /* 【第282轮·性能】这段是「2048² 逐像素」热点。两点改动：
         ① 一次 Uint32 写整像素（替代 4 次字节写）；
         ② 填充时顺手记最大 alpha，省掉后面再扫一遍 4·side² 的 `.some()`。
         ⚠ 对照方法：导出字节里含**随机 UUID**（同一输入两次跑 md5 都不同），所以不能拿整文件
         做基准；这里只比 **tip 像素 md5**（67 支笔刷前后完全一致）。
         另外第一版把 `0xffffffff | (a<<24)` 当遮罩写，按 int32 解释 -1 会把 alpha 钉成 255——已修。 */
      const rawGray = new Uint8Array(texture.gray.length);
      for (let i = 0; i < rawGray.length; i++) rawGray[i] = brush.textureInverted ? 255 - texture.gray[i] : texture.gray[i];
      const flat = new Uint8Array(side * side * 4);
      const flat32 = new Uint32Array(flat.buffer);
      let maxAlpha = 0;
      for (let y = 0; y < side; y++) {
        const row = sampleAxis(y, texture.h) * texture.w;
        const base = y * side;
        for (let x = 0; x < side; x++) {
          const a = rawGray[row + sampleX[x]];
          if (a > maxAlpha) maxAlpha = a;
          flat32[base + x] = ((a << 24) | 0x00ffffff) >>> 0;
        }
      }
      if (!maxAlpha) {
        return Object.assign({}, brush, { tip: synthTip(shape, 256, opts) });
      }
      return Object.assign({}, brush, { tip: { w: side, h: side, rgba: flat }, hasTexture: false, textureDepth: 0, _bruGrainInTip: true,
        /* 【第231轮】记录烘焙前的源纹理语义，brushset 存档据此带回 hasTexture/depth（verify230）。 */
        _bruTexOrig: { hasTexture: brush.hasTexture, textureDepth: brush.textureDepth } });
    }
    const stamp = synthTip(shape, side, opts);
    for (let y = 0; y < side; y++) {
      const row = sampleAxis(y, texture.h) * texture.w;
      for (let x = 0; x < side; x++) {
        const value = texture.gray[row + sampleX[x]];
        const offset = (y * side + x) * 4 + 3;
        stamp.rgba[offset] = Math.round(stamp.rgba[offset] * curve[brightnessBlend ? 255 - value : value] / 255);
      }
    }
    if (!stamp.rgba.some(function (value, i) { return i % 4 === 3 && value > 0; })) {
      return Object.assign({}, brush, { tip: synthTip(shape, 256, opts) });
    }
    return Object.assign({}, brush, { tip: stamp, hasTexture: false, textureDepth: 0, _bruGrainInTip: true,
      /* 【第231轮】同上。 */
      _bruTexOrig: { hasTexture: brush.hasTexture, textureDepth: brush.textureDepth } });
  }

  // Four calibrated source controls still travel as raw fields. Read them
  // only for reporting; moving them into the public IR would invalidate
  // previous native-layer fingerprints. Ignore duplicate/ambiguous values.
  function bruGrainOffsets(brush) {
    const fields = {};
    for (const raw of brush._rawUnknown || []) {
      if (!raw || !raw.length || !raw.buffer) continue;
      const parts = pbScan(raw, 0, raw.length), part = parts[0];
      if (!part || parts.length !== 1 || part.end !== raw.length) continue;
      const key = part.f;
      if (key !== 131 && key !== 143 && key !== 144 && key !== 145) continue;
      if (key in fields) { fields[key] = null; continue; }
      if (key === 143 || key === 145) fields[key] = part.w === 0 && part.value === 1;
      else {
        const amount = part.w === 5 && new DataView(raw.buffer, raw.byteOffset, raw.length).getFloat32(part.off, true);
        fields[key] = amount > 0 && amount <= 1;
      }
    }
    const items = [];
    if (fields[143]) items.push('笔尖中心采样');
    if (fields[131]) items.push(fields[145] === null ? '随机偏移' :
      fields[145] ? '随机偏移（每条线）' : '随机偏移（每个笔尖）');
    if (fields[144]) items.push('固定偏移');
    return items;
  }

  function procreateGrainReport() {
    const groups = new Map(), offsets = new Set(), clamps = new Set();
    function recordClamp(text) {
      if (typeof text === 'string' && text) clamps.add(text);
    }
    function record(b, wrote, secondary) {
      const carried = b._carriedProcreateGrain;
      if (b._bruGrainInTip || b._bruDormantGrain || b.textureDepth <= 0) return;
      function note(kind, items) {
        if (!items.length) return;
        const role = secondary ? '副笔' : '主笔', key = role + kind;
        if (!groups.has(key)) groups.set(key, {role, kind, count:0, items:new Set()});
        const group = groups.get(key);
        group.count++;
        for (const item of items) group.items.add(item);
      }
      if (!wrote) {
        if (!carried && !b._nativeArchiveRestore) note('missing', ['纹理']);
        return;
      }
      if (b.source === 'krita') {
        for (const [, text] of convertReportMod.kritaTextureOffsetRisks(b, 'brush')) offsets.add(text);
        return;
      }
      if (b._bruUnmappedOffsets) return note('unmapped', b._bruUnmappedOffsets);
      if (b.source !== 'bru') return;
      const restored = carried || b._nativeArchiveRestore;
      const controls = bruGrainOffsets(b);
      if (!restored) {
        if (b.bruTexturePerTip) controls.push('逐笔尖采样');
        const blend = b.bruTextureBlendMode;
        if (blend) controls.push(blend === 1 ? '混合模式（变暗）' : blend === 6 ? '混合模式（叠加）' : '混合模式');
      }
      const skipped = b._nativeArchiveRestore || (b._rawUnknown || []).reduce((n, f) => n + f.length, 0) > 4096;
      note(skipped ? 'unmapped' : 'backup', controls);
      // Procreate Handbook, Brush Studio → Grain Behavior: neither jitter
      // operates under Texturized. Don't flag unchanged native preferences.
      if (restored && (!carried || carried.params.textureApplication !== 1 || !carried.jitterEdits)) return;
      const active = restored ? carried.jitterEdits : b;
      const latent = [];
      if (active.textureOffsetJitter) latent.push('偏移抖动');
      if (active.grainDepthJitter > 0) latent.push('深度抖动');
      note('latent', latent);
    }
    function warnings() {
      return [...offsets, ...clamps, ...Array.from(groups.values(), ({role, kind, count, items}) => {
        const lead = '纹理（' + count + ' 支' + role + '）：';
        if (kind === 'missing') return lead + '未能读取纹理图，Grain.png 已留空。请在 Procreate「颗粒」中重新导入原图。';
        const list = [...items].join('、');
        if (kind === 'latent') return lead + list + '已写入，但在「纹理化」下不生效。可在「颗粒」中改用「移动」后试画，纹理会随笔触移动。';
        return lead + list + (kind === 'backup' ? '仅作往返备份，' : '') +
          '未映射到 Procreate 的颗粒设置。请保留原 BRU。' +
          (list.includes('混合模式') ? '可在「颗粒 → 混合模式」中手动调整。' : '');
      })];
    }
    return {record, recordClamp, warnings};
  }

  // Native passthrough runs after scalar reconstruction. Apply a verified
  // scale here, not in eligibleNativeArchive: that original object is also
  // the identity used to recover bundled materials and pair spaced layers.
  function finalPlotLayer(layer, selected) {
    const archive = layer._nativeArchiveRestore;
    const groups = layer._pcScalar && layer._pcScalar.render;
    if (!archive || layer.source !== 'bru' || layer._nativeArchiveBackup?.state.version !== 2 ||
        !Array.isArray(groups) || layer._procreateDualBridge) return layer;
    const conflict = layer._pcPlotConflict || !samePlotControls(layer, selected);
    const record = groups[PC_PLOT_INDEX], restore = layer._pcScalarRestore;
    if (!conflict && ((!layer.scatterOn && record?.scale !== 0) || (record && record.scale === undefined))) return layer;
    try {
      const native = plist.unarchive(archive);
      const model = procreate.nativePlotJitter(native);
      const verified = !conflict && record && record.scale !== undefined &&
        Number.isFinite(restore?.plotJitter) && record.shapeCount === native.shapeCount &&
        record.values[0] === native.plotJitter && record.values[1] === (native.plotJitterLongitudinal ?? null);
      // Older archives contain no choice of coefficient. If even the
      // quantized default differs, keep the actual BRU position, not a
      // guessed multiplier or an inferred longitudinal axis.
      if (!verified && !conflict && (!model.scatterOn || !(model.scatterPct > 0) ||
          model.scatterBothAxes !== layer.scatterBothAxes ||
          projectedScatterPct(model) === layer.scatterPct)) return layer;
      const changes = {};
      for (const key of ['plotJitter', 'plotJitterLongitudinal']) {
        const value = verified ? (restore[key] ?? 0) : procreate.plotJitterForBrush(selected, key === 'plotJitterLongitudinal');
        if (Number.isFinite(value) && value !== (native[key] ?? 0)) changes[key] = value;
      }
      if (Object.keys(changes).length) return {...layer, _nativeThumbnailRestore:null,
        _nativeArchiveRestore:bplist.patchKeyedArchive(archive, changes)};
    } catch (_) { /* Optional hints must not invalidate an otherwise usable archive. */ }
    return layer;
  }
  // 原生 BRU f33 为有符号对比度，0 中性；读取时缺字段的兜底 100 不能
  // 变成 Procreate 满对比度。只标记活跃的独立颗粒，不碰原档、烘焙或休眠层。
  function signedBruGrain(layer, parent) {
    if (layer.source !== 'bru' || !layer.hasTexture || !(layer.textureDepth > 0) ||
        layer._nativeArchiveRestore || layer._carriedProcreateGrain || layer._bruGrainInTip ||
        !Number.isFinite(layer.textureContrast)) return layer;
    // 子笔读取时已合并嵌入和关联记录，并移除 _rawMeta；参数以 f121 为准。
    const fields = (parent && (parent._bruExportSubFieldSet || bruSubFieldNumberSet(parent._rawMeta))) ||
      layer._bruExportFieldSet || bruFieldNumberSet(layer._rawMeta);
    if (!fields) return layer;
    const absent = !fields.includes(33) && layer.textureContrast === 100 && layer._rawState?.textureContrast === 100;
    return {...layer, _bruContrastAbsent:absent};
  }
  function finalPlotBrush(brush) {
    const main = signedBruGrain(finalPlotLayer(brush, brush)), sub = main.dualSubBrush;
    if (!sub) return main;
    const child = signedBruGrain(sub._nativeArchiveRestore ? finalPlotLayer(sub, procreate.secondaryBrush(main)) : sub, main);
    return child === sub ? main : {...main, dualSubBrush:child};
  }

  /** Convert one brush to a Procreate .brush file (zip). */
  function makeProcreateBrush(brush, opts) {
    opts = opts || {};
    const spaced = spacedPairItem(brush, 0, [brush.name], opts, false);
    const grain = procreateGrainReport();
    const writeOpts = {...opts, _onGrainWrite:grain.record, _onSpacingClamp:grain.recordClamp};
    if (spaced) return {bytes:procreate.writeBrush(finalPlotBrush(spaced), writeOpts), name:brush.name || 'brush',
      warnings:brushsetWarnings([spaced]).concat(grain.warnings())};
    const source = brush;
    brush=withExportSettings(brush,opts);
    // 还原优先：源本身就是 Procreate，且没有强制重建时，直接原样打包
    if (opts.fidelity !== false && brush._rawArchive && !opts.forceRebuild) {
      const bytes = procreate.writeBrush(brush, writeOpts);
      const warnings = grain.warnings();
      return { bytes: bytes, name: brush.name || 'brush', passthrough: procreate.unchanged(brush,opts), nativePatched:!procreate.unchanged(brush,opts),
        ...(warnings.length ? { warnings } : {}) };
    }
    let b2 = procreateExportTip(brush, opts, false, source);
    b2 = restoreSharedLinkedBrush(brush, b2, opts);
    const nativeArchive = eligibleNativeArchive(brush, opts, true);
    if (nativeArchive) b2 = Object.assign({}, b2, {_nativeArchiveRestore:nativeArchive,
      _nativeThumbnailRestore:brush._nativeArchiveBackup && nativeArchive === brush._nativeArchiveBackup.archive ? brush._nativeArchiveBackup.thumbnail : null});
    if (nativeArchive && brush.dualSubBrush && b2.dualSubBrush) {
      const childArchive = eligibleNativeArchive(prepareBruForCrossFormat(brush.dualSubBrush),opts,false);
      if (childArchive) b2 = Object.assign({},b2,{dualSubBrush:Object.assign({},b2.dualSubBrush,{_nativeArchiveRestore:childArchive,
        _nativeThumbnailRestore:brush.dualSubBrush._nativeArchiveBackup && childArchive === brush.dualSubBrush._nativeArchiveBackup.archive ? brush.dualSubBrush._nativeArchiveBackup.thumbnail : null})});
    }
    // Carry native field presence through a single .brush just as in a set.
    const bytes = procreate.writeBrush(finalPlotBrush(attachBruFieldSets(b2)), writeOpts);
    const warnings = b2._bruGrainInTip ? ['画世界逐笔尖纹理已合成到形状中，目标软件的混合与深度动态为近似效果'] : [];
    warnings.push(...grain.warnings(), ...goPaintPressureWarnings([b2], opts), ...abrTransferWarnings([b2], 'brush', opts),
      ...kritaFlowWarnings([b2], 'brush', opts), ...bruPcPressureWarnings([b2], 'brush', opts));
    if (b2._sharedSubSizeWarning) warnings.push(b2._sharedSubSizeWarning);
    if (uncertainLibraryGrain(b2)) warnings.push(LIBRARY_GRAIN_WARNING);
    if (b2._unknownBruCanvas) warnings.push('画布混合模式未知或冲突，未按该值设置 Procreate 画布混合');
    if (b2._procreateDualBridge || b2._procreateDualBridgeInvalid) warnings.push('副笔源备份损坏或当前设置已更改，无法安全恢复原副笔；保留当前画世界笔刷内容');
    return { bytes: bytes, name: brush.name || 'brush', warnings };
  }

  /** Convert a whole set to one Procreate .brushset file (zip). */
  /* 【第285轮】前背景色动态选项归一（从 makeProcreateBrushset 提出：同步/异步共用同一口径） */
  function brushsetFgBgDyn(opts) {
    return (opts.fgBgDyn === undefined || opts.fgBgDyn === null || !isFinite(Number(opts.fgBgDyn)))
      ? 0 : Math.max(0, Math.min(1, Number(opts.fgBgDyn)));
  }

  function scalesPair(opts) {
    return Number.isFinite(opts.sizeScale) && opts.sizeScale > 0 && opts.sizeScale !== 1;
  }

  // A global geometry override must not turn a split pair back into three
  // brushes or bake the BRU-specific secondary alpha compensation into Sub01.
  // Check the selected records *before* applying the override, so that an
  // independently edited helper cannot become eligible by masking its edit.
  function spacingPairHelpers(list, opts) {
    const helpers = new Set();
    if (!(opts.spacingOverride > 0) && !scalesPair(opts)) return helpers;
    for (const [i, j] of procreate.nativePairCandidates(list)) {
      const child = list[i].dualSubBrush, helper = list[j];
      // The same file parsed twice isn't one pair. Require the exact linked
      // PNG from this parse, not just matching bytes, names or package IDs.
      if (child.bruUuid === helper.bruUuid && child.pkgId === helper.pkgId &&
          helper._rawState.bruUuid === helper.bruUuid && helper._rawState.pkgId === helper.pkgId &&
          helper._rawTipPng && child._rawTipPng === helper._rawTipPng) helpers.add(j);
    }
    return helpers;
  }

  // Physical BRU links sometimes shrink a 97 px Sub01 to the main 31 px
  // diameter for painting. A global scale must start from each native range,
  // never from that compensated BRU diameter. Require both backups and the
  // original scalar evidence to belong to the same physical layer.
  function verifiedScaleLayer(layer, checkTools) {
    const tip = layer._rawTipPng || layer.tip?.raw;
    const saved = layer._nativeArchiveBackup, ps = layer._pcScalar;
    const owns = data => data && tip && data.buffer === tip.buffer && data.byteOffset >= tip.byteOffset &&
      data.byteOffset + data.byteLength <= tip.byteOffset + tip.byteLength;
    if (!ps?.sizeValid || !ps.spacingValid || !ps.baseline ||
        saved?.state?.version !== 2 || !owns(saved.archive) ||
        !owns(ps.chunk) || util.md5(tip).toUpperCase() !== layer.oldTexId ||
        layer.sizePx !== ps.baseline.sizePx || layer.spacingPct !== ps.baseline.spacingPct) return false;
    const mode = layer.bruDualBlendMode, read = layer._rawState?.bruDualBlendMode;
    const dual = ps.render?.[1], previous = dual?.controls?.[1];
    const names = ir.DUAL_BLEND.BRU_NAMES;
    if (!Number.isInteger(mode) || !names[mode] || names[mode] === 'linearHeight' ||
        !Number.isInteger(previous) || dual.controls[0] !== names[previous] ||
        dual.controls[2] !== layer.bruDualEnabled || (read !== previous && read !== mode) ||
        layer.dualBlendMode !== names[read] || (saved.state.dualMode ?? previous) !== previous) return false;
    try {
      const native = plist.unarchive(saved.archive);
      return (checkTools ? toolArchiveMatches(ps, native) : sameNativeGeometry(native, ps.native)) &&
        native.dualBlendMode === dual.values[0] && (native.dualBlendModeExtended ?? null) === dual.values[1];
    } catch (_) { return false; }
  }

  function spacedNativeLayer(layer, opts, spacedMode) {
    if (!layer._nativeArchiveRestore || !layer._nativeArchiveBackup ||
        layer._nativeArchiveRestore !== layer._nativeArchiveBackup.archive) return null;
    const current = {...layer, _nativeThumbnailRestore:null};
    try {
      const native = plist.unarchive(layer._nativeArchiveRestore);
      const changes = {...spacedMode};
      if (opts.spacingOverride > 0) {
        current.spacingPct = opts.spacingOverride;
        changes.plotSpacing = procreate.plotSpacingForBrush(current);
      }
      // The physical diameter limit depends on plotSpacing. Opening the
      // limit must not wake up a previously clamped maximum. When narrowing
      // it, solve for the same active diameter if it still fits.
      const before = procreate.nativeSizeRange(native);
      if (scalesPair(opts)) {
        const px = procreate.nativeSizeDiameter(before, 1);
        if (!(px > 0 && before.high >= before.low && before.slider <= 1)) return null;
        const limit = procreate.nativeSizeRange({...native, ...changes, maxSize:16}).high;
        const requested = px * opts.sizeScale;
        const target = Math.min(limit * 256, Math.max(0.1, requested));
        const factor = target / px;
        changes.minSize = before.low * factor;
        changes.maxSize = Math.min(limit, before.high * factor);
        const span = changes.maxSize - changes.minSize;
        changes.paintSize = span > 0 ? Math.max(0, Math.min(1, (target / 256 - changes.minSize) / span)) : 1;
        if (requested > target + 0.01) current._spacingClampWarning = '「' + layer.name +
          '」缩放后超出 Procreate 当前间距下的尺寸上限，实际为 ' + Math.round(target * 10) / 10 + ' px';
        current.sizePx = target;
        current._nativeArchiveRestore = bplist.patchKeyedArchive(layer._nativeArchiveRestore, changes);
        return current;
      }
      const after = procreate.nativeSizeRange({...native, ...changes});
      if (after.high > before.high) changes.maxSize = before.high;
      if (after.low > before.low) changes.minSize = before.low;
      if (after.high < before.high) {
        const target = procreate.nativeSizeDiameter(before, 1);
        const limit = 256 * after.high;
        if (target > limit + 0.01) {
          current._spacingClampWarning = '「' + layer.name + '」原笔径 ' + Math.round(target * 10) / 10 +
            ' px 超过 Procreate 新间距下的尺寸上限，实际为 ' + Math.round(limit * 10) / 10 + ' px';
        } else if (before.high * 256 > limit + 0.1) {
          current._spacingClampWarning = '「' + layer.name + '」当前笔径保持不变，新间距下可调上限由 ' +
            Math.round(before.high * 2560) / 10 + ' px 降至 ' + Math.round(limit * 10) / 10 + ' px';
        }
        if (after.high > after.low && before.slider < 1) {
          changes.paintSize = Math.max(0, Math.min(1, (target / 256 - after.low) / (after.high - after.low)));
        }
      }
      current._nativeArchiveRestore = bplist.patchKeyedArchive(layer._nativeArchiveRestore, changes);
      return current;
    } catch (_) { return null; }
  }

  function spacedPairItem(b, i, names, opts, isHelper) {
    const scaling = scalesPair(opts);
    if ((!scaling && !(Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0)) ||
        b.source !== 'bru' || !b.bruUuid || !b._nativeArchiveBackup) return null;
    const nativeOpts = {...opts, spacingOverride:undefined, sizeScale:scaling ? undefined : opts.sizeScale};
    if (!allowNativeProcreateRestore(nativeOpts)) return null;
    if (!isHelper) {
      const sub = b.dualSubBrush, info = b.dualBrush, link = b.bruLinkInfo;
      if (!b.dualOn || !link || !link.enabled || link.primary !== b.bruUuid ||
          !b.pkgId || link.packageId !== b.pkgId || b.bruDualRefUuid !== b.pkgId ||
          !sub || !sub.bruUuid || sub.pkgId !== b.pkgId || !sub._nativeArchiveBackup ||
          (b.embeddedTips && b.embeddedTips.some(t => !t.isSubGrain)) ||
          !info || info.name !== sub.name || info.diameter !== sub.sizePx || info.spacing !== sub.spacingPct ||
          info.useScatter !== sub.scatterOn || info.count !== sub.scatterCount ||
          info.bothAxes !== sub.scatterBothAxes || info.scatterPct !== sub.scatterPct) return null;
    }
    if (scaling) {
      if (!verifiedScaleLayer(b) || (!isHelper && !verifiedScaleLayer(b.dualSubBrush))) return null;
      if (!isHelper && stampTipSignature(b.tip) === stampTipSignature(b.dualTip) &&
          ['paintSize','minSize','maxSize','plotSpacing'].every(k =>
            b._pcScalar.native[k] === b.dualSubBrush._pcScalar.native[k])) return null;
    }
    const spacedMode = {scaling, changes:{}};
    const original = prepareBrushsetItem(b, i, names, nativeOpts, 0, spacedMode);
    const spaced = spacedNativeLayer(original, opts, spacedMode.changes);
    if (!spaced || isHelper) return spaced;
    const child = original.dualSubBrush && spacedNativeLayer(original.dualSubBrush, opts);
    return child ? {...spaced, dualSubBrush:child,
      dualBrush:{...original.dualBrush, spacing:child.spacingPct, diameter:scaling ? child.sizePx : original.dualBrush.diameter}} : null;
  }

  function brushsetItem(b, i, names, opts, fgBgDynOpt, spacingHelpers) {
    return finalPlotBrush(spacedPairItem(b, i, names, opts, spacingHelpers.has(i)) ||
      prepareBrushsetItem(b, i, names, opts, fgBgDynOpt));
  }

  /* 【第285轮】单支笔刷 → brushset 条目（原 makeProcreateBrushset 里 map 回调体的原样搬移） */
  function prepareBrushsetItem(b, i, names, opts, fgBgDynOpt, spacedMode) {
    const source = b;
    b=withExportSettings(b,opts);
    if (fgBgDynOpt > 0) {
      b = Object.assign({}, b, { colorJitterFgBg: fgBgDynOpt, colorDynamicsOn: true });
      /* 原生 Procreate 笔刷带着 _rawArchive 时会走 raw 透传（procreate.writeBrush 里的 unchanged()），
         那样新写入的字段会被原样档案覆盖掉。既然用户明确要求开前背景色动态，就剥掉原始档案强制重建。 */
      delete b._rawArchive; delete b._rawBrushState; delete b._rawGrainState;
    }
    const archiveDisplayName = names[i] === sanitizeName(b.name, i) ? b.name : names[i];
    if (b.name !== names[i]) b = Object.assign({}, b, { name: names[i] });
    /* 【第297轮】源 BRU 的字段存在性随 brushset 一起带走（转回时决定「该不该写」）。 */
    let restored = procreateExportTip(b, opts, false, source);
    restored = restoreSharedLinkedBrush(b, restored, opts);
    const nativeArchive = eligibleNativeArchive(b, opts, true, archiveDisplayName, spacedMode);
    if (nativeArchive) restored = Object.assign({}, restored, {_nativeArchiveRestore:nativeArchive,
      _nativeThumbnailRestore:b._nativeArchiveBackup && nativeArchive === b._nativeArchiveBackup.archive ? b._nativeArchiveBackup.thumbnail : null});
    if (b.dualSubBrush && restored.dualSubBrush &&
        util.brushFingerprint({tip:b.dualTip}) === util.brushFingerprint({tip:b.dualSubBrush.tip})) {
      const child = prepareBruForCrossFormat(b.dualSubBrush);
      const subArchive = eligibleNativeArchive(child, opts, false);
      if (subArchive) restored = Object.assign({}, restored, {dualSubBrush:Object.assign({},restored.dualSubBrush,{_nativeArchiveRestore:subArchive,
        _nativeThumbnailRestore:child._nativeArchiveBackup && subArchive === child._nativeArchiveBackup.archive ? child._nativeArchiveBackup.thumbnail : null})});
    }
    return attachBruFieldSets(restored);
  }

  function goPaintPressureWarnings(list, opts) {
    if (opts && opts.pressure === false) return [];
    const warnings = [];
    for (const secondary of [false, true]) {
      const issues = new Set();
      for (const brush of list) {
        const b = secondary ? brush.dualOn && brush.dualTip && brush.dualSubBrush : brush;
        if (!b || b.source !== 'gopaint' || !b.gopaintProps) continue;
        const {pencilPressureSize:size, pencilPressureAlpha:alpha, pencilPressureFlow:flow} = b.gopaintProps;
        if ((b.pressureSize && size > 0 && size < 100) || (b.pressureOpacity && alpha > 0 && alpha < 100))
          issues.add('尺寸或不透明度压感按百分比近似换算，笔迹可能不同');
        if (b.dynamicsControlFlow === 2) issues.add('独立流量压感未映射，不会合并到不透明度');
        if (size < 0 || alpha < 0 || flow < 0) issues.add('负向压感未按正向开启');
      }
      if (issues.size) warnings.push('天生会画' + (secondary ? '副笔' : '主笔') + ' → Procreate：' + [...issues].join('；') + '。');
    }
    return warnings;
  }

  function brushsetWarnings(list) {
    const warnings = list.map(b => b._sharedSubSizeWarning).filter(Boolean);
    const uncertain = list.filter(uncertainLibraryGrain).length;
    if (uncertain) warnings.push(uncertain + ' 支笔刷：' + LIBRARY_GRAIN_WARNING);
    const clamps = new Set();
    for (const brush of list) {
      for (const layer of [brush, brush.dualSubBrush]) {
        if (layer && layer._spacingClampWarning) clamps.add(layer._spacingClampWarning);
      }
    }
    for (const warning of clamps) warnings.push(warning);
    const unmappedCanvas = list.filter(b => b._unknownBruCanvas).length;
    if (unmappedCanvas) warnings.push(unmappedCanvas + ' 支画世界笔刷的画布混合模式未知或冲突，未按该值设置 Procreate 画布混合');
    const bridgeFallback = list.filter(function (b) { return b._procreateDualBridge || b._procreateDualBridgeInvalid; }).length;
    if (bridgeFallback) warnings.push(bridgeFallback + ' 支笔刷的副笔源备份损坏或当前设置已更改，无法安全恢复原副笔，已保留当前画世界笔刷内容');
    const baked = list.filter(function (b) { return b._bruGrainInTip; }).length;
    if (baked) warnings.push(baked + ' 支画世界笔刷的逐笔尖纹理已合成到形状中，混合与深度动态为近似效果');
    /* 【第232轮】未知字段总量超 4KB/支 安全阀触发时的告警（透传被跳过，字段不随 brushset 保留）。 */
    const skippedUnknown = list.filter(function (b) { return b._rawUnknownSkipped; }).length;
    if (skippedUnknown) warnings.push(skippedUnknown + ' 支笔刷的未知字段总量超过 4KB，已跳过透传（这些字段不随 brushset 保留）');
    return warnings;
  }

  /* 【第285轮】收尾：写 brushset 容器 + 纹理/未知字段告警（原后半段原样搬移） */
  function brushsetPairSummary(bytes, list, skipped, grain, opts) {
    const warnings = [...new Set(brushsetWarnings(list).concat(grain.warnings(), goPaintPressureWarnings(list, opts),
      abrTransferWarnings(list, 'brushset', opts), kritaFlowWarnings(list, 'brushset', opts), bruPcPressureWarnings(list, 'brushset', opts)))];
    if (skipped) warnings.push(skipped + ' 条未改动的拆分副笔已并回对应双笔，不再重复列为独立笔刷');
    return {bytes, count:list.length - skipped, warnings};
  }

  function brushsetFinalize(list, opts) {
    let skipped = 0;
    const grain = procreateGrainReport();
    const bytes = procreate.writeBrushset(list, Object.assign({}, opts, {_onGrainWrite:grain.record, _onSpacingClamp:grain.recordClamp, _onNativePairHelpers:n => { skipped = n; }}));
    return brushsetPairSummary(bytes, list, skipped, grain, opts);
  }

  async function brushsetFinalizeAsync(list, opts, hooks) {
    let skipped = 0;
    const grain = procreateGrainReport();
    const bytes = await procreate.writeBrushsetAsync(list, Object.assign({}, opts, {_onGrainWrite:grain.record, _onSpacingClamp:grain.recordClamp, _onNativePairHelpers:n => { skipped = n; }}), {
      shouldAbort: hooks && hooks.shouldAbort,
      yieldTick: yieldTick
    });
    return brushsetPairSummary(bytes, list, skipped, grain, opts);
  }

  function brushsetDisplayNames(list, opts) {
    const next = util.createExportNamer(60);
    return list.map((b, i) => packDisplayName(b, i, 'procreate', opts, next));
  }

  function makeProcreateBrushset(brushList, opts) {
    return util.withPixelHashCache(function () {
    opts = opts || {};
    // 同一包里重名笔刷：Procreate 里会显示多支同名，用户无法区分，统一去重
    // （#48 WorkBuddy 第106轮：与 ABR/GoPaint 共用大小写折叠和长度上限；原生显示名独立于文件名）
    const names = brushsetDisplayNames(brushList, opts);
    /* 【第208轮】前背景色动态（双色）：opts.fgBgDyn ∈ 0..1。不传/为 0 时行为不变。
       画世界的双色是 App 全局颜色模式（前景/背景色），BRU 里没有笔刷级标记，
       所以这里做成转换选项，而不是从源笔刷自动推断。 */
    const fgBgDynOpt = brushsetFgBgDyn(opts);
    const list = [];
    const spacingHelpers = spacingPairHelpers(brushList, opts);
    brushList.forEach(function (b, i) { list.push(brushsetItem(b, i, names, opts, fgBgDynOpt, spacingHelpers)); });
    return brushsetFinalize(list, opts);
    });
  }

  /* 【第285轮 / 第304轮】可取消的 brushset 整包：逐支 await 且写容器阶段也走 writeBrushsetAsync
     + zip.writeAsync（每支 writeBrush 与 ZIP 条目压缩均可中断），输出与同步版逐字节一致。 */
  async function prepareProcreateSetAsync(brushList, opts, hooks) {
    opts = opts || {};
    hooks = hooks || {};
    const exportCache = new WeakMap();
    const names = brushsetDisplayNames(brushList, opts);
    const fgBgDynOpt = brushsetFgBgDyn(opts);
    const list = [];
    const spacingHelpers = spacingPairHelpers(brushList, opts);
    const total = brushList.length;
    for (let i = 0; i < total; i++) {
      if (hooks.shouldAbort && hooks.shouldAbort()) {
        const err = new Error('已取消');
        err.code = 'ABORTED';
        throw err;
      }
      await yieldTick();
      list.push(util.withPixelHashCache(function () { return brushsetItem(brushList[i], i, names, opts, fgBgDynOpt, spacingHelpers); }, exportCache));
      if (hooks.onBrush) hooks.onBrush(i, total, names[i]);
    }
    return list;
  }

  async function makeProcreateBrushsetAsync(brushList, opts, hooks) {
    const list = await prepareProcreateSetAsync(brushList, opts, hooks);
    return await brushsetFinalizeAsync(list, opts || {}, hooks);
  }

  // Only explicit experimental exports use the creator-distributed 5.4
  // folder layout. Each library is a file, each nonempty set is a folder.
  // Keep source identity for native groups; loose files from the same physical
  // directory belong together even when interleaved.
  function procreateLibraryPlan(list, opts) {
    const sources = opts.librarySources;
    if (!list.length || (sources && sources.length !== list.length)) return { fallback:'缺少笔刷或目录对应关系' };
    const identities = new Map(), books = new Map(), parents = new Set(), rows = [];
    const warnings = new Set(), bookNames = util.createExportNamer(60);
    function safeName(raw, next) {
      const value = util.fileBase(raw, { maxLen:60, collapse:false, fallback:'未分组' });
      const name = next(value.startsWith('.') || /^__MACOSX$/i.test(value) ? '_' + value : value);
      if (name !== raw) warnings.add('已区分重名或规范化不安全的笔刷库及组名。');
      return name;
    }
    // Repeated ABR siblings and BRU sections may have the same displayed
    // name. Recover occurrence IDs without touching the original metadata.
    function origin(brush, path, id) {
      const layout = brush._bruLayout || brush._rawAbrPack;
      if (!layout || (!layout.groups && !layout.groupRuns)) return path.map(() => id);
      if (!identities.has(layout)) {
        const rows = [];
        if (layout.groups) {
          layout.groups.forEach((g, i) => g.sections.forEach((s, j) => {
            for (const k of s.brushes) rows[k] = { path:s.name === null ? [g.name] : [g.name, s.name], ids:[i, j] };
          }));
        } else {
          const stack = [];
          layout.groupRuns.forEach((run, i) => {
            const depth = run.groupPath.length;
            if (depth > stack.length) stack.push(i);
            else stack.length = depth;
            if (run.count) rows.push({ path:run.groupPath, ids:stack.slice() });
          });
        }
        identities.set(layout, rows);
      }
      const item = identities.get(layout)[brush._bruLayout ? brush._bruLayoutIndex : brush._rawAbrIndex];
      return path.map((name, i) => item && item.path[i] === name ? [id, item.ids[i]] : id);
    }
    for (let i = 0; i < list.length; i++) {
      const brush = list[i], meta = sources ? sources[i] : {};
      const native = brushGroupPath(brush);
      const prefix = meta.prefix || [], id = meta.sourceId ?? 0;
      const base = meta.libraryName ? prefix.concat(meta.libraryName) : prefix;
      const path = base.concat(native);
      if (path.length > 2) return { fallback:'路径超过「库 / 组」两层' };
      if (path.some(s => typeof s !== 'string' || !s.trim() || s === '.' || s === '..')) return { fallback:'存在空白或无效组名' };
      const ids = prefix.map(() => null);
      if (meta.libraryName) ids.push(id);
      ids.push(...origin(brush, native, id));
      const parent = JSON.stringify([path[0], ids[0]]);
      if (path.length === 2) parents.add(parent);
      rows.push({ brush, path, ids, parent });
    }
    for (const { brush, path, ids, parent } of rows) {
      const nested = path.length > 0 && parents.has(parent);
      const key = nested ? parent : '';
      if (!books.has(key)) books.set(key, {
        name:safeName(nested ? path[0] : opts.libraryName || 'Procreate 笔刷', bookNames),
        sets:new Map(), next:util.createExportNamer(60), size:0
      });
      const book = books.get(key);
      if (++book.size > 128) return { fallback:'单库超过 128 支' };
      const setKey = JSON.stringify([path, ids]);
      if (!book.sets.has(setKey)) {
        const label = path[nested ? 1 : 0] || '未分组';
        book.sets.set(setKey, { name:safeName(label, book.next), list:[] });
      }
      book.sets.get(setKey).list.push(brush);
    }
    return { books:[...books.values()], warnings };
  }

  async function makeProcreateLibraryAsync(brushList, opts, hooks) {
    opts = opts || {};
    hooks = hooks || {};
    const plan = procreateLibraryPlan(brushList, opts);
    if (plan.fallback) return plan;
    const warnings = plan.warnings, libraries = [];
    let processed = 0, count = 0;
    for (const book of plan.books) {
      const sets = [], all = [], grain = procreateGrainReport();
      for (const set of book.sets.values()) {
        const list = await prepareProcreateSetAsync(set.list, opts, {
          shouldAbort:hooks.shouldAbort,
          onBrush:(i, n, name) => {
            if (hooks.onBrush) hooks.onBrush(processed + i, brushList.length, name);
          }
        });
        sets.push({ name:set.name, list });
        all.push(...list);
        processed += list.length;
      }
      const made = await procreate.writeFolderLibraryAsync(sets, { ...opts, _onGrainWrite:grain.record, _onSpacingClamp:grain.recordClamp },
        { shouldAbort:hooks.shouldAbort, yieldTick });
      if (made.fallback) return { fallback:made.fallback };
      const summary = brushsetPairSummary(made.bytes, all, made.skipped, grain, opts);
      for (const note of made.warnings.concat(summary.warnings)) warnings.add(note);
      libraries.push({ name:book.name, bytes:made.bytes, count:summary.count, sets:sets.length });
      count += summary.count;
    }
    return { libraries, count, warnings:[...warnings] };
  }

  function bytesToB64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  /**
   * Expand a ZIP that is not itself a brush file into a list of brush files.
   * Also supports a bundled CSP decrypted dump: `_decrypted/<name>/<name>.params.json`
   * + `tips/*.png` is matched to a sibling .sut (or exported as its own brush when
   * no .sut is present). Returns { files: [{name, bytes, kind, decrypted?}], skipped, failed, warnings }.
   */
  // A ZIP may contain a Photoshop export and the independent PAT that its
  // Txtr.Idnt refers to. Keep the original ABR bytes for passthrough; hand
  // verified material records to its normal sync/async parse finalizer.
  function parseCompanionPat(bytes, budget) {
    if (bytes.length < 10 || util.ascii(bytes, 0, 4) !== '8BPT' || util.u16(bytes, 4) !== 1) return null;
    const count = util.u32(bytes, 6);
    if (!count || count > 256) return null;
    const records = [];
    let offset = 10;
    for (let index = 0; index < count; index++) {
      if (offset + 16 > bytes.length || util.u32(bytes, offset) !== 1) return null;
      const mode = util.u32(bytes, offset + 4);
      if (mode !== 1 && mode !== 2 && mode !== 3) return null;
      const h = util.u16(bytes, offset + 8), w = util.u16(bytes, offset + 10);
      const units = util.u32(bytes, offset + 12);
      if (!w || !h || units > 4096) return null;
      let at = offset + 16 + 2 * units;
      if (at >= bytes.length) return null;
      at += 1 + bytes[at] + (mode === 2 ? 772 : 0);
      if (at + 8 > bytes.length || util.u32(bytes, at) !== 3) return null;
      const len = util.u32(bytes, at + 4), end = at + 8 + len;
      if (len < 20 || end > bytes.length) return null;
      const area = w * h;
      if (area > budget.pixels) { budget.limited = true; return null; }
      budget.pixels -= area;
      // PAT has no per-record length prefix; ABR's validated reader checks
      // channel bounds, bit depth and PackBits rather than accepting zero fill.
      const record = new Uint8Array((end - offset + 7) & ~3);
      new DataView(record.buffer).setUint32(0, end - offset);
      record.set(bytes.subarray(offset, end), 4);
      const found = abr.splitPatternBlock(record)[0];
      const gray = found?.planes?.gray;
      if (!gray || gray.length !== area) return null;
      if (found.id) records.push({id:found.id, name:found.name, w, h,
        gray, data:record, depth:found.planes.planes?.[0]?.depth || 8});
      offset = end;
    }
    // Photoshop and our own PAT writer can append this preset hierarchy.
    const trailing = bytes.length - offset;
    if (trailing) {
      if (trailing < 12 || util.ascii(bytes, offset, 8) !== '8BIMphry') return null;
      const edge = offset + 12 + util.u32(bytes, offset + 8);
      if (edge !== bytes.length && (edge + 1 !== bytes.length || bytes[edge] !== 0)) return null;
    }
    return records;
  }

  function bindZipCompanionPats(members) {
    const directories = new Map();
    for (const member of members) {
      const kind = member.kind;
      if (kind !== 'pat' && kind !== 'abr') continue;
      const name = member.name.replace(/\\/g, '/'), dir = name.slice(0, name.lastIndexOf('/') + 1);
      if (!directories.has(dir)) directories.set(dir, {abr:[], pat:[]});
      directories.get(dir)[kind].push(member);
    }
    const budget = {pixels:8 * 1024 * 1024, limited:false};
    let bytesLeft = 16 * 1024 * 1024;
    for (const dir of directories.values()) {
      if (!dir.abr.length || !dir.pat.length) continue;
      const bytes = dir.pat.reduce((total, f) => total + f.bytes.length, 0);
      if (bytes > bytesLeft) continue;
      bytesLeft -= bytes;
      const candidates = new Map();
      for (const pat of dir.pat) {
        const entries = parseCompanionPat(pat.bytes, budget);
        if (budget.limited) return; // do not bind a partially indexed directory
        if (!entries) continue;
        for (const entry of entries) {
          if (!candidates.has(entry.id)) candidates.set(entry.id, entry);
          else {
            const previous = candidates.get(entry.id);
            if (previous && (previous.data.length !== entry.data.length ||
                previous.data.some((value, index) => value !== entry.data[index]))) candidates.set(entry.id, null);
          }
        }
      }
      if (candidates.size) for (const member of dir.abr) member.abrCompanionPatterns = candidates;
    }
  }

  function restoreAbrCompanionGrain(result, candidates) {
    if (!candidates || typeof candidates.get !== 'function') return;
    let used = 0, conflict = 0;
    for (const b of result.brushes) {
      if (b.source !== 'abr' || !b.hasTexture || b._patternPixels || !b.textureId) continue;
      const m = candidates.get(b.textureId);
      if (m === null) { conflict++; continue; }
      if (!m || m.id !== b.textureId || !m.gray || m.gray.length !== m.w * m.h) continue;
      b._patternPixels = {w:m.w, h:m.h, mode:1, data:m.gray};
      b._patternRecord = {id:m.id, name:m.name, w:m.w, h:m.h, data:m.data};
      b._patternDepth = m.depth;
      used++;
    }
    if (used) result.warnings.unshift('已按原图案 ID 从压缩包同目录的配套 PAT 补齐 ' + used + ' 支笔刷的纹理；PAT 仍可单独选作笔尖。');
    if (conflict) result.warnings.unshift('同目录 PAT 的图案 ID 有冲突，未为 ' + conflict + ' 支笔刷猜测纹理。');
  }

  /* 跨记录自动匹配 ABR 与 PAT（支持同时拖入、分批追加导入与 ZIP 展开后的散装 PAT）。
     不因大尺寸多图 PAT（如 31×2000×2000）触发小预算而整包放弃；优先按 UUID 匹配，次选无冲突名称。 */
  function matchCompanionPatterns(abrRecords, patRecords) {
    const wantedIds = new Set(), wantedNames = new Set();
    for (const ar of (abrRecords || [])) {
      for (const b of (ar && ar.brushes || [])) {
        if (!b || b.source !== 'abr' || !b.hasTexture) continue;
        if (b.textureId) wantedIds.add(b.textureId);
        if (b.textureName) wantedNames.add(String(b.textureName).trim().toLowerCase());
      }
    }
    if (!wantedIds.size && !wantedNames.size) {
      return { matchedBrushes: 0, linkedBrushes: 0, conflicts: 0, matchedPats: [], touchedAbrs: [] };
    }
    const reader = isNode ? require('./patRead.js') : root.BC.patRead;
    const byId = new Map(), byName = new Map();
    for (const pr of (patRecords || [])) {
      if (!pr || !pr.bytes) continue;
      // 优先使用无 16M 像素硬上限的 patRead 解析，确保 2000x2000×31 等大 PAT 也能完整索引
      let entries = null;
      if (reader && typeof reader.readPat === 'function') {
        try {
          const list = reader.readPat(pr.bytes);
          if (Array.isArray(list) && list.length) {
            entries = list.map(p => ({ id: p.id, name: p.name, w: p.width, h: p.height, gray: p.gray, data: null, depth: 8 }));
          }
        } catch (e) { entries = null; }
      }
      if (!entries) {
        const budget = { pixels: 256 * 1024 * 1024, limited: false };
        entries = parseCompanionPat(pr.bytes, budget);
      }
      if (!entries || !entries.length) continue;
      for (const entry of entries) {
        const nm = String(entry.name || '').trim().toLowerCase();
        if (!wantedIds.has(entry.id) && !(nm && wantedNames.has(nm))) continue;
        const recEntry = { entry, patRecord: pr };
        const sameGray = (a, b) => a && b && a.w === b.w && a.h === b.h && a.gray && b.gray &&
          a.gray.length === b.gray.length && a.gray.every((v, idx) => v === b.gray[idx]);
        if (entry.id) {
          if (!byId.has(entry.id)) byId.set(entry.id, recEntry);
          else {
            const prev = byId.get(entry.id);
            if (prev && !sameGray(prev.entry, entry)) byId.set(entry.id, null);
          }
        }
        if (nm) {
          if (!byName.has(nm)) byName.set(nm, recEntry);
          else {
            const prev = byName.get(nm);
            if (prev && !sameGray(prev.entry, entry)) byName.set(nm, null);
          }
        }
      }
    }
    let matchedBrushes = 0, linkedBrushes = 0, conflicts = 0;
    const matchedPats = new Set(), touchedAbrs = new Set();
    for (const ar of (abrRecords || [])) {
      if (!ar || !Array.isArray(ar.brushes)) continue;
      let arMatched = 0;
      for (const b of ar.brushes) {
        if (!b || b.source !== 'abr' || !b.hasTexture) continue;
        let hit = b.textureId ? byId.get(b.textureId) : undefined;
        if (hit === null) { conflicts++; continue; }
        if (!hit && b.textureName) {
          const nm = String(b.textureName).trim().toLowerCase();
          const nameHit = nm ? byName.get(nm) : undefined;
          if (nameHit === null) { conflicts++; continue; }
          hit = nameHit;
        }
        if (!hit || !hit.entry || !hit.entry.gray || hit.entry.gray.length !== hit.entry.w * hit.entry.h) continue;
        matchedPats.add(hit.patRecord);
        linkedBrushes++;
        if (b._patternPixels) continue; // ABR 已内嵌同图，仅标记 PAT 已配套即可
        const m = hit.entry;
        b._patternPixels = { w: m.w, h: m.h, mode: 1, data: m.gray };
        if (m.data) b._patternRecord = { id: m.id, name: m.name, w: m.w, h: m.h, data: m.data };
        b._patternDepth = m.depth || 8;
        matchedBrushes++;
        arMatched++;
        touchedAbrs.add(ar);
      }
      if (arMatched && Array.isArray(ar.warnings)) {
        const msg = '已自动从配套 PAT 补齐 ' + arMatched + ' 支 ABR 笔刷的纹理。';
        if (!ar.warnings.includes(msg)) ar.warnings.unshift(msg);
      }
    }
    return { matchedBrushes, linkedBrushes, conflicts, matchedPats: Array.from(matchedPats), touchedAbrs: Array.from(touchedAbrs) };
  }

  /* 把用户散装拖入的多文件笔刷自动合并为标准包（如 Procreate 散装 Brush.archive+Shape/Grain、
     SAI2 散装 .ini+.bmp/toolnrm、Krita 散装 .kpp+.pat/.gbr），其它普通文件原样保留。 */
  function mergeLooseSplitFiles(rawItems) {
    const list = Array.isArray(rawItems) ? rawItems : [];
    if (list.length < 2) return { items: list, mergedNotes: [] };
    const consumed = new Set(), out = [], mergedNotes = [];
    const byDir = new Map();
    list.forEach((it, idx) => {
      if (!it || !it.bytes) return;
      const dir = String(it.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (!byDir.has(dir)) byDir.set(dir, []);
      byDir.get(dir).push({ it, idx, lower: String(it.name || '').toLowerCase() });
    });

    // 1) Procreate 散装解包文件：同目录含 Brush.archive + Shape/Grain 图片
    for (const [dir, group] of byDir) {
      const hasArchive = group.some(x => x.lower === 'brush.archive');
      if (!hasArchive) continue;
      const parts = group.filter(x => x.lower === 'brush.archive' || /^(shape|grain)\.(png|jpg|jpeg)$/.test(x.lower) || x.lower === 'thumbnail.png');
      if (parts.length < 2) continue;
      const entries = parts.map(x => ({
        name: x.lower === 'thumbnail.png' ? 'QuickLook/Thumbnail.png' : x.it.name,
        data: x.it.bytes
      }));
      const zipBytes = zip.write(entries);
      const packName = (dir ? dir.split('/').pop() : 'Procreate合并笔刷') + '.brush';
      parts.forEach(x => consumed.add(x.idx));
      out.push({ name: packName, bytes: zipBytes, relDir: dir, mergedKind: 'procreate' });
      mergedNotes.push('已自动合并 Procreate 散装文件为 ' + packName);
    }

    // 2) SAI2 散装多文件：.ini + .bmp 或 toolnrm/brushtex/blotmap/brushform 散装文件
    const saiCandidates = [];
    list.forEach((it, idx) => {
      if (consumed.has(idx) || !it || !it.bytes) return;
      const lower = String(it.name || '').toLowerCase();
      const rel = (it.relDir ? String(it.relDir).replace(/\\/g, '/') + '/' : '') + it.name;
      const relLower = rel.toLowerCase();
      if (/\.ini$/i.test(lower) || /toolnrm/i.test(relLower) || /\b(blotmap|brushtex|brushform|elemap)\b/i.test(relLower) || /\.bmp$/i.test(lower)) {
        saiCandidates.push({ it, idx, lower, rel, relLower });
      }
    });
    const hasSaiConfig = saiCandidates.some(x => /\.ini$/i.test(x.lower) || /toolnrm/i.test(x.relLower));
    const hasSaiImage = saiCandidates.some(x => /\.(bmp|png)$/i.test(x.lower));
    if (hasSaiConfig && hasSaiImage) {
      const entries = [];
      for (const x of saiCandidates) {
        let entryPath = x.rel.replace(/^\/+/, '');
        if (!entryPath.includes('/')) {
          if (/\.ini$/i.test(x.lower)) entryPath = 'init/brushf/' + x.it.name;
          else if (/\.bmp$/i.test(x.lower)) entryPath = 'brushtex/' + x.it.name;
        }
        entries.push({ name: entryPath, data: x.it.bytes });
        consumed.add(x.idx);
      }
      const saiZip = zip.write(entries);
      out.push({ name: 'SAI2_自动合并笔刷.zip', bytes: saiZip, relDir: '', mergedKind: 'sai2' });
      mergedNotes.push('已自动合并 ' + saiCandidates.length + ' 个 SAI2 散装笔刷/纹理文件');
    }

    // 3) 只合并同目录或标准 Krita 资源目录里被预设明确引用的文件。
    for (const [dir, group] of byDir) {
      const presets = group.filter(x => !consumed.has(x.idx) && /\.kpp$/.test(x.lower));
      if (!presets.length) continue;
      const rootDir = dir.replace(/(^|\/)paintoppresets$/i, '');
      const resources = new Map();
      function index(items, role) {
        for (const x of items || []) {
          if (consumed.has(x.idx) || !/\.(pat|gbr|gih|png)$/.test(x.lower)) continue;
          const key = role + '/' + x.it.name;
          resources.set(key, resources.has(key) ? null : x);
        }
      }
      index(group, 'brushes');
      index(group, 'patterns');
      for (const role of ['brushes', 'patterns']) {
        index(byDir.get(rootDir ? rootDir + '/' + role : role), role);
      }
      if (!resources.size) continue;
      const linked = new Map(), kritaKpp = [];
      function link(role, name) {
        const key = role + '/' + name.replace(/\\/g, '/').split('/').pop();
        const x = resources.get(key);
        if (!x) return false;
        linked.set(key, x);
        return true;
      }
      for (const x of presets) {
        let refs;
        try { refs = krita.looseReferences(x.it.bytes); }
        catch (_) { continue; } // 交回普通导入路径显示解析错误
        let found = false;
        for (const name of refs.tips) if (link('brushes', name)) found = true;
        if (refs.pattern && link('patterns', refs.pattern)) found = true;
        if (found) kritaKpp.push(x);
      }
      if (!linked.size) continue;
      const entries = [{ name: 'mimetype', data: util.utf8Encode('application/x-krita-resourcebundle') }];
      const manifestItems = [];
      for (const x of kritaKpp) {
        const p = 'paintoppresets/' + x.it.name;
        entries.push({ name: p, data: x.it.bytes });
        manifestItems.push('<manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="' + p.replace(/"/g, '&quot;') + '"/>');
        consumed.add(x.idx);
      }
      for (const [p, x] of linked) {
        const dirName = p.split('/')[0];
        entries.push({ name: p, data: x.it.bytes });
        manifestItems.push('<manifest:file-entry manifest:media-type="' + dirName + '" manifest:full-path="' + p.replace(/"/g, '&quot;') + '"/>');
        consumed.add(x.idx);
      }
      const manifestXml = '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">' +
        '<manifest:file-entry manifest:media-type="application/x-krita-resourcebundle" manifest:full-path="/"/>' +
        manifestItems.join('') + '</manifest:manifest>';
      entries.push({ name: 'META-INF/manifest.xml', data: util.utf8Encode(manifestXml) });
      const bundleBytes = zip.write(entries);
      out.push({ name: 'Krita_自动合并笔刷.bundle', bytes: bundleBytes, relDir: dir, mergedKind: 'krita' });
      mergedNotes.push('已自动合并 ' + kritaKpp.length + ' 个 Krita 预设与 ' + linked.size + ' 个配套素材');
    }

    const paired = new Map();
    for (const group of byDir.values()) {
      const loose = group.filter(x => !consumed.has(x.idx)).map(x => ({...x, name:x.lower}));
      gimp.pairTools(loose, (tip, tool) => {
        paired.set(tip.idx, tool.it.bytes);
        consumed.add(tool.idx);
      });
    }
    if (paired.size) mergedNotes.push('已配对 ' + paired.size + ' 份 GIMP 工具预设，读取时将核对笔尖名称');
    list.forEach((it, idx) => {
      if (!consumed.has(idx)) out.push(paired.has(idx) ? {...it, gimpTool:paired.get(idx)} : it);
    });
    return { items: out, mergedNotes };
  }

  function expandArchive(zipName, bytes, depth) {
    depth = depth || 0;
    const warnings = [];
    const files = [], direct = [];
    const archiveScope = {}; // 每次解包独立，嵌套 ZIP 也保留各自的来源
    const skipped = [], failed = [];
    const failure = (name, error) => failed.push({name, error: String(error && error.message || error || '无法读取此成员')});
    if (depth > 3) return { files, skipped, failed, warnings: ['压缩包嵌套过深，已停止: ' + zipName] };
    let entries;
    try {
      entries = zip.read(bytes);
    } catch (e) {
      throw new Error('无法解压：' + e.message);
    }
    if (entries.length > 4000) throw new Error('压缩包条目过多');

    // ---- pre-scan CSP decrypted dumps ----
    const groups = new Map(), invalidSidecars = new Set();
    for (const entry of entries) {
      if (entry.dir) continue;
      const norm = entry.name.replace(/\\/g, '/');
      if (!/\.params\.json$/i.test(norm)) continue;
      const parts = norm.split('/');
      const idx = parts.lastIndexOf('_decrypted');
      if (idx < 0) continue;
      const groupRoot = parts.slice(0, idx + 2).join('/'); // .../_decrypted/<name>
      let data, meta;
      try {
        data = entry.data();
        meta = JSON.parse(util.utf8Decode(data));
        if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('CSP 配套参数不是有效的对象');
      } catch (e) {
        invalidSidecars.add(entry);
        failure(entry.name, e);
        continue;
      }
      const leaf = parts[idx + 1];
      if (!leaf || idx + 2 >= parts.length) continue;
      const metaSut = typeof meta.sut === 'string' ? meta.sut.replace(/\\/g, '/').split('/').pop().toLowerCase() : '';
      const names = new Set([leaf.toLowerCase()]);
      if (/\.sut$/.test(metaSut)) names.add(metaSut.slice(0, -4));
      groups.set(groupRoot, { jsonBytes: data, tipsByName: new Map(), meta,
        directory: parts.slice(0, idx).join('/'), leaf, names });
    }
    for (const entry of entries) {
      if (entry.dir) continue;
      const norm = entry.name.replace(/\\/g, '/');
      for (const [groupRoot, grp] of groups) {
        if (!norm.startsWith(groupRoot + '/')) continue;
        const rel = norm.slice(groupRoot.length + 1);
        let data;
        try { data = entry.data(); } catch (e) { break; }
        grp.tipsByName.set(rel, data);
        break;
      }
    }
    const groupPayload = function (grp) {
      const mats = Array.isArray(grp.meta.materials) ? grp.meta.materials : [];
      const tips = mats.map(function (m) {
        const prev = m && m.previews && m.previews[0];
        if (!prev || !prev.file) return null;
        const f = String(prev.file).replace(/^\/+/, '');
        const hit = grp.tipsByName.get(f);
        return hit ? bytesToB64(hit) : null;
      });
      return {
        json: grp.jsonBytes,
        tips: tips,
        name: (typeof grp.meta.brush_name === 'string' ? grp.meta.brush_name.trim() : '') || grp.leaf
      };
    };
    const usedGroups = new Set();
    const sutItems = [];
    function bindDecryptedGroups(sameDirectory) {
      const key = (directory, name) => (sameDirectory ? directory + '\0' : '') + name;
      const sutCounts = new Map(), byKey = new Map();
      for (const info of sutItems) {
        if (info.item.decrypted) continue;
        const k = key(info.directory, info.base);
        sutCounts.set(k, (sutCounts.get(k) || 0) + 1);
      }
      for (const group of groups.values()) {
        if (usedGroups.has(group)) continue;
        for (const name of group.names) {
          const k = key(group.directory, name);
          if (byKey.has(k)) byKey.set(k, null);
          else byKey.set(k, group);
        }
      }
      // A sidecar must uniquely name this SUT, and the reverse must also hold.
      // Resolve sibling pairs before a unique cross-directory legacy fallback.
      let ambiguous = false;
      for (const info of sutItems) {
        if (info.item.decrypted) continue;
        const k = key(info.directory, info.base), group = byKey.get(k);
        if (group === undefined) continue;
        if (!group || [...group.names].reduce((n, name) => n + (sutCounts.get(key(group.directory, name)) || 0), 0) !== 1) {
          ambiguous = true;
          continue;
        }
        info.item.decrypted = groupPayload(group);
        usedGroups.add(group);
      }
      return ambiguous;
    }

    const gimpTools = [];
    for (const entry of entries) {
      if (entry.dir || invalidSidecars.has(entry)) continue;
      const lower = entry.name.toLowerCase();
      const parts = lower.split(/[\\/]/);
      const base = parts.pop();
      if (parts.includes('__macosx') || lower.endsWith('.ds_store')) continue;
      if (!base || base.startsWith('.')) continue;
      // decrypted dump internal files belong to a group, not standalone brushes
      let inGroup = null;
      for (const groupRoot of groups.keys()) {
        if (entry.name.replace(/\\/g, '/').startsWith(groupRoot + '/')) { inGroup = groupRoot; break; }
      }
      if (inGroup) {
        // handled below via the sut match / virtual entry
        continue;
      }
      let data;
      try {
        data = entry.data();
      } catch (e) {
        failure(entry.name, e);
        continue;
      }
      if (lower.endsWith('.gtp')) {
        gimpTools.push({name:entry.name, bytes:data});
        continue;
      }
      const kind = detect(entry.name, data);
      // A README bundled with sets can mention ".brushlibrary" without
      // containing a preset. Do not change standalone Painter XML handling.
      if (kind === 'painter' && lower.endsWith('.xml') && !painterLibraryXml(data) &&
          (/\.brushlibrary$/i.test(zipName) || entries.some(e => !e.dir && /\.(brush|brushset|brushlibrary)$/i.test(e.name)))) {
        skipped.push(entry.name);
        continue;
      }
      if (kind) {
        const item = { name: entry.name, bytes: data, kind, archiveScope };
        if (kind === 'sut') {
          const parts = entry.name.replace(/\\/g, '/').split('/');
          const leaf = parts.pop();
          sutItems.push({ item, directory: parts.join('/'), base: leaf.toLowerCase().replace(/\.sut$/, '') });
        }
        files.push(item);
        direct.push(item);
        continue;
      }
      if (zip.isZip(data)) {
        if (depth >= 3) {
          failure(entry.name, '压缩包嵌套过深，未展开这个成员');
          continue;
        }
        // The outer directory was readable. An invalid child archive is
        // not a reason to discard its intact siblings.
        try {
          const inner = expandArchive(entry.name, data, depth + 1);
          const childPath = entry.name + ' / ';
          inner.files.forEach(f => files.push({ ...f, name: childPath + f.name }));
          inner.skipped.forEach(s => skipped.push(childPath + s));
          inner.failed.forEach(f => failure(childPath + f.name, f.error));
          inner.warnings.forEach(w => warnings.push(w));
        } catch (e) { failure(entry.name, e); }
        continue;
      }
      skipped.push(entry.name);
    }

    if (gimpTools.length) {
      const used = new Set();
      gimp.pairTools(direct.concat(gimpTools), (tip, tool) => {
        if (tip.kind !== 'gbr' && tip.kind !== 'gih') return;
        tip.gimpTool = tool.bytes;
        used.add(tool);
      });
      for (const tool of gimpTools) if (!used.has(tool)) skipped.push(tool.name);
      if (used.size < gimpTools.length) warnings.push('部分 GIMP 工具预设没有唯一的同目录同名笔尖，已跳过这些预设。');
    }
    bindZipCompanionPats(direct);
    bindDecryptedGroups(true);
    if (bindDecryptedGroups(false))
      warnings.push('压缩包里的同名 CSP 笔刷和配套素材无法唯一对应，已分开载入，没有猜测配对。');

    // decrypted dumps without a matching .sut become brushes of their own
    for (const [groupRoot, grp] of groups) {
      if (usedGroups.has(grp)) continue;
      const payload = groupPayload(grp);
      files.push({
        name: groupRoot + '/' + (payload.name || 'csp') + '.params.json',
        bytes: grp.jsonBytes,
        kind: 'csp-decrypted',
        decrypted: payload
      });
    }

    if (!files.length) {
      warnings.push(/\.brushlibrary$/i.test(zipName) ? unknownLibrary :
        '压缩包里没有找到可识别的笔刷文件（支持 .abr/.tpl/.bru/.brush/.brushset，或包含 .sut + _decrypted 的压缩包）');
    } else if (skipped.length) {
      warnings.push('压缩包内 ' + skipped.length + ' 个不相关文件已忽略（' + skipped.slice(0, 3).join(', ') + '…）');
    }
    return { files, skipped, failed, warnings };
  }

  /* 把双笔刷的第二支笔尖按 alpha 合成进主笔尖（近似，非 PS 的双笔尖混合算法） */
  function bakedTipFor(brush, opts) {
    opts = opts || {};
    let tip = tipToRGBA(brush, { resolveOpaqueBru: true }) || synthTip(brush, 256, opts);
    if (opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data) && opts.noDualBake !== true) {
      tip = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy);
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

  function gimpStamp(brush, opts, preset) {
    const b = withSizeAndSpacing(brush, opts);
    const stamp = withTipRGBA(preset ? {...b, angle:0, roundness:100} : b, opts,
      {transform:true, fit:true, maskOnly:true});
    return preset ? {...stamp, angle:b.angle, roundness:b.roundness} : stamp;
  }

  /** Convert one brush to a GIMP .gbr file (8-bit gray tip). */
  function makeGbr(brush, opts) {
    opts = opts || {};
    // 还原优先：源就是 .gbr 时直接原样输出
    if (brush._rawKind === 'gbr' && brush._rawFile && (!brush._gimpTool || opts.gimpPreset) && nativeGimpTipFits(brush, opts.maxTipSize) && rawBrushUnchanged(brush, opts)) {
      return { bytes: new Uint8Array(brush._rawFile), count: 1, passthrough: true,
        ...(opts.gimpPreset && brush._gimpTool ? {toolPreset:brush._gimpTool} : {}) };
    }
    const b2 = gimpStamp(brush, opts, opts.gimpPreset);
    const label = gimp.resourceName(brush.name, false);
    const name = opts.gimpPreset && opts.gimpNamer ? opts.gimpNamer(label) : label;
    const result = { bytes: gimp.writeGbr(Object.assign({}, b2, { name })), count: 1 };
    if (opts.gimpPreset) result.toolPreset = gimp.writeToolPreset(name, b2);
    return result;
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

  function prepareIbisPaintBrush(brush, opts, includeTexture, warnings) {
    const source = withExportSettings(brush, opts);
    const textureOnly = !source.tip && source._ipvMeta && source._ipvMeta.artType === 4;
    // 爱笔思画有原生 initialAngle，但无独立圆度/固定翻转字段：只烘焙圆度与镜像，保留 angle 由原生字段表达（并避免合成圆头双重旋转）。
    const b = textureOnly ? Object.assign({}, source)
      : Object.assign(withTipRGBA(Object.assign({}, source, { angle: 0 }), opts, { dual: !opts.noDualBake, transform: true }), { angle: source.angle });
    if (!textureOnly && opts.kind !== 'texture') tuneIbisInk(source, b, opts, warnings);
    // A solid mask converted to white RGBA still represents full coverage.
    if (brush.tip && brush.tip.data && !brush.tip.rgba) b.tip.alphaMask = true;
    if ((includeTexture || textureOnly) && b.hasTexture) {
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
    const bytes = ibispaint.writeIpv(b, Object.assign({}, opts, { maxSize: maxSize }));
    return { bytes: bytes, count: 1, ext: '.ipv', warnings: warnings };
  }

  function makeIbisPaintPack(brushList, opts) {
    opts = opts || {};
    const maxSize = Math.min(opts.maxTipSize || 2048, 512);
    const warnings = [];
    const pack = ibispaint.writeIpvPack(brushList, Object.assign({}, opts, { maxSize: maxSize }), function (brush) {
      return prepareIbisPaintBrush(brush, opts, true, warnings);
    });
    if (pack.textureCount > 0) {
      warnings.push('爱笔思画 .ipv 导出已将 ' + pack.textureCount + ' 份自定义纹理保存为独立图案作品：请先在爱笔思画中打开纹理作品并返回图库完成注册，再在笔刷纹理中选用。');
    }
    return Object.assign({}, pack, { warnings: warnings });
  }

  /** Convert one brush to a MyPaint .myb file. */
  function makeMyb(brush, opts) {
    opts = opts || {};
    // 还原优先：源就是 .myb 时原样输出
    if (brush._rawMyb && brush._rawMyb.length && rawBrushUnchanged(brush, opts)) {
      return { bytes: new Uint8Array(brush._rawMyb), count: 1, passthrough: true };
    }
    const b = withExportSettings(brush, opts);
    // MYB stores parameterized dabs; it cannot carry the baked image here.
    const bytes = mypaint.writeMyb(b, opts);
    return { bytes: bytes, count: 1 };
  }

  /** One brush -> Krita .kpp (best-effort preset). */
  function makeKpp(brush, opts) {
    const b2 = withTipRGBA(withExportSettings(brush, opts), opts);
    return { bytes: krita.writeKpp(b2), count: 1, warnings:abrTransferWarnings([brush], 'kpp', opts) };
  }

  /** Brush list -> one GIMP .gih pipe. */
  function makeGih(brushList, opts) {
    opts = opts || {};
    // 还原优先：整组来自同一个 .gih 时原样输出
    const rawGroup = brushList.length && brushList[0]._rawGroup;
    if (rawGroup && rawGroup.count === rawGroup.declaredCount && rawGroup.count === brushList.length &&
        (opts.name === undefined || String(opts.name).trim() === rawGroup.name) &&
        brushList.every((b, i) => b._rawKind === 'gih' && b._rawGroup === rawGroup && b._rawGroupIndex === i)) {
      if ((!brushList[0]._gimpTool || opts.gimpPreset || brushList.length > 1) &&
          brushList.every(b => nativeGimpTipFits(b, opts.maxTipSize) && rawBrushUnchanged(b, opts))) {
        return { bytes: new Uint8Array(rawGroup.bytes), count: brushList.length, passthrough: true,
          ...(opts.gimpPreset && brushList[0]._gimpTool ? {toolPreset:brushList[0]._gimpTool} : {}) };
      }
      if ((!opts.gimpPreset || brushList.length > 1) && !brushList[0]._gimpTool && Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0) {
        const spacingOnly = {...opts, spacingOverride: undefined};
        const limit = Math.max(1, Math.min(2048, opts.maxTipSize || 2048));
        if (brushList.every(b => b.tip && Math.max(b.tip.w, b.tip.h) <= limit && rawBrushUnchanged(b, spacingOnly))) {
          const bytes = gimp.patchGihSpacing(rawGroup, opts.spacingOverride);
          if (bytes) return { bytes, count: brushList.length };
        }
      }
    }
    const preset = opts.gimpPreset && brushList.length === 1;
    const list = brushList.map(b => gimpStamp(b, opts, preset));
    const label = gimp.resourceName((opts.name && String(opts.name).trim()) || (rawGroup && rawGroup.name) ||
      (list.length && list[0].name) || 'brushconv', true);
    // A real multi-cell pipe is one tool. Do not assign the first cell's
    // global settings to the other cells when rebuilding a native group.
    const name = preset && opts.gimpNamer ? opts.gimpNamer(label) : label;
    const warnings = [];
    /* 【第189轮】单支笔刷 + 开启散布 → 用「同一个笔尖的 N 个偏移副本」当 pipe 的 cell，
       并把 sel0 写成 random。依据 GIMP 2.10 `app/core/gimpbrushpipe.c`：
       PIPE_SELECT_RANDOM 的实现是 `g_random_int_range(0, rank[i])`，即每次落笔随机挑一个
       cell。配套 .gtp 直接控制位置抖动，不再叠加偏移副本。
       注意 pipe 永远是**一支**笔刷（select_brush 在内部 N 个 cell 之间切换），所以这里只
       在单支导出时启用——多支笔刷各自成文件由 makeGihFiles 负责。 */
    if (!preset && list.length === 1 && list[0] && list[0].scatterOn && Number(list[0].scatterPct) > 0) {
      const cells = gimp.scatterCells(list[0], opts);
      if (cells && cells.length > 1) {
        warnings.push('GIH：散布用「' + cells.length + ' 个偏移副本 + 随机选取」表达（单独 GIH 无工具级位置抖动参数）；' +
          '笔刷在 GIMP 里的显示尺寸会变成放大后的 cell 尺寸');
        return {
          bytes: gimp.writeGih(cells, name, { sel: 'random' }),
          /* count 是「笔刷数」不是 cell 数：散布 pipe 在 GIMP 里仍然是一支笔刷 */
          count: 1,
          cells: cells.length,
          scatterPipe: true,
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
    const result = { bytes: gimp.writeGih(list, name), count: list.length, warnings: warnings };
    if (preset) result.toolPreset = gimp.writeToolPreset(name, list[0]);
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
    for (const [pipe, selected] of grouped) {
      const byIndex = selected.slice().sort((a, b) => a._rawGroupIndex - b._rawGroupIndex);
      if (pipe.count === pipe.declaredCount && byIndex.length === pipe.count && byIndex.every((b, i) => b._rawGroupIndex === i)) {
        complete.set(pipe, byIndex);
      } else {
        warnings.push('GIH「' + (pipe.name || '未命名') + '」：笔尖只选了部分或源管道不完整，已按所选笔尖单独导出；不保留原管道的随机、顺序或笔压/倾斜切换。');
      }
    }
    for (const b of (brushList || [])) {
      const pipe = pipeOf(b);
      const members = complete.get(pipe);
      if (members && emitted.has(pipe)) continue;
      if (members) emitted.add(pipe);
      const made = makeGih(members || [b], opts);
      const name = members ? (opts.name || pipe.name || b.name) : b && b.name;
      const uniq = nextName(sanitizeName(String(name || 'brush'), 0, true));
      files.push({ name: uniq, bytes: made.bytes, scatterPipe: !!made.scatterPipe,
        ...(made.toolPreset ? {toolPreset:made.toolPreset} : {}) });
      if (made.warnings && made.warnings.length) for (const w of made.warnings) if (warnings.indexOf(w) < 0) warnings.push(w);
    }
    return { files: files, count: files.length, warnings: warnings };
  }

  /** Brush list -> Corel Painter .brushcategory XML (heuristic). */
  function makePainter(brushList, opts, name) {
    const painter = isNode ? require('./painterlib.js') : root.BC.painterlib;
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
        const prepared = withTipRGBA(settings, opts || {}, { nativeGeometry: true });
        return withFixedTipFlips(prepared);
      } catch (e) { return source; }
    });
    try {
      return { bytes: painter.writeLibrary(list, name || 'BrushConv'), count: list.length };
    } catch (e) {
      return { bytes: genericBrush.writePainter(list, name || 'BrushConv'), count: list.length };
    }
  }

  /* 第189轮：这里原本还有一份 `makeMdp(brushList, opts, name)`（走 genericBrush.writeMdp）。
     函数声明提升让下面那份覆盖了它，这一份永远不可达，属死代码——已删除。
     真正生效的实现见下方「One brush -> MediBang .mdp material」。 */

  /** One brush -> .ipcfg JSON (ibisPaint-style config exchange). */
  function makeIpcfg(brush) {
    return { bytes: genericBrush.writeIpcfg(brush), count: 1 };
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
    let tip = tipToRGBA(brush, { maskOnly: flags.maskOnly, resolveOpaqueBru: true }) || synthTip(flags.transform || flags.nativeGeometry
      ? Object.assign({}, brush, { angle: 0, roundness: 100 }) : brush, 256, opts);
    // 目标格式没有"双笔刷"时：把第二支笔尖按 alpha 混合进主笔尖，保留大致外观
    if (flags.dual !== false && opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data)) {
      tip = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy);
    }
    const limit = Math.max(1, Math.min(2048, opts.maxTipSize || 2048));
    if (flags.transform) tip = bakeTipTransform(tip, brush);
    let w = tip.w, h = tip.h, rgba = tip.rgba;
    const maxSide = Math.max(w, h);
    let target = null;
    if (flags.fit && brush.sizePx) target = Math.max(1, Math.min(limit, Math.round(brush.sizePx)));
    if (target && maxSide !== target) {
      const sc = target / maxSide;
      const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
      rgba = png.resize(rgba, w, h, nw, nh);
      w = nw; h = nh;
    } else if (maxSide > limit) {
      const sc = limit / maxSide;
      const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
      rgba = png.resize(rgba, w, h, nw, nh);
      w = nw; h = nh;
    }
    return Object.assign({}, brush, { tip: { w, h, rgba } });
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
    const b = withExportSettings(brush, opts);
    const b2 = withTipRGBA(b, opts, { transform:true, fit:true });
    const warnings = [];
    const shaped = Number.isFinite(b.roundness) && b.roundness !== 100;
    const editedTip = b.tip && b._prbrTipState !== util.brushFingerprint({tip:b.tip});
    const needsHead = editedTip || (shaped && (!b._rawPrbrProps || b.tip)) || (b.tip && (b.flipX || b.flipY));
    let headPng, embedded;
    if (needsHead) {
      // Keep the angle and softness as editable parameters. Render only
      // fixed shape geometry into the bitmap, on a centered square canvas.
      const tip = withTipRGBA({...b, angle:0, roundness:100, hardness:1}, opts, {transform:true, maskOnly:true}).tip;
      const mask = infpainter.headMask(tip, b.roundness, opts.maxTipSize);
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
    for (const b of list) {
      // The MDP stores pixels only. Apply geometry once, including to synthetic tips.
      const b2 = withTipRGBA(withExportSettings(b, opts), opts, { transform:true, fit:true });
      const name = nextName(sanitizeName(b2.name || 'material', 0));
      chunks.push({ name: name + '.mdp', data: medibang.writeMdp(b2) });
    }
    /* 第165轮：.mdp 是「材质/图章文档」，XML 只带图像宽高，不存任意笔刷参数；
       parseMdp 回读时 sizePx 由裁切后的位图反推、spacingPct 固定 25。
       互转时这些值每跳都会重置，必须明确告知。 */
    const warnings = ['MDP：MediBang 材质文件只保存笔尖图像，不保存尺寸、间距、流量等笔刷参数；再导入时会按位图重新推算并重置为默认值'];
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
    if (opts?.noTextureBake === true) return null;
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

  function makeMediBangIniPack(brushList, opts) {
    opts = opts || {};
    // 保证每支都有笔尖（程序笔刷也转成位图笔刷，否则缺少 .bs 脚本无法被 MediBang 识别）
    const list = (brushList || []).map(function (b) {
      try { return withTipRGBA(withExportSettings(b, opts), opts || {}, { transform: true }); } catch (e) { return b; }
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
    return Object.assign({}, made, { warnings: (made.warnings || []).concat(medibangWarnings(anyTexture)) });
  }

  /** Build a MediBang Paint brush package: black-shape tip PNG + Brush2.ini entry.
      Install: copy the PNG into %LOCALAPPDATA%\\Medibang\\CloudAlpaca\\brush_bitmap\\
      and append the ini snippet to Brush2.ini, then restart MediBang. */
  function makeMediBangBrush(brush, opts) {
    opts = opts || {};
    /* 用原始 brush 走 textureGray 收口（含 BRU 的 ptN 内置纹理补位）。*/
    const tex = medibangTexturePng(brush, opts);
    brush = withExportSettings(brush, opts);
    const b2 = withTipRGBA(brush, opts, { transform: true, fit: true, maskOnly: true });
    const w = b2.tip.w, h = b2.tip.h;
    const rgba = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      rgba[i * 4] = 0; rgba[i * 4 + 1] = 0; rgba[i * 4 + 2] = 0;
      rgba[i * 4 + 3] = b2.tip.rgba[i * 4 + 3];
    }
    const pngBytes = medibangIni.encodeBitmap(b2, {w, h, rgba});
    const base = 'bc_' + String(brush.name || 'brush').replace(/[^A-Za-z0-9\u4e00-\u9fff_-]+/g, '_').slice(0, 40) + '_' + Date.now().toString(36);
    const pngName = base + '.png';
    const EOL = '\n';
    const EOL_CRLF = String.fromCharCode(13) + String.fromCharCode(10);
    const opacity = medibangIni.unitText(brush.opacity, 1);
    const warnings = medibangWarnings(tex);
    const width = medibangIni.exportWidth(brush.sizePx, 40, warnings);
    const section = '[' + (opts.index === undefined ? 100 : opts.index) + ']' + EOL +
      'name=' + (brush.name || 'brush') + EOL +
      'type=bitmap' + EOL +
      'group=-1' + EOL +
      'width=' + width + EOL +
      'min=' + medibangIni.unitText(brush.minSizeRatio, 0) + EOL +
      'opacity=' + opacity + EOL +
      'pSize=' + (pressureSizeOn(brush) ? 'true' : 'false') + EOL +
      'pAlpha=' + (brush.pressureOpacity ? 'true' : 'false') + EOL +
      'cloudId=-1' + EOL +
      'cloudUuid=' + EOL +
      'bitmapFile=' + pngName + EOL +
      'option=' + medibangIni.exportSpacing(brush.spacingPct, warnings) + EOL + 'option2=0' + EOL + 'option3=50' + EOL;
    const readme = [
      'MediBang Paint 笔刷安装说明',
      '1. 把 ' + pngName + ' 复制到 brush_bitmap 目录（%LOCALAPPDATA%\\Medibang\\CloudAlpaca\\brush_bitmap\\）',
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
$png = Get-ChildItem (Join-Path $PSScriptRoot 'brush_bitmap') -Filter *.png | Select-Object -First 1
if (-not $png) { Write-Host 'missing brush_bitmap/*.png'; exit 1 }
Copy-Item $png.FullName (Join-Path $dst 'brush_bitmap') -Force
$ini = Join-Path $dst 'Brush2.ini'
if (-not (Test-Path $ini)) { New-Item -ItemType File -Path $ini | Out-Null }
$text = Get-Content $ini -Raw -Encoding UTF8
if ($null -eq $text) { $text = '' }
$max = 0
foreach ($m in [regex]::Matches($text, '(?m)^\[(\d+)\]')) { $n = [int]$m.Groups[1].Value; if ($n -gt $max) { $max = $n } }
$next = $max + 1
$snip = Get-Content (Join-Path $PSScriptRoot 'Brush2.ini.snippet.txt') -Raw -Encoding UTF8
$snip = [regex]::Replace($snip, '^\[\d+\]', '[' + $next + ']')
$snip = [regex]::Replace($snip, '(?m)^bitmapFile=.*$', 'bitmapFile=' + $png.Name)
Add-Content -Path $ini -Value $snip -Encoding UTF8
Write-Host ('installed section [' + $next + '] bitmap: ' + $png.Name)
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
    const adjusted = withExportSettings(brush, opts);
    const img = withTipRGBA(adjusted, Object.assign({}, opts, { maxTipSize: maxTip }), { transform: true, maskOnly: true }).tip;
    return {
      bytes: png.encode(img.w, img.h, png.toMaskRgba(img.rgba)),
      w: img.w, h: img.h,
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

  /* 程序化颗粒（确定性噪声）：用于把"纹理/颗粒"烘焙进笔尖，或在 Procreate 里生成 Grain.png */
  function grainValue(x, y, seed) {
    let h = (x * 374761393 + y * 668265263 + seed * 2147483647) ^ 0x5bf03635;
    h = (h ^ (h >> 13)) * 1274126177;
    h = h ^ (h >> 16);
    return ((h >>> 0) % 1000) / 999;
  }

  /* ---------- 纯像素笔尖变换、双笔烘焙与纹理/颗粒烘焙（委托至 core/tip-bake.js，第470轮拆分） ---------- */
  const tipBakeMod = isNode ? require('./tip-bake.js') : root.BC.tipBake;
  const tipBakeHelpers = tipBakeMod.create({ ir, hsjModel, sampleBilinear, grainValue, textureGray });
  const { bakeTipTransform, dualBlendCode, tipAlphaStats, bakeDualTip, grainNoise, bakeTextureIntoRGBA, bakeGrainIntoRGBA } = tipBakeHelpers;

  /* ---------- 报告、安装脚本与对照页（委托至 core/convert-report.js，第469轮拆分） ---------- */
  const convertReportMod = isNode ? require('./convert-report.js') : root.BC.convertReport;
  const reportHelpers = convertReportMod.create({
    util, png, hsjModel, zip, abr, tpl, procreate, bru, mypaint, krita, medibang, gobrush, sai2,
    pressureSizeOn, abrTaperFade, bruTaperLength, rawBrushUnchanged, nativeGimpTipFits, rawSutGroup, sutPatchGroup, sutRibbonLoss, withExportSettings, resolveDualInfo, flowCurveInfluence,
    builtinTipKey, synthTip, BRU_AUTO_SPACING_PCT, BRU_MIN_SPACING_PCT,
    bruIndependentTexture, textureGray, usesBruDabTexture, dualBlendCode, abrDualBlendName, dualNeedsPair, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus,
    goPaintEditableForeignTip, editableAbrComputedMain, goPaintNativeDualStructureCandidate
  });
  const { makeInstallScripts, conversionStatus, buildCompareHtml, tipSourceAudit, tipSourceHint, canvasBlendReport, abrTransferWarnings, kritaFlowWarnings, bruPcPressureWarnings, brushLossReport } = reportHelpers;

  function makeTipPngPack(brushList, opts) {
    opts = opts || {};
    const zipMod = isNode ? require('./zip.js') : root.BC.zip;
    const entries = [];
    const nextName = util.createExportNamer(120);
    brushList.forEach(function (b, i) {
      const made = makeTipPng(b, opts);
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
    entries.push({ name: '说明.txt', data: util.utf8Encode(lines.join('\n')) });
    const adjusted = brushList.map(function (b) { return withExportSettings(b, opts); });
    entries.push({ name: '笔刷参数.txt', data: util.utf8Encode(brushParamText(adjusted)) });
    entries.push({ name: '笔刷参数.json', data: util.utf8Encode(JSON.stringify(adjusted.map(function (b) {
      const info = brushParamInfo(b); const obj = {}; for (const k in info) obj[k] = info[k] === '' ? null : info[k]; return obj;
    }), null, 2)) });
    return { bytes: zipMod.write(entries), count: brushList.length };
  }

  /** Brush list -> Krita resource bundle (.bundle) with GBR tips + presets. */
  function makeKritaBundle(brushList, opts) {
    const list = (brushList || []).map(function (source) {
      const b = Object.assign({}, withExportSettings(source, opts));
      b._kritaPattern = b.hasTexture && !(opts && opts.noTextureBake === true) ? textureGray(b) : null;
      if (b.dualOn && b.dualTip) b.tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: 100 }), opts);
      // The pixel engine compresses Y before rotation via its Ratio
      // option. Keep the full mask and bake only the mirrors. Retained
      // Color Smudge presets use their original engine controls.
      if (b.tip && !(b._rawXml && (!opts || (opts.fidelity !== false && !opts.forceRebuild)))) {
        const smudge = b.source === 'krita' && b.paintop === 'colorsmudge';
        b.tip = bakeTipTransform(tipToRGBA(b, { resolveOpaqueBru: true }),
          {...b, angle:0, roundness:smudge ? b.roundness : 100});
        if (smudge) b.roundness = 100;
        b.flipX = false; b.flipY = false;
      }
      return b;
    });
    const made = krita.writeBundle(list, opts || {});
    made.warnings = (made.warnings || []).concat(abrTransferWarnings(list, 'kbundle', opts));
    return made;
  }

  /* 源有纹理引用却拿不到纹理像素（画世界内置材质 / Procreate 内置 Grain 等）时，
     SAI2 只会静默不写 brushtex。打包与「自动写入 SAI2 文件夹」两条路都要如实报告，
     否则桌面端用户完全看不到这条警告。 */
  function sai2TextureWarnings(list, opts) {
    if (opts && opts.noTextureBake) return [];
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
    const warnings = [];
    const list = (brushList || []).map(function (source) {
      const b = withExportSettings(source, opts);
      try {
        let tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: 100 }), opts || {});
        let flatTex = false;
        let synthTipUsed = false;
        if (blankSai2Tip(tip)) {
          tip = synthTip(Object.assign({}, b, { roundness: 100, angle: 0 }), 256, opts || {});
          synthTipUsed = true;
          warnings.push((b.name || '未命名') + '：源笔尖是空白占位图，已按硬度/圆度合成 SAI2 形状（原自动笔刷参数无法完整还原）');
        }
        /* SAI2 的 brushtex 是纹理素材原图，反相由工具参数 texinvf 决定（toolnrm 里会写）。
           这里若把 textureInverted 烘焙进 BMP，回读时解析器又会带着 texinvf=1 再烘焙一次，
           导出→导入→再导出就在「正/反」之间无限震荡；SAI2 里也会双重反相。 */
        const texSource = Object.assign({}, b, { textureInverted: false });
        let texture = !(opts && opts.noTextureBake) && b.hasTexture ? textureGray(texSource) : null;
        if (flatSai2Texture(texture)) {
          texture = null;
          flatTex = true;
          warnings.push((b.name || '未命名') + '：纹理是纯色图，已跳过 brushtex（纯色纹理在 SAI2 里不产生质感）');
        }
        const out = Object.assign({}, b, { tip: { w: tip.w, h: tip.h, rgba: tip.rgba }, _sai2Texture: texture });
        /* 幂等：占位图这批笔刷的硬度是「合成出来」的，不是外格式原生字段。INI 写侧
           （sai2.js EdgeHardness）按 nativeSource+moved 判定，本就只对外格式来源省键，
           合成路径若也省掉，回读后该笔刷变成 SAI2 原生来源、第二轮会补写 EdgeHardness，
           于是 导出→导入→再导出 出不了逐字节收敛（第163轮定点用例 118 项）。 */
        if (synthTipUsed) out._sai2SynthTip = true;
        if (flatTex) out._sai2FlatTexture = true;
        return withFixedTipFlips(out);
      } catch (e) { return b; }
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
    if (outcome.route === 'noEffect') return prefix + '静态合成未改变导出的笔尖图像，未保留原来的独立副笔。';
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

  function hasTipPixels(tip) {
    const n = tip && tip.w * tip.h;
    return !!(n > 0 && ((tip.rgba && tip.rgba.length >= n * 4) ||
      (!tip.rgba && tip.data && tip.data.length >= n * (tip.bpp || 1))));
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
    if (brush.dualOn || brush.dualSubBrush || brush.flipX || brush.flipY || brush.flipXJitter || brush.flipYJitter ||
        brush.bruRotationMode || brush.dynamicsControlAngle || brush.dynamicsControlRoundness ||
        brush.angleJitterDeg > 0 || brush.roundnessJitterPct > 0 ||
        opts?.grainMode === 'tip' || opts?.prop18) return false;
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
    return !!procedural || brush.source === 'krita' || brush.source === 'csp' ||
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
    const maxShape = Math.max(1, Math.min(2048, opts.maxTipSize || opts.tipSize || 2048));
    const maxGrain = Math.max(1, Math.min(2048, opts.maxTextureSize || 2048));
    if ([brush.tip, brush.dualTip, brush.dualSubBrush.tip].some(img => Math.max(img.w, img.h) > maxShape) ||
        [brush.grain, brush.dualSubBrush.grain].some(img => img && Math.max(img.w, img.h) > maxGrain)) return null;
    const base = brush.gopaintPropBase;
    const baseline = {...brush, name:base.name, spacingPct:base.spacingPct};
    // 原有改名/主间距规则不变；新的例外只接受明确改过的副笔方向。
    if (brush._rawBrushState === util.brushFingerprint(baseline)) return {};
    return goPaintSubFollowOnly(brush, baseline, opts);
  }

  /** 天生会画（GoPaint）原生 .gobrush：ZIP含独立shape/grain、内嵌资源及快照。 */
  function makeGoPaintBrush(brush, opts) {
    opts = opts || {};
    const fileName = (sanitizeName(brush.name || 'brush', 0) || 'brush') + '.gobrush';
    // 还原优先：源就是 .gobrush 时原样输出
    if (brush._rawGobrush && brush._rawGobrush.length && opts.grainScale === undefined &&
        rawBrushUnchanged(brush, opts) && opts.noTextureBake !== true) {
      return noteGoPaintDual({ bytes:new Uint8Array(brush._rawGobrush), fileName, uuid:brush.gopaintUuid, count:1, passthrough:true },
        brush, goNativeDualOutcome(brush, 'passthrough'));
    }
    /* 【第303轮】改过参数的原生 .gobrush 优先原位改写：未改笔尖/纹理图且未 forceRebuild 时，
       直接原位改写主 brush_<uuid>.info 里的 0xb0 参数块与 0xc0 属性块，逐字节保住 0xd0
       高分辨率资源载荷、副笔刷 .info、滑块上下限元数据（0x15）与原 UUID，不再整份重建。 */
    const goBase = brush.source === 'gopaint' && brush.gopaintProps && brush.gopaintPropBase;
    const canPatchNative = !!(
      brush._rawGobrush && brush._rawGobrush.length &&
      !opts.forceRebuild && opts.fidelity !== false &&
      opts.noTextureBake !== true && opts.grainMode !== 'tip' &&
      !brush.textureInverted &&
      (goBase && goBase.angle !== undefined || !brush.angle) &&
      (goBase && goBase.roundness !== undefined || brush.roundness === undefined || brush.roundness === 100) &&
      (!brush._rawTipState || brush._rawTipState === util.brushFingerprint({ tip: brush.tip })) &&
      (!brush._rawGrainState || brush._rawGrainState === util.brushFingerprint({ grain: brush.grain }))
    );
    if (canPatchNative) {
      const patched = gobrushWrite.makeGobrush(brush, Object.assign({}, opts, { _patchNative: true }));
      if (patched && patched.nativePatched) {
        return noteGoPaintDual({ bytes:patched.bytes, fileName, uuid:patched.uuid, count:1, nativePatched:true,
          ...(patched.warnings && patched.warnings.length ? { warnings:patched.warnings } : {}) },
          brush, goNativeDualOutcome(brush, 'patch'));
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
    const foreignGraph = goPaintEditableForeignTip(brush, opts);
    const keepGraph = foreignGraph || !!goBase;
    const tipOpts = {...opts, maxTipSize:opts.maxTipSize || 2048};
    // GoPaint writes coverage, not a colored Shape. An explicit native
    // BRU RGB-to-alpha switch makes RGB part of that coverage. Use the
    // verified mask path (including the all-black RGB/alpha fallback)
    // only for an ordinary single tip, not inverse/dual or return assets.
    const explicitBruRgb = brush.source === 'bru' && brush.bruShapeRgbOpacity === true &&
      !brush.bruShapeInverted && !brush.dualOn && !brush._carriedProcreateGrain && !brush._nativeArchiveBackup;
    const tipFlags = {transform:!keepGraph, nativeGeometry:keepGraph, maskOnly:explicitBruRgb};
    let b2, dualOutcome;
    if (brush.dualOn) {
      const main = withTipRGBA(brush, tipOpts, {...tipFlags, dual:false});
      if (opts.dualBake === false || opts.noDualBake === true) {
        b2 = main;
        dualOutcome = {route:'main',reason:'disabled'};
      } else if (!hasTipPixels(brush.dualTip)) {
        b2 = main;
        dualOutcome = {route:'main',reason:'missing-tip'};
      } else {
        b2 = withTipRGBA(brush, tipOpts, tipFlags);
        dualOutcome = goPaintDualDelta(main.tip, b2.tip);
        if (dualOutcome.reason === 'empty') b2 = main;
      }
    } else b2 = withTipRGBA(brush, tipOpts, tipFlags);
    // transform:true 已把固定镜像烘进像素；清掉字段，防止 writer 再写 shapeFlipX/Y 造成二次翻转。
    if (!keepGraph) {
      const bakedFlip = !!(b2.flipX || b2.flipY);
      b2 = Object.assign({}, b2, { flipX: false, flipY: false, _gopaintBakedFlipSource: bakedFlip || undefined });
    }
    if (goBase && !keepGraph) b2 = Object.assign({}, b2, { angle: 0, roundness: 100 });
    const texture = opts.noTextureBake === true ? null : textureGray(b2);
    if (texture && (!b2.grain || b2.textureInverted)) {
      const rgba = new Uint8Array(texture.w * texture.h * 4);
      for (let i = 0; i < texture.gray.length; i++) rgba.set([texture.gray[i], texture.gray[i], texture.gray[i], 255], i * 4);
      b2 = Object.assign({}, b2, { grain: { w: texture.w, h: texture.h, rgba: rgba } });
    }
    b2 = Object.assign({}, b2, { hasTexture: !!brush.hasTexture && opts.noTextureBake !== true && (!!texture || opts.grainMode === 'tip') });
    if (b2.source === 'abr') b2 = angleControlAliases(b2);
    const made = gobrushWrite.makeGobrush(b2, opts, foreignGraph);
    const nativeWarnings = rebuildingNative ? ['天生会画：改过参数的原生 .gobrush 会整份重建——' +
      '容器内原始资源（brush_*.info 原始载荷、高分辨率 shape/grain）不保留，' +
      (made.nativeSizeRangeRetained ? '保留了原生尺寸滑块范围，' : '尺寸滑块范围采用兼容重建的默认范围，') +
      'UUID 会换新（App 里会多一支）；' +
      '只想保原样请不改参数直接导出，或用「原样导出」'] : null;
    const out = { bytes: made.bytes, fileName:fileName, uuid:made.uuid, count: 1 };
    if (nativeWarnings) out.warnings = nativeWarnings.concat(made.warnings || []);
    else if (made.warnings && made.warnings.length) out.warnings = made.warnings;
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
    if (rawGroup && opts.grainScale === undefined && opts.noTextureBake !== true &&
        rawGroup.count === brushList.length && groupName === rawGroup.name &&
        brushList.every(function (b, i) { return b._rawGoGroup === rawGroup && b._rawGoIndex === i && rawBrushUnchanged(b, opts); })) {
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

  function uniqueNames(brushes) {
    // #48（WorkBuddy 第106轮）：统一去重口径——大小写折叠（Windows/PS 文件名与预设名大小写不敏感，
    // 'ABC'/'abc' 会互相覆盖导致预设与采样错位）；加后缀后复核 60 字符上限。
    const nextName = util.createExportNamer(60);
    return brushes.map((b, i) => nextName(sanitizeName(b.name, i)));
  }

  const api = { bruGroupPrefixesSupported:true, bruMultiParentSupported:true, planBruGrouping, groupBrushBuckets, detect, parseFile, restoreHsjTips, restoreProcreateBundled, builtinTipKey, expandArchive, matchCompanionPatterns, mergeLooseSplitFiles, synthTip, selectAbrPatterns, makeBru, makeBruPack, makeBruPackAsync, burntOutlineCandidate, expandBurntOutlineVariants, makeBruDualPair, buildBruDualPairBrushes, dualNeedsPair, bruCompactSource, bruCompactFallback, bruCompactFallbackStatus, makeAbrPack, makeAbrPackAsync, makeTplPack, makeUdongmanPack, makeUdongmanSutPack, makeUdongmanMtdPack, parseMtd, makeAbrPassthrough, makePatternFile, makeTexturePng, textureGray, textureKey, mergePatternFiles, grainNoise, bakeGrainIntoRGBA, bakeTextureIntoRGBA, makeInstallScripts, brushLossReport, buildCompareHtml, tipSourceAudit, tipSourceHint, brushParamInfo, brushParamText, parseFileAsync, makeProcreateBrush, makeProcreateBrushset, makeProcreateBrushsetAsync, makeProcreateLibraryAsync, makeGbr, makeMyb, makeIbisPaintIpv, makeIbisPaintPack, makeGih, makeGihFiles, makePainter, makeMdp, makeMediBangBrush, makeMediBangIniPack, makeIpcfg, makePrbr, packPrbrFiles:infpainter.writePack, makeGoPaintAbr, makeGoPaintBrush, makeGoPaintSet, makeGoPaintGroup, makeSai2Files, makeSai2Pack, makeKritaBundle, makeTipPng, makeTipPngPack, tipToRGBA, bakeTipTransform, sanitizeName, uniqueNames, extLabel };
  api.abrGroupPrefixesSupported = true;
  api.abrMaxGroupDepth = abrMaxGroupDepth;
  /* 写出口统一过一遍数值卫生（见 sanitizeBrushNumbers）。包装不改变函数签名：
     数组入口逐支处理，单支入口直接处理，字节/字符串入口原样放行。
     只有真的钳制过才替换参数并附加 warnings，合法样本走原路径零影响。 */
  const GUARDED_WRITERS = ['makeBru', 'makeBruPack', 'makeBruPackAsync', 'makeBruDualPair', 'makeAbrPack', 'makeAbrPackAsync', 'makeTplPack',
    'makeUdongmanPack', 'makeUdongmanSutPack', 'makeUdongmanMtdPack', 'makePatternFile', 'makeTexturePng',
    'makeProcreateBrush', 'makeProcreateBrushset', 'makeProcreateBrushsetAsync', 'makeProcreateLibraryAsync', 'makeGbr', 'makeMyb', 'makeIbisPaintIpv', 'makeIbisPaintPack', 'makeKpp', 'makeGih', 'makeGihFiles',
    'makePainter', 'makeMdp', 'makeMediBangBrush', 'makeMediBangIniPack', 'makeIpcfg', 'makePrbr',
    'makeGoPaintAbr', 'makeGoPaintBrush', 'makeGoPaintSet', 'makeGoPaintGroup',
    'makeSai2Files', 'makeSai2Pack', 'makeKritaBundle', 'makeTipPng', 'makeTipPngPack'];
  /* 【第198轮】画世界 BRU 的 f123 存的是「1 - 界面纹理深度」（真机：f123=0.21 ↔ 界面 79%，见 makeBru 注释），
     bru.js 读出的 textureDepth 是这个原始值，BRU→BRU 往返要靠它原样写回。
     但其它格式把 textureDepth 当「深度」用：画世界官方「小方块/网点」这类笔刷 f123 缺省(=0，界面 100%)，
     转出去成了深度 0，纹理整张丢掉，只剩一个实心圆糊成一坨。
     所以只在**非 BRU 写出口**换算成界面深度，并标记纹理按画布坐标采样（Procreate 写成「纹理化」）。 */
  const BRU_WRITERS = ['makeBru', 'makeBruPack', 'makeBruPackAsync', 'makeBruDualPair'];
  function prepareBruForCrossFormat(brush) {
    if (!brush || typeof brush !== 'object' || brush instanceof Uint8Array) return brush;
    if (brush.source !== 'bru') return brush;
    let out = brush;
    if (brush.hasTexture && !brush._bruDepthAsUi) {
      const raw = Number(brush.textureDepth);
      out = Object.assign({}, brush, {
        textureDepth: 1 - (Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0),
        textureCanvasSpace: true
      });
      // Validate before converting the BRU depth scale. Rebase the snapshot
      // only when the source pixels and texture settings are still intact.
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
  for (const writerName of GUARDED_WRITERS) {
    const fn = api[writerName];
    if (typeof fn !== 'function') continue;
    const crossFormat = BRU_WRITERS.indexOf(writerName) < 0;
    api[writerName] = function (first) {
      const args = Array.prototype.slice.call(arguments);
      if (crossFormat) {
        if (Array.isArray(first)) first = first.map(prepareBruForCrossFormat);
        else first = prepareBruForCrossFormat(first);
        args[0] = first;
      }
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
        if (!crossFormat && b && (nativeArchiveUntouched(b) ||
            (b._pcNativeArchiveEligible && b._pcNativePairState === util.brushFingerprint(b)))) {
          clean._pcNativeArchiveEligible = true;
          clean._pcNativePairState = util.brushFingerprint(clean);
          if (writerName === 'makeBruDualPair') {
            try {
              if (nativePairScaleClamp(b, clean)) guardedScalePairs.add(clean);
            } catch (_) { /* Incomplete original evidence: keep the ordinary guarded export. */ }
          }
        }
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


