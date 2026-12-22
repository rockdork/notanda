// Import existing audio files as meetings: the page uploads base64 chunks
// through the local MCP bridge, then macOS afconvert turns the file into the
// 16 kHz mono PCM16 WAV that the local transcription pipeline expects.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureDir } from './paths.mjs';
import { createMeeting, meetingDir, patchMeta, readMeta, trashMeeting } from './store.mjs';
import { rewrapPcm16, wavInfo } from './wav.mjs';

export const IMPORT_EXTS = new Set(['wav', 'm4a', 'mp3', 'aac', 'aiff', 'aif', 'caf', 'flac', 'alac', 'mp4', 'mov', 'm4v']);
export const IMPORT_CHUNK_BYTES = 256 * 1024;
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024 * 1024;

function bad(code, message) {
  return Object.assign(new Error(message), { code });
}

function defaultTitle(filename) {
  const base = path.basename(String(filename || ''));
  const ext = path.extname(base);
  const stem = (ext ? base.slice(0, -ext.length) : base).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return stem.slice(0, 120) || '导入的录音';
}

export function beginImport({ filename, size, mime, title } = {}) {
  const name = path.basename(String(filename || '').trim());
  const ext = path.extname(name).slice(1).toLowerCase();
  if (!name || !ext) throw bad('bad_format', '请选择音频文件');
  if (!IMPORT_EXTS.has(ext)) {
    throw bad('bad_format', `不支持的音频格式：.${ext}。支持 WAV、M4A、MP3、AAC、FLAC、AIFF、MP4/MOV 等`);
  }
  const bytes = Number(size);
  if (!Number.isFinite(bytes) || bytes <= 0) throw bad('empty_file', '音频文件是空的');
  if (bytes > IMPORT_MAX_BYTES) throw bad('too_large', '音频文件不能超过 2 GB');
  const meeting = createMeeting({ title: (title || '').trim() || defaultTitle(name), source: 'import', tracks: ['import'] });
  const meta = patchMeta(meeting.id, {
    status: 'importing',
    error: null,
    import: { filename: name, ext, size: Math.floor(bytes), mime: String(mime || '') },
  });
  return { id: meeting.id, title: meta.title, chunkSize: IMPORT_CHUNK_BYTES, size: meta.import.size };
}

function uploadPath(id) {
  return path.join(meetingDir(id), 'audio', '.upload');
}

function assertImporting(id) {
  const meta = readMeta(id);
  if (meta.status !== 'importing' || !meta.import) throw bad('not_importing', '这个导入任务已经结束或不存在');
  return meta;
}

export function writeImportChunk({ id, offset, base64 } = {}) {
  const meta = assertImporting(id);
  const file = uploadPath(id);
  const start = Number(offset);
  if (!Number.isInteger(start) || start < 0) throw bad('bad_offset', '导入位置无效');
  const cur = fs.existsSync(file) ? fs.statSync(file).size : 0;
  if (start !== cur) throw bad('bad_offset', `导入片段顺序不对（期望 ${cur}，收到 ${start}）`);
  if (typeof base64 !== 'string' || !base64) throw bad('bad_chunk', '导入内容为空');
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length) throw bad('bad_chunk', '导入内容无法解码');
  if (cur + buf.length > meta.import.size) throw bad('too_large', '导入内容超过文件大小');
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, buf);
  const received = cur + buf.length;
  return { received, size: meta.import.size, done: received >= meta.import.size };
}

function afconvertToWav(src, dest) {
  return new Promise((resolve) => {
    execFile('/usr/bin/afconvert', [src, '-f', 'WAVE', '-d', 'LEI16@16000', '-c', '1', dest], { timeout: 5 * 60 * 1000 }, (err, _stdout, stderr) => {
      resolve({ ok: !err && fs.existsSync(dest) && fs.statSync(dest).size > 44, error: err ? String(stderr || err.message || '').trim().split('\n').slice(-1)[0] : '' });
    });
  });
}

export async function finishImport({ id } = {}) {
  const meta = assertImporting(id);
  const dir = meetingDir(id);
  const audioDir = path.join(dir, 'audio');
  const upload = uploadPath(id);
  if (!fs.existsSync(upload)) throw bad('incomplete_upload', '还没有上传音频内容');
  const got = fs.statSync(upload).size;
  if (got !== meta.import.size) throw bad('incomplete_upload', `音频上传不完整（${got}/${meta.import.size} 字节）`);

  const ext = meta.import.ext;
  const source = path.join(audioDir, `source.${ext}`);
  fs.renameSync(upload, source);
  const mixed = path.join(audioDir, 'mixed.wav');
  const tmp = path.join(audioDir, '.import-mixed.wav');
  const normalized = path.join(audioDir, '.import-normalized.wav');
  try {
    const conv = await afconvertToWav(source, tmp);
    if (!conv.ok) throw bad('convert_failed', `无法转换这个音频文件${conv.error ? `：${conv.error}` : ''}。请换用 WAV / M4A / MP3 / FLAC 再试`);
    let info;
    try {
      info = rewrapPcm16(wavInfo(tmp), normalized);
    } catch (err) {
      throw bad('convert_failed', `转换后的音频无法读取：${err.message}`);
    }
    if (info.durationSec < 0.2) throw bad('audio_too_short', '音频太短，至少需要 1 秒');
    fs.renameSync(normalized, mixed);
    const next = patchMeta(id, {
      status: 'recorded',
      error: null,
      durationSec: Math.round(info.durationSec * 10) / 10,
      source: 'import',
      tracks: ['import'],
      importedAt: Date.now(),
      originalName: meta.import.filename,
      import: null,
    });
    return { id, meta: next, durationSec: next.durationSec };
  } catch (err) {
    for (const f of [tmp, normalized]) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } }
    try { trashMeeting(id); } catch { /* ignore */ }
    throw err;
  }
}

export function cancelImport({ id } = {}) {
  assertImporting(id);
  const dest = trashMeeting(id);
  return { trashed: true, trashDir: dest };
}