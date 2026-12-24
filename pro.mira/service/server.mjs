// notanda-core — local MCP service for the Notanda (录音笔) Mira plugin.
//
// Mira starts this process on demand (extensions["pro.mira"].services) and talks
// MCP over stdio: newline-delimited JSON-RPC. Long work (downloads, transcription)
// runs as a background job; progress is pushed as JSON-RPC notifications and is
// also readable through the `status` tool.

import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { transcribeMeeting } from './asr.mjs';
import { preparePlayback, readPlaybackChunk } from './audio.mjs';
import { initRecorder, pauseRecording, recordingStatus, resumeRecording, setRecorderNotifier, startRecording, stopRecording } from './capture.mjs';
import { exportMeeting } from './export.mjs';
import { beginImport, cancelImport, finishImport, writeImportChunk } from './importer.mjs';
import { assetStatus, ensureAssets } from './models.mjs';
import { APP_SUPPORT, CAPTURE_BIN, MEETINGS_DIR } from './paths.mjs';
import {
  getMeeting, listMeetings, patchMeta, readMeta, readTranscript, transcriptMarkdown, trashMeeting,
  writeMinutes, writeTranscript,
} from './store.mjs';

const VERSION = '0.1.2';

function log(...args) {
  process.stderr.write(`[notanda-core] ${args.map(String).join(' ')}\n`);
}

// ---------------------------------------------------------------- JSON-RPC I/O

function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

// ---------------------------------------------------------------- shared state

const state = {
  job: null, // { id, kind, meetingId, phase, percent, message, state, error }
};

let notifyTimer = null;
let lastNotifyAt = 0;

function publicState() {
  let recording = { active: false };
  try { recording = recordingStatus(); } catch (err) { log('recordingStatus', err.message); }
  let job = null;
  if (state.job) {
    const { id, kind, meetingId, phase, percent, message, state: js, error } = state.job;
    job = { id, kind, meetingId, phase, percent, message, state: js, error };
  }
  return {
    assets: assetStatus(),
    recording,
    job,
    dirs: { meetings: MEETINGS_DIR, app: APP_SUPPORT },
    version: VERSION,
  };
}

function pushState(immediate = false) {
  if (immediate) {
    if (notifyTimer) { clearTimeout(notifyTimer); notifyTimer = null; }
    lastNotifyAt = Date.now();
    notify('meeting/state', { state: publicState() });
    return;
  }
  const now = Date.now();
  if (now - lastNotifyAt > 400) {
    lastNotifyAt = now;
    notify('meeting/state', { state: publicState() });
    return;
  }
  if (!notifyTimer) {
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      lastNotifyAt = Date.now();
      notify('meeting/state', { state: publicState() });
    }, 400);
  }
}

setRecorderNotifier(() => pushState(true));

function startJob(kind, meetingId, runner) {
  if (state.job && state.job.state === 'running') {
    throw Object.assign(new Error('已有任务在进行中，请等待完成'), { code: 'job_running' });
  }
  const job = {
    id: `${Date.now()}`,
    kind,
    meetingId: meetingId || null,
    phase: 'starting',
    percent: 0,
    message: '准备中',
    state: 'running',
    error: null,
  };
  state.job = job;
  pushState(true);
  const onProgress = (p) => {
    if (state.job !== job) return;
    job.phase = p.phase || job.phase;
    job.percent = typeof p.percent === 'number' ? p.percent : job.percent;
    job.message = p.message || job.message;
    pushState();
  };
  Promise.resolve()
    .then(() => runner(onProgress))
    .then((result) => {
      job.state = 'done';
      job.phase = 'done';
      job.percent = 100;
      job.message = result?.message || '完成';
      pushState(true);
    })
    .catch((err) => {
      job.state = 'error';
      job.error = err?.message || String(err);
      job.message = job.error;
      if (meetingId) {
        try { patchMeta(meetingId, { status: 'failed', error: job.error }); } catch { /* ignore */ }
      }
      log('job failed', job.error);
      pushState(true);
    });
  return { jobId: job.id };
}

function launchTranscribeJob(id) {
  const { jobId } = startJob('transcribe', id, async (onProgress) => {
    const res = await transcribeMeeting(id, onProgress);
    return { message: res.message || `转写完成，共 ${res.rows} 段` };
  });
  return jobId;
}

// ---------------------------------------------------------------- permissions

function checkPermissions() {
  return new Promise((resolve) => {
    execFile(CAPTURE_BIN, ['--check'], { timeout: 5000 }, (err, stdout) => {
      if (err) {
        resolve({ mic: 'unknown', screen: false, error: err.message });
        return;
      }
      try {
        const line = stdout.trim().split('\n').filter(Boolean).pop();
        const obj = JSON.parse(line);
        resolve({ mic: obj.mic, screen: !!obj.screen });
      } catch {
        resolve({ mic: 'unknown', screen: false });
      }
    });
  });
}

