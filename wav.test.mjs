import { describe, expect, it } from "vitest";
import { addChunks, decodeWav, encodeFrames, readChunks, formatDuration, headerSize, meterPosition, readWavInfo, safeFileName, timestamp, toDbfs, wavHeader } from "./renderer/wav.js";

const ascii = (b, o, n) => String.fromCharCode(...b.slice(o, o + n));

function file(channels, rate, bits) {
  const body = encodeFrames(channels, bits);
  const head = wavHeader(channels.length, rate, bits, channels[0].length);
  const out = new Uint8Array(head.length + body.length);
  out.set(head);
  out.set(body, head.length);
  return out;
}

describe("wavHeader", () => {
  it("describes 24-bit stereo PCM", () => {
    const h = wavHeader(2, 48000, 24, 10);
    const v = new DataView(h.buffer);
    expect(h.length).toBe(44);
    expect(ascii(h, 0, 4)).toBe("RIFF");
    expect(v.getUint32(4, true)).toBe(36 + 60);
    expect(v.getUint16(20, true)).toBe(1);
    expect(v.getUint16(22, true)).toBe(2);
    expect(v.getUint32(24, true)).toBe(48000);
    expect(v.getUint32(28, true)).toBe(48000 * 6);
    expect(v.getUint16(32, true)).toBe(6);
    expect(v.getUint16(34, true)).toBe(24);
    expect(ascii(h, 36, 4)).toBe("data");
    expect(v.getUint32(40, true)).toBe(60);
  });

  it("adds a fact chunk for float", () => {
    const h = wavHeader(1, 44100, 32, 7);
    const v = new DataView(h.buffer);
    expect(h.length).toBe(headerSize(32));
    expect(v.getUint16(20, true)).toBe(3);
    expect(ascii(h, 36, 4)).toBe("fact");
    expect(v.getUint32(44, true)).toBe(7);
    expect(ascii(h, 48, 4)).toBe("data");
  });
});

describe("encodeFrames", () => {
  it("interleaves left then right at 16 bit and clips overs", () => {
    const v = new DataView(encodeFrames([new Float32Array([1, 3]), new Float32Array([-1, 0.5])], 16).buffer);
    expect([0, 1, 2, 3].map((i) => v.getInt16(i * 2, true))).toEqual([32767, -32768, 32767, Math.round(0.5 * 32767)]);
  });

  it("packs 24 bit into three little-endian bytes", () => {
    const b = encodeFrames([new Float32Array([-1, 0.25])], 24);
    expect(Array.from(b.slice(0, 3))).toEqual([0x00, 0x00, 0x80]);
    const v = b[3] | (b[4] << 8) | (b[5] << 16);
    expect(v).toBe(Math.round(0.25 * 0x7fffff));
  });

  it("keeps float exact, overs included", () => {
    const v = new DataView(encodeFrames([new Float32Array([-2, 0.125])], 32).buffer);
    expect(v.getFloat32(0, true)).toBe(-2);
    expect(v.getFloat32(4, true)).toBe(0.125);
  });

  it("rejects channels of different lengths", () => {
    expect(() => encodeFrames([new Float32Array(1), new Float32Array(2)], 16)).toThrow();
  });
});

describe("readWavInfo", () => {
  it("reads back what was written", () => {
    expect(readWavInfo(file([new Float32Array(4800), new Float32Array(4800)], 48000, 24))).toMatchObject({
      channels: 2,
      sampleRate: 48000,
      bitDepth: 24,
      seconds: 0.1,
    });
    expect(readWavInfo(file([new Float32Array(441)], 44100, 32))).toMatchObject({ channels: 1, bitDepth: 32, seconds: 0.01 });
  });

  it("rejects what isn't a WAV", () => {
    expect(readWavInfo(new Uint8Array(100))).toBeNull();
  });
});

describe("decodeWav", () => {
  it("round-trips 16, 24 and float", () => {
    const l = new Float32Array([0, 0.5, -0.5, 0.999]);
    const r = new Float32Array([-1, 0.25, 0, 0.125]);
    for (const [bits, tol] of [
      [16, 2 / 32767],
      [24, 2 / 8388607],
      [32, 0],
    ]) {
      const out = decodeWav(file([l, r], 48000, bits));
      expect(out.sampleRate).toBe(48000);
      expect(out.bitDepth).toBe(bits);
      expect(out.channels).toHaveLength(2);
      out.channels.forEach((ch, c) => ch.forEach((v, i) => expect(Math.abs(v - [l, r][c][i])).toBeLessThanOrEqual(tol + 1e-9)));
    }
  });

  it("reads what's there of a take cut short", () => {
    const whole = file([new Float32Array(100).fill(0.5)], 44100, 16);
    const out = decodeWav(whole.slice(0, 44 + 50 * 2 + 1));
    expect(out.channels[0].length).toBe(50);
  });

  it("rejects what isn't a WAV", () => {
    expect(() => decodeWav(new Uint8Array(64))).toThrow();
  });
});

describe("helpers", () => {
  it("meters", () => {
    expect(toDbfs(1)).toBe(0);
    expect(toDbfs(0)).toBe(-60);
    expect(meterPosition(1)).toBe(1);
    expect(meterPosition(0)).toBe(0);
  });

  it("formats durations", () => {
    expect(formatDuration(65.9)).toBe("1:05");
    expect(formatDuration(3725)).toBe("1:02:05");
  });

  it("makes names safe for Windows", () => {
    expect(safeFileName('Song: "verse"?')).toBe("Song- -verse--");
    expect(safeFileName(" .. ")).toBe("Recording");
  });

  it("timestamps sort in order", () => {
    expect(timestamp(new Date(2026, 10, 8, 9, 5, 3))).toBe("2026-11-08 09-05-03");
  });
});

describe("extra chunks", () => {
  it("rides along in a WAV that still reads the same", () => {
    const wav = file([new Float32Array([0.5, -0.5])], 48000, 32);
    const meta = new TextEncoder().encode(JSON.stringify({ start: 3, repeats: 2 }));
    const out = addChunks(wav, { srMT: meta, srSR: new Uint8Array([1, 2, 3]) });
    expect(new DataView(out.buffer).getUint32(4, true)).toBe(out.length - 8);
    expect(Array.from(decodeWav(out).channels[0])).toEqual([0.5, -0.5]);
    const chunks = readChunks(out);
    expect(JSON.parse(new TextDecoder().decode(chunks.srMT))).toEqual({ start: 3, repeats: 2 });
    expect(Array.from(chunks.srSR)).toEqual([1, 2, 3]);
  });
});
