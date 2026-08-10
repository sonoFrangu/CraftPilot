import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

const STATE_VERSION = 1;

/** Files that must never travel into a copy: they make Minecraft think the world is already open. */
const NEVER_COPY = new Set(["session.lock", "logs", "cache", "crash-reports", "libraries", "versions"]);
const WORLD_DIRS = new Set(["world", "world_nether", "world_the_end"]);

export function slugify(name = "server") {
  return String(name).toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 32) || "server";
}

/** New servers get a timestamped id; migration deliberately does not (see migrate). */
export function newServerId(name) {
  return `${slugify(name)}-${Date.now().toString(36)}`;
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
}

/**
 * Writes through a temp file so an interrupted save cannot leave truncated JSON.
 * The temp name is unique per call: a fixed one lets two concurrent writers race,
 * and the loser's rename fails with ENOENT.
 */
async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value, null, 2) + "\n");
  await fs.rename(temporary, file);
}

/**
 * The legacy per-server config lived at the path the global state now uses, so
 * the two have to be told apart on content. Note that the legacy file *does*
 * carry a `version` — the Minecraft version — which is why the discriminator
 * keys off the fields only the global state has.
 */
function isGlobalState(value) {
  return Boolean(value)
    && (Object.hasOwn(value, "activeServerId") || Array.isArray(value.order) || Array.isArray(value.favourites));
}

function isLegacyServerConfig(value) {
  return Boolean(value) && !isGlobalState(value)
    && (value.installed !== undefined || value.software !== undefined || value.name !== undefined);
}

/**
 * Owns the on-disk layout of the servers: where they live, which one is
 * selected, and every operation that creates, copies, renames or removes one.
 *
 * Knows nothing about Java, Minecraft or HTTP, so it can be exercised against a
 * temporary directory without starting anything.
 */
