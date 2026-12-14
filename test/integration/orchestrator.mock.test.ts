import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { orchestratorTools } from "../../src/tools/orchestrator.js";
import { createTestConfig, startMockAppium } from "../helpers.js";

for (const platform of ["android", "ios"] as const) {
  test(`${platform} orchestrator stops when a visibility wait returns found false`, async () => {
    const mock = await startMockAppium({
      respond: (request) =>
        request.path.endsWith("/element")
          ? new Response(
              JSON.stringify({ value: { error: "no such element", message: "Not visible" } }),
              { status: 404 }
            )
          : undefined
    });
    const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
    try {
      const tool = orchestratorTools().find(
        (entry) => entry.name === `orchestrator.run_${platform}_validation_loop`
      )!;
      const result = json(
        await tool.handler(
          {
            goal: "A missing prerequisite must stop later actions",
            runLint: false,
            runUnitTests: false,
            buildDebugApk: false,
            buildIosApp: false,
            collectEvidence: false,
            maxTestIterations: 1,
            appiumCapabilities: { platformName: platform === "android" ? "Android" : "iOS" },
            appiumSteps: [
              {
                tool: "appium.wait_for_visible",
                args: { locator: { strategy: "text", value: "Missing screen" }, timeoutMs: 1 }
              },
              { tool: "appium.go_back", args: {} }
            ]
          },
          { config }
        )
      );
      assert.equal(result.passed, false);
      assert.match(result.failure, /appium.wait_for_visible failed/);
      assert.equal(
        mock.requests.some((request) => request.path.endsWith("/back")),
        false
      );
      assert.equal(mock.requests.filter((request) => request.method === "DELETE").length, 1);
    } finally {
      mock.close();
    }
  });

  test(`${platform} orchestrator fails on a negative Appium assertion and closes every session`, async () => {
    const mock = await startMockAppium({ sessionIds: ["s1", "s2"] });
    const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
    try {
      const tool = orchestratorTools().find(
        (entry) => entry.name === `orchestrator.run_${platform}_validation_loop`
      )!;
      const result = await tool.handler(
        {
          goal: "A visible login button must not be reported as absent",
          runLint: false,
          runUnitTests: false,
          buildDebugApk: false,
          buildIosApp: false,
          collectEvidence: false,
          maxTestIterations: 2,
          appiumCapabilities: { platformName: platform === "android" ? "Android" : "iOS" },
          appiumSteps: [
            {
              tool: "appium.assert_not_visible",
              args: { locator: { strategy: "text", value: "Giriş Yap" }, timeoutMs: 1 }
            },
            { tool: "appium.go_back", args: {} }
          ]
        },
        { config }
      );
      const payload = json(result);
      assert.equal(payload.passed, false);
      assert.equal(payload.iterations.length, 2);
      assert.match(payload.failure, /appium.assert_not_visible/);
      assert.equal(
        mock.requests.filter((r) => r.method === "POST" && r.path === "/session").length,
        2
      );
      assert.equal(mock.requests.filter((r) => r.method === "DELETE").length, 2);
      assert.ok(mock.requests.some((r) => r.path.startsWith("/session/s2/element")));
      assert.equal(
        mock.requests.some((r) => r.path.endsWith("/back")),
        false
      );
      assert.equal(
        mock.requests.some((r) => r.path.endsWith("/screenshot")),
        false
      );
      const records = await fs.readFile(
        path.join(config.artifactsDir, "loop", "iterations.jsonl"),
        "utf8"
      );
      assert.ok(
        records
          .trim()
          .split("\n")
          .every((line) => JSON.parse(line).test_result === "failed")
      );
    } finally {
      mock.close();
    }
  });
}

