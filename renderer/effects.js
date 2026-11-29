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
  lowcut: { label: "Low cut", group: "Tone", hint: "Takes out rumble and boom: up to 200 Hz at full" },
  mud: { label: "Clean up mud", group: "Tone", hint: "Cuts the boxy build-up around 300 Hz" },
  warmth: { label: "Warmth", group: "Tone", hint: "More body in the lows, softer highs" },
  presence: { label: "Presence", group: "Tone", hint: "Brings a voice or guitar forward, around 3 kHz" },
  brightness: { label: "Brightness", group: "Tone", hint: "More top end above 6 kHz" },
  air: { label: "Air", group: "Tone", hint: "A lift in the very top, above 12 kHz" },
  compressor: { label: "Compressor", group: "Dynamics", hint: "Evens out loud and quiet; more is firmer and louder" },
  saturation: { label: "Saturation", group: "Color", hint: "Tape-style drive: from warm to gritty" },
  telephone: { label: "Telephone", group: "Color", hint: "Thin, band-limited, old-radio sound" },
  tremolo: { label: "Tremolo", group: "Movement", hint: "Volume pulsing five times a second" },
  chorus: { label: "Chorus", group: "Movement", hint: "A shimmering second copy, slightly detuned" },
  doubler: { label: "Doubler", group: "Space", hint: "Sounds like two takes, spread left and right" },
  slapback: { label: "Slapback", group: "Space", hint: "One quick echo, rockabilly style", tail: 0.6 },
  echo: { label: "Echo", group: "Space", hint: "Repeating echoes that fade out", tail: 3 },
  room: { label: "Room", group: "Space", hint: "A small room around the sound", tail: 1.2 },
  plate: { label: "Plate", group: "Space", hint: "Bright, smooth studio reverb", tail: 2.2 },
  hall: { label: "Hall", group: "Space", hint: "A big hall with a long tail", tail: 3.5 },
};

/** Whole chains for a kind of track; choosing one replaces the track's effects. Amounts are 0..100. */
export const PRESETS = [
  { key: "vocal", label: "Vocal", effects: [["lowcut", 40], ["mud", 30], ["presence", 40], ["compressor", 50], ["air", 25], ["plate", 25]] },
  { key: "acoustic", label: "Acoustic guitar", effects: [["lowcut", 30], ["mud", 40], ["brightness", 30], ["compressor", 30], ["room", 25]] },
  { key: "electric", label: "Electric guitar", effects: [["lowcut", 25], ["presence", 30], ["saturation", 30], ["slapback", 25], ["room", 15]] },
  { key: "bass", label: "Bass", effects: [["compressor", 60], ["warmth", 45], ["saturation", 15]] },
  { key: "lofi", label: "Lo-fi", effects: [["telephone", 70], ["saturation", 40], ["room", 20]] },
  { key: "wide", label: "Big and wide", effects: [["doubler", 50], ["chorus", 20], ["hall", 35]] },
];

let nextEffectId = 1;
const effect = (type, amount = 50) => ({ id: nextEffectId++, type, amount: Math.max(0, Math.min(100, amount)) });

/** A track's settings with nothing applied. `pan` is -1 (left) to 1 (right). */
export function defaultFx(pan = 0) {
  return { volumeDb: 0, pan, mute: false, solo: false, effects: [] };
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
  return fx.effects.filter((e) => e.amount > 0 && EFFECTS[e.type]);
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

/** A reverb's impulse: stereo decaying noise, the same every time so exports are repeatable. */
function impulse(ctx, seconds, decay, predelay = 0, bright = false) {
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
    case "room":
    case "plate":
    case "hall": {
      const spec = { room: [1.2, 4, 0.005, false], plate: [2.2, 3, 0.01, true], hall: [3.5, 2.5, 0.03, false] }[type];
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
    for (const e of f.effects) built.get(e.id)?.set(e.amount / 100, to);
    if (panner) to(panner.pan, f.pan);
    to(mute.gain, on ? 1 : 0);
  };
  return { set, ids: [...built.keys()] };
}

/** The master bus with nothing on it. `ceiling` is where the limiter holds peaks, in dB. */
export function defaultMaster() {
  return { gainDb: 0, limiter: false, ceiling: -1 };
}

/**
 * Wire every track into `destination`, through the master bus (gain, then an
 * optional limiter). `buffers` are one mono AudioBuffer per track.
 *
 * Returns { sources, set(fxList), setMaster(master), chainIds }; start the
 * sources yourself. `chainIds` is each track's built effects, so live
 * playback can tell when the chain itself changed and needs rebuilding.
 */
export function buildMix(ctx, buffers, fxList, destination, { full = false, pan = true, master = defaultMaster() } = {}) {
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
  return { sources, set, setMaster, chainIds: chains.map((c) => c.ids) };
}
