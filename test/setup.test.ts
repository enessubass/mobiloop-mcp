import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { suggestedFix } from "../src/doctor.js";
import { setupProject } from "../src/setup.js";
import { PACKAGE_VERSION } from "../src/version.js";
import type { BootstrapResult } from "../src/bootstrap.js";

async function workspace(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-setup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return await fs.realpath(root);
}
const EXPECTED_CLIENT_TARGETS = {
  codex: { relative: ".codex/config.toml", key: "mcp_servers", skillBase: ".agents/skills" },
  claude: { relative: ".mcp.json", key: "mcpServers", skillBase: ".claude/skills" },
  cursor: { relative: ".cursor/mcp.json", key: "mcpServers", skillBase: ".agents/skills" },
  vscode: { relative: ".vscode/mcp.json", key: "servers", skillBase: ".agents/skills" },
  windsurf: { relative: ".windsurf/mcp.json", key: "mcpServers", skillBase: ".agents/skills" },
  antigravity: {
    relative: ".antigravity/mcp.json",
    key: "mcpServers",
    skillBase: ".agents/skills"
  },
  generic: { relative: ".mobiloop/mcp.json", key: "mcpServers", skillBase: ".agents/skills" }
} as const;

for (const client of [
  "codex",
  "claude",
  "cursor",
  "vscode",
  "windsurf",
  "antigravity",
  "generic"
] as const) {
  test(`setup installs ${client} project configuration and skill idempotently`, async (t) => {
    const root = await workspace(t);
    const expected = EXPECTED_CLIENT_TARGETS[client];
    const first = await setupProject({ workspace: root, client });
    assert.equal(first.configured, true);
    assert.equal(first.configPath, path.join(root, expected.relative));
    assert.equal(first.skillDir, path.join(root, expected.skillBase, "mobiloop-mobile-qa"));
    const source = await fs.readFile(first.configPath, "utf8");
    const config = client === "codex" ? parse(source) : JSON.parse(source);
    const server = config[expected.key].mobiloop;
    assert.equal(server.command, process.execPath);
    assert.equal(server.env.MOBILOOP_WORKSPACE_ROOT, root);
    assert.equal(server.env.MOBILOOP_SECURITY_MODE, "secure");
    if (client === "codex") assert.equal(server.tool_timeout_sec, 1800);
    else assert.equal("tool_timeout_sec" in server, false);
    assert.ok(path.isAbsolute(server.args[0]));
    assert.match(
      await fs.readFile(path.join(first.skillDir, "SKILL.md"), "utf8"),
      /name: mobiloop-mobile-qa/
    );
    assert.match(await fs.readFile(path.join(root, ".gitignore"), "utf8"), /^\.mobiloop\/$/m);
    const second = await setupProject({ workspace: root, client });
    assert.deepEqual(second.changedFiles, []);
    assert.deepEqual(second.backups, []);
    assert.equal(await fs.readFile(first.configPath, "utf8"), source);
  });
}

test("setup preserves other JSON servers and backs up exact original bytes", async (t) => {
  const root = await workspace(t);
  const original = '{"mcpServers":{"other":{"command":"existing"}},"inputs":[{"id":"keep"}]}\n';
  await fs.writeFile(path.join(root, ".mcp.json"), original);
  const result = await setupProject({ workspace: root, client: "claude" });
  const config = JSON.parse(await fs.readFile(result.configPath, "utf8"));
  assert.deepEqual(config.mcpServers.other, { command: "existing" });
  assert.deepEqual(config.inputs, [{ id: "keep" }]);
  assert.equal(await fs.readFile(result.backups[0], "utf8"), original);
  assert.ok(result.backups[0].startsWith(path.join(root, ".mobiloop", "setup-backups")));
});

test("setup appends parsed TOML without removing comments or unrelated tables", async (t) => {
  const root = await workspace(t);
  await fs.mkdir(path.join(root, ".codex"));
  const original =
    '# keep this comment\nmodel = "existing-model"\n[mcp_servers.other]\ncommand = "existing"\n';
  await fs.writeFile(path.join(root, ".codex", "config.toml"), original);
  const result = await setupProject({ workspace: root, client: "codex" });
  const content = await fs.readFile(result.configPath, "utf8");
  assert.ok(content.startsWith(original));
  const config = parse(content);
  assert.equal(config.model, "existing-model");
  assert.deepEqual(structuredClone((config.mcp_servers as Record<string, unknown>).other), {
    command: "existing"
  });
});

