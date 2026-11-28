# Recorder

A Windows app that records the two inputs of a Focusrite Scarlett 2i2 (or any
audio interface) to WAV files, and does nothing else.

- Finds the Scarlett on its own and shows a level meter and clip light per input.
- Big record button, or the space bar.
- Both inputs to one stereo WAV (Input 1 left, Input 2 right), or a mono WAV
  each; 16-bit, 24-bit or 32-bit float, at the interface's sample rate.
- Writes straight to `Music\Recordings` (changeable) while it records, so a
  take of any length uses no memory, and a crash keeps what was recorded.
- Takes are listed with a player, rename, Edit, Show in folder, and Delete (to
  the Recycle Bin).
- Record from one device, play back on another: playback defaults to the
  system default output, whatever you record from.

## Editor

Edit on a take opens its inputs as waveforms, one lane each, on one timeline
(a take recorded as separate files opens as one, so both stay in sync).

- Click to place the playhead, drag to select, Shift+click to extend. Scroll to
  move along, Ctrl+scroll (or + and −) to zoom.
- Space plays, or plays the selection. Delete cuts the selection, C crops to
  it, S splits at the playhead into parts. Ctrl+Z / Ctrl+Y undo and redo.
- Export writes new WAVs next to the take, never changing it: one file, a file
  per part, and/or a file per input, as 32-bit float unless you pick otherwise. Cuts get a 4 ms fade each side so they
  don't click.

A take is loaded whole into memory to edit, which is fine for songs; an
hour-long take needs a few GB.

## Run and build

```
npm install
npm start          # run from source
npm run dist       # dist/Recorder Setup 1.0.0.exe and dist/Recorder-portable-1.0.0.exe
```

The setup installs per user (no admin) with Start menu and desktop shortcuts.
The builds aren't code-signed, so Windows SmartScreen asks once: More info,
then Run anyway.

## How it works

Electron. The window (`renderer/`) captures audio with getUserMedia, with echo
cancellation, noise suppression and auto gain off (left on, Chromium folds the
interface down to one processed channel). An AudioWorklet hands back raw float
samples in blocks, `renderer/wav.js` encodes them, and the main process
(`main.js`) appends them to the file and rewrites the WAV header each block.

Audio goes through Windows' shared-mode driver, so the sample rate is whatever
Windows has the Scarlett set to (Sound settings, or Focusrite Control).

`wav.test.mjs` and `edit.test.mjs` run as part of the repo's `npm test`.
