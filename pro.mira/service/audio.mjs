// Playback copy for the in-panel audio player: try a small AAC/m4a transcode
// with macOS afconvert; fall back to the original 16 kHz PCM WAV. The page
// fetches the bytes in base64 chunks through the local MCP bridge because
// plugin pages have no network access.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { meetingDir } from './store.mjs';
import { mixTracks, wavInfo } from './wav.mjs';

export const AUDIO_CHUNK_BYTES = 256 * 1024;

const prepared = new Map(); // meeting id -> { file, mime, size, durationSec, source }

function validWav(file) {
  try {
    const info = wavInfo(file);
    return info.durationSec > 0.2 ? info : null;
  } catch {
    return null;
  }
}

function pickSource(id) {
  const audioDir = path.join(meetingDir(id), 'audio');
  const paths = {
    mixed: path.join(audioDir, 'mixed.wav'),
    mic: path.join(audioDir, 'mic.wav'),
    system: path.join(audioDir, 'system.wav'),
  };
  const mixed = validWav(paths.mixed);
  if (mixed) return { file: paths.mixed, info: mixed };
  const mic = validWav(paths.mic);
  const system = validWav(paths.system);
  if (mic && system) {
    const info = mixTracks([paths.mic, paths.system], paths.mixed);
    return { file: paths.mixed, info };
  }
  if (mic) return { file: paths.mic, info: mic };
  if (system) return { file: paths.system, info: system };
  throw Object.assign(new Error('这场会议没有录到音频'), { code: 'no_audio' });
}

function runAfconvert(src, dest) {
  return new Promise((resolve) => {
    execFile('/usr/bin/afconvert', [src, '-f', 'm4af', '-d', 'aac', '-s', '0', '-c', '1', '-b', '32000', dest], { timeout: 120000 }, (err) => {
      resolve(!err && fs.existsSync(dest) && fs.statSync(dest).size > 100);
    });
  });
}

export async function preparePlayback(id) {
  const { file: source, info } = pickSource(id);
  const audioDir = path.dirname(source);
  const cachedFile = path.join(audioDir, '.playback.m4a');
  const sourceMtime = fs.statSync(source).mtimeMs;
  let file = source;
  let mime = 'audio/wav';

  let cacheOk = false;
  try {
    const st = fs.statSync(cachedFile);
    cacheOk = st.size > 100 && st.mtimeMs >= sourceMtime;
  } catch { /* no cached transcode */ }

  if (cacheOk) {
    file = cachedFile;
    mime = 'audio/mp4';
  } else {
    const tmp = path.join(audioDir, `.playback-${process.pid}-${Date.now()}.m4a`);
    const ok = await runAfconvert(source, tmp);
    if (ok) {
      try {
        fs.renameSync(tmp, cachedFile);
        file = cachedFile;
        mime = 'audio/mp4';
      } catch {
        try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
      }
    } else {
      try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    }
  }

  const size = fs.statSync(file).size;
  if (size <= 0) throw Object.assign(new Error('录音文件为空'), { code: 'empty_audio' });
  const meta = {
    mime,
    size,
    durationSec: Math.round(info.durationSec * 10) / 10,
    chunkSize: AUDIO_CHUNK_BYTES,
    format: mime === 'audio/mp4' ? 'm4a' : 'wav',
  };
  prepared.set(id, { ...meta, file, source });
  return meta;
}

export async function readPlaybackChunk(id, offset, length) {
  let entry = prepared.get(id);
  if (!entry || !fs.existsSync(entry.file)) {
    await preparePlayback(id);
    entry = prepared.get(id);
  }
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const size = entry.size;
  if (start >= size) return { offset: start, next: size, done: true, size, base64: '' };
  const want = Math.min(
    AUDIO_CHUNK_BYTES,
    Math.max(1, Math.floor(Number(length) || AUDIO_CHUNK_BYTES)),
    size - start,
  );
  const buf = Buffer.alloc(want);
  const fd = fs.openSync(entry.file, 'r');
  let got = 0;
  try {
    got = fs.readSync(fd, buf, 0, want, start);
  } finally {
    fs.closeSync(fd);
  }
  if (got <= 0) return { offset: start, next: size, done: true, size, base64: '' };
  const next = start + got;
  return {
    offset: start,
    next,
    done: next >= size,
    size,
    base64: buf.subarray(0, got).toString('base64'),
  };
}
