// The Recorder window: pick an input, watch the meters, record to WAV.
//
// Audio comes in through getUserMedia with the voice-call treatments (echo
// cancellation, noise suppression, auto gain) off; left on, Chromium folds the
// interface down to one processed channel. An AudioWorklet hands back the raw
// float samples in blocks; each block is encoded here and streamed to disk by
// the main process, so a take of any length costs no memory.

import { funnyName, nameOf } from "./names.js";
import { BIT_DEPTHS, decodeWav, encodeFrames, formatDuration, meterPosition, readWavInfo, safeFileName, timestamp, wavHeader } from "./wav.js";
import { groupTakes, renamedFiles } from "./takes.js";
import { loopPosition } from "./edit.js";
import { routeContext } from "./output.js";
import { installTips } from "./tips.js";

installTips();
import { createEditor } from "./editor.js";

const api = window.recorder;
const SETTINGS_KEY = "recorder-settings";
const BLOCK = 2048;
const FLOOR_DB = -60;
const TICKS = [-48, -36, -24, -12, -6, -3, 0];

const $ = (sel) => document.querySelector(sel);
const els = {
  device: $("#device"),
  rate: $("#rate"),
  output: $("#output"),
  edOutput: $("#ed-output"),
  playVolume: $("#play-volume"),
  playVolumeValue: $("#play-volume-value"),
  recorderView: $("#recorder-view"),
  deviceInfo: $("#device-info"),
  error: $("#error"),
  monoWarning: $("#mono-warning"),
  rows: [...document.querySelectorAll(".meter-row")],
  scale: $("#scale"),
  record: $("#record"),
  timer: $("#timer"),
  hint: $("#hint"),
  name: $("#name"),
  split: $("#split"),
  bits: $("#bits"),
  folder: $("#folder"),
  chooseFolder: $("#choose-folder"),
  openFolder: $("#open-folder"),
  takes: $("#takes"),
  takeCount: $("#take-count"),
  deleteAll: $("#delete-all"),
  deleteAllDialog: $("#delete-all-dialog"),
  deleteAllText: $("#delete-all-text"),
  deleteAllConfirm: $("#delete-all-confirm"),
  noTakes: $("#no-takes"),
};

// ---------- Settings ----------

const settings = {
  deviceId: undefined,
  bitDepth: 24,
  split: false,
  armed: [true, true],
  folder: undefined,
  name: "Recording",
  // "" is the system default output, wherever Windows sends sound.
  outputId: "",
  // Listening level, 0..100. Playback only: never recorded or exported.
  playVolume: 100,
  // Start again from the beginning at the end: takes here and in the editor.
  loop: false,
  ...(() => {
    try {
      return JSON.parse(localStorage.getItem(SETTINGS_KEY)) || {};
    } catch {
      return {};
    }
  })(),
};
const save = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

// ---------- State ----------

let graph = null; // see Devices
let channelsIn = 0;
let recording = null; // { files: [{ id, channels: [0] | [1] | [0, 1], numChannels }], frames, rate, bits }
let stopping = false;
const levels = [0, 0];
const clipped = [false, false];

// ---------- The worklet ----------

/**
 * Runs on the audio thread. Gathers BLOCK frames, then posts the block's peaks
 * (always, for the meters) and its samples (only while recording). On stop it
 * posts what's left of the last block, marked final, so the take ends where
 * the button was pressed.
 */
const WORKLET = `
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.recording = false;
    this.reset();
    this.port.onmessage = (e) => {
      if (e.data === "start") { this.reset(); this.recording = true; }
      else if (e.data === "stop") { this.post(true); this.recording = false; this.reset(); }
    };
  }
  reset() {
    this.buf = [new Float32Array(${BLOCK}), new Float32Array(${BLOCK})];
    this.n = 0;
    this.peaks = [0, 0];
    this.channels = 0;
  }
  post(final) {
    const msg = { peaks: this.peaks, channels: this.channels, final };
    if (this.recording) {
      msg.data = [this.buf[0].slice(0, this.n), this.buf[1].slice(0, this.n)];
      this.port.postMessage(msg, [msg.data[0].buffer, msg.data[1].buffer]);
    } else {
      this.port.postMessage(msg);
    }
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true;
    const l = input[0];
    const r = input.length > 1 ? input[1] : input[0];
    this.channels = input.length;
    for (let i = 0; i < l.length; i++) {
      const a = l[i], b = r[i];
      this.buf[0][this.n] = a;
      this.buf[1][this.n] = b;
      const pa = a < 0 ? -a : a, pb = b < 0 ? -b : b;
      if (pa > this.peaks[0]) this.peaks[0] = pa;
      if (pb > this.peaks[1]) this.peaks[1] = pb;
      if (++this.n === ${BLOCK}) {
        this.post(false);
        this.buf = [new Float32Array(${BLOCK}), new Float32Array(${BLOCK})];
        this.n = 0;
        this.peaks = [0, 0];
      }
    }
    return true;
  }
}
registerProcessor("capture", Capture);
`;

