'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { parseCss, parseClassTokens } = require('../lib/css');
const { Workspace } = require('../lib/workspace');
const { LineMap, pathToUri } = require('../lib/text');
const features = require('../lib/features');

function parserTests() {
  const css = [
    '/* .commented { color: red; } */',
    '@import "base.css";',
    '@import url("theme/x.css") screen;',
    '.box, .box:hover, #id .inner.box { margin: 0.5em; content: ".not-a-class"; }',
    '@media (min-width: 0.5em) { .responsive { color: red; } }',
    '.a[data-x=".inside"] .b { background: url("img.png"); }',
    '.nested { .child { color: red; } &.active { color: blue; } }',
    '.hover\\:bg { color: red; }'
  ].join('\n');
  const parsed = parseCss(css);
  const names = parsed.classes.map(c => c.name);
  for (const expected of ['box', 'inner', 'responsive', 'a', 'b', 'child', 'active', 'nested']) {
    assert.ok(names.includes(expected), 'missing selector ' + expected);
  }
  assert.ok(names.includes('hover:bg'), 'CSS escapes should be decoded');
  assert.ok(!names.includes('not-a-class'), 'string contents are not selectors');
  assert.ok(!names.includes('inside'), 'attribute selector values are not selectors');
  assert.deepStrictEqual(parsed.imports, ['base.css', 'theme/x.css']);
  const firstBox = parsed.classes.find(c => c.name === 'box');
  assert.strictEqual(css[firstBox.start], '.');
  assert.strictEqual(css.slice(firstBox.nameStart, firstBox.nameEnd), 'box');
  assert.strictEqual(firstBox.selector, '.box, .box:hover, #id .inner.box');

  assert.deepStrictEqual(parseClassTokens(' bg-blue  weui-header ').map(t => t.name), ['bg-blue', 'weui-header']);
  assert.strictEqual(parseClassTokens('btn ${on}')[0].literal, true);
  assert.strictEqual(parseClassTokens('btn ${on}')[1].literal, false);
}

