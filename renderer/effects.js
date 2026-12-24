/**
 * Per-track effects for the editor. A track has a volume, a pan, mute and
 * solo, and a chain of effects you add one at a time, each with an amount
 * from 0 (off) to 100 (full):
 *
 *   { volumeDb, pan, mute, solo, effects: [{ id, type, amount }] }
 *
 * The same graph builder drives live playback (an AudioContext, with
 * amounts changed as you move a slider) and export (an OfflineAudioContext),
 * so a file sounds like what you heard.
 *
 * The settings at the top are pure and covered by effects.test.mjs; the
 * graph needs a browser.
 */

/** Every effect there is, in the order the "Add effect" list shows them. `tail` is how long it rings after the audio stops. */
export const EFFECTS = {
  // EQ and tone
  eq: { label: "Equalizer", group: "EQ & tone", hint: "Bass, mid, high and treble, each up or down by as much as 12 dB", bands: true },
  lowcut: { label: "Low cut", group: "EQ & tone", hint: "Removes rumble and boom below 20–200 Hz" },
  highcut: { label: "High cut", group: "EQ & tone", hint: "Rolls off the top end, from 20 kHz down to 2 kHz" },
  mud: { label: "Clean up mud", group: "EQ & tone", hint: "Cuts the boxy build-up around 300 Hz" },
  body: { label: "Acoustic body", group: "EQ & tone", hint: "Fills out a thin acoustic or voice around 180 Hz" },
  sparkle: { label: "String sparkle", group: "EQ & tone", hint: "Shimmer on strummed strings and breathy vocals, around 7 kHz" },
  warmth: { label: "Warmth", group: "EQ & tone", hint: "Adds body in the lows and softens the highs" },
  presence: { label: "Presence", group: "EQ & tone", hint: "Brings a voice or guitar forward, around 3 kHz" },
  brightness: { label: "Brightness", group: "EQ & tone", hint: "Adds top end above 6 kHz" },
  air: { label: "Air", group: "EQ & tone", hint: "Lifts the very top, above 12 kHz" },
  // Dynamics
  compressor: { label: "Compressor", group: "Dynamics", hint: "Evens out loud and quiet parts; more is firmer and louder" },
  parallel: { label: "Parallel compression", group: "Dynamics", hint: "Blends in a squashed copy: punch and density, transients kept" },
  limiter: { label: "Limiter", group: "Dynamics", hint: "Caps the peaks hard and raises the level" },
  gate: { label: "Noise gate", group: "Dynamics", hint: "Silences hiss and bleed between phrases; more closes at a higher level" },
  deesser: { label: "De-esser", group: "Dynamics", hint: "Tames harsh S and T sounds in vocals" },
  // Drive and colour
  tape: { label: "Tape", group: "Drive & color", hint: "Gentle tape warmth: soft saturation, rounder top" },
  saturation: { label: "Saturation", group: "Drive & color", hint: "Harmonic drive, from warm to gritty" },
  overdrive: { label: "Overdrive", group: "Drive & color", hint: "Amp-style crunch" },
  distortion: { label: "Distortion", group: "Drive & color", hint: "Heavy, fuzzy clipping" },
  bitcrusher: { label: "Bitcrusher", group: "Drive & color", hint: "Lo-fi digital grit: fewer bits, lower sample rate" },
  telephone: { label: "Telephone", group: "Drive & color", hint: "Thin, band-limited, old-radio sound" },
  // Pitch
  octave: { label: "Octave down", group: "Pitch", hint: "Adds a copy an octave lower; at 100 only the low copy, so a guitar plays bass" },
  pitch: { label: "Pitch shift", group: "Pitch", hint: "Moves the whole track up or down by any interval, up to two octaves", semitones: true },
  // Modulation
  chorus: { label: "Chorus", group: "Modulation", hint: "Shimmering, slightly detuned second copy" },
  flanger: { label: "Flanger", group: "Modulation", hint: "Sweeping jet-plane whoosh" },
  phaser: { label: "Phaser", group: "Modulation", hint: "Swirling, sweeping notches" },
  vibrato: { label: "Vibrato", group: "Modulation", hint: "Wobbles the pitch up and down" },
  tremolo: { label: "Tremolo", group: "Modulation", hint: "Pulses the volume five times a second" },
  autopan: { label: "Auto-pan", group: "Modulation", hint: "Moves the sound left and right" },
  // Delay
  doubler: { label: "Doubler", group: "Delay", hint: "Sounds like two takes, spread left and right" },
  slapback: { label: "Slapback delay", group: "Delay", hint: "One quick echo, rockabilly style", tail: 0.6 },
  echo: { label: "Echo", group: "Delay", hint: "Repeating echoes that fade out", tail: 3 },
  dotted: { label: "Dotted echo", group: "Delay", hint: "Soft, dark repeats spread left and right; the loop-pedal pop sound", tail: 3 },
  pingpong: { label: "Ping-pong delay", group: "Delay", hint: "Echoes bouncing between left and right", tail: 3 },
  tapeecho: { label: "Tape echo", group: "Delay", hint: "Warm, darkening, slightly gritty repeats", tail: 3.5 },
  // Reverb
  room: { label: "Room reverb", group: "Reverb", hint: "A small room around the sound", tail: 1.2 },
  chamber: { label: "Warm chamber", group: "Reverb", hint: "A soft, dark, close reverb that waits for the words to finish", tail: 2 },
  plate: { label: "Plate reverb", group: "Reverb", hint: "Bright, smooth studio reverb, classic on vocals", tail: 2.2 },
  hall: { label: "Hall reverb", group: "Reverb", hint: "A concert hall with a long tail", tail: 3.5 },
  spring: { label: "Spring reverb", group: "Reverb", hint: "The twangy reverb in guitar amps", tail: 2 },
  cathedral: { label: "Cathedral reverb", group: "Reverb", hint: "Huge, dark, very long tail", tail: 6.5 },
};

