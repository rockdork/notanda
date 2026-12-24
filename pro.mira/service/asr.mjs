// Local transcription pipeline:
//   mixed.wav -> speaker diarization (pyannote + CAM++) -> per-segment ASR (SenseVoice)

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MODELS_DIR, PLUGIN_ROOT, RUNTIME_BIN, RUNTIME_LIB, ensureDir } from './paths.mjs';
import { modelFile, modelsReady, runtimeReady } from './models.mjs';
import { meetingDir, patchMeta, readMeta, writeTranscript } from './store.mjs';
import { cutWav, mixTracks, wavInfo } from './wav.mjs';

const MAX_SEGMENT_SEC = 20;
const MERGE_GAP_SEC = 1.0;
const MERGE_MAX_SEC = 18;
// sherpa-onnx-offline leaks ~60 MB per input file it processes, so a long meeting
// (thousands of segments) OOMs if passed in one go; run in small batches instead.
const ASR_BATCH_SIZE = 20;
// sherpa-onnx 自带聚类在长录音上会把同一人碎成几十个簇（阈值 0.5 时一场 97 分钟会议分出 371 个），
// 所以只借用 CLI 的 pyannote 分段，说话人改由 CAM++ 声纹 + 本地层次聚类重新归并。
const EMBED_BIN = path.join(PLUGIN_ROOT, 'pro.mira', 'bin', 'notanda-embed');
const CLUSTER_SIMILARITY = 0.6; // 质心余弦相似度 ≥ 0.6 视为同一人（同人 0.5~0.98，不同人 < 0.35）
const SPEAKER_MIN_SEC = 4; // 独立说话人至少 4 秒
const SPEAKER_MIN_SHARE = 0.03; // 且占本轨发言时长 3% 以上（吃掉零碎的噪声簇）
const BLEED_RATIO = 1.2; // 双轨时：麦克风片段里系统轨能量高于麦克风 1.2 倍 → 判为外放串入的系统声音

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
    proc.on('exit', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function exitLabel(code, signal) {
  if (code !== null && code !== undefined) return `exit ${code}`;
  return signal ? `killed ${signal}` : 'exit null';
}

function prepareAudio(id) {
  const audioDir = path.join(meetingDir(id), 'audio');
  const probe = (file) => {
    try {
      const info = wavInfo(file);
      return info.durationSec > 0.2 ? info : null;
    } catch { return null; }
  };
  const mixedFile = path.join(audioDir, 'mixed.wav');
  const mixed = probe(mixedFile);
  const tracks = ['mic', 'system']
    .map((t) => {
      const file = path.join(audioDir, `${t}.wav`);
      const info = probe(file);
      return info ? { track: t, file, info } : null;
    })
    .filter(Boolean);
  if (tracks.length === 2) {
    // mixed.wav 仍保留给试听/兜底；转写时两轨分开做说话人区分（避免重叠语音互相污染声纹）
    if (!mixed) mixTracks(tracks.map((t) => t.file), mixedFile);
    return { tracks, single: null };
  }
  // 导入音频走 mixed.wav；单轨录音直接用它自己的那一条
  if (mixed) return { tracks: null, single: { track: 'mixed', file: mixedFile, info: mixed } };
  if (tracks.length === 1) return { tracks: null, single: { track: 'mixed', file: tracks[0].file, info: tracks[0].info } };
  throw Object.assign(new Error('这场会议没有录到音频'), { code: 'no_audio' });
}

function loadPcm16(info) {
  if (!info || info.channels !== 1 || info.sampleRate !== 16000) return null;
  const bytes = info.dataBytes - (info.dataBytes % 2);
  const buf = Buffer.allocUnsafe(bytes);
  const fd = fs.openSync(info.file, 'r');
  try {
    fs.readSync(fd, buf, 0, bytes, info.dataOffset);
  } finally {
    fs.closeSync(fd);
  }
  return new Int16Array(buf.buffer, buf.byteOffset, bytes / 2);
}

function rmsAt(pcm, startSec, endSec) {
  const a = Math.max(0, Math.floor(startSec * 16000));
  const b = Math.min(pcm.length, Math.ceil(endSec * 16000));
  if (b <= a) return 0;
  let sum = 0;
  for (let i = a; i < b; i++) {
    const v = pcm[i] / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / (b - a));
}

function mapSpeakers(rawSegments) {
  const map = new Map();
  let next = 1;
  return rawSegments.map((s) => {
    if (!map.has(s.raw)) map.set(s.raw, `S${next++}`);
    return { start: s.start, end: s.end, speaker: map.get(s.raw), track: s.track };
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
        track: seg.track,
      });
    }
  }
  return out;
}

