import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpTool, jsonResponse } from "../types.js";
import { booleanSchema, enumSchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalObject,
  optionalString,
  optionalStringArray,
  requireString,
  stringEnum
} from "../utils/validation.js";
import { resolveWorkspacePath, resolveWorkspacePathAllowArtifacts } from "../utils/path-guard.js";
import { runCommand } from "../utils/shell.js";
import { artifactPath, ensureArtifactsDir, writeArtifactText } from "../utils/artifacts.js";

export function iosTools(): McpTool[] {
  return [
    {
      name: "ios.list_simulators",
      description: "List available iOS simulators via xcrun simctl.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const result = await runCommand(
          config.xcrunPath,
          ["simctl", "list", "devices", "available", "-j"],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        return jsonResponse(JSON.parse(result.stdout));
      }
    },
    {
      name: "ios.boot_simulator",
      description: "Boot an iOS simulator and optionally wait until boot completes.",
      inputSchema: objectSchema(
        {
          device: stringSchema,
          waitForBoot: booleanSchema,
          timeoutMs: numberSchema
        },
        ["device"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const device = requireString(args, "device");
        const waitForBoot = optionalBoolean(args, "waitForBoot") ?? true;
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 120_000;
        const boot = await runCommand(config.xcrunPath, ["simctl", "boot", device], {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true
        });
        let bootstatus;
        if (waitForBoot) {
          bootstatus = await runCommand(config.xcrunPath, ["simctl", "bootstatus", device, "-b"], {
            cwd: config.workspaceRoot,
            config,
            timeoutMs
          });
        }
        return jsonResponse({
          device,
          bootExitCode: boot.exitCode,
          bootStdout: boot.stdout.trim(),
          bootStderr: boot.stderr.trim(),
          bootstatus: bootstatus
            ? { stdout: bootstatus.stdout.trim(), stderr: bootstatus.stderr.trim() }
            : undefined
        });
      }
    },
    {
      name: "ios.shutdown_simulator",
      description: "Shutdown an iOS simulator.",
      inputSchema: objectSchema({ device: stringSchema }, ["device"]),
      async handler(input, { config }) {
        const args = asObject(input);
        const device = requireString(args, "device");
        const result = await runCommand(config.xcrunPath, ["simctl", "shutdown", device], {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true
        });
        return jsonResponse({
          device,
          exitCode: result.exitCode,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.build_app",
      description: "Build an iOS simulator app with xcodebuild into MCP artifacts.",
      inputSchema: objectSchema(
        {
          workspace: stringSchema,
          project: stringSchema,
          scheme: stringSchema,
          configuration: stringSchema,
          sdk: stringSchema,
          destination: stringSchema,
          derivedDataPath: stringSchema,
          buildSettings: { type: "object", additionalProperties: true },
          xcodebuildArgs: { type: "array", items: stringSchema }
        },
        ["scheme"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const scheme = requireString(args, "scheme");
        const workspace = optionalString(args, "workspace");
        const project = optionalString(args, "project");
        if (!workspace && !project) {
          throw new Error("workspace or project is required");
        }
        const configuration = optionalString(args, "configuration") ?? "Debug";
        const sdk = optionalString(args, "sdk") ?? "iphonesimulator";
        const defaultDestination =
          sdk === "iphoneos" ? "generic/platform=iOS" : "generic/platform=iOS Simulator";
        const destination = optionalString(args, "destination") ?? defaultDestination;
        const buildSettings = optionalObject(args, "buildSettings") ?? {};
        const xcodebuildArgs = optionalStringArray(args, "xcodebuildArgs") ?? [];
        const derivedDataPath = optionalString(args, "derivedDataPath")
          ? resolveWorkspacePathAllowArtifacts(config, optionalString(args, "derivedDataPath")!)
          : path.join(await ensureArtifactsDir(config, "ios-derived-data"), scheme);
        const buildArgs = [
          ...(workspace ? ["-workspace", resolveWorkspacePath(config, workspace)] : []),
          ...(project ? ["-project", resolveWorkspacePath(config, project)] : []),
          "-scheme",
          scheme,
          "-configuration",
          configuration,
          "-sdk",
          sdk,
          "-destination",
          destination,
          "-derivedDataPath",
          derivedDataPath,
          ...xcodebuildArgs,
          ...xcodeBuildSettingArgs(buildSettings),
          "build"
        ];
        const result = await runCommand(config.xcodebuildPath, buildArgs, {
          cwd: config.workspaceRoot,
          config,
          timeoutMs: 45 * 60_000,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "build",
          "ios-build",
          "log",
          result.stdout + result.stderr
        );
        if (result.exitCode !== 0) {
          throw new Error(
            [
              `iOS build failed with exit code ${result.exitCode}.`,
              `Build log: ${logPath}`,
              buildFailureSummary(result.stdout + result.stderr)
            ]
              .filter(Boolean)
              .join("\n")
          );
        }
        const appPaths = await findAppBundles(derivedDataPath, scheme);
        return jsonResponse({
          scheme,
          configuration,
          sdk,
          destination,
          derivedDataPath,
          buildSettings,
          xcodebuildArgs,
          appPaths,
          logPath
        });
      }
    },
    {
      name: "ios.install_app",
      description: "Install an .app bundle on an iOS simulator.",
      inputSchema: objectSchema(
        {
          device: stringSchema,
          appPath: stringSchema
        },
        ["appPath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const device = optionalString(args, "device") ?? "booted";
        const appPath = resolveWorkspacePathAllowArtifacts(config, requireString(args, "appPath"));
        const result = await runCommand(config.xcrunPath, ["simctl", "install", device, appPath], {
          cwd: config.workspaceRoot,
          config,
          timeoutMs: 120_000
        });
        return jsonResponse({
          device,
          appPath,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.launch_app",
      description: "Launch an installed iOS simulator app by bundle id.",
      inputSchema: objectSchema(
        {
          device: stringSchema,
          bundleId: stringSchema,
          terminateRunning: booleanSchema
        },
        ["bundleId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const device = optionalString(args, "device") ?? "booted";
        const bundleId = requireString(args, "bundleId");
        if (optionalBoolean(args, "terminateRunning") ?? true) {
          await runCommand(config.xcrunPath, ["simctl", "terminate", device, bundleId], {
            cwd: config.workspaceRoot,
            config,
            allowFailure: true
          });
        }
        const result = await runCommand(config.xcrunPath, ["simctl", "launch", device, bundleId], {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          device,
          bundleId,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.capture_screenshot",
      description: "Capture an iOS simulator screenshot into artifacts.",
      inputSchema: objectSchema({
        device: stringSchema,
        prefix: stringSchema,
        includeImage: booleanSchema
      }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const device = optionalString(args, "device") ?? "booted";
        const prefix = optionalString(args, "prefix") ?? "ios-screen";
        const includeImage = optionalBoolean(args, "includeImage") ?? false;
        const screenshotPath = artifactPath(config, "screenshots", prefix, "png");
        await fs.mkdir(path.dirname(screenshotPath), { recursive: true });
        await runCommand(config.xcrunPath, ["simctl", "io", device, "screenshot", screenshotPath], {
          cwd: config.workspaceRoot,
          config
        });
        const payload = { device, screenshotPath };
        if (includeImage) {
          const imageBytes = await fs.readFile(screenshotPath);
          return {
            content: [
              { type: "text", text: JSON.stringify(payload, null, 2) },
              { type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" }
            ]
          };
        }
        return jsonResponse(payload);
      }
    },
    {
      name: "ios.collect_logs",
      description: "Collect recent simulator logs into artifacts.",
      inputSchema: objectSchema(
        {
          device: stringSchema,
          last: stringSchema,
          predicate: stringSchema,
          prefix: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const device = optionalString(args, "device") ?? "booted";
        const last = optionalString(args, "last") ?? "5m";
        const predicate = optionalString(args, "predicate");
        const prefix = optionalString(args, "prefix") ?? "ios-sim-log";
        const simctlArgs = [
          "simctl",
          "spawn",
          device,
          "log",
          "show",
          "--style",
          "compact",
          "--last",
          last,
          ...(predicate ? ["--predicate", predicate] : [])
        ];
        const result = await runCommand(config.xcrunPath, simctlArgs, {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true
        });
        const logPath = await writeArtifactText(
          config,
          "logs",
          prefix,
          "log",
          result.stdout + result.stderr
        );
        return jsonResponse({ device, last, predicate, logPath, exitCode: result.exitCode });
      }
    },
    {
      name: "ios.open_url",
      description: "Open a URL or deep link in an iOS simulator via xcrun simctl openurl.",
      inputSchema: objectSchema(
        {
          udid: stringSchema,
          url: stringSchema
        },
        ["url"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const udid = optionalString(args, "udid") ?? "booted";
        const url = validateDeepLinkUrl(requireString(args, "url"));
        const result = await runCommand(config.xcrunPath, ["simctl", "openurl", udid, url], {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          udid,
          url,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.set_privacy",
      description:
        "Grant, revoke, or reset iOS simulator privacy permissions via xcrun simctl privacy.",
      inputSchema: objectSchema(
        {
          udid: stringSchema,
          action: enumSchema(["grant", "revoke", "reset"]),
          service: stringSchema,
          bundleId: stringSchema
        },
        ["action", "service"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const udid = optionalString(args, "udid") ?? "booted";
        const action = stringEnum(args, "action", ["grant", "revoke", "reset"] as const);
        const service = requireString(args, "service");
        const bundleId = optionalString(args, "bundleId");
        const simctlArgs = [
          "simctl",
          "privacy",
          udid,
          action,
          service,
          ...(bundleId ? [bundleId] : [])
        ];
        const result = await runCommand(config.xcrunPath, simctlArgs, {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          udid,
          action,
          service,
          bundleId,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.set_location",
      description: "Set simulated GPS coordinates on an iOS simulator via xcrun simctl location.",
      inputSchema: objectSchema(
        {
          udid: stringSchema,
          latitude: numberSchema,
          longitude: numberSchema
        },
        ["latitude", "longitude"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const udid = optionalString(args, "udid") ?? "booted";
        const latitude = requireCoordinate(args, "latitude", -90, 90);
        const longitude = requireCoordinate(args, "longitude", -180, 180);
        const result = await runCommand(
          config.xcrunPath,
          ["simctl", "location", udid, "set", `${latitude},${longitude}`],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        return jsonResponse({
          udid,
          latitude,
          longitude,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.erase_simulator",
      description: "Erase all content and settings from an iOS simulator via xcrun simctl erase.",
      inputSchema: objectSchema({ udid: stringSchema }, ["udid"]),
      async handler(input, { config }) {
        const args = asObject(input);
        const udid = requireString(args, "udid");
        const result = await runCommand(config.xcrunPath, ["simctl", "erase", udid], {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          udid,
          erased: true,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.list_physical_devices",
      description: "List connected real physical iOS devices via xcrun devicectl.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-devicectl-"));
        const tempJson = path.join(tempDir, "devices.json");
        try {
          let result;
          try {
            result = await runCommand(
              config.xcrunPath,
              ["devicectl", "list", "devices", "--json-output", tempJson],
              {
                cwd: config.workspaceRoot,
                config,
                allowFailure: true
              }
            );
          } catch (error) {
            return jsonResponse({
              available: false,
              devices: [],
              error: error instanceof Error ? error.message : String(error),
              hint: "xcrun devicectl requires macOS with Xcode 15+."
            });
          }
          if (result.exitCode !== 0) {
            return jsonResponse({
              available: false,
              devices: [],
              exitCode: result.exitCode,
              stderr: result.stderr.trim(),
              stdout: result.stdout.trim(),
              hint: "xcrun devicectl requires macOS with Xcode 15+."
            });
          }
          let rawJson: string;
          try {
            rawJson = await fs.readFile(tempJson, "utf8");
          } catch (error) {
            return jsonResponse({
              available: false,
              devices: [],
              error: error instanceof Error ? error.message : String(error),
              hint: "devicectl did not write JSON output."
            });
          }
          const parsed = JSON.parse(rawJson) as unknown;
          const devices = parseDevicectlDevices(parsed);
          return jsonResponse({ available: true, devices });
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    },
    {
      name: "ios.install_physical_device_app",
      description:
        "Install an .app or .ipa bundle onto a connected physical iOS device via xcrun devicectl.",
      inputSchema: objectSchema(
        {
          deviceId: stringSchema,
          appPath: stringSchema
        },
        ["deviceId", "appPath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const deviceId = requireString(args, "deviceId");
        const appPath = resolveWorkspacePathAllowArtifacts(config, requireString(args, "appPath"));
        const result = await runCommand(
          config.xcrunPath,
          ["devicectl", "device", "install", "app", "--device", deviceId, appPath],
          {
            cwd: config.workspaceRoot,
            config,
            timeoutMs: 180_000
          }
        );
        return jsonResponse({
          deviceId,
          appPath,
          installed: true,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "ios.launch_physical_device_app",
      description: "Launch an installed app on a physical iOS device via xcrun devicectl.",
      inputSchema: objectSchema(
        {
          deviceId: stringSchema,
          bundleId: stringSchema
        },
        ["deviceId", "bundleId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const deviceId = requireString(args, "deviceId");
        const bundleId = requireString(args, "bundleId");
        const result = await runCommand(
          config.xcrunPath,
          ["devicectl", "device", "process", "launch", "--device", deviceId, bundleId],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        return jsonResponse({
          deviceId,
          bundleId,
          launched: true,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    }
  ];
}

interface PhysicalIosDevice {
  identifier: string;
  name: string;
  model: string;
  osVersion: string;
  connectionState: string;
  udid: string;
}

function parseDevicectlDevices(payload: unknown): PhysicalIosDevice[] {
  if (!payload || typeof payload !== "object") return [];
  const root = payload as Record<string, unknown>;
  const result =
    root.result && typeof root.result === "object"
      ? (root.result as Record<string, unknown>)
      : root;
  const rawDevices = Array.isArray(result.devices) ? result.devices : [];
  return rawDevices
    .filter((entry): entry is Record<string, unknown> =>
      Boolean(entry && typeof entry === "object")
    )
    .map((entry) => {
      const deviceProps = asRecord(entry.deviceProperties);
      const hardwareProps = asRecord(entry.hardwareProperties);
      const connectionProps = asRecord(entry.connectionProperties);
      const identifier = firstString(entry.identifier, hardwareProps.udid, entry.udid) ?? "";
      const name = firstString(deviceProps.name, entry.name) ?? "Unknown iOS Device";
      const model =
        firstString(
          hardwareProps.marketingName,
          hardwareProps.productType,
          hardwareProps.deviceType,
          entry.model
        ) ?? "unknown";
      const osVersion = firstString(deviceProps.osVersionNumber, entry.osVersion) ?? "unknown";
      const connectionState =
        firstString(
          connectionProps.tunnelState,
          connectionProps.pairingState,
          entry.connectionState
        ) ?? "unknown";
      const udid = firstString(hardwareProps.udid, entry.udid, identifier) ?? "";
      return { identifier, name, model, osVersion, connectionState, udid };
    });
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function requireCoordinate(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number
): number {
  const value = optionalNumber(args, key);
  if (value === undefined || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`${key} must be a finite number between ${min} and ${max}`);
  }
  return value;
}

function validateDeepLinkUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed !== url) {
    throw new Error("url must be a non-empty string without leading or trailing whitespace");
  }
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      throw new Error("url must not contain whitespace or control characters");
    }
  }
  if (/\s/.test(url)) {
    throw new Error("url must not contain whitespace or control characters");
  }
  if (/[`$;|<>\\'"()]/.test(url)) {
    throw new Error("url contains disallowed shell characters");
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/.test(url)) {
    throw new Error("url must start with a valid scheme such as https:// or myapp://");
  }
  try {
    new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  return url;
}

async function findAppBundles(derivedDataPath: string, scheme: string): Promise<string[]> {
  const productsRoot = path.join(derivedDataPath, "Build", "Products");
  const output: string[] = [];
  await walk(productsRoot).catch(() => undefined);
  return output.sort((left, right) => score(right) - score(left));

  async function walk(dir: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory() && entry.name.endsWith(".app")) {
        output.push(child);
      } else if (entry.isDirectory()) {
        await walk(child);
      }
    }
  }

  function score(appPath: string): number {
    const name = path.basename(appPath);
    if (name === `${scheme}.app`) return 3;
    if (/test/i.test(name)) return 0;
    return 1;
  }
}

function buildFailureSummary(output: string): string {
  const lines = output
    .split(/\r?\n/)
    .filter((line) =>
      /BUILD FAILED|error:|ld:|linking in object file|Failed to find matching arch|CocoaPods|pod install|No such module/i.test(
        line
      )
    )
    .slice(-20);
  return lines.length > 0 ? `Summary:\n${lines.join("\n")}` : "";
}

function xcodeBuildSettingArgs(settings: Record<string, unknown>): string[] {
  return Object.entries(settings).map(([key, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_.$\-[\]*]*$/.test(key)) {
      throw new Error(`Invalid xcodebuild setting key: ${key}`);
    }
    if (!["string", "number", "boolean"].includes(typeof value)) {
      throw new Error(`xcodebuild setting ${key} must be a string, number, or boolean`);
    }
    return `${key}=${String(value)}`;
  });
}
