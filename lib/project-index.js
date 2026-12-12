'use strict';

const fs = require('fs');
const path = require('path');
const { collectDeclarations, makeRootEnv, envAt } = require('./java-analyze');
const { ExprParser, decodeJavaString } = require('./java-expr');

const ATTR_METHODS = new Set(['setAttribute', 'addAttribute', 'addObject', 'addFlashAttribute', 'put', 'putIfAbsent']);
const SKIP_DIRS = new Set(['.git', '.idea', '.openidea', 'target', 'build', 'out', 'dist', 'node_modules', 'bin', '.gradle']);

function walkJava(root, out) {
  out = out || [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
      walkJava(p, out);
    } else if (e.isFile() && e.name.endsWith('.java')) {
      out.push(p);
    }
  }
  return out;
}

function scanRoots(roots) {
  const files = [];
  const seen = new Set();
  for (const root of roots) {
    for (const f of walkJava(root)) {
      const norm = path.resolve(f);
      if (!seen.has(norm)) { seen.add(norm); files.push(norm); }
    }
  }
  return files;
}

function receiverChain(tokens, dotIndex) {
  const ids = [];
  let depth = 0;
  for (let i = dotIndex - 1; i >= 0 && i > dotIndex - 30; i--) {
    const v = tokens[i].v;
    if (v === ')') { depth++; continue; }
    if (v === '(') { if (depth > 0) depth--; else break; continue; }
    if (depth > 0) continue;
    if (v === ';' || v === '{' || v === '}' || v === '=' || v === ',' || v === 'return') break;
    if (tokens[i].t === 'id') ids.push(tokens[i].v);
  }
  return ids;
}

function scopeOf(tokens, dotIndex) {
  const ids = receiverChain(tokens, dotIndex);
  if (ids.includes('getSession') || ids.includes('session')) return 'session';
  if (ids.includes('pageContext')) return 'page';
  if (ids.includes('application') || ids.includes('servletContext')) return 'application';
  if (ids.includes('request')) return 'request';
  if (ids.some(x => ['model', 'modelMap', 'mv', 'modelAndView', 'result', 'resultMap', 'map'].includes(x))) return 'model';
  return null;
}

function typeKey(index, t) {
  if (!t) return '?';
  if (t.kind === 'class') return t.fqn || t.name || '?';
  if (t.kind === 'primitive') return t.primitiveName;
  return t.name || '?';
}

