'use strict';

// CSS class selector support for JSP pages.
//
// The parser is intentionally small and tolerant: it only needs the positions of
// class selectors (`.name`) and `@import` rules. It understands comments, strings,
// escapes, nested blocks and declaration blocks well enough not to confuse numbers
// or declaration values with class selectors.

const fs = require('fs');
const path = require('path');
const { resolveResourcePath, resolveIncludeTarget } = require('./jsp-analyze');

const CSS_FILE_RE = /\.(css|scss|less|sass)$/i;
const SKIP_DIRS = new Set([
  '.git', '.idea', '.openidea', 'target', 'build', 'out', 'dist', 'node_modules',
  'bin', '.gradle', '.cache', '.next', 'coverage'
]);
const MAX_DEFINITIONS = 50;

function isNmLiteral(ch) {
  return /[A-Za-z0-9_\-\u0080-\uFFFF]/.test(ch);
}

function isNmStart(ch) {
  return /[A-Za-z_\u0080-\uFFFF]/.test(ch);
}

function decodeEscape(text, i, end) {
  // text[i] === '\\'
  let j = i + 1;
  if (j >= end) return null;
  if (/[0-9a-fA-F]/.test(text[j])) {
    let hex = '';
    while (j < end && hex.length < 6 && /[0-9a-fA-F]/.test(text[j])) { hex += text[j]; j++; }
    // A single whitespace after a hex escape is part of the escape.
    if (j < end && /\s/.test(text[j])) {
      if (text[j] === '\r' && text[j + 1] === '\n') j += 2;
      else j++;
    }
    let cp = parseInt(hex, 16);
    if (!cp || cp > 0x10ffff) cp = 0xfffd;
    return { ch: String.fromCodePoint(cp), next: j };
  }
  return { ch: text[j], next: j + 1 };
}

// Read a CSS identifier (the part after `.`), decoding escapes so that
// `.hover\:bg` matches class="hover:bg".
function readClassIdent(text, start, end) {
  let i = start;
  let name = '';
  if (i >= end) return null;
  const ch0 = text[i];
  if (ch0 === '-') {
    name += '-';
    i++;
    if (i < end && text[i] === '-') {
      name += '-';
      i++;
    } else if (i < end) {
      const ch = text[i];
      if (ch === '\\') {
        const esc = decodeEscape(text, i, end);
        if (!esc) return null;
        name += esc.ch;
        i = esc.next;
      } else if (isNmStart(ch)) {
        name += ch;
        i++;
      } else {
        return null;
      }
    } else {
      return null;
    }
  } else if (ch0 === '\\') {
    const esc = decodeEscape(text, i, end);
    if (!esc) return null;
    name += esc.ch;
    i = esc.next;
  } else if (isNmStart(ch0)) {
    name += ch0;
    i++;
  } else {
    return null; // class selectors may not start with a digit or '.'
  }
  while (i < end) {
    const ch = text[i];
    if (ch === '\\') {
      const esc = decodeEscape(text, i, end);
      if (!esc) break;
      name += esc.ch;
      i = esc.next;
    } else if (isNmLiteral(ch)) {
      name += ch;
      i++;
    } else {
      break;
    }
  }
  return { name, end: i };
}

function skipString(text, i, end) {
  const quote = text[i];
  i++;
  while (i < end) {
    const ch = text[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    if (ch === '\n' || ch === '\r') return i; // unterminated string
    i++;
  }
  return end;
}

function skipBalanced(text, i, end, open, close) {
  // i points at open; returns position after the matching close.
  let depth = 0;
  while (i < end) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const c = text.indexOf('*/', i + 2);
      i = c < 0 || c + 2 > end ? end : c + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { i = skipString(text, i, end); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth <= 0) return i + 1;
    }
    i++;
  }
  return end;
}