/** Whole chains for a kind of track; choosing one replaces the track's effects. Amounts are 0..100. */
export const PRESETS = [
  { key: "vocal", label: "Lead vocal", effects: [["lowcut", 40], ["mud", 30], ["deesser", 40], ["compressor", 50], ["presence", 40], ["air", 25], ["plate", 25]] },
  { key: "backing", label: "Backing vocals", effects: [["lowcut", 50], ["deesser", 40], ["compressor", 45], ["highcut", 20], ["doubler", 40], ["hall", 35]] },
  { key: "rap", label: "Rap vocal", effects: [["lowcut", 45], ["gate", 20], ["deesser", 35], ["compressor", 65], ["presence", 45], ["slapback", 15], ["room", 10]] },
  { key: "acoustic", label: "Acoustic guitar", effects: [["lowcut", 30], ["mud", 40], ["compressor", 30], ["brightness", 30], ["room", 25]] },
  // Singer-songwriter sounds: soft and close (Hayd), bright and wide (Ed Sheeran).
  { key: "haydguitar", label: "Hayd-style intimate guitar", effects: [["lowcut", 25], ["mud", 35], ["body", 25], ["compressor", 30], ["warmth", 25], ["chamber", 30]] },
  { key: "haydvocal", label: "Hayd-style breathy vocal", effects: [["lowcut", 45], ["mud", 30], ["deesser", 45], ["compressor", 55], ["air", 45], ["sparkle", 20], ["chamber", 35]] },
  { key: "edstrum", label: "Ed Sheeran-style bright strum", effects: [["lowcut", 40], ["mud", 50], ["compressor", 55], ["presence", 35], ["sparkle", 40], ["chorus", 15], ["plate", 15]] },
  { key: "edloop", label: "Ed Sheeran-style loop pedal guitar", effects: [["lowcut", 35], ["mud", 45], ["parallel", 40], ["presence", 30], ["sparkle", 30], ["doubler", 30], ["dotted", 20], ["hall", 20]] },
  { key: "edvocal", label: "Ed Sheeran-style doubled vocal", effects: [["lowcut", 50], ["mud", 25], ["deesser", 40], ["compressor", 65], ["presence", 45], ["air", 30], ["doubler", 30], ["slapback", 15], ["plate", 20]] },
  { key: "fingerstyle", label: "Warm fingerstyle", effects: [["lowcut", 20], ["body", 30], ["compressor", 25], ["warmth", 35], ["highcut", 10], ["room", 25]] },
  { key: "ballad", label: "Big ballad vocal", effects: [["lowcut", 45], ["deesser", 40], ["compressor", 55], ["presence", 35], ["air", 35], ["dotted", 25], ["hall", 40]] },
  { key: "electric", label: "Electric guitar", effects: [["lowcut", 25], ["overdrive", 35], ["presence", 30], ["slapback", 20], ["spring", 20]] },
  { key: "bass", label: "Bass", effects: [["highcut", 30], ["eq", { bass: 3, mid: -3, high: 2, treble: 0 }], ["compressor", 60], ["tape", 30]] },
  // A guitar an octave down is a bass's range (low E 82 Hz becomes 41 Hz); the rest takes off the guitar's bite and adds a bass's weight.
  { key: "guitarbass", label: "Guitar to bass", effects: [["octave", 100], ["highcut", 75], ["eq", { bass: 5, mid: -2, high: -4, treble: -6 }], ["compressor", 60], ["tape", 25]] },
  { key: "piano", label: "Piano / keys", effects: [["lowcut", 20], ["mud", 25], ["compressor", 25], ["brightness", 15], ["hall", 25]] },
  { key: "lofi", label: "Lo-fi", effects: [["highcut", 45], ["bitcrusher", 25], ["tape", 50], ["telephone", 30], ["room", 20]] },
  { key: "ambient", label: "Ambient wash", effects: [["chorus", 30], ["tapeecho", 30], ["cathedral", 45]] },
  { key: "wide", label: "Big and wide", effects: [["doubler", 50], ["chorus", 20], ["hall", 35]] },
];

/**
 * The Equalizer's four bands. `gains` on an eq effect are dB per band, −12
 * to +12; 0 is flat. Shelves lift or cut everything past their frequency,
 * peaks a band around it.
 */
export const EQ = [
  { key: "bass", label: "Bass", type: "lowshelf", frequency: 100 },
  { key: "mid", label: "Mid", type: "peaking", frequency: 800, Q: 0.9 },
  { key: "high", label: "High", type: "peaking", frequency: 3500, Q: 0.9 },
  { key: "treble", label: "Treble", type: "highshelf", frequency: 10000 },
];
export const EQ_RANGE = 12;

/** Pitch shift's range, in semitones each way. */
export const PITCH_RANGE = 24;
const INTERVALS = ["unison", "minor 2nd", "major 2nd", "minor 3rd", "major 3rd", "4th", "tritone", "5th", "minor 6th", "major 6th", "minor 7th", "major 7th"];

/** "0", "+7 · 5th", "−3 · minor 3rd", "+12 · octave", "−19 · octave + 5th", "+24 · 2 octaves" */
export function intervalLabel(semitones) {
  const n = Math.abs(semitones);
  if (n === 0) return "0";
  const octaves = Math.floor(n / 12);
  const rest = n % 12;
  const oct = octaves === 1 ? "octave" : `${octaves} octaves`;
  const name = octaves === 0 ? INTERVALS[rest] : rest === 0 ? oct : `${oct} + ${INTERVALS[rest]}`;
  return `${semitones > 0 ? "+" : "−"}${n} · ${name}`;
}

let nextEffectId = 1;
const effect = (type, amount = 50) => {
  // The Equalizer has its band gains instead of one amount; `amount` is how much of them applies (100: all).
  if (type === "eq") {
    const gains = Object.fromEntries(EQ.map((b) => [b.key, 0]));
    if (amount && typeof amount === "object") for (const b of EQ) gains[b.key] = clampDb(amount[b.key] ?? 0);
    return { id: nextEffectId++, type, amount: 100, gains };
  }
  // Pitch shift has its interval in semitones instead; it starts at 0, so it does nothing until moved.
  if (type === "pitch") return { id: nextEffectId++, type, amount: 100, semitones: clampSemitones(amount && typeof amount === "object" ? amount.semitones : 0) };
  return { id: nextEffectId++, type, amount: Math.max(0, Math.min(100, amount)) };
};
const clampDb = (v) => Math.max(-EQ_RANGE, Math.min(EQ_RANGE, Number(v) || 0));
const clampSemitones = (v) => Math.max(-PITCH_RANGE, Math.min(PITCH_RANGE, Math.round(Number(v) || 0)));

/** A track's settings with nothing applied. `pan` is -1 (left) to 1 (right). */
export function defaultFx(pan = 0) {
  return { volumeDb: 0, pan, mute: false, solo: false, effects: [] };
}

