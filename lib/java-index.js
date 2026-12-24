'use strict';

const { parseJavaFile, allTypes, PRIMITIVES } = require('./java');

class ClassInfo {
  constructor(decl, file) {
    this.decl = decl;
    this.file = file;
    this.name = decl.name;
    this.fqn = decl.fqn;
    this.kind = decl.kind;
    this.external = !!file.external;
    this.path = file.filePath;
  }

  get ownerClass() {
    if (!this.decl.outer) return null;
    return null;
  }
}

function isPrimitiveName(name) {
  return PRIMITIVES.has(name);
}

function typeRefFromName(name, args, dims) {
  return { name, args: args || [], dims: dims || 0, raw: name };
}

function cloneTypeRef(t) {
  if (!t) return t;
  return { name: t.name, args: (t.args || []).map(cloneTypeRef), dims: t.dims || 0, raw: t.raw || t.name };
}

function substTypeRef(t, map) {
  if (!t) return t;
  if (map && Object.prototype.hasOwnProperty.call(map, t.name)) {
    const r = cloneTypeRef(map[t.name]);
    r.dims = (r.dims || 0) + (t.dims || 0);
    return r;
  }
  return { name: t.name, args: (t.args || []).map(a => substTypeRef(a, map)), dims: t.dims || 0, raw: t.raw || t.name };
}

class JavaIndex {
  constructor(options) {
    options = options || {};
    this.logger = options.logger;
    this.external = options.external || null;
    this.classpath = options.classpath || null;
    this.files = new Map();
    this.classes = new Map();
    this.simple = new Map();
    this.packages = new Map();
    this.externalAttempts = new Set();
    this.loadingExternal = new Set();
    this.stats = { files: 0, classes: 0, methods: 0, fields: 0, external: 0 };
  }

  addFile(filePath, text, opts) {
    opts = opts || {};
    const parsed = parseJavaFile(text, filePath);
    parsed.external = !!opts.external;
    parsed.virtualPath = opts.virtualPath || filePath;
    this.files.set(filePath, parsed);
    for (const decl of parsed.types) this._registerTree(decl, parsed);
    this.stats.files++;
    return parsed;
  }

  _registerTree(decl, file) {
    const info = new ClassInfo(decl, file);
    this.classes.set(decl.fqn, info);
    if (!this.simple.has(decl.name)) this.simple.set(decl.name, new Set());
    this.simple.get(decl.name).add(decl.fqn);
    if (!this.packages.has(file.packageName)) this.packages.set(file.packageName, new Set());
    this.packages.get(file.packageName).add(decl.fqn);
    this.stats.classes++;
    this.stats.methods += decl.methods.length;
    this.stats.fields += decl.fields.length;
    for (const n of decl.nested) this._registerTree(n, file);
  }

  removeFile(filePath) {
    const file = this.files.get(filePath);
    if (!file) return;
    for (const decl of file.types) this._unregisterTree(decl);
    this.files.delete(filePath);
  }

  _unregisterTree(decl) {
    this.classes.delete(decl.fqn);
    const s = this.simple.get(decl.name);
    if (s) { s.delete(decl.fqn); if (!s.size) this.simple.delete(decl.name); }
    for (const n of decl.nested) this._unregisterTree(n);
  }

  getAllClasses() { return Array.from(this.classes.values()); }

  getClass(fqn) {
    if (!fqn) return null;
    let info = this.classes.get(fqn);
    if (info) return info;
    if (this.loadingExternal.has(fqn)) return null;
    if (this.externalAttempts.has(fqn)) return null;
    this.externalAttempts.add(fqn);
    const loaded = this._loadExternal(fqn) || this._loadClasspath(fqn);
    return loaded || null;
  }

