import assert from "node:assert/strict";
import test from "node:test";
import {
  buildApprovalElicitation,
  enforceToolApproval,
  hasApprovalPayload,
  signApproval,
  stripApproval
} from "../src/utils/approval.js";
import { McpTool } from "../src/types.js";
import { createTestConfig } from "./helpers.js";

const riskyTool: McpTool = {
  name: "device.clear_app_data",
  description: "test tool",
  inputSchema: { type: "object" },
  policy: {
    riskLevel: "dangerous",
    requiresApproval: true,
    allowedInCi: false,
    allowedInInteractive: true,
    writesWorkspace: false,
    writesDevice: true,
    networkAccess: false,
    producesArtifacts: true,
    approvalReason: "Mutates device state."
  },
  async handler() {
    return { content: [{ type: "text", text: "{}" }] };
  }
};

test("approval enforcement blocks high-impact tools when enabled", async () => {
  const config = await createTestConfig({ requireApproval: true });
  assert.throws(() => enforceToolApproval(riskyTool, {}, config), /Approval required/);
});

test("approval enforcement accepts valid approval payloads and strips them before handlers", async () => {
  const config = await createTestConfig({ requireApproval: true });
  const input = {
    packageName: "com.example",
    approval: {
      approved: true,
      approvedBy: "test",
      reason: "Clear fixture app data",
      expiresAt: new Date(Date.now() + 60_000).toISOString()
    }
  };
  assert.doesNotThrow(() => enforceToolApproval(riskyTool, input, config));
  assert.deepEqual(stripApproval(input), { packageName: "com.example" });
});

test("approval enforcement rejects expired approvals", async () => {
  const config = await createTestConfig({ requireApproval: true });
  assert.throws(
    () =>
      enforceToolApproval(
        riskyTool,
        {
          approval: {
            approved: true,
            approvedBy: "test",
            reason: "expired",
            expiresAt: new Date(Date.now() - 60_000).toISOString()
          }
        },
        config
      ),
    /expired/
  );
});

test("approval enforcement verifies HMAC-SHA256 signature when MOBILOOP_APPROVAL_SECRET is set", async () => {
  const config = await createTestConfig({ requireApproval: true });
  const originalSecret = process.env.MOBILOOP_APPROVAL_SECRET;
  const secret = "test-hmac-secret-value";
  process.env.MOBILOOP_APPROVAL_SECRET = secret;
  try {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const baseApproval = {
      approved: true,
      approvedBy: "qa-lead",
      reason: "Reset fixture state",
      expiresAt
    };

    assert.throws(
      () => enforceToolApproval(riskyTool, { approval: baseApproval }, config),
      /approval\.signature/
    );
    assert.throws(
      () =>
        enforceToolApproval(
          riskyTool,
          { approval: { ...baseApproval, signature: "0".repeat(64) } },
          config
        ),
      /invalid approval\.signature/
    );

    const wrongToolSignature = signApproval("other.tool", baseApproval, secret);
    assert.throws(
      () =>
        enforceToolApproval(
          riskyTool,
          { approval: { ...baseApproval, signature: wrongToolSignature } },
          config
        ),
      /invalid approval\.signature/
    );

    const validSignature = signApproval(riskyTool.name, baseApproval, secret);
    assert.doesNotThrow(() =>
      enforceToolApproval(
        riskyTool,
        { approval: { ...baseApproval, signature: validSignature } },
        config
      )
    );
  } finally {
    if (originalSecret === undefined) {
      delete process.env.MOBILOOP_APPROVAL_SECRET;
    } else {
      process.env.MOBILOOP_APPROVAL_SECRET = originalSecret;
    }
  }
});

test("hasApprovalPayload detects approval and __approval objects only", () => {
  assert.equal(hasApprovalPayload(undefined), false);
  assert.equal(hasApprovalPayload(null), false);
  assert.equal(hasApprovalPayload("approval"), false);
  assert.equal(hasApprovalPayload([]), false);
  assert.equal(hasApprovalPayload({}), false);
  assert.equal(hasApprovalPayload({ packageName: "com.example" }), false);
  assert.equal(hasApprovalPayload({ approval: "invalid" }), false);
  assert.equal(hasApprovalPayload({ approval: [] }), false);
  assert.equal(
    hasApprovalPayload({
      packageName: "com.example",
      approval: { approved: true, approvedBy: "qa", reason: "ok" }
    }),
    true
  );
  assert.equal(hasApprovalPayload({ __approval: { approved: false } }), true);
});

test("buildApprovalElicitation redacts secrets, strips approval keys, and bounds oversized inputs", () => {
  const secretInput = {
    packageName: "com.example.app",
    authorization: "Bearer super-secret-token-987654",
    apiKey: "AIzaSyA123456789012345678901234567890123",
    openAiKey: "sk-proj-abcdefghijklmnopqrstuvwxyz123456",
    approval: {
      approved: true,
      approvedBy: "should-be-stripped",
      reason: "should-be-stripped"
    }
  };

  const redacted = buildApprovalElicitation(riskyTool, secretInput, true);
  assert.equal(redacted.mode, "form");
  assert.match(redacted.message, /device\.clear_app_data/);
  assert.match(redacted.message, /Risk level: dangerous/);
  assert.match(redacted.message, /Mutates device state\./);
  assert.match(redacted.message, /com\.example\.app/);
  assert.match(redacted.message, /Bearer \[REDACTED_TOKEN\]/);
  assert.doesNotMatch(redacted.message, /super-secret-token-987654/);
  assert.doesNotMatch(redacted.message, /AIzaSyA123456789012345678901234567890123/);
  assert.doesNotMatch(redacted.message, /sk-proj-abcdefghijklmnopqrstuvwxyz123456/);
  assert.doesNotMatch(redacted.message, /should-be-stripped/);

  assert.equal(redacted.requestedSchema.type, "object");
  assert.deepEqual(redacted.requestedSchema.required, ["approved"]);
  assert.equal(redacted.requestedSchema.properties.approved.type, "boolean");
  assert.equal(redacted.requestedSchema.properties.reason.type, "string");

  const unredacted = buildApprovalElicitation(riskyTool, secretInput, false);
  assert.match(unredacted.message, /super-secret-token-987654/);
  assert.doesNotMatch(unredacted.message, /should-be-stripped/);

  const oversized = buildApprovalElicitation(riskyTool, { payload: "x".repeat(1200) }, true);
  const argsLine = oversized.message.split("\n").find((line) => line.startsWith("Arguments: "));
  assert.ok(argsLine);
  const preview = argsLine.slice("Arguments: ".length);
  assert.ok(preview.length <= 400, `Expected preview <= 400 chars, got ${preview.length}`);
  assert.ok(preview.endsWith("...(truncated)"));
});