/** A track's settings read back from a project file: checked, clamped, its effects given fresh ids. Unknown effects are dropped. */
export function reviveFx(saved) {
  const num = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Number(v))) : d);
  const effects = [];
  for (const e of Array.isArray(saved?.effects) ? saved.effects : []) {
    if (!e || !EFFECTS[e.type]) continue;
    if (e.type === "eq") effects.push({ ...effect("eq", e.gains ?? {}), amount: num(e.amount, 0, 100, 100) });
    else effects.push(effect(e.type, num(e.amount, 0, 100, 50)));
  }
  return { volumeDb: num(saved?.volumeDb, -24, 12, 0), pan: num(saved?.pan, -1, 1, 0), mute: Boolean(saved?.mute), solo: Boolean(saved?.solo), effects };
}

/** Every track starts with nothing applied, panned to the middle, however it was recorded. */
export function defaultFxFor(laneCount) {
  return Array.from({ length: laneCount }, () => defaultFx(0));
}

/** The track with one more effect at the end of its chain, at half. */
export function withEffect(fx, type) {
  if (!EFFECTS[type]) throw new Error(`No effect called ${type}`);
  return { ...fx, effects: [...fx.effects, effect(type)] };
}

/** The track with its chain replaced by a preset's. */
export function withPreset(fx, key) {
  const p = PRESETS.find((x) => x.key === key);
  if (!p) throw new Error(`No preset called ${key}`);
  return { ...fx, effects: p.effects.map(([type, amount]) => effect(type, amount)) };
}

export function withoutEffect(fx, id) {
  return { ...fx, effects: fx.effects.filter((e) => e.id !== id) };
}

export const dbToGain = (db) => Math.pow(10, db / 20);

/** The effects that do something (amount above 0): export leaves the rest out, so an untouched track is bit-exact. */
export function activeEffects(fx) {
  return fx.effects.filter(
    (e) => e.amount > 0 && EFFECTS[e.type] && (e.type !== "eq" || EQ.some((b) => (e.gains?.[b.key] ?? 0) !== 0)) && (e.type !== "pitch" || clampSemitones(e.semitones) !== 0),
  );
}

/**
 * The Equalizer's response, in dB, at each frequency in `freqs`: the four
 * bands' biquads (the formulas Web Audio's BiquadFilterNode uses) added up.
 */
export function eqCurve(gains, freqs, rate = 48000) {
  const out = new Float64Array(freqs.length);
  for (const band of EQ) {
    const g = gains[band.key] ?? 0;
    if (g === 0) continue;
    const c = biquad(band.type, band.frequency, band.Q ?? 1, g, rate);
    freqs.forEach((f, i) => {
      out[i] += magnitudeDb(c, f, rate);
    });
  }
  return out;
}