  /** Loads a class from the project classpath (.class in jars / WEB-INF/classes / JDK jmods). */
  _loadClasspath(fqn) {
    if (!this.classpath) return null;
    try {
      const loaded = this.classpath.resolve(fqn);
      if (!loaded || !loaded.decl) return null;
      const file = loaded.file;
      file.external = true;
      if (!file.virtualPath) file.virtualPath = file.filePath;
      this.files.set(file.filePath, file);
      for (const decl of file.types) this._registerTree(decl, file);
      const info = this.classes.get(fqn);
      if (info) {
        this.stats.external++;
        const parts = fqn.split('.');
        if (parts.length >= 2) {
          const nestedKey = parts.slice(-2).join('.');
          if (nestedKey !== info.name) {
            if (!this.simple.has(nestedKey)) this.simple.set(nestedKey, new Set());
            this.simple.get(nestedKey).add(fqn);
          }
        }
      }
      return info || null;
    } catch (e) {
      if (this.logger) this.logger.debug('classpath class failed', fqn, e.message);
      return null;
    }
  }

  _loadExternal(fqn) {
    if (!this.external || this.loadingExternal.has(fqn)) return null;
    this.loadingExternal.add(fqn);
    try {
      const src = this.external.resolve(fqn);
      if (!src) return null;
      const parsed = parseJavaFile(src.text, src.path);
      parsed.external = true;
      parsed.virtualPath = src.path;
      this.files.set(src.path, parsed);
      for (const decl of parsed.types) this._registerTree(decl, parsed);
      const info = this.classes.get(fqn);
      if (info) this.stats.external++;
      return info || null;
    } catch (e) {
      if (this.logger) this.logger.debug('external class failed', fqn, e.message);
      return null;
    } finally {
      this.loadingExternal.delete(fqn);
    }
  }

  resolveClassCandidates(name, ctx) {
    if (!name) return [];
    name = name.replace(/\$/g, '.');
    const out = [];
    const seen = new Set();
    const push = info => { if (info && !seen.has(info.fqn)) { seen.add(info.fqn); out.push(info); } };
    if (name.includes('.')) {
      push(this.getClass(name));
      if (ctx && ctx.packageName) push(this.getClass(`${ctx.packageName}.${name}`));
      if (ctx && ctx.owner) {
        let owner = ctx.owner;
        while (owner && owner.fqn) {
          push(this.getClass(`${owner.fqn}.${name}`));
          owner = owner.outer;
        }
      }
      if (!out.length && ctx && ctx.imports) {
        for (const imp of ctx.imports) {
          if (!imp.wildcard) push(this.getClass(`${imp.fqn}.${name}`));
        }
      }
      if (!out.length && ctx && ctx.imports) {
        for (const imp of ctx.imports) {
          if (imp.wildcard) push(this.getClass(`${imp.fqn}.${name}`));
        }
      }
      return out;
    }
    if (isPrimitiveName(name)) return out;
    if (ctx && ctx.typeParams && ctx.typeParams.includes(name)) return out;
    if (ctx && ctx.imports) {
      for (const imp of ctx.imports) {
        if (imp.static) continue;
        if (!imp.wildcard && (imp.fqn === name || imp.fqn.endsWith('.' + name))) push(this.getClass(imp.fqn));
      }
    }
    if (ctx && ctx.packageName) push(this.getClass(`${ctx.packageName}.${name}`));
    if (ctx && ctx.owner) {
      let owner = ctx.owner;
      while (owner) {
        push(this.getClass(`${owner.fqn}.${name}`));
        owner = owner.outer;
      }
    }
    if (ctx && ctx.imports) {
      for (const imp of ctx.imports) {
        if (!imp.static && imp.wildcard) push(this.getClass(`${imp.fqn}.${name}`));
      }
    }
    push(this.getClass(`java.lang.${name}`));
    const set = this.simple.get(name);
    if (set) {
      const sorted = Array.from(set).sort((a, b) => {
        const ai = ctx && ctx.imports ? ctx.imports.some(i => i.fqn === a) ? 0 : 1 : 1;
        const bi = ctx && ctx.imports ? ctx.imports.some(i => i.fqn === b) ? 0 : 1 : 1;
        return ai - bi || a.localeCompare(b);
      });
      for (const fqn of sorted) push(this.classes.get(fqn));
    }
    return out;
  }

