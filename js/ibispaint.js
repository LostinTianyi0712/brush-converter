/* ibisPaint (.ipv) brush pattern artwork reader & writer (template-free).
 *
 * Verified against Windows ibisPaint 14.1.8 (Rounds 696-703):
 *   - Supports square 16-aligned 8-bit grayscale alpha tips (type=2) and textures (type=4),
 *     tested up to 512x512 (0 pixel error in native cache).
 *   - Writes 33 calibrated trial-brush parameters into outer 0x01000202 inside 0x01000605:
 *     off 0 brushType (0x20000 mono / 0x20001 watercolor / 0x20002 double outline),
 *     off 12 thickness, off 16 maxThickness, off 20 startThickness, off 24 endThickness,
 *     off 28 startOpacity, off 32 endOpacity, off 36 initialAngle (deg),
 *     off 40 spacing, off 44 patternOpacity,
 *     off 48 flags (bit 1 = follow stroke, bit 2 = opacity saturation, bit 15 = separate stroke OFF / buildUp),
 *     off 52 pressureThickness, off 56 pressureOpacity,
 *     off 60 jitterAngle, off 64 jitterOpacity, off 68 jitterThickness,
 *     off 456 brushOpacity, off 460 jitterPosition, off 464 jitterSpacing,
 *     off 480 watercolorMix, off 484 watercolorWet, off 488 watercolorDrag,
 *     off 492 speedThickness, off 496 speedOpacity,
 *     off 516 textureOpacity, off 524 minThickness, off 544 textureRef (16-byte key),
 *     off 568 blendMode (22 calibrated modes in ir.IBIS_BLEND: 0=normal..43=hardMix),
 *     off 576 outlineArea (double mode), off 632 outlineAngle (double mode, deg),
 *     off 648 textureLowerLimit, off 652 extFlags (0x200 | (decreaseOpacity ? 1 : 0)),
 *     off 716 startTime, off 720 endTime.
 *   - Pure JS (Uint8Array / DataView), works in Browser, Web Worker, Electron and Node.
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const ir = isNode ? require('./ir.js') : root.BC.ir;
  const png = isNode ? require('./png.js') : root.BC.png;
  const zip = isNode ? require('./zip.js') : root.BC.zip;

  const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const RPNG_MAGIC = new Uint8Array([0x52, 0x50, 0x4e, 0x47]);
  const DEFAULT_TIP_HEX = 'b0e8393669c5dbd484f4544091f27a46';
  const DEFAULT_PAPER_HEX = 'a54f0041a9e15b050f25c463f1db7449';

  function clamp(v, a, b) {
    if (typeof v !== 'number' || !isFinite(v)) return a;
    return v < a ? a : (v > b ? b : v);
  }

  function concatBytes(parts) {
    let total = 0;
    for (let i = 0; i < parts.length; i++) total += parts[i].length;
    const out = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < parts.length; i++) {
      out.set(parts[i], off);
      off += parts[i].length;
    }
    return out;
  }

  function u16be(v) {
    const b = new Uint8Array(2);
    new DataView(b.buffer).setUint16(0, v >>> 0, false);
    return b;
  }

  function u32be(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, false);
    return b;
  }

  function i32be(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setInt32(0, v | 0, false);
    return b;
  }

  function f32be(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setFloat32(0, v, false);
    return b;
  }

  function f64be(v) {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setFloat64(0, v, false);
    return b;
  }

  function byteOf(v) {
    return new Uint8Array([v & 0xff]);
  }

  function zeros(n) {
    return new Uint8Array(n);
  }

  function hexToBytes(hex) {
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return out;
  }

  function randomHexBytes(n) {
    const b = new Uint8Array(n);
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(b);
    } else {
      for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
    }
    return b;
  }

  function makeDocId() {
    const b = randomHexBytes(5);
    let s = '';
    for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0').toUpperCase();
    return s;
  }

  function makeUuid() {
    const b = randomHexBytes(16);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const h = [];
    for (let i = 0; i < 16; i++) h.push(b[i].toString(16).padStart(2, '0'));
    return h.slice(0, 4).join('') + '-' + h.slice(4, 6).join('') + '-' +
      h.slice(6, 8).join('') + '-' + h.slice(8, 10).join('') + '-' + h.slice(10).join('');
  }

  function strBytes(s) {
    const b = util.utf8Encode(String(s || ''));
    return concatBytes([u16be(b.length), b]);
  }

  function packRecord(id, parts) {
    const data = Array.isArray(parts) ? concatBytes(parts) : parts;
    return concatBytes([u32be(id), u32be(data.length), data, i32be(-(8 + data.length))]);
  }

  function groupBytes(items, fn) {
    const parts = [u32be(items.length)];
    for (let i = 0; i < items.length; i++) parts.push(fn(items[i], i));
    return concatBytes(parts);
  }

  function words() {
    const parts = [];
    for (let i = 0; i < arguments.length; i++) parts.push(u32be(arguments[i]));
    return concatBytes(parts);
  }

  function floats() {
    const parts = [];
    for (let i = 0; i < arguments.length; i++) parts.push(f32be(arguments[i]));
    return concatBytes(parts);
  }

  function indexOfSub(hay, needle, from) {
    const start = from || 0;
    const end = hay.length - needle.length;
    for (let i = start; i <= end; i++) {
      let ok = true;
      for (let j = 0; j < needle.length; j++) {
        if (hay[i + j] !== needle[j]) { ok = false; break; }
      }
      if (ok) return i;
    }
    return -1;
  }

  function parseRecords(bytes) {
    if (!bytes || bytes.length < 12) return null;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const list = [];
    for (let i = 0; i < bytes.length;) {
      if (i + 12 > bytes.length) return null;
      const id = dv.getUint32(i, false);
      const size = dv.getUint32(i + 4, false);
      const end = i + 8 + size;
      if (end + 4 > bytes.length) return null;
      const trailer = dv.getInt32(end, false);
      if (trailer !== -(8 + size)) return null;
      list.push({ id: id, pos: i, data: bytes.subarray(i + 8, end) });
      i = end + 4;
    }
    return list;
  }

  function isIpv(bytes) {
    if (!bytes || bytes.length < 40) return false;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (dv.getUint32(0, false) !== 0x01000100) return false;
    const size = dv.getUint32(4, false);
    if (size < 18 || size > 4096 || 12 + size > bytes.length) return false;
    return dv.getInt32(8 + size, false) === -(8 + size);
  }

  function sanitizeTitle(name) {
    const raw = String(name || 'Brush').replace(/[\r\n\t\x00-\x1f]/g, ' ').trim() || 'Brush';
    // Truncate cleanly to <= 60 UTF-8 bytes
    const bytes = util.utf8Encode(raw.slice(0, 61));
    if (bytes.length <= 60) return raw;
    let end = 60;
    while ((bytes[end] & 0xc0) === 0x80) end--;
    return util.utf8Decode(bytes.subarray(0, end));
  }

  function squareLayerRpng(pngBytes, side) {
    const spans = [];
    for (let pixels = side * side; pixels > 0; pixels -= 65535) {
      spans.push(u16be(0), u16be(Math.min(65535, pixels)));
    }
    const runs = concatBytes(spans);
    const grid = Math.ceil(side / 256);
    return concatBytes([
      RPNG_MAGIC, u32be(45), u32be(0), u32be(grid), u32be(grid), byteOf(0),
      u32be(side), u32be(side), u32be(0), u32be(0),
      u32be(side), u32be(side), u32be(0), u32be(0),
      u32be(runs.length), runs, u32be(pngBytes.length), pngBytes
    ]);
  }

  function buildRoundTipRgba(side, hardness) {
    const h = clamp(hardness === undefined ? 0.85 : hardness, 0, 1);
    const rgba = new Uint8Array(side * side * 4);
    const cx = (side - 1) / 2;
    const radius = side * 0.45;
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        const d = Math.hypot(x - cx, y - cx) / radius;
        let a = 0;
        if (d < 1) {
          if (h >= 0.99) {
            a = d < 0.96 ? 255 : Math.round(255 * (1 - (d - 0.96) / 0.04));
          } else if (d <= h) {
            a = 255;
          } else {
            const t = (d - h) / (1 - h);
            a = Math.round(255 * 0.5 * (1 + Math.cos(Math.PI * t)));
          }
        }
        rgba[(y * side + x) * 4 + 3] = clamp(a, 0, 255);
      }
    }
    return rgba;
  }

  function extractAlphaGrid(img) {
    const w = img.w || img.width;
    const h = img.h || img.height;
    const src = img.rgba || img.data;
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w <= 0 || h <= 0 ||
        !src || (src.length !== w * h && src.length !== w * h * 4)) throw new Error('图案尺寸与像素数据不符');
    if (src.length === w * h) return { w: w, h: h, alpha: src };
    const out = new Uint8Array(w * h);
    // Check if image has meaningful alpha variation; if opaque RGB, derive coverage from darkness.
    // Full-bleed solid square tips in BrushConv IR (e.g. Procreate Blank) are all-white opaque RGBA
    // (255,255,255,255) — treat all-white opaque as full alpha coverage instead of inverting to 0.
    let useAlpha = !!img.alphaMask;
    let hasNonWhite = false;
    for (let i = 0; i < w * h; i++) {
      const o = i * 4;
      if (src[o + 3] !== 255) { useAlpha = true; break; }
      if (!hasNonWhite && (src[o] !== 255 || src[o + 1] !== 255 || src[o + 2] !== 255)) hasNonWhite = true;
    }
    if (useAlpha || !hasNonWhite) {
      for (let i = 0; i < w * h; i++) out[i] = src[i * 4 + 3];
    } else {
      for (let i = 0; i < w * h; i++) {
        const luma = Math.round(0.299 * src[i * 4] + 0.587 * src[i * 4 + 1] + 0.114 * src[i * 4 + 2]);
        out[i] = 255 - luma;
      }
    }
    return { w: w, h: h, alpha: out };
  }

  function normalizeSquareAlpha(img, maxSide, invert, wideSpray = false) {
    const cap = clamp(Math.floor((maxSide || 512) / 16) * 16, 64, 512);
    const grid = extractAlphaGrid(img);
    const sw = grid.w;
    const sh = grid.h;
    const srcA = grid.alpha;
    const maxDim = Math.max(sw, sh);
    let side = maxDim <= 256 && !wideSpray ? 256 : 512;
    if (side > cap) side = cap;

    const rgba = new Uint8Array(side * side * 4);
    if (sw === side && sh === side) {
      for (let i = 0; i < srcA.length; i++) rgba[4 * i + 3] = invert ? 255 - srcA[i] : srcA[i];
      return { side: side, rgba: rgba };
    }
    const scale = Math.min(side / sw, side / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    const ox = (side - dw) / 2;
    const oy = (side - dh) / 2;

    // A single bilinear sample can miss every hairline when reducing an
    // evenly spaced pattern. Average the source area of each destination
    // pixel. Padding stays transparent even for inverted texture masks.
    if (scale < 1) {
      const alpha = util.resizeMaskArea(srcA, sw, sh, side, side, { square: true, invert });
      for (let i = 0; i < alpha.length; i++) rgba[i * 4 + 3] = alpha[i];
      return { side, rgba };
    }

    // The short edge of a centred rectangle can land inside a pixel.
    // Preserve its fractional coverage instead of rounding the frame to
    // whole columns. Continue bilinear sampling inside the actual shape.
    for (let y = 0; y < side; y++) {
      const sy = (y + 0.5 - oy) / scale - 0.5;
      const cy = Math.min(1, y + 1 - oy, oy + dh - y);
      if (cy <= 0) continue;
      for (let x = 0; x < side; x++) {
        const sx = (x + 0.5 - ox) / scale - 0.5;
        const cx = Math.min(1, x + 1 - ox, ox + dw - x);
        let a = 0;
        if (cx > 0) {
          const x0 = clamp(Math.floor(sx), 0, sw - 1);
          const y0 = clamp(Math.floor(sy), 0, sh - 1);
          const x1 = clamp(x0 + 1, 0, sw - 1);
          const y1 = clamp(y0 + 1, 0, sh - 1);
          const fx = clamp(sx - x0, 0, 1);
          const fy = clamp(sy - y0, 0, 1);
          const v00 = srcA[y0 * sw + x0];
          const v10 = srcA[y0 * sw + x1];
          const v01 = srcA[y1 * sw + x0];
          const v11 = srcA[y1 * sw + x1];
          const top = v00 + (v10 - v00) * fx;
          const bot = v01 + (v11 - v01) * fx;
          const sample = top + (bot - top) * fy;
          a = Math.round((invert ? 255 - sample : sample) * cx * cy);
        }
        rgba[(y * side + x) * 4 + 3] = clamp(a, 0, 255);
      }
    }
    return { side: side, rgba: rgba };
  }

  function makeLayerProps(id) {
    const unset = i32be(-2147483648);
    return packRecord(0x03000402, [
      i32be(id), byteOf(1), f32be(id === -1 ? 0.5 : 1), i32be(0), i32be(-1),
      unset, u16be(0), i32be(-1), i32be(0), id === -1 ? unset : i32be(-5), i32be(0), unset, i32be(-1)
    ]);
  }

  function makeGuides() {
    const third = 0.3333333134651184;
    const rulers = [
      [],
      [0.5, 0.5, NaN],
      [0.5, 0.5, 36, NaN],
      [0.5, 0.5, 36, NaN],
      [0.25, 0.25, 0.75, 0.25, 0.75, 0.75, 0.25, 0.75, 3, 3, 0, NaN, 0, 0],
      [0.45, 0.25, 0.75, third, 0.75, 2 / 3, 0.45, 0.75, 0.25, 2 / 3, 0.25, third,
        0, 0, 3, 3, 3, 0, 0, 0, 0, 0, 0, NaN, 0, 0, 0, 0, 0, 0, 0]
    ];
    return groupBytes(rulers, function (values, n) {
      const fparts = [];
      for (let i = 0; i < values.length; i++) fparts.push(f32be(values[i]));
      return packRecord(0x03000900, [byteOf(n), u32be(values.length), concatBytes(fparts)]);
    });
  }

  function buildTrialPen(type, params) {
    const ref = function (hex) { return concatBytes([u32be(16), hexToBytes(hex)]); };
    const tipRef = ref(DEFAULT_TIP_HEX);
    const paperRef = ref(DEFAULT_PAPER_HEX);
    const hasTexRef = type === 2 && params.textureKey && /^[0-9a-f]{32}$/i.test(params.textureKey);
    const texRef = hasTexRef ? ref(params.textureKey.toLowerCase()) : paperRef;

    const brushModeWord = params.doubleOutline ? 0x20002 : (params.watercolor ? 0x20001 : 0x20000);
    const outlineArea = clamp(params.outlineArea !== undefined ? params.outlineArea : 0.5, 0, 2);
    const outlineAngle = ((Number(params.outlineAngle || 0) % 360) + 360) % 360;
    const thickness = clamp(params.thickness, 1, 1000);
    const maxThickness = Number.isFinite(params.maxThickness)
      ? clamp(params.maxThickness, thickness, 1000) : Math.max(30, Math.ceil(thickness));
    const startThickness = clamp(params.startThickness, 0, 1);
    const endThickness = clamp(params.endThickness, 0, 1);
    const startOpacity = clamp(params.startOpacity, 0, 2);
    const endOpacity = clamp(params.endOpacity, 0, 2);
    const initialAngle = ((params.initialAngle % 360) + 360) % 360;
    const spacing = clamp(params.spacing, 0.01, 5);
    const patternOpacity = clamp(params.patternOpacity, 0, 1);
    let flags = 0xa820021d;
    if (params.followRotation) flags |= 0x02;
    if (params.opacitySaturation === false) flags &= ~0x04;
    if (params.buildUp) flags |= 0x8000;
    const blendMode = params.blendModeCode || 0;
    const extFlags = 0x200 | (params.decreaseOpacity ? 1 : 0);
    const pressureThickness = clamp(params.pressureThickness, -2, 2);
    const pressureOpacity = clamp(params.pressureOpacity, -2, 2);
    const jitterAngle = clamp(params.jitterAngle, 0, 1);
    const jitterOpacity = clamp(params.jitterOpacity, 0, 1);
    const jitterThickness = clamp(params.jitterThickness, 0, 1);
    const brushOpacity = clamp(params.brushOpacity, 0, 1);
    const jitterPosition = clamp(params.jitterPosition, 0, 5);
    const jitterSpacing = clamp(params.jitterSpacing, 0, 5);
    const watercolorMix = clamp(params.watercolorMix, 0, 1);
    const watercolorWet = clamp(params.watercolorWet, 0, 1);
    const watercolorDrag = clamp(params.watercolorDrag, 0, 1);
    const speedThickness = clamp(params.speedThickness, -2, 2);
    const speedOpacity = clamp(params.speedOpacity, -2, 2);
    const minThickness = clamp(params.minThickness, 0.3, Math.max(0.3, thickness));
    const startTime = clamp(params.startTime, 0, 10);
    const endTime = clamp(params.endTime, 0, 10);
    const texOpacity = Number.isFinite(params.nativeTextureOpacity) ? clamp(params.nativeTextureOpacity, 0, 2)
      : (hasTexRef || (type === 2 && params.hasCompanionTexture)) ? clamp(params.textureOpacity, 0, 1)
      : (type === 4 ? 1 : 0);
    const textureLowerLimit = clamp(params.textureLowerLimit, 0, 1);

    function makeBrushChunk(outer) {
      return packRecord(0x01000202, [
        words(outer ? brushModeWord : 0x20000, 1, 1),
        floats(
          outer ? thickness : (type === 2 ? 21 : 27),
          outer ? maxThickness : 30,
          outer ? startThickness : 0,
          outer ? endThickness : 0,
          outer ? startOpacity : 1,
          outer ? endOpacity : 1,
          outer ? initialAngle : 0,
          outer ? spacing : 0.22,
          outer ? patternOpacity : 1
        ),
        u32be(outer ? flags : 0xa820021d),
        floats(
          outer ? pressureThickness : 1,
          outer ? pressureOpacity : 0,
          outer ? jitterAngle : 0,
          outer ? jitterOpacity : 0,
          outer ? jitterThickness : 0
        ),
        u32be(outer ? 1 : 0),
        outer ? makeBrushChunk(false) : zeros(0),
        f32be(outer ? brushOpacity : 1),
        floats(
          outer ? jitterPosition : 0,
          outer ? jitterSpacing : 0
        ),
        zeros(12),
        floats(
          outer ? watercolorMix : 0,
          outer ? watercolorWet : 0,
          outer ? watercolorDrag : 0,
          outer ? speedThickness : 0,
          outer ? speedOpacity : 0
        ),
        zeros(8),
        floats(1, 0, outer ? texOpacity : 0, 0, outer ? minThickness : 0.3),
        tipRef,
        outer ? texRef : paperRef,
        u32be(outer ? blendMode : 0), i32be(-1),
        floats(outer ? outlineArea : 0.5, 0.05, 5),
        zeros(16),
        paperRef,
        zeros(8), f32be(outer ? outlineAngle : 0), zeros(12), f32be(outer ? textureLowerLimit : 0),
        u32be(outer ? extFlags : 0x200),
        zeros(12),
        f32be(0.689),
        u32be(2), floats(0, 1, 1, 0),
        u32be(2), floats(0, 1, 1, 0, 0, outer ? startTime : 1, outer ? endTime : 1, 0, 0, 0, 0.4, 0.4, 0)
      ]);
    }

    return packRecord(0x01000605, [words(1, 1), makeBrushChunk(true), u16be(0)]);
  }

  // A wet edge is pigment concentrated near a contour, not a color-mixing mode.
  // Approximate it on the normalized stamp, keeping the source and grain intact.
  function wetStamp(rgba, side, amount) {
    // Integrate coverage along the direction of travel. Concentrating pigment
    // across the path avoids repeatedly darkening the centre with a full ring.
    const row = new Float32Array(side);
    let peak = 0;
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) row[y] += rgba[(y * side + x) * 4 + 3];
      peak = Math.max(peak, row[y]);
    }
    if (!peak) return false;
    // Only use this profile when a soft transition exists on both sides.
    const middle = row.indexOf(peak);
    const shoulder = v => v >= peak * 0.35 && v <= peak * 0.55;
    // Use the half-coverage span to keep a soft fringe outside the pigment.
    // The rim bends inwards at the ends of each dab so turns overlap gradually.
    const first = row.findIndex(shoulder);
    if (first < 0 || first >= middle) return false;
    let last = side - 1;
    while (last > middle && !shoulder(row[last])) last--;
    if (last <= middle) return false;
    const radius = (last - first) / 2;
    if (radius < side * 0.12) return false;
    const centre = first + radius;
    // Separate the two Gaussian fades so only the curved rim needs a
    // per-pixel exponential on 512 px stamps.
    const offset = new Float64Array(side);
    const fade = new Float64Array(side);
    const pigment = new Float64Array(side);
    for (let x = 0; x < side; x++) {
      const u = (x + 0.5 - side / 2) / radius;
      offset[x] = 0.32 * u * u;
      fade[x] = Math.exp(-0.85 * offset[x]);
      pigment[x] = 0.72 * Math.exp(-1.9 * u * u);
    }
    for (let y = 0; y < side; y++) {
      const v = (y - centre) / radius;
      const wash = 0.10 * Math.exp(-0.85 * v * v);
      for (let x = 0; x < side; x++) {
        const i = (y * side + x) * 4 + 3;
        const a = rgba[i];
        if (!a) continue;
        const dist = v * v + offset[x];
        const rim = Math.exp(-Math.pow((dist - 0.58) / 0.13, 2));
        const gain = wash * fade[x] + rim * pigment[x];
        rgba[i] = Math.round(a * (1 + amount * (gain - 1)));
      }
    }
    return true;
  }

  // A registered ibisPaint stamp has one motion track. Transfer only a
  // fraction of the sub-brush scatter so the primary silhouette stays legible.
  function adaptDualDynamics(b, p, rgba, opts) {
    const sub = b.dualBrush;
    if (!sub || !b.dualOn || !b.dualTip || !(b.dualTip.rgba || b.dualTip.data) ||
        opts.dualBake === false || opts.noDualBake || opts.bakeDualBlendLegacy ||
        p.watercolor || b.wetEdgesOn || !Number.isFinite(b.spacingPct) ||
        b.spacingPct < 0 || b.spacingPct > 10) return;

    // A zero source interval means continuous deposition, not the 22%
    // fallback used for unknown spacing. Keep the native one-percent floor.
    const continuous = b.spacingPct === 0;
    if (continuous) p.spacing = 0.01;
    if (Number.isFinite(b.flowPct) || !(p.pressureOpacity > 0)) return;
    const step = Math.max(0.01, p.spacing);
    const scatter = sub.scatterOn && Number.isFinite(sub.scatterPct)
      ? clamp(sub.scatterPct / 100, 0, 1) : 0;
    const copies = sub.scatterOn ? clamp(sub.scatterCount || 1, 1, 8) : 1;
    const spread = scatter + (copies - 1) * 0.05;
    let sum = 0;
    for (let i = 3; i < rgba.length; i += 4) sum += rgba[i];
    const density = sum / (rgba.length / 4 * 255);
    if (!density) return;
    // Thin streaks need less sideways movement than a broad wash.
    const drift = Math.min(0.09, Math.sqrt(density) * 0.24, spread * 0.23);
    // Fine parallel marks lose their gaps if full scatter is applied at
    // every sample of a continuous stroke.
    p.jitterPosition = Math.max(p.jitterPosition, continuous ? drift * 0.35 : drift);
    p.jitterSpacing = Math.max(p.jitterSpacing, Math.min(0.28, spread * 0.65));
    p.jitterOpacity = Math.max(p.jitterOpacity, Math.min(0.32, spread * 0.8));

    // Leave some low-alpha gaps between overlapping impressions. With fewer
    // layers near the ends these gaps expose the original tip's grain.
    const layers = density / step;
    const target = p.pressureThickness > 0 ? 1.4 : 0.72;
    p.patternOpacity = clamp(target / Math.max(1, layers), 0.06, 1);
    if (!b.taperOn) {
      p.startOpacity = p.endOpacity = 1 - 0.97 * p.pressureOpacity;
      // In ibisPaint zero width with a long fade pinches both ends to a
      // point. Keep full width for opacity-only pressure.
      p.startThickness = p.endThickness = 1 - p.pressureThickness;
      p.startTime = p.endTime = 1 + 2.2 * p.pressureOpacity;
    }
  }

  // A moving grain at full Movement rolls over the stroke. Repeating the
  // same baked texture in each dab instead fills its own gaps. Estimate
  // this loss on the two principal axes of the actual output mask.
  function balanceRollingStamp(b, params, rgba, side, opts) {
    const movement = b._ipvGrainMovement;
    if (!b._ipvRollingBase || !(movement > 0 && movement <= 1) || params.doubleOutline ||
        !(params.spacing > 0 && params.spacing <= 0.5) || opts.textureKey) return;
    // Use the same bounds as the native trial pen. Profiles are limited
    // to 2 x 512 entries and at most 100 impressions per brush diameter.
    const spread = 1 + 2 * clamp(params.jitterPosition, 0, 5);
    const repeats = 1 / (Math.max(0.01, params.spacing) * spread);
    if (repeats < 2) return;
    const base = normalizeSquareAlpha(b._ipvRollingBase, side, false);
    function projected(data, width) {
      const lines = new Float64Array(width * 2);
      let total = 0, count = 0;
      for (let i = 3; i < data.length; i += 4) {
        const v = data[i];
        if (!v) continue;
        const k = (i - 3) / 4;
        lines[k % width] += v;
        lines[width + Math.floor(k / width)] += v;
        count++;
        total += v;
      }
      const scale = clamp(params.patternOpacity, 0, 1) / (255 * width);
      const ink = lines.reduce((sum, v) => sum - Math.expm1(repeats * Math.log1p(-Math.min(1, v * scale))), 0);
      return {mean:total / (width * width), hit:repeats * count / (width * width), ink:ink / width};
    }
    const source = projected(base.rgba,base.side), baked = projected(rgba,side);
    if (!(baked.ink > 0) || baked.hit < 2 || !(baked.mean > 0 && baked.mean < source.mean)) return;
    const longStroke = (baked.mean / source.mean) * (source.ink / baked.ink);
    if (!(longStroke > 0 && longStroke < 1)) return;
    // One hit is the initial impression. When a majority of the stamp
    // carries ink, weight the remaining overlapping impressions together.
    // A sparse roller or group needs the original single-click compromise.
    const dense = Math.min(source.hit, baked.hit) > repeats / 2 && !(b.scatterCount > 1);
    if (!dense && b.source !== 'procreate') return;
    const gain = Math.pow(longStroke, movement * (dense ? 1 - 1 / baked.hit : .5));
    if (!(gain >= 0.01 && gain < 1)) return;
    params.brushOpacity *= gain;
    if (Array.isArray(opts.ipvWarnings)) opts.ipvWarnings.push(
      b.source === 'abr' ? '独立笔尖按连续盖印估算图案浓度，单击可能偏浅。配套纹理包保留独立图案。' :
        '独立笔尖保留滚动颗粒，按单击与叠印的覆盖率估算整笔不透明度。连续笔画不再滚动，单击可能偏浅。');
  }

  // A lateral Procreate spray stamps a group at each step. IPV draws
  // one mask per step, with a 1% lower bound. On a straight accumulating
  // brush, encode the excess impressions after final area filtering. This
  // preserves transparent gaps without clipping the darker mask values.
  function procreateSpray(b, p, rgba, opts) {
    const raw = b._params, initial = b._rawNormalized;
    const count = b.scatterCount, jitter = b.countJitterPct;
    if (!initial || !b.scatterOn || !(p.jitterPosition > 0 && p.jitterPosition <= 5) ||
        !(raw?.plotJitter > 0 && raw.shapeCount > 0 && raw.shapeCount <= 1) ||
        raw.renderingMaxTransfer !== false || raw.renderingModulatedTransfer !== false ||
        raw.dynamicsPressureOpacityTransfer !== 0 || raw.plotJitterTilt || raw.shapeCountTilt ||
        raw.plotJitterRoll || raw.shapeCountRoll || raw.shapeCountJitter * 100 !== jitter ||
        !Number.isInteger(count) || count < 2 || count > 16 || !(jitter >= 0 && jitter <= 100) ||
        b._bruExtra || b._ipvRollingBase || b.wetEdgesOn || p.watercolor || b.smudgeOn ||
        b.dynamicsControlCount || b.dynamicsControlScatter || b.pressureOpacity || b.pressureFlow ||
        p.jitterOpacity || p.jitterThickness || p.jitterSpacing || p.speedOpacity ||
        p.brushOpacity !== 1 || p.patternOpacity !== 1 || !(p.spacing >= .01 && p.spacing <= 5) ||
        opts.fidelity === false || opts.forceRebuild || opts.spacingOverride > 0 || opts.scatter !== undefined ||
        (b.dualOn && (opts.noDualBake || opts.dualBake === false || opts.bakeDualBlendLegacy))) return;
    const controls = ['scatterOn','scatterBothAxes','scatterPct','scatterCount','countJitterPct',
      'spacingPct','opacity','flowPct','dualOn','dualBlendMode','angleJitterDeg','hasTexture','textureDepth'];
    if (controls.some(k => b[k] !== initial[k])) return;
    const mean = (count + Math.max(1, count * (1 - jitter / 100))) / 2;
    const step = p.spacing / mean;
    p.spacing = Math.max(.01, step);
    if (step < .01) {
      const copies = .01 / step;
      const coverage = Uint8Array.from({length:256}, (_, a) => Math.round(-255 * Math.expm1(copies * Math.log1p(-a / 255))));
      for (let i = 3; i < rgba.length; i += 4) rgba[i] = coverage[rgba[i]];
    }
    if (Array.isArray(opts.ipvWarnings)) opts.ipvWarnings.push(step < .01
      ? '散布数量折算后间距小于 1%，剩余印次合入笔尖透明度。单击仍只有一处落点。'
      : '散布数量按每组平均印次折算为较短的笔尖间距，单击仍只有一处落点。');
  }

  function adaptProcreateStamp(b, params, rgba, side, opts) {
    if (!b || b.source !== 'procreate' || !b.tip || params.doubleOutline) return;
    // The trial brush advances at most 30 px per 100% of spacing.
    // Match the nominal step, independent of lateral and angle jitter.
    if (b.spacingPct > 100 && params.thickness >= 1 && params.thickness <= 1000 &&
        params.thickness === b.sizePx && opts.scatter === undefined && opts.scatterScale === undefined &&
        !opts.noTextureBake && !params.watercolor && !b.wetEdgesOn) {
      const pc = isNode ? require('./procreate.js') : root.BC.procreate;
      const step = pc?.sparseLateralPitchPx(b, opts);
      if (step) {
        params.spacing = step / Math.min(30,params.thickness);
        if (params.thickness > 30) trialWarning(opts,
          '横向散布已按导出笔径换算点距。爱笔思画超过 30 px 后点距不再随笔径变化，缩小笔径时请同步调小间距。');
      }
    }
    procreateSpray(b, params, rgba, opts);
    const wet = b.wetEdgesOn && Number.isFinite(b.wetEdgesAmount) ? clamp(b.wetEdgesAmount, 0, 1) : 0;
    if (b.hasTexture && wet > 0 && !params.watercolor && !Number.isFinite(b.flowPct) && params.spacing <= 0.1 &&
        !params.jitterAngle && !params.initialAngle && wetStamp(rgba, side, wet)) {
      params.jitterPosition *= 1 - 0.84 * wet;
      params.patternOpacity *= 1 - 0.55 * wet;
      // The wet rim follows the stroke by default only when there is no
      // direction setting. Otherwise keep the user's mapped on/off edits.
      if (b.angleFollowStroke == null && b.bruRotationMode == null && b.dynamicsControlAngle == null)
        params.followRotation = true;
      if (!b.taperOn) {
        params.startOpacity = params.endOpacity = 1 - 0.93 * wet;
        params.startThickness = params.endThickness = 0.13 * wet;
        params.startTime = params.endTime = 1 + 2.45 * wet;
      }
      return;
    }
    // A dense dual stamp repeatedly fills the dry gaps on a pressureless screen.
    if (b.hasTexture && opts.dualBake !== false && !opts.noDualBake && b.dualOn && b.dualTip &&
        (b.dualTip.rgba || b.dualTip.data) &&
        params.pressureThickness > 0 && params.pressureOpacity > 0 && !Number.isFinite(b.flowPct) &&
        params.spacing <= 0.01 && params.jitterThickness > 0 && !params.watercolor) {
      // Keep more ink in the belly while the longer taper thins the ends.
      params.spacing = 0.026;
      params.patternOpacity *= 0.92;
      if (!b.taperOn) {
        params.startThickness = params.endThickness = 0.22;
        params.startOpacity = params.endOpacity = 0.08;
        params.startTime = params.endTime = 3.65;
      }
      return;
    }
    adaptDualDynamics(b, params, rgba, opts);
  }

  function mapBrushParams(brush, type, opts) {
    const b = brush || {};
    const o = opts || {};
    const native = b.source === 'ibispaint' && b._ipvMeta && b._ipvMeta.artType === type && b._ipvMeta.trial;
    // Any source can carry multiple direction aliases (angleFollowStroke,
    // bruRotationMode, dynamicsControlAngle). Respect an explicit turn-off
    // on any alias without blocking edits that turn direction on from off.
    const before = b._rawNormalized || b._rawState || (b.source === 'gopaint' ? b.gopaintPropBase : null);
    const beforeAngleFollow = before ? before.angleFollowStroke
      : (b._ipvMeta?.params ? Boolean(b._ipvMeta.params.followRotation) : undefined);
    const angleOff = (b.angleFollowStroke === false && beforeAngleFollow !== false) ||
      (b.bruRotationMode === 0 && (!before || before.bruRotationMode !== 0)) ||
      (b.dynamicsControlAngle === 0 && (!before || before.dynamicsControlAngle !== 0));
    const followRotation = !angleOff && Boolean(
      b.dynamicsControlAngle === 'direction' ||
      (b.dynamicsControlAngle === 6 && (b.source !== 'abr' ||
        (b._rawPreset && b.bruRotationMode === undefined))) ||
      b.angleFollowStroke ||
      b.bruRotationMode === 1
    );
    const sizePx = (typeof b.sizePx === 'number' && isFinite(b.sizePx) && b.sizePx > 0)
      ? b.sizePx : (type === 2 ? 21 : 27);
    // 显式 0% 表示连续描边，按爱笔思画 1% 连续下限写出；仅在间距缺失或无效时回退默认 22%。
    const spacingPct = (typeof b.spacingPct === 'number' && isFinite(b.spacingPct) && b.spacingPct >= 0)
      ? (b.spacingPct === 0 ? 1 : b.spacingPct) : 22;
    const flow = (typeof b.flowPct === 'number' && isFinite(b.flowPct) && b.flowPct >= 0)
      ? (b.flowPct > 1 ? b.flowPct / 100 : b.flowPct) : 1;
    const opacity = (typeof b.opacity === 'number' && isFinite(b.opacity) && b.opacity >= 0)
      ? b.opacity : 1;
    const startThickness = (b.taperOn && typeof b.taperSize === 'number' && isFinite(b.taperSize))
      ? b.taperSize : 0;
    const endThickness = (b.taperOn && typeof b.taperEndSize === 'number' && isFinite(b.taperEndSize))
      ? b.taperEndSize : startThickness;
    const taperOp = (b.taperOn && typeof b.taperOpacity === 'number' && isFinite(b.taperOpacity))
      ? clamp(1 - b.taperOpacity, 0, 1) : 1;
    const pSizeOn = o.pressure === false ? false
      : (b.pressureSize !== undefined ? Boolean(b.pressureSize) : Boolean(b.pressure));
    const minSizeR = (typeof b.minSizeRatio === 'number' && isFinite(b.minSizeRatio)) ? clamp(b.minSizeRatio, 0, 1) : 0;
    const pressureThickness = pSizeOn ? clamp(1 - minSizeR, 0, 1) : 0;
    const pOpOn = o.pressure === false ? false : Boolean(b.pressureOpacity);
    const minOpR = (typeof b.minOpacityRatio === 'number' && isFinite(b.minOpacityRatio)) ? clamp(b.minOpacityRatio, 0, 1) : 0;
    // A single dab with pressure-controlled flow has a relative floor (prVr.Mnm).
    // Approximate its gain on the available opacity axis only if that axis is
    // unused. A dual stamp generally mixes two rates, except when a continuous
    // hard mask leaves a single visible secondary impression at each interval.
    const flowOnly = type === 2 && b.source === 'abr' && (!b.dualOn || b.secondaryPitchApproximation) &&
      b.dynamicsControlOpacity === 0 &&
      !b.pressureOpacity && b.dynamicsControlFlow === 2 && b.pressureFlow !== false &&
      o.pressure !== false && !(o.pressure === undefined && o.pressureMode === 'off') &&
      Number.isFinite(b.abrMinFlowRatio) && b.abrMinFlowRatio >= 0 && b.abrMinFlowRatio <= 1;
    if (flowOnly && b.dualOn && Array.isArray(o.ipvWarnings))
      o.ipvWarnings.push('副笔合成后，流量压感近似写入不透明度压感，重叠笔触的浓度可能有差异。');
    // Procreate stores the Pencil Flow amplitude directly. Preserve static
    // flow and map its pressure range only to an unused IPV opacity sensor.
    const transfer = b._params?.dynamicsPressureOpacityTransfer;
    const pcFlowOnly = type === 2 && b.source === 'procreate' && !b.dualOn &&
      !b.pressureOpacity && b._params?.dynamicsPressureOpacity === 0 && b.pressureFlow !== false &&
      b.dynamicsControlFlow === undefined && b.dynamicsControlOpacity === undefined &&
      o.pressure !== false && !(o.pressure === undefined && o.pressureMode === 'off') &&
      Number.isFinite(transfer) && transfer > 0 && transfer <= 1;
    let pressureOpacity = flowOnly ? 1 - b.abrMinFlowRatio : pcFlowOnly ? transfer
      : pOpOn ? clamp(1 - minOpR, 0, 1) : 0;
    // Preserve the endpoints of a partial Pencil response. With one
    // pressure axis the product of two curves can only be approximated.
    const pencil = b._params?.dynamicsPressureOpacity;
    if (type === 2 && b.source === 'procreate' && !b.dualOn && !b._bruExtra && pOpOn &&
        o.fidelity !== false && !(o.pressure === undefined && o.pressureMode === 'off') &&
        b.minOpacityRatio === b._rawNormalized?.minOpacityRatio && b._rawNormalized?.pressureOpacity &&
        b.dynamicsControlFlow === undefined && b.dynamicsControlOpacity === undefined &&
        Number.isFinite(pencil) && pencil > 0 && pencil < 1 &&
        Number.isFinite(transfer) && transfer >= 0 && transfer <= 1) {
      const floor = 1 - pencil * (1 - minOpR);
      pressureOpacity = 1 - floor * (b.pressureFlow === false ? 1 : 1 - transfer);
    }
    const minThickness = (pSizeOn && minSizeR > 0 && minSizeR < 1)
      ? clamp(sizePx * minSizeR, 0.3, sizePx) : 0.3;
    const speedThickness = ir.signedSpeed(b, 'size');
    const speedOpacity = ir.signedSpeed(b, 'opacity');
    // A disabled slider may retain a nonzero amount. A separate mix value
    // (including zero) controls color mixing independently of pigment drag.
    const drag = b.smudgeOn !== false && Number.isFinite(b.smudgeAmount) ? clamp(b.smudgeAmount, 0, 1) : 0;
    const mix = Number.isFinite(b.dynamicsMix) ? clamp(b.dynamicsMix, 0, 1) : undefined;
    const hasMix = Boolean(b.smudgeOn || b.wetEdges || drag > 0 || mix > 0);
    const wcMix = hasMix ? (mix === undefined ? (drag || 0.5) : mix) : 0;
    const wcWet = hasMix
      ? (Number.isFinite(b.wetEdgesAmount) ? clamp(b.wetEdgesAmount, 0, 1)
        : (Number.isFinite(b.dynamicsWet) ? clamp(b.dynamicsWet, 0, 1) : (b.wetEdges ? 0.5 : 0)))
      : 0;
    const taperTime = function (aliasVal, stdVal) {
      if (!b.taperOn) return 1;
      // Preserve an explicit zero at either end. Missing values and CSP pixel
      // lengths have no normalized duration and use the native 100% default.
      let length = aliasVal;
      if (!Number.isFinite(length) || length < 0) {
        if (b.source === 'csp' || b.source === 'mtd' || !Number.isFinite(stdVal) || stdVal < 0) return 1;
        length = b.source === 'bru' ? clamp(stdVal / 8, 0, 1) : stdVal;
      }
      return length === 0 ? 0 : clamp(length * 4, 0.1, 10);
    };
    const blendModeCode = ir && ir.CANVAS_BLEND
      ? ir.CANVAS_BLEND.toIbis(ir.CANVAS_BLEND.fromBrush(b))
      : (ir && ir.IBIS_BLEND ? ir.IBIS_BLEND.toCode(b.blendMode || b.canvasBlendMode) : 0);
    const doubleOutline = Boolean(b.hollowPct > 0 || b.ibisDoubleOutline);
    const outlineArea = b.hollowPct > 0 ? clamp(b.hollowPct / 100, 0.05, 2)
      : (typeof b.ibisOutlineArea === 'number' && isFinite(b.ibisOutlineArea) ? b.ibisOutlineArea : 0.5);
    const outlineAngle = typeof b.ibisOutlineAngle === 'number' && isFinite(b.ibisOutlineAngle) ? b.ibisOutlineAngle : 0;
    const params = {
      doubleOutline: doubleOutline,
      outlineArea: outlineArea,
      outlineAngle: outlineAngle,
      watercolor: !doubleOutline && hasMix,
      thickness: sizePx,
      startThickness: startThickness,
      endThickness: endThickness,
      startOpacity: taperOp,
      endOpacity: taperOp,
      initialAngle: typeof b.angle === 'number' && isFinite(b.angle) ? b.angle : 0,
      spacing: spacingPct / 100,
      patternOpacity: flow,
      followRotation: followRotation,
      opacitySaturation: b.ibisOpacitySaturation !== false,
      decreaseOpacity: Boolean(b.ibisDecreaseOpacity),
      buildUp: Boolean(b.buildUp),
      blendModeCode: blendModeCode,
      pressureThickness: pressureThickness,
      pressureOpacity: pressureOpacity,
      // ibisPaint X 14.1.8 measured ±18°/±45°/±90°/±180° at 10%/25%/50%/100%
      // (jitterAngle = 1.0 spans ±180°, one full turn).
      // Convert any source's angle jitter to one-sided degrees, then divide by 180°.
      jitterAngle: ir && ir.rotationHalfRange
        ? clamp(ir.rotationHalfRange(b) / 180, 0, 1)
        : (Number.isFinite(b.angleJitterDeg)
          ? clamp(b.angleJitterDeg / (b.source === 'abr' ? 50 : b.source === 'sai2' ? 360 : 180), 0, 1) : 0),
      jitterOpacity: (typeof b.opacityJitterPct === 'number' && isFinite(b.opacityJitterPct))
        ? clamp(b.opacityJitterPct / 100, 0, 1)
        : (b.source !== 'ibispaint' && o.fidelity !== false && typeof b.flowJitterPct === 'number' && isFinite(b.flowJitterPct) && b.flowJitterPct > 0
            ? clamp(b.flowJitterPct / 100, 0, 1) : 0),
      jitterThickness: (typeof b.sizeJitterPct === 'number' && isFinite(b.sizeJitterPct)) ? (b.sizeJitterPct / 100) : 0,
      brushOpacity: opacity,
      jitterPosition: b.scatterOn && typeof b.scatterPct === 'number' && isFinite(b.scatterPct) ? (b.scatterPct / 100) : 0,
      jitterSpacing: (typeof b.spacingJitterPct === 'number' && isFinite(b.spacingJitterPct)) ? (b.spacingJitterPct / 100) : 0,
      watercolorMix: wcMix,
      watercolorWet: wcWet,
      watercolorDrag: drag,
      speedThickness: speedThickness,
      speedOpacity: speedOpacity,
      minThickness: minThickness,
      startTime: taperTime(b.taperStartLen, b.taperStartLength),
      endTime: taperTime(b.taperEndLen, b.taperEndLength),
      textureKey: o.textureKey || null,
      hasCompanionTexture: Boolean(b.hasTexture && b.textureImg),
      textureOpacity: Number.isFinite(o.textureOpacity) ? o.textureOpacity
        : (Number.isFinite(b.textureDepth) ? b.textureDepth : 0.6),
      textureLowerLimit: (b.hasTexture && !o.noTextureBake && Number.isFinite(b.grainDepthMinimum))
        ? clamp(b.grainDepthMinimum, 0, 1) : undefined
    };
    if (native) restoreTrialParams(params, native, b, o);
    return params;
  }

  // A native trial pen has signed pressure, separate opacity endpoints and
  // independent thickness limits. Reuse them only while their controls match.
  function restoreTrialParams(params, native, brush, opts) {
    const sizeUnchanged = params.thickness === native.thickness;
    if (sizeUnchanged) params.maxThickness = native.maxThickness;
    function samePressure(enabled, ratio, original) {
      return opts.pressure !== false && Number.isFinite(original) &&
        Boolean(enabled) === (Math.abs(original) > 1e-4) && ratio === clamp(1 - Math.abs(original), 0, 1);
    }
    if (samePressure(brush.pressureSize, brush.minSizeRatio, native.pressureThickness)) {
      params.pressureThickness = native.pressureThickness;
      if (sizeUnchanged && Number.isFinite(native.minThickness)) params.minThickness = native.minThickness;
    }
    if (samePressure(brush.pressureOpacity, brush.minOpacityRatio, native.pressureOpacity)) {
      params.pressureOpacity = native.pressureOpacity;
    }
    if (brush.taperOn === native.taperOn) {
      if (brush.taperOpacity === clamp(1 - native.startOpacity, 0, 1)) {
        if (Number.isFinite(native.startOpacity)) params.startOpacity = native.startOpacity;
        if (Number.isFinite(native.endOpacity)) params.endOpacity = native.endOpacity;
      }
      if (brush.taperStartLen === native.startTime / 4) params.startTime = native.startTime;
      if (brush.taperEndLen === native.endTime / 4) params.endTime = native.endTime;
    }
    if (native.followRotation && (brush.angleFollowStroke === false || brush.bruRotationMode === 0 ||
        brush.dynamicsControlAngle === 0)) params.followRotation = false;
    // Preserve the selected texture reference without inventing a companion artwork.
    if (!opts.noTextureBake && !opts.textureKey && !params.hasCompanionTexture) {
      params.textureKey = native.textureKey;
      params.nativeTextureOpacity = Number.isFinite(opts.textureOpacity) ? opts.textureOpacity : native.textureOpacity;
      params.textureLowerLimit = native.textureLowerLimit;
    }
  }

  // Only the grayscale mask is reusable. Keep the last four within this pack,
  // compare every alpha byte and always create fresh document IDs and parameters.
  function patternPng(rgba, side, cache) {
    if (cache) {
      for (const item of cache) {
        if (item.rgba.length !== rgba.length) continue;
        let i = 3;
        while (i < rgba.length && rgba[i] === item.rgba[i]) i += 4;
        if (i >= rgba.length) return item.bytes;
      }
    }
    const bytes = png.encodeBlackMask(side, side, rgba);
    if (cache) {
      if (cache.length === 4) cache.shift();
      cache.push({rgba, bytes});
    }
    return bytes;
  }

  // An IPV trial pen caps jitterAngle at 1.0 (±180°, equivalent to PS 50%).
  // A PS >50% sample imported through Procreate saturates at 1.0 in IPV.
  // Bind the verified original PS percentage to the trial controls and mask.
  const rotationKey = 'BrushConv PS rotation';
  const originalPct = Symbol('original PS angle jitter');
  function projectedRotation(b, opts) {
    if (b.source !== 'procreate' || !(b.angleJitterDeg > 0) || !b._params?.brushConvAbrScatter) return b;
    const pc = isNode ? require('./procreate.js') : root.BC.procreate;
    const pct = pc.restoredAbrRotation(pc.restoreAbrScatter(b, b, opts));
    return pct === undefined ? b : {...b, [originalPct]:pct};
  }

  function rotationNote(pct, pen, rgba) {
    if (!(pct > 0 && pct <= 100) || !Number.isFinite(pen.initialAngle) ||
        !Number.isFinite(pen.jitterAngle) || Math.abs(pen.jitterAngle - Math.min(1, pct / 50)) > .00001) return;
    const digest = util.md5(concatBytes([f64be(pct), f32be(pen.initialAngle),
      f32be(pen.jitterAngle), byteOf(pen.followRotation ? 1 : 0), rgba]));
    return '1:' + pct + ':' + digest;
  }

  // Accept one short uncompressed note. Never inflate other PNG text
  // when opening arbitrary artwork or use a stale operation as evidence.
  function readPatternNote(data, key) {
    const prefix = key + '\0';
    let note;
    for (let i = 8; i + 12 <= data.length;) {
      const n = util.u32(data, i), end = i + 8 + n, type = util.ascii(data, i + 4, 4);
      if (end + 4 > data.length) return;
      if (type === 'IEND') return note;
      if ((type === 'tEXt' || type === 'iTXt' || type === 'zTXt') && n >= prefix.length &&
          util.ascii(data, i + 8, prefix.length) === prefix) {
        if (note !== undefined || type !== 'tEXt' || n > 96 ||
            util.crc32(data, i + 4, end) !== util.u32(data, end)) return;
        note = util.ascii(data, i + 8 + prefix.length, n - prefix.length);
      }
      i = end + 4;
    }
  }

  // A PS sample becomes a square IPV pattern. The native spacing
  // slider applies to min(diameter, 30). Only carry the measurement
  // convention, never accept an arbitrary spacing value from a note.
  const pitchKey = 'BrushConv PS sample pitch';
  const calibratedPitch = Symbol('calibrated PS spacing');
  function withSamplePitch(b, spacingPct) {
    return {...b, spacingPct, [calibratedPitch]:true};
  }
  // Retain the unclipped interval for any requested smaller copy. The
  // trial brush stores a single slider value, not a diameter response.
  function calibratedSamplePitch(b, interval, warnings = []) {
    const diameter = Math.min(1000,Math.max(1,b.sizePx));
    const pitch = interval * diameter / Math.min(30,diameter);
    if (Math.fround(pitch / 100) > 5) {
      const note = '当前导出可写的最大间距为 500%，超过上限的采样笔刷落点会比 Photoshop 更密。';
      if (!warnings.includes(note)) warnings.push(note);
    }
    if (diameter > 30) {
      const caution = '采样笔尖按导出笔径校准了点距。爱笔思画超过 30 px 后点距不再随笔径变化，大幅缩小笔径时请同步调小间距。';
      if (!warnings.includes(caution)) warnings.push(caution);
    }
    return {...b, spacingPct:Math.min(500,Math.max(1,pitch)), [calibratedPitch]:interval};
  }
  function pitchNote(size, step, rgba) {
    return '1:' + util.md5(concatBytes([f32be(size), f32be(step), rgba]));
  }
  function restoredSamplePitch(b, opts) {
    const meta = b._ipvMeta, pen = meta?.trial;
    // ibisPaint X 14.1.8 uses at most 30 px of the diameter for spacing.
    // This is a property of the trial pen itself, including native patterns
    // without a BrushConv note. Preserve explicit edits and texture artwork.
    if (b.source !== 'ibispaint' || meta?.artType !== 2 || !pen || !b.tip?.rgba ||
        opts?.referenceFrame === 'legacy' || opts?.fidelity === false || opts?.forceRebuild ||
        opts?.spacingOverride > 0 || b.dualOn || b.dualSubBrush || b.hasTexture || b.roundness !== 100 ||
        !(pen.thickness >= 1 && pen.thickness <= 1000 && pen.spacing >= Math.fround(.01) && pen.spacing <= 5) ||
        b.sizePx !== pen.thickness || b.spacingPct !== Math.max(1, pen.spacing * 100) ||
        meta.width !== meta.height || b.tip.w !== meta.width || b.tip.h !== meta.height) return;
    // A tagged Adobe return also requires the verified static mask.
    if (meta.pitch && (pen.thickness <= 30 || meta.width > 512 || b.scatterOn || b.angleJitterDeg || b.angle ||
        b.pressureSize || b.angleFollowStroke || meta.pitch !== pitchNote(b.sizePx, pen.spacing, b.tip.rgba))) return;
    return b.sizePx > 30 ? b.spacingPct * 30 / b.sizePx : b.spacingPct;
  }

  function restoredAbrRotation(b, opts) {
    const meta = b._ipvMeta, p = meta?.trial, note = meta?.rotation;
    if (!p || typeof note !== 'string' || meta.artType !== 2 || !b.tip?.rgba ||
        opts?.referenceFrame === 'legacy' || opts?.fidelity === false || opts?.forceRebuild ||
        meta.width > 512 || meta.width !== meta.height || b.tip.w !== meta.width || b.tip.h !== meta.height ||
        b.angle !== p.initialAngle || b.angleJitterDeg !== p.jitterAngle * 180 ||
        b.angleFollowStroke !== p.followRotation || b.dynamicsControlAngle !== (p.followRotation ? 6 : undefined) ||
        b.bruRotationMode !== (p.followRotation ? 1 : undefined)) return;
    const pct = Number(note.split(':')[1]);
    if (rotationNote(pct, p, b.tip.rgba) === note) return pct;
  }

  function serializePatternIpv(kind, pngBytes, side, title, params) {
    const type = kind === 'texture' ? 4 : 2;
    const docId = makeDocId();
    const safeName = sanitizeTitle(title);
    let now = (Date.now() - 1000) / 1000;
    const tick = function () { now += 0.01; return f64be(now); };
    const list = [0, -1];
    const unset = i32be(-2147483648);
    const empty = zeros(0);

    function initOp(op, before, after, selected, layer, imgBytes) {
      return packRecord(0x03000600, [
        tick(), u32be(op),
        groupBytes(before, function (id) { return packRecord(0x03000603, [i32be(id)]); }),
        groupBytes(after, function (id) { return packRecord(0x03000603, [i32be(id)]); }),
        u32be(1), u32be(selected), u32be(1), makeLayerProps(layer),
        new Uint8Array([255, 255, 255, 0]),
        u32be(imgBytes.length), imgBytes,
        u32be(6), f32be(1), i32be(0), i32be(0), i32be(0),
        groupBytes(before, makeLayerProps),
        groupBytes(after, makeLayerProps),
        unset, unset, i32be(0), unset, i32be(0), i32be(0)
      ]);
    }

    function snapRec(layer, flags, blob) {
      return packRecord(0x01000500, [
        tick(), i32be(layer), u32be(flags),
        u16be(flags ? 1024 : 0), u32be(blob.length), blob
      ]);
    }

    const created = tick();
    const operations = [
      packRecord(0x01000100, [created, u32be(side), u32be(side), strBytes(docId), byteOf(type)]),
      packRecord(0x01000200, [
        u32be(0x1058a), tick(), strBytes('BrushConv'), strBytes('BrushConv IPV'), strBytes('Desktop'),
        u32be(0), u32be(0), u32be(1), u32be(1), f32be(0.05), f32be(0.05), u32be(2), u32be(1)
      ]),
      initOp(7, [], [0], 0, 0, pngBytes),
      initOp(6, list, list, 1, -1, empty),
      packRecord(0x03000400, [tick(), byteOf(1), u32be(1), groupBytes(list, makeLayerProps)])
    ];

    const edited = tick();
    const saved = tick();
    const settings = [[1, 0, 0], [3, 2, 0], [8, 2, 2.77], [3, 0, 1]];
    const meta = packRecord(0x01000600, [
      u32be(0x58a), strBytes(docId), strBytes(safeName),
      zeros(16), created, saved, edited, zeros(10),
      words(side, side, 0, 0, 1),
      groupBytes([0, -1], makeLayerProps),
      words(0, 1, 0, 0, 3, 2, 0, 255), f32be(1), i32be(-1), words(65535, 0),
      u16be(2), strBytes(safeName), zeros(8), words(0x2234c, 0x2234c),
      groupBytes(settings, function (s, idx) {
        return packRecord(0x01000601, [u16be(idx), words(s[0], s[1]), f32be(s[2])]);
      }),
      u32be(65535), f32be(1), words(0xf06464, 0, 1),
      packRecord(0x30000900, [u32be(1), byteOf(255), zeros(16)]),
      u16be(0), byteOf(255), byteOf(255), byteOf(255), byteOf(0), byteOf(0),
      makeGuides(),
      zeros(12), words(0x58a, side, side), i32be(-1), zeros(8), byteOf(1), i32be(-1),
      words(0, 0x24, 0), byteOf(type), zeros(16), strBytes(makeUuid()), u32be(1),
      buildTrialPen(type, params),
      zeros(22)
    ]);

    return concatBytes([
      ...operations,
      packRecord(0x01000300, [edited, f64be(0.05)]),
      snapRec(0, 1, squareLayerRpng(pngBytes, side)),
      snapRec(-1, 1, empty),
      snapRec(-1, 0, params.previewNote ? png.injectText(pngBytes, params.previewNote) : pngBytes),
      meta
    ]);
  }

  function sprayLossWarning(b) {
    if (b?.source !== 'csp' || b.enabled === false || !b.scatterOn || !(b.scatterCount > 1)) return;
    return '爱笔思画试画笔无法分别保留 CSP 喷幅、粒径和每组粒子数。导入后请核对单粒大小和笔迹疏密。';
  }

  function trialWarning(opts, text) {
    const warnings = opts.ipvWarnings;
    if (Array.isArray(warnings) && !warnings.includes(text)) warnings.push(text);
  }

  function writeIpv(brush, opts, cache) {
    // Direct callers can disable pressure by mode without a boolean alias.
    // Normalize before native signed sensors are restored. Explicit booleans win.
    const o = opts?.pressureMode === 'off' && opts.pressure === undefined
      ? Object.assign({}, opts, { pressure:false }) : (opts || {});
    const kind = o.kind || (brush && !brush.tip && brush.textureImg ? 'texture' : 'tip');
    const maxSide = clamp(o.maxSize || 512, 64, 512);
    let side = 256;
    let rgba;
    if (kind === 'texture') {
      if (!brush || !brush.textureImg) throw new Error('缺少可导出的纹理图像');
      const norm = normalizeSquareAlpha(brush.textureImg, maxSide, Boolean(brush.textureInverted));
      side = norm.side;
      rgba = norm.rgba;
    } else if (brush && brush.tip && (brush.tip.rgba || brush.tip.data)) {
      // Reserve room for the lateral spread in the trial artwork.
      const norm = normalizeSquareAlpha(brush.tip, maxSide, false, brush._ipvWideSpray);
      side = norm.side;
      rgba = norm.rgba;
    } else {
      side = maxSide < 256 ? maxSide : 256;
      rgba = buildRoundTipRgba(side, brush ? brush.hardness : 0.85);
    }
    const title = o.title || (brush && brush.name) || (kind === 'texture' ? 'Texture' : 'Brush');
    const type = kind === 'texture' ? 4 : 2;
    const params = mapBrushParams(brush, type, o);
    if (type === 2) {
      const sprayLoss = sprayLossWarning(brush);
      if (sprayLoss) trialWarning(o, sprayLoss);
      balanceRollingStamp(brush, params, rgba, side, o);
      adaptProcreateStamp(brush, params, rgba, side, o);
      if (Math.fround(params.spacing) > 5)
        trialWarning(o, '试画笔间距已限制为 500%，落点可能比原笔刷更密。');
      if (Math.fround(params.jitterPosition) > 5)
        trialWarning(o, '试画笔位置散布已限制为 500%，笔迹可能更集中。');
      if (brush?.[originalPct]) {
        const initialAngle = ((params.initialAngle % 360) + 360) % 360;
        const note = rotationNote(brush[originalPct], {...params,initialAngle}, rgba);
        if (note) params.previewNote = {[rotationKey]:note};
      } else if (brush?.[calibratedPitch] && params.thickness > 30) {
        params.previewNote = {[pitchKey]:pitchNote(Math.min(1000,params.thickness), params.spacing, rgba)};
      }
    }
    return serializePatternIpv(kind, patternPng(rgba, side, cache), side, title, params);
  }

  function writeIpvPack(brushes, opts, prepare, warnings = []) {
    const list = Array.isArray(brushes) ? brushes : (brushes ? [brushes] : []);
    if (!list.length) throw new Error('没有可导出的笔刷');
    const o = opts || {};
    const files = [];
    const namer = util.createOutputFileNamer ? util.createOutputFileNamer() : null;
    const used = new Set();
    function uniqueName(base, ext) {
      if (typeof namer === 'function') return namer(base, ext);
      let safe = String(base || 'brush').replace(/[\\/:*?"<>|]+/g, '_').trim() || 'brush';
      let name = safe + ext;
      let n = 2;
      while (used.has(name.toLowerCase())) { name = safe + '_' + (n++) + ext; }
      used.add(name.toLowerCase());
      return name;
    }

    const requested = o.ibisSmallSizePx;
    const valid = Number.isFinite(requested) && requested >= 1 && requested <= 1000;
    const blank = typeof requested === 'string' && !requested.trim();
    if (!valid && requested != null && requested !== 0 && requested !== false && !blank)
      warnings.push('小笔径版仅支持 1 至 1000 px，本次仅按主笔设置导出。');
    const size = valid ? Math.fround(requested) : 0;
    // Reserve the original names. Put the size first so a long UTF-8 title
    // cannot hide it when ibisPaint limits the title to 60 bytes.
    const titles = new Set(), next = new Map();
    const key = s => sanitizeTitle(s).normalize('NFC').toLowerCase();
    if (size) for (const b of list) titles.add(key(b.name));
    function smallTitle(base) {
      const stem = key(base);
      for (let i = next.get(stem) || 1; ; i++) {
        const suffix = i > 1 ? ' (' + i + ')' : '';
        const title = sanitizeTitle(requested + 'px' + suffix + ' · ' + base);
        const id = key(title);
        if (titles.has(id)) continue;
        titles.add(id);
        next.set(stem, i + 1);
        return title;
      }
    }
    let textureCount = 0, smallCount = 0;
    const cache = list.length > 1 || size ? [] : null;
    for (let i = 0; i < list.length; i++) {
      const b = prepare ? prepare(list[i]) : list[i];
      const base = b && b.name ? b.name : ('brush_' + (i + 1));
      const textureOnly = b && !b.tip && b.hasTexture && b.textureImg;
      if (!textureOnly) {
        const tipIpv = writeIpv(b, Object.assign({}, o, { kind: 'tip', title: base, ipvWarnings:warnings }), cache);
        files.push({ name: uniqueName(base, '.ipv'), data: tipIpv });
        const interval = size && b[calibratedPitch];
        const diameter = Math.fround(Math.min(1000,b.sizePx));
        if (Number.isFinite(interval) && interval > 0 && diameter > 30 && size < diameter) {
          const title = smallTitle(base);
          const smaller = calibratedSamplePitch({...b,sizePx:size}, interval, warnings);
          const data = writeIpv(smaller, {...o,kind:'tip',title}, cache);
          files.push({name:uniqueName(util.fileBase(title), '.ipv'),data});
          smallCount++;
        }
      }
      if (b && b.hasTexture && b.textureImg) {
        const texTitle = textureOnly ? base : base + '_纹理';
        const texIpv = writeIpv(b, Object.assign({}, o, { kind: 'texture', title: texTitle }), cache);
        files.push({ name: uniqueName(texTitle, '.ipv'), data: texIpv });
        textureCount++;
      }
    }

    if (size && smallCount < list.length) {
      const reason = o.spacingOverride > 0 ? '已手动指定间距' :
        o.referenceFrame === 'legacy' || o.fidelity === false ? '当前使用旧版或关闭了保真' :
        '仅支持未改间距、无纹理和动态的 Photoshop 固定采样单笔，主版笔径须大于 30 px 和所选小笔径';
      warnings.push((list.length - smallCount) + ' 支未附带小笔径版。' + reason + '。');
    }
    if (files.length === 1 && !o.forceZip) {
      return { bytes: files[0].data, ext: '.ipv', isZip: false, count: 1, textureCount: textureCount, files: files };
    }

    const guide = [
      '爱笔思画 (ibisPaint) .ipv 笔刷图案导入说明',
      '',
      '1. 在电脑或手机上将 .ipv 文件用「爱笔思画 (ibisPaint)」打开（Windows 可多选 .ipv 右键「打开方式 -> 爱笔思画」批量导入到我的图库）。',
      '2. 在「我的图库」中打开导入的笔刷图案作品 -> 点击「测试绘图」可试画 -> 返回「我的图库」。',
      '3. 返回图库时，爱笔思画会将该原创图案上传注册并弹出提示：',
      '   「笔刷图案已上传，可供使用。您是否要将用于测试绘图的笔刷注册为自定义笔刷？」',
      '   点击「确定」即可将带有原笔尖和已映射参数的笔刷保存为自定义笔刷。',
      '4. 如导出包内包含 *_纹理.ipv，请先打开纹理作品并返回图库完成注册，再在笔刷设置「类型 -> 纹理图案」中选用（已按原笔刷预填纹理不透明度，选上即可生效，按需微调即可）。',
      '5. 已映射基础压感、速度、起收笔、抖动、水彩混色、轮廓及部分混合模式。部分 Procreate 双笔会用合成笔尖的抖动近似副笔散布，用起收笔渐变模拟触控压力。无法保留完整压感曲线和独立副笔轨迹。',
      '6. Photoshop 单笔仅开启流量压感时，可用试画笔的不透明度压感近似。轻重笔和连续叠色的效果可能不同。'
    ];
    if (smallCount) guide.push('7. 文件名前带笔径的小笔径版已单独校准点距。请按用笔尺寸选择版本，超过 30 px 后，应用内改笔径不会同步换算间距。');
    files.push({ name: '爱笔思画导入说明.txt', data: util.utf8Encode(guide.join('\r\n')) });
    return {
      bytes: zip.write(files),
      ext: '.zip',
      isZip: true,
      count: list.length + smallCount,
      textureCount: textureCount,
      files: files
    };
  }

  // The saved artwork, not the trial pen or invisible RGB, defines
  // the tip. Recheck current pixels so edits can restore visible ink.
  function transparentArtwork(img) {
    if (!img?.rgba || !img.rgba.length || img.rgba.length !== img.w * img.h * 4) return false;
    for (let i = 3; i < img.rgba.length; i += 4) if (img.rgba[i] !== 0) return false;
    return true;
  }

  function substituteTipWarning(brush, target) {
    if (brush?.source !== 'ibispaint' || brush._ipvMeta?.artType !== 2 || brush.enabled === false ||
        (target !== 'myb' && target !== 'sai2') || !transparentArtwork(brush.tip)) return;
    const replacement = target === 'myb' ? 'MyPaint 使用参数化笔尖' : 'SAI2 可能使用合成笔尖';
    return (brush.name || '未命名') + '：原 IPV 笔尖全透明。' + replacement +
      '，导出的笔刷仍可能出墨。请先在爱笔思画中补画笔尖图案再导出。';
  }

  function parseIpv(bytes, fileName) {
    const recs = parseRecords(bytes);
    if (!recs || !recs.length || recs[0].id !== 0x01000100) {
      throw new Error('不是有效的爱笔思画 .ipv 文件');
    }
    const warnings = [];
    const head = recs[0].data;
    const hdv = new DataView(head.buffer, head.byteOffset, head.byteLength);
    const width = head.length >= 16 ? hdv.getUint32(8, false) : 256;
    const height = head.length >= 16 ? hdv.getUint32(12, false) : 256;
    const idLen = head.length >= 18 ? hdv.getUint16(16, false) : 0;
    const artType = head.length > 18 + idLen ? head[18 + idLen] : 0;
    if (artType !== 2 && artType !== 4) throw new Error('请选择爱笔思画单色笔尖或纹理图案作品，普通画布不能直接作为笔刷导入');

    let title = (fileName || 'ibisPaint').replace(/\.[^.]+$/, '');
    let penParams = null;

    // Locate metadata record 0x01000600
    for (let i = recs.length - 1; i >= 0; i--) {
      if (recs[i].id !== 0x01000600) continue;
      const m = recs[i].data;
      const mdv = new DataView(m.buffer, m.byteOffset, m.byteLength);
      if (m.length >= 10) {
        const docIdLen = mdv.getUint16(4, false);
        const nameOff = 6 + docIdLen;
        if (nameOff + 2 <= m.length) {
          const nameLen = mdv.getUint16(nameOff, false);
          if (nameLen > 0 && nameOff + 2 + nameLen <= m.length) {
            const parsedTitle = util.utf8Decode(m.subarray(nameOff + 2, nameOff + 2 + nameLen)).trim();
            if (parsedTitle) title = parsedTitle;
          }
        }
      }
      // Locate trial brush 0x01000605 -> outer 0x01000202
      const penMagic = new Uint8Array([0x01, 0x00, 0x06, 0x05]);
      const brushMagic = new Uint8Array([0x01, 0x00, 0x02, 0x02]);
      const penPos = indexOfSub(m, penMagic, 0);
      if (penPos >= 0) {
        const bPos = indexOfSub(m, brushMagic, penPos + 8);
        if (bPos >= 0 && bPos + 8 + 724 <= m.length) {
          const bSize = mdv.getUint32(bPos + 4, false);
          if (bSize >= 724 && bPos + 8 + bSize <= m.length) {
            const p = bPos + 8;
            const flags = mdv.getUint32(p + 48, false);
            const modeLow = mdv.getUint32(p, false) & 0xffff;
            penParams = {
              watercolor: modeLow === 1,
              doubleOutline: modeLow === 2,
              thickness: mdv.getFloat32(p + 12, false),
              maxThickness: mdv.getFloat32(p + 16, false),
              startThickness: mdv.getFloat32(p + 20, false),
              endThickness: mdv.getFloat32(p + 24, false),
              startOpacity: mdv.getFloat32(p + 28, false),
              endOpacity: mdv.getFloat32(p + 32, false),
              initialAngle: mdv.getFloat32(p + 36, false),
              spacing: mdv.getFloat32(p + 40, false),
              patternOpacity: mdv.getFloat32(p + 44, false),
              followRotation: Boolean(flags & 0x02),
              opacitySaturation: Boolean(flags & 0x04),
              buildUp: Boolean(flags & 0x8000),
              pressureThickness: mdv.getFloat32(p + 52, false),
              pressureOpacity: mdv.getFloat32(p + 56, false),
              jitterAngle: mdv.getFloat32(p + 60, false),
              jitterOpacity: mdv.getFloat32(p + 64, false),
              jitterThickness: mdv.getFloat32(p + 68, false),
              brushOpacity: mdv.getFloat32(p + 456, false),
              jitterPosition: mdv.getFloat32(p + 460, false),
              jitterSpacing: mdv.getFloat32(p + 464, false),
              watercolorMix: mdv.getFloat32(p + 480, false),
              watercolorWet: mdv.getFloat32(p + 484, false),
              watercolorDrag: mdv.getFloat32(p + 488, false),
              speedThickness: mdv.getFloat32(p + 492, false),
              speedOpacity: mdv.getFloat32(p + 496, false),
              textureOpacity: mdv.getFloat32(p + 516, false),
              minThickness: mdv.getFloat32(p + 524, false),
              textureKey: mdv.getUint32(p + 548, false) === 16
                ? Array.from(m.subarray(p + 552, p + 568), v => v.toString(16).padStart(2, '0')).join('') : null,
              blendModeCode: mdv.getUint32(p + 568, false),
              outlineArea: mdv.getFloat32(p + 576, false),
              outlineAngle: mdv.getFloat32(p + 632, false),
              textureLowerLimit: mdv.getFloat32(p + 648, false),
              decreaseOpacity: Boolean(mdv.getUint32(p + 652, false) & 1),
              startTime: mdv.getFloat32(p + 716, false),
              endTime: mdv.getFloat32(p + 720, false)
            };
          }
        }
      }
      break;
    }

    // Extract preview/canvas PNG from 0x01000500 (layer=-1, flags=0) or fallback to 0x03000600 PNG
    let img = null, rotation, pitch;
    for (let i = recs.length - 1; i >= 0; i--) {
      if (recs[i].id !== 0x01000500 || recs[i].data.length < 26) continue;
      const d = recs[i].data;
      const ddv = new DataView(d.buffer, d.byteOffset, d.byteLength);
      const layer = ddv.getInt32(8, false);
      const flags = ddv.getUint32(12, false);
      const blobLen = ddv.getUint32(18, false);
      if (layer === -1 && flags === 0 && blobLen > 16 && 22 + blobLen <= d.length) {
        const blob = d.subarray(22, 22 + blobLen);
        if (png.isPng(blob)) {
          try {
            const dec = png.decode(blob);
            img = { w: dec.width, h: dec.height, rgba: dec.rgba };
            if (artType === 2 && penParams?.jitterAngle > 0) rotation = readPatternNote(blob, rotationKey);
            else if (artType === 2 && penParams?.thickness > 30) pitch = readPatternNote(blob, pitchKey);
            break;
          } catch (e) { /* try fallback */ }
        }
      }
    }
    if (!img) {
      for (let i = recs.length - 1; i >= 0; i--) {
        if (recs[i].id !== 0x03000600) continue;
        const pos = indexOfSub(recs[i].data, PNG_MAGIC, 0);
        if (pos >= 4) {
          const d = recs[i].data;
          const sz = new DataView(d.buffer, d.byteOffset, d.byteLength).getUint32(pos - 4, false);
          if (sz > 16 && pos + sz <= d.length) {
            try {
              const dec = png.decode(d.subarray(pos, pos + sz));
              img = { w: dec.width, h: dec.height, rgba: dec.rgba };
              break;
            } catch (e) { /* continue */ }
          }
        }
      }
    }

    if (!img) throw new Error('无法读取 .ipv 图案画布，图像缺失或损坏');

    const p = penParams || {};
    const isTexture = artType === 4;
    if (!isTexture && transparentArtwork(img))
      warnings.push(title + ' 的笔尖图案全透明。转换后可能无墨或变成默认笔尖，请在爱笔思画中绘制可见图案后重新导出。');
    let grainRgba = null;
    if (isTexture && img && img.rgba) {
      const n = img.w * img.h;
      const g = new Uint8Array(n * 4);
      for (let i = 0; i < n; i++) {
        const v = 255 - img.rgba[i * 4 + 3];
        g[i * 4] = v;
        g[i * 4 + 1] = v;
        g[i * 4 + 2] = v;
        g[i * 4 + 3] = 255;
      }
      grainRgba = { w: img.w, h: img.h, rgba: g };
    }
    const sizePx = clamp(isFinite(p.thickness) && p.thickness > 0 ? p.thickness : 25, 1, 4000);
    const pSizeVal = isFinite(p.pressureThickness) ? p.pressureThickness : 0;
    const pOpVal = isFinite(p.pressureOpacity) ? p.pressureOpacity : 0;
    const hasPressureSize = Math.abs(pSizeVal) > 1e-4;
    const hasPressureOp = Math.abs(pOpVal) > 1e-4;
    const hasTaper = Boolean(
      (isFinite(p.startThickness) && p.startThickness > 0) ||
      (isFinite(p.endThickness) && p.endThickness > 0) ||
      (isFinite(p.startOpacity) && p.startOpacity < 0.999) ||
      (isFinite(p.endOpacity) && p.endOpacity < 0.999)
    );
    const brush = {
      name: title,
      tip: isTexture ? null : img,
      sizePx: sizePx,
      spacingPct: clamp(isFinite(p.spacing) && p.spacing > 0 ? p.spacing * 100 : 22, 1, 1000),
      opacity: clamp(isFinite(p.brushOpacity) && p.brushOpacity >= 0 ? p.brushOpacity : 1, 0, 1),
      flowPct: clamp(isFinite(p.patternOpacity) && p.patternOpacity >= 0 ? p.patternOpacity : 1, 0, 1),
      hardness: 1,
      angle: isFinite(p.initialAngle) ? p.initialAngle : 0,
      angleJitterDeg: isFinite(p.jitterAngle) ? clamp(p.jitterAngle * 180, 0, 180) : 0,
      opacityJitterPct: isFinite(p.jitterOpacity) ? clamp(p.jitterOpacity * 100, 0, 100) : 0,
      sizeJitterPct: isFinite(p.jitterThickness) ? clamp(p.jitterThickness * 100, 0, 100) : 0,
      spacingJitterPct: isFinite(p.jitterSpacing) ? clamp(p.jitterSpacing * 100, 0, 500) : 0,
      scatterOn: Boolean(isFinite(p.jitterPosition) && p.jitterPosition > 0),
      scatterPct: isFinite(p.jitterPosition) ? clamp(p.jitterPosition * 100, 0, 500) : 0,
      roundness: 100,
      taperOn: hasTaper,
      taperStartLen: isFinite(p.startTime) ? clamp(p.startTime / 4, 0, 2.5) : undefined,
      taperEndLen: isFinite(p.endTime) ? clamp(p.endTime / 4, 0, 2.5) : undefined,
      taperStartLength: hasTaper && isFinite(p.startTime) ? clamp(p.startTime / 4, 0, 1) : undefined,
      taperEndLength: hasTaper && isFinite(p.endTime) ? clamp(p.endTime / 4, 0, 1) : undefined,
      taperSize: isFinite(p.startThickness) ? clamp(p.startThickness, 0, 1) : 0,
      taperEndSize: isFinite(p.endThickness) ? clamp(p.endThickness, 0, 1) : 0,
      taperOpacity: isFinite(p.startOpacity) ? clamp(1 - p.startOpacity, 0, 1) : 0,
      dynamicsControlAngle: p.followRotation ? 6 : undefined,
      bruRotationMode: p.followRotation ? 1 : undefined,
      angleFollowStroke: Boolean(p.followRotation),
      hasTexture: isTexture && Boolean(img),
      textureImg: isTexture ? img : null,
      _grainRgba: grainRgba,
      textureDepth: isTexture && img ? 1 : 0,
      grainDepthMinimum: isFinite(p.textureLowerLimit) && p.textureLowerLimit > 0 ? clamp(p.textureLowerLimit, 0, 1) : undefined,
      textureName: isTexture ? title : undefined,
      pressure: hasPressureSize || hasPressureOp,
      pressureSize: hasPressureSize,
      pressureOpacity: hasPressureOp,
      minSizeRatio: hasPressureSize ? clamp(1 - Math.abs(pSizeVal), 0, 1) : 1,
      minOpacityRatio: hasPressureOp ? clamp(1 - Math.abs(pOpVal), 0, 1) : 1,
      speedSizeDyn: isFinite(p.speedThickness) ? p.speedThickness : 0,
      speedOpacityDyn: isFinite(p.speedOpacity) ? p.speedOpacity : 0,
      smudgeOn: Boolean(p.watercolor),
      smudgeAmount: p.watercolor && isFinite(p.watercolorDrag) ? clamp(p.watercolorDrag, 0, 1) : 0,
      dynamicsMix: p.watercolor && isFinite(p.watercolorMix) ? clamp(p.watercolorMix, 0, 1) : 0,
      wetEdges: Boolean(p.watercolor && isFinite(p.watercolorWet) && p.watercolorWet > 0),
      wetEdgesAmount: p.watercolor && isFinite(p.watercolorWet) ? clamp(p.watercolorWet, 0, 1) : 0,
      buildUp: Boolean(p.buildUp),
      blendMode: ir && ir.IBIS_BLEND ? ir.IBIS_BLEND.fromCode(p.blendModeCode) : 'normal',
      hollowPct: p.doubleOutline && isFinite(p.outlineArea) ? clamp(p.outlineArea * 100, 0, 200) : 0,
      ibisDoubleOutline: Boolean(p.doubleOutline),
      ibisOutlineArea: isFinite(p.outlineArea) ? p.outlineArea : 0.5,
      ibisOutlineAngle: isFinite(p.outlineAngle) ? p.outlineAngle : 0,
      ibisOpacitySaturation: p.opacitySaturation !== false,
      ibisDecreaseOpacity: Boolean(p.decreaseOpacity),
      source: 'ibispaint',
      _ipvMeta: { width: width, height: height, artType: artType,
        trial: penParams && Object.assign(penParams, { taperOn: hasTaper }) }
    };
    if (rotation) brush._ipvMeta.rotation = rotation;
    if (pitch) brush._ipvMeta.pitch = pitch;
    // A frame adjustment is only safe for the unedited artwork.
    if (!pitch && artType === 2 && penParams && sizePx > 30 && width === height && width <= 512 &&
        !brush.pressureSize && !brush.scatterOn && !brush.angleJitterDeg && !brush.sizeJitterPct)
      brush._ipvMeta.frameState = util.brushFingerprint({...brush,name:''});
    return { brushes: [brush], warnings: warnings };
  }

  const api = {
    isIpv: isIpv,
    parseRecords: parseRecords,
    parseIpv: parseIpv,
    substituteTipWarning,
    sprayLossWarning,
    withSamplePitch: withSamplePitch,
    calibratedSamplePitch: calibratedSamplePitch,
    restoredSamplePitch: restoredSamplePitch,
    projectedRotation: projectedRotation,
    restoredAbrRotation: restoredAbrRotation,
    writeIpv: writeIpv,
    writeIpvPack: writeIpvPack
  };

  if (isNode) module.exports = api;
  else { root.BC = root.BC || {}; root.BC.ibispaint = api; }
})(typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : this));
