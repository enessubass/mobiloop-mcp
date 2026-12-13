import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { Client, type ClientOptions } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createMcpServer } from "../src/server.js";
import { allTools } from "../src/tools/index.js";
import { McpTool, ServerConfig, jsonResponse } from "../src/types.js";
import { objectSchema, stringSchema } from "../src/schema.js";
import { signApproval } from "../src/utils/approval.js";
import { createTestConfig } from "./helpers.js";

const ONE_PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
  "base64"
);

async function connectTestPair(
  tools: McpTool[],
  config: ServerConfig,
  clientOptions?: ClientOptions,
  configureClient?: (client: Client) => void
) {
  const created = await createMcpServer("mobiloop-test-server", tools, config);
  const client = new Client({ name: "mobiloop-test-client", version: "1.0.0" }, clientOptions);
  configureClient?.(client);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([created.server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    ...created,
    client,
    close: async () => {
      await Promise.allSettled([client.close(), created.server.close()]);
    }
  };
}

test("MCP resources list artifacts, infer MIME types, read PNG blobs, redact text, and reject traversal", async () => {
  const config = await createTestConfig({ redactArtifacts: true });
  const pngPath = path.join(config.artifactsDir, "screenshots", "login.png");
  const logPath = path.join(config.artifactsDir, "logs", "session.log");
  const jsonPath = path.join(config.artifactsDir, "reports", "summary.json");
  const outsidePath = path.join(config.workspaceRoot, "outside-secret.txt");
  const symlinkPath = path.join(config.artifactsDir, "logs", "escape.txt");

  await fs.mkdir(path.dirname(pngPath), { recursive: true });
  await fs.mkdir(path.dirname(logPath), { recursive: true });
  await fs.mkdir(path.dirname(jsonPath), { recursive: true });
  await fs.writeFile(pngPath, ONE_PIXEL_PNG);
  await fs.writeFile(
    logPath,
    "Authorization: Bearer super-secret-token-12345\nuser@example.com\n",
    "utf8"
  );
  await fs.writeFile(jsonPath, JSON.stringify({ passed: true }), "utf8");
  await fs.writeFile(outsidePath, "TOP_SECRET_OUTSIDE", "utf8");
  await fs.symlink(outsidePath, symlinkPath);

  const pair = await connectTestPair([], config);
  try {
    const listed = await pair.client.listResources();
    const byUri = new Map(listed.resources.map((resource) => [resource.uri, resource]));

    assert.equal(byUri.get("mobiloop://artifacts/screenshots/login.png")?.mimeType, "image/png");
    assert.equal(byUri.get("mobiloop://artifacts/logs/session.log")?.mimeType, "text/plain");
    assert.equal(
      byUri.get("mobiloop://artifacts/reports/summary.json")?.mimeType,
      "application/json"
    );
    assert.equal(byUri.has("mobiloop://artifacts/logs/escape.txt"), false);

    const pngResult = await pair.client.readResource({
      uri: "mobiloop://artifacts/screenshots/login.png"
    });
    assert.equal(pngResult.contents.length, 1);
    assert.equal(pngResult.contents[0].mimeType, "image/png");
    assert.ok("blob" in pngResult.contents[0]);
    assert.equal(pngResult.contents[0].blob, ONE_PIXEL_PNG.toString("base64"));

    const logResult = await pair.client.readResource({
      uri: "mobiloop://artifacts/logs/session.log"
    });
    assert.equal(logResult.contents.length, 1);
    assert.ok("text" in logResult.contents[0]);
    assert.match(logResult.contents[0].text, /Bearer \[REDACTED_TOKEN\]/);
    assert.match(logResult.contents[0].text, /\[REDACTED_EMAIL\]/);
    assert.doesNotMatch(logResult.contents[0].text, /super-secret-token-12345/);

    await assert.rejects(
      () => pair.client.readResource({ uri: "mobiloop://artifacts/../outside-secret.txt" }),
      /escapes artifactsDir/
    );
    await assert.rejects(
      () => pair.client.readResource({ uri: "mobiloop://artifacts/%2e%2e/outside-secret.txt" }),
      /escapes artifactsDir/
    );
    await assert.rejects(
      () => pair.client.readResource({ uri: "mobiloop://artifacts/logs/escape.txt" }),
      /escapes artifactsDir/
    );
  } finally {
    await pair.close();
  }
});

test("MCP prompts expose curated MobiLoop workflows and validate required arguments", async () => {
  const config = await createTestConfig();
  const pair = await connectTestPair([], config);
  try {
    const listed = await pair.client.listPrompts();
    const names = listed.prompts.map((prompt) => prompt.name);
    assert.deepEqual(names, [
      "mobile-qa-smoke",
      "mobile-security-audit",
      "mobile-fix-and-retest",
      "mobile-release-readiness"
    ]);

    const qaPrompt = await pair.client.getPrompt({
      name: "mobile-qa-smoke",
      arguments: { goal: "Verify checkout flow", platform: "android" }
    });
    assert.equal(qaPrompt.messages.length, 2);
    assert.equal(qaPrompt.messages[0].role, "user");
    assert.equal(qaPrompt.messages[1].role, "assistant");
    assert.equal(qaPrompt.messages[0].content.type, "text");
    assert.match(qaPrompt.messages[0].content.text, /Verify checkout flow/);
    assert.equal(qaPrompt.messages[1].content.type, "text");
    assert.match(qaPrompt.messages[1].content.text, /orchestrator\.run_android_validation_loop/);

    const secPrompt = await pair.client.getPrompt({
      name: "mobile-security-audit",
      arguments: { threshold: "critical" }
    });
    assert.equal(secPrompt.messages[0].content.type, "text");
    assert.match(secPrompt.messages[0].content.text, /critical/);

    await assert.rejects(
      () => pair.client.getPrompt({ name: "mobile-qa-smoke", arguments: {} }),
      /Missing required prompt argument: goal/
    );
    await assert.rejects(
      () => pair.client.getPrompt({ name: "unknown-prompt", arguments: {} }),
      /Unknown prompt/
    );
  } finally {
    await pair.close();
  }
});

test("MCP server enforces executionMode policy (allowedInCi and allowedInInteractive)", async () => {
  const sampleTools: McpTool[] = [
    {
      name: "device.clear_app_data",
      description: "Clear app data (blocked in CI by default policy)",
      inputSchema: objectSchema({}),
      async handler() {
        return jsonResponse({ cleared: true });
      }
    },
    {
      name: "env.preflight",
      description: "Read-only preflight check (allowed in CI)",
      inputSchema: objectSchema({}),
      async handler() {
        return jsonResponse({ ok: true });
      }
    },
    {
      name: "custom.ci_only_tool",
      description: "CI-only tool",
      inputSchema: objectSchema({}),
      async handler() {
        return jsonResponse({ ranInCi: true });
      }
    }
  ];

  const ciConfig = await createTestConfig({
    executionMode: "ci",
    requireApproval: false,
    toolPolicies: {
      "custom.ci_only_tool": { allowedInCi: true, allowedInInteractive: false }
    }
  });
  const ciPair = await connectTestPair(sampleTools, ciConfig);
  try {
    const blocked = await ciPair.client.callTool({ name: "device.clear_app_data", arguments: {} });
    assert.equal(blocked.isError, true);
    const blockedText = (blocked.content as Array<{ text?: string }>)
      .map((c) => c.text ?? "")
      .join("");
    assert.match(blockedText, /executionMode "ci"/);

    const allowed = await ciPair.client.callTool({ name: "env.preflight", arguments: {} });
    assert.equal(allowed.isError, undefined);

    const ciOnly = await ciPair.client.callTool({ name: "custom.ci_only_tool", arguments: {} });
    assert.equal(ciOnly.isError, undefined);
  } finally {
    await ciPair.close();
  }

  const interactiveConfig = await createTestConfig({
    executionMode: "interactive",
    requireApproval: false,
    toolPolicies: {
      "custom.ci_only_tool": { allowedInCi: true, allowedInInteractive: false }
    }
  });
  const interactivePair = await connectTestPair(sampleTools, interactiveConfig);
  try {
    const blockedInteractive = await interactivePair.client.callTool({
      name: "custom.ci_only_tool",
      arguments: {}
    });
    assert.equal(blockedInteractive.isError, true);
    const blockedText = (blockedInteractive.content as Array<{ text?: string }>)
      .map((c) => c.text ?? "")
      .join("");
    assert.match(blockedText, /executionMode "interactive"/);
  } finally {
    await interactivePair.close();
  }
});

test("MCP CallTool wires reportProgress notifications and forwards AbortSignal cancellation", async () => {
  let observedSignalAborted = false;
  let releaseTool: (() => void) | undefined;

  const progressTool: McpTool = {
    name: "verify.progress_demo",
    description: "Reports progress milestones",
    inputSchema: objectSchema({ label: stringSchema }),
    async handler(_input, context) {
      await context.reportProgress?.(1, 3, "step-1");
      await context.reportProgress?.(2, 3, "step-2");
      await context.reportProgress?.(3, 3, "done");
      return jsonResponse({ ok: true });
    }
  };

  const cancellableTool: McpTool = {
    name: "verify.cancellable_demo",
    description: "Waits until aborted",
    inputSchema: objectSchema({}),
    async handler(_input, context) {
      await new Promise<void>((resolve) => {
        releaseTool = resolve;
        context.signal?.addEventListener(
          "abort",
          () => {
            observedSignalAborted = true;
            resolve();
          },
          { once: true }
        );
      });
      return jsonResponse({ aborted: Boolean(context.signal?.aborted) });
    }
  };

  const config = await createTestConfig({ requireApproval: false });
  const pair = await connectTestPair([progressTool, cancellableTool], config);
  try {
    const updates: Array<{ progress: number; total?: number; message?: string }> = [];
    const result = await pair.client.callTool(
      { name: "verify.progress_demo", arguments: { label: "smoke" } },
      undefined,
      {
        onprogress: (progress) => {
          updates.push({
            progress: progress.progress,
            total: progress.total,
            message: progress.message
          });
        }
      }
    );
    assert.equal(result.isError, undefined);
    assert.equal(updates.length, 3);
    assert.deepEqual(updates[0], { progress: 1, total: 3, message: "step-1" });
    assert.deepEqual(updates[2], { progress: 3, total: 3, message: "done" });

    const controller = new AbortController();
    const pendingCall = pair.client.callTool(
      { name: "verify.cancellable_demo", arguments: {} },
      undefined,
      { signal: controller.signal }
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    controller.abort(new Error("user cancelled"));
    await assert.rejects(() => pendingCall);
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(observedSignalAborted, true);
  } finally {
    releaseTool?.();
    await pair.close();
  }
});

test("MCP CallTool supports interactive human approval via native MCP elicitation", async () => {
  let executions = 0;
  let receivedArgs: unknown;
  const riskyTool: McpTool = {
    name: "device.clear_app_data",
    description: "Clear app data on target device",
    inputSchema: objectSchema({
      packageName: stringSchema,
      authHeader: stringSchema
    }),
    async handler(input) {
      executions += 1;
      receivedArgs = input;
      return jsonResponse({ cleared: true, executions });
    }
  };

  const config = await createTestConfig({ requireApproval: true, redactArtifacts: true });
  const elicitedMessages: string[] = [];

  const pair = await connectTestPair(
    [riskyTool],
    config,
    { capabilities: { elicitation: {} } },
    (client) => {
      client.setRequestHandler(ElicitRequestSchema, async (request) => {
        elicitedMessages.push(request.params.message);
        return {
          action: "accept" as const,
          content: {
            approved: true,
            reason: "Approved in test"
          }
        };
      });
    }
  );

  try {
    const result = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: {
        packageName: "com.example.demo",
        authHeader: "Bearer elicit-secret-12345"
      }
    });
    assert.equal(result.isError, undefined);
    assert.equal(executions, 1);
    assert.deepEqual(receivedArgs, {
      packageName: "com.example.demo",
      authHeader: "Bearer elicit-secret-12345"
    });
    assert.equal(elicitedMessages.length, 1);
    assert.match(elicitedMessages[0], /device\.clear_app_data/);
    assert.match(elicitedMessages[0], /Bearer \[REDACTED_TOKEN\]/);
    assert.doesNotMatch(elicitedMessages[0], /elicit-secret-12345/);

    // Explicit approval payload should bypass redundant elicitation.
    const explicitResult = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: {
        packageName: "com.example.explicit",
        approval: {
          approved: true,
          approvedBy: "qa-lead",
          reason: "Pre-approved fixture reset"
        }
      }
    });
    assert.equal(explicitResult.isError, undefined);
    assert.equal(executions, 2);
    assert.equal(elicitedMessages.length, 1);
    assert.deepEqual(receivedArgs, { packageName: "com.example.explicit" });
  } finally {
    await pair.close();
  }
});

