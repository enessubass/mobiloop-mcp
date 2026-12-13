import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { XMLValidator } from "fast-xml-parser";
import { ciTools } from "../src/tools/ci.js";
import { computeFlakeMetrics, loopTools } from "../src/tools/loop.js";
import { createTestConfig } from "./helpers.js";

function parseJson(response: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n"));
}

test("loop tools survive corrupted JSONL lines and compute flake analytics", async () => {
  const config = await createTestConfig();
  const tools = new Map(loopTools().map((tool) => [tool.name, tool]));

  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 1,
      goal: "login-flow",
      build: "android-debug",
      device: "emulator-5554",
      test_result: "failed",
      failure: "Timeout waiting for Home screen",
      root_cause: "network_latency"
    },
    { config }
  );
  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 2,
      goal: "login-flow",
      build: "android-debug",
      device: "emulator-5554",
      test_result: "passed",
      fix: "Increased retry backoff",
      retest: "passed"
    },
    { config }
  );
  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 3,
      goal: "checkout-flow",
      build: "android-debug",
      device: "emulator-5554",
      test_result: "passed"
    },
    { config }
  );

  // Inject truncated/corrupted lines into iterations.jsonl
  const jsonlPath = path.join(config.artifactsDir, "loop", "iterations.jsonl");
  await fs.appendFile(
    jsonlPath,
    `{"iteration":4,"goal":"broken\nnot-json-at-all\n"primitive"\n`,
    "utf8"
  );

  const readRes = parseJson(await tools.get("loop.read_iterations")!.handler({}, { config }));
  assert.equal(readRes.iterations.length, 3);
  assert.equal(readRes.corruptedLineCount, 3);
  assert.equal(readRes.analytics.total, 3);
  assert.equal(readRes.analytics.passed, 2);
  assert.equal(readRes.analytics.failed, 1);
  assert.equal(readRes.analytics.flakeCount, 1);
  assert.deepEqual(readRes.analytics.flakyGoals, ["login-flow"]);
  assert.equal(readRes.analytics.flakeRate, 0.5);

  const reportRes = parseJson(
    await tools
      .get("loop.generate_report")!
      .handler({ title: "Nightly QA", finalStatus: "passed" }, { config })
  );
  assert.equal(reportRes.corruptedLineCount, 3);
  assert.equal(reportRes.analytics.flakeCount, 1);
  const reportText = await fs.readFile(reportRes.reportPath, "utf8");
  assert.match(reportText, /Flaky goals: 1/);
  assert.match(reportText, /Skipped corrupted JSONL lines: 3/);
});

test("computeFlakeMetrics handles empty and multi-goal iteration sets", () => {
  const empty = computeFlakeMetrics([]);
  assert.equal(empty.total, 0);
  assert.equal(empty.passRate, 0);
  assert.equal(empty.flakeRate, 0);

  const metrics = computeFlakeMetrics([
    { goal: "g1", test_result: "failed" },
    { goal: "g1", test_result: "passed" },
    { goal: "g2", test_result: "failed" },
    { goal: "g3", test_result: "passed" }
  ]);
  assert.equal(metrics.total, 4);
  assert.equal(metrics.passed, 2);
  assert.equal(metrics.failed, 2);
  assert.equal(metrics.passRate, 0.5);
  assert.equal(metrics.flakeCount, 1);
  assert.deepEqual(metrics.flakyGoals, ["g1"]);
});

test("loop.export_junit produces valid XML with proper escaping and failure details", async () => {
  const config = await createTestConfig();
  const tools = new Map(loopTools().map((tool) => [tool.name, tool]));

  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 1,
      goal: `auth <oauth> & "sso"`,
      build: "ios-sim",
      device: "iPhone 15",
      test_result: "failed",
      failure: `Expected <Button> & 'OK' "label"`,
      root_cause: "missing_label"
    },
    { config }
  );
  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 2,
      goal: `auth <oauth> & "sso"`,
      build: "ios-sim",
      device: "iPhone 15",
      test_result: "passed"
    },
    { config }
  );

  const exported = parseJson(
    await tools.get("loop.export_junit")!.handler({ suiteName: `Suite <A&B>` }, { config })
  );
  assert.equal(exported.total, 2);
  assert.equal(exported.failures, 1);
  assert.equal(exported.flaky, 1);

  const xml = await fs.readFile(exported.junitPath, "utf8");
  assert.equal(XMLValidator.validate(xml), true);
  assert.match(xml, /<testsuites name="Suite &lt;A&amp;B&gt;"/);
  assert.match(
    xml,
    /<failure message="Expected &lt;Button&gt; &amp; &apos;OK&apos; &quot;label&quot;"/
  );
  assert.match(xml, /<property name="flaky" value="true" \/>/);
});

