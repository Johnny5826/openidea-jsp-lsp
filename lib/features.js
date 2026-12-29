'use strict';

const fs = require('fs');
const path = require('path');
const { LineMap, pathToUri, escapeMarkdown, truncate } = require('./text');
const { findTagAt, findDirectiveAt, findElRegionAt, findJavaRegionAt, splitCsv } = require('./jsp');
const { findElNodeAt, tokenizeEl, ElParser } = require('./el');
const { ExprParser } = require('./java-expr');
const { tokenAtOffset, findEnclosingCall } = require('./java-analyze');
const { getTagDoc, getAttrDoc, getDirectiveDoc, getFunctionDoc, jstlTagsForPrefix, CORE, FMT, JSP } = require('./jstl');
const { parseClassTokens, createCssResolver, cssRuleSnippet } = require('./css');

const K = {
  Method: 2, Function: 3, Constructor: 4, Field: 5, Variable: 6, Class: 7, Interface: 8,
  Module: 9, Property: 10, Unit: 11, Value: 12, Enum: 13, Keyword: 14, Snippet: 15,
  File: 1, Namespace: 3, Package: 4, Object: 19, String: 15, Constant: 21, EnumMember: 22
};

const SK = {
  File: 1, Module: 2, Namespace: 3, Package: 4, Class: 5, Method: 6, Property: 7, Field: 8,
  Constructor: 9, Enum: 10, Interface: 11, Function: 12, Variable: 13, Constant: 14, String: 15,
  Object: 19
};

const KEYWORDS = ['public', 'private', 'protected', 'static', 'final', 'class', 'interface', 'extends', 'implements', 'new', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'try', 'catch', 'finally', 'throw', 'throws', 'synchronized', 'instanceof', 'this', 'super', 'null', 'true', 'false', 'int', 'long', 'double', 'float', 'boolean', 'char', 'byte', 'short', 'void', 'String'];

function offsetAt(text, position) {
  return new LineMap(text).offsetAt(position);
}

function rangeAt(text, s, e) {
  const lm = new LineMap(text);
  return { start: lm.positionAt(s), end: lm.positionAt(e === undefined ? s : e) };
}

function rangeOfNode(text, node) {
  const s = node.keyStart !== undefined ? node.keyStart : (node.nameStart !== undefined ? node.nameStart : node.s);
  const e = node.keyEnd !== undefined ? node.keyEnd : (node.nameEnd !== undefined ? node.nameEnd : node.e);
  return rangeAt(text, s, e);
}

function md(value, range) {
  return { contents: { kind: 'markdown', value }, range };
}

