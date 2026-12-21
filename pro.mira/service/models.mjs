// Download, verify and unpack the pinned runtime and models.

import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FILES, RUNTIME, TOTAL_DOWNLOAD_BYTES } from './assets.mjs';
import { DOWNLOADS_DIR, MODELS_DIR, RUNTIME_BIN, RUNTIME_DIR, ensureDir } from './paths.mjs';

export function runtimeReady() {
  return fs.existsSync(path.join(RUNTIME_BIN, 'sherpa-onnx-offline'))
    && fs.existsSync(path.join(RUNTIME_BIN, 'sherpa-onnx-offline-speaker-diarization'));
}

export function modelFile(id) {
  const f = FILES.find((x) => x.id === id);
  if (!f) throw new Error(`unknown model ${id}`);
  return path.join(MODELS_DIR, f.dest);
}

function fileReady(f) {
  try {
    const full = path.join(MODELS_DIR, f.dest);
    const want = f.archive ? f.extractedBytes : f.bytes;
    return fs.statSync(full).size === want;
  } catch {
    return false;
  }
}

export function modelsReady() {
  return FILES.every(fileReady);
}

export function assetStatus() {
  const missing = [];
  if (!runtimeReady()) missing.push({ id: RUNTIME.id, label: RUNTIME.label });
  for (const f of FILES) if (!fileReady(f)) missing.push({ id: f.id, label: f.label });
  return {
    runtimeReady: runtimeReady(),
    modelsReady: modelsReady(),
    ready: runtimeReady() && modelsReady(),
    missing,
    totalBytes: TOTAL_DOWNLOAD_BYTES,
  };
}

function sha256File(file) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(1024 * 1024);
  try {
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

// --- downloader -------------------------------------------------------------
// Uses the system curl: it resumes (-C), gives up on a stalled transfer
// (--speed-time) and can go through a local HTTP proxy.
const CURL = '/usr/bin/curl';

function proxyArgs() {
  const env = process.env;
  if (env.MEETING_MINUTES_PROXY) return ['-x', env.MEETING_MINUTES_PROXY];
  if (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy) {
    return []; // curl reads these itself
  }
  // Mira starts plugin services with a minimal env; on macOS the system proxy
  // (Settings › Network › Proxies) is the one the person actually uses.
  try {
    const out = execFileSync('/usr/sbin/scutil', ['--proxy'], { encoding: 'utf8', timeout: 3000 });
    const get = (k) => {
      const m = new RegExp('\\b' + k + '\\s*:\\s*(\\S+)').exec(out);
      return m ? m[1] : null;
    };
    const host = get('HTTPSEnable') === '1' ? get('HTTPSProxy') : (get('HTTPEnable') === '1' ? get('HTTPProxy') : null);
    const port = get('HTTPSEnable') === '1' ? get('HTTPSPort') : get('HTTPPort');
    if (host && port) return ['-x', `http://${host}:${port}`];
  } catch { /* no system proxy; go direct */ }
  return [];
}

// One attempt. Keeps the .part file on a stalled/failed transfer so the next
// attempt (same or another URL) can resume from where it stopped.
function downloadOne(url, dest, expectedBytes, onBytes) {
  return new Promise((resolve, reject) => {
    const tmp = `${dest}.part`;
    let have = 0;
    try { have = fs.statSync(tmp).size; } catch { have = 0; }
    if (expectedBytes && have >= expectedBytes) have = 0;
    const args = ['-f', '-L', '--silent', '--show-error', '--connect-timeout', '20', '--speed-limit', '2000', '--speed-time', '30', '-o', tmp, ...proxyArgs()];
    if (have > 0) args.push('-C', '-');
    args.push(url);
    const child = spawn(CURL, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    let lastTick = 0;
    const timer = setInterval(() => {
      try {
        const size = fs.statSync(tmp).size;
        const now = Date.now();
        if (now - lastTick > 250) { lastTick = now; onBytes(size, expectedBytes); }
      } catch { /* not created yet */ }
    }, 250);
    child.on('error', (err) => { clearInterval(timer); reject(new Error(`无法运行 curl: ${err.message}`)); });
    child.on('close', (code, signal) => {
      clearInterval(timer);
      if (code === 0) {
        try {
          const size = fs.statSync(tmp).size;
          onBytes(size, expectedBytes);
          resolve({ tmp, received: size });
        } catch (err) { reject(err); }
        return;
      }
      if (code === 33 && have > 0) {
        fs.rmSync(tmp, { force: true }); // server ignored our Range: start over next attempt
      }
      const msg = stderr.trim().split('\n').pop() || '';
      reject(new Error(`curl 退出码 ${code ?? signal}${msg ? '：' + msg.slice(0, 160) : ''}`));
    });
  });
}

async function fetchVerified(asset, urls, dest, expectedBytes, expectedSha, onBytes) {
  const errors = [];
  for (const url of urls) {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const { tmp, received } = await downloadOne(url, dest, expectedBytes, onBytes);
        if (expectedBytes && received !== expectedBytes) {
          fs.rmSync(tmp, { force: true });
          throw new Error(`大小不符（得到 ${received}，应为 ${expectedBytes}）`);
        }
        const sha256 = sha256File(tmp);
        if (sha256 !== expectedSha) {
          fs.rmSync(tmp, { force: true });
          throw new Error(`SHA-256 不符（得到 ${sha256.slice(0, 12)}…）`);
        }
        return tmp;
      } catch (err) {
        const label = attempt > 1 ? `${url}（第 ${attempt} 次）` : url;
        errors.push(`${label}: ${err.cause?.code || err.message}`);
      }
    }
  }
  throw new Error(`下载 ${asset.label} 失败：${errors.join('；')}`);
}

