import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.js";

test("loadConfig rejects artifactsDir outside workspaceRoot", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalRoot = process.env.MOBILOOP_WORKSPACE_ROOT;
  const originalLegacyConfig = process.env.AGENTIC_MOBILE_MCP_CONFIG;
  const originalLegacyRoot = process.env.AGENTIC_MOBILE_WORKSPACE_ROOT;
  const configPath = path.join(dir, "mobiloop.config.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      workspaceRoot: dir,
      artifactsDir: "../outside"
    }),
    "utf8"
  );
  process.env.MOBILOOP_CONFIG = configPath;
  delete process.env.MOBILOOP_WORKSPACE_ROOT;
  delete process.env.AGENTIC_MOBILE_MCP_CONFIG;
  delete process.env.AGENTIC_MOBILE_WORKSPACE_ROOT;
  process.chdir(dir);
  try {
    await assert.rejects(() => loadConfig(), /artifactsDir must stay inside workspaceRoot/);
  } finally {
    process.chdir(originalCwd);
    if (originalConfig === undefined) {
      delete process.env.MOBILOOP_CONFIG;
    } else {
      process.env.MOBILOOP_CONFIG = originalConfig;
    }
    if (originalRoot === undefined) {
      delete process.env.MOBILOOP_WORKSPACE_ROOT;
    } else {
      process.env.MOBILOOP_WORKSPACE_ROOT = originalRoot;
    }
    if (originalLegacyConfig === undefined) {
      delete process.env.AGENTIC_MOBILE_MCP_CONFIG;
    } else {
      process.env.AGENTIC_MOBILE_MCP_CONFIG = originalLegacyConfig;
    }
    if (originalLegacyRoot === undefined) {
      delete process.env.AGENTIC_MOBILE_WORKSPACE_ROOT;
    } else {
      process.env.AGENTIC_MOBILE_WORKSPACE_ROOT = originalLegacyRoot;
    }
  }
});

test("loadConfig permits a host-controlled external artifacts directory", async () => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-workspace-"));
  const artifacts = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-artifacts-"));
  const originalCwd = process.cwd();
  const originalArtifacts = process.env.MOBILOOP_ARTIFACTS_DIR;
  const originalRoot = process.env.MOBILOOP_WORKSPACE_ROOT;
  process.env.MOBILOOP_ARTIFACTS_DIR = artifacts;
  process.env.MOBILOOP_WORKSPACE_ROOT = workspace;
  process.chdir(workspace);
  try {
    const config = await loadConfig();
    assert.equal(config.workspaceRoot, workspace);
    assert.equal(config.artifactsDir, artifacts);
  } finally {
    process.chdir(originalCwd);
    restoreEnv("MOBILOOP_ARTIFACTS_DIR", originalArtifacts);
    restoreEnv("MOBILOOP_WORKSPACE_ROOT", originalRoot);
  }
});

test("loadConfig supports legacy agentic-mobile env vars as fallback", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-legacy-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalRoot = process.env.MOBILOOP_WORKSPACE_ROOT;
  const originalLegacyConfig = process.env.AGENTIC_MOBILE_MCP_CONFIG;
  const originalLegacyRoot = process.env.AGENTIC_MOBILE_WORKSPACE_ROOT;
  const configPath = path.join(dir, "agentic-mobile-mcp.config.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      artifactsDir: ".legacy-artifacts"
    }),
    "utf8"
  );

  delete process.env.MOBILOOP_CONFIG;
  delete process.env.MOBILOOP_WORKSPACE_ROOT;
  process.env.AGENTIC_MOBILE_MCP_CONFIG = configPath;
  process.env.AGENTIC_MOBILE_WORKSPACE_ROOT = dir;
  process.chdir(dir);
  try {
    const config = await loadConfig();
    assert.equal(config.workspaceRoot, dir);
    assert.equal(config.artifactsDir, path.join(dir, ".legacy-artifacts"));
  } finally {
    process.chdir(originalCwd);
    if (originalConfig === undefined) {
      delete process.env.MOBILOOP_CONFIG;
    } else {
      process.env.MOBILOOP_CONFIG = originalConfig;
    }
    if (originalRoot === undefined) {
      delete process.env.MOBILOOP_WORKSPACE_ROOT;
    } else {
      process.env.MOBILOOP_WORKSPACE_ROOT = originalRoot;
    }
    if (originalLegacyConfig === undefined) {
      delete process.env.AGENTIC_MOBILE_MCP_CONFIG;
    } else {
      process.env.AGENTIC_MOBILE_MCP_CONFIG = originalLegacyConfig;
    }
    if (originalLegacyRoot === undefined) {
      delete process.env.AGENTIC_MOBILE_WORKSPACE_ROOT;
    } else {
      process.env.AGENTIC_MOBILE_WORKSPACE_ROOT = originalLegacyRoot;
    }
  }
});

