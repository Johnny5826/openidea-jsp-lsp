'use strict';

// Minimal JVM class file parser (JVMS 4). Produces declaration objects shaped
// like lib/java.js so classes that only exist as .class (jars, WEB-INF/classes,
// JDK jmods) can be resolved, hovered and navigated to.

const PRIMITIVES = { B: 'byte', C: 'char', D: 'double', F: 'float', I: 'int', J: 'long', S: 'short', Z: 'boolean', V: 'void' };

class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }
  u1() {
    return this.buf[this.pos++];
  }
  u2() {
    const v = this.buf.readUInt16BE(this.pos);
    this.pos += 2;
    return v;
  }
  u4() {
    const v = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n) {
    const b = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    return b;
  }
  skip(n) {
    this.pos += n;
  }
}

function parseConstantPool(r) {
  const count = r.u2();
  const cp = new Array(count);
  for (let i = 1; i < count; i++) {
    const tag = r.u1();
    switch (tag) {
      case 1: {
        const len = r.u2();
        cp[i] = { tag, value: r.bytes(len).toString('utf8') };
        break;
      }
      case 3:
        cp[i] = { tag, value: r.u4() | 0 };
        break;
      case 4: {
        const v = r.buf.readFloatBE(r.pos);
        r.skip(4);
        cp[i] = { tag, value: v };
        break;
      }
      case 5:
      case 6:
        cp[i] = { tag, value: null };
        r.skip(8);
        i++;
        break;
      case 7:
        cp[i] = { tag, nameIndex: r.u2() };
        break;
      case 8:
        cp[i] = { tag, stringIndex: r.u2() };
        break;
      case 9:
      case 10:
      case 11:
        cp[i] = { tag, classIndex: r.u2(), nameAndTypeIndex: r.u2() };
        break;
      case 12:
        cp[i] = { tag, nameIndex: r.u2(), descriptorIndex: r.u2() };
        break;
      case 15:
        cp[i] = { tag, referenceKind: r.u1(), referenceIndex: r.u2() };
        break;
      case 16:
        cp[i] = { tag, descriptorIndex: r.u2() };
        break;
      case 17:
      case 18:
        cp[i] = { tag, bootstrapMethodAttrIndex: r.u2(), nameAndTypeIndex: r.u2() };
        break;
      case 19:
      case 20:
        cp[i] = { tag, index: r.u2() };
        break;
      default:
        throw new Error('bad constant pool tag ' + tag + ' at ' + i);
    }
  }
  return cp;
}

function cpUtf8(cp, idx) {
  const e = cp[idx];
  return e && e.tag === 1 ? e.value : '';
}

function cpClassName(cp, idx) {
  const e = cp[idx];
  if (!e || e.tag !== 7) return '';
  return cpUtf8(cp, e.nameIndex);
}

