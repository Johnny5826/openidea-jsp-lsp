'use strict';

const { PRIMITIVES, parseType, skipBalanced, tokenize } = require('./java');

const ASSIGN_OPS = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=']);
const BINARY_PREC = {
  '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5,
  '==': 6, '!=': 6, '<': 7, '>': 7, '<=': 7, '>=': 7, 'instanceof': 7,
  '<<': 8, '>>': 8, '>>>': 8,
  '+': 9, '-': 9, '*': 10, '/': 10, '%': 10
};

class Scope {
  constructor(parent) {
    this.parent = parent || null;
    this.vars = new Map();
  }

  declare(name, entry) {
    this.vars.set(name, entry);
  }

  lookup(name) {
    let s = this;
    while (s) {
      if (s.vars.has(name)) return s.vars.get(name);
      s = s.parent;
    }
    return null;
  }

  child() { return new Scope(this); }
}

function nodeSpan(node, s, e) {
  return { s: node ? node.s : s, e: node ? node.e : e };
}

class ExprParser {
  constructor(tokens, start, end, env, ctx, index, options) {
    this.tokens = tokens;
    this.i = start;
    this.end = end;
    this.env = env;
    this.ctx = ctx;
    this.index = index;
    this.options = options || {};
    this.lastNode = null;
  }

  peek(k) {
    const i = this.i + (k || 0);
    return i < this.end ? this.tokens[i] : null;
  }

  next() {
    if (this.i >= this.end) return null;
    return this.tokens[this.i++];
  }

  parse() {
    const node = this.parseAssignment();
    return { node, next: this.i };
  }

  parseAssignment() {
    const left = this.parseTernary();
    const t = this.peek();
    if (t && ASSIGN_OPS.has(t.v)) {
      this.i++;
      const right = this.parseAssignment();
      return { kind: 'assign', op: t.v, left, right, type: left ? left.type : right.type, s: left ? left.s : t.s, e: right ? right.e : t.e };
    }
    return left;
  }

  parseTernary() {
    const cond = this.parseBinary(1);
    if (this.peek() && this.peek().v === '?') {
      this.i++;
      const thenNode = this.parseAssignment();
      if (this.peek() && this.peek().v === ':') this.i++;
      const elseNode = this.parseAssignment();
      const type = thenNode && elseNode && thenNode.type && thenNode.type.kind !== 'unknown' ? thenNode.type : (thenNode ? thenNode.type : null);
      return { kind: 'ternary', cond, then: thenNode, else: elseNode, type, s: cond ? cond.s : thenNode.s, e: elseNode ? elseNode.e : thenNode.e };
    }
    return cond;
  }

  parseBinary(minPrec) {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (!t) break;
      const op = t.v === 'instanceof' ? 'instanceof' : t.v;
      const prec = BINARY_PREC[op];
      if (prec === undefined || prec < minPrec) break;
      this.i++;
      let right = null;
      let type = null;
      if (op === 'instanceof') {
        if (this.peek() && this.peek().t === 'id') {
          const tn = this.next();
          const tr = parseType(this.tokens, this.i - 1, this.end, '');
          if (tr && tr.name) this.i = tr.next;
          right = { kind: 'type', name: tr ? tr.name : tn.v, type: null, s: tn.s, e: tn.e };
        }
        type = { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
      } else {
        right = this.parseBinary(prec + 1);
        type = binaryResultType(op, left ? left.type : null, right ? right.type : null);
      }
      left = { kind: 'binary', op, left, right, type, s: left ? left.s : t.s, e: right ? right.e : t.e };
    }
    return left;
  }

