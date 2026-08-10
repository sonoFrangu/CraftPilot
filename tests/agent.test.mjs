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
  for (const entry of ["server", "instances", "deleted-servers"]) {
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
