import { describe, expect, it } from "vitest";
import {
  EFFECTS,
  PRESETS,
  activeEffects,
  audible,
  dbToGain,
  defaultFx,
  defaultFxFor,
  panLabel,
  tailSeconds,
  withEffect,
  withPreset,
  withoutEffect,
} from "./renderer/effects.js";

describe("defaultFxFor", () => {
  it("starts every track in the middle with no effects", () => {
    const [a, b] = defaultFxFor(2);
    expect([a.pan, b.pan]).toEqual([0, 0]);
    expect(a.effects).toEqual([]);
    expect(defaultFxFor(1).map((f) => f.pan)).toEqual([0]);
  });
});

describe("effect chain", () => {
  it("adds effects at the end, at half, each with its own id", () => {
    const fx = withEffect(withEffect(defaultFx(), "compressor"), "plate");
    expect(fx.effects.map((e) => [e.type, e.amount])).toEqual([
      ["compressor", 50],
      ["plate", 50],
    ]);
    expect(new Set(fx.effects.map((e) => e.id)).size).toBe(2);
  });

  it("removes one effect by id", () => {
    const fx = withEffect(withEffect(defaultFx(), "air"), "room");
    expect(withoutEffect(fx, fx.effects[0].id).effects.map((e) => e.type)).toEqual(["room"]);
  });

  it("refuses an effect that doesn't exist", () => {
    expect(() => withEffect(defaultFx(), "flanger3000")).toThrow();
  });

  it("a preset replaces the chain", () => {
    const fx = withPreset(withEffect(defaultFx(), "telephone"), "vocal");
    expect(fx.effects.map((e) => e.type)).toEqual(PRESETS.find((p) => p.key === "vocal").effects.map(([t]) => t));
  });

  it("every preset uses real effects with amounts from 0 to 100", () => {
    for (const p of PRESETS) {
      for (const [type, amount] of p.effects) {
        expect(EFFECTS[type], `${p.key} uses ${type}`).toBeTruthy();
        expect(amount).toBeGreaterThanOrEqual(0);
        expect(amount).toBeLessThanOrEqual(100);
      }
    }
  });
});

describe("activeEffects and tailSeconds", () => {
  it("leaves out effects at 0", () => {
    const fx = withEffect(withEffect(defaultFx(), "air"), "hall");
    fx.effects[0].amount = 0;
    expect(activeEffects(fx).map((e) => e.type)).toEqual(["hall"]);
  });

  it("rings on as long as the longest reverb or echo that's on", () => {
    const a = withEffect(defaultFx(), "room");
    const b = withEffect(defaultFx(), "hall");
    expect(tailSeconds([a, b])).toBe(EFFECTS.hall.tail);
    b.effects[0].amount = 0;
    expect(tailSeconds([a, b])).toBe(EFFECTS.room.tail);
    expect(tailSeconds([withEffect(defaultFx(), "presence")])).toBe(0);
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
