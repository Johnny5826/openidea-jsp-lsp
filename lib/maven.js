'use strict';

// Maven helpers: where the local repository is (following OpenIDEA's
// per-project Maven settings), and which jars a project's pom.xml references.

const fs = require('fs');
const path = require('path');
const os = require('os');

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch (_) {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch (_) {
    return false;
  }
}

/** Expands `${name}` from `vars` (a few rounds, so nested properties resolve). */
function expandVars(value, vars) {
  if (!value || value.indexOf('${') < 0) return value;
  let out = String(value);
  for (let round = 0; round < 5 && out.indexOf('${') >= 0; round++) {
    out = out.replace(/\$\{([^}]+)\}/g, (all, name) => {
      const key = String(name).trim();
      if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
      if (key === 'user.home') return os.homedir();
      if (key === 'env.HOME' && process.env.HOME) return process.env.HOME;
      if (key.startsWith('env.')) {
        const v = process.env[key.slice(4)];
        return v === undefined ? all : v;
      }
      return all;
    });
  }
  return out;
}

/** Minimal TOML reader: `[table]` headers and `key = "string"` lines, flattened to `table.key`. */
function readSettingsToml(file) {
  const out = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return out;
  }
  let table = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const header = /^\[+([^\]]+)\]+\s*$/.exec(line);
    if (header) {
      table = header[1].trim();
      continue;
    }
    const kv = /^([A-Za-z0-9_.-]+)\s*=\s*(.*)$/.exec(line);
    if (!kv) continue;
    let value = kv[2].trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    else if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1);
    else continue;
    out[table ? `${table}.${kv[1]}` : kv[1]] = value;
  }
  return out;
}

