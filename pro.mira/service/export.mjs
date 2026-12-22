// Meeting export: plain files in ~/Downloads/Notanda (or NOTANDA_EXPORT_DIR).
// Zero npm dependencies: Markdown, text, SRT, and a minimal OOXML .docx zip.

import fs from 'node:fs';
import path from 'node:path';
import { EXPORT_DIR, ensureDir } from './paths.mjs';
import { formatClock, formatDuration, getMeeting, localDateStamp, speakerLabel } from './store.mjs';

export const EXPORT_FORMATS = ['md', 'docx', 'txt', 'srt'];
export const EXPORT_SCOPES = ['all', 'minutes', 'transcript'];

function cleanTitle(title) {
  const s = String(title || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  return s || '录音文件';
}

function minutesWithoutTitle(md, title) {
  const s = String(md || '').replace(/\r\n?/g, '\n');
  const m = /^\s*#\s+(.+?)\s*(?:\n|$)/.exec(s);
  if (m && m[1].trim() === String(title || '').trim()) return s.slice(m[0].length).replace(/^\n+/, '').trim();
  return s.trim();
}

function stripInlineMd(text) {
  return String(text || '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}

function markdownToPlain(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (const raw of lines) {
    let line = raw;
    if (/^\s*$/.test(line)) { out.push(''); continue; }
    line = stripInlineMd(line);
    line = line.replace(/^#{1,6}\s+/, '').replace(/^>\s?/, '');
    line = line.replace(/^\s*[-*+]\s+/, '· ').replace(/^\s*(\d+)[.)]\s+/, '$1. ');
    out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function buildMarkdown(meeting, exportedAt = Date.now(), scope = 'all') {
  const meta = meeting.meta;
  const stamp = localDateStamp(meta.createdAt || Date.now());
  const ex = localDateStamp(exportedAt);
  const lines = [
    `# ${meta.title || meta.id}`,
    '',
    `- 日期：${stamp.date} ${stamp.time}`,
    `- 时长：${formatDuration(meta.durationSec)}`,
    `- 导出时间：${ex.date} ${ex.time}`,
    '',
  ];
  if (scope !== 'transcript') {
    lines.push('## 纪要', '', minutesWithoutTitle(meeting.minutes, meta.title) || '（暂无纪要）', '');
  }
  if (scope !== 'minutes') {
    lines.push('## 逐字稿', '');
    if (!meeting.transcript.length) {
      lines.push('（暂无逐字稿）');
    } else {
      for (const row of meeting.transcript) {
        lines.push(`[${formatClock(row.start)}] ${speakerLabel(meta, row.speaker)}：${row.text}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

export function buildText(meeting, exportedAt = Date.now(), scope = 'all') {
  const meta = meeting.meta;
  const stamp = localDateStamp(meta.createdAt || Date.now());
  const ex = localDateStamp(exportedAt);
  const lines = [
    meta.title || meta.id,
    `日期：${stamp.date} ${stamp.time}`,
    `时长：${formatDuration(meta.durationSec)}`,
    `导出时间：${ex.date} ${ex.time}`,
    '',
  ];
  if (scope !== 'transcript') {
    lines.push('【纪要】', '', markdownToPlain(minutesWithoutTitle(meeting.minutes, meta.title)) || '（暂无纪要）', '');
  }
  if (scope !== 'minutes') {
    lines.push('【逐字稿】', '');
    if (!meeting.transcript.length) {
      lines.push('（暂无逐字稿）');
    } else {
      for (const row of meeting.transcript) {
        lines.push(`[${formatClock(row.start)}] ${speakerLabel(meta, row.speaker)}：${row.text}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '\n');
}

function srtClock(sec) {
  const ms = Math.max(0, Math.round((Number(sec) || 0) * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  const p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(h)}:${p(m)}:${p(s)},${p(r, 3)}`;
}

export function buildSrt(meeting) {
  const meta = meeting.meta;
  const rows = meeting.transcript || [];
  if (!rows.length) {
    throw Object.assign(new Error('还没有逐字稿，无法导出 SRT 字幕'), { code: 'no_transcript' });
  }
  const blocks = rows.map((row, i) => {
    const start = Number(row.start) || 0;
    const end = Math.max(Number(row.end) || 0, start + 0.4);
    const text = `${speakerLabel(meta, row.speaker)}：${String(row.text || '').trim()}`;
    return `${i + 1}\n${srtClock(start)} --> ${srtClock(end)}\n${text}`;
  });
  return `${blocks.join('\n\n')}\n`;
}

// ---------- minimal .docx (store-only zip, no dependencies) ----------

function xmlEsc(s) {
  return String(s ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function docxRun(text, opts = {}) {
  const size = opts.size || 21;
  const bold = opts.bold ? '<w:b/><w:bCs/>' : '';
  const color = opts.color ? `<w:color w:val="${opts.color}"/>` : '';
  return `<w:r><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC"/>${bold}<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>${color}</w:rPr><w:t xml:space="preserve">${xmlEsc(text)}</w:t></w:r>`;
}

function docxPara(runs, opts = {}) {
  const spacing = `<w:spacing w:before="${opts.before ?? 0}" w:after="${opts.after ?? 110}" w:line="320" w:lineRule="auto"/>`;
  const ind = opts.indent ? '<w:ind w:left="360" w:hanging="200"/>' : '';
  const pPr = `<w:pPr>${spacing}${ind}</w:pPr>`;
  const body = Array.isArray(runs) ? runs.join('') : docxRun(runs, opts);
  return `<w:p>${pPr}${body}</w:p>`;
}

function docxMinutes(markdown) {
  const out = [];
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n');
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(docxPara(stripInlineMd(heading[2]), { bold: true, size: level === 1 ? 32 : level === 2 ? 28 : 24, before: 180, after: 90 }));
      continue;
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(docxPara(`• ${stripInlineMd(bullet[1])}`, { size: 21, indent: true, after: 70 }));
      continue;
    }
    const ordered = /^(\d+)[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      out.push(docxPara(`${ordered[1]}. ${stripInlineMd(ordered[2])}`, { size: 21, indent: true, after: 70 }));
      continue;
    }
    const quote = /^>\s?(.*)$/.exec(line);
    if (quote) {
      out.push(docxPara(stripInlineMd(quote[1]), { size: 21, color: '6B7280', after: 90 }));
      continue;
    }
    out.push(docxPara(stripInlineMd(line), { size: 21 }));
  }
  return out;
}

export function buildDocx(meeting, exportedAt = Date.now(), scope = 'all') {
  const meta = meeting.meta;
  const stamp = localDateStamp(meta.createdAt || Date.now());
  const ex = localDateStamp(exportedAt);
  const body = [];
  body.push(docxPara(meta.title || meta.id, { bold: true, size: 40, after: 140 }));
  body.push(docxPara(`日期：${stamp.date} ${stamp.time}    时长：${formatDuration(meta.durationSec)}    导出：${ex.date} ${ex.time}`, { size: 18, color: '6B7280', after: 260 }));
  if (scope !== 'transcript') {
    body.push(docxPara('纪要', { bold: true, size: 30, before: 100, after: 130 }));
    const minParas = docxMinutes(minutesWithoutTitle(meeting.minutes, meta.title));
    if (minParas.length) body.push(...minParas);
    else body.push(docxPara('（暂无纪要）', { size: 21, color: '6B7280' }));
  }
  if (scope !== 'minutes') {
    body.push(docxPara('逐字稿', { bold: true, size: 30, before: scope === 'transcript' ? 100 : 320, after: 130 }));
    if (!meeting.transcript.length) {
      body.push(docxPara('（暂无逐字稿）', { size: 21, color: '6B7280' }));
    } else {
      for (const row of meeting.transcript) {
        body.push(docxPara([
          docxRun(`${formatClock(row.start)}  `, { size: 19, bold: true, color: '6B7280' }),
          docxRun(`${speakerLabel(meta, row.speaker)}：`, { size: 21, bold: true }),
          docxRun(row.text || '', { size: 21 }),
        ], { after: 100 }));
      }
    }
  }
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body.join('')}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  return zipStore([
    ['[Content_Types].xml', Buffer.from(contentTypes, 'utf8')],
    ['_rels/.rels', Buffer.from(rels, 'utf8')],
    ['word/document.xml', Buffer.from(documentXml, 'utf8')],
  ]);
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zipStore(entries) {
  const now = new Date();
  const dosTime = ((now.getHours() << 11) | (now.getMinutes() << 5) | Math.floor(now.getSeconds() / 2)) & 0xffff;
  const dosDate = (((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate()) & 0xffff;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, data] of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

function uniquePath(dir, base, ext) {
  let file = path.join(dir, `${base}.${ext}`);
  let n = 2;
  while (fs.existsSync(file)) file = path.join(dir, `${base}-${n++}.${ext}`);
  return file;
}

export function exportMeeting(id, format = 'md', scope = 'all') {
  if (!EXPORT_FORMATS.includes(format)) {
    throw Object.assign(new Error(`不支持的导出格式：${format}`), { code: 'bad_format' });
  }
  if (!EXPORT_SCOPES.includes(scope)) {
    throw Object.assign(new Error(`不支持的导出内容：${scope}`), { code: 'bad_scope' });
  }
  if (scope === 'minutes' && format === 'srt') {
    throw Object.assign(new Error('纪要不能导出为 SRT 字幕'), { code: 'bad_format' });
  }
  const meeting = getMeeting(id);
  const meta = meeting.meta;
  if (scope === 'minutes' && !String(meeting.minutes || '').trim()) {
    throw Object.assign(new Error('还没有纪要，先写一份或让智能体生成纪要'), { code: 'no_minutes' });
  }
  if (scope === 'transcript' && !meeting.transcript.length) {
    throw Object.assign(new Error('还没有逐字稿，请先完成转写'), { code: 'no_transcript' });
  }
  const exportedAt = Date.now();
  let data;
  if (format === 'md') data = Buffer.from(buildMarkdown(meeting, exportedAt, scope), 'utf8');
  else if (format === 'txt') data = Buffer.from(buildText(meeting, exportedAt, scope), 'utf8');
  else if (format === 'srt') data = Buffer.from(buildSrt(meeting), 'utf8');
  else data = buildDocx(meeting, exportedAt, scope);
  ensureDir(EXPORT_DIR);
  const suffix = scope === 'minutes' ? '-纪要' : scope === 'transcript' ? '-逐字稿' : '';
  const base = `${cleanTitle(meta.title)}-${meta.id}${suffix}`;
  const file = uniquePath(EXPORT_DIR, base, format);
  fs.writeFileSync(file, data);
  return { path: file, filename: path.basename(file), format, scope, bytes: data.length, dir: EXPORT_DIR };
}
