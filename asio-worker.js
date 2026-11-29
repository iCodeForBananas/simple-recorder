// The audio thread: every PortAudio call the app makes happens here, one at a
// time, never on the main process's thread. An ASIO driver can block for a
// while (loading, changing sample rate); here that only holds up this thread,
// not the window.
//
// Commands arrive as messages and run in order:
//   { id, cmd: "list" }                     -> { id, result: [devices] }
//   { id, cmd: "open", name, rate, frames } -> { id, result: { name, rate, channels, rates } }
//                                              then { type: "block", l, r } until stopped
//   { id, cmd: "noop" }                     -> { id, result: true }  (a barrier)
// A stream is stopped by setting the shared flag (the read loop can't take
// messages while it runs); the thread then posts { type: "closed" } and
// carries on with the next command.

const { parentPort, workerData } = require("node:worker_threads");
const koffi = require("koffi");
const { load, check, listAsioInputs, paFloat32, paInputOverflowed } = require("./portaudio.js");

const stop = new Int32Array(workerData.stopFlag);
const pa = load();
const queue = [];
let busy = false;

parentPort.on("message", (msg) => {
  queue.push(msg);
  if (!busy) void drain();
});

async function drain() {
  busy = true;
  while (queue.length) {
    const msg = queue.shift();
    try {
      if (msg.cmd === "list") parentPort.postMessage({ id: msg.id, result: listAsioInputs() });
      else if (msg.cmd === "open") stream(msg);
      else parentPort.postMessage({ id: msg.id, result: true });
    } catch (err) {
      parentPort.postMessage({ id: msg.id, error: err.message });
    }
    // Let queued messages land between commands.
    await new Promise((r) => setImmediate(r));
  }
  busy = false;
}

/** Open the named ASIO input and read it until the stop flag is set. Replies to the open, then streams. */
function stream({ id, name, rate, frames }) {
  Atomics.store(stop, 0, 0);
  check(pa.Pa_Initialize(), "Pa_Initialize");
  let s = null;
  let opened = false;
  try {
    let index = -1;
    let info = null;
    const n = pa.Pa_GetDeviceCount();
    for (let i = 0; i < n; i++) {
      const p = pa.Pa_GetDeviceInfo(i);
      if (!p) continue;
      const d = koffi.decode(p, pa.PaDeviceInfo);
      const hp = pa.Pa_GetHostApiInfo(d.hostApi);
      const host = hp && koffi.decode(hp, pa.PaHostApiInfo);
      if (host?.type === 3 && d.name === name && d.maxInputChannels > 0) {
        index = i;
        info = d;
        break;
      }
    }
    if (index < 0) throw new Error(`${name} isn't available. Check the interface is plugged in.`);
    const channels = Math.min(2, info.maxInputChannels);
    const params = { device: index, channelCount: channels, sampleFormat: paFloat32, suggestedLatency: info.defaultHighInputLatency, hostApiSpecificStreamInfo: null };
    const RATES = [44100, 48000, 88200, 96000, 176400, 192000];
    const rates = RATES.filter((r) => pa.Pa_IsFormatSupported(params, null, r) === 0);
    const useRate = rates.includes(rate) ? rate : info.defaultSampleRate;
    const out = [null];
    check(pa.Pa_OpenStream(out, params, null, useRate, frames, 0, null, null), "Couldn't open the ASIO input");
    s = out[0];
    check(pa.Pa_StartStream(s), "Couldn't start the ASIO input");
    opened = true;
    const sp = pa.Pa_GetStreamInfo(s);
    const inputLatency = sp ? koffi.decode(sp, pa.PaStreamInfo).inputLatency : null;
    parentPort.postMessage({ id, result: { name: info.name, rate: useRate, channels, rates, inputLatency } });

    const buf = new Float32Array(frames * channels);
    while (Atomics.load(stop, 0) === 0) {
      const err = pa.Pa_ReadStream(s, buf, frames);
      if (err === paInputOverflowed) parentPort.postMessage({ type: "overflow" });
      else check(err, "ASIO read failed");
      const l = new Float32Array(frames);
      const r = new Float32Array(frames);
      for (let i = 0; i < frames; i++) {
        l[i] = buf[i * channels];
        r[i] = channels > 1 ? buf[i * channels + 1] : buf[i * channels];
      }
      parentPort.postMessage({ type: "block", l, r }, [l.buffer, r.buffer]);
    }
  } catch (err) {
    if (opened) parentPort.postMessage({ type: "error", message: err.message });
    else throw err;
  } finally {
    if (s) {
      pa.Pa_StopStream(s);
      pa.Pa_CloseStream(s);
    }
    pa.Pa_Terminate();
    if (opened) parentPort.postMessage({ type: "closed" });
  }
}
