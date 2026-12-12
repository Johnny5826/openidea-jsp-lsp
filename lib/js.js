'use strict';

const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

function blankRange(out, s, e) {
  for (let i = s; i < e && i < out.length; i++) {
    if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' ';
  }
}

function maskJspConstructs(text) {
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('<%--', i)) {
      const close = text.indexOf('--%>', i + 4);
      const end = close < 0 ? text.length : close + 4;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if (text.startsWith('<%', i)) {
      const close = text.indexOf('%>', i + 2);
      const end = close < 0 ? text.length : close + 2;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if ((text[i] === '$' || text[i] === '#') && text[i + 1] === '{') {
      let depth = 1, j = i + 2, quote = null;
      while (j < text.length && depth > 0) {
        const ch = text[j];
        if (quote) {
          if (ch === '\\') j++;
          else if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') depth++;
        else if (ch === '}') depth--;
        j++;
      }
      blankRange(out, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

function isRegexStart(chars, i) {
  let j = i - 1;
  while (j >= 0 && /\s/.test(chars[j])) j--;
  if (j < 0) return true;
  const ch = chars[j];
  if ('=([{,:;!&|?+-*%^~<>'.includes(ch)) return true;
  let k = j;
  while (k >= 0 && ID_PART.test(chars[k])) k--;
  const word = chars.slice(k + 1, j + 1).join('');
  return ['return', 'case', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'else', 'do', 'yield', 'await'].includes(word);
}

function maskJs(text) {
  const out = text.split('');
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '/' && text[i + 1] === '/') {
      let end = text.indexOf('\n', i + 2);
      if (end < 0) end = text.length;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      let end = text.indexOf('*/', i + 2);
      end = end < 0 ? text.length : end + 2;
      blankRange(out, i, end);
      i = end;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === '\\') { j += 2; continue; }
        if (text[j] === q) { j++; break; }
        j++;
      }
      blankRange(out, i, j);
      i = j;
      continue;
    }
    if (ch === '/' && text[i + 1] !== '/' && text[i + 1] !== '*' && isRegexStart(out, i)) {
      let j = i + 1, inClass = false;
      while (j < text.length) {
        const c = text[j];
        if (c === '\\') { j += 2; continue; }
        if (c === '[') inClass = true;
        else if (c === ']') inClass = false;
        else if (c === '/' && !inClass) { j++; break; }
        else if (c === '\n') break;
        j++;
      }
      while (j < text.length && /[a-z]/i.test(text[j])) j++;
      blankRange(out, i, j);
      i = j;
      continue;
    }
    i++;
  }
  return out.join('');
}

function findMatchingBrace(masked, open) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth++;
    else if (masked[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findNextBrace(masked, from, limit) {
  const end = Math.min(masked.length, from + (limit || 240));
  for (let i = from; i < end; i++) if (masked[i] === '{') return i;
  return -1;
}

function parseParams(raw) {
  const parts = [];
  let depth = 0, cur = '';
  for (const ch of raw) {
    if (ch === '(' || ch === '{' || ch === '[') depth++;
    else if (ch === ')' || ch === '}' || ch === ']') depth--;
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const names = [];
  for (let p of parts) {
    p = p.trim().replace(/\/\*[\s\S]*?\*\//g, '').trim();
    if (!p) continue;
    p = p.replace(/=.*$/, '').trim();
    if (p.startsWith('...')) p = p.slice(3).trim();
    const m = /([A-Za-z_$][\w$]*)\s*$/.exec(p);
    if (m) names.push(m[1]);
  }
  return names;
}

function jsdocBefore(text, start) {
  let i = start - 1;
  while (i >= 0 && /\s/.test(text[i])) i--;
  if (i < 1 || text[i] !== '/' || text[i - 1] !== '*') return '';
  const end = i + 1;
  let j = i - 2;
  while (j >= 1) {
    if (text[j] === '/' && text[j - 1] === '*') {
      const doc = text.slice(j - 1, end);
      if (doc.startsWith('/**') && !doc.startsWith('/**/')) {
        return doc.replace(/^\/\*\*/, '').replace(/\*\/$/, '')
          .split(/\r?\n/).map(l => l.replace(/^\s*\*\s?/, '')).join('\n').trim();
      }
      return '';
    }
    j--;
  }
  return '';
}

function parseJs(text, from, to, opts) {
  opts = opts || {};
  if (from === undefined) from = 0;
  if (to === undefined) to = text.length;
  const raw = text.slice(from, to);
  const masked = maskJs(opts.jsp ? maskJspConstructs(raw) : raw);
  const base = from;
  const symbols = [];
  const seen = new Set();

  const add = sym => {
    if (!sym.name) return;
    const key = sym.name + '|' + sym.start + '|' + sym.kind;
    if (seen.has(key)) return;
    seen.add(key);
    symbols.push(sym);
  };

  const functionFromMatch = (m, name, paramsRaw, kindLabel) => {
    const nameOffset = m.index + m[0].indexOf(name);
    let bodyOpen = findNextBrace(masked, m.index + m[0].length, 300);
    let bodyEnd = -1;
    if (bodyOpen >= 0) bodyEnd = findMatchingBrace(masked, bodyOpen);
    const start = base + m.index;
    const nameStart = base + nameOffset;
    const nameEnd = nameStart + name.length;
    add({
      name,
      kind: 'function',
      params: parseParams(paramsRaw),
      paramsRaw,
      signature: `${kindLabel || 'function'} ${name}(${paramsRaw.trim()})`.trim(),
      start,
      end: bodyEnd >= 0 ? base + bodyEnd + 1 : base + m.index + m[0].length,
      nameStart,
      nameEnd,
      bodyStart: bodyOpen >= 0 ? base + bodyOpen : null,
      bodyEnd: bodyEnd >= 0 ? base + bodyEnd : null,
      jsdoc: jsdocBefore(text, start),
      filePath: opts.filePath || null,
      inline: !!opts.inline
    });
  };

  const reFunction = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
  for (const m of masked.matchAll(reFunction)) {
    const before = masked.slice(Math.max(0, m.index - 12), m.index);
    if (/\.\s*$/.test(before)) continue;
    functionFromMatch(m, m[1], m[2], 'function');
  }

  const reVarFunction = /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\b[^(]*\(([^)]*)\)/g;
  for (const m of masked.matchAll(reVarFunction)) {
    functionFromMatch(m, m[1], m[2], 'function');
  }

  const reArrowParen = /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/g;
  for (const m of masked.matchAll(reArrowParen)) {
    functionFromMatch(m, m[1], m[2], 'const');
  }

  const reArrowSingle = /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?([A-Za-z_$][\w$]*)\s*=>/g;
  for (const m of masked.matchAll(reArrowSingle)) {
    functionFromMatch(m, m[1], m[2], 'const');
  }

  const reAssign = /(?:^|[;{}\n])\s*([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?function\b[^(]*\(([^)]*)\)/g;
  for (const m of masked.matchAll(reAssign)) {
    const name = m[1];
    if (['if', 'for', 'while', 'switch', 'catch', 'return', 'typeof'].includes(name)) continue;
    functionFromMatch(m, name, m[2], 'function');
  }

  const reClass = /\bclass\s+([A-Za-z_$][\w$]*)/g;
  for (const m of masked.matchAll(reClass)) {
    const name = m[1];
    const nameStart = base + m.index + m[0].indexOf(name);
    add({
      name,
      kind: 'class',
      params: [],
      paramsRaw: '',
      signature: `class ${name}`,
      start: base + m.index,
      end: base + m.index + m[0].length,
      nameStart,
      nameEnd: nameStart + name.length,
      jsdoc: jsdocBefore(text, base + m.index),
      filePath: opts.filePath || null,
      inline: !!opts.inline
    });
  }

  const reVar = /\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)/g;
  for (const m of masked.matchAll(reVar)) {
    const name = m[1];
    const nameStart = base + m.index + m[0].indexOf(name);
    if (symbols.some(s => s.name === name && s.nameStart === nameStart)) continue;
    add({
      name,
      kind: 'variable',
      params: [],
      paramsRaw: '',
      signature: `${m[0].split(/\s+/)[0]} ${name}`,
      start: base + m.index,
      end: nameStart + name.length,
      nameStart,
      nameEnd: nameStart + name.length,
      jsdoc: '',
      filePath: opts.filePath || null,
      inline: !!opts.inline
    });
  }

  symbols.sort((a, b) => a.start - b.start);
  return symbols;
}

function tokenAtJs(text, masked, offset, rangeStart, rangeEnd) {
  if (offset < rangeStart || offset > rangeEnd) return null;
  let s = offset, e = offset;
  while (s > rangeStart && ID_PART.test(text[s - 1])) s--;
  while (e < rangeEnd && ID_PART.test(text[e])) e++;
  if (s === e) return null;
  if (!ID_START.test(text[s])) return null;
  if (masked && /\s/.test(masked[s - rangeStart]) && !/\s/.test(text[s])) return null;
  return { s, e, name: text.slice(s, e) };
}

module.exports = {
  parseJs, maskJs, maskJspConstructs, tokenAtJs, parseParams, jsdocBefore
};
