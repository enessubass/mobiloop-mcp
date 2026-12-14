import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http, { IncomingMessage, Server, ServerResponse } from "node:http";
import net from "node:net";
import test from "node:test";
import { verifyTools } from "../src/tools/verify.js";
import { CapturedExchange, stopAllNetworkCaptures } from "../src/utils/network-capture.js";
import { createTestConfig } from "./helpers.js";

function parseJsonResponse<T = Record<string, unknown>>(response: {
  content: Array<{ type: string; text?: string }>;
}): T {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n")) as T;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function startMockUpstream(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
): Promise<{ server: Server; origin: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch((error) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(String(error));
      }
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to bind mock upstream server"));
        return;
      }
      resolve(address.port);
    });
  });

  return {
    server,
    origin: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) reject(error);
          else resolve();
        });
        server.closeAllConnections?.();
      })
  };
}

test("live network capture proxy records GET/POST traffic, redacts sensitive headers, asserts live and post-stop artifacts", async () => {
  const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
  const upstream = await startMockUpstream(async (req, res) => {
    receivedHeaders.push(req.headers);
    if (req.method === "GET" && req.url === "/api/profile?include=roles") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("set-cookie", "session_id=topsecretcookie123; HttpOnly");
      res.end(JSON.stringify({ user: "alice", role: "qa-lead", active: true }));
      return;
    }

    if (req.method === "POST" && req.url === "/api/orders") {
      const bodyText = await readBody(req);
      const parsed = JSON.parse(bodyText) as { sku: string; qty: number };
      res.statusCode = 201;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ orderId: "ord-77", sku: parsed.sku, qty: parsed.qty }));
      return;
    }

    if (req.method === "GET" && req.url === "/api/redirect") {
      res.statusCode = 302;
      res.setHeader("location", "https://example.invalid/do-not-follow");
      res.end("Redirecting");
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: "not_found" }));
  });

  const config = await createTestConfig({
    apiAllowlist: ["http://127.0.0.1:*"],
    redactArtifacts: true
  });

  const tools = new Map(verifyTools().map((tool) => [tool.name, tool]));
  const startTool = tools.get("verify.start_network_capture")!;
  const stopTool = tools.get("verify.stop_network_capture")!;
  const assertTool = tools.get("verify.assert_captured_requests")!;

  try {
    const started = parseJsonResponse<{
      captureId: string;
      listenUrl: string;
      port: number;
      targetOrigin: string;
      hint: string;
    }>(
      await startTool.handler(
        { targetOrigin: upstream.origin, captureId: "qa-live-session" },
        { config }
      )
    );

    assert.equal(started.captureId, "qa-live-session");
    assert.equal(started.targetOrigin, upstream.origin);
    assert.match(started.listenUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
    assert.ok(started.port > 0);
    assert.ok(started.hint.includes("listenUrl"));

    // 1. Send GET request with sensitive headers
    const getRes = await fetch(`${started.listenUrl}/api/profile?include=roles`, {
      method: "GET",
      headers: {
        Authorization: "Bearer supersecrettoken123",
        "X-Api-Key": "raw-api-key-999",
        Cookie: "sid=cookie-secret-456",
        "X-Client-Version": "2.4.0"
      }
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as { user: string; role: string };
    assert.equal(getJson.user, "alice");
    assert.equal(getJson.role, "qa-lead");
    // Upstream still received the real Authorization header
    assert.equal(receivedHeaders[0].authorization, "Bearer supersecrettoken123");

    // 2. Send POST JSON request
    const postRes = await fetch(`${started.listenUrl}/api/orders`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer supersecrettoken123"
      },
      body: JSON.stringify({ sku: "WIDGET-42", qty: 3 })
    });
    assert.equal(postRes.status, 201);
    const postJson = (await postRes.json()) as { orderId: string; sku: string };
    assert.equal(postJson.orderId, "ord-77");
    assert.equal(postJson.sku, "WIDGET-42");

    // 3. Send GET request that triggers an upstream 302 redirect (must NOT be followed by proxy)
    const redirectRes = await fetch(`${started.listenUrl}/api/redirect`, {
      method: "GET",
      redirect: "manual"
    });
    assert.equal(redirectRes.status, 302);
    assert.equal(redirectRes.headers.get("location"), "https://example.invalid/do-not-follow");

    // Assert live matching POST exchange
    const postAssertion = parseJsonResponse<{
      passed: boolean;
      matchCount: number;
      totalCaptured: number;
      minCount: number;
      maxCount?: number;
      matches: CapturedExchange[];
    }>(
      await assertTool.handler(
        {
          captureId: started.captureId,
          method: "POST",
          pathContains: "/api/orders",
          expectedStatus: 201,
          requestBodyContains: "WIDGET-42",
          responseBodyContains: "ord-77",
          maxDurationMs: 5_000,
          minCount: 1,
          maxCount: 1
        },
        { config }
      )
    );
    assert.equal(postAssertion.passed, true);
    assert.equal(postAssertion.matchCount, 1);
    assert.equal(postAssertion.totalCaptured, 3);
    assert.equal(postAssertion.matches.length, 1);
    assert.equal(postAssertion.matches[0].requestHeaders.authorization, "Bearer [REDACTED_TOKEN]");
    assert.ok(
      !postAssertion.matches[0].requestHeaders.authorization.includes("supersecrettoken123")
    );

    // Assert live GET redaction of Authorization, X-Api-Key, Cookie, and Set-Cookie
    const getAssertion = parseJsonResponse<{
      passed: boolean;
      matchCount: number;
      matches: CapturedExchange[];
    }>(
      await assertTool.handler(
        {
          captureId: started.captureId,
          method: "GET",
          pathContains: "/api/profile",
          expectedStatus: 200,
          responseBodyContains: "qa-lead"
        },
        { config }
      )
    );
    assert.equal(getAssertion.passed, true);
    assert.equal(getAssertion.matchCount, 1);
    const capturedGet = getAssertion.matches[0];
    assert.equal(capturedGet.requestHeaders.authorization, "Bearer [REDACTED_TOKEN]");
    assert.equal(capturedGet.requestHeaders["x-api-key"], "[REDACTED_HEADER]");
    assert.equal(capturedGet.requestHeaders.cookie, "[REDACTED_HEADER]");
    assert.equal(capturedGet.responseHeaders["set-cookie"], "[REDACTED_HEADER]");
    assert.equal(capturedGet.requestHeaders["x-client-version"], "2.4.0");

    // Assert mismatch on expectedStatus fails
    const statusFail = parseJsonResponse<{
      passed: boolean;
      matchCount: number;
      totalCaptured: number;
    }>(
      await assertTool.handler(
        {
          captureId: started.captureId,
          method: "POST",
          pathContains: "/api/orders",
          expectedStatus: 200
        },
        { config }
      )
    );
    assert.equal(statusFail.passed, false);
    assert.equal(statusFail.matchCount, 0);
    assert.equal(statusFail.totalCaptured, 3);

    // Assert mismatch on count bounds fails
    const countFail = parseJsonResponse<{
      passed: boolean;
      matchCount: number;
    }>(
      await assertTool.handler(
        {
          captureId: started.captureId,
          minCount: 5
        },
        { config }
      )
    );
    assert.equal(countFail.passed, false);
    assert.equal(countFail.matchCount, 3);

    // Stop capture and verify artifact persistence on disk
    const stopped = parseJsonResponse<{
      captureId: string;
      stopped: boolean;
      totalCaptured: number;
      artifactPath: string;
    }>(await stopTool.handler({ captureId: started.captureId }, { config }));

    assert.equal(stopped.captureId, started.captureId);
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.totalCaptured, 3);
    assert.ok(await fs.stat(stopped.artifactPath));

    const rawArtifact = await fs.readFile(stopped.artifactPath, "utf8");
    assert.ok(!rawArtifact.includes("supersecrettoken123"));
    assert.ok(!rawArtifact.includes("raw-api-key-999"));
    assert.ok(!rawArtifact.includes("cookie-secret-456"));
    assert.ok(!rawArtifact.includes("topsecretcookie123"));

    // Assert against saved capturePath after proxy has stopped
    const postStopAssertion = parseJsonResponse<{
      passed: boolean;
      matchCount: number;
      totalCaptured: number;
      matches: CapturedExchange[];
    }>(
      await assertTool.handler(
        {
          capturePath: stopped.artifactPath,
          method: "POST",
          pathContains: "/api/orders",
          expectedStatus: 201,
          requestBodyContains: "WIDGET-42",
          responseBodyContains: "ord-77"
        },
        { config }
      )
    );
    assert.equal(postStopAssertion.passed, true);
    assert.equal(postStopAssertion.matchCount, 1);
    assert.equal(postStopAssertion.totalCaptured, 3);
    assert.equal(
      postStopAssertion.matches[0].requestHeaders.authorization,
      "Bearer [REDACTED_TOKEN]"
    );
  } finally {
    await stopAllNetworkCaptures();
    await upstream.close();
  }
});

