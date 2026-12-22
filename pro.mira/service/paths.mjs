import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Plugin code root (set by Mira when it starts the service; fallback for local runs).
export const PLUGIN_ROOT = process.env.PLUGIN_ROOT
  || path.resolve(import.meta.dirname, '..', '..');

// App-support area: runtime, models, downloads, recording state.
export const APP_SUPPORT = process.env.NOTANDA_APP_DIR
  || path.join(os.homedir(), 'Library', 'Application Support', 'Notanda');
export const RUNTIME_DIR = path.join(APP_SUPPORT, 'runtime');
export const MODELS_DIR = path.join(APP_SUPPORT, 'models');
export const DOWNLOADS_DIR = path.join(APP_SUPPORT, 'downloads');
export const STATE_DIR = path.join(APP_SUPPORT, 'state');

// User-visible meetings folder: plain directories + files, portable to other tools.
export const MEETINGS_DIR = process.env.NOTANDA_DIR
  || path.join(os.homedir(), 'Notanda');
export const TRASH_DIR = path.join(MEETINGS_DIR, '.trash');
// Where exports are written; defaults to ~/Downloads/Notanda.
export const EXPORT_DIR = process.env.NOTANDA_EXPORT_DIR
  || path.join(os.homedir(), 'Downloads', 'Notanda');

export const CAPTURE_BIN = path.join(PLUGIN_ROOT, 'pro.mira', 'bin', 'notanda-capture');

export const RUNTIME_BIN = path.join(RUNTIME_DIR, 'bin');
export const RUNTIME_LIB = path.join(RUNTIME_DIR, 'lib');

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}