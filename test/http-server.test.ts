import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { readJsonBody, startHttpMcpServer } from "../src/http-server.js";
import { PACKAGE_VERSION } from "../src/version.js";
import { createTestConfig } from "./helpers.js";

test("startHttpMcpServer refuses non-loopback host without authToken", async () => {
  const config = await createTestConfig();
  const previousToken = process.env.MOBILOOP_HTTP_TOKEN;
  delete process.env.MOBILOOP_HTTP_TOKEN;
  try {
    await assert.rejects(
      () =>
        startHttpMcpServer({
          host: "0.0.0.0",
          port: 0,
          config
        }),
      /Refusing to bind HTTP MCP server to non-loopback host "0\.0\.0\.0" without an authToken/
    );

    process.env.MOBILOOP_HTTP_TOKEN = "env-fallback-token";
    await assert.rejects(
      () =>
        startHttpMcpServer({
          host: "192.168.1.50",
          port: 0,
          authToken: "",
          config
        }),
      /Refusing to bind HTTP MCP server to non-loopback host "192\.168\.1\.50" without an authToken/
    );
  } finally {
    if (previousToken === undefined) {
      delete process.env.MOBILOOP_HTTP_TOKEN;
    } else {
      process.env.MOBILOOP_HTTP_TOKEN = previousToken;
    }
  }
});

test("HTTP MCP server serves /health metadata and returns 404 for unknown routes", async () => {
  const config = await createTestConfig({ toolProfile: "minimal", securityMode: "trusted" });
  const handle = await startHttpMcpServer({
    name: "mobiloop-http-test",
    host: "127.0.0.1",
    port: 0,
    authToken: "",
    config
  });

  try {
    assert.ok(handle.port > 0);
    assert.equal(handle.url, `http://127.0.0.1:${handle.port}/mcp`);
    assert.equal(handle.healthUrl, `http://127.0.0.1:${handle.port}/health`);

    const healthRes = await fetch(handle.healthUrl);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      ok: boolean;
      name: string;
      version: string;
      transport: string;
      toolCount: number;
      securityMode: string;
      toolProfile: string;
    };
    assert.deepEqual(health, {
      ok: true,
      name: "mobiloop-http-test",
      version: PACKAGE_VERSION,
      transport: "streamable-http",
      toolCount: health.toolCount,
      securityMode: "trusted",
      toolProfile: "minimal"
    });
    assert.ok(health.toolCount > 0);

    const notFoundRes = await fetch(`http://127.0.0.1:${handle.port}/does-not-exist`);
    assert.equal(notFoundRes.status, 404);
  } finally {
    await handle.close();
  }
});

test("HTTP MCP server enforces Bearer auth, Origin validation, and maxBodyBytes", async () => {
  const config = await createTestConfig();
  const secretToken = "test-bearer-secret-token-98765";
  const handle = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: secretToken,
    maxBodyBytes: 256,
    config
  });

  const initializePayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "raw-http-test", version: "1.0.0" }
    }
  });

  try {
    // Missing Authorization header -> 401
    const noAuthRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: initializePayload
    });
    assert.equal(noAuthRes.status, 401);

    // Wrong Bearer token -> 401
    const wrongAuthRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: "Bearer wrong-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: initializePayload
    });
    assert.equal(wrongAuthRes.status, 401);

    // Cross-origin browser request -> 403
    const evilOriginRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretToken}`,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: initializePayload
    });
    assert.equal(evilOriginRes.status, 403);

    // Spoofed localhost subdomain origin -> 403
    const spoofOriginRes = await fetch(handle.healthUrl, {
      headers: { Origin: "http://localhost.evil.example" }
    });
    assert.equal(spoofOriginRes.status, 403);

    // Loopback origin + valid Bearer token -> 200
    const validRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretToken}`,
        Origin: "http://127.0.0.1:5173",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: initializePayload
    });
    assert.equal(validRes.status, 200);
    const validText = await validRes.text();
    assert.match(validText, /"serverInfo"/);

    // Oversized POST payload -> 413
    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: { padding: "x".repeat(512) }
    });
    const tooLargeRes = await fetch(handle.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretToken}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: oversizedPayload
    });
    assert.equal(tooLargeRes.status, 413);
  } finally {
    await handle.close();
  }
});