  resolveClass(name, ctx) {
    return this.resolveClassCandidates(name, ctx)[0] || null;
  }

  classContext(info) {
    if (!info) return null;
    return {
      filePath: info.file.filePath,
      packageName: info.file.packageName,
      imports: info.file.imports,
      owner: info.decl,
      typeParams: info.decl.typeParams || []
    };
  }

  resolveTypeRef(typeRef, ctx, subst) {
    if (!typeRef) return { kind: 'unknown', name: '?', args: [], dims: 0, raw: '?' };
    let t = typeRef;
    if (subst && Object.prototype.hasOwnProperty.call(subst, t.name)) {
      const rep = cloneTypeRef(subst[t.name]);
      rep.dims = (rep.dims || 0) + (t.dims || 0);
      t = rep;
    }
    if (t.name === '?') {
      if (t.args && t.args.length) return this.resolveTypeRef(t.args[0], ctx, subst);
      return { kind: 'unknown', name: '?', args: [], dims: 0, raw: '?' };
    }
    if (isPrimitiveName(t.name)) {
      return { kind: 'primitive', name: t.name, primitiveName: t.name, args: [], dims: t.dims || 0, raw: t.raw || t.name };
    }
    if (ctx && ctx.typeParams && ctx.typeParams.includes(t.name)) {
      return { kind: 'typevar', name: t.name, args: [], dims: t.dims || 0, raw: t.raw || t.name };
    }
    const info = this.resolveClass(t.name, ctx);
    const args = (t.args || []).map(a => this.resolveTypeRef(a, ctx, subst));
    if (!info) return { kind: 'unknown', name: t.name, args, dims: t.dims || 0, raw: t.raw || t.name };
    return { kind: 'class', name: info.name, fqn: info.fqn, classInfo: info, args, dims: t.dims || 0, raw: t.raw || t.name };
  }

  supertypes(info, typeArgs) {
    if (!info) return [];
    const ctx = this.classContext(info);
    const subst = {};
    const params = info.decl.typeParams || [];
    for (let i = 0; i < params.length; i++) {
      if (typeArgs && typeArgs[i]) subst[params[i]] = typeArgs[i];
    }
    const out = [];
    const seen = new Set();
    const add = (ref, args) => {
      const resolved = this.resolveTypeRef(ref, ctx, subst);
      if (resolved.kind !== 'class' || !resolved.classInfo) return;
      if (seen.has(resolved.classInfo.fqn)) return;
      seen.add(resolved.classInfo.fqn);
      out.push({ info: resolved.classInfo, args: resolved.args, ref: resolved });
      const nextSubst = {};
      const ps = resolved.classInfo.decl.typeParams || [];
      for (let i = 0; i < ps.length; i++) if (resolved.args[i]) nextSubst[ps[i]] = resolved.args[i];
      const inherited = this.supertypes(resolved.classInfo, resolved.args);
      for (const x of inherited) if (!seen.has(x.info.fqn)) { seen.add(x.info.fqn); out.push(x); }
    };
    for (const e of info.decl.extends || []) add(e, typeArgs);
    for (const e of info.decl.implements || []) add(e, typeArgs);
    return out;
  }

  _superInfos(info) {
    return this.supertypes(info);
  }

  directSupertypes(info, subst) {
    if (!info) return [];
    const ctx = this.classContext(info);
    const out = [];
    const seen = new Set();
    const add = ref => {
      const r = this.resolveTypeRef(ref, ctx, subst);
      if (r.kind !== 'class' || !r.classInfo || seen.has(r.classInfo.fqn)) return;
      seen.add(r.classInfo.fqn);
      out.push({ info: r.classInfo, args: r.args });
    };
    for (const e of info.decl.extends || []) add(e);
    for (const e of info.decl.implements || []) add(e);
    return out;
  }

