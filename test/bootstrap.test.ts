import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { bootstrapTools, managedToolEnvironment } from "../src/bootstrap.js";
import type { BootstrapCommand } from "../src/bootstrap-process.js";

async function fixture(
  t: TestContext,
  settings: {
    sdk?: boolean;
    appium?: boolean;
    fail?: "npm" | "driver" | "sdk" | "download";
    xcode?: boolean;
  } = {}
) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-bootstrap-"));
  const root = await fs.realpath(temporary);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const toolsDir = path.join(root, "private tools");
  const calls: BootstrapCommand[] = [];
  let downloads = 0;
  const runtime = {
    env: {
      PATH: process.env.PATH,
      JAVA_HOME: path.join(root, "jdk"),
      ANDROID_HOME: path.join(root, "existing-sdk"),
      NPM_TOKEN: "must-not-leak",
      npm_config_prefix: "must-not-use",
      APPIUM_HOME: path.join(root, "existing-drivers")
    },
    platform: "darwin" as const,
    arch: "arm64",
    nodeVersion: "22.12.0",
    home: root,
    async run(command: BootstrapCommand) {
      calls.push(command);
      const { args, cwd } = command;
      const name = path.basename(command.command).replace(/\.(exe|bat|cmd)$/, "");
      const fresh = cwd.startsWith(path.join(toolsDir, "installs"));
      if (name === "java") return { code: 0, output: 'openjdk version "21.0.3"' };
      if (name === "xcodebuild" || name === "xcrun")
        return { code: settings.xcode === false ? 1 : 0, output: "Xcode 26.2" };
      if (name === "adb" || name === "emulator")
        return { code: fresh || settings.sdk ? 0 : 1, output: "tool version" };
      if (name === "sdkmanager") {
        if (args.includes("--licenses")) {
          assert.equal(command.input, "y\n".repeat(100));
          return { code: 0, output: "accepted" };
        }
        if (settings.fail === "sdk") return { code: 1, output: "injected sdk failure" };
        const sdk = command.env.ANDROID_HOME!;
        for (const file of [
          "platforms/android-35/android.jar",
          `build-tools/35.0.0/aapt2${command.command.endsWith(".bat") ? ".exe" : ""}`
        ]) {
          await fs.mkdir(path.dirname(path.join(sdk, file)), { recursive: true });
          await fs.writeFile(path.join(sdk, file), "verified fixture");
        }
        return { code: 0, output: "installed" };
      }
      if (name === "npm") return { code: settings.fail === "npm" ? 1 : 0, output: "npm" };
      if (args.includes("driver") && args.includes("install"))
        return { code: settings.fail === "driver" ? 1 : 0, output: "installed" };
      if (!fresh && !settings.appium && !command.args[0]?.startsWith(toolsDir))
        return { code: 1, output: "missing" };
      if (args.includes("--version")) return { code: 0, output: "3.6.0" };
      if (args.includes("--json"))
        return {
          code: 0,
          output: JSON.stringify({
            uiautomator2: { version: "7.2.2" },
            xcuitest: { version: "11.4.0" }
          })
        };
      return { code: 1, output: "unexpected command" };
    },
    async download(_url: string, file: string) {
      downloads++;
      if (settings.fail === "download") {
        await fs.writeFile(file, "partial");
        throw new Error("injected interrupted download");
      }
      await fs.writeFile(file, "fixture zip");
    },
    async extract(_zip: string, directory: string, sha: string) {
      assert.match(sha, /^[a-f0-9]{64}$/);
      await fs.mkdir(path.join(directory, "cmdline-tools", "bin"), { recursive: true });
    }
  };
  return { root, toolsDir, calls, runtime, downloads: () => downloads };
}

test("bootstrap is opt-in and dry-run does not create a cache or invoke installers", async (t) => {
  const f = await fixture(t);
  const result = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, dryRun: true, acceptAndroidLicenses: true },
    f.runtime
  );
  assert.equal(result.dryRun, true);
  assert.ok(result.checks.some((check) => check.status === "planned"));
  assert.equal(f.downloads(), 0);
  assert.equal(
    f.calls.some((call) => call.args.includes("install")),
    false
  );
  assert.deepEqual(await fs.readdir(f.root), []);
});