function sanitizeDoc(s) {
  s = String(s || '').trim();
  if (!s) return '';
  s = s.replace(/```/g, '` ` `');
  return truncate(s, 2400);
}

function typeText(index, t) {
  if (!t) return '?';
  if (t.kind === 'primitive') return t.primitiveName + '[]'.repeat(t.dims || 0);
  if (t.kind === 'class') return (t.fqn || t.name) + (t.args && t.args.length ? '<' + t.args.map(a => typeText(index, a)).join(', ') + '>' : '') + '[]'.repeat(t.dims || 0);
  if (t.kind === 'unknown') return t.name || '?';
  return t.name || '?';
}

function trimTypeRaw(raw) {
  return String(raw || '').replace(/\s+/g, ' ').replace(/\s*<\s*/g, '<').replace(/\s*>\s*/g, '>').replace(/\s*,\s*/g, ', ').trim();
}

function signatureOfMethod(index, m) {
  const mods = (m.modifiers || []).filter(x => x !== 'synchronized' && x !== 'native').join(' ');
  const name = m.name;
  const params = (m.params || []).map(p => `${trimTypeRaw(p.type.raw || p.type.name)}${p.varargs ? '...' : ''} ${p.name}`).join(', ');
  const ret = m.constructor ? '' : (m.returnType ? trimTypeRaw(m.returnType.raw || m.returnType.name) + ' ' : '');
  const throwsPart = m.throws && m.throws.length ? ' throws ' + m.throws.map(t => trimTypeRaw(t.raw || t.name)).join(', ') : '';
  return `${mods ? mods + ' ' : ''}${ret}${name}(${params})${throwsPart}`.trim();
}

function signatureOfField(index, f) {
  const mods = (f.modifiers || []).filter(x => x !== 'transient' && x !== 'volatile').join(' ');
  return `${mods ? mods + ' ' : ''}${trimTypeRaw(f.type.raw || f.type.name)} ${f.name}`;
}

function classKindName(info) {
  if (!info) return 'class';
  return info.decl.kind === 'interface' ? 'interface' : (info.decl.kind === 'enum' ? 'enum' : (info.decl.kind === 'annotation' ? '@interface' : 'class'));
}

function symbolLocation(ws, sym) {
  if (!sym) return null;
  if (sym.kind === 'method' && sym.method) {
    const m = sym.method;
    if (m.synthetic && m.field) return { filePath: m.field.owner ? m.field.owner.filePath : null, start: m.field.nameStart, end: m.field.nameEnd, field: m.field };
    const owner = sym.owner || (m.owner ? { file: { filePath: m.owner.filePath }, fqn: m.owner.fqn, decl: m.owner } : null);
    if (!owner || !owner.file || !owner.file.filePath) return null;
    return { filePath: owner.file.filePath, start: m.nameStart, end: m.nameEnd };
  }
  if (sym.kind === 'field' && sym.field) {
    const owner = sym.owner;
    if (!owner || !owner.file) return null;
    return { filePath: owner.file.filePath, start: sym.field.nameStart, end: sym.field.nameEnd };
  }
  if (sym.kind === 'class' && sym.info) {
    const info = sym.info;
    return { filePath: info.file.filePath, start: info.decl.nameStart, end: info.decl.nameEnd };
  }
  if (sym.kind === 'local' && sym.decl) {
    return { filePath: sym.filePath, start: sym.decl.start, end: sym.decl.end };
  }
  return null;
}

function lspLocation(ws, loc) {
  if (!loc || !loc.filePath) return null;
  const r = ws.location(loc.filePath, loc.start, loc.end);
  return r;
}

function locationText(ws, filePath, offset) {
  if (!filePath) return '';
  const text = ws.readFile(filePath) || (ws.index.files.get(filePath) ? ws.index.files.get(filePath).text : '');
  if (!text) return path.basename(filePath);
  const lm = new LineMap(text);
  const line = lm.positionAt(offset || 0).line + 1;
  return `${path.basename(filePath)}:${line}`;
}

function methodMarkdown(ws, sym) {
  const m = sym.method;
  const owner = sym.owner;
  const sig = signatureOfMethod(ws.index, m);
  let out = '```java\n' + sig + '\n```\n';
  if (m.javadoc) out += '\n' + sanitizeDoc(m.javadoc) + '\n';
  if (m.synthetic && m.lombokKind) {
    out += `\n_Lombok ${m.lombokKind === 'setter' ? 'setter' : 'getter'}，由字段 \`${m.field ? m.field.name : ''}\` 生成。_\n`;
  }
  if (owner) out += `\n**声明**：\`${owner.fqn}\``;
  const loc = symbolLocation(ws, sym);
  if (loc) out += ` · \`${locationText(ws, loc.filePath, loc.start)}\``;
  return out;
}

function fieldMarkdown(ws, sym) {
  const f = sym.field;
  let out = '```java\n' + signatureOfField(ws.index, f) + '\n```\n';
  if (f.javadoc) out += '\n' + sanitizeDoc(f.javadoc) + '\n';
  const owner = sym.owner;
  if (owner) out += `\n**声明**：\`${owner.fqn}\``;
  const loc = symbolLocation(ws, sym);
  if (loc) out += ` · \`${locationText(ws, loc.filePath, loc.start)}\``;
  return out;
}

function classMarkdown(ws, info, opts) {
  opts = opts || {};
  const kind = classKindName(info);
  const fqn = info.fqn || info.name;
  let out = '```java\n' + kind + ' ' + fqn;
  if (info.decl.extends && info.decl.extends.length) out += ' extends ' + info.decl.extends.map(t => trimTypeRaw(t.raw || t.name)).join(', ');
  if (info.decl.implements && info.decl.implements.length) out += ' implements ' + info.decl.implements.map(t => trimTypeRaw(t.raw || t.name)).join(', ');
  out += '\n```\n';
  if (info.decl.javadoc) out += '\n' + sanitizeDoc(info.decl.javadoc) + '\n';
  out += `\n**位置**：\`${path.basename(info.file.filePath)}:${new LineMap(info.file.text).positionAt(info.decl.nameStart).line + 1}\``;
  if (opts.why) out += `\n\n_${opts.why}_`;
  return out;
}

function typeMarkdown(ws, t, label, extra) {
  if (!t) return null;
  let out = '';
  if (label) out += `\`${label}\`：`;
  if (t.kind === 'class' && t.classInfo) {
    out += '`' + typeText(ws.index, t) + '`\n\n';
    out += classMarkdown(ws, t.classInfo);
  } else if (t.kind === 'scope') {
    out += `作用域 \`${t.scope}\``;
  } else {
    out += '`' + typeText(ws.index, t) + '`';
  }
  if (extra) out += '\n\n' + extra;
  return out;
}

function modelAttributeMarkdown(ws, entry) {
  let out = `**模型属性** \`${entry.name}\`\n\n类型：\`${typeText(ws.index, entry.type)}\``;
  if (entry.scope) out += `\n作用域：\`${entry.scope}\``;
  if (entry.locations && entry.locations.length) {
    out += '\n\n在 Java 中设置于：';
    for (const loc of entry.locations.slice(0, 3)) out += `\n- \`${locationText(ws, loc.filePath, loc.offset)}\``;
  }
  if (entry.type && entry.type.kind === 'class' && entry.type.classInfo) {
    out += '\n\n' + classMarkdown(ws, entry.type.classInfo);
  }
  return out;
}

function mapKeyMarkdown(ws, node) {
  let out = `**Map 键** \`${node.key}\`\n\nMap 类型：\`${typeText(ws.index, node.mapType)}\`\n\n值类型：\`${typeText(ws.index, node.type)}\``;
  const locs = ws.stringLiteralLocations(node.key, 5);
  if (locs.length) {
    out += `\n\nJava 中同名字面量（${locs.length} 处）：`;
    for (const l of locs.slice(0, 5)) out += `\n- \`${locationText(ws, l.filePath, l.offset)}\``;
  }
  return out;
}

function implicitMarkdown(ws, name, entry) {
  let out = `**JSP 隐式对象** \`${name}\`\n\n类型：\`${typeText(ws.index, entry.type)}\``;
  if (entry.type && entry.type.classInfo) out += '\n\n' + classMarkdown(ws, entry.type.classInfo);
  return out;
}

function localMarkdown(ws, local) {
  let out = `**JSP 变量** \`${local.name}\`\n\n类型：\`${typeText(ws.index, local.type)}\``;
  if (local.source === 'jstl-var') out += '\n\n来源：JSTL 标签的 `var` 属性';
  if (local.source === 'jstl-set') out += '\n\n来源：`c:set`';
  if (local.source === 'useBean') out += '\n\n来源：`jsp:useBean`';
  if (local.type && local.type.kind === 'class' && local.type.classInfo) out += '\n\n' + classMarkdown(ws, local.type.classInfo);
  return out;
}

function jstlFunctionMarkdown(ws, prefix, name) {
  const doc = getFunctionDoc(name);
  let out = `**JSTL 函数** \`${prefix}:${name}\``;
  if (doc) out += `\n\n${doc.desc}`;
  const info = ws.index.resolveClass('org.apache.taglibs.standard.functions.Functions', { filePath: '', packageName: '', imports: [], owner: null });
  if (info) {
    const ms = ws.index.findMethods(info, name, undefined, { staticOnly: true });
    if (ms.length) out += '\n\n```java\n' + signatureOfMethod(ws.index, ms[0].method) + '\n```';
  }
  return out;
}

function callMarkdown(ws, node) {
  if (!node.methods || !node.methods.length) return null;
  return node.methods.slice(0, 4).map(r => methodMarkdown(ws, { kind: 'method', method: r.method, owner: r.owner })).join('\n\n---\n\n');
}

function mergeRanges(items) {
  return items;
}

// ---------------------------------------------------------------- hover

function hoverEl(ws, analysis, offset, text) {
  let region = findElRegionAt(analysis.doc, offset);
  if (!region) return null;
  let node = findElNodeAt(analysis.elRoots, offset);
  if (!node) node = findElNodeAt(analysis.elRoots, region.codeStart);
  if (!node) return null;
  const range = rangeOfNode(text, node);
  if (node.kind === 'name') {
    const entry = node.entry;
    if (!entry) return null;
    if (entry.source === 'implicit' && entry.type && entry.type.kind === 'scope') return md('作用域对象 `' + node.name + '`', range);
    if (entry.source === 'implicit') return md(implicitMarkdown(ws, node.name, entry), range);
    if (entry.source === 'jstl-var' || entry.source === 'jstl-set' || entry.source === 'useBean') return md(localMarkdown(ws, entry), range);
    return md(modelAttributeMarkdown(ws, entry), range);
  }
  if (node.kind === 'property') {
    if (node.memberInfo) {
      if (node.memberInfo.kind === 'method') return md(methodMarkdown(ws, { kind: 'method', method: node.memberInfo.method, owner: node.memberInfo.owner }), range);
      return md(fieldMarkdown(ws, { kind: 'field', field: node.memberInfo.field, owner: node.memberInfo.owner }), range);
    }
    if (node.entries && node.entries.length) {
      const e = node.entries[0];
      if (e.source === 'implicit') return md(implicitMarkdown(ws, node.key, e), range);
      if (e.source === 'jstl-var' || e.source === 'jstl-set' || e.source === 'useBean') return md(localMarkdown(ws, e), range);
      return md(modelAttributeMarkdown(ws, e), range);
    }
    if (node.scopeKey) return md('作用域中未找到属性 `' + node.scopeKey + '`', range);
    return md('`' + node.key + '`：无法解析类型', range);
  }
  if (node.kind === 'mapkey') return md(mapKeyMarkdown(ws, node), range);
  if (node.kind === 'function') return md(jstlFunctionMarkdown(ws, node.prefix, node.name), range);
  if (node.kind === 'call') {
    const v = callMarkdown(ws, node);
    return v ? md(v, range) : null;
  }
  if (node.kind === 'index') {
    if (node.type) return md(typeMarkdown(ws, node.type, '元素'), range);
    return null;
  }
  return null;
}

function definitionEl(ws, analysis, offset) {
  let region = findElRegionAt(analysis.doc, offset);
  if (!region) return null;
  let node = findElNodeAt(analysis.elRoots, offset) || findElNodeAt(analysis.elRoots, region.codeStart);
  if (!node) return null;
  if (node.kind === 'name') {
    const e = node.entry;
    if (!e) return null;
    if (e.source === 'implicit') {
      if (e.type && e.type.classInfo) return lspLocation(ws, { filePath: e.type.classInfo.file.filePath, start: e.type.classInfo.decl.nameStart, end: e.type.classInfo.decl.nameEnd });
      return null;
    }
    if (e.source === 'jstl-var' || e.source === 'jstl-set' || e.source === 'useBean' || e.source === 'jstl-catch') {
      const a = e.attr || (e.tag && e.tag.attrs ? (e.tag.attrs.var || e.tag.attrs.id) : null);
      if (a && a.valueStart !== undefined && a.valueStart !== null) return lspLocation(ws, { filePath: analysis.doc.filePath, start: a.valueStart, end: a.valueEnd });
      return null;
    }
    if (e.locations && e.locations.length) return e.locations.slice(0, 10).map(l => lspLocation(ws, { filePath: l.filePath, start: l.offset, end: l.end || l.offset + 1 })).filter(Boolean);
    return null;
  }
  if (node.kind === 'property') {
    if (node.memberInfo) {
      const loc = symbolLocation(ws, node.memberInfo.kind === 'method' ? { kind: 'method', method: node.memberInfo.method, owner: node.memberInfo.owner } : { kind: 'field', field: node.memberInfo.field, owner: node.memberInfo.owner });
      return loc ? lspLocation(ws, loc) : null;
    }
    if (node.entries && node.entries.length) {
      const e = node.entries[0];
      if (e.locations && e.locations.length) return e.locations.slice(0, 10).map(l => lspLocation(ws, { filePath: l.filePath, start: l.offset, end: l.offset + 1 })).filter(Boolean);
    }
    return null;
  }
  if (node.kind === 'mapkey') {
    return ws.stringLiteralLocations(node.key, 20).map(l => lspLocation(ws, { filePath: l.filePath, start: l.offset, end: l.end })).filter(Boolean);
  }
  if (node.kind === 'function') {
    const ms = analysis.elEnv.resolveFunction(node.prefix, node.name, undefined);
    return ms.map(r => {
      const loc = symbolLocation(ws, { kind: 'method', method: r.method, owner: r.owner });
      return loc ? lspLocation(ws, loc) : null;
    }).filter(Boolean);
  }
  if (node.kind === 'call' && node.methods) {
    return node.methods.map(r => {
      const loc = symbolLocation(ws, { kind: 'method', method: r.method, owner: r.owner });
      return loc ? lspLocation(ws, loc) : null;
    }).filter(Boolean);
  }
  return null;
}

function hoverJava(ws, analysis, offset, text) {
  const ja = analysis.javaAt(offset);
  if (!ja || !ja.token) return null;
  const token = ja.token;
  const range = rangeAt(text, token.s, token.e);
  const decl = analysis.decls.find(d => token.s >= d.start && token.e <= d.end && d.start === token.s);
  if (decl) {
    return md(`**JSP 脚本变量** \`${decl.name}\`\n\n类型：\`${typeText(ws.index, decl.type)}\``, range);
  }
  const typeDecl = analysis.decls.find(d => d.typeStart !== undefined && token.s >= d.typeStart && token.e <= d.typeEnd);
  if (typeDecl && typeDecl.type) {
    if (typeDecl.type.kind === 'class' && typeDecl.type.classInfo) return md(classMarkdown(ws, typeDecl.type.classInfo), range);
    return md('类型：`' + typeText(ws.index, typeDecl.type) + '`', range);
  }
  const node = ja.node;
  if (!node) return null;
  const enclosing = node.kind === 'call' ? node : findEnclosingCall(node);
  if (enclosing && enclosing.callee === node && enclosing.methods && enclosing.methods.length) {
    const v = callMarkdown(ws, enclosing);
    if (v) return md(v, range);
  }
  if (node.kind === 'call') {
    const v = callMarkdown(ws, node);
    if (v) return md(v, range);
    if (node.type) return md(typeMarkdown(ws, node.type, '返回类型'), range);
  }
  if (node.kind === 'member') {
    if (node.memberInfo) {
      if (node.memberInfo.kind === 'method') return md(methodMarkdown(ws, { kind: 'method', method: node.memberInfo.method, owner: node.memberInfo.owner }), range);
      return md(fieldMarkdown(ws, { kind: 'field', field: node.memberInfo.field, owner: node.memberInfo.owner }), range);
    }
    if (node.isClass && node.classInfo) return md(classMarkdown(ws, node.classInfo), range);
    if (node.type) return md(typeMarkdown(ws, node.type, node.name), range);
    return null;
  }
  if (node.kind === 'name') {
    if (node.isClass && node.classInfo) return md(classMarkdown(ws, node.classInfo), range);
    if (node.decl) {
      const env = ja.env;
      const entry = env ? env.lookup(node.name) : null;
      if (entry) {
        if (entry.kind === 'field') return md(fieldMarkdown(ws, { kind: 'field', field: entry.decl, owner: entry.owner || null }), range);
        if (entry.kind === 'param' || entry.kind === 'local') return md('**变量** `' + node.name + '`\n\n类型：`' + typeText(ws.index, entry.type) + '`', range);
        if (entry.kind === 'this') return md(typeMarkdown(ws, entry.type, 'this'), range);
      }
      if (node.decl && node.decl.kind === 'method') return md(methodMarkdown(ws, { kind: 'method', method: node.decl, owner: null }), range);
      if (node.decl && node.decl.kind === 'field') return md(fieldMarkdown(ws, { kind: 'field', field: node.decl, owner: null }), range);
    }
    if (node.type) return md(typeMarkdown(ws, node.type, node.name), range);
  }
  if (node.kind === 'new' || node.kind === 'cast') {
    if (node.type && node.type.classInfo) return md(classMarkdown(ws, node.type.classInfo), range);
    if (node.type) return md(typeMarkdown(ws, node.type), range);
  }
  if (node.kind === 'literal' && node.type) return md('字面量类型：`' + typeText(ws.index, node.type) + '`', range);
  return null;
}

function definitionJava(ws, analysis, offset) {
  const ja = analysis.javaAt(offset);
  if (!ja || !ja.token) return null;
  const token = ja.token;
  const decl = analysis.decls.find(d => d.start === token.s);
  if (decl) return lspLocation(ws, { filePath: analysis.doc.filePath, start: decl.start, end: decl.end });
  const node = ja.node;
  if (!node) return null;
  const enclosing = node.kind === 'call' ? node : findEnclosingCall(node);
  if (enclosing && enclosing.callee === node && enclosing.methods && enclosing.methods.length) {
    const locs = enclosing.methods.map(r => {
      const loc = symbolLocation(ws, { kind: 'method', method: r.method, owner: r.owner });
      return loc ? lspLocation(ws, loc) : null;
    }).filter(Boolean);
    if (locs.length) return locs;
  }
  if (node.kind === 'call' && node.methods && node.methods.length) {
    return node.methods.map(r => {
      const loc = symbolLocation(ws, { kind: 'method', method: r.method, owner: r.owner });
      return loc ? lspLocation(ws, loc) : null;
    }).filter(Boolean);
  }
  if (node.kind === 'member') {
    if (node.memberInfo) {
      const loc = symbolLocation(ws, node.memberInfo.kind === 'method' ? { kind: 'method', method: node.memberInfo.method, owner: node.memberInfo.owner } : { kind: 'field', field: node.memberInfo.field, owner: node.memberInfo.owner });
      return loc ? lspLocation(ws, loc) : null;
    }
    if (node.isClass && node.classInfo) return lspLocation(ws, { filePath: node.classInfo.file.filePath, start: node.classInfo.decl.nameStart, end: node.classInfo.decl.nameEnd });
    return null;
  }
  if (node.kind === 'name') {
    if (node.isClass && node.classInfo) return lspLocation(ws, { filePath: node.classInfo.file.filePath, start: node.classInfo.decl.nameStart, end: node.classInfo.decl.nameEnd });
    if (node.decl) {
      if (node.decl.kind === 'method') return lspLocation(ws, { filePath: analysis.doc.filePath, start: node.decl.nameStart, end: node.decl.nameEnd });
      if (node.decl.kind === 'field') return lspLocation(ws, { filePath: analysis.doc.filePath, start: node.decl.nameStart, end: node.decl.nameEnd });
      if (node.decl.kind === 'local' && node.decl.start !== undefined) return lspLocation(ws, { filePath: node.decl.filePath || analysis.doc.filePath, start: node.decl.start, end: node.decl.end });
    }
    if (node.type && node.type.classInfo) return lspLocation(ws, { filePath: node.type.classInfo.file.filePath, start: node.type.classInfo.decl.nameStart, end: node.type.classInfo.decl.nameEnd });
  }
  if ((node.kind === 'new' || node.kind === 'cast') && node.type && node.type.classInfo) return lspLocation(ws, { filePath: node.type.classInfo.file.filePath, start: node.type.classInfo.decl.nameStart, end: node.type.classInfo.decl.nameEnd });
  return null;
}

function hoverDirective(ws, analysis, offset, text) {
  const d = findDirectiveAt(analysis.doc, offset);
  if (!d) return null;
  const nameAttr = d.attrs && d.attrs.import;
  if (nameAttr && nameAttr.valueStart !== null && offset >= nameAttr.valueStart && offset <= nameAttr.valueEnd) {
    const value = nameAttr.value;
    const idx = Math.max(0, Math.min(value.length, offset - nameAttr.valueStart));
    const parts = splitCsv(value);
    let pos = 0, found = null;
    for (const p of parts) {
      const at = value.indexOf(p, pos);
      if (idx >= at && idx <= at + p.length) { found = p; break; }
      pos = at + p.length;
    }
    if (found) {
      const cls = found.replace(/\.\*$/, '');
      const info = ws.index.resolveClass(cls, analysis.ctx);
      if (info) return md(classMarkdown(ws, info), rangeAt(text, nameAttr.valueStart + value.indexOf(found), nameAttr.valueStart + value.indexOf(found) + found.length));
    }
    return null;
  }
  if (d.name === 'include' && d.attrs.file && offset >= d.attrs.file.valueStart && offset <= d.attrs.file.valueEnd) {
    const target = resolveInclude(analysis, d.attrs.file.value);
    if (target) return md('**静态包含**：`' + target + '`', rangeAt(text, d.attrs.file.valueStart, d.attrs.file.valueEnd));
  }
  if (d.name === 'taglib') {
    return md('**标签库声明** ' + Object.entries(d.attrs).map(([k, v]) => `\`${k}="${v.value}"\``).join(' '), rangeAt(text, d.start, d.end));
  }
  const doc = getDirectiveDoc(d.name);
  if (!doc) return null;
  let value = `**JSP 指令** \`<%@ ${d.name} %>\`\n\n${doc.desc}`;
  const attrName = attrAt(d, offset);
  if (attrName && doc.attrs[attrName]) value += `\n\n\`${attrName}\`：${doc.attrs[attrName]}`;
  return md(value, rangeAt(text, d.start, d.end));
}

function attrAt(node, offset) {
  if (!node.attrs) return null;
  for (const [name, a] of Object.entries(node.attrs)) {
    const end = a.valueEnd !== null && a.valueEnd !== undefined ? a.valueEnd : a.end;
    if (offset >= a.start && offset <= end) return name;
  }
  return null;
}

function resolveInclude(analysis, target) {
  const { resolveIncludeTarget } = require('./jsp-analyze');
  const p = resolveIncludeTarget(analysis.doc.filePath, target, analysis.webappRoot);
  if (p && fs.existsSync(p)) return p;
  return null;
}

function hoverTag(ws, analysis, offset, text) {
  const t = findTagAt(analysis.doc, offset);
  if (!t) return null;
  const inName = offset >= t.start && offset <= t.start + t.name.length + 1;
  const attr = Object.entries(t.attrs || {}).find(([n, a]) => {
    const end = a.valueEnd !== null && a.valueEnd !== undefined ? a.valueEnd : a.end;
    return offset >= a.start && offset <= end;
  });
  if (inName) {
    const doc = getTagDoc(t.name);
    if (doc) {
      let value = `**JSTL 标签** \`<${t.name}>\`\n\n${doc.desc}`;
      const keys = Object.keys(doc.attrs || {});
      if (keys.length) value += '\n\n属性：' + keys.map(k => '`' + k + '`').join('、');
      return md(value, rangeAt(text, t.start, t.start + t.name.length + 1));
    }
    const info = analysis.tagInfo(t.prefix, t.localName);
    if (info && info.filePath) {
      let value = `**自定义标签** \`<${t.name}>\`\n\n文件：\`${path.basename(info.filePath)}\``;
      const attrs = Object.keys(info.attrs || {});
      if (attrs.length) value += '\n\n属性：' + attrs.map(k => '`' + k + '`').join('、');
      return md(value, rangeAt(text, t.start, t.start + t.name.length + 1));
    }
    return null;
  }
  if (!attr) return null;
  const [attrName, a] = attr;
  const valueRange = rangeAt(text, a.valueStart !== null && a.valueStart !== undefined ? a.valueStart : a.start, a.valueEnd !== null && a.valueEnd !== undefined ? a.valueEnd : a.end);
  if (t.name === 'jsp:useBean' && (attrName === 'class' || attrName === 'type') && a.value) {
    const info = ws.index.resolveClass(a.value, analysis.ctx);
    if (info) return md(classMarkdown(ws, info), valueRange);
  }
  if ((t.name === 'jsp:include' || t.name === 'jsp:forward') && attrName === 'page' && a.value) {
    const target = resolveInclude(analysis, a.value);
    if (target) return md('**包含/转发目标**：`' + target + '`', valueRange);
  }
  const doc = getTagDoc(t.name);
  if (doc && doc.attrs && doc.attrs[attrName]) return md(`\`${t.name}\` 的 \`${attrName}\`：${doc.attrs[attrName]}`, valueRange);
  if (t.prefix && analysis.effectiveTaglibs.has(t.prefix)) {
    const info = analysis.tagInfo(t.prefix, t.localName);
    if (info && info.attrs && info.attrs[attrName]) {
      const ad = info.attrs[attrName];
      return md(`\`${attrName}\`${ad.required === 'true' ? '（必填）' : ''}${ad.description ? '：' + ad.description : ''}`, valueRange);
    }
  }
  return null;
}

function definitionTag(ws, analysis, offset, text) {
  const t = findTagAt(analysis.doc, offset);
  if (!t) return null;
  const inName = offset >= t.start && offset <= t.start + t.name.length + 1;
  if (inName) {
    const info = analysis.tagInfo(t.prefix, t.localName);
    if (info && info.filePath) return lspLocation(ws, { filePath: info.filePath, start: 0, end: 0 });
    return null;
  }
  const attr = Object.entries(t.attrs || {}).find(([n, a]) => {
    const end = a.valueEnd !== null && a.valueEnd !== undefined ? a.valueEnd : a.end;
    return offset >= a.start && offset <= end;
  });
  if (!attr) return null;
  const [name, a] = attr;
  if (t.name === 'jsp:useBean' && (name === 'class' || name === 'type') && a.value) {
    const info = ws.index.resolveClass(a.value, analysis.ctx);
    if (info) return lspLocation(ws, { filePath: info.file.filePath, start: info.decl.nameStart, end: info.decl.nameEnd });
  }
  if ((t.name === 'jsp:include' || t.name === 'jsp:forward') && name === 'page' && a.value) {
    const target = resolveInclude(analysis, a.value);
    if (target) return lspLocation(ws, { filePath: target, start: 0, end: 0 });
  }
  return null;
}

// ---------------------------------------------------------------- HTML class attributes → CSS

function cssClassTokenAt(tag, offset) {
  if (!tag || tag.closing || tag.prefix) return null;
  let classAttr = null;
  for (const [name, a] of Object.entries(tag.attrs || {})) {
    if (name.toLowerCase() === 'class') { classAttr = a; break; }
  }
  if (!classAttr || classAttr.value === null || classAttr.value === undefined) return null;
  if (classAttr.valueStart === null || classAttr.valueStart === undefined) return null;
  if (classAttr.valueEnd === null || classAttr.valueEnd === undefined) return null;
  if (offset < classAttr.valueStart || offset > classAttr.valueEnd) return null;
  for (const tok of parseClassTokens(classAttr.value)) {
    if (!tok.literal) continue;
    const start = classAttr.valueStart + tok.start;
    const end = classAttr.valueStart + tok.end;
    if (offset >= start && offset <= end) return { token: tok, attr: classAttr, start, end };
  }
  return null;
}

function hoverCss(ws, analysis, offset, text) {
  const tag = findTagAt(analysis.doc, offset);
  if (!tag) return null;
  const hit = cssClassTokenAt(tag, offset);
  if (!hit) return null;
  const defs = createCssResolver(ws, analysis).find(hit.token.name);
  if (!defs.length) return null;
  let value = `**CSS 类** \`.${hit.token.name}\`\n\n`;
  const snippet = cssRuleSnippet(ws, defs[0]);
  if (snippet) value += '```css\n' + snippet + '\n```\n\n';
  value += '**定义**：';
  for (const d of defs.slice(0, 5)) value += `\n- \`${locationText(ws, d.filePath, d.start)}\``;
  if (defs.length > 5) value += `\n- 等 ${defs.length} 处`;
  return md(value, rangeAt(text, hit.start, hit.end));
}

function definitionCss(ws, analysis, offset) {
  const tag = findTagAt(analysis.doc, offset);
  if (!tag) return null;
  const hit = cssClassTokenAt(tag, offset);
  if (!hit) return null;
  const defs = createCssResolver(ws, analysis).find(hit.token.name);
  if (!defs.length) return null;
  return defs.slice(0, 20)
    .map(d => lspLocation(ws, { filePath: d.filePath, start: d.start, end: d.end }))
    .filter(Boolean);
}

function jsSymbolMarkdown(ws, sym, all) {
  let out = '```javascript\n' + (sym.signature || sym.name) + '\n```\n';
  if (sym.jsdoc) out += '\n' + sanitizeDoc(sym.jsdoc) + '\n';
  out += `\n**定义**：\`${locationText(ws, sym.filePath, sym.nameStart)}\``;
  if (all && all.length > 1) out += `\n\n_同名定义 ${all.length} 处_`;
  return out;
}

function hoverJs(ws, analysis, offset, text) {
  const ja = analysis.jsAt(offset);
  if (!ja || !ja.token) return null;
  const sym = ja.decl || (ja.symbols && ja.symbols[0]);
  if (!sym) return null;
  const range = rangeAt(text, ja.token.s, ja.token.e);
  return md(jsSymbolMarkdown(ws, sym, ja.symbols), range);
}

function definitionJs(ws, analysis, offset) {
  const ja = analysis.jsAt(offset);
  if (!ja || !ja.token) return null;
  const list = ja.decl ? [ja.decl] : (ja.symbols || []);
  return list.slice(0, 10).map(s => lspLocation(ws, { filePath: s.filePath, start: s.nameStart, end: s.nameEnd })).filter(Boolean);
}

function completeJs(ws, analysis, offset) {
  const text = analysis.doc.text;
  const region = (analysis.jsRegions || []).find(r => r.start <= offset && offset <= r.end);
  if (!region) return null;
  const before = text.slice(region.start, offset);
  if (/\.\s*$/.test(before)) return null;
  const items = [];
  const seen = new Set();
  const push = it => { if (!seen.has(it.label)) { seen.add(it.label); items.push(it); } };
  for (const kw of ['var', 'let', 'const', 'function', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'try', 'catch', 'finally', 'new', 'this', 'typeof', 'instanceof', 'true', 'false', 'null', 'undefined', 'async', 'await', 'class', 'extends', 'delete', 'in', 'of']) {
    push(completionItem(kw, K.Keyword, 'JavaScript 关键字', kw, null, '3' + kw));
  }
  for (const s of analysis.jsSymbols || []) {
    if (s.kind === 'function') push(completionItem(s.name, K.Function, s.signature, s.name + '(', s.jsdoc ? sanitizeDoc(s.jsdoc) : null, '1' + s.name));
    else if (s.kind === 'class') push(completionItem(s.name, K.Class, s.signature, s.name, null, '1' + s.name));
    else if (s.kind === 'variable') push(completionItem(s.name, K.Variable, s.signature, s.name, null, '2' + s.name));
    if (items.length > 600) break;
  }
  if (ws.jsIndex) {
    for (const s of ws.jsIndex.allSymbols(300)) {
      if (s.kind === 'function') push(completionItem(s.name, K.Function, s.signature, s.name + '(', s.jsdoc ? sanitizeDoc(s.jsdoc) : null, '2' + s.name));
      else if (s.kind === 'class') push(completionItem(s.name, K.Class, s.signature, s.name, null, '2' + s.name));
      if (items.length > 800) break;
    }
  }
  return { isIncomplete: false, items };
}

function signatureHelpJs(ws, analysis, offset, text) {
  const region = (analysis.jsRegions || []).find(r => r.start <= offset && offset <= r.end);
  if (!region) return null;
  const before = text.slice(region.start, offset);
  const m = /([A-Za-z_$][\w$]*)\s*\(([^()]*)$/.exec(before);
  if (!m) return null;
  const name = m[1];
  const args = m[2] || '';
  const active = countCommas(args, 0, args.length);
  let syms = (analysis.jsSymbols || []).filter(s => s.name === name && s.kind === 'function');
  if (!syms.length && ws.jsIndex) syms = ws.jsIndex.find(name, [], 8);
  if (!syms.length) return null;
  const signatures = syms.slice(0, 5).map(s => ({
    label: `${s.name}(${(s.params || []).join(', ')})`,
    documentation: s.jsdoc ? { kind: 'markdown', value: sanitizeDoc(s.jsdoc) } : undefined,
    parameters: (s.params || []).map(p => ({ label: p }))
  }));
  return { signatures, activeSignature: 0, activeParameter: Math.max(0, active) };
}

function hover(ws, uri, position) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const text = entry.text;
  const offset = offsetAt(text, position);
  const analysis = ws.analysisFor(uri);
  if (!analysis) return null;
  return hoverEl(ws, analysis, offset, text)
    || hoverJava(ws, analysis, offset, text)
    || hoverJs(ws, analysis, offset, text)
    || hoverDirective(ws, analysis, offset, text)
    || hoverTag(ws, analysis, offset, text)
    || hoverCss(ws, analysis, offset, text);
}

function definition(ws, uri, position) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const text = entry.text;
  const offset = offsetAt(text, position);
  const analysis = ws.analysisFor(uri);
  if (!analysis) return null;
  const el = definitionEl(ws, analysis, offset);
  if (el && el.length !== 0) return el;
  const j = definitionJava(ws, analysis, offset);
  if (j && j.length !== 0) return j;
  const js = definitionJs(ws, analysis, offset);
  if (js && js.length !== 0) return js;
  const d = findDirectiveAt(analysis.doc, offset);
  if (d) {
    if (d.name === 'include' && d.attrs.file && d.attrs.file.value) {
      const target = resolveInclude(analysis, d.attrs.file.value);
      if (target) return lspLocation(ws, { filePath: target, start: 0, end: 0 });
    }
    if (d.attrs && d.attrs.import && d.attrs.import.valueStart !== null && offset >= d.attrs.import.valueStart && offset <= d.attrs.import.valueEnd) {
      const v = d.attrs.import.value;
      const idx = Math.max(0, Math.min(v.length, offset - d.attrs.import.valueStart));
      for (const part of splitCsv(v)) {
        const at = v.indexOf(part);
        if (idx >= at && idx <= at + part.length) {
          const info = ws.index.resolveClass(part.replace(/\.\*$/, ''), analysis.ctx);
          if (info) return lspLocation(ws, { filePath: info.file.filePath, start: info.decl.nameStart, end: info.decl.nameEnd });
        }
      }
    }
  }
  return definitionTag(ws, analysis, offset, text) || definitionCss(ws, analysis, offset);
}

