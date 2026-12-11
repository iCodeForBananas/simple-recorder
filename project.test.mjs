import { describe, expect, it } from "vitest";
import { restoreProject, serializeProject } from "./renderer/project.js";
import { defaultFx, defaultMaster, withEffect, withPreset } from "./renderer/effects.js";

const state = (over = {}) => ({
  rate: 48000,
  frames: 1000,
  labels: ["Input 1", "Input 2"],
  segs: [[{ s0: 0, s1: 1000, at: 0, repeats: 1 }], [{ s0: 0, s1: 1000, at: 0, repeats: 1 }]],
  fx: [defaultFx(), defaultFx()],
  master: defaultMaster(),
  clips: [{ start: 0, end: 1000, breakBefore: false }],
  undo: [],
  redo: [],
  playhead: 0,
  selection: null,
  spp: 10,
  scroll: 0,
  exportAs: { name: "Song edit", separate: true, bits: "32" },
  ...over,
});
const lanes = (...labels) => labels.map((label) => ({ label, length: 1000 }));
const take = { tracks: lanes("Input 1", "Input 2"), frames: 1000, rate: 48000 };
const whole = [{ start: 0, end: 1000, breakBefore: false }];
const noIds = (fx) => ({ ...fx, effects: fx.effects.map(({ id, ...e }) => e) });

describe("project", () => {
  it("brings back the edit, the mix and the view", () => {
    const fx = [{ ...withEffect(withPreset(defaultFx(), "bass"), "hall"), volumeDb: -3, pan: 0.25, solo: true }, { ...defaultFx(), mute: true }];
    fx[0].effects[0].amount = 72;
    const s = state({
      fx,
      master: { gainDb: 2.5, limiter: true, ceiling: -1 },
      clips: [{ start: 0, end: 300, breakBefore: false }, { start: 500, end: 1000, breakBefore: true }],
      segs: [
        [{ s0: 0, s1: 400, at: 0, repeats: 1 }, { s0: 600, s1: 1000, at: 700, repeats: 2 }],
        [{ s0: 0, s1: 1000, at: 0, repeats: 1 }],
      ],
      undo: [{ clips: whole, segs: { "Input 1": [{ s0: 0, s1: 1000, at: 0, repeats: 1 }] } }],
      playhead: 120,
      selection: [100, 200],
      spp: 4,
      scroll: 33,
      exportAs: { name: "Mine", separate: false, bits: "mp3" },
    });
    const p = restoreProject(serializeProject(s), take);
    expect(p.fx.map(noIds)).toEqual(fx.map(noIds));
    expect(p.segs).toEqual(s.segs);
    expect(p.master).toEqual(s.master);
    expect(p.clips).toEqual(s.clips);
    expect(p.undo).toEqual(s.undo);
    expect(p.playhead).toBe(120);
    expect(p.selection).toEqual([100, 200]);
    expect(p.view).toEqual({ spp: 4, scroll: 33 });
    expect(p.exportAs).toEqual(s.exportAs);
  });

  it("gives restored effects ids of their own", () => {
    const p = restoreProject(serializeProject(state({ fx: [withPreset(defaultFx(), "vocal"), withPreset(defaultFx(), "vocal")] })), take);
    const ids = p.fx.flatMap((f) => f.effects.map((e) => e.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every(Number.isInteger)).toBe(true);
  });

  it("matches tracks by label", () => {
    const s = state({ labels: ["Input 1", "Input 2", "Track 3"], fx: [defaultFx(), { ...defaultFx(), pan: -1 }, { ...defaultFx(), volumeDb: 6 }] });
    const p = restoreProject(serializeProject({ ...s, segs: [...s.segs, [{ s0: 0, s1: 10, at: 5, repeats: 1 }]] }), { ...take, tracks: lanes("Input 2", "Track 4") });
    expect(p.fx[0].pan).toBe(-1);
    expect(p.fx[1]).toBeNull();
  });

  it("drops an edit that no longer fits the take, keeping the mix", () => {
    const s = state({ fx: [{ ...defaultFx(), mute: true }, defaultFx()], playhead: 900, undo: [{ clips: whole, segs: {} }] });
    const p = restoreProject(serializeProject(s), { ...take, frames: 800 });
    expect(p.clips).toBeNull();
    expect(p.undo).toEqual([]);
    expect(p.playhead).toBe(0);
    expect(p.fx[0].mute).toBe(true);
  });

  it("plays the new tail of a take that grew", () => {
    const p = restoreProject(serializeProject(state({ clips: [{ start: 200, end: 1000, breakBefore: false }] })), { ...take, frames: 1500 });
    expect(p.clips).toEqual([{ start: 200, end: 1500, breakBefore: false }]);
  });

  it("drops segments that don't fit the track's audio, and undo steps' segments for tracks it doesn't have", () => {
    const s = state({
      segs: [[{ s0: 0, s1: 2000, at: 0, repeats: 1 }], [{ s0: 0, s1: 10, at: 0, repeats: 0 }]],
      undo: [{ clips: whole, segs: { "Input 1": [{ s0: 0, s1: 10, at: 0, repeats: 1 }], "Track 9": [{ s0: 0, s1: 10, at: 0, repeats: 1 }] } }],
    });
    const p = restoreProject(serializeProject(s), take);
    expect(p.segs).toEqual([null, null]);
    expect(p.undo).toEqual([{ clips: whole, segs: { "Input 1": [{ s0: 0, s1: 10, at: 0, repeats: 1 }] } }]);
  });

  it("still opens a version 1 project, which kept no segments", () => {
    const v1 = JSON.stringify({
      version: 1,
      rate: 48000,
      frames: 1000,
      tracks: [{ label: "Input 1", volumeDb: -3, pan: 0, mute: false, solo: false, effects: [] }],
      master: { gainDb: 1, limiter: false, ceiling: -1 },
      clips: [{ start: 0, end: 500, breakBefore: false }],
      undo: [whole],
      redo: [],
      playhead: 10,
    });
    const p = restoreProject(v1, take);
    expect(p.segs).toEqual([null, null]);
    expect(p.fx[0].volumeDb).toBe(-3);
    expect(p.clips).toEqual([{ start: 0, end: 500, breakBefore: false }]);
    expect(p.undo).toEqual([{ clips: whole, segs: {} }]);
  });

  it("ignores what isn't a project of this take", () => {
    expect(restoreProject("not json", take)).toBeNull();
    expect(restoreProject("null", take)).toBeNull();
    expect(restoreProject(JSON.stringify({ version: 99 }), take)).toBeNull();
    expect(restoreProject(serializeProject(state()), { ...take, rate: 44100 })).toBeNull();
  });

  it("clamps and drops what it doesn't know", () => {
    const text = JSON.stringify({
      version: 1,
      rate: 48000,
      frames: 1000,
      tracks: [{ label: "Input 1", volumeDb: 999, pan: "x", effects: [{ type: "nope", amount: 5 }, { type: "hall", amount: 500 }] }],
      master: { gainDb: 100 },
      clips: [{ start: 0, end: 1000 }],
      playhead: 5000,
      selection: [10, 5],
    });
    const p = restoreProject(text, take);
    expect(p.fx[0].volumeDb).toBe(12);
    expect(p.fx[0].pan).toBe(0);
    expect(p.fx[0].effects.map((e) => [e.type, e.amount])).toEqual([["hall", 100]]);
    expect(p.master).toEqual({ gainDb: 24, limiter: false, ceiling: -1 });
    expect(p.playhead).toBe(1000);
    expect(p.selection).toBeNull();
  });
});
