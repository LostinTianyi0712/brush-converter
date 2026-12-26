/* BrushConv Photoshop ABR / TPL / PAT 导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      isNode, util, ir, png, abr, tpl, pressureSizeOn, abrTaperFade, withExportSettings, tipToRGBA,
      isKritaSpikedTip, synthTip, sanitizeName, genUuid, resolveDualInfo, expandTinyBinaryTip,
      brushGroupPath, yieldTick, textureGray, bakeTextureIntoRGBA, hasTipPixels, uniqueNames
    } = deps;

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
    function isBlankWhiteTexture(brush) {
      if (!brush || brush.source === 'abr' || brush.textureInverted) return false;
      const t = textureGray(brush);
      if (!t || !t.gray || !t.gray.length) return false;
      for (let k = 0; k < t.gray.length; k++) if (t.gray[k] !== 255) return false;
      return true;
    }

    /* 纹理内容指纹：同内容只生成一个图案 */
    function textureKey(brush) {
      if (isBlankWhiteTexture(brush)) return '';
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
        if (isBlankWhiteTexture(b)) continue;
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
      const abrSpiked = isKritaSpikedTip(brush);
      if (!tipImg && !computedMain) {
        // ABR Angl/Rndn 已记录静态几何。仅无素材的 BRU 程序圆头合成正圆，
        // 对现存位图（包括旧版可能已烘过的 BRU）不猜测、也不尝试逆变换。
        const shape = (brush.source === 'bru' && brush.bruProceduralTip)
          ? Object.assign({}, brush, { angle: 0, roundness: 100 })
          : (abrSpiked ? Object.assign({}, brush, { angle: 0 }) : brush);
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
      if (effectiveHasTexture && !usePsTexture && !textureMode && opts.noTextureBake !== true && textureGray(brush)) {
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
      // Procreate 自动间距（0% 及浮点残差 <0.05%）物理约 4% 连续步进（无纹/纯白空白纹理压感线笔或小号实心单笔用 2%），避免被 ABR 钳位 1% 导致过密叠黑。
      let outSpacingPct = brush.spacingPct;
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
      // 补齐 Procreate 与画世界 Pro 的流量压感（PS 传递面板 prVr），显式关闭压感时保持关闭。
      // Procreate 均匀混合（renderingMaxTransfer=true）在一笔内不累加；若仅配置流量压感而无不透明度压感，
      // 改为映射到 PS 非累加不透明度压感（opVr），避免真实 PS 密集落印叠成死黑。
      const pcFlowTransfer = source.source === 'procreate' && opts.pressure !== false &&
        brush.dynamicsControlFlow === undefined && brush.abrMinFlowRatio === undefined &&
        Number(brush._params?.dynamicsPressureOpacityTransfer) >= 0.05
        ? Math.min(1, Number(brush._params.dynamicsPressureOpacityTransfer)) : 0;
      const pcMaxTransferFlowAsOpacity = pcFlowTransfer > 0 && brush._params?.renderingMaxTransfer === true &&
        !brush.pressureOpacity && brush.dynamicsControlOpacity === undefined;
      const bruFlowPress = source.source === 'bru' && opts.pressure !== false &&
        brush.pressureOpacity === true && brush.dynamicsControlFlow === undefined &&
        brush.abrMinFlowRatio === undefined &&
        Number.isFinite(brush.minFlowRatio) && brush.minFlowRatio < 0.99 &&
        (brush.bruPressureFlowInfluence === undefined || brush.bruPressureFlowInfluence > 0);
      const outFlowControl = opts.pressure === false && brush.dynamicsControlFlow === 2 ? 0
        : (brush.dynamicsControlFlow !== undefined ? brush.dynamicsControlFlow
          : (((pcFlowTransfer > 0 && !pcMaxTransferFlowAsOpacity) || bruFlowPress) ? 2 : undefined));
      const outMinFlowRatio = brush.abrMinFlowRatio !== undefined ? brush.abrMinFlowRatio
        : ((pcFlowTransfer > 0 && !pcMaxTransferFlowAsOpacity) ? Math.max(0, Math.min(1, 1 - pcFlowTransfer))
          : (bruFlowPress && Number.isFinite(brush.minFlowRatio) ? Math.max(0, Math.min(1, brush.minFlowRatio)) : undefined));
      const bruFlowOnly = bruFlowPress && brush.dynamicsControlOpacity === undefined &&
        Number.isFinite(brush.minOpacityRatio) && brush.minOpacityRatio >= 0.99;
      // Procreate 压力不透明度幅度（0..1）等价于 PS 最小不透明度下限 1 - pOp * (1 - minOpacity)。
      const pcPressOpAmount = source.source === 'procreate' && opts.pressure !== false &&
        brush.pressureOpacity === true && brush.dynamicsControlOpacity === undefined &&
        Number(brush._params?.dynamicsPressureOpacity) > 0 && Number(brush._params?.dynamicsPressureOpacity) < 1
        ? Number(brush._params.dynamicsPressureOpacity) : 0;
      // Procreate 压力控制前背景色映射至 PS 颜色动态 clVr 笔压控制。
      const pcPressSecColor = source.source === 'procreate' && opts.pressure !== false &&
        brush.dynamicsControlColor === undefined && Number(brush._params?.dynamicsPressureSecondaryColor) > 0.01
        ? Math.min(1, Number(brush._params.dynamicsPressureSecondaryColor)) : 0;
      // 固定画布纹理关闭「为每个笔尖设置纹理」(TxtC=false)，避免每印重复叠糊。
      const outTextureCoverage = brush.source === 'abr' ? brush.abrTextureCoverage
        : (brush.source === 'bru' ? !!brush.bruTexturePerTip
          : (brush.source === 'procreate' && brush._params && brush._params.textureApplication !== undefined
            ? Number(brush._params.textureApplication) !== 1 : undefined));
      // Procreate 纹理缩放按实际画布参考周期换算至 PS 图案像素百分比（含 0% 下限 0.05；兼容无 _params 或极小占位图测试）。
      let outTextureScale = brush.textureScale;
      if (source.source === 'procreate' && usePsTexture && brush._params &&
          Number.isFinite(brush.textureScale) && brush.textureScale >= 0) {
        const tg = textureGray(brush);
        if (tg && tg.w >= 64) {
          const isTexFixed = Number(brush._params.textureApplication) === 1;
          const effPcScale = Math.max(0.05, brush.textureScale);
          const refPx = isTexFixed ? (tg.w >= 1024 ? 900 : 256) : Math.max(48, Math.min(256, brush.sizePx || 100));
          outTextureScale = Math.max(0.01, Math.min(10, refPx * effPcScale / tg.w));
        }
      }
      return ({
        name: name, w: w, h: h, gray: tipImg ? abr.maskFromRGBA(rgba) : undefined,
        computedMain: computedMain,
        nativeAbrMainInterpolate: source.source === 'abr' && !tipChanged ? source._abrSampledMainInterpolate : undefined,
        nativeAbrDualInterpolate: source.source === 'abr' && !dualTipChanged && !brush.dualSubBrush ? source._abrSampledDualInterpolate : undefined,
        nativeAbrUseBrushSize: source.source === 'abr' ? source._abrUseBrushSize : undefined,
        sizePx: brush.sizePx, spacingPct: outSpacingPct,
        angle: brush.angle, roundness: abrSpiked ? 100 : brush.roundness,
        flipY: !!opts.abrFlipY,
        brushFlipX: !!brush.flipX,
        brushFlipY: !!brush.flipY,
        flipXJitter: !!brush.flipXJitter,
        flipYJitter: !!brush.flipYJitter,
        pressureSize: pressureSizeOn(brush),
        pressureOpacity: (!!brush.pressureOpacity && !bruFlowOnly) || pcMaxTransferFlowAsOpacity,
        dynamicsControlSize: fade.sizeCtl !== undefined ? fade.sizeCtl : (brush.dynamicsControlSize == null ? (pressureSizeOn(brush) ? 2 : (brush.tiltSizeDyn > 0 ? 3 : 0)) : brush.dynamicsControlSize),
        dynamicsControlOpacity: bruFlowOnly ? 0 : (pcMaxTransferFlowAsOpacity ? 2 : (fade.opacityCtl !== undefined ? fade.opacityCtl : (brush.dynamicsControlOpacity == null ? (brush.pressureOpacity ? 2 : (brush.tiltOpacityDyn > 0 ? 3 : 0)) : brush.dynamicsControlOpacity))),
        dynamicsControlAngle: brush.dynamicsControlAngle === undefined ? (brush.tiltAngleDyn > 0 ? 3 : undefined) : brush.dynamicsControlAngle,
        dynamicsControlRoundness: brush.dynamicsControlRoundness === undefined ? (brush.tiltRoundnessDyn > 0 ? 3 : undefined) : brush.dynamicsControlRoundness,
        dynamicsControlScatter: brush.dynamicsControlScatter,
        dynamicsControlCount: brush.dynamicsControlCount,
        dynamicsControlFlow: outFlowControl,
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
        minOpacityRatio: pcMaxTransferFlowAsOpacity
          ? Math.max(0, Math.min(1, 1 - pcFlowTransfer))
          : (pcPressOpAmount > 0
            ? Math.max(0, Math.min(1, 1 - pcPressOpAmount * (1 - Math.max(0, Math.min(1, brush.minOpacityRatio === undefined ? 0 : brush.minOpacityRatio)))))
            : (!brush.pressureOpacity && brush.tiltOpacityDyn > 0
              ? Math.min(brush.minOpacityRatio === undefined ? 1 : brush.minOpacityRatio, 1 - Math.min(1, brush.tiltOpacityDyn))
              : source.source === 'abr' && !before.dynamicsControlOpacity && brush.minOpacityRatio === before.minOpacityRatio
                ? (source._abrOpacityFloor === undefined ? 0 : source._abrOpacityFloor) : brush.minOpacityRatio)),
        abrMinFlowRatio: outMinFlowRatio,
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
        colorDynamicsOn: !!brush.colorDynamicsOn || pcPressSecColor > 0,
        colorJitterFgBg: brush.colorJitterFgBg,
        /* 第262轮：颜色动态控制源/最小值透传（abr.js 写侧 clVr 的 bVTy/Mnm 回填用） */
        dynamicsControlColor: brush.dynamicsControlColor !== undefined ? brush.dynamicsControlColor : (pcPressSecColor > 0 ? 2 : undefined),
        colorMinRatio: brush.colorMinRatio !== undefined ? brush.colorMinRatio : (pcPressSecColor > 0 ? Math.max(0, Math.min(1, 1 - pcPressSecColor)) : undefined),
        colorPerTip: brush.colorPerTip,
        colorJitterHue: brush.colorJitterHue,
        colorJitterSat: brush.colorJitterSat,
        colorJitterVal: brush.colorJitterVal,
        colorJitterPurity: brush.colorJitterPurity,
        psTexture: usePsTexture,
        patternRef: patternRef,
        hasBakedPatternMask,
        abrTextureCoverage: outTextureCoverage,
        nativeAbrTextureMode: brush.source === 'abr' && brush._abrNativeTextureMode === true,
        textureDepth: brush.textureDepth,
        grainDepthMinimum: brush.grainDepthMinimum,
        grainDepthJitter: brush.grainDepthJitter,
        dynamicsControlTextureDepth: brush.dynamicsControlTextureDepth,
        textureScale: outTextureScale,
        textureBrightness: brush.source === 'bru'
          ? ((brush.textureBrightness === undefined || brush.textureBrightness === 51) ? 0 : Math.round(brush.textureBrightness))
          : brush.textureBrightness,
        textureContrast: brush.source === 'bru'
          ? ((brush._bruContrastAbsent || brush.textureContrast === undefined || brush.textureContrast === 100) ? 0 : Math.round(brush.textureContrast))
          : brush.textureContrast,
        textureBlendMode: (function () {
          if (brush.textureBlendMode) return brush.textureBlendMode;
          if (brush.source === 'bru') return 'Mltp';
          if (typeof brush.grainBlendMode === 'number' && isFinite(brush.grainBlendMode)) {
            const pcToPs = { 0: 'Nrml', 1: 'Mltp', 2: 'ScrN', 4: 'Drkn', 5: 'Excl', 6: 'Dfrn', 7: 'HrdM', 8: 'LBrn', 9: 'CBrn', 10: 'CBrn', 11: 'Ovrl', 12: 'HrdL', 13: 'Colr', 14: 'Lmns', 15: 'H   ', 16: 'Strt', 17: 'SftL', 18: 'Drkn', 19: 'LBrn', 20: 'CBrn', 25: 'HrdM', 26: 'Mltp', 27: 'Mltp', 28: 'Mltp' };
            return pcToPs[Math.round(brush.grainBlendMode)];
          }
          return undefined;
        })(),
        textureEnabled: effectiveHasTexture,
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

    return {
      makeAbrPassthrough, makeTexturePng, textureKey, makePatternFile, mergePatternFiles,
      abrDualBlendName, editableAbrComputedMain, keepAbrRaw, selectAbrPatterns, abrMaxGroupDepth,
      makeAbrPack, makeAbrPackAsync, makeTplPack
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportAbr: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
