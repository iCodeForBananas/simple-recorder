// The Recorder window: pick an input, watch the meters, record to WAV.
//
// Audio comes in through getUserMedia with the voice-call treatments (echo
// cancellation, noise suppression, auto gain) off; left on, Chromium folds the
// interface down to one processed channel. An AudioWorklet hands back the raw
// float samples in blocks; each block is encoded here and streamed to disk by
// the main process, so a take of any length costs no memory.

import { BIT_DEPTHS, encodeFrames, formatDuration, meterPosition, readWavInfo, safeFileName, timestamp, wavHeader } from "./wav.js";
import { createEditor } from "./editor.js";

const api = window.recorder;
const SETTINGS_KEY = "recorder-settings";
const BLOCK = 2048;
const FLOOR_DB = -60;
const TICKS = [-48, -36, -24, -12, -6, -3, 0];

const $ = (sel) => document.querySelector(sel);
const els = {
  device: $("#device"),
  output: $("#output"),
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

let graph = null; // { ctx, stream, node }
let channelsIn = 0;
let recording = null; // { files: [{ id, channels: [0] | [1] | [0, 1], numChannels }], frames, rate, bits }
let stopping = false;
let lastTakes = [];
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

async function listDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  listOutputs(all);
  const inputs = all.filter((d) => d.kind === "audioinput" && d.deviceId !== "communications");
  els.device.replaceChildren(
    ...inputs.map((d, i) => {
      const o = document.createElement("option");
      o.value = d.deviceId;
      o.textContent = d.label || `Input ${i + 1}`;
      return o;
    }),
  );
  return inputs;
}

/** The Scarlett's own entry, not Windows' "Default - …" alias for it, so the choice holds if the default changes. */
function findFocusrite(inputs) {
  const all = inputs.filter((d) => /scarlett|focusrite/i.test(d.label));
  return all.find((d) => d.deviceId !== "default") ?? all[0];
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
}

function applyOutput(audio) {
  const id = els.output.value;
  if (audio.sinkId !== id) audio.setSinkId(id).catch(() => {});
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
  if (!g) return;
  g.node.port.onmessage = null;
  g.node.disconnect();
  g.stream.getTracks().forEach((t) => t.stop());
  void g.ctx.close();
}

function showError(message) {
  els.error.textContent = message;
  els.error.hidden = !message;
}

