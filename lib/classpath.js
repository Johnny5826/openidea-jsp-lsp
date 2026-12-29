'use strict';

// Classpath index for JSP projects. Resolves classes that only exist as
// bytecode without requiring any source attachment:
//
//   explicit classpath (--classpath / JSPLSP_CLASSPATH / initializationOptions)
//   → web root WEB-INF/classes and WEB-INF/lib (Servlet spec)
//   → build / IDE metadata (pom.xml, .classpath, .iml + .idea/libraries, build.xml)
//   → a bounded scan of *.jar under the workspace
//   → JDK classes (jmods on 9+, rt.jar on 8)
//
// Definitions open a read-only `jspclass:` signature document (served through
// workspace/textDocumentContent), or the real source when a `-sources.jar`
// sits next to the jar.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { ZipFile } = require('./zip');
const { parseClassFile } = require('./classfile');
const { parseJavaFile, allTypes } = require('./java');
const { resolveMavenRepo, pomDependencyJars, stripXmlComments } = require('./maven');

const SKIP_DIRS = new Set([
  '.git',
  '.idea',
  '.openidea',
  'target',
  'build',
  'out',
  'dist',
  'node_modules',
  'bin',
  '.gradle',
  '.mvn',
  '.settings',
  'vendor',
  'coverage'
]);
const SCHEME = 'jspclass';
const SCHEME_PREFIX = SCHEME + ':///';

const LIMITS = {
  webappDepth: 6,
  webappDirs: 2000,
  metadataDirs: 1500,
  metadataDepth: 5,
  scanDirs: 4000,
  scanJars: 300,
  dirJars: 150
};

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

function isJarPath(p) {
  return /\.jar$/i.test(p) && !/-sources\.jar$/i.test(p) && !/-javadoc\.jar$/i.test(p);
}

function parseAttrs(s) {
  const out = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*"([^"]*)"/g;
  let m;
  while ((m = re.exec(s))) out[m[1]] = m[2];
  return out;
}

/** Collects `*.jar` files under `dir` (bounded depth and count), sorted. */
function collectJars(dir, maxDepth, max) {
  const out = [];
  if (!isDir(dir)) return out;
  const walk = (d, depth) => {
    if (depth > (maxDepth === undefined ? 4 : maxDepth) || out.length >= (max || LIMITS.dirJars)) return;
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_) {
      return;
    }
    for (const e of entries) {
      if (out.length >= (max || LIMITS.dirJars)) return;
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(p, depth + 1);
      } else if (e.isFile() && isJarPath(e.name)) {
        out.push(p);
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** Web application roots under `roots` (directories holding WEB-INF/lib or WEB-INF/classes). */
function findWebappRoots(roots) {
  const out = [];
  const seen = new Set();
  let visited = 0;
  const webInfOf = dir => {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && e.name.toUpperCase() === 'WEB-INF') return path.join(dir, e.name);
      }
    } catch (_) {}
    return null;
  };
  const check = dir => {
    const norm = path.resolve(dir);
    if (seen.has(norm)) return false;
    const webInf = webInfOf(norm);
    if (webInf && (isDir(path.join(webInf, 'lib')) || isDir(path.join(webInf, 'classes')))) {
      seen.add(norm);
      out.push(norm);
      return true;
    }
    return false;
  };
  const walk = (dir, depth) => {
    if (depth > LIMITS.webappDepth || visited > LIMITS.webappDirs) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || visited > LIMITS.webappDirs) continue;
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

// ---------------------------------------------------------------- build / IDE metadata

function eclipseEntries(file, root) {
  const out = { jars: [], classDirs: [] };
  let text;
  try {
    text = stripXmlComments(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return out;
  }
  const re = /<classpathentry\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(text))) {
    const a = parseAttrs(m[1]);
    const p = a.path;
    if (!p || p.startsWith('/')) continue; // workspace-absolute entries name another project
    if (a.kind === 'lib') {
      const abs = path.resolve(root, p);
      if (isFile(abs) && /\.jar$/i.test(abs)) out.jars.push(abs);
    } else if (a.kind === 'output') {
      const dir = path.resolve(root, p);
      if (isDir(dir)) out.classDirs.push(dir);
    }
  }
  return out;
}

