#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { Connection } = require('./lib/lsp');
const { Logger } = require('./lib/logger');
const { Workspace } = require('./lib/workspace');
const { uriToPath, pathToUri } = require('./lib/text');
const features = require('./lib/features');

const VERSION = '0.3.1';

function parseArgs(argv) {
  const opts = { stdio: true };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--stdio') opts.stdio = true;
    else if (a === '--root') opts.root = argv[++i];
    else if (a === '--maven-repo') opts.mavenRepo = argv[++i];
    else if (a === '--jdk-src') opts.jdkSrc = argv[++i];
    else if (a === '--cache') opts.cacheDir = argv[++i];
    else if (a === '--log-file') opts.logFile = argv[++i];
    else if (a === '--log-level') opts.logLevel = argv[++i];
    else if (a === '--classpath') opts.classpath = argv[++i].split(path.delimiter).filter(Boolean);
    else if (a === '--jdk-home') opts.jdkHome = argv[++i];
    else if (a === '--no-classpath-scan') opts.scanWorkspace = false;
    else if (a === '--index-check') opts.indexCheck = argv[++i];
    else if (a === '--status') opts.status = true;
    else if (a === '--version' || a === '-v') opts.version = true;
    else if (a === '--help' || a === '-h') opts.help = true;
  }
  if (!opts.classpath && process.env.JSPLSP_CLASSPATH) {
    opts.classpath = process.env.JSPLSP_CLASSPATH.split(path.delimiter).filter(Boolean);
  }
  return opts;
}

function printHelp() {
  process.stdout.write(`openidea-jsp-lsp ${VERSION}\n\n` +
    'Usage: node server.js --stdio [options]\n\n' +
    '  --root <dir>         Project root (otherwise from LSP initialize)\n' +
    '  --maven-repo <dir>   Local Maven repository (default: OpenIDEA project Maven settings, then ~/.m2)\n' +
    '  --jdk-src <zip>      JDK src.zip for JDK sources\n' +
    '  --jdk-home <dir>     JDK home for jmods / rt.jar (otherwise detected)\n' +
    '  --classpath <dirs>   Extra classpath entries: jars or class dirs, path-separator separated\n' +
    '  --no-classpath-scan  Do not scan the workspace for jars\n' +
    '  --cache <dir>        Cache for extracted external sources\n' +
    '  --log-file <file>    Write logs to a file\n' +
    '  --log-level <level>  error|warn|info|debug|trace\n' +
    '  --index-check <dir>  Parse a project and print index statistics\n' +
    '  --status             Print resolved paths\n');
}

function rootsFromInitialize(params, opts) {
  const roots = [];
  if (opts.root) roots.push(path.resolve(opts.root));
  if (params.workspaceFolders && params.workspaceFolders.length) {
    for (const f of params.workspaceFolders) {
      const p = uriToPath(f.uri);
      if (p) roots.push(path.resolve(p));
    }
  }
  if (!roots.length && params.rootUri) {
    const p = uriToPath(params.rootUri);
    if (p) roots.push(path.resolve(p));
  }
  if (!roots.length && params.rootPath) roots.push(path.resolve(params.rootPath));
  if (!roots.length) roots.push(process.cwd());
  return Array.from(new Set(roots));
}

