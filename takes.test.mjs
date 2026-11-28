import { describe, expect, it } from "vitest";
import { groupTakes, renamedFiles } from "./renderer/takes.js";

const f = (name, modified = 0) => ({ name, modified });

describe("groupTakes", () => {
  it("puts separately recorded inputs together, Input 1 first, in the list's order", () => {
    const takes = groupTakes([
      f("Song 1 - Input 2.wav", 3),
      f("Stereo take.wav", 2),
      f("Song 1 - Input 1.wav", 3),
      f("Older.wav", 1),
    ]);
    expect(takes.map((t) => t.base)).toEqual(["Song 1", "Stereo take", "Older"]);
    expect(takes[0].files.map((x) => x.name)).toEqual(["Song 1 - Input 1.wav", "Song 1 - Input 2.wav"]);
    expect(takes[0].inputs).toEqual([1, 2]);
    expect(takes[1].inputs).toBeNull();
  });

  it("matches names regardless of case", () => {
    const takes = groupTakes([f("Riff - input 1.wav"), f("riff - Input 2.WAV")]);
    expect(takes).toHaveLength(1);
    expect(takes[0].files).toHaveLength(2);
  });

  it("keeps exported parts as their own groups", () => {
    const takes = groupTakes([f("Song edit - Part 1 - Input 1.wav"), f("Song edit - Part 1 - Input 2.wav"), f("Song edit - Part 2 - Input 1.wav"), f("Song edit - Part 2 - Input 2.wav")]);
    expect(takes.map((t) => t.base)).toEqual(["Song edit - Part 1", "Song edit - Part 2"]);
  });

  it("treats a lone input file as an ordinary take", () => {
    const [t] = groupTakes([f("Song 1 - Input 2.wav")]);
    expect(t.base).toBe("Song 1 - Input 2");
    expect(t.inputs).toBeNull();
  });
});

describe("renamedFiles", () => {
  it("renames every input of a group, and a single take as itself", () => {
    const [group, single] = groupTakes([f("A - Input 1.wav"), f("A - Input 2.wav"), f("B.wav")]);
    expect(renamedFiles(group, "Verse")).toEqual(["Verse - Input 1", "Verse - Input 2"]);
    expect(renamedFiles(single, "Chorus")).toEqual(["Chorus"]);
  });
});