  findMethods(info, name, argc, options) {
    options = options || {};
    const results = [];
    const seen = new Set();
    const initialSubst = {};
    const typeArgs = options.typeArgs || [];
    const ownParams = info ? (info.decl.typeParams || []) : [];
    for (let i = 0; i < ownParams.length; i++) if (typeArgs[i]) initialSubst[ownParams[i]] = typeArgs[i];
    const visit = (cls, subst, depth) => {
      if (!cls || depth > 12 || seen.has(cls.fqn)) return;
      seen.add(cls.fqn);
      for (const m of cls.decl.methods) {
        if (m.name !== name) continue;
        if (argc !== undefined && argc !== null) {
          const hasVarargs = m.params.some(p => p.varargs);
          const ok = argc === m.params.length || (hasVarargs && argc >= m.params.length - 1);
          if (!ok) continue;
        }
        if (options.staticOnly && !m.modifiers.includes('static')) continue;
        results.push({ method: m, owner: cls, subst: subst || {} });
      }
      for (const s of this.directSupertypes(cls, subst || {})) {
        const ps = s.info.decl.typeParams || [];
        const map = {};
        for (let i = 0; i < ps.length; i++) if (s.args[i]) map[ps[i]] = s.args[i];
        visit(s.info, map, depth + 1);
      }
    };
    visit(info, initialSubst, 0);
    if (!results.length && !options.staticOnly) {
      const synth = this.synthesizeLombok(info, name, argc);
      if (synth) results.push(synth);
    }
    return results;
  }

  synthesizeLombok(info, name, argc) {
    if (!info) return null;
    const seen = new Set();
    const visit = (cls, depth) => {
      if (!cls || depth > 10 || seen.has(cls.fqn)) return null;
      seen.add(cls.fqn);
      const annotations = (cls.decl.annotations || []).map(a => a.name);
      const hasData = annotations.some(n => /(^|\.)(Data|Value)$/.test(n));
      const hasGetter = annotations.some(n => /(^|\.)(Getter|Data|Value)$/.test(n));
      const hasSetter = annotations.some(n => /(^|\.)(Setter|Data)$/.test(n));
      if (hasGetter || hasSetter) {
        for (const field of cls.decl.fields) {
          const fann = (field.annotations || []).map(a => a.name);
          const fieldGetter = hasGetter || fann.some(n => /(^|\.)(Getter|Data|Value)$/.test(n));
          const fieldSetter = hasSetter || fann.some(n => /(^|\.)(Setter|Data)$/.test(n));
          const cap = field.name.charAt(0).toUpperCase() + field.name.slice(1);
          const isBool = field.type && /^(boolean|Boolean)$/.test(field.type.name);
          const getterName = isBool ? `is${cap}` : `get${cap}`;
          if (fieldGetter && name === getterName && (argc === 0 || argc === undefined)) {
            return { method: this.lombokMethod(cls, field, name, field.type, [], 'getter'), owner: cls, subst: {}, synthetic: true };
          }
          if (fieldSetter && name === `set${cap}` && (argc === 1 || argc === undefined)) {
            return { method: this.lombokMethod(cls, field, name, { name: 'void', args: [], dims: 0, raw: 'void' }, [{ name: field.name, type: field.type, varargs: false }], 'setter'), owner: cls, subst: {}, synthetic: true };
          }
        }
      }
      for (const s of this.directSupertypes(cls, {})) {
        const r = visit(s.info, depth + 1);
        if (r) return r;
      }
      return null;
    };
    return visit(info, 0);
  }

  lombokMethod(owner, field, name, returnType, params, kind) {
    return {
      kind: 'method',
      name,
      constructor: false,
      returnType,
      typeParams: [],
      params,
      throws: [],
      modifiers: ['public'],
      annotations: [],
      javadoc: field.javadoc || '',
      javadocRaw: field.javadocRaw || '',
      start: field.start,
      end: field.end,
      nameStart: field.nameStart,
      nameEnd: field.nameEnd,
      bodyStart: null,
      bodyEnd: null,
      owner: owner.decl,
      synthetic: true,
      lombokKind: kind,
      field
    };
  }

