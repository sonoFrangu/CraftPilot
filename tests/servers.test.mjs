import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createRegistry } from "../agent/servers.mjs";

async function freshRoot() {
  return fs.mkdtemp(path.join(os.tmpdir(), "craftpilot-registry-"));
}

/** Builds a registry over an empty directory, already initialised. */
async function freshRegistry() {
  const root = await freshRoot();
  const registry = createRegistry({ root });
  await registry.init();
  return { root, registry };
}

const baseConfig = { installed: true, name: "Survival", version: "1.21.8", software: "paper", memory: 4, port: 25565 };

// ------------------------------------------------------------------- creation

test("create puts each server in its own folder and selects it", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);

  assert.match(id, /^survival-[a-z0-9]+$/);
  await assert.doesNotReject(fs.access(path.join(root, "servers", id, "server")));
  const active = await registry.active();
  assert.equal(active.id, id);
  assert.equal(active.config.name, "Survival");

  await fs.rm(root, { recursive: true, force: true });
});

test("creating a second server leaves the first exactly where it was", async () => {
  const { root, registry } = await freshRegistry();
  const first = await registry.create(baseConfig);
  await fs.writeFile(path.join(root, "servers", first, "server", "level.dat"), "mondo");

  const second = await registry.create({ ...baseConfig, name: "Creative" });

  // The old layout archived the current server on every create; this must not.
  assert.equal(await fs.readFile(path.join(root, "servers", first, "server", "level.dat"), "utf8"), "mondo");
  const list = await registry.list();
  assert.deepEqual(list.map((item) => item.name).sort(), ["Creative", "Survival"]);
  assert.equal((await registry.active()).id, second);

  await fs.rm(root, { recursive: true, force: true });
});

test("setActive refuses an id that does not exist", async () => {
  const { root, registry } = await freshRegistry();
  await assert.rejects(registry.setActive("non-esiste"), /Server non trovato/);
  await fs.rm(root, { recursive: true, force: true });
});

// ------------------------------------------------------------------ duplicate

test("duplicate without the world keeps config and plugins but not the map", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);
  const serverDir = path.join(root, "servers", id, "server");
  await fs.mkdir(path.join(serverDir, "plugins"), { recursive: true });
  await fs.mkdir(path.join(serverDir, "world"), { recursive: true });
  await fs.writeFile(path.join(serverDir, "plugins", "EssentialsX.jar"), "jar");
  await fs.writeFile(path.join(serverDir, "world", "level.dat"), "mondo");
  await fs.writeFile(path.join(serverDir, "server.jar"), "server");

  const copyId = await registry.duplicate(id);
  const copyDir = path.join(root, "servers", copyId, "server");

  await assert.doesNotReject(fs.access(path.join(copyDir, "plugins", "EssentialsX.jar")), "i plugin devono seguire");
  await assert.doesNotReject(fs.access(path.join(copyDir, "server.jar")), "il jar deve seguire");
  await assert.rejects(fs.access(path.join(copyDir, "world")), "il mondo non deve essere copiato");

  const copies = (await registry.list()).filter((item) => item.id === copyId);
  assert.equal(copies[0].name, "Survival (copia)");

  await fs.rm(root, { recursive: true, force: true });
});

test("duplicate with the world copies the map too", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);
  const serverDir = path.join(root, "servers", id, "server");
  await fs.mkdir(path.join(serverDir, "world"), { recursive: true });
  await fs.writeFile(path.join(serverDir, "world", "level.dat"), "mondo");

  const copyId = await registry.duplicate(id, { includeWorld: true });
  const copied = await fs.readFile(path.join(root, "servers", copyId, "server", "world", "level.dat"), "utf8");
  assert.equal(copied, "mondo");

  await fs.rm(root, { recursive: true, force: true });
});

test("duplicate never carries session.lock or logs across", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);
  const serverDir = path.join(root, "servers", id, "server");
  await fs.mkdir(path.join(serverDir, "logs"), { recursive: true });
  await fs.writeFile(path.join(serverDir, "logs", "latest.log"), "log");
  await fs.writeFile(path.join(serverDir, "session.lock"), "lock");

  const copyId = await registry.duplicate(id, { includeWorld: true });
  const copyDir = path.join(root, "servers", copyId, "server");

  // Copying these makes Minecraft believe the world is already open elsewhere.
  await assert.rejects(fs.access(path.join(copyDir, "session.lock")));
  await assert.rejects(fs.access(path.join(copyDir, "logs")));

  await fs.rm(root, { recursive: true, force: true });
});

// --------------------------------------------------------------------- rename

