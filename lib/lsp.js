'use strict';

const { Logger } = require('./logger');

class Connection {
  constructor(stdin, stdout, logger) {
    this.stdin = stdin;
    this.stdout = stdout;
    this.logger = logger || new Logger({ stderr: false });
    this.buffer = Buffer.alloc(0);
    this.requestHandlers = new Map();
    this.notificationHandlers = new Map();
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.stdin.on('data', chunk => this._onData(chunk));
    this.stdin.on('end', () => { this.closed = true; this._onEnd(); });
    this.stdin.on('error', err => this.logger.error('stdin error', err));
  }

  onRequest(method, fn) { this.requestHandlers.set(method, fn); }
  onNotification(method, fn) { this.notificationHandlers.set(method, fn); }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const headerEnd = this.buffer.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const header = this.buffer.slice(0, headerEnd).toString('ascii');
      const m = /(?:^|\r\n)Content-Length:\s*(\d+)/i.exec(header);
      if (!m) {
        this.buffer = this.buffer.slice(headerEnd + 4);
        continue;
      }
      const length = parseInt(m[1], 10);
      const bodyStart = headerEnd + 4;
      if (this.buffer.length < bodyStart + length) break;
      const body = this.buffer.slice(bodyStart, bodyStart + length).toString('utf8');
      this.buffer = this.buffer.slice(bodyStart + length);
      let msg;
      try { msg = JSON.parse(body); } catch (e) {
        this.logger.error('bad JSON body', e.message);
        continue;
      }
      this._dispatch(msg);
    }
  }

  _dispatch(msg) {
    if (msg.id !== undefined && msg.method) {
      this._handleRequest(msg);
    } else if (msg.id !== undefined && !msg.method) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(Object.assign(new Error(msg.error.message || 'LSP error'), { code: msg.error.code, data: msg.error.data }));
        else p.resolve(msg.result);
      }
    } else if (msg.method) {
      this._handleNotification(msg);
    }
  }

  async _handleRequest(msg) {
    const fn = this.requestHandlers.get(msg.method);
    if (!fn) {
      this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method not found: ${msg.method}` } });
      return;
    }
    try {
      const result = await fn(msg.params || {}, msg);
      if (result !== undefined) this._send({ jsonrpc: '2.0', id: msg.id, result });
      else this._send({ jsonrpc: '2.0', id: msg.id, result: null });
    } catch (e) {
      this.logger.error(`request ${msg.method} failed`, e);
      if (e && e.code && e.code !== -32603) {
        this._send({ jsonrpc: '2.0', id: msg.id, error: { code: e.code, message: String(e.message || e) } });
      } else {
        this._send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String(e && e.message || e) } });
      }
    }
  }

  async _handleNotification(msg) {
    const fn = this.notificationHandlers.get(msg.method);
    if (!fn) return;
    try { await fn(msg.params || {}, msg); }
    catch (e) { this.logger.error(`notification ${msg.method} failed`, e); }
  }

  sendRequest(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this._send({ jsonrpc: '2.0', id, method, params });
    });
  }

  sendNotification(method, params) {
    this._send({ jsonrpc: '2.0', method, params });
  }

  _send(obj) {
    if (this.closed) return;
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    try {
      this.stdout.write(Buffer.concat([header, body]));
    } catch (e) {
      this.logger.error('stdout write failed', e);
    }
  }

  _onEnd() {
    for (const [, p] of this.pending) p.reject(new Error('connection closed'));
    this.pending.clear();
  }
}

function responseError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

module.exports = { Connection, responseError };
