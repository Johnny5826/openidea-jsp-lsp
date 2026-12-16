'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseJsp } = require('../lib/jsp');
const { ZipFile } = require('../lib/zip');
const { Workspace } = require('../lib/workspace');
const { LineMap, pathToUri } = require('../lib/text');
const features = require('../lib/features');
const { findWebappRoot, resolveJsPath } = require('../lib/jsp-analyze');

const sample = `<%@ page language="java" import="java.util.*,com.foo.Bar" pageEncoding="UTF-8"%>
<%@ taglib prefix="c" uri="http://java.sun.com/jsp/jstl/core"%>
<%@ include file="inc.jsp"%>
<% String name = "x"; %>
<html><body>
<c:forEach items="\${list}" var="item"><c:if test="\${item.id > 0}">\${item.name}</c:if></c:forEach>
<script>var base = '<%=name%>';</script>
<jsp:useBean id="bean" class="com.foo.Bar"/>
</body></html>`;

const doc = parseJsp(sample, 'sample.jsp');
assert.strictEqual(doc.pageImports.length, 2);
assert.strictEqual(doc.taglibs.get('c').uri, 'http://java.sun.com/jsp/jstl/core');
assert.strictEqual(doc.includes.length, 1);
assert.ok(doc.javaRegions.length >= 2, 'scriptlet and script-body expression');
assert.ok(doc.elRegions.length >= 3, 'EL in attributes and text');
assert.ok(doc.tags.some(t => t.name === 'c:forEach'));
assert.ok(doc.tags.some(t => t.name === 'jsp:useBean'));
assert.ok(!doc.errors.some(e => e.severity === 'error'), 'no syntax errors');

const zipPath = process.argv[2];
if (zipPath) {
  const zip = ZipFile.open(zipPath);
  assert.ok(zip.list().length > 0);
}

function handlerNavTest() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsp-lsp-nav-'));
  const write = (rel, text) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  };
  try {
    write('WebRoot/jsp/inc/inc.jsp', '<% String basePath = "/"; %>\n<script>\nfunction incFn() {}\n</script>\n');
    write('WebRoot/js/utils.js', 'function ajax() { return 1; }\n');
    write('WebRoot/jsp/js/first.js', 'function dupFn() { return 1; }\n');
    write('WebRoot/jsp/js/second.js', 'function dupFn() { return 2; }\n');
    write('WebRoot/other/lib.js', 'var document = {};\nfunction pageFn() { return 9; }\n');
    const jsp = [
      '<%@ page pageEncoding="UTF-8"%>',
      '<%@ include file="../inc/inc.jsp"%>',
      '<button onclick="pageFn(); ajax(); dupFn(); incFn(); document.title;">go</button>',
      '<a href="javascript:incFn();">x</a>',
      '<script src="<%=basePath%>js/utils.js"></script>',
      '<script src="../js/first.js"></script>',
      '<script src="../js/second.js"></script>',
      '<script>',
      'function pageFn() { return 1; }',
      'dupFn();',
      '</script>'
    ].join('\n');
    // Disk file is CRLF while the editor/LSP document is LF-normalized (as OpenIDEA sends it).
    write('WebRoot/jsp/page/foo.jsp', jsp.replace(/\n/g, '\r\n'));
    const file = path.join(root, 'WebRoot/jsp/page/foo.jsp');
    const ws = new Workspace({
      roots: [root],
      mavenRepo: path.join(root, 'no-m2'),
      logger: { info() {}, warn() {}, debug() {}, error() {} }
    });
    ws.project.scan();
    ws.ready = true;
    const uri = pathToUri(file);
    ws.openDoc(uri, jsp, 1);
    ws.analysisFor(uri);
    const lm = new LineMap(jsp);
    const defAt = (needle, delta) => {
      const idx = jsp.indexOf(needle) + (delta || 0);
      return features.definition(ws, uri, lm.positionAt(idx)) || [];
    };
    const base = l => l[0] && path.basename(decodeURIComponent(new URL(l[0].uri).pathname));
    assert.strictEqual(path.resolve(findWebappRoot(file)), path.resolve(path.join(root, 'WebRoot')));
    assert.ok(resolveJsPath(file, '<%=basePath%>js/utils.js', path.join(root, 'WebRoot')).endsWith('utils.js'));
    assert.strictEqual(base(defAt('onclick="pageFn', 10)), 'foo.jsp');
    assert.strictEqual(defAt('onclick="pageFn', 10)[0].range.start.line, 8);
    assert.strictEqual(base(defAt('ajax();', 1)), 'utils.js');
    assert.strictEqual(base(defAt('incFn();">', 1)), 'inc.jsp');
    assert.strictEqual(base(defAt('javascript:incFn', 12)), 'inc.jsp');
    assert.strictEqual(base(defAt('dupFn();\n</script>', 1)), 'second.js');
    assert.strictEqual(defAt('document.title', 2).length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
handlerNavTest();

console.log('parser tests passed');
