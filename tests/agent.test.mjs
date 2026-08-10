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