/** Biquad coefficients, normalised (a0 = 1), as in the Web Audio spec. */
function biquad(type, f0, Q, gainDb, rate) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * f0) / rate;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === "peaking") {
    const alpha = sin / (2 * Q);
    b0 = 1 + alpha * A;
    b1 = -2 * cos;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cos;
    a2 = 1 - alpha / A;
  } else {
    // Shelves: slope 1, as the spec does.
    const alpha = (sin / 2) * Math.SQRT2;
    const k = 2 * Math.sqrt(A) * alpha;
    if (type === "lowshelf") {
      b0 = A * (A + 1 - (A - 1) * cos + k);
      b1 = 2 * A * (A - 1 - (A + 1) * cos);
      b2 = A * (A + 1 - (A - 1) * cos - k);
      a0 = A + 1 + (A - 1) * cos + k;
      a1 = -2 * (A - 1 + (A + 1) * cos);
      a2 = A + 1 + (A - 1) * cos - k;
    } else {
      b0 = A * (A + 1 + (A - 1) * cos + k);
      b1 = -2 * A * (A - 1 + (A + 1) * cos);
      b2 = A * (A + 1 + (A - 1) * cos - k);
      a0 = A + 1 - (A - 1) * cos + k;
      a1 = 2 * (A - 1 - (A + 1) * cos);
      a2 = A + 1 - (A - 1) * cos - k;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function magnitudeDb({ b0, b1, b2, a1, a2 }, f, rate) {
  const w = (2 * Math.PI * f) / rate;
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = b0 + b1 * c1 + b2 * c2;
  const ni = -(b1 * s1 + b2 * s2);
  const dr = 1 + a1 * c1 + a2 * c2;
  const di = -(a1 * s1 + a2 * s2);
  return 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
}

/** How long, in seconds, the tracks ring on after their audio ends (reverb, echo). */
export function tailSeconds(fxList) {
  let t = 0;
  for (const fx of fxList) for (const e of activeEffects(fx)) t = Math.max(t, EFFECTS[e.type].tail ?? 0);
  return t;
}

/** Which tracks are heard: soloed ones if any are soloed, otherwise every track not muted. */
export function audible(fxList) {
  const anySolo = fxList.some((f) => f.solo);
  return fxList.map((f) => (anySolo ? f.solo : !f.mute));
}

/** "L 40", "C", "R 100" */
export function panLabel(pan) {
  const n = Math.round(Math.abs(pan) * 100);
  return n === 0 ? "C" : `${pan < 0 ? "L" : "R"} ${n}`;
}

// ---------- Graph ----------

/**
 * A pitch shifter, one channel: returns `step(x, a, ratio)`, which takes a
 * sample in and gives one out, `ratio` times the pitch (0.5 an octave down,
 * 2 an octave up), with `a` (0..1) blending dry into shifted.
 *
 * A read head moves through a delay line at `ratio` speed, so it drifts
 * behind (lower) or catches up (higher); before it drifts too far, a new
 * head starts at the other end and the old one crossfades into it over
 * 10 ms. Where the new head starts is chosen by matching the audio just
 * before it to the audio just before the old one, so the two are in step
 * through the fade and nothing cancels or warbles. It works on chords as well
 * as single notes (best on single notes), and runs a few tens of ms behind.
 *
 * Self-contained, because it's put into the worklet as source; exported so
 * effects.test.mjs can run it.
 */
export function pitchShifter(sampleRate) {
  const ms = (t) => Math.round((t * sampleRate) / 1000);
  const fade = ms(10); // output samples a crossfade lasts
  const ctx = ms(5); // input samples compared when matching
  const search = ms(15); // the longest period matched: below a guitar's low E
  const span = ms(20); // how far, at least, a head drifts between handovers
  const minD = 2;
  const len = 1 << Math.ceil(Math.log2(ms(150)));
  const mask = len - 1;
  const buf = new Float32Array(len);
  let w = 0;
  let dA = minD + search;
  let dB = 0;
  let f = -1; // the crossfade's progress, −1 when there isn't one
  const read = (delay) => {
    const pos = w - delay;
    const i = Math.floor(pos);
    const t = pos - i;
    return buf[i & mask] * (1 - t) + buf[(i + 1) & mask] * t;
  };
  // The delay, from `lo` to `lo + search`, whose last `ctx` samples look most like the old head's.
  const match = (lo) => {
    const posA = w - dA;
    const iA = Math.floor(posA);
    let best = lo;
    let bestScore = -Infinity;
    for (let d = lo; d < lo + search; d++) {
      const iB = w - d;
      let dot = 0;
      let energy = 1e-9;
      for (let k = 1; k <= ctx; k += 2) {
        const b = buf[(iB - k) & mask];
        dot += buf[(iA - k) & mask] * b;
        energy += b * b;
      }
      const score = dot / Math.sqrt(energy);
      if (score > bestScore) {
        bestScore = score;
        best = d;
      }
    }
    return best - (posA - iA);
  };
  return (x, a, ratio) => {
    buf[w & mask] = x;
    const drift = 1 - ratio; // how much further behind each head gets per sample
    const travel = fade * Math.abs(drift); // how far a head drifts during a crossfade
    const top = minD + search + span + travel;
    if (f < 0) {
      // Lower: the head has fallen far behind, start one near the present. Higher: it has caught up, start one far back.
      if (drift > 0 && dA >= top) dB = match(minD);
      else if (drift < 0 && dA <= minD + travel) dB = match(top);
      if (dB) f = 0;
    }
    let out;
    if (f >= 0) {
      const g = 0.5 - 0.5 * Math.cos((Math.PI * f) / fade);
      out = read(dA) * (1 - g) + read(dB) * g;
      dB += drift;
      if (++f >= fade) {
        dA = dB - drift;
        dB = 0;
        f = -1;
      }
    } else out = read(dA);
    dA += drift;
    w++;
    if (a === 0 || ratio === 1) return x;
    // Equal power: half way is both at about −3 dB, full is the shifted copy alone.
    return x * Math.cos((a * Math.PI) / 2) + out * Math.sin((a * Math.PI) / 2);
  };
}

/**
 * Gate, de-esser, bitcrusher and octave need sample-by-sample work Web Audio
 * has no node for, so they're AudioWorklet processors. Each has an `amount`
 * (0..1); at 0 the sound passes through untouched.
 */
const WORKLET = `
const pitchShifter = ${pitchShifter.toString()};
const db = (v) => Math.pow(10, v / 20);
class Gate extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "amount", defaultValue: 0, minValue: 0, maxValue: 1 }]; }
  constructor() { super(); this.env = 0; this.g = 1; }
  process([input], [output], { amount }) {
    const a = amount[0];
    const thr = a === 0 ? 0 : db(-75 + 45 * a); // −75 dB at the lightest, −30 dB at full
    const atk = Math.exp(-1 / (0.002 * sampleRate)), rel = Math.exp(-1 / (0.12 * sampleRate));
    const n = input[0] ? input[0].length : 0;
    for (let i = 0; i < n; i++) {
      let p = 0;
      for (const ch of input) { const v = Math.abs(ch[i]); if (v > p) p = v; }
      this.env = Math.max(p, this.env * 0.9995);
      const target = a === 0 || this.env > thr ? 1 : 0.001;
      this.g = target > this.g ? target + (this.g - target) * atk : target + (this.g - target) * rel;
      for (let c = 0; c < output.length; c++) output[c][i] = (input[c] ? input[c][i] : 0) * (a === 0 ? 1 : this.g);
    }
    return true;
  }
}
class DeEsser extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "amount", defaultValue: 0, minValue: 0, maxValue: 1 }]; }
  constructor() { super(); this.prev = 0; this.hp = 0; this.env = 0; this.g = 1; }
  process([input], [output], { amount }) {
    const a = amount[0];
    const thr = db(-18 - 22 * a);
    const k = Math.exp(-2 * Math.PI * 5500 / sampleRate);
    const rel = Math.exp(-1 / (0.06 * sampleRate));
    const n = input[0] ? input[0].length : 0;
    for (let i = 0; i < n; i++) {
      // The sibilance detector: a one-pole high-pass around 5.5 kHz on the first channel.
      const x = input[0][i];
      this.hp = k * (this.hp + x - this.prev);
      this.prev = x;
      const v = Math.abs(this.hp);
      this.env = v > this.env ? v : this.env * rel;
      const want = a === 0 || this.env <= thr ? 1 : Math.pow(thr / this.env, 0.6 + 0.3 * a);
      this.g = want < this.g ? want : this.g + (want - this.g) * 0.002;
      for (let c = 0; c < output.length; c++) output[c][i] = (input[c] ? input[c][i] : 0) * (a === 0 ? 1 : this.g);
    }
    return true;
  }
}
class Bitcrusher extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "amount", defaultValue: 0, minValue: 0, maxValue: 1 }]; }
  constructor() { super(); this.hold = []; this.count = 0; }
  process([input], [output], { amount }) {
    const a = amount[0];
    const steps = Math.pow(2, 16 - 12 * a) / 2; // 16 bits down to 4
    const every = 1 + Math.floor(a * 15); // keep every Nth sample
    const n = input[0] ? input[0].length : 0;
    for (let i = 0; i < n; i++) {
      if (this.count++ % every === 0) for (let c = 0; c < input.length; c++) this.hold[c] = Math.round(input[c][i] * steps) / steps;
      for (let c = 0; c < output.length; c++) output[c][i] = a === 0 ? (input[c] ? input[c][i] : 0) : (this.hold[c] ?? 0);
    }
    return true;
  }
}
class Pitch extends AudioWorkletProcessor {
  static get parameterDescriptors() {
    return [
      { name: "amount", defaultValue: 0, minValue: 0, maxValue: 1 },
      { name: "ratio", defaultValue: 1, minValue: 0.25, maxValue: 4 },
    ];
  }
  constructor() { super(); this.ch = []; }
  process([input], [output], { amount, ratio }) {
    const a = amount[0];
    const r = ratio[0];
    for (let c = 0; c < output.length; c++) {
      const src = input[c] || input[0];
      if (!src) { output[c].fill(0); continue; }
      const step = (this.ch[c] ||= pitchShifter(sampleRate));
      for (let i = 0; i < src.length; i++) output[c][i] = step(src[i], a, r);
    }
    return true;
  }
}
registerProcessor("fx-gate", Gate);
registerProcessor("fx-pitch", Pitch);
registerProcessor("fx-deesser", DeEsser);
registerProcessor("fx-bitcrusher", Bitcrusher);
`;

const prepared = new WeakSet();
/** Load the effects' worklet into a context (live or offline) once; call before buildMix. */
export async function prepareEffects(ctx) {
  if (prepared.has(ctx)) return;
  const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
  try {
    await ctx.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
  prepared.add(ctx);
}

/**
 * One of the worklet's processors as a node. Always make them here: the
 * constructor refuses buildMix's tracking view of the context, so it needs the
 * real one, and the node has to be reported for the chain to be taken down.
 */
function workletNode(ctx, name) {
  const node = new AudioWorkletNode(ctx.__real ?? ctx, name, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2], channelCountMode: "explicit", channelCount: 2 });
  ctx.__track?.(node);
  return node;
}

/** A worklet effect: { input, output, set } around one AudioWorkletNode with an `amount` param. */
function workletEffect(ctx, name) {
  const node = workletNode(ctx, name);
  return { input: node, output: node, set: (a, to) => to(node.parameters.get("amount"), a) };
}

/** A soft-clipping drive stage with a dry/wet blend: { input, output, set } where `drive(a)`, `tone` shapes it. */
function driveEffect(ctx, k, { drive, wet, toneHz }) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const dry = ctx.createGain();
  const pre = ctx.createGain();
  const shaper = ctx.createWaveShaper();
  shaper.curve = driveCurve(k);
  shaper.oversample = "4x";
  const tone = filter(ctx, "lowpass", toneHz, 0.7);
  const level = ctx.createGain();
  input.connect(dry).connect(output);
  input.connect(pre).connect(shaper).connect(tone).connect(level).connect(output);
  return {
    input,
    output,
    set: (a, to) => {
      const d = drive(a);
      to(pre.gain, d);
      // Driven hard, the clipper's output sits near full scale whatever goes in; bring it back to about the dry level.
      to(level.gain, wet(a) * Math.max(0.35, Math.min(1, 1 / d)));
      to(dry.gain, 1 - wet(a));
    },
  };
}