test("Streamable HTTP MCP round-trip supports listTools, listPrompts, listResources, and policy.list_tools", async () => {
  const config = await createTestConfig({ requireApproval: false });
  const artifactPath = path.join(config.artifactsDir, "reports", "http-smoke.json");
  await fs.mkdir(path.dirname(artifactPath), { recursive: true });
  await fs.writeFile(artifactPath, JSON.stringify({ ok: true }), "utf8");

  const token = "roundtrip-secret-token";
  const handle = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: token,
    config
  });

  const client = new Client({ name: "mobiloop-http-client-test", version: "1.0.0" });
  const clientTransport = new StreamableHTTPClientTransport(new URL(handle.url), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    }
  });

  try {
    await client.connect(clientTransport);

    const listedTools = await client.listTools();
    assert.ok(listedTools.tools.length > 0);
    assert.ok(listedTools.tools.some((tool) => tool.name === "policy.list_tools"));

    const listedPrompts = await client.listPrompts();
    assert.deepEqual(
      listedPrompts.prompts.map((prompt) => prompt.name),
      [
        "mobile-qa-smoke",
        "mobile-security-audit",
        "mobile-fix-and-retest",
        "mobile-release-readiness"
      ]
    );

    const listedResources = await client.listResources();
    assert.ok(
      listedResources.resources.some(
        (resource) => resource.uri === "mobiloop://artifacts/reports/http-smoke.json"
      )
    );

    const callResult = await client.callTool({
      name: "policy.list_tools",
      arguments: {}
    });
    assert.equal(callResult.isError, undefined);
    const textContent = (callResult.content as Array<{ type: string; text?: string }>)
      .map((entry) => entry.text ?? "")
      .join("");
    const parsed = JSON.parse(textContent) as {
      tools: Array<{ name: string; policy: { riskLevel: string } }>;
    };
    assert.ok(Array.isArray(parsed.tools));
    assert.ok(parsed.tools.length > 0);
    assert.ok(parsed.tools.some((entry) => entry.name === "policy.list_tools"));
  } finally {
    await Promise.allSettled([client.close(), clientTransport.close()]);
    await handle.close();
  }
});

test("HTTP MCP server enforces streaming maxBodyBytes and rejects unsupported methods with 405", async () => {
  const config = await createTestConfig();
  const handle = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "",
    maxBodyBytes: 64,
    config
  });

  try {
    const putRes = await fetch(handle.url, { method: "PUT" });
    assert.equal(putRes.status, 405);

    const chunkedStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: handle.port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Transfer-Encoding": "chunked",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream"
          }
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        }
      );
      req.on("error", reject);
      req.write('{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"a":"');
      req.end(`${"z".repeat(128)}"}}`);
    });
    assert.equal(chunkedStatus, 413);
  } finally {
    await handle.close();
  }
});

