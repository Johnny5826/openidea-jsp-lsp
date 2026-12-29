'use strict';

// Classpath indexing: classes that only exist as bytecode resolve for hover,
// completion and definition, from the web root (WEB-INF/classes, WEB-INF/lib),
// build / IDE metadata (pom.xml + Maven repository, .classpath, .iml +
// .idea/libraries, build.xml), a workspace jar scan, and the JDK.
// Definitions open a read-only `jspclass:` signature document.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { LineMap } = require('../lib/text');
const { parseClassFile } = require('../lib/classfile');
const {
  ClasspathIndex,
  findWebappRoots,
  discoverMetadata,
  eclipseEntries,
  antBuildEntries,
  ideaModuleEntries,
  scanWorkspaceJars,
  virtualPathFor
} = require('../lib/classpath');
const { resolveMavenRepo, pomDependencyJars, parsePom } = require('../lib/maven');

// GitHub-hosted runners preset MAVEN_REPO / M2_REPO. They take precedence over
// project settings in resolveMavenRepo, so clear them to keep these tests
// deterministic on every machine.
delete process.env.MAVEN_REPO;
delete process.env.M2_REPO;

const fixtures = path.join(__dirname, 'fixtures', 'classpath');
const webapp = path.join(fixtures, 'WebApp');
const m2 = path.join(fixtures, 'm2');
const jsp = path.join(webapp, 'greet.jsp');
const classFile = path.join(webapp, 'WEB-INF', 'classes', 'example', 'Greeter.class');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ---------------------------------------------------------------- class file parsing
{
  const parsed = parseClassFile(fs.readFileSync(classFile), virtualPathFor('example.Greeter'));
  const decl = parsed.decl;
  assert.strictEqual(decl.fqn, 'example.Greeter');
  assert.strictEqual(decl.kind, 'class');
  assert.strictEqual(decl.name, 'Greeter');
  assert.strictEqual(decl.extends[0].name, 'java.lang.Object');
  const greet = decl.methods.find(m => m.name === 'greet');
  assert.ok(greet && greet.params.length === 1 && greet.params[0].type.name === 'java.lang.String');
  assert.strictEqual(greet.returnType.name, 'java.lang.String');
  const items = decl.methods.find(m => m.name === 'items');
  assert.ok(items && items.returnType.args.length === 1, 'generic return type is kept');
  assert.strictEqual(items.returnType.name, 'java.util.List');
  assert.strictEqual(items.returnType.args[0].name, 'java.util.Map');
  assert.strictEqual(items.returnType.args[0].args[1].name, 'java.lang.Object');
  const of = decl.methods.find(m => m.name === 'of');
  assert.ok(of && of.modifiers.includes('static'));
  assert.ok(decl.fields.some(f => f.name === 'name' && f.modifiers.includes('private')));
  assert.ok(decl.methods.some(m => m.constructor && m.params.length === 0), 'constructors are parsed');
  assert.strictEqual(parsed.file.text, '');
}

// ---------------------------------------------------------------- metadata readers
{
  assert.deepStrictEqual(
    findWebappRoots([fixtures]).map(r => path.resolve(r)),
    [path.resolve(webapp)],
    'web root found below the project root'
  );
  // deep nested web root: root/a/b/c/webapp/WEB-INF/lib
  const deep = tmpDir('jsplsp-deep-');
  fs.mkdirSync(path.join(deep, 'a', 'b', 'c', 'webapp', 'WEB-INF', 'lib'), { recursive: true });
  assert.deepStrictEqual(
    findWebappRoots([deep]).map(r => path.relative(deep, r).replace(/\\/g, '/')),
    ['a/b/c/webapp']
  );
  fs.rmSync(deep, { recursive: true, force: true });

  const eclipse = eclipseEntries(path.join(fixtures, '.classpath'), fixtures);
  assert.deepStrictEqual(eclipse.jars.map(p => path.basename(p)), ['eclipse.jar']);
  assert.deepStrictEqual(eclipse.classDirs.map(p => path.basename(p)), ['eclipse-out']);

  const ant = antBuildEntries(path.join(fixtures, 'build.xml'));
  assert.deepStrictEqual(ant.jars.map(p => path.basename(p)), ['ant.jar']);

  const idea = ideaModuleEntries(path.join(fixtures, 'project.iml'), fixtures, m2);
  assert.deepStrictEqual(idea.jars.map(p => path.basename(p)), ['idea.jar']);

  // pom.xml: ${property} version, test scope dropped, transitive dep from the dependency's .pom
  const parsedPom = parsePom(fs.readFileSync(path.join(fixtures, 'pom.xml'), 'utf8'));
  assert.deepStrictEqual(parsedPom.dependencies.map(d => `${d.groupId}:${d.artifactId}:${d.version}`), ['com.acme:tool:1.0']);
  const pomJars = pomDependencyJars(path.join(fixtures, 'pom.xml'), m2);
  assert.deepStrictEqual(pomJars.jars.map(p => path.basename(p)).sort(), ['base-1.0.jar', 'tool-1.0.jar']);

  const meta = discoverMetadata([fixtures], m2);
  assert.deepStrictEqual(Array.from(meta.mavenJars).map(p => path.basename(p)).sort(), ['base-1.0.jar', 'tool-1.0.jar']);
  const metaNames = Array.from(meta.jars).map(p => path.basename(p)).sort();
  for (const name of ['ant.jar', 'eclipse.jar', 'idea.jar', 'base-1.0.jar', 'tool-1.0.jar']) {
    assert.ok(metaNames.includes(name), 'metadata jar ' + name);
  }
  assert.ok(!metaNames.includes('extra.jar'), 'lib/extra.jar is not referenced by metadata');
  assert.ok(Array.from(meta.classDirs).some(d => path.basename(d) === 'eclipse-out'), 'Eclipse output directory');

  const scanned = scanWorkspaceJars([fixtures]).map(p => path.basename(p));
  assert.ok(scanned.includes('extra.jar'), 'workspace scan finds jars outside WEB-INF/lib');
}

