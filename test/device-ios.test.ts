import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { deviceTools } from "../src/tools/device.js";
import { iosTools } from "../src/tools/ios.js";
import { createTestConfig } from "./helpers.js";

async function writeMockExecutable(dir: string, name: string, scriptBody: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
  await fs.chmod(filePath, 0o755);
  return filePath;
}

async function createArgRecorder(
  binDir: string,
  name: string,
  extraCode = ""
): Promise<{ binPath: string; readCalls: () => Promise<string[][]> }> {
  const logFile = path.join(binDir, `${name}.calls.jsonl`);
  const binPath = await writeMockExecutable(
    binDir,
    name,
    `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
${extraCode}
`
  );
  return {
    binPath,
    async readCalls() {
      const text = await fs.readFile(logFile, "utf8").catch(() => "");
      return text
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    }
  };
}

test("Android device parity tools execute expected emulator and adb commands with validation", async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-mock-android-"));
  try {
    const emulator = await createArgRecorder(
      binDir,
      "emulator",
      `process.stdout.write("Pixel_8_API_35\\nMedium_Phone_API_34\\n");`
    );
    const adb = await createArgRecorder(binDir, "adb", `process.stdout.write("OK\\n");`);
    const config = await createTestConfig({
      adbPath: adb.binPath,
      emulatorPath: emulator.binPath
    });
    const tools = new Map(deviceTools().map((tool) => [tool.name, tool]));

    // device.list_avds
    const avdsRes = await tools.get("device.list_avds")!.handler({}, { config });
    const avdsJson = JSON.parse((avdsRes.content[0] as { text: string }).text);
    assert.deepEqual(avdsJson.avds, ["Pixel_8_API_35", "Medium_Phone_API_34"]);
    assert.deepEqual(await emulator.readCalls(), [["-list-avds"]]);

    // device.open_deep_link (with and without packageName)
    await tools.get("device.open_deep_link")!.handler(
      {
        url: "myapp://checkout?item=42&source=push",
        packageName: "com.demo.app",
        serial: "emulator-5554"
      },
      { config }
    );
    await tools
      .get("device.open_deep_link")!
      .handler({ url: "https://example.com/open" }, { config });
    await assert.rejects(
      tools.get("device.open_deep_link")!.handler({ url: "myapp://bad;rm -rf /" }, { config }),
      /disallowed shell|whitespace|control/i
    );

    // device.reverse_port
    await tools
      .get("device.reverse_port")!
      .handler({ devicePort: 8081, hostPort: 8081, serial: "emulator-5554" }, { config });
    await assert.rejects(
      tools.get("device.reverse_port")!.handler({ devicePort: 0, hostPort: 8081 }, { config }),
      /between 1 and 65535/
    );
    await assert.rejects(
      tools.get("device.reverse_port")!.handler({ devicePort: 8081, hostPort: 70000 }, { config }),
      /between 1 and 65535/
    );

    // device.set_location (emu geo fix takes longitude then latitude)
    await tools
      .get("device.set_location")!
      .handler({ latitude: 41.0082, longitude: 28.9784, serial: "emulator-5554" }, { config });
    await assert.rejects(
      tools.get("device.set_location")!.handler({ latitude: 95, longitude: 28.9 }, { config }),
      /between -90 and 90/
    );
    await assert.rejects(
      tools.get("device.set_location")!.handler({ latitude: 41, longitude: -181 }, { config }),
      /between -180 and 180/
    );

    // device.launch_app (monkey fallback + explicit activity)
    await tools
      .get("device.launch_app")!
      .handler({ packageName: "com.demo.app", serial: "emulator-5554" }, { config });
    await tools
      .get("device.launch_app")!
      .handler(
        { packageName: "com.demo.app", activity: ".MainActivity", serial: "emulator-5554" },
        { config }
      );

    // device.stop_app
    await tools
      .get("device.stop_app")!
      .handler({ packageName: "com.demo.app", serial: "emulator-5554" }, { config });

    assert.deepEqual(await adb.readCalls(), [
      [
        "-s",
        "emulator-5554",
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        "myapp://checkout?item=42&source=push",
        "com.demo.app"
      ],
      [
        "shell",
        "am",
        "start",
        "-W",
        "-a",
        "android.intent.action.VIEW",
        "-d",
        "https://example.com/open"
      ],
      ["-s", "emulator-5554", "reverse", "tcp:8081", "tcp:8081"],
      ["-s", "emulator-5554", "emu", "geo", "fix", "28.9784", "41.0082"],
      [
        "-s",
        "emulator-5554",
        "shell",
        "monkey",
        "-p",
        "com.demo.app",
        "-c",
        "android.intent.category.LAUNCHER",
        "1"
      ],
      ["-s", "emulator-5554", "shell", "am", "start", "-n", "com.demo.app/.MainActivity"],
      ["-s", "emulator-5554", "shell", "am", "force-stop", "com.demo.app"]
    ]);
  } finally {
    await fs.rm(binDir, { recursive: true, force: true });
  }
});

