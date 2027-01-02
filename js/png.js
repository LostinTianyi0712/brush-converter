/* PNG decode/encode (8-bit RGBA output), plus image helpers */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zlib = isNode ? require('./zlib.js') : root.BC.zlib;

  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  /* 文本块只用 zlib 压缩文本（Krita preset JSON/XML 等）；解压前设上限，
     防止几十 KB 的 zTXt/iTXt 炸弹在 readTextChunks 阶段撑爆内存。 */
  const MAX_TEXT_INFLATE = 16 * 1024 * 1024;

  function isPng(b) {
    if (b.length < 8) return false;
    for (let i = 0; i < 8; i++) if (b[i] !== PNG_SIG[i]) return false;
    return true;
  }

  function paeth(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
  }

  /* Decode PNG -> {width,height,rgba:Uint8Array} */
  function decode(bytes) {
    if (!isPng(bytes)) throw new Error('不是有效的 PNG 图片');
    let p = 8, ihdr = null, plte = null, trns = null, idat = [], ended = false;
    while (p + 12 <= bytes.length) {
      const len = util.u32(bytes, p);
      const type = util.ascii(bytes, p + 4, 4);
      if (len > bytes.length - p - 12) throw new Error('PNG 数据块截断：' + type);
      const isCritical = (bytes[p + 4] & 0x20) === 0;
      if (isCritical || type === 'tRNS') {
        const storedCrc = util.u32(bytes, p + 8 + len);
        const calcCrc = util.crc32(bytes, p + 4, p + 8 + len);
        if (storedCrc !== calcCrc) throw new Error('PNG 数据块 CRC 校验失败：' + type);
      }
      const data = bytes.subarray(p + 8, p + 8 + len);
      if (type === 'IHDR') {
        if (len !== 13 || ihdr) throw new Error('PNG IHDR 长度或数量异常');
        ihdr = {
          width: util.u32(data, 0), height: util.u32(data, 4),
          bitDepth: data[8], colorType: data[9], compression: data[10], filter: data[11], interlace: data[12]
        };
      } else if (type === 'PLTE') plte = data;
      else if (type === 'tRNS') trns = data;
      else if (type === 'IDAT') idat.push(data);
      else if (type === 'IEND') { ended = true; break; }
      p += 12 + len;
    }
    if (!ihdr) throw new Error('PNG 缺少 IHDR');
    if (!ended || !idat.length) throw new Error('PNG 数据不完整');
    if (ihdr.interlace) throw new Error('暂不支持隔行扫描 PNG');
    const w = ihdr.width, h = ihdr.height, bd = ihdr.bitDepth, ct = ihdr.colorType;
    const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ct];
    if (!channels) throw new Error('不支持的 PNG 颜色类型: ' + ct);
    const depths = { 0: [1,2,4,8,16], 2: [8,16], 3: [1,2,4,8], 4: [8,16], 6: [8,16] };
    if (!w || !h || !depths[ct].includes(bd) || ihdr.compression !== 0 || ihdr.filter !== 0) throw new Error('PNG 尺寸、位深或编码方式异常');
    /* 【第196轮】像素数上限：w/h 直接决定下面 zlib.inflate 后的 new Uint8Array(w*h*4)。
       文件头声明 30000×30000 时会一次性索要 36GB（第189轮审查 P1-#5：94 字节 .pat / 47KB .kpp 即可触发）。
       笔刷纹理实际最大 4096×4096，1e8 像素已极宽松。 */
    if (!(w > 0) || !(h > 0) || w * h > 100000000) throw new Error('PNG 尺寸超限: ' + w + 'x' + h);
    if (ct === 3 && (!plte || !plte.length || plte.length % 3 || plte.length > 768)) throw new Error('PNG 调色板异常');
    if (trns && ((ct === 0 && trns.length !== 2) || (ct === 2 && trns.length !== 6) ||
      (ct === 3 && trns.length > plte.length / 3) || ct === 4 || ct === 6)) throw new Error('PNG 透明度数据长度或类型异常');
    const bitsPerPixel = channels * bd;
    const stride = Math.ceil((w * bitsPerPixel) / 8);
    const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
    const expectedRaw = (stride + 1) * h;
    let raw;
    try { raw = zlib.inflateLimited(util.concat(idat), expectedRaw); }
    catch (e) { throw new Error('PNG 扫描行数据解压失败：' + (e && e.message ? e.message : e)); }
    if (!raw || raw.length !== expectedRaw) throw new Error('PNG 扫描行数据长度异常');
    const out = new Uint8Array(w * h * 4);
    const prev = new Uint8Array(stride);
    const line = new Uint8Array(stride);
    let pos = 0;
    const maxv = (1 << bd) - 1;
    const u16 = (b, o) => (b[o] << 8) | b[o + 1];
    const transparentGray = trns && ct === 0 ? u16(trns, 0) : -1;
    const transparentRgb = trns && ct === 2 ? [u16(trns, 0), u16(trns, 2), u16(trns, 4)] : null;
    for (let y = 0; y < h; y++) {
      const ft = raw[pos++];
      if (ft > 4) throw new Error('PNG 扫描行过滤类型异常：' + ft);
      line.set(raw.subarray(pos, pos + stride));
      pos += stride;
      if (ft === 1) {
        for (let x = bpp; x < stride; x++) line[x] = (line[x] + line[x - bpp]) & 255;
      } else if (ft === 2) {
        for (let x = 0; x < stride; x++) line[x] = (line[x] + prev[x]) & 255;
      } else if (ft === 3) {
        for (let x = 0; x < bpp; x++) line[x] = (line[x] + (prev[x] >> 1)) & 255;
        for (let x = bpp; x < stride; x++) line[x] = (line[x] + ((line[x - bpp] + prev[x]) >> 1)) & 255;
      } else if (ft === 4) {
        for (let x = 0; x < bpp; x++) line[x] = (line[x] + prev[x]) & 255;
        for (let x = bpp; x < stride; x++) line[x] = (line[x] + paeth(line[x - bpp], prev[x], prev[x - bpp])) & 255;
      }
      prev.set(line);
      const rowOff = y * w * 4;
      if (ct === 6 && bd === 8) {
        out.set(line, rowOff);
        continue;
      }
      if (ct === 2 && bd === 8 && !transparentRgb) {
        for (let x = 0, si = 0, di = rowOff; x < w; x++, si += 3, di += 4) {
          out[di] = line[si]; out[di + 1] = line[si + 1]; out[di + 2] = line[si + 2]; out[di + 3] = 255;
        }
        continue;
      }
      if (ct === 0 && bd === 8 && transparentGray < 0) {
        for (let x = 0, di = rowOff; x < w; x++, di += 4) {
          const v = line[x];
          out[di] = v; out[di + 1] = v; out[di + 2] = v; out[di + 3] = 255;
        }
        continue;
      }
      for (let x = 0; x < w; x++) {
        let r, g, bl, al = 255;
        if (ct === 6) {
          if (bd === 16) { const o = x * 8; r = line[o]; g = line[o + 2]; bl = line[o + 4]; al = line[o + 6]; }
          else { const o = x * 4; r = line[o]; g = line[o + 1]; bl = line[o + 2]; al = line[o + 3]; }
        } else if (ct === 2) {
          if (bd === 16) {
            const o = x * 6;
            r = line[o]; g = line[o + 2]; bl = line[o + 4];
            // Compare full samples before discarding low bytes (PNG tRNS).
            if (transparentRgb && u16(line,o) === transparentRgb[0] && u16(line,o+2) === transparentRgb[1] && u16(line,o+4) === transparentRgb[2]) al = 0;
          }
          else { const o = x * 3; r = line[o]; g = line[o + 1]; bl = line[o + 2]; }
          if (bd === 8 && transparentRgb && r === transparentRgb[0] && g === transparentRgb[1] && bl === transparentRgb[2]) al = 0;
        } else if (ct === 4) {
          const o = x * 2 * (bd === 16 ? 2 : 1);
          if (bd === 16) { r = g = bl = line[o]; al = line[o + 2]; }
          else { r = g = bl = line[o]; al = line[o + 1]; }
        } else if (ct === 0) {
          let v;
          if (bd === 16) v = u16(line, x * 2);
          else if (bd === 8) v = line[x];
          else {
            const bitPos = x * bd;
            const byte = line[bitPos >> 3];
            const shift = 8 - bd - (bitPos & 7);
            v = (byte >> shift) & maxv;
          }
          if (v === transparentGray) al = 0;
          if (bd === 16) v >>= 8;
          else if (bd < 8) v = Math.round((v * 255) / maxv);
          r = g = bl = v;
        } else if (ct === 3) {
          let idx;
          if (bd === 8) idx = line[x];
          else {
            const bitPos = x * bd;
            const byte = line[bitPos >> 3];
            const shift = 8 - bd - (bitPos & 7);
            idx = (byte >> shift) & maxv;
          }
          if (idx * 3 + 2 >= plte.length) throw new Error('PNG 调色板索引越界');
          r = plte[idx * 3]; g = plte[idx * 3 + 1]; bl = plte[idx * 3 + 2];
          if (trns && idx < trns.length) al = trns[idx];
        }
        const o = rowOff + x * 4;
        out[o] = r; out[o + 1] = g; out[o + 2] = bl; out[o + 3] = al;
      }
    }
    return { width: w, height: h, rgba: out };
  }

  function crcChunk(type, data) {
    const typeBytes = util.utf8Encode(type);
    const body = util.concat([typeBytes, data]);
    const crc = util.crc32(body);
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length, false);
    out.set(typeBytes, 4);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc, false);
    return out;
  }

  /* Unified 8-bit PNG encoder (colorType: 6=RGBA, 2=RGB, 0=Grayscale) */
  function encodeRaw(width, height, src, bpp, colorType, level, blackMask) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new Error('PNG 编码尺寸非法: ' + width + 'x' + height);
    }
    const stride = width * bpp;
    if (!src || src.length < stride * height) {
      throw new Error('PNG 编码像素缓冲长度不足');
    }
    const raw = new Uint8Array((stride + 1) * height);
    const zeroRow = new Uint8Array(stride);
    /* 【第283轮·性能】大图用「前 3 行投票选一种滤波，整图沿用」：原实现每行都要生成 5 份候选
       并逐字节打分（2048² RGBA 每张要扫 5×8M 次）。大图相邻行高度相似，整图同一种滤波体积只差几个
       百分点，但省掉 4/5 的扫描；小图（<512²）继续逐行择优，**保证既有黄金样本字节不变**。
       任何 PNG 行滤波都是无损的（解码按行逆变换），像素一定还原。 */
    const adaptiveAllRows = (level !== undefined && level <= 3)
      ? (width * height) < 128 * 128
      : (width * height) < 512 * 512;
    let forced = -1;
    let cand = null;
    if (!adaptiveAllRows) {
      const probeRows = Math.min(3, height);
      const votes = [0, 0, 0, 0, 0];
      let probePrev = zeroRow;
      for (let y = 0; y < probeRows; y++) {
        const row = src.subarray(y * stride, (y + 1) * stride);
        let bestScore = Infinity, bestFt = 0;
        for (let ft = 0; ft < 5; ft++) {
          let score = 0;
          for (let x = 0; x < stride; x++) {
            const aa = x >= bpp ? row[x - bpp] : 0;
            const bb = probePrev[x];
            const c = x >= bpp ? probePrev[x - bpp] : 0;
            let v;
            if (ft === 0) v = row[x];
            else if (ft === 1) v = (row[x] - aa) & 255;
            else if (ft === 2) v = (row[x] - bb) & 255;
            else if (ft === 3) v = (row[x] - ((aa + bb) >> 1)) & 255;
            else v = (row[x] - paeth(aa, bb, c)) & 255;
            score += v < 128 ? v : 256 - v;
          }
          if (score < bestScore) { bestScore = score; bestFt = ft; }
        }
        votes[bestFt]++;
        probePrev = row;
      }
      let bestVote = -1;
      for (let ft = 0; ft < 5; ft++) if (votes[ft] > bestVote) { bestVote = votes[ft]; forced = ft; }
    } else {
      cand = [new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride), new Uint8Array(stride)];
    }
    let prev = zeroRow;
    let pos = 0;
    for (let y = 0; y < height; y++) {
      const row = src.subarray(y * stride, (y + 1) * stride);
      if (forced >= 0) {
        raw[pos++] = forced;
        if (forced === 0) {
          raw.set(row, pos);
        } else if (forced === 1) {
          for (let x = 0; x < bpp; x++) raw[pos + x] = row[x];
          for (let x = bpp; x < stride; x++) raw[pos + x] = (row[x] - row[x - bpp]) & 255;
        } else if (forced === 2) {
          for (let x = 0; x < stride; x++) raw[pos + x] = (row[x] - prev[x]) & 255;
        } else if (forced === 3) {
          for (let x = 0; x < bpp; x++) raw[pos + x] = (row[x] - (prev[x] >> 1)) & 255;
          for (let x = bpp; x < stride; x++) raw[pos + x] = (row[x] - ((row[x - bpp] + prev[x]) >> 1)) & 255;
        } else {
          for (let x = 0; x < bpp; x++) raw[pos + x] = (row[x] - prev[x]) & 255;
          for (let x = bpp; x < stride; x++) raw[pos + x] = (row[x] - paeth(row[x - bpp], prev[x], prev[x - bpp])) & 255;
        }
        pos += stride;
        prev = row;
        continue;
      }
      let best = 0, bestScore = Infinity, bestBuf = null;
      for (let ft = 0; ft < 5; ft++) {
        const cb = cand[ft];
        let score = 0;
        // Black RGBA masks have zero RGB residuals under every PNG filter.
        // The candidate rows start at zero, so only alpha needs a score or write.
        for (let x = blackMask ? 3 : 0; x < stride; x += blackMask ? 4 : 1) {
          const aa = x >= bpp ? row[x - bpp] : 0;
          const bb = prev[x];
          const c = x >= bpp ? prev[x - bpp] : 0;
          let v;
          if (ft === 0) v = row[x];
          else if (ft === 1) v = (row[x] - aa) & 255;
          else if (ft === 2) v = (row[x] - bb) & 255;
          else if (ft === 3) v = (row[x] - ((aa + bb) >> 1)) & 255;
          else v = (row[x] - paeth(aa, bb, c)) & 255;
          cb[x] = v;
          score += v < 128 ? v : 256 - v;
        }
        if (score < bestScore) { bestScore = score; best = ft; bestBuf = cb; }
      }
      raw[pos++] = best;
      raw.set(bestBuf, pos);
      pos += stride;
      prev = row;
    }
    const ihdr = new Uint8Array(13);
    const dv = new DataView(ihdr.buffer);
    dv.setUint32(0, width, false);
    dv.setUint32(4, height, false);
    ihdr[8] = 8; ihdr[9] = colorType; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
    // 压缩级别：9 在纯 JS pako 下非常慢（512² 约 0.2~0.9s/张），大笔刷库转换会被
    // 拖到几十分钟。默认 6 在体积只增 5~15% 的前提下快约 5 倍；需要极限压缩可显式传 9。
    const idat = zlib.deflate(raw, level === undefined ? 6 : level);
    return util.concat([
      new Uint8Array(PNG_SIG),
      crcChunk('IHDR', ihdr),
      crcChunk('IDAT', idat),
      crcChunk('IEND', new Uint8Array(0))
    ]);
  }

  // Input must be black RGBA8 with coverage stored in alpha.
  function encodeBlackMask(width, height, rgba) {
    return encodeRaw(width, height, rgba, 4, 6, undefined, true);
  }

  /* Encode RGBA8 -> PNG bytes, with adaptive filtering (chooses best per row) */
  function encode(width, height, rgba, level) {
    return encodeRaw(width, height, rgba, 4, 6, level);
  }

  /* Encode an 8-bit RGB image (no alpha; GoPaint grain resources use this) */
  function encodeRgb(width, height, rgb, level) {
    return encodeRaw(width, height, rgb, 3, 2, level);
  }

  /* Encode an 8-bit grayscale image (Procreate Shape.png convention: white = opaque) */
  function encodeGray(width, height, gray, level) {
    return encodeRaw(width, height, gray, 1, 0, level);
  }

  /* Gray->RGBA with white RGB (brush tip convention) */
  function grayToRgba(gray, w, h, invert) {
    const out = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const a = invert ? 255 - gray[i] : gray[i];
      const o = i * 4;
      out[o] = 255; out[o + 1] = 255; out[o + 2] = 255; out[o + 3] = a;
    }
    return out;
  }

  /* Resize RGBA with box filter (fast, good quality) */
  function resize(src, sw, sh, dw, dh) {
    if (sw === dw && sh === dh) return src;
    const out = new Uint8Array(dw * dh * 4);
    for (let y = 0; y < dh; y++) {
      const y0 = Math.floor((y * sh) / dh), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * sh) / dh));
      for (let x = 0; x < dw; x++) {
        const x0 = Math.floor((x * sw) / dw), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * sw) / dw));
        let r = 0, g = 0, b = 0, a = 0, n = 0;
        for (let yy = y0; yy < y1; yy++) {
          for (let xx = x0; xx < x1; xx++) {
            const o = (yy * sw + xx) * 4;
            r += src[o]; g += src[o + 1]; b += src[o + 2]; a += src[o + 3]; n++;
          }
        }
        const o = (y * dw + x) * 4;
        out[o] = (r / n) | 0; out[o + 1] = (g / n) | 0; out[o + 2] = (b / n) | 0; out[o + 3] = (a / n) | 0;
      }
    }
    return out;
  }

  /* Turn RGBA into white-RGB + alpha mask (画世界Pro expects alpha as coverage) */
  function toMaskRgba(rgba) {
    const out = new Uint8Array(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      out[i] = 255; out[i + 1] = 255; out[i + 2] = 255; out[i + 3] = rgba[i + 3];
    }
    return out;
  }

  /* ---------- PNG text chunks (tEXt / iTXt / zTXt) ----------
     Used by Krita .kpp presets (PNG container with "preset"/"version" text keys). */
  function latin1Decode(b, start, end) {
    start = start || 0;
    end = end === undefined ? b.length : end;
    let s = '';
    for (let i = start; i < end; i++) s += String.fromCharCode(b[i]);
    return s;
  }

  function assertTextKey(key) {
    if (typeof key !== 'string' || !key.length || key.indexOf('\0') >= 0) {
      throw new Error('PNG 文本块键名非法');
    }
  }

  function readTextChunks(bytes) {
    const out = Object.create(null);
    if (!bytes || !isPng(bytes)) return out;
    let pos = 8;
    while (pos + 12 <= bytes.length) {
      const len = util.u32(bytes, pos);
      if (len > bytes.length - pos - 12) break;
      const type = util.ascii(bytes, pos + 4, 4);
      const data = bytes.subarray(pos + 8, pos + 8 + len);
      pos += 12 + len;
      if (type === 'tEXt') {
        let z = 0;
        while (z < data.length && data[z] !== 0) z++;
        if (z === 0 || z >= data.length) continue;
        const key = latin1Decode(data, 0, z);
        out[key] = latin1Decode(data, z + 1, data.length);
      } else if (type === 'zTXt') {
        let z = 0;
        while (z < data.length && data[z] !== 0) z++;
        if (z === 0 || z + 2 > data.length || data[z + 1] !== 0) continue;
        const key = latin1Decode(data, 0, z);
        try { out[key] = latin1Decode(zlib.inflateLimited(data.subarray(z + 2), MAX_TEXT_INFLATE)); } catch (e) { /* ignore */ }
      } else if (type === 'iTXt') {
        let z = 0;
        while (z < data.length && data[z] !== 0) z++;
        if (z === 0 || z + 3 > data.length) continue;
        const key = latin1Decode(data, 0, z);
        const compressed = data[z + 1] === 1;
        if (data[z + 1] !== 0 && data[z + 1] !== 1) continue;
        if (compressed && data[z + 2] !== 0) continue;
        let q = z + 3;
        let a = q;
        while (a < data.length && data[a] !== 0) a++;
        if (a >= data.length) continue;
        q = a + 1;
        a = q;
        while (a < data.length && data[a] !== 0) a++;
        if (a >= data.length) continue;
        const body = data.subarray(a + 1);
        try {
          out[key] = util.utf8Decode(compressed ? zlib.inflateLimited(body, MAX_TEXT_INFLATE) : body);
        } catch (e) { /* ignore */ }
      } else if (type === 'IEND') {
        break;
      }
    }
    return out;
  }

  function latin1Encode(s) {
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c > 0xff) return null;
      out[i] = c;
    }
    return out;
  }

  /* Insert tEXt (or iTXt for non-Latin-1 Unicode) chunks right after IHDR. */
  function injectText(bytes, map) {
    if (!bytes || !isPng(bytes)) throw new Error('不是有效的 PNG 图片');
    const keys = Object.keys(map);
    for (const key of keys) assertTextKey(key);
    const chunks = [];
    let pos = 8;
    let inserted = false;
    while (pos + 12 <= bytes.length) {
      const len = util.u32(bytes, pos);
      if (len > bytes.length - pos - 12) break;
      const type = util.ascii(bytes, pos + 4, 4);
      const end = pos + 12 + len;
      chunks.push(bytes.subarray(pos, end));
      pos = end;
      if (type === 'IHDR' && !inserted) {
        for (const key of keys) {
          const kb = latin1Encode(key) || util.utf8Encode(key);
          const valStr = String(map[key]);
          const latinVal = latin1Encode(valStr);
          if (latinVal !== null) {
            const data = new Uint8Array(kb.length + 1 + latinVal.length);
            data.set(kb, 0); data[kb.length] = 0; data.set(latinVal, kb.length + 1);
            chunks.push(crcChunk('tEXt', data));
          } else {
            const vb = util.utf8Encode(valStr);
            const data = new Uint8Array(kb.length + 5 + vb.length);
            data.set(kb, 0);
            // keyword \0 compressionFlag(0) compressionMethod(0) languageTag(\0) translatedKeyword(\0) utf8Text
            data.set(vb, kb.length + 5);
            chunks.push(crcChunk('iTXt', data));
          }
        }
        inserted = true;
      }
      if (type === 'IEND') break;
    }
    return util.concat([bytes.subarray(0, 8)].concat(chunks));
  }

  function injectZtxt(bytes, map) {
    if (!bytes || !isPng(bytes)) throw new Error('不是有效的 PNG 图片');
    const keys = Object.keys(map);
    for (const key of keys) assertTextKey(key);
    const chunks = [];
    let pos = 8;
    let inserted = false;
    while (pos + 12 <= bytes.length) {
      const len = util.u32(bytes, pos);
      if (len > bytes.length - pos - 12) break;
      const type = util.ascii(bytes, pos + 4, 4);
      const end = pos + 12 + len;
      chunks.push(bytes.subarray(pos, end));
      pos = end;
      if (type === 'IHDR' && !inserted) {
        for (const key of keys) {
          const kb = latin1Encode(key) || util.utf8Encode(key);
          const valStr = String(map[key]);
          const latinVal = latin1Encode(valStr);
          if (latinVal !== null) {
            const comp = zlib.deflate(latinVal, 9);
            const head = util.concat([kb, new Uint8Array([0, 0]), new Uint8Array(comp)]);
            chunks.push(crcChunk('zTXt', head));
          } else {
            const comp = zlib.deflate(util.utf8Encode(valStr), 9);
            const head = util.concat([kb, new Uint8Array([0, 1, 0, 0, 0]), new Uint8Array(comp)]);
            chunks.push(crcChunk('iTXt', head));
          }
        }
        inserted = true;
      }
      if (type === 'IEND') break;
    }
    return util.concat([bytes.subarray(0, 8)].concat(chunks));
  }

  const png = { isPng, decode, encode, encodeBlackMask, encodeRgb, encodeGray, grayToRgba, resize, toMaskRgba, readTextChunks, injectText, injectZtxt };
  if (isNode) module.exports = png;
  else root.BC = Object.assign(root.BC || {}, { png });
})(typeof globalThis !== 'undefined' ? globalThis : this);