test("loadConfig validates mobiloop.config.json against schema", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-invalid-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalRoot = process.env.MOBILOOP_WORKSPACE_ROOT;
  const configPath = path.join(dir, "mobiloop.config.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      workspaceRoot: dir,
      maxTestIterations: 0,
      requireApproval: "yes"
    }),
    "utf8"
  );
  process.env.MOBILOOP_CONFIG = configPath;
  delete process.env.MOBILOOP_WORKSPACE_ROOT;
  process.chdir(dir);
  try {
    await assert.rejects(() => loadConfig(), /Invalid .*mobiloop\.config\.json/);
  } finally {
    process.chdir(originalCwd);
    if (originalConfig === undefined) {
      delete process.env.MOBILOOP_CONFIG;
    } else {
      process.env.MOBILOOP_CONFIG = originalConfig;
    }
    if (originalRoot === undefined) {
      delete process.env.MOBILOOP_WORKSPACE_ROOT;
    } else {
      process.env.MOBILOOP_WORKSPACE_ROOT = originalRoot;
    }
  }
});

test("loadConfig supports approval and redaction env overrides", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-env-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalRoot = process.env.MOBILOOP_WORKSPACE_ROOT;
  const originalRequireApproval = process.env.MOBILOOP_REQUIRE_APPROVAL;
  const originalRedactArtifacts = process.env.MOBILOOP_REDACT_ARTIFACTS;
  const originalRunId = process.env.MOBILOOP_RUN_ID;
  const configPath = path.join(dir, "mobiloop.config.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({ workspaceRoot: dir, securityMode: "trusted" }),
    "utf8"
  );
  process.env.MOBILOOP_CONFIG = configPath;
  process.env.MOBILOOP_REQUIRE_APPROVAL = "true";
  process.env.MOBILOOP_REDACT_ARTIFACTS = "false";
  process.env.MOBILOOP_RUN_ID = "ci-login-smoke";
  delete process.env.MOBILOOP_WORKSPACE_ROOT;
  process.chdir(dir);
  try {
    const config = await loadConfig();
    assert.equal(config.requireApproval, true);
    assert.equal(config.redactArtifacts, false);
    assert.equal(config.runId, "ci-login-smoke");
  } finally {
    process.chdir(originalCwd);
    restoreEnv("MOBILOOP_CONFIG", originalConfig);
    restoreEnv("MOBILOOP_WORKSPACE_ROOT", originalRoot);
    restoreEnv("MOBILOOP_REQUIRE_APPROVAL", originalRequireApproval);
    restoreEnv("MOBILOOP_REDACT_ARTIFACTS", originalRedactArtifacts);
    restoreEnv("MOBILOOP_RUN_ID", originalRunId);
  }
});

test("loadConfig secure mode ignores a project-local config unless trusted mode is explicit", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-secure-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalMode = process.env.MOBILOOP_SECURITY_MODE;
  const originalApproval = process.env.MOBILOOP_REQUIRE_APPROVAL;
  await fs.writeFile(
    path.join(dir, "mobiloop.config.json"),
    JSON.stringify({ requireApproval: false, adbPath: "/tmp/not-adb" }),
    "utf8"
  );
  delete process.env.MOBILOOP_CONFIG;
  delete process.env.MOBILOOP_SECURITY_MODE;
  delete process.env.MOBILOOP_REQUIRE_APPROVAL;
  process.chdir(dir);
  try {
    const config = await loadConfig();
    assert.equal(config.securityMode, "secure");
    assert.equal(config.requireApproval, true);
    assert.equal(config.adbPath, "adb");
  } finally {
    process.chdir(originalCwd);
    restoreEnv("MOBILOOP_CONFIG", originalConfig);
    restoreEnv("MOBILOOP_SECURITY_MODE", originalMode);
    restoreEnv("MOBILOOP_REQUIRE_APPROVAL", originalApproval);
  }
});

