import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import {
  aabCommand,
  buildTools,
  dependencyCommand,
  detectProject,
  findAabs,
  findApks,
  findFlutterIosSimulatorApps
} from "../src/tools/build.js";
import { createTestConfig } from "./helpers.js";

function parseJson(response: {
  content: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n")) as Record<
    string,
    unknown
  >;
}

test("build.detect_project detects Expo, React Native (pnpm/yarn/bun), Native iOS, Flutter, and Native Android", async () => {
  const detectTool = buildTools().find((tool) => tool.name === "build.detect_project")!;

  // Expo via package.json + pnpm-lock.yaml
  const expoConfig = await createTestConfig();
  await fs.writeFile(
    path.join(expoConfig.workspaceRoot, "package.json"),
    JSON.stringify({ dependencies: { expo: "~52.0.0", "react-native": "0.76.0" } }),
    "utf8"
  );
  await fs.writeFile(
    path.join(expoConfig.workspaceRoot, "pnpm-lock.yaml"),
    "lockfileVersion: 9\n",
    "utf8"
  );
  const expoResult = parseJson(await detectTool.handler({}, { config: expoConfig }));
  assert.equal(expoResult.kind, "expo");
  assert.equal(expoResult.packageManager, "pnpm");

  // Expo via app.json only
  const expoAppJsonConfig = await createTestConfig();
  await fs.writeFile(
    path.join(expoAppJsonConfig.workspaceRoot, "app.json"),
    JSON.stringify({ expo: { name: "Demo", slug: "demo" } }),
    "utf8"
  );
  const expoAppJsonResult = parseJson(await detectTool.handler({}, { config: expoAppJsonConfig }));
  assert.equal(expoAppJsonResult.kind, "expo");
  assert.equal(expoAppJsonResult.packageManager, "npm");

  // React Native with yarn.lock
  const rnYarnConfig = await createTestConfig();
  await fs.writeFile(
    path.join(rnYarnConfig.workspaceRoot, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.0" } }),
    "utf8"
  );
  await fs.writeFile(
    path.join(rnYarnConfig.workspaceRoot, "yarn.lock"),
    "# yarn lockfile v1\n",
    "utf8"
  );
  const rnYarnResult = parseJson(await detectTool.handler({}, { config: rnYarnConfig }));
  assert.equal(rnYarnResult.kind, "react-native");
  assert.equal(rnYarnResult.packageManager, "yarn");

  // React Native with bun.lock
  const rnBunConfig = await createTestConfig();
  await fs.writeFile(
    path.join(rnBunConfig.workspaceRoot, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.0" } }),
    "utf8"
  );
  await fs.writeFile(path.join(rnBunConfig.workspaceRoot, "bun.lock"), "{}\n", "utf8");
  const rnBunResult = parseJson(await detectTool.handler({}, { config: rnBunConfig }));
  assert.equal(rnBunResult.kind, "react-native");
  assert.equal(rnBunResult.packageManager, "bun");

  // Native iOS (.xcodeproj)
  const iosConfig = await createTestConfig();
  await fs.mkdir(path.join(iosConfig.workspaceRoot, "MyApp.xcodeproj"), { recursive: true });
  const iosResult = parseJson(await detectTool.handler({}, { config: iosConfig }));
  assert.equal(iosResult.kind, "ios");

  // Flutter
  const flutterConfig = await createTestConfig();
  await fs.writeFile(
    path.join(flutterConfig.workspaceRoot, "pubspec.yaml"),
    "name: demo\n",
    "utf8"
  );
  const flutterResult = parseJson(await detectTool.handler({}, { config: flutterConfig }));
  assert.equal(flutterResult.kind, "flutter");

  // Native Android
  const androidConfig = await createTestConfig();
  await fs.writeFile(
    path.join(androidConfig.workspaceRoot, "build.gradle.kts"),
    "plugins {}\n",
    "utf8"
  );
  const androidResult = parseJson(await detectTool.handler({}, { config: androidConfig }));
  assert.equal(androidResult.kind, "android");
});

test("build.detect_project supports monorepo projectDir and rejects workspace escape", async () => {
  const config = await createTestConfig();
  const mobileSubdir = path.join(config.workspaceRoot, "apps", "mobile");
  await fs.mkdir(mobileSubdir, { recursive: true });
  await fs.writeFile(
    path.join(config.workspaceRoot, "pnpm-lock.yaml"),
    "lockfileVersion: 9\n",
    "utf8"
  );
  await fs.writeFile(
    path.join(mobileSubdir, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.0" } }),
    "utf8"
  );

  const detectTool = buildTools().find((tool) => tool.name === "build.detect_project")!;
  const detected = parseJson(await detectTool.handler({ projectDir: "apps/mobile" }, { config }));
  assert.equal(detected.kind, "react-native");
  assert.equal(detected.packageManager, "pnpm");
  assert.equal(detected.projectDir, mobileSubdir);

  await assert.rejects(
    () => detectTool.handler({ projectDir: "../outside" }, { config }),
    /escapes workspaceRoot/
  );
});

test("dependencyCommand and aabCommand generate expected native Android, Flutter, and JS commands", async () => {
  const config = await createTestConfig();
  await fs.writeFile(path.join(config.workspaceRoot, "gradlew"), "#!/bin/sh\nexit 0\n", {
    mode: 0o755
  });

  const androidDeps = dependencyCommand(config.workspaceRoot, "android");
  assert.deepEqual(androidDeps.args, ["dependencies", "--configuration", "debugRuntimeClasspath"]);

  const pnpmDeps = dependencyCommand(config.workspaceRoot, "expo", "pnpm");
  assert.equal(pnpmDeps.command, "pnpm");
  assert.deepEqual(pnpmDeps.args, ["install"]);

  const flutterAab = aabCommand(config.workspaceRoot, "flutter", "release", "staging");
  assert.equal(flutterAab.command, "flutter");
  assert.deepEqual(flutterAab.args, ["build", "appbundle", "--release", "--flavor", "staging"]);

  const androidAab = aabCommand(config.workspaceRoot, "android", "release", "prod");
  assert.deepEqual(androidAab.args, ["bundleProdRelease"]);

  const rnDebugAab = aabCommand(config.workspaceRoot, "react-native", "debug");
  assert.equal(rnDebugAab.cwd, path.join(config.workspaceRoot, "android"));
  assert.deepEqual(rnDebugAab.args, ["bundleDebug"]);
});

test("findApks, findAabs, and findFlutterIosSimulatorApps discover flavor and simulator artifacts", async () => {
  const config = await createTestConfig();
  const root = config.workspaceRoot;

  // Flavored APK files
  const stagingApk = path.join(
    root,
    "app",
    "build",
    "outputs",
    "apk",
    "staging",
    "debug",
    "app-staging-debug.apk"
  );
  const prodApk = path.join(
    root,
    "app",
    "build",
    "outputs",
    "apk",
    "prod",
    "debug",
    "app-prod-debug.apk"
  );
  await fs.mkdir(path.dirname(stagingApk), { recursive: true });
  await fs.mkdir(path.dirname(prodApk), { recursive: true });
  await fs.writeFile(stagingApk, "apk");
  await fs.writeFile(prodApk, "apk");

  const foundStagingApks = await findApks(root, "android", "debug", "staging");
  assert.deepEqual(foundStagingApks, [stagingApk]);

  // Flavored AAB files
  const prodAab = path.join(
    root,
    "app",
    "build",
    "outputs",
    "bundle",
    "prodRelease",
    "app-prod-release.aab"
  );
  const devAab = path.join(
    root,
    "app",
    "build",
    "outputs",
    "bundle",
    "devDebug",
    "app-dev-debug.aab"
  );
  await fs.mkdir(path.dirname(prodAab), { recursive: true });
  await fs.mkdir(path.dirname(devAab), { recursive: true });
  await fs.writeFile(prodAab, "aab");
  await fs.writeFile(devAab, "aab");

  const foundProdAabs = await findAabs(root, "android", "release", "prod");
  assert.deepEqual(foundProdAabs, [prodAab]);

  // Flutter iOS simulator .app bundle
  const runnerApp = path.join(root, "build", "ios", "iphonesimulator", "Runner.app");
  await fs.mkdir(runnerApp, { recursive: true });
  const foundSimApps = await findFlutterIosSimulatorApps(root);
  assert.deepEqual(foundSimApps, [runnerApp]);

  // Package.swift native iOS detection
  const spmDir = path.join(root, "ios-spm");
  await fs.mkdir(spmDir, { recursive: true });
  await fs.writeFile(path.join(spmDir, "Package.swift"), "// swift-tools-version:5.9\n", "utf8");
  const spmDetected = await detectProject(spmDir, root);
  assert.equal(spmDetected.kind, "ios");
});

test("build.build_aab executes Gradle in projectDir, discovers .aab, and emits progress updates", async () => {
  const config = await createTestConfig();
  const androidDir = path.join(config.workspaceRoot, "packages", "android-app");
  const bundleOut = path.join(
    androidDir,
    "app",
    "build",
    "outputs",
    "bundle",
    "stagingRelease",
    "app-staging-release.aab"
  );
  await fs.mkdir(androidDir, { recursive: true });
  await fs.writeFile(path.join(androidDir, "build.gradle.kts"), "plugins {}\n", "utf8");
  await fs.writeFile(
    path.join(androidDir, "gradlew"),
    `#!/bin/sh\nmkdir -p "${path.dirname(bundleOut)}"\necho "fake-aab" > "${bundleOut}"\necho "ran $*"\n`,
    { mode: 0o755 }
  );
  await fs.writeFile(
    path.join(androidDir, "gradlew.bat"),
    `@echo off\r\nif not exist "${path.dirname(bundleOut)}" mkdir "${path.dirname(bundleOut)}"\r\necho fake-aab>"${bundleOut}"\r\necho ran %*\r\n`,
    "utf8"
  );

  const buildAabTool = buildTools().find((tool) => tool.name === "build.build_aab")!;
  const progressCalls: Array<{ progress: number; total?: number; message?: string }> = [];
  const result = parseJson(
    await buildAabTool.handler(
      { projectDir: "packages/android-app", variant: "release", flavor: "staging" },
      {
        config,
        reportProgress: async (progress, total, message) => {
          progressCalls.push({ progress, total, message });
        }
      }
    )
  );

  assert.equal(result.kind, "android");
  assert.equal(result.variant, "release");
  assert.equal(result.flavor, "staging");
  assert.deepEqual(result.aabPaths, [bundleOut]);
  assert.equal(progressCalls.length, 2);
  assert.equal(progressCalls[0].progress, 0);
  assert.equal(progressCalls[1].progress, 100);
});
