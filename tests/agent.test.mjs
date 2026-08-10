import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

import { startAgent } from "../agent/server.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_DIR = path.join(ROOT, "dist");

let agent;
let dataDir;

before(async () => {
  await assert.doesNotReject(
    fs.access(path.join(STATIC_DIR, "index.html")),
    "dist/index.html mancante: esegui `npm run build` prima dei test",
  );
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-test-"));
  agent = await startAgent({ dataDir, staticDir: STATIC_DIR });
});

after(async () => {
  await agent?.close();
  if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
});

test("serves the built dashboard at the root", async () => {
  const response = await fetch(agent.url);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/html/);
  assert.match(await response.text(), /<div id="root">/);
});

test("answers /api/status without a server installed", async () => {
  const response = await fetch(new URL("/api/status", agent.url));
  assert.equal(response.status, 200);
  const status = await response.json();
  assert.equal(status.connected, true);
  assert.equal(status.installed, false);
  assert.equal(status.running, false);
  assert.ok(Array.isArray(status.players));
});

test("falls back to index.html so the single-page app can route", async () => {
  const response = await fetch(new URL("/impostazioni", agent.url));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /<div id="root">/);
});

test("refuses to serve files outside the bundled dashboard", async () => {
  // Encoded traversal must not escape dist/; the SPA fallback answers instead.
  const response = await fetch(new URL("/..%2f..%2fpackage.json", agent.url));
  const text = await response.text();
  assert.doesNotMatch(text, /"name":\s*"craftpilot"/);
});

test("rejects API calls from a foreign origin", async () => {
  const response = await fetch(new URL("/api/status", agent.url), {
    headers: { Origin: "http://evil.example" },
  });
  assert.equal(response.status, 403);
});

test("creates its data directories under the requested root", async () => {
  // The 1.0 layout keeps every server under servers/<id>/ instead of moving one
  // of them into a special server/ folder.
  for (const entry of ["servers", "deleted-servers"]) {
    await assert.doesNotReject(fs.access(path.join(dataDir, entry)), `manca ${entry}`);
  }
  assert.equal(agent.dataDir, dataDir);
});

test("reports an unknown endpoint as JSON instead of HTML", async () => {
  const response = await fetch(new URL("/api/non-esiste", agent.url));
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "Endpoint non trovato" });
});