// ---------------------------------------------------------------- completion

function completionItem(label, kind, detail, insertText, documentation, sortText) {
  const item = { label, kind, detail: detail || undefined, insertText: insertText === undefined ? label : insertText, sortText: sortText || label };
  if (documentation) item.documentation = { kind: 'markdown', value: documentation };
  return item;
}

function membersOfType(ws, type, elMode) {
  const items = [];
  const seen = new Set();
  const push = item => {
    if (seen.has(item.label)) return;
    seen.add(item.label);
    items.push(item);
  };
  if (!type) return items;
  if (type.kind === 'scope') {
    const attrs = ws.project.attributes.filter(a => a.scope === type.scope || !a.scope);
    for (const a of attrs) push(completionItem(a.name, K.Property, typeText(ws.index, a.type), a.name, modelAttributeMarkdown(ws, a), '1' + a.name));
    return items;
  }
  if (type.kind === 'class' && ws.index.isMap(type)) {
    const v = ws.index.mapValueType(type);
    for (const m of ['get', 'containsKey', 'size', 'isEmpty', 'keySet', 'values', 'entrySet', 'put']) {
      push(completionItem(m, K.Method, (m === 'get' ? 'V' : '') + ' Map.' + m, m + (elMode ? '' : '('), null, '2' + m));
    }
    return items;
  }
  if (type.kind === 'class' && ws.index.isListLike(type)) {
    const e = ws.index.elementType(type);
    for (const m of ['get', 'size', 'isEmpty', 'iterator', 'stream', 'add', 'contains']) {
      push(completionItem(m, K.Method, 'List.' + m, m + (elMode ? '' : '('), null, '2' + m));
    }
    if (e) push(completionItem('size', K.Property, 'int', 'size', null, '1size'));
    return items;
  }
  if (type.kind === 'class' && (ws.index.isString(type) || type.name === 'String')) {
    for (const m of ['length', 'substring', 'indexOf', 'contains', 'startsWith', 'endsWith', 'toLowerCase', 'toUpperCase', 'trim', 'replace', 'split', 'equals', 'isEmpty', 'charAt']) {
      push(completionItem(m, K.Method, 'String.' + m, m + (elMode ? '' : '('), null, '2' + m));
    }
    return items;
  }
  if (type.kind === 'class' && type.classInfo) {
    const info = type.classInfo;
    const fields = [];
    const getters = [];
    const methods = [];
    for (const f of info.decl.fields) {
      if (elMode && f.modifiers.includes('static')) continue;
      if (f.name === 'serialVersionUID' || f.name === 'this$0') continue;
      fields.push(f);
    }
    for (const m of info.decl.methods) {
      if (elMode && m.modifiers.includes('static')) continue;
      if (m.params.length === 0 && /^(get|is)[A-Z]/.test(m.name)) getters.push(m);
      else methods.push(m);
    }
    for (const f of fields) {
      const name = f.name;
      push(completionItem(name, elMode ? K.Property : K.Field, typeText(ws.index, ws.index.resolveTypeRef(f.type, ws.index.classContext(info), {})), name, f.javadoc ? sanitizeDoc(f.javadoc) : null, '1' + name));
    }
    for (const m of getters) {
      let name = m.name.replace(/^(get|is)/, '');
      if (!name) continue;
      name = name.charAt(0).toLowerCase() + name.slice(1);
      push(completionItem(name, K.Property, typeText(ws.index, ws.index.resolveTypeRef(m.returnType || { name: 'void' }, ws.index.classContext(info), {})), name, m.javadoc ? sanitizeDoc(m.javadoc) : null, '1' + name));
    }
    for (const m of methods) {
      if (m.constructor) continue;
      push(completionItem(m.name, K.Method, signatureOfMethod(ws.index, m), m.name + (elMode ? '' : '('), m.javadoc ? sanitizeDoc(m.javadoc) : null, '2' + m.name));
    }
    const supers = ws.index.directSupertypes(info, {});
    for (const s of supers.slice(0, 4)) {
      const sub = membersOfType(ws, { kind: 'class', name: s.info.name, fqn: s.info.fqn, classInfo: s.info, args: s.args, dims: 0 }, elMode);
      for (const it of sub) push(it);
    }
  }
  return items;
}

