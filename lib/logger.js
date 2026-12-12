'use strict';

const fs = require('fs');
const path = require('path');

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };

class Logger {
  constructor(options) {
    options = options || {};
    this.level = LEVELS[options.level] !== undefined ? LEVELS[options.level] : LEVELS.info;
    this.file = options.file || null;
    this.stderr = options.stderr !== false;
    if (this.file) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        this.stream = fs.createWriteStream(this.file, { flags: 'a' });
        this.stream.on('error', () => { this.stream = null; });
      } catch (_) {
        this.stream = null;
      }
    }
  }

  _write(level, args) {
    if (LEVELS[level] > this.level) return;
    const msg = args.map(a => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object') {
        try { return JSON.stringify(a); } catch (_) { return String(a); }
      }
      return String(a);
    }).join(' ');
    const line = `[${new Date().toISOString()}] ${level.toUpperCase()} ${msg}`;
    if (this.stream) this.stream.write(line + '\n');
    if (this.stderr) process.stderr.write(line + '\n');
  }

  error(...a) { this._write('error', a); }
  warn(...a) { this._write('warn', a); }
  info(...a) { this._write('info', a); }
  debug(...a) { this._write('debug', a); }
  trace(...a) { this._write('trace', a); }
}

module.exports = { Logger, LEVELS };
