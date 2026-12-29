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

const WEB_ROOT_NAMES = new Set(['webapp', 'webroot', 'webcontent', 'web-root']);
const JS_GLOBALS = new Set([
  'window', 'document', 'navigator', 'location', 'history', 'screen', 'console',
  'parent', 'top', 'self', 'globalThis', 'localStorage', 'sessionStorage',
  'alert', 'confirm', 'prompt', 'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURI', 'decodeURI',
  'encodeURIComponent', 'decodeURIComponent', 'eval', 'undefined', 'NaN', 'Infinity',
  'Array', 'Object', 'Function', 'String', 'Number', 'Boolean', 'Symbol', 'Date',
  'RegExp', 'Error', 'TypeError', 'Math', 'JSON', 'Promise', 'Map', 'Set'
]);

function isDir(p) {
  try { return fs.existsSync(p) && fs.statSync(p).isDirectory(); } catch (_) { return false; }
}

function findWebappRoot(filePath) {
  let dir = path.dirname(filePath);
  while (dir && dir !== path.dirname(dir)) {
    if (WEB_ROOT_NAMES.has(path.basename(dir).toLowerCase())) return dir;
    dir = path.dirname(dir);
  }
  dir = path.dirname(filePath);
  while (dir && dir !== path.dirname(dir)) {
    for (const name of ['src/main/webapp', 'WebRoot', 'WebContent', 'webapp', 'webroot']) {
      const candidate = path.join(dir, name);
      if (isDir(candidate)) return candidate;
    }
    const web = path.join(dir, 'web');
    if (isDir(web) && isDir(path.join(web, 'WEB-INF'))) return web;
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

function stripContextPrefix(src) {
  let rest = String(src || '').trim();
  let stripped = false;
  for (;;) {
    const m = /^(?:<%=[\s\S]*?%>|\$\{[^}]*\})/.exec(rest);
    if (!m) break;
    rest = rest.slice(m[0].length).trimStart();
    stripped = true;
  }
  return { rest, stripped };
}

function resolveResourcePath(currentPath, src, webappRoot) {
  if (!src) return null;
  const { rest, stripped } = stripContextPrefix(src);
  let clean = rest.split('?')[0].split('#')[0].trim();
  if (!clean) return null;
  if (clean.includes('<%') || clean.includes('${') || clean.includes('#{')) return null;
  clean = clean.replace(/\\/g, '/');
  const candidates = [];
  if (stripped) {
    // Context-root expression (<%=basePath%> / ${basePath}) followed by a web-root relative path.
    candidates.push(path.join(webappRoot, clean.replace(/^\/+/, '')));
    candidates.push(path.resolve(path.dirname(currentPath), clean));
  } else if (clean.startsWith('/')) {
    candidates.push(path.join(webappRoot, clean.replace(/^\/+/, '')));
  } else {
    candidates.push(path.resolve(path.dirname(currentPath), clean));
  }
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return null;
}

// Kept as an alias for existing callers/tests; the resolver is generic for
// static resources (scripts, stylesheets, @import targets, ...).
const resolveJsPath = resolveResourcePath;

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

function parsePageClass(declRegions, imports, jspPath, index, reader) {
  if (!declRegions.length) return null;
  const readText = reader || (p => fs.readFileSync(p, 'utf8'));
  const src = declRegions.map(r => {
    try { return readText(r.ownerPath || jspPath).slice(r.codeStart, r.codeEnd); } catch (_) { return ''; }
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
  const pageClass = parsePageClass(effective.declRegions, effective.imports, doc.filePath, index, cache.reader);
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
      const incText = (cache.reader || (p => fs.readFileSync(p, 'utf8')))(r.ownerPath);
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
  const addJsRegion = (d, start, end) => {
    const body = d.text.slice(start, end);
    jsRegions.push({ start, end, masked: maskJs(maskJspConstructs(body)), path: d.filePath });
  };
  const processScript = (d, script, isMain) => {
    if (script.src) {
      const target = resolveJsPath(d.filePath, script.src, webappRoot);
      if (target && options.jsIndex) {
        try { addJsSymbols(options.jsIndex.getFile(target)); } catch (_) {}
      }
    }
    if (script.bodyStart !== null && script.bodyStart !== undefined && script.bodyEnd !== null && script.bodyEnd !== undefined && script.bodyEnd > script.bodyStart) {
      try {
        const syms = parseJs(d.text, script.bodyStart, script.bodyEnd, { filePath: d.filePath, inline: isMain, jsp: true });
        addJsSymbols(syms);
      } catch (_) {}
      if (isMain) addJsRegion(d, script.bodyStart, script.bodyEnd);
    }
  };
  const processDoc = (d, isMain, stackSet) => {
    const events = [];
    for (const script of d.scripts || []) events.push({ pos: script.tag ? script.tag.start : 0, kind: 'script', script });
    for (const inc of d.includes || []) {
      if (inc.kind === 'static' && inc.directive) events.push({ pos: inc.directive.start, kind: 'include', inc });
    }
    events.sort((a, b) => a.pos - b.pos);
    for (const ev of events) {
      if (ev.kind === 'script') {
        processScript(d, ev.script, isMain);
        continue;
      }
      const target = resolveIncludeTarget(d.filePath, ev.inc.target, webappRoot);
      if (!target) continue;
      const norm = path.resolve(target);
      if (stackSet.has(norm)) continue;
      const incDoc = cache.get(norm);
      if (!incDoc) continue;
      const next = new Set(stackSet);
      next.add(norm);
      processDoc(incDoc, false, next);
    }
    if (!isMain) return;
    for (const tag of d.tags || []) {
      for (const [name, attr] of Object.entries(tag.attrs || {})) {
        if (!attr || attr.valueStart === null || attr.valueStart === undefined || attr.valueEnd === null || attr.valueEnd === undefined) continue;
        if (/^on[a-z]+$/i.test(name)) {
          addJsRegion(d, attr.valueStart, attr.valueEnd);
        } else if (name.toLowerCase() === 'href' && /^\s*javascript:/i.test(attr.value || '')) {
          const m = /^\s*javascript:/i.exec(attr.value);
          addJsRegion(d, attr.valueStart + m[0].length, attr.valueEnd);
        }
      }
    }
  };
  processDoc(doc, true, new Set([mainPath]));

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
      let symbols = [];
      for (let i = jsSymbols.length - 1; i >= 0; i--) {
        if (jsSymbols[i].name === token.name) symbols.push(jsSymbols[i]);
      }
      if (!symbols.length && options.jsIndex && !JS_GLOBALS.has(token.name)) {
        try { symbols = options.jsIndex.find(token.name, [], 10); } catch (_) { symbols = []; }
      }
      return { region, token, symbols, decl: symbols.find(s => s.filePath === doc.filePath && s.nameStart === token.s) || null };
    },
    tokenAt(offset) { return tokenAtOffset(tokens, offset); },
    envAt(offset) { return envFn(offset); }
  };
}

module.exports = {
  analyzeJsp, findWebappRoot, resolveIncludeTarget, resolveJsPath, resolveResourcePath, JspFileCache, mergeEffective, parsePageClass
};
