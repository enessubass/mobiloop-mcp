import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { McpTool, ServerConfig, jsonResponse } from "../types.js";
import { booleanSchema, enumSchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalString,
  requireString,
  stringEnum
} from "../utils/validation.js";
import { artifactRoot, writeArtifactText } from "../utils/artifacts.js";
import { startDevSession, stopDevSession, triggerHotReload } from "../utils/dev-session.js";
import { resolveWorkspacePath } from "../utils/path-guard.js";
import { formatCommandFailure, runCommand } from "../utils/shell.js";

export type ProjectKind = "flutter" | "react-native" | "expo" | "android" | "ios" | "unknown";
export type JsPackageManager = "pnpm" | "yarn" | "bun" | "npm";

const ALL_PROJECT_KINDS = ["flutter", "react-native", "expo", "android", "ios"] as const;
const ANDROID_BUILD_KINDS = ["flutter", "react-native", "expo", "android"] as const;
const DEV_SESSION_KINDS = ["flutter", "react-native", "expo"] as const;

export interface ProjectDetection {
  kind: ProjectKind;
  reasons: string[];
  projectDir: string;
  packageManager?: JsPackageManager;
}

export function buildTools(): McpTool[] {
  return [
    {
      name: "build.detect_project",
      description:
        "Detect Flutter, React Native, Expo, native Android, or native iOS project type and JS package manager.",
      inputSchema: objectSchema({
        projectDir: stringSchema
      }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        return jsonResponse(await detectProject(projectRoot, config.workspaceRoot));
      }
    },
    {
      name: "build.install_dependencies",
      description: "Install dependencies for the detected or specified mobile project type.",
      inputSchema: objectSchema({
        kind: enumSchema([...ALL_PROJECT_KINDS]),
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const detected = await detectProject(projectRoot, config.workspaceRoot);
        const kind = optionalString(args, "kind")
          ? stringEnum(args, "kind", ALL_PROJECT_KINDS)
          : detected.kind;
        const packageManager =
          detected.packageManager ?? detectJsPackageManager(projectRoot, config.workspaceRoot);
        const command = dependencyCommand(projectRoot, kind, packageManager);
        await context.reportProgress?.(0, 100, `Installing dependencies for ${kind}`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 10 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "install-dependencies",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        await context.reportProgress?.(100, 100, `Installed dependencies for ${kind}`);
        return jsonResponse({
          kind,
          projectDir: projectRoot,
          packageManager: kind === "react-native" || kind === "expo" ? packageManager : undefined,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          logPath
        });
      }
    },
    {
      name: "build.run_lint",
      description: "Run lint/static analysis for Flutter, React Native, Expo, Android, or iOS.",
      inputSchema: objectSchema({
        kind: enumSchema([...ALL_PROJECT_KINDS]),
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const { kind, packageManager } = await resolvedKind(
          input,
          projectRoot,
          config.workspaceRoot,
          ALL_PROJECT_KINDS
        );
        const command = lintCommand(projectRoot, kind, packageManager);
        await context.reportProgress?.(0, 100, `Running lint for ${kind}`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 10 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "lint",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        await context.reportProgress?.(100, 100, `Lint completed for ${kind}`);
        return jsonResponse({
          kind,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          logPath
        });
      }
    },
    {
      name: "build.run_unit_tests",
      description: "Run unit tests for Flutter, React Native, Expo, Android, or iOS.",
      inputSchema: objectSchema({
        kind: enumSchema([...ALL_PROJECT_KINDS]),
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const { kind, packageManager } = await resolvedKind(
          input,
          projectRoot,
          config.workspaceRoot,
          ALL_PROJECT_KINDS
        );
        const command = testCommand(projectRoot, kind, packageManager);
        await context.reportProgress?.(0, 100, `Running unit tests for ${kind}`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 15 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "unit-tests",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        await context.reportProgress?.(100, 100, `Unit tests completed for ${kind}`);
        return jsonResponse({
          kind,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          logPath
        });
      }
    },
    {
      name: "build.build_debug_apk",
      description: "Build a debug APK and return discovered APK artifact paths.",
      inputSchema: objectSchema({
        kind: enumSchema([...ANDROID_BUILD_KINDS]),
        flavor: stringSchema,
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const { kind } = await resolvedKind(
          input,
          projectRoot,
          config.workspaceRoot,
          ANDROID_BUILD_KINDS
        );
        const flavor = optionalFlavor(args);
        const command = debugApkCommand(projectRoot, kind, flavor);
        await context.reportProgress?.(0, 100, `Building debug APK (${kind})`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 30 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "debug-apk",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        const apkPaths = await findDebugApks(projectRoot, kind, flavor);
        await context.reportProgress?.(
          100,
          100,
          `Debug APK build completed (${apkPaths.length} APK(s))`
        );
        return jsonResponse({
          kind,
          flavor,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          apkPaths,
          logPath
        });
      }
    },
    {
      name: "build.build_release_candidate",
      description:
        "Build a release candidate APK. Release signing requirements are delegated to the target project.",
      inputSchema: objectSchema({
        kind: enumSchema([...ANDROID_BUILD_KINDS]),
        flavor: stringSchema,
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const { kind } = await resolvedKind(
          input,
          projectRoot,
          config.workspaceRoot,
          ANDROID_BUILD_KINDS
        );
        const flavor = optionalFlavor(args);
        const command = releaseCandidateCommand(projectRoot, kind, flavor);
        await context.reportProgress?.(0, 100, `Building release candidate APK (${kind})`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 45 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "release-candidate",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        const apkPaths = await findApks(projectRoot, kind, "release", flavor);
        await context.reportProgress?.(
          100,
          100,
          `Release candidate APK build completed (${apkPaths.length} APK(s))`
        );
        return jsonResponse({
          kind,
          flavor,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          apkPaths,
          logPath
        });
      }
    },
    {
      name: "build.build_aab",
      description:
        "Build an Android App Bundle (.aab) via Flutter or Gradle and return discovered AAB artifact paths.",
      inputSchema: objectSchema({
        kind: enumSchema([...ANDROID_BUILD_KINDS]),
        variant: enumSchema(["release", "debug"]),
        flavor: stringSchema,
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const { kind } = await resolvedKind(
          input,
          projectRoot,
          config.workspaceRoot,
          ANDROID_BUILD_KINDS
        );
        const variant = stringEnum(args, "variant", ["release", "debug"] as const, "release");
        const flavor = optionalFlavor(args);
        const command = aabCommand(projectRoot, kind, variant, flavor);
        await context.reportProgress?.(0, 100, `Building ${variant} AAB (${kind})`);
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 45 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          `aab-${variant}`,
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        const aabPaths = await findAabs(projectRoot, kind, variant, flavor);
        await context.reportProgress?.(
          100,
          100,
          `AAB build completed (${aabPaths.length} bundle(s))`
        );
        return jsonResponse({
          kind,
          variant,
          flavor,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          aabPaths,
          logPath
        });
      }
    },
    {
      name: "build.build_flutter_ios_simulator",
      description:
        "Build a Flutter iOS simulator .app bundle without code signing and return discovered .app paths.",
      inputSchema: objectSchema({
        flavor: stringSchema,
        projectDir: stringSchema
      }),
      async handler(input, context) {
        const { config } = context;
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const flavor = optionalFlavor(args);
        const command: CommandSpec = {
          command: "flutter",
          args: [
            "build",
            "ios",
            "--simulator",
            "--no-codesign",
            ...(flavor ? ["--flavor", flavor] : [])
          ],
          cwd: projectRoot
        };
        await context.reportProgress?.(0, 100, "Building Flutter iOS simulator .app");
        const result = await runCommand(command.command, command.args, {
          cwd: command.cwd,
          config,
          timeoutMs: 45 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "flutter-ios-simulator",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(`${formatCommandFailure(result)}\n\nBuild log: ${logPath}`);
        }
        const appPaths = await findFlutterIosSimulatorApps(projectRoot);
        await context.reportProgress?.(
          100,
          100,
          `Flutter iOS simulator build completed (${appPaths.length} .app bundle(s))`
        );
        return jsonResponse({
          kind: "flutter",
          flavor,
          projectDir: projectRoot,
          command,
          exitCode: result.exitCode,
          durationMs: result.durationMs,
          appPaths,
          logPath
        });
      }
    },
    {
      name: "build.collect_build_logs",
      description: "List build log artifacts emitted by this MCP server.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const dir = path.join(artifactRoot(config), "build");
        const entries = await fs.readdir(dir).catch(() => []);
        return jsonResponse({ logDir: dir, logs: entries.map((entry) => path.join(dir, entry)) });
      }
    },
    {
      name: "build.start_dev_session",
      description:
        "Start a live hot-reload dev session (Flutter --machine daemon, React Native Metro, or Expo) for fast edit-reload inner loops.",
      inputSchema: objectSchema({
        kind: enumSchema([...DEV_SESSION_KINDS]),
        projectDir: stringSchema,
        deviceId: stringSchema,
        sessionId: stringSchema,
        metroPort: numberSchema,
        waitReadyMs: numberSchema
      }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const projectRoot = resolveProjectRoot(config, args);
        const explicitKind = optionalString(args, "kind");
        const detected = await detectProject(projectRoot, config.workspaceRoot);
        let kind: (typeof DEV_SESSION_KINDS)[number];
        if (explicitKind !== undefined) {
          kind = stringEnum(args, "kind", DEV_SESSION_KINDS);
        } else if ((DEV_SESSION_KINDS as readonly string[]).includes(detected.kind)) {
          kind = detected.kind as (typeof DEV_SESSION_KINDS)[number];
        } else {
          throw new Error(
            `Dev sessions only support flutter, react-native, or expo projects (detected: ${detected.kind})`
          );
        }
        const packageManager =
          detected.packageManager ?? detectJsPackageManager(projectRoot, config.workspaceRoot);
        const handle = await startDevSession({
          kind,
          projectDir: projectRoot,
          deviceId: optionalString(args, "deviceId"),
          sessionId: optionalString(args, "sessionId"),
          metroPort: optionalNumber(args, "metroPort"),
          waitReadyMs: optionalNumber(args, "waitReadyMs"),
          packageManager: kind === "react-native" || kind === "expo" ? packageManager : undefined,
          config
        });
        return jsonResponse(handle);
      }
    },
    {
      name: "build.hot_reload",
      description: "Trigger a sub-second hot reload or full restart against an active dev session.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          fullRestart: booleanSchema,
          timeoutMs: numberSchema
        },
        ["sessionId"]
      ),
      async handler(input) {
        const args = asObject(input ?? {});
        const result = await triggerHotReload({
          sessionId: requireString(args, "sessionId"),
          fullRestart: optionalBoolean(args, "fullRestart"),
          timeoutMs: optionalNumber(args, "timeoutMs")
        });
        return jsonResponse(result);
      }
    },
    {
      name: "build.stop_dev_session",
      description:
        "Gracefully stop an active dev session, terminate its process group, and save redacted logs as a build artifact.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const result = await stopDevSession({
          sessionId: requireString(args, "sessionId"),
          config
        });
        return jsonResponse(result);
      }
    }
  ];
}

function resolveProjectRoot(config: ServerConfig, args: Record<string, unknown>): string {
  const projectDir = optionalString(args, "projectDir");
  return projectDir ? resolveWorkspacePath(config, projectDir) : config.workspaceRoot;
}

async function resolvedKind<T extends string>(
  input: unknown,
  projectRoot: string,
  workspaceRoot: string,
  allowedKinds: readonly T[]
): Promise<{ kind: T; packageManager: JsPackageManager }> {
  const args = asObject(input ?? {});
  const detected = await detectProject(projectRoot, workspaceRoot);
  const fallback =
    detected.kind !== "unknown" && (allowedKinds as readonly string[]).includes(detected.kind)
      ? (detected.kind as T)
      : undefined;
  const kind = stringEnum(args, "kind", allowedKinds, fallback);
  const packageManager =
    detected.packageManager ?? detectJsPackageManager(projectRoot, workspaceRoot);
  return { kind, packageManager };
}

export async function detectProject(
  projectRoot: string,
  workspaceRoot: string = projectRoot
): Promise<ProjectDetection> {
  const reasons: string[] = [];
  if (await exists(path.join(projectRoot, "pubspec.yaml"))) {
    reasons.push("pubspec.yaml found");
    return { kind: "flutter", reasons, projectDir: projectRoot };
  }

  let deps: Record<string, unknown> = {};
  const packageJsonPath = path.join(projectRoot, "package.json");
  if (await exists(packageJsonPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(packageJsonPath, "utf8")) as {
        dependencies?: Record<string, unknown>;
        devDependencies?: Record<string, unknown>;
      };
      deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    } catch {
      // Ignore malformed package.json during detection.
    }
  }

  const expoAppJson = await hasExpoAppJson(projectRoot);
  if (deps.expo || expoAppJson) {
    const packageManager = detectJsPackageManager(projectRoot, workspaceRoot);
    if (deps.expo) reasons.push("package.json has expo dependency");
    if (expoAppJson) reasons.push("app.json has expo configuration");
    reasons.push(`JS package manager: ${packageManager}`);
    return { kind: "expo", reasons, projectDir: projectRoot, packageManager };
  }

  if (deps["react-native"]) {
    const packageManager = detectJsPackageManager(projectRoot, workspaceRoot);
    reasons.push("package.json has react-native dependency");
    reasons.push(`JS package manager: ${packageManager}`);
    return { kind: "react-native", reasons, projectDir: projectRoot, packageManager };
  }

  if (
    (await exists(path.join(projectRoot, "gradlew"))) ||
    (await exists(path.join(projectRoot, "build.gradle"))) ||
    (await exists(path.join(projectRoot, "build.gradle.kts")))
  ) {
    reasons.push("Gradle Android files found");
    return { kind: "android", reasons, projectDir: projectRoot };
  }

  const entries = await fs.readdir(projectRoot).catch(() => []);
  const iosMarkers = entries
    .filter(
      (entry) =>
        entry.endsWith(".xcodeproj") || entry.endsWith(".xcworkspace") || entry === "Package.swift"
    )
    .sort();
  if (iosMarkers.length > 0) {
    reasons.push(`Native iOS project files found (${iosMarkers.join(", ")})`);
    return { kind: "ios", reasons, projectDir: projectRoot };
  }

  return { kind: "unknown", reasons, projectDir: projectRoot };
}

export function detectJsPackageManager(
  projectRoot: string,
  workspaceRoot: string = projectRoot
): JsPackageManager {
  const candidates = projectRoot === workspaceRoot ? [projectRoot] : [projectRoot, workspaceRoot];
  for (const dir of candidates) {
    if (hasFileSync(dir, "pnpm-lock.yaml")) return "pnpm";
    if (hasFileSync(dir, "yarn.lock")) return "yarn";
    if (hasFileSync(dir, "bun.lock") || hasFileSync(dir, "bun.lockb")) return "bun";
    if (hasFileSync(dir, "package-lock.json")) return "npm";
  }
  return "npm";
}

export function dependencyCommand(
  root: string,
  kind: ProjectKind,
  packageManager: JsPackageManager = "npm"
): CommandSpec {
  if (kind === "flutter") return { command: "flutter", args: ["pub", "get"], cwd: root };
  if (kind === "react-native" || kind === "expo") {
    if (packageManager === "pnpm") return { command: "pnpm", args: ["install"], cwd: root };
    if (packageManager === "yarn") return { command: "yarn", args: ["install"], cwd: root };
    if (packageManager === "bun") return { command: "bun", args: ["install"], cwd: root };
    return {
      command: "npm",
      args: [hasFileSync(root, "package-lock.json") ? "ci" : "install"],
      cwd: root
    };
  }
  if (kind === "android") {
    return gradle(root, ["dependencies", "--configuration", "debugRuntimeClasspath"]);
  }
  if (kind === "ios") {
    if (hasFileSync(root, "Podfile")) return { command: "pod", args: ["install"], cwd: root };
    if (hasFileSync(root, "Package.swift")) {
      return { command: "swift", args: ["package", "resolve"], cwd: root };
    }
    return { command: "xcodebuild", args: ["-resolvePackageDependencies"], cwd: root };
  }
  throw new Error("Cannot install dependencies for unknown project type");
}

function lintCommand(
  root: string,
  kind: ProjectKind,
  packageManager: JsPackageManager = "npm"
): CommandSpec {
  if (kind === "flutter") return { command: "flutter", args: ["analyze"], cwd: root };
  if (kind === "react-native" || kind === "expo") {
    if (packageManager === "pnpm") {
      return { command: "pnpm", args: ["run", "--if-present", "lint"], cwd: root };
    }
    if (packageManager === "yarn") return { command: "yarn", args: ["lint"], cwd: root };
    if (packageManager === "bun") {
      return { command: "bun", args: ["run", "--if-present", "lint"], cwd: root };
    }
    return { command: "npm", args: ["run", "--if-present", "lint"], cwd: root };
  }
  if (kind === "android") return gradle(root, ["lintDebug"]);
  if (kind === "ios") return { command: "swiftlint", args: ["lint"], cwd: root };
  throw new Error("Cannot lint unknown project type");
}

function testCommand(
  root: string,
  kind: ProjectKind,
  packageManager: JsPackageManager = "npm"
): CommandSpec {
  if (kind === "flutter") return { command: "flutter", args: ["test"], cwd: root };
  if (kind === "react-native" || kind === "expo") {
    if (packageManager === "pnpm") {
      return { command: "pnpm", args: ["test", "--", "--watch=false"], cwd: root };
    }
    if (packageManager === "yarn") {
      return { command: "yarn", args: ["test", "--watch=false"], cwd: root };
    }
    if (packageManager === "bun") return { command: "bun", args: ["test"], cwd: root };
    return { command: "npm", args: ["test", "--", "--watch=false"], cwd: root };
  }
  if (kind === "android") return gradle(root, ["test"]);
  if (kind === "ios") {
    if (hasFileSync(root, "Package.swift")) return { command: "swift", args: ["test"], cwd: root };
    return { command: "xcodebuild", args: ["test"], cwd: root };
  }
  throw new Error("Cannot test unknown project type");
}

function optionalFlavor(args: Record<string, unknown>): string | undefined {
  const flavor = optionalString(args, "flavor");
  if (flavor === undefined) return undefined;
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,40}$/.test(flavor)) {
    throw new Error(`Invalid flavor: ${flavor}`);
  }
  return flavor;
}

function gradleTask(
  prefix: "assemble" | "bundle",
  variant: "Debug" | "Release",
  flavor?: string
): string {
  if (!flavor) return `${prefix}${variant}`;
  const pascalFlavor = `${flavor[0].toUpperCase()}${flavor.slice(1)}`;
  return `${prefix}${pascalFlavor}${variant}`;
}

function debugApkCommand(root: string, kind: ProjectKind, flavor?: string): CommandSpec {
  if (kind === "flutter") {
    return {
      command: "flutter",
      args: ["build", "apk", "--debug", ...(flavor ? ["--flavor", flavor] : [])],
      cwd: root
    };
  }
  const task = gradleTask("assemble", "Debug", flavor);
  if (kind === "react-native" || kind === "expo") return gradle(path.join(root, "android"), [task]);
  if (kind === "android") return gradle(root, [task]);
  throw new Error("Cannot build unknown project type");
}

function releaseCandidateCommand(root: string, kind: ProjectKind, flavor?: string): CommandSpec {
  if (kind === "flutter") {
    return {
      command: "flutter",
      args: ["build", "apk", "--release", ...(flavor ? ["--flavor", flavor] : [])],
      cwd: root
    };
  }
  const task = gradleTask("assemble", "Release", flavor);
  if (kind === "react-native" || kind === "expo") return gradle(path.join(root, "android"), [task]);
  if (kind === "android") return gradle(root, [task]);
  throw new Error("Cannot build unknown project type");
}

export function aabCommand(
  root: string,
  kind: ProjectKind,
  variant: "release" | "debug" = "release",
  flavor?: string
): CommandSpec {
  if (kind === "flutter") {
    return {
      command: "flutter",
      args: [
        "build",
        "appbundle",
        variant === "debug" ? "--debug" : "--release",
        ...(flavor ? ["--flavor", flavor] : [])
      ],
      cwd: root
    };
  }
  const task = gradleTask("bundle", variant === "debug" ? "Debug" : "Release", flavor);
  if (kind === "react-native" || kind === "expo") return gradle(path.join(root, "android"), [task]);
  if (kind === "android") return gradle(root, [task]);
  throw new Error("Cannot build AAB for unknown project type");
}

function gradle(root: string, args: string[]): CommandSpec {
  const wrapperName = process.platform === "win32" ? "gradlew.bat" : "gradlew";
  const wrapperPath = path.join(root, wrapperName);
  const command =
    fsSync.existsSync(wrapperPath) && process.platform !== "win32"
      ? "./gradlew"
      : fsSync.existsSync(wrapperPath)
        ? "gradlew.bat"
        : "gradle";
  return { command, args, cwd: root };
}

async function findDebugApks(root: string, kind: ProjectKind, flavor?: string): Promise<string[]> {
  return findApks(root, kind, "debug", flavor);
}

export async function findApks(
  root: string,
  kind: ProjectKind,
  variant: "debug" | "release",
  flavor?: string
): Promise<string[]> {
  const roots =
    kind === "flutter"
      ? [
          path.join(root, "build", "app", "outputs", "flutter-apk"),
          path.join(root, "build", "app", "outputs", "apk")
        ]
      : kind === "react-native" || kind === "expo"
        ? [path.join(root, "android", "app", "build", "outputs", "apk")]
        : [
            path.join(root, "app", "build", "outputs", "apk"),
            path.join(root, "build", "outputs", "apk")
          ];
  return discoverBuildArtifacts(roots, ".apk", variant, flavor);
}

export async function findAabs(
  root: string,
  kind: ProjectKind,
  variant: "debug" | "release",
  flavor?: string
): Promise<string[]> {
  const roots =
    kind === "flutter"
      ? [path.join(root, "build", "app", "outputs", "bundle")]
      : kind === "react-native" || kind === "expo"
        ? [path.join(root, "android", "app", "build", "outputs", "bundle")]
        : [
            path.join(root, "app", "build", "outputs", "bundle"),
            path.join(root, "build", "outputs", "bundle")
          ];
  return discoverBuildArtifacts(roots, ".aab", variant, flavor);
}

export async function findFlutterIosSimulatorApps(root: string): Promise<string[]> {
  const simDir = path.join(root, "build", "ios", "iphonesimulator");
  const discovered = new Set<string>();
  await walkAppBundles(simDir, 0, 3, discovered);
  return [...discovered].sort();
}

async function discoverBuildArtifacts(
  roots: string[],
  extension: string,
  variant: "debug" | "release",
  flavor?: string
): Promise<string[]> {
  const discovered = new Set<string>();
  for (const dir of roots) {
    await walkFilesByExtension(dir, extension, 0, 4, discovered);
  }
  const lowerVariant = variant.toLowerCase();
  const variantMatches = [...discovered]
    .filter((filePath) => filePath.toLowerCase().includes(lowerVariant))
    .sort();
  if (flavor) {
    const lowerFlavor = flavor.toLowerCase();
    const flavorMatches = variantMatches.filter((filePath) =>
      filePath.toLowerCase().includes(lowerFlavor)
    );
    if (flavorMatches.length > 0) return flavorMatches;
  }
  return variantMatches.length > 0 ? variantMatches : [...discovered].sort();
}

async function walkFilesByExtension(
  dir: string,
  extension: string,
  depth: number,
  maxDepth: number,
  output: Set<string>
): Promise<void> {
  if (depth > maxDepth) return;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await walkFilesByExtension(fullPath, extension, depth + 1, maxDepth, output);
    } else if (entry.isFile() && entry.name.endsWith(extension)) {
      output.add(fullPath);
    }
  }
}

async function walkAppBundles(
  dir: string,
  depth: number,
  maxDepth: number,
  output: Set<string>
): Promise<void> {
  if (depth > maxDepth) return;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.name.endsWith(".app")) {
      output.add(fullPath);
    } else {
      await walkAppBundles(fullPath, depth + 1, maxDepth, output);
    }
  }
}

async function hasExpoAppJson(projectRoot: string): Promise<boolean> {
  const appJsonPath = path.join(projectRoot, "app.json");
  if (!(await exists(appJsonPath))) return false;
  try {
    const parsed = JSON.parse(await fs.readFile(appJsonPath, "utf8")) as Record<string, unknown>;
    return Boolean(parsed && typeof parsed === "object" && "expo" in parsed && parsed.expo);
  } catch {
    return false;
  }
}

async function exists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false
  );
}

function hasFileSync(root: string, fileName: string): boolean {
  return fsSync.existsSync(path.join(root, fileName));
}

export interface CommandSpec {
  command: string;
  args: string[];
  cwd: string;
}
