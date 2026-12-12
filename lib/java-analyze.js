'use strict';

const { parseType, isModifier, skipBalanced, PRIMITIVES } = require('./java');
const { Scope, ExprParser, classType, findAstAt, walkAst } = require('./java-expr');

function matchBraces(tokens, start, end) {
  const map = new Map();
  const stack = [];
  for (let i = start; i < end; i++) {
    const t = tokens[i];
    if (t.v === '{') stack.push(i);
    else if (t.v === '}') {
      const open = stack.pop();
      if (open !== undefined) { map.set(open, i); map.set(i, open); }
    }
  }
  return map;
}

function tokenAtOffset(tokens, offset) {
  let lo = 0, hi = tokens.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = tokens[mid];
    if (t.s <= offset) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  if (best < 0) return null;
  const t = tokens[best];
  return offset <= t.e ? t : null;
}

function isBoundaryBefore(tokens, i) {
  if (i <= 0) return true;
  const v = tokens[i - 1].v;
  return ['{', '}', ';', '(', ',', ':', '='].includes(v) || ['return', 'throw', 'case'].includes(v);
}

function resolveDeclType(typeRef, ctx, index) {
  if (!typeRef || !typeRef.name) return { kind: 'unknown', name: '?', args: [], dims: 0 };
  const st = index.resolveTypeRef(typeRef, ctx, null);
  return st;
}

function tryLocalDeclaration(tokens, i, end, ctx, index, braceMap, endOffset) {
  if (!isBoundaryBefore(tokens, i)) return null;
  let j = i;
  const annotations = [];
  while (j < end && (isModifier(tokens[j]) || tokens[j].t === 'comment')) j++;
  while (j < end && tokens[j].v === '@') {
    const a = require('./java').skipAnnotations(tokens, j, end);
    annotations.push(...a.annotations);
    j = a.i;
  }
  while (j < end && isModifier(tokens[j])) j++;
  const ty = parseType(tokens, j, end, '');
  if (!ty.name || ty.next >= end) return null;
  let k = ty.next;
  if (k >= end || tokens[k].t !== 'id') return null;
  if (tokens[k].v === 'class' || tokens[k].v === 'new') return null;
  const nameTok = tokens[k];
  const after = tokens[k + 1];
  if (!after) return null;
  if (!['=', ';', ',', ':', ')', '[', ']'].includes(after.v)) return null;
  if (!ty.name || ty.name === '?') return null;
  if (!PRIMITIVES.has(ty.name) && !/^[A-Z_]/.test(ty.name) && !ty.args.length) {
    const resolved = index.resolveClass(ty.name, ctx);
    if (!resolved) return null;
  }
  let close = null;
  for (let s = i - 1; s >= 0; s--) {
    if (tokens[s].v === '{') { close = braceMap.get(s); if (close === undefined) close = null; break; }
    if (tokens[s].v === '}' && s < i) break;
  }
  const scopeEnd = close !== null && tokens[close] ? tokens[close].e : (endOffset || (tokens[end - 1] ? tokens[end - 1].e : 0));
  const typeStart = tokens[ty.start] ? tokens[ty.start].s : nameTok.s;
  const typeEnd = tokens[Math.max(ty.start, ty.next - 1)] ? tokens[Math.max(ty.start, ty.next - 1)].e : nameTok.s;
  const rule = { kind: 'local', name: nameTok.v, typeRef: ty, type: resolveDeclType(ty, ctx, index), token: nameTok, start: nameTok.s, end: nameTok.e, typeStart, typeEnd, scopeEnd, annotations };
  return { rule, next: k + 1 };
}

function collectDeclarations(tokens, start, end, ctx, index) {
  const braceMap = matchBraces(tokens, start, end);
  const decls = [];
  const endOffset = tokens[end - 1] ? tokens[end - 1].e : 0;
  let i = start;
  while (i < end) {
    const t = tokens[i];
    if (t.v === '{' || t.v === '}' || t.v === ';') { i++; continue; }
    const res = tryLocalDeclaration(tokens, i, end, ctx, index, braceMap, endOffset);
    if (res) {
      decls.push(res.rule);
      i = res.next;
      continue;
    }
    i++;
  }
  return decls;
}