function ideaUrlToPath(url, vars) {
  let u = String(url || '').trim();
  if (u.startsWith('jar://')) u = u.slice('jar://'.length);
  else if (u.startsWith('file://')) u = u.slice('file://'.length);
  else if (u.startsWith('jar:file://')) u = u.slice('jar:file://'.length);
  const bang = u.indexOf('!/');
  if (bang >= 0) u = u.slice(0, bang);
  u = u
    .replace(/\$PROJECT_DIR\$/g, vars.projectDir || '')
    .replace(/\$MODULE_DIR\$/g, vars.moduleDir || '')
    .replace(/\$MAVEN_REPOSITORY\$/g, vars.mavenRepo || '');
  try {
    u = decodeURIComponent(u);
  } catch (_) {}
  if (!u || u.indexOf('$') >= 0) return null;
  return path.isAbsolute(u) ? path.normalize(u) : path.resolve(vars.moduleDir || vars.projectDir || '.', u);
}

function ideaRootUrls(text, vars) {
  const out = { jars: [], classDirs: [] };
  const re = /<root\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(text))) {
    const a = parseAttrs(m[1]);
    if (!a.url) continue;
    const p = ideaUrlToPath(a.url, vars);
    if (!p) continue;
    if (isFile(p) && /\.jar$/i.test(p)) out.jars.push(p);
    else if (isDir(p) && !/\.jar$/i.test(p)) out.classDirs.push(p);
  }
  return out;
}

function ideaLibraryFile(file, vars) {
  let text;
  try {
    text = stripXmlComments(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return { jars: [], classDirs: [] };
  }
  return ideaRootUrls(text, vars);
}

/** Jars / class dirs referenced by an IntelliJ `.iml` module file. */
function ideaModuleEntries(imlPath, root, mavenRepo) {
  const out = { jars: [], classDirs: [] };
  let text;
  try {
    text = stripXmlComments(fs.readFileSync(imlPath, 'utf8'));
  } catch (_) {
    return out;
  }
  const moduleDir = path.dirname(imlPath);
  const vars = { projectDir: root || moduleDir, moduleDir, mavenRepo: mavenRepo || '' };
  const add = r => {
    for (const j of r.jars) out.jars.push(j);
    for (const d of r.classDirs) out.classDirs.push(d);
  };
  // <orderEntry type="library" name="X" level="project|module" />
  const re = /<orderEntry\b([^>]*?)\/?>/g;
  let m;
  while ((m = re.exec(text))) {
    const a = parseAttrs(m[1]);
    if (a.type !== 'library' || !a.name) continue;
    const places = new Set([
      path.join(root || moduleDir, '.idea', 'libraries', a.name + '.xml'),
      path.join(moduleDir, '.idea', 'libraries', a.name + '.xml')
    ]);
    for (const place of places) {
      if (isFile(place)) add(ideaLibraryFile(place, vars));
    }
  }
  // <orderEntry type="module-library"> <library><CLASSES><root url="…"/></CLASSES></library> </orderEntry>
  const modRe = /<orderEntry\b([^>]*)>([\s\S]*?)<\/orderEntry>/g;
  while ((m = modRe.exec(text))) {
    const a = parseAttrs(m[1]);
    if (a.type !== 'module-library') continue;
    add(ideaRootUrls(m[2], vars));
  }
  return out;
}

/** Jars / class dirs referenced by an Ant `build.xml` (properties, filesets, pathelements, javac destdir). */
function antBuildEntries(file) {
  const out = { jars: [], classDirs: [] };
  let text;
  try {
    text = stripXmlComments(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return out;
  }
  const base = path.dirname(file);
  const props = {};
  const propRe = /<property\b([^>]*?)\/?>/g;
  let m;
  while ((m = propRe.exec(text))) {
    const a = parseAttrs(m[1]);
    if (!a.name) continue;
    if (a.location !== undefined) props[a.name] = path.resolve(base, a.location);
    else if (a.value !== undefined) props[a.name] = a.value;
  }
  const expand = s => {
    let v = String(s || '');
    for (let round = 0; round < 5 && v.indexOf('${') >= 0; round++) {
      v = v.replace(/\$\{([^}]+)\}/g, (all, k) => (props[k] !== undefined ? props[k] : all));
    }
    return v;
  };
  // <pathelement location="…"/>
  const peRe = /<pathelement\b([^>]*?)\/?>/g;
  while ((m = peRe.exec(text))) {
    const a = parseAttrs(m[1]);
    if (!a.location) continue;
    const p = expand(a.location);
    if (p.indexOf('${') >= 0) continue;
    const abs = path.resolve(base, p);
    if (isFile(abs) && /\.jar$/i.test(abs)) out.jars.push(abs);
    else if (isDir(abs)) for (const j of collectJars(abs, 2, 80)) out.jars.push(j);
  }
  // <fileset dir="…"> … *.jar … </fileset>
  const fsRe = /<fileset\b([^>]*)>([\s\S]*?)<\/fileset>/g;
  while ((m = fsRe.exec(text))) {
    const a = parseAttrs(m[1]);
    if (!a.dir) continue;
    if (!/\.jar\b/i.test(m[2])) continue;
    const dir = expand(a.dir);
    if (dir.indexOf('${') >= 0) continue;
    for (const j of collectJars(path.resolve(base, dir), 3, 120)) out.jars.push(j);
  }
  // <javac … destdir="…">
  const jcRe = /<javac\b([^>]*?)\/?>/g;
  while ((m = jcRe.exec(text))) {
    const a = parseAttrs(m[1]);
    if (!a.destdir) continue;
    const d = expand(a.destdir);
    if (d.indexOf('${') >= 0) continue;
    const abs = path.resolve(base, d);
    if (isDir(abs)) out.classDirs.push(abs);
  }
  return out;
}

/** Finds build / IDE metadata files under `roots` (bounded walk). */
function findBuildFiles(roots) {
  const files = { poms: [], classpaths: [], buildXmls: [], imls: [] };
  let visited = 0;
  const walk = (dir, depth) => {
    if (depth > LIMITS.metadataDepth || visited > LIMITS.metadataDirs) return;
    visited++;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(p, depth + 1);
      } else if (e.isFile()) {
        if (e.name === 'pom.xml') files.poms.push(p);
        else if (e.name === '.classpath') files.classpaths.push(p);
        else if (e.name === 'build.xml') files.buildXmls.push(p);
        else if (e.name.endsWith('.iml')) files.imls.push(p);
      }
    }
  };
  for (const root of roots) walk(root, 0);
  return files;
}

