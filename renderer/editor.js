// The editor: a take's inputs as waveforms, one lane each, on one timeline.
// Select, cut, crop, split into parts, undo, and export WAV. The take on disk
// is never touched; edits are a list of clips (edit.js) until exported.
//
// A take recorded as separate files ("… - Input 1.wav", "… - Input 2.wav")
// opens as one: both lanes, edited together, so they stay in sync.

import { buildPeaks, breakPositions, crop, cut, joinPositions, parts, rangeMinMax, render, splitAt, timelineLength, wholeClip } from "./edit.js";
import { BIT_DEPTHS, decodeWav, encodeFrames, safeFileName, wavHeader } from "./wav.js";

const RULER = 24;
const PEAK_BUCKET = 256;
const FADE_SECONDS = 0.004;
const COLORS = {
  bg: "#111214",
  lane: "#17181b",
  line: "#2e3137",
  wave: "#5fd38d",
  waveSel: "#a6f0c4",
  sel: "rgba(245, 197, 24, 0.16)",
  selEdge: "rgba(245, 197, 24, 0.7)",
  playhead: "#ffffff",
  cutMark: "rgba(255, 255, 255, 0.28)",
  part: "#f5c518",
  text: "#9a9ea6",
};

const $ = (sel) => document.querySelector(sel);

/** 1:23.456 */
function clock(seconds) {
  const s = Math.max(0, seconds);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(3).padStart(6, "0")}`;
}

export function createEditor({ api, getOutputId, onClose }) {
  const els = {
    view: $("#editor-view"),
    back: $("#ed-back"),
    title: $("#ed-title"),
    info: $("#ed-info"),
    play: $("#ed-play"),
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
  let rendered = null; // { clips, buffer }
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
    doc = { folder, base, rate, lanes, fromSeparateFiles: files.length > 1 };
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
    els.info.textContent = `${lanes.length === 1 ? "mono" : `${lanes.length} inputs`} · ${(rate / 1000).toLocaleString()} kHz`;
    els.name.value = `${base} edit`;
    els.separate.checked = doc.fromSeparateFiles;
    els.separateWrap.hidden = lanes.length < 2;

    els.view.hidden = false;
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
    const laneH = (h - RULER) / doc.lanes.length;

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
        // Along the bottom, clear of the ruler and the lane names.
        g.fillText(`Part ${i + 1}`, Math.max(4, x + 6), h - 8);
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
    els.exportBtn.disabled = total === 0;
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
    if (!ctx?.setSinkId) return;
    const id = getOutputId() || "";
    try {
      if (ctx.sinkId !== id) await ctx.setSinkId(id);
    } catch {
      // The chosen output went away: fall back to the system default.
      if (ctx.sinkId !== "") await ctx.setSinkId("");
    }
  }

  function renderedBuffer(c) {
    if (rendered?.clips === clips) return rendered.buffer;
    const channels = render(
      doc.lanes.map((l) => l.data),
      clips,
      Math.round(FADE_SECONDS * doc.rate),
    );
    const total = channels[0]?.length ?? 0;
    const buffer = c.createBuffer(Math.max(1, channels.length), Math.max(1, total), doc.rate);
    channels.forEach((ch, i) => buffer.copyToChannel(ch, i));
    rendered = { clips, buffer };
    return buffer;
  }

  async function play() {
    if (!doc || playing) return;
    const total = timelineLength(clips);
    if (!total) return;
    const c = await ensureContext();
    const buffer = renderedBuffer(c);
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
    const source = c.createBufferSource();
    source.buffer = buffer;
    // A mono take plays in both ears.
    source.connect(c.destination);
    source.start(0, from / doc.rate, (end - from) / doc.rate);
    playing = { source, from, startedAt: c.currentTime, end, returnTo };
    source.onended = () => {
      if (playing?.source !== source) return;
      playing = null;
      playhead = returnTo;
      cancelAnimationFrame(raf);
      update();
    };
    const tick = () => {
      if (!playing) return;
      playhead = Math.min(playing.end, playing.from + Math.round((c.currentTime - playing.startedAt) * doc.rate));
      follow();
      els.pos.textContent = clock(playhead / doc.rate);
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
    p.source.onended = null;
    try {
      p.source.stop();
    } catch {
      // Already stopped.
    }
    update();
  }

  const togglePlay = () => (playing ? stop() : void play());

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

  // ---------- Export ----------

  async function exportWav() {
    if (!doc) return;
    stop();
    els.exportBtn.disabled = true;
    els.result.hidden = true;
    try {
      const bits = Number(els.bits.value);
      const base = safeFileName(els.name.value || `${doc.base} edit`);
      const fade = Math.round(FADE_SECONDS * doc.rate);
      const pieces = els.eachPart.checked && !els.partsWrap.hidden ? parts(clips) : [clips];
      // Which lanes go in which file.
      const groups =
        doc.lanes.length > 1 && els.separate.checked
          ? doc.lanes.map((l, i) => ({ suffix: l.label, lanes: [i] }))
          : [{ suffix: "", lanes: doc.lanes.map((_, i) => i) }];
      const written = [];
      for (let p = 0; p < pieces.length; p++) {
        const channels = render(
          doc.lanes.map((l) => l.data),
          pieces[p],
          fade,
        );
        for (const grp of groups) {
          const chs = grp.lanes.map((i) => channels[i]);
          const body = encodeFrames(chs, bits);
          const head = wavHeader(chs.length, doc.rate, bits, chs[0].length);
          const bytes = new Uint8Array(head.length + body.length);
          bytes.set(head);
          bytes.set(body, head.length);
          const name = [base, pieces.length > 1 ? `Part ${p + 1}` : "", grp.suffix].filter(Boolean).join(" - ");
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
  els.cut.addEventListener("click", cutSelection);
  els.crop.addEventListener("click", cropSelection);
  els.split.addEventListener("click", splitHere);
  els.undo.addEventListener("click", undo);
  els.redo.addEventListener("click", redo);
  els.zoomIn.addEventListener("click", () => setZoom(spp / 1.6));
  els.zoomOut.addEventListener("click", () => setZoom(spp * 1.6));
  els.fit.addEventListener("click", fit);
  els.exportBtn.addEventListener("click", () => void exportWav());
  // Parts only matter once there's a split.
  els.eachPart.addEventListener("change", update);

  return {
    open,
    isOpen,
    /** The playback device changed in the recorder. */
    outputChanged: () => void applyOutput(),
  };
}
