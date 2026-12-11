/**
 * The editor's model: a take is never changed in place. An edit is a list of
 * clips, each a range of the original recording, played one after another:
 *
 *   [{ start, end, breakBefore }]   // source frames, end exclusive
 *
 * Cutting removes a range of that timeline, cropping keeps one, and splitting
 * marks a break (breakBefore) where the take divides into parts that export
 * as separate files. Every operation returns a new list, so undo is a stack.
 *
 * Pure functions; covered by edit.test.mjs.
 */

/** The untouched take. */
export function wholeClip(frames) {
  return frames > 0 ? [{ start: 0, end: frames, breakBefore: false }] : [];
}

export function timelineLength(clips) {
  let n = 0;
  for (const c of clips) n += c.end - c.start;
  return n;
}

/** The clips covering timeline [a, b). A clip cut at its front loses its break. */
function slice(clips, a, b) {
  const out = [];
  let pos = 0;
  for (const c of clips) {
    const len = c.end - c.start;
    const from = Math.max(a, pos);
    const to = Math.min(b, pos + len);
    if (to > from) {
      out.push({ start: c.start + (from - pos), end: c.start + (to - pos), breakBefore: from === pos ? c.breakBefore : false });
    }
    pos += len;
  }
  return out;
}

/** Timeline positions where a part begins (not counting 0). */
export function breakPositions(clips) {
  const out = [];
  let pos = 0;
  for (const c of clips) {
    if (c.breakBefore && pos > 0) out.push(pos);
    pos += c.end - c.start;
  }
  return out;
}

/** Drop empty clips, join neighbours that are really one range, and never start with a break. */
function normalize(clips) {
  const out = [];
  for (const c of clips) {
    if (c.end <= c.start) continue;
    const prev = out[out.length - 1];
    if (prev && !c.breakBefore && prev.end === c.start) prev.end = c.end;
    else out.push({ ...c });
  }
  if (out.length) out[0].breakBefore = false;
  return out;
}

function clampRange(clips, a, b) {
  const total = timelineLength(clips);
  const lo = Math.max(0, Math.min(a, b, total));
  const hi = Math.min(total, Math.max(a, b, 0));
  return [Math.round(lo), Math.round(hi)];
}

/** Remove timeline [a, b). A part break inside the removed range survives at the cut. */
export function cut(clips, a, b) {
  const [lo, hi] = clampRange(clips, a, b);
  if (hi <= lo) return clips;
  const total = timelineLength(clips);
  const left = slice(clips, 0, lo);
  const right = slice(clips, hi, total);
  const removedBreak = breakPositions(clips).some((p) => p > lo && p < hi);
  if (right.length && removedBreak && lo > 0) right[0].breakBefore = true;
  return normalize([...left, ...right]);
}

/** Keep only timeline [a, b). */
export function crop(clips, a, b) {
  const [lo, hi] = clampRange(clips, a, b);
  if (hi <= lo) return clips;
  return normalize(slice(clips, lo, hi));
}

/** Start a new part at timeline position t. */
export function splitAt(clips, t) {
  const total = timelineLength(clips);
  const at = Math.round(t);
  if (at <= 0 || at >= total) return clips;
  const right = slice(clips, at, total);
  right[0].breakBefore = true;
  return normalize([...slice(clips, 0, at), ...right]);
}

/** Undo a split: remove the break at timeline position t, if there is one. */
export function joinAt(clips, t) {
  let pos = 0;
  let changed = false;
  const out = clips.map((c) => {
    const hit = c.breakBefore && pos === t;
    pos += c.end - c.start;
    if (!hit) return c;
    changed = true;
    return { ...c, breakBefore: false };
  });
  return changed ? normalize(out) : clips;
}

/** The clips of each part, in order. */
export function parts(clips) {
  const out = [];
  for (const c of clips) {
    if (!out.length || c.breakBefore) out.push([]);
    out[out.length - 1].push({ ...c, breakBefore: false });
  }
  return out;
}

/** Timeline positions where two clips meet that weren't next to each other in the take: the cut points. */
export function joinPositions(clips) {
  const out = [];
  let pos = 0;
  for (let i = 0; i < clips.length; i++) {
    if (i > 0 && clips[i - 1].end !== clips[i].start) out.push(pos);
    pos += clips[i].end - clips[i].start;
  }
  return out;
}

/**
 * Play the clips out of the source channels into new buffers. Where a cut
 * joins two places that weren't together, each side gets a short fade so the
 * join doesn't click.
 */
