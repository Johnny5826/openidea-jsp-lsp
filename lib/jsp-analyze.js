'use strict';

const fs = require('fs');
const path = require('path');
const { tokenize, parseJavaFile } = require('./java');
const { JavaIndex, ClassInfo } = require('./java-index');
const { collectDeclarations, makeRootEnv, envAt, tokenAtOffset, parseStatements, findBestNode } = require('./java-analyze');
const { ElEnvironment, ElResolver } = require('./el-resolve');
const { tokenizeEl, ElParser, findElNodeAt } = require('./el');
const { parseJsp, findTagAt, findDirectiveAt, findElRegionAt, findJavaRegionAt } = require('./jsp');
const { parseJs, maskJs, maskJspConstructs, tokenAtJs } = require('./js');

function findWebappRoot(filePath) {
  let dir = path.dirname(filePath);
  while (dir && dir !== path.dirname(dir)) {
    if (path.basename(dir).toLowerCase() === 'webapp') return dir;
    dir = path.dirname(dir);
  }
  dir = path.dirname(filePath);
  while (dir && dir !== path.dirname(dir)) {
    const candidate = path.join(dir, 'src', 'main', 'webapp');
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return path.dirname(filePath);
}

function resolveIncludeTarget(currentPath, target, webappRoot) {
  if (!target) return null;
  let t = target.trim();
  if (t.startsWith('${') || t.includes('${')) return null;
  t = t.replace(/\\/g, '/');
  let p;
  if (t.startsWith('/')) p = path.join(webappRoot, t);
  else p = path.resolve(path.dirname(currentPath), t);
  return p;
}

function resolveJsPath(currentPath, src, webappRoot) {
  if (!src || src.includes('<%') || src.includes('${') || src.includes('#{')) return null;
  let clean = String(src).trim().split('?')[0].split('#')[0];
  if (!clean) return null;
  let p;
  if (clean.startsWith('/')) p = path.join(webappRoot, clean);
  else p = path.resolve(path.dirname(currentPath), clean);
  return fs.existsSync(p) ? p : null;
}

class JspFileCache {
  constructor(reader) {
    this.reader = reader || (p => fs.readFileSync(p, 'utf8'));
    this.docs = new Map();
  }

  get(filePath) {
    const norm = path.resolve(filePath);
    if (this.docs.has(norm)) return this.docs.get(norm);
    let text;
    try { text = this.reader(norm); } catch (_) { return null; }
    const doc = parseJsp(text, norm);
    this.docs.set(norm, doc);
    return doc;
  }

  set(filePath, doc) { this.docs.set(path.resolve(filePath), doc); }
}

function mergeEffective(doc, cache, webappRoot, stack) {
  const result = {
    imports: [],
    taglibs: new Map(),
    javaRegions: [],
    declRegions: [],
    includeFiles: [],
    missingIncludes: []
  };
  const addDoc = (d, isRoot) => {
    for (const imp of d.pageImports) result.imports.push(imp);
    for (const [p, info] of d.taglibs) result.taglibs.set(p, info);
    for (const r of d.javaRegions) {
      result.javaRegions.push(Object.assign({}, r, { ownerPath: d.filePath }));
      if (r.javaKind === 'declaration') result.declRegions.push(Object.assign({}, r, { ownerPath: d.filePath }));
    }
  };
  const visit = (d, stackSet) => {
    for (const inc of d.includes) {
      if (inc.kind !== 'static') continue;
      const target = resolveIncludeTarget(d.filePath, inc.target, webappRoot);
      if (!target) continue;
      const norm = path.resolve(target);
      if (stackSet.has(norm)) continue;
      const incDoc = cache.get(norm);
      if (!incDoc) { result.missingIncludes.push({ target: inc.target, from: d.filePath, attr: inc.attr, directive: inc.directive }); continue; }
      result.includeFiles.push(norm);
      const next = new Set(stackSet); next.add(norm);
      visit(incDoc, next);
      addDoc(incDoc, false);
    }
  };
  const stackSet = new Set(stack || []);
  stackSet.add(path.resolve(doc.filePath));
  visit(doc, stackSet);
  addDoc(doc, true);
  return result;
}

function buildImports(imports) {
  const seen = new Set();
  const lines = [];
  for (const imp of imports) {
    if (!imp || !imp.fqn) continue;
    const line = `import ${imp.static ? 'static ' : ''}${imp.fqn}${imp.wildcard ? '.*' : ''};`;
    if (seen.has(line)) continue;
    seen.add(line);
    lines.push(line);
  }
  return lines;
}

function parsePageClass(declRegions, imports, jspPath, index) {
  if (!declRegions.length) return null;
  const src = declRegions.map(r => {
    try { return fs.readFileSync(r.ownerPath || jspPath, 'utf8').slice(r.codeStart, r.codeEnd); } catch (_) { return ''; }
  }).join('\n');
  if (!src.trim()) return null;
  const wrapper = `${buildImports(imports).join('\n')}\nclass __JspPage {\n${src}\n}\n`;
  try {
    const parsed = parseJavaFile(wrapper, `${jspPath}#declarations`);
    const decl = Array.from(parsed.types).find(t => t.name === '__JspPage');
    if (!decl) return null;
    decl.fqn = '__JspPage';
    parsed.packageName = '';
    parsed.imports = imports.slice();
    parsed.filePath = jspPath;
    parsed.external = false;
    const info = new ClassInfo(decl, parsed);
    return { info, parsed };
  } catch (_) {
    return null;
  }
}

function implicitJavaEnv(index, ctx, pageInfo) {
  const out = {};
  const add = (name, fqn) => {
    const info = index.resolveClass(fqn, ctx);
    out[name] = { type: info ? { kind: 'class', name: info.name, fqn: info.fqn, classInfo: info, args: [], dims: 0, raw: info.name } : { kind: 'unknown', name: fqn, args: [], dims: 0 }, kind: 'implicit' };
  };
  add('request', 'javax.servlet.http.HttpServletRequest');
  add('response', 'javax.servlet.http.HttpServletResponse');
  add('session', 'javax.servlet.http.HttpSession');
  add('application', 'javax.servlet.ServletContext');
  add('config', 'javax.servlet.ServletConfig');
  add('out', 'javax.servlet.jsp.JspWriter');
  add('pageContext', 'javax.servlet.jsp.PageContext');
  add('exception', 'java.lang.Throwable');
  if (pageInfo) out.page = { type: { kind: 'class', name: '__JspPage', fqn: '__JspPage', classInfo: pageInfo, args: [], dims: 0 }, kind: 'implicit' };
  return out;
}

function attrElRegion(doc, attr) {
  if (!attr || attr.valueStart === null || attr.valueStart === undefined) return null;
  for (const e of doc.elRegions) {
    if (e.codeStart >= attr.valueStart && e.codeEnd <= attr.valueEnd) return e;
  }
  return null;
}

function parseElType(doc, attr, resolver, text) {
  const reg = attrElRegion(doc, attr);
  if (!reg) return null;
  const toks = tokenizeEl(text, reg.codeStart, reg.codeEnd);
  const parser = new ElParser(toks, 0, toks.length, resolver);
  try { const node = parser.parse(); return node ? node.type : null; } catch (_) { return null; }
}

function analyzeJsp(doc, options) {
  options = options || {};
  const index = options.index;
  const attributes = options.attributes || [];
  const cache = options.cache || new JspFileCache(options.reader);
  cache.set(doc.filePath, doc);
  const webappRoot = options.webappRoot || findWebappRoot(doc.filePath);
  const effective = mergeEffective(doc, cache, webappRoot, options.stack || []);
  const pageClass = parsePageClass(effective.declRegions, effective.imports, doc.filePath, index);
  const ctx = {
    filePath: doc.filePath,
    packageName: '',
    imports: effective.imports.slice(),
    owner: pageClass ? pageClass.info.decl : null,
    ownerInfo: pageClass ? pageClass.info : null,
    typeParams: []
  };
  const mainPath = path.resolve(doc.filePath);
  const allJavaRegions = effective.javaRegions.slice().sort((a, b) => a.codeStart - b.codeStart);
  const mainRegions = allJavaRegions.filter(r => !r.ownerPath || path.resolve(r.ownerPath) === mainPath);
  const includedRegions = allJavaRegions.filter(r => r.ownerPath && path.resolve(r.ownerPath) !== mainPath);
  const tokens = [];
  const regionTokenRanges = [];
  for (const r of mainRegions) {
    if (r.javaKind === 'declaration') continue;
    const startIdx = tokens.length;
    const regionToks = tokenize(doc.text, r.codeStart, r.codeEnd);
    tokens.push(...regionToks);
    regionTokenRanges.push({ region: r, start: startIdx, end: tokens.length });
  }
  const decls = collectDeclarations(tokens, 0, tokens.length, ctx, index);
  const rootEnv = makeRootEnv(pageClass ? pageClass.info : null, null, index, ctx, implicitJavaEnv(index, ctx, pageClass ? pageClass.info : null));
  for (const r of includedRegions) {
    if (r.javaKind === 'declaration') continue;
    try {
      const incText = fs.readFileSync(r.ownerPath, 'utf8');
      const incToks = tokenize(incText, r.codeStart, r.codeEnd);
      const incCtx = Object.assign({}, ctx, { filePath: r.ownerPath, owner: null, ownerInfo: null });
      const incDecls = collectDeclarations(incToks, 0, incToks.length, incCtx, index);
      for (const d of incDecls) { d.filePath = r.ownerPath; rootEnv.declare(d.name, { type: d.type, decl: d, kind: 'local' }); }
    } catch (_) { /* tolerant */ }
  }
  const envFn = offset => envAt(rootEnv, decls, offset);
  const javaRoots = [];
  for (const rr of regionTokenRanges) {
    try {
      const roots = parseStatements(tokens, rr.start, rr.end, envFn, ctx, index);
      for (const r of roots) javaRoots.push(r);
    } catch (_) { /* tolerant */ }
  }

  const locals = [];
  const taglibs = effective.taglibs;
  const elEnv = new ElEnvironment(index, {
    ctx,
    attributes,
    locals,
    functions: new Map(Array.from(taglibs.entries()).map(([p, v]) => [p, v.uri || v.tagdir || '']))
  });
  const elResolver = new ElResolver(index, elEnv);
  for (const tag of doc.tags) {
    const a = tag.attrs || {};
    if (tag.name === 'c:forEach' && a.var && a.var.value) {
      let elem = null;
      if (a.items) {
        const t = parseElType(doc, a.items, elResolver, doc.text);
        if (index.isMap(t)) {
          elem = { kind: 'class', name: 'Map.Entry', fqn: 'java.util.Map.Entry', args: [index.mapKeyType(t) || { kind: 'unknown', name: '?', args: [], dims: 0 }, index.mapValueType(t) || { kind: 'unknown', name: '?', args: [], dims: 0 }], dims: 0, raw: 'Map.Entry' };
        } else {
          elem = index.elementType(t);
        }
      } else if (a.begin || a.end) {
        elem = { kind: 'primitive', primitiveName: 'int', name: 'int', args: [], dims: 0 };
      }
      locals.push({ name: a.var.value, type: elem || { kind: 'unknown', name: '?', args: [], dims: 0 }, start: tag.bodyStart, end: tag.closeStart || tag.end || doc.text.length, source: 'jstl-var', tag, attr: a.var });
      if (a.varStatus && a.varStatus.value) {
        const st = index.resolveClass('javax.servlet.jsp.jstl.core.LoopTagStatus', ctx);
        locals.push({ name: a.varStatus.value, type: st ? { kind: 'class', name: st.name, fqn: st.fqn, classInfo: st, args: [], dims: 0 } : { kind: 'unknown', name: 'LoopTagStatus', args: [], dims: 0 }, start: tag.bodyStart, end: tag.closeStart || tag.end || doc.text.length, source: 'jstl-var', tag, attr: a.varStatus });
      }
    } else if (tag.name === 'c:forTokens' && a.var && a.var.value) {
      locals.push({ name: a.var.value, type: { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0 }, start: tag.bodyStart, end: tag.closeStart || tag.end || doc.text.length, source: 'jstl-var', tag, attr: a.var });
    } else if (tag.name === 'c:set' && a.var && a.var.value) {
      let t = null;
      if (a.value) t = parseElType(doc, a.value, elResolver, doc.text);
      locals.push({ name: a.var.value, type: t || { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0 }, start: tag.end || tag.openEnd, end: doc.text.length, source: 'jstl-set', tag, attr: a.var });
    } else if (tag.name === 'jsp:useBean' && a.id && a.id.value) {
      let t = { kind: 'unknown', name: 'Object', args: [], dims: 0 };
      if (a.class && a.class.value) {
        const info = index.resolveClass(a.class.value, ctx);
        if (info) t = { kind: 'class', name: info.name, fqn: info.fqn, classInfo: info, args: [], dims: 0 };
      }
      locals.push({ name: a.id.value, type: t, start: tag.start, end: doc.text.length, source: 'useBean', tag, attr: a.id });
    } else if (tag.name === 'c:catch' && a.var && a.var.value) {
      const th = index.resolveClass('java.lang.Throwable', ctx);
      locals.push({ name: a.var.value, type: th ? { kind: 'class', name: th.name, fqn: th.fqn, classInfo: th, args: [], dims: 0 } : { kind: 'unknown', name: 'Throwable', args: [], dims: 0 }, start: tag.bodyStart, end: tag.closeStart || tag.end || doc.text.length, source: 'jstl-catch', tag, attr: a.var });
    } else if ((tag.name === 'fmt:formatDate' || tag.name === 'fmt:formatNumber' || tag.name === 'c:url' || tag.name === 'c:import') && a.var && a.var.value) {
      locals.push({ name: a.var.value, type: { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0 }, start: tag.end || tag.openEnd, end: doc.text.length, source: 'jstl-var', tag, attr: a.var });
    }
  }

  const elRoots = [];
  const elParsed = [];
  for (const reg of doc.elRegions) {
    const toks = tokenizeEl(doc.text, reg.codeStart, reg.codeEnd);
    const parser = new ElParser(toks, 0, toks.length, elResolver);
    try {
      const node = parser.parse();
      if (node) { elRoots.push(node); elParsed.push({ region: reg, node }); }
    } catch (_) { /* tolerant */ }
  }

  const jsSymbols = [];
  const jsSeen = new Set();
  const jsRegions = [];
  const addJsSymbols = syms => {
    for (const s of syms || []) {
      const key = s.name + '|' + (s.filePath || '') + '|' + s.nameStart;
      if (jsSeen.has(key)) continue;
      jsSeen.add(key);
      jsSymbols.push(s);
    }
  };
  const processScripts = (d, isMain) => {
    for (const script of d.scripts || []) {
      if (script.src) {
        const target = resolveJsPath(d.filePath, script.src, webappRoot);
        if (target && options.jsIndex) {
          try { addJsSymbols(options.jsIndex.getFile(target)); } catch (_) {}
        }
      }
      if (script.bodyStart !== null && script.bodyStart !== undefined && script.bodyEnd !== null && script.bodyEnd !== undefined && script.bodyEnd > script.bodyStart) {
        const body = d.text.slice(script.bodyStart, script.bodyEnd);
        try {
          const syms = parseJs(d.text, script.bodyStart, script.bodyEnd, { filePath: d.filePath, inline: isMain, jsp: true });
          addJsSymbols(syms);
        } catch (_) {}
        if (isMain && path.resolve(d.filePath) === mainPath) {
          jsRegions.push({ start: script.bodyStart, end: script.bodyEnd, masked: maskJs(maskJspConstructs(body)), path: d.filePath });
        }
      }
    }
  };
  processScripts(doc, true);
  for (const incPath of effective.includeFiles) {
    const incDoc = cache.get(incPath);
    if (incDoc) processScripts(incDoc, false);
  }

  const effectiveTaglibs = new Map();
  for (const [p, v] of taglibs) effectiveTaglibs.set(p, v);
  const unknownPrefixes = [];
  for (const t of doc.tags) {
    if (t.prefix && t.prefix !== 'jsp' && !effectiveTaglibs.has(t.prefix)) {
      unknownPrefixes.push({ prefix: t.prefix, tag: t });
    }
  }
  for (const inc of effective.missingIncludes) {
    doc.errors.push({ severity: 'warning', message: `找不到 include 文件: ${inc.target}`, start: inc.attr.valueStart, end: inc.attr.valueEnd, code: 'jsp-include-missing' });
  }
  const seenUnknown = new Set();
  for (const u of unknownPrefixes) {
    if (seenUnknown.has(u.prefix)) continue;
    seenUnknown.add(u.prefix);
    doc.errors.push({ severity: 'info', message: `未声明的标签库前缀: ${u.prefix}（可能由全局 TLD 或容器配置提供）`, start: u.tag.start, end: u.tag.openEnd, code: 'jsp-unknown-prefix' });
  }

  return {
    doc, index, ctx, cache, webappRoot, effective, pageInfo: pageClass ? pageClass.info : null,
    tokens, decls, rootEnv, javaRoots, elEnv, elResolver, elRoots, elParsed, locals, effectiveTaglibs,
    jsSymbols, jsRegions,
    tagInfo(prefix, localName) {
      const lib = effectiveTaglibs.get(prefix);
      if (!lib) return null;
      if (lib.tagdir) {
        const dir = lib.tagdir.startsWith('/') ? path.join(webappRoot, lib.tagdir) : path.resolve(path.dirname(doc.filePath), lib.tagdir);
        for (const ext of ['.tag', '.tagx']) {
          const p = path.join(dir, localName + ext);
          if (fs.existsSync(p)) {
            const td = cache.get(p);
            const attrs = {};
            if (td) {
              for (const d of td.directives) {
                if (d.name !== 'attribute') continue;
                const n = d.attrs && d.attrs.name && d.attrs.name.value;
                if (n) attrs[n] = { directive: d, description: d.attrs.description ? d.attrs.description.value : '', required: d.attrs.required ? d.attrs.required.value : 'false' };
              }
            }
            return { filePath: p, attrs, taglib: lib };
          }
        }
      }
      return { filePath: null, attrs: {}, taglib: lib };
    },
    javaAt(offset) {
      const token = tokenAtOffset(tokens, offset);
      if (!token) return null;
      const region = mainRegions.find(r => r.codeStart <= offset && offset <= r.codeEnd);
      const node = findBestNode(javaRoots, offset);
      const env = envFn(offset);
      return { token, region, node, env };
    },
    elAt(offset) {
      const region = findElRegionAt(doc, offset);
      const node = findElNodeAt(elRoots, offset);
      return { region, node };
    },
    jsAt(offset) {
      const region = jsRegions.find(r => r.start <= offset && offset <= r.end);
      if (!region) return null;
      const token = tokenAtJs(doc.text, region.masked, offset, region.start, region.end);
      if (!token) return null;
      let p = token.s - 1;
      while (p >= 0 && /\s/.test(doc.text[p])) p--;
      if (p >= 0 && doc.text[p] === '.') {
        let q = p - 1;
        while (q >= 0 && /\s/.test(doc.text[q])) q--;
        const end = q + 1;
        while (q >= 0 && /[A-Za-z0-9_$]/.test(doc.text[q])) q--;
        const obj = doc.text.slice(q + 1, end);
        if (!['window', 'globalThis', 'self', 'top', 'parent'].includes(obj)) return { region, token, symbols: [] };
      }
      let symbols = jsSymbols.filter(s => s.name === token.name);
      if (!symbols.length && options.jsIndex) {
        try { symbols = options.jsIndex.find(token.name, [], 10); } catch (_) { symbols = []; }
      }
      return { region, token, symbols, decl: symbols.find(s => s.filePath === doc.filePath && s.nameStart === token.s) || null };
    },
    tokenAt(offset) { return tokenAtOffset(tokens, offset); },
    envAt(offset) { return envFn(offset); }
  };
}

module.exports = {
  analyzeJsp, findWebappRoot, resolveIncludeTarget, resolveJsPath, JspFileCache, mergeEffective, parsePageClass
};
