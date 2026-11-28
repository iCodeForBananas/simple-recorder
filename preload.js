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
  writeFile: (folder, base, bytes) => ipcRenderer.invoke("file:write", folder, base, bytes),
});
