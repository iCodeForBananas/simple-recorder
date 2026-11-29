// PortAudio, built with ASIO, through koffi. Just the calls the recorder
// needs: list devices, check a format, and open an input stream to read from.
//
// The DLL is PortAudio's ASIO-enabled Windows build (from the sounddevice
// project's portaudio-binaries). Loaded once per thread that uses it.

const path = require("node:path");
const koffi = require("koffi");

const paFloat32 = 0x00000001;
const paASIO = 3;
const paInputOverflowed = -9981;

function dllPath() {
  // Packaged: native/ is unpacked next to app.asar.
  const dir = __dirname.replace(/app\.asar(?!\.unpacked)/, "app.asar.unpacked");
  return path.join(dir, "native", "portaudio-asio.dll");
}

let lib = null;

function load() {
  if (lib) return lib;
  const dll = koffi.load(dllPath());

  const PaDeviceInfo = koffi.struct("PaDeviceInfo", {
    structVersion: "int",
    name: "const char *",
    hostApi: "int",
    maxInputChannels: "int",
    maxOutputChannels: "int",
    defaultLowInputLatency: "double",
    defaultLowOutputLatency: "double",
    defaultHighInputLatency: "double",
    defaultHighOutputLatency: "double",
    defaultSampleRate: "double",
  });
  const PaHostApiInfo = koffi.struct("PaHostApiInfo", {
    structVersion: "int",
    type: "int",
    name: "const char *",
    deviceCount: "int",
    defaultInputDevice: "int",
    defaultOutputDevice: "int",
  });
  // Registered by name for the signatures below.
  koffi.struct("PaStreamParameters", {
    device: "int",
    channelCount: "int",
    sampleFormat: "unsigned long",
    suggestedLatency: "double",
    hostApiSpecificStreamInfo: "void *",
  });
  koffi.opaque("PaStream");

  lib = {
    PaDeviceInfo,
    PaHostApiInfo,
    Pa_Initialize: dll.func("int Pa_Initialize()"),
    Pa_Terminate: dll.func("int Pa_Terminate()"),
    Pa_GetErrorText: dll.func("const char *Pa_GetErrorText(int)"),
    Pa_GetDeviceCount: dll.func("int Pa_GetDeviceCount()"),
    // Returned as pointers and read with koffi.decode.
    Pa_GetDeviceInfo: dll.func("const void *Pa_GetDeviceInfo(int)"),
    Pa_GetHostApiInfo: dll.func("const void *Pa_GetHostApiInfo(int)"),
    Pa_IsFormatSupported: dll.func("int Pa_IsFormatSupported(const PaStreamParameters *in, const PaStreamParameters *out, double rate)"),
    Pa_OpenStream: dll.func(
      "int Pa_OpenStream(_Out_ PaStream **stream, const PaStreamParameters *in, const PaStreamParameters *out, double rate, unsigned long frames, unsigned long flags, void *callback, void *user)",
    ),
    Pa_StartStream: dll.func("int Pa_StartStream(PaStream *stream)"),
    Pa_StopStream: dll.func("int Pa_StopStream(PaStream *stream)"),
    Pa_AbortStream: dll.func("int Pa_AbortStream(PaStream *stream)"),
    Pa_CloseStream: dll.func("int Pa_CloseStream(PaStream *stream)"),
    Pa_ReadStream: dll.func("int Pa_ReadStream(PaStream *stream, _Out_ float *buffer, unsigned long frames)"),
    Pa_GetStreamInfo: dll.func("const void *Pa_GetStreamInfo(PaStream *stream)"),
    PaStreamInfo: koffi.struct("PaStreamInfo", { structVersion: "int", inputLatency: "double", outputLatency: "double", sampleRate: "double" }),
  };
  return lib;
}

function check(err, what) {
  if (err < 0 && err !== paInputOverflowed) throw new Error(`${what}: ${load().Pa_GetErrorText(err)}`);
  return err;
}

const RATES = [44100, 48000, 88200, 96000, 176400, 192000];

/**
 * ASIO input devices with the sample rates each accepts. PortAudio is
 * initialised and terminated around the scan, so the list is current.
 */
function listAsioInputs() {
  const pa = load();
  check(pa.Pa_Initialize(), "Pa_Initialize");
  try {
    const out = [];
    const n = pa.Pa_GetDeviceCount();
    for (let i = 0; i < n; i++) {
      const dp = pa.Pa_GetDeviceInfo(i);
      if (!dp) continue;
      const d = koffi.decode(dp, pa.PaDeviceInfo);
      if (d.maxInputChannels < 1) continue;
      const hp = pa.Pa_GetHostApiInfo(d.hostApi);
      const host = hp && koffi.decode(hp, pa.PaHostApiInfo);
      if (!host || host.type !== paASIO) continue;
      const channels = Math.min(2, d.maxInputChannels);
      const params = { device: i, channelCount: channels, sampleFormat: paFloat32, suggestedLatency: d.defaultLowInputLatency, hostApiSpecificStreamInfo: null };
      const rates = RATES.filter((r) => pa.Pa_IsFormatSupported(params, null, r) === 0);
      out.push({ index: i, name: d.name, maxInputChannels: d.maxInputChannels, defaultSampleRate: d.defaultSampleRate, rates });
    }
    return out;
  } finally {
    pa.Pa_Terminate();
  }
}

module.exports = { load, check, listAsioInputs, paFloat32, paInputOverflowed };
