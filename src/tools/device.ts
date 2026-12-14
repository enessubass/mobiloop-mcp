import fs from "node:fs/promises";
import path from "node:path";
import { McpTool, jsonResponse } from "../types.js";
import { ServerConfig } from "../types.js";
import { arraySchema, booleanSchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString
} from "../utils/validation.js";
import { resolveWorkspacePath, resolveWorkspacePathAllowArtifacts } from "../utils/path-guard.js";
import { runCommand, startDetachedCommand } from "../utils/shell.js";
import { writeArtifactBuffer, writeArtifactText } from "../utils/artifacts.js";
import { redactText } from "../utils/redaction.js";

export function deviceTools(): McpTool[] {
  return [
    {
      name: "device.list_devices",
      description: "List Android devices via adb devices -l.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const result = await runCommand(config.adbPath, ["devices", "-l"], {
          cwd: config.workspaceRoot,
          config
        });
        const devices = parseAdbDevices(result.stdout);
        return jsonResponse({ devices, raw: result.stdout.trim() });
      }
    },
    {
      name: "device.start_emulator",
      description:
        "Start an Android emulator by AVD name. Returns after launching or optional boot wait.",
      inputSchema: objectSchema(
        {
          avdName: stringSchema,
          serial: stringSchema,
          waitForBoot: booleanSchema,
          timeoutMs: numberSchema
        },
        ["avdName"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const avdName = requireString(args, "avdName");
        const preferredSerial = optionalString(args, "serial");
        const waitForBoot = optionalBoolean(args, "waitForBoot") ?? false;
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 120_000;
        const existingSerials = waitForBoot
          ? await snapshotOnlineSerials(config)
          : new Set<string>();
        const launch = startDetachedCommand(
          config.emulatorPath,
          ["-avd", avdName, "-no-snapshot-save"],
          {
            cwd: config.workspaceRoot
          }
        );
        let serial = preferredSerial;
        if (waitForBoot) {
          serial = await waitForAndroidBoot(config, timeoutMs, {
            existingSerials,
            preferredSerial
          });
        }
        return jsonResponse({
          avdName,
          waitForBoot,
          serial,
          launch
        });
      }
    },
    {
      name: "device.stop_emulator",
      description: "Stop an Android emulator through adb emu kill.",
      inputSchema: objectSchema({ serial: stringSchema }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const serial = optionalString(args, "serial");
        const adbArgs = serial ? ["-s", serial, "emu", "kill"] : ["emu", "kill"];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true
        });
        return jsonResponse({
          exitCode: result.exitCode,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.install_app",
      description: "Install or replace an APK on an Android device.",
      inputSchema: objectSchema(
        {
          apkPath: stringSchema,
          serial: stringSchema
        },
        ["apkPath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const apkPath = resolveWorkspacePathAllowArtifacts(config, requireString(args, "apkPath"));
        const serial = optionalString(args, "serial");
        const adbArgs = [...serialArgs(serial), "install", "-r", apkPath];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config,
          timeoutMs: 120_000
        });
        return jsonResponse({
          apkPath,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.uninstall_app",
      description: "Uninstall an Android package from a device.",
      inputSchema: objectSchema({ packageName: stringSchema, serial: stringSchema }, [
        "packageName"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const serial = optionalString(args, "serial");
        const result = await runCommand(
          config.adbPath,
          [...serialArgs(serial), "uninstall", packageName],
          {
            cwd: config.workspaceRoot,
            config,
            allowFailure: true
          }
        );
        return jsonResponse({
          packageName,
          serial,
          exitCode: result.exitCode,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.clear_app_data",
      description: "Clear app data for an Android package.",
      inputSchema: objectSchema({ packageName: stringSchema, serial: stringSchema }, [
        "packageName"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const serial = optionalString(args, "serial");
        const result = await runCommand(
          config.adbPath,
          [...serialArgs(serial), "shell", "pm", "clear", packageName],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        return jsonResponse({
          packageName,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.grant_permissions",
      description: "Grant one or more Android runtime permissions to a package.",
      inputSchema: objectSchema(
        {
          packageName: stringSchema,
          permissions: arraySchema(stringSchema),
          serial: stringSchema
        },
        ["packageName", "permissions"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const permissions = (optionalStringArray(args, "permissions") ?? []).map(
          validateAndroidPermission
        );
        const serial = optionalString(args, "serial");
        const results = [];
        for (const permission of permissions) {
          const result = await runCommand(
            config.adbPath,
            [...serialArgs(serial), "shell", "pm", "grant", packageName, permission],
            {
              cwd: config.workspaceRoot,
              config,
              allowFailure: true
            }
          );
          results.push({
            permission,
            exitCode: result.exitCode,
            stdout: result.stdout.trim(),
            stderr: result.stderr.trim()
          });
        }
        return jsonResponse({ packageName, serial, results });
      }
    },
    {
      name: "device.capture_screenshot",
      description: "Capture a PNG screenshot from an Android device into artifacts.",
      inputSchema: objectSchema({
        serial: stringSchema,
        prefix: stringSchema,
        includeImage: booleanSchema
      }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const serial = optionalString(args, "serial");
        const prefix = optionalString(args, "prefix") ?? "adb-screen";
        const includeImage = optionalBoolean(args, "includeImage") ?? false;
        const result = await runCommand(
          config.adbPath,
          [...serialArgs(serial), "exec-out", "screencap", "-p"],
          {
            cwd: config.workspaceRoot,
            config,
            maxOutputBytes: 8 * 1024 * 1024
          }
        );
        const screenshotPath = await writeArtifactBuffer(
          config,
          "screenshots",
          prefix,
          "png",
          result.stdoutBuffer
        );
        const payload = { serial, screenshotPath, bytes: result.stdoutBuffer.length };
        if (includeImage) {
          return {
            content: [
              { type: "text", text: JSON.stringify(payload, null, 2) },
              {
                type: "image",
                data: result.stdoutBuffer.toString("base64"),
                mimeType: "image/png"
              }
            ]
          };
        }
        return jsonResponse(payload);
      }
    },
    {
      name: "device.pull_logs",
      description:
        "Pull Android logcat into artifacts. Optionally filter by package pid when available.",
      inputSchema: objectSchema(
        {
          serial: stringSchema,
          packageName: stringSchema,
          clearAfter: booleanSchema,
          outputPath: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const serial = optionalString(args, "serial");
        const rawPackageName = optionalString(args, "packageName");
        const packageName =
          rawPackageName !== undefined ? validateAndroidPackageName(rawPackageName) : undefined;
        const clearAfter = optionalBoolean(args, "clearAfter") ?? false;
        const pid = packageName ? await pidOf(config, serial, packageName) : undefined;
        const logArgs = [...serialArgs(serial), "logcat", "-d", ...(pid ? ["--pid", pid] : [])];
        const result = await runCommand(config.adbPath, logArgs, {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true,
          maxOutputBytes: config.maxOutputBytes
        });
        let combinedLogs = result.stdout + result.stderr;
        if (packageName) {
          const crashResult = await runCommand(
            config.adbPath,
            [...serialArgs(serial), "logcat", "-b", "crash", "-d"],
            {
              cwd: config.workspaceRoot,
              config,
              allowFailure: true,
              maxOutputBytes: Math.min(config.maxOutputBytes, 262_144)
            }
          );
          const crashText = (crashResult.stdout + crashResult.stderr).trim();
          if (crashText && (pid || !combinedLogs.includes(crashText))) {
            combinedLogs = `${combinedLogs}${combinedLogs.endsWith("\n") || !combinedLogs ? "" : "\n"}--- crash buffer ---\n${crashText}\n`;
          }
        }
        const outputPath = optionalString(args, "outputPath");
        let logPath: string;
        let bytes: number;
        if (outputPath) {
          logPath = resolveWorkspacePath(config, outputPath);
          const contentToWrite = config.redactArtifacts ? redactText(combinedLogs) : combinedLogs;
          await fs.mkdir(path.dirname(logPath), { recursive: true });
          await fs.writeFile(logPath, contentToWrite, "utf8");
          bytes = contentToWrite.length;
        } else {
          logPath = await writeArtifactText(
            config,
            "logs",
            packageName ?? "logcat",
            "log",
            combinedLogs
          );
          bytes = combinedLogs.length;
        }
        if (clearAfter) {
          await runCommand(config.adbPath, [...serialArgs(serial), "logcat", "-c"], {
            cwd: config.workspaceRoot,
            config,
            allowFailure: true
          });
        }
        return jsonResponse({
          serial,
          packageName,
          pid,
          logPath,
          exitCode: result.exitCode,
          bytes
        });
      }
    },
    {
      name: "device.list_avds",
      description: "List available Android Virtual Devices (AVDs) via emulator -list-avds.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const result = await runCommand(config.emulatorPath, ["-list-avds"], {
          cwd: config.workspaceRoot,
          config
        });
        const avds = result.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        return jsonResponse({ avds, raw: result.stdout.trim() });
      }
    },
    {
      name: "device.open_deep_link",
      description: "Open a deep link or URL on an Android device via adb shell am start.",
      inputSchema: objectSchema(
        {
          url: stringSchema,
          packageName: stringSchema,
          serial: stringSchema
        },
        ["url"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const url = validateDeepLinkUrl(requireString(args, "url"));
        const rawPackageName = optionalString(args, "packageName");
        const packageName =
          rawPackageName !== undefined ? validateAndroidPackageName(rawPackageName) : undefined;
        const serial = optionalString(args, "serial");
        const adbArgs = [
          ...serialArgs(serial),
          "shell",
          "am",
          "start",
          "-W",
          "-a",
          "android.intent.action.VIEW",
          "-d",
          `'${url}'`,
          ...(packageName ? [packageName] : [])
        ];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          url,
          packageName,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.reverse_port",
      description: "Reverse-forward a TCP port from an Android device to the host via adb reverse.",
      inputSchema: objectSchema(
        {
          devicePort: numberSchema,
          hostPort: numberSchema,
          serial: stringSchema
        },
        ["devicePort", "hostPort"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const devicePort = requirePort(args, "devicePort");
        const hostPort = requirePort(args, "hostPort");
        const serial = optionalString(args, "serial");
        const adbArgs = [...serialArgs(serial), "reverse", `tcp:${devicePort}`, `tcp:${hostPort}`];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          devicePort,
          hostPort,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.set_location",
      description: "Set the mock GPS location on an Android emulator via adb emu geo fix.",
      inputSchema: objectSchema(
        {
          latitude: numberSchema,
          longitude: numberSchema,
          serial: stringSchema
        },
        ["latitude", "longitude"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const latitude = requireCoordinate(args, "latitude", -90, 90);
        const longitude = requireCoordinate(args, "longitude", -180, 180);
        const serial = optionalString(args, "serial");
        const adbArgs = [
          ...serialArgs(serial),
          "emu",
          "geo",
          "fix",
          String(longitude),
          String(latitude)
        ];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          latitude,
          longitude,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.launch_app",
      description: "Launch an installed Android app via monkey or an explicit activity.",
      inputSchema: objectSchema(
        {
          packageName: stringSchema,
          activity: stringSchema,
          serial: stringSchema
        },
        ["packageName"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const rawActivity = optionalString(args, "activity");
        const activity =
          rawActivity !== undefined ? validateAndroidActivity(rawActivity) : undefined;
        const serial = optionalString(args, "serial");
        const adbArgs = activity
          ? [...serialArgs(serial), "shell", "am", "start", "-n", `${packageName}/${activity}`]
          : [
              ...serialArgs(serial),
              "shell",
              "monkey",
              "-p",
              packageName,
              "-c",
              "android.intent.category.LAUNCHER",
              "1"
            ];
        const result = await runCommand(config.adbPath, adbArgs, {
          cwd: config.workspaceRoot,
          config
        });
        return jsonResponse({
          packageName,
          activity,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    },
    {
      name: "device.stop_app",
      description: "Force-stop a running Android app via adb shell am force-stop.",
      inputSchema: objectSchema(
        {
          packageName: stringSchema,
          serial: stringSchema
        },
        ["packageName"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const serial = optionalString(args, "serial");
        const result = await runCommand(
          config.adbPath,
          [...serialArgs(serial), "shell", "am", "force-stop", packageName],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        return jsonResponse({
          packageName,
          serial,
          stdout: result.stdout.trim(),
          stderr: result.stderr.trim()
        });
      }
    }
  ];
}

function requirePort(args: Record<string, unknown>, key: string): number {
  const value = optionalNumber(args, key);
  if (value === undefined || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${key} must be an integer between 1 and 65535`);
  }
  return value;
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

function validateAndroidPackageName(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(value)) {
    throw new Error(`Invalid packageName: ${value}`);
  }
  return value;
}

function validateAndroidActivity(value: string): string {
  if (value.includes("..") || !/^[A-Za-z0-9_.$/]+$/.test(value)) {
    throw new Error(`Invalid activity: ${value}`);
  }
  return value;
}

function validateAndroidPermission(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(value)) {
    throw new Error(`Invalid permission: ${value}`);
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

function serialArgs(serial?: string): string[] {
  return serial ? ["-s", serial] : [];
}

export function parseAdbDevices(
  raw: string
): Array<{ serial: string; state: string; details: string }> {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) => Boolean(line) && !line.startsWith("*") && !/^list of devices attached$/i.test(line)
    )
    .map((line) => {
      const [serial, state, ...details] = line.split(/\s+/);
      return { serial, state: state ?? "unknown", details: details.join(" ") };
    });
}

async function snapshotOnlineSerials(config: ServerConfig): Promise<Set<string>> {
  const result = await runCommand(config.adbPath, ["devices", "-l"], {
    cwd: config.workspaceRoot,
    config,
    allowFailure: true,
    timeoutMs: 5_000
  });
  return new Set(parseAdbDevices(result.stdout).map((device) => device.serial));
}

async function waitForAndroidBoot(
  config: ServerConfig,
  timeoutMs: number,
  options: { existingSerials: Set<string>; preferredSerial?: string }
): Promise<string> {
  const started = Date.now();
  let targetSerial = options.preferredSerial;
  while (Date.now() - started < timeoutMs) {
    if (!targetSerial) {
      const devicesResult = await runCommand(config.adbPath, ["devices", "-l"], {
        cwd: config.workspaceRoot,
        config,
        allowFailure: true,
        timeoutMs: 5_000
      });
      const devices = parseAdbDevices(devicesResult.stdout);
      const online = devices.filter((device) => device.state === "device");
      const newEmulator = online.find(
        (device) =>
          !options.existingSerials.has(device.serial) && device.serial.startsWith("emulator-")
      );
      const newDevice =
        newEmulator ?? online.find((device) => !options.existingSerials.has(device.serial));
      if (newDevice) {
        targetSerial = newDevice.serial;
      } else if (options.existingSerials.size === 0 && online.length === 1) {
        targetSerial = online[0].serial;
      }
    }
    if (targetSerial) {
      const result = await runCommand(
        config.adbPath,
        ["-s", targetSerial, "shell", "getprop", "sys.boot_completed"],
        {
          cwd: config.workspaceRoot,
          config,
          allowFailure: true,
          timeoutMs: 5_000
        }
      );
      if (result.stdout.trim() === "1") return targetSerial;
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("Timed out waiting for Android boot");
}

async function pidOf(
  config: ServerConfig,
  serial: string | undefined,
  packageName: string
): Promise<string | undefined> {
  const result = await runCommand(
    config.adbPath,
    [...serialArgs(serial), "shell", "pidof", packageName],
    {
      cwd: config.workspaceRoot,
      config,
      allowFailure: true
    }
  );
  if (result.exitCode !== 0) return undefined;
  const pid = result.stdout.trim().split(/\s+/)[0];
  return pid && /^\d+$/.test(pid) ? pid : undefined;
}
