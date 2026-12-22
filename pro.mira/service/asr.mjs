// Local transcription pipeline:
//   mixed.wav -> speaker diarization (pyannote + CAM++) -> per-segment ASR (SenseVoice)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MODELS_DIR, RUNTIME_BIN, RUNTIME_LIB, ensureDir } from './paths.mjs';
import { modelFile, modelsReady, runtimeReady } from './models.mjs';
import { meetingDir, patchMeta, readMeta, writeTranscript } from './store.mjs';
import { cutWav, mixTracks, wavInfo } from './wav.mjs';

const MAX_SEGMENT_SEC = 20;
const MERGE_GAP_SEC = 1.0;
const MERGE_MAX_SEC = 18;

export function sherpaEnv() {
  const lib = [RUNTIME_LIB, process.env.DYLD_LIBRARY_PATH].filter(Boolean).join(':');
  return { ...process.env, DYLD_LIBRARY_PATH: lib };
}

function runTool(bin, args, { onLine } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(path.join(RUNTIME_BIN, bin), args, { env: sherpaEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const feeds = [];
    const feed = (chunk, isErr) => {
      if (isErr) stderr += chunk; else stdout += chunk;
    };
    const wire = (stream, isErr) => {
      let carry = '';
      stream.setEncoding('utf8');
      stream.on('data', (d) => {
        feed(d, isErr);
        if (!onLine) return;
        carry += d;
        let i;
        while ((i = carry.indexOf('\n')) >= 0) {
          const line = carry.slice(0, i).replace(/\r$/, '');
          carry = carry.slice(i + 1);
          onLine(line);
        }
      });
      stream.on('end', () => {
        if (onLine && carry) onLine(carry.replace(/\r$/, ''));
      });
      feeds.push(stream);
    };
    wire(proc.stdout, false);
    wire(proc.stderr, true);
    proc.on('error', (err) => reject(err));
    proc.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

function prepareMixed(id) {
  const audioDir = path.join(meetingDir(id), 'audio');
  // Imported audio is converted straight to mixed.wav; recordings keep mic/system tracks.
  const existing = path.join(audioDir, 'mixed.wav');
  try {
    const info = wavInfo(existing);
    if (info.durationSec > 0.2) return { mixed: existing, info };
  } catch { /* fall through to mic/system tracks */ }
  const candidates = ['mic', 'system']
    .map((t) => path.join(audioDir, `${t}.wav`))
    .filter((f) => {
      try { return wavInfo(f).durationSec > 0.2; } catch { return false; }
    });
  if (!candidates.length) throw Object.assign(new Error('这场会议没有录到音频'), { code: 'no_audio' });
  if (candidates.length === 1) {
    return { mixed: candidates[0], info: wavInfo(candidates[0]) };
  }
  const mixed = path.join(audioDir, 'mixed.wav');
  const info = mixTracks(candidates, mixed);
  return { mixed, info };
}

function mapSpeakers(rawSegments) {
  const map = new Map();
  let next = 1;
  return rawSegments.map((s) => {
    if (!map.has(s.raw)) map.set(s.raw, `S${next++}`);
    return { start: s.start, end: s.end, speaker: map.get(s.raw) };
  });
}

function mergeSegments(segments) {
  const out = [];
  for (const seg of segments) {
    const last = out[out.length - 1];
    if (last && last.speaker === seg.speaker && seg.start - last.end <= MERGE_GAP_SEC
        && seg.end - last.start <= MERGE_MAX_SEC) {
      last.end = Math.max(last.end, seg.end);
    } else {
      out.push({ ...seg });
    }
  }
  // Keep chronological order.
  out.sort((a, b) => a.start - b.start);
  return out;
}

function splitLong(segments) {
  const out = [];
  for (const seg of segments) {
    const len = seg.end - seg.start;
    if (len <= MAX_SEGMENT_SEC) {
      out.push(seg);
      continue;
    }
    const n = Math.ceil(len / MAX_SEGMENT_SEC);
    const step = len / n;
    for (let i = 0; i < n; i++) {
      out.push({
        start: seg.start + i * step,
        end: i === n - 1 ? seg.end : seg.start + (i + 1) * step,
        speaker: seg.speaker,
      });
    }
  }
  return out;
}

async function diarize(mixed, info, onPercent) {
  const args = [
    `--segmentation.pyannote-model=${modelFile('pyannote')}`,
    `--embedding.model=${modelFile('campplus')}`,
    mixed,
  ];
  const raw = [];
  let last = 0;
  const { code, stderr } = await runTool('sherpa-onnx-offline-speaker-diarization', args, {
    onLine: (line) => {
      const m = /^\s*([0-9.]+)\s+--\s+([0-9.]+)\s+(\S+)\s*$/.exec(line);
      if (m) {
        const start = Number(m[1]);
        const end = Number(m[2]);
        if (end > start) raw.push({ start, end, raw: m[3] });
        return;
      }
      const p = /^progress\s+([0-9.]+)%/i.exec(line);
      if (p) {
        const now = Number(p[1]);
        if (now - last >= 5) {
          last = now;
          onPercent(Math.min(100, (now / 100) * 100));
        }
      }
    },
  });
  if (code !== 0 && raw.length === 0) {
    throw new Error(`说话人分离失败（exit ${code}）：${stderr.trim().split('\n').slice(-2).join(' ')}`);
  }
  return raw.map((s) => ({ start: Math.max(0, s.start), end: Math.min(info.durationSec, s.end), raw: s.raw }))
    .filter((s) => s.end - s.start >= 0.2);
}

function cleanText(text) {
  return String(text || '').replace(/<\|[^|]*\|>/g, '').trim();
}

async function recognize(segFiles, onDone) {
  const args = [
    `--tokens=${modelFile('tokens')}`,
    `--sense-voice-model=${modelFile('sensevoice')}`,
    '--sense-voice-use-itn=true',
    '--num-threads=4',
    ...segFiles,
  ];
  const byBase = new Map(segFiles.map((f) => [path.basename(f), f]));
  const results = new Map();
  let current = null;
  const { code, stderr } = await runTool('sherpa-onnx-offline', args, {
    onLine: (line) => {
      const t = line.trim();
      if (!t) return;
      const base = path.basename(t);
      if (byBase.has(base)) {
        current = byBase.get(base);
        return;
      }
      if (t.startsWith('{') && current) {
        try {
          const obj = JSON.parse(t);
          results.set(current, cleanText(obj.text));
        } catch { /* ignore malformed line */ }
        current = null;
        onDone(results.size, segFiles.length);
      }
    },
  });
  if (code !== 0 && results.size === 0) {
    throw new Error(`语音识别失败（exit ${code}）：${stderr.trim().split('\n').slice(-2).join(' ')}`);
  }
  return results;
}

export async function transcribeMeeting(id, onProgress = () => {}) {
  if (!runtimeReady()) throw Object.assign(new Error('本地转写运行时尚未下载'), { code: 'runtime_missing' });
  if (!modelsReady()) throw Object.assign(new Error('本地模型尚未下载'), { code: 'models_missing' });
  const meta = readMeta(id);
  const dir = meetingDir(id);
  const segDir = path.join(dir, 'audio', 'segs');
  fs.rmSync(segDir, { recursive: true, force: true });
  ensureDir(segDir);

  onProgress({ phase: 'prepare', percent: 2, message: '准备音频' });
  const { mixed, info } = prepareMixed(id);

  onProgress({ phase: 'diarize', percent: 5, message: '区分说话人' });
  const rawSegments = await diarize(mixed, info, (p) => {
    onProgress({ phase: 'diarize', percent: Math.round(5 + p * 0.15), message: '区分说话人' });
  });
  if (!rawSegments.length) {
    patchMeta(id, { status: 'transcribed', error: null, transcribedAt: Date.now(), speakers: meta.speakers || {} });
    writeTranscript(id, readMeta(id), []);
    onProgress({ phase: 'done', percent: 100, message: '没有检测到语音' });
    return { rows: 0, message: '没有检测到语音' };
  }
  const merged = splitLong(mergeSegments(mapSpeakers(rawSegments)));

  onProgress({ phase: 'segments', percent: 22, message: '切分语音片段' });
  const segFiles = merged.map((seg, i) => {
    const file = path.join(segDir, `seg-${String(i + 1).padStart(4, '0')}.wav`);
    cutWav(info, file, seg.start, seg.end);
    return file;
  });

  onProgress({ phase: 'asr', percent: 25, message: '识别文字' });
  const texts = await recognize(segFiles, (done, total) => {
    const percent = Math.round(25 + (done / Math.max(1, total)) * 70);
    onProgress({ phase: 'asr', percent, message: `识别文字 ${done}/${total}` });
  });

  const rows = [];
  merged.forEach((seg, i) => {
    const text = texts.get(segFiles[i]) || '';
    if (!text) return;
    rows.push({
      start: Math.round(seg.start * 100) / 100,
      end: Math.round(seg.end * 100) / 100,
      speaker: seg.speaker,
      text,
    });
  });
  rows.sort((a, b) => a.start - b.start);

  const nextMeta = { ...meta, status: 'transcribed', error: null, transcribedAt: Date.now() };
  patchMeta(id, { status: 'transcribed', error: null, transcribedAt: nextMeta.transcribedAt });
  writeTranscript(id, readMeta(id), rows);
  onProgress({ phase: 'done', percent: 100, message: `转写完成，共 ${rows.length} 段` });
  return { rows: rows.length };
}