test("CLI serve-http starts server with --token-env, omits secret from stdout, and exits cleanly on SIGTERM", async () => {
  const config = await createTestConfig();
  const currentFile = fileURLToPath(import.meta.url);
  const isTs = currentFile.endsWith(".ts");
  const cliEntry = path.resolve(
    path.dirname(currentFile),
    isTs ? "../src/cli.ts" : "../src/cli.js"
  );
  const cliArgs = [
    ...(isTs ? process.execArgv : []),
    cliEntry,
    "serve-http",
    "--host",
    "127.0.0.1",
    "--port",
    "0",
    "--token-env",
    "CUSTOM_MOBILOOP_TEST_TOKEN"
  ];

  const secret = "cli-super-secret-token-424242";
  const child = spawn(process.execPath, cliArgs, {
    env: {
      ...process.env,
      MOBILOOP_WORKSPACE_ROOT: config.workspaceRoot,
      CUSTOM_MOBILOOP_TEST_TOKEN: secret
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const startupRaw = await new Promise<string>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timeout = setTimeout(() => {
        reject(new Error(`Timed out waiting for serve-http startup. stderr: ${stderr}`));
      }, 10_000);

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        try {
          JSON.parse(stdout);
          clearTimeout(timeout);
          resolve(stdout);
        } catch {
          // Wait for full JSON object.
        }
      });
      child.once("exit", (code) => {
        clearTimeout(timeout);
        reject(new Error(`CLI exited early with code ${code}. stderr: ${stderr}`));
      });
    });

    assert.equal(startupRaw.includes(secret), false);
    const startup = JSON.parse(startupRaw) as {
      ok: boolean;
      transport: string;
      host: string;
      port: number;
      url: string;
      healthUrl: string;
      authEnabled: boolean;
      tokenEnv: string | null;
    };
    assert.equal(startup.ok, true);
    assert.equal(startup.transport, "streamable-http");
    assert.equal(startup.host, "127.0.0.1");
    assert.ok(startup.port > 0);
    assert.equal(startup.authEnabled, true);
    assert.equal(startup.tokenEnv, "CUSTOM_MOBILOOP_TEST_TOKEN");

    const healthRes = await fetch(startup.healthUrl);
    assert.equal(healthRes.status, 200);

    const unauthRes = await fetch(startup.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
    });
    assert.equal(unauthRes.status, 401);

    const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
      (resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error("CLI did not exit on SIGTERM")), 5_000);
        child.once("exit", (code, signal) => {
          clearTimeout(timeout);
          resolve({ code, signal });
        });
        child.kill("SIGTERM");
      }
    );
    if (process.platform === "win32") {
      assert.ok(exitResult.code === 0 || exitResult.signal === "SIGTERM");
    } else {
      assert.equal(exitResult.code, 0);
    }
  } finally {
    if (child.exitCode === null) {
      child.kill("SIGKILL");
    }
  }
});

test("readJsonBody settles cleanly on aborted/premature close without leaking listeners and server stays healthy", async () => {
  const makeFakeReq = () => {
    const emitter = new EventEmitter() as EventEmitter & {
      headers: Record<string, string | undefined>;
      complete: boolean;
      aborted: boolean;
      destroyed: boolean;
      pause: () => void;
    };
    emitter.headers = {};
    emitter.complete = false;
    emitter.aborted = false;
    emitter.destroyed = false;
    emitter.pause = () => {};
    return emitter;
  };

  // 1. Aborted mid-body settles and detaches all listeners
  const abortedReq = makeFakeReq();
  const abortedPromise = readJsonBody(abortedReq as unknown as http.IncomingMessage, 1024);
  abortedReq.emit("data", Buffer.from('{"partial":'));
  abortedReq.aborted = true;
  abortedReq.emit("aborted");
  const abortedResult = await abortedPromise;
  assert.equal(abortedResult.ok, false);
  if (!abortedResult.ok) {
    assert.equal(abortedResult.status, 400);
    assert.equal(abortedResult.closeConnection, true);
  }
  for (const event of ["data", "end", "error", "aborted", "close"]) {
    assert.equal(abortedReq.listenerCount(event), 0, `Listener leaked for "${event}"`);
  }

  // 2. Premature close (complete === false, no end event) settles and detaches all listeners
  const closedReq = makeFakeReq();
  const closedPromise = readJsonBody(closedReq as unknown as http.IncomingMessage, 1024);
  closedReq.emit("data", Buffer.from('{"half":1'));
  closedReq.emit("close");
  const closedResult = await closedPromise;
  assert.equal(closedResult.ok, false);
  if (!closedResult.ok) {
    assert.equal(closedResult.status, 400);
    assert.equal(closedResult.closeConnection, true);
  }
  for (const event of ["data", "end", "error", "aborted", "close"]) {
    assert.equal(closedReq.listenerCount(event), 0, `Listener leaked for "${event}"`);
  }

  // 3. End-to-end dropped TCP connection mid-POST does not wedge the HTTP MCP server
  const config = await createTestConfig();
  const handle = await startHttpMcpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "",
    config
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: handle.port }, () => {
        socket.write(
          "POST /mcp HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Content-Type: application/json\r\n" +
            "Content-Length: 500\r\n\r\n" +
            '{"jsonrpc":"2.0","id":1,"partial":'
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 20);
      });
      socket.once("error", reject);
    });

    const healthRes = await fetch(handle.healthUrl);
    assert.equal(healthRes.status, 200);
  } finally {
    await handle.close();
  }
});