test("verify.start_network_capture rejects non-allowlisted targetOrigin and unsupported protocols", async () => {
  const config = await createTestConfig({
    apiAllowlist: ["http://127.0.0.1:*"]
  });
  const startTool = verifyTools().find((tool) => tool.name === "verify.start_network_capture")!;

  try {
    await assert.rejects(
      startTool.handler({ targetOrigin: "https://blocked.example.com" }, { config }),
      /apiAllowlist/i
    );

    await assert.rejects(
      startTool.handler({ targetOrigin: "file:///etc/passwd" }, { config }),
      /protocol/i
    );

    await assert.rejects(
      startTool.handler({ targetOrigin: "http://user:pass@127.0.0.1:8080" }, { config }),
      /credentials/i
    );
  } finally {
    await stopAllNetworkCaptures();
  }
});

test("network capture truncates oversized response body previews at 256 KiB while forwarding full response", async () => {
  const largePayload = "X".repeat(300 * 1024);
  const upstream = await startMockUpstream((_req, res) => {
    res.statusCode = 200;
    res.setHeader("content-type", "text/plain");
    res.end(largePayload);
  });

  const config = await createTestConfig({
    apiAllowlist: ["http://127.0.0.1:*"]
  });
  const tools = new Map(verifyTools().map((tool) => [tool.name, tool]));
  const startTool = tools.get("verify.start_network_capture")!;
  const assertTool = tools.get("verify.assert_captured_requests")!;

  try {
    const started = parseJsonResponse<{ captureId: string; listenUrl: string }>(
      await startTool.handler({ targetOrigin: upstream.origin }, { config })
    );

    const response = await fetch(`${started.listenUrl}/large`);
    const body = await response.text();
    assert.equal(response.status, 200);
    assert.equal(body.length, largePayload.length);

    const assertion = parseJsonResponse<{
      passed: boolean;
      matches: CapturedExchange[];
    }>(
      await assertTool.handler(
        {
          captureId: started.captureId,
          pathContains: "/large",
          expectedStatus: 200
        },
        { config }
      )
    );
    assert.equal(assertion.passed, true);
    assert.equal(assertion.matches[0].truncated, true);
    assert.equal(Buffer.byteLength(assertion.matches[0].responseBodyPreview, "utf8"), 256 * 1024);
  } finally {
    await stopAllNetworkCaptures();
    await upstream.close();
  }
});