/** Reads named SSE events off the stream until `wanted` have arrived or time runs out. */
async function collectEvents(url, wanted, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const response = await fetch(url, { signal: controller.signal, headers: { Accept: "text/event-stream" } });
  const events = [];
  let buffer = "";
  try {
    for await (const chunk of response.body) {
      buffer += Buffer.from(chunk).toString("utf8");
      let split;
      while ((split = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, split);
        buffer = buffer.slice(split + 2);
        const name = frame.match(/^event: (.+)$/m)?.[1];
        const data = frame.match(/^data: (.+)$/m)?.[1];
        if (name && data) events.push({ name, data: JSON.parse(data) });
      }
      if (events.length >= wanted) break;
    }
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return events;
}

test("the event stream announces itself as text/event-stream", async () => {
  const controller = new AbortController();
  const response = await fetch(new URL("/api/events", agent.url), { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.equal(response.headers.get("cache-control"), "no-store");
  controller.abort();
});

test("the first frame is a snapshot carrying the log backlog", async () => {
  const [first] = await collectEvents(new URL("/api/events", agent.url), 1);
  assert.equal(first.name, "snapshot");
  assert.equal(first.data.connected, true);
  assert.ok(Array.isArray(first.data.logs), "lo snapshot deve includere i log");
});

test("periodic status frames leave the log backlog out", async () => {
  const events = await collectEvents(new URL("/api/events", agent.url), 2);
  const status = events.find((event) => event.name === "status");
  assert.ok(status, "atteso almeno un frame di status dopo lo snapshot");
  assert.equal(status.data.logs, undefined, "i frame periodici non devono trasportare i log");
  assert.equal(status.data.connected, true);
});

test("the stream does not keep close() from resolving", async () => {
  // A live SSE socket would otherwise hold server.close() open forever.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-sse-"));
  const extra = await startAgent({ dataDir: dir, staticDir: STATIC_DIR });
  const controller = new AbortController();
  await fetch(new URL("/api/events", extra.url), { signal: controller.signal });
  await Promise.race([
    extra.close(),
    new Promise((_, reject) => setTimeout(() => reject(new Error("close() non ha risolto entro 5s")), 5000)),
  ]);
  controller.abort();
  await fs.rm(dir, { recursive: true, force: true });
});

// ------------------------------------------------------- multi-server over HTTP

async function post(pathname, payload) {
  const response = await fetch(new URL(pathname, agent.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
  return { status: response.status, body: await response.json() };
}

test("/api/servers reports the list, the selected server and the running one", async () => {
  const created = await post("/api/servers/import", { path: await makeImportableFolder(), name: "Importato" });
  assert.equal(created.status, 200);

  const response = await fetch(new URL("/api/servers", agent.url));
  const data = await response.json();

  assert.equal(response.status, 200);
  assert.ok(data.servers.some((item) => item.id === created.body.id));
  assert.equal(data.activeId, (await (await fetch(new URL("/api/status", agent.url))).json()).activeServerId);
  assert.equal(data.runningId, null, "nessun server acceso durante i test");
});

test("switching to an unknown server is refused with a readable message", async () => {
  const { status, body } = await post("/api/servers/switch", { id: "non-esiste" });
  assert.equal(status, 400);
  assert.match(body.error, /Server non trovato/);
});

test("rename, favourite and reorder round-trip over HTTP", async () => {
  const created = await post("/api/servers/import", { path: await makeImportableFolder(), name: "Da rinominare" });
  const id = created.body.id;

  assert.equal((await post("/api/servers/rename", { id, name: "Rinominato" })).body.name, "Rinominato");
  assert.ok((await post("/api/servers/favourite", { id, value: true })).body.favourites.includes(id));

  const list = (await (await fetch(new URL("/api/servers", agent.url))).json()).servers;
  assert.equal(list[0].id, id, "un preferito sale in cima");
  assert.equal(list.find((item) => item.id === id).name, "Rinominato");

  const ids = list.map((item) => item.id).reverse();
  assert.deepEqual((await post("/api/servers/reorder", { ids })).body.order, ids);
});

test("duplicating a server produces a second entry in the list", async () => {
  const created = await post("/api/servers/import", { path: await makeImportableFolder(), name: "Originale" });
  const before = (await (await fetch(new URL("/api/servers", agent.url))).json()).servers.length;

  const copy = await post("/api/servers/duplicate", { id: created.body.id });
  const after = (await (await fetch(new URL("/api/servers", agent.url))).json()).servers;

  assert.equal(copy.status, 200);
  assert.equal(after.length, before + 1);
  assert.ok(after.some((item) => item.id === copy.body.id && item.name === "Originale (copia)"));
});

test("importing a folder that is not a server explains what was missing", async () => {
  const empty = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-vuota-"));
  const { status, body } = await post("/api/servers/import", { path: empty });
  assert.equal(status, 400);
  assert.match(body.error, /server\.jar/);
  await fs.rm(empty, { recursive: true, force: true });
});

/** A minimal folder that importFrom accepts, for the HTTP-level tests. */
async function makeImportableFolder() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-origine-"));
  await fs.writeFile(path.join(dir, "server.jar"), "jar");
  await fs.writeFile(path.join(dir, "version_history.json"), JSON.stringify({ currentVersion: "git-Paper-1 (MC: 1.21.8)" }));
  return dir;
}

test("a relative staticDir still serves real assets, not the SPA fallback", async () => {
  // The containment check compares resolved paths; a relative staticDir used to
  // fail it for every file, so every asset silently came back as index.html.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-relative-"));
  const relative = path.relative(process.cwd(), STATIC_DIR);
  const extra = await startAgent({ dataDir: dir, staticDir: relative });
  try {
    const index = await (await fetch(new URL("/index.html", extra.url))).text();
    const asset = index.match(/\/assets\/[A-Za-z0-9._-]+\.js/)?.[0];
    assert.ok(asset, "index.html deve referenziare un bundle");

    const response = await fetch(new URL(asset, extra.url));
    assert.match(response.headers.get("content-type"), /javascript/);
    const body = await response.text();
    assert.doesNotMatch(body, /<div id="root">/, "l'asset non deve essere index.html travestito");
    assert.ok(body.length > 10_000, `il bundle è arrivato tronco (${body.length} byte)`);
  } finally {
    await extra.close();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