// ---------------------------------------------------------------- dynamic Maven repository
{
  // OpenIDEA project settings: <project>/.openidea/settings.toml
  //   [languages.java.maven] userSettings = "…/settings.xml"
  // and that settings.xml has <localRepository>.
  const proj = tmpDir('jsplsp-proj-');
  const settingsXml = path.join(proj, 'settings.xml');
  fs.writeFileSync(settingsXml, `<settings><localRepository>${m2.replace(/\\/g, '/')}</localRepository></settings>`);
  fs.mkdirSync(path.join(proj, '.openidea'), { recursive: true });
  fs.writeFileSync(
    path.join(proj, '.openidea', 'settings.toml'),
    `[languages.java.maven]\nhome = "/nonexistent/maven"\nuserSettings = "${settingsXml.replace(/\\/g, '/')}"\n`
  );
  let resolved = resolveMavenRepo({ roots: [proj] });
  assert.strictEqual(resolved.repo, path.resolve(m2));
  assert.strictEqual(resolved.source, 'openidea');

  // explicit option wins over the project settings
  const other = tmpDir('jsplsp-other-');
  resolved = resolveMavenRepo({ roots: [proj], explicit: other });
  assert.strictEqual(resolved.repo, path.resolve(other));
  assert.strictEqual(resolved.source, 'explicit');

  // global OpenIDEA settings file
  const serverHome = tmpDir('jsplsp-openidea-');
  const globalXml = path.join(serverHome, 'global-settings.xml');
  fs.writeFileSync(globalXml, `<settings><localRepository>${m2.replace(/\\/g, '/')}</localRepository></settings>`);
  fs.mkdirSync(path.join(serverHome, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(serverHome, 'config', 'settings.toml'),
    `[languages.java.maven]\nuserSettings = "${globalXml.replace(/\\/g, '/')}"\n`
  );
  const prevHome = process.env.OPENIDEA_SERVER_HOME;
  process.env.OPENIDEA_SERVER_HOME = serverHome;
  try {
    const empty = tmpDir('jsplsp-empty-');
    resolved = resolveMavenRepo({ roots: [empty] });
    assert.strictEqual(resolved.repo, path.resolve(m2));
    assert.strictEqual(resolved.source, 'openidea');
    fs.rmSync(empty, { recursive: true, force: true });
  } finally {
    if (prevHome === undefined) delete process.env.OPENIDEA_SERVER_HOME;
    else process.env.OPENIDEA_SERVER_HOME = prevHome;
  }

  // .mvn/maven.config -Dmaven.repo.local
  const mvnProj = tmpDir('jsplsp-mvn-');
  fs.mkdirSync(path.join(mvnProj, '.mvn'), { recursive: true });
  fs.writeFileSync(path.join(mvnProj, '.mvn', 'maven.config'), `-Dmaven.repo.local=${m2.replace(/\\/g, '/')}\n`);
  resolved = resolveMavenRepo({ roots: [mvnProj] });
  assert.strictEqual(resolved.repo, path.resolve(m2));
  assert.strictEqual(resolved.source, 'maven.config');

  // .mvn/maven.config -s <settings.xml> (repository comes from the settings file)
  const mvnProj2 = tmpDir('jsplsp-mvn2-');
  const altSettings = path.join(mvnProj2, 'settings.xml');
  fs.writeFileSync(altSettings, `<settings><localRepository>${m2.replace(/\\/g, '/')}</localRepository></settings>`);
  fs.mkdirSync(path.join(mvnProj2, '.mvn'), { recursive: true });
  fs.writeFileSync(path.join(mvnProj2, '.mvn', 'maven.config'), `-s ${altSettings.replace(/\\/g, '/')}\n`);
  resolved = resolveMavenRepo({ roots: [mvnProj2] });
  assert.strictEqual(resolved.repo, path.resolve(m2));
  assert.strictEqual(resolved.source, 'maven.config');

  for (const d of [proj, other, serverHome, mvnProj, mvnProj2]) fs.rmSync(d, { recursive: true, force: true });
}

// ---------------------------------------------------------------- classpath index
{
  // metadata only (no workspace scan): every metadata source is indexed, lib/extra.jar is not
  const noScan = new ClasspathIndex({ roots: [fixtures], mavenRepo: m2, scanWorkspace: false });
  noScan.ensureIndex();
  for (const fqn of [
    'example.Greeter', // WEB-INF/classes
    'example.Widget', // WEB-INF/lib/widget.jar
    'example.EclipseThing', // .classpath
    'example.EclipseOut', // .classpath output directory
    'example.AntThing', // build.xml fileset
    'example.IdeaThing', // project.iml + .idea/libraries
    'example.MavenTool', // pom.xml dependency
    'example.MavenBase' // transitive dependency from tool-1.0.pom
  ]) {
    assert.ok(noScan.has(fqn), fqn + ' is indexed without workspace scanning');
  }
  assert.ok(!noScan.has('example.Extra'), 'lib/extra.jar is only reached by the workspace scan');
  assert.strictEqual(noScan.stats.mavenJars, 2);
  assert.strictEqual(noScan.stats.scannedJars, 0);

  // default: the workspace jar scan adds jars outside WEB-INF/lib
  const cp = new ClasspathIndex({ roots: [fixtures], mavenRepo: m2 });
  cp.ensureIndex();
  assert.ok(cp.has('example.Extra'), 'example.Extra from lib/extra.jar');
  assert.ok(cp.stats.scannedJars >= 1);
  assert.ok(cp.stats.metadataJars >= 3, 'Eclipse + IntelliJ + Ant jars');
  assert.strictEqual(cp.mavenRepo, path.resolve(m2));
  assert.strictEqual(cp.mavenRepoSource, 'explicit');

  const widget = cp.resolve('example.Widget');
  assert.ok(widget && widget.decl && widget.decl.fqn === 'example.Widget');
  assert.ok(widget.decl.methods.some(m => m.name === 'bump'));
  assert.ok(widget.decl.fields.some(f => f.name === 'VERSION' && f.modifiers.includes('static')));
  const stub = cp.stubForUri(virtualPathFor('example.Widget'));
  assert.ok(stub && /public class Widget/.test(stub) && /bump\(int arg0\)/.test(stub), 'signature document');
  assert.strictEqual(cp.stubForUri('jspclass:///does/not/Exist.class'), null);
}

// ---------------------------------------------------------------- LSP end-to-end
class Client {
  constructor(serverPath, args) {
    this.proc = spawn(process.execPath, [serverPath].concat(args || []), { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.proc.stdout.on('data', d => this.onData(d));
    this.proc.stderr.on('data', d => {
      const s = d.toString();
      if (/error|warn/i.test(s)) process.stderr.write('[server] ' + s);
    });
    this.proc.on('exit', code => {
      for (const [, p] of this.pending) p.reject(new Error('server exited ' + code));
      this.pending.clear();
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (true) {
      const h = this.buf.indexOf('\r\n\r\n');
      if (h < 0) break;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, h).toString('ascii'));
      if (!m) {
        this.buf = this.buf.slice(h + 4);
        continue;
      }
      const len = parseInt(m[1], 10);
      if (this.buf.length < h + 4 + len) break;
      const body = this.buf.slice(h + 4, h + 4 + len).toString('utf8');
      this.buf = this.buf.slice(h + 4 + len);
      let msg;
      try {
        msg = JSON.parse(body);
      } catch (_) {
        continue;
      }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message), msg.error));
        else p.resolve(msg.result);
      }
    }
  }
  send(obj) {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
    this.proc.stdin.write(body);
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }
  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params });
  }
  async waitReady(timeoutMs) {
    const start = Date.now();
    while (Date.now() - start < (timeoutMs || 30000)) {
      try {
        const st = await this.request('workspace/executeCommand', { command: 'openidea-jsp-lsp.status', arguments: [] });
        if (st && st.ready) return st;
      } catch (_) {}
      await new Promise(r => setTimeout(r, 150));
    }
    throw new Error('workspace not ready');
  }
  close() {
    try {
      this.request('shutdown', null).catch(() => {});
    } catch (_) {}
    try {
      this.notify('exit', null);
    } catch (_) {}
  }
}

