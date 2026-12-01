/**
 * WAV writing in pieces, so a take can stream to disk while it records:
 * `wavHeader` for the front of the file (rewritten with the final length as
 * the take grows), `encodeFrames` for each block of samples after it.
 *
 * Pure functions; covered by wav.test.mjs.
 */

/** 16 and 24 are PCM; 32 is IEEE float. */
export const BIT_DEPTHS = [
  { value: 16, label: "16-bit" },
  { value: 24, label: "24-bit" },
  { value: 32, label: "32-bit float" },
];

export function headerSize(bitDepth) {
  // Float files carry a 12-byte fact chunk.
  return bitDepth === 32 ? 56 : 44;
}

export function wavHeader(numChannels, sampleRate, bitDepth, frames) {
  const isFloat = bitDepth === 32;
  const blockAlign = numChannels * (bitDepth / 8);
  const dataSize = frames * blockAlign;
  const size = headerSize(bitDepth);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  let p = 0;
  const str = (s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(p++, s.charCodeAt(i));
  };
  const u32 = (n) => {
    view.setUint32(p, n, true);
    p += 4;
  };
  const u16 = (n) => {
    view.setUint16(p, n, true);
    p += 2;
  };

  str("RIFF");
  u32(size - 8 + dataSize);
  str("WAVE");
  str("fmt ");
  u32(16);
  u16(isFloat ? 3 : 1);
  u16(numChannels);
  u32(sampleRate);
  u32(sampleRate * blockAlign);
  u16(blockAlign);
  u16(bitDepth);
  if (isFloat) {
    str("fact");
    u32(4);
    u32(frames);
  }
  str("data");
  u32(dataSize);
  return out;
}

/** Interleave channels (first is left) into little-endian samples. All channels must be the same length. */
export function encodeFrames(channels, bitDepth) {
  const frames = channels[0].length;
  for (const c of channels) {
    if (c.length !== frames) throw new Error("channels must be the same length");
  }
  const bytes = bitDepth / 8;
  const out = new Uint8Array(frames * channels.length * bytes);
  const view = new DataView(out.buffer);
  let p = 0;
  for (let i = 0; i < frames; i++) {
    for (const c of channels) {
      const s = c[i];
      if (bitDepth === 32) {
        view.setFloat32(p, s, true);
      } else if (bitDepth === 16) {
        view.setInt16(p, toInt(s, 0x7fff), true);
      } else {
        const v = toInt(s, 0x7fffff);
        out[p] = v & 0xff;
        out[p + 1] = (v >> 8) & 0xff;
        out[p + 2] = (v >> 16) & 0xff;
      }
      p += bytes;
    }
  }
  return out;
}

function toInt(sample, max) {
  const s = Number.isNaN(sample) ? 0 : Math.max(-1, Math.min(1, sample));
  return Math.round(s < 0 ? s * (max + 1) : s * max);
}

/** Read what a WAV header says, or null if it isn't one this app can read. */
export function readWavInfo(bytes) {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let p = 12;
  let fmt = null;
  while (p + 8 <= bytes.length) {
    const id = tag(p);
    const size = view.getUint32(p + 4, true);
    if (id === "fmt ") {
      fmt = {
        channels: view.getUint16(p + 10, true),
        sampleRate: view.getUint32(p + 12, true),
        bitDepth: view.getUint16(p + 22, true),
      };
    } else if (id === "data" && fmt) {
      const blockAlign = fmt.channels * (fmt.bitDepth / 8);
      return { ...fmt, dataSize: size, seconds: blockAlign && fmt.sampleRate ? size / blockAlign / fmt.sampleRate : 0 };
    }
    p += 8 + size + (size % 2);
  }
  return null;
}

/**
 * Read a whole WAV into float channels: PCM 16/24/32-bit and 32-bit float,
 * plain or WAVE_FORMAT_EXTENSIBLE. A data chunk longer than the file (a take
 * cut short by a crash) is read up to what's there.
 */
