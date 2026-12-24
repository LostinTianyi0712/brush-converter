/* BrushConv 华为天生会画（GoPaint .gobrush / .gobrushes）导出管线 (browser + node)
 * Extracted from core/convert.js (Round 774) — 保持与原实现逐字节语义一致。
 */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, zip, gobrush, gobrushWrite,
      rawBrushUnchanged, angleControlAliases, sanitizeName,
      expandTinySquareTip, textureGray, makeAbrPack, withTipRGBA,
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
          if (dualOutcome.reason === 'empty') b2 = main;
        }
      } else b2 = withTipRGBA(tipSource, tipOpts, tipFlags);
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
