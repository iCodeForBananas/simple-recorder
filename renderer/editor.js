// The editor: a take's inputs as waveforms, one lane each, on one timeline.
// Select, cut, crop, split into parts, undo, and export WAV. The take on disk
// is never touched; edits are a list of clips (edit.js) until exported.
//
// A take recorded as separate files ("… - Input 1.wav", "… - Input 2.wav")
// opens as one: both lanes, edited together, so they stay in sync.

import {
  bakeSegments,
  buildPeaks,
  crop,
  cut,
  joinPositions,
  loopPosition,
  rangeMinMax,
  render,
  repeatsToFill,
  snap,
  segmentAt,
  segmentEnd,
  segmentLength,
  sourceFrame,
  splitSegment,
  timelineLength,
  timelinePosition,
  trimSilence,
  wholeClip,
} from "./edit.js";
import { BIT_DEPTHS, addChunks, decodeWav, encodeFrames, readChunks, safeFileName, wavHeader } from "./wav.js";
import { EFFECTS, EQ, EQ_RANGE, PITCH_RANGE, PRESETS, activeEffects, intervalLabel, buildMix, eqCurve, prepareEffects, defaultFx, defaultFxFor, defaultMaster, panLabel, tailSeconds, withEffect, withPreset, withoutEffect } from "./effects.js";
import { TARGETS, limit, measure, serviceAdjustment } from "./loudness.js";
import { routeContext } from "./output.js";
import { refreshTip } from "./tips.js";
import { HISTORY, restoreProject, serializeProject, validSegs } from "./project.js";

const RULER = 24;
const LOUD_H = 96; // the loudness lane under the waveforms
const LOUD_TOP = -2; // LUFS at the top of that lane
const LOUD_BOTTOM = -30; // and at the bottom: songs live around −8 to −20
const TARGET_KEY = "recorder-loudness-target";
const PEAK_BUCKET = 256;
const FADE_SECONDS = 0.004;
const COLORS = {
  bg: "#12151b",
  lane: "#171b22",
  line: "#2d3440",
  wave: "#4fd08c",
  waveSel: "#b4f0cf",
  sel: "rgba(124, 196, 255, 0.14)",
  selEdge: "rgba(124, 196, 255, 0.75)",
  playhead: "#ffffff",
  cutMark: "rgba(255, 255, 255, 0.28)",
  part: "#f2b33d",
  text: "#8d96a8",
};

const $ = (sel) => document.querySelector(sel);

