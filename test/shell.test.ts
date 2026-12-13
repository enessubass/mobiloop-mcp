import assert from "node:assert/strict";
import test from "node:test";
import { runCommand } from "../src/utils/shell.js";
import { createTestConfig } from "./helpers.js";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

test("runCommand keeps the tail of long command output", async () => {
  const config = await createTestConfig({ maxOutputBytes: 8 });
  const result = await runCommand(
    process.execPath,
    ["-e", "process.stdout.write('prefix-' + 'x'.repeat(64) + '-tail')"],
    {
      cwd: config.workspaceRoot,
      config
    }
  );

  assert.equal(result.stdout, "xxx-tail");
  assert.equal(result.stdoutTruncated, true);
  assert.equal(result.stderrTruncated, false);
});

test("runCommand reports truncation flags accurately when within limits or stderr overflows", async () => {
  const config = await createTestConfig({ maxOutputBytes: 12 });
  const within = await runCommand(process.execPath, ["-e", "process.stdout.write('ok')"], {
    cwd: config.workspaceRoot,
    config
  });
  assert.equal(within.stdoutTruncated, false);
  assert.equal(within.stderrTruncated, false);

  const stderrOverflow = await runCommand(
    process.execPath,
    ["-e", "process.stderr.write('a'.repeat(40))"],
    {
      cwd: config.workspaceRoot,
      config
    }
  );
  assert.equal(stderrOverflow.stdoutTruncated, false);
  assert.equal(stderrOverflow.stderrTruncated, true);
});

test(
  "runCommand timeout terminates the entire POSIX process group including child processes",
  { skip: process.platform === "win32" },
  async () => {
    const config = await createTestConfig({ maxCommandMs: 400 });
    const started = Date.now();
    const result = await runCommand(
      process.execPath,
      [
        "-e",
        `const { spawn } = require("node:child_process");
         spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "inherit" });
         setInterval(() => {}, 1000);`
      ],
      {
        cwd: config.workspaceRoot,
        config,
        timeoutMs: 300,
        allowFailure: true
      }
    );
    const elapsedMs = Date.now() - started;
    assert.ok(elapsedMs < 5_000, `Expected process group cleanup promptly, took ${elapsedMs}ms`);
    assert.ok(result.signal === "SIGTERM" || result.signal === "SIGKILL" || result.exitCode !== 0);
  }
);

test("runCommand invokes npm without a shell on the current host", async () => {
  const config = await createTestConfig();
  const result = await runCommand("npm", ["--version"], { config, cwd: config.workspaceRoot });
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("a missing executable does not retain the command timeout and keep the CLI alive", async () => {
  const source = `import { runCommand } from ${JSON.stringify(new URL("../src/utils/shell.js", import.meta.url).href)};
    try { await runCommand("mobiloop-intentionally-missing-executable", [], { cwd: process.cwd(), config: { maxCommandMs: 60000, maxOutputBytes: 1024, redactArtifacts: false } }); process.exitCode = 2; }
    catch {}`;
  await promisify(execFile)(process.execPath, ["--input-type=module", "-e", source], {
    timeout: 10_000
  });
});

test(
  "Windows batch commands preserve spaces and literal shell metacharacters",
  { skip: process.platform !== "win32" },
  async () => {
    const config = await createTestConfig();
    const script = path.join(config.workspaceRoot, "check args.cmd");
    const helper = path.join(config.workspaceRoot, "args.js");
    await fs.writeFile(helper, "console.log(JSON.stringify(process.argv.slice(2)))");
    await fs.writeFile(script, `@echo off\r\n"${process.execPath}" "${helper}" %*\r\n`);
    const args = ["two words", "literal&not-a-command", "literal|not-a-command"];
    const result = await runCommand(script, args, { config, cwd: config.workspaceRoot });
    assert.deepEqual(JSON.parse(result.stdout.trim()), args);
  }
);
