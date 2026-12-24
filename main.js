// The Recorder's main process: the window, and everything that touches the
// disk. The window captures audio and encodes it; this writes it.
//
// A take streams to disk as it records. Each block comes with a fresh WAV
// header (built in the window by wav.js) that is written over the front of
// the file, so if the app or the machine dies mid-take, what was recorded up
// to then is still a playable file.

const { app, BrowserWindow, dialog, ipcMain, Menu, session, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { Worker } = require("node:worker_threads");

// Settings (devices, folder, loop) live in the profile folder, which is named
// after the app. Keep the one the app had before it was renamed Simple
// Recorder, so nothing is lost.
// (A profile given on the command line, --user-data-dir, still wins.)
if (!app.commandLine.hasSwitch("user-data-dir")) app.setPath("userData", path.join(app.getPath("appData"), "Recorder"));

/** Open take files, by id. */
const open = new Map();
let nextId = 1;

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 600,
    title: "Simple Recorder",
    icon: path.join(__dirname, "assets", "icon.png"),
    backgroundColor: "#171b22",
    autoHideMenuBar: true,
    // Frameless: no Windows title bar. The app's own header is the bar you
    // drag the window by, and Windows' minimise, maximise and close buttons
    // are drawn into its top-right corner, so snap layouts still work.
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#00000000", symbolColor: "#e7eaf0", height: 44 },
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep recording at full speed when the window is minimised or behind another.
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));

  // If the window's page ever crashes, load it again rather than leave a blank window.
  win.webContents.on("render-process-gone", (_e, details) => {
    console.error("Window crashed:", details.reason);
    if (details.reason !== "clean-exit" && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && win.reload(), 500);
  });

  // Closing the window mid-take: finish the files properly first.
  win.on("close", (e) => {
    if (open.size === 0) return;
    const choice = dialog.showMessageBoxSync(win, {
      type: "warning",
      buttons: ["Keep recording", "Stop and quit"],
      defaultId: 0,
      cancelId: 0,
      message: "A take is still recording.",
      detail: "Stop and quit saves what's been recorded so far.",
    });
    if (choice === 0) e.preventDefault();
    else for (const id of [...open.keys()]) closeFile(id);
  });
}

// ---------- ASIO ----------
//
// Chromium can't open ASIO drivers, so ASIO input is read through PortAudio
// on the audio thread (asio-worker.js) and passed to the window block by
// block. The window meters and records those blocks just as it does its own.
//
// Nothing here calls PortAudio itself: an ASIO driver can block for seconds
// (while it loads, or while the interface changes sample rate), and on this
// thread that would freeze the whole app. This only sends the audio thread
// commands, with time limits, so the window always stays responsive.

const ASIO_FRAMES = 1024;
const ASIO_TIMEOUT_MS = 15000;

let engine = null; // { worker, stopFlag, pending: Map, streaming: boolean, closed: Promise | null, sender }
let nextRequest = 1;

function getEngine() {
  if (engine) return engine;
  const stopFlag = new SharedArrayBuffer(4);
  // Packaged, the audio thread and its native pieces live outside app.asar (see asarUnpack).
  const dir = __dirname.replace(/app\.asar(?!\.unpacked)/, "app.asar.unpacked");
  const worker = new Worker(path.join(dir, "asio-worker.js"), { workerData: { stopFlag } });
  const e = { worker, stopFlag, pending: new Map(), streaming: false, closed: null, markClosed: null, sender: null };
  worker.on("message", (m) => {
    if (m.id !== undefined) {
      const p = e.pending.get(m.id);
      e.pending.delete(m.id);
      if (m.error) p?.reject(new Error(m.error));
      else p?.resolve(m.result);
    } else if (m.type === "block") {
      if (alive(e.sender)) e.sender.send("asio:block", m.l, m.r);
    } else if (m.type === "error") {
      if (alive(e.sender)) e.sender.send("asio:error", m.message);
    } else if (m.type === "closed") {
      e.streaming = false;
      e.markClosed?.();
    }
  });
  const fail = (err) => {
    for (const p of e.pending.values()) p.reject(err);
    e.pending.clear();
    e.streaming = false;
    e.markClosed?.();
    if (engine === e) engine = null;
  };
  worker.on("error", fail);
  worker.on("exit", () => fail(new Error("The audio thread stopped.")));
  engine = e;
  return e;
}

