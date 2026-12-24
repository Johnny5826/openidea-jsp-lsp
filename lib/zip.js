'use strict';

const fs = require('fs');
const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

function u16(buf, off) { return buf.readUInt16LE(off); }
function u32(buf, off) { return buf.readUInt32LE(off); }
function u64(buf, off) { return Number(buf.readBigUInt64LE(off)); }

class ZipFile {
  constructor(filePath, entries) {
    this.path = filePath;
    this.entries = entries;
  }

  static open(filePath) {
    const fd = fs.openSync(filePath, 'r');
    try {
      const stat = fs.fstatSync(fd);
      const size = stat.size;
      if (size < 22) throw new Error('not a zip file');
      const tailLen = Math.min(size, 65557);
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, size - tailLen);
      let eocd = -1;
      for (let i = tailLen - 22; i >= 0; i--) {
        if (u32(tail, i) === EOCD_SIG) { eocd = i; break; }
      }
      if (eocd < 0) throw new Error('end of central directory not found');
      let total = u16(tail, eocd + 10);
      let cdSize = u32(tail, eocd + 12);
      let cdOffset = u32(tail, eocd + 16);
      if (total === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
        const locOff = eocd - 20;
        if (locOff >= 0 && u32(tail, locOff) === ZIP64_LOCATOR_SIG) {
          const z64Off = u64(tail, locOff + 8);
          if (z64Off + 56 <= size) {
            const z = Buffer.alloc(56);
            fs.readSync(fd, z, 0, 56, z64Off);
            if (u32(z, 0) === ZIP64_EOCD_SIG) {
              total = u64(z, 32);
              cdSize = u64(z, 40);
              cdOffset = u64(z, 48);
            }
          }
        }
      }
      const head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      const base = head[0] === 0x4a && head[1] === 0x4d ? 4 : 0; // JMOD: 4-byte header before the zip
      if (cdOffset + cdSize + base > size) throw new Error('bad central directory');
      const cd = Buffer.alloc(cdSize);
      fs.readSync(fd, cd, 0, cdSize, cdOffset + base);
      const entries = new Map();
      let p = 0;
      for (let n = 0; n < total && p + 46 <= cd.length; n++) {
        if (u32(cd, p) !== CENTRAL_SIG) break;
        const flags = u16(cd, p + 8);
        const method = u16(cd, p + 10);
        let compSize = u32(cd, p + 20);
        let uncompSize = u32(cd, p + 24);
        const nameLen = u16(cd, p + 28);
        const extraLen = u16(cd, p + 30);
        const commentLen = u16(cd, p + 32);
        let localOffset = u32(cd, p + 42) + base;
        const name = cd.slice(p + 46, p + 46 + nameLen).toString('utf8');
        const extra = cd.slice(p + 46 + nameLen, p + 46 + nameLen + extraLen);
        let e = 0;
        while (e + 4 <= extra.length) {
          const id = u16(extra, e);
          const len = u16(extra, e + 2);
          if (id === 0x0001) {
            let q = e + 4;
            if (uncompSize === 0xffffffff && q + 8 <= e + 4 + len) { uncompSize = u64(extra, q); q += 8; }
            if (compSize === 0xffffffff && q + 8 <= e + 4 + len) { compSize = u64(extra, q); q += 8; }
            if (localOffset === 0xffffffff && q + 8 <= e + 4 + len) { localOffset = u64(extra, q); }
          }
          e += 4 + len;
        }
        entries.set(name, { name, flags, method, compSize, uncompSize, localOffset });
        p += 46 + nameLen + extraLen + commentLen;
      }
      return new ZipFile(filePath, entries);
    } finally {
      fs.closeSync(fd);
    }
  }

  list() { return Array.from(this.entries.keys()); }

  has(name) { return this.entries.has(name); }

  read(name) {
    const entry = this.entries.get(name);
    if (!entry) return null;
    if (entry.flags & 1) throw new Error('encrypted zip entry');
    const fd = fs.openSync(this.path, 'r');
    try {
      const local = Buffer.alloc(30);
      fs.readSync(fd, local, 0, 30, entry.localOffset);
      if (u32(local, 0) !== LOCAL_SIG) throw new Error('bad local header');
      const nameLen = u16(local, 26);
      const extraLen = u16(local, 28);
      const dataOff = entry.localOffset + 30 + nameLen + extraLen;
      const data = Buffer.alloc(entry.compSize);
      fs.readSync(fd, data, 0, entry.compSize, dataOff);
      if (entry.method === 0) return data;
      if (entry.method === 8) return zlib.inflateRawSync(data);
      throw new Error(`unsupported compression method ${entry.method}`);
    } finally {
      fs.closeSync(fd);
    }
  }
}

module.exports = { ZipFile };
