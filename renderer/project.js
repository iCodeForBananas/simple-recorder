/**
 * A take's project: everything the editor does to a take that isn't audio,
 * kept in "<take>.srproj" next to it so the take opens as it was left, and
 * saved as you go. The cuts, each track's segments (split, moved, deleted,
 * looped), volume, pan, mute, solo and effects, the master gain and limiter,
 * the export choices, where the playhead, selection and zoom were, and the
 * last HISTORY changes to all of it, so they can still be undone after the
 * app is closed and opened again.
 *
 * The audio itself stays in the take's own files; added tracks also keep
 * their segments inside their WAV, which wins over the project. A track
 * taken away by a change that can still be undone (deleted, or added and
 * then undone) is kept in the history folder and named by `held`.
 *
 * Tracks are matched by label ("Input 1", "Track 3"), so a track added or
 * deleted outside the editor only costs that track its settings.
 *
 * A segment is { s0, s1, at, repeats }: source frames [s0, s1) of the
 * track's own audio, placed at take frame `at`, played `repeats` times.
 *
 * Pure; covered by project.test.mjs.
 */

import { reviveFx, reviveMaster } from "./effects.js";

export const PROJECT_EXT = ".srproj";
/** Changes that can be undone, kept and saved. */
export const HISTORY = 100;
const VERSION = 3;

const plainClips = (clips) => clips.map((c) => ({ start: c.start, end: c.end, breakBefore: Boolean(c.breakBefore) }));
const plainSegs = (segs) => segs.map(({ s0, s1, at, repeats }) => ({ s0, s1, at, repeats }));
const plainFx = (fx) => ({ ...fx, effects: fx.effects.map(({ id, ...e }) => e) });
const plainTrack = (t) => ({ label: t.label, ...(t.held ? { held: t.held } : {}), segs: plainSegs(t.segs), ...plainFx(t.fx) });

/**
 * @param {object} s {
 *   rate, frames, nextTrack, tracks: [{ label, segs, fx }], master, clips,
 *   undo, redo, playhead, selection, spp, scroll, exportAs, recording
 * }; an undo or redo step is { clips, master, tracks: [{ label, segs, fx, held? }] },
 * the whole edit as it was; `recording` is { label, at } while a track records
 * @returns {string} the project file's text
 */
export function serializeProject(s) {
  const step = (st) => ({ clips: plainClips(st.clips), master: { ...st.master }, tracks: st.tracks.map(plainTrack) });
  return JSON.stringify({
    app: "Simple Recorder",
    version: VERSION,
    rate: s.rate,
    frames: s.frames,
    nextTrack: s.nextTrack,
    tracks: s.tracks.map(plainTrack),
    master: s.master,
    clips: plainClips(s.clips),
    undo: s.undo.slice(-HISTORY).map(step),
    redo: s.redo.slice(-HISTORY).map(step),
    playhead: s.playhead,
    selection: s.selection,
    view: { spp: s.spp, scroll: s.scroll },
    exportAs: s.exportAs,
    ...(s.recording ? { recording: s.recording } : {}),
  });
}

/** The ids of the tracks a project's history keeps in the history folder. */
export function heldIds(text) {
  try {
    const p = JSON.parse(text);
    const ids = new Set();
    for (const st of [...(Array.isArray(p?.undo) ? p.undo : []), ...(Array.isArray(p?.redo) ? p.redo : [])]) {
      for (const t of Array.isArray(st?.tracks) ? st.tracks : []) if (typeof t?.held === "string" && HELD_ID.test(t.held)) ids.add(t.held);
    }
    return [...ids];
  } catch {
    return [];
  }
}

/** A held track's id: letters, digits and dashes only, so it's always a plain file name. */
export const HELD_ID = /^[a-z0-9-]{4,64}$/i;

/** A clip list that makes sense for a take `frames` long, or null. */
function validClips(clips, frames) {
  if (!Array.isArray(clips)) return null;
  const out = [];
  for (const c of clips) {
    if (!c || !Number.isInteger(c.start) || !Number.isInteger(c.end)) return null;
    if (c.start < 0 || c.end <= c.start || c.end > frames) return null;
    out.push({ start: c.start, end: c.end, breakBefore: Boolean(c.breakBefore) });
  }
  return out;
}

/** Segments that make sense for audio `length` frames long, or null. */
export function validSegs(segs, length = Infinity) {
  if (!Array.isArray(segs)) return null;
  const out = [];
  for (const g of segs) {
    if (!g || ![g.s0, g.s1, g.at, g.repeats].every(Number.isInteger)) return null;
    if (g.s0 < 0 || g.s1 <= g.s0 || g.s1 > length || g.at < 0 || g.repeats < 1 || g.repeats > 9999) return null;
    out.push({ s0: g.s0, s1: g.s1, at: g.at, repeats: g.repeats });
  }
  return out;
}

/**
 * Read a project for the take as it is now: `tracks` its tracks ({ label,
 * length } with `length` the frames of that track's own audio), `frames` its
 * length, `rate` its sample rate. Returns null for anything that isn't a
 * project of this take's rate; otherwise what could be restored:
 *
 *   { segs, fx, master, nextTrack, clips, undo, redo, playhead, selection, view, exportAs, recording }
 *
 * `segs[i]` and `fx[i]` are null for a track the project doesn't know (or,
 * for segs, an older project that didn't keep them), and `clips` null if the
 * saved edit no longer fits the take (then the history goes with it).
 *
 * A history step is { clips, master, tracks: [{ label, held, segs, fx }] }.
 * A track that's here now has `held` null and segments checked against its
 * audio; a held one's segments are checked once its audio is read. Steps
 * from before version 3 kept only the cuts and segments: their `master` and
 * `tracks` are null, and each track there is { label, segs }.
 */
export function restoreProject(text, { tracks: lanes, frames, rate }) {
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || ![1, 2, VERSION].includes(p.version) || p.rate !== rate) return null;

  const tracks = new Map((Array.isArray(p.tracks) ? p.tracks : []).filter((t) => t && typeof t.label === "string").map((t) => [t.label, t]));
  const fx = lanes.map(({ label }) => (tracks.has(label) ? reviveFx(tracks.get(label)) : null));
  const segs = lanes.map(({ label, length }) => validSegs(tracks.get(label)?.segs, length));
  const lengthOf = new Map(lanes.map((l) => [l.label, l.length]));

  // A take that grew (a track now runs past the old end) still plays its new tail.
  let clips = validClips(p.clips, frames);
  if (clips && Number.isInteger(p.frames) && frames > p.frames) {
    const last = clips[clips.length - 1];
    if (last && last.end === p.frames) clips[clips.length - 1] = { ...last, end: frames };
    else clips = null;
  }

  /** One step, or null if it can't be put back as it was. */
  const step = (x) => {
    // Version 1 kept only the cuts, version 2 the cuts and segments.
    const c = validClips(Array.isArray(x) ? x : x?.clips, frames);
    if (!c) return null;
    if (p.version < VERSION) {
      const old = [];
      for (const [label, g] of Object.entries(x?.segs && typeof x.segs === "object" ? x.segs : {})) {
        const v = lengthOf.has(label) ? validSegs(g, lengthOf.get(label)) : null;
        if (v) old.push({ label, segs: v });
      }
      return { clips: c, master: null, tracks: null, segs: old };
    }
    if (!Array.isArray(x.tracks)) return null;
    const out = [];
    const seen = new Set();
    for (const t of x.tracks) {
      if (!t || typeof t.label !== "string" || seen.has(t.label)) return null;
      seen.add(t.label);
      const held = typeof t.held === "string" && HELD_ID.test(t.held) ? t.held : null;
      // A track that's neither here nor held can't be put back: nor can this step.
      if (!held && !lengthOf.has(t.label)) return null;
      const g = validSegs(t.segs, held ? Infinity : lengthOf.get(t.label));
      if (!g) return null;
      out.push({ label: t.label, held, segs: g, fx: reviveFx(t) });
    }
    return { clips: c, master: reviveMaster(x.master), tracks: out };
  };
  // Undo goes back from the end, redo forward from the end: past a step that can't be restored, none can.
  const history = (list) => {
    if (!clips || !Array.isArray(list)) return [];
    const out = [];
    for (let k = list.length - 1; k >= 0 && out.length < HISTORY; k--) {
      const s = step(list[k]);
      if (!s) break;
      out.unshift(s);
    }
    return out;
  };

  const total = clips ? clips.reduce((n, c) => n + c.end - c.start, 0) : frames;
  const frame = (v) => Math.max(0, Math.min(total, Math.round(Number(v) || 0)));
  let selection = null;
  if (clips && Array.isArray(p.selection)) {
    const [a, b] = [frame(p.selection[0]), frame(p.selection[1])];
    if (b > a) selection = [a, b];
  }
  const spp = Number(p.view?.spp);
  const e = p.exportAs && typeof p.exportAs === "object" ? p.exportAs : {};
  const r = p.recording;

  return {
    segs,
    fx,
    master: reviveMaster(p.master),
    nextTrack: Number.isInteger(p.nextTrack) && p.nextTrack > 0 ? p.nextTrack : 0,
    clips,
    undo: history(p.undo),
    redo: history(p.redo),
    playhead: clips ? frame(p.playhead) : 0,
    selection,
    view: clips && spp > 0 ? { spp, scroll: Math.max(0, Number(p.view.scroll) || 0) } : null,
    exportAs: {
      name: typeof e.name === "string" ? e.name : null,
      separate: typeof e.separate === "boolean" ? e.separate : null,
      bits: typeof e.bits === "string" ? e.bits : null,
    },
    recording: r && typeof r.label === "string" && Number.isInteger(r.at) && r.at >= 0 ? { label: r.label, at: r.at } : null,
  };
}
