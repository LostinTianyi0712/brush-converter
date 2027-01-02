/* 追加：读取 Photoshop .pat 图案文件（模式 1/2/3，8 或 16 位通道，raw/PackBits） */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const pat = isNode ? require('./pat.js') : root.BC.pat;
  const util = isNode ? require('./util.js') : root.BC.util;

  function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function utf16be(b, o, units) {
    let s = '';
    for (let i = 0; i < units; i++) {
      const c = (b[o + i * 2] << 8) | b[o + i * 2 + 1];
      if (c === 0) break;
      s += String.fromCharCode(c);
    }
    return s;
  }
  function decodePlane(data, w, h, depthBytes, compression) {
    const n = w * h, rowBytes = w * depthBytes;
    if (compression === 0) {
      if (data.length < rowBytes * h) throw new Error('像素通道长度不足');
      if (depthBytes === 1) return new Uint8Array(data.subarray(0, n));
      return data.subarray(0,rowBytes * h);
    }
    // PackBits 的整张行长表在所有行数据前，必须有足够的字节填满每一行。
    let input = 2 * h;
    if (input > data.length) throw new Error('PackBits 行长表截断');
    const out = new Uint8Array(rowBytes * h);
    for (let y = 0; y < h; y++) {
      const stop = input + u16(data, y * 2);
      if (stop > data.length) throw new Error('PackBits 第 ' + (y + 1) + ' 行数据截断');
      const outAt = y * rowBytes, row = out.subarray(outAt, outAt + rowBytes);
      let pos = 0;
      while (input < stop) {
        const tag = data[input++];
        if (tag === 128) continue; // PackBits 的保留空指令。
        if (tag < 128) {
          const count = tag + 1;
          if (input + count > stop || pos + count > rowBytes) throw new Error('PackBits 直接拷贝长度无效');
          row.set(data.subarray(input, input + count), pos);
          input += count;
          pos += count;
        } else {
          const count = 257 - tag;
          if (input >= stop || pos + count > rowBytes) throw new Error('PackBits 重复段长度无效');
          row.fill(data[input++], pos, pos + count);
          pos += count;
        }
      }
      if (pos !== rowBytes) throw new Error('PackBits 第 ' + (y + 1) + ' 行像素不足');
    }
    return out;
  }

  function readPat(bytes, options) {
    if (!bytes || bytes.length < 4 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '8BPT') return [];
    if (bytes.length < 10) throw new Error('PAT 数据不完整：文件头截断');
    const count = u32(bytes, 6);
    const out = [], warnings = [];
    let p = 10;
    for (let i = 0; i < count; i++) {
      const start = p;
      let next = 0, name = '';
      try {
        if (p + 16 > bytes.length) throw new Error('缺少图案记录头');
        const mode = u32(bytes, p + 4), h = u16(bytes, p + 8), w = u16(bytes, p + 10);
        const units = u32(bytes, p + 12);
        p += 16;
        if (units > Math.floor((bytes.length - p - 1) / 2)) throw new Error('图案名称截断');
        name = utf16be(bytes, p, units);
        p += units * 2;
        const idLen = bytes[p++];
        if (p + idLen > bytes.length) throw new Error('图案 ID 截断');
        const id = String.fromCharCode.apply(null, bytes.subarray(p, p + idLen));
        p += idLen;
        let palette = null;
        if (mode === 2) {
          if (p + 772 > bytes.length) throw new Error('索引色调色板截断');
          palette = bytes.subarray(p, p + 768);
          p += 772;
        }
        if (p + 28 > bytes.length || u32(bytes, p) !== 3) throw new Error('缺少有效的像素通道表');
        const listLen = u32(bytes, p + 4), slots = u32(bytes, p + 24);
        if (listLen < 20) throw new Error('像素通道表长度无效');
        next = p + 8 + listLen;
        if (mode !== 1 && mode !== 2 && mode !== 3) {
          const modeNames = { 0: 'Bitmap(0)', 4: 'CMYK(4)', 7: 'Multichannel(7)', 8: 'Duotone(8)', 9: 'Lab(9)' };
          throw new Error('不支持的图案色彩模式 ' + (modeNames[mode] || String(mode)) + '（仅支持灰度/索引色/RGB）');
        }
        if (slots > 64) throw new Error('像素通道表长度无效');
        if (!w || !h) throw new Error('尺寸无效 ' + w + '×' + h);
        if (w * h > 100000000) throw new Error('尺寸超限 ' + w + '×' + h);
        const bound = Math.min(next, bytes.length);
        p += 28;
        const wanted = mode === 3 ? 3 : 1;
        const samples = [];
        // 只要求生成图案所必需的通道。剩余空槽与全局 phry 不参与像素。
        for (let slot = 0; slot < slots && samples.length < wanted; slot++) {
          if (p + 4 > bound) throw new Error('必需的像素通道缺失');
          const written = u32(bytes, p);
          p += 4;
          if (written === 0) throw new Error('必需的像素通道缺失');
          if (written !== 1 || p + 4 > bound) throw new Error('像素通道头无效');
          const len = u32(bytes, p);
          p += 4;
          if (!len) throw new Error('必需的像素通道缺失');
          const end = p + len;
          if (len < 23 || end > bound) throw new Error('像素通道截断');
          const top = u32(bytes, p + 4) | 0, left = u32(bytes, p + 8) | 0;
          const bottom = u32(bytes, p + 12) | 0, right = u32(bytes, p + 16) | 0;
          const depth = u16(bytes, p + 20), compression = bytes[p + 22];
          if (bottom - top !== h || right - left !== w) throw new Error('通道尺寸不匹配');
          if ((depth !== 8 && depth !== 16) || (compression !== 0 && compression !== 1))
            throw new Error('像素编码不受支持');
          samples.push(decodePlane(bytes.subarray(p + 23, end), w, h, depth / 8, compression));
          p = end;
        }
        if (samples.length !== wanted) throw new Error('必需的像素通道缺失');
        const planes = util.patternPlanes8(samples,w*h,mode);
        let gray = planes[0];
        const n = w * h;
        if (mode === 2) {
          gray = new Uint8Array(n);
          const idx = planes[0];
          for (let k = 0; k < n; k++) {
            const q = idx[k] * 3;
            gray[k] = Math.round((palette[q] + palette[q + 1] + palette[q + 2]) / 3);
          }
        } else if (mode === 3) {
          gray = new Uint8Array(n);
          for (let k = 0; k < n; k++) gray[k] = Math.round((planes[0][k] + planes[1][k] + planes[2][k]) / 3);
        }
        const item = { id, name, width:w, height:h, mode, gray };
        // Salvaged pixels are still useful. Only complete, supported 8-bit
        // records can also attest to a companion file's original tile.
        if (options?.verifyCompanion && next <= bytes.length && u16(bytes,4) === 1 &&
            u32(bytes,start) === 1 && (mode === 1 || mode === 2 || mode === 3) &&
            samples.every(plane => plane.length === n)) item.complete8 = true;
        out.push(item);
        p = next;
      } catch (error) {
        // 只有可信的记录边界才允许继续读取后面的健康图案。
        warnings.push('第 ' + (i + 1) + ' 张图案' + (name ? '「' + name + '」' : '') + '未导入：' + error.message);
        if (!next || next > bytes.length) {
          if (i + 1 < count) warnings.push('后续 ' + (count - i - 1) + ' 张图案的边界不完整，未导入。');
          break;
        }
        p = next;
      }
    }
    if (warnings.length) {
      if (!out.length) throw new Error('PAT 数据不完整：' + warnings[0]);
      Object.defineProperty(out, 'warnings', {value:warnings});
    }
    return out;
  }

  const api = { readPat: readPat };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { patRead: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
