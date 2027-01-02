/* Adobe ABR (Photoshop brush) parser -> normalized brushes */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  function req(p) { return require(p); }
  const util = isNode ? req('./util.js') : root.BC.util;
  const ir = isNode ? req('./ir.js') : root.BC.ir;
  const desc = isNode ? req('./descriptor.js') : root.BC.descriptor;
  const patternTpl = isNode ? req('./abrPatternTemplate.js') : (root.BC.abrPatternTemplate || null);
  function isAbr(bytes) {
    if (bytes.length < 8) return false;
    if (util.ascii(bytes, 0, 4) === '8BPS') return true;
    const major = util.u16(bytes, 0);
    if (major === 1 || major === 2) return true; // legacy entry stream (no 8BPS / no 8BIM)
    return [6, 7, 9, 10].indexOf(major) >= 0 && util.ascii(bytes, 4, 4) === '8BIM';
  }

  // 直接解到目标行。短行仍报错，越过行末的 run 只保留本行像素。
  function packbitsDecode(row, out, start, length) {
    let i = 0, pos = start;
    const end = start + length;
    while (i < row.length && pos < end) {
      const n = (row[i++] << 24) >> 24;
      if (n >= 0) {
        const count = Math.min(n + 1, row.length - i, end - pos);
        for (let k = 0; k < count; k++) out[pos++] = row[i++];
      } else if (n !== -128) {
        if (i >= row.length) break;
        const next = Math.min(end, pos + 1 - n);
        out.fill(row[i++], pos, next);
        pos = next;
      }
    }
    return pos === end;
  }

  function decodeBitmap(pixels, header) {
    const w = header.width, h = header.height, bpp = header.depth === 16 ? 2 : 1;
    const need = w * h * bpp;
    if (header.compression === 0) {
      const data = pixels.subarray(0, need);
      return { w, h, bpp, data: data.length === need ? data : null };
    }
    // RLE: h * 2-byte row counts, then PackBits rows
    const countsLen = h * 2;
    if (pixels.length < countsLen) return null;
    const out = new Uint8Array(need);
    let pos = countsLen;
    for (let row = 0; row < h; row++) {
      const cnt = (pixels[row * 2] << 8) | pixels[row * 2 + 1];
      if (pos + cnt > pixels.length) return null;
      const rowData = pixels.subarray(pos, pos + cnt);
      pos += cnt;
      if (!packbitsDecode(rowData, out, row * w * bpp, w * bpp)) return null;
    }
    return { w, h, bpp, data: out };
  }

  function findHeader(body, documented) {
    function at(off) {
      if (off + 19 > body.length) return null;
      const top = util.i32(body, off), left = util.i32(body, off + 4),
        bottom = util.i32(body, off + 8), right = util.i32(body, off + 12);
      const depth = util.u16(body, off + 16), compression = body[off + 18];
      const w = right - left, h = bottom - top;
      if (depth !== 8 && depth !== 16) return null;
      if (compression > 2) return null;
      if (w <= 0 || h <= 0 || w > 8192 || h > 8192) return null;
      if (Math.abs(top) > 65000 || Math.abs(left) > 65000) return null;
      return { top, left, bottom, right, depth, compression, width: w, height: h, offset: off };
    }
    if (documented !== undefined) {
      const h = at(documented);
      if (h) return h;
    }
    for (let k = 0; k + 19 <= body.length && k < 2048; k++) {
      // quick reject: depth byte must be 8 or 16 right before compression
      const comp = body[k + 18];
      if (comp > 2) continue;
      const h = at(k);
      if (h) return h;
    }
    return null;
  }

  function extractUuid(body) {
    if (body.length >= 38 && body[0] === 0x24 /* $ */) {
      const s = util.ascii(body, 1, 36);
      if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) return s.toLowerCase();
    }
    return null;
  }

  function parseSampEntryBody(body, documented) {
    const uuid = extractUuid(body);
    const header = findHeader(body, documented);
    let tip = null;
    if (header && header.compression !== 2) {
      const decoded = decodeBitmap(body.subarray(header.offset + 19), header);
      if (decoded && decoded.data) tip = decoded;
    }
    return { uuid, tip, header, body };
  }

  function sampDocumentedOffset(version, subversion) {
    return (version === 6 && subversion === 1) ? 47 : 301;
  }

  function parseSampBlock(data, version, subversion) {
    const documented = sampDocumentedOffset(version, subversion);
    const entries = [];
    let at = 0;
    while (at + 4 <= data.length) {
      const len = util.u32(data, at);
      if (len === 0 || at + 4 + len > data.length) break;
      entries.push(parseSampEntryBody(data.subarray(at + 4, at + 4 + len), documented));
      at = (at + 4 + len + 3) & ~3;
    }
    return entries;
  }

  /* 大文件解析：在读取采样条目之间让出主线程，可显示进度/避免界面长时间无响应 */
  async function parseAsync(bytes, opts) {
    opts = opts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    const version = util.u16(bytes, 0), subversion = util.u16(bytes, 2);
    if (!(version >= 1)) return parse(bytes);
    if (version === 1 || version === 2) {
      const steps = legacySteps(bytes, subversion, 4, version);
      let deadline = 0;
      let step = steps.next();
      while (!step.done) {
        const { brush, index } = step.value;
        if (opts.onBrush) opts.onBrush(brush, index, subversion);
        if (Date.now() >= deadline) {
          onProgress(index / subversion, '解析笔刷 ' + index + '/' + subversion);
          await new Promise(resolve => setTimeout(resolve, 0));
          deadline = Date.now() + 12;
        }
        if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
        step = steps.next();
      }
      onProgress(1, '解析完成');
      return { version, brushes: step.value, warnings: [] };
    }
    let start = 4;
    if (util.ascii(bytes, 0, 4) === '8BPS') start = 4 + 26 + 4 + 4 + 4 + 4;
    const blocks = readBlocks(bytes, start);
    const sampBlk = blocks.find(function (b) { return b.type === 'samp'; });
    if (!sampBlk) return parse(bytes);
    const data = sampBlk.data;
    const documented = sampDocumentedOffset(version, subversion);
    // 先统计条目数（只读长度字段，很快）
    let total = 0, at = 0;
    while (at + 4 <= data.length) {
      const len = util.u32(data, at);
      if (len === 0 || at + 4 + len > data.length) break;
      total++;
      at = (at + 4 + len + 3) & ~3;
    }
    const entries = [];
    at = 0;
    let i = 0;
    let deadline = 0;
    const sleep = function () { return new Promise(function (r) { setTimeout(r, 0); }); };
    while (at + 4 <= data.length) {
      const len = util.u32(data, at);
      if (len === 0 || at + 4 + len > data.length) break;
      entries.push(parseSampEntryBody(data.subarray(at + 4, at + 4 + len), documented));
      at = (at + 4 + len + 3) & ~3;
      i++;
      const tip = entries[i - 1].tip;
      if (tip && opts.onBrush) opts.onBrush({ tip, name: '采样 ' + i }, i, total);
      if (Date.now() >= deadline || i === total) {
        onProgress(total ? 0.7 * i / total : 0.7, '解析采样 ' + i + '/' + total);
        await sleep();
        deadline = Date.now() + 12;
      }
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
    }
    const steps = parseSteps(bytes, { sampEntries: entries });
    let step = steps.next();
    while (!step.done) {
      if (Date.now() >= deadline) {
        onProgress(step.value.progress, step.value.stage);
        await sleep();
        deadline = Date.now() + 12;
      }
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
      step = steps.next();
    }
    const result = step.value;
    onProgress(1, '解析完成');
    return result;
  }

  /* Streaming Blob/File parser for large (>1GB) Photoshop .abr files.
     Scans 8BIM headers and streams samp entries one by one via Blob.slice(),
     releasing raw sample bytes immediately after decoding each tip. */
  async function parseBlobAsync(blob, opts) {
    opts = opts || {};
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    const shouldCancel = opts.shouldCancel;
    const onSampleReady = typeof opts.onSampleReady === 'function' ? opts.onSampleReady : null;
    const sleep = function () { return new Promise(function (r) { setTimeout(r, 0); }); };
    const fileSize = blob && typeof blob.size === 'number' ? blob.size : 0;
    if (fileSize < 4) throw new Error('不是有效的 ABR 文件');
    const head = await util.readBlobSlice(blob, 0, Math.min(8, fileSize));
    let start, version, subversion;
    if (head.length >= 8 && util.ascii(head, 0, 4) === '8BPS') {
      version = util.u16(head, 4); subversion = util.u16(head, 6); start = 8;
    } else {
      version = util.u16(head, 0); subversion = util.u16(head, 2); start = 4;
    }
    if (!(version >= 1)) throw new Error('不是有效的 ABR 文件');
    if (version === 1 || version === 2) {
      // Legacy ABR v1/v2: stream entry by entry without loading whole file
      const count = subversion;
      const brushes = [];
      let p = start;
      let deadline = 0;
      for (let i = 0; i < count; i++) {
        if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
        if (p + 6 > fileSize) break;
        const h6 = await util.readBlobSlice(blob, p, p + 6);
        const brushType = util.u16(h6, 0);
        const entryLen = util.u32(h6, 2);
        const entryEnd = Math.min(fileSize, p + 6 + entryLen);
        if (brushType !== 2 || entryLen === 0) { p = entryEnd; continue; }
        if (entryLen <= 64 * 1024 * 1024) {
          const rec = await util.readBlobSlice(blob, p, entryEnd);
          const steps = legacySteps(rec, 1, 0, version);
          let st = steps.next();
          while (!st.done) st = steps.next();
          if (st.value && st.value.length) {
            const b = st.value[0];
            if (onSampleReady && b.tip) b.tip = onSampleReady(b.tip) || b.tip;
            brushes.push(b);
            if (opts.onBrush) opts.onBrush(b, i + 1, count);
          }
        }
        p = entryEnd;
        if (Date.now() >= deadline) {
          onProgress(count ? (i + 1) / count : 1, '解析笔刷 ' + (i + 1) + '/' + count);
          await sleep();
          deadline = Date.now() + 12;
        }
      }
      onProgress(1, '解析完成');
      return { version, brushes, warnings: [] };
    }

    // ABR v6/v9/v10: scan 8BIM block headers without loading huge samp payloads
    const blockMetas = [];
    let p = start;
    while (p + 12 <= fileSize) {
      if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
      const hdr = await util.readBlobSlice(blob, p, p + 12);
      if (util.ascii(hdr, 0, 4) !== '8BIM') break;
      const type = util.ascii(hdr, 4, 4);
      const len = util.u32(hdr, 8);
      const dataStart = p + 12;
      const dataEnd = Math.min(fileSize, dataStart + len);
      blockMetas.push({ type, dataStart, dataEnd, len: dataEnd - dataStart });
      if (dataStart + len > fileSize) break;
      p = dataStart + len + (len & 1);
      if (type === 'desc' && (p & 3) === 2 && p + 14 <= fileSize) {
        const probe = await util.readBlobSlice(blob, p - (len & 1 ? 1 : 0), p + 14);
        const off = (len & 1) ? 1 : 0;
        const padOk = !(len & 1) || probe[0] === 0;
        if (padOk && probe[off] === 0 && probe[off + 1] === 0 &&
            util.ascii(probe, off + 2, 8) === '8BIMphry' &&
            util.u32(probe, off + 10) <= fileSize - p - 14) {
          p += 2;
        }
      }
    }

    const nonSampBlocks = [];
    const sampRanges = [];
    let totalSampBytes = 0;
    for (const meta of blockMetas) {
      if (meta.type === 'samp') {
        sampRanges.push(meta);
        totalSampBytes += meta.len;
      } else if (meta.type === 'desc' || meta.type === 'phry' || meta.type === 'patt') {
        const data = meta.len ? await util.readBlobSlice(blob, meta.dataStart, meta.dataEnd) : new Uint8Array(0);
        nonSampBlocks.push({ type: meta.type, data });
      }
    }

    const documented = sampDocumentedOffset(version, subversion);
    const sampEntries = [];
    let sampDoneBytes = 0;
    let i = 0;
    let deadline = 0;
    for (const range of sampRanges) {
      let at = range.dataStart;
      while (at + 4 <= range.dataEnd) {
        if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
        const lenBuf = await util.readBlobSlice(blob, at, at + 4);
        const len = util.u32(lenBuf, 0);
        if (len === 0 || at + 4 + len > range.dataEnd) break;
        const body = await util.readBlobSlice(blob, at + 4, at + 4 + len);
        const entry = parseSampEntryBody(body, documented);
        // 大文件流式模式下立即释放原始压缩采样体，保留解码后的笔尖即可大幅降低峰值内存
        entry.body = null;
        if (entry.tip && onSampleReady) entry.tip = onSampleReady(entry.tip) || entry.tip;
        sampEntries.push(entry);
        const stepBytes = ((4 + len + 3) & ~3);
        at += stepBytes;
        sampDoneBytes += stepBytes;
        i++;
        if (entry.tip && opts.onBrush) opts.onBrush({ tip: entry.tip, name: '采样 ' + i }, i, 0);
        if (Date.now() >= deadline) {
          onProgress(totalSampBytes ? 0.7 * Math.min(1, sampDoneBytes / totalSampBytes) : 0.7, '解析采样 ' + i);
          await sleep();
          deadline = Date.now() + 12;
        }
      }
    }

    const steps = parseSteps(null, { version, subversion, blocks: nonSampBlocks, sampEntries });
    let step = steps.next();
    while (!step.done) {
      if (Date.now() >= deadline) {
        onProgress(step.value.progress, step.value.stage);
        await sleep();
        deadline = Date.now() + 12;
      }
      if (shouldCancel && shouldCancel()) throw new Error('已停止本次导入');
      step = steps.next();
    }
    const result = step.value;
    onProgress(1, '解析完成');
    return result;
  }

  function* legacySteps(bytes, count, startPos, legacyVersion) {
    const r = new util.Reader(bytes, startPos);
    const brushes = [];
    for (let i = 0; i < count; i++) {
      if (r.left() < 6) break;
      const brushType = r.u16();
      if (brushType !== 2) {
        if (r.left() < 4) break;
        const len = r.u32();
        r.skip(len);
        continue;
      }
      const entryLen = r.u32();
      const entryEnd = r.p + entryLen;
      const previous = brushes.length;
      try {
        r.u32(); r.u16();
        let name = '';
        if (legacyVersion === 2) {
          const charCount = r.u32();
          if (charCount > 0 && charCount < 4096) {
            let s = '';
            for (let k = 0; k < charCount; k++) {
              const cu = r.u16();
              if (cu !== 0) s += String.fromCharCode(cu);
            }
            name = s;
          }
        }
        r.u8();
        for (let k = 0; k < 4; k++) r.i16();
        const top = r.i32(), left = r.i32(), bottom = r.i32(), right = r.i32();
        const depth = r.u16();
        const compression = r.u8();
        const w = right - left, h = bottom - top;
        const bpp = depth === 16 ? 2 : 1;
        if (w <= 0 || h <= 0 || w > 8192 || h > 8192) { r.seek(entryEnd); continue; }
        let pixelData;
        if (compression === 0) pixelData = r.bytes(w * h * bpp);
        else {
          const rest = bytes.subarray(r.p, Math.min(entryEnd, bytes.length));
          const header = { width: w, height: h, depth, compression };
          const dec = decodeBitmap(rest, header);
          if (dec) pixelData = dec.data;
          r.seek(entryEnd);
        }
        if (pixelData) {
          brushes.push({
            name,
            tip: { w, h, bpp, data: pixelData },
            sizePx: Math.max(w, h),
            spacingPct: 25,
            angle: 0,
            roundness: 100,
            pressureSize: true,
            pressure: true,
            minSizeRatio: 0.1,
            pressureOpacity: false,
            minOpacityRatio: 1
          });
        }
      } catch (e) { r.seek(entryEnd); }
      r.seek(entryEnd);
      if (brushes.length > previous) yield { brush: brushes[previous], index: i + 1 };
    }
    return brushes;
  }

  const MAX_GROUP_DEPTH = 64;
  function readBlocks(bytes, start) {
    const blocks = [];
    let p = start;
    while (p + 12 <= bytes.length) {
      const sig = util.ascii(bytes, p, 4);
      if (sig !== '8BIM') break;
      const type = util.ascii(bytes, p + 4, 4);
      const len = util.u32(bytes, p + 8);
      if (p + 12 + len > bytes.length) {
        blocks.push({ type, data: bytes.subarray(p + 12) });
        break;
      }
      blocks.push({ type, data: bytes.subarray(p + 12, p + 12 + len) });
      // 8BIM 块按偶数长度对齐（真实 PS 文件里奇数长度块后有 1 字节 pad）；
      // 不对齐会导致奇数长度 desc 之后的块（如 phry 分组）被静默丢弃
      p += 12 + len + (len & 1);
      // Some Adobe 6.2/10.2 libraries align phry after desc to four
      // bytes. Accept exactly two extra zeroes, never search the payload.
      if (type === 'desc' && (p & 3) === 2 && p + 14 <= bytes.length &&
          (!(len & 1) || bytes[p - 1] === 0) && bytes[p] === 0 && bytes[p + 1] === 0 &&
          util.ascii(bytes, p + 2, 8) === '8BIMphry' && util.u32(bytes, p + 10) <= bytes.length - p - 14)
        p += 2;
    }
    return blocks;
  }

  function parse(bytes, preOpts) {
    const steps = parseSteps(bytes, preOpts);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  function* parseSteps(bytes, preOpts) {
    const warnings = [];
    let start, version, subversion, blocks;
    if (!bytes && preOpts && Array.isArray(preOpts.blocks)) {
      version = preOpts.version;
      subversion = preOpts.subversion;
      blocks = preOpts.blocks;
    } else {
      if (!isAbr(bytes)) throw new Error('不是有效的 ABR 文件');
      if (util.ascii(bytes, 0, 4) === '8BPS') {
        version = util.u16(bytes, 4); subversion = util.u16(bytes, 6); start = 8;
      } else {
        version = util.u16(bytes, 0); subversion = util.u16(bytes, 2); start = 4;
      }
      if (version === 1 || version === 2) {
        const steps = legacySteps(bytes, subversion, start, version);
        let step = steps.next();
        while (!step.done) step = steps.next();
        const brushes = step.value;
        return { version, brushes, warnings };
      }
      blocks = readBlocks(bytes, start);
    }
    let sampEntries = (!bytes && preOpts && preOpts.sampEntries) ? preOpts.sampEntries : [];
    let descBlockData = null;
    let pattBlockData = null;
    const patternRecords = [];
    const patternSize = blocks.reduce((sum, block) => sum + (block.type === 'patt' ? block.data.length : 0), 0);
    let patternDone = 0;
    const presets = [];
    let completePresets = false;
    for (const blk of blocks) {
      if (blk.type === 'samp') {
        if (preOpts && preOpts.sampEntries && !sampEntries.length) {
          sampEntries = preOpts.sampEntries;
        } else {
          sampEntries = sampEntries.concat(parseSampBlock(blk.data, version, subversion));
        }
      } else if (blk.type === 'patt') {
        if (blk.data && blk.data.length) {
          pattBlockData = blk.data;
          /* 【第287轮 R287-01】多个 patt 段要**累加**：以前每遇到一个段就覆盖，只有最后一段生效 */
          for (const record of patternSteps(blk.data)) {
            patternRecords.push(record);
            patternDone += record.total;
            yield { progress: 0.7 + 0.1 * patternDone / patternSize, stage: '解析纹理 ' + patternRecords.length };
          }
        }
      } else if (blk.type === 'desc') {
        try {
          descBlockData = blk.data;
          const parsed = desc.parseDescBlock(blk.data);
          const brsh = desc.getItem(parsed.root, 'Brsh');
          if (brsh && brsh.type === 'list') {
            for (const el of brsh.items) {
              if (el && el.type === 'descriptor') presets.push(el);
            }
            completePresets = brsh.items.length === presets.length && parsed.fmtVersion === 16;
          }
        } catch (e) {
          warnings.push('描述信息解析失败: ' + e.message);
        }
      }
    }
    // In Photoshop phry, only preset tokens consume a desc entry. A
    // groupEnd returns to the parent; it does not always mean root.
    let presetGroups = [], groupRuns;
    const hierarchy = blocks.filter(blk => blk.type === 'phry');
    if (hierarchy.length) {
      try {
        if (hierarchy.length !== 1) throw new Error('存在多个分组表');
        const pr = desc.parseDescBlock(hierarchy[0].data);
        const h = desc.getItem(pr.root, 'hierarchy');
        if (!h || h.type !== 'list') throw new Error('缺少分组列表');
        const stack = [], paths = [], runs = [];
        // Only replay the observed v6.2/v9.2/v10.2 schema. Keep plain names and
        // counts, never an opaque ActionDescriptor or a mutable brush path.
        let replay = completePresets && blocks.filter(b => b.type === 'desc').length === 1 &&
          (version === 6 || version === 9 || version === 10) && subversion === 2 && pr.fmtVersion === 16 &&
          pr.root.items.length === 1 && h.items.length && h.items[h.items.length - 1]._span &&
          h.items[h.items.length - 1]._span[1] === hierarchy[0].data.length;
        for (const entry of h.items) {
          const cls = entry && entry.type === 'descriptor' && entry.classId;
          if (cls === 'Grup') {
            const name = desc.getItem(entry, 'Nm  ');
            if (typeof name !== 'string' || !name || stack.length >= MAX_GROUP_DEPTH)
              throw new Error('分组名缺失或层级过深');
            stack.push(name);
          } else if (cls === 'preset') {
            if (paths.length >= presets.length) throw new Error('分组中的笔刷数量不符');
            paths.push(stack.slice());
          } else if (cls === 'groupEnd') {
            if (!stack.length) throw new Error('多余的分组结束标记');
            stack.pop();
          } else throw new Error('无法识别的分组标记');
          if (replay) {
            replay = cls === 'Grup' ? entry.items.length === 1 && entry.items[0].tag === 'TEXT' : !entry.items.length;
            // Zero-count transitions keep empty folders and split adjacent
            // siblings with the same label, even with no preset in between.
            if (replay) runs.push({ groupPath: stack.slice(), count: cls === 'preset' ? 1 : 0 });
          }
        }
        // Some older writers emitted an empty hierarchy for ungrouped ABR.
        if (stack.length || (h.items.length && paths.length !== presets.length))
          throw new Error('分组未闭合或笔刷数量不符');
        presetGroups = paths;
        if (replay && paths.length) groupRuns = runs;
      } catch (e) { warnings.push('分组信息解析失败，已按未分组导入: ' + e.message); }
    }
    const tipByUuid = new Map();
    for (const en of sampEntries) {
      if (!en.uuid || !en.tip) continue;
      const k = en.uuid.toLowerCase();
      // 多个预设可能引用同一个样本（uuid 重复）：按 uuid 单条绑定，重复引用复用同一条
      if (!tipByUuid.has(k)) tipByUuid.set(k, en);
    }

    const brushes = [];
    const usedTips = new Set();
    let computedCount = 0, computedDualCount = 0;
    // PS 计算副笔没有 samp 引用。只近似径向硬度；角度和圆度由目标参数表达，
    // 不能再烘进遮罩。单包按整数硬度缓存，避免同类预设重复分配大位图。
    const computedDualTips = new Map();
    function computedDualTip(hardness) {
      const key = Math.round(hardness * 100);
      if (computedDualTips.has(key)) return computedDualTips.get(key);
      const n = 256, c = (n - 1) / 2, hard = key / 100;
      const data = new Uint8Array(n * n);
      for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
        const r = Math.hypot(x - c, y - c) / c;
        if (r >= 1) continue;
        const t = r <= hard ? 1 : (1 - r) / (1 - hard);
        data[y * n + x] = Math.round(255 * t * t * (3 - 2 * t));
      }
      const tip = { w:n, h:n, bpp:1, data };
      computedDualTips.set(key, tip);
      return tip;
    }
    function toBrush(preset, tip) {
      const inner = desc.getItem(preset, 'Brsh');
      let diameter = desc.unitValue(desc.getItem(inner, 'Dmtr'));
      const spacing = desc.unitValue(desc.getItem(inner, 'Spcn'));
      const angle = desc.unitValue(desc.getItem(inner, 'Angl')) || 0;
      const roundness = desc.unitValue(desc.getItem(inner, 'Rndn'));
      const hardnessRaw = desc.unitValue(desc.getItem(inner, 'Hrdn'));
      const useTipDynamics = desc.getItem(preset, 'useTipDynamics');
      const nativeProjection = useTipDynamics === true && ['useTipDynamics', 'brushProjection'].every(key => {
        const items = preset.items.filter(item => item.key === key);
        return items.length === 1 && items[0].tag === 'bool' && items[0].value === true;
      });
      const usePaintDynamics = desc.getItem(preset, 'usePaintDynamics');
      const szVr = desc.getItem(preset, 'szVr');
      const opVr = desc.getItem(preset, 'opVr');
      const minDiam = desc.unitValue(desc.getItem(preset, 'minimumDiameter'));
      const tiltScale = desc.getItem(preset, 'tiltScale');
      const minRound = desc.unitValue(desc.getItem(preset, 'minimumRoundness'));
      const flipX = desc.getItem(preset, 'flipX');
      const flipY = desc.getItem(preset, 'flipY');
      const useScatter = desc.getItem(preset, 'useScatter');
      const cntRaw = desc.getItem(preset, 'Cnt ');
      const bothAxes = desc.getItem(preset, 'bothAxes');
      const angleVr = desc.getItem(preset, 'angleDynamics');
      const scatterVr = desc.getItem(preset, 'scatterDynamics');
      const countVr = desc.getItem(preset, 'countDynamics');
      const flowVr = desc.getItem(preset, 'prVr');
      // opVr、prVr 的 Mnm 各自独立。保留未启用的原生下限并不等于打开控制。
      function variationFloor(v) {
        const n = desc.unitValue(desc.getItem(v, 'Mnm '));
        return Number.isFinite(n) && n >= 0 && n <= 100 ? n / 100 : undefined;
      }
      const dual = desc.getItem(preset, 'dualBrush');
      const jit = function (vr) { try { return vr ? (desc.unitValue(desc.getItem(vr, 'jitter')) || 0) : 0; } catch (e) { return 0; } };
      const dualInfo = (function (d) {
        if (!d || !d.items) return null;
        const on = desc.getItem(d, 'useDualBrush') === true;
        const br = desc.getItem(d, 'Brsh');
        const bl = desc.getItem(d, 'BlnM');
        const useScatter2 = desc.getItem(d, 'useScatter') === true;
        const sctVr = desc.getItem(d, 'scatterDynamics');
        const cntVr = desc.getItem(d, 'countDynamics');
        function fadeSteps(v) {
          const fields = v?.classId === 'brVr' && v.items.filter(item => item.key === 'fStp');
          const value = fields?.length === 1 && fields[0].tag === 'long' ? fields[0].value : undefined;
          return Number.isInteger(value) && value >= 0 && value <= 0x7fffffff ? value : undefined;
        }
        return {
          enabled: on,
          blend: bl && bl.value ? bl.value : (bl && bl.type === 'enum' ? bl.value : undefined),
          _abrNativeBlendMode: bl?.type === 'enum' && bl.typeId === 'BlnM' && ir.DUAL_BLEND.hasNativeAbrEnum(bl.value)
            ? bl.value : undefined,
          diameter: br ? desc.unitValue(desc.getItem(br, 'Dmtr')) : undefined,
          spacing: br ? desc.unitValue(desc.getItem(br, 'Spcn')) : undefined,
          name: br ? (desc.getItem(br, 'Nm  ') || '') : '',
          uuid: br ? (desc.getItem(br, 'sampledData') || '') : '',
          angle: br ? desc.unitValue(desc.getItem(br, 'Angl')) : undefined,
          roundness: br ? desc.unitValue(desc.getItem(br, 'Rndn')) : undefined,
          flipX: br ? desc.getItem(br, 'flipX') === true : undefined,
          flipY: br ? desc.getItem(br, 'flipY') === true : undefined,
          useScatter: useScatter2,
          count: useScatter2 ? desc.getItem(d, 'Cnt ') : undefined,
          bothAxes: useScatter2 ? desc.getItem(d, 'bothAxes') === true : undefined,
          scatterPct: useScatter2 && sctVr ? jit(sctVr) : undefined,
          countJitterPct: useScatter2 && cntVr ? jit(cntVr) : undefined,
          // A fixed scatter amount cannot represent a secondary driven by
          // pressure, tilt or fade. Keep this distinct from the fade length.
          ...(useScatter2 && [sctVr, cntVr].some(v => v && desc.getItem(v, 'bVTy') > 0)
            ? {_abrScatterControl:true} : {}),
          _abrScatterFadeSteps: fadeSteps(sctVr),
          _abrCountFadeSteps: fadeSteps(cntVr),
          scatterSpacing: useScatter2 ? desc.unitValue(desc.getItem(d, 'Spcn')) : undefined,
          flip: desc.getItem(d, 'Flip') === true
        };
      })(dual);
      const useColorDyn = desc.getItem(preset, 'useColorDynamics');
      const noiseFlag = desc.getItem(preset, 'Nose');
      const buildUpFlag = desc.getItem(preset, 'Rpt ');
      const wetEdgesFlag = desc.getItem(preset, 'Wtdg');
      const usePose = desc.getItem(preset, 'useBrushPose');
      const wtVr = desc.getItem(preset, 'wtVr');
      const mxVr = desc.getItem(preset, 'mxVr');
      const clVr = desc.getItem(preset, 'clVr');
      const cdPerTip = desc.getItem(preset, 'colorDynamicsPerTip');
      const cdHue = desc.unitValue(desc.getItem(preset, 'H   '));
      const cdSat = desc.unitValue(desc.getItem(preset, 'Strt'));
      const cdBri = desc.unitValue(desc.getItem(preset, 'Brgh'));
      const cdPur = desc.unitValue(desc.getItem(preset, 'purity'));
      const useTexture = desc.getItem(preset, 'useTexture');
      const useBrushSize = desc.getItem(preset, 'useBrushSize');
      const textureCoverage = desc.getItem(preset, 'TxtC');
      const textureInverted = desc.getItem(preset, 'InvT') === true;
      // #56：纹理混合模式（PS「模式」下拉，BlnM 枚举），原样保留字符串
      const texBlend = desc.getItem(preset, 'textureBlendMode');
      const txtrRef = desc.getItem(preset, 'Txtr');
      const texDepth = desc.unitValue(desc.getItem(preset, 'textureDepth'));
      const texMinDepth = desc.unitValue(desc.getItem(preset, 'minimumDepth'));
      const texDepthVr = desc.getItem(preset, 'textureDepthDynamics');
      const texScale = desc.unitValue(desc.getItem(preset, 'textureScale'));
      const texBright = _descNum(desc.getItem(preset, 'textureBrightness'));
      const texContrast = _descNum(desc.getItem(preset, 'textureContrast'));
      const tiltVr = desc.getItem(preset, 'ttlVr');
      const roundVr = desc.getItem(preset, 'roundnessDynamics');
      const jitterOf = (v) => {
        const j = v && desc.getItem(v, 'jitter');
        return j && j.type === 'unit' ? j.value : 0;
      };
      // Missing or malformed jitter is not an explicit zero. Preserve that
      // distinction for targets that must select one of the two sliders.
      const hasJitter = v => {
        const j = v && desc.getItem(v, 'jitter');
        return j?.type === 'unit' && j.unit === '#Prc' && Number.isFinite(j.value) &&
          j.value >= 0 && j.value <= 100;
      };
      let controlSize = null, controlOpacity = null, controlAngle = null, controlRoundness = null;
      const controlRaw = {};
      function readControl(v, key) {
        if (!v || v.type !== 'descriptor') return null;
        // 2 = Pen Pressure (Photoshop brVr control enum)
        let c = desc.getItem(v, 'bVTy');
        if (c === undefined) c = desc.getItem(v, 'control');
        if (typeof c === 'number') return c;
        if (c && c.type === 'enum') {
          if (c.value === 'Prs ' || c.value === 'Prs') return 2;
          // #23：旧版 ABR 用 enum 字符串存控制源（初始方向/方向/倾斜等）。二进制枚举码
          // 没有可靠样本标定，原样返回字符串会让写出端把字符串当 long 写成垃圾值，
          // 这里保守归一为 null（按固定角度处理），原始字符串保留在 dynamicsControl*Raw 供报告/人工分析。
          if (key) controlRaw[key] = c.value;
          return null;
        }
        return null;
      }
      if (useTipDynamics) {
        controlSize = readControl(szVr, 'Size');
        controlAngle = readControl(angleVr, 'Angle');
        controlRoundness = readControl(roundVr, 'Roundness');
      }
      if (usePaintDynamics === true || (usePaintDynamics === undefined && useTipDynamics)) controlOpacity = readControl(opVr, 'Opacity');
      const name = desc.getItem(preset, 'Nm  ') || '';
      const toolOptions = desc.getItem(preset, 'toolOptions');
      const nativeSmoothing = (function (options) {
        if (options?.classId !== 'PbTl') return undefined;
        function field(key, tag) {
          const items = options.items.filter(item => item.key === key);
          return items.length === 1 && items[0].tag === tag ? items[0].value : undefined;
        }
        const legacy = field('Smoo', 'long'), value = field('smoothingValue', 'doub');
        const enabled = field('smoothing', 'bool');
        // Some native Paintbrush presets store just the explicit switch.
        const hasAmount = options.items.some(item => item.key === 'Smoo' || item.key === 'smoothingValue');
        if (typeof enabled === 'boolean' && !hasAmount) return {enabled, onlySwitch:true};
        if (!Number.isInteger(legacy) || legacy < 0 || legacy > 100 ||
            !Number.isFinite(value) || value < 0 || value > 100 || typeof enabled !== 'boolean') return undefined;
        return {
          legacy, value, enabled,
          radiusMode: field('smoothingRadiusMode', 'bool'),
          catchup: field('smoothingCatchup', 'bool'),
          catchupAtEnd: field('smoothingCatchupAtEnd', 'bool'),
          zoomCompensation: field('smoothingZoomCompensation', 'bool')
        };
      })(toolOptions);
      const toolRatio = function (key) {
        const raw = desc.getItem(toolOptions, key);
        const value = typeof raw === 'number' ? raw : desc.unitValue(raw);
        return value === undefined ? undefined : Math.max(0, Math.min(1, value / 100));
      };
      const toolBlendRaw = desc.getItem(toolOptions, 'Md  ');
      const toolBlendCode = toolBlendRaw && toolBlendRaw.type === 'enum' && typeof toolBlendRaw.value === 'string' ? toolBlendRaw.value : undefined;
      const toolCanvasBlend = toolBlendCode && ir && ir.CANVAS_BLEND ? ir.CANVAS_BLEND.fromAny(toolBlendCode, 'abr') : undefined;
      if (!diameter && tip) diameter = Math.max(tip.w, tip.h);
      const pressureSize = !!(useTipDynamics && controlSize === 2);
      const pressureOpacity = controlOpacity === 2;
      // dBrush = PS 毛刷笔尖（bristle tip）。实测样本（个人用.abr，4 支）：
      // Shp=1 圆钝形（全圆头）、Shp=5 平点形（扁凿头，Angl=-91/-60 带角度）。
      // 其余字段：Dnst 密度 / Lngt 长度 / clumping 集束 / thickness 毛粗细 /
      // stiffness 硬度（0..1，与 PS 毛刷「硬度」同义）/ physics 毛丝物理。
      // PS 毛刷由多条毛丝实时渲染，静态位图无法复刻，只能做几何近似。
      let bristle = null, bristleRoundness;
      if (inner && inner.classId === 'dBrush') {
        const unit = function (k) { return desc.unitValue(desc.getItem(inner, k)); };
        const raw = function (k) { const v = desc.getItem(inner, k); if (typeof v === 'number') return v; return (v && typeof v.value === 'number' && v.type !== 'unit') ? v.value : undefined; };
        const shape = raw('Shp ');
        bristle = {
          shape: shape,
          shapeName: shape === 1 ? 'roundDull' : (shape === 5 ? 'flatPoint' : 'Shp' + shape),
          density: unit('Dnst'),
          length: unit('Lngt'),
          clumping: unit('clumping'),
          thickness: unit('thickness'),
          stiffness: unit('stiffness'),
          physics: desc.getItem(inner, 'physics') === true
        };
        // 平头系（实测 Shp=5）按扁凿近似为 35% 圆度椭圆（几何近似值）；
        // 圆头系（Shp=1）保持全圆。未知形状值保守按全圆处理并在警告里带上。
        if (shape === 5) bristleRoundness = 35;
      }
      return {
        name: typeof name === 'string' ? name : '',
        uuid: tip && tip.uuid ? tip.uuid : undefined,
        tip: tip ? tip.tip : null,
        sizePx: diameter || (tip ? Math.max(tip.w, tip.h) : 100),
        spacingPct: spacing === undefined ? 25 : spacing,
        flowPct: toolRatio('flow'),
        opacity: toolRatio('Opct'),
        ...(toolCanvasBlend && toolCanvasBlend !== 'normal' ? { canvasBlendMode: toolCanvasBlend } : {}),
        smoothingStrength: toolRatio('Smoo'),
        _abrToolSmoothing: nativeSmoothing,
        _abrNativeProjection: nativeProjection,
        // Photoshop's Tilt Scale affects height only for Pen Tilt size control.
        _abrNativeTiltScale: useTipDynamics === true && controlSize === 3 && tiltScale?.type === 'unit' &&
          tiltScale.unit === '#Prc' &&
          Number.isFinite(tiltScale.value) && tiltScale.value >= 0 ? tiltScale.value : undefined,
        angle: angle || 0,
        roundness: roundness === undefined ? (bristleRoundness !== undefined ? bristleRoundness : 100) : roundness,
        hardness: hardnessRaw === undefined ? (bristle && bristle.stiffness !== undefined ? Math.max(0, Math.min(1, bristle.stiffness)) : undefined) : Math.max(0, Math.min(1, hardnessRaw / 100)),
        bristle: bristle,
        minSizeRatio: controlSize ? Math.max(0, (minDiam === undefined ? 10 : minDiam) / 100) : 1,
        pressureSize,
        pressureOpacity,
        pressure: pressureSize || pressureOpacity,
        dynamicsControlSize: controlSize,
        dynamicsControlOpacity: controlOpacity,
        dynamicsControlAngle: controlAngle,
        dynamicsControlAngleRaw: controlRaw.Angle,
        dynamicsControlRoundness: controlRoundness,
        dynamicsControlScatter: useScatter ? readControl(scatterVr, 'Scatter') : null,
        dynamicsControlCount: useScatter ? readControl(countVr, 'Count') : null,
        dynamicsControlFlow: usePaintDynamics ? readControl(flowVr, 'Flow') : null,
        // 专用字段：不能把 Photoshop 流量下限误作画世界 f51。
        abrMinFlowRatio: variationFloor(flowVr),
        _abrOpacityFloor: variationFloor(opVr),
        _abrSizeFloor: Number.isFinite(minDiam) && minDiam >= 0 && minDiam <= 100 ? minDiam / 100 : undefined,
        _abrPaintOff: usePaintDynamics === false,
        _abrTransferJitters: usePaintDynamics === true && hasJitter(flowVr) && hasJitter(opVr),
        dynamicsFadeSteps: (function () {
          const steps = {};
          const vars = {size:szVr,opacity:opVr,angle:angleVr,roundness:roundVr,
            tilt:tiltVr,scatter:scatterVr,count:countVr,flow:flowVr,color:clVr,textureDepth:texDepthVr};   /* 第261轮：clVr 的 fStp 也要进表 */
          Object.keys(vars).forEach(function (key) {
            const value = desc.getItem(vars[key], 'fStp');
            if (typeof value === 'number') steps[key] = value;
          });
          return steps;
        })(),
        minRoundnessRatio: minRound === undefined ? undefined : minRound / 100,
        minOpacityRatio: controlOpacity ? Math.max(0, Math.min(1, (desc.unitValue(desc.getItem(opVr, 'Mnm ')) === undefined ? 25 : desc.unitValue(desc.getItem(opVr, 'Mnm '))) / 100)) : 1,
        flipX: !!(inner && desc.getItem(inner, 'flipX') === true),
        flipY: !!(inner && desc.getItem(inner, 'flipY') === true),
        flipXJitter: !!(useTipDynamics === true && flipX === true),
        flipYJitter: !!(useTipDynamics === true && flipY === true),
        noise: noiseFlag === true,
        buildUp: buildUpFlag === true,
        // Wtdg 只表示开关，缺少时不当成显式关闭；强度由目标格式按既有规则处理。
        wetEdgesOn: typeof wetEdgesFlag === 'boolean' ? wetEdgesFlag : undefined,
        wetnessDynamics: wtVr ? jitterOf(wtVr) : undefined,
        mixDynamics: mxVr ? jitterOf(mxVr) : undefined,
        poseOn: usePose === true,
        // Preserve which axes are fixed by the pose, independently of the stored values.
        _abrPoseOverrides: usePose === true ? {
          angle: desc.getItem(preset, 'overridePoseAngle') === true,
          tiltX: desc.getItem(preset, 'overridePoseTiltX') === true,
          tiltY: desc.getItem(preset, 'overridePoseTiltY') === true,
          pressure: desc.getItem(preset, 'overridePosePressure') === true
        } : undefined,
        poseAngle: _descNum(desc.getItem(preset, 'brushPoseAngle')),
        poseTiltX: _descNum(desc.getItem(preset, 'brushPoseTiltX')),
        poseTiltY: _descNum(desc.getItem(preset, 'brushPoseTiltY')),
        posePressure: _descNum(desc.getItem(preset, 'brushPosePressure')),
        colorDynamicsOn: useColorDyn === true,
        colorJitterFgBg: clVr ? jitterOf(clVr) / 100 : undefined,
        colorPerTip: typeof cdPerTip === 'boolean' ? cdPerTip : undefined,
        colorJitterHue: cdHue === undefined ? undefined : cdHue / 100,
        colorJitterSat: cdSat === undefined ? undefined : cdSat / 100,
        colorJitterVal: cdBri === undefined ? undefined : cdBri / 100,
        colorJitterPurity: cdPur === undefined ? undefined : cdPur / 100,
        hasTexture: useTexture === true,
        textureDepth: texDepth === undefined ? undefined : texDepth / 100,
        grainDepthMinimum: texMinDepth === undefined ? undefined : Math.max(0, Math.min(1, texMinDepth / 100)),
        grainDepthJitter: texDepthVr ? Math.max(0, Math.min(1, jitterOf(texDepthVr) / 100)) : undefined,
        dynamicsControlTextureDepth: useTexture === true ? readControl(texDepthVr, 'TextureDepth') : null,
        textureScale: texScale === undefined ? undefined : texScale / 100,
        textureBrightness: texBright === undefined ? undefined : texBright,
        textureContrast: texContrast === undefined ? undefined : texContrast,
        // 保留原始布尔，包括显式 false；不推断其它软件的纹理坐标。
        abrTextureCoverage: typeof textureCoverage === 'boolean' ? textureCoverage : undefined,
        _abrNativeTextureMode: !!(texBlend && texBlend.type === 'enum' && texBlend.typeId === 'BlnM'),
        textureInverted: textureInverted,
        // #56：BlnM 枚举原值（'hght'/'Mltp'/'Nrml'…），跨格式映射见 convert 报告
        textureBlendMode: texBlend && texBlend.type === 'enum' && typeof texBlend.value === 'string' ? texBlend.value : undefined,
        textureName: txtrRef && desc.getItem(txtrRef, 'Nm  ') ? String(desc.getItem(txtrRef, 'Nm  ')).replace(/^.*=/, '') : undefined,
        textureId: txtrRef && desc.getItem(txtrRef, 'Idnt') ? String(desc.getItem(txtrRef, 'Idnt')) : undefined,
        dualBrush: dualInfo,
        scatterOn: useScatter === true,
        scatterCount: typeof cntRaw === 'number' ? cntRaw : 1,
        scatterBothAxes: bothAxes === true,
        scatterPct: jitterOf(scatterVr),
        countJitterPct: jitterOf(countVr),
        flowJitterPct: usePaintDynamics === false ? 0 : jitterOf(flowVr),
        opacityJitterPct: usePaintDynamics === false ? 0 : jitterOf(opVr),
        angleJitterDeg: jitterOf(angleVr),
        sizeJitterPct: jitterOf(szVr),
        tiltJitterPct: jitterOf(tiltVr),
        roundnessJitterPct: jitterOf(roundVr),
        /* 第261轮·标定钩子：clVr（颜色动态描述符）原始对象原样挂载，供离线标定
           jitter 标量 ↔ 曲线控制点的映射关系；只加字段不改任何现有行为。 */
        _rawClvr: clVr || undefined,
        /* 第262轮：颜色动态控制源与最小值标量（写侧 clVr 回填用）。
           bVTy 走 readControl（数字或归一 null，enum 字符串防串型由写侧 ctlNum 兜底）；
           Mnm 键按描述符原样带尾空格（'Mnm '），兼容无空格变体。 */
        dynamicsControlColor: readControl(clVr, 'Color'),
        colorMinRatio: (function () {
          const raw = desc.getItem(clVr, 'Mnm ') !== undefined ? desc.getItem(clVr, 'Mnm ') : desc.getItem(clVr, 'Mnm');
          const m = desc.unitValue(raw);
          return m === undefined ? undefined : Math.max(0, Math.min(1, m / 100));
        })(),
        _abrUseBrushSize: typeof useBrushSize === 'boolean' ? useBrushSize : undefined,
        source: 'abr'
      };
    }

    if (presets.length) {
      for (let pi = 0; pi < presets.length; pi++) {
        const preset = presets[pi];
        const uuidVal = desc.getItem(preset, 'sampledData');
        const inner = desc.getItem(preset, 'Brsh');
        const uuid2 = desc.getItem(inner, 'sampledData');
        let uuid = typeof uuidVal === 'string' ? uuidVal :
          (uuid2 && typeof uuid2 === 'string' ? uuid2 : (uuidVal && uuidVal.items && uuidVal.items[0]) || null);
        // Presets and sampled images have independent ordering/counts. Computed
        // brushes must never borrow the same-index image from another preset.
        const cls = inner && inner.classId || '';
        const computed = cls === 'computedBrush';
        const tipEntry = !computed && typeof uuid === 'string' ? tipByUuid.get(uuid.toLowerCase()) : null;
        const tipUuid = (tipEntry && tipEntry.uuid) || uuid;
        if (tipEntry) usedTips.add(tipUuid ? tipUuid.toLowerCase() : '');
        const brush = toBrush(preset, tipEntry);
        if (cls === 'sampledBrush' && tipEntry?.tip) {
          const interpolate = desc.getItem(inner, 'Intr');
          if (typeof interpolate === 'boolean') brush._abrSampledMainInterpolate = interpolate;
        }
        if (!tipEntry) {
          brush.computed = computed;
          brush.className = cls;
          brush.tipStyle = 'auto';
          if (computed) {
            computedCount++;
            const hardness = desc.getItem(inner, 'Hrdn');
            const diameter = desc.getItem(inner, 'Dmtr');
            if (desc.getItem(inner, 'sampledData') === undefined &&
                hardness?.unit === '#Prc' && Number.isFinite(hardness.value) && hardness.value >= 0 && hardness.value <= 100 &&
                diameter?.unit === '#Pxl' && Number.isFinite(diameter.value) && diameter.value > 0) {
              brush._abrComputedMain = { interpolate: desc.getItem(inner, 'Intr') !== false };
            }
          } else if (cls === 'dTips' && inner) {
            // dTips = PS 侵蚀笔尖（type=0，含高度图）/ 喷枪笔尖（type=1，无高度图）。
            // 样本：应图马文件夹 154 支。高度图 = gridSize² × float32 LE，0..1 行主序。
            const dunit = function (k) { return desc.unitValue(desc.getItem(inner, k)); };
            const draw = function (k) { const v = desc.getItem(inner, k); if (typeof v === 'number') return v; return (v && typeof v.value === 'number' && v.type !== 'unit') ? v.value : undefined; };
            const dshape = draw('Shp ');
            const dtype = draw('dtipsType');
            const erodible = dtype === 0;
            const dshapeNames = { 0: 'pointPencil', 1: 'flat', 2: 'round', 3: 'square', 4: 'triangle', 5: 'airbrush' };
            const dt = {
              kind: erodible ? 'erodible' : 'airbrush',
              shape: dshape,
              shapeName: dshapeNames[dshape] || ('Shp' + dshape),
              hardness: dunit('dtipsHardness') === undefined ? undefined : Math.max(0, Math.min(1, dunit('dtipsHardness') / 100)),
              lengthRatio: dunit('dtipsLengthRatio'),
              gridSize: draw('dtipsGridSize'),
              airbrush: {
                cutoffAngle: draw('dtipsAirbrushCutoffAngle'),
                granularity: dunit('dtipsAirbrushGranularity'),
                streakiness: dunit('dtipsAirbrushStreakiness'),
                splatSize: dunit('dtipsAirbrushSplatSize'),
                splatCount: draw('dtipsAirbrushSplatCount')
              },
              physics: desc.getItem(inner, 'physics') === true
            };
            brush.dTips = dt;
            const hm = desc.getItem(inner, 'dtipsErodibleTipHeightMap');
            if (erodible && hm && hm.type === 'data' && hm.bytes && dt.gridSize && hm.bytes.length === dt.gridSize * dt.gridSize * 4) {
              const gs = dt.gridSize;
              const rgba = new Uint8Array(gs * gs * 4);
              for (let hi = 0; hi < gs * gs; hi++) {
                let h = util.f32(hm.bytes, hi * 4);
                if (!(h >= 0)) h = 0; // NaN/负值防御
                if (h > 1) h = 1;
                rgba[hi * 4] = 255; rgba[hi * 4 + 1] = 255; rgba[hi * 4 + 2] = 255;
                rgba[hi * 4 + 3] = Math.round(h * 255);
              }
              brush.tip = { w: gs, h: gs, rgba: rgba };
              brush.tipSource = 'dTips-heightmap';
              warnings.push((brush.name || ('笔刷 ' + (pi + 1))) +
                '：侵蚀笔尖 dTips（' + dt.shapeName + '）已按高度图还原静态笔尖，磨损动态未模拟');
            } else {
              // 喷枪系：无高度图，软圆近似（dtipsHardness 即笔尖软硬）
              if (dt.hardness !== undefined) brush.hardness = dt.hardness;
              warnings.push((brush.name || ('笔刷 ' + (pi + 1))) +
                '：喷枪笔尖 dTips 按软圆近似，粒状飞溅未模拟');
            }
          }
          else if (cls === 'dBrush') warnings.push((brush.name || ('笔刷 ' + (pi + 1))) +
            '：毛刷笔尖 dBrush（' + (brush.bristle ? brush.bristle.shapeName : '未知形状') +
            '）已按形状/角度/圆度近似为静态椭圆笔尖，毛丝实时质感未模拟');
          else warnings.push((brush.name || ('笔刷 ' + (pi + 1))) +
            '：' + (uuid ? '采样UUID未匹配' : ('不支持的笔尖类型 ' + cls)) +
            '，跨格式仅按圆形/椭圆参数近似，未套用其它笔刷图像');
        }
        const path = presetGroups[pi];
        if (path && path.length) {
          brush.groupPath = path;
          brush.group = path[path.length - 1];
        }
        // 双笔刷：解析第二支笔尖（按 uuid 找对应采样），供不支持双笔刷的目标格式做近似烘焙
        if (brush.dualBrush && brush.dualBrush.enabled) {
          brush.dualOn = true;
          brush.dualBlendMode = brush.dualBrush.blend;
          const du = String(brush.dualBrush.uuid || '').toLowerCase();
          const de = du ? tipByUuid.get(du) : null;
          const secondary = desc.getItem(desc.getItem(preset, 'dualBrush'), 'Brsh');
          if (de && de.tip) {
            brush.dualTip = de.tip;
            usedTips.add(du);
            if (secondary?.classId === 'sampledBrush') {
              const interpolate = desc.getItem(secondary, 'Intr');
              if (typeof interpolate === 'boolean') brush._abrSampledDualInterpolate = interpolate;
              const diameter = desc.getItem(secondary, 'Dmtr');
              if (diameter?.unit === '#Pxl' && Number.isFinite(diameter.value) && diameter.value > 0 && diameter.value <= 5000) {
                brush.dualBrush._abrNativeSampledDiameter = true;
              }
            }
            if (brush._abrComputedMain && secondary?.classId === 'sampledBrush' && de.tip.bpp === 1 && de.body) {
              brush._abrSampledDualUuid = du;
            }
          } else if (!du) {
            const hardness = desc.unitValue(desc.getItem(secondary, 'Hrdn'));
            if (secondary && secondary.classId === 'computedBrush' &&
                desc.getItem(secondary, 'sampledData') === undefined &&
                Number.isFinite(hardness) && hardness >= 0 && hardness <= 100 &&
                Number.isFinite(brush.dualBrush.diameter) && brush.dualBrush.diameter > 0) {
              brush._abrComputedDual = { interpolate: desc.getItem(secondary, 'Intr') !== false, hardness: hardness / 100 };
              brush.dualBrush.hardness = hardness / 100;
              brush.dualTip = computedDualTip(brush.dualBrush.hardness);
              computedDualCount++;
            }
          }
          if (brush.dualBrush.diameter && brush.sizePx) {
            brush.dualSizeRatio = Math.max(0.05, Math.min(4, brush.dualBrush.diameter / brush.sizePx));
          }
        }
        // 保留原始描述符/样本字节：部分导出（只选几支）时可以原样搬过去，
        // 从而完整保留 dualBrush / texture / scatter / dynamics / 分组等 PS 专属参数
        try {
          if (preset && preset._span && descBlockData) {
            brush._rawPreset = descBlockData.subarray(preset._span[0], preset._span[1]);
            const toolClass = desc.getItem(preset, 'toolOptions')?.classId;
            if (toolClass === 'SmTl') brush._abrNativeSmudge = nativeSmudgeSnapshot(preset, descBlockData);
            if (toolClass === 'ErTl') brush._abrNativeEraser = nativeEraserSnapshot(preset, descBlockData);
          }
          if (tipEntry && tipEntry.body) brush._rawSample = tipEntry.body;
          // 双笔刷：保留 dualBrush 对象原始字节，重建描述符时也能原样写回
          if (descBlockData) {
            const dualItem = preset && preset.items && preset.items.find(function (x) { return x.key === 'dualBrush'; });
            const dspan = dualItem && dualItem.value && dualItem.value._span;
            if (dspan) brush._rawDualObjc = descBlockData.subarray(dspan[0], dspan[1]);
          }
        } catch (e) { /* 保留失败不影响正常转换 */ }
        if (pattBlockData) brush._pattBlock = pattBlockData;
        if (brush.textureId || brush.textureName) {
          brush._patternRecord = findPatternRecord(patternRecords, brush.textureId, brush.textureName);
          if (brush._patternRecord) {
            const rr = brush._patternRecord;
            if (rr.planes && rr.planes.gray) {
              brush._patternPixels = { w: rr.w, h: rr.h, mode: 1, data: rr.planes.gray };
              brush._patternDepth = rr.planes.planes && rr.planes.planes[0] ? rr.planes.planes[0].depth : 8;
            } else {
              warnings.push(brush.name + '：纹理图案通道未解码，未将记录尾部误当像素');
            }
          }
        }
        brushes.push(brush);
      }
      // presets missing but tips have names? synthesize
      if (!brushes.length) {
        warnings.push('ABR 中没有可直接转换的采样笔尖（可能是参数化笔刷）');
      }
    }
    // 供“部分导出”使用：保留源文件全部采样，避免 dualBrush 的第二个采样引用悬空
    const allRawSamples = sampEntries.map(function (en) { return en.body; }).filter(Boolean);
    const sampleMap = new Map();
    sampEntries.forEach(function (en) {
      if (en.uuid && en.body) sampleMap.set(en.uuid.toLowerCase(), en.body);
    });
    // 同一批的主副笔可能共用采样。只在建基线期间复用哈希，用户编辑后仍重新计算。
    const pixelHashes = new WeakMap();
    for (const [index, b] of brushes.entries()) {
      b._allRawSamples = allRawSamples; b._sampleMap = sampleMap;
      b._rawNormalized={};Object.keys(b).forEach(function(k){const v=b[k];if(k[0]!=='_'&&(v===null||['number','boolean','string'].indexOf(typeof v)>=0))b._rawNormalized[k]=v;});
      b._rawTipState = util.brushFingerprint({ tip: b.tip }, pixelHashes);
      b._rawDualTipState = util.brushFingerprint({ tip: b.dualTip }, pixelHashes);
      b._rawDualState = util.brushFingerprint({ dualBrush: b.dualBrush, dualOn: b.dualOn, dualBlendMode: b.dualBlendMode }, pixelHashes);
      b._rawFadeState = JSON.stringify(b.dynamicsFadeSteps || {});
      b._rawBrushState = util.brushFingerprint(b, pixelHashes);
      yield { progress: 0.8 + 0.19 * (index + 1) / brushes.length, stage: '整理笔刷 ' + (index + 1) + '/' + brushes.length };
    }
    if (!brushes.length) {
      for (const en of sampEntries) {
        if (!en.tip) continue;
        brushes.push({
          name: '',
          tip: en.tip,
          sizePx: Math.max(en.tip.w, en.tip.h),
          spacingPct: 25,
          angle: 0,
          roundness: 100,
          minSizeRatio: 0.1,
          pressureSize: true,
          pressureOpacity: false,
          pressure: true,
          minOpacityRatio: 1,
          source: 'abr'
        });
      }
    }
    // warn about unused tips
    let skippedTips = 0;
    for (const en of sampEntries) if (en.tip && (!en.uuid || !usedTips.has(en.uuid))) skippedTips++;
    if (skippedTips > 0 && brushes.length) warnings.push(skippedTips + ' 个未使用的笔尖已忽略');
    if (computedCount > 0) warnings.push(computedCount + ' 个参数化(computed)笔刷没有采样笔尖，已按参数生成程序化笔尖');
    if (computedDualCount) warnings.push(computedDualCount + ' 个 Photoshop 计算副笔已按硬度生成近似圆形遮罩，实际混合效果可能不同');
    if (!brushes.length) throw new Error('ABR 中未找到可用的笔刷');
    const result = { version, brushes, warnings };
    if (groupRuns && brushes.length === presets.length) result._abrGroupRuns = groupRuns;
    return result;
  }

  /* ---------------- legacy ABR v2 writer ----------------
     Photoshop / GIMP / Krita / 画世界Pro 都支持的旧版 ABR (Version2):
       u16 version=2, u16 count
       per brush: u16 type=2, u32 bodyLen, body {
           u32 0, u16 0, u32 nameCharCount, UTF-16BE name (+NUL),
           u8 0, 4xi16 0,
           i32 top=0,left=0,bottom=h,right=w, u16 depth=8, u8 compression=0,
           raw 8-bit grayscale mask (w*h)
       } */
  function maskFromRGBA(rgba) {
    const out = new Uint8Array((rgba.length / 4) | 0);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j++) out[j] = rgba[i + 3];
    return out;
  }

  function utf16be(str) {
    const out = new Uint8Array(str.length * 2);
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      out[i * 2] = c >> 8;
      out[i * 2 + 1] = c & 0xff;
    }
    return out;
  }

  /** Write a legacy (v2) ABR containing every item: [{ name, w, h, gray }] */
  function writeAbr(items) {
    if (!items || !items.length) throw new Error('没有可写入 ABR 的笔刷');
    const parts = [];
    let count = 0;
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const w = it.w | 0, h = it.h | 0;
      let gray = it.gray;
      if (!w || !h || !gray || gray.length !== w * h) continue;
      if (it.flipY) {
        const tmp = new Uint8Array(gray.length);
        for (let y = 0; y < h; y++) tmp.set(gray.subarray((h - 1 - y) * w, (h - y) * w), y * w);
        gray = tmp;
      }
      const name = String(it.name || '').slice(0, 200);
      const body = [];
      body.push(new Uint8Array(4)); // u32 0 (misc)
      const sp = new Uint8Array(2);
      new DataView(sp.buffer).setUint16(0, Math.max(1, Math.min(999, Math.round(it.spacingPct || 25))), false);
      body.push(sp); // u16 spacing
      const chars = name.length + 1; // include NUL
      const cnt = new Uint8Array(4);
      new DataView(cnt.buffer).setUint32(0, chars, false);
      body.push(cnt);
      body.push(utf16be(name + String.fromCharCode(0)));
      body.push(new Uint8Array([0])); // antialiasing
      const bounds16 = new Uint8Array(8); // 4 x i16 (top, left, bottom, right)
      const b16v = new DataView(bounds16.buffer);
      b16v.setInt16(0, 0, false);
      b16v.setInt16(2, 0, false);
      b16v.setInt16(4, Math.min(32767, h), false);
      b16v.setInt16(6, Math.min(32767, w), false);
      body.push(bounds16);
      const rect = new Uint8Array(16);
      const rv = new DataView(rect.buffer);
      rv.setInt32(0, 0, false);
      rv.setInt32(4, 0, false);
      rv.setInt32(8, h, false);
      rv.setInt32(12, w, false);
      body.push(rect);
      body.push(new Uint8Array([0, 8, 0])); // depth=8, compression=0
      body.push(gray);
      const bodyBuf = util.concat(body);
      const head = new Uint8Array(6);
      const hv = new DataView(head.buffer);
      hv.setUint16(0, 2, false); // brush type 2 = sampled
      hv.setUint32(2, bodyBuf.length, false);
      parts.push(head, bodyBuf);
      count++;
    }
    if (!count) throw new Error('没有有效的笔尖像素');
    const fileHead = new Uint8Array(4);
    const fv = new DataView(fileHead.buffer);
    fv.setUint16(0, 2, false); // version 2
    fv.setUint16(2, count, false);
    return util.concat([fileHead].concat(parts));
  }

  /* ---------------- modern ABR v6 writer ----------------
     Layout (reverse-engineered from real files + Krita's reader):
       u16 major=6, u16 subversion=2
       '8BIM' 'samp' len  data: per brush { u32 bodyLen (padded to 4),
            body: '$' + uuid36 + 0x00 + 263 zero bytes,
                  rect(top,left,bottom,right) i32x4, depth u16=8, compression u8=0,
                  grayscale pixels/RLE data + 8 absent-channel flag bytes }
       optional nonempty '8BIM' 'patt' block
       '8BIM' 'desc' len  data: Photoshop Action Descriptor with brush presets
           (name / diameter / spacing / angle / roundness / sampledData uuid)
     Preset descriptors include supported dynamics and explicit tool settings. */
  function _u32be(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, n >>> 0, false);
    return b;
  }
  function _i32be(n) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, n | 0, false);
    return b;
  }
  function _u16be(n) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, n & 0xffff, false);
    return b;
  }
  function _f64be(n) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, n, false);
    return b;
  }
  function _ascii4(s) {
    const b = new Uint8Array(4);
    for (let i = 0; i < 4; i++) b[i] = s.charCodeAt(i) || 0x20;
    return b;
  }
  function _descUnicode(s) {
    s = String(s == null ? '' : s);
    const parts = [_u32be(s.length + 1)];
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      parts.push(new Uint8Array([c >> 8, c & 0xff]));
    }
    parts.push(new Uint8Array(2));
    return util.concat(parts);
  }
  function _descId(s, stringId) {
    if (s.length === 4 && !stringId) return util.concat([_u32be(0), _ascii4(s)]);
    return util.concat([_u32be(s.length), util.utf8Encode(s)]);
  }
  function _descItem(key, tag, valueBytes, stringId) {
    return util.concat([_descId(key, stringId), _ascii4(tag), valueBytes]);
  }
  /* 读取端兼容 long（数值）与 UntF（unit 对象）：历史版本 pose 写出为 long，
     而解析处用 unitValue 只能读 UntF，导致自己写的姿态字段读不回来。 */
  function _descNum(v) { return typeof v === 'number' ? v : desc.unitValue(v); }
  function _descUntF(unit, value) {
    return util.concat([_ascii4(unit), _f64be(value)]);
  }
  function _descObjc(className, classId, items) {
    const parts = [_descUnicode(className), _descId(classId), _u32be(items.length)];
    for (const it of items) parts.push(it);
    return util.concat(parts);
  }
  function _descBool(v) { return new Uint8Array([v ? 1 : 0]); }
  function _descText(s) { return _descUnicode(s); }
  function _doube(v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, false);
    return b;
  }

  function clampAbrSpacing(v, allowSubOne) {
    if (v === undefined) return 25;
    const n = Number(v);
    // PS 对 Spcn=0 的处理等于「间距关闭」：≤0 一律钳到 1%；
    // 0 < n < 1 时默认（PS 口径）钳到 1%，允许亚 1% 间距的目标（如 CSP/优动漫）保留至 0.01%。
    if (!isFinite(n) || n <= 0) return 1;
    return Math.max(allowSubOne ? 0.01 : 1, Math.min(1000, n));
  }

  // The ordinary native Photoshop erasers tested here use dTips and no auxiliary assets.
  // Keep their small, fully understood tool descriptor; never infer a tool from its name.
  function nativeEraserSnapshot(preset, data) {
    const textured = desc.getItem(preset, 'useTexture'), textureId = desc.getItem(desc.getItem(preset, 'Txtr'), 'Idnt');
    if (desc.getItem(preset, 'Brsh')?.classId !== 'dTips' ||
        desc.getItem(desc.getItem(preset, 'dualBrush'), 'useDualBrush') === true ||
        typeof textured !== 'boolean' || (textured ? typeof textureId !== 'string' || !textureId : !!textureId)) return undefined;
    const matches = preset.items.filter(it => it.key === 'toolOptions');
    const tool = matches.length === 1 && matches[0].tag === 'Objc' ? matches[0].value : undefined;
    const span = tool?._span;
    if (tool?.classId !== 'ErTl' || !span || span[0] < 0 || span[1] > data.length ||
        span[1] <= span[0] || span[1] - span[0] > 1024) return undefined;
    const flags = {
      brushPreset:true, smoothing:true, smoothingRadiusMode:false, smoothingCatchup:true,
      smoothingCatchupAtEnd:false, smoothingZoomCompensation:true, pressureSmoothing:false,
      usePressureOverridesSize:false, usePressureOverridesOpacity:false, useLegacy:false, MgcE:false
    };
    if (tool.items.length !== Object.keys(flags).length + 5 ||
        new Set(tool.items.map(it => it.key)).size !== tool.items.length) return undefined;
    for (const it of tool.items) {
      if (Object.hasOwn(flags, it.key)) {
        if (it.tag !== 'bool' || it.value !== flags[it.key]) return undefined;
      } else if (it.key === 'flow' || it.key === 'Opct') {
        if (it.tag !== 'long' || !Number.isInteger(it.value) || it.value < 0 || it.value > 100) return undefined;
      } else if (it.key === 'ErsB') {
        if (it.tag !== 'long' || it.value !== 1) return undefined;
      } else if (it.key === 'Smoo' || it.key === 'smoothingValue') {
        if (it.tag !== (it.key === 'Smoo' ? 'long' : 'doub') || it.value !== 0) return undefined;
      } else return undefined;
    }
    return data.subarray(span[0], span[1]);
  }

  // Only the resource-free Smudge Tool schemas observed in native Photoshop
  // ABR presets. Do not translate other classes or copy opaque tool data.
  const NATIVE_SMUDGE_TAGS = {
    brushPreset:'bool', 'Md  ':'enum', 'Prs ':'long', SmdF:'bool', SmdS:'bool',
    szVr:'Objc', prVr:'Objc', smoothing:'bool', smoothingValue:'doub',
    smoothingRadiusMode:'bool', smoothingCatchup:'bool', smoothingCatchupAtEnd:'bool',
    smoothingZoomCompensation:'bool', pressureSmoothing:'bool', useLegacy:'bool',
    usePressureOverridesSize:'bool', usePressureOverridesOpacity:'bool'
  };
  function nativeSmudgeSnapshot(preset, data) {
    if (desc.getItem(preset, 'useTexture') !== false || desc.getItem(preset, 'useTipDynamics') !== true ||
        desc.getItem(desc.getItem(preset, 'dualBrush'), 'useDualBrush') === true ||
        desc.getItem(desc.getItem(preset, 'Txtr'), 'Idnt')) return undefined;
    const matches = preset.items.filter(it => it.key === 'toolOptions');
    const tool = matches.length === 1 && matches[0].tag === 'Objc' ? matches[0].value : undefined;
    const span = tool?._span;
    if (tool?.classId !== 'SmTl' || !span || span[0] < 0 || span[1] > data.length ||
        span[1] <= span[0] || span[1] - span[0] > 1024) return undefined;
    const unique = items => new Set(items.map(it => it.key)).size === items.length;
    if (!unique(tool.items) || tool.items.some(it => NATIVE_SMUDGE_TAGS[it.key] !== it.tag)) return undefined;
    const strength = desc.getItem(tool, 'Prs '), mode = desc.getItem(tool, 'Md  ');
    if (desc.getItem(tool, 'brushPreset') !== true || !Number.isInteger(strength) || strength < 0 || strength > 100 ||
        mode?.typeId !== 'BlnM' || mode.value !== 'Nrml' ||
        typeof desc.getItem(tool, 'SmdF') !== 'boolean' || typeof desc.getItem(tool, 'SmdS') !== 'boolean') return undefined;
    for (const axis of ['szVr', 'prVr']) {
      const v = desc.getItem(tool, axis);
      if (v?.classId !== 'brVr' || v.items.length !== 4 || !unique(v.items)) return undefined;
      for (const it of v.items) {
        if (it.key === 'bVTy' || it.key === 'fStp') {
          if (it.tag !== 'long' || !Number.isInteger(it.value) || it.value < 0) return undefined;
        } else if (it.key === 'jitter' || it.key === 'Mnm ') {
          if (it.tag !== 'UntF' || it.value?.unit !== '#Prc' || !Number.isFinite(it.value.value)) return undefined;
        } else return undefined;
      }
    }
    const pure = desc.getItem(tool, 'SmdF') === false && desc.getItem(tool, 'SmdS') === false;
    return {raw:data.subarray(span[0], span[1]), transfer:desc.getItem(preset, 'usePaintDynamics') === true,
      dragStrength:pure ? strength / 100 : undefined};
  }
  function nativeSmudgeOutput(snapshot, pressure, sizeControl) {
    if (!snapshot) return null;
    const raw = snapshot.raw, changes = [];
    if (pressure !== undefined) {
      const tool = desc.readDescriptor(raw);
      for (const key of ['szVr', 'prVr']) {
        if (key === 'prVr' && !snapshot.transfer) continue;
        const previous = desc.getItem(desc.getItem(tool, key), 'bVTy');
        const value = pressure === false && previous === 2 ? 0 :
          (pressure === true && key === 'szVr' && sizeControl === 2 ? 2 : previous);
        if (value !== previous) changes.push({path:[key, 'bVTy'], tag:'long', data:_u32be(value)});
      }
      if (pressure === false) for (const key of ['usePressureOverridesSize', 'usePressureOverridesOpacity']) {
        if (desc.getItem(tool, key) === true) changes.push({path:[key], tag:'bool', data:_descBool(false)});
      }
    }
    return {data:changes.length ? desc.patchDescriptor(raw, changes) : raw, changed:changes.length > 0};
  }

  // 原生计算副笔只有参数，没有采样 UUID。就地补它的几何，保留小数直径、
  // 原始分布/散布控制和未知键；不能走缺少采样的禁用模板。
  function patchComputedDual(it, allowSubOne) {
    const raw = it.rawDualObjc, info = it.dualInfo;
    const sub = desc.getItem(desc.readDescriptor(raw), 'Brsh');
    if (!sub || sub.classId !== 'computedBrush' || desc.getItem(sub, 'sampledData') !== undefined) return null;
    const changes = [];
    function unit(key, type, value) {
      if (!Number.isFinite(value) || value === desc.unitValue(desc.getItem(sub, key))) return;
      changes.push({path:['Brsh', key], tag:'UntF', data:_descUntF(type, value)});
    }
    if (info.diameter > 0) unit('Dmtr', '#Pxl', Math.min(5000, info.diameter));
    if (Number.isFinite(info.spacing) && info.spacing !== desc.unitValue(desc.getItem(sub, 'Spcn'))) {
      unit('Spcn', '#Prc', clampAbrSpacing(info.spacing, allowSubOne));
    }
    unit('Angl', '#Ang', info.angle);
    unit('Rndn', '#Prc', info.roundness);
    const hard = desc.getItem(sub, 'Hrdn');
    if (it.rawPatchPaths?.includes('dualBrush.Brsh.Hrdn') && hard?.type === 'unit' && hard.unit === '#Prc') {
      unit('Hrdn', '#Prc', info.hardness * 100);
    }
    if (it.rawPatchPaths && it.rawPatchPaths.includes('dualBrush.BlnM')) {
      changes.push({path:['BlnM'], tag:'enum', data:_descEnum('BlnM', ir.DUAL_BLEND.toAbrEnum(it.dualBlend))});
    }
    return changes.length ? desc.patchDescriptor(raw, changes) : raw;
  }

  // 局部只写已证实存在的原生散布字段。brVr 的控制源、渐隐和最小值不从模板补写。
  function computedDualScatterPatches(it) {
    const info = it.rawComputedDualScatter;
    if (!info) return [];
    const dual = desc.readDescriptor(it.rawDualObjc), sub = desc.getItem(dual, 'Brsh');
    if (dual.classId !== 'dualBrush' || desc.getItem(dual, 'useDualBrush') !== true ||
        sub?.classId !== 'computedBrush' || desc.getItem(sub, 'sampledData') !== undefined) return [];
    const patches = [];
    function field(node, key, tag) {
      const items = node?.items?.filter(item => item.key === key);
      return items?.length === 1 && items[0].tag === tag ? items[0].value : undefined;
    }
    for (const axis of ['useScatter', 'bothAxes']) {
      const old = field(dual, axis, 'bool'), value = info[axis];
      if (typeof old === 'boolean' && typeof value === 'boolean' && value !== old) {
        patches.push({path:['dualBrush', axis], tag:'bool', data:_descBool(value)});
      }
    }
    const oldCount = field(dual, 'Cnt ', 'doub');
    if (Number.isFinite(oldCount) && Number.isInteger(info.count) &&
        info.count >= 1 && info.count <= 100 && info.count !== oldCount) {
      patches.push({path:['dualBrush', 'Cnt '], tag:'doub', data:_doube(info.count)});
    }
    for (const [name, value, limit] of [
      ['scatterDynamics', info.scatterPct, 1000], ['countDynamics', info.countJitterPct, 100]
    ]) {
      const variation = field(dual, name, 'Objc'), old = field(variation, 'jitter', 'UntF');
      if (variation?.classId === 'brVr' && old?.unit === '#Prc' && Number.isFinite(old.value) &&
          Number.isFinite(value) && value >= 0 && value <= limit && value !== old.value) {
        patches.push({path:['dualBrush', name, 'jitter'], tag:'UntF', data:_descUntF('#Prc', value)});
      }
    }
    return patches;
  }

  function buildDualObjc(o) {
    o = o || {};
    const blend = ir.DUAL_BLEND.toAbrEnum(o.blend, 'hMix', o._abrNativeBlendMode, o.adobeDualBlendCodes);
    const computed = o.computedDual;
    // 原生采样副尖的 #Pxl 可带小数；修改间距时不能顺带改变直径。
    const exactDiameter = (o._abrNativeSampledDiameter === true ||
      (o.fixedSampledDiameter === true && o.diameter >= 1)) &&
      Number.isFinite(o.diameter) && o.diameter > 0 && o.diameter <= 5000;
    const diameter = computed ? Math.min(5000, o.diameter)
      : exactDiameter ? o.diameter : Math.max(1, Math.round(o.diameter || 100));
    const tip = [
      _descItem('Dmtr', 'UntF', _descUntF('#Pxl', diameter)),
      _descItem('Angl', 'UntF', _descUntF('#Ang', o.angle || 0)),
      _descItem('Rndn', 'UntF', _descUntF('#Prc', o.roundness === undefined ? 100 : o.roundness)),
      computed ? _descItem('Hrdn', 'UntF', _descUntF('#Prc', o.hardness * 100))
        : _descItem('Nm  ', 'TEXT', _descText(o.name || '第二支笔刷')),
      _descItem('Spcn', 'UntF', _descUntF('#Prc', clampAbrSpacing(o.spacing, !!o.allowSubOneSpacing))),
      _descItem('Intr', 'bool', _descBool(computed ? computed.interpolate : o.sampledInterpolate !== false)),
      _descItem('flipX', 'bool', _descBool(!!o.flipX)),
      _descItem('flipY', 'bool', _descBool(!!o.flipY))
    ];
    if (!computed) tip.push(_descItem('sampledData', 'TEXT', _descText(o.uuid || '')));
    const brsh = _descObjc('', computed ? 'computedBrush' : 'sampledBrush', tip);
    const items = [
      _descItem('useDualBrush', 'bool', _descBool(true)),
      _descItem('Flip', 'bool', _descBool(!!o.flip)),
      _descItem('Brsh', 'Objc', brsh),
      _descItem('BlnM', 'enum', _descEnum('BlnM', blend))
    ];
    {
      // 即使未开启控制器，原生档也可能保留非默认渐隐步数。
      const variation = function (jitter, fadeSteps = 25) { return _descObjc('', 'brVr', [
        _descItem('bVTy', 'long', _u32be(0)),
        _descItem('fStp', 'long', _u32be(fadeSteps)),
        _descItem('jitter', 'UntF', _descUntF('#Prc', jitter || 0)),
        _descItem('Mnm ', 'UntF', _descUntF('#Prc', 0))
      ]); };
      const dCount = o.count !== undefined ? o.count : (o.scatterCount || 1);
      const dScatterPct = o.scatterPct !== undefined ? o.scatterPct : (o.scatter || 0);
      const dScatterOff = o.useScatter === false || (o.useScatter === undefined && o.scatterOn === false);
      const dUseScatter = dScatterOff ? false : !!(o.useScatter || o.scatterOn || dScatterPct > 0 || dCount > 1);
      const dBothAxes = o.bothAxes !== undefined ? !!o.bothAxes : !!o.scatterBothAxes;
      items.push(_descItem('useScatter', 'bool', _descBool(dUseScatter)),
        _descItem('Cnt ', 'doub', _doube(dCount || 1)),
        _descItem('bothAxes', 'bool', _descBool(dBothAxes)),
        _descItem('scatterDynamics', 'Objc', variation(dScatterPct, o._abrScatterFadeSteps)),
        _descItem('countDynamics', 'Objc', variation(o.countJitterPct, o._abrCountFadeSteps)));
    }
    return _descObjc('', 'dualBrush', items);
  }

  function _descEnum(typeId, valueId) {
    return util.concat([_descId(typeId), _descId(valueId)]);
  }

  function _makeUuid() {
    // A fresh identity is essential across files: Photoshop caches sampled
    // tips by UUID. Reusing IDs from unrelated presets substitutes old pixels.
    const b = util.randomBytes(16);
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const hex = Array.from(b).map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
    return hex.slice(0,8) + '-' + hex.slice(8,12) + '-' + hex.slice(12,16) + '-' + hex.slice(16,20) + '-' + hex.slice(20);
  }

  /**
   * Write a modern (v6) ABR. items: [{name, w, h, gray, sizePx, spacingPct, angle, roundness}]
   */
  function packbitsEncode(bytes) {
    const out = [];
    let i = 0;
    while (i < bytes.length) {
      let run = 1;
      while (i + run < bytes.length && run < 128 && bytes[i + run] === bytes[i]) run++;
      if (run >= 3) {
        out.push(257 - run, bytes[i]);
        i += run;
      } else {
        let lit = 1;
        while (i + lit < bytes.length && lit < 128 &&
               !(i + lit + 2 < bytes.length && bytes[i + lit] === bytes[i + lit + 1] && bytes[i + lit] === bytes[i + lit + 2])) lit++;
        out.push(lit - 1);
        for (let k = 0; k < lit; k++) out.push(bytes[i + k]);
        i += lit;
      }
    }
    return out;
  }

  /* Photoshop RLE sample: h * u16be row byte counts, then PackBits rows */
  function rleEncode(gray, w, h) {
    const rows = [], counts = new Uint8Array(h * 2);
    for (let y = 0; y < h; y++) {
      const row = packbitsEncode(gray.subarray(y * w, (y + 1) * w));
      counts[y * 2] = (row.length >> 8) & 0xff;
      counts[y * 2 + 1] = row.length & 0xff;
      rows.push(row);
    }
    let total = counts.length;
    for (const r of rows) total += r.length;
    const out = new Uint8Array(total);
    out.set(counts, 0);
    let p = counts.length;
    for (const r of rows) { out.set(r, p); p += r.length; }
    return out;
  }

  /* 生成一张 256×256 的 RGB 颗粒图案记录（复用 PS 导出的记录前缀，只换像素） */
  /* 把源 ABR 的 patt 块拆成单独图案记录（记录按 4 字节对齐） */
  function findPatternRecord(records, id, name) {
    // Photoshop's Txtr Idnt identifies the image; identical display names
    // can refer to entirely different pixels. A missing ID match must not
    // select an unrelated image even when its label matches.
    if (id) return records.find(record => record.id === id) || null;
    if (!name) return null;
    // Older descriptors carrying only a name can resolve a unique label.
    let match = null;
    for (const record of records) {
      if (record.name !== name) continue;
      if (match) return null;
      match = record;
    }
    return match;
  }

  function splitPatternBlock(data) {
    return Array.from(patternSteps(data));
  }

  function* patternSteps(data) {
    if (!data) return;
    let at = 0;
    while (at + 16 <= data.length) {
      const len = util.u32(data, at);
      if (!len || at + 4 + len > data.length) break;
      const total = (4 + len + 3) & ~3;
      if (at + total > data.length) break;
      const mode = util.u32(data, at + 8);
      const h = util.u16(data, at + 12), w = util.u16(data, at + 14);
      let p2 = at + 16;
      let name = '', id = '';
      try {
        const nl = util.u32(data, p2); p2 += 4;
        // 名称长度来自文件内任意 u32：超出剩余字节直接放弃解析，避免空转/堆涨到 OOM
        if (nl > Math.max(0, Math.floor((data.length - p2) / 2))) throw new Error('pattern name overflow');
        const chars = [];
        for (let i = 0; i < nl; i++) { chars.push(String.fromCharCode(util.u16(data, p2))); p2 += 2; }
        name = chars.join('').replace(/\u0000+$/, '');
        const idl = data[p2]; p2 += 1;
        let s2 = '';
        for (let i = 0; i < idl; i++) s2 += String.fromCharCode(data[p2 + i]);
        p2 += idl;
        id = s2;
      } catch (e) { /* header variant */ }
      const recData = data.subarray(at, at + total);
      const planes = parsePatternPlanes(recData, w, h);
      yield { offset: at, total: total, len: len, mode: mode, w: w, h: h, name: name, id: id, data: recData, planes: planes };
      at += total;
    }
  }

  function parsePatternPlanes(data, w, h) {
    try {
      // Record includes u32 length, then u32 version, then image mode.
      let p = 8;
      const mode = util.u32(data, p); p += 8;
      const nl = util.u32(data, p); p += 4;
      // 名称长度来自文件内任意 u32，先校验剩余字节，避免损坏文件里循环空转/堆涨到 OOM
      if (nl > (data.length - p) / 2) return null;
      p += nl * 2;
      if (p >= data.length) return null;
      const idl = data[p]; p += 1 + idl;
      let palette = null;
      if (mode === 2) { palette = data.subarray(p, p + 768); p += 768 + 4; }
      if (p + 28 > data.length || util.u32(data, p) !== 3) return null;
      const listEnd = p + 8 + util.u32(data, p + 4);
      if (listEnd > data.length) return null;
      p += 24;
      const slotCount = util.u32(data, p); p += 4;
      if (slotCount > 64 || !w || !h || w * h > 67108864) return null;
      const planes = [];
      for (let s2 = 0; s2 < slotCount && p + 4 <= listEnd; s2++) {
        const written = util.u32(data, p); p += 4;
        if (written === 0) continue;
        if (written !== 1 || p + 4 > listEnd) return null;
        const alen = util.u32(data, p); p += 4;
        const bodyStart = p, dataEnd = bodyStart + alen;
        if (!alen) continue;
        if (alen < 23 || dataEnd > listEnd) return null;
        const top = util.i32(data, p + 4), left = util.i32(data, p + 8);
        const ph = util.i32(data, p + 12) - top, pw = util.i32(data, p + 16) - left;
        const depth2 = util.u16(data, p + 20), comp = data[p + 22];
        if ((depth2 !== 8 && depth2 !== 16) || (comp !== 0 && comp !== 1) || pw !== w || ph !== h) return null;
        const bytes = depth2 === 16 ? 2 : 1, n = w * h;
        let gray;
        p += 23;
        if (comp === 0) {
          if (p + n * bytes > dataEnd) return null;
          gray = bytes === 1 ? new Uint8Array(data.subarray(p, p+n)) : data.subarray(p, p+n*bytes);
        } else {
          // All row lengths precede all PackBits row payloads.
          const counts = p; p += h * 2;
          if (p > dataEnd) return null;
          gray = new Uint8Array(n * bytes);
          for (let y = 0; y < h; y++) {
            const rowLen = util.u16(data, counts + y * 2);
            if (p + rowLen > dataEnd) return null;
            if (!packbitsDecode(data.subarray(p, p + rowLen), gray, y * w * bytes, w * bytes)) return null;
            p += rowLen;
          }
        }
        planes.push({ depth: depth2, compression: comp, gray: gray });
        p = dataEnd;
      }
      if (planes.some(plane => plane.depth === 16)) {
        const decoded = util.patternPlanes8(planes.map(plane => plane.gray),w*h,mode);
        planes.forEach((plane,i) => { plane.gray = decoded[i]; });
      }
      let out = null;
      if (mode === 2 && palette && planes[0]) {
        out = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) {
          const q = planes[0].gray[i] * 3;
          out[i] = Math.round((palette[q] + palette[q + 1] + palette[q + 2]) / 3);
        }
      } else if (mode === 3 && planes.length >= 3) {
        out = new Uint8Array(w * h);
        for (let i = 0; i < w * h; i++) out[i] = Math.round((planes[0].gray[i] + planes[1].gray[i] + planes[2].gray[i]) / 3);
      } else if (mode === 1 && planes.length) out = planes[0].gray;
      return { mode: mode, planes: planes, gray: out };
    } catch (e) { return null; }
  }

  function buildPatternRecord(seed) {
    if (!patternTpl) return null;
    const w = patternTpl.width, h = patternTpl.height;
    const prefix = patternTpl.prefix();
    const pixels = new Uint8Array(w * h * 3);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let v = (x * 374761393 + y * 668265263 + seed * 2147483647) ^ 0x5bf03635;
        v = (v ^ (v >> 13)) * 1274126177; v = v ^ (v >> 16);
        const n0 = (v >>> 0) % 1000;
        let v2 = (x * 22695477 + y * 1013904223 + seed * 2654435761) ^ 0x27d4eb2d;
        v2 = (v2 ^ (v2 >> 15)) * 2246822519; v2 = v2 ^ (v2 >> 13);
        const n1 = (v2 >>> 0) % 1000;
        const v3 = (x * 1103515245 + y * 12345 + seed * 65539) >>> 0;
        const n2 = v3 % 1000;
        const o = (y * w + x) * 3;
        pixels[o] = 120 + Math.round(80 * (n0 / 999));
        pixels[o + 1] = 118 + Math.round(80 * (n1 / 999));
        pixels[o + 2] = 116 + Math.round(80 * (n2 / 999));
      }
    }
    const len = (prefix.length - 4) + pixels.length;
    const out = new Uint8Array(4 + len);
    out[0] = (len >>> 24) & 255; out[1] = (len >>> 16) & 255; out[2] = (len >>> 8) & 255; out[3] = len & 255;
    out.set(prefix.subarray(4), 4);
    out.set(pixels, prefix.length);
    return out;
  }

  /* dualBrush 描述符模板（取自真实 ABR 双笔刷），运行时按需替换 uuid/尺寸/混合模式 */
  const DUAL_OBJC_TEMPLATE_B64 = 'AAAAAQAAAAAACWR1YWxCcnVzaAAAAAkAAAAMdXNlRHVhbEJydXNoYm9vbAEAAAAARmxpcGJvb2wAAAAAAEJyc2hPYmpjAAAAAQAAAAAADHNhbXBsZWRCcnVzaAAAAAkAAAAARG10clVudEYjUHhsQF4AAAAAAAAAAAAAQW5nbFVudEYjQW5nAAAAAAAAAAAAAAAAUm5kblVudEYjUHJjQFkAAAAAAAAAAAAATm0gIFRFWFQAAAAJaDdnLHU7exQAIAAxADEANgAAAAAAAFNwY25VbnRGI1ByY0AoAAAAAAAAAAAAAEludHJib29sAQAAAAVmbGlwWGJvb2wAAAAABWZsaXBZYm9vbAAAAAALc2FtcGxlZERhdGFURVhUAAAAJQA5ADAAMgA0AGQANwAzADAALQBkAGUAMAA0AC0AMQAxADcANQAtAGEAZQBlAGIALQBmAGUANABlADIANgA1AGMAYQA1ADkAMQAAAAAAAEJsbk1lbnVtAAAAAEJsbk0AAAAHaGFyZE1peAAAAAp1c2VTY2F0dGVyYm9vbAEAAAAAQ250IGRvdWJAAAAAAAAAAAAAAAhib3RoQXhlc2Jvb2wBAAAADWNvdW50RHluYW1pY3NPYmpjAAAAAQAAAAAAAGJyVnIAAAAEAAAAAGJWVHlsb25nAAAAAAAAAABmU3RwbG9uZwAAABkAAAAGaml0dGVyVW50RiNQcmMAAAAAAAAAAAAAAABNbm0gVW50RiNQcmMAAAAAAAAAAAAAAA9zY2F0dGVyRHluYW1pY3NPYmpjAAAAAQAAAAAAAGJyVnIAAAAEAAAAAGJWVHlsb25nAAAAAAAAAABmU3RwbG9uZwAAABkAAAAGaml0dGVyVW50RiNQcmNAZ4AAAAAAAAAAAABNbm0gVW50RiNQcmMAAAAAAAAAAA==';

  function _dualObjcTemplate() {
    const bin = isNode ? new Uint8Array(Buffer.from(DUAL_OBJC_TEMPLATE_B64, 'base64')) : (function () {
      const s2 = atob(DUAL_OBJC_TEMPLATE_B64); const out = new Uint8Array(s2.length);
      for (let i = 0; i < s2.length; i++) out[i] = s2.charCodeAt(i);
      return out;
    })();
    return bin;
  }

  function patchDualObjc(tpl, opts) {
    const out = new Uint8Array(tpl);
    const asciiIndex = function (needle, from) {
      const n = needle.length;
      for (let i = from || 0; i + n <= out.length; i++) {
        let ok = true;
        for (let k = 0; k < n; k++) if (out[i + k] !== needle.charCodeAt(k)) { ok = false; break; }
        if (ok) return i;
      }
      return -1;
    };
    const writeUtf16 = function (at, str) { for (let k = 0; k < str.length; k++) { out[at + k * 2] = 0; out[at + k * 2 + 1] = str.charCodeAt(k); } };
    // sampledData TEXT：'TEXT' + u32(len+1) + UTF-16BE 字符 + 0
    let pos = 0;
    while ((pos = asciiIndex('TEXT', pos)) >= 0) {
      const lenOff = pos + 4;
      const len = ((out[lenOff] << 24) | (out[lenOff + 1] << 16) | (out[lenOff + 2] << 8) | out[lenOff + 3]) >>> 0;
      if (len === 37) {
        const start = lenOff + 4;
        if (opts.uuid && opts.uuid.length === 36) writeUtf16(start, opts.uuid);
        break;
      }
      pos += 4;
    }
    // 名称
    if (opts.name) {
      const nm = asciiIndex('Nm  ');
      if (nm >= 0) {
        const t = asciiIndex('TEXT', nm);
        if (t >= 0) {
          const lenOff = t + 4;
          const oldLen = ((out[lenOff] << 24) | (out[lenOff + 1] << 16) | (out[lenOff + 2] << 8) | out[lenOff + 3]);
          const nameLen = Math.min(60, Math.max(1, opts.name.length));
          if (nameLen === oldLen - 1) writeUtf16(lenOff + 4, opts.name.slice(0, nameLen));
        }
      }
    }
    // Dmtr：'Dmtr' + 'UntF' + '#Pxl' + f32
    const dm = asciiIndex('Dmtr');
    if (dm >= 0) {
      const dv = new DataView(out.buffer, out.byteOffset);
      const at = dm + 12;
      if (opts.diameter) dv.setFloat32(at, opts.diameter, false);
    }
    const bl = asciiIndex('BlnM');
    if (bl >= 0) {
      const en = asciiIndex('enum', bl);
      if (en >= 0) {
        const valAt = en + 8;
        const code = ir.DUAL_BLEND.toAbrEnum(opts.blend, 'hMix');
        for (let k = 0; k < 4; k++) out[valAt + k] = code.charCodeAt(k);
      }
    }
    return out;
  }

  function _block8(type, data) {
    const pad = data.length & 1;
    return util.concat([_ascii4('8BIM'), _ascii4(type), _u32be(data.length), data, new Uint8Array(pad)]);
  }

  // A single intact, unchanged Photoshop set can receive one outer path
  // without re-encoding its sampled tips, patterns or brush descriptors.
  // No scanning: require a known layout and one final, strictly parsed list.
  function wrapGroupPrefix(pack, prefix) {
    const bytes = pack.bytes, runs = pack.groupRuns;
    if (!runs || !prefix.length || ![6,9,10].includes(util.u16(bytes,0)) || util.u16(bytes,2) !== 2 ||
        pack.groupCrc !== util.crc32(bytes)) return null;
    const blocks = readBlocks(bytes, 4);
    if (!/^samp,(patt,)?desc,phry$/.test(blocks.map(b => b.type).join(','))) return null;
    let end = 4;
    for (const block of blocks) {
      const at = block.data.byteOffset - bytes.byteOffset;
      if (util.u32(bytes, at - 4) !== block.data.length) return null;
      for (let p = end; p < at - 12; p++) if (bytes[p] !== 0) return null;
      end = at + block.data.length;
    }
    if (end !== bytes.length && !((end & 1) && end + 1 === bytes.length && bytes[end] === 0)) return null;
    if (runs.some(r => r.groupPath.length + prefix.length > MAX_GROUP_DEPTH))
      throw new Error('ABR 分组名缺失或层级过深');
    const data = blocks[blocks.length - 1].data;
    const header = util.concat([_u32be(16), _descUnicode(''), _descId('null'), _u32be(1),
      _descItem('hierarchy', 'VlLs', _u32be(runs.length))]);
    if (!header.every((b,i) => b === data[i])) return null;
    const starts = prefix.map(s => util.concat([_ascii4('Objc'),
      _descObjc('', 'Grup', [_descItem('Nm  ', 'TEXT', _descText(s))])]));
    const close = util.concat([_ascii4('Objc'), _descObjc('', 'groupEnd', [])]);
    const extra = starts.reduce((n,t) => n + t.length + close.length, 0);
    const start = data.byteOffset - bytes.byteOffset;
    return util.concat([bytes.subarray(0, start - 4), _u32be(data.length + extra),
      header.subarray(0, header.length - 4), _u32be(runs.length + prefix.length * 2),
      ...starts, bytes.subarray(start + header.length, end), ...prefix.map(() => close), bytes.subarray(end)]);
  }

  /* #23：写出端防串型——控制源只接受数字。旧读端/手工构造可能给出 enum 字符串
     （如 'Idir'），字符串当 long 写会产出垃圾 bVTy；这里归一为数字。 */
  function ctlNum(v) {
    return typeof v === 'number' ? v : (v === 'Prs ' || v === 'Prs' ? 2 : 0);
  }
  /* #56：纹理混合模式白名单（PS BlnM 常用 charID）。源值不在表内时回退默认，
     避免写出 PS 不认识的枚举导致预设被丢弃。 */
  const BLNM_MODES = ['Nrml', 'Dslv', 'Drkn', 'Mltp', 'CBrn', 'LBrn', 'Lghn', 'ScrN', 'Ovrl', 'SftL', 'HrdL', 'VlLt', 'LnrL', 'PnLt', 'HrdM', 'Dfrn', 'Excl', 'H   ', 'Strt', 'Colr', 'Lmns'];
  function blnmMode(v, dflt, nativeTexture) {
    return typeof v === 'string' && (BLNM_MODES.includes(v) || (nativeTexture && ir.hasNativeAbrTextureModeId(v))) ? v : dflt;
  }

  function patchesFromFresh(raw,fresh,paths,textureBlend,nativeTexture) {
    const original=desc.readDescriptor(raw),target=desc.readDescriptor(fresh),patches=[],seen=new Set();
    for(const name of paths||[]){
      // 不用重建模板的默认值替换未知、关闭或有歧义的原生纹理模式。
      if (name === 'textureBlendMode') {
        const modes = original.items.filter(x => x.key === name);
        const toggles = original.items.filter(x => x.key === 'useTexture');
        const old = modes.length === 1 && modes[0].value;
        if (toggles.length !== 1 || toggles[0].value !== true || !old || old.type !== 'enum' ||
            old.typeId !== 'BlnM' || !blnmMode(old.value, undefined, nativeTexture) || !blnmMode(textureBlend, undefined, nativeTexture)) continue;
      }
      const steps=name.split('.');let a=original,b=target;
      for(let i=0;i<steps.length;i++){
        const old=a&&a.items&&a.items.find(x=>x.key===steps[i]),next=b&&b.items&&b.items.find(x=>x.key===steps[i]);
        if(!next)break;
        if(!old || i===steps.length-1){
          const path=steps.slice(0,i+1),key=path.join('.');
          if(!seen.has(key)){seen.add(key);patches.push({path,tag:next.tag,header:fresh.subarray(next._span[0],next._valueSpan[0]),data:fresh.subarray(next._valueSpan[0],next._valueSpan[1])});}
          break;
        }
        a=old.value;b=next.value;
      }
    }
    return patches;
  }

  function createAbrV6Builder(items, optsFromArgs) {
    if (!items || !items.length) throw new Error('没有可写入 ABR 的笔刷');
    const valid = [];
    for (const it of items) {
      if ((it.computedMain && it.noSample) ||
          (it.w && it.h && it.gray && it.gray.length === it.w * it.h)) valid.push(it);
    }
    if (!valid.length) throw new Error('没有有效的笔尖像素');

    const reservedUuids = new Set();
    valid.forEach(function (it) {
      if (it.uuid) reservedUuids.add(it.uuid.toLowerCase());
      if (it.rawSample && it.rawPreset) reservedUuids.add(util.utf8Decode(it.rawSample.subarray(1, 37)).toLowerCase());
      (it.keepSampleUuids || []).forEach(function (id) { reservedUuids.add(String(id).toLowerCase()); });
    });
    function allocateUuid() {
      let id;
      do { id = _makeUuid(); } while (reservedUuids.has(id));
      reservedUuids.add(id); return id;
    }

    const sampParts = [];
    /* 【第287轮 R270-02】同 uuid 的采样条目在源里只有一份（多支 preset 共用同一笔尖），
       这里按 uuid 去重，避免把同一份笔尖写 2~N 次（个人用.abr 实测重复 180 条 / 42.8MB）。 */
    const sampledUuids = new Set();
    const presets = [];
    let sampBlock = null;
    const presetObjs = [];

    function encodeSample(idx) {
      const it = valid[idx];
      const uuid = it.uuid || (it.rawSample && it.rawPreset ? util.utf8Decode(it.rawSample.subarray(1, 37)) : allocateUuid());
      /* 【第287轮 R270-02】源 preset 走 patch 路径、而源本身**没有** samp 条目时，不要凭空合成一条位图样本。
       * 典型的 computedBrush（PS「计算画笔」，如 个人用.abr 的 22 支「尖角」）：源里 desc 是 computedBrush、
       * 没有 sampledData 引用，samp 里也没有它的条目；我们按 tip 合成一条 500×500 灰度图，实测让样本从
       * 0B 涨到 250KB 量级（整包 41396B → 258056B），而这条样本**没有任何 desc 指向它**，纯属死重。
       * 判据由 convert.js 给出（noSample = 保留原 preset + 源无 rawSample + 笔尖未改），这里只管照办。 */
      // 计算主笔只跳过自己的采样；明确替换的副笔位图仍需写出。
      // 原样样本：直接复用源 ABR 的采样条目字节（只重算长度派生字段），
      // 用于“部分导出也保留 PS 原版特性”
      const sampleKey = String(uuid).toLowerCase();
      if (it.noSample || sampledUuids.has(sampleKey)) {
        /* 无主采样，或此 uuid 已经写入。 */
      } else if (it.rawSample && it.rawSample.length > 320) {
        const body = new Uint8Array(it.rawSample);
        const entryLenRaw = body.length;
        // Raw descriptors refer to the original UUID. Keep sample headers byte
        // for byte, including legacy layouts; rewriting v6 offsets corrupts them.
        const padRaw = ((entryLenRaw + 3) & ~3) - entryLenRaw;
        sampParts.push(util.concat([_u32be(entryLenRaw), body, new Uint8Array(padRaw)]));
        sampledUuids.add(sampleKey);
      } else {
      let gray = it.gray;
      if (it.flipY) {
        const gw = it.w, gh = it.h, tmp = new Uint8Array(gray.length);
        for (let y = 0; y < gh; y++) tmp.set(gray.subarray((gh - 1 - y) * gw, (gh - y) * gw), y * gw);
        gray = tmp;
      }
      const useRle = !!it.rle;
      const pixelData = useRle ? rleEncode(gray, it.w, it.h) : gray;
      // The VM array ends with two absent-channel u32 flags. Without these
      // eight bytes PS rejects new UUIDs, while cached UUIDs can mask the bug.
      const entryLen = 301 + 19 + pixelData.length + 8; // unpadded body length
      // 301-byte sampled-brush header, byte-compatible with Photoshop's own exports.
      // Verified field layout (offsets inside the 301-byte header):
      //   0='$', 1..37=uuid, 38=0x01, 44=0x03,
      //   45=u32(len-49), 49/53/57/61=rect(top,left,bottom,right),
      //   65=u32(0x38), 289=u32(1), 293=u32(len-305), 300=0x08
      const head = new Uint8Array(301);
      head[0] = 0x24; // '$'
      const ub = util.utf8Encode(uuid);
      head.set(ub.subarray(0, 36), 1);
      head[38] = 0x01;
      head[44] = 0x03;
      head.set(_u32be(entryLen - 49), 45);
      head.set(_i32be(0), 49);      // top
      head.set(_i32be(0), 53);      // left
      head.set(_i32be(it.h), 57);   // bottom
      head.set(_i32be(it.w), 61);   // right
      head.set(_u32be(0x38), 65);
      head.set(_u32be(1), 289);
      head.set(_u32be(entryLen - 305), 293);
      head[300] = 0x08;
      const rect = util.concat([
        _i32be(0), _i32be(0), _i32be(it.h), _i32be(it.w),
        _u16be(8), new Uint8Array([useRle ? 1 : 0])
      ]);
      // Length field stays UNPADDED (like real PS files); the reader rounds up to 4.
      const body = util.concat([head, rect, pixelData, new Uint8Array(8)]);
      const padLen = ((body.length + 3) & ~3) - body.length;
      sampParts.push(util.concat([_u32be(entryLen), body, new Uint8Array(padLen)]));
      sampledUuids.add(sampleKey);
      }
      if (it.dualOn !== false && it.dualGray && it.dualW && it.dualH && it.dualUuid) {
        const dualUuid = allocateUuid();
        it._dualUuidResolved = dualUuid;
        const dUseRle = !!it.rle;
        const dPixels = dUseRle ? rleEncode(it.dualGray, it.dualW, it.dualH) : it.dualGray;
        const dh = new Uint8Array(301);
        dh[0] = 0x24;
        dh.set(util.utf8Encode(dualUuid).subarray(0, 36), 1);
        dh[38] = 0x01; dh[44] = 0x03;
        const dEntryLen = 301 + 19 + dPixels.length + 8;
        dh.set(_u32be(dEntryLen - 49), 45);
        dh.set(_i32be(0), 49); dh.set(_i32be(0), 53);
        dh.set(_i32be(it.dualH), 57); dh.set(_i32be(it.dualW), 61);
        dh.set(_u32be(0x38), 65);
        dh.set(_u32be(1), 289);
        dh.set(_u32be(dEntryLen - 305), 293);
        dh[300] = 0x08;
        const dRect = util.concat([_i32be(0), _i32be(0), _i32be(it.dualH), _i32be(it.dualW), _u16be(8), new Uint8Array([dUseRle ? 1 : 0])]);
        const dBody = util.concat([dh, dRect, dPixels, new Uint8Array(8)]);
        const dPad = ((dBody.length + 3) & ~3) - dBody.length;
        sampParts.push(util.concat([_u32be(dEntryLen), dBody, new Uint8Array(dPad)]));
      }
      presets.push({ it, uuid });
    }

    function finishSamples() {
      // 需要时补齐源文件里"被引用到的"其它采样（dualBrush 的第二个笔尖等）
      const seenUuid = {};
      for (const it of valid) {
        const b = it.rawSample;
        if (b && b.length >= 37) seenUuid[String.fromCharCode.apply(null, b.subarray(1, 37)).toLowerCase()] = true;
      }
      for (const it of valid) {
        const uuids = it.keepSampleUuids || [];
        const map = it.sampleMap || null;
        for (const u of uuids) {
          if (!u || !map) continue;
          const key = String(u).toLowerCase();
          if (seenUuid[key]) continue;
          const body = map.get(key);
          if (!body || body.length < 320) continue;
          seenUuid[key] = true;
          const copy = new Uint8Array(body);
          const pad3 = ((copy.length + 3) & ~3) - copy.length;
          sampParts.push(util.concat([_u32be(copy.length), copy, new Uint8Array(pad3)]));
        }
      }
      const sampData = util.concat(sampParts);
      sampBlock = _block8('samp', sampData);
    }

    // descriptor block
    function encodePreset(idx) {
      const p = presets[idx];
      const it = p.it;
      if (it.rawPreset && !(it.rawPatchPaths && it.rawPatchPaths.length)) {
        presetObjs.push(util.concat([_ascii4('Objc'), new Uint8Array(it.rawPreset)]));
        return;
      }
      const diameter = it.sizePx || Math.max(it.w, it.h);
      // sampledBrush + sampledData is what makes Photoshop use the actual
      // bitmap tip (a computedBrush preset paints a plain round dab instead).
      const computed = it.computedMain;
      const nativeProjection = it.nativeAbrBrushProjection === true;
      const tipFields = [
        _descItem('Dmtr', 'UntF', _descUntF('#Pxl', diameter)),
        _descItem('Angl', 'UntF', _descUntF('#Ang', it.angle || 0)),
        _descItem('Rndn', 'UntF', _descUntF('#Prc', it.roundness === undefined ? 100 : it.roundness)),
        // Hrdn 只属于计算笔尖；采样笔尖的边缘软硬已经由图像承担。
        computed ? _descItem('Hrdn', 'UntF', _descUntF('#Prc', it.hardness * 100))
          : _descItem('Nm  ', 'TEXT', _descText(it.name || '')),
        // PS 对 Spcn=0 的处理等于「间距关闭」：描边只在路径锚点盖章、实画断续。
        // 默认钳位 1–1000%；allowSubOneSpacing=true（如 CSP/优动漫）保留 0.01–1000%（≤0 仍钳到 1%）。
        _descItem('Spcn', 'UntF', _descUntF('#Prc', clampAbrSpacing(it.spacingPct, !!(optsFromArgs && optsFromArgs.allowSubOneSpacing)))),
        _descItem('Intr', 'bool', _descBool(computed ? computed.interpolate : it.nativeAbrMainInterpolate !== false)),
        _descItem('flipX', 'bool', _descBool(!!it.brushFlipX)),
        _descItem('flipY', 'bool', _descBool(!!it.brushFlipY))
      ];
      if (!computed) tipFields.push(_descItem('sampledData', 'TEXT', _descText(p.uuid)));
      const inner = _descObjc('', computed ? 'computedBrush' : 'sampledBrush', tipFields);
      // Preset item set/order copied from real Photoshop exports: PS silently falls back
      // to a computed brush when dualBrush / brushGroup / useColorDynamics ... are missing.
      const presetItems = [
        _descItem('Nm  ', 'TEXT', _descText(it.name || '')),
        _descItem('Brsh', 'Objc', inner),
        // 投影需要形状动态的总开关，不是压感尺寸或其他动态轴。
        _descItem('useTipDynamics', 'bool', _descBool(!!(nativeProjection || it.pressureSize || it.dynamicsControlSize || it.dynamicsControlAngle || it.dynamicsControlRoundness || it.sizeJitterPct || it.angleJitterDeg || it.roundnessJitterPct || it.tiltJitterPct || it.flipXJitter || it.flipYJitter)))
      ];
      const brv = (bVTy, jitter, mnm, parameter) => _descObjc('', 'brVr', [
        _descItem('bVTy', 'long', _u32be(bVTy)),
        _descItem('fStp', 'long', _u32be(it.dynamicsFadeSteps && it.dynamicsFadeSteps[parameter] !== undefined
          ? Math.max(0, Math.min(2147483647, Math.round(it.dynamicsFadeSteps[parameter]))) : 25)),
        // Photoshop 用双精度百分比。跨格式时过早取整会关掉低于 0.5% 的抖动。
        _descItem('jitter', 'UntF', _descUntF('#Prc', Number.isFinite(jitter) ? jitter : 0)),
        _descItem('Mnm ', 'UntF', _descUntF('#Prc', Math.round(mnm || 0)))
      ]);
      const sizeJitter = Math.max(0, Math.min(100, it.sizeJitterPct || 0));
      const sizeControl = it.dynamicsControlSize == null ? (it.pressureSize ? 2 : 0) : ctlNum(it.dynamicsControlSize);
      const paintControl = it.dynamicsControlOpacity == null ? (it.pressureOpacity ? 2 : 0) : ctlNum(it.dynamicsControlOpacity);
      const opacityControl = it.adobeMyPaintSmudge ? 0 : paintControl;
      const flowControl = it.adobeMyPaintSmudge && paintControl === 2 ? 2 : ctlNum(it.dynamicsControlFlow);
      {
        const minD = Math.round(Math.max(0, Math.min(100, (it.minSizeRatio === undefined ? 0.1 : it.minSizeRatio) * 100)));
        presetItems.push(_descItem('minimumDiameter', 'UntF', _descUntF('#Prc', minD)));
        presetItems.push(_descItem('szVr', 'Objc', brv(sizeControl, sizeJitter, 0, 'size')));
      }
      if (sizeControl || sizeJitter > 0 || it.dynamicsControlRoundness || it.roundnessJitterPct || it.rawPreset)
        presetItems.push(_descItem('minimumRoundness', 'UntF', _descUntF('#Prc', it.minRoundnessRatio === undefined ? 25 : Math.max(0, Math.min(100, it.minRoundnessRatio * 100)))));
      if ((it.angleJitterDeg || 0) > 0 || it.dynamicsControlAngle || it.rawPreset) {
        presetItems.push(_descItem('angleDynamics', 'Objc', brv(ctlNum(it.dynamicsControlAngle), it.angleJitterDeg, 0, 'angle')));
      }
      if ((it.roundnessJitterPct || 0) > 0 || it.dynamicsControlRoundness || it.rawPreset) {
        presetItems.push(_descItem('roundnessDynamics', 'Objc', brv(ctlNum(it.dynamicsControlRoundness), it.roundnessJitterPct, 0, 'roundness')));
      }
      if ((it.tiltJitterPct || 0) > 0 || it.rawPreset) {
        presetItems.push(_descItem('ttlVr', 'Objc', brv(3, it.tiltJitterPct, 0, 'tilt')));
      }
      if (it.scatterOn || (it.scatterCount || 1) > 1 || it.dynamicsControlScatter || it.dynamicsControlCount || it.countJitterPct || it.rawPreset) {
        const scatterEnabled = it.scatterOn === false
          ? false
          : !!(it.scatterOn || (it.scatterCount || 1) > 1 || it.dynamicsControlScatter || it.dynamicsControlCount || it.countJitterPct);
        presetItems.push(_descItem('useScatter', 'bool', _descBool(scatterEnabled)));
        presetItems.push(_descItem('Cnt ', 'doub', _doube(it.scatterCount || 1)));
        presetItems.push(_descItem('bothAxes', 'bool', _descBool(!!it.scatterBothAxes)));
        presetItems.push(_descItem('scatterDynamics', 'Objc', brv(ctlNum(it.dynamicsControlScatter), it.scatterPct || 0, 0, 'scatter')));
        presetItems.push(_descItem('countDynamics', 'Objc', brv(ctlNum(it.dynamicsControlCount), it.countJitterPct || 0, 0, 'count')));
      }
      {
        presetItems.push(_descItem('opVr', 'Objc', brv(opacityControl, it.opacityJitterPct, (it.minOpacityRatio === undefined ? 0.25 : it.minOpacityRatio) * 100, 'opacity')));
      }
      if (flowControl || it.flowJitterPct || it.rawPreset || it.abrMinFlowRatio !== undefined) {
        const floor = Number.isFinite(it.abrMinFlowRatio) ? Math.max(0, Math.min(1, it.abrMinFlowRatio)) : 0;
        presetItems.push(_descItem('prVr', 'Objc', brv(flowControl, it.flowJitterPct, floor * 100, 'flow')));
      }
      const minDepthPct = Math.round(Math.max(0, Math.min(100, (it.grainDepthMinimum === undefined ? 0 : it.grainDepthMinimum) * 100)));
      const depthJitterPct = Math.round(Math.max(0, Math.min(100, (it.grainDepthJitter || 0) * 100)));
      const depthControl = ctlNum(it.dynamicsControlTextureDepth);
      const texDepthDynObjc = brv(depthControl, depthJitterPct, 0, 'textureDepth');
      const texBrightVal = Math.max(-150, Math.min(150, Math.round(Number(it.textureBrightness) || 0)));
      const texContrastVal = Math.max(-50, Math.min(100, Math.round(Number(it.textureContrast) || 0)));
      // NaN/Infinity 经 Math.min/max 仍是 NaN，会直接编进描述符变成 #Prc NaN；先有限化再取整。
      const texDepthRaw = it.textureDepth === undefined ? 0.5 : Number(it.textureDepth);
      const texDepthPct = Math.round(Math.max(0, Math.min(1, Number.isFinite(texDepthRaw) ? texDepthRaw : 0.5)) * 100);
      const pref = (it.patternRef && it.psTexture) ? it.patternRef : null;
      const coverage = typeof it.abrTextureCoverage === 'boolean' ? it.abrTextureCoverage : undefined;
      if (pref) {
        presetItems.push(_descItem('useTexture', 'bool', _descBool(true)));
        presetItems.push(_descItem('TxtC', 'bool', _descBool(coverage ?? true)));
        presetItems.push(_descItem('interpretation', 'bool', _descBool(true)));
        presetItems.push(_descItem('textureBlendMode', 'enum', _descEnum('BlnM', blnmMode(it.textureBlendMode, 'Mltp', it.nativeAbrTextureMode))));
        presetItems.push(_descItem('textureDepth', 'UntF', _descUntF('#Prc', texDepthPct)));
        presetItems.push(_descItem('minimumDepth', 'UntF', _descUntF('#Prc', minDepthPct)));
        presetItems.push(_descItem('textureDepthDynamics', 'Objc', texDepthDynObjc));
        presetItems.push(_descItem('Txtr', 'Objc', _descObjc('', 'Ptrn', [
          _descItem('Nm  ', 'TEXT', _descText('$$$/Presets/Patterns/' + pref.name + '=' + pref.name)),
          _descItem('Idnt', 'TEXT', _descText(pref.id))
        ])));
        presetItems.push(_descItem('textureScale', 'UntF', _descUntF('#Prc', Math.round(Math.max(1, Math.min(1000, (it.textureScale === undefined ? 1 : it.textureScale) * 100)) * 100) / 100)));
        presetItems.push(_descItem('textureBrightness', 'long', _i32be(texBrightVal)));
        presetItems.push(_descItem('textureContrast', 'long', _i32be(texContrastVal)));
      } else if (it.psTexture && patternTpl) {
        presetItems.push(_descItem('useTexture', 'bool', _descBool(true)));
        presetItems.push(_descItem('TxtC', 'bool', _descBool(coverage ?? true)));
        presetItems.push(_descItem('interpretation', 'bool', _descBool(true)));
        presetItems.push(_descItem('textureBlendMode', 'enum', _descEnum('BlnM', blnmMode(it.textureBlendMode, 'Nrml', it.nativeAbrTextureMode))));
        presetItems.push(_descItem('textureDepth', 'UntF', _descUntF('#Prc', texDepthPct)));
        presetItems.push(_descItem('minimumDepth', 'UntF', _descUntF('#Prc', minDepthPct)));
        presetItems.push(_descItem('textureDepthDynamics', 'Objc', texDepthDynObjc));
        presetItems.push(_descItem('Txtr', 'Objc', _descObjc('', 'Ptrn', [
          _descItem('Nm  ', 'TEXT', _descText('$$$/Presets/Patterns/' + patternTpl.name + '=' + patternTpl.name)),
          _descItem('Idnt', 'TEXT', _descText(patternTpl.id))
        ])));
        presetItems.push(_descItem('textureScale', 'UntF', _descUntF('#Prc', Math.round(Math.max(1, Math.min(1000, (it.textureScale === undefined ? 1 : it.textureScale) * 100)) * 100) / 100)));
        presetItems.push(_descItem('textureBrightness', 'long', _i32be(texBrightVal)));
        presetItems.push(_descItem('textureContrast', 'long', _i32be(texContrastVal)));
      } else {
        presetItems.push(_descItem('useTexture', 'bool', _descBool(!!(it.rawPreset && it.textureEnabled))));
        // A native preset already owns its pattern reference. Expose fresh scalar
        // values for selected patches without regenerating or replacing Txtr.
        if (it.rawPreset) {
          presetItems.push(_descItem('textureDepth', 'UntF', _descUntF('#Prc', texDepthPct)));
          presetItems.push(_descItem('minimumDepth', 'UntF', _descUntF('#Prc', minDepthPct)));
          presetItems.push(_descItem('textureDepthDynamics', 'Objc', texDepthDynObjc));
          presetItems.push(_descItem('textureScale', 'UntF', _descUntF('#Prc', Math.round(Math.max(1, Math.min(1000, (it.textureScale === undefined ? 1 : it.textureScale) * 100)) * 100) / 100)));
          presetItems.push(_descItem('textureBrightness', 'long', _i32be(texBrightVal)));
          presetItems.push(_descItem('textureContrast', 'long', _i32be(texContrastVal)));
        }
      }
      presetItems.push(_descItem('InvT', 'bool', _descBool(!!it.textureInverted)));
      let dualObjc = null;
      if (it.rawDualObjc && it.dualOn && !it.rawDualChanged) dualObjc = it.rawDualObjc;
      // 原生关闭只给局部回写提供 useDualBrush=false；旧 UUID 不是启用信号。
      // 兼容重建则不保留未写入 samp 的副尖引用。
      else if (it.dualOn !== false && (it.dualUuid || it.computedDual)) {
        dualObjc = buildDualObjc(Object.assign({}, it.dualInfo || {}, {
          computedDual: it.computedDual,
          sampledInterpolate: it.nativeAbrDualInterpolate,
          adobeDualBlendCodes: it.adobeDualBlendCodes,
          uuid: it._dualUuidResolved || it.dualUuid,
          name: it.dualName, diameter: it.dualDiameter || (it.dualInfo && it.dualInfo.diameter) || it.sizePx,
          blend: it.dualBlend,
          allowSubOneSpacing: !!(optsFromArgs && optsFromArgs.allowSubOneSpacing)
        }));
      }
      if (!dualObjc && it.rawPreset && it.rawDualObjc && it.dualOn && it.dualInfo && Number.isFinite(it.dualInfo.hardness)) {
        dualObjc = patchComputedDual(it, !!(optsFromArgs && optsFromArgs.allowSubOneSpacing));
      }
      presetItems.push(
        _descItem('dualBrush', 'Objc', dualObjc ||
          _descObjc('', 'dualBrush', [_descItem('useDualBrush', 'bool', _descBool(false))])),
        _descItem('brushGroup', 'Objc', _descObjc('', 'brushGroup', [
          _descItem('useBrushGroup', 'bool', _descBool(false))
        ])),
        _descItem('usePaintDynamics', 'bool', _descBool(!!(opacityControl || it.opacityJitterPct || flowControl || it.flowJitterPct))),
        _descItem('useColorDynamics', 'bool', _descBool(!!it.colorDynamicsOn)),
        _descItem('Wtdg', 'bool', _descBool(!!(it.wetEdgesOn || (it.wetEdgesAmount && it.wetEdgesAmount > 0)))),
        _descItem('Nose', 'bool', _descBool(!!it.noise)),
        _descItem('Rpt ', 'bool', _descBool(!!it.buildUp)),
        _descItem('useBrushSize', 'bool', _descBool(it.nativeAbrUseBrushSize === true)),
        _descItem('useBrushPose', 'bool', _descBool(!!it.poseOn))
      );
      if (it.poseOn) {
        presetItems.push(_descItem('overridePoseAngle', 'bool', _descBool(!!it.poseOverrideAngle)));
        presetItems.push(_descItem('overridePoseTiltX', 'bool', _descBool(!!it.poseOverrideTiltX)));
        presetItems.push(_descItem('overridePoseTiltY', 'bool', _descBool(!!it.poseOverrideTiltY)));
        presetItems.push(_descItem('overridePosePressure', 'bool', _descBool(!!it.poseOverridePressure)));
        const pv = function (v, d) { return Math.round(Math.max(0, Math.min(100, (v === undefined ? d : v)))); };
        // pose 角度/倾斜是带符号整度数：long 必须写完整 32 位，不能单字节钳位。
        const long32 = function (v) { const n = Math.round(v || 0) | 0; return new Uint8Array([(n >> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255]); };
        presetItems.push(_descItem('brushPosePressure', 'UntF', _descUntF('#Prc', pv(it.posePressure, 50))));
        presetItems.push(_descItem('brushPoseTiltX', 'long', long32(it.poseTiltX)));
        presetItems.push(_descItem('brushPoseTiltY', 'long', long32(it.poseTiltY)));
        presetItems.push(_descItem('brushPoseAngle', 'long', long32(((Math.round(it.poseAngle || 0) % 360) + 360) % 360)));
      }
      if (it.wetnessDynamics) presetItems.push(_descItem('wtVr', 'Objc', brv(0, it.wetnessDynamics, 0)));
      if (it.mixDynamics) presetItems.push(_descItem('mxVr', 'Objc', brv(0, it.mixDynamics, 0)));
      if (it.colorDynamicsOn) {
        const prc = function (v) { return Math.round(Math.max(0, Math.min(100, (v || 0) * 100))); };
        presetItems.push(_descItem('clVr', 'Objc', brv(ctlNum(it.dynamicsControlColor), prc(it.colorJitterFgBg), Math.round((it.colorMinRatio === undefined ? 0 : it.colorMinRatio) * 100), 'color')));
        presetItems.push(_descItem('H   ', 'UntF', _descUntF('#Prc', prc(it.colorJitterHue))));
        presetItems.push(_descItem('Strt', 'UntF', _descUntF('#Prc', prc(it.colorJitterSat))));
        presetItems.push(_descItem('Brgh', 'UntF', _descUntF('#Prc', prc(it.colorJitterVal))));
        // Unlike the jitter controls, Photoshop Purity is signed (-100..100).
        const purity = Number.isFinite(it.colorJitterPurity) ? it.colorJitterPurity : 0;
        const purityPct = Math.round(Math.max(-100, Math.min(100, purity * 100)));
        presetItems.push(_descItem('purity', 'UntF', _descUntF('#Prc', purityPct)));
        presetItems.push(_descItem('colorDynamicsPerTip', 'bool', _descBool(it.colorPerTip === undefined ? true : !!it.colorPerTip)));
      }
      const nativeEraser = it.adobeKritaEraser === true || it.adobeNativeEraser === true;
      const flowPct100 = it.flowPct === undefined ? 100 : Math.max(0, Math.min(100, Math.round(it.flowPct * 100)));
      const opct100 = it.opacityPct === undefined ? 100 : Math.max(0, Math.min(100, Math.round(it.opacityPct * 100)));
      const nativeSmudge = nativeSmudgeOutput(it.nativeAbrSmudgeTool, it.nativeAbrSmudgePressure, sizeControl);
      if (nativeSmudge) presetItems.push(_descItem('toolOptions', 'Objc', nativeSmudge.data));
      else if (it.nativeAbrEraserTool) presetItems.push(_descItem('toolOptions', 'Objc', it.nativeAbrEraserTool));
      else if (it.adobeMyPaintSmudge) {
        // The native SmTl descriptor uses strength and does not save a
        // paintbrush opacity or flow. Approximate strength by peak coverage.
        const strength = Math.round(opct100 * flowPct100 / 100);
        presetItems.push(_descItem('toolOptions', 'Objc', _descObjc('', 'SmTl', [
          _descItem('brushPreset', 'bool', _descBool(true)),
          _descItem('Md  ', 'enum', _descEnum('BlnM', 'Nrml')),
          _descItem('Prs ', 'long', _u32be(strength)),
          _descItem('SmdF', 'bool', _descBool(false)),
          _descItem('SmdS', 'bool', _descBool(false)),
          _descItem('szVr', 'Objc', brv(sizeControl, sizeJitter, 0, 'size')),
          _descItem('prVr', 'Objc', brv(flowControl, it.flowJitterPct, 0, 'flow')),
          _descItem('smoothing', 'bool', _descBool(it.smoothingStrength > 0)),
          _descItem('usePressureOverridesSize', 'bool', _descBool(false)),
          _descItem('usePressureOverridesOpacity', 'bool', _descBool(false)),
          _descItem('useLegacy', 'bool', _descBool(false))
        ])));
      }
      // Explicit 100% also matters for a paintbrush: otherwise selecting this
      // preset inherits the user's previous tool flow/opacity in Photoshop.
      else {
        // 平滑：Procreate streamline → PS「平滑」百分比。真实 PS 导出（个人用.abr 实测）
        // 的 toolOptions 结构 = brushPreset + flow + Smoo(long %) + Md(enum) + Opct(long %)，
        // Photoshop 原档可同时保存两个不同刻度，且现代开关独立于两份数值。
        const smoothPct = Math.round(Math.max(0, Math.min(1, it.smoothingStrength === undefined ? 0 : it.smoothingStrength)) * 100);
        const nativeSmoothing = it.nativeAbrToolSmoothing?.legacy === smoothPct ? it.nativeAbrToolSmoothing : undefined;
        const toolMdCode = (!nativeEraser && typeof it.abrCanvasBlend === 'string' && it.abrCanvasBlend) ? it.abrCanvasBlend : 'Nrml';
        const toolItems = [
          _descItem('brushPreset', 'bool', _descBool(true)),
          // 'flow' is a four-letter stringID, not a legacy charID.
          _descItem('flow', 'long', new Uint8Array([0, 0, 0, flowPct100]), true),
          _descItem('Smoo', 'long', new Uint8Array([0, 0, 0, smoothPct])),
          _descItem('Md  ', 'enum', _descEnum('BlnM', toolMdCode)),
          _descItem('Opct', 'long', new Uint8Array([0, 0, 0, opct100]))
        ];
        if (nativeSmoothing || smoothPct > 0) {
          toolItems.push(
            _descItem('smoothing', 'bool', _descBool(nativeSmoothing?.enabled ?? true)),
            _descItem('smoothingValue', 'doub', _doube(nativeSmoothing?.value ?? smoothPct)),
            _descItem('smoothingRadiusMode', 'bool', _descBool(nativeSmoothing?.radiusMode ?? false)),
            _descItem('smoothingCatchup', 'bool', _descBool(nativeSmoothing?.catchup ?? true)),
            _descItem('smoothingCatchupAtEnd', 'bool', _descBool(nativeSmoothing?.catchupAtEnd ?? false)),
            _descItem('smoothingZoomCompensation', 'bool', _descBool(nativeSmoothing?.zoomCompensation ?? true))
          );
        }
        if (!nativeSmoothing && smoothPct === 0 && it.nativeAbrToolSmoothing?.onlySwitch) {
          toolItems.push(_descItem('smoothing', 'bool', _descBool(it.nativeAbrToolSmoothing.enabled)));
        }
        if (nativeEraser) {
          const paintMode = toolItems.findIndex(item => util.ascii(item, 4, 4) === 'Md  ');
          if (paintMode >= 0) toolItems.splice(paintMode, 1);
          // Adobe's native Eraser Chiseled/Pencil presets: regular brush
          // eraser mode (ErsB=1), not the magic eraser, with no pressure overrides.
          toolItems.push(
            _descItem('ErsB', 'long', _u32be(1)),
            _descItem('MgcE', 'bool', _descBool(false)),
            _descItem('useLegacy', 'bool', _descBool(false)),
            _descItem('usePressureOverridesSize', 'bool', _descBool(false)),
            _descItem('usePressureOverridesOpacity', 'bool', _descBool(false)),
            _descItem('pressureSmoothing', 'bool', _descBool(false))
          );
        }
        presetItems.push(_descItem('toolOptions', 'Objc', _descObjc('', nativeEraser ? 'ErTl' : 'PbTl', toolItems)));
      }
      /* 为兼容画世界等第三方 ABR 读取器统一补齐默认值。
         PS 原生可省略未启用项；补齐时必须保留已有参数，且 brVr 必须完整。
         空 brVr 虽能自解析，却会令 Photoshop 2026 导入报「程序错误」。 */
      {
        // Items are encoded Uint8Arrays, not {key, ...} objects. Read the
        // encoded ID so defaults cannot overwrite active texture/dynamic fields.
        const have = new Set(presetItems.map(function (x) {
          const n = new DataView(x.buffer, x.byteOffset, x.byteLength).getUint32(0, false) || 4;
          return String.fromCharCode.apply(null, x.subarray(4, 4 + n));
        }));
        const addDefault = function (key, tag, data) {
          if (have.has(key)) return;
          have.add(key);
          presetItems.push(_descItem(key, tag, data));
        };
        // Photoshop rejects empty brVr objects even when their feature is off.
        // Keep the complete neutral schema required by PS and third-party readers.
        const neutralVariation = brv(0, 0, 0);
        addDefault('flipX', 'bool', _descBool(!!it.flipXJitter));
        addDefault('flipY', 'bool', _descBool(!!it.flipYJitter));
        addDefault('brushProjection', 'bool', _descBool(nativeProjection));
        addDefault('tiltScale', 'UntF', _descUntF('#Prc', sizeControl === 3 && Number.isFinite(it.nativeAbrTiltScale) &&
          it.nativeAbrTiltScale >= 0 ? it.nativeAbrTiltScale : 200));
        addDefault('useScatter', 'bool', _descBool(false));
        addDefault('TxtC', 'bool', _descBool(coverage ?? false));
        addDefault('interpretation', 'bool', _descBool(false));
        addDefault('textureBlendMode', 'enum', _descEnum('BlnM', blnmMode(it.textureBlendMode, 'Ovrl', it.nativeAbrTextureMode)));
        addDefault('textureDepth', 'UntF', _descUntF('#Prc', 100));
        addDefault('minimumDepth', 'UntF', _descUntF('#Prc', minDepthPct));
        addDefault('textureDepthDynamics', 'Objc', texDepthDynObjc);
        addDefault('Txtr', 'Objc', _descObjc('', 'Ptrn', []));
        addDefault('textureScale', 'UntF', _descUntF('#Prc', 32));
        addDefault('textureBrightness', 'long', _i32be(texBrightVal));
        addDefault('textureContrast', 'long', _i32be(texContrastVal));
        addDefault('prVr', 'Objc', neutralVariation);
        addDefault('wtVr', 'Objc', neutralVariation);
        addDefault('mxVr', 'Objc', neutralVariation);
        addDefault('clVr', 'Objc', neutralVariation);
        addDefault('H   ', 'UntF', _descUntF('#Prc', 0));
        addDefault('Strt', 'UntF', _descUntF('#Prc', 0));
        addDefault('Brgh', 'UntF', _descUntF('#Prc', 0));
        addDefault('purity', 'UntF', _descUntF('#Prc', 0));
        addDefault('colorDynamicsPerTip', 'bool', _descBool(false));
      }
      const preset = _descObjc('', 'brushPreset', presetItems);
      if(it.rawPreset){
        const patches=patchesFromFresh(it.rawPreset,preset,it.rawPatchPaths,it.textureBlendMode,it.nativeAbrTextureMode);
        patches.push(...computedDualScatterPatches(it));
        if (nativeSmudge?.changed) patches.push({path:['toolOptions'], tag:'Objc', data:nativeSmudge.data});
        if(it.mainTipChanged && desc.getItem(desc.readDescriptor(it.rawPreset),'sampledData')!==undefined)
          patches.push({path:['sampledData'],tag:'TEXT',data:_descText(p.uuid)});
        presetObjs.push(util.concat([_ascii4('Objc'),desc.patchDescriptor(it.rawPreset,patches)]));
      }else presetObjs.push(util.concat([_ascii4('Objc'), preset]));
    }

    function finishContainer() {
      const descItems = util.concat([
        _descItem('Brsh', 'VlLs', util.concat([_u32be(presetObjs.length)].concat(presetObjs)))
      ]);
      // root: format version 16, "1" header variant, empty class name, class id 'null'
      const descData = util.concat([
        _u32be(16),
        _u32be(1),
        _u16be(0),
        _u32be(0),
        _ascii4('null'),
        _u32be(1),
        descItems
      ]);
      const descBlock = _block8('desc', descData);
      // 源 ABR 有纹理图案时，原样带上 patt 块（否则描述符里的 Txtr 引用会悬空）
      // 外部 patternRef 只影响对应笔刷；同包里其他笔刷仍可能引用生成图案。
      const wantTex = valid.some(function (it) { return it.psTexture && !it.patternRef; });
      // 优先级：源文件自带的图案块（描述符里的 Txtr 引用能对得上）> 自己生成的 256×256 颗粒图案
      let pattData = null;
      const srcPatt = (optsFromArgs && optsFromArgs.patternBlock) ||
        (valid[0] && valid[0]._pattBlock) || null;
      const recList = (optsFromArgs && optsFromArgs.patternRecords) || null;
      if (recList && recList.length) {
        let total2 = 0;
        for (const r of recList) total2 += r.data.length;
        const merged = new Uint8Array(total2);
        let off = 0;
        for (const r of recList) { merged.set(r.data, off); off += r.data.length; }
        pattData = merged;
      } else if (srcPatt) pattData = new Uint8Array(srcPatt);
      if (!pattData && wantTex) {
        const rec = buildPatternRecord(11);
        if (rec) pattData = rec;
      }
      // Procreate on iPad requires this section even for an untextured
      // sampled ABR. A zero length matches Adobe's empty pattern table
      // without adding records or enabling any texture.
      const pattBlock = _block8('patt', pattData || new Uint8Array(0));

      // Keep descriptor order. Close just the changed suffix before
      // starting a sibling, returning to an ancestor or reaching the root.
      const groups = (optsFromArgs && optsFromArgs.groups) || [];
      let hierItems = null;
      if (groups.length) {
        const toks = [];
        let open = [], total = 0;
        function moveTo(path) {
          let common = 0;
          while (common < open.length && common < path.length && open[common] === path[common]) common++;
          for (let i = open.length; i > common; i--) toks.push(_descObjc('', 'groupEnd', []));
          for (let i = common; i < path.length; i++)
            toks.push(_descObjc('', 'Grup', [_descItem('Nm  ', 'TEXT', _descText(path[i]))]));
          open = path;
        }
        for (const g of groups) {
          const path = Array.isArray(g.groupPath) ? g.groupPath : (g.name ? [String(g.name)] : []);
          if (path.length > MAX_GROUP_DEPTH || path.some(n => typeof n !== 'string' || !n))
            throw new Error('ABR 分组名缺失或层级过深');
          if (!Number.isInteger(g.count) || g.count < 0 || total + g.count > presetObjs.length)
            throw new Error('ABR 分组与笔刷数量不符');
          moveTo(path);
          for (let i = 0; i < g.count; i++) toks.push(_descObjc('', 'preset', []));
          total += g.count;
        }
        moveTo([]);
        if (total !== presetObjs.length) throw new Error('ABR 分组与笔刷数量不符');
        if (toks.length > total) {
          hierItems = util.concat([_u32be(toks.length)].concat(toks.map(function (t) {
            return util.concat([_ascii4('Objc'), t]);
          })));
        }
      }
      /* 【第287轮 R270-02】没有具名分组时不写 phry 段。以前无条件写一条 43B 的空 hierarchy，
       * 而源 ABR（如 星空笔刷.abr）里压根没有 phry —— 「改一个尺寸」导出的包就凭空多一段容器结构。
       * 空 hierarchy 和「完全没有 phry」在 PS 里都是「未分组」，写它没有收益。 */
      const phryBlock = hierItems ? _block8('phry', util.concat([
        _u32be(16), _u32be(1), _u16be(0), _u32be(0), _ascii4('null'), _u32be(1),
        _descItem('hierarchy', 'VlLs', hierItems)
      ])) : new Uint8Array(0);
      return util.concat([_u16be(6), _u16be(2), sampBlock, pattBlock, descBlock, phryBlock]);
    }

    return { valid, presets, encodeSample, finishSamples, encodePreset, finishContainer };
  }

  function writeAbrV6(items, optsFromArgs) {
    const b = createAbrV6Builder(items, optsFromArgs);
    for (let i = 0; i < b.valid.length; i++) b.encodeSample(i);
    b.finishSamples();
    for (let i = 0; i < b.presets.length; i++) b.encodePreset(i);
    return b.finishContainer();
  }

  /* 【第304轮】可取消的异步 ABR v6 容器写出：与 writeAbrV6 共用 createAbrV6Builder，
     逐字节一致；在 samp 编码、desc 编码与最终合包各阶段定期让出线程并检查 shouldAbort，
     解决 500+ 支大包最后写容器数秒不可中断的问题。 */
  async function writeAbrV6Async(items, optsFromArgs, hooks) {
    hooks = hooks || {};
    const tick = hooks.yieldTick || function () { return new Promise(function (r) { setTimeout(r, 0); }); };
    const checkAbort = function () {
      if (hooks.shouldAbort && hooks.shouldAbort()) {
        const err = new Error('已取消');
        err.code = 'ABORTED';
        throw err;
      }
    };
    checkAbort();
    const b = createAbrV6Builder(items, optsFromArgs);
    for (let i = 0; i < b.valid.length; i++) {
      checkAbort();
      if (i > 0 && ((i & 3) === 0 || (!b.valid[i].rawSample && !b.valid[i].noSample))) {
        await tick();
        checkAbort();
      }
      b.encodeSample(i);
    }
    checkAbort();
    await tick();
    checkAbort();
    b.finishSamples();
    for (let i = 0; i < b.presets.length; i++) {
      checkAbort();
      if (i > 0 && (i & 7) === 0) {
        await tick();
        checkAbort();
      }
      b.encodePreset(i);
    }
    checkAbort();
    await tick();
    checkAbort();
    return b.finishContainer();
  }

  function buildPatternFile() {
    const rec = buildPatternRecord(11);
    if (!rec) return null;
    return new Uint8Array(rec);
  }

  const api = { isAbr, parse, parseAsync, parseBlobAsync, wrapGroupPrefix, parseSampBlock, rleEncode, writeAbr, writeAbrV6, writeAbrV6Async, buildPatternFile, splitPatternBlock, maskFromRGBA };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { abr: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