/** An LFO wired into a parameter: rate in Hz, depth in the parameter's units. */
function lfo(ctx, param, rate, depth, type = "sine") {
  const o = ctx.createOscillator();
  o.type = type;
  o.frequency.value = rate;
  const g = ctx.createGain();
  g.gain.value = depth;
  o.connect(g).connect(param);
  o.start(0);
  return g;
}

/** A reverb's impulse: stereo decaying noise, the same every time so exports are repeatable. */
/** Reverb impulses take a while to make and are large; one of each per context, shared by every chain. */
const impulses = new WeakMap();
function cachedImpulse(ctx, key, make) {
  const real = ctx.__real ?? ctx;
  let m = impulses.get(real);
  if (!m) impulses.set(real, (m = new Map()));
  if (!m.has(key)) m.set(key, make());
  return m.get(key);
}

function impulse(ctx, seconds, decay, predelay = 0, bright = false) {
  return cachedImpulse(ctx, `${seconds}|${decay}|${predelay}|${bright}`, () => makeImpulse(ctx, seconds, decay, predelay, bright));
}

function makeImpulse(ctx, seconds, decay, predelay, bright) {
  const len = Math.round(ctx.sampleRate * seconds);
  const pre = Math.round(ctx.sampleRate * predelay);
  const buf = ctx.createBuffer(2, len + pre, ctx.sampleRate);
  let seed = 0x9e3779b9;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296) * 2 - 1;
  };
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let prev = 0;
    for (let i = 0; i < len; i++) {
      const n = rand();
      // A darker tail is low-passed noise; a plate keeps its highs.
      const v = bright ? n : (prev = prev * 0.6 + n * 0.4);
      d[pre + i] = v * Math.pow(1 - i / len, decay);
    }
  }
  return buf;
}

/** A spring tank: bright decaying noise with a fast flutter and a few "boing" repeats. */
function springImpulse(ctx) {
  return cachedImpulse(ctx, "spring", () => makeSpringImpulse(ctx));
}

function makeSpringImpulse(ctx) {
  const seconds = 2;
  const len = Math.round(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  let seed = 0x2545f491;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296) * 2 - 1;
  };
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) {
      const t = i / ctx.sampleRate;
      const flutter = 0.6 + 0.4 * Math.sin(2 * Math.PI * 37 * t + c);
      const boing = 1 + 0.8 * Math.exp(-((t % 0.09) * 60));
      d[i] = rand() * flutter * boing * Math.pow(1 - i / len, 3.5);
    }
  }
  return buf;
}

/** A soft-clipping curve: tanh, scaled so full scale stays at full scale. */
function driveCurve(k) {
  const n = 2048;
  const curve = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(k * x) / norm;
  }
  return curve;
}

const filter = (ctx, type, frequency, Q, gain = 0) => {
  const f = ctx.createBiquadFilter();
  f.type = type;
  f.frequency.value = frequency;
  if (Q !== undefined) f.Q.value = Q;
  f.gain.value = gain;
  return f;
};

/**
 * Dry plus a wet path at `wetGain(amount)`: the shape of every effect that
 * adds something (reverb, echo, chorus...). At amount 0 the wet is silent
 * and the dry passes untouched.
 */
function parallel(ctx, buildWet, wetGain) {
  const input = ctx.createGain();
  const output = ctx.createGain();
  const wet = ctx.createGain();
  input.connect(output);
  const w = buildWet(input);
  w.connect(wet).connect(output);
  return { input, output, set: (a, to) => to(wet.gain, wetGain(a)) };
}

