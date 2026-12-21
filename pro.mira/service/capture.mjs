// Recording lifecycle: spawn the capture helper, track state across page reloads
// (and service restarts), finalize the meeting when it stops.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CAPTURE_BIN, STATE_DIR, ensureDir } from './paths.mjs';
import { createMeeting, meetingDir, patchMeta, readMeta } from './store.mjs';
import { wavInfo } from './wav.mjs';

const STATE_FILE = path.join(STATE_DIR, 'recording.json');

let active = null; // { meetingId, proc, startedAt, tracks, source, finished: Promise }
let emitState = () => {};

export function setRecorderNotifier(fn) {
  emitState = fn;
}

function readStateFile() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeStateFile(state) {
  ensureDir(STATE_DIR);
  if (!state) {
    fs.rmSync(STATE_FILE, { force: true });
    return;
  }
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function audioDuration(id, tracks) {
  let max = 0;
  const found = [];
  for (const t of tracks || ['mic', 'system']) {
    const file = path.join(meetingDir(id), 'audio', `${t}.wav`);
    try {
      const info = wavInfo(file);
      if (info.dataBytes > 44) {
        found.push(t);
        max = Math.max(max, info.durationSec);
      }
    } catch { /* missing track */ }
  }
  return { durationSec: Math.round(max * 10) / 10, tracks: found };
}

function finalizeMeeting(id, tracks) {
  let meta;
  try { meta = readMeta(id); } catch { return; }
  if (meta.status !== 'recording') return;
  const { durationSec, tracks: found } = audioDuration(id, tracks);
  if (durationSec <= 0) {
    patchMeta(id, { status: 'failed', error: '没有录到音频', tracks: [] });
  } else {
    patchMeta(id, { status: 'recorded', durationSec, tracks: found, error: null });
  }
  writeStateFile(null);
  emitState();
}

function parseHelperLine(line, handlers) {
  let evt;
  try { evt = JSON.parse(line); } catch { return; }
  if (!evt || typeof evt !== 'object') return;
  if (evt.event === 'started') handlers.started?.(evt);
  else if (evt.event === 'error') handlers.error?.(evt);
  else if (evt.event === 'stopped') handlers.stopped?.(evt);
  else if (evt.event === 'warning') handlers.warning?.(evt);
}

export async function startRecording({ title, source = 'both' } = {}) {
  if (!['both', 'mic', 'system'].includes(source)) {
    throw Object.assign(new Error(`不支持的录音来源：${source}`), { code: 'bad_source' });
  }
  const existing = recordingStatus();
  if (existing.active) {
    throw Object.assign(new Error('已有录音正在进行，请先停止'), { code: 'recording_active' });
  }
  if (!fs.existsSync(CAPTURE_BIN)) {
    throw Object.assign(new Error(`采集组件缺失：${CAPTURE_BIN}`), { code: 'capture_missing' });
  }
  const tracks = source === 'both' ? ['mic', 'system'] : [source];
  const { id, dir } = createMeeting({ title, source, tracks });
  const audioDir = path.join(dir, 'audio');
  const proc = spawn(CAPTURE_BIN, ['--out', audioDir, '--tracks', tracks.join(','), '--watch-stdin'], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const startedAt = Date.now();
  let startedResolve;
  let startedReject;
  const started = new Promise((resolve, reject) => { startedResolve = resolve; startedReject = reject; });
  let settled = false;
  let stderrTail = '';

  const finish = (result) => {
    if (settled) return;
    settled = true;
    if (result.error) startedReject(result.error);
    else startedResolve(result);
  };

  const rl = readline.createInterface({ input: proc.stdout });
  rl.on('line', (line) => {
    parseHelperLine(line, {
      started: (evt) => {
        active = { meetingId: id, pid: proc.pid, startedAt, tracks: evt.tracks || tracks, source, proc };
        writeStateFile({ meetingId: id, pid: proc.pid, startedAt, tracks: evt.tracks || tracks, source });
        emitState();
        finish({ meetingId: id, tracks: evt.tracks || tracks, startedAt });
      },
      error: (evt) => {
        const err = Object.assign(new Error(evt.message || '录音启动失败'), { code: evt.code || 'capture_error' });
        finish({ error: err });
      },
      warning: (evt) => {
        stderrTail += `[warn ${evt.code}] ${evt.message}\n`;
      },
    });
  });
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-4000); });

  proc.on('error', (err) => {
    finish({ error: Object.assign(new Error(`采集组件无法启动：${err.message}`), { code: 'capture_spawn' }) });
  });

  proc.on('exit', (code) => {
    rl.close();
    if (!settled) {
      // Exited before reporting "started".
      const msg = stderrTail.trim().split('\n').slice(-2).join(' ') || `exit ${code}`;
      finish({ error: Object.assign(new Error(`录音启动失败：${msg}`), { code: 'capture_exit' }) });
    }
    if (active && active.meetingId === id) active = null;
    // If the helper failed to start, mark the meeting failed; otherwise finalize it.
    try {
      const meta = readMeta(id);
      if (meta.status === 'recording') {
        if (code === 0) finalizeMeeting(id, tracks);
        else {
          const { durationSec, tracks: found } = audioDuration(id, tracks);
          if (durationSec > 0) patchMeta(id, { status: 'recorded', durationSec, tracks: found });
          else patchMeta(id, { status: 'failed', error: `录音意外结束（exit ${code}）${stderrTail ? `：${stderrTail.trim().split('\n').slice(-1)[0]}` : ''}`, tracks: [] });
          writeStateFile(null);
        }
      }
    } catch { /* meeting dir gone */ }
    emitState();
  });

  // Wait for "started" (or an error) with a generous timeout.
  const timeout = new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 20000));
  const outcome = await Promise.race([started, timeout]);
  if (outcome.timeout) {
    try { proc.kill('SIGTERM'); } catch { /* ignore */ }
    patchMeta(id, { status: 'failed', error: '录音启动超时' });
    writeStateFile(null);
    throw Object.assign(new Error('录音启动超时（20 秒内没有收到采集组件的回应）'), { code: 'capture_timeout' });
  }
  if (outcome.error) {
    patchMeta(id, { status: 'failed', error: outcome.error.message });
    writeStateFile(null);
    emitState();
    throw outcome.error;
  }
  return { meetingId: id, title: readMeta(id).title, tracks: outcome.tracks, startedAt };
}

