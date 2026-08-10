const { contextBridge, ipcRenderer } = require("electron");

/**
 * The only bridge between the dashboard and the main process. Importing a server
 * needs a real folder path, which a sandboxed page cannot obtain from a file
 * input — so the native picker is exposed, and nothing else.
 */
contextBridge.exposeInMainWorld("craftpilot", {
  chooseFolder: () => ipcRenderer.invoke("craftpilot:choose-folder"),
});
