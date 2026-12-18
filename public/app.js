const REFRESH_MS = 5_000;
const TOKEN_KEY = "sparkclients.token";

const state = {
  token: localStorage.getItem(TOKEN_KEY) || "",
  needsToken: false,
  loading: false,
  renameIp: null,
  savingName: false,
};

const $ = (id) => document.getElementById(id);

function show(id, visible) {
  $(id).classList.toggle("hidden", !visible);
}

function setBanner(message) {
  const banner = $("error-banner");
  if (!message) {
    show("error-banner", false);
    return;
  }
  banner.textContent = message;
  show("error-banner", true);
}

function relative(iso) {
  if (!iso) return "—";
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "—";
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 5) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function clock(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString();
}

function count(value) {
  return Number(value || 0).toLocaleString();
}

function statusBadge(status) {
  const value = Number(status);
  const badge = document.createElement("span");
  badge.className = "badge";
  if (!Number.isFinite(value)) {
    badge.classList.add("neutral");
    badge.textContent = "—";
  } else if (value >= 500) {
    badge.classList.add("bad");
    badge.textContent = String(value);
  } else if (value >= 400) {
    badge.classList.add("warn");
    badge.textContent = String(value);
  } else {
    badge.classList.add("ok");
    badge.textContent = String(value);
  }
  return badge;
}

function clientCell(name, ip) {
  const cell = document.createElement("td");
  const wrap = document.createElement("div");
  wrap.className = "client";
  if (name) {
    const strong = document.createElement("span");
    strong.className = "client-name";
    strong.textContent = name;
    wrap.appendChild(strong);
    const small = document.createElement("span");
    small.className = "client-ip";
    small.textContent = ip;
    wrap.appendChild(small);
  } else {
    const mono = document.createElement("span");
    mono.className = "mono";
    mono.textContent = ip;
    wrap.appendChild(mono);
  }
  cell.appendChild(wrap);
  return cell;
}

function textCell(text, className) {
  const cell = document.createElement("td");
  if (className) cell.className = className;
  cell.textContent = text;
  return cell;
}

function numCell(value) {
  return textCell(count(value), "num");
}

function dotCell(connected) {
  const cell = document.createElement("td");
  cell.className = "num";
  if (connected) {
    const dot = document.createElement("span");
    dot.className = "dot";
    dot.title = "connected";
    cell.appendChild(dot);
  } else {
    cell.className = "num muted";
    cell.textContent = "—";
  }
  return cell;
}

function statusCell(status) {
  const cell = document.createElement("td");
  cell.className = "num";
  cell.appendChild(statusBadge(status));
  return cell;
}

function clear(element) {
  while (element.firstChild) element.removeChild(element.firstChild);
}

function renderStats(data) {
  const stats = $("stats");
  clear(stats);
  const items = [
    ["Connected now", data.summary.connected, "established peers"],
    ["Clients (24h)", data.summary.clients24h, "unique clients"],
    ["Sessions (24h)", data.summary.sessions24h, "completed requests"],
    ["In buffer", data.summary.events, "retained events"],
  ];
  for (const [label, value, hint] of items) {
    const card = document.createElement("div");
    card.className = "stat";
    const labelEl = document.createElement("div");
    labelEl.className = "label";
    labelEl.textContent = label;
    const valueEl = document.createElement("div");
    valueEl.className = "value";
    valueEl.textContent = count(value);
    const hintEl = document.createElement("div");
    hintEl.className = "hint";
    hintEl.textContent = hint;
    card.append(labelEl, valueEl, hintEl);
    stats.appendChild(card);
  }
}

function renderConnected(data) {
  const box = $("connected");
  clear(box);
  const clients = data.connected.clients || [];
  $("connected-meta").textContent = `${clients.length} peer${clients.length === 1 ? "" : "s"}`;
  if (!data.connected.available) {
    $("connected-meta").textContent = data.connected.error || "connection view unavailable";
  }
  for (const client of clients) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "chip";
    const label = client.name || client.ip;
    chip.title = `Rename ${label}`;
    chip.setAttribute("aria-label", `Rename ${label}`);
    if (client.name) {
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = client.name;
      chip.appendChild(name);
    }
    const ip = document.createElement("span");
    ip.className = "ip";
    ip.textContent = client.ip;
    chip.appendChild(ip);
    chip.addEventListener("click", () => openRename(client.ip, client.name));
    box.appendChild(chip);
  }
  show("connected-empty", clients.length === 0);
}

function nameCell(client) {
  const cell = document.createElement("td");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "name-button";
  if (!client.name) button.classList.add("unnamed");
  button.textContent = client.name || "—";
  const label = client.name || client.ip;
  button.title = `Rename ${label}`;
  button.setAttribute("aria-label", `Rename ${label}`);
  button.addEventListener("click", () => openRename(client.ip, client.name));
  cell.appendChild(button);
  return cell;
}