export async function stopRecording() {
  const status = recordingStatus();
  if (!status.active) {
    // Nothing running in this process; still try the pid from disk.
    if (status.meetingId && status.pid) {
      try { process.kill(status.pid, 'SIGTERM'); } catch { /* gone */ }
    }
    return status;
  }
  const { proc, meetingId } = active;
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    proc.once('exit', finish);
    try { proc.kill('SIGTERM'); } catch { finish(); }
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 6000).unref();
    setTimeout(finish, 8000).unref();
  });
  let meta = null;
  try { meta = readMeta(meetingId); } catch { /* ignore */ }
  return { active: false, meetingId, durationSec: meta?.durationSec ?? 0, status: meta?.status ?? 'unknown' };
}

export function recordingStatus() {
  if (active) {
    return {
      active: true,
      meetingId: active.meetingId,
      pid: active.pid,
      startedAt: active.startedAt,
      elapsedSec: Math.max(0, (Date.now() - active.startedAt) / 1000),
      tracks: active.tracks,
      source: active.source,
    };
  }
  const st = readStateFile();
  if (st && pidAlive(st.pid)) {
    return {
      active: true,
      meetingId: st.meetingId,
      pid: st.pid,
      startedAt: st.startedAt,
      elapsedSec: Math.max(0, (Date.now() - st.startedAt) / 1000),
      tracks: st.tracks || [],
      source: st.source || null,
    };
  }
  if (st) {
    // Stale state: the helper is gone but the meeting was never finalized.
    finalizeMeeting(st.meetingId, st.tracks);
    return { active: false, meetingId: st.meetingId };
  }
  return { active: false };
}

// On service start: if the helper is still alive from a previous service process,
// leave its state alone (it will finish or be adopted); status keeps reporting it.
export function initRecorder() {
  const st = readStateFile();
  if (st && !pidAlive(st.pid)) {
    finalizeMeeting(st.meetingId, st.tracks);
  }
}