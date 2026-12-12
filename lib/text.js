'use strict';

const path = require('path');
const { pathToFileURL, fileURLToPath } = require('url');

class LineMap {
  constructor(text) {
    this.text = text || '';
    this.starts = [0];
    for (let i = 0; i < this.text.length; i++) {
      if (this.text.charCodeAt(i) === 10) this.starts.push(i + 1);
    }
  }

  positionAt(offset) {
    const text = this.text;
    if (!Number.isFinite(offset)) offset = 0;
    offset = Math.max(0, Math.min(text.length, Math.floor(offset)));
    let lo = 0, hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return { line: lo, character: offset - this.starts[lo] };
  }

  offsetAt(pos) {
    if (!pos) return 0;
    const line = Math.max(0, Math.min(this.starts.length - 1, pos.line || 0));
    const start = this.starts[line];
    const next = line + 1 < this.starts.length ? this.starts[line + 1] : this.text.length;
    const ch = Math.max(0, pos.character || 0);
    return Math.min(next, start + ch);
  }

  lineText(line) {
    if (line < 0 || line >= this.starts.length) return '';
    const start = this.starts[line];
    const end = line + 1 < this.starts.length ? this.starts[line + 1] : this.text.length;
    return this.text.slice(start, end).replace(/\r?\n$/, '');
  }
}

function uriToPath(uri) {
  if (!uri) return null;
  if (uri.startsWith('file:')) {
    try { return fileURLToPath(uri); } catch (_) { return null; }
  }
  return null;
}

function pathToUri(p) {
  return pathToFileURL(p).href;
}

function normalizePath(p) {
  return path.resolve(p).replace(/\\/g, '/');
}

function isSubPath(child, parent) {
  const c = normalizePath(child).toLowerCase();
  const p = normalizePath(parent).replace(/\/$/, '').toLowerCase();
  return c === p || c.startsWith(p + '/');
}

function escapeMarkdown(s) {
  return String(s || '').replace(/[\\`*_{}\[\]()#+\-.!|]/g, '\\$&');
}

function truncate(s, n) {
  s = String(s || '');
  return s.length > n ? s.slice(0, n) + '…' : s;
}

function lineOfOffset(text, offset) {
  let line = 0;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

module.exports = {
  LineMap, uriToPath, pathToUri, normalizePath, isSubPath,
  escapeMarkdown, truncate, lineOfOffset
};
