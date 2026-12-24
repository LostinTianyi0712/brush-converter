/* BrushConv Krita、GIMP、ibisPaint、MyPaint、Painter、Infinite Painter、MediBang、PNG 与 SAI2 导出管线 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      isNode, util, png, hsjModel, gimp, mypaint, krita, genericBrush, medibang, medibangIni, sai2,
      infpainter, ibispaint, pressureSizeOn, rawBrushUnchanged, withSizeAndSpacing,
      withExportSettings, tipToRGBA, isProceduralSquareTip, isKritaSpikedTip, isProceduralShapedTip,
      synthTip, sanitizeName, expandTinySquareTip, textureGray, bakeTipTransform, dualBlendCode,
      bakeDualTip, abrTransferWarnings
    } = deps;

    /* 单笔目标极小正片叠底副笔平铺救墨：主笔较实、副笔尺寸 < 主笔 1/4 且居中单贴正片叠底后
       平均覆盖率掉到原主笔 5% 以下时，在主笔轮廓内错行平铺副笔颗粒，避免天生会画/Krita/GIMP/
       MediBang/SAI2/Infinite Painter/Painter 产出几乎空白的空气笔。 */
    function recoverTinyMultiplyDualTip(brush, mainTip, bakedTip, opts) {
      const info = brush && brush.dualBrush;
      const subRaw = brush && brush.dualTip;
      const subSize = info && (info.diameter || info.sizePx);
      if (!brush || !brush.dualOn || !mainTip || !mainTip.rgba || !bakedTip || !bakedTip.rgba || !subRaw ||
          !(subSize > 0 && brush.sizePx > 0 && subSize < brush.sizePx / 4) ||
          info?.flip || info?.flipX || info?.flipY ||
          (opts && (opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy || opts.dualBakeGuard === false))) return null;
      const blend = dualBlendCode(brush.dualBlendMode !== undefined ? brush.dualBlendMode : info.blend, brush.source, false);
      if (blend !== 'mltp') return null;
      const sub = subRaw.rgba ? subRaw : tipToRGBA({ tip: subRaw });
      if (!sub || !sub.rgba || sub.w !== sub.h) return null;
      const coverage = ibisMeanAlpha(mainTip);
      if (coverage < 64 || ibisMeanAlpha(bakedTip) >= coverage * 0.05 || ibisMeanAlpha(sub) < 12) return null;
      const w = bakedTip.w, h = bakedTip.h;
      const period = Math.max(2, Math.round(Math.max(w, h) * subSize / brush.sizePx));
      const rgba = mainTip.w === w && mainTip.h === h
        ? new Uint8Array(mainTip.rgba) : png.resize(mainTip.rgba, mainTip.w, mainTip.h, w, h);
      const grainSpan = Math.min(Math.max(w, h), Math.round(period * sub.w / subSize));
      const coarse = Math.max(period, grainSpan);
      for (let y = 0; y < h; y++) {
        const sy = Math.floor((y % period) * sub.h / period);
        const gy = Math.floor((y % coarse) * sub.h / coarse);
        const shift = Math.floor(y / period) % 2 ? Math.floor(period / 2) : 0;
        for (let x = 0; x < w; x++) {
          const sx = Math.floor(((x + shift) % period) * sub.w / period);
          const a = sub.rgba[(sy * sub.w + sx) * 4 + 3] / 255;
          const i = (y * w + x) * 4 + 3;
          const gx = Math.floor((x % coarse) * sub.w / coarse);
          const grain = sub.rgba[(gy * sub.w + gx) * 4 + 3] / 255;
          const coverageAtPixel = Math.min(1, 0.025 + 0.35 * a + 1.12 * grain);
          rgba[i] = Math.round(rgba[i] * coverageAtPixel);
        }
      }
      return { w, h, rgba };
    }

    /* 把双笔刷的第二支笔尖按 alpha 合成进主笔尖（近似，非 PS 的双笔尖混合算法） */
    function bakedTipFor(brush, opts) {
      opts = opts || {};
      let tip = tipToRGBA(brush, { resolveOpaqueBru: true }) || synthTip(brush, 256, opts);
      if (opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data) && opts.noDualBake !== true) {
        const baked = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy);
        tip = recoverTinyMultiplyDualTip(brush, tip, baked, opts) || baked;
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
      let b = withSizeAndSpacing(brush, opts);
      if (b.source !== 'gimp' && (!opts || opts.fidelity !== false)) b = expandTinySquareTip(b, opts);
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
      let source = withExportSettings(brush, opts);
      const textureOnly = !source.tip && source._ipvMeta && source._ipvMeta.artType === 4;
      if (!textureOnly && source.source !== 'ibispaint' && opts.fidelity !== false) {
        source = expandTinySquareTip(source, opts);
      }
      // 爱笔思画有原生 initialAngle，但无独立圆度/固定翻转字段：只烘焙圆度与镜像，保留 angle 由原生字段表达（并避免合成圆头双重旋转）。
      const b = textureOnly ? Object.assign({}, source)
        : Object.assign(withTipRGBA(Object.assign({}, source, { angle: 0 }), opts, { dual: !opts.noDualBake, transform: true, skipTinyDualTile: true }), { angle: source.angle });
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
      const spiked = isKritaSpikedTip(brush);
      let tip = tipToRGBA(brush, { maskOnly: flags.maskOnly, resolveOpaqueBru: true }) || synthTip(flags.transform || flags.nativeGeometry
        ? Object.assign({}, brush, { angle: 0, roundness: spiked ? brush.roundness : 100 }) : brush, 256, opts);
      // 目标格式没有"双笔刷"时：把第二支笔尖按 alpha 混合进主笔尖，保留大致外观
      if (flags.dual !== false && opts.dualBake !== false && brush.dualOn && brush.dualTip && (brush.dualTip.rgba || brush.dualTip.data)) {
        const baked = bakeDualTip(tip, brush, !!opts.bakeDualBlendLegacy);
        tip = (!flags.skipTinyDualTile && recoverTinyMultiplyDualTip(brush, tip, baked, opts)) || baked;
      }
      const limit = Math.max(1, Math.min(2048, opts.maxTipSize || 2048));
      if (flags.transform) tip = bakeTipTransform(tip, spiked ? Object.assign({}, brush, { roundness: 100 }) : brush);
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
      return Object.assign({}, brush, spiked && flags.nativeGeometry ? { roundness: 100 } : null, { tip: { w, h, rgba } });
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
      const raw = withExportSettings(brush, opts);
      const b = raw.source !== 'infpainter' && opts.fidelity !== false ? expandTinySquareTip(raw, opts) : raw;
      const b2 = withTipRGBA(b, opts, { transform:true, fit:true });
      const warnings = [];
      const spiked = isKritaSpikedTip(raw);
      const shaped = !spiked && Number.isFinite(raw.roundness) && raw.roundness !== 100;
      const editedTip = raw.tip && raw._prbrTipState !== util.brushFingerprint({tip:raw.tip});
      const proceduralShaped = !raw.tip && isProceduralShapedTip(raw);
      const needsHead = editedTip || proceduralShaped || (shaped && (!raw._rawPrbrProps || raw.tip)) || (raw.tip && (raw.flipX || raw.flipY));
      let headPng, embedded;
      if (needsHead) {
        // Keep the angle and softness as editable parameters. Render only
        // fixed shape geometry into the bitmap, on a centered square canvas.
        const tip = withTipRGBA({...b, angle:0, roundness:spiked ? b.roundness : 100, hardness:1}, opts, {transform:true, maskOnly:true}).tip;
        const mask = infpainter.headMask(tip, spiked ? 100 : b.roundness, opts.maxTipSize);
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
        try {
          let src = withExportSettings(b, opts);
          if (src.source !== 'medibang' && opts.fidelity !== false) src = expandTinySquareTip(src, opts);
          return withTipRGBA(src, opts || {}, { transform: true });
        } catch (e) { return b; }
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
      if (brush.source !== 'medibang' && opts.fidelity !== false) brush = expandTinySquareTip(brush, opts);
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
        let b = Object.assign({}, withExportSettings(source, opts));
        b._kritaPattern = b.hasTexture && !(opts && opts.noTextureBake === true) ? textureGray(b) : null;
        if (!b.tip && isProceduralSquareTip(b)) {
          b.maskType = 'rect';
          if (hsjModel.isBlankSquareBundledShape(b) && b.hardness === undefined) b.hardness = 1;
        }
        if (b.dualOn && b.dualTip) b.tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: 100 }), opts);
        // The pixel engine compresses Y before rotation via its Ratio
        // option. Keep the full mask and bake only the mirrors. Retained
        // Color Smudge presets use their original engine controls.
        if (b.tip && !(b._rawXml && (!opts || (opts.fidelity !== false && !opts.forceRebuild)))) {
          if (b.source !== 'krita' && (!opts || opts.fidelity !== false)) b = expandTinySquareTip(b, opts);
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
          const spiked = isKritaSpikedTip(b);
          let tip = bakedTipFor(Object.assign({}, b, { angle: 0, roundness: spiked ? b.roundness : 100 }), opts || {});
          let flatTex = false;
          let synthTipUsed = false;
          if (blankSai2Tip(tip) && !isProceduralShapedTip(b)) {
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
          const out = Object.assign({}, b, spiked ? { roundness: 100 } : null, { tip: { w: tip.w, h: tip.h, rgba: tip.rgba }, _sai2Texture: texture });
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

    return {
      nativeGimpTipFits, makeGbr, makeIbisPaintIpv, makeIbisPaintPack, makeMyb, makeGih, makeGihFiles,
      makePainter, makeIpcfg, withTipRGBA, withFixedTipFlips, makePrbr, makeMdp, makeMediBangIniPack,
      makeMediBangBrush, makeTipPng, brushParamInfo, brushParamText, makeTipPngPack, makeKritaBundle,
      makeSai2Files, makeSai2Pack
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { exportFormats: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
