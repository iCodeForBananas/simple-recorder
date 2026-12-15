// What the window is allowed to ask of the main process. Nothing else from
// Node is reachable from the page.

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("recorder", {
  defaultFolder: () => ipcRenderer.invoke("folder:default"),
  chooseFolder: (current) => ipcRenderer.invoke("folder:choose", current),
  openFolder: (folder) => ipcRenderer.invoke("folder:open", folder),
  startTake: (opts) => ipcRenderer.invoke("take:start", opts),
  write: (id, bytes, header) => ipcRenderer.send("take:write", id, bytes, header),
  stopTake: (ids) => ipcRenderer.invoke("take:stop", ids),
  listTakes: (folder) => ipcRenderer.invoke("takes:list", folder),
  renameTake: (path, newBase) => ipcRenderer.invoke("takes:rename", path, newBase),
  trashTake: (path) => ipcRenderer.invoke("takes:trash", path),
  showTake: (path) => ipcRenderer.invoke("takes:show", path),
  readFile: (path) => ipcRenderer.invoke("file:read", path),
  chooseAudio: () => ipcRenderer.invoke("audio:choose"),
  writeMp3: (job) => ipcRenderer.invoke("mp3:write", job),
  overwriteTrack: (path, bytes) => ipcRenderer.invoke("track:overwrite", path, bytes),
  writeFile: (folder, base, bytes) => ipcRenderer.invoke("file:write", folder, base, bytes),
  readProject: (folder, base) => ipcRenderer.invoke("project:read", folder, base),
  writeProject: (folder, base, text) => ipcRenderer.invoke("project:write", folder, base, text),
  /** Waits for the write: for saving as the window closes. */
  writeProjectSync: (folder, base, text) => {
    const err = ipcRenderer.sendSync("project:write-sync", folder, base, text);
    if (err) throw new Error(err);
  },
  renameProject: (folder, from, to) => ipcRenderer.invoke("project:rename", folder, from, to),
  holdTrack: (folder, path, id) => ipcRenderer.invoke("history:hold", folder, path, id),
  unholdTrack: (folder, id, base) => ipcRenderer.invoke("history:unhold", folder, id, base),
  readHeld: (folder, id) => ipcRenderer.invoke("history:read", folder, id),
  dropHeld: (folder, id) => ipcRenderer.invoke("history:drop", folder, id),
  trashProject: (folder, base) => ipcRenderer.invoke("project:trash", folder, base),
  asioList: () => ipcRenderer.invoke("asio:list"),
  asioOpen: (opts) => ipcRenderer.invoke("asio:open", opts),
  asioClose: () => ipcRenderer.invoke("asio:close"),
  /** One listener at a time: replaces the last. */
  onAsioBlock: (fn) => {
    ipcRenderer.removeAllListeners("asio:block");
    ipcRenderer.on("asio:block", (_e, l, r) => fn(l, r));
  },
  onAsioError: (fn) => {
    ipcRenderer.removeAllListeners("asio:error");
    ipcRenderer.on("asio:error", (_e, message) => fn(message));
  },
});
