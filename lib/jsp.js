'use strict';

const HTML_VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const JSP_DIRECTIVES = new Set(['page', 'include', 'taglib', 'tag', 'attribute', 'variable']);

function isNameStart(ch) { return /[A-Za-z_]/.test(ch); }
function isNamePart(ch) { return /[A-Za-z0-9_:.\-]/.test(ch); }

function findDirectiveEnd(text, start, end) {
  let i = start, quote = null;
  while (i < end) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '%' && text[i + 1] === '>') return i;
    i++;
  }
  return -1;
}

function findScriptletEnd(text, start, end) {
  let i = start, state = 'normal';
  while (i < end) {
    const ch = text[i];
    if (state === 'normal') {
      if (ch === '"') state = 'str';
      else if (ch === "'") state = 'chr';
      else if (ch === '/' && text[i + 1] === '/') { state = 'line'; i++; }
      else if (ch === '/' && text[i + 1] === '*') { state = 'block'; i++; }
      else if (ch === '%' && text[i + 1] === '>') return i;
    } else if (state === 'str') {
      if (ch === '\\') i++;
      else if (ch === '"') state = 'normal';
    } else if (state === 'chr') {
      if (ch === '\\') i++;
      else if (ch === "'") state = 'normal';
    } else if (state === 'line') {
      if (ch === '\n' || ch === '\r') state = 'normal';
    } else if (state === 'block') {
      if (ch === '*' && text[i + 1] === '/') { state = 'normal'; i++; }
    }
    i++;
  }
  return -1;
}

