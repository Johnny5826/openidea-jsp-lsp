'use strict';

const fs = require('fs');
const path = require('path');
const { parseJs } = require('./js');

const SKIP_DIRS = new Set(['.git', '.idea', '.openidea', 'target', 'build', 'out', 'dist', 'node_modules', 'bin', '.gradle']);

function isVendor(rel) {
  const p = '/' + String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  if (/\.min\.js$/i.test(p)) return true;
  return /\/(layui|layuiadmin|plugins|node_modules|jquery|ossFile|crypto1|plupload|font-awesome|echarts|ueditor|ckeditor|bootstrap)\//i.test(p);
}

function walkJs(root, out) {
  out = out || [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
      walkJs(p, out);
    } else if (e.isFile() && /\.js$/i.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

class JsIndex {
  constructor(options) {
    options = options || {};
    this.logger = options.logger;
    this.files = new Map();
    this.roots = options.roots || [];
    this.scanned = false;
    this.scanning = false;
  }

  addFile(filePath, text) {
    const norm = path.resolve(filePath);
    let st = null;
    try { st = fs.statSync(norm); } catch (_) {}
    const symbols = isVendor(norm) ? [] : parseJs(text, 0, text.length, { filePath: norm });
    this.files.set(norm, { mtime: st ? st.mtimeMs : 0, size: st ? st.size : text.length, symbols });
    return symbols;
  }

  getFile(filePath) {
    const norm = path.resolve(filePath);
    let st;
    try { st = fs.statSync(norm); } catch (_) { return []; }
    const cached = this.files.get(norm);
    if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) return cached.symbols;
    let text;
    try { text = fs.readFileSync(norm, 'utf8'); } catch (_) { return []; }
    return this.addFile(norm, text);
  }

  symbolsFromFiles(paths) {
    const out = [];
    const seen = new Set();
    for (const p of paths || []) {
      for (const s of this.getFile(p)) {
        const key = s.name + '|' + s.filePath + '|' + s.nameStart;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
      }
    }
    return out;
  }

  scanRoots(roots) {
    if (this.scanned || this.scanning) return;
    this.scanning = true;
    const t0 = Date.now();
    try {
      let count = 0;
      for (const root of roots || this.roots) {
        for (const f of walkJs(root)) {
          if (isVendor(f)) continue;
          try { this.getFile(f); count++; } catch (_) {}
        }
      }
      this.scanned = true;
      if (this.logger) this.logger.info(`js files indexed: ${count} in ${Date.now() - t0}ms`);
    } finally {
      this.scanning = false;
    }
  }

  startScan(roots) {
    if (this.scanned || this.scanning) return;
    setTimeout(() => { try { this.scanRoots(roots); } catch (e) { if (this.logger) this.logger.warn('js scan failed', e.message); } }, 200);
  }

  find(name, preferredPaths, limit) {
    const out = [];
    const seen = new Set();
    const add = s => {
      const key = s.name + '|' + s.filePath + '|' + s.nameStart;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(s);
    };
    for (const s of this.symbolsFromFiles(preferredPaths)) if (s.name === name) add(s);
    if (!this.scanned && !this.scanning) this.scanRoots(this.roots);
    for (const entry of this.files.values()) {
      for (const s of entry.symbols) if (s.name === name) add(s);
      if (limit && out.length >= limit) break;
    }
    return out;
  }

  allSymbols(limit) {
    if (!this.scanned && !this.scanning) this.scanRoots(this.roots);
    const out = [];
    const seen = new Set();
    for (const entry of this.files.values()) {
      for (const s of entry.symbols) {
        if (s.kind !== 'function' && s.kind !== 'class') continue;
        const key = s.name + '|' + s.filePath + '|' + s.nameStart;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(s);
        if (limit && out.length >= limit) return out;
      }
    }
    return out;
  }

  invalidate(filePath) {
    this.files.delete(path.resolve(filePath));
  }
}

module.exports = { JsIndex, isVendor, walkJs };
