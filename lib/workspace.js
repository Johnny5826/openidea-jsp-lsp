'use strict';

const fs = require('fs');
const path = require('path');
const { LineMap, pathToUri, uriToPath, normalizePath } = require('./text');
const { JavaIndex } = require('./java-index');
const { ExternalSources } = require('./external');
const { ProjectIndex } = require('./project-index');
const { ClasspathIndex } = require('./classpath');
const { resolveMavenRepo } = require('./maven');
const { JsIndex } = require('./js-index');
const { CssIndex } = require('./css');
const { analyzeJsp, JspFileCache, findWebappRoot } = require('./jsp-analyze');
const { parseJsp } = require('./jsp');

class Workspace {
  constructor(options) {
    options = options || {};
    this.logger = options.logger;
    this.roots = options.roots && options.roots.length ? options.roots : [process.cwd()];
    const maven = resolveMavenRepo({ roots: this.roots, explicit: options.mavenRepo });
    this.mavenRepo = maven.repo;
    this.mavenRepoSource = maven.source;
    this.external = new ExternalSources({
      logger: this.logger,
      mavenRepo: this.mavenRepo,
      jdkSrc: options.jdkSrc,
      cacheDir: options.cacheDir
    });
    this.classpath = new ClasspathIndex({
      logger: this.logger,
      roots: this.roots,
      classpath: options.classpath,
      jdkHome: options.jdkHome,
      jdkSrc: options.jdkSrc,
      mavenRepo: this.mavenRepo,
      mavenRepoSource: this.mavenRepoSource,
      scanWorkspace: options.scanWorkspace,
      cacheDir: options.cacheDir
    });
    this.index = new JavaIndex({ logger: this.logger, external: this.external, classpath: this.classpath });
    this.project = new ProjectIndex({
      roots: this.roots,
      index: this.index,
      external: this.external,
      logger: this.logger
    });
    this.jsIndex = new JsIndex({ logger: this.logger, roots: this.roots });
    this.cssIndex = new CssIndex({ logger: this.logger, roots: this.roots });
    this.docs = new Map();
    this.analysisCache = new Map();
    this.fileTextCache = new Map();
    this.jspCache = new JspFileCache(p => this.readFile(p));
    this.ready = false;
    this.readyPromise = null;
    this.watchers = [];
    this.reindexTimers = new Map();
  }

  start() {
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = new Promise(resolve => {
      setTimeout(() => {
        try {
          this.project.scan();
          this.classpath.warmUp();
          this.ready = true;
          this.jsIndex.startScan(this.roots);
          this.startWatching();
          this.logger.info(`workspace ready: ${this.roots.join(', ')}`);
        } catch (e) {
          this.logger.error('workspace scan failed', e);
        }
        resolve();
      }, 10);
    });
    return this.readyPromise;
  }

  async whenReady() {
    if (this.ready) return;
    if (!this.readyPromise) this.start();
    await this.readyPromise;
  }

  startWatching() {
    if (process.env.JSPLSP_NO_WATCH) return;
    for (const root of this.roots) {
      try {
        const watcher = fs.watch(root, { recursive: true }, (event, filename) => {
          if (!filename) return;
          const rel = String(filename).replace(/\\/g, '/');
          if (/\/(target|build|out|node_modules|\.git|\.idea|\.openidea|dist|bin)\//.test('/' + rel + '/')) return;
          const abs = path.join(root, rel);
          if (/\.java$/i.test(rel)) this.scheduleReindex(abs);
          else if (/\.js$/i.test(rel)) {
            this.jsIndex.invalidate(abs);
            this.invalidateAnalyses();
          } else if (/\.(tag|tagx|jsp|jspf)$/i.test(rel)) {
            this.jspCache.docs.delete(path.resolve(abs));
            this.invalidateAnalyses();
          } else if (/\.(css|scss|less|sass)$/i.test(rel)) {
            this.cssIndex.invalidate(abs);
          }
        });
        watcher.on('error', e => this.logger.debug('watch error', root, e.message));
        this.watchers.push(watcher);
      } catch (e) {
        this.logger.debug('watch failed', root, e.message);
      }
    }
  }

  scheduleReindex(filePath) {
    const norm = path.resolve(filePath);
    const old = this.reindexTimers.get(norm);
    if (old) clearTimeout(old);
    const timer = setTimeout(() => {
      this.reindexTimers.delete(norm);
      try {
        if (fs.existsSync(norm)) {
          this.index.removeFile(norm);
          this.index.addFile(norm, this.readFile(norm));
        } else {
          this.index.removeFile(norm);
        }
        this.project.markDirty();
        this.invalidateAnalyses();
      } catch (e) {
        this.logger.debug('reindex failed', norm, e.message);
      }
    }, 350);
    this.reindexTimers.set(norm, timer);
  }

  updateJavaFile(filePath, type) {
    const norm = path.resolve(filePath);
    try {
      if (type === 3) this.index.removeFile(norm);
      else this.index.addFile(norm, this.readFile(norm));
      this.project.markDirty();
      this.invalidateAnalyses();
    } catch (e) {
      this.logger.debug('updateJavaFile failed', norm, e.message);
    }
  }

  invalidateAnalyses() {
    this.analysisCache.clear();
    for (const entry of this.docs.values()) entry.analysis = null;
  }

  invalidateCss(filePath) {
    this.cssIndex.invalidate(filePath);
  }

  openDocText(filePath) {
    const norm = path.resolve(filePath);
    const low = norm.toLowerCase();
    for (const entry of this.docs.values()) {
      if (!entry.filePath) continue;
      const p = path.resolve(entry.filePath);
      if (p === norm || p.toLowerCase() === low) return entry.text;
    }
    return null;
  }

  readFile(filePath) {
    const norm = path.resolve(filePath);
    const open = this.openDocText(norm);
    if (open !== null) return open;
    let st;
    try { st = fs.statSync(norm); } catch (_) { return ''; }
    const cached = this.fileTextCache.get(norm);
    if (cached && cached.mtime === st.mtimeMs && cached.size === st.size) return cached.text;
    let text = '';
    try { text = fs.readFileSync(norm, 'utf8'); } catch (_) { text = ''; }
    this.fileTextCache.set(norm, { mtime: st.mtimeMs, size: st.size, text });
    return text;
  }

  fileLines(filePath) {
    const text = this.readFile(filePath);
    return new LineMap(text);
  }

  location(filePath, start, end) {
    if (!filePath) return null;
    if (/^[a-z][a-z0-9+.-]*:/i.test(filePath) && !/^[a-zA-Z]:[\\/]/.test(filePath)) {
      // Virtual document (jspclass:///…/Name.class): no file on disk, no line mapping needed.
      return { uri: filePath, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } };
    }
    let text;
    try { text = this.index.files.get(filePath) ? this.index.files.get(filePath).text : this.readFile(filePath); }
    catch (_) { text = ''; }
    if (!text) {
      try { text = fs.readFileSync(filePath, 'utf8'); } catch (_) {}
    }
    if (!text) return null;
    const lm = new LineMap(text);
    return {
      uri: pathToUri(filePath),
      range: { start: lm.positionAt(start || 0), end: lm.positionAt(end === undefined ? start || 0 : end) }
    };
  }