function openSystemSettings(target) {
  const urls = {
    mic: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
    screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  };
  const url = urls[target] || urls.mic;
  spawn('/usr/bin/open', [url], { stdio: 'ignore', detached: true }).unref();
}

// ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: 'status',
    description: 'Current state: recording, background job, model/runtime readiness, permissions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'start_recording',
    description: 'Start recording a new meeting (microphone and/or system audio).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        source: { type: 'string', enum: ['both', 'mic', 'system'] },
      },
    },
  },
  {
    name: 'pause_recording',
    description: 'Pause the active recording (audio capture and elapsed timer stop).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'resume_recording',
    description: 'Resume a paused recording.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'stop_recording',
    description: 'Stop the active recording and finalize the meeting files.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_meetings',
    description: 'List recorded meetings, newest first.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_meeting',
    description: 'Get one meeting: meta, transcript rows, transcript markdown, minutes.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'transcribe',
    description: 'Start local transcription (speaker diarization + SenseVoice ASR) for a meeting.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'update_meeting',
    description: 'Update a meeting title and/or speaker display names.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        speakers: { type: 'object' },
      },
      required: ['id'],
    },
  },
  {
    name: 'save_minutes',
    description: 'Save the minutes.md content for a meeting.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, markdown: { type: 'string' } },
      required: ['id', 'markdown'],
    },
  },
  {
    name: 'import_audio_begin',
    description: 'Start importing an existing audio file as a new meeting. Returns the meeting id and upload chunk size; follow with import_audio_chunk calls, then import_audio_finish.',
    inputSchema: {
      type: 'object',
      properties: {
        filename: { type: 'string' },
        size: { type: 'number' },
        mime: { type: 'string' },
        title: { type: 'string' },
      },
      required: ['filename', 'size'],
    },
  },
  {
    name: 'import_audio_chunk',
    description: 'Append one base64 chunk of the file being imported (offset must equal the bytes received so far).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        offset: { type: 'number' },
        base64: { type: 'string' },
      },
      required: ['id', 'offset', 'base64'],
    },
  },
  {
    name: 'import_audio_finish',
    description: 'Finish an audio import: convert the uploaded file to the local transcription format, save the meeting, and start transcription when models are ready.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'cancel_import',
    description: 'Cancel an unfinished import and move the temporary meeting folder to the trash.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
    },
  },
  {
    name: 'get_audio',
    description: 'Prepare a local playback copy of a meeting recording and return its size, duration and MIME type.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'get_audio_chunk',
    description: 'Read one base64 chunk of a prepared meeting playback file.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        offset: { type: 'number' },
        length: { type: 'number' },
      },
      required: ['id', 'offset'],
    },
  },
  {
    name: 'export_meeting',
    description: 'Export a meeting (all, minutes only, or transcript only) to a file (md, docx, txt, srt) under ~/Downloads/Notanda and reveal it in Finder.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        format: { type: 'string', enum: ['md', 'docx', 'txt', 'srt'] },
        scope: { type: 'string', enum: ['all', 'minutes', 'transcript'] },
      },
      required: ['id'],
    },
  },
  {
    name: 'delete_meeting',
    description: 'Move a meeting folder to the meetings .trash folder (recoverable).',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'reveal_meeting',
    description: 'Show a meeting folder in Finder.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  },
  {
    name: 'prepare_models',
    description: 'Download and verify the local runtime and models (~310 MB) in the background.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'open_permission_settings',
    description: 'Open the macOS privacy settings page for microphone or screen/audio capture.',
    inputSchema: {
      type: 'object',
      properties: { target: { type: 'string', enum: ['mic', 'screen'] } },
      required: ['target'],
    },
  },
];

function ok(data) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, data }) }] };
}