test("Android evidence capture failure cannot produce a passing loop and still closes the session", async () => {
  const mock = await startMockAppium({
    respond: (request) =>
      request.path.endsWith("/screenshot")
        ? new Response(
            JSON.stringify({
              value: { error: "unknown error", message: "Screenshot unavailable" }
            }),
            { status: 500 }
          )
        : undefined
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const result = json(
      await orchestratorTools()[0].handler(
        {
          goal: "Unavailable evidence remains a failure",
          runLint: false,
          runUnitTests: false,
          buildDebugApk: false,
          collectEvidence: true,
          maxTestIterations: 1,
          appiumCapabilities: { platformName: "Android" },
          expectedTexts: ["Ana Sayfa"]
        },
        { config }
      )
    );
    assert.equal(result.passed, false);
    assert.match(result.failure, /Screenshot unavailable/);
    assert.match(result.iterations[0].evidence.evidenceCollectionError, /Screenshot unavailable/);
    assert.equal(mock.requests.filter((request) => request.method === "DELETE").length, 1);
  } finally {
    mock.close();
  }
});

test("Android orchestrator reports setup failure without starting an Appium session", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const result = await orchestratorTools()[0].handler(
      { goal: "Missing project setup", runUnitTests: false, buildDebugApk: false },
      { config }
    );
    const payload = json(result);
    assert.equal(payload.passed, false);
    assert.equal(payload.setupFailure, true);
    assert.match(payload.failure, /Missing required enum: kind/);
    assert.equal(mock.requests.length, 0);
    const records = await fs.readFile(
      path.join(config.artifactsDir, "loop", "iterations.jsonl"),
      "utf8"
    );
    assert.equal(JSON.parse(records.trim()).test_result, "failed");
  } finally {
    mock.close();
  }
});

test("Android orchestrator retains failed HTTP assertions with numeric status codes", async () => {
  const mock = await startMockAppium({
    respond: (request) =>
      request.path === "/health" ? new Response("service unavailable", { status: 503 }) : undefined
  });
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    apiAllowlist: [mock.serverUrl]
  });
  try {
    const result = await orchestratorTools()[0].handler(
      {
        goal: "API outage remains a failed check",
        runLint: false,
        runUnitTests: false,
        buildDebugApk: false,
        collectEvidence: false,
        maxTestIterations: 1,
        apiChecks: [{ url: `${mock.serverUrl}/health`, expectedStatus: 200 }]
      },
      { config }
    );
    const payload = json(result);
    assert.equal(payload.passed, false);
    assert.equal(payload.iterations[0].checks[0].result.status, 503);
    assert.equal(payload.iterations[0].checks[0].result.expectedStatus, 200);
    assert.doesNotMatch(payload.failure, /status must be a string/);
  } finally {
    mock.close();
  }
});

function json(response: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n"));
}

test("orchestrator.run_android_validation_loop can pass against mock Appium without device mutation", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    maxTestIterations: 1
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_android_validation_loop"
    );
    assert.ok(tool);
    const result = await tool.handler(
      {
        goal: "Mock Android login validation",
        runLint: false,
        runUnitTests: false,
        buildDebugApk: false,
        collectEvidence: true,
        maxTestIterations: 1,
        appiumCapabilities: {
          platformName: "Android",
          "appium:automationName": "UiAutomator2"
        },
        appiumSteps: [
          {
            tool: "appium.wait_for_visible",
            args: { locator: { strategy: "text", value: "Giriş Yap" }, timeoutMs: 1000 }
          }
        ],
        expectedTexts: ["Ana Sayfa"]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.status, "passed");
    assert.equal(payload.iterations.length, 1);
  } finally {
    await mock.close();
  }
});

test("orchestrator.run_ios_validation_loop can pass against mock Appium without simulator mutation", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    maxTestIterations: 1
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_ios_validation_loop"
    );
    assert.ok(tool);
    const result = await tool.handler(
      {
        goal: "Mock iOS login validation",
        runLint: false,
        runUnitTests: false,
        buildIosApp: false,
        bootSimulator: false,
        installApp: false,
        launchApp: false,
        collectEvidence: false,
        maxTestIterations: 1,
        appiumCapabilities: {
          platformName: "iOS",
          "appium:automationName": "XCUITest",
          "appium:deviceName": "iPhone 15",
          "appium:bundleId": "com.example.app"
        },
        appiumSteps: [
          {
            tool: "appium.wait_for_visible",
            args: { locator: { strategy: "text", value: "Giriş Yap" }, timeoutMs: 1000 }
          }
        ],
        expectedTexts: ["Ana Sayfa"]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.status, "passed");
    assert.equal(payload.iterations.length, 1);
  } finally {
    await mock.close();
  }
});