test("MCP CallTool rejects high-impact tool when elicitation is declined, cancelled, or unapproved", async () => {
  const responses: Array<
    | { action: "decline" }
    | { action: "cancel" }
    | { action: "accept"; content: { approved: boolean; reason?: string } }
  > = [
    { action: "decline" },
    { action: "accept", content: { approved: false, reason: "Not now" } },
    { action: "cancel" }
  ];

  let executions = 0;
  const riskyTool: McpTool = {
    name: "device.clear_app_data",
    description: "Clear app data on target device",
    inputSchema: objectSchema({ packageName: stringSchema }),
    async handler() {
      executions += 1;
      return jsonResponse({ cleared: true });
    }
  };

  const config = await createTestConfig({ requireApproval: true });
  let idx = 0;
  const pair = await connectTestPair(
    [riskyTool],
    config,
    { capabilities: { elicitation: {} } },
    (client) => {
      client.setRequestHandler(ElicitRequestSchema, async () => {
        const next = responses[idx] ?? { action: "decline" as const };
        idx += 1;
        return next;
      });
    }
  );

  try {
    for (const expectedAction of ["decline", "accept", "cancel"]) {
      const result = await pair.client.callTool({
        name: "device.clear_app_data",
        arguments: { packageName: "com.example.demo" }
      });
      assert.equal(result.isError, true);
      const text = (result.content as Array<{ text?: string }>)
        .map((entry) => entry.text ?? "")
        .join("");
      assert.match(text, /declined/i);
      assert.match(text, new RegExp(`action=${expectedAction}`));
    }
    assert.equal(executions, 0);
  } finally {
    await pair.close();
  }
});

