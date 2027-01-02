'use strict';
/*
 * SAI2「设置包」读取（第153轮追加）
 *
 * 用户在 SAI2 侧的导出方式（已实测）：
 *   退出 SAI2 → 打包 settings 下的 custool / brushfom / brushtex / papertex / scatter（跳过 bak）→
 *   可选再加入 settings2.ssd（布局）。
 * 读取设置 ZIP：把 custool 里的工具/组/别名/集合解析成清单，并统计素材数量。
 * 另可只读选中的设置目录，为实验工具组规划新编号和索引。
 */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports;
  const zip = isNode ? require('./zip.js') : root.BC.zip;
  const sd = isNode ? require('./sai2dat.js') : root.BC.sai2dat;

  const TOOL_RE = /^custool\/([^/]+)\/(\d+)\.saitdat$/i;
  const LINK_RE = /^custool\/([^/]+)\/(\d+)\.saitlnk$/i;
  const GROUP_RE = /^custool\/([^/]+)\/_(\d+)\.saitgrp$/i;
  const SET_RE = /^custool\/([^/]+)\/_\d+\.saitset$/i;
  const MATERIAL_ROOTS = { brushfom: 1, brushtex: 1, papertex: 1, scatter: 1 };

  function latin1(bytes) {
    if (typeof bytes === 'string') return bytes;
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('latin1');
    return Array.prototype.map.call(bytes, function (c) { return String.fromCharCode(c); }).join('');
  }

  function normRawPath(rawName) {
    return String(rawName || '').replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  }

  function normEntryPath(rawName) {
    return normRawPath(rawName).replace(/^(?:.*\/)?settings\//i, '');
  }

  function isNativeExportPack(entries) {
    return entries.some(function (e) {
      if (e.dir) return false;
      const n = normRawPath(e.name);
      return /^(?:登记新组|原索引备份)\/_0\.saitset$/i.test(n) || /^新增文件\/settings\//i.test(n);
    });
  }

  /** 是否是设置包 ZIP（有 custool/<family>/*.saitdat 即算）。 */
  function isSettingsPack(bytes) {
    if (!bytes || !zip) return false;
    let entries;
    try { entries = zip.read(bytes); } catch (e) { return false; }
    if (!entries || !entries.length) return false;
    if (isNativeExportPack(entries)) return false;
    return entries.some(function (e) { return !e.dir && TOOL_RE.test(normEntryPath(e.name)); });
  }

  /**
   * 读出设置包清单。
   * @returns {{families: Array, materials: Object, totals: Object, layout: boolean}}
   */
  function readSettingsPack(bytes) {
    const entries = zip.read(bytes);
    const families = new Map();
    const materials = { brushfom: 0, brushtex: 0, papertex: 0, scatter: 0 };
    let layout = false;

    function fam(name) {
      if (!families.has(name)) families.set(name, { name: name, tools: [], links: [], groups: [], sets: 0 });
      return families.get(name);
    }
    function dataOf(e) {
      try { return typeof e.data === 'function' ? e.data() : e.data; } catch (err) { return null; }
    }

    for (const e of entries) {
      if (e.dir) continue;
      const rawNorm = normRawPath(e.name);
      if (/(?:^|\/)settings2\.ssd$/i.test(rawNorm)) { layout = true; continue; }
      const name = normEntryPath(rawNorm);
      const top = name.split('/')[0].toLowerCase();
      if (Object.prototype.hasOwnProperty.call(MATERIAL_ROOTS, top)) { materials[top]++; continue; }

      let m;
      if ((m = TOOL_RE.exec(name))) {
        const b = dataOf(e);
        if (!b) continue;
        const doc = sd.parse(latin1(b));
        fam(m[1]).tools.push({
          id: Number(m[2]), file: name,
          name: sd.get(doc, 'name') || null,
          cursize: sd.get(doc, 'cursize'),
          curszscl: sd.get(doc, 'curszscl'),
          keyCount: Object.keys(sd.all(doc)).length
        });
      } else if ((m = LINK_RE.exec(name))) {
        const b = dataOf(e);
        if (!b) continue;
        const doc = sd.parse(latin1(b));
        fam(m[1]).links.push({ id: Number(m[2]), target: sd.get(doc, 'tarid') });
      } else if ((m = GROUP_RE.exec(name))) {
        const b = dataOf(e);
        if (!b) continue;
        const doc = sd.parse(latin1(b));
        fam(m[1]).groups.push({ id: Number(m[2]), file: name, name: sd.get(doc, 'name') || null, slots: sd.slots(doc) });
      } else if (SET_RE.test(name)) {
        const f = SET_RE.exec(name);
        fam(f[1]).sets++;
      }
    }

    const out = { families: [], materials: materials, layout: layout };
    let toolTotal = 0, groupTotal = 0;
    for (const f of families.values()) {
      const byId = new Map(f.tools.map(function (t) { return [t.id, t]; }));
      const placed = new Set();
      for (const g of f.groups) {
        g.tools = g.slots.map(function (s) {
          const t = byId.get(s.id);
          if (t) placed.add(s.id);
          return { slot: s.slot, id: s.id, name: t ? t.name : null };
        }).sort(function (a, b) { return a.slot - b.slot; });
        groupTotal++;
      }
      f.groups.sort(function (a, b) { return a.id - b.id; });
      f.tools.sort(function (a, b) { return a.id - b.id; });
      f.ungrouped = f.tools.filter(function (t) { return !placed.has(t.id); }).map(function (t) { return t.id; });
      toolTotal += f.tools.length;
      out.families.push(f);
    }
    out.families.sort(function (a, b) { return a.name.localeCompare(b.name); });
    out.totals = { families: out.families.length, tools: toolTotal, groups: groupTotal,
                   links: out.families.reduce(function (n, f) { return n + f.links.length; }, 0) };
    return out;
  }

  /** 人类可读的一句话概要（用于错误提示/日志）。 */
  function summarize(sum) {
    const parts = sum.families.map(function (f) {
      return f.name + ' ' + f.tools.length + '支/' + f.groups.length + '组';
    });
    return parts.join('，') +
      '；素材 brushfom ' + sum.materials.brushfom + ' / brushtex ' + sum.materials.brushtex +
      ' / papertex ' + sum.materials.papertex + ' / scatter ' + sum.materials.scatter +
      (sum.layout ? '；含 settings2.ssd（布局）' : '；无 settings2.ssd');
  }

  // 仅从选中的 settings 读取索引、分组、散布模板。素材只取文件名避重。
  async function nativeProfile(files, read) {
    const index = new Map(), names = new Set();
    let maxTool = 0, maxGroup = 0;
    for (const file of files || []) {
      const rel = String(file.webkitRelativePath || '').replace(/\\/g, '/').replace(/^settings\//i, '').toLowerCase();
      const material = /^(scatter|brushtex)\/([^/]+)\.(bmp|ini)$/.exec(rel);
      if (material) names.add(material[2]);
      const hit = /^custool\/nrm\/(\d+\.sait(?:dat|lnk)|_\d+\.sait(?:grp|set))$/.exec(rel);
      if (!hit) continue;
      if (index.has(hit[1])) throw new Error('SAI2 工具文件重名，请只选一个 settings 目录');
      index.set(hit[1], file);
      if (/\.saitgrp$/.test(rel)) maxGroup = Math.max(maxGroup, parseInt(hit[1].slice(1), 10));
      if (/\.sait(dat|lnk)$/.test(rel)) maxTool = Math.max(maxTool, parseInt(hit[1], 10));
    }
    const util = isNode ? require('./util.js') : root.BC.util;
    async function load(name) {
      const f = index.get(name);
      if (!f || f.size > 1048576) throw new Error('SAI2 设置缺失或异常：' + name + '。请选择完整的 SAIv2/settings 文件夹');
      const bytes = await read(f);
      const text = util.utf8Decode(bytes);
      const encoded = util.utf8Encode(text);
      if (!/\n--EOF--\n?$/.test(text) || text.includes('\r') || text.includes('\0') ||
          encoded.length !== bytes.length || encoded.some((v, i) => v !== bytes[i]))
        throw new Error('无法安全读取 SAI2 设置：' + name);
      return text;
    }
    const original = await load('_0.saitset');
    const set = sd.parse(original), tabs = sd.slots(set);
    if (!tabs.length || sd.get(set, 'curgid') === undefined ||
        new Set(tabs.map(t => t.slot)).size !== tabs.length || sd.stringify(set) !== original.trimEnd() + '\n')
      throw new Error('不支持此版本的 SAI2 标签页索引，未生成覆盖文件');
    const groups = [];
    if (tabs.some(t => !Number.isSafeInteger(t.slot) || t.slot >= 2147483647 || t.id <= 0))
      throw new Error('SAI2 标签页编号无效');
    for (const tab of tabs) {
      const group = sd.parse(await load('_' + tab.id + '.saitgrp'));
      if (sd.get(group, 'name') === undefined) throw new Error('SAI2 工具组格式异常');
      groups.push(sd.get(group, 'name'));
      for (const entry of sd.slots(group)) maxTool = Math.max(maxTool, entry.id);
    }
    let template;
    for (const name of Array.from(index.keys()).sort((a, b) => (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0))) {
      if (!name.endsWith('.saitdat')) continue;
      const text = await load(name);
      if (sd.get(sd.parse(text), 'tidstr') === 'scatter') { template = text; break; }
    }
    if (!template) throw new Error('未找到原生散布工具。请在 SAI2 创建一支散布工具，退出后重新选择 settings');
    if (maxGroup >= 2147483647 || maxTool >= 2147483647) throw new Error('SAI2 工具编号超出范围');
    const groupId = maxGroup + 1;
    sd.setSlot(set, Math.max(...tabs.map(t => t.slot)) + 1, groupId);
    let label = 'BrushConv', n = 2;
    while (groups.includes(label)) label = 'BrushConv ' + n++;
    return { template, names, original, updated: sd.stringify(set), groupId, label, maxTool };
  }

  const api = { nativeProfile, isSettingsPack, readSettingsPack, summarize };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { sai2settings: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