function makeRootEnv(classInfo, method, index, ctx, extra) {
  const root = new Scope(null);
  if (classInfo) {
    root.declare('this', { type: classType(classInfo), decl: classInfo.decl, kind: 'this' });
    const fields = allFields(classInfo, index);
    for (const f of fields) {
      const subst = {};
      const args = [];
      const ps = f.owner.decl.typeParams || [];
      for (let i = 0; i < ps.length; i++) if (args[i]) subst[ps[i]] = args[i];
      root.declare(f.field.name, {
        type: index.resolveTypeRef(f.field.type, index.classContext(f.owner), subst),
        decl: f.field,
        kind: 'field',
        owner: f.owner
      });
    }
  }
  if (method) {
    for (const p of method.params) {
      root.declare(p.name, {
        type: index.resolveTypeRef(p.type, classInfo ? index.classContext(classInfo) : ctx, null),
        decl: p,
        kind: 'param'
      });
    }
  }
  if (extra) {
    for (const [name, entry] of Object.entries(extra)) root.declare(name, entry);
  }
  return root;
}

function allFields(classInfo, index) {
  const out = [];
  const seen = new Set();
  const visit = (cls, depth) => {
    if (!cls || depth > 10 || seen.has(cls.fqn)) return;
    seen.add(cls.fqn);
    for (const f of cls.decl.fields) out.push({ field: f, owner: cls });
    for (const s of index.directSupertypes(cls, {})) visit(s.info, depth + 1);
  };
  visit(classInfo, 0);
  return out;
}

function envAt(root, decls, offset) {
  const scope = new Scope(root);
  const visible = decls.filter(d => d.start <= offset && d.scopeEnd >= offset).sort((a, b) => a.start - b.start);
  for (const d of visible) scope.declare(d.name, { type: d.type, decl: d, kind: 'local' });
  return scope;
}

function parseStatements(tokens, from, to, envFn, ctx, index) {
  const roots = [];
  let i = from;
  const skipWords = new Set(['if', 'for', 'while', 'switch', 'catch', 'synchronized', 'else', 'do', 'try', 'finally', 'case', 'default', 'return', 'throw', 'assert', 'break', 'continue']);
  while (i < to) {
    const t = tokens[i];
    if (t.v === ';' || t.v === '{' || t.v === '}' || t.v === ':') { i++; continue; }
    if (t.t === 'comment' || t.t === 'javadoc') { i++; continue; }
    if (t.v === '@') { const a = require('./java').skipAnnotations(tokens, i, to); i = Math.max(i + 1, a.i); continue; }
    if (skipWords.has(t.v)) { i++; continue; }
    const parser = new ExprParser(tokens, i, to, envFn(t.s), ctx, index);
    let node = null;
    try { const r = parser.parse(); node = r.node; } catch (_) { node = null; }
    if (node && node.e > node.s) roots.push(node);
    if (parser.i > i) i = parser.i;
    else i++;
  }
  return roots;
}

function buildIndex(roots) {
  const nodes = [];
  const visit = (n, parent) => {
    if (!n || typeof n !== 'object') return;
    n.parent = parent;
    nodes.push(n);
    for (const k of ['base', 'callee', 'operand', 'left', 'right', 'cond', 'then', 'else', 'expr', 'index']) visit(n[k], n);
    if (n.args) for (const a of n.args) visit(a, n);
  };
  for (const r of roots) visit(r, null);
  return nodes;
}

function findBestNode(roots, offset) {
  const nodes = buildIndex(roots);
  let best = null, bestSpan = Infinity;
  for (const n of nodes) {
    if (typeof n.s !== 'number' || typeof n.e !== 'number') continue;
    if (n.s <= offset && offset <= n.e) {
      const span = n.e - n.s;
      if (span < bestSpan) { best = n; bestSpan = span; }
    }
  }
  return best;
}

function findEnclosingCall(node) {
  let n = node;
  while (n) {
    if (n.kind === 'call') return n;
    n = n.parent;
  }
  return null;
}

function parseExpressionAt(tokens, start, end, env, ctx, index) {
  const parser = new ExprParser(tokens, start, end, env, ctx, index);
  return parser.parse();
}

module.exports = {
  matchBraces, tokenAtOffset, collectDeclarations, makeRootEnv, envAt,
  parseStatements, findBestNode, findEnclosingCall, parseExpressionAt, allFields
};