test("loop.export_html produces dark-mode evidence report with strict XSS escaping", async () => {
  const config = await createTestConfig();
  const tools = new Map(loopTools().map((tool) => [tool.name, tool]));
  const screenshotPath = path.join(config.artifactsDir, "screenshots", "step1.png");
  await fs.mkdir(path.dirname(screenshotPath), { recursive: true });
  await fs.writeFile(screenshotPath, "fake-png", "utf8");

  await tools.get("loop.record_iteration")!.handler(
    {
      iteration: 1,
      goal: `<script>alert("xss")</script>`,
      build: "debug",
      device: "pixel-8",
      test_result: "failed",
      failure: `<img src=x onerror=alert(1)>`,
      root_cause: `<b>crash</b>`,
      artifacts: [screenshotPath, `javascript:alert(1)`]
    },
    { config }
  );

  const exported = parseJson(
    await tools
      .get("loop.export_html")!
      .handler({ title: `Report <script>evil()</script>` }, { config })
  );
  assert.equal(exported.total, 1);
  assert.equal(exported.failed, 1);
  assert.equal(exported.passed, 0);

  const html = await fs.readFile(exported.htmlPath, "utf8");
  assert.match(html, /color-scheme:\s*dark/);
  assert.ok(!html.includes("<script>alert("), "raw script tag must be escaped");
  assert.ok(!html.includes("<script>evil()"), "raw script tag in title must be escaped");
  assert.ok(!html.includes("<img src=x"), "raw img tag must be escaped");
  assert.ok(!html.includes('href="javascript:'), "javascript: URI must never be rendered as link");
  assert.match(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/);
  assert.match(html, /href="\.\.\/screenshots\/step1\.png"/);
});

test("ci.collect_artifact_manifest computes totalBytes and byGroup counts", async () => {
  const config = await createTestConfig();
  await fs.mkdir(path.join(config.artifactsDir, "logs"), { recursive: true });
  await fs.mkdir(path.join(config.artifactsDir, "security"), { recursive: true });
  await fs.writeFile(path.join(config.artifactsDir, "logs", "a.log"), "12345", "utf8");
  await fs.writeFile(path.join(config.artifactsDir, "logs", "b.log"), "1234567890", "utf8");
  await fs.writeFile(path.join(config.artifactsDir, "security", "scan.json"), "{}", "utf8");
  await fs.writeFile(path.join(config.artifactsDir, "top.txt"), "abc", "utf8");

  const tool = ciTools().find((entry) => entry.name === "ci.collect_artifact_manifest")!;
  const result = parseJson(await tool.handler({}, { config }));

  assert.equal(result.files, 4);
  assert.equal(result.totalBytes, 5 + 10 + 2 + 3);
  assert.deepEqual(result.byGroup, {
    logs: 2,
    security: 1,
    root: 1
  });

  const manifest = JSON.parse(await fs.readFile(result.manifestPath, "utf8"));
  assert.equal(manifest.totalBytes, 20);
  assert.deepEqual(manifest.byGroup, { logs: 2, security: 1, root: 1 });
  assert.equal(manifest.files.length, 4);
});

test("loop.record_iteration redacts Bearer tokens and emails on disk when redactArtifacts is true", async () => {
  const config = await createTestConfig({ redactArtifacts: true });
  const tool = loopTools().find((entry) => entry.name === "loop.record_iteration")!;

  const res = parseJson(
    await tool.handler(
      {
        iteration: 1,
        goal: "oauth-login for qa.user@example.com",
        build: "android-debug",
        device: "pixel-8",
        test_result: "failed",
        failure: "401 Unauthorized with Authorization: Bearer super-secret-jwt-token-42",
        root_cause: "Expired token for qa.user@example.com",
        fix: "Refresh Bearer another-secret-999 before retry"
      },
      { config }
    )
  );

  const rawJsonl = await fs.readFile(res.filePath, "utf8");
  assert.ok(rawJsonl.includes("Bearer [REDACTED_TOKEN]"));
  assert.ok(rawJsonl.includes("[REDACTED_EMAIL]"));
  assert.ok(!rawJsonl.includes("super-secret-jwt-token-42"));
  assert.ok(!rawJsonl.includes("another-secret-999"));
  assert.ok(!rawJsonl.includes("qa.user@example.com"));
});