for (const platform of ["android", "ios"] as const) {
  test(`${platform} orchestrator stops early when maxRuntimeMinutes budget is exceeded`, async () => {
    const mock = await startMockAppium();
    const config = await createTestConfig({
      appiumServerUrl: mock.serverUrl,
      maxRuntimeMinutes: 0
    });
    try {
      const tool = orchestratorTools().find(
        (entry) => entry.name === `orchestrator.run_${platform}_validation_loop`
      )!;
      const payload = json(
        await tool.handler(
          {
            goal: "Runtime budget guard",
            runLint: false,
            runUnitTests: false,
            buildDebugApk: false,
            buildIosApp: false,
            collectEvidence: false,
            maxTestIterations: 3,
            appiumCapabilities: { platformName: platform === "android" ? "Android" : "iOS" }
          },
          { config }
        )
      );
      assert.equal(payload.passed, false);
      assert.equal(payload.stoppedEarlyReason, "max_runtime_exceeded");
      assert.equal(payload.iterations.length, 0);
      assert.equal(mock.requests.length, 0);
    } finally {
      mock.close();
    }
  });
}

test("Android orchestrator exits early when blockingExternalDependency is detected", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error("connect ECONNREFUSED 127.0.0.1:9999");
  };
  const config = await createTestConfig({
    apiAllowlist: ["http://127.0.0.1:*"],
    maxTestIterations: 3
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_android_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Stop retries on blocking external dependency",
          runLint: false,
          runUnitTests: false,
          buildDebugApk: false,
          collectEvidence: false,
          maxTestIterations: 3,
          apiChecks: [{ url: "http://127.0.0.1:9999/health", expectedStatus: 200 }]
        },
        { config }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.blockingExternalDependency, true);
    assert.equal(payload.stoppedEarlyReason, "blocking_external_dependency");
    assert.equal(payload.iterations.length, 1);
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("iOS orchestrator ignores optional simulator log collection failures on an otherwise passing run", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    xcrunPath: "/nonexistent/xcrun-missing-binary"
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_ios_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Optional simulator log errors must not fail passing iOS run",
          runLint: false,
          runUnitTests: false,
          buildIosApp: false,
          bootSimulator: false,
          installApp: false,
          launchApp: false,
          collectEvidence: true,
          captureSimulatorScreenshot: false,
          collectSimulatorLogs: true,
          maxTestIterations: 1,
          appiumCapabilities: { platformName: "iOS" },
          expectedTexts: ["Ana Sayfa"]
        },
        { config }
      )
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.status, "passed");
  } finally {
    mock.close();
  }
});

test("iOS orchestrator classifies crashes in collected simulator logs as app_bug", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const fakeXcrun = path.join(config.workspaceRoot, "fake-xcrun.sh");
  await fs.writeFile(fakeXcrun, '#!/bin/sh\necho "Exception Type: EXC_BAD_ACCESS (SIGSEGV)"\n', {
    mode: 0o755
  });
  config.xcrunPath = fakeXcrun;
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_ios_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Detect iOS crash in simulator logs",
          runLint: false,
          runUnitTests: false,
          buildIosApp: false,
          bootSimulator: false,
          installApp: false,
          launchApp: false,
          collectEvidence: true,
          captureSimulatorScreenshot: false,
          collectSimulatorLogs: true,
          maxTestIterations: 1,
          appiumCapabilities: { platformName: "iOS" },
          expectedTexts: ["Ana Sayfa"]
        },
        { config }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.status, "app_bug");
    assert.match(payload.likelyRootCause, /iOS application crash/i);
  } finally {
    mock.close();
  }
});

