import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import { startAgent } from "../agent/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_DIR = path.join(ROOT, "dist");

/**
 * A stand-in for the JVM, so the guards can be exercised through the real
 * start/stop path instead of a seam added to production code just for tests.
 *
 * It answers `-version` the way `java` does, and otherwise behaves like a
 * Minecraft server: stays alive reading stdin until it is told to stop.
 */
async function installFakeJava() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-java-"));
  const bin = path.join(home, "bin");
  await fs.mkdir(bin, { recursive: true });
  const script = `#!/bin/sh
if [ "$1" = "-version" ]; then
  echo 'openjdk version "21.0.0" 2026-01-01' >&2
  exit 0
fi
while IFS= read -r line; do
  if [ "$line" = "stop" ]; then exit 0; fi
done
exit 0
`;
  await fs.writeFile(path.join(bin, "java"), script, { mode: 0o755 });
  return home;
}

let agent;
let dataDir;
let javaHome;
let previousJavaHome;

before(async () => {
  javaHome = await installFakeJava();
  previousJavaHome = process.env.JAVA_HOME;
  process.env.JAVA_HOME = javaHome;

  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-guards-"));
  agent = await startAgent({ dataDir, staticDir: STATIC_DIR });
});

after(async () => {
  await agent?.close();
  if (previousJavaHome === undefined) delete process.env.JAVA_HOME;
  else process.env.JAVA_HOME = previousJavaHome;
  for (const dir of [dataDir, javaHome]) if (dir) await fs.rm(dir, { recursive: true, force: true });
});

async function post(pathname, payload) {
  const response = await fetch(new URL(pathname, agent.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
  return { status: response.status, body: await response.json() };
}

async function servers() {
  return (await (await fetch(new URL("/api/servers", agent.url))).json());
}

/** Creates a server the fake JVM can "run": installed, with a server.jar present. */
async function makeRunnableServer(name) {
  const source = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-src-"));
  await fs.writeFile(path.join(source, "server.jar"), "jar");
  await fs.writeFile(path.join(source, "version_history.json"), JSON.stringify({ currentVersion: "git-Paper-1 (MC: 1.21.8)" }));
  const created = await post("/api/servers/import", { path: source, name });
  await fs.rm(source, { recursive: true, force: true });
  assert.equal(created.status, 200, `import di ${name} fallito: ${JSON.stringify(created.body)}`);
  return created.body.id;
}

async function startAndWait(id) {
  await post("/api/servers/switch", { id });
  const started = await post("/api/start");
  assert.equal(started.status, 200, `avvio fallito: ${JSON.stringify(started.body)}`);
  const state = await servers();
  assert.equal(state.runningId, id, "il server risulta acceso");
}

test("duplicating any server is refused while one is running", { skip: process.platform === "win32" ? "richiede una shell POSIX" : false }, async () => {
  const running = await makeRunnableServer("In esecuzione");
  const idle = await makeRunnableServer("Fermo");

  await startAndWait(running);
  try {
    const onRunning = await post("/api/servers/duplicate", { id: running });
    assert.equal(onRunning.status, 400);
    assert.match(onRunning.body.error, /In esecuzione.*arrestalo/s);

    // A second server is not being written to right now, but the dashboard
    // presents duplication as unavailable while anything runs. Agent and UI have
    // to agree, otherwise one of them is lying to the user.
    const onIdle = await post("/api/servers/duplicate", { id: idle });
    assert.equal(onIdle.status, 400, "anche un server fermo va rifiutato mentre un altro gira");
    assert.match(onIdle.body.error, /In esecuzione.*arrestalo/s);
  } finally {
    await post("/api/stop");
  }
});

test("switching servers is refused while one is running", { skip: process.platform === "win32" ? "richiede una shell POSIX" : false }, async () => {
  const running = await makeRunnableServer("Acceso per il cambio");
  const other = await makeRunnableServer("Altro");

  await startAndWait(running);
  try {
    const { status, body } = await post("/api/servers/switch", { id: other });
    assert.equal(status, 400);
    assert.match(body.error, /Acceso per il cambio.*arrestalo/s);
    assert.equal((await servers()).activeId, running, "il server selezionato non deve cambiare");
  } finally {
    await post("/api/stop");
  }
});

test("deleting is refused while one is running", { skip: process.platform === "win32" ? "richiede una shell POSIX" : false }, async () => {
  const running = await makeRunnableServer("Acceso per l’eliminazione");

  await startAndWait(running);
  try {
    const { status, body } = await post("/api/server/delete", { id: running, code: "ELIMINA", confirmation: "Acceso per l’eliminazione" });
    assert.equal(status, 400);
    assert.match(body.error, /arrestalo/);
    assert.ok((await servers()).servers.some((item) => item.id === running), "il server deve essere ancora nella lista");
  } finally {
    await post("/api/stop");
  }
});

test("renaming stays available while a server runs", { skip: process.platform === "win32" ? "richiede una shell POSIX" : false }, async () => {
  const running = await makeRunnableServer("Nome da cambiare");

  await startAndWait(running);
  try {
    // The guard must not be broader than it needs to be: renaming touches no
    // game file, so blocking it would only get in the way.
    const { status, body } = await post("/api/servers/rename", { id: running, name: "Nome cambiato" });
    assert.equal(status, 200, `la rinomina doveva passare: ${JSON.stringify(body)}`);
    assert.equal(body.name, "Nome cambiato");
  } finally {
    await post("/api/stop");
  }
});