function findBaseStart(text, lower, endOffset) {
  let i = endOffset - 1;
  let quote = null;
  let paren = 0, bracket = 0;
  while (i >= lower) {
    const ch = text[i];
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null;
      i--;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; i--; continue; }
    if (ch === ')') { paren++; i--; continue; }
    if (ch === '(') {
      if (paren > 0) paren--;
      else return i + 1;
      i--;
      continue;
    }
    if (ch === ']') { bracket++; i--; continue; }
    if (ch === '[') { if (bracket > 0) bracket--; else return i + 1; i--; continue; }
    if (paren === 0 && bracket === 0) {
      if (/[,;=?:+\-*\/%<>!&|{}]/.test(ch)) return i + 1;
    }
    i--;
  }
  return lower;
}

function completeEl(ws, analysis, offset) {
  const text = analysis.doc.text;
  let region = findElRegionAt(analysis.doc, offset);
  if (!region) {
    const before = text.lastIndexOf('${', offset);
    const before2 = text.lastIndexOf('#{', offset);
    const at = Math.max(before, before2);
    if (at >= 0 && !text.slice(at, offset).includes('}')) region = { codeStart: at + 2, codeEnd: offset };
  }
  if (!region) return null;
  const from = region.codeStart;
  const before = text.slice(from, offset);
  const dot = before.endsWith('.');
  if (dot) {
    const end = offset - 1;
    const start = findBaseStart(text, from, end);
    const baseText = text.slice(start, end);
    if (!baseText.trim()) return [];
    const toks = tokenizeEl(baseText);
    const parser = new ElParser(toks, 0, toks.length, analysis.elResolver);
    let node = null;
    try { node = parser.parse(); } catch (_) { node = null; }
    if (node && node.type) return { isIncomplete: false, items: membersOfType(ws, node.type, true) };
    return { isIncomplete: false, items: [] };
  }
  const fnMatch = /([A-Za-z_$][\w$]*):([A-Za-z_$][\w$]*)?$/.exec(before);
  if (fnMatch) {
    const prefix = fnMatch[1];
    const items = [];
    if (prefix === 'fn') {
      for (const name of require('./jstl').FUNCTIONS ? Object.keys(require('./jstl').FUNCTIONS) : []) {
        items.push(completionItem(name, K.Function, 'JSTL fn:' + name, name + '(', getFunctionDoc(name) ? getFunctionDoc(name).desc : null, '1' + name));
      }
    } else {
      const info = analysis.effectiveTaglibs.get(prefix);
      if (info && info.tagdir) {
        const dir = info.tagdir.startsWith('/') ? path.join(analysis.webappRoot, info.tagdir) : path.resolve(path.dirname(analysis.doc.filePath), info.tagdir);
        try {
          for (const f of fs.readdirSync(dir)) {
            const m = /^(.*)\.(tag|tagx)$/i.exec(f);
            if (m) items.push(completionItem(m[1], K.Function, '自定义标签', m[1], null, '1' + m[1]));
          }
        } catch (_) {}
      }
    }
    return { isIncomplete: false, items };
  }
  const items = [];
  const seen = new Set();
  const push = it => { if (!seen.has(it.label)) { seen.add(it.label); items.push(it); } };
  for (const l of analysis.locals) {
    if (l.start !== undefined && offset < l.start) continue;
    if (l.end !== undefined && offset > l.end) continue;
    push(completionItem(l.name, K.Variable, typeText(ws.index, l.type), l.name, localMarkdown(ws, l), '0' + l.name));
  }
  for (const a of ws.project.attributes) {
    if (a.name === 'item') continue;
    push(completionItem(a.name, K.Property, typeText(ws.index, a.type), a.name, modelAttributeMarkdown(ws, a), '1' + a.name));
    if (items.length > 400) break;
  }
  for (const name of ['pageContext', 'request', 'response', 'session', 'application', 'config', 'out', 'page', 'exception', 'param', 'paramValues', 'header', 'headerValues', 'cookie', 'initParam', 'pageScope', 'requestScope', 'sessionScope', 'applicationScope']) {
    const entry = analysis.elEnv.lookup(name, offset)[0];
    push(completionItem(name, K.Variable, entry ? typeText(ws.index, entry.type) : '', name, entry && entry.source === 'implicit' ? implicitMarkdown(ws, name, entry) : null, '2' + name));
  }
  for (const p of analysis.effectiveTaglibs.keys()) {
    if (p === 'fn' || p === 'c' || p === 'fmt') push(completionItem(p + ':', K.Module, '标签库前缀', p + ':', null, '3' + p));
  }
  return { isIncomplete: false, items };
}