function findElEnd(text, start, end) {
  let i = start, depth = 1, quote = null;
  while (i < end) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function parseAttributes(text, i, end, node, nodes, directives) {
  const attrs = {};
  while (i < end) {
    while (i < end && /\s/.test(text[i])) i++;
    if (i >= end) break;
    if (text[i] === '>' || (text[i] === '/' && text[i + 1] === '>')) break;
    if (!isNameStart(text[i])) { i++; continue; }
    const nameStart = i;
    i++;
    while (i < end && /[A-Za-z0-9_:.\-]/.test(text[i])) i++;
    const name = text.slice(nameStart, i);
    while (i < end && /\s/.test(text[i])) i++;
    let value = null, valueStart = null, valueEnd = null, quote = null;
    if (text[i] === '=') {
      i++;
      while (i < end && /\s/.test(text[i])) i++;
      quote = text[i] === '"' || text[i] === "'" ? text[i] : null;
      if (quote) {
        i++;
        valueStart = i;
        while (i < end && text[i] !== quote) {
          if (text[i] === '\\') i++;
          i++;
        }
        valueEnd = i;
        value = text.slice(valueStart, valueEnd);
        i = Math.min(end, i + 1);
      } else {
        valueStart = i;
        while (i < end && !/[\s>]/.test(text[i])) i++;
        valueEnd = i;
        value = text.slice(valueStart, valueEnd);
      }
    }
    const attr = { name, value, valueStart, valueEnd, quote, start: nameStart, end: i };
    attrs[name] = attr;
    if (valueStart !== null && (value.includes('${') || value.includes('#{'))) {
      scanElInRange(text, valueStart, valueEnd, nodes);
    }
    if (valueStart !== null && value.includes('<%')) {
      scanJspInRange(text, valueStart, valueEnd, nodes);
    }
  }
  return attrs;
}

function scanJspInRange(text, start, end, nodes) {
  let i = start;
  while (i < end) {
    if (text.startsWith('<%--', i)) {
      const close = text.indexOf('--%>', i + 4);
      if (close < 0 || close + 4 > end) break;
      i = close + 4;
      continue;
    }
    if (text.startsWith('<%@', i)) {
      const close = findDirectiveEnd(text, i + 3, end);
      if (close < 0) break;
      i = close + 2;
      continue;
    }
    if (text.startsWith('<%=', i) || text.startsWith('<%!', i) || text.startsWith('<%', i)) {
      const kind = text.startsWith('<%=', i) ? 'expression' : (text.startsWith('<%!', i) ? 'declaration' : 'scriptlet');
      const offset = kind === 'scriptlet' ? 2 : 3;
      const close = findScriptletEnd(text, i + offset, end);
      nodes.push({ kind: 'java', javaKind: kind, start: i, end: close >= 0 ? close + 2 : end, codeStart: i + offset, codeEnd: close >= 0 ? close : end });
      i = close >= 0 ? close + 2 : end;
      continue;
    }
    i++;
  }
}

function scanElInRange(text, start, end, nodes) {
  let i = start;
  while (i < end) {
    const ch = text[i];
    if ((ch === '$' || ch === '#') && text[i + 1] === '{') {
      const close = findElEnd(text, i + 2, end);
      if (close >= 0) {
        nodes.push({ kind: 'el', start: i, end: close + 1, codeStart: i + 2, codeEnd: close, elKind: ch });
        i = close + 1;
        continue;
      }
    }
    i++;
  }
}

function parseTag(text, i, end, nodes, stack, errors) {
  const start = i;
  i++;
  let closing = false;
  if (text[i] === '/') { closing = true; i++; }
  if (i >= end || !isNameStart(text[i])) return i;
  const nameStart = i;
  i++;
  while (i < end && isNamePart(text[i])) i++;
  const name = text.slice(nameStart, i);
  const colon = name.indexOf(':');
  const prefix = colon > 0 ? name.slice(0, colon) : '';
  const localName = colon > 0 ? name.slice(colon + 1) : name;
  if (closing) {
    while (i < end && text[i] !== '>') i++;
    const node = { kind: 'tag', name, prefix, localName, closing: true, start, openEnd: Math.min(end, i + 1), attrs: {}, selfClosing: false };
    nodes.push(node);
    for (let s = stack.length - 1; s >= 0; s--) {
      if (stack[s].name === name) {
        for (let k = stack.length - 1; k > s; k--) {
          const un = stack[k];
          if (un.prefix && un.prefix !== 'jsp' && un.prefix !== 'c' && un.prefix !== 'fmt' && un.prefix !== 'fn') {
            errors.push({ severity: 'warning', message: `未闭合的标签 <${un.name}>`, start: un.start, end: un.openEnd, code: 'jsp-tag-unclosed' });
          }
        }
        const open = stack[s];
        open.closeStart = start;
        open.closeEnd = Math.min(end, i + 1);
        open.end = open.closeEnd;
        open.closed = true;
        stack.length = s;
        break;
      }
    }
    return Math.min(end, i + 1);
  }
  const beforeAttrs = i;
  const node = { kind: 'tag', name, prefix, localName, closing: false, start, attrs: {}, children: [], selfClosing: false, isJsp: prefix === 'jsp', isHtml: !prefix };
  nodes.push(node);
  // attributes are parsed after the tag is registered so value EL ranges can be added
  const attrTextStart = i;
  let j = i;
  let quote = null;
  while (j < end) {
    const ch = text[j];
    if (quote) {
      if (ch === '\\') j++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '>') break;
    j++;
  }
  const openEnd = Math.min(end, j + 1);
  node.openEnd = openEnd;
  node.bodyStart = openEnd;
  node.attrs = parseAttributes(text, attrTextStart, j, node, nodes, null);
  if (text[j - 1] === '/') node.selfClosing = true;
  if (node.selfClosing || HTML_VOID.has(name.toLowerCase())) {
    node.end = openEnd;
    node.closed = true;
    return openEnd;
  }
  const lower = name.toLowerCase();
  if (lower === 'script' || lower === 'style') {
    const re = new RegExp('</' + lower + '\\s*>', 'ig');
    re.lastIndex = openEnd;
    const m = re.exec(text);
    if (m) {
      scanElInRange(text, openEnd, m.index, nodes);
      scanJspInRange(text, openEnd, m.index, nodes);
      node.bodyStart = openEnd;
      node.bodyEnd = m.index;
      node.closeStart = m.index;
      node.closeEnd = m.index + m[0].length;
      node.end = node.closeEnd;
      node.closed = true;
      return node.closeEnd;
    }
    node.end = end;
    node.closed = true;
    return end;
  }
  if (stack.length && stack[stack.length - 1] && stack[stack.length - 1].name === 'script' && name.toLowerCase() !== 'script') {
    // script content is text, not markup
  }
  stack.push(node);
  return openEnd;
}

function parseDirective(text, i, end, nodes, errors) {
  const start = i;
  i += 3;
  while (i < end && /\s/.test(text[i])) i++;
  const nameStart = i;
  while (i < end && /[A-Za-z]/.test(text[i])) i++;
  const name = text.slice(nameStart, i);
  const close = findDirectiveEnd(text, i, end);
  const codeEnd = close >= 0 ? close : end;
  const node = { kind: 'directive', name, start, end: close >= 0 ? close + 2 : end, attrs: {}, attrStart: i, attrEnd: codeEnd };
  node.attrs = parseAttributes(text, i, codeEnd, node, nodes, null);
  nodes.push(node);
  if (close < 0) errors.push({ severity: 'error', message: `未闭合的 JSP 指令 <%@ ${name}`, start, end: end, code: 'jsp-directive-unclosed' });
  return close >= 0 ? close + 2 : end;
}

function parseJsp(text, filePath) {
  const nodes = [];
  const errors = [];
  const stack = [];
  const end = text.length;
  let i = 0;
  while (i < end) {
    if (text[i] === '<') {
      if (text.startsWith('<%--', i)) {
        const close = text.indexOf('--%>', i + 4);
        if (close < 0) {
          errors.push({ severity: 'error', message: '未闭合的 JSP 注释 <%--', start: i, end, code: 'jsp-comment-unclosed' });
          nodes.push({ kind: 'comment', start: i, end, jsp: true });
          break;
        }
        nodes.push({ kind: 'comment', start: i, end: close + 4, jsp: true });
        i = close + 4;
        continue;
      }
      if (text.startsWith('<%@', i)) { i = parseDirective(text, i, end, nodes, errors); continue; }
      if (text.startsWith('<%=', i)) {
        const close = findScriptletEnd(text, i + 3, end);
        nodes.push({ kind: 'java', javaKind: 'expression', start: i, end: close >= 0 ? close + 2 : end, codeStart: i + 3, codeEnd: close >= 0 ? close : end });
        if (close < 0) errors.push({ severity: 'error', message: '未闭合的 JSP 表达式 <%=', start: i, end, code: 'jsp-expression-unclosed' });
        i = close >= 0 ? close + 2 : end;
        continue;
      }
      if (text.startsWith('<%!', i)) {
        const close = findScriptletEnd(text, i + 3, end);
        nodes.push({ kind: 'java', javaKind: 'declaration', start: i, end: close >= 0 ? close + 2 : end, codeStart: i + 3, codeEnd: close >= 0 ? close : end });
        if (close < 0) errors.push({ severity: 'error', message: '未闭合的 JSP 声明 <%!', start: i, end, code: 'jsp-declaration-unclosed' });
        i = close >= 0 ? close + 2 : end;
        continue;
      }
      if (text.startsWith('<%', i)) {
        const close = findScriptletEnd(text, i + 2, end);
        nodes.push({ kind: 'java', javaKind: 'scriptlet', start: i, end: close >= 0 ? close + 2 : end, codeStart: i + 2, codeEnd: close >= 0 ? close : end });
        if (close < 0) errors.push({ severity: 'error', message: '未闭合的 JSP 脚本块 <%', start: i, end, code: 'jsp-scriptlet-unclosed' });
        i = close >= 0 ? close + 2 : end;
        continue;
      }
      if (text.startsWith('<!--', i)) {
        const close = text.indexOf('-->', i + 4);
        nodes.push({ kind: 'comment', start: i, end: close >= 0 ? close + 3 : end, html: true });
        i = close >= 0 ? close + 3 : end;
        continue;
      }
      if (text.startsWith('<!', i) || text.startsWith('<?', i)) {
        const close = text.indexOf('>', i + 2);
        nodes.push({ kind: 'doctype', start: i, end: close >= 0 ? close + 1 : end });
        i = close >= 0 ? close + 1 : end;
        continue;
      }
      if (i + 1 < end && (isNameStart(text[i + 1]) || (text[i + 1] === '/' && isNameStart(text[i + 2] || '')))) {
        const next = parseTag(text, i, end, nodes, stack, errors);
        if (next > i) { i = next; continue; }
      }
    }
    const ch = text[i];
    if ((ch === '$' || ch === '#') && text[i + 1] === '{') {
      const close = findElEnd(text, i + 2, end);
      nodes.push({ kind: 'el', start: i, end: close >= 0 ? close + 1 : end, codeStart: i + 2, codeEnd: close >= 0 ? close : end, elKind: ch });
      if (close < 0) errors.push({ severity: 'error', message: '未闭合的 EL 表达式 ${', start: i, end, code: 'jsp-el-unclosed' });
      i = close >= 0 ? close + 1 : end;
      continue;
    }
    i++;
  }
  for (const open of stack) {
    if (open.prefix) {
      errors.push({ severity: 'warning', message: `未闭合的标签 <${open.name}>`, start: open.start, end: open.openEnd, code: 'jsp-tag-unclosed' });
    }
  }
  const doc = {
    text, filePath, nodes, errors,
    directives: nodes.filter(n => n.kind === 'directive'),
    javaRegions: nodes.filter(n => n.kind === 'java'),
    elRegions: nodes.filter(n => n.kind === 'el'),
    tags: nodes.filter(n => n.kind === 'tag' && !n.closing),
    comments: nodes.filter(n => n.kind === 'comment'),
  };
  doc.pageImports = collectPageImports(doc);
  doc.taglibs = collectTaglibs(doc);
  doc.includes = collectIncludes(doc);
  doc.scripts = collectScripts(doc);
  doc.parserErrors = errors.slice();
  return doc;
}

function splitCsv(s) {
  const out = [];
  let cur = '', quote = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { cur += ch + (s[i + 1] || ''); i++; }
      else if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === ',') { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function collectPageImports(doc) {
  const imports = [];
  for (const d of doc.directives) {
    if (d.name !== 'page') continue;
    const a = d.attrs && (d.attrs.import || d.attrs['import']);
    if (!a || !a.value) continue;
    for (const part of splitCsv(a.value)) {
      if (!part) continue;
      if (part.endsWith('.*')) imports.push({ fqn: part.slice(0, -2), wildcard: true, static: false });
      else imports.push({ fqn: part, wildcard: false, static: false });
    }
  }
  return imports;
}

function collectTaglibs(doc) {
  const map = new Map();
  for (const d of doc.directives) {
    if (d.name !== 'taglib') continue;
    const p = d.attrs && d.attrs.prefix && d.attrs.prefix.value;
    const uri = d.attrs && d.attrs.uri && d.attrs.uri.value;
    const tagdir = d.attrs && d.attrs.tagdir && d.attrs.tagdir.value;
    if (p) map.set(p, { prefix: p, uri: uri || null, tagdir: tagdir || null, directive: d });
  }
  return map;
}

function collectScripts(doc) {
  const out = [];
  for (const t of doc.tags) {
    if (t.name !== 'script' || t.closing) continue;
    const typeAttr = t.attrs && t.attrs.type;
    const type = typeAttr && typeAttr.value ? typeAttr.value.toLowerCase() : '';
    if (type && !/(javascript|ecmascript|module|babel|jsx|typescript)/.test(type)) continue;
    const srcAttr = t.attrs && t.attrs.src;
    out.push({
      tag: t,
      src: srcAttr ? srcAttr.value : null,
      srcAttr: srcAttr || null,
      bodyStart: t.bodyStart,
      bodyEnd: t.bodyEnd,
      type
    });
  }
  return out;
}

function collectIncludes(doc) {
  const out = [];
  for (const d of doc.directives) {
    if (d.name === 'include' && d.attrs && d.attrs.file && d.attrs.file.value) {
      out.push({ kind: 'static', target: d.attrs.file.value, attr: d.attrs.file, directive: d });
    }
  }
  for (const t of doc.tags) {
    if (t.name === 'jsp:include' || t.name === 'jsp:forward') {
      const a = t.attrs && (t.attrs.page || t.attrs.page);
      if (a && a.value) out.push({ kind: 'runtime', target: a.value, attr: a, tag: t });
    }
  }
  return out;
}

function findTagAt(doc, offset) {
  let best = null;
  for (const t of doc.tags) {
    const e = t.end || t.openEnd;
    if (t.start <= offset && offset <= e) {
      if (!best || (e - t.start) < ((best.end || best.openEnd) - best.start)) best = t;
    }
  }
  return best;
}

function findDirectiveAt(doc, offset) {
  for (const d of doc.directives) if (d.start <= offset && offset <= d.end) return d;
  return null;
}

function findElRegionAt(doc, offset) {
  for (const e of doc.elRegions) if (e.start <= offset && offset <= e.end) return e;
  return null;
}

function findJavaRegionAt(doc, offset) {
  for (const j of doc.javaRegions) if (j.start <= offset && offset <= j.end) return j;
  return null;
}

module.exports = {
  parseJsp, findTagAt, findDirectiveAt, findElRegionAt, findJavaRegionAt,
  splitCsv, HTML_VOID, scanElInRange, findElEnd
};
