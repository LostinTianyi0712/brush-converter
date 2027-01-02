/* 解析 Worker：把大文件解析放到后台线程，避免界面卡死
   路径兼容两种布局：
   - 网页版/小工具包：js/parse-worker.js 与 core 文件同目录
   - 开发目录：app/parse-worker.js 与 ../core/*.js
*/
'use strict';
var CORE = [
  'pako.min.js', 'util.js', 'zlib.js', 'png.js', 'zip.js', 'plist.js', 'ir.js', 'model-hsjpro.js',
  'descriptor.js', 'bplist.js', 'procreateDefaults.js',
  'sqlite.js', 'sutWrite.js', 'udongmanTemplate.js', 'cspMaterialTemplate.js', 'cspMaterial.js', 'csp.js', 'medibang.js', 'medibangIni.js', 'infpainter.js', 'gobrush.js', 'gobrushWrite.js',
  'gimp.js', 'kritaPreview.js', 'kritaPresetTemplate.js', 'kritaPresetTemplatePencil.js', 'sai2.js', 'sai2read.js', 'sai2dat.js', 'sai2settings.js', 'mypaint.js', 'krita.js',
  'jpeg.js', 'jpegEncode.js', 'genericbrush.js', 'ibispaint.js', 'painterlib.js',
  'abrUuidPool.js', 'abrPatternTemplate.js', 'pat.js', 'patRead.js', 'abr.js', 'tplTemplate.js', 'tpl.js',
  'procreate.js', 'bru.js', 'hsj-textures-lib.js', 'tip-bake.js', 'convert-report.js', 'export-csp.js', 'export-gopaint.js', 'export-procreate.js', 'export-bru.js', 'export-abr.js', 'export-formats.js', 'parse-pipeline.js', 'export-bru-pack.js', 'convert.js', 'update.js'
];

var loaded = false;
var resolvedBase = null;
var nextCoreIndex = 0;
function loadCore() {
  if (loaded) return;
  var bases = ['', '../core/'];
  if (resolvedBase === null) {
    var probeErr = null;
    for (var bi = 0; bi < bases.length; bi++) {
      var firstPath = bases[bi] + CORE[0];
      try {
        importScripts(firstPath);
        resolvedBase = bases[bi];
        nextCoreIndex = 1;
        break;
      } catch (e) {
        probeErr = e;
      }
    }
    if (resolvedBase === null) {
      throw new Error('加载核心脚本失败（' + CORE[0] + '）：' + ((probeErr && probeErr.message) || String(probeErr || 'unknown')));
    }
  }
  for (var i = nextCoreIndex; i < CORE.length; i++) {
    var scriptPath = resolvedBase + CORE[i];
    try {
      importScripts(scriptPath);
      nextCoreIndex = i + 1;
    } catch (e) {
      throw new Error('加载核心脚本失败（' + scriptPath + '）：' + ((e && e.message) || String(e)));
    }
  }
  loaded = true;
}

function isTransferableBuffer(buf) {
  if (!buf || typeof buf !== 'object') return false;
  if (typeof SharedArrayBuffer !== 'undefined' && buf instanceof SharedArrayBuffer) return false;
  var tag = Object.prototype.toString.call(buf);
  if (tag === '[object SharedArrayBuffer]') return false;
  if (!(buf instanceof ArrayBuffer) && tag !== '[object ArrayBuffer]') return false;
  return buf.byteLength > 0;
}

