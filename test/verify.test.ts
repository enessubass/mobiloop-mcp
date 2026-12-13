import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { verifyTools } from "../src/tools/verify.js";
import { createTestConfig, startMockAppium } from "./helpers.js";

function parseJsonResponse(response: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n"));
}

function solidPng(width: number, height: number, rgba: [number, number, number, number]): PNG {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i += 1) {
    const offset = i * 4;
    png.data[offset] = rgba[0];
    png.data[offset + 1] = rgba[1];
    png.data[offset + 2] = rgba[2];
    png.data[offset + 3] = rgba[3];
  }
  return png;
}

test("accessibility label checks ignore enabled layout containers", async () => {
  const config = await createTestConfig();
  const sourcePath = path.join(config.workspaceRoot, "screen.xml");
  await fs.writeFile(
    sourcePath,
    `<hierarchy>
      <android.widget.FrameLayout enabled="true" />
      <android.view.View enabled="true" />
      <android.widget.Button enabled="true" clickable="true" />
    </hierarchy>`,
    "utf8"
  );
  const tool = verifyTools().find((entry) => entry.name === "verify.assert_accessibility_labels");
  const response = await tool!.handler({ sourcePath: "screen.xml" }, { config });
  const text = response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  const payload = JSON.parse(text) as { passed: boolean; findings: string[] };

  assert.equal(payload.passed, false);
  assert.equal(payload.findings.length, 1);
  assert.match(payload.findings[0], /android\.widget\.Button/);
});

test("screen text and navigation assertions match visible attributes instead of raw XML tag names", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const screenTool = verifyTools().find(
      (entry) => entry.name === "verify.assert_screen_contains_text"
    )!;
    const navTool = verifyTools().find(
      (entry) => entry.name === "verify.assert_navigation_reached"
    )!;

    const tagNameCheck = parseJsonResponse(
      await screenTool.handler({ sessionId: "s1", text: "TextView" }, { config })
    );
    assert.equal(tagNameCheck.passed, false);

    const attrNameCheck = parseJsonResponse(
      await screenTool.handler({ sessionId: "s1", text: "clickable" }, { config })
    );
    assert.equal(attrNameCheck.passed, false);

    const visibleTextCheck = parseJsonResponse(
      await screenTool.handler({ sessionId: "s1", text: "Ana Sayfa" }, { config })
    );
    assert.equal(visibleTextCheck.passed, true);

    const navFalse = parseJsonResponse(
      await navTool.handler({ sessionId: "s1", expectedText: "EditText" }, { config })
    );
    assert.equal(navFalse.passed, false);

    const navTrue = parseJsonResponse(
      await navTool.handler({ sessionId: "s1", expectedText: "Giriş Yap" }, { config })
    );
    assert.equal(navTrue.passed, true);
  } finally {
    mock.close();
  }
});