/**
 * Jars and class directories referenced by build / IDE metadata:
 * pom.xml (Maven local repository), .classpath (Eclipse), .iml + .idea/libraries
 * (IntelliJ) and build.xml (Ant).
 */
function discoverMetadata(roots, mavenRepo) {
  const jars = new Set();
  const mavenJars = new Set();
  const classDirs = new Set();
  const addJar = (p, isMaven) => {
    const abs = path.resolve(p);
    if (!isFile(abs) || !isJarPath(abs)) return;
    jars.add(abs);
    if (isMaven) mavenJars.add(abs);
  };
  const addDir = d => {
    if (d && isDir(d)) classDirs.add(path.resolve(d));
  };
  const files = findBuildFiles(roots);
  for (const pom of files.poms) {
    let r;
    try {
      r = pomDependencyJars(pom, mavenRepo);
    } catch (_) {
      continue;
    }
    for (const j of r.jars) addJar(j, true);
    for (const d of r.outputDirectories) addDir(d);
  }
  for (const cp of files.classpaths) {
    const r = eclipseEntries(cp, path.dirname(cp));
    for (const j of r.jars) addJar(j, false);
    for (const d of r.classDirs) addDir(d);
  }
  for (const bx of files.buildXmls) {
    const r = antBuildEntries(bx);
    for (const j of r.jars) addJar(j, false);
    for (const d of r.classDirs) addDir(d);
  }
  for (const iml of files.imls) {
    // The project root is the nearest ancestor holding .idea, else the workspace root.
    let root = roots.find(r => path.resolve(iml).startsWith(path.resolve(r) + path.sep)) || path.dirname(iml);
    let dir = path.dirname(iml);
    for (let i = 0; i < 6; i++) {
      if (isDir(path.join(dir, '.idea'))) {
        root = dir;
        break;
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
    const r = ideaModuleEntries(iml, root, mavenRepo);
    for (const j of r.jars) addJar(j, false);
    for (const d of r.classDirs) addDir(d);
  }
  for (const root of roots) {
    const libs = path.join(root, '.idea', 'libraries');
    let names = [];
    try {
      names = fs.readdirSync(libs).filter(f => f.endsWith('.xml')).sort();
    } catch (_) {}
    for (const n of names) {
      const r = ideaLibraryFile(path.join(libs, n), { projectDir: root, moduleDir: root, mavenRepo: mavenRepo || '' });
      for (const j of r.jars) addJar(j, false);
      for (const d of r.classDirs) addDir(d);
    }
  }
  return { jars, mavenJars, classDirs };
}

/** Bounded scan of `*.jar` under the workspace (skips build/dependency directories). */
function scanWorkspaceJars(roots) {
  const out = [];
  const seen = new Set();
  let visited = 0;
  const walk = dir => {
    if (visited > LIMITS.scanDirs || out.length >= LIMITS.scanJars) return;
    visited++;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch (_) {
      return;
    }
    for (const e of entries) {
      if (out.length >= LIMITS.scanJars || visited > LIMITS.scanDirs) return;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name.toLowerCase())) walk(p);
      } else if (e.isFile() && isJarPath(e.name)) {
        const abs = path.resolve(p);
        if (!seen.has(abs)) {
          seen.add(abs);
          out.push(abs);
        }
      }
    }
  };
  for (const root of roots) walk(root);
  return out;
}