export function render(channels, clips, fadeFrames = 0) {
  const total = timelineLength(clips);
  const joins = joinPositions(clips);
  return channels.map((src) => {
    const out = new Float32Array(total);
    let pos = 0;
    for (const c of clips) {
      out.set(src.subarray(c.start, c.end), pos);
      pos += c.end - c.start;
    }
    if (fadeFrames > 0) {
      let prev = 0;
      const lengths = clips.map((c) => c.end - c.start);
      let k = 0;
      for (const j of joins) {
        // The clips either side of this join.
        while (prev + lengths[k] < j) prev += lengths[k++];
        const before = lengths[k];
        const after = lengths[k + 1] ?? 0;
        const n = Math.min(fadeFrames, Math.floor(before / 2), Math.floor(after / 2));
        for (let i = 0; i < n; i++) {
          const g = i / n;
          out[j - 1 - i] *= g;
          out[j + i] *= g;
        }
      }
    }
    return out;
  });
}

/** Map a timeline position to a frame of the take, or -1 past the end. */
export function sourceFrame(clips, t) {
  let pos = 0;
  for (const c of clips) {
    const len = c.end - c.start;
    if (t < pos + len) return c.start + (t - pos);
    pos += len;
  }
  return -1;
}

/**
 * Min and max of every `bucket` frames, so the waveform can be drawn zoomed
 * out without touching every sample.
 */