test("rename changes the name without moving the folder", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);

  await registry.rename(id, "Il mio mondo");

  await assert.doesNotReject(fs.access(path.join(root, "servers", id)), "la cartella deve restare la stessa");
  assert.equal((await registry.active()).config.name, "Il mio mondo");
  await assert.rejects(registry.rename(id, "   "), /non può essere vuoto/);

  await fs.rm(root, { recursive: true, force: true });
});

// --------------------------------------------------------------------- remove

test("remove requires both confirmations and keeps the data recoverable", async () => {
  const { root, registry } = await freshRegistry();
  const id = await registry.create(baseConfig);
  await fs.writeFile(path.join(root, "servers", id, "server", "level.dat"), "mondo");

  await assert.rejects(registry.remove(id, { code: "ELIMINA", confirmation: "sbagliato" }), /doppia conferma/);
  await assert.rejects(registry.remove(id, { code: "no", confirmation: "Survival" }), /doppia conferma/);

  const { recoverablePath } = await registry.remove(id, { code: "ELIMINA", confirmation: "Survival" });

  assert.equal((await registry.list()).length, 0);
  assert.equal(await registry.active(), null, "senza server l'app torna al wizard");
  assert.equal(await fs.readFile(path.join(recoverablePath, "server", "level.dat"), "utf8"), "mondo");

  await fs.rm(root, { recursive: true, force: true });
});

test("removing the selected server promotes another one", async () => {
  const { root, registry } = await freshRegistry();
  const first = await registry.create(baseConfig);
  const second = await registry.create({ ...baseConfig, name: "Creative" });
  await registry.setActive(second);

  await registry.remove(second, { code: "ELIMINA", confirmation: "Creative" });

  assert.equal((await registry.active()).id, first);
  await fs.rm(root, { recursive: true, force: true });
});

// ------------------------------------------------------- favourites and order

test("favourites float to the top and the explicit order holds below them", async () => {
  const { root, registry } = await freshRegistry();
  const a = await registry.create({ ...baseConfig, name: "Alfa" });
  const b = await registry.create({ ...baseConfig, name: "Beta" });
  const c = await registry.create({ ...baseConfig, name: "Gamma" });

  await registry.reorder([c, b, a]);
  assert.deepEqual((await registry.list()).map((item) => item.name), ["Gamma", "Beta", "Alfa"]);

  await registry.setFavourite(a, true);
  assert.deepEqual((await registry.list()).map((item) => item.name), ["Alfa", "Gamma", "Beta"]);

  await registry.setFavourite(a, false);
  assert.deepEqual((await registry.list()).map((item) => item.name), ["Gamma", "Beta", "Alfa"]);

  await fs.rm(root, { recursive: true, force: true });
});

// --------------------------------------------------------------------- import

test("import refuses a folder that is not a Minecraft server", async () => {
  const { root, registry } = await freshRegistry();
  const source = await freshRoot();
  await fs.writeFile(path.join(source, "appunti.txt"), "niente");

  await assert.rejects(registry.importFrom(source), /né server\.jar né world\/level\.dat/);

  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(source, { recursive: true, force: true });
});

test("import reads version and flavour from Paper's own history file", async () => {
  const { root, registry } = await freshRegistry();
  const source = await freshRoot();
  await fs.writeFile(path.join(source, "server.jar"), "jar");
  await fs.writeFile(path.join(source, "version_history.json"), JSON.stringify({ currentVersion: "git-Paper-196 (MC: 1.21.8)" }));
  await fs.writeFile(path.join(source, "server.properties"), "server-port=25570\nmotd=Ciao\n");

  const id = await registry.importFrom(source, { name: "Importato" });
  const item = (await registry.list()).find((entry) => entry.id === id);

  assert.equal(item.version, "1.21.8");
  assert.equal(item.software, "paper");
  const config = JSON.parse(await fs.readFile(path.join(root, "servers", id, "craftpilot.json"), "utf8"));
  assert.equal(config.port, 25570, "la porta va letta da server.properties");
  assert.equal(config.motd, "Ciao");

  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(source, { recursive: true, force: true });
});

test("import leaves the original folder untouched", async () => {
  const { root, registry } = await freshRegistry();
  const source = await freshRoot();
  await fs.mkdir(path.join(source, "world"), { recursive: true });
  await fs.writeFile(path.join(source, "world", "level.dat"), "mondo");

  await registry.importFrom(source, { name: "Copiato", version: "1.21.8", software: "vanilla" });

  assert.equal(await fs.readFile(path.join(source, "world", "level.dat"), "utf8"), "mondo");
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(source, { recursive: true, force: true });
});

