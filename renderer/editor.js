// The editor: a take's inputs as waveforms, one lane each, on one timeline.
// Select, cut, crop, split into parts, undo, and export WAV. The take on disk
// is never touched; edits are a list of clips (edit.js) until exported.
//
// A take recorded as separate files ("… - Input 1.wav", "… - Input 2.wav")
// opens as one: both lanes, edited together, so they stay in sync.

import { buildPeaks, breakPositions, crop, cut, joinPositions, loopPosition, parts, rangeMinMax, render, splitAt, timelineLength, wholeClip } from "./edit.js";
import { BIT_DEPTHS, decodeWav, encodeFrames, safeFileName, wavHeader } from "./wav.js";
import { EFFECTS, PRESETS, buildMix, prepareEffects, defaultFx, defaultFxFor, defaultMaster, panLabel, tailSeconds, withEffect, withPreset, withoutEffect } from "./effects.js";
import { TARGETS, limit, measure, serviceAdjustment } from "./loudness.js";
import { routeContext } from "./output.js";
import { refreshTip } from "./tips.js";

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

export function createEditor({ api, getOutputId, getVolume, getLoop, setLoop, onClose }) {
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
    parts: $("#ed-parts"),
    name: $("#ed-name"),
    separate: $("#ed-separate"),
    separateWrap: $("#ed-sep-wrap"),
    eachPart: $("#ed-each-part"),
    partsWrap: $("#ed-parts-wrap"),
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

  /** @type {null | { folder: string, base: string, rate: number, lanes: { label: string, data: Float32Array, peaks: object }[], fromSeparateFiles: boolean }} */
  let doc = null;
  let clips = [];
  let undoStack = [];
  let redoStack = [];
  let spp = 1000; // samples per CSS pixel
  let playhead = 0;
  let selection = null; // [a, b] timeline frames, a < b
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

  async function open(files, folder) {
    stop();
    els.result.hidden = true;
    const decoded = [];
    for (const f of files) {
      const bytes = await api.readFile(f.path);
      decoded.push({ ...f, wav: decodeWav(bytes) });
    }
    const rate = decoded[0].wav.sampleRate;
    if (decoded.some((d) => d.wav.sampleRate !== rate)) throw new Error("These files have different sample rates");
    const frames = Math.min(...decoded.flatMap((d) => d.wav.channels.map((c) => c.length)));
    const lanes = [];
    for (const d of decoded) {
      d.wav.channels.forEach((data, c) => {
        const label = decoded.length > 1 ? (d.name.match(/Input \d+/)?.[0] ?? d.name) : d.wav.channels.length === 2 ? `Input ${c + 1}` : "Mono";
        const trimmed = data.length > frames ? data.subarray(0, frames) : data;
        lanes.push({ label, data: trimmed, peaks: buildPeaks(trimmed, PEAK_BUCKET) });
      });
    }
    const base = files.length > 1 ? files[0].name.replace(/ - Input \d+\.wav$/i, "") : files[0].name.replace(/\.wav$/i, "");
    doc = { folder, base, rate, lanes, fromSeparateFiles: files.length > 1, fx: defaultFxFor(lanes.length), master: defaultMaster() };
    loud = null;
    measuredFor = null;
    clips = wholeClip(frames);
    undoStack = [];
    redoStack = [];
    playhead = 0;
    selection = null;
    rendered = null;

    // Export at the highest quality there is: 32-bit float keeps every bit the
    // interface captured, and nothing the edit does can clip it.
    els.bits.value = "32";
    els.title.textContent = base;
    els.info.textContent = `${lanes.length === 1 ? "Mono" : `${lanes.length} inputs`}, ${(rate / 1000).toLocaleString()} kHz`;
    els.name.value = `${base} edit`;
    els.separate.checked = doc.fromSeparateFiles;
    els.separateWrap.hidden = lanes.length < 2;

    els.view.hidden = false;
    renderMixer();
    renderMaster();
    fit();
    update();
  }

  function close() {
    stop();
    if (ctx) void ctx.close();
    ctx = null;
    doc = null;
    rendered = null;
    els.view.hidden = true;
    onClose();
  }

  const isOpen = () => Boolean(doc);

  // ---------- Edits ----------

  function apply(next) {
    if (next === clips) return;
    stop();
    undoStack.push(clips);
    redoStack = [];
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

  function splitHere() {
    apply(splitAt(clips, playhead));
  }

  function undo() {
    if (!undoStack.length) return;
    stop();
    redoStack.push(clips);
    clips = undoStack.pop();
    selection = null;
    playhead = Math.min(playhead, timelineLength(clips));
    update();
  }

  function redo() {
    if (!redoStack.length) return;
    stop();
    undoStack.push(clips);
    clips = redoStack.pop();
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

      g.fillStyle = COLORS.text;
      g.font = "12px 'Segoe UI', sans-serif";
      g.fillText(lane.label, 8, top + 16);
    });

    drawLoudness(g, w, h, xOf, total);

    // Cut points (thin) and part breaks (bold, labelled).
    g.fillStyle = COLORS.cutMark;
    for (const j of joinPositions(clips)) {
      const x = xOf(j);
      if (x >= 0 && x <= w) g.fillRect(Math.round(x), RULER, 1, h - RULER);
    }
    const breaks = breakPositions(clips);
    g.font = "600 11px 'Segoe UI', sans-serif";
    [0, ...breaks].forEach((p, i) => {
      const x = xOf(p);
      if (breaks.length && x >= -200 && x <= w) {
        g.fillStyle = COLORS.part;
        if (i > 0) g.fillRect(Math.round(x) - 1, RULER, 2, h - RULER);
        // Along the bottom of the waveforms, clear of the ruler and the lane names.
        g.fillText(`Part ${i + 1}`, Math.max(4, x + 6), h - LOUD_H - 8);
      }
    });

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

  function update() {
    if (!doc) return;
    layout();
    const total = timelineLength(clips);
    const r = doc.rate;
    els.pos.textContent = clock(playhead / r);
    els.sel.textContent = selection ? `${clock(selection[0] / r)} – ${clock(selection[1] / r)} (${clock((selection[1] - selection[0]) / r)})` : "none";
    els.len.textContent = clock(total / r);
    const n = breakPositions(clips).length + 1;
    els.parts.textContent = n > 1 ? `${n} parts` : "";
    els.partsWrap.hidden = n < 2;
    els.cut.disabled = !selection;
    els.crop.disabled = !selection;
    els.split.disabled = playhead <= 0 || playhead >= total;
    els.undo.disabled = !undoStack.length;
    els.redo.disabled = !redoStack.length;
    els.play.textContent = playing ? "Pause" : selection ? "Play selection" : "Play";
    els.loop.setAttribute("aria-pressed", String(getLoop()));
    els.loop.title = getLoop() ? `Looping ${selection ? "the selection" : "the whole take"} (L)` : "Loop: start again from the beginning at the end (L)";
    els.exportBtn.disabled = total === 0;
    if (measuredFor !== clips) scheduleMeasure();
    showLoudness();
    draw();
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

  /** One mono buffer per track, with the edits applied; rebuilt only when the edits change. */
  function renderedBuffers(c) {
    if (rendered?.clips === clips) return rendered.buffers;
    const channels = render(
      doc.lanes.map((l) => l.data),
      clips,
      Math.round(FADE_SECONDS * doc.rate),
    );
    const total = channels[0]?.length ?? 0;
    const buffers = channels.map((ch) => {
      const b = c.createBuffer(1, Math.max(1, total), doc.rate);
      b.copyToChannel(ch, 0);
      return b;
    });
    rendered = { clips, buffers };
    return buffers;
  }

  async function play() {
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
    const loop = getLoop();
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
    for (const s of p.sources) {
      try {
        s.stop();
      } catch {
        // Already stopped.
      }
    }
    update();
  }

  // ---------- Mixer ----------
  //
  // One strip per track. Changes are heard at once while playing, and export
  // renders through the same effects.

  function fxChanged() {
    if (playing) playing.mix.set(doc.fx);
    scheduleMeasure();
  }

  /**
   * An effect was added or removed: the chain itself is different, so live
   * playback is rebuilt from where it had got to, and the strips redrawn.
   */
  function chainChanged() {
    const wasPlaying = Boolean(playing);
    stop();
    renderMixer();
    scheduleMeasure();
    if (wasPlaying) void play();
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

  /** Which tracks have their effects open; kept while the strips are redrawn. */
  const effectsOpen = new Set();

  function el(tag, className, text) {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function renderMixer() {
    els.mixer.replaceChildren(
      ...doc.lanes.map((lane, i) => {
        const fx = doc.fx[i];
        const strip = el("div", "strip");

        // Top line: name, volume, pan, mute, solo, reset.
        const head = el("div", "strip-head");
        const title = el("b", "", lane.label);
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

        const basics = el("div", "strip-basics");
        basics.append(
          slider({ label: "Volume", min: -24, max: 12, step: 0.5, value: fx.volumeDb, format: db, onInput: (v) => ((fx.volumeDb = v), fxChanged()) }),
          slider({ label: "Pan", min: -1, max: 1, step: 0.01, value: fx.pan, format: panLabel, onInput: (v) => ((fx.pan = v), fxChanged()), title: "Where the track sits in the stereo mix" }),
        );

        // The effects, folded away until wanted.
        const details = el("details", "fx-accordion");
        details.open = effectsOpen.has(i);
        details.addEventListener("toggle", () => (details.open ? effectsOpen.add(i) : effectsOpen.delete(i)));
        const summary = el("summary", "", "Effects");
        const count = el("span", "fx-count");
        const showCount = () => {
          const on = fx.effects.filter((e) => e.amount > 0).length;
          count.textContent = fx.effects.length ? `${on} on${on < fx.effects.length ? `, ${fx.effects.length - on} at 0` : ""}` : "none yet";
        };
        showCount();
        summary.append(count);
        details.append(summary);

        const list = el("div", "fx-list");
        for (const e of fx.effects) {
          const info = EFFECTS[e.type];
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
          effectsOpen.add(i);
          chainChanged();
        });

        details.append(list, add);
        strip.append(head, basics, details);
        return strip;
      }),
    );
  }

  const togglePlay = () => (playing ? stop() : void play());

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

  els.canvas.addEventListener("pointerdown", (e) => {
    if (!doc || e.button !== 0) return;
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
      } else {
        selection = null;
        playhead = frameAt(ev.clientX);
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
    } else if (key === "delete" || key === "backspace") cutSelection();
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
    showLoudness();
    scheduleMeasure();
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
  async function renderThroughEffects(laneIdx, pieceClips, outChannels, { master = defaultMaster() } = {}) {
    const datas = render(
      laneIdx.map((i) => doc.lanes[i].data),
      pieceClips,
      Math.round(FADE_SECONDS * doc.rate),
    );
    const len = datas[0]?.length ?? 0;
    const mixing = outChannels === 2;
    const fxs = laneIdx.map((i) => (mixing ? doc.fx[i] : { ...doc.fx[i], mute: false, solo: false }));
    const tail = Math.round(tailSeconds(fxs) * doc.rate);
    const ctx = new OfflineAudioContext(outChannels, Math.max(1, len + tail), doc.rate);
    const buffers = datas.map((d) => {
      const b = ctx.createBuffer(1, Math.max(1, len), doc.rate);
      b.copyToChannel(d, 0);
      return b;
    });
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
      const bits = Number(els.bits.value);
      const base = safeFileName(els.name.value || `${doc.base} edit`);
      const pieces = els.eachPart.checked && !els.partsWrap.hidden ? parts(clips) : [clips];
      const separate = doc.lanes.length === 1 || els.separate.checked;
      // Each track on its own (mono, its own effects), or everything as one stereo mix.
      const outputs = separate
        ? doc.lanes.map((l, i) => ({ suffix: doc.lanes.length > 1 ? l.label : "", lanes: [i], channels: 1 }))
        : [{ suffix: "", lanes: doc.lanes.map((_, i) => i), channels: 2 }];
      const written = [];
      for (let p = 0; p < pieces.length; p++) {
        for (const o of outputs) {
          // The master (gain, limiter) is for the stereo mix; a track exported on its own keeps its level.
          const chs = await renderThroughEffects(o.lanes, pieces[p], o.channels, { master: doc.master });
          const body = encodeFrames(chs, bits);
          const head = wavHeader(chs.length, doc.rate, bits, chs[0].length);
          const bytes = new Uint8Array(head.length + body.length);
          bytes.set(head);
          bytes.set(body, head.length);
          const name = [base, pieces.length > 1 ? `Part ${p + 1}` : "", o.suffix].filter(Boolean).join(" - ");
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
  els.cut.addEventListener("click", cutSelection);
  els.crop.addEventListener("click", cropSelection);
  els.split.addEventListener("click", splitHere);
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
  // Parts only matter once there's a split.
  els.eachPart.addEventListener("change", update);

  return {
    open,
    isOpen,
    /** The playback device changed in the recorder. */
    outputChanged: () => void applyOutput(),
    /** Looping was turned on or off in the takes list. */
    loopChanged: () => doc && update(),
    /** The listening volume moved in the recorder. */
    volumeChanged: () => playing?.listen.gain.setTargetAtTime(getVolume(), ctx.currentTime, 0.02),
  };
}
