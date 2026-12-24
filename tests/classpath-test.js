'use strict';

// Classpath indexing: classes that only exist as bytecode (.class in
// WEB-INF/classes, jars in WEB-INF/lib) resolve for hover, completion and
// definition; definitions open a read-only `jspclass:` signature document.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');
const { parseClassFile } = require('../lib/classfile');
const { ClasspathIndex, findWebappRoots, virtualPathFor } = require('../lib/classpath');
const { LineMap } = require('../lib/text');

const fixture = path.join(__dirname, 'fixtures', 'classpath', 'WebApp');
const classFile = path.join(fixture, 'WEB-INF', 'classes', 'example', 'Greeter.class');
const jsp = path.join(fixture, 'greet.jsp');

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

// ---------------------------------------------------------------- classpath index
{
  const roots = findWebappRoots([fixture]);
  assert.deepStrictEqual(roots.map(r => path.resolve(r)), [path.resolve(fixture)]);
  const cp = new ClasspathIndex({ roots: [fixture] });
  cp.ensureIndex();
  assert.ok(cp.has('example.Greeter'), 'class from WEB-INF/classes');
  assert.ok(cp.has('example.Widget'), 'class from a WEB-INF/lib jar');
  assert.ok(cp.has('example.WidgetUtils'), 'second class from the same jar');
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
    const rootUri = pathToFileURL(fixture).href;
    const init = await client.request('initialize', {
      processId: process.pid,
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: 'classpath-fixture' }],
      capabilities: {},
      initializationOptions: {}
    });
    const schemes = (init.capabilities.workspace.textDocumentContent || {}).schemes || [];
    assert.ok(schemes.includes('jspclass'), 'server advertises the jspclass content scheme');
    client.notify('initialized', {});
    const status = await client.waitReady();
    assert.ok(status.classpath && status.classpath.jars >= 1 && status.classpath.dirClasses >= 1, 'classpath was indexed');

    const text = fs.readFileSync(jsp, 'utf8');
    const uri = pathToFileURL(jsp).href;
    client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'jsp', version: 1, text } });

    // Class in the WEB-INF/classes directory, used in a scriptlet.
    const greeterPos = positionOf(text, 'Greeter greeter', 2);
    const greeterDef = firstLocation(await client.request('textDocument/definition', { textDocument: { uri }, position: greeterPos }));
    assert.ok(greeterDef, 'definition of Greeter');
    assert.strictEqual(greeterDef.uri, virtualPathFor('example.Greeter'));

    // Class in a WEB-INF/lib jar, used inside a <%! … %> declaration block.
    const widgetPos = positionOf(text, 'Widget.create()', 1);
    const widgetDef = firstLocation(await client.request('textDocument/definition', { textDocument: { uri }, position: widgetPos }));
    assert.ok(widgetDef, 'definition of Widget inside a declaration block');
    assert.strictEqual(widgetDef.uri, virtualPathFor('example.Widget'));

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
