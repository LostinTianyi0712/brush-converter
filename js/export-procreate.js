/* BrushConv Procreate 单支、笔刷集与资料库导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, ir, zip, plist, bplist, procreate, krita, convertReportMod,
      bruFieldNumberSet, bruSubFieldNumberSet, attachBruFieldSets, pbScan,
      dualBridgeState, libraryBridgeState, eligibleNativeArchive, matchesProcreateMaximum,
      allowNativeProcreateRestore, unchangedProcreateGrain, archiveLayerPrefix,
      PC_GRAIN_CHUNK, PC_MARK_CHUNK, PC_ARCHIVE_CHUNK, PC_MARK_MAX, PC_PREVIEW_MAX,
      PC_GRAIN_ASSET_MAX, PC_DUAL_MAX, PC_PLOT_INDEX, procreateLibraryGrain, buildMarkChunk,
      restoreRenderSettings, restoreNativeLayerSettings, editedBruCanvas, validNativePreview,
      changedPressureHSV, promotedSubPaper, independentGrainEdit, prepareBruForCrossFormat,
      stampTipSignature, samePlotControls, procreateModeFromBru, bruCanvasMode, builtinTipKey,
      tipToRGBA, isKritaSpikedTip, synthTip, textureGray, usesBruDabTexture, projectedScatterPct,
      withExportSettings, abrTransferWarnings, kritaFlowWarnings, bruPcPressureWarnings,
      toolArchiveMatches, sameNativeGeometry, sanitizeName, yieldTick, packDisplayName, brushGroupPath
    } = deps;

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
      const spiked = isKritaSpikedTip(brush);
      const shape = Object.assign({}, brush, { angle: 0, roundness: spiked ? brush.roundness : 100 });
      const outBase = spiked ? Object.assign({}, brush, { roundness: 100 }) : brush;
      if (!usesBruDabTexture(brush, opts)) {
        return Object.assign({}, outBase, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
      }
      const texture = textureGray(brush);
      if (!texture) return Object.assign({}, outBase, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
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

    return {
      makeProcreateBrush, makeProcreateBrushset, makeProcreateBrushsetAsync, makeProcreateLibraryAsync,
      brushsetFgBgDyn, scalesPair, verifiedScaleLayer
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportProcreate: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