function fail(code, message) {
  return { content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code, message } }) }], isError: true };
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'status': {
      const permissions = await checkPermissions();
      return ok({ ...publicState(), permissions });
    }
    case 'start_recording': {
      const res = await startRecording({ title: args.title, source: args.source || 'both' });
      pushState(true);
      return ok(res);
    }
    case 'pause_recording': {
      const res = pauseRecording();
      pushState(true);
      return ok(res);
    }
    case 'resume_recording': {
      const res = resumeRecording();
      pushState(true);
      return ok(res);
    }
    case 'stop_recording': {
      const res = await stopRecording();
      pushState(true);
      return ok(res);
    }
    case 'list_meetings':
      return ok({ meetings: listMeetings() });
    case 'get_meeting':
      return ok(getMeeting(args.id));
    case 'transcribe': {
      const meta = readMeta(args.id);
      const rec = recordingStatus();
      if (rec.active && rec.meetingId === args.id) return fail('recording_active', '这场会议还在录音，先停止录音再转写');
      const jobId = launchTranscribeJob(args.id);
      return ok({ started: true, jobId, title: meta.title });
    }
    case 'import_audio_begin':
      return ok(beginImport(args));
    case 'import_audio_chunk':
      return ok(writeImportChunk(args));
    case 'import_audio_finish': {
      const res = await finishImport(args);
      let started = false;
      let jobId = null;
      let reason = null;
      if (!assetStatus().ready) reason = 'models_missing';
      else if (state.job && state.job.state === 'running') reason = 'job_running';
      else {
        try {
          jobId = launchTranscribeJob(res.id);
          started = true;
        } catch (err) {
          reason = err?.code || 'job_running';
        }
      }
      pushState(true);
      return ok({ ...res, started, jobId, reason });
    }
    case 'cancel_import':
      return ok(cancelImport(args));
    case 'update_meeting': {
      const patch = {};
      if (typeof args.title === 'string') patch.title = args.title.trim().slice(0, 120) || '未命名会议';
      if (args.speakers && typeof args.speakers === 'object') {
        const cur = readMeta(args.id);
        patch.speakers = { ...(cur.speakers || {}), ...args.speakers };
      }
      const meta = patchMeta(args.id, patch);
      // Only refresh transcript.md when a transcript actually exists; writing an
      // empty transcript.jsonl here would falsely mark untranscribed meetings as transcribed.
      if (fs.existsSync(path.join(getMeeting(args.id).dir, 'transcript.jsonl'))) {
        writeTranscript(args.id, meta, readTranscript(args.id));
      }
      return ok({ meta });
    }
    case 'save_minutes': {
      const meta = writeMinutes(args.id, args.markdown ?? '');
      return ok({ meta });
    }
    case 'get_audio': {
      const rec = recordingStatus();
      if (rec.active && rec.meetingId === args.id) return fail('recording_active', '正在录音，结束后才能试听');
      try {
        return ok(await preparePlayback(args.id));
      } catch (err) {
        return fail(err.code || 'audio_failed', err.message || String(err));
      }
    }
    case 'get_audio_chunk': {
      try {
        return ok(await readPlaybackChunk(args.id, args.offset, args.length));
      } catch (err) {
        return fail(err.code || 'audio_failed', err.message || String(err));
      }
    }
    case 'export_meeting': {
      try {
        const res = exportMeeting(args.id, args.format || 'md', args.scope || 'all');
        if (!process.env.NOTANDA_NO_REVEAL) {
          spawn('/usr/bin/open', ['-R', res.path], { stdio: 'ignore', detached: true }).unref();
        }
        return ok(res);
      } catch (err) {
        return fail(err.code || 'export_failed', err.message || String(err));
      }
    }
    case 'delete_meeting': {
      const rec = recordingStatus();
      if (rec.active && rec.meetingId === args.id) return fail('recording_active', '正在录音的会议不能删除');
      const dest = trashMeeting(args.id);
      return ok({ trashDir: dest });
    }
    case 'reveal_meeting': {
      const dir = getMeeting(args.id).dir;
      spawn('/usr/bin/open', [dir], { stdio: 'ignore', detached: true }).unref();
      return ok({ dir });
    }
    case 'prepare_models': {
      if (assetStatus().ready) return ok({ started: false, ready: true });
      const { jobId } = startJob('prepare', null, async (onProgress) => {
        await ensureAssets((p) => {
          onProgress({
            phase: 'download',
            percent: p.overallPercent,
            message: `下载 ${p.label} ${p.overallPercent}%`,
          });
        });
        return { message: '本地运行时与模型已就绪' };
      });
      return ok({ started: true, jobId });
    }
    case 'open_permission_settings': {
      openSystemSettings(args.target || 'mic');
      return ok({ opened: args.target || 'mic' });
    }
    default:
      return fail('unknown_tool', `未知工具：${name}`);
  }
}

// ---------------------------------------------------------------- JSON-RPC loop

async function handle(msg) {
  const { id, method, params } = msg;
  if (method === 'initialize') {
    const protocolVersion = params?.protocolVersion || '2024-11-05';
    return {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'notanda', version: VERSION },
    };
  }
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return undefined;
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: TOOLS };
  if (method === 'resources/list') return { resources: [] };
  if (method === 'prompts/list') return { prompts: [] };
  if (method === 'tools/call') {
    try {
      return await callTool(params?.name, params?.arguments || {});
    } catch (err) {
      log('tool error', params?.name, err?.message);
      return fail(err?.code || 'error', err?.message || String(err));
    }
  }
  if (id === undefined) return undefined;
  throw Object.assign(new Error(`Method not found: ${method}`), { code: -32601 });
}

function main() {
  initRecorder();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    Promise.resolve()
      .then(() => handle(msg))
      .then((result) => {
        if (msg.id === undefined) return;
        if (result === undefined) send({ jsonrpc: '2.0', id: msg.id, result: null });
        else send({ jsonrpc: '2.0', id: msg.id, result });
      })
      .catch((err) => {
        if (msg.id === undefined) return;
        send({ jsonrpc: '2.0', id: msg.id, error: { code: err?.code || -32603, message: err?.message || String(err) } });
      });
  });
  rl.on('close', () => {
    log('stdin closed, exiting');
    process.exit(0);
  });
  log(`started v${VERSION} pid=${process.pid} pluginRoot=${process.env.PLUGIN_ROOT || ''}`);
}

main();