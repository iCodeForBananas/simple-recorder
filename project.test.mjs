import { describe, expect, it } from "vitest";
import { HISTORY, heldIds, restoreProject, serializeProject } from "./renderer/project.js";
import { defaultFx, defaultMaster, withEffect, withPreset } from "./renderer/effects.js";

const whole = [{ start: 0, end: 1000, breakBefore: false }];
const seg = (s0 = 0, s1 = 1000, at = 0, repeats = 1) => ({ s0, s1, at, repeats });
const track = (label, over = {}) => ({ label, segs: [seg()], fx: defaultFx(), ...over });
const state = (over = {}) => ({
  rate: 48000,
  frames: 1000,
  nextTrack: 3,
  tracks: [track("Input 1"), track("Input 2")],
  master: defaultMaster(),
  clips: whole,
  undo: [],
  redo: [],
  playhead: 0,
  selection: null,
  spp: 10,
  scroll: 0,
  exportAs: { name: "Song edit", separate: true, bits: "32" },
  recording: null,
  ...over,
});
const lanes = (...labels) => labels.map((label) => ({ label, length: 1000 }));
const take = { tracks: lanes("Input 1", "Input 2"), frames: 1000, rate: 48000 };
const noIds = (fx) => ({ ...fx, effects: fx.effects.map(({ id, ...e }) => e) });
const step = (over = {}) => ({ clips: whole, master: defaultMaster(), tracks: [track("Input 1"), track("Input 2")], ...over });