/** A window's page that can take messages: not closed, not crashed. */
function alive(sender) {
  return Boolean(sender) && !sender.isDestroyed() && !sender.isCrashed();
}

/** Send the audio thread a command and wait for its answer, within a time limit. */
function request(msg) {
  const e = getEngine();
  const id = nextRequest++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      e.pending.delete(id);
      // The driver is stuck. Leave that thread to it and start a fresh one next time.
      if (engine === e) engine = null;
      e.worker.terminate().catch(() => {});
      reject(new Error("The ASIO driver isn't responding. Unplug and replug the interface, or pick another input."));
    }, ASIO_TIMEOUT_MS);
    e.pending.set(id, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    e.worker.postMessage({ id, ...msg });
  });
}

async function stopAsio() {
  const e = engine;
  if (!e || !e.streaming) return;
  Atomics.store(new Int32Array(e.stopFlag), 0, 1);
  await Promise.race([e.closed, new Promise((r) => setTimeout(r, 2000))]);
}

async function startAsio(sender, { name, rate }) {
  await stopAsio();
  const e = getEngine();
  e.sender = sender;
  e.closed = new Promise((r) => (e.markClosed = r));
  e.streaming = true;
  try {
    return await request({ cmd: "open", name, rate, frames: ASIO_FRAMES });
  } catch (err) {
    e.streaming = false;
    e.markClosed?.();
    throw err;
  }
}

// Requests from the window run one at a time, in order.
let asioQueue = Promise.resolve();
function serial(fn) {
  const run = asioQueue.then(fn);
  asioQueue = run.catch(() => {});
  return run;
}

function uniquePath(folder, base, ext = ".wav") {
  let candidate = path.join(folder, `${base}${ext}`);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(folder, `${base} (${n})${ext}`);
  return candidate;
}

/** Encode to MP3 on a worker thread (mp3-worker.mjs): { channels, rate, kbps } → bytes. */
function encodeMp3(job) {
  const dir = __dirname.replace(/app\.asar(?!\.unpacked)/, "app.asar.unpacked");
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(dir, "mp3-worker.mjs"), { workerData: job });
    w.once("message", (m) => (m.error ? reject(new Error(m.error)) : resolve(m.bytes)));
    w.once("error", reject);
    w.once("exit", (code) => code !== 0 && reject(new Error(`MP3 encoder stopped (${code})`)));
  });
}

function closeFile(id) {
  const f = open.get(id);
  if (!f) return null;
  fs.closeSync(f.fd);
  open.delete(id);
  return f.path;
}

function defaultFolder() {
  return path.join(app.getPath("music"), "Recordings");
}

