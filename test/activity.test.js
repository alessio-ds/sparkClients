import test from "node:test";
import assert from "node:assert/strict";
import {
  aggregate,
  isLoopback,
  normalizeIp,
  orderLogFiles,
  parseAccessLine,
  parseLogTime,
  parseSsOutput,
  tailscaleNames,
} from "../lib/activity.js";

test("orders Docker json log rotations oldest first", () => {
  assert.deepEqual(
    orderLogFiles(
      [
        "abc-json.log",
        "abc-json.log.2",
        "abc-json.log.10",
        "abc-json.log.1",
        "other-json.log",
        "abc-json.log.gz",
      ],
      "abc-json.log",
    ),
    ["abc-json.log.10", "abc-json.log.2", "abc-json.log.1", "abc-json.log"],
  );
});

test("parses a TensorFold access line", () => {
  const event = parseAccessLine(
    '[tensorfold] 100.64.0.10 "POST /v1/chat/completions HTTP/1.1" 200 -',
    "2026-12-09T07:43:39.695719207Z",
  );
  assert.deepEqual(event, {
    t: Date.parse("2026-12-09T07:43:39.695Z"),
    ip: "100.64.0.10",
    method: "POST",
    path: "/v1/chat/completions",
    status: 200,
    session: true,
  });
});

test("ignores polling endpoints and the log's own info lines", () => {
  assert.equal(
    parseAccessLine('[tensorfold] 127.0.0.1 "GET /v1/models HTTP/1.1" 200 -', "2026-12-09T07:43:39Z"),
    null,
  );
  assert.equal(
    parseAccessLine('[tensorfold] 127.0.0.1 "GET /health HTTP/1.1" 200 -', "2026-12-09T07:43:39Z"),
    null,
  );
  assert.equal(
    parseAccessLine(
      "[tensorfold] done chatcmpl-abc prompt=10 cached=0 tokens=2",
      "2026-12-09T07:43:39Z",
    ),
    null,
  );
});

test("parses a non-session request without marking it a session", () => {
  const event = parseAccessLine(
    '[tensorfold] 10.0.0.9 "GET /v1/models/example-model HTTP/1.1" 200 -',
    "2026-12-09T07:43:39Z",
  );
  assert.equal(event.method, "GET");
  assert.equal(event.session, false);
});

test("handles nanosecond and plain ISO timestamps", () => {
  assert.equal(
    parseLogTime("2026-12-09T07:43:39.695719207Z"),
    Date.parse("2026-12-09T07:43:39.695Z"),
  );
  assert.equal(parseLogTime("2026-12-09T07:43:39Z"), Date.parse("2026-12-09T07:43:39Z"));
  assert.ok(Number.isNaN(parseLogTime(undefined)));
});

test("normalizes IPv4-mapped addresses", () => {
  assert.equal(normalizeIp("::ffff:10.0.0.5"), "10.0.0.5");
  assert.equal(normalizeIp("[::1]"), "::1");
  assert.equal(isLoopback("127.0.0.1"), true);
  assert.equal(isLoopback("::1"), true);
  assert.equal(isLoopback("100.64.0.10"), false);
});

test("parses ss peers, including IPv6, and drops loopback", () => {
  const output = [
    "0 0 127.0.0.1:8888 127.0.0.1:57068",
    "0 0 100.64.0.1:8888 100.64.0.10:57026",
    "0 0 [fd7a::1]:8888 [fd7a::2]:41234",
    "0 0 100.64.0.1:8888 [::ffff:192.168.1.20]:5000",
  ].join("\n");
  assert.deepEqual(parseSsOutput(output), ["100.64.0.10", "192.168.1.20", "fd7a::2"]);
});

test("maps tailnet IPs to short names", () => {
  const names = tailscaleNames({
    Self: {
      HostName: "server.local",
      DNSName: "server.example.ts.net.",
      TailscaleIPs: ["100.64.0.1", "fd7a::1"],
    },
    Peer: {
      a: {
        HostName: "laptop",
        DNSName: "laptop.example.ts.net.",
        TailscaleIPs: ["100.64.0.10"],
      },
      b: { HostName: "workstation.local", TailscaleIPs: ["100.64.0.20"] },
    },
  });
  assert.deepEqual(names, {
    "100.64.0.1": "server",
    "fd7a::1": "server",
    "100.64.0.10": "laptop",
    "100.64.0.20": "workstation",
  });
});

test("aggregates session counts into the four windows", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const events = [
    { t: now - 30_000, ip: "a", method: "POST", path: "/v1/chat/completions", status: 200, session: true },
    { t: now - 5 * 60_000, ip: "a", method: "POST", path: "/v1/chat/completions", status: 200, session: true },
    { t: now - 30 * 60_000, ip: "a", method: "POST", path: "/v1/chat/completions", status: 200, session: true },
    { t: now - 2 * 3_600_000, ip: "a", method: "POST", path: "/v1/chat/completions", status: 200, session: true },
    { t: now - 10_000, ip: "b", method: "GET", path: "/v1/models/other", status: 500, session: false },
  ];
  const result = aggregate(events, {
    now,
    retentionMs: 24 * 3_600_000,
    connectedIps: new Set(["b"]),
    names: { a: "alpha" },
  });

  const a = result.clients.find((client) => client.ip === "a");
  assert.equal(a.name, "alpha");
  assert.equal(a.sessions1m, 1);
  assert.equal(a.sessions15m, 2);
  assert.equal(a.sessions1h, 3);
  assert.equal(a.sessions24h, 4);
  assert.equal(a.lastStatus, 200);
  assert.equal(a.connected, false);

  const b = result.clients.find((client) => client.ip === "b");
  assert.equal(b.connected, true);
  assert.equal(b.sessions24h, 0);
  assert.equal(b.lastStatus, 500);

  assert.equal(result.summary.sessions24h, 4);
  assert.equal(result.summary.clients24h, 1);
  assert.equal(result.summary.connected, 1);
  assert.equal(result.summary.events, 5);
  assert.equal(result.recent[0].ip, "b");
});

test("connected clients with no retained events still appear", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const result = aggregate([], {
    now,
    connectedIps: new Set(["10.0.0.7"]),
    names: { "10.0.0.7": "laptop" },
  });
  assert.deepEqual(result.clients, [
    {
      ip: "10.0.0.7",
      name: "laptop",
      connected: true,
      sessions1m: 0,
      sessions15m: 0,
      sessions1h: 0,
      sessions24h: 0,
      lastSeenAt: null,
      lastStatus: null,
    },
  ]);
});

test("drops events outside the retention window and in the future", () => {
  const now = Date.parse("2026-12-09T12:00:00Z");
  const result = aggregate(
    [
      { t: now - 25 * 3_600_000, ip: "old", status: 200, session: true },
      { t: now + 2 * 60_000, ip: "future", status: 200, session: true },
      { t: now - 1_000, ip: "ok", status: 200, session: true },
    ],
    { now, retentionMs: 24 * 3_600_000 },
  );
  assert.deepEqual(
    result.clients.map((client) => client.ip),
    ["ok"],
  );
});