function main() {
  const opts = parseArgs(process.argv);
  if (opts.version) { process.stdout.write(VERSION + '\n'); return; }
  if (opts.help) { printHelp(); return; }

  const logger = new Logger({ level: opts.logLevel || 'info', file: opts.logFile, stderr: true });
  if (opts.status) {
    process.stdout.write(JSON.stringify({
      version: VERSION,
      cwd: process.cwd(),
      root: opts.root || null,
      mavenRepo: opts.mavenRepo || null,
      jdkSrc: opts.jdkSrc || null,
      cache: opts.cacheDir || null
    }, null, 2) + '\n');
    return;
  }

  if (opts.indexCheck) {
    const ws = new Workspace({
      roots: [path.resolve(opts.indexCheck)],
      logger,
      mavenRepo: opts.mavenRepo,
      jdkSrc: opts.jdkSrc,
      cacheDir: opts.cacheDir,
      classpath: opts.classpath,
      jdkHome: opts.jdkHome,
      scanWorkspace: opts.scanWorkspace
    });
    const t0 = Date.now();
    ws.project.scan();
    let jspCount = 0, jspErrors = 0, elCount = 0;
    const files = ws.allProjectJsp();
    for (const f of files) {
      try {
        const text = ws.readFile(f);
        const analysis = ws.analysisForText(f, text);
        jspCount++;
        elCount += analysis.elRoots.length;
        jspErrors += analysis.doc.errors.filter(e => e.severity === 'error').length;
      } catch (e) {
        logger.warn('jsp check failed', f, e.message);
      }
    }
    try {
      ws.classpath.ensureIndex();
    } catch (_) {}
    process.stdout.write(JSON.stringify({
      ms: Date.now() - t0,
      java: ws.index.stats,
      classpath: ws.classpath.stats,
      mavenRepo: ws.mavenRepo,
      mavenRepoSource: ws.mavenRepoSource,
      attributes: ws.project.attributes.length,
      stringLiterals: ws.project.stringLiterals ? ws.project.stringLiterals.size : 0,
      jsp: { files: jspCount, elExpressions: elCount, syntaxErrors: jspErrors }
    }, null, 2) + '\n');
    return;
  }

  const connection = new Connection(process.stdin, process.stdout, logger);
  let workspace = null;

  connection.onRequest('initialize', async params => {
    const roots = rootsFromInitialize(params, opts);
    const io = params.initializationOptions || {};
    workspace = new Workspace({
      roots,
      logger,
      mavenRepo: io.mavenRepo || opts.mavenRepo,
      jdkSrc: io.jdkSrc || opts.jdkSrc,
      cacheDir: io.cacheDir || opts.cacheDir,
      classpath: io.classpath || opts.classpath,
      jdkHome: io.jdkHome || opts.jdkHome,
      scanWorkspace: io.scanWorkspace !== undefined ? io.scanWorkspace !== false : opts.scanWorkspace !== false
    });
    logger.info('initialize', { roots, pid: process.pid, node: process.version });
    return {
      capabilities: {
        textDocumentSync: 1,
        hoverProvider: true,
        definitionProvider: true,
        completionProvider: { triggerCharacters: ['.', '<', ':', '$', '{', '"', '/', ' '], resolveProvider: false },
        signatureHelpProvider: { triggerCharacters: ['(', ','] },
        documentSymbolProvider: true,
        documentLinkProvider: { resolveProvider: false },
        workspaceSymbolProvider: true,
        foldingRangeProvider: true,
        workspace: {
          workspaceFolders: { supported: true, changeNotifications: true },
          textDocumentContent: { schemes: ['jspclass'] }
        }
      },
      serverInfo: { name: 'openidea-jsp-lsp', version: VERSION }
    };
  });

  connection.onNotification('initialized', async () => {
    if (workspace) workspace.start();
  });

  connection.onNotification('textDocument/didOpen', async params => {
    if (!workspace) return;
    const td = params.textDocument;
    try {
      workspace.openDoc(td.uri, td.text, td.version);
      scheduleDiagnostics(td.uri);
    } catch (e) { logger.error('didOpen failed', e); }
  });

  connection.onNotification('textDocument/didChange', async params => {
    if (!workspace) return;
    const td = params.textDocument;
    const change = params.contentChanges && params.contentChanges[params.contentChanges.length - 1];
    if (!change) return;
    try {
      if (change.range) {
        const old = workspace.getDoc(td.uri);
        if (old) {
          const text = applyIncremental(old.text, change);
          workspace.changeDoc(td.uri, text, td.version);
        }
      } else {
        workspace.changeDoc(td.uri, change.text, td.version);
      }
      scheduleDiagnostics(td.uri);
    } catch (e) { logger.error('didChange failed', e); }
  });

  connection.onNotification('textDocument/didClose', async params => {
    if (!workspace) return;
    try {
      workspace.closeDoc(params.textDocument.uri);
      connection.sendNotification('textDocument/publishDiagnostics', { uri: params.textDocument.uri, diagnostics: [] });
    } catch (_) {}
  });

  connection.onNotification('textDocument/didSave', async () => {});

  connection.onNotification('workspace/didChangeWatchedFiles', async params => {
    if (!workspace) return;
    for (const c of params.changes || []) {
      const p = uriToPath(c.uri);
      if (!p) continue;
      if (/\.java$/i.test(p)) workspace.updateJavaFile(p, c.type);
      else if (/\.(jsp|jspf|tag|tagx)$/i.test(p)) workspace.invalidateAnalyses();
      else if (/\.(css|scss|less|sass)$/i.test(p)) workspace.invalidateCss(p);
    }
  });

  const diagnosticTimers = new Map();
  function scheduleDiagnostics(uri) {
    const old = diagnosticTimers.get(uri);
    if (old) clearTimeout(old);
    const timer = setTimeout(async () => {
      diagnosticTimers.delete(uri);
      if (!workspace) return;
      try {
        await workspace.whenReady();
        const diags = features.diagnostics(workspace, uri);
        connection.sendNotification('textDocument/publishDiagnostics', { uri, diagnostics: diags });
      } catch (e) { logger.debug('diagnostics failed', e.message); }
    }, 220);
    diagnosticTimers.set(uri, timer);
  }

  function requireDoc(params) {
    if (!workspace) return null;
    const uri = params && params.textDocument && params.textDocument.uri;
    return uri ? workspace.getDoc(uri) : null;
  }

  connection.onRequest('textDocument/hover', async params => {
    await ensureReady();
    if (!requireDoc(params)) return null;
    return features.hover(workspace, params.textDocument.uri, params.position) || null;
  });

  connection.onRequest('textDocument/definition', async params => {
    await ensureReady();
    if (!requireDoc(params)) return null;
    const r = features.definition(workspace, params.textDocument.uri, params.position);
    if (!r) return null;
    return Array.isArray(r) ? (r.length ? r : null) : r;
  });

  connection.onRequest('textDocument/completion', async params => {
    await ensureReady();
    if (!requireDoc(params)) return { isIncomplete: false, items: [] };
    return features.completion(workspace, params.textDocument.uri, params.position) || { isIncomplete: false, items: [] };
  });

  connection.onRequest('textDocument/signatureHelp', async params => {
    await ensureReady();
    if (!requireDoc(params)) return null;
    return features.signatureHelp(workspace, params.textDocument.uri, params.position);
  });

  connection.onRequest('textDocument/documentSymbol', async params => {
    await ensureReady();
    if (!requireDoc(params)) return [];
    return features.documentSymbols(workspace, params.textDocument.uri);
  });

  connection.onRequest('textDocument/documentLink', async params => {
    await ensureReady();
    if (!requireDoc(params)) return [];
    return features.documentLinks(workspace, params.textDocument.uri);
  });

  connection.onRequest('textDocument/foldingRange', async params => {
    await ensureReady();
    if (!requireDoc(params)) return [];
    return features.foldingRanges(workspace, params.textDocument.uri);
  });

  connection.onRequest('workspace/symbol', async params => {
    await ensureReady();
    return features.workspaceSymbols(workspace, params.query || '');
  });

  connection.onRequest('workspace/textDocumentContent', async params => {
    if (!params || !params.uri || !workspace) return null;
    const text = workspace.stubForUri(params.uri);
    return text ? { text } : null;
  });

  connection.onRequest('workspace/executeCommand', async params => {
    await ensureReady();
    if (params.command === 'openidea-jsp-lsp.status') {
      try { workspace.classpath.ensureIndex(); } catch (_) {}
      return {
        ready: workspace.ready,
        roots: workspace.roots,
        java: workspace.index.stats,
        classpath: workspace.classpath.stats,
        mavenRepo: workspace.mavenRepo,
        mavenRepoSource: workspace.mavenRepoSource,
        attributes: workspace.project.attributes.length,
        version: VERSION
      };
    }
    return null;
  });

  connection.onRequest('shutdown', async () => null);
  connection.onNotification('exit', async () => { process.exit(0); });

  async function ensureReady() {
    if (!workspace) return;
    await workspace.whenReady();
  }

  process.on('uncaughtException', err => logger.error('uncaught', err));
  process.on('unhandledRejection', err => logger.error('unhandled', err));
  process.stdin.on('end', () => {
    logger.info('stdin closed, exiting');
    setTimeout(() => process.exit(0), 50);
  });
}

function applyIncremental(text, change) {
  const lm = new (require('./lib/text').LineMap)(text);
  const s = lm.offsetAt(change.range.start);
  const e = lm.offsetAt(change.range.end);
  return text.slice(0, s) + change.text + text.slice(e);
}

main();