function stripCssComments(s) {
  return String(s || '').replace(/\/\*[\s\S]*?\*\//g, ' ');
}

function cleanSelector(s) {
  return stripCssComments(s).replace(/\s+/g, ' ').trim();
}

function leadingTriviaLength(s) {
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i])) { i++; continue; }
    if (s[i] === '/' && s[i + 1] === '*') {
      const c = s.indexOf('*/', i + 2);
      if (c < 0) return s.length;
      i = c + 2;
      continue;
    }
    break;
  }
  return i;
}

function extractClasses(text, start, end) {
  const out = [];
  let i = start;
  while (i < end) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const c = text.indexOf('*/', i + 2);
      i = c < 0 || c + 2 > end ? end : c + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { i = skipString(text, i, end); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '[') { i = skipBalanced(text, i, end, '[', ']'); continue; }
    if (ch === '.') {
      const ident = readClassIdent(text, i + 1, end);
      if (ident && ident.name) {
        out.push({
          name: ident.name,
          start: i,
          nameStart: i + 1,
          end: ident.end,
          nameEnd: ident.end,
          selector: cleanSelector(text.slice(start, end)),
          selectorStart: start,
          selectorEnd: end
        });
        i = ident.end;
        continue;
      }
    }
    i++;
  }
  return out;
}

function parseImportUrl(prelude) {
  const m = /^@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s][^)]*?))\s*\)|"([^"]*)"|'([^']*)')/i.exec(prelude);
  if (!m) return null;
  const url = m[1] || m[2] || m[3] || m[4] || m[5] || '';
  return url.trim() || null;
}

// Parse a stylesheet (or the contents of a <style> block).
// Returns { classes, imports, rules } with offsets relative to the given text.
function parseCss(text) {
  text = String(text || '');
  const classes = [];
  const imports = [];
  const rules = [];
  const stack = [];
  const len = text.length;
  let segStart = 0;
  let paren = 0;
  let bracket = 0;
  let i = 0;
  while (i < len) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '*') {
      const c = text.indexOf('*/', i + 2);
      i = c < 0 ? len : c + 2;
      continue;
    }
    if (ch === '"' || ch === "'") { i = skipString(text, i, len); continue; }
    if (ch === '\\') { i += 2; continue; }
    if (ch === '(') { paren++; i++; continue; }
    if (ch === ')') { if (paren > 0) paren--; i++; continue; }
    if (ch === '[') { bracket++; i++; continue; }
    if (ch === ']') { if (bracket > 0) bracket--; i++; continue; }
    if (paren > 0 || bracket > 0) { i++; continue; }
    if (ch === ';') {
      const seg = text.slice(segStart, i);
      const lead = leadingTriviaLength(seg);
      if (/^@import\b/i.test(seg.slice(lead))) {
        const url = parseImportUrl(seg.slice(lead).trim());
        if (url) imports.push(url);
      }
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === '{') {
      const seg = text.slice(segStart, i);
      const lead = leadingTriviaLength(seg);
      const prelude = seg.slice(lead);
      if (prelude.trim() && !prelude.trimStart().startsWith('@')) {
        const selectorStart = segStart + lead + (prelude.length - prelude.trimStart().length);
        // trim trailing whitespace from the selector range as well
        let selectorEnd = i;
        while (selectorEnd > selectorStart && /\s/.test(text[selectorEnd - 1])) selectorEnd--;
        const rule = {
          selector: cleanSelector(text.slice(selectorStart, selectorEnd)),
          selectorStart,
          selectorEnd,
          openBrace: i,
          end: -1,
          classes: []
        };
        const found = extractClasses(text, selectorStart, selectorEnd);
        for (const c of found) {
          c.rule = rule;
          c.selector = rule.selector;
          c.selectorStart = selectorStart;
          c.selectorEnd = selectorEnd;
          rule.classes.push(c);
          classes.push(c);
        }
        rules.push(rule);
        stack.push(rule);
      } else {
        stack.push(null);
      }
      segStart = i + 1;
      i++;
      continue;
    }
    if (ch === '}') {
      const top = stack.pop();
      if (top) top.end = i + 1;
      segStart = i + 1;
      i++;
      continue;
    }
    i++;
  }
  return { classes, imports, rules };
}