/** Open a device and start the meters. With no id: the saved one, then a Focusrite, then the default. */
async function openDevice(wantedId) {
  closeGraph();
  showError("");
  els.deviceInfo.textContent = "Connecting…";
  try {
    let inputs = await listDevices();
    let id = inputs.some((d) => d.deviceId === wantedId) ? wantedId : undefined;
    if (!id) {
      const focusrite = findFocusrite(inputs);
      id = inputs.find((d) => d.deviceId === settings.deviceId)?.deviceId ?? focusrite?.deviceId;
    }
    let stream = await capture(id);

    // Labels only show once access is granted, so look for the Scarlett again.
    if (!id) {
      inputs = await listDevices();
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
    node.port.onmessage = onBlock;
    await ctx.resume();

    graph = { ctx, stream, node };
    settings.deviceId = id || ts.deviceId;
    save();
    els.device.value = settings.deviceId ?? "";
    channelsIn = ts.channelCount ?? 0;
    showDeviceInfo();

    track.onended = () => {
      if (recording) void stopRecording();
      closeGraph();
      showError("The audio interface was disconnected. Plug it back in and pick it from the list.");
      render();
    };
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

function showDeviceInfo() {
  if (!graph) return;
  const rate = graph.ctx.sampleRate;
  els.deviceInfo.textContent = `${(rate / 1000).toLocaleString()} kHz · ${channelsIn === 1 ? "mono" : `${channelsIn} channels`}`;
  els.monoWarning.hidden = channelsIn !== 1;
}

// ---------- Blocks from the audio thread ----------

function onBlock(e) {
  const { peaks, data, final, channels } = e.data;
  for (const ch of [0, 1]) {
    levels[ch] = Math.max(levels[ch], peaks[ch]);
    if (peaks[ch] >= 0.999 && !clipped[ch]) {
      clipped[ch] = true;
      els.rows[ch].querySelector(".clip").classList.add("on");
    }
  }
  if (channels && channels !== channelsIn) {
    channelsIn = channels;
    showDeviceInfo();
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
  await graph.ctx.resume();
  const rate = graph.ctx.sampleRate;
  const bits = settings.bitDepth;
  const both = settings.armed[0] && settings.armed[1];
  const plan =
    both && !settings.split
      ? [{ suffix: "", channels: [0, 1] }]
      : [0, 1].filter((c) => settings.armed[c]).map((c) => ({ suffix: both ? `Input ${c + 1}` : "", channels: [c] }));

  const baseName = `${safeFileName(settings.name)} ${timestamp(new Date())}`;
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
  recording = { files: plan.map((p, i) => ({ ...p, id: opened[i].id })), frames: 0, rate, bits };
  for (const ch of [0, 1]) {
    clipped[ch] = false;
    els.rows[ch].querySelector(".clip").classList.remove("on");
  }
  els.timer.textContent = "0:00";
  graph.node.port.postMessage("start");
  render();
  void refreshTakes();
}

function stopRecording() {
  if (!recording || stopping) return;
  stopping = true;
  render();
  if (graph) graph.node.port.postMessage("stop");
  else void finishRecording();
}

async function finishRecording() {
  const r = recording;
  recording = null;
  stopping = false;
  await api.stopTake(r.files.map((f) => f.id));
  render();
  await refreshTakes();
}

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
  els.record.setAttribute("aria-label", busy ? "Stop recording" : "Start recording");
  els.record.disabled = !graph || (!busy && !(a || b));
  els.timer.classList.toggle("on", busy);
  els.device.disabled = busy;
  els.split.checked = settings.split;
  els.split.disabled = busy || !(a && b);
  els.bits.disabled = busy;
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

async function refreshTakes() {
  if (editor.isOpen()) return;
  const list = await api.listTakes(settings.folder);
  lastTakes = list;
  els.noTakes.hidden = list.length > 0;
  els.takeCount.textContent = list.length ? `(${list.length})` : "";
  els.takes.replaceChildren(...list.map(takeItem));
}

function takeItem(t) {
  const li = document.createElement("li");
  const info = readWavInfo(t.head);
  const base = t.name.replace(/\.wav$/i, "");

  const name = document.createElement("input");
  name.type = "text";
  name.className = "take-name";
  name.value = base;
  name.spellcheck = false;
  name.setAttribute("aria-label", "Take name");
  name.disabled = t.recording;
  const commit = async () => {
    const next = safeFileName(name.value);
    if (next === base) {
      name.value = base;
      return;
    }
    try {
      await api.renameTake(t.path, next);
    } catch (err) {
      showError(`Couldn't rename: ${err?.message ?? err}`);
    }
    await refreshTakes();
  };
  name.addEventListener("keydown", (e) => {
    if (e.key === "Enter") name.blur();
    if (e.key === "Escape") {
      name.value = base;
      name.blur();
    }
  });
  name.addEventListener("blur", commit);

  const show = document.createElement("button");
  show.type = "button";
  show.className = "secondary";
  show.textContent = "Show in folder";
  show.addEventListener("click", () => api.showTake(t.path));

  const edit = document.createElement("button");
  edit.type = "button";
  edit.className = "primary";
  edit.textContent = "Edit";
  edit.disabled = t.recording || Boolean(recording);
  edit.addEventListener("click", () => void openInEditor(t));

  const del = document.createElement("button");
  del.type = "button";
  del.className = "danger";
  del.textContent = "Delete";
  del.disabled = t.recording;
  del.title = "Moves the file to the Recycle Bin";
  del.addEventListener("click", async () => {
    await api.trashTake(t.path);
    await refreshTakes();
  });

  const meta = document.createElement("div");
  meta.className = "meta";
  const parts = [];
  if (t.recording) parts.push("Recording…");
  else if (info) parts.push(formatDuration(info.seconds));
  if (info) {
    parts.push(info.channels === 1 ? "mono" : info.channels === 2 ? "stereo" : `${info.channels} ch`);
    parts.push(info.bitDepth === 32 ? "32-bit float" : `${info.bitDepth}-bit`);
    parts.push(`${(info.sampleRate / 1000).toLocaleString()} kHz`);
  }
  parts.push(`${(t.size / 1024 / 1024).toFixed(1)} MB`);
  parts.push(new Date(t.modified).toLocaleString());
  meta.textContent = parts.join(" · ");

  li.append(name, edit, show, del, meta);
  if (!t.recording) {
    const audio = document.createElement("audio");
    audio.controls = true;
    audio.preload = "metadata";
    audio.src = `${t.url}?v=${t.modified}`;
    applyOutput(audio);
    li.append(audio);
  }
  return li;
}

// ---------- Editor ----------

const editor = createEditor({
  api,
  getOutputId: () => els.output.value,
  onClose: () => {
    els.recorderView.hidden = false;
    void refreshTakes();
  },
});

/** A take recorded as separate files opens with its other input alongside. */
async function openInEditor(t) {
  const m = t.name.match(/^(.*) - Input (\d+)\.wav$/i);
  const files = m
    ? lastTakes
        .filter((o) => o.name.toLowerCase().startsWith(`${m[1]} - input `.toLowerCase()) && /^.* - Input \d+\.wav$/i.test(o.name) && !o.recording)
        .sort((a, b) => a.name.localeCompare(b.name))
    : [t];
  document.querySelectorAll("#takes audio").forEach((a) => a.pause());
  showError("");
  try {
    els.recorderView.hidden = true;
    await editor.open(
      files.map((f) => ({ path: f.path, name: f.name })),
      settings.folder,
    );
  } catch (err) {
    els.recorderView.hidden = false;
    showError(`Couldn't open ${t.name}: ${err?.message ?? err}`);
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
els.bits.value = String(settings.bitDepth);
els.name.value = settings.name;

els.bits.addEventListener("change", () => {
  settings.bitDepth = Number(els.bits.value);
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
els.device.addEventListener("change", () => void openDevice(els.device.value));
els.output.addEventListener("change", () => {
  settings.outputId = els.output.value;
  save();
  document.querySelectorAll("#takes audio").forEach(applyOutput);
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
  const inputs = await listDevices();
  if (graph) els.device.value = settings.deviceId ?? "";
  // The Scarlett came back (or arrived): connect to it if nothing is open.
  if (!graph && !recording) {
    const focusrite = inputs.find((d) => d.deviceId === settings.deviceId) ?? findFocusrite(inputs);
    if (focusrite) void openDevice(focusrite.deviceId);
  }
});

window.addEventListener("focus", () => void refreshTakes());

(async () => {
  if (!settings.folder) {
    settings.folder = await api.defaultFolder();
    save();
  }
  setupMeters();
  render();
  await openDevice(settings.deviceId);
  await refreshTakes();
})();
