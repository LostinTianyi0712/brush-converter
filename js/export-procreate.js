/* BrushConv Procreate 单支、笔刷集与资料库导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      util, ir, zip, plist, bplist, procreate, krita, hsjModel, convertReportMod, canvasPaperScale,
      bruFieldNumberSet, bruSubFieldNumberSet, attachBruFieldSets, pbScan,
      dualBridgeState, libraryBridgeState, eligibleNativeArchive, matchesProcreateMaximum,
      allowNativeProcreateRestore, unchangedProcreateGrain, archiveLayerPrefix,
      PC_GRAIN_CHUNK, PC_MARK_CHUNK, PC_ARCHIVE_CHUNK, PC_MARK_MAX, PC_PREVIEW_MAX,
      PC_GRAIN_ASSET_MAX, PC_DUAL_MAX, PC_PLOT_INDEX, procreateLibraryGrain, buildMarkChunk,
      restoreRenderSettings, restoreNativeLayerSettings, editedBruCanvas, validNativePreview,
      changedPressureHSV, promotedSubPaper, independentGrainEdit, prepareBruForCrossFormat,
      stampTipSignature, samePlotControls, procreateModeFromBru, bruCanvasMode, builtinTipKey,
      tipToRGBA, isKritaSpikedTip, synthTip, textureGray, bruDabMask, usesBruDabTexture, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnProfiles, bruBurnFleckPaper, bruBurnFleckProfiles, projectedScatterPct,
      withExportSettings, abrTransferWarnings, kritaFlowWarnings, cspPcFlowWarnings, bruPcPressureWarnings,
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

    // Assume original tile percentages only for raw Adobe patterns and
    // BRU f24 applied to an independent canvas layer (r366). A moving mask
    // or a carried Procreate grain has different units.
    function fixedCanvasPattern(brush, opts, secondary, source) {
      const scale = brush.textureScale;
      if (typeof canvasPaperScale !== 'function' || !brush.hasTexture || !(brush.textureDepth > 0) || opts.noTextureBake ||
          brush._carriedProcreateGrain || !(scale >= .01 && scale <= 4)) return brush;
      if (brush.source === 'gopaint' && brush.textureCanvasSpace === true &&
          brush.gopaintProps?.grainMode === 1 && brush.gopaintProps.grainUsingPaperScale === 0) {
        // The fixed GoPaint tile spans slider² pixels. Its decoded scale
        // is already divided by width. Keep the original image and adjust
        // only the physical scale for Procreate's diagonal convention.
        const image = brush._grainRgba || brush.grain;
        if (!image || !(image.w > 0 && image.w === image.h) ||
            image.rgba?.length !== image.w * image.h * 4 || opts.grainMode === 'tip') return brush;
        const side = Math.min(2048, image.w);
        // Parsed scales are rounded to four decimal places. Invert the
        // original integer slider only when it still describes this tile.
        // Edited scales and replacement textures keep their own values.
        const s = brush.gopaintGrainScale;
        const native = Number.isInteger(s) && s > 0 && s === brush.gopaintProps.grainScale &&
          scale === brush.gopaintPropBase?.textureScale &&
          scale === Math.round(s*s*10000/image.w)/10000;
        const period = native ? s*s : scale*image.w;
        return {...brush, textureScale:Math.min(4, period * Math.SQRT2 / side)};
      }
      let p;
      if (brush.source === 'abr') {
        p = brush._patternPixels;
        if (brush.abrTextureCoverage !== false || brush._grainRgba || brush.grain?.rgba ||
            !p || !(p.w > 0 && p.h > 0) || p.data?.length !== p.w * p.h * (p.mode === 3 ? 3 : 1)) return brush;
      } else if (brush.source === 'bru') {
        // BRU f99=1 samples the original image at f24 document pixels
        // per texel. Invert Procreate's diagonal convention for full-depth
        // neutral Multiply paper only. Leave edited tiles and washes alone.
        const raw = brush._rawState, image = brush._grainRgba;
        if (!secondary && opts.referenceFrame !== 'legacy' && opts.fidelity !== false &&
            !opts.forceRebuild && opts.grainMode !== 'tip' && opts.textureScale === undefined &&
            raw?._bruFixedPaperPixels && brush.textureCanvasSpace && brush.textureDepth === 1 &&
            !brush.textureInverted && !brush.textureOffsetJitter && !brush.grainDepthJitter &&
            brush.textureBrightness === ir.NEUTRAL.brightness && brush.textureContrast === ir.NEUTRAL.contrast &&
            !brush.dualOn && !brush.dualSubBrush && !brush.bruDualRefUuid && !brush.scatterOn &&
            !brush.textureRotation && !brush._patternPixels && !brush._pcScalar && !brush._nativeArchiveBackup &&
            !brush._procreateGrainChunk && !brush._procreateDualBridge && !brush._rawArchive &&
            image?.w >= 64 && image.w === image.h && image.w <= 2048 && scale * Math.SQRT2 <= 4 &&
            ['texAssetId','textureScale','textureInverted','textureBrightness','textureContrast',
              'textureOffsetJitter','bruTextureBlendMode','bruTexturePerTip'].every(k => raw[k] === brush[k]) &&
            brush._rawBruTexture?.length && util.md5(brush._rawBruTexture) === brush.texAssetId?.toLowerCase() &&
            raw._bruFixedPaperPixels === util.brushFingerprint({paper:image}))
          return {...brush, textureScale:scale * Math.SQRT2};
        // Invert the 900 px canvas reference for scattered high-resolution
        // multiply patterns. Keep the separately calibrated dense washes,
        // builtin textures, native backups and user edits on their own paths.
        p = brush._grainRgba;
        const spacing = opts.spacingOverride || brush.spacingPct;
        if (!hsjModel || !(scale >= hsjModel.GRAIN_LAYER_MIN_SCALE) ||
            !(spacing > 0 && spacing <= hsjModel.GRAIN_LAYER_MAX_SPACING) ||
            secondary || !brush._rawBruTexture?.length || !p || p.w !== p.h || p.w < 1024 ||
            brush._rawState?.textureScale !== scale || brush._rawState.texAssetId !== brush.texAssetId ||
            !brush.textureCanvasSpace || brush.textureOffsetJitter ||
            brush.bruTexturePerTip !== false || brush.bruTextureBlendMode !== 0 ||
            !brush.scatterOn || !(brush.scatterPct > 0) || !(brush.sizePx >= 40) ||
            brush.wetEdgesOn || brush.smudgeOn || brush.dualOn || brush.dualSubBrush || brush.bruDualRefUuid ||
            brush._pcScalar || brush._nativeArchiveBackup || brush._procreateGrainChunk ||
            brush._procreateDualBridge || brush._rawArchive || brush.textureRotation) return brush;
      } else return brush;
      // Grain.png is square. Only change the scale when the D15/D16 pitch
      // (period * scale / sqrt(2)) approaches BOTH original axes.
      const side = Math.max(p.w, p.h);
      if (side < 64 || side > 2048) return brush;
      const imported = brush.source === 'abr' ? procreate.originalAbrPaperScale(brush, p, opts) : undefined;
      const adjusted = imported ?? (scale / canvasPaperScale(side, 1));
      if (!(adjusted >= .05 && adjusted <= 4)) return brush;
      // Direct imports of this verified pair apply the fixed diagonal
      // factor to the full native tile, including a rectangular pattern.
      if (imported && !secondary && abrFixedPair(source, brush, opts))
        return {...brush, textureScale:adjusted, _abrPairTransfer:true,
          dualBrush:{...brush.dualBrush, _abrPairTransfer:true}};
      const current = side * scale / Math.SQRT2;
      const next = side * adjusted / Math.SQRT2;
      const closer = length => Math.abs(next - length * scale) < Math.abs(current - length * scale);
      if (!closer(p.w) || !closer(p.h)) return brush;
      const out = {...brush, textureScale:adjusted};
      if (imported && brush.textureBlendMode === 'Mltp') out._abrFixedPaperScale = scale;
      return out;
    }

    // Matching only the secondary or only the primary rendered roughly
    // half the ink of an iPad direct import for a sampled burn pair.
    // Restrict transfer matching to known controls on unedited samples.
    function originalAbrPair(b, brush, opts) {
      const child = b?.dualBrush, baseline = b?._rawNormalized;
      if (!brush._abrPcDualFlip || !baseline || !b._rawSample?.length ||
          !b._rawDualObjc?.length || !child?._abrNativeSampledDiameter ||
          b.source !== 'abr' || b.dualSubBrush || !b.dualOn || b.wetEdgesOn ||
          !b.pressureOpacity || b.dynamicsControlOpacity !== 2 || b.dynamicsControlFlow !== 2 ||
          opts.spacingOverride > 0 || opts.grainMode === 'tip' || opts.noTextureBake || opts.noDualBake ||
          b._rawArchive || b._pcScalarRestore || b._nativeArchiveRestore) return false;
      for (const key of ['renderingMaxTransfer','renderingModulatedTransfer','renderingRecursiveMixing'])
        if (b[key] !== undefined || child[key] !== undefined) return false;
      if (['dualOn','dualSizeRatio','buildUp','pressureOpacity','dynamicsControlOpacity','dynamicsControlFlow',
           'spacingPct','angle','sizePx','angleJitterDeg','scatterOn','opacity','flowPct','textureDepth','textureScale',
           'textureBlendMode','abrTextureCoverage','scatterBothAxes','scatterPct','scatterCount','roundness',
           'sizeJitterPct','dynamicsControlAngle'].some(k => b[k] !== baseline[k])) return false;
      return b._rawDualState === util.brushFingerprint({dualBrush:child, dualOn:b.dualOn, dualBlendMode:b.dualBlendMode}) &&
        b._rawDualTipState === util.brushFingerprint({tip:b.dualTip}) &&
        b._rawTipState === util.brushFingerprint({tip:b.tip});
    }

    // The iPad's direct 16-bit PAT import has incorrect pixels. The
    // transfer controls were tested separately with a corrected tile.
    // Compare nominal diameters; pixel dimensions only describe sampling.
    function denseHighDepthPair(b, opts) {
      const tip = b.dualTip;
      if (b._patternDepth !== 16 || tip?.bpp !== 2 || !tip.data ||
          opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild ||
          opts.pressure !== undefined || opts.textureScale !== undefined ||
          opts.scatter !== undefined || opts.scatterScale !== undefined ||
          (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
          b.angle || b.roundness !== 100 || b.roundnessJitterPct || b.sizeJitterPct ||
          b.dynamicsControlAngle || b.dynamicsControlRoundness || b.dynamicsControlScatter ||
          b._rawBrushState !== util.brushFingerprint({...b, name:b._rawNormalized.name}, new WeakMap())) return false;
      return ir.denseAbrSecondary(b, util.tipGray8(tip));
    }

    function abrFixedPair(b, brush, opts) {
      const child = b?.dualBrush;
      return child?.blend === 'CBrn' && ['LBrn','linearBurn'].includes(b.textureBlendMode) &&
        b.abrTextureCoverage === false && b.hasTexture && b.buildUp && !b.scatterOn &&
        b.angleJitterDeg >= 90 && b.spacingPct > 0 && b.spacingPct <= 10 &&
        child.spacing > 0 && child.spacing <= b.spacingPct && child.useScatter && child.bothAxes &&
        child.scatterPct >= 100 && child.count > 1 && originalAbrPair(b, brush, opts) &&
        ((b._patternDepth === 8 && b.dualTip?.w < b.tip?.w && b.dualTip?.h < b.tip?.h) ||
          denseHighDepthPair(b, opts));
    }

    function isDirectionalSpray(b, brush, opts) {
      const child = b?.dualBrush;
      // A directional Hard Mix spray at 133% has a measured native
      // half-width of 0.66 diameters on each axis. The original mask
      // still occupies only its short edge within that random range.
      if (!child || ir.DUAL_BLEND.canonicalName(child.blend) !== 'hardmix' || b.hasTexture || b.buildUp ||
          !b.scatterOn || !b.scatterBothAxes || b.scatterCount !== 1 || b.sizeJitterPct ||
          b.dynamicsControlAngle !== 6 || !(b.angleJitterDeg < 90) ||
          !(b.scatterPct >= 100 && b.scatterPct <= 1000 && b.spacingPct > 0 && b.spacingPct <= 25) ||
          !(b.tip?.h > 0 && b.tip.h <= .9 * b.tip.w && b.roundness === 100) ||
          child.count !== 1 || child.scatterPct) return false;
      // An explicit output spacing does not turn off the spray or
      // replace its transfer controls. Keep the legacy path untouched.
      const manual = opts.spacingOverride > 0 && opts.referenceFrame !== 'legacy' &&
        opts.fidelity !== false && !opts.forceRebuild;
      return originalAbrPair(b, brush, manual ? {...opts,spacingOverride:0} : opts);
    }

    function abrDirectionalSpray(b, brush, opts) {
      if (!isDirectionalSpray(b, brush, opts)) return brush;
      return {...brush, _abrPairTransfer:true, _abrDirectionalPad:true, _abrFullRange:b.scatterPct,
        scatterPct:b.scatterPct/2, dualBrush:{...brush.dualBrush, _abrPairTransfer:true, _abrDirectionalPad:true}};
    }

    // The iPad importer maps the sampled dual's explicit Flip=true to
    // both Sub01 jitter switches, independently of fixed Brsh.flipX/Y.
    // Do not infer a missing flag from names or an editable alias.
    function nativeAbrFlip(brush) {
      const info = brush.dualBrush, data = brush._rawDualObjc;
      if (brush.source !== 'abr' || !brush.dualOn || !brush.dualTip || brush.dualSubBrush ||
          !data?.length || brush._rawSubArchive || !info?._abrNativeSampledDiameter ||
          info.enabled !== true || info.flip !== true || info.flipX || info.flipY ||
          (info.flipXJitter !== undefined && info.flipYJitter !== undefined)) return brush;
      const desc = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
        ? require('./descriptor.js') : root.BC.descriptor;
      if (!desc?.readDescriptor) return brush;
      try {
        const raw = desc.readDescriptor(data);
        if (raw._span?.[1] !== data.length) return brush;
        for (const key of ['Flip','useDualBrush']) {
          const fields = raw.items.filter(it => it.key === key);
          if (fields.length !== 1 || fields[0].tag !== 'bool' || fields[0].value !== true) return brush;
        }
      } catch (_) { return brush; }
      const dualBrush = {...info};
      if (info.flipXJitter === undefined) dualBrush.flipXJitter = true;
      if (info.flipYJitter === undefined) dualBrush.flipYJitter = true;
      return {...brush, dualBrush, _abrPcDualFlip:info.flipXJitter === undefined && info.flipYJitter === undefined};
    }

    // A direction-following sampled pair uses the full PS spread and the
    // nominal (pre-projection) roundness. Direct iPad imports measured .934
    // for 133% at 100% roundness and .591 for 27% at 32%, on both axes.
    // The directional pad already converted its own spread.
    function abrPrimaryScatter(b, brush, paired, fixedSample = false) {
      const baseline = b._rawNormalized;
      if (!baseline || !b._rawSample?.length || brush._abrSampleEdited ||
          brush._abrPairTransfer || b._rawArchive || b._pcScalarRestore || b._nativeArchiveRestore ||
          (!fixedSample && b.dynamicsControlAngle !== 6) || b.angle !== 0 || b.dynamicsControlRoundness ||
          b.dynamicsControlScatter !== 0 || b.dynamicsControlCount !== 0 ||
          !b.scatterOn || !Number.isFinite(b.scatterPct) ||
          !((b.scatterPct >= 1 || (paired && b.scatterPct === 0 && b.scatterBothAxes && b.scatterCount > 1)) &&
            b.scatterPct <= 1000 && b.roundness > 0 && b.roundness <= 100) ||
          !Number.isFinite(b.roundness)) return brush;
      const amount = fixedSample
        ? procreate.abrSingleSlider(b.scatterPct,b.sizePx,b.scatterBothAxes === false)/2
        : b.scatterPct * 50 / b.roundness;
      // At exactly 50% the two scatter scales coincide. A paired brush
      // still needs its spacing and shape frame on both sides of that point.
      if ((!paired && amount === b.scatterPct) || amount > 1000 / Math.SQRT2 ||
          ['scatterOn','scatterBothAxes','scatterPct','scatterCount','countJitterPct',
           'dynamicsControlScatter','dynamicsControlCount','dynamicsControlAngle','dynamicsControlRoundness',
           'angle','roundness','angleJitterDeg','roundnessJitterPct','sizeJitterPct','sizePx','dualOn']
            .some(k => b[k] !== baseline[k] || brush[k] !== b[k]) ||
          b._rawTipState !== util.brushFingerprint({tip:b.tip}, new WeakMap())) return brush;
      return {...brush, scatterPct:amount, _abrScatterRange:b.scatterPct, _abrScatterRoundness:b.roundness};
    }

    // D01–D06: unrotated single samples use the same diameter frame for
    // portrait and landscape. The short edge sets pitch, while spread
    // uses the whole diameter. Applying aspect through roundness here
    // would shorten pitch a second time and also change the spread.
    function abrFixedStamp(b, brush, opts) {
      const before = b._rawNormalized, w = b.tip?.w, h = b.tip?.h;
      if (!before || !b._rawSample?.length || !b._rawPreset?.length || brush._abrSampleEdited ||
          b._rawArchive || b._pcScalarRestore || b._nativeArchiveRestore || b.hasTexture || b.buildUp ||
          !(w > 0 && h > 0 && w !== h && b.sizePx > 0 && b.sizePx <= 4096) ||
          !(before.spacingPct >= 1 && before.spacingPct <= 1000 && Number.isFinite(b.spacingPct) && b.spacingPct > 0) ||
          b.angle !== 0 || b.dynamicsControlRoundness || b.roundness !== 100 || b.roundnessJitterPct ||
          b.angleJitterDeg || b.sizeJitterPct || b.countJitterPct || b.spacingJitterPct ||
          opts.pressure === true || (opts.sizeScale !== undefined && opts.sizeScale !== 1)) return brush;
      // Preserve the existing pitch if the short edge shifts the next dab
      // by less than one canvas pixel and there is no spread to project.
      if (b.scatterOn ? !(b.scatterPct >= 1) :
          b.sizePx * before.spacingPct * Math.abs(w-h) < 100 * Math.max(w,h)) return brush;
      const mapped = b.scatterOn ? abrPrimaryScatter(b, brush, true, true) : brush;
      if (b.scatterOn && mapped === brush) return brush;
      // An explicit interval changes only the pitch. Leave the shape
      // and either axis of position jitter in the same coordinate frame.
      const framed = {...mapped, _abrSingleDiameter:b.sizePx};
      if (opts.spacingOverride > 0 || b.spacingPct !== before.spacingPct)
        return sameAbrSample({...b,spacingPct:before.spacingPct}) ? framed : brush;
      // Without PS spacing interpolation a path may consist of just
      // two stamps. A periodic placement model cannot describe that.
      if (!b.scatterOn && b._abrSampledMainInterpolate === true) framed._abrMeasuredStep = true;
      const result = abrPairedPitch(b, framed, opts);
      return result._abrPairedPitch ? result : brush;
    }

    // For a sampled two-axis secondary, PS stores the full scatter span.
    // iPad direct imports of 245% and 363% gave Sub01 plotJitter 1.717
    // and 2.496. Keep calibrated transfer pairs, single-axis scatter,
    // authored overrides and dynamic amounts on their established paths.
    function abrSampleScatter(source, brush, opts) {
      const child = source?.dualOn ? source.dualBrush : undefined;
      if (source?.source !== 'abr' || source.dualSubBrush || brush.dualSubBrush ||
          opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild ||
          opts.scatter !== undefined || opts.scatterScale !== undefined) return brush;
      if (source.dualOn) {
        if (!source._rawDualObjc?.length || !source.dualTip || !child?.enabled ||
            !child._abrNativeSampledDiameter || !brush.dualBrush ||
            source._rawDualState !== util.brushFingerprint({dualBrush:child, dualOn:source.dualOn,
              dualBlendMode:source.dualBlendMode}) ||
            source._rawDualTipState !== util.brushFingerprint({tip:source.dualTip}, new WeakMap())) return brush;
      } else if (source._rawNormalized?.dualOn || source.dualBrush?.enabled || source.dualTip ||
          source.sourceFormat === 'tpl') return brush;
      else if (!source.dynamicsControlAngle) return abrFixedStamp(source, brush, opts);
      else if (!(source.tip?.w > source.tip?.h)) return brush;

      // Direct iPad imports F01–F05 kept the parent mask and pitch when
      // the child changed roundness, both spreads vanished, or the child
      // was removed. G01–G04 and G06 kept the same widths for one-axis
      // inputs. Preserve the PS longitudinal switch on each layer.
      const flip = brush._abrPcDualFlip === true;
      // First project the stationary mask independently, as on iPad.
      // Match a sparse mask to the main dabs only without independent
      // controllers. Keep the original flip and the zero scatter.
      if (brush._abrDirectionalPad && flip && !source.angle && !child.angle &&
          child.roundness === 100 && !source.dynamicsControlScatter &&
          !source.dynamicsControlRoundness && !source.roundnessJitterPct) {
        const projected = abrPairedPitch(source, {...brush,
          _abrScatterRange:source.scatterPct, _abrScatterRoundness:source.roundness,
          _abrSecondaryScatter:{roundness:child.roundness,flip}}, opts);
        if (projected._abrPairedPitch) {
          if (source.sourceFormat !== 'tpl' && !source.dynamicsControlCount && !source.countJitterPct &&
              child.useScatter && !child.bothAxes && child.scatterPct === 0 &&
              !child._abrScatterControl && !child.countJitterPct &&
              (child.scatterSpacing === undefined || child.scatterSpacing === 100))
            return hardMixMaskStep(source, projected);
          return projected;
        }
      }
      const staticChild = child && !brush._abrPairTransfer && child.useScatter &&
        !child._abrScatterControl && child.angle === 0 && Number.isFinite(child.scatterPct) &&
        child.scatterPct <= 1000 && child.scatterPct === brush.dualBrush.scatterPct;
      const calibrated = staticChild && Number.isFinite(child.roundness) &&
        child.roundness > 0 && child.roundness <= 100 &&
        (child.scatterPct >= 1 || (child.scatterPct === 0 && child.bothAxes && child.count > 1));
      if (!child || (calibrated && ir.DUAL_BLEND.canonicalName(child.blend) !== 'hardmix')) {
        const main = abrPrimaryScatter(source, brush, true);
        const amount = child ? child.scatterPct * 50 / child.roundness : 0;
        if (main !== brush && amount <= 1000 / Math.SQRT2) {
          const layers = child ? {...main,
            _abrSecondaryScatter:{range:child.scatterPct,roundness:child.roundness,flip},
            dualBrush:{...brush.dualBrush,scatterPct:amount}} : main;
          const projected = abrPairedPitch(source, layers, opts);
          if (projected._abrPairedPitch) {
            // A broad spray scatters the extra dabs independently.
            // Keep pressure, count dynamics and any authored variation.
            if (!child && source.scatterBothAxes && source.scatterPct >= 100 &&
                source.roundness === 100 && source.scatterCount === 1 &&
                source._abrSampledMainInterpolate === true && !source.countJitterPct &&
                !source.sizeJitterPct && !source.roundnessJitterPct && !source.spacingJitterPct &&
                !source.pressureSize && !source.dynamicsControlSize) {
              const count = procreate.abrSprayCount(source.sizePx,projected._abrPairedPitch);
              if (count > 1) return {...projected,scatterCount:count,_abrExtraDabs:true};
            }
            return projected;
          }
        }
      }
      if (!child) return brush;
      const range = staticChild && child.bothAxes && child.roundness === 100 && child.scatterPct >= 1
        ? child.scatterPct : undefined;
      const spray = range && movingHardMix(source, brush, opts, range, flip);
      if (spray) return spray;
      // Other sampled pairs retain the existing round, two-axis mapping
      // without changing their stamp intervals or coordinate frame.
      if ((range || !child.useScatter || !child.scatterPct) && source.scatterBothAxes && source.scatterPct >= 1)
        brush = abrPrimaryScatter(source, brush, !!range);
      if (!flip && !range) return brush;
      const mapped = {...brush, _abrSecondaryScatter:{range,flip}, dualBrush:range
        ? {...brush.dualBrush, scatterPct:range/2} : brush.dualBrush};
      return range && mapped._abrScatterRange ? abrPairedPitch(source, mapped, opts) : mapped;
    }

    // A new display name is independent of the sampled masks, their
    // frame and all dynamics. Keep every other edit in the comparison.
    function sameAbrSample(b) {
      const before = b._rawNormalized;
      return !!before && b._rawBrushState === util.brushFingerprint({...b,name:before.name}, new WeakMap());
    }

    // Two independently scattered masks. Direct iPad imports at
    // 203/158, 342/158 and 450/297% use half the PS range on each
    // axis. The PS pressure controller changes the span, not its
    // units. Procreate exposes only the peak of that range here.
    function movingHardMix(b, brush, opts, range, flip) {
      if (ir.DUAL_BLEND.canonicalName(b.dualBrush.blend) !== 'hardmix' ||
          !b.scatterOn || !b.scatterBothAxes || !(b.scatterPct >= 1 && b.scatterPct <= 1000) ||
          b.scatterPct !== brush.scatterPct || !b.buildUp || b.hasTexture || b.wetEdgesOn ||
          !b._rawSample?.length || brush._abrSampleEdited || b.sourceFormat === 'tpl' || b.angle ||
          b._rawArchive || b._pcScalarRestore || b._nativeArchiveRestore ||
          !b.tip || b.tip.w === b.tip.h ||
          b.roundness !== 100 || b.dynamicsControlRoundness || b.dynamicsControlCount !== 0 ||
          ![1,2].includes(b.scatterCount) || (b.scatterCount > 1 && b.countJitterPct) ||
          b.dualBrush.count !== 1 || b.dualBrush.countJitterPct || b.dualBrush.scatterSpacing !== undefined ||
          ![0,3].includes(b.dynamicsControlAngle) || ![0,2].includes(b.dynamicsControlScatter) ||
          opts.noDualBake || opts.pressure !== undefined ||
          (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
          !sameAbrSample(b)) return;
      for (const key of ['renderingMaxTransfer','renderingModulatedTransfer','renderingRecursiveMixing'])
        if (b[key] !== undefined || b.dualBrush[key] !== undefined) return;
      const flags = {_abrMovingSpray:true, _abrPairTransfer:true};
      const pair = {...brush, ...flags, scatterPct:b.scatterPct/2,
        _abrScatterRange:b.scatterPct, _abrScatterRoundness:b.roundness,
        _abrSecondaryScatter:{range,flip}, dualBrush:{...brush.dualBrush, ...flags, scatterPct:range/2}};
      if (opts.spacingOverride > 0) return pair;
      const projected = abrPairedPitch(b, pair, opts);
      if (projected._abrPairedPitch)
        return sparseHardMixMask(b, hardMixMaskStep(b, projected), opts);
    }

    // A sparse secondary is plotted independently on iPad. With projected
    // step p, scatter span w and alpha area A, n stamps cover a point with
    // probability about 1-exp(-n*A/(p*w)). Q01/Q02/V03 tested a median
    // coverage target while retaining the primary and both original tips.
    function sparseHardMixMask(b, pair, opts) {
      const tip = b.dualTip, sub = pair.dualBrush, link = pair._abrSecondaryScatter;
      if (link.perDab !== 1 || link.flip || b._rawTipState !== b._rawDualTipState ||
          b._abrSampledMainInterpolate === false || b._abrSampledDualInterpolate === false ||
          tip.bpp !== 1 || tip.data?.length !== tip.w * tip.h ||
          Math.max(tip.w, tip.h) > Math.min(2048, opts.maxTipSize || 2048) ||
          b.scatterPct < 100 || link.range < 100) return pair;
      // Only a close spray has several nearby opportunities to overlap.
      // The masks share an aspect, so their short-side factors cancel.
      // Require two primary steps and at least one original mask step
      // per smaller diameter, with at most one stamp square per step.
      const diameter = Math.min(b.sizePx, sub.diameter);
      if (b.spacingPct * b.sizePx > 50 * diameter ||
          b.dualBrush.spacing * sub.diameter >= 100 * diameter ||
          pair.spacingPct * b.scatterPct > 10000 || sub.spacing * link.range > 10000) return pair;
      // Preserve continuous masks dominated by low alpha.
      let sum = 0, dark = 0;
      for (const a of tip.data) {
        sum += a;
        if (a >= 128) dark += a;
      }
      if (!sum || 2 * dark < sum) return pair;
      const area = sum / (255 * Math.max(tip.w, tip.h) ** 2);
      // A single unscattered mask already covering half its path is
      // dense even when the scatter control is unusually large.
      const pitch = Math.LN2 * sub.spacing / 100;
      if (area >= pitch) return pair;
      // Saturate at the highest verified count so a slightly sparser
      // sample cannot fall back to one impression.
      const stamps = span => Math.min(6, Math.round(pitch * (span / 100) / area));
      if (stamps(link.range) <= sub.count) return pair;
      // For a sparse mask, let its outer edge reach the outermost
      // primary centres. Measure in secondary diameters and leave the
      // along-path range unchanged so stroke ends do not grow longer.
      // Never spread six available impressions wider than their
      // coverage allows. Keep the original span if already saturated.
      const reach = b.scatterPct * b.sizePx / sub.diameter - 100;
      const span = Math.min(reach, 600 * area / pitch);
      const widen = span > link.range && reach <= 1000;
      return {...pair,_abrSecondaryScatter:{...link,primaryCount:b.scatterCount},
        dualBrush:{...sub,count:stamps(widen ? span : link.range),_abrMaskTransverse:widen ? span/2 : undefined}};
    }

    // On iPad Hard Mix clips the independently plotted layers to
    // their overlap. A sparse mask drops entire dabs. Give the mask
    // one chance per main dab, matching distances in pixels, not
    // percentages. Leave denser masks and the size limit intact.
    function hardMixMaskStep(b, projected) {
      const sub = projected.dualBrush;
      const spacing = projected.spacingPct * b.sizePx / sub.diameter;
      if (!(spacing < sub.spacing) || procreate.abrPitchForSize(spacing,sub.diameter) !== spacing)
        return projected;
      return {...projected, _abrSecondaryScatter:{...projected._abrSecondaryScatter, perDab:sub.count},
        dualBrush:{...sub,spacing,count:b.scatterCount}};
    }

    // A moving pair with independent two-axis spread is sensitive to
    // both the spacing and the overlap of its masks. Keep each diameter
    // square, with the original ABR roundness on its own slider. A second
    // projection onto the short axis would compress the intervals twice.
    function abrPairedPitch(b, brush, opts) {
      if (!b.tip || b.tip.w === b.tip.h || b.hasTexture || (b.buildUp && !brush._abrMovingSpray) ||
          opts.spacingOverride > 0 || (opts.pressure !== undefined && !brush._abrSingleDiameter) ||
          (opts.sizeScale !== undefined && opts.sizeScale !== 1) ||
          b.spacingPct !== brush.spacingPct || (b.dualOn && b.dualBrush.spacing !== brush.dualBrush.spacing) ||
          !sameAbrSample(b)) return brush;
      function pitch(tip, roundness, spacing, size) {
        const short = Math.min(tip.w,tip.h), long = Math.max(tip.w,tip.h);
        if (!(short > 0 && roundness > 0 && roundness <= 100 &&
              Number.isFinite(spacing) && spacing >= 1 && spacing <= 1000)) return;
        if (!Number.isFinite(size) || size <= 0 || size > 4096) return;
        const nominal = spacing * short / long * roundness / 100;
        const amount = brush._abrSingleDiameter
          ? procreate.abrSinglePitch(nominal,size,brush._abrMeasuredStep) : nominal;
        const fitted = procreate.abrPitchForSize(amount, size);
        const source = [spacing,short,long];
        // A later edit can land exactly on the unfitted projection. Only
        // a raised interval needs an extra check against the written slider.
        if (fitted > amount) source.push(Math.fround(fitted / (100 * Math.SQRT2)));
        return {amount:fitted, source};
      }
      const sub = b.dualBrush;
      const main = pitch(b.tip, b.roundness, b.spacingPct, b.sizePx);
      if (!b.dualOn)
        return main ? {...brush,spacingPct:main.amount,_abrPairedPitch:main.source} : brush;
      const child = pitch(b.dualTip, sub.roundness, sub.spacing, sub.diameter);
      if (!main || !child) return brush;
      return {...brush, spacingPct:main.amount, _abrPairedPitch:main.source,
        _abrSecondaryScatter:{...brush._abrSecondaryScatter, pitch:child.source},
        dualBrush:{...brush.dualBrush, spacing:child.amount, _abrPairedPitch:child.source}};
    }

    const ABR_INTERVAL_WARNING = 'Photoshop 间距插值已关闭，原画笔按输入点落印。Procreate 按间距近似，笔迹疏密可能不同。';
    function noAbrInterval(b) {
      return b.source === 'abr' && b._abrSampledMainInterpolate === false;
    }

    const ABR_FLIP_WARNING = '副笔随机翻转按 Procreate 原生导入映射到横向和纵向，随机序列可能不同。';

    const FLECK_WARNING = '画世界稀疏纸纹的主副笔已合成一个形状，纸纹可单独编辑。点状亮度与深度抖动为近似效果。';

    // At high minification a second masked stroke removes the sparse
    // paper before it can be combined. Project both source tracks onto
    // Shape and leave the stationary paper as a separate, editable tile.
    function bruFleckTip(source, brush, opts) {
      if (opts.grainMode === 'tip' || !bruBurnFleckPaper(source, opts)) return;
      // One projected Shape cannot carry the secondary's Pencil controls.
      // Full floors and zero gains leave the calibrated static pair intact.
      const sub = source.dualSubBrush;
      const pressureOff = opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off');
      if (!pressureOff && ((sub.pressureSize && sub.minSizeRatio < .999 && sub.bruPressureSizeInfluence !== 0) ||
          (sub.pressureOpacity && sub.minOpacityRatio < 1) || procreate.foreignFlowPressure(sub, opts) > 0)) return;
      const side = Math.max(64, Math.min(512, Math.floor(opts.maxTipSize || 2048)));
      const track = bruBurnFleckProfiles(source, side);
      if (!track || track.grainSize > 2048) return;
      // The unfiltered native tile retains sharper peaks. Reapply the
      // two-mask coverage curve and normalize using this exact tile.
      const paper = Uint8Array.from(track.grain, v => Math.round(v * v / 255));
      const mean = paper.reduce((sum, v) => sum + v, 0) / (255 * paper.length);
      // Each profile already includes paper density. Normalize out that
      // coverage once to avoid attenuating it a second time in Grain.png.
      const norm = mean * Math.sqrt(Math.max(...track.horizontal) * Math.max(...track.vertical));
      if (!(norm > 0)) return;
      const rgba = new Uint8Array(side * side * 4).fill(255);
      let ink = false;
      for (let y = 0; y < side; y++) for (let x = 0; x < side; x++) {
        const alpha = Math.round(255 * Math.min(1, track.horizontal[y] * track.vertical[x] / norm));
        rgba[(y * side + x) * 4 + 3] = alpha;
        if (alpha) ink = true;
      }
      if (!ink) return;
      return {...brush, tip:{w:side, h:side, rgba}, _bruFixedPaper:paper, _bruFleckPair:true,
        dualOn:false, dualBrush:undefined, dualTip:undefined, dualSubBrush:undefined,
        bruDualEnabled:false, dualBlendMode:'normal', bruDualBlendMode:0,
        hasTexture:true, textureDepth:1, grainBlendMode:1, grainDepthMinimum:0, grainDepthJitter:0,
        textureScale:track.period * Math.SQRT2 / track.grainSize,
        textureInverted:false, textureBrightness:0, textureContrast:0, textureOffsetJitter:false};
    }

    // Estimate effective repeats from the original secondary mask. Row
    // and column maxima remove empty margins and the geometric mean keeps
    // the estimate independent of stroke direction. Only a two-hit result
    // has device evidence. Never extrapolate it to denser brushes.
    function bruPaperDoubleHit(source) {
      const {w, h, rgba} = source.dualTip, pitch = source.dualBrush.spacing / 100;
      const sub = source.dualSubBrush;
      if (!rgba || rgba.length !== w * h * 4 || !(pitch > 0) || sub.opacity !== 1 ||
          sub.hasTexture || sub.countJitterPct || sub.flipXJitter || sub.flipYJitter ||
          source.dualBrush.scatterOn || source.dualBrush.countJitterPct) return false;
      const cols = new Uint8Array(w);
      let sum = 0, rows = 0;
      for (let y = 0; y < h; y++) {
        let high = 0;
        for (let x = 0; x < w; x++) {
          const a = rgba[(y * w + x) * 4 + 3];
          if (a > high) high = a;
          if (a > cols[x]) cols[x] = a;
          sum += a;
        }
        rows += high;
      }
      const span = Math.sqrt(w * h * rows * cols.reduce((n, v) => n + v, 0));
      return span > 0 && Math.round(sum / (span * pitch)) === 2;
    }

    // Compare original ABR controls before export-only scaling and before
    // adapting Flip. Editing one layer must not change the other layer's
    // projection. A replacement tip has no sampled geometry to recover.
    function protectSampleEdits(source, brush) {
      if (source?.source !== 'abr') return brush;
      const before = source._rawNormalized;
      const rectangular = t => t?.w > 0 && t.h > 0 && t.w !== t.h;
      const childChanged = (before?.dualOn || source.dualOn) &&
        (source._rawDualTipState !== util.brushFingerprint({tip:source.dualTip}) ||
         source._rawDualState !== util.brushFingerprint({dualBrush:source.dualBrush,
           dualOn:source.dualOn,dualBlendMode:source.dualBlendMode}));
      // A secondary edit can invalidate the coupled projection of a spray.
      const linkedSpray = before?.dualOn && before.scatterOn && before.scatterPct >= 100;
      if (source._rawSample?.length && rectangular(source.tip) &&
          (!before || ['angle','roundness','sizePx','angleJitterDeg','dynamicsControlAngle','scatterPct',
            'scatterCount','sizeJitterPct','scatterBothAxes','scatterOn'].some(k => source[k] !== before[k]) ||
           (linkedSpray && (childChanged || !source._rawDualObjc?.length)) ||
           source._rawTipState !== util.brushFingerprint({tip:source.tip})))
        brush = {...brush, _abrSampleEdited:true};
      if (source.dualOn && source.dualBrush?._abrNativeSampledDiameter && rectangular(source.dualTip) && childChanged)
        brush = {...brush, dualBrush:{...brush.dualBrush,_abrSampleEdited:true}};
      return brush;
    }

    // In PS 2026 an angle jitter of 10% covers ±36°, while an iPad
    // shapeScatter of 0.5 covers ±90°. Procreate 5.4.15 imports 75%
    // and 100% as 1.5 and 2. At 75%, 185 of 280 held-out arrow
    // impressions faced backward on iPad (±270° wrapped, not ±180°).
    function abrSampleRotation(b, brush, opts) {
      const before = b?._rawNormalized;
      if (b?.source !== 'abr' || b.sourceFormat === 'tpl' || !b._rawSample?.length ||
          !b._rawPreset?.length || !before || !(b.angleJitterDeg > 0 && b.angleJitterDeg <= 100) ||
          b.angleJitterDeg !== before.angleJitterDeg || brush.angleJitterDeg !== b.angleJitterDeg ||
          b.procreateRotationScatterPct !== undefined ||
          opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild) return brush;
      const desc = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined'
        ? require('./descriptor.js') : root.BC.descriptor;
      function one(d,key,tag) {
        const list = d?.items?.filter(item => item.key === key);
        if (list?.length === 1 && list[0].tag === tag) return list[0].value;
      }
      try {
        const preset = desc.readDescriptor(b._rawPreset);
        if (preset._span?.[1] !== b._rawPreset.length || preset.classId !== 'brushPreset') return brush;
        const active = one(preset, 'useTipDynamics', 'bool');
        if (active === false) return {...brush, angleJitterDeg:0};
        const axis = one(preset, 'angleDynamics', 'Objc'), amount = one(axis, 'jitter', 'UntF');
        if (active !== true || axis?.classId !== 'brVr' || amount?.unit !== '#Prc' ||
            amount.value !== b.angleJitterDeg) return brush;
      } catch (_) { return brush; }
      const tiltSpray = brush._abrMovingSpray && b.dynamicsControlAngle === 3;
      if (brush._abrSampleEdited || b._rawArchive ||
          (brush._abrPairTransfer && !brush._abrDirectionalPad && !brush._abrMovingSpray) ||
          (!tiltSpray && ![0,6].includes(b.dynamicsControlAngle)) ||
          ['angle','roundness','dynamicsControlAngle','angleFollowStroke','bruRotationMode']
            .some(k => b[k] !== before[k]) ||
          b._rawTipState !== util.brushFingerprint({tip:b.tip}, new WeakMap())) return brush;
      return {...brush, _abrRotationPct:b.angleJitterDeg};
    }

    // Pivot Y02/Y03/Y05 kept the exact sample image but reversed the
    // sign of its fixed angle. Leave sub-brush controls independent.
    function abrSampleAngle(source, brush, opts) {
      const before = source?._rawNormalized;
      // Initial Direction (5) has no continuous following on iPad. P05
      // imported -90° as +90° with shapeRotation=0. Keep 5 even at 0°.
      const initial = source?.dynamicsControlAngle === 5;
      if (source?.source !== 'abr' || source.sourceFormat === 'tpl' || !before ||
          !source._rawSample?.length || !source._rawPreset?.length || source._rawArchive ||
          brush._abrSampleEdited || source.flipX || source.flipY || source.shapeInverted ||
          !Number.isFinite(source.angle) || (!source.angle && !initial) || Math.abs(source.angle) >= 180 ||
          opts.referenceFrame === 'legacy' || opts.forceRebuild || opts.fidelity === false ||
          (initial ? source.angleJitterDeg !== 0 || !sameAbrSample(source)
            : source.dynamicsControlAngle != null && ![0,6].includes(source.dynamicsControlAngle)) ||
          ['angle','roundness','dynamicsControlAngle','angleFollowStroke','bruRotationMode','flipX','flipY']
            .some(k => source[k] !== before[k] || brush[k] !== source[k]) ||
          source._rawTipState !== util.brushFingerprint({tip:source.tip}, new WeakMap())) return brush;
      return {...brush,angle:-source.angle,_abrFixedAngle:{degrees:source.angle,initial:initial || undefined}};
    }

    // R889. The rasterized short edge determines PS pitch, even when
    // the stamp follows the stroke. Keep the existing orientation and
    // secondary settings; rotating to compensate changes the stroke width.
    function abrPortraitStamp(source, brush, opts) {
      const follow = source?.dynamicsControlAngle === 6;
      const angle = source?.angle;
      // Initial Direction has no continuous equivalent on iPad. On a tall
      // textured stamp, change only its deposit rate. R890 tested a single
      // pixel floor on dense lines, not the distance between sparse marks.
      const initialPaper = source?.dynamicsControlAngle === 5 && source.hasTexture &&
        !source.dualOn && !source.dualSubBrush && !source.wetEdgesOn && !opts.noTextureBake &&
        opts.grainMode !== 'tip' && opts.textureScale === undefined;
      // R891: mild angle and roundness jitter on a tall, textured hatch
      // still advances along the short edge. The repeating paper is a
      // separate clock. Keep both jitter controls and the grain intact.
      const hatch = follow && source.hasTexture && !source.dualOn && !source.dualSubBrush &&
        !source.wetEdgesOn && source.tip?.h >= 2 * source.tip?.w && !angle &&
        source.angleJitterDeg > 0 && source.angleJitterDeg <= 5 && source.roundnessJitterPct <= 5 &&
        !source.sizeJitterPct && !source.dynamicsControlRoundness && source.spacingPct <= 25;
      // With both axes active the centres spread over the whole diameter,
      // even on a rotated stamp. Only the step uses the short raster edge.
      const spray = follow && source.scatterOn && source.scatterBothAxes &&
        source.scatterCount > 1 && source.scatterPct >= 100 && source.scatterPct <= 1000 &&
        source.tip?.h >= 2 * source.tip?.w && !source.hasTexture && !source.dualOn && !source.dualTip &&
        source.dynamicsControlScatter === 0 && source.dynamicsControlCount === 0 &&
        !source.sizeJitterPct && !source.dynamicsControlRoundness && Math.abs(angle) < 180 &&
        opts.scatter === undefined && opts.scatterScale === undefined &&
        source.scatterPct === brush.scatterPct && source.scatterCount === brush.scatterCount;
      const size = source?.sizePx * (opts.sizeScale ?? 1);
      if (source?.source !== 'abr' || source.sourceFormat === 'tpl' ||
          !source._rawSample?.length || !source._rawPreset?.length || !source._abrSampledMainInterpolate ||
          source._rawArchive || source._nativeArchiveRestore || source._pcScalarRestore ||
          opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
          (!spray && opts.spacingOverride > 0) || source.flipX || source.flipY || source.shapeInverted ||
          brush._abrPairedPitch || brush._abrSampleEdited || brush._abrSingleDiameter ||
          brush._abrDirectionalPad || brush._abrMovingSpray || brush._abrScatterRange !== undefined ||
          (!spray && (source.scatterOn || source.scatterCount > 1)) || source.buildUp || source.spacingJitterPct ||
          !(angle === 0 || follow && angle === 90 || spray) || brush.angle !== -angle ||
          (!hatch && (source.angleJitterDeg || source.roundnessJitterPct)) || source.roundness !== 100 ||
          ![0,2].includes(source.dynamicsControlRoundness ?? 0) ||
          (!initialPaper && ![3,6].includes(source.dynamicsControlAngle)) ||
          source.dynamicsControlAngle !== brush.dynamicsControlAngle ||
          !(source.tip?.h > source.tip.w && source.tip.w > 0 && source.tip.h <= 8192) ||
          !(size > 0 && size <= 4096 && size === brush.sizePx) ||
          !(source.spacingPct >= 1 && source.spacingPct <= 1000 &&
            (source.spacingPct === brush.spacingPct || opts.spacingOverride > 0)) ||
          !sameAbrSample(source)) return brush;
      const projected = spray ? {...brush,scatterPct:procreate.abrSingleSlider(source.scatterPct,size)/2,
        _abrScatterRange:source.scatterPct,_abrSingleDiameter:size} : brush;
      if (opts.spacingOverride > 0) return projected;
      const {w,h} = source.tip;
      const shortPx = Math.max(1, Math.round(size * w / h));
      const step = source.spacingPct * shortPx / 100;
      if (initialPaper && step > 1) return brush;
      const pitch = initialPaper ? 100 / size : source.spacingPct * shortPx / size;
      if (pitch >= source.spacingPct || pitch * size < 100) return brush;
      const amount = procreate.inverseSamplePitch(pitch, size);
      const fitted = procreate.abrPitchForSize(amount, size);
      return {...projected, spacingPct:fitted, _abrPortraitDiameter:size,
        _abrPairedPitch:[source.spacingPct,w,h]};
    }

    // Match the native paper and layer transfer together, after the tip
    // geometry is final. Keep edited layers and manual controls separate.
    function abrSamplePaper(b, brush, opts) {
      const child = b?.dualBrush, paper = b?._patternPixels;
      if (b?.source !== 'abr' || b.sourceFormat === 'tpl' || b.dualSubBrush ||
          !b._rawSample?.length || brush._abrSampleEdited || b._rawArchive ||
          b._nativeArchiveRestore || b._pcScalarRestore || b._abrSampledMainInterpolate === false ||
          !b.hasTexture || !b._abrNativeTextureMode || !paper?.data?.length ||
          b.grainBlendMode !== undefined || b.textureRotation || b.textureOffsetJitter ||
          ['renderingMaxTransfer','renderingModulatedTransfer','renderingRecursiveMixing']
            .some(key => b[key] !== undefined || child?.[key] !== undefined) ||
          b.buildUp || b.scatterOn || b.wetEdgesOn || !b.pressureOpacity || b.dynamicsControlOpacity !== 2 ||
          (b.opacity ?? 1) !== 1 || (b.flowPct ?? 1) !== 1 ||
          opts.referenceFrame === 'legacy' || opts.fidelity === false || opts.forceRebuild ||
          opts.pressure !== undefined || opts.noTextureBake || opts.grainMode === 'tip' ||
          opts.textureScale !== undefined || opts.spacingOverride > 0 || opts.scatter !== undefined ||
          opts.scatterScale !== undefined || (opts.sizeScale !== undefined && opts.sizeScale !== 1)) return brush;
      const side = Math.max(paper.w,paper.h);
      if (side < 64 || side > 2048) return brush;
      // At an interval of at least one diagonal, the iPad imports
      // per-tip Multiply paper as Moving with modulated transfer. Keep
      // partial depth and a separate grain, including the original scale.
      if (b.abrTextureCoverage === true && !b.dualOn && !b.dualTip &&
          b.textureBlendMode === 'Mltp' && b.spacingPct >= 100*Math.SQRT2 &&
          b.textureDepth > 0 && b.textureDepth < 1 && b.textureScale >= .05 && b.textureScale <= 4 &&
          b.dynamicsControlFlow === 0 && !b.grainDepthJitter && !b.dynamicsControlTextureDepth &&
          !b.flowJitterPct && !b.opacityJitterPct && !b.spacingJitterPct && sameAbrSample(b) &&
          procreate.originalAbrPaperScale(b, paper, opts, 'stamp'))
        return {...brush, textureScale:b.textureScale, _abrStampPaper:true};

      // Dense Overlay pairs on fixed paper lose midtones when only the
      // primary modulates transfer. A Hard Mix tile also uses the native
      // fixed diagonal scale, even if the original pattern is rectangular.
      if (b.abrTextureCoverage !== false || !b.dualOn || !child?.enabled || child.blend !== 'Ovrl' ||
          !child._abrNativeSampledDiameter || !b._rawDualObjc?.length || !b.dualTip || !brush.dualBrush ||
          b._abrSampledDualInterpolate === false || opts.noDualBake || b.dynamicsControlFlow !== 2 ||
          !(b.textureDepth >= .9) ||
          !(b.spacingPct > 0 && b.spacingPct <= 10) || !sameAbrSample(b)) return brush;
      if (b.textureBlendMode !== 'Ovrl') {
        const scale = procreate.originalAbrPaperScale(b, paper, opts, 'overlay');
        if (!(scale >= .05 && scale <= 4)) return brush;
        brush = {...brush, textureScale:scale, _abrMixPaper:true};
      } else if (b._abrSampledMainInterpolate === true && b.tip?.w === b.tip?.h &&
          b.sizePx > 0 && b.sizePx <= 256 && b.roundness > 0 && !b.dynamicsControlRoundness &&
          !b.sizeJitterPct && !b.roundnessJitterPct && !b.spacingJitterPct &&
          !b.countJitterPct && !b.dynamicsControlCount && b.scatterCount === 1) {
        // Even the minimum iPad spacing can exceed the PS short-axis
        // step. Supply at most one extra deposit without adding scatter.
        const axis = b.sizePx * b.roundness / 100;
        const target = Math.max(1, axis * b.spacingPct / 100);
        const floor = .5 + (Math.SQRT2 * axis + 1) * 1.5/256;
        const actual = floor + (axis + Math.SQRT1_2) * b.spacingPct / 100;
        if (target < floor && actual >= 1.5 * target) brush = {...brush, _abrPaperDabs:true};
      }
      return {...brush, _abrOverlayPaper:true, dualBrush:{...brush.dualBrush, _abrOverlayPaper:true}};
    }

    // Photoshop Smudge applies the strength repeatedly over a dab width.
    // On iPad a weak, widely scattered tip barely drags any colour at the
    // same slider value. Approximate the cumulative pickup in the separate
    // Smudge tool only. Multi-stamp sprays already accumulate on their own.
    function abrScatteredSmudge(source, brush, opts) {
      if (source?.source !== 'abr' || !source._abrNativeSmudge || source._abrNativeSmudge.transfer ||
          !source._rawSample?.length || !source._abrSampledMainInterpolate || brush._abrSampleEdited ||
          source._rawArchive || source._nativeArchiveRestore || source._pcScalarRestore ||
          opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
          opts.spacingOverride > 0 || opts.scatter !== undefined || opts.scatterScale !== undefined ||
          opts.pressure !== undefined || brush.smudgeOpacity !== undefined || brush.smudgeSize !== undefined ||
          !source.scatterOn || !source.scatterBothAxes || source.scatterCount !== 1 ||
          !(source.scatterPct >= 100) || source.dynamicsControlScatter !== 2 ||
          !(source.spacingPct >= 1 && source.spacingPct <= 1000) || source.spacingJitterPct ||
          source.roundness !== 100 || brush._abrPairedPitch || !sameAbrSample(source)) return brush;
      const strength = ir.abrDragStrength(source);
      if (strength === undefined) return brush;
      // Keep the source scatter and the sampled short-edge spacing. A
      // fixed close spacing gives a strong unwanted tail on sparse marks.
      const projected = abrPairedPitch(source, brush, opts);
      const passes = Math.max(1,100 / source.spacingPct);
      return {...projected,smudgeOpacity:1 - Math.pow(1 - strength, passes),
        _abrDragPitch:projected._abrPairedPitch ? true : undefined,
        _abrScatterRoundness:source.roundness};
    }

    // In Procreate a paired mask follows the primary slider. Only align
    // intact, round, pressure-sized samples with a fixed circular mask.
    function abrLinkedMaskSize(source, brush, opts) {
      const mask = source?.dualBrush, child = brush.dualBrush;
      if (source?.source !== 'abr' || source.sourceFormat === 'tpl' || !source.dualOn ||
          !mask?._abrNativeSampledDiameter || !mask.enabled || !child?.enabled ||
          !source._rawSample?.length || !source._rawDualObjc?.length || !source._rawPreset?.length ||
          !source._abrSampledMainInterpolate || source.dualSubBrush || source._rawArchive ||
          brush._abrSampleEdited || brush._abrPairTransfer || brush._abrMovingSpray ||
          opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
          opts.spacingOverride > 0 || opts.pressure !== undefined || opts.scatter !== undefined ||
          opts.scatterScale !== undefined || (opts.sizeScale ?? 1) !== 1 ||
          !source.pressureSize || source.dynamicsControlSize !== 2 || !source.hasTexture ||
          source.scatterOn || source.sizeJitterPct || source.roundnessJitterPct || source.roundness !== 100 ||
          source.sizePx !== brush.sizePx || source.minSizeRatio !== brush.minSizeRatio ||
          source._abrSizeFloor !== source.minSizeRatio || !brush.pressureSize ||
          !source.dualTip?.w || source.dualTip.w !== source.dualTip.h ||
          mask.roundness !== 100 || mask.scatterPct || mask.count !== 1 || mask.pressureSize ||
          mask.sizeJitterPct || mask.diameter !== child.diameter ||
          source._rawDualTipState !== util.brushFingerprint({tip:source.dualTip}) ||
          !sameAbrSample(source)) return brush;
      const lower = 256 * procreate.PROCREATE_CALIB.MIN_UNCLAMPED_MAX_SIZE;
      if (!(mask.diameter >= 1 && mask.diameter < lower && mask.diameter < source.sizePx)) return brush;
      if (source.sizePx < lower && source.minSizeRatio === 1 && source.tip?.w === source.tip?.h)
        return {...brush,dualBrush:{...child,_abrFixedMaskFloor:true}};
      if (source.sizePx >= lower && source.minSizeRatio > 0 && source.minSizeRatio < 1 &&
          brush._abrPortraitDiameter === source.sizePx)
        return {...brush,_abrLinkedMaskSlider:mask.diameter/lower};
      return brush;
    }

    // R892. At reduced sizes the linked stamps can lose overlap on
    // iPad. Fit the two diameters together, then the advances separately.
    // Never rescale a manual interval or project an existing correction twice.
    const PAIR_FIT_WARNING = '双笔按实绘近似调整了笔径、间距或散布，反向转换可能保留调整后的值';
    function abrLinkedFootprint(b, brush, opts) {
      const d = b?.dualBrush, m = brush.dualBrush, t = b?.tip, s = b?.dualTip;
      if (b?.source !== 'abr' || b.sourceFormat === 'tpl' || !b.dualOn || b.dualSubBrush ||
          !d?.enabled || !m?.enabled || !d._abrNativeSampledDiameter || b.dualBlendMode !== d.blend ||
          !b._rawPreset?.length || !b._rawDualObjc?.length || !b._abrSampledMainInterpolate ||
          !b._abrSampledDualInterpolate || b.wetEdgesOn || !d.useScatter || d.countJitterPct ||
          !b.pressureSize || b.dynamicsControlScatter || b.roundness !== 100 || d.roundness !== 100 ||
          t?.bpp !== 1 || s?.bpp !== 1 || !(t.w > 0 && s.w > 0 && t.h > 0 && s.h > 0) ||
          b._rawArchive || brush._abrSampleEdited || brush._abrMovingSpray || brush._abrLinkedMaskSlider ||
          opts.fidelity === false || opts.forceRebuild || opts.referenceFrame === 'legacy' ||
          opts.spacingOverride > 0 || opts.noTextureBake || opts.noDualBake || opts.grainMode === 'tip' ||
          opts.pressure !== undefined || opts.scatter !== undefined || opts.scatterScale !== undefined ||
          opts.textureDepth !== undefined || opts.textureScale !== undefined || opts.flowPct !== undefined ||
          opts.minSizeRatio !== undefined || opts.minOpacityRatio !== undefined ||
          !(brush.sizePx >= 64 && brush.sizePx <= b.sizePx)) return brush;
      const reduced = brush.sizePx < b.sizePx;
      const ratio = d.diameter / b.sizePx;
      const one = b.scatterCount === 1 && d.count === 1;
      const mainOnly = reduced && one && b.scatterOn && !d.scatterPct && m.diameter >= 64;
      const fit = (scale, pitch, maskPitch, scatter = 1) => {
        if (Math.max(brush.sizePx, m.diameter) * scale > 4096 || !sameAbrSample(b) ||
            b._rawDualTipState !== util.brushFingerprint({tip:s}) ||
            b._rawDualState !== util.brushFingerprint({dualBrush:d,dualOn:b.dualOn,dualBlendMode:b.dualBlendMode}))
          return brush;
        // Store only the requested geometry, after the user's size scale.
        // The other scatter profiles already have their own inverse.
        const requested = [brush.sizePx, m.diameter, b.spacingPct, d.spacing,
          scatter === 1 ? 0 : b.scatterPct];
        return {...brush, _abrFittedPair:requested, sizePx:brush.sizePx*scale,
          spacingPct:brush.spacingPct*pitch, scatterPct:brush.scatterPct*scatter,
          dualBrush:{...m, diameter:m.diameter*scale, spacing:m.spacing*maskPitch}};
      };
      // These counted sprays already have projected pitch on both layers.
      // Use the existing pitch as the starting point. The mask stays dense.
      if (brush._abrPairedPitch && !reduced && d.blend === 'Mltp' && b.scatterCount === 2 &&
          d.count === 2 && b.scatterOn && b.scatterBothAxes && !d.bothAxes && !b.hasTexture &&
          b.dynamicsControlAngle === 6 && b.countJitterPct > 0 && b.scatterPct >= 200 &&
          d.scatterPct > 0 && d.spacing <= 5 && t.w > 1.5*t.h && s.h >= s.w && ratio > .5 && ratio < 1)
        return fit(1.2, .5, 1);
      if (brush._abrPairedPitch || brush.spacingPct !== b.spacingPct || m.spacing !== d.spacing) return brush;
      // The very wide, lightly textured Height stamp already has the
      // right band. Build up the mask without enlarging its short axis.
      if (one && !reduced && !b.scatterOn && b.hasTexture && b._abrNativeTextureMode &&
          b.pressureOpacity && d.blend === 'linearHeight' && !d.bothAxes && d.scatterPct >= 300 &&
          b.dynamicsControlAngle === 5 && t.w >= 4*t.h && b.textureBlendMode === 'Hght' &&
          b.textureDepth > 0 && b.textureDepth <= .15 && ratio > .3 && ratio < .5) {
        const paper = b._patternPixels;
        if (paper?.mode !== 1 || !paper.data?.length || paper.data.length !== paper.w * paper.h) return brush;
        let sum = 0;
        for (const value of paper.data) sum += value;
        if (sum < 102 * paper.data.length) return brush;
        return fit(1, t.h/t.w, .25);
      }
      // Repeated Multiply stamps need the same short-edge pitch on each
      // layer. Shortening only the pitch left a 98 px band (PS 125).
      if (mainOnly && d.blend === 'Mltp' && d.bothAxes && !b.scatterBothAxes && b.scatterPct > 0 &&
          b.hasTexture && b.textureBlendMode === 'CBrn' && b.textureDepth > 0 && b.textureDepth <= .25 &&
          !b.dynamicsControlAngle && ratio > 1 && ratio <= 1.5 && d.spacing === b.spacingPct &&
          t.w > t.h && t.w === s.w && t.h === s.h && (t.data === s.data || util.md5(t.data) === util.md5(s.data)))
        return fit(1.2, t.h/t.w, s.h/s.w);
      // Color Burn constrains the spread, whereas directional Hard Mix
      // loses dense centres when the two short edges get different gaps.
      if (mainOnly && d.blend === 'CBrn' && !d.bothAxes && !b.hasTexture && !b.scatterBothAxes &&
          !b.dynamicsControlAngle && b.scatterPct > 0 && b.sizeJitterPct > 0 && b.angleJitterDeg > 0 &&
          ratio >= .5 && ratio < 1 && t.w < t.h && s.w < s.h && d.spacing === b.spacingPct)
        return fit(1, .65, .8, .25);
      if (mainOnly && !d.bothAxes && brush._abrDirectionalPad && d.blend === 'hardMix' && ratio > 1 && ratio <= 1.5 &&
          t.w > t.h && s.w > s.h && d.spacing >= 2*b.spacingPct)
        return fit(1.3, t.h/t.w, s.h/s.w);
      return brush;
    }

    function procreateExportTip(brush, opts, isSecondary, source, originalChild) {
      if (opts.fidelity !== false && brush._rawArchive && !opts.forceRebuild) return brush;
      brush = procreateKritaSubtractGrain(brush, opts);
      // A sampled Krita Pixel angle is counterclockwise. Its Fuzzy
      // offset has already been resolved by the KPP reader.
      if (!isSecondary && source?.source === 'krita' && source.paintop === 'paintbrush' &&
          source._rawXml && source.tip && !source.dualOn && !source.dualSubBrush &&
          !source.flipX && !source.flipY && Number.isFinite(brush.angle) && brush.angle &&
          opts.referenceFrame !== 'legacy' && !opts.forceRebuild && opts.fidelity !== false)
        brush = {...brush, angle:-brush.angle};
      if (!isSecondary) brush = abrDirectionalSpray(source, nativeAbrFlip(brush), opts);
      brush = fixedCanvasPattern(brush, opts, isSecondary, source);
      if (!isSecondary) {
        brush = abrSampleScatter(source, protectSampleEdits(source, brush), opts);
        brush = abrSampleRotation(source, brush, opts);
        brush = abrSampleAngle(source, brush, opts);
        brush = abrSamplePaper(source, brush, opts);
        brush = abrPortraitStamp(source, brush, opts);
        brush = abrLinkedMaskSize(source, brush, opts);
        brush = abrScatteredSmudge(source, brush, opts);
        brush = abrLinkedFootprint(source, brush, opts);
        // Check the original sample here, before the archive writer
        // rotates the image and folds its aspect ratio into roundness.
        if (source?.source === 'abr' && source.sizeJitterPct > 0 && source.scatterOn &&
            source.roundness === 100 && !source.dualOn && !source.hasTexture &&
            source._rawSample?.length && source.tip && source._rawNormalized?.roundness === 100 &&
            source._rawTipState === util.brushFingerprint({tip:source.tip}, new WeakMap()))
          brush = {...brush, _abrVariableSample:true};
        // Keep the PS switch only for intact single samples. A supplied
        // interval is an explicit request to place stamps at that interval.
        if (source && noAbrInterval(source) && !source.dualOn && !source.dualSubBrush &&
            !source._rawArchive && source._rawSample?.length && !brush._abrSampleEdited &&
            opts.referenceFrame !== 'legacy' && opts.fidelity !== false && !opts.forceRebuild &&
            !(opts.spacingOverride > 0) && sameAbrSample(source))
          brush = {...brush,_abrKeepNoInterval:true};
      }
      // A parsed ABR/TPL with no size controller uses 1 as the static
      // diameter sentinel. Once size pressure is enabled, use ABR's normal
      // missing-floor default. Respect an edited floor and active controls.
      const initial = brush.source === 'abr' && brush._rawNormalized;
      if (brush.pressureSize && initial?.pressureSize === false && !initial.dynamicsControlSize &&
          (!brush.dynamicsControlSize || brush.dynamicsControlSize === 2)) {
        const missing = initial.minSizeRatio === 1 && brush.minSizeRatio === 1;
        brush = {...brush, dynamicsControlSize:2, minSizeRatio:missing ? .1 : brush.minSizeRatio};
      }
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
          // A legacy bcMK describes the tip only. Keep its original shape and size,
          // but use the current BRU paper when no native grain backup was stored.
          const raw = brush._rawState;
          if (mark && !mark.library && (mark.noShape || mark.bundledShapePath) &&
              (!mark.tipState || mark.tipState === util.brushFingerprint({tip:brush.tip})) &&
              (!raw || (raw.oldTexId === brush.oldTexId && raw.bruShapeInverted === brush.bruShapeInverted &&
                raw.bruShapeRgbOpacity === brush.bruShapeRgbOpacity)) &&
              (!mark.bundledShapePath || /^[^/\\:]+\.(?:png|jpg|jpeg)$/i.test(mark.bundledShapePath))) {
            const live = !!(!candidate && !brush._nativeArchiveBackup && !brush._pcScalar &&
              !brush._procreateDualBridge && brush.hasTexture && brush.textureDepth > 0 &&
              brush._rawBruTexture?.length && brush._grainRgba?.rgba?.length);
            brush = Object.assign({}, brush, {
              hasTexture: live, textureDepth: live ? brush.textureDepth : 0,
              _carriedProcreateGrain: {
                grain: null, shape: new Uint8Array(0), useCurrentPaper:live, params:live ? {} : {grainDepth:0},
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
      if (!isSecondary && source?.source === 'bru' && source.dualTip && source.dualTip.w !== source.dualTip.h) {
        const flecks = bruFleckTip(source, outBase, opts);
        if (flecks) return flecks;
      }
      // With a BRU Color Burn pair only the primary's soft coverage and
      // paper belong in Shape.png. The independent child supplies the other
      // mask in Procreate. Baking the combined track would apply it twice.
      if (!isSecondary && source?.source === 'bru' && bruBurnPaper(source, opts)) {
        const side = Math.max(64, Math.min(512, Math.floor(opts.maxTipSize || 2048)));
        const profile = bruBurnProfiles(source, side), repeat = profile && bruPaperDoubleHit(source);
        if (profile) {
          const rgba = new Uint8Array(side * side * 4).fill(255);
          for (let i = 0; i < profile.grain.length; i++) {
            const u = (2 * (i % side) + 1) / side - 1, v = (2 * Math.floor(i / side) + 1) / side - 1;
            const radius = Math.sqrt(u * u + v * v);
            const soft = radius >= 1 ? 0 : profile.soft[Math.min(side - 1, Math.floor((radius + 1) * side / 2))];
            // The dual's capped transfer attenuates midtones. This
            // compensation preserves both endpoints and the soft edge.
            const coverage = soft * profile.grain[i] / 255;
            rgba[i * 4 + 3] = Math.round(255 * (repeat ? Math.cbrt(coverage) : Math.sqrt(coverage)));
          }
          return {...outBase, tip:{w:side, h:side, rgba}, hasTexture:false, textureDepth:0,
            _bruBurnPair:true, _bruDoubleHit:repeat, _bruGrainInTip:true,
            _bruTexOrig:{hasTexture:brush.hasTexture, textureDepth:brush.textureDepth}};
        }
      }
      // Confirm the actual f29, paper pixels, paired child and unedited
      // controls on the input before BRU depth is converted to a UI value.
      // A fixed canvas tile in Procreate spans width * scale / sqrt(2).
      if (!isSecondary && source?.source === 'bru' && fixedBruTexture(source, opts)) {
        const width = source._grainRgba.w, side = Math.min(2048, width);
        const mask = fixedBruMask(source, side);
        if (mask && mask.some(Boolean)) {
          // Keep the invert switch live. Brightness and contrast have
          // already been applied by the BRU transfer function.
          for (let i = 0; i < mask.length; i++) mask[i] = 255 - mask[i];
          return {...outBase, tip:synthTip(shape, 256, opts), _bruSyntheticShape:true, _bruFixedPaper:mask,
            hasTexture:true, textureDepth:1, grainBlendMode:1, textureInverted:true,
            textureScale:source.textureScale * Math.SQRT2 * width / side,
            textureBrightness:0, textureContrast:0, textureOffsetJitter:false};
        }
      }
      if (!usesBruDabTexture(brush, opts)) {
        return Object.assign({}, outBase, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
      }
      // BRU f99 with a procedural tip is the dab coverage: white deposits
      // ink. f29 inverts a separate texture layer only. The old photograph
      // background test could replace a light mask with a synthetic disk.
      const texture = textureGray(brush.textureInverted ? {...brush, textureInverted:false} : brush);
      if (!texture) return Object.assign({}, outBase, {tip: synthTip(shape, 256, opts), _bruSyntheticShape: true});
      // f8/f12 are continuous diameters. Only raster dimensions and row
      // offsets must be integral, even after the export scale is applied.
      const capTip = Math.max(64, Math.min(2048, Math.floor(opts.maxTipSize || 2048)));
      const needTip = Math.max(texture.w, texture.h, brush.maxSizePx || 0, brush.sizePx || 0);
      const side = Math.max(64, Math.min(capTip, Math.ceil(needTip)));
      const mask = bruDabMask(texture, side, brush.textureScale);
      if (!mask.some(Boolean)) return Object.assign({}, brush, { tip: synthTip(shape, 256, opts) });
      const flat = new Uint8Array(side * side * 4).fill(255);
      for (let i = 0; i < mask.length; i++) flat[i * 4 + 3] = mask[i];
      return Object.assign({}, brush, { tip: { w: side, h: side, rgba: flat }, hasTexture: false, textureDepth: 0,
        _bruGrainInTip: true, _bruTexOrig: { hasTexture: brush.hasTexture, textureDepth: brush.textureDepth } });
    }

    // Older parsed brushes can still carry these controls as raw fields.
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
      if (brush.bruTexSampleCenter !== undefined) fields[143] = brush.bruTexSampleCenter;
      if (brush.bruTexRandOffsetPct !== undefined) fields[131] = brush.bruTexRandOffsetPct > 0;
      if (brush.bruTexRandOffsetPerStroke !== undefined) fields[145] = brush.bruTexRandOffsetPerStroke;
      if (brush.bruTexDragOffsetPct !== undefined) fields[144] = brush.bruTexDragOffsetPct > 0;
      if (fields[143]) items.push('笔尖中心采样');
      if (fields[131]) items.push(fields[145] === null ? '随机偏移' :
        fields[145] ? '随机偏移（每条线）' : '随机偏移（每个笔尖）');
      if (fields[144]) items.push('拖动偏移');
      return items;
    }

    function procreateGrainReport() {
      const groups = new Map(), offsets = new Set(), clamps = new Set();
      function recordClamp(text) {
        if (typeof text === 'string' && text) clamps.add(text);
      }
      function record(b, wrote, secondary) {
        const carried = b._carriedProcreateGrain?.useCurrentPaper ? null : b._carriedProcreateGrain;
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
          if (blend === 11 || blend === 12) controls.push('旧版高度混合算法（按新版同名模式近似）');
          else if (blend && !(blend > 0 && blend <= 14)) controls.push('混合模式');
        }
        note('unmapped', controls);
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
          return lead + list +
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
          layer._nativeArchiveRestore || layer._bruGrainInTip ||
          (layer._carriedProcreateGrain && !layer._carriedProcreateGrain.useCurrentPaper) ||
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
        ...kritaFlowWarnings([b2], 'brush', opts), ...cspPcFlowWarnings([b2], opts), ...bruPcPressureWarnings([b2], 'brush', opts));
      if (noAbrInterval(b2)) warnings.push(ABR_INTERVAL_WARNING);
      if (b2._abrPcDualFlip) warnings.push(ABR_FLIP_WARNING);
      if (b2._bruFleckPair) warnings.push(FLECK_WARNING);
      if (b2._sharedSubSizeWarning) warnings.push(b2._sharedSubSizeWarning);
      if (b2._abrFittedPair) warnings.push(PAIR_FIT_WARNING);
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
        // Requesting jitter alone must not activate a dormant Photoshop pressure control.
        if (source.source === 'abr' && source.colorDynamicsOn !== true) b.dynamicsControlColor = 0;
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
          if (b.dynamicsControlFlow === 2 && b.pressureFlow !== false)
            issues.add(procreate.foreignFlowPressure(b,opts) !== undefined
              ? '独立流量压感按原幅度近似写入，实际叠色需核对'
              : '独立流量压感未映射，不会合并到不透明度');
          if (size < 0 || alpha < 0 || flow < 0) issues.add('负向压感未按正向开启');
        }
        if (issues.size) warnings.push('天生会画' + (secondary ? '副笔' : '主笔') + ' → Procreate：' + [...issues].join('；') + '。');
      }
      return warnings;
    }

    function brushsetWarnings(list) {
      const warnings = list.map(b => b._sharedSubSizeWarning).filter(Boolean);
      const fitted = list.filter(b => b._abrFittedPair).length;
      if (fitted) warnings.push(fitted + ' 支' + PAIR_FIT_WARNING);
      const flecks = list.filter(b => b._bruFleckPair).length;
      if (flecks) warnings.push(flecks + ' 支画笔的' + FLECK_WARNING);
      const off = list.filter(noAbrInterval).length;
      if (off) warnings.push(off + ' 支画笔的' + ABR_INTERVAL_WARNING);
      const flipped = list.filter(b => b._abrPcDualFlip).length;
      if (flipped) warnings.push(flipped + ' 支画笔的' + ABR_FLIP_WARNING);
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
      return warnings;
    }

    /* 【第285轮】收尾：写 brushset 容器 + 纹理告警（原后半段原样搬移） */
    function brushsetPairSummary(bytes, list, skipped, grain, opts) {
      const warnings = [...new Set(brushsetWarnings(list).concat(grain.warnings(), goPaintPressureWarnings(list, opts),
        abrTransferWarnings(list, 'brushset', opts), kritaFlowWarnings(list, 'brushset', opts), cspPcFlowWarnings(list, opts), bruPcPressureWarnings(list, 'brushset', opts)))];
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