test("import asks for the version when the folder does not declare one", async () => {
  const { root, registry } = await freshRegistry();
  const source = await freshRoot();
  await fs.writeFile(path.join(source, "server.jar"), "jar");

  await assert.rejects(registry.importFrom(source), /indicali a mano/);

  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(source, { recursive: true, force: true });
});

// ------------------------------------------------------------------ migration

/** Recreates the pre-1.0 layout: an active server plus archived instances. */
async function buildLegacyLayout(root) {
  await fs.mkdir(path.join(root, "server", "world"), { recursive: true });
  await fs.writeFile(path.join(root, "server", "world", "level.dat"), "mondo-attivo");
  await fs.writeFile(path.join(root, "craftpilot.json"), JSON.stringify({
    installed: true, name: "Vecchio Attivo", version: "1.21.8", software: "paper", instanceId: "vecchio-attivo-abc",
  }));
  await fs.mkdir(path.join(root, "instances", "archiviato-xyz", "server"), { recursive: true });
  await fs.writeFile(path.join(root, "instances", "archiviato-xyz", "server", "level.dat"), "mondo-archiviato");
  await fs.writeFile(path.join(root, "instances", "archiviato-xyz", "craftpilot.json"), JSON.stringify({
    installed: true, name: "Archiviato", version: "1.20.4", software: "vanilla",
  }));
  await fs.mkdir(path.join(root, "backups", "backup-2026-01-01"), { recursive: true });
}

test("migration moves the old layout across without losing a byte", async () => {
  const root = await freshRoot();
  await buildLegacyLayout(root);

  const registry = createRegistry({ root });
  const { migrated } = await registry.init();

  assert.equal(migrated, 2);
  assert.equal(
    await fs.readFile(path.join(root, "servers", "vecchio-attivo-abc", "server", "world", "level.dat"), "utf8"),
    "mondo-attivo",
  );
  assert.equal(
    await fs.readFile(path.join(root, "servers", "archiviato-xyz", "server", "level.dat"), "utf8"),
    "mondo-archiviato",
  );
  assert.equal((await registry.active()).id, "vecchio-attivo-abc", "il server attivo resta quello di prima");
  assert.deepEqual((await registry.list()).map((item) => item.name).sort(), ["Archiviato", "Vecchio Attivo"]);
  // Backups made before servers were separated belong to the one that was active.
  await assert.doesNotReject(fs.access(path.join(root, "backups", "vecchio-attivo-abc", "backup-2026-01-01")));

  await fs.rm(root, { recursive: true, force: true });
});

test("running the migration twice changes nothing the second time", async () => {
  const root = await freshRoot();
  await buildLegacyLayout(root);

  const first = createRegistry({ root });
  await first.init();
  const afterFirst = await first.list();

  const second = createRegistry({ root });
  const { migrated } = await second.init();

  assert.equal(migrated, 0, "la seconda esecuzione non deve spostare nulla");
  assert.deepEqual(await second.list(), afterFirst);

  await fs.rm(root, { recursive: true, force: true });
});

test("a migration interrupted halfway completes on the next start", async () => {
  const root = await freshRoot();
  await buildLegacyLayout(root);

  // Simulates a crash after the active server moved but before the archived one did.
  await fs.mkdir(path.join(root, "servers"), { recursive: true });
  await fs.rename(path.join(root, "server"), path.join(root, "servers", "vecchio-attivo-abc", "server"))
    .catch(async () => {
      await fs.mkdir(path.join(root, "servers", "vecchio-attivo-abc"), { recursive: true });
      await fs.rename(path.join(root, "server"), path.join(root, "servers", "vecchio-attivo-abc", "server"));
    });

  const registry = createRegistry({ root });
  await registry.init();

  const names = (await registry.list()).map((item) => item.name).sort();
  assert.deepEqual(names, ["Archiviato", "Vecchio Attivo"], "entrambi i server devono esserci");
  assert.equal(
    await fs.readFile(path.join(root, "servers", "vecchio-attivo-abc", "server", "world", "level.dat"), "utf8"),
    "mondo-attivo",
    "il mondo già spostato non deve essere duplicato né perso",
  );

  await fs.rm(root, { recursive: true, force: true });
});

test("a fresh install has nothing to migrate", async () => {
  const root = await freshRoot();
  const registry = createRegistry({ root });

  const { migrated } = await registry.init();

  assert.equal(migrated, 0);
  assert.deepEqual(await registry.list(), []);
  assert.equal(await registry.active(), null);
  await assert.doesNotReject(fs.access(path.join(root, "servers")));

  await fs.rm(root, { recursive: true, force: true });
});
