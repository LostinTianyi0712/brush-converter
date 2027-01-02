/* MediBang Paint / FireAlpaca material: .mdp = "mdipack" container
   [magic "mdipack\0"][u32 0][u32 xmlLen][u32 dataLen][XML][PAC sections]

   PAC image bin formats (reverse-engineered from real .mdp brush materials):
     plain bin : zlib(bytes = width*height*4 RGBA)
     tiled bin : u32 tileCount, u32 tileSize, then per tile:
                 [u32 col][u32 row][u32 0][u32 compLen] + zlib(tileSize*tileSize*4)
   The layer image is the brush stamp; the "thumb" bin is the 256px preview. */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zlib = isNode ? require('./zlib.js') : root.BC.zlib;
  const png = isNode ? require('./png.js') : root.BC.png;

  function u32(b, o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0; }
  function le32(n) { return new Uint8Array([n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, (n >>> 24) & 0xff]); }
  /* 材质图的实际用途是笔刷图章/预览；限制单张像素数与单块边长，
     防止伪造 XML 尺寸或伪造 tileSize 让解压流无限膨胀。 */
  const MAX_IMAGE_SIDE = 16384;
  const MAX_TILE = 4096;
  const MAX_PIXELS = 4096 * 4096;
  function validImageDims(w, h) {
    return Number.isSafeInteger(w) && Number.isSafeInteger(h) && w > 0 && h > 0 &&
      w <= MAX_IMAGE_SIDE && h <= MAX_IMAGE_SIDE && w * h <= MAX_PIXELS;
  }

  function isMdp(bytes) {
    if (!bytes || bytes.length < 24) return false;
    return util.ascii(bytes, 0, 8) === 'mdipack\u0000' || util.ascii(bytes, 0, 7) === 'mdipack';
  }

  /* ---------- PAC parsing ---------- */
  function readSections(pac) {
    const sections = [];
    let pos = 0;
    while (pos + 132 <= pac.length && util.ascii(pac, pos, 4) === 'PAC ') {
      const sectionSize = u32(pac, pos + 4);
      if (sectionSize < 132 || pos + sectionSize > pac.length) break;
      let name = '';
      for (let i = 0; i < 64; i++) {
        const c = pac[pos + 68 + i];
        if (!c) break;
        name += String.fromCharCode(c);
      }
      sections.push({ name: name, data: pac.subarray(pos + 132, pos + sectionSize), size: sectionSize });
      pos += sectionSize;
    }
    return sections;
  }

  function decodeBin(section, xmlInfo) {
    const data = section.data;
    if (!data || data.length < 8) return null;
    const maybeCount = u32(data, 0);
    // tiled bin: u32 tileCount, u32 unknown(128), then per tile
    //   [u32 col][u32 row][u32 0][u32 compLen] + zlib(tileSize*tileSize*4), 4-byte aligned
    if (maybeCount > 0 && maybeCount <= 200000) {
      const tiles = [];
      let p = 8;
      let ok = true;
      let tileSize = 0;
      const declaredTile = u32(data, 4);
      const tileLimit = declaredTile > 0 && declaredTile <= MAX_TILE
        ? declaredTile * declaredTile * 4 : MAX_TILE * MAX_TILE * 4;
      let totalRaw = 0;
      for (let i = 0; i < maybeCount; i++) {
        if (p + 16 > data.length) { ok = false; break; }
        const col = u32(data, p);
        const row = u32(data, p + 4);
        const compLen = u32(data, p + 12);
        if (!compLen || p + 16 + compLen > data.length) { ok = false; break; }
        let raw;
        try { raw = zlib.inflateLimited(data.subarray(p + 16, p + 16 + compLen), tileLimit); } catch (e) { ok = false; break; }
        if (raw.length % 4 !== 0) { ok = false; break; }
        const px = Math.round(Math.sqrt(raw.length / 4));
        if (!px || px > MAX_TILE || px * px * 4 !== raw.length) { ok = false; break; }
        if (!tileSize) tileSize = px;
        if (px !== tileSize) { ok = false; break; }
        totalRaw += raw.length;
        if (totalRaw > MAX_PIXELS * 4) { ok = false; break; }
        tiles.push({ col: col, row: row, raw: raw });
        p += 16 + compLen;
        p = (p + 3) & ~3;
      }
      if (ok && tiles.length === maybeCount && tileSize) {
        let width = xmlInfo && xmlInfo.width ? xmlInfo.width : 0;
        let height = xmlInfo && xmlInfo.height ? xmlInfo.height : 0;
        if (!validImageDims(width || 1, height || 1)) ok = false;
        for (const t of ok ? tiles : []) {
          const needW = (t.col + 1) * tileSize, needH = (t.row + 1) * tileSize;
          if (!Number.isSafeInteger(needW) || !Number.isSafeInteger(needH) ||
              needW > MAX_IMAGE_SIDE || needH > MAX_IMAGE_SIDE) { ok = false; break; }
          if (needW > width) width = needW;
          if (needH > height) height = needH;
        }
        if (ok) {
          width = Math.ceil(width / tileSize) * tileSize;
          height = Math.ceil(height / tileSize) * tileSize;
          if (!validImageDims(width, height)) ok = false;
        }
        if (ok) {
          const rgba = new Uint8Array(width * height * 4);
          for (const t of tiles) {
            for (let y = 0; y < tileSize; y++) {
              const dy = t.row * tileSize + y;
              if (dy >= height) break;
              const srcRow = y * tileSize * 4;
              const dstRow = (dy * width + t.col * tileSize) * 4;
              rgba.set(t.raw.subarray(srcRow, srcRow + tileSize * 4), dstRow);
            }
          }
          return { w: width, h: height, rgba: rgba, tiled: true };
        }
      }
    }
    // plain bin: zlib of a full RGBA image
    try {
      const info = xmlInfo || {};
      let w = info.width || 0, h = info.height || 0;
      if (w > 0 && h > 0) {
        /* XML 已声明画布时以它为唯一尺寸：解压前按期望字节数限流，
           解压后长度不符直接拒绝（不得再用平方反推把伪造尺寸“猜”成合法）。 */
        if (!validImageDims(w, h)) return null;
        const expected = w * h * 4;
        const raw = zlib.inflateLimited(data, expected);
        if (!raw || raw.length !== expected) return null;
        return { w: w, h: h, rgba: new Uint8Array(raw), tiled: false };
      }
      const raw = zlib.inflateLimited(data, MAX_PIXELS * 4);
      const side = Math.round(Math.sqrt(raw.length / 4));
      if (!validImageDims(side, side) || side * side * 4 !== raw.length) return null;
      return { w: side, h: side, rgba: new Uint8Array(raw), tiled: false };
    } catch (e) {
      return null;
    }
  }

  /* crop fully transparent margins so a stamp document becomes a tight brush tip */
  function cropAlpha(img) {
    let minX = img.w, minY = img.h, maxX = -1, maxY = -1;
    for (let y = 0; y < img.h; y++) {
      for (let x = 0; x < img.w; x++) {
        if (img.rgba[(y * img.w + x) * 4 + 3] > 0) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < minX || maxY < minY) return img;
    const w = maxX - minX + 1, h = maxY - minY + 1;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      const src = ((minY + y) * img.w + minX) * 4;
      rgba.set(img.rgba.subarray(src, src + w * 4), y * w * 4);
    }
    return { w: w, h: h, rgba: rgba, tiled: img.tiled };
  }

  function parseXml(xml) {
    const info = { width: 0, height: 0, layers: [], thumb: null };
    const m = /<Mdiapp\b([^>]*)>/.exec(xml);
    if (m) {
      const w = /width="(\d+)"/.exec(m[1]);
      const h = /height="(\d+)"/.exec(m[1]);
      if (w) info.width = parseInt(w[1], 10);
      if (h) info.height = parseInt(h[1], 10);
    }
    const th = /<Thumb\b([^>]*)\/?>/.exec(xml);
    if (th) {
      const bin = /bin="([^"]*)"/.exec(th[1]);
      if (bin) info.thumb = bin[1];
    }
    const layerRe = /<Layer\b([^>]*)\/?>/g;
    let lm;
    while ((lm = layerRe.exec(xml))) {
      const attrs = lm[1];
      const name = /name="([^"]*)"/.exec(attrs);
      const bin = /bin="([^"]*)"/.exec(attrs);
      const binType = /binType="([^"]*)"/.exec(attrs);
      const width = /width="(\d+)"/.exec(attrs);
      const height = /height="(\d+)"/.exec(attrs);
      info.layers.push({
        name: name ? name[1] : '',
        bin: bin ? bin[1] : '',
        binType: binType ? parseInt(binType[1], 10) : 1,
        width: width ? parseInt(width[1], 10) : info.width,
        height: height ? parseInt(height[1], 10) : info.height
      });
    }
    return info;
  }

  function toTip(img) {
    if (!img) return null;
    const rgba = png.toMaskRgba(img.rgba);
    return { w: img.w, h: img.h, rgb: img.rgba, rgba: rgba };
  }

  /* ---------- read ---------- */
  function parseMdp(bytes, fileName) {
    if (!isMdp(bytes)) throw new Error('不是 MediBang .mdp 材质文件');
    const xmlLen = u32(bytes, 12);
    const dataLen = u32(bytes, 16);
    if (xmlLen > bytes.length - 20 || xmlLen > 16 * 1024 * 1024 || dataLen > bytes.length - 20 - xmlLen) {
      throw new Error('MediBang .mdp 文件头长度无效或文件已截断');
    }
    const xml = util.utf8Decode(bytes.subarray(20, 20 + xmlLen));
    const pac = bytes.subarray(20 + xmlLen, 20 + xmlLen + dataLen);
    const info = parseXml(xml);
    const sections = readSections(pac);
    const warnings = [];
    const byName = {};
    for (const s of sections) byName[s.name] = s;
    // pick the largest layer bin as the brush stamp
    let stamp = null;
    const candidates = info.layers.filter(function (l) { return l.bin; });
    candidates.sort(function (a, b) { return (b.width * b.height) - (a.width * a.height); });
    for (const layer of candidates) {
      const sec = byName[layer.bin];
      if (!sec) continue;
      const img = decodeBin(sec, { width: layer.width || info.width, height: layer.height || info.height });
      if (img) { stamp = img; break; }
    }
    if (!stamp) {
      for (const s of sections) {
        if (s.name === info.thumb) continue;
        const img = decodeBin(s, info);
        if (img) { stamp = img; break; }
      }
    }
    if (!stamp && info.thumb && byName[info.thumb]) stamp = decodeBin(byName[info.thumb], info);
    if (!stamp) throw new Error('MediBang 文件里没有可读的图像数据');
    const tight = cropAlpha(stamp);
    if (!stamp.tiled) warnings.push('该 .mdp 为普通图像 bin（未分块）');
    const baseName = (fileName || 'medibang').replace(/\.[^.]+$/, '');
    return {
      brushes: [{
        name: baseName,
        /* 【minor-fix】源文档 XML 原样留一份：写侧过去用固定骨架重建，
           dpi / checkerBG / bgColor / CreateTime / UpdateTime / ICCProfiles /
           Animation，以及 Layer 上的 name / color / halftoneType / halftoneLine
           全部被写死（preset_neon 实测 12/41 失真、3 项掉槽）。 */
        _rawMdpXml: xml,
        /* 【第265轮】原始 zip 字节：写侧在「未改动」时直接回吐，避免重新编码 layerBin/thumbBin */
        _rawMdp: bytes,
        tip: toTip(tight),
        sizePx: Math.max(tight.w, tight.h),
        spacingPct: 25,
        opacity: 1,
        hardness: 1,
        angle: 0,
        roundness: 100,
        pressure: false,
        pressureSize: false,
        minSizeRatio: 1,
        source: 'medibang'
      }].map(function (b) {
        /* 【第265轮】原样透传判据：解析完立刻记一份指纹，makeMdp 用它判断「有没有被改过」 */
        b._rawBrushState = util.brushFingerprint(b);
        return b;
      }),
      warnings: warnings
    };
  }

  /* ---------- write ---------- */
  /* 在源 XML 上只改「必须改」的属性：画布尺寸（笔尖尺寸变了）、
     thumb/layer 的 bin 名（我们重新生成的 PAC 段名）与 Layer 的 type（写的是 32bpp RGBA）。
     其余属性、其余子元素（CreateTime/UpdateTime/ICCProfiles/Animation/半调设置）原样保留。 */
  function patchXml(srcXml, width, height, layerBin, thumbBin) {
    let xml = String(srcXml);
    const setAttr = function (tagText, name, value) {
      const re = new RegExp('(\\s' + name + '=")[^"]*(")');
      if (re.test(tagText)) return tagText.replace(re, function (m, a, b) { return a + value + b; });
      return tagText.replace(/\s*\/?>$/, function (m) { return ' ' + name + '="' + value + '"' + m; });
    };
    xml = xml.replace(/<Mdiapp\b[^>]*>/, function (tag) {
      let t = tag;
      t = setAttr(t, 'width', width);
      t = setAttr(t, 'height', height);
      return t;
    });
    xml = xml.replace(/<Thumb\b[^>]*\/?>/, function (tag) {
      let t = setAttr(tag, 'width', 256);
      t = setAttr(t, 'height', 256);
      t = setAttr(t, 'bin', thumbBin);
      return t;
    });
    /* 写侧只生成一个 layerBin + thumbBin（encodeTiled 分块数据）。多 <Layer> 源里
       只改首层会让其余层继续引用不存在的旧 PAC 段；所有层统一指向新 bin，
       尺寸/类型/存储方式都随新数据更新（与 buildXml 的 binType="2" 一致）。 */
    xml = xml.replace(/<Layer\b[^>]*\/?>/g, function (tag) {
      let t = tag;
      t = setAttr(t, 'width', width);
      t = setAttr(t, 'height', height);
      t = setAttr(t, 'type', '32bpp');
      t = setAttr(t, 'binType', '2');
      t = setAttr(t, 'bin', layerBin);
      return t;
    });
    return xml;
  }

  function buildXml(width, height, layerBin, thumbBin) {
    return '<?xml version="1.0" encoding="UTF-8" ?>\n'
      + '<Mdiapp width="' + width + '" height="' + height + '" dpi="350" checkerBG="true" bgColorR="255" bgColorG="255" bgColorB="255">\n'
      + '    <CreateTime time="0" timeString="1970-01-01T00:00:00" timeHash="00000000000000000000000000000000" />\n'
      + '    <UpdateTime time="0" timeString="1970-01-01T00:00:00" timeHash="00000000000000000000000000000000" rev="1" />\n'
      + '    <Thumb width="256" height="256" bin="' + thumbBin + '" />\n'
      + '    <Snaps />\n    <Guides />\n'
      + '    <ICCProfiles enabled="false" cmykView="false" blackPoint="true" renderingIntent="perceptual" />\n'
      + '    <Animation enabled="false" showNextPrev="true" baseLayer="false" fps="24" />\n'
      + '    <Layers active="0">\n'
      + '        <Layer name="layer0" width="' + width + '" height="' + height + '" mode="normal" alpha="255" id="0" parentId="-1" binType="2" bin="' + layerBin + '" type="32bpp" />\n'
      + '    </Layers>\n'
      + '</Mdiapp>\n';
  }

  function utf8Truncate(str, maxBytes) {
    const raw = util.utf8Encode(String(str || ''));
    if (raw.length <= maxBytes) return raw;
    let end = maxBytes;
    while (end > 0 && (raw[end] & 0xc0) === 0x80) end--;
    return raw.subarray(0, end);
  }

  function pacSection(name, payload) {
    const header = new Uint8Array(132);
    header.set(util.utf8Encode('PAC '), 0);
    const nb = utf8Truncate(name, 63);
    header.set(nb, 68);
    const out = util.concat([header, payload]);
    // section size = 132 + payload; fill fields 4/8/12/16
    const size = out.length;
    out.set(le32(size), 4);
    out.set(le32(1), 8);
    out.set(le32(payload.length), 12);
    out.set(le32(payload.length), 16);
    return out;
  }

  function encodeTiled(rgba, w, h, tileSize) {
    const cols = Math.ceil(w / tileSize);
    const rows = Math.ceil(h / tileSize);
    const parts = [le32(cols * rows), le32(tileSize)];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const tile = new Uint8Array(tileSize * tileSize * 4);
        for (let y = 0; y < tileSize; y++) {
          const sy = row * tileSize + y;
          if (sy >= h) break;
          const srcRow = (sy * w + col * tileSize) * 4;
          const dstRow = y * tileSize * 4;
          for (let x = 0; x < tileSize; x++) {
            const sx = col * tileSize + x;
            if (sx >= w) break;
            const si = srcRow + x * 4;
            const di = dstRow + x * 4;
            tile[di] = rgba[si]; tile[di + 1] = rgba[si + 1]; tile[di + 2] = rgba[si + 2]; tile[di + 3] = rgba[si + 3];
          }
        }
        const comp = zlib.deflate(tile, 6);
        const head = new Uint8Array(16);
        head.set(le32(col), 0);
        head.set(le32(row), 4);
        head.set(le32(0), 8);
        head.set(le32(comp.length), 12);
        parts.push(head, comp);
        // 每个 tile 的压缩数据后补齐到 4 字节：读取端 decodeBin 按 (p+3)&~3 跳转，
        // 实际 MediBang 文件也如此；不补会对齐错位导致第 2 个及之后 tile 无法解析。
        const pad = (4 - (comp.length & 3)) & 3;
        if (pad) parts.push(new Uint8Array(pad));
      }
    }
    return util.concat(parts);
  }

  function encodePlain(rgba) {
    return zlib.deflate(rgba, 6);
  }

  /* one brush -> one .mdp material (stamp document) */
  function writeMdp(brush) {
    const limit = 500;
    let tip = brush.tip;
    if (!tip) throw new Error('该笔刷没有笔尖图像，无法写入 MDP');
    let w = tip.w, h = tip.h, rgba = tip.rgba;
    if (!rgba) {
      const gray = util.tipGray8(tip) || tip.data;
      rgba = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) {
        rgba[i * 4] = 255; rgba[i * 4 + 1] = 255; rgba[i * 4 + 2] = 255; rgba[i * 4 + 3] = gray[i];
      }
    }
    if (Math.max(w, h) > limit) {
      const sc = limit / Math.max(w, h);
      const nw = Math.max(1, Math.round(w * sc)), nh = Math.max(1, Math.round(h * sc));
      rgba = png.resize(rgba, w, h, nw, nh);
      w = nw; h = nh;
    }
    const tileSize = 128;
    const layerBin = 'layer0img';
    const thumbBin = 'thumb';
    // thumbnail: 256x256 resized copy
    const tw = 256, th = 256;
    const thumbRgba = png.resize(rgba, w, h, tw, th);
    const xml = (brush._rawMdpXml && typeof brush._rawMdpXml === 'string')
      ? patchXml(brush._rawMdpXml, w, h, layerBin, thumbBin)
      : buildXml(w, h, layerBin, thumbBin);
    const pac = util.concat([
      pacSection(thumbBin, encodePlain(thumbRgba)),
      pacSection(layerBin, encodeTiled(rgba, w, h, tileSize))
    ]);
    const xmlBytes = util.utf8Encode(xml);
    const head = util.concat([
      util.utf8Encode('mdipack\u0000'),
      le32(0),
      le32(xmlBytes.length),
      le32(pac.length)
    ]);
    return util.concat([head, xmlBytes, pac]);
  }

  // Only parse literal controls. Input Lua is never run, copied to the
  // output, or allowed to resolve a file or a texture ID.
  function parseScript(bytes, filename) {
    if (!bytes?.length || bytes.length > 512 * 1024) throw new Error('MediBang 笔刷脚本为空或超过 512 KiB');
    const text = util.utf8Decode(bytes).replace(/^\uFEFF/, '');
    const code = text.replace(/--\[\[[\s\S]*?\]\]|--[^\n]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g,' ');
    if (code.includes('\0') || !/\bfunction\s+main\s*\(\s*\w+\s*,\s*\w+\s*,\s*\w+\s*\)/.test(code) ||
        !/\bbs_(?:ellipse|rect|pixel_set|polygon|texture|textureid)\s*\(/.test(code) || !/\bend\b/.test(code))
      throw new Error('无法识别 MediBang .bs 笔刷脚本，需有 main(x,y,p) 和绘制指令');
    const b = {source:'bs', name:String(filename).split(/[/\\]/).pop().replace(/\.bs$/i,'') || 'Script',
      sizePx:30, spacingPct:10, hardness:1, roundness:100, opacity:1, pressureSize:false, pressureOpacity:false};
    const warnings = ['MediBang 脚本只做静态读取，预览为近似笔尖。导出时重新生成脚本，不执行或复制原 Lua。'];
    for (const [key, low, high] of [['roundness',1,100],['angle',-360,360],['opacity',0,1],['pressureSize',0,1],['pressureOpacity',0,1]]) {
      const hit = code.match(new RegExp('^local bc_' + key + ' = (-?\\d+(?:\\.\\d+)?)\\s*$','m'));
      if (hit && +hit[1] >= low && +hit[1] <= high) b[key] = key.startsWith('pressure') ? +hit[1] === 1 : +hit[1];
    }
    b.pressure = b.pressureSize || b.pressureOpacity;
    const table = code.match(/^local bs_texture = \{([0-9, ]{1,256})\}\s*$/m);
    const cells = table && table[1].split(',').map(Number);
    if (cells?.length === 64 && cells.every(v => Number.isInteger(v) && v >= 0 && v <= 255)) {
      const rgba = new Uint8Array(256);
      cells.forEach((v,i) => { rgba.fill(v,i*4,i*4+3); rgba[i*4+3] = 255; });
      b._grainRgba = {w:8,h:8,rgba};
      b.hasTexture = true;
      b.textureDepth = 1;
    } else if (/\bbs_texture(?:id)?\b/.test(code)) warnings.push('无法解析脚本中的纹理引用，未读取外部文件或猜测素材编号');
    return {brushes:[b], warnings};
  }

  // The local Lua table is sampled by this script itself. bs_texture is
  // not assumed to be a function provided by the host.
  function writeScript(b, tex) {
    const bounded = (n,lo,hi,d) => Number.isFinite(n) ? +Math.max(lo,Math.min(hi,n)).toFixed(6) : d;
    const controls = {roundness:bounded(b.roundness,1,100,100), angle:bounded(b.angle,-360,360,0),
      opacity:bounded(b.opacity,0,1,1), pressureSize:b.pressureSize ? 1 : 0, pressureOpacity:b.pressureOpacity ? 1 : 0};
    const lines = Object.keys(controls).map(k => 'local bc_' + k + ' = ' + controls[k]);
    const warnings = ['.bs 按宿主笔宽生成椭圆笔，忽略自定义笔尖、双笔和原脚本逻辑。请在 MediBang 中核对尺寸、间距和压感。'];
    if (tex) {
      const depth = bounded(b.textureDepth,0,1,1);
      const cells = Array.from({length:64}, (_,i) => {
        const x = Math.floor(((i % 8) + .5) * tex.w / 8), y = Math.floor(((i >> 3) + .5) * tex.h / 8);
        return Math.round(255 * (1 - depth) + depth * tex.gray[y * tex.w + x]);
      });
      lines.push('local bs_texture = {' + cells.join(',') + '}');
      warnings.push('脚本以 8×8 灰阶点阵近似纹理，纹理随笔尖移动');
    } else if (b.hasTexture && b.textureDepth !== 0) warnings.push('无可用纹理或已禁用纹理，脚本未嵌入纹理');
    lines.push('function main(x, y, p)', '  local r, g, b = bs_fore()',
      '  local w = bs_width_max()', '  if bc_pressureSize == 1 then w = w * p end',
      '  local h = w * bc_roundness / 100', '  local rad = bc_angle * 0.017453292519943295',
      '  local a = bs_opaque() * 255 * bc_opacity', '  if bc_pressureOpacity == 1 then a = a * p end',
      '  if w <= 0 or a <= 0 then return 1 end');
    if (tex) lines.push('  for j = 0, 7 do', '    for i = 0, 7 do',
      '      local dx, dy = i - 3.5, j - 3.5', '      local tone = bs_texture[1 + j * 8 + i]',
      '      if dx * dx + dy * dy <= 16 and tone > 0 then',
      '        local u, v = bs_rotate(dx * w / 8, dy * h / 8, rad)',
      '        bs_ellipse(x + u, y + v, w / 8, h / 8, rad, r, g, b, a * tone / 255)',
      '      end', '    end', '  end');
    else lines.push('  bs_ellipse(x, y, w, h, rad, r, g, b, a)');
    lines.push('  return 1', 'end', 'bs_setmode(1)', '');
    return {bytes:util.utf8Encode(lines.join('\n')), count:1, warnings};
  }

  const api = { parseScript, writeScript, isMdp, parseMdp, writeMdp, patchXml, pacSection };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { medibang: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
