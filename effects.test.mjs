import { describe, expect, it } from "vitest";
import {
  EFFECTS,
  EQ_RANGE,
  PRESETS,
  eqCurve,
  octaveShifter,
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
        // The Equalizer's "amount" is its band gains, in dB.
        if (type === "eq") for (const v of Object.values(amount)) expect(Math.abs(v)).toBeLessThanOrEqual(EQ_RANGE);
        else {
          expect(amount).toBeGreaterThanOrEqual(0);
          expect(amount).toBeLessThanOrEqual(100);
        }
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

describe("Equalizer", () => {
  it("starts flat, so it does nothing until a band moves", () => {
    const fx = withEffect(defaultFx(), "eq");
    expect(fx.effects[0].gains).toEqual({ bass: 0, mid: 0, high: 0, treble: 0 });
    expect(activeEffects(fx)).toEqual([]);
    fx.effects[0].gains.bass = 3;
    expect(activeEffects(fx).map((e) => e.type)).toEqual(["eq"]);
  });

  it("its curve is flat at 0, and each band moves its own part of the range", () => {
    const freqs = [20, 100, 800, 3500, 10000, 20000];
    expect(Array.from(eqCurve({ bass: 0, mid: 0, high: 0, treble: 0 }, freqs))).toEqual([0, 0, 0, 0, 0, 0]);
    const bass = eqCurve({ bass: 6 }, freqs);
    expect(bass[0]).toBeCloseTo(6, 0); // the lows get the full lift
    expect(bass[1]).toBeCloseTo(3, 0); // half way at the shelf's frequency
    expect(Math.abs(bass[4])).toBeLessThan(0.1); // the highs are left alone
    const mid = eqCurve({ mid: 6 }, freqs);
    expect(mid[2]).toBeCloseTo(6, 1); // the full boost at the peak's centre
    expect(Math.abs(mid[0])).toBeLessThan(0.3);
    const treble = eqCurve({ treble: -6 }, freqs);
    expect(treble[5]).toBeLessThan(-5);
    expect(Math.abs(treble[0])).toBeLessThan(0.1);
  });

  it("a preset sets its bands", () => {
    const [e] = withPreset(defaultFx(), "bass").effects.filter((x) => x.type === "eq");
    expect(e.gains).toEqual({ bass: 3, mid: -3, high: 2, treble: 0 });
    expect(e.amount).toBe(100);
  });
});

describe("Octave down", () => {
  const rate = 48000;
  const run = (freq, a, seconds = 1) => {
    const step = octaveShifter(rate);
    return Array.from({ length: rate * seconds }, (_, i) => step(Math.sin((2 * Math.PI * freq * i) / rate), a));
  };
  // The strongest frequency, by correlating against sines (after the first 0.2 s, once it's running).
  const strength = (out, f) => {
    let re = 0, im = 0;
    for (let i = rate * 0.2; i < out.length; i++) {
      re += out[i] * Math.cos((2 * Math.PI * f * i) / rate);
      im += out[i] * Math.sin((2 * Math.PI * f * i) / rate);
    }
    return Math.hypot(re, im) / (out.length - rate * 0.2);
  };

  it("at 0 passes the sound through untouched", () => {
    const step = octaveShifter(rate);
    for (const x of [0.5, -0.25, 0.125]) expect(step(x, 0)).toBe(x);
  });

  it("at 100 plays a note an octave lower, and not the note itself", () => {
    const out = run(220, 1);
    expect(strength(out, 110)).toBeGreaterThan(0.3);
    expect(strength(out, 220)).toBeLessThan(0.05);
  });

  it("at 50 has both", () => {
    const out = run(220, 0.5);
    expect(strength(out, 110)).toBeGreaterThan(0.15);
    expect(strength(out, 220)).toBeGreaterThan(0.25);
  });

  it("the guitar-to-bass preset starts with it at full", () => {
    expect(withPreset(defaultFx(), "guitarbass").effects[0]).toMatchObject({ type: "octave", amount: 100 });
  });
});
