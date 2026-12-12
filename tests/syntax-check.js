'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
const files = [];
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['node_modules', '.git', '.cache', '.cache2', 'dist'].includes(e.name)) continue;
      walk(p);
    } else if (e.isFile() && p.endsWith('.js')) {
      files.push(p);
    }
  }
}
walk(root);
for (const f of files) execFileSync(process.execPath, ['--check', f], { stdio: 'inherit' });
console.log(`syntax ok (${files.length} files)`);
