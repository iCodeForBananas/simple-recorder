import { describe, expect, it } from "vitest";
import {
  buildMix,
  EFFECTS,
  EQ_RANGE,
  PRESETS,
  eqCurve,
  intervalLabel,
  pitchShifter,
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

describe("singer-songwriter presets", () => {
  it("has the Hayd and Ed Sheeran chains for guitar and vocal", () => {
    for (const key of ["haydguitar", "haydvocal", "edstrum", "edloop", "edvocal", "fingerstyle", "ballad"]) {
      expect(PRESETS.find((p) => p.key === key), key).toBeTruthy();
    }
  });

  it("preset keys are unique", () => {
    const keys = PRESETS.map((p) => p.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("the new echo and reverb ring on after the audio", () => {
    expect(tailSeconds([withPreset(defaultFx(), "ballad")])).toBeGreaterThanOrEqual(3);
    expect(tailSeconds([withPreset(defaultFx(), "haydguitar")])).toBeGreaterThanOrEqual(2);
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

describe("Pitch shifting", () => {
  const rate = 48000;
  const run = (freqs, ratio, a = 1, seconds = 1) => {
    const step = pitchShifter(rate);
    const x = (i) => freqs.reduce((s, f) => s + Math.sin((2 * Math.PI * f * i) / rate), 0) / freqs.length;
    return Array.from({ length: rate * seconds }, (_, i) => step(x(i), a, ratio));
  };
  // The amplitude of frequency `f` (after the first 0.2 s, once it's running), Hann-windowed so a nearby note doesn't spill in.
  // A full-scale note reads 0.5.
  const strength = (out, f) => {
    const skip = rate * 0.2;
    const n = out.length - skip;
    let re = 0;
    let im = 0;
    for (let j = 0; j < n; j++) {
      const i = j + skip;
      const v = out[i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * j) / n));
      re += v * Math.cos((2 * Math.PI * f * i) / rate);
      im += v * Math.sin((2 * Math.PI * f * i) / rate);
    }
    return (2 * Math.hypot(re, im)) / n;
  };

  it("at 0, or unshifted, passes the sound through untouched", () => {
    const step = pitchShifter(rate);
    for (const x of [0.5, -0.25, 0.125]) expect(step(x, 0, 0.5)).toBe(x);
    for (const x of [0.5, -0.25, 0.125]) expect(step(x, 1, 1)).toBe(x);
  });

  it("moves a note by any interval, up or down, and leaves none of the original", () => {
    for (const semitones of [-24, -12, -7, -5, -1, 1, 3, 7, 12, 19, 24]) {
      for (const f of [110, 220, 330]) {
        const ratio = Math.pow(2, semitones / 12);
        const out = run([f], ratio);
        expect(strength(out, f * ratio), `${f} Hz by ${semitones}`).toBeGreaterThan(0.45);
        expect(strength(out, f), `${f} Hz by ${semitones}`).toBeLessThan(0.005);
      }
    }
  });

  it("at 50 has both", () => {
    const out = run([220], 0.5, 0.5);
    expect(strength(out, 110)).toBeGreaterThan(0.3);
    expect(strength(out, 220)).toBeGreaterThan(0.3);
  });

  it("the guitar-to-bass preset starts with an octave down at full", () => {
    expect(withPreset(defaultFx(), "guitarbass").effects[0]).toMatchObject({ type: "octave", amount: 100 });
  });

  it("Pitch shift starts at 0, so it does nothing until moved, and stays within two octaves", () => {
    const fx = withEffect(defaultFx(), "pitch");
    expect(fx.effects[0]).toMatchObject({ type: "pitch", semitones: 0 });
    expect(activeEffects(fx)).toEqual([]);
    fx.effects[0].semitones = -5;
    expect(activeEffects(fx).map((e) => e.type)).toEqual(["pitch"]);
  });

  it("names the interval", () => {
    expect(intervalLabel(0)).toBe("0");
    expect(intervalLabel(7)).toBe("+7 · 5th");
    expect(intervalLabel(-3)).toBe("−3 · minor 3rd");
    expect(intervalLabel(12)).toBe("+12 · octave");
    expect(intervalLabel(-19)).toBe("−19 · octave + 5th");
    expect(intervalLabel(24)).toBe("+24 · 2 octaves");
  });
});

describe("buildMix", () => {
  // Playback and export both hand effects a tracking view of the context, and
  // the real AudioWorkletNode refuses anything but the context itself.
  const fakeNode = () =>
    new Proxy({}, { get: (_, prop) => (prop === "connect" ? (to) => to : prop === "parameters" ? { get: () => param() } : prop === "disconnect" || prop === "stop" || prop === "start" ? () => {} : param()), set: () => true });
  const param = () => ({ value: 0, setTargetAtTime() {}, setValueAtTime() {} });

  it.each(Object.keys(EFFECTS))("builds %s on the real context, and takes it down", (type) => {
    const created = [];
    const real = new Proxy(
      { currentTime: 0, sampleRate: 8000 },
      { get: (t, prop) => (prop in t ? t[prop] : prop === "createBuffer" ? (c, n) => ({ getChannelData: () => new Float32Array(n), copyToChannel() {} }) : typeof prop === "string" && prop.startsWith("create") ? fakeNode : undefined) },
    );
    const before = globalThis.AudioWorkletNode;
    globalThis.AudioWorkletNode = class {
      constructor(ctx) {
        if (ctx !== real) throw new TypeError("parameter 1 is not of type 'BaseAudioContext'");
        this.parameters = { get: param };
        this.gone = false;
        created.push(this);
      }
      connect(to) {
        return to;
      }
      disconnect() {
        this.gone = true;
      }
    };
    try {
      const mix = buildMix(real, [{}], [withEffect(defaultFx(), type)], fakeNode(), { full: true });
      mix.dispose();
      expect(created.every((n) => n.gone)).toBe(true);
      if (["octave", "pitch", "gate", "deesser", "bitcrusher"].includes(type)) expect(created).toHaveLength(1);
    } finally {
      globalThis.AudioWorkletNode = before;
    }
  });
});