  findFields(info, name, options) {
    options = options || {};
    const results = [];
    const seen = new Set();
    const visit = (cls, depth) => {
      if (!cls || depth > 12 || seen.has(cls.fqn)) return;
      seen.add(cls.fqn);
      for (const f of cls.decl.fields) {
        if (f.name !== name) continue;
        if (options.staticOnly && !f.modifiers.includes('static')) continue;
        results.push({ field: f, owner: cls });
      }
      for (const s of this.supertypes(cls)) visit(s.info, depth + 1);
    };
    visit(info, 0);
    return results;
  }

  findProperty(info, property) {
    if (!info) return null;
    const cap = property.charAt(0).toUpperCase() + property.slice(1);
    const getters = this.findMethods(info, `get${cap}`, 0).filter(x => !x.method.modifiers.includes('static'));
    if (getters.length) return { kind: 'method', method: getters[0].method, owner: getters[0].owner };
    const iss = this.findMethods(info, `is${cap}`, 0).filter(x => !x.method.modifiers.includes('static'));
    if (iss.length) return { kind: 'method', method: iss[0].method, owner: iss[0].owner };
    const fields = this.findFields(info, property);
    if (fields.length) return { kind: 'field', field: fields[0].field, owner: fields[0].owner };
    const exact = this.findMethods(info, property, 0).filter(x => !x.method.modifiers.includes('static'));
    if (exact.length) return { kind: 'method', method: exact[0].method, owner: exact[0].owner };
    return null;
  }

  findConstructors(info, argc) {
    if (!info) return [];
    return info.decl.methods.filter(m => m.constructor && (argc === undefined || m.params.length === argc));
  }

  typeToString(t, simple) {
    if (!t) return '?';
    if (t.kind === 'primitive') return t.primitiveName + '[]'.repeat(t.dims || 0);
    if (t.kind === 'array') return this.typeToString(t.element, simple) + '[]';
    if (t.kind === 'typevar') return t.name;
    if (t.kind === 'unknown') return t.name || '?';
    const base = simple ? t.name : (t.fqn || t.name);
    const args = t.args && t.args.length ? '<' + t.args.map(a => this.typeToString(a, simple)).join(', ') + '>' : '';
    return base + args + '[]'.repeat(t.dims || 0);
  }

  elementType(t) {
    if (!t) return null;
    if (t.kind === 'array' || (t.dims || 0) > 0) {
      const copy = Object.assign({}, t, { dims: (t.dims || 0) - 1 });
      return copy;
    }
    if (t.kind !== 'class') return null;
    const n = t.name;
    if (['List', 'ArrayList', 'LinkedList', 'Set', 'HashSet', 'LinkedHashSet', 'Collection', 'Iterable', 'Queue', 'Deque', 'Stream', 'Optional'].includes(n)) {
      return t.args && t.args[0] ? t.args[0] : null;
    }
    if (['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'ConcurrentHashMap'].includes(n)) {
      return t.args && t.args[1] ? t.args[1] : null;
    }
    return null;
  }

  mapValueType(t) {
    if (!t || t.kind !== 'class') return null;
    if (['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'ConcurrentHashMap'].includes(t.name)) return t.args[1] || null;
    return null;
  }

  mapKeyType(t) {
    if (!t || t.kind !== 'class') return null;
    if (['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'ConcurrentHashMap'].includes(t.name)) return t.args[0] || null;
    return null;
  }

  isMap(t) {
    return !!(t && t.kind === 'class' && ['Map', 'HashMap', 'LinkedHashMap', 'TreeMap', 'ConcurrentHashMap', 'Properties'].includes(t.name));
  }

  isListLike(t) {
    return !!(t && t.kind === 'class' && ['List', 'ArrayList', 'LinkedList', 'Set', 'HashSet', 'LinkedHashSet', 'Collection', 'Iterable', 'Queue', 'Deque'].includes(t.name));
  }

  isString(t) {
    return !!(t && ((t.kind === 'class' && ['String', 'CharSequence'].includes(t.name)) || (t.fqn === 'java.lang.String')));
  }
}

module.exports = {
  JavaIndex, ClassInfo, isPrimitiveName, typeRefFromName, cloneTypeRef, substTypeRef
};