test("Android orchestrator resume: true skips already-completed build/lint steps and reuses apkPath", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const stateId = "resume-android-smoke";
  const statePath = path.join(config.artifactsDir, "orchestrator", `${stateId}-state.json`);
  const cachedApk = path.join(config.workspaceRoot, "cached-app-debug.apk");
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await fs.writeFile(
    statePath,
    JSON.stringify({
      stateId,
      goal: "Resume after build",
      platform: "android",
      completedSteps: ["installDependencies", "lint", "unitTests", "build"],
      apkPath: cachedApk,
      lastCompletedIteration: 0,
      status: "failed",
      updatedAt: new Date().toISOString()
    }),
    "utf8"
  );

  const progressUpdates: Array<{ progress: number; total?: number; message?: string }> = [];
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_android_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Resume after build",
          stateId,
          resume: true,
          installDependencies: true,
          runLint: true,
          runUnitTests: true,
          buildDebugApk: true,
          installApp: false,
          collectEvidence: false,
          maxTestIterations: 1,
          appiumCapabilities: { platformName: "Android" },
          expectedTexts: ["Ana Sayfa"]
        },
        {
          config,
          reportProgress: async (progress, total, message) => {
            progressUpdates.push({ progress, total, message });
          }
        }
      )
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.resumed, true);
    assert.equal(payload.apkPath, cachedApk);
    assert.deepEqual(payload.skippedSteps, ["installDependencies", "lint", "unitTests", "build"]);
    assert.ok(progressUpdates.length >= 2);

    const savedState = JSON.parse(await fs.readFile(statePath, "utf8")) as {
      status: string;
      lastCompletedIteration: number;
      apkPath: string;
    };
    assert.equal(savedState.status, "passed");
    assert.equal(savedState.lastCompletedIteration, 1);
    assert.equal(savedState.apkPath, cachedApk);
  } finally {
    mock.close();
  }
});

test("Android orchestrator exits cleanly on AbortSignal cancellation between iterations", async () => {
  const controller = new AbortController();
  let sessionsCreated = 0;
  const mock = await startMockAppium({
    sessionIds: ["s1", "s2"],
    respond: (request) => {
      if (request.method === "POST" && request.path === "/session") {
        sessionsCreated += 1;
        return undefined;
      }
      if (request.path.endsWith("/element")) {
        controller.abort(new Error("cancelled after first iteration"));
        return new Response(
          JSON.stringify({ value: { error: "no such element", message: "Missing button" } }),
          { status: 404 }
        );
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_android_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Cancel mid-loop",
          stateId: "cancel-test",
          runLint: false,
          runUnitTests: false,
          buildDebugApk: false,
          collectEvidence: false,
          maxTestIterations: 3,
          appiumCapabilities: { platformName: "Android" },
          appiumSteps: [
            {
              tool: "appium.wait_for_visible",
              args: { locator: { strategy: "text", value: "Missing" }, timeoutMs: 1 }
            }
          ]
        },
        { config, signal: controller.signal }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.stoppedEarlyReason, "cancelled");
    assert.equal(payload.status, "cancelled");
    assert.equal(sessionsCreated, 1);
    assert.equal(payload.iterations.length, 1);

    const savedState = JSON.parse(await fs.readFile(payload.statePath, "utf8")) as {
      status: string;
    };
    assert.equal(savedState.status, "cancelled");
  } finally {
    mock.close();
  }
});

test("Orchestrator enforces security policy on internal tool calls", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({
    securityMode: "secure",
    appiumServerUrl: "http://127.0.0.1:4723"
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_android_validation_loop"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Block serverUrl override in secure mode",
          runLint: false,
          runUnitTests: false,
          buildDebugApk: false,
          collectEvidence: false,
          maxTestIterations: 1,
          appiumSteps: [
            {
              tool: "appium.wait_for_visible",
              args: {
                sessionId: "s1",
                serverUrl: "http://evil.example:4723",
                locator: { strategy: "text", value: "Giriş Yap" }
              }
            }
          ]
        },
        { config }
      )
    );
    assert.equal(payload.passed, false);
    assert.match(payload.failure, /serverUrl overrides are disabled in secure mode/);
  } finally {
    mock.close();
  }
});

