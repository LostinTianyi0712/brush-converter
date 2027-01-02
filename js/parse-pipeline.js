/* BrushConv 笔刷格式检测、解析、补图与压缩包展开 (browser + node) */
(function (root) {
  'use strict';

  function create(deps) {
    const {
      root, isNode, util, png, zip, abr, tpl, procreate, bru, gimp, mypaint, krita, genericBrush, csp,
      medibang, medibangIni, sai2read, sai2dat, sai2settings, painterlib, gobrush, infpainter,
      ibispaint, rawBrushUnchanged, attachNativeSutGroup, samePlotControls, readPcScalar,
      dualBridgeRead, dualBridgePresent, readNativeArchive, readProcreateMarkChunk,
      rememberProcreateGrain
    } = deps;

    // A .brushlibrary may come from Painter or Procreate. Only claim a
    // Painter ZIP on its own evidence, even inside another ZIP.
    const OTHER_BRUSH_EXT_RE = /\.(?:abr|bru|brush|brushset|brushlibrary|sut|mtd|kpp|tpl|gobrush|gobrushes)$/i;

    function normalizeEntryPath(entryName) {
      return String(entryName || '').replace(/\\/g, '/').replace(/^\/+/, '');
    }

    function isIgnoredArchiveMember(entry) {
      if (!entry || entry.dir) return true;
      const norm = normalizeEntryPath(entry.name);
      if (!norm) return true;
      const parts = norm.split('/');
      const base = parts[parts.length - 1];
      if (!base || base.startsWith('.')) return true;
      for (let i = 0; i < parts.length; i++) {
        const low = parts[i].toLowerCase();
        if (low === '__macosx' || low === '.ds_store') return true;
      }
      return false;
    }

    function isProcreateArchiveEntries(zentries) {
      if (!Array.isArray(zentries) || !zentries.length) return false;
      let hasRootArchive = false;
      let hasSubArchive = false;
      let hasRootBrushsetPlist = false;
      let hasOtherBrush = false;
      for (const e of zentries) {
        if (!e || e.dir) continue;
        const norm = normalizeEntryPath(e.name);
        if (!norm) continue;
        const parts = norm.split('/');
        if (parts.some(seg => !seg || seg.toLowerCase() === '__macosx' || seg.toLowerCase() === '.ds_store' || seg.startsWith('.'))) {
          continue;
        }
        if (/^Brush\.archive$/i.test(norm)) {
          hasRootArchive = true;
        } else if (/^[^/]+\/Brush\.archive$/i.test(norm)) {
          hasSubArchive = true;
        } else if (/^brushset\.plist$/i.test(norm)) {
          hasRootBrushsetPlist = true;
        } else if (OTHER_BRUSH_EXT_RE.test(norm)) {
          hasOtherBrush = true;
        }
      }
      if (!hasRootArchive && !hasSubArchive) return false;
      if (hasOtherBrush && !hasRootArchive && !hasRootBrushsetPlist) return false;
      return true;
    }

    function painterLibraryXml(bytes) {
      return painterlib.isDefinition(bytes) || painterlib.isLegacyDefinition(bytes);
    }

    function painterLibraryEntries(entries) {
      if (entries.some(e => !e.dir && /\.(brush|brushset)$/i.test(e.name))) return false;
      return painterlib.hasDefinitions(entries);
    }

    async function painterLibraryBlobEntries(zentries) {
      if (!Array.isArray(zentries) || !zentries.length) return false;
      const files = zentries.filter(e => e && !e.dir);
      if (files.some(e => /\.(brush|brushset)$/i.test(e.name))) return false;
      const paths = new Set(files.map(e => normalizeEntryPath(e.name).toLowerCase()));
      const xml = files.filter(e => /\.xml$/i.test(e.name) && !isIgnoredArchiveMember(e));
      if (xml.some(e => paths.has(normalizeEntryPath(e.name).slice(0, -4).toLowerCase() + '.nib'))) return true;
      let budget = 4 * 1024 * 1024;
      for (const e of xml) {
        const sz = Number(e.size) || 0;
        if (sz > Math.min(budget, 1024 * 1024)) continue;
        budget -= sz;
        try {
          const bytes = typeof e.readData === 'function'
            ? await e.readData()
            : (typeof e.data === 'function' ? e.data() : null);
          if (bytes && painterLibraryXml(bytes)) return true;
        } catch (_) { /* Another entry can still carry a usable brush. */ }
      }
      return false;
    }

    function detect(name, bytes) {
      const lower = (name || '').toLowerCase();
      const safe = function (fn) { try { return !!fn(); } catch (e) { return false; } };
      if (/\.params\.json$/.test(lower)) return 'csp-decrypted';
      if (medibangIni && safe(function () { return medibangIni.isIni(bytes); })) return 'mbini';
      if (sai2read && safe(function () { return sai2read.isToolnrm(bytes); })) return 'sai2tool';
      if (sai2read && safe(function () { return sai2read.isBrushIni(bytes); })) return 'sai2ini';
      if (sai2dat && safe(function () { return sai2dat.isSai2Preset(bytes); })) return 'sai2preset';
      if (bru && safe(function () { return bru.isBru(bytes); })) return 'bru';
      if (csp && safe(function () { return csp.isSut(bytes); })) return 'sut';
      if (gobrush && safe(function () { return gobrush.isGobrush(lower); })) return 'gobrush';
      if (zip && safe(function () { return zip.isZip(bytes); })) {
        let zentries = null;
        try { zentries = zip.read(bytes); } catch (e) { /* ignore */ }
        if (zentries) {
          if (zentries.some(e => !isIgnoredArchiveMember(e) && /^brush2\.ini$/i.test(normalizeEntryPath(e.name).replace(/^.*\//, '')))) return 'mbini_set';
          if (sai2settings && safe(function () { return sai2settings.isSettingsPack(bytes); })) return 'sai2settings';
          if (sai2read && safe(function () { return sai2read.isSai2Pack(bytes, zentries); })) return 'sai2pack';
          if (zentries.some(e => /^paintoppresets\/[^/]+\.kpp$/i.test(e.name))) return 'kbundle';
          // Resource-only Krita bundles must not be interpreted as Painter's
          // brushes just because they also contain manifest.xml and meta.xml.
          const bundleMime = zentries.find(e => !e.dir && e.name === 'mimetype' && e.size <= 128);
          if (bundleMime && safe(() => util.utf8Decode(bundleMime.data()).trim() === 'application/x-krita-resourcebundle'))
            return 'kbundle';
          if (lower.endsWith('.mtd')) return 'mtd'; // 优动漫绘画助手素材包（zip 壳），须先于 Painter 库判定
          /* 第201轮（第189轮审查 P2-#15）：Procreate 判定提到 Painter 之前。Painter 库的判定条件是「有任意 .xml」，
             带 readme.xml 之类附件的 .brushset 以前会被当成 Painter 库解析失败；Painter 库里不会有 Brush.archive。 */
          if (lower.endsWith('.brushlibrary') && zentries.some(e => !e.dir && /\.brush$/i.test(e.name)))
            return safe(() => procreate.folderLibraryMembers(zentries)) ? 'procreate' : null;
          if (isProcreateArchiveEntries(zentries)) return 'procreate';
          // A folder ZIP can contain independent sets and an XML readme.
          // Leave it to expandArchive rather than inventing a Painter preset.
          if (zentries.some(e => !e.dir && /\.(brush|brushset)$/i.test(e.name))) return null;
          const libraries = zentries.filter(e => !e.dir && /\.brushlibrary$/i.test(e.name));
          if (libraries.length) {
            // Large or multi-library wrappers also use ordinary ZIP expansion.
            if (libraries.length !== 1 || libraries[0].size > 16 * 1024 * 1024) return null;
            return safe(() => painterLibraryEntries(zip.read(libraries[0].data()))) ? 'painter' : null;
          }
          if (lower.endsWith('.brushlibrary')) return safe(() => painterLibraryEntries(zentries)) ? 'painter' : null;
          if (painterlib && safe(function () { return painterlib.isLibraryZip(bytes, zentries); })) return 'painter';
          if (lower.endsWith('.mtd')) return 'mtd';
          /* 第164轮：Infinite Painter .prbr 与 ZIP 壳的 .mdp 各自已有 reader，
             但过去 detect() 没接线，导致「转出到 .prbr/.mdp 后无法再转入」。
             放在所有容器特征之后，避免抢走 SAI2 / Procreate / Krita / 优动漫包。 */
          if (infpainter && safe(function () { return infpainter.isPrbr(bytes); })) return 'prbr';
          if (/\.mdp$/i.test(lower) && genericBrush && safe(function () { return genericBrush.isMdp(bytes, name); })) return 'mdpzip';
        }
        if (lower.endsWith('.prbr')) return 'prbr';
        if (lower.endsWith('.mdp')) return 'mdpzip';
        return null;
      }
      if (tpl && safe(function(){return tpl.isTpl(bytes);})) return 'tpl';
      /* MediBang 原生 .mdp 是 'mdipack' 魔数的二进制材质，不是 ZIP；reader 早已存在。 */
      if (medibang && safe(function () { return medibang.isMdp(bytes); })) return 'mdp';
      if (bytes && bytes.length > 10 && bytes[0] === 0x38 && bytes[1] === 0x42 && bytes[2] === 0x50 && bytes[3] === 0x54) return 'pat';
      if (abr && safe(function () { return abr.isAbr(bytes); })) return 'abr';
      if (krita && safe(function () { return krita.isKpp(bytes); })) return 'kpp';
      if (gimp && safe(function () { return gimp.isGbr(bytes); })) return /\.gih$/i.test(lower) ? 'gih' : 'gbr';
      if (mypaint && safe(function () { return mypaint.isMyb(bytes); })) return 'myb';
      if (ibispaint && safe(function () { return ibispaint.isIpv(bytes); })) return 'ibispaint';
      if (lower.endsWith('.brushlibrary')) return safe(() => painterLibraryXml(bytes)) ? 'painter' : null;
      if (safe(() => painterlib.isDefinition(bytes)) || safe(() => genericBrush.isPainterXml(bytes))) return 'painter';
      // extension fallbacks
      if (lower.endsWith('.abr')) return 'abr';
      if (lower.endsWith('.tpl')) return 'tpl';
      if (lower.endsWith('.bru')) return 'bru';
      if (lower.endsWith('.brush') || lower.endsWith('.brushset')) return 'procreate';
      if (lower.endsWith('.kpp')) return 'kpp';
      if (lower.endsWith('.gbr')) return 'gbr';
      if (lower.endsWith('.gih')) return 'gih';
      if (lower.endsWith('.gdyn')) return 'gdyn';
      if (lower.endsWith('.bs')) return 'bs';
      if (lower.endsWith('.myb')) return 'myb';
      if (lower.endsWith('.brushcategory')) return 'painter';
      if (lower.endsWith('.sut')) return 'sut';
      if (lower.endsWith('.mtd')) return 'mtd';
      if (lower.endsWith('.gobrush') || lower.endsWith('.gobrushes')) return 'gobrush';
      if (lower.endsWith('.prbr')) return 'prbr';
      if (lower.endsWith('.ipv')) return 'ibispaint';
      return null;
    }

    function extLabel(kind) {
      return {
        abr: 'Photoshop ABR',
        tpl: 'Photoshop 工具预设 TPL',
        procreate: 'Procreate 笔刷',
        bru: '画世界Pro BRU',
        kpp: 'Krita KPP',
        gbr: 'GIMP GBR',
        gih: 'GIMP GIH',
        gdyn: 'GIMP 动态 .gdyn', bs: 'MediBang 脚本 .bs',
        myb: 'MyPaint MYB',
        ibispaint: '爱笔思画 IPV',
        painter: 'Corel Painter',
        mdp: 'MediBang MDP',
        prbr: 'Infinite Painter PRBR',
        mdpzip: 'MediBang MDP 笔刷包（ZIP）',
        sut: '优动漫 / CSP SUT（部分读取）',
        udongman: '优动漫 / CSP（ABR兼容）',
        gobrush: '天生会画 GoBrush',
        kbundle: 'Krita 资源包 BUNDLE',
        'csp-decrypted': 'CSP 解密目录',
        mbini: 'MediBang 云笔刷 Brush2.ini',
        'mbini_set': 'MediBang 云笔刷包',
        sai2pack: 'SAI 2 素材包',
        sai2ini: 'SAI 2 笔刷 ini',
        sai2tool: 'SAI 2 笔刷预设 toolnrm',
        sai2preset: 'SAI 2 原生工具预设（只读识别）',
        sai2settings: 'SAI 2 设置包（工具+素材，只读）',
        pat: 'Photoshop 图案 PAT',
        gobrushSet: '天生会画笔刷组'
      }[kind] || kind;
    }

    /** Krita resource bundle (.bundle): collect every paintoppresets/*.kpp. */
    function parseKritaBundle(name, bytes) {
      const entries = zip.read(bytes);
      const presets = entries.filter(e => !e.dir && /^paintoppresets\/[^/]+\.kpp$/i.test(e.name));
      if (!presets.length) throw new Error('该 Krita 资源包没有笔刷预设（.kpp），无法转换为笔刷');
      const brushes = [];
      const warnings = [];
      const resourceMap = Object.create(null);
      const pool = krita.brushResourcePool();
      for (const e of entries) {
        try {
          const d = e.data();
          const buf = d instanceof Uint8Array ? d : new Uint8Array(d);
          resourceMap[e.name] = buf;
          pool.add(e.name, buf);
          const base = String(e.name).replace(/^.*\//, '');
          if (!resourceMap[base]) resourceMap[base] = buf;
        } catch (err) { /* skip */ }
      }
      for (const entry of presets) {
        // 第一轮已经解压并做过 CRC 校验，直接复用，避免同一 KPP 再 inflate 一次。
        const data = resourceMap[entry.name];
        if (!data) { warnings.push(entry.name + ' 读取失败'); continue; }
        try {
          const r = krita.parseKpp(data, entry.name, resourceMap, pool);
          (r.brushes || []).forEach(function (b) {
            b.source = 'krita';
            b.bundle = name;
            brushes.push(b);
          });
          (r.warnings || []).forEach(function (w) { warnings.push(w); });
        } catch (e) {
          warnings.push(entry.name + ': ' + e.message);
        }
      }
      if (!brushes.length) throw new Error('Krita 资源包里没有可用预设');
      return { brushes, warnings };
    }

    function b64ToBytes(s) {
      if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(s), 'base64'));
      const bin = atob(String(s));
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }

    /** 优动漫 .mtd（绘画助手素材包，实测与逆向确认的 zip 壳）。两种形态：
     *  1) 内含 .sut 成员 → 逐个 parseSut，参数真实可转换；
     *  2) 仅 CSP 素材文件夹（catalog.xml + data/material.layer + thumbnail）→
     *     material.layer 是 C2F 私有加密容器（实测高熵，无法解出参数），
     *     此时诚实报错并给出解锁路径，不产出假笔刷。 */
    function parseMtd(name, bytes, options) {
      let entries;
      try { entries = zip.read(bytes); } catch (e) { throw new Error('这个 .mtd 不是有效的 zip 素材包：' + e.message); }
      const warnings = [];
      const sutEntries = [];
      let catalogXml = null;
      let hasMaterialLayer = false;
      let hadSutEntry = false;
      for (const e of entries) {
        if (isIgnoredArchiveMember(e)) continue;
        const norm = normalizeEntryPath(e.name);
        const base = norm.split('/').pop();
        if (/\.sut$/i.test(base)) {
          hadSutEntry = true;
          try {
            sutEntries.push({ name: base, data: e.data() });
          } catch (err) {
            warnings.push('跳过损坏成员 ' + e.name + '：' + (err && err.message || err));
          }
        } else if (/^catalog\.xml$/i.test(base)) {
          // 取最浅层（zip 可能包一层 uuid 目录）
          const depth = norm.split('/').length;
          if (!catalogXml || depth < catalogXml.depth) {
            try {
              catalogXml = { data: e.data(), path: norm, depth };
            } catch (err) {
              warnings.push('跳过损坏成员 ' + e.name + '：' + (err && err.message || err));
            }
          }
        } else if (/material\.layer$/i.test(norm)) hasMaterialLayer = true;
      }
      if (sutEntries.length) {
        const brushes = [];
        for (const s of sutEntries) {
          let r;
          try {
            r = csp.parseSut(s.data, s.name, options);
            // MTD 中的每个 SUT 仍是一个独立的原生源；改 source 后才记录快照。
            for (const b of r.brushes) b.source = 'mtd';
            attachNativeSutGroup(r, s.data, s.name, options);
          } catch (err) { warnings.push('跳过无法解析的 ' + s.name + '：' + err.message); continue; }
          brushes.push(...r.brushes);
          if (r.warnings && r.warnings.length) warnings.push(...r.warnings);
        }
        if (!brushes.length) throw new Error('这个 .mtd 里的 .sut 都无法解析');
        // 多个 .sut 的读取限制警告通常逐个重复，去重后再展示
        const dedup = [];
        for (const w of warnings) if (dedup.indexOf(w) < 0) dedup.push(w);
        dedup.unshift('已从优动漫素材包' + (name ? '「' + name + '」' : '') + '内的 ' + sutEntries.length + ' 个 .sut 解析出笔刷');
        return { brushes: brushes, warnings: dedup };
      }
      if (hadSutEntry && !catalogXml && !hasMaterialLayer) {
        throw new Error('这个 .mtd 里的 .sut 都已损坏或无法读取');
      }
      if (catalogXml || hasMaterialLayer) {
        let matName = '';
        if (catalogXml) {
          try {
            const text = util.utf8Decode(catalogXml.data);
            const m = text.match(/<name>([\s\S]*?)<\/name>/);
            if (m) matName = m[1].trim();
          } catch (e) { void e; }
        }
        throw new Error(
          '这是优动漫「绘画助手」导出的加密素材包（.mtd）：笔刷参数存于 CELSYS 私有加密容器（material.layer），本工具无法读取' +
          (matName ? '（素材名：' + xmlUnescape(matName) + '）' : '') + '。' +
          '要转换参数请：双击 .mtd 用绘画助手安装到优动漫 PAINT → 在子工具面板选中该笔刷 → 面板菜单导出子工具（.sut）→ 再把 .sut 拖入本工具。'
        );
      }
      throw new Error('.mtd 里既没有 .sut 也没有 CSP 素材结构（catalog.xml / material.layer），无法识别');
    }

    function xmlUnescape(s) {
      return String(s || '')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
    }

    /* BRU f7 引用内置 psN 或预设自带的 textures/ 文件。纹理 f6 与笔尖独立。 */
    function builtinTipKey(b) {
      if (!b) return null;
      const old = String(b.oldTexId || '').replace(/\u0000+$/, '').replace(/\\/g, '/').toLowerCase();
      return /^(?:ps[1-9][0-9]*|textures\/[a-z0-9_-]+\.png)$/.test(old) ? old : null;
    }

    function restoreHsjTips(result, opts) {
      if (!result || !result.brushes) return 0;
      // 主笔有图不代表副笔也有图。只补显式内置引用，不改用户已有的副笔尖。
      const missing = result.brushes.filter(function (b) {
        if (!b || b.source !== 'bru') return false;
        const sub = b.dualSubBrush;
        return (!b.tip && builtinTipKey(b)) ||
          (sub && !sub.tip && !b.dualTip && !(b.dualBrush && b.dualBrush.tip) && builtinTipKey(sub));
      });
      if (!missing.length) return 0;
      let lib = null;
      if (isNode) {
        /* 小包版/网页包可能不带 core/hsj-shapes.js（14MB）。缺文件按「没有内置库」处理：
           浏览器端 root.BC.hsjShapes 为空时本来就 return 0，Node 端不该反过来抛
           MODULE_NOT_FOUND 把整次解析带崩。其它 require 错误照常抛出。 */
        try { lib = require('./hsj-shapes.js'); }
        catch (e) { if (!e || e.code !== 'MODULE_NOT_FOUND') throw e; }
      } else lib = root.BC.hsjShapes;
      const resMap = opts && opts.shapeResources && typeof opts.shapeResources.get === 'function' ? opts.shapeResources : null;
      if (!lib && !resMap) return 0;
      function loadTip(b, main) {
        const key = builtinTipKey(b);
        if (!key) return null;
        const raw = lib ? lib.get(key) : null;
        const file = key.startsWith('textures/') ? key.slice('textures/'.length) : key + '.png';
        const bytes = raw ? b64ToBytes(raw) : resMap && resMap.get(file);
        if (!(bytes instanceof Uint8Array)) return null;
        try {
          const image = png.decode(bytes);
          const tip = { w: image.width, h: image.height, rgba: png.toMaskRgba(image.rgba) };
          // A user-supplied replacement that happens to use the same filename
          // is not evidence that this still is the built-in brush shape.
          if (main && raw && b._bruNativeBuiltinMain === b.oldTexId) {
            b._bruNativeBuiltinTipState = util.brushFingerprint({ tip });
          }
          return tip;
        } catch (e) { return null; }
      }
      let count = 0;
      missing.forEach(function (b) {
        const sub = b.dualSubBrush;
        const mainTip = !b.tip && loadTip(b, true);
        const subTip = sub && !sub.tip && !b.dualTip && !(b.dualBrush && b.dualBrush.tip) && loadTip(sub);
        if (!mainTip && !subTip) return;
        const pristine = (b._rawBru || b._bruLayout) && rawBrushUnchanged(b);
        if (mainTip) {
          b.tip = mainTip;
          b._tipFromBuiltin = b.oldTexId;
          if (b.tipSource === 'synth') delete b.tipSource;
          count++;
        }
        if (subTip) {
          sub.tip = b.dualTip = subTip;
          sub._tipFromBuiltin = sub.oldTexId;
          if (b.dualBrush) {
            b.dualBrush.tip = subTip;
            b.dualBrush._tipFromBuiltin = sub.oldTexId;
          }
          if (Array.isArray(result.warnings)) {
            const i = result.warnings.indexOf(b.name + ': 双笔刷副笔参数已读取，但包内缺少对应笔尖图像');
            if (i >= 0) result.warnings.splice(i, 1);
          }
          count++;
        }
        // 迟到的图库不算用户改笔；已有编辑绝不能被回填刷新成未改状态。
        if (pristine) b._rawBrushState = util.brushFingerprint(b);
      });
      return count;
    }

    /* 【第272轮】Procreate 内置素材的事后补挂（restoreHsjTips 的同族）：
       用户的常见顺序是「先导笔刷包、再导/下载素材库」。解析那一刻库还没到位，
       `bundledShapePath`/`bundledGrainPath` 解析不出图，笔刷被定型成无笔尖/无纹理；
       之后再导库不会自动回头补 —— 表现就是「导入了图库，转出来还是实色」。
       这里在库可用时统一回补一次，返回补到的项数。 */
    function restoreProcreateBundled(result, opts) {
      if (!result || !result.brushes || !procreate || typeof procreate.attachBundledAssets !== 'function') return 0;
      const resMap = opts && opts.shapeResources && typeof opts.shapeResources.get === 'function' ? opts.shapeResources : null;
      if (!resMap) return 0;
      let count = 0;
      const previous = new Set(), current = [];
      for (const b of result.brushes) {
        count += procreate.attachBundledAssets(b, resMap);
        const pending = b?._pcAssetWarnings;
        if (b?.source === 'procreate' && Array.isArray(pending?.messages) && Array.isArray(result.warnings)) {
          for (const message of pending.messages) previous.add(message);
          procreate.reportMissingAssets(b, current, pending.withName, resMap);
        }
      }
      if (previous.size) {
        const warnings = result.warnings;
        let kept = 0;
        for (const message of warnings) if (!previous.has(message)) warnings[kept++] = message;
        warnings.length = kept;
        for (const message of current) warnings.push(message);
      }
      return count;
    }

    function shapeMark(brush, png) {
      const mark = readProcreateMarkChunk(png);
      if (mark && !mark.library && brush.tip?.rgba)
        mark.tipState = util.brushFingerprint({tip:brush.tip});
      return mark;
    }

    function parseFile(name, bytes, opts) {
      return parseDetected(name, bytes, opts, detect(name, bytes));
    }

    const unknownLibrary = '未识别这个笔刷库的内容。如果来自 Procreate，请按组分享 .brushset 或单独分享 .brush 后导入。';
    function parseDetected(name, bytes, opts, kind, decoded) {
      if (!kind && /\.brushlibrary$/i.test(name)) throw new Error(unknownLibrary);
      if (!kind) throw new Error('无法识别的文件格式（支持 .bru/.abr/.tpl/.brush/.brushset/.gobrush/.gobrushes/.sut/.mtd/.kpp/.gbr/.gih/.gdyn/.bs/.myb/.prbr/.mdp/.brushcategory/.brushlibrary，或包含笔刷的 ZIP）');
      let result;
      if (kind === 'sai2settings') {
        /* SAI2 设置包（custool + 素材目录）：结构可读，参数语义未标定，本版只给清单。 */
        let sum = null;
        try { sum = sai2settings.readSettingsPack(bytes); } catch (e) { sum = null; }
        throw new Error('SAI2 设置包：' + (sum ? sai2settings.summarize(sum) : '可识别') +
          '；本版只读清单，暂不转换为其它格式（字段语义未标定）');
      } else if (kind === 'sai2preset') {
        /* 第153轮：SAI2 原生工具预设（.saitdat/.saitgrp/.saitset/.saitlnk）结构已解开，
           但字段语义（cursize 刻度等）尚未原生标定，本版只做识别与说明，不猜映射。 */
        const info = sai2dat.identify(bytes);
        const label = sai2dat.KIND_LABEL[info.kind] || '预设';
        throw new Error('SAI2 原生' + label + (info.name ? '「' + info.name + '」' : '') +
          '：文件结构可读，但字段语义尚未标定，本版不提供转换（可用 _testout/native153/sai2/saitdat_tool.js dump 查看字段）');
      } else if (kind === 'bru') {
        result = decoded || bru.parseBru(bytes);
        let linkedByTip;
        result.brushes.forEach(function (b) {
          rememberProcreateGrain(b, b._rawTipPng);
          b._pcScalar = readPcScalar(b._rawTipPng);
          b._nativeArchiveBackup = readNativeArchive(b._rawTipPng);
          b._procreateDualBridge = dualBridgeRead(b._rawTipPng);
          if (!b._procreateDualBridge && dualBridgePresent(b._rawTipPng)) b._procreateDualBridgeInvalid = true;
          // The resolved secondary is a separate object, even when it also has
          // a standalone BRU record. An embedded tip takes precedence over it.
          if (b.dualSubBrush) {
            const embedded = (b.embeddedTips || []).find(function (tip) { return !tip.isSubGrain; });
            const secondaryPng = embedded ? embedded.raw : b.dualSubBrush._rawTipPng;
            const id = String(b.dualSubBrush.texAssetId || '').toUpperCase();
            const grainCandidates = (b.embeddedTips || []).filter(function (tip) {
              return tip !== embedded && tip.raw && /^[0-9A-F]{32}$/.test(id) && util.md5(tip.raw).toUpperCase() === id;
            });
            if (grainCandidates.length === 1) {
              const grain = grainCandidates[0];
              b.dualSubBrush._rawBruTexture = grain.raw;
              b.dualSubBrush._grainRgba = {w:grain.w, h:grain.h, rgba:grain.rgba};
            }
            if (b.dualSubBrush._rawBruTexture) {
              if (/^[0-9A-F]{32}$/.test(id) && util.md5(b.dualSubBrush._rawBruTexture).toUpperCase() === id) {
                b.dualSubBrush.source = 'bru';
              } else {
                delete b.dualSubBrush._rawBruTexture;
                delete b.dualSubBrush._grainRgba;
              }
            }
            rememberProcreateGrain(b.dualSubBrush, secondaryPng);
            b.dualSubBrush._pcScalar = readPcScalar(secondaryPng);
            // A linked helper provides pixels, but f121 owns this instance's
            // settings. Do not mix conflicting rotation or position sources.
            const sub = b.dualSubBrush;
            if (!embedded && sub._pcScalar && (sub.angleJitterDeg === 180 || sub.scatterOn)) {
              if (!linkedByTip) linkedByTip = new Map(result.brushes.map(item => [item._rawTipPng, item]));
              const linked = linkedByTip.get(secondaryPng);
              const mismatch = !linked || linked.oldTexId !== sub.oldTexId;
              if (sub.angleJitterDeg === 180 && (mismatch || linked.angleJitterDeg !== sub.angleJitterDeg)) sub._pcStampConflict = true;
              if (sub.scatterOn && (mismatch || !samePlotControls(linked, sub))) sub._pcPlotConflict = true;
            }
            b.dualSubBrush._nativeArchiveBackup = readNativeArchive(secondaryPng);
            b.dualSubBrush._noShapeMark = shapeMark(sub, secondaryPng);
          }
          /* 【第348轮（作者：Lead）】极简标记（源无 Shape / bundledShapePath），与 grain chunk 独立。 */
          const mark = shapeMark(b, b._rawTipPng);
          if (mark) b._noShapeMark = mark;
        });
        result.brushes = result.brushes.map(b => Object.assign({}, b, { source: 'bru' }));
        restoreHsjTips(result, opts);
        // #23（WorkBuddy 第106轮）：BRU f115（旋转方式）→ PS 角度控制源逆映射。
        // 1=跟随笔迹方向(6)、2=初始方向(5)、3=笔压(2)；0=固定不映射。
        // BRU→BRU 写出仍直接用 bruRotationMode，不受影响。
        result.brushes.forEach(function (b) {
          if (b.dynamicsControlAngle === undefined && (b.bruRotationMode || 0) > 0) {
            const inv = { 1: 6, 2: 5, 3: 2 }[b.bruRotationMode];
            if (inv) b.dynamicsControlAngle = inv;
          }
        });
        /* 画世界的官方/内置笔刷经常【没有内嵌笔尖位图】（实测「小方块」只有 450B，
           f7 与图长都是空），笔尖由 App 内部资源提供。这种文件重新生成一遍必然
           变样 —— 单支且参数没被改过时直接抄回原字节，图案与导入前逐字节相同。
           多支合计成一个文件时不能拿整包字节顶单支，所以只给单支挂。 */
        if (result.brushes.length === 1 && bytes) result.brushes[0]._rawBru = new Uint8Array(bytes);
        result.brushes.forEach(function (b) { b._rawBrushState = util.brushFingerprint(b); });
      } else if (kind === 'csp-decrypted') {
        if (!(opts && opts.decrypted && opts.decrypted.json)) {
          throw new Error('这是 CSP 解密目录里的参数文件；请把整个 _decrypted 目录（或包含它的压缩包）导入');
        }
        const dec = opts.decrypted;
        const tips = (dec.tips || []).map(function (b64) {
          if (!b64) return null;
          try {
            const img = png.decode(b64ToBytes(b64));
            return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
          } catch (e) { return null; }
        });
        result = csp.parseDecryptedAssets(dec.json, tips, dec.name || name.replace(/\.params\.json$/i, ''));
      } else if (kind === 'tpl') {
        result = tpl.parse(bytes);
      } else if (kind === 'pat') {
        const patReader = isNode ? require('./patRead.js') : root.BC.patRead;
        const pats = patReader.readPat(bytes);
        if (!pats.length) throw new Error('这个 .pat 里没有可读取的图案');
        result = {
          brushes: pats.map(function (pt) {
            const n = pt.width * pt.height;
            const rgba = new Uint8Array(n * 4);
            for (let i = 0; i < n; i++) {
              const v = pt.gray[i];
              rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = v;
            }
            return {
              name: pt.name || 'pattern',
              tip: { w: pt.width, h: pt.height, rgba: rgba },
              sizePx: Math.max(pt.width, pt.height),
              spacingPct: 100,
              // 图案本身就是笔尖形状：若再挂 hasTexture，makeBru/makeAbr 会把同一份像素
              // 当纹理再烘一遍，笔尖被二次压暗。保留 _patternPixels 供其它分析使用，
              // 但不再声明“独立纹理”。
              hasTexture: false,
              _patternPixels: { w: pt.width, h: pt.height, mode: 1, data: pt.gray },
              source: 'pat'
            };
          }),
          warnings: ['图案文件按笔尖图像导入：图案即笔尖形状，不再叠加为独立纹理（避免双重烘焙压暗）', ...(pats.warnings || [])]
        };
      } else if (kind === 'mbini' || kind === 'mbini_set') {
        let text = util.utf8Decode(bytes);
        let files = null;
        const setWarnings = [];
        if (kind === 'mbini_set') {
          files = Object.create(null);
          let iniBytes = null;
          let iniDepth = Infinity;
          const sortedEntries = zip.read(bytes).slice().sort(function (a, b) {
            const da = normalizeEntryPath(a && a.name).split('/').length;
            const db = normalizeEntryPath(b && b.name).split('/').length;
            return da - db;
          });
          for (const e of sortedEntries) {
            if (isIgnoredArchiveMember(e)) continue;
            let data;
            try {
              data = e.data();
            } catch (err) {
              setWarnings.push('跳过损坏成员 ' + e.name + '：' + (err && err.message || err));
              continue;
            }
            const norm = normalizeEntryPath(e.name);
            const depth = norm.split('/').length;
            const base = norm.split('/').pop();
            if (!(base in files)) files[base] = data;
            if (!(norm in files)) files[norm] = data;
            if (!(e.name in files)) files[e.name] = data;
            if (/^brush2\.ini$/i.test(base) && depth < iniDepth) {
              iniBytes = data;
              iniDepth = depth;
            }
          }
          if (!iniBytes) throw new Error('压缩包里没有 Brush2.ini');
          text = util.utf8Decode(iniBytes);
        }
        result = medibangIni.parseIni(text, files, name);
        if (setWarnings.length) {
          result.warnings = setWarnings.concat(result.warnings || []);
        }
      } else if (kind === 'painterlib') {
        result = painterlib.parseLibrary(bytes, name);
      } else if (kind === 'sai2tool') {
        result = sai2read.parseToolnrm(bytes);
      } else if (kind === 'sai2pack') {
        result = sai2read.parsePack(bytes, name);
      } else if (kind === 'sai2ini') {
        result = sai2read.parseBrushIni(bytes, name);
      } else if (kind === 'kbundle') {
        result = parseKritaBundle(name, bytes);
      } else if (kind === 'procreate') {
        result = decoded || procreate.parse(bytes, name, opts);
        if (!result.brushes.length && /\.brushlibrary$/i.test(name)) throw new Error(unknownLibrary);
      } else if (kind === 'kpp') {
        result = krita.parseKpp(bytes, name);
      } else if (kind === 'gbr') {
        result = gimp.applyToolPreset(gimp.parseGbr(bytes, name), opts && opts.gimpTool);
      } else if (kind === 'gih') {
        result = gimp.applyToolPreset(gimp.parseGih(bytes, name), opts && opts.gimpTool);
      } else if (kind === 'gdyn') {
        result = gimp.parseGdyn(bytes);
        result.brushes.forEach(b => { b._rawBrushState = util.brushFingerprint(b); });
      } else if (kind === 'bs') {
        result = medibang.parseScript(bytes, name);
      } else if (kind === 'myb') {
        result = mypaint.parseMyb(bytes, name);
      } else if (kind === 'ibispaint') {
        result = ibispaint.parseIpv(bytes, name);
      } else if (kind === 'painter') {
        if (zip.isZip(bytes)) {
          result = painterlib.parseLibrary(bytes, name);
        } else {
          result = painterlib.isDefinition(bytes) ? painterlib.parseDefinition(bytes, name) : genericBrush.parsePainter(bytes, name);
        }
      } else if (kind === 'gobrush') {
        result = gobrush.parse(bytes, name);
      } else if (kind === 'prbr') {
        /* 第164轮：补上「转出 → 转入」闭环，reader 本来就在 core/infpainter.js。 */
        result = infpainter.parsePrbr(bytes, name);
        result.brushes = (result.brushes || []).map(b => Object.assign({}, b, { source: 'prbr' }));
      } else if (kind === 'mdp') {
        result = medibang.parseMdp(bytes, name);
        result.brushes = (result.brushes || []).map(function (b) {
          const native = Object.assign({}, b, { source: 'mdp' });
          native._rawBrushState = util.brushFingerprint(native);
          return native;
        });
      } else if (kind === 'mdpzip') {
        result = genericBrush.parseMdp(bytes, name);
        result.brushes = (result.brushes || []).map(b => Object.assign({}, b, { source: 'mdpzip' }));
      } else if (kind === 'mtd') {
        result = parseMtd(name, bytes, opts);
      } else if (kind === 'sut') {
        // Prefer a decrypted companion dump when it exists next to the .sut:
        // <dir>/_decrypted/<basename>/<name>.params.json + real material tips.
        const original = csp.parseSut(bytes, name, opts);
        const companionOptions = { currentVariantIds: original.brushes.map(b => b._rawSutVariantId) };
        let companion, decryptedDir = null;
        if (isNode && opts && opts.path) decryptedDir = csp.findDecryptedFor(opts.path);
        try {
          if (decryptedDir) {
            companion = csp.parseDecrypted(decryptedDir, companionOptions);
          } else if (opts && opts.decrypted && opts.decrypted.json) {
            // Desktop renderer sends the decrypted dump via IPC (params + base64 tips).
            const dec = opts.decrypted;
            const tips = (dec.tips || []).map(function (b64) {
              if (!b64) return null;
              try {
                const img = png.decode(b64ToBytes(b64));
                return { w: img.width, h: img.height, rgba: png.toMaskRgba(img.rgba) };
              } catch (e) { return null; }
            });
            companion = csp.parseDecryptedAssets(dec.json, tips, (dec.name || name).replace(/\.[^.]+$/, ''), companionOptions);
          }
        } catch (e) {
          // This catch only covers the optional sidecar, not the original SUT.
          if (!original.brushes.length) throw e;
          original.warnings.push('CSP 配套解密素材无法读取，已按原 .sut 导入。');
        }
        if (companion) {
          let used = false;
          // 从伴随文件只补素材，不覆盖原始 SUT 的当前设置、重置关系或笔刷身份。
          for (const b of original.brushes) {
            let asset = b._rawSutVariantId == null ? null :
              companion.brushes.find(p => p._rawSutVariantId === b._rawSutVariantId);
            if (!asset && original.brushes.length === 1 && companion.brushes.length === 1 &&
                companion.brushes[0]._rawSutVariantId == null) asset = companion.brushes[0];
            if (!asset) continue;
            if (asset.tip) { b.tip = asset.tip; used = true; }
            if (b.dualOn && b.dualBrush && asset.dualTip) {
              b.dualTip = asset.dualTip;
              b.dualBrush.tip = asset.dualTip;
              if (b.dualSubBrush) b.dualSubBrush.tip = asset.dualTip;
              used = true;
            }
          }
          if (used) original.warnings.push(...companion.warnings);
          else original.warnings.push('CSP 配套解密素材没有可对应的笔尖，已按原 .sut 导入。');
        }
        result = attachNativeSutGroup(original, bytes, name, opts);
      } else {
        result = decoded || abr.parse(bytes);
        if (kind === 'abr') restoreAbrCompanionGrain(result, opts && opts.abrCompanionPatterns);
        /* 【第266轮】整包透传：记下原始字节与序号，makeAbrPack 在「原封不动」时直接回吐 */
        if (bytes && result && result.brushes && result.brushes.length) {
          const pack = { bytes: opts && opts.ownsAbrInput ? bytes : new Uint8Array(bytes), count: result.brushes.length };
          if (result._abrGroupRuns) {
            pack.groupRuns = result._abrGroupRuns;
            pack.groupCrc = util.crc32(pack.bytes);
          }
          result.brushes.forEach(function (b, i) {
            b._rawAbrPack = pack;
            b._rawAbrIndex = i;
            /* 【第270轮】基线必须在这里（解析收尾处）就记下。
               以前只在 makeAbrPack 里「首次遇到时懒初始化」，而那时拿到的是**已经被用户改过**
               的指纹 —— 于是「打开 .abr → 改尺寸 → 导出」判定成「没动过」，直接回吐原始字节，
               用户的修改被整段吞掉（实测 control.abr 第0支 10px 改 15px，导出后回读还是 10px、
               输出与源文件逐字节相同）。基线放在 parseFile 收尾处，才能反映「用户动没动」。 */
            b._rawAbrBase = b._rawBrushState || util.brushFingerprint(b);
          });
        }
      }
      const out = { kind, kindLabel: extLabel(kind), brushes: result.brushes, warnings: result.warnings || [] };
      /* 【第189轮】散布 pipe（sel0:random 多 cell）里 cell 数 ≠ 笔刷数，透传这个标记，
         上层才不会把「4 个偏移副本」当成「4 支笔刷」。 */
      if (result.scatterPipe) out.scatterPipe = true;
      if (result.gihPipe) out.gihPipe = result.gihPipe;
      if (result.pressurePipe) out.pressurePipe = true;
      if (result.directionPipe) out.directionPipe = true;
      if (result.bruGroups) out.bruGroups = result.bruGroups;
      // Procreate .brushset 的组名（brushset.plist 的 name）：导出时原样写回，避免退回第一支笔刷名
      if (result.name !== undefined) out.name = result.name;
      return out;
    }

    // 预览只携带笔尖覆盖率。独立的小缓冲区可以从 Worker 转移，原图留给最终转换。
    function previewBrush(brush) {
      const out = {};
      for (const key of ['name', 'source', 'tipSource', 'roundness', 'sizePx', 'spacingPct', 'angle', 'opacity', 'pressureSize',
        'pressure', 'minSizeRatio', 'scatterOn', 'scatterPct', 'scatterCount', 'sizeJitterPct', 'angleJitterDeg']) {
        if (brush[key] !== undefined) out[key] = brush[key];
      }
      const tip = brush.tip;
      if (!tip || !(tip.w > 0 && tip.h > 0) || !(tip.rgba || tip.data)) return out;
      const coverage = procreate.bruCoverage(brush, tip);
      const gray8 = !tip.rgba && tip.data ? util.tipGray8(tip) : null;
      if (!coverage && !tip.rgba && !gray8) return out;
      const scale = Math.max(1, Math.ceil(Math.max(tip.w, tip.h) / 128));
      const w = Math.max(1, Math.floor(tip.w / scale)), h = Math.max(1, Math.floor(tip.h / scale));
      const data = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * tip.w + x) * scale;
          data[y * w + x] = coverage ? coverage(4 * i) : tip.rgba ? tip.rgba[4 * i + 3] : gray8[i];
        }
      }
      out.tip = { w, h, data, bpp: 1, previewWidth:tip.w, previewHeight:tip.h };
      return out;
    }

    async function parseFileAsync(name, bytes, opts) {
      opts = opts || {};
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
      const kind = detect(name, bytes);
      let shown = 0;
      const onBrush = opts.onPreview ? function (brush, index, count) {
        if (count === 1 || shown >= 60) return;
        shown++;
        opts.onPreview(previewBrush(brush), index, count);
      } : undefined;
      let decoded;
      if (kind === 'abr') {
        decoded = await abr.parseAsync(bytes, { onBrush, onProgress: opts.onProgress, shouldCancel: opts.shouldCancel });
      } else if (kind === 'procreate') {
        decoded = await procreate.parseAsync(bytes, name, Object.assign({}, opts, { onBrush }));
      } else if (kind === 'bru') {
        const steps = bru.parseBruSteps(bytes);
        let deadline = 0;
        let step = steps.next();
        while (!step.done) {
          const { brush, index, count } = step.value;
          if (onBrush) onBrush(brush, index, count);
          if (count !== 1 && Date.now() >= deadline) {
            if (opts.onProgress) opts.onProgress(count ? Math.min(1, index / count) : 0, '解析画世界笔刷 ' + index);
            await new Promise(resolve => setTimeout(resolve, 0));
            deadline = Date.now() + 12;
          }
          if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
          step = steps.next();
        }
        decoded = step.value;
      }
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
      return parseDetected(name, bytes, opts, kind, decoded);
    }

    async function detectZipBlob(name, zentries) {
      const lower = (name || '').toLowerCase();
      if (!Array.isArray(zentries) || !zentries.length) return null;
      const safe = fn => { try { return !!fn(); } catch (e) { return false; } };
      if (zentries.some(e => !isIgnoredArchiveMember(e) && /^brush2\.ini$/i.test(normalizeEntryPath(e.name).replace(/^.*\//, '')))) return 'mbini_set';
      if (zentries.some(e => /(?:^|\/)(?:custool|settings2\.ssd)$/i.test(e.name))) return 'sai2settings';
      if (zentries.some(e => /(?:^|\/)(?:init\/brushf\/|brushtex\/|blotmap\/|brushform\/|elemap\/|scatter\/)/i.test(e.name))) return 'sai2pack';
      if (zentries.some(e => /^paintoppresets\/[^/]+\.kpp$/i.test(e.name))) return 'kbundle';
      const bundleMime = zentries.find(e => !e.dir && e.name === 'mimetype' && e.size <= 128);
      if (bundleMime && typeof bundleMime.readData === 'function') {
        try {
          if (util.utf8Decode(await bundleMime.readData()).trim() === 'application/x-krita-resourcebundle') return 'kbundle';
        } catch (e) { /* ignore */ }
      }
      if (lower.endsWith('.mtd')) return 'mtd';
      if (lower.endsWith('.brushlibrary') && zentries.some(e => !e.dir && /\.brush$/i.test(e.name))) {
        return safe(() => procreate.folderLibraryMembers(zentries)) ? 'procreate' : null;
      }
      if (isProcreateArchiveEntries(zentries)) return 'procreate';
      if (zentries.some(e => !e.dir && /\.(brush|brushset)$/i.test(e.name))) return null;
      if (lower.endsWith('.gobrush') || lower.endsWith('.gobrushes')) return 'gobrush';
      const libraries = zentries.filter(e => !isIgnoredArchiveMember(e) && /\.(brushlibrary|brushcategory)$/i.test(e.name));
      if (libraries.length) {
        if (libraries.length !== 1 || (Number(libraries[0].size) || 0) > 16 * 1024 * 1024) return null;
        try {
          const innerBytes = typeof libraries[0].readData === 'function'
            ? await libraries[0].readData()
            : (typeof libraries[0].data === 'function' ? libraries[0].data() : null);
          if (innerBytes && zip.isZip(innerBytes) && painterLibraryEntries(zip.read(innerBytes))) return 'painter';
        } catch (e) { /* ignore */ }
        return null;
      }
      if (lower.endsWith('.brushlibrary') || lower.endsWith('.brushcategory')) {
        return (await painterLibraryBlobEntries(zentries)) ? 'painter' : null;
      }
      if (painterlib && await painterLibraryBlobEntries(zentries)) return 'painter';
      if (lower.endsWith('.prbr')) return 'prbr';
      if (lower.endsWith('.mdp')) return 'mdpzip';
      return null;
    }

    async function parseBlobAsync(name, blob, kind, opts) {
      opts = opts || {};
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
      let shown = 0;
      const onBrush = opts.onPreview ? function (brush, index, count) {
        if (count === 1 || shown >= 60) return;
        shown++;
        opts.onPreview(previewBrush(brush), index, count);
      } : undefined;
      let decoded;
      if (kind === 'procreate') {
        decoded = await procreate.parseBlobAsync(blob, name, Object.assign({}, opts, { onBrush }));
      } else if (kind === 'abr') {
        decoded = await abr.parseBlobAsync(blob, Object.assign({}, opts, { onBrush }));
      } else if (kind === 'bru') {
        decoded = await bru.parseBlobAsync(blob, Object.assign({}, opts, { onBrush }));
      } else {
        throw new Error('该格式暂不支持流式 Blob 解析: ' + kind);
      }
      if (opts.shouldCancel && opts.shouldCancel()) throw new Error('已停止本次导入');
      return parseDetected(name, null, opts, kind, decoded);
    }
    function bytesToB64(bytes) {
      if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin);
    }

    /**
     * Expand a ZIP that is not itself a brush file into a list of brush files.
     * Also supports a bundled CSP decrypted dump: `_decrypted/<name>/<name>.params.json`
     * + `tips/*.png` is matched to a sibling .sut (or exported as its own brush when
     * no .sut is present). Returns { files: [{name, bytes, kind, decrypted?}], skipped, failed, warnings }.
     */
    // A ZIP may contain a Photoshop export and the independent PAT that its
    // Txtr.Idnt refers to. Keep the original ABR bytes for passthrough; hand
    // verified material records to its normal sync/async parse finalizer.
    function parseCompanionPat(bytes, budget) {
      if (bytes.length < 10 || util.ascii(bytes, 0, 4) !== '8BPT' || util.u16(bytes, 4) !== 1) return null;
      const count = util.u32(bytes, 6);
      if (!count || count > 256) return null;
      const records = [];
      let offset = 10;
      for (let index = 0; index < count; index++) {
        if (offset + 16 > bytes.length || util.u32(bytes, offset) !== 1) return null;
        const mode = util.u32(bytes, offset + 4);
        if (mode !== 1 && mode !== 2 && mode !== 3) return null;
        const h = util.u16(bytes, offset + 8), w = util.u16(bytes, offset + 10);
        const units = util.u32(bytes, offset + 12);
        if (!w || !h || units > 4096) return null;
        let at = offset + 16 + 2 * units;
        if (at >= bytes.length) return null;
        at += 1 + bytes[at] + (mode === 2 ? 772 : 0);
        if (at + 8 > bytes.length || util.u32(bytes, at) !== 3) return null;
        const len = util.u32(bytes, at + 4), end = at + 8 + len;
        if (len < 20 || end > bytes.length) return null;
        const area = w * h;
        if (area > budget.pixels) { budget.limited = true; return null; }
        budget.pixels -= area;
        // PAT has no per-record length prefix; ABR's validated reader checks
        // channel bounds, bit depth and PackBits rather than accepting zero fill.
        const record = new Uint8Array((end - offset + 7) & ~3);
        new DataView(record.buffer).setUint32(0, end - offset);
        record.set(bytes.subarray(offset, end), 4);
        const found = abr.splitPatternBlock(record)[0];
        const gray = found?.planes?.gray;
        if (!gray || gray.length !== area) return null;
        if (found.id) records.push({id:found.id, name:found.name, w, h,
          gray, data:record, depth:found.planes.planes?.[0]?.depth || 8});
        offset = end;
      }
      // Photoshop and our own PAT writer can append this preset hierarchy.
      const trailing = bytes.length - offset;
      if (trailing) {
        if (trailing < 12 || util.ascii(bytes, offset, 8) !== '8BIMphry') return null;
        const edge = offset + 12 + util.u32(bytes, offset + 8);
        if (edge !== bytes.length && (edge + 1 !== bytes.length || bytes[edge] !== 0)) return null;
      }
      return records;
    }

    function bindZipCompanionPats(members, warnings) {
      const directories = new Map();
      for (const member of members) {
        const kind = member.kind;
        if (kind !== 'pat' && kind !== 'abr') continue;
        const name = member.name.replace(/\\/g, '/'), dir = name.slice(0, name.lastIndexOf('/') + 1);
        if (!directories.has(dir)) directories.set(dir, {abr:[], pat:[]});
        directories.get(dir)[kind].push(member);
      }
      let pixelsLeft = 64 * 1024 * 1024;
      let bytesLeft = 128 * 1024 * 1024;
      for (const [dirName, dir] of directories) {
        if (!dir.abr.length || !dir.pat.length) continue;
        const bytes = dir.pat.reduce((total, f) => total + f.bytes.length, 0);
        if (bytes > bytesLeft) {
          if (Array.isArray(warnings)) {
            warnings.push('目录 ' + (dirName || '根目录') + ' 的配套 PAT 体积超出自动绑定预算，已跳过该目录的自动纹理匹配');
          }
          continue;
        }
        const dirBudget = { pixels: pixelsLeft, limited: false };
        const candidates = new Map();
        for (const pat of dir.pat) {
          const entries = parseCompanionPat(pat.bytes, dirBudget);
          if (dirBudget.limited) break; // do not bind a partially indexed directory
          if (!entries) continue;
          for (const entry of entries) {
            if (!candidates.has(entry.id)) candidates.set(entry.id, entry);
            else {
              const previous = candidates.get(entry.id);
              if (previous && (previous.data.length !== entry.data.length ||
                  previous.data.some((value, index) => value !== entry.data[index]))) candidates.set(entry.id, null);
            }
          }
        }
        if (dirBudget.limited) {
          if (Array.isArray(warnings)) {
            warnings.push('目录 ' + (dirName || '根目录') + ' 的配套 PAT 像素总数超出自动绑定预算，已跳过该目录的自动纹理匹配');
          }
          continue;
        }
        pixelsLeft = dirBudget.pixels;
        bytesLeft -= bytes;
        if (candidates.size) for (const member of dir.abr) member.abrCompanionPatterns = candidates;
      }
    }

    function restoreAbrCompanionGrain(result, candidates) {
      if (!candidates || typeof candidates.get !== 'function') return;
      let used = 0, conflict = 0;
      for (const b of result.brushes) {
        if (b.source !== 'abr' || !b.hasTexture || b._patternPixels || !b.textureId) continue;
        const m = candidates.get(b.textureId);
        if (m === null) { conflict++; continue; }
        if (!m || m.id !== b.textureId || !m.gray || m.gray.length !== m.w * m.h) continue;
        b._patternPixels = {w:m.w, h:m.h, mode:1, data:m.gray};
        b._patternRecord = {id:m.id, name:m.name, w:m.w, h:m.h, data:m.data};
        b._patternDepth = m.depth;
        used++;
      }
      if (used) result.warnings.unshift('已按原图案 ID 从压缩包同目录的配套 PAT 补齐 ' + used + ' 支笔刷的纹理；PAT 仍可单独选作笔尖。');
      if (conflict) result.warnings.unshift('同目录 PAT 的图案 ID 有冲突，未为 ' + conflict + ' 支笔刷猜测纹理。');
    }

    /* 跨记录自动匹配 ABR 与 PAT（支持同时拖入、分批追加导入与 ZIP 展开后的散装 PAT）。
       不因大尺寸多图 PAT（如 31×2000×2000）触发小预算而整包放弃；优先按 UUID 匹配，次选无冲突名称。 */
    function matchCompanionPatterns(abrRecords, patRecords) {
      const wantedIds = new Set(), wantedNames = new Set();
      for (const ar of (abrRecords || [])) {
        for (const b of (ar && ar.brushes || [])) {
          if (!b || b.source !== 'abr' || !b.hasTexture) continue;
          if (b.textureId) wantedIds.add(b.textureId);
          if (b.textureName) wantedNames.add(String(b.textureName).trim().toLowerCase());
        }
      }
      if (!wantedIds.size && !wantedNames.size) {
        return { matchedBrushes: 0, linkedBrushes: 0, conflicts: 0, matchedPats: [], touchedAbrs: [] };
      }
      const reader = isNode ? require('./patRead.js') : root.BC.patRead;
      const byId = new Map(), byName = new Map();
      for (const pr of (patRecords || [])) {
        if (!pr || !pr.bytes) continue;
        // 优先使用无 16M 像素硬上限的 patRead 解析，确保 2000x2000×31 等大 PAT 也能完整索引
        let entries = null;
        if (reader && typeof reader.readPat === 'function') {
          try {
            const list = reader.readPat(pr.bytes,{verifyCompanion:true});
            if (Array.isArray(list) && list.length) {
              entries = list.map(p => ({ id: p.id, name: p.name, w: p.width, h: p.height, gray: p.gray, data: null, depth: 8, complete8: p.complete8 }));
            }
          } catch (e) { entries = null; }
        }
        if (!entries) {
          const budget = { pixels: 256 * 1024 * 1024, limited: false };
          entries = parseCompanionPat(pr.bytes, budget);
        }
        if (!entries || !entries.length) continue;
        for (const entry of entries) {
          const nm = String(entry.name || '').trim().toLowerCase();
          if (!wantedIds.has(entry.id) && !(nm && wantedNames.has(nm))) continue;
          const recEntry = { entry, patRecord: pr };
          const sameGray = (a, b) => a && b && a.w === b.w && a.h === b.h && a.gray && b.gray &&
            a.gray.length === b.gray.length && a.gray.every((v, idx) => v === b.gray[idx]);
          if (entry.id) {
            if (!byId.has(entry.id)) byId.set(entry.id, recEntry);
            else {
              const prev = byId.get(entry.id);
              if (prev && !sameGray(prev.entry, entry)) byId.set(entry.id, null);
              else if (prev && !entry.complete8) prev.entry.complete8 = false;
            }
          }
          if (nm) {
            if (!byName.has(nm)) byName.set(nm, recEntry);
            else {
              const prev = byName.get(nm);
              if (prev && !sameGray(prev.entry, entry)) byName.set(nm, null);
            }
          }
        }
      }
      let matchedBrushes = 0, linkedBrushes = 0, conflicts = 0;
      const matchedPats = new Set(), touchedAbrs = new Set();
      for (const ar of (abrRecords || [])) {
        if (!ar || !Array.isArray(ar.brushes)) continue;
        let arMatched = 0;
        for (const b of ar.brushes) {
          if (!b || b.source !== 'abr' || !b.hasTexture) continue;
          let hit = b.textureId ? byId.get(b.textureId) : undefined;
          if (hit === null) {
            // A later batch can introduce an ID collision. Keep user edits
            // and existing pixels, but no longer attest to their origin.
            delete b._abrCompanionTile;
            conflicts++;
            continue;
          }
          if (!hit && b.textureName) {
            const nm = String(b.textureName).trim().toLowerCase();
            const nameHit = nm ? byName.get(nm) : undefined;
            if (nameHit === null) { conflicts++; continue; }
            hit = nameHit;
          }
          if (!hit || !hit.entry || !hit.entry.gray || hit.entry.gray.length !== hit.entry.w * hit.entry.h) continue;
          matchedPats.add(hit.patRecord);
          linkedBrushes++;
          // Count an already supplied or edited image as linked without
          // overwriting it or giving the companion higher lookup priority.
          if (b._patternPixels || b._grainRgba?.rgba?.length || b.grain?.rgba?.length) continue;
          const m = hit.entry;
          b._patternPixels = { w: m.w, h: m.h, mode: 1, data: m.gray };
          if (m.data) b._patternRecord = { id: m.id, name: m.name, w: m.w, h: m.h, data: m.data };
          b._patternDepth = m.depth || 8;
          // A manually added companion has no length-prefixed ABR record.
          // Retain a small check, not the complete PAT or a second tile.
          // Name-only matches can supply pixels, never the original scale.
          if (m.complete8 && m.id && m.id === b.textureId && m.id === b._rawNormalized?.textureId &&
              m.w === m.h && m.w >= 64 && m.w <= 2048 &&
              (b.abrTextureCoverage === false || (b.abrTextureCoverage === true &&
                b.textureBlendMode === 'Mltp' && !b.dualOn))) {
            if (!m.tileHash) m.tileHash = util.md5(m.gray);
            b._abrCompanionTile = {id:m.id, side:m.w, pixels:m.tileHash};
          }
          matchedBrushes++;
          arMatched++;
          touchedAbrs.add(ar);
        }
        if (arMatched && Array.isArray(ar.warnings)) {
          const msg = '已自动从配套 PAT 补齐 ' + arMatched + ' 支 ABR 笔刷的纹理。';
          if (!ar.warnings.includes(msg)) ar.warnings.unshift(msg);
        }
      }
      return { matchedBrushes, linkedBrushes, conflicts, matchedPats: Array.from(matchedPats), touchedAbrs: Array.from(touchedAbrs) };
    }

    /* 把用户散装拖入的多文件笔刷自动合并为标准包（如 Procreate 散装 Brush.archive+Shape/Grain、
       SAI2 散装 .ini+.bmp/toolnrm、Krita 散装 .kpp+.pat/.gbr），其它普通文件原样保留。 */
    function mergeLooseSplitFiles(rawItems) {
      const list = Array.isArray(rawItems) ? rawItems : [];
      if (list.length < 2) return { items: list, mergedNotes: [] };
      const consumed = new Set(), out = [], mergedNotes = [];
      const byDir = new Map();
      list.forEach((it, idx) => {
        if (!it || !it.bytes) return;
        const dir = String(it.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (!byDir.has(dir)) byDir.set(dir, []);
        byDir.get(dir).push({ it, idx, lower: String(it.name || '').toLowerCase() });
      });

      // 1) Procreate 散装解包文件：同目录含 Brush.archive + Shape/Grain 图片
      for (const [dir, group] of byDir) {
        const hasArchive = group.some(x => x.lower === 'brush.archive');
        if (!hasArchive) continue;
        const parts = group.filter(x => x.lower === 'brush.archive' || /^(shape|grain)\.(png|jpg|jpeg)$/.test(x.lower) || x.lower === 'thumbnail.png');
        if (parts.length < 2) continue;
        const entries = parts.map(x => ({
          name: x.lower === 'thumbnail.png' ? 'QuickLook/Thumbnail.png' : x.it.name,
          data: x.it.bytes
        }));
        const zipBytes = zip.write(entries);
        const packName = (dir ? dir.split('/').pop() : 'Procreate合并笔刷') + '.brush';
        parts.forEach(x => consumed.add(x.idx));
        out.push({ name: packName, bytes: zipBytes, relDir: dir, mergedKind: 'procreate' });
        mergedNotes.push('已自动合并 Procreate 散装文件为 ' + packName);
      }

      // 2) SAI2 散装多文件：按相关目录/根目录分组，经内容验证配置 + 资产白名单才合并
      const safe = fn => { try { return !!fn(); } catch (e) { return false; } };
      const saiAssetDirRe = /(?:^|\/)(?:brushtex|blotmap|brushform|elemap|scatter|papertex|bristle|brshape|init(?:\/brushf)?)(?:\/|$)/i;
      const saiGroupRootOf = (dir) => {
        if (!dir) return '';
        const stripped = dir.replace(/(?:^|\/)(?:saiv2\/settings\/)?(?:init(?:\/brushf)?|brushtex|blotmap|brushform|elemap|scatter|papertex|bristle|brshape)(?:\/.*)?$/i, '');
        return stripped.replace(/\/+$/, '');
      };
      const saiGroups = new Map();
      const pushSaiCandidate = (groupRoot, cand) => {
        if (!saiGroups.has(groupRoot)) saiGroups.set(groupRoot, []);
        saiGroups.get(groupRoot).push(cand);
      };
      list.forEach((it, idx) => {
        if (consumed.has(idx) || !it || !it.bytes) return;
        const lower = String(it.name || '').toLowerCase();
        const dir = String(it.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        const rel = (dir ? dir + '/' : '') + it.name;
        const relLower = rel.toLowerCase();
        const groupRoot = saiGroupRootOf(dir);
        const inSaiDir = saiAssetDirRe.test(dir);
        const isMbIni = !!(medibangIni && safe(() => medibangIni.isIni(it.bytes)));
        const isSaiIni = /\.ini$/i.test(lower) && !isMbIni && !!(sai2read && safe(() => sai2read.isBrushIni(it.bytes)));
        const isToolName = /(?:^|\/)(?:toolnrm|sai2参数记录\.txt)$/i.test(relLower) ||
          (/toolnrm/i.test(lower) && !OTHER_BRUSH_EXT_RE.test(lower) && !/\.(?:gbr|gih|gdyn|bs|myb|ipv|prbr|mdp|pat|ini|bmp|png)$/i.test(lower));
        const isSaiTool = isToolName && !!(sai2read && safe(() => sai2read.isToolnrm(it.bytes)));
        const isSaiConf = inSaiDir && /\.conf$/i.test(lower);
        const isSaiBmp = /\.bmp$/i.test(lower);
        const isSaiPng = inSaiDir && /\.png$/i.test(lower);
        if (isSaiIni || isSaiTool || isSaiConf || isSaiBmp || isSaiPng) {
          pushSaiCandidate(groupRoot, {
            it, idx, lower, dir, rel, relLower,
            isConfig: isSaiIni || isSaiTool,
            isIni: isSaiIni,
            isImage: isSaiBmp || isSaiPng
          });
        }
      });
      // 普通目录下与已验证 SAI2 .ini 同名的散装 .png 也归入同组
      list.forEach((it, idx) => {
        if (consumed.has(idx) || !it || !it.bytes) return;
        const lower = String(it.name || '').toLowerCase();
        if (!/\.png$/i.test(lower)) return;
        const dir = String(it.relDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
        if (saiAssetDirRe.test(dir)) return;
        const groupRoot = saiGroupRootOf(dir);
        const grp = saiGroups.get(groupRoot);
        if (!grp) return;
        const stem = lower.replace(/\.png$/i, '');
        if (!grp.some(x => x.isIni && x.dir === dir && x.lower === stem + '.ini')) return;
        const rel = (dir ? dir + '/' : '') + it.name;
        grp.push({ it, idx, lower, dir, rel, relLower: rel.toLowerCase(), isConfig: false, isIni: false, isImage: true });
      });
      for (const [groupRoot, grp] of saiGroups) {
        const hasSaiConfig = grp.some(x => x.isConfig);
        const hasSaiImage = grp.some(x => x.isImage);
        if (!hasSaiConfig || !hasSaiImage) continue;
        const flatIniStems = new Set(grp.filter(x => x.isIni && !x.rel.includes('/')).map(x => x.lower.replace(/\.ini$/i, '')));
        const entries = [];
        for (const x of grp) {
          let entryPath = x.rel.replace(/^\/+/, '');
          if (!entryPath.includes('/')) {
            const stem = x.lower.replace(/\.(?:ini|bmp|png)$/i, '');
            if (x.isIni && grp.some(y => y.isImage && !y.rel.includes('/') && y.lower.replace(/\.(?:bmp|png)$/i, '') === stem)) {
              entryPath = 'scatter/' + x.it.name;
            } else if (x.isImage && flatIniStems.has(stem)) {
              entryPath = 'scatter/' + x.it.name;
            } else if (/\.ini$/i.test(x.lower)) {
              entryPath = 'init/brushf/' + x.it.name;
            } else if (/\.bmp$/i.test(x.lower)) {
              entryPath = 'brushtex/' + x.it.name;
            }
          }
          entries.push({ name: entryPath, data: x.it.bytes });
          consumed.add(x.idx);
        }
        const saiZip = zip.write(entries);
        const packName = groupRoot ? groupRoot.split('/').pop() + '_SAI2_自动合并笔刷.zip' : 'SAI2_自动合并笔刷.zip';
        out.push({ name: packName, bytes: saiZip, relDir: groupRoot, mergedKind: 'sai2' });
        mergedNotes.push('已自动合并 ' + grp.length + ' 个 SAI2 散装笔刷/纹理文件');
      }

      // 3) 只合并同目录或标准 Krita 资源目录里被预设明确引用的文件。
      for (const [dir, group] of byDir) {
        const presets = group.filter(x => !consumed.has(x.idx) && /\.kpp$/.test(x.lower));
        if (!presets.length) continue;
        const rootDir = dir.replace(/(^|\/)paintoppresets$/i, '');
        const resources = new Map();
        function index(items, role) {
          for (const x of items || []) {
            if (consumed.has(x.idx) || !/\.(pat|gbr|gih|png)$/.test(x.lower)) continue;
            const key = role + '/' + x.it.name;
            resources.set(key, resources.has(key) ? null : x);
          }
        }
        index(group, 'brushes');
        index(group, 'patterns');
        for (const role of ['brushes', 'patterns']) {
          index(byDir.get(rootDir ? rootDir + '/' + role : role), role);
        }
        if (!resources.size) continue;
        const linked = new Map(), kritaKpp = [];
        function link(role, name) {
          const key = role + '/' + name.replace(/\\/g, '/').split('/').pop();
          const x = resources.get(key);
          if (!x) return false;
          linked.set(key, x);
          return true;
        }
        for (const x of presets) {
          let refs;
          try { refs = krita.looseReferences(x.it.bytes); }
          catch (_) { continue; } // 交回普通导入路径显示解析错误
          let found = false;
          for (const name of refs.tips) if (link('brushes', name)) found = true;
          if (refs.pattern && link('patterns', refs.pattern)) found = true;
          if (found) kritaKpp.push(x);
        }
        if (!linked.size) continue;
        const entries = [{ name: 'mimetype', data: util.utf8Encode('application/x-krita-resourcebundle') }];
        const manifestItems = [];
        for (const x of kritaKpp) {
          const p = 'paintoppresets/' + x.it.name;
          entries.push({ name: p, data: x.it.bytes });
          manifestItems.push('<manifest:file-entry manifest:media-type="paintoppresets" manifest:full-path="' + p.replace(/"/g, '&quot;') + '"/>');
          consumed.add(x.idx);
        }
        for (const [p, x] of linked) {
          const dirName = p.split('/')[0];
          entries.push({ name: p, data: x.it.bytes });
          manifestItems.push('<manifest:file-entry manifest:media-type="' + dirName + '" manifest:full-path="' + p.replace(/"/g, '&quot;') + '"/>');
          consumed.add(x.idx);
        }
        const manifestXml = '<?xml version="1.0" encoding="UTF-8"?><manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0">' +
          '<manifest:file-entry manifest:media-type="application/x-krita-resourcebundle" manifest:full-path="/"/>' +
          manifestItems.join('') + '</manifest:manifest>';
        entries.push({ name: 'META-INF/manifest.xml', data: util.utf8Encode(manifestXml) });
        const bundleBytes = zip.write(entries);
        out.push({ name: 'Krita_自动合并笔刷.bundle', bytes: bundleBytes, relDir: dir, mergedKind: 'krita' });
        mergedNotes.push('已自动合并 ' + kritaKpp.length + ' 个 Krita 预设与 ' + linked.size + ' 个配套素材');
      }

      const paired = new Map();
      for (const group of byDir.values()) {
        const loose = group.filter(x => !consumed.has(x.idx)).map(x => ({...x, name:x.lower}));
        gimp.pairTools(loose, (tip, tool) => {
          paired.set(tip.idx, tool.it.bytes);
          consumed.add(tool.idx);
        });
      }
      if (paired.size) mergedNotes.push('已配对 ' + paired.size + ' 份 GIMP 工具预设，读取时将核对笔尖名称');
      list.forEach((it, idx) => {
        if (!consumed.has(idx)) out.push(paired.has(idx) ? {...it, gimpTool:paired.get(idx)} : it);
      });
      return { items: out, mergedNotes };
    }

    const MAX_ARCHIVE_DEPTH = 3;
    const DEFAULT_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;
    const DEFAULT_ARCHIVE_MAX_FILES = 20000;

    function formatBudgetSize(bytes) {
      if (bytes >= 1024 * 1024) return Math.round(bytes / (1024 * 1024)) + 'MB';
      if (bytes >= 1024) return Math.round(bytes / 1024) + 'KB';
      return bytes + 'B';
    }

    function expandArchive(zipName, bytes, depth, budget) {
      depth = depth || 0;
      if (!budget || typeof budget !== 'object') {
        budget = { bytes: 0, maxBytes: DEFAULT_ARCHIVE_MAX_BYTES, files: 0, maxFiles: DEFAULT_ARCHIVE_MAX_FILES };
      } else {
        if (!(budget.bytes >= 0)) budget.bytes = 0;
        if (!(budget.maxBytes > 0)) budget.maxBytes = DEFAULT_ARCHIVE_MAX_BYTES;
        if (!(budget.files >= 0)) budget.files = 0;
        if (!(budget.maxFiles > 0)) budget.maxFiles = DEFAULT_ARCHIVE_MAX_FILES;
      }
      const warnings = [];
      const files = [], direct = [];
      const archiveScope = {}; // 每次解包独立，嵌套 ZIP 也保留各自的来源
      const skipped = [], failed = [];
      const failure = (name, error) => failed.push({name, error: String(error && error.message || error || '无法读取此成员')});
      if (depth > MAX_ARCHIVE_DEPTH) return { files, skipped, failed, warnings: ['压缩包嵌套过深，已停止: ' + zipName] };
      let entries;
      try {
        entries = zip.read(bytes);
      } catch (e) {
        throw new Error('无法解压：' + e.message);
      }
      if (entries.length > Math.max(budget.maxFiles * 4, 200000)) throw new Error('压缩包条目过多');

      const takeFileSlot = () => {
        if (budget.files >= budget.maxFiles) {
          budget.fileLimitHit = true;
          return false;
        }
        budget.files++;
        return true;
      };
      const readWithinBudget = (entry) => {
        const est = Number(entry.size) || 0;
        if (est > budget.maxBytes - budget.bytes) {
          budget.byteLimitHit = true;
          return { limited: true, data: null };
        }
        const data = entry.data();
        const actual = data ? data.length : 0;
        if (actual > budget.maxBytes - budget.bytes) {
          budget.byteLimitHit = true;
          return { limited: true, data: null };
        }
        budget.bytes += actual;
        return { limited: false, data };
      };
      const normRelFile = f => String(f || '').replace(/\\/g, '/').replace(/^\/+/, '');

      // ---- pre-scan CSP decrypted dumps ----
      const groups = new Map(), invalidSidecars = new Set();
      for (const entry of entries) {
        if (budget.byteLimitHit || budget.fileLimitHit) break;
        if (isIgnoredArchiveMember(entry)) continue;
        const norm = normalizeEntryPath(entry.name);
        if (!/\.params\.json$/i.test(norm)) continue;
        const parts = norm.split('/');
        const idx = parts.lastIndexOf('_decrypted');
        if (idx < 0) continue;
        const leaf = parts[idx + 1];
        if (!leaf || idx + 2 >= parts.length) continue;
        if (!takeFileSlot()) break;
        const groupRoot = parts.slice(0, idx + 2).join('/'); // .../_decrypted/<name>
        let data, meta;
        try {
          const readRes = readWithinBudget(entry);
          if (readRes.limited) break;
          data = readRes.data;
          meta = JSON.parse(util.utf8Decode(data));
          if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new Error('CSP 配套参数不是有效的对象');
        } catch (e) {
          invalidSidecars.add(entry);
          failure(entry.name, e);
          continue;
        }
        const wantedFiles = new Set();
        const mats = Array.isArray(meta.materials) ? meta.materials : [];
        for (const m of mats) {
          const prev = m && m.previews && m.previews[0];
          if (!prev || !prev.file) continue;
          const f = normRelFile(prev.file);
          if (f) wantedFiles.add(f);
        }
        const metaSut = typeof meta.sut === 'string' ? meta.sut.replace(/\\/g, '/').split('/').pop().toLowerCase() : '';
        const names = new Set([leaf.toLowerCase()]);
        if (/\.sut$/.test(metaSut)) names.add(metaSut.slice(0, -4));
        groups.set(groupRoot, { jsonBytes: data, tipsByName: new Map(), wantedFiles, meta,
          directory: parts.slice(0, idx).join('/'), leaf, names });
      }
      if (groups.size && !budget.byteLimitHit && !budget.fileLimitHit) {
        for (const entry of entries) {
          if (budget.byteLimitHit || budget.fileLimitHit) break;
          if (isIgnoredArchiveMember(entry)) continue;
          const norm = normalizeEntryPath(entry.name);
          for (const [groupRoot, grp] of groups) {
            if (!norm.startsWith(groupRoot + '/')) continue;
            const rel = norm.slice(groupRoot.length + 1);
            if (!grp.wantedFiles.has(rel)) break;
            if (!takeFileSlot()) break;
            let data;
            try {
              const readRes = readWithinBudget(entry);
              if (readRes.limited) break;
              data = readRes.data;
            } catch (e) {
              warnings.push('CSP 配套笔尖解压失败（' + entry.name + '）：' + (e && e.message || e));
              break;
            }
            grp.tipsByName.set(rel, data);
            break;
          }
        }
      }
      const groupPayload = function (grp) {
        const mats = Array.isArray(grp.meta.materials) ? grp.meta.materials : [];
        const tips = mats.map(function (m) {
          const prev = m && m.previews && m.previews[0];
          if (!prev || !prev.file) return null;
          const f = normRelFile(prev.file);
          const hit = grp.tipsByName.get(f);
          return hit ? bytesToB64(hit) : null;
        });
        return {
          json: grp.jsonBytes,
          tips: tips,
          name: (typeof grp.meta.brush_name === 'string' ? grp.meta.brush_name.trim() : '') || grp.leaf
        };
      };
      const usedGroups = new Set();
      const sutItems = [];
      function bindDecryptedGroups(sameDirectory) {
        const key = (directory, name) => (sameDirectory ? directory + '\0' : '') + name;
        const sutCounts = new Map(), byKey = new Map();
        for (const info of sutItems) {
          if (info.item.decrypted) continue;
          const k = key(info.directory, info.base);
          sutCounts.set(k, (sutCounts.get(k) || 0) + 1);
        }
        for (const group of groups.values()) {
          if (usedGroups.has(group)) continue;
          for (const name of group.names) {
            const k = key(group.directory, name);
            if (byKey.has(k)) byKey.set(k, null);
            else byKey.set(k, group);
          }
        }
        // A sidecar must uniquely name this SUT, and the reverse must also hold.
        // Resolve sibling pairs before a unique cross-directory legacy fallback.
        let ambiguous = false;
        for (const info of sutItems) {
          if (info.item.decrypted) continue;
          const k = key(info.directory, info.base), group = byKey.get(k);
          if (group === undefined) continue;
          if (!group || [...group.names].reduce((n, name) => n + (sutCounts.get(key(group.directory, name)) || 0), 0) !== 1) {
            ambiguous = true;
            continue;
          }
          info.item.decrypted = groupPayload(group);
          usedGroups.add(group);
        }
        return ambiguous;
      }

      const gimpTools = [];
      for (const entry of entries) {
        if (budget.byteLimitHit || budget.fileLimitHit) break;
        if (invalidSidecars.has(entry) || isIgnoredArchiveMember(entry)) continue;
        const norm = normalizeEntryPath(entry.name);
        const lower = norm.toLowerCase();
        // decrypted dump internal files belong to a group, not standalone brushes
        let inGroup = null;
        for (const groupRoot of groups.keys()) {
          if (norm.startsWith(groupRoot + '/')) { inGroup = groupRoot; break; }
        }
        if (inGroup) {
          // handled below via the sut match / virtual entry
          continue;
        }
        if (!takeFileSlot()) break;
        let data;
        try {
          const readRes = readWithinBudget(entry);
          if (readRes.limited) break;
          data = readRes.data;
        } catch (e) {
          failure(entry.name, e);
          continue;
        }
        if (lower.endsWith('.gtp')) {
          gimpTools.push({name:entry.name, bytes:data});
          continue;
        }
        const kind = detect(entry.name, data);
        // A README bundled with sets can mention ".brushlibrary" without
        // containing a preset. Do not change standalone Painter XML handling.
        if (kind === 'painter' && lower.endsWith('.xml') && !painterLibraryXml(data) &&
            (/\.brushlibrary$/i.test(zipName) || entries.some(e => !e.dir && /\.(brush|brushset|brushlibrary)$/i.test(e.name)))) {
          skipped.push(entry.name);
          continue;
        }
        if (kind) {
          const item = { name: entry.name, bytes: data, kind, archiveScope };
          if (kind === 'sut') {
            const parts = norm.split('/');
            const leaf = parts.pop();
            sutItems.push({ item, directory: parts.join('/'), base: leaf.toLowerCase().replace(/\.sut$/, '') });
          }
          files.push(item);
          direct.push(item);
          continue;
        }
        if (zip.isZip(data)) {
          if (depth >= MAX_ARCHIVE_DEPTH) {
            failure(entry.name, '压缩包嵌套过深，未展开这个成员');
            continue;
          }
          // The outer directory was readable. An invalid child archive is
          // not a reason to discard its intact siblings.
          try {
            const inner = expandArchive(entry.name, data, depth + 1, budget);
            const childPath = entry.name + ' / ';
            inner.files.forEach(f => files.push({ ...f, name: childPath + f.name }));
            inner.skipped.forEach(s => skipped.push(childPath + s));
            inner.failed.forEach(f => failure(childPath + f.name, f.error));
            inner.warnings.forEach(w => warnings.push(w));
          } catch (e) { failure(entry.name, e); }
          if (budget.byteLimitHit || budget.fileLimitHit) break;
          continue;
        }
        skipped.push(entry.name);
      }

      if (gimpTools.length) {
        const used = new Set();
        gimp.pairTools(direct.concat(gimpTools), (tip, tool) => {
          if (tip.kind !== 'gbr' && tip.kind !== 'gih') return;
          tip.gimpTool = tool.bytes;
          used.add(tool);
        });
        for (const tool of gimpTools) if (!used.has(tool)) skipped.push(tool.name);
        if (used.size < gimpTools.length) warnings.push('部分 GIMP 工具预设没有唯一的同目录同名笔尖，已跳过这些预设。');
      }
      bindZipCompanionPats(direct, warnings);
      bindDecryptedGroups(true);
      if (bindDecryptedGroups(false))
        warnings.push('压缩包里的同名 CSP 笔刷和配套素材无法唯一对应，已分开载入，没有猜测配对。');

      // decrypted dumps without a matching .sut become brushes of their own
      for (const [groupRoot, grp] of groups) {
        if (usedGroups.has(grp)) continue;
        const payload = groupPayload(grp);
        files.push({
          name: groupRoot + '/' + (payload.name || 'csp') + '.params.json',
          bytes: grp.jsonBytes,
          kind: 'csp-decrypted',
          decrypted: payload
        });
      }

      if (budget.byteLimitHit && !budget.byteWarned) {
        budget.byteWarned = true;
        warnings.unshift('压缩包累计解压体积超过上限（' + formatBudgetSize(budget.maxBytes) + '），已安全截断剩余内容');
      }
      if (budget.fileLimitHit && !budget.fileWarned) {
        budget.fileWarned = true;
        warnings.unshift('压缩包累计文件数超过上限（' + budget.maxFiles + '），已安全截断剩余内容');
      }

      if (!files.length && !budget.byteLimitHit && !budget.fileLimitHit) {
        warnings.push(/\.brushlibrary$/i.test(zipName) ? unknownLibrary :
          '压缩包里没有找到可识别的笔刷文件（支持 .abr/.tpl/.bru/.brush/.brushset，或包含 .sut + _decrypted 的压缩包）');
      } else if (skipped.length) {
        warnings.push('压缩包内 ' + skipped.length + ' 个不相关文件已忽略（' + skipped.slice(0, 3).join(', ') + '…）');
      }
      return { files, skipped, failed, warnings };
    }

    return {
      detect, detectZipBlob, extLabel, parseMtd, builtinTipKey, restoreHsjTips, restoreProcreateBundled, parseFile,
      parseFileAsync, parseBlobAsync, matchCompanionPatterns, mergeLooseSplitFiles, expandArchive
    };
  }

  const api = { create };
  if (typeof module !== 'undefined' && module.exports && typeof process !== 'undefined') module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { parsePipeline: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
