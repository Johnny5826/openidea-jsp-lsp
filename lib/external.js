'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ZipFile } = require('./zip');

function walkFiles(root, predicate, out, depth) {
  if (!root || depth > 12) return out || [];
  out = out || [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch (_) { return out; }
  for (const e of entries) {
    const p = path.join(root, e.name);
    if (e.isDirectory()) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === 'target') continue;
      walkFiles(p, predicate, out, depth + 1);
    } else if (predicate(p, e.name)) {
      out.push(p);
    }
  }
  return out;
}

function entryToFqn(name) {
  let n = name.replace(/\\/g, '/');
  if (!n.endsWith('.java')) return null;
  if (n.endsWith('module-info.java') || n.endsWith('package-info.java')) return null;
  if (n.startsWith('META-INF/')) return null;
  const parts = n.split('/');
  if (parts.length > 1 && parts[0].includes('.') && parts[1] && /^[a-z_][a-z0-9_]*$/.test(parts[1])) {
    parts.shift();
  }
  const last = parts[parts.length - 1];
  if (!last) return null;
  parts[parts.length - 1] = last.slice(0, -5);
  return parts.join('.');
}

function fqnToEntryCandidates(fqn) {
  const parts = fqn.split('.');
  const out = [];
  for (let cut = parts.length; cut >= 1; cut--) {
    const p = parts.slice(0, cut).join('/') + '.java';
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

class ExternalSources {
  constructor(options) {
    options = options || {};
    this.logger = options.logger;
    this.mavenRepo = options.mavenRepo || detectMavenRepo();
    this.jdkSrc = options.jdkSrc || detectJdkSrc();
    this.cacheDir = options.cacheDir || path.join(os.tmpdir(), 'openidea-jsp-lsp-cache');
    this.sourceIndex = new Map();
    this.jdkIndex = new Map();
    this.archiveMeta = new Map();
    this.scanned = false;
    this.scanning = false;
    this.scanStart = 0;
  }

  warmUp() {
    if (this.scanned || this.scanning) return;
    setTimeout(() => { try { this.ensureIndex(); } catch (e) { if (this.logger) this.logger.warn('external source scan failed', e.message); } }, 50);
  }

  ensureIndex() {
    if (this.scanned || this.scanning) return;
    this.scanning = true;
    this.scanStart = Date.now();
    try {
      if (this.jdkSrc && fs.existsSync(this.jdkSrc)) this._indexArchive(this.jdkSrc, this.jdkIndex, true);
      if (this.mavenRepo && fs.existsSync(this.mavenRepo)) {
        const jars = walkFiles(this.mavenRepo, (p, n) => n.endsWith('-sources.jar'), [], 0);
        jars.sort((a, b) => statMtime(b) - statMtime(a));
        for (const jar of jars) {
          try { this._indexArchive(jar, this.sourceIndex, false); }
          catch (e) { if (this.logger) this.logger.debug('skip source jar', jar, e.message); }
        }
      }
      this.scanned = true;
      if (this.logger) {
        this.logger.info(`external sources indexed: maven=${this.sourceIndex.size} jdk=${this.jdkIndex.size} in ${Date.now() - this.scanStart}ms`);
      }
    } finally {
      this.scanning = false;
    }
  }

  _indexArchive(archivePath, target, isJdk) {
    if (this.archiveMeta.has(archivePath) && this.archiveMeta.get(archivePath).done) return;
    const zip = ZipFile.open(archivePath);
    const names = zip.list();
    for (const name of names) {
      const fqn = entryToFqn(name);
      if (!fqn) continue;
      if (!target.has(fqn)) target.set(fqn, { archivePath, entry: name });
    }
    this.archiveMeta.set(archivePath, { done: true, entries: names.length });
  }

  find(fqn) {
    this.ensureIndex();
    if (this.jdkIndex.has(fqn)) return this.jdkIndex.get(fqn);
    if (this.sourceIndex.has(fqn)) return this.sourceIndex.get(fqn);
    const cands = fqnToEntryCandidates(fqn);
    for (const c of cands) {
      const direct = c.replace(/\//g, '.').replace(/\.java$/, '');
      if (this.jdkIndex.has(direct)) return this.jdkIndex.get(direct);
      if (this.sourceIndex.has(direct)) return this.sourceIndex.get(direct);
    }
    return null;
  }

  resolve(fqn) {
    const found = this.find(fqn);
    if (!found) return null;
    const extracted = this._extract(found.archivePath, found.entry);
    if (!extracted) return null;
    return { path: extracted, text: fs.readFileSync(extracted, 'utf8') };
  }

  _extract(archivePath, entry) {
    let st;
    try { st = fs.statSync(archivePath); } catch (_) { return null; }
    const safeEntry = entry.replace(/\\/g, '/').replace(/\.\.+/g, '_');
    const base = path.basename(archivePath).replace(/[^A-Za-z0-9._-]/g, '_');
    const dir = path.join(this.cacheDir, 'sources', `${base}-${st.size}-${Math.floor(st.mtimeMs || 0)}`);
    const target = path.join(dir, safeEntry);
    if (fs.existsSync(target)) return target;
    try {
      const zip = ZipFile.open(archivePath);
      const buf = zip.read(entry);
      if (!buf) return null;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, buf);
      return target;
    } catch (e) {
      if (this.logger) this.logger.debug('extract failed', archivePath, entry, e.message);
      return null;
    }
  }
}

function statMtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch (_) { return 0; }
}

function detectMavenRepo() {
  // Follows the same rules as the classpath index: explicit env → OpenIDEA
  // project/global Maven settings → ~/.m2/settings.xml → ~/.m2/repository.
  try {
    const { resolveMavenRepo } = require('./maven');
    const r = resolveMavenRepo({ roots: [] });
    if (r && r.repo && fs.existsSync(r.repo)) return r.repo;
  } catch (_) {}
  const candidates = [
    process.env.MAVEN_REPO,
    process.env.M2_REPO,
    path.join(os.homedir(), '.m2', 'repository')
  ];
  for (const c of candidates) if (c && fs.existsSync(c)) return c;
  return null;
}

function detectJdkSrc() {
  const candidates = [];
  if (process.env.JDK_SRC) candidates.push(process.env.JDK_SRC);
  if (process.env.JAVA_HOME) {
    candidates.push(path.join(process.env.JAVA_HOME, 'src.zip'));
    candidates.push(path.join(process.env.JAVA_HOME, 'lib', 'src.zip'));
  }
  candidates.push('C:/Program Files/Java/jdk/src.zip', '/usr/lib/jvm/default-java/src.zip');
  for (const base of ['/usr/lib/jvm', 'C:/Program Files/Java']) {
    try {
      for (const d of fs.readdirSync(base).sort()) {
        candidates.push(path.join(base, d, 'lib', 'src.zip'));
        candidates.push(path.join(base, d, 'src.zip'));
      }
    } catch (_) {}
  }
  for (const c of candidates) {
    try { if (c && fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch (_) {}
  }
  return null;
}

module.exports = { ExternalSources, detectMavenRepo, detectJdkSrc, walkFiles };