// Download whatever is missing. onProgress receives {label, overallPercent, received, total}.
export async function ensureAssets(onProgress = () => {}) {
  ensureDir(DOWNLOADS_DIR);
  ensureDir(MODELS_DIR);
  ensureDir(RUNTIME_DIR);

  // Work out how many bytes are already installed so the overall bar is honest.
  let doneBytes = 0;
  if (runtimeReady()) doneBytes += RUNTIME.bytes;
  for (const f of FILES) if (fileReady(f)) doneBytes += f.bytes;
  const tick = (label, received, total) => {
    const overall = Math.min(100, ((doneBytes + received) / TOTAL_DOWNLOAD_BYTES) * 100);
    onProgress({ label, overallPercent: Math.round(overall), received: doneBytes + received, total: TOTAL_DOWNLOAD_BYTES });
  };

  if (!runtimeReady()) {
    const archive = path.join(DOWNLOADS_DIR, RUNTIME.archive);
    tick(RUNTIME.label, 0, RUNTIME.bytes);
    if (!fs.existsSync(archive) || fs.statSync(archive).size !== RUNTIME.bytes || sha256File(archive) !== RUNTIME.sha256) {
      const tmp = await fetchVerified(RUNTIME, RUNTIME.urls, archive, RUNTIME.bytes, RUNTIME.sha256, (r, t) => tick(RUNTIME.label, r, t));
      fs.renameSync(tmp, archive);
    }
    tick('解压运行时', RUNTIME.bytes, RUNTIME.bytes);
    fs.rmSync(RUNTIME_DIR, { recursive: true, force: true });
    ensureDir(RUNTIME_DIR);
    execFileSync('/usr/bin/tar', ['-xjf', archive, '-C', RUNTIME_DIR, '--strip-components=1'], { stdio: 'ignore' });
    fs.chmodSync(path.join(RUNTIME_BIN, 'sherpa-onnx-offline'), 0o755);
    fs.chmodSync(path.join(RUNTIME_BIN, 'sherpa-onnx-offline-speaker-diarization'), 0o755);
    if (!runtimeReady()) throw new Error('运行时解压后不完整');
    doneBytes += RUNTIME.bytes;
  }

  for (const f of FILES) {
    if (fileReady(f)) continue;
    const full = path.join(MODELS_DIR, f.dest);
    ensureDir(path.dirname(full));
    tick(f.label, 0, f.bytes);
    if (f.archive) {
      const archive = path.join(DOWNLOADS_DIR, f.archive);
      if (!fs.existsSync(archive) || fs.statSync(archive).size !== f.bytes || sha256File(archive) !== f.sha256) {
        const tmp = await fetchVerified(f, f.urls, archive, f.bytes, f.sha256, (r, t) => tick(f.label, r, t));
        fs.renameSync(tmp, archive);
      }
      const tmpDir = path.join(DOWNLOADS_DIR, `extract-${f.id}`);
      fs.rmSync(tmpDir, { recursive: true, force: true });
      ensureDir(tmpDir);
      execFileSync('/usr/bin/tar', ['-xjf', archive, '-C', tmpDir], { stdio: 'ignore' });
      const member = path.join(tmpDir, f.archiveMember);
      if (!fs.existsSync(member)) throw new Error(`压缩包缺少 ${f.archiveMember}`);
      if (f.extractedSha256 && sha256File(member) !== f.extractedSha256) throw new Error('解压出的模型校验失败');
      fs.renameSync(member, full);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } else {
      const tmp = await fetchVerified(f, f.urls, full, f.bytes, f.sha256, (r, t) => tick(f.label, r, t));
      fs.renameSync(tmp, full);
    }
    doneBytes += f.bytes;
    tick(f.label, 0, 0);
  }
  return assetStatus();
}