/**
 * Pure helpers for dashboard device name overrides.
 * Keys are normalized client IPs; values are trimmed display names.
 */
import { isIP } from "node:net";
import { normalizeIp } from "./activity.js";

export const MAX_NAME_LENGTH = 64;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

/** Validate a `PUT /api/names` body. An empty trimmed name means "clear override". */
export function validateRename(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Request body must be a JSON object" };
  }
  const ip = normalizeIp(payload.ip);
  if (!ip || !isIP(ip)) {
    return { ok: false, error: "A valid IP address is required" };
  }
  if (typeof payload.name !== "string") {
    return { ok: false, error: "Name must be a string" };
  }
  const name = payload.name.trim();
  if (name.length > MAX_NAME_LENGTH) {
    return { ok: false, error: `Name must be ${MAX_NAME_LENGTH} characters or fewer` };
  }
  if (CONTROL_RE.test(name)) {
    return { ok: false, error: "Name cannot contain control characters" };
  }
  return { ok: true, ip, name };
}

/** Keep only valid IP → non-empty name entries from a loaded names file. */
export function sanitizeNames(value) {
  const names = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return names;
  for (const [rawIp, rawName] of Object.entries(value)) {
    if (typeof rawName !== "string") continue;
    const result = validateRename({ ip: rawIp, name: rawName });
    if (result.ok && result.name) names[result.ip] = result.name;
  }
  return names;
}
