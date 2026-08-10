import { spawn } from "node:child_process";
import process from "node:process";

const VITE_URL = "http://localhost:5173";
const children = [];

function run(command, args, extraEnv = {}) {
  const child = spawn(command, args, {
    stdio: "inherit",
    shell: process.platform === "win32",
    env: { ...process.env, ...extraEnv },
  });
  children.push(child);
  return child;
}

/** Waits for the Vite dev server to answer, so Electron never loads a dead URL. */
async function waitForVite(timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(VITE_URL, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

function shutdown(code = 0) {
  for (const child of children) child.kill();
  process.exit(code);
}

process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));

const vite = run("npx", ["vite"]);
vite.on("exit", (code) => shutdown(code ?? 0));

if (!await waitForVite()) {
  console.error("Il server Vite non ha risposto entro 60 secondi.");
  shutdown(1);
}

const electron = run("npx", ["electron", "."], { CRAFTPILOT_DEV_URL: VITE_URL });
electron.on("exit", (code) => shutdown(code ?? 0));