test("orchestrator.run_parallel_validation runs Android and iOS targets with isolated runIds and artifacts", async () => {
  const mock = await startMockAppium({ sessionIds: ["p-android", "p-ios"] });
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    runId: "matrix-1",
    maxTestIterations: 1
  });
  const progressUpdates: Array<{ progress: number; total?: number; message?: string }> = [];
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_parallel_validation"
    );
    assert.ok(tool);
    const payload = json(
      await tool.handler(
        {
          goal: "Parallel login smoke across Android and iOS",
          maxConcurrency: 2,
          targets: [
            {
              name: "pixel-7",
              platform: "android",
              params: {
                runLint: false,
                runUnitTests: false,
                buildDebugApk: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "Android" },
                expectedTexts: ["Ana Sayfa"]
              }
            },
            {
              name: "iphone-15",
              platform: "ios",
              params: {
                runLint: false,
                runUnitTests: false,
                buildIosApp: false,
                bootSimulator: false,
                installApp: false,
                launchApp: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "iOS" },
                expectedTexts: ["Ana Sayfa"]
              }
            }
          ]
        },
        {
          config,
          reportProgress: async (progress, total, message) => {
            progressUpdates.push({ progress, total, message });
          }
        }
      )
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.totalTargets, 2);
    assert.equal(payload.passedTargets, 2);
    assert.equal(payload.failedTargets, 0);
    assert.equal(payload.skippedTargets, 0);
    assert.equal(payload.maxConcurrency, 2);
    assert.equal(payload.results.length, 2);
    assert.equal(payload.results[0].runId, "matrix-1-pixel-7");
    assert.equal(payload.results[1].runId, "matrix-1-iphone-15");
    assert.notEqual(payload.results[0].artifactRoot, payload.results[1].artifactRoot);
    assert.equal(payload.results[0].status, "passed");
    assert.equal(payload.results[1].status, "passed");

    const androidLog = await fs.readFile(
      path.join(payload.results[0].artifactRoot, "loop", "iterations.jsonl"),
      "utf8"
    );
    const iosLog = await fs.readFile(
      path.join(payload.results[1].artifactRoot, "loop", "iterations.jsonl"),
      "utf8"
    );
    assert.equal(JSON.parse(androidLog.trim()).test_result, "passed");
    assert.equal(JSON.parse(iosLog.trim()).test_result, "passed");

    const summaryReport = JSON.parse(await fs.readFile(payload.summaryPath, "utf8")) as {
      passed: boolean;
      totalTargets: number;
    };
    assert.equal(summaryReport.passed, true);
    assert.equal(summaryReport.totalTargets, 2);

    assert.equal(progressUpdates.length, 2);
    assert.equal(progressUpdates[1].progress, 2);
    assert.equal(progressUpdates[1].total, 2);
  } finally {
    await mock.close();
  }
});

test("orchestrator.run_parallel_validation aggregates mixed pass/fail targets cleanly", async () => {
  const mock = await startMockAppium({ sessionIds: ["m1", "m2"] });
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    maxTestIterations: 1
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_parallel_validation"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Mixed parallel run",
          maxConcurrency: 2,
          targets: [
            {
              name: "android-pass",
              platform: "android",
              params: {
                runLint: false,
                runUnitTests: false,
                buildDebugApk: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "Android" },
                expectedTexts: ["Ana Sayfa"]
              }
            },
            {
              name: "ios-fail",
              platform: "ios",
              params: {
                runLint: false,
                runUnitTests: false,
                buildIosApp: false,
                bootSimulator: false,
                installApp: false,
                launchApp: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "iOS" },
                expectedTexts: ["ScreenThatDoesNotExist"]
              }
            }
          ]
        },
        { config }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.totalTargets, 2);
    assert.equal(payload.passedTargets, 1);
    assert.equal(payload.failedTargets, 1);
    assert.equal(payload.skippedTargets, 0);
    assert.equal(payload.results[0].status, "passed");
    assert.equal(payload.results[1].status, "failed");
    assert.notEqual(payload.results[0].runId, payload.results[1].runId);
  } finally {
    await mock.close();
  }
});

