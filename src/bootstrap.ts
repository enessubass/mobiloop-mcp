import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { redactText } from "./utils/redaction.js";
import { downloadAndroidTools, extractAndroidTools } from "./bootstrap-archive.js";
import {
  runBootstrapCommand,
  type BootstrapCommand,
  type BootstrapCommandResult
} from "./bootstrap-process.js";

export type BootstrapTarget = "android" | "ios";
export interface BootstrapOptions {
  target: BootstrapTarget;
  toolsDir?: string;
  dryRun?: boolean;
  acceptAndroidLicenses?: boolean;
}
interface Check {
  component: string;
  status: "existing" | "installed" | "planned" | "needs-user-action" | "failed" | "rolled-back";
  detail: string;
}
interface Profile {
  schema: 1;
  appium?: string;
  android?: string;
  javaHome?: string;
  developerDir?: string;
  sdkHome?: string;
}
export interface BootstrapResult {
  ready: boolean;
  dryRun: boolean;
  target: BootstrapTarget;
  toolsDir: string;
  checks: Check[];
  env: Record<string, string>;
  existingInstallationsChanged: false;
  deviceReadinessChecked: false;
}
interface Runtime {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  home: string;
  run: (command: BootstrapCommand) => Promise<BootstrapCommandResult>;
  download: typeof downloadAndroidTools;
  extract: typeof extractAndroidTools;
}
const MARKER = "MobiLoop private toolchains v1\n";
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const APPIUM = "3.6.0";
class BootstrapCancelled extends Error {
  constructor() {
    super(
      "Bootstrap cancelled; no further installations will run. Existing profile/configuration retained."
    );
  }
}
const DRIVERS = { android: ["uiautomator2", "7.2.2"], ios: ["xcuitest", "11.4.0"] } as const;
const ANDROID_DOWNLOADS: Record<string, [string, string]> = {
  "darwin-arm64": ["mac_arm64", "835b62a26162b229b441d1f6d4680383815a270809eb33522c0d480fa5002c4e"],
  "darwin-x64": ["mac_x86_64", "c5a6378ab5cf7e0d5701921405115befff13e9ff7417fb588389338f8bd050f3"],
  "linux-x64": ["linux", "4e4c464f145a7512b57d088ac6c278c03c9eea610886b35a5e0804e74eedf583"],
  "win32-x64": ["win", "90ae805d20434428bffcb699c290860f19bb5f66a67e6b330067e3de801fb04a"]
};

