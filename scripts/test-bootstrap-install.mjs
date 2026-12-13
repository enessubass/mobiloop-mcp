import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { parseArgs } from "node:util";
import { bootstrapTools } from "../dist/src/bootstrap.js";
import { runBootstrapCommand } from "../dist/src/bootstrap-process.js";
import { setupProject } from "../dist/src/setup.js";

const { values } = parseArgs({
  options: { target: { type: "string", default: "android" }, yes: { type: "boolean" } }
});
const target = values.target;
if (!["android", "ios"].includes(target)) throw new Error("Choose --target android|ios");
const driver = target === "android" ? "uiautomator2" : "xcuitest";
// Explicit network smoke test, excluded from npm test. Never accepts SDK licenses.
if (!values.yes)
  throw new Error(
    "Pass --yes to download private Appium/driver packages. Existing Android SDK/JDK or full Xcode is required."
  );
const root = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-private-install-"))
);
const toolsDir = path.join(root, "tools with spaces");
const fingerprints = [
  path.join(os.homedir(), ".appium", "node_modules", ".cache", "appium", "extensions.yaml"),
  path.join(
    process.env.ANDROID_HOME ?? path.join(os.homedir(), "Library", "Android", "sdk"),
    "packages.xml"
  )
];
async function snapshot() {
  const results = {};
  for (const file of fingerprints)
    results[file] = await fs.readFile(file).then(
      (data) => createHash("sha256").update(data).digest("hex"),
      (error) => (error.code === "ENOENT" ? "absent" : Promise.reject(error))
    );
  return results;
}
const before = await snapshot();
let child;
let closed;
let report;
try {
  const result = await bootstrapTools(
    { target, toolsDir },
    {
      run: async (options) => {
        if (options.command === "appium")
          return { code: 1, output: "Force fresh private Appium in smoke test" };
        const result = await runBootstrapCommand(options);
        if (result.code && options.cwd.startsWith(toolsDir)) console.error(result.output);
        return result;
      }
    }
  );
  assert.equal(result.ready, true, JSON.stringify(result));
  const profile = JSON.parse(await fs.readFile(path.join(toolsDir, `${target}.json`), "utf8"));
  const entry = path.join(
    toolsDir,
    "installs",
    profile.appium,
    "appium",
    "node_modules",
    "appium",
    "index.js"
  );
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = probe.address().port;
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve()))
  );
  child = spawn(
    process.execPath,
    [entry, "--address", "127.0.0.1", "--port", String(port), "--log-no-colors"],
    {
      env: { ...process.env, ...result.env },
      cwd: root,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"]
    }
  );
  closed = once(child, "close");
  let log = "";
  child.stdout.on("data", (data) => {
    log = (log + data.toString()).slice(-8000);
  });
  child.stderr.on("data", (data) => {
    log = (log + data.toString()).slice(-8000);
  });
  let status;
  for (let attempt = 0; attempt < 120; attempt++) {
    if (child.exitCode !== null) throw new Error(`Private Appium exited: ${log}`);
    try {
      status = await fetch(`http://127.0.0.1:${port}/status`, {
        signal: AbortSignal.timeout(1000)
      }).then((response) => response.json());
      if (status.value?.ready) break;
    } catch {
      /* Bounded startup poll. */
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.equal(status?.value?.ready, true, log);
  assert.ok(log.includes(driver), log);
  const workspace = path.join(root, "mobile project");
  await fs.mkdir(workspace);
  const configured = await setupProject({
    workspace,
    client: "generic",
    installMissing: { target, toolsDir }
  });
  assert.equal(configured.configured, true);
  const config = JSON.parse(await fs.readFile(configured.configPath, "utf8"));
  assert.equal(config.mcpServers.mobiloop.env.APPIUM_HOME, result.env.APPIUM_HOME);
  const second = await setupProject({
    workspace,
    client: "generic",
    installMissing: { target, toolsDir }
  });
  assert.deepEqual(second.changedFiles, []);
  assert.deepEqual(await snapshot(), before, "Existing SDK/Appium metadata changed");
  report = {
    passed: true,
    privateAppium: "3.6.0",
    target,
    driver: target === "android" ? "uiautomator2@7.2.2" : "xcuitest@11.4.0",
    serverReady: true,
    setupIdempotent: true,
    existingToolchainFingerprintsUnchanged: true,
    androidLicensesAccepted: false,
    deviceReadinessChecked: false
  };
} finally {
  if (child && child.exitCode === null) {
    if (process.platform === "win32") child.kill();
    else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    const timeout = setTimeout(() => {
      if (child.exitCode === null) child.kill("SIGKILL");
    }, 3000);
    await closed;
    clearTimeout(timeout);
  }
  assert.deepEqual(
    await snapshot(),
    before,
    "Existing toolchains must remain unchanged even on failure"
  );
  await fs.rm(root, { recursive: true, force: true });
}
console.log(JSON.stringify(report, null, 2));
