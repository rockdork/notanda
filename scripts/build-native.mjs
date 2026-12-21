#!/usr/bin/env node
// Compile native/capture.swift into pro.mira/bin/palaver-capture (macOS host only).
// Usage: node scripts/build-native.mjs [--out <path>]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const src = path.join(root, 'native', 'capture.swift');
const outArgIndex = process.argv.indexOf('--out');
const out = outArgIndex > 0 && process.argv[outArgIndex + 1]
  ? path.resolve(process.argv[outArgIndex + 1])
  : path.join(root, 'pro.mira', 'bin', 'palaver-capture');

if (process.platform !== 'darwin') {
  console.error('build-native: only macOS is supported');
  process.exit(1);
}
fs.mkdirSync(path.dirname(out), { recursive: true });
console.log('swiftc', path.relative(root, src), '->', path.relative(root, out));
execFileSync('swiftc', ['-O', src, '-o', out], { stdio: 'inherit' });
fs.chmodSync(out, 0o755);
const size = fs.statSync(out).size;
console.log(`ok ${Math.round(size / 1024)} KB`);