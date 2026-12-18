# sparkClients — design

Date: 2026-12-09

## Intent

Show which clients are using a locally served TensorFold model, from any tailnet or LAN
device, without changing the model server or sparkDash's source. It is a companion to
[sparkDash](https://github.com/MiaAI-Lab/sparkDash).

## Why standalone (not a sparkDash fork)

sparkDash's built-in "Inference Traffic" card is deliberately designed to reject client
IPs, and its schema expects in-flight rows the engine does not expose. A fork would add
maintenance across upstream updates for one view. A small independent service keeps
sparkDash untouched and survives upstream updates.

Trade-off: a second URL (`:5556`) instead of a sidebar entry. The page is intentionally
one screen, so linking it is cheap.

## Data source

The only per-client data the engine publishes is its container access log:

```
[tensorfold] 100.64.0.10 "POST /v1/chat/completions HTTP/1.1" 200 -
```

The service reads the Docker JSON log file directly (read-only mount of
`/var/lib/docker/containers`), so it needs no Docker socket and no host install. It finds
the log by matching the `MODEL_CONTAINER` name in `config.v2.json`, tails it, and
re-discovers it if the container is recreated or the log rotates.

`/health` and `/metrics` are aggregate-only and carry no client identity, so they are not
used for this view. The log records completions, not starts: counts are completed
requests. `ss` against the host network namespace supplies "connected now".

## What the page shows

- Connected now: established TCP peers on the model port, with tailnet names.
- Per client: name, connected indicator, session counts for 1m / 15m / 1h / 24h, last seen,
  last status.
- Device names can be overridden by clicking a Connected chip or a client name. Overrides
  are keyed by IP, win over Tailscale names, and are saved in `/app/data/names.json` on the
  `sparkclients-data` named volume. Clearing the name deletes the override.
- Recent sessions: time, client, endpoint, status, newest first.
- Source status: whether the log and name lookups are available, so failures are visible
  rather than shown as zero.

Tailnet names come from the Tailscale LocalAPI over `/run/tailscale/tailscaled.sock`
(read-only), so no `tailscale` binary or nsenter is needed. LAN clients fall back to IP.
Display names prefer saved overrides from `PUT /api/names` over Tailscale names and
loopback defaults.

## Access and safety

- Bind `0.0.0.0:5556`; open on loopback, bearer token elsewhere.
- Token is configured with `SPARKCLIENTS_TOKEN` in `.env` (optionally saved in
  `ACCESS-TOKEN.txt`, mode 600). The page stores it in browser localStorage.
- Model log and Tailscale mounts are read-only; `cap_drop: ALL`, `read_only: true`,
  `no-new-privileges`. The only writable path is `/app/data` on the `sparkclients-data`
  named volume for device rename overrides.
- No model calls, no Docker control, and no writes to the model container.

## Boot

Own Docker Compose project `sparkClients` with `restart: always`. Docker is enabled at
boot, so the service returns with sparkDash after a reboot. It starts even if the model
container is not up yet and begins collecting when the log appears.

## Limits

- Counts are bounded by the 64 MB backfill and 24 h / 50 000-event retention in memory.
- A keep-alive socket can appear "connected" while idle; the page says so.
- No per-IP token accounting: the engine's `done` line has no client IP and correlating it
  under concurrency would be a guess.
- Activity state is in memory and resets on restart; the log backfill restores recent
  history. Device renames persist in the named volume until cleared or the volume is
  removed.