test("bootstrap reuses working host tools without changing SDKs, drivers or npm settings", async (t) => {
  const f = await fixture(t, { sdk: true, appium: true });
  const result = await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(result.ready, true);
  assert.equal(result.deviceReadinessChecked, false);
  assert.equal(
    f.calls.some((call) => call.args.includes("install")),
    false
  );
  assert.equal(f.downloads(), 0);
  const env = await managedToolEnvironment("android", f.toolsDir);
  assert.equal(env.JAVA_HOME, f.runtime.env.JAVA_HOME);
  assert.equal(env.ANDROID_HOME, f.runtime.env.ANDROID_HOME);
  assert.equal("APPIUM_HOME" in env, false);
  const profile = await fs.readFile(path.join(f.toolsDir, "android.json"), "utf8");
  await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(await fs.readFile(path.join(f.toolsDir, "android.json"), "utf8"), profile);
});

test("private Appium install isolates home, npm configuration, credentials and extension storage", async (t) => {
  const f = await fixture(t, { sdk: true });
  const result = await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(result.ready, true);
  assert.ok(result.env.APPIUM_HOME.startsWith(path.join(f.toolsDir, "installs")));
  const npm = f.calls.find((call) => call.args[0] === "install")!;
  assert.ok(npm.args.includes("appium@3.6.0"));
  assert.ok(npm.args.includes("--ignore-scripts"));
  assert.equal(npm.env.NPM_TOKEN, undefined);
  assert.equal(npm.env.npm_config_prefix, undefined);
  assert.equal(npm.env.npm_config_registry, "https://registry.npmjs.org/");
  assert.notEqual(npm.env.npm_config_userconfig, npm.env.npm_config_globalconfig);
  assert.equal(await fs.readFile(npm.env.npm_config_userconfig!, "utf8"), "");
  assert.equal(await fs.readFile(npm.env.npm_config_globalconfig!, "utf8"), "");
  assert.equal(npm.env.APPIUM_HOME, result.env.APPIUM_HOME);
  assert.ok(npm.env.HOME!.startsWith(npm.cwd));
  const installCount = f.calls.filter((call) => call.args.includes("install")).length;
  const second = await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(second.ready, true);
  assert.equal(f.calls.filter((call) => call.args.includes("install")).length, installCount);
  assert.equal(second.env.APPIUM_HOME, result.env.APPIUM_HOME);
  const preview = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, dryRun: true },
    f.runtime
  );
  assert.equal(preview.ready, true);
  assert.deepEqual(preview.env, second.env);
});

test("Android license consent is separate, and unsupported tools are never silently installed", async (t) => {
  const f = await fixture(t);
  const result = await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(result.ready, false);
  assert.match(
    result.checks.find((check) => check.component === "android")!.detail,
    /--accept-android-licenses/
  );
  assert.equal(f.downloads(), 0);
  assert.equal(
    f.calls.some((call) => call.args.includes("install")),
    false
  );
  const unsupported = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
    { ...f.runtime, platform: "linux", arch: "arm64" }
  );
  assert.equal(unsupported.ready, false);
  assert.equal(f.downloads(), 0);
});

test("Android private SDK has explicit sdk_root and is activated only after executable/package verification", async (t) => {
  const f = await fixture(t);
  const result = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
    f.runtime
  );
  assert.equal(result.ready, true);
  assert.ok(result.env.ANDROID_HOME.startsWith(path.join(f.toolsDir, "installs")));
  assert.equal(f.downloads(), 1);
  for (const call of f.calls.filter((call) => path.basename(call.command) === "sdkmanager")) {
    assert.ok(call.args.includes(`--sdk_root=${result.env.ANDROID_HOME}`));
    assert.equal(call.env.ANDROID_HOME, result.env.ANDROID_HOME);
    assert.ok(call.env.ANDROID_USER_HOME!.startsWith(path.join(f.toolsDir, "installs")));
  }
  assert.equal(
    f.calls.some((call) =>
      call.args.some((arg) => /system-images|avdmanager|--wipe-data/.test(arg))
    ),
    false
  );
});