/** JDK homes to index: explicit, JAVA_HOME, the one owning src.zip, then common install roots. */
function findJdkHomes(options) {
  options = options || {};
  const homes = [];
  const add = h => {
    if (h && !homes.includes(h)) homes.push(h);
  };
  if (options.jdkHome) add(options.jdkHome);
  if (options.jdkSrc) {
    const dir = path.dirname(path.resolve(options.jdkSrc));
    add(path.basename(dir) === 'lib' ? path.dirname(dir) : dir);
  }
  if (process.env.JAVA_HOME) add(process.env.JAVA_HOME);
  const scan = base => {
    try {
      for (const d of fs.readdirSync(base).sort()) add(path.join(base, d));
    } catch (_) {}
  };
  scan('/usr/lib/jvm');
  scan('C:/Program Files/Java');
  return homes;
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
    this.jdkSrc = options.jdkSrc || null;
    this.scanWorkspace = options.scanWorkspace !== false;
    this.cacheDir = options.cacheDir || path.join(os.tmpdir(), 'openidea-jsp-lsp-cache');
    if (options.mavenRepo && options.mavenRepoSource) {
      this.mavenRepo = options.mavenRepo;
      this.mavenRepoSource = options.mavenRepoSource;
    } else {
      const resolved = resolveMavenRepo({ roots: this.roots, explicit: options.mavenRepo });
      this.mavenRepo = resolved.repo;
      this.mavenRepoSource = resolved.source;
    }
    this.entries = new Map();
    this.loaded = new Map();
    this.jarsSeen = new Set();
    this.scanned = false;
    this.scanning = false;
    this.scanStart = 0;
    this.stats = {
      jars: 0,
      dirs: 0,
      jmods: 0,
      classes: 0,
      dirClasses: 0,
      jmodClasses: 0,
      jdkJarClasses: 0,
      sourceJars: 0,
      mavenJars: 0,
      metadataJars: 0,
      scannedJars: 0
    };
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
      for (const item of this.extra) {
        if (isDir(item)) this._indexClassesDir(item);
        else if (isFile(item) && isJarPath(item)) this._indexJar(item, 'explicit');
      }
      for (const webapp of findWebappRoots(this.roots)) {
        const classes = path.join(webapp, 'WEB-INF', 'classes');
        if (isDir(classes)) this._indexClassesDir(classes);
        const lib = path.join(webapp, 'WEB-INF', 'lib');
        if (isDir(lib)) {
          let jars = [];
          try {
            jars = fs.readdirSync(lib).filter(isJarPath).sort();
          } catch (_) {}
          for (const jar of jars) this._indexJar(path.join(lib, jar), 'webapp');
        }
      }
      let meta = { jars: new Set(), mavenJars: new Set(), classDirs: new Set() };
      try {
        meta = discoverMetadata(this.roots, this.mavenRepo);
      } catch (e) {
        if (this.logger) this.logger.debug('metadata discovery failed', e.message);
      }
      for (const dir of Array.from(meta.classDirs).sort()) this._indexClassesDir(dir);
      for (const jar of Array.from(meta.jars).sort()) {
        this._indexJar(jar, meta.mavenJars.has(jar) ? 'maven' : 'metadata');
      }
      if (this.scanWorkspace) {
        for (const jar of scanWorkspaceJars(this.roots)) this._indexJar(jar, 'scanned');
      }
      this._indexJdk();
      this.scanned = true;
      if (this.logger) {
        this.logger.info(
          `classpath indexed: ${this.stats.classes} classes (${this.stats.jars} jars: ${this.stats.mavenJars} maven, ${this.stats.metadataJars} metadata, ${this.stats.scannedJars} scanned; ${this.stats.dirClasses} class files; ${this.stats.jmodClasses + this.stats.jdkJarClasses} jdk; maven repo ${this.mavenRepo} [${this.mavenRepoSource}]) in ${Date.now() - this.scanStart}ms`
        );
      }
    } finally {
      this.scanning = false;
    }
  }

  _indexClassesDir(dir) {
    let count = 0;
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
        count++;
      }
    };
    walk(dir);
    if (count || isDir(dir)) this.stats.dirs++;
  }

  _indexJar(jarPath, source) {
    const abs = path.resolve(jarPath);
    if (this.jarsSeen.has(abs)) return;
    this.jarsSeen.add(abs);
    let zip;
    try {
      zip = ZipFile.open(abs);
    } catch (e) {
      if (this.logger) this.logger.debug('skip jar', abs, e.message);
      return;
    }
    let names;
    try {
      names = zip.list();
    } catch (_) {
      return;
    }
    const sources = abs.replace(/\.jar$/i, '-sources.jar');
    const hasSources = sources !== abs && isFile(sources);
    if (hasSources) this.stats.sourceJars++;
    let count = 0;
    for (const name of names) {
      if (!name.endsWith('.class') || name.startsWith('META-INF/')) continue;
      const fqn = classEntryToFqn(name);
      if (!fqn || this.entries.has(fqn)) continue;
      this.entries.set(fqn, { kind: 'jar', archive: abs, entry: name, sources: hasSources ? sources : null, origin: source || 'jar' });
      this.stats.classes++;
      count++;
    }
    this.stats.jars++;
    if (source === 'maven') this.stats.mavenJars++;
    else if (source === 'scanned') this.stats.scannedJars++;
    else if (source === 'metadata') this.stats.metadataJars++;
    else if (source === 'jdk') this.stats.jdkJarClasses += count;
  }

  _indexJdk() {
    const homes = findJdkHomes({ jdkHome: this.jdkHome, jdkSrc: this.jdkSrc });
    for (const home of homes) {
      const jmods = path.join(home, 'jmods');
      if (isDir(jmods)) {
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
        if (this.stats.jmodClasses) return;
        continue;
      }
      // JDK 8: <home>/jre/lib/rt.jar or <home>/lib/rt.jar
      for (const rt of [path.join(home, 'jre', 'lib', 'rt.jar'), path.join(home, 'lib', 'rt.jar')]) {
        if (isFile(rt)) {
          this._indexJar(rt, 'jdk');
          return;
        }
      }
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

module.exports = {
  ClasspathIndex,
  findWebappRoots,
  discoverMetadata,
  findBuildFiles,
  eclipseEntries,
  antBuildEntries,
  ideaModuleEntries,
  scanWorkspaceJars,
  findJdkHomes,
  virtualPathFor,
  fqnFromVirtualUri,
  stubText,
  SCHEME,
  SCHEME_PREFIX
};