test("orchestrator.run_parallel_validation skips unstarted targets on stopOnFirstFailure", async () => {
  const mock = await startMockAppium({ sessionIds: ["sf1", "sf2", "sf3"] });
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    maxTestIterations: 1
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_parallel_validation"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Stop on first failure",
          maxConcurrency: 1,
          stopOnFirstFailure: true,
          targets: [
            {
              name: "target-1",
              platform: "android",
              params: {
                runLint: false,
                runUnitTests: false,
                buildDebugApk: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "Android" },
                expectedTexts: ["MissingBanner"]
              }
            },
            {
              name: "target-2",
              platform: "android",
              params: {
                runLint: false,
                runUnitTests: false,
                buildDebugApk: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "Android" },
                expectedTexts: ["Ana Sayfa"]
              }
            },
            {
              name: "target-3",
              platform: "ios",
              params: {
                runLint: false,
                runUnitTests: false,
                buildIosApp: false,
                bootSimulator: false,
                installApp: false,
                launchApp: false,
                collectEvidence: false,
                maxTestIterations: 1,
                appiumCapabilities: { platformName: "iOS" },
                expectedTexts: ["Ana Sayfa"]
              }
            }
          ]
        },
        { config }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.totalTargets, 3);
    assert.equal(payload.passedTargets, 0);
    assert.equal(payload.failedTargets, 1);
    assert.equal(payload.skippedTargets, 2);
    assert.equal(payload.results[0].status, "failed");
    assert.equal(payload.results[1].status, "skipped");
    assert.equal(payload.results[1].reason, "stopOnFirstFailure");
    assert.equal(payload.results[2].status, "skipped");
    assert.equal(payload.results[2].reason, "stopOnFirstFailure");
    assert.equal(
      mock.requests.filter((r) => r.method === "POST" && r.path === "/session").length,
      1
    );
  } finally {
    await mock.close();
  }
});

test("orchestrator.run_parallel_validation skips unstarted targets when AbortSignal is aborted", async () => {
  const controller = new AbortController();
  controller.abort(new Error("caller cancelled"));
  const mock = await startMockAppium();
  const config = await createTestConfig({
    appiumServerUrl: mock.serverUrl,
    maxTestIterations: 1
  });
  try {
    const tool = orchestratorTools().find(
      (entry) => entry.name === "orchestrator.run_parallel_validation"
    )!;
    const payload = json(
      await tool.handler(
        {
          goal: "Cancelled parallel validation",
          maxConcurrency: 2,
          targets: [
            {
              name: "android-a",
              platform: "android",
              params: {
                runLint: false,
                runUnitTests: false,
                buildDebugApk: false,
                collectEvidence: false
              }
            },
            {
              name: "ios-b",
              platform: "ios",
              params: {
                runLint: false,
                runUnitTests: false,
                buildIosApp: false,
                bootSimulator: false,
                installApp: false,
                launchApp: false,
                collectEvidence: false
              }
            }
          ]
        },
        { config, signal: controller.signal }
      )
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.totalTargets, 2);
    assert.equal(payload.passedTargets, 0);
    assert.equal(payload.failedTargets, 0);
    assert.equal(payload.skippedTargets, 2);
    assert.equal(payload.results[0].status, "skipped");
    assert.equal(payload.results[0].reason, "cancelled");
    assert.equal(payload.results[1].status, "skipped");
    assert.equal(payload.results[1].reason, "cancelled");
    assert.equal(mock.requests.length, 0);
  } finally {
    await mock.close();
  }
});
