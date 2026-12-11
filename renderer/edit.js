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

// ---------- Segments: a track's clips ----------
//
// A track is a list of segments. Each plays a range of its source audio
// (`s0`..`s1`) from `at` on the take, `repeats` times back to back. A
// recording starts as one segment covering all of it; splitting makes two
// that play exactly what one did; deleting one leaves silence where it was.

/** How long one pass of a segment is, and where its last pass ends. */
export const segmentLength = (seg) => seg.s1 - seg.s0;
export const segmentEnd = (seg) => seg.at + segmentLength(seg) * seg.repeats;

/**
 * Split a segment at take frame `p`, into segments that together play the
 * same sound. In the middle of a looped segment that's up to four: the
 * whole loops before, the rest of the cut loop either side, the whole loops
 * after. `makeId` gives each new piece an id. Outside the segment, or at
 * its very edges, the segment comes back as it was.
 */
export function splitSegment(seg, p, makeId) {
  const len = segmentLength(seg);
  if (len <= 0 || p <= seg.at || p >= segmentEnd(seg)) return [seg];
  const k = Math.floor((p - seg.at) / len); // which pass the split falls in
  const off = p - (seg.at + k * len); // how far into that pass
  const piece = (s0, s1, at, repeats = 1) => ({ ...seg, id: makeId(), s0, s1, at, repeats });
  const out = [];
  if (k > 0) out.push(piece(seg.s0, seg.s1, seg.at, k));
  if (off > 0) {
    out.push(piece(seg.s0, seg.s0 + off, seg.at + k * len));
    out.push(piece(seg.s0 + off, seg.s1, p));
  } else {
    // On a loop's seam: the passes before and the passes from here.
    out.push(piece(seg.s0, seg.s1, p, seg.repeats - k));
    return out;
  }
  if (seg.repeats - k - 1 > 0) out.push(piece(seg.s0, seg.s1, seg.at + (k + 1) * len, seg.repeats - k - 1));
  return out;
}

/** The segment playing at take frame `p` (the last one, where they overlap), or null. */
export function segmentAt(segments, p) {
  for (let i = segments.length - 1; i >= 0; i--) {
    const s = segments[i];
    if (p >= s.at && p < segmentEnd(s)) return s;
  }
  return null;
}

/**
 * A track as heard: each segment's audio laid at its place, later segments
 * over earlier ones where they overlap. `channel` picks `src.l` or `src.r`
 * (a mono segment plays its left in both).
 */
export function bakeSegments(segments, frames, channel = "l") {
  const out = new Float32Array(frames);
  for (const seg of segments) {
    const src = (channel === "r" ? seg.src.r : null) ?? seg.src.l;
    const piece = src.subarray(seg.s0, seg.s1);
    const len = piece.length;
    if (!len) continue;
    for (let r = 0; r < seg.repeats; r++) {
      const at = seg.at + r * len;
      if (at >= frames) break;
      if (at + len <= 0) continue;
      out.set(piece.subarray(Math.max(0, -at), Math.min(len, frames - at)), Math.max(0, at));
    }
  }
  return out;
}