async function diarize(file, info, onPercent) {
  const args = [
    `--segmentation.pyannote-model=${modelFile('pyannote')}`,
    `--embedding.model=${modelFile('campplus')}`,
    // CLI 自带的聚类标签会在下面被声纹重聚类覆盖，这里给一个偏高阈值只为拿到较稳的分段边界
    '--clustering.cluster-threshold=0.9',
    file,
  ];
  const raw = [];
  let last = 0;
  const { code, signal, stderr } = await runTool('sherpa-onnx-offline-speaker-diarization', args, {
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
    throw new Error(`说话人分离失败（${exitLabel(code, signal)}）：${stderr.trim().split('\n').slice(-2).join(' ')}`);
  }
  return raw.map((s) => ({ start: Math.max(0, s.start), end: Math.min(info.durationSec, s.end), raw: s.raw }))
    .filter((s) => s.end - s.start >= 0.2);
}

function normalizeVec(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return v.map((x) => x / n);
}

function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// Embedding for each segment: one helper process per track, input "<start> <end>" lines.
function embedSegments(file, segs) {
  return new Promise((resolve, reject) => {
    const proc = spawn(EMBED_BIN, [modelFile('campplus'), file], { env: sherpaEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { err += d; });
    proc.stdin.on('error', () => {});
    proc.on('error', reject);
    proc.on('exit', (code, signal) => {
      if (code !== 0) {
        reject(new Error(`声纹计算失败（${exitLabel(code, signal)}）：${err.trim().split('\n').slice(-1)[0] || ''}`));
        return;
      }
      const lines = out.split('\n').filter((l) => l.trim());
      resolve(segs.map((_, i) => {
        try {
          const v = JSON.parse(lines[i]);
          return Array.isArray(v) ? v : null;
        } catch { return null; }
      }));
    });
    proc.stdin.end(segs.map((s) => `${s.start.toFixed(3)} ${s.end.toFixed(3)}\n`).join(''));
  });
}

// Agglomerative clustering on duration-weighted CAM++ embeddings (cosine similarity).
// Clusters below the speaker threshold are folded into the closest main voice (or the
// nearest main speaker in time when the slice is too short to have a usable voiceprint).
function labelSpeakers(segs) {
  const n = segs.length;
  const labels = new Array(n).fill('1');
  const withVec = [];
  for (let i = 0; i < n; i++) if (segs[i].vec) withVec.push(i);
  const m = withVec.length;
  if (!m) return labels;

  const vecs = withVec.map((i) => normalizeVec(segs[i].vec));
  const dim = vecs[0].length;
  const alive = new Array(m).fill(true);
  const members = Array.from({ length: m }, (_, k) => [k]);
  const sum = vecs.map((v) => v.slice());
  const cen = vecs.map((v) => v.slice());
  const sim = Array.from({ length: m }, () => new Float64Array(m));
  for (let i = 0; i < m; i++) for (let j = i + 1; j < m; j++) sim[i][j] = dot(cen[i], cen[j]);

  let count = m;
  while (count > 1) {
    let bi = -1;
    let bj = -1;
    let best = -1;
    for (let i = 0; i < m; i++) if (alive[i]) {
      const row = sim[i];
      for (let j = i + 1; j < m; j++) if (alive[j] && row[j] > best) { best = row[j]; bi = i; bj = j; }
    }
    if (best < CLUSTER_SIMILARITY) break;
    alive[bj] = false;
    count -= 1;
    for (let k = 0; k < dim; k++) sum[bi][k] += sum[bj][k];
    members[bi] = members[bi].concat(members[bj]);
    members[bj] = null;
    let norm = 0;
    for (let k = 0; k < dim; k++) norm += sum[bi][k] * sum[bi][k];
    norm = Math.sqrt(norm) || 1;
    for (let k = 0; k < dim; k++) cen[bi][k] = sum[bi][k] / norm;
    for (let j = 0; j < m; j++) if (alive[j] && j !== bi) {
      const s = dot(cen[bi], cen[j]);
      if (j > bi) sim[bi][j] = s; else sim[j][bi] = s;
    }
  }

  const clusters = [];
  for (let i = 0; i < m; i++) if (alive[i]) {
    const mem = members[i];
    clusters.push({
      mem,
      dur: mem.reduce((a, k) => a + Math.max(0, segs[withVec[k]].end - segs[withVec[k]].start), 0),
      cen: cen[i],
    });
  }
  clusters.sort((a, b) => b.dur - a.dur);
  const total = clusters.reduce((a, c) => a + c.dur, 0);
  const minDur = Math.max(SPEAKER_MIN_SEC, total * SPEAKER_MIN_SHARE);
  let mains = clusters.filter((c) => c.dur >= minDur);
  if (!mains.length) mains = clusters.slice(0, 1);

  const timed = [];
  const byItem = new Array(n).fill(null);
  mains.forEach((c, ci) => {
    const label = String(ci + 1);
    for (const k of c.mem) {
      const item = withVec[k];
      byItem[item] = label;
      timed.push({ start: segs[item].start, end: segs[item].end, label });
    }
  });
  timed.sort((a, b) => a.start - b.start);

  const nearInTime = (seg) => {
    let lo = 0;
    let hi = timed.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (timed[mid].start < seg.start) lo = mid + 1; else hi = mid;
    }
    let best = timed[lo];
    let bestDist = Math.abs(best.start - seg.end);
    for (const cand of [timed[lo - 1], timed[lo]]) {
      if (!cand) continue;
      const d = cand.end <= seg.start ? seg.start - cand.end : Math.max(0, cand.start - seg.end);
      if (d < bestDist) { bestDist = d; best = cand; }
    }
    return best.label;
  };

  for (let i = 0; i < n; i++) {
    if (byItem[i]) { labels[i] = byItem[i]; continue; }
    if (segs[i].vec) {
      const v = normalizeVec(segs[i].vec);
      let best = -1;
      let bestCos = -1;
      for (let ci = 0; ci < mains.length; ci++) {
        const s = dot(mains[ci].cen, v);
        if (s > bestCos) { bestCos = s; best = ci; }
      }
      labels[i] = bestCos >= 0.25 ? String(best + 1) : nearInTime(segs[i]);
    } else {
      labels[i] = nearInTime(segs[i]);
    }
  }
  return labels;
}

// Turn one track's raw diarization segments into voice-clustered speaker labels.
async function relabelByVoice(track, file, segs) {
  if (!segs.length) return [];
  const cliLabels = () => segs.map((s) => ({ start: s.start, end: s.end, raw: `${track}:${s.raw}`, track }));
  if (!fs.existsSync(EMBED_BIN)) return cliLabels();
  // 插件打包会丢失可执行位（与 notanda-capture 同理），首次调用前恢复 755
  try {
    if (!(fs.statSync(EMBED_BIN).mode & 0o111)) fs.chmodSync(EMBED_BIN, 0o755);
  } catch { return cliLabels(); }
  let vecs;
  try {
    vecs = await embedSegments(file, segs);
  } catch (err) {
    process.stderr.write(`[notanda-core] 声纹聚类失败，退回 CLI 标签：${err.message}\n`);
    return cliLabels();
  }
  const labels = labelSpeakers(segs.map((s, i) => ({ start: s.start, end: s.end, vec: vecs[i] })));
  return segs.map((s, i) => ({ start: s.start, end: s.end, raw: `${track}:${labels[i]}`, track }));
}

function cleanText(text) {
  return String(text || '').replace(/<\|[^|]*\|>/g, '').trim();
}

async function recognize(segFiles, onDone) {
  const results = new Map();
  let done = 0;
  for (let start = 0; start < segFiles.length; start += ASR_BATCH_SIZE) {
    const batch = segFiles.slice(start, start + ASR_BATCH_SIZE);
    const args = [
      `--tokens=${modelFile('tokens')}`,
      `--sense-voice-model=${modelFile('sensevoice')}`,
      '--sense-voice-use-itn=true',
      '--num-threads=4',
      ...batch,
    ];
    const byBase = new Map(batch.map((f) => [path.basename(f), f]));
    let current = null;
    const { code, signal, stderr } = await runTool('sherpa-onnx-offline', args, {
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
          done += 1;
          onDone(done, segFiles.length);
        }
      },
    });
    if (code !== 0) {
      throw new Error(`语音识别失败（${exitLabel(code, signal)}）：${stderr.trim().split('\n').slice(-2).join(' ')}`);
    }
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
  const { tracks, single } = prepareAudio(id);

  onProgress({ phase: 'diarize', percent: 5, message: '区分说话人' });
  const trackInfo = {};
  let rawSegments;
  if (tracks) {
    const [mic, sys] = tracks;
    trackInfo.mic = mic.info;
    trackInfo.system = sys.info;
    const prog = { mic: 0, system: 0 };
    const onDiag = (key) => (p) => {
      prog[key] = p;
      onProgress({ phase: 'diarize', percent: Math.round(5 + ((prog.mic + prog.system) / 2) * 0.15), message: '区分说话人' });
    };
    let [micSegs, sysSegs] = await Promise.all([
      diarize(mic.file, mic.info, onDiag('mic')),
      diarize(sys.file, sys.info, onDiag('system')),
    ]);
    // 外放录音时麦克风会串入系统声音：某段里系统轨反而比麦克风响 → 它其实是远端语音，交给系统轨
    const micPcm = loadPcm16(mic.info);
    const sysPcm = loadPcm16(sys.info);
    if (micPcm && sysPcm) {
      micSegs = micSegs.filter((seg) => rmsAt(sysPcm, seg.start, seg.end) <= rmsAt(micPcm, seg.start, seg.end) * BLEED_RATIO);
    }
    const [micLabeled, sysLabeled] = await Promise.all([
      relabelByVoice('mic', mic.file, micSegs),
      relabelByVoice('system', sys.file, sysSegs),
    ]);
    rawSegments = [...micLabeled, ...sysLabeled].sort((a, b) => a.start - b.start);
  } else {
    trackInfo.mixed = single.info;
    const segs = await diarize(single.file, single.info, (p) => {
      onProgress({ phase: 'diarize', percent: Math.round(5 + p * 0.15), message: '区分说话人' });
    });
    rawSegments = await relabelByVoice('mixed', single.file, segs);
  }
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
    cutWav(trackInfo[seg.track] || trackInfo.mixed, file, seg.start, seg.end);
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