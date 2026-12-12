'use strict';

const assert = require('assert');
const { parseJsp } = require('../lib/jsp');
const { ZipFile } = require('../lib/zip');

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

console.log('parser tests passed');