// ---------- Devices ----------
//
// Two kinds of input. ASIO devices (the Scarlett's own Focusrite USB ASIO
// driver) are read by the main process through PortAudio and arrive here as
// blocks; their ids are "asio:<driver name>". Everything else is a Windows
// device opened with getUserMedia and read by the worklet above. Either way
// `graph` is { kind, rate, start(), stop(), close() } and blocks go through
// handleBlock(), so metering and recording don't care which.

const ASIO = "asio:";
let asioDevices = [];
let asioScanned = false;

/** Scanning ASIO loads every ASIO driver, which takes a second or two, so it's only redone when asked. */
async function listDevices(rescanAsio = false) {
  const all = await navigator.mediaDevices.enumerateDevices();
  listOutputs(all);
  if (rescanAsio || !asioScanned) {
    asioDevices = await api.asioList().catch(() => []);
    asioScanned = true;
  }
  const inputs = all.filter((d) => d.kind === "audioinput" && d.deviceId !== "communications");
  const option = (value, label) => {
    const o = document.createElement("option");
    o.value = value;
    o.textContent = label;
    return o;
  };
  const groups = [];
  if (asioDevices.length) {
    const g = document.createElement("optgroup");
    g.label = "ASIO (best for an audio interface)";
    g.append(...asioDevices.map((d) => option(ASIO + d.name, `${d.name} (ASIO)`)));
    groups.push(g);
  }
  const w = document.createElement("optgroup");
  w.label = "Windows audio";
  w.append(...inputs.map((d, i) => option(d.deviceId, d.label || `Input ${i + 1}`)));
  groups.push(w);
  els.device.replaceChildren(...groups);
  return inputs;
}

/** The Scarlett's own entry, not Windows' "Default - …" alias for it, so the choice holds if the default changes. */
function findFocusrite(inputs) {
  const all = inputs.filter((d) => /scarlett|focusrite/i.test(d.label));
  return all.find((d) => d.deviceId !== "default") ?? all[0];
}

/** The Focusrite's ASIO driver, if it's installed and the interface is connected. */
function findFocusriteAsio() {
  const d = asioDevices.find((a) => /scarlett|focusrite/i.test(a.name));
  return d ? ASIO + d.name : undefined;
}

/**
 * Playback goes to the system default unless you pick something else, so
 * recording from the Scarlett never means switching Windows' output back.
 */
function listOutputs(all) {
  const outputs = all.filter((d) => d.kind === "audiooutput" && d.deviceId !== "default" && d.deviceId !== "communications");
  const def = all.find((d) => d.kind === "audiooutput" && d.deviceId === "default");
  const first = document.createElement("option");
  first.value = "";
  first.textContent = def?.label ? `System default (${def.label.replace(/^Default - /, "")})` : "System default";
  els.output.replaceChildren(
    first,
    ...outputs.map((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || `Output ${i + 1}`;
      return o;
    }),
  );
  // A saved output that's been unplugged falls back to the default.
  els.output.value = outputs.some((d) => d.deviceId === settings.outputId) ? settings.outputId : "";
  // The editor has the same list, so the device can be changed while previewing.
  els.edOutput.replaceChildren(...[...els.output.options].map((o) => o.cloneNode(true)));
  els.edOutput.value = els.output.value;
}