// Runtime overrides are for deterministic failure tests, never exposed as CLI flags.
export async function bootstrapTools(
  options: BootstrapOptions,
  overrides: Partial<Runtime> = {}
): Promise<BootstrapResult> {
  if (!["android", "ios"].includes(options.target))
    throw new Error("Bootstrap target must be android or ios");
  const runtime: Runtime = {
    env: { ...process.env },
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.versions.node,
    home: os.homedir(),
    run: runBootstrapCommand,
    download: downloadAndroidTools,
    extract: extractAndroidTools,
    ...overrides
  };
  if (runtime.platform === "win32") {
    runtime.env = { ...runtime.env };
    for (const key of Object.keys(runtime.env)) {
      if (
        [
          "PATH",
          "JAVA_HOME",
          "ANDROID_HOME",
          "ANDROID_SDK_ROOT",
          "APPIUM_HOME",
          "LOCALAPPDATA"
        ].includes(key.toUpperCase()) &&
        key !== key.toUpperCase()
      ) {
        runtime.env[key.toUpperCase()] = runtime.env[key];
        delete runtime.env[key];
      }
    }
  }
  const root = await toolsRoot(
    options.toolsDir ?? path.join(runtime.home, ".mobiloop", "toolchains")
  );
  await checkCache(root);
  const result: BootstrapResult = {
    ready: false,
    dryRun: options.dryRun ?? false,
    target: options.target,
    toolsDir: root,
    checks: [],
    env: {},
    existingInstallationsChanged: false,
    deviceReadinessChecked: false
  };
  const add = (component: string, status: Check["status"], detail: string) =>
    result.checks.push({ component, status, detail });
  const pathVariables =
    options.target === "android"
      ? ["ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "APPIUM_HOME"]
      : ["DEVELOPER_DIR", "APPIUM_HOME"];
  for (const name of pathVariables) {
    if (runtime.env[name] && !path.isAbsolute(runtime.env[name]!)) {
      add(
        "environment",
        "needs-user-action",
        `${name} must be an absolute path; existing settings were not changed.`
      );
      return result;
    }
  }
  const [major, minor] = runtime.nodeVersion.split(".").map(Number);
  if (!((major === 20 && minor >= 19) || (major === 22 && minor >= 12) || major >= 24)) {
    add(
      "node",
      "needs-user-action",
      "Appium 3 requires Node 20.19+, 22.12+, or 24+. Node was not upgraded."
    );
    return result;
  }
  let lock: string | undefined;
  let fresh: string | undefined;
  let committed = false;
  try {
    if (!options.dryRun) {
      await prepareCache(root);
      const lockDir = path.join(root, ".install-lock");
      try {
        await fs.mkdir(lockDir, { mode: 0o700 });
        lock = lockDir;
      } catch {
        throw new Error(
          `Toolchain cache is locked (${lockDir}); wait for the other bootstrap to finish. No stale lock is removed automatically. If no other MobiLoop setup process is running, remove the stale lock directory: ${lockDir}`
        );
      }
    }
    const profile = await readProfile(root, options.target);
    const candidate: Profile = { ...profile };
    const hostEnv = { ...runtime.env, ...(await profileEnv(root, profile, runtime)) };
    const call = async (
      command: string,
      args: string[],
      env = hostEnv,
      cwd = runtime.home,
      input?: string,
      timeoutMs = 15_000
    ) => {
      let outcome: BootstrapCommandResult;
      try {
        outcome = await runtime.run({ command, args, env, cwd, input, timeoutMs });
      } catch {
        return { code: 1, output: "Command unavailable" };
      }
      if (outcome.cancelled) throw new BootstrapCancelled();
      return outcome;
    };
    let platformReady = true;
    let sdkMissing = false;
    let javaHome: string | undefined;
    if (options.target === "android") {
      let sdk: string | undefined;
      const conventionalSdk =
        runtime.platform === "darwin"
          ? path.join(runtime.home, "Library", "Android", "sdk")
          : runtime.platform === "win32" && runtime.env.LOCALAPPDATA
            ? path.join(runtime.env.LOCALAPPDATA, "Android", "Sdk")
            : path.join(runtime.home, "Android", "Sdk");
      sdkMissing = true;
      for (const directory of [
        ...new Set([hostEnv.ANDROID_HOME, hostEnv.ANDROID_SDK_ROOT, conventionalSdk, undefined])
      ]) {
        const adb = directory
          ? path.join(directory, "platform-tools", executable("adb", runtime.platform))
          : "adb";
        const emulator = directory
          ? path.join(directory, "emulator", executable("emulator", runtime.platform))
          : "emulator";
        if (
          (await call(adb, ["version"])).code === 0 &&
          (await call(emulator, ["-version"])).code === 0
        ) {
          sdkMissing = false;
          sdk = directory;
          break;
        }
      }
      if (!sdkMissing) {
        add(
          "android",
          "existing",
          "Existing adb and emulator work; no SDK packages will be changed."
        );
        if (sdk) {
          if (!profile.android) candidate.sdkHome = sdk;
          result.env.ANDROID_HOME = sdk;
          result.env.ANDROID_SDK_ROOT = sdk;
          result.env.PATH = [
            path.join(sdk, "platform-tools"),
            path.join(sdk, "emulator"),
            hostEnv.PATH ?? ""
          ].join(runtime.platform === "win32" ? ";" : ":");
        }
      }
      const javaCandidates = [
        hostEnv.JAVA_HOME,
        runtime.platform === "darwin"
          ? "/Applications/Android Studio.app/Contents/jbr/Contents/Home"
          : undefined,
        undefined
      ];
      let javaVersion = 0;
      for (const home of javaCandidates) {
        const probe = await call(
          home ? path.join(home, "bin", executable("java", runtime.platform)) : "java",
          ["-version"]
        );
        if (probe.code === 0) {
          javaVersion = Number(/version\s+"(\d+)/.exec(probe.output)?.[1] ?? 0);
          javaHome = home;
          if (javaVersion >= (sdkMissing ? 21 : 17)) break;
        }
      }
      if (javaVersion < (sdkMissing ? 21 : 17)) {
        add(
          "java",
          "needs-user-action",
          `A working JDK ${sdkMissing ? "21" : "17"}+ is required. Set JAVA_HOME; no JDK was installed or changed.`
        );
        platformReady = false;
      } else {
        add(
          "java",
          "existing",
          `JDK ${javaVersion} is available; project-specific JDK compatibility still needs checking.`
        );
        if (javaHome) {
          candidate.javaHome = javaHome;
          result.env.JAVA_HOME = javaHome;
          result.env.PATH = [
            path.join(javaHome, "bin"),
            result.env.PATH ?? hostEnv.PATH ?? ""
          ].join(runtime.platform === "win32" ? ";" : ":");
        } else delete candidate.javaHome;
      }
      if (sdkMissing && !ANDROID_DOWNLOADS[`${runtime.platform}-${runtime.arch}`]) {
        add(
          "android",
          "needs-user-action",
          "No verified SDK download for this OS/architecture. Install compatible tools manually."
        );
        platformReady = false;
      } else if (sdkMissing && !options.acceptAndroidLicenses) {
        add(
          "android",
          "needs-user-action",
          "Review https://developer.android.com/studio/terms and explicitly pass --accept-android-licenses. --yes alone does not accept licenses."
        );
        platformReady = false;
      }
    } else {
      if (runtime.platform !== "darwin") {
        add(
          "xcode",
          "needs-user-action",
          "iOS requires macOS and full Xcode. No Xcode installation was attempted."
        );
        platformReady = false;
      } else {
        const appleEnv = { ...hostEnv };
        if (!appleEnv.DEVELOPER_DIR && (await exists("/Applications/Xcode.app/Contents/Developer")))
          appleEnv.DEVELOPER_DIR = "/Applications/Xcode.app/Contents/Developer";
        const xcode = await call("xcodebuild", ["-version"], appleEnv);
        const simctl = await call("xcrun", ["--find", "simctl"], appleEnv);
        platformReady = xcode.code === 0 && simctl.code === 0;
        add(
          "xcode",
          platformReady ? "existing" : "needs-user-action",
          platformReady
            ? "Full Xcode tools found; simulator runtime/device readiness has not been tested."
            : "Install/open full Xcode and complete Apple's license/components prompts yourself. Global xcode-select was not changed."
        );
        if (platformReady && appleEnv.DEVELOPER_DIR)
          result.env.DEVELOPER_DIR = candidate.developerDir = appleEnv.DEVELOPER_DIR;
      }
    }
    const [driver, driverVersion] = DRIVERS[options.target];
    const appiumCommand = profile.appium ? appiumEntry(root, profile.appium) : "appium";
    const appiumArgs = profile.appium ? [appiumCommand] : [];
    const runner = profile.appium ? process.execPath : appiumCommand;
    const version = await call(runner, [...appiumArgs, "--version"]);
    const drivers =
      version.code === 0
        ? await call(runner, [...appiumArgs, "driver", "list", "--installed", "--json"])
        : { code: 1, output: "" };
    let appiumReady = false;
    try {
      const list = JSON.parse(drivers.output);
      appiumReady =
        version.code === 0 &&
        /\b3\.\d+\.\d+\b/.test(version.output) &&
        drivers.code === 0 &&
        typeof list[driver]?.version === "string";
    } catch {
      /* An unparseable driver list is not proof of readiness. */
    }
    if (appiumReady)
      add(
        "appium",
        "existing",
        `Appium 3 and ${driver} found; existing Appium homes are read-only during bootstrap.`
      );
    const needAppium = !appiumReady;
    if (options.dryRun) {
      if (needAppium)
        add(
          "appium",
          "planned",
          `Install private Appium ${APPIUM} and ${driver}@${driverVersion}; no global npm changes.`
        );
      if (sdkMissing && platformReady)
        add(
          "android",
          "planned",
          "Install private Android command-line tools, platform-tools, emulator, platform 35 and build-tools 35.0.0; no system image or AVD."
        );
      result.ready = platformReady && !sdkMissing && appiumReady;
      if (result.ready) {
        const managed = await profileEnv(root, profile, runtime);
        result.env = {
          ...result.env,
          ...managed,
          PATH: mergePath(managed.PATH, result.env.PATH, runtime.env.PATH, runtime.platform)
        };
      } else result.env = {};
      return result;
    }
    if (!platformReady) {
      if (needAppium)
        add(
          "appium",
          "needs-user-action",
          "Private Appium installation skipped until platform prerequisites/consent are ready. Existing tools were retained."
        );
      result.env = {};
      return result;
    }
    if (needAppium || (sdkMissing && platformReady)) {
      const id = randomUUID();
      fresh = path.join(root, "installs", id);
      await fs.mkdir(fresh, { recursive: true, mode: 0o700 });
      const installEnv = await isolatedEnv(fresh, runtime);
      if (javaHome) installEnv.JAVA_HOME = javaHome;
      if (needAppium) {
        try {
          const npm = runtime.platform === "win32" ? "npm.cmd" : "npm";
          await fs.mkdir(path.join(fresh, "appium"), { mode: 0o700 });
          const installed = await call(
            npm,
            [
              "install",
              "--prefix",
              path.join(fresh, "appium"),
              "--save-exact",
              "--ignore-scripts",
              "--no-audit",
              "--no-fund",
              `appium@${APPIUM}`
            ],
            installEnv,
            fresh,
            undefined,
            600_000
          );
          requireSuccess(installed, "npm install");
          const entry = appiumEntry(root, id);
          const added = await call(
            process.execPath,
            [entry, "driver", "install", `${driver}@${driverVersion}`],
            installEnv,
            fresh,
            undefined,
            600_000
          );
          requireSuccess(added, "driver install");
          const checked = await call(
            process.execPath,
            [entry, "driver", "list", "--installed", "--json"],
            installEnv,
            fresh
          );
          const checkedVersion = await call(
            process.execPath,
            [entry, "--version"],
            installEnv,
            fresh
          );
          if (
            checked.code !== 0 ||
            JSON.parse(checked.output)[driver]?.version !== driverVersion ||
            checkedVersion.output.trim() !== APPIUM ||
            checkedVersion.code !== 0
          )
            throw new Error("Installed Appium/driver verification failed");
          candidate.appium = id;
          appiumReady = true;
          add(
            "appium",
            "installed",
            `Private Appium ${APPIUM} and ${driver}@${driverVersion} verified.`
          );
        } catch (error) {
          if (error instanceof BootstrapCancelled) throw error;
          add("appium", "failed", message(error));
        }
      }
      if (sdkMissing && platformReady) {
        try {
          const [variant, sha] = ANDROID_DOWNLOADS[`${runtime.platform}-${runtime.arch}`];
          const archive = path.join(fresh, "android-tools.zip");
          await runtime.download(
            `https://dl.google.com/android/repository/commandlinetools-${variant}-15859902_latest.zip`,
            archive
          );
          const unpack = path.join(fresh, "unpack");
          await fs.mkdir(unpack, { mode: 0o700 });
          await runtime.extract(archive, unpack, sha);
          const sdk = path.join(fresh, "android");
          await fs.mkdir(path.join(sdk, "cmdline-tools"), { recursive: true, mode: 0o700 });
          await fs.rename(
            path.join(unpack, "cmdline-tools"),
            path.join(sdk, "cmdline-tools", "latest")
          );
          const sdkEnv = { ...installEnv, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
          const manager = path.join(
            sdk,
            "cmdline-tools",
            "latest",
            "bin",
            executable("sdkmanager", runtime.platform, true)
          );
          const accepted = await call(
            manager,
            [`--sdk_root=${sdk}`, "--licenses"],
            sdkEnv,
            fresh,
            "y\n".repeat(100),
            180_000
          );
          requireSuccess(accepted, "Android license step");
          const installed = await call(
            manager,
            [
              `--sdk_root=${sdk}`,
              "--channel=0",
              "platform-tools",
              "emulator",
              "platforms;android-35",
              "build-tools;35.0.0"
            ],
            sdkEnv,
            fresh,
            undefined,
            900_000
          );
          requireSuccess(installed, "Android SDK install");
          for (const [command, args] of [
            [path.join(sdk, "platform-tools", executable("adb", runtime.platform)), ["version"]],
            [path.join(sdk, "emulator", executable("emulator", runtime.platform)), ["-version"]]
          ] as const) {
            if ((await call(command, [...args], sdkEnv, fresh)).code !== 0)
              throw new Error("Installed Android executable verification failed");
          }
          await fs.access(path.join(sdk, "platforms", "android-35", "android.jar"));
          await fs.access(
            path.join(sdk, "build-tools", "35.0.0", executable("aapt2", runtime.platform))
          );
          candidate.android = id;
          delete candidate.sdkHome;
          add(
            "android",
            "installed",
            "Private SDK verified (API 35/build-tools 35.0.0). System images/AVDs were not installed or started."
          );
          await fs.rm(archive);
          await fs.rm(unpack, { recursive: true });
        } catch (error) {
          if (error instanceof BootstrapCancelled) throw error;
          platformReady = false;
          add("android", "failed", message(error));
        }
      }
    }
    result.ready = platformReady && appiumReady;
    if (result.ready) {
      const managed = await profileEnv(root, candidate, runtime);
      result.env = {
        ...result.env,
        ...managed,
        PATH: mergePath(managed.PATH, result.env.PATH, runtime.env.PATH, runtime.platform)
      };
      if (
        !(await exists(path.join(root, `${options.target}.json`))) ||
        JSON.stringify(candidate) !== JSON.stringify(profile)
      ) {
        await atomicJson(path.join(root, `${options.target}.json`), candidate);
      }
      committed = true;
    } else {
      for (const check of result.checks)
        if (check.status === "installed") {
          check.status = "rolled-back";
          check.detail +=
            " Removed because another required step was not ready; previous profile retained.";
        }
      result.env = {};
    }
    return result;
  } finally {
    if (fresh && !committed) await fs.rm(fresh, { recursive: true, force: true });
    if (lock) await fs.rmdir(lock);
  }
}

export async function managedToolEnvironment(
  target: BootstrapTarget,
  toolsDir?: string
): Promise<Record<string, string>> {
  if (!["android", "ios"].includes(target))
    throw new Error("Managed target must be android or ios");
  const root = await toolsRoot(toolsDir ?? path.join(os.homedir(), ".mobiloop", "toolchains"));
  await checkCache(root);
  if (!(await exists(path.join(root, `${target}.json`))))
    throw new Error(
      "No active managed profile for this target; run bootstrap first or omit --managed-tools"
    );
  const profile = await readProfile(root, target);
  return profileEnv(root, profile, { env: process.env, platform: process.platform });
}

export async function runBootstrap(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      target: { type: "string" },
      "tools-dir": { type: "string" },
      "dry-run": { type: "boolean" },
      yes: { type: "boolean" },
      "accept-android-licenses": { type: "boolean" }
    }
  });
  if (!values.yes && !values["dry-run"])
    throw new Error(
      "Bootstrap is opt-in: pass --yes or preview with --dry-run. Android licenses require separate consent."
    );
  const result = await bootstrapTools({
    target: values.target as BootstrapTarget,
    toolsDir: values["tools-dir"],
    dryRun: values["dry-run"],
    acceptAndroidLicenses: values["accept-android-licenses"]
  });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ready && !result.dryRun) process.exitCode = 1;
}

