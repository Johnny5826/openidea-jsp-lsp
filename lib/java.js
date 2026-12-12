'use strict';

const MODIFIERS = new Set([
  'public', 'protected', 'private', 'static', 'final', 'abstract', 'synchronized',
  'native', 'transient', 'volatile', 'strictfp', 'default', 'sealed', 'non-sealed'
]);

const KEYWORDS = new Set([
  'abstract', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class',
  'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'final',
  'finally', 'float', 'for', 'goto', 'if', 'implements', 'import', 'instanceof', 'int',
  'interface', 'long', 'native', 'new', 'package', 'private', 'protected', 'public',
  'return', 'short', 'static', 'strictfp', 'super', 'switch', 'synchronized', 'this',
  'throw', 'throws', 'transient', 'try', 'void', 'volatile', 'while', 'true', 'false',
  'null', 'record', 'sealed', 'permits', 'yield', 'var'
]);

const PRIMITIVES = new Set(['boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double', 'void']);

function isIdStart(ch) {
  return /[A-Za-z_$]/.test(ch) || ch.charCodeAt(0) > 127;
}
function isIdPart(ch) {
  return /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) > 127;
}

function tokenize(text, from, to) {
  if (from === undefined) from = 0;
  if (to === undefined) to = text.length;
  const tokens = [];
  let i = from;
  while (i < to) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') { i++; continue; }
    const start = i;
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < to && text[i] !== '\n' && text[i] !== '\r') i++;
      tokens.push({ t: 'comment', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const doc = text[i + 2] === '*' && text[i + 3] !== '/';
      i += 2;
      while (i < to && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i = Math.min(to, i + 2);
      tokens.push({ t: doc ? 'javadoc' : 'comment', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (ch === '"') {
      if (text[i + 1] === '"' && text[i + 2] === '"') {
        i += 3;
        while (i < to && !(text[i] === '"' && text[i + 1] === '"' && text[i + 2] === '"')) {
          if (text[i] === '\\') i++;
          i++;
        }
        i = Math.min(to, i + 3);
      } else {
        i++;
        while (i < to && text[i] !== '"') {
          if (text[i] === '\\') i++;
          i++;
        }
        i = Math.min(to, i + 1);
      }
      tokens.push({ t: 'str', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < to && text[i] !== "'") {
        if (text[i] === '\\') i++;
        i++;
      }
      i = Math.min(to, i + 1);
      tokens.push({ t: 'chr', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      i++;
      while (i < to && /[0-9A-Fa-f_xXbBoOlLfFdDeE+\-.]/.test(text[i])) {
        if ((text[i] === '+' || text[i] === '-') && !/[eE]/.test(text[i - 1])) break;
        i++;
      }
      tokens.push({ t: 'num', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (isIdStart(ch)) {
      i++;
      while (i < to && isIdPart(text[i])) i++;
      const v = text.slice(start, i);
      tokens.push({ t: KEYWORDS.has(v) ? 'kw' : 'id', v, s: start, e: i });
      continue;
    }
    const ops = ['>>>=', '...', '->', '::', '++', '--', '&&', '||', '==', '!=', '<=', '>=',
      '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>', '<<', '>>'];
    let op = null;
    for (const o of ops) {
      if (text.startsWith(o, i)) { op = o; break; }
    }
    if (!op) op = ch;
    i += op.length;
    tokens.push({ t: 'op', v: op, s: start, e: i });
  }
  return tokens;
}

function slice(text, tokens, a, b) {
  if (a > b || a >= tokens.length) return '';
  const s = tokens[a].s;
  const e = tokens[Math.min(b, tokens.length - 1)].e;
  return text.slice(s, e);
}

function skipBalanced(tokens, i, open, close, end) {
  if (i >= end || tokens[i].v !== open) return i;
  let depth = 0;
  for (; i < end; i++) {
    if (tokens[i].v === open) depth++;
    else if (tokens[i].v === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return end - 1;
}

function isModifier(tok) {
  return tok && tok.t === 'kw' && MODIFIERS.has(tok.v);
}

function skipAnnotations(tokens, i, end) {
  const annotations = [];
  while (i < end && tokens[i].v === '@' && !(tokens[i + 1] && tokens[i + 1].v === 'interface')) {
    const start = i;
    i++;
    let name = '';
    if (i < end && tokens[i].t === 'id') {
      name = tokens[i].v;
      i++;
      while (i + 1 < end && tokens[i].v === '.' && tokens[i + 1].t === 'id') {
        name += '.' + tokens[i + 1].v;
        i += 2;
      }
    }
    if (i < end && tokens[i].v === '(') i = skipBalanced(tokens, i, '(', ')', end) + 1;
    annotations.push({ name, start: tokens[start].s, end: tokens[i - 1] ? tokens[i - 1].e : tokens[start].e });
  }
  return { i, annotations };
}

function skipTypeParams(tokens, i, end) {
  if (i < end && tokens[i].v === '<') return skipBalanced(tokens, i, '<', '>', end) + 1;
  return i;
}

function parseTypeParams(tokens, i, end, text) {
  const names = [];
  if (i >= end || tokens[i].v !== '<') return { names, next: i };
  const close = skipBalanced(tokens, i, '<', '>', end);
  let depth = 0;
  let expectName = true;
  for (let j = i + 1; j < close; j++) {
    const t = tokens[j];
    if (t.v === '<') depth++;
    else if (t.v === '>') depth--;
    if (depth === 0 && t.v === ',') { expectName = true; continue; }
    if (depth === 0 && expectName && t.t === 'id' && t.v !== 'extends' && t.v !== 'super') {
      names.push(t.v);
      expectName = false;
    }
  }
  return { names, next: close + 1 };
}

function parseType(tokens, i, end, text) {
  const start = i;
  while (i < end && tokens[i].v === '@') {
    i++;
    if (i < end && tokens[i].t === 'id') {
      i++;
      while (i + 1 < end && tokens[i].v === '.' && tokens[i + 1].t === 'id') i += 2;
    }
    if (i < end && tokens[i].v === '(') i = skipBalanced(tokens, i, '(', ')', end) + 1;
  }
  if (i < end && tokens[i].v === '?') {
    i++;
    if (i < end && (tokens[i].v === 'extends' || tokens[i].v === 'super')) {
      i++;
      const inner = parseType(tokens, i, end, text);
      i = inner.next;
      return { name: '?', wildcard: tokens[i - 1] ? tokens[i - 1].v : '', args: [], dims: 0, raw: text.slice(tokens[start].s, tokens[i - 1].e), next: i, start };
    }
    return { name: '?', wildcard: null, args: [], dims: 0, raw: text.slice(tokens[start].s, tokens[start].e), next: i, start };
  }
  const nameParts = [];
  if (i < end && (tokens[i].t === 'id' || PRIMITIVES.has(tokens[i].v))) {
    nameParts.push(tokens[i].v);
    i++;
    while (i + 1 < end && tokens[i].v === '.' && tokens[i + 1].t === 'id') {
      nameParts.push('.', tokens[i + 1].v);
      i += 2;
    }
  }
  let args = [];
  if (i < end && tokens[i].v === '<') {
    const close = skipBalanced(tokens, i, '<', '>', end);
    let j = i + 1;
    while (j < close) {
      const sub = parseType(tokens, j, close, text);
      if (sub.name) args.push(sub);
      j = sub.next;
      if (j < close && tokens[j].v === ',') j++;
      else if (j < close) break;
    }
    i = close + 1;
  }
  let dims = 0;
  while (i < end) {
    if (tokens[i].v === '[' && tokens[i + 1] && tokens[i + 1].v === ']') { dims++; i += 2; }
    else if (tokens[i].v === '...') { dims++; i++; }
    else break;
  }
  const name = nameParts.join('');
  const raw = start < i ? text.slice(tokens[start].s, tokens[i - 1].e) : '';
  return { name, args, dims, raw, next: i, start };
}

function stripJavadoc(raw) {
  let s = String(raw || '');
  s = s.replace(/^\/\*\*?/, '').replace(/\*\/$/, '');
  s = s.split(/\r?\n/).map(l => l.replace(/^\s*\*\s?/, '')).join('\n').trim();
  s = s.replace(/<br\s*\/?>/gi, '\n').replace(/<p\s*\/?>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  return s.trim();
}

class JavaFileParser {
  constructor(text, filePath) {
    this.text = text;
    this.filePath = filePath;
    this.tokens = tokenize(text);
    this.packageName = '';
    this.imports = [];
    this.types = [];
  }

  parse() {
    const tokens = this.tokens;
    const end = tokens.length;
    let i = 0;
    let pendingJavadoc = null;
    while (i < end) {
      const t = tokens[i];
      if (t.t === 'javadoc') { pendingJavadoc = t.v; i++; continue; }
      if (t.t === 'comment') { i++; continue; }
      if (t.v === 'package') {
        let j = i + 1;
        const parts = [];
        while (j < end && tokens[j].v !== ';') { parts.push(tokens[j].v); j++; }
        this.packageName = parts.join('');
        i = j + 1;
        continue;
      }
      if (t.v === 'import') {
        let j = i + 1;
        let isStatic = false;
        if (j < end && tokens[j].v === 'static') { isStatic = true; j++; }
        const parts = [];
        while (j < end && tokens[j].v !== ';') { parts.push(tokens[j].v); j++; }
        let fqn = parts.join('');
        let wildcard = false;
        if (fqn.endsWith('.*')) { wildcard = true; fqn = fqn.slice(0, -2); }
        this.imports.push({ fqn, static: isStatic, wildcard });
        i = j + 1;
        continue;
      }
      if (isModifier(t) || t.v === '@' || (t.v === 'class' || t.v === 'interface' || t.v === 'enum' || t.v === 'record')) {
        const res = this.parseTypeDecl(i, end, null, pendingJavadoc);
        if (res && res.decl) {
          this.types.push(res.decl);
          i = res.next;
          pendingJavadoc = null;
          continue;
        }
      }
      i++;
    }
    return this;
  }

  parseTypeDecl(i, end, outer, javadoc) {
    const tokens = this.tokens;
    const startTok = i;
    let mods = [];
    let annotations = [];
    while (i < end) {
      if (tokens[i].t === 'javadoc' || tokens[i].t === 'comment') { i++; continue; }
      if (isModifier(tokens[i])) { mods.push(tokens[i].v); i++; continue; }
      if (tokens[i].v === '@' && tokens[i + 1] && tokens[i + 1].v !== 'interface') {
        const a = skipAnnotations(tokens, i, end);
        annotations = annotations.concat(a.annotations);
        i = a.i;
        continue;
      }
      break;
    }
    let kind = null;
    if (i < end && tokens[i].v === '@' && tokens[i + 1] && tokens[i + 1].v === 'interface') {
      kind = 'annotation'; i += 2;
    } else if (i < end && ['class', 'interface', 'enum', 'record'].includes(tokens[i].v)) {
      kind = tokens[i].v; i++;
    }
    if (!kind || i >= end || tokens[i].t !== 'id') return null;
    const name = tokens[i].v;
    const nameTok = tokens[i];
    i++;
    let typeParams = [];
    if (i < end && tokens[i].v === '<') {
      const tp = parseTypeParams(tokens, i, end, this.text);
      typeParams = tp.names;
      i = tp.next;
    }
    let extendsList = [];
    let implementsList = [];
    let permitsList = [];
    while (i < end && tokens[i].v !== '{') {
      if (tokens[i].v === 'extends') {
        i++;
        while (i < end && tokens[i].v !== '{' && tokens[i].v !== 'implements' && tokens[i].v !== 'permits') {
          const ty = parseType(tokens, i, end, this.text);
          if (!ty.name) break;
          extendsList.push(ty);
          i = ty.next;
          if (i < end && tokens[i].v === ',') i++; else break;
        }
      } else if (tokens[i].v === 'implements') {
        i++;
        while (i < end && tokens[i].v !== '{' && tokens[i].v !== 'permits') {
          const ty = parseType(tokens, i, end, this.text);
          if (!ty.name) break;
          implementsList.push(ty);
          i = ty.next;
          if (i < end && tokens[i].v === ',') i++; else break;
        }
      } else if (tokens[i].v === 'permits') {
        i++;
        while (i < end && tokens[i].v !== '{') {
          const ty = parseType(tokens, i, end, this.text);
          if (!ty.name) break;
          permitsList.push(ty);
          i = ty.next;
          if (i < end && tokens[i].v === ',') i++; else break;
        }
      } else i++;
    }
    if (i >= end || tokens[i].v !== '{') return null;
    const bodyStartTok = i;
    const bodyEndTok = skipBalanced(tokens, i, '{', '}', end);
    const decl = {
      kind,
      name,
      nameStart: nameTok.s,
      nameEnd: nameTok.e,
      start: tokens[startTok].s,
      end: tokens[bodyEndTok].e,
      bodyStart: tokens[bodyStartTok].s,
      bodyEnd: tokens[bodyEndTok].e,
      modifiers: mods,
      annotations,
      typeParams,
      extends: extendsList,
      implements: implementsList,
      permits: permitsList,
      javadoc: javadoc ? stripJavadoc(javadoc) : '',
      javadocRaw: javadoc || '',
      methods: [],
      fields: [],
      nested: [],
      enumConstants: [],
      outer,
      fqn: '',
      filePath: this.filePath
    };
    this.parseBody(decl, bodyStartTok + 1, bodyEndTok);
    return { decl, next: bodyEndTok + 1 };
  }

  parseBody(decl, i, bodyEnd) {
    const tokens = this.tokens;
    let pendingJavadoc = null;
    let enumPhase = decl.kind === 'enum';
    let memberStartTok = null;
    while (i < bodyEnd) {
      const t = tokens[i];
      if (t.t === 'javadoc') { pendingJavadoc = t.v; i++; continue; }
      if (t.t === 'comment' || t.v === ';') { i++; continue; }
      if (t.v === '}') break;
      memberStartTok = t;
      let mods = [];
      let annotations = [];
      let j = i;
      while (j < bodyEnd) {
        if (tokens[j].t === 'javadoc' || tokens[j].t === 'comment') { j++; continue; }
        if (isModifier(tokens[j])) { mods.push(tokens[j].v); j++; continue; }
        if (tokens[j].v === '@' && tokens[j + 1] && tokens[j + 1].v !== 'interface') {
          const a = skipAnnotations(tokens, j, bodyEnd);
          annotations = annotations.concat(a.annotations);
          j = a.i;
          continue;
        }
        break;
      }
      if (j >= bodyEnd) break;
      if (tokens[j].v === '{' || (tokens[j].v === 'static' && tokens[j + 1] && tokens[j + 1].v === '{')) {
        const open = tokens[j].v === '{' ? j : j + 1;
        const close = skipBalanced(tokens, open, '{', '}', bodyEnd);
        i = close + 1;
        pendingJavadoc = null;
        continue;
      }
      const isType = (tokens[j].v === '@' && tokens[j + 1] && tokens[j + 1].v === 'interface') ||
        ['class', 'interface', 'enum', 'record'].includes(tokens[j].v);
      if (isType) {
        const res = this.parseTypeDecl(j, bodyEnd, decl, pendingJavadoc);
        if (res && res.decl) {
          decl.nested.push(res.decl);
          i = res.next;
          pendingJavadoc = null;
          continue;
        }
        i = j + 1;
        continue;
      }
      if (enumPhase) {
        const semi = this.findEnumSemi(j, bodyEnd);
        const constants = this.parseEnumConstants(j, semi, decl);
        decl.enumConstants.push(...constants);
        if (semi < bodyEnd && tokens[semi].v === ';') {
          enumPhase = false;
          i = semi + 1;
          pendingJavadoc = null;
          continue;
        }
        i = semi;
        continue;
      }
      const member = this.parseMember(j, bodyEnd, decl, mods, annotations, pendingJavadoc, memberStartTok);
      if (member) {
        if (member.kind === 'method') decl.methods.push(member);
        else if (member.kind === 'field') decl.fields.push(...member.fields);
        i = member.next;
        pendingJavadoc = null;
      } else {
        i = this.recoverMember(j, bodyEnd);
      }
    }
  }

  findEnumSemi(i, end) {
    const tokens = this.tokens;
    let depth = 0;
    for (; i < end; i++) {
      const v = tokens[i].v;
      if (v === '(' || v === '[' || v === '{') depth++;
      else if (v === ')' || v === ']' || v === '}') depth--;
      else if (v === ';' && depth === 0) return i;
      else if (v === '}' && depth < 0) return i;
    }
    return end;
  }

  parseEnumConstants(i, end, decl) {
    const tokens = this.tokens;
    const out = [];
    let j = i;
    while (j < end) {
      while (j < end && (tokens[j].t === 'comment' || tokens[j].v === ',')) j++;
      if (j >= end || tokens[j].v === ';' || tokens[j].v === '}') break;
      if (tokens[j].t !== 'id') { j++; continue; }
      const nameTok = tokens[j];
      j++;
      let argsStart = null, argsEnd = null;
      if (j < end && tokens[j].v === '(') {
        const close = skipBalanced(tokens, j, '(', ')', end);
        argsStart = j; argsEnd = close;
        j = close + 1;
      }
      if (j < end && tokens[j].v === '{') j = skipBalanced(tokens, j, '{', '}', end) + 1;
      out.push({ name: nameTok.v, start: nameTok.s, end: nameTok.e, owner: decl, argsStart, argsEnd });
      while (j < end && tokens[j].t === 'comment') j++;
      if (j < end && tokens[j].v === ',') j++;
      else break;
    }
    return out;
  }

  parseMember(j, end, decl, mods, annotations, javadoc, startTok) {
    const tokens = this.tokens;
    const memberStart = startTok ? startTok.s : (tokens[j] ? tokens[j].s : 0);
    let k = j;
    let depthParen = 0, depthBracket = 0, depthBrace = 0;
    let firstParen = -1;
    let equalAt = -1;
    let semicolonAt = -1;
    let braceAt = -1;
    for (; k < end; k++) {
      const v = tokens[k].v;
      if (v === '(') {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0 && firstParen < 0) firstParen = k;
        depthParen++;
      } else if (v === ')') depthParen--;
      else if (v === '[') depthBracket++;
      else if (v === ']') depthBracket--;
      else if (v === '{') {
        if (depthParen === 0 && depthBracket === 0 && depthBrace === 0) { braceAt = k; break; }
        depthBrace++;
      } else if (v === '}') {
        if (depthBrace === 0) break;
        depthBrace--;
      } else if (v === '=' && depthParen === 0 && depthBracket === 0 && depthBrace === 0 && equalAt < 0) {
        equalAt = k;
      } else if (v === ';' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
        semicolonAt = k; break;
      }
    }
    if (firstParen >= 0 && (equalAt < 0 || equalAt > firstParen)) {
      return this.parseMethod(j, end, decl, mods, annotations, javadoc, memberStart, firstParen, braceAt, semicolonAt);
    }
    return this.parseFields(j, end, decl, mods, annotations, javadoc, memberStart, semicolonAt, braceAt);
  }

  parseMethod(j, end, decl, mods, annotations, javadoc, memberStart, nameParen, braceAt, semicolonAt) {
    const tokens = this.tokens;
    let nameTokIdx = nameParen - 1;
    if (nameTokIdx < j || (tokens[nameTokIdx].t !== 'id' && tokens[nameTokIdx].v !== '>')) return null;
    if (tokens[nameTokIdx].v === '>') {
      let depth = 0;
      for (let q = nameTokIdx; q >= j; q--) {
        if (tokens[q].v === '>') depth++;
        else if (tokens[q].v === '<') { depth--; if (depth === 0) { nameTokIdx = q - 1; break; } }
      }
    }
    if (nameTokIdx < j || tokens[nameTokIdx].t !== 'id') return null;
    const name = tokens[nameTokIdx].v;
    if (KEYWORDS.has(name) && !['this', 'super'].includes(name)) return null;
    const closeParen = skipBalanced(tokens, nameParen, '(', ')', end);
    if (closeParen >= end) return null;
    let typeStart = j;
    let typeParams = [];
    if (tokens[typeStart].v === '<') {
      const tp = parseTypeParams(tokens, typeStart, end, this.text);
      typeParams = tp.names;
      typeStart = tp.next;
    }
    let returnType = null;
    if (name !== decl.name && nameTokIdx > typeStart) {
      returnType = parseType(tokens, typeStart, nameTokIdx, this.text);
      if (!returnType.name) return null;
    }
    const params = this.parseParams(nameParen + 1, closeParen, decl);
    let throwsList = [];
    let k = closeParen + 1;
    while (k < end && (tokens[k].t === 'comment' || tokens[k].v === 'throws')) {
      if (tokens[k].v === 'throws') {
        k++;
        while (k < end && tokens[k].v !== '{' && tokens[k].v !== ';') {
          const ty = parseType(tokens, k, end, this.text);
          if (!ty.name) break;
          throwsList.push(ty);
          k = ty.next;
          if (k < end && tokens[k].v === ',') k++; else break;
        }
      } else k++;
    }
    let bodyStartTok = -1, bodyEndTok = -1;
    if (k < end && tokens[k].v === '{') {
      bodyStartTok = k;
      bodyEndTok = skipBalanced(tokens, k, '{', '}', end);
      k = bodyEndTok + 1;
    } else if (k < end && tokens[k].v === ';') {
      k++;
    } else {
      k = closeParen + 1;
      if (braceAt >= 0) { bodyStartTok = braceAt; bodyEndTok = skipBalanced(tokens, braceAt, '{', '}', end); k = bodyEndTok + 1; }
    }
    return {
      kind: 'method',
      name,
      constructor: name === decl.name,
      returnType,
      typeParams,
      params,
      throws: throwsList,
      modifiers: mods,
      annotations,
      javadoc: javadoc ? stripJavadoc(javadoc) : '',
      javadocRaw: javadoc || '',
      start: memberStart,
      end: k > 0 ? tokens[k - 1].e : memberStart,
      nameStart: tokens[nameTokIdx].s,
      nameEnd: tokens[nameTokIdx].e,
      bodyStart: bodyStartTok >= 0 ? tokens[bodyStartTok].s : null,
      bodyEnd: bodyEndTok >= 0 ? tokens[bodyEndTok].e : null,
      bodyStartTok,
      bodyEndTok,
      owner: decl,
      next: k,
      paramText: clamp(textBetween(this.text, tokens[nameParen].s, tokens[closeParen].e), 300)
    };
  }

  parseParams(start, end, decl) {
    const tokens = this.tokens;
    const parts = [];
    let depth = 0;
    let segStart = start;
    for (let i = start; i < end; i++) {
      const v = tokens[i].v;
      if (v === '(' || v === '[' || v === '{' || v === '<') depth++;
      else if (v === ')' || v === ']' || v === '}' || v === '>') depth--;
      else if (v === ',' && depth === 0) {
        parts.push([segStart, i]);
        segStart = i + 1;
      }
    }
    if (segStart < end) parts.push([segStart, end]);
    const out = [];
    for (const [a, b] of parts) {
      let i = a;
      while (i < b && (isModifier(tokens[i]) || tokens[i].t === 'comment' || tokens[i].t === 'javadoc')) i++;
      const ann = skipAnnotations(tokens, i, b);
      i = ann.i;
      while (i < b && isModifier(tokens[i])) i++;
      if (i >= b) continue;
      let nameIdx = -1;
      for (let q = b - 1; q >= i; q--) {
        if (tokens[q].t === 'id') { nameIdx = q; break; }
      }
      if (nameIdx < 0) continue;
      const ty = parseType(tokens, i, nameIdx, this.text);
      if (!ty.name) continue;
      let varargs = false;
      let typeEnd = nameIdx;
      for (let q = i; q < nameIdx; q++) if (tokens[q].v === '...') varargs = true;
      out.push({
        name: tokens[nameIdx].v,
        type: ty,
        varargs,
        annotations: ann.annotations,
        start: tokens[i].s,
        end: tokens[nameIdx].e
      });
    }
    return out;
  }

  parseFields(j, end, decl, mods, annotations, javadoc, memberStart, semicolonAt, braceAt) {
    const tokens = this.tokens;
    let i = j;
    let typeRef = null;
    if (tokens[i] && tokens[i].v === '<') i = skipTypeParams(tokens, i, end);
    typeRef = parseType(tokens, i, end, this.text);
    if (!typeRef.name || typeRef.next >= end) return null;
    i = typeRef.next;
    const fields = [];
    while (i < end) {
      while (i < end && (tokens[i].t === 'comment' || tokens[i].v === ',')) i++;
      if (i >= end) break;
      if (tokens[i].v === ';') { i++; break; }
      if (tokens[i].v === '}') break;
      if (tokens[i].t !== 'id') { i++; continue; }
      const nameTok = tokens[i];
      i++;
      let initStart = null, initEnd = null;
      if (i < end && tokens[i].v === '=') {
        i++;
        initStart = i;
        let depth = 0;
        for (; i < end; i++) {
          const v = tokens[i].v;
          if (v === '(' || v === '[' || v === '{' || v === '<') depth++;
          else if (v === ')' || v === ']' || v === '}' || v === '>') {
            if (depth === 0) break;
            depth--;
          } else if (v === ',' && depth === 0) break;
          else if (v === ';' && depth === 0) break;
        }
        initEnd = i;
      }
      fields.push({
        kind: 'field',
        name: nameTok.v,
        type: typeRef,
        modifiers: mods,
        annotations,
        javadoc: javadoc ? stripJavadoc(javadoc) : '',
        javadocRaw: javadoc || '',
        start: memberStart,
        end: nameTok.e,
        nameStart: nameTok.s,
        nameEnd: nameTok.e,
        initStart: initStart !== null ? tokens[initStart] ? tokens[initStart].s : null : null,
        initEnd: initEnd !== null && initEnd > initStart ? tokens[initEnd - 1].e : null,
        initStartTok: initStart,
        initEndTok: initEnd,
        owner: decl
      });
      if (i < end && tokens[i].v === ',') { i++; continue; }
      break;
    }
    if (!fields.length) return null;
    return { kind: 'field', fields, next: i };
  }

  recoverMember(i, bodyEnd) {
    const tokens = this.tokens;
    let depth = 0;
    for (; i < bodyEnd; i++) {
      const v = tokens[i].v;
      if (v === '{') { depth++; }
      else if (v === '}') {
        if (depth === 0) return i;
        depth--;
      } else if (v === ';' && depth === 0) return i + 1;
    }
    return bodyEnd;
  }
}

function clamp(s, n) { return s.length > n ? s.slice(0, n) + '…' : s; }
function textBetween(text, s, e) { return text.slice(s, e); }

function assignFqns(decl, prefix) {
  decl.fqn = prefix ? `${prefix}.${decl.name}` : decl.name;
  for (const nested of decl.nested) assignFqns(nested, decl.fqn);
}

function parseJavaFile(text, filePath) {
  const parser = new JavaFileParser(text, filePath);
  parser.parse();
  for (const t of parser.types) assignFqns(t, parser.packageName);
  return {
    filePath,
    text,
    packageName: parser.packageName,
    imports: parser.imports,
    types: parser.types,
    tokens: parser.tokens
  };
}

function allTypes(file) {
  const out = [];
  const visit = t => { out.push(t); for (const n of t.nested) visit(n); };
  for (const t of file.types) visit(t);
  return out;
}

module.exports = {
  tokenize, parseJavaFile, allTypes, parseType, stripJavadoc, JavaFileParser,
  MODIFIERS, KEYWORDS, PRIMITIVES, skipBalanced, skipAnnotations, isModifier, slice
};
