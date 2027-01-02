/* Minimal ZIP reader/writer (store + deflate) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zlib = isNode ? require('./zlib.js') : root.BC.zlib;

  function isZip(bytes) {
    return bytes && bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5 || bytes[2] === 7);
  }

  function u64le(dv, off) {
    const lo = dv.getUint32(off, true);
    const hi = dv.getUint32(off + 4, true);
    const val = lo + hi * 4294967296;
    if (!Number.isSafeInteger(val)) throw new Error('ZIP64 偏移或长度超出安全范围');
    return val;
  }

  // PKWARE APPNOTE §4.5.3: ZIP64 Extended Information Extra Field (0x0001)
  function applyZip64Extra(dv, extraStart, extraLen, fields) {
    const needSize = fields.size === 0xffffffff;
    const needComp = fields.compSize === 0xffffffff;
    const needLocal = fields.localOff === 0xffffffff;
    if (!needSize && !needComp && !needLocal) return fields;
    const end = extraStart + extraLen;
    for (let p = extraStart; p + 4 <= end;) {
      const id = dv.getUint16(p, true), len = dv.getUint16(p + 2, true);
      p += 4;
      if (p + len > end) break;
      if (id === 0x0001) {
        let q = p;
        const fieldEnd = p + len;
        if (needSize) {
          if (q + 8 > fieldEnd) throw new Error('ZIP64 条目长度字段不完整');
          fields.size = u64le(dv, q); q += 8;
        }
        if (needComp) {
          if (q + 8 > fieldEnd) throw new Error('ZIP64 条目压缩长度字段不完整');
          fields.compSize = u64le(dv, q); q += 8;
        }
        if (needLocal) {
          if (q + 8 > fieldEnd) throw new Error('ZIP64 条目偏移字段不完整');
          fields.localOff = u64le(dv, q); q += 8;
        }
        return fields;
      }
      p += len;
    }
    throw new Error('ZIP64 条目缺少扩展长度信息');
  }

  // PKWARE APPNOTE §4.6.9: when a legacy header name also has a valid
  // Info-ZIP Unicode Path, keep its Unicode spelling. Trust the central
  // directory only; a stale CRC must not change an entry's name.
  function entryName(bytes, dv, start, nameLen, extraLen, flags) {
    const nameEnd = start + nameLen, end = nameEnd + extraLen;
    const raw = bytes.subarray(start, nameEnd);
    const headerName = () => util.utf8Decode(raw);
    if (flags & 0x0800) return headerName();
    let candidate, nameCrc;
    for (let p = nameEnd; p < end;) {
      if (p + 4 > end) return headerName();
      const id = dv.getUint16(p, true), len = dv.getUint16(p + 2, true);
      p += 4;
      if (p + len > end) return headerName();
      if (id === 0x7075 && len > 5 && bytes[p] === 1) {
        if (nameCrc === undefined) nameCrc = util.crc32(raw);
        if (dv.getUint32(p + 1, true) === nameCrc) {
          const u = bytes.subarray(p + 5, p + len);
          const decoded = util.utf8Decode(u), encoded = util.utf8Encode(decoded);
          // Require a faithful UTF-8 decode (including in legacy WebViews),
          // and do not change directory markers or introduce control bytes.
          if (decoded && !/[\x00-\x1f\x7f\ud800-\udfff]/u.test(decoded) &&
              decoded.endsWith('/') === (raw[raw.length - 1] === 0x2f) &&
              encoded.length === u.length && !encoded.some((byte, i) => byte !== u[i])) {
            if (candidate !== undefined && candidate !== decoded) return headerName();
            candidate = decoded;
          }
        }
      }
      p += len;
    }
    return candidate === undefined ? headerName() : candidate;
  }

  function parseCentralDirectory(cdBytes, count, maxEntry, maxTotal) {
    const dv = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
    const le16 = o => dv.getUint16(o, true);
    const le32 = o => dv.getUint32(o, true);
    const entries = [];
    const cdEnd = cdBytes.length;
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cdEnd || le32(p) !== 0x02014b50) throw new Error('ZIP 中央目录损坏或条目不完整');
      const flags = le16(p + 8);
      const method = le16(p + 10);
      const crc = le32(p + 16);
      const compSizeRaw = le32(p + 20);
      const sizeRaw = le32(p + 24);
      const nameLen = le16(p + 28);
      const extraLen = le16(p + 30);
      const commentLen = le16(p + 32);
      const localOffRaw = le32(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > cdEnd) throw new Error('ZIP 中央目录条目长度异常');
      const fields = applyZip64Extra(dv, p + 46 + nameLen, extraLen, {
        size: sizeRaw, compSize: compSizeRaw, localOff: localOffRaw
      });
      const name = entryName(cdBytes, dv, p + 46, nameLen, extraLen, flags);
      entries.push({
        name, flags, method, compSize: fields.compSize, size: fields.size,
        localOff: fields.localOff, crc, dir: name.endsWith('/')
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    const MAX_RATIO = 1000;
    let totalSize = 0;
    for (const e of entries) {
      if (!(e.size >= 0) || !(e.compSize >= 0)) throw new Error('ZIP 条目长度非法: ' + e.name);
      if (e.size > maxEntry) throw new Error('ZIP 条目解压后过大（' + e.size + 'B）: ' + e.name);
      totalSize += e.size;
      if (totalSize > maxTotal) throw new Error('ZIP 解压总量超限（>' + Math.round(maxTotal / 1073741824) + 'GB）: ' + e.name);
      if (e.size > 0 && e.compSize > 0 && e.size / e.compSize > MAX_RATIO) {
        throw new Error('ZIP 压缩比异常（' + Math.round(e.size / e.compSize) + ':1）: ' + e.name);
      }
    }
    return entries;
  }

  /* List entries: [{name, data(), size, dir}] */
  function read(bytes, opts) {
    opts = opts || {};
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const le16 = o => dv.getUint16(o, true);
    const le32 = o => dv.getUint32(o, true);
    // locate End of Central Directory (supports ZIP64 + trailing bytes)
    let eocd = -1, looseEocd = -1, zip64Info = null;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (le32(i) !== 0x06054b50) continue;
      const tailEnd = i + 22 + le16(i + 20);
      if (tailEnd > bytes.length) continue;
      const cdS = le32(i + 12), cdO = le32(i + 16), n = le16(i + 10);
      const needsZip64 = cdO === 0xffffffff || cdS === 0xffffffff || n === 0xffff || le16(i + 8) === 0xffff;
      if (i >= 20 && le32(i - 20) === 0x07064b50) {
        const locDisk = le32(i - 16);
        const totalDisks = le32(i - 4);
        let z64Off = -1;
        try { z64Off = u64le(dv, i - 12); } catch (e) { z64Off = -1; }
        if (locDisk === 0 && totalDisks <= 1 && z64Off >= 0 && z64Off + 56 <= i - 20 && le32(z64Off) === 0x06064b50) {
          const zDisk = le32(z64Off + 16), zCdDisk = le32(z64Off + 20);
          let zDiskN, zCount, zCdSize, zCdOff;
          try {
            zDiskN = u64le(dv, z64Off + 24);
            zCount = u64le(dv, z64Off + 32);
            zCdSize = u64le(dv, z64Off + 40);
            zCdOff = u64le(dv, z64Off + 48);
          } catch (e) { looseEocd = i; continue; }
          if (zDisk !== 0 || zCdDisk !== 0 || zDiskN !== zCount) throw new Error('暂不支持 ZIP 分卷压缩包');
          if (zCdOff + zCdSize <= z64Off && (!zCount || (zCdSize >= 46 && le32(zCdOff) === 0x02014b50))) {
            zip64Info = { count: zCount, cdOff: zCdOff, cdSize: zCdSize, limit: z64Off };
            eocd = i;
            break;
          }
          looseEocd = i;
          continue;
        }
        if (needsZip64) { looseEocd = i; continue; }
      }
      if (needsZip64) { looseEocd = i; continue; }
      // 空包后面还挂着字节：不像真的 EOCD（数据里常出现这种全零伪记录）
      if (!n) { if (tailEnd === bytes.length) { eocd = i; break; } continue; }
      if (cdS < 46 || cdO + cdS > i) { looseEocd = i; continue; }
      if (le32(cdO) !== 0x02014b50) { looseEocd = i; continue; } // 签名不对：中央目录被改坏了
      eocd = i;
      break;
    }
    if (eocd < 0) {
      // 找到 EOCD 但中央目录读不通：这是「坏包」，给准确一点的说法
      if (looseEocd >= 0) throw new Error('ZIP 中央目录损坏或条目不完整');
      // 有 PK 头却找不到自洽的 EOCD：多半是没下完整（网盘断点、传输截断），别只说「不是 ZIP」
      const looksZip = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
      throw new Error(looksZip ? '不是有效的 ZIP 文件（像是没下载完整）' : '不是有效的 ZIP 文件');
    }
    let count, cdOff, cdSize, cdLimit;
    if (zip64Info) {
      count = zip64Info.count;
      cdOff = zip64Info.cdOff;
      cdSize = zip64Info.cdSize;
      cdLimit = zip64Info.limit;
    } else {
      count = le16(eocd + 10);
      cdOff = le32(eocd + 16);
      cdSize = le32(eocd + 12);
      cdLimit = eocd;
      if (le16(eocd + 4) || le16(eocd + 6) || le16(eocd + 8) !== count) throw new Error('暂不支持 ZIP 分卷压缩包');
    }
    const cdEnd = cdOff + cdSize;
    if (cdEnd > cdLimit || (count && cdSize < 46)) throw new Error('ZIP 中央目录长度异常');
    /* 防压缩炸弹守卫保留 1000:1 压缩比与区间重叠检查，放宽单条至 2GB、全包至 4GB 以支持大型笔刷包。 */
    const MAX_ENTRY = opts.maxEntry || (2 * 1024 * 1024 * 1024);
    const MAX_TOTAL = opts.maxTotal || (4 * 1024 * 1024 * 1024);
    const entries = parseCentralDirectory(bytes.subarray(cdOff, cdEnd), count, MAX_ENTRY, MAX_TOTAL);
    const spans = [];
    for (const e of entries) {
      if (e.dir) continue;
      const lp = e.localOff;
      if (lp + 30 > cdOff || le32(lp) !== 0x04034b50) throw new Error('ZIP 局部头损坏: ' + e.name);
      if (e.flags & 1) throw new Error('暂不支持 ZIP 加密条目: ' + e.name);
      if (le16(lp + 8) !== e.method || (le16(lp + 6) & 1)) throw new Error('ZIP 局部头编码不一致: ' + e.name);
      const lnl = le16(lp + 26), lel = le16(lp + 28);
      const start = lp + 30 + lnl + lel;
      if (start + e.compSize > cdOff) throw new Error('ZIP 数据截断或长度异常: ' + e.name);
      spans.push([start, start + e.compSize, e.name]);
      e._raw = bytes.subarray(start, start + e.compSize);
      e.data = function () {
        let data;
        if (this.method === 0) data = this._raw;
        else if (this.method === 8) {
          try { data = zlib.inflateRawLimited(this._raw, this.size); }
          catch (err) {
            const msg = err && err.message ? err.message : String(err);
            if (/exceeds limit/i.test(msg)) throw new Error('ZIP 解压后长度超出声明上限: ' + this.name + ' (' + msg + ')');
            throw new Error('ZIP 解压失败: ' + this.name + ' (' + msg + ')');
          }
        }
        else throw new Error('不支持的 ZIP 压缩方式 ' + this.method + ' (' + this.name + ')');
        if (!data || data.length !== this.size) throw new Error('ZIP 解压后长度异常: ' + this.name);
        if (util.crc32(data) !== this.crc) throw new Error('ZIP 数据校验失败，文件可能已损坏: ' + this.name);
        return data;
      };
    }
    /* 条目数据区间不得互相重叠：12 个条目共用同一段 100MB 流时，逐个 inflate 会把同一块
       数据反复展开（第189轮反例 rss 1.36GB）。合法 zip 里不会出现重叠。 */
    spans.sort(function (a, b) { return a[0] - b[0]; });
    for (let i = 1; i < spans.length; i++) {
      if (spans[i][0] < spans[i - 1][1]) throw new Error('ZIP 条目数据重叠: ' + spans[i - 1][2] + ' 与 ' + spans[i][2]);
    }
    return entries;
  }

  /* Async on-demand ZIP/ZIP64 reader backed by Blob/File.slice().
     Only reads the tail EOCD + Central Directory up front, so multi-GB archives
     open in milliseconds without allocating a whole-file Uint8Array. */
  async function readBlob(blob, opts) {
    opts = opts || {};
    if (!blob || typeof blob.size !== 'number' || typeof blob.slice !== 'function') {
      throw new Error('不是可分片读取的 ZIP 文件');
    }
    const fileSize = blob.size;
    if (fileSize < 22) throw new Error('不是有效的 ZIP 文件');
    const tailLen = Math.min(fileSize, 65557 + 20);
    const tailBase = fileSize - tailLen;
    const tail = await util.readBlobSlice(blob, tailBase, fileSize);
    const dv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
    const le16 = o => dv.getUint16(o, true);
    const le32 = o => dv.getUint32(o, true);

    let eocdGlobal = -1, looseEocd = -1;
    let count = 0, cdOff = 0, cdSize = 0, cdLimit = 0;

    async function checkCdSig(offset) {
      if (offset < 0 || offset + 4 > fileSize) return false;
      const sig = await util.readBlobSlice(blob, offset, offset + 4);
      return sig[0] === 0x50 && sig[1] === 0x4b && sig[2] === 1 && sig[3] === 2;
    }

    for (let i = tail.length - 22; i >= 0; i--) {
      if (le32(i) !== 0x06054b50) continue;
      const absEocd = tailBase + i;
      const tailEnd = absEocd + 22 + le16(i + 20);
      if (tailEnd > fileSize) continue;
      const cdS = le32(i + 12), cdO = le32(i + 16), n = le16(i + 10);
      const needsZip64 = cdO === 0xffffffff || cdS === 0xffffffff || n === 0xffff || le16(i + 8) === 0xffff;

      // Check ZIP64 EOCD Locator immediately before EOCD
      if (absEocd >= 20) {
        let locBytes = null;
        if (i >= 20) locBytes = tail.subarray(i - 20, i);
        else locBytes = await util.readBlobSlice(blob, absEocd - 20, absEocd);
        const ldv = new DataView(locBytes.buffer, locBytes.byteOffset, locBytes.byteLength);
        if (ldv.getUint32(0, true) === 0x07064b50) {
          const locDisk = ldv.getUint32(4, true);
          const totalDisks = ldv.getUint32(16, true);
          let z64Off = -1;
          try { z64Off = u64le(ldv, 8); } catch (e) { z64Off = -1; }
          if (locDisk === 0 && totalDisks <= 1 && z64Off >= 0 && z64Off + 56 <= absEocd - 20) {
            const z64 = await util.readBlobSlice(blob, z64Off, z64Off + 56);
            const zdv = new DataView(z64.buffer, z64.byteOffset, z64.byteLength);
            if (zdv.getUint32(0, true) === 0x06064b50) {
              const zDisk = zdv.getUint32(16, true), zCdDisk = zdv.getUint32(20, true);
              let zDiskN, zCount, zCdSize, zCdOff;
              try {
                zDiskN = u64le(zdv, 24);
                zCount = u64le(zdv, 32);
                zCdSize = u64le(zdv, 40);
                zCdOff = u64le(zdv, 48);
              } catch (e) { looseEocd = absEocd; continue; }
              if (zDisk !== 0 || zCdDisk !== 0 || zDiskN !== zCount) throw new Error('暂不支持 ZIP 分卷压缩包');
              if (zCdOff + zCdSize <= z64Off && (!zCount || (zCdSize >= 46 && await checkCdSig(zCdOff)))) {
                eocdGlobal = absEocd;
                count = zCount;
                cdOff = zCdOff;
                cdSize = zCdSize;
                cdLimit = z64Off;
                break;
              }
              looseEocd = absEocd;
              continue;
            }
          }
          if (needsZip64) { looseEocd = absEocd; continue; }
        }
      }
      if (needsZip64) { looseEocd = absEocd; continue; }
      if (!n) {
        if (tailEnd === fileSize) {
          if (le16(i + 4) || le16(i + 6) || le16(i + 8) !== 0) throw new Error('暂不支持 ZIP 分卷压缩包');
          eocdGlobal = absEocd;
          count = 0; cdOff = cdO; cdSize = cdS; cdLimit = absEocd;
          break;
        }
        continue;
      }
      if (cdS < 46 || cdO + cdS > absEocd) { looseEocd = absEocd; continue; }
      if (!(await checkCdSig(cdO))) { looseEocd = absEocd; continue; }
      if (le16(i + 4) || le16(i + 6) || le16(i + 8) !== n) throw new Error('暂不支持 ZIP 分卷压缩包');
      eocdGlobal = absEocd;
      count = n; cdOff = cdO; cdSize = cdS; cdLimit = absEocd;
      break;
    }

    if (eocdGlobal < 0) {
      if (looseEocd >= 0) throw new Error('ZIP 中央目录损坏或条目不完整');
      const head = await util.readBlobSlice(blob, 0, Math.min(4, fileSize));
      const looksZip = head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b;
      throw new Error(looksZip ? '不是有效的 ZIP 文件（像是没下载完整）' : '不是有效的 ZIP 文件');
    }
    const cdEnd = cdOff + cdSize;
    if (cdEnd > cdLimit || (count && cdSize < 46)) throw new Error('ZIP 中央目录长度异常');
    const MAX_CD_BYTES = opts.maxCdBytes || (128 * 1024 * 1024);
    if (cdSize > MAX_CD_BYTES) throw new Error('ZIP 中央目录过大');

    const cdBytes = cdSize ? await util.readBlobSlice(blob, cdOff, cdEnd) : new Uint8Array(0);
    const MAX_ENTRY = opts.maxEntry || (2 * 1024 * 1024 * 1024);
    const MAX_TOTAL = opts.maxTotal || (16 * 1024 * 1024 * 1024);
    const entries = parseCentralDirectory(cdBytes, count, MAX_ENTRY, MAX_TOTAL);

    // Pre-check entry local header offset bounds and non-overlapping spans (防多条目复用同一压缩流炸弹)
    const spans = [];
    for (const e of entries) {
      if (e.dir) continue;
      if (e.flags & 1) throw new Error('暂不支持 ZIP 加密条目: ' + e.name);
      if (e.localOff < 0 || e.localOff + 30 + e.compSize > cdOff) {
        throw new Error('ZIP 局部头或数据区间越界: ' + e.name);
      }
      spans.push([e.localOff, e.localOff + 30 + e.compSize, e.name]);
    }
    spans.sort(function (a, b) { return a[0] - b[0]; });
    for (let i = 1; i < spans.length; i++) {
      if (spans[i][0] < spans[i - 1][1]) throw new Error('ZIP 条目数据重叠: ' + spans[i - 1][2] + ' 与 ' + spans[i][2]);
    }

    async function resolveDataRange(entry) {
      if (entry._dataStart !== undefined) return entry._dataStart;
      const lp = entry.localOff;
      const lh = await util.readBlobSlice(blob, lp, lp + 30);
      const ldv = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
      if (ldv.getUint32(0, true) !== 0x04034b50) throw new Error('ZIP 局部头损坏: ' + entry.name);
      if (entry.flags & 1) throw new Error('暂不支持 ZIP 加密条目: ' + entry.name);
      if (ldv.getUint16(8, true) !== entry.method || (ldv.getUint16(6, true) & 1)) {
        throw new Error('ZIP 局部头编码不一致: ' + entry.name);
      }
      const lnl = ldv.getUint16(26, true), lel = ldv.getUint16(28, true);
      const start = lp + 30 + lnl + lel;
      if (start + entry.compSize > cdOff) throw new Error('ZIP 数据截断或长度异常: ' + entry.name);
      entry._dataStart = start;
      return start;
    }

    for (const e of entries) {
      if (e.dir) continue;
      e.readData = async function () {
        const start = await resolveDataRange(this);
        const raw = this.compSize ? await util.readBlobSlice(blob, start, start + this.compSize) : new Uint8Array(0);
        let data;
        if (this.method === 0) data = raw;
        else if (this.method === 8) {
          try { data = zlib.inflateRawLimited(raw, this.size); }
          catch (err) {
            const msg = err && err.message ? err.message : String(err);
            if (/exceeds limit/i.test(msg)) throw new Error('ZIP 解压后长度超出声明上限: ' + this.name + ' (' + msg + ')');
            throw new Error('ZIP 解压失败: ' + this.name + ' (' + msg + ')');
          }
        } else {
          throw new Error('不支持的 ZIP 压缩方式 ' + this.method + ' (' + this.name + ')');
        }
        if (!data || data.length !== this.size) throw new Error('ZIP 解压后长度异常: ' + this.name);
        if (util.crc32(data) !== this.crc) throw new Error('ZIP 数据校验失败，文件可能已损坏: ' + this.name);
        return data;
      };
      e.sliceBlob = async function () {
        if (this.method !== 0 || (this.flags & 1)) return null;
        const start = await resolveDataRange(this);
        return blob.slice(start, start + this.compSize);
      };
    }

    return entries;
  }

  function dosDateTime(d) {
    const year = d.getFullYear();
    const date = ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    return { date, time };
  }

  function isPrecompressed(bytes) {
    if (!bytes || bytes.length < 256) return false;
    // PNG (\x89PNG\r\n\x1a\n)
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
        bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return true;
    // JPEG (\xff\xd8\xff)
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true;
    // ZIP / BRU / BRUSHSET (PK\x03\x04)
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) return true;
    // WebP (RIFF....WEBP)
    if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true;
    return false;
  }

  const MAX_ZIP32_ENTRIES = 0xffff;
  const MAX_ZIP32_U32 = 0xffffffff;

  function makeZipEntry(f, now, offset) {
    if (offset > MAX_ZIP32_U32) throw new Error('ZIP 偏移超过标准 ZIP 上限（4GB），无法写入');
    const nameBytes = util.utf8Encode(f.name);
    if (nameBytes.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目文件名过长（超过 65535 字节）: ' + f.name);
    if (f.data.length > MAX_ZIP32_U32) throw new Error('ZIP 单条目体积超过标准 ZIP 上限（4GB）: ' + f.name);
    const crc = util.crc32(f.data);
    let data = f.data;
    let method = 0;
    if (!isPrecompressed(f.data)) {
      const comp = zlib.deflateRaw(f.data, 3);
      if (comp.length < f.data.length) {
        data = comp;
        method = 8;
      }
    }
    if (data.length > MAX_ZIP32_U32) throw new Error('ZIP 单条目压缩体积超过标准 ZIP 上限（4GB）: ' + f.name);
    const local = new Uint8Array(30 + nameBytes.length);
    const dv = new DataView(local.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(6, 0x0800, true); // utf8
    dv.setUint16(8, method, true);
    dv.setUint16(10, now.time, true);
    dv.setUint16(12, now.date, true);
    dv.setUint32(14, crc, true);
    dv.setUint32(18, data.length, true);
    dv.setUint32(22, f.data.length, true);
    dv.setUint16(26, nameBytes.length, true);
    dv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    const cen = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, now.time, true);
    cv.setUint16(14, now.date, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, f.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    cen.set(nameBytes, 46);
    return { local, data, cen, size: local.length + data.length };
  }

  function finalizeZip(chunks, central, offset) {
    if (central.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目数量超过标准 ZIP 上限（65535）');
    const cdStart = offset;
    if (cdStart > MAX_ZIP32_U32) throw new Error('ZIP 文件体积超过标准 ZIP 上限（4GB），无法写入中央目录');
    let cdSize = 0;
    for (const c of central) { chunks.push(c); cdSize += c.length; }
    if (cdSize > MAX_ZIP32_U32) throw new Error('ZIP 中央目录体积超过标准 ZIP 上限（4GB）');
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdStart, true);
    chunks.push(eocd);
    return util.concat(chunks);
  }

  /* Write zip: files: [{name, data: Uint8Array}] */
  function write(files) {
    if (files.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目数量超过标准 ZIP 上限（65535）');
    const chunks = [];
    const central = [];
    let offset = 0;
    const now = dosDateTime(new Date());
    for (const f of files) {
      const e = makeZipEntry(f, now, offset);
      chunks.push(e.local, e.data);
      central.push(e.cen);
      offset += e.size;
      if (offset > MAX_ZIP32_U32) throw new Error('ZIP 文件体积超过标准 ZIP 上限（4GB）');
    }
    return finalizeZip(chunks, central, offset);
  }

  /* 【第304轮】可取消的异步 ZIP 写出：与 write(files) 共用 makeZipEntry/finalizeZip，
     逐字节输出完全一致；每若干条目或大条目让出主线程并检查 shouldAbort，避免大包写容器卡死取消按钮。 */
  async function writeAsync(files, hooks) {
    if (files.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目数量超过标准 ZIP 上限（65535）');
    hooks = hooks || {};
    const tick = hooks.yieldTick || function () { return new Promise(function (r) { setTimeout(r, 0); }); };
    const chunks = [];
    const central = [];
    let offset = 0;
    const now = dosDateTime(new Date());
    for (let i = 0; i < files.length; i++) {
      if (hooks.shouldAbort && hooks.shouldAbort()) {
        const err = new Error('已取消');
        err.code = 'ABORTED';
        throw err;
      }
      const f = files[i];
      if (i > 0 && ((i & 3) === 0 || (f.data && f.data.length > 32768))) {
        await tick();
        if (hooks.shouldAbort && hooks.shouldAbort()) {
          const err = new Error('已取消');
          err.code = 'ABORTED';
          throw err;
        }
      }
      const e = makeZipEntry(f, now, offset);
      chunks.push(e.local, e.data);
      central.push(e.cen);
      offset += e.size;
      if (offset > MAX_ZIP32_U32) throw new Error('ZIP 文件体积超过标准 ZIP 上限（4GB）');
    }
    if (hooks.shouldAbort && hooks.shouldAbort()) {
      const err = new Error('已取消');
      err.code = 'ABORTED';
      throw err;
    }
    return finalizeZip(chunks, central, offset);
  }

  /* Write a zip the way 天生会画/GoPaint writes .gobrush archives:
     everything deflated, UTF-8 + data-descriptor flags (0x080A), data descriptors
     after each entry, create_version 45 in the central directory and the brush uuid
     as the archive comment. */
  function writeGopaint(files, comment) {
    if (files.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目数量超过标准 ZIP 上限（65535）');
    const chunks = [];
    const central = [];
    let offset = 0;
    const now = dosDateTime(new Date());
    const commentBytes = util.utf8Encode(comment || '');
    if (commentBytes.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 注释长度超过标准 ZIP 上限（65535 字节）');
    for (const f of files) {
      if (offset > MAX_ZIP32_U32) throw new Error('ZIP 偏移超过标准 ZIP 上限（4GB），无法写入');
      const nameBytes = util.utf8Encode(f.name);
      if (nameBytes.length > MAX_ZIP32_ENTRIES) throw new Error('ZIP 条目文件名过长（超过 65535 字节）: ' + f.name);
      if (f.data.length > MAX_ZIP32_U32) throw new Error('ZIP 单条目体积超过标准 ZIP 上限（4GB）: ' + f.name);
      const crc = util.crc32(f.data);
      const data = zlib.deflateRaw(f.data, isPrecompressed(f.data) ? 1 : 3);
      if (data.length > MAX_ZIP32_U32) throw new Error('ZIP 单条目压缩体积超过标准 ZIP 上限（4GB）: ' + f.name);
      const local = new Uint8Array(30 + nameBytes.length);
      const dv = new DataView(local.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true);
      dv.setUint16(6, 0x080a, true);
      dv.setUint16(8, 8, true);
      dv.setUint16(10, now.time, true);
      dv.setUint16(12, now.date, true);
      dv.setUint32(14, 0, true);
      dv.setUint32(18, 0, true);
      dv.setUint32(22, 0, true);
      dv.setUint16(26, nameBytes.length, true);
      dv.setUint16(28, 0, true);
      local.set(nameBytes, 30);
      const desc = new Uint8Array(16);
      const dd = new DataView(desc.buffer);
      dd.setUint32(0, 0x08074b50, true);
      dd.setUint32(4, crc, true);
      dd.setUint32(8, data.length, true);
      dd.setUint32(12, f.data.length, true);
      chunks.push(local, data, desc);
      const cen = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(cen.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 45, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x080a, true);
      cv.setUint16(10, 8, true);
      cv.setUint16(12, now.time, true);
      cv.setUint16(14, now.date, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, f.data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint32(42, offset, true);
      cen.set(nameBytes, 46);
      central.push(cen);
      offset += local.length + data.length + desc.length;
      if (offset > MAX_ZIP32_U32) throw new Error('ZIP 文件体积超过标准 ZIP 上限（4GB）');
    }
    const cdStart = offset;
    let cdSize = 0;
    for (const c of central) { chunks.push(c); cdSize += c.length; }
    if (cdSize > MAX_ZIP32_U32) throw new Error('ZIP 中央目录体积超过标准 ZIP 上限（4GB）');
    const eocd = new Uint8Array(22 + commentBytes.length);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, cdStart, true);
    ev.setUint16(20, commentBytes.length, true);
    eocd.set(commentBytes, 22);
    chunks.push(eocd);
    return util.concat(chunks);
  }

  const api = { isZip, read, readBlob, write, writeAsync, writeGopaint };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { zip: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);


