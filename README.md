<p align="center"><img src="assets/banner.png" alt="Simple Recorder" width="100%"></p>

<p align="center"><a href="https://github.com/iCodeForBananas/simple-recorder/releases/latest"><img src="assets/download.png" alt="Download for Windows" width="340"></a></p>

# Simple Recorder

A Windows app that records the two inputs of a Focusrite Scarlett 2i2 (or any
audio interface) to WAV files, and does nothing else.

- Finds the Scarlett on its own and shows a level meter and clip light per input.
- Big record button, or the space bar.
- Both inputs to one stereo file (Input 1 left, Input 2 right), or a mono file
  each; WAV 16-bit, 24-bit or 32-bit float at the interface's sample rate, or
  MP3 320 kbps (recorded as WAV, converted when it stops; the WAV goes to the
  Recycle Bin). The editor exports MP3 too (`mp3-worker.mjs`, LAME via
  @breezystack/lamejs, LGPL-3.0).
- Writes straight to `Music\Recordings` (changeable) while it records, so a
  take of any length uses no memory, and a crash keeps what was recorded.
- Each take's name starts with a random funny animal name (WobblyYak, SoggyOtter), one no
  other take in the folder has, so takes are easy to tell apart.
- Takes are listed with a player, rename, Edit, Show in folder, and Delete (to
  the Recycle Bin), plus Delete all in the header, after a confirmation. Inputs recorded as separate files are listed as one take:
  one name, one player that plays them together in sync, one Edit, one
  Delete. The files stay separate on disk. The player plays every input in
  the middle, in both ears: a stereo take's two inputs are added together
  rather than played hard left and right.
- Pressing Record stops any take that's playing, and takes don't play while
  one records.