function analyzeAttributes(index, logger) {
  const attrs = [];
  const byKey = new Map();
  let scannedMethods = 0;
  let attrMethods = 0;
  const add = (name, type, scope, loc) => {
    if (!name || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)) return;
    if (!type) type = { kind: 'unknown', name: 'Object', args: [], dims: 0 };
    const key = `${name}|${typeKey(index, type)}|${scope || ''}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = { name, type, scope: scope || null, locations: [], count: 0 };
      byKey.set(key, entry);
      attrs.push(entry);
    }
    entry.count++;
    if (entry.locations.length < 8 && loc) entry.locations.push(loc);
  };

  for (const info of index.getAllClasses()) {
    if (info.external) continue;
    if (info.file.filePath.includes('/src/test/')) continue;
    const ctx = index.classContext(info);
    const tokens = info.file.tokens;
    for (const method of info.decl.methods) {
      scannedMethods++;
      if (method.bodyStartTok === undefined || method.bodyStartTok < 0) continue;
      const start = method.bodyStartTok + 1;
      const end = method.bodyEndTok;
      if (start >= end) continue;
      let has = false;
      for (let i = start; i < end; i++) {
        if (tokens[i].v === '.' && tokens[i + 1] && ATTR_METHODS.has(tokens[i + 1].v)) { has = true; break; }
      }
      if (!has) continue;
      attrMethods++;
      let root;
      let decls;
      try {
        root = makeRootEnv(info, method, index, ctx, {});
        decls = collectDeclarations(tokens, start, end, ctx, index);
      } catch (e) {
        if (logger) logger.debug('attribute env failed', info.fqn, method.name, e.message);
        continue;
      }
      const envFn = off => envAt(root, decls, off);
      for (let i = start; i < end; i++) {
        if (tokens[i].v !== '.') continue;
        const nameTok = tokens[i + 1];
        if (!nameTok || !ATTR_METHODS.has(nameTok.v)) continue;
        const open = tokens[i + 2];
        if (!open || open.v !== '(') continue;
        const scope = scopeOf(tokens, i);
        if (nameTok.v === 'put' || nameTok.v === 'putIfAbsent') {
          const ids = receiverChain(tokens, i);
          if (!ids.some(x => ['model', 'modelMap', 'map', 'result', 'resultMap', 'mv'].includes(x))) continue;
        }
        let first = null, second = null;
        try {
          const p1 = new ExprParser(tokens, i + 3, end, envFn(tokens[i + 3] ? tokens[i + 3].s : tokens[i].s), ctx, index);
          const r1 = p1.parse();
          first = r1.node;
          let j = r1.next;
          if (tokens[j] && tokens[j].v === ',') {
            const p2 = new ExprParser(tokens, j + 1, end, envFn(tokens[j + 1] ? tokens[j + 1].s : tokens[j].s), ctx, index);
            const r2 = p2.parse();
            second = r2.node;
          }
        } catch (_) { continue; }
        if (!first) continue;
        let attrName = null, valueNode = null, nameNode = null;
        if (first.kind === 'literal' && typeof first.value === 'string') {
          attrName = first.value;
          valueNode = second;
          nameNode = first;
        } else {
          valueNode = first;
          if (valueNode && valueNode.type && (valueNode.type.name || valueNode.type.primitiveName)) {
            const n = valueNode.type.name || valueNode.type.primitiveName;
            attrName = n.charAt(0).toLowerCase() + n.slice(1);
          }
        }
        if (!attrName) continue;
        const type = valueNode ? valueNode.type : null;
        add(attrName, type, scope, {
          filePath: info.file.filePath,
          offset: nameNode ? nameNode.s : tokens[i].s,
          end: nameNode ? nameNode.e : tokens[i].s + 1,
          owner: info.fqn,
          method: method.name
        });
      }
      for (const p of method.params) {
        for (const ann of p.annotations || []) {
          if (!/(^|\.)ModelAttribute$/.test(ann.name)) continue;
          const raw = info.file.text.slice(ann.start, ann.end);
          const m = /"([^"]+)"/.exec(raw);
          const name = m ? m[1] : p.name;
          add(name, index.resolveTypeRef(p.type, ctx, null), 'model', {
            filePath: info.file.filePath,
            offset: ann.start,
            owner: info.fqn,
            method: method.name
          });
        }
      }
      for (const ann of method.annotations || []) {
        if (!/(^|\.)ModelAttribute$/.test(ann.name)) continue;
        if (!method.returnType) continue;
        const rt = index.resolveTypeRef(method.returnType, ctx, null);
        if (rt.kind !== 'class') continue;
        const raw = info.file.text.slice(ann.start, ann.end);
        const m = /"([^"]+)"/.exec(raw);
        const name = m ? m[1] : (rt.name.charAt(0).toLowerCase() + rt.name.slice(1));
        add(name, rt, 'model', { filePath: info.file.filePath, offset: ann.start, owner: info.fqn, method: method.name });
      }
    }
    for (const ann of info.decl.annotations || []) {
      if (/(^|\.)SessionAttributes$/.test(ann.name)) {
        const raw = info.file.text.slice(ann.start, ann.end);
        const names = Array.from(raw.matchAll(/"([^"]+)"/g)).map(m => m[1]);
        for (const n of names) {
          const field = info.decl.fields.find(f => f.name === n);
          if (field) add(n, index.resolveTypeRef(field.type, ctx, null), 'session', { filePath: info.file.filePath, offset: ann.start, owner: info.fqn, method: '' });
        }
      }
    }
  }
  attrs.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  if (logger) logger.info(`model attributes indexed: ${attrs.length} (methods ${scannedMethods}, attr methods ${attrMethods})`);
  return attrs;
}

function buildStringLiterals(index, logger) {
  const map = new Map();
  const seenFiles = new Set();
  for (const info of index.getAllClasses()) {
    if (info.external) continue;
    if (info.file.filePath.includes('/src/test/')) continue;
    if (seenFiles.has(info.file.filePath)) continue;
    seenFiles.add(info.file.filePath);
    const tokens = info.file.tokens;
    for (const t of tokens) {
      if (t.t !== 'str') continue;
      let v;
      try { v = decodeJavaString(t.v); } catch (_) { continue; }
      if (!v || v.length > 200 || v.includes('\n')) continue;
      let arr = map.get(v);
      if (!arr) { arr = []; map.set(v, arr); }
      if (arr.length < 40) arr.push({ filePath: info.file.filePath, offset: t.s, end: t.e });
    }
  }
  if (logger) logger.info(`string literals indexed: ${map.size}`);
  return map;
}

class ProjectIndex {
  constructor(options) {
    options = options || {};
    this.roots = options.roots || [];
    this.index = options.index;
    this.external = options.external;
    this.logger = options.logger;
    this.files = [];
    this.attributes = [];
    this.ready = false;
    this.attributesDirty = false;
    this.scanStart = 0;
  }

  markDirty() { this.attributesDirty = true; }

  ensureFresh() {
    if (!this.ready || !this.attributesDirty) return;
    this.attributesDirty = false;
    this.attributes = analyzeAttributes(this.index, this.logger);
    this.stringLiterals = buildStringLiterals(this.index, this.logger);
    if (this.logger) this.logger.info('model attributes refreshed after Java changes');
  }

  scan() {
    this.scanStart = Date.now();
    this.files = scanRoots(this.roots);
    if (this.logger) this.logger.info(`indexing ${this.files.length} java files`);
    for (const f of this.files) {
      try {
        const text = fs.readFileSync(f, 'utf8');
        this.index.addFile(f, text);
      } catch (e) {
        if (this.logger) this.logger.debug('java read failed', f, e.message);
      }
    }
    if (this.external) { try { this.external.ensureIndex(); } catch (_) {} }
    this.attributes = analyzeAttributes(this.index, this.logger);
    this.stringLiterals = buildStringLiterals(this.index, this.logger);
    this.ready = true;
    if (this.logger) {
      this.logger.info(`project index ready in ${Date.now() - this.scanStart}ms: ${this.index.stats.classes} classes, ${this.index.stats.methods} methods, ${this.attributes.length} attributes`);
    }
    return this;
  }

  findAttributes(name, limit) {
    const out = [];
    for (const a of this.attributes) {
      if (a.name === name) out.push(a);
      if (limit && out.length >= limit) break;
    }
    return out;
  }
}

module.exports = { ProjectIndex, analyzeAttributes, walkJava, scanRoots };