function positionOf(text, needle, at) {
  const idx = text.indexOf(needle);
  assert.ok(idx >= 0, 'needle not found: ' + needle);
  const lm = new LineMap(text);
  return lm.positionAt(idx + (at || 0));
}

function firstLocation(result) {
  if (!result) return null;
  return Array.isArray(result) ? result[0] : result;
}

async function run() {
  const client = new Client(path.join(__dirname, '..', 'server.js'), ['--stdio']);
  try {
    const rootUri = pathToFileURL(fixtures).href;
    const init = await client.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: 'classpath-fixture' }],
      capabilities: {},
      initializationOptions: { mavenRepo: m2 }
    });
    const schemes = (init.capabilities.workspace.textDocumentContent || {}).schemes || [];
    assert.ok(schemes.includes('jspclass'), 'server advertises the jspclass content scheme');
    client.notify('initialized', {});
    const status = await client.waitReady();
    assert.ok(status.classpath && status.classpath.jars >= 4 && status.classpath.dirClasses >= 1, 'classpath was indexed');
    assert.ok(status.classpath.mavenJars >= 2, 'Maven dependencies were indexed from the configured repository');
    assert.ok(status.classpath.metadataJars >= 3, 'Eclipse / IntelliJ / Ant jars were indexed');
    assert.ok(status.classpath.scannedJars >= 1, 'workspace jars were scanned');
    assert.strictEqual(status.mavenRepo, path.resolve(m2));

    const text = fs.readFileSync(jsp, 'utf8');
    const uri = pathToFileURL(jsp).href;
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'jsp', version: 1, text } });

    const definitions = [
      ['Greeter greeter', 'example/Greeter.class', 'class from WEB-INF/classes'],
      ['Widget.create()', 'example/Widget.class', 'class from a WEB-INF/lib jar, inside a <%! … %> block'],
      ['Extra.tag()', 'example/Extra.class', 'class from a workspace-scanned lib jar'],
      ['EclipseThing.tag()', 'example/EclipseThing.class', 'class from .classpath'],
      ['AntThing.tag()', 'example/AntThing.class', 'class from build.xml'],
      ['IdeaThing.tag()', 'example/IdeaThing.class', 'class from .iml + .idea/libraries'],
      ['MavenTool.tag()', 'example/MavenTool.class', 'direct pom.xml dependency from the Maven repository'],
      ['MavenBase.tag()', 'example/MavenBase.class', 'transitive pom.xml dependency']
    ];
    for (const [needle, target, why] of definitions) {
      const pos = positionOf(text, needle, Math.min(1, needle.length - 1));
      const def = firstLocation(await client.request('textDocument/definition', { textDocument: { uri }, position: pos }));
      assert.ok(def, 'definition of ' + needle + ' (' + why + ')');
      assert.strictEqual(def.uri, virtualPathFor(target.replace(/\//g, '.').replace(/\.class$/, '')), why);
    }

    const widgetPos = positionOf(text, 'Widget.create()', 1);
    const widgetHover = await client.request('textDocument/hover', { textDocument: { uri }, position: widgetPos });
    assert.ok(widgetHover && /class example\.Widget/.test(widgetHover.contents.value), 'hover of Widget');

    // Method on a classpath class: hover shows the signature, definition opens the class.
    const bumpPos = positionOf(text, 'w.bump(1)', 2);
    const bumpHover = await client.request('textDocument/hover', { textDocument: { uri }, position: bumpPos });
    assert.ok(bumpHover && /int bump\(int arg0\)/.test(bumpHover.contents.value), 'hover of bump(int)');
    const bumpDef = firstLocation(await client.request('textDocument/definition', { textDocument: { uri }, position: bumpPos }));
    assert.ok(bumpDef && bumpDef.uri === virtualPathFor('example.Widget'), 'definition of bump(int)');

    // The read-only document served for the jspclass: URI.
    const doc = await client.request('workspace/textDocumentContent', { uri: virtualPathFor('example.Greeter') });
    assert.ok(doc && doc.text && /public class Greeter/.test(doc.text) && /greet\(java\.lang\.String arg0\)/.test(doc.text), 'stub document text');

    console.log('classpath tests passed');
  } finally {
    client.close();
  }
}

run().catch(e => {
  console.error(e);
  process.exit(1);
});
