'use strict';

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

class Client {
  constructor(serverPath, args) {
    this.proc = spawn(process.execPath, [serverPath].concat(args || []), { stdio: ['pipe', 'pipe', 'pipe'] });
    this.buf = Buffer.alloc(0);
    this.nextId = 1;
    this.pending = new Map();
    this.messages = [];
    this.proc.stdout.on('data', d => this.onData(d));
    this.proc.stderr.on('data', d => process.stderr.write('[server] ' + d.toString()));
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
      const header = this.buf.slice(0, h).toString('ascii');
      const m = /Content-Length:\s*(\d+)/i.exec(header);
      if (!m) { this.buf = this.buf.slice(h + 4); continue; }
      const len = parseInt(m[1], 10);
      if (this.buf.length < h + 4 + len) break;
      const body = this.buf.slice(h + 4, h + 4 + len).toString('utf8');
      this.buf = this.buf.slice(h + 4 + len);
      let msg;
      try { msg = JSON.parse(body); } catch (_) { continue; }
      this.messages.push(msg);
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
      await new Promise(r => setTimeout(r, 250));
    }
    throw new Error('workspace not ready');
  }

  close() {
    try { this.request('shutdown', null).catch(() => {}); } catch (_) {}
    try { this.notify('exit', null); } catch (_) {}
    setTimeout(() => this.proc.kill(), 300);
  }
}

async function run() {
  const root = process.argv[2] || process.env.JSP_LSP_TEST_ROOT || path.resolve(__dirname, 'fixtures', 'project');
  const jspRel = process.argv[3] || process.env.JSP_LSP_TEST_FILE || 'src/main/webapp/example.jsp';
  const jspPath = path.resolve(root, jspRel);
  if (!fs.existsSync(jspPath)) {
    console.error('JSP not found: ' + jspPath);
    process.exit(1);
  }

  const text = fs.readFileSync(jspPath, 'utf8');
  const serverPath = path.resolve(__dirname, '..', 'server.js');
  const args = ['--stdio', '--root', root, '--cache', path.join(os.tmpdir(), 'openidea-jsp-lsp-test-cache')];
  if (process.env.MAVEN_REPO) args.push('--maven-repo', process.env.MAVEN_REPO);
  if (process.env.JDK_SRC) args.push('--jdk-src', process.env.JDK_SRC);

  const client = new Client(serverPath, args);
  const uri = pathToFileURL(jspPath).href;
  const init = await client.request('initialize', {
    processId: process.pid,
    rootUri: pathToFileURL(root).href,
    capabilities: {},
    workspaceFolders: [{ uri: pathToFileURL(root).href, name: 'project' }],
    initializationOptions: {}
  });
  console.log('initialize:', JSON.stringify(init.capabilities));
  client.notify('initialized', {});
  client.notify('textDocument/didOpen', { textDocument: { uri, languageId: 'jsp', version: 1, text } });
  console.log('ready:', JSON.stringify(await client.waitReady(60000)));

  const lm = new (require('../lib/text').LineMap)(text);
  const firstEl = text.indexOf('${');
  const probe = firstEl >= 0 ? firstEl + 2 : 0;
  const position = lm.positionAt(probe);

  console.log('\n--- document symbols (first 8) ---');
  const syms = await client.request('textDocument/documentSymbol', { textDocument: { uri } });
  console.log((syms || []).slice(0, 8).map(s => `${s.name} [${s.kind}] ${s.range.start.line + 1}`));

  console.log('\n--- document links ---');
  const links = await client.request('textDocument/documentLink', { textDocument: { uri } });
  console.log((links || []).slice(0, 5));

  console.log('\n--- completion at first expression ---');
  const comp = await client.request('textDocument/completion', { textDocument: { uri }, position });
  console.log((comp.items || []).slice(0, 10).map(i => `${i.label} (${i.kind})`));

  console.log('\n--- hover at first expression ---');
  const hover = await client.request('textDocument/hover', { textDocument: { uri }, position });
  console.log(hover && hover.contents ? hover.contents.value : '(none)');

  console.log('\n--- diagnostics ---');
  await new Promise(r => setTimeout(r, 600));
  const diag = client.messages.filter(m => m.method === 'textDocument/publishDiagnostics').pop();
  console.log(diag ? diag.params.diagnostics : 'none');

  const jsCall = text.indexOf('calculateTotal();');
  if (jsCall >= 0) {
    const jsPos = lm.positionAt(jsCall + 2);
    console.log('\n--- JS hover/definition (calculateTotal) ---');
    const jsHover = await client.request('textDocument/hover', { textDocument: { uri }, position: jsPos });
    console.log(jsHover && jsHover.contents ? jsHover.contents.value : '(none)');
    const jsDef = await client.request('textDocument/definition', { textDocument: { uri }, position: jsPos });
    console.log(JSON.stringify(jsDef));
    if (!jsDef || !jsDef[0] || !String(jsDef[0].uri).endsWith('/app.js')) {
      throw new Error('JS definition did not resolve to app.js');
    }
  }

  const classIdx = text.indexOf('class="container');
  if (classIdx >= 0) {
    const cssPos = lm.positionAt(classIdx + 'class="container'.length - 1);
    console.log('\n--- CSS class hover/definition (div.container) ---');
    const cssHover = await client.request('textDocument/hover', { textDocument: { uri }, position: cssPos });
    console.log(cssHover && cssHover.contents ? cssHover.contents.value : '(none)');
    const cssDef = await client.request('textDocument/definition', { textDocument: { uri }, position: cssPos });
    console.log(JSON.stringify(cssDef));
    if (!cssDef || !cssDef[0] || !String(cssDef[0].uri).endsWith('/css/site.css')) {
      throw new Error('CSS class definition did not resolve to css/site.css');
    }
    const cssLinks = await client.request('textDocument/documentLink', { textDocument: { uri } });
    const cssLink = (cssLinks || []).find(l => String(l.target).endsWith('/css/site.css') && l.range.start.line === cssPos.line);
    if (!cssLink) throw new Error('CSS class document link not found');
    console.log('CSS class link:', JSON.stringify(cssLink));
  }

  client.close();
}

run().catch(e => { console.error(e); process.exit(1); });