test("setup dry run creates no configuration, skill, backup, or ignore file", async (t) => {
  const root = await workspace(t);
  const result = await setupProject({ workspace: root, client: "codex", dryRun: true });
  assert.equal(result.configured, false);
  assert.equal(result.changedFiles.length, 5);
  assert.deepEqual(await fs.readdir(root), []);
});

test("setup rejects conflicting config or customized skill before writing anything", async (t) => {
  const root = await workspace(t);
  const original = '{"mcpServers":{"mobiloop":{"command":"do-not-replace"}}}';
  await fs.writeFile(path.join(root, ".mcp.json"), original);
  await assert.rejects(setupProject({ workspace: root, client: "claude" }), /already differs/);
  assert.equal(await fs.readFile(path.join(root, ".mcp.json"), "utf8"), original);
  assert.deepEqual(await fs.readdir(root), [".mcp.json"]);
  await fs.rm(path.join(root, ".mcp.json"));
  const skill = path.join(root, ".agents", "skills", "mobiloop-mobile-qa");
  await fs.mkdir(skill, { recursive: true });
  await fs.writeFile(path.join(skill, "SKILL.md"), "custom skill");
  await assert.rejects(
    setupProject({ workspace: root, client: "cursor" }),
    /Existing skill differs/
  );
  await assert.rejects(fs.access(path.join(root, ".cursor")));
});

test("setup explicit replacement retains other servers and private backups", async (t) => {
  const root = await workspace(t);
  const original = '{"servers":{"mobiloop":{"command":"old"},"other":{"command":"keep"}}}';
  await fs.mkdir(path.join(root, ".vscode"), { recursive: true });
  await fs.writeFile(path.join(root, ".vscode", "mcp.json"), original);
  const result = await setupProject({ workspace: root, client: "vscode", replace: true });
  assert.equal(result.configPath, path.join(root, ".vscode", "mcp.json"));
  assert.equal(
    JSON.parse(await fs.readFile(result.configPath, "utf8")).servers.other.command,
    "keep"
  );
  assert.ok(
    (await Promise.all(result.backups.map((file) => fs.readFile(file, "utf8")))).includes(original)
  );
});

test("setup refuses malformed configuration and unsafe Appium endpoints without writes", async (t) => {
  const root = await workspace(t);
  for (const appiumUrl of [
    "https://127.0.0.1:4723",
    "http://remote.example:4723",
    "http://user:password@localhost:4723"
  ]) {
    await assert.rejects(
      setupProject({ workspace: root, client: "cursor", appiumUrl }),
      /loopback/
    );
  }
  assert.deepEqual(await fs.readdir(root), []);
  await fs.writeFile(path.join(root, ".mcp.json"), "{broken");
  await assert.rejects(setupProject({ workspace: root, client: "claude" }));
  assert.deepEqual(await fs.readdir(root), [".mcp.json"]);
});

