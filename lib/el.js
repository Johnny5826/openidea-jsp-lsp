'use strict';

const { classType } = require('./java-expr');

const WORD_OPS = {
  and: '&&', or: '||', not: '!', eq: '==', ne: '!=', lt: '<', gt: '>', le: '<=', ge: '>=',
  div: '/', mod: '%'
};

function tokenizeEl(text, from, to) {
  if (from === undefined) from = 0;
  if (to === undefined) to = text.length;
  const tokens = [];
  let i = from;
  while (i < to) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    const start = i;
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      let value = '';
      while (i < to && text[i] !== q) {
        if (text[i] === '\\' && i + 1 < to) { value += text[i + 1]; i += 2; }
        else { value += text[i]; i++; }
      }
      i = Math.min(to, i + 1);
      tokens.push({ t: 'str', v: text.slice(start, i), value, s: start, e: i });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) {
      i++;
      while (i < to && /[0-9.eE+\-]/.test(text[i])) i++;
      tokens.push({ t: 'num', v: text.slice(start, i), s: start, e: i });
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      i++;
      while (i < to && /[A-Za-z0-9_$]/.test(text[i])) i++;
      const v = text.slice(start, i);
      tokens.push({ t: 'id', v, s: start, e: i });
      continue;
    }
    const ops = ['==', '!=', '<=', '>=', '&&', '||', '->', '!', '<', '>', '=', '+', '-', '*', '/', '%', '?', ':', '.', ',', '(', ')', '[', ']'];
    let op = null;
    for (const o of ops) if (text.startsWith(o, i)) { op = o; break; }
    if (!op) op = ch;
    i += op.length;
    tokens.push({ t: 'op', v: op, s: start, e: i });
  }
  return tokens;
}

class ElParser {
  constructor(tokens, start, end, resolver, options) {
    this.tokens = tokens;
    this.i = start;
    this.end = end;
    this.resolver = resolver;
    this.options = options || {};
  }

  peek(k) { const i = this.i + (k || 0); return i < this.end ? this.tokens[i] : null; }
  next() { return this.i < this.end ? this.tokens[this.i++] : null; }

  parse() { return this.parseExpression(0); }

  parseExpression(minPrec) {
    let left = this.parseUnary();
    while (true) {
      const t = this.peek();
      if (!t) break;
      if (t.v === '?') {
        this.i++;
        const thenNode = this.parseExpression(0);
        if (this.peek() && this.peek().v === ':') this.i++;
        const elseNode = this.parseExpression(0);
        left = { kind: 'ternary', cond: left, then: thenNode, else: elseNode, type: typeOf(thenNode, elseNode), s: left.s, e: elseNode ? elseNode.e : (thenNode ? thenNode.e : left.e) };
        continue;
      }
      const op = WORD_OPS[t.v] || t.v;
      const prec = precedence(op);
      if (prec < minPrec || prec === 0) break;
      this.i++;
      const right = this.parseExpression(prec + 1);
      left = { kind: 'binary', op: t.v, opNorm: op, left, right, type: binaryType(op, left ? left.type : null, right ? right.type : null), s: left ? left.s : t.s, e: right ? right.e : t.e };
    }
    return left;
  }

