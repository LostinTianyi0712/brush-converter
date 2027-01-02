/* Huawei 天生会画 / GoPaint brush files — reverse-engineered from real exports:

   .gobrush  = ZIP:
       info.json                  {"version":"3.2.9"}
       shape_<uuid>.png           brush shape (alpha = coverage)
       grain_<uuid>.png           grain texture
       snapshot_<uuid>.png        600x200 preview
       snapshot_light_<uuid>.png  light preview
       brush_<uuid>.info          binary: version header + embedded PNGs + TLV params
   .gobrushes = ZIP: many *.gobrush + brushgroup.info (group name string)

   brush_*.info layout: 3x u16 version (3,2,9) + PNG blobs + TLV records
   [tag u8][flag u8][u32le len][payload]; flag 0xB0 = parameter block,
   flag 0xC0 = property/localization block. The parameter->property mapping is not
   public, so this reader maps shape/grain/name and uses defaults for the rest. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const png = isNode ? require('./png.js') : root.BC.png;
  const ir = isNode ? require('./ir.js') : root.BC.ir;

  /* 第206轮 R204-01：天生会画 grainScale → 纹理平铺边长（画布像素）的实测系数，见 parseOne 注释。
     与 gobrushWrite.js 同名常量保持一致（test/halftone_texture206_test.js 锁定）。 */
  const GOPAINT_TILE_K = 0.576;
  function isGobrush(name) { return /\.gobrush(es)?$/i.test(name || ''); }
  function isGobrushSet(bytes) {
    if (!zip.isZip(bytes)) return false;
    try {
      const entries = zip.read(bytes);
      return entries.some(function (e) { return /\.gobrush$/i.test(e.name); });
    } catch (e) { return false; }
  }

  function le32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }

  function infoBlock(info, flag) {
    // Skip image records by length: high-resolution PNGs can precede parameters
    // by many megabytes, and their compressed bytes are not TLV records.
    let pos = 10;
    while (pos + 6 <= info.length) {
      const len = le32(info, pos + 2), end = pos + 6 + len;
      if (end > info.length || ![0xb0, 0xc0, 0xd0].includes(info[pos + 1])) break;
      if (info[pos] === 0 && info[pos + 1] === flag) return info.subarray(pos, end);
      pos = end;
    }
    return info; // Retain compatibility with older unstructured samples.
  }

  function walkTlv(buf, start, end, sink) {
    let pos = start;
    while (pos + 6 <= end) {
      const tag = buf[pos];
      const flag = buf[pos + 1];
      if (flag !== 0xB0 && flag !== 0xC0) break;
      const len = le32(buf, pos + 2);
      if (pos + 6 + len > end) break;
      sink(tag, flag, buf.subarray(pos + 6, pos + 6 + len));
      pos += 6 + len;
    }
  }

  function readTlvString(payload) {
    try { return util.utf8Decode(payload).replace(/\u0000+$/, ''); } catch (e) { return ''; }
  }

  /* 属性块 / 参数块的载荷（外层 [tag 0][flag 0xC0|0xB0][u32 len] 之后的记录流）。
     属性块的记录头是 [tag 0x10][flag 0xC0][u32 len]，gobrushWrite.setPropField 直接在
     这段记录流上按 0x11 名字找 0x18 当前值——所以这一段必须原样交给写侧。

     ⚠ 必须先按外层记录流走（pos=10 起、按 flag 0xd0/0xb0/0xc0 逐条跳），不能用字节扫描：
     资源块里塞着几百 KB 的 PNG，里面出现 00 C0 的概率极高，扫到就是一段假属性块
     （「草书-2-副」那类 1.3 MB 样本会被切前 75 条，读侧写侧一起错位）。 */
  function recordWalkPayload(info, flag) {
    let pos = 10;
    while (pos + 6 <= info.length) {
      const tag = info[pos], f = info[pos + 1], len = le32(info, pos + 2), end = pos + 6 + len;
      if (end > info.length || [0xb0, 0xc0, 0xd0].indexOf(f) < 0) break;
      if (tag === 0 && f === flag) return info.subarray(pos + 6, end);
      pos = end;
    }
    return null;
  }
  function countPropRecords(block) {
    let p = 0, n = 0;
    while (p + 6 <= block.length) {
      const tag = block[p];
      if (tag !== 0x10 || block[p + 1] !== 0xc0) break;
      const len = le32(block, p + 2), end = p + 6 + len;
      if (end > block.length) break;
      const body = block.subarray(p + 6, end);
      let q = 0, hasName = false, hasValue = false;
      while (q + 6 <= body.length) {
        const t2 = body[q], l2 = le32(body, q + 2);
        if (q + 6 + l2 > body.length) break;
        if (t2 === 0x11 && l2 > 0) hasName = true;
        else if (t2 === 0x18 && l2 === 4) hasValue = true;
        q += 6 + l2;
      }
      if (hasName && hasValue) n++;
      p = end;
    }
    return n;
  }
  function propBlockPayload(info) {
    const direct = recordWalkPayload(info, 0xc0);
    if (direct) return direct;
    // 老样本没有规范外层记录流时才退回字节扫描，且必须扫出一段真的能解出属性记录的块
    const limit = Math.min(info.length - 6, 4 * 1024 * 1024);
    for (let i = 0; i < limit; i++) {
      if (info[i] !== 0x00 || info[i + 1] !== 0xc0) continue;
      const len = le32(info, i + 2);
      if (!len || len > 1024 * 1024 || i + 6 + len > info.length) continue;
      const block = info.subarray(i + 6, i + 6 + len);
      if (countPropRecords(block) > 0) return block;
    }
    return null;
  }
  function countParamTags(block) {
    let p = 0, n = 0;
    while (p + 6 <= block.length) {
      if (block[p + 1] !== 0xb0) break;
      const end = p + 6 + le32(block, p + 2);
      if (end > block.length) break;
      n++;
      p = end;
    }
    return n;
  }
  function paramBlockPayload(info) {
    const direct = recordWalkPayload(info, 0xb0);
    if (direct) return direct;
    const limit = Math.min(info.length - 6, 2 * 1024 * 1024);
    for (let i = 0; i < limit; i++) {
      if (info[i] !== 0x00 || info[i + 1] !== 0xb0) continue;
      const len = le32(info, i + 2);
      if (!len || len > 4096 || i + 6 + len > info.length) continue;
      const block = info.subarray(i + 6, i + 6 + len);
      if (countParamTags(block) >= 3) return block;
    }
    return null;
  }

  /* 属性块全量快照。每条属性记录是自描述的——
       [0x11] key（程序用的英文名） [0x12] 中文显示名 [0x13] 控件类型 [0x14] 属性组
       [0x15] 上限 [0x16] 下限 [0x17] 疑似默认值 [0x18] 当前值 [0x19] 附加负载
       [0x20] 压力曲线 JSON [0x21] 记录结束
     返回 {values, meta, curves, block}：
       values = {key: 0x18 当前值}；meta = {key: {type, group, min, max}}；
       curves = {key: 0x20 JSON 文本}；block = 原始记录流（写侧追加记录时要用）。
     写侧只能透传它没有专门映射的属性，缺了这份快照整块 119 条都会被模板值覆盖。 */
  function textAt(buf, start, end) {
    try { return util.utf8Decode(buf.subarray(start, end)); } catch (e) { return ''; }
  }
  function extractProps(info) {
    const block = propBlockPayload(info);
    const out = { values: {}, meta: {}, curves: {}, block: block };
    if (!block) return out;
    let p = 0;
    while (p + 6 <= block.length) {
      const tag = block[p];
      if (block[p + 1] !== 0xc0) break;
      const len = le32(block, p + 2), end = p + 6 + len;
      if (end > block.length) break;
      if (tag === 0x10) {
        const body = block.subarray(p + 6, end);
        let q = 0, name = '', type = '', group = '', max = null, min = null, value = null, curve = null;
        while (q + 6 <= body.length) {
          const t2 = body[q], l2 = le32(body, q + 2), at = q + 6, to = q + 6 + l2;
          if (to > body.length) break;
          if (t2 === 0x11) name = textAt(body, at, to);
          else if (t2 === 0x13) type = textAt(body, at, to);
          else if (t2 === 0x14) group = textAt(body, at, to);
          else if (t2 === 0x15 && l2 === 4) max = le32(body, at) | 0;
          else if (t2 === 0x16 && l2 === 4) min = le32(body, at) | 0;
          else if (t2 === 0x18 && l2 === 4) value = le32(body, at) | 0;
          else if (t2 === 0x20 && l2 > 1) curve = textAt(body, at, to);
          q = to;
        }
        if (name && value !== null) {
          out.values[name] = value;
          out.meta[name] = { type: type, group: group, min: min, max: max };
          if (curve) out.curves[name] = curve;
        }
      }
      p = end;
    }
    return out;
  }

  /* 参数块原始 tag 表（tag → payload）。写侧只有 uuid / 名字 / 尺寸 / 不透明度几个 tag 有映射，
     其余（t3 app 名、t32、t33 时间戳、t35…）原生样本各不相同，留着给写侧照抄源值。 */
  function extractParamTags(info) {
    const block = paramBlockPayload(info);
    const out = {};
    if (!block) return out;
    let p = 0;
    while (p + 6 <= block.length) {
      const tag = block[p];
      if (block[p + 1] !== 0xb0) break;
      const len = le32(block, p + 2), end = p + 6 + len;
      if (end > block.length) break;
      out[tag] = block.subarray(p + 6, end);
      p = end;
    }
    return out;
  }

  /* brush name lives in the flag 0xB0 parameter block, sub-record tag 2 */
  function nameFromInfo(info) {
    const tags = extractParamTags(info);
    if (tags[2] && tags[2].length) {
      const s = readTlvString(tags[2]).trim();
      if (s && !/^[0-9a-f\-]{20,}$/i.test(s)) return s;
    }
    // 仅在缺失且确为规范 0xB0 块时扫描，避免退回整份 info 扫进 PNG 像素出乱码
    const block = recordWalkPayload(info, 0xb0) || paramBlockPayload(info);
    if (!block) return '';
    const limit = Math.min(block.length - 6, 2 * 1024 * 1024);
    for (let i = 0; i < limit; i++) {
      if (block[i] !== 0x02 || block[i + 1] !== 0xB0) continue;
      const len = le32(block, i + 2);
      if (!len || len > 256 || i + 6 + len > block.length) continue;
      const s = readTlvString(block.subarray(i + 6, i + 6 + len)).trim();
      if (s && !/^[0-9a-f\-]{20,}$/i.test(s)) return s;
    }
    return '';
  }

  /* parameter extraction.
     Calibrated on real samples + user tests:
       param tag5 = brush size (the size shown on the canvas size slider)
       param tag8 = max alpha (%) fallback
       property block records keep the real values in field 0x18:
         strokeSpacing -> spacing %, propertiesMaxAlpha -> opacity %,
         propertiesMaxSize -> size, shapeScatter -> scatter */
  function extractPropValues(info) {
    // 与 extractProps 同一套解析（见上）；保留这个薄包装给 extractParams 用。
    return extractProps(info).values;
  }

  // Shape > Scatter sets the angular range. Stroke > Jitter moves the
  // centre independently, with a quadratic response (MatePad, 40px disc:
  // 0, 25, 50, 100 give footprints about 40, 49, 76, 196px). Native
  // editing still uses the two slider values. Project only at export.
  function scatterForExport(b, opts) {
    if (b?.source !== 'gopaint' || opts?.fidelity === false ||
        b.dualOn || b.dualSubBrush ||
        !b.gopaintPropBlock || !b.gopaintPropBase || b.gopaintProps?.shapeRandomized !== 0) return;
    const p=b.gopaintProps, m=b.gopaintPropMeta, base=b.gopaintPropBase;
    const angle=p.shapeScatter, jitter=p.strokeJitter;
    const axis=(a,g)=>a?.type==='VALUE' && a.group===g && a.min===0 && a.max===200;
    if (!axis(m?.shapeScatter,'shapeAction') || !axis(m?.strokeJitter,'strokeProperties') ||
        !Number.isInteger(angle) || angle<0 || angle>100 || !Number.isInteger(jitter) ||
        jitter<0 || jitter>200 || (!angle && !jitter) || angle!==base.scatterPct ||
        jitter!==base.jitterPct) return;
    const edited=b.angleJitterDeg!==base.angleJitterDeg;
    if (edited && !Number.isFinite(b.angleJitterDeg)) return;
    const angleJitterDeg=edited ? b.angleJitterDeg : angle*1.8;
    // Changing the number of dabs or the position must not disable the
    // angular axis. An explicit scatter radius is already in target units.
    if (b.scatterPct!==base.scatterPct || b.scatterOn!==base.scatterOn)
      return {angleJitterDeg};
    const shift=b.jitterPct;
    if (!Number.isFinite(shift) || shift<0 || shift>200) return {angleJitterDeg};
    return {angleJitterDeg,scatterOn:shift>0,scatterPct:195*(shift/100)**2,
      scatterBothAxes:shift>0 && (jitter===0 || b.scatterBothAxes!==false)};
  }

  // Native editing uses the slider itself. Other formats instead take the
  // step as a percentage of diameter. The 100px and 120px MatePad checks
  // agree on the sparse range. Dense strokes and scatter have separate floors.
  const STAMP_MAX_STEP = 259.25;
  function stampDistancePct(b, opts) {
    if (b.source !== 'gopaint' || opts?.fidelity === false || opts?.spacingOverride > 0 ||
        b.dualOn || b.dualSubBrush || b.scatterOn || b.scatterCount > 1 || b.gopaintProps?.strokeJitter ||
        !b.gopaintPropBlock || !b.tip) return;
    const meta = b.gopaintPropMeta?.strokeSpacing, s = b.gopaintProps?.strokeSpacing;
    if (meta?.type !== 'VALUE' || meta.group !== 'strokeProperties' || meta.min !== 0 || meta.max !== 100 ||
        !Number.isInteger(s) || s < 30 || s > 100 || s !== b.gopaintPropBase?.spacingPct ||
        s !== b.spacingPct) return;
    const step = STAMP_MAX_STEP * (s / 100) ** 2;
    if (step * b.sizePx >= 1000) {
      // The slider is quadratic in the diameter but the rasterizer adds
      // about 0.4 px until the top quarter of the slider. The offset
      // disappears at 100. Tested on 80/84/100/120 px straight stamps,
      // including noninteger diameters read back from the toolbar.
      const pixels = Math.round(b.sizePx);
      if (pixels >= 80 && pixels <= 120)
        return step + 40 * Math.min(1, (100 - s) / 25) / b.sizePx;
      return step;
    }
  }

  // 华为把最小间距定义为连续笔触。仅接受原生 VALUE 的实际 0；
  // 旧文件缺失字段或刻度未知时，仍走历史回退，不拿解析器的默认 0 当实值。
  function spacingFromProps(records) {
    const value = records.values.strokeSpacing;
    const meta = records.meta.strokeSpacing;
    if (value === 0 && meta && meta.type === 'VALUE' && meta.group === 'strokeProperties' &&
        meta.min === 0 && meta.max === 100) return 0;
    return value >= 1 && value <= 1000 ? value : 25;
  }

  function extractParams(info, primary) {
    const fullInfo = info;
    info = infoBlock(info, 0xb0);
    const out = { size: 0, opacity: undefined, flow: undefined, scatter: 0 };
    const le = function (b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; };
    const block = paramBlockPayload(fullInfo);
    if (block) {
      let p = 0, end = block.length;
      const vals = {};
      while (p + 6 <= end) {
        const t = block[p], f = block[p + 1];
        if (f !== 0xB0) break;
        const l = le(block, p + 2);
        if (p + 6 + l > end) break;
        if (l === 4) vals[t] = le(block, p + 6);
        p += 6 + l;
      }
      if (Object.keys(vals).length) {
        // 0 是 tag5 的合法当前值（尺寸滑块位于最小值），只有缺记录时才回退 tag6。
        out.size = vals[5] !== undefined ? vals[5] : (vals[6] !== undefined ? vals[6] : 0);
        out.opacity = vals[8];
        out.flow = vals[9];
      }
    }
    const props = extractPropValues(fullInfo);
    // At a 100% upper bound, the primary toolbar value is linear. Do
    // not discard an explicit zero, or infer this for a secondary brush.
    const toolbarAlpha = primary && props.propertiesMaxAlpha === 100 &&
      out.opacity >= 0 && out.opacity <= 100;
    if (toolbarAlpha) {
      const low = Math.max(0, Math.min(100, props.propertiesMinAlpha ?? 0));
      out.opacity = low + (100 - low) * out.opacity / 100;
    } else if (props.propertiesMaxAlpha !== undefined) out.opacity = props.propertiesMaxAlpha;
    // tag5 is a percentage between the current minimum and maximum bounds.
    if (props.shapeScatter !== undefined) out.scatter = props.shapeScatter;
    // 线条→抖动 / 掉落：原生样本（楷书）分别是 64%/19%，之前完全没读，重建时会丢成 0
    if (props.strokeJitter !== undefined) out.jitter = Math.max(0, Math.min(200, props.strokeJitter));
    if (props.strokeFallOff !== undefined) out.falloff = Math.max(0, Math.min(100, props.strokeFallOff));
    if (props.grainDepth !== undefined) out.textureDepth = props.grainDepth / 100;
    if (props.grainMode === 1 && props.grainUsingPaperScale === 0) out.fixedGrain = true;
    // 第206轮 R204-01：纹理「比例」当前值（原生 0x18）。楷书样本 15、模板 25；MatePad 实测 5/25/50 三档。
    if (props.grainScale !== undefined && props.grainScale > 0 && props.grainScale <= 1000) out.grainScale = props.grainScale;
    if (props.renderingFlow !== undefined) out.flowPct = Math.max(0, Math.min(1, props.renderingFlow / 100));
    if (props.propertiesMaxSize > 0) out.maxSizePct = props.propertiesMaxSize;
    out.minSizePct = props.propertiesMinSize === undefined ? 0 : props.propertiesMinSize;
    // Native A/B exports: tag5 is the interpolation position between these
    // bounds. A 14% slider within 70..100 means 74.2%, not 14 units.
    const maxSize = out.maxSizePct || 262;
    const effectiveSize = out.minSizePct + (maxSize - out.minSizePct) * out.size / 100;
    if (effectiveSize > 0) out.minSizeRatio = Math.max(0, Math.min(1, out.minSizePct / effectiveSize));
    // 最小不透明度是独立属性，不能被无关的 propertiesMaxSize 门控吞掉
    const alphaRef = toolbarAlpha ? out.opacity : props.propertiesMaxAlpha;
    if (props.propertiesMinAlpha !== undefined && alphaRef > 0) out.minOpacityRatio = Math.max(0, Math.min(1, props.propertiesMinAlpha / alphaRef));
    
    /* 【第409轮（作者：Lead）】GoPaint 的属性名是明文 key（真样本 119 个），此前只有 12 个映射到
       统一模型，其余靠 propRawBlock 整块透传 —— BRU↔GoPaint 往返不丢字节，但 ABR/Procreate→GoPaint
       时这些参数不翻译。这里补「语义明确 + 有跨格式对应物」的 7 项，并把颜色动态整族留结构化快照
       （跨格式无对应物，进损失报告说明，不再静默丢弃）。 */
    if (props.doubleBrushSwitch !== undefined) out.dualOn = !!props.doubleBrushSwitch;
    if (props.doubleBrushBlendMode !== undefined) out.dualBlendMode = Number(props.doubleBrushBlendMode);
    if (props.doubleBrushOutline !== undefined) out.dualOutline = !!props.doubleBrushOutline;
    if (props.dynamicsJitterSize !== undefined) {
      out.jitterSizePct = Number(props.dynamicsJitterSize);
      out.sizeJitterPct = Math.max(0, Math.min(100, Number(props.dynamicsJitterSize)));
    }
    if (props.dynamicsJitterAlpha !== undefined) {
      out.jitterOpacityPct = Number(props.dynamicsJitterAlpha);
      out.opacityJitterPct = Math.max(0, Math.min(100, Number(props.dynamicsJitterAlpha)));
    }
    if (props.pencilTiltSize !== undefined) {
      const v = Number(props.pencilTiltSize);
      if (Number.isFinite(v)) out.tiltSizeDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.pencilTiltAlpha !== undefined) {
      const v = Number(props.pencilTiltAlpha);
      if (Number.isFinite(v)) out.tiltOpacityDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.pencilTiltGradient !== undefined) {
      const v = Number(props.pencilTiltGradient);
      if (Number.isFinite(v)) out.tiltGradationDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.pencilTiltBleed !== undefined) {
      const v = Number(props.pencilTiltBleed);
      if (Number.isFinite(v)) out.tiltSpreadDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.pencilTiltAngle !== undefined) {
      const v = Number(props.pencilTiltAngle);
      if (Number.isFinite(v)) out.tiltAngleDeg = Math.max(0, Math.min(90, v));
    }
    if (props.dynamicsSpeedSize !== undefined) {
      const v = Number(props.dynamicsSpeedSize);
      out.speedSizePct = v;
      // The shared model (Procreate / ABR / UI) uses a 0..1 nonnegative
      // speed-size influence; GoPaint stores a signed -100..100 percent.
      // Bridge the nonnegative side and leave inverse negative values out
      // rather than turning them into a positive or disabled control.
      if (Number.isFinite(v) && v >= 0) out.speedSizeDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.dynamicsSpeedAlpha !== undefined) {
      const v = Number(props.dynamicsSpeedAlpha);
      out.speedOpacityPct = v;
      if (Number.isFinite(v) && v >= 0) out.speedOpacityDyn = Math.max(0, Math.min(1, v / 100));
    }
    if (props.shapeRoundnessJitter !== undefined) out.roundnessJitterPct = Math.max(0, Math.min(100, Number(props.shapeRoundnessJitter)));
    if (props.shapePressureRoundness !== undefined) {
      const rv = Number(props.shapePressureRoundness);
      if (Number.isFinite(rv) && Math.abs(rv) > 0) {
        out.dynamicsControlRoundness = 2;
        out.minRoundnessRatio = Math.max(0, Math.min(1, 1 - Math.abs(rv) / 100));
      }
    }
    if (props.shapeTiltRoundness !== undefined) {
      const tv = Number(props.shapeTiltRoundness);
      if (Number.isFinite(tv)) out.tiltRoundnessDyn = Math.max(0, Math.min(1, Math.abs(tv) / 100));
    }
    if (props.grainBrightness !== undefined) out.textureBrightness = Number(props.grainBrightness);
    if (props.grainContrast !== undefined) out.textureContrast = Number(props.grainContrast);
    if (props.grainDepthMin !== undefined) out.grainDepthMinimum = Math.max(0, Math.min(1, Number(props.grainDepthMin) / 100));
    if (props.grainDepthJitter !== undefined) out.grainDepthJitter = Math.max(0, Math.min(1, Number(props.grainDepthJitter) / 100));
    if (props.grainOffsetJitterSwitch !== undefined) out.textureOffsetJitter = !!props.grainOffsetJitterSwitch;
    if (props.stabilizationNumber !== undefined) out.smoothingStrength = Math.max(0, Math.min(1, Number(props.stabilizationNumber) / 100));
    if (props.renderingWetEdges !== undefined) {
      const wv = Math.max(0, Math.min(100, Number(props.renderingWetEdges)));
      out.wetEdgesOn = wv > 0;
      out.wetEdgesAmount = wv / 100;
    }
    // 烧边（renderingBurntEdges，0..100%）是独立渲染属性；0=关，缺省不设。
    if (props.renderingBurntEdges !== undefined) {
      const bv = Number(props.renderingBurntEdges);
      if (Number.isFinite(bv)) out.burntEdgesAmount = Math.max(0, Math.min(100, bv)) / 100;
    }
    if (props.renderingAlphaThreshold !== undefined) {
      out.alphaThreshold = Number(props.renderingAlphaThreshold) > 0;
    }
    if (props.renderingThresholdAmount !== undefined) {
      const tv = Number(props.renderingThresholdAmount);
      if (Number.isFinite(tv)) out.alphaThresholdAmount = Math.max(0, Math.min(1, tv / 100));
    }
    if (props.taperPressureHead !== undefined || props.taperPressureTail !== undefined ||
        props.taperPressureSize !== undefined || props.taperPressureAlpha !== undefined) {
      const th = Math.max(0, Math.min(1, Number(props.taperPressureHead || 0) / 100));
      const tt = Math.max(0, Math.min(1, Number(props.taperPressureTail || 0) / 100));
      const ts = Math.max(0, Math.min(1, Number(props.taperPressureSize || 0) / 100));
      const ta = Math.max(0, Math.min(1, Number(props.taperPressureAlpha || 0) / 100));
      out.taperStartLength = th;
      out.taperEndLength = tt;
      out.taperSize = ts;
      out.taperOpacity = ta;
      out.taperOn = (th > 0 || tt > 0) && (ts > 0 || ta > 0);
    }
    const colorDyn = {};
    for (const k of Object.keys(props)) if (/^colorDynamics/i.test(k)) colorDyn[k] = props[k];
    if (Object.keys(colorDyn).length) {
      out.gopaintColorDynamics = colorDyn;
      const stH = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStampHue || 0))) / 100;
      const stS = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStampSaturation || 0))) / 100;
      const stL = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStampLightness || 0))) / 100;
      const st2 = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStampSecondaryColor || 0))) / 100;
      const skH = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStrokeHue || 0))) / 100;
      const skS = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStrokeSaturation || 0))) / 100;
      const skL = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStrokeLightness || 0))) / 100;
      const sk2 = Math.max(0, Math.min(100, Number(colorDyn.colorDynamicsStrokeSecondaryColor || 0))) / 100;
      const hasStamp = stH > 0 || stS > 0 || stL > 0 || st2 > 0;
      const hasStroke = skH > 0 || skS > 0 || skL > 0 || sk2 > 0;
      if (hasStamp || hasStroke) {
        out.colorDynamicsOn = true;
        out.colorPerTip = hasStamp;
        out.colorJitterHue = hasStamp ? stH : skH;
        out.colorJitterSat = hasStamp ? stS : skS;
        out.colorJitterVal = hasStamp ? stL : skL;
        out.colorJitterFgBg = hasStamp ? st2 : sk2;
      } else {
        out.colorDynamicsOn = false;
      }
      // Pressure colour is independent of random colour (Procreate's own
      // dynamicsPressure{Hue,Saturation,Brightness,SecondaryColor} fields).
      // GoPaint stores these as signed percents for H/S/B and 0..100 for the
      // secondary colour. Only the nonnegative side is calibrated; negative
      // values stay in the raw snapshot and are not guessed into a target.
      const pColor = [
        [colorDyn.colorDynamicsPressureHue, 'colorPressureHue', 1],
        [colorDyn.colorDynamicsPressureSaturation, 'colorPressureSaturation', 1],
        [colorDyn.colorDynamicsPressureBrightness, 'colorPressureBrightness', 1],
        [colorDyn.colorDynamicsPressureSecondaryColor, 'colorPressureSecondary', 0]
      ];
      for (const [rawV, key, signed] of pColor) {
        const n = Number(rawV);
        if (!Number.isFinite(n)) continue;
        if (signed && n < 0) continue;
        if (n > 0) out[key] = Math.max(0, Math.min(1, n / 100));
      }
    }
    out.gopaintPropCount = Object.keys(props).length;
    return out;
  }

  /* 天生的压力曲线：属性块里 apply_preference_settings_pressure 的 tag 0x20 是 JSON 点集
     [{"x":0,"y":0},...,{"x":255,"y":255}]（x/y 0..255），全局压力响应曲线 */
  function extractPressureCurves(info) {
    info = infoBlock(info, 0xc0);
    const result = { global: null, parameters: {} };
    const le = function (b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; };
    for (let i = 0; i + 6 < info.length; i++) {
      if (info[i] !== 0x10 || info[i + 1] !== 0xC0) continue;
      const outerLen = le(info, i + 2);
      if (outerLen < 20 || i + 6 + outerLen > info.length) continue;
      let p = i + 6, end = i + 6 + outerLen, name = '', curve = null;
      while (p + 6 <= end) {
        const tag = info[p];
        if (info[p + 1] !== 0xC0) break;
        const len = le(info, p + 2);
        if (p + 6 + len > end) break;
        if (tag === 0x11) { try { name = util.utf8Decode(info.subarray(p + 6, p + 6 + len)); } catch (e) { name = ''; } }
        else if (tag === 0x20 && len > 1 && info[p + 6] === 0x5b) {
          try {
            const pts = JSON.parse(util.utf8Decode(info.subarray(p + 6, p + 6 + len)));
            if (Array.isArray(pts)) curve = pts;
          } catch (e) { /* ignore */ }
        }
        p += 6 + len;
      }
      if (curve && name === 'apply_preference_settings_pressure') result.global = curve;
      else if (curve && /_PressureCurve$/.test(name)) result.parameters[name] = curve;
    }
    return result;
  }

  /* 【第473轮】提取 brush_*.info 的 0xD0 资源块内嵌高清 PNG（shape / gray_shape / grain）。
     华为天生会画原生导出的 .gobrush 外层 shape_*.png / grain_*.png 常仅为 10x10 占位图，
     真正的高清笔尖（512²/800²，8-bit 黑底白图灰度）与纸纹（800²/1024²）嵌在 0xD0 记录的 tag 0x15 中。 */
  function extractResourcePngs(info, boundUuid) {
    const block = recordWalkPayload(info, 0xd0);
    const out = { shape: null, grayShape: null, grain: null };
    if (!block) return out;
    let p = 0;
    while (p + 6 <= block.length) {
      const tag = block[p], flag = block[p + 1], len = le32(block, p + 2), end = p + 6 + len;
      if (end > block.length || flag !== 0xd0) break;
      if (tag === 0x10) {
        let q = p + 6, name = '', data = null;
        while (q + 6 <= end) {
          const t2 = block[q], f2 = block[q + 1], l2 = le32(block, q + 2), e2 = q + 6 + l2;
          if (e2 > end || f2 !== 0xd0) break;
          if (t2 === 0x11) name = textAt(block, q + 6, e2).replace(/\u0000+$/, '');
          else if (t2 === 0x15 && l2 >= 8) data = block.subarray(q + 6, e2);
          q = e2;
        }
        if (boundUuid && q !== end) return {};
        if (data && png.isPng(data)) {
          const field = /^shape_.*\.png$/i.test(name) ? 'shape'
            : /^gray_shape_.*\.png$/i.test(name) ? 'grayShape' : /^grain_.*\.png$/i.test(name) ? 'grain' : null;
          if (boundUuid) {
            const prefix = field === 'grayShape' ? 'gray_shape' : field;
            if (!field || out[field] || name.toLowerCase() !== prefix + '_' + boundUuid + '.png') return {};
          }
          if (field) out[field] = data;
        } else if (boundUuid) return {};
      }
      p = end;
    }
    return boundUuid && p !== block.length ? {} : out;
  }

  function decodePng(bytes, mask) {
    try {
      if (!png.isPng(bytes)) return null;
      const img = png.decode(bytes);
      if (!img.width || !img.height) return null;
      if (mask === false) return { w: img.width, h: img.height, rgba: img.rgba };
      if (mask === 'lum') {
        const rgba = img.rgba;
        let hasClearBg = false;
        for (let i = 3; i < rgba.length; i += 4) {
          if (rgba[i] < 16) { hasClearBg = true; break; }
        }
        if (hasClearBg) return { w: img.width, h: img.height, rgba: png.toMaskRgba(rgba) };
        const out = new Uint8Array(rgba.length);
        for (let i = 0; i < rgba.length; i += 4) {
          const lum = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
          const a = rgba[i + 3];
          out[i] = 255; out[i + 1] = 255; out[i + 2] = 255;
          out[i + 3] = a === 255 ? lum : Math.round(lum * a / 255);
        }
        return { w: img.width, h: img.height, rgba: out };
      }
      return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
    } catch (e) {
      return null;
    }
  }

  // 每个 brush_*.info 的 C018 独立，不能用主笔猜副笔，也不能把流量归到透明度。
  function pressureAxes(values, warnings, label) {
    const size = values.pencilPressureSize;
    const alpha = values.pencilPressureAlpha;
    const flow = values.pencilPressureFlow;
    const axes = [size, alpha, flow];
    if (axes.some(n => n < 0)) warnings.push(label + '：负向压感保留在原生属性中，跨格式不按正向压感开启。');
    if (axes.some(n => n > 0 && n < 100)) warnings.push(label + '：非满量程压感跨格式近似换算，不代表响应强度相同。');
    if (flow > 0) warnings.push(label + '：流量压感独立于不透明度，只有支持独立流量控制的目标可映射。');
    return {
      pressure: size > 0 || alpha > 0,
      pressureSize: size > 0,
      pressureOpacity: alpha > 0,
      dynamicsControlFlow: flow === undefined ? undefined : (flow > 0 ? 2 : 0)
    };
  }

  // 华为「圆度」图表的绿点旋转、蓝点压扁。35 条原生 GRAPH 记录的范围分别是
  // ±3141593 和 0..1000000；按微弧度和压缩比例换算，实际笔迹方向/比例仍待真机标定。
  // shapeRotation 是路径跟随强度，shapeFixRollAngle 则是初始侧旋开关，都不是固定角。
  function shapeGeometry(props, warnings, label) {
    const raw = props.values;
    const turn = raw.shapeRotationAngle;
    const compression = raw.shapeCompression;
    const graph = function (key, lo, hi) {
      const m = props.meta[key];
      return m && m.type === 'GRAPH' && m.min === lo && m.max === hi && raw[key] >= lo && raw[key] <= hi;
    };
    const angle = graph('shapeRotationAngle', -3141593, 3141593)
      ? Math.max(-180, Math.min(180, turn * 180 / (Math.PI * 1e6))) : undefined;
    const roundness = graph('shapeCompression', 0, 1000000) ? (1000000 - compression) / 10000 : undefined;
    if ((turn !== undefined && angle === undefined) || (compression !== undefined && roundness === undefined))
      warnings.push(label + '：形状图表刻度未知，保留原生值，不按固定角度或圆度猜测。');
    const stylus = !!(raw.shapeControl || raw.shapeAzimuth);
    const follows = !stylus && raw.shapeRotation === 100;
    if (stylus || (raw.shapeRotation && raw.shapeRotation !== 100))
      warnings.push(label + '：方位、侧旋或部分/反向旋转只在原格式保留，跨格式不当作完整路径跟随。');
    return {
      angle, roundness, dynamicsControlAngle: follows ? 6 : undefined, bruRotationMode: follows ? 1 : 0,
      shapeAzimuth: raw.shapeAzimuth === 1 ? true : undefined,
      // GoPaint 标签与统一轴相反：shapeFlipY=水平翻转=flipX；shapeFlipX=垂直翻转=flipY。
      flipX: !!Number(raw.shapeFlipY), flipY: !!Number(raw.shapeFlipX)
    };
  }

  // 平铺周期以画布像素计；主、副笔的比例要分别除以各自的纹理图宽度。
  // 真机标定 5/25/50 → 14.4/360/1440 px（300dpi），并非 7/180/720 的半周期。
  function grainFields(params, grain) {
    // Same 2048px grain at 50: a 16-repeat tile measured 90px in
    // rolling mode and 156.25px in fixed mode (MatePad, r832).
    const k = params.fixedGrain ? 1 : GOPAINT_TILE_K;
    return {
      ...(params.fixedGrain && grain ? {textureCanvasSpace:true} : {}),
      hasTexture: (params.textureDepth || 0) > 0,
      textureDepth: params.textureDepth || 0,
      textureBrightness: params.textureBrightness,
      textureContrast: params.textureContrast,
      grainDepthMinimum: params.grainDepthMinimum,
      grainDepthJitter: params.grainDepthJitter,
      textureOffsetJitter: params.textureOffsetJitter,
      gopaintGrainScale: params.grainScale,
      textureScale: (grain && grain.w > 0 && params.grainScale > 0)
        ? Math.round(k * params.grainScale * params.grainScale / grain.w * 10000) / 10000 : undefined
    };
  }

  function linkedSubUuid(info) {
    const tags = extractParamTags(info);
    return tags[34] ? readTlvString(tags[34]).trim() : '';
  }

  function parseOne(bytes, fileName) {
    const warnings = [];
    const entries = zip.read(bytes);
    let shape = null, grain = null, snapshot = null, infoFile = null, brushUuid = '';
    let shapeUuid = '', grainUuid = '';
    const infoFiles = [];
    for (const e of entries) {
      if (e.dir) continue;
      let data;
      try {
        data = e.data();
      } catch (err) {
        warnings.push('天生会画条目 ' + e.name + ' 读取失败：' + (err && err.message || err));
        continue;
      }
      if (/^shape_.*\.png$/i.test(e.name)) {
        shape = decodePng(data);
        shapeUuid = e.name.replace(/^shape_/i, '').replace(/\.png$/i, '');
      } else if (/^grain_.*\.png$/i.test(e.name)) {
        grain = decodePng(data, false);
        grainUuid = e.name.replace(/^grain_/i, '').replace(/\.png$/i, '');
      } else if (/^snapshot_light_.*\.png$/i.test(e.name)) snapshot = snapshot || decodePng(data);
      else if (/^snapshot_.*\.png$/i.test(e.name)) snapshot = snapshot || decodePng(data);
      else if (/^brush_.*\.info$/i.test(e.name)) {
        infoFiles.push({ uuid: e.name.replace(/^brush_/i, '').replace(/\.info$/i, ''), data: data });
      }
    }
    /* 双笔刷的 .gobrush 里有两条 brush_*.info：主笔刷一条、副笔刷「<名>-副」一条，
       而 shape/grain 资源只属于主笔刷。以前是「后出现的覆盖前面的」——读出来的是副笔刷的
       属性块（75 条，主笔刷 119 条），连笔刷名都变成「-副」。
       现在按 shape（其次 grain）的 uuid 大小写不敏感配对；若无外层图命中且存在多份 .info，
       再按 paramTags[34] 非空或 doubleBrushSwitch === 1 识别主笔，最后才退回第一条。 */
    const shapeUuidLower = shapeUuid.toLowerCase();
    const grainUuidLower = grainUuid.toLowerCase();
    let picked = (shapeUuidLower && infoFiles.find(function (x) { return x.uuid.toLowerCase() === shapeUuidLower; })) ||
      (grainUuidLower && infoFiles.find(function (x) { return x.uuid.toLowerCase() === grainUuidLower; })) ||
      null;
    if (!picked && infoFiles.length > 1) {
      picked = infoFiles.find(function (x) { return !!linkedSubUuid(x.data); }) ||
        infoFiles.find(function (x) { return extractProps(x.data).values.doubleBrushSwitch === 1; }) ||
        null;
    }
    if (!picked) picked = infoFiles[0] || null;
    if (picked) { infoFile = picked.data; brushUuid = picked.uuid; }
    if (infoFile) {
      const resPngs = extractResourcePngs(infoFile);
      const embShapeBytes = resPngs.shape || resPngs.grayShape;
      if (embShapeBytes) {
        const embShape = decodePng(embShapeBytes, 'lum');
        if (embShape && (!shape || embShape.w * embShape.h > shape.w * shape.h)) shape = embShape;
      }
      if (resPngs.grain) {
        const embGrain = decodePng(resPngs.grain, false);
        if (embGrain && (!grain || embGrain.w * embGrain.h > grain.w * grain.h)) grain = embGrain;
      }
    }
    let name = infoFile ? nameFromInfo(infoFile) : '';
    if (!name) name = (fileName || 'gobrush').replace(/\.[^.]+$/, '');
    const params = infoFile ? extractParams(infoFile, true) : { size: 0 };
    const pressureCurves = infoFile ? extractPressureCurves(infoFile) : {global:null,parameters:{}};
    /* 属性/参数块的原始快照：写侧只能「透传它没有专门映射的属性」，没有这份快照就只能
       整块用模板（真实导出「调色刀」）的值覆盖掉源笔刷（原生样本 22~34/119 项被改）。 */
    const props = infoFile ? extractProps(infoFile) : { values: {}, meta: {}, curves: {}, block: null };
    const paramTags = infoFile ? extractParamTags(infoFile) : {};
    const axes = pressureAxes(props.values, warnings, '天生会画');
    if (!shape) warnings.push('该 .gobrush 没有 shape PNG，转换时会生成程序化笔尖');
    warnings.push('天生会画尺寸按300dpi真机近似标定换算为像素（尺寸百分比会取整）；其他DPI、画布缩放和真实压感笔迹仍待核对，可用「整体尺寸倍数」微调');
    // Keep source pixels; logical brush diameter is independent of resolution.
    const tip = shape;
    // Empirical 300dpi calibration on MatePad MRDI-W10 / GoPaint 16.0.0.250:
    // 8/35/70 maximum at a 100% toolbar produced 20/82/162px solid strokes.
    // 2.3px per bound unit excludes the roughly 1-2px raster edge; this is
    // an approximation, not a documented cross-device physical unit.
    const maxSizePct = params.maxSizePct > 0 ? params.maxSizePct : 262;
    const minSizePct = params.minSizePct || 0;
    const sizePx = params.size >= 0 && params.size <= 100
      ? Math.max(1, (minSizePct + (maxSizePct - minSizePct) * params.size / 100) * 2.3) : 100;
    const spacingPct = spacingFromProps(props);
    let opacity = params.opacity === undefined ? 1 : Math.max(0, Math.min(1, params.opacity / 100));
    const brush = {
      name: name,
      gopaintUuid: brushUuid,
      tip: tip,
      grain: grain,
      sizePx: sizePx,
      gopaintMaxSizePct: params.maxSizePct,
      spacingPct: spacingPct,
      opacity: opacity,
      // 原始素材决定边缘；未发现独立硬度，不能把所有位图都标成 100% 硬度。
      ...shapeGeometry(props, warnings, '天生会画'),
      ...axes,
      minSizeRatio: (params.minSizeRatio !== undefined ? params.minSizeRatio : 1),
      minOpacityRatio: (params.minOpacityRatio !== undefined ? params.minOpacityRatio : 1),
      flowPct: (params.flowPct !== undefined ? params.flowPct : 1),
      scatterOn: (params.scatter || 0) > 0,
      scatterPct: params.scatter || 0,
      /* 【第409轮（作者：Lead）】extractParams 新增的映射要在这里显式接出来，
         否则统一模型拿不到（真样本 119 个属性里，此前只有 12 个进得来）。 */
      dualOn: params.dualOn,
      dualBlendMode: params.dualBlendMode,
      dualOutline: params.dualOutline,
      jitterSizePct: params.jitterSizePct,
      jitterOpacityPct: params.jitterOpacityPct,
      sizeJitterPct: params.sizeJitterPct,
      opacityJitterPct: params.opacityJitterPct,
      roundnessJitterPct: params.roundnessJitterPct,
      ...(params.dynamicsControlRoundness !== undefined ? { dynamicsControlRoundness: params.dynamicsControlRoundness } : {}),
      ...(params.minRoundnessRatio !== undefined ? { minRoundnessRatio: params.minRoundnessRatio } : {}),
      speedSizePct: params.speedSizePct,
      speedOpacityPct: params.speedOpacityPct,
      speedSizeDyn: params.speedSizeDyn,
      speedOpacityDyn: params.speedOpacityDyn,
      tiltSizeDyn: params.tiltSizeDyn,
      tiltOpacityDyn: params.tiltOpacityDyn,
      ...(params.tiltRoundnessDyn !== undefined ? { tiltRoundnessDyn: params.tiltRoundnessDyn } : {}),
      tiltGradationDyn: params.tiltGradationDyn,
      tiltSpreadDyn: params.tiltSpreadDyn,
      tiltAngleDeg: params.tiltAngleDeg,
      smoothingStrength: params.smoothingStrength,
      wetEdgesOn: params.wetEdgesOn,
      wetEdgesAmount: params.wetEdgesAmount,
      burntEdgesAmount: params.burntEdgesAmount,
      alphaThreshold: params.alphaThreshold,
      alphaThresholdAmount: params.alphaThresholdAmount,
      taperOn: params.taperOn,
      taperSize: params.taperSize,
      taperOpacity: params.taperOpacity,
      taperStartLength: params.taperStartLength,
      taperEndLength: params.taperEndLength,
      colorDynamicsOn: params.colorDynamicsOn,
      colorPerTip: params.colorPerTip,
      colorJitterHue: params.colorJitterHue,
      colorJitterSat: params.colorJitterSat,
      colorJitterVal: params.colorJitterVal,
      colorJitterFgBg: params.colorJitterFgBg,
      colorPressureHue: params.colorPressureHue,
      colorPressureSaturation: params.colorPressureSaturation,
      colorPressureBrightness: params.colorPressureBrightness,
      colorPressureSecondary: params.colorPressureSecondary,
      gopaintColorDynamics: params.gopaintColorDynamics,
      gopaintPropCount: params.gopaintPropCount,
      jitterPct: params.jitter === undefined ? 0 : params.jitter,
      falloffPct: params.falloff === undefined ? 0 : params.falloff,
      scatterCount: 1,
      scatterBothAxes: true,
      gopaintPressureCurve: pressureCurves.global || undefined,
      gopaintPressureCurves: pressureCurves.parameters,
      pressureCurve: (function () {
        const g = pressureCurves.global;
        if (!Array.isArray(g) || g.length < 2) return undefined;
        const linear = g.length === 2 && g[0].x === 0 && g[0].y === 0 && g[1].x === 255 && g[1].y === 255;
        if (linear) return undefined;
        return g.map(function (pt) {
          return { x: Math.max(0, Math.min(1, Number(pt.x) / 255)), y: Math.max(0, Math.min(1, Number(pt.y) / 255)) };
        });
      })(),
      ...grainFields(params, grain),
      /* 属性块全量（119 条自描述记录）。写侧 gobrushWrite 用它做「只透传未知、不覆盖已知」：
         gopaintProps   = {属性 key: 0x18 当前值}
         gopaintPropMeta= {属性 key: {type, group, min, max}}
         gopaintPropBlock = 原始记录流（模板里没有的属性要追加记录时用）
         gopaintParams  = {参数 tag: payload}
         gopaintPropBase= 写侧显式映射依赖的那几个字段在「刚解析完」时的值——写的时候拿它和
                          当前值比，就知道用户到底动没动这一项（不动就照抄源值，动了才按映射写）。 */
      // R871. With moving grain +100 follows a horizontal, vertical or
      // diagonal stroke. A fraction is not a fixed rotation in radians.
      ...(props.values.grainMode === 0 && props.values.grainRotation === 100
        ? {grainRotationFollow:true} : {}),
      ...(Number.isFinite(props.values.grainRotation) ? {gopaintGrainRotation:props.values.grainRotation} : {}),
      ...(props.values.propertiesPixelate === undefined ? {} : {gopaintPixelate:props.values.propertiesPixelate === 1}),
      ...(props.values.propertiesPixelateGridOnPen === undefined ? {} :
        {gopaintGridOnPen:props.values.propertiesPixelateGridOnPen === 1}),
      ...(Number.isFinite(props.values.propertiesPixelateGridSpacing)
        ? {gopaintGridSpacing:props.values.propertiesPixelateGridSpacing} : {}),
      canvasBlendMode: ir.CANVAS_BLEND.fromAny(props.values.renderingBlendMode, 'gopaint'),
      textureBlendMode: ir.goGrainName(props.values.grainBlendMode),
      gopaintProps: props.values,
      gopaintPropMeta: props.meta,
      gopaintPropCurves: props.curves,
      gopaintPropBlock: props.block || undefined,
      gopaintParams: paramTags,
      gopaintPropBase: {
        name: name,
        sizePx: sizePx,
        gopaintMaxSizePct: params.maxSizePct,
        minSizeRatio: (params.minSizeRatio !== undefined ? params.minSizeRatio : 1),
        minOpacityRatio: (params.minOpacityRatio !== undefined ? params.minOpacityRatio : 1),
        spacingPct: spacingPct,
        opacity: opacity,
        flowPct: (params.flowPct !== undefined ? params.flowPct : 1),
        scatterOn: (params.scatter || 0) > 0,
        scatterPct: params.scatter || 0,
        jitterPct: params.jitter === undefined ? 0 : params.jitter,
        falloffPct: params.falloff === undefined ? 0 : params.falloff,
        hasTexture: (params.textureDepth || 0) > 0,
        textureDepth: params.textureDepth || 0,
        textureBrightness: params.textureBrightness,
        textureContrast: params.textureContrast,
        grainDepthMinimum: params.grainDepthMinimum,
        grainDepthJitter: params.grainDepthJitter,
        textureOffsetJitter: params.textureOffsetJitter,
        gopaintGrainScale: params.grainScale,
        sizeJitterPct: params.sizeJitterPct,
        opacityJitterPct: params.opacityJitterPct,
        jitterSizePct: params.jitterSizePct,
        jitterOpacityPct: params.jitterOpacityPct,
        roundnessJitterPct: params.roundnessJitterPct,
        ...(params.dynamicsControlRoundness !== undefined ? { dynamicsControlRoundness: params.dynamicsControlRoundness } : {}),
        ...(params.minRoundnessRatio !== undefined ? { minRoundnessRatio: params.minRoundnessRatio } : {}),
        speedSizePct: params.speedSizePct,
        speedOpacityPct: params.speedOpacityPct,
        speedSizeDyn: params.speedSizeDyn,
        speedOpacityDyn: params.speedOpacityDyn,
        tiltSizeDyn: params.tiltSizeDyn,
        tiltOpacityDyn: params.tiltOpacityDyn,
        ...(params.tiltRoundnessDyn !== undefined ? { tiltRoundnessDyn: params.tiltRoundnessDyn } : {}),
        tiltGradationDyn: params.tiltGradationDyn,
        tiltSpreadDyn: params.tiltSpreadDyn,
        tiltAngleDeg: params.tiltAngleDeg,
        shapeAzimuth: props.values.shapeAzimuth === 1 ? true : undefined,
        smoothingStrength: params.smoothingStrength,
        wetEdgesOn: params.wetEdgesOn,
        wetEdgesAmount: params.wetEdgesAmount,
        taperOn: params.taperOn,
        taperSize: params.taperSize,
        taperOpacity: params.taperOpacity,
        taperStartLength: params.taperStartLength,
        taperEndLength: params.taperEndLength,
        colorDynamicsOn: params.colorDynamicsOn,
        colorPerTip: params.colorPerTip,
        colorJitterHue: params.colorJitterHue,
        colorJitterSat: params.colorJitterSat,
        colorJitterVal: params.colorJitterVal,
        colorJitterFgBg: params.colorJitterFgBg,
        colorPressureHue: params.colorPressureHue,
        colorPressureSaturation: params.colorPressureSaturation,
        colorPressureBrightness: params.colorPressureBrightness,
        colorPressureSecondary: params.colorPressureSecondary,
        flipX: !!Number(props.values.shapeFlipY),
        flipY: !!Number(props.values.shapeFlipX),
        dualOn: params.dualOn,
        dualBlendMode: params.dualBlendMode,
        dualOutline: params.dualOutline,
        pressureCurve: pressureCurves.global ? JSON.stringify(pressureCurves.global) : null
      },
      source: 'gopaint'
    };
    // A confirmed Shape > Scatter rotates the dab. Without Stroke >
    // Jitter there is no displacement of the centre (MRDI-W10, 16.0.0.256).
    // Keep the original slider in scatterPct for native editor round trips,
    // but do not enable positional scattering on subsequent conversions.
    const shapeAxis = props.meta.shapeScatter, positionAxis = props.meta.strokeJitter;
    if (!params.dualOn && props.values.shapeRandomized === 0 &&
        props.values.strokeJitter === 0 && params.scatter > 0 && params.scatter <= 100 &&
        shapeAxis?.type === 'VALUE' && shapeAxis.group === 'shapeAction' &&
        shapeAxis.min === 0 && shapeAxis.max === 200 &&
        positionAxis?.type === 'VALUE' && positionAxis.group === 'strokeProperties' &&
        positionAxis.min === 0 && positionAxis.max === 200) {
      brush.angleJitterDeg = brush.gopaintPropBase.angleJitterDeg = params.scatter * 1.8;
      brush.scatterOn = brush.gopaintPropBase.scatterOn = false;
      brush.scatterBothAxes = false;
    }
    if (params.dualOn && infoFiles.length >= 2) {
      const subRef = paramTags[34] ? readTlvString(paramTags[34]).trim().toLowerCase() : '';
      const subEntry = (subRef && infoFiles.find(function (x) { return x !== picked && x.uuid.toLowerCase() === subRef; })) ||
        infoFiles.find(function (x) { return x !== picked; });
      if (subEntry && subEntry.data) {
        const subRes = extractResourcePngs(subEntry.data);
        const subTip = (subRes.shape || subRes.grayShape) ? decodePng(subRes.shape || subRes.grayShape, 'lum') : null;
        const subGrain = subRes.grain ? decodePng(subRes.grain, false) : null;
        const subParams = extractParams(subEntry.data);
        const subRecords = extractProps(subEntry.data);
        const subProps = subRecords.values;
        const subAxes = pressureAxes(subProps, warnings, '天生会画副笔');
        const subGeometry = shapeGeometry(subRecords, warnings, '天生会画副笔');
        const subMax = subParams.maxSizePct > 0 ? subParams.maxSizePct : 262;
        const subMin = subParams.minSizePct || 0;
        const subSizePx = subParams.size >= 0 && subParams.size <= 100
          ? Math.max(1, (subMin + (subMax - subMin) * subParams.size / 100) * 2.3) : sizePx;
        const subSpacing = spacingFromProps(subRecords);
        const subOpacity = subParams.opacity === undefined ? 1 : Math.max(0, Math.min(1, subParams.opacity / 100));
        const subScatter = subParams.scatter || 0;
        const subName = nameFromInfo(subEntry.data) || (name + '-副');
        brush.dualTip = subTip || null;
        brush.dualSubBrush = {
          name: subName,
          source: 'gopaint',
          _gopaintSubUuid: subEntry.uuid,
          gopaintProps: {
            strokeSpacing: subProps.strokeSpacing,
            pencilPressureSize: subProps.pencilPressureSize,
            pencilPressureAlpha: subProps.pencilPressureAlpha,
            pencilPressureFlow: subProps.pencilPressureFlow
          },
          ...subAxes,
          minSizeRatio: subParams.minSizeRatio === undefined ? 1 : subParams.minSizeRatio,
          minOpacityRatio: subParams.minOpacityRatio === undefined ? 1 : subParams.minOpacityRatio,
          tip: subTip || null,
          grain: subGrain || null,
          sizePx: subSizePx,
          spacingPct: subSpacing,
          opacity: subOpacity,
          flowPct: subParams.flowPct !== undefined ? subParams.flowPct : 1,
          ...subGeometry,
          gopaintPropBase: {
            ...subGeometry, spacingPct:subSpacing, sizePx:subSizePx, diameter:Math.max(1, Math.round(subSizePx)),
            minSizeRatio:subParams.minSizeRatio ?? 1, opacity:subOpacity, minOpacityRatio:subParams.minOpacityRatio ?? 1,
            flowPct:subParams.flowPct ?? 1, dynamicsControlFlow:subAxes.dynamicsControlFlow
          },
          gopaintPropMeta: {strokeSpacing:subRecords.meta.strokeSpacing,
            pencilPressureFlow:subRecords.meta.pencilPressureFlow},
          scatterOn: subScatter > 0,
          scatterPct: subScatter,
          // 原生副笔拥有独立的纹理值与资源，不能把主笔比例或模板的 1 套过来。
          ...grainFields(subParams, subGrain),
          jitterPct: subParams.jitter === undefined ? 0 : subParams.jitter
        };
        brush.dualBrush = {
          enabled: true,
          diameter: Math.max(1, Math.round(subSizePx)),
          spacing: subSpacing,
          opacity: subOpacity,
          ...subGeometry,
          useScatter: subScatter > 0,
          scatterPct: subScatter,
          scatter: subScatter,
          tip: subTip || null
        };
      }
    }
    // 原生基线记录的是刚解析的统一模型，不是另造的默认值。只有对应通道
    // 真被修改，写侧才覆盖 C018；否则保留原始强度（含负值）。
    ['pressure', 'pressureSize', 'pressureOpacity', 'dynamicsControlFlow', 'angle', 'roundness', 'dynamicsControlAngle', 'bruRotationMode',
      'taperOn', 'taperSize', 'taperOpacity', 'taperStartLength', 'taperEndLength',
      'smudgeOn', 'smudgeAmount', 'smudgeSize', 'smudgeOpacity',
      'canvasBlendMode', 'textureBlendMode', 'grainRotationFollow', 'gopaintGrainRotation',
      'gopaintPixelate', 'gopaintGridSpacing', 'gopaintGridOnPen',
      'wetEdgesOn', 'wetEdgesAmount', 'burntEdgesAmount', 'alphaThreshold', 'alphaThresholdAmount', 'smoothingStrength', 'textureScale'
    ].forEach(function (k) { brush.gopaintPropBase[k] = brush[k]; });
    // 第303轮：记录原始笔尖/纹理指纹，供写侧判断参数改动时是否可原位改写 .info（保住 0xd0 原生资源与 UUID）
    brush._rawTipState = util.brushFingerprint({ tip: brush.tip });
    brush._rawGrainState = util.brushFingerprint({ grain: brush.grain });
    brush._rawDualTipState = util.brushFingerprint({ dualTip: brush.dualTip, subTip: brush.dualSubBrush && brush.dualSubBrush.tip });
    brush._rawDualGrainState = util.brushFingerprint({ grain: brush.dualSubBrush && brush.dualSubBrush.grain });
    if (brush.hasTexture && brush.gopaintGrainRotation && !brush.grainRotationFollow)
      warnings.push('天生会画的纹理旋转部分跟随或负向刻度仅原格式保留，跨格式未转成固定角度');
    if (brush.gopaintPixelate) warnings.push('天生会画的像素化及网格仅原格式保留');
    if (brush.canvasBlendMode === 'behind') warnings.push('天生会画的「背后」可转入 Procreate 和 Krita，其他目标请核对叠色顺序');
    return { brush: brush, snapshot: snapshot, warnings: warnings };
  }

  function parse(bytes, fileName, depth) {
    depth = depth || 0;
    if (depth > 16) throw new Error('GoPaint笔刷组嵌套过深');
    if (!zip.isZip(bytes)) throw new Error('.gobrush 不是 ZIP 容器（请提供样例以便适配）');
    const entries = zip.read(bytes);
    const inner = [];
    const groupWarnings = [];
    let groupName = '';
    let groupInfoFailed = false;
    for (const e of entries) {
      if (e.dir) continue;
      if (/\.gobrush(es)?$/i.test(e.name)) inner.push({ name: e.name, entry: e });
      else if (/^brushgroup\.info$/i.test(e.name)) {
        // real brushgroup.info = u16(3,2,9) + u32(restLen) + tag0 flag0xA0 payload {
        //   tag1 uuid string, tag2 group name (UTF-8), tag3 u32 }
        try {
          const raw = e.data();
          let parsed = '';
          try {
            if (raw.length > 10) {
              const rest = (raw[6] | (raw[7] << 8) | (raw[8] << 16) | (raw[9] << 24)) >>> 0;
              let i = 10;
              const end = Math.min(raw.length, 10 + rest);
              while (i + 6 <= end) {
                const tag = raw[i], flag = raw[i + 1];
                const len = (raw[i + 2] | (raw[i + 3] << 8) | (raw[i + 4] << 16) | (raw[i + 5] << 24)) >>> 0;
                if (i + 6 + len > end) break;
                const payload = raw.subarray(i + 6, i + 6 + len);
                if (flag === 0xa0 && tag === 0) {
                  // outer record -> walk nested
                  let j = 0;
                  while (j + 6 <= payload.length) {
                    const t2 = payload[j], f2 = payload[j + 1];
                    const l2 = (payload[j + 2] | (payload[j + 3] << 8) | (payload[j + 4] << 16) | (payload[j + 5] << 24)) >>> 0;
                    if (j + 6 + l2 > payload.length) break;
                    if (f2 === 0xa0 && t2 === 2) parsed = util.utf8Decode(payload.subarray(j + 6, j + 6 + l2)).trim();
                    j += 6 + l2;
                  }
                }
                i += 6 + len;
              }
            }
          } catch (err) { parsed = ''; }
          if (parsed) { groupName = parsed; continue; }
          const txt = util.utf8Decode(raw);
          const re = /[\u4e00-\u9fffA-Za-z0-9][\u4e00-\u9fffA-Za-z0-9 _\-]{0,39}/g;
          let mm, best = '';
          while ((mm = re.exec(txt))) {
            if (mm[0].trim().length > best.trim().length) best = mm[0].trim();
          }
          groupName = best || '';
        } catch (err) {
          groupInfoFailed = true;
          groupWarnings.push(e.name + ' 解析失败：' + (err && err.message || err));
        }
      }
    }
    if (!inner.length) {
      const one = parseOne(bytes, fileName);
      one.brush._rawGobrush = bytes;
      one.brush._rawBrushState = util.brushFingerprint(one.brush);
      return { brushes: [one.brush], warnings: one.warnings.concat(groupWarnings), snapshot: one.snapshot, groupName: '' };
    }
    const brushes = [], warnings = new Set(groupWarnings);
    let snapshot = null;
    let skippedCount = 0;
    for (const ib of inner) {
      try {
        const one = parse(ib.entry.data(), ib.name, depth + 1);
        if (one.skippedCount) skippedCount += one.skippedCount;
        if (!snapshot && one.snapshot) snapshot = one.snapshot;
        one.brushes.forEach(function (b) {
          if (!b.name) b.name = groupName;
          if (!b.group && groupName) b.group = groupName;
          brushes.push(b);
        });
        // A later member may be the only one with a signed or layered
        // control. Preserve that notice without repeating group-wide ones.
        for (const warning of one.warnings) warnings.add(warning);
      } catch (err) {
        skippedCount++;
        warnings.add(ib.name + ' 解析失败：' + (err && err.message || err));
      }
    }
    if (!brushes.length) throw new Error('.gobrushes 中没有可解析的笔刷');
    if (groupName) warnings.add('笔刷集名称：' + groupName);
    if (skippedCount === 0 && !groupInfoFailed) {
      const rawGroup = {bytes:bytes,count:brushes.length,name:groupName};
      brushes.forEach(function (b, index) {
        b._rawGoGroup = rawGroup; b._rawGoIndex = index;
        b._rawBrushState = util.brushFingerprint(b);
      });
    } else {
      brushes.forEach(function (b) {
        b._rawBrushState = util.brushFingerprint(b);
      });
    }
    return { brushes: brushes, warnings: [...warnings], snapshot: snapshot, groupName: groupName, skippedCount: skippedCount };
  }

  // 只认证实际观察到的双笔容器：外层素材属于主笔，副笔的素材在自己的 D0 记录，
  // B001 与文件名一致，而且主笔 B022 明确指向副笔。不能凭“有两份 info”猜关联。
  function verifiedNativeDual(entries, primary, secondary, maxShape, maxGrain) {
    const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
    if (!uuid.test(primary || '') || !uuid.test(secondary || '') || primary.toLowerCase() === secondary.toLowerCase()) return false;
    const keyed = new Map();
    for (const entry of entries) {
      const key = entry.name.toLowerCase();
      if (keyed.has(key) || /[\\/]/.test(key)) return false;
      keyed.set(key, entry);
    }
    primary = primary.toLowerCase();
    secondary = secondary.toLowerCase();
    const infoFiles = [...keyed.keys()].filter(k => /^brush_.*\.info$/i.test(k));
    const outerShape = keyed.get('shape_' + primary + '.png');
    const outerGrain = keyed.get('grain_' + primary + '.png');
    if (infoFiles.length !== 2 || !outerShape || !outerGrain ||
        [...keyed.keys()].filter(k => /^(shape|grain)_.*\.png$/i.test(k)).length !== 2) return false;
    const m = keyed.get('brush_' + primary + '.info'), s = keyed.get('brush_' + secondary + '.info');
    if (!m || !s) return false;
    function fits(data, cap) {
      if (!data || data.length < 33 || !png.isPng(data) || textAt(data, 12, 16) !== 'IHDR') return false;
      const read = new DataView(data.buffer, data.byteOffset, data.byteLength);
      const w = read.getUint32(16), h = read.getUint32(20);
      return !!(w && h && Math.max(w, h) <= cap);
    }
    function layer(info, name, child) {
      const tags = extractParamTags(info);
      if (!tags[1] || textAt(tags[1], 0, tags[1].length).toLowerCase() !== name ||
          !tags[34] || textAt(tags[34], 0, tags[34].length).toLowerCase() !== child) return false;
      const props = extractProps(info);
      const mode = props.meta.doubleBrushSwitch;
      if (!props.block || (child ? props.values.doubleBrushSwitch !== 1 || mode?.type !== 'TITLE_SWITCH' || mode?.group !== 'doubleBrush'
        : props.values.doubleBrushSwitch === 1)) return false;
      const res = extractResourcePngs(info, name);
      return fits(res.shape, maxShape) && fits(res.grayShape, maxShape) && fits(res.grain, maxGrain);
    }
    return fits(outerShape.data(), maxShape) && fits(outerGrain.data(), maxGrain) &&
      layer(m.data(), primary, secondary) && layer(s.data(), secondary, '');
  }

  const api = { isGobrush, isGobrushSet, parse, extractProps, extractParamTags, verifiedNativeDual, stampDistancePct, scatterForExport, STAMP_MAX_STEP };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { gobrush: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