function executable(name: string, platform: NodeJS.Platform, batch = false): string {
  return platform === "win32" ? `${name}.${batch ? "bat" : "exe"}` : name;
}
function mergePath(
  managed: string | undefined,
  selected: string | undefined,
  original: string | undefined,
  platform: NodeJS.Platform
): string {
  const delimiter = platform === "win32" ? ";" : ":";
  const originalPaths = original?.split(delimiter).filter(Boolean) ?? [];
  const extraPaths = [managed, selected]
    .flatMap((item) => (item ? item.split(delimiter) : []))
    .filter((item) => item && !originalPaths.includes(item));
  return [...new Set([...extraPaths, ...originalPaths])].join(delimiter);
}
function appiumEntry(root: string, id: string): string {
  return path.join(root, "installs", id, "appium", "node_modules", "appium", "index.js");
}
function message(error: unknown): string {
  return error instanceof Error ? error.message : "Installation failed";
}
function requireSuccess(result: BootstrapCommandResult, step: string): void {
  if (result.code !== 0)
    throw new Error(
      `${step} failed (exit ${result.code}): ${redactText(result.output).slice(-1200)}`
    );
}
async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false
  );
}
async function toolsRoot(input: string): Promise<string> {
  const absolute = path.resolve(input);
  if ((await fs.lstat(absolute).catch(() => undefined))?.isSymbolicLink())
    throw new Error("Toolchain cache refuses symbolic links");
  let parent = path.dirname(absolute);
  const suffix = [path.basename(absolute)];
  while (!(await exists(parent))) {
    suffix.unshift(path.basename(parent));
    parent = path.dirname(parent);
  }
  return path.join(await fs.realpath(parent), ...suffix);
}
async function safePath(root: string, file: string): Promise<void> {
  const relative = path.relative(root, file);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error("Toolchain path escapes cache");
  let current = root;
  for (const part of relative.split(path.sep)) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (stat?.isSymbolicLink()) throw new Error("Toolchain cache refuses symbolic links");
  }
}
async function checkCache(root: string): Promise<void> {
  const stat = await fs.lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!stat) return;
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Toolchain cache must be a real directory");
  if (
    process.platform !== "win32" &&
    (stat.mode & 0o022 || (process.getuid && stat.uid !== process.getuid()))
  )
    throw new Error("Toolchain cache must be owned by this user and not writable by others");
  const entries = await fs.readdir(root);
  if (entries.length) {
    const marker = path.join(root, ".mobiloop-owned");
    await safePath(root, marker);
    const markerStat = await fs.stat(marker).catch(() => undefined);
    if (
      !markerStat?.isFile() ||
      markerStat.size !== Buffer.byteLength(MARKER) ||
      (await fs.readFile(marker, "utf8").catch(() => "")) !== MARKER
    )
      throw new Error(
        "Refusing an unowned nonempty tools directory; choose a new private directory"
      );
  }
  await safePath(root, path.join(root, "installs"));
}
async function prepareCache(root: string): Promise<void> {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  if (!(await exists(path.join(root, ".mobiloop-owned"))))
    await fs.writeFile(path.join(root, ".mobiloop-owned"), MARKER, { flag: "wx", mode: 0o600 });
}
async function readProfile(root: string, target: BootstrapTarget): Promise<Profile> {
  const file = path.join(root, `${target}.json`);
  await safePath(root, file);
  if (!(await exists(file))) return { schema: 1 };
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > 4096) throw new Error("Invalid toolchain profile");
  const profile = JSON.parse(await fs.readFile(file, "utf8")) as Profile;
  if (
    !profile ||
    typeof profile !== "object" ||
    Array.isArray(profile) ||
    profile.schema !== 1 ||
    Object.keys(profile).some(
      (key) => !["schema", "appium", "android", "javaHome", "developerDir", "sdkHome"].includes(key)
    ) ||
    [profile.javaHome, profile.developerDir, profile.sdkHome].some(
      (value) =>
        value !== undefined &&
        (typeof value !== "string" ||
          !path.isAbsolute(value) ||
          ["\r", "\n", "\0"].some((character) => value.includes(character)))
    ) ||
    [profile.appium, profile.android].some(
      (id) => id !== undefined && (typeof id !== "string" || !ID.test(id))
    )
  )
    throw new Error("Invalid toolchain profile");
  return profile;
}
async function profileEnv(
  root: string,
  profile: Profile,
  runtime: Pick<Runtime, "env" | "platform">
): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  const bins: string[] = [];
  if (profile.javaHome) {
    env.JAVA_HOME = profile.javaHome;
    bins.push(path.join(profile.javaHome, "bin"));
  }
  if (profile.developerDir) env.DEVELOPER_DIR = profile.developerDir;
  if (profile.sdkHome && !profile.android) {
    env.ANDROID_HOME = env.ANDROID_SDK_ROOT = profile.sdkHome;
    bins.push(path.join(profile.sdkHome, "platform-tools"), path.join(profile.sdkHome, "emulator"));
  }
  for (const id of [profile.appium, profile.android])
    if (id) await safePath(root, path.join(root, "installs", id));
  if (profile.appium) {
    const base = path.join(root, "installs", profile.appium);
    await safePath(root, path.join(base, "appium", "node_modules", ".bin"));
    await safePath(root, path.join(base, "drivers"));
    await safePath(root, appiumEntry(root, profile.appium));
    env.APPIUM_HOME = path.join(base, "drivers");
    bins.push(path.join(base, "appium", "node_modules", ".bin"));
  }
  if (profile.android) {
    const sdk = path.join(root, "installs", profile.android, "android");
    await safePath(root, path.join(sdk, "platform-tools"));
    await safePath(root, path.join(sdk, "emulator"));
    env.ANDROID_HOME = sdk;
    env.ANDROID_SDK_ROOT = sdk;
    bins.push(
      path.join(sdk, "platform-tools"),
      path.join(sdk, "emulator"),
      path.join(sdk, "cmdline-tools", "latest", "bin")
    );
  }
  if (bins.length)
    env.PATH = [...bins, runtime.env.PATH ?? ""].join(runtime.platform === "win32" ? ";" : ":");
  return env;
}
async function isolatedEnv(base: string, runtime: Runtime): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(runtime.env))
    if (
      value !== undefined &&
      [
        "PATH",
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATHEXT",
        "JAVA_HOME",
        "LANG",
        "LC_ALL",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "NO_PROXY",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE"
      ].includes(key.toUpperCase())
    )
      env[key] = value;
  for (const directory of ["home", "tmp", "npm-cache", "drivers", "android-prefs"])
    await fs.mkdir(path.join(base, directory), { mode: 0o700 });
  const npmrc = path.join(base, "user.npmrc");
  const globalNpmrc = path.join(base, "global.npmrc");
  await fs.writeFile(npmrc, "", { flag: "wx", mode: 0o600 });
  await fs.writeFile(globalNpmrc, "", { flag: "wx", mode: 0o600 });
  return {
    ...env,
    HOME: path.join(base, "home"),
    USERPROFILE: path.join(base, "home"),
    TMPDIR: path.join(base, "tmp"),
    TMP: path.join(base, "tmp"),
    TEMP: path.join(base, "tmp"),
    APPIUM_HOME: path.join(base, "drivers"),
    ANDROID_USER_HOME: path.join(base, "android-prefs"),
    npm_config_cache: path.join(base, "npm-cache"),
    npm_config_userconfig: npmrc,
    npm_config_globalconfig: globalNpmrc,
    npm_config_registry: "https://registry.npmjs.org/",
    npm_config_global: "false",
    npm_config_ignore_scripts: "true",
    CI: "1"
  };
}
async function atomicJson(file: string, value: Profile): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600
    });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}