export function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (o) => String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3]);
  if (bytes.length < 12 || tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("Not a WAV file");
  let p = 12;
  let fmt = null;
  while (p + 8 <= bytes.length) {
    const id = tag(p);
    const size = view.getUint32(p + 4, true);
    const body = p + 8;
    if (id === "fmt ") {
      let format = view.getUint16(body, true);
      if (format === 0xfffe && size >= 26) format = view.getUint16(body + 24, true);
      fmt = {
        format,
        numChannels: view.getUint16(body + 2, true),
        sampleRate: view.getUint32(body + 4, true),
        bitDepth: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!fmt) throw new Error("WAV has no format chunk");
      const { format, numChannels, bitDepth } = fmt;
      const isFloat = format === 3;
      if (!(format === 1 || isFloat) || (isFloat && bitDepth !== 32) || ![16, 24, 32].includes(bitDepth)) {
        throw new Error(`Unsupported WAV format (${isFloat ? "float" : "PCM"} ${bitDepth}-bit)`);
      }
      const bps = bitDepth / 8;
      const available = Math.min(size, bytes.length - body);
      const frames = Math.floor(available / (bps * numChannels));
      const channels = Array.from({ length: numChannels }, () => new Float32Array(frames));
      let o = body;
      for (let i = 0; i < frames; i++) {
        for (let c = 0; c < numChannels; c++) {
          let v;
          if (isFloat) v = view.getFloat32(o, true);
          else if (bitDepth === 16) v = view.getInt16(o, true) / 32768;
          else if (bitDepth === 24) {
            let x = bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16);
            if (x & 0x800000) x -= 0x1000000;
            v = x / 8388608;
          } else v = view.getInt32(o, true) / 2147483648;
          channels[c][i] = v;
          o += bps;
        }
      }
      return { sampleRate: fmt.sampleRate, bitDepth, isFloat, channels };
    }
    p = body + size + (size % 2);
  }
  throw new Error("WAV has no audio data");
}

/** Linear peak to dBFS, floored so silence isn't -Infinity. */
export function toDbfs(peak, floor = -60) {
  if (peak <= 0) return floor;
  return Math.max(floor, 20 * Math.log10(peak));
}

/** Where a level sits on a meter from `floor` dBFS up to 0, as 0..1. */
export function meterPosition(peak, floor = -60) {
  return 1 - toDbfs(peak, floor) / floor;
}

/** m:ss, or h:mm:ss past an hour. */
export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const ss = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** A name made safe to use as a Windows file name. */
export function safeFileName(name) {
  const cleaned = String(name)
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[. ]+$/, "");
  return cleaned || "Recording";
}

/** "2026-11-28 14-05-09", local time: sorts in order in Explorer. */
export function timestamp(date) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/**
 * Extra chunks in a WAV: other programs skip chunks they don't know, so the
 * file still plays anywhere. `chunks` maps a four-letter id to bytes. The
 * RIFF size is updated to cover them.
 */
export function addChunks(wav, chunks) {
  const extra = Object.entries(chunks).map(([id, bytes]) => ({ id, bytes }));
  const size = extra.reduce((n, c) => n + 8 + c.bytes.length + (c.bytes.length % 2), 0);
  const out = new Uint8Array(wav.length + size);
  out.set(wav);
  const view = new DataView(out.buffer);
  let p = wav.length;
  for (const { id, bytes } of extra) {
    if (id.length !== 4) throw new Error(`Chunk id must be four letters: ${id}`);
    for (let i = 0; i < 4; i++) out[p + i] = id.charCodeAt(i);
    view.setUint32(p + 4, bytes.length, true);
    out.set(bytes, p + 8);
    p += 8 + bytes.length + (bytes.length % 2);
  }
  view.setUint32(4, out.length - 8, true);
  return out;
}

/** Every chunk in a WAV, by id (the first of each), as views into the file. */
export function readChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = {};
  let p = 12;
  while (p + 8 <= bytes.length) {
    const id = String.fromCharCode(bytes[p], bytes[p + 1], bytes[p + 2], bytes[p + 3]);
    const size = view.getUint32(p + 4, true);
    if (!(id in out)) out[id] = bytes.subarray(p + 8, Math.min(bytes.length, p + 8 + size));
    p += 8 + size + (size % 2);
  }
  return out;
}
