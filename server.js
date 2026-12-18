import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  aggregate,
  isLoopback,
  normalizeIp,
  orderLogFiles,
  parseAccessLine,
  parseSsOutput,
  tailscaleNames,
} from "./lib/activity.js";
import { sanitizeNames, validateRename } from "./lib/names.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HERE, "public");

const PORT = Number(process.env.PORT || 5556);
const BIND_HOST = process.env.BIND_HOST || "0.0.0.0";
const TOKEN = String(process.env.SPARKCLIENTS_TOKEN || "").trim();
const MODEL_CONTAINER = String(process.env.MODEL_CONTAINER || "tensorfold").trim();
const DOCKER_CONTAINERS_DIR = process.env.DOCKER_CONTAINERS_DIR || "/var/lib/docker/containers";
const TAILSCALE_SOCKET = process.env.TAILSCALE_SOCKET || "/var/run/tailscale/tailscaled.sock";
const LLM_PORT = Number(process.env.LLM_PORT || 8888);
const RETENTION_MS = Number(process.env.RETENTION_HOURS || 24) * 3_600_000;
const MAX_EVENTS = Number(process.env.MAX_EVENTS || 50_000);
const BACKFILL_BYTES = Number(process.env.BACKFILL_BYTES || 64 * 1024 * 1024);
const TAIL_POLL_MS = Number(process.env.TAIL_POLL_MS || 1_000);
const CONNECTED_POLL_MS = Number(process.env.CONNECTED_POLL_MS || 5_000);
const NAMES_POLL_MS = Number(process.env.NAMES_POLL_MS || 30_000);
const REDISCOVER_MS = Number(process.env.REDISCOVER_MS || 30_000);
const DATA_FILE = process.env.DATA_FILE || path.join(HERE, "data", "names.json");
const MAX_BODY_BYTES = 4 * 1024;

const events = [];
const state = {
  logPath: null,
  logFiles: [],
  inode: null,
  offset: 0,
  carry: "",
  skipFirstLine: false,
  reading: false,
  lastDiscover: 0,
  lastReadAt: null,
  sourceError: null,
  connectedIps: new Set(),
  connectedError: null,
  names: {},
  namesAvailable: false,
  namesError: null,
  customNames: {},
};

// ─── Tail Docker's JSON access log ──────────────────────────────────────────

async function discoverLog() {
  state.lastDiscover = Date.now();
  try {
    const entries = await fsp.readdir(DOCKER_CONTAINERS_DIR, { withFileTypes: true });
    const matches = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(DOCKER_CONTAINERS_DIR, entry.name);
      let config;
      try {
        config = JSON.parse(await fsp.readFile(path.join(dir, "config.v2.json"), "utf8"));
      } catch {
        continue;
      }
      const name = String(config.Name || "").replace(/^\//, "");
      if (name !== MODEL_CONTAINER) continue;
      const base = `${entry.name}-json.log`;
      const candidate = path.join(dir, base);
      try {
        await fsp.access(candidate, fs.constants.R_OK);
        const stat = await fsp.stat(candidate);
        // Rotation leaves older history in `.1`, `.2`, …; read those too on startup.
        const files = orderLogFiles(await fsp.readdir(dir), base).map((file) =>
          path.join(dir, file),
        );
        matches.push({ candidate, files, mtime: stat.mtimeMs, size: stat.size });
      } catch {
        continue;
      }
    }
    if (!matches.length) {
      state.sourceError = `container ${MODEL_CONTAINER} not found`;
      state.logPath = null;
      state.inode = null;
      return false;
    }
    // A recreated container can leave the old log directory behind; the active file
    // is the one still being written.
    matches.sort((a, b) => b.mtime - a.mtime || b.size - a.size);
    const best = matches[0];
    state.logFiles = best.files;
    if (best.candidate !== state.logPath) {
      state.logPath = best.candidate;
      state.inode = null;
      state.offset = 0;
      state.carry = "";
      state.skipFirstLine = false;
    }
    state.sourceError = null;
    return true;
  } catch (err) {
    state.sourceError = err.message || "cannot read the Docker container directory";
    return false;
  }
}

