/**
 * Pure helpers for sparkClients: access-line parsing, aggregation and host probes.
 * No I/O here, so every rule can be tested with `node --test`.
 */

export const SESSION_PATHS = new Set([
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/responses",
  "/v1/embeddings",
]);

/** Polling endpoints are noise: sparkDash and health checks hit them every second. */
export const PROBE_PATHS = new Set(["/health", "/metrics", "/v1/models"]);

export const WINDOWS = [
  ["1m", 60_000],
  ["15m", 15 * 60_000],
  ["1h", 60 * 60_000],
  ["24h", 24 * 60 * 60_000],
];

// [tensorfold] 100.64.0.10 "POST /v1/chat/completions HTTP/1.1" 200 -
const ACCESS_RE =
  /^\[tensorfold\]\s+(\S+)\s+"([A-Z]+)\s+(\S+)\s+HTTP\/[\d.]+"\s+(\d{3})\b/;

/**
 * Order one container's Docker json log files oldest → newest: `.2`, `.1`, active.
 * Rotation shifts `.1` to `.2`, so a higher suffix is older. Compressed files are
 * not produced by this deployment's log config and are ignored.
 */
export function orderLogFiles(names, base) {
  const suffix = new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:\\.(\\d+))?$`);
  const entries = [];
  for (const name of names) {
    const match = suffix.exec(name);
    if (!match) continue;
    entries.push({ name, rank: match[1] ? Number(match[1]) : 0 });
  }
  return entries.sort((a, b) => b.rank - a.rank).map((entry) => entry.name);
}

/** Docker's nanosecond timestamps are longer than `Date.parse` reliably accepts. */
export function parseLogTime(value) {
  if (typeof value !== "string") return NaN;
  return Date.parse(value.replace(/(\.\d{3})\d+/, "$1"));
}

export function normalizeIp(value) {
  let ip = String(value || "").trim();
  if (ip.startsWith("[")) ip = ip.replace(/^\[|\]$/g, "");
  if (ip.startsWith("::ffff:")) ip = ip.slice(7);
  return ip;
}

export function isLoopback(value) {
  const ip = normalizeIp(value);
  return ip === "::1" || ip === "127.0.0.1" || ip.startsWith("127.");
}

/**
 * Parse one TensorFold access line. Returns null for probes and anything that is not
 * a regular request line, so the caller can keep the raw log untouched.
 */
export function parseAccessLine(line, timeIso) {
  if (typeof line !== "string") return null;
  const match = ACCESS_RE.exec(line.trimEnd());
  if (!match) return null;
  const [, ip, method, path, statusText] = match;
  if (PROBE_PATHS.has(path)) return null;
  const parsedTime = parseLogTime(timeIso);
  return {
    t: Number.isFinite(parsedTime) ? parsedTime : Date.now(),
    ip: normalizeIp(ip),
    method,
    path,
    status: Number(statusText),
    session: method === "POST" && SESSION_PATHS.has(path),
  };
}

/** Peer column of `ss -tn state established '( sport = :8888 )'`. */
export function parseSsOutput(text) {
  const found = new Set();
  for (const raw of String(text || "").split("\n")) {
    const line = raw.trim();
    if (!line || /^(Recv-Q|State)\b/i.test(line)) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 4) continue;
    const ip = peerIp(fields[3]);
    if (ip && !isLoopback(ip)) found.add(ip);
  }
  return [...found].sort();
}

function peerIp(peer) {
  if (!peer) return null;
  let host;
  if (peer.startsWith("[")) {
    const end = peer.indexOf("]");
    if (end < 0) return null;
    host = peer.slice(1, end);
  } else {
    const colon = peer.lastIndexOf(":");
    host = colon >= 0 ? peer.slice(0, colon) : peer;
  }
  return normalizeIp(host) || null;
}

function tailscaleNodeName(node) {
  const dns = typeof node?.DNSName === "string" ? node.DNSName.replace(/\.$/, "") : "";
  let name = null;
  if (dns) {
    const first = dns.split(".")[0];
    if (first && first !== "localhost") name = first;
  }
  if (!name) {
    const host = typeof node?.HostName === "string" ? node.HostName : "";
    name = host.replace(/\.local$/i, "") || null;
  }
  return name || null;
}

/** Map tailnet IP → short device name from a `tailscale status --json` document. */
export function tailscaleNames(status) {
  const names = {};
  const nodes = [];
  if (status && typeof status === "object") {
    if (status.Self) nodes.push(status.Self);
    if (status.Peer && typeof status.Peer === "object") nodes.push(...Object.values(status.Peer));
  }
  for (const node of nodes) {
    const name = tailscaleNodeName(node);
    if (!name) continue;
    const ips = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs : [];
    for (const value of ips) {
      const ip = normalizeIp(value);
      if (ip) names[ip] = name;
    }
  }
  return names;
}

/**
 * Build the API view from the retained events. Counts only completed sessions; last
 * seen/status comes from every non-probe request, so a client that only lists models
 * still appears as seen but with zero sessions.
 */
export function aggregate(events, options = {}) {
  const now = options.now ?? Date.now();
  const retentionMs = options.retentionMs ?? 24 * 60 * 60_000;
  const connectedIps = options.connectedIps ?? new Set();
  const names = options.names ?? {};
  const cutoff = now - retentionMs;

  const sorted = (Array.isArray(events) ? events : [])
    .filter((event) => event && Number.isFinite(event.t) && event.t >= cutoff && event.t <= now + 60_000)
    .sort((a, b) => a.t - b.t);

  const clients = new Map();
  for (const event of sorted) {
    let client = clients.get(event.ip);
    if (!client) {
      client = {
        ip: event.ip,
        name: names[event.ip] || null,
        connected: connectedIps.has(event.ip),
        sessions1m: 0,
        sessions15m: 0,
        sessions1h: 0,
        sessions24h: 0,
        lastSeenAt: 0,
        lastStatus: null,
      };
      clients.set(event.ip, client);
    }
    if (event.t > client.lastSeenAt) {
      client.lastSeenAt = event.t;
      client.lastStatus = event.status ?? null;
    }
    if (event.session) {
      for (const [key, ms] of WINDOWS) {
        if (event.t >= now - ms) client[`sessions${key}`] += 1;
      }
    }
  }

  // Connected sockets may have no request yet in the retained window.
  for (const ip of connectedIps) {
    if (clients.has(ip)) continue;
    clients.set(ip, {
      ip,
      name: names[ip] || null,
      connected: true,
      sessions1m: 0,
      sessions15m: 0,
      sessions1h: 0,
      sessions24h: 0,
      lastSeenAt: 0,
      lastStatus: null,
    });
  }

  const clientList = [...clients.values()].sort(
    (a, b) =>
      Number(b.connected) - Number(a.connected) ||
      b.sessions1h - a.sessions1h ||
      b.sessions24h - a.sessions24h ||
      b.lastSeenAt - a.lastSeenAt ||
      a.ip.localeCompare(b.ip),
  );

  const recent = [];
  for (let i = sorted.length - 1; i >= 0 && recent.length < 50; i -= 1) {
    const event = sorted[i];
    recent.push({
      time: new Date(event.t).toISOString(),
      ip: event.ip,
      name: names[event.ip] || null,
      method: event.method,
      path: event.path,
      status: event.status,
      session: Boolean(event.session),
    });
  }

  const sessions24h = clientList.reduce((sum, client) => sum + client.sessions24h, 0);
  return {
    clients: clientList.map((client) => ({
      ...client,
      lastSeenAt: client.lastSeenAt ? new Date(client.lastSeenAt).toISOString() : null,
    })),
    recent,
    summary: {
      clients24h: clientList.filter((client) => client.sessions24h > 0).length,
      sessions24h,
      connected: clientList.filter((client) => client.connected).length,
      events: sorted.length,
    },
  };
}
