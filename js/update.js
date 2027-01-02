/* 版本号比较 + 更新源候选（纯逻辑，浏览器/Node 通用，便于单测）。
   version.json 形如 {"version":"2.8.41","date":"2026-11-08T10:47:04.842Z"} */
(function (root) {
  'use strict';

  /* 剥离 +build 元数据并拆分 core 与 -prerelease */
  function parseSemver(v) {
    const raw = String(v == null ? '' : v).trim().replace(/^v/i, '');
    const plusIdx = raw.indexOf('+');
    const noBuild = plusIdx >= 0 ? raw.slice(0, plusIdx) : raw;
    const dashIdx = noBuild.indexOf('-');
    const coreStr = dashIdx >= 0 ? noBuild.slice(0, dashIdx) : noBuild;
    const preStr = dashIdx >= 0 ? noBuild.slice(dashIdx + 1) : '';
    const core = coreStr
      .split('.')
      .slice(0, 3)
      .map(function (p) { const n = parseInt(p, 10); return isFinite(n) && n >= 0 ? n : 0; })
      .concat([0, 0, 0])
      .slice(0, 3);
    const pre = preStr ? preStr.split('.') : [];
    return { core: core, pre: pre };
  }

  /* "2.8.41" -> [2,8,41]；非数字段按 0 处理，缺失段补 0（"2.9" 等同 "2.9.0"） */
  function parse(v) {
    return parseSemver(v).core;
  }

  function compareNumericStr(a, b) {
    const na = a.replace(/^0+/, '') || '0';
    const nb = b.replace(/^0+/, '') || '0';
    if (na.length !== nb.length) return na.length < nb.length ? -1 : 1;
    if (na !== nb) return na < nb ? -1 : 1;
    return 0;
  }

  function comparePrerelease(aPre, bPre) {
    const aHas = aPre.length > 0;
    const bHas = bPre.length > 0;
    if (!aHas && !bHas) return 0;
    /* SemVer 2.0.0：无 prerelease 的正式版高于同主次修订号的预发布版 */
    if (!aHas) return 1;
    if (!bHas) return -1;
    const len = Math.min(aPre.length, bPre.length);
    for (let i = 0; i < len; i++) {
      const aPart = aPre[i];
      const bPart = bPre[i];
      if (aPart === bPart) continue;
      const aNum = /^\d+$/.test(aPart);
      const bNum = /^\d+$/.test(bPart);
      if (aNum && bNum) {
        const cmp = compareNumericStr(aPart, bPart);
        if (cmp !== 0) return cmp;
      } else if (aNum !== bNum) {
        /* 纯数字标识优先级低于含非数字字符的标识 */
        return aNum ? -1 : 1;
      } else {
        return aPart < bPart ? -1 : 1;
      }
    }
    if (aPre.length !== bPre.length) return aPre.length < bPre.length ? -1 : 1;
    return 0;
  }

  /* a<b -> -1, a==b -> 0, a>b -> 1 */
  function compare(a, b) {
    const x = parseSemver(a), y = parseSemver(b);
    for (let i = 0; i < 3; i++) {
      if (x.core[i] !== y.core[i]) return x.core[i] < y.core[i] ? -1 : 1;
    }
    return comparePrerelease(x.pre, y.pre);
  }

  function isNewer(latest, current) {
    if (latest == null || current == null) return false;
    const l = String(latest).trim();
    const c = String(current).trim();
    if (!l || !c) return false;
    /* 无法解析成数字的（例如 "dev"）一律认为不是新版本，避免误报 */
    if (!/^\d/.test(l.replace(/^v/i, ''))) return false;
    return compare(l, c) > 0;
  }

  function normHttpBase(u) {
    if (typeof u !== 'string') return '';
    const s = u.trim();
    if (!/^https?:\/\/[^/\s]/i.test(s)) return '';
    return s.replace(/\/+$/, '') + '/';
  }

  /* 更新源：同源优先（最快、离线缓存友好），再站点绝对地址、gh 镜像、jsDelivr。
     native / desktop 壳是 file:// 协议，拿不认同源，直接给绝对地址。 */
  function sources(opts) {
    opts = opts || {};
    const base = normHttpBase(opts.siteBase);
    const raw = normHttpBase(opts.rawBase);
    const mirrors = Array.isArray(opts.mirrors) ? opts.mirrors : [];
    const cdn = Array.isArray(opts.cdn) ? opts.cdn : [];
    const native = !!opts.native;
    const file = 'version.json';
    const list = [];
    const push = function (u) { if (u && list.indexOf(u) < 0) list.push(u); };
    if (!native) push(file);
    if (base) push(base + file);
    if (raw) {
      for (let i = 0; i < mirrors.length; i++) {
        const m = normHttpBase(mirrors[i]);
        if (m) push(m + raw + file);
      }
    }
    for (let i = 0; i < cdn.length; i++) {
      const c = normHttpBase(cdn[i]);
      if (c) push(c + file);
    }
    if (native) push(file);
    return list;
  }

  /* 给 URL 加防缓存参数（部分镜像/CDN 会缓存 version.json 很久），位于首个 # 之前 */
  function bust(url, stamp) {
    const s = stamp === undefined ? Date.now() : stamp;
    const str = String(url == null ? '' : url);
    const hashIdx = str.indexOf('#');
    const base = hashIdx >= 0 ? str.slice(0, hashIdx) : str;
    const hash = hashIdx >= 0 ? str.slice(hashIdx) : '';
    return base + (base.indexOf('?') >= 0 ? '&' : '?') + '_=' + s + hash;
  }

  /* 把 version.json 归一化成 {version, date}；缺 version 或格式非法视为无效 */
  function normalize(json) {
    if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
    if (typeof json.version !== 'string') return null;
    const version = json.version.trim();
    if (!/^\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?$/.test(version)) return null;
    return { version: version, date: typeof json.date === 'string' ? json.date : '' };
  }

  const api = { parse: parse, compare: compare, isNewer: isNewer, sources: sources, bust: bust, normalize: normalize };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { update: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