  parseUnary() {
    const t = this.peek();
    if (!t) return { kind: 'unknown', type: null, s: 0, e: 0 };
    if (['!', '~', '+', '-', '++', '--'].includes(t.v)) {
      this.i++;
      const operand = this.parseUnary();
      let type = operand ? operand.type : null;
      if (t.v === '!') type = { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
      return { kind: 'unary', op: t.v, operand, type, s: t.s, e: operand ? operand.e : t.e };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let node = this.parsePrimary();
    while (this.i < this.end) {
      const t = this.peek();
      if (!t) break;
      if (t.v === '.') {
        this.i++;
        const nt = this.peek();
        if (!nt) break;
        if (nt.v === 'class') {
          this.i++;
          node = { kind: 'classref', base: node, type: { kind: 'unknown', name: 'Class', args: [], dims: 0 }, s: node.s, e: nt.e };
          continue;
        }
        if (nt.t === 'id' || nt.t === 'kw') {
          this.i++;
          const nameTok = nt;
          const member = this.makeMember(node, nameTok.v, nameTok);
          node = member;
          continue;
        }
        if (nt.v === 'this' || nt.v === 'super') {
          this.i++;
          node = { kind: 'member', base: node, name: nt.v, type: null, s: node.s, e: nt.e };
          continue;
        }
        break;
      }
      if (t.v === '[') {
        this.i++;
        const idx = this.parseAssignment();
        if (this.peek() && this.peek().v === ']') this.i++;
        const elem = elementOf(node ? node.type : null);
        node = { kind: 'index', base: node, index: idx, type: elem, s: node ? node.s : t.s, e: this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e };
        continue;
      }
      if (t.v === '(') {
        const callStart = node ? node.s : t.s;
        this.i++;
        const args = [];
        while (this.i < this.end) {
          if (this.peek() && this.peek().v === ')') { this.i++; break; }
          const arg = this.parseAssignment();
          if (arg) args.push(arg);
          if (this.peek() && this.peek().v === ',') { this.i++; continue; }
          if (this.peek() && this.peek().v === ')') { this.i++; break; }
          break;
        }
        node = this.makeCall(node, args, callStart, this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e);
        continue;
      }
      if (t.v === '::') {
        this.i++;
        if (this.peek()) this.i++;
        node = { kind: 'methodref', base: node, type: { kind: 'unknown', name: 'Function', args: [], dims: 0 }, s: node ? node.s : t.s, e: this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e };
        continue;
      }
      if (t.v === '++' || t.v === '--') { this.i++; continue; }
      break;
    }
    return node;
  }

  parsePrimary() {
    const t = this.peek();
    if (!t) return { kind: 'unknown', type: null, s: 0, e: 0 };
    const startTok = t;
    if (t.v === '(') {
      const close = skipBalanced(this.tokens, this.i, '(', ')', this.end);
      if (close < this.end && this._looksLikeCast(this.i, close)) {
        const ty = parseType(this.tokens, this.i + 1, close, '');
        this.i = close + 1;
        const operand = this.parseUnary();
        const resolved = this.resolveTypeRef(ty);
        return { kind: 'cast', type: resolved, operand, s: startTok.s, e: operand ? operand.e : (this.tokens[close] ? this.tokens[close].e : startTok.e), typeName: ty ? ty.name : '' };
      }
      this.i++;
      const inner = this.parseAssignment();
      if (this.peek() && this.peek().v === ')') this.i++;
      return { kind: 'paren', expr: inner, type: inner ? inner.type : null, s: startTok.s, e: this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : startTok.e };
    }
    if (t.v === 'new') return this.parseNew();
    if (t.t === 'str' || t.t === 'chr' || t.t === 'num') {
      this.i++;
      let type;
      let value = t.v;
      if (t.t === 'str') {
        type = { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0, raw: 'String' };
        value = decodeJavaString(t.v);
      } else if (t.t === 'chr') {
        type = { kind: 'primitive', primitiveName: 'char', name: 'char', args: [], dims: 0 };
        value = t.v.slice(1, -1);
      } else {
        type = this.numberType(t.v);
      }
      return { kind: 'literal', value, raw: t.v, type, s: t.s, e: t.e };
    }
    if (t.v === 'true' || t.v === 'false') {
      this.i++;
      return { kind: 'literal', value: t.v, type: { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.v === 'null') {
      this.i++;
      return { kind: 'literal', value: 'null', type: { kind: 'unknown', name: 'null', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.v === 'this') {
      this.i++;
      const type = this.thisType();
      return { kind: 'this', type, s: t.s, e: t.e };
    }
    if (t.v === 'super') {
      this.i++;
      const type = this.superType();
      return { kind: 'super', type, s: t.s, e: t.e };
    }
    if (t.t === 'id' || (t.t === 'kw' && !['return', 'if', 'for', 'while', 'switch', 'case', 'throw', 'try', 'catch', 'finally', 'else', 'do', 'break', 'continue', 'default'].includes(t.v))) {
      this.i++;
      return this.makeName(t.v, t);
    }
    this.i++;
    return { kind: 'unknown', value: t.v, type: null, s: t.s, e: t.e };
  }

  parseNew() {
    const start = this.next();
    const ty = parseType(this.tokens, this.i, this.end, '');
    if (!ty.name) return { kind: 'unknown', type: null, s: start.s, e: start.e };
    this.i = ty.next;
    let args = [];
    if (this.peek() && this.peek().v === '(') {
      this.i++;
      while (this.i < this.end) {
        if (this.peek() && this.peek().v === ')') { this.i++; break; }
        const arg = this.parseAssignment();
        if (arg) args.push(arg);
        if (this.peek() && this.peek().v === ',') { this.i++; continue; }
        if (this.peek() && this.peek().v === ')') { this.i++; break; }
        break;
      }
    }
    while (this.peek() && this.peek().v === '[') {
      this.i++;
      if (this.peek() && this.peek().v !== ']') this.parseAssignment();
      if (this.peek() && this.peek().v === ']') this.i++;
    }
    if (this.peek() && this.peek().v === '{') {
      const close = skipBalanced(this.tokens, this.i, '{', '}', this.end);
      this.i = close + 1;
    }
    const resolved = this.resolveTypeRef(ty);
    return { kind: 'new', typeName: ty.name, type: resolved, args, s: start.s, e: this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : start.e };
  }

  _looksLikeCast(open, close) {
    if (close + 1 >= this.end) return false;
    const inner = parseType(this.tokens, open + 1, close, '');
    if (!inner || !inner.name || inner.next !== close) return false;
    const after = this.tokens[close + 1];
    if (!after) return false;
    if (inner.name === '?' || inner.name === 'void') return false;
    if (PRIMITIVES.has(inner.name)) return true;
    const resolved = this.index.resolveClass(inner.name, this.ctx);
    if (resolved) return true;
    if (/^[A-Z]/.test(inner.name) && (after.t === 'id' || after.t === 'lit' || after.v === '(' || after.v === 'new' || after.t === 'num' || after.t === 'str')) return true;
    return false;
  }

  makeName(name, tok) {
    let entry = this.env ? this.env.lookup(name) : null;
    let type = entry ? entry.type : null;
    let isClass = false;
    let classInfo = null;
    if (!entry) {
      const cls = this.index.resolveClass(name, this.ctx);
      if (cls) {
        isClass = true;
        classInfo = cls;
        type = classType(cls);
      }
    }
    if (!entry && !isClass) {
      const st = this.resolveStaticImportName(name);
      if (st) { entry = st; type = st.type; }
    }
    return { kind: 'name', name, type, decl: entry ? entry.decl : null, isClass, classInfo, qualifiedName: isClass ? classInfo.fqn : (entry ? null : name), staticImport: entry && entry.staticImport, s: tok.s, e: tok.e };
  }

  makeMember(base, name, tok) {
    const node = { kind: 'member', base, name, type: null, memberInfo: null, isClass: false, classInfo: null, s: base ? base.s : tok.s, e: tok.e, nameStart: tok.s, nameEnd: tok.e };
    if (!base) return node;
    if (base.isClass && base.classInfo) {
      const field = this.index.findFields(base.classInfo, name)[0];
      if (field) {
        node.type = this.fieldType(field.owner, field.field, base.type);
        node.memberInfo = { kind: 'field', field: field.field, owner: field.owner };
        return node;
      }
      node.type = null;
      return node;
    }
    const bt = base.type;
    if (!bt) {
      if (base.qualifiedName) {
        const fqn = base.qualifiedName + '.' + name;
        const cls = this.index.resolveClass(fqn, this.ctx);
        if (cls) {
          node.isClass = true;
          node.classInfo = cls;
          node.type = classType(cls);
        }
        node.qualifiedName = fqn;
      }
      return node;
    }
    if (bt.dims > 0) {
      if (name === 'length') node.type = { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
      return node;
    }
    if (bt.kind === 'class' && bt.classInfo) {
      if (this.index.isMap(bt) && ['size', 'isEmpty', 'keySet', 'values', 'entrySet', 'get', 'containsKey'].includes(name)) {
        node.type = this.specialMapMember(bt, name);
        return node;
      }
      if (this.index.isListLike(bt) && ['size', 'isEmpty', 'get', 'iterator', 'stream'].includes(name)) {
        node.type = this.specialListMember(bt, name);
        return node;
      }
      const prop = this.index.findProperty(bt.classInfo, name);
      if (prop) {
        if (prop.kind === 'method') {
          node.type = this.methodReturnType({ method: prop.method, owner: prop.owner, subst: {} }, bt.args);
          node.memberInfo = prop;
        } else {
          node.type = this.fieldType(prop.owner, prop.field, bt);
          node.memberInfo = prop;
        }
      }
    }
    return node;
  }

  makeCall(callee, args, s, e) {
    const node = { kind: 'call', callee, args, type: null, methods: [], s, e };
    if (!callee) return node;
    const argc = args ? args.length : 0;
    if (callee.kind === 'member') {
      const base = callee.base;
      const bt = base ? base.type : null;
      if (base && base.isClass && base.classInfo) {
        const ms = this.index.findMethods(base.classInfo, callee.name, argc, { staticOnly: true, typeArgs: base.type ? base.type.args : [] });
        if (ms.length) {
          node.methods = ms;
          node.type = this.methodReturnType(ms[0], base.type ? base.type.args : []);
        }
        return node;
      }
      if (bt && bt.kind === 'class' && bt.classInfo) {
        const ms = this.index.findMethods(bt.classInfo, callee.name, argc, { typeArgs: bt.args });
        if (ms.length) {
          node.methods = ms;
          node.type = this.methodReturnType(ms[0], bt.args);
          return node;
        }
        if (this.index.isMap(bt)) {
          node.type = this.specialMapMember(bt, callee.name);
          return node;
        }
        if (this.index.isListLike(bt)) {
          node.type = this.specialListMember(bt, callee.name);
          return node;
        }
      }
      if (bt && bt.dims > 0) return node;
      return node;
    }
    if (callee.kind === 'name') {
      const owner = this.ctx && this.ctx.owner;
      if (owner && owner.methods) {
        const ms = this.index.findMethods(this.ownerInfo(), callee.name, argc);
        if (ms.length) {
          node.methods = ms;
          node.type = this.methodReturnType(ms[0], []);
          return node;
        }
      }
      const ms = this.resolveStaticImportMethods(callee.name, argc);
      if (ms.length) {
        node.methods = ms;
        node.type = this.methodReturnType(ms[0], []);
      }
      return node;
    }
    if (callee.kind === 'new') {
      node.type = callee.type;
      return node;
    }
    return node;
  }

  ownerInfo() {
    if (!this.ctx || !this.ctx.owner) return null;
    if (this.ctx.ownerInfo) return this.ctx.ownerInfo;
    if (this.index && this.ctx.owner.fqn && this.index.classes.has(this.ctx.owner.fqn)) return this.index.classes.get(this.ctx.owner.fqn);
    const info = { decl: this.ctx.owner, file: { filePath: this.ctx.filePath, packageName: this.ctx.packageName || '', imports: this.ctx.imports || [], external: false }, fqn: this.ctx.owner.fqn || '', name: this.ctx.owner.name, kind: this.ctx.owner.kind, path: this.ctx.filePath };
    this.ctx.ownerInfo = info;
    return info;
  }

  thisType() {
    const info = this.ownerInfo();
    return info ? classType(info) : { kind: 'unknown', name: 'this', args: [], dims: 0 };
  }

  superType() {
    const info = this.ownerInfo();
    if (!info) return { kind: 'unknown', name: 'super', args: [], dims: 0 };
    const supers = this.index.directSupertypes(info, {});
    return supers.length ? classType(supers[0].info, supers[0].args) : { kind: 'unknown', name: 'super', args: [], dims: 0 };
  }

  resolveTypeRef(ty) {
    if (!ty) return null;
    if (ty.name === '<>') return { kind: 'unknown', name: '?', args: [], dims: 0 };
    return this.index.resolveTypeRef(ty, this.ctx, this.options.subst || null);
  }

  fieldType(owner, field, baseType) {
    const subst = {};
    const ps = owner.decl.typeParams || [];
    const args = baseType && baseType.args ? baseType.args : [];
    for (let i = 0; i < ps.length; i++) if (args[i]) subst[ps[i]] = args[i];
    return this.index.resolveTypeRef(field.type, this.index.classContext(owner), subst);
  }

  methodReturnType(res, baseArgs) {
    if (!res || !res.method) return null;
    const owner = res.owner;
    const subst = Object.assign({}, res.subst || {});
    const ps = owner.decl.typeParams || [];
    const args = baseArgs || [];
    for (let i = 0; i < ps.length; i++) if (args[i]) subst[ps[i]] = args[i];
    if (!res.method.returnType) return null;
    return this.index.resolveTypeRef(res.method.returnType, this.index.classContext(owner), subst);
  }

  specialMapMember(t, name) {
    const k = this.index.mapKeyType(t);
    const v = this.index.mapValueType(t);
    const unk = { kind: 'unknown', name: '?', args: [], dims: 0 };
    if (name === 'size') return { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
    if (name === 'isEmpty') return { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
    if (name === 'get') return v || unk;
    if (name === 'containsKey') return { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
    if (name === 'keySet') return { kind: 'class', name: 'Set', fqn: 'java.util.Set', args: [k || unk], dims: 0, raw: 'Set' };
    if (name === 'values') return { kind: 'class', name: 'Collection', fqn: 'java.util.Collection', args: [v || unk], dims: 0, raw: 'Collection' };
    if (name === 'entrySet') return { kind: 'class', name: 'Set', fqn: 'java.util.Set', args: [{ kind: 'class', name: 'Map.Entry', fqn: 'java.util.Map.Entry', args: [k || unk, v || unk], dims: 0, raw: 'Map.Entry' }], dims: 0, raw: 'Set' };
    return unk;
  }

  specialListMember(t, name) {
    const e = this.index.elementType(t);
    const unk = { kind: 'unknown', name: '?', args: [], dims: 0 };
    if (name === 'size') return { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
    if (name === 'isEmpty') return { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
    if (name === 'get') return e || unk;
    if (name === 'iterator') return { kind: 'class', name: 'Iterator', fqn: 'java.util.Iterator', args: [e || unk], dims: 0, raw: 'Iterator' };
    if (name === 'stream') return { kind: 'class', name: 'Stream', fqn: 'java.util.stream.Stream', args: [e || unk], dims: 0, raw: 'Stream' };
    return unk;
  }

  resolveStaticImportName(name) {
    const imports = (this.ctx && this.ctx.imports) || [];
    for (const imp of imports) {
      if (!imp.static) continue;
      if (imp.wildcard) {
        const cls = this.index.getClass(imp.fqn);
        if (!cls) continue;
        const f = this.index.findFields(cls, name, { staticOnly: true })[0];
        if (f) return { type: this.fieldType(f.owner, f.field, classType(cls)), decl: f.field, staticImport: true };
        const ms = this.index.findMethods(cls, name, undefined, { staticOnly: true });
        if (ms.length) return { type: this.methodReturnType(ms[0], []), decl: ms[0].method, staticImport: true };
      } else {
        const parts = imp.fqn.split('.');
        const member = parts.pop();
        if (member !== name) continue;
        const cls = this.index.getClass(parts.join('.'));
        if (!cls) continue;
        const f = this.index.findFields(cls, name, { staticOnly: true })[0];
        if (f) return { type: this.fieldType(f.owner, f.field, classType(cls)), decl: f.field, staticImport: true };
        const ms = this.index.findMethods(cls, name, undefined, { staticOnly: true });
        if (ms.length) return { type: this.methodReturnType(ms[0], []), decl: ms[0].method, staticImport: true };
      }
    }
    return null;
  }

  resolveStaticImportMethods(name, argc) {
    const out = [];
    const imports = (this.ctx && this.ctx.imports) || [];
    for (const imp of imports) {
      if (!imp.static) continue;
      let cls = null;
      if (imp.wildcard) cls = this.index.getClass(imp.fqn);
      else {
        const parts = imp.fqn.split('.');
        const member = parts.pop();
        if (member !== name) continue;
        cls = this.index.getClass(parts.join('.'));
      }
      if (!cls) continue;
      const ms = this.index.findMethods(cls, name, argc, { staticOnly: true });
      out.push(...ms);
    }
    return out;
  }

  numberType(v) {
    const s = String(v).toLowerCase().replace(/_/g, '');
    if (s.endsWith('l')) return { kind: 'primitive', primitiveName: 'long', name: 'long', args: [], dims: 0 };
    if (s.endsWith('f')) return { kind: 'primitive', primitiveName: 'float', name: 'float', args: [], dims: 0 };
    if (s.endsWith('d') || s.includes('.') || s.includes('e')) return { kind: 'primitive', primitiveName: 'double', name: 'double', args: [], dims: 0 };
    return { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
  }
}

function classType(info, args) {
  return { kind: 'class', name: info.name, fqn: info.fqn, classInfo: info, args: args || [], dims: 0, raw: info.name };
}

function elementOf(t) {
  if (!t) return null;
  if ((t.dims || 0) > 0) return Object.assign({}, t, { dims: t.dims - 1 });
  if (t.kind === 'class') {
    if (['List', 'ArrayList', 'LinkedList', 'Set', 'HashSet', 'LinkedHashSet', 'Collection', 'Iterable', 'Queue', 'Deque'].includes(t.name)) return t.args && t.args[0] ? t.args[0] : null;
    if (['Map', 'HashMap', 'LinkedHashMap', 'TreeMap'].includes(t.name)) return t.args && t.args[1] ? t.args[1] : null;
  }
  return null;
}

function binaryResultType(op, a, b) {
  const bool = { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
  if (['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(op)) return bool;
  if (op === '+' && (isStringType(a) || isStringType(b))) return { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0, raw: 'String' };
  if (['+', '-', '*', '/', '%'].includes(op)) {
    const names = [a, b].filter(Boolean).map(t => t.primitiveName || t.name);
    if (names.includes('double')) return { kind: 'primitive', primitiveName: 'double', name: 'double', args: [], dims: 0 };
    if (names.includes('float')) return { kind: 'primitive', primitiveName: 'float', name: 'float', args: [], dims: 0 };
    if (names.includes('long')) return { kind: 'primitive', primitiveName: 'long', name: 'long', args: [], dims: 0 };
    return { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
  }
  if (['<<', '>>', '>>>', '&', '|', '^'].includes(op)) return a || b;
  return a || b;
}

function isStringType(t) {
  return !!(t && ((t.kind === 'class' && (t.name === 'String' || t.name === 'CharSequence')) || t.fqn === 'java.lang.String'));
}

function decodeJavaString(raw) {
  const s = String(raw || '');
  const body = s.startsWith('"""') ? s.slice(3, -3) : s.slice(1, -1);
  return body.replace(/\\(u[0-9a-fA-F]{4}|[nrtbf'"\\])/g, (m, g) => {
    if (g[0] === 'u') return String.fromCharCode(parseInt(g.slice(1), 16));
    switch (g) {
      case 'n': return '\n';
      case 'r': return '\r';
      case 't': return '\t';
      case 'b': return '\b';
      case 'f': return '\f';
      default: return g;
    }
  });
}

function findAstAt(nodes, offset) {
  let best = null;
  const visit = n => {
    if (!n || typeof n !== 'object') return;
    if (typeof n.s === 'number' && typeof n.e === 'number' && n.s <= offset && offset <= n.e) {
      if (!best || (n.e - n.s) <= (best.e - best.s)) best = n;
      for (const k of ['base', 'callee', 'operand', 'left', 'right', 'cond', 'then', 'else', 'expr', 'index']) visit(n[k]);
      if (n.args) for (const a of n.args) visit(a);
      if (n.operand) visit(n.operand);
    }
  };
  for (const n of nodes) visit(n);
  return best;
}

function walkAst(node, fn) {
  if (!node || typeof node !== 'object') return;
  fn(node);
  for (const k of ['base', 'callee', 'operand', 'left', 'right', 'cond', 'then', 'else', 'expr', 'index']) walkAst(node[k], fn);
  if (node.args) for (const a of node.args) walkAst(a, fn);
}

module.exports = {
  Scope, ExprParser, classType, elementOf, findAstAt, walkAst, isStringType, decodeJavaString
};
