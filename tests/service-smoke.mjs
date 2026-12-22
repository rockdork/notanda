#!/usr/bin/env node
// End-to-end smoke test for the notanda-core service, without Mira.
// Spawns the service over stdio, walks record -> transcribe -> read back.
//
// Usage: node tests/service-smoke.mjs [--play <wav>]
// Env: NOTANDA_DIR / NOTANDA_APP_DIR (defaults to .tmp inside the repo)

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const playArg = process.argv.indexOf('--play');
const playWav = playArg > 0 ? process.argv[playArg + 1] : path.join(root, 'tests', 'fixtures', 'zh.wav');

const tmp = path.join(root, '.tmp', 'smoke');
const meetingsDir = path.join(tmp, 'meetings');
const appDir = path.join(tmp, 'app');
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(meetingsDir, { recursive: true });
fs.mkdirSync(appDir, { recursive: true });

// Seed runtime/models from a local cache when present, so the test needs no network.
function seed(src, dest) {
  if (fs.existsSync(src) && !fs.existsSync(dest)) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(src, dest, { recursive: true });
  }
}
// Prefer the already-installed real app-support assets; fall back to a cache under ../.tmp.
const installed = path.join(os.homedir(), 'Library', 'Application Support', 'Notanda');
seed(path.join(installed, 'runtime', 'bin'), path.join(appDir, 'runtime', 'bin'));
seed(path.join(installed, 'runtime', 'lib'), path.join(appDir, 'runtime', 'lib'));
for (const rel of ['model.int8.onnx', 'tokens.txt', 'campplus.onnx', 'pyannote/model.int8.onnx']) {
  seed(path.join(installed, 'models', rel), path.join(appDir, 'models', rel));
}
const ref = path.join(root, '..', '.tmp');
if (fs.existsSync(path.join(ref, 'ref', 'sherpa'))) {
  const base = path.join(ref, 'ref', 'sherpa', 'sherpa-onnx-v1.12.14-osx-universal2-shared-no-tts');
  seed(path.join(base, 'bin'), path.join(appDir, 'runtime', 'bin'));
  seed(path.join(base, 'lib'), path.join(appDir, 'runtime', 'lib'));
}
const m = path.join(ref, 'models');
seed(path.join(m, 'model.int8.onnx'), path.join(appDir, 'models', 'model.int8.onnx'));
seed(path.join(m, 'tokens.txt'), path.join(appDir, 'models', 'tokens.txt'));
seed(path.join(m, 'campplus.onnx'), path.join(appDir, 'models', 'campplus.onnx'));
seed(path.join(m, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.int8.onnx'), path.join(appDir, 'models', 'pyannote', 'model.int8.onnx'));

const server = spawn(process.execPath, [path.join(root, 'pro.mira', 'service', 'server.mjs')], {
  env: {
    ...process.env,
    PLUGIN_ROOT: root,
    NOTANDA_DIR: meetingsDir,
    NOTANDA_APP_DIR: appDir,
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));

let nextId = 1;
const pending = new Map();
let lastState = null;
const rl = readline.createInterface({ input: server.stdout });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { console.log('[bad line]', line.slice(0, 200)); return; }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
    return;
  }
  if (msg.method === 'meeting/state') {
    lastState = msg.params.state;
    const j = lastState.job;
    if (j) process.stdout.write(`  .. job ${j.kind} ${j.state} ${j.percent}% ${j.message}\n`);
  }
});

