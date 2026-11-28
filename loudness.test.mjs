import { describe, expect, it } from "vitest";
import { gatedLoudness, limit, measure, serviceAdjustment, TARGETS, truePeak } from "./renderer/loudness.js";

const RATE = 48000;
const sine = (seconds, amp, freq = 997, phase = 0, rate = RATE) =>
  Float32Array.from({ length: Math.round(seconds * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / rate + phase));
const silence = (seconds) => new Float32Array(Math.round(seconds * RATE));
const db = (dbfs) => Math.pow(10, dbfs / 20);
const spotify = TARGETS.find((t) => t.key === "spotify");

// Measuring seconds of audio (true peak included) is real work; under a loaded parallel run it can pass 5 s.
describe("measure (EBU R128 reference signals)", { timeout: 30000 }, () => {
  it("a 0 dBFS 997 Hz sine in both channels is 0 LUFS", async () => {
    const s = sine(5, 1);
    const m = await measure([s, s], RATE);
    expect(m.integrated).toBeCloseTo(0, 1);
  });

  it("the same sine in one channel only is −3.01 LUFS", async () => {
    const m = await measure([sine(5, 1), silence(5)], RATE);
    expect(m.integrated).toBeCloseTo(-3.01, 1);
  });

  it("a −20 dBFS stereo sine is −20 LUFS, at 44.1 kHz too", async () => {
    const s = sine(5, db(-20), 997, 0, 44100);
    const m = await measure([s, s], 44100);
    expect(m.integrated).toBeCloseTo(-20, 1);
  });

  it("silence doesn't drag the integrated loudness down (gating)", async () => {
    const tone = sine(3, db(-20));
    const withGap = Float32Array.from([...tone, ...silence(6)]);
    const m = await measure([withGap, withGap], RATE);
    expect(m.integrated).toBeCloseTo(-20, 0);
  });

  it("the short-term curve follows a song getting louder", async () => {
    const quiet = sine(4, db(-30));
    const loud = sine(4, db(-10));
    const x = Float32Array.from([...quiet, ...loud]);
    const m = await measure([x, x], RATE);
    expect(m.shortTerm[0]).toBeCloseTo(-30, 0);
    expect(m.shortTerm[m.shortTerm.length - 1]).toBeCloseTo(-10, 0);
    expect(m.stepSeconds).toBeCloseTo(0.1, 6);
  });
});

describe("truePeak", () => {
  it("matches the sample peak where the samples land on the peaks", async () => {
    expect(await truePeak([sine(1, 0.5)])).toBeCloseTo(-6.02, 1);
  });

  it("finds the peak between samples that sample peak misses", async () => {
    // A quarter-rate sine sampled 45° off its peaks: every sample is 0.707, the wave reaches 1.0.
    const x = sine(0.5, 1, RATE / 4, Math.PI / 4);
    const samplePeak = 20 * Math.log10(Math.max(...x.map(Math.abs)));
    expect(samplePeak).toBeCloseTo(-3.01, 1);
    expect(await truePeak([x])).toBeGreaterThan(-0.5);
  });
});

describe("gatedLoudness", () => {
  it("returns −Infinity for silence", () => {
    expect(gatedLoudness([0, 0, 0])).toBe(-Infinity);
  });
});

describe("serviceAdjustment", () => {
  it("turns a loud song down to the target", () => {
    expect(serviceAdjustment(-8, -0.1, spotify)).toEqual({ change: -6, limitedByPeak: false });
  });

  it("turns a quiet song up as far as the peaks allow", () => {
    expect(serviceAdjustment(-20, -10, spotify)).toEqual({ change: 6, limitedByPeak: false });
    expect(serviceAdjustment(-20, -4, spotify)).toEqual({ change: 3, limitedByPeak: true });
  });
});

describe("limit", { timeout: 30000 }, () => {
  it("holds a hot signal under the ceiling, true peak included", async () => {
    // A loud tone with sharp bursts well over full scale.
    const x = sine(2, db(-6), 997);
    for (let k = 0; k < 8; k++) for (let i = 0; i < 400; i++) x[k * 11000 + 2000 + i] *= 4;
    const [l, r] = limit([x, x], RATE, -1);
    expect(await truePeak([l, r])).toBeLessThanOrEqual(-1);
  });

  it("leaves a signal already under the ceiling alone", () => {
    const x = sine(1, db(-12));
    const [y] = limit([x], RATE, -1);
    let diff = 0;
    for (let i = 0; i < x.length; i++) diff = Math.max(diff, Math.abs(x[i] - y[i]));
    expect(diff).toBe(0);
  });

  it("limits both channels together", () => {
    const loud = sine(0.5, 1);
    const quiet = sine(0.5, db(-20));
    const [l, r] = limit([loud, quiet], RATE, -1);
    // The quiet side is turned down by as much as the loud one, keeping the balance.
    const i = 10000;
    expect(r[i] / quiet[i]).toBeCloseTo(l[i] / loud[i], 5);
  });
});
