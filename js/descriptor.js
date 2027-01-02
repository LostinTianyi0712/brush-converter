/* Photoshop Action Descriptor parser (used by ABR desc blocks) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  let U = null;
  function util() { if (!U) U = isNode ? require('./util.js') : root.BC.util; return U; }

  const MAX_DEPTH = 60;
  const MAX_STR = 1 << 20;

  function Reader(bytes, pos) { this.b = bytes; this.p = pos || 0; }
  Reader.prototype = {
    need: function (n) { if (n < 0 || this.p + n > this.b.length) throw new Error('descriptor 数据截断'); },
    u8: function () { this.need(1); return this.b[this.p++]; },
    u16: function () { this.need(2); const v = (this.b[this.p] << 8) | this.b[this.p + 1]; this.p += 2; return v; },
    i32: function () { this.need(4); const b = this.b, p = this.p; this.p += 4; return (b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]; },
    u32: function () { this.need(4); const b = this.b, p = this.p; this.p += 4; return ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0; },
    f64: function () { this.need(8); const v = util().f64(this.b, this.p); this.p += 8; return v; },
    f32be: function () { this.need(4); const v = new DataView(this.b.buffer, this.b.byteOffset + this.p, 4).getFloat32(0, false); this.p += 4; return v; },
    raw: function (n) { this.need(n); const v = this.b.subarray(this.p, this.p + n); this.p += n; return v; },
    left: function () { return this.b.length - this.p; }
  };

  /* 【第196轮】所有「u32 当计数」的地方都必须先过这里：
     第189轮审查 P1-#3 的反例是 52 字节 ABR 里声明 1e8 个路径点，旧代码照单全收，
     主线程解析耗时 2.6s（0xFFFFFFFF 推算约 110s），界面直接卡死。
     unit 是「每项最少多少字节」，n*unit 超过剩余字节就说明文件是坏的。 */
  function guardCount(r, n, unit, what) {
    if (!Number.isFinite(n) || n < 0) throw new Error("descriptor " + what + " 计数非法: " + n);
    if (n * unit > r.left()) {
      throw new Error("descriptor " + what + " 越界: " + n + " 项 × " + unit + "B > 剩余 " + r.left() + "B");
    }
    return n;
  }

  function readId(r) {
    const len = r.u32();
    if (len === 0) {
      if (r.left() < 4) throw new Error('descriptor id 截断');
      const s = util().ascii(r.b, r.p, 4); r.p += 4; return s;
    }
    if (len > MAX_STR) throw new Error('descriptor id 过长');
    if (len > r.left()) throw new Error('descriptor id 截断');
    const s = util().ascii(r.b, r.p, len); r.p += len;
    return s.replace(/\u0000+$/, '');
  }

  function readTypeTag(r) {
    if (r.left() < 4) throw new Error('descriptor 类型标记截断');
    const s = util().ascii(r.b, r.p, 4); r.p += 4; return s;
  }

  function readUnicode(r) {
    const len = r.u32();
    if (len === 0) return '';
    if (len > MAX_STR) throw new Error('descriptor 字符串过长');
    if (len * 2 > r.left()) throw new Error('descriptor 字符串截断');
    let s = '';
    for (let i = 0; i < len; i++) {
      const cu = (r.b[r.p] << 8) | r.b[r.p + 1];
      r.p += 2;
      s += String.fromCharCode(cu);
    }
    return s.replace(/\u0000+$/, '');
  }

  function readReference(r) {
    const n = r.u32();
    guardCount(r, n, 4, 'reference'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
    const items = [];
    for (let i = 0; i < n; i++) {
      const t = readTypeTag(r);
      if (t === 'prop') items.push(['prop', readUnicode(r), readId(r), readId(r)]);
      else if (t === 'Clss') items.push(['Clss', readUnicode(r), readId(r)]);
      else if (t === 'Enmr') items.push(['Enmr', readUnicode(r), readId(r), readId(r), readId(r)]);
      else if (t === 'rele') items.push(['rele', readUnicode(r), readId(r), r.i32()]);
      else if (t === 'Idnt') items.push(['Idnt', r.i32()]);
      else if (t === 'indx') items.push(['indx', r.u32()]);
      else if (t === 'name') items.push(['name', readUnicode(r), readId(r), readUnicode(r)]);
      else throw new Error('未知引用类型 ' + t);
    }
    return { type: 'ref', items };
  }

  function readValue(r, tag, depth) {
    if (depth > MAX_DEPTH) throw new Error('descriptor 嵌套过深');
    switch (tag) {
      case 'bool': return r.u8() !== 0;
      case 'long': return r.i32();
      case 'doub': return r.f64();
      case 'TEXT': return readUnicode(r);
      case 'enum': return { type: 'enum', typeId: readId(r), value: readId(r) };
      case 'UntF': return { type: 'unit', unit: readTypeTag(r), value: r.f64() };
      case 'VlLs': {
        const n = r.u32(); const arr = [];
    guardCount(r, n, 4, 'VlLs'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
        for (let i = 0; i < n; i++) {
          const t = readTypeTag(r);
          arr.push(readValue(r, t, depth + 1));
        }
        return { type: 'list', items: arr };
      }
      case 'Objc': {
        const st = r.p;
        const v = readDescriptorBody(r, depth + 1);
        v._span = [st, r.p];
        return v;
      }
      case 'tdta': { const n = r.u32(); guardCount(r, n, 1, 'data'); return { type: 'data', bytes: r.raw(n) }; }
      case 'alis': { const n = r.u32(); guardCount(r, n, 1, 'alias'); return { type: 'alias', bytes: r.raw(n) }; }
      case 'obj ': return readReference(r);
      case 'Pth ': {
        const n = r.u32();
    guardCount(r, n, 12, 'path'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
        for (let i = 0; i < n; i++) { r.u16(); r.u16(); r.u16(); r.u16(); r.u16(); r.u16(); }
        return { type: 'path', n };
      }
      case 'UnFl': {
        // PS 规范：4 字节单位签名（如 '#Pxl'）+ 单个大端 float32。
        // 旧实现把签名当 count、再按小端读 float32，纯读取路径必错。
        const unit = readTypeTag(r);
        const v = r.f32be();
        return { type: 'floatlist', items: [v], unit: unit };
      }
      case 'ObAr': {
        const n = r.u32();
    guardCount(r, n, 4, 'ObAr'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
        const desc = readDescriptorBody(r, depth + 1);
        const items = [];
        for (let i = 0; i < n; i++) {
          const t = readTypeTag(r);
          if (t === 'UnFl') {
            // Adobe 怪癖：ObAr 内的 UnFl 是「单位签名 + count + count×大端 float64」
            const unit = readTypeTag(r);
            const cnt = r.u32();
            guardCount(r, cnt, 8, 'ObAr.UnFl');
            const arr = [];
            for (let k = 0; k < cnt; k++) arr.push(r.f64());
            items.push({ tag: t, unit: unit, items: arr });
          } else {
            items.push({ tag: t, value: readValue(r, t, depth + 1) });
          }
        }
        return { type: 'objectarray', n, desc, items };
      }
      case 'type':
      case 'GlbC':
      case 'GlbO': return readDescriptorBody(r, depth + 1);
      case 'Clr ': {
        const n = r.u32();
    guardCount(r, n, 8, 'color'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
        const items = [];
        for (let i = 0; i < n; i++) { const k = readId(r); const t = readTypeTag(r); items.push([k, t, readValue(r, t, depth + 1)]); }
        return { type: 'color', items };
      }
      default: throw new Error('未知 descriptor 类型: ' + tag);
    }
  }

  function readDescriptorBody(r, depth) {
    if (depth > MAX_DEPTH) throw new Error('descriptor 嵌套过深');
    const start=r.p;
    const name = readUnicode(r);
    const classId = readId(r);
    const countAt=r.p;
    const n = r.u32();
    guardCount(r, n, 8, 'dict'); // 【第196轮】计数不得超出剩余字节（第189轮审查 P1-#3：52 字节 ABR 声明 1e8 项会卡死界面）
    const items = [];
    for (let i = 0; i < n; i++) {
      const itemStart=r.p;
      const key = readId(r);
      const tag = readTypeTag(r);
      const valueStart=r.p,value=readValue(r,tag,depth+1);
      items.push({key,tag,value,_span:[itemStart,r.p],_valueSpan:[valueStart,r.p]});
    }
    return { type: 'descriptor', name, classId, items, _span:[start,r.p], _countAt:countAt };
  }

  // Replacement payloads are already encoded by the ABR writer. Preserve every
  // unrelated item byte-for-byte, including its original charID/stringID form.
  function patchDescriptor(bytes, patches) {
    const r=new Reader(bytes,0),root=readDescriptorBody(r,0),u=util();
    function id(key){const b=u.utf8Encode(key);return u.concat([be32(b.length===4?0:b.length),b]);}
    function be32(n){return new Uint8Array([(n>>>24)&255,(n>>>16)&255,(n>>>8)&255,n&255]);}
    function apply(node,list){
      const parts=[],seen=new Set();
      for(const it of node.items){
        const local=list.filter(p=>p.path[0]===it.key);local.forEach(p=>seen.add(p.path[0]));
        const direct=local.find(p=>p.path.length===1);
        if(direct)parts.push(u.concat([bytes.subarray(it._span[0],it._valueSpan[0]-4),u.utf8Encode(direct.tag),direct.data]));
        else if(local.length && it.value && it.value.type==='descriptor'){
          parts.push(u.concat([bytes.subarray(it._span[0],it._valueSpan[0]),apply(it.value,local.map(p=>Object.assign({},p,{path:p.path.slice(1)})))]));
        }else parts.push(bytes.subarray(it._span[0],it._span[1]));
      }
      const additions=list.filter(p=>p.path.length===1&&!seen.has(p.path[0]));
      for(const p of additions)parts.push(u.concat([p.header || u.concat([id(p.path[0]),u.utf8Encode(p.tag)]),p.data]));
      return u.concat([bytes.subarray(node._span[0],node._countAt),be32(node.items.length+additions.length)].concat(parts));
    }
    return apply(root,patches);
  }

  /* Parse the ABR desc block into a list of brush presets. */
  function parseDescBlock(data) {
    const r = new Reader(data, 0);
    const fmtVersion = r.u32();
    // tolerate the 3 class-name/class-id header variants (see Photoshop spec)
    const peek = r.u32();
    if (peek === 0) {
      const next = r.u32();
      if (next === 0) { r.need(4); r.p += 4; }
      else { r.need(next); r.p += next; }
    } else if (peek === 1) {
      const ch = r.u16();
      if (ch === 0) { readId(r); }
      else {
        r.p -= 6;
        readUnicode(r); readId(r);
      }
    } else {
      r.p -= 4;
      readUnicode(r); readId(r);
    }
    const count = r.u32();
    guardCount(r, count, 8, 'descBlock');
    const root = { type: 'descriptor', name: '', classId: '', items: [] };
    for (let i = 0; i < count; i++) {
      const key = readId(r);
      const tag = readTypeTag(r);
      root.items.push({ key, tag, value: readValue(r, tag, 1) });
    }
    return { fmtVersion, root };
  }

  function getItem(desc, key) {
    if (!desc || !desc.items) return undefined;
    for (const it of desc.items) if (it.key === key) return it.value;
    return undefined;
  }

  function unitValue(v) {
    if (!v) return undefined;
    if (v.type === 'unit') return v.value;
    if (v.type === 'floatlist' && v.items.length) return v.items[0];
    return undefined;
  }

  const api = { parseDescBlock, getItem, unitValue, Reader, patchDescriptor,
    readDescriptor:function(bytes){return readDescriptorBody(new Reader(bytes,0),0);} };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { descriptor: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