function completeJava(ws, analysis, offset) {
  const text = analysis.doc.text;
  const region = findJavaRegionAt(analysis.doc, offset);
  if (!region) return null;
  const from = region.codeStart;
  const before = text.slice(from, offset);
  if (before.endsWith('.')) {
    const end = offset - 1;
    const start = findBaseStart(text, from, end);
    const baseText = text.slice(start, end);
    if (!baseText.trim()) return { isIncomplete: false, items: [] };
    const toks = require('./java').tokenize(baseText);
    const env = analysis.envAt(offset);
    const parser = new ExprParser(toks, 0, toks.length, env, analysis.ctx, ws.index);
    let node = null;
    try { node = parser.parse().node; } catch (_) { node = null; }
    if (node && node.type) return { isIncomplete: false, items: membersOfType(ws, node.type, false) };
    return { isIncomplete: false, items: [] };
  }
  const items = [];
  const seen = new Set();
  const push = it => { if (!seen.has(it.label)) { seen.add(it.label); items.push(it); } };
  for (const kw of KEYWORDS) push(completionItem(kw, K.Keyword, 'Java 关键字', kw, null, '3' + kw));
  for (const d of analysis.decls) {
    if (d.start > offset) continue;
    if (d.scopeEnd < offset) continue;
    push(completionItem(d.name, K.Variable, typeText(ws.index, d.type), d.name, null, '0' + d.name));
  }
  for (const name of ['request', 'response', 'session', 'application', 'config', 'out', 'pageContext', 'page', 'exception']) {
    push(completionItem(name, K.Variable, '', name, null, '1' + name));
  }
  if (analysis.pageInfo) {
    for (const f of analysis.pageInfo.decl.fields) push(completionItem(f.name, K.Field, trimTypeRaw(f.type.raw || f.type.name), f.name, f.javadoc ? sanitizeDoc(f.javadoc) : null, '0' + f.name));
    for (const m of analysis.pageInfo.decl.methods) push(completionItem(m.name, K.Method, signatureOfMethod(ws.index, m), m.name + '(', m.javadoc ? sanitizeDoc(m.javadoc) : null, '2' + m.name));
  }
  for (const [simple, set] of ws.index.simple) {
    if (simple.length < 2) continue;
    for (const fqn of set) {
      const info = ws.index.classes.get(fqn);
      if (!info || info.external) continue;
      push(completionItem(simple, K.Class, fqn, simple, info.decl.javadoc ? sanitizeDoc(info.decl.javadoc) : null, '4' + simple));
      break;
    }
    if (items.length > 600) break;
  }
  return { isIncomplete: false, items };
}

