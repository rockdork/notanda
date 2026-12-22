// Recording lifecycle: spawn the capture helper, track state across page reloads
// (and service restarts), finalize the meeting when it stops.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CAPTURE_BIN, STATE_DIR, ensureDir } from './paths.mjs';
import { createMeeting, meetingDir, patchMeta, readMeta } from './store.mjs';
import { wavInfo } from './wav.mjs';

// Plugin packs don't always preserve the executable bit; restore it before spawning.
try {
  if (fs.existsSync(CAPTURE_BIN) && !(fs.statSync(CAPTURE_BIN).mode & 0o111)) fs.chmodSync(CAPTURE_BIN, 0o755);
} catch { /* the permission check reports a missing helper later */ }

const STATE_FILE = path.join(STATE_DIR, 'recording.json');

let active = null; // { meetingId, proc, startedAt, tracks, source, paused, pausedAt, pausedTotal, levels }
let lastLevelEmit = 0;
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
  else if (evt.event === 'level') handlers.level?.(evt);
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
        active = {
          meetingId: id, pid: proc.pid, startedAt, tracks: evt.tracks || tracks, source, proc,
          paused: false, pausedAt: 0, pausedTotal: 0, levels: {},
        };
        writeStateFile({ meetingId: id, pid: proc.pid, startedAt, tracks: evt.tracks || tracks, source, paused: false, pausedAt: 0, pausedTotal: 0 });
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
      level: (evt) => {
        if (!active || active.meetingId !== id || active.paused) return;
        if (evt.track) active.levels[evt.track] = Number(evt.level) || 0;
        const now = Date.now();
        if (now - lastLevelEmit >= 120) { lastLevelEmit = now; emitState(); }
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
      try { if (status.paused) process.kill(status.pid, 'SIGCONT'); } catch { /* gone */ }
      try { process.kill(status.pid, 'SIGTERM'); } catch { /* gone */ }
    }
    return status;
  }
  const { proc, meetingId } = active;
  if (active.paused) { try { proc.kill('SIGCONT'); } catch { /* gone */ } active.paused = false; }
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

function activeElapsed(startedAt, paused, pausedAt, pausedTotal) {
  const end = paused && pausedAt ? pausedAt : Date.now();
  return Math.max(0, (end - startedAt - (pausedTotal || 0)) / 1000);
}

export function pauseRecording() {
  const status = recordingStatus();
  if (!status.active) {
    throw Object.assign(new Error('当前没有在录音'), { code: 'not_recording' });
  }
  if (status.paused) return status;
  try { process.kill(status.pid, 'SIGSTOP'); } catch (err) {
    throw Object.assign(new Error(`暂停失败：${err.message}`), { code: 'pause_failed' });
  }
  const now = Date.now();
  if (active && active.pid === status.pid) {
    active.paused = true; active.pausedAt = now;
    writeStateFile({ meetingId: active.meetingId, pid: active.pid, startedAt: active.startedAt, tracks: active.tracks, source: active.source, paused: true, pausedAt: now, pausedTotal: active.pausedTotal || 0 });
  } else {
    const st = readStateFile() || {};
    writeStateFile({ ...st, paused: true, pausedAt: now, pausedTotal: st.pausedTotal || 0 });
  }
  emitState();
  return recordingStatus();
}

export function resumeRecording() {
  const status = recordingStatus();
  if (!status.active) {
    throw Object.assign(new Error('当前没有在录音'), { code: 'not_recording' });
  }
  if (!status.paused) return status;
  try { process.kill(status.pid, 'SIGCONT'); } catch (err) {
    throw Object.assign(new Error(`继续录音失败：${err.message}`), { code: 'resume_failed' });
  }
  const now = Date.now();
  if (active && active.pid === status.pid) {
    active.pausedTotal = (active.pausedTotal || 0) + Math.max(0, now - (active.pausedAt || now));
    active.paused = false; active.pausedAt = 0;
    writeStateFile({ meetingId: active.meetingId, pid: active.pid, startedAt: active.startedAt, tracks: active.tracks, source: active.source, paused: false, pausedAt: 0, pausedTotal: active.pausedTotal });
  } else {
    const st = readStateFile() || {};
    const total = (st.pausedTotal || 0) + Math.max(0, now - (st.pausedAt || now));
    writeStateFile({ ...st, paused: false, pausedAt: 0, pausedTotal: total });
  }
  emitState();
  return recordingStatus();
}

export function recordingStatus() {
  if (active) {
    const paused = !!active.paused;
    const level = paused ? 0 : Math.max(active.levels?.mic || 0, active.levels?.system || 0);
    return {
      active: true,
      meetingId: active.meetingId,
      pid: active.pid,
      startedAt: active.startedAt,
      elapsedSec: activeElapsed(active.startedAt, paused, active.pausedAt, active.pausedTotal),
      paused,
      level,
      tracks: active.tracks,
      source: active.source,
    };
  }
  const st = readStateFile();
  if (st && pidAlive(st.pid)) {
    const paused = !!st.paused;
    return {
      active: true,
      meetingId: st.meetingId,
      pid: st.pid,
      startedAt: st.startedAt,
      elapsedSec: activeElapsed(st.startedAt, paused, st.pausedAt, st.pausedTotal),
      paused,
      level: 0,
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