test("network capture strips Accept-Encoding when forwarding to upstream and survives client aborts", async () => {
  const upstreamAcceptEncodings: Array<string | string[] | undefined> = [];
  const upstream = await startMockUpstream((req, res) => {
    upstreamAcceptEncodings.push(req.headers["accept-encoding"]);
    if (req.url === "/slow-stream") {
      res.statusCode = 200;
      res.setHeader("content-type", "text/plain");
      res.write("chunk-1-");
      setTimeout(() => {
        if (!res.writableEnded && !res.destroyed) {
          res.write("chunk-2-");
          res.end("chunk-3");
        }
      }, 40);
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true }));
  });

  const config = await createTestConfig({
    apiAllowlist: ["http://127.0.0.1:*"]
  });
  const startTool = verifyTools().find((tool) => tool.name === "verify.start_network_capture")!;

  try {
    const started = parseJsonResponse<{ captureId: string; listenUrl: string; port: number }>(
      await startTool.handler({ targetOrigin: upstream.origin }, { config })
    );

    // 1. Send a raw HTTP request with a custom Accept-Encoding header (zstd, x-custom)
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: started.port,
          path: "/encoding-check",
          method: "GET",
          headers: {
            "Accept-Encoding": "zstd, x-custom-encoding"
          }
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        }
      );
      req.once("error", reject);
      req.end();
    });
    assert.equal(status, 200);
    assert.equal(upstreamAcceptEncodings.length, 1);
    const forwardedEncoding = String(upstreamAcceptEncodings[0] ?? "");
    assert.equal(forwardedEncoding.includes("zstd"), false);
    assert.equal(forwardedEncoding.includes("x-custom-encoding"), false);

    // 2. Drop a client TCP connection mid-POST body (must not hang or crash proxy)
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ host: "127.0.0.1", port: started.port }, () => {
        socket.write(
          "POST /aborted-upload HTTP/1.1\r\n" +
            "Host: 127.0.0.1\r\n" +
            "Content-Length: 1000\r\n\r\n" +
            "partial-body"
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 20);
      });
      socket.once("error", reject);
    });

    // 3. Disconnect a client mid-stream while proxy is forwarding upstream chunks
    await new Promise<void>((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: started.port,
          path: "/slow-stream",
          method: "GET"
        },
        (res) => {
          res.once("data", () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.once("error", () => {
        // Expected when destroying client request mid-stream
      });
      req.once("close", () => resolve());
      req.end();
    });

    // Wait briefly for slow stream timer to finish, then confirm proxy is still healthy
    await new Promise((resolve) => setTimeout(resolve, 60));
    const afterRes = await fetch(`${started.listenUrl}/encoding-check`);
    assert.equal(afterRes.status, 200);
  } finally {
    await stopAllNetworkCaptures();
    await upstream.close();
  }
});