test("MCP CallTool falls back to standard approval error when client lacks elicitation capability", async () => {
  let executions = 0;
  const riskyTool: McpTool = {
    name: "device.clear_app_data",
    description: "Clear app data on target device",
    inputSchema: objectSchema({ packageName: stringSchema }),
    async handler() {
      executions += 1;
      return jsonResponse({ cleared: true });
    }
  };

  const config = await createTestConfig({ requireApproval: true });
  const pair = await connectTestPair([riskyTool], config);
  try {
    const result = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: { packageName: "com.example.demo" }
    });
    assert.equal(result.isError, true);
    const text = (result.content as Array<{ text?: string }>)
      .map((entry) => entry.text ?? "")
      .join("");
    assert.match(text, /Approval required/);
    assert.equal(executions, 0);
  } finally {
    await pair.close();
  }
});

test("MCP CallTool refuses unsigned elicitation bypass when MOBILOOP_APPROVAL_SECRET is set", async () => {
  const previousSecret = process.env.MOBILOOP_APPROVAL_SECRET;
  const secret = "super-strong-hmac-secret-for-test";
  process.env.MOBILOOP_APPROVAL_SECRET = secret;

  let executions = 0;
  let elicitCalls = 0;
  const riskyTool: McpTool = {
    name: "device.clear_app_data",
    description: "Clear app data on target device",
    inputSchema: objectSchema({ packageName: stringSchema }),
    async handler() {
      executions += 1;
      return jsonResponse({ cleared: true, executions });
    }
  };

  const config = await createTestConfig({ requireApproval: true });
  const pair = await connectTestPair(
    [riskyTool],
    config,
    { capabilities: { elicitation: {} } },
    (client) => {
      client.setRequestHandler(ElicitRequestSchema, async () => {
        elicitCalls += 1;
        return {
          action: "accept" as const,
          content: {
            approved: true,
            reason: "Attempted unsigned elicitation approval"
          }
        };
      });
    }
  );

  try {
    // 1. Without an approval payload, elicitation must NOT bypass MOBILOOP_APPROVAL_SECRET.
    const unsignedCall = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: { packageName: "com.example.demo" }
    });
    assert.equal(unsignedCall.isError, true);
    const unsignedText = (unsignedCall.content as Array<{ text?: string }>)
      .map((entry) => entry.text ?? "")
      .join("");
    assert.match(unsignedText, /MOBILOOP_APPROVAL_SECRET|HMAC-SHA256|Approval required/);
    assert.equal(elicitCalls, 0);
    assert.equal(executions, 0);

    // 2. Unsigned approval payload must also be rejected.
    const missingSigCall = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: {
        packageName: "com.example.demo",
        approval: {
          approved: true,
          approvedBy: "qa-lead",
          reason: "Missing signature"
        }
      }
    });
    assert.equal(missingSigCall.isError, true);
    assert.equal(executions, 0);

    // 3. Valid HMAC-signed approval payload succeeds.
    const approvalBase = {
      approvedBy: "qa-lead",
      reason: "Signed fixture reset",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    };
    const signedCall = await pair.client.callTool({
      name: "device.clear_app_data",
      arguments: {
        packageName: "com.example.demo",
        approval: {
          approved: true,
          ...approvalBase,
          signature: signApproval("device.clear_app_data", approvalBase, secret)
        }
      }
    });
    assert.equal(signedCall.isError, undefined);
    assert.equal(executions, 1);
    assert.equal(elicitCalls, 0);
  } finally {
    await pair.close();
    if (previousSecret === undefined) {
      delete process.env.MOBILOOP_APPROVAL_SECRET;
    } else {
      process.env.MOBILOOP_APPROVAL_SECRET = previousSecret;
    }
  }
});

test("policy.list_tools filters by config.toolProfile to match tools/list exactly", async () => {
  for (const profile of ["minimal", "security"] as const) {
    const config = await createTestConfig({ toolProfile: profile, requireApproval: false });
    const pair = await connectTestPair(allTools(config.toolPolicies), config);
    try {
      const listed = await pair.client.listTools();
      const listedNames = listed.tools.map((tool) => tool.name).sort();

      const policyRes = await pair.client.callTool({
        name: "policy.list_tools",
        arguments: {}
      });
      assert.equal(policyRes.isError, undefined);
      const parsed = JSON.parse(
        (policyRes.content as Array<{ text?: string }>).map((entry) => entry.text ?? "").join("")
      ) as { tools: Array<{ name: string }> };
      const policyNames = parsed.tools.map((tool) => tool.name).sort();

      assert.deepEqual(policyNames, listedNames);
    } finally {
      await pair.close();
    }
  }
});