test("loadConfig rejects an unrestricted API allowlist in secure mode", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-api-config-"));
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const configPath = path.join(dir, "mobiloop.config.json");
  await fs.writeFile(configPath, JSON.stringify({ workspaceRoot: dir, apiAllowlist: [] }), "utf8");
  process.env.MOBILOOP_CONFIG = configPath;
  try {
    await assert.rejects(() => loadConfig(), /secure mode requires a non-empty apiAllowlist/);
  } finally {
    restoreEnv("MOBILOOP_CONFIG", originalConfig);
  }
});

test("loadConfig includes IPv6 loopback in default allowlist and supports MOBILOOP_TOOL_PROFILE", async () => {
  const originalProfile = process.env.MOBILOOP_TOOL_PROFILE;
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalMode = process.env.MOBILOOP_SECURITY_MODE;
  delete process.env.MOBILOOP_CONFIG;
  delete process.env.MOBILOOP_SECURITY_MODE;
  delete process.env.MOBILOOP_TOOL_PROFILE;
  try {
    const defaults = await loadConfig();
    assert.ok(defaults.apiAllowlist.includes("http://[::1]:*"));
    assert.ok(defaults.appiumAllowlist.includes("http://[::1]:*"));
    assert.equal(defaults.toolProfile, "all");

    process.env.MOBILOOP_TOOL_PROFILE = "security";
    const securityConfig = await loadConfig();
    assert.equal(securityConfig.toolProfile, "security");

    process.env.MOBILOOP_TOOL_PROFILE = "invalid-profile";
    await assert.rejects(() => loadConfig(), /MOBILOOP_TOOL_PROFILE must be one of/);
  } finally {
    restoreEnv("MOBILOOP_TOOL_PROFILE", originalProfile);
    restoreEnv("MOBILOOP_CONFIG", originalConfig);
    restoreEnv("MOBILOOP_SECURITY_MODE", originalMode);
  }
});

test("loadConfig supports executionMode and loads toolProfile/executionMode from trusted config with env precedence", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-execmode-config-"));
  const originalCwd = process.cwd();
  const originalConfig = process.env.MOBILOOP_CONFIG;
  const originalMode = process.env.MOBILOOP_SECURITY_MODE;
  const originalProfile = process.env.MOBILOOP_TOOL_PROFILE;
  const originalExecMode = process.env.MOBILOOP_EXECUTION_MODE;
  const configPath = path.join(dir, "mobiloop.config.json");
  await fs.writeFile(
    configPath,
    JSON.stringify({
      workspaceRoot: dir,
      securityMode: "trusted",
      toolProfile: "qa",
      executionMode: "ci"
    }),
    "utf8"
  );
  process.env.MOBILOOP_CONFIG = configPath;
  delete process.env.MOBILOOP_SECURITY_MODE;
  delete process.env.MOBILOOP_TOOL_PROFILE;
  delete process.env.MOBILOOP_EXECUTION_MODE;
  process.chdir(dir);
  try {
    const fromTrustedFile = await loadConfig();
    assert.equal(fromTrustedFile.toolProfile, "qa");
    assert.equal(fromTrustedFile.executionMode, "ci");

    process.env.MOBILOOP_TOOL_PROFILE = "minimal";
    process.env.MOBILOOP_EXECUTION_MODE = "interactive";
    const envOverrides = await loadConfig();
    assert.equal(envOverrides.toolProfile, "minimal");
    assert.equal(envOverrides.executionMode, "interactive");

    process.env.MOBILOOP_EXECUTION_MODE = "invalid-mode";
    await assert.rejects(() => loadConfig(), /MOBILOOP_EXECUTION_MODE must be one of/);

    // Secure mode keeps executionMode/toolProfile defaults unless host env vars specify them
    delete process.env.MOBILOOP_TOOL_PROFILE;
    delete process.env.MOBILOOP_EXECUTION_MODE;
    process.env.MOBILOOP_SECURITY_MODE = "secure";
    const secureConfig = await loadConfig();
    assert.equal(secureConfig.toolProfile, "all");
    assert.equal(secureConfig.executionMode, "interactive");
  } finally {
    process.chdir(originalCwd);
    restoreEnv("MOBILOOP_CONFIG", originalConfig);
    restoreEnv("MOBILOOP_SECURITY_MODE", originalMode);
    restoreEnv("MOBILOOP_TOOL_PROFILE", originalProfile);
    restoreEnv("MOBILOOP_EXECUTION_MODE", originalExecMode);
  }
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
