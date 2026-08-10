import http from "node:http";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { createWriteStream, existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const execFileAsync = promisify(execFile);
const MAX_LOGS = 600;

/**
 * The agent owns every privileged operation (spawning Java, writing the world,
 * downloading jars) and exposes it over loopback HTTP. It also serves the built
 * dashboard, so the UI and the API share one origin and need no CORS.
 */
export async function startAgent({ dataDir, staticDir = null, port = 0, host = "127.0.0.1" } = {}) {
  const ROOT = path.resolve(dataDir || process.env.CRAFTPILOT_DATA_DIR || path.resolve(process.cwd(), "minecraft-data"));
  const SERVER_DIR = path.join(ROOT, "server");
  const CONFIG_FILE = path.join(ROOT, "craftpilot.json");
  const INSTANCES_DIR = path.join(ROOT, "instances");
  const DELETED_DIR = path.join(ROOT, "deleted-servers");

  const logs = [];
  let minecraft = null;
  let startedAt = null;
  let installProgress = null;
  let knownPlayers = new Map();
  let tunnelProcess = null;
  let tunnelState = { provider: null, status: "stopped", address: "", message: "" };
  let playitInstall = { active: false, percent: 0, label: "" };

  await Promise.all([
    fs.mkdir(SERVER_DIR, { recursive: true }),
    fs.mkdir(INSTANCES_DIR, { recursive: true }),
    fs.mkdir(DELETED_DIR, { recursive: true }),
  ]);

  // ---------------------------------------------------------------- utilities

  function addLog(line, stream = "info") {
    // Minecraft writes ANSI colour codes to stdout; strip them before storing.
    // eslint-disable-next-line no-control-regex
    const clean = String(line).replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "").trimEnd();
    if (!clean) return;
    const entry = { id: Date.now() + Math.random(), time: new Date().toISOString(), stream, line: clean };
    logs.push(entry);
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
    // Push straight to any open dashboard so the console is live rather than
    // waiting for the next poll.
    queueLog(entry);
    const joined = clean.match(/:\s+([A-Za-z0-9_]{3,16}) joined the game/);
    const left = clean.match(/:\s+([A-Za-z0-9_]{3,16}) left the game/);
    if (joined) knownPlayers.set(joined[1], { name: joined[1], online: true, lastSeen: new Date().toISOString() });
    if (left) knownPlayers.set(left[1], { name: left[1], online: false, lastSeen: new Date().toISOString() });
  }

  async function readJson(file, fallback) {
    try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return fallback; }
  }

  async function writeJson(file, value) {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n");
  }

  async function getConfig() {
    return readJson(CONFIG_FILE, null);
  }

  /** Caches a slow lookup so the 2s dashboard poll cannot turn it into a hot loop. */
  function cached(ttlMs, producer) {
    let value;
    let expires = 0;
    let inFlight = null;
    return async () => {
      if (Date.now() < expires) return value;
      if (inFlight) return inFlight;
      inFlight = producer().then((result) => {
        value = result;
        expires = Date.now() + ttlMs;
        inFlight = null;
        return result;
      }).catch((error) => { inFlight = null; throw error; });
      return inFlight;
    };
  }

  function send(res, status, body) {
    res.statusCode = status;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(JSON.stringify(body));
  }

  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      // The server icon travels as a data URL, so the ceiling has to clear 1.5 MB of base64.
      if (size > 8 * 1024 * 1024) throw new Error("Richiesta troppo grande");
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  }

  async function fetchJson(url, headers = {}) {
    const response = await fetch(url, { headers: { "User-Agent": "CraftPilot (local Minecraft manager)", ...headers } });
    if (!response.ok) throw new Error(`Il servizio ha risposto ${response.status}`);
    return response.json();
  }

  async function download(url, destination, onProgress) {
    const response = await fetch(url, { headers: { "User-Agent": "CraftPilot (local Minecraft manager)" } });
    if (!response.ok || !response.body) throw new Error(`Download non riuscito (${response.status})`);
    const total = Number(response.headers.get("content-length")) || 0;
    let received = 0;
    const stream = new TransformStream({
      transform(chunk, controller) {
        received += chunk.byteLength;
        if (onProgress) onProgress(total ? Math.round((received / total) * 100) : 35);
        else if (installProgress?.active) installProgress.percent = total ? Math.round((received / total) * 82) + 8 : 35;
        controller.enqueue(chunk);
      },
    });
    await pipeline(Readable.fromWeb(response.body.pipeThrough(stream)), createWriteStream(destination));
  }

  // ------------------------------------------------------------ java discovery

  /**
   * A packaged app launched from Finder or the Start menu inherits a bare PATH,
   * so `java` alone resolves for almost nobody. Probe the places installers
   * actually use before giving up.
   */
  async function findJavaCandidates() {
    const candidates = [];
    const exe = os.platform() === "win32" ? "java.exe" : "java";

    if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, "bin", exe));

    if (os.platform() === "darwin") {
      try {
        const { stdout } = await execFileAsync("/usr/libexec/java_home", [], { timeout: 4000 });
        if (stdout.trim()) candidates.push(path.join(stdout.trim(), "bin", "java"));
      } catch {}
      candidates.push("/opt/homebrew/opt/openjdk/bin/java", "/usr/local/opt/openjdk/bin/java");
      for (const base of ["/Library/Java/JavaVirtualMachines", path.join(os.homedir(), "Library/Java/JavaVirtualMachines")]) {
        for (const entry of await fs.readdir(base).catch(() => [])) {
          candidates.push(path.join(base, entry, "Contents/Home/bin/java"));
        }
      }
    }

    if (os.platform() === "win32") {
      for (const base of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean)) {
        for (const vendor of ["Java", "Eclipse Adoptium", "Microsoft\\jdk", "Zulu", "Amazon Corretto"]) {
          const dir = path.join(base, vendor);
          for (const entry of await fs.readdir(dir).catch(() => [])) {
            candidates.push(path.join(dir, entry, "bin", "java.exe"));
          }
        }
      }
    }

    if (os.platform() === "linux") {
      for (const base of ["/usr/lib/jvm"]) {
        for (const entry of await fs.readdir(base).catch(() => [])) {
          candidates.push(path.join(base, entry, "bin", "java"));
        }
      }
    }

    // Whatever PATH happens to offer stays the last resort rather than the only one.
    candidates.push(exe);
    return candidates;
  }

  const resolveJava = cached(60_000, async () => {
    for (const candidate of await findJavaCandidates()) {
      try {
        const { stderr, stdout } = await execFileAsync(candidate, ["-version"], { timeout: 6000 });
        const version = (stderr || stdout).split("\n")[0].replaceAll('"', "").trim();
        return { available: true, version, command: candidate };
      } catch {}
    }
    return { available: false, version: "Java non trovato", command: null };
  });

  async function javaInfo() {
    const { available, version } = await resolveJava();
    return { available, version };
  }

  // ------------------------------------------------------------- server config

  function propertiesText(config) {
    const safeMotd = String(config.motd || "Un server gestito con CraftPilot").replace(/[\r\n=]/g, " ");
    return [
      "# Managed by CraftPilot",
      `server-port=${Number(config.port) || 25565}`,
      "server-ip=",
      `motd=${safeMotd}`,
      `gamemode=${config.gamemode || "survival"}`,
      `difficulty=${config.difficulty || "normal"}`,
      `max-players=${Number(config.maxPlayers) || 20}`,
      `online-mode=${config.onlineMode !== false}`,
      `white-list=${Boolean(config.whitelist)}`,
      `enforce-whitelist=${Boolean(config.whitelist)}`,
      `pvp=${config.pvp !== false}`,
      `view-distance=${Number(config.viewDistance) || 10}`,
      `simulation-distance=${Number(config.simulationDistance) || 8}`,
      "enable-query=false",
      "enable-rcon=false",
      "spawn-protection=16",
      "allow-flight=false",
      "generate-structures=true",
      "level-name=world",
    ].join("\n") + "\n";
  }

  function serverId(name = "server") {
    const slug = String(name).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "server";
    return `${slug}-${Date.now().toString(36)}`;
  }

  async function normalizedConfig(config) {
    if (!config) return null;
    if (config.instanceId && config.githubOwner) return config;
    const next = { ...config, instanceId: config.instanceId || serverId(config.name), githubOwner: config.githubOwner || "sonoFrangu" };
    await writeJson(CONFIG_FILE, next);
    return next;
  }

  async function listServers() {
    const result = [];
    const current = await normalizedConfig(await getConfig());
    if (current?.installed) result.push({ id: current.instanceId, name: current.name, version: current.version, software: current.software, active: true, updatedAt: current.installedAt || "" });
    const entries = await fs.readdir(INSTANCES_DIR, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z0-9-]+$/i.test(entry.name)) continue;
      const config = await readJson(path.join(INSTANCES_DIR, entry.name, "craftpilot.json"), null);
      if (config?.installed) result.push({ id: entry.name, name: config.name, version: config.version, software: config.software, active: false, updatedAt: config.installedAt || "" });
    }
    return result;
  }

  async function archiveActiveServer() {
    if (minecraft) throw new Error("Arresta il server prima di cambiare istanza");
    const config = await normalizedConfig(await getConfig());
    if (!config?.installed) return null;
    const target = path.join(INSTANCES_DIR, config.instanceId);
    if (existsSync(target)) throw new Error("Esiste già un’istanza con questo identificatore");
    await fs.mkdir(target, { recursive: true });
    await fs.rename(SERVER_DIR, path.join(target, "server"));
    await fs.rename(CONFIG_FILE, path.join(target, "craftpilot.json"));
    await fs.mkdir(SERVER_DIR, { recursive: true });
    knownPlayers = new Map();
    return config.instanceId;
  }

  async function createServerSlot() {
    const archived = await archiveActiveServer();
    addLog(archived ? "[CraftPilot] Server corrente archiviato. Nuova configurazione pronta." : "[CraftPilot] Nuova configurazione pronta.");
    return { archived };
  }

  async function switchServerInstance(id) {
    if (!/^[a-z0-9-]+$/i.test(id || "")) throw new Error("Istanza non valida");
    const source = path.join(INSTANCES_DIR, id);
    if (!existsSync(path.join(source, "craftpilot.json")) || !existsSync(path.join(source, "server"))) throw new Error("Server salvato non trovato");
    await archiveActiveServer();
    await fs.rename(path.join(source, "server"), SERVER_DIR);
    await fs.rename(path.join(source, "craftpilot.json"), CONFIG_FILE);
    await fs.rmdir(source).catch(() => {});
    knownPlayers = new Map();
    addLog(`[CraftPilot] Istanza attiva: ${(await getConfig())?.name || id}`);
  }

  async function deleteActiveServer(data) {
    if (minecraft) throw new Error("Arresta il server prima di eliminarlo");
    const config = await normalizedConfig(await getConfig());
    if (!config?.installed) throw new Error("Nessun server attivo da eliminare");
    if (data.code !== "ELIMINA" || data.confirmation !== config.name) throw new Error("La doppia conferma non corrisponde al nome del server");
    stopTunnel();
    const target = path.join(DELETED_DIR, `${config.instanceId}-${Date.now().toString(36)}`);
    await fs.mkdir(target, { recursive: true });
    await fs.rename(SERVER_DIR, path.join(target, "server"));
    await fs.rename(CONFIG_FILE, path.join(target, "craftpilot.json"));
    await fs.mkdir(SERVER_DIR, { recursive: true });
    knownPlayers = new Map();
    addLog(`[CraftPilot] Server ${config.name} spostato nell’archivio eliminati.`);
    return { recoverablePath: target };
  }

  // ------------------------------------------------------------- file browsing

  function resolveServerPath(relative = "") {
    const clean = String(relative).replaceAll("\\", "/").replace(/^\/+/, "");
    const target = path.resolve(SERVER_DIR, clean || ".");
    if (target !== SERVER_DIR && !target.startsWith(`${SERVER_DIR}${path.sep}`)) throw new Error("Percorso non consentito");
    return target;
  }

  async function listServerFiles(relative = "") {
    const target = resolveServerPath(relative);
    const stat = await fs.stat(target).catch(() => null);
    if (!stat?.isDirectory()) throw new Error("Cartella non trovata");
    const entries = await fs.readdir(target, { withFileTypes: true });
    const items = await Promise.all(entries.slice(0, 300).map(async (entry) => {
      const absolute = path.join(target, entry.name);
      const details = await fs.stat(absolute).catch(() => null);
      const itemPath = path.relative(SERVER_DIR, absolute).split(path.sep).join("/");
      return { name: entry.name, path: itemPath, type: entry.isDirectory() ? "directory" : "file", size: entry.isFile() ? details?.size || 0 : 0, modifiedAt: (details?.mtime || new Date()).toISOString() };
    }));
    items.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "directory" ? -1 : 1));
    return { path: path.relative(SERVER_DIR, target).split(path.sep).join("/"), items };
  }

  async function openServerFolder(relative = "") {
    const target = resolveServerPath(relative);
    const stat = await fs.stat(target).catch(() => null);
    if (!stat) throw new Error("File o cartella non trovati");
    const openTarget = stat.isDirectory() ? target : path.dirname(target);
    const commandName = os.platform() === "darwin" ? "open" : os.platform() === "win32" ? "explorer.exe" : "xdg-open";
    const child = spawn(commandName, [openTarget], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return openTarget;
  }

  // ------------------------------------------------------------- install / run

  async function vanillaDownload(version) {
    const manifest = await fetchJson("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
    const item = manifest.versions.find((entry) => entry.id === version);
    if (!item) throw new Error("Versione Minecraft non trovata");
    const details = await fetchJson(item.url);
    if (!details.downloads?.server?.url) throw new Error("Questa versione non include un server Java scaricabile");
    return details.downloads.server.url;
  }

  async function paperDownload(version) {
    const builds = await fetchJson(`https://fill.papermc.io/v3/projects/paper/versions/${encodeURIComponent(version)}/builds`);
    if (builds?.ok === false) throw new Error(builds.message || "Versione Paper non disponibile");
    const stable = builds.find((build) => build.channel === "STABLE" && build.downloads?.["server:default"]?.url);
    if (!stable) throw new Error("Nessuna build Paper stabile disponibile per questa versione");
    return stable.downloads["server:default"].url;
  }

  async function install(config) {
    if (!config.acceptEula) throw new Error("Devi accettare la EULA di Minecraft per installare il server");
    if (minecraft) throw new Error("Arresta il server prima di reinstallare");
    installProgress = { active: true, percent: 3, label: "Preparazione cartella server" };
    try {
      await fs.mkdir(SERVER_DIR, { recursive: true });
      installProgress = { active: true, percent: 7, label: `Ricerca Minecraft ${config.version}` };
      const url = config.software === "vanilla" ? await vanillaDownload(config.version) : await paperDownload(config.version);
      installProgress.label = "Download del server";
      await download(url, path.join(SERVER_DIR, "server.jar"));
      installProgress = { active: true, percent: 92, label: "Configurazione del mondo" };
      const normalized = {
        installed: true,
        name: config.name || "Il mio server",
        version: config.version,
        software: config.software || "paper",
        memory: Math.max(1, Math.min(32, Number(config.memory) || 4)),
        port: Math.max(1, Math.min(65535, Number(config.port) || 25565)),
        maxPlayers: Math.max(1, Math.min(200, Number(config.maxPlayers) || 20)),
        motd: config.motd || "Un server gestito con CraftPilot",
        description: config.description || "Un mondo aperto a nuove avventure.",
        serverIcon: Boolean(config.serverIcon),
        gamemode: config.gamemode || "survival",
        difficulty: config.difficulty || "normal",
        onlineMode: config.onlineMode !== false,
        whitelist: Boolean(config.whitelist),
        pvp: config.pvp !== false,
        viewDistance: Number(config.viewDistance) || 10,
        simulationDistance: Number(config.simulationDistance) || 8,
        customHost: config.customHost || "",
        githubOwner: config.githubOwner || "sonoFrangu",
        instanceId: config.instanceId || serverId(config.name),
        installedAt: new Date().toISOString(),
      };
      await fs.writeFile(path.join(SERVER_DIR, "eula.txt"), "# Accepted from CraftPilot setup\neula=true\n");
      await fs.writeFile(path.join(SERVER_DIR, "server.properties"), propertiesText(normalized));
      await writeJson(CONFIG_FILE, normalized);
      installProgress = { active: false, percent: 100, label: "Server pronto" };
      addLog(`[CraftPilot] Minecraft ${normalized.version} (${normalized.software}) installato.`);
    } catch (error) {
      installProgress = { active: false, percent: 0, label: error.message, error: true };
      throw error;
    }
  }

  async function startServer() {
    const config = await getConfig();
    if (!config?.installed || !existsSync(path.join(SERVER_DIR, "server.jar"))) throw new Error("Installa prima un server");
    if (minecraft) throw new Error("Il server è già acceso");
    const java = await resolveJava();
    if (!java.available) throw new Error("Java non è installato o non è stato trovato. Installa Java 21 e riprova.");

    await fs.writeFile(path.join(SERVER_DIR, "server.properties"), propertiesText(config));
    const args = [`-Xms${Math.min(2, config.memory)}G`, `-Xmx${config.memory}G`, "-jar", "server.jar", "--nogui"];
    minecraft = spawn(java.command, args, { cwd: SERVER_DIR, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    startedAt = Date.now();
    addLog(`[CraftPilot] Avvio: ${java.command} ${args.join(" ")}`);
    minecraft.stdout.on("data", (chunk) => String(chunk).split(/\r?\n/).forEach((line) => addLog(line, "stdout")));
    minecraft.stderr.on("data", (chunk) => String(chunk).split(/\r?\n/).forEach((line) => addLog(line, "stderr")));
    minecraft.on("error", (error) => addLog(`[CraftPilot] ${error.message}`, "stderr"));
    minecraft.on("exit", (code) => {
      addLog(`[CraftPilot] Server arrestato (codice ${code ?? "?"}).`);
      minecraft = null;
      startedAt = null;
      for (const [name, player] of knownPlayers) knownPlayers.set(name, { ...player, online: false });
    });
  }

  function command(value) {
    if (!minecraft?.stdin?.writable) throw new Error("Il server è spento");
    const clean = String(value || "").replace(/[\r\n]/g, "").trim();
    if (!clean) throw new Error("Comando vuoto");
    minecraft.stdin.write(clean + "\n");
    addLog(`> ${clean}`, "command");
  }

  /** Resolves once the JVM has actually exited, so restart cannot race a live process. */
  function waitForExit(timeoutMs = 45_000) {
    if (!minecraft) return Promise.resolve();
    const child = minecraft;
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); resolve(); };
      const timer = setTimeout(() => { child.kill("SIGKILL"); done(); }, timeoutMs);
      child.once("exit", done);
    });
  }

  async function stopServer() {
    if (!minecraft) return;
    command("stop");
    await waitForExit();
  }

  async function restartServer() {
    await stopServer();
    await startServer();
  }

  // ------------------------------------------------------------------ metrics

  const processMetrics = cached(1500, async () => {
    if (!minecraft?.pid) return { cpu: 0, memoryMb: 0 };
    try {
      if (os.platform() === "win32") {
        const { stdout } = await execFileAsync("powershell.exe", [
          "-NoProfile", "-NonInteractive", "-Command",
          `$p=Get-Process -Id ${minecraft.pid} -ErrorAction Stop; "{0} {1}" -f $p.CPU,$p.WorkingSet64`,
        ], { timeout: 5000, windowsHide: true });
        const [cpuSeconds, workingSet] = stdout.trim().split(/\s+/).map(Number);
        const elapsed = startedAt ? (Date.now() - startedAt) / 1000 : 0;
        const cpu = elapsed > 0 ? (cpuSeconds / elapsed) * 100 : 0;
        return { cpu: Math.round(cpu * 10) / 10, memoryMb: Math.round((workingSet || 0) / 1024 / 1024) };
      }
      const { stdout } = await execFileAsync("ps", ["-o", "%cpu=,rss=", "-p", String(minecraft.pid)], { timeout: 4000 });
      const [cpu, rss] = stdout.trim().split(/\s+/).map(Number);
      return { cpu: Math.round(cpu * 10) / 10, memoryMb: Math.round((rss || 0) / 1024) };
    } catch { return { cpu: 0, memoryMb: 0 }; }
  });

  function localAddresses() {
    const result = [];
    for (const values of Object.values(os.networkInterfaces())) {
      for (const item of values || []) if (item.family === "IPv4" && !item.internal) result.push(item.address);
    }
    return result;
  }

  // ------------------------------------------------------------------ players

  async function playerData() {
    const ops = await readJson(path.join(SERVER_DIR, "ops.json"), []);
    const whitelist = await readJson(path.join(SERVER_DIR, "whitelist.json"), []);
    const map = new Map(knownPlayers);
    for (const item of [...ops, ...whitelist]) if (item?.name && !map.has(item.name)) map.set(item.name, { name: item.name, online: false });
    return [...map.values()].map((player) => ({
      ...player,
      operator: ops.some((item) => item.name?.toLowerCase() === player.name.toLowerCase()),
      whitelisted: whitelist.some((item) => item.name?.toLowerCase() === player.name.toLowerCase()),
      role: ops.some((item) => item.name?.toLowerCase() === player.name.toLowerCase()) ? "Amministratore" : "Giocatore",
    })).sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
  }

  async function queryPlayerData(name, field) {
    const startIndex = logs.length;
    command(`data get entity ${name} ${field}`);
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const response = logs.slice(startIndex).find((entry) => entry.stream === "stdout" && /following entity data|entity data/i.test(entry.line));
      if (response) return response.line;
    }
    throw new Error(`Minecraft non ha risposto alla richiesta ${field}`);
  }

  async function inspectPlayer(name) {
    if (!minecraft) throw new Error("Avvia il server prima di ispezionare un giocatore");
    if (!/^[A-Za-z0-9_]{3,16}$/.test(name || "")) throw new Error("Nome giocatore non valido");
    const player = (await playerData()).find((entry) => entry.name.toLowerCase() === name.toLowerCase());
    if (!player?.online) throw new Error("Il giocatore deve essere online per leggere inventario e statistiche");
    const healthLine = await queryPlayerData(name, "Health");
    const hungerLine = await queryPlayerData(name, "foodLevel");
    const xpLine = await queryPlayerData(name, "XpLevel");
    const inventoryLine = await queryPlayerData(name, "Inventory");
    const numberFrom = (line) => Number(line.match(/data:\s*(-?\d+(?:\.\d+)?)/i)?.[1] || 0);
    const inventory = [];
    for (const block of inventoryLine.matchAll(/\{([^{}]+)\}/g)) {
      const slot = block[1].match(/Slot:\s*(-?\d+)b/i);
      const id = block[1].match(/id:\s*"minecraft:([^"]+)"/i);
      const count = block[1].match(/(?:count|Count):\s*(\d+)b?/i);
      if (slot && id) inventory.push({ slot: Number(slot[1]), id: id[1], count: Number(count?.[1] || 1) });
    }
    return { name, health: numberFrom(healthLine), maxHealth: 20, hunger: numberFrom(hungerLine), maxHunger: 20, xpLevel: numberFrom(xpLine), inventory };
  }

  // ----------------------------------------------------------------- settings

  async function updateSettings(patch) {
    const current = await getConfig();
    if (!current) throw new Error("Server non configurato");
    const next = {
      ...current,
      ...patch,
      memory: Number(patch.memory ?? current.memory),
      port: Number(patch.port ?? current.port),
      maxPlayers: Number(patch.maxPlayers ?? current.maxPlayers),
      viewDistance: Number(patch.viewDistance ?? current.viewDistance),
      simulationDistance: Number(patch.simulationDistance ?? current.simulationDistance),
      githubOwner: String(patch.githubOwner ?? current.githubOwner ?? "sonoFrangu").replace(/[^A-Za-z0-9-]/g, "").slice(0, 39) || "sonoFrangu",
    };
    await writeJson(CONFIG_FILE, next);
    await fs.writeFile(path.join(SERVER_DIR, "server.properties"), propertiesText(next));
    return next;
  }

  async function updateServerAssets(data) {
    const current = await getConfig();
    if (!current) throw new Error("Server non configurato");
    const next = { ...current };
    if (typeof data.description === "string") next.description = data.description.slice(0, 2000);
    if (data.iconDataUrl) {
      const match = String(data.iconDataUrl).match(/^data:image\/(png|jpeg|jpg|webp);base64,(.+)$/i);
      if (!match) throw new Error("Formato icona non supportato");
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(match[2]) || match[2].length % 4 === 1) throw new Error("Dati icona non validi");
      const buffer = Buffer.from(match[2], "base64");
      if (buffer.length > 1.5 * 1024 * 1024) throw new Error("L’icona deve essere più piccola di 1,5 MB");
      const kind = match[1].toLowerCase();
      const validImage = kind === "png"
        ? buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        : kind === "webp"
          ? buffer.subarray(0, 4).toString() === "RIFF" && buffer.subarray(8, 12).toString() === "WEBP"
          : buffer.subarray(0, 2).equals(Buffer.from([255, 216]));
      if (!validImage) throw new Error("Il file non contiene un’immagine valida");
      await fs.writeFile(path.join(SERVER_DIR, "server-icon.png"), buffer);
      next.serverIcon = true;
    }
    await writeJson(CONFIG_FILE, next);
    return next;
  }

  async function serveServerIcon(res) {
    const icon = path.join(SERVER_DIR, "server-icon.png");
    if (!existsSync(icon)) { res.statusCode = 404; return res.end(); }
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.end(await fs.readFile(icon));
  }

  // ------------------------------------------------------------------ backups

  async function backup() {
    const config = await getConfig();
    if (!config) throw new Error("Server non configurato");
    const name = `backup-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    const target = path.join(ROOT, "backups", name);
    if (minecraft) command("save-all flush");
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.cp(SERVER_DIR, target, { recursive: true, filter: (source) => !source.endsWith("server.jar") });
    addLog(`[CraftPilot] Backup creato: ${name}`);
    return name;
  }

  const listBackups = cached(4000, async () => {
    const dir = path.join(ROOT, "backups");
    try {
      const names = await fs.readdir(dir);
      const entries = await Promise.all(names.map(async (name) => ({ name, createdAt: (await fs.stat(path.join(dir, name))).birthtime.toISOString() })));
      return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch { return []; }
  });

  // ------------------------------------------------------------------ plugins

  const installedPlugins = cached(4000, async () => {
    const dir = path.join(SERVER_DIR, "plugins");
    await fs.mkdir(dir, { recursive: true });
    const names = await fs.readdir(dir).catch(() => []);
    const jars = await Promise.all(names.filter((name) => name.toLowerCase().endsWith(".jar")).map(async (name) => {
      const info = await fs.stat(path.join(dir, name));
      return { file: name, name: name.replace(/\.jar$/i, ""), sizeMb: Math.round(info.size / 1024 / 1024 * 10) / 10, modifiedAt: info.mtime.toISOString(), enabled: true };
    }));
    return jars.sort((a, b) => a.name.localeCompare(b.name));
  });

  async function searchPlugins(query) {
    const term = String(query || "").trim();
    const endpoint = `https://hangar.papermc.io/api/v1/projects?limit=12&offset=0${term ? `&query=${encodeURIComponent(term)}` : ""}`;
    const data = await fetchJson(endpoint);
    return (data.result || []).map((project) => ({
      id: project.id,
      owner: project.namespace?.owner,
      slug: project.namespace?.slug || project.name,
      name: project.name,
      description: project.description || "Plugin Paper",
      downloads: project.stats?.downloads || 0,
      stars: project.stats?.stars || 0,
      url: `https://hangar.papermc.io/${project.namespace?.owner}/${project.namespace?.slug || project.name}`,
    }));
  }

  async function installPlugin(data) {
    if (!data.owner || !data.slug) throw new Error("Plugin non valido");
    const versions = await fetchJson(`https://hangar.papermc.io/api/v1/projects/${encodeURIComponent(data.owner)}/${encodeURIComponent(data.slug)}/versions?limit=12&offset=0`);
    const choices = versions.result || [];
    if (!choices.length) throw new Error("Nessuna versione pubblica disponibile");
    const selected = data.version ? choices.find((version) => version.name === data.version) : choices[0];
    if (!selected) throw new Error("Versione plugin non disponibile");
    const detail = await fetchJson(`https://hangar.papermc.io/api/v1/projects/${encodeURIComponent(data.owner)}/${encodeURIComponent(data.slug)}/versions/${encodeURIComponent(selected.name)}`);
    const downloadUrl = detail.downloads?.PAPER?.downloadUrl;
    if (!downloadUrl) throw new Error("Questo plugin non pubblica un JAR Paper scaricabile automaticamente");
    const pluginsDir = path.join(SERVER_DIR, "plugins");
    await fs.mkdir(pluginsDir, { recursive: true });
    const rawName = detail.downloads.PAPER.fileInfo?.name || `${data.slug}-${selected.name}.jar`;
    // The filename comes from a third party, so keep it to a leaf name inside plugins/.
    const filename = path.basename(rawName).replace(/[^A-Za-z0-9._-]/g, "_");
    if (!filename.toLowerCase().endsWith(".jar")) throw new Error("Il file scaricato non è un JAR");
    await download(downloadUrl, path.join(pluginsDir, filename));
    addLog(`[CraftPilot] Plugin installato: ${data.slug} ${selected.name}`);
    return { file: filename, version: selected.name };
  }

  async function disablePlugin(file) {
    if (!/^[A-Za-z0-9._-]+\.jar$/i.test(file || "")) throw new Error("Nome plugin non valido");
    const source = path.join(SERVER_DIR, "plugins", file);
    if (!existsSync(source)) throw new Error("Plugin non trovato");
    await fs.rename(source, `${source}.disabled`);
    addLog(`[CraftPilot] Plugin disabilitato: ${file}`);
  }

  // ------------------------------------------------------------------- tunnels

  async function commandExists(commandName) {
    try { await execFileAsync(os.platform() === "win32" ? "where" : "which", [commandName], { timeout: 3000, windowsHide: true }); return true; } catch { return false; }
  }

  function playitExecutable() {
    return path.join(ROOT, "tools", "playit", os.platform() === "win32" ? "playit.exe" : "playit");
  }

  async function playitInfo() {
    const executable = playitExecutable();
    const metadata = await readJson(path.join(ROOT, "tools", "playit", "metadata.json"), null);
    return { installed: existsSync(executable) || await commandExists("playit"), managed: existsSync(executable), executable: existsSync(executable) ? executable : "playit", version: metadata?.version || "", install: playitInstall };
  }

  function playitAssetForRelease(release) {
    const assets = release.assets || [];
    if (os.platform() === "darwin") {
      const suffix = os.arch() === "arm64" ? "playit-darwin-arm" : "playit-darwin-intel";
      return assets.find((asset) => asset.name === suffix);
    }
    if (os.platform() === "win32") {
      const suffix = os.arch() === "ia32" ? "playit-windows-x86-signed.exe" : "playit-windows-x86_64-signed.exe";
      return assets.find((asset) => asset.name === suffix);
    }
    if (os.platform() === "linux") {
      const suffix = os.arch() === "arm64" ? "playit-cli-linux-aarch64" : "playit-cli-linux-amd64";
      return assets.find((asset) => asset.name === suffix);
    }
    return null;
  }

  async function installPlayit() {
    if (playitInstall.active) throw new Error("Download Playit già in corso");
    playitInstall = { active: true, percent: 3, label: "Ricerca della versione ufficiale" };
    try {
      const releases = await fetchJson("https://api.github.com/repos/playit-cloud/playit-agent/releases?per_page=100", { Accept: "application/vnd.github+json" });
      let selected = null;
      let asset = null;
      for (const release of releases) {
        if (release.draft || release.prerelease) continue;
        const candidate = playitAssetForRelease(release);
        if (candidate) { selected = release; asset = candidate; break; }
      }
      if (!selected || !asset) throw new Error("Playit non pubblica un binario compatibile per questo sistema");
      const executable = playitExecutable();
      await fs.mkdir(path.dirname(executable), { recursive: true });
      playitInstall = { active: true, percent: 8, label: `Download Playit ${selected.tag_name}` };
      await download(asset.browser_download_url, executable, (percent) => { playitInstall = { active: true, percent: Math.max(8, percent), label: `Download Playit ${selected.tag_name}` }; });
      if (os.platform() !== "win32") await fs.chmod(executable, 0o755);
      await writeJson(path.join(ROOT, "tools", "playit", "metadata.json"), { version: selected.tag_name, source: asset.browser_download_url, installedAt: new Date().toISOString() });
      playitInstall = { active: false, percent: 100, label: "Playit pronto" };
      addLog(`[CraftPilot] Playit ${selected.tag_name} installato dall’origine ufficiale.`);
      return playitInfo();
    } catch (error) {
      playitInstall = { active: false, percent: 0, label: error.message, error: true };
      throw error;
    }
  }

  function tunnelOutput(chunk) {
    const line = String(chunk).trim();
    if (!line) return;
    addLog(`[Tunnel] ${line}`);
    const claim = line.match(/https?:\/\/(?:www\.)?playit\.gg\/claim\/[A-Za-z0-9_-]+/i);
    if (claim) tunnelState = { ...tunnelState, status: "starting", claimUrl: claim[0], message: "Completa una volta il collegamento Playit, poi l’indirizzo apparirà qui." };
    const match = line.match(/\b([a-z0-9][a-z0-9.-]+\.(?:playit\.gg|gl\.at\.ply\.gg|ts\.net)(?::\d+)?)\b/i);
    if (match) tunnelState = { ...tunnelState, status: "running", address: match[1] };
  }

  async function startTunnel(data) {
    if (tunnelProcess) throw new Error("Un tunnel è già attivo");
    const provider = data.provider || "playit";
    const localPort = Number(data.port) || (await getConfig())?.port || 25565;
    const managedPlayit = provider === "playit" && existsSync(playitExecutable());
    if (!managedPlayit && !await commandExists(provider === "tailscale" ? "tailscale" : provider === "cloudflare" ? "cloudflared" : "playit")) {
      throw new Error(`Installa prima ${provider === "playit" ? "playit.gg" : provider === "tailscale" ? "Tailscale" : "cloudflared"} e riprova`);
    }
    const commandName = provider === "tailscale" ? "tailscale" : provider === "cloudflare" ? "cloudflared" : managedPlayit ? playitExecutable() : "playit";
    const args = provider === "tailscale"
      ? ["funnel", "--bg", `--tcp=${Number(data.externalPort) || 25565}`, `tcp://127.0.0.1:${localPort}`]
      : provider === "cloudflare" ? ["tunnel", "--url", `tcp://127.0.0.1:${localPort}`] : [];
    tunnelState = { provider, status: "starting", address: "", message: provider === "playit" ? "Attendo l’indirizzo assegnato da playit.gg…" : "Tunnel in avvio…", claimUrl: "" };
    tunnelProcess = spawn(commandName, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    tunnelProcess.stdout.on("data", tunnelOutput);
    tunnelProcess.stderr.on("data", tunnelOutput);
    tunnelProcess.on("error", (error) => { tunnelState = { ...tunnelState, status: "error", message: error.message }; tunnelProcess = null; });
    tunnelProcess.on("exit", (code) => { if (tunnelState.status !== "stopped") tunnelState = { ...tunnelState, status: code ? "error" : "stopped", message: code ? `Processo terminato (${code})` : "" }; tunnelProcess = null; });
  }

  function stopTunnel() {
    if (tunnelProcess) tunnelProcess.kill("SIGTERM");
    tunnelProcess = null;
    tunnelState = { provider: null, status: "stopped", address: "", message: "" };
  }

  // ------------------------------------------------------------ static hosting

  const MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2",
    ".map": "application/json; charset=utf-8",
  };

  async function serveStatic(req, res, pathname) {
    if (!staticDir) { res.statusCode = 404; return res.end("Not found"); }
    const decoded = decodeURIComponent(pathname);
    const candidate = path.resolve(staticDir, `.${decoded}`);
    // Never let a crafted path escape the bundled dashboard directory.
    const inside = candidate === staticDir || candidate.startsWith(`${staticDir}${path.sep}`);
    const stat = inside ? await fs.stat(candidate).catch(() => null) : null;
    // Unknown paths fall back to index.html so the single-page app can route them.
    const file = stat?.isFile() ? candidate : path.join(staticDir, "index.html");
    const data = await fs.readFile(file).catch(() => null);
    if (!data) { res.statusCode = 404; return res.end("Not found"); }
    res.setHeader("Content-Type", MIME[path.extname(file).toLowerCase()] || "application/octet-stream");
    // Vite fingerprints its assets, so only the HTML shell must stay uncached.
    res.setHeader("Cache-Control", file.endsWith("index.html") ? "no-store" : "public, max-age=31536000, immutable");
    res.end(req.method === "HEAD" ? undefined : data);
  }

  // --------------------------------------------------------------- live events

  async function buildStatus({ includeLogs = false } = {}) {
    const [config, metrics, players, java, backups, plugins, playit] = await Promise.all([
      getConfig(), processMetrics(), playerData(), javaInfo(), listBackups(), installedPlugins(), playitInfo(),
    ]);
    const status = {
      connected: true,
      installed: Boolean(config?.installed),
      running: Boolean(minecraft),
      pid: minecraft?.pid || null,
      uptime: startedAt ? Date.now() - startedAt : 0,
      config, metrics, players,
      online: players.filter((player) => player.online).length,
      installProgress, java,
      localAddresses: localAddresses(),
      backups, plugins,
      tunnel: { ...tunnelState, process: Boolean(tunnelProcess) },
      playit,
    };
    // Only the first frame carries the backlog; afterwards new lines are pushed
    // on their own, which is what keeps the periodic payload small.
    if (includeLogs) status.logs = logs.slice(-180);
    return status;
  }

  const eventClients = new Set();
  let statusTimer = null;
  let pendingLogs = [];
  let logFlushTimer = null;

  function writeEvent(res, event, data) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcast(event, data) {
    for (const client of eventClients) {
      try { writeEvent(client, event, data); } catch { eventClients.delete(client); }
    }
  }

  /** Minecraft emits log lines in bursts while booting; coalesce them into one frame. */
  function queueLog(entry) {
    if (!eventClients.size) return;
    pendingLogs.push(entry);
    if (logFlushTimer) return;
    logFlushTimer = setTimeout(() => {
      logFlushTimer = null;
      const batch = pendingLogs;
      pendingLogs = [];
      if (batch.length) broadcast("log", batch);
    }, 120);
    logFlushTimer.unref?.();
  }

  async function pushStatus() {
    if (!eventClients.size) return;
    try { broadcast("status", await buildStatus()); } catch {}
  }

  // The timer only runs while someone is listening, so a closed window costs nothing.
  function startStatusTimer() {
    if (statusTimer) return;
    statusTimer = setInterval(pushStatus, 2000);
    statusTimer.unref?.();
  }

  function stopStatusTimer() {
    if (!statusTimer) return;
    clearInterval(statusTimer);
    statusTimer = null;
  }

  async function openEventStream(req, res) {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
    });
    res.write(": connesso\n\n");
    eventClients.add(res);
    startStatusTimer();

    const heartbeat = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15_000);
    heartbeat.unref?.();

    const stop = () => {
      clearInterval(heartbeat);
      eventClients.delete(res);
      if (!eventClients.size) stopStatusTimer();
    };
    req.on("close", stop);
    req.on("error", stop);

    // Headers are already sent, so a failure here has to be reported in-band.
    try {
      writeEvent(res, "snapshot", await buildStatus({ includeLogs: true }));
    } catch (error) {
      writeEvent(res, "fault", { error: error.message });
    }
  }

  // -------------------------------------------------------------------- router

  async function handleApi(req, res, url) {
    if (req.method === "GET" && url.pathname === "/api/versions") {
      const manifest = await fetchJson("https://piston-meta.mojang.com/mc/game/version_manifest_v2.json");
      const releases = manifest.versions.filter((item) => item.type === "release").slice(0, 35).map((item) => ({ id: item.id, releaseTime: item.releaseTime }));
      return send(res, 200, { latest: manifest.latest.release, versions: releases });
    }
    if (req.method === "GET" && url.pathname === "/api/status") {
      return send(res, 200, await buildStatus({ includeLogs: true }));
    }
    if (req.method === "GET" && url.pathname === "/api/events") return openEventStream(req, res);
    if (req.method === "GET" && url.pathname === "/api/servers") return send(res, 200, { servers: await listServers() });
    if (req.method === "GET" && url.pathname === "/api/files") return send(res, 200, await listServerFiles(url.searchParams.get("path") || ""));
    if (req.method === "GET" && url.pathname === "/api/server-icon") return serveServerIcon(res);
    if (req.method === "GET" && url.pathname === "/api/public-ip") return send(res, 200, await fetchJson("https://api.ipify.org?format=json"));
    if (req.method === "GET" && url.pathname === "/api/plugins/search") return send(res, 200, { plugins: await searchPlugins(url.searchParams.get("q") || "") });
    if (req.method === "POST" && url.pathname === "/api/plugins/install") return send(res, 200, { ok: true, plugin: await installPlugin(await body(req)) });
    if (req.method === "POST" && url.pathname === "/api/plugins/disable") { await disablePlugin((await body(req)).file); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/tunnel/start") { await startTunnel(await body(req)); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/tunnel/stop") { stopTunnel(); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/tools/playit/install") return send(res, 200, { ok: true, playit: await installPlayit() });
    if (req.method === "POST" && url.pathname === "/api/servers/new") return send(res, 200, { ok: true, ...(await createServerSlot()) });
    if (req.method === "POST" && url.pathname === "/api/servers/switch") { await switchServerInstance((await body(req)).id); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/server/delete") return send(res, 200, { ok: true, ...(await deleteActiveServer(await body(req))) });
    if (req.method === "POST" && url.pathname === "/api/files/open") return send(res, 200, { ok: true, path: await openServerFolder((await body(req)).path || "") });
    if (req.method === "POST" && url.pathname === "/api/install") { await install(await body(req)); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/start") { await startServer(); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/stop") { await stopServer(); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/restart") { await restartServer(); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/command") { command((await body(req)).command); return send(res, 200, { ok: true }); }
    if (req.method === "POST" && url.pathname === "/api/settings") return send(res, 200, { ok: true, config: await updateSettings(await body(req)) });
    if (req.method === "POST" && url.pathname === "/api/server-assets") return send(res, 200, { ok: true, config: await updateServerAssets(await body(req)) });
    if (req.method === "POST" && url.pathname === "/api/player") {
      const data = await body(req);
      const allowed = new Set(["op", "deop", "kick", "ban", "pardon", "whitelist add", "whitelist remove"]);
      if (!allowed.has(data.action)) throw new Error("Azione non consentita");
      if (!/^[A-Za-z0-9_]{3,16}$/.test(data.name || "")) throw new Error("Nome giocatore non valido");
      command(`${data.action} ${data.name}`);
      return send(res, 200, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/api/player-inspect") return send(res, 200, { ok: true, player: await inspectPlayer((await body(req)).name) });
    if (req.method === "POST" && url.pathname === "/api/backup") return send(res, 200, { ok: true, name: await backup() });
    return send(res, 404, { error: "Endpoint non trovato" });
  }

  async function handle(req, res) {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const isApi = url.pathname.startsWith("/api/");

    // The agent controls the local machine, so only same-origin callers may reach
    // the API. This blocks any other page on this machine from driving the server.
    if (isApi) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}`) {
        return send(res, 403, { error: "Origine non consentita" });
      }
    }

    try {
      if (isApi) return await handleApi(req, res, url);
      if (req.method === "GET" || req.method === "HEAD") return await serveStatic(req, res, url.pathname);
      res.statusCode = 405;
      return res.end("Method not allowed");
    } catch (error) {
      addLog(`[CraftPilot] ${error.message}`, "stderr");
      if (isApi) return send(res, 400, { error: error.message || "Errore inatteso" });
      res.statusCode = 500;
      return res.end("Errore interno");
    }
  }

  const server = http.createServer(handle);
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => { server.removeListener("error", reject); resolve(); });
  });

  const actualPort = server.address().port;

  async function close() {
    if (minecraft) {
      try { command("stop"); } catch {}
      await waitForExit(10_000);
    }
    stopTunnel();
    stopStatusTimer();
    // An open event stream keeps the socket alive, so server.close() would hang.
    for (const client of eventClients) {
      try { client.end(); } catch {}
    }
    eventClients.clear();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, port: actualPort, url: `http://${host}:${actualPort}/`, dataDir: ROOT, close };
}