  /** Signature document for a virtual class URI (jspclass:///…/Name.class). */
  stubForUri(uri) {
    try {
      return this.classpath.stubForUri(uri);
    } catch (_) {
      return null;
    }
  }

  openDoc(uri, text, version) {
    const filePath = uriToPath(uri) || uri;
    const doc = parseJsp(text, filePath);
    const entry = { uri, filePath, text, version: version || 0, doc, analysis: null };
    this.docs.set(uri, entry);
    this.analysisCache.delete(uri);
    this.jspCache.set(filePath, doc);
    return entry;
  }

  changeDoc(uri, text, version) {
    return this.openDoc(uri, text, version);
  }

  closeDoc(uri) {
    const entry = this.docs.get(uri);
    if (entry && entry.filePath) this.fileTextCache.delete(path.resolve(entry.filePath));
    this.docs.delete(uri);
    this.analysisCache.delete(uri);
  }

  getDoc(uri) {
    return this.docs.get(uri) || null;
  }

  analysisFor(uri) {
    const entry = this.docs.get(uri);
    if (!entry) return null;
    if (entry.analysis) return entry.analysis;
    this.project.ensureFresh();
    const doc = entry.doc;
    doc.errors = (doc.parserErrors || []).slice();
    const analysis = analyzeJsp(doc, {
      index: this.index,
      attributes: this.project.attributes,
      cache: this.jspCache,
      jsIndex: this.jsIndex,
      webappRoot: findWebappRoot(entry.filePath)
    });
    entry.analysis = analysis;
    return analysis;
  }

  analysisForText(filePath, text) {
    const doc = parseJsp(text, filePath);
    this.jspCache.set(filePath, doc);
    return analyzeJsp(doc, {
      index: this.index,
      attributes: this.project.attributes,
      cache: this.jspCache,
      jsIndex: this.jsIndex,
      webappRoot: findWebappRoot(filePath)
    });
  }

  definitionForSimpleName(name, limit) {
    const out = [];
    const set = this.index.simple.get(name);
    if (!set) return out;
    for (const fqn of set) {
      const info = this.index.classes.get(fqn);
      if (info && !info.external) {
        out.push(info);
        if (limit && out.length >= limit) break;
      }
    }
    return out;
  }

  stringLiteralLocations(value, limit) {
    if (!this.project.stringLiterals) return [];
    return (this.project.stringLiterals.get(value) || []).slice(0, limit || 20);
  }

  allProjectJsp(limit) {
    if (this._jspFiles) return this._jspFiles.slice(0, limit || this._jspFiles.length);
    const files = [];
    const walk = (dir, depth) => {
      if (depth > 12) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          const n = e.name.toLowerCase();
          if (['.git', '.idea', '.openidea', 'target', 'build', 'out', 'node_modules', 'bin', 'dist'].includes(n)) continue;
          walk(p, depth + 1);
        } else if (e.isFile() && /\.(jsp|jspf|tag|tagx|jspx)$/i.test(e.name)) {
          files.push(p);
        }
      }
    };
    for (const r of this.roots) walk(r, 0);
    this._jspFiles = files;
    return files.slice(0, limit || files.length);
  }
}

module.exports = { Workspace };