- Record from one device, play back on another: playback defaults to the
  system default output, whatever you record from, with its own volume
  (it changes what you hear, never what's recorded or exported). Windows'
  volume slider only controls Windows' default device, and an interface
  recording through ASIO may ignore it.

## Editor

Edit on a take opens its inputs as waveforms, one lane each, on one timeline
(a take recorded as separate files opens as one, so both stay in sync).

- An edit is a project that saves itself. Cuts, each track's segments,
  volume, pan, mute, solo and effects, the master gain and limiter, the
  export choices, and where the playhead, selection and zoom were are kept in
  `<take>.srproj` next to the take (`renderer/project.js`), written a moment
  after each change and again when you leave the editor or close the app.
  Edit on the take opens it as you left it. Renaming or deleting the take
  takes its project along. The recording itself is never changed.
- Every change can be undone (Ctrl+Z, Ctrl+Y to redo), up to the last 100,
  and the history is saved with the project, so undo still works after the
  app is closed. That's cuts, splits, moving and deleting segments, every
  mixer and master setting (dragging one slider is one change), effects and
  presets, and adding, recording or deleting a track. A deleted track's file
  waits in a `.simple-recorder-history` folder next to the takes until it's
  brought back or drops out of the last 100 changes, then goes to the
  Recycle Bin.
- A track recorded in the editor is written to its file as it records, like
  a take, so if the app or the machine stops mid-take it opens with the
  track there, placed about where the recording started.
- Click to place the playhead, drag to select, Shift+click to extend. Scroll to
  move along, Ctrl+scroll (or + and −) to zoom.
- Space plays, or plays the selection. Loop (L, or the Loop button on any take)
  starts again from the beginning at the end, or goes round the selection. Delete cuts the selection, C crops to
  it. Every track is made of segments: click one to select it, S splits the selected track (or every track) at
  the playhead, Delete removes the selected segment (leaving silence), and its title bar drags it somewhere
  else. Ctrl+Z / Ctrl+Y undo and redo all of it. Play on picks the playback device here too.
- Add tracks to a take. Record one (pick Input 1 or 2, press Record): the
  take plays from the playhead and the input is recorded in time with it,
  corrected for the output's and the input's latency (ASIO reports its own). Or add
  an audio file (WAV, MP3, FLAC, …; a stereo file comes in as one stereo track), placed at
  the playhead; one longer than the take makes the take longer. Added tracks
  are saved next to the take as "<take> - Track N.wav", listed and played
  with it, and can be deleted (to the Recycle Bin).
- An added track is a clip you can place and loop. Drag its title bar on the
  timeline to move it (it snaps to the playhead, the take's start and end, the
  selection and other clips' edges; hold Alt to place it freely), and drag its
  right edge to loop it more or fewer times. Or set its start in seconds,
  nudge it 10 ms (Shift: 1 ms), move it to the playhead, type how many times
  it loops, or Fill to end. The clip (its own audio, start and loop count) is
  kept in extra chunks inside the track's WAV, so it can be moved again later
  while other programs still play the file as heard.
- Each track has volume, pan (both start in the middle), mute and solo, and
  an Effects accordion: add effects one at a time, each with a wide 0 to 100
  slider, or start from a preset chain (lead vocal, backing vocals, rap
  vocal, acoustic and electric guitar, bass, guitar to bass, piano, lo-fi,
  ambient, big and wide, and singer-songwriter chains: Hayd-style intimate
  guitar and breathy vocal, Ed Sheeran-style bright strum, loop pedal guitar
  and doubled vocal, warm fingerstyle, big ballad vocal). The effects:
  - EQ & tone: equalizer (bass 100 Hz, mid 800 Hz, high 3.5 kHz, treble
    10 kHz, each ±12 dB, with its curve drawn as you move them), low cut, high
    cut, clean up mud, acoustic body, warmth, presence, brightness, string
    sparkle, air
  - Dynamics: compressor, parallel compression, limiter, noise gate, de-esser
  - Drive & color: tape, saturation, overdrive, distortion, bitcrusher, telephone
  - Pitch: octave down (an octave-lower copy blended in; at 100 only that,
    which with the "guitar to bass" preset makes a guitar track a bass part.
    It runs 15 to 40 ms behind, and is cleanest on single notes; chords
    blur), and pitch shift (any interval, a semitone at a time, up to two
    octaves up or down, with the interval named: "+7 · 5th")
  - Modulation: chorus, flanger, phaser, vibrato, tremolo, auto-pan
  - Delay: doubler, slapback, echo, dotted echo, ping-pong, tape echo
  - Reverb: room, warm chamber, plate, hall, spring, cathedral
- Export writes new WAVs next to the take, never changing it, as 32-bit float
  unless you pick otherwise: a file per track (each with its own effects; the
  default for inputs recorded separately) or one stereo mix (with pan, mute
  and solo). A track with no effects comes
  out bit for bit, and so does one whose effects are all at 0. Reverbs and
  echoes ring on past the end. Cuts get a 4 ms fade
  each side so they don't click.

### Loudness

The editor measures the stereo mix (effects and master included) the way
streaming services do, ITU-R BS.1770 / EBU R128 (`renderer/loudness.js`):
integrated LUFS against a target (Spotify −14 LUFS and −1 dBTP by default;
YouTube, Apple Music, Amazon Music, SoundCloud), true peak (4× oversampled),
the loudest 3 seconds, and the level at the playhead. Under the waveforms a
short-term loudness lane shows the song over time against the target line,
shaded where it runs louder. A sentence says what the service will do: turn
it down, turn it up, or only as far as its peaks allow.

The master bus has a gain and a limiter. Normalize sets the gain so the mix
measures at the target, turning the limiter on if peaks would pass the
ceiling. On export the limiter is a look-ahead brickwall that finds peaks 4×
oversampled, so true peaks stay at the ceiling; in live playback it's Web
Audio's compressor, which is close but can overshoot slightly. The master
applies to the stereo-mix export; a track exported on its own keeps its level.

A take is loaded whole into memory to edit, which is fine for songs; an
hour-long take needs a few GB.

Hover any control, number or heading for a short note on what it is or does.

## Run and build

```
npm install
npm start          # run from source
npm test           # the unit tests (vitest)
npm run dist       # dist/Simple Recorder Setup 1.0.0.exe and dist/Simple-Recorder-portable-1.0.0.exe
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

### ASIO

When the Focusrite USB ASIO driver is installed, the app records through it by
default, with a sample-rate picker (44.1 to 192 kHz; ASIO sets the
interface's rate, so Windows audio on the Scarlett follows it). Windows audio
devices are still in the list, under "Windows audio"; a device you pick
yourself is remembered over the default.

Chromium can't open ASIO drivers, so ASIO goes through PortAudio:
`portaudio.js` binds `native/portaudio-asio.dll` with koffi, and every
PortAudio call runs on one audio thread (`asio-worker.js`), never the main
process's thread, because a driver can block for seconds while the
interface changes sample rate. The main process only sends that thread
commands, with time limits.

`native/portaudio-asio.dll` is PortAudio's ASIO-enabled 64-bit Windows build
from the sounddevice project's portaudio-binaries (PortAudio: MIT; ASIO:
Steinberg's ASIO SDK). It's copied from the `sounddevice` 0.5.6 wheel
(`_sounddevice_data/portaudio-binaries/libportaudio64bit-asio.dll`).

### Windows audio

Through Windows' shared-mode driver the sample rate is whatever Windows has
the interface set to (Sound settings, or Focusrite Control).

`wav.test.mjs`, `edit.test.mjs`, `takes.test.mjs`, `effects.test.mjs` and
`loudness.test.mjs` run as part of the repo's `npm test`.

Playback devices can stop answering (a Bluetooth speaker asleep or
reconnected under a new id); switching to one gives up after 2 seconds and
plays on the system default instead (`renderer/output.js`).

## License

MIT: see [LICENSE](LICENSE). The pieces it bundles keep their own licenses: the
MP3 encoder (@breezystack/lamejs) is LGPL-3.0, and native/portaudio-asio.dll is
PortAudio (MIT) with ASIO support (see Windows audio above).