describe("project", () => {
  it("brings back the edit, the mix and the view", () => {
    const fx = [{ ...withEffect(withPreset(defaultFx(), "bass"), "hall"), volumeDb: -3, pan: 0.25, solo: true }, { ...defaultFx(), mute: true }];
    fx[0].effects[0].amount = 72;
    const segs = [[seg(0, 400), seg(600, 1000, 700, 2)], [seg()]];
    const s = state({
      tracks: [track("Input 1", { fx: fx[0], segs: segs[0] }), track("Input 2", { fx: fx[1], segs: segs[1] })],
      master: { gainDb: 2.5, limiter: true, ceiling: -1 },
      clips: [{ start: 0, end: 300, breakBefore: false }, { start: 500, end: 1000, breakBefore: true }],
      playhead: 120,
      selection: [100, 200],
      spp: 4,
      scroll: 33,
      nextTrack: 7,
      exportAs: { name: "Mine", separate: false, bits: "mp3" },
    });
    const p = restoreProject(serializeProject(s), take);
    expect(p.fx.map(noIds)).toEqual(fx.map(noIds));
    expect(p.segs).toEqual(segs);
    expect(p.master).toEqual(s.master);
    expect(p.clips).toEqual(s.clips);
    expect(p.playhead).toBe(120);
    expect(p.selection).toEqual([100, 200]);
    expect(p.view).toEqual({ spp: 4, scroll: 33 });
    expect(p.exportAs).toEqual(s.exportAs);
    expect(p.nextTrack).toBe(7);
    expect(p.recording).toBeNull();
  });

  it("keeps every step of the history: cuts, segments, mixer and master", () => {
    const loud = { ...defaultFx(), volumeDb: 6, effects: withEffect(defaultFx(), "plate").effects };
    const undo = [
      step({ clips: [{ start: 0, end: 500, breakBefore: false }] }),
      step({ master: { gainDb: -3, limiter: true, ceiling: -1 }, tracks: [track("Input 1", { fx: loud, segs: [seg(0, 500)] }), track("Input 2")] }),
    ];
    const p = restoreProject(serializeProject(state({ undo, redo: [step()] })), take);
    expect(p.undo).toHaveLength(2);
    expect(p.undo[0].clips).toEqual([{ start: 0, end: 500, breakBefore: false }]);
    expect(p.undo[1].master).toEqual({ gainDb: -3, limiter: true, ceiling: -1 });
    expect(p.undo[1].tracks.map((t) => t.label)).toEqual(["Input 1", "Input 2"]);
    expect(noIds(p.undo[1].tracks[0].fx)).toEqual(noIds(loud));
    expect(p.undo[1].tracks[0].segs).toEqual([seg(0, 500)]);
    expect(p.undo[1].tracks[0].held).toBeNull();
    expect(p.redo).toHaveLength(1);
  });

  it(`keeps the last ${HISTORY} changes`, () => {
    const undo = Array.from({ length: HISTORY + 20 }, (_, k) => step({ master: { gainDb: k / 10, limiter: false, ceiling: -1 } }));
    const p = restoreProject(serializeProject(state({ undo })), take);
    expect(p.undo).toHaveLength(HISTORY);
    expect(p.undo[HISTORY - 1].master.gainDb).toBe((HISTORY + 19) / 10);
    expect(p.undo[0].master.gainDb).toBe(2);
  });

  it("names the tracks a step keeps in the history folder", () => {
    const gone = track("Track 3", { held: "abc123-xyz", segs: [seg(0, 50_000, 10)] });
    const text = serializeProject(state({ undo: [step({ tracks: [track("Input 1"), track("Input 2"), gone] })] }));
    expect(heldIds(text)).toEqual(["abc123-xyz"]);
    const p = restoreProject(text, take);
    // A held track's audio isn't known yet, so its segments are checked later.
    expect(p.undo[0].tracks[2]).toMatchObject({ label: "Track 3", held: "abc123-xyz", segs: [seg(0, 50_000, 10)] });
    expect(heldIds("not json")).toEqual([]);
  });

  it("stops the history at a step that can't be put back", () => {
    const missing = step({ tracks: [track("Input 1"), track("Input 2"), track("Track 9")] });
    const p = restoreProject(serializeProject(state({ undo: [step(), missing, step(), step()] })), take);
    // Undo works back from the latest: two steps, then the one that needs a track that's gone.
    expect(p.undo).toHaveLength(2);
    // An id that isn't a plain file name is no id: a track that's gone with it can't come back.
    const bad = JSON.parse(serializeProject(state({ undo: [step(), step({ tracks: [track("Input 1"), track("Input 2"), track("Track 9", { held: "abcd" })] })] })));
    bad.undo[1].tracks[2].held = "../../etc";
    expect(restoreProject(JSON.stringify(bad), take).undo).toEqual([]);
  });

  it("remembers where a track was recording to", () => {
    const p = restoreProject(serializeProject(state({ recording: { label: "Track 3", at: 480 } })), take);
    expect(p.recording).toEqual({ label: "Track 3", at: 480 });
  });

  it("matches tracks by label", () => {
    const s = state({ tracks: [track("Input 1"), track("Input 2", { fx: { ...defaultFx(), pan: -1 } }), track("Track 3", { fx: { ...defaultFx(), volumeDb: 6 } })] });
    const p = restoreProject(serializeProject(s), { ...take, tracks: lanes("Input 2", "Track 4") });
    expect(p.fx[0].pan).toBe(-1);
    expect(p.fx[1]).toBeNull();
    expect(p.segs[1]).toBeNull();
  });

  it("drops an edit that no longer fits the take, keeping the mix", () => {
    const s = state({ tracks: [track("Input 1", { fx: { ...defaultFx(), mute: true } }), track("Input 2")], playhead: 900, undo: [step()] });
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

  it("drops segments that don't fit the track's audio", () => {
    const s = state({ tracks: [track("Input 1", { segs: [seg(0, 2000)] }), track("Input 2", { segs: [seg(0, 10, 0, 0)] })] });
    expect(restoreProject(serializeProject(s), take).segs).toEqual([null, null]);
  });

  it("still opens version 1 and 2 projects, whose steps kept only cuts and segments", () => {
    const v2 = JSON.stringify({
      version: 2,
      rate: 48000,
      frames: 1000,
      tracks: [{ label: "Input 1", segs: [seg(0, 400)], volumeDb: -3, pan: 0, mute: false, solo: false, effects: [] }],
      master: { gainDb: 1, limiter: false, ceiling: -1 },
      clips: [{ start: 0, end: 500, breakBefore: false }],
      undo: [{ clips: whole, segs: { "Input 1": [seg()], "Track 9": [seg()] } }],
      redo: [],
    });
    const p2 = restoreProject(v2, take);
    expect(p2.segs[0]).toEqual([seg(0, 400)]);
    expect(p2.fx[0].volumeDb).toBe(-3);
    expect(p2.undo).toEqual([{ clips: whole, master: null, tracks: null, segs: [{ label: "Input 1", segs: [seg()] }] }]);

    const v1 = JSON.stringify({ version: 1, rate: 48000, frames: 1000, tracks: [], clips: [{ start: 0, end: 500, breakBefore: false }], undo: [whole] });
    const p1 = restoreProject(v1, take);
    expect(p1.segs).toEqual([null, null]);
    expect(p1.undo).toEqual([{ clips: whole, master: null, tracks: null, segs: [] }]);
  });

  it("ignores what isn't a project of this take", () => {
    expect(restoreProject("not json", take)).toBeNull();
    expect(restoreProject("null", take)).toBeNull();
    expect(restoreProject(JSON.stringify({ version: 99 }), take)).toBeNull();
    expect(restoreProject(serializeProject(state()), { ...take, rate: 44100 })).toBeNull();
  });

  it("clamps and drops what it doesn't know", () => {
    const text = JSON.stringify({
      version: 3,
      rate: 48000,
      frames: 1000,
      tracks: [{ label: "Input 1", volumeDb: 999, pan: "x", effects: [{ type: "nope", amount: 5 }, { type: "hall", amount: 500 }] }],
      master: { gainDb: 100 },
      clips: whole,
      playhead: 5000,
      selection: [10, 5],
      recording: { label: "Track 3", at: -4 },
    });
    const p = restoreProject(text, take);
    expect(p.fx[0].volumeDb).toBe(12);
    expect(p.fx[0].pan).toBe(0);
    expect(p.fx[0].effects.map((e) => [e.type, e.amount])).toEqual([["hall", 100]]);
    expect(p.master).toEqual({ gainDb: 24, limiter: false, ceiling: -1 });
    expect(p.playhead).toBe(1000);
    expect(p.selection).toBeNull();
    expect(p.recording).toBeNull();
  });
});