function completeDirective(ws, analysis, offset) {
  const text = analysis.doc.text;
  const d = findDirectiveAt(analysis.doc, offset);
  if (!d) return null;
  const before = text.slice(d.start, offset);
  if (before.includes('import=') || before.match(/import\s*=\s*["'][^"']*$/)) {
    const items = [];
    const seen = new Set();
    for (const [simple, set] of ws.index.simple) {
      if (simple.length < 2) continue;
      for (const fqn of set) {
        const info = ws.index.classes.get(fqn);
        if (!info || info.external) continue;
        if (seen.has(fqn)) continue;
        seen.add(fqn);
        items.push(completionItem(simple, K.Class, fqn, fqn, null, '2' + fqn));
        break;
      }
      if (items.length > 500) break;
    }
    for (const p of ['java.util.*', 'java.util.Date', 'java.text.SimpleDateFormat', 'java.math.BigDecimal', 'javax.servlet.http.HttpServletRequest', 'javax.servlet.http.HttpSession']) {
      items.push(completionItem(p, K.Package, '常用导入', p, null, '3' + p));
    }
    return { isIncomplete: false, items };
  }
  if (/taglib/.test(before) && /uri\s*=\s*["'][^"']*$/.test(before)) {
    return { isIncomplete: false, items: [
      completionItem('http://java.sun.com/jsp/jstl/core', K.Value, 'JSTL Core', 'http://java.sun.com/jsp/jstl/core', null, '1'),
      completionItem('http://java.sun.com/jsp/jstl/fmt', K.Value, 'JSTL Format', 'http://java.sun.com/jsp/jstl/fmt', null, '2'),
      completionItem('http://java.sun.com/jsp/jstl/functions', K.Value, 'JSTL Functions', 'http://java.sun.com/jsp/jstl/functions', null, '3')
    ] };
  }
  if (/include/.test(before) && /file\s*=\s*["'][^"']*$/.test(before)) {
    const dir = path.dirname(analysis.doc.filePath);
    const items = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/\.(jsp|jspf|tag|tagx)$/i.test(f)) items.push(completionItem(f, K.File, '相对路径', f, null, '1' + f));
      }
    } catch (_) {}
    return { isIncomplete: false, items };
  }
  return { isIncomplete: false, items: ['page', 'include', 'taglib', 'tag', 'attribute', 'variable'].map(n => completionItem(n, K.Keyword, 'JSP 指令', n, getDirectiveDoc(n) ? getDirectiveDoc(n).desc : null, '1' + n)) };
}

function completeTag(ws, analysis, offset) {
  const text = analysis.doc.text;
  const lt = text.lastIndexOf('<', offset);
  if (lt < 0) return null;
  const between = text.slice(lt, offset);
  if (between.includes('>')) return null;
  if (/(class|type)\s*=\s*["'][^"']*$/.test(between)) {
    const items = [];
    const seen = new Set();
    for (const [simple, set] of ws.index.simple) {
      if (simple.length < 2) continue;
      for (const fqn of set) {
        const info = ws.index.classes.get(fqn);
        if (!info || info.external || seen.has(fqn)) continue;
        seen.add(fqn);
        items.push(completionItem(simple, K.Class, fqn, fqn, info.decl.javadoc ? sanitizeDoc(info.decl.javadoc) : null, '2' + fqn));
        break;
      }
      if (items.length > 400) break;
    }
    return { isIncomplete: false, items };
  }
  if (/(page|file)\s*=\s*["'][^"']*$/.test(between)) {
    const dir = path.dirname(analysis.doc.filePath);
    const items = [];
    try {
      for (const f of fs.readdirSync(dir)) {
        if (/\.(jsp|jspf|tag|tagx)$/i.test(f)) items.push(completionItem(f, K.File, '相对路径', f, null, '1' + f));
      }
    } catch (_) {}
    return { isIncomplete: false, items };
  }
  if (!/^<\/?[A-Za-z0-9_:.\-]*$/.test(between)) {
    // inside a tag: complete attributes
    const m = /<([A-Za-z][A-Za-z0-9_:.\-]*)/.exec(text.slice(lt, offset + 1));
    if (!m) return null;
    const tagName = m[1];
    const doc = getTagDoc(tagName);
    if (doc) return { isIncomplete: false, items: Object.keys(doc.attrs || {}).map(a => completionItem(a, K.Property, a, a, doc.attrs[a], '1' + a)) };
    const t = findTagAt(analysis.doc, offset);
    if (t) {
      const info = analysis.tagInfo(t.prefix, t.localName);
      if (info && info.attrs) return { isIncomplete: false, items: Object.keys(info.attrs).map(a => completionItem(a, K.Property, a, a, info.attrs[a].description || null, '1' + a)) };
    }
    return { isIncomplete: false, items: [] };
  }
  const partial = between.replace(/^<\/?/, '');
  const colon = partial.indexOf(':');
  if (colon >= 0) {
    const prefix = partial.slice(0, colon);
    const typed = partial.slice(colon + 1);
    const items = [];
    for (const full of jstlTagsForPrefix(prefix)) {
      const local = full.split(':')[1];
      if (typed && !local.startsWith(typed)) continue;
      const doc = getTagDoc(full);
      items.push(completionItem(local, K.Function, full, local, doc ? doc.desc : null, '1' + local));
    }
    if (analysis.effectiveTaglibs.has(prefix)) {
      const info = analysis.effectiveTaglibs.get(prefix);
      if (info && info.tagdir) {
        const dir = info.tagdir.startsWith('/') ? path.join(analysis.webappRoot, info.tagdir) : path.resolve(path.dirname(analysis.doc.filePath), info.tagdir);
        try {
          for (const f of fs.readdirSync(dir)) {
            const m = /^(.*)\.(tag|tagx)$/i.exec(f);
            if (m) items.push(completionItem(m[1], K.Function, '自定义标签', m[1], null, '1' + m[1]));
          }
        } catch (_) {}
      }
    }
    return { isIncomplete: false, items };
  }
  return { isIncomplete: false, items: ['c:', 'fmt:', 'jsp:'].map(p => completionItem(p, K.Module, '标签库前缀', p, null, '1' + p)) };
}

function completion(ws, uri, position) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const offset = offsetAt(entry.text, position);
  const analysis = ws.analysisFor(uri);
  if (!analysis) return null;
  return completeEl(ws, analysis, offset)
    || completeJava(ws, analysis, offset)
    || completeJs(ws, analysis, offset)
    || completeDirective(ws, analysis, offset)
    || completeTag(ws, analysis, offset)
    || { isIncomplete: false, items: [] };
}

// ---------------------------------------------------------------- signature help

function findCallAt(roots, offset, kind) {
  let best = null, bestSpan = Infinity;
  const visit = n => {
    if (!n || typeof n !== 'object') return;
    if (n.kind === 'call' && n.s <= offset && offset <= n.e) {
      const span = n.e - n.s;
      if (span < bestSpan) { best = n; bestSpan = span; }
    }
    for (const k of ['base', 'callee', 'operand', 'left', 'right', 'cond', 'then', 'else', 'expr', 'index']) visit(n[k]);
    if (n.args) for (const a of n.args) visit(a);
  };
  for (const r of roots) visit(r);
  return best;
}

function countCommas(text, from, to) {
  let depth = 0, count = 0, quote = null;
  for (let i = from; i < to && i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === '\\') i++; else if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    else if (ch === ',' && depth <= 1) count++;
  }
  return count;
}

function signatureHelp(ws, uri, position) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const text = entry.text;
  const offset = offsetAt(text, position);
  const analysis = ws.analysisFor(uri);
  if (!analysis) return null;
  const elCall = findCallAt(analysis.elRoots, offset);
  if (elCall && elCall.methods && elCall.methods.length) {
    const from = elCall.callee ? elCall.callee.e : elCall.s;
    const active = countCommas(text, from, offset);
    return buildSignatures(ws, elCall.methods, active);
  }
  const jCall = findCallAt(analysis.javaRoots, offset);
  if (jCall && jCall.methods && jCall.methods.length) {
    const from = jCall.callee ? jCall.callee.e : jCall.s;
    const active = countCommas(text, from, offset);
    return buildSignatures(ws, jCall.methods, active);
  }
  return signatureHelpJs(ws, analysis, offset, text);
}

