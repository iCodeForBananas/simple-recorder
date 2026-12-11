import { describe, expect, it } from "vitest";
import {
  breakPositions,
  buildPeaks,
  crop,
  cut,
  joinAt,
  joinPositions,
  loopPosition,
  bakeTrack,
  clipEnd,
  repeatsToFill,
  timelinePosition,
  snap,
  trimSilence,
  parts,
  rangeMinMax,
  render,
  sourceFrame,
  splitAt,
  timelineLength,
  wholeClip,
} from "./renderer/edit.js";

const ramp = (n) => Float32Array.from({ length: n }, (_, i) => i);
const play = (clips, n = 100) => Array.from(render([ramp(n)], clips)[0]);

describe("cut", () => {
  it("removes a range from the middle", () => {
    const clips = cut(wholeClip(10), 3, 6);
    expect(clips).toEqual([
      { start: 0, end: 3, breakBefore: false },
      { start: 6, end: 10, breakBefore: false },
    ]);
    expect(play(clips, 10)).toEqual([0, 1, 2, 6, 7, 8, 9]);
  });

  it("takes the range either way round and clamps to the take", () => {
    expect(play(cut(wholeClip(10), 8, -5), 10)).toEqual([8, 9]);
    expect(play(cut(wholeClip(10), 7, 99), 10)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("cuts across earlier cuts in timeline terms", () => {
    // Timeline after the first cut: 0 1 2 6 7 8 9; remove positions 2..4 (2, 6).
    expect(play(cut(cut(wholeClip(10), 3, 6), 2, 4), 10)).toEqual([0, 1, 7, 8, 9]);
  });

  it("leaves nothing when everything is cut", () => {
    expect(cut(wholeClip(10), 0, 10)).toEqual([]);
  });

  it("keeps a part break that was inside the cut, at the cut", () => {
    const split = splitAt(wholeClip(10), 5);
    const clips = cut(split, 3, 7);
    expect(play(clips, 10)).toEqual([0, 1, 2, 7, 8, 9]);
    expect(breakPositions(clips)).toEqual([3]);
  });
});

describe("crop", () => {
  it("keeps only the selection", () => {
    expect(play(crop(wholeClip(10), 2, 5), 10)).toEqual([2, 3, 4]);
  });

  it("an empty selection changes nothing", () => {
    const clips = wholeClip(10);
    expect(crop(clips, 4, 4)).toBe(clips);
  });
});

describe("splitAt and parts", () => {
  it("divides the take into parts without changing the audio", () => {
    const clips = splitAt(splitAt(wholeClip(10), 6), 3);
    expect(play(clips, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(breakPositions(clips)).toEqual([3, 6]);
    expect(parts(clips).map((p) => play(p, 10))).toEqual([
      [0, 1, 2],
      [3, 4, 5],
      [6, 7, 8, 9],
    ]);
  });

  it("ignores a split at either end", () => {
    const clips = wholeClip(10);
    expect(splitAt(clips, 0)).toBe(clips);
    expect(splitAt(clips, 10)).toBe(clips);
  });

  it("joinAt undoes a split", () => {
    expect(joinAt(splitAt(wholeClip(10), 4), 4)).toEqual(wholeClip(10));
  });

  it("a split is not a cut point", () => {
    expect(joinPositions(splitAt(wholeClip(10), 4))).toEqual([]);
    expect(joinPositions(cut(wholeClip(10), 2, 4))).toEqual([2]);
  });
});

describe("render", () => {
  it("fades both sides of a cut so it doesn't click", () => {
    const ones = new Float32Array(20).fill(1);
    const [out] = render([ones], cut(wholeClip(20), 8, 12), 4);
    expect(out.length).toBe(16);
    expect(Array.from(out.slice(3, 13))).toEqual([1, 0.75, 0.5, 0.25, 0, 0, 0.25, 0.5, 0.75, 1]);
    expect(out[0]).toBe(1);
    expect(out[15]).toBe(1);
  });

  it("renders every channel the same way", () => {
    const [l, r] = render([ramp(6), ramp(6).map((v) => -v)], cut(wholeClip(6), 1, 3));
    expect(Array.from(l)).toEqual([0, 3, 4, 5]);
    expect(Array.from(r)).toEqual([-0, -3, -4, -5]);
  });
});

describe("helpers", () => {
  it("maps timeline to take frames", () => {
    const clips = cut(wholeClip(10), 2, 5);
    expect(sourceFrame(clips, 1)).toBe(1);
    expect(sourceFrame(clips, 2)).toBe(5);
    expect(sourceFrame(clips, 7)).toBe(-1);
    expect(timelineLength(clips)).toBe(7);
  });

  it("peaks agree with the samples", () => {
    const data = Float32Array.from({ length: 1000 }, (_, i) => Math.sin(i / 10));
    const peaks = buildPeaks(data, 64);
    const [lo, hi] = rangeMinMax(data, peaks, 0, 1000);
    expect(lo).toBeCloseTo(Math.min(...data), 6);
    expect(hi).toBeCloseTo(Math.max(...data), 6);
    expect(rangeMinMax(data, peaks, 10, 12)).toEqual([data[10], data[11]]);
  });
});

describe("loopPosition", () => {
  it("runs on normally until the end of the loop", () => {
    expect(loopPosition(100, 50, 0, 1000)).toBe(150);
  });

  it("wraps to the start, as many times as it takes", () => {
    expect(loopPosition(900, 150, 0, 1000)).toBe(50);
    expect(loopPosition(0, 2500, 0, 1000)).toBe(500);
  });

  it("goes round a selection, not the whole take", () => {
    expect(loopPosition(200, 350, 200, 500)).toBe(250);
  });
});

describe("added tracks as clips", () => {
  const loop = Float32Array.from([1, 2, 3]);

  it("lays a loop out its number of times from where it starts", () => {
    expect(Array.from(bakeTrack(loop, 2, 2, 10))).toEqual([0, 0, 1, 2, 3, 1, 2, 3, 0, 0]);
  });

  it("cuts off what runs past the end, and what starts before 0", () => {
    expect(Array.from(bakeTrack(loop, 7, 3, 10))).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 2, 3]);
    expect(Array.from(bakeTrack(loop, -1, 1, 4))).toEqual([2, 3, 0, 0]);
  });

  it("knows where it ends and how many repeats fill the take", () => {
    expect(clipEnd(2, 3, 4)).toBe(14);
    expect(repeatsToFill(2, 3, 10)).toBe(3);
    expect(repeatsToFill(9, 3, 10)).toBe(1);
  });

  it("finds a take frame on the edited timeline", () => {
    const clips = cut(wholeClip(10), 2, 5); // take frames 2..4 are gone
    expect(timelinePosition(clips, 1)).toBe(1);
    expect(timelinePosition(clips, 6)).toBe(3);
    expect(timelinePosition(clips, 3)).toBe(2); // cut out: where the timeline carries on
    expect(timelinePosition(clips, 12)).toBe(9); // past the end runs on
    expect(timelinePosition(wholeClip(10), 4)).toBe(4);
  });

  it("snaps to the nearest target in reach, or not at all", () => {
    expect(snap(103, [0, 100, 110], 5)).toEqual({ value: 100, target: 100 });
    expect(snap(150, [0, 100], 5)).toEqual({ value: 150, target: null });
  });

  it("trims silence either side of a recording", () => {
    const { audio, offset } = trimSilence(Float32Array.from([0, 0, 0.5, 0, 0.25, 0]));
    expect(Array.from(audio)).toEqual([0.5, 0, 0.25]);
    expect(offset).toBe(2);
  });
});

import { bakeClips, clipStop, splitClip, splitClipsAt, trimEnd, trimStart, wholeSource } from "./renderer/edit.js";

describe("clips on a track", () => {
  const src = Float32Array.from([1, 2, 3, 4, 5, 6]);

  it("bakes an untouched clip bit for bit", () => {
    expect(Array.from(bakeClips([wholeSource(src)], 8, { fadeFrames: 2 }))).toEqual([1, 2, 3, 4, 5, 6, 0, 0]);
  });

  it("splitting doesn't change what's heard", () => {
    const whole = Array.from(bakeClips([wholeSource(src, null, 1, 2)], 14, { fadeFrames: 2 }));
    for (let t = 0; t < 14; t++) {
      expect(Array.from(bakeClips(splitClipsAt([wholeSource(src, null, 1, 2)], t), 14, { fadeFrames: 2 }))).toEqual(whole);
    }
  });

  it("splits a looping clip into whole loops and the loop it's in", () => {
    const parts = splitClip(wholeSource(src, null, 0, 3), 8);
    expect(parts.map((p) => [p.from, p.to, p.at, p.repeats])).toEqual([
      [0, 6, 0, 1],
      [0, 2, 6, 1],
      [2, 6, 8, 1],
      [0, 6, 12, 1],
    ]);
  });

  it("moves a piece, fading where it was cut", () => {
    const [a, b] = splitClip(wholeSource(src), 3);
    const moved = { ...b, at: 10 };
    const out = Array.from(bakeClips([a, moved], 14, { fadeFrames: 1 }));
    // a ends where it was cut: its last frame fades. b begins where it was cut: its first frame fades.
    expect(out).toEqual([1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 6, 0]);
  });

  it("trims either end within the audio", () => {
    const c = wholeSource(src, null, 10);
    expect(trimStart(c, 12)).toMatchObject({ from: 2, at: 12 });
    expect(trimStart(c, 5)).toMatchObject({ from: 0, at: 10 });
    expect(trimEnd(c, 13)).toMatchObject({ to: 3 });
    expect(trimEnd(c, 30)).toMatchObject({ to: 6 });
    expect(clipStop(trimEnd(c, 13))).toBe(13);
  });
});