export function createRegistry({ root }) {
  const SERVERS_DIR = path.join(root, "servers");
  const STATE_FILE = path.join(root, "craftpilot.json");
  const DELETED_DIR = path.join(root, "deleted-servers");
  const BACKUPS_DIR = path.join(root, "backups");

  const LEGACY_SERVER_DIR = path.join(root, "server");
  const LEGACY_INSTANCES_DIR = path.join(root, "instances");

  function paths(id) {
    const dir = path.join(SERVERS_DIR, id);
    return { dir, serverDir: path.join(dir, "server"), configFile: path.join(dir, "craftpilot.json"), backupsDir: path.join(BACKUPS_DIR, id) };
  }

  async function readState() {
    const raw = await readJson(STATE_FILE, null);
    const empty = { version: STATE_VERSION, activeServerId: null, order: [], favourites: [] };
    if (!isGlobalState(raw)) return empty;
    return { ...empty, ...raw, version: STATE_VERSION };
  }

  async function writeState(state) {
    await writeJson(STATE_FILE, { ...state, version: STATE_VERSION });
  }

  async function readConfig(id) {
    return readJson(paths(id).configFile, null);
  }

  async function writeConfig(id, config) {
    await writeJson(paths(id).configFile, config);
  }

  async function existingIds() {
    const entries = await fs.readdir(SERVERS_DIR, { withFileTypes: true }).catch(() => []);
    return entries.filter((entry) => entry.isDirectory() && /^[a-z0-9-]+$/i.test(entry.name)).map((entry) => entry.name);
  }

  // ------------------------------------------------------------------ migration

  /**
   * Moves the folder-renaming layout onto `servers/<id>/`.
   *
   * Every server moves with a single rename, which is atomic on one volume, and
   * ids are derived deterministically from the name rather than the clock — so a
   * run interrupted halfway resumes on the next start instead of producing a
   * duplicate. Nothing is ever deleted: empty leftovers go only once all moves
   * have succeeded.
   */
  async function migrate() {
    const rootConfig = await readJson(STATE_FILE, null);
    const legacyActive = isLegacyServerConfig(rootConfig) ? rootConfig : null;
    const hasLegacy = legacyActive || existsSync(LEGACY_SERVER_DIR) || existsSync(LEGACY_INSTANCES_DIR);
    if (!hasLegacy) return { migrated: 0 };

    await fs.mkdir(SERVERS_DIR, { recursive: true });
    let migrated = 0;
    let activeServerId = null;

    if (legacyActive || existsSync(LEGACY_SERVER_DIR)) {
      // Reuse the recorded instanceId when there is one; otherwise a slug of the
      // name, which stays the same across retries.
      const id = legacyActive?.instanceId || slugify(legacyActive?.name);
      const target = paths(id);
      activeServerId = id;
      if (!existsSync(target.dir)) {
        await fs.mkdir(target.dir, { recursive: true });
        migrated += 1;
      }
      if (existsSync(LEGACY_SERVER_DIR) && !existsSync(target.serverDir)) {
        await fs.rename(LEGACY_SERVER_DIR, target.serverDir);
      }
      if (legacyActive && !existsSync(target.configFile)) {
        await writeConfig(id, legacyActive);
      }
      // Backups predating the split all belong to the server that was active.
      const legacyBackups = await fs.readdir(BACKUPS_DIR, { withFileTypes: true }).catch(() => []);
      for (const entry of legacyBackups) {
        if (!entry.isDirectory() || !entry.name.startsWith("backup-")) continue;
        await fs.mkdir(target.backupsDir, { recursive: true });
        await fs.rename(path.join(BACKUPS_DIR, entry.name), path.join(target.backupsDir, entry.name)).catch(() => {});
      }
    }

    const instances = await fs.readdir(LEGACY_INSTANCES_DIR, { withFileTypes: true }).catch(() => []);
    for (const entry of instances) {
      if (!entry.isDirectory() || !/^[a-z0-9-]+$/i.test(entry.name)) continue;
      const target = paths(entry.name);
      if (existsSync(target.dir)) continue;
      await fs.rename(path.join(LEGACY_INSTANCES_DIR, entry.name), target.dir);
      migrated += 1;
    }

    const state = await readState();
    await writeState({ ...state, activeServerId: state.activeServerId || activeServerId });

    // Only now that every move succeeded, and only if they are empty.
    await fs.rmdir(LEGACY_INSTANCES_DIR).catch(() => {});
    await fs.rmdir(LEGACY_SERVER_DIR).catch(() => {});
    return { migrated };
  }

  // ------------------------------------------------------------------- queries

  async function init() {
    await fs.mkdir(root, { recursive: true });
    await fs.mkdir(DELETED_DIR, { recursive: true });
    const result = await migrate();
    await fs.mkdir(SERVERS_DIR, { recursive: true });
    if (!existsSync(STATE_FILE)) await writeState(await readState());
    return result;
  }

  async function list() {
    const state = await readState();
    const ids = await existingIds();
    const items = [];
    for (const id of ids) {
      const config = await readConfig(id);
      if (!config) continue;
      items.push({
        id,
        name: config.name || id,
        version: config.version || "",
        software: config.software || "",
        installed: Boolean(config.installed),
        favourite: state.favourites.includes(id),
        active: state.activeServerId === id,
        updatedAt: config.installedAt || "",
      });
    }
    // Favourites first, then the user's explicit order, then anything new by name.
    const rank = (id) => {
      const index = state.order.indexOf(id);
      return index === -1 ? Number.MAX_SAFE_INTEGER : index;
    };
    items.sort((a, b) =>
      Number(b.favourite) - Number(a.favourite) || rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
    return items;
  }

  /** Resolves the selected server, healing the pointer if it names something gone. */
  async function active() {
    const state = await readState();
    const ids = await existingIds();
    let id = state.activeServerId;
    if (!id || !ids.includes(id)) {
      id = (await list())[0]?.id || null;
      // Persist only a real change: active() is read on every status frame, and
      // writing each time would put the state file under needless contention.
      if (id !== state.activeServerId) await writeState({ ...state, activeServerId: id });
    }
    if (!id) return null;
    const config = await readConfig(id);
    if (!config) return null;
    return { id, ...paths(id), config };
  }

  async function setActive(id) {
    if (!(await existingIds()).includes(id)) throw new Error("Server non trovato");
    const state = await readState();
    await writeState({ ...state, activeServerId: id });
    return id;
  }

  // ---------------------------------------------------------------- mutations

  async function create(config = {}) {
    const id = newServerId(config.name);
    const target = paths(id);
    await fs.mkdir(target.serverDir, { recursive: true });
    await writeConfig(id, { ...config, id });
    const state = await readState();
    await writeState({ ...state, activeServerId: id, order: [...state.order, id] });
    return id;
  }

  async function duplicate(id, { includeWorld = false } = {}) {
    const source = await readConfig(id);
    if (!source) throw new Error("Server non trovato");
    const name = `${source.name || id} (copia)`;
    const copyId = newServerId(name);
    const target = paths(copyId);
    await fs.mkdir(target.dir, { recursive: true });

    const sourceServerDir = paths(id).serverDir;
    if (existsSync(sourceServerDir)) {
      await fs.cp(sourceServerDir, target.serverDir, {
        recursive: true,
        filter: (from) => {
          const relative = path.relative(sourceServerDir, from);
          if (!relative) return true;
          const top = relative.split(path.sep)[0];
          if (NEVER_COPY.has(top)) return false;
          if (!includeWorld && WORLD_DIRS.has(top)) return false;
          return true;
        },
      });
    } else {
      await fs.mkdir(target.serverDir, { recursive: true });
    }

    await writeConfig(copyId, { ...source, id: copyId, name, installedAt: new Date().toISOString() });
    const state = await readState();
    await writeState({ ...state, order: [...state.order, copyId] });
    return copyId;
  }

  async function rename(id, name) {
    const config = await readConfig(id);
    if (!config) throw new Error("Server non trovato");
    const clean = String(name || "").trim().slice(0, 60);
    if (!clean) throw new Error("Il nome non può essere vuoto");
    // The folder keeps its id so backups and references stay valid.
    await writeConfig(id, { ...config, name: clean });
    return clean;
  }

  async function remove(id, { code, confirmation } = {}) {
    const config = await readConfig(id);
    if (!config) throw new Error("Server non trovato");
    if (code !== "ELIMINA" || confirmation !== config.name) {
      throw new Error("La doppia conferma non corrisponde al nome del server");
    }
    const target = path.join(DELETED_DIR, `${id}-${Date.now().toString(36)}`);
    await fs.mkdir(DELETED_DIR, { recursive: true });
    await fs.rename(paths(id).dir, target);
    const state = await readState();
    await writeState({
      ...state,
      activeServerId: state.activeServerId === id ? null : state.activeServerId,
      order: state.order.filter((entry) => entry !== id),
      favourites: state.favourites.filter((entry) => entry !== id),
    });
    await active();
    return { recoverablePath: target };
  }

  /** Reads the Minecraft version and flavour a folder advertises about itself. */
  async function detectServerKind(sourcePath) {
    const history = await readJson(path.join(sourcePath, "version_history.json"), null);
    const current = history?.currentVersion || "";
    const match = current.match(/MC:\s*([0-9][0-9.]*)/i);
    if (match) return { version: match[1], software: /paper/i.test(current) ? "paper" : "vanilla" };
    return { version: "", software: "" };
  }

  async function importFrom(sourcePath, { name, version, software } = {}) {
    const source = path.resolve(String(sourcePath || ""));
    const stat = await fs.stat(source).catch(() => null);
    if (!stat?.isDirectory()) throw new Error("Cartella di origine non trovata");

    const hasJar = existsSync(path.join(source, "server.jar"));
    const hasWorld = existsSync(path.join(source, "world", "level.dat"));
    if (!hasJar && !hasWorld) {
      throw new Error("Nella cartella non ho trovato né server.jar né world/level.dat: non sembra un server Minecraft");
    }

    const detected = await detectServerKind(source);
    const finalVersion = version || detected.version;
    const finalSoftware = software || detected.software;
    if (!finalVersion || !finalSoftware) {
      throw new Error("Non riesco a dedurre versione e software da questa cartella: indicali a mano");
    }

    const finalName = String(name || path.basename(source) || "Server importato").trim().slice(0, 60);
    const id = newServerId(finalName);
    const target = paths(id);
    await fs.mkdir(target.dir, { recursive: true });
    // Copy, never move: a failure here must leave the user's original untouched.
    await fs.cp(source, target.serverDir, {
      recursive: true,
      filter: (from) => {
        const relative = path.relative(source, from);
        if (!relative) return true;
        return !NEVER_COPY.has(relative.split(path.sep)[0]);
      },
    });

    const properties = await fs.readFile(path.join(source, "server.properties"), "utf8").catch(() => "");
    const port = Number(properties.match(/^server-port=(\d+)/m)?.[1]) || 25565;
    const motd = properties.match(/^motd=(.*)$/m)?.[1] || "Un server gestito con CraftPilot";

    await writeConfig(id, {
      id,
      installed: true,
      name: finalName,
      version: finalVersion,
      software: finalSoftware,
      memory: 4,
      port,
      maxPlayers: 20,
      motd,
      description: "Server importato in CraftPilot.",
      gamemode: "survival",
      difficulty: "normal",
      onlineMode: true,
      whitelist: false,
      pvp: true,
      viewDistance: 10,
      simulationDistance: 8,
      customHost: "",
      githubOwner: "sonoFrangu",
      installedAt: new Date().toISOString(),
    });

    const state = await readState();
    await writeState({ ...state, order: [...state.order, id] });
    return id;
  }

  async function setFavourite(id, value) {
    if (!(await existingIds()).includes(id)) throw new Error("Server non trovato");
    const state = await readState();
    const favourites = state.favourites.filter((entry) => entry !== id);
    if (value) favourites.push(id);
    await writeState({ ...state, favourites });
    return favourites;
  }

  async function reorder(ids) {
    const known = new Set(await existingIds());
    const order = (Array.isArray(ids) ? ids : []).filter((id) => known.has(id));
    const state = await readState();
    await writeState({ ...state, order });
    return order;
  }

  /**
   * Removes a server without the confirmation dance. Only for rolling back a
   * creation that failed partway — never wire this to a user action.
   */
  async function discard(id) {
    if (!(await existingIds()).includes(id)) return;
    await fs.rm(paths(id).dir, { recursive: true, force: true });
    const state = await readState();
    await writeState({
      ...state,
      activeServerId: state.activeServerId === id ? null : state.activeServerId,
      order: state.order.filter((entry) => entry !== id),
      favourites: state.favourites.filter((entry) => entry !== id),
    });
    await active();
  }

  /** Persists a whole config for one server; the HTTP layer owns its shape. */
  async function saveConfig(id, config) {
    if (!(await existingIds()).includes(id)) throw new Error("Server non trovato");
    await writeConfig(id, { ...config, id });
    return config;
  }

  return {
    init, list, active, setActive, create, duplicate, rename, remove,
    importFrom, setFavourite, reorder, paths, saveConfig, discard,
    directories: { servers: SERVERS_DIR, deleted: DELETED_DIR, backups: BACKUPS_DIR, state: STATE_FILE },
  };
}