test("verify.assert_api_response disables redirects and caps oversized response bodies", async () => {
  const config = await createTestConfig({ apiAllowlist: ["http://127.0.0.1:*"] });
  const originalFetch = globalThis.fetch;
  let capturedRedirect: RequestRedirect | undefined;
  globalThis.fetch = async (_input, init) => {
    capturedRedirect = init?.redirect;
    const oversized = "A".repeat(3 * 1024 * 1024);
    return new Response(oversized, { status: 200 });
  };
  try {
    const tool = verifyTools().find((entry) => entry.name === "verify.assert_api_response")!;
    const payload = parseJsonResponse(
      await tool.handler({ url: "http://127.0.0.1:8080/big", expectedStatus: 200 }, { config })
    );
    assert.equal(capturedRedirect, "error");
    assert.equal(payload.passed, true);
    assert.equal(payload.truncated, true);
    const saved = await fs.readFile(payload.evidencePath, "utf8");
    assert.equal(Buffer.byteLength(saved, "utf8"), 2 * 1024 * 1024);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verify artifact tools allow reading files from artifactsDir outside workspaceRoot", async () => {
  const externalArtifacts = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-ext-artifacts-"));
  const config = await createTestConfig({ artifactsDir: externalArtifacts });
  const logFile = path.join(externalArtifacts, "run.log");
  const xmlFile = path.join(externalArtifacts, "screen.xml");
  const pngA = path.join(externalArtifacts, "a.png");
  const pngB = path.join(externalArtifacts, "b.png");
  await fs.writeFile(logFile, "I/App: All good\n", "utf8");
  await fs.writeFile(
    xmlFile,
    '<hierarchy><Button clickable="true" text="OK" /></hierarchy>',
    "utf8"
  );
  const img = solidPng(4, 4, [10, 20, 30, 255]);
  await fs.writeFile(pngA, PNG.sync.write(img));
  await fs.writeFile(pngB, PNG.sync.write(img));

  const tools = new Map(verifyTools().map((tool) => [tool.name, tool]));
  const logResult = parseJsonResponse(
    await tools.get("verify.assert_no_crash_in_logcat")!.handler({ logPath: logFile }, { config })
  );
  assert.equal(logResult.passed, true);

  const a11yResult = parseJsonResponse(
    await tools
      .get("verify.assert_accessibility_labels")!
      .handler({ sourcePath: xmlFile }, { config })
  );
  assert.equal(a11yResult.passed, true);

  const diffResult = parseJsonResponse(
    await tools
      .get("verify.assert_screenshot_diff")!
      .handler({ baselinePath: pngA, actualPath: pngB }, { config })
  );
  assert.equal(diffResult.passed, true);

  const hashResult = parseJsonResponse(
    await tools.get("verify.hash_artifact")!.handler({ path: logFile }, { config })
  );
  assert.equal(typeof hashResult.sha256, "string");
  assert.equal(hashResult.sha256.length, 64);
});

test("verify.assert_screenshot_diff masks dynamic pixels inside ignoreRegions", async () => {
  const config = await createTestConfig();
  const basePng = solidPng(10, 10, [255, 255, 255, 255]);
  const actualPng = solidPng(10, 10, [255, 255, 255, 255]);
  // Mutate top status-bar area (y: 0..1, x: 0..9)
  for (let y = 0; y < 2; y += 1) {
    for (let x = 0; x < 10; x += 1) {
      const offset = (y * 10 + x) * 4;
      actualPng.data[offset] = 255;
      actualPng.data[offset + 1] = 0;
      actualPng.data[offset + 2] = 0;
    }
  }
  const basePath = path.join(config.workspaceRoot, "base.png");
  const actualPath = path.join(config.workspaceRoot, "actual.png");
  await fs.writeFile(basePath, PNG.sync.write(basePng));
  await fs.writeFile(actualPath, PNG.sync.write(actualPng));

  const tool = verifyTools().find((entry) => entry.name === "verify.assert_screenshot_diff")!;
  const unmasked = parseJsonResponse(
    await tool.handler(
      { baselinePath: "base.png", actualPath: "actual.png", maxDiffRatio: 0 },
      { config }
    )
  );
  assert.equal(unmasked.passed, false);
  assert.equal(unmasked.diffPixels, 20);

  const masked = parseJsonResponse(
    await tool.handler(
      {
        baselinePath: "base.png",
        actualPath: "actual.png",
        maxDiffRatio: 0,
        ignoreRegions: [{ x: 0, y: 0, width: 10, height: 2 }]
      },
      { config }
    )
  );
  assert.equal(masked.passed, true);
  assert.equal(masked.diffPixels, 0);
  assert.equal(masked.ignoredPixels, 20);
});

test("verify.assert_sqlite_query rejects multi-statement, dot-commands, and block comments", async () => {
  const config = await createTestConfig();
  const dbPath = path.join(config.workspaceRoot, "app.db");
  await fs.writeFile(dbPath, "", "utf8");
  const tool = verifyTools().find((entry) => entry.name === "verify.assert_sqlite_query")!;

  for (const query of [
    "SELECT 1; SELECT 2",
    ".shell id\nSELECT 1",
    "SELECT 1\n.output /tmp/pwn",
    "SELECT /* comment */ 1",
    "/* hidden */ SELECT 1"
  ]) {
    await assert.rejects(tool.handler({ databasePath: "app.db", query }, { config }), Error, query);
  }
});

test("verify.assert_api_response evaluates jsonAssertions, expectedHeaders, maxDurationMs, and failOnGraphqlErrors", async () => {
  const config = await createTestConfig({ apiAllowlist: ["http://127.0.0.1:*"] });
  const originalFetch = globalThis.fetch;
  let mockBody = JSON.stringify({
    data: {
      user: { role: "admin", email: "qa@mobiloop.test" },
      items: [{ id: "item-1" }, { id: "item-2" }]
    }
  });
  let delayMs = 0;

  globalThis.fetch = async () => {
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return new Response(mockBody, {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "X-Request-Id": "req-42"
      }
    });
  };

  try {
    const tool = verifyTools().find((entry) => entry.name === "verify.assert_api_response")!;

    const passing = parseJsonResponse(
      await tool.handler(
        {
          url: "http://127.0.0.1:8080/graphql",
          expectedStatus: 200,
          maxDurationMs: 5_000,
          expectedHeaders: {
            "content-type": "application/json",
            "x-request-id": "req-42"
          },
          jsonAssertions: [
            { path: "data.user.role", equals: "admin" },
            { path: "data.user.email", contains: "@mobiloop.test" },
            { path: "data.items.0.id", equals: "item-1" },
            { path: "data.missingField", exists: false }
          ],
          failOnGraphqlErrors: true
        },
        { config }
      )
    );
    assert.equal(passing.passed, true);
    assert.deepEqual(passing.headerMismatches, []);
    assert.deepEqual(passing.jsonAssertionFailures, []);
    assert.deepEqual(passing.graphqlErrors, []);

    mockBody = JSON.stringify({
      data: null,
      errors: [{ message: "Unauthorized" }]
    });
    const gqlFail = parseJsonResponse(
      await tool.handler(
        {
          url: "http://127.0.0.1:8080/graphql",
          expectedHeaders: { "x-missing": "value" },
          jsonAssertions: [{ path: "data.user.role", equals: "admin" }],
          failOnGraphqlErrors: true
        },
        { config }
      )
    );
    assert.equal(gqlFail.passed, false);
    assert.equal(gqlFail.headerMismatches.length, 1);
    assert.equal(gqlFail.jsonAssertionFailures.length, 1);
    assert.equal(gqlFail.graphqlErrors.length, 1);

    mockBody = JSON.stringify({ ok: true });
    delayMs = 35;
    const slowFail = parseJsonResponse(
      await tool.handler(
        {
          url: "http://127.0.0.1:8080/slow",
          maxDurationMs: 5
        },
        { config }
      )
    );
    assert.equal(slowFail.passed, false);
    assert.equal(slowFail.durationExceeded, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("verify.assert_accessibility_labels respects hidden exclusions, expanded iOS controls, and requireSpokenLabel", async () => {
  const config = await createTestConfig();
  const sourcePath = path.join(config.workspaceRoot, "a11y.xml");
  await fs.writeFile(
    sourcePath,
    `<hierarchy>
      <android.widget.Button clickable="true" resource-id="com.demo:id/submit_btn" />
      <android.widget.Button clickable="true" displayed="false" />
      <android.widget.Button clickable="true" importantForAccessibility="no" />
      <XCUIElementTypeSwitch visible="false" />
      <XCUIElementTypeSlider />
      <XCUIElementTypeTab label="Home" />
    </hierarchy>`,
    "utf8"
  );

  const tool = verifyTools().find((entry) => entry.name === "verify.assert_accessibility_labels")!;
  const defaultMode = parseJsonResponse(await tool.handler({ sourcePath: "a11y.xml" }, { config }));
  assert.equal(defaultMode.passed, false);
  // Only XCUIElementTypeSlider fails in default mode (resource-id satisfies submit_btn; hidden/ignored nodes skipped)
  assert.equal(defaultMode.findings.length, 1);
  assert.match(defaultMode.findings[0], /XCUIElementTypeSlider/);

  const strictSpoken = parseJsonResponse(
    await tool.handler({ sourcePath: "a11y.xml", requireSpokenLabel: true }, { config })
  );
  assert.equal(strictSpoken.passed, false);
  // Both submit_btn (resource-id only) and XCUIElementTypeSlider fail when requireSpokenLabel=true
  assert.equal(strictSpoken.findings.length, 2);
  assert.ok(strictSpoken.findings.some((entry: string) => entry.includes("submit_btn")));
  assert.ok(strictSpoken.findings.some((entry: string) => entry.includes("XCUIElementTypeSlider")));
});

test("verify.collect_performance_metrics parses adb dumpsys meminfo and gfxinfo and enforces thresholds", async () => {
  const config = await createTestConfig();
  const fakeAdbPath = path.join(config.workspaceRoot, "fake-adb.sh");
  await fs.writeFile(
    fakeAdbPath,
    `#!/bin/sh
if echo "$*" | grep -q "meminfo"; then
  cat <<'EOF'
Applications Memory Usage (in Kilobytes):
  Java Heap:    24576
  Native Heap:  32768
  TOTAL PSS:   102400            TOTAL RSS:   140000
EOF
  exit 0
fi
if echo "$*" | grep -q "gfxinfo"; then
  cat <<'EOF'
Graphics info for pid 1234 [com.demo.app]:
Total frames rendered: 200
Janky frames: 12 (6.00%)
50th percentile: 7ms
90th percentile: 14ms
95th percentile: 19ms
99th percentile: 31ms
EOF
  exit 0
fi
exit 1
`,
    { encoding: "utf8", mode: 0o755 }
  );

  const adbConfig = { ...config, adbPath: fakeAdbPath };
  const tool = verifyTools().find((entry) => entry.name === "verify.collect_performance_metrics")!;

  const withinBudget = parseJsonResponse(
    await tool.handler(
      {
        packageName: "com.demo.app",
        serial: "emulator-5554",
        maxMemoryMb: 128,
        maxJankRatio: 0.1
      },
      { config: adbConfig }
    )
  );
  assert.equal(withinBudget.passed, true);
  assert.equal(withinBudget.metrics.totalPssKb, 102400);
  assert.equal(withinBudget.metrics.memoryMb, 100);
  assert.equal(withinBudget.metrics.totalFrames, 200);
  assert.equal(withinBudget.metrics.jankyFrames, 12);
  assert.equal(withinBudget.metrics.jankRatio, 0.06);
  assert.deepEqual(withinBudget.metrics.percentilesMs, { p50: 7, p90: 14, p95: 19, p99: 31 });
  assert.ok(await fs.stat(withinBudget.artifactPath));

  const overBudget = parseJsonResponse(
    await tool.handler(
      {
        packageName: "com.demo.app",
        maxMemoryMb: 80,
        maxJankRatio: 0.05
      },
      { config: adbConfig }
    )
  );
  assert.equal(overBudget.passed, false);
  assert.equal(overBudget.thresholds.memoryPassed, false);
  assert.equal(overBudget.thresholds.jankPassed, false);

  await assert.rejects(
    tool.handler({ packageName: "com.demo.app;id" }, { config: adbConfig }),
    /Invalid packageName/
  );
});

test("verify.assert_no_crash_in_logcat catches fatal crash from crash buffer after PID restart and validates packageName", async () => {
  const config = await createTestConfig();
  const fakeAdbPath = path.join(config.workspaceRoot, "fake-adb-crash.sh");
  await fs.writeFile(
    fakeAdbPath,
    `#!/bin/sh
if echo "$*" | grep -q "pidof"; then
  echo "2222"
  exit 0
fi
if echo "$*" | grep -q -- "-b crash"; then
  cat <<'EOF'
--------- beginning of crash
E/AndroidRuntime( 1111): FATAL EXCEPTION: main
E/AndroidRuntime( 1111): Process: com.demo.app, PID: 1111
E/AndroidRuntime( 1111): java.lang.NullPointerException: boom
EOF
  exit 0
fi
if echo "$*" | grep -q -- "--pid 2222"; then
  echo "I/DemoApp( 2222): Restarted cleanly after crash"
  exit 0
fi
exit 0
`,
    { encoding: "utf8", mode: 0o755 }
  );

  const adbConfig = { ...config, adbPath: fakeAdbPath };
  const tools = new Map(verifyTools().map((entry) => [entry.name, entry]));
  const crashTool = tools.get("verify.assert_no_crash_in_logcat")!;

  const result = parseJsonResponse(
    await crashTool.handler(
      { serial: "emulator-5554", packageName: "com.demo.app" },
      { config: adbConfig }
    )
  );
  assert.equal(result.passed, false);
  assert.ok(result.findings.some((entry: string) => entry.includes("FATAL EXCEPTION")));

  await assert.rejects(
    crashTool.handler({ packageName: "com.demo;rm -rf /" }, { config: adbConfig }),
    /Invalid packageName/
  );
  await assert.rejects(
    tools
      .get("verify.collect_evidence")!
      .handler({ packageName: "com.demo$(id)" }, { config: adbConfig }),
    /Invalid packageName/
  );
});