function collectTransfers(rootObj) {
  var transfer = [];
  var seen = new Set();
  var visited = new WeakSet();
  (function collect(o, depth) {
    if (!o || typeof o !== 'object' || depth > 8) return;
    if (isTransferableBuffer(o)) {
      if (!seen.has(o)) { seen.add(o); transfer.push(o); }
      return;
    }
    if (ArrayBuffer.isView(o)) {
      var buf = o.buffer;
      if (isTransferableBuffer(buf) && !seen.has(buf)) { seen.add(buf); transfer.push(buf); }
      return;
    }
    if (visited.has(o)) return;
    visited.add(o);
    if (Array.isArray(o)) {
      for (var i = 0; i < o.length; i++) collect(o[i], depth + 1);
      return;
    }
    var tag = Object.prototype.toString.call(o);
    if (o instanceof Map || tag === '[object Map]') {
      o.forEach(function (val, key) {
        collect(key, depth + 1);
        collect(val, depth + 1);
      });
      return;
    }
    if (o instanceof Set || tag === '[object Set]') {
      o.forEach(function (val) {
        collect(val, depth + 1);
      });
      return;
    }
    for (var k in o) {
      if (!Object.prototype.hasOwnProperty.call(o, k)) continue;
      collect(o[k], depth + 1);
    }
  })(rootObj, 0);
  return transfer;
}

function safePostMessage(payload, transfers) {
  if (transfers && transfers.length > 0) {
    try {
      self.postMessage(payload, transfers);
      return;
    } catch (e) {
      /* Transfer 失败时降级为无 transfer 重发，避免整次大文件解析结果丢失 */
    }
  }
  self.postMessage(payload);
}

function normalizeInputBytes(raw) {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer || Object.prototype.toString.call(raw) === '[object ArrayBuffer]') {
    return new Uint8Array(raw);
  }
  return null;
}

function isReadableBlob(blob) {
  return !!(blob && typeof blob === 'object' && typeof blob.slice === 'function' && typeof blob.arrayBuffer === 'function');
}

async function detectBlobKind(name, blob, explicitKind) {
  if (explicitKind) return { kind: explicitKind, entries: undefined };
  var lower = String(name || '').toLowerCase();
  var headLen = typeof blob.size === 'number' ? Math.min(64, blob.size) : 64;
  var headBuf = await blob.slice(0, headLen).arrayBuffer();
  var head = new Uint8Array(headBuf);
  if (BC.bru && typeof BC.bru.isBru === 'function' && BC.bru.isBru(head)) return { kind: 'bru', entries: undefined };
  if (BC.abr && typeof BC.abr.isAbr === 'function' && BC.abr.isAbr(head)) return { kind: 'abr', entries: undefined };
  if (BC.zip && typeof BC.zip.isZip === 'function' && BC.zip.isZip(head)) {
    if (typeof BC.zip.readBlob === 'function' && BC.convert && typeof BC.convert.detectZipBlob === 'function') {
      var entries = await BC.zip.readBlob(blob);
      var zkind = await BC.convert.detectZipBlob(name, entries);
      return { kind: zkind || (/\.(?:brush|brushset|brushlibrary)$/i.test(lower) ? 'procreate' : null), entries: entries };
    }
    if (/\.(?:brush|brushset|brushlibrary)$/i.test(lower)) return { kind: 'procreate', entries: undefined };
  }
  if (/\.bru$/i.test(lower)) return { kind: 'bru', entries: undefined };
  if (/\.abr$/i.test(lower)) return { kind: 'abr', entries: undefined };
  if (/\.(?:brush|brushset|brushlibrary)$/i.test(lower)) return { kind: 'procreate', entries: undefined };
  return { kind: null, entries: undefined };
}

var queue = [];
var running = false;
var activeId = null;
var cancelledIds = new Set();

function markCancelled(id) {
  if (id === undefined || id === null) return;
  cancelledIds.add(id);
  if (cancelledIds.size > 1000) {
    cancelledIds.delete(cancelledIds.values().next().value);
  }
}