/** Read the start of a file, enough for its WAV header. */
function readHead(file) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } finally {
    fs.closeSync(fd);
  }
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);

  // The only thing this app asks for is the audio inputs.
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => callback(permission === "media"));
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === "media");

  ipcMain.handle("folder:default", () => defaultFolder());

  // Scanning needs PortAudio to itself, so an open stream is stopped first; the window reopens it after.
  ipcMain.handle("asio:list", () =>
    serial(async () => {
      await stopAsio();
      const list = await request({ cmd: "list" });
      return list.map(({ name, rates, defaultSampleRate, maxInputChannels }) => ({ name, rates, defaultSampleRate, maxInputChannels }));
    }),
  );
  ipcMain.handle("asio:open", (e, opts) => serial(() => startAsio(e.sender, opts)));
  ipcMain.handle("asio:close", () => serial(() => stopAsio()));

  ipcMain.handle("folder:choose", async (e, current) => {
    const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: "Save recordings to",
      defaultPath: current || defaultFolder(),
      properties: ["openDirectory", "createDirectory"],
    });
    return res.canceled ? null : res.filePaths[0];
  });

  ipcMain.handle("folder:open", async (_e, folder) => {
    fs.mkdirSync(folder, { recursive: true });
    await shell.openPath(folder);
  });

  // files: [{ suffix, header }] — one entry for a stereo take, two for split.
  // `header` is the empty file's WAV header; samples go after it.
  ipcMain.handle("take:start", (_e, { folder, baseName, files }) => {
    fs.mkdirSync(folder, { recursive: true });
    return files.map(({ suffix, header }) => {
      const filePath = uniquePath(folder, suffix ? `${baseName} - ${suffix}` : baseName);
      const fd = fs.openSync(filePath, "wx");
      fs.writeSync(fd, header, 0, header.length, 0);
      const id = nextId++;
      open.set(id, { fd, path: filePath, position: header.length });
      return { id, path: filePath };
    });
  });

  // Blocks arrive in order on one channel, so each goes on the end, and its
  // header (now counting this block) over the front.
  ipcMain.on("take:write", (_e, id, bytes, header) => {
    const f = open.get(id);
    if (!f) return;
    fs.writeSync(f.fd, bytes, 0, bytes.length, f.position);
    f.position += bytes.length;
    fs.writeSync(f.fd, header, 0, header.length, 0);
  });

  ipcMain.handle("take:stop", (_e, ids) => ids.map((id) => closeFile(id)).filter(Boolean));

  ipcMain.handle("takes:list", (_e, folder) => {
    let names;
    try {
      names = fs.readdirSync(folder).filter((n) => /\.(wav|mp3)$/i.test(n));
    } catch {
      return [];
    }
    const openPaths = new Set([...open.values()].map((f) => f.path));
    return names
      .map((name) => {
        const full = path.join(folder, name);
        try {
          const stat = fs.statSync(full);
          return { name, path: full, url: pathToFileURL(full).href, modified: stat.mtimeMs, size: stat.size, head: readHead(full), recording: openPaths.has(full) };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => b.modified - a.modified)
      .slice(0, 100);
  });

  ipcMain.handle("takes:rename", (_e, filePath, newBase) => {
    const target = uniquePath(path.dirname(filePath), newBase, path.extname(filePath));
    fs.renameSync(filePath, target);
    return target;
  });

  // The editor reads a whole take, and writes what it exports next to it.
  ipcMain.handle("file:read", (_e, filePath) => fs.readFileSync(filePath));

  ipcMain.handle("file:write", (_e, folder, base, bytes) => {
    fs.mkdirSync(folder, { recursive: true });
    const target = uniquePath(folder, base);
    fs.writeFileSync(target, bytes, { flag: "wx" });
    return target;
  });

  ipcMain.handle("audio:choose", async (e) => {
    const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
      title: "Add audio as new tracks",
      properties: ["openFile", "multiSelections"],
      filters: [
        { name: "Audio", extensions: ["wav", "mp3", "flac", "ogg", "m4a", "aac", "aif", "aiff"] },
        { name: "All files", extensions: ["*"] },
      ],
    });
    return res.canceled ? [] : res.filePaths;
  });

  // Saving a nudged track over itself. Only ever a track the editor added: "<take> - Track N.wav".
  ipcMain.handle("track:overwrite", (_e, filePath, bytes) => {
    if (!/ - Track \d+\.wav$/i.test(path.basename(filePath)) || !fs.existsSync(filePath)) throw new Error("Not an added track");
    fs.writeFileSync(filePath, bytes);
  });

  // A take's project: what the editor did to it, as "<take>.srproj" next to
  // the take. Written to one side and moved into place, so a crash mid-save
  // leaves the last good one.
  const projectPath = (folder, base) => path.join(folder, `${path.basename(String(base))}.srproj`);
  const writeProject = (folder, base, text) => {
    const target = projectPath(folder, base);
    const tmp = `${target}.tmp`;
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, target);
  };
  ipcMain.handle("project:read", (_e, folder, base) => {
    try {
      return fs.readFileSync(projectPath(folder, base), "utf8");
    } catch {
      return null;
    }
  });
  ipcMain.handle("project:write", (_e, folder, base, text) => writeProject(folder, base, text));
  ipcMain.on("project:write-sync", (e, folder, base, text) => {
    try {
      writeProject(folder, base, text);
      e.returnValue = "";
    } catch (err) {
      e.returnValue = String(err?.message ?? err);
    }
  });
  ipcMain.handle("project:rename", (_e, folder, from, to) => {
    const source = projectPath(folder, from);
    if (fs.existsSync(source)) fs.renameSync(source, projectPath(folder, to));
  });
  ipcMain.handle("project:trash", async (_e, folder, base) => {
    const file = projectPath(folder, base);
    if (!fs.existsSync(file)) return;
    // The tracks its history was keeping go with it.
    let ids = [];
    try {
      ids = heldIdsOf(fs.readFileSync(file, "utf8"));
    } catch {
      // Unreadable: just the project.
    }
    for (const id of ids) {
      const held = heldPath(folder, id);
      if (fs.existsSync(held)) await shell.trashItem(held);
    }
    await shell.trashItem(file);
  });

  // The history folder: a track taken away by a change that can still be
  // undone (deleted, or added and then undone) waits here, out of the takes
  // list, until it's put back or drops out of the history (then it goes to
  // the Recycle Bin).
  const HELD_ID = /^[a-z0-9-]{4,64}$/i;
  const heldIdsOf = (text) => {
    const p = JSON.parse(text);
    const ids = new Set();
    for (const st of [...(Array.isArray(p?.undo) ? p.undo : []), ...(Array.isArray(p?.redo) ? p.redo : [])])
      for (const t of Array.isArray(st?.tracks) ? st.tracks : []) if (typeof t?.held === "string" && HELD_ID.test(t.held)) ids.add(t.held);
    return [...ids];
  };
  const heldPath = (folder, id) => {
    if (!HELD_ID.test(String(id))) throw new Error("Not a history id");
    return path.join(folder, ".simple-recorder-history", `${id}.wav`);
  };
  const isTrackFile = (file) => / - Track \d+\.wav$/i.test(path.basename(file));
  ipcMain.handle("history:hold", (_e, folder, file, id) => {
    if (!isTrackFile(file) || path.resolve(path.dirname(file)) !== path.resolve(folder)) throw new Error("Not an added track");
    const target = heldPath(folder, id);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(file, target);
  });
  ipcMain.handle("history:unhold", (_e, folder, id, base) => {
    const target = uniquePath(folder, path.basename(String(base)));
    if (!isTrackFile(target)) throw new Error("Not an added track");
    fs.renameSync(heldPath(folder, id), target);
    return target;
  });
  ipcMain.handle("history:read", (_e, folder, id) => fs.readFileSync(heldPath(folder, id)));
  ipcMain.handle("history:drop", async (_e, folder, id) => {
    const file = heldPath(folder, id);
    if (fs.existsSync(file)) await shell.trashItem(file);
  });

  // MP3: a recorded take converted after it stops, or an export.
  ipcMain.handle("mp3:write", async (_e, { folder, base, channels, rate, kbps = 320 }) => {
    const bytes = await encodeMp3({ channels, rate, kbps });
    fs.mkdirSync(folder, { recursive: true });
    const target = uniquePath(folder, base, ".mp3");
    fs.writeFileSync(target, bytes, { flag: "wx" });
    return target;
  });

  // To the Recycle Bin, so a delete can be undone from there.
  ipcMain.handle("takes:trash", (_e, filePath) => shell.trashItem(filePath));

  ipcMain.handle("takes:show", (_e, filePath) => shell.showItemInFolder(filePath));

  createWindow();
});

app.on("window-all-closed", async () => {
  await serial(() => stopAsio());
  app.quit();
});
