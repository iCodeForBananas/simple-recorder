/**
 * A take's project: everything the editor does to a take that isn't audio,
 * kept in "<take>.srproj" next to it so the take opens as it was left. The
 * cuts and splits (with their undo history), each track's volume, pan, mute,
 * solo and effects, the master gain and limiter, the export choices, and
 * where the playhead, selection and zoom were.
 *
 * The audio itself stays in the take's own files; added tracks keep their
 * clip (start, loops) inside their WAV. Tracks are matched by label ("Input
 * 1", "Track 3"), so a track added or deleted outside the editor only costs
 * that track its settings.
 *
 * Pure; covered by project.test.mjs.
 */

import { reviveFx, reviveMaster } from "./effects.js";

export const PROJECT_EXT = ".srproj";
const VERSION = 1;
const HISTORY = 100;

const plainClips = (clips) => clips.map((c) => ({ start: c.start, end: c.end, breakBefore: Boolean(c.breakBefore) }));

/**
 * @param {object} s { rate, frames, labels, fx, master, clips, undo, redo, playhead, selection, spp, scroll, exportAs }
 * @returns {string} the project file's text
 */
export function serializeProject(s) {
  return JSON.stringify({
    app: "Simple Recorder",
    version: VERSION,
    rate: s.rate,
    frames: s.frames,
    tracks: s.labels.map((label, i) => ({ label, ...s.fx[i], effects: s.fx[i].effects.map(({ id, ...e }) => e) })),
    master: s.master,
    clips: plainClips(s.clips),
    undo: s.undo.slice(-HISTORY).map(plainClips),
    redo: s.redo.slice(-HISTORY).map(plainClips),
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

/**
 * Read a project for the take as it is now: `labels` its tracks, `frames`
 * its length, `rate` its sample rate. Returns null for anything that isn't a
 * project of this take's rate; otherwise what could be restored:
 *
 *   { fx, master, clips, undo, redo, playhead, selection, view, exportAs }
 *
 * `fx[i]` is null for a track the project doesn't know, and `clips` null if
 * the saved edit no longer fits the take (then the history goes with it).
 */
export function restoreProject(text, { labels, frames, rate }) {
  let p;
  try {
    p = JSON.parse(text);
  } catch {
    return null;
  }
  if (!p || typeof p !== "object" || p.version !== VERSION || p.rate !== rate) return null;

  const tracks = new Map((Array.isArray(p.tracks) ? p.tracks : []).filter((t) => t && typeof t.label === "string").map((t) => [t.label, t]));
  const fx = labels.map((label) => (tracks.has(label) ? reviveFx(tracks.get(label)) : null));

  // A take that grew (a track now runs past the old end) still plays its new tail.
  let clips = validClips(p.clips, frames);
  if (clips && Number.isInteger(p.frames) && frames > p.frames) {
    const last = clips[clips.length - 1];
    if (last && last.end === p.frames) clips[clips.length - 1] = { ...last, end: frames };
    else clips = null;
  }
  const history = (list) => (clips && Array.isArray(list) ? list.map((c) => validClips(c, frames)).filter(Boolean) : []);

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
      eachPart: Boolean(e.eachPart),
      bits: typeof e.bits === "string" ? e.bits : null,
    },
  };
}
