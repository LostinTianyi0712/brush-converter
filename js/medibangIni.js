/* MediBang 云笔刷（Brush2.ini + brush_bitmap + brush_script）读写
 * 真实格式来自本机云笔刷缓存：Brush2.ini 是 INI 文本，[0]、[1]… 每节一支笔；
 * bitmap 类型用 bitmapFile=xxx.png（放在 brush_bitmap/），program 类型用 script=xxx.bs。
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const png = isNode ? require('./png.js') : root.BC.png;

  function isIni(bytes) {
    if (!bytes || bytes.length < 32) return false;
    const head = util.utf8Decode(bytes.subarray(0, 64));
    return /^\s*\[General\]/i.test(head) && /activeIndex/i.test(util.utf8Decode(bytes.subarray(0, 512)));
  }

  function iniLines(text) {
    return String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  }

  /* 解析 Brush2.ini -> 原始条目（含 bitmapFile/script） */
  function parseIniEntries(text) {
    const lines = iniLines(text);
    const entries = [];
    let cur = null;
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.charAt(0) === ';') continue;
      const m = line.match(/^\[([^\]]+)\]$/);
      if (m) {
        const key = m[1];
        if (/^\d+$/.test(key)) {
          cur = { index: Number(key) };
          entries.push(cur);
        } else {
          cur = null;
        }
        continue;
      }
      if (!cur) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      cur[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
    return entries;
  }

  function bitmapFile(files, name) {
    return files && name ? files[name] || files['brush_bitmap/' + name] || files['brush_bitmap\\' + name] : null;
  }

  // Brush2.ini has stroke opacity; apply static flow directly to bitmap alpha
  // before PNG encoding without embedding private metadata chunks.
  function encodeBitmap(brush, tip) {
    const flow = Number.isFinite(brush.flowPct) ? Math.max(0, Math.min(1, brush.flowPct)) : null;
    const attenuate = flow !== null && flow < 1;
    const pixels = attenuate ? new Uint8Array(tip.rgba) : tip.rgba;
    if (attenuate) {
      for (let i = 3; i < pixels.length; i += 4) pixels[i] = Math.round(pixels[i] * flow);
    }
    return png.encode(tip.w, tip.h, pixels);
  }

  function decodeBitmap(cand) {
    if (!cand) return null;
    try {
      if (png.isPng(cand)) {
        const img = png.decode(cand);
        return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
      }
    } catch (e) { /* ignore */ }
    return null;
  }

  function num(v, d) { const n = Number(v); return isFinite(n) ? n : d; }

  // Native Brush2.ini stores the minimum as a fraction of the diameter.
  // Only old BrushConv values above 1 unambiguously represent pixels.
  // MediBang Paint Pro 29.1 bitmap: option is the integer drawing
  // interval in percent of the diameter. The editor allows 2..100.
  // Older files also show 0 in the main panel. Preserve those on input.
  function bitmapSpacing(entry) {
    return entry.option == null || String(entry.option).trim() === '' ? 5
      : Math.max(0, Math.min(100, Math.round(num(entry.option, 5))));
  }
  function exportSpacing(value, warnings) {
    const pct = num(value, 5);
    const step = Math.max(2, Math.min(100, Math.round(pct)));
    const note = 'MediBang 位图绘图间隔限 2–100% 的整数，部分间距已取整或限制到可用范围。';
    if (step !== pct && !warnings.includes(note)) warnings.push(note);
    return step;
  }

  function minimumRatio(value, width) {
    const n = Math.max(0, num(value, 0));
    return n > 1 ? Math.min(1, n / width) : n;
  }

  // PC brush limit documented at medibangpaint.com/use/2021/12/mangatutorialforbeginners10/
  function exportWidth(value, fallback, warnings) {
    const width = Math.max(1, num(value, fallback));
    const warning = 'MediBang 电脑版笔径上限为 1000 px，超出部分已限制到 1000 px。';
    if (width > 1000 && !warnings.includes(warning)) warnings.push(warning);
    return Math.min(1000, width);
  }

  function unitText(value, fallback) {
    return String(Math.max(0, Math.min(1, num(value, fallback))));
  }

  /* Brush2.ini -> 笔刷列表（files: 文件名->Uint8Array，用于 bitmap 类型） */
  function parseIni(text, files, fileName) {
    const entries = parseIniEntries(text);
    const brushes = [];
    for (const e of entries) {
      const width = Math.max(1, Math.min(5000, num(e.width, 10)));
      const minRatio = minimumRatio(e.min, width);
      const opacity = Math.max(0, Math.min(1, num(e.opacity, 1)));
      const type = (e.type || 'program').toLowerCase();
      const isBitmap = type.indexOf('bitmap') === 0;
      const bitmap = isBitmap && e.bitmapFile ? bitmapFile(files, e.bitmapFile) : null;
      const tip = decodeBitmap(bitmap);
      let bs = null;
      let bsBytes = null;
      if (e.script && files) {
        const raw = files[e.script] || files['brush_script/' + e.script];
        if (raw) {
          bsBytes = raw;
          try { bs = parseBsScript(util.utf8Decode(raw)); } catch (err) { bs = null; }
        }
      }
      const bsOpacityParam = bs && bs.params.find(function (p2) { return /opacity/i.test(p2.name); });
      /* 【minor-fix】pAlpha 只有「源条目没写这个键」时才允许用脚本里的 opacity 参数兜底：
         源里明确写了 pAlpha=false 时以源为准，否则往返会把 false 改成 true（写侧失真）。 */
      const pAlphaExplicit = e.pAlpha !== undefined && String(e.pAlpha).trim() !== '';
      brushes.push({
        name: e.name || ('MediBang ' + (e.index + 1)),
        tip: tip,
        sizePx: width,
        spacingPct: type === 'bitmap' ? bitmapSpacing(e) : isBitmap ? 100 : 15,
        opacity: opacity,
        minSizeRatio: minRatio,
        minOpacityRatio: 0,
        pressureSize: String(e.pSize).toLowerCase() !== 'false',
        pressureOpacity: pAlphaExplicit
          ? String(e.pAlpha).toLowerCase() === 'true'
          : !!(bsOpacityParam && bsOpacityParam.def > 0),
        ...(String(e.iriNuki).toLowerCase() === 'true' ? { taperOn: true } : {}),
        ...(String(e.type || '').toLowerCase() === 'eraser' ? { eraser: true } : {}),
        _medibangBs: bs || undefined,
        hardness: type === 'eraser' && String(e.pEdge).toLowerCase() === 'true' ? 0 : 1,
        angle: 0,
        roundness: 100,
        /* Brush2.ini 的位图是笔尖/图章本身，不是颗粒纹理层；标成 true 会让
           “纹理”筛选把每支 MediBang 位图笔刷都误报出来。 */
        hasTexture: false,
        _medibang: {
          index: e.index, type: e.type || 'program', script: e.script || null,
          option: e.option, option2: e.option2, option3: e.option3, option4: e.option4, option5: e.option5,
          bitmapFile: e.bitmapFile || null, iriNuki: String(e.iriNuki).toLowerCase() === 'true'
        },
        /* 【minor-fix】源条目全量原文 + 脚本字节：写侧过去对 group/cloudId/cloudUuid/
           option1..5/iriNuki 一律写常量，且 .bs 脚本从不写回（程序笔刷被降级成位图后
           脚本整份消失）。这两份快照让写侧能「只覆盖自己算的键、其余原样带回」。 */
        _medibangEntry: Object.assign({}, e),
        _medibangScript: bsBytes || null,
        _medibangBitmap: tip ? bitmap : null,
        _medibangTipState: tip ? util.brushFingerprint({ tip }) : undefined,
        source: 'medibang'
      });
    }
    return { brushes: brushes, warnings: brushes.length ? [] : ['Brush2.ini 里没有读到笔刷条目'] };
  }

  /* 解析 MediBang 程序笔刷脚本（.bs Lua）里的参数定义 */
  function parseBsScript(text) {
    const src = String(text || '');
    const params = [];
    const chunks = src.split('function ').slice(1);
    for (const chunk of chunks) {
      const m = chunk.match(/^param(\d+)\s*\(\s*\)([\s\S]*)/);
      if (!m) continue;
      const idx = Number(m[1]);
      const body = m[2];
      let name = '';
      const nm = body.match(/n\s*=\s*"([^"]+)"/);
      if (nm) name = nm[1];
      const ret = body.match(/return\s+n\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/);
      params.push({ index: idx, name: name, min: ret ? Number(ret[1]) : undefined, max: ret ? Number(ret[2]) : undefined, def: ret ? Number(ret[3]) : undefined });
    }
    let defaultSize, defaultMin;
    const dsIdx = src.indexOf('function default_size');
    if (dsIdx >= 0) {
      const dsBody = src.slice(dsIdx, dsIdx + 400);
      const r = dsBody.match(/return\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/);
      if (r) { defaultSize = Number(r[1]); defaultMin = Number(r[2]); }
    }
    return { params: params, defaultSize: defaultSize, defaultMin: defaultMin, randomRotate: /random_rotate\s*=\s*true/.test(src), hasTexture: /bs_texture|bs_textureid/.test(src), usesFlow: /bs_flow/.test(src) };
  }

  function sanitizeFile(name) {
    const v = String(name || '').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim();
    return v && !/^\.+$/.test(v) ? v : null;
  }

  function sanitize(name) {
    const cleaned = String(name || 'brush').replace(/[\\/:*?"<>|\r\n\t]/g, '_');
    return util.cutUtf16(cleaned, 40) || 'brush';
  }

  /* 写侧自己算的键：其余键（group / cloudId / cloudUuid / option1..5 / iriNuki /
     bs_* 以及任何未来新增键）一律从源条目原样带回，源里没有才落默认值。
     过去这些键全部写常量，且 .bs 脚本从不写回——程序笔刷被降级成位图后脚本整份丢失
     （实测 21/37 失真）。 */
  const COMPUTED_KEYS = ['index', 'name', 'type', 'width', 'min', 'opacity', 'pSize', 'pAlpha', 'bitmapFile', 'script'];
  const NUMERIC_KEYS = new Set(['width', 'min', 'opacity', 'option', 'option2', 'option3', 'option4', 'option5', 'group', 'cloudId']);
  /* 只在「源条目没有这个键」时使用的默认值（与旧实现的常量一致） */
  const KEY_DEFAULTS_BITMAP = { group: '-1', cloudUuid: '', option: '5', option2: '0', option3: '50', option4: '0', option5: '1' };
  const KEY_DEFAULTS_PROGRAM = { group: '-1', cloudUuid: '', option: '0', option2: '3' };

  /* 笔刷列表 -> MediBang 云笔刷包（Brush2.ini + brush_bitmap/*.png）
     解压后把内容复制到 %LOCALAPPDATA%\Medibang\CloudAlpaca 即可被识别 */
  function writeIniPack(brushList, opts) {
    opts = opts || {};
    const lines = ['[General]', 'activeIndex=0', 'version=1', ''];
    const images = [];
    const warnings = [];
    /* ZIP 成员名全局占位：先把 Brush2.ini 和 extraImages 全部登记，再分配笔尖/脚本名。
       这样 extras 不会和 INI 引用或其它 extras 重名；重名者带明确后缀并告警。 */
    const usedNames = Object.create(null);
    const entryKey = function (name) { return String(name).replace(/\\/g, '/').toLowerCase(); };
    const isUsed = function (name) { return !!usedNames[entryKey(name)]; };
    const reserve = function (name) {
      const key = entryKey(name);
      if (usedNames[key]) return false;
      usedNames[key] = true;
      return true;
    };
    reserve('Brush2.ini');
    const extraFiles = [];
    if (Array.isArray(opts.extraImages)) {
      for (const f of opts.extraImages) {
        if (!f || !f.name || !f.data) continue;
        const original = String(f.name).replace(/\\/g, '/');
        let name = original;
        if (!reserve(name)) {
          const cut = Math.max(name.lastIndexOf('/'), name.lastIndexOf('\\'));
          const dir = name.slice(0, cut + 1), base = name.slice(cut + 1);
          const dot = base.lastIndexOf('.');
          const stem = dot > 0 ? base.slice(0, dot) : base;
          const ext = dot > 0 ? base.slice(dot) : '';
          let n = 2;
          do { name = dir + stem + '_' + n + ext; n++; } while (isUsed(name));
          reserve(name);
          warnings.push('附加素材重名，已改名：' + original + ' → ' + name);
        }
        extraFiles.push({ name: name, data: f.data });
      }
    }
    let idx = 0;
    for (const b of (brushList || [])) {
      const srcEntry = b._medibangEntry || null;
      const label = b.name || ('brush ' + (idx + 1));
      const name = srcEntry ? String(label).replace(/[\r\n]/g, '_') : sanitize(label);
      const min = unitText(b.minSizeRatio, 0);
      const opacity = Math.max(0, Math.min(1, b.opacity === undefined ? 1 : b.opacity));
      const tip = b.tip;
      const srcScript = b._medibangScript || null;
      const srcType = srcEntry && srcEntry.type || null;
      // These native engines already have exact Brush2.ini identifiers. A
      // synthesized preview must not convert e.g. water/eraser to bitmap.
      const isBitmap = srcType ? /^bitmap/i.test(srcType) : (b.eraser === true ? false : !!(tip && tip.rgba));
      const origWidth = srcEntry ? Math.max(1, Math.min(5000, num(srcEntry.width, 10))) : null;
      const keepWidth = srcEntry && origWidth === b.sizePx;
      const keepOpacity = srcEntry && opacity === Math.max(0, Math.min(1, num(srcEntry.opacity, 1)));
      const sec = [String(idx)];
      const push = function (k, v) { sec.push(k + '=' + v); };
      const written = Object.create(null);
      const put = function (k, v) {
        written[k] = true;
        const sv = String(v);
        /* 仅对数值键且新旧值均非空字符串时比较数字复用原格式（如 "1.0" 不改写成 "1"），
           字符串键（如 name）禁止走 Number() 避免 "01"→"1" 被误回退。 */
        if (NUMERIC_KEYS.has(k) && srcEntry && srcEntry[k] !== undefined) {
          const oldStr = String(srcEntry[k]).trim();
          const newStr = sv.trim();
          if (oldStr !== '' && newStr !== '') {
            const was = Number(oldStr), now = Number(newStr);
            if (Number.isFinite(was) && Number.isFinite(now) && was === now) { sec.push(k + '=' + srcEntry[k]); return; }
          }
        }
        sec.push(k + '=' + sv);
      };
      lines.push('[' + idx + ']');
      put('name', name);
      const type = srcType || (b.eraser === true && !isBitmap ? 'eraser' : (isBitmap ? 'bitmap' : 'program'));
      put('type', type);
      if (type.toLowerCase() === 'eraser') {
        // MediBang 29.1 erases with a round tip. pEdge switches between two edge profiles.
        const soft = Number.isFinite(b.hardness) && b.hardness < 0.5;
        if (!srcEntry || (Number.isFinite(b.hardness) && soft !== (String(srcEntry.pEdge).toLowerCase() === 'true')))
          put('pEdge', soft ? 'true' : 'false');
        if (!srcEntry && (b.tip?.rgba || (Number.isFinite(b.roundness) && b.roundness !== 100)))
          warnings.push(name + '：MediBang 橡皮仅保留软硬圆头，无法保留自定义形状和位图间距。');
      }
      put('width', keepWidth && srcEntry.width !== undefined ? srcEntry.width : String(exportWidth(b.sizePx, 30, warnings)));
      put('min', min);
      put('opacity', keepOpacity && srcEntry.opacity !== undefined ? srcEntry.opacity : unitText(opacity, 1));
      const pressureOff = opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off');
      put('pSize', !pressureOff && (b.pressureSize === undefined ? b.pressure : b.pressureSize) ? 'true' : 'false');
      put('pAlpha', !pressureOff && b.pressureOpacity ? 'true' : 'false');
      if (!srcEntry) {
        if (b.taperOn === true) put('iriNuki', 'true');
      } else if (typeof b.taperOn === 'boolean' && b.taperOn !== (String(srcEntry.iriNuki).toLowerCase() === 'true')) {
        put('iriNuki', b.taperOn ? 'true' : 'false');
      }
      if (isBitmap && (!srcType || /^bitmap$/i.test(srcType))) {
        const override = Number.isFinite(opts.spacingOverride) && opts.spacingOverride > 0;
        if (!srcEntry || override || (Number.isFinite(b.spacingPct) && b.spacingPct !== bitmapSpacing(srcEntry)))
          put('option', String(exportSpacing(override ? opts.spacingOverride : b.spacingPct, warnings)));
      } else if (opts.spacingOverride > 0) {
        const note = 'MediBang 非普通位图笔刷保留原选项，间距需在原工具中核对。';
        if (!warnings.includes(note)) warnings.push(note);
      }
      if (isBitmap) {
        const want = b._medibang && b._medibang.bitmapFile ? sanitizeFile(b._medibang.bitmapFile) : null;
        let file = want && !isUsed('brush_bitmap/' + want) ? want : null;
        if (!file) {
          file = 'brushconv_' + (idx + 1) + '.png';
          let n = 1;
          while (isUsed('brush_bitmap/' + file)) file = 'brushconv_' + (idx + 1) + '_' + (++n) + '.png';
        }
        reserve('brush_bitmap/' + file);
        put('bitmapFile', file);
        if (b._medibangBitmap && b._medibangTipState === util.brushFingerprint({ tip })) {
          // An unchanged tip may still have a flow edit. Attenuate the
          // original bitmap so its RGB survives the preview's mask conversion.
          const editFlow = /^bitmap$/i.test(srcType) && Number.isFinite(b.flowPct) && b.flowPct < 1;
          const data = editFlow ? encodeBitmap(b, {...tip, rgba:png.decode(b._medibangBitmap).rgba})
            : new Uint8Array(b._medibangBitmap);
          images.push({ name: 'brush_bitmap/' + file, data });
        } else if (tip && tip.rgba && (!srcType || b._medibangBitmap)) {
          images.push({ name: 'brush_bitmap/' + file, data: !srcType || /^bitmap$/i.test(srcType)
            ? encodeBitmap(b, tip) : png.encode(tip.w, tip.h, tip.rgba) });
        } else {
          warnings.push(name + '：MediBang 原笔刷缺少位图原档，只保留原类型和图像引用。');
        }
      } else if (srcScript) {
        const want = b._medibang && b._medibang.script ? sanitizeFile(b._medibang.script) : null;
        let file = want && !isUsed('brush_script/' + want) ? want : null;
        if (!file) {
          file = 'brushconv_' + (idx + 1) + '.bs';
          let n = 1;
          while (isUsed('brush_script/' + file)) file = 'brushconv_' + (idx + 1) + '_' + (++n) + '.bs';
        }
        reserve('brush_script/' + file);
        put('script', file);
        images.push({ name: 'brush_script/' + file, data: new Uint8Array(srcScript) });
      } else if (srcEntry && srcEntry.script) {
        const missingScript = sanitizeFile(srcEntry.script);
        if (missingScript) {
          reserve('brush_script/' + missingScript);
          put('script', missingScript);
          warnings.push(name + '：MediBang 原笔刷缺少 .bs 脚本，只保留原类型和脚本引用。');
        } else {
          warnings.push(name + '：MediBang 原笔刷缺少 .bs 脚本且原脚本名无效，已跳过脚本引用。');
        }
      }
      /* 源条目的其余键：先按源里的原始顺序带回，再补齐缺失的默认值 */
      const defaults = srcEntry ? {} : isBitmap ? KEY_DEFAULTS_BITMAP : KEY_DEFAULTS_PROGRAM;
      if (srcEntry) {
        for (const k of Object.keys(srcEntry)) {
          if (COMPUTED_KEYS.indexOf(k) >= 0 || written[k]) continue;
          put(k, String(srcEntry[k]));
        }
      }
      for (const k of Object.keys(defaults)) if (!written[k]) put(k, defaults[k]);
      if (!srcEntry && !written.cloudId) put('cloudId', String(-1 - idx));
      lines.push(sec.slice(1).join('\n'));
      lines.push('');
      idx++;
    }
    const ini = util.utf8Encode(lines.join('\n'));
    const files = [{ name: 'Brush2.ini', data: ini }].concat(images);
    /* 【第191轮·缺口⑨】纹理 PNG 作为「附加素材」由 convert.js 算好后传入，
       追加在所有笔尖 PNG 之后：读端 decodeBitmap / 安装脚本取第一个 PNG 时仍拿到笔尖，
       不会把纹理误当笔尖。注意 bs_texture / bs_textureid 的语义未标定（见 convert.js
       的 medibangTexturePng 注释），这里不写任何纹理键，也不引用这些附加素材。 */
    for (const f of extraFiles) files.push(f);
    const bytes = zip.write(files);
    return { bytes: bytes, count: idx, warnings: warnings, fileName: ((opts.name && sanitize(opts.name)) || 'MediBang笔刷') + '_云笔刷包.zip' };
  }

  const api = { isIni, parseIni, writeIniPack, encodeBitmap, parseIniEntries, parseBsScript, unitText, exportWidth, exportSpacing };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { medibangIni: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