/** Text of the first `<tag>…</tag>` in `text` (comments already stripped), or null. */
function xmlTag(text, tag) {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`).exec(text);
  return m ? m[1] : null;
}

function stripXmlComments(text) {
  return String(text || '').replace(/<!--[\s\S]*?-->/g, '');
}

/** `<localRepository>` of a Maven settings.xml, or null. */
function localRepoFromSettingsXml(file) {
  if (!isFile(file)) return null;
  let text;
  try {
    text = stripXmlComments(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
  const raw = xmlTag(text, 'localRepository');
  if (!raw) return null;
  const value = expandVars(raw.trim(), { 'settings.localRepository': '' });
  if (!value || value.indexOf('${') >= 0) return null;
  return path.resolve(value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value);
}

function expandTilde(p) {
  if (!p) return p;
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

/** Global settings.toml locations of OpenIDEA: server config dir and desktop app config dirs. */
function globalOpenIdeaSettingsFiles() {
  const out = [];
  const home = os.homedir();
  if (process.env.OPENIDEA_CONFIG_DIR) out.push(path.join(process.env.OPENIDEA_CONFIG_DIR, 'settings.toml'));
  const serverHome = process.env.OPENIDEA_SERVER_HOME || path.join(home, '.openidea');
  out.push(path.join(serverHome, 'config', 'settings.toml'));
  if (process.platform === 'darwin') out.push(path.join(home, 'Library', 'Application Support', 'ai.l0ng.openidea', 'settings.toml'));
  else if (process.platform !== 'win32') out.push(path.join(home, '.config', 'ai.l0ng.openidea', 'settings.toml'));
  if (process.env.APPDATA) out.push(path.join(process.env.APPDATA, 'ai.l0ng.openidea', 'settings.toml'));
  return Array.from(new Set(out));
}

/** Maven local repositories configured in one OpenIDEA settings.toml (`[languages.java.maven]`). */
function mavenReposFromSettingsFile(file, base) {
  const out = [];
  if (!isFile(file)) return out;
  const s = readSettingsToml(file);
  const resolve = p => {
    if (!p) return null;
    const v = expandVars(expandTilde(p), { 'user.home': os.homedir() });
    return path.isAbsolute(v) ? path.normalize(v) : path.resolve(base, v);
  };
  const local = s['languages.java.maven.localRepository'];
  if (local) {
    const repo = resolve(local);
    if (repo) out.push(repo);
  }
  const userSettings = s['languages.java.maven.userSettings'] || s['languages.java.maven.userSettingsXml'];
  if (userSettings) {
    const repo = localRepoFromSettingsXml(resolve(userSettings));
    if (repo) out.push(repo);
  }
  const home = s['languages.java.maven.home'];
  if (home) {
    const repo = localRepoFromSettingsXml(path.join(resolve(home), 'conf', 'settings.xml'));
    if (repo) out.push(repo);
  }
  return out;
}

/** `<root>/.mvn/maven.config`: `-Dmaven.repo.local=…` and `-s` / `--settings <file>`. */
function mavenConfigInfo(root) {
  const out = { repo: null, userSettings: null };
  const file = path.join(root, '.mvn', 'maven.config');
  if (!isFile(file)) return out;
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return out;
  }
  const tokens = text.split(/\s+/).map(t => t.trim()).filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const m = /^-Dmaven\.repo\.local=(.+)$/.exec(t);
    if (m && m[1] && !out.repo) {
      const value = expandVars(expandTilde(m[1]), {});
      out.repo = path.isAbsolute(value) ? path.normalize(value) : path.resolve(root, value);
      continue;
    }
    let s = null;
    if ((t === '-s' || t === '--settings') && tokens[i + 1]) s = tokens[++i];
    else if (t.startsWith('--settings=')) s = t.slice('--settings='.length);
    else if (/^-s.+/.test(t) && t.length > 2) s = t.slice(2);
    if (s && !out.userSettings) {
      const value = expandVars(expandTilde(s), {});
      out.userSettings = path.isAbsolute(value) ? path.normalize(value) : path.resolve(root, value);
    }
  }
  return out;
}

/**
 * Resolves the Maven local repository: explicit option / env → project
 * `.openidea/settings.toml` (`[languages.java.maven]` localRepository /
 * userSettings settings.xml / home) → project `.mvn/maven.config`
 * (`-Dmaven.repo.local` or `-s`) → OpenIDEA global settings → `~/.m2/settings.xml`
 * → `~/.m2/repository`. This mirrors how OpenIDEA resolves it for its own
 * Maven runs (`maven_local_repository`).
 * Returns `{ repo, source }`.
 */
function resolveMavenRepo(options) {
  options = options || {};
  const roots = (options.roots || []).filter(Boolean);
  const explicit = [];
  const addExplicit = v => {
    if (!v) return;
    if (Array.isArray(v)) v.forEach(addExplicit);
    else explicit.push(String(v));
  };
  addExplicit(options.explicit);
  addExplicit(process.env.MAVEN_REPO);
  addExplicit(process.env.M2_REPO);
  for (const value of explicit) {
    const p = expandVars(expandTilde(value), {});
    const abs = path.isAbsolute(p) ? path.normalize(p) : path.resolve(p);
    if (isDir(abs)) return { repo: abs, source: 'explicit' };
  }
  const candidates = [];
  for (const root of roots) {
    for (const repo of mavenReposFromSettingsFile(path.join(root, '.openidea', 'settings.toml'), root)) {
      candidates.push({ repo, source: 'openidea' });
    }
  }
  for (const root of roots) {
    const info = mavenConfigInfo(root);
    if (info.repo) candidates.push({ repo: info.repo, source: 'maven.config' });
    else if (info.userSettings) {
      const repo = localRepoFromSettingsXml(info.userSettings);
      if (repo) candidates.push({ repo, source: 'maven.config' });
    }
  }
  for (const file of globalOpenIdeaSettingsFiles()) {
    for (const repo of mavenReposFromSettingsFile(file, os.homedir())) candidates.push({ repo, source: 'openidea' });
  }
  const userSettings = localRepoFromSettingsXml(path.join(os.homedir(), '.m2', 'settings.xml'));
  if (userSettings) candidates.push({ repo: userSettings, source: 'm2-settings' });
  candidates.push({ repo: path.join(os.homedir(), '.m2', 'repository'), source: 'm2-default' });
  for (const c of candidates) {
    if (isDir(c.repo)) return c;
  }
  return { repo: path.join(os.homedir(), '.m2', 'repository'), source: 'm2-default' };
}

// ---------------------------------------------------------------- pom.xml

function topLevelText(xml) {
  const text = stripXmlComments(xml);
  const project = xmlTag(text, 'project');
  return project === null ? text : project;
}

function removeBlocks(text, tag) {
  let out = text;
  for (let i = 0; i < 20; i++) {
    const next = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, 'g'), '');
    if (next === out) break;
    out = next;
  }
  return out;
}

/**
 * Dependency coordinates declared in a pom.xml (`<dependencies>` at the
 * project level; test-scoped ones are skipped). Best effort: properties,
 * `${project.version}` and the parent version are substituted; entries whose
 * version is still unresolved (dependencyManagement) are dropped.
 */
function parsePom(xml) {
  const project = topLevelText(xml);
  const parentRaw = xmlTag(project, 'parent') || '';
  const parent = {
    groupId: (xmlTag(parentRaw, 'groupId') || '').trim(),
    artifactId: (xmlTag(parentRaw, 'artifactId') || '').trim(),
    version: (xmlTag(parentRaw, 'version') || '').trim()
  };
  const propsRaw = xmlTag(project, 'properties') || '';
  const props = {};
  const propRe = /<([A-Za-z0-9_.-]+)>([^<]*)<\/\1>/g;
  let pm;
  while ((pm = propRe.exec(propsRaw))) props[pm[1]] = pm[2].trim();
  const depsText = removeBlocks(removeBlocks(removeBlocks(removeBlocks(project, 'dependencyManagement'), 'build'), 'profiles'), 'properties');
  const own = removeBlocks(depsText, 'dependencies');
  const info = {
    groupId: (xmlTag(own, 'groupId') || '').trim(),
    artifactId: (xmlTag(own, 'artifactId') || '').trim(),
    version: (xmlTag(own, 'version') || '').trim()
  };
  const vars = Object.assign({}, props, {
    'project.groupId': info.groupId || parent.groupId,
    'pom.groupId': info.groupId || parent.groupId,
    'project.artifactId': info.artifactId,
    'project.version': info.version || parent.version,
    'project.parent.version': parent.version,
    'project.parent.groupId': parent.groupId,
    'parent.version': parent.version
  });
  const deps = [];
  const depRe = /<dependency>([\s\S]*?)<\/dependency>/g;
  let dm;
  while ((dm = depRe.exec(depsText))) {
    const block = dm[1];
    const get = tag => expandVars((xmlTag(block, tag) || '').trim(), vars);
    const groupId = get('groupId');
    const artifactId = get('artifactId');
    const version = get('version');
    const scope = get('scope') || 'compile';
    const type = get('type') || 'jar';
    const classifier = get('classifier') || '';
    const optional = (get('optional') || '').toLowerCase() === 'true';
    if (!groupId || !artifactId) continue;
    if (groupId.indexOf('${') >= 0 || artifactId.indexOf('${') >= 0 || version.indexOf('${') >= 0 || !version) continue;
    if (scope === 'test' || scope === 'system') continue;
    deps.push({ groupId, artifactId, version, scope, type, classifier, optional });
  }
  let outputDirectory = null;
  const build = xmlTag(project, 'build');
  if (build) {
    const raw = xmlTag(build, 'outputDirectory');
    if (raw) {
      const v = expandVars(raw.trim(), vars);
      if (v && v.indexOf('${') < 0) outputDirectory = v;
    }
  }
  return { info, parent, properties: props, dependencies: deps, outputDirectory };
}

function artifactJarPath(repo, dep) {
  const file = `${dep.artifactId}-${dep.version}${dep.classifier ? '-' + dep.classifier : ''}.${dep.type || 'jar'}`;
  return path.join(repo, ...dep.groupId.split('.'), dep.artifactId, dep.version, file);
}

function artifactPomPath(repo, dep) {
  return path.join(repo, ...dep.groupId.split('.'), dep.artifactId, dep.version, `${dep.artifactId}-${dep.version}.pom`);
}

/**
 * Jars for a pom.xml's dependencies in `repo`, plus transitive dependencies
 * read from the dependencies' `.pom` files (depth ≤ 2, best effort).
 * Returns `{ jars: string[], outputDirectories: string[] }`.
 */
function pomDependencyJars(pomPath, repo) {
  const result = { jars: [], outputDirectories: [] };
  let xml;
  try {
    xml = fs.readFileSync(pomPath, 'utf8');
  } catch (_) {
    return result;
  }
  const root = path.dirname(pomPath);
  const parsed = parsePom(xml);
  if (parsed.outputDirectory) {
    const v = expandVars(parsed.outputDirectory, {});
    const dir = path.isAbsolute(v) ? v : path.resolve(root, v);
    if (isDir(dir)) result.outputDirectories.push(dir);
  }
  const seen = new Set();
  const add = (dep, depth) => {
    const key = `${dep.groupId}:${dep.artifactId}:${dep.version}:${dep.classifier || ''}:${dep.type || 'jar'}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (dep.type && dep.type !== 'jar') return;
    const jar = artifactJarPath(repo, dep);
    if (isFile(jar)) result.jars.push(jar);
    if (depth >= 2) return;
    const pom = artifactPomPath(repo, dep);
    if (!isFile(pom)) return;
    let sub;
    try {
      sub = parsePom(fs.readFileSync(pom, 'utf8'));
    } catch (_) {
      return;
    }
    for (const child of sub.dependencies) {
      if (child.scope === 'test' || child.scope === 'provided' || child.optional) continue;
      add(child, depth + 1);
    }
  };
  for (const dep of parsed.dependencies) add(dep, 0);
  return result;
}

module.exports = {
  resolveMavenRepo,
  pomDependencyJars,
  parsePom,
  localRepoFromSettingsXml,
  readSettingsToml,
  expandVars,
  stripXmlComments,
  xmlTag
};
