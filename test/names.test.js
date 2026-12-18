import test from "node:test";
import assert from "node:assert/strict";
import { sanitizeNames, validateRename } from "../lib/names.js";

test("validates and trims a rename payload", () => {
  assert.deepEqual(
    validateRename({ ip: "::ffff:100.64.0.10", name: "  Laptop  " }),
    { ok: true, ip: "100.64.0.10", name: "Laptop" },
  );
  assert.deepEqual(
    validateRename({ ip: "fd7a::2", name: "Rack box" }),
    { ok: true, ip: "fd7a::2", name: "Rack box" },
  );
});

test("allows an empty name to clear an override", () => {
  assert.deepEqual(
    validateRename({ ip: "100.64.0.10", name: "   " }),
    { ok: true, ip: "100.64.0.10", name: "" },
  );
});

test("rejects malformed rename payloads", () => {
  const badPayloads = [
    null,
    [],
    "10.0.0.5",
    { name: "Laptop" },
    { ip: "", name: "Laptop" },
    { ip: "not-an-ip", name: "Laptop" },
    { ip: "100.64.0.10" },
    { ip: "100.64.0.10", name: 42 },
    { ip: "100.64.0.10", name: "x".repeat(65) },
    { ip: "100.64.0.10", name: "line\nbreak" },
    { ip: "100.64.0.10", name: "null\u0000byte" },
  ];
  for (const payload of badPayloads) {
    const result = validateRename(payload);
    assert.equal(result.ok, false, JSON.stringify(payload));
    assert.equal(typeof result.error, "string");
  }
  assert.equal(validateRename({ ip: "100.64.0.10", name: "x".repeat(64) }).ok, true);
});

test("sanitizes stored names, dropping invalid entries", () => {
  assert.deepEqual(
    sanitizeNames({
      "::ffff:10.0.0.5": "  Laptop  ",
      "fd7a::2": "Desk",
      "bad-ip": "Nope",
      "10.0.0.6": "",
      "10.0.0.7": 5,
      "10.0.0.8": "a".repeat(65),
      "10.0.0.9": "bad\tname",
    }),
    { "10.0.0.5": "Laptop", "fd7a::2": "Desk" },
  );
  assert.deepEqual(sanitizeNames(null), {});
  assert.deepEqual(sanitizeNames(["nope"]), {});
});