/** Build one effect. Returns { input, output, set(amount 0..1, to) }. */
function buildEffect(ctx, type) {
  switch (type) {
    case "eq": {
      const filters = EQ.map((b) => {
        const f = filter(ctx, b.type, b.frequency, b.Q);
        return f;
      });
      for (let k = 1; k < filters.length; k++) filters[k - 1].connect(filters[k]);
      return {
        input: filters[0],
        output: filters[filters.length - 1],
        set: (a, to, e) => EQ.forEach((b, k) => to(filters[k].gain, clampDb(e?.gains?.[b.key] ?? 0) * a)),
      };
    }
    case "lowcut": {
      const f = filter(ctx, "highpass", 20, 0.707);
      return { input: f, output: f, set: (a, to) => to(f.frequency, 20 + 180 * a) };
    }
    case "mud": {
      const f = filter(ctx, "peaking", 300, 1.2);
      return { input: f, output: f, set: (a, to) => to(f.gain, -9 * a) };
    }
    case "warmth": {
      const lo = filter(ctx, "lowshelf", 200);
      const hi = filter(ctx, "highshelf", 9000);
      lo.connect(hi);
      return {
        input: lo,
        output: hi,
        set: (a, to) => {
          to(lo.gain, 6 * a);
          to(hi.gain, -3 * a);
        },
      };
    }
    case "body": {
      const f = filter(ctx, "peaking", 180, 1.1);
      return { input: f, output: f, set: (a, to) => to(f.gain, 6 * a) };
    }
    case "sparkle": {
      const f = filter(ctx, "peaking", 7000, 0.7);
      return { input: f, output: f, set: (a, to) => to(f.gain, 7 * a) };
    }
    case "presence": {
      const f = filter(ctx, "peaking", 3200, 0.9);
      return { input: f, output: f, set: (a, to) => to(f.gain, 7 * a) };
    }
    case "brightness": {
      const f = filter(ctx, "highshelf", 6000);
      return { input: f, output: f, set: (a, to) => to(f.gain, 9 * a) };
    }
    case "air": {
      const f = filter(ctx, "highshelf", 12000);
      return { input: f, output: f, set: (a, to) => to(f.gain, 9 * a) };
    }
    case "compressor": {
      const c = ctx.createDynamicsCompressor();
      const makeup = ctx.createGain();
      c.connect(makeup);
      c.knee.value = 8;
      c.attack.value = 0.006;
      c.release.value = 0.2;
      return {
        input: c,
        output: makeup,
        set: (a, to) => {
          // At 0, a compressor that never acts.
          to(c.threshold, a === 0 ? 0 : -8 - 30 * a);
          to(c.ratio, 1 + 7 * a);
          to(makeup.gain, dbToGain(9 * a));
        },
      };
    }
    case "saturation": {
      // input ─┬→ dry (1 − a) ──────────────────┬→ output
      //        └→ drive → soft clip → level (a) ─┘
      // More amount drives harder and blends more of it in; the level brings the driven copy back to about unity.
      const input = ctx.createGain();
      const output = ctx.createGain();
      const dry = ctx.createGain();
      const drive = ctx.createGain();
      const shaper = ctx.createWaveShaper();
      shaper.curve = driveCurve(3);
      shaper.oversample = "4x";
      const level = ctx.createGain();
      input.connect(dry).connect(output);
      input.connect(drive).connect(shaper).connect(level).connect(output);
      return {
        input,
        output,
        set: (a, to) => {
          const d = 0.3 + 2.2 * a;
          to(drive.gain, d);
          to(level.gain, a / Math.max(1, d * 1.2));
          to(dry.gain, 1 - a);
        },
      };
    }
    case "telephone": {
      const dry = ctx.createGain();
      const wet = ctx.createGain();
      const input = ctx.createGain();
      const output = ctx.createGain();
      const hp = filter(ctx, "highpass", 450, 0.9);
      const lp = filter(ctx, "lowpass", 3000, 0.9);
      const shaper = ctx.createWaveShaper();
      shaper.curve = driveCurve(1.6);
      input.connect(dry).connect(output);
      input.connect(hp).connect(lp).connect(shaper).connect(wet).connect(output);
      return {
        input,
        output,
        set: (a, to) => {
          to(dry.gain, 1 - a);
          to(wet.gain, a * 1.6);
        },
      };
    }
    case "tremolo": {
      const g = ctx.createGain();
      const lfo = ctx.createOscillator();
      const depth = ctx.createGain();
      lfo.frequency.value = 5;
      lfo.connect(depth).connect(g.gain);
      lfo.start(0);
      return {
        input: g,
        output: g,
        set: (a, to) => {
          // gain swings between 1 - a and 1.
          to(g.gain, 1 - a / 2);
          to(depth.gain, a / 2);
        },
      };
    }
    case "chorus":
      return parallel(
        ctx,
        (inp) => {
          const d = ctx.createDelay(0.1);
          d.delayTime.value = 0.022;
          const lfo = ctx.createOscillator();
          const depth = ctx.createGain();
          lfo.frequency.value = 0.8;
          depth.gain.value = 0.004;
          lfo.connect(depth).connect(d.delayTime);
          lfo.start(0);
          inp.connect(d);
          return d;
        },
        (a) => 0.8 * a,
      );
    case "doubler":
      return parallel(
        ctx,
        (inp) => {
          const out = ctx.createGain();
          for (const [time, pan] of [
            [0.013, -0.8],
            [0.021, 0.8],
          ]) {
            const d = ctx.createDelay(0.1);
            d.delayTime.value = time;
            const p = ctx.createStereoPanner();
            p.pan.value = pan;
            inp.connect(d).connect(p).connect(out);
          }
          return out;
        },
        (a) => 0.6 * a,
      );
    case "slapback":
    case "echo": {
      const slap = type === "slapback";
      return parallel(
        ctx,
        (inp) => {
          const d = ctx.createDelay(1);
          d.delayTime.value = slap ? 0.11 : 0.36;
          const fb = ctx.createGain();
          fb.gain.value = slap ? 0.12 : 0.38;
          const tone = filter(ctx, "lowpass", slap ? 6000 : 4500, 0.7);
          inp.connect(d).connect(tone).connect(fb).connect(d);
          return tone;
        },
        (a) => (slap ? 0.7 : 0.55) * a,
      );
    }
    case "dotted":
      return parallel(
        ctx,
        (inp) => {
          // 375 ms (a dotted eighth at 120 BPM), the repeats alternating sides and getting darker.
          const out = ctx.createGain();
          const left = ctx.createDelay(1);
          const right = ctx.createDelay(1);
          left.delayTime.value = right.delayTime.value = 0.375;
          const tone = filter(ctx, "lowpass", 3200, 0.7);
          const fb = ctx.createGain();
          fb.gain.value = 0.35;
          const pl = ctx.createStereoPanner();
          const pr = ctx.createStereoPanner();
          pl.pan.value = -0.6;
          pr.pan.value = 0.6;
          inp.connect(left).connect(tone);
          tone.connect(pl).connect(out);
          tone.connect(right).connect(pr).connect(out);
          right.connect(fb).connect(left);
          return out;
        },
        (a) => 0.6 * a,
      );
    case "room":
    case "chamber":
    case "plate":
    case "hall": {
      const spec = { room: [1.2, 4, 0.005, false], chamber: [2, 3.5, 0.03, false], plate: [2.2, 3, 0.01, true], hall: [3.5, 2.5, 0.03, false] }[type];
      return parallel(
        ctx,
        (inp) => {
          const conv = ctx.createConvolver();
          conv.buffer = impulse(ctx, ...spec);
          inp.connect(conv);
          return conv;
        },
        (a) => (type === "room" ? 0.9 : 0.7) * a,
      );
    }
    case "highcut": {
      const f = filter(ctx, "lowpass", 20000, 0.707);
      return { input: f, output: f, set: (a, to) => to(f.frequency, 20000 * Math.pow(0.1, a)) };
    }
    case "parallel": {
      const p = parallel(
        ctx,
        (inp) => {
          const c = ctx.createDynamicsCompressor();
          c.threshold.value = -42;
          c.ratio.value = 12;
          c.knee.value = 4;
          c.attack.value = 0.002;
          c.release.value = 0.12;
          const makeup = ctx.createGain();
          makeup.gain.value = dbToGain(14);
          inp.connect(c).connect(makeup);
          return makeup;
        },
        (a) => 0.7 * a,
      );
      return p;
    }
    case "limiter": {
      const c = ctx.createDynamicsCompressor();
      const makeup = ctx.createGain();
      c.connect(makeup);
      c.knee.value = 0;
      c.ratio.value = 20;
      c.attack.value = 0.001;
      c.release.value = 0.06;
      return {
        input: c,
        output: makeup,
        set: (a, to) => {
          to(c.threshold, a === 0 ? 0 : -1 - 14 * a);
          to(c.ratio, a === 0 ? 1 : 20);
          // No make-up of our own: Chromium's compressor already adds make-up gain for what it takes off.
          to(makeup.gain, 1);
        },
      };
    }
    case "gate":
      return workletEffect(ctx, "fx-gate");
    case "deesser":
      return workletEffect(ctx, "fx-deesser");
    case "bitcrusher":
      return workletEffect(ctx, "fx-bitcrusher");
    case "octave":
    case "pitch": {
      const node = workletNode(ctx, "fx-pitch");
      const amount = node.parameters.get("amount");
      const ratio = node.parameters.get("ratio");
      return {
        input: node,
        output: node,
        set: (a, to, e) => {
          if (type === "octave") {
            to(amount, a);
            to(ratio, 0.5);
          } else {
            // Set outright, not glided: a gliding ratio would sweep the pitch.
            amount.value = a;
            ratio.value = Math.pow(2, clampSemitones(e?.semitones) / 12);
          }
        },
      };
    }
    case "tape": {
      const d = driveEffect(ctx, 1.5, { drive: (a) => 0.6 + 1.4 * a, wet: (a) => a, toneHz: 11000 });
      const lo = filter(ctx, "lowshelf", 120);
      d.output.connect(lo);
      const set = d.set;
      return { input: d.input, output: lo, set: (a, to) => (set(a, to), to(lo.gain, 2 * a)) };
    }
    case "overdrive":
      return driveEffect(ctx, 5, { drive: (a) => 1 + 6 * a, wet: (a) => Math.min(1, a * 1.3), toneHz: 6500 });
    case "distortion":
      return driveEffect(ctx, 25, { drive: (a) => 2 + 25 * a, wet: (a) => Math.min(1, a * 1.5), toneHz: 5000 });
    case "flanger":
      return parallel(
        ctx,
        (inp) => {
          const d = ctx.createDelay(0.05);
          d.delayTime.value = 0.003;
          lfo(ctx, d.delayTime, 0.25, 0.0022);
          const fb = ctx.createGain();
          fb.gain.value = 0.55;
          inp.connect(d).connect(fb).connect(d);
          return d;
        },
        (a) => 0.8 * a,
      );
    case "phaser":
      return parallel(
        ctx,
        (inp) => {
          let n = inp;
          for (let i = 0; i < 4; i++) {
            const ap = filter(ctx, "allpass", 800 + i * 300, 0.6);
            lfo(ctx, ap.frequency, 0.35, 550 + i * 150);
            n = n.connect(ap);
          }
          return n;
        },
        (a) => 0.9 * a,
      );
    case "vibrato": {
      const input = ctx.createGain();
      const output = ctx.createGain();
      const dry = ctx.createGain();
      const wet = ctx.createGain();
      const d = ctx.createDelay(0.05);
      d.delayTime.value = 0.006;
      lfo(ctx, d.delayTime, 5.5, 0.0025);
      input.connect(dry).connect(output);
      input.connect(d).connect(wet).connect(output);
      return {
        input,
        output,
        set: (a, to) => {
          to(dry.gain, 1 - a);
          to(wet.gain, a);
        },
      };
    }
    case "autopan": {
      const p = ctx.createStereoPanner();
      const depth = lfo(ctx, p.pan, 0.5, 0);
      return { input: p, output: p, set: (a, to) => to(depth.gain, 0.9 * a) };
    }
    case "pingpong":
      return parallel(
        ctx,
        (inp) => {
          const time = 0.3;
          const left = ctx.createDelay(1);
          const right = ctx.createDelay(1);
          left.delayTime.value = time;
          right.delayTime.value = time;
          const fb = ctx.createGain();
          fb.gain.value = 0.42;
          const merge = ctx.createChannelMerger(2);
          const mono = ctx.createGain();
          mono.channelCount = 1;
          mono.channelCountMode = "explicit";
          inp.connect(mono).connect(left);
          left.connect(right);
          right.connect(fb).connect(left);
          left.connect(merge, 0, 0);
          right.connect(merge, 0, 1);
          return merge;
        },
        (a) => 0.55 * a,
      );
    case "tapeecho":
      return parallel(
        ctx,
        (inp) => {
          const d = ctx.createDelay(1);
          d.delayTime.value = 0.33;
          lfo(ctx, d.delayTime, 0.6, 0.0012); // a little wow
          const tone = filter(ctx, "lowpass", 3200, 0.7);
          const shaper = ctx.createWaveShaper();
          shaper.curve = driveCurve(1.8);
          const fb = ctx.createGain();
          fb.gain.value = 0.45;
          inp.connect(d).connect(tone).connect(shaper).connect(fb).connect(d);
          return shaper;
        },
        (a) => 0.55 * a,
      );
    case "spring":
    case "cathedral": {
      const spring = type === "spring";
      return parallel(
        ctx,
        (inp) => {
          const conv = ctx.createConvolver();
          conv.buffer = spring ? springImpulse(ctx) : impulse(ctx, 6, 2, 0.04, false);
          inp.connect(conv);
          return conv;
        },
        (a) => (spring ? 0.8 : 0.6) * a,
      );
    }
    default:
      throw new Error(`No effect called ${type}`);
  }
}

