import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { buildTools } from "../src/tools/build.js";
import {
  MAX_DEV_SESSIONS,
  defaultDevCommand,
  listDevSessions,
  startDevSession,
  stopAllDevSessions,
  stopDevSession,
  triggerHotReload
} from "../src/utils/dev-session.js";
import { createTestConfig } from "./helpers.js";

function parseJson(response: {
  content: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n")) as Record<
    string,
    unknown
  >;
}

test("Flutter --machine daemon lifecycle: readiness, redaction, hot reload, full restart, and log artifact", async () => {
  const config = await createTestConfig({ redactArtifacts: true });
  const daemonScriptPath = path.join(config.workspaceRoot, "fake-flutter-daemon.mjs");
  const tracePath = path.join(config.workspaceRoot, "flutter-trace.json");

  await fs.writeFile(
    daemonScriptPath,
    `
import fs from "node:fs";
import readline from "node:readline";

const trace = [];
const saveTrace = () => fs.writeFileSync(${JSON.stringify(tracePath)}, JSON.stringify(trace));

console.log("Authorization: Bearer super-secret-flutter-token-999");
console.log(JSON.stringify([{ event: "app.started", params: { appId: "app-1" } }]));

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let messages;
  try {
    const parsed = JSON.parse(trimmed);
    messages = Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return;
  }
  for (const msg of messages) {
    trace.push(msg);
    saveTrace();
    if (msg.method === "app.restart") {
      const fullRestart = Boolean(msg.params?.fullRestart);
      if (fullRestart) {
        console.log(JSON.stringify([{ id: msg.id, result: { code: 0, message: "Restarted" } }]));
      } else {
        console.log(JSON.stringify({ id: msg.id, result: { code: 0, message: "Reloaded" } }));
      }
    } else if (msg.method === "app.stop") {
      console.log(JSON.stringify([{ id: msg.id, result: true }]));
      process.exit(0);
    }
  }
});
`,
    "utf8"
  );

  try {
    const handle = await startDevSession({
      kind: "flutter",
      projectDir: config.workspaceRoot,
      sessionId: "flutter-demo-1",
      command: process.execPath,
      args: [daemonScriptPath],
      waitReadyMs: 5_000,
      config
    });

    assert.equal(handle.sessionId, "flutter-demo-1");
    assert.equal(handle.kind, "flutter");
    assert.equal(handle.ready, true);
    assert.equal(handle.appId, "app-1");
    assert.equal(typeof handle.pid, "number");
    assert.ok(handle.recentLogs.some((line) => line.includes("Bearer [REDACTED_TOKEN]")));
    assert.ok(!handle.recentLogs.some((line) => line.includes("super-secret-flutter-token-999")));

    const listed = listDevSessions();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].sessionId, "flutter-demo-1");
    assert.equal(listed[0].exited, false);

    const reloadResult = await triggerHotReload({
      sessionId: "flutter-demo-1",
      fullRestart: false,
      timeoutMs: 5_000
    });
    assert.equal(reloadResult.reloaded, true);
    assert.equal(reloadResult.mode, "hot_reload");
    assert.equal(reloadResult.transport, "flutter-daemon");
    assert.equal(reloadResult.message, "Reloaded");

    const restartResult = await triggerHotReload({
      sessionId: "flutter-demo-1",
      fullRestart: true,
      timeoutMs: 5_000
    });
    assert.equal(restartResult.reloaded, true);
    assert.equal(restartResult.mode, "full_restart");
    assert.equal(restartResult.transport, "flutter-daemon");
    assert.equal(restartResult.message, "Restarted");

    const stopResult = await stopDevSession({
      sessionId: "flutter-demo-1",
      config
    });
    assert.equal(stopResult.sessionId, "flutter-demo-1");
    assert.equal(stopResult.stopped, true);
    assert.equal(stopResult.exitCode, 0);

    const savedLog = await fs.readFile(stopResult.logPath, "utf8");
    assert.ok(savedLog.includes("Bearer [REDACTED_TOKEN]"));
    assert.ok(!savedLog.includes("super-secret-flutter-token-999"));

    const trace = JSON.parse(await fs.readFile(tracePath, "utf8")) as Array<{
      id: number;
      method: string;
      params?: Record<string, unknown>;
    }>;
    assert.equal(trace.length, 3);
    assert.equal(trace[0].method, "app.restart");
    assert.deepEqual(trace[0].params, { appId: "app-1", fullRestart: false, pause: false });
    assert.equal(trace[1].method, "app.restart");
    assert.deepEqual(trace[1].params, { appId: "app-1", fullRestart: true, pause: false });
    assert.equal(trace[2].method, "app.stop");
    assert.deepEqual(trace[2].params, { appId: "app-1" });

    assert.equal(listDevSessions().length, 0);
  } finally {
    await stopAllDevSessions();
  }
});

