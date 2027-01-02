/* BrushConv core utilities (browser + node) */
(/** @param {any} root */ function (root) {
  'use strict';
  const BC = root.BC = root.BC || {};

  /** @returns {boolean} */
  function isNode() {
    return typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  }

  /** @type {import('./types').BrushConvUtil} */
  const u = /** @type {any} */ ({});

  u.isNode = isNode;

  /* ---------- byte helpers ---------- */
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.u16 = function (b, o) { return (b[o] << 8) | b[o + 1]; };
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.i16 = function (b, o) { const v = u.u16(b, o); return v >= 0x8000 ? v - 0x10000 : v; };
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.u32 = function (b, o) { return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0; };
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.i32 = function (b, o) { return (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]; };
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.f32 = function (b, o) { return new DataView(b.buffer, b.byteOffset + o, 4).getFloat32(0, true); };
  /** @param {Uint8Array} b @param {number} o @returns {number} */
  u.f64 = function (b, o) { return new DataView(b.buffer, b.byteOffset + o, 8).getFloat64(0, false); };

  /** @param {Iterable<Uint8Array>} chunks @returns {Uint8Array} */
  u.concat = function (chunks) {
    let len = 0;
    for (const c of chunks) len += c.length;
    const out = new Uint8Array(len);
    let p = 0;
    for (const c of chunks) { out.set(c, p); p += c.length; }
    return out;
  };

  /** @param {Uint8Array} b @param {number} o @param {number} n @returns {string} */
  u.ascii = function (b, o, n) {
    let s = '';
    for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]);
    return s;
  };

  const HEX_TABLE = Array.from({ length: 256 }, function (_, i) { return (i < 16 ? '0' : '') + i.toString(16); });
  /** @param {Uint8Array} b @returns {string} */
  u.toHex = function (b) {
    let s = '';
    for (let i = 0; i < b.length; i++) s += HEX_TABLE[b[i]];
    return s;
  };

  /** @param {string} s @returns {Uint8Array} */
  u.fromHex = function (s) {
    const n = s.length >> 1, out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
    return out;
  };

  /* ---------- utf8 ---------- */
  /** @type {TextEncoder | null} */
  let _utf8Enc = null;
  /** @type {TextDecoder | null} */
  let _utf8Dec = null;
  /** @param {string} s @returns {Uint8Array} */
  u.utf8Encode = function (s) {
    if (typeof TextEncoder !== 'undefined') {
      if (!_utf8Enc) _utf8Enc = new TextEncoder();
      return _utf8Enc.encode(s);
    }
    if (isNode()) return new Uint8Array(Buffer.from(s, 'utf8'));
    const out = [];
    for (let i = 0; i < s.length; i++) {
      let c = s.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
        const c2 = s.charCodeAt(++i);
        const cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
      } else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(out);
  };

  /** @param {Uint8Array} b @param {number} [start] @param {number} [end] @returns {string} */
  u.utf8Decode = function (b, start, end) {
    start = start || 0; end = end === undefined ? b.length : end;
    const slice = b.subarray(start, end);
    if (typeof TextDecoder !== 'undefined') {
      if (!_utf8Dec) _utf8Dec = new TextDecoder('utf-8');
      return _utf8Dec.decode(slice);
    }
    if (isNode()) return Buffer.from(slice).toString('utf8');
    let s = '';
    for (let i = 0; i < slice.length;) {
      const c = slice[i++];
      if (c < 0x80) s += String.fromCharCode(c);
      else if (c < 0xe0) s += String.fromCharCode(((c & 31) << 6) | (slice[i++] & 63));
      else if (c < 0xf0) s += String.fromCharCode(((c & 15) << 12) | ((slice[i++] & 63) << 6) | (slice[i++] & 63));
      else {
        const cp = ((c & 7) << 18) | ((slice[i++] & 63) << 12) | ((slice[i++] & 63) << 6) | (slice[i++] & 63);
        const v = cp - 0x10000;
        s += String.fromCharCode(0xd800 + (v >> 10), 0xdc00 + (v & 1023));
      }
    }
    return s;
  };

  /* ---------- crc32 / md5 ---------- */
  /** @type {Int32Array | null} */
  let crcTable = null;
  /** @param {Uint8Array} bytes @param {number} [start] @param {number} [end] @returns {number} */
  u.crc32 = function (bytes, start, end) {
    start = start || 0; end = end === undefined ? bytes.length : end;
    if (!crcTable) {
      // CRC-32 slicing-by-8。首表也用于不足八字节的尾部和非对齐范围。
      crcTable = new Int32Array(8 * 256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c;
      }
      for (let i = 256; i < crcTable.length; i++) {
        const c = crcTable[i - 256];
        crcTable[i] = (c >>> 8) ^ crcTable[c & 255];
      }
    }
    let crc = -1;
    let i = start;
    const t = crcTable;
    for (; i + 8 <= end; i += 8) {
      const a = crc ^ bytes[i] ^ (bytes[i + 1] << 8) ^ (bytes[i + 2] << 16) ^ (bytes[i + 3] << 24);
      crc = t[1792 + (a & 255)] ^ t[1536 + ((a >>> 8) & 255)] ^
        t[1280 + ((a >>> 16) & 255)] ^ t[1024 + (a >>> 24)] ^
        t[768 + bytes[i + 4]] ^ t[512 + bytes[i + 5]] ^ t[256 + bytes[i + 6]] ^ t[bytes[i + 7]];
    }
    for (; i < end; i++) crc = t[(crc ^ bytes[i]) & 255] ^ (crc >>> 8);
    return (crc ^ -1) >>> 0;
  };

  /** @type {any} */
  let _nodeCrypto = undefined;
  /** @type {Uint32Array | null} */
  let _md5K = null;
  // 每轮四步后寄存器顺序复原。位移量用常量，避开每一步的分支和查表。
  /** @param {number} a @param {number} b @param {number} f @param {number} word @param {number} k @param {number} shift @returns {number} */
  function md5Step(a, b, f, word, k, shift) {
    const sum = (a + f + word + k) | 0;
    return (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
  }
  /** @param {any} bytes @returns {string} */
  u.md5 = function (bytes) {
    if (isNode()) {
      if (_nodeCrypto === undefined) {
        try { _nodeCrypto = require('crypto'); } catch (e) { _nodeCrypto = null; }
      }
      if (_nodeCrypto) return _nodeCrypto.createHash('md5').update(bytes).digest('hex');
    }
    // minimal MD5 (RFC 1321) over Uint8Array -> hex lowercase
    if (!_md5K) {
      _md5K = new Uint32Array(64);
      for (let i = 0; i < 64; i++) _md5K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
    }
    // 完整分组直接读原视图，只为最后一至两个分组分配填充空间。
    if (ArrayBuffer.isView(bytes)) {
      if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    } else {
      bytes = new Uint8Array(bytes);
    }
    const msgLen = bytes.length, full = msgLen - msgLen % 64;
    const tail = new Uint8Array(msgLen - full < 56 ? 64 : 128);
    tail.set(bytes.subarray(full));
    tail[msgLen - full] = 0x80;
    const totalBits = msgLen * 8;
    const source = new DataView(bytes.buffer, bytes.byteOffset, msgLen);
    const padding = new DataView(tail.buffer);
    padding.setUint32(tail.length - 8, totalBits >>> 0, true);
    padding.setUint32(tail.length - 4, Math.floor(totalBits / 0x100000000), true);
    let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
    const K = _md5K;
    const M = new Uint32Array(16);
    for (let pos = 0; pos < full + tail.length; pos += 64) {
      const dv = pos < full ? source : padding;
      const off = pos < full ? pos : pos - full;
      for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 16; i += 4) {
        A = md5Step(A, B, (B & C) | (~B & D), M[i], K[i], 7);
        D = md5Step(D, A, (A & B) | (~A & C), M[i + 1], K[i + 1], 12);
        C = md5Step(C, D, (D & A) | (~D & B), M[i + 2], K[i + 2], 17);
        B = md5Step(B, C, (C & D) | (~C & A), M[i + 3], K[i + 3], 22);
      }
      for (let i = 16; i < 32; i += 4) {
        A = md5Step(A, B, (D & B) | (~D & C), M[(5 * i + 1) & 15], K[i], 5);
        D = md5Step(D, A, (C & A) | (~C & B), M[(5 * i + 6) & 15], K[i + 1], 9);
        C = md5Step(C, D, (B & D) | (~B & A), M[(5 * i + 11) & 15], K[i + 2], 14);
        B = md5Step(B, C, (A & C) | (~A & D), M[(5 * i + 0) & 15], K[i + 3], 20);
      }
      for (let i = 32; i < 48; i += 4) {
        A = md5Step(A, B, B ^ C ^ D, M[(3 * i + 5) & 15], K[i], 4);
        D = md5Step(D, A, A ^ B ^ C, M[(3 * i + 8) & 15], K[i + 1], 11);
        C = md5Step(C, D, D ^ A ^ B, M[(3 * i + 11) & 15], K[i + 2], 16);
        B = md5Step(B, C, C ^ D ^ A, M[(3 * i + 14) & 15], K[i + 3], 23);
      }
      for (let i = 48; i < 64; i += 4) {
        A = md5Step(A, B, C ^ (B | ~D), M[(7 * i + 0) & 15], K[i], 6);
        D = md5Step(D, A, B ^ (A | ~C), M[(7 * i + 7) & 15], K[i + 1], 10);
        C = md5Step(C, D, A ^ (D | ~B), M[(7 * i + 14) & 15], K[i + 2], 15);
        B = md5Step(B, C, D ^ (C | ~A), M[(7 * i + 5) & 15], K[i + 3], 21);
      }
      a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
    }
    return HEX_TABLE[a0 & 255] + HEX_TABLE[(a0 >>> 8) & 255] + HEX_TABLE[(a0 >>> 16) & 255] + HEX_TABLE[(a0 >>> 24) & 255] +
      HEX_TABLE[b0 & 255] + HEX_TABLE[(b0 >>> 8) & 255] + HEX_TABLE[(b0 >>> 16) & 255] + HEX_TABLE[(b0 >>> 24) & 255] +
      HEX_TABLE[c0 & 255] + HEX_TABLE[(c0 >>> 8) & 255] + HEX_TABLE[(c0 >>> 16) & 255] + HEX_TABLE[(c0 >>> 24) & 255] +
      HEX_TABLE[d0 & 255] + HEX_TABLE[(d0 >>> 8) & 255] + HEX_TABLE[(d0 >>> 16) & 255] + HEX_TABLE[(d0 >>> 24) & 255];
  };

  /* ---------- ids ---------- */
  /** @param {Uint8Array} bytes @returns {string} */
  function b64url(bytes) {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    let out = '';
    for (let i = 0; i < bytes.length; i += 3) {
      const b0 = bytes[i], b1 = bytes[i + 1], b2 = bytes[i + 2];
      out += chars[b0 >> 2];
      out += chars[((b0 & 3) << 4) | ((b1 === undefined ? 0 : b1) >> 4)];
      if (b1 === undefined) break;
      out += chars[((b1 & 15) << 2) | ((b2 === undefined ? 0 : b2) >> 6)];
      if (b2 === undefined) break;
      out += chars[b2 & 63];
    }
    return out;
  }

  /** @param {number} n @returns {Uint8Array} */
  u.randomBytes = function (n) {
    const b = new Uint8Array(n);
    if (root.crypto && root.crypto.getRandomValues) root.crypto.getRandomValues(b);
    else if (isNode()) { const c = require('crypto'); b.set(c.randomBytes(n)); }
    else for (let i = 0; i < n; i++) b[i] = (Math.random() * 256) | 0;
    return b;
  };

  /** @returns {string} */
  u.uid = function () { return b64url(u.randomBytes(16)); };

  /* ---------- byte reader ---------- */
  /**
   * 顺序字节读取器。
   * @constructor
   * @param {Uint8Array} bytes
   * @param {number} [pos]
   */
  function Reader(bytes, pos) {
    /** @type {Uint8Array} */
    this.b = bytes;
    /** @type {number} */
    this.p = pos || 0;
    /** @type {DataView} */
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  Reader.prototype = {
    eof: function () { return this.p >= this.b.length; },
    left: function () { return this.b.length - this.p; },
    /** @param {number} p */
    seek: function (p) { this.p = p; return this; },
    /** @param {number} n */
    skip: function (n) { this.p += n; return this; },
    u8: function () { return this.b[this.p++]; },
    u16: function () { const v = this.dv.getUint16(this.p, false); this.p += 2; return v; },
    i16: function () { const v = this.dv.getInt16(this.p, false); this.p += 2; return v; },
    u32: function () { const v = this.dv.getUint32(this.p, false); this.p += 4; return v; },
    i32: function () { const v = this.dv.getInt32(this.p, false); this.p += 4; return v; },
    f32: function () { const v = this.dv.getFloat32(this.p, true); this.p += 4; return v; },
    f64be: function () { const v = this.dv.getFloat64(this.p, false); this.p += 8; return v; },
    /** @param {number} n */
    bytes: function (n) { const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; },
    /** @param {number} n */
    str: function (n) { const v = u.ascii(this.b, this.p, n); this.p += n; return v; }
  };
  u.Reader = /** @type {any} */ (Reader);

  /* ---------- misc ---------- */
  /** @param {number} v @param {number} a @param {number} b @returns {number} */
  u.clamp = function (v, a, b) { return Math.max(a, Math.min(b, v)); };

  // Export-scoped pixel hash cache: only active during a single export call
  // so in-place pixel edits between calls are always detected.
  /** @type {WeakMap<ArrayBufferView, string> | null} */
  u._pixelHashCache = null;
  /**
   * @template T
   * @param {() => T} fn
   * @param {WeakMap<ArrayBufferView, string>} [cache]
   * @returns {T}
   */
  u.withPixelHashCache = function (fn, cache) {
    if (u._pixelHashCache) return fn();
    u._pixelHashCache = cache || new WeakMap();
    try { return fn(); } finally { u._pixelHashCache = null; }
  };

  /**
   * 比较可编辑笔刷内容（含嵌套曲线与像素原位修改），排除 `_` 内部容器与前端预览勾选状态。
   * 返回字符串可安全跨 Worker 结构化克隆边界。
   * @param {import('./types').Brush | Record<string, unknown>} brush
   * @param {WeakMap<ArrayBufferView, string> | null} [initialPixelHashes]
   * @returns {string}
   */
  u.brushFingerprint = function (brush, initialPixelHashes) {
    const pixelCache = initialPixelHashes || u._pixelHashCache;
    /** @param {any} v @returns {any} */
    function value(v) {
      if (!v || typeof v !== 'object') return v;
      if (ArrayBuffer.isView(v)) {
        let hash = pixelCache && pixelCache.get(v);
        if (!hash) {
          hash = u.md5(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
          if (pixelCache) pixelCache.set(v, hash);
        }
        return ['bytes', v.constructor.name, v.byteLength, hash];
      }
      if (v instanceof ArrayBuffer) return ['buffer', v.byteLength, u.md5(new Uint8Array(v))];
      if (Array.isArray(v)) return v.map(value);
      /** @type {Record<string, unknown>} */
      const out = {};
      Object.keys(v).sort().forEach(function (key) {
        // The app adds selection/preview state after parsing. Nested enabled
        // flags (e.g. a secondary brush) still affect brush contents.
        if (v === brush && (key === 'enabled' || key === 'tipSource')) return;
        if (key.charAt(0) !== '_') out[key] = value(v[key]);
      });
      return out;
    }
    return JSON.stringify(value(brush));
  };

  /** @param {number} n @returns {string} */
  u.fmtSize = function (n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  };

  /* ---------- 文件名安全（第189轮审查 P2-#22） ----------
     Windows 上这些名字拿到手就不是「文件名」而是设备：CON/PRN/AUX/NUL、COM1-9、LPT1-9
     （含上标变体 COM¹/COM²/COM³、LPT¹-LPT³），以及 CONIN$/CONOUT$/CLOCK$。
     带扩展名一样无效（CON.txt、CON.tar.gz 都打不开）。 */
  u.WIN_RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|clock\$|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(\s*(?:\..*)?)?$/i;

  /**
   * UTF-16 安全截断：不留孤立代理。emoji 名字按码元直接 slice 会切出半个代理对，
   * 写进文件名/XML 都是非法序列（第189轮 P3：krita.js 把代理对按码元写成实体）。
   * @param {any} s
   * @param {number} max
   * @returns {string}
   */
  u.cutUtf16 = function (s, max) {
    s = String(s == null ? '' : s);
    if (!(max > 0)) return '';
    if (s.length <= max) return s;
    let out = s.slice(0, max);
    const last = out.charCodeAt(out.length - 1);
    if (last >= 0xD800 && last <= 0xDBFF) out = out.slice(0, -1);
    return out;
  };

  /**
   * 落到磁盘上的基名（不含扩展名）。只处理「作为文件名必然非法/会被静默改写」的部分：
   * 非法字符、控制字符、零宽与双向隔离字符、尾随点/空格、Windows 保留设备名、超长。
   * 不负责格式内部的笔刷名清洗——内部名该保留什么字符是格式的事，两件事不能混。
   * @param {unknown} name
   * @param {import('./types').FileBaseOptions} [opts]
   * @returns {string}
   */
  u.fileBase = function (name, opts) {
    opts = opts || {};
    const illegal = opts.illegal === undefined ? ' ' : opts.illegal;
    const maxLen = opts.maxLen === undefined ? 60 : opts.maxLen;
    const fallback = opts.fallback || 'brush';
    /* \x00-\x1f\x7f 控制字符；\u200b-\u200f 零宽；\u202a-\u202e 嵌入/覆盖；
       \u2066-\u2069 隔离（LRI/RLI/FSI/PDI，过去漏了这一段）；\ufeff BOM */
    let n = String(name == null ? '' : name).normalize('NFC')
      .replace(/[\\/:*?"<>|\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, illegal);
    if (opts.collapse !== false) n = n.replace(/\s+/g, ' ');
    n = n.trim().replace(/[. ]+$/, '');
    if (!n) n = fallback;
    if (n.length > maxLen) {
      n = u.cutUtf16(n, maxLen).replace(/[. ]+$/, '').trim();
      if (!n) n = u.cutUtf16(fallback, maxLen);
    }
    /* 截断后可能又变回保留名（CONSOLE… → CON），所以放在最后查。
       下划线插在设备名后面而不是整串末尾：CON.txt 要变成 CON_.txt，
       写成 CON.txt_ 的话「第一个点之前仍是 CON」，Windows 照样当设备打开；
       名字本身也还认得出来，排序不跑到最前。 */
    n = n.replace(u.WIN_RESERVED, function (m, dev, rest) { return dev + '_' + (rest || ''); });
    // 设备名补下划线也要计入上限，避免正好卡在边界时重新超长。
    if (n.length > maxLen) {
      n = u.cutUtf16(n, maxLen).replace(/[. ]+$/, '');
      if (u.WIN_RESERVED.test(n)) n = u.cutUtf16('_' + n, maxLen);
    }
    return n;
  };

  /**
   * 一次导出独享一组名称。只裁叶子基名，不裁路径、扩展名和编号。
   * @param {number} limit
   * @param {import('./types').ExportNamerOptions} [opts]
   * @returns {import('./types').ExportNamer}
   */
  u.createExportNamer = function (limit, opts) {
    const used = new Set(), cursors = new Map();
    /** @param {string} name */
    const fold = name => name.normalize('NFC').toLowerCase();
    const reserved = opts && opts.reserved;
    const underscore = opts && opts.underscore;
    const spaceSuffix = opts && opts.spaceSuffix;
    return function (base, ext, label) {
      ext = ext || '';
      label = label || '';
      const slash = base.lastIndexOf('/') + 1;
      const dir = base.slice(0, slash), leaf = base.slice(slash);
      const room = limit - label.length;
      // 调用方已清洗原名；额外生成的参数、纹理等标签也要留在长度预算内。
      const first = label && leaf.length > room ? u.cutUtf16(leaf, room).replace(/[. ]+$/, '') : leaf;
      const original = dir + first + label + ext;
      const key = fold(original);
      if (!used.has(key)) {
        used.add(key);
        return original;
      }
      let n = 2;
      for (;;) {
        const suffix = underscore ? '_' + n : spaceSuffix ? ' ' + n : ' (' + n + ')';
        const stem = u.cutUtf16(leaf, room - suffix.length).replace(/[. ]+$/, '') + label;
        const slot = suffix.length + ':' + fold(dir + stem) + '\0' + fold(ext);
        const next = cursors.get(slot);
        if (next > n) { n = next; continue; }
        cursors.set(slot, n + 1);
        const name = dir + stem + suffix + ext;
        const id = fold(name);
        if (!used.has(id) && !(reserved && reserved.has(id))) {
          used.add(id);
          return name;
        }
        n++;
      }
    };
  };

  /**
   * 导出界面的派生文件名：用户起的普通笔名不匹配扩展名时不作特殊处理。
   * @param {Set<string>} [reserved]
   * @returns {import('./types').OutputFileNamer}
   */
  u.createOutputFileNamer = function (reserved) {
    const next = u.createExportNamer(120, { reserved });
    return function (base, ext) {
      const tag = ext === '.txt' ? /_(?:参数|优动漫(?:SUT|MTD)?导入说明)$/.exec(base)
        : ext === '.png' ? /_纹理$/.exec(base) : ext === '/' ? /_优动漫SUT$/.exec(base) : null;
      return tag ? next(base.slice(0, -tag[0].length), ext, tag[0]) : next(base, ext);
    };
  };

  /**
   * Photoshop 16-bit ABR/channel samples use 0..32768 (0x8000 = 100%).
   * If any sample exceeds 32768 (non-PS full-range 0..65535), scale by 65535 instead.
   * @param {Uint8Array} data
   * @param {number} count
   * @returns {Uint8Array}
   */
  u.decode16BitGray = function (data, count) {
    const out = new Uint8Array(count);
    let maxVal = 0;
    for (let i = 0; i < count; i++) {
      const v = (data[i * 2] << 8) | data[i * 2 + 1];
      if (v > maxVal) maxVal = v;
    }
    const denom = maxVal > 32768 ? 65535 : 32768;
    for (let i = 0; i < count; i++) {
      const v = (data[i * 2] << 8) | data[i * 2 + 1];
      out[i] = Math.min(255, Math.round((v * 255) / denom));
    }
    return out;
  };

  // Photoshop PAT and embedded ABR patterns use the same big-endian
  // channel samples as 16-bit tips. Decide the range once for the RGB
  // planes together. Preserve the legacy high byte on a full-range
  // texture, palette indices, and any auxiliary (non-colour) planes.
  u.patternPlanes8 = function (planes, count, mode) {
    const colors = mode === 3 ? 3 : mode === 1 ? 1 : 0;
    const wide = data => data.length === 2 * count;
    let nativeRange = true;
    for (let i=0; i<Math.min(planes.length,colors) && nativeRange; i++) {
      const data = planes[i];
      if (!wide(data)) continue;
      for (let p=0; p<data.length; p+=2) {
        if (data[p] > 128 || (data[p] === 128 && data[p+1])) { nativeRange = false; break; }
      }
    }
    return planes.map((data,index) => {
      if (!wide(data)) return data;
      if (index < colors && nativeRange) return u.decode16BitGray(data,count);
      const out = new Uint8Array(count);
      for (let i=0;i<count;i++) out[i]=data[2*i];
      return out;
    });
  };

  /**
   * 将任意位深笔尖图像规范化为 8-bit 灰度缓冲区。
   * @param {import('./types').BrushImage | null | undefined} tip
   * @returns {Uint8Array | null}
   */
  u.tipGray8 = function (tip) {
    if (!tip || !tip.data || !(tip.w > 0) || !(tip.h > 0)) return null;
    const n = tip.w * tip.h, bpp = tip.bpp || 1;
    if (tip.data.length < n * bpp) return null;
    if (bpp === 1) return tip.data;
    if (bpp === 2) return u.decode16BitGray(tip.data, n);
    if (bpp === 4) {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) out[i] = tip.data[i * 4 + 3];
      return out;
    }
    if (bpp === 3) {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        out[i] = Math.round((tip.data[i * 3] + tip.data[i * 3 + 1] + tip.data[i * 3 + 2]) / 3);
      }
      return out;
    }
    return null;
  };

  // Integrate pixel coverage over each output cell. Coordinates are in
  // units of 1/dw and 1/dh source pixels so repeated patterns stay in phase.
  // For a square canvas the uncovered margins remain transparent.
  u.resizeMaskArea = function (src, sw, sh, dw, dh, {rgba = false, square = false, invert = false, carryFaint = false} = {}) {
    const w = square ? Math.max(sw, sh) : sw, h = square ? w : sh;
    const ox = (w - sw) * dw / 2, oy = (h - sh) * dh / 2;
    const out = new Uint8Array(dw * dh);
    let carry = 0, peak = 0, best = 0;
    for (let y = 0; y < dh; y++) {
      const top = Math.max(0, y * h - oy), bottom = Math.min(sh * dh, (y + 1) * h - oy);
      if (top >= bottom) continue;
      for (let x = 0; x < dw; x++) {
        const left = Math.max(0, x * w - ox), right = Math.min(sw * dw, (x + 1) * w - ox);
        if (left >= right) continue;
        let sum = 0;
        for (let sy = Math.floor(top / dh); sy * dh < bottom; sy++) {
          const wy = Math.min((sy + 1) * dh, bottom) - Math.max(sy * dh, top);
          for (let sx = Math.floor(left / dw); sx * dw < right; sx++) {
            const wx = Math.min((sx + 1) * dw, right) - Math.max(sx * dw, left);
            const i = sy * sw + sx;
            const alpha = src[rgba ? i * 4 + 3 : i];
            sum += (invert ? 255 - alpha : alpha) * wx * wy;
          }
        }
        const at = y * dw + x;
        out[at] = Math.round((sum + carry) / (w * h));
        if (carryFaint) {
          // Only used when every cell independently rounded to zero.
          // Carry fractional ink along the occupied cells of the mark.
          carry += sum - out[at] * w * h;
          if (sum > peak) { peak = sum; best = at; }
        }
      }
    }
    if (peak > 0 && !out.some(Boolean)) out[best] = 1;
    return out;
  };

  /**
   * Bilinear/box-free fast 8-bit grayscale resize for streaming tip downsampling.
   */
  u.resizeGray8 = function (src, sw, sh, dw, dh) {
    const out = new Uint8Array(dw * dh);
    if (!sw || !sh || !dw || !dh) return out;
    const sxRatio = sw / dw, syRatio = sh / dh;
    for (let y = 0; y < dh; y++) {
      const y0 = Math.floor(y * syRatio);
      const y1 = Math.max(y0 + 1, Math.min(sh, Math.ceil((y + 1) * syRatio)));
      for (let x = 0; x < dw; x++) {
        const x0 = Math.floor(x * sxRatio);
        const x1 = Math.max(x0 + 1, Math.min(sw, Math.ceil((x + 1) * sxRatio)));
        let sum = 0, cnt = 0;
        for (let sy = y0; sy < y1; sy++) {
          const row = sy * sw;
          for (let sx = x0; sx < x1; sx++) {
            sum += src[row + sx];
            cnt++;
          }
        }
        out[y * dw + x] = cnt ? Math.round(sum / cnt) : 0;
      }
    }
    return out;
  };

  /**
   * Read [start, end) from a Blob/File or blob-like object ({ size, slice }) into Uint8Array.
   * Never reads the whole file when only a slice is requested.
   */
  u.readBlobSlice = function (blob, start, end) {
    const size = blob && typeof blob.size === 'number' ? blob.size : 0;
    const from = Math.max(0, Math.min(size, Number(start) || 0));
    const to = Math.max(from, Math.min(size, end === undefined ? size : Number(end) || 0));
    const expected = to - from;
    if (!expected) return Promise.resolve(new Uint8Array(0));
    if (!blob || typeof blob.slice !== 'function') {
      return Promise.reject(new Error('不支持分片读取该文件对象'));
    }
    const part = blob.slice(from, to);
    const verify = function (buf) {
      const out = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      if (out.byteLength !== expected) throw new Error('读取文件分片不完整');
      return out;
    };
    if (part && typeof part.arrayBuffer === 'function') {
      return Promise.resolve(part.arrayBuffer()).then(verify);
    }
    if (typeof FileReader !== 'undefined') {
      return new Promise(function (resolve, reject) {
        const fr = new FileReader();
        fr.onload = function () {
          try { resolve(verify(fr.result)); } catch (e) { reject(e); }
        };
        fr.onerror = function () { reject(new Error('读取文件分片失败')); };
        fr.readAsArrayBuffer(part);
      });
    }
    return Promise.reject(new Error('当前环境不支持读取文件分片'));
  };

  if (isNode()) module.exports = u;
  else root.BC = Object.assign(root.BC || {}, { util: u });
})(typeof globalThis !== 'undefined' ? globalThis : this);
