'use strict';

// Classpath index for JSP projects: .class files from WEB-INF/lib jars,
// WEB-INF/classes and the JDK's jmods. Lets classes that only exist as
// bytecode resolve (hover, completion, definition) without attached sources.
// Definitions open a read-only signature document (jspclass: scheme, served
// through workspace/textDocumentContent) or the real source when a
// `-sources.jar` sits next to the jar.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ZipFile } = require('./zip');
const { parseClassFile } = require('./classfile');
const { parseJavaFile, allTypes } = require('./java');

const SKIP_DIRS = new Set(['.git', '.idea', '.openidea', 'target', 'build', 'out', 'dist', 'node_modules', 'bin', '.gradle', '.mvn', '.settings', 'vendor']);
const SCHEME = 'jspclass';
const SCHEME_PREFIX = SCHEME + ':///';

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

/** Web application roots under `roots` (directories holding WEB-INF/lib or WEB-INF/classes). */
function findWebappRoots(roots) {
  const out = [];
  const seen = new Set();
  let visited = 0;
  const check = dir => {
    const norm = path.resolve(dir);
    if (seen.has(norm)) return false;
    const webInf = path.join(norm, 'WEB-INF');
    if (isDir(webInf) && (isDir(path.join(webInf, 'lib')) || isDir(path.join(webInf, 'classes')))) {
      seen.add(norm);
      out.push(norm);
      return true;
    }
    return false;
  };
  const walk = (dir, depth) => {
    if (depth > 3 || visited > 300) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || visited > 300) continue;
      const name = e.name.toLowerCase();
      if (SKIP_DIRS.has(name)) continue;
      const p = path.join(dir, e.name);
      visited++;
      if (check(p)) continue;
      walk(p, depth + 1);
    }
  };
  for (const root of roots) {
    if (check(root)) continue;
    walk(root, 0);
  }
  return out;
}

