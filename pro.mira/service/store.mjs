// Meeting storage: plain folders and files under ~/MeetingMinutes, so the data
// stays readable and portable outside Mira.
//
//   <MEETINGS_DIR>/<id>/
//     meta.json         title, time, duration, status, speaker names
//     audio/            mic.wav / system.wav / mixed.wav / segs/
//     transcript.jsonl  one {start,end,speaker,text} JSON per line
//     transcript.md     human-readable transcript
//     minutes.md        minutes (written by the user or their agent)

import fs from 'node:fs';
import path from 'node:path';
import { MEETINGS_DIR, TRASH_DIR, ensureDir } from './paths.mjs';

const ID_RE = /^\d{8}-\d{6}(?:-[a-z0-9-]{1,40})?$/;

export function isValidId(id) {
  return typeof id === 'string' && ID_RE.test(id);
}

export function meetingDir(id) {
  if (!isValidId(id)) throw Object.assign(new Error(`非法的会议编号：${id}`), { code: 'bad_id' });
  return path.join(MEETINGS_DIR, id);
}

function pad(n, w = 2) {
  return String(n).padStart(w, '0');
}

export function localDateStamp(ms) {
  const d = new Date(ms);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
    id: `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`,
  };
}

export function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${pad(r)} 秒`;
  return `${r} 秒`;
}

export function ensureMeetingsDir() {
  return ensureDir(MEETINGS_DIR);
}

export function createMeeting({ title, source, tracks }) {
  ensureMeetingsDir();
  const now = Date.now();
  let id = localDateStamp(now).id;
  // Two recordings started in the same second: add a suffix.
  let n = 2;
  while (fs.existsSync(path.join(MEETINGS_DIR, id))) id = `${localDateStamp(now).id}-${n++}`;
  const dir = path.join(MEETINGS_DIR, id);
  ensureDir(path.join(dir, 'audio'));
  const meta = {
    id,
    title: (title || '').trim() || `会议 ${localDateStamp(now).date} ${localDateStamp(now).time}`,
    createdAt: now,
    durationSec: 0,
    source,
    tracks,
    status: 'recording',
    error: null,
    speakers: {},
    transcribedAt: null,
    minutesUpdatedAt: null,
  };
  writeMeta(id, meta);
  return { id, dir, meta };
}

export function readMeta(id) {
  const file = path.join(meetingDir(id), 'meta.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error(`会议不存在：${id}`), { code: 'not_found' });
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function writeMeta(id, meta) {
  const dir = meetingDir(id);
  ensureDir(dir);
  const tmp = path.join(dir, 'meta.json.tmp');
  fs.writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`);
  fs.renameSync(tmp, path.join(dir, 'meta.json'));
  return meta;
}

export function patchMeta(id, patch) {
  const meta = readMeta(id);
  const next = { ...meta, ...patch };
  writeMeta(id, next);
  return next;
}

export function readTranscript(id) {
  const file = path.join(meetingDir(id), 'transcript.jsonl');
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (typeof row.text === 'string' && row.text.trim()) out.push(row);
    } catch { /* skip a damaged line rather than lose the rest */ }
  }
  return out;
}

export function speakerLabel(meta, speaker) {
  const named = meta?.speakers?.[speaker];
  if (named && named.trim()) return named.trim();
  const m = /^S(\d+)$/.exec(speaker || '');
  return m ? `发言人 ${m[1]}` : (speaker || '未知说话人');
}

export function formatClock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${pad(m)}:${pad(r)}`;
}

export function transcriptMarkdown(meta, rows) {
  const stamp = localDateStamp(meta.createdAt);
  const lines = [
    `# 转写稿 · ${meta.title}`,
    '',
    `- 日期：${stamp.date} ${stamp.time}`,
    `- 时长：${formatDuration(meta.durationSec)}`,
    `- 说话人：见各行前缀（可在「会议纪要」插件里改名）`,
    '',
  ];
  if (!rows.length) lines.push('（没有识别到语音内容）');
  for (const row of rows) {
    lines.push(`[${formatClock(row.start)}] ${speakerLabel(meta, row.speaker)}：${row.text}`);
  }
  lines.push('');
  return lines.join('\n');
}

export function writeTranscript(id, meta, rows) {
  const dir = meetingDir(id);
  const jsonl = rows.map((r) => JSON.stringify({ start: r.start, end: r.end, speaker: r.speaker, text: r.text })).join('\n');
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), rows.length ? `${jsonl}\n` : '');
  fs.writeFileSync(path.join(dir, 'transcript.md'), transcriptMarkdown(meta, rows));
}

export function readMinutes(id) {
  const file = path.join(meetingDir(id), 'minutes.md');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

export function writeMinutes(id, markdown) {
  const meta = readMeta(id);
  fs.writeFileSync(path.join(meetingDir(id), 'minutes.md'), String(markdown ?? ''));
  meta.minutesUpdatedAt = Date.now();
  writeMeta(id, meta);
  return meta;
}

export function listMeetings() {
  ensureMeetingsDir();
  const items = [];
  for (const name of fs.readdirSync(MEETINGS_DIR)) {
    if (name.startsWith('.') || !isValidId(name)) continue;
    const dir = path.join(MEETINGS_DIR, name);
    let stat;
    try { stat = fs.statSync(dir); } catch { continue; }
    if (!stat.isDirectory()) continue;
    let meta;
    try { meta = readMeta(name); } catch { continue; }
    const hasTranscript = fs.existsSync(path.join(dir, 'transcript.jsonl'));
    const hasMinutes = fs.existsSync(path.join(dir, 'minutes.md')) && fs.statSync(path.join(dir, 'minutes.md')).size > 0;
    items.push({
      id: meta.id || name,
      title: meta.title || name,
      createdAt: meta.createdAt || stat.mtimeMs,
      durationSec: meta.durationSec || 0,
      status: meta.status || (hasTranscript ? 'transcribed' : 'recorded'),
      source: meta.source || null,
      tracks: meta.tracks || [],
      hasTranscript,
      hasMinutes,
    });
  }
  items.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return items;
}

export function getMeeting(id) {
  const meta = readMeta(id);
  const rows = readTranscript(id);
  return {
    meta,
    dir: meetingDir(id),
    transcript: rows,
    transcriptMarkdown: transcriptMarkdown(meta, rows),
    minutes: readMinutes(id),
  };
}

// Move a meeting to <MEETINGS_DIR>/.trash instead of deleting it outright.
export function trashMeeting(id) {
  const dir = meetingDir(id);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`会议不存在：${id}`), { code: 'not_found' });
  ensureDir(TRASH_DIR);
  const dest = path.join(TRASH_DIR, `${id}-${Date.now()}`);
  fs.renameSync(dir, dest);
  return dest;
}