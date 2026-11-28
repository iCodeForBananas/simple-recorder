/**
 * Loudness the way streaming services measure it: ITU-R BS.1770-4 / EBU R128.
 *
 *   integrated  the whole song, in LUFS: what Spotify normalises to −14
 *   short-term  a 3-second window, every 100 ms: the curve to shape a song by
 *   true peak   the highest level between samples (4× oversampled), in dBTP:
 *               keep it under −1 so it doesn't clip once encoded
 *
 * Pure functions on Float32Array channels; covered by loudness.test.mjs.
 * The long loops yield now and then (`await tick()`) so the window stays
 * responsive while a song is measured.
 */

export const TARGETS = [
  { key: "spotify", label: "Spotify", lufs: -14, peak: -1 },
  { key: "youtube", label: "YouTube", lufs: -14, peak: -1 },
  { key: "apple", label: "Apple Music", lufs: -16, peak: -1 },
  { key: "amazon", label: "Amazon Music", lufs: -14, peak: -2 },
  { key: "soundcloud", label: "SoundCloud", lufs: -14, peak: -1 },
];

const tick = () => new Promise((r) => setTimeout(r, 0));
const YIELD_EVERY = 1 << 20;

/** The two K-weighting filters' coefficients for a sample rate (as in libebur128). */
export function kWeighting(rate) {
  let f0 = 1681.974450955533;
  const G = 3.999843853973347;
  let Q = 0.7071752369554196;
  let K = Math.tan((Math.PI * f0) / rate);
  const Vh = Math.pow(10, G / 20);
  const Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q + K * K;
  const shelf = {
    b: [(Vh + (Vb * K) / Q + K * K) / a0, (2 * (K * K - Vh)) / a0, (Vh - (Vb * K) / Q + K * K) / a0],
    a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0],
  };
  f0 = 38.13547087602444;
  Q = 0.5003270373238773;
  K = Math.tan((Math.PI * f0) / rate);
  a0 = 1 + K / Q + K * K;
  const highpass = { b: [1, -2, 1], a: [(2 * (K * K - 1)) / a0, (1 - K / Q + K * K) / a0] };
  return [shelf, highpass];
}

/** Squared K-weighted samples, summed over each 100 ms step, per channel. */
async function weightedStepEnergy(channels, rate) {
  const step = Math.round(rate / 10);
  const steps = Math.floor((channels[0]?.length ?? 0) / step);
  const filters = kWeighting(rate);
  const out = new Float64Array(steps);
  for (const x of channels) {
    // Each channel weighted 1.0 (left, right, or a mono channel).
    const st = filters.map(() => [0, 0, 0, 0]);
    let acc = 0;
    let s = 0;
    for (let i = 0; i < steps * step; i++) {
      let v = x[i];
      for (let f = 0; f < filters.length; f++) {
        const { b, a } = filters[f];
        const z = st[f];
        const y = b[0] * v + b[1] * z[0] + b[2] * z[1] - a[0] * z[2] - a[1] * z[3];
        z[1] = z[0];
        z[0] = v;
        z[3] = z[2];
        z[2] = y;
        v = y;
      }
      acc += v * v;
      if ((i + 1) % step === 0) {
        out[s++] += acc;
        acc = 0;
      }
      if ((i & (YIELD_EVERY - 1)) === 0 && i) await tick();
    }
  }
  return { energy: out, step };
}

const toLufs = (meanSquare) => (meanSquare > 0 ? -0.691 + 10 * Math.log10(meanSquare) : -Infinity);

/** Mean-square loudness of each window of `n` steps, every step. */
function windows(energy, step, n) {
  const out = [];
  let sum = 0;
  for (let i = 0; i < energy.length; i++) {
    sum += energy[i];
    if (i >= n) sum -= energy[i - n];
    if (i >= n - 1) out.push(Math.max(0, sum) / (n * step));
  }
  return out;
}

/** Integrated loudness from 400 ms blocks: absolute gate at −70 LUFS, then relative gate 10 LU below. */
export function gatedLoudness(blockMeanSquares) {
  const abs = blockMeanSquares.filter((m) => toLufs(m) > -70);
  if (!abs.length) return -Infinity;
  const ungated = abs.reduce((a, b) => a + b, 0) / abs.length;
  const threshold = toLufs(ungated) - 10;
  const rel = abs.filter((m) => toLufs(m) > threshold);
  if (!rel.length) return -Infinity;
  return toLufs(rel.reduce((a, b) => a + b, 0) / rel.length);
}

/**
 * True peak: the signal upsampled 4× with a windowed-sinc interpolator, and
 * the largest absolute value of that (and of the samples themselves).
 */
const PHASES = 4;
const TAPS = 12; // per phase

/** Windowed-sinc taps for the points a quarter, half and three-quarters of the way to the next sample. */
function interpolators() {
  const half = TAPS / 2;
  const coeffs = [];
  for (let p = 1; p < PHASES; p++) {
    const frac = p / PHASES;
    const c = new Float64Array(TAPS);
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const t = k - half + 1 - frac; // distance from the interpolated point to tap k
      const sinc = t === 0 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
      const w = 0.5 + 0.5 * Math.cos((Math.PI * t) / (half + 0.5)); // Hann
      c[k] = sinc * w;
      sum += c[k];
    }
    for (let k = 0; k < TAPS; k++) c[k] /= sum;
    coeffs.push(c);
  }
  return coeffs;
}

/** The largest absolute value at sample i and between it and the next (4× oversampled), across channels. */
function peakEnvelope(channels) {
  const n = channels[0]?.length ?? 0;
  const half = TAPS / 2;
  const coeffs = interpolators();
  const env = new Float32Array(n);
  for (const x of channels) {
    for (let i = 0; i < n; i++) {
      let p = x[i] < 0 ? -x[i] : x[i];
      if (i + half < n && i - half + 1 >= 0) {
        for (const c of coeffs) {
          let y = 0;
          for (let k = 0; k < TAPS; k++) y += c[k] * x[i - half + 1 + k];
          if (y < 0) y = -y;
          if (y > p) p = y;
        }
      }
      if (p > env[i]) env[i] = p;
    }
  }
  return env;
}

export async function truePeak(channels) {
  const half = TAPS / 2;
  const coeffs = interpolators();
  let peak = 0;
  for (const x of channels) {
    const n = x.length;
    for (let i = 0; i < n; i++) {
      const v = x[i] < 0 ? -x[i] : x[i];
      if (v > peak) peak = v;
      // Between x[i] and x[i+1].
      if (i + half < n && i - half + 1 >= 0) {
        for (const c of coeffs) {
          let y = 0;
          for (let k = 0; k < TAPS; k++) y += c[k] * x[i - half + 1 + k];
          if (y < 0) y = -y;
          if (y > peak) peak = y;
        }
      }
      if ((i & (YIELD_EVERY - 1)) === 0 && i) await tick();
    }
  }
  return peak > 0 ? 20 * Math.log10(peak) : -Infinity;
}

/**
 * Measure a mix. Returns integrated LUFS, true peak (dBTP), sample peak
 * (dBFS), and the short-term curve: `shortTerm[i]` is the 3 s window ending
 * at (i + 30) × 100 ms, as LUFS (−Infinity for silence).
 */
export async function measure(channels, rate) {
  const { energy, step } = await weightedStepEnergy(channels, rate);
  const blocks = windows(energy, step, 4);
  const integrated = gatedLoudness(blocks);
  const shortTerm = windows(energy, step, 30).map(toLufs);
  const tp = await truePeak(channels);
  let sp = 0;
  for (const x of channels) for (let i = 0; i < x.length; i++) sp = Math.max(sp, Math.abs(x[i]));
  return {
    integrated,
    truePeak: tp,
    samplePeak: sp > 0 ? 20 * Math.log10(sp) : -Infinity,
    shortTerm,
    stepSeconds: step / rate,
    shortTermWindowSteps: 30,
    maxShortTerm: shortTerm.reduce((m, v) => Math.max(m, v), -Infinity),
  };
}

/**
 * What a service will do to a song: turn it down if it's louder than the
 * target; turn it up (Spotify, at its normal setting) only as far as the
 * true peak allows, so a quiet song with high peaks stays quiet.
 */
export function serviceAdjustment(integrated, truePeakDb, target) {
  if (!Number.isFinite(integrated)) return { change: 0, limitedByPeak: false };
  const wanted = target.lufs - integrated;
  if (wanted <= 0) return { change: wanted, limitedByPeak: false };
  const room = Math.max(0, target.peak - truePeakDb);
  return wanted > room ? { change: room, limitedByPeak: true } : { change: wanted, limitedByPeak: false };
}

/**
 * A look-ahead brickwall limiter, for export: the gain starts coming down
 * `lookahead` seconds before a peak, so no sample goes over the ceiling, and
 * recovers over `release` seconds. Both channels get the same gain, so the
 * stereo image holds. Peaks are found 4× oversampled, like the true-peak
 * meter, so peaks between samples are held too; `margin` dB is a little
 * extra room for the interpolation's own error.
 *
 * Returns new channels; the input is left alone.
 */
export function limit(channels, rate, ceilingDb, { lookahead = 0.005, release = 0.06, margin = 0.1 } = {}) {
  const n = channels[0]?.length ?? 0;
  const L = Math.max(1, Math.round(lookahead * rate));
  const ceil = Math.pow(10, (ceilingDb - margin) / 20);
  // The gain each sample needs on its own, from its true-peak envelope.
  const env = peakEnvelope(channels);
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) need[i] = env[i] > ceil ? ceil / env[i] : 1;
  // m[j] = min of need over [j - L, j + L] (sliding window minimum).
  const m = new Float32Array(n);
  const dq = new Int32Array(n + 2 * L + 1);
  let head = 0;
  let tail = 0;
  let next = 0;
  for (let j = 0; j < n; j++) {
    while (next < n && next <= j + L) {
      while (tail > head && need[dq[tail - 1]] >= need[next]) tail--;
      dq[tail++] = next++;
    }
    while (dq[head] < j - L) head++;
    m[j] = need[dq[head]];
  }
  // s[i] = mean of m over [i - L, i + L]: a smooth ramp that is still ≤ need[i] everywhere.
  const prefix = new Float64Array(n + 1);
  for (let j = 0; j < n; j++) prefix[j + 1] = prefix[j] + m[j];
  const rel = Math.exp(-1 / (release * rate));
  const out = channels.map(() => new Float32Array(n));
  let g = 1;
  for (let i = 0; i < n; i++) {
    const a = Math.max(0, i - L);
    const b = Math.min(n, i + L + 1);
    // Beyond the ends, m is 1 (nothing to limit there).
    const s = (prefix[b] - prefix[a] + (2 * L + 1 - (b - a))) / (2 * L + 1);
    // Recover slowly, never above what's needed.
    g = Math.min(s, g + (1 - g) * (1 - rel));
    for (let c = 0; c < channels.length; c++) out[c][i] = channels[c][i] * g;
  }
  return out;
}
