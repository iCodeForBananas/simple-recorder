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

/** Open take files, by id. */
const open = new Map();
let nextId = 1;

function createWindow() {
  const win = new BrowserWindow({
    width: 920,
    height: 820,
    minWidth: 640,
    minHeight: 560,
    title: "Recorder",
    backgroundColor: "#16171a",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // Keep recording at full speed when the window is minimised or behind another.
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(__dirname, "renderer", "index.html"));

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

function uniquePath(folder, base) {
  let candidate = path.join(folder, `${base}.wav`);
  for (let n = 2; fs.existsSync(candidate); n++) candidate = path.join(folder, `${base} (${n}).wav`);
  return candidate;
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
      names = fs.readdirSync(folder).filter((n) => n.toLowerCase().endsWith(".wav"));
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
    const target = uniquePath(path.dirname(filePath), newBase);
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

  // To the Recycle Bin, so a delete can be undone from there.
  ipcMain.handle("takes:trash", (_e, filePath) => shell.trashItem(filePath));

  ipcMain.handle("takes:show", (_e, filePath) => shell.showItemInFolder(filePath));

  createWindow();
});

app.on("window-all-closed", () => app.quit());