function classEntryToFqn(entry) {
  const n = String(entry || '').replace(/\\/g, '/');
  if (!n.endsWith('.class')) return null;
  const base = n.slice(n.lastIndexOf('/') + 1);
  if (base === 'module-info.class' || base === 'package-info.class') return null;
  return n.slice(0, -6).replace(/\//g, '.').replace(/\$/g, '.');
}

function virtualPathFor(fqn) {
  return SCHEME_PREFIX + fqn.replace(/\./g, '/') + '.class';
}

function fqnFromVirtualUri(uri) {
  if (typeof uri !== 'string' || !uri.startsWith(SCHEME_PREFIX)) return null;
  let p = uri.slice(SCHEME_PREFIX.length);
  p = p.split(/[?#]/)[0];
  try {
    p = decodeURIComponent(p);
  } catch (_) {}
  if (!p.endsWith('.class')) return null;
  return p.slice(0, -6).replace(/\//g, '.');
}

function typeText(t) {
  if (!t) return '?';
  const args = t.args && t.args.length ? '<' + t.args.map(typeText).join(', ') + '>' : '';
  return (t.name || '?') + args + '[]'.repeat(t.dims || 0);
}

/** A Java signature document for a compiled class (shown as read-only `Name.class`). */
function stubText(decl) {
  const fqn = decl.fqn || decl.name;
  const dot = fqn.lastIndexOf('.');
  const pkg = dot > 0 ? fqn.slice(0, dot) : '';
  const lines = [];
  lines.push('// Compiled class: ' + decl.name + '.class (signatures only, no source attached)');
  if (pkg) lines.push('package ' + pkg + ';');
  lines.push('');
  const kind = decl.kind === 'interface' ? 'interface' : decl.kind === 'enum' ? 'enum' : decl.kind === 'annotation' ? '@interface' : 'class';
  const mods = (decl.modifiers || []).filter(m => m !== 'interface').join(' ');
  let head = (mods ? mods + ' ' : '') + kind + ' ' + decl.name;
  if (decl.extends && decl.extends.length) head += ' extends ' + decl.extends.map(typeText).join(', ');
  if (decl.implements && decl.implements.length) head += ' implements ' + decl.implements.map(typeText).join(', ');
  lines.push(head + ' {');
  for (const f of decl.fields || []) {
    const fm = (f.modifiers || []).join(' ');
    lines.push('    ' + (fm ? fm + ' ' : '') + typeText(f.type) + ' ' + f.name + ';');
  }
  if ((decl.fields || []).length && (decl.methods || []).length) lines.push('');
  for (const m of decl.methods || []) {
    const mm = (m.modifiers || []).filter(x => x !== 'synchronized' && x !== 'native').join(' ');
    const params = (m.params || []).map((p, i) => typeText(p.type) + ' ' + (p.name || 'arg' + i)).join(', ');
    const throwsPart = m.throws && m.throws.length ? ' throws ' + m.throws.map(typeText).join(', ') : '';
    if (m.constructor) {
      lines.push('    ' + (mm ? mm + ' ' : '') + decl.name + '(' + params + ')' + throwsPart + ' { }');
    } else {
      lines.push('    ' + (mm ? mm + ' ' : '') + typeText(m.returnType) + ' ' + m.name + '(' + params + ')' + throwsPart + ' { }');
    }
  }
  lines.push('}');
  return lines.join('\n') + '\n';
}

class ClasspathIndex {
  constructor(options) {
    options = options || {};
    this.logger = options.logger;
    this.roots = options.roots && options.roots.length ? options.roots : [process.cwd()];
    this.extra = Array.isArray(options.classpath) ? options.classpath.filter(Boolean) : [];
    this.jdkHome = options.jdkHome || null;
    this.cacheDir = options.cacheDir || path.join(os.tmpdir(), 'openidea-jsp-lsp-cache');
    this.entries = new Map();
    this.loaded = new Map();
    this.scanned = false;
    this.scanning = false;
    this.scanStart = 0;
    this.stats = { jars: 0, dirs: 0, jmods: 0, classes: 0, dirClasses: 0, jmodClasses: 0, sourceJars: 0 };
  }

  warmUp() {
    if (this.scanned || this.scanning) return;
    setTimeout(() => {
      try {
        this.ensureIndex();
      } catch (e) {
        if (this.logger) this.logger.warn('classpath scan failed', e.message);
      }
    }, 50);
  }

  ensureIndex() {
    if (this.scanned || this.scanning) return;
    this.scanning = true;
    this.scanStart = Date.now();
    try {
      for (const webapp of findWebappRoots(this.roots)) {
        const classes = path.join(webapp, 'WEB-INF', 'classes');
        if (isDir(classes)) this._indexClassesDir(classes);
        const lib = path.join(webapp, 'WEB-INF', 'lib');
        if (isDir(lib)) {
          let jars = [];
          try {
            jars = fs.readdirSync(lib).filter(f => /\.jar$/i.test(f) && !/-sources\.jar$/i.test(f)).sort();
          } catch (_) {}
          for (const jar of jars) this._indexJar(path.join(lib, jar));
        }
      }
      for (const item of this.extra) {
        if (isDir(item)) this._indexClassesDir(item);
        else if (isFile(item) && /\.jar$/i.test(item)) this._indexJar(item);
      }
      this._indexJdk();
      this.scanned = true;
      if (this.logger) {
        this.logger.info(
          `classpath indexed: ${this.stats.classes} classes (${this.stats.jars} jars, ${this.stats.dirClasses} class files, ${this.stats.jmodClasses} jdk classes) in ${Date.now() - this.scanStart}ms`
        );
      }
    } finally {
      this.scanning = false;
    }
  }

  _indexClassesDir(dir) {
    const walk = d => {
      let entries;
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch (_) {
        return;
      }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) {
          if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(p);
          continue;
        }
        if (!e.isFile() || !/\.class$/i.test(e.name)) continue;
        if (e.name === 'module-info.class' || e.name === 'package-info.class') continue;
        const rel = path.relative(dir, p).replace(/\\/g, '/');
        const fqn = rel.slice(0, -6).replace(/\//g, '.').replace(/\$/g, '.');
        if (!fqn || this.entries.has(fqn)) continue;
        this.entries.set(fqn, { kind: 'dir', file: p });
        this.stats.classes++;
        this.stats.dirClasses++;
      }
    };
    walk(dir);
    this.stats.dirs++;
  }

  _indexJar(jarPath) {
    let zip;
    try {
      zip = ZipFile.open(jarPath);
    } catch (e) {
      if (this.logger) this.logger.debug('skip jar', jarPath, e.message);
      return;
    }
    let names;
    try {
      names = zip.list();
    } catch (_) {
      return;
    }
    const sources = jarPath.replace(/\.jar$/i, '-sources.jar');
    const hasSources = sources !== jarPath && isFile(sources);
    if (hasSources) this.stats.sourceJars++;
    for (const name of names) {
      if (!name.endsWith('.class') || name.startsWith('META-INF/')) continue;
      const fqn = classEntryToFqn(name);
      if (!fqn || this.entries.has(fqn)) continue;
      this.entries.set(fqn, { kind: 'jar', archive: jarPath, entry: name, sources: hasSources ? sources : null });
      this.stats.classes++;
    }
    this.stats.jars++;
  }

  _indexJdk() {
    const homes = [];
    if (this.jdkHome) homes.push(this.jdkHome);
    if (process.env.JAVA_HOME) homes.push(process.env.JAVA_HOME);
    const scan = base => {
      try {
        for (const d of fs.readdirSync(base).sort()) homes.push(path.join(base, d));
      } catch (_) {}
    };
    scan('/usr/lib/jvm');
    scan('C:/Program Files/Java');
    const seen = new Set();
    for (const home of homes) {
      if (seen.has(home)) continue;
      seen.add(home);
      const jmods = path.join(home, 'jmods');
      if (!isDir(jmods)) continue;
      let files;
      try {
        files = fs.readdirSync(jmods).filter(f => f.endsWith('.jmod')).sort();
      } catch (_) {
        continue;
      }
      for (const f of files) {
        const archive = path.join(jmods, f);
        let zip;
        try {
          zip = ZipFile.open(archive);
        } catch (_) {
          continue;
        }
        let names;
        try {
          names = zip.list();
        } catch (_) {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith('classes/') || !name.endsWith('.class')) continue;
          const rel = name.slice('classes/'.length);
          const fqn = classEntryToFqn(rel);
          if (!fqn || this.entries.has(fqn)) continue;
          this.entries.set(fqn, { kind: 'jmod', archive, entry: name });
          this.stats.classes++;
          this.stats.jmodClasses++;
        }
      }
      this.stats.jmods++;
      if (this.stats.jmodClasses) break;
    }
  }

  has(fqn) {
    this.ensureIndex();
    return this.entries.has(fqn);
  }

  /** Resolves `fqn` to `{ decl, file, compiled }`, or null. */
  resolve(fqn) {
    if (!fqn) return null;
    this.ensureIndex();
    if (this.loaded.has(fqn)) return this.loaded.get(fqn);
    const entry = this.entries.get(fqn);
    let result = null;
    if (entry) {
      try {
        if (entry.kind === 'jar' && entry.sources) result = this._loadFromSourcesJar(entry, fqn);
        if (!result) {
          const buf = this._readClassBytes(entry);
          if (buf) {
            const parsed = parseClassFile(buf, virtualPathFor(fqn));
            result = { decl: parsed.decl, file: parsed.file, compiled: true };
          }
        }
      } catch (e) {
        if (this.logger) this.logger.debug('classpath class failed', fqn, e.message);
        result = null;
      }
    }
    this.loaded.set(fqn, result);
    return result;
  }

  _readClassBytes(entry) {
    if (entry.kind === 'dir') {
      try {
        return fs.readFileSync(entry.file);
      } catch (_) {
        return null;
      }
    }
    try {
      const zip = ZipFile.open(entry.archive);
      return zip.read(entry.entry);
    } catch (_) {
      return null;
    }
  }

  _loadFromSourcesJar(entry, fqn) {
    try {
      const zip = ZipFile.open(entry.sources);
      const rel = entry.entry.slice(0, -6); // com/sitech/Foo$Bar
      const slash = rel.lastIndexOf('/');
      const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
      const outerName = rel.slice(slash + 1).split('$')[0];
      const cand = dir + outerName + '.java';
      if (!zip.has(cand)) return null;
      const buf = zip.read(cand);
      if (!buf) return null;
      const text = buf.toString('utf8');
      const outPath = this._extractSource(entry.sources, cand, text);
      const parsed = parseJavaFile(text, outPath);
      parsed.external = true;
      parsed.virtualPath = outPath;
      const decl = allTypes(parsed).find(t => t.fqn === fqn) || allTypes(parsed).find(t => t.fqn && t.fqn.split('.').pop() === fqn.split('.').pop());
      if (!decl) return null;
      return { decl, file: parsed, compiled: false, sourcePath: outPath };
    } catch (e) {
      if (this.logger) this.logger.debug('sources jar failed', fqn, e.message);
      return null;
    }
  }

  _extractSource(archivePath, entry, text) {
    let st = null;
    try {
      st = fs.statSync(archivePath);
    } catch (_) {}
    const base = path.basename(archivePath).replace(/[^A-Za-z0-9._-]/g, '_');
    const stamp = st ? `${st.size}-${Math.floor(st.mtimeMs || 0)}` : '0';
    const dir = path.join(this.cacheDir, 'sources', `${base}-${stamp}`);
    const target = path.join(dir, entry.replace(/\\/g, '/').replace(/\.\.+/g, '_'));
    try {
      if (!fs.existsSync(target)) {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, text);
      }
    } catch (_) {}
    return target;
  }

  /** Signature document for a `jspclass:///…/Name.class` URI, or null. */
  stubForUri(uri) {
    const fqn = fqnFromVirtualUri(uri);
    if (!fqn) return null;
    const r = this.resolve(fqn);
    if (!r || !r.decl) return null;
    return stubText(r.decl);
  }
}

module.exports = { ClasspathIndex, findWebappRoots, virtualPathFor, fqnFromVirtualUri, stubText, SCHEME, SCHEME_PREFIX };