export function buildPeaks(data, bucket) {
  const n = Math.ceil(data.length / bucket);
  const min = new Float32Array(n);
  const max = new Float32Array(n);
  for (let b = 0; b < n; b++) {
    let lo = Infinity;
    let hi = -Infinity;
    const end = Math.min(data.length, (b + 1) * bucket);
    for (let i = b * bucket; i < end; i++) {
      const v = data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = lo;
    max[b] = hi;
  }
  return { bucket, min, max };
}

/** Min and max of source frames [s0, s1), from the peaks where the range is wide enough. */
export function rangeMinMax(data, peaks, s0, s1) {
  let lo = Infinity;
  let hi = -Infinity;
  if (s1 - s0 >= peaks.bucket * 2) {
    const b0 = Math.floor(s0 / peaks.bucket);
    const b1 = Math.min(peaks.min.length, Math.ceil(s1 / peaks.bucket));
    for (let b = b0; b < b1; b++) {
      if (peaks.min[b] < lo) lo = peaks.min[b];
      if (peaks.max[b] > hi) hi = peaks.max[b];
    }
  } else {
    const end = Math.min(s1, data.length);
    for (let i = Math.max(0, s0); i < end; i++) {
      const v = data[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
  }
  return [lo, hi];
}

/**
 * Where looping playback has got to: it started at `from`, has played
 * `elapsed` frames, and goes round [loopStart, loopEnd) once it reaches the
 * end. (Starting before the loop plays into it; it never goes back before
 * loopStart.)
 */
export function loopPosition(from, elapsed, loopStart, loopEnd) {
  const pos = from + elapsed;
  const len = loopEnd - loopStart;
  if (len <= 0 || pos < loopEnd) return pos;
  return loopStart + ((pos - loopEnd) % len);
}

// ---------- Added tracks as clips ----------
//
// A track added in the editor is a clip: its own audio (`source`, a loop or
// a recording), where it starts on the take (`start`, in the take's frames)
// and how many times it plays back to back (`repeats`). What's heard is that
// laid out on a silent track the length of the take.

/** The track as heard: `source` played `repeats` times from `start`, on `frames` of silence. */
export function bakeTrack(source, start, repeats, frames) {
  const out = new Float32Array(frames);
  const len = source.length;
  if (!len) return out;
  for (let r = 0; r < repeats; r++) {
    const at = start + r * len;
    if (at >= frames) break;
    if (at + len <= 0) continue;
    const from = Math.max(0, -at);
    out.set(source.subarray(from, Math.min(len, frames - at)), Math.max(0, at));
  }
  return out;
}

/** Where a clip ends: after its last repeat. */
export const clipEnd = (start, length, repeats) => start + length * repeats;

/** How many repeats reach the end of the take from `start` (at least one). */
export function repeatsToFill(start, length, frames) {
  if (length <= 0) return 1;
  return Math.max(1, Math.ceil((frames - start) / length));
}

/**
 * A take frame's place on the timeline after edits. A frame that was cut
 * out lands where the timeline carries on (the next kept frame); past the
 * end, it runs on beyond the end.
 */
export function timelinePosition(clips, frame) {
  let pos = 0;
  let best = null;
  for (const c of clips) {
    if (frame >= c.start && frame < c.end) return pos + (frame - c.start);
    if (frame < c.start && (best === null || c.start < best.start)) best = { start: c.start, pos };
    pos += c.end - c.start;
  }
  if (best) return best.pos;
  const last = clips[clips.length - 1];
  return last && frame >= last.end ? pos + (frame - last.end) : pos;
}

/**
 * Snap a value to the nearest target within `tolerance`, or leave it. Returns
 * { value, target } where target is what it snapped to (or null).
 */
export function snap(value, targets, tolerance) {
  let best = null;
  for (const t of targets) {
    const d = Math.abs(t - value);
    if (d <= tolerance && (best === null || d < Math.abs(best - value))) best = t;
  }
  return best === null ? { value, target: null } : { value: best, target: best };
}

/** A recording's sound without the silence either side: { audio, offset } where offset is the first kept frame. */
export function trimSilence(data, floor = 1e-6) {
  let a = 0;
  let b = data.length;
  while (a < b && Math.abs(data[a]) <= floor) a++;
  while (b > a && Math.abs(data[b - 1]) <= floor) b--;
  return { audio: data.subarray(a, b), offset: a };
}

// ---------- Clips on a track ----------
//
// Every track, a recorded input or an added one, is a list of clips. A clip
// is a range of some audio (`src`, and `srcR` for the right side of a stereo
// one): frames [from, to), placed at take frame `at`, played `repeats` times
// back to back. Splitting, trimming, moving and deleting clips arranges the
// song; the audio itself is never changed.
//
//   { src, srcR, from, to, at, repeats }

export const clipLength = (c) => (c.to - c.from) * c.repeats;
export const clipStop = (c) => c.at + clipLength(c);

/** A clip of all of `src`, at `at`. */
export function wholeSource(src, srcR = null, at = 0, repeats = 1) {
  return { src, srcR, from: 0, to: src.length, at: Math.round(at), repeats: Math.max(1, Math.round(repeats)) };
}

/** Does clip `b` carry straight on from clip `a`: the same audio, from where `a` left off, where `a` ends? */
function continues(a, b) {
  return a.src === b.src && a.repeats === 1 && a.to === b.from && clipStop(a) === b.at;
}

/**
 * The track as heard, `frames` long: each clip laid out in order (a later
 * clip plays over an earlier one where they overlap). Where a clip starts or
 * ends somewhere other than its audio's own start and end, and doesn't carry
 * straight on from a neighbour, it fades over `fadeFrames` so it doesn't click.
 * An untouched clip comes out bit for bit.
 */
export function bakeClips(clipList, frames, { right = false, fadeFrames = 0 } = {}) {
  const out = new Float32Array(frames);
  for (const c of clipList) {
    const src = right ? (c.srcR ?? c.src) : c.src;
    const len = c.to - c.from;
    if (len <= 0) continue;
    const piece = src.subarray(c.from, c.to);
    for (let r = 0; r < c.repeats; r++) {
      const at = c.at + r * len;
      if (at >= frames) break;
      const skip = Math.max(0, -at);
      const n = Math.min(len, frames - at);
      if (n > skip) out.set(piece.subarray(skip, n), at + skip);
    }
    if (fadeFrames <= 0) continue;
    const n = Math.min(fadeFrames, Math.floor(len / 2));
    const fadeIn = c.from > 0 && !clipList.some((o) => o !== c && continues(o, c));
    const fadeOut = c.to < src.length && !clipList.some((o) => o !== c && continues(c, o));
    const end = clipStop(c);
    for (let i = 0; i < n; i++) {
      const g = i / n;
      if (fadeIn && c.at + i >= 0 && c.at + i < frames) out[c.at + i] *= g;
      if (fadeOut && end - 1 - i >= 0 && end - 1 - i < frames) out[end - 1 - i] *= g;
    }
  }
  return out;
}

/**
 * Split a clip at take frame `t`: the pieces either side, which play exactly
 * as the clip did. A looping clip split mid-loop becomes up to four: the
 * whole loops before, the rest of the loop it's in (in two), and the whole
 * loops after. Returns [clip] when `t` isn't inside it.
 */
export function splitClip(c, t) {
  t = Math.round(t);
  if (t <= c.at || t >= clipStop(c)) return [c];
  const len = c.to - c.from;
  const k = Math.floor((t - c.at) / len);
  const within = (t - c.at) % len;
  const out = [];
  if (k > 0) out.push({ ...c, repeats: k });
  if (within > 0) {
    const loopAt = c.at + k * len;
    out.push({ ...c, to: c.from + within, at: loopAt, repeats: 1 });
    out.push({ ...c, from: c.from + within, at: t, repeats: 1 });
    if (c.repeats - k - 1 > 0) out.push({ ...c, at: loopAt + len, repeats: c.repeats - k - 1 });
  } else {
    out.push({ ...c, at: t, repeats: c.repeats - k });
  }
  return out;
}

/** Split every clip that `t` falls inside. */
export function splitClipsAt(clipList, t) {
  return clipList.flatMap((c) => splitClip(c, t));
}

/** Trim a clip's start to take frame `t` (it keeps its place; only where it begins changes). At least `min` frames stay. */
export function trimStart(c, t, min = 1) {
  if (c.repeats !== 1) return c;
  const from = Math.max(0, Math.min(c.to - min, c.from + Math.round(t) - c.at));
  return { ...c, from, at: c.at + (from - c.from) };
}

/** Trim a clip's end to take frame `t`, no further than its audio goes. */
export function trimEnd(c, t, min = 1) {
  if (c.repeats !== 1) return c;
  const to = Math.min(c.src.length, Math.max(c.from + min, c.from + Math.round(t) - c.at));
  return { ...c, to };
}
