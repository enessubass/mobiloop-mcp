import assert from "node:assert/strict";
import test from "node:test";
import { enforceToolApproval, signApproval, stripApproval } from "../src/utils/approval.js";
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
