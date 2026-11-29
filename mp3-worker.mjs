// Encodes float audio to MP3 on its own thread, so a long take doesn't hold
// up the app. Gets { channels: Float32Array[] (1 or 2), rate, kbps }, posts
// back { bytes: Uint8Array } or { error }.

import { parentPort, workerData } from "node:worker_threads";
import { Mp3Encoder } from "@breezystack/lamejs";

const { channels, rate, kbps } = workerData;
try {
  const stereo = channels.length > 1;
  const enc = new Mp3Encoder(stereo ? 2 : 1, rate, kbps);
  const toInt16 = (f) => {
    const out = new Int16Array(f.length);
    for (let i = 0; i < f.length; i++) {
      const s = Math.max(-1, Math.min(1, f[i]));
      out[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return out;
  };
  const left = toInt16(channels[0]);
  const right = stereo ? toInt16(channels[1]) : null;
  const parts = [];
  let size = 0;
  const STEP = 1152 * 16;
  for (let i = 0; i < left.length; i += STEP) {
    const buf = stereo ? enc.encodeBuffer(left.subarray(i, i + STEP), right.subarray(i, i + STEP)) : enc.encodeBuffer(left.subarray(i, i + STEP));
    if (buf.length) {
      parts.push(buf);
      size += buf.length;
    }
  }
  const end = enc.flush();
  if (end.length) {
    parts.push(end);
    size += end.length;
  }
  const bytes = new Uint8Array(size);
  let p = 0;
  for (const b of parts) {
    bytes.set(b, p);
    p += b.length;
  }
  parentPort.postMessage({ bytes }, [bytes.buffer]);
} catch (err) {
  parentPort.postMessage({ error: err.message });
}