/**
 * Build one track's chain from `input` into `out`:
 *
 *   input → volume → effect → effect → … → pan → mute → out
 *
 * With `full` (live playback), every effect in the chain is built, even at
 * 0, so any slider can move while it plays; without it (export), effects at
 * 0 and a volume of 0 dB are left out entirely, so an untouched track comes
 * out bit for bit. Returns { set(fx, audible) } to update amounts live.
 */
function trackChain(ctx, input, out, fx, { full, pan }) {
  let node = input;
  let volume = null;
  if (full || fx.volumeDb !== 0) {
    volume = ctx.createGain();
    node = node.connect(volume);
  }
  const built = new Map();
  for (const e of full ? fx.effects : activeEffects(fx)) {
    const b = buildEffect(ctx, e.type);
    node.connect(b.input);
    node = b.output;
    built.set(e.id, b);
  }
  let panner = null;
  if (pan) {
    panner = ctx.createStereoPanner();
    node = node.connect(panner);
  }
  const mute = ctx.createGain();
  node.connect(mute).connect(out);

  const set = (f, on) => {
    const now = ctx.currentTime;
    // Live, glide over 15 ms so a moving slider doesn't click; offline, set outright.
    const to = (param, v) => (full ? param.setTargetAtTime(v, now, 0.015) : (param.value = v));
    if (volume) to(volume.gain, dbToGain(f.volumeDb));
    for (const e of f.effects) built.get(e.id)?.set(e.amount / 100, to, e);
    if (panner) to(panner.pan, f.pan);
    to(mute.gain, on ? 1 : 0);
  };
  return { set, ids: [...built.keys()] };
}

