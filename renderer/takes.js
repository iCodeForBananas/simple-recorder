/**
 * Group the files in the recordings folder into takes. Inputs recorded as
 * separate files ("Song 2026-11-28 14-05-09 - Input 1.wav" and "… - Input
 * 2.wav") are one take with several files; anything else is a take of one.
 * The files stay separate on disk; this only decides how they're listed.
 *
 * Pure; covered by takes.test.mjs.
 */

const INPUT_FILE = /^(.*) - Input (\d+)\.wav$/i;

/** @param {{ name: string, modified: number }[]} files newest first */
export function groupTakes(files) {
  const groups = new Map();
  const out = [];
  for (const f of files) {
    const m = f.name.match(INPUT_FILE);
    if (!m) {
      out.push({ base: f.name.replace(/\.wav$/i, ""), files: [f], inputs: null });
      continue;
    }
    const key = m[1].toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { base: m[1], files: [], inputs: [] };
      groups.set(key, g);
      out.push(g);
    }
    g.files.push(f);
    g.inputs.push(Number(m[2]));
  }
  for (const g of out) {
    if (!g.inputs) continue;
    // Input 1 first.
    const order = g.files.map((f, i) => [g.inputs[i], f]).sort((a, b) => a[0] - b[0]);
    g.files = order.map(([, f]) => f);
    g.inputs = order.map(([n]) => n);
    // A lone "- Input 2.wav" (its partner deleted) is just a take, named as it is.
    if (g.files.length === 1) {
      g.base = g.files[0].name.replace(/\.wav$/i, "");
      g.inputs = null;
    }
  }
  return out;
}

/** The new file name (without .wav) for each file of a take renamed to `base`. */
export function renamedFiles(take, base) {
  return take.inputs ? take.inputs.map((n) => `${base} - Input ${n}`) : [base];
}
