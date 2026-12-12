'use strict';

const { classType } = require('./java-expr');

const IMPLICIT = {
  pageContext: 'javax.servlet.jsp.PageContext',
  request: 'javax.servlet.http.HttpServletRequest',
  response: 'javax.servlet.http.HttpServletResponse',
  session: 'javax.servlet.http.HttpSession',
  application: 'javax.servlet.ServletContext',
  config: 'javax.servlet.ServletConfig',
  out: 'javax.servlet.jsp.JspWriter',
  page: 'java.lang.Object',
  exception: 'java.lang.Throwable'
};

const SCOPE_NAMES = new Set(['pageScope', 'requestScope', 'sessionScope', 'applicationScope']);
const JSTL_FUNCTIONS = 'org.apache.taglibs.standard.functions.Functions';

function mapType(key, value) {
  return { kind: 'class', name: 'Map', fqn: 'java.util.Map', args: [key, value], dims: 0, raw: 'Map' };
}

function stringType() {
  return { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0, raw: 'String' };
}

function objectType() {
  return { kind: 'class', name: 'Object', fqn: 'java.lang.Object', args: [], dims: 0, raw: 'Object' };
}

function boolType() {
  return { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
}

class ElEnvironment {
  constructor(index, options) {
    options = options || {};
    this.index = index;
    this.ctx = options.ctx || { filePath: '', packageName: '', imports: [], owner: null, typeParams: [] };
    this.attributes = options.attributes || [];
    this.locals = options.locals || [];
    this.functions = options.functions || new Map();
    this.implicitCache = new Map();
    this.fnClass = undefined;
  }

  implicitType(name) {
    if (this.implicitCache.has(name)) return this.implicitCache.get(name);
    let type = null;
    if (IMPLICIT[name]) {
      const info = this.index.resolveClass(IMPLICIT[name], this.ctx);
      type = info ? classType(info) : { kind: 'unknown', name: IMPLICIT[name], args: [], dims: 0 };
    } else if (name === 'param' || name === 'header' || name === 'initParam' || name === 'pageScope' || name === 'requestScope' || name === 'sessionScope' || name === 'applicationScope') {
      type = mapType(stringType(), stringType());
    } else if (name === 'paramValues' || name === 'headerValues') {
      type = mapType(stringType(), { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 1, raw: 'String[]' });
    } else if (name === 'cookie') {
      const ci = this.index.resolveClass('javax.servlet.http.Cookie', this.ctx);
      type = mapType(stringType(), ci ? classType(ci) : objectType());
    }
    this.implicitCache.set(name, type);
    return type;
  }

  isImplicit(name) {
    return Object.prototype.hasOwnProperty.call(IMPLICIT, name) || ['param', 'paramValues', 'header', 'headerValues', 'cookie', 'initParam', 'pageScope', 'requestScope', 'sessionScope', 'applicationScope'].includes(name);
  }

  lookupLocal(name, offset) {
    if (!this.locals || !this.locals.length) return null;
    let best = null;
    for (const l of this.locals) {
      if (l.name !== name) continue;
      if (l.start !== undefined && offset !== undefined && offset < l.start) continue;
      if (l.end !== undefined && offset !== undefined && offset > l.end) continue;
      if (!best || (l.start || 0) >= (best.start || 0)) best = l;
    }
    return best;
  }

  _rank(entry) {
    const t = entry && entry.type;
    if (!t) return 4;
    if (t.kind === 'class' && t.classInfo && !this.index.isMap(t) && !this.index.isListLike(t)) return 0;
    if (t.kind === 'class' && t.classInfo) return this.index.isMap(t) ? 2 : 1;
    if (t.kind === 'class') return 3;
    if (t.kind === 'primitive') return 3;
    return 4;
  }

  _sort(entries) {
    return entries.slice().sort((a, b) => this._rank(a) - this._rank(b));
  }

  lookup(name, offset) {
    const local = this.lookupLocal(name, offset);
    if (local) return [local];
    const attrs = this.attributes.filter(a => a.name === name);
    if (attrs.length) return this._sort(attrs);
    if (name === 'pageScope' || name === 'requestScope' || name === 'sessionScope' || name === 'applicationScope') {
      return [{ name, type: { kind: 'scope', scope: name.replace('Scope', ''), name }, source: 'implicit' }];
    }
    if (this.isImplicit(name)) return [{ name, type: this.implicitType(name), source: 'implicit' }];
    return [];
  }

  lookupScoped(scope, name, offset) {
    if (scope === 'page') {
      const local = this.lookupLocal(name, offset);
      if (local) return [local];
      return this._sort(this.attributes.filter(a => a.name === name));
    }
    const attrs = this.attributes.filter(a => a.name === name && (a.scope === scope || !a.scope));
    if (attrs.length) return this._sort(attrs);
    return this._sort(this.attributes.filter(a => a.name === name));
  }

  resolveFunction(prefix, name, argc) {
    const uri = this.functions.get(prefix);
    if (prefix === 'fn' || uri === 'http://java.sun.com/jsp/jstl/functions') {
      if (this.fnClass === undefined) {
        this.fnClass = this.index.resolveClass(JSTL_FUNCTIONS, this.ctx);
      }
      if (!this.fnClass) return [];
      return this.index.findMethods(this.fnClass, name, argc, { staticOnly: true }).map(r => Object.assign(r, { fnPrefix: prefix }));
    }
    const info = uri ? this.index.resolveClass(uri, this.ctx) : null;
    if (info) return this.index.findMethods(info, name, argc, { staticOnly: true }).map(r => Object.assign(r, { fnPrefix: prefix }));
    return [];
  }
}

class ElResolver {
  constructor(index, env) {
    this.index = index;
    this.env = env;
  }

  name(name, s, e) {
    const entries = this.env.lookup(name, s);
    if (entries.length) {
      return { kind: 'name', name, type: entries[0].type, entries, entry: entries[0], s, e };
    }
    return { kind: 'name', name, type: null, entries: [], entry: null, s, e };
  }

  functionRef(prefix, name, s, e) {
    return { kind: 'function', prefix, name, type: null, s, e };
  }

  property(base, key, s, e, keyStart, keyEnd) {
    const pos = { s, e, keyStart: keyStart === undefined ? e - key.length : keyStart, keyEnd: keyEnd === undefined ? e : keyEnd };
    if (!base) return Object.assign({ kind: 'property', key, type: null }, pos);
    if (base.type && base.type.kind === 'scope') {
      const entries = this.env.lookupScoped(base.type.scope, key, s);
      return Object.assign({ kind: 'property', base, key, type: entries.length ? entries[0].type : null, entries, scopeKey: key }, pos);
    }
    const baseTypes = base.entries && base.entries.length ? base.entries.map(x => x.type) : (base.type ? [base.type] : []);
    for (const t of baseTypes) {
      if (!t) continue;
      if (t.kind === 'class' && (t.fqn === 'java.util.Map.Entry' || t.name === 'Map.Entry')) {
        if (key === 'key') return Object.assign({ kind: 'property', base, key, type: t.args[0] || objectType() }, pos);
        if (key === 'value') return Object.assign({ kind: 'property', base, key, type: t.args[1] || objectType() }, pos);
      }
      if (this.index.isMap(t)) {
        const v = this.index.mapValueType(t) || objectType();
        return Object.assign({ kind: 'mapkey', base, key, type: v, mapType: t }, pos);
      }
      if (t.kind === 'class' && t.classInfo) {
        const prop = this.index.findProperty(t.classInfo, key);
        if (prop) {
          if (prop.kind === 'method') {
            return Object.assign({ kind: 'property', base, key, type: this.index.resolveTypeRef(prop.method.returnType, this.index.classContext(prop.owner), this.subst(prop.owner, t.args)), memberInfo: prop }, pos);
          }
          return Object.assign({ kind: 'property', base, key, type: this.index.resolveTypeRef(prop.field.type, this.index.classContext(prop.owner), this.subst(prop.owner, t.args)), memberInfo: prop }, pos);
        }
      }
      if (t.kind === 'class' && this.index.isListLike(t)) {
        if (key === 'size') return Object.assign({ kind: 'property', base, key, type: { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 } }, pos);
        if (key === 'empty') return Object.assign({ kind: 'property', base, key, type: boolType() }, pos);
      }
    }
    return Object.assign({ kind: 'property', base, key, type: null }, pos);
  }

  subst(owner, args) {
    const subst = {};
    const ps = owner.decl.typeParams || [];
    for (let i = 0; i < ps.length; i++) if (args && args[i]) subst[ps[i]] = args[i];
    return subst;
  }

  index(base, idx, s, e) {
    const t = base ? base.type : null;
    if (!t) return { kind: 'index', base, index: idx, type: null, s, e };
    if (this.index.isMap(t)) {
      return { kind: 'index', base, index: idx, type: this.index.mapValueType(t) || objectType(), mapType: t, s, e };
    }
    const el = this.index.elementType(t);
    if (el) return { kind: 'index', base, index: idx, type: el, s, e };
    return { kind: 'index', base, index: idx, type: null, s, e };
  }

  call(callee, args, s, e) {
    if (!callee) return { kind: 'call', callee, args, type: null, s, e };
    if (callee.kind === 'function') {
      const ms = this.env.resolveFunction(callee.prefix, callee.name, args.length);
      return { kind: 'call', callee, args, methods: ms, type: ms.length ? this.methodType(ms[0], []) : null, s, e };
    }
    const base = callee.base;
    const bt = base ? base.type : null;
    if (bt && bt.kind === 'class' && bt.classInfo) {
      const ms = this.index.findMethods(bt.classInfo, callee.key, args.length, { typeArgs: bt.args });
      return { kind: 'call', callee, args, methods: ms, type: ms.length ? this.methodType(ms[0], bt.args) : null, s, e };
    }
    if (bt && this.index.isMap(bt) && callee.key === 'get') {
      return { kind: 'call', callee, args, type: this.index.mapValueType(bt) || objectType(), s, e };
    }
    return { kind: 'call', callee, args, type: null, s, e };
  }

  methodType(res, baseArgs) {
    if (!res || !res.method || !res.method.returnType) return null;
    const subst = Object.assign({}, res.subst || {});
    const ps = res.owner.decl.typeParams || [];
    for (let i = 0; i < ps.length; i++) if (baseArgs && baseArgs[i]) subst[ps[i]] = baseArgs[i];
    return this.index.resolveTypeRef(res.method.returnType, this.index.classContext(res.owner), subst);
  }
}

module.exports = { ElEnvironment, ElResolver, IMPLICIT, JSTL_FUNCTIONS, stringType, objectType, boolType, mapType };