test("setup refuses redirected client and backup directories", async (t) => {
  const root = await workspace(t);
  const outside = await workspace(t);
  await fs.symlink(
    outside,
    path.join(root, ".cursor"),
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(setupProject({ workspace: root, client: "cursor" }), /symbolic-link/);
  assert.deepEqual(await fs.readdir(outside), []);
});

function prepared(root: string, ready: boolean): BootstrapResult {
  return {
    ready,
    dryRun: false,
    target: "android",
    toolsDir: root,
    checks: [],
    env: ready
      ? {
          APPIUM_HOME: path.join(root, "private-drivers"),
          JAVA_HOME: path.join(root, "jdk"),
          PATH: path.join(root, "private-bin")
        }
      : {},
    existingInstallationsChanged: false,
    deviceReadinessChecked: false
  };
}
test("optional preparation failure leaves existing configuration, skill and ignore bytes intact", async (t) => {
  const root = await workspace(t);
  const initial = await setupProject({ workspace: root, client: "claude" });
  const before = await fs.readFile(initial.configPath, "utf8");
  const ignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
  const skill = await fs.readFile(path.join(initial.skillDir, "SKILL.md"), "utf8");
  const result = await setupProject(
    { workspace: root, client: "claude", replace: true, installMissing: { target: "android" } },
    async () => prepared(root, false)
  );
  assert.equal(result.configured, false);
  assert.deepEqual(result.changedFiles, []);
  assert.deepEqual(result.backups, []);
  assert.equal(await fs.readFile(initial.configPath, "utf8"), before);
  assert.equal(await fs.readFile(path.join(root, ".gitignore"), "utf8"), ignore);
  assert.equal(await fs.readFile(path.join(initial.skillDir, "SKILL.md"), "utf8"), skill);
});
test("optional preparation environment is applied only after success, with replacement consent and backups", async (t) => {
  const root = await workspace(t);
  const initial = await setupProject({ workspace: root, client: "claude" });
  const before = await fs.readFile(initial.configPath, "utf8");
  const prepare = async () => prepared(root, true);
  await assert.rejects(
    setupProject(
      { workspace: root, client: "claude", installMissing: { target: "android" } },
      prepare
    ),
    /--replace/
  );
  assert.equal(await fs.readFile(initial.configPath, "utf8"), before);
  const result = await setupProject(
    { workspace: root, client: "claude", replace: true, installMissing: { target: "android" } },
    prepare
  );
  const config = JSON.parse(await fs.readFile(result.configPath, "utf8"));
  assert.equal(config.mcpServers.mobiloop.env.APPIUM_HOME, prepared(root, true).env.APPIUM_HOME);
  assert.equal(await fs.readFile(result.backups[0], "utf8"), before);
  const second = await setupProject(
    { workspace: root, client: "claude", installMissing: { target: "android" } },
    prepare
  );
  assert.deepEqual(second.changedFiles, []);
  const preview = await setupProject(
    { workspace: root, client: "claude", dryRun: true, installMissing: { target: "android" } },
    async () => ({ ...prepared(root, true), dryRun: true })
  );
  assert.deepEqual(preview.changedFiles, []);
});
test("invalid client settings and preview never invoke an authorized installer", async (t) => {
  const root = await workspace(t);
  await fs.writeFile(path.join(root, ".mcp.json"), "{malformed");
  let called = false;
  const prepare = async () => {
    called = true;
    return prepared(root, true);
  };
  await assert.rejects(
    setupProject(
      { workspace: root, client: "claude", installMissing: { target: "android" } },
      prepare
    )
  );
  assert.equal(called, false);
  await fs.rm(path.join(root, ".mcp.json"));
  const result = await setupProject(
    { workspace: root, client: "claude", dryRun: true, installMissing: { target: "android" } },
    async (options) => {
      assert.equal(options.dryRun, true);
      return { ...prepared(root, false), dryRun: true };
    }
  );
  assert.equal(result.configured, false);
  assert.deepEqual(await fs.readdir(root), []);
  const initial = await setupProject({ workspace: root, client: "claude" });
  const before = await fs.readFile(initial.configPath, "utf8");
  const pending = await setupProject(
    { workspace: root, client: "claude", dryRun: true, installMissing: { target: "android" } },
    async () => ({ ...prepared(root, false), dryRun: true })
  );
  assert.equal(pending.configured, false);
  assert.ok(pending.changedFiles.includes(initial.configPath));
  assert.equal(await fs.readFile(initial.configPath, "utf8"), before);
});

test("setup --install-missing fails fast before bootstrap when existing config already conflicts", async (t) => {
  const root = await workspace(t);
  const original = '{"mcpServers":{"mobiloop":{"command":"do-not-replace"}}}';
  await fs.writeFile(path.join(root, ".mcp.json"), original);
  let called = false;
  await assert.rejects(
    setupProject(
      { workspace: root, client: "claude", installMissing: { target: "android" } },
      async () => {
        called = true;
        return prepared(root, true);
      }
    ),
    /already differs/
  );
  assert.equal(called, false);
  assert.equal(await fs.readFile(path.join(root, ".mcp.json"), "utf8"), original);
});

test("doctor suggestedFix distinguishes git_repository from missing git binary", () => {
  const repoFix = suggestedFix("git_repository");
  assert.match(repoFix, /git init/);
  assert.doesNotMatch(repoFix, /Install Git/);
  assert.match(suggestedFix("command:git"), /Install Git/);
});

test("cli supports --version/-v and redacts secrets in uncaught errors", async () => {
  const jsEntry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const tsEntry = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const hasJs = await fs.access(jsEntry).then(
    () => true,
    () => false
  );
  const runCli = (args: string[]) =>
    execFileSync(
      process.execPath,
      hasJs ? [jsEntry, ...args] : ["--import", "tsx", tsEntry, ...args],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"]
      }
    );

  assert.equal(runCli(["--version"]).trim(), PACKAGE_VERSION);
  assert.equal(runCli(["-v"]).trim(), PACKAGE_VERSION);
  assert.throws(
    () => runCli(["unknown-ghp_1234567890123456789012345"]),
    (error: unknown) => {
      const stderr = (error as { stderr?: string }).stderr ?? "";
      assert.match(stderr, /\[REDACTED_GITHUB_TOKEN\]/);
      assert.doesNotMatch(stderr, /ghp_1234567890123456789012345/);
      return true;
    }
  );
});
