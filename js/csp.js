/* Clip Studio Paint brush material: .sut = SQLite database.
   Brush parameters live in the `Variant` table; the tip preview lives in
   MaterialFile.FileData (tar). Verified plain C2F tiles are readable;
   encrypted/unsupported native layers use an explicitly marked preview. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const sqlite = isNode ? require('./sqlite.js') : root.BC.sqlite;
  const png = isNode ? require('./png.js') : root.BC.png;
  const cspMaterial = isNode ? require('./cspMaterial.js') : root.BC.cspMaterial;
  const ir = isNode ? require('./ir.js') : (root.BC && root.BC.ir);
  const fs = isNode ? require('fs') : null;
  const nodePath = isNode ? require('path') : null;

  function isSut(bytes) {
    if (!sqlite.isSqlite(bytes)) return false;
    try {
      const db = sqlite.read(bytes);
      return !!(sqlite.getTable(db, 'Variant') || sqlite.getTable(db, 'MaterialFile'));
    } catch (e) {
      return false;
    }
  }

  /* ---------- minimal tar reader ---------- */
  function readTar(bytes) {
    const files = [];
    let pos = 0;
    let paxName = null;
    while (pos + 512 <= bytes.length) {
      const nameRaw = util.utf8Decode(bytes.subarray(pos, pos + 100)).replace(/\u0000[\s\S]*$/, '');
      if (!nameRaw) break; // end of archive
      const sizeOct = util.utf8Decode(bytes.subarray(pos + 124, pos + 136)).replace(/\u0000[\s\S]*$/, '').trim();
      const size = parseInt(sizeOct, 8) || 0;
      const type = bytes[pos + 156] || 0x30;
      const dataStart = pos + 512;
      const dataEnd = dataStart + size;
      if (!Number.isSafeInteger(size) || size < 0 || dataEnd > bytes.length) throw new Error('Truncated material TAR');
      if (type === 0x78) { // 'x' pax extended header: contains "path=..." for next entry
        const body = util.utf8Decode(bytes.subarray(dataStart, dataEnd));
        const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(body);
        if (m) paxName = m[1];
      } else if (type === 0x30 || type === 0) { // regular file (may still be a directory name ending with /)
        if (!/\/$/.test(nameRaw)) {
          files.push({ name: paxName || nameRaw, data: bytes.subarray(dataStart, dataEnd) });
        }
        paxName = null;
      } else {
        paxName = null;
      }
      pos = dataStart + Math.ceil(size / 512) * 512;
    }
    return files;
  }

  function findPng(files) {
    // prefer thumbnail, then any png that is not an icon
    const order = [/thumbnail\.png$/i, /thumb/i, /\.png$/i];
    for (const re of order) {
      for (const f of files) {
        if (!re.test(f.name)) continue;
        if (!png.isPng(f.data)) continue;
        try { return f; } catch (e) { /* next */ }
      }
    }
    return null;
  }

  function decodeText(v) {
    if (typeof v !== 'string') return '';
    // CSP stores node names as UTF-8; some files keep trailing NULs
    return v.replace(/\u0000+$/, '').trim();
  }

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  // Variant 列正常由 CSP 以数字写入；损坏或第三方写出的 TEXT 数值/'0'/'1'
  // 也要按明确规则解析：数值字符串可无损转 number，布尔列只把 1/true/'1' 当开，
  // 不能再用 truthy 把 '0' 误判成开启。
  function finiteNumber(v, fallback) {
    if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
    if (typeof v === 'string' && v.trim() !== '') {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return fallback;
  }

  function flag(v) { return v === true || v === 1 || v === '1'; }

  // CSP writes 0.1 for a 0.1% manual gap (e.g. SAH_BrushSmear), not 1%.
  function modelSpacing(interval, autoMode) {
    const n = finiteNumber(interval, NaN);
    // A manual interval is a stored parameter, including an explicit
    // zero. Auto modes may contain inactive zero placeholders.
    if (finiteNumber(autoMode, NaN) === 0 && n >= 0) return Math.min(n, 1000);
    return Number.isFinite(n) && n > 0 ? clamp(n, 0.1, 1000) : 10;
  }

  // Native CSP 5.1.5 exports: ABR 90deg -> BrushRotation 270,
  // ABR 45deg -> 315. CSP uses the opposite angular direction.
  function modelAngle(rotation) { return ((360 - rotation) % 360 + 360) % 360; }

  /* 读取双笔刷（副笔）字段。参考真实样本 sample_ceshi2.sut：
     UseDualBrush=1 / DualSize=30 / DualSizeUnit=0 / DualFlow=31 / DualHardness=80 /
     DualInterval=100 / DualThickness=100 / DualRotation=0 / DualBrushCompositeMode=3。
     单位与主笔一致：DualSizeUnit 0 = px、1 = 主笔百分比口径（×10 近似）。 */
  function readDualFields(v, clamp, nativeSingleSpray) {
    if (!v || !flag(v.UseDualBrush)) return { dualOn: false };
    const unit = finiteNumber(v.DualSizeUnit, 0);
    let sizePx = finiteNumber(v.DualSize, 0);
    if (unit === 1) sizePx = sizePx * 10;
    const flowRaw = finiteNumber(v.DualFlow, NaN);
    const hardRaw = finiteNumber(v.DualHardness, NaN);
    const thickRaw = finiteNumber(v.DualThickness, NaN);
    const angleRaw = finiteNumber(v.DualRotation, NaN);
    const blendRaw = finiteNumber(v.DualBrushCompositeMode, 0);
    const sprayDensity = finiteNumber(v.DualSprayDensity, NaN);
    const out = {
      dualOn: true,
      dualSizePx: Math.max(0, sizePx),
      dualSizeUnit: unit,
      dualFlowPct: Number.isFinite(flowRaw) ? clamp(flowRaw / 100, 0, 1) : 1,
      dualHardness: Number.isFinite(hardRaw) ? clamp(hardRaw / 100, 0, 1) : 1,
      dualSpacingPct: modelSpacing(v.DualInterval, v.DualAutoIntervalType),
      dualThickness: Number.isFinite(thickRaw) ? clamp(thickRaw, 1, 100) : 100,
      dualAngle: Number.isFinite(angleRaw) ? modelAngle(angleRaw) : 0,
      dualCompositeMode: Number.isFinite(blendRaw) ? blendRaw : 0,
      dualUsePattern: flag(v.DualUsePatternImage)
    };
    // 其他格式（ABR/BRU/Procreate）的写出端读 dualBrush；没有这个对象时，
    // 单纯“原样导出/改一个尺寸”会把 UseDualBrush 写成 0，副笔被静默关掉。
    out.dualBrush = {
      enabled: true,
      diameter: out.dualSizePx,
      spacing: out.dualSpacingPct,
      opacity: out.dualFlowPct,
      hardness: out.dualHardness,
      roundness: out.dualThickness,
      angle: out.dualAngle,
      blend: out.dualCompositeMode,
      // Native CSP v145 can deliberately spray a single secondary particle.
      useScatter: flag(v.DualUseSpray) && (Number.isFinite(sprayDensity) && sprayDensity > 1 || nativeSingleSpray === true),
      count: (flag(v.DualUseSpray) && Number.isFinite(sprayDensity)) ? clamp(Math.round(sprayDensity), 1, 16) : 1
    };
    out.dualBlendMode = (ir && ir.DUAL_BLEND) ? ir.DUAL_BLEND.fromCspCode(out.dualCompositeMode) : out.dualCompositeMode;
    return out;
  }

  /* Effector blob header (big-endian u32): [0]=header size, [1]=240/496,
     [2]=flags (0x10 = pressure on; 0 = off — every Variant stores a blob even when
     dynamics are off), [3]=minimum percent. Samples: 三角 ok.sut (size 16/57,
     opacity 16/47), SAH_BrushSmear.sut (size 16/20), sample_ceshi2.sut (size 144/10). */
  function readEffector(blob) {
    if (!(blob instanceof Uint8Array) || blob.length < 16) return { pressure: false, min: 1 };
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const flags = dv.getUint32(8, false), min = dv.getUint32(12, false);
    return { pressure: (flags & 0x10) !== 0, min: clamp(min / 100, 0, 1) };
  }

  // 实样 SAH_BrushSmear (Manager 136)：这是纯数字的固定间距效应块。
  // 只识别验证过的布局、控制字和两点线性图；不猜未识别的编码，也不跨软件解读。
  function knownNativeIntervalEffector(blob) {
    if (!(blob instanceof Uint8Array) || blob.length !== 88) return false;
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const u = at => dv.getUint32(at, false);
    return u(0) === 44 && u(4) === 496 && u(8) === 208 && u(12) === 100 &&
      u(16) === 0 && u(20) <= 100 && u(24) <= 100 && u(28) === 0 &&
      u(32) === 44 && u(36) === 0 && u(40) === 100 &&
      u(44) === 12 && u(48) === 2 && u(52) === 16 &&
      dv.getFloat64(56, false) === 0 && dv.getFloat64(64, false) === 0 &&
      dv.getFloat64(72, false) === 1 && dv.getFloat64(80, false) === 1;
  }

  /* 【第417轮（作者：Lead）】CSP 压力曲线：`Manager.PressureGraph` 的编码。
     实证样本是真实 CSP 导出的 `证据_第137轮/A_我们写出.sut`（那一份的 Manager 带 124 B 曲线，
     本项目的代码从来不写这一列，所以这 124 B 是 CSP 自己写的）：12 + 7×16 = 124
       int32 BE [0] = 12        —— 头部长度
       int32 BE [1] = 点数 7
       int32 BE [2] = 每点 16 B  —— 两个 double
       点 = (x, y) 归一化 0..1，x 非递减
     实测解出：(0,0) (0.1187,0.0293) (0.3557,0.2231) (0.5928,0.6797) (0.7114,1) (0.7114,1) (1,1)
     CSP 1.5 的内嵌模板（G笔 2）这一列是 NULL，所以不写就表示「没有自定义曲线」。 */
  function decodePressureGraph(blob) {
    if (!(blob instanceof Uint8Array) || blob.length < 12) return null;
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const head = dv.getInt32(0, false);
    const count = dv.getInt32(4, false);
    const stride = dv.getInt32(8, false);
    if (head !== 12 || count <= 0 || count > 256 || stride !== 16) return null;
    if (12 + count * stride > blob.length) return null;
    const pts = [];
    for (let i = 0; i < count; i++) {
      const off = 12 + i * 16;
      pts.push({ x: dv.getFloat64(off, false), y: dv.getFloat64(off + 8, false) });
    }
    return pts;
  }

  // The v142 native size record with a 44-byte header and 3+4 points
  // matches factory v145 Pointillism byte-for-byte once the header is
  // widened to 48 bytes by appending a zero word. Do not infer a second
  // controller's meaning or migrate other headers based on the flag alone.
  function compatibleV142SizeEffector(blob) {
    if (!(blob instanceof Uint8Array) || blob.length !== 180) return undefined;
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const u = off => dv.getUint32(off, false);
    if (u(0) !== 44 || u(4) !== 240 || u(8) !== 0x90 || u(12) > 100 ||
        u(16) !== 100 || u(20) !== 0 || u(24) !== 0 || u(28) !== 0 ||
        u(32) !== 60 || u(36) !== 76 || u(40) !== 500) return undefined;
    for (const [start, end, count] of [[44, 104, 3], [104, 180, 4]]) {
      const points = decodePressureGraph(blob.subarray(start, end));
      if (!points || points.length !== count || !points.every((p, i) =>
        p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 && (i === 0 || p.x >= points[i - 1].x))) return undefined;
    }
    const out = new Uint8Array(184);
    out.set(blob.subarray(0, 44));
    new DataView(out.buffer).setUint32(0, 48, false);
    out.set(blob.subarray(44), 48);
    return out;
  }

  // Native v143 -> v145 pairs in both BrushFlowEffector and
  // TextureDensityEffector use the same records with a 44 -> 48-byte
  // header and one trailing zero word. Only retain calibrated pressure.
  function compatibleNativeSinglePressureEffector(blob, version) {
    const head = version === 145 ? 48 : (version === 136 || version === 143) ? 44 : 0;
    if (!head || !(blob instanceof Uint8Array) || blob.length < head + 44 || blob.length > head + 216)
      return undefined;
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const u = off => dv.getUint32(off, false);
    if (u(0) !== head || u(4) !== 496 || u(8) !== 16 ||
        [12,16,20,24,28].some(off => u(off) > 100) ||
        ![100,300,400,500].includes(u(40)) || (head === 48 && u(44) !== 0))
      return undefined;
    const main = u(32), dormant = u(36);
    if (!main || head + main + dormant !== blob.length) return undefined;
    let cursor = head;
    for (const length of [main, dormant]) {
      if (!length) continue;
      if (length < 44 || length > 108) return undefined;
      const points = decodePressureGraph(blob.subarray(cursor, cursor + length));
      if (!points || length !== 12 + points.length * 16 ||
          !points.every((p, i) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
            (i === 0 || p.x >= points[i - 1].x))) return undefined;
      cursor += length;
    }
    if (head === 48) return blob;
    const out = new Uint8Array(blob.length + 4);
    out.set(blob.subarray(0, 44));
    new DataView(out.buffer).setUint32(0, 48, false);
    out.set(blob.subarray(44), 48);
    return out;
  }

  function encodePressureGraph(points) {
    const pts = [];
    for (const p of (Array.isArray(points) ? points : [])) {
      const x = Array.isArray(p) ? Number(p[0]) : Number(p && p.x);
      const y = Array.isArray(p) ? Number(p[1]) : Number(p && p.y);
      if (!isFinite(x) || !isFinite(y)) return null;
      if (x < 0 || x > 1 || y < 0 || y > 1) return null;
      pts.push({ x: x, y: y });
    }
    if (pts.length < 2 || pts.length > 256) return null;
    pts.sort(function (a, b) { return a.x - b.x; });
    const out = new Uint8Array(12 + pts.length * 16);
    const dv = new DataView(out.buffer);
    dv.setInt32(0, 12, false);
    dv.setInt32(4, pts.length, false);
    dv.setInt32(8, 16, false);
    pts.forEach(function (p, i) {
      const off = 12 + i * 16;
      dv.setFloat64(off, p.x, false);
      dv.setFloat64(off + 8, p.y, false);
    });
    return out;
  }

  // CSP「飘带」只用于图案笔尖；喷涂时开关可能保留但不生效。
  // https://help.clip-studio.com/en-us/manual_en/810_subtools/S.htm
  function cspRibbonEnabled(v, prefix) {
    const on = x => x === 1 || x === true || x === '1';
    const spray = v[prefix + 'UseSpray'];
    return on(v[prefix + 'Ribbon']) && on(v[prefix + 'UsePatternImage']) &&
      (spray === 0 || spray === false || spray === '0');
  }

  // 摘取副笔及伴随 JSON 的原生开关供报告/同格式读取，不猜跨软件动态。
  function cspReportStroke(v, prefix) {
    const auto = finiteNumber(v[prefix + 'AutoIntervalType'], NaN);
    const adjust = finiteNumber(v[prefix + 'AdjustFlowByInterval'], NaN);
    const continuous = finiteNumber(v[prefix + 'ContinuousPlot'], NaN);
    const stroke = {};
    if (Number.isInteger(auto)) stroke.autoIntervalType = auto;
    if (adjust === 0 || adjust === 1) stroke.adjustFlowByInterval = adjust;
    if (continuous === 0 || continuous === 1) stroke.continuousPlot = continuous;
    return Object.keys(stroke).length ? stroke : null;
  }

  // Native same-format only: stabilization and pen-up taper are independent
  // of post correction. Keep explicit zero, but don't guess an absent setting.
  function nativeStrokeCorrection(v) {
    const controls = {};
    for (const [key, limit] of [['FlickerReduction', 100], ['FlickerReductionBySpeed', 1],
      ['FlickerReductionBySpeedType', 1], ['Stickness', 100]]) {
      const n = v[key];
      if (Number.isInteger(n) && n >= 0 && n <= limit) controls[key] = n;
    }
    return controls;
  }

  // The v145 ink effectors in native SanJiaoOk.sut use the same header as
  // the rebuild template. Reject older, compound or unrecognized records.
  function inkMixingEffector(blob) {
    if (!(blob instanceof Uint8Array) || blob.length < 48) return false;
    const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
    const u = off => dv.getUint32(off, false);
    if (u(0) !== 48 || (u(4) !== 240 && u(4) !== 496) || u(12) > 100) return false;
    if (u(8) === 0) return blob.length === 48 && u(32) === 0;
    if (u(4) !== 240 || u(8) !== 16 || u(32) !== blob.length - 48 || blob.length < 92) return false;
    const count = u(52);
    if (count < 2 || count > 64 || blob.length !== 60 + count * 16) return false;
    const points = decodePressureGraph(blob.subarray(48));
    return !!points && points.every((p, i) => p.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1 &&
      (i === 0 || p.x >= points[i - 1].x));
  }

  function nativeInkMixing(v, version) {
    if (version !== 145 || v.BrushColorMixingMode !== 0 || v.BrushWaterColor !== 0 ||
        v.BrushUseWaterColor !== 1 || v.BrushUseWaterColor2 !== 1 || v.BrushMixColor === 100) return undefined;
    const params = {};
    for (const key of ['BrushUseWaterColor', 'BrushUseWaterColor2', 'BrushWaterColor', 'BrushColorMixingMode',
      'BrushMixColor', 'BrushMixAlpha', 'BrushMixColorExtension']) {
      const value = v[key];
      if (!Number.isInteger(value) || value < 0 || value > 100) return undefined;
      params[key] = value;
    }
    const effectors = {};
    for (const key of ['BrushMixColorEffector', 'BrushMixAlphaEffector']) {
      if (!inkMixingEffector(v[key])) return undefined;
      effectors[key] = v[key];
    }
    return {params, effectors};
  }

  // Preserve the verified native particle-angle tuple independently of the
  // main brush's direction. The literal mode is not a cross-format alias.
  function nativeSprayAngle(v, version) {
    if ((version !== 142 && version !== 145) || v.BrushUseSpray !== 1 ||
        v.BrushRotationEffectorInSpray !== 1) return undefined;
    const angle = v.BrushRotationInSpray, random = v.BrushRotationRandomInSpray;
    if (!Number.isFinite(angle) || angle < 0 || angle > 360 ||
        !Number.isInteger(random) || random < 0 || random > 100) return undefined;
    return {BrushRotationInSpray:angle, BrushRotationEffectorInSpray:1, BrushRotationRandomInSpray:random};
  }

  function readExtraCspFields(v, clamp, sizePx) {
    if (!v) return {};
    const taperIn = flag(v.BrushUseIn), taperOut = flag(v.BrushUseOut);
    const wetOn = flag(v.BrushUseWaterEdge);
    const wetPowerRaw = finiteNumber(v.BrushWaterEdgeAlphaPower, NaN);
    const wetAmt = wetOn && Number.isFinite(wetPowerRaw) ? clamp(Math.abs(wetPowerRaw) / 100, 0, 1) : 0;
    const mixColorRaw = finiteNumber(v.BrushMixColor, NaN);
    const waterOn = flag(v.BrushUseWaterColor) && Number.isFinite(mixColorRaw) && mixColorRaw < 100;
    const waterMix = waterOn ? clamp((100 - mixColorRaw) / 100, 0, 1) : 0;
    const revisionRaw = finiteNumber(v.BrushRevision, NaN);
    const smooth = flag(v.BrushUseRevision) && Number.isFinite(revisionRaw) ? clamp(revisionRaw / 100, 0, 1) : 0;
    const colOn = flag(v.BrushChangePatternColor);
    const hueRaw = finiteNumber(v.BrushHueChange, NaN);
    const satRaw = finiteNumber(v.BrushSaturationChange, NaN);
    const valRaw = finiteNumber(v.BrushValueChange, NaN);
    const hueJ = colOn && Number.isFinite(hueRaw) ? clamp(Math.abs(hueRaw) / 360, 0, 1) : 0;
    const satJ = colOn && Number.isFinite(satRaw) ? clamp(Math.abs(satRaw) / 100, 0, 1) : 0;
    const valJ = colOn && Number.isFinite(valRaw) ? clamp(Math.abs(valRaw) / 100, 0, 1) : 0;
    const sprayFlag = flag(v.BrushUseSpray);
    const sprayDensity = finiteNumber(v.BrushSprayDensity, NaN);
    const sprayOn = sprayFlag && Number.isFinite(sprayDensity) && sprayDensity > 1;
    const sprayCnt = sprayOn ? clamp(Math.round(sprayDensity), 1, 16) : 1;
    // CSP BrushSpraySize 与 BrushSize 同量纲（px）；统一模型 scatterPct 是相对
    // 笔径的单侧百分比，因此按当前笔径折算，活动喷涂之外不暴露休眠值。
    const spraySize = finiteNumber(v.BrushSpraySize, NaN);
    const basePx = Number.isFinite(sizePx) && sizePx > 0 ? sizePx
      : Math.max(1, Math.min(4000, finiteNumber(v.BrushSize, 80) * (finiteNumber(v.BrushSizeUnit, 0) === 1 ? 10 : 1)));
    const scatterPct = sprayOn && Number.isFinite(spraySize) && spraySize > 0
      ? clamp(Math.round(spraySize / basePx * 1000) / 10, 0, 1000) : undefined;
    const texRotRaw = finiteNumber(v.TextureRotate, NaN);
    const texRot = Number.isFinite(texRotRaw) && texRotRaw ? texRotRaw * Math.PI / 180 : 0;
    const dualActive = flag(v.UseDualBrush);
    const dualStroke = dualActive && cspReportStroke(v, 'Dual');
    const dualGap = finiteNumber(v.DualInterval, NaN);
    if (dualStroke && (dualGap >= 0.1 || (dualGap >= 0 && finiteNumber(v.DualAutoIntervalType, NaN) === 0)) && dualGap <= 1000) {
      dualStroke.interval = dualGap;
      dualStroke.spacingPct = modelSpacing(dualGap, v.DualAutoIntervalType);
    }
    const inLen = finiteNumber(v.BrushInLength, NaN), outLen = finiteNumber(v.BrushOutLength, NaN);
    return {
      cspRibbon: cspRibbonEnabled(v, 'Brush'),
      cspDualRibbon: dualActive && cspRibbonEnabled(v, 'Dual'),
      ...(dualStroke ? { _cspDualStroke: dualStroke } : {}),
      taperOn: taperIn || taperOut,
      taperStartLength: taperIn && Number.isFinite(inLen) ? inLen : 0,
      taperEndLength: taperOut && Number.isFinite(outLen) ? outLen : 0,
      textureRotation: texRot,
      wetEdgesOn: wetOn && wetAmt > 0.001,
      wetEdgesAmount: wetAmt,
      smudgeOn: waterOn && waterMix > 0.001,
      smudgeAmount: waterMix,
      smoothingStrength: smooth,
      colorDynamicsOn: colOn && (hueJ > 0.001 || satJ > 0.001 || valJ > 0.001),
      colorJitterHue: hueJ,
      colorJitterSat: satJ,
      colorJitterVal: valJ,
      scatterOn: sprayOn,
      scatterCount: sprayCnt,
      ...(scatterPct !== undefined ? { scatterPct } : {})
    };
  }

  function nativeTextureParams(v) {
    const params = {};
    for (const [key, min, max] of [['TextureBrightness', -100, 100], ['TextureContrast', -100, 100],
      ['TextureCompositeMode', 0, 8]]) {
      const n = v[key];
      if (Number.isInteger(n) && n >= min && n <= max) params[key] = n;
    }
    return params;
  }

  // 单色笔尖无法单独画出 CSP 副色。仅把黑白图案的白色细节折入透明度，
  // 忽略透明区的白底数据，保留单色（包括全白）笔尖和纸纹的原始覆盖率。
  function patternAlpha(image) {
    const { mask, gray } = image;
    if (!gray) return mask;
    let black = false, white = false;
    for (let i = 0; i < mask.length && !(black && white); i++) {
      if (!mask[i]) continue;
      if (gray[i] === 0) black = true;
      if (gray[i] === 255) white = true;
    }
    if (!black || !white) return mask;
    const alpha = new Uint8Array(mask.length);
    for (let i = 0; i < mask.length; i++) alpha[i] = Math.round(mask[i] * (255 - gray[i]) / 255);
    return alpha;
  }

  function parseSut(bytes, fileName, options) {
    const warnings = [];
    const db = sqlite.read(bytes);
    const manager = sqlite.getTable(db, 'Manager');
    const nodeTable = sqlite.getTable(db, 'Node');
    const variantTable = sqlite.getTable(db, 'Variant');
    const materialTable = sqlite.getTable(db, 'MaterialFile');
    if (!variantTable || !variantTable.rows.length) {
      throw new Error('CSP 文件里没有找到 Variant 笔刷参数');
    }
    const version = manager && manager.rows.length ? finiteNumber(manager.rows[0].Version, 0) : 0;

    // Resolve each Variant's tip and texture separately. A texture-only SUT
    // must keep its computed tip; previews must not replace readable tiles.
    const materials = Object.create(null);
    const legacyMaterials = [];
    if (materialTable) {
      for (const mf of materialTable.rows) {
        if (!(mf.FileData instanceof Uint8Array)) continue;
        let files = [];
        try { files = readTar(mf.FileData); } catch (e) { continue; }
        const entry = {tip:null, mask:null, approximate:false, role:'unknown'};
        const xmlFile = files.filter(function(f){return /layerData\.xml$/i.test(f.name);})[0];
        if (xmlFile) {
          const xmlText = util.utf8Decode(xmlFile.data);
          if (/<data\b[^>]*>\s*BrushPattern\s*<\/data>/i.test(xmlText)) entry.role = 'pattern';
          else if (/<data\b[^>]*>\s*PaperTexture\s*<\/data>/i.test(xmlText)) entry.role = 'texture';
        }
        const layer = files.filter(function(f){return /data\/material(?:_\d+)?\.layer$/i.test(f.name);})[0];
        if (layer && cspMaterial) {
          try {
            const image = cspMaterial.read(layer.data), rgba = new Uint8Array(image.w*image.h*4);
            const alpha = entry.role === 'pattern' ? patternAlpha(image) : image.mask;
            for(let i=0;i<alpha.length;i++){rgba[i*4]=rgba[i*4+1]=rgba[i*4+2]=255;rgba[i*4+3]=alpha[i];}
            entry.tip = {w:image.w,h:image.h,rgba:rgba};
            entry.mask = {w:image.w,h:image.h,mode:1,data:image.mask};
          } catch(e) { /* Explicit preview fallback for encrypted/unsupported data. */ }
        }
        const thumb = !entry.tip && findPng(files);
        if (thumb) {
          try {
            const img = png.decode(thumb.data);
            const rgba = png.toMaskRgba(img.rgba);
            entry.tip = { w: img.width, h: img.height, rgba: rgba };
            entry.mask = {w:img.width,h:img.height,mode:1,data:Uint8Array.from({length:img.width*img.height},function(_,i){return rgba[i*4+3];})};
            entry.approximate = true;
          } catch (e) { /* next */ }
        }
        if (mf.OriginalPath) materials[mf.OriginalPath] = entry;
        else if (entry.tip) legacyMaterials.push(entry);
      }
    }

    const nodes = nodeTable ? nodeTable.rows : [];
    const node = nodes.length ? nodes[0] : null;
    const fallbackName = (fileName || 'csp').replace(/\.[^.]+$/, '');
    const baseName = (node && decodeText(node.NodeName)) || fallbackName;

    const brushes = [];
    /* 一个 Node 表示一个子工具：NodeVariantID 是当前设置，NodeInitVariantID 是重置设置。
       即使参数不同，初始行也不是第二支笔。只在无可读 Node 链接的旧档或明确请求
       初始配置对照时，按 Variant 的设置去重。 */
    function variantSignature(v) {
      const parts = [];
      for (const col of variantTable.columns) {
        if (col === 'VariantID') continue;
        const val = v[col];
        if (val instanceof Uint8Array) {
          let h = val.length;
          const step = Math.max(1, Math.floor(val.length / 32));
          for (let i = 0; i < val.length; i += step) h = (h * 31 + val[i]) >>> 0;
          parts.push(col + ':' + h);
        } else parts.push(col + ':' + String(val));
      }
      return parts.join('|');
    }
    const selections = [];
    const seenSig = {};
    /* 未初始化的骨架行（如 NodeInitVariantID 指向的备份槽：BrushSize/Opacity 全为 NULL）
       不是笔刷，不能当成第二支（「三角 ok」曾因此读成 #1/#2）。 */
    const usable = variantTable.rows.filter(function (v) { return !(v.BrushSize == null && v.Opacity == null); });
    if (!(options && options.includeInitialVariants)) {
      const byId = new Map(usable.filter(v => v.VariantID != null).map(v => [v.VariantID, v]));
      nodes.forEach(function (n, nodeIndex) {
        const row = byId.get(n.NodeVariantID);
        if (row) selections.push({ row, nodeIndex, name: decodeText(n.NodeName) || fallbackName });
      });
      if (selections.length && selections.length < nodes.length) {
        warnings.push('CSP 有子工具的当前设置缺失；未把初始设置当成另一支笔刷');
      }
    }
    if (!selections.length) {
      for (const v of (usable.length ? usable : variantTable.rows)) {
        const s = variantSignature(v);
        if (seenSig[s]) continue;
        seenSig[s] = true;
        selections.push({ row: v });
      }
    }
    const legacyPatterns = legacyMaterials.filter(function (e) { return e.role === 'pattern'; });
    const legacyTextures = legacyMaterials.filter(function (e) { return e.role === 'texture'; });
    const legacyNonTex = legacyMaterials.filter(function (e) { return e.role !== 'texture'; });
    selections.forEach(function (selection, idx) {
      const v = selection.row;
      const brushName = selection.name || (selections.length > 1 ? baseName + ' #' + (idx + 1) : baseName);
      const tipPath = cspMaterial.referencePath(v.BrushPatternImageArray);
      const texturePath = cspMaterial.referencePath(v.TextureImage);
      const dualTipPath = cspMaterial.referencePath(v.DualPatternImageArray);
      // An explicitly linked image may serve as a tip; unlinked paper
      // textures must never stand in for a missing brush pattern.
      const tipMaterial = flag(v.BrushUsePatternImage) && (materials[tipPath] || legacyPatterns[0] || legacyNonTex[0]);
      const textureMaterial = materials[texturePath] || (texturePath ? legacyTextures[0] : null);
      const dualTipMaterial = (flag(v.UseDualBrush) && flag(v.DualUsePatternImage))
        ? (materials[dualTipPath] || legacyPatterns[1] || (legacyPatterns[0] && legacyPatterns[0] !== tipMaterial ? legacyPatterns[0] : null))
        : null;
      const tip = tipMaterial ? tipMaterial.tip : null;
      // CSP 5.1.5 native A/B: control 3 -> 67 is main tip direction of line.
      // Keep only the one directly referenced, unmodified bitmap as provenance.
      const simpleLineShape = v.BrushRotationEffector === 67 && v.BrushUseSpray === 0 &&
        v.BrushRibbon === 0 && v.BrushPatternReverseHorizontal === 0 && v.BrushPatternReverseVertical === 0 &&
        tip?.rgba && !tipMaterial.approximate && materials[tipPath] === tipMaterial &&
        util.u32(v.BrushPatternImageArray, 4) === 1;
      if (flag(v.BrushUsePatternImage) && !tip) warnings.push('CSP 文件中没有可读的笔尖素材，转换时将自动生成圆头笔尖');
      if (tipMaterial && !materials[tipPath]) warnings.push('CSP 旧素材缺少 OriginalPath，无法准确定位笔尖；暂用首个素材预览，需核对图案');
      if (tipMaterial && tipMaterial.approximate) warnings.push('CSP 笔尖取自缩略图（原始 material.layer 加密或像素布局不支持，无法还原精确笔尖）');
      if (texturePath && !(textureMaterial && textureMaterial.mask)) warnings.push('CSP 纹理素材不可读，纹理未提取');
      if (textureMaterial && textureMaterial.approximate) warnings.push('CSP 纹理取自缩略图，分辨率与原始纹理可能不同');
      const verifiedDualSpray = version === 145 && (v.DualUseSpray === 0 || v.DualUseSpray === 1) &&
        Number.isInteger(v.DualSprayDensity) && v.DualSprayDensity >= 1 && v.DualSprayDensity <= 16;
      const dualFields = readDualFields(v, clamp, verifiedDualSpray && v.DualSprayDensity === 1);
      if (verifiedDualSpray && dualFields.dualOn) dualFields._cspDualSprayOn = v.DualUseSpray === 1;
      if (dualFields.dualBrush && dualTipMaterial && dualTipMaterial.tip) {
        dualFields.dualBrush.tip = dualTipMaterial.tip;
        dualFields.dualTip = dualTipMaterial.tip;
      }
      if (dualFields.dualOn && dualFields.dualBrush) {
        const db = dualFields.dualBrush;
        dualFields.dualSubBrush = {
          name: brushName + ' (副)',
          tip: db.tip || null,
          sizePx: db.diameter || 30,
          spacingPct: db.spacing ?? 10,
          opacity: db.opacity === undefined ? 1 : db.opacity,
          hardness: db.hardness === undefined ? 1 : db.hardness,
          roundness: db.roundness === undefined ? 100 : db.roundness,
          angle: db.angle || 0,
          scatterOn: !!db.useScatter,
          scatterCount: db.count || 1
        };
      }
      const sizeRaw = finiteNumber(v.BrushSize, 80);
      const unit = finiteNumber(v.BrushSizeUnit, 0);
      let sizePx = sizeRaw;
      if (unit === 1) sizePx = sizeRaw * 10; // percent-ish unit -> rough px
      sizePx = clamp(sizePx, 1, 4000);
      // Native CSP exports preserve 1% as BrushInterval=1, not a fraction.
      const spacingPct = modelSpacing(v.BrushInterval, v.BrushAutoIntervalType);
      const opacityRaw = finiteNumber(v.Opacity, NaN);
      const opacityBase = Number.isFinite(opacityRaw) ? opacityRaw / 100 : 1;
      const flowRaw = finiteNumber(v.BrushFlow, NaN);
      const flow = Number.isFinite(flowRaw) ? flowRaw / 100 : 1;
      const hardRaw = finiteNumber(v.BrushHardness, NaN);
      const hardness = Number.isFinite(hardRaw) ? clamp(hardRaw / 100, 0, 1) : 1;
      const thickRaw = finiteNumber(v.BrushThickness, NaN);
      const thickness = Number.isFinite(thickRaw) ? clamp(thickRaw, 1, 100) : 100;
      const rotation = finiteNumber(v.BrushRotation, 0);
      const texDensityRaw = finiteNumber(v.TextureDensity, NaN);
      const texScaleRaw = finiteNumber(v.TextureScale2, NaN);
      const sizeFx = readEffector(v.BrushSizeEffector);
      const opacityFx = readEffector(v.BrushOpacityEffector);
      const sizeEffectorV142 = version === 142 ? compatibleV142SizeEffector(v.BrushSizeEffector) : undefined;
      const hasSizeDynamics = sizeFx.pressure;
      const hasOpacityDynamics = opacityFx.pressure;
      brushes.push(Object.assign({
        name: brushName,
        tip: tip,
        hasTexture: !!(textureMaterial && textureMaterial.mask),
        _patternPixels: textureMaterial ? textureMaterial.mask : null,
        // Source provenance for same-format export. Do not associate live
        // controls with a fallback thumbnail or an unlinked legacy texture.
        _cspNativeTexture: textureMaterial?.mask && !textureMaterial.approximate &&
          materials[texturePath] === textureMaterial
          ? {
            pixels:textureMaterial.mask,
            params:nativeTextureParams(v),
            densityEffector:compatibleNativeSinglePressureEffector(v.TextureDensityEffector, version)
          } : undefined,
        textureDepth: Number.isFinite(texDensityRaw) ? clamp(texDensityRaw / 100, 0, 1) : 1,
        textureScale: Number.isFinite(texScaleRaw) ? Math.max(0.01, texScaleRaw / 100) : 1,
        textureInverted: flag(v.TextureReverseDensity),
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: clamp(opacityBase, 0, 1),
        flowPct: clamp(flow, 0, 1),
        hardness: hardness,
        angle: modelAngle(rotation),
        roundness: thickness,
        pressure: hasSizeDynamics || hasOpacityDynamics,
        pressureSize: hasSizeDynamics,
        minSizeRatio: hasSizeDynamics ? sizeFx.min : 1,
        pressureOpacity: hasOpacityDynamics,
        minOpacityRatio: hasOpacityDynamics ? opacityFx.min : 1,
        source: 'csp',
        cspVersion: version,
        // 回写原生 SUT 时用于定位这一支对应的 Variant 行（同一 SUT 的“当前/初始”副本）
        _rawSutVariantId: v.VariantID,
        _rawSutNodeIndex: selection.nodeIndex,
        // 只保留本变体的原生标量；不把未标定的控制码猜成其他软件的动态。
        _cspStroke: {
          angle: modelAngle(rotation), spacingPct: spacingPct,
          correction: nativeStrokeCorrection(v),
          flowEffector: compatibleNativeSinglePressureEffector(v.BrushFlowEffector, version),
          flowPct: clamp(flow, 0, 1),
          // Same-format levels; zero is the explicit None setting.
          ...(Number.isInteger(v.AntiAlias) && v.AntiAlias >= 0 && v.AntiAlias <= 3 ? {antiAlias: v.AntiAlias} : {}),
          // Both literal axis values are used by native brushes. Carry them
          // only for same-format rebuild; never interpret them as a flip.
          ...((version === 136 || version === 142 || version === 145) &&
            (v.BrushVerticalThicknes === 0 || v.BrushVerticalThicknes === 1)
            ? {thicknessAxis: v.BrushVerticalThicknes} : {}),
          inkMixing: nativeInkMixing(v, version),
          sprayAngle: nativeSprayAngle(v, version),
          // Spray deviation is independent of the particle's angle mode.
          ...((version === 142 || version === 145) && v.BrushUseSpray === 1 &&
            Number.isInteger(v.BrushSprayBias) && v.BrushSprayBias >= -100 && v.BrushSprayBias <= 100
            ? {sprayBias:v.BrushSprayBias} : {}),
          ...(sizeEffectorV142 ? {sizeEffectorV142, sizePx, sizeEffectorMin: sizeFx.min} : {}),
          rotationEffector: finiteNumber(v.BrushRotationEffector, undefined),
          ...(simpleLineShape ? {lineShapeRgba:tip.rgba} : {}),
          rotationRandomScale: finiteNumber(v.BrushRotationRandomScale, undefined),
          autoIntervalType: finiteNumber(v.BrushAutoIntervalType, undefined),
          interval: finiteNumber(v.BrushInterval, undefined),
          adjustFlowByInterval: finiteNumber(v.BrushAdjustFlowByInterval, undefined),
          continuousPlot: finiteNumber(v.BrushContinuousPlot, undefined),
          ...(version === 136 && finiteNumber(v.BrushAutoIntervalType, NaN) === 0 && knownNativeIntervalEffector(v.BrushIntervalEffector)
            ? { intervalEffector: v.BrushIntervalEffector, pressureSize: hasSizeDynamics, pressureOpacity: hasOpacityDynamics } : {})
        }
      }, readExtraCspFields(v, clamp, sizePx), dualFields));
    });
    return { brushes: brushes, warnings: warnings };
  }

  /* ---------- decrypted CSP dump (sut unpacked + material thumbnails) ----------
     A companion folder `_decrypted/<brush>/` produced by the CSP decrypt tool
     contains `<brush>.params.json` (all Variant parameters) and real material
     previews under `tips/matNN_preview.png`.  When present we prefer it over
     the .sut itself: the tips are real bitmaps (not the encrypted C2F layer). */
  function readTipPng(file) {
    try {
      const img = png.decode(new Uint8Array(fs.readFileSync(file)));
      return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
    } catch (e) { return null; }
  }

  /* Build brushes from an already-loaded decrypted dump:
     `json` = params.json content (object or string),
     `tips` = array aligned with json.materials, each {w,h,rgba} or null. */
  function parseDecryptedAssets(json, tips, fallbackName, options) {
    if (json && (json instanceof Uint8Array || (typeof Buffer !== 'undefined' && Buffer.isBuffer && Buffer.isBuffer(json)))) {
      json = util.utf8Decode(json);
    }
    if (typeof json === 'string') json = JSON.parse(json);
    const warnings = [];
    const brushName = String(json.brush_name || fallbackName || 'csp').trim();
    warnings.push('CSP 笔尖来自解密目录的真实材质（不再是加密 layer 的近似）');
    tips = Array.isArray(tips) ? tips : [];
    const materials = Array.isArray(json.materials) ? json.materials : [];
    if (!tips.some(Boolean)) warnings.push('解密目录里没有可读的笔尖预览图，将自动生成圆头笔尖');

    const variants = Array.isArray(json.variants) ? json.variants : [];
    if (!variants.length) throw new Error('解密目录里没有 Variant 参数');
    // 有原始 SUT 的当前配置 ID 时，不能把伴随文件的重置配置当成笔刷。
    const variantId = variant => variant?.params?.VariantID ?? variant?.variant_id;
    const wanted = options && options.currentVariantIds;
    const active = wanted && wanted.length && wanted.every(id => variants.some(v => variantId(v) === id))
      ? wanted.map(id => variants.find(v => variantId(v) === id)) : variants;
    const uniqueVariants = [];
    const seenSig = {};
    for (const variant of active) {
      const p = (variant && variant.params) || {};
      const sigParts = [];
      Object.keys(p).sort().forEach(function (k) {
        if (k === 'VariantID' || k === '_PW_ID') return;
        sigParts.push(k + '=' + JSON.stringify(p[k]));
      });
      const s = sigParts.join('|');
      if (active === variants && seenSig[s]) continue;
      seenSig[s] = true;
      uniqueVariants.push(variant);
    }
    function findReferencedTip(ref) {
      const items = ref && Array.isArray(ref.items) ? ref.items : [];
      const referenced = [];
      for (const item of items) {
        const key = String(item);
        if (!key) continue;
        const hit = materials.findIndex(function (m) {
          const cat = m && m.catalog_path ? String(m.catalog_path) : '';
          return cat && (key.indexOf(cat) >= 0 || cat.indexOf(key) >= 0);
        });
        if (hit >= 0 && tips[hit] && referenced.indexOf(hit) < 0) referenced.push(hit);
      }
      if (referenced.length > 1) warnings.push('CSP 变体含多个图案材质，转换时使用其中第一个作为笔尖');
      return referenced.length ? tips[referenced[0]] : null;
    }
    const variantTotal = uniqueVariants.length;
    const brushes = [];
    uniqueVariants.forEach(function (variant, idx) {
      const p = variant?.params || {};
      const rawSize = finiteNumber(p.BrushSize, 80);
      let sizePx = rawSize;
      if (finiteNumber(p.BrushSizeUnit, 0) === 1) sizePx = rawSize * 10;
      sizePx = clamp(sizePx, 1, 4000);
      const spacingPct = modelSpacing(p.BrushInterval, p.BrushAutoIntervalType);
      const opacityRaw = finiteNumber(p.Opacity, NaN);
      const opacityBase = Number.isFinite(opacityRaw) ? opacityRaw / 100 : 1;
      const flowRaw = finiteNumber(p.BrushFlow, NaN);
      const flow = Number.isFinite(flowRaw) ? flowRaw / 100 : 1;
      const hardRaw = finiteNumber(p.BrushHardness, NaN);
      const hardness = Number.isFinite(hardRaw) ? clamp(hardRaw / 100, 0, 1) : 1;
      const thickRaw = finiteNumber(p.BrushThickness, NaN);
      const thickness = Number.isFinite(thickRaw) ? clamp(thickRaw, 1, 100) : 100;
      const rotation = finiteNumber(p.BrushRotation, 0);
      const sizeCurve = p.BrushSizeEffector && Array.isArray(p.BrushSizeEffector.curve) ? p.BrushSizeEffector.curve.length : 0;
      const flowCurve = p.BrushFlowEffector && Array.isArray(p.BrushFlowEffector.curve) ? p.BrushFlowEffector.curve.length : 0;
      const hasSizeDynamics = sizeCurve > 2;
      const hasOpacityDynamics = flowCurve > 2;
      const usePattern = (p.BrushUsePatternImage === undefined || p.BrushUsePatternImage === null)
        ? true : flag(p.BrushUsePatternImage);
      let tip = usePattern ? findReferencedTip(p.BrushPatternImageArray) : null;
      if (!tip && usePattern) {
        const pool = tips.filter(Boolean);
        if (pool.length) tip = pool[idx % pool.length];
      }
      const stroke = cspReportStroke(p, 'Brush');
      const dual = readDualFields(p, clamp);
      if (dual.dualBrush && dual.dualUsePattern) {
        const dualTip = findReferencedTip(p.DualPatternImageArray);
        if (dualTip) {
          dual.dualTip = dualTip;
          dual.dualBrush.tip = dualTip;
        }
      }
      brushes.push(Object.assign({
        name: variantTotal > 1 ? brushName + ' #' + (idx + 1) : brushName,
        tip: tip,
        sizePx: sizePx,
        spacingPct: spacingPct,
        opacity: clamp(opacityBase, 0, 1),
        flowPct: clamp(flow, 0, 1),
        hardness: hardness,
        angle: modelAngle(rotation),
        roundness: thickness,
        pressure: hasSizeDynamics || hasOpacityDynamics,
        pressureSize: hasSizeDynamics,
        minSizeRatio: hasSizeDynamics ? 0.2 : 1,
        pressureOpacity: hasOpacityDynamics,
        minOpacityRatio: hasOpacityDynamics ? 0.3 : 1,
        source: 'csp-decrypted',
        cspVersion: json.manager ? finiteNumber(json.manager.Version, undefined) : undefined,
        ...(stroke ? { _cspStroke: stroke } : {}),
        _rawSutVariantId: variantId(variant)
      }, readExtraCspFields(p, clamp, sizePx), dual));
    });
    return { brushes: brushes, warnings: warnings };
  }

  /* Read a decrypted dump folder from disk (desktop / node only). */
  function parseDecrypted(dir, options) {
    if (!isNode) throw new Error('解密目录解析仅在桌面版可用');
    let paramsPath = dir;
    if (!/\.json$/i.test(dir)) {
      const files = fs.readdirSync(dir).filter(function (f) { return /\.params\.json$/i.test(f); });
      if (!files.length) throw new Error('解密目录里没有 *.params.json');
      paramsPath = nodePath.join(dir, files[0]);
    }
    const rootDir = nodePath.dirname(paramsPath);
    const json = JSON.parse(fs.readFileSync(paramsPath, 'utf8'));
    const materials = Array.isArray(json.materials) ? json.materials : [];
    const tips = materials.map(function (mat) {
      const prev = (mat.previews && mat.previews[0]) || null;
      if (!prev || !prev.file) return null;
      return readTipPng(nodePath.join(rootDir, prev.file.replace(/\//g, nodePath.sep)));
    });
    return parseDecryptedAssets(json, tips, nodePath.basename(rootDir), options);
  }

  /** Locate the decrypted dump for a .sut even when the folder name differs
      from the file name (the dump records the source name in params.json). */
  function findDecryptedFor(sutPath) {
    if (!isNode) return null;
    try {
      const base = nodePath.basename(sutPath).toLowerCase();
      const parent = nodePath.dirname(sutPath);
      const root = nodePath.join(parent, '_decrypted');
      if (!fs.existsSync(root)) return null;
      // 1) same-name folder
      const same = nodePath.join(root, nodePath.basename(sutPath).replace(/\.[^.]+$/, ''));
      if (hasDecrypted(same)) return same;
      // 2) scan folders for a params.json whose "sut" matches
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const dir = nodePath.join(root, ent.name);
        const jsons = fs.readdirSync(dir).filter(function (f) { return /\.params\.json$/i.test(f); });
        for (const j of jsons) {
          try {
            const meta = JSON.parse(fs.readFileSync(nodePath.join(dir, j), 'utf8'));
            if (String(meta.sut || '').toLowerCase() === base) return dir;
          } catch (e) { /* next */ }
        }
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function hasDecrypted(dir) {
    if (!isNode) return false;
    try {
      if (!fs.statSync(dir).isDirectory()) return false;
      return fs.readdirSync(dir).some(function (f) { return /\.params\.json$/i.test(f); });
    } catch (e) { return false; }
  }

  const api = {
    decodePressureGraph, encodePressureGraph, knownNativeIntervalEffector, isSut, parseSut, parseDecrypted, parseDecryptedAssets, hasDecrypted, findDecryptedFor, readTar };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { csp: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