function binaryToFqn(name) {
  return String(name || '')
    .replace(/\//g, '.')
    .replace(/\$/g, '.');
}

function parseFieldDescriptor(desc, pos) {
  let dims = 0;
  while (desc[pos] === '[') {
    dims++;
    pos++;
  }
  const c = desc[pos];
  if (PRIMITIVES[c]) {
    const n = PRIMITIVES[c];
    return { type: { name: n, args: [], dims, raw: n + '[]'.repeat(dims) }, next: pos + 1 };
  }
  if (c === 'L') {
    const end = desc.indexOf(';', pos);
    if (end < 0) throw new Error('bad descriptor ' + desc);
    const fqn = binaryToFqn(desc.slice(pos + 1, end));
    return { type: { name: fqn, args: [], dims, raw: fqn + '[]'.repeat(dims) }, next: end + 1 };
  }
  throw new Error('bad descriptor ' + desc);
}

function parseMethodDescriptor(desc) {
  if (desc[0] !== '(') throw new Error('bad method descriptor ' + desc);
  let pos = 1;
  const params = [];
  while (pos < desc.length && desc[pos] !== ')') {
    const r = parseFieldDescriptor(desc, pos);
    params.push({ name: 'arg' + params.length, type: r.type, varargs: false, annotations: [], start: 0, end: 0 });
    pos = r.next;
  }
  pos++;
  const ret = parseFieldDescriptor(desc, pos);
  return { params, returnType: ret.type };
}

// Generic signatures (JVMS 4.7.9.1): only enough to keep type arguments and
// type variables; anything unrecognised falls back to the raw descriptor.
class SigParser {
  constructor(str) {
    this.s = str;
    this.i = 0;
  }
  peek() {
    return this.s[this.i];
  }
  typeParams() {
    const names = [];
    if (this.peek() !== '<') return names;
    this.i++;
    while (this.i < this.s.length && this.peek() !== '>') {
      const start = this.i;
      while (this.i < this.s.length && this.s[this.i] !== ':') this.i++;
      if (this.i > start) names.push(this.s.slice(start, this.i));
      while (this.peek() === ':') {
        this.i++;
        if (this.peek() === ':' || this.peek() === '>') continue;
        this.type();
      }
    }
    if (this.peek() === '>') this.i++;
    return names;
  }
  type() {
    const c = this.peek();
    if (PRIMITIVES[c]) {
      this.i++;
      return { name: PRIMITIVES[c], args: [], dims: 0, raw: PRIMITIVES[c] };
    }
    if (c === '[') {
      this.i++;
      const t = this.type();
      return { name: t.name, args: t.args, dims: (t.dims || 0) + 1, raw: t.raw + '[]' };
    }
    if (c === 'T') {
      const end = this.s.indexOf(';', this.i);
      const n = end < 0 ? this.s.slice(this.i + 1) : this.s.slice(this.i + 1, end);
      this.i = end < 0 ? this.s.length : end + 1;
      return { name: n, args: [], dims: 0, raw: n };
    }
    if (c === 'L') return this.classType();
    return { name: '?', args: [], dims: 0, raw: '?' };
  }
  classType() {
    this.i++;
    let fqn = '';
    let args = [];
    while (this.i < this.s.length) {
      const c = this.peek();
      if (c === ';') {
        this.i++;
        break;
      }
      if (c === '<') {
        args = this.typeArgs();
        continue;
      }
      if (c === '.') {
        fqn += '.';
        this.i++;
        continue;
      }
      const start = this.i;
      while (this.i < this.s.length && !'<;.'.includes(this.s[this.i])) this.i++;
      const part = this.s.slice(start, this.i);
      if (part) fqn += part;
    }
    fqn = fqn.replace(/\//g, '.').replace(/\$/g, '.');
    return { name: fqn, args, dims: 0, raw: fqn };
  }
  typeArgs() {
    const out = [];
    this.i++;
    while (this.i < this.s.length && this.peek() !== '>') {
      const c = this.peek();
      if (c === '*') {
        this.i++;
        out.push({ name: '?', args: [], dims: 0, raw: '?' });
        continue;
      }
      if (c === '+' || c === '-') {
        this.i++;
        out.push(this.type());
        continue;
      }
      out.push(this.type());
    }
    if (this.peek() === '>') this.i++;
    return out;
  }
}

function parseClassSignature(sig) {
  const p = new SigParser(sig);
  const typeParams = p.typeParams();
  const superType = p.type();
  const interfaces = [];
  while (p.i < p.s.length) {
    const t = p.type();
    if (!t || !t.name || t.name === '?') break;
    interfaces.push(t);
  }
  return { typeParams, superType, interfaces };
}

function parseMethodSignature(sig) {
  const p = new SigParser(sig);
  const typeParams = p.typeParams();
  if (p.peek() === '(') p.i++;
  const params = [];
  while (p.i < p.s.length && p.peek() !== ')') params.push(p.type());
  if (p.peek() === ')') p.i++;
  const returnType = p.type();
  const throws = [];
  while (p.i < p.s.length && p.peek() === '^') {
    p.i++;
    throws.push(p.type());
  }
  return { typeParams, params, returnType, throws };
}

function classModifiers(a) {
  const m = [];
  if (a & 0x0001) m.push('public');
  if (a & 0x0010) m.push('final');
  if (a & 0x0400) m.push('abstract');
  return m;
}

function fieldModifiers(a) {
  const m = [];
  if (a & 0x0001) m.push('public');
  else if (a & 0x0002) m.push('private');
  else if (a & 0x0004) m.push('protected');
  if (a & 0x0008) m.push('static');
  if (a & 0x0010) m.push('final');
  if (a & 0x0040) m.push('volatile');
  if (a & 0x0080) m.push('transient');
  return m;
}

function methodModifiers(a) {
  const m = [];
  if (a & 0x0001) m.push('public');
  else if (a & 0x0002) m.push('private');
  else if (a & 0x0004) m.push('protected');
  if (a & 0x0008) m.push('static');
  if (a & 0x0010) m.push('final');
  if (a & 0x0020) m.push('synchronized');
  if (a & 0x0100) m.push('native');
  if (a & 0x0400) m.push('abstract');
  return m;
}

/**
 * Parses one class file. Returns `{ decl, file }` where `file` is shaped like
 * the result of `parseJavaFile` (types = [decl], text = ''), and `decl` like the
 * parser's class declaration (methods, fields, extends, implements, …).
 */
function parseClassFile(buf, virtualPath) {
  const r = new Reader(buf);
  if (r.u4() !== 0xcafebabe) throw new Error('not a class file');
  r.u2();
  r.u2();
  const cp = parseConstantPool(r);
  const access = r.u2();
  const thisClass = r.u2();
  const superClass = r.u2();
  const interfacesCount = r.u2();
  const interfaceIndexes = [];
  for (let i = 0; i < interfacesCount; i++) interfaceIndexes.push(r.u2());

  const fqn = binaryToFqn(cpClassName(cp, thisClass));
  const dot = fqn.lastIndexOf('.');
  const pkg = dot > 0 ? fqn.slice(0, dot) : '';
  const name = fqn.slice(dot + 1);
  const kind = access & 0x2000 ? 'annotation' : access & 0x0200 ? 'interface' : access & 0x4000 ? 'enum' : 'class';

  const decl = {
    kind,
    name,
    fqn,
    nameStart: 0,
    nameEnd: 0,
    start: 0,
    end: 0,
    bodyStart: 0,
    bodyEnd: 0,
    modifiers: classModifiers(access),
    annotations: [],
    typeParams: [],
    extends: [],
    implements: [],
    permits: [],
    javadoc: '',
    javadocRaw: '',
    methods: [],
    fields: [],
    nested: [],
    enumConstants: [],
    outer: null,
    filePath: virtualPath
  };

  const fieldsCount = r.u2();
  for (let i = 0; i < fieldsCount; i++) {
    const facc = r.u2();
    const fn = cpUtf8(cp, r.u2());
    const fd = cpUtf8(cp, r.u2());
    let sig = null;
    const ac = r.u2();
    for (let a = 0; a < ac; a++) {
      const an = cpUtf8(cp, r.u2());
      const alen = r.u4();
      const end = r.pos + alen;
      if (an === 'Signature') sig = cpUtf8(cp, r.u2());
      r.pos = end;
    }
    let type;
    try {
      type = sig ? new SigParser(sig).type() : parseFieldDescriptor(fd, 0).type;
    } catch (_) {
      try {
        type = parseFieldDescriptor(fd, 0).type;
      } catch (_e) {
        type = { name: 'Object', args: [], dims: 0, raw: 'Object' };
      }
    }
    decl.fields.push({
      kind: 'field',
      name: fn,
      type,
      modifiers: fieldModifiers(facc),
      annotations: [],
      javadoc: '',
      javadocRaw: '',
      start: 0,
      end: 0,
      nameStart: 0,
      nameEnd: 0,
      initStart: null,
      initEnd: null,
      owner: decl
    });
  }

  const methodsCount = r.u2();
  for (let i = 0; i < methodsCount; i++) {
    const macc = r.u2();
    const mn = cpUtf8(cp, r.u2());
    const md = cpUtf8(cp, r.u2());
    let sig = null;
    let exceptions = [];
    const ac = r.u2();
    for (let a = 0; a < ac; a++) {
      const an = cpUtf8(cp, r.u2());
      const alen = r.u4();
      const end = r.pos + alen;
      if (an === 'Signature') sig = cpUtf8(cp, r.u2());
      else if (an === 'Exceptions') {
        const n = r.u2();
        for (let k = 0; k < n; k++) {
          const fq = binaryToFqn(cpClassName(cp, r.u2()));
          exceptions.push({ name: fq, args: [], dims: 0, raw: fq });
        }
      }
      r.pos = end;
    }
    if (mn === '<clinit>') continue;
    if (macc & 0x1000) continue; // synthetic
    let parsed;
    try {
      parsed = parseMethodDescriptor(md);
    } catch (_) {
      continue;
    }
    let params = parsed.params;
    let returnType = parsed.returnType;
    let typeParams = [];
    let throwsList = exceptions;
    if (sig) {
      try {
        const s = parseMethodSignature(sig);
        typeParams = s.typeParams || [];
        if (s.params && s.params.length === params.length) {
          params = params.map((p, idx) => Object.assign({}, p, { type: s.params[idx] }));
        }
        if (s.returnType && s.returnType.name) returnType = s.returnType;
        if (s.throws && s.throws.length) throwsList = s.throws;
      } catch (_) {}
    }
    const ctor = mn === '<init>';
    decl.methods.push({
      kind: 'method',
      name: ctor ? name : mn,
      constructor: ctor,
      returnType: ctor ? null : returnType,
      typeParams,
      params,
      throws: throwsList,
      modifiers: methodModifiers(macc),
      annotations: [],
      javadoc: '',
      javadocRaw: '',
      start: 0,
      end: 0,
      nameStart: 0,
      nameEnd: 0,
      bodyStart: null,
      bodyEnd: null,
      bodyStartTok: -1,
      bodyEndTok: -1,
      owner: decl,
      paramText: ''
    });
  }

  const classAttrs = r.u2();
  let sigSuper = null;
  let sigInterfaces = null;
  for (let a = 0; a < classAttrs; a++) {
    const an = cpUtf8(cp, r.u2());
    const alen = r.u4();
    const end = r.pos + alen;
    if (an === 'Signature') {
      const sig = cpUtf8(cp, r.u2());
      try {
        const s = parseClassSignature(sig);
        decl.typeParams = s.typeParams || [];
        if (s.superType && s.superType.name) sigSuper = s.superType;
        sigInterfaces = s.interfaces || [];
      } catch (_) {}
    }
    r.pos = end;
  }

  const superRef = sigSuper || (superClass ? { name: binaryToFqn(cpClassName(cp, superClass)), args: [], dims: 0, raw: '' } : null);
  if (superRef) superRef.raw = superRef.raw || superRef.name;
  let ifaceRefs = sigInterfaces;
  if (!ifaceRefs || !ifaceRefs.length) {
    ifaceRefs = interfaceIndexes.map(idx => {
      const fq = binaryToFqn(cpClassName(cp, idx));
      return { name: fq, args: [], dims: 0, raw: fq };
    });
  }
  if (kind === 'interface') {
    decl.extends = ifaceRefs;
    decl.implements = [];
  } else {
    decl.extends = superRef ? [superRef] : [];
    decl.implements = ifaceRefs;
  }

  const file = {
    filePath: virtualPath,
    text: '',
    packageName: pkg,
    imports: [],
    types: [decl],
    tokens: [],
    external: true
  };
  return { decl, file };
}

module.exports = { parseClassFile, parseFieldDescriptor, parseMethodDescriptor };
