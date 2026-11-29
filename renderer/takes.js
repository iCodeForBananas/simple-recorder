/**
 * Group the files in the recordings folder into takes. A take is any of:
 *
 *   Song.wav                      a stereo (or mono) recording
 *   Song - Input 1.wav, … Input 2 inputs recorded as separate files
 *   Song - Track 3.wav, …         tracks added later in the editor
 *
 * Files sharing a base name are one take, listed once, played and edited
 * together; on disk they stay separate files.
 *
 * Pure; covered by takes.test.mjs.
 */

const PART_FILE = /^(.*) - (Input|Track) (\d+)\.(wav|mp3)$/i;
const AUDIO_FILE = /\.(wav|mp3)$/i;

/**
 * @param {{ name: string, modified: number }[]} files newest first
 * @returns {{ base, files, roles, inputs, tracks }[]} in the list's order;
 *   roles[i] is { kind: "main" | "input" | "track", n } for files[i];
 *   inputs/tracks are the numbers present (inputs null for a plain take).
 */
export function groupTakes(files) {
  const groups = new Map();
  const out = [];
  const groupFor = (base) => {
    const key = base.toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { base, entries: [] };
      groups.set(key, g);
      out.push(g);
    }
    return g;
  };
  for (const f of files) {
    const m = f.name.match(PART_FILE);
    if (m) groupFor(m[1]).entries.push({ file: f, kind: m[2].toLowerCase(), n: Number(m[3]) });
    else groupFor(f.name.replace(AUDIO_FILE, "")).entries.push({ file: f, kind: "main", n: 0 });
  }
  const order = { main: 0, input: 1, track: 2 };
  return out.map((g) => {
    let entries = g.entries.sort((a, b) => order[a.kind] - order[b.kind] || a.n - b.n);
    // A lone "- Input 2.wav" (its partner deleted) is just a take, named as it is.
    if (entries.length === 1 && entries[0].kind !== "main") {
      const f = entries[0].file;
      entries = [{ file: f, kind: "main", n: 0 }];
      g.base = f.name.replace(AUDIO_FILE, "");
    }
    const inputs = entries.filter((e) => e.kind === "input").map((e) => e.n);
    return {
      base: g.base,
      files: entries.map((e) => e.file),
      roles: entries.map(({ kind, n }) => ({ kind, n })),
      inputs: inputs.length ? inputs : null,
      tracks: entries.filter((e) => e.kind === "track").map((e) => e.n),
    };
  });
}

/** The new file name (without extension) for each file of a take renamed to `base`. */
export function renamedFiles(take, base) {
  return take.roles.map((r) => (r.kind === "main" ? base : `${base} - ${r.kind === "input" ? "Input" : "Track"} ${r.n}`));
}

/**
 * The number for the next track added to a take: after its inputs and
 * tracks, and never below 3 (Inputs 1 and 2 are the interface's).
 */
export function nextTrackNumber(take) {
  return Math.max(2, ...take.roles.map((r) => r.n)) + 1;
}
