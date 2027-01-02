/* .sut writer — rebuild a Clip Studio Paint brush material database from a template.

   A .sut is a plain SQLite 3 file:
     Manager / Node / Variant / MaterialFile / sqlite_sequence
   MaterialFile.FileData stores a (PAX/ustar) tar archive whose members are
   catalog.zip, data/material.layer (encrypted C2F), icedata/layerData.xml,
   info.zip and thumbnail/thumbnail.png (a readable 1024x1024 RGBA PNG).

   This module keeps every table row as close to the template as possible
   (raw record values, rowids, schema SQL, sqlite_sequence) and only repacks
   the tar inside selected MaterialFile rows after swapping
   thumbnail/thumbnail.png.  The whole SQLite file is then rebuilt with the
   template page size, one table b-tree per table (leaf pages + interior
   root pages + overflow chains for large BLOBs).

   Pure JS: all input/output is Uint8Array, no Node fs/Buffer usage, so it
   runs both in the Electron app and in a browser bundle.
   API:
     buildSut(templateBytes, overrides) -> Uint8Array
     overrides: [{ materialUuid? , index?, thumbnailPng: Uint8Array,
                   params?: {Variant列名: 值}, variantIndex?,
                   nodeName?: string, nodeIndex? }]
   `index` is the 0-based row position in MaterialFile (ordered by _PW_ID).
   `params` / `nodeName` 不需要 material 定位字段；variantIndex/nodeIndex 缺省时
   应用到全部 Variant / Node 行（CSP 模板的 Variant 行是同一子工具的参数副本）。 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const sqlite = isNode ? require('./sqlite.js') : root.BC.sqlite;

  const TAR_BLOCK = 512;
  const TAR_RECORD = 10240; // libarchive/bsdtar default blocking factor

  /* ------------------------------ byte helpers ------------------------------ */
  function u16(b, o) { return (b[o] << 8) | b[o + 1]; }
  function u32(b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; }
  function w16(b, o, v) { b[o] = (v >>> 8) & 0xff; b[o + 1] = v & 0xff; }
  function w32(b, o, v) { b[o] = (v >>> 24) & 0xff; b[o + 1] = (v >>> 16) & 0xff; b[o + 2] = (v >>> 8) & 0xff; b[o + 3] = v & 0xff; }
  function zeros(n) { return new Uint8Array(n); }
  function pad512(n) { return (TAR_BLOCK - (n % TAR_BLOCK)) % TAR_BLOCK; }

  /* SQLite varint length. Values here are payload sizes / rowids (<= 2^53). */
  function varintLen(v) {
    v = Math.floor(v);
    if (!(v > 0)) return 1;
    let len = 0;
    while (v > 0 && len < 9) { len++; v = Math.floor(v / 128); }
    return len;
  }

  function writeVarint(v, buf, off) {
    const digits = [];
    v = Math.floor(v);
    if (v < 0) v = 0;
    do { digits.push(v % 128); v = Math.floor(v / 128); } while (v > 0);
    // Big-endian groups: every byte except the last (least significant) one
    // carries the continuation bit.  (Reversing the low-first groups without
    // fixing the bits is the classic varint bug this replaces.)
    for (let i = digits.length - 1; i >= 0; i--) {
      buf[off++] = i === 0 ? digits[i] : (digits[i] | 0x80);
    }
    return off;
  }

  /* UTF-8 byte length without allocating (matches util.utf8Encode/TextEncoder). */
  function utf8ByteLen(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length &&
               s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  /* --------------------------- SQLite record codec --------------------------- */
  /* Serial types: 0 null, 1..6 ints, 7 float, 8/9 constant 0/1,
     12+2n blob, 13+2n text. */
  function valueSerialType(v) {
    if (v === null || v === undefined) return 0;
    if (v instanceof Uint8Array) return 12 + 2 * v.length;
    if (typeof v === 'string') return 13 + 2 * utf8ByteLen(v);
    if (typeof v === 'number') {
      if (!isFinite(v)) throw new Error('sutWrite: 不能编码 NaN/Infinity');
      if (Number.isInteger(v)) {
        if (v === 0) return 8;
        if (v === 1) return 9;
        if (v >= -128 && v <= 127) return 1;
        if (v >= -32768 && v <= 32767) return 2;
        if (v >= -8388608 && v <= 8388607) return 3;
        if (v >= -2147483648 && v <= 2147483647) return 4;
        if (v >= -140737488355328 && v <= 140737488355327) return 5;
        return 6;
      }
      return 7;
    }
    if (typeof v === 'boolean') return v ? 9 : 8;
    throw new Error('sutWrite: 无法编码的值类型 ' + typeof v);
  }

  function serialDataLen(t) {
    if (t === 0 || t === 8 || t === 9) return 0;
    if (t >= 1 && t <= 4) return t;
    if (t === 5) return 6;
    if (t === 6 || t === 7) return 8;
    return (t - 12) >> 1; // text / blob
  }

  /* Two's-complement integer bytes.  No BigInt / BigInt literals: the bundle
     must stay parseable by Chrome 61 (ES2017), like core/bru.js. */
  function encodeInteger(v, t) {
    const size = serialDataLen(t);
    if (!size) return null; // constant 0/1 serial types carry no payload
    const out = new Uint8Array(size);
    if (size <= 4) {
      let u = v;
      if (u < 0) u += Math.pow(2, size * 8); // exact: all values fit in 53 bits
      for (let i = size - 1; i >= 0; i--) { out[i] = u % 256; u = Math.floor(u / 256); }
      return out;
    }
    if (size === 6) { // 48-bit two's complement
      let u = v < 0 ? v + 281474976710656 : v;
      for (let i = 5; i >= 0; i--) { out[i] = u % 256; u = Math.floor(u / 256); }
      return out;
    }
    // 64-bit two's complement via two 32-bit halves (JS numbers are exact
    // integers up to 2^53, which covers every value SQLite would round-trip).
    let lo, hi;
    if (v >= 0) {
      lo = v % 4294967296;
      hi = Math.floor(v / 4294967296);
    } else {
      const neg = -v;
      const negLo = neg % 4294967296;
      const negHi = Math.floor(neg / 4294967296);
      lo = negLo === 0 ? 0 : 4294967296 - negLo;
      hi = (4294967296 - negHi - (negLo === 0 ? 0 : 1)) % 4294967296;
    }
    out[0] = (hi >>> 24) & 0xff; out[1] = (hi >>> 16) & 0xff;
    out[2] = (hi >>> 8) & 0xff; out[3] = hi & 0xff;
    out[4] = (lo >>> 24) & 0xff; out[5] = (lo >>> 16) & 0xff;
    out[6] = (lo >>> 8) & 0xff; out[7] = lo & 0xff;
    return out;
  }

  function encodeRecord(values) {
    const types = [];
    const parts = [];
    let dataLen = 0;
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      const t = valueSerialType(v);
      types.push(t);
      let data = null;
      if (t >= 12) data = (v instanceof Uint8Array) ? v : util.utf8Encode(v);
      else if (t === 7) {
        data = new Uint8Array(8);
        new DataView(data.buffer, data.byteOffset, 8).setFloat64(0, v, false);
      } else if (t >= 1 && t <= 6) data = encodeInteger(v, t);
      if (data) { parts.push(data); dataLen += data.length; }
    }
    let typeLen = 0;
    for (const t of types) typeLen += varintLen(t);
    let fieldLen = 1;
    let headerLen;
    for (;;) {
      headerLen = fieldLen + typeLen;
      const next = varintLen(headerLen);
      if (next === fieldLen) break;
      fieldLen = next;
    }
    const payload = new Uint8Array(headerLen + dataLen);
    let p = writeVarint(headerLen, payload, 0);
    for (const t of types) p = writeVarint(t, payload, p);
    for (const d of parts) { payload.set(d, p); p += d.length; }
    return payload;
  }

  /* Payload byte length without building the payload (used for page packing). */
  function recordSize(values) {
    let typeLen = 0;
    let dataLen = 0;
    for (let i = 0; i < values.length; i++) {
      const t = valueSerialType(values[i]);
      typeLen += varintLen(t);
      dataLen += serialDataLen(t);
    }
    let fieldLen = 1;
    for (;;) {
      const total = fieldLen + typeLen;
      const next = varintLen(total);
      if (next === fieldLen) return total + dataLen;
      fieldLen = next;
    }
  }

  /* Bytes of the payload stored on the b-tree page (rest goes to overflow). */
  function localSize(total, usable) {
    const maxLocal = usable - 35;
    if (total <= maxLocal) return total;
    const minLocal = Math.floor(((usable - 12) * 32) / 255) - 23;
    let k = minLocal + ((total - minLocal) % (usable - 4));
    if (k > maxLocal) k = minLocal;
    return k;
  }

  /* --------------------------------- tar I/O --------------------------------- */
  function tarCString(b, off, len) {
    let end = off;
    const stop = Math.min(off + len, b.length);
    while (end < stop && b[end] !== 0) end++;
    return util.utf8Decode(b.subarray(off, end));
  }

  function tarNumber(b, off, len) {
    if (b[off] & 0x80) { // GNU base-256 encoding (only non-negative sizes matter)
      let n = b[off] & 0x7f;
      for (let i = 1; i < len; i++) n = n * 256 + b[off + i];
      return n;
    }
    let i = 0;
    while (i < len && b[off + i] === 0x20) i++;
    let s = '';
    for (; i < len; i++) {
      const c = b[off + i];
      if (c === 0 || c === 0x20) break;
      s += String.fromCharCode(c);
    }
    const n = parseInt(s, 8);
    return isNaN(n) ? 0 : n;
  }

  function writeTarNumber(h, off, len, value) {
    const maxOctal = Math.pow(8, len - 1) - 1;
    if (value > maxOctal) { // GNU base-256 for absurdly large members
      let n = value;
      for (let i = len - 1; i >= 0; i--) { h[off + i] = n % 256; n = Math.floor(n / 256); }
      h[off] |= 0x80;
      return;
    }
    const digits = len - 1;
    const s = Math.floor(value).toString(8);
    for (let i = 0; i < digits; i++) h[off + i] = 0x30;
    for (let i = 0; i < s.length; i++) h[off + digits - s.length + i] = s.charCodeAt(i);
    h[off + len - 1] = 0;
  }

  function writeTarChecksum(h) {
    for (let i = 148; i < 156; i++) h[i] = 0x20;
    let sum = 0;
    for (let i = 0; i < TAR_BLOCK; i++) sum += h[i];
    const s = sum.toString(8).padStart(6, '0');
    for (let i = 0; i < 6; i++) h[148 + i] = s.charCodeAt(i);
    h[154] = 0;
    h[155] = 0x20;
  }

  function tarEntryName(h) {
    let name = tarCString(h, 0, 100);
    const magic = util.ascii(h, 257, 6).replace(/\u0000/g, '');
    if (magic === 'ustar') {
      const prefix = tarCString(h, 345, 155);
      if (prefix) name = prefix + '/' + name;
    }
    return name;
  }

  /* PAX records look like "<len> key=value\n".
     长度前缀是**字节**数（POSIX tar 规范），不是字符数：值里出现中文/日文路径时
     按字符串下标切分会整体错位（#275）。这里全程在字节层面分帧与计数。 */
  function parsePaxRecords(data) {
    const out = [];
    const n = data.length;
    let p = 0;
    while (p < n) {
      let sp = -1;
      for (let i = p; i < n && i < p + 24; i++) { if (data[i] === 0x20) { sp = i; break; } }
      if (sp < 0) break;
      let len = 0;
      let digits = true;
      for (let i = p; i < sp; i++) {
        const c = data[i];
        if (c < 0x30 || c > 0x39) { digits = false; break; }
        len = len * 10 + (c - 0x30);
      }
      if (!digits || !len || p + len > n) break;
      const recEnd = p + len;
      let vEnd = recEnd;
      if (vEnd > sp + 1 && data[vEnd - 1] === 0x0a) vEnd--;
      let eq = -1;
      for (let i = sp + 1; i < vEnd; i++) { if (data[i] === 0x3d) { eq = i; break; } }
      if (eq >= 0) {
        out.push({
          key: util.utf8Decode(data.subarray(sp + 1, eq)),
          value: util.utf8Decode(data.subarray(eq + 1, vEnd))
        });
      }
      p = recEnd;
    }
    return out;
  }

  function paxRecord(key, value) {
    const body = util.utf8Encode(' ' + key + '=' + value + '\n');
    let total = body.length + 1;
    for (let i = 0; i < 10; i++) {
      const next = body.length + String(total).length;
      if (next === total) break;
      total = next;
    }
    const head = util.utf8Encode(String(total));
    const rec = new Uint8Array(head.length + body.length);
    rec.set(head, 0);
    rec.set(body, head.length);
    return rec;
  }

  function formatPaxRecords(records) {
    const parts = [];
    let total = 0;
    for (const r of records) { const part = paxRecord(r.key, r.value); parts.push(part); total += part.length; }
    const out = new Uint8Array(total);
    let off = 0;
    for (const part of parts) { out.set(part, off); off += part.length; }
    return out;
  }

  /* Parse a tar archive (ustar + PAX). Returns entries in original order.
     Each entry: {kind:'pax'|'file', header:Uint8Array(512), data, name?, records?} */
  function parseTar(bytes) {
    const entries = [];
    let pos = 0;
    let pendingPax = [];
    while (pos + TAR_BLOCK <= bytes.length) {
      const h = bytes.subarray(pos, pos + TAR_BLOCK);
      if (!tarCString(h, 0, 100)) break; // zero block -> end of archive
      const size = tarNumber(h, 124, 12);
      const type = h[156] || 0x30;
      const dataStart = pos + TAR_BLOCK;
      if (size < 0 || dataStart + size > bytes.length) throw new Error('sutWrite: tar 成员长度越界');
      const data = bytes.subarray(dataStart, dataStart + size);
      if (type === 0x78 || type === 0x67) { // 'x' / 'g' PAX header
        const item = { kind: 'pax', header: h.slice(), data: data, type: type, records: parsePaxRecords(data) };
        entries.push(item);
        pendingPax.push(item);
      } else {
        let name = tarEntryName(h);
        for (const p of pendingPax) {
          for (const r of p.records) if (r.key === 'path') name = r.value;
        }
        entries.push({ kind: 'file', header: h.slice(), data: data, type: type, name: name });
        pendingPax = [];
      }
      pos = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    }
    return { entries: entries, logicalEnd: pos };
  }

  function isThumbnailName(name) {
    const n = String(name || '').replace(/^\.\//, '');
    return /^thumbnail\/thumbnail\.png$/i.test(n) || /(^|\/)thumbnail\.png$/i.test(n);
  }

  function tarEntryNames(parsed) {
    return parsed.entries.filter(function (e) { return e.kind === 'file'; }).map(function (e) { return e.name; });
  }

  /* Replace thumbnail/thumbnail.png (and any *[slash]thumbnail.png member) in a tar
     archive, preserving member order, headers and PAX metadata. */
  function replaceTarThumbnail(tarBytes, pngBytes) {
    const parsed = parseTar(tarBytes);
    const parts = [];
    let pending = [];
    let found = 0;

    function flushPax(target, newLen) {
      for (const p of pending) {
        let data = p.data;
        let header = p.header;
        if (target) {
          let sawSize = false;
          const recs = [];
          for (const r of p.records) {
            if (r.key === 'size') { recs.push({ key: 'size', value: String(newLen) }); sawSize = true; }
            else recs.push({ key: r.key, value: r.value });
          }
          if (sawSize) {
            data = formatPaxRecords(recs);
            header = p.header.slice();
            writeTarNumber(header, 124, 12, data.length);
            writeTarChecksum(header);
          }
        }
        parts.push(header, data, zeros(pad512(data.length)));
      }
      pending = [];
    }

    for (const item of parsed.entries) {
      if (item.kind === 'pax') { pending.push(item); continue; }
      const target = isThumbnailName(item.name);
      const data = target ? pngBytes : item.data;
      flushPax(target, pngBytes.length);
      let header = item.header;
      if (target) {
        header = item.header.slice();
        writeTarNumber(header, 124, 12, pngBytes.length);
        writeTarChecksum(header);
        found++;
      }
      parts.push(header, data, zeros(pad512(data.length)));
    }
    flushPax(false, 0);
    if (!found) {
      throw new Error('sutWrite: tar 里没有 thumbnail/thumbnail.png（成员: ' +
        tarEntryNames(parsed).join(', ') + '）');
    }
    parts.push(zeros(2 * TAR_BLOCK)); // end of archive
    const blocking = (tarBytes.length % TAR_RECORD === 0 && tarBytes.length >= TAR_RECORD) ? TAR_RECORD : TAR_BLOCK;
    const total = util.concat(parts);
    if (total.length % blocking) return util.concat([total, zeros(blocking - (total.length % blocking))]);
    return total;
  }

  /* --- 笔尖（笔刷图案）位图：material*.layer 里嵌着一张 PNG --------------------
     .sut 的 MaterialFile.FileData 是 tar，里面 data/material*.layer 是 CELSYS 的
     C2F 容器（外层分节 + 内部一份文档）。容器里能看到一张 PNG（第三方 CSP2PC 就是
     按 PNG 签名取这张图当笔尖）。
     ⚠ 实测结论（第133轮，桌面版 CSP 5.1.5 导入+画线）：**素材库来源的层**里这张
     PNG 只有 IHDR/pHYs/tEXt 是标准块，IDAT 之后接的是 CELSYS 私有位流（chunk 链
     在第一个 IDAT 之后就断了），所以换掉 PNG 像素 CSP 解不出来 → 笔尖退化成实心圆。
     只有 **CSP 自己写出的层**（用户新建笔刷再导出）里才是真正的标准 PNG。
     因此下面的同长度替换只对「CSP 原生层」有意义，替换素材库模板层不会生效。
     PNG 靠前后偏移定位，所以只做同长度替换：新 PNG ≤ 原槽位长度、像素尺寸一致，
     不足部分在 IEND 之后补 0，其余字节原样保留。 */
  const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  function findEmbeddedPng(bytes) {
    if (!(bytes instanceof Uint8Array) || bytes.length < 32) return null;
    let start = -1;
    for (let i = 0; i + 8 <= bytes.length; i++) {
      if (bytes[i] !== PNG_SIG[0]) continue;
      let ok = true;
      for (let k = 1; k < 8; k++) { if (bytes[i + k] !== PNG_SIG[k]) { ok = false; break; } }
      if (ok) { start = i; break; }
    }
    if (start < 0 || start + 26 > bytes.length) return null;
    let iend = -1;
    for (let i = start; i + 4 <= bytes.length; i++) {
      if (bytes[i] === 0x49 && bytes[i + 1] === 0x45 && bytes[i + 2] === 0x4e && bytes[i + 3] === 0x44) iend = i;
    }
    if (iend < 0) return null;
    const end = iend + 8; // "IEND" + 4 字节 CRC（IEND 的 chunk 长度字段为 0）
    const width = u32(bytes, start + 16), height = u32(bytes, start + 20);
    if (!width || !height || width > 100000 || height > 100000) return null;
    return { offset: start, length: end - start, width: width, height: height };
  }

  /* 在 layer 字节里用 newPng 覆盖原 PNG，保持总长度不变（尾部补 0）。 */
  function spliceLayerPng(layerBytes, pngBytes) {
    const slot = findEmbeddedPng(layerBytes);
    if (!slot) throw new Error('sutWrite: layer 里没有可替换的明文 PNG（CELSYS 私有编码）');
    if (!isPngBytes(pngBytes)) throw new Error('sutWrite: 笔尖不是 PNG');
    const w = u32(pngBytes, 16), h = u32(pngBytes, 20);
    if (w !== slot.width || h !== slot.height) {
      throw new Error('sutWrite: 笔尖尺寸必须与模板槽位一致（' + slot.width + 'x' + slot.height + '，实际 ' + w + 'x' + h + '）');
    }
    if (pngBytes.length > slot.length) {
      throw new Error('sutWrite: 笔尖 PNG 超出模板槽位（' + pngBytes.length + ' > ' + slot.length + ' 字节）');
    }
    const out = layerBytes.slice();
    out.set(pngBytes, slot.offset);
    for (let i = slot.offset + pngBytes.length; i < slot.offset + slot.length; i++) out[i] = 0;
    return out;
  }

  /* 把 tar 里指定成员的内容整体换成 newData（长度必须与原成员相同）。 */
  function replaceTarMemberSameLength(tarBytes, memberName, newData) {
    const parsed = parseTar(tarBytes);
    const want = String(memberName || '').replace(/^\.\//, '');
    const parts = [];
    let found = 0;
    for (const item of parsed.entries) {
      if (item.kind !== 'file') { parts.push(item.header, item.data, zeros(pad512(item.data.length))); continue; }
      const name = String(item.name || '').replace(/^\.\//, '');
      if (name !== want) { parts.push(item.header, item.data, zeros(pad512(item.data.length))); continue; }
      if (newData.length !== item.data.length) {
        throw new Error('sutWrite: 成员 ' + want + ' 长度不能变（' + item.data.length + ' → ' + newData.length + '）');
      }
      parts.push(item.header, newData, zeros(pad512(newData.length)));
      found++;
    }
    if (!found) throw new Error('sutWrite: tar 里没有成员 ' + want + '（成员: ' + tarEntryNames(parsed).join(', ') + '）');
    parts.push(zeros(2 * TAR_BLOCK));
    const blocking = (tarBytes.length % TAR_RECORD === 0 && tarBytes.length >= TAR_RECORD) ? TAR_RECORD : TAR_BLOCK;
    const total = util.concat(parts);
    if (total.length % blocking) return util.concat([total, zeros(blocking - (total.length % blocking))]);
    return total;
  }

  /* 从 Variant.BrushPatternImageArray 的 UTF-16 引用里取「笔尖图案」的 tar 成员名，
     形如 ".:12:45:a338...:data:material_0.layer" → data/material_0.layer。 */
  function referencedMemberName(blob) {
    if (!(blob instanceof Uint8Array) || blob.length < 4) return null;
    let s = '';
    for (let i = 0; i + 1 < blob.length; i += 2) {
      const c = blob[i] | (blob[i + 1] << 8);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    const m = /data[:\/]([^:\/]+\.layer)$/i.exec(s);
    return m ? 'data/' + m[1] : null;
  }

  function layerEntries(parsed) {
    return parsed.entries.filter(function (e) { return e.kind === 'file' && /\.layer$/i.test(String(e.name || '')); });
  }

  function sutWriteTarNames(tarBytes) {
    return parseTar(tarBytes).entries.filter(function (e) { return e.kind === 'file'; })
      .map(function (e) { return String(e.name || '').replace(/^\.\//, ''); });
  }

  function findMaterialTar(db) {
    const material = (db.tables || []).filter(function (t) { return t.name === 'MaterialFile'; })[0];
    if (!material) return null;
    const colData = material.columns.indexOf('FileData');
    if (colData < 0) return null;
    return { material: material, colData: colData };
  }

  /* 描述模板里「笔尖图案」那张 PNG 的槽位：{ member, width, height, byteLength }。
     convert 层据此把笔尖缩放/压缩到槽位内；拿不到时返回 null（保持模板笔尖）。 */
  function inspectTipSlot(templateBytes) {
    let db;
    try { db = sqlite.read(templateBytes); } catch (e) { return null; }
    const info = findMaterialTar(db);
    if (!info) return null;
    const variant = (db.tables || []).filter(function (t) { return t.name === 'Variant'; })[0];
    let want = null;
    if (variant && variant.columns.indexOf('BrushPatternImageArray') >= 0) {
      const v = variant.rows[0] && variant.rows[0].BrushPatternImageArray;
      want = referencedMemberName(v instanceof Uint8Array ? v : null);
    }
    let fallback = null;
    for (const row of info.material.rows) {
      const tar = row.values ? row.values[info.colData] : row.FileData;
      if (!(tar instanceof Uint8Array)) continue;
      let parsed;
      try { parsed = parseTar(tar); } catch (e) { continue; }
      for (const entry of layerEntries(parsed)) {
        const png = findEmbeddedPng(entry.data);
        if (!png) continue;
        const slot = { member: String(entry.name).replace(/^\.\//, ''), width: png.width, height: png.height, byteLength: png.length };
        if (want && slot.member === want) return slot;
        if (!fallback) fallback = slot;
      }
    }
    return fallback;
  }

  /* ---------------------------- input normalisation --------------------------- */
  /* 新的 16 字节 v4 UUID（Node 与浏览器都能跑：优先 WebCrypto，退回 Math.random）。 */
  function freshUuidBytes() {
    const b = new Uint8Array(16);
    const g = (typeof globalThis !== 'undefined' && globalThis.crypto && globalThis.crypto.getRandomValues)
      ? globalThis.crypto : null;
    if (g) g.getRandomValues(b);
    else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return b;
  }

  function isPngBytes(b) {
    return !!b && b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  }

  /* override 支持三类（可任意组合在同一对象里，也可分开传）：
       1) 缩略图替换：{ index? | materialUuid?, thumbnailPng: Uint8Array }
       2) Variant 参数覆写：{ params: {列名: 值}, variantIndex?: number }
   也有 3) Manager 覆写：{ managerParams: {列名: 值} }（压力曲线走这里）
          —— variantIndex 缺省时应用到全部 Variant 行（CSP 模板的多个 Variant 是
             同一子工具的参数副本，Node.NodeVariantID 会引用其中特定行，全部覆写
             才能保证读回一致）
       3) Node 重命名：{ nodeName: string, nodeIndex?: number }
     纯参数/重命名的 override 不需要 material 定位字段。 */
  function normalizeOverrides(overrides) {
    if (overrides === null || overrides === undefined) return [];
    const list = Array.isArray(overrides) ? overrides : [overrides];
    return list.map(function (o, i) {
      if (!o || typeof o !== 'object') throw new Error('sutWrite: overrides[' + i + '] 不是对象');
      const hasThumb = o.thumbnailPng !== undefined;
      const hasPattern = o.patternPng !== undefined;
      const hasParams = o.params !== undefined;
      const hasManagerParams = o.managerParams !== undefined;
      const hasName = o.nodeName !== undefined;
      const hasRows = o.tableRows !== undefined;
      if (!hasThumb && !hasPattern && !hasParams && !hasManagerParams && !hasName && !hasRows) {
        throw new Error('sutWrite: overrides[' + i + '] 需要 thumbnailPng / patternPng / params / managerParams / nodeName 之一');
      }
      if (hasManagerParams && (!o.managerParams || typeof o.managerParams !== 'object' || Array.isArray(o.managerParams))) {
        throw new Error('sutWrite: overrides[' + i + '].managerParams 必须是 {列名: 值} 对象');
      }
      if (hasRows && (!o.tableRows || typeof o.tableRows !== 'object' || Array.isArray(o.tableRows))) {
        throw new Error('sutWrite: tableRows 必须是表名到记录数组的对象');
      }
      if (hasThumb) {
        if (!isPngBytes(o.thumbnailPng)) throw new Error('sutWrite: overrides[' + i + '].thumbnailPng 不是 PNG');
        if (o.index !== undefined && (!Number.isInteger(o.index) || o.index < 0)) {
          throw new Error('sutWrite: overrides[' + i + '].index 必须是非负整数');
        }
        // 无定位字段时默认替换全部 MaterialFile 行（CSP 读哪行都拿到新缩略图）
        o._allMaterials = (o.materialUuid === undefined && o.index === undefined);
      }
      if (hasPattern) {
        if (!isPngBytes(o.patternPng)) throw new Error('sutWrite: overrides[' + i + '].patternPng 不是 PNG');
      }
      if (hasParams) {
        if (!o.params || typeof o.params !== 'object' || Array.isArray(o.params)) {
          throw new Error('sutWrite: overrides[' + i + '].params 必须是 {列名: 值} 对象');
        }
        if (o.variantIndex !== undefined && (!Number.isInteger(o.variantIndex) || o.variantIndex < 0)) {
          throw new Error('sutWrite: overrides[' + i + '].variantIndex 必须是非负整数');
        }
      }
      if (hasName) {
        if (typeof o.nodeName !== 'string' || !o.nodeName.length) {
          throw new Error('sutWrite: overrides[' + i + '].nodeName 必须是非空字符串');
        }
        if (o.nodeIndex !== undefined && (!Number.isInteger(o.nodeIndex) || o.nodeIndex < 0)) {
          throw new Error('sutWrite: overrides[' + i + '].nodeIndex 必须是非负整数');
        }
      }
      return o;
    });
  }

  /* CSP stores the material UUID inside CatalogPath/OriginalPath strings that
     look like ".:12:45:a3386b6092-144c-..."; MaterialUuid itself is often empty.
     Compare UUIDs ignoring dashes/prefixes. */
  function normalizeUuid(v) {
    return String(v === null || v === undefined ? '' : v).toLowerCase().replace(/[^0-9a-f]/g, '');
  }

  function resolveMaterialRow(rows, columns, override, label) {
    const iUuid = columns.indexOf('MaterialUuid');
    if (override.materialUuid !== undefined && override.materialUuid !== null) {
      const want = normalizeUuid(override.materialUuid);
      if (want) {
        let hits = [];
        if (iUuid >= 0) {
          for (let i = 0; i < rows.length; i++) {
            if (normalizeUuid(rows[i].values[iUuid]) === want) hits.push(i);
          }
        }
        if (!hits.length) {
          // fallback: UUID embedded in CatalogPath / OriginalPath
          const pathCols = ['CatalogPath', 'OriginalPath']
            .map(function (c) { return columns.indexOf(c); })
            .filter(function (i) { return i >= 0; });
          for (let i = 0; i < rows.length; i++) {
            for (const ci of pathCols) {
              const blob = normalizeUuid(rows[i].values[ci]);
              if (blob && blob.indexOf(want) >= 0) { hits.push(i); break; }
            }
          }
        }
        if (hits.length === 1) return rows[hits[0]];
        if (hits.length > 1) {
          throw new Error('sutWrite: materialUuid=' + override.materialUuid +
            ' 匹配到多行 MaterialFile（' + hits.join(', ') + '），请改用 index');
        }
      }
      throw new Error('sutWrite: 模板里没有 materialUuid=' + override.materialUuid +
        ' 的材质行（可用 index 指定行号）');
    }
    const idx = override.index;
    if (idx >= rows.length) {
      throw new Error('sutWrite: MaterialFile 只有 ' + rows.length + ' 行，index=' + idx + ' 越界');
    }
    return rows[idx];
  }

  /* --------------------------------- builder --------------------------------- */
  function buildSut(templateBytes, overrides) {
    if (!(templateBytes instanceof Uint8Array)) throw new Error('sutWrite: templateBytes 必须是 Uint8Array');
    if (!sqlite.isSqlite(templateBytes)) throw new Error('sutWrite: 模板不是 SQLite 数据库（.sut）');
    const db = sqlite.read(templateBytes);
    const pageSize = db.pageSize;
    if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
      throw new Error('sutWrite: 不支持的 SQLite 页大小 ' + pageSize);
    }
    const reserved = templateBytes[20] || 0;
    const usable = pageSize - reserved;
    if (usable < 480) throw new Error('sutWrite: 页可用空间太小');
    if (db.encoding !== 1) {
      throw new Error('sutWrite: 暂只支持 UTF-8 文本编码的模板（encoding=' + db.encoding + '）');
    }
    if (!Array.isArray(db.master) || !db.master.length) throw new Error('sutWrite: 模板缺少 sqlite_master');

    /* --- clone tables from raw records (keeps every stored value + rowid) --- */
    const tables = db.tables.map(function (t) {
      const raw = (t.rawRows && t.rawRows.length !== undefined) ? t.rawRows : (t.rows || []);
      return {
        name: t.name,
        sql: t.sql,
        columns: t.columns || [],
        rootPage: t.rootPage,
        rows: raw.map(function (r) {
          if (r.values) return { rowid: r.rowid, values: r.values.slice() };
          // fallback for older sqlite.js: rows keyed by column name
          return { rowid: r._rowid, values: (t.columns || []).map(function (c) { return r[c]; }) };
        })
      };
    });
    const tableByName = {};
    for (const t of tables) tableByName[t.name] = t;

    /* --- replace thumbnails inside MaterialFile.FileData （无素材层的模板跳过） --- */
    const material = tableByName.MaterialFile;
    const list = normalizeOverrides(overrides);
    // Explicit replacement is used only when creating new, owned material
    // databases. Native parameter patches never supply this option.
    for (const o of list) {
      for (const name of Object.keys(o.tableRows || {})) {
        const t = tableByName[name], rows = o.tableRows[name];
        if (!t || !Array.isArray(rows)) throw new Error('sutWrite: 无效表记录替换 ' + name);
        const seen = new Set();
        t.rows = rows.map(function (r) {
          if (!r || !Number.isSafeInteger(r.rowid) || r.rowid <= 0 || seen.has(r.rowid) ||
              !Array.isArray(r.values) || r.values.length > t.columns.length) {
            throw new Error('sutWrite: 无效记录 ' + name);
          }
          seen.add(r.rowid);
          return { rowid: r.rowid, values: r.values.slice() };
        });
      }
    }
    const needsMaterial = list.some(function (o) { return o.thumbnailPng !== undefined || o.patternPng !== undefined; });
    if (!material && needsMaterial) {
      throw new Error('sutWrite: 模板里没有 MaterialFile 表（无素材层），不能覆写缩略图/笔尖图案');
    }
    const colData = material ? material.columns.indexOf('FileData') : -1;
    if (material && colData < 0) throw new Error('sutWrite: MaterialFile 没有 FileData 列');
    const replaced = [];
    if (material) {
      for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (o.thumbnailPng === undefined) continue; // 纯 params / nodeName 覆写
      if (o._allMaterials) {
        for (const row of material.rows) {
          const oldTar = row.values[colData];
          if (!(oldTar instanceof Uint8Array)) continue;
          row.values[colData] = replaceTarThumbnail(oldTar, o.thumbnailPng);
          replaced.push({ rowid: row.rowid, index: material.rows.indexOf(row) });
        }
        continue;
      }
      const row = resolveMaterialRow(material.rows, material.columns, o, 'overrides[' + i + ']');
      const oldTar = row.values[colData];
      if (!(oldTar instanceof Uint8Array)) throw new Error('sutWrite: 目标 MaterialFile 行没有 FileData');
      row.values[colData] = replaceTarThumbnail(oldTar, o.thumbnailPng);
      replaced.push({ rowid: row.rowid, index: material.rows.indexOf(row) });
      }
    }

    /* --- 笔尖图案位图写入：layer 里的明文 PNG 同长度替换 --- */
    const patternWrites = [];
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (o.patternPng === undefined) continue;
      let wantMember = o.patternMember || null;
      if (!wantMember) {
        const slot = inspectTipSlot(templateBytes);
        wantMember = slot && slot.member;
      }
      if (!wantMember) throw new Error('sutWrite: 模板里找不到可写入的笔尖图案 layer');
      let row = null;
      if (o.materialUuid !== undefined || o.index !== undefined) {
        row = resolveMaterialRow(material.rows, material.columns, o, 'overrides[' + i + ']');
      } else {
        // 没指定行时：找 FileData 里真的含该 layer 成员的那一行
        for (const cand of material.rows) {
          const tar = cand.values[colData];
          if (!(tar instanceof Uint8Array)) continue;
          let names = [];
          try { names = sutWriteTarNames(tar); } catch (e) { continue; }
          if (names.indexOf(wantMember) >= 0) { row = cand; break; }
        }
      }
      if (!row) throw new Error('sutWrite: 没有 MaterialFile 行包含成员 ' + wantMember);
      const oldTar = row.values[colData];
      if (!(oldTar instanceof Uint8Array)) throw new Error('sutWrite: 目标 MaterialFile 行没有 FileData');
      const parsed = parseTar(oldTar);
      const entry = parsed.entries.filter(function (e) { return e.kind === 'file' && String(e.name).replace(/^\.\//, '') === wantMember; })[0];
      if (!entry) throw new Error('sutWrite: tar 里没有成员 ' + wantMember);
      const newLayer = spliceLayerPng(entry.data, o.patternPng);
      row.values[colData] = replaceTarMemberSameLength(oldTar, wantMember, newLayer);
      patternWrites.push({ rowid: row.rowid, member: wantMember });
    }

    /* --- Variant 参数覆写（应用到全部 Variant 行，或 variantIndex 指定行） --- */
    const variantTable = tableByName.Variant;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (!o.params) continue;
      if (!variantTable) throw new Error('sutWrite: 模板里没有 Variant 表，无法覆写参数');
      const rows = (o.variantIndex === undefined)
        ? variantTable.rows
        : [variantTable.rows[o.variantIndex]];
      for (const row of rows) {
        if (!row) throw new Error('sutWrite: variantIndex=' + o.variantIndex + ' 越界');
        for (const col in o.params) {
          const ci = variantTable.columns.indexOf(col);
          if (ci < 0) throw new Error('sutWrite: Variant 表没有列 ' + col);
          row.values[ci] = o.params[col];
        }
      }
    }

    /* --- Manager 覆写（第417轮）：CSP 的压力曲线 `Manager.PressureGraph` 在这里。
       Manager 只有一行（整个子工具的全局设置），所以不提供 index。 --- */
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (!o.managerParams) continue;
      const mgr = tableByName.Manager;
      if (!mgr || !mgr.rows.length) throw new Error('sutWrite: 模板里没有 Manager 表，无法覆写');
      const row = mgr.rows[0];
      for (const col in o.managerParams) {
        const ci = mgr.columns.indexOf(col);
        if (ci < 0) throw new Error('sutWrite: Manager 表没有列 ' + col);
        row.values[ci] = o.managerParams[col];
      }
    }

    /* --- 【第424轮（作者：Lead）】身份唯一化：每份导出必须是新素材 ---
       实测（`_probe/r423-csp-effector/check_uuid.py`）：改动前同一模板导出的两份 `.sut`
       `Manager.RootUuid` 与 `Node.NodeUuid` **完全相同**（都是模板里的 c75031e3…），
       CSP 导入第二份时按重复素材处理 —— **静默不收**（用户实测「另外一个导入不了」）。
       CSP 自己导出的文件（`C_CSP原生再导出.sut`）是 20be9272…，即每次都换。
       这里给 Manager.RootUuid 与所有 Node.NodeUuid 写同一个新的 v4 UUID：
       两者在原生样本里本来就相等（RootUuid == NodeUuid），保持一致。

       【第428轮（作者：Lead）】只在**真的产出了一支新素材**时才换身份：
       原生 `.sut` 未改任何参数重导出时，输出必须与输入逐字节相同（`sut_preservation_test` /
       `sut_write_test` 的「空 overrides 重建应无任何数据变化」锁着这条），换 UUID 会打破它。
       判据 = 本次 overrides 里有实际写入（params / managerParams 非空，或改了 nodeName）。
       纯透传（params 全是空对象）时不换。 */
    const authored = list.some(function (o) {
      return !!o && (o.nodeName !== undefined ||
        (o.params && Object.keys(o.params).length > 0) ||
        (o.managerParams && Object.keys(o.managerParams).length > 0));
    });
    if (authored) (function () {
      const mgr = tableByName.Manager;
      const node = tableByName.Node;
      if (!mgr || !mgr.rows.length) return;
      const isNonZeroUuid = function (v) {
        if (!(v instanceof Uint8Array) || v.length !== 16) return false;
        for (let i = 0; i < 16; i++) if (v[i] !== 0) return true;
        return false;
      };
      const getCol = function (t, row, name) {
        const ci = t.columns.indexOf(name);
        return ci >= 0 ? row.values[ci] : undefined;
      };
      const setCol = function (t, row, name, val) {
        const ci = t.columns.indexOf(name);
        if (ci >= 0) row.values[ci] = val;
      };
      const uuidMap = Object.create(null);
      const mapOrAlloc = function (v) {
        if (!isNonZeroUuid(v)) return null;
        const hex = util.toHex(v);
        if (!uuidMap[hex]) uuidMap[hex] = freshUuidBytes();
        return uuidMap[hex];
      };
      const mgrRow = mgr.rows[0];
      const oldRoot = getCol(mgr, mgrRow, 'RootUuid');
      const newRoot = mapOrAlloc(oldRoot) || freshUuidBytes();
      setCol(mgr, mgrRow, 'RootUuid', newRoot);
      const usedNodeHex = Object.create(null);
      if (node && node.rows.length) {
        for (const r of node.rows) {
          const oldNode = getCol(node, r, 'NodeUuid');
          if (isNonZeroUuid(oldNode)) {
            const hex = util.toHex(oldNode);
            if (!usedNodeHex[hex]) {
              usedNodeHex[hex] = true;
              setCol(node, r, 'NodeUuid', mapOrAlloc(oldNode));
            } else {
              setCol(node, r, 'NodeUuid', freshUuidBytes());
            }
          } else {
            setCol(node, r, 'NodeUuid', node.rows.length === 1 ? newRoot : freshUuidBytes());
          }
        }
      }
      const remapRef = function (t, row, name) {
        const oldRef = getCol(t, row, name);
        if (!isNonZeroUuid(oldRef)) return;
        const hex = util.toHex(oldRef);
        if (uuidMap[hex]) setCol(t, row, name, uuidMap[hex]);
      };
      remapRef(mgr, mgrRow, 'CurrentNodeUuid');
      if (node && node.rows.length) {
        for (const r of node.rows) {
          remapRef(node, r, 'NodeNextUuid');
          remapRef(node, r, 'NodeFirstChildUuid');
          remapRef(node, r, 'NodeSelectedUuid');
        }
      }
    })();

    /* --- Node 重命名（应用到全部 Node 行，或 nodeIndex 指定行） --- */
    const nodeTable = tableByName.Node;
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (o.nodeName === undefined) continue;
      if (!nodeTable) throw new Error('sutWrite: 模板里没有 Node 表，无法重命名');
      const ni = nodeTable.columns.indexOf('NodeName');
      if (ni < 0) throw new Error('sutWrite: Node 表没有 NodeName 列');
      const rows = (o.nodeIndex === undefined)
        ? nodeTable.rows
        : [nodeTable.rows[o.nodeIndex]];
      for (const row of rows) {
        if (!row) throw new Error('sutWrite: nodeIndex=' + o.nodeIndex + ' 越界');
        row.values[ni] = o.nodeName;
      }
    }

    /* --- verify every table has a supported rowid b-tree root --- */
    for (const t of tables) {
      if (!t.rootPage) throw new Error('sutWrite: 表 ' + t.name + ' 没有 b-tree 根页（WITHOUT ROWID 暂不支持）');
      const off = (t.rootPage - 1) * pageSize + (t.rootPage === 1 ? 100 : 0);
      const type = templateBytes[off];
      if (type !== 0x0d && type !== 0x05) {
        throw new Error('sutWrite: 表 ' + t.name + ' 的根页不是 rowid 表 b-tree（WITHOUT ROWID/WAL 暂不支持）');
      }
    }
    for (const obj of db.master) {
      if (obj.type === 'index') {
        throw new Error('sutWrite: 模板含索引 ' + obj.name + '，暂不支持重建（CSP .sut 一般没有索引）');
      }
    }

    /* --- page pool: page 1 is reserved for sqlite_master --- */
    const pages = [new Uint8Array(pageSize)];
    function allocPage() { pages.push(new Uint8Array(pageSize)); return pages.length; }

    function prepareRow(row) {
      const payloadLen = recordSize(row.values);
      const local = localSize(payloadLen, usable);
      const cellSize = varintLen(payloadLen) + varintLen(row.rowid) + local +
        (local < payloadLen ? 4 : 0);
      return { rowid: row.rowid, values: row.values, payloadLen: payloadLen, local: local, cellSize: cellSize };
    }

    /* Pack rows into leaf pages: cell pointer array (2 bytes/cell) + cell bytes. */
    function partitionRows(rows, pageCapacity) {
      const groups = [];
      let cur = [];
      let used = 0;
      for (const row of rows) {
        const need = row.cellSize + 2;
        if (cur.length && used + need > pageCapacity) { groups.push(cur); cur = []; used = 0; }
        if (!cur.length && need > pageCapacity) {
          throw new Error('sutWrite: 页太小，放不下一行记录（pageSize=' + pageSize + '）');
        }
        cur.push(row);
        used += need;
      }
      if (cur.length) groups.push(cur);
      return groups;
    }

    /* Group child nodes into interior pages. The capacity is the PAGE-1
       capacity (usable-112) for every level, which is 100 bytes more
       conservative than needed for normal pages but guarantees the root of
       sqlite_master fits on page 1. */
    function groupInteriors(nodes) {
      const cap = usable - 112;
      const groups = [];
      let cur = [];
      let cost = 4; // right-most child pointer
      for (const node of nodes) {
        if (!cur.length) { cur = [node]; cost = 4; continue; }
        const add = 4 + varintLen(cur[cur.length - 1].maxKey) + 2; // previous last becomes a cell
        if (cost + add <= cap) { cur.push(node); cost += add; }
        else { groups.push(cur); cur = [node]; cost = 4; }
      }
      if (cur.length) groups.push(cur);
      // A trailing group with a single child would create a 0-cell interior
      // page; move one child from the previous group.
      while (groups.length > 1 && groups[groups.length - 1].length < 2) {
        const prev = groups[groups.length - 2];
        if (prev.length > 2) groups[groups.length - 1].unshift(prev.pop());
        else { prev.push.apply(prev, groups.pop()); }
      }
      for (const g of groups) {
        if (g.length < 2) throw new Error('sutWrite: 内部页子节点不足');
      }
      return groups;
    }

    function makeLevel(nodes) {
      return groupInteriors(nodes).map(function (group) {
        return { kind: 'interior', children: group, maxKey: group[group.length - 1].maxKey };
      });
    }

    /* Build a table b-tree plan. master=true means the root must end up on
       page 1 (a leaf if everything fits, otherwise an interior page). */
    function buildTree(preparedRows, master) {
      let leafGroups;
      let forceInteriorRoot = false;
      if (!preparedRows.length) {
        leafGroups = [[]];
      } else if (master) {
        let need = 0;
        for (const r of preparedRows) need += r.cellSize + 2;
        if (need <= usable - 108) {
          leafGroups = [preparedRows];
        } else {
          leafGroups = partitionRows(preparedRows, usable - 8);
          if (leafGroups.length === 1) {
            if (preparedRows.length >= 2) {
              const mid = Math.ceil(preparedRows.length / 2);
              leafGroups = [preparedRows.slice(0, mid), preparedRows.slice(mid)];
            } else {
              // Single sqlite_master row exceeds page 1 capacity (usable - 108):
              // hang a 0-cell interior root on page 1 pointing to a dedicated leaf page.
              forceInteriorRoot = true;
            }
          }
        }
      } else {
        leafGroups = partitionRows(preparedRows, usable - 8);
      }
      let nodes = leafGroups.map(function (rows) {
        return { kind: 'leaf', rows: rows, maxKey: rows.length ? rows[rows.length - 1].rowid : 0 };
      });
      if (nodes.length === 1) {
        return forceInteriorRoot
          ? { kind: 'interior', children: nodes, maxKey: nodes[0].maxKey }
          : nodes[0];
      }
      while (nodes.length > 1) nodes = makeLevel(nodes);
      return nodes[0];
    }

    function assignPages(node, pageNo) {
      node.pageNo = pageNo;
      if (node.kind === 'interior') {
        for (const child of node.children) assignPages(child, allocPage());
      }
    }

    /* ---- plan all tables, then master rows (their rootpage fields change) ---- */
    const plans = tables.map(function (t) {
      const prepared = t.rows.slice().sort(function (a, b) { return a.rowid - b.rowid; }).map(prepareRow);
      return { table: t, tree: buildTree(prepared, false) };
    });
    for (const plan of plans) {
      const rootPage = allocPage();
      plan.table.rootPage = rootPage;
      assignPages(plan.tree, rootPage);
    }

    const masterRows = db.master.map(function (obj) {
      let root = 0;
      if (obj.type === 'table') {
        const t = tableByName[obj.name];
        if (!t) throw new Error('sutWrite: sqlite_master 里的表 ' + obj.name + ' 没有数据');
        root = t.rootPage;
      } else if (obj.type !== 'view' && obj.type !== 'trigger') {
        throw new Error('sutWrite: 不支持的 sqlite_master 对象类型 ' + obj.type);
      }
      return { rowid: obj.rowid, values: [obj.type, obj.name, obj.tblName, root, obj.sql] };
    });
    const masterPrepared = masterRows.map(prepareRow);
    const masterTree = buildTree(masterPrepared, true);
    assignPages(masterTree, 1);

    /* ------------------------------ page writers ------------------------------ */
    function writeOverflowChain(data) {
      const chunk = usable - 4;
      const count = Math.ceil(data.length / chunk);
      const nums = [];
      for (let i = 0; i < count; i++) nums.push(allocPage());
      for (let i = 0; i < count; i++) {
        const buf = pages[nums[i] - 1];
        buf.fill(0);
        w32(buf, 0, i + 1 < count ? nums[i + 1] : 0);
        const off = i * chunk;
        const take = Math.min(chunk, data.length - off);
        buf.set(data.subarray(off, off + take), 4);
      }
      return nums[0];
    }

    function writeCellStart(buf, hdr, pos) {
      // For 65536-byte pages the 2-byte field uses 0 to mean 65536.
      w16(buf, hdr + 5, pos === 65536 ? 0 : pos);
    }

    function writeLeaf(node) {
      const buf = pages[node.pageNo - 1];
      buf.fill(0);
      const hdr = node.pageNo === 1 ? 100 : 0;
      const ptrs = [];
      let content = usable;
      const rows = node.rows;
      for (const row of rows) {
        const payload = encodeRecord(row.values);
        if (payload.length !== row.payloadLen) {
          throw new Error('sutWrite: 内部记录长度不一致 (' + payload.length + ' != ' + row.payloadLen + ')');
        }
        const local = localSize(payload.length, usable);
        let firstOverflow = 0;
        if (local < payload.length) firstOverflow = writeOverflowChain(payload.subarray(local));
        const cellLen = varintLen(payload.length) + varintLen(row.rowid) + local +
          (local < payload.length ? 4 : 0);
        const cellOff = content - cellLen;
        let p = writeVarint(payload.length, buf, cellOff);
        p = writeVarint(row.rowid, buf, p);
        buf.set(payload.subarray(0, local), p);
        p += local;
        if (local < payload.length) w32(buf, p, firstOverflow);
        content = cellOff;
        ptrs.push(cellOff);
      }
      if (hdr + 8 + ptrs.length * 2 > content) {
        throw new Error('sutWrite: 叶页空间不足（pageNo=' + node.pageNo + '）');
      }
      buf[hdr] = 0x0d;
      w16(buf, hdr + 1, 0);       // first freeblock
      w16(buf, hdr + 3, rows.length);
      writeCellStart(buf, hdr, content);
      buf[hdr + 7] = 0;           // fragmented free bytes
      for (let i = 0; i < ptrs.length; i++) w16(buf, hdr + 8 + i * 2, ptrs[i]);
    }

    function writeInterior(node) {
      const buf = pages[node.pageNo - 1];
      buf.fill(0);
      const hdr = node.pageNo === 1 ? 100 : 0;
      const children = node.children;
      const n = children.length - 1; // cells; last child is the right-most pointer
      const ptrs = [];
      let content = usable;
      for (let i = 0; i < n; i++) {
        const child = children[i];
        const cellLen = 4 + varintLen(child.maxKey);
        const cellOff = content - cellLen;
        w32(buf, cellOff, child.pageNo);
        writeVarint(child.maxKey, buf, cellOff + 4);
        content = cellOff;
        ptrs.push(cellOff);
      }
      buf[hdr] = 0x05;
      w16(buf, hdr + 1, 0);
      w16(buf, hdr + 3, n);
      writeCellStart(buf, hdr, content);
      buf[hdr + 7] = 0;
      w32(buf, hdr + 8, children[children.length - 1].pageNo);
      for (let i = 0; i < ptrs.length; i++) w16(buf, hdr + 12 + i * 2, ptrs[i]);
    }

    function writeTree(node) {
      if (node.kind === 'leaf') { writeLeaf(node); return; }
      for (const child of node.children) writeTree(child);
      writeInterior(node);
    }

    for (const plan of plans) writeTree(plan.tree);
    writeTree(masterTree);

    /* ------------------------------- assemble file ---------------------------- */
    const out = new Uint8Array(pages.length * pageSize);
    for (let i = 0; i < pages.length; i++) out.set(pages[i], i * pageSize);

    // SQLite file header: keep template values, fix bookkeeping fields.
    out.set(templateBytes.subarray(0, 100), 0);
    out[18] = 1; // file format write version (rollback journal)
    out[19] = 1; // file format read version
    const changeCounter = (u32(templateBytes, 24) + 1) >>> 0;
    w32(out, 24, changeCounter);
    w32(out, 28, pages.length); // database size in pages
    w32(out, 32, 0);            // first freelist trunk page
    w32(out, 36, 0);            // number of freelist pages
    w32(out, 52, 0);            // largest root b-tree page
    w32(out, 92, changeCounter); // version-valid-for
    return out;
  }

  const api = {
    buildSut: buildSut,
    parseTar: parseTar,
    replaceTarThumbnail: replaceTarThumbnail,
    isThumbnailName: isThumbnailName,
    isPngBytes: isPngBytes,
    inspectTipSlot: inspectTipSlot,
    spliceLayerPng: spliceLayerPng,
    findEmbeddedPng: findEmbeddedPng,
    buildSutVersion: 2
  };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { sutWrite: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
