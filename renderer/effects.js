/**
 * Per-track effects for the editor: volume, pan, mute/solo, a 3-band EQ, a
 * compressor and reverb, built as a Web Audio graph. The same builder drives
 * live playback (an AudioContext, with parameters changed as you move a
 * control) and export (an OfflineAudioContext), so a file sounds like what
 * you heard.
 *
 * The settings maths at the top is pure and covered by effects.test.mjs; the
 * graph needs a browser.
 */

export const EQ_BANDS = [
  { key: "low", label: "Low", type: "lowshelf", frequency: 120 },
  { key: "mid", label: "Mid", type: "peaking", frequency: 1000, Q: 0.8 },
  { key: "high", label: "High", type: "highshelf", frequency: 8000 },
];

export const COMPRESSORS = {
  off: { label: "Off" },
  light: { label: "Light", threshold: -18, ratio: 2, attack: 0.01, release: 0.25, makeupDb: 3 },
  medium: { label: "Medium", threshold: -24, ratio: 4, attack: 0.005, release: 0.2, makeupDb: 6 },
  heavy: { label: "Heavy", threshold: -30, ratio: 8, attack: 0.003, release: 0.15, makeupDb: 9 },
};

/** A track's settings with nothing applied. `pan` is -1 (left) to 1 (right). */
export function defaultFx(pan = 0) {
  return { volumeDb: 0, pan, mute: false, solo: false, eq: { low: 0, mid: 0, high: 0 }, comp: "off", reverb: 0 };
}

/**
 * Starting pans: a stereo take keeps Input 1 left and Input 2 right, as it
 * was recorded; inputs recorded as separate files start in the middle.
 */
export function defaultFxFor(laneCount, fromSeparateFiles) {
  if (laneCount === 2 && !fromSeparateFiles) return [defaultFx(-1), defaultFx(1)];
  return Array.from({ length: laneCount }, () => defaultFx(0));
}

export const dbToGain = (db) => Math.pow(10, db / 20);

/** Whether each stage does anything, so export can leave out the ones that don't and stay bit-exact. */
export function activeStages(fx) {
  return {
    volume: fx.volumeDb !== 0,
    eq: EQ_BANDS.some((b) => fx.eq[b.key] !== 0),
    comp: fx.comp !== "off",
    reverb: fx.reverb > 0,
  };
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

/** A reverb tail: stereo decaying noise, the same every time so exports are repeatable. */
function impulse(ctx, seconds = 2.2, decay = 3) {
  const len = Math.round(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, len, ctx.sampleRate);
  let seed = 0x9e3779b9;
  const rand = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return ((seed >>> 0) / 4294967296) * 2 - 1;
  };
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    for (let i = 0; i < len; i++) d[i] = rand() * Math.pow(1 - i / len, decay);
  }
  return buf;
}

/**
 * Build one track's chain from `input` into `out`, plus a send into the
 * shared reverb bus. With `full`, every stage exists even when it does
 * nothing, so live playback can change any of them; without it, stages that
 * do nothing are left out (so an untouched track exports bit-exact).
 *
 *   input → volume → EQ low/mid/high → compressor → makeup ─┬→ pan → mute → out
 *                                                            └→ send → mute → reverb bus
 *
 * Returns { set(fx, audible) } to update it.
 */
function trackChain(ctx, input, out, reverbBus, fx, { full, pan }) {
  const stages = full ? { volume: true, eq: true, comp: true, reverb: true } : activeStages(fx);
  const nodes = {};
  let node = input;
  if (stages.volume) {
    nodes.volume = ctx.createGain();
    node = node.connect(nodes.volume);
  }
  if (stages.eq) {
    nodes.eq = EQ_BANDS.map((b) => {
      const f = ctx.createBiquadFilter();
      f.type = b.type;
      f.frequency.value = b.frequency;
      if (b.Q) f.Q.value = b.Q;
      return f;
    });
    for (const f of nodes.eq) node = node.connect(f);
  }
  if (stages.comp) {
    nodes.comp = ctx.createDynamicsCompressor();
    nodes.makeup = ctx.createGain();
    node = node.connect(nodes.comp).connect(nodes.makeup);
  }
  const pre = node;

  // Dry path.
  if (pan) {
    nodes.pan = ctx.createStereoPanner();
    node = node.connect(nodes.pan);
  }
  nodes.mute = ctx.createGain();
  node.connect(nodes.mute).connect(out);

  // Reverb send: taken before the pan (the room is stereo, not panned with the voice), muted with the track.
  if (stages.reverb && reverbBus) {
    nodes.send = ctx.createGain();
    nodes.sendMute = ctx.createGain();
    pre.connect(nodes.send).connect(nodes.sendMute).connect(reverbBus);
  }

  const set = (f, on) => {
    const now = ctx.currentTime;
    // Live, glide over 15 ms so a moving control doesn't click; offline, set outright.
    const to = (param, v) => (full ? param.setTargetAtTime(v, now, 0.015) : (param.value = v));
    if (nodes.volume) to(nodes.volume.gain, dbToGain(f.volumeDb));
    if (nodes.eq) EQ_BANDS.forEach((b, i) => to(nodes.eq[i].gain, f.eq[b.key]));
    if (nodes.comp) {
      const c = COMPRESSORS[f.comp] ?? COMPRESSORS.off;
      const off = !c.ratio;
      // Off, live: a compressor that never acts.
      to(nodes.comp.threshold, off ? 0 : c.threshold);
      to(nodes.comp.ratio, off ? 1 : c.ratio);
      to(nodes.comp.knee, off ? 0 : 6);
      to(nodes.comp.attack, off ? 0.003 : c.attack);
      to(nodes.comp.release, off ? 0.25 : c.release);
      to(nodes.makeup.gain, off ? 1 : dbToGain(c.makeupDb));
    }
    if (nodes.send) to(nodes.send.gain, (f.reverb / 100) * 0.6);
    if (nodes.pan) to(nodes.pan.pan, f.pan);
    to(nodes.mute.gain, on ? 1 : 0);
    if (nodes.sendMute) to(nodes.sendMute.gain, on ? 1 : 0);
  };
  return { set };
}

/** The master bus with nothing on it. `ceiling` is where the limiter holds peaks, in dB. */
export function defaultMaster() {
  return { gainDb: 0, limiter: false, ceiling: -1 };
}

/**
 * Wire every track into `destination`, through the master bus (gain, then an
 * optional limiter). `buffers` are one mono AudioBuffer per track.
 *
 * Returns { sources, set(fxList), setMaster(master) }; start the sources yourself.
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

  const anyReverb = full || fxList.some((f) => f.reverb > 0);
  let reverbBus = null;
  if (anyReverb) {
    reverbBus = ctx.createGain();
    const conv = ctx.createConvolver();
    conv.buffer = impulse(ctx);
    reverbBus.connect(conv).connect(bus);
  }
  const sources = [];
  const chains = buffers.map((buf, i) => {
    const s = ctx.createBufferSource();
    s.buffer = buf;
    sources.push(s);
    return trackChain(ctx, s, bus, reverbBus, fxList[i], { full, pan });
  });
  const set = (list) => {
    const on = audible(list);
    chains.forEach((c, i) => c.set(list[i], on[i]));
  };
  set(fxList);
  setMaster(master);
  return { sources, set, setMaster };
}