test("React Native / Expo Metro reload invokes loopback /reload endpoint and works through build MCP tools", async () => {
  const config = await createTestConfig();
  const reloadPaths: string[] = [];

  const server = http.createServer((req, res) => {
    if (req.url === "/reload") {
      reloadPaths.push(req.url);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("OK");
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");
  const metroPort = address.port;

  const metroScriptPath = path.join(config.workspaceRoot, "fake-metro.mjs");
  const stdinLogPath = path.join(config.workspaceRoot, "metro-stdin.log");
  await fs.writeFile(
    metroScriptPath,
    `
import fs from "node:fs";
import readline from "node:readline";

console.log("Welcome to Metro v0.81");
console.log("Metro waiting on http://127.0.0.1:${metroPort}");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(stdinLogPath)}, line + "\\n");
  if (line.trim() === "q") {
    process.exit(0);
  }
});
`,
    "utf8"
  );

  try {
    const handle = await startDevSession({
      kind: "react-native",
      projectDir: config.workspaceRoot,
      sessionId: "rn-metro-1",
      metroPort,
      command: process.execPath,
      args: [metroScriptPath],
      waitReadyMs: 5_000,
      config
    });

    assert.equal(handle.sessionId, "rn-metro-1");
    assert.equal(handle.kind, "react-native");
    assert.equal(handle.ready, true);
    assert.equal(handle.metroPort, metroPort);

    const hotReloadTool = buildTools().find((tool) => tool.name === "build.hot_reload")!;
    const stopTool = buildTools().find((tool) => tool.name === "build.stop_dev_session")!;

    const reloadResponse = parseJson(
      await hotReloadTool.handler({ sessionId: "rn-metro-1" }, { config })
    );
    assert.equal(reloadResponse.sessionId, "rn-metro-1");
    assert.equal(reloadResponse.kind, "react-native");
    assert.equal(reloadResponse.reloaded, true);
    assert.equal(reloadResponse.mode, "hot_reload");
    assert.equal(reloadResponse.transport, "metro-http");
    assert.deepEqual(reloadPaths, ["/reload"]);

    const stopResponse = parseJson(await stopTool.handler({ sessionId: "rn-metro-1" }, { config }));
    assert.equal(stopResponse.sessionId, "rn-metro-1");
    assert.equal(stopResponse.stopped, true);
    assert.equal(stopResponse.exitCode, 0);
    assert.equal(typeof stopResponse.logPath, "string");

    const logContent = await fs.readFile(stopResponse.logPath as string, "utf8");
    assert.ok(logContent.includes("Welcome to Metro"));
    const stdinReceived = await fs.readFile(stdinLogPath, "utf8");
    assert.equal(
      stdinReceived.includes("r\n"),
      false,
      "must not double-send stdin 'r\\n' when Metro HTTP /reload succeeds"
    );
    assert.ok(stdinReceived.includes("q\n"));
  } finally {
    await stopAllDevSessions();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Metro reload falls back to stdin 'r\\n' when HTTP /reload is unavailable", async () => {
  const config = await createTestConfig();
  // Acquire and close an ephemeral port so HTTP /reload fails deterministically
  const tempServer = http.createServer();
  await new Promise<void>((resolve) => tempServer.listen(0, "127.0.0.1", () => resolve()));
  const address = tempServer.address();
  assert.ok(address && typeof address === "object");
  const unusedPort = address.port;
  await new Promise<void>((resolve) => tempServer.close(() => resolve()));

  const metroScriptPath = path.join(config.workspaceRoot, "fake-metro-stdin-only.mjs");
  const stdinLogPath = path.join(config.workspaceRoot, "metro-fallback-stdin.log");
  await fs.writeFile(
    metroScriptPath,
    `
import fs from "node:fs";
import readline from "node:readline";

console.log("Welcome to Metro v0.81");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(stdinLogPath)}, line + "\\n");
  if (line.trim() === "q") {
    process.exit(0);
  }
});
`,
    "utf8"
  );

  try {
    await startDevSession({
      kind: "react-native",
      projectDir: config.workspaceRoot,
      sessionId: "rn-metro-fallback",
      metroPort: unusedPort,
      command: process.execPath,
      args: [metroScriptPath],
      waitReadyMs: 5_000,
      config
    });

    const reload = await triggerHotReload({
      sessionId: "rn-metro-fallback",
      timeoutMs: 2_000
    });
    assert.equal(reload.reloaded, true);
    assert.equal(reload.transport, "metro-stdin");

    const stopped = await stopDevSession({ sessionId: "rn-metro-fallback", config });
    assert.equal(stopped.stopped, true);
    const stdinReceived = await fs.readFile(stdinLogPath, "utf8");
    assert.equal(stdinReceived, "r\nq\n");
  } finally {
    await stopAllDevSessions();
  }
});

test("Dev session enforces max session cap, validates inputs, handles exited/unknown sessions, and builds default commands", async () => {
  const config = await createTestConfig();
  const sleeperScript = path.join(config.workspaceRoot, "sleeper.mjs");
  const quickExitScript = path.join(config.workspaceRoot, "quick-exit.mjs");

  await fs.writeFile(
    sleeperScript,
    `
console.log("Waiting on http://127.0.0.1:8081");
const timer = setInterval(() => {}, 60_000);
process.on("SIGTERM", () => {
  clearInterval(timer);
  process.exit(0);
});
`,
    "utf8"
  );
  await fs.writeFile(quickExitScript, `console.error("fatal boot error"); process.exit(2);\n`);

  assert.deepEqual(
    defaultDevCommand({ kind: "flutter", deviceId: "emulator-5554", metroPort: 8081 }),
    {
      command: "flutter",
      args: ["run", "--machine", "-d", "emulator-5554"]
    }
  );
  assert.deepEqual(defaultDevCommand({ kind: "expo", metroPort: 8082 }), {
    command: "npx",
    args: ["expo", "start", "--port", "8082"]
  });
  assert.deepEqual(
    defaultDevCommand({ kind: "react-native", metroPort: 8083, packageManager: "yarn" }),
    {
      command: "yarn",
      args: ["start", "--port", "8083"]
    }
  );
  assert.deepEqual(
    defaultDevCommand({ kind: "react-native", metroPort: 8083, packageManager: "pnpm" }),
    {
      command: "pnpm",
      args: ["start", "--port", "8083"]
    }
  );
  assert.deepEqual(
    defaultDevCommand({ kind: "react-native", metroPort: 8083, packageManager: "npm" }),
    {
      command: "npm",
      args: ["start", "--", "--port", "8083"]
    }
  );
  assert.deepEqual(defaultDevCommand({ kind: "react-native", metroPort: 8083 }), {
    command: "npx",
    args: ["react-native", "start", "--port", "8083"]
  });

  try {
    // Unknown session errors
    await assert.rejects(
      () => triggerHotReload({ sessionId: "does-not-exist" }),
      /Unknown dev session: does-not-exist/
    );
    await assert.rejects(
      () => stopDevSession({ sessionId: "does-not-exist", config }),
      /Unknown dev session: does-not-exist/
    );

    // Invalid sessionId and metroPort validation
    await assert.rejects(
      () =>
        startDevSession({
          kind: "expo",
          projectDir: config.workspaceRoot,
          sessionId: "../evil",
          command: process.execPath,
          args: [sleeperScript],
          config
        }),
      /Invalid sessionId/
    );
    await assert.rejects(
      () =>
        startDevSession({
          kind: "expo",
          projectDir: config.workspaceRoot,
          metroPort: 80,
          command: process.execPath,
          args: [sleeperScript],
          config
        }),
      /Invalid metroPort/
    );

    // Early-exit session reports ready=false and rejects subsequent hot reload
    const exitedHandle = await startDevSession({
      kind: "flutter",
      projectDir: config.workspaceRoot,
      sessionId: "early-exit",
      command: process.execPath,
      args: [quickExitScript],
      waitReadyMs: 3_000,
      config
    });
    assert.equal(exitedHandle.ready, false);
    assert.ok(exitedHandle.recentLogs.some((line) => line.includes("fatal boot error")));
    await assert.rejects(() => triggerHotReload({ sessionId: "early-exit" }), /has already exited/);
    await stopDevSession({ sessionId: "early-exit", config });

    // Max session cap and duplicate sessionId check
    for (let i = 0; i < MAX_DEV_SESSIONS; i += 1) {
      const handle = await startDevSession({
        kind: "expo",
        projectDir: config.workspaceRoot,
        sessionId: `cap-${i}`,
        command: process.execPath,
        args: [sleeperScript],
        waitReadyMs: 3_000,
        config
      });
      assert.equal(handle.ready, true);
    }

    await assert.rejects(
      () =>
        startDevSession({
          kind: "expo",
          projectDir: config.workspaceRoot,
          sessionId: "cap-overflow",
          command: process.execPath,
          args: [sleeperScript],
          waitReadyMs: 1_000,
          config
        }),
      /Maximum active dev sessions/
    );

    // Free one slot and verify duplicate sessionId rejection
    await stopDevSession({ sessionId: "cap-0", config });
    await assert.rejects(
      () =>
        startDevSession({
          kind: "expo",
          projectDir: config.workspaceRoot,
          sessionId: "cap-1",
          command: process.execPath,
          args: [sleeperScript],
          waitReadyMs: 1_000,
          config
        }),
      /already active/
    );

    // build.start_dev_session rejects workspace escape and unsupported project kinds
    const startTool = buildTools().find((tool) => tool.name === "build.start_dev_session")!;
    await assert.rejects(
      () => startTool.handler({ projectDir: "../outside" }, { config }),
      /escapes workspaceRoot/
    );
    await assert.rejects(
      () => startTool.handler({}, { config }),
      /Dev sessions only support flutter, react-native, or expo/
    );
  } finally {
    await stopAllDevSessions();
  }
});

test("Flutter dev session falls back to stdin r/R when appId is not emitted", async () => {
  const config = await createTestConfig();
  const stdinScriptPath = path.join(config.workspaceRoot, "fake-flutter-stdin.mjs");
  const receivedPath = path.join(config.workspaceRoot, "stdin-received.txt");

  await fs.writeFile(
    stdinScriptPath,
    `
import fs from "node:fs";
import readline from "node:readline";

console.log("Flutter running without --machine appId");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(receivedPath)}, line + "\\n");
  if (line.trim() === "q") {
    process.exit(0);
  }
});
`,
    "utf8"
  );

  try {
    const handle = await startDevSession({
      kind: "flutter",
      projectDir: config.workspaceRoot,
      sessionId: "flutter-stdin-fallback",
      command: process.execPath,
      args: [stdinScriptPath],
      waitReadyMs: 500,
      config
    });

    assert.equal(handle.ready, false);
    assert.equal(handle.appId, undefined);

    const hot = await triggerHotReload({
      sessionId: "flutter-stdin-fallback",
      fullRestart: false
    });
    assert.equal(hot.reloaded, true);
    assert.equal(hot.mode, "hot_reload");
    assert.equal(hot.transport, "flutter-stdin");

    const full = await triggerHotReload({
      sessionId: "flutter-stdin-fallback",
      fullRestart: true
    });
    assert.equal(full.reloaded, true);
    assert.equal(full.mode, "full_restart");
    assert.equal(full.transport, "flutter-stdin");

    const stopped = await stopDevSession({ sessionId: "flutter-stdin-fallback", config });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.exitCode, 0);

    const received = await fs.readFile(receivedPath, "utf8");
    assert.equal(received, "r\nR\nq\n");
  } finally {
    await stopAllDevSessions();
  }
});
