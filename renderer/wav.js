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