function capture(deviceId) {
  return navigator.mediaDevices.getUserMedia({
    audio: {
      deviceId: deviceId && deviceId !== "default" ? { exact: deviceId } : undefined,
      channelCount: { ideal: 2 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

function closeGraph() {
  const g = graph;
  graph = null;
  g?.close();
  editor?.inputChanged();
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = !message;
}

/**
 * Open an input and start the meters. With no id: the saved one, then the
 * Focusrite's ASIO driver, then the Focusrite as a Windows device, then the
 * Windows default.
 */
// One open at a time, and only the latest request: picking three devices (or
// rates) quickly opens the last one once, rather than all three in turn.
let openRequest = null;
let openLoop = null;
function openDevice(wantedId, { rescan = false } = {}) {
  openRequest = { wantedId, rescan: rescan || Boolean(openRequest?.rescan) };
  openLoop ??= (async () => {
    while (openRequest) {
      const req = openRequest;
      openRequest = null;
      await openDeviceNow(req.wantedId, req.rescan);
    }
    openLoop = null;
  })();
  return openLoop;
}

async function openDeviceNow(wantedId, rescan) {
  closeGraph();
  showError("");
  els.deviceInfo.textContent = "Connecting…";
  try {
    const inputs = await listDevices(rescan);
    const known = (id) => id && (id.startsWith(ASIO) ? asioDevices.some((d) => ASIO + d.name === id) : inputs.some((d) => d.deviceId === id));
    // A device you picked yourself wins; otherwise the Focusrite's ASIO driver beats whatever was used last.
    const picked = settings.devicePicked ? settings.deviceId : undefined;
    const id = [wantedId, picked, findFocusriteAsio(), settings.deviceId, findFocusrite(inputs)?.deviceId].find(known);
    if (id?.startsWith(ASIO)) await openAsio(id.slice(ASIO.length));
    else await openWindowsDevice(id);
  } catch (err) {
    closeGraph();
    const name = err?.name;
    showError(
      name === "NotFoundError" || name === "OverconstrainedError"
        ? "That input isn't available. Check the Scarlett is plugged in, then pick it from the list."
        : `Couldn't open the input: ${err?.message ?? err}`,
    );
    els.deviceInfo.textContent = "";
  }
  render();
}

async function openWindowsDevice(wantedId) {
  let id = wantedId;
  let stream = await capture(id);

  // Labels only show once access is granted, so look for the Scarlett again.
  if (!id) {
    const inputs = await listDevices();
    const focusrite = findFocusrite(inputs);
    if (focusrite && focusrite.deviceId !== stream.getAudioTracks()[0]?.getSettings().deviceId) {
      stream.getTracks().forEach((t) => t.stop());
      id = focusrite.deviceId;
      stream = await capture(id);
    }
  }

  const track = stream.getAudioTracks()[0];
  const ts = track.getSettings();
  const ctx = new AudioContext(ts.sampleRate ? { sampleRate: ts.sampleRate, latencyHint: "playback" } : { latencyHint: "playback" });
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  await ctx.audioWorklet.addModule(url);
  URL.revokeObjectURL(url);

  const source = ctx.createMediaStreamSource(stream);
  const node = new AudioWorkletNode(ctx, "capture", {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCountMode: "max",
    channelInterpretation: "discrete",
  });
  // A silent path to the output keeps the node running. Nothing is heard.
  const mute = ctx.createGain();
  mute.gain.value = 0;
  source.connect(node).connect(mute).connect(ctx.destination);
  node.port.onmessage = (e) => {
    const { peaks, data, final, channels } = e.data;
    if (channels && channels !== channelsIn) {
      channelsIn = channels;
      showDeviceInfo();
    }
    handleBlock(peaks, data, final);
  };
  await ctx.resume();

  graph = {
    kind: "windows",
    rate: ctx.sampleRate,
    start: async () => {
      await ctx.resume();
      node.port.postMessage("start");
    },
    // The worklet sends what's left of its block, marked final; that finishes the take.
    stop: () => node.port.postMessage("stop"),
    // For the editor's new tracks: the same capture, without a take file.
    startCapture: async () => {
      await ctx.resume();
      node.port.postMessage("start");
    },
    stopCapture: async () => {
      node.port.postMessage("stop");
      await new Promise((r) => setTimeout(r, 120));
    },
    inputLatency: (ts.latency ?? 0.01) + ctx.baseLatency,
    close: () => {
      node.port.onmessage = null;
      node.disconnect();
      stream.getTracks().forEach((t) => t.stop());
      void ctx.close();
    },
  };
  settings.deviceId = id || ts.deviceId;
  save();
  els.device.value = settings.deviceId ?? "";
  channelsIn = ts.channelCount ?? 0;
  showDeviceInfo();
  editor?.inputChanged();

  track.onended = () => {
    if (recording) void stopRecording();
    closeGraph();
    showError("The audio interface was disconnected. Plug it back in and pick it from the list.");
    render();
  };
}

async function openAsio(name) {
  const requested = settings.asioRate;
  const info = await api.asioOpen({ name, rate: requested });
  api.onAsioBlock((l, r) => {
    let pl = 0;
    let pr = 0;
    for (let i = 0; i < l.length; i++) {
      const a = l[i] < 0 ? -l[i] : l[i];
      const b = r[i] < 0 ? -r[i] : r[i];
      if (a > pl) pl = a;
      if (b > pr) pr = b;
    }
    handleBlock([pl, pr], [l, r], false);
  });
  api.onAsioError((message) => {
    if (recording) void finishRecording();
    closeGraph();
    showError(`The ASIO input stopped: ${message}`);
    render();
  });
  graph = {
    kind: "asio",
    rate: info.rate,
    rates: info.rates,
    start: async () => {},
    // Blocks arrive already captured, so the take ends with the last one in.
    stop: () => void finishRecording(),
    startCapture: async () => {},
    stopCapture: async () => {},
    // What the driver reports, through PortAudio.
    inputLatency: info.inputLatency ?? 0.02,
    close: () => {
      api.onAsioBlock(() => {});
      void api.asioClose();
    },
  };
  editor?.inputChanged();
  settings.deviceId = ASIO + name;
  // The driver can refuse a rate and fall back; record that, unless a newer choice is already waiting.
  if (!openRequest && info.rate !== requested) settings.asioRate = info.rate;
  save();
  els.device.value = settings.deviceId;
  channelsIn = info.channels;
  showDeviceInfo();
}

function showDeviceInfo() {
  if (!graph) return;
  const rate = graph.rate;
  els.monoWarning.hidden = channelsIn !== 1;
  if (graph.kind === "asio") {
    els.rate.hidden = false;
    els.rate.replaceChildren(
      ...graph.rates.map((r) => {
        const o = document.createElement("option");
        o.value = String(r);
        o.textContent = `${(r / 1000).toLocaleString()} kHz`;
        return o;
      }),
    );
    els.rate.value = String(rate);
    els.deviceInfo.textContent = "ASIO, inputs 1 and 2";
  } else {
    els.rate.hidden = true;
    els.deviceInfo.textContent = `${(rate / 1000).toLocaleString()} kHz, ${channelsIn === 1 ? "mono" : `${channelsIn} channels`}`;
  }
}

// ---------- Blocks ----------

/** While the editor records a track, it gets every block too, with the time it arrived. */
let overdubSink = null;
let editor = null;

function handleBlock(peaks, data, final) {
  if (data && overdubSink && data[0].length) overdubSink(data, performance.now());
  for (const ch of [0, 1]) {
    levels[ch] = Math.max(levels[ch], peaks[ch]);
    if (peaks[ch] >= 0.999 && !clipped[ch]) {
      clipped[ch] = true;
      els.rows[ch].querySelector(".clip").classList.add("on");
    }
  }
  if (data && recording && data[0].length) {
    recording.frames += data[0].length;
    for (const f of recording.files) {
      const bytes = encodeFrames(f.channels.map((c) => data[c]), recording.bits);
      api.write(f.id, bytes, wavHeader(f.channels.length, recording.rate, recording.bits, recording.frames));
    }
    els.timer.textContent = formatDuration(recording.frames / recording.rate);
  }
  if (final && recording) void finishRecording();
}

// ---------- Recording ----------

async function startRecording() {
  if (!graph || recording || stopping || !settings.armed.some(Boolean)) return;
  // Nothing plays while a take records.
  stopTakePlayback();
  const rate = graph.rate;
  // MP3 records as 24-bit WAV, safe on disk as it goes, and is converted when it stops.
  const mp3 = settings.bitDepth === "mp3";
  const bits = mp3 ? 24 : settings.bitDepth;
  const both = settings.armed[0] && settings.armed[1];
  const plan =
    both && !settings.split
      ? [{ suffix: "", channels: [0, 1] }]
      : [0, 1].filter((c) => settings.armed[c]).map((c) => ({ suffix: both ? `Input ${c + 1}` : "", channels: [c] }));

  // A funny animal name first, so takes are easy to tell apart: "WobblyYak Recording 2026-12-12 20-45-03".
  const animal = funnyName(shownTakes.map((t) => nameOf(t.base)).filter(Boolean));
  const baseName = `${animal} ${safeFileName(settings.name)} ${timestamp(new Date())}`;
  let opened;
  try {
    opened = await api.startTake({
      folder: settings.folder,
      baseName,
      files: plan.map((p) => ({ suffix: p.suffix, header: wavHeader(p.channels.length, rate, bits, 0) })),
    });
  } catch (err) {
    showError(`Couldn't create the file: ${err?.message ?? err}`);
    return;
  }
  recording = { files: plan.map((p, i) => ({ ...p, id: opened[i].id })), frames: 0, rate, bits, mp3 };
  for (const ch of [0, 1]) {
    clipped[ch] = false;
    els.rows[ch].querySelector(".clip").classList.remove("on");
  }
  els.timer.textContent = "0:00";
  await graph.start();
  render();
  void refreshTakes();
}

function stopRecording() {
  if (!recording || stopping) return;
  stopping = true;
  render();
  if (graph) graph.stop();
  else void finishRecording();
}

async function finishRecording() {
  const r = recording;
  if (!r) return;
  recording = null;
  stopping = false;
  const paths = await api.stopTake(r.files.map((f) => f.id));
  render();
  if (r.mp3) await convertToMp3(paths);
  await refreshTakes();
}

/** A finished take's WAV files to 320 kbps MP3; each WAV then goes to the Recycle Bin. */
async function convertToMp3(paths) {
  els.hint.textContent = "Converting to MP3…";
  converting = true;
  render();
  try {
    for (const p of paths) {
      const wav = decodeWav(await api.readFile(p));
      const name = p.split(/[\\/]/).pop().replace(/\.wav$/i, "");
      await api.writeMp3({ folder: settings.folder, base: name, channels: wav.channels, rate: wav.sampleRate, kbps: 320 });
      await api.trashTake(p);
    }
  } catch (err) {
    showError(`Couldn't make the MP3 (the WAV is kept): ${err?.message ?? err}`);
  } finally {
    converting = false;
    render();
  }
}
let converting = false;

// ---------- Meters ----------

function setupMeters() {
  for (const row of els.rows) {
    const meter = row.querySelector(".meter");
    for (const db of TICKS.slice(0, -1)) {
      const t = document.createElement("div");
      t.className = "tick";
      t.style.left = `${(1 - db / FLOOR_DB) * 100}%`;
      meter.append(t);
    }
  }
  els.scale.replaceChildren(
    ...TICKS.map((db) => {
      const s = document.createElement("span");
      s.textContent = db;
      s.style.left = `${(1 - db / FLOOR_DB) * 100}%`;
      return s;
    }),
  );

  const shown = [0, 0];
  const holds = [
    { v: 0, t: 0 },
    { v: 0, t: 0 },
  ];
  const covers = els.rows.map((r) => r.querySelector(".cover"));
  const holdEls = els.rows.map((r) => r.querySelector(".hold"));
  let last = performance.now();
  const tick = (now) => {
    const dt = (now - last) / 1000;
    last = now;
    for (const ch of [0, 1]) {
      const incoming = levels[ch];
      levels[ch] = 0;
      // Fall about 24 dB a second.
      shown[ch] = Math.max(incoming, shown[ch] * Math.pow(10, (-24 * dt) / 20));
      const hold = holds[ch];
      if (incoming >= hold.v || now - hold.t > 1500) {
        hold.v = incoming >= hold.v ? incoming : shown[ch];
        hold.t = now;
      }
      covers[ch].style.transform = `scaleX(${1 - meterPosition(shown[ch], FLOOR_DB)})`;
      const pos = meterPosition(hold.v, FLOOR_DB);
      holdEls[ch].style.left = `${pos * 100}%`;
      holdEls[ch].style.opacity = pos > 0.01 ? "1" : "0";
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

// ---------- Rendering controls ----------

function render() {
  const busy = Boolean(recording) || stopping;
  const [a, b] = settings.armed;
  els.rows.forEach((row, ch) => {
    const arm = row.querySelector(".arm");
    arm.setAttribute("aria-pressed", String(settings.armed[ch]));
    arm.disabled = busy;
    arm.title = settings.armed[ch] ? "Will record. Click to leave this input out." : "Won't record. Click to include this input.";
    row.classList.toggle("off", !settings.armed[ch]);
  });
  els.record.classList.toggle("on", busy);
  for (const b of document.querySelectorAll("#takes .player .play")) {
    b.disabled = busy;
    if (busy) b.title = "Takes don't play while recording";
  }
  document.body.classList.toggle("recording", busy);
  els.record.setAttribute("aria-label", busy ? "Stop recording" : "Start recording");
  els.record.disabled = !graph || (!busy && !(a || b));
  els.timer.classList.toggle("on", busy);
  els.device.disabled = busy;
  els.rate.disabled = busy;
  els.split.checked = settings.split;
  els.split.disabled = busy || !(a && b);
  els.bits.disabled = busy;
  if (converting) {
    els.record.disabled = true;
    els.hint.textContent = "Converting to MP3…";
  }
  els.name.disabled = busy;
  els.chooseFolder.disabled = busy;
  els.folder.textContent = settings.folder;
  els.folder.title = settings.folder;
  els.hint.textContent = !graph
    ? "Connect an input to record."
    : !(a || b)
      ? "Turn on Input 1 or Input 2 to record."
      : busy
        ? "Recording. Space or the button stops."
        : `Space or the button starts. ${a && b ? (settings.split ? "Each input gets its own mono file." : "Input 1 goes left, Input 2 right, in one stereo file.") : `Input ${a ? 1 : 2} records to a mono file.`}`;
}

// ---------- Takes ----------
//
// One row per take. Inputs recorded as separate files are one take (takes.js):
// one name, one player that plays them together, one Edit, one Delete. The
// files stay separate on disk.

let shownTakes = [];

async function refreshTakes() {
  if (editor.isOpen()) return;
  const list = await api.listTakes(settings.folder);
  const takes = groupTakes(list);
  shownTakes = takes;
  els.deleteAll.hidden = takes.length === 0;
  els.noTakes.hidden = takes.length > 0;
  els.takeCount.textContent = takes.length ? `(${takes.length})` : "";
  els.takes.replaceChildren(...takes.map(takeItem));
}

/** Every take in the folder to the Recycle Bin, once you've said yes. One still recording stays. */
async function deleteAllTakes() {
  const takes = shownTakes.filter((t) => !t.files.some((f) => f.recording));
  if (!takes.length) return;
  const files = takes.flatMap((t) => t.files);
  els.deleteAllText.textContent =
    `All ${takes.length} take${takes.length === 1 ? "" : "s"} in this folder (${files.length} file${files.length === 1 ? "" : "s"}) will go to the Recycle Bin. ` +
    "You can restore them from there.";
  els.deleteAllConfirm.textContent = `Delete ${takes.length} take${takes.length === 1 ? "" : "s"}`;
  els.deleteAllDialog.returnValue = "";
  els.deleteAllDialog.showModal();
  const answer = await new Promise((resolve) => els.deleteAllDialog.addEventListener("close", () => resolve(els.deleteAllDialog.returnValue), { once: true }));
  if (answer !== "delete") return;
  stopTakePlayback();
  els.deleteAll.disabled = true;
  let failed = 0;
  for (const f of files) {
    try {
      await api.trashTake(f.path);
    } catch {
      failed++;
    }
  }
  els.deleteAll.disabled = false;
  if (failed) showError(`Couldn't delete ${failed} file${failed === 1 ? "" : "s"}; they may be open in another program.`);
  await refreshTakes();
}

function button(label, className, onClick) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = className;
  b.textContent = label;
  b.addEventListener("click", onClick);
  return b;
}

function takeItem(take) {
  const li = document.createElement("li");
  const files = take.files;
  const busy = files.some((f) => f.recording);
  const infos = files.map((f) => readWavInfo(f.head));
  const info = infos[0];

  const name = document.createElement("input");
  name.type = "text";
  name.className = "take-name";
  name.value = take.base;
  name.spellcheck = false;
  name.setAttribute("aria-label", "Take name");
  name.title = files.length > 1 ? "Click to rename; renames every file of this take" : "Click to rename the file";
  name.disabled = busy;
  const commit = async () => {
    const next = safeFileName(name.value);
    if (next === take.base) {
      name.value = take.base;
      return;
    }
    try {
      const names = renamedFiles(take, next);
      for (let i = 0; i < files.length; i++) await api.renameTake(files[i].path, names[i]);
      // Its project (the edit) goes with it.
      await api.renameProject(settings.folder, take.base, next);
    } catch (err) {
      showError(`Couldn't rename: ${err?.message ?? err}`);
    }
    await refreshTakes();
  };
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") name.blur();
    if (e.key === "Escape") {
      name.value = take.base;
      name.blur();
    }
  });
  name.addEventListener("blur", commit);

  const edit = button("Edit", "primary", () => void openInEditor(take));
  edit.title = "Opens the take to cut, add tracks and effects, check loudness and export";
  edit.disabled = busy || Boolean(recording);
  const show = button("Show in folder", "secondary", () => api.showTake(files[0].path));
  show.title = "Shows the file in File Explorer";
  const del = button("Delete", "danger", async () => {
    stopTakePlayback();
    for (const f of files) await api.trashTake(f.path);
    await api.trashProject(settings.folder, take.base);
    await refreshTakes();
  });
  del.disabled = busy;
  del.title = files.length > 1 ? "Moves all its files to the Recycle Bin" : "Moves the file to the Recycle Bin";

  const meta = document.createElement("div");
  meta.className = "meta";
  meta.title = "Length, tracks, format, size and when it was recorded";
  const parts = [];
  if (busy) parts.push("Recording…");
  else if (info) parts.push(formatDuration(Math.min(...infos.filter(Boolean).map((i) => i.seconds))));
  else if (isMp3(files[0])) parts.push(`about ${formatDuration(mp3Seconds(files[0]))}`);
  if (take.inputs) parts.push(`${take.inputs.map((n) => `Input ${n}`).join(" + ")}, separate files`);
  else if (info) parts.push(info.channels === 1 ? "mono" : info.channels === 2 ? "stereo" : `${info.channels} ch`);
  if (isMp3(files[0])) parts.push("MP3 320 kbps");
  if (take.tracks.length) parts.push(`${take.tracks.length} added track${take.tracks.length > 1 ? "s" : ""}`);
  if (info) {
    parts.push(info.bitDepth === 32 ? "32-bit float" : `${info.bitDepth}-bit`);
    parts.push(`${(info.sampleRate / 1000).toLocaleString()} kHz`);
  }
  parts.push(`${(files.reduce((n, f) => n + f.size, 0) / 1024 / 1024).toFixed(1)} MB`);
  parts.push(new Date(Math.max(...files.map((f) => f.modified))).toLocaleString());
  meta.replaceChildren(
    ...parts.map((p) => {
      const span = document.createElement("span");
      span.textContent = p;
      return span;
    }),
  );

  li.append(name, edit, show, del, meta);
  if (!busy) li.append(takePlayer(take));
  return li;
}

// ---------- Playing takes ----------
//
// Every input of a take, decoded and started on the same clock so they play
// in sync, through the "Play back on" device. One take plays at a time.

let playCtx = null;
let playOut = null; // playCtx's volume control, everything plays through it

/** 0..100 on the slider to a gain: 100 is as recorded, on a curve that feels even, 0 silent. */
function volumeGain(v = settings.playVolume) {
  return Math.pow(Math.max(0, v) / 100, 2);
}
let nowPlaying = null; // { take, sources, startedAt, offset, ui }

async function playbackContext() {
  if (!playCtx || playCtx.state === "closed") {
    playCtx = new AudioContext({ latencyHint: "playback" });
    playOut = null;
  }
  const r = await routeContext(playCtx, els.output.value, () => new AudioContext({ latencyHint: "playback" }));
  if (!r.routed) showError(`${els.output.selectedOptions[0]?.textContent ?? "That output"} didn't respond, so this is playing on the system default.`);
  if (r.ctx !== playCtx || !playOut) {
    playCtx = r.ctx;
    playOut = playCtx.createGain();
    playOut.connect(playCtx.destination);
  }
  playOut.gain.value = volumeGain();
  await playCtx.resume();
  return playCtx;
}

/** Decoded once per take and kept while it's on screen. */
const decodedTakes = new WeakMap();
const isMp3 = (f) => /\.mp3$/i.test(f.name);
/** Our MP3s are 320 kbps constant, so the size gives the length. */
const mp3Seconds = (f) => (f.size * 8) / 320000;

async function decodeTake(take, ctx) {
  let buffers = decodedTakes.get(take);
  if (buffers) return buffers;
  buffers = [];
  for (const f of take.files) {
    const bytes = await api.readFile(f.path);
    if (isMp3(f)) {
      buffers.push(await ctx.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)));
      continue;
    }
    const wav = decodeWav(bytes);
    const len = wav.channels[0]?.length ?? 0;
    const buf = ctx.createBuffer(wav.channels.length, Math.max(1, len), wav.sampleRate);
    wav.channels.forEach((ch, i) => buf.copyToChannel(ch, i));
    buffers.push(buf);
  }
  decodedTakes.set(take, buffers);
  return buffers;
}

function stopTakePlayback() {
  const p = nowPlaying;
  nowPlaying = null;
  if (!p) return;
  for (const s of p.sources) {
    s.onended = null;
    try {
      s.stop();
    } catch {
      // Already stopped.
    }
  }
  p.ui.update(takePosition(p), false);
}

/** Seconds into the take, going round to the start when looping. */
function takePosition(p) {
  const elapsed = Math.max(0, playCtx.currentTime - p.startedAt);
  return p.loop ? loopPosition(p.offset, elapsed, 0, p.duration) : Math.min(p.duration, p.offset + elapsed);
}

/** Loop on or off, everywhere; a take that's playing carries on from where it is, the new way. */
function setLoop(on) {
  settings.loop = on;
  save();
  for (const b of document.querySelectorAll("#takes .loop")) b.setAttribute("aria-pressed", String(on));
  if (nowPlaying) {
    const p = nowPlaying;
    void playTake(p.take, p.ui, takePosition(p));
  }
}

async function playTake(take, ui, from) {
  stopTakePlayback();
  // Takes don't play while one is recording.
  if (recording || stopping) return;
  const ctx = await playbackContext();
  const buffers = await decodeTake(take, ctx);
  const duration = Math.min(...buffers.map((b) => b.duration));
  const offset = from >= duration - 0.05 ? 0 : from;
  const when = ctx.currentTime + 0.05;
  const sources = buffers.map((b) => {
    const s = ctx.createBufferSource();
    s.buffer = b;
    // Everything plays in the middle. A take of both inputs is one stereo file with Input 1 on the
    // left and Input 2 on the right, so its channels are added into one, heard in both ears, the
    // way the editor starts every track centred; separate inputs are mono files already.
    const center = ctx.createGain();
    center.channelCount = 1;
    center.channelCountMode = "explicit";
    center.channelInterpretation = "discrete";
    if (b.numberOfChannels > 1) {
      const split = ctx.createChannelSplitter(b.numberOfChannels);
      s.connect(split);
      for (let c = 0; c < b.numberOfChannels; c++) split.connect(center, c);
    } else s.connect(center);
    center.connect(playOut);
    if (settings.loop) {
      s.loop = true;
      s.loopStart = 0;
      s.loopEnd = duration;
      s.start(when, offset);
    } else {
      s.start(when, offset, duration - offset);
    }
    return s;
  });
  nowPlaying = { take, sources, startedAt: when, offset, ui, duration, loop: settings.loop };
  sources[0].onended = () => {
    if (nowPlaying?.sources !== sources) return;
    nowPlaying = null;
    ui.update(0, false);
  };
  const tick = () => {
    if (nowPlaying?.sources !== sources) return;
    ui.update(takePosition(nowPlaying), true);
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

function takePlayer(take) {
  const wrap = document.createElement("div");
  wrap.className = "player";
  const info = readWavInfo(take.files[0].head);
  const total = Math.min(...take.files.map((f) => readWavInfo(f.head)?.seconds ?? (isMp3(f) ? mp3Seconds(f) : 0))) || info?.seconds || 0;

  const play = button("Play", "secondary play", () => {
    if (nowPlaying?.take === take) stopTakePlayback();
    else void playTake(take, ui, Number(seek.value)).catch((err) => showError(`Couldn't play: ${err?.message ?? err}`));
  });
  play.title = take.files.length > 1 ? "Plays every track of the take together" : "Plays the take";
  if (recording || stopping) {
    play.disabled = true;
    play.title = "Takes don't play while recording";
  }
  const seek = document.createElement("input");
  seek.type = "range";
  seek.title = "Drag to move through the take";
  seek.min = "0";
  seek.max = String(total);
  seek.step = "0.01";
  seek.value = "0";
  seek.setAttribute("aria-label", "Position");
  const time = document.createElement("span");
  time.className = "time";
  time.title = "Position, and the take's length";
  const ui = {
    update(pos, playing) {
      seek.value = String(Math.min(total, pos));
      time.textContent = `${formatDuration(pos)} / ${formatDuration(total)}`;
      play.textContent = playing ? "Pause" : "Play";
    },
  };
  seek.addEventListener("input", () => {
    if (nowPlaying?.take === take) void playTake(take, ui, Number(seek.value));
    else ui.update(Number(seek.value), false);
  });
  ui.update(0, false);
  const loop = button("Loop", "secondary loop", () => {
    setLoop(!settings.loop);
    editor.loopChanged();
  });
  loop.setAttribute("aria-pressed", String(settings.loop));
  loop.title = "Start again from the beginning at the end";
  wrap.append(play, loop, seek, time);
  if (take.files.length > 1) {
    const label = document.createElement("span");
    label.className = "muted small-label";
    label.textContent = `${take.files.length} inputs together`;
    wrap.append(label);
  }
  return wrap;
}

// ---------- Editor ----------

// `let` and set here: the device code above runs (and asks for it) before this point.
editor = createEditor({
  api,
  getOutputId: () => els.output.value,
  getVolume: () => volumeGain(),
  getLoop: () => settings.loop,
  capture: {
    available: () => Boolean(graph) && !recording,
    rate: () => graph.rate,
    inputLatency: () => graph.inputLatency ?? 0.02,
    start: async (onBlock) => {
      overdubSink = onBlock;
      await graph.startCapture();
    },
    stop: async () => {
      await graph?.stopCapture();
      overdubSink = null;
    },
  },
  setLoop: (on) => setLoop(on),
  onClose: () => {
    els.recorderView.hidden = false;
    void refreshTakes();
  },
});

async function openInEditor(take) {
  stopTakePlayback();
  showError("");
  try {
    els.recorderView.hidden = true;
    await editor.open(
      take.files.map((f, i) => ({ path: f.path, name: f.name, role: take.roles[i] })),
      settings.folder,
      take.base,
    );
  } catch (err) {
    els.recorderView.hidden = false;
    showError(`Couldn't open ${take.base}: ${err?.message ?? err}`);
  }
}

// ---------- Wiring ----------

els.bits.replaceChildren(
  ...BIT_DEPTHS.map((b) => {
    const o = document.createElement("option");
    o.value = String(b.value);
    o.textContent = `WAV ${b.label}`;
    return o;
  }),
);
els.bits.append(Object.assign(document.createElement("option"), { value: "mp3", textContent: "MP3 320 kbps" }));
els.bits.value = String(settings.bitDepth);
els.name.value = settings.name;

els.bits.addEventListener("change", () => {
  settings.bitDepth = els.bits.value === "mp3" ? "mp3" : Number(els.bits.value);
  save();
});
els.name.addEventListener("change", () => {
  settings.name = safeFileName(els.name.value);
  els.name.value = settings.name;
  save();
});
els.split.addEventListener("change", () => {
  settings.split = els.split.checked;
  save();
  render();
});
els.device.addEventListener("change", () => {
  settings.devicePicked = true;
  save();
  void openDevice(els.device.value);
});
els.rate.addEventListener("change", () => {
  settings.asioRate = Number(els.rate.value);
  save();
  void openDevice(settings.deviceId);
});
els.playVolume.value = String(settings.playVolume);
els.playVolumeValue.textContent = `${settings.playVolume}%`;
els.playVolume.addEventListener("input", () => {
  settings.playVolume = Number(els.playVolume.value);
  els.playVolumeValue.textContent = `${settings.playVolume}%`;
  save();
  if (playOut) playOut.gain.setTargetAtTime(volumeGain(), playCtx.currentTime, 0.02);
  editor.volumeChanged();
});
els.deleteAll.addEventListener("click", () => void deleteAllTakes());
els.edOutput.addEventListener("change", () => {
  els.output.value = els.edOutput.value;
  els.output.dispatchEvent(new Event("change"));
});
els.output.addEventListener("change", () => {
  els.edOutput.value = els.output.value;
  settings.outputId = els.output.value;
  save();
  // The next Play goes to the new device.
  stopTakePlayback();
  editor.outputChanged();
});
els.rows.forEach((row, ch) => {
  row.querySelector(".arm").addEventListener("click", () => {
    settings.armed[ch] = !settings.armed[ch];
    save();
    render();
  });
  row.querySelector(".clip").addEventListener("click", (e) => {
    clipped[ch] = false;
    e.currentTarget.classList.remove("on");
  });
});
els.record.addEventListener("click", () => (recording ? stopRecording() : void startRecording()));
els.chooseFolder.addEventListener("click", async () => {
  const folder = await api.chooseFolder(settings.folder);
  if (!folder) return;
  settings.folder = folder;
  save();
  render();
  await refreshTakes();
});
els.openFolder.addEventListener("click", () => api.openFolder(settings.folder));

// Space starts and stops, unless you're typing or in a list.
window.addEventListener("keydown", (e) => {
  if (e.code !== "Space" || e.repeat || editor.isOpen()) return;
  const t = e.target;
  if (t instanceof HTMLElement && (t.isContentEditable || ["INPUT", "TEXTAREA", "SELECT", "AUDIO"].includes(t.tagName))) {
    if (!(t instanceof HTMLInputElement && t.type === "checkbox")) return;
  }
  e.preventDefault();
  // A focused button would also click on keyup.
  document.activeElement?.blur?.();
  if (recording) stopRecording();
  else void startRecording();
});

navigator.mediaDevices.addEventListener("devicechange", async () => {
  await listDevices();
  if (graph) els.device.value = settings.deviceId ?? "";
  // The Scarlett came back (or arrived): connect to it if nothing is open.
  if (!graph && !recording) void openDevice(undefined, { rescan: true });
});

window.addEventListener("focus", () => void refreshTakes());

(async () => {
  if (!settings.folder) {
    settings.folder = await api.defaultFolder();
    save();
  }
  setupMeters();
  render();
  await openDevice(undefined, { rescan: true });
  await refreshTakes();
})();
