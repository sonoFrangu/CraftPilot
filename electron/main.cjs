const { app, BrowserWindow, Menu, ipcMain, shell, dialog } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const APP_ROOT = path.resolve(__dirname, "..");
const DEV_URL = process.env.CRAFTPILOT_DEV_URL || "";
const isDev = Boolean(DEV_URL);

let mainWindow = null;
let agent = null;

const LOG_FILE = path.join(app.getPath("userData"), "craftpilot.log");
const MAX_LOG_BYTES = 512 * 1024;

/**
 * A packaged app has no terminal, so without this a crash leaves nothing behind
 * to look at. Keeps one truncating file rather than growing without bound.
 */
function record(level, ...parts) {
  const line = `[${new Date().toISOString()}] ${level} ${parts.map(String).join(" ")}\n`;
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > MAX_LOG_BYTES) {
      fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
    }
    fs.appendFileSync(LOG_FILE, line);
  } catch {
    // Logging must never be the reason the app fails to start.
  }
  process.stderr.write(line);
}

process.on("uncaughtException", (error) => record("FATAL", error.stack || error.message));
process.on("unhandledRejection", (reason) => record("FATAL", "promise non gestita:", reason));

// Two copies would fight over the same world directory and the same Java process.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    // On macOS closing the window keeps the app alive, so launching a second copy
    // must reopen the dashboard rather than appear to do nothing.
    if (!mainWindow || mainWindow.isDestroyed()) {
      if (agent) createWindow(isDev ? DEV_URL : agent.url);
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
  main();
}

function buildMenu() {
  const template = [
    ...(process.platform === "darwin" ? [{ role: "appMenu" }] : []),
    {
      label: "File",
      submenu: [
        { label: "Ricarica", role: "reload" },
        { label: "Apri cartella dati", click: () => agent && shell.openPath(agent.dataDir) },
        { type: "separator" },
        process.platform === "darwin" ? { role: "close" } : { role: "quit" },
      ],
    },
    { label: "Modifica", role: "editMenu" },
    {
      label: "Aiuto",
      submenu: [
        { label: "Apri registro", click: () => shell.showItemInFolder(LOG_FILE) },
        { label: "Documentazione Paper", click: () => shell.openExternal("https://docs.papermc.io/") },
        { label: "CraftPilot su GitHub", click: () => shell.openExternal("https://github.com/sonoFrangu/CraftPilot") },
        { type: "separator" },
        { label: "Strumenti sviluppatore", role: "toggleDevTools" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(url) {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 1060,
    minHeight: 720,
    show: false,
    backgroundColor: "#17131f",
    title: "CraftPilot",
    icon: process.platform === "linux" ? path.join(APP_ROOT, "dist/craftpilot-logo.png") : undefined,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "hidden",
    titleBarOverlay: process.platform === "win32" ? { color: "#17131f", symbolColor: "#f7f2ff", height: 44 } : undefined,
    trafficLightPosition: process.platform === "darwin" ? { x: 18, y: 18 } : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });

  // Painting only once the dashboard has content avoids the white flash.
  mainWindow.once("ready-to-show", () => mainWindow.show());

  // Anything that is not the local dashboard belongs in the user's real browser.
  mainWindow.webContents.setWindowOpenHandler(({ url: target }) => {
    if (/^https?:/.test(target)) shell.openExternal(target);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, target) => {
    if (!target.startsWith(url)) {
      event.preventDefault();
      if (/^https?:/.test(target)) shell.openExternal(target);
    }
  });

  mainWindow.on("closed", () => { mainWindow = null; });
  mainWindow.loadURL(url);
  return mainWindow;
}

function showStartupFailure(error) {
  record("FATAL", "avvio dell'agent fallito:", error?.stack || error?.message || error);
  dialog.showErrorBox(
    "CraftPilot non è riuscito ad avviarsi",
    `Il componente locale che gestisce il server non si è avviato.\n\n${error?.stack || error?.message || error}\n\nRegistro: ${LOG_FILE}`,
  );
  app.quit();
}

/** Native folder picker for importing an existing server. */
function registerFolderPicker() {
  ipcMain.handle("craftpilot:choose-folder", async () => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined, {
      title: "Scegli la cartella del server da importare",
      properties: ["openDirectory"],
      buttonLabel: "Importa",
    });
    return result.canceled ? null : result.filePaths[0];
  });
}

async function main() {
  await app.whenReady();
  buildMenu();
  registerFolderPicker();

  try {
    const { startAgent } = await import("../agent/server.mjs");
    agent = await startAgent({
      dataDir: path.join(app.getPath("userData"), "minecraft-data"),
      // In development Vite serves the UI and proxies /api here; in production the
      // agent serves the built dashboard itself, so both share one origin.
      staticDir: isDev ? null : path.join(APP_ROOT, "dist"),
      port: isDev ? 4010 : 0,
    });
  } catch (error) {
    return showStartupFailure(error);
  }

  record("INFO", `agent in ascolto su ${agent.url} · dati in ${agent.dataDir}`);
  createWindow(isDev ? DEV_URL : agent.url);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow(isDev ? DEV_URL : agent.url);
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

let shuttingDown = false;
app.on("before-quit", (event) => {
  if (shuttingDown || !agent) return;
  // Give the Minecraft world a chance to save instead of killing the JVM outright.
  shuttingDown = true;
  event.preventDefault();
  agent.close().catch(() => {}).then(() => app.quit());
});
