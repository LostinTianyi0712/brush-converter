﻿﻿/* 画世界Pro .bru container + Brush protobuf reader/writer */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const ir = isNode ? require('./ir.js') : root.BC.ir;
  const png = isNode ? require('./png.js') : root.BC.png;
  function decodeBrushImage(bytes) {
    const jpeg = isNode ? require('./jpeg.js') : root.BC.jpeg;
    return jpeg && jpeg.isJpeg(bytes) ? jpeg.decode(bytes) : png.decode(bytes);
  }

  const MAGIC = 'hsjbru';

  // Android 3.4.5 dual-brush menu order. Native exports establish f122:
  // normal omits it (0); changing only to Hard Mix adds d0 07 08 (122 = 8).
  const DUAL_BLEND_NAMES = ir.DUAL_BLEND.BRU_NAMES;
  const PRO_DUAL_BLEND_NAMES = ir.DUAL_BLEND.PROCREATE_NAMES;
  function dualBlendName(value) {
    return DUAL_BLEND_NAMES[value];
  }
  function dualBlendValue(value, fallback) {
    return ir.DUAL_BLEND.toBruCode(value, fallback);
  }
  const PRO_DUAL_BLEND_UNMAPPED = ir.DUAL_BLEND.PROCREATE_UNMAPPED_BRU;
  function dualBlendUnmappedName(code) {
    const n = Number(code);
    if (!Number.isInteger(n) || n < 0 || n >= PRO_DUAL_BLEND_NAMES.length) return null;
    return PRO_DUAL_BLEND_UNMAPPED.indexOf(n) >= 0 ? PRO_DUAL_BLEND_NAMES[n] : null;
  }

  /* ---------- protobuf primitives ---------- */
  /* Varint for protobuf uint64. No BigInt / BigInt literals: must stay
     parseable by Chrome 61 (ES2017). Negative numbers are encoded as their
     two's-complement 64-bit value (always 10 bytes), matching protobuf. */
  function encVarint(v) {
    if (v >= 0 && v <= Number.MAX_SAFE_INTEGER) {
      const out = [];
      while (v >= 128) { out.push((v % 128) | 0x80); v = Math.floor(v / 128); }
      out.push(v);
      return out;
    }
    // unsigned 64-bit halves
    let lo, hi;
    if (v >= 0) {
      lo = v % 4294967296;
      hi = Math.floor(v / 4294967296);
    } else {
      const neg = -v; // v >= -Number.MAX_SAFE_INTEGER
      const negLo = neg % 4294967296;
      const negHi = Math.floor(neg / 4294967296);
      lo = negLo === 0 ? 0 : 4294967296 - negLo;
      hi = (4294967296 - negHi - (negLo === 0 ? 0 : 1)) % 4294967296;
    }
    const out = [];
    for (;;) {
      const more = hi !== 0 || lo > 0x7f;
      out.push((lo & 0x7f) | (more ? 0x80 : 0));
      lo = ((lo >>> 7) | ((hi & 0x7f) << 25)) >>> 0;
      hi = hi >>> 7;
      if (!more) break;
    }
    return out;
  }
  // 画世界Pro 3.0 双笔刷引用消息模板（取自真实双笔刷 BRU 的 f121；只替换前两个 UUID）
  const DUAL_LINK_TEMPLATE_B64 = 'CiRlMjliODQwOS1iNTE0LTRjODgtYTY0Ny05NDVkNDg0NGI1MzkSJGU1MjJjYTczLWE0NWItNDM1OC1hMmNlLTdlZGNjYTA2YzUxYRoG5bmy5p+TIglpY29ucy95emIoATIFcHQxMzI6BXBzMTE2RR6FB0JNAACwQV0AAIA/ZQAA+kNtAACAP3X1KNw+gAGAgID4//////8BjQEK16M9mAEBrQEAALRCtQEAAIA/vQEAAIA/xQEAAAA/zQEAAIA/1QG4HgU+4AEB6AEB+AEBiAL3//////////8BmALp//////////8BoAIBqAIfyAIB0gIAiAMBlQPMzEw+qAMVwAMByAMB1QMAAMA/2AMCiAQB0AQB3QQAAABB5QQBAABB7QQAAIA/9QQAAIA/+AQBjQUAAIA/kAWs4Lj4//////8BmAUBoAUN0AUBiAYBoAYBrQYAAIA/mAcCwgcWOWU0dXJaWkhTNmFsUlpKVThtb1FHQdAHAd0HUrheP4AIAZ0IAACAP6UIAAC0Q70IAACAP8UImpkZP+gIAYUJAACAP5AJAfUJAAC0Qg==';
  function dualLinkTemplate() {
    const bin = isNode ? new Uint8Array(Buffer.from(DUAL_LINK_TEMPLATE_B64, 'base64')) : (function () { const s2 = atob(DUAL_LINK_TEMPLATE_B64); const out = new Uint8Array(s2.length); for (let i = 0; i < s2.length; i++) out[i] = s2.charCodeAt(i); return out; })();
    return bin;
  }

  function tag(field, wt) { return encVarint(field * 8 + wt); }
  function fVarint(field, v) { return tag(field, 0).concat(encVarint(v)); }
  function fF32(field, v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, true);
    return tag(field, 5).concat(Array.from(b));
  }
  function fBytes(field, bytes) {
    return tag(field, 2).concat(encVarint(bytes.length), Array.from(bytes));
  }
  function u8arr(arr) { return new Uint8Array(arr); }

  /* 【第232轮·field-matrix】BRU 已知字段号白名单 = 写侧（buildMetadata 里 fVarint/fF32/fBytes(N,)
     的静态扫描，89 个）∪ 读侧（pushBrush 里 o[N] 的静态扫描）——来源与明细见
     _probe/field-matrix/extract.js（_probe/field-matrix/report.md §5 D 表）。
     白名单之外的字段号视为「未知字段」：解析时保留原始 wire 字节（tag+payload，_rawUnknown），
     重建写 meta 时原样追加，不再静默丢弃（f54 作者署名 199 支、f128 引擎 148 支、f107 108 支…）。
     新增已知字段后请同步更新此表（extract.js 可重新生成）；漏了也不会写坏——buildMetadata
     会跳过本次已写出的字段号，不会重复。 */
  const BRU_KNOWN_FIELDS = new Set([
    1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
    28, 29, 30, 31, 32, 33, 35, 36, 37, 41, 42, 43, 44, 47, 49, 50, 51, 56, 57, 58, 59, 60, 61, 62, 63, 64,
    65, 66, 67, 74, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 90, 92, 93, 94, 95, 96, 97, 99, 100, 101, 103,
    104, 105, 106, 107, 108, 109, 115, 117, 118, 119, 120, 121, 122, 123, 125, 126, 127, 129, 130, 131, 132,
    134, 135, 136, 137, 138, 139, 143, 144, 145, 156, 157, 158, 159, 160, 161, 162, 163
  ]);

  // The engine distinguishes missing fields from explicit defaults on
  // procedural nibs. Keep the native omissions observed in the source.
  const NATIVE_TIP_DEFAULT_FIELDS = [4, 23, 29, 32, 51, 65, 80, 101, 115, 119, 129];

  /* ---------- metadata builder (validated against 画世界Pro Android) ---------- */
  function buildMetadata(b) {
    const parts = [];
    const omitted = new Set((b.noShape || b.bruBuiltinTipRef) && Array.isArray(b._bruProceduralOmissions) ? b._bruProceduralOmissions : []);
    /* 【第297轮（作者：Lead）】「源里本来没有的字段」——brushset 往返时存在 brushConvBruExtra 里的源字段集合，
       convert 侧算出 absent 表传进来。原生语义是「不写 = App 取缺省」，而这些字段的缺省值恰好不是
       parse 侧的兜底值（f35 缺省 0 vs 兜底 51、f33 缺省 0 vs 兜底 100），凭空写出来就会把
       纹理的明暗差压平（第296轮真机 C 组实测「均匀色块」的直接原因之一）。 */
    const absent = new Set(Array.isArray(b._bruAbsentFields) ? b._bruAbsentFields : []);
    const nameBytes = util.utf8Encode(b.name || 'brush');
    parts.push(u8arr(fBytes(1, util.utf8Encode(util.uid()))));   // ID
    parts.push(u8arr(fBytes(2, util.utf8Encode(b.pkgId || util.uid())))); // PKGID
    parts.push(u8arr(fBytes(3, nameBytes)));                    // NAME
    if (!omitted.has(4)) parts.push(u8arr(fBytes(4, util.utf8Encode('icons/yzb')))); // ICONPATH
    parts.push(u8arr(fVarint(5, 1)));                           // ISVISIBLE
    // f6 = TEXTUREASSET：引用 App 内置纹理库的资源 id（真机导出样本里是 pt24=沙纸）。
    // 只写 f28 开关不带 id，App 拿空纹理渲染 → 笔迹几乎不出墨；带上 id 才会按文档空间采样颗粒。
    if (b.texAssetId) parts.push(u8arr(fBytes(6, util.utf8Encode(String(b.texAssetId)))));
    /* 【第206轮 R204-02（作者：Claude）】noShape = 不带笔尖图、用 App 程序化圆头（画世界官方「小方块」
       单支 450B 变体无 f7/f31，图长为 0xFFFFFFFF；整包原生条目使用零图长。 */
    if (!b.noShape) parts.push(u8arr(fBytes(7, util.utf8Encode(b.texId))));     // MASKTEXPATH (image id)
    /* 第181轮：f119（双笔刷开关）改为**无条件显式写出**。
       以前只在「内嵌副笔」分支里写，单笔/烘焙后的笔刷根本没有这个字段，App 走缺省值；
       而 Procreate 双笔转出来的笔刷笔尖里已经烘了一层副笔，缺省值把双笔打开就变成
       同一笔落两次墨（黄土笔刷实测的「重影」）。
       判定：确实挂着副笔（内嵌 PNG 或引用 UUID）且没被显式关掉，才写 1，其余写 0。 */
    const dualFlag = (!!(b.bruDualSubBrush || b.bruDualRefUuid) && b.bruDualEnabled !== false) ? 1 : 0;
    /* 【第297轮】存在性：源里没 f119 的记录（副笔子消息就是）不再补 0。
       dualFlag=1（确实挂着副笔）时照旧无条件写，保留第181轮防重影的约定。 */
    if (dualFlag || (!absent.has(119) && !omitted.has(119))) parts.push(u8arr(fVarint(119, dualFlag)));
    const size = Math.max(1, Math.min(5000, b.sizePx || 100));
    const maxSize=Math.max(size,b.maxSizePx||500);
    /* 【第192轮】minSizeRatio 不能写 0。
       真实画世界原生 BRU 里 f50（MINWIDTHPERCENT）从不出现 0：实测「压感硬圆.bru」
       是 0.033（f9=1px / f8=30px）、双笔样本是 0.5。而 Procreate 里 dynamicsPressureSize=1
       的笔刷会算出 minSizeRatio=0（例如「吹石-圆笔 润」），照原样写就是 f9=0、f50=0——
       App 侧把 0 视作「未设置最小宽度」退回默认值，压感就表现为不生效。
       0.01（1% 宽度）在视觉上仍是完全收尖，但不会再撞到这个边界值。
       注意只钳下限，无压感的笔刷（minSizeRatio=1）不受影响。 */
    /* 【第192轮调查结论·暂不钳制】曾尝试把 minSizeRatio=0 钳到 0.01（依据：真实画世界 BRU
       的 f50 从不出现 0）。实测会破坏既有约定「仅透明度压感不得变成大小压感」
       （fidelity 用例锁着），且无法在 App 端证实 0 会被当成无效值，故退回原样写出。
       若要再动，必须先拿到「同一支笔刷在画世界原生导出」的 BRU 做字段级对照。 */
    const minSize = Math.max(0, Math.min(1, b.minSizeRatio === undefined ? 1 : b.minSizeRatio));
    const opacity = Math.max(0, Math.min(1, b.opacity === undefined ? 1 : b.opacity));
    const minOp = Math.max(0, Math.min(1, b.minOpacityRatio === undefined ? 1 : b.minOpacityRatio));
    parts.push(u8arr(fF32(8, size)));                           // WIDTH
    const nativeWidth = b._bruNativeSmallWidth;
    const smallWidth = Number.isFinite(nativeWidth) && nativeWidth >= 0 && nativeWidth <= 5000 ? nativeWidth : size * minSize;
    parts.push(u8arr(fF32(9, smallWidth)));                     // SMALLWIDTH
    if (!b.bruLegacyMinWidth) parts.push(u8arr(fF32(50, minSize))); // MINWIDTHPERCENT
    parts.push(u8arr(fF32(11, 1)));                             // MINWIDTH
    parts.push(u8arr(fF32(12, maxSize)));                      // MAXWIDTH
    parts.push(u8arr(fF32(13, opacity)));                       // ALPHA
    /* 【第192轮】SMALLALPHA（零压感 alpha）只在**完全没有压感**时才写。
       证据：用户提供的同一支笔刷「调前 / 调后」两个画世界原生导出对照——
         调前（无压感）：有 f14 = 0.13，没有 f36、没有 f47
         调后（开了大小压力 + 传递）：**f14 消失**，多出 f36=1、f47=1
       其它真实样本一致：双笔样本 f47=1 且没有 f14；压感硬圆/硬圆（都没有 f47）都有 f14=0.13。
       所以 f14 是「没有压力动态时」的最小 alpha 落值；一旦开了 f36/f47，App 自己按压力
       曲线算 alpha，此时再写 f14 会让它变成固定下限、把压力效果压平——这正是用户反馈的
       「Procreate 转画世界后不透明度不对」。
       0.13 是画世界写这个字段时的默认值（两个真实样本一致）。 */
    const sizePressOn = !!(b.pressureSize === undefined ? b.pressure : b.pressureSize);
    const transferOn = !!b.pressureOpacity;
    /* 【第194轮】f14 = 面板「最小不透明度」百分比 / 100（**绝对值，不乘 opacity**），
       与压感开关无关，为 0 时 App 直接省略。证据（_probe/pressure193）：
         s7 最小不透明度 0%  → 无 f14（此时 f36=1、f47=1 都开着）
         s8 最小不透明度 50% → f14=0.5（f36/f47 仍开着）
         s10 同一支 f13=0.8、f14=0.5 且面板显示 50% → 证伪「f14 = opacity × 最小不透明度」
       第192轮「开压感就不写 f14」是从「该笔刷最小不透明度恰好 0%」误推出来的相关性；
       那条结论在 0%/未设置场景下依然成立，故默认值路径原样保留：
         · 0 < minOp < 1（用户/来源明确设过）→ 写标定值 minOp；
         · minOp = 0 → 省略（App 行为）；
         · minOp = 1（默认，未设置）→ 沿用第192轮逻辑：只在完全无压感时写 0.13。
       这样 Procreate「最小不透明度 30%」这类笔刷转过去不再被丢掉，既有输出不变。 */
    if (Number.isFinite(b.bruSmallAlpha)) {
      if (b.bruSmallAlpha > 0 || (b.bruSmallAlpha === 0 && b._bruKeepZeroSmallAlpha === true)) {
        parts.push(u8arr(fF32(14, Math.min(1, b.bruSmallAlpha))));
      }
    } else if (minOp > 0 && minOp < 1) parts.push(u8arr(fF32(14, minOp)));   // SMALLALPHA（显式最小不透明度，面板绝对值）
    else if (minOp >= 1 && !sizePressOn && !transferOn) parts.push(u8arr(fF32(14, 0.13))); // 无压感默认落值
    else if (minOp >= 1) parts.push(u8arr(fF32(14, 1)));                    // 【第195轮】有压感 + 面板 100%（旧版省略 → App 显示 0%）
    /* f16：原生样本（官方小方块、塑形扁刷 160+ 份标定件）一律 0xFF000000（黑）；旧写法固定 -1（白）。
       只有内置纹理引用路径（convert 传 bruColor）按原生写黑，其余输出保持旧值，逐字节不变。 */
    parts.push(u8arr(fVarint(16, b.bruColor === undefined ? -1 : b.bruColor)));  // COLOR
    const spacing = Math.max(0.001, Math.min(10, (b.spacingPct === undefined ? 10 : b.spacingPct) / 100));
    parts.push(u8arr(fF32(17, spacing)));                       // SPACING
    /* 【第233轮】f19 是旧的「跟随方向」位，以前从 bruRotationMode 反推——f115∈{2,3,4} 时被改成 0。
       源里有 f19 就原样写，没有才退回旧规则。 */
    const rotationMode = b.bruRotationMode === undefined ? 1 : b.bruRotationMode;
    const legacyDirection = typeof b.bruLegacyDirection === 'boolean' ? b.bruLegacyDirection : rotationMode === 1;
    parts.push(u8arr(fVarint(19, legacyDirection ? 1 : 0)));   // legacy direction flag
    const roundness = Math.max(0.01, Math.min(1, (b.roundness === undefined ? 100 : b.roundness) / 100));
    parts.push(u8arr(fF32(22, roundness)));                     // ROUNDNESS
    const hardness = Math.max(0, Math.min(1, b.hardness === undefined ? 1 : b.hardness));
    if (!omitted.has(23) || hardness !== 1) parts.push(u8arr(fF32(23, hardness))); // HARDNESS
    const texScale = Math.max(0.01, Math.min(20, b.textureScale === undefined ? 1 : b.textureScale));
    parts.push(u8arr(fF32(24, texScale)));                      // TEXSCALE
    const flow = Math.max(0, Math.min(1, b.flowPct === undefined ? 1 : b.flowPct));
    parts.push(u8arr(fF32(25, flow)));                          // BRUSHFLOW
    const minFlow = Math.max(0, Math.min(1, b.minFlowRatio === undefined ? Math.min(1, flow * 0.13 + 0.01) : b.minFlowRatio));
    /* 【第194轮】压力页新增字段的取值（默认值 = 画世界面板默认状态，不传时输出与旧版逐字节一致）：
       · bruFlowSmooth（f67）        流量平滑开关，面板默认「关闭」→ 不写
       · bruFingerPressurePct（f117）手指压力·强度，面板默认 100% → 1-100/100 = 0 → 不写
       · bruFadeInOut（f134）        淡入淡出，面板默认「开启」→ 不写；关闭才写 1（反相！）
       · bruPressureSizeInfluence（f138）/ bruPressureFlowInfluence（f139）
                                     「压力影响」滑块，范围 -100%..+100%，中点 100%=0 → 不写 */
    const influenceVal = function (v) {
      const n = (v === undefined || v === null || !isFinite(Number(v))) ? 100 : Number(v);
      const pct = Math.max(-100, Math.min(100, n));
      return Math.max(-2, Math.min(0, pct / 100 - 1)); // -100%→-2，0%→-1，100%→0
    };
    /* 【第195轮】null / NaN / 非数值一律当「未传」= 100%（其余 4 个压力字段同此语义）。
       旧写法只挡 undefined，而 Number(null)===0 能通过 isFinite，于是 null 被当成 0% 强度，
       写出一支「手指压力全失效」的笔刷。 */
    const fingerRaw = (b.bruFingerPressurePct === undefined || b.bruFingerPressurePct === null || !isFinite(Number(b.bruFingerPressurePct))) ? 100 : Number(b.bruFingerPressurePct);
    const fingerPressVal = Math.max(0, Math.min(1, 1 - Math.max(0, Math.min(100, fingerRaw)) / 100));
    /* 【第195轮】f134 是反相字段（1=关闭），所以「未传」必须落到 true=开启。
       旧写法只挡 undefined：null → !!null=false → 写出 f134=1，把淡入淡出关掉了；NaN 同理。 */
    const fadeInOutOn = (b.bruFadeInOut === undefined || b.bruFadeInOut === null || (typeof b.bruFadeInOut === 'number' && !isFinite(b.bruFadeInOut))) ? true : !!b.bruFadeInOut;
    const sizeInfluence = influenceVal(b.bruPressureSizeInfluence);
    const flowInfluence = influenceVal(b.bruPressureFlowInfluence);
    const smallFlow = Number.isFinite(b.bruSmallFlow) ? Math.max(0, Math.min(1, b.bruSmallFlow)) : flow * minFlow;
    if (!absent.has(26) || Number.isFinite(b.bruSmallFlow)) parts.push(u8arr(fF32(26, smallFlow))); // SMALLBRUSHFLOW
    if (!b.noShape) {
      if (!absent.has(32) && (!omitted.has(32) || b.bruShapeInverted)) parts.push(u8arr(fVarint(32, b.bruShapeInverted ? 1 : 0)));
      if (!b.bruBuiltinTipRef || b._bruF31Field) parts.push(u8arr(fVarint(31, 1))); // USESHAPE
    } else if (b._bruF31Field) {
      /* 【第232轮·field-matrix】源里「无笔尖图但带 f31」的原生记录（扁头质感描边实测）：
         noShape 布局也把 f31 原样写回，字段不丢。 */
      parts.push(u8arr(fVarint(31, 1)));
    }
    /* 【第289轮】f41 = SQUARE（笔尖页「笔尖」下拉：圆形笔触 / 方形笔触；
       字段号逆向自画世界 BrushModel 的 SQUARE=41）。以前完全不写，方笔尖转进来仍是
       「圆形笔触」，用户必须手动改。只有调用方判定「纯二值正方形笔尖」时才置 true；
       原生 BRU 源读出的值原样写回。 */
    if (b.bruSquareTip) parts.push(u8arr(fVarint(41, 1)));
    if (b.hasTexture) parts.push(u8arr(fVarint(28, 1)));        // TEXTURE ON
    // Native texture panel stores “apply texture to each tip” inverted.
    if (b.bruTexturePerTip === false) parts.push(u8arr(fVarint(99, 1)));
    if (!absent.has(29) && (!omitted.has(29) || b.textureInverted)) parts.push(u8arr(fVarint(29, b.textureInverted ? 1 : 0))); // REVERSETEX
    if (b.textureOffsetJitter) parts.push(u8arr(fVarint(30, 1))); // USETEXOFFSET
    /* 【第206轮 R204-02（作者：Claude）】f35 必须写 **varint**（wire type 0），不是 float。
       依据：bru_标定 / 样本 / pressure193 / 官方小方块等 165 份原生 BRU 的 f35 全部是 varint（如 `98 02 64` = 100）；
       全字段 wire type 对照里，我们写出的字段只有 f35 与原生不符。App 用 protobuf 读，类型不符的字段按未知字段
       丢弃、取缺省值 —— 也就是以前所有转出的纹理亮度在 App 里都没有生效（第204轮 pt65 试制版也带着这个错）。 */
    /* 【第228轮】源 BRU 里没有 f35/f33 时不写（画世界的语义：不写 = 取缺省），有值就原样写出。
   f35/f33 是**有符号绝对值**：原生样本「眼睛」f35 = -6（wire: 98 02 FA FF FF FF FF FF FF FF FF 01），
   「头发亮晶晶」f33 = -3。旧实现把负值当成「相对中性 51/100 的偏移」再加回中性，
   往返后 -6 变 45、-3 变 97 —— 亮度/对比整体偏 51/100，203 支里 23 支 / 12 支受影响。 */
    if (!absent.has(35) && b.textureBrightness !== undefined && Number.isFinite(Number(b.textureBrightness))) {
      parts.push(u8arr(fVarint(35, Math.max(-100, Math.min(100, Math.round(Number(b.textureBrightness))))))); // TEXBRIGHTNESS
    }
    if (!absent.has(33) && b.textureContrast !== undefined && Number.isFinite(Number(b.textureContrast))) {
      parts.push(u8arr(fVarint(33, Math.max(-200, Math.min(200, Math.round(Number(b.textureContrast))))))); // CONTRAST
    }
    if (b.textureDepth) parts.push(u8arr(fF32(123, Math.max(0, Math.min(1, b.textureDepth))))); // TEXTUREDEPTH
    // Native texture depth jitter is a direct ratio (0.5 = 50%).
    if (Number.isFinite(b.grainDepthJitter)) parts.push(u8arr(fF32(125, Math.max(0, Math.min(1, b.grainDepthJitter)))));
    if (sizePressOn) parts.push(u8arr(fVarint(36, 1)));         // SUPPORTPRESSURE
    if (transferOn) parts.push(u8arr(fVarint(47, 1)));          // TRANSFER
    if (b.sizeJitterPct) parts.push(u8arr(fF32(10, Math.min(1, b.sizeJitterPct / 100)))); // SIZE JITTER
    if (b.spacingJitterPct) parts.push(u8arr(fF32(18, Math.min(10, b.spacingJitterPct / 100)))); // SPACING JITTER
    if (b.flowJitterPct) parts.push(u8arr(fF32(27, Math.min(1, b.flowJitterPct / 100)))); // FLOW JITTER
    if (b.countJitterPct) parts.push(u8arr(fF32(60, Math.min(1, b.countJitterPct / 100)))); // COUNT JITTER
    if (b.angle) parts.push(u8arr(fF32(20, b.angle)));          // ANGLE
    if (b.angleJitterDeg) parts.push(u8arr(fF32(21, b.angleJitterDeg))); // ANGLE JITTER
    /* 【第229轮】原生 BRU 里有「f56 没写、但 f57/f58/f59 有值」的笔刷（轻舟「墨迹/迹墨/蓫痕」：
       scatterOn=false + 强度 55% + 两轴 + 数量 4）。旧实现只要 scatterOn 为假就整组不写，
       往返后强度/数量被抹成 0/1。改成「开关为真、或任一参数存在」就写出，开关本身照旧只在为真时写。 */
      if (b.scatterOn || b.scatterPct || (b.scatterCount || 1) > 1 || b.scatterBothAxes) {
        if (b.scatterOn) parts.push(u8arr(fVarint(56, 1)));       // SCATTER ON
        if (b.scatterBothAxes) parts.push(u8arr(fVarint(57, 1))); // SCATTER BOTH AXES
        parts.push(u8arr(fF32(58, Math.max(0, Math.min(10, (b.scatterPct || 0) / 100))))); // SCATTER STRENGTH
        /* 【第232轮】源里单写 f59=1（数量显式为 1、无其它散布参数）的笔刷：块条件进不去，
           在块后单独补写（见下）；块内则放宽为「源有 f59 就写」。 */
        if ((b.scatterCount || 1) > 1 || b._bruScatterCountField) parts.push(u8arr(fVarint(59, Math.round(b.scatterCount)))); // COUNT
      }
      /* 【第232轮】块没进（开关/参数全默认）但源里明确写了 f59：原样补写，字段不丢。 */
      if (!b.scatterOn && !b.scatterPct && !b.scatterBothAxes && (b.scatterCount || 1) <= 1 && b._bruScatterCountField) {
        parts.push(u8arr(fVarint(59, Math.round(b.scatterCount || 1))));
      }
    parts.push(u8arr(fVarint(37, b.bruProtoVer === undefined ? 31 : b.bruProtoVer))); // VER（源有就写源）
    /* f42 =「形状RGB值影响透明度」（子消息，开 = {f1:1}，见 bru_标定/字段映射.md §3.3）。官方小方块与全部
       带 ptN 纹理的原生样本都是开；旧写法写空子消息。只有 convert 显式要求（bruShapeRgbOpacity）才写开。 */
    parts.push(u8arr(fBytes(42, b.bruShapeRgbOpacity ? new Uint8Array([0x08, 0x01]) : new Uint8Array(0)))); // RGBTOALPHA
    /* 【第227轮】f84 = 纹理混合模式。读侧一直在读（num(o[84],0)），但**写侧从来没有**，
       导致往返后一律变 0：全量 203 支 BRU 源里有 45 支失真（14 → 0、12 → 0）。
       官方样本实测编码是 varint（AE11「眼睛」= a0 05 0c → 值 12），这里按同类型写。 */
    if (typeof b.bruTextureBlendMode === 'number' && isFinite(b.bruTextureBlendMode) && b.bruTextureBlendMode !== 0) {
      parts.push(u8arr(fVarint(84, b.bruTextureBlendMode)));
    }
    parts.push(u8arr(fVarint(49, 1)));                          // PRESSUSEPERCENT
    /* 【第193轮真机标定】f51 = 面板「流量压力·最小值」/ 100，**不与 flow 相乘**。
       证据：MuMu + 画世界 3.4.5 上把该滑块 14%→60% 导出，diff 只有 `f51: 0.14→0.6`；
       60%→30% 再取一点，diff 只有 `f51: 0.6→0.3`。同一批样本里 `f26` 恒定不变（0.14），
       所以 f26 不是这一项的落点，保持原写法不动。
       旧代码写 `min(1, flow*minFlow)`，当 flow<1 时会把最小值再乘一次流量，App 里显示的
       最小百分比就会偏小——这也是「流量压力最小值不对」的直接原因。 */
    if (!absent.has(51) && (!omitted.has(51) || minFlow !== 1)) parts.push(u8arr(fF32(51, minFlow))); // SMALLBRUSHFLOWPERCENT
    if (b.colorPerTip !== false && !absent.has(65) && (!omitted.has(65) || b.colorPerTip === true)) parts.push(u8arr(fVarint(65, 1))); // ALLBRUSHRECT
    /* f67 = 流量平滑开关。标定证据：p193_s5(关闭) → s6(开启)，diff 只有 `f67: — → 1`，
       反向 s10→s11 之外再关回也是一样（不写即关闭）。面板默认关闭，所以默认不写。 */
    if (b.bruFlowSmooth) parts.push(u8arr(fVarint(67, 1)));      // FLOWSMOOTH
    /* 【第230轮】同 scatter：原生 BRU 有「f74 没写、f77 有值」的笔刷（轻舟「色块平铺」taperOn=false + 尺寸 0.36），
       旧条件只看 taperOn，往返把 0.36 抹成默认 1。改成「开关为真、或任一锥度参数存在」就写出，f74 仍只在为真时写。 */
    // Native slider edits and cross-format approximations are in BRU units (0..8).
    // Unedited native f75/f76 pass through as raw bytes, even with taper off.
    if (Number.isFinite(b._bruMappedTaperStart)) parts.push(u8arr(fF32(75, b._bruMappedTaperStart)));
    if (Number.isFinite(b._bruMappedTaperEnd)) parts.push(u8arr(fF32(76, b._bruMappedTaperEnd)));
    if (b.taperOn || b._bruTaperFields) {
      if (b.taperOn) parts.push(u8arr(fVarint(74, 1)));
      /* 【第232轮】逐字段「非默认才写」：否则补上 _bruTaperFields 之后 198 支会多写 f77=1 f78=1，
         字节面变大且 _rawMeta 类用例可能受影响。 */
      const taperSizeV = Math.max(0, Math.min(1, b.taperSize === undefined ? 1 : b.taperSize));
      const taperOpacityV = Math.max(0, Math.min(1, b.taperOpacity === undefined ? 1 : b.taperOpacity));
      /* 【第232轮】_bruTaperFields（源里有 f77/f78）时非默认值也写——「源有字段就写」，字段不丢。 */
      if (b.taperOn || b._bruTaperFields || Math.abs(taperSizeV - 1) > 1e-6) parts.push(u8arr(fF32(77, taperSizeV)));
      if (b.taperOn || b._bruTaperFields || Math.abs(taperOpacityV - 1) > 1e-6) parts.push(u8arr(fF32(78, taperOpacityV)));
    }
    /* 【第251轮】f122 双笔混合模式：源里有非零值就独立写出——它有可能是「单笔但设了混合模式」
       （珠宝装饰套「有色亮片04」「渐变亮片05」就是这样，dualOn 为空但 f122=7）。
       以前这行被放在「有副笔」的分支里，单笔永远写不出去，回程就变 0/normal。 */
    {
      const dv122 = (typeof b.bruDualBlendMode === 'number' && isFinite(b.bruDualBlendMode))
        ? b.bruDualBlendMode : dualBlendValue(b.dualBlendMode, b.bruDualBlendMode);
      if (dv122) parts.push(u8arr(fVarint(122, dv122)));
    }
    if (b.wetEdgesOn) {
      parts.push(u8arr(fVarint(100, 1)));
      const strength = Math.max(0, Math.min(1, 1 - (b.wetEdgesAmount === undefined ? 0.4 : b.wetEdgesAmount)));
      const depth = Math.max(0, Math.min(1, 1 - (b.wetEdgesDepth === undefined ? 0.4 : b.wetEdgesDepth)));
      // Calibrated native wet controls omit wire zero at the 100% slider
      // position. Keep each original omission unless that value was edited.
      const nativeWet = b._bruNativeWetOmission || (b.source === 'bru' && b._rawMeta && b._rawState?.wetEdgesOn === true
        ? { strength: b._bruWetStrengthField === false, depth: b._bruWetDepthField === false }
        : null);
      const writeWet = (field, value, nativeMissing) => {
        // Older BRU↔Procreate bridges stored a missing slider as 0% while
        // keeping absence metadata. New bridges correctly carry 100%.
        const knownMissing = omitted.has(field) || absent.has(field);
        if (value === 0 && (nativeMissing || knownMissing)) return;
        if (value !== 1 || nativeMissing || !knownMissing) parts.push(u8arr(fF32(field, value)));
      };
      writeWet(101, strength, nativeWet?.strength === true);
      writeWet(129, depth, nativeWet?.depth === true);
    } else {
      if (b._bruWetStrengthField) {
        parts.push(u8arr(fF32(101, Math.max(0, Math.min(1, 1 - (b.wetEdgesAmount === undefined ? 0.4 : b.wetEdgesAmount))))));
      }
      if (b._bruWetDepthField) {
        /* 【第232轮·field-matrix】源里 f100 关着但单写了 f129：原样写回深度，不写开关/强度（源也没有）。 */
        parts.push(u8arr(fF32(129, Math.max(0, Math.min(1, 1 - (b.wetEdgesDepth === undefined ? 0.4 : b.wetEdgesDepth))))));
      }
    }
    // #37 & 【第352轮】混色（f103 开关 / f104 强度，反向存储）。smudge 字段优先；
    // Procreate 仅重混色(dynamicsMix>=0.5)才兜底开混色模式，轻湿混(<0.5)不开以免白底0墨。
    const smudgeActive = b.smudgeOn !== undefined ? !!b.smudgeOn : (b.dynamicsMix !== undefined && b.dynamicsMix >= 0.5);
    const smudgeAmt = b.smudgeAmount !== undefined ? b.smudgeAmount : (b.dynamicsMix !== undefined ? b.dynamicsMix : 0.3);
    if (smudgeActive) {
      parts.push(u8arr(fVarint(103, 1)));
      const strength = Math.max(0, Math.min(1, 1 - smudgeAmt));
      if (strength !== 1 || !absent.has(104)) parts.push(u8arr(fF32(104, strength)));
    } else if (b._bruSmudgeAmountField) {
      /* 【第232轮·field-matrix】源里 f103 关着但单写了 f104：原样写回强度，不写开关。 */
      parts.push(u8arr(fF32(104, Math.max(0, Math.min(1, 1 - smudgeAmt)))));
    }
    if (Number.isFinite(b.bruMixLen)) parts.push(u8arr(fF32(105, Math.max(-1, Math.min(1, b.bruMixLen)))));
    if (Number.isFinite(b.bruMixWater)) parts.push(u8arr(fF32(106, Math.max(0, Math.min(1, b.bruMixWater)))));
    if (Number.isFinite(b.bruMixLight)) parts.push(u8arr(fF32(107, Math.max(-1, Math.min(1, b.bruMixLight)))));
    if (Number.isFinite(b.bruMixTaper)) parts.push(u8arr(fF32(108, Math.max(0, Math.min(1, b.bruMixTaper)))));
    /* 【第216轮】辅助颜色（= 双色 / 副色，Procreate 的 Secondary Color）。
       真机单变量标定（_probe/dualcolor216，同一支笔刷三次导出）：
         · 颜色动态 关 + 辅助颜色 0%  → 无 f61、无 f109
         · 颜色动态 开 + 辅助颜色 50% → f61=1、f109=float32 0.5
         · 颜色动态 开 + 辅助颜色 80% → f61=1、f109=float32 0.8（B/D 两份仅此一字段不同）
       所以 f109 是 0..1 的辅助颜色强度，f61 是它的总开关；App 里 f109 必须配 f61 才生效。
       colorJitterFgBg 为 0 / 未设置时不写任何字段，输出与旧版逐字节一致。 */
    const fgBgJitter = Math.max(0, Math.min(1, Number(b.colorJitterFgBg) || 0));
    if (b.colorDynamicsOn || fgBgJitter > 0) {
      parts.push(u8arr(fVarint(61, 1)));
      if (b.colorJitterHue) parts.push(u8arr(fF32(62, b.colorJitterHue)));
      if (b.colorJitterSat) parts.push(u8arr(fF32(63, b.colorJitterSat)));
      if (b.colorJitterVal) parts.push(u8arr(fF32(64, b.colorJitterVal)));
      /* 【第339轮】辅助颜色强度 < 0.1% 视为无：Procreate 解析出的 jitter 常有 5.1e-7 这类浮点噪声，
         以前会写成 f109≈0 的「假副色」，整包 30 支都挂着一个 0 强度开关。 */
      if (fgBgJitter > 0.001) parts.push(u8arr(fF32(109, fgBgJitter)));  // COLORRANDC（辅助颜色）
    } else if (b._bruF109 !== undefined && b._bruF109 > 0) {
      /* 【第232轮·field-matrix】源里 f61 关着但单写了 f109（迟早-真果冻力 f109=0.41）：
         原样写回强度，不写开关（源也没有）。 */
      parts.push(u8arr(fF32(109, b._bruF109)));
    }
    // New Procreate exports use native color pressure fields. BRU sources still
    // retain these fields through their original metadata, including disabled settings.
    if (b.bruColorPressure) {
      const pressure = b.bruColorPressure;
      parts.push(u8arr(fVarint(110, 1)));
      if (pressure.hue) parts.push(u8arr(fF32(111, pressure.hue)));
      if (pressure.saturation) parts.push(u8arr(fF32(112, pressure.saturation)));
      if (pressure.brightness) parts.push(u8arr(fF32(113, pressure.brightness)));
      if (pressure.secondary) parts.push(u8arr(fF32(114, pressure.secondary)));
    }
    if (b.bruTaperEffect === true || (b.bruTaperEffect !== false && !absent.has(79))) parts.push(u8arr(fVarint(79, 1))); // TAPEREFFECT (3.5.0 标定：锥度尾部动效)
    const smoothing = b.smoothingStrength === undefined ? 0.2 : Math.max(0, Math.min(1, b.smoothingStrength));
    if (!absent.has(80) && (!omitted.has(80) || Math.fround(smoothing) !== Math.fround(0.2))) parts.push(u8arr(fF32(80, smoothing))); // SMOOTHSTRENGTH
    if (b.bruUuid || b.bruDualRefUuid) {
      const uuidBytes = util.utf8Encode(b.bruUuid || ('bc-' + Date.now().toString(16) + '-0000-0000-0000-000000000000'));
      /* 【第297轮】f120 也按存在性写（但 f121 必须不受影响，所以只卡这一行）。 */
      if (!absent.has(120)) parts.push(u8arr(fBytes(120, uuidBytes)));
      if (b.bruDualRefUuid) {
        const u1 = uuidBytes, u2 = util.utf8Encode(b.bruDualRefUuid);
        const sub = b.bruDualSubBrush;
        /* 【第296轮（作者：Lead）】f121 里的副笔图引用（f7）必须等于**实际写出的内嵌 PNG** 的 md5，
           否则 App 按 md5 找不到副笔图 → 副笔那层回退/丢纹理（用户「转 Procreate 再转回」看的就是这个）。
           旧值非 32 位 md5（App 内置占位名）时保持不动。 */
        let subTexId = sub ? (sub.texId || sub.oldTexId || '') : '';
        if (b.embeddedSubPng && b.embeddedSubPng.length) {
          const eb = b.embeddedSubPng;
          let st = -1;
          for (let i = 0; i + 8 <= eb.length; i++) {
            if (eb[i] === 0x89 && eb[i + 1] === 0x50 && eb[i + 2] === 0x4e && eb[i + 3] === 0x47) { st = i; break; }
          }
          if (st >= 0) {
            // bcPA can contain a thumbnail with its own IEND. Use the same
            // outer PNG chunk boundaries as the physical record descriptor.
            const image = eb.subarray(st);
            const length = splitEmbeddedSub(image, null, null).shapeLen;
            const pngMd5 = util.md5(image.subarray(0, length)).toUpperCase();
            if (!subTexId || /^[0-9a-f]{32}$/i.test(subTexId)) subTexId = pngMd5;
          }
        }
        const tpl = sub ? metadataFor(Object.assign({}, sub, {
          bruDualRefUuid: null, bruDualSubBrush: null, texId: subTexId
        }),{}) : (b.bruLinkTemplate || dualLinkTemplate());
        const subName = util.utf8Encode(String(b.dualSubName || '第二支笔刷'));
        const iconPath = util.utf8Encode('icons/yzb');
        const tail = readFields(tpl, 0, tpl.length).filter(function (f) { return f.f > 5; });
        const msg = util.concat([
          u8arr(fBytes(1, u1)), u8arr(fBytes(2, u2)), u8arr(fBytes(3, subName)),
          u8arr(fBytes(4, iconPath)), u8arr(fVarint(5, 1)), encodeFields(tail)
        ]);
        parts.push(u8arr(fBytes(121, msg)));
        /* 【第230轮】BRU 源带着数字枚举（f122 原值）时直接用，别再经名字表绕一圈：
           Procreate 侧的 dualBlendMode 是它自己的下标，绕过去会把 12=linearHeight 写成 0。 */
        /* 【第232轮·field-matrix】源里带 f87（实测 −1 的 10 字节 varint）时原样写回，
           替代经验常数 9629115——双笔源里有 f87 的 13 支此前全部 VALUE 失真。 */
        if (!absent.has(87)) parts.push(u8arr(b._bruF87Raw || fVarint(87, 9629115)));
      }
    }
    /* 【第232轮】非双笔但源里带 f87 的笔刷（eye 等 93 支，值 −1）：原样写回。 */
    if (!b.bruDualRefUuid && b._bruF87Raw) parts.push(u8arr(b._bruF87Raw));
    if (b.hollowPct !== undefined && b.hollowPct > 0) parts.push(u8arr(fF32(44, Math.max(0, Math.min(0.5, b.hollowPct / 100))))); // 中空度
    if (b.antialiasLevel) parts.push(u8arr(fVarint(96, Math.max(1, Math.min(3, Math.round(b.antialiasLevel))))));
    if (b.borderOn) {
      parts.push(u8arr(fVarint(92, 1)));
    }
    if (b.speedPressure) parts.push(u8arr(fVarint(43, 1)));
    parts.push(u8arr(fF32(81, Number.isFinite(b._bruHollowAlpha) ? b._bruHollowAlpha : 1))); // HOLLOWALPHA
    parts.push(u8arr(fVarint(82, b.hollowColor === undefined ? -1 : b.hollowColor))); // HOLLOWCOLOR（源有就写源）
    if (!absent.has(83)) parts.push(u8arr(fVarint(83, 1)));     // HOLALPIND
    // Retain BRU's native spacing-calculation flag without giving it a
    // cross-format meaning. null is a proven omission, not the default.
    if (b._bruNativeSpacingFormula !== null) {
      parts.push(u8arr(fVarint(90, b._bruNativeSpacingFormula === 0 ? 0 : 1))); // NEWSPACECALTYPE
    }
    // Write each field once, including when the effect is disabled: its stored
    // settings must survive toggling it back on. Zero is an explicit value.
    parts.push(u8arr(fF32(93, b.borderBrightness === undefined ? 1 : Math.max(0, Math.min(1, b.borderBrightness / 100)))));
    parts.push(u8arr(fF32(94, b.borderStrength === undefined ? 1 : Math.max(0, Math.min(1, b.borderStrength / 100)))));
    if (!absent.has(95)) parts.push(u8arr(fVarint(95, b.borderBlend === undefined ? 4 : Math.max(0, Math.round(b.borderBlend)))));
    parts.push(u8arr(fVarint(97, Math.max(1, Math.round(b.renderCount || 1))))); // RENDERCOUNT
    if (!absent.has(115) && (!omitted.has(115) || rotationMode !== Number(legacyDirection))) parts.push(u8arr(fVarint(115, rotationMode)));
    /* f117 = 手指压力·强度。标定：s9(100%) → s10(55%) 得 `f117: — → 0.45`；
       s11(55%) → s12(27%) 得 `0.45 → 0.73`，即 `1 − 强度/100`。100% 时 = 0，App 省略。 */
    if (fingerPressVal > 1e-6) parts.push(u8arr(fF32(117, fingerPressVal))); // FINGERPRESSURE
    /* f134 = 淡入淡出。**1 = 关闭（反相）**，不写 = 开启。
       标定：s6(开)→s7(误触关) 出现 `f134: — → 1`；s10(关)→s11(开) 又变回 `1 → —`。 */
    if (b.flipXJitter) parts.push(u8arr(fVarint(126, 1)));      // SHAPEDYNAMICFLIPX
    if (b.flipYJitter) parts.push(u8arr(fVarint(127, 1)));      // SHAPEDYNAMICFLIPY
    if ((b.roundnessJitterPct || 0) > 0) parts.push(u8arr(fF32(130, Math.max(0, Math.min(1, b.roundnessJitterPct / 100))))); // ROUNDNESSDYNAMIC
    if (!fadeInOutOn) parts.push(u8arr(fVarint(134, 1)));       // FADEOFF
    parts.push(u8arr(fF32(135, Number.isFinite(b._bruF135) ? b._bruF135 : maxSize / 500))); // BRUWMAXSCALE
    parts.push(u8arr(fF32(136, Number.isFinite(b._bruF136) ? b._bruF136 : size / maxSize))); // BRUWSCALE
    if (b.minRoundnessRatio !== undefined && Number.isFinite(Number(b.minRoundnessRatio))) parts.push(u8arr(fF32(137, Math.max(0.01, Math.min(1, Number(b.minRoundnessRatio)))))); // ROUNDNESSMIN
    /* f138 / f139 = 大小压力·压力影响 / 流量压力·压力影响，取值为 `面板%/100 − 1`（-2..0）。
       标定：s3→s3b `-1 → -1.5`（0%→-50%）、s3b→s3c `-1.5 → -0.51`（-50%→49%）；
       s3c→s4 出现 `f138: — → -1`。面板 100%（默认）时值为 0，App 省略不写。 */
    if (sizeInfluence < -1e-6) parts.push(u8arr(fF32(138, sizeInfluence))); // SIZEPRESSUREINFLUENCE
    if (flowInfluence < -1e-6) parts.push(u8arr(fF32(139, flowInfluence))); // FLOWPRESSUREINFLUENCE
    /* 画世界 Pro 3.5.0 单变量实测标定字段（2026-12-30）：
       f15 不透明度随机 / f66 圆度方向(1=水平) / f85 绘画光标 / f86 悬停光标 / f118 颜色压力最小压力 /
       f124 不透明度平滑关闭(1=关) / f128 新版引擎(1=新版) / f131 纹理随机偏移 / f132 纹理旋转(度) /
       f143 纹理笔尖中心采样 / f144 拖动偏移 / f145 纹理每条线随机 / f155 形状辅助色 / f156 丝带 /
       f157 倾斜开关 / f158 倾斜触发角((90-UI)*2/3, 0..60) / f159 倾斜不透明度 / f160 倾斜渐变 /
       f161 倾斜扩散 / f162 倾斜大小 / repeated f163 压力曲线({f1:x, f2:y} in 0..100) */
    if ((b.opacityJitterPct || 0) > 0) parts.push(u8arr(fF32(15, Math.max(0, Math.min(1, b.opacityJitterPct / 100)))));
    if (b.bruRoundnessHoriz === true) parts.push(u8arr(fVarint(66, 1)));
    if (Number.isFinite(b.bruPaintCursor) && b.bruPaintCursor >= 1) parts.push(u8arr(fVarint(85, Math.max(1, Math.min(3, Math.round(b.bruPaintCursor))))));
    if (Number.isFinite(b.bruHoverCursor) && b.bruHoverCursor >= 1) parts.push(u8arr(fVarint(86, Math.max(1, Math.min(3, Math.round(b.bruHoverCursor))))));
    if (Number.isFinite(b.bruColorMinPressure) && b.bruColorMinPressure > 1e-6) parts.push(u8arr(fF32(118, Math.max(0, Math.min(1, b.bruColorMinPressure)))));
    if (b.bruOpacitySmooth === false) parts.push(u8arr(fVarint(124, 1)));
    if (b.bruEngineNew === true) parts.push(u8arr(fVarint(128, 1)));
    if (Number.isFinite(b.bruTexRandOffsetPct) && b.bruTexRandOffsetPct > 1e-6) parts.push(u8arr(fF32(131, Math.max(0, Math.min(1, b.bruTexRandOffsetPct / 100)))));
    const texRotDeg = Number.isFinite(b.bruTextureRotationDeg)
      ? ((b.bruTextureRotationDeg % 360) + 360) % 360
      : (Number.isFinite(b.textureRotation) && Math.abs(b.textureRotation) > 1e-6
          ? (((b.textureRotation * 180 / Math.PI) % 360) + 360) % 360 : 0);
    if (texRotDeg > 1e-4 && texRotDeg < 359.9999) parts.push(u8arr(fF32(132, texRotDeg)));
    if (b.bruTexSampleCenter === true) parts.push(u8arr(fVarint(143, 1)));
    if (Number.isFinite(b.bruTexDragOffsetPct) && b.bruTexDragOffsetPct > 0) {
      // 3.5.0 exports integer slider values in float32 steps of 0.01.
      // Preserve noninteger percentages decoded from native floats.
      const pct = Math.min(100, b.bruTexDragOffsetPct);
      parts.push(u8arr(fF32(144, Number.isInteger(pct) ? pct * Math.fround(0.01) : pct / 100)));
    }
    if (b.bruTexRandOffsetPerStroke === true) parts.push(u8arr(fVarint(145, 1)));
    if (b.bruShapeSecondaryColor === true) parts.push(u8arr(fVarint(155, 1)));
    if (b.bruRibbon === true) parts.push(u8arr(fVarint(156, 1)));
    if (b.bruTiltOn === true) parts.push(u8arr(fVarint(157, 1)));
    let tiltRaw = b._bruRawTiltAngle;
    if (!Number.isFinite(tiltRaw)) {
      const deg = Number.isFinite(b.bruTiltAngleDeg) ? b.bruTiltAngleDeg : b.tiltAngleDeg;
      tiltRaw = Number.isFinite(deg) ? Math.max(0, Math.min(60, (90 - deg) / 1.5)) : 0;
      // UI truncates degrees. If float32 rounded the inverse up, the label can
      // lose one degree. Step down one positive float, only for new integer angles.
      if (Number.isInteger(deg) && Math.fround(tiltRaw) > tiltRaw) {
        const value = new Float32Array([tiltRaw]);
        new Uint32Array(value.buffer)[0]--;
        tiltRaw = value[0];
      }
    }
    if (tiltRaw > 0) parts.push(u8arr(fF32(158, tiltRaw)));
    if (Number.isFinite(b.bruTiltOpacity) && b.bruTiltOpacity > 1e-6) parts.push(u8arr(fF32(159, Math.max(0, Math.min(1, b.bruTiltOpacity)))));
    if (Number.isFinite(b.bruTiltGradation) && b.bruTiltGradation > 1e-6) parts.push(u8arr(fF32(160, Math.max(0, Math.min(1, b.bruTiltGradation)))));
    if (Number.isFinite(b.bruTiltSpread) && b.bruTiltSpread > 1e-6) parts.push(u8arr(fF32(161, Math.max(0, Math.min(1, b.bruTiltSpread)))));
    if (Number.isFinite(b.bruTiltSize) && b.bruTiltSize > 1e-6) parts.push(u8arr(fF32(162, Math.max(0, Math.min(1, b.bruTiltSize)))));
    const rawCurve = Array.isArray(b.bruPressureCurve) && b.bruPressureCurve.length >= 2 ? b.bruPressureCurve : null;
    if (rawCurve) {
      const isIdentity = rawCurve.length === 2 &&
        Math.abs(rawCurve[0].x) < 1e-4 && Math.abs(rawCurve[0].y) < 1e-4 &&
        Math.abs(rawCurve[1].x - 100) < 1e-4 && Math.abs(rawCurve[1].y - 100) < 1e-4;
      if (!isIdentity) {
        for (const pt of rawCurve) {
          const px = Math.max(0, Math.min(100, Number(pt.x) || 0));
          const py = Math.max(0, Math.min(100, Number(pt.y) || 0));
          const ptParts = [];
          if (px > 1e-6) ptParts.push(u8arr(fF32(1, px)));
          if (py > 1e-6) ptParts.push(u8arr(fF32(2, py)));
          parts.push(u8arr(fBytes(163, ptParts.length ? util.concat(ptParts) : new Uint8Array(0))));
        }
      }
    }
    /* 【第232轮】未知字段原样透传：把 _rawUnknown 里的原始 wire 字节追加到 meta 末尾
       （protobuf 字段无序，App 按字段号取值）。只追加本次构建**没有写过**的字段号——
       某个字段号将来升级为已知时自动停止透传，不会重复写。
       metadataFor 的补丁路径（_rawMeta 存在）本来就走「原文 + 补丁表」，未知字段号不进
       补丁表，不会从这里重复进入。 */
    let metaOut = util.concat(parts.map(u8arr));
    if (b._rawUnknown && b._rawUnknown.length) {
      const written = new Set(readFields(metaOut, 0, metaOut.length).map((it) => it.f));
      const extraBytes = [];
      for (const u of b._rawUnknown) {
        if (!u || !u.length) continue;
        const it = readFields(u, 0, u.length);
        if (it.length === 1 && it[0].raw && it[0].raw.length === u.length && !written.has(it[0].f)) {
          if (it[0].f === 124 && b._bruDropF124) continue;
          if (it[0].f === 128 && b.bruEngineNew === false) continue;
          if (it[0].f === 155 && b.bruShapeSecondaryColor === false) continue;
          extraBytes.push(u);
        }
      }
      if (extraBytes.length) metaOut = util.concat([metaOut].concat(extraBytes));
    }
    return metaOut;
  }

  const CONTAINER_HEAD = 22;
  const RECORD_LEN = 128;
  const BODY_START = CONTAINER_HEAD + RECORD_LEN; // 150

  function metadataFor(brush, opts) {
    if (opts.fidelity !== false && opts.keepRawMeta !== false && !opts.forceRebuild && brush._rawMeta && brush._rawMeta.length) {
      const patch=new Set(brush._rawPatchFields||[]);
      if(brush._rawOriginalName!==undefined && brush.name!==brush._rawOriginalName)patch.add(3);
      if(patch.size){
        const freshBytes=buildMetadata(brush),fresh=readFields(freshBytes,0,freshBytes.length);
        const old=readFields(brush._rawMeta,0,brush._rawMeta.length);
        /* 【第291轮（作者：Claude）R290-05】补丁字段放回原来的位置，不再统一追加到末尾。
           以前改了 pkgId（f2）就变成「f1, f3, …, f2」，而原生 meta 一律以 f1, f2, f3 开头（楠 59/59、轻舟 66/66），
           parseBru 读非首条记录时靠 metaAt（f1 后紧跟 f2）认 meta 起点，认不出就退回特征扫描，
           扫到 f121 子消息（同样以 f1 uuid + f2 开头）→ 整条记录被读成副笔（名字变「_副笔尖」）。 */
        const freshPatched=fresh.filter(f=>patch.has(f.f)),placed=new Set(),merged=[];
        old.forEach(function(f){
          if(!patch.has(f.f)){merged.push(f);return;}
          if(placed.has(f.f))return;
          placed.add(f.f);
          freshPatched.forEach(function(x){if(x.f===f.f)merged.push(x);});
        });
        freshPatched.forEach(function(x){if(!placed.has(x.f))merged.push(x);});
        return encodeFields(merged);
      }
      const raw = new Uint8Array(brush._rawMeta);
      const oldId = (brush.oldTexId || '').toUpperCase();
      const newId = (brush.texId || (brush.png ? util.md5(brush.png) : '')).toUpperCase();
      if (oldId && newId && oldId !== newId && oldId.length === newId.length) {
        const oldBytes = util.utf8Encode(oldId), newBytes = util.utf8Encode(newId);
        for (let i = 0; i + oldBytes.length <= raw.length; i++) {
          let same = true;
          for (let k = 0; k < oldBytes.length; k++) if (raw[i + k] !== oldBytes[k]) { same = false; break; }
          if (same) raw.set(newBytes, i);
        }
      }
      return raw;
    }
    /* texId 显式给空串 = 「本笔刷没有自定义 mask，笔尖由 App 内置图库提供」
       （画世界官方内置笔刷的 f7 就是空）。不能用 `||` 兜底成 md5，否则空串被
       当成缺失，又写回一个 App 找不到的 mask 名。未给（undefined）才回落 md5。 */
    const texId = brush.texId !== undefined && brush.texId !== null
      ? brush.texId
      : (brush.png ? util.md5(brush.png).toUpperCase() : '');
    return buildMetadata(Object.assign({}, brush, { pkgId: brush.pkgId || opts.pkgId, texId: texId }));
  }

  function disablePressureSwitches(meta, brush, pressure) {
    if (pressure !== false) return meta;
    function fullFields(raw) {
      const fields = readFields(raw, 0, raw.length);
      const last = fields[fields.length - 1];
      return last && last.raw.byteOffset + last.raw.length === raw.byteOffset + raw.length ? fields : null;
    }
    function uniqueEnabled(fields, id) {
      const found = fields.filter(f => f.f === id);
      return found.length === 1 && found[0].w === 0 && found[0].v === 1 ? found[0] : null;
    }
    const fields = fullFields(meta);
    if (!fields) return meta;
    // Native f110 can bypass the generic pressure mapping in either layer.
    // Keep the stored colour sliders, random colour and other independent flags.
    const mainColor = uniqueEnabled(fields, 110);
    const links = fields.filter(f => f.f === 121);
    const link = links.length === 1 && links[0].w === 2 && uniqueEnabled(fields, 119) ? links[0] : null;
    const sub = link && fullFields(link.v);
    const remove = sub ? [uniqueEnabled(sub, 110)] : [];
    const retained = brush.bruLinkTemplate && brush.bruLinkTemplate.length && !brush.bruDualSubBrush;
    if (sub && retained) {
      // An active native linked layer bypasses the regular secondary writer.
      for (const id of [36, 47]) remove.push(uniqueEnabled(sub, id));
    }
    const rewriteSub = remove.some(f => f !== null);
    if (!mainColor && !rewriteSub) return meta;
    return encodeFields(fields.filter(f => f !== mainColor).map(f => {
      if (f !== link || !rewriteSub) return f;
      return { f: 121, w: 2, v: encodeFields(sub.filter(item => !remove.includes(item))) };
    }));
  }

  function retainModernRotationOffInV7(meta, off) {
    if (!off) return meta;
    function exactFields(raw) {
      const fields = readFields(raw, 0, raw.length), last = fields[fields.length - 1];
      return last && last.raw.byteOffset + last.raw.length === raw.byteOffset + raw.length ? fields : null;
    }
    function only(fields, id) {
      const hits = fields.filter(field => field.f === id);
      return hits.length === 1 ? hits[0] : null;
    }
    function addOff(fields) {
      if (!fields) return false;
      const proto = only(fields, 37), legacy = only(fields, 19);
      if (proto?.w !== 0 || proto.v !== 31 || legacy?.w !== 0 || legacy.v !== 1 ||
          fields.some(field => field.f === 115)) return false;
      // v8 native omission means off. v7 readers otherwise fall back to f19.
      fields.push({ f: 115, w: 0, v: 0 });
      return true;
    }
    const fields = exactFields(meta);
    if (!fields) return meta;
    let changed = off.main && addOff(fields);
    if (off.sub) {
      const active = only(fields, 119), link = only(fields, 121);
      const sub = active?.w === 0 && active.v === 1 && link?.w === 2 ? exactFields(link.v) : null;
      if (addOff(sub)) {
        fields[fields.indexOf(link)] = { f: 121, w: 2, v: encodeFields(sub) };
        changed = true;
      }
    }
    return changed ? encodeFields(fields) : meta;
  }

  function disableTextureSwitches(meta, off) {
    if (off !== true) return meta;
    function scan(raw) {
      const fields = readFields(raw, 0, raw.length), last = fields[fields.length - 1];
      return last && last.raw.byteOffset + last.raw.length === raw.byteOffset + raw.length ? fields : null;
    }
    function one(fields, id, wire) {
      const matches = fields.filter(f => f.f === id);
      return matches.length === 1 && matches[0].w === wire ? matches[0] : null;
    }
    const fields = scan(meta);
    if (!fields) return meta;
    const top = one(fields, 28, 0);
    const link = one(fields, 119, 0)?.v === 1 ? one(fields, 121, 2) : null;
    const child = link && scan(link.v);
    const nested = child && one(child, 28, 0);
    // Do not remove dormant values, material references or attached imagery.
    if (top?.v !== 1 && nested?.v !== 1) return meta;
    return encodeFields(fields.filter(f => f !== top || top.v !== 1).map(f =>
      f === link && nested?.v === 1
        ? { f: 121, w: 2, v: encodeFields(child.filter(f => f !== nested)) } : f));
  }

  function exportMetadata(brush, opts) {
    const meta = disablePressureSwitches(metadataFor(brush, opts), brush, opts.pressure);
    return withDualSpacing(disableTextureSwitches(meta, opts.noTextureBake), opts.spacingOverride);
  }

  function withDualSpacing(meta, spacingPct) {
    if (!(spacingPct > 0)) return meta;
    const fields = readFields(meta, 0, meta.length);
    const link = fields.reverse().find(f => f.f === 121 && f.w === 2);
    if (!link) return meta;
    const sub = readFields(link.v, 0, link.v.length);
    const last = sub[sub.length - 1];
    if (!last || last.raw.byteOffset + last.raw.length !== link.v.byteOffset + link.v.length) return meta;
    const value = Math.fround(Math.max(0.001, Math.min(10, spacingPct / 100)));
    const spacing = sub.filter(f => f.f === 17);
    if (spacing.length === 1 && spacing[0].w === 5 && spacing[0].v === value) return meta;
    const field = { f: 17, w: 5, v: value };
    if (spacing.length) {
      sub.splice(sub.indexOf(spacing[0]), 1, field);
      for (let i = 1; i < spacing.length; i++) sub.splice(sub.indexOf(spacing[i]), 1);
    } else sub.push(field);
    const start = link.raw.byteOffset - meta.byteOffset;
    return util.concat([meta.subarray(0, start), u8arr(fBytes(121, encodeFields(sub))), meta.subarray(start + link.raw.length)]);
  }

  function exactField(fields, id, wire) {
    const entries = fields.filter(f => f.f === id);
    return entries.length === 1 && entries[0].w === wire ? entries[0].v : undefined;
  }

  // A complete numeric nib is meaningful without a shape resource. A
  // missing/undecodable linked image must never be treated as such a nib.
  function parameterNib(fields) {
    if (fields.some(f => f.f === 7 || (f.f === 32 && f.v))) return false;
    const size = exactField(fields, 8, 5), ratio = exactField(fields, 22, 5);
    const hardness = exactField(fields, 23, 5);
    return Number.isFinite(size) && size > 0 && ratio > 0 && ratio <= 1 && hardness >= 0 && hardness <= 1;
  }

  /* 【第298轮】50B 索引头里副笔的四项字段（+0x1d 内置笔尖旗标、+0x21 内置纹理旗标、
     +0x25 副笔尖 PNG 长度、+0x29 副笔纹理 PNG 长度）必须与 f121 子消息的 f6/f7 及尾部 PNG 对应：
     - 之前把「副笔尖 + 副笔纹理」总长全塞进 +0x25、+0x29 置 0，App 导入时按 +0x25 把两张图拼接块
       算 md5 覆盖 DB 的副笔 maskTexPath，且因 +0x29=0 不解出副笔纹理；
     - 副笔用 psN 内置笔尖（如金属勾线01 / 金属亮片04 的 ps22）时，+0x20 置 1、+0x25=0，
       尾部唯一的 PNG 是副笔纹理，长度写进 +0x29。 */
  function describeRetainedSecondary(meta, template) {
    if (!template || !template.length) return null;
    function exactFields(raw) {
      const fields = readFields(raw, 0, raw.length);
      const tail = fields[fields.length - 1];
      return tail && tail.raw.byteOffset + tail.raw.length === raw.byteOffset + raw.length ? fields : [];
    }
    function builtinIds(fields) {
      const shape = exactField(fields, 7, 2), grain = exactField(fields, 6, 2);
      if (!shape || !grain) return null;
      const tip = util.utf8Decode(shape).replace(/\u0000+$/, '');
      const tex = util.utf8Decode(grain).replace(/\u0000+$/, '');
      return /^ps\d+$/i.test(tip) && /^pt\d+$/i.test(tex) ? { tip, tex } : null;
    }
    const top = exactFields(meta), link = exactField(top, 121, 2);
    if (!link || exactField(top, 119, 0) !== 1) return null;
    // A parameter-only f121 still needs the active sub-brush directory
    // entry, with neither a built-in flag nor an appended image.
    const original = exactFields(template), output = exactFields(link);
    const plain = fields => !fields.some(f => f.f === 6 || f.f === 28 || f.f === 31) && parameterNib(fields);
    if (plain(original) && plain(output))
      return { builtinTip: false, builtinTex: false, shapeLen: 0, grainLen: 0 };
    // Native active BRU layers with a builtin tip and texture can have
    // no trailing PNG at all. The descriptor must still mark both assets.
    const previous = builtinIds(original), written = builtinIds(output);
    if (!previous || !written || previous.tip !== written.tip || previous.tex !== written.tex) return null;
    return { builtinTip: true, builtinTex: true, shapeLen: 0, grainLen: 0 };
  }

  function splitEmbeddedSub(embedded, sub, meta) {
    const len = embedded && embedded.length ? embedded.length : 0;
    let subF6 = sub && sub.texAssetId ? String(sub.texAssetId) : '';
    let subF7 = sub ? String(sub.texId || sub.oldTexId || '') : '';
    if (meta && meta.length) {
      const top = readFields(meta, 0, meta.length);
      for (let i = 0; i < top.length; i++) {
        if (top[i].f === 121 && top[i].w === 2 && top[i].v) {
          const sf = readFields(top[i].v, 0, top[i].v.length);
          for (let j = 0; j < sf.length; j++) {
            if (sf[j].f === 6 && sf[j].w === 2) subF6 = util.utf8Decode(sf[j].v).replace(/\u0000+$/, '');
            if (sf[j].f === 7 && sf[j].w === 2) subF7 = util.utf8Decode(sf[j].v).replace(/\u0000+$/, '');
          }
        }
      }
    }
    const subBuiltinTip = !!(
      (sub && (sub.noShape || sub.bruBuiltinTipRef)) ||
      /^ps\d+$/i.test(subF7)
    );
    const subBuiltinTex = /^pt\d+$/i.test(subF6);
    if (subBuiltinTip) {
      return { builtinTip: true, builtinTex: subBuiltinTex && len === 0, shapeLen: 0, grainLen: len };
    }
    if (len > 8) {
      let en1 = -1, p = 8;
      while (p + 12 <= len) {
        const clen = util.u32(embedded, p);
        const cend = p + 12 + clen;
        if (cend > len) break;
        if (embedded[p + 4] === 0x49 && embedded[p + 5] === 0x45 && embedded[p + 6] === 0x4e && embedded[p + 7] === 0x44) { en1 = cend; break; }
        p = cend;
      }
      if (en1 > 0 && en1 < len) {
        return { builtinTip: false, builtinTex: false, shapeLen: en1, grainLen: len - en1 };
      }
    }
    return { builtinTip: false, builtinTex: subBuiltinTex && len === 0, shapeLen: len, grainLen: 0 };
  }

  // 画世界 Pro 3.5.0 (329), native flat / grouped / renamed exports.
  // HSJGRP01 lives in the reserved header; the final record end includes
  // the UTF-8 JSON trailer. Indices are zero-based physical brush records.
  const GROUP_MARK = 'HSJGRP01';
  const GROUP_FORMAT = 'huashijiepro.brush-groups';
  const GROUP_LIMIT = 1024 * 1024;

  function checkedGroups(groups, count, writing) {
    if (!Array.isArray(groups) || !groups.length || groups.length > 3000 || !count || count > 3000) return null;
    const seen = new Set(), out = [];
    let total = 0;
    const valid = name => typeof name === 'string' && name.length <= 256 && !!name.trim() &&
      !/[\x00-\x1f\x7f]/.test(name);
    for (const g of groups) {
      if (!g || !valid(g.name) || !Array.isArray(g.sections) ||
          !g.sections.length || g.sections.length > 3000) return null;
      const sections = [];
      let root = null;
      for (const s of g.sections) {
        if (!s || (s.name !== null && !valid(s.name)) || !Array.isArray(s.brushes)) return null;
        const brushes = [];
        for (const i of s.brushes) {
          if (!Number.isInteger(i) || i < 0 || i >= count || seen.has(i)) return null;
          seen.add(i);
          brushes.push(i);
        }
        if (s.name === null) {
          if (root) return null;
          root = { name:null, brushes };
        } else {
          if (root && !writing) return null;
          sections.push({ name:s.name, brushes });
        }
      }
      // The importer rejects a missing last section. All four native
      // exports have it, even when every brush is assigned to a subgroup.
      if (!root && !writing) return null;
      sections.push(root || { name:null, brushes:[] });
      total += sections.length;
      if (total > 6000) return null;
      out.push({ name:g.name, sections });
    }
    return seen.size === count ? out : null;
  }

  function groupBytes(layout, count) {
    if (!layout) return null;
    const groups = checkedGroups(layout, count, true);
    if (!groups) throw new Error('画世界分组无效或未完整对应导出的笔刷');
    const data = util.utf8Encode(JSON.stringify({ format:GROUP_FORMAT, version:1, groups }));
    if (data.length > GROUP_LIMIT) throw new Error('画世界分组信息过大，请分批导出');
    return data;
  }

  function appendGroups(out, dv, offset, data) {
    out.set(util.utf8Encode(GROUP_MARK), 22);
    dv.setUint32(30, offset, false);
    dv.setUint32(34, data.length, false);
    out.set(data, offset);
  }

  /* Build a single-brush .bru file */
  function writeBrush(brush, opts) {
    opts = opts || {};
    const groups = groupBytes(opts.bruGroups, 1);
    const noImage = !!(brush.noShape || brush.bruBuiltinTipRef);
    const img = noImage ? new Uint8Array(0) : brush.png;
    if (!noImage && (!img || !img.length)) throw new Error('缺少笔尖图像数据');
    const meta = exportMetadata(brush, opts);
    const embedded = brush.embeddedSubPng && brush.embeddedSubPng.length ? brush.embeddedSubPng : null;
    const sub = brush.bruDualSubBrush;
    const hasMaterialSecondary = !!(embedded || (sub && (sub.noShape || sub.bruBuiltinTipRef)));
    const retainedSecondary = hasMaterialSecondary ? null : describeRetainedSecondary(meta, brush.bruLinkTemplate);
    const hasSecondary = hasMaterialSecondary || !!retainedSecondary;
    /* 【第231轮】noShape 也能带纹理段：楠.bru「眼睛」的原生布局就是「无笔尖图 + f6 纹理像素」
       （rec+0x52=0、imgLen=0、texLen=实长，实测 _probe/verify230）。此前 `!noShape &&`
       把这条布局整个堵死，眼睛类笔刷往返保真无从表达。 */
    const texture = brush.bruTextureBytes;
    const texLength = texture ? texture.length : 0;
    const total = BODY_START + meta.length + img.length + texLength + (embedded ? embedded.length : 0) + (groups ? groups.length : 0);
    if (total > 0xffffffff) throw new Error('单支 BRU 超过 4GB，无法写出');
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    out.set(util.utf8Encode(MAGIC), 0);
    dv.setUint32(6, 8, false);            // container version 8
    dv.setUint32(10, total, false);       // total size
    dv.setUint32(14, 1, false);           // brush count
    dv.setUint32(18, 1, false);           // flag
    const rec = CONTAINER_HEAD;
    dv.setUint32(rec + 0x56, meta.length, false);            // meta length
    dv.setUint32(rec + 0x5e, img.length, false);             // image length
    dv.setUint32(rec + 0x62, texLength, false);              // separate texture length
    if (noImage) {
      if (brush.bruBuiltinTipRef && (retainedSecondary || brush._bruNativeBuiltinMain === brush.texId)) {
        dv.setUint32(rec + 0x52, 1, false);
      }
      /* 450B 小方块式（rec+0x52=1 + 三个 0xFFFFFFFF）只适用于**无任何附加数据**的记录；
         带纹理段时改用楠.bru「眼睛」式（rec+0x52=0、imgLen=0、texLen=实长），
         两种变体的解析都由 parseBru 覆盖（楠.bru #1 即眼睛式，实测）。 */
      if (!texLength && !hasSecondary) {
        dv.setUint32(rec + 0x52, 1, false);
        dv.setUint32(rec + 0x5a, 0xffffffff, false);
        if (!brush.bruBuiltinTipRef) dv.setUint32(rec + 0x5e, 0xffffffff, false);
        dv.setUint32(rec + 0x62, 0xffffffff, false);
      }
    }
    // 原生单支 BRU：记录 end 覆盖主图之后追加的副笔尖 PNG；img length 仍只算主图
    dv.setUint32(rec + 0x66, total, false); // end
    out.set(meta, BODY_START);
    out.set(img, BODY_START + meta.length);
    if (texLength) out.set(texture, BODY_START + meta.length + img.length);
    if (hasSecondary) {
      // Native single-export fixture: trailing 22-byte descriptor starts at 128.
      out[rec + 0x6a] = 1;
      const s0 = retainedSecondary || splitEmbeddedSub(embedded, sub, meta);
      if (s0.builtinTip) out[rec + 0x6e] = 1;
      if (s0.builtinTex) out[rec + 0x72] = 1;
      if (embedded) {
        dv.setUint32(rec + 0x73, s0.shapeLen, false);
        dv.setUint32(rec + 0x77, s0.grainLen, false);
        out.set(embedded, BODY_START + meta.length + img.length + texLength);
      }
    }
    if (groups) appendGroups(out, dv, total - groups.length, groups);
    return out;
  }

  /* Build a multi-brush .bru pack (container v7 layout used by 画世界Pro):
     header + 128-byte record (brush 1) + for every other brush a 50-byte index block,
     its metadata and its tip image. This keeps a whole .abr / .brushset together. */
  function writePack(brushes, opts) {
    opts = opts || {};
    if (!brushes || !brushes.length) throw new Error('没有可打包的笔刷');
    if (brushes.length > 3000) throw new Error('单个 .bru 笔刷数量过多');
    /* 单支必须走单支布局：画世界自己导出的 .bru 一律是 version 8 / flag 1，
       而多支布局写的是 version 7 / flag 0。界面默认按"整包"分支导出，单支笔刷
       以前也被包进 v7，结果与 App 原生导出不一致（第179轮实测差异）。 */
    if (brushes.length === 1) return writeBrush(brushes[0], opts);
    const groups = groupBytes(opts.bruGroups, brushes.length);
    const items = brushes.map(function (b) {
      // Native mixed packs such as 楠.bru use a zero main-image length for
      // procedural records, including records with their own texture block.
      const noImage = !!(b.noShape || b.bruBuiltinTipRef);
      const pngBytes = noImage ? new Uint8Array(0) : b.png;
      if (!noImage && (!pngBytes || !pngBytes.length)) throw new Error('缺少笔尖图像数据: ' + (b.name || ''));
      const meta = exportMetadata(b, opts);
      const embedded = b.embeddedSubPng || new Uint8Array(0);
      const sub = b.bruDualSubBrush || b.dualSubBrush;
      const hasMaterialSecondary = !!(embedded.length || (sub && (sub.noShape || sub.bruBuiltinTipRef)));
      const retainedSecondary = hasMaterialSecondary ? null : describeRetainedSecondary(meta, b.bruLinkTemplate);
      const hasSecondary = hasMaterialSecondary || !!retainedSecondary;
      const texture = b.bruTextureBytes || new Uint8Array(0);
      const builtinTexture = b.hasTexture && b.texAssetId && !texture.length;
      return { meta, img: pngBytes, texture, embedded, sub, hasSecondary, retainedSecondary, builtinTip: b.bruBuiltinTipRef, builtinTexture };
    });
    const hasTextureBlocks = !!groups || items.some(it => it.texture.length);
    if (!hasTextureBlocks) {
      for (let i = 0; i < items.length; i++) {
        items[i].meta = retainModernRotationOffInV7(items[i].meta, brushes[i]._bruV7DirectionOff);
      }
    }
    let total = BODY_START + (groups ? groups.length : 0);
    for (let i = 0; i < items.length; i++) {
      total += items[i].meta.length + items[i].img.length + items[i].texture.length + items[i].embedded.length;
      if (i > 0) total += 50;
    }
    if (total > 0xffffffff) throw new Error('打包后文件超过 4GB');
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    out.set(util.utf8Encode(MAGIC), 0);
    dv.setUint32(6, hasTextureBlocks ? 8 : 7, false);
    dv.setUint32(10, total, false);     // total size
    dv.setUint32(14, items.length, false);
    dv.setUint32(18, hasTextureBlocks ? 1 : 0, false);
    let pos = BODY_START;
    // brush 1: describe it in the 128-byte record
    if (items[0].builtinTip) dv.setUint32(CONTAINER_HEAD + 0x52, 1, false);
    dv.setUint32(CONTAINER_HEAD + 0x56, items[0].meta.length, false);
    dv.setUint32(CONTAINER_HEAD + 0x5e, items[0].img.length, false);
    dv.setUint32(CONTAINER_HEAD + 0x62, items[0].texture.length, false);
    if (items[0].builtinTip && !items[0].texture.length && !items[0].hasSecondary) {
      dv.setUint32(CONTAINER_HEAD + 0x5a, 0xffffffff, false);
      dv.setUint32(CONTAINER_HEAD + 0x62, 0xffffffff, false);
    }
    dv.setUint32(CONTAINER_HEAD + 0x66, pos + items[0].meta.length + items[0].img.length + items[0].texture.length + items[0].embedded.length, false);
    out.set(items[0].meta, pos); pos += items[0].meta.length;
    out.set(items[0].img, pos); pos += items[0].img.length;
    out.set(items[0].texture, pos); pos += items[0].texture.length;
    if (items[0].hasSecondary) {
      out[CONTAINER_HEAD + 0x6a] = 1;
      const s0 = items[0].retainedSecondary || splitEmbeddedSub(items[0].embedded, items[0].sub, items[0].meta);
      if (s0.builtinTip) out[CONTAINER_HEAD + 0x6e] = 1;
      if (s0.builtinTex) out[CONTAINER_HEAD + 0x72] = 1;
      dv.setUint32(CONTAINER_HEAD + 0x73, s0.shapeLen, false);
      dv.setUint32(CONTAINER_HEAD + 0x77, s0.grainLen, false);
    }
    out.set(items[0].embedded, pos); pos += items[0].embedded.length;
    for (let i = 1; i < items.length; i++) {
      const blockPos = pos;
      const metaLen = items[i].meta.length, imgLen = items[i].img.length;
      const endOff = blockPos + 50 + metaLen + imgLen + items[i].texture.length + items[i].embedded.length;
      if (items[i].builtinTip) out[blockPos + 3] = 1;
      if (items[i].builtinTexture) out[blockPos + 7] = 1;
      dv.setUint32(blockPos + 0x08, metaLen, false);
      dv.setUint32(blockPos + 0x10, imgLen, false);
      dv.setUint32(blockPos + 0x14, items[i].texture.length, false);
      dv.setUint32(blockPos + 0x18, groups && i === items.length - 1 ? total : endOff, false);
      if (items[i].hasSecondary) {
        out[blockPos + 0x1c] = 1;
        const si = items[i].retainedSecondary || splitEmbeddedSub(items[i].embedded, items[i].sub, items[i].meta);
        if (si.builtinTip) out[blockPos + 0x20] = 1;
        if (si.builtinTex) out[blockPos + 0x24] = 1;
        dv.setUint32(blockPos + 0x25, si.shapeLen, false);
        dv.setUint32(blockPos + 0x29, si.grainLen, false);
      }
      pos = blockPos + 50;
      out.set(items[i].meta, pos); pos += metaLen;
      out.set(items[i].img, pos); pos += imgLen;
      out.set(items[i].texture, pos); pos += items[i].texture.length;
      out.set(items[i].embedded, pos); pos += items[i].embedded.length;
    }
    if (groups) {
      appendGroups(out, dv, pos, groups);
      pos += groups.length;
    }
    if (pos !== total) throw new Error('内部长度不一致 (' + pos + '/' + total + ')');
    return out;
  }

  /* ---------- reader ---------- */
  function readGroups(bytes, brushes, warnings) {
    if (bytes.length < 38 || util.ascii(bytes, 22, 8) !== GROUP_MARK) return null;
    const count = util.u32(bytes, 14), start = util.u32(bytes, 30), length = util.u32(bytes, 34);
    // An inconsistent index must not assign a brush to the wrong section.
    function unsupported() {
      warnings.push('画世界分组信息不完整或版本不受支持，已按原顺序读取笔刷，未套用分组。');
      return null;
    }
    if (util.u32(bytes, 6) !== 8 || util.u32(bytes, 18) !== 1 || util.u32(bytes, 10) !== bytes.length ||
        count !== brushes.length || !count || length > GROUP_LIMIT || start + length !== bytes.length) return unsupported();
    let pos = 100;
    for (let i = 0; i < count; i++) {
      if (pos + 50 > start) return unsupported();
      const end = util.u32(bytes, pos + 24);
      const size = off => util.u32(bytes, pos + off) === 0xffffffff ? 0 : util.u32(bytes, pos + off);
      const required = pos + 50 + size(8) + size(16) + size(20) +
        (bytes[pos + 28] === 1 ? size(37) + size(41) : 0);
      if (required > Math.min(end, start) || (i === count - 1 && end !== bytes.length)) return unsupported();
      pos = end;
    }
    let meta;
    try {
      const text = util.utf8Decode(bytes, start);
      const encoded = util.utf8Encode(text);
      if (encoded.length !== length || encoded.some((v, i) => bytes[start + i] !== v)) return unsupported();
      meta = JSON.parse(text);
    } catch (_) { return unsupported(); }
    const groups = meta && meta.version === 1 && meta.format === GROUP_FORMAT && checkedGroups(meta.groups, count);
    if (!groups) return unsupported();
    // Native import displays section member order, not physical record order.
    // Resolve linked tips first; then remap to the final list exactly once.
    const snapshot = { groups, count }, ordered = [];
    for (const parent of groups) {
      for (const section of parent.sections) {
        section.brushes = section.brushes.map(i => {
          const b = brushes[i];
          b.groupPath = section.name === null ? [parent.name] : [parent.name, section.name];
          b.group = b.groupPath[b.groupPath.length - 1];
          b._bruLayout = snapshot;
          b._bruPhysicalIndex = i;
          b._bruLayoutIndex = ordered.length;
          b._bruOriginalGroup = b.group;
          ordered.push(b);
          return b._bruLayoutIndex;
        });
      }
    }
    ordered.forEach((b, i) => { brushes[i] = b; });
    snapshot.signature = JSON.stringify(groups);
    snapshot.bytes = new Uint8Array(bytes);
    return groups;
  }

  function isBru(bytes) {
    return bytes.length > 8 && util.ascii(bytes, 0, 6) === MAGIC;
  }

  const SKIP_FIELDS = new Set([7, 46, 120, 121, 147, 148]);

  function readFields(bytes, start, end) {
    const fields = [];
    let p = start;
    while (p < end) {
      const fieldStart = p;
      let tagVal = 0, shift = 0, ok = false;
      let q = p;
      while (q < end) {
        const c = bytes[q++];
        tagVal += (c & 0x7f) * Math.pow(2, shift);
        if (!(c & 0x80)) { ok = true; break; }
        shift += 7;
        if (shift > 56) break;
      }
      if (!ok) break;
      const f = Math.floor(tagVal / 8), w = tagVal % 8;
      if (f === 0 || f > 100000) break;
      p = q;
      if (w === 0) {
        let v = 0, lowBits = 0; shift = 0;
        while (p < end) {
          const c = bytes[p++];
          v += (c & 0x7f) * Math.pow(2, shift);
          if (shift < 32) lowBits |= (c & 0x7f) << shift;
          if (!(c & 0x80)) break;
          shift += 7;
          if (shift > 63) return fields;
        }
        // Texture adjustment fields are protobuf int32. Negative values use a ten-byte varint.
        /* 【第233轮】f16（画笔颜色）也是 int32：源里「白」写的是 64 位补码 -1，用 v 累加会超过安全整数、
           再 |0 变成 0（白变黑）；-20544 也会丢精度成 -20480。fieldmatrix 审计里 116 支受损。 */
        fields.push({ f, w, v: f === 16 || f === 33 || f === 35 || f === 82 ? lowBits : v });
      } else if (w === 5) {
        if (p + 4 > end) break;
        fields.push({ f, w, v: new DataView(bytes.buffer, bytes.byteOffset + p, 4).getFloat32(0, true) });
        p += 4;
      } else if (w === 1) {
        if (p + 8 > end) break;
        fields.push({ f, w, v: bytes.subarray(p, p + 8) });
        p += 8;
      } else if (w === 2) {
        let l = 0; shift = 0;
        while (p < end) {
          const c = bytes[p++];
          l += (c & 0x7f) * Math.pow(2, shift);
          if (!(c & 0x80)) break;
          shift += 7;
        }
        if (p + l > end) break;
        fields.push({ f, w, v: bytes.subarray(p, p + l) });
        p += l;
      } else break;
      fields[fields.length - 1].raw = bytes.subarray(fieldStart, p);
    }
    return fields;
  }

  function fieldsToObj(fields) {
    const o = {};
    for (const it of fields) o[it.f] = it.v;
    return o;
  }

  function encodeFields(fields) {
    return util.concat(fields.map(function (f) {
      if (f.raw) return f.raw;
      if (f.w === 0) return u8arr(fVarint(f.f, f.v));
      if (f.w === 5) return u8arr(fF32(f.f, f.v));
      if (f.w === 2) return u8arr(fBytes(f.f, f.v));
      return util.concat([u8arr(tag(f.f, f.w)), f.v]);
    }));
  }

  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  function findPng(bytes, from, limit) {
    const end = Math.min(bytes.length - 8, from + (limit || 20000000));
    for (let i = from; i < end; i++) {
      if (bytes[i] !== 0x89) continue;
      let ok = true;
      for (let k = 0; k < 8; k++) if (bytes[i + k] !== PNG_SIG[k]) { ok = false; break; }
      if (ok) return i;
    }
    return -1;
  }

  function looksLikeMetaStart(bytes, i) {
    if (bytes[i] !== 0x0a) return false;
    const len = bytes[i + 1];
    if (len < 8 || len > 60) return false;
    for (let k = 0; k < len; k++) {
      const c = bytes[i + 2 + k];
      if (c < 32 || c > 126) return false;
    }
    const nt = i + 2 + len;
    return bytes[nt] === 0x12;
  }

  /* Block-driven multi-brush reader. Fallbacks keep older/odd containers readable. */
  function parseBru(bytes, parseOpts) {
    const steps = parseBruSteps(bytes, parseOpts);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  // 只报告物理记录。末尾解析双笔关系时的临时副笔不进入预览。
  function* parseBruSteps(bytes, parseOpts) {
    if (!isBru(bytes)) throw new Error('不是画世界Pro .bru 文件');
    const version = util.u32(bytes, 6);
    const totalSize = util.u32(bytes, 10);
    const count = util.u32(bytes, 14);
    const rec = CONTAINER_HEAD;
    const firstMetaLen = util.u32(bytes, rec + 0x56);
    const firstImgLen = util.u32(bytes, rec + 0x5e);
    const firstTextureLen = util.u32(bytes, rec + 0x62);
    const firstEnd = util.u32(bytes, rec + 0x66);
    const brushes = [];
    const warnings = [];

    function pngEndAt(off, limit) {
      let p = off + 8;
      const stop = limit === undefined ? bytes.length : Math.min(bytes.length, limit);
      while (p + 12 <= stop) {
        const len = util.u32(bytes, p);
        const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
        const end = p + 12 + len;
        if (end > stop) return -1;
        if (type === 'IEND') return end;
        p = end;
      }
      return -1;
    }

    function pushBrush(metaStart, metaEnd, pngStart, pngEnd, embeddedMeta, extraEnd, textureLen, subHeader, builtinMain) {
      const rawMeta = embeddedMeta || bytes.subarray(metaStart, metaEnd);
      const fields = readFields(rawMeta, 0, rawMeta.length);
      const o = fieldsToObj(fields);
      // 字段语义依据实机标定：画世界字段映射记录
      const num = (v, dflt) => (typeof v === 'number' && isFinite(v) ? v : dflt);
      const name = o[3] ? util.utf8Decode(o[3]) : '';
      const size = num(o[8], 100);
      const minSizePct = typeof o[50] === 'number' ? o[50] : null;   // 最小直径（f50）
      const spacing = num(o[17], 0.1);                                // 间距（f17）
      const tailField = fields[fields.length - 1];
      const completeMeta = tailField && tailField.raw.byteOffset + tailField.raw.length === rawMeta.byteOffset + rawMeta.length;
      let nativeSpacingFormula, nativeBuiltinMain, nativeRandomAngleOff, nativePositionScatterOnly;
      if (completeMeta) {
        // Only a normal physical record with a native no-image header can
        // prove that its sole psN resource was not an attached bitmap.
        if (builtinMain) {
          const ids = fields.filter(f => f.f === 7);
          const shape = fields.filter(f => f.f === 31);
          if (ids.length === 1 && ids[0].w === 2 &&
              (shape.length === 0 || (shape.length === 1 && shape[0].w === 0 && shape[0].v === 1))) {
            const id = util.utf8Decode(ids[0].v);
            if (/^ps[1-9][0-9]*$/i.test(id)) nativeBuiltinMain = id;
          }
        }
        // Position scatter and random stamp angle are separate native controls.
        // Evidence only: a malformed or duplicate axis is not a known-off axis.
        if (version === 7 || version === 8) {
          const angle = fields.filter(f => f.f === 21);
          nativeRandomAngleOff = angle.length === 0 || (angle.length === 1 && angle[0].w === 5 && angle[0].v === 0);
          const on = fields.filter(f => f.f === 56), spread = fields.filter(f => f.f === 58);
          nativePositionScatterOnly = nativeRandomAngleOff && on.length === 1 && on[0].w === 0 && on[0].v === 1 &&
            spread.length === 1 && spread[0].w === 5 && Number.isFinite(spread[0].v) && spread[0].v > 0;
        }
        const mode = fields.filter(f => f.f === 90);
        if (mode.length === 0) nativeSpacingFormula = null;
        else if (mode.length === 1 && mode[0].w === 0 && (mode[0].v === 0 || mode[0].v === 1)) nativeSpacingFormula = mode[0].v;
      }
      const alpha = num(o[13], 1);                                    // 不透明度（f13）
      const flowPct = num(o[25], 1);                                  // 流量（f25）
      const smallAlpha = num(o[14], alpha);                           // 最小不透明度（f14）
      const minFlowPct = num(o[51], flowPct);                         // 最小流量（f51）
      const sizeJitterPct = num(o[10], 0) * 100;                      // 大小随机（f10）
      const spacingJitterPct = num(o[18], 0) * 100;                   // 间距随机（f18）
      const flowJitterPct = num(o[27], 0) * 100;                      // 流量随机（f27）
      const countJitterPct = num(o[60], 0) * 100;                     // 数量随机（f60）
      const angleDeg = num(o[20], 0);                                 // 旋转（f20，度）
      const angleJitterDeg = num(o[21], 0);                           // 旋转随机（f21，度）
      const roundnessPct = num(o[22], 1) * 100;                       // 圆度（f22）
      const hardnessPct = num(o[23], 1) * 100;                        // 硬度（f23）
      const scatterOn = !!o[56];                                      // 散布开关（f56）
      const scatterPct = num(o[58], 0) * 100;                         // 散布强度（f58）
      const scatterBothAxes = !!o[57];                                // 散布两轴（f57）
      const scatterCount = Math.max(1, Math.round(num(o[59], 1)));    // 数量（f59）
      const textureOn = !!o[28];                                      // 纹理开关（f28）
      const texScale = num(o[24], 1);                                 // 纹理缩放（f24）
      const texBrightness = num(o[35], 51);                           // 纹理亮度（f35）
      const texContrast = num(o[33], 100);                            // 纹理对比度（f33）
      const texDepth = num(o[123], 0);                                // 纹理深度（f123）
      const wetOn = !!o[100];                                         // 湿边开关（f100）
      // The native 100% settings encode zero by leaving their fields
      // absent (_calib26). Dormant unset sliders still expose no effect.
      const wetStrengthRaw = o[101] === undefined ? 0 : num(o[101], 1); // 湿边强度（反向：1-x）
      const wetDepthRaw = o[129] === undefined ? 0 : num(o[129], 1);    // 湿边深度（反向）
      const mixOn = !!o[103];                                         // 混色开关（f103）
      const mixStrengthRaw = num(o[104], 1);                          // 混色强度（反向）
      const taperOn = !!o[74];                                        // 锥度开关（f74）
      /* 【第279轮】f75/f76 = 起笔 / 收笔锥度长度（实测刻度 0~8，8 对应 UI 最大档）。
         以前两个号不在已知字段里，靠 `_rawUnknown` 原样带过去——值不丢，但没有语义，
         跨格式（Procreate/ABR）就完全没有通道可走。现在解析成语义字段，BRU 往返照旧逐字节，
         跨格式处再按目标能力决定要不要报警。 */
      const taperStartLength = o[75] === undefined ? undefined : num(o[75], 0);
      const taperEndLength = o[76] === undefined ? undefined : num(o[76], 0);
      const taperSize = num(o[77], 1);                                // 锥度尺寸强度（f77）
      /* 【第230轮】源里到底有没有 f77/f78：有就必须原样写出（哪怕 f74 关着），
         没有就不要凭空补默认值，否则 183 支会被写成显式值。 */
      const bruTaperFields = o[77] !== undefined || o[78] !== undefined;
      const taperOpacity = num(o[78], 1);                             // 锥度不透明度（f78）
      const colorDynOn = !!o[61];                                     // 颜色动态（f61）
      const colorHue = num(o[62], 0), colorSat = num(o[63], 0), colorVal = num(o[64], 0);
      /* 【第216轮】f109 = 辅助颜色强度（0..1）= 画世界的「双色」/ Procreate 的 Secondary Color。
         真机标定见 buildMetadata 里 f109 的注释。只在颜色动态打开时才算数：f109 单独存在
         时 App 不生效，所以关掉 f61 就当 0，避免把惰性字段当成真的副色动态。 */
      const colorFgBg = colorDynOn ? Math.max(0, Math.min(1, num(o[109], 0))) : 0;
      // The native colour-pressure switch (f110) is independent of random
      // colour (f61) and opacity smoothing (f124).
      // Keep all raw fields for disabled controls and lossless native edits.
      const pressureColor = f => o[110]
        ? Math.max(0, Math.min(1, num(o[f], 0))) || undefined : undefined;
      const smoothingStrength = num(o[80], 0.2);                      // 平滑强度（f80）
      // 画世界Pro 3.0：f120=本笔刷uuid；f121 field2=包ID，field3及后续字段为副笔参数。
      let bruUuid = null, bruDualRef = null, bruLinkInfo = null, bruLinkTemplate = null;
      try {
        if (o[120] instanceof Uint8Array) bruUuid = util.utf8Decode(o[120]).replace(/ +$/, '');
        if (o[121] instanceof Uint8Array) {
          const msg = fieldsToObj(readFields(o[121], 0, o[121].length));
          const u1 = msg[1] instanceof Uint8Array ? util.utf8Decode(msg[1]) : null;
          const u2 = msg[2] instanceof Uint8Array ? util.utf8Decode(msg[2]) : null;
          if (!bruUuid && u1) bruUuid = u1;
          if (u2 && u2 !== bruUuid) bruDualRef = u2;
          bruLinkInfo = { primary: u1, packageId: u2,
            name: msg[3] instanceof Uint8Array ? util.utf8Decode(msg[3]) : '', enabled: !!o[119] };
          bruLinkTemplate = new Uint8Array(o[121]);
        }
      } catch (e) { /* ignore */ }
      const hollowPct = o[44] === undefined ? undefined : num(o[44], 0.5) * 100;                        // 中空度（f44）
      const antialiasLevel = num(o[96], 0);                           // 抗锯齿（f96）
      const borderOn = !!o[92];                                       // 混边开关（f92）
      const borderBlend = num(o[95], 0);                              // 混边混合（f95）
      const borderBrightness = num(o[93], 1) * 100;                   // 混边亮度（f93）
      const borderStrength = num(o[94], 1) * 100;                     // 混边强度（f94）
      const renderCount = Math.max(1, Math.round(num(o[97], 1)));     // 渲染数量（f97）
      const speedPressure = !!o[43];                                  // 速度模拟压感（f43）
      const pressureSize = !!o[36];                                   // 大小压力（f36）
      const legacyMinWidth = pressureSize && minSizePct === null && Number.isFinite(o[9]) && o[9] >= 0 && size > 0;
      const transferOn = !!o[47];                                     // 传递（f47）
      /* 【第194轮】压力页字段回读（第193轮真机标定）：
         f67 开关 / f117 `1−强度/100` / f134 `1=关闭`（反相）/ f138·f139 `面板%/100−1`。
         不读回来的话，原生 BRU 一旦走重建路径（改尺寸、forceRebuild）这几项就丢成默认值。 */
      const flowSmooth = !!o[67];                                     // 流量平滑（f67）
      const fingerPressPct = o[117] === undefined ? 100
        : Math.max(0, Math.min(100, (1 - num(o[117], 0)) * 100));      // 手指压力强度（f117）
      const fadeInOut = o[134] === undefined ? true : !o[134];         // 淡入淡出（f134：1=关闭）
      const sizeInfluencePct = o[138] === undefined ? 100
        : Math.max(-100, Math.min(100, (num(o[138], 0) + 1) * 100));   // 大小压力·压力影响（f138）
      const flowInfluencePct = o[139] === undefined ? 100
        : Math.max(-100, Math.min(100, (num(o[139], 0) + 1) * 100));   // 流量压力·压力影响（f139）
      let tip = null, rawTipPng = null;
      if (pngStart >= 0 && pngEnd > pngStart) {
        try {
          rawTipPng = bytes.slice(pngStart, pngEnd);
          if (parseOpts && parseOpts._predecodedTip && brushes.length === 0) {
            tip = parseOpts._predecodedTip;
          } else {
            const im = decodeBrushImage(rawTipPng);
            tip = { w: im.width, h: im.height, rgba: im.rgba };
          }
        } catch (e) {
          rawTipPng = null;
          warnings.push('第 ' + (brushes.length + 1) + ' 支笔刷图像解码失败（可能为 JPEG 纹理）');
        }
      }
      // 画世界 3.x 单支 BRU 会把“关联副笔尖”的 PNG 紧随主图之后内嵌；
      // 容器 count 仍是 1，需要在记录 end 之前的剩余区里继续找 PNG。
      const embeddedTips = [];
      let textureBytes, grainRgba;
      let extraStart = pngEnd;
      if (textureLen > 0 && pngEnd >= 0 && pngEnd + textureLen <= extraEnd && o[6] instanceof Uint8Array) {
        const id = util.utf8Decode(o[6]).replace(/\u0000+$/, '');
        const chunk = bytes.subarray(pngEnd, pngEnd + textureLen);
        if (/^[0-9a-f]{32}$/i.test(id) && util.md5(chunk) === id.toLowerCase()) {
          extraStart += textureLen;
          textureBytes = chunk;
          try {
            const im = decodeBrushImage(chunk);
            grainRgba = { w: im.width, h: im.height, rgba: im.rgba };
          } catch (e) { warnings.push(name + ': 自定义纹理原图已保留，预览解码失败'); }
        }
      }
      if (pngStart >= 0 && extraEnd && extraEnd > extraStart) {
        let ep = extraStart;
        while (ep < extraEnd) {
          const pj = findPng(bytes, ep, extraEnd - ep);
          if (pj < 0) break;
          const pe = pngEndAt(pj, extraEnd);
          if (pe < 0 || pe > extraEnd) break;
          try {
            const im = png.decode(bytes.subarray(pj, pe));
            /* 【第290轮（作者：Claude）】留原始 PNG 字节：重转写回时逐字节不变（f121 里的 f7 是它的 md5） */
            embeddedTips.push({ w: im.width, h: im.height, rgba: im.rgba, raw: bytes.slice(pj, pe) });
          } catch (e) { break; }
          ep = pe;
        }
      }
      const brush = {
        name: name || ('笔刷 ' + (brushes.length + 1)),
        tip,
        sizePx: size,
        spacingPct: spacing * 100,
        _bruNativeSpacingFormula: nativeSpacingFormula,
        minSizeRatio: Math.max(0, Math.min(1, minSizePct !== null ? minSizePct : legacyMinWidth ? o[9] / size : 1)),
        bruLegacyMinWidth: legacyMinWidth,
        bruSmallFlow: Number.isFinite(o[26]) ? Math.max(0, Math.min(1, o[26])) : undefined,
        opacity: alpha,
        flowPct: Math.max(0, Math.min(1, flowPct)),
        /* 第194轮：f14 按 App 面板百分比直接读（见写出口注释：s10 的 f13=0.8 / f14=0.5 且面板显示
           50%，证明 f14 是面板绝对值而不是「opacity 的比例」）。缺省（没有 f14）仍是 1 = 未限制。 */
        /* 第195轮：无 f14 == App 面板「最小不透明度 0%」（s7 单变量：改成 0% 后该字段消失，
           protobuf 不写默认值 0）。旧版读成 1（未限制），会让 0% 的笔刷往返后变成 100%。 */
        minOpacityRatio: o[14] === undefined ? 0 : Math.max(0, Math.min(1, smallAlpha)),
        /* 第195轮：f51 与 f14 同理是**面板绝对值**（第193轮标定：f51 = 流量压力·最小值 %/100，
           不乘 flow）。旧版这里除以 flowPct，flow<1 的笔刷往返一次最小值就被放大（0.3→0.6，
           0.5@flow=0.2 直接夹到 1）。 */
        minFlowRatio: o[51] === undefined ? 1 : Math.max(0, Math.min(1, minFlowPct)),
        pressure: pressureSize || transferOn,
        pressureSize: pressureSize,
        pressureOpacity: transferOn,
        // 第194轮：压力页标定字段（默认值即画世界面板默认，回写时不会平白多出字段）
        bruFlowSmooth: flowSmooth,
        bruFingerPressurePct: fingerPressPct,
        bruFadeInOut: fadeInOut,
        bruPressureSizeInfluence: sizeInfluencePct,
        bruPressureFlowInfluence: flowInfluencePct,
        sizeJitterPct: sizeJitterPct,
        spacingJitterPct: spacingJitterPct,
        flowJitterPct: flowJitterPct,
        countJitterPct: countJitterPct,
        angle: angleDeg,
        /* 【第233轮·fieldmatrix 审计】这三个字段以前「写侧恒用常量」，把源值砸掉：
           f37 VER（源 29/23 被写成 31）、f82 HOLLOWCOLOR（源真值被写成 -1）、
           f19 旧「跟随方向」位（被折进 bruRotationMode 再反推，f115∈{2,3,4} 时变 0）。 */
        bruProtoVer: typeof o[37] === 'number' ? o[37] : undefined,
        hollowColor: typeof o[82] === 'number' ? o[82] : undefined,
        bruLegacyDirection: o[19] === undefined ? undefined : !!o[19],
        angleJitterDeg: angleJitterDeg,
        // Native v8/proto31 off omits f115 while leaving f19 stale. Normalize
        // bruRotationMode to 0 so in-memory edits to 1 are detected cleanly;
        // _bruModernRotationOff still preserves omission of f115 when untouched.
        bruRotationMode: (version === 8 && o[37] === 31 && o[115] === undefined) ? 0 : Math.max(0, Math.min(5, Math.round(num(o[115], o[19] ? 1 : 0)))),
        _bruModernRotationOff: version === 8 && o[37] === 31 && o[115] === undefined,
        roundness: roundnessPct,
        roundnessJitterPct: o[130] === undefined ? 0 : Math.max(0, Math.min(100, num(o[130], 0) * 100)),
        minRoundnessRatio: o[137] === undefined ? undefined : Math.max(0.01, Math.min(1, num(o[137], 0.25))),
        flipXJitter: !!o[126],
        flipYJitter: !!o[127],
        hardness: hardnessPct / 100,
        smoothingStrength: smoothingStrength,
        bruUuid: bruUuid,
        bruDualRefUuid: bruDualRef,
        bruLinkInfo: bruLinkInfo,
        bruLinkTemplate: bruLinkTemplate,
        bruDualEnabled: o[119] === undefined ? undefined : !!o[119],
        bruDualBlendMode: num(o[122], 0),
        dualBlendMode: dualBlendName(num(o[122], 0)),
        pkgId: o[2] instanceof Uint8Array ? util.utf8Decode(o[2]) : undefined,
        hollowPct: hollowPct,
        antialiasLevel: antialiasLevel,
        borderOn: borderOn,
        borderBlend: borderBlend,
        borderBrightness: borderBrightness,
        borderStrength: borderStrength,
        renderCount: renderCount,
        speedPressure: speedPressure,
        scatterOn: scatterOn,
        scatterPct: scatterPct,
        scatterBothAxes: scatterBothAxes,
        scatterCount: scatterCount,
        hasTexture: textureOn,
        bruTexturePerTip: !o[99],
        bruTextureBlendMode: num(o[84], 0),
        /* 【第226轮】f16（颜色）与 f42（形状RGB影响透明度）以前只写不读，往返时源值丢了：
           f16 退回默认 -1（白）、f42 消失，而官方样本是 0xFF000000（-16777216）+ f42={1:1}。
           读出来才能在往返里保持；写侧规则不动。 */
        bruColor: typeof o[16] === 'number' ? (o[16] | 0) : undefined,
        bruShapeRgbOpacity: !!(o[42] && typeof o[42] === 'object' && (o[42][1] === 1 || o[42][1] === true)),
        texAssetId: o[6] instanceof Uint8Array ? util.utf8Decode(o[6]).replace(/\u0000+$/, '') : undefined,
        textureInverted: !!o[29],
        textureOffsetJitter: !!o[30],
        textureScale: texScale,
        textureBrightness: texBrightness,
        textureContrast: texContrast,
        textureDepth: texDepth,
        grainDepthJitter: Number.isFinite(o[125]) ? o[125] : undefined,
        grainStrength: texDepth > 0 ? Math.max(0.1, Math.min(0.8, texDepth)) : 0.35,
        wetEdgesOn: wetOn,
        wetEdgesAmount: (o[101] !== undefined || wetOn) ? Math.max(0, Math.min(1, 1 - wetStrengthRaw)) : 0,
        _bruWetStrengthField: o[101] !== undefined,
        /* 【第232轮·field-matrix】f129 源有字段就还原值（哪怕 f100 关着）——写侧「源有就写」靠它取值。 */
        wetEdgesDepth: (o[129] !== undefined || wetOn) ? Math.max(0, Math.min(1, 1 - wetDepthRaw)) : 0,
        _bruWetDepthField: o[129] !== undefined,
        _bruHollowAlpha: Number.isFinite(o[81]) ? o[81] : undefined,
        _bruF135: Number.isFinite(o[135]) ? o[135] : undefined,
        _bruF136: Number.isFinite(o[136]) ? o[136] : undefined,
        smudgeOn: mixOn,
        /* 【第232轮·field-matrix】f104 源有字段就还原值（哪怕 f103 关着）。旧实现 mixOn=false 时置 0，
           f104 的源值（eye 0.01）在重建时被写成 1。 */
        smudgeAmount: (o[104] !== undefined || mixOn) ? Math.max(0, Math.min(1, 1 - mixStrengthRaw)) : 0,
        _bruSmudgeAmountField: o[104] !== undefined,
        bruMixLen: o[105] !== undefined ? num(o[105], 0) : undefined,
        bruMixWater: o[106] !== undefined ? num(o[106], 0) : undefined,
        bruMixLight: o[107] !== undefined ? num(o[107], 0.5) : undefined,
        bruMixTaper: o[108] !== undefined ? num(o[108], 0) : undefined,
        _bruScatterCountField: o[59] !== undefined,
        /* 【第232轮】f109 原值（辅助颜色，colorDynamicsOn 关着时 writer 也要能原样写回）。 */
        _bruF109: o[109] === undefined ? undefined : Math.max(0, Math.min(1, num(o[109], 0))),
        _bruF31Field: o[31] !== undefined,
        /* 【第232轮】f87 原始 wire 字节（实测为 −1 的 10 字节 varint；double 读回会丢精度，
           所以直接留字节）。双笔经验常数 9629115 只在源没有 f87 时兜底。 */
        _bruF87Raw: (function () { for (const it of fields) if (it.f === 87 && it.raw && it.raw.length) return it.raw; })(),
        // #37：BRU f103/f104（混色强度）→ Procreate 湿混「混合」。载入/柔化 BRU 无对应
        // 字段，交由 Procreate 默认值；同格式写出仍优先用 smudgeOn/smudgeAmount。
        dynamicsMix: mixOn ? Math.max(0, Math.min(1, 1 - mixStrengthRaw)) : undefined,
        taperOn: taperOn,
        taperStartLength: taperStartLength,
        taperEndLength: taperEndLength,
        taperSize: taperSize,
        _bruTaperFields: bruTaperFields,
        taperOpacity: taperOpacity,
        colorDynamicsOn: colorDynOn,
        colorPerTip: !!o[65],
        colorJitterHue: colorHue,
        colorJitterSat: colorSat,
        colorJitterVal: colorVal,
        /* 【第216轮】辅助颜色 → Procreate 的 Secondary Color（procreate.js 的 jitterSecondary）。
           只有 >0 时才回填，值为 0 的笔刷字段保持 undefined，避免影响既有逐字节输出。 */
        colorJitterFgBg: colorFgBg > 0 ? colorFgBg : undefined,
        colorPressureHue: pressureColor(111),
        colorPressureSaturation: pressureColor(112),
        colorPressureBrightness: pressureColor(113),
        colorPressureSecondary: pressureColor(114),
        _rawMeta: rawMeta,
        _bruNativeRandomAngleOff: nativeRandomAngleOff === true ? true : undefined,
        _bruNativePositionScatterOnly: nativePositionScatterOnly === true ? true : undefined,
        _rawMaxWidth:num(o[12],500),
        /* 【第195轮】f12 同时回填公开字段，否则绕过 convert.makeBru（它用 _rawMaxWidth 兜底）
           直接调 bru.writeBrush 重建时，最大宽度上限会从 800 静默掉到 500，f135/f136 随之失真。 */
        maxSizePx: num(o[12], 500),
        oldTexId: (function (v) {
          if (!v) return '';
          if (typeof v === 'string') return v;
          try { return util.utf8Decode(v); } catch (e) { return ''; }
        })(o[7]),
        // Native v8 can keep USESHAPE checked on an image-free nib.
        // Repacking can produce v7. Require an explicit empty slot and no f7.
        bruProceduralTip: !tip && !(o[7] && o[7].length) && (!o[31] ||
          ((version === 7 || version === 8) && completeMeta && !!subHeader?.noMainImage &&
            exactField(fields, 31, 0) === 1 && parameterNib(fields))),
        bruShapeInverted: !!o[32],
        /* 【第289轮】f41：笔尖页「笔尖」下拉是否为「方形笔触」。读出来才能往返原样写回。 */
        bruSquareTip: !!o[41],
        source: 'bru',
        bruVersion: version
      };
      /* 【第297轮（作者：Lead）】f9（小宽度）对**所有**笔刷都记下来。
         以前只在「无笔尖图」分支里读，有笔尖的笔刷（珠宝装饰 79 支里 77 支）读不到 f9，
         brushset 往返回来就只能按 sizePx×minSizeRatio 重算（真机落库 smallWidth 5/7/6 → 87.45/34.47/43.45）。
         读出来不会改直接转换的输出：写侧只在「源值优先」时才用它（`_bruNativeSmallWidthFromSource`）。 */
      if (Number.isFinite(o[9]) && o[9] >= 0) brush._bruNativeSmallWidth = o[9];
      // 画世界 Pro 3.5.0 实测标定字段读取（保持缺省为 undefined，避免影响既有基线）
      if (o[15] !== undefined) brush.opacityJitterPct = Math.max(0, Math.min(100, num(o[15], 0) * 100));
      if (o[66] !== undefined) brush.bruRoundnessHoriz = !!o[66];
      if (o[79] !== undefined || (version === 8 && o[37] === 31 && completeMeta)) brush.bruTaperEffect = !!o[79];
      if (o[85] !== undefined) brush.bruPaintCursor = Math.max(0, Math.min(3, Math.round(num(o[85], 0))));
      if (o[86] !== undefined) brush.bruHoverCursor = Math.max(0, Math.min(3, Math.round(num(o[86], 0))));
      if (o[118] !== undefined) brush.bruColorMinPressure = Math.max(0, Math.min(1, num(o[118], 0)));
      if (o[124] !== undefined) brush.bruOpacitySmooth = !o[124];
      if (o[128] !== undefined) brush.bruEngineNew = !!o[128];
      if (o[131] !== undefined) brush.bruTexRandOffsetPct = Math.max(0, Math.min(100, num(o[131], 0) * 100));
      if (o[132] !== undefined) {
        const rotDeg = ((num(o[132], 0) % 360) + 360) % 360;
        brush.bruTextureRotationDeg = rotDeg;
        brush.textureRotation = rotDeg * Math.PI / 180;
      }
      if (o[143] !== undefined) brush.bruTexSampleCenter = !!o[143];
      if (o[144] !== undefined) brush.bruTexDragOffsetPct = Math.max(0, Math.min(100, num(o[144], 0) * 100));
      if (o[145] !== undefined) brush.bruTexRandOffsetPerStroke = !!o[145];
      if (o[155] !== undefined) brush.bruShapeSecondaryColor = !!o[155];
      if (o[156] !== undefined) brush.bruRibbon = !!o[156];
      if (o[157] !== undefined) brush.bruTiltOn = !!o[157];
      if (o[158] !== undefined && Number.isFinite(o[158])) {
        brush._bruRawTiltAngle = o[158];
        brush.bruTiltAngleDeg = Math.max(0, Math.min(90, 90 - 1.5 * o[158]));
      }
      if (o[159] !== undefined) brush.bruTiltOpacity = Math.max(0, Math.min(1, num(o[159], 0)));
      if (o[160] !== undefined) brush.bruTiltGradation = Math.max(0, Math.min(1, num(o[160], 0)));
      if (o[161] !== undefined) brush.bruTiltSpread = Math.max(0, Math.min(1, num(o[161], 0)));
      if (o[162] !== undefined) brush.bruTiltSize = Math.max(0, Math.min(1, num(o[162], 0)));
      if (o[157]) {
        if (brush.bruTiltAngleDeg === undefined) brush.bruTiltAngleDeg = 90;
        brush.tiltAngleDeg = brush.bruTiltAngleDeg;
        if (brush.bruTiltOpacity > 0) brush.tiltOpacityDyn = brush.bruTiltOpacity;
        if (brush.bruTiltGradation > 0) brush.tiltGradationDyn = brush.bruTiltGradation;
        if (brush.bruTiltSpread > 0) brush.tiltSpreadDyn = brush.bruTiltSpread;
        if (brush.bruTiltSize > 0) brush.tiltSizeDyn = brush.bruTiltSize;
      }
      const f163Items = fields.filter(it => it.f === 163 && it.w === 2 && it.v instanceof Uint8Array);
      if (f163Items.length >= 2) {
        const pts100 = [];
        for (const it of f163Items) {
          const po = it.v.length ? fieldsToObj(readFields(it.v, 0, it.v.length)) : {};
          const px = Math.max(0, Math.min(100, num(po[1], 0)));
          const py = Math.max(0, Math.min(100, num(po[2], 0)));
          pts100.push({ x: px, y: py });
        }
        brush.bruPressureCurve = pts100;
        brush._rawBruPressureCurve = pts100.map(pt => ({ x: pt.x, y: pt.y }));
        const isLinear = pts100.length === 2 && Math.abs(pts100[0].x) < 1e-4 && Math.abs(pts100[0].y) < 1e-4 &&
          Math.abs(pts100[1].x - 100) < 1e-4 && Math.abs(pts100[1].y - 100) < 1e-4;
        if (!isLinear) brush.pressureCurve = pts100.map(pt => ({ x: pt.x / 100, y: pt.y / 100 }));
      }
      if (!tip && (brush.bruProceduralTip || brush.oldTexId)) {
        brush._bruProceduralOmissions = NATIVE_TIP_DEFAULT_FIELDS.filter(field => o[field] === undefined);
      }
      // Keep signed native evidence separate from the unsigned conversion model.
      const exactSwitches = completeMeta ? fields.filter(f => f.f === 110) : [];
      if (exactSwitches.length === 1 && exactSwitches[0].w === 0 && exactSwitches[0].v === 1) {
        const negative = ['Hue', 'Saturation', 'Brightness'].filter((axis, i) => {
          const found = fields.filter(f => f.f === 111 + i);
          return found.length === 1 && found[0].w === 5 && found[0].v >= -1 && found[0].v < 0;
        });
        if (negative.length) brush._bruNegativeColorPressure = negative;
      }
      if (nativeBuiltinMain) brush._bruNativeBuiltinMain = nativeBuiltinMain;
      // The linked layer sheds _rawMeta after parsing. Preserve the native
      // absence of smoothing instead of baking the reader default into f80.
      // The same-format writer can still honor an explicit smoothing edit.
      if (embeddedMeta && completeMeta && !fields.some(f => f.f === 80)) brush._bruAbsentFields = [80];
      if (rawTipPng) brush._rawTipPng = rawTipPng;
      // Keep native v8 spacing evidence for linked layers too. A BRU
      // generated from another program may use the legacy projection.
      if (version === 8 && completeMeta && nativeSpacingFormula === 1 &&
          ((o[128] === 1 && o[146] === 1) || o[155] === 1))
        brush._bruShortStamp = true;
      if (version === 8 && completeMeta && rawTipPng && tip?.rgba && o[155] === 1 &&
          !brush.bruShapeInverted && !brush.bruShapeRgbOpacity &&
          !brush.hasTexture && !brush.bruDualEnabled && !brush.colorDynamicsOn &&
          !brush.smudgeOn && !brush.wetEdgesOn)
        brush._bruRgbStamp = util.brushFingerprint({tip});
      if (textureBytes) brush._rawBruTexture = textureBytes;
      if (grainRgba) brush._grainRgba = grainRgba;
      const burnPair = brush.bruTextureBlendMode === 14 && brush.bruDualBlendMode === 3;
      if (grainRgba && brush.bruProceduralTip && (brush.textureInverted || burnPair) && brush.bruTexturePerTip)
        brush._bruPaperState = util.brushFingerprint({paper:grainRgba});
      // Snapshot decoded pixels only for an embedded, fixed canvas texture.
      if (version === 8 && completeMeta && grainRgba && textureBytes && o[99] === 1 &&
          brush.hasTexture && brush.bruTextureBlendMode === 0 && !brush.textureDepth)
        brush._bruFixedPaperPixels = util.brushFingerprint({paper:grainRgba});
      if (subHeader && subHeader.hasSub && (subHeader.shapeLen === 0 || subHeader.shapeLen === 0xffffffff) &&
          (subHeader.builtinTip || (subHeader.grainLen > 0 && subHeader.grainLen !== 0xffffffff))) {
        brush._subBuiltinTip = !!subHeader.builtinTip;
        if (embeddedTips.length) embeddedTips[0].isSubGrain = true;
      }
      if (embeddedTips.length) {
        brush.embeddedTips = embeddedTips;
        const firstSubTip = embeddedTips.find(function (t) { return !t.isSubGrain; }) || null;
        const hasLink = !!(brush.bruLinkTemplate || brush.bruDualRefUuid || brush.bruDualEnabled);
        if (hasLink && !brush.dualTip && firstSubTip) {
          brush.dualOn = brush.bruDualEnabled !== false;
          brush.dualTip = firstSubTip;
          const subName = (brush.bruLinkInfo && brush.bruLinkInfo.name) || '';
          brush.dualSubName = subName;
          brush.dualBrush = Object.assign({}, brush.dualBrush || {}, {
            enabled: brush.dualOn,
            name: subName,
            blend: brush.bruDualBlendMode,
            diameter: firstSubTip.w
          });
        }
      }
      /* 【第232轮·field-matrix D 表】未知字段原样保留：不在读写白名单里的字段号，
         按原始 wire 字节（tag+payload）存 _rawUnknown，重建写 meta 时原样追加。
         f54 作者署名、f128 笔刷引擎、f107 混色亮度修正等都靠这条活过 brushset 往返。 */
      if (rawMeta && rawMeta.length) {
        const unknownFields = [];
        for (const it of fields) {
          if (!BRU_KNOWN_FIELDS.has(it.f) && it.raw && it.raw.length) unknownFields.push(it.raw);
        }
        if (unknownFields.length) brush._rawUnknown = unknownFields;
      }
      if (version === 8 && completeMeta && brush.bruShapeRgbOpacity && brush.tip?.rgba &&
          brush.dualTip?.rgba && brush.dualBlendMode === 'normal' && !brush.hasTexture)
        brush._bruTintPair = util.brushFingerprint({tip:brush.tip,dualTip:brush.dualTip});
      if (burnPair && brush._bruPaperState && brush.dualTip?.rgba)
        brush._bruBurnSub = util.brushFingerprint({tip:brush.dualTip});
      brushes.push(brush);
      const parsed = brushes[brushes.length - 1];
      parsed._rawState = {};
      Object.keys(parsed).forEach(function (key) {
        const v = parsed[key];
        if (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') parsed._rawState[key] = v;
      });
    }

    function metaAt(i) {
      if (i + 2 >= bytes.length || bytes[i] !== 0x0a) return false;
      const len = bytes[i + 1];
      if (len < 8 || len > 80) return false;
      for (let k = 0; k < len; k++) {
        const c = bytes[i + 2 + k];
        if (c < 32 || c > 126) return false;
      }
      return bytes[i + 2 + len] === 0x12;
    }
    /* 【第291轮（作者：Claude）R290-05】旧版补丁路径写出的 meta 是「f1, f3, …, f2」（补丁字段被追加到末尾），
       metaAt 要求 f1 后紧跟 f2 → 认不出 → 退回特征扫描会扫到 f121 子消息、把整条记录读成副笔。
       索引块给的 metaLen 若能把这段 protobuf 正好读完，且含 f2 / f3（名字）/ f8（尺寸），就按它读。 */
    function metaLooseAt(i, len) {
      if (!(len > 0) || i + len > bytes.length || bytes[i] !== 0x0a) return false;
      const l1 = bytes[i + 1];
      if (l1 < 8 || l1 > 80) return false;
      for (let k = 0; k < l1; k++) {
        const c = bytes[i + 2 + k];
        if (c < 32 || c > 126) return false;
      }
      const fs = readFields(bytes, i, i + len);
      if (!fs.length) return false;
      const last = fs[fs.length - 1];
      if (!last.raw || last.raw.byteOffset - bytes.byteOffset + last.raw.length !== i + len) return false;
      let has2 = false, has3 = false, has8 = false;
      fs.forEach(function (f) { if (f.f === 2 && f.w === 2) has2 = true; if (f.f === 3 && f.w === 2) has3 = true; if (f.f === 8 && f.w === 5) has8 = true; });
      return has2 && has3 && has8;
    }
    function findNextMeta(from, limit) {
      const stop = Math.min(bytes.length - 8, from + (limit || 4 * 1024 * 1024));
      for (let i = from; i < stop; i++) {
        if (bytes[i] === 0x0a && metaAt(i)) return i;
      }
      return -1;
    }

    // Native files use 0xffffffff as a missing-image sentinel.
    const firstTipSize = firstImgLen === 0xffffffff ? 0 : firstImgLen;
    const firstTexSize = firstTextureLen === 0xffffffff ? 0 : firstTextureLen;
    let pos = BODY_START + firstMetaLen + firstTipSize + firstTexSize;
    if (firstMetaLen > 0 && BODY_START + firstMetaLen <= bytes.length) {
      const mainFlag = util.u32(bytes, rec + 0x52);
      const firstSubHdr = {
        noMainImage: firstEnd >= pos && firstEnd <= bytes.length &&
          ((mainFlag === 0 && firstImgLen === 0) ||
           (mainFlag === 1 && firstImgLen === 0xffffffff && firstTextureLen === 0xffffffff &&
            util.u32(bytes, rec + 0x5a) === 0xffffffff)),
        hasSub: bytes[rec + 0x6a] === 1,
        builtinTip: util.u32(bytes, rec + 0x6b) === 1,
        shapeLen: util.u32(bytes, rec + 0x73),
        grainLen: util.u32(bytes, rec + 0x77)
      };
      const builtinMain = firstTipSize === 0 && firstEnd >= pos && firstEnd <= bytes.length && mainFlag === 1;
      pushBrush(BODY_START, BODY_START + firstMetaLen, BODY_START + firstMetaLen,
        Math.min(bytes.length, BODY_START + firstMetaLen + firstTipSize),
        undefined, Math.min(bytes.length, firstEnd || bytes.length), firstTexSize, firstSubHdr, builtinMain);
      yield { brush: brushes[brushes.length - 1], index: brushes.length, count };
      if (firstEnd && firstEnd > pos && firstEnd <= bytes.length) pos = firstEnd;
    }

    // remaining brushes: 50-byte index block each
    let guard = 0;
    while (guard++ < 5000) {
      if (count > 0 && brushes.length >= count) break;
      if (pos + 50 >= bytes.length) break;
      let metaLen = util.u32(bytes, pos + 0x08);
      const img1Len = util.u32(bytes, pos + 0x10);
      const img2Len = util.u32(bytes, pos + 0x14);
      let endOff = util.u32(bytes, pos + 0x18);
      let metaStart = pos + 50;
      let ok = metaLen > 0 && metaLen < 0x10000 && (metaAt(metaStart) || metaLooseAt(metaStart, metaLen));
      if (!ok) {
        // container variant: locate next metadata by signature scan (block size may differ)
        const found = findNextMeta(pos + 1, 4096);
        if (found < 0) break;
        metaStart = found;
        const pngAt = findPng(bytes, metaStart, 4 * 1024 * 1024);
        const nextMeta = findNextMeta(metaStart + 40, 64 * 1024 * 1024);
        const limit = nextMeta > 0 ? nextMeta : bytes.length;
        const metaEnd = pngAt > 0 && pngAt < limit ? pngAt : limit;
        // 用 PNG chunk 扫到 IEND 得到真实结束，不再拿 nextMeta-50 截断 IDAT；
        // 副图尾部扫描上限传给 extraEnd，否则变体容器里的双笔内嵌副笔尖永远扫不到。
        const pngEnd = pngAt > 0 ? pngEndAt(pngAt, limit) : -1;
        pushBrush(metaStart, metaEnd, pngAt > 0 ? pngAt : -1, pngEnd, undefined, limit);
        yield { brush: brushes[brushes.length - 1], index: brushes.length, count };
        pos = nextMeta > 0 ? nextMeta - 50 : bytes.length;
        continue;
      }
      const expectEnd = metaStart + metaLen + img1Len + img2Len;
      if (expectEnd > bytes.length) {
        warnings.push('笔刷记录长度超出文件，停止读取');
        break;
      }
      // A valid end may also cover an embedded sub-tip PNG after the main.
      const validEnd = endOff >= expectEnd && endOff <= bytes.length;
      if (!validEnd) endOff = expectEnd;
      const subHdr = {
        noMainImage: validEnd && img1Len === 0 && util.u32(bytes, pos) === 0,
        hasSub: bytes[pos + 0x1c] === 1,
        builtinTip: util.u32(bytes, pos + 0x1d) === 1,
        shapeLen: util.u32(bytes, pos + 0x25),
        grainLen: util.u32(bytes, pos + 0x29)
      };
      const pngStart = metaStart + metaLen;
      const builtinMain = validEnd && img1Len === 0 && util.u32(bytes, pos) === 1;
      pushBrush(metaStart, pngStart, pngStart, Math.min(bytes.length, pngStart + img1Len), undefined, endOff, img2Len, subHdr, builtinMain);
      yield { brush: brushes[brushes.length - 1], index: brushes.length, count };
      pos = endOff > pos ? endOff : Math.min(bytes.length, pngStart + img1Len + img2Len);
    }
    if (!brushes.length) throw new Error('.bru 中没有找到可用笔刷');
    if (!(parseOpts && parseOpts.skipLinkResolve)) {
      resolveDualLinks(brushes, warnings, function (tpl) {
        pushBrush(0, 0, -1, -1, tpl);
        return brushes.pop();
      });
    }
    const result = { version, totalSize, count: count || brushes.length, brushes, warnings };
    if (!(parseOpts && parseOpts.skipGroups)) {
      const groups = readGroups(bytes, brushes, warnings);
      if (groups) result.bruGroups = groups;
    }
    return result;
  }

  function resolveDualLinks(brushes, warnings, decodeTemplate) {
    // Resolve links after every standalone brush is available. f121 embeds the
    // secondary settings; field2 is a package ID, not a secondary brush UUID.
    brushes.slice().forEach(function (primary) {
      if (!primary.bruLinkTemplate) return;
      const embedded = decodeTemplate(primary.bruLinkTemplate);
      const candidates = brushes.filter(function (b) { return b !== primary; });
      const samePackage = candidates.filter(function (b) { return b.pkgId === primary.bruDualRefUuid; });
      const pool = samePackage.length ? samePackage : candidates;
      const linked = pool.find(function (b) { return embedded.oldTexId && !/^ps\d+$/i.test(embedded.oldTexId) && b.oldTexId === embedded.oldTexId; }) ||
        pool.find(function (b) { return embedded.name && embedded.name !== '未命名' && b.name === embedded.name; }) ||
        candidates.find(function (b) { return b.bruUuid === primary.bruDualRefUuid; });
      const subTipEntry = (primary.embeddedTips && primary.embeddedTips.find(function (t) { return !t.isSubGrain; })) || null;
      const embeddedTip = subTipEntry || primary.dualTip || null;
      const sub = Object.assign({}, linked || {}, embedded, {
        // Record-local embedded pixels are authoritative; a same-named brush
        // elsewhere in the pack must not replace them.
        tip: embeddedTip || (linked ? linked.tip : null), dualOn: false, dualTip: undefined,
        bruDualRefUuid: null, bruLinkTemplate: null, _rawMeta: undefined
      });
      if (!subTipEntry && primary._subBuiltinTip && /^ps\d+$/i.test(embedded.oldTexId || '')) {
        sub.bruBuiltinTipRef = embedded.oldTexId;
      }
      primary.dualOn = primary.bruDualEnabled === undefined
        ? !!(embeddedTip || sub.bruBuiltinTipRef || (linked && linked.tip)) : primary.bruDualEnabled;
      primary.dualTip = sub.tip;
      primary.dualSubName = sub.name || primary.dualSubName;
      primary.dualSubBrush = sub;
      primary.dualBrush = Object.assign({}, sub, {
        enabled: primary.dualOn, diameter: sub.sizePx, spacing: sub.spacingPct,
        blend: primary.dualBlendMode,
        name: sub.name, useScatter: sub.scatterOn, count: sub.scatterCount, bothAxes: sub.scatterBothAxes
      });
      if (primary.dualOn && !sub.tip && !sub.bruProceduralTip) warnings.push(primary.name + ': 双笔刷副笔参数已读取，但包内缺少对应笔尖图像');
    });
  }

  /* Streaming Blob/File parser for large (>1GB) .bru brush packs.
     Reads one brush record at a time via Blob.slice(), reusing parseBru() per record. */
  async function parseBlobAsync(blob, opts) {
    opts = opts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    const shouldCancel = opts.shouldCancel;
    const onBrushReady = typeof opts.onBrushReady === 'function' ? opts.onBrushReady : null;
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    const fileSize = blob && typeof blob.size === 'number' ? blob.size : 0;
    if (fileSize < BODY_START) throw new Error('不是画世界Pro .bru 文件');
    const head = await util.readBlobSlice(blob, 0, BODY_START);
    if (!isBru(head)) throw new Error('不是画世界Pro .bru 文件');
    const version = util.u32(head, 6);
    const totalSize = util.u32(head, 10);
    const count = util.u32(head, 14);
    const rec = CONTAINER_HEAD;
    const firstMetaLen = util.u32(head, rec + 0x56);
    const firstImgLen = util.u32(head, rec + 0x5e);
    const firstTextureLen = util.u32(head, rec + 0x62);
    const firstEnd = util.u32(head, rec + 0x66);
    const firstTipSize = firstImgLen === 0xffffffff ? 0 : firstImgLen;
    const firstTexSize = firstTextureLen === 0xffffffff ? 0 : firstTextureLen;
    const brushes = [];
    const warnings = [];
    const recordSpans = [];

    function makeSingleHead(baseHead, idx50, payloadLen, builtinMain) {
      const h = new Uint8Array(BODY_START);
      h.set(baseHead.subarray(0, 22), 0);
      if (idx50) {
        h.set(idx50, 100);
      } else {
        h.set(baseHead.subarray(100, BODY_START), 100);
      }
      const dv = new DataView(h.buffer);
      dv.setUint32(10, BODY_START + payloadLen, false);
      dv.setUint32(14, 1, false);
      dv.setUint32(rec + 0x52, builtinMain ? 1 : 0, false);
      dv.setUint32(rec + 0x66, BODY_START + payloadLen, false);
      return h;
    }

    function decodeSingleRecord(singleHead, payload) {
      const buf = new Uint8Array(BODY_START + payload.length);
      buf.set(singleHead, 0);
      buf.set(payload, BODY_START);
      const r = parseBru(buf, { skipLinkResolve: true, skipGroups: true });
      if (r.warnings && r.warnings.length) warnings.push(...r.warnings);
      return r.brushes[0] || null;
    }

    let pos = BODY_START + firstMetaLen + firstTipSize + firstTexSize;
    let deadline = 0;
    if (firstMetaLen > 0 && BODY_START + firstMetaLen <= fileSize) {
      const recEnd = (firstEnd && firstEnd >= pos && firstEnd <= fileSize) ? firstEnd : Math.min(fileSize, pos);
      const payload = await util.readBlobSlice(blob, BODY_START, recEnd);
      const builtinMain = firstTipSize === 0 && firstEnd >= pos && firstEnd <= fileSize && util.u32(head, rec + 0x52) === 1;
      const singleHead = makeSingleHead(head, null, payload.length, builtinMain);
      const b = decodeSingleRecord(singleHead, payload);
      if (b) {
        if (onBrushReady) onBrushReady(b, warnings);
        brushes.push(b);
        recordSpans.push({ pos: 100, end: recEnd, idx50: head.subarray(100, 150) });
        if (opts.onBrush) opts.onBrush(b, brushes.length, count);
      }
      if (firstEnd && firstEnd > pos && firstEnd <= fileSize) pos = firstEnd;
      onProgress(count ? Math.min(0.95, brushes.length / count) : Math.min(0.95, pos / fileSize), '解析画世界笔刷 ' + brushes.length);
    }

    let guard = 0;
    while (guard++ < 5000) {
      if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
      if (count > 0 && brushes.length >= count) break;
      if (pos + 50 >= fileSize) break;
      const idx50 = await util.readBlobSlice(blob, pos, pos + 50);
      const metaLen = util.u32(idx50, 0x08);
      const img1Len = util.u32(idx50, 0x10);
      const img2Len = util.u32(idx50, 0x14);
      let endOff = util.u32(idx50, 0x18);
      const metaStart = pos + 50;
      const tipSize = img1Len === 0xffffffff ? 0 : img1Len;
      const texSize = img2Len === 0xffffffff ? 0 : img2Len;
      const expectEnd = metaStart + metaLen + tipSize + texSize;
      if (!(metaLen > 0 && metaLen < 0x10000) || expectEnd > fileSize) {
        warnings.push('笔刷记录长度超出文件或格式变体，停止流式读取');
        break;
      }
      const validEnd = endOff >= expectEnd && endOff <= fileSize;
      if (!validEnd) endOff = expectEnd;
      const payload = await util.readBlobSlice(blob, metaStart, endOff);
      const builtinMain = validEnd && tipSize === 0 && util.u32(idx50, 0) === 1;
      const singleHead = makeSingleHead(head, idx50, payload.length, builtinMain);
      const b = decodeSingleRecord(singleHead, payload);
      if (b) {
        if (onBrushReady) onBrushReady(b, warnings);
        brushes.push(b);
        recordSpans.push({ pos, end: endOff, idx50 });
        if (opts.onBrush) opts.onBrush(b, brushes.length, count);
      }
      pos = endOff > pos ? endOff : Math.min(fileSize, expectEnd);
      if (Date.now() >= deadline) {
        onProgress(count ? Math.min(0.95, brushes.length / count) : Math.min(0.95, pos / fileSize), '解析画世界笔刷 ' + brushes.length);
        await tick();
        deadline = Date.now() + 12;
      }
    }
    if (!brushes.length) throw new Error('.bru 中没有找到可用笔刷');

    resolveDualLinks(brushes, warnings, function (tpl) {
      const h = makeSingleHead(head, null, tpl.length, false);
      const dv = new DataView(h.buffer);
      dv.setUint32(rec + 0x56, tpl.length, false);
      dv.setUint32(rec + 0x5e, 0, false);
      dv.setUint32(rec + 0x62, 0, false);
      h[rec + 0x6a] = 0;
      return decodeSingleRecord(h, tpl);
    });

    const result = { version, totalSize, count: count || brushes.length, brushes, warnings };
    // Stream-read trailing HSJGRP01 group metadata without loading the full file
    if (fileSize >= 38 && util.ascii(head, 22, 8) === GROUP_MARK) {
      const gStart = util.u32(head, 30), gLen = util.u32(head, 34);
      const validHeader = version === 8 && util.u32(head, 18) === 1 && totalSize === fileSize &&
        count === brushes.length && count > 0 && gLen <= GROUP_LIMIT && gStart + gLen === fileSize;
      if (validHeader && recordSpans.length === count && recordSpans[count - 1].end === fileSize) {
        try {
          const gBytes = await util.readBlobSlice(blob, gStart, fileSize);
          const text = util.utf8Decode(gBytes);
          const encoded = util.utf8Encode(text);
          const meta = (encoded.length === gLen && !encoded.some((v, i) => gBytes[i] !== v)) ? JSON.parse(text) : null;
          const groups = meta && meta.version === 1 && meta.format === GROUP_FORMAT && checkedGroups(meta.groups, count);
          if (groups) {
            const snapshot = { groups, count }, ordered = [];
            for (const parent of groups) {
              for (const section of parent.sections) {
                section.brushes = section.brushes.map(i => {
                  const b = brushes[i];
                  b.groupPath = section.name === null ? [parent.name] : [parent.name, section.name];
                  b.group = b.groupPath[b.groupPath.length - 1];
                  b._bruLayout = snapshot;
                  b._bruPhysicalIndex = i;
                  b._bruLayoutIndex = ordered.length;
                  b._bruOriginalGroup = b.group;
                  ordered.push(b);
                  return b._bruLayoutIndex;
                });
              }
            }
            ordered.forEach((b, i) => { brushes[i] = b; });
            snapshot.signature = JSON.stringify(groups);
            result.bruGroups = groups;
          } else {
            warnings.push('画世界分组信息不完整或版本不受支持，已按原顺序读取笔刷，未套用分组。');
          }
        } catch (_) {
          warnings.push('画世界分组信息不完整或版本不受支持，已按原顺序读取笔刷，未套用分组。');
        }
      } else {
        warnings.push('画世界分组信息不完整或版本不受支持，已按原顺序读取笔刷，未套用分组。');
      }
    }
    onProgress(1, '解析完成');
    return result;
  }

  const api = { isBru, checkedGroups, writeBrush, writePack, parseBru, parseBruSteps, parseBlobAsync, buildMetadata, MAGIC, dualBlendValue, dualBlendUnmappedName };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { bru: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