  parseUnary() {
    const t = this.peek();
    if (!t) return { kind: 'unknown', type: null, s: 0, e: 0 };
    if (t.v === '!' || t.v === 'not' || t.v === 'empty' || t.v === '-' || t.v === '+') {
      this.i++;
      const operand = this.parseUnary();
      const bool = { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
      return { kind: 'unary', op: t.v, operand, type: (t.v === '!' || t.v === 'not' || t.v === 'empty') ? bool : (operand ? operand.type : null), s: t.s, e: operand ? operand.e : t.e };
    }
    return this.parsePostfix();
  }

  parsePostfix() {
    let node = this.parsePrimary();
    while (this.i < this.end) {
      const t = this.peek();
      if (!t) break;
      if (t.v === '.') {
        this.i++;
        const nt = this.peek();
        if (!nt || nt.t !== 'id') break;
        this.i++;
        node = this.resolver.property(node, nt.v, node ? node.s : nt.s, nt.e, nt.s, nt.e);
        continue;
      }
      if (t.v === '[') {
        this.i++;
        const idx = this.parseExpression(0);
        if (this.peek() && this.peek().v === ']') this.i++;
        node = this.resolver.index(node, idx, node ? node.s : t.s, this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e);
        continue;
      }
      if (t.v === '(') {
        this.i++;
        const args = [];
        while (this.i < this.end) {
          if (this.peek() && this.peek().v === ')') { this.i++; break; }
          args.push(this.parseExpression(0));
          if (this.peek() && this.peek().v === ',') { this.i++; continue; }
          if (this.peek() && this.peek().v === ')') { this.i++; break; }
          break;
        }
        node = this.resolver.call(node, args, node ? node.s : t.s, this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e);
        continue;
      }
      break;
    }
    return node;
  }

  parsePrimary() {
    const t = this.peek();
    if (!t) return { kind: 'unknown', type: null, s: 0, e: 0 };
    if (t.v === '(') {
      this.i++;
      const inner = this.parseExpression(0);
      if (this.peek() && this.peek().v === ')') this.i++;
      return { kind: 'paren', expr: inner, type: inner ? inner.type : null, s: t.s, e: this.tokens[this.i - 1] ? this.tokens[this.i - 1].e : t.e };
    }
    if (t.t === 'str') {
      this.i++;
      return { kind: 'literal', value: t.value, type: { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.t === 'num') {
      this.i++;
      const isFloat = /[.eE]/.test(t.v);
      return { kind: 'literal', value: t.v, type: { kind: 'primitive', primitiveName: isFloat ? 'double' : 'long', name: isFloat ? 'double' : 'long', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.v === 'true' || t.v === 'false') {
      this.i++;
      return { kind: 'literal', value: t.v, type: { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.v === 'null') {
      this.i++;
      return { kind: 'literal', value: null, type: { kind: 'unknown', name: 'null', args: [], dims: 0 }, s: t.s, e: t.e };
    }
    if (t.t === 'id') {
      this.i++;
      if (this.peek() && this.peek().v === ':') {
        this.i++;
        const fn = this.peek();
        if (fn && fn.t === 'id') {
          this.i++;
          return this.resolver.functionRef(t.v, fn.v, t.s, fn.e);
        }
      }
      return this.resolver.name(t.v, t.s, t.e);
    }
    this.i++;
    return { kind: 'unknown', value: t.v, type: null, s: t.s, e: t.e };
  }
}

function precedence(op) {
  switch (op) {
    case '||': return 1;
    case '&&': return 2;
    case '==': case '!=': case '<': case '>': case '<=': case '>=': return 3;
    case '+': case '-': return 4;
    case '*': case '/': case '%': return 5;
    default: return 0;
  }
}

function typeOf(a, b) {
  if (a && a.type && a.type.kind !== 'unknown') return a.type;
  if (b && b.type && b.type.kind !== 'unknown') return b.type;
  return a ? a.type : (b ? b.type : null);
}

function isStr(t) {
  return !!(t && t.kind === 'class' && (t.name === 'String' || t.name === 'CharSequence'));
}

function binaryType(op, a, b) {
  const bool = { kind: 'primitive', primitiveName: 'boolean', name: 'boolean', args: [], dims: 0 };
  if (['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(op)) return bool;
  if (['+', '-', '*', '/', '%'].includes(op)) {
    if (op === '+' && (isStr(a) || isStr(b))) return { kind: 'class', name: 'String', fqn: 'java.lang.String', args: [], dims: 0 };
    return { kind: 'primitive', primitiveName: 'double', name: 'double', args: [], dims: 0 };
  }
  return typeOf({ type: a }, { type: b });
}

function findElNodeAt(roots, offset) {
  let best = null, bestSpan = Infinity;
  const visit = n => {
    if (!n || typeof n !== 'object') return;
    if (typeof n.s === 'number' && typeof n.e === 'number' && n.s <= offset && offset <= n.e) {
      const span = n.e - n.s;
      if (span < bestSpan) { best = n; bestSpan = span; }
      for (const k of ['base', 'callee', 'operand', 'left', 'right', 'cond', 'then', 'else', 'expr', 'index']) visit(n[k]);
      if (n.args) for (const a of n.args) visit(a);
    }
  };
  for (const r of roots) visit(r);
  return best;
}

module.exports = { tokenizeEl, ElParser, findElNodeAt, precedence };
