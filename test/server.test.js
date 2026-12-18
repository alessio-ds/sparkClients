import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const MODEL_IP = "100.64.0.10";

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, description, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${description}${lastError ? `: ${lastError.message}` : ""}`);
}

async function startServer(env) {
  const port = await freePort();
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BIND_HOST: "127.0.0.1",
      MODEL_CONTAINER: "test-model",
      LLM_PORT: "1",
      TAIL_POLL_MS: "20",
      CONNECTED_POLL_MS: "60000",
      NAMES_POLL_MS: "60000",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let logs = "";
  child.stdout.on("data", (chunk) => { logs += chunk; });
  child.stderr.on("data", (chunk) => { logs += chunk; });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      const response = await fetch(`${baseUrl}/health`);
      return response.ok;
    }, "server health");
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`${error.message}\n${logs}`);
  }
  return {
    baseUrl,
    child,
    logs: () => logs,
    async stop() {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      await Promise.race([
        new Promise((resolve) => child.once("exit", resolve)),
        sleep(2_000).then(() => child.kill("SIGKILL")),
      ]);
    },
  };
}

async function makeFakeLog(root, count = 3) {
  const containerId = "abc123";
  const containersDir = path.join(root, "containers");
  const containerDir = path.join(containersDir, containerId);
  await fs.mkdir(containerDir, { recursive: true });
  await fs.writeFile(
    path.join(containerDir, "config.v2.json"),
    JSON.stringify({ Name: "/test-model" }),
  );
  const lines = Array.from({ length: count }, () =>
    JSON.stringify({
      log: `[tensorfold] ${MODEL_IP} "POST /v1/chat/completions HTTP/1.1" 200 -\n`,
      time: new Date().toISOString(),
    }),
  );
  await fs.writeFile(path.join(containerDir, `${containerId}-json.log`), `${lines.join("\n")}\n`);
  return containersDir;
}

test("renames persist through the API and survive restart", { timeout: 20_000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "sparkclients-"));
  const dataFile = path.join(root, "data", "names.json");
  const containersDir = await makeFakeLog(root);
  const env = {
    DOCKER_CONTAINERS_DIR: containersDir,
    TAILSCALE_SOCKET: path.join(root, "missing.sock"),
    DATA_FILE: dataFile,
  };
  let server = await startServer(env);
  try {
    const clients = await waitFor(async () => {
      const response = await fetch(`${server.baseUrl}/api/clients`);
      const body = await response.json();
      const client = body.clients?.find((entry) => entry.ip === MODEL_IP);
      return client?.lastSeenAt ? body : null;
    }, "fake client event");
    const original = clients.clients.find((entry) => entry.ip === MODEL_IP);
    assert.equal(original.name, null);
    assert.equal(original.sessions24h, 3);

    const renameResponse = await fetch(`${server.baseUrl}/api/names`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip: MODEL_IP, name: "  Studio Mac  " }),
    });
    assert.equal(renameResponse.status, 200);
    const renamed = await renameResponse.json();
    const renamedClient = renamed.clients.find((entry) => entry.ip === MODEL_IP);
    assert.equal(renamedClient.name, "Studio Mac");
    assert.equal(renamedClient.sessions24h, 3);
    assert.equal(renamed.recent[0].name, "Studio Mac");
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, "utf8")), {
      [MODEL_IP]: "Studio Mac",
    });

    await server.stop();
    server = await startServer(env);
    const afterRestart = await waitFor(async () => {
      const response = await fetch(`${server.baseUrl}/api/clients`);
      const body = await response.json();
      return body.clients?.find((entry) => entry.ip === MODEL_IP)?.name === "Studio Mac"
        ? body
        : null;
    }, "persisted rename after restart");
    assert.equal(
      afterRestart.clients.find((entry) => entry.ip === MODEL_IP).name,
      "Studio Mac",
    );

    const invalidResponse = await fetch(`${server.baseUrl}/api/names`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip: "not-an-ip", name: "Nope" }),
    });
    assert.equal(invalidResponse.status, 400);
    assert.equal(typeof (await invalidResponse.json()).error, "string");
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, "utf8")), {
      [MODEL_IP]: "Studio Mac",
    });

    const clearResponse = await fetch(`${server.baseUrl}/api/names`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip: MODEL_IP, name: "   " }),
    });
    assert.equal(clearResponse.status, 200);
    const cleared = await clearResponse.json();
    assert.equal(cleared.clients.find((entry) => entry.ip === MODEL_IP).name, null);
    assert.deepEqual(JSON.parse(await fs.readFile(dataFile, "utf8")), {});
  } catch (error) {
    error.message += `\nserver logs:\n${server.logs()}`;
    throw error;
  } finally {
    await server.stop();
    await fs.rm(root, { recursive: true, force: true });
  }
});