function navigationTests() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsp-lsp-css-'));
  const write = (rel, text) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text, 'utf8');
  };
  try {
    const siteCss = [
      '.container { width: 100%; }',
      '.bg-blue { background-color: #007bff; }',
      '.container .title { font-weight: bold; }',
      '@media (min-width: 600px) { .wide { display: block; } }',
      '.btn { padding: 4px; }',
      '@import "extra.css";'
    ].join('\n');
    write('WebRoot/css/site.css', siteCss);
    write('WebRoot/css/extra.css', '.imported { color: purple; }\n');
    write('WebRoot/WEB-INF/inc/header.jsp', [
      '<link rel="stylesheet" href="${pageContext.request.contextPath}/css/site.css?v=1">',
      '<style>.fromInclude { color: red; }</style>'
    ].join('\n'));
    write('WebRoot/static/fallback.css', '.not-linked { color: green; }\n');
    const jsp = [
      '<%@ page pageEncoding="UTF-8"%>',
      '<%@ include file="../WEB-INF/inc/header.jsp"%>',
      '<style>.local-class { color: red; }</style>',
      '<div class="container bg-blue wide imported not-linked missing">x</div>',
      '<div class="btn ${active ? \'on\' : \'\'} local-class">y</div>',
      '<span class="fromInclude">z</span>',
      '<link rel="stylesheet" href="<%=basePath%>css/extra.css">'
    ].join('\n');
    write('WebRoot/page/index.jsp', jsp);
    const file = path.join(root, 'WebRoot/page/index.jsp');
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
      const at = jsp.indexOf(needle);
      assert.ok(at >= 0, 'needle not found: ' + needle);
      const idx = at + (delta || 0);
      return features.definition(ws, uri, lm.positionAt(idx)) || [];
    };
    const baseName = l => l[0] && path.basename(decodeURIComponent(new URL(l[0].uri).pathname));

    // Linked CSS (with ${pageContext.request.contextPath} prefix, from an include).
    const container = defAt('class="container', 'class="'.length + 2);
    assert.strictEqual(baseName(container), 'site.css');
    assert.strictEqual(container[0].range.start.line, 0);
    assert.strictEqual(container[0].range.start.character, 1);
    assert.strictEqual(container[0].range.end.character, 10);

    // Second class in the same attribute.
    const bgBlue = defAt('bg-blue', 2);
    assert.strictEqual(baseName(bgBlue), 'site.css');
    assert.strictEqual(bgBlue[0].range.start.line, 1);
    assert.strictEqual(bgBlue[0].range.start.character, 1);
    assert.strictEqual(bgBlue[0].range.end.character, 8);

    // Class selector nested in @media.
    const wide = defAt('wide', 1);
    assert.strictEqual(baseName(wide), 'site.css');
    assert.strictEqual(wide[0].range.start.line, 3);

    // Class from a stylesheet pulled in via @import.
    const imported = defAt('imported', 2);
    assert.strictEqual(baseName(imported), 'extra.css');
    assert.strictEqual(imported[0].range.start.line, 0);

    // Inline <style> in the current JSP.
    const local = defAt(' local-class', 4);
    assert.strictEqual(baseName(local), 'index.jsp');
    assert.strictEqual(local[0].range.start.line, 2);
    assert.strictEqual(jsp.split('\n')[2].slice(local[0].range.start.character, local[0].range.end.character), 'local-class');

    // Inline <style> in a statically included JSP.
    const fromInclude = defAt('fromInclude', 3);
    assert.strictEqual(baseName(fromInclude), 'header.jsp');
    assert.strictEqual(fromInclude[0].range.start.line, 1);

    // Literal token next to an EL expression still resolves.
    const btn = defAt('class="btn', 'class="'.length + 1);
    assert.strictEqual(baseName(btn), 'site.css');
    assert.strictEqual(btn[0].range.start.line, 4);

    // Project-wide fallback for a class not referenced by this page's stylesheets.
    const fallback = defAt('not-linked', 2);
    assert.strictEqual(baseName(fallback), 'fallback.css');
    assert.strictEqual(fallback[0].range.start.line, 0);

    // Missing class gives no definition.
    assert.strictEqual(defAt('missing', 1).length, 0);

    // Clicking the attribute name itself is not a CSS class reference.
    assert.strictEqual(defAt('class="container', 2).length, 0);

    // Hover shows the CSS rule.
    const hover = features.hover(ws, uri, lm.positionAt(jsp.indexOf('bg-blue') + 2));
    assert.ok(hover && hover.contents && /CSS 类/.test(hover.contents.value), 'hover should describe the CSS class');
    assert.ok(/bg-blue/.test(hover.contents.value));
    assert.ok(/site\.css/.test(hover.contents.value));
    assert.ok(/background-color/.test(hover.contents.value), 'hover should include the rule body');

    // Document links make the class token clickable and point at the stylesheet.
    const links = features.documentLinks(ws, uri);
    const bgLink = links.find(l => l.range.start.line === 3 && l.range.start.character === jsp.split('\n')[3].indexOf('bg-blue'));
    assert.ok(bgLink, 'bg-blue should have a document link');
    assert.strictEqual(path.basename(decodeURIComponent(new URL(bgLink.target).pathname)), 'site.css');
    const linkTagLink = links.find(l => l.range.start.line === jsp.split('\n').length - 1 && String(l.target).endsWith('css/extra.css'));
    assert.ok(linkTagLink, '<link href> with <%=basePath%> should be a document link');

    // Changing a stylesheet invalidates the parsed cache and fallback index.
    write('WebRoot/css/site.css', siteCss.replace('.bg-blue', '.bg-blue,\n.bg-blue-renamed'));
    ws.invalidateCss(path.join(root, 'WebRoot/css/site.css'));
    const renamed = defAt('bg-blue', 2);
    assert.strictEqual(baseName(renamed), 'site.css', 'definition should still come from the updated stylesheet');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

parserTests();
navigationTests();
console.log('css tests passed');
