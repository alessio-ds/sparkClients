# sparkClients

Read-only per-client activity for a TensorFold model container, meant to run alongside
[sparkDash](https://github.com/MiaAI-Lab/sparkDash). sparkDash monitors the host and model;
sparkClients adds a focused view of which connected devices are using the model endpoints.

## Setup

Copy `.env.example` to `.env` and fill in the values:

- `SPARKCLIENTS_TOKEN`: a long random token used by the dashboard and API.
- `MODEL_CONTAINER`: the name of the TensorFold model container whose Docker log is read.
- `LLM_PORT`: the model port on the host (default `8888`).

You can save the same token in `ACCESS-TOKEN.txt` (ignored by Git) for easy retrieval.
Then start the service:

```bash
docker compose up -d --build
```

Open:

- tailnet or LAN: `http://<host-ip>:5556`
- local: `http://127.0.0.1:5556`

The remote page asks for the access token once and stores it in browser localStorage.

## What it reads

The model container's Docker access log:

```
[tensorfold] 100.64.0.10 "POST /v1/chat/completions HTTP/1.1" 200 -
```

It does not call the model, change its container, or use the Docker socket. The mount is
read-only. “Connected now” comes from established TCP peers on the model port, and names
come from the Tailscale local API.

## Renaming devices

Click a “Connected now” chip or a client name in the Clients table to open the rename
dialog. Leave the field empty and save to clear the override and return to the detected
name. Overrides are keyed by client IP and saved in `/app/data/names.json` inside the
`sparkclients-data` named volume, so they are shared across browsers and survive container
recreates. The rename endpoint is `PUT /api/names` and uses the same access token check as
the rest of the dashboard.

## Operate

```bash
# start / rebuild after a code change
docker compose up -d --build

# after editing .env (token, container name)
docker compose up -d --force-recreate

# status
docker ps --filter name=sparkClients
docker logs --tail 40 sparkClients

# stop / remove
docker compose down
```

`restart: always` makes it start with Docker at boot alongside sparkDash. It waits for the
model log and begins collecting when the container appears.

## Limits

- Counts are completed requests; the log is written when a response finishes.
- A keep-alive socket can show as connected while idle.
- The engine's completion line has no client IP, so token usage is not attributed per IP.
- Activity state is in memory; a restart re-reads the active log plus rotated log files, so
  the 24 h window survives a recreate. Device renames are persisted separately in the named
  volume.
- `docker compose down -v` removes the `sparkclients-data` volume and therefore the saved
  device renames.

## Tests

Run the tests in the Node image:

```bash
docker run --rm -v "$PWD":/app -w /app node:22-alpine node --test
```
