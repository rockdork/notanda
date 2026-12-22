// Minimal WAV helpers for the 16 kHz mono PCM16 files the capture helper writes
// (also accepts any plain PCM16 WAV by reading its header).

import fs from 'node:fs';

export function wavInfo(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const head = Buffer.alloc(Math.min(size, 4096));
    fs.readSync(fd, head, 0, head.length, 0);
    if (head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error(`不是有效的 WAV 文件：${file}`);
    }
    let pos = 12;
    let fmt = null;
    let dataOffset = -1;
    let dataBytes = 0;
    while (pos + 8 <= head.length) {
      const id = head.toString('ascii', pos, pos + 4);
      const len = head.readUInt32LE(pos + 4);
      if (id === 'fmt ') {
        const tag = head.readUInt16LE(pos + 8);
        // WAVE_FORMAT_EXTENSIBLE (afconvert's default for WAVE output): the real
        // format is the first 2 bytes of the SubFormat GUID at offset 24.
        const effective = tag === 0xfffe && len >= 40 && pos + 34 <= head.length
          ? head.readUInt16LE(pos + 32)
          : tag;
        fmt = {
          format: tag,
          effective,
          channels: head.readUInt16LE(pos + 10),
          sampleRate: head.readUInt32LE(pos + 12),
          bits: head.readUInt16LE(pos + 22),
        };
      } else if (id === 'data') {
        dataOffset = pos + 8;
        dataBytes = Math.min(len, Math.max(0, size - dataOffset));
        break;
      }
      pos += 8 + len + (len % 2);
    }
    if (!fmt || dataOffset < 0) throw new Error(`WAV 文件缺少 fmt/data 块：${file}`);
    if (fmt.effective !== 1 || fmt.bits !== 16) throw new Error(`只支持 16-bit PCM WAV：${file}`);
    return {
      file,
      sampleRate: fmt.sampleRate,
      channels: fmt.channels,
      bits: fmt.bits,
      dataOffset,
      dataBytes,
      frames: Math.floor(dataBytes / (2 * fmt.channels)),
      durationSec: dataBytes / (2 * fmt.channels) / fmt.sampleRate,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function header(dataBytes, sampleRate = 16000, channels = 1) {
  const b = Buffer.alloc(44);
  const byteRate = sampleRate * channels * 2;
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(36 + dataBytes, 4);
  b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24);
  b.writeUInt32LE(byteRate, 28);
  b.writeUInt16LE(channels * 2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(dataBytes, 40);
  return b;
}

// Rewrite a 16-bit PCM WAV (including WAVE_FORMAT_EXTENSIBLE) with the plain
// 44-byte PCM header that sherpa-onnx and the rest of the pipeline expect.
export function rewrapPcm16(srcInfo, outFile) {
  const inFd = fs.openSync(srcInfo.file, 'r');
  const outFd = fs.openSync(outFile, 'w');
  try {
    fs.writeSync(outFd, header(srcInfo.dataBytes, srcInfo.sampleRate, srcInfo.channels));
    const buf = Buffer.alloc(262144);
    let copied = 0;
    while (copied < srcInfo.dataBytes) {
      const want = Math.min(buf.length, srcInfo.dataBytes - copied);
      const got = fs.readSync(inFd, buf, 0, want, srcInfo.dataOffset + copied);
      if (got <= 0) break;
      fs.writeSync(outFd, buf, 0, got);
      copied += got;
    }
    if (copied !== srcInfo.dataBytes) throw new Error(`WAV 数据不完整：${srcInfo.file}`);
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
  return wavInfo(outFile);
}

// Mix one or more 16 kHz mono PCM16 tracks into one file (sample-wise sum, clamped).
export function mixTracks(files, outFile) {
  const infos = files.map((f) => wavInfo(f));
  const fds = infos.map((i) => fs.openSync(i.file, 'r'));
  const out = fs.openSync(outFile, 'w');
  const CHUNK = 262144; // bytes, even
  try {
    const total = Math.max(...infos.map((i) => i.dataBytes));
    fs.writeSync(out, header(total));
    const bufs = infos.map(() => Buffer.alloc(CHUNK));
    let written = 0;
    let offsets = infos.map((i) => i.dataOffset);
    let remaining = infos.map((i) => i.dataBytes);
    while (written < total) {
      const want = Math.min(CHUNK, total - written);
      let acc = null;
      for (let k = 0; k < infos.length; k++) {
        const n = Math.min(want, remaining[k]);
        let got = 0;
        if (n > 0) got = fs.readSync(fds[k], bufs[k], 0, n, offsets[k]);
        offsets[k] += got;
        remaining[k] -= got;
        if (got < want) bufs[k].fill(0, got, want);
        if (infos.length === 1) {
          acc = bufs[k].subarray(0, want);
        } else if (!acc) {
          acc = Buffer.alloc(want);
          bufs[k].copy(acc, 0, 0, want);
        } else {
          for (let i = 0; i < want; i += 2) {
            const sum = acc.readInt16LE(i) + bufs[k].readInt16LE(i);
            acc.writeInt16LE(sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum, i);
          }
        }
      }
      fs.writeSync(out, acc, 0, want);
      written += want;
    }
  } finally {
    for (const fd of fds) fs.closeSync(fd);
    fs.closeSync(out);
  }
  return wavInfo(outFile);
}

// Copy [startSec, endSec) of a 16 kHz mono PCM16 wav into a new file.
export function cutWav(srcInfo, outFile, startSec, endSec) {
  const start = Math.max(0, Math.min(srcInfo.frames, Math.floor(startSec * srcInfo.sampleRate)));
  const end = Math.max(start, Math.min(srcInfo.frames, Math.floor(endSec * srcInfo.sampleRate)));
  const bytes = (end - start) * 2;
  const inFd = fs.openSync(srcInfo.file, 'r');
  const outFd = fs.openSync(outFile, 'w');
  try {
    fs.writeSync(outFd, header(bytes));
    const buf = Buffer.alloc(262144);
    let copied = 0;
    while (copied < bytes) {
      const want = Math.min(buf.length, bytes - copied);
      const got = fs.readSync(inFd, buf, 0, want, srcInfo.dataOffset + start * 2 + copied);
      if (got <= 0) break;
      fs.writeSync(outFd, buf, 0, got);
      copied += got;
    }
  } finally {
    fs.closeSync(inFd);
    fs.closeSync(outFd);
  }
  return (end - start) / srcInfo.sampleRate;
}