function handleLine(line, cutoff = null) {
  if (!line.trim()) return;
  let record;
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof record?.log !== "string") return;
  const event = parseAccessLine(record.log, record.time);
  if (!event) return;
  if (cutoff !== null && event.t < cutoff) return;
  events.push(event);
  if (events.length > MAX_EVENTS) events.splice(0, events.length - MAX_EVENTS);
}

/** Read a complete file line by line; returns the trailing partial line, if any. */
async function forEachLine(file, onLine) {
  const stream = fs.createReadStream(file, { encoding: "utf8" });
  let buffer = "";
  for await (const chunk of stream) {
    buffer += chunk;
    if (buffer.length > 2 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) onLine(line);
  }
  return buffer;
}

/**
 * Seed the event buffer from rotated logs, then let the tailer read the active file
 * from byte 0. Without this, recreating the container loses everything older than
 * the current 100 MB log file even though it is still inside the 24 h window.
 */
async function backfillRotatedLogs() {
  if (!state.logPath) return;
  const cutoff = Date.now() - RETENTION_MS;
  for (const file of state.logFiles) {
    if (file === state.logPath) continue;
    try {
      await forEachLine(file, (line) => handleLine(line, cutoff));
    } catch (err) {
      console.warn(`[sparkClients] backfill ${path.basename(file)}: ${err.message}`);
    }
  }
  pruneEvents();
  state.carry = "";
  state.skipFirstLine = false;
  state.offset = 0;
  try {
    state.inode = (await fsp.stat(state.logPath)).ino;
  } catch {
    state.inode = null;
  }
}

function pruneEvents() {
  const cutoff = Date.now() - RETENTION_MS;
  let drop = 0;
  while (drop < events.length && events[drop].t < cutoff) drop += 1;
  if (drop) events.splice(0, drop);
}

async function readNewBytes() {
  if (state.reading) return;
  state.reading = true;
  try {
    if (!state.logPath || Date.now() - state.lastDiscover >= REDISCOVER_MS) {
      await discoverLog();
      if (!state.logPath) return;
    }

    let stat;
    try {
      stat = await fsp.stat(state.logPath);
    } catch {
      state.logPath = null;
      state.inode = null;
      await discoverLog();
      return;
    }

    if (state.inode === null) {
      state.inode = stat.ino;
      state.offset = Math.max(0, stat.size - BACKFILL_BYTES);
      state.skipFirstLine = state.offset > 0;
    }
    if (stat.ino !== state.inode) {
      state.inode = stat.ino;
      state.offset = 0;
      state.carry = "";
      state.skipFirstLine = false;
    }
    if (stat.size < state.offset) {
      state.offset = 0;
      state.carry = "";
      state.skipFirstLine = false;
    }
    if (stat.size <= state.offset) {
      state.lastReadAt = Date.now();
      return;
    }

    // A backfill starts mid-line; advance to the next newline before parsing.
    if (state.skipFirstLine) {
      const probeSize = Math.min(64 * 1024, stat.size - state.offset);
      const handle = await fsp.open(state.logPath, "r");
      try {
        const probe = Buffer.alloc(probeSize);
        const { bytesRead } = await handle.read(probe, 0, probeSize, state.offset);
        const newline = probe.subarray(0, bytesRead).indexOf(0x0a);
        state.offset += newline >= 0 ? newline + 1 : bytesRead;
      } finally {
        await handle.close();
      }
      state.skipFirstLine = false;
      if (state.offset >= stat.size) return;
    }

    const start = state.offset;
    const end = stat.size - 1;
    state.offset = stat.size;

    const stream = fs.createReadStream(state.logPath, { start, end, encoding: "utf8" });
    let buffer = state.carry;
    for await (const chunk of stream) {
      buffer += chunk;
      if (buffer.length > 2 * 1024 * 1024) buffer = buffer.slice(-1024 * 1024);
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    }
    state.carry = buffer;
    state.lastReadAt = Date.now();
    pruneEvents();
    state.sourceError = null;
  } catch (err) {
    state.sourceError = err.message || "log read failed";
  } finally {
    state.reading = false;
  }
}

// ─── Host probes ────────────────────────────────────────────────────────────

async function pollConnected() {
  try {
    const { stdout } = await execFileAsync(
      "ss",
      ["-H", "-tn", "state", "established", `( sport = :${LLM_PORT} )`],
      { timeout: 4_000, maxBuffer: 1024 * 1024 },
    );
    state.connectedIps = new Set(parseSsOutput(stdout));
    state.connectedError = null;
  } catch (err) {
    state.connectedError = err.message || "ss failed";
  }
}

function readTailscaleStatus() {
  return new Promise((resolve, reject) => {
    const request = http.get(
      {
        socketPath: TAILSCALE_SOCKET,
        path: "/localapi/v0/status",
        headers: { Host: "local-tailscaled.sock" },
        timeout: 4_000,
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { text += chunk; });
        response.on("end", () => {
          if (response.statusCode !== 200) {
            reject(new Error(`tailscale status HTTP ${response.statusCode}`));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error("invalid tailscale status JSON"));
          }
        });
      },
    );
    request.on("timeout", () => request.destroy(new Error("tailscale status timed out")));
    request.on("error", reject);
  });
}

async function pollNames() {
  try {
    state.names = tailscaleNames(await readTailscaleStatus());
    state.namesAvailable = true;
    state.namesError = null;
  } catch (err) {
    state.namesAvailable = false;
    state.namesError = err.message || "tailscale status unavailable";
  }
}

// ─── Custom device names ────────────────────────────────────────────────────

let namesQueue = Promise.resolve();

async function loadCustomNames() {
  try {
    state.customNames = sanitizeNames(JSON.parse(await fsp.readFile(DATA_FILE, "utf8")));
  } catch (err) {
    if (err.code !== "ENOENT") {
      console.warn(`[sparkClients] names file ${DATA_FILE}: ${err.message}`);
    }
    state.customNames = {};
  }
}

/** Serialize saves so concurrent renames cannot overwrite each other's changes. */
function updateCustomName(ip, name) {
  const run = namesQueue.catch(() => {}).then(async () => {
    const next = { ...state.customNames };
    if (name) next[ip] = name;
    else delete next[ip];
    await fsp.mkdir(path.dirname(DATA_FILE), { recursive: true });
    const tmp = `${DATA_FILE}.${process.pid}.tmp`;
    await fsp.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    await fsp.rename(tmp, DATA_FILE);
    state.customNames = next;
  });
  namesQueue = run;
  return run;
}

// ─── HTTP ───────────────────────────────────────────────────────────────────

function isLoopbackAddress(address) {
  const ip = normalizeIp(address || "");
  return isLoopback(ip) || ip === "::ffff:127.0.0.1";
}

function authorized(request) {
  if (!TOKEN) return true;
  if (isLoopbackAddress(request.socket.remoteAddress)) return true;
  const header = String(request.headers.authorization || "");
  const match = /^Bearer\s+(.+)$/.exec(header);
  if (!match) return false;
  const supplied = Buffer.from(match[1]);
  const expected = Buffer.from(TOKEN);
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function commonHeaders(response) {
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Referrer-Policy", "no-referrer");
}

function sendJson(response, status, payload) {
  const body = JSON.stringify(payload);
  commonHeaders(response);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  response.end(body);
}

function readJsonBody(request, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let done = false;
    let size = 0;
    const chunks = [];
    request.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        const err = new Error("Request body too large");
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        const err = new Error("Invalid JSON body");
        err.status = 400;
        reject(err);
      }
    });
    request.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml"]],
]);

async function sendStatic(response, file, type, headOnly) {
  try {
    const body = await fsp.readFile(path.join(PUBLIC_DIR, file));
    commonHeaders(response);
    response.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "Content-Length": body.length,
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(headOnly ? undefined : body);
  } catch {
    sendJson(response, 404, { error: "Not found" });
  }
}

function snapshot() {
  const now = Date.now();
  pruneEvents();
  const displayNames = {
    "127.0.0.1": "local",
    "::1": "local",
    ...state.names,
    ...state.customNames,
  };
  const view = aggregate(events, {
    now,
    retentionMs: RETENTION_MS,
    connectedIps: state.connectedIps,
    names: displayNames,
  });
  return {
    generatedAt: new Date(now).toISOString(),
    source: {
      available: Boolean(state.logPath) && !state.sourceError,
      container: MODEL_CONTAINER,
      logPath: state.logPath ? path.basename(state.logPath) : null,
      error: state.sourceError,
      lastReadAt: state.lastReadAt ? new Date(state.lastReadAt).toISOString() : null,
    },
    connected: {
      available: state.connectedError === null,
      error: state.connectedError,
      clients: [...state.connectedIps]
        .sort()
        .map((ip) => ({ ip, name: displayNames[ip] || null })),
    },
    names: { available: state.namesAvailable, error: state.namesError },
    ...view,
  };
}

const server = http.createServer(async (request, response) => {
  const method = request.method || "GET";
  let pathname = "/";
  try {
    pathname = new URL(request.url || "/", "http://localhost").pathname;
  } catch {
    sendJson(response, 400, { error: "Bad request" });
    return;
  }

  if (pathname === "/health") {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    sendJson(response, 200, {
      ok: true,
      container: MODEL_CONTAINER,
      source: Boolean(state.logPath),
      connected: state.connectedIps.size,
      events: events.length,
    });
    return;
  }

  if (pathname === "/api/clients") {
    if (method !== "GET" && method !== "HEAD") {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: "Authentication required" });
      return;
    }
    sendJson(response, 200, snapshot());
    return;
  }

  if (pathname === "/api/names") {
    if (method !== "PUT") {
      sendJson(response, 405, { error: "Method not allowed" });
      return;
    }
    if (!authorized(request)) {
      sendJson(response, 401, { error: "Authentication required" });
      return;
    }
    let payload;
    try {
      payload = await readJsonBody(request);
    } catch (err) {
      sendJson(response, err.status || 400, { error: err.message || "Bad request" });
      return;
    }
    const rename = validateRename(payload);
    if (!rename.ok) {
      sendJson(response, 400, { error: rename.error });
      return;
    }
    try {
      await updateCustomName(rename.ip, rename.name);
    } catch (err) {
      console.warn(`[sparkClients] save names: ${err.message}`);
      sendJson(response, 500, { error: "Could not save device name" });
      return;
    }
    sendJson(response, 200, snapshot());
    return;
  }

  if (method !== "GET" && method !== "HEAD") {
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }

  const entry = STATIC_FILES.get(pathname);
  if (entry) {
    await sendStatic(response, entry[0], entry[1], method === "HEAD");
    return;
  }

  sendJson(response, 404, { error: "Not found" });
});

async function main() {
  await discoverLog();
  await loadCustomNames();
  server.listen(PORT, BIND_HOST, () => {
    console.log(`[sparkClients] listening on http://${BIND_HOST}:${PORT}`);
    console.log(`[sparkClients] container=${MODEL_CONTAINER} log=${state.logPath || "not found"}`);
    console.log(`[sparkClients] auth=${TOKEN ? "bearer" : "open"}`);
  });
  await backfillRotatedLogs();
  console.log(`[sparkClients] backfilled ${events.length} events from ${state.logFiles.length} log file(s)`);
  const tailTimer = setInterval(readNewBytes, TAIL_POLL_MS);
  const connectedTimer = setInterval(pollConnected, CONNECTED_POLL_MS);
  const namesTimer = setInterval(pollNames, NAMES_POLL_MS);
  tailTimer.unref();
  connectedTimer.unref();
  namesTimer.unref();
  void readNewBytes();
  void pollConnected();
  void pollNames();
}

function shutdown(signal) {
  console.log(`[sparkClients] ${signal}: shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3_000).unref();
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

main().catch((err) => {
  console.error(`[sparkClients] fatal: ${err.stack || err.message || err}`);
  process.exit(1);
});