function renderClients(data) {
  const body = $("clients");
  clear(body);
  const clients = data.clients || [];
  for (const client of clients) {
    const row = document.createElement("tr");
    const ip = textCell(client.ip, "mono");
    const name = nameCell(client);
    row.append(
      ip,
      name,
      dotCell(client.connected),
      numCell(client.sessions1m),
      numCell(client.sessions15m),
      numCell(client.sessions1h),
      numCell(client.sessions24h),
      textCell(relative(client.lastSeenAt)),
      statusCell(client.lastStatus),
    );
    body.appendChild(row);
  }
  show("clients-empty", clients.length === 0);
}

function renderRecent(data) {
  const body = $("recent");
  clear(body);
  const sessions = (data.recent || []).filter((event) => event.session);
  for (const event of sessions) {
    const row = document.createElement("tr");
    const label = event.name ? `${event.name} · ${event.ip}` : event.ip;
    row.append(
      textCell(clock(event.time)),
      textCell(label),
      textCell(event.path, "mono"),
      statusCell(event.status),
    );
    body.appendChild(row);
  }
  show("recent-empty", sessions.length === 0);
}

function render(data) {
  $("updated").textContent = `Updated ${clock(data.generatedAt)}`;
  renderStats(data);
  renderConnected(data);
  renderClients(data);
  renderRecent(data);

  const warnings = [];
  if (!data.source.available) warnings.push(`Model log: ${data.source.error || "not found"}`);
  if (!data.connected.available) warnings.push(`Connections: ${data.connected.error}`);
  setBanner(warnings.join(" · "));
}

function showToken(visible, rejected = false) {
  state.needsToken = visible;
  show("token-overlay", visible);
  show("token-error", visible && rejected);
  if (visible) {
    const input = $("token-input");
    input.value = "";
    setTimeout(() => input.focus(), 30);
  }
}

function openRename(ip, name) {
  state.renameIp = ip;
  $("rename-target").textContent = name ? `${name} · ${ip}` : ip;
  const input = $("rename-input");
  input.value = name || "";
  $("rename-error").textContent = "";
  show("rename-error", false);
  show("rename-overlay", true);
  setTimeout(() => {
    input.focus();
    input.select();
  }, 30);
}

function closeRename() {
  state.renameIp = null;
  show("rename-overlay", false);
}

async function saveRename(ip, name) {
  const headers = { "Content-Type": "application/json" };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  const response = await fetch("/api/names", {
    method: "PUT",
    headers,
    body: JSON.stringify({ ip, name }),
  });
  if (response.status === 401) {
    closeRename();
    showToken(true, Boolean(state.token));
    return null;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // The status code below is still enough to report a failure.
  }
  if (!response.ok) throw new Error(payload?.error || `HTTP ${response.status}`);
  return payload;
}

async function load() {
  if (state.loading || state.needsToken) return;
  state.loading = true;
  try {
    const headers = state.token ? { Authorization: `Bearer ${state.token}` } : {};
    const response = await fetch("/api/clients", { headers, cache: "no-store" });
    if (response.status === 401) {
      showToken(true, Boolean(state.token));
      return;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    state.needsToken = false;
    show("token-overlay", false);
    render(data);
  } catch (error) {
    setBanner(`Update failed: ${error.message}`);
  } finally {
    state.loading = false;
  }
}

$("refresh").addEventListener("click", () => {
  state.needsToken = false;
  void load();
});

$("token-form").addEventListener("submit", (event) => {
  event.preventDefault();
  state.token = $("token-input").value.trim();
  if (state.token) localStorage.setItem(TOKEN_KEY, state.token);
  else localStorage.removeItem(TOKEN_KEY);
  state.needsToken = false;
  show("token-overlay", false);
  void load();
});

$("token-clear").addEventListener("click", () => {
  state.token = "";
  localStorage.removeItem(TOKEN_KEY);
  $("token-input").value = "";
  show("token-error", false);
});

$("rename-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.savingName || !state.renameIp) return;
  const ip = state.renameIp;
  const name = $("rename-input").value.trim();
  const submit = $("rename-form").querySelector('button[type="submit"]');
  state.savingName = true;
  submit.disabled = true;
  show("rename-error", false);
  try {
    const data = await saveRename(ip, name);
    if (data) {
      closeRename();
      render(data);
    }
  } catch (error) {
    $("rename-error").textContent = error.message || "Could not save device name";
    show("rename-error", true);
  } finally {
    state.savingName = false;
    submit.disabled = false;
  }
});

$("rename-cancel").addEventListener("click", closeRename);

$("rename-overlay").addEventListener("click", (event) => {
  if (event.target === $("rename-overlay")) closeRename();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && state.renameIp) closeRename();
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void load();
});

setInterval(() => {
  if (!document.hidden) void load();
}, REFRESH_MS);

void load();
