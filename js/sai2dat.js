/*
 * SAI2 原生工具预设（.saitdat / .saitgrp / .saitset）解析与写出。
 *
 * 第153轮逆向结论（用 87 个真实文件验证，见 test/sai2dat_roundtrip_test.js）：
 *   - 不是二进制，是纯文本；LF 换行；最后一行固定 `--EOF--`；
 *   - 每行 `key=类型:值`，类型取值：
 *       I 十进制整数（可负）
 *       U UTF-8 字符串
 *       S 原始字节串（Shift-JIS 语境，样本里只有 ASCII，如 inkpen / binkpen）
 *       F float32 的 **原始位模式**，以无符号十进制写出（1065353216 = 0x3F800000 = 1.0）
 *       D float64 的 **原始位模式**，以无符号十进制写出（0 = 0.0）
 *   - 单独一行 `.` 是块分隔符；文件结尾常见多个 `.`（空块），必须原样保留才能字节级回环。
 *
 * 基础读写接口负责「结构层」：解析、按类型取值、按类型写值、原样写回。
 * nativeFiles 仅用于实验导出，工具尺寸与绝对图案尺寸按 SAI2 Preview.2026.07.02b 标定。
 */
(function (root) {
  'use strict';

  const TYPES = ['I', 'U', 'S', 'F', 'D'];

  function isNode() {
    return typeof module !== 'undefined' && module.exports;
  }

  let _util = null;
  function getUtil() {
    if (!_util) {
      const r = root || (typeof globalThis !== 'undefined' ? globalThis : this);
      _util = isNode() ? require('./util.js') : r.BC.util;
    }
    return _util;
  }

  function bytesToLatin1(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return s;
  }

  function detectByteString(text) {
    let hasHigh = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c > 0xFF) return false;
      if (c >= 0x80) hasHigh = true;
    }
    return hasHigh;
  }

  /* ---------- 位模式编解码 ---------- */
  function float32BitsToNumber(bits) {
    const b = new DataView(new ArrayBuffer(4));
    b.setUint32(0, Number(bits) >>> 0, true);
    return b.getFloat32(0, true);
  }
  function numberToFloat32Bits(value) {
    const b = new DataView(new ArrayBuffer(4));
    b.setFloat32(0, Number(value) || 0, true);
    return b.getUint32(0, true);
  }
  function float64BitsToNumber(bits) {
    if (typeof bits === 'string' && !/^\s*\d+\s*$/.test(bits)) return NaN;
    try {
      const v = BigInt(bits);
      if (v < BigInt(0) || v > BigInt('18446744073709551615')) return NaN;
      const b = new DataView(new ArrayBuffer(8));
      b.setBigUint64(0, v, true);
      return b.getFloat64(0, true);
    } catch (e) {
      return NaN;
    }
  }
  function numberToFloat64Bits(value) {
    const b = new DataView(new ArrayBuffer(8));
    b.setFloat64(0, Number(value) || 0, true);
    return b.getBigUint64(0, true).toString();
  }

  /* ---------- 解析 ---------- */
  /**
   * 解析一个 .saitdat/.saitgrp/.saitset。
   * @param {string} text 以 latin1 读入的文本（保证 S: 的原始字节不丢）
   * @returns {{blocks: Array<Array<object>>, eof: boolean}}
   */
  function parse(text, opts) {
    if (typeof text !== 'string') text = String(text);
    const byteString = (opts && typeof opts.byteString === 'boolean')
      ? opts.byteString
      : detectByteString(text);
    const lines = text.split('\n');
    /* 文件以 \n 结尾时 split 会多出一个空串，去掉它 */
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const blocks = [[]];
    let eof = false;
    for (const line of lines) {
      if (line === '--EOF--') { eof = true; break; }
      if (line === '.') { blocks.push([]); continue; }
      const m = /^([^=]+)=([A-Za-z]):([\s\S]*)$/.exec(line);
      if (!m) {
        /* .saitgrp 的成员表是 `槽位=工具id`（没有类型前缀），单独识别，仍是原始行语义 */
        const slot = /^(\d+)=(\d+)$/.exec(line);
        if (slot) { blocks[blocks.length - 1].push({ kind: 'slot', slot: Number(slot[1]), id: Number(slot[2]) }); continue; }
        blocks[blocks.length - 1].push({ raw: line });
        continue;
      }
      blocks[blocks.length - 1].push({
        key: m[1], type: m[2], value: m[3],
        /* 只有 set() 改过的条目才用编码器重写，未改动的原样输出 */
        touched: false
      });
    }
    return { blocks: blocks, eof: eof, byteString: byteString };
  }

  function stringify(doc) {
    const out = [];
    (doc.blocks || []).forEach(function (block, i) {
      if (i > 0) out.push('.');
      block.forEach(function (e) {
        if (e.kind === 'slot') { out.push(e.slot + '=' + e.id); return; }
        if (e.raw !== undefined && e.key === undefined) { out.push(e.raw); return; }
        out.push(e.key + '=' + e.type + ':' + e.value);
      });
    });
    out.push('--EOF--');
    return out.join('\n') + '\n';
  }

  /* ---------- 取值 / 赋值 ---------- */
  function findEntry(doc, key) {
    for (const block of doc.blocks) {
      for (const e of block) if (e.key === key) return e;
    }
    return null;
  }

  /** 按类型解出可用的 JS 值；未知类型返回原始字符串。 */
  function decode(entry) {
    if (!entry || entry.key === undefined) return undefined;
    switch (entry.type) {
      case 'I': return parseInt(entry.value, 10);
      case 'F': return float32BitsToNumber(entry.value);
      case 'D': return float64BitsToNumber(entry.value);
      case 'S': return entry.value;               /* 原始字节，按 latin1 保存 */
      case 'U': {
        /* 真实文件是按 latin1 读进来的，U: 里是 UTF-8 字节；此时每个字符都 ≤0xFF。
           若调用方直接传的是正常 JS 文本（含 >0xFF 的码点），原样返回。 */
        const v = entry.value;
        let byteLike = true;
        let hasHigh = false;
        for (let i = 0; i < v.length; i++) {
          const c = v.charCodeAt(i);
          if (c > 0xFF) { byteLike = false; break; }
          if (c >= 0x80) hasHigh = true;
        }
        if (byteLike && hasHigh) {
          const bytes = new Uint8Array(v.length);
          for (let i = 0; i < v.length; i++) bytes[i] = v.charCodeAt(i);
          return getUtil().utf8Decode(bytes);
        }
        return v;
      }
      default: return entry.value;
    }
  }

  function get(doc, key) {
    return decode(findEntry(doc, key));
  }

  function encodeValue(type, value, asByteString) {
    switch (type) {
      case 'I': return String(Math.trunc(Number(value) || 0));
      case 'F': return String(numberToFloat32Bits(value));
      case 'D': return numberToFloat64Bits(value);
      case 'U': {
        const str = String(value === undefined || value === null ? '' : value);
        if (asByteString) return bytesToLatin1(getUtil().utf8Encode(str));
        return str;
      }
      case 'S':
      default: return String(value === undefined || value === null ? '' : value);
    }
  }

  /** 按条目已有类型写值；条目不存在时返回 false（不擅自新增字段）。 */
  function set(doc, key, value) {
    const e = findEntry(doc, key);
    if (!e) return false;
    e.value = encodeValue(e.type, value, !!doc.byteString);
    e.touched = true;
    return true;
  }

  /** 浅表：所有 key → 解码值（同名 key 后者覆盖前者，SAI 文件里没出现过重名）。 */
  function all(doc) {
    const out = {};
    for (const block of doc.blocks) {
      for (const e of block) if (e.key !== undefined) out[e.key] = decode(e);
    }
    return out;
  }

  /**
   * .saitgrp 的成员表：槽位 → 工具 id（文件里写作 `槽位=工具id` 的裸行）。
   * @returns {Array<{slot:number, id:number}>} 按文件出现顺序
   */
  function slots(doc) {
    const out = [];
    for (const block of doc.blocks) {
      for (const e of block) if (e.kind === 'slot') out.push({ slot: e.slot, id: e.id });
    }
    return out;
  }

  /** 改某个槽位的工具 id；槽位不存在则追加到第一个含成员表的块（没有就新建一块）。 */
  function setSlot(doc, slot, id) {
    for (const block of doc.blocks) {
      for (const e of block) {
        if (e.kind === 'slot' && e.slot === slot) { e.id = Number(id); return true; }
      }
    }
    const target = doc.blocks.find(function (b) { return b.some(function (e) { return e.kind === 'slot'; }); });
    if (target) { target.push({ kind: 'slot', slot: Number(slot), id: Number(id) }); }
    else { doc.blocks.push([{ kind: 'slot', slot: Number(slot), id: Number(id) }]); }
    return true;
  }

  /** 删除某个槽位；返回是否删到。 */
  function removeSlot(doc, slot) {
    for (const block of doc.blocks) {
      for (let i = 0; i < block.length; i++) {
        const e = block[i];
        if (e.kind === 'slot' && e.slot === Number(slot)) { block.splice(i, 1); return true; }
      }
    }
    return false;
  }

  /** 键 → 类型表（用于文档/报告，不参与转换）。 */
  function keyTypes(doc) {
    const out = {};
    for (const block of doc.blocks) {
      for (const e of block) if (e.key !== undefined) out[e.key] = e.type;
    }
    return out;
  }

  /**
   * 以文本模板为底，写出一个新文件：只覆盖模板里已存在的字段。
   * @param {string} templateText 原文件文本（latin1）
   * @param {object} overrides key → 值
   */
  function createFrom(templateText, overrides, opts) {
    const doc = parse(templateText, opts);
    Object.keys(overrides || {}).forEach(function (k) { set(doc, k, overrides[k]); });
    return doc;
  }

  /* ---------- 格式识别（给 convert.detect 用的只读入口） ---------- */
  /**
   * 是否是 SAI2 原生预设文本（.saitdat/.saitgrp/.saitset/.saitlnk）。
   * 判据：前 8KB 是文本、含若干 `key=类型:值` 行、以 `--EOF--` 收尾。
   */
  function isSai2Preset(bytes) {
    if (!bytes || bytes.length < 12 || bytes.length > 2 * 1024 * 1024) return false;
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i];
      if (b === 0) return false;
      if (b < 9 || (b > 13 && b < 32)) return false;
    }
    let text;
    if (typeof Buffer !== 'undefined') text = Buffer.from(bytes).toString('latin1');
    else {
      text = '';
      for (let i = 0; i < bytes.length; i += 8192)
        text += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    if (text.indexOf('--EOF--') < 0) return false;
    return /(^|\n)[A-Za-z_][A-Za-z0-9_]*=[IUSFD]:/.test(text) || /(^|\n)\d+=\d+(\n|$)/.test(text);
  }

  /**
   * 粗识别一个 SAI2 预设：工具 / 组 / 集合 / 别名。
   * 只做结构判断与名称提取，不做参数语义映射。
   */
  function identify(bytes) {
    let text;
    if (typeof bytes === 'string') text = bytes;
    else if (typeof Buffer !== 'undefined') text = Buffer.from(bytes).toString('latin1');
    else text = Array.prototype.map.call(bytes, function (c) { return String.fromCharCode(c); }).join('');
    const doc = parse(text);
    const vals = all(doc);
    if (vals.tarid !== undefined || vals.tarcat !== undefined) {
      return { kind: 'link', name: null, target: vals.tarid, cat: vals.tarcat };
    }
    if (vals.curgid !== undefined || vals.newgid !== undefined || vals.tabno !== undefined) {
      return { kind: 'set', name: null };
    }
    const slotList = slots(doc);
    if (slotList.length || vals.vsbpos !== undefined || vals.csrbid0 !== undefined) {
      return { kind: 'group', name: vals.name || null, slots: slotList };
    }
    return { kind: 'tool', name: vals.name || null, keyCount: Object.keys(vals).length };
  }

  const KIND_LABEL = { tool: '工具', group: '工具组', set: '工具集状态', link: '工具别名' };

  // [原生工具字段, 下限, 上限]。散布图案参数由工具和 INI 共用。
  const scatterFields = {
    ShapeSize:['scatsiz',1,5000], WxHJitter:['scatwhj',0,100], Density:['scatden',0,100],
    AngleControl:['scatanc',0,2], Angle:['scatang',-180,180], AngleJitter:['scatanj',0,100],
    Scaling:['scatscl',0,200], SizeJitter:['scatszj',0,100], Spacing:['scatspc',1,1000],
    Scattering:['scatsct',0,1000], Count:['scatcnt',1,20], CountJitter:['scatcnj',0,100],
    AllDirScattering:['scataldf',0,1], GaussianDistribution:['scatgauf',0,1],
    AbsoluteSize:['scatabsf',0,1], IntegerPosition:['scatintf',0,1], HighQualitySampling:['scathqsf',0,1],
    ColJitter:['scatcolj',0,100], HueJitter:['scathuej',0,100], SaturationJitter:['scatsatj',0,100],
    BrightnessJitter:['scatbrij',0,100], ApplyToEachShape:['scataesf',0,1]
  };

  function scatterOverrides(text) {
    const fields = new Map();
    for (const block of parse(text).blocks) for (const e of block) {
      if (!e.key) continue;
      const valid = !fields.has(e.key) && e.type === 'I' && /^[+-]?\d+$/.test(e.value);
      fields.set(e.key, valid ? Number(e.value) : NaN);
    }
    const ini = {}, attrs = {};
    // 工具中的浓度和逐印章流量独立。后者只接管 Density。
    const opacity = fields.get('curdens'), hardness = fields.get('scathard');
    if (opacity >= 0 && opacity <= 100) ini.Opacity = opacity;
    if (hardness >= 0 && hardness <= 100) ini.EdgeHardness = hardness;
    for (const [key, attr] of [['minsize','minSizeRatio'],['mindens','minOpacityRatio']]) {
      const value = fields.get(key);
      if (value >= 0 && value <= 100) attrs[attr] = value / 100;
    }
    for (const [key, attr] of [['szprsf','pressureSize'],['dnprsf','pressureOpacity']]) {
      const value = fields.get(key);
      if (value === 0 || value === 1) attrs[attr] = value === 1;
    }
    // 次图案有独立的 _2、_3 字段，不能用主图案覆盖它。
    if (!fields.has('scatpno') || fields.get('scatpno') === 0) {
      for (const [name, [key, min, max]] of Object.entries(scatterFields)) {
        const value = fields.get(key);
        if (value >= min && value <= max) ini[name] = value;
      }
      const width = fields.get('scatwth');
      if (width >= -99 && width <= 99) ini.WxHRatio = width < 0 ? '100:' + (100 + width) : (100 - width) + ':100';
    }
    return {ini, attrs};
  }

  function nativeFiles(profile, brushes, files, opts) {
    const pressureOff = !!(opts && (opts.pressure === false || (opts.pressure === undefined && opts.pressureMode === 'off')));
    const util = isNode() ? require('./util.js') : root.BC.util;
    if (!brushes.length) throw new Error('没有可写出的 SAI2 原生工具');
    if (profile.maxTool + brushes.length > 2147483647) throw new Error('SAI2 工具编号不足');
    const dir = '新增文件/settings/custool/nrm/';
    const out = [];
    const put = (rel, text) => out.push({ rel, data: util.utf8Encode(text) });
    const group = ['vsbpos=I:0', 'name=U:' + profile.label, 'vkc=I:0',
      'csrbid0=I:0', 'csrbid1=I:0', 'csrbid2=I:0', 'prvbid0=I:0', 'prvbid1=I:0', 'prvbid2=I:0', '.'];
    const pct = (value, fallback) => Number.isFinite(value) ? Math.max(0, Math.min(100, Math.round(value * 100))) : fallback;
    const iniFiles = files.filter(f => f.rel.endsWith('.ini'));
    brushes.forEach((b, i) => {
      const id = profile.maxTool + i + 1;
      const doc = parse(profile.template, { byteString: false });
      const size = Math.max(1, Math.min(50000, Math.round((b.sizePx || 40) * 10)));
      // Native INIs may omit defaults or retain decimals. The scatter
      // tool stores integers and must not inherit unrelated template values.
      const signed = Math.round(Number.isFinite(b.angle) ? b.angle : 0) % 360;
      const values = {
        scatspc:Math.max(1, Math.min(1000, Math.round(Number.isFinite(b.spacingPct) ? b.spacingPct : 25))),
        scatang:signed > 180 ? signed - 360 : signed < -180 ? signed + 360 : signed,
        scatanc:(b.angleFollowStroke === false || b.bruRotationMode === 0 || b.dynamicsControlAngle === 0) ? 0 :
          (b.dynamicsControlAngle === 6 || b.bruRotationMode === 1 || b.angleFollowStroke === true) ? 1 :
          (b.dynamicsControlAngle === 3 || b.dynamicsControlAngle === 4 || (b.tiltAngleDyn || 0) > 0) ? 2 : 0,
        name:b.sai2ShapeName, vkc:0, addt:'', fomgid:0, fomcat:4, fomnam:b.sai2ShapeName,
        // 原生 UI 实测 cursize=500 显示 50.0px，scatsiz=500 则是 500px。
        cursize:size, scatsiz:Math.max(1, Math.round(size / 10)), scatabsf:0,
        // 素材 INI 可以省略默认值。不要带入模板笔的散布、抖动、缩放和颜色变化。
        scatscl:100, scatszj:0, scatanj:0, scatsct:0, scatcnt:1, scatcnj:0, scataldf:0,
        scatgauf:0, scatintf:0, scathqsf:0, scatcolj:0, scathuej:0, scatsatj:0, scatbrij:0, scataesf:0,
        scatwth:0, scatwhj:0, curszscl:1, scatszscl:1, curdens:pct(b.opacity,100),
        minsize:pct(b.minSizeRatio,0), mindens:pct(b.minOpacityRatio,0),
        szprsf:pressureOff ? 0 : (b.pressureSize ? 1 : 0), dnprsf:pressureOff ? 0 : (b.pressureOpacity ? 1 : 0), szsens:100, dnsens:100,
        scathard:pct(b.hardness,100), scatden:pct(b.flowPct,100), scatpno:0,
        texgid:0, texcat:b.sai2TextureName ? 2 : 0, texnam:b.sai2TextureName,
        texval:pct(b.textureDepth,100), texinvf:b.textureInverted ? 1 : 0,
        texscl:Math.max(1, Math.min(1000, Math.round((b.textureScale || 1) * 100)))
      };
      for (const line of util.utf8Decode(iniFiles[i].data).split(/\r?\n/)) {
        // 正值缩短宽度，负值缩短高度。以本次实际输出的 INI 为准，保留宽形素材。
        const ratio = /^WxHRatio\s*=\s*(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)\s*$/.exec(line);
        if (ratio) {
          const w = Number(ratio[1]), h = Number(ratio[2]);
          if (w > 0 && h > 0) values.scatwth = Math.sign(h - w) * Math.min(99, Math.round(100 * Math.abs(h - w) / Math.max(w, h)));
        }
        const match = /^(\w+)\s*=\s*([+-]?\d+(?:\.\d+)?)\s*$/.exec(line);
        if (match && Object.prototype.hasOwnProperty.call(scatterFields, match[1])) {
          const [key, min, max] = scatterFields[match[1]], value = Number(match[2]);
          if (value >= min && value <= max) values[key] = Math.round(value);
        }
      }
      for (const [key, value] of Object.entries(values)) {
        if (typeof value === 'string' && /[\r\n\0]/.test(value)) throw new Error('SAI2 工具名称含有非法字符');
        if (!set(doc, key, value) && ['name','fomcat','fomnam','cursize','curdens','texcat','texnam','szprsf','dnprsf'].includes(key))
          throw new Error('SAI2 散布模板缺少必要字段 ' + key);
      }
      put(dir + id + '.saitdat', stringify(doc));
      group.push(i + '=' + id);
    });
    put(dir + '_' + profile.groupId + '.saitgrp', group.concat('.', '--EOF--', '').join('\n'));
    put('登记新组/_0.saitset', profile.updated);
    put('原索引备份/_0.saitset', profile.original);
    put('导入说明.txt', [
      'SAI2 原生散布工具实验包 · ' + profile.label + ' · ' + brushes.length + ' 支',
      '仅适用于本次选择的 settings。请先完全退出 SAI2，备份整个 settings，在副本上测试。',
      '1. 对比原索引备份和当前 settings/custool/nrm/_0.saitset。若不同或导出后改过设置，请重新生成。',
      '2. 合并“新增文件”中的 settings 到测试副本。遇到同名文件不要覆盖，请重新生成。',
      '3. 最后用“登记新组”中的 _0.saitset 替换副本的 settings/custool/nrm/_0.saitset。',
      '4. 启动 SAI2 检查新标签页、笔尖和纹理。已在 Preview.2026.07.02b 复测基础尺寸、纵横比、流量与浓度。数位笔压感曲线待验证，未映射项沿用模板。',
      '如未显示或笔迹异常，请退出并还原完整备份。多个独立导出的包不能直接叠加。'
    ].join('\r\n'));
    return out;
  }

  const api = {
    nativeFiles, scatterOverrides,
    parse: parse,
    stringify: stringify,
    get: get,
    set: set,
    all: all,
    slots: slots,
    setSlot: setSlot,
    removeSlot: removeSlot,
    keyTypes: keyTypes,
    createFrom: createFrom,
    decode: decode,
    isSai2Preset: isSai2Preset,
    identify: identify,
    KIND_LABEL: KIND_LABEL,
    encodeValue: encodeValue,
    float32BitsToNumber: float32BitsToNumber,
    numberToFloat32Bits: numberToFloat32Bits,
    float64BitsToNumber: float64BitsToNumber,
    numberToFloat64Bits: numberToFloat64Bits,
    TYPES: TYPES
  };
  if (isNode()) module.exports = api;
  else {
    const r = root || (typeof globalThis !== 'undefined' ? globalThis : this);
    r.BC = Object.assign(r.BC || {}, { sai2dat: api });
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