// Split an HTML class attribute value into whitespace-separated tokens.
// Offsets are relative to the attribute value. Tokens that contain JSP/EL or
// template syntax are marked non-literal; callers skip them.
function parseClassTokens(value) {
  const out = [];
  if (!value) return out;
  const re = /[^\s]+/g;
  let m;
  while ((m = re.exec(value))) {
    const literal = !/<%|\$\{|#\{|%>|["'<>]/.test(m[0]);
    out.push({ name: m[0], start: m.index, end: m.index + m[0].length, literal });
  }
  return out;
}

function collectCssSources(ws, analysis) {
  const sources = [];
  const seenFiles = new Set();
  const seenDocs = new Set();
  const webappRoot = analysis.webappRoot;

  const addCssFile = filePath => {
    const norm = path.resolve(filePath);
    if (seenFiles.has(norm)) return;
    seenFiles.add(norm);
    const text = ws.readFile(norm);
    if (!text) return;
    const parsed = ws.cssIndex ? ws.cssIndex.parseFile(ws, norm) : parseCss(text);
    if (!parsed) return;
    sources.push({ filePath: norm, text, baseOffset: 0, kind: 'css', parsed });
    for (const imp of parsed.imports) {
      const target = resolveResourcePath(norm, imp, webappRoot);
      if (target) addCssFile(target);
    }
  };

  const visitDoc = (doc, filePath) => {
    const norm = path.resolve(filePath);
    if (seenDocs.has(norm)) return;
    seenDocs.add(norm);
    for (const t of doc.tags || []) {
      if (t.closing) continue;
      const tag = String(t.name || '').toLowerCase();
      if (tag === 'style') {
        if (t.bodyStart === null || t.bodyStart === undefined || t.bodyEnd === null || t.bodyEnd === undefined) continue;
        if (t.bodyEnd <= t.bodyStart) continue;
        const css = doc.text.slice(t.bodyStart, t.bodyEnd);
        sources.push({ filePath: norm, text: css, baseOffset: t.bodyStart, kind: 'style', parsed: parseCss(css) });
      } else if (tag === 'link') {
        const href = t.attrs && t.attrs.href;
        if (!href || !href.value) continue;
        const value = String(href.value).trim();
        if (!value || /^(https?:)?\/\//i.test(value) || /^data:/i.test(value)) continue;
        const rel = t.attrs.rel ? String(t.attrs.rel.value || '').toLowerCase() : '';
        const clean = value.split('?')[0].split('#')[0];
        const isStylesheet = /\.css$/i.test(clean) || rel.split(/\s+/).includes('stylesheet');
        if (!isStylesheet) continue;
        const target = resolveResourcePath(filePath, value, webappRoot);
        if (target) addCssFile(target);
      }
    }
    for (const inc of doc.includes || []) {
      const target = resolveIncludeTarget(filePath, inc.target, webappRoot);
      if (!target || !fs.existsSync(target)) continue;
      let incDoc = null;
      try { incDoc = analysis.cache ? analysis.cache.get(target) : null; } catch (_) {}
      if (incDoc) visitDoc(incDoc, target);
    }
  };

  visitDoc(analysis.doc, analysis.doc.filePath);
  return sources;
}

function makeDefinition(src, cls) {
  const base = src.baseOffset || 0;
  const rule = cls.rule;
  const ruleStart = base + (rule ? rule.selectorStart : cls.selectorStart);
  let ruleEnd = base + (rule ? rule.selectorEnd : cls.selectorEnd);
  if (rule && rule.end > 0) ruleEnd = base + rule.end;
  return {
    filePath: src.filePath,
    start: base + cls.nameStart,
    end: base + cls.nameEnd,
    selector: cls.selector,
    ruleStart,
    ruleEnd
  };
}

// Creates a per-request resolver. It searches the page's own <style> blocks and
// the stylesheets it links/imports first, then falls back to every CSS file in
// the project (like the IDE's own CSS symbol index).
function createCssResolver(ws, analysis) {
  let linked = null;
  const getLinked = () => {
    if (linked) return linked;
    linked = collectCssSources(ws, analysis);
    return linked;
  };
  return {
    find(name) {
      if (!name) return [];
      const defs = [];
      const seen = new Set();
      for (const src of getLinked()) {
        if (!src.parsed) continue;
        for (const c of src.parsed.classes) {
          if (c.name !== name) continue;
          const def = makeDefinition(src, c);
          const key = def.filePath + '|' + def.start;
          if (seen.has(key)) continue;
          seen.add(key);
          defs.push(def);
          if (defs.length >= MAX_DEFINITIONS) return defs;
        }
      }
      if (defs.length) return defs;
      if (ws.cssIndex) {
        try { return ws.cssIndex.find(ws, name).slice(0, MAX_DEFINITIONS); } catch (_) {}
      }
      return [];
    }
  };
}

function cssRuleSnippet(ws, def) {
  if (!def) return '';
  let text = '';
  try { text = ws.readFile(def.filePath) || ''; } catch (_) {}
  if (!text) return '';
  let start = def.ruleStart;
  let end = def.ruleEnd;
  if (start === undefined || start === null || end === undefined || end === null || end <= start) return '';
  if (end - start > 800) end = start + 800;
  return text.slice(start, end).trim();
}

class CssIndex {
  constructor(options) {
    options = options || {};
    this.roots = options.roots || [];
    this.logger = options.logger;
    this.files = null;
    this.byName = null;
    this.fileCache = new Map();
  }

  walk(dir, out, depth) {
    if (depth > 15) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
        this.walk(p, out, depth + 1);
      } else if (e.isFile() && CSS_FILE_RE.test(e.name)) {
        out.push(p);
      }
    }
  }

  allFiles() {
    if (this.files) return this.files;
    const files = [];
    const seen = new Set();
    for (const root of this.roots) {
      const found = [];
      this.walk(root, found, 0);
      for (const f of found) {
        const norm = path.resolve(f);
        if (!seen.has(norm)) { seen.add(norm); files.push(norm); }
      }
    }
    files.sort();
    this.files = files;
    return files;
  }

  parseFile(ws, filePath) {
    const norm = path.resolve(filePath);
    const text = ws.readFile(norm);
    if (!text) return null;
    const cached = this.fileCache.get(norm);
    if (cached && cached.text === text) return cached.parsed;
    let parsed;
    try { parsed = parseCss(text); } catch (e) {
      if (this.logger) this.logger.debug('css parse failed', norm, e.message);
      return null;
    }
    this.fileCache.set(norm, { text, parsed });
    return parsed;
  }

  ensureProjectIndex(ws) {
    if (this.byName) return this.byName;
    const map = new Map();
    const start = Date.now();
    for (const file of this.allFiles()) {
      const parsed = this.parseFile(ws, file);
      if (!parsed) continue;
      for (const c of parsed.classes) {
        let arr = map.get(c.name);
        if (!arr) { arr = []; map.set(c.name, arr); }
        if (arr.length >= MAX_DEFINITIONS) continue;
        const rule = c.rule;
        arr.push({
          filePath: file,
          start: c.nameStart,
          end: c.nameEnd,
          selector: c.selector,
          ruleStart: rule ? rule.selectorStart : c.selectorStart,
          ruleEnd: rule && rule.end > 0 ? rule.end : c.selectorEnd
        });
      }
    }
    this.byName = map;
    if (this.logger) this.logger.info(`css classes indexed: ${map.size} in ${Date.now() - start}ms (${this.allFiles().length} files)`);
    return map;
  }

  find(ws, name) {
    const map = this.ensureProjectIndex(ws);
    return map.get(name) || [];
  }

  invalidate(filePath) {
    if (filePath) this.fileCache.delete(path.resolve(filePath));
    this.files = null;
    this.byName = null;
  }

  invalidateAll() {
    this.files = null;
    this.byName = null;
    this.fileCache.clear();
  }
}

module.exports = {
  parseCss,
  parseClassTokens,
  createCssResolver,
  collectCssSources,
  cssRuleSnippet,
  CssIndex,
  CSS_FILE_RE
};
