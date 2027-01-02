/* Binary plist (bplist00) writer + NSKeyedArchiver builder (Procreate Brush.archive) */
(function (root) {
  'use strict';
  const isNode = typeof module !== 'undefined' && module.exports && typeof process !== 'undefined';
  const util = isNode ? require('./util.js') : root.BC.util;

  const NULL_SENTINEL = Symbol('bplist.$null');
  const LEGACY_NULL_KEYS = new Set([
    'bundledShapePath', 'bundledGrainPath', 'bundledRoughnessPath',
    'bundledHeightPath', 'bundledMetallicPath', 'authorName'
  ]);

  function finiteOrZero(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }

  function Uid(value) { this.value = value; }
  function Float32(value) { this.value = finiteOrZero(value); }
  function Float64(value) { this.value = finiteOrZero(value); }

  const INTEGER_ARCHIVE_KEYS = new Set([
    'blendMode', 'burntEdgesBlendMode', 'burntEdgesBlendModeExtended',
    'dualBlendMode', 'dualBlendModeExtended', 'dynamicsGlazeType',
    'dynamicsRenderType', 'extendedBlend', 'extendedBlend2',
    'grainBlendMode', 'grainBlendModeExtended', 'grainOrientation',
    'grainRollMode', 'hoverFill', 'hoverOutline', 'mode',
    'paintpassthru', 'pencilTaperMode', 'plotSpacingVersion',
    'pressureTaperMode', 'shapeFilterMode', 'shapeOrientation',
    'shapeRollMode', 'smudgeTaperMode', 'taperVersion',
    'textureApplication', 'textureFilterMode', 'textureOrientation',
    'version', 'wetEdgesBlendMode', 'wetEdgesBlendModeExtended'
  ]);

  function wrapKeyedNumber(key, value, objClass) {
    const v = finiteOrZero(value);
    if (key === 'NS.time') return new Float64(v);
    if (INTEGER_ARCHIVE_KEYS.has(key)) return Math.round(v);
    if (objClass && objClass !== 'SilicaBrush' && objClass !== 'ValkyrieBrush' && objClass !== 'ValkyrieBrushRollParameters') return v;
    if (Number.isInteger(v) && (v < -10 || v > 1000)) return v;
    return new Float32(v);
  }

  function encodeInt(n) {
    const sizes = [1, 2, 4];
    for (const size of sizes) {
      const max = Math.pow(2, size * 8 - 1) - 1;
      // Binary plist integers shorter than 8 bytes are unsigned. Negative
      // integers must use the signed 64-bit representation.
      if (n >= 0 && n <= max) {
        const out = new Uint8Array(1 + size);
        out[0] = 0x10 | (Math.log2(size) | 0);
        const dv = new DataView(out.buffer);
        if (size === 1) dv.setInt8(1, n);
        else if (size === 2) dv.setInt16(1, n, false);
        else dv.setInt32(1, n, false);
        return out;
      }
    }
    const out = new Uint8Array(9);
    out[0] = 0x13;
    const dv = new DataView(out.buffer);
    dv.setInt32(1, Math.floor(n / 0x100000000), false);
    dv.setUint32(5, n >>> 0, false);
    return out;
  }

  function lenMarker(base, len) {
    if (len < 15) return new Uint8Array([base | len]);
    return util.concat([new Uint8Array([base | 0x0f]), encodeInt(len)]);
  }

  function encodeValue(v) {
    if (v === NULL_SENTINEL) return encodeValue('$null');
    if (v === null || v === undefined) return new Uint8Array([0x00]);
    if (v instanceof Uid) {
      const n = Math.max(1, Math.ceil((Math.floor(Math.log2(Math.max(1, v.value))) + 1) / 8));
      const out = new Uint8Array(1 + n);
      out[0] = 0x80 | (n - 1);
      let val = v.value;
      for (let i = n - 1; i >= 0; i--) { out[1 + i] = val & 0xff; val = Math.floor(val / 256); }
      return out;
    }
    if (typeof v === 'boolean') return new Uint8Array([v ? 0x09 : 0x08]);
    if (v instanceof Float32) {
      const out = new Uint8Array(5);
      out[0] = 0x22;
      new DataView(out.buffer).setFloat32(1, Number.isFinite(v.value) ? v.value : 0, false);
      return out;
    }
    if (v instanceof Float64) {
      const out = new Uint8Array(9);
      out[0] = 0x23;
      new DataView(out.buffer).setFloat64(1, Number.isFinite(v.value) ? v.value : 0, false);
      return out;
    }
    if (typeof v === 'number') {
      const num = Number.isFinite(v) ? v : 0;
      if (Number.isSafeInteger(num)) return encodeInt(num);
      const out = new Uint8Array(9);
      out[0] = 0x23;
      new DataView(out.buffer).setFloat64(1, num, false);
      return out;
    }
    if (typeof v === 'string') {
      if (/^[\x00-\x7f]*$/.test(v)) {
        return util.concat([lenMarker(0x50, v.length), util.utf8Encode(v)]);
      }
      const units = v.length;
      const body = new Uint8Array(units * 2);
      const dv = new DataView(body.buffer);
      for (let i = 0; i < units; i++) dv.setUint16(i * 2, v.charCodeAt(i), false);
      return util.concat([lenMarker(0x60, units), body]);
    }
    if (v instanceof Uint8Array) return util.concat([lenMarker(0x40, v.length), v]);
    throw new Error('bplist 不支持的值类型: ' + typeof v);
  }

  function serialize(objects, topIndex) {
    const numObjects = objects.length;
    const refSize = numObjects <= 256 ? 1 : (numObjects <= 65536 ? 2 : 4);
    const chunks = [util.utf8Encode('bplist00')];
    const offsets = [];
    let pos = 8;
    for (const obj of objects) {
      offsets.push(pos);
      let bytes;
      if (obj && obj.__raw) {
        bytes = obj.__raw;
      } else if (obj && obj.__dict) {
        const entries = obj.__dict;
        const body = new Uint8Array(entries.length * 2 * refSize);
        const dv = new DataView(body.buffer);
        for (let i = 0; i < entries.length; i++) {
          const k = entries[i][0], v = entries[i][1];
          if (refSize === 1) { body[i] = k; body[entries.length + i] = v; }
          else if (refSize === 2) { dv.setUint16(i * 2, k, false); dv.setUint16((entries.length + i) * 2, v, false); }
          else { dv.setUint32(i * 4, k, false); dv.setUint32((entries.length + i) * 4, v, false); }
        }
        bytes = util.concat([lenMarker(0xd0, entries.length), body]);
      } else if (obj && obj.__array) {
        const refs = obj.__array;
        const body = new Uint8Array(refs.length * refSize);
        const dv = new DataView(body.buffer);
        for (let i = 0; i < refs.length; i++) {
          if (refSize === 1) body[i] = refs[i];
          else if (refSize === 2) dv.setUint16(i * 2, refs[i], false);
          else dv.setUint32(i * 4, refs[i], false);
        }
        bytes = util.concat([lenMarker(obj.__arrayType || 0xa0, refs.length), body]);
      } else {
        bytes = encodeValue(obj);
      }
      chunks.push(bytes);
      pos += bytes.length;
    }
    const offsetTableOffset = pos;
    const offsetSize = offsetTableOffset > 0xffff ? 4 : 2;
    const table = new Uint8Array(offsets.length * offsetSize);
    const tdv = new DataView(table.buffer);
    for (let i = 0; i < offsets.length; i++) {
      if (offsetSize === 2) tdv.setUint16(i * 2, offsets[i], false);
      else tdv.setUint32(i * 4, offsets[i], false);
    }
    chunks.push(table);
    const trailer = new Uint8Array(32);
    const dv = new DataView(trailer.buffer);
    trailer[6] = offsetSize;
    trailer[7] = refSize;
    dv.setUint32(12, numObjects, false);      // numObjects (low 32 bits)
    dv.setUint32(20, topIndex, false);        // topObject (low 32 bits)
    dv.setUint32(28, offsetTableOffset, false);
    chunks.push(trailer);
    return util.concat(chunks);
  }

  /**
   * Build an NSKeyedArchiver archive.
   * rootScalarDict: { key: string|number|boolean|Uid }  (UID refs into archived objects)
   * className / classChain: archived class identity (e.g. "SilicaBrush")
   */
  function writeKeyedArchive(rootDict, className, classChain) {
    // NSKeyedArchiver separates primitive encodeFloat/Bool/Integer fields
    // (inline values) from encodeObject fields (UIDs). Class descriptors are
    // ordinary plist dictionaries, not archived application objects.
    const objects = [];
    const archived = [];
    const classes = new Map();
    const visiting = new Set();
    function add(obj) { objects.push(obj); return objects.length - 1; }
    function pushArchived(obj) {
      const i = add(obj);
      archived.push(i);
      return i;
    }
    function refSlot(targetIdx) {
      const ordinal = archived.indexOf(targetIdx);
      if (ordinal < 0) throw new Error('archive 引用目标未归档');
      return add(new Uid(ordinal));
    }
    function dataBytes(v) {
      if (v instanceof Uint8Array) return v;
      if (Array.isArray(v)) return new Uint8Array(v);
      throw new Error('__data 需要字节数组');
    }
    function classRef(name, chain) {
      if (!classes.has(name)) {
        const fields = [
          [add('$classname'), add(name)],
          [add('$classes'), add({__array: chain.map(add)})]
        ];
        classes.set(name, pushArchived({__dict: fields}));
      }
      return refSlot(classes.get(name));
    }
    function allocValue(v, key) {
      if (v && typeof v === 'object' && v.__data !== undefined) return pushArchived(dataBytes(v.__data));
      if (v instanceof Uint8Array) return pushArchived(v);
      if (v instanceof Uid) return pushArchived(v);
      if (v === null || v === undefined || v === NULL_SENTINEL || (v === '$null' && LEGACY_NULL_KEYS.has(key))) return archived[0];
      if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return pushArchived(v);
      if (Array.isArray(v) || typeof v === 'object') {
        if (visiting.has(v)) throw new Error('bplist 存在循环引用');
        visiting.add(v);
        try {
          const entries = [];
          const slotIdx = pushArchived({ __dict: entries });
          let name, chain;
          if (Array.isArray(v) || Object.prototype.hasOwnProperty.call(v, 'NS.objects')) {
            name = key === 'points' ? 'NSMutableArray' : 'NSArray';
            chain = name === 'NSMutableArray' ? [name, 'NSArray', 'NSObject'] : [name, 'NSObject'];
            const values = Array.isArray(v) ? v : v['NS.objects'];
            entries.push([add('NS.objects'), add({__array: values.map(x => refSlot(allocValue(x)))})]);
          } else {
            if (key === '$root') { name = className; chain = classChain; }
            else if (Object.prototype.hasOwnProperty.call(v, 'NS.time')) name = 'NSDate';
            else if (Object.prototype.hasOwnProperty.call(v, 'points')) name = 'ValkyrieMagnitudinalCurve';
            else if (key && /Roll.*Parameters$/.test(key)) name = 'ValkyrieBrushRollParameters';
            else name = 'NSDictionary';
            chain = chain || [name, 'NSObject'];
            if (name === 'NSDictionary') {
              const keys = Object.keys(v).filter(k => k !== '__class');
              entries.push([add('NS.keys'), add({__array: keys.map(k => refSlot(allocValue(k)))})]);
              entries.push([add('NS.objects'), add({__array: keys.map(k => refSlot(allocValue(v[k], k)))})]);
            } else for (const k of Object.keys(v)) {
              if (k === '__class') continue;
              const value = v[k];
              const primitive = typeof value === 'number' || typeof value === 'boolean';
              const encodedVal = typeof value === 'number' ? wrapKeyedNumber(k, value, name) : value;
              entries.push([add(k), primitive ? add(encodedVal) : refSlot(allocValue(value, k))]);
            }
          }
          entries.push([add('$class'), classRef(name, chain)]);
          return slotIdx;
        } finally {
          visiting.delete(v);
        }
      }
      throw new Error('bplist 不支持的值类型: ' + typeof v);
    }
    pushArchived(NULL_SENTINEL); // index 0：NSKeyedArchiver 的 nil 占位
    const rootIdx = allocValue(rootDict, '$root');
    // 顶层 NSKeyedArchiver 结构（这些是普通 plist 对象，不是归档对象）
    const rootKey = objects.push('root') - 1;
    const uidRoot = objects.push(new Uid(archived.indexOf(rootIdx))) - 1;
    const topDict = objects.push({ __dict: [[rootKey, uidRoot]] }) - 1;
    const objsArray = objects.push({ __array: archived.slice() }) - 1;
    const vIdx = objects.push(100000) - 1;
    const aIdx = objects.push('NSKeyedArchiver') - 1;
    const archiveEntries = [
      [objects.push('$version') - 1, vIdx],
      [objects.push('$archiver') - 1, aIdx],
      [objects.push('$top') - 1, topDict],
      [objects.push('$objects') - 1, objsArray],
    ];
    const archiveIdx = objects.push({ __dict: archiveEntries }) - 1;
    return serialize(objects, archiveIdx);
  }

  // Patch root scalar values without flattening NSKeyedArchiver's object graph.
  // Opaque primitive encodings, class objects, UIDs and unknown fields survive.
  // Omit only the named root keys, not their potentially shared UID objects.
  function patchKeyedArchive(bytes, changes, omitRootKeys = []) {
    if(!Object.keys(changes).length && !omitRootKeys.length)return new Uint8Array(bytes);
    if(util.ascii(bytes,0,8)!=='bplist00' || bytes.length<40)throw Error('不能修改非二进制archive');
    const t=bytes.length-32, os=bytes[t+6], rs=bytes[t+7];
    function uint(at,n){let v=0;for(let i=0;i<n;i++)v=v*256+bytes[at+i];return v;}
    const count=uint(t+8,8),top=uint(t+16,8),table=uint(t+24,8);
    if(!os||os>8||!rs||rs>8||count<1||count>5000000||top>=count||table<8||table>t||table+count*os>t)throw Error('archive对象表异常');
    const offsets=Array.from({length:count},(_,i)=>uint(table+i*os,os));
    const sorted=Array.from(new Set(offsets.concat(table))).sort((a,b)=>a-b),ends=new Map();
    for(let i=0;i<sorted.length-1;i++)ends.set(sorted[i],sorted[i+1]);
    function length(at){
      const info=bytes[at]&15;
      if(info<15)return {n:info,p:at+1};
      if(at+1>=table||(bytes[at+1]>>4)!==1)throw Error('archive长度标记异常');
      const size=1<<(bytes[at+1]&15);
      if(size>8||at+2+size>table)throw Error('archive长度字段越界');
      const n=uint(at+2,size);
      if(!Number.isSafeInteger(n)||n<0)throw Error('archive长度超限');
      return {n,p:at+2+size};
    }
    const objects=offsets.map(at=>{
      if(at<8||at>=table)throw Error('archive对象越界');
      const type=bytes[at]>>4;
      if(type===13){
        const q=length(at);
        if(q.n*2*rs>table-q.p)throw Error('archive字典越界');
        return {__dict:Array.from({length:q.n},(_,i)=>{
          const k=uint(q.p+i*rs,rs),v=uint(q.p+(q.n+i)*rs,rs);
          if(k>=count||v>=count)throw Error('archive字典引用越界');
          return [k,v];
        })};
      }
      if(type>=10&&type<=12){
        const q=length(at);
        if(q.n*rs>table-q.p)throw Error('archive数组越界');
        return {__array:Array.from({length:q.n},(_,i)=>{
          const v=uint(q.p+i*rs,rs);
          if(v>=count)throw Error('archive数组引用越界');
          return v;
        }),__arrayType:type<<4};
      }
      const end=ends.get(at);
      if(end===undefined||end<=at||end>table)throw Error('archive对象越界');
      return {__raw:new Uint8Array(bytes.subarray(at,end))};
    });
    function textAt(i){
      if(typeof objects[i]==='string')return objects[i];
      const at=offsets[i];
      if(at===undefined)return null;
      const type=bytes[at]>>4;
      if(type!==5&&type!==6)return null;
      const q=length(at);
      if(type===5){
        if(q.n>table-q.p)throw Error('archive字符串越界');
        return util.ascii(bytes,q.p,q.n);
      }
      if(q.n*2>table-q.p)throw Error('archive字符串越界');
      let s='';
      for(let j=0;j<q.n;j++)s+=String.fromCharCode(uint(q.p+j*2,2));
      return s;
    }
    function get(dict,key){const item=dict&&dict.__dict&&dict.__dict.find(e=>textAt(e[0])===key);return item&&item[1];}
    const archived=objects[get(objects[top],'$objects')],wrapper=objects[get(objects[top],'$top')];
    const rootRef=get(wrapper,'root'),uidAt=offsets[rootRef];
    if(!archived||!archived.__array||uidAt===undefined||(bytes[uidAt]>>4)!==8)throw Error('archive根引用异常');
    const uidLen=(bytes[uidAt]&15)+1;
    if(uidLen>8||uidAt+1+uidLen>table)throw Error('archive根引用越界');
    const rootUid=uint(uidAt+1,uidLen);
    if(rootUid>=archived.__array.length)throw Error('archive根引用越界');
    const root=objects[archived.__array[rootUid]];
    if(!root||!root.__dict)throw Error('archive根字典异常');
    function add(value){objects.push(value);return objects.length-1;}
    for(const key of Object.keys(changes)){
      const value=changes[key];
      if(value!==null&&typeof value!=='number'&&typeof value!=='boolean'&&typeof value!=='string')throw Error('archive只支持局部修改标量');
      let ref;
      if(value===null){
        if(textAt(archived.__array[0])!=='$null')throw Error('archive缺少空值引用');
        ref=add(new Uid(0));
      }else if(typeof value==='string'){
        archived.__array.push(add(value));ref=add(new Uid(archived.__array.length-1));
      }else if(typeof value==='number'){
        ref=add(wrapKeyedNumber(key,value));
      }else ref=add(value);
      const pair=root.__dict.find(e=>textAt(e[0])===key);
      if(pair)pair[1]=ref;else root.__dict.push([add(key),ref]);
    }
    if(omitRootKeys.length){
      const omit=new Set(omitRootKeys);
      root.__dict=root.__dict.filter(([key])=>!omit.has(textAt(key)));
    }
    return serialize(objects,top);
  }

  const api = { Uid, serialize, writeKeyedArchive, patchKeyedArchive };
  if (isNode) module.exports = api;
  else root.BC = Object.assign(root.BC || {}, { bplist: api });
})(typeof globalThis !== 'undefined' ? globalThis : this);