test("iOS simulator parity and physical devicectl tools invoke xcrun properly", async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-mock-ios-"));
  const tempPathsFile = path.join(binDir, "json-output-paths.txt");
  try {
    const devicectlFixture = {
      result: {
        devices: [
          {
            identifier: "CORE-DEV-UUID-1",
            deviceProperties: {
              name: "QA iPhone 15 Pro",
              osVersionNumber: "18.1"
            },
            hardwareProperties: {
              marketingName: "iPhone 15 Pro",
              udid: "00008130-001A2B3C4D5E001E"
            },
            connectionProperties: {
              tunnelState: "connected",
              pairingState: "paired"
            }
          }
        ]
      }
    };

    const xcrun = await createArgRecorder(
      binDir,
      "xcrun",
      `
if (args[0] === "devicectl" && args[1] === "list") {
  const outIdx = args.indexOf("--json-output");
  if (outIdx !== -1 && args[outIdx + 1]) {
    fs.writeFileSync(args[outIdx + 1], ${JSON.stringify(JSON.stringify(devicectlFixture))});
    fs.appendFileSync(${JSON.stringify(tempPathsFile)}, args[outIdx + 1] + "\\n");
  }
}
process.stdout.write("OK\\n");
`
    );

    const config = await createTestConfig({ xcrunPath: xcrun.binPath });
    const appDir = path.join(config.workspaceRoot, "build", "Demo.app");
    await fs.mkdir(appDir, { recursive: true });
    const tools = new Map(iosTools().map((tool) => [tool.name, tool]));

    // ios.open_url
    await tools
      .get("ios.open_url")!
      .handler({ udid: "SIM-UDID-1", url: "myapp://profile/1" }, { config });
    await tools.get("ios.open_url")!.handler({ url: "https://example.com" }, { config });

    // ios.set_privacy
    await tools
      .get("ios.set_privacy")!
      .handler(
        { udid: "SIM-UDID-1", action: "grant", service: "location", bundleId: "com.demo.ios" },
        { config }
      );
    await tools
      .get("ios.set_privacy")!
      .handler({ udid: "SIM-UDID-1", action: "reset", service: "photos" }, { config });

    // ios.set_location
    await tools
      .get("ios.set_location")!
      .handler({ udid: "SIM-UDID-1", latitude: 41.0082, longitude: 28.9784 }, { config });
    await assert.rejects(
      tools
        .get("ios.set_location")!
        .handler({ udid: "SIM-UDID-1", latitude: -91, longitude: 0 }, { config }),
      /between -90 and 90/
    );

    // ios.erase_simulator
    await tools.get("ios.erase_simulator")!.handler({ udid: "SIM-UDID-1" }, { config });
    await assert.rejects(
      tools.get("ios.erase_simulator")!.handler({}, { config }),
      /Missing required string: udid/
    );

    // ios.list_physical_devices (and verify temp JSON is cleaned up)
    const physRes = await tools.get("ios.list_physical_devices")!.handler({}, { config });
    const physJson = JSON.parse((physRes.content[0] as { text: string }).text);
    assert.equal(physJson.available, true);
    assert.deepEqual(physJson.devices, [
      {
        identifier: "CORE-DEV-UUID-1",
        name: "QA iPhone 15 Pro",
        model: "iPhone 15 Pro",
        osVersion: "18.1",
        connectionState: "connected",
        udid: "00008130-001A2B3C4D5E001E"
      }
    ]);
    const writtenTempPath = (await fs.readFile(tempPathsFile, "utf8")).trim();
    await assert.rejects(fs.access(writtenTempPath));

    // ios.install_physical_device_app (valid workspace path + rejects path escape)
    await tools
      .get("ios.install_physical_device_app")!
      .handler({ deviceId: "CORE-DEV-UUID-1", appPath: "build/Demo.app" }, { config });
    await assert.rejects(
      tools
        .get("ios.install_physical_device_app")!
        .handler({ deviceId: "CORE-DEV-UUID-1", appPath: "/etc/passwd" }, { config }),
      /escapes|outside|workspace/i
    );

    // ios.launch_physical_device_app
    await tools
      .get("ios.launch_physical_device_app")!
      .handler({ deviceId: "CORE-DEV-UUID-1", bundleId: "com.demo.ios" }, { config });

    const calls = await xcrun.readCalls();
    assert.deepEqual(calls.slice(0, 6), [
      ["simctl", "openurl", "SIM-UDID-1", "myapp://profile/1"],
      ["simctl", "openurl", "booted", "https://example.com"],
      ["simctl", "privacy", "SIM-UDID-1", "grant", "location", "com.demo.ios"],
      ["simctl", "privacy", "SIM-UDID-1", "reset", "photos"],
      ["simctl", "location", "SIM-UDID-1", "set", "41.0082,28.9784"],
      ["simctl", "erase", "SIM-UDID-1"]
    ]);
    assert.equal(calls[6][0], "devicectl");
    assert.equal(calls[6][1], "list");
    assert.equal(calls[6][2], "devices");
    assert.equal(calls[6][3], "--json-output");
    assert.deepEqual(calls.slice(7), [
      ["devicectl", "device", "install", "app", "--device", "CORE-DEV-UUID-1", appDir],
      ["devicectl", "device", "process", "launch", "--device", "CORE-DEV-UUID-1", "com.demo.ios"]
    ]);
  } finally {
    await fs.rm(binDir, { recursive: true, force: true });
  }
});

test("ios.list_physical_devices returns structured unavailable info when devicectl fails", async () => {
  const binDir = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-mock-ios-fail-"));
  try {
    const failingXcrun = await writeMockExecutable(
      binDir,
      "xcrun",
      `process.stderr.write("xcrun: error: unable to find utility \\"devicectl\\"\\n"); process.exit(72);`
    );
    const config = await createTestConfig({ xcrunPath: failingXcrun });
    const tool = iosTools().find((entry) => entry.name === "ios.list_physical_devices")!;
    const res = await tool.handler({}, { config });
    const json = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(json.available, false);
    assert.deepEqual(json.devices, []);
    assert.equal(json.exitCode, 72);
    assert.match(json.stderr, /devicectl/);
  } finally {
    await fs.rm(binDir, { recursive: true, force: true });
  }
});
