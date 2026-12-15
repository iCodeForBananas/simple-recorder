import { describe, expect, it } from "vitest";
import { NAMES, funnyName, nameOf } from "./renderer/names.js";

describe("funny take names", () => {
  it("are single words of 5 to 10 letters, all different", () => {
    expect(NAMES.length).toBeGreaterThan(2000);
    for (const n of NAMES) expect(n).toMatch(/^[A-Z][a-z]+[A-Z][a-z]+$/);
    for (const n of NAMES) expect(n.length).toBeGreaterThanOrEqual(5);
    for (const n of NAMES) expect(n.length).toBeLessThanOrEqual(10);
    expect(new Set(NAMES).size).toBe(NAMES.length);
  });

  it("picks one at random", () => {
    expect(funnyName([], () => 0)).toBe(NAMES[0]);
    expect(funnyName([], () => 0.9999999)).toBe(NAMES[NAMES.length - 1]);
  });

  it("skips names already in the folder, whatever their case", () => {
    expect(funnyName([NAMES[0].toLowerCase()], () => 0)).toBe(NAMES[1]);
  });

  it("still gives a name when every one is taken", () => {
    expect(NAMES).toContain(funnyName(NAMES, () => 0.5));
  });

  it("reads the name back off a take", () => {
    expect(nameOf(`${NAMES[3]} Recording 2026-12-12 20-45-03`)).toBe(NAMES[3]);
    expect(nameOf("Recording 2026-12-12 20-45-03")).toBeNull();
  });
});
