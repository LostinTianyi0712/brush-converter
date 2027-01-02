/* Output saving for browser / Electron / Android builds.
   Delegated from app.js via window.BCSaver. */
(function () {
  'use strict';

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function base64FromBytes(bytes) {
    var parts = [];
    var CH = 0x8000;
    for (var i = 0; i < bytes.length; i += CH) {
      parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + CH)));
    }
    return btoa(parts.join(''));
  }

  /* 手机浏览器：即使 showDirectoryPicker 存在，用户手势/系统策略也常常直接抛错，
     之前一抛错就 return null（等于「点了没反应」）。手机一律走下载分支。 */
  function isMobileWeb() {
    try {
      var ua = navigator.userAgent || '';
      if (/Android|iPhone|iPad|iPod|Mobile|HarmonyOS/i.test(ua)) return true;
      if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return true;
      if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  /* These browsers may delegate downloads to an external downloader. Detecting the
     UA is a hint, not proof that a particular download was blocked or saved. */
  function downloadHostileName() {
    try {
      var ua = navigator.userAgent || '';
      if (/Quark/i.test(ua)) return '夸克';
      if (/UCBrowser|UBrowser/i.test(ua)) return 'UC';
      if (/MQQBrowser|QQBrowser/i.test(ua)) return 'QQ浏览器';
      if (/MicroMessenger/i.test(ua)) return '微信';
      if (/Weibo/i.test(ua)) return '微博';
    } catch (e) { /* ignore */ }
    return '';
  }

  function mimeFor(name) {
    var ext = String(name || '').toLowerCase().split('.').pop();
    var map = {
      zip: 'application/zip', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
      bundle: 'application/zip', mtd: 'application/zip',
      txt: 'text/plain;charset=utf-8', json: 'application/json'
    };
    return map[ext] || 'application/octet-stream';
  }

  function downloadName(name) {
    return String(name || 'file').split(/[\\/]/).pop() || 'file';
  }

  // 只给手机网页散件的同名冲突分配下载名；保留原路径供 ZIP 写入。
  function mobileDownloadNames(files) {
    var util = window.BC && window.BC.util;
    if (files.length < 2 || window.BrushNative || window.BrushDesktop || !isMobileWeb() ||
        !util || !util.createOutputFileNamer || !files.some(function (f) { return /[\\/]/.test(f.name); })) return null;
    var reserved = new Set(), duplicates = new Set();
    var names = files.map(function (file) {
      var leaf = downloadName(file.name), key = leaf.normalize('NFC').toLowerCase();
      if (reserved.has(key)) duplicates.add(key);
      reserved.add(key);
      return leaf;
    });
    if (!duplicates.size) return null;
    var next = util.createOutputFileNamer(reserved), seen = new Set();
    var suffixRoom = 3 + String(files.length * 2 + 1).length;
    return names.map(function (name) {
      var key = name.normalize('NFC').toLowerCase();
      if (!duplicates.has(key)) return name;
      var first = !seen.has(key);
      seen.add(key);
      if (first && util.utf8Encode(name).length <= 255) return name;
      var dot = name.lastIndexOf('.');
      var base = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
      // 复用现有编号规则，另给中文名的 UTF-8 字节上限预留扩展名和编号。
      var match = /_(?:纹理|参数|优动漫(?:SUT|MTD)?导入说明)$/.exec(base);
      var label = match ? match[0] : '';
      if (label) base = base.slice(0, -label.length);
      var room = 255 - suffixRoom - util.utf8Encode(label + ext).length;
      while (base.length > 1 && util.utf8Encode(base).length > room) base = util.cutUtf16(base, base.length - 1);
      base = base.replace(/[. ]+$/, '') + label;
      // 首个合法原名已直接保留；编号器首次返回裸名时再取一次，避免占用它。
      var result = next(base, ext);
      if (result === base + ext && (!first || reserved.has(result.normalize('NFC').toLowerCase()))) result = next(base, ext);
      return result;
    });
  }

  function clickAnchor(url, name) {
    var a = document.createElement('a');
    a.href = url;
    a.download = downloadName(name);
    a.rel = 'noopener';
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { try { document.body.removeChild(a); } catch (e) { /* ignore */ } }, 8000);
  }

  /* iPadOS may use a Macintosh UA; include its touch points in detection. */
  function isWebKitIOS() {
    try {
      var ua = navigator.userAgent || '';
      if (/iP(hone|ad|od)/i.test(ua)) return true;
      if (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function downloadFile(name, bytes, mime) {
    var mimeType = mime || mimeFor(name);
    var blob = new Blob([bytes], { type: mimeType });
    var url = URL.createObjectURL(blob);
    clickAnchor(url, name);
    setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 180000);
    return 'blob';
  }

  // Visible download links stay usable while the results are shown, including
  // after minutes of reading the report. Retire them only when results change.
  var downloadLinks = new WeakMap();
  var downloadUrls = [];
  function prepareDownload(file) {
    return prepareNamedDownload(file);
  }
  function prepareNamedDownload(file, requestedName) {
    if (!file || !file.data || !file.data.length) return null;
    var info = downloadLinks.get(file);
    if (!info || (requestedName && info.name !== requestedName)) {
      var mime = mimeFor(file.name);
      var name = requestedName || downloadName(file.name);
      var blob = typeof File === 'function' ? new File([file.data], name, { type: mime }) : new Blob([file.data], { type: mime });
      info = { url: URL.createObjectURL(blob), name: name, mime: mime, blob: blob };
      downloadLinks.set(file, info);
      downloadUrls.push(info.url);
    }
    return info;
  }

  function releaseDownloads() {
    var retired = downloadUrls;
    downloadUrls = [];
    downloadLinks = new WeakMap();
    // An already-started download must survive starting the next conversion.
    if (retired.length) setTimeout(function () {
      retired.forEach(function (url) { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } });
    }, 180000);
  }

  // Prepare before the next user tap: share() needs fresh transient activation.
  // Some share sheets reject custom brush extensions; offer a real ZIP instead.
  function prepareShare(files) {
    if (!(navigator.canShare && navigator.share) || typeof File !== 'function' || !files || !files.length) return null;
    var raw = files.map(function (f) { var info = prepareDownload(f); return info ? info.blob : null; }).filter(Boolean);
    if (!raw.length) return null;
    if (navigator.canShare({ files: raw })) return { files: raw, zipped: false };
    if (files.length < 4) return null;
    if (!window.BC || !window.BC.zip || !window.BC.zip.write) return null;
    var zipped = new File([window.BC.zip.write(files)], '笔刷转换结果.zip', { type: 'application/zip' });
    return navigator.canShare({ files: [zipped] }) ? { files: [zipped], zipped: true } : null;
  }

  async function saveViaAndroid(name, bytes, mime, onChunk) {
    var BN = window.BrushNative;
    if (!BN) return null;
    function nativeError(fallback) {
      try {
        if (typeof BN.lastSaveError === 'function') {
          var detail = String(BN.lastSaveError() || '').trim();
          if (detail) return 'ERROR: ' + detail;
        }
      } catch (ignored) { }
      return 'ERROR: ' + fallback;
    }
    try {
      if (typeof BN.beginFile === 'function') {
        if (!BN.beginFile(name, mime || 'application/octet-stream')) {
          var beginErr = nativeError('beginFile');
          if (typeof BN.abortFile === 'function') BN.abortFile();
          return beginErr;
        }
        var CHUNK = 700000;
        for (var off = 0; off < bytes.length; off += CHUNK) {
          if (!BN.appendChunk(base64FromBytes(bytes.subarray(off, off + CHUNK)))) {
            var chunkErr = nativeError('appendChunk');
            if (typeof BN.abortFile === 'function') BN.abortFile();
            return chunkErr;
          }
          if (onChunk) onChunk(Math.min(1, (off + CHUNK) / bytes.length));
          await sleep(0);
        }
        var result = BN.endFile();
        if ((!result || String(result).indexOf('ERROR') === 0) && typeof BN.abortFile === 'function') BN.abortFile();
        return result;
      }
      if (typeof BN.saveData === 'function' && bytes.length < 4 * 1024 * 1024) {
        return BN.saveData(name, base64FromBytes(bytes), mime || 'application/octet-stream');
      }
    } catch (e) {
      try { if (typeof BN.abortFile === 'function') BN.abortFile(); } catch (ignored) { }
      return 'ERROR: ' + e.message;
    }
    return null;
  }

  var webFolder = null;
  window.BCSaver = {
    isMobileBrowser: isMobileWeb,
    prepareDownload: prepareDownload,
    releaseDownloads: releaseDownloads,
    prepareShare: prepareShare,
    /* 供「结果文件」面板在真实点按手势里重试下载：复用 prepareDownload(file).url 避免重复分配大 Blob。 */
    downloadOne: function (file) {
      if (!file || !file.data || !file.data.length) return false;
      var hadPrepared = downloadLinks.has(file);
      var info = prepareDownload(file);
      if (!info) return false;
      clickAnchor(info.url, info.name);
      if (!hadPrepared) {
        var url = info.url;
        setTimeout(function () {
          try {
            if (downloadLinks.get(file) === info) downloadLinks.delete(file);
            URL.revokeObjectURL(url);
          } catch (e) { /* ignore */ }
        }, 180000);
      }
      return true;
    },
    openOne: function (file) {
      if (!file || !file.data || !file.data.length) return false;
      try {
        var opened = window.open(prepareDownload(file).url, '_blank');
        if (opened) opened.opener = null;
        return !!opened;
      } catch (e) { return false; }
    },
    supportsDirectory: function () {
      if (isMobileWeb()) return false;
      return !!(window.BrushDesktop || (!window.BrushNative && typeof window.showDirectoryPicker === 'function'));
    },
    getDirectory: async function () {
      if (window.BrushDesktop && window.BrushDesktop.getOutputFolder) return window.BrushDesktop.getOutputFolder();
      return webFolder ? webFolder.name : null;
    },
    /* UI 用：这个浏览器是否「不认网页生成的文件」；返回浏览器名或 '' */
    downloadHostileName: function () { return downloadHostileName(); },
    /* UI 用：是否 iOS/iPadOS 的 WebKit（下载走 blob + 分享保存） */
    isIOSWebKit: function () { return isWebKitIOS(); },
    chooseDirectory: async function () {
      if (window.BrushDesktop) return window.BrushDesktop.chooseFolder();
      if (typeof window.showDirectoryPicker !== 'function') return null;
      try {
        var selected = await window.showDirectoryPicker({ mode: 'readwrite' });
        webFolder = selected;
        return selected.name;
      } catch (e) {
        if (e && e.name === 'AbortError') return null;
        throw e;
      }
    },
    /* 【第290轮（作者：Claude）】最近一次保存的位置，给「点输出位置打开文件夹」用：
       { kind: 'desktop', dir } / { kind: 'android' } / null（网页下载、浏览器选的文件夹拿不到真实路径） */
    lastLocation: null,
    save: async function (files, opts, hooks) {
      opts = opts || {};
      var progress = (hooks && hooks.progress) || function () {};
      var i;
      window.BCSaver.lastLocation = null;

      // 1) Android native bridge: save into Downloads/画世界笔刷
      if (window.BrushNative && typeof window.BrushNative.beginFile === 'function') {
        var last = '';
        for (i = 0; i < files.length; i++) {
          progress(i / files.length, '正在保存 ' + (i + 1) + '/' + files.length + '：' + files[i].name);
          var index = i;
          var res = await saveViaAndroid(files[i].name, files[i].data, 'application/octet-stream', function (p) {
            progress((index + p) / files.length, '正在保存 ' + (index + 1) + '/' + files.length + '：' + files[index].name);
          });
          if (!res) return 'ERROR: 原生保存不可用：' + files[i].name;
          if (String(res).indexOf('ERROR') === 0) {
            return 'ERROR: ' + files[i].name + '：' + String(res).replace(/^ERROR:\s*/, '');
          }
          last = res;
          await sleep(0);
        }
        window.BCSaver.lastLocation = { kind: 'android' };
        return last ? '已保存到 ' + last.replace(/\/[^/]+$/, '/') : '已保存';
      }

      // Desktop ZIPs and loose files share one awaited native save operation.
      if (window.BrushDesktop && typeof window.BrushDesktop.chooseFolder === 'function') {
        var dir = window.BrushDesktop.getOutputFolder ? await window.BrushDesktop.getOutputFolder() : null;
        if (!dir) dir = await window.BrushDesktop.chooseFolder();
        if (!dir) return null;
        var hasStreamSession = typeof window.BrushDesktop.writeBegin === 'function' &&
          typeof window.BrushDesktop.writeChunk === 'function' &&
          typeof window.BrushDesktop.writeCommit === 'function';
        for (i = 0; i < files.length; i++) {
          progress(i / files.length, '正在写入 ' + (i + 1) + '/' + files.length + '：' + files[i].name);
          var bytes = files[i].data;
          if (hasStreamSession) {
            var started = await window.BrushDesktop.writeBegin(dir, files[i].name);
            if (!started || !started.ok || !started.sessionId) {
              throw new Error(String((started && started.error) || '文件写入未开始'));
            }
            var sessionId = started.sessionId;
            var committed = false;
            try {
              var SCHUNK = 1024 * 1024;
              for (var soff = 0; soff < bytes.length; soff += SCHUNK) {
                var chunkRes = await window.BrushDesktop.writeChunk(sessionId, bytes.subarray(soff, soff + SCHUNK));
                if (!chunkRes || !chunkRes.ok) {
                  throw new Error(String((chunkRes && chunkRes.error) || '文件写入未完成'));
                }
                progress((i + Math.min(1, (soff + SCHUNK) / Math.max(1, bytes.length))) / files.length, '正在写入：' + files[i].name);
                await sleep(0);
              }
              var commitRes = await window.BrushDesktop.writeCommit(sessionId);
              if (!commitRes || !commitRes.ok) {
                throw new Error(String((commitRes && commitRes.error) || '文件提交失败'));
              }
              committed = true;
            } finally {
              if (!committed && typeof window.BrushDesktop.writeAbort === 'function') {
                try { await window.BrushDesktop.writeAbort(sessionId); } catch (ignored) { }
              }
            }
          } else if (typeof window.BrushDesktop.writeFileBytes === 'function') {
            var CHUNK = 1024 * 1024;
            for (var off = 0; off < bytes.length || off === 0; off += CHUNK) {
              var w = await window.BrushDesktop.writeFileBytes(dir, files[i].name, bytes.subarray(off, off + CHUNK), off > 0, off + CHUNK >= bytes.length);
              if (w !== 'OK') throw new Error(String(w || '文件写入未完成').replace(/^ERROR:\s*/, ''));
              progress((i + Math.min(1, (off + CHUNK) / Math.max(1, bytes.length))) / files.length, '正在写入：' + files[i].name);
              await sleep(0);
            }
          } else {
            var w = await window.BrushDesktop.writeFile(dir, files[i].name, base64FromBytes(bytes));
            if (w !== 'OK') throw new Error(String(w || '文件写入未完成').replace(/^ERROR:\s*/, ''));
          }
        }
        window.BCSaver.lastLocation = { kind: 'desktop', dir: dir };
        return '已保存到 ' + dir;
      }

      // 3) File System Access API (Chrome / Edge web version, desktop only)
      if (!isMobileWeb() && typeof window.showDirectoryPicker === 'function' && (webFolder || !opts.packOut)) {
        var WIN_RESERVED = /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)(\.|$)/i;
        function safeWebParts(name) {
          var raw = String(name == null ? '' : name);
          if (!raw || raw.indexOf('\\') >= 0 || raw.indexOf(':') >= 0 || raw.indexOf('\0') >= 0) throw new Error('非法文件名');
          var parts = raw.split('/');
          if (parts.some(function (p) { return !p || p === '.' || p === '..' || WIN_RESERVED.test(p) || /[. ]$/.test(p) || /[\u0000-\u001f]/.test(p); })) {
            throw new Error('非法文件名');
          }
          return parts;
        }
        var dirHandle;
        try {
          dirHandle = webFolder || await window.showDirectoryPicker({ mode: 'readwrite' });
          if (dirHandle.queryPermission && await dirHandle.queryPermission({ mode: 'readwrite' }) !== 'granted') {
            if (await dirHandle.requestPermission({ mode: 'readwrite' }) !== 'granted') {
              webFolder = null;
              throw new Error('保存目录未授权，请重新选择保存目录');
            }
          }
          webFolder = dirHandle;
        } catch (e) {
          if (e && e.name === 'NotAllowedError') { webFolder = null; return null; }
          if (e && e.name === 'AbortError') return null;
          throw e;
        }
        var parsedPaths = files.map(function (f) { return safeWebParts(f && f.name); });
        for (i = 0; i < files.length; i++) {
          progress(i / files.length, '正在写入 ' + (i + 1) + '/' + files.length + '：' + files[i].name);
          var parts = parsedPaths[i];
          var cur = dirHandle;
          for (var d = 0; d < parts.length - 1; d++) {
            cur = await cur.getDirectoryHandle(parts[d], { create: true });
          }
          var fh = await cur.getFileHandle(parts[parts.length - 1], { create: true });
          var writable = await fh.createWritable();
          try {
            await writable.write(files[i].data);
            await writable.close();
          } catch (e) {
            try { await writable.abort(); } catch (ignored) { }
            throw e;
          }
        }
        return '已保存到所选文件夹';
      }

      // 4) fallback: browser downloads
      var mobileNames = mobileDownloadNames(files);
      for (i = 0; i < files.length; i++) {
        var requestedName = mobileNames ? mobileNames[i] : downloadName(files[i].name);
        progress(i / files.length, '正在下载 ' + (i + 1) + '/' + files.length + '：' + requestedName);
        var link = prepareNamedDownload(files[i], requestedName);
        if (link) clickAnchor(link.url, link.name);
        else downloadFile(requestedName, files[i].data, mimeFor(files[i].name));
        await sleep(180);
      }
      var hostile = downloadHostileName();
      if (hostile) {
        return '已请求下载。没反应？请在下方结果文件里逐个下载';
      }
      if (isWebKitIOS()) {
        return '已发起 ' + files.length + ' 个下载；苹果请到「文件」App →「下载」查看' +
          (files.length > 1 ? '（如浏览器只放行一个，请在下方结果列表逐个下载）' :
            '；若没有反应，请用下方结果列表里的下载链接重试');
      }
      return '已发起 ' + files.length + ' 个下载；手机浏览器若没反应，请点下方「结果文件」里的下载链接重试';
    }
  };
})();
