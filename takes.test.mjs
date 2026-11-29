import { describe, expect, it } from "vitest";
import { groupTakes, nextTrackNumber, renamedFiles } from "./renderer/takes.js";

const f = (name, modified = 0) => ({ name, modified });
const names = (t) => t.files.map((x) => x.name);

describe("groupTakes", () => {
  it("puts separately recorded inputs together, Input 1 first, in the list's order", () => {
    const takes = groupTakes([f("Song 1 - Input 2.wav", 3), f("Stereo take.wav", 2), f("Song 1 - Input 1.wav", 3), f("Older.wav", 1)]);
    expect(takes.map((t) => t.base)).toEqual(["Song 1", "Stereo take", "Older"]);
    expect(names(takes[0])).toEqual(["Song 1 - Input 1.wav", "Song 1 - Input 2.wav"]);
    expect(takes[0].inputs).toEqual([1, 2]);
    expect(takes[1].inputs).toBeNull();
    expect(takes[1].roles).toEqual([{ kind: "main", n: 0 }]);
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
    expect(t.roles).toEqual([{ kind: "main", n: 0 }]);
  });

  it("adds tracks to a stereo take, after it", () => {
    const [t] = groupTakes([f("Song - Track 4.wav"), f("Song.wav"), f("Song - Track 3.wav")]);
    expect(names(t)).toEqual(["Song.wav", "Song - Track 3.wav", "Song - Track 4.wav"]);
    expect(t.tracks).toEqual([3, 4]);
    expect(t.inputs).toBeNull();
  });

  it("adds tracks to separately recorded inputs, after them", () => {
    const [t] = groupTakes([f("Song - Track 3.wav"), f("Song - Input 2.wav"), f("Song - Input 1.wav")]);
    expect(names(t)).toEqual(["Song - Input 1.wav", "Song - Input 2.wav", "Song - Track 3.wav"]);
    expect(t.roles.map((r) => r.kind)).toEqual(["input", "input", "track"]);
  });

  it("lists MP3 takes too", () => {
    const takes = groupTakes([f("Demo.mp3"), f("Demo - Track 3.mp3")]);
    expect(takes).toHaveLength(1);
    expect(takes[0].base).toBe("Demo");
  });
});

describe("renamedFiles", () => {
  it("renames every file of a take, keeping each one's role", () => {
    const [group, single] = groupTakes([f("A - Input 1.wav"), f("A - Input 2.wav"), f("A - Track 3.wav"), f("B.wav")]);
    expect(renamedFiles(group, "Verse")).toEqual(["Verse - Input 1", "Verse - Input 2", "Verse - Track 3"]);
    expect(renamedFiles(single, "Chorus")).toEqual(["Chorus"]);
  });
});

describe("nextTrackNumber", () => {
  it("comes after the inputs and tracks, starting at 3", () => {
    const [stereo] = groupTakes([f("A.wav")]);
    expect(nextTrackNumber(stereo)).toBe(3);
    const [withTracks] = groupTakes([f("A.wav"), f("A - Track 3.wav"), f("A - Track 5.wav")]);
    expect(nextTrackNumber(withTracks)).toBe(6);
  });
});
