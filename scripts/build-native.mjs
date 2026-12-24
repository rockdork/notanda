#!/usr/bin/env node
// Compile:
//   native/capture.swift -> pro.mira/bin/notanda-capture  (macOS host only)
//   native/embed.c       -> pro.mira/bin/notanda-embed    (needs the sherpa-onnx runtime downloaded)
// Usage: node scripts/build-native.mjs [--out <dir>]

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const outArgIndex = process.argv.indexOf('--out');
const outDir = outArgIndex > 0 && process.argv[outArgIndex + 1]
  ? path.resolve(process.argv[outArgIndex + 1])
  : path.join(root, 'pro.mira', 'bin');

if (process.platform !== 'darwin') {
  console.error('build-native: only macOS is supported');
  process.exit(1);
}
fs.mkdirSync(outDir, { recursive: true });

const swiftSrc = path.join(root, 'native', 'capture.swift');
const captureOut = path.join(outDir, 'notanda-capture');
console.log('swiftc', path.relative(root, swiftSrc), '->', path.relative(root, captureOut));
execFileSync('swiftc', ['-O', swiftSrc, '-o', captureOut], { stdio: 'inherit' });
fs.chmodSync(captureOut, 0o755);
console.log(`ok ${Math.round(fs.statSync(captureOut).size / 1024)} KB`);

const appSupport = process.env.NOTANDA_APP_DIR
  || path.join(os.homedir(), 'Library', 'Application Support', 'Notanda');
const includeDir = path.join(appSupport, 'runtime', 'include');
const libDir = path.join(appSupport, 'runtime', 'lib');
const cSrc = path.join(root, 'native', 'embed.c');
const embedOut = path.join(outDir, 'notanda-embed');
if (!fs.existsSync(path.join(includeDir, 'sherpa-onnx', 'c-api', 'c-api.h'))) {
  console.error(`build-native: sherpa-onnx 头文件不存在：${includeDir}（先在插件里下载运行时，或用 NOTANDA_APP_DIR 指向已有运行时）`);
  process.exit(1);
}
console.log('clang', path.relative(root, cSrc), '->', path.relative(root, embedOut));
execFileSync('clang', ['-O2', '-I', includeDir, cSrc, '-L', libDir, '-lsherpa-onnx-c-api', '-o', embedOut], { stdio: 'inherit' });
fs.chmodSync(embedOut, 0o755);
console.log(`ok ${Math.round(fs.statSync(embedOut).size / 1024)} KB`);