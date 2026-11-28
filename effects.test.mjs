import { describe, expect, it } from "vitest";
import { activeStages, audible, dbToGain, defaultFx, defaultFxFor, panLabel } from "./renderer/effects.js";

describe("defaultFxFor", () => {
  it("keeps a stereo take's inputs left and right", () => {
    expect(defaultFxFor(2, false).map((f) => f.pan)).toEqual([-1, 1]);
  });

  it("starts separately recorded inputs in the middle", () => {
    expect(defaultFxFor(2, true).map((f) => f.pan)).toEqual([0, 0]);
    expect(defaultFxFor(1, false).map((f) => f.pan)).toEqual([0]);
  });
});

describe("activeStages", () => {
  it("an untouched track does nothing", () => {
    expect(activeStages(defaultFx())).toEqual({ volume: false, eq: false, comp: false, reverb: false });
  });

  it("each control turns on its stage", () => {
    const fx = { ...defaultFx(), volumeDb: -3, eq: { low: 0, mid: 2, high: 0 }, comp: "light", reverb: 20 };
    expect(activeStages(fx)).toEqual({ volume: true, eq: true, comp: true, reverb: true });
  });
});

describe("audible", () => {
  it("mute silences a track", () => {
    expect(audible([{ ...defaultFx(), mute: true }, defaultFx()])).toEqual([false, true]);
  });

  it("solo silences the others, muted or not", () => {
    expect(audible([{ ...defaultFx(), solo: true, mute: true }, defaultFx(), { ...defaultFx(), solo: true }])).toEqual([true, false, true]);
  });
});

describe("helpers", () => {
  it("converts decibels", () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6)).toBeCloseTo(0.501, 3);
  });

  it("labels pan", () => {
    expect(panLabel(0)).toBe("C");
    expect(panLabel(-0.4)).toBe("L 40");
    expect(panLabel(1)).toBe("R 100");
  });
});