/** The master bus with nothing on it. `ceiling` is where the limiter holds peaks, in dB. */
export function defaultMaster() {
  return { gainDb: 0, limiter: false, ceiling: -1 };
}

/** The master bus read back from a project file. */
export function reviveMaster(saved) {
  const d = defaultMaster();
  const num = (v, lo, hi, x) => (Number.isFinite(Number(v)) && v !== null ? Math.max(lo, Math.min(hi, Number(v))) : x);
  return { gainDb: num(saved?.gainDb, -24, 24, d.gainDb), limiter: Boolean(saved?.limiter), ceiling: num(saved?.ceiling, -12, 0, d.ceiling) };
}

/**
 * Wire every track into `destination`, through the master bus (gain, then an
 * optional limiter). `buffers` are one mono AudioBuffer per track.
 *
 * Returns { sources, set(fxList), setMaster(master), chainIds }; start the
 * sources yourself. `chainIds` is each track's built effects, so live
 * playback can tell when the chain itself changed and needs rebuilding.
 */
/**
 * A view of the context that remembers every node made through it, so a
 * chain can be taken down completely: running LFOs stopped and every node
 * disconnected. Without that, each rebuild of live playback left the old
 * chain running (oscillators keep a chain alive), and quick changes piled up
 * until the window ran out of memory.
 */
function tracking(ctx, made) {
  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === "__real") return target;
      if (prop === "__track") return (node) => made.push(node);
      const v = Reflect.get(target, prop, target);
      if (typeof v !== "function") return v;
      if (typeof prop === "string" && prop.startsWith("create") && prop !== "createBuffer" && prop !== "createPeriodicWave") {
        return (...args) => {
          const node = v.apply(target, args);
          made.push(node);
          return node;
        };
      }
      return v.bind(target);
    },
  });
}

export function buildMix(realCtx, buffers, fxList, destination, { full = false, pan = true, master = defaultMaster() } = {}) {
  const made = [];
  const ctx = tracking(realCtx, made);
  // Master bus: left out entirely when it does nothing and nothing will change it.
  let bus = destination;
  const m = {};
  if (full || master.gainDb !== 0 || master.limiter) {
    m.gain = ctx.createGain();
    m.limiter = ctx.createDynamicsCompressor();
    m.gain.connect(m.limiter).connect(destination);
    bus = m.gain;
  }
  const setMaster = (mst) => {
    if (!m.gain) return;
    const now = ctx.currentTime;
    const to = (param, v) => (full ? param.setTargetAtTime(v, now, 0.015) : (param.value = v));
    to(m.gain.gain, dbToGain(mst.gainDb));
    // A limiter from the compressor: hard knee, fast, high ratio, a little under the ceiling
    // (it can overshoot slightly); off, a compressor that never acts.
    to(m.limiter.threshold, mst.limiter ? mst.ceiling - 1 : 0);
    to(m.limiter.knee, 0);
    to(m.limiter.ratio, mst.limiter ? 20 : 1);
    to(m.limiter.attack, 0.001);
    to(m.limiter.release, 0.08);
  };

  const sources = [];
  const chains = buffers.map((buf, i) => {
    const s = ctx.createBufferSource();
    s.buffer = buf;
    sources.push(s);
    return trackChain(ctx, s, bus, fxList[i], { full, pan });
  });
  const set = (list) => {
    const on = audible(list);
    chains.forEach((c, i) => c.set(list[i], on[i]));
  };
  set(fxList);
  setMaster(master);
  /** Stop and disconnect everything this mix made. */
  const dispose = () => {
    for (const n of made) {
      try {
        n.stop?.();
      } catch {
        // Never started, or already stopped.
      }
      try {
        n.disconnect();
      } catch {
        // Already disconnected.
      }
    }
    made.length = 0;
  };
  return { sources, set, setMaster, dispose, chainIds: chains.map((c) => c.ids) };
}