function buildSignatures(ws, methods, active) {
  const signatures = methods.slice(0, 8).map(r => {
    const m = r.method;
    const params = (m.params || []).map(p => ({ label: p.name, documentation: p.type.raw ? trimTypeRaw(p.type.raw) : undefined }));
    return {
      label: `${m.name}(${(m.params || []).map(p => `${trimTypeRaw(p.type.raw || p.type.name)} ${p.name}`).join(', ')})`,
      documentation: m.javadoc ? { kind: 'markdown', value: sanitizeDoc(m.javadoc) } : undefined,
      parameters: params
    };
  });
  return { signatures, activeSignature: 0, activeParameter: Math.max(0, active) };
}

// ---------------------------------------------------------------- symbols, links, diagnostics, folding

function documentSymbols(ws, uri) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const analysis = ws.analysisFor(uri);
  const doc = entry.doc;
  const text = entry.text;
  const symbols = [];
  const push = (name, kind, s, e, selS, selE, children) => {
    symbols.push({ name, kind, range: rangeAt(text, s, e), selectionRange: rangeAt(text, selS === undefined ? s : selS, selE === undefined ? e : selE), children: children || undefined });
  };
  for (const d of doc.directives) {
    if (d.name === 'include' && d.attrs.file && d.attrs.file.value) {
      push('include: ' + d.attrs.file.value, SK.File, d.start, d.end, d.attrs.file.valueStart, d.attrs.file.valueEnd);
    } else if (d.name === 'taglib') {
      const p = d.attrs.prefix ? d.attrs.prefix.value : '';
      const u = d.attrs.uri ? d.attrs.uri.value : (d.attrs.tagdir ? d.attrs.tagdir.value : '');
      push('taglib ' + p + ' → ' + u, SK.Namespace, d.start, d.end);
    } else if (d.name === 'page' && d.attrs.import) {
      for (const part of splitCsv(d.attrs.import.value)) {
        push('import ' + part, SK.Package, d.start, d.end);
      }
    }
  }
  for (const r of doc.javaRegions) {
    if (r.javaKind !== 'declaration') continue;
    const code = text.slice(r.codeStart, r.codeEnd);
    if (!code.trim()) continue;
    const prefix = 'class __Decl {\n';
    try {
      const { parseJavaFile } = require('./java');
      const parsed = parseJavaFile(prefix + code + '\n}', `${uri}#decl`);
      const decl = parsed.types[0];
      if (!decl) continue;
      const delta = r.codeStart - prefix.length;
      for (const f of decl.fields) push(f.name, SK.Field, f.start + delta, f.end + delta, f.nameStart + delta, f.nameEnd + delta);
      for (const m of decl.methods) push(m.name, m.constructor ? SK.Constructor : SK.Method, m.start + delta, m.end + delta, m.nameStart + delta, m.nameEnd + delta);
    } catch (_) {}
  }
  for (const s of analysis.jsSymbols || []) {
    if (s.filePath !== entry.filePath || !s.inline) continue;
    if (s.kind === 'function') push(s.name, SK.Function, s.start, s.end, s.nameStart, s.nameEnd);
    else if (s.kind === 'class') push(s.name, SK.Class, s.start, s.end, s.nameStart, s.nameEnd);
    else if (s.kind === 'variable') push(s.name, SK.Variable, s.start, s.end, s.nameStart, s.nameEnd);
  }
  for (const t of doc.tags) {
    if (t.name === 'form' || t.name === 'table' || t.name === 'section' || t.name === 'iframe') {
      const id = t.attrs.id ? t.attrs.id.value : (t.attrs.name ? t.attrs.name.value : '');
      if (id) push(t.name + '#' + id, SK.Object, t.start, t.end || t.openEnd, t.start, t.openEnd);
    } else if (/^h[1-3]$/i.test(t.name)) {
      const start = t.openEnd;
      const end = t.closeStart || t.openEnd;
      const label = text.slice(start, end).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      if (label) push(label.slice(0, 80), SK.String, t.start, t.end || t.openEnd, t.start, t.openEnd);
    } else if (t.name === 'script' && t.attrs.src && t.attrs.src.value) {
      push('script: ' + t.attrs.src.value, SK.Module, t.start, t.end || t.openEnd, t.attrs.src.valueStart, t.attrs.src.valueEnd);
    } else if (t.name === 'link' && t.attrs.href && t.attrs.href.value) {
      push('link: ' + t.attrs.href.value, SK.File, t.start, t.end || t.openEnd, t.attrs.href.valueStart, t.attrs.href.valueEnd);
    }
  }
  symbols.sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.character - b.range.start.character);
  return symbols;
}