function rpc(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

async function call(name, args = {}) {
  const res = await rpc('tools/call', { name, arguments: args });
  const parsed = JSON.parse(res.content[0].text);
  if (!parsed.ok) throw Object.assign(new Error(parsed.error.message), { code: parsed.error.code });
  return parsed.data;
}

async function waitJob() {
  const start = Date.now();
  for (;;) {
    const st = await call('status');
    const j = st.job;
    if (!j || j.state !== 'running') return j;
    if (Date.now() - start > 10 * 60 * 1000) throw new Error('job timeout');
    await new Promise((r) => setTimeout(r, 700));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const init = await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
assert.equal(init.serverInfo.name, 'notanda');
const tools = await rpc('tools/list', {});
assert.ok(tools.tools.length >= 10);

let st = await call('status');
console.log('assets ready:', st.assets.ready, 'permissions:', JSON.stringify(st.permissions));
if (!st.assets.ready) {
  console.log('preparing models...');
  await call('prepare_models');
  const job = await waitJob();
  assert.equal(job.state, 'done', `prepare failed: ${job?.error}`);
  st = await call('status');
  assert.ok(st.assets.ready);
}

console.log('start recording (system audio)...');
const rec = await call('start_recording', { source: 'system' });
console.log('  meeting', rec.meetingId, 'title:', rec.title);
assert.match(rec.title, /^\d{8}录音文件$/, 'default title should be YYYYMMDD录音文件');
await sleep(1200);

console.log('pause / resume...');
await call('pause_recording');
await sleep(400);
const paused1 = await call('status');
assert.equal(paused1.recording.paused, true, 'recording should report paused');
assert.equal(paused1.recording.level, 0, 'level should be zero while paused');
await sleep(700);
const paused2 = await call('status');
assert.ok(Math.abs(paused2.recording.elapsedSec - paused1.recording.elapsedSec) < 0.2, `elapsed should freeze while paused (${paused1.recording.elapsedSec} -> ${paused2.recording.elapsedSec})`);
await call('resume_recording');
await sleep(500);
const resumed = await call('status');
assert.equal(resumed.recording.paused, false, 'recording should report resumed');
assert.ok(resumed.recording.elapsedSec > paused2.recording.elapsedSec + 0.2, `elapsed should advance after resume (${paused2.recording.elapsedSec} -> ${resumed.recording.elapsedSec})`);
assert.ok(typeof resumed.recording.level === 'number' && resumed.recording.level >= 0 && resumed.recording.level <= 1, 'level should be normalized 0..1');
console.log('  paused elapsed', paused1.recording.elapsedSec, '->', paused2.recording.elapsedSec, 'resumed', resumed.recording.elapsedSec);

if (playWav) {
  execFileSync('/usr/bin/afplay', ['-v', '0.6', playWav]);
  await sleep(600);
} else {
  await sleep(1500);
}
const stopped = await call('stop_recording');
console.log('stopped:', JSON.stringify(stopped));
assert.ok(stopped.durationSec > 2, 'duration should be recorded');

console.log('transcribing...');
await call('transcribe', { id: rec.meetingId });
const job = await waitJob();
console.log('job:', job.state, job.message);
assert.equal(job.state, 'done', `transcribe failed: ${job?.error}`);

const meeting = await call('get_meeting', { id: rec.meetingId });
console.log('meta.status:', meeting.meta.status, 'rows:', meeting.transcript.length);
for (const row of meeting.transcript) console.log(`  [${row.start}-${row.end}] ${row.speaker}: ${row.text}`);
assert.ok(fs.existsSync(path.join(meeting.dir, 'transcript.md')));
assert.ok(fs.existsSync(path.join(meeting.dir, 'transcript.jsonl')));

// update title / speaker / minutes / delete
await call('update_meeting', { id: rec.meetingId, title: '冒烟测试（改名）', speakers: { S1: '张三' } });
await call('save_minutes', { id: rec.meetingId, markdown: '# 纪要\n\n- 测试\n' });
const after = await call('get_meeting', { id: rec.meetingId });
assert.equal(after.meta.title, '冒烟测试（改名）');
assert.equal(after.meta.speakers.S1, '张三');
assert.ok(after.minutes.includes('测试'));
assert.ok(after.transcriptMarkdown.includes('张三'));
const list = await call('list_meetings');
assert.equal(list.meetings.length, 1);

if (process.argv.includes('--delete')) {
  const trashed = await call('delete_meeting', { id: rec.meetingId });
  console.log('trashed to', trashed.trashDir);
  const list2 = await call('list_meetings');
  assert.equal(list2.meetings.length, 0);
}

console.log('\nSMOKE OK');
server.stdin.end();
server.kill('SIGTERM');