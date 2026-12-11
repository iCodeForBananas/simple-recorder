/**
 * A take's project: everything the editor does to a take that isn't audio,
 * kept in "<take>.srproj" next to it so the take opens as it was left. The
 * cuts (with their undo history), each track's segments (split, moved,
 * deleted, looped), volume, pan, mute, solo and effects, the master gain and
 * limiter, the export choices, and where the playhead, selection and zoom
 * were.
 *
 * The audio itself stays in the take's own files; added tracks also keep
 * their segments inside their WAV, which wins over the project. Tracks are
 * matched by label ("Input 1", "Track 3"), so a track added or deleted
 * outside the editor only costs that track its settings.
 *
 * A segment is { s0, s1, at, repeats }: source frames [s0, s1) of the
 * track's own audio, placed at take frame `at`, played `repeats` times.
 *
 * Pure; covered by project.test.mjs.
 */

import { reviveFx, reviveMaster } from "./effects.js";

export const PROJECT_EXT = ".srproj";
const VERSION = 2;
const HISTORY = 100;

const plainClips = (clips) => clips.map((c) => ({ start: c.start, end: c.end, breakBefore: Boolean(c.breakBefore) }));
const plainSegs = (segs) => segs.map(({ s0, s1, at, repeats }) => ({ s0, s1, at, repeats }));
/** An undo step: { clips, segs: { [label]: segments } }. */
const plainStep = (step) => ({ clips: plainClips(step.clips), segs: Object.fromEntries(Object.entries(step.segs ?? {}).map(([k, v]) => [k, plainSegs(v)])) });

/**
 * @param {object} s { rate, frames, labels, segs, fx, master, clips, undo, redo, playhead, selection, spp, scroll, exportAs };
 *   segs[i] is track i's segments, undo/redo are steps as above
 * @returns {string} the project file's text
 */
export function serializeProject(s) {
  return JSON.stringify({
    app: "Simple Recorder",
    version: VERSION,
    rate: s.rate,
    frames: s.frames,
    tracks: s.labels.map((label, i) => ({ label, segs: plainSegs(s.segs[i]), ...s.fx[i], effects: s.fx[i].effects.map(({ id, ...e }) => e) })),
    master: s.master,
    clips: plainClips(s.clips),
    undo: s.undo.slice(-HISTORY).map(plainStep),
    redo: s.redo.slice(-HISTORY).map(plainStep),
    playhead: s.playhead,
    selection: s.selection,
    view: { spp: s.spp, scroll: s.scroll },
    exportAs: s.exportAs,
  });
}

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
function validSegs(segs, length) {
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
 *   { segs, fx, master, clips, undo, redo, playhead, selection, view, exportAs }
 *
 * `segs[i]` and `fx[i]` are null for a track the project doesn't know (or,
 * for segs, an older project that didn't keep them), and `clips` null if the
 * saved edit no longer fits the take (then the history goes with it).
 */
export function restoreProject(text, { tracks: lanes, frames, rate }) {
  const labels = lanes.map((l) => l.label);
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    return null;
  }
  // Version 1 (before tracks had segments) still opens, without them.
  if (!p || typeof p !== "object" || (p.version !== 1 && p.version !== VERSION) || p.rate !== rate) return null;

  const tracks = new Map((Array.isArray(p.tracks) ? p.tracks : []).filter((t) => t && typeof t.label === "string").map((t) => [t.label, t]));
  const fx = labels.map((label) => (tracks.has(label) ? reviveFx(tracks.get(label)) : null));
  const segs = lanes.map(({ label, length }) => validSegs(tracks.get(label)?.segs, length));
  const lengthOf = new Map(lanes.map((l) => [l.label, l.length]));

  // A take that grew (a track now runs past the old end) still plays its new tail.
  let clips = validClips(p.clips, frames);
  if (clips && Number.isInteger(p.frames) && frames > p.frames) {
    const last = clips[clips.length - 1];
    if (last && last.end === p.frames) clips[clips.length - 1] = { ...last, end: frames };
    else clips = null;
  }
  const step = (x) => {
    // Version 1 kept only the cuts.
    const c = validClips(Array.isArray(x) ? x : x?.clips, frames);
    if (!c) return null;
    const out = {};
    for (const [label, g] of Object.entries(x?.segs && typeof x.segs === "object" ? x.segs : {})) {
      const v = lengthOf.has(label) ? validSegs(g, lengthOf.get(label)) : null;
      if (v) out[label] = v;
    }
    return { clips: c, segs: out };
  };
  const history = (list) => (clips && Array.isArray(list) ? list.map(step).filter(Boolean) : []);

  const total = clips ? clips.reduce((n, c) => n + c.end - c.start, 0) : frames;
  const frame = (v) => Math.max(0, Math.min(total, Math.round(Number(v) || 0)));
  let selection = null;
  if (clips && Array.isArray(p.selection)) {
    const [a, b] = [frame(p.selection[0]), frame(p.selection[1])];
    if (b > a) selection = [a, b];
  }
  const spp = Number(p.view?.spp);
  const e = p.exportAs && typeof p.exportAs === "object" ? p.exportAs : {};

  return {
    segs,
    fx,
    master: reviveMaster(p.master),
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
  };
}