function documentLinks(ws, uri) {
  const entry = ws.getDoc(uri);
  if (!entry) return null;
  const analysis = ws.analysisFor(uri);
  const links = [];
  for (const inc of entry.doc.includes) {
    if (inc.kind !== 'static' || !inc.attr) continue;
    const target = resolveInclude(analysis, inc.target);
    if (target) links.push({ range: rangeAt(entry.text, inc.attr.valueStart, inc.attr.valueEnd), target: pathToUri(target), tooltip: '打开被包含文件' });
  }
  for (const t of entry.doc.tags) {
    if (t.name !== 'jsp:include' && t.name !== 'jsp:forward') continue;
    const a = t.attrs.page;
    if (!a || !a.value) continue;
    const target = resolveInclude(analysis, a.value);
    if (target) links.push({ range: rangeAt(entry.text, a.valueStart, a.valueEnd), target: pathToUri(target), tooltip: '打开目标页面' });
  }
  for (const t of entry.doc.tags) {
    const attr = t.name === 'script' ? t.attrs.src : (t.name === 'link' ? t.attrs.href : null);
    if (!attr || !attr.value) continue;
    if (/^(https?:)?\/\//i.test(attr.value) || attr.value.startsWith('data:')) continue;
    let target;
    if (t.name === 'script') {
      const { resolveJsPath } = require('./jsp-analyze');
      target = resolveJsPath(entry.filePath, attr.value, analysis.webappRoot);
    } else {
      const { resolveResourcePath } = require('./jsp-analyze');
      target = resolveResourcePath(entry.filePath, attr.value, analysis.webappRoot);
    }
    if (!target) continue;
    links.push({ range: rangeAt(entry.text, attr.valueStart, attr.valueEnd), target: pathToUri(target), tooltip: '打开本地资源' });
  }
  for (const d of entry.doc.directives) {
    if (d.name !== 'page' || !d.attrs.import) continue;
    const a = d.attrs.import;
    for (const part of splitCsv(a.value)) {
      if (part.endsWith('.*')) continue;
      const info = ws.index.resolveClass(part, analysis.ctx);
      if (info && info.file && info.file.filePath && fs.existsSync(info.file.filePath)) {
        const at = entry.text.indexOf(part, a.valueStart);
        if (at >= 0 && at < a.valueEnd) links.push({ range: rangeAt(entry.text, at, at + part.length), target: pathToUri(info.file.filePath), tooltip: '打开 Java 源文件' });
      }
    }
  }
  // HTML class="..." values that resolve to a stylesheet become clickable links
  // (inline <style> definitions are handled by textDocument/definition instead,
  // so we do not link a file back to itself).
  const cssResolver = createCssResolver(ws, analysis);
  const currentPath = path.resolve(entry.filePath).toLowerCase();
  for (const t of entry.doc.tags) {
    if (t.closing || t.prefix) continue;
    let classAttr = null;
    for (const [name, a] of Object.entries(t.attrs || {})) {
      if (name.toLowerCase() === 'class') { classAttr = a; break; }
    }
    if (!classAttr || !classAttr.value || classAttr.valueStart === null || classAttr.valueStart === undefined) continue;
    for (const tok of parseClassTokens(classAttr.value)) {
      if (!tok.literal) continue;
      const defs = cssResolver.find(tok.name);
      if (!defs.length) continue;
      const def = defs.find(d => path.resolve(d.filePath).toLowerCase() !== currentPath);
      if (!def) continue;
      links.push({
        range: rangeAt(entry.text, classAttr.valueStart + tok.start, classAttr.valueStart + tok.end),
        target: pathToUri(def.filePath),
        tooltip: `打开 CSS 类 .${tok.name}（${locationText(ws, def.filePath, def.start)}）`
      });
    }
  }
  return links;
}

function diagnostics(ws, uri) {
  const entry = ws.getDoc(uri);
  if (!entry) return [];
  const analysis = ws.analysisFor(uri);
  const text = entry.text;
  const seen = new Set();
  const out = [];
  for (const e of entry.doc.errors) {
    const key = (e.code || '') + '|' + e.start + '|' + (e.message || '');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      range: rangeAt(text, e.start || 0, e.end || e.start || 0),
      severity: e.severity === 'error' ? 1 : (e.severity === 'info' ? 3 : 2),
      source: 'jsp-lsp',
      code: e.code || 'jsp',
      message: e.message || 'JSP 语法问题'
    });
  }
  return out;
}

function foldingRanges(ws, uri) {
  const entry = ws.getDoc(uri);
  if (!entry) return [];
  const doc = entry.doc;
  const text = entry.text;
  const lm = new LineMap(text);
  const out = [];
  const add = (s, e, kind) => {
    const a = lm.positionAt(s), b = lm.positionAt(e);
    if (b.line > a.line) out.push({ startLine: a.line, endLine: b.line, kind: kind || 'region' });
  };
  for (const c of doc.comments) add(c.start, c.end, 'comment');
  for (const j of doc.javaRegions) add(j.start, j.end);
  for (const d of doc.directives) add(d.start, d.end);
  for (const t of doc.tags) {
    if (t.closeStart !== undefined && t.end !== undefined) add(t.openEnd, t.end);
  }
  for (const e of doc.elRegions) add(e.start, e.end);
  return out.slice(0, 10000);
}

function workspaceSymbols(ws, query) {
  const q = String(query || '').toLowerCase();
  const out = [];
  for (const info of ws.index.getAllClasses()) {
    if (info.external) continue;
    if (q && !info.fqn.toLowerCase().includes(q) && !info.name.toLowerCase().includes(q)) continue;
    const loc = ws.location(info.file.filePath, info.decl.nameStart, info.decl.nameEnd);
    if (!loc) continue;
    out.push({
      name: info.fqn,
      kind: info.decl.kind === 'interface' ? K.Interface : (info.decl.kind === 'enum' ? K.Enum : K.Class),
      location: loc,
      containerName: info.file.packageName || ''
    });
    if (out.length >= 3000) break;
  }
  return out;
}

module.exports = {
  hover, definition, completion, signatureHelp,
  documentSymbols, documentLinks, diagnostics, foldingRanges, workspaceSymbols,
  membersOfType, completeEl, completeJava, completeDirective, completeTag, findBaseStart, K
};