/** 1:23.456 */
function clock(seconds) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, "0")}`;
}

export function createEditor({ api, getOutputId, getVolume, getLoop, setLoop, capture, onClose }) {
  const els = {
    view: $("#editor-view"),
    back: $("#ed-back"),
    title: $("#ed-title"),
    info: $("#ed-info"),
    play: $("#ed-play"),
    loop: $("#ed-loop"),
    cut: $("#ed-cut"),
    crop: $("#ed-crop"),
    split: $("#ed-split"),
    delSeg: $("#ed-del-seg"),
    undo: $("#ed-undo"),
    redo: $("#ed-redo"),
    zoomIn: $("#ed-zoom-in"),
    zoomOut: $("#ed-zoom-out"),
    fit: $("#ed-fit"),
    scroller: $("#ed-scroller"),
    spacer: $("#ed-spacer"),
    canvas: $("#ed-canvas"),
    pos: $("#ed-pos"),
    sel: $("#ed-sel"),
    len: $("#ed-len"),
    name: $("#ed-name"),
    separate: $("#ed-separate"),
    separateWrap: $("#ed-sep-wrap"),
    bits: $("#ed-bits"),
    exportBtn: $("#ed-export"),
    target: $("#ld-target"),
    integrated: $("#ld-integrated"),
    delta: $("#ld-delta"),
    truePeak: $("#ld-peak"),
    shortTerm: $("#ld-short"),
    loudest: $("#ld-loudest"),
    integratedStat: $("#ld-integrated").closest(".stat"),
    peakStat: $("#ld-peak").closest(".stat"),
    measuring: $("#ld-measuring"),
    masterGain: $("#ld-master-gain"),
    masterGainValue: $("#ld-master-gain-value"),
    limiter: $("#ld-limiter"),
    normalize: $("#ld-normalize"),
    mixer: $("#ed-mixer"),
    addTrack: $("#ed-add-track"),
    result: $("#ed-result"),
  };

  els.bits.replaceChildren(
    ...BIT_DEPTHS.map((b) => {
      const o = document.createElement("option");
      o.value = String(b.value);
      o.textContent = `WAV ${b.label}`;
      return o;
    }),
  );
  els.bits.append(Object.assign(document.createElement("option"), { value: "mp3", textContent: "MP3 320 kbps" }));

  /** @type {null | { folder: string, base: string, rate: number, lanes: { label: string, data: Float32Array, peaks: object }[], fromSeparateFiles: boolean }} */
  let doc = null;
  let clips = [];
  let undoStack = [];
  let redoStack = [];
  let spp = 1000; // samples per CSS pixel
  let playhead = 0;
  let selection = null; // [a, b] timeline frames, a < b
  let picked = null; // the selected segment: { lane, id }
  let segIds = 1;
  const newSegId = () => segIds++;
  let rendered = null; // { clips, buffers }: one mono AudioBuffer per track

  // Loudness of the stereo mix (effects and master included), measured after each change.
  let loud = null; // measure()'s result
  let measuredFor = null; // the clips it was measured for
  let measureTimer = 0;
  let measureRun = 0;
  let normalizing = false;
  const target = () => TARGETS.find((t) => t.key === els.target.value) ?? TARGETS[0];
  let ctx = null;
  let playing = null; // { source, from, startedAt, end, returnTo }
  let raf = 0;

  // ---------- Open / close ----------

  /**
   * Open a take: `files` are [{ path, name, role: { kind, n } }] (from
   * takes.js). A stereo file becomes Input 1 and Input 2, an input file its
   * input, an added track its track. Lanes shorter than the longest (a track
   * that runs past the end) are padded with silence.
   */
  async function open(files, folder, base) {
    stop();
    els.result.hidden = true;
    const decoded = [];
    for (const f of files) {
      const bytes = await api.readFile(f.path);
      // An added track comes in at the take's rate (one recorded through another interface may differ).
      const want = f.role?.kind === "track" ? decoded[0]?.audio.sampleRate : undefined;
      decoded.push({ ...f, bytes, audio: await decodeAny(bytes, f.name, want) });
    }
    const rate = decoded[0].audio.sampleRate;
    if (decoded.some((d) => d.audio.sampleRate !== rate)) throw new Error("These files have different sample rates");
    const frames = Math.max(...decoded.flatMap((d) => d.audio.channels.map((c) => c.length)));
    const lanes = [];
    for (const d of decoded) {
      const role = d.role ?? { kind: "main", n: 0 };
      if (role.kind === "track") {
        const [l, r] = d.audio.channels;
        lanes.push(trackFromFile(`Track ${role.n}`, d.path, l, r ?? null, d.bytes, d.name, frames));
        continue;
      }
      d.audio.channels.forEach((data, c) => {
        const label =
          role.kind === "track" ? `Track ${role.n}` : role.kind === "input" ? `Input ${role.n}` : d.audio.channels.length === 2 ? `Input ${c + 1}` : "Mono";
        lanes.push(makeLane(label, data, frames));
      });
    }
    // The take's project, if it was edited before: pick up where that left off.
    // Recorded inputs get their segments back first; added tracks keep theirs in their own WAV.
    let projectText_ = null;
    try {
      projectText_ = await api.readProject(folder, base);
    } catch {
      // No project that can be read: the take opens untouched.
    }
    const trackInfo = lanes.map((l) => ({ label: l.label, length: l.src.l.length }));
    let project = projectText_ ? restoreProject(projectText_, { tracks: trackInfo, frames, rate }) : null;
    const withIds = (segs) => segs.map((g) => ({ ...g, id: newSegId() }));
    const restoredSegs = new Set();
    if (project) {
      lanes.forEach((lane, i) => {
        // A track that was recording when the app stopped: put it about where the recording started.
        if (lane.raw && project.recording?.label === lane.label) {
          lane.segs = lane.segs.map((g) => ({ ...g, at: g.at + project.recording.at }));
          restoredSegs.add(lane);
        }
        if (lane.path || !project.segs[i]) return;
        lane.segs = withIds(project.segs[i]);
        restoredSegs.add(lane);
      });
    }
    // Tracks the history keeps aside, so undo can put them back.
    held = new Map();
    for (const st of [...(project?.undo ?? []), ...(project?.redo ?? [])]) {
      for (const t of st.tracks ?? []) {
        if (!t.held || held.has(t.held)) continue;
        try {
          const bytes = await api.readHeld(folder, t.held);
          const a = await decodeAny(bytes, "held.wav");
          if (a.sampleRate !== rate) continue;
          const lane = trackFromFile(t.label, null, a.channels[0], a.channels[1] ?? null, bytes, "held.wav", frames);
          lane.held = t.held;
          held.set(t.held, lane);
        } catch {
          // Gone: the history stops short of the step that needs it.
        }
      }
    }

    const roles = files.map((f) => f.role ?? { kind: "main", n: 0 });
    doc = {
      folder,
      base,
      rate,
      lanes,
      fromSeparateFiles: roles.some((r) => r.kind !== "main"),
      fx: defaultFxFor(lanes.length),
      master: defaultMaster(),
      // Never a number a track in the history already has.
      nextTrack: Math.max(Math.max(2, ...roles.map((r) => r.n)) + 1, project?.nextTrack ?? 0, ...[...held.values()].map((l) => Number(l.label.replace(/\D/g, "")) + 1 || 0)),
      // How long the recording itself is, before any added track made the take longer: what "Fill to end" fills to.
      takeFrames: Math.max(0, ...decoded.filter((d) => d.role?.kind !== "track").flatMap((d) => d.audio.channels.map((c) => c.length))) || frames,
    };
    loud = null;
    measuredFor = null;
    clips = wholeClip(frames);
    undoStack = [];
    redoStack = [];
    playhead = 0;
    selection = null;
    picked = null;
    rendered = null;

    if (project) {
      // A segment moved past the end made the take longer: lay those out, then read the cuts for that length.
      for (const lane of restoredSegs) rebake(lane);
      const now = doc.lanes[0].data.length;
      if (now !== frames) project = restoreProject(projectText_, { tracks: trackInfo, frames: now, rate }) ?? project;
      doc.fx = project.fx.map((fx) => fx ?? defaultFx());
      doc.master = project.master;
      if (project.clips) {
        const byLabel = new Map(doc.lanes.map((l) => [l.label, l]));
        const current = new Map(doc.lanes.map((l, i) => [l, doc.fx[i]]));
        // A saved step back as it was in memory, or null if it can't be.
        const step = (st) => {
          if (!st.tracks) {
            // From before steps kept the whole mix: only the cuts and segments change.
            const segs = new Map(doc.lanes.map((l) => [l, l.segs]));
            for (const { label, segs: g } of st.segs) if (byLabel.has(label)) segs.set(byLabel.get(label), withIds(g));
            return { clips: st.clips, lanes: [...doc.lanes], segs, fx: new Map([...current].map(([l, f]) => [l, structuredClone(f)])), master: { ...doc.master } };
          }
          const out = { clips: st.clips, lanes: [], segs: new Map(), fx: new Map(), master: st.master };
          for (const t of st.tracks) {
            const lane = t.held ? held.get(t.held) : byLabel.get(t.label);
            if (!lane || (t.held && !validSegs(t.segs, lane.src.l.length))) return null;
            out.lanes.push(lane);
            out.segs.set(lane, withIds(t.segs));
            out.fx.set(lane, t.fx);
          }
          // The recorded inputs are always there.
          if (doc.lanes.some((l) => !l.path && !out.lanes.includes(l))) return null;
          return out;
        };
        const steps = (list) => {
          const out = [];
          for (let k = list.length - 1; k >= 0; k--) {
            const st = step(list[k]);
            if (!st) break;
            out.unshift(st);
          }
          return out;
        };
        clips = project.clips;
        undoStack = steps(project.undo);
        redoStack = steps(project.redo);
        playhead = project.playhead;
        selection = project.selection;
      }
    }
    effectsClosed.clear();
    commitShadow();
    lastChange = null;
    // A track recovered from a crash gets its clip saved inside it.
    for (const lane of restoredSegs) if (lane.raw && lane.path) saveTrack(lane);

    // Export at the highest quality there is: 32-bit float keeps every bit the
    // interface captured, and nothing the edit does can clip it.
    const exportAs = project?.exportAs ?? {};
    els.bits.value = "32";
    if (exportAs.bits && [...els.bits.options].some((o) => o.value === exportAs.bits)) els.bits.value = exportAs.bits;
    els.title.textContent = base;
    showInfo();
    els.name.value = exportAs.name || `${base} edit`;
    els.separate.checked = exportAs.separate ?? doc.fromSeparateFiles;
    els.separateWrap.hidden = lanes.length < 2;

    els.view.hidden = false;
    sizeTimeline();
    renderMixer();
    renderMaster();
    fit();
    if (project?.view) {
      setZoom(project.view.spp);
      els.scroller.scrollLeft = project.view.scroll;
    }
    update();
    // Opening a take changes nothing: only what's done from here on is saved.
    savedText = projectText();
  }

  // ---------- The project ----------
  //
  // Everything done to the take that isn't audio is kept in "<take>.srproj"
  // next to it (project.js), saved a moment after each change and again on
  // the way out, so the take opens as it was left.

  let savedText = "";
  let saveTimer = 0;

  function projectText() {
    // Steps hold lanes; the file names them, and a track that's away by its place in the history folder.
    const step = (st) => ({
      clips: st.clips,
      master: st.master,
      tracks: st.lanes.map((l) => ({ label: l.label, held: doc.lanes.includes(l) ? null : l.held, segs: st.segs.get(l) ?? l.segs, fx: st.fx.get(l) ?? defaultFx() })),
    });
    return serializeProject({
      rate: doc.rate,
      frames: doc.lanes[0]?.data.length ?? 0,
      nextTrack: doc.nextTrack,
      tracks: doc.lanes.map((l, i) => ({ label: l.label, segs: l.segs, fx: doc.fx[i] })),
      master: doc.master,
      clips,
      undo: undoStack.map(step),
      redo: redoStack.map(step),
      playhead: Math.round(playhead),
      selection,
      spp,
      scroll: els.scroller.scrollLeft,
      exportAs: { name: els.name.value, separate: els.separate.checked, bits: els.bits.value },
      recording: overdub ? { label: `Track ${overdub.n}`, at: overdub.at } : null,
    });
  }

  /** Tracks in the history folder no step can bring back any more go to the Recycle Bin. */
  function pruneHeld() {
    const wanted = new Set();
    for (const st of [...undoStack, ...redoStack]) for (const l of st.lanes) if (!doc.lanes.includes(l) && l.held) wanted.add(l.held);
    for (const [id, lane] of held) {
      if (wanted.has(id) && lane.held === id) continue;
      held.delete(id);
      if (lane.held === id) {
        const folder = doc.folder;
        fileOp(() => api.dropHeld(folder, id));
      }
    }
  }

  /** Something may have changed: save the project shortly, if it did. */
  function saveSoon() {
    if (!doc || saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      if (!doc) return;
      // The playhead runs while playing; that's saved when it stops.
      if (playing) return saveSoon();
      const text = projectText();
      if (text === savedText) return;
      pruneHeld();
      const { folder, base } = doc;
      const was = savedText;
      savedText = text;
      api.writeProject(folder, base, text).catch((err) => {
        if (savedText === text) savedText = was;
        showError(`Couldn't save the project: ${err?.message ?? err}`);
      });
    }, 400);
  }

  /** Save now, without waiting: leaving the editor, or the app closing. */
  function saveNow() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    if (!doc) return;
    for (const [lane, timer] of saveTimers) {
      // A track moved a moment ago is saved too.
      clearTimeout(timer);
      saveTimers.delete(lane);
      if (lane.path && !lane.held && doc.lanes.includes(lane)) void api.overwriteTrack(lane.path, trackBytes(lane)).catch(() => {});
    }
    const text = projectText();
    if (text === savedText) return;
    pruneHeld();
    try {
      api.writeProjectSync(doc.folder, doc.base, text);
      savedText = text;
    } catch {
      // Nothing more to be done on the way out.
    }
  }
  window.addEventListener("beforeunload", saveNow);

  function close() {
    stop();
    saveNow();
    if (ctx) void ctx.close();
    ctx = null;
    doc = null;
    rendered = null;
    els.view.hidden = true;
    onClose();
  }

  const isOpen = () => Boolean(doc);

  /**
   * A lane: a list of segments (`segs`) on its own audio (`src`, with `r` for
   * a stereo track), baked into `data`/`dataR` for drawing and playing. Each
   * segment plays `src` from `s0` to `s1` at take frame `at`, `repeats` times.
   * A recording starts as one segment covering it all; added tracks keep
   * theirs in their file. Segments are never changed in place, only
   * replaced, so undo can keep the old lists.
   */
  function makeLane(label, data, frames) {
    const lane = { label, path: null, src: { l: data, r: null }, segs: [{ id: newSegId(), s0: 0, s1: data.length, at: 0, repeats: 1 }], sourceName: "" };
    bakeLane(lane, frames);
    return lane;
  }

  /** The lane's channels: [left] or [left, right]. */
  const laneChannels = (lane) => (lane.dataR ? [lane.data, lane.dataR] : [lane.data]);

  /** Peaks for drawing: both sides of a stereo track together. */
  function lanePeaks(lane) {
    const p = buildPeaks(lane.data, PEAK_BUCKET);
    if (!lane.dataR) return p;
    const r = buildPeaks(lane.dataR, PEAK_BUCKET);
    for (let k = 0; k < p.min.length; k++) {
      p.min[k] = Math.min(p.min[k], r.min[k]);
      p.max[k] = Math.max(p.max[k], r.max[k]);
    }
    return p;
  }

  /** Lay a lane's segments out as the sound heard, `frames` long. */
  function bakeLane(lane, frames) {
    const withSrc = lane.segs.map((g) => ({ ...g, src: lane.src }));
    lane.data = bakeSegments(withSrc, frames, "l");
    lane.dataR = lane.src.r ? bakeSegments(withSrc, frames, "r") : null;
    lane.peaks = lanePeaks(lane);
  }

  /** A track added in the editor: its own audio, and where its segments sit. It lives in its own WAV, segments in extra chunks. */
  function makeTrackLane({ label, path = null, loop, loopR = null, segs, sourceName = "" }, frames) {
    const lane = { label, path, src: { l: loop, r: loopR }, segs: segs.map((g) => ({ id: newSegId(), s0: g.s0 ?? 0, s1: g.s1 ?? loop.length, at: Math.max(0, Math.round(g.at)), repeats: Math.max(1, Math.round(g.repeats ?? 1)) })), sourceName };
    bakeLane(lane, frames);
    return lane;
  }

  /** Read an added track's file: the clip from its chunks, or (an older track) its sound without the silence around it. */
  function trackFromFile(label, path, data, dataR, bytes, name, frames) {
    const chunks = /\.wav$/i.test(name) ? readChunks(bytes) : {};
    if (chunks.srMT && chunks.srSR) {
      try {
        const meta = JSON.parse(new TextDecoder().decode(chunks.srMT));
        const loop = new Float32Array(chunks.srSR.slice().buffer);
        // A stereo clip keeps its right channel in a chunk of its own.
        const loopR = chunks.srS2 ? new Float32Array(chunks.srS2.slice().buffer) : null;
        // Version 1 kept one clip (start, repeats); version 2 a list of segments.
        const segs = Array.isArray(meta.segs) ? meta.segs : [{ at: meta.start, repeats: meta.repeats }];
        return makeTrackLane({ label, path, loop, loopR, segs, sourceName: meta.sourceName ?? "" }, frames);
      } catch {
        // Unreadable clip data: fall back to the sound itself.
      }
    }
    const { audio, offset } = trimSilence(data);
    const right = dataR ? dataR.slice(offset, offset + audio.length) : null;
    const lane = makeTrackLane({ label, path, loop: audio.slice(), loopR: right, segs: [{ at: offset }] }, frames);
    // Placed by guesswork: a track recorded right up to a crash, or one written by another program.
    lane.raw = true;
    return lane;
  }

  /** The bytes of a track's file: what's heard, plus the clip, so other programs still play it. */
  function trackBytes(lane) {
    const segs = lane.segs.map(({ s0, s1, at, repeats }) => ({ s0, s1, at, repeats }));
    const first = segs[0] ?? { at: 0, repeats: 1 };
    // start/repeats too, so a version-1 reader still finds the first segment.
    const meta = new TextEncoder().encode(JSON.stringify({ v: 2, segs, start: first.at, repeats: first.repeats, sourceName: lane.sourceName }));
    const bytes = (f) => new Uint8Array(f.buffer.slice(f.byteOffset, f.byteOffset + f.byteLength));
    const chunks = { srMT: meta, srSR: bytes(lane.src.l) };
    if (lane.src.r) chunks.srS2 = bytes(lane.src.r);
    return addChunks(wavBytes(laneChannels(lane)), chunks);
  }

  /** Make the take at least `frames` long: every lane gets silence at the end, and the edit plays it. */
  function extendTake(frames) {
    const have = doc.lanes[0]?.data.length ?? 0;
    if (frames <= have) return;
    for (const l of doc.lanes) {
      l.data = padTo(l.data, frames);
      if (l.dataR) l.dataR = padTo(l.dataR, frames);
      l.peaks = lanePeaks(l);
    }
    const last = clips[clips.length - 1];
    if (last && last.end === have) clips = [...clips.slice(0, -1), { ...last, end: frames }];
    else clips = [...clips, { start: have, end: frames, breakBefore: false }];
  }

  /** Lay a lane's segments out again after they changed; a segment past the end makes the take longer. */
  function rebake(lane) {
    extendTake(Math.max(0, ...lane.segs.map(segmentEnd)));
    bakeLane(lane, doc.lanes[0].data.length);
    rendered = null;
  }

  const saveTimers = new Map();
  /** Save a track shortly after it stops changing. */
  function saveTrack(lane) {
    clearTimeout(saveTimers.get(lane));
    saveTimers.set(
      lane,
      setTimeout(() => {
        saveTimers.delete(lane);
        fileOp(async () => {
          if (lane.path && !lane.held) await api.overwriteTrack(lane.path, trackBytes(lane));
        }, `Couldn't save ${lane.label}`);
      }, 400),
    );
  }

  /**
   * Track files are written and moved one at a time, in order, so a track
   * put away and brought back by quick undos and redos ends up where it should.
   */
  let fileQueue = Promise.resolve();
  function fileOp(fn, failure = "Couldn't save a track") {
    fileQueue = fileQueue.then(fn).catch((err) => showError(`${failure}: ${err?.message ?? err}`));
    return fileQueue;
  }

  /** Tracks in the history folder, by id: { id → lane }. */
  let held = new Map();

  /** A track leaves the take but stays in the history: its file goes to the history folder. */
  function holdLane(lane) {
    if (!lane.path || lane.held) return;
    const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    lane.held = id;
    held.set(id, lane);
    const pending = saveTimers.has(lane);
    clearTimeout(saveTimers.get(lane));
    saveTimers.delete(lane);
    const { folder } = doc;
    const from = lane.path;
    fileOp(async () => {
      if (pending) await api.overwriteTrack(from, trackBytes(lane));
      await api.holdTrack(folder, from, id);
    }, `Couldn't put ${lane.label} aside`);
  }

  /** A track comes back: its file returns next to the take, under its name. */
  function unholdLane(lane) {
    const id = lane.held;
    if (!id) return;
    lane.held = null;
    held.delete(id);
    const { folder, base } = doc;
    // Where it's going, until the move says where it went.
    lane.path = `${folder}${folder.includes("\\") ? "\\" : "/"}${base} - ${lane.label}.wav`;
    fileOp(async () => {
      lane.path = await api.unholdTrack(folder, id, `${base} - ${lane.label}`);
    }, `Couldn't bring back ${lane.label}`);
  }

  /** A lane's segments changed: hear, measure, show and save it. */
  function clipChanged(i, { live = false } = {}) {
    const lane = doc.lanes[i];
    rebake(lane);
    if (!live && (playing || restartPending)) {
      const at = playhead;
      stop();
      playhead = at;
      restartSoon();
    }
    if (!live) {
      scheduleMeasure();
      saveTrack(lane);
    }
    showPlacement(i);
    update();
  }

  /** A timeline position to a take frame; past the end runs on beyond it. */
  function takeFrameAt(t) {
    const total = timelineLength(clips);
    if (t >= total) return doc.lanes[0].data.length + (t - total);
    const f = sourceFrame(clips, Math.max(0, t));
    return f < 0 ? doc.lanes[0].data.length : f;
  }

  /** The segment a track's placement controls act on: the selected one if it's on this track, else its first. */
  function placedSeg(i) {
    const lane = doc.lanes[i];
    return (picked?.lane === lane && lane.segs.find((g) => g.id === picked.id)) || lane.segs[0] || null;
  }

  /** Replace one segment of lane `i` with `next` (undoable). */
  function changeSeg(i, seg, next) {
    const lane = doc.lanes[i];
    if (!seg) return;
    pushUndo();
    lane.segs = lane.segs.map((g) => (g.id === seg.id ? { ...g, ...next } : g));
    clipChanged(i);
  }

  function setStart(i, frame) {
    changeSeg(i, placedSeg(i), { at: Math.max(0, Math.round(frame)) });
  }

  function setRepeats(i, n) {
    changeSeg(i, placedSeg(i), { repeats: Math.max(1, Math.min(9999, Math.round(n) || 1)) });
  }

  /** Where "Fill to end" fills to: the end of the recording or of the furthest other added track. */
  function fillEnd(i) {
    let end = doc.takeFrames;
    doc.lanes.forEach((l, k) => {
      if (k !== i && l.path) for (const g of l.segs) end = Math.max(end, segmentEnd(g));
    });
    return end;
  }

  function padTo(data, frames) {
    if (data.length >= frames) return data;
    const out = new Float32Array(frames);
    out.set(data);
    return out;
  }

  /** WAV is read exactly; anything else (MP3, FLAC, …) through Chromium's decoder, at `rate` if given. */
  async function decodeAny(bytes, name, rate) {
    if (/\.wav$/i.test(name ?? "")) {
      try {
        const w = decodeWav(bytes);
        if (!rate || w.sampleRate === rate) return w;
      } catch {
        // Not a WAV we read; fall through to the decoder.
      }
    }
    const ac = new OfflineAudioContext(1, 1, rate || mp3SampleRate(bytes) || 44100);
    const buf = await ac.decodeAudioData(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    return { sampleRate: buf.sampleRate, channels: Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c)) };
  }

  /** The sample rate in an MP3's first frame header, so it opens at its own rate. */
  function mp3SampleRate(bytes) {
    let i = 0;
    if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) i = 10 + ((bytes[6] << 21) | (bytes[7] << 14) | (bytes[8] << 7) | bytes[9]);
    for (; i < Math.min(bytes.length - 4, i + 65536); i++) {
      if (bytes[i] !== 0xff || (bytes[i + 1] & 0xe0) !== 0xe0) continue;
      const version = (bytes[i + 1] >> 3) & 3;
      const idx = (bytes[i + 2] >> 2) & 3;
      if (idx === 3 || version === 1) continue;
      const base = [44100, 48000, 32000][idx];
      return version === 3 ? base : version === 2 ? base / 2 : base / 4;
    }
    return 0;
  }

  function showInfo() {
    const inputs = doc.lanes.filter((l) => !l.path).length;
    const added = doc.lanes.length - inputs;
    els.info.textContent = `${inputs === 1 && !added ? "Mono" : `${doc.lanes.length} tracks`}, ${(doc.rate / 1000).toLocaleString()} kHz`;
  }

  /** Taller with more tracks, so each keeps a readable height. */
  function sizeTimeline() {
    els.scroller.parentElement.style.height = `${Math.max(380, RULER + LOUD_H + doc.lanes.length * 120)}px`;
  }

  /** Lanes changed (added, removed, nudged): everything built from them is rebuilt. */
  function lanesChanged() {
    rendered = null;
    sizeTimeline();
    showInfo();
    els.separateWrap.hidden = doc.lanes.length < 2;
    renderMixer();
    scheduleMeasure();
    update();
  }

  // ---------- Edits ----------

  // ---------- History ----------
  //
  // Every change is a step that can be undone, up to HISTORY of them, and
  // they're saved with the project, so undo still works after the app is
  // closed. A step is the whole edit as it was: the cuts, which tracks there
  // are, each one's segments and mixer settings, and the master.
  //
  // The mixer changes its settings in place and says so afterwards, so
  // `shadow` keeps a copy of them as they were before: that copy is what a
  // step records. Dragging one slider, or typing in one box, is one step.

  let shadow = null; // { fx: Map(lane → fx), master }
  let lastChange = null; // { el, at }: the control that made the last step, to fold a drag into it

  function commitShadow() {
    shadow = { fx: new Map(doc.lanes.map((l, i) => [l, structuredClone(doc.fx[i])])), master: { ...doc.master } };
  }

  /** Everything undo puts back. */
  function snapshot() {
    return {
      clips,
      lanes: [...doc.lanes],
      segs: new Map(doc.lanes.map((l) => [l, l.segs])),
      fx: new Map(doc.lanes.map((l, i) => [l, shadow?.fx.get(l) ?? structuredClone(doc.fx[i])])),
      master: shadow?.master ?? { ...doc.master },
    };
  }

  /** Keep a step, dropping the oldest past HISTORY; a new change ends what redo had. */
  function remember(step) {
    undoStack.push(step);
    if (undoStack.length > HISTORY) undoStack.splice(0, undoStack.length - HISTORY);
    redoStack = [];
    lastChange = null;
  }

  function pushUndo() {
    remember(snapshot());
  }

  /**
   * A mixer or master setting just changed. Make it a step, unless it's the
   * same slider or box as the last change, moments ago: then it's the same step.
   */
  function noteChange({ merge = true } = {}) {
    if (!doc) return;
    const el = document.activeElement;
    const now = performance.now();
    const same =
      merge && lastChange && el && lastChange.el === el && el instanceof HTMLInputElement && ["range", "number", "text"].includes(el.type) && now - lastChange.at < 1500;
    if (!same) pushUndo();
    commitShadow();
    lastChange = merge ? { el, at: now } : null;
  }

  function restore(s) {
    const then = new Set(s.lanes);
    for (const l of doc.lanes) if (!then.has(l)) holdLane(l);
    for (const l of s.lanes) if (!doc.lanes.includes(l)) unholdLane(l);
    doc.lanes = [...s.lanes];
    doc.fx = doc.lanes.map((l) => structuredClone(s.fx.get(l) ?? defaultFx()));
    doc.master = { ...s.master };
    const frames = Math.max(...doc.lanes.map((l) => l.data.length));
    for (const lane of doc.lanes) {
      const segs = s.segs.get(lane);
      if (segs && lane.segs !== segs) {
        lane.segs = segs;
        rebake(lane);
        saveTrack(lane);
      } else if (lane.data.length !== frames) rebake(lane);
    }
    // Every lane as long as the longest.
    for (const lane of doc.lanes) if (lane.data.length !== doc.lanes[0].data.length) rebake(lane);
    clips = s.clips;
    if (picked && !(doc.lanes.includes(picked.lane) && picked.lane.segs.some((g) => g.id === picked.id))) picked = null;
    rendered = null;
    commitShadow();
    lastChange = null;
    effectsClosed.clear();
    lanesChanged();
  }

  function apply(next) {
    if (next === clips) return;
    stop();
    pushUndo();
    clips = next;
    const total = timelineLength(clips);
    playhead = Math.min(playhead, total);
    selection = null;
    update();
  }

  function cutSelection() {
    if (!selection) return;
    const at = selection[0];
    apply(cut(clips, selection[0], selection[1]));
    playhead = Math.min(at, timelineLength(clips));
    update();
  }

  function cropSelection() {
    if (!selection) return;
    apply(crop(clips, selection[0], selection[1]));
    playhead = 0;
    fit();
    update();
  }

  /** The lanes Split acts on: the selected segment's track, or every track. */
  const splitLanes = () => (picked ? [picked.lane] : doc.lanes);

  function canSplit() {
    const p = takeFrameAt(playhead);
    return splitLanes().some((l) => {
      const g = segmentAt(l.segs, p);
      return g && p > g.at && p < segmentEnd(g);
    });
  }

  /** Split the selected track (or every track) at the playhead, so each piece can be moved or deleted on its own. */
  function splitHere() {
    if (!canSplit()) return;
    const p = takeFrameAt(playhead);
    const wasPlaying = Boolean(playing);
    stop();
    pushUndo();
    for (const lane of splitLanes()) {
      const g = segmentAt(lane.segs, p);
      if (!g) continue;
      const pieces = splitSegment(g, p, newSegId);
      if (pieces.length < 2) continue;
      lane.segs = lane.segs.flatMap((x) => (x === g ? pieces : [x]));
      rebake(lane);
      saveTrack(lane);
      if (picked?.lane === lane) picked = { lane, id: (pieces.find((x) => x.at === p) ?? pieces[pieces.length - 1]).id };
    }
    afterSegEdit(wasPlaying);
  }

  /** Delete the selected segment: silence where it was, the rest stays put. */
  function deleteSegment() {
    if (!picked) return;
    const { lane, id } = picked;
    const wasPlaying = Boolean(playing);
    stop();
    pushUndo();
    lane.segs = lane.segs.filter((g) => g.id !== id);
    picked = null;
    rebake(lane);
    saveTrack(lane);
    afterSegEdit(wasPlaying);
  }

  function afterSegEdit(wasPlaying) {
    rendered = null;
    doc.lanes.forEach((_, i) => showPlacement(i));
    scheduleMeasure();
    update();
    if (wasPlaying) void play();
  }


  function undo() {
    if (!undoStack.length) return;
    stop();
    redoStack.push(snapshot());
    if (redoStack.length > HISTORY) redoStack.shift();
    restore(undoStack.pop());
    selection = null;
    playhead = Math.min(playhead, timelineLength(clips));
    update();
  }

  function redo() {
    if (!redoStack.length) return;
    stop();
    undoStack.push(snapshot());
    restore(redoStack.pop());
    selection = null;
    playhead = Math.min(playhead, timelineLength(clips));
    update();
  }

  // ---------- View ----------

  function viewWidth() {
    return els.scroller.clientWidth;
  }

  function setZoom(nextSpp, anchorPx = viewWidth() / 2) {
    const total = timelineLength(clips);
    const maxSpp = Math.max(1, total / Math.max(1, viewWidth()));
    const anchorFrame = (els.scroller.scrollLeft + anchorPx) * spp;
    spp = Math.min(maxSpp, Math.max(0.05, nextSpp));
    layout();
    els.scroller.scrollLeft = anchorFrame / spp - anchorPx;
    draw();
  }

  function fit() {
    const total = timelineLength(clips);
    spp = Math.max(0.05, total / Math.max(1, viewWidth()));
    layout();
    els.scroller.scrollLeft = 0;
    draw();
  }

  function layout() {
    els.spacer.style.width = `${Math.ceil(timelineLength(clips) / spp)}px`;
  }

  /** Keep the playhead on screen while playing. */
  function follow() {
    const x = playhead / spp - els.scroller.scrollLeft;
    const w = viewWidth();
    if (x > w - 40 || x < 0) els.scroller.scrollLeft = playhead / spp - 40;
  }

  // ---------- Drawing ----------

  function draw() {
    if (!doc) return;
    const canvas = els.canvas;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const g = canvas.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.fillStyle = COLORS.bg;
    g.fillRect(0, 0, w, h);

    const scrollPx = els.scroller.scrollLeft;
    const f0 = scrollPx * spp;
    const xOf = (frame) => frame / spp - scrollPx;
    const total = timelineLength(clips);
    const endX = Math.min(w, xOf(total));
    const laneH = (h - RULER - LOUD_H) / doc.lanes.length;

    // Selection.
    if (selection) {
      const x0 = Math.max(0, xOf(selection[0]));
      const x1 = Math.min(w, xOf(selection[1]));
      if (x1 > x0) {
        g.fillStyle = COLORS.sel;
        g.fillRect(x0, 0, x1 - x0, h);
      }
    }

    // Waveforms: walk the clips once, column by column.
    doc.lanes.forEach((lane, li) => {
      const top = RULER + li * laneH;
      const mid = top + laneH / 2;
      const amp = laneH / 2 - 6;
      g.fillStyle = COLORS.lane;
      g.fillRect(0, top + 1, Math.max(0, endX), laneH - 2);
      g.fillStyle = COLORS.line;
      g.fillRect(0, mid, Math.max(0, endX), 1);

      let ci = 0;
      let cpos = 0;
      for (let x = 0; x < endX; x++) {
        const a = f0 + x * spp;
        const b = a + spp;
        while (ci < clips.length && cpos + (clips[ci].end - clips[ci].start) <= a) {
          cpos += clips[ci].end - clips[ci].start;
          ci++;
        }
        let lo = Infinity;
        let hi = -Infinity;
        let k = ci;
        let kpos = cpos;
        while (k < clips.length && kpos < b) {
          const c = clips[k];
          const len = c.end - c.start;
          const s0 = c.start + Math.max(0, Math.floor(a - kpos));
          const s1 = c.start + Math.min(len, Math.ceil(b - kpos));
          if (s1 > s0) {
            const [l, hgh] = rangeMinMax(lane.data, lane.peaks, s0, s1);
            if (l < lo) lo = l;
            if (hgh > hi) hi = hgh;
          }
          kpos += len;
          k++;
        }
        if (lo === Infinity) continue;
        const inSel = selection && a >= selection[0] && a < selection[1];
        g.fillStyle = inSel ? COLORS.waveSel : COLORS.wave;
        const y0 = mid - Math.min(1, hi) * amp;
        const y1 = mid - Math.max(-1, lo) * amp;
        g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
      }

      drawSegments(g, lane, top, laneH, w, xOf);
    });

    drawLoudness(g, w, h, xOf, total);

    // Cut points: a thin line where a cut joined two places.
    g.fillStyle = COLORS.cutMark;
    for (const j of joinPositions(clips)) {
      const x = xOf(j);
      if (x >= 0 && x <= w) g.fillRect(Math.round(x), RULER, 1, h - RULER);
    }

    // Ruler.
    g.fillStyle = COLORS.line;
    g.fillRect(0, RULER - 1, w, 1);
    const secondsPerPx = spp / doc.rate;
    const steps = [0.01, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = steps.find((s) => s / secondsPerPx >= 70) ?? 600;
    g.fillStyle = COLORS.text;
    g.font = "11px 'Segoe UI', sans-serif";
    const firstTick = Math.floor(f0 / doc.rate / step) * step;
    for (let t = firstTick; t * doc.rate <= total; t += step) {
      const x = xOf(t * doc.rate);
      if (x < -50 || x > w) continue;
      g.fillRect(Math.round(x), RULER - 7, 1, 6);
      const label = step < 1 ? clock(t).replace(/0+$/, "").replace(/\.$/, "") : clock(t).replace(/\.000$/, "");
      g.fillText(label, x + 3, RULER - 9);
    }

    // Selection edges and playhead.
    if (selection) {
      g.fillStyle = COLORS.selEdge;
      for (const p of selection) {
        const x = xOf(p);
        if (x >= 0 && x <= w) g.fillRect(Math.round(x), RULER, 1, h - RULER);
      }
    }
    const px = xOf(playhead);
    if (px >= -1 && px <= w + 1) {
      g.fillStyle = COLORS.playhead;
      g.fillRect(Math.round(px), 0, 1.5, h);
      g.beginPath();
      g.moveTo(px - 5, 0);
      g.lineTo(px + 5, 0);
      g.lineTo(px, 7);
      g.fill();
    }
  }

  const CLIP_HEADER = 18;
  const EDGE = 7;

  /** Where a segment sits on screen. */
  function segBox(seg, xOf) {
    return { x0: xOf(timelinePosition(clips, seg.at)), x1: xOf(timelinePosition(clips, segmentEnd(seg))) };
  }

  /**
   * A lane's segments: a box each, with a title bar to drag it by, a seam at
   * each repeat, and on an added track a right edge to drag for more. The
   * selected one is lit up.
   */
  function drawSegments(g, lane, top, laneH, w, xOf) {
    let labelled = false;
    for (const seg of lane.segs) {
      const { x0, x1 } = segBox(seg, xOf);
      if (x1 < 0 || x0 > w) continue;
      const on = picked?.lane === lane && picked.id === seg.id;
      const width = Math.max(2, x1 - x0);
      g.fillStyle = on ? "rgba(124, 196, 255, 0.16)" : "rgba(124, 196, 255, 0.05)";
      g.fillRect(x0, top + 1, width, laneH - 2);
      g.fillStyle = on ? "rgba(124, 196, 255, 0.55)" : "rgba(124, 196, 255, 0.2)";
      g.fillRect(x0, top + 1, width, CLIP_HEADER);
      g.strokeStyle = on ? "#7cc4ff" : "rgba(124, 196, 255, 0.45)";
      g.lineWidth = on ? 2 : 1;
      g.strokeRect(Math.round(x0) + (on ? 1 : 0.5), top + (on ? 2 : 1.5), width - (on ? 2 : 1), laneH - (on ? 4 : 3));
      g.lineWidth = 1;
      const len = segmentLength(seg);
      g.strokeStyle = "rgba(124, 196, 255, 0.45)";
      g.setLineDash([3, 3]);
      for (let r = 1; r < seg.repeats; r++) {
        const x = Math.round(xOf(timelinePosition(clips, seg.at + r * len))) + 0.5;
        if (x < 0 || x > w) continue;
        g.beginPath();
        g.moveTo(x, top + CLIP_HEADER + 1);
        g.lineTo(x, top + laneH - 2);
        g.stroke();
      }
      g.setLineDash([]);
      if (lane.path) {
        g.fillStyle = "rgba(124, 196, 255, 0.85)";
        g.fillRect(x1 - 3, top + 1, 3, laneH - 2);
      }
      g.fillStyle = "#dceeff";
      g.font = "600 11px 'Segoe UI', sans-serif";
      const label = seg.repeats > 1 ? `${lane.label}  ·  loop ×${seg.repeats}` : lane.label;
      g.save();
      g.beginPath();
      g.rect(x0, top, width - 6, CLIP_HEADER + 2);
      g.clip();
      g.fillText(label, Math.max(x0, 0) + 6, top + 14);
      g.restore();
      labelled = true;
    }
    if (!labelled) {
      g.fillStyle = COLORS.text;
      g.font = "12px 'Segoe UI', sans-serif";
      g.fillText(lane.label, 8, top + 16);
    }
  }

  /**
   * What's under the pointer: a segment's title bar (move), an added track's
   * right edge (repeats), or its body (select). The top segment wins.
   */
  function clipAt(clientX, clientY) {
    if (!doc) return null;
    const rect = els.canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    const laneH = (els.canvas.clientHeight - RULER - LOUD_H) / doc.lanes.length;
    const li = Math.floor((y - RULER) / laneH);
    const lane = doc.lanes[li];
    if (!lane || y < RULER || li < 0) return null;
    const top = RULER + li * laneH;
    const xOf = (frame) => frame / spp - els.scroller.scrollLeft;
    for (let k = lane.segs.length - 1; k >= 0; k--) {
      const seg = lane.segs[k];
      const { x0, x1 } = segBox(seg, xOf);
      if (lane.path && x >= x1 - EDGE && x <= x1 + 4) return { i: li, id: seg.id, mode: "repeat" };
      if (x < x0 || x > x1) continue;
      return { i: li, id: seg.id, mode: y - top <= CLIP_HEADER + 2 ? "move" : "body" };
    }
    return { i: li, id: null, mode: "body" };
  }

  /** A timeline frame under the pointer, not stopped at the end (a clip can be dragged past it). */
  function frameAtFree(clientX) {
    const rect = els.canvas.getBoundingClientRect();
    return Math.max(0, Math.round((clientX - rect.left + els.scroller.scrollLeft) * spp));
  }

  /** Drag a clip by its title bar (with snapping; Alt for none), or its right edge for repeats. */
  function dragClip(e, hit) {
    const lane = doc.lanes[hit.i];
    const seg0 = lane.segs.find((g) => g.id === hit.id);
    if (!seg0) return;
    const before = snapshot();
    picked = { lane, id: hit.id };
    const wasPlaying = Boolean(playing);
    stop();
    els.canvas.setPointerCapture(e.pointerId);
    els.canvas.style.cursor = hit.mode === "move" ? "grabbing" : "ew-resize";
    const grab = frameAtFree(e.clientX);
    const startT = timelinePosition(clips, seg0.at);
    const len = segmentLength(seg0);
    let pending = false;
    const set = (next) => {
      lane.segs = lane.segs.map((g) => (g.id === hit.id ? { ...g, ...next } : g));
    };
    const move = (ev) => {
      const f = frameAtFree(ev.clientX);
      if (hit.mode === "repeat") {
        set({ repeats: Math.max(1, Math.round((f - startT) / len)) });
      } else {
        let t = Math.max(0, startT + (f - grab));
        if (!ev.altKey) {
          // Snap the start or the end to the playhead, the take's start and end, the selection, and other clips' edges.
          const targets = [0, playhead, timelineLength(clips), timelinePosition(clips, doc.takeFrames)];
          if (selection) targets.push(...selection);
          for (const l of doc.lanes) for (const g of l.segs) if (g.id !== hit.id) targets.push(timelinePosition(clips, g.at), timelinePosition(clips, segmentEnd(g)));
          const tol = 8 * spp;
          const total = len * seg0.repeats;
          const a = snap(t, targets, tol);
          const b = snap(t + total, targets, tol);
          if (a.target !== null && (b.target === null || Math.abs(a.value - t) <= Math.abs(b.value - (t + total)))) t = a.value;
          else if (b.target !== null) t = b.value - total;
        }
        set({ at: Math.max(0, Math.round(takeFrameAt(t))) });
      }
      if (!pending) {
        pending = true;
        requestAnimationFrame(() => {
          pending = false;
          clipChanged(hit.i, { live: true });
        });
      }
    };
    const up = () => {
      els.canvas.removeEventListener("pointermove", move);
      els.canvas.removeEventListener("pointerup", up);
      els.canvas.style.cursor = "";
      if (lane.segs !== before.segs.get(lane)) remember(before);
      clipChanged(hit.i);
      if (wasPlaying && !playing) void play();
    };
    els.canvas.addEventListener("pointermove", move);
    els.canvas.addEventListener("pointerup", up);
  }

  function update() {
    if (!doc) return;
    layout();
    const total = timelineLength(clips);
    const r = doc.rate;
    els.pos.textContent = clock(playhead / r);
    els.sel.textContent = selection ? `${clock(selection[0] / r)} – ${clock(selection[1] / r)} (${clock((selection[1] - selection[0]) / r)})` : "none";
    els.len.textContent = clock(total / r);
    els.cut.disabled = !selection;
    els.crop.disabled = !selection;
    els.split.disabled = !canSplit();
    els.split.title = picked ? "Splits the selected track at the playhead (S)" : "Splits every track at the playhead; select a segment to split just its track (S)";
    els.delSeg.disabled = !picked;
    els.undo.disabled = !undoStack.length;
    els.redo.disabled = !redoStack.length;
    els.play.textContent = playing ? "Pause" : selection ? "Play selection" : "Play";
    els.loop.setAttribute("aria-pressed", String(getLoop()));
    els.loop.title = getLoop() ? `Looping ${selection ? "the selection" : "the whole take"} (L)` : "Loop: start again from the beginning at the end (L)";
    els.exportBtn.disabled = total === 0;
    if (measuredFor !== clips) scheduleMeasure();
    showLoudness();
    draw();
    saveSoon();
  }

  // ---------- Playback ----------

  async function ensureContext() {
    if (!ctx || ctx.state === "closed") ctx = new AudioContext({ sampleRate: doc.rate, latencyHint: "playback" });
    await applyOutput();
    await ctx.resume();
    return ctx;
  }

  async function applyOutput() {
    if (!ctx || !doc) return;
    const before = ctx;
    const r = await routeContext(ctx, getOutputId() || "", () => new AudioContext({ sampleRate: doc.rate, latencyHint: "playback" }));
    if (r.ctx !== before) {
      // The device didn't answer; playing on the system default from here.
      if (playing) stop();
      ctx = r.ctx;
    }
  }

  /** One buffer per track (stereo for a stereo track), with the edits applied; rebuilt only when the edits change. */
  function renderedBuffers(c) {
    if (rendered?.clips === clips) return rendered.buffers;
    const buffers = laneBuffers(c, doc.lanes.map((_, i) => i), clips);
    rendered = { clips, buffers };
    return buffers;
  }

  /** The lanes, through the edits, as AudioBuffers in `c`: one per lane, with its own channel count. */
  function laneBuffers(c, laneIdx, pieceClips) {
    const fade = Math.round(FADE_SECONDS * doc.rate);
    return laneIdx.map((i) => {
      const chs = render(laneChannels(doc.lanes[i]), pieceClips, fade);
      const len = chs[0]?.length ?? 0;
      const b = c.createBuffer(chs.length, Math.max(1, len), doc.rate);
      chs.forEach((ch, k) => b.copyToChannel(ch, k));
      return b;
    });
  }

  async function play({ noLoop = false } = {}) {
    if (!doc || playing) return;
    const total = timelineLength(clips);
    if (!total) return;
    const c = await ensureContext();
    const buffers = renderedBuffers(c);
    let from = playhead;
    let end = total;
    let returnTo = playhead;
    if (selection) {
      [from, end] = selection;
      returnTo = selection[0];
    } else if (from >= total) {
      from = 0;
      returnTo = 0;
    }
    // Every stage built, so moving any control is heard straight away.
    // Listening volume sits after everything, so it changes what you hear and nothing else.
    await prepareEffects(c);
    const listen = c.createGain();
    listen.gain.value = getVolume();
    listen.connect(c.destination);
    const mix = buildMix(c, buffers, doc.fx, listen, { full: true, pan: doc.lanes.length > 1, master: doc.master });
    const when = c.currentTime + 0.03;
    // Looping goes round the selection if there is one, otherwise the whole take, until paused.
    const loop = getLoop() && !noLoop;
    const loopStart = selection ? selection[0] : 0;
    for (const s of mix.sources) {
      if (loop) {
        s.loop = true;
        s.loopStart = loopStart / doc.rate;
        s.loopEnd = end / doc.rate;
        s.start(when, from / doc.rate);
      } else {
        s.start(when, from / doc.rate, (end - from) / doc.rate);
      }
    }
    const sources = mix.sources;
    playing = { sources, mix, listen, from, startedAt: when, end, returnTo, loop, loopStart };
    sources[0].onended = () => {
      if (playing?.sources !== sources) return;
      playing = null;
      playhead = returnTo;
      cancelAnimationFrame(raf);
      update();
    };
    const tick = () => {
      if (!playing) return;
      const elapsed = Math.max(0, Math.round((c.currentTime - playing.startedAt) * doc.rate));
      playhead = playing.loop ? loopPosition(playing.from, elapsed, playing.loopStart, playing.end) : Math.min(playing.end, playing.from + elapsed);
      follow();
      els.pos.textContent = clock(playhead / doc.rate);
      showShortTermAt(playhead);
      draw();
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    update();
  }

  /** Pause: the playhead stays where playback got to. */
  function stop() {
    if (!playing) return;
    const p = playing;
    playing = null;
    cancelAnimationFrame(raf);
    p.sources[0].onended = null;
    // The whole chain, not just the sources: effects' LFOs would keep it running.
    p.mix.dispose();
    p.listen.disconnect();
    update();
  }

  // ---------- Mixer ----------
  //
  // One strip per track. Changes are heard at once while playing, and export
  // renders through the same effects.

  function fxChanged() {
    if (playing) playing.mix.set(doc.fx);
    noteChange();
    scheduleMeasure();
    saveSoon();
  }

  /**
   * An effect was added or removed: the chain itself is different, so live
   * playback is rebuilt from where it had got to, and the strips redrawn.
   */
  function chainChanged() {
    const wasPlaying = Boolean(playing) || restartPending;
    stop();
    noteChange({ merge: false });
    renderMixer();
    scheduleMeasure();
    saveSoon();
    if (wasPlaying) restartSoon();
  }

  /**
   * Start playback again shortly, from where it was. Removing five effects in
   * a second rebuilds the chain once, after the last, not five times.
   */
  let restartPending = false;
  let restartTimer = 0;
  function restartSoon() {
    restartPending = true;
    clearTimeout(restartTimer);
    restartTimer = setTimeout(() => {
      restartPending = false;
      void play();
    }, 150);
  }

  function cancelRestart() {
    restartPending = false;
    clearTimeout(restartTimer);
  }

  function slider({ label, min, max, step, value, format, onInput, title }) {
    const wrap = document.createElement("label");
    wrap.className = "fx-control";
    if (title) wrap.title = title;
    const name = document.createElement("span");
    name.className = "fx-label";
    name.textContent = label;
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(min);
    input.max = String(max);
    input.step = String(step);
    input.value = String(value);
    const out = document.createElement("span");
    out.className = "fx-value";
    out.textContent = format(value);
    input.addEventListener("input", () => {
      const v = Number(input.value);
      out.textContent = format(v);
      onInput(v);
    });
    // Double-click a control to put it back to zero.
    input.addEventListener("dblclick", () => {
      const v = Math.min(max, Math.max(min, 0));
      input.value = String(v);
      out.textContent = format(v);
      onInput(v);
    });
    wrap.append(name, input, out);
    return wrap;
  }

  const db = (v) => `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;

  /**
   * Where an added track sits and how it loops: its start (with fine nudges
   * and Move to playhead), its loop's length, how many times it plays, and
   * Fill to end. The same can be done by dragging the clip on the timeline.
   */
  function placementControls(i) {
    const lane = doc.lanes[i];
    const row = el("div", "track-place");
    const secs = (f) => (f / doc.rate).toFixed(3);

    const startLabel = el("span", "fx-label", "Start");
    startLabel.title = "Where this track starts on the take, in seconds";
    const start = document.createElement("input");
    start.type = "number";
    start.min = "0";
    start.step = "0.001";
    start.className = "num";
    start.title = "Start time in seconds. Type one, or use the arrows";
    start.addEventListener("change", () => setStart(i, Number(start.value) * doc.rate));
    const nudge = (sign) => {
      const b = el("button", "secondary icon-sm", sign < 0 ? "◀" : "▶");
      b.type = "button";
      b.title = `${sign < 0 ? "Earlier" : "Later"} by 10 ms (Shift: 1 ms)`;
      b.addEventListener("click", (e) => setStart(i, (placedSeg(i)?.at ?? 0) + sign * (e.shiftKey ? 0.001 : 0.01) * doc.rate));
      return b;
    };
    const toPlayhead = el("button", "secondary", "Move to playhead");
    toPlayhead.type = "button";
    toPlayhead.title = "Starts this track (its selected segment) where the playhead is";
    toPlayhead.addEventListener("click", () => setStart(i, takeFrameAt(playhead)));

    const loopLabel = el("span", "fx-label", "Loop");
    loopLabel.title = "How many times the clip plays, back to back";
    const length = el("span", "hint clip-len");
    length.title = "The length of one pass of the clip";
    const reps = document.createElement("input");
    reps.type = "number";
    reps.min = "1";
    reps.max = "9999";
    reps.step = "1";
    reps.className = "num";
    reps.title = "Times it plays. Or drag the clip's right edge on the timeline";
    reps.addEventListener("change", () => setRepeats(i, Number(reps.value)));
    const times = el("span", "hint", "times");
    const fill = el("button", "secondary", "Fill to end");
    fill.type = "button";
    fill.title = "Loops it until the end of the recording (or the furthest other track)";
    fill.addEventListener("click", () => {
      const g = placedSeg(i);
      if (g) setRepeats(i, repeatsToFill(g.at, segmentLength(g), fillEnd(i)));
    });

    row.append(startLabel, start, nudge(-1), nudge(1), toPlayhead, el("span", "sep"), loopLabel, reps, times, length, fill);
    lane.ui = {
      paint: () => {
        const g = placedSeg(i);
        row.classList.toggle("disabled", !g);
        if (!g) return;
        if (document.activeElement !== start) start.value = secs(g.at);
        if (document.activeElement !== reps) reps.value = String(g.repeats);
        length.textContent = `of ${secs(segmentLength(g))} s`;
      },
    };
    lane.ui.paint();
    return row;
  }

  function showPlacement(i) {
    doc.lanes[i]?.ui?.paint();
  }

  /**
   * Pitch shift's row: one slider, a semitone a step, from two octaves down
   * to two up, centred on 0, with the interval named. Double-click for 0.
   */
  function pitchRow(e, fx, i, showCount) {
    const info = EFFECTS.pitch;
    const row = el("div", "fx-row pitch-row");
    row.title = `${info.hint}. Double-click the slider for 0`;
    const name = el("span", "fx-name", info.label);
    const input = document.createElement("input");
    input.type = "range";
    input.min = String(-PITCH_RANGE);
    input.max = String(PITCH_RANGE);
    input.step = "1";
    input.setAttribute("aria-label", `${info.label} in semitones`);
    const value = el("span", "fx-amount pitch-value");
    value.title = "Semitones up or down, and the interval";
    const paint = () => {
      const v = e.semitones;
      input.value = String(v);
      value.textContent = intervalLabel(v);
      row.classList.toggle("off", v === 0);
      // The fill runs from the middle (0) to the thumb.
      const pos = ((v + PITCH_RANGE) / (2 * PITCH_RANGE)) * 100;
      input.style.setProperty("--from", `${Math.min(50, pos)}%`);
      input.style.setProperty("--to", `${Math.max(50, pos)}%`);
    };
    const set = (v) => {
      e.semitones = v;
      paint();
      showCount();
      fxChanged();
    };
    input.addEventListener("input", () => set(Number(input.value)));
    input.addEventListener("dblclick", () => set(0));
    const remove = el("button", "fx-remove", "×");
    remove.type = "button";
    remove.title = `Remove ${info.label}`;
    remove.setAttribute("aria-label", `Remove ${info.label}`);
    remove.addEventListener("click", () => {
      doc.fx[i] = withoutEffect(fx, e.id);
      chainChanged();
    });
    paint();
    row.append(name, input, value, remove);
    return row;
  }

  /**
   * The Equalizer's row: its curve, and a slider per band (Bass, Mid, High,
   * Treble) from −12 to +12 dB, centred on 0. Double-click a band, or Flat,
   * to put it back.
   */
  function eqRow(e, fx, i, showCount) {
    const row = el("div", "fx-row eq-row");
    const head = el("div", "eq-head");
    const name = el("span", "fx-name", EFFECTS.eq.label);
    name.title = EFFECTS.eq.hint;
    const flat = el("button", "secondary eq-flat", "Flat");
    flat.type = "button";
    flat.title = "Puts every band back to 0 dB";
    const remove = el("button", "fx-remove", "×");
    remove.type = "button";
    remove.title = "Remove Equalizer";
    remove.setAttribute("aria-label", "Remove Equalizer");
    remove.addEventListener("click", () => {
      doc.fx[i] = withoutEffect(fx, e.id);
      chainChanged();
    });
    head.append(name, flat, remove);

    const curve = document.createElement("canvas");
    curve.className = "eq-curve";
    curve.title = "The tone shape: above the line is boosted, below is cut";

    const bands = el("div", "eq-bands");
    const inputs = EQ.map((b) => {
      const wrap = el("label", "eq-band");
      wrap.title = `${b.label}: ${b.type === "lowshelf" ? "everything below" : b.type === "highshelf" ? "everything above" : "the range around"} ${b.frequency >= 1000 ? `${b.frequency / 1000} kHz` : `${b.frequency} Hz`}. Double-click for 0`;
      const label = el("span", "eq-label", b.label);
      const hz = el("span", "eq-hz", b.frequency >= 1000 ? `${b.frequency / 1000}k` : `${b.frequency}`);
      const input = document.createElement("input");
      input.type = "range";
      input.min = String(-EQ_RANGE);
      input.max = String(EQ_RANGE);
      input.step = "0.5";
      input.setAttribute("aria-label", `${b.label} in dB`);
      const value = el("span", "eq-value");
      const set = (v) => {
        e.gains[b.key] = v;
        paint();
        showCount();
        fxChanged();
      };
      input.addEventListener("input", () => set(Number(input.value)));
      input.addEventListener("dblclick", () => set(0));
      wrap.append(label, hz, value, input);
      bands.append(wrap);
      return { b, input, value };
    });
    flat.addEventListener("click", () => {
      for (const b of EQ) e.gains[b.key] = 0;
      paint();
      showCount();
      fxChanged();
    });

    function paint() {
      for (const { b, input, value } of inputs) {
        const v = e.gains[b.key];
        input.value = String(v);
        value.textContent = `${v > 0 ? "+" : ""}${v.toFixed(1)} dB`;
        // The fill runs from the middle (0 dB) to the thumb.
        const pos = ((v + EQ_RANGE) / (2 * EQ_RANGE)) * 100;
        input.style.setProperty("--from", `${Math.min(50, pos)}%`);
        input.style.setProperty("--to", `${Math.max(50, pos)}%`);
      }
      row.classList.toggle("off", EQ.every((b) => e.gains[b.key] === 0));
      drawCurve();
    }

    function drawCurve() {
      const dpr = window.devicePixelRatio || 1;
      const w = curve.clientWidth || 400;
      const h = curve.clientHeight || 90;
      curve.width = Math.round(w * dpr);
      curve.height = Math.round(h * dpr);
      const g = curve.getContext("2d");
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, w, h);
      const lo = Math.log10(20);
      const hi = Math.log10(20000);
      const xOf = (f) => ((Math.log10(f) - lo) / (hi - lo)) * w;
      const yOf = (db) => h / 2 - (db / (EQ_RANGE + 3)) * (h / 2);
      // Grid: decades, and 0 dB.
      g.fillStyle = "rgba(141, 150, 168, 0.18)";
      for (const f of [100, 1000, 10000]) g.fillRect(Math.round(xOf(f)), 0, 1, h);
      g.fillStyle = "rgba(141, 150, 168, 0.45)";
      g.fillRect(0, Math.round(yOf(0)), w, 1);
      g.font = "10px 'Segoe UI', sans-serif";
      g.fillStyle = "rgba(141, 150, 168, 0.8)";
      g.fillText("100", xOf(100) + 3, h - 4);
      g.fillText("1k", xOf(1000) + 3, h - 4);
      g.fillText("10k", xOf(10000) + 3, h - 4);
      // The curve, filled to 0 dB.
      const n = Math.max(64, Math.round(w / 2));
      const freqs = Array.from({ length: n }, (_, k) => Math.pow(10, lo + ((hi - lo) * k) / (n - 1)));
      const dbs = eqCurve(e.gains, freqs, doc?.rate ?? 48000);
      g.beginPath();
      g.moveTo(0, yOf(0));
      freqs.forEach((f, k) => g.lineTo(xOf(f), yOf(dbs[k])));
      g.lineTo(w, yOf(0));
      g.closePath();
      g.fillStyle = "rgba(124, 196, 255, 0.16)";
      g.fill();
      g.beginPath();
      freqs.forEach((f, k) => (k ? g.lineTo(xOf(f), yOf(dbs[k])) : g.moveTo(xOf(f), yOf(dbs[k]))));
      g.strokeStyle = "#7cc4ff";
      g.lineWidth = 2;
      g.stroke();
      // A dot for each band, at its frequency and gain.
      for (const b of EQ) {
        g.beginPath();
        g.arc(xOf(b.frequency), yOf(e.gains[b.key]), 3.5, 0, Math.PI * 2);
        g.fillStyle = e.gains[b.key] === 0 ? "rgba(231, 234, 240, 0.5)" : "#e7eaf0";
        g.fill();
      }
    }

    row.append(head, curve, bands);
    // Drawn once it's in the page and has a size.
    requestAnimationFrame(paint);
    return row;
  }

  /** Tracks whose effects you closed; the rest start open. Kept while the strips are redrawn. */
  const effectsClosed = new Set();

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function renderMixer() {
    renderAddTrack();
    els.mixer.replaceChildren(
      ...doc.lanes.map((lane, i) => {
        const fx = doc.fx[i];
        const strip = el("div", "strip");

        // Top line: name, volume, pan, mute, solo, reset.
        const head = el("div", "strip-head");
        const title = el("b", "", lane.label);
        title.title = /^Input/.test(lane.label) ? "Recorded from this input of the interface" : "This track";
        const toggle = (text, key, tip) => {
          const b = el("button", `toggle ${key}`, text);
          b.type = "button";
          b.title = tip;
          b.setAttribute("aria-pressed", String(fx[key]));
          b.addEventListener("click", () => {
            fx[key] = !fx[key];
            b.setAttribute("aria-pressed", String(fx[key]));
            fxChanged();
          });
          return b;
        };
        const reset = el("button", "secondary reset", "Reset");
        reset.type = "button";
        reset.title = "Volume to 0 dB, pan to the middle, and no effects";
        reset.addEventListener("click", () => {
          doc.fx[i] = { ...defaultFx(), mute: fx.mute, solo: fx.solo };
          chainChanged();
        });
        head.append(title, toggle("M", "mute", "Mute (in playback and the mix)"), toggle("S", "solo", "Solo (in playback and the mix)"), reset);
        if (lane.path) {
          title.title = lane.sourceName ? `Added from ${lane.sourceName}; saved as its own file next to the take` : "Recorded in the editor; saved as its own file next to the take";
          const del = el("button", "secondary reset", "Delete track");
          del.type = "button";
          del.title = "Removes this track (Ctrl+Z brings it back)";
          del.addEventListener("click", () => deleteTrack(i));
          head.append(del);
        }

        const basics = el("div", "strip-basics");
        if (lane.path) strip.append(placementControls(i));
        basics.append(
          slider({ label: "Volume", min: -24, max: 12, step: 0.5, value: fx.volumeDb, format: db, onInput: (v) => ((fx.volumeDb = v), fxChanged()), title: "This track's level in the mix" }),
          slider({ label: "Pan", min: -1, max: 1, step: 0.01, value: fx.pan, format: panLabel, onInput: (v) => ((fx.pan = v), fxChanged()), title: "Where the track sits in the stereo mix" }),
        );

        // The effects, folded away until wanted.
        const details = el("details", "fx-accordion");
        details.open = !effectsClosed.has(i);
        details.addEventListener("toggle", () => (details.open ? effectsClosed.delete(i) : effectsClosed.add(i)));
        const summary = el("summary", "", "Effects");
        summary.title = "Shows or hides this track's effects";
        const count = el("span", "fx-count");
        const showCount = () => {
          const on = activeEffects(fx).length;
          count.textContent = fx.effects.length ? `${on} on${on < fx.effects.length ? `, ${fx.effects.length - on} at 0` : ""}` : "none yet";
        };
        showCount();
        summary.append(count);
        details.append(summary);

        const list = el("div", "fx-list");
        for (const e of fx.effects) {
          const info = EFFECTS[e.type];
          if (e.type === "eq") {
            list.append(eqRow(e, fx, i, showCount));
            continue;
          }
          if (e.type === "pitch") {
            list.append(pitchRow(e, fx, i, showCount));
            continue;
          }
          const row = el("div", "fx-row");
          row.title = info.hint;
          const name = el("span", "fx-name", info.label);
          const input = document.createElement("input");
          input.type = "range";
          input.min = "0";
          input.max = "100";
          input.step = "1";
          input.value = String(e.amount);
          input.setAttribute("aria-label", `${info.label} amount`);
          const value = el("span", "fx-amount", String(e.amount));
          value.title = "How much of the effect: 0 is off, 100 is full";
          const paint = () => {
            value.textContent = String(e.amount);
            row.classList.toggle("off", e.amount === 0);
            input.style.setProperty("--fill", `${e.amount}%`);
          };
          input.addEventListener("input", () => {
            e.amount = Number(input.value);
            paint();
            showCount();
            fxChanged();
          });
          const remove = el("button", "fx-remove", "×");
          remove.type = "button";
          remove.title = `Remove ${info.label}`;
          remove.setAttribute("aria-label", `Remove ${info.label}`);
          remove.addEventListener("click", () => {
            doc.fx[i] = withoutEffect(fx, e.id);
            chainChanged();
          });
          paint();
          row.append(name, input, value, remove);
          list.append(row);
        }
        if (!fx.effects.length) list.append(el("p", "fx-empty", "Add an effect, or start from a preset for this kind of track."));

        // Add an effect, or a preset chain.
        const add = document.createElement("select");
        add.className = "fx-add";
        add.setAttribute("aria-label", "Add an effect or a preset");
        add.title = "Adds an effect, or a preset chain for this kind of track";
        const first = el("option", "", "Add an effect…");
        first.value = "";
        add.append(first);
        const groups = new Map();
        for (const [key, info] of Object.entries(EFFECTS)) {
          if (!groups.has(info.group)) {
            const g = document.createElement("optgroup");
            g.label = info.group;
            groups.set(info.group, g);
            add.append(g);
          }
          const o = el("option", "", info.label);
          o.value = `effect:${key}`;
          groups.get(info.group).append(o);
        }
        const presets = document.createElement("optgroup");
        presets.label = "Presets (replace this track's effects)";
        for (const pr of PRESETS) {
          const o = el("option", "", pr.label);
          o.value = `preset:${pr.key}`;
          presets.append(o);
        }
        add.append(presets);
        add.addEventListener("change", () => {
          const [kind, key] = add.value.split(":");
          if (kind === "effect") doc.fx[i] = withEffect(fx, key);
          else if (kind === "preset") doc.fx[i] = withPreset(fx, key);
          else return;
          effectsClosed.delete(i);
          chainChanged();
        });

        details.append(list, add);
        strip.prepend(head);
        strip.append(basics, details);
        return strip;
      }),
    );
  }

  const togglePlay = () => {
    // Pressing pause during a pending restart means pause.
    if (restartPending) return cancelRestart();
    if (playing) stop();
    else void play();
  };

  /** Turn looping on or off; if it's playing, carry on from the same spot the new way. */
  function toggleLoop() {
    setLoop(!getLoop());
    if (playing) {
      const at = playhead;
      stop();
      playhead = at;
      void play();
    }
    update();
  }

  // ---------- Mouse ----------

  function frameAt(clientX) {
    const rect = els.canvas.getBoundingClientRect();
    const total = timelineLength(clips);
    return Math.max(0, Math.min(total, Math.round((clientX - rect.left + els.scroller.scrollLeft) * spp)));
  }

  els.canvas.addEventListener("pointermove", (e) => {
    if (e.buttons) return;
    const hit = clipAt(e.clientX, e.clientY);
    els.canvas.style.cursor = hit?.mode === "move" ? "grab" : hit?.mode === "repeat" ? "ew-resize" : "";
  });

  els.canvas.addEventListener("pointerdown", (e) => {
    if (!doc || e.button !== 0) return;
    const hit = clipAt(e.clientX, e.clientY);
    if (hit && hit.mode !== "body") return dragClip(e, hit);
    els.canvas.setPointerCapture(e.pointerId);
    const wasPlaying = Boolean(playing);
    stop();
    const start = e.shiftKey ? (selection ? (Math.abs(frameAt(e.clientX) - selection[0]) < Math.abs(frameAt(e.clientX) - selection[1]) ? selection[1] : selection[0]) : playhead) : frameAt(e.clientX);
    const startX = e.clientX;
    let dragging = e.shiftKey;
    const move = (ev) => {
      if (!dragging && Math.abs(ev.clientX - startX) < 4) return;
      dragging = true;
      const f = frameAt(ev.clientX);
      selection = f === start ? null : [Math.min(start, f), Math.max(start, f)];
      // Scroll when dragging past the edge.
      const rect = els.canvas.getBoundingClientRect();
      if (ev.clientX > rect.right - 10) els.scroller.scrollLeft += 20;
      else if (ev.clientX < rect.left + 10) els.scroller.scrollLeft -= 20;
      update();
    };
    const up = (ev) => {
      els.canvas.removeEventListener("pointermove", move);
      els.canvas.removeEventListener("pointerup", up);
      if (dragging) {
        move(ev);
        if (selection) playhead = selection[0];
        picked = null;
      } else {
        // A click: the playhead goes there, and the segment under it is selected.
        selection = null;
        playhead = frameAt(ev.clientX);
        picked = hit?.id != null ? { lane: doc.lanes[hit.i], id: hit.id } : null;
        doc.lanes.forEach((_, i) => showPlacement(i));
      }
      update();
      if (wasPlaying) void play();
    };
    els.canvas.addEventListener("pointermove", move);
    els.canvas.addEventListener("pointerup", up);
  });

  els.scroller.addEventListener(
    "wheel",
    (e) => {
      if (!doc) return;
      e.preventDefault();
      if (e.ctrlKey) {
        const rect = els.canvas.getBoundingClientRect();
        setZoom(spp * Math.pow(1.0015, e.deltaY), e.clientX - rect.left);
      } else {
        els.scroller.scrollLeft += (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * 1.5;
      }
    },
    { passive: false },
  );
  els.scroller.addEventListener("scroll", draw);
  new ResizeObserver(() => {
    if (!doc) return;
    const total = timelineLength(clips);
    spp = Math.min(spp, Math.max(0.05, total / Math.max(1, viewWidth())));
    layout();
    draw();
  }).observe(els.scroller);

  // ---------- Keyboard ----------

  window.addEventListener("keydown", (e) => {
    if (!doc) return;
    const t = e.target;
    if (t instanceof HTMLElement && (["INPUT", "TEXTAREA", "SELECT"].includes(t.tagName) && !(t instanceof HTMLInputElement && t.type === "checkbox"))) return;
    const key = e.key.toLowerCase();
    let handled = true;
    if (e.code === "Space") {
      document.activeElement?.blur?.();
      togglePlay();
    } else if (key === "delete" || key === "backspace") {
      if (selection) cutSelection();
      else deleteSegment();
    }
    else if ((e.ctrlKey && key === "z" && e.shiftKey) || (e.ctrlKey && key === "y")) redo();
    else if (e.ctrlKey && key === "z") undo();
    else if (e.ctrlKey && key === "a") {
      selection = [0, timelineLength(clips)];
      update();
    } else if (e.ctrlKey) handled = false;
    else if (key === "c") cropSelection();
    else if (key === "s") splitHere();
    else if (key === "l") toggleLoop();
    else if (key === "escape") {
      selection = null;
      picked = null;
      update();
    } else if (key === "home") {
      stop();
      playhead = 0;
      els.scroller.scrollLeft = 0;
      update();
    } else if (key === "end") {
      stop();
      playhead = timelineLength(clips);
      follow();
      update();
    } else if (key === "+" || key === "=") setZoom(spp / 1.6);
    else if (key === "-") setZoom(spp * 1.6);
    else handled = false;
    if (handled) e.preventDefault();
  });

  // ---------- Adding tracks ----------
  //
  // Record a new track while the take plays (overdub), or add an audio file.
  // A new track is saved next to the take as "<take> - Track N.wav" (32-bit
  // float, mono), so it's grouped with the take from then on.

  let overdub = null; // { ch, n, from, at, file, chunks, frames, firstPerf, heardPerf, rate, latency }

  function renderAddTrack() {
    const box = els.addTrack;
    const busy = Boolean(overdub);
    const canRecord = capture.available();
    box.replaceChildren();
    const label = el("span", "add-label", "Add a track");
    const from = document.createElement("select");
    from.setAttribute("aria-label", "Record the new track from");
    from.title = "Which input the new track records from";
    for (const [v, t] of [
      ["0", "Input 1"],
      ["1", "Input 2"],
    ]) {
      const o = el("option", "", t);
      o.value = v;
      from.append(o);
    }
    from.value = String(addTrackInput);
    from.disabled = busy;
    from.addEventListener("change", () => (addTrackInput = Number(from.value)));
    const rec = el("button", busy ? "rec-track on" : "rec-track", busy ? "Stop" : "Record");
    rec.type = "button";
    rec.disabled = !busy && !canRecord;
    rec.title = busy
      ? "Stops recording and adds the new track"
      : canRecord
        ? "Plays the take from the playhead and records the chosen input as a new track, in time with it"
        : "Open an input in the recorder first";
    rec.addEventListener("click", () => void (busy ? finishOverdub() : startOverdub()));
    const file = el("button", "secondary", "Add audio file…");
    file.type = "button";
    file.disabled = busy;
    file.title = "Adds a WAV, MP3, FLAC or other audio file as new tracks, starting at the playhead";
    file.addEventListener("click", () => void importAudio());
    const status = el("span", "add-status hint", busy ? `Recording Track ${overdub.n} from Input ${overdub.ch + 1}…` : "");
    box.append(label, from, rec, file, status);
  }
  let addTrackInput = 0;

  async function startOverdub() {
    if (!doc || overdub || !capture.available()) return;
    stop();
    const total = timelineLength(clips);
    const from = selection ? selection[0] : playhead >= total ? 0 : playhead;
    selection = null;
    playhead = from;
    const ch = addTrackInput;
    // The track's number is taken now: it records straight into its own file, so a crash keeps it.
    const n = doc.nextTrack++;
    overdub = { ch, n, from, at: takeFrameAt(from), file: null, chunks: [], frames: 0, firstPerf: Infinity, heardPerf: 0, rate: capture.rate(), latency: capture.inputLatency() };
    renderAddTrack();
    const o = overdub;
    try {
      [o.file] = await api.startTake({ folder: doc.folder, baseName: `${doc.base} - Track ${n}`, files: [{ suffix: "", header: wavHeader(1, o.rate, 32, 0) }] });
    } catch (err) {
      overdub = null;
      renderAddTrack();
      showError(`Couldn't start recording: ${err?.message ?? err}`);
      return;
    }
    // Where it's recording to, and where on the take, are saved now too.
    saveNow();
    // The first frame captured happened when its block arrived, less the block's length (and the input's latency, below).
    await capture.start((data, arrived) => {
      const block = data[ch];
      o.chunks.push(block.slice());
      o.frames += block.length;
      o.firstPerf = Math.min(o.firstPerf, arrived - (o.frames / o.rate) * 1000);
      // Each block goes on the end of the file, with a header over the front that counts it.
      api.write(o.file.id, encodeFrames([block], 32), wavHeader(1, o.rate, 32, o.frames));
    });
    await play({ noLoop: true });
    if (!playing) {
      await capture.stop();
      overdub = null;
      await api.stopTake([o.file.id]);
      await api.trashTake(o.file.path).catch(() => {});
      renderAddTrack();
      return;
    }
    // When the take's first sample reaches the speakers, in performance.now() time.
    const c = ctx;
    const ts = c.getOutputTimestamp?.();
    o.heardPerf =
      ts && ts.contextTime > 0
        ? ts.performanceTime + (playing.startedAt - ts.contextTime) * 1000
        : performance.now() + (playing.startedAt - c.currentTime + (c.outputLatency || 0) + (c.baseLatency || 0)) * 1000;
    // Recording stops by itself at the end of the take.
    const src = playing.sources[0];
    const prev = src.onended;
    src.onended = () => {
      prev?.();
      if (overdub === o) void finishOverdub();
    };
  }

  async function finishOverdub() {
    const o = overdub;
    if (!o) return;
    stop();
    await capture.stop();
    await api.stopTake([o.file.id]);
    overdub = null;
    try {
      const recorded = concat(o.chunks, o.frames);
      // Where in the recording the take's first sample was heard: everything before is pre-roll.
      const capturedStart = o.firstPerf - o.latency * 1000;
      const offset = Math.round(((o.heardPerf - capturedStart) / 1000) * o.rate);
      let aligned = offset >= 0 ? recorded.subarray(Math.min(offset, recorded.length)) : concat([new Float32Array(-offset), recorded], recorded.length - offset);
      if (o.rate !== doc.rate) aligned = await resample(aligned, o.rate, doc.rate);
      const { audio, offset: soundStarts } = trimSilence(aligned);
      if (!audio.length) {
        await api.trashTake(o.file.path).catch(() => {});
        throw new Error("Nothing came in from the input");
      }
      await addTrackAt(audio, o.from + soundStarts, `Track ${o.n}`, "", null, { n: o.n, path: o.file.path });
    } catch (err) {
      showError(`Couldn't add the track: ${err?.message ?? err}`);
    }
    renderAddTrack();
  }

  function concat(chunks, length) {
    const out = new Float32Array(length);
    let p = 0;
    for (const c of chunks) {
      out.set(c.subarray(0, Math.max(0, length - p)), p);
      p += c.length;
    }
    return out;
  }

  async function resample(data, from, to) {
    const ac = new OfflineAudioContext(1, Math.max(1, Math.round((data.length * to) / from)), to);
    const b = ac.createBuffer(1, data.length, from);
    b.copyToChannel(data, 0);
    const s = ac.createBufferSource();
    s.buffer = b;
    s.connect(ac.destination);
    s.start(0);
    return (await ac.startRendering()).getChannelData(0);
  }

  /**
   * Put audio on a new track starting at timeline position `at`, map it back
   * through the edits onto the take, save it as the take's next track file,
   * and add its lane. A track running past the end makes the take longer.
   */
  async function addTrackAt(audio, at, label, sourceName, audioR = null, recorded = null) {
    // A recorded track already has its number and its file (written as it recorded).
    const n = recorded?.n ?? doc.nextTrack++;
    const lane = makeTrackLane(
      { label: label || `Track ${n}`, loop: audio.slice(), loopR: audioR ? audioR.slice() : null, segs: [{ at: takeFrameAt(at) }], sourceName },
      doc.lanes[0].data.length,
    );
    pushUndo();
    doc.lanes.push(lane);
    doc.fx.push(defaultFx());
    rebake(lane);
    commitShadow();
    if (recorded) {
      lane.path = recorded.path;
      saveTrack(lane);
    } else lane.path = await api.writeFile(doc.folder, `${doc.base} - Track ${n}`, trackBytes(lane));
    lanesChanged();
  }

  function wavBytes(channels) {
    const body = encodeFrames(channels, 32);
    const head = wavHeader(channels.length, doc.rate, 32, channels[0].length);
    const bytes = new Uint8Array(head.length + body.length);
    bytes.set(head);
    bytes.set(body, head.length);
    return bytes;
  }

  async function importAudio() {
    const paths = await api.chooseAudio();
    if (!paths?.length) return;
    const at = selection ? selection[0] : playhead >= timelineLength(clips) ? 0 : playhead;
    for (const p of paths) {
      const name = p.split(/[\\/]/).pop();
      try {
        const audio = await decodeAny(await api.readFile(p), name, doc.rate);
        // One track per file: a stereo file stays stereo.
        const [left, right] = audio.channels;
        await addTrackAt(left, at, "", name, right ?? null);
      } catch (err) {
        showError(`Couldn't add ${name}: ${err?.message ?? err}`);
      }
    }
  }

  /** Take a track away. Undo brings it back; its file waits in the history folder till then. */
  function deleteTrack(i) {
    const lane = doc.lanes[i];
    stop();
    pushUndo();
    if (picked?.lane === lane) picked = null;
    doc.lanes.splice(i, 1);
    doc.fx.splice(i, 1);
    holdLane(lane);
    commitShadow();
    effectsClosed.clear();
    lanesChanged();
  }

  function showError(message) {
    els.result.className = "small bad";
    els.result.textContent = message;
    els.result.hidden = false;
  }

  // ---------- Loudness ----------
  //
  // The stereo mix is rendered offline (effects and master included, as it
  // would export) and measured: integrated LUFS against the target, true
  // peak, and the short-term curve drawn under the waveforms.

  function scheduleMeasure() {
    if (!doc) return;
    clearTimeout(measureTimer);
    els.measuring.hidden = false;
    measureTimer = setTimeout(() => void measureNow(), 600);
  }

  async function measureNow() {
    if (!doc) return null;
    const run = ++measureRun;
    const forClips = clips;
    const total = timelineLength(clips);
    if (!total) return null;
    els.measuring.hidden = false;
    const chs = await renderThroughEffects(
      doc.lanes.map((_, i) => i),
      clips,
      2,
      { master: doc.master },
    );
    const result = await measure(chs, doc.rate);
    if (run !== measureRun || !doc) return null; // something changed meanwhile; a newer run is coming
    loud = result;
    measuredFor = forClips;
    els.measuring.hidden = true;
    showLoudness();
    draw();
    return result;
  }

  const fmt = (v, unit) => (Number.isFinite(v) ? `${v.toFixed(1)} ${unit}` : "—");

  function showLoudness() {
    if (!doc) return;
    const t = target();
    els.masterGain.value = String(doc.master.gainDb);
    els.masterGainValue.textContent = `${doc.master.gainDb > 0 ? "+" : ""}${doc.master.gainDb.toFixed(1)} dB`;
    els.limiter.checked = doc.master.limiter;
    els.normalize.textContent = `Normalize to ${t.lufs} LUFS`;
    els.normalize.disabled = normalizing || !timelineLength(clips);
    if (!loud) {
      els.integrated.textContent = "—";
      els.delta.textContent = "";
      els.truePeak.textContent = "—";
      els.loudest.textContent = "—";
      setPop(els.integratedStat, "");
      setPop(els.peakStat, "");
      return;
    }
    const d = loud.integrated - t.lufs;
    els.integrated.textContent = fmt(loud.integrated, "LUFS");
    const state = !Number.isFinite(d) ? "" : Math.abs(d) <= 1 ? "on" : d > 0 ? "over" : "under";
    els.integrated.dataset.state = state;
    els.delta.dataset.state = state;
    els.delta.textContent = !Number.isFinite(d) ? "" : Math.abs(d) < 0.05 ? "on target" : `${Math.abs(d).toFixed(1)} LU ${d > 0 ? "over" : "under"}`;
    els.truePeak.textContent = fmt(loud.truePeak, "dBTP");
    els.truePeak.dataset.state = loud.truePeak > t.peak ? "over" : "on";
    els.loudest.textContent = fmt(loud.maxShortTerm, "LUFS");
    // What the service will do, as a popover on the number it's about.
    const adj = serviceAdjustment(loud.integrated, loud.truePeak, t);
    const verdict = !Number.isFinite(loud.integrated)
      ? "Too quiet to measure."
      : Math.abs(adj.change) < 0.1
        ? `${t.label} will play this as it is.`
        : adj.change < 0
          ? `${t.label} will turn this down ${(-adj.change).toFixed(1)} dB, so anything louder than ${t.lufs} LUFS is headroom thrown away.`
          : adj.limitedByPeak
            ? `${t.label} can only turn this up ${adj.change.toFixed(1)} dB before its peaks reach ${t.peak} dBTP, so it will sound ${(t.lufs - loud.integrated - adj.change).toFixed(1)} dB quieter than other songs. Use the limiter, or Normalize.`
            : `${t.label} will turn this up ${adj.change.toFixed(1)} dB.`;
    setPop(els.integratedStat, verdict);
    setPop(
      els.peakStat,
      loud.truePeak > t.peak
        ? `Peaks reach ${loud.truePeak.toFixed(1)} dBTP, over ${t.label}'s ${t.peak}: turn on the limiter so they don't distort when encoded.`
        : `Peaks stay under ${t.label}'s ${t.peak} dBTP, so encoding won't distort them.`,
    );
    showShortTermAt(playhead);
  }

  function setPop(el, text) {
    if (el.dataset.pop === text) return;
    if (text) el.dataset.pop = text;
    else delete el.dataset.pop;
    refreshTip(el);
  }

  /** The short-term loudness around a timeline position, from the last measurement. */
  function shortTermAt(frame) {
    if (!loud || measuredFor !== clips) return -Infinity;
    const i = Math.round(frame / doc.rate / loud.stepSeconds) - loud.shortTermWindowSteps / 2;
    return loud.shortTerm[Math.max(0, Math.min(loud.shortTerm.length - 1, i))] ?? -Infinity;
  }

  function showShortTermAt(frame) {
    els.shortTerm.textContent = fmt(shortTermAt(frame), "LUFS");
  }

  function masterChanged() {
    if (playing) playing.mix.setMaster(doc.master);
    noteChange();
    showLoudness();
    scheduleMeasure();
    saveSoon();
  }

  function renderMaster() {
    showLoudness();
  }

  /**
   * Set the master gain so the mix measures at the target. If that would push
   * peaks past the target's ceiling, turn on the limiter and measure again,
   * since limiting changes the loudness a little.
   */
  async function normalize() {
    if (!doc || normalizing) return;
    normalizing = true;
    clearTimeout(measureTimer);
    showLoudness();
    const t = target();
    try {
      for (let i = 0; i < 4; i++) {
        const m = await measureNow();
        if (!m || !Number.isFinite(m.integrated)) break;
        const d = t.lufs - m.integrated;
        if (Math.abs(d) < 0.1 && (!(m.truePeak > t.peak) || doc.master.limiter)) break;
        doc.master.gainDb = Math.max(-24, Math.min(24, Math.round((doc.master.gainDb + d) * 10) / 10));
        if (m.truePeak + d > t.peak) {
          doc.master.limiter = true;
          doc.master.ceiling = t.peak;
        }
        if (playing) playing.mix.setMaster(doc.master);
        showLoudness();
      }
    } finally {
      normalizing = false;
      // The gain it settled on (and the limiter) is one step.
      noteChange({ merge: false });
      saveSoon();
      showLoudness();
    }
  }

  function drawLoudness(g, w, h, xOf, total) {
    const top = h - LOUD_H;
    const yOf = (lufs) => top + 6 + ((LOUD_TOP - Math.max(LOUD_BOTTOM, Math.min(LOUD_TOP, lufs))) / (LOUD_TOP - LOUD_BOTTOM)) * (LOUD_H - 12);
    g.fillStyle = "#0f1217";
    g.fillRect(0, top, w, LOUD_H);
    g.fillStyle = COLORS.line;
    g.fillRect(0, top, w, 1);
    const t = target();
    const ty = yOf(t.lufs);

    if (loud && measuredFor === clips) {
      const st = loud.shortTerm;
      const stepFrames = loud.stepSeconds * doc.rate;
      const centre = (i) => (i + loud.shortTermWindowSteps / 2) * stepFrames;
      // Only the points on screen (plus one either side).
      let i0 = Math.max(0, Math.floor(-xOf(0) * spp / stepFrames) - loud.shortTermWindowSteps);
      let i1 = Math.min(st.length - 1, Math.ceil(((w - xOf(0)) * spp) / stepFrames));
      i0 = Math.max(0, i0);
      // Over the target: shaded.
      g.fillStyle = "rgba(255, 90, 90, 0.22)";
      for (let i = i0; i <= i1; i++) {
        if (!(st[i] > t.lufs)) continue;
        const x0 = xOf(centre(i) - stepFrames / 2);
        const x1 = xOf(centre(i) + stepFrames / 2);
        const y = yOf(st[i]);
        g.fillRect(x0, y, Math.max(1, x1 - x0), ty - y);
      }
      // The curve.
      g.strokeStyle = "#7cc4ff";
      g.lineWidth = 1.5;
      g.beginPath();
      let pen = false;
      for (let i = i0; i <= i1; i++) {
        if (!Number.isFinite(st[i]) || st[i] < LOUD_BOTTOM - 10) {
          pen = false;
          continue;
        }
        const x = xOf(centre(i));
        const y = yOf(st[i]);
        if (pen) g.lineTo(x, y);
        else g.moveTo(x, y);
        pen = true;
      }
      g.stroke();
      // Integrated, as a faint line.
      if (Number.isFinite(loud.integrated)) {
        g.fillStyle = "rgba(124, 196, 255, 0.35)";
        g.fillRect(0, Math.round(yOf(loud.integrated)), Math.min(w, xOf(total)), 1);
      }
    }

    // Target line, dashed, labelled.
    g.strokeStyle = "rgba(242, 179, 61, 0.9)";
    g.setLineDash([5, 4]);
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, Math.round(ty) + 0.5);
    g.lineTo(w, Math.round(ty) + 0.5);
    g.stroke();
    g.setLineDash([]);
    g.font = "600 11px 'Segoe UI', sans-serif";
    g.fillStyle = "rgba(242, 179, 61, 0.95)";
    g.fillText(`${t.label} ${t.lufs} LUFS`, w - 132, ty - 4);
    g.fillStyle = COLORS.text;
    g.font = "11px 'Segoe UI', sans-serif";
    g.fillText("Loudness (short-term)", 8, top + 14);
  }

  // ---------- Export ----------

  /**
   * Render tracks through their effects, offline. One channel (a track on its
   * own, no pan; mute and solo don't apply) or two (the mix, with pan, mute
   * and solo). Reverb rings on past the end of the audio.
   */
  async function renderThroughEffects(laneIdx, pieceClips, outChannels, { master = defaultMaster(), mixing = outChannels === 2 } = {}) {
    const len = timelineLength(pieceClips);
    const fxs = laneIdx.map((i) => (mixing ? doc.fx[i] : { ...doc.fx[i], mute: false, solo: false }));
    const tail = Math.round(tailSeconds(fxs) * doc.rate);
    const ctx = new OfflineAudioContext(outChannels, Math.max(1, len + tail), doc.rate);
    const buffers = laneBuffers(ctx, laneIdx, pieceClips);
    // Only the stages that do something, so an untouched track comes out bit for bit.
    // A single track in a stereo mix plays in both ears at full level (no pan law), as streaming plays a mono song.
    // The master's gain goes in the graph; its limiter is the look-ahead brickwall (loudness.js), applied after,
    // which holds true peaks at the ceiling exactly (the live one in playback is close, not exact).
    const m = mixing ? master : defaultMaster();
    await prepareEffects(ctx);
    const mix = buildMix(ctx, buffers, fxs, ctx.destination, { full: false, pan: mixing && laneIdx.length > 1, master: { ...m, limiter: false } });
    for (const s of mix.sources) s.start(0);
    const out = await ctx.startRendering();
    const chs = Array.from({ length: outChannels }, (_, c) => out.getChannelData(c));
    return m.limiter ? limit(chs, doc.rate, m.ceiling) : chs;
  }

  async function exportWav() {
    if (!doc) return;
    stop();
    els.exportBtn.disabled = true;
    els.result.hidden = true;
    try {
      const mp3 = els.bits.value === "mp3";
      const bits = mp3 ? 32 : Number(els.bits.value);
      const base = safeFileName(els.name.value || `${doc.base} edit`);
      const pieces = [clips];
      const separate = doc.lanes.length === 1 || els.separate.checked;
      // Each track on its own (mono, its own effects), or everything as one stereo mix.
      const outputs = separate
        ? doc.lanes.map((l, i) => ({ suffix: doc.lanes.length > 1 ? l.label : "", lanes: [i], channels: l.dataR ? 2 : 1, mixing: false }))
        : [{ suffix: "", lanes: doc.lanes.map((_, i) => i), channels: 2, mixing: true }];
      const written = [];
      for (let p = 0; p < pieces.length; p++) {
        for (const o of outputs) {
          // The master (gain, limiter) is for the stereo mix; a track exported on its own keeps its level.
          const chs = await renderThroughEffects(o.lanes, pieces[p], o.channels, { master: doc.master, mixing: o.mixing });
          const name = [base, o.suffix].filter(Boolean).join(" - ");
          if (mp3) {
            written.push(await api.writeMp3({ folder: doc.folder, base: name, channels: chs, rate: doc.rate, kbps: 320 }));
            continue;
          }
          const body = encodeFrames(chs, bits);
          const head = wavHeader(chs.length, doc.rate, bits, chs[0].length);
          const bytes = new Uint8Array(head.length + body.length);
          bytes.set(head);
          bytes.set(body, head.length);
          written.push(await api.writeFile(doc.folder, name, bytes));
        }
      }
      els.result.className = "small ok";
      els.result.replaceChildren(`Exported ${written.length === 1 ? written[0].split(/[\\/]/).pop() : `${written.length} files`} to ${doc.folder}. `);
      const show = document.createElement("button");
      show.type = "button";
      show.className = "secondary";
      show.textContent = "Show in folder";
      show.addEventListener("click", () => api.showTake(written[0]));
      els.result.append(show);
    } catch (err) {
      els.result.className = "small bad";
      els.result.textContent = `Export failed: ${err?.message ?? err}`;
    }
    els.result.hidden = false;
    els.exportBtn.disabled = false;
  }

  // ---------- Wiring ----------

  els.back.addEventListener("click", close);
  els.play.addEventListener("click", togglePlay);
  els.loop.addEventListener("click", toggleLoop);
  els.split.addEventListener("click", splitHere);
  els.delSeg.addEventListener("click", deleteSegment);
  els.cut.addEventListener("click", cutSelection);
  els.crop.addEventListener("click", cropSelection);
  els.undo.addEventListener("click", undo);
  els.redo.addEventListener("click", redo);
  els.zoomIn.addEventListener("click", () => setZoom(spp / 1.6));
  els.zoomOut.addEventListener("click", () => setZoom(spp * 1.6));
  els.fit.addEventListener("click", fit);
  els.exportBtn.addEventListener("click", () => void exportWav());
  els.target.replaceChildren(
    ...TARGETS.map((t) => {
      const o = document.createElement("option");
      o.value = t.key;
      o.textContent = `${t.label}: ${t.lufs} LUFS, peaks under ${t.peak} dBTP`;
      return o;
    }),
  );
  els.target.value = localStorage.getItem(TARGET_KEY) ?? "spotify";
  els.target.addEventListener("change", () => {
    localStorage.setItem(TARGET_KEY, els.target.value);
    if (doc) {
      doc.master.ceiling = target().peak;
      masterChanged();
    }
    showLoudness();
    draw();
  });
  els.masterGain.addEventListener("input", () => {
    doc.master.gainDb = Number(els.masterGain.value);
    masterChanged();
  });
  els.masterGain.addEventListener("dblclick", () => {
    doc.master.gainDb = 0;
    masterChanged();
  });
  els.limiter.addEventListener("change", () => {
    doc.master.limiter = els.limiter.checked;
    doc.master.ceiling = target().peak;
    masterChanged();
  });
  els.normalize.addEventListener("click", () => void normalize());
  for (const el of [els.name, els.separate, els.bits]) el.addEventListener("change", saveSoon);
  // Scrolling and zooming are remembered too.
  els.scroller.addEventListener("scroll", saveSoon, { passive: true });

  return {
    open,
    isOpen,
    /** The playback device changed in the recorder. */
    outputChanged: () => void applyOutput(),
    /** The recorder's input opened or closed: whether a track can be recorded. */
    inputChanged: () => doc && !overdub && renderAddTrack(),
    /** Looping was turned on or off in the takes list. */
    loopChanged: () => doc && update(),
    /** The listening volume moved in the recorder. */
    volumeChanged: () => playing?.listen.gain.setTargetAtTime(getVolume(), ctx.currentTime, 0.02),
  };
}
