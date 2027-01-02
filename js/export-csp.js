/* BrushConv CSP / 优动漫（ABR 兼容 / 原生 SUT / MTD）导出管线 (browser + node)
 * Extracted from core/convert.js (Round 774) — 保持与原实现逐字节语义一致。
 */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, ir, zip, abr, procreate, csp, sutWrite, cspMaterial, udongmanTemplate,
      rawSutGroup, nativeSutMembers, sutVariantTable, filterSutParams, bruFieldNumberSet,
      angleControlAliases, withExportSettings, tipToRGBA, isKritaSpikedTip,
      isProceduralShapedTip, synthTip, sanitizeName, resolveDualInfo,
      expandTinySquareTip, textureGray, canvasPaperScale, rollingPaperScale, makeAbrPack, withFixedTipFlips
    } = deps;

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
    function sutEffectorBlob(on, minRatio, curve, kind) {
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
      // Flow uses a different control family from Size/Opacity. Keep the v145
      // G-pen Flow defaults and activate only pressure (SAH_BrushSmear.sut).
      const flow = kind === 'Flow';
      const min = on ? Math.round(Math.max(0, Math.min(1, minRatio)) * 100) : 0;
      const head = [48, flow ? 496 : 240, on ? 16 : 0, min, flow ? 0 : 100,
        0, 0, 0, on ? curveBytes.length : 0, 0, flow ? 100 : 500, 0];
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
      // BRU f163 / GoPaint / Procreate global pressure curve: CSP stores a separate curve per enabled effector.
      if ((kind === 'Size' || (kind === 'Opacity' && ['bru', 'gopaint', 'procreate'].includes(brush.source))) &&
          Array.isArray(brush.pressureCurve) && brush.pressureCurve.length >= 2) return brush.pressureCurve;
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

    function nativePaperTone(brush) {
      const out = {};
      if ((brush.source !== 'csp' && brush.source !== 'mtd') || !brush.hasTexture || !brush._cspNativeTexture ||
          brush._cspNativeTexture.pixels !== brush._patternPixels) return out;
      for (const [field, key] of [['textureBrightness', 'TextureBrightness'], ['textureContrast', 'TextureContrast']]) {
        const value = brush[field];
        if (Number.isFinite(value)) out[key] = Math.round(Math.max(-100, Math.min(100, value)));
      }
      return out;
    }

    // CSP 5.1.5: Color Burn (7) and Hard Mix (8) are separate paper modes.
    // Keep the original restrictions on fixed full-depth paper.
    function fixedContrastPaper(b) {
      return b.source === 'procreate' && b.hasTexture && !b.dualOn && !b.scatterOn && !b.cspRibbon &&
        !b._bruExtra && !b._patternPixels && b._grainRgba?.w > 8 && b._grainRgba.h > 8 &&
        (!!b._rawGrain?.length !== !!b.grainFromLibrary) && b.textureDepth === 1 &&
        b._params?.textureApplication === 1 && b._params.grainBlendMode === b.grainBlendMode &&
        [10, 20].includes(b.grainBlendMode) && !b.textureRotation && !b.grainRotationFollow;
    }

    function fixedPaperScale(brush, texture) {
      if (brush.source !== 'procreate' || !texture || texture.w < 64 ||
          brush._patternPixels || brush._bruExtra ||
          brush._params?.textureApplication !== 1 || !(brush._params.textureScale > 0) ||
          brush.textureScale !== brush._rawNormalized?.textureScale ||
          !Number.isFinite(brush.textureScale) || !(brush.textureScale > 0) ||
          brush.textureRotation || brush.grainRotationFollow || brush.dualOn || brush.scatterOn ||
          brush._grainRgba?.w !== texture.w) return;
      if (!fixedContrastPaper(brush) &&
          (!brush._rawGrain?.length || brush.grainFromLibrary || brush.grainBlendMode !== 1)) return;
      return canvasPaperScale(texture.w, brush.textureScale, brush);
    }

    // G07 图章随笔尖叠涂，G08/G09 完全滚动时相位锁定在画布上。
    // CSP 只有逐印开关，不能同时模拟任意移动速度和坐标变换。
    function perDabGrain(b) {
      return b.source === 'procreate' && !b._bruExtra && b._params?.textureApplication === 0 &&
        b._params.textureMovement === 0 && b.grainBlendMode === 1 && b.textureDepth > 0 &&
        b._grainRgba?.w > 8 && b._grainRgba.h > 8 &&
        !b.dualOn && !b.cspRibbon && !b.scatterOn && !b._patternPixels;
    }

    function setRandomAmount(effector, jitter) {
      const d = new DataView(effector.buffer, effector.byteOffset, effector.byteLength);
      const amount = Math.max(0, Math.min(100, Math.round(jitter || 0)));
      d.setUint32(8, (d.getUint32(8) & ~128) | (amount ? 128 : 0));
      d.setUint32(24, 100 - amount);
    }

    function rotationScatter(brush) {
      if (brush.source === 'procreate') return procreate.rotationArchiveParam(brush) * 180;
      if (brush.source === 'abr') return ir.rotationHalfRange(brush);
      if (brush.source === 'sai2') return (brush.angleJitterDeg || 0) / 2;
      return brush.angleJitterDeg || 0;
    }
    function randomStamp(p, brush) {
      const range = Math.max(0, Math.min(100, Math.round(rotationScatter(brush) / 1.8)));
      p.BrushRotationEffector = range ? 131 : 3;
      p.BrushRotationRandomScale = range;
      p.BrushPatternReverseHorizontal = brush.flipXJitter ? 2 : 0;
      p.BrushPatternReverseVertical = brush.flipYJitter ? 2 : 0;
    }

    // CSP 5.1.5 factory Rain and Real G-Pen: 12-byte target records.
    // Rebuild from the 21-control template; only target the main diameter.
    // Preserve the entire original list for a native edit.
    function diameterTaper(p, brush, saved) {
      let start = brush.taperStartLength, end = brush.taperEndLength, amount = brush.taperSize;
      // A native all-off toggle hides both ratios. Reuse them only if
      // re-enabling the switch without entering a new length for either end.
      if (saved?.off && brush.taperOn && !start && !end) {
        start = saved.inRatio / 100;
        end = saved.outRatio / 100;
      }
      const raw = brush._params, original = brush._rawNormalized;
      if (!saved && raw && original &&
          ['taperOn','taperStartLength','taperEndLength','taperSize','taperOpacity'].every(k => brush[k] === original[k]) &&
          (raw.pencilTaperSize > 0 || raw.pencilTaperOpacity > 0) &&
          [raw.pencilTaperSize,raw.pencilTaperStartLength,raw.pencilTaperEndLength].every(Number.isFinite)) {
        start = raw.pencilTaperStartLength;
        end = raw.pencilTaperEndLength;
        amount = raw.pencilTaperSize;
      }
      if (!saved && (!brush.taperOn || !(amount > 0) || !(start > 0 || end > 0))) return;
      if (![start,end,amount].every(n => Number.isFinite(n) && n >= 0 && n <= 1)) return;
      const targets = [112,1001,1021,1041,1051,1082,1084,1093,1100,1104,1106,1108,1132,1134,
        50112,51001,51021,51041,51051,51132,51134];
      const bytes = saved ? new Uint8Array(saved.blob) : new Uint8Array(12 * (targets.length + 1));
      const d = new DataView(bytes.buffer);
      if (!saved) {
        d.setUint32(0,12);
        d.setUint32(4,targets.length);
        d.setUint32(8,12);
        targets.forEach((id,i) => d.setUint32((i + 1) * 12, id));
      }
      const offset = saved ? saved.offset : 12 * (targets.indexOf(1001) + 1);
      d.setUint32(offset + 4,1);
      d.setUint32(offset + 8,100 - Math.round(100 * amount));
      p.BrushInOutTarget = bytes;
      p.BrushInOutType = 1;
      p.BrushInOutBySpeed = 0;
      p.BrushUseIn = brush.taperOn && start > 0 ? 1 : 0;
      p.BrushUseOut = brush.taperOn && end > 0 ? 1 : 0;
      p.BrushInRatio = saved?.off && !brush.taperOn && !start ? saved.inRatio : start * 100;
      p.BrushOutRatio = saved?.off && !brush.taperOn && !end ? saved.outRatio : end * 100;
      delete p.BrushInLength;
      delete p.BrushOutLength;
    }

    // Native Watercolor splash and Rose use a linked particle at density 1.
    // The common model's scatter is the one-sided radius in stamp diameters.
    // CSP scatters in a disk, so preserve the reach and the absolute stamp gap.
    function linkedSpray(p, brush, count = 1) {
      const particle = p.BrushSize;
      const area = particle * brush.scatterPct / 50;
      // Cancel the particle diameter algebraically. Multiplying and dividing
      // by a non-integer diameter can put an exact 0.1 or 1000 beyond a limit.
      const interval = p.BrushInterval * 50 / brush.scatterPct;
      if (!Number.isFinite(area) || area < 1 || area > 4000 ||
          !Number.isFinite(interval) || interval < .1 || interval > 1000) return false;
      Object.assign(p, {
        BrushUseSpray:1, BrushSprayDensity:count, BrushSize:area, BrushSpraySize:particle,
        BrushSpraySizeUnit:0, BrushSpraySizeSyncBrushSize:1, BrushInterval:interval,
        BrushSprayBias:0, BrushSprayUseFixedPoint:0, BrushRotationEffectorInSpray:1,
        BrushRotationInSpray:0
      });
      return true;
    }

    function procreateSingleSpray(p, brush) {
      const raw = brush._params;
      if (!brush.scatterOn || brush.scatterCount !== 1 || brush.scatterBothAxes ||
          !raw || !(raw.plotJitter > 0) || raw.plotJitterLongitudinal || !(brush.scatterPct > 0) ||
          brush.pressureSize || brush.sizeJitterPct || brush.countJitterPct ||
          brush.flipXJitter || brush.flipYJitter || rotationScatter(brush) ||
          brush.bruRotationMode || brush.dynamicsControlAngle || brush.dualOn || brush.cspRibbon ||
          !brush.tip || brush.tipSource === 'grain' || brush.spacingPct < .1) return false;
      return linkedSpray(p, brush);
    }

    // Shape Count repeats a stamp at the same point. For continuous
    // strokes only (gap at most one tenth of the diameter), distribute
    // those dabs over the interval instead of adding a spray radius.
    // Count jitter ranges from max(1, count * (1-jitter)) to count.
    function coincidentDabs(p, brush, opts) {
      const src = brush._params, count = brush.scatterCount, jitter = brush.countJitterPct ?? 0;
      if (brush._bruExtra || !brush.tip || brush.tipSource === 'grain' || brush.cspRibbon || brush.dualOn ||
          !p.BrushUseSpray || !brush.scatterOn || brush.scatterBothAxes || brush.scatterPct !== 0 ||
          src?.plotJitter !== 0 || src.plotJitterLongitudinal || !Number.isFinite(src.shapeCount) ||
          src.shapeCount <= 0 || src.shapeCount > 1 ||
          !Number.isInteger(count) || count < 2 || count > 16 ||
          !Number.isFinite(jitter) || jitter < 0 || jitter > 100 || p.BrushInterval > 10) return;
      const mean = (count + Math.max(1, count * (1 - jitter / 100))) / 2;
      p.BrushUseSpray = 0;
      delete p.BrushSprayDensity;
      if (!(opts.spacingOverride > 0)) p.BrushInterval = Math.max(.1, p.BrushInterval / mean);
    }

    function variantParamsForSut(brush) {
      const clamp = function (v, a, b) { return v < a ? a : (v > b ? b : v); };
      const num = function (v, d) { return (typeof v === 'number' && isFinite(v)) ? v : d; };
      const p = nativePaperTone(brush);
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
      // Direction and base angle are independent. Reuse the same 67 → 3
      // projection for in-place edits and for rebuilt current/initial rows.
      if (brush._cspStroke?.lineShapeRgba && brush._cspStroke.rotationEffector === 67)
        p.BrushRotationEffector = brush.dynamicsControlAngle === 0 || brush.bruRotationMode === 0 || brush.angleFollowStroke === false ? 3 : 67;
      // Pressure dynamics: every native Variant carries Size/Opacity Effector blobs;
      // header u32[2] bit 0x10 = pressure on, u32[3] = minimum percent (samples: 三角 ok.sut).
      p.BrushSizeEffector = sutEffectorBlob(!!brush.pressureSize, num(brush.minSizeRatio, 0.2), sutSensorCurve(brush, 'Size'));
      p.BrushOpacityEffector = sutEffectorBlob(!!brush.pressureOpacity, num(brush.minOpacityRatio, 0.3), sutSensorCurve(brush, 'Opacity'));
      const stroke = brush._cspStroke;
      const abrDormantSizeJitter = brush.source === 'abr' && brush._rawPreset && brush.dynamicsControlSize == null;
      if (stroke?.randomSize ? (stroke.activeRandomSize || brush.sizeJitterPct > 0)
          : (!abrDormantSizeJitter && Number.isFinite(brush.sizeJitterPct) && brush.sizeJitterPct > 0))
        setRandomAmount(p.BrushSizeEffector, brush.sizeJitterPct);
      if (Number.isFinite(brush.opacityJitterPct) && brush.opacityJitterPct > 0)
        setRandomAmount(p.BrushOpacityEffector, brush.opacityJitterPct);
      if (stroke?.randomTip && (stroke.activeRandomTip || brush.angleJitterDeg > 0 || brush.flipXJitter || brush.flipYJitter))
        randomStamp(p, brush);
      // Taper: BrushUseIn / BrushUseOut toggle fade-in / fade-out (lengths in px-like units).
      {
        const explicitEnds = brush.taperStartLength !== undefined || brush.taperEndLength !== undefined;
        p.BrushUseIn = brush.taperOn && (!explicitEnds || num(brush.taperStartLength, 0) > 0) ? 1 : 0;
        p.BrushUseOut = brush.taperOn && (!explicitEnds || num(brush.taperEndLength, 0) > 0) ? 1 : 0;
        if (brush.taperStartLength !== undefined) p.BrushInLength = clamp(Math.round(num(brush.taperStartLength, 0) * 10) / 10, 0, 1000);
        if (brush.taperEndLength !== undefined) p.BrushOutLength = clamp(Math.round(num(brush.taperEndLength, 0) * 10) / 10, 0, 1000);
        if (brush._cspStroke?.sizeTaper) diameterTaper(p, brush, brush._cspStroke.sizeTaper);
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
      } else if (brush.wetEdgesOn === false || (brush.wetEdgesOn === true && num(brush.wetEdgesAmount, 0) <= 0.001)) {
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
      if (stroke?.linkedSpray) {
        const count = clamp(Math.round(num(brush.scatterCount, 1)), 1, 16);
        if (!brush.scatterOn || !linkedSpray(p, brush, count)) p.BrushUseSpray = 0;
      } else if (brush.scatterOn && num(brush.scatterCount, 1) > 1) {
        p.BrushUseSpray = 1;
        p.BrushSprayDensity = clamp(Math.round(num(brush.scatterCount, 1)), 1, 16);
        const sprayPct = clamp(num(brush.scatterPct, 0), 0, 1000);
        if (sprayPct > 0) p.BrushSpraySize = clamp(Math.round(p.BrushSize * sprayPct / 100 * 10) / 10, 0.1, 4000);
      } else if (brush.scatterOn === false || (brush.scatterOn === true && num(brush.scatterCount, 1) <= 1)) {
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
        const edited = withExportSettings(m.brush, opts);
        const before = variantParamsForSut(original);
        const after = variantParamsForSut(edited);
        const changes = {};
        // Comparing the normalized projections identifies intentional edits.
        // Never round-trip untouched values: native units, subpixel precision,
        // automatic spacing and secondary compensation are not generic defaults.
        const toggleKeys = new Set([
          'BrushUseWaterEdge', 'BrushUseSpray', 'BrushChangePatternColor',
          'BrushUseRevision', 'BrushUseIn', 'BrushUseOut', 'UseDualBrush'
        ]);
        const unionKeys = new Set(Object.keys(before).concat(Object.keys(after)));
        unionKeys.forEach(function (key) {
          const a = after[key], b = before[key];
          if (a === undefined) {
            if (toggleKeys.has(key) && b === 1) changes[key] = 0;
            return;
          }
          const same = (a instanceof Uint8Array && b instanceof Uint8Array)
            ? (a.length === b.length && a.every(function (v, i) { return v === b[i]; })) : a === b;
          if (!same) changes[key] = a;
        });
        // Native paper depth / scale / inversion edits (only when the original
        // variant carries a native paper texture and texture is not disabled).
        if ((original.hasTexture || row.TextureImage != null) &&
            opts.noTextureBake !== true && edited.hasTexture !== false) {
          const texDepthVal = function (b) {
            const v = b.textureDepth === undefined ? 1 : b.textureDepth;
            return Math.round(Math.max(0, Math.min(1, Number.isFinite(v) ? v : 1)) * 100);
          };
          const texScaleVal = function (b) {
            const v = b.textureScale === undefined ? 1 : b.textureScale;
            return Math.max(1, Math.min(2000, Math.round((Number.isFinite(v) ? v : 1) * 1000) / 10));
          };
          const prevDepth = texDepthVal(original), nextDepth = texDepthVal(edited);
          if (nextDepth !== prevDepth) changes.TextureDensity = nextDepth;
          const prevScale = texScaleVal(original), nextScale = texScaleVal(edited);
          if (edited.textureScale !== original.textureScale && Number.isFinite(edited.textureScale) && nextScale !== prevScale) {
            changes.TextureScale2 = nextScale;
          }
          const prevInv = original.textureInverted === true ? 1 : 0;
          const nextInv = edited.textureInverted === true ? 1 : 0;
          if (nextInv !== prevInv) changes.TextureReverseDensity = nextInv;
        }
        // Native ink mixing edits (only when the original variant satisfies mixing conditions).
        const hasNativeMixing = !!(original._cspStroke?.inkMixing ||
          (original.smudgeOn && row.BrushUseWaterColor === 1 && Number.isInteger(row.BrushMixColor)));
        if (hasNativeMixing) {
          if (edited.smudgeOn === false || !(edited.smudgeAmount > 0.001)) {
            if (row.BrushUseWaterColor !== 0) changes.BrushUseWaterColor = 0;
            if (row.BrushUseWaterColor2 === 1) changes.BrushUseWaterColor2 = 0;
          } else if (edited.smudgeOn === true && Number.isFinite(edited.smudgeAmount) &&
              edited.smudgeAmount >= 0 && edited.smudgeAmount <= 1) {
            const prevMix = Math.round((1 - (Number.isFinite(original.smudgeAmount) ? original.smudgeAmount : 0)) * 100);
            const nextMix = Math.round((1 - edited.smudgeAmount) * 100);
            if (nextMix !== prevMix) {
              changes.BrushMixColor = nextMix;
              if (row.BrushUseWaterColor !== 1) changes.BrushUseWaterColor = 1;
              if (original._cspStroke?.inkMixing && row.BrushUseWaterColor2 !== 1) changes.BrushUseWaterColor2 = 1;
            }
          }
        }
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
        // Effector in-place patch: preserve native header size (v126/v136/v142/v143/v145)
        // and non-pressure control flags; safely update v145 curves or fall back to rebuild.
        ['BrushSizeEffector', 'BrushOpacityEffector'].forEach(function (key) {
          const native = row[key], changed = changes[key];
          if (!(native instanceof Uint8Array) || native.length < 16 || !(changed instanceof Uint8Array)) return;
          const src = new DataView(native.buffer, native.byteOffset, native.byteLength);
          const next = new DataView(changed.buffer, changed.byteOffset, changed.byteLength);
          const srcFlags = src.getUint32(8, false);
          const nextFlags = next.getUint32(8, false);
          const srcOn = (srcFlags & 16) !== 0;
          const nextOn = (nextFlags & 16) !== 0;
          const kind = key === 'BrushOpacityEffector' ? 'Opacity' : 'Size';
          const userCurve = sutSensorCurve(edited, kind);
          function patchRandom(patched) {
            const field = kind === 'Opacity' ? 'opacityJitterPct' : 'sizeJitterPct';
            if (original._cspStroke?.['random' + kind] && m.brush[field] !== original[field])
              setRandomAmount(patched, m.brush[field]);
            return patched;
          }
          if (!nextOn) {
            // Turning pressure off: only clear bit 0x10 on a copy of native
            // to preserve legacy header sizes (v126/v136/v142/v143) and other controls.
            const patched = new Uint8Array(native);
            new DataView(patched.buffer).setUint32(8, (srcFlags & ~16) >>> 0, false);
            changes[key] = patchRandom(patched);
            return;
          }
          if (srcOn && !userCurve) {
            // Pressure stays on without a custom curve edit: only update minimum (and random size).
            const patched = new Uint8Array(native);
            new DataView(patched.buffer).setUint32(12, next.getUint32(12, false), false);
            changes[key] = patchRandom(patched);
            return;
          }
          // Enabling pressure or applying an explicit new curve: only v145 (48B header)
          // supports safe in-place curve replacement while preserving other controls.
          const headLen = src.getUint32(0, false);
          if (headLen !== 48 || native.length < 48) {
            throw new Error('旧版 CSP Effector（头长 ' + headLen + 'B）无法安全原位写入压感曲线');
          }
          const oldMainLen = src.getUint32(32, false);
          if (48 + oldMainLen > native.length) {
            throw new Error('CSP Effector 曲线布局无法识别，不能安全原位改写');
          }
          const newCurveBytes = changed.subarray(48);
          const tail = native.subarray(48 + oldMainLen);
          const patched = new Uint8Array(48 + newCurveBytes.length + tail.length);
          patched.set(native.subarray(0, 48), 0);
          const pdv = new DataView(patched.buffer);
          pdv.setUint32(8, (srcFlags | 16) >>> 0, false);
          pdv.setUint32(12, next.getUint32(12, false), false);
          pdv.setUint32(32, newCurveBytes.length, false);
          patched.set(newCurveBytes, 48);
          if (tail.length) patched.set(tail, 48 + newCurveBytes.length);
          changes[key] = patchRandom(patched);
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
        mainLost: !!((brush.cspRibbon || brush.bruRibbon) && (spray || !tip || !(tip.rgba || tip.data))),
        subLost: !!(brush.cspDualRibbon && brush.dualOn)
      };
    }

    // Use the same effective settings as the rebuilt file. Avoid material
    // encoding in the per-field report, even for very large pattern images.
    function procreateSutStatus(source, key, opts) {
      if (!['textureDepth','spacingPct','scatterPct','scatterCount','taperOn',
          'taperStartLength','taperEndLength','sizePx'].includes(key)) return;
      const b = withExportSettings(source, opts);
      const material = b.hasTexture && opts.noTextureBake !== true && (b._patternPixels || b._grainRgba);
      if (key === 'textureDepth') {
        if (b.hasTexture && opts.noTextureBake === true) return '未写出（已关闭纸纹）';
        if (material && rollingPaperScale(b) !== undefined)
          return '近似（原滚动纹理跟随笔径，纸纹周期按导出笔径固定）';
        if (material && perDabGrain(b)) return '近似（图章纸纹改为逐印应用，落印相位可能有差异）';
        if (material && fixedContrastPaper(b)) return fixedPaperScale(b, material) !== undefined
          ? '近似（固定纸纹按图案宽度换算，混合改为颜色加深，实际深浅待核对）'
          : '近似（固定纸纹混合改为颜色加深，实际深浅待核对）';
        if (material && fixedPaperScale(b, material) !== undefined)
          return '近似（固定纸纹已写入独立素材，按图案宽度和画布参考周期换算比例）';
        return;
      }
      const p = rebuiltSutParams(b, opts, {}, !!material);
      if (p.BrushUseSpray && p.BrushSprayDensity === 1 && ['sizePx','spacingPct','scatterPct','scatterCount'].includes(key))
        return '近似（单粒圆形喷涂保留粒径和点距，横向散布也会产生纵向偏移）';
      if (b.scatterOn && b.scatterCount > 1 && !p.BrushUseSpray && !b.cspRibbon &&
          (key === 'spacingPct' || key === 'scatterCount'))
        return opts.spacingOverride > 0 ? '近似（同点重复盖印改用指定点距，次数抖动未写入）'
          : '近似（同点重复盖印按平均次数缩短点距，单击与次数抖动有差异）';
      if (key === 'spacingPct' && !b.spacingPct && p.BrushInterval === 4)
        return '近似（自动间距转为 4% 连续点距）';
      if (key.startsWith('taper') && p.BrushInOutTarget && p.BrushInOutType === 1)
        return '近似（按起收笔长度百分比改变笔径，透明度锥度未单独写入）';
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
          rotationScatter(b) > 0) return 'other';
      return 'line';
    }

    // Keep pressureMode intact because explicit mode changes request a
    // native rebuild. Only the pressure value defers to a supplied boolean.
    function pressureAllowed(opts) {
      return opts.pressure !== false && (opts.pressure !== undefined || opts.pressureMode !== 'off');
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
      // ABR uses a separate coverage switch. Only project it when the
      // companion PAT pixels and a recognized texture mode are both present.
      if (brush.source === 'abr' && brush.hasTexture && textureWritable && brush._patternPixels?.data &&
          !brush._cspNativeTexture) {
        const mode = ir.abrTextureToCsp(brush.textureBlendMode);
        if (mode !== undefined) {
          params.TextureCompositeMode = mode;
          if (typeof brush.abrTextureCoverage === 'boolean') params.TextureForPlot = +brush.abrTextureCoverage;
        }
      }
      // Photoshop Transfer has its own minimum flow, independent of Opacity.
      if (brush.source === 'abr' && brush.dynamicsControlFlow === 2 && brush.pressureFlow !== false &&
          pressureAllowed(opts)) {
        const floor = brush.abrMinFlowRatio === undefined ? 0 : brush.abrMinFlowRatio;
        if (Number.isFinite(floor) && floor >= 0 && floor <= 1)
          params.BrushFlowEffector = sutEffectorBlob(true, floor, null, 'Flow');
      }
      if (brush.source === 'procreate') {
        // Use the same continuous grain cadence as the ABR export for
        // native Auto. A positive manual value, even a tiny one, takes priority.
        if (!brush._bruExtra && !brush.dualOn && !brush.cspRibbon && brush.hasTexture &&
            textureWritable && brush._params?.plotSpacing === 0 && brush.spacingPct === 0 &&
            brush._rawNormalized?.spacingPct === 0 && !(opts.spacingOverride > 0))
          params.BrushInterval = 4;
        coincidentDabs(params, brush, opts);
        if (!brush.dualOn && !params.BrushUseSpray && !brush.cspRibbon) {
          if (brush.sizeJitterPct > 0) setRandomAmount(params.BrushSizeEffector, brush.sizeJitterPct);
          diameterTaper(params, brush);
          procreateSingleSpray(params, brush);
        }
        // A flow-only Pencil brush can have both size and opacity pressure off.
        // Approximate its positive response with a linear, independent Flow sensor.
        const amount = brush._params?.dynamicsPressureOpacityTransfer;
        if (pressureAllowed(opts) && brush.pressureFlow !== false &&
            Number.isFinite(amount) && amount > 0 && amount <= 1) {
          params.BrushFlowEffector = sutEffectorBlob(true, 1 - amount, null, 'Flow');
        }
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
          if (perDabGrain(brush)) params.TextureForPlot = 1;
          if (fixedContrastPaper(brush)) {
            params.TextureCompositeMode = ir.abrTextureToCsp(ir.procreateGrainName(brush.grainBlendMode));
            params.TextureForPlot = 0;
          }
          const percent = value => Math.round(Math.max(-100, Math.min(100, value)));
          if (Number.isFinite(brush.textureBrightness)) params.TextureBrightness = percent(brush.textureBrightness);
          if (Number.isFinite(brush.textureContrast)) params.TextureContrast = percent(brush.textureContrast);
        }
      }
      // 通用流量压感映射（覆盖画世界 f47+f51、天生会画 pencilPressureFlow、Krita FlowSensor 等非 ABR/Procreate 源）
      if (!params.BrushFlowEffector && brush.source !== 'abr' && brush.source !== 'procreate' &&
          brush.pressureFlow === true && pressureAllowed(opts)) {
        const floor = Number.isFinite(brush.minFlowRatio)
          ? Math.max(0, Math.min(1, brush.source === 'bru' && brush.flowPct > 0 ? brush.minFlowRatio / brush.flowPct : brush.minFlowRatio))
          : 0;
        params.BrushFlowEffector = sutEffectorBlob(true, floor, null, 'Flow');
      }
      if (brush.hasTexture && textureWritable && !brush._cspNativeTexture &&
          brush.source !== 'csp' && brush.source !== 'mtd') {
        if (brush.source !== 'abr' && params.TextureCompositeMode === undefined) {
          const mappedTexMode = ir.textureModeToCsp(brush);
          if (mappedTexMode !== undefined) params.TextureCompositeMode = mappedTexMode;
        }
        if (brush.source !== 'abr' && brush.source !== 'procreate' && params.TextureForPlot === undefined) {
          if (brush.bruTexturePerTip === true || brush.textureCanvasSpace === false) params.TextureForPlot = 1;
          else if (brush.textureCanvasSpace === true || brush.bruTexturePerTip === false) params.TextureForPlot = 0;
        }
        if (brush.source !== 'procreate') {
          if (Number.isFinite(brush.textureBrightness)) {
            const bVal = brush.source === 'bru' && brush.textureBrightness === 51 ? 0 : brush.textureBrightness;
            if (bVal !== 0) params.TextureBrightness = Math.round(Math.max(-100, Math.min(100, bVal)));
          }
          if (Number.isFinite(brush.textureContrast)) {
            // Only a missing BRU f33 uses +100 as a placeholder. An explicit +100 is a real setting.
            const fields = brush.source === 'bru' && brush.textureContrast === 100 && brush._rawState?.textureContrast === 100
              ? brush._bruExportFieldSet || bruFieldNumberSet(brush._rawMeta) : undefined;
            if ((!fields || fields.includes(33)) && brush.textureContrast !== 0)
              params.TextureContrast = Math.round(Math.max(-100, Math.min(100, brush.textureContrast)));
          }
        }
      }
      // 画世界（0..8 滑块）与爱笔思画（0..1 比例）的归一化锥度按 CSP 百分比直径锥度写入，
      // 避免落入 BrushInLength 被当成不足 1px 的像素长度（GoPaint 维持原 BrushInLength 回归口径）。
      if (['bru', 'ibispaint'].includes(brush.source) && brush.taperOn &&
          !brush.dualOn && !params.BrushUseSpray && !brush.cspRibbon && !brush.bruRibbon) {
        const normEnd = v => {
          if (!Number.isFinite(v) || v <= 0) return 0;
          const n = brush.source === 'bru' ? v / 8 : v;
          return Math.max(0, Math.min(1, n));
        };
        const start = normEnd(brush.taperStartLength);
        const end = normEnd(brush.taperEndLength);
        const amount = Number.isFinite(brush.taperSize) && brush.taperSize > 0 ? Math.max(0, Math.min(1, brush.taperSize)) : 0;
        if (amount > 0 && (start > 0 || end > 0)) {
          diameterTaper(params, Object.assign({}, brush, {
            taperStartLength: start,
            taperEndLength: end,
            taperSize: amount
          }));
        }
      }
      // Native v143/145 Flow records have 2–6 points. Put an absolute
      // Krita response into the graph with no additional lower bound.
      if (pressureAllowed(opts) && ['krita','gopaint','bru','gdyn'].includes(brush.source)) {
        const response = ir.flowResponse(brush);
        if (response && response.points.length <= 6) {
          params.BrushFlowEffector = brush.source !== 'krita'
            ? sutEffectorBlob(true, 1-response.gain, null, 'Flow')
            : sutEffectorBlob(true, 0, response.points, 'Flow');
        }
      }
      // 主笔可写图案且未开喷涂时保留有效飘带（含画世界 3.5.0 丝带 f156）。重建副笔只有内置圆头。
      if ((brush.cspRibbon || brush.bruRibbon) && !loss.mainLost) {
        params.BrushRibbon = 1;
        params.BrushUseSpray = 0;
      }
      if (!brush._rawSutGroup && brush.source !== 'csp' && brush.source !== 'mtd' &&
          brush.smudgeOn === true && Number.isFinite(brush.smudgeAmount) &&
          brush.smudgeAmount > 0.001 && brush.smudgeAmount <= 1) {
        params.BrushUseWaterColor = 1;
        params.BrushMixColor = Math.max(0, Math.min(100, Math.round((1 - brush.smudgeAmount) * 100)));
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
        if (pressureAllowed(opts)) Object.assign(params, ink.effectors);
      }
      // Keep these independent native settings when rebuilding the same format.
      // Otherwise the G-pen template introduces stabilization and a tail after pen-up.
      const correction = stroke.correction;
      if (correction) for (const key of ['FlickerReduction', 'FlickerReductionBySpeed',
        'FlickerReductionBySpeedType', 'Stickness']) {
        if (correction[key] !== undefined) params[key] = correction[key];
      }
      // 只复制未编辑的主笔控制值；下面的纯数字固定间距块是限定版本的原生例外。
      if (!stroke.linkedSpray && stroke.spacingPct === brush.spacingPct && !(opts.spacingOverride > 0)) {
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
        if (params.BrushRotationEffector === undefined) params.BrushRotationEffector = stroke.rotationEffector;
        if (params.BrushRotationRandomScale === undefined && Number.isFinite(stroke.rotationRandomScale) &&
            stroke.rotationRandomScale >= 0 && stroke.rotationRandomScale <= 100)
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
      const failedPatchGroups = new Set();
      let rebuiltCount = 0;
      let materialTipCount = 0, writtenTextureCount = 0, missingTextureCount = 0;
      let abrPaperCount = 0, rollCount = 0;
      let kritaFlowCount = 0, lostKritaFlow = 0, goFlowCount = 0, bruFlowCount = 0;
      let procreateFlowCount = 0, abrFlowCount = 0, positionCount = 0, repeatCount = 0, paperCount = 0, perDabCount = 0, burnCount = 0, mixCount = 0;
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
          const transfer = ir.bruLinkedTransfer(rawBrush, opts, util.brushFingerprint);
          const brush = withExportSettings(rawBrush, opts);
          if (transfer?.flowOnly && brush) brush.pressureOpacity = false;
          if (!brush) continue;
          // 原生 SUT 被改过：先在原文件上原位改参数，保住笔尖/纹理/动态；
          // 只在结构不支持（旧版本列缺失、强制重建、切换压感）时才退回模板重建。
          // CSP 没有「固定翻转」字段：源带 flipX/flipY 时必须重建（把镜像烘进素材像素），
          // 原位改写会保留原来的笔尖像素，翻转等于没写。
          const hasFlip = !!(brush.flipX || brush.flipY);
          const nat = sutPatchGroup(rawBrush, srcList, opts);
          if (nat && preserved.has(nat.group)) continue;
          if (nat && !failedPatchGroups.has(nat.group)) {
            try {
              const patchBase = sanitizeName(nat.group.count > 1 ? (nat.group.name || brush.name) : (brush.name || 'brush'), 0) || 'brush';
              bytes = patchNativeSut(nat, opts, patchBase, droppedCols);
              name = nextName(patchBase);
              preserved.add(nat.group);
              files.push({ name: name + '.sut', data: bytes });
              if (bytes !== nat.group.bytes) patchedCount++;
              continue;
            } catch (e) {
              failedPatchGroups.add(nat.group);
              patchFails.push((rawBrush && rawBrush.name || '未命名') + '：' + e.message);
            }
          }
          const rebuiltBase = sanitizeName(brush.name || 'brush', 0) || 'brush';
          const tipBrush = brush.source !== 'csp' && brush.source !== 'mtd' && opts.fidelity !== false
            ? expandTinySquareTip(brush, opts) : brush;
          let tip = tipToRGBA(tipBrush, { resolveOpaqueBru: true });
          let sutBrush = brush;
          if (!tip && isProceduralShapedTip(brush)) {
            // CSP 默认无笔尖图时按圆形渲染，无图方形笔/Krita 星形笔需合成形状素材写入。
            const spiked = isKritaSpikedTip(brush);
            tip = synthTip(Object.assign({}, brush, { angle: 0, roundness: spiked ? brush.roundness : 100 }), 256, opts);
            if (spiked) sutBrush = Object.assign({}, brush, { roundness: 100 });
          }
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
          const loss = sutRibbonLoss(sutBrush, srcList, opts, true);
          const params = rebuiltSutParams(sutBrush, opts, loss, !!texture);
          if (transfer?.gain > 0 && params.UseDualBrush === 1 && pressureAllowed(opts))
            params.BrushFlowEffector = sutEffectorBlob(true, 1-transfer.gain, null, 'Flow');
          if (opts.noTextureBake === true) { params.TextureImage = null; params.DualTextureImage = null; }
          if (nativeTexture && texture) {
            Object.assign(params, nativeTexture.params, nativePaperTone(brush));
            if (brush._rawSutGroup && nativeTexture.densityEffector &&
                pressureAllowed(opts))
              params.TextureDensityEffector = nativeTexture.densityEffector;
          }
          const mainDirection = procreateSutTipDirection(brush);
          const foreignAngle = brush.source !== 'procreate' && !['csp','mtd'].includes(brush.source)
            ? angleControlAliases(brush) : null;
          const foreignFollows = !!(foreignAngle && (
            (brush.source === 'abr' && foreignAngle.dynamicsControlAngle === 6 &&
              foreignAngle.bruRotationMode !== 0 && foreignAngle.angleFollowStroke !== false) ||
            (brush.source === 'bru' && foreignAngle.bruRotationMode === 1 && !brush._bruModernRotationOff &&
              foreignAngle.dynamicsControlAngle !== 0 && foreignAngle.angleFollowStroke !== false) ||
            (brush.source === 'krita' && foreignAngle.dynamicsControlAngle === 6 &&
              foreignAngle.bruRotationMode !== 0 && foreignAngle.angleFollowStroke !== false) ||
            (brush.source === 'gopaint' && (foreignAngle.bruRotationMode === 1 || foreignAngle.dynamicsControlAngle === 6) &&
              foreignAngle.bruRotationMode !== 0 && foreignAngle.dynamicsControlAngle !== 0 && foreignAngle.angleFollowStroke !== false) ||
            (brush.source === 'ibispaint' && foreignAngle.angleFollowStroke === true &&
              foreignAngle.bruRotationMode !== 0 && foreignAngle.dynamicsControlAngle !== 0) ||
            ((brush.source === 'sai2' || brush.source === 'image') &&
              (foreignAngle.bruRotationMode === 1 || foreignAngle.dynamicsControlAngle === 6 || foreignAngle.angleFollowStroke === true) &&
              foreignAngle.bruRotationMode !== 0 && foreignAngle.dynamicsControlAngle !== 0 && foreignAngle.angleFollowStroke !== false)
          ));
          const canWriteDirection = (mainDirection === 'line' || (foreignFollows && rotationScatter(brush) === 0)) &&
            !!tip && brush.tipSource !== 'grain' &&
            !hasFlip && !brush.flipXJitter && !brush.flipYJitter && !brush.cspRibbon && !params.BrushUseSpray;
          // CSP 5.1.5 native A/B: Angle dynamics None → Direction of line changed only
          // the active main BrushRotationEffector (3 → 67). Static angle, dual
          // sub-tip fields and material pixels were unchanged. Don't copy 67 to the sub.
          if (canWriteDirection) params.BrushRotationEffector = 67;
          const fullRandomSpin = rotationScatter(brush) >= 179.5;
          const allowCrossRandom = brush.source === 'procreate'
            ? (!mainDirection || fullRandomSpin) && !brush._params?.shapeAzimuth && !brush._params?.shapeRoll
            : !['csp','mtd'].includes(brush.source) && (!foreignFollows || fullRandomSpin);
          if (allowCrossRandom && tip && brush.tipSource !== 'grain' &&
              !brush.dualOn && !brush.cspRibbon && !params.BrushUseSpray &&
              (rotationScatter(brush) > 0 || brush.flipXJitter || brush.flipYJitter)) randomStamp(params, brush);
          if (tip || texture) {
            const paper = fixedPaperScale(brush, texture);
            const roll = texture ? rollingPaperScale(brush) : undefined;
            bytes = cspMaterial.build({name:rebuiltBase,params:params,managerParams:sutManagerParams(brush),
              tip:tip ? {w:tip.w,h:tip.h,mask:abr.maskFromRGBA(tip.rgba)} : null,
              texture:texture ? {w:texture.w,h:texture.h,mask:texture.gray} : null,
              textureInverted:!!(nativeTexture && brush.textureInverted),
              textureDensity:Math.round(Math.max(0,Math.min(1,brush.textureDepth===undefined?1:brush.textureDepth))*100),
              textureScale:Math.max(1,Math.min(2000,(paper ?? roll ?? brush.textureScale ?? 1)*100))});
            if (paper !== undefined) paperCount++;
            if (roll !== undefined) rollCount++;
            if (texture && perDabGrain(brush)) perDabCount++;
            if (texture && fixedContrastPaper(brush)) {
              if (brush.grainBlendMode === 20) mixCount++;
              else burnCount++;
            }
            if (texture && brush.source === 'abr' && params.TextureCompositeMode > 0) abrPaperCount++;
            if(tip)materialTipCount++;
            if(texture)writtenTextureCount++;
          } else {
            bytes = sutWrite.buildSut(tpl, [{params:params,nodeName:rebuiltBase,managerParams:sutManagerParams(brush)}]);
          }
          name = nextName(rebuiltBase);
          if (brush.source === 'procreate' && sutBrush.scatterOn && sutBrush.scatterCount > 1 &&
              !sutBrush.cspRibbon && params.BrushUseSpray === 0) repeatCount++;
          if (brush.source === 'procreate' && params.BrushUseSpray && params.BrushSprayDensity === 1) positionCount++;
          if (brush.source === 'procreate' && params.BrushFlowEffector) procreateFlowCount++;
          if (brush.source === 'abr' && params.BrushFlowEffector) abrFlowCount++;
          if (brush.source === 'gopaint' && params.BrushFlowEffector) goFlowCount++;
          if (brush.source === 'bru' && params.BrushFlowEffector) bruFlowCount++;
          if (brush.source === 'krita' && brush.pressureFlow && pressureAllowed(opts)) {
            if (params.BrushFlowEffector) kritaFlowCount++;
            else lostKritaFlow++;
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
      if (perDabCount) warnings.push(perDabCount +
        ' 支 Procreate 图章纹理改为 CSP 逐印应用，逐点叠色和纹理相位可能有差异。');
      if (rollCount) warnings.push(rollCount +
        ' 支 Procreate 滚动纹理原本跟随笔径，CSP 纸纹周期已按导出笔径固定，调节笔径后需另调比例。');
      if (abrPaperCount) warnings.push(abrPaperCount +
        ' 支 Photoshop 纹理混合已按同名模式写入 CSP，逐印叠色、深度动态和明暗仍需核对。');
      if (mixCount) warnings.push(mixCount +
        ' 支 Procreate 固定纸纹的混合方式近似为 CSP 实色混合，纸纹深浅和叠色待核对。');
      if (burnCount) warnings.push(burnCount +
        ' 支 Procreate 固定纸纹的混合方式近似为 CSP 颜色加深，纸纹深浅和叠色待核对。');
      if (paperCount) warnings.push(paperCount +
        ' 支 Procreate 固定纸纹已按素材宽度换算为 CSP 相对比例。原始方形纸纹采用 iPad 实绘周期，其他材质沿用兼容估计，实际显示请在 CSP 核对。');
      if (repeatCount) warnings.push(repeatCount + (opts.spacingOverride > 0
        ? ' 支 Procreate 同点重复盖印改用指定点距，单击次数及次数抖动无法保留。'
        : ' 支 Procreate 同点重复盖印按平均次数近似为较短的点距，单击、次数抖动和低压时的重叠有差异。'));
      if (positionCount) warnings.push(positionCount +
        ' 支 Procreate 单粒笔刷保留粒径和点距，横向偏移近似为 CSP 圆形喷涂，前后方向也会有少量偏移。');
      if (kritaFlowCount) warnings.push(kritaFlowCount +
        ' 支 Krita 主笔的独立流量压感已按控制点近似写入。请在 CSP 核对曲线和出墨。');
      if (lostKritaFlow) warnings.push(lostKritaFlow +
        ' 支 Krita 主笔带有不兼容的流量曲线或混合控制，未单独映射流量压感。');
      if (bruFlowCount) warnings.push(bruFlowCount +
        ' 支画世界主笔只有流量受压力控制，按流量下限和压力影响近似写入。');
      if (goFlowCount) warnings.push(goFlowCount +
        ' 支天生会画主笔按原流量压力幅度近似写入，实际叠色请在 CSP 核对。');
      if (procreateFlowCount) warnings.push(procreateFlowCount +
        ' 支 Procreate 主笔已用独立的线性流量压感近似原笔。请在 CSP 中对照轻笔和重笔的出墨量。');
      if (abrFlowCount) warnings.push(abrFlowCount +
        ' 支 Photoshop 主笔已按源最小流量近似写入独立的线性流量压感。请在 CSP 中核对叠色。');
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
          '· 部分压感和角度动态已按源笔刷设置映射，导入后需核对轻重笔和转向效果',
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

    return {
      makeUdongmanPack,
      sutPatchGroup,
      sutRibbonLoss,
      procreateSutStatus,
      makeUdongmanSutPack,
      makeUdongmanMtdPack
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportCsp: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
