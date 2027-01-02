/* BrushConv Photoshop ABR / TPL / PAT 导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      isNode, util, ir, png, abr, tpl, pressureSizeOn, abrTaperFade, withExportSettings, tipToRGBA,
      isKritaSpikedTip, synthTip, sanitizeName, genUuid, resolveDualInfo, expandTinyBinaryTip,
      brushGroupPath, yieldTick, textureGray, bruDabMask, usesBruDabTexture, fixedBruTexture, fixedBruMask, bruBurnPaper, bruBurnFleckPaper, bruBurnPrimary, bruBurnTone, canvasPaperScale, rollingPaperScale, bakeTextureIntoRGBA, hasTipPixels, uniqueNames
    } = deps;

    function pureMyPaintSmudge(source, brush, opts) {
      return source.source === 'mypaint' && source._mybPureSmudge &&
          !opts._sampleComputedAbrTip && !opts._adobeToolPreset &&
          opts.referenceFrame !== 'legacy' && opts.fidelity !== false &&
          brush.smudgeOn === true && brush.smudgeAmount === 1 &&
          !brush.smudgePressurePointsRaw?.some(p => !(p?.[1] >= 0)) &&
          !brush.eraser && !brush.eraserAmount && !brush.hasTexture && !brush.dualOn;
    }

    // PS 27.2, R876. A sparse sampled tip at 3–24 px lost all pigment
    // in Blend Height, even at 95% depth. Multiply kept the editable paper.
    // Check the reduced mask, not just nominal size or the original peak.
    function faintHeightTip(b, opts) {
      const tip = b.tip;
      if (b.source !== 'bru' || b.bruTextureBlendMode !== 14 || b.textureBlendMode != null ||
          !b.hasTexture || !b.bruTexturePerTip || b.dualOn || b.bruShapeRgbOpacity ||
          b.bruShapeInverted || opts.noTextureBake || opts._sampleComputedAbrTip || opts._adobeToolPreset ||
          !tip?.rgba || tip.w !== tip.h || !(b.sizePx > 0 && b.sizePx <= 24) || tip.w <= b.sizePx) return false;
      const side = Math.max(1, Math.round(b.sizePx));
      const reduced = png.resize(tip.rgba, tip.w, tip.h, side, side);
      let peak = 0;
      for (let i = 3; i < reduced.length; i += 4) peak = Math.max(peak, reduced[i]);
      return peak > 0 && peak <= 64;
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

    /* 非原生 ABR 的未反相全白空白纹理（如 Procreate 8×8 Blank 占位颗粒）没有可见图案，
       跳过图案生成且不误开 PS 纹理开关。 */
    function isBlankWhiteTexture(brush, tile) {
      if (!brush || brush.source === 'abr' || brush.textureInverted) return false;
      const t = tile || textureGray(brush);
      if (!t || !t.gray || !t.gray.length) return false;
      for (let k = 0; k < t.gray.length; k++) if (t.gray[k] !== 255) return false;
      return true;
    }

    /* 纹理内容指纹：同内容只生成一个图案 */
    function textureKey(brush) {
      const t = textureGray(brush);
      if (!t || isBlankWhiteTexture(brush,t)) return '';
      return String(t.w) + 'x' + String(t.h) + ':' + util.md5(t.gray);
    }

    // With full depth, fixed BRU paper has a clipped dark branch before
    // contrast. An ordinary linear brightness slider cannot express it.
    // The projection uses the same tone curve as the fixed-tip writer.
    function fixedPaperToneKey(b, opts, verified) {
      if (b.source !== 'bru' || opts.referenceFrame === 'legacy' || opts.fidelity === false ||
          opts.textureMode === 'bake' || opts.target === 'tpl' || opts._adobeToolPreset || opts.patternRef ||
          b._rawState?.textureDepth !== 0 || b.textureOffsetJitter || b.textureRotation || b.colorDynamicsOn ||
          b.grainDepthJitter || b.dynamicsControlTextureDepth || !(b._grainRgba?.w <= 4096) ||
          !Number.isInteger(b.textureBrightness) || b.textureBrightness === 51 || Math.abs(b.textureBrightness) > 100 ||
          !(b.textureContrast > 0 && b.textureContrast < 100) ||
          (!verified && (!fixedBruTexture(b,opts) || !fixedPaperFollowsPrimary(b,opts)))) return;
      const g = b._grainRgba;
      if (g.rgba.length !== g.w * g.h * 4) return;
      for (let i = 0; i < g.rgba.length; i += 4) {
        if (g.rgba[i+3] !== 255 || g.rgba[i] !== g.rgba[i+1] || g.rgba[i] !== g.rgba[i+2]) return;
      }
      return b.textureBrightness + ':' + b.textureContrast;
    }

    // The verified sparse paper has no brightness field. Only the
    // original, static dual may use the nonlinear companion. Leave
    // imported slots, explicit edits and preview templates untouched.
    function fleckToneKey(b,opts,verified) {
      if (b.source !== 'bru' || b.bruTextureBlendMode !== 14 || opts.referenceFrame === 'legacy' ||
          opts.textureMode === 'bake' || opts.target === 'tpl' || opts._adobeToolPreset || opts._sampleComputedAbrTip ||
          opts.grainMode === 'tip' || opts.patternRef || opts.forceRebuild || opts.preserveRaw === false ||
          opts.textureDepth != null || opts.textureContrast != null || opts.textureBrightness != null ||
          b._pcScalar || b.textureBlendMode != null || b.textureRotation || b.colorDynamicsOn ||
          b.abrTextureCoverage != null || b.grainDepthMinimum || b.dynamicsControlTextureDepth ||
          !(b.grainDepthJitter >= 0 && b.grainDepthJitter <= 1) ||
          (!verified && !bruBurnFleckPaper(b,opts))) return;
      return 'fleck:' + b.textureContrast + ':' + b._rawState.textureDepth + ':' + b.grainDepthJitter;
    }

    function fleckPaperGray(b,original) {
      const tone=bruBurnTone(b,true), gain=1+b.textureContrast/100;
      // Held-out paper-only strokes reach full black at the darkest
      // flecks. Keep the linear toe where the residual would fade it.
      // The saved PAT is inverted exactly once by the existing InvT.
      const lut=Uint8Array.from({length:256},(_,v)=>{
        const x=v/255;
        const ink=x<.5 ? Math.max(tone(v),.5+(.5-x)*gain) : tone(v);
        return 255-Math.round(255*Math.min(1,ink));
      });
      const out=new Uint8Array(original.length);
      for (let i=0;i<out.length;i++) out[i]=lut[original[i]];
      return out;
    }

    /** 生成 .pat 图案文件（PS 图案面板导入后，ABR 里的纹理引用才能解析）
        支持多纹理：按内容去重，一张纹理一个图案，全部打进同一个 .pat */
    function makePatternFile(brushList, opts) {
      opts = opts || {};
      const patMod = isNode ? require('./pat.js') : root.BC.pat;
      const seen = new Set(), linked = new Map(), pending = new Map(), isolated = new Map();
      const list = [];
      for (const b of (brushList || [])) {
        const t = textureGray(b);
        if (!t || isBlankWhiteTexture(b,t)) continue;
        const key = String(t.w) + 'x' + String(t.h) + ':' + util.md5(t.gray);
        if (!seen.has(key)) {
          pending.delete(key);
          seen.add(key);
          list.push({ key: key, t: t, name: (b.textureName || 'brushconv-texture'), brushName: b.name });
        }
        // Always retain the original tile for legacy mode, a mixed group
        // or a subsequent edit. Different brush diameters may share a tile.
        const fleck = fleckToneKey(b,opts);
        const tone = fleck || fixedPaperToneKey(b,opts);
        if (!tone || linked.get(key)?.has(tone)) continue;
        const gray = fleck ? fleckPaperGray(b,t.gray) : fixedBruMask(b);
        if (!gray || gray.length !== t.gray.length || !gray.some(v => v !== gray[0])) continue;
        const target = t.w + 'x' + t.h + ':' + util.md5(gray);
        if (target === key) continue;
        if (!seen.has(target) && !pending.has(target))
          pending.set(target,{key:target,t:{w:t.w,h:t.h,gray},name:'纸纹覆盖 ' + target.slice(-8)});
        if (!linked.has(key)) linked.set(key,new Map());
        linked.get(key).set(tone,target);
      }
      // 文件名加「先导入这个-」前缀提醒用户先载入图案：同一个组的所有纹理合成一个 .pat（多图案）
      // Preserve the original order and labels of every raw tile.
      for (const item of pending.values()) list.push(item);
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
        // Other groups may use these exact coverage pixels as a raw
        // tile. Keep generated-only keys private to this PAT record.
        const refKey = seen.has(item.key) ? item.key : 'bru-paper:' + p.id;
        if (refKey !== item.key) isolated.set(item.key,refKey);
        refs.set(refKey, { id: p.id, name: p.name, inversionBaked: true });
      }
      for (const [key, tones] of linked) {
        const raw = refs.get(key);
        raw.bruPaper = Array.from(tones, ([tone,hash]) => {
          const k = isolated.get(hash) || hash;
          return {tone,key:k,source:raw.id,id:refs.get(k).id};
        });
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
    function abrDualBlendName(brush, legacy) {
      const mode = brush.bruDualBlendMode;
      if (brush.source === 'bru' && Number.isInteger(brush._rawState?.bruDualBlendMode) &&
          mode !== brush._rawState.bruDualBlendMode && Number.isInteger(mode) && ir.DUAL_BLEND.BRU_NAMES[mode]) {
        return ir.DUAL_BLEND.BRU_NAMES[mode];
      }
      return ir.DUAL_BLEND.toAbrBlendName(
        brush.dualBlendMode,
        (brush.source === 'procreate' || brush.procreateDualBlendMode !== undefined) ? 'procreate' : brush.source,
        'hardMix', legacy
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

    // Real Photoshop TPL uses the sampled form of the same Brsh controls.
    // ABR compatibility adapters request sampling without the TPL flag.
    function nativeStampFrame(opts) {
      return (!opts._sampleComputedAbrTip && !opts._adobeToolPreset) ||
        (opts._sampleComputedAbrTip === true && opts._adobeToolPreset === true);
    }

    // In an unedited v8 fixed-paper Multiply pair, both parts follow the
    // same size slider. Equal f12 ceilings with different saved f8 positions
    // gave the same physical mask width. Never infer this from f8 alone.
    function fixedPaperFollowsPrimary(b, opts) {
      const sub = b.dualSubBrush, link = b.dualBrush, tip = b.dualTip;
      if (opts.fidelity === false || opts.bakeDualBlendLegacy || !nativeStampFrame(opts) ||
          opts.spacingOverride > 0 || b._pcScalar ||
          b._nativeArchiveBackup || b._procreateDualBridge || b._carriedProcreateGrain ||
          !sub?._rawState || !link?.enabled || link.blend !== 'multiply' || link.diameter !== sub.sizePx ||
          link.spacing !== sub.spacingPct || link.useScatter || link.count !== 1 || sub.scatterOn ||
          link.angle !== sub.angle || link.roundness !== sub.roundness || link.flip || link.flipX || link.flipY ||
          link.scatterOn || link.sizeJitterPct || link.angleJitterDeg || link.spacingJitterPct ||
          link.flipXJitter || link.flipYJitter || link.opacity !== sub.opacity || link.flowPct !== sub.flowPct ||
          sub.hasTexture || sub.opacity !== 1 || sub.flowPct !== 1 || sub.roundness !== 100 ||
          !tip?.rgba || !tip.raw?.length || tip.w !== tip.h || !(tip.w > 0 && tip.w <= 4096) ||
          !sub.oldTexId || sub.oldTexId !== sub._rawState.oldTexId ||
          !(b.maxSizePx > 0 && b.maxSizePx === sub.maxSizePx)) return false;
      for (const layer of [b, sub]) {
        if (layer.bruVersion !== 8 || layer._bruNativeSpacingFormula !== 1 ||
            layer.sizeJitterPct || layer.spacingJitterPct || layer.angleJitterDeg ||
            layer.flipX || layer.flipY || layer.flipXJitter || layer.flipYJitter ||
            layer.bruShapeRgbOpacity || layer.bruShapeInverted || layer.wetEdgesOn || layer.smudgeOn ||
            layer.roundnessJitterPct || layer.minSizeRatio !== 1 || !layer.pressureSize ||
            !(layer.sizePx > 0 && layer.sizePx <= layer.maxSizePx && layer._bruF136 > 0 &&
              Math.abs(layer.sizePx / layer.maxSizePx - layer._bruF136) < 1e-5) ||
            ['sizePx','maxSizePx','_bruF136','spacingPct','_bruNativeSpacingFormula','minSizeRatio',
              'pressureSize','angle','roundness','scatterOn','scatterPct','scatterCount','scatterBothAxes',
              'opacity','flowPct','hardness','pressureOpacity','pressureFlow']
              .some(k => layer[k] !== layer._rawState[k])) return false;
      }
      // The native embedded tip has no separate raw metadata. Check its
      // original PNG and all live references before replacing the diameter.
      if (sub.tip !== tip || link.tip && link.tip !== tip || util.md5(tip.raw) !== sub.oldTexId.toLowerCase()) return false;
      const original = png.decode(tip.raw);
      return !!original && original.width === tip.w && original.height === tip.h &&
        original.rgba.length === tip.rgba.length && original.rgba.every((v, i) => tip.rgba[i] === v);
    }

    function originalDabs(brush, dabs, opts, mybDyn) {
      return dabs && !brush.eraser && !brush.dualOn && !brush.hasTexture &&
        opts.pressure === undefined && opts.scatter === undefined && opts.scatterScale === undefined &&
        opts.opacity === undefined && opts.flowPct === undefined &&
        brush.pressureSize === dabs.pressureSize && brush.smudgeAmount === dabs.wet &&
        brush.hardness === dabs.hardness && brush.smudgeLength === dabs.smudgeLength &&
        brush.smudgeRadiusLog === dabs.smudgeRadiusLog &&
        brush.roundnessJitterPct === mybDyn?.roundnessJitterPct &&
        brush.dynamicsControlRoundness === mybDyn?.dynamicsControlRoundness &&
        !brush.flowJitterPct && brush.opacityJitterPct === mybDyn?.opacityJitterPct &&
        !!brush.smudgeOn === (dabs.wet > 0) && brush.opacity === dabs.opacity &&
        brush.scatterPct === dabs.scatter && !!brush.scatterOn === (dabs.scatter > 0.01) &&
        !brush.scatterBothAxes && !brush.sizeJitterPct && brush.flowPct === undefined;
    }

    // Procreate 5.4.15 shapeScatter is a half-range in multiples of π.
    // PS 27.2 angle jitter uses multiples of 2π per 100%, including
    // wrapped rotations above 50%. This is the primary axis in dual mode.
    function nativeProcreateAngleJitter(b, pc) {
      const before = b._rawNormalized;
      if (!before || !b.tip || !(b.angleJitterDeg > 0 && b.angleJitterDeg <= 360) ||
          ['angleJitterDeg','procreateRotationScatterPct','dynamicsControlAngle',
           'angleFollowStroke','bruRotationMode'].some(k => b[k] !== before[k])) return;
      const p = pc.validatedNativeParams(b._rawArchive);
      if (p?.version !== 4 || p.importedFromABR !== false || p.shapeRoll || p.shapeAzimuth ||
          p.shapeRandomise || p.shapeScatterRoll || ![0,1].includes(p.shapeRotation) ||
          Object.keys(p).some(k => k.startsWith('brushConv')) ||
          !(p.shapeScatter > 0 && p.shapeScatter <= 2) ||
          Math.abs(p.shapeScatter * 180 - b.angleJitterDeg) > .001) return;
      return b.angleJitterDeg / 3.6;
    }

    // A fixed CSP particle has its own angle and size. On PS 27.2 the two
    // low-coverage masks in Color Burn can erase all of these particles.
    // Keep the measured particle geometry and normalize the primary alpha
    // on a private copy. The original flow, opacity and paper still apply.
    function adobeSprayTip(source, opts) {
      if (source.source !== 'csp' || !source._cspStroke?.fixedSpray ||
          (opts._sampleComputedAbrTip && !opts._adobeToolPreset)) return source;
      const csp = isNode ? require('./csp.js') : root.BC.csp;
      const spray = csp.adobeFixedSpray(source,opts);
      if (!spray) return source;
      const rgba = new Uint8Array(source.tip.rgba);
      for (let i=3; i<rgba.length; i+=4) rgba[i] = Math.round(rgba[i] * 255 / spray.peak);
      return {...source, tip:{...source.tip,rgba},
        sizePx:spray.particle, spacingPct:spray.interval,
        // CSP keeps the particle size fixed while pen pressure varies the
        // spray area. PS scatter is a percentage of that fixed diameter.
        pressureSize:false, dynamicsControlSize:0, minSizeRatio:1, taperSize:0,
        dynamicsControlScatter:source.pressureSize ? 2 : 0,
        angle:90-spray.angle, angleFollowStroke:false, dynamicsControlAngle:0, angleJitterDeg:0,
        scatterCount:spray.count, scatterBothAxes:false, scatterPct:spray.area / spray.particle * 100,
        dualOn:false, dualBrush:undefined, dualSubBrush:undefined, dualTip:undefined};
    }

    // Use the centre as one reproducible phase. A fixed phase repeats on
    // every PS stamp, so preserve coverage at each original opacity instead
    // of applying the grain's average attenuation again along the stroke.
    function projectSecondaryGrain(mask, width, height, layer) {
      const tile = textureGray(layer); // already includes grain inversion
      // Scale the two axes together. A non-square mask crops the short
      // axis; a non-square paper repeats sooner along that axis.
      const size = Math.max(width,height), longest = Math.max(tile.w,tile.h);
      if (size * layer.textureScale * Math.min(tile.w,tile.h) / longest < 2) return;
      const tone = new Float64Array(256), mean = new Float64Array(256);
      const count = new Uint32Array(256), remainder = new Float64Array(256);
      const brightness = (layer.textureBrightness || 0) / 100;
      const contrast = 1 + (layer.textureContrast || 0) / 100;
      for (let i = 0; i < 256; i++) {
        const value = 127.5 + brightness * 255 + (i - 127.5) * contrast;
        tone[i] = Math.max(0, Math.min(255, value));
      }
      function coordinates(length, period) {
        const positions = new Uint32Array(length);
        for (let x = 0; x < length; x++) {
          const offset = (x + .5 + (size - length) / 2) / size - .5;
          const u = .5 + offset / layer.textureScale * (longest / period);
          positions[x] = Math.floor(period * (u - Math.floor(u)));
        }
        return positions;
      }
      const columns = coordinates(width,tile.w), rows = coordinates(height,tile.h);
      // A static PS sample cannot jitter its own texture depth. Approximate
      // a uniform reduction by its mean within the live floor/ceiling.
      // Ignore a stale floor above an explicitly lowered depth.
      const max = layer.textureDepth, min = layer.grainDepthMinimum, jitter = layer.grainDepthJitter;
      const meanDepth = min >= 0 && min < max && jitter > 0 && jitter <= 1
        ? max - (max - min) * jitter / 2 : max;
      // Only project the part that moves and scales with the tip. The
      // remaining canvas-relative contribution has no second pattern slot.
      const depth = meanDepth * layer.textureMovement * layer._params.textureZoom;
      const mode = layer.grainBlendMode;
      for (let pass = 0; pass < 2; pass++) {
        for (let y = 0, i = 0; y < height; y++) {
          const row = rows[y] * tile.w;
          for (let x = 0; x < width; x++, i++) {
            const a = mask[i];
            if (!a || a === 255) continue;
            const g = tone[tile.gray[row + columns[x]]];
            // Color Burn uses the grain as divisor, unlike Linear Burn.
            // Fully opaque samples were skipped above, so zero grain
            // always burns this partial coverage down to zero.
            const mixed = mode === 1 ? a * g / 255 : mode === 8 ? Math.max(0, a + g - 255)
              : g > 0 ? Math.max(0, 255 - (255 - a) * 255 / g) : 0;
            if (!pass) {
              mean[a] += mixed;
              count[a]++;
            } else {
              // The response lies in [0,a]. Headroom bounds the signed
              // change without clipping. Carry rounding within each level.
              const change = depth * (1 - a / 255) * (mixed - mean[a]) + remainder[a];
              const step = Math.round(change);
              mask[i] = a + step;
              remainder[a] = change - step;
            }
          }
        }
        if (!pass) for (let a = 1; a < 255; a++) if (count[a]) mean[a] /= count[a];
      }
    }

    function abrPackItem(source, i, names, opts) {
      // An unedited Photoshop sample can store its original aspect in
      // Procreate's roundness. Restore it only when the archive and pixels
      // still match, before applying the caller's requested changes.
      let originalRotation, originalInterpolation, variation, secondaryGrain, recursiveFlow, reducedDepth;
      if (source.source === 'procreate') {
        const pc = isNode ? require('./procreate.js') : root.BC.procreate;
        source = pc.resolveSecondaryEdits(source);
        if (!opts._sampleComputedAbrTip) variation = pc.restoredAbrVariation(source, opts);
        secondaryGrain = pc.adobeSecondaryGrain(source, opts);
        recursiveFlow = pc.adobeRecursiveFlow(source, opts);
        if (secondaryGrain) reducedDepth = pc.adobeReducedGrainDepth(source, opts);
        const linkedSize = pc.adobeLinkedSecondarySize(source, opts);
        if (linkedSize !== undefined) {
          source = {...source, dualBrush:{...source.dualBrush,diameter:linkedSize},
            dualSubBrush:{...source.dualSubBrush,sizePx:linkedSize}};
        }
        const allowTurn = opts.referenceFrame !== 'legacy' && !opts.forceRebuild && opts.fidelity !== false;
        source = pc.restoreAbrScatter(source, pc.restoreAbrSampleAspect(source, allowTurn, opts), opts);
        originalRotation = pc.restoredAbrRotation(source);
        if (allowTurn && originalRotation === undefined) originalRotation = nativeProcreateAngleJitter(source, pc);
        originalInterpolation = pc.restoredAbrInterpolation(source);
      } else if (source.source === 'ibispaint') {
        const ibis = isNode ? require('./ibispaint.js') : root.BC.ibispaint;
        originalRotation = ibis.restoredAbrRotation(source,opts);
      }
      source = adobeSprayTip(source,opts);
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
        for (const axis of ['Size', 'Opacity', 'Flow']) {
          const control = 'dynamicsControl' + axis, toggle = 'pressure' + axis;
          if (axis === 'Flow' && brush[toggle] === undefined) continue;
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
        pressureOpacity:['usePaintDynamics','opVr.bVTy'],pressureFlow:['usePaintDynamics','prVr.bVTy'],minSizeRatio:['minimumDiameter'],minOpacityRatio:['opVr.Mnm '],
        abrMinFlowRatio:['prVr.Mnm '],
        dynamicsControlSize:['useTipDynamics','szVr.bVTy'],dynamicsControlOpacity:['usePaintDynamics','opVr.bVTy'],
        sizeJitterPct:['useTipDynamics','szVr.jitter'],opacityJitterPct:['usePaintDynamics','opVr.jitter'],
        flowPct:['toolOptions.flow'],opacity:['toolOptions.Opct'],smoothingStrength:['toolOptions.Smoo','toolOptions.smoothing','toolOptions.smoothingValue'],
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
      const abrSpiked = isKritaSpikedTip(brush);
      let tipAngle = brush.angle;
      let ellipse, dabs;
      if (!tipImg && !computedMain) {
        // Angl/Rndn transform the finished sample. Only a spiked mask needs
        // its ratio before the angular folds (its exported Rndn is 100).
        const shape = { ...brush, angle: 0, roundness: abrSpiked ? brush.roundness : 100 };
        if (brush.source === 'krita') {
          const krita = isNode ? require('./krita.js') : root.BC.krita;
          tipImg = krita.gaussSampleTip(brush, 256, opts);
        }
        // Positive MyPaint dab angles turn clockwise in image coordinates.
        const mybDyn = brush.source === 'mypaint' ? source._mybParsedDyn : undefined;
        if (brush.source === 'mypaint' && brush.roundness < 100 && Number.isFinite(tipAngle)) {
          tipAngle = -tipAngle;
          const native = source._mybEllipse;
          if (native && opts.referenceFrame !== 'legacy' && opts.fidelity !== false &&
              brush.roundness === native.roundness && brush.angle === native.angle &&
              brush.dynamicsControlAngle === mybDyn?.dynamicsControlAngle &&
              brush.angleFollowStroke === mybDyn?.angleFollowStroke &&
              brush.angleJitterDeg === mybDyn?.angleJitterDeg) {
            ellipse = native;
            if (ellipse.follows) brush.dynamicsControlAngle = 6;
            if (!(opts.spacingOverride > 0) && brush.spacingPct === ellipse.spacingPct &&
                originalDabs(brush, source._mybAdobeDabs, opts, mybDyn)) {
              dabs = source._mybAdobeDabs;
              brush.opacityJitterPct = undefined;
              brush.roundnessJitterPct = undefined;
              brush.dynamicsControlRoundness = undefined;
              // PS cannot space samples below 1%. On dense tips
              // reduce the soft fringe in proportion to the lost overlap.
              const step = brush.spacingPct * ellipse.factor * dabs.step;
              if (!opts.allowSubOneSpacing && dabs.peakHardness !== undefined && step > 0 && step < 1)
                shape.hardness = 1 - (1 - dabs.peakHardness) * step;
            }
          }
        }
        if (!tipImg) tipImg = synthTip(shape, 256, opts);
      }
      // MyPaint → Adobe 路径的角度动态由 _mybEllipse / _mybRandomRadius 统一控制：
      // 未激活它们时（如 legacy/fidelity:false/换图/擦绘交替），不把 parseMyb 读出的默认角度动态漏写进 ABR。
      if (brush.source === 'mypaint' && source._mybParsedDyn && !ellipse) {
        const mybDyn = source._mybParsedDyn;
        if (brush.dynamicsControlAngle === mybDyn.dynamicsControlAngle) brush.dynamicsControlAngle = undefined;
        if (brush.angleFollowStroke === mybDyn.angleFollowStroke) brush.angleFollowStroke = undefined;
        if (brush.bruRotationMode === mybDyn.bruRotationMode) brush.bruRotationMode = undefined;
        if (brush.angleJitterDeg === mybDyn.angleJitterDeg) brush.angleJitterDeg = undefined;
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
      const blankWhiteTex = !!brush.hasTexture && !willUseRaw && isBlankWhiteTexture(brush);
      const effectiveHasTexture = !!brush.hasTexture && !blankWhiteTex;
      const patternRef = (effectiveHasTexture && (textureMode || willUseRaw) &&
        ((opts.patternRefs && opts.patternRefs.get(textureKey(brush))) || opts.patternRef)) || null;
      // A new brush can only enable an independent texture with a real PAT
      // reference. Native presets may still retain their original reference.
      const usePsTexture = effectiveHasTexture && (willUseRaw || (textureMode && !!patternRef));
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
      // The native Multiply pair was measured at two diameters. Its
      // paper repeats in canvas pixels, independent of stamp diameter.
      // A PAT keeps the full tile editable; a sampled-only brush gets
      // the corresponding central window, never a solid backing.
      const fixedPair = effectiveHasTexture && fixedBruTexture(source,opts);
      const fleckPair = effectiveHasTexture && bruBurnFleckPaper(source,opts);
      const burnPair = fleckPair || (effectiveHasTexture && bruBurnPaper(source,opts));
      // An external PAT identifier can name unrelated pixels. Only apply
      // the new channel mapping to the companion file emitted for this image.
      const boundPaper = (fixedPair || burnPair) && usePsTexture && patternRef?.inversionBaked &&
        opts.patternRefs?.get(textureKey(brush)) === patternRef;
      const softPair = burnPair && (boundPaper || !textureMode && !usePsTexture);
      if (softPair) {
        // The two verified missing-hardness families use different soft
        // footprints. A standalone ABR needs the corresponding paper window.
        // The PAT route leaves the full-size paper and the child editable.
        const side = Math.floor(Math.min(maxTip,2048,Math.max(256,boundPaper ? 0 : brush._grainRgba.w)));
        const soft = bruBurnPrimary(source,fleckPair,side,boundPaper ? undefined : brush.sizePx);
        if (soft) {
          w=h=side;
          rgba=soft.rgba;
          hasBakedPatternMask=!boundPaper;
        }
      }
      // Tool opacity is applied once in the destination. The native
      // source applies its unchanged opacity to both parts of this pair.
      const pairAlpha = (boundPaper || hasBakedPatternMask || fixedPair && !textureMode && !usePsTexture) &&
        opts.opacity == null && brush.opacity === source._rawState?.opacity &&
        brush.opacity > 0 && brush.opacity <= 1 ? brush.opacity*brush.opacity : undefined;
      // At full depth the BRU per-dab coverage is the entire sampled shape.
      // Only use this for a flattened tip. PAT has its own inversion and
      // tone controls and must remain separately editable when requested.
      if (!hasBakedPatternMask && effectiveHasTexture && !usePsTexture && !textureMode && brush.textureDepth === 1 &&
          usesBruDabTexture(brush, opts)) {
        const tex = textureGray({...brush, textureInverted:false});
        if (tex) {
          const extent = Math.ceil(Math.max(tex.w, tex.h, brush.sizePx || 0, brush.maxSizePx || 0));
          const side = Math.max(64, Math.min(Math.floor(maxTip), extent));
          const mask = fixedPair ? fixedBruMask(brush,side,brush.sizePx) : bruDabMask(tex, side, brush.textureScale);
          if (mask?.some(Boolean)) {
            w = h = side;
            rgba = new Uint8Array(w * h * 4).fill(255);
            for (let j = 0; j < mask.length; j++) rgba[4 * j + 3] = mask[j];
            hasBakedPatternMask = true;
          }
        }
      }
      if (!hasBakedPatternMask && effectiveHasTexture && !usePsTexture && !textureMode && opts.noTextureBake !== true && textureGray(brush)) {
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
      // Photoshop Size Fade ends at Minimum Diameter. A disabled pressure
      // axis supplies 100%, which would make an assigned fade stay constant.
      // Use the active end taper's size reduction only for that neutral floor.
      const endSize = fade.pen ? fade.pen.size : brush.taperSize;
      const endLength = fade.pen ? fade.pen.end : brush.taperEndLength;
      const bruFullMinSizeNoop = source.source === 'bru' && brush.minSizeRatio >= 0.999 && !brush.sizeJitterPct && opts.pressure === undefined;
      const taperFloor = !opts._sampleComputedAbrTip && (source.source === 'procreate' || source.source === 'bru') &&
        fade.sizeCtl === 1 && (source.pressureSize === false || bruFullMinSizeNoop) && brush.minSizeRatio === 1 &&
        opts.minSizeRatio === undefined && (source._rawNormalized?.minSizeRatio ?? 1) === 1 &&
        endLength > 0 && Number.isFinite(endSize) ? 1 - Math.min(1, endSize) : undefined;
      // A PS fade starts with the first stamp. Only a full-length pen tail
      // can justify fading opacity throughout the stroke. Preserve explicit
      // floors as well as pressure/tilt and the non-accumulating flow route.
      const opacityFloor = !opts._sampleComputedAbrTip && fade.pen?.end === 1 &&
        fade.opacityCtl === 1 && source.pressureOpacity === false && brush.minOpacityRatio === 1 &&
        opts.minOpacityRatio === undefined && source._rawNormalized?.minOpacityRatio === 1
        ? 1 - fade.pen.opacity : undefined;
      const resolvedDual = (brush.dualBrush || brush.dualSubBrush) ? resolveDualInfo(brush) : undefined;
      // Procreate retains only the numeric blend. Reconstruct the native
      // long ID for Adobe and the short alias for compatibility readers.
      const legacyPair = opts.referenceFrame === 'legacy' || opts.fidelity === false || !!opts.forceRebuild;
      const height = ir.DUAL_BLEND.ADOBE_LINEAR_HEIGHT;
      const bruHeight = brush.source === 'bru' && abrDualBlendName(brush, legacyPair) === height.name;
      const adobePair = !legacyPair && synthesizeDual && resolvedDual && (brush.source === 'procreate' || bruHeight) &&
        (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true);
      const isHeight = adobePair && (bruHeight || (brush.dualBlendMode === height.code &&
        brush._params?.dualBlendMode === height.code && brush._params.dualBlendModeExtended === height.code));
      const divide = adobePair && brush.dualBlendMode === 26;
      const dualBlend = isHeight ? height.name : divide ? 'blendDivide' : abrDualBlendName(brush, legacyPair);
      // PS 27.2 substitutes Color Burn for lBrn, LBrn, div and divide. Do not activate
      // Difference here. It deposits scattered secondary ink outside the main tip.
      if (adobePair && (dualBlend === 'linearBurn' || divide || brush.dualBlendMode === 20 || isHeight))
        resolvedDual._abrNativeBlendMode = dualBlend;
      const targetFrame = opts.referenceFrame !== 'legacy';
      const syncedPaper = targetFrame && fixedPair && (boundPaper || hasBakedPatternMask) && synthesizeDual &&
        fixedPaperFollowsPrimary(source, opts);
      if (syncedPaper) resolvedDual.diameter = brush.sizePx;
      // Bind the projected companion only when both IDs and the live
      // source settings agree. A missing title or shared group is immaterial.
      let matchedPaper;
      if ((syncedPaper || fleckPair && synthesizeDual) && boundPaper && !opts.patternRef && Array.isArray(patternRef.bruPaper)) {
        const tone = fleckPair ? fleckToneKey(source,opts,true) : fixedPaperToneKey(source,opts,true);
        const row = tone && patternRef.bruPaper.find(v => v.tone === tone && v.source === patternRef.id);
        const ref = row && opts.patternRefs.get(row.key);
        if (ref?.id && ref.inversionBaked && ref.id === row.id && ref.id !== patternRef.id)
          matchedPaper = ref;
      }
      // An explicit fixed secondary carries an absolute diameter in pixels.
      // Leave estimates for variable-size secondary tips on the legacy path.
      const secondary = brush.dualSubBrush;
      const fixedSampledDiameter = synthesizeDual && (brush.source === 'bru' || brush.source === 'procreate') &&
        secondary && !secondary.sizeJitterPct && Number.isFinite(secondary.sizePx) && secondary.sizePx > 0;
      // The iPad Grain panel stores Linear Burn as 8. PS 27.2 reads
      // LBrn as Height in the texture field, independent of the dual mode.
      const pcLinearGrain = brush.source === 'procreate' && usePsTexture && !legacyPair &&
        (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true) &&
        !brush.textureBlendMode && !source._params?.importedFromABR &&
        brush.grainBlendMode === 8 && source._params?.grainBlendMode === 8 &&
        source._params.grainBlendModeExtended === 8;
      if (!pcLinearGrain || brush.opacity !== source.opacity || brush.flowPct !== source.flowPct)
        recursiveFlow = undefined;
      const dualOpacity = undefined;
      const nativePose = source.source === 'abr' && brush.poseOn ? source._abrPoseOverrides : undefined;
      // Procreate 自动间距（0% 及浮点残差 <0.05%）物理约 4% 连续步进（无纹/纯白空白纹理压感线笔或小号实心单笔用 2%），避免被 ABR 钳位 1% 导致过密叠黑。
      let outSpacingPct = brush.spacingPct;
      const randomRadius = source.source === 'mypaint' && source._mybRandomRadius;
      const mybDyn2 = source.source === 'mypaint' ? source._mybParsedDyn : undefined;
      if (randomRadius && !source.tip && !brush.dualOn && !brush.hasTexture &&
          !brush.eraser && !brush.smudgeOn && !brush.sizeJitterPct && !brush.scatterBothAxes &&
          opts.fidelity !== false && opts.referenceFrame !== 'legacy' && opts.pressure === undefined &&
          opts.scatter === undefined && opts.scatterScale === undefined && !(opts.spacingOverride > 0) &&
          (randomRadius.roundness === undefined || (
            brush.roundness === randomRadius.originalRoundness && brush.angle === randomRadius.originalAngle &&
            (brush.angleJitterDeg === undefined || brush.angleJitterDeg === mybDyn2?.angleJitterDeg) &&
            (brush.dynamicsControlAngle === undefined || brush.dynamicsControlAngle === mybDyn2?.dynamicsControlAngle) &&
            (brush.angleFollowStroke === undefined || brush.angleFollowStroke === mybDyn2?.angleFollowStroke) &&
            (brush.roundnessJitterPct === undefined || brush.roundnessJitterPct === mybDyn2?.roundnessJitterPct) &&
            (brush.dynamicsControlRoundness === undefined || brush.dynamicsControlRoundness === mybDyn2?.dynamicsControlRoundness))) &&
          source.sizePx === randomRadius.size && outSpacingPct === randomRadius.pitch &&
          brush.minSizeRatio === randomRadius.minimum && brush.pressureSize === randomRadius.pressure &&
          brush.scatterPct === randomRadius.scatter && !!brush.scatterOn === (randomRadius.scatter > 0.01) &&
          brush.sizePx * randomRadius.scale <= 5000) {
        brush.sizePx *= randomRadius.scale;
        brush.sizeJitterPct = 100 * (1 - randomRadius.floor);
        brush.minSizeRatio = brush.pressureSize ? brush.minSizeRatio * randomRadius.floor : 0;
        brush.scatterPct = randomRadius.spread;
        brush.scatterOn = randomRadius.spread > .01;
        if (randomRadius.roundness !== undefined) {
          brush.roundness = randomRadius.roundness;
          brush.roundnessJitterPct = undefined;
          brush.dynamicsControlRoundness = undefined;
        }
        if (randomRadius.angleJitterPct !== undefined) brush.angleJitterDeg = randomRadius.angleJitterPct * 3.6;
        if (randomRadius.flow !== undefined && brush.flowPct === undefined &&
            !brush.flowJitterPct && (brush.opacityJitterPct === undefined || brush.opacityJitterPct === mybDyn2?.opacityJitterPct) &&
            brush.opacity === randomRadius.opacity && opts.flowPct === undefined && opts.opacity === undefined) {
          brush.flowPct = randomRadius.flow;
          brush.opacityJitterPct = undefined;
          if (randomRadius.ceiling !== undefined) brush.opacity = randomRadius.ceiling;
          if (!opts.allowSubOneSpacing && randomRadius.count && brush.hardness === randomRadius.hardness &&
              !(brush.scatterCount > 1) && !brush.countJitterPct && !brush.dynamicsControlCount &&
              brush.sizePx === source.sizePx * randomRadius.scale) {
            brush.scatterCount = randomRadius.count;
            brush.flowPct = randomRadius.groupFlow;
          }
        }
        outSpacingPct = randomRadius.step;
      }
      // Only shorten a mixed nib's pitch with a known heading or a
      // calibrated paint ceiling. Otherwise every extra dab adds ink.
      const mixedNib = brush.smudgeOn && !source._mybPureSmudge;
      if (ellipse && !(opts.spacingOverride > 0) && outSpacingPct === ellipse.spacingPct) {
        if (!mixedNib || ellipse.follows || dabs?.ceiling !== undefined)
          outSpacingPct *= ellipse.factor * (dabs ? dabs.step : 1);
        if (dabs) {
          if (dabs.spread !== undefined) brush.scatterPct = dabs.spread;
          if (dabs.roundness !== undefined) brush.roundness = dabs.roundness;
          if (!opts.allowSubOneSpacing && dabs.softWash && outSpacingPct > 0 && outSpacingPct < 1) {
            // Low-flow washes lose overlap below a pixel. Widen only the
            // short axis, within the bracket measured on rotating nibs.
            const px = outSpacingPct * brush.sizePx / 100;
            if (px > 0 && px < 1) brush.roundness *= Math.min(1.5, 1 / Math.sqrt(px));
          }
          if (dabs.flow !== undefined) brush.flowPct = dabs.flow;
          if (dabs.ceiling !== undefined) brush.opacity = dabs.ceiling;
        }
      }
      // R885–888 / R914 / R927 画世界 Pro 实测：f90/新旧引擎均按笔尖非透明有效内容跨度步进，
      // 而 Photoshop ABR 按整张笔尖图像的短边推进（roundness 两端对称抵消）。
      function bruVisibleSpanRatio(layer, tipImg) {
        if (!layer || layer._bruNativeSpacingFormula !== 1 || ![7, 8].includes(layer.bruVersion) ||
            layer.bruShapeInverted || layer.bruProceduralTip ||
            !tipImg?.rgba || !(tipImg.w > 0 && tipImg.h > 0) || tipImg.rgba.length !== tipImg.w * tipImg.h * 4) return 1;
        const { w: tw, h: th, rgba: px } = tipImg;
        const shortEdge = !!(layer.bruEngineNew || layer._bruShortStamp);
        let left = tw, right = -1, top = th, bottom = -1;
        for (let y = 0; y < th; y++) {
          const row = y * tw;
          let x = 0;
          while (x < tw && !px[4 * (row + x) + 3]) x++;
          if (x === tw) continue;
          if (y < top) top = y;
          bottom = y;
          if (x < left) left = x;
          for (let end = tw - 1; end > right; end--) {
            if (px[4 * (row + end) + 3]) { right = end; break; }
          }
          if (!shortEdge && left === 0 && right === tw - 1) break;
        }
        if (right < left) return 1;
        const visW = right - left + 1;
        return (shortEdge ? Math.min(visW, bottom - top + 1) : visW) / Math.max(tw, th);
      }
      // R885–888: convert the original stamp interval to Photoshop's
      // rasterized short side. Account for the output sample size cap.
      const stampPitch = targetFrame && (source.source === 'bru' &&
        (source.bruVersion === 8 || source.bruVersion === 7 && !source.bruEngineNew) ||
        source.source === 'procreate' && source._params?.brushConvBruStamp) &&
        nativeStampFrame(opts) && !opts.bakeDualBlendLegacy && outSpacingPct === source.spacingPct &&
        brush.sizePx > 0 && w > 0 && h > 0 && !computedMain
        ? (isNode ? require('./procreate.js') : root.BC.procreate).nativeBruStampPitch(source, opts) : undefined;
      if (stampPitch !== undefined) {
        const edge = Math.max(1, Math.round(brush.sizePx * Math.min(w,h) / Math.max(w,h)));
        outSpacingPct = Math.max(1, Math.min(1000, stampPitch * brush.sizePx / edge));
      } else if (targetFrame && source.source === 'bru' && opts.fidelity !== false &&
          nativeStampFrame(opts) && !opts.bakeDualBlendLegacy && !(opts.spacingOverride > 0) &&
          source._bruNativeSpacingFormula === 1 &&
          !source._nativeArchiveBackup && !source._pcScalar && !source._procreateDualBridge &&
          !source._carriedProcreateGrain && outSpacingPct === source.spacingPct &&
          outSpacingPct >= 20 &&
          (!source._rawState || source.spacingPct === source._rawState.spacingPct) &&
          (!source._rawState?._bruRgbStamp || (source._bruStampSpan > 0 && source._bruStampSpan < 1) ||
            source._rawState._bruRgbStamp === util.brushFingerprint({tip: source.tip})) &&
          !computedMain && w > 0 && h > 0 && source.tip?.rgba) {
        const span = (source._bruStampSpan > 0 && source._bruStampSpan < 1)
          ? source._bruStampSpan : bruVisibleSpanRatio(source, source.tip);
        const psShort = Math.min(w, h) / Math.max(w, h);
        if (span > 0.01 && span < psShort - 0.005) {
          outSpacingPct = Math.max(1, Math.min(1000, outSpacingPct * (span / psShort)));
        }
      }
      if (targetFrame && source.source === 'bru' && synthesizeDual && resolvedDual && source.dualSubBrush &&
          opts.fidelity !== false && nativeStampFrame(opts) && !opts.bakeDualBlendLegacy &&
          !(opts.spacingOverride > 0) && resolvedDual.spacing >= 20 &&
          source.dualSubBrush._bruNativeSpacingFormula === 1) {
        const subSrc = source.dualSubBrush;
        const subTip = subSrc.tip?.rgba ? subSrc.tip : (brush.dualTip?.rgba ? brush.dualTip : null);
        const subUnedited = !subSrc._rawState || subSrc.spacingPct === subSrc._rawState.spacingPct;
        const subTipUnedited = !subSrc._rawState?._bruRgbStamp || subSrc._rawState._bruRgbStamp === util.brushFingerprint({tip: subTip});
        if (subTip && subUnedited && subTipUnedited && !subSrc._nativeArchiveBackup && !subSrc._pcScalar && !subSrc._procreateDualBridge) {
          const subSpan = bruVisibleSpanRatio(subSrc, subTip);
          const subPsShort = Math.min(subTip.w, subTip.h) / Math.max(subTip.w, subTip.h);
          if (subSpan > 0.01 && subSpan < subPsShort - 0.005) {
            resolvedDual.spacing = Math.max(1, Math.min(1000, resolvedDual.spacing * (subSpan / subPsShort)));
          }
        }
      }
      // For the round procedural nib, the visible short side is the
      // nominal diameter times roundness. The sampled child keeps its step.
      if (syncedPaper && source.roundness > 0 && source.roundness < 100 &&
          outSpacingPct === source.spacingPct && outSpacingPct * source.roundness >= 100)
        outSpacingPct *= source.roundness / 100;
      // 补齐 Procreate 与画世界 Pro 的流量压感（PS 传递面板 prVr），显式关闭压感时保持关闭。
      // Procreate 均匀混合（renderingMaxTransfer=true）在一笔内不累加；若仅配置流量压感而无不透明度压感，
      // 改为映射到 PS 非累加不透明度压感（opVr），避免真实 PS 密集落印叠成死黑。
      // An explicit Photoshop minimum replaces the floor, not the active
      // pressure axis. A floor on its own cannot enable pressure.
      const floorOverride = brush.abrMinFlowRatio;
      const validFloor = floorOverride === undefined ||
        (Number.isFinite(floorOverride) && floorOverride >= 0 && floorOverride <= 1);
      const mappedFlow = opts.pressure !== false && validFloor &&
        ['krita','csp','mtd','gopaint','gdyn'].includes(source.source)
        ? ir.flowResponse(brush)?.gain : undefined;
      const pcFlowTransfer = source.source === 'procreate' && opts.pressure !== false && brush.pressureFlow !== false &&
        brush.dynamicsControlFlow === undefined && brush.abrMinFlowRatio === undefined &&
        Number(brush._params?.dynamicsPressureOpacityTransfer) >= 0.05
        ? Math.min(1, Number(brush._params.dynamicsPressureOpacityTransfer)) : 0;
      const pcMaxTransferFlowAsOpacity = pcFlowTransfer > 0 && brush._params?.renderingMaxTransfer === true &&
        !brush.pressureOpacity && brush.dynamicsControlOpacity === undefined;
      const nativeFlow = ir.bruFlowTransfer(brush, 'primary');
      const bruFlowPress = source.source === 'bru' && opts.pressure !== false &&
        brush.pressureFlow !== false && brush.abrMinFlowRatio === undefined &&
        (nativeFlow ? nativeFlow.gain > 0 :
          brush.pressureOpacity === true && brush.dynamicsControlFlow === undefined &&
          Number.isFinite(brush.minFlowRatio) && brush.minFlowRatio < 0.99 &&
          (brush.bruPressureFlowInfluence === undefined || brush.bruPressureFlowInfluence > 0));
      // GoPaint derives this switch from a signed slider on import.
      // An edited zero, inverse or invalid slider must not fall through
      // to full pressure. Keep a manually changed control or enable flag.
      const staleGoFlow = source.source === 'gopaint' && brush.gopaintPropBase?.dynamicsControlFlow === 2 &&
        brush.pressureFlow !== true && !(mappedFlow > 0);
      const flatBruFlow = nativeFlow?.gain === 0 && brush.abrMinFlowRatio === undefined;
      const outFlowControl = (opts.pressure === false || brush.pressureFlow === false || staleGoFlow || flatBruFlow) &&
          brush.dynamicsControlFlow === 2 ? 0
        : (brush.dynamicsControlFlow !== undefined ? brush.dynamicsControlFlow
          : (((pcFlowTransfer > 0 && !pcMaxTransferFlowAsOpacity) || mappedFlow > 0 || bruFlowPress) ? 2 : undefined));
      // Other layouts can use the raw minimum as a fraction only at full
      // flow or a zero floor. Keep their existing descriptor fallback.
      const gain = brush.bruPressureFlowInfluence;
      const bruFlowFloor = nativeFlow ? 1 - nativeFlow.gain :
        bruFlowPress && (brush.flowPct === 1 || brush.minFlowRatio === 0) &&
        Number.isFinite(gain) && gain > 0 && gain < 100
        ? 1 - (1 - brush.minFlowRatio) * gain / 100 : brush.minFlowRatio;
      const outMinFlowRatio = brush.abrMinFlowRatio !== undefined ? brush.abrMinFlowRatio
        : mappedFlow > 0 ? 1 - mappedFlow
        : ((pcFlowTransfer > 0 && !pcMaxTransferFlowAsOpacity) ? Math.max(0, Math.min(1, 1 - pcFlowTransfer))
          : (bruFlowPress ? Math.max(0, Math.min(1, bruFlowFloor)) : undefined));
      const bruFlowOnly = nativeFlow ? nativeFlow.flowOnly : bruFlowPress && brush.dynamicsControlOpacity === undefined &&
        Number.isFinite(brush.minOpacityRatio) && brush.minOpacityRatio >= 0.99;
      // Procreate 压力不透明度幅度（0..1）等价于 PS 最小不透明度下限 1 - pOp * (1 - minOpacity)。
      const pcPressOpAmount = source.source === 'procreate' && opts.pressure !== false &&
        brush.pressureOpacity === true && brush.dynamicsControlOpacity === undefined &&
        Number(brush._params?.dynamicsPressureOpacity) > 0 && Number(brush._params?.dynamicsPressureOpacity) < 1
        ? Number(brush._params.dynamicsPressureOpacity) : 0;
      // PS clVr has one input and one jitter slider. Keep pressure first,
      // then use tilt when pressure is disabled or absent.
      const pcColor = source.source === 'procreate' && brush._params;
      const pcInput = pcColor && brush.colorDynamicsOn !== false && brush.dynamicsControlColor === undefined;
      const pcPressure = pcInput && opts.pressure !== false && pcColor.dynamicsPressureSecondaryColor > 0.01;
      const pcTilt = pcInput && !pcPressure && pcColor.dynamicsTiltSecondaryColor > 0.01;
      const pcRange = pcPressure ? pcColor.dynamicsPressureSecondaryColor : pcTilt ? pcColor.dynamicsTiltSecondaryColor : 0;
      // Compare the two sliders in UI units. An edited value already uses those units.
      const pcJitter = pcColor && pcColor.jitterStrokeSecondary > 0.001 &&
        brush._rawNormalized && brush.colorJitterFgBg === brush._rawNormalized.colorJitterFgBg
        ? Math.max(ir.canonicalSecondary(pcColor.jitterSecondary), ir.secondaryToProcreate(pcColor.jitterStrokeSecondary))
        : brush.colorJitterFgBg;
      // 固定画布纹理关闭「为每个笔尖设置纹理」(TxtC=false)，避免每印重复叠糊。
      // A CSP native paper can supply a texture mode and per-plot switch
      // only while its linked pixels and mode agree with the parsed layer.
      const cspPaper = usePsTexture && (brush.source === 'csp' || brush.source === 'mtd') &&
        brush._patternPixels && brush._cspNativeTexture?.pixels === brush._patternPixels &&
        brush.textureBlendMode !== undefined &&
        ir.cspTextureToAbr(brush._cspNativeTexture.params?.TextureCompositeMode) === brush.textureBlendMode
        ? brush._cspNativeTexture.params : null;
      const rollScale = targetFrame && usePsTexture ? rollingPaperScale(brush) : undefined;
      let outTextureCoverage = brush.source === 'abr' ? brush.abrTextureCoverage
        : (fixedPair || burnPair) && usePsTexture ? false
        : brush.source === 'bru' ? !!brush.bruTexturePerTip
        : cspPaper?.TextureForPlot !== undefined ? cspPaper.TextureForPlot === 1
        : rollScale !== undefined ? false
        : brush.source === 'procreate' && brush._params?.textureApplication !== undefined
          ? Number(brush._params.textureApplication) !== 1 : undefined;
      // Procreate 纹理缩放按实际画布参考周期换算至 PS 图案像素百分比（含 0% 下限 0.05；兼容无 _params 或极小占位图测试）。
      const grainMode = brush.textureBlendMode ?? ir.bruGrainName(brush) ?? (brush.source === 'procreate'
        ? ir.procreateGrainName(brush.grainBlendMode) : undefined);
      let outTextureScale = brush.textureScale, restoredPaperBlend;
      if (source.source === 'procreate' && usePsTexture && brush._params &&
          Number.isFinite(brush.textureScale) && brush.textureScale >= 0) {
        const tg = textureGray(brush);
        if (tg && tg.w >= 64) {
          const isTexFixed = Number(brush._params.textureApplication) === 1;
          const effPcScale = Math.max(0.05, brush.textureScale);
          let patternScale = isTexFixed ? canvasPaperScale(tg.w, effPcScale, targetFrame ? brush : undefined)
            : rollScale ?? (Math.max(48, Math.min(256, brush.sizePx || 100)) * effPcScale / tg.w);
          // A caller-supplied fallback ID need not point at the same pixels.
          if (brush._params.importedFromABR && patternRef?.inversionBaked &&
              opts.patternRefs?.get(textureKey(brush)) === patternRef) {
            const pc = isNode ? require('./procreate.js') : root.BC.procreate;
            const restored = (!opts._sampleComputedAbrTip && pc.restoredAbrTile(brush,opts)) || pc.restoredAbrSamplePaper(brush,opts);
            restoredPaperBlend = restored?.blend;
            if (restored?.stamp) outTextureCoverage = true;
            patternScale = restored?.scale ?? (isTexFixed ? pc.restoredAbrPaperScale(brush,opts) : undefined) ?? patternScale;
          }
          outTextureScale = Math.max(0.01, Math.min(10, patternScale));
        }
      }
      let spread = brush.source === 'krita' ? ir.directionalMaskScatter(brush, opts) : undefined;
      if (brush.source === 'procreate' && brush.scatterOn && brush.scatterPct > 0 &&
          !brush._params?.brushConvAbrAspect && !brush._params?.brushConvAbrScatter &&
          !brush._params?.brushConvAbrVariation &&
          opts.referenceFrame !== 'legacy' && opts.fidelity !== false && !opts.forceRebuild &&
          opts.scatter === undefined && opts.scatterScale === undefined &&
          (!source._rawNormalized || brush.scatterPct === source._rawNormalized.scatterPct)) {
        const pc = isNode ? require('./procreate.js') : root.BC.procreate;
        // Same verified single lateral stamp as the sparse pitch conversion.
        // Procreate's one-sided radius R has RMS offset R/sqrt(6) for
        // U*sin(theta). PS uses a uniform full span S, RMS S/sqrt(12).
        // Match RMS without doubling the span or adding along-path jitter.
        if (brush.spacingPct > 100 && !brush.dynamicsControlScatter && !brush.dynamicsControlCount &&
            pc.sparseLateralPitchPx(brush, opts) && brush.scatterPct <= 1000 / Math.SQRT2) {
          spread = Math.SQRT2 * brush.scatterPct;
        } else {
          // Procreate plotJitter 读出为单侧半宽，Photoshop scatterPct 为双侧全宽（对称逆变换）。
          spread = Math.min(1000, brush.scatterPct * 2);
        }
      }
      // R837 iPad Procreate 5.4.15 + R841/R918 PS 27.2.0 通用物理步距投影：
      // Procreate 固定物理步距为 (plotSpacing + 1.5/256)*(√2*D*rd + 1) + 0.5；
      // Photoshop 按 D * shortRatio * rd * jitterMean * (spacingPct/100) 推进。
      // 对所有未手改、未走往返恢复的原生 Procreate 主/副笔统一做闭式物理换算（含 plotSpacing=0 与随机大小抖动）。
      const baseSize = source._rawNormalized, native = source._params;
      const randomOnly = !opts._sampleComputedAbrTip && source.source === 'procreate' &&
        variation?.floor === undefined && !pressureSizeOn(brush) &&
        !brush.tiltSizeDyn && !brush.dynamicsControlSize && fade.sizeCtl === undefined &&
        brush.minSizeRatio === 1 && source._rawNormalized?.minSizeRatio === 1 && brush.sizeJitterPct > 0 &&
        opts.referenceFrame !== 'legacy' && opts.fidelity !== false && !opts.forceRebuild;
      const outMinSizeRatio = variation?.floor !== undefined ? variation.floor
        : taperFloor !== undefined ? taperFloor
        : randomOnly ? 0
        : !pressureSizeOn(brush) && brush.tiltSizeDyn > 0
          ? Math.min(brush.minSizeRatio === undefined ? 1 : brush.minSizeRatio, 1 - Math.min(1, brush.tiltSizeDyn))
          : source.source === 'abr' && Number.isFinite(source._abrSizeFloor) && !before.dynamicsControlSize &&
            brush.minSizeRatio === before.minSizeRatio ? source._abrSizeFloor : brush.minSizeRatio;
      const hasBrushConvMarker = p => !!p && Object.keys(p).some(k => /^brushConv/i.test(k));
      if (source.source === 'procreate' && targetFrame && opts.fidelity !== false && !opts.forceRebuild &&
          !(opts.spacingOverride > 0) && !variation && !source._bruExtra && !source._nativeArchiveBackup &&
          native && Number.isFinite(native.plotSpacing) && native.plotSpacing >= 0 &&
          !hasBrushConvMarker(native) &&
          !(native.importedFromABR && w > 0 && h > 0 && w !== h) &&
          !native.plotSpacingSpeed && !native.plotSpacingJitter &&
          outSpacingPct === source.spacingPct && brush.sizePx > 0 &&
          Math.abs(native.plotSpacing * 100 * Math.SQRT2 - outSpacingPct) < 0.01 &&
          (!baseSize || (source.spacingPct === baseSize.spacingPct && source.roundness === baseSize.roundness))) {
        const rd = Math.max(0.05, Math.min(1, (brush.roundness === undefined ? 100 : brush.roundness) / 100));
        const shortRatio = (!computedMain && w > 0 && h > 0) ? Math.min(w, h) / Math.max(w, h) : 1;
        const effFloor = Math.max(0, Math.min(1, outMinSizeRatio === undefined ? 0 : outMinSizeRatio));
        const stats = brush.sizeJitterPct > 0 ? ir.abrDabVariation(brush.sizeJitterPct, effFloor) : null;
        const jitterMean = stats && stats.mean > 0 ? stats.mean : 1;
        const physPx = ir.procreateAdvance(brush.sizePx * rd, native.plotSpacing);
        const pitch = 100 * physPx / (brush.sizePx * shortRatio * rd * jitterMean);
        if (Number.isFinite(pitch) && pitch > 0) outSpacingPct = Math.max(1, Math.min(1000, pitch));
      }
      if (source.source === 'procreate' && synthesizeDual && resolvedDual && source.dualSubBrush &&
          targetFrame && opts.fidelity !== false && !opts.forceRebuild && !(opts.spacingOverride > 0)) {
        const subSrc = source.dualSubBrush, subNative = subSrc._params;
        if (subNative && Number.isFinite(subNative.plotSpacing) && subNative.plotSpacing >= 0 &&
            !hasBrushConvMarker(native) && !hasBrushConvMarker(subNative) &&
            !subNative.plotSpacingSpeed && !subNative.plotSpacingJitter && !subSrc._bruExtra &&
            (!subSrc._rawNormalized || subSrc.spacingPct === subSrc._rawNormalized.spacingPct) &&
            Math.abs(subNative.plotSpacing * 100 * Math.SQRT2 - resolvedDual.spacing) < 0.01) {
          const subD = resolvedDual.diameter > 0 ? resolvedDual.diameter : brush.sizePx;
          const subRd = Math.max(0.05, Math.min(1, (resolvedDual.roundness === undefined ? 100 : resolvedDual.roundness) / 100));
          const subTip = brush.dualTip;
          const subShort = (subTip && subTip.w > 0 && subTip.h > 0) ? Math.min(subTip.w, subTip.h) / Math.max(subTip.w, subTip.h) : 1;
          const subPitch = 100 * ir.procreateAdvance(subD * subRd, subNative.plotSpacing) / (subD * subShort * subRd);
          if (Number.isFinite(subPitch) && subPitch > 0) resolvedDual.spacing = Math.max(1, Math.min(1000, subPitch));
        }
      }
      // 缺 _params.plotSpacing 或 legacy 模式下的自动间距兜底（0% 及浮点残差 <0.05%）。
      if (source.source === 'procreate' && !(opts.spacingOverride > 0) && outSpacingPct >= 0 && outSpacingPct < 0.05) {
        const blankTex = !effectiveHasTexture;
        let denseLine = !brush.dualOn && !brush.scatterOn && !(brush.scatterCount > 1) &&
          blankTex && (brush.pressureSize || brush.pressureOpacity);
        if (!denseLine && brush.sizePx > 0 && brush.sizePx <= 16 && !brush.dualOn && !brush.scatterOn &&
            !(brush.scatterCount > 1) && rgba && w > 0 && h > 0 && rgba.length === w * h * 4) {
          let solid = 0;
          for (let k = 3; k < rgba.length; k += 4) if (rgba[k] >= 192) solid++;
          if (solid >= w * h * 0.25) denseLine = true;
        }
        outSpacingPct = denseLine ? 2 : 4;
      }
      return ({
        name: name, w: w, h: h, gray: tipImg ? abr.maskFromRGBA(rgba) : undefined,
        computedMain: computedMain,
        nativeAbrMainInterpolate: source.source === 'abr' && !tipChanged ? source._abrSampledMainInterpolate : originalInterpolation,
        nativeAbrDualInterpolate: source.source === 'abr' && !dualTipChanged && !brush.dualSubBrush ? source._abrSampledDualInterpolate : undefined,
        nativeAbrUseBrushSize: source.source === 'abr' ? source._abrUseBrushSize : undefined,
        sizePx: brush.sizePx, spacingPct: variation?.spacing ?? outSpacingPct,
        angle: tipAngle, roundness: abrSpiked ? 100 : brush.roundness,
        flipY: !!opts.abrFlipY,
        brushFlipX: !!brush.flipX,
        brushFlipY: !!brush.flipY,
        flipXJitter: !!brush.flipXJitter,
        flipYJitter: !!brush.flipYJitter,
        pressureSize: pressureSizeOn(brush) && !(source.source === 'bru' && brush.minSizeRatio >= 0.999 && !brush.sizeJitterPct && opts.pressure === undefined),
        pressureOpacity: (!!brush.pressureOpacity && !bruFlowOnly) || pcMaxTransferFlowAsOpacity,
        dynamicsControlSize: variation?.control !== undefined ? variation.control : fade.sizeCtl !== undefined ? fade.sizeCtl : (brush.dynamicsControlSize == null ? (pressureSizeOn(brush) && !(source.source === 'bru' && brush.minSizeRatio >= 0.999 && !brush.sizeJitterPct && opts.pressure === undefined) ? 2 : (brush.tiltSizeDyn > 0 ? 3 : 0)) : brush.dynamicsControlSize),
        dynamicsControlOpacity: bruFlowOnly ? 0 : (pcMaxTransferFlowAsOpacity ? 2 : (fade.opacityCtl !== undefined ? fade.opacityCtl : (brush.dynamicsControlOpacity == null ? (brush.pressureOpacity ? 2 : (brush.tiltOpacityDyn > 0 ? 3 : 0)) : brush.dynamicsControlOpacity))),
        dynamicsControlAngle: variation?.angleControl ?? (brush.dynamicsControlAngle === undefined
          ? (brush.bruRotationMode === 1 && !brush._bruModernRotationOff ? 6
            : brush.bruRotationMode === 2 ? 5
            : brush.bruRotationMode === 3 ? (opts.pressure === false ? 0 : 2)
            : brush.bruRotationMode === 4 ? 4
            : brush.angleFollowStroke === true && brush.bruRotationMode !== 0 ? 6
            : (brush.tiltAngleDyn > 0 ? 3 : undefined))
          : brush.dynamicsControlAngle),
        dynamicsControlRoundness: variation?.roundControl ?? (brush.dynamicsControlRoundness === undefined
          ? (opts.pressure !== false && brush.roundnessDynamics !== undefined && brush.roundnessDynamics < 0.99 ? 2
            : (brush.tiltRoundnessDyn > 0 ? 3 : undefined))
          : brush.dynamicsControlRoundness),
        dynamicsControlScatter: variation?.spreadControl ?? (brush.dynamicsControlScatter === undefined
          ? (brush.scatterOn && (brush.tiltSpreadDyn || 0) > 0.01 ? 3 : undefined)
          : brush.dynamicsControlScatter),
        dynamicsControlCount: variation?.countControl ?? brush.dynamicsControlCount,
        dynamicsControlFlow: outFlowControl,
        dynamicsFadeSteps: (fade.sizeSteps !== undefined || fade.opacitySteps !== undefined)
          ? Object.assign({}, brush.dynamicsFadeSteps,
              fade.sizeSteps !== undefined ? { size: fade.sizeSteps } : null,
              fade.opacitySteps !== undefined ? { opacity: fade.opacitySteps } : null)
          : brush.dynamicsFadeSteps,
        smoothingStrength: brush.smoothingStrength,
        abrCanvasBlend: (function () {
          const canon = ir && ir.CANVAS_BLEND ? ir.CANVAS_BLEND.fromBrush(brush) : undefined;
          if (!canon || canon === 'normal') return undefined;
          const psCode = ir.CANVAS_BLEND.toPhotoshop(canon);
          return psCode && psCode !== 'Nrml' ? psCode : undefined;
        })(),
        nativeAbrToolSmoothing: source.source === 'abr' && brush.smoothingStrength === before.smoothingStrength &&
          (!source._abrToolSmoothing?.onlySwitch ||
            (source.sourceFormat !== 'tpl' && (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true)))
          ? source._abrToolSmoothing : undefined,
        nativeAbrBrushProjection: source.source === 'abr' && source._abrNativeProjection === true,
        nativeAbrSmudgeTool: nativeSmudge,
        // A no-pigment blender needs Photoshop's Smudge Tool, not a paint dab.
        adobeMyPaintSmudge: pureMyPaintSmudge(source,brush,opts),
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
        minSizeRatio: outMinSizeRatio,
        minOpacityRatio: pcMaxTransferFlowAsOpacity
          ? Math.max(0, Math.min(1, 1 - pcFlowTransfer))
          : opacityFloor !== undefined ? opacityFloor : (pcPressOpAmount > 0
            ? Math.max(0, Math.min(1, 1 - pcPressOpAmount * (1 - Math.max(0, Math.min(1, brush.minOpacityRatio === undefined ? 0 : brush.minOpacityRatio)))))
            : (!brush.pressureOpacity && brush.tiltOpacityDyn > 0
              ? Math.min(brush.minOpacityRatio === undefined ? 1 : brush.minOpacityRatio, 1 - Math.min(1, brush.tiltOpacityDyn))
              : source.source === 'abr' && !before.dynamicsControlOpacity && brush.minOpacityRatio === before.minOpacityRatio
                ? (source._abrOpacityFloor === undefined ? 0 : source._abrOpacityFloor) : brush.minOpacityRatio)),
        abrMinFlowRatio: outMinFlowRatio,
        // ABR uses percent. Preserve native descriptors and explicit legacy
        // percentages. The other calibrated sources use angular ranges.
        angleJitterDeg: ellipse ? ellipse.jitterPct : originalRotation !== undefined ? originalRotation :
          (['sai2','procreate','bru','gopaint','csp','mtd','krita','ibispaint','prbr','infpainter','mypaint'].includes(brush.source))
          ? Math.min(100, ir.rotationHalfRange(brush) / 3.6) : (brush.angleJitterDeg || 0),
        sizeJitterPct: variation?.jitter ?? (brush.sizeJitterPct || 0),
        flowJitterPct: brush.flowJitterPct || 0,
        countJitterPct: variation?.quantityJitter ?? (brush.countJitterPct || 0),
        scatterOn: !!brush.scatterOn,
        scatterPct: variation?.spread ?? spread ?? (brush.scatterPct || 0),
        scatterBothAxes: !!brush.scatterBothAxes,
        scatterCount: variation?.quantity ?? (brush.scatterCount || 1),
        flowPct: recursiveFlow ?? (brush.flowPct === undefined ? 1 : brush.flowPct),
        opacityPct: recursiveFlow !== undefined ? 1 : (pairAlpha ?? dualOpacity ?? brush.opacity ?? 1),
        dualUuid: synthesizeDual ? genUuid() : (dualChanged && brush.dualBrush ? brush.dualBrush.uuid : undefined),
        dualGray: synthesizeDual ? (function () {
          let t2 = brush.dualTip;
          if (t2 && !t2.rgba && t2.data) {
            const gray = util.tipGray8(t2);
            const rgba = new Uint8Array(t2.w * t2.h * 4);
            for (let i = 0; i < t2.w * t2.h; i++) {
              rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = gray[i];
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
          const mask = abr.maskFromRGBA(rgba2);
          if (secondaryGrain) projectSecondaryGrain(mask, w2, h2, secondaryGrain);
          // CSP 的 DualFlow 在模型里借用副笔 opacity。正片叠底是线性遮罩，
          // 只在独立副采样里计一次。颜色加深等非线性模式直接缩放可能整笔无墨。
          const density = resolvedDual?.opacity;
          if (['csp', 'mtd', 'csp-decrypted'].includes(brush.source) && dualBlend === 'multiply' &&
              Number.isFinite(density) && density >= 0 && density < 1) {
            for (let j = 0; j < mask.length; j++) mask[j] = Math.round(mask[j] * density);
          }
          return mask;
        })() : undefined,
        dualW: synthesizeDual ? (dualCap.w || (brush.dualTip && brush.dualTip.w)) : undefined,
        dualH: synthesizeDual ? (dualCap.h || (brush.dualTip && brush.dualTip.h)) : undefined,
        dualDiameter: resolvedDual && resolvedDual.diameter ? resolvedDual.diameter : undefined,
        dualBlend,
        adobeDualBlendCodes: source.source !== 'abr' && (!opts._sampleComputedAbrTip || opts._adobeToolPreset === true),
        dualName: (brush.dualBrush && brush.dualBrush.name) || ((brush.name || 'brush') + ' 2'),
        dualInfo: resolvedDual && fixedSampledDiameter ? {...resolvedDual, fixedSampledDiameter:true} : resolvedDual,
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
        colorDynamicsOn: !!brush.colorDynamicsOn || pcRange > 0 ||
          (opts.pressure !== false && (brush.source === 'bru' || brush.source === 'gopaint') && Number(brush.colorPressureSecondary) > 0),
        colorJitterFgBg: pcJitter,
        /* 第262轮：颜色动态控制源/最小值透传（abr.js 写侧 clVr 的 bVTy/Mnm 回填用） */
        dynamicsControlColor: brush.dynamicsControlColor !== undefined ? brush.dynamicsControlColor
          : pcTilt ? 3 : (pcPressure || (opts.pressure !== false && (brush.source === 'bru' || brush.source === 'gopaint') && Number(brush.colorPressureSecondary) > 0) ? 2 : undefined),
        colorMinRatio: brush.colorMinRatio !== undefined ? brush.colorMinRatio
          : (pcRange > 0 ? Math.max(0, 1 - pcRange)
            : (opts.pressure !== false && (brush.source === 'bru' || brush.source === 'gopaint') && Number(brush.colorPressureSecondary) > 0
                ? (Number.isFinite(brush.bruColorMinPressure) ? Math.max(0, Math.min(1, brush.bruColorMinPressure))
                    : Math.max(0, Math.min(1, 1 - Math.min(1, Number(brush.colorPressureSecondary))))) : undefined)),
        colorPerTip: brush.colorPerTip,
        colorJitterHue: brush.colorJitterHue,
        colorJitterSat: brush.colorJitterSat,
        colorJitterVal: brush.colorJitterVal,
        colorJitterPurity: brush.colorJitterPurity,
        psTexture: usePsTexture,
        patternRef: matchedPaper || patternRef,
        hasBakedPatternMask,
        abrTextureCoverage: outTextureCoverage,
        nativeAbrTextureMode: pcLinearGrain || !!cspPaper || !!restoredPaperBlend ||
          (brush.source === 'bru' && !matchedPaper && !burnPair && ir.hasNativeAbrTextureModeId(grainMode)) ||
          (brush.source === 'abr' && brush._abrNativeTextureMode === true) ||
          (ir.hasNativeAbrTextureModeId(grainMode) && (
            (brush.source === 'procreate' && grainMode === ir.procreateGrainName(brush.grainBlendMode)) ||
            (brush.source === 'gopaint' && grainMode === ir.goGrainName(brush.gopaintProps?.grainBlendMode)) ||
            (brush.source === 'krita' && ir.abrTextureToKrita(grainMode) !== undefined))),
        // The verified BRU burn pairs sample dark areas of raw, unflipped
        // paper. Photoshop samples light areas unless Invert is on. Source
        // f123 sets the depth of this mask, rather than its remaining white.
        textureDepth: boundPaper && burnPair ? (fleckPair ? 1 : source._rawState.textureDepth) :
          (pcLinearGrain ? reducedDepth ?? brush.textureDepth : brush.textureDepth),
        grainDepthMinimum: brush.grainDepthMinimum,
        grainDepthJitter: brush.grainDepthJitter,
        dynamicsControlTextureDepth: brush.dynamicsControlTextureDepth,
        textureScale: outTextureScale,
        // InvT reverses the raw paper in the matched Color Burn branch.
        // Its brightness offset is applied on the opposite side of InvT.
        textureBrightness: matchedPaper ? 0 : boundPaper && Number.isFinite(brush.textureBrightness) &&
          brush.textureBrightness !== 51 && (fixedPair || (targetFrame && burnPair && !fleckPair &&
          nativeStampFrame(opts) && !source._pcScalar &&
          brush.textureBrightness === source.textureBrightness))
          ? -Math.round(brush.textureBrightness)
          : brush.source === 'bru'
          ? ((brush.textureBrightness === undefined || brush.textureBrightness === 51) ? 0 : Math.round(brush.textureBrightness))
          : brush.textureBrightness,
        textureContrast: matchedPaper ? 0 : brush.source === 'bru'
          ? ((brush._bruContrastAbsent || brush.textureContrast === undefined || brush.textureContrast === 100) ? 0 : Math.round(brush.textureContrast))
          : brush.textureContrast,
        textureBlendMode: (function () {
          if (brush.textureBlendMode) return brush.textureBlendMode;
          if (restoredPaperBlend) return restoredPaperBlend;
          if (pcLinearGrain) return 'linearBurn';
          if (brush.source === 'bru') {
            if (matchedPaper || burnPair || (usePsTexture && faintHeightTip(brush, opts))) return 'Mltp';
            return grainMode || 'Mltp';
          }
          // Keep the legacy short ID outside the calibrated linearBurn branch above.
          return grainMode === 'linearBurn' ? 'LBrn' : grainMode;
        })(),
        textureEnabled: effectiveHasTexture,
        // PatternRef 里的 .pat 已经烘入了“是否需要反转”（inversionBaked），所以只要引用了它，
        // InvT 就必须是 false；否则 PS 会把已反转的图案再反转一次，纹理回到未反转原貌。
        // 以前多了 !willUseRaw 前置，只修了非 raw 重建路径，漏了 raw 源「改了参数→走重建」的兄弟路径（#260）。
        textureInverted: boundPaper && burnPair ? true : effectiveTextureInverted,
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
      // makePatternFile([]) intentionally generates a sample PAT.
      // A TPL must carry only real material used by the selected tools.
      const textured=[];
      let missing=0;
      if (opts.noTextureBake !== true) for (const b of brushList) {
        if (!b.hasTexture) continue;
        const tile=textureGray(b);
        if (!tile) missing++;
        else if (!isBlankWhiteTexture(b,tile)) textured.push(b);
      }
      const pattern=opts.textureMode!=='bake'&&textured.length?makePatternFile(textured,{_adobeToolPreset:true}):null;
      const settings=Object.assign({},opts,{textureMode:opts.textureMode==='bake'?'bake':'pattern',patternRefs:pattern?pattern.refs:undefined,patternRef:undefined,_sampleComputedAbrTip:true,_adobeToolPreset:true});
      const made=makeAbrPack(brushList,settings);
      const warnings=['请从 Photoshop「工具预设」面板载入 TPL。跨软件的混色、擦除等工具行为需要在 PS 实际核对。'];
      if (missing) warnings.push(missing + ' 支笔刷缺少原纹理图片。请同时载入原图案或配套 PAT，再检查 TPL 的纹理效果。');
      return {bytes:tpl.fromAbr(made.bytes,brushList,pattern&&pattern.bytes,brushList.map(verifiedAdobeEraser)),count:made.count,warnings};
    }

    return {
      makeAbrPassthrough, makeTexturePng, textureKey, makePatternFile, mergePatternFiles,
      abrDualBlendName, editableAbrComputedMain, keepAbrRaw, selectAbrPatterns, abrMaxGroupDepth,
      makeAbrPack, makeAbrPackAsync, makeTplPack, pureMyPaintSmudge, faintHeightTip
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportAbr: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