async function runTask(msg) {
  var id = msg.id;
  function isCancelled() {
    return id !== undefined && id !== null && cancelledIds.has(id);
  }
  if (isCancelled()) {
    cancelledIds.delete(id);
    return;
  }
  activeId = id;
  try {
    loadCore();
    if (isCancelled()) return;

    var hasBlob = msg.blob !== undefined && msg.blob !== null;
    var bytes = null;
    if (hasBlob) {
      if (!isReadableBlob(msg.blob)) throw new Error('无效的输入 Blob：缺少 slice/arrayBuffer 接口');
      if (typeof msg.blob.size === 'number' && msg.blob.size <= 0) throw new Error('输入文件数据为空');
      if (!BC.convert || typeof BC.convert.parseBlobAsync !== 'function') {
        throw new Error('当前环境不支持流式 Blob 解析');
      }
    } else {
      if (msg.bytes === undefined || msg.bytes === null) {
        throw new Error('缺少输入文件数据（bytes 或 blob）');
      }
      bytes = normalizeInputBytes(msg.bytes);
      if (!bytes) {
        throw new Error('无效的输入字节数据：需要 Uint8Array 或 ArrayBuffer');
      }
      if (bytes.byteLength === 0) {
        throw new Error('输入文件数据为空');
      }
    }

    var opts = Object.assign({}, msg.opts, {
      ownsAbrInput: true,
      shouldCancel: isCancelled,
      onProgress: function (p, stage) {
        if (isCancelled()) return;
        self.postMessage({ id: id, progress: p, stage: stage });
      },
      onPreview: msg.preview ? function (brush, index, count) {
        if (isCancelled()) return;
        var tipBuf = brush && brush.tip && (brush.tip.data ? brush.tip.data.buffer : (brush.tip.rgba ? brush.tip.rgba.buffer : null));
        safePostMessage({ id: id, preview: brush, index: index, count: count },
          isTransferableBuffer(tipBuf) ? [tipBuf] : []);
      } : undefined
    });

    var parsed;
    if (hasBlob) {
      var detected = await detectBlobKind(msg.name, msg.blob, msg.kind || (msg.opts && msg.opts.kind));
      if (isCancelled()) return;
      if (!detected.kind) throw new Error('无法识别的流式 Blob 格式');
      if (detected.entries && !opts.entries) opts.entries = detected.entries;
      parsed = await BC.convert.parseBlobAsync(msg.name, msg.blob, detected.kind, opts);
    } else {
      // 未请求渐进预览的任务沿用一次性解析，避免在后台额外分片等待。
      parsed = msg.preview
        ? await BC.convert.parseFileAsync(msg.name, bytes, opts)
        : BC.convert.parseFile(msg.name, bytes, opts);
    }

    if (isCancelled()) return;
    /* 【第182轮】回传零拷贝：解析结果里带着每支笔刷的笔尖像素（Uint8Array），
       原来不带 transfer 列表 = 结构化克隆整份复制。53 支 2048² 的 brushset
       就是 848MB 的搬运，主线程解析完还要卡好几秒，界面上点两下就没响应。
       收集所有视图的 buffer 一次性转移（Set 去重，同一 buffer 不能传两次）。 */
    var transfer = collectTransfers(parsed);
    safePostMessage({ id: id, ok: true, result: parsed }, transfer);
  } catch (e) {
    if (isCancelled()) return;
    self.postMessage({ id: id, ok: false, error: (e && e.message) || String(e) });
  } finally {
    activeId = null;
    if (id !== undefined && id !== null) cancelledIds.delete(id);
  }
}

function drainQueue() {
  if (running) return;
  running = true;
  (async function () {
    try {
      while (queue.length > 0) {
        var next = queue.shift();
        await runTask(next);
      }
    } finally {
      running = false;
      if (queue.length > 0) drainQueue();
    }
  })();
}

self.onmessage = function (ev) {
  var msg = (ev && ev.data) || {};
  if (msg.type === 'cancel') {
    var cid = msg.id;
    if (cid !== undefined && cid !== null) {
      var removedQueued = false;
      for (var i = queue.length - 1; i >= 0; i--) {
        if (queue[i].id === cid) {
          queue.splice(i, 1);
          removedQueued = true;
        }
      }
      if (activeId === cid || !removedQueued) {
        markCancelled(cid);
      }
    }
    return;
  }
  if (msg.type === 'cancelAll') {
    if (activeId !== null && activeId !== undefined) markCancelled(activeId);
    queue.length = 0;
    return;
  }
  queue.push(msg);
  drainQueue();
};
