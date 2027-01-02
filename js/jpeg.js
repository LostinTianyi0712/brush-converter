/* JPEG 笔尖及纹理解码：8 位顺序和 Huffman 渐进。
 * 顺序 JPEG 沿用原算法；SOF2 走有扫描/内存上限的纯 JS 路径。
 * 算术编码不支持，由调用方回退。
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';

  const ZIGZAG = new Int32Array([
    0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
    12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
    35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
    58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63
  ]);

  const COS = new Float32Array(64);
  for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) COS[u * 8 + x] = (u === 0 ? Math.SQRT1_2 : 1) * Math.cos((2 * x + 1) * u * Math.PI / 16) / 2;

  function isJpeg(bytes) { return bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8; }

  function decode(bytes) {
    if (!isJpeg(bytes)) throw new Error('不是 JPEG');
    let p = 2;
    const qt = [], dcT = [], acT = [];
    let frame = null, adobe = null, restartInterval = 0, sosOff = -1, sosTables = null;

    function u16() { const v = (bytes[p] << 8) | bytes[p + 1]; p += 2; return v; }

    while (p < bytes.length - 1) {
      if (bytes[p] !== 0xff) { p++; continue; }
      const m = bytes[p + 1];
      p += 2;
      if (m === 0x00 || m === 0xff) { p--; continue; }
      if (m === 0xd8 || m === 0xd9) continue;
      if (m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue;
      if (p + 2 > bytes.length) throw new Error('JPEG 段截断');
      const len = u16();
      const end = p + len - 2;
      if (len < 2 || end > bytes.length) throw new Error('JPEG 段长度异常');
      if (m === 0xdb) {
        while (p < end) {
          const pq = bytes[p] >> 4, tq = bytes[p] & 15; p++;
          if (p + (pq ? 128 : 64) > end) throw new Error('JPEG 量化表截断');
          const z = new Uint16Array(64);
          for (let i = 0; i < 64; i++) z[i] = pq ? u16() : bytes[p++];
          const t = new Uint16Array(64);
          for (let i = 0; i < 64; i++) t[ZIGZAG[i]] = z[i];
          qt[tq] = t;
        }
      } else if (m === 0xc4) {
        while (p < end) {
          if (p + 17 > end) throw new Error('JPEG Huffman 表截断');
          const tc = bytes[p] >> 4, th = bytes[p] & 15; p++;
          const counts = bytes.subarray(p, p + 16); p += 16;
          let total = 0;
          for (let i = 0; i < 16; i++) total += counts[i];
          if (p + total > end) throw new Error('JPEG Huffman 表截断');
          const vals = bytes.subarray(p, p + total); p += total;
          const table = new Map();
          let code = 0, k = 0;
          for (let l = 1; l <= 16; l++) {
            for (let j = 0; j < counts[l - 1]; j++) { table.set((l << 16) | code, vals[k++]); code++; }
            code <<= 1;
          }
          if (tc === 0) dcT[th] = table; else acT[th] = table;
        }
      } else if (m === 0xc2) {
        return decodeProgressive(bytes);
      } else if (m === 0xc0 || m === 0xc1) {
        if (len < 8) throw new Error('JPEG 帧头截断');
        const prec = bytes[p++];
        if (prec !== 8) throw new Error('only 8-bit JPEG');
        const h = u16(), w = u16();
        const nc = bytes[p++];
        if (nc !== 1 && nc !== 3 && nc !== 4) throw new Error('JPEG 分量数无效: ' + nc);
        if (len !== 8 + 3 * nc) throw new Error('JPEG 帧头分量长度异常');
        const comps = [];
        for (let i = 0; i < nc; i++) { comps.push({ id: bytes[p], hs: bytes[p + 1] >> 4, vs: bytes[p + 1] & 15, tq: bytes[p + 2] }); p += 3; }
        frame = { w: w, h: h, comps: comps };
      } else if (m === 0xee) {
        if (end - p >= 12 &&
          bytes[p] === 0x41 && bytes[p + 1] === 0x64 && bytes[p + 2] === 0x6f &&
          bytes[p + 3] === 0x62 && bytes[p + 4] === 0x65 && bytes[p + 5] === 0) {
          adobe = {
            version: bytes[p + 6],
            flags0: (bytes[p + 7] << 8) | bytes[p + 8],
            flags1: (bytes[p + 9] << 8) | bytes[p + 10],
            transformCode: bytes[p + 11]
          };
        }
      } else if (m === 0xdd) {
        if (len !== 4) throw new Error('JPEG 重启间隔段无效');
        restartInterval = u16();
      } else if (m === 0xda) {
        if (len < 6) throw new Error('JPEG 扫描头截断');
        const ns = bytes[p];
        if (!ns || p + 1 + ns * 2 > end) throw new Error('JPEG 扫描头分量异常');
        let q = p + 1;
        sosTables = [];
        for (let i = 0; i < ns; i++) { sosTables.push({ id: bytes[q], td: bytes[q + 1] >> 4, ta: bytes[q + 1] & 15 }); q += 2; }
        p = end;
        sosOff = end;
        break;
      }
      p = end;
    }
    if (!frame) throw new Error('no SOF0');
    if (sosOff < 0) throw new Error('no SOS');

    const data = [];
    for (let i = sosOff; i < bytes.length; i++) {
      if (bytes[i] === 0xff) {
        let j = i + 1;
        while (j < bytes.length && bytes[j] === 0xff) j++;
        if (j >= bytes.length) break;
        const n = bytes[j];
        if (n === 0x00) { data.push(0xff); i = j; continue; }
        if (n >= 0xd0 && n <= 0xd7) { data.push(0xff, n); i = j; continue; }
        break;
      }
      data.push(bytes[i]);
    }
    const scan = new Uint8Array(data);

    let bp = 0, bitBuf = 0, bitCnt = 0;
    function readBit() {
      if (bitCnt === 0) { if (bp >= scan.length) return 1; bitBuf = scan[bp++]; bitCnt = 8; }
      bitCnt--;
      return (bitBuf >> bitCnt) & 1;
    }
    function receive(n) { let v = 0; for (let i = 0; i < n; i++) v = (v << 1) | readBit(); return v; }
    function extend(v, n) { if (n === 0) return 0; const vt = 1 << (n - 1); return v < vt ? v - (1 << n) + 1 : v; }
    function huff(t) {
      let code = 0;
      for (let l = 1; l <= 16; l++) {
        code = (code << 1) | readBit();
        const v = t.get((l << 16) | code);
        if (v !== undefined) return v;
      }
      throw new Error('bad huffman');
    }

    /* 【第196轮】采样因子与容量的硬校验（第189轮审查 P1-#2 反例：27 字节畸形 JPEG 让进程挂死）。
       hs/vs 按 JPEG 规范只能是 1..4；一旦出现 0，hmax=0 → mcusX = w/(8*0) = Infinity，
       下面的 MCU 双层循环永不收敛（或直接吃光内存）。同时给总 MCU 数设上限：
       1e6 个 MCU = 64M 像素，远超笔刷纹理实际需要的 4096x4096。 */
    let blocksPerMcu = 0;
    for (const c of frame.comps) {
      if (!(c.hs >= 1 && c.hs <= 4) || !(c.vs >= 1 && c.vs <= 4)) {
        throw new Error('JPEG 采样因子非法（须为 1..4）: ' + c.hs + 'x' + c.vs);
      }
      blocksPerMcu += c.hs * c.vs;
    }
    if (blocksPerMcu > 10) {
      throw new Error('JPEG MCU 采样超限: ' + blocksPerMcu);
    }
    if (!(frame.w > 0 && frame.h > 0) || !isFinite(frame.w) || !isFinite(frame.h)) throw new Error('JPEG 尺寸非法');
    if (frame.w * frame.h > 16 * 1024 * 1024) {
      throw new Error('JPEG 数据量超限: ' + frame.w + 'x' + frame.h);
    }
    const hmax = Math.max.apply(null, frame.comps.map(c => c.hs));
    const vmax = Math.max.apply(null, frame.comps.map(c => c.vs));
    if (!(hmax >= 1) || !(vmax >= 1)) throw new Error("JPEG 采样因子非法: " + hmax + "x" + vmax);
    const mcusX = Math.ceil(frame.w / (8 * hmax)), mcusY = Math.ceil(frame.h / (8 * vmax));
    if (!isFinite(mcusX) || !isFinite(mcusY) || mcusX * mcusY > 1000000) {
      throw new Error("JPEG 数据量超限: " + frame.w + "x" + frame.h + " (MCU " + mcusX + "x" + mcusY + ")");
    }
    const compTables = frame.comps.map((c, ci) => {
      const t = sosTables.find(x => x.id === c.id) || sosTables[ci] || { td: 0, ta: 0 };
      if (!dcT[t.td] || !acT[t.ta]) {
        throw new Error('JPEG 缺少必需的 Huffman 表 (DC=' + t.td + ', AC=' + t.ta + ')');
      }
      return t;
    });
    const planes = frame.comps.map(c => {
      const cw = Math.ceil(Math.ceil(frame.w * c.hs / hmax) / 8) * 8;
      const ch = Math.ceil(Math.ceil(frame.h * c.vs / vmax) / 8) * 8;
      return { w: cw, h: ch, data: new Uint8Array(cw * ch) };
    });
    const preds = frame.comps.map(() => 0);
    const coeff = new Int32Array(64), rowT = new Float32Array(64), blk = new Float32Array(64), out8 = new Float32Array(64);

    function decodeBlock(ci) {
      const c = frame.comps[ci];
      const t = compTables[ci];
      coeff.fill(0);
      const t0 = huff(dcT[t.td]);
      preds[ci] += t0 === 0 ? 0 : extend(receive(t0), t0);
      coeff[0] = preds[ci];
      for (let k = 1; k < 64;) {
        const rs = huff(acT[t.ta]);
        const r = rs >> 4, s = rs & 15;
        if (s === 0) { if (r === 15) { k += 16; continue; } break; }
        k += r;
        if (k > 63) break;
        coeff[ZIGZAG[k]] = extend(receive(s), s);
        k++;
      }
      const q = qt[c.tq] || new Uint16Array(64).fill(1);
      for (let i = 0; i < 64; i++) blk[i] = coeff[i] * q[i];
      for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let u = 0; u < 8; u++) sum += blk[y * 8 + u] * COS[u * 8 + x];
        rowT[y * 8 + x] = sum;
      }
      for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let v = 0; v < 8; v++) sum += rowT[v * 8 + x] * COS[v * 8 + y];
        out8[y * 8 + x] = sum + 128;
      }
      return out8;
    }

    let mcuIdx = 0;
    for (let my = 0; my < mcusY; my++) {
      for (let mx = 0; mx < mcusX; mx++) {
        if (restartInterval && mcuIdx > 0 && mcuIdx % restartInterval === 0) {
          while (bp < scan.length && !(scan[bp] === 0xff && scan[bp + 1] >= 0xd0 && scan[bp + 1] <= 0xd7)) bp++;
          bp += 2; bitCnt = 0;
          for (let i = 0; i < preds.length; i++) preds[i] = 0;
        }
        for (let ci = 0; ci < frame.comps.length; ci++) {
          const c = frame.comps[ci], pl = planes[ci];
          for (let by = 0; by < c.vs; by++) for (let bx = 0; bx < c.hs; bx++) {
            const px = decodeBlock(ci);
            const ox = (mx * c.hs + bx) * 8, oy = (my * c.vs + by) * 8;
            for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
              const gx = ox + x, gy = oy + y;
              if (gx < pl.w && gy < pl.h) pl.data[gy * pl.w + gx] = Math.max(0, Math.min(255, Math.round(px[y * 8 + x])));
            }
          }
        }
        mcuIdx++;
      }
    }

    const clamp8 = v => v < 0 ? 0 : (v > 255 ? 255 : Math.round(v));
    const out = new Uint8Array(frame.w * frame.h * 4);
    const nc = frame.comps.length;
    const colorTransform = nc === 3 ? (adobe ? adobe.transformCode !== 0 : true)
      : (nc === 4 ? (adobe ? adobe.transformCode !== 0 : false) : false);
    for (let y = 0; y < frame.h; y++) {
      for (let x = 0; x < frame.w; x++) {
        const vals = [];
        for (let ci = 0; ci < nc; ci++) {
          const c = frame.comps[ci], pl = planes[ci];
          const sx = Math.floor(x * c.hs / hmax), sy = Math.floor(y * c.vs / vmax);
          vals.push(pl.data[sy * pl.w + sx]);
        }
        let r, g, b;
        if (nc === 4) {
          let C, M, Ye, K;
          if (!colorTransform) {
            C = 255 - vals[0]; M = 255 - vals[1]; Ye = 255 - vals[2]; K = 255 - vals[3];
          } else {
            const Y = vals[0], Cb = vals[1] - 128, Cr = vals[2] - 128;
            C = clamp8(Y + 1.402 * Cr);
            M = clamp8(Y - 0.344136 * Cb - 0.714136 * Cr);
            Ye = clamp8(Y + 1.772 * Cb);
            K = 255 - vals[3];
          }
          r = 255 - clamp8(C * (1 - K / 255) + K);
          g = 255 - clamp8(M * (1 - K / 255) + K);
          b = 255 - clamp8(Ye * (1 - K / 255) + K);
        } else if (nc === 3) {
          if (!colorTransform) {
            r = vals[0]; g = vals[1]; b = vals[2];
          } else {
            const Y = vals[0], Cb = vals[1] - 128, Cr = vals[2] - 128;
            r = Y + 1.402 * Cr; g = Y - 0.344136 * Cb - 0.714136 * Cr; b = Y + 1.772 * Cb;
          }
        } else { r = g = b = vals[0]; }
        const o = (y * frame.w + x) * 4;
        out[o] = clamp8(r);
        out[o + 1] = clamp8(g);
        out[o + 2] = clamp8(b);
        out[o + 3] = 255;
      }
    }
    return { width: frame.w, height: frame.h, rgba: out };
  }

  // Progressive photos normally need several scans. Check segment sizes, scan
  // progression and the coefficient workload before allocating the buffers.
  function progressiveStream(bytes) {
    const maxPixels = 16 * 1024 * 1024;
    const u16 = i => bytes[i] * 256 + bytes[i + 1];
    const components = new Map();
    let p = 2, scans = 0, budget = 0, mcus = 0;
    let dqtMask = 0, dcHuffMask = 0, acHuffMask = 0;
    while (p < bytes.length) {
      if (bytes[p++] !== 0xff) break;
      while (bytes[p] === 0xff) p++;
      const marker = bytes[p++];
      if (marker === 0xd9) {
        if (!scans || [...components.values()].some(c => c.steps[0] < 0)) throw new Error('JPEG 渐进扫描不完整');
        if ([...components.values()].some(c => !(dqtMask & (1 << c.tq)))) throw new Error('JPEG 渐进缺少量化表');
        return bytes.subarray(0, p);
      }
      if (p + 2 > bytes.length) break;
      const len = u16(p), start = p + 2, end = p + len;
      if (len < 2 || end > bytes.length) break;
      if (marker === 0xc2) {
        if (components.size || len < 11 || bytes[start] !== 8) throw new Error('JPEG 渐进帧头无效');
        const h = u16(start + 1), w = u16(start + 3), n = bytes[start + 5];
        if (!w || !h || w > 8192 || h > 8192 || w * h > maxPixels) throw new Error('JPEG 数据量超限或尺寸无效');
        if ((n !== 1 && n !== 3 && n !== 4) || len !== 8 + 3 * n) throw new Error('JPEG 渐进分量数无效');
        let maxH = 1, maxV = 1, blocksPerMcu = 0;
        for (let q = start + 6; q < end; q += 3) {
          const id = bytes[q], hs = bytes[q + 1] >> 4, vs = bytes[q + 1] & 15, tq = bytes[q + 2];
          if (!hs || hs > 4 || !vs || vs > 4 || components.has(id) || tq > 3) {
            throw new Error('JPEG 渐进采样因子或分量无效');
          }
          maxH = Math.max(maxH, hs);
          maxV = Math.max(maxV, vs);
          blocksPerMcu += hs * vs;
          components.set(id, { blocks:hs * vs, tq, steps:new Int8Array(64).fill(-1) });
        }
        if (n > 1 && blocksPerMcu > 10) throw new Error('JPEG 渐进 MCU 采样超限');
        mcus = Math.ceil(w / (8 * maxH)) * Math.ceil(h / (8 * maxV));
      } else if (marker === 0xda) {
        const n = bytes[start];
        if (!n || n > components.size || len !== 6 + n * 2 || ++scans > 128) throw new Error('JPEG 渐进扫描头无效或超限');
        const ss = bytes[end - 3], se = bytes[end - 2], ah = bytes[end - 1] >> 4, al = bytes[end - 1] & 15;
        if (ss > se || se > 63 || (!ss && se !== 0) || (ss && n !== 1) || al > 13 || ah > 13 || (ah && ah !== al + 1)) {
          throw new Error('JPEG 渐进频带无效');
        }
        const seen = new Set();
        let blocks = 0;
        for (let q = start + 1; q < end - 3; q += 2) {
          const id = bytes[q], c = components.get(id), tables = bytes[q + 1];
          const td = tables >> 4, ta = tables & 15;
          if (!c || seen.has(id) || td > 3 || ta > 3) throw new Error('JPEG 渐进扫描分量无效');
          if (ss === 0 && ah === 0 && !(dcHuffMask & (1 << td))) throw new Error('JPEG 渐进缺少 DC Huffman 表: ' + td);
          if (ss > 0 && !(acHuffMask & (1 << ta))) throw new Error('JPEG 渐进缺少 AC Huffman 表: ' + ta);
          seen.add(id);
          blocks += c.blocks;
          for (let k = ss; k <= se; k++) {
            if (c.steps[k] !== (ah ? ah : -1)) throw new Error('JPEG 渐进扫描顺序无效');
            c.steps[k] = al;
          }
        }
        budget += mcus * blocks * (se - ss + 1);
        if (budget > 256 * 1024 * 1024) throw new Error('JPEG 渐进扫描运算量超限');
        // Skip stuffed FF bytes and restart markers, not the next segment.
        p = end;
        while (p < bytes.length - 1) {
          if (bytes[p] !== 0xff) { p++; continue; }
          const next = bytes[p + 1];
          if (next === 0xff) { p++; continue; }
          if (next === 0 || (next >= 0xd0 && next <= 0xd7)) { p += 2; continue; }
          break;
        }
        if (p === end) throw new Error('JPEG 渐进扫描没有数据');
        continue;
      } else if (marker === 0xdb) {
        let q = start;
        while (q < end) {
          const spec = bytes[q++];
          if ((spec & 15) > 3 || (spec >> 4) > 1) throw new Error('JPEG 量化表无效');
          q += spec >> 4 ? 128 : 64;
          dqtMask |= 1 << (spec & 15);
        }
        if (q !== end) throw new Error('JPEG 量化表截断');
      } else if (marker === 0xc4) {
        let q = start;
        while (q < end) {
          const spec = bytes[q++];
          if (q + 16 > end || (spec >> 4) > 1 || (spec & 15) > 3) throw new Error('JPEG Huffman 表无效');
          let count = 0, slots = 1;
          for (let i = 0; i < 16; i++) {
            const n = bytes[q++];
            slots = slots * 2 - n;
            count += n;
            if (slots < 0) throw new Error('JPEG Huffman 表无效');
          }
          if (!count || count > 256 || q + count > end) throw new Error('JPEG Huffman 表截断');
          q += count;
          if ((spec >> 4) === 0) dcHuffMask |= 1 << (spec & 15);
          else acHuffMask |= 1 << (spec & 15);
        }
      } else if (marker === 0xdd || marker === 0xdc) {
        if (len !== 4) throw new Error('JPEG 重启或行数段无效');
      } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
        throw new Error('JPEG 渐进标记不支持');
      }
      p = end;
    }
    throw new Error('JPEG 渐进数据截断');
  }

  function decodeProgressive(bytes) {
    const data = progressiveStream(bytes);
    const jpeg = new ProgressiveImage();
    jpeg.opts = { tolerantDecoding:false, maxResolutionInMP:16 * 1024 * 1024 / 1e6 };
    ProgressiveImage.resetMaxMemoryUsage(192 * 1024 * 1024);
    jpeg.parse(data);
    const size = jpeg.width * jpeg.height * 4;
    ProgressiveImage.requestMemoryAllocation(size);
    const image = { width:jpeg.width, height:jpeg.height, data:new Uint8Array(size) };
    jpeg.copyToImageData(image, true);
    return { width:image.width, height:image.height, rgba:image.data };
  }


  // Modified jpeg-js 0.4.4 decoder (Eugene Ware; notmasteryet).
  // https://github.com/jpeg-js/jpeg-js/blob/v0.4.4/lib/decoder.js
  // Changes: private typed-array path, no network loader, strict offsets and
  // truncated scan checks. License texts are in THIRD_PARTY_NOTICES.txt.
  /*
     Copyright 2011 notmasteryet

     Licensed under the Apache License, Version 2.0 (the "License");
     you may not use this file except in compliance with the License.
     You may obtain a copy of the License at

         http://www.apache.org/licenses/LICENSE-2.0

     Unless required by applicable law or agreed to in writing, software
     distributed under the License is distributed on an "AS IS" BASIS,
     WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
     See the License for the specific language governing permissions and
     limitations under the License.
  */

  // - The JPEG specification can be found in the ITU CCITT Recommendation T.81
  //   (www.w3.org/Graphics/JPEG/itu-t81.pdf)
  // - The JFIF specification can be found in the JPEG File Interchange Format
  //   (www.w3.org/Graphics/JPEG/jfif3.pdf)
  // - The Adobe Application-Specific JPEG markers in the Supporting the DCT Filters
  //   in PostScript Level 2, Technical Note #5116
  //   (partners.adobe.com/public/developer/en/ps/sdk/5116.DCT_Filter.pdf)

  const ProgressiveImage = (function jpegImage() {
    "use strict";
    var dctZigZag = new Int32Array([
       0,
       1,  8,
      16,  9,  2,
       3, 10, 17, 24,
      32, 25, 18, 11, 4,
       5, 12, 19, 26, 33, 40,
      48, 41, 34, 27, 20, 13,  6,
       7, 14, 21, 28, 35, 42, 49, 56,
      57, 50, 43, 36, 29, 22, 15,
      23, 30, 37, 44, 51, 58,
      59, 52, 45, 38, 31,
      39, 46, 53, 60,
      61, 54, 47,
      55, 62,
      63
    ]);

    var dctCos1  =  4017   // cos(pi/16)
    var dctSin1  =   799   // sin(pi/16)
    var dctCos3  =  3406   // cos(3*pi/16)
    var dctSin3  =  2276   // sin(3*pi/16)
    var dctCos6  =  1567   // cos(6*pi/16)
    var dctSin6  =  3784   // sin(6*pi/16)
    var dctSqrt2 =  5793   // sqrt(2)
    var dctSqrt1d2 = 2896  // sqrt(2) / 2

    function constructor() {
    }

    function buildHuffmanTable(codeLengths, values) {
      var k = 0, code = [], i, j, length = 16;
      while (length > 0 && !codeLengths[length - 1])
        length--;
      code.push({children: [], index: 0});
      var p = code[0], q;
      for (i = 0; i < length; i++) {
        for (j = 0; j < codeLengths[i]; j++) {
          p = code.pop();
          p.children[p.index] = values[k];
          while (p.index > 0) {
            if (code.length === 0)
              throw new Error('Could not recreate Huffman Table');
            p = code.pop();
          }
          p.index++;
          code.push(p);
          while (code.length <= i) {
            code.push(q = {children: [], index: 0});
            p.children[p.index] = q.children;
            p = q;
          }
          k++;
        }
        if (i + 1 < length) {
          // p here points to last code
          code.push(q = {children: [], index: 0});
          p.children[p.index] = q.children;
          p = q;
        }
      }
      return code[0].children;
    }

    function decodeScan(data, offset,
                        frame, components, resetInterval,
                        spectralStart, spectralEnd,
                        successivePrev, successive, opts) {
      var precision = frame.precision;
      var samplesPerLine = frame.samplesPerLine;
      var scanLines = frame.scanLines;
      var mcusPerLine = frame.mcusPerLine;
      var progressive = frame.progressive;
      var maxH = frame.maxH, maxV = frame.maxV;

      var startOffset = offset, bitsData = 0, bitsCount = 0;
      function readBit() {
        if (bitsCount > 0) {
          bitsCount--;
          return (bitsData >> bitsCount) & 1;
        }
        if (offset >= data.length) throw new Error("truncated JPEG scan");
        bitsData = data[offset++];
        if (bitsData == 0xFF) {
          if (offset >= data.length) throw new Error("truncated JPEG scan marker");
          var nextByte = data[offset++];
          if (nextByte) {
            throw new Error("unexpected marker: " + ((bitsData << 8) | nextByte).toString(16));
          }
          // unstuff 0
        }
        bitsCount = 7;
        return bitsData >>> 7;
      }
      function decodeHuffman(tree) {
        var node = tree, bit;
        while ((bit = readBit()) !== null) {
          node = node[bit];
          if (typeof node === 'number')
            return node;
          if (typeof node !== 'object')
            throw new Error("invalid huffman sequence");
        }
        return null;
      }
      function receive(length) {
        var n = 0;
        while (length > 0) {
          var bit = readBit();
          if (bit === null) return;
          n = (n << 1) | bit;
          length--;
        }
        return n;
      }
      function receiveAndExtend(length) {
        var n = receive(length);
        if (n >= 1 << (length - 1))
          return n;
        return n + (-1 << length) + 1;
      }
      function decodeBaseline(component, zz) {
        var t = decodeHuffman(component.huffmanTableDC);
        var diff = t === 0 ? 0 : receiveAndExtend(t);
        zz[0]= (component.pred += diff);
        var k = 1;
        while (k < 64) {
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15)
              break;
            k += 16;
            continue;
          }
          k += r;
          var z = dctZigZag[k];
          zz[z] = receiveAndExtend(s);
          k++;
        }
      }
      function decodeDCFirst(component, zz) {
        var t = decodeHuffman(component.huffmanTableDC);
        var diff = t === 0 ? 0 : (receiveAndExtend(t) << successive);
        zz[0] = (component.pred += diff);
      }
      function decodeDCSuccessive(component, zz) {
        zz[0] |= readBit() << successive;
      }
      var eobrun = 0;
      function decodeACFirst(component, zz) {
        if (eobrun > 0) {
          eobrun--;
          return;
        }
        var k = spectralStart, e = spectralEnd;
        while (k <= e) {
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15) {
              eobrun = receive(r) + (1 << r) - 1;
              break;
            }
            k += 16;
            continue;
          }
          k += r;
          var z = dctZigZag[k];
          zz[z] = receiveAndExtend(s) * (1 << successive);
          k++;
        }
      }
      var successiveACState = 0, successiveACNextValue;
      function decodeACSuccessive(component, zz) {
        var k = spectralStart, e = spectralEnd, r = 0;
        while (k <= e) {
          var z = dctZigZag[k];
          var direction = zz[z] < 0 ? -1 : 1;
          switch (successiveACState) {
          case 0: // initial state
            var rs = decodeHuffman(component.huffmanTableAC);
            var s = rs & 15, r = rs >> 4;
            if (s === 0) {
              if (r < 15) {
                eobrun = receive(r) + (1 << r);
                successiveACState = 4;
              } else {
                r = 16;
                successiveACState = 1;
              }
            } else {
              if (s !== 1)
                throw new Error("invalid ACn encoding");
              successiveACNextValue = receiveAndExtend(s);
              successiveACState = r ? 2 : 3;
            }
            continue;
          case 1: // skipping r zero items
          case 2:
            if (zz[z])
              zz[z] += (readBit() << successive) * direction;
            else {
              r--;
              if (r === 0)
                successiveACState = successiveACState == 2 ? 3 : 0;
            }
            break;
          case 3: // set value for a zero item
            if (zz[z])
              zz[z] += (readBit() << successive) * direction;
            else {
              zz[z] = successiveACNextValue << successive;
              successiveACState = 0;
            }
            break;
          case 4: // eob
            if (zz[z])
              zz[z] += (readBit() << successive) * direction;
            break;
          }
          k++;
        }
        if (successiveACState === 4) {
          eobrun--;
          if (eobrun === 0)
            successiveACState = 0;
        }
      }
      function decodeMcu(component, decode, mcu, row, col) {
        var mcuRow = (mcu / mcusPerLine) | 0;
        var mcuCol = mcu % mcusPerLine;
        var blockRow = mcuRow * component.v + row;
        var blockCol = mcuCol * component.h + col;
        // If the block is missing and we're in tolerant mode, just skip it.
        if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
          return;
        decode(component, component.blocks[blockRow][blockCol]);
      }
      function decodeBlock(component, decode, mcu) {
        var blockRow = (mcu / component.blocksPerLine) | 0;
        var blockCol = mcu % component.blocksPerLine;
        // If the block is missing and we're in tolerant mode, just skip it.
        if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
          return;
        decode(component, component.blocks[blockRow][blockCol]);
      }

      var componentsLength = components.length;
      var component, i, j, k, n;
      var decodeFn;
      if (progressive) {
        if (spectralStart === 0)
          decodeFn = successivePrev === 0 ? decodeDCFirst : decodeDCSuccessive;
        else
          decodeFn = successivePrev === 0 ? decodeACFirst : decodeACSuccessive;
      } else {
        decodeFn = decodeBaseline;
      }

      var mcu = 0, marker;
      var mcuExpected;
      if (componentsLength == 1) {
        mcuExpected = components[0].blocksPerLine * components[0].blocksPerColumn;
      } else {
        mcuExpected = mcusPerLine * frame.mcusPerColumn;
      }
      if (!resetInterval) resetInterval = mcuExpected;

      var h, v;
      while (mcu < mcuExpected) {
        // reset interval stuff
        for (i = 0; i < componentsLength; i++)
          components[i].pred = 0;
        eobrun = 0;
        successiveACState = 0;

        if (componentsLength == 1) {
          component = components[0];
          for (n = 0; n < resetInterval && mcu < mcuExpected; n++) {
            decodeBlock(component, decodeFn, mcu);
            mcu++;
          }
        } else {
          for (n = 0; n < resetInterval && mcu < mcuExpected; n++) {
            for (i = 0; i < componentsLength; i++) {
              component = components[i];
              h = component.h;
              v = component.v;
              for (j = 0; j < v; j++) {
                for (k = 0; k < h; k++) {
                  decodeMcu(component, decodeFn, mcu, j, k);
                }
              }
            }
            mcu++;

            // If we've reached our expected MCU's, stop decoding
            if (mcu === mcuExpected) break;
          }
        }

        if (mcu === mcuExpected) {
          // Skip trailing bytes at the end of the scan - until we reach the next marker
          do {
            if (data[offset] === 0xFF) {
              if (data[offset + 1] !== 0x00) {
                break;
              }
            }
            offset += 1;
          } while (offset < data.length - 2);
        }

        // find marker
        bitsCount = 0;
        while (offset < data.length - 1 && data[offset] === 0xFF && data[offset + 1] === 0xFF) offset++;
        marker = (data[offset] << 8) | data[offset + 1];
        if (marker < 0xFF00) {
          throw new Error("marker was not found");
        }

        if (marker >= 0xFFD0 && marker <= 0xFFD7) { // RSTx
          offset += 2;
        }
        else if (mcu !== mcuExpected) {
          throw new Error("JPEG scan ended before all MCUs");
        } else
          break;
      }

      return offset - startOffset;
    }

    function buildComponentData(frame, component) {
      var lines = [];
      var blocksPerLine = component.blocksPerLine;
      var blocksPerColumn = component.blocksPerColumn;
      var samplesPerLine = blocksPerLine << 3;
      // Only 1 used per invocation of this function and garbage collected after invocation, so no need to account for its memory footprint.
      var R = new Int32Array(64), r = new Uint8Array(64);

      // A port of poppler's IDCT method which in turn is taken from:
      //   Christoph Loeffler, Adriaan Ligtenberg, George S. Moschytz,
      //   "Practical Fast 1-D DCT Algorithms with 11 Multiplications",
      //   IEEE Intl. Conf. on Acoustics, Speech & Signal Processing, 1989,
      //   988-991.
      function quantizeAndInverse(zz, dataOut, dataIn) {
        var qt = component.quantizationTable;
        var v0, v1, v2, v3, v4, v5, v6, v7, t;
        var p = dataIn;
        var i;

        // dequant
        for (i = 0; i < 64; i++)
          p[i] = zz[i] * qt[i];

        // inverse DCT on rows
        for (i = 0; i < 8; ++i) {
          var row = 8 * i;

          // check for all-zero AC coefficients
          if (p[1 + row] == 0 && p[2 + row] == 0 && p[3 + row] == 0 &&
              p[4 + row] == 0 && p[5 + row] == 0 && p[6 + row] == 0 &&
              p[7 + row] == 0) {
            t = (dctSqrt2 * p[0 + row] + 512) >> 10;
            p[0 + row] = t;
            p[1 + row] = t;
            p[2 + row] = t;
            p[3 + row] = t;
            p[4 + row] = t;
            p[5 + row] = t;
            p[6 + row] = t;
            p[7 + row] = t;
            continue;
          }

          // stage 4
          v0 = (dctSqrt2 * p[0 + row] + 128) >> 8;
          v1 = (dctSqrt2 * p[4 + row] + 128) >> 8;
          v2 = p[2 + row];
          v3 = p[6 + row];
          v4 = (dctSqrt1d2 * (p[1 + row] - p[7 + row]) + 128) >> 8;
          v7 = (dctSqrt1d2 * (p[1 + row] + p[7 + row]) + 128) >> 8;
          v5 = p[3 + row] << 4;
          v6 = p[5 + row] << 4;

          // stage 3
          t = (v0 - v1+ 1) >> 1;
          v0 = (v0 + v1 + 1) >> 1;
          v1 = t;
          t = (v2 * dctSin6 + v3 * dctCos6 + 128) >> 8;
          v2 = (v2 * dctCos6 - v3 * dctSin6 + 128) >> 8;
          v3 = t;
          t = (v4 - v6 + 1) >> 1;
          v4 = (v4 + v6 + 1) >> 1;
          v6 = t;
          t = (v7 + v5 + 1) >> 1;
          v5 = (v7 - v5 + 1) >> 1;
          v7 = t;

          // stage 2
          t = (v0 - v3 + 1) >> 1;
          v0 = (v0 + v3 + 1) >> 1;
          v3 = t;
          t = (v1 - v2 + 1) >> 1;
          v1 = (v1 + v2 + 1) >> 1;
          v2 = t;
          t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
          v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12;
          v7 = t;
          t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
          v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12;
          v6 = t;

          // stage 1
          p[0 + row] = v0 + v7;
          p[7 + row] = v0 - v7;
          p[1 + row] = v1 + v6;
          p[6 + row] = v1 - v6;
          p[2 + row] = v2 + v5;
          p[5 + row] = v2 - v5;
          p[3 + row] = v3 + v4;
          p[4 + row] = v3 - v4;
        }

        // inverse DCT on columns
        for (i = 0; i < 8; ++i) {
          var col = i;

          // check for all-zero AC coefficients
          if (p[1*8 + col] == 0 && p[2*8 + col] == 0 && p[3*8 + col] == 0 &&
              p[4*8 + col] == 0 && p[5*8 + col] == 0 && p[6*8 + col] == 0 &&
              p[7*8 + col] == 0) {
            t = (dctSqrt2 * dataIn[i+0] + 8192) >> 14;
            p[0*8 + col] = t;
            p[1*8 + col] = t;
            p[2*8 + col] = t;
            p[3*8 + col] = t;
            p[4*8 + col] = t;
            p[5*8 + col] = t;
            p[6*8 + col] = t;
            p[7*8 + col] = t;
            continue;
          }

          // stage 4
          v0 = (dctSqrt2 * p[0*8 + col] + 2048) >> 12;
          v1 = (dctSqrt2 * p[4*8 + col] + 2048) >> 12;
          v2 = p[2*8 + col];
          v3 = p[6*8 + col];
          v4 = (dctSqrt1d2 * (p[1*8 + col] - p[7*8 + col]) + 2048) >> 12;
          v7 = (dctSqrt1d2 * (p[1*8 + col] + p[7*8 + col]) + 2048) >> 12;
          v5 = p[3*8 + col];
          v6 = p[5*8 + col];

          // stage 3
          t = (v0 - v1 + 1) >> 1;
          v0 = (v0 + v1 + 1) >> 1;
          v1 = t;
          t = (v2 * dctSin6 + v3 * dctCos6 + 2048) >> 12;
          v2 = (v2 * dctCos6 - v3 * dctSin6 + 2048) >> 12;
          v3 = t;
          t = (v4 - v6 + 1) >> 1;
          v4 = (v4 + v6 + 1) >> 1;
          v6 = t;
          t = (v7 + v5 + 1) >> 1;
          v5 = (v7 - v5 + 1) >> 1;
          v7 = t;

          // stage 2
          t = (v0 - v3 + 1) >> 1;
          v0 = (v0 + v3 + 1) >> 1;
          v3 = t;
          t = (v1 - v2 + 1) >> 1;
          v1 = (v1 + v2 + 1) >> 1;
          v2 = t;
          t = (v4 * dctSin3 + v7 * dctCos3 + 2048) >> 12;
          v4 = (v4 * dctCos3 - v7 * dctSin3 + 2048) >> 12;
          v7 = t;
          t = (v5 * dctSin1 + v6 * dctCos1 + 2048) >> 12;
          v5 = (v5 * dctCos1 - v6 * dctSin1 + 2048) >> 12;
          v6 = t;

          // stage 1
          p[0*8 + col] = v0 + v7;
          p[7*8 + col] = v0 - v7;
          p[1*8 + col] = v1 + v6;
          p[6*8 + col] = v1 - v6;
          p[2*8 + col] = v2 + v5;
          p[5*8 + col] = v2 - v5;
          p[3*8 + col] = v3 + v4;
          p[4*8 + col] = v3 - v4;
        }

        // convert to 8-bit integers
        for (i = 0; i < 64; ++i) {
          var sample = 128 + ((p[i] + 8) >> 4);
          dataOut[i] = sample < 0 ? 0 : sample > 0xFF ? 0xFF : sample;
        }
      }

      requestMemoryAllocation(samplesPerLine * blocksPerColumn * 8);

      var i, j;
      for (var blockRow = 0; blockRow < blocksPerColumn; blockRow++) {
        var scanLine = blockRow << 3;
        for (i = 0; i < 8; i++)
          lines.push(new Uint8Array(samplesPerLine));
        for (var blockCol = 0; blockCol < blocksPerLine; blockCol++) {
          quantizeAndInverse(component.blocks[blockRow][blockCol], r, R);

          var offset = 0, sample = blockCol << 3;
          for (j = 0; j < 8; j++) {
            var line = lines[scanLine + j];
            for (i = 0; i < 8; i++)
              line[sample + i] = r[offset++];
          }
        }
      }
      return lines;
    }

    function clampTo8bit(a) {
      return a < 0 ? 0 : a > 255 ? 255 : a;
    }

    constructor.prototype = {
      parse: function parse(data) {
        var maxResolutionInPixels = this.opts.maxResolutionInMP * 1000 * 1000;
        var offset = 0, length = data.length;
        function readUint16() {
          if (offset + 2 > length) throw new Error("truncated JPEG segment");
          var value = (data[offset] << 8) | data[offset + 1];
          offset += 2;
          return value;
        }
        function readDataBlock() {
          var length = readUint16();
          var array = data.subarray(offset, offset + length - 2);
          offset += array.length;
          return array;
        }
        function prepareComponents(frame) {
          // According to the JPEG standard, the sampling factor must be between 1 and 4
          // See https://github.com/libjpeg-turbo/libjpeg-turbo/blob/9abeff46d87bd201a952e276f3e4339556a403a3/libjpeg.txt#L1138-L1146
          var maxH = 1, maxV = 1;
          var component, componentId;
          for (componentId in frame.components) {
            if (frame.components.hasOwnProperty(componentId)) {
              component = frame.components[componentId];
              if (maxH < component.h) maxH = component.h;
              if (maxV < component.v) maxV = component.v;
            }
          }
          var mcusPerLine = Math.ceil(frame.samplesPerLine / 8 / maxH);
          var mcusPerColumn = Math.ceil(frame.scanLines / 8 / maxV);
          for (componentId in frame.components) {
            if (frame.components.hasOwnProperty(componentId)) {
              component = frame.components[componentId];
              var blocksPerLine = Math.ceil(Math.ceil(frame.samplesPerLine / 8) * component.h / maxH);
              var blocksPerColumn = Math.ceil(Math.ceil(frame.scanLines  / 8) * component.v / maxV);
              var blocksPerLineForMcu = mcusPerLine * component.h;
              var blocksPerColumnForMcu = mcusPerColumn * component.v;
              var blocksToAllocate = blocksPerColumnForMcu * blocksPerLineForMcu;
              var blocks = [];

              // Each block is a Int32Array of length 64 (4 x 64 = 256 bytes)
              requestMemoryAllocation(blocksToAllocate * 256);

              for (var i = 0; i < blocksPerColumnForMcu; i++) {
                var row = [];
                for (var j = 0; j < blocksPerLineForMcu; j++)
                  row.push(new Int32Array(64));
                blocks.push(row);
              }
              component.blocksPerLine = blocksPerLine;
              component.blocksPerColumn = blocksPerColumn;
              component.blocks = blocks;
            }
          }
          frame.maxH = maxH;
          frame.maxV = maxV;
          frame.mcusPerLine = mcusPerLine;
          frame.mcusPerColumn = mcusPerColumn;
        }
        var jfif = null;
        var adobe = null;
        var frame, resetInterval;
        var quantizationTables = [], frames = [];
        var huffmanTablesAC = [], huffmanTablesDC = [];
        var fileMarker = readUint16();
        this.comments = [];
        if (fileMarker != 0xFFD8) { // SOI (Start of Image)
          throw new Error("SOI not found");
        }

        fileMarker = readUint16();
        while (fileMarker != 0xFFD9) { // EOI (End of image)
          var i, j, l;
          switch(fileMarker) {
            case 0xFF00: break;
            case 0xFFE0: // APP0 (Application Specific)
            case 0xFFE1: // APP1
            case 0xFFE2: // APP2
            case 0xFFE3: // APP3
            case 0xFFE4: // APP4
            case 0xFFE5: // APP5
            case 0xFFE6: // APP6
            case 0xFFE7: // APP7
            case 0xFFE8: // APP8
            case 0xFFE9: // APP9
            case 0xFFEA: // APP10
            case 0xFFEB: // APP11
            case 0xFFEC: // APP12
            case 0xFFED: // APP13
            case 0xFFEE: // APP14
            case 0xFFEF: // APP15
            case 0xFFFE: // COM (Comment)
              var appData = readDataBlock();

              if (fileMarker === 0xFFFE) {
                var comment = String.fromCharCode.apply(null, appData);
                this.comments.push(comment);
              }

              if (fileMarker === 0xFFE0) {
                if (appData[0] === 0x4A && appData[1] === 0x46 && appData[2] === 0x49 &&
                  appData[3] === 0x46 && appData[4] === 0) { // 'JFIF\x00'
                  jfif = {
                    version: { major: appData[5], minor: appData[6] },
                    densityUnits: appData[7],
                    xDensity: (appData[8] << 8) | appData[9],
                    yDensity: (appData[10] << 8) | appData[11],
                    thumbWidth: appData[12],
                    thumbHeight: appData[13],
                    thumbData: appData.subarray(14, 14 + 3 * appData[12] * appData[13])
                  };
                }
              }
              // TODO APP1 - Exif
              if (fileMarker === 0xFFE1) {
                if (appData[0] === 0x45 &&
                  appData[1] === 0x78 &&
                  appData[2] === 0x69 &&
                  appData[3] === 0x66 &&
                  appData[4] === 0) { // 'EXIF\x00'
                  this.exifBuffer = appData.subarray(5, appData.length);
                }
              }

              if (fileMarker === 0xFFEE) {
                if (appData[0] === 0x41 && appData[1] === 0x64 && appData[2] === 0x6F &&
                  appData[3] === 0x62 && appData[4] === 0x65 && appData[5] === 0) { // 'Adobe\x00'
                  adobe = {
                    version: appData[6],
                    flags0: (appData[7] << 8) | appData[8],
                    flags1: (appData[9] << 8) | appData[10],
                    transformCode: appData[11]
                  };
                }
              }
              break;

            case 0xFFDB: // DQT (Define Quantization Tables)
              var quantizationTablesLength = readUint16();
              var quantizationTablesEnd = quantizationTablesLength + offset - 2;
              while (offset < quantizationTablesEnd) {
                var quantizationTableSpec = data[offset++];
                requestMemoryAllocation(64 * 4);
                var tableData = new Int32Array(64);
                if ((quantizationTableSpec >> 4) === 0) { // 8 bit values
                  for (j = 0; j < 64; j++) {
                    var z = dctZigZag[j];
                    tableData[z] = data[offset++];
                  }
                } else if ((quantizationTableSpec >> 4) === 1) { //16 bit
                  for (j = 0; j < 64; j++) {
                    var z = dctZigZag[j];
                    tableData[z] = readUint16();
                  }
                } else
                  throw new Error("DQT: invalid table spec");
                quantizationTables[quantizationTableSpec & 15] = tableData;
              }
              break;

            case 0xFFC0: // SOF0 (Start of Frame, Baseline DCT)
            case 0xFFC1: // SOF1 (Start of Frame, Extended DCT)
            case 0xFFC2: // SOF2 (Start of Frame, Progressive DCT)
              readUint16(); // skip data length
              frame = {};
              frame.extended = (fileMarker === 0xFFC1);
              frame.progressive = (fileMarker === 0xFFC2);
              frame.precision = data[offset++];
              frame.scanLines = readUint16();
              frame.samplesPerLine = readUint16();
              frame.components = {};
              frame.componentsOrder = [];

              var pixelsInFrame = frame.scanLines * frame.samplesPerLine;
              if (pixelsInFrame > maxResolutionInPixels) {
                var exceededAmount = Math.ceil((pixelsInFrame - maxResolutionInPixels) / 1e6);
                throw new Error(`maxResolutionInMP limit exceeded by ${exceededAmount}MP`);
              }

              var componentsCount = data[offset++], componentId;
              var maxH = 0, maxV = 0;
              for (i = 0; i < componentsCount; i++) {
                componentId = data[offset];
                var h = data[offset + 1] >> 4;
                var v = data[offset + 1] & 15;
                var qId = data[offset + 2];

                if ( h <= 0 || v <= 0 ) {
                  throw new Error('Invalid sampling factor, expected values above 0');
                }

                frame.componentsOrder.push(componentId);
                frame.components[componentId] = {
                  h: h,
                  v: v,
                  quantizationIdx: qId
                };
                offset += 3;
              }
              prepareComponents(frame);
              frames.push(frame);
              break;

            case 0xFFC4: // DHT (Define Huffman Tables)
              var huffmanLength = readUint16();
              for (i = 2; i < huffmanLength;) {
                var huffmanTableSpec = data[offset++];
                var codeLengths = new Uint8Array(16);
                var codeLengthSum = 0;
                for (j = 0; j < 16; j++, offset++) {
                  codeLengthSum += (codeLengths[j] = data[offset]);
                }
                requestMemoryAllocation(16 + codeLengthSum);
                var huffmanValues = new Uint8Array(codeLengthSum);
                for (j = 0; j < codeLengthSum; j++, offset++)
                  huffmanValues[j] = data[offset];
                i += 17 + codeLengthSum;

                ((huffmanTableSpec >> 4) === 0 ?
                  huffmanTablesDC : huffmanTablesAC)[huffmanTableSpec & 15] =
                  buildHuffmanTable(codeLengths, huffmanValues);
              }
              break;

            case 0xFFDD: // DRI (Define Restart Interval)
              readUint16(); // skip data length
              resetInterval = readUint16();
              break;

            case 0xFFDC: // Number of Lines marker
              readUint16() // skip data length
              readUint16() // Ignore this data since it represents the image height
              break;

            case 0xFFDA: // SOS (Start of Scan)
              var scanLength = readUint16();
              var selectorsCount = data[offset++];
              var components = [], component;
              for (i = 0; i < selectorsCount; i++) {
                component = frame.components[data[offset++]];
                var tableSpec = data[offset++];
                component.huffmanTableDC = huffmanTablesDC[tableSpec >> 4];
                component.huffmanTableAC = huffmanTablesAC[tableSpec & 15];
                components.push(component);
              }
              var spectralStart = data[offset++];
              var spectralEnd = data[offset++];
              var successiveApproximation = data[offset++];
              var processed = decodeScan(data, offset,
                frame, components, resetInterval,
                spectralStart, spectralEnd,
                successiveApproximation >> 4, successiveApproximation & 15, this.opts);
              offset += processed;
              break;

            case 0xFFFF: // Fill bytes
              if (data[offset] !== 0xFF) { // Avoid skipping a valid marker.
                offset--;
              }
              break;
            default:
              throw new Error("unknown JPEG marker " + fileMarker.toString(16));
          }
          fileMarker = readUint16();
        }
        if (frames.length != 1)
          throw new Error("only single frame JPEGs supported");

        // set each frame's components quantization table
        for (var i = 0; i < frames.length; i++) {
          var cp = frames[i].components;
          for (var j in cp) {
            cp[j].quantizationTable = quantizationTables[cp[j].quantizationIdx];
            delete cp[j].quantizationIdx;
          }
        }

        this.width = frame.samplesPerLine;
        this.height = frame.scanLines;
        this.jfif = jfif;
        this.adobe = adobe;
        this.components = [];
        for (var i = 0; i < frame.componentsOrder.length; i++) {
          var component = frame.components[frame.componentsOrder[i]];
          this.components.push({
            lines: buildComponentData(frame, component),
            scaleX: component.h / frame.maxH,
            scaleY: component.v / frame.maxV
          });
        }
      },
      getData: function getData(width, height) {
        var scaleX = this.width / width, scaleY = this.height / height;

        var component1, component2, component3, component4;
        var component1Line, component2Line, component3Line, component4Line;
        var x, y;
        var offset = 0;
        var Y, Cb, Cr, K, C, M, Ye, R, G, B;
        var colorTransform;
        var dataLength = width * height * this.components.length;
        requestMemoryAllocation(dataLength);
        var data = new Uint8Array(dataLength);
        switch (this.components.length) {
          case 1:
            component1 = this.components[0];
            for (y = 0; y < height; y++) {
              component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
              for (x = 0; x < width; x++) {
                Y = component1Line[0 | (x * component1.scaleX * scaleX)];

                data[offset++] = Y;
              }
            }
            break;
          case 2:
            // PDF might compress two component data in custom colorspace
            component1 = this.components[0];
            component2 = this.components[1];
            for (y = 0; y < height; y++) {
              component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
              component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
              for (x = 0; x < width; x++) {
                Y = component1Line[0 | (x * component1.scaleX * scaleX)];
                data[offset++] = Y;
                Y = component2Line[0 | (x * component2.scaleX * scaleX)];
                data[offset++] = Y;
              }
            }
            break;
          case 3:
            // The default transform for three components is true
            colorTransform = true;
            // The adobe transform marker overrides any previous setting
            if (this.adobe)
              colorTransform = this.adobe.transformCode !== 0;
            else if (typeof this.opts.colorTransform !== 'undefined')
              colorTransform = !!this.opts.colorTransform;

            component1 = this.components[0];
            component2 = this.components[1];
            component3 = this.components[2];
            for (y = 0; y < height; y++) {
              component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
              component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
              component3Line = component3.lines[0 | (y * component3.scaleY * scaleY)];
              for (x = 0; x < width; x++) {
                if (!colorTransform) {
                  R = component1Line[0 | (x * component1.scaleX * scaleX)];
                  G = component2Line[0 | (x * component2.scaleX * scaleX)];
                  B = component3Line[0 | (x * component3.scaleX * scaleX)];
                } else {
                  Y = component1Line[0 | (x * component1.scaleX * scaleX)];
                  Cb = component2Line[0 | (x * component2.scaleX * scaleX)];
                  Cr = component3Line[0 | (x * component3.scaleX * scaleX)];

                  R = clampTo8bit(Y + 1.402 * (Cr - 128));
                  G = clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                  B = clampTo8bit(Y + 1.772 * (Cb - 128));
                }

                data[offset++] = R;
                data[offset++] = G;
                data[offset++] = B;
              }
            }
            break;
          case 4:
            if (!this.adobe)
              throw new Error('Unsupported color mode (4 components)');
            // The default transform for four components is false
            colorTransform = false;
            // The adobe transform marker overrides any previous setting
            if (this.adobe)
              colorTransform = this.adobe.transformCode !== 0;
            else if (typeof this.opts.colorTransform !== 'undefined')
              colorTransform = !!this.opts.colorTransform;

            component1 = this.components[0];
            component2 = this.components[1];
            component3 = this.components[2];
            component4 = this.components[3];
            for (y = 0; y < height; y++) {
              component1Line = component1.lines[0 | (y * component1.scaleY * scaleY)];
              component2Line = component2.lines[0 | (y * component2.scaleY * scaleY)];
              component3Line = component3.lines[0 | (y * component3.scaleY * scaleY)];
              component4Line = component4.lines[0 | (y * component4.scaleY * scaleY)];
              for (x = 0; x < width; x++) {
                if (!colorTransform) {
                  C = component1Line[0 | (x * component1.scaleX * scaleX)];
                  M = component2Line[0 | (x * component2.scaleX * scaleX)];
                  Ye = component3Line[0 | (x * component3.scaleX * scaleX)];
                  K = component4Line[0 | (x * component4.scaleX * scaleX)];
                } else {
                  Y = component1Line[0 | (x * component1.scaleX * scaleX)];
                  Cb = component2Line[0 | (x * component2.scaleX * scaleX)];
                  Cr = component3Line[0 | (x * component3.scaleX * scaleX)];
                  K = component4Line[0 | (x * component4.scaleX * scaleX)];

                  C = 255 - clampTo8bit(Y + 1.402 * (Cr - 128));
                  M = 255 - clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                  Ye = 255 - clampTo8bit(Y + 1.772 * (Cb - 128));
                }
                data[offset++] = 255-C;
                data[offset++] = 255-M;
                data[offset++] = 255-Ye;
                data[offset++] = 255-K;
              }
            }
            break;
          default:
            throw new Error('Unsupported color mode');
        }
        return data;
      },
      copyToImageData: function copyToImageData(imageData, formatAsRGBA) {
        var width = imageData.width, height = imageData.height;
        var imageDataArray = imageData.data;
        var data = this.getData(width, height);
        var i = 0, j = 0, x, y;
        var Y, K, C, M, R, G, B;
        switch (this.components.length) {
          case 1:
            for (y = 0; y < height; y++) {
              for (x = 0; x < width; x++) {
                Y = data[i++];

                imageDataArray[j++] = Y;
                imageDataArray[j++] = Y;
                imageDataArray[j++] = Y;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          case 3:
            for (y = 0; y < height; y++) {
              for (x = 0; x < width; x++) {
                R = data[i++];
                G = data[i++];
                B = data[i++];

                imageDataArray[j++] = R;
                imageDataArray[j++] = G;
                imageDataArray[j++] = B;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          case 4:
            for (y = 0; y < height; y++) {
              for (x = 0; x < width; x++) {
                C = data[i++];
                M = data[i++];
                Y = data[i++];
                K = data[i++];

                R = 255 - clampTo8bit(C * (1 - K / 255) + K);
                G = 255 - clampTo8bit(M * (1 - K / 255) + K);
                B = 255 - clampTo8bit(Y * (1 - K / 255) + K);

                imageDataArray[j++] = R;
                imageDataArray[j++] = G;
                imageDataArray[j++] = B;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          default:
            throw new Error('Unsupported color mode');
        }
      }
    };


    // We cap the amount of memory used by jpeg-js to avoid unexpected OOMs from untrusted content.
    var totalBytesAllocated = 0;
    var maxMemoryUsageBytes = 0;
    function requestMemoryAllocation(increaseAmount = 0) {
      var totalMemoryImpactBytes = totalBytesAllocated + increaseAmount;
      if (totalMemoryImpactBytes > maxMemoryUsageBytes) {
        var exceededAmount = Math.ceil((totalMemoryImpactBytes - maxMemoryUsageBytes) / 1024 / 1024);
        throw new Error(`maxMemoryUsageInMB limit exceeded by at least ${exceededAmount}MB`);
      }

      totalBytesAllocated = totalMemoryImpactBytes;
    }

    constructor.resetMaxMemoryUsage = function (maxMemoryUsageBytes_) {
      totalBytesAllocated = 0;
      maxMemoryUsageBytes = maxMemoryUsageBytes_;
    };

    constructor.getBytesAllocated = function () {
      return totalBytesAllocated;
    };

    constructor.requestMemoryAllocation = requestMemoryAllocation;

    return constructor;
  })();

  const api = { isJpeg, decode };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { jpeg: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