for (const fail of ["npm", "driver", "sdk", "download"] as const) {
  test(`bootstrap ${fail} failure cleans only new files and does not activate partial tools`, async (t) => {
    const f = await fixture(t, { fail });
    const result = await bootstrapTools(
      { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
      f.runtime
    );
    assert.equal(result.ready, false);
    assert.ok(result.checks.some((check) => check.status === "failed"));
    assert.equal(
      result.checks.some((check) => check.status === "installed"),
      false
    );
    assert.deepEqual(result.env, {});
    assert.deepEqual(await fs.readdir(path.join(f.toolsDir, "installs")), []);
    await assert.rejects(fs.access(path.join(f.toolsDir, "android.json")));
    await assert.rejects(fs.access(path.join(f.toolsDir, ".install-lock")));
    // Independent SDK preparation still runs after npm/driver failure, then rolls back.
    assert.equal(f.downloads(), 1);
  });
}

test("failed repair retains the last active profile and previous install byte-for-byte", async (t) => {
  const f = await fixture(t, { sdk: true });
  const first = await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  const profilePath = path.join(f.toolsDir, "android.json");
  const profile = await fs.readFile(profilePath, "utf8");
  await fs.writeFile(path.join(first.env.APPIUM_HOME, "keep.txt"), "existing data");
  const failed = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir },
    {
      ...f.runtime,
      run: async (command) =>
        command.args.includes("driver") ||
        command.args.includes("--version") ||
        command.args[0] === "install"
          ? { code: 1, output: "injected repair failure" }
          : f.runtime.run(command)
    }
  );
  assert.equal(failed.ready, false);
  assert.equal(await fs.readFile(profilePath, "utf8"), profile);
  assert.equal(
    await fs.readFile(path.join(first.env.APPIUM_HOME, "keep.txt"), "utf8"),
    "existing data"
  );
  assert.equal((await fs.readdir(path.join(f.toolsDir, "installs"))).length, 1);
});

test("cache rejects foreign directories, locks, symlinks and malformed profiles", async (t) => {
  const f = await fixture(t, { sdk: true, appium: true });
  await fs.mkdir(f.toolsDir, { mode: 0o700 });
  await fs.writeFile(path.join(f.toolsDir, "unrelated"), "keep");
  await assert.rejects(
    bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime),
    /unowned/
  );
  await fs.rm(path.join(f.toolsDir, "unrelated"));
  await bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime);
  const lockDir = path.join(f.toolsDir, ".install-lock");
  await fs.mkdir(lockDir);
  await assert.rejects(
    bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /locked/);
      assert.ok(error.message.includes(lockDir));
      assert.match(error.message, /remove the stale lock directory/);
      return true;
    }
  );
  assert.equal((await fs.stat(lockDir)).isDirectory(), true);
  await fs.rmdir(lockDir);
  await fs.writeFile(path.join(f.toolsDir, "android.json"), '{"schema":1,"appium":"../../escape"}');
  await assert.rejects(
    bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime),
    /Invalid toolchain profile/
  );
  await fs.rm(path.join(f.toolsDir, "android.json"));
  await fs.symlink(
    f.root,
    path.join(f.toolsDir, "installs"),
    process.platform === "win32" ? "junction" : "dir"
  );
  await assert.rejects(
    bootstrapTools({ target: "android", toolsDir: f.toolsDir }, f.runtime),
    /symbolic links/
  );
});

test("iOS never installs Xcode, changes xcode-select, or pretends non-macOS is ready", async (t) => {
  const f = await fixture(t, { appium: true });
  const result = await bootstrapTools({ target: "ios", toolsDir: f.toolsDir }, f.runtime);
  assert.equal(result.ready, true);
  const missing = await bootstrapTools(
    { target: "ios", toolsDir: f.toolsDir },
    { ...f.runtime, platform: "linux" }
  );
  assert.equal(missing.ready, false);
  assert.equal(
    f.calls.some(
      (call) => call.command.includes("xcode-select") || call.args.includes("-runFirstLaunch")
    ),
    false
  );
  const unsupportedNode = await bootstrapTools(
    { target: "ios", toolsDir: f.toolsDir },
    { ...f.runtime, nodeVersion: "20.18.0" }
  );
  assert.equal(unsupportedNode.ready, false);
});

test("Windows private install uses npm.cmd, sdkmanager.bat and normalizes Path casing", async (t) => {
  const f = await fixture(t);
  const result = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
    {
      ...f.runtime,
      platform: "win32",
      arch: "x64",
      env: { ...f.runtime.env, PATH: undefined, Path: "C:\\Node;C:\\Windows" }
    }
  );
  assert.equal(result.ready, true);
  assert.ok(f.calls.some((call) => call.command === "npm.cmd"));
  assert.ok(f.calls.some((call) => call.command.endsWith("sdkmanager.bat")));
  const npm = f.calls.find((call) => call.command === "npm.cmd")!;
  assert.equal(npm.env.PATH, "C:\\Node;C:\\Windows");
  assert.equal(npm.env.Path, undefined);
  assert.ok(result.env.PATH.includes(";"));
});
test("managed doctor environment requires an activated profile rather than silently using host tools", async (t) => {
  const f = await fixture(t);
  await assert.rejects(managedToolEnvironment("android", f.toolsDir), /No active managed profile/);
  assert.deepEqual(await fs.readdir(f.root), []);
});
test("installer cancellation rolls back and never proceeds to the independent SDK download", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    bootstrapTools(
      { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
      {
        ...f.runtime,
        run: async (command) =>
          command.args[0] === "install"
            ? { code: 124, output: "cancelled", cancelled: true }
            : f.runtime.run(command)
      }
    ),
    /Bootstrap cancelled/
  );
  assert.equal(f.downloads(), 0);
  assert.deepEqual(await fs.readdir(path.join(f.toolsDir, "installs")), []);
  await assert.rejects(fs.access(path.join(f.toolsDir, ".install-lock")));
});
test("relative host toolchain paths are rejected before writing or installing", async (t) => {
  const f = await fixture(t, { sdk: true, appium: true });
  const result = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir },
    { ...f.runtime, env: { ...f.runtime.env, ANDROID_HOME: "relative-sdk" } }
  );
  assert.equal(result.ready, false);
  assert.match(result.checks[0].detail, /absolute path/);
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.deepEqual(f.calls, []);
});

test("isolated installer preserves corporate proxy and CA environment variables while blocking secrets", async (t) => {
  const f = await fixture(t);
  const proxyEnv = {
    HTTP_PROXY: "http://proxy.corp.local:8080",
    HTTPS_PROXY: "http://proxy.corp.local:8443",
    NO_PROXY: "localhost,127.0.0.1,.corp.local",
    http_proxy: "http://proxy.corp.local:8080",
    https_proxy: "http://proxy.corp.local:8443",
    no_proxy: "localhost,127.0.0.1",
    NODE_EXTRA_CA_CERTS: path.join(f.root, "corp-ca.pem"),
    SSL_CERT_FILE: path.join(f.root, "ssl-bundle.pem")
  };
  const result = await bootstrapTools(
    { target: "android", toolsDir: f.toolsDir, acceptAndroidLicenses: true },
    { ...f.runtime, env: { ...f.runtime.env, ...proxyEnv } }
  );
  assert.equal(result.ready, true);
  const npm = f.calls.find((call) => call.args[0] === "install")!;
  const sdk = f.calls.find((call) => path.basename(call.command) === "sdkmanager")!;
  for (const call of [npm, sdk]) {
    for (const [key, value] of Object.entries(proxyEnv)) {
      assert.equal(call.env[key], value);
    }
    assert.equal(call.env.NPM_TOKEN, undefined);
    assert.equal(call.env.npm_config_prefix, undefined);
  }
});
