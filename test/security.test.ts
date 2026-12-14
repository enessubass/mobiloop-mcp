import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { securityTools } from "../src/tools/security.js";
import { createTestConfig } from "./helpers.js";

test("security tools scan mobile configuration, plan validation, compare fixes, and gate release", async () => {
  const config = await createTestConfig();
  const manifestPath = path.join(config.workspaceRoot, "android", "app", "src", "main");
  await fs.mkdir(manifestPath, { recursive: true });
  await fs.writeFile(
    path.join(manifestPath, "AndroidManifest.xml"),
    `<manifest><application android:debuggable="true" android:usesCleartextTraffic="true" android:allowBackup="true" /></manifest>`,
    "utf8"
  );
  await fs.mkdir(path.join(config.workspaceRoot, "lib"), { recursive: true });
  await fs.writeFile(
    path.join(config.workspaceRoot, "lib", "session.ts"),
    `const apiKey = "AIza${"a".repeat(35)}";\nconsole.log("token", token);\nfetch("http://api.example.test/login");`,
    "utf8"
  );

  const tools = new Map(securityTools().map((tool) => [tool.name, tool]));
  const scan = await tools.get("security.scan_source")!.handler({}, { config });
  const payload = json(scan);
  const findingIds = payload.findings.map((finding: { id: string }) => finding.id);
  assert.ok(findingIds.includes("MOBILOOP-HARDCODED-CREDENTIAL"));
  assert.ok(findingIds.includes("MOBILOOP-ANDROID-DEBUGGABLE"));
  assert.ok(findingIds.includes("MOBILOOP-ANDROID-CLEARTEXT"));
  assert.ok(findingIds.includes("MOBILOOP-SENSITIVE-LOGGING"));
  assert.equal(payload.summary.critical, 1);

  const plan = json(
    await tools
      .get("security.generate_test_plan")!
      .handler({ reportPath: payload.reportPath }, { config })
  );
  assert.ok(plan.tests.some((entry: { id: string }) => entry.id === "SEC-101"));

  const gate = json(
    await tools
      .get("security.release_gate")!
      .handler({ reportPath: payload.reportPath }, { config })
  );
  assert.equal(gate.passed, false);

  await fs.writeFile(
    path.join(manifestPath, "AndroidManifest.xml"),
    `<manifest><application android:allowBackup="false" /></manifest>`,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "lib", "session.ts"),
    `fetch("https://api.example.test/login");`,
    "utf8"
  );
  const comparison = json(
    await tools
      .get("security.compare_scans")!
      .handler({ baselinePath: payload.reportPath }, { config })
  );
  assert.ok(comparison.resolved.length >= 4);
  assert.equal(comparison.currentSummary.critical, 0);
});

function json(response: { content: Array<{ type: string; text?: string }> }): any {
  return JSON.parse(response.content.map((entry) => entry.text ?? "").join("\n"));
}

test("transport scan ignores XML license comments, tools namespaces, and properties documentation but retains actual URLs", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "AndroidManifest.xml"),
    `<!-- license: http://www.apache.org/licenses/LICENSE-2.0 -->\n<manifest xmlns:tools="http://schemas.android.com/tools"><application endpoint="http://api.example.test"/></manifest>`
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "gradle.properties"),
    `# See http://docs.gradle.org\n! See http://docs.example.test\nendpoint=http://api.example.test/#fragment\n`
  );
  const tool = securityTools().find((entry) => entry.name === "security.scan_source")!;
  const result = json(await tool.handler({}, { config }));
  assert.equal(result.findings.length, 2);
  assert.ok(
    result.findings.every(
      (finding: { id: string }) => finding.id === "MOBILOOP-CLEARTEXT-TRANSPORT"
    )
  );
  assert.equal(
    result.findings.find((finding: { path: string }) => finding.path === "gradle.properties").line,
    3
  );
  assert.equal(
    result.findings.find((finding: { path: string }) => finding.path === "AndroidManifest.xml")
      .line,
    2
  );
});

test("security scan excludes standard plist DTD and Android namespaces from transport findings", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "Info.plist"),
    `<?xml version="1.0"?>\n<!DOCTYPE plist PUBLIC\n "-//Apple//DTD PLIST 1.0//EN"\n "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist><dict/></plist>`
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "AndroidManifest.xml"),
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android" xmlns:app='http://schemas.android.com/apk/res/auto'><application/></manifest>`
  );
  const scan = securityTools().find((tool) => tool.name === "security.scan_source")!;
  const result = json(await scan.handler({}, { config }));
  assert.equal(result.scannedFiles, 2);
  assert.deepEqual(result.findings, []);
});

test("security scan still flags real XML HTTP values on declaration lines and after multiline metadata", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "Info.plist"),
    `<!DOCTYPE plist PUBLIC\n "-//Apple//DTD PLIST 1.0//EN"\n "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist><dict><key>api</key><string>http://api.example.test</string></dict></plist>`
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "AndroidManifest.xml"),
    `<manifest xmlns:android="http://schemas.android.com/apk/res/android"><application endpoint="http://api.example.test" android:usesCleartextTraffic="true"/></manifest>`
  );
  const scan = securityTools().find((tool) => tool.name === "security.scan_source")!;
  const result = json(await scan.handler({}, { config }));
  const transport = result.findings.filter(
    (finding: { id: string }) => finding.id === "MOBILOOP-CLEARTEXT-TRANSPORT"
  );
  assert.equal(transport.length, 2);
  assert.equal(
    transport.find((finding: { path: string }) => finding.path === "Info.plist").line,
    4
  );
  assert.equal(
    transport.find((finding: { path: string }) => finding.path === "AndroidManifest.xml").line,
    1
  );
  assert.ok(
    result.findings.some((finding: { id: string }) => finding.id === "MOBILOOP-ANDROID-CLEARTEXT")
  );
});

test("security scan does not globally allowlist metadata hosts used as application URLs", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "Info.plist"),
    `<plist><dict><key>api</key><string>http://www.apple.com/DTDs/PropertyList-1.0.dtd</string></dict></plist>`
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "client.ts"),
    `fetch("http://schemas.android.com/apk/res/android");`
  );
  const scan = securityTools().find((tool) => tool.name === "security.scan_source")!;
  const result = json(await scan.handler({}, { config }));
  assert.equal(result.findings.length, 2);
  assert.ok(
    result.findings.every(
      (finding: { id: string }) => finding.id === "MOBILOOP-CLEARTEXT-TRANSPORT"
    )
  );
});

test("security scan skips forbidden files, oversized files, and accurately accounts for maxFiles skips", async () => {
  const config = await createTestConfig({
    forbiddenPathGlobs: [".env", "**/google-services.json", "**/*secret*"]
  });
  const srcDir = path.join(config.workspaceRoot, "src");
  await fs.mkdir(srcDir, { recursive: true });
  await fs.writeFile(
    path.join(srcDir, "google-services.json"),
    `{"api_key":"AIza${"b".repeat(35)}"}`,
    "utf8"
  );
  await fs.writeFile(
    path.join(srcDir, "my-secret.ts"),
    `const apiKey = "AIza${"c".repeat(35)}";`,
    "utf8"
  );
  await fs.writeFile(path.join(srcDir, "oversized.ts"), `// ${"x".repeat(1_100_000)}\n`, "utf8");
  for (let index = 0; index < 4; index += 1) {
    await fs.writeFile(
      path.join(srcDir, `safe-${index}.ts`),
      `export const ok${index} = true;\n`,
      "utf8"
    );
  }

  const scan = securityTools().find((tool) => tool.name === "security.scan_source")!;
  const full = json(await scan.handler({}, { config }));
  assert.equal(full.scannedFiles, 4);
  assert.equal(full.skippedFiles, 3);
  assert.deepEqual(full.findings, []);

  const capped = json(await scan.handler({ paths: ["src"], maxFiles: 2 }, { config }));
  assert.equal(capped.scannedFiles, 2);
  assert.equal(capped.skippedFiles, 5);
});

test("security fingerprints remain stable across line shifts and distinguish duplicate findings in one file", async () => {
  const config = await createTestConfig();
  const target = path.join(config.workspaceRoot, "client.ts");
  const baseSource = [
    `fetch("http://api.example.test/v1");`,
    `fetch("http://api.example.test/v1");`
  ].join("\n");
  await fs.writeFile(target, baseSource, "utf8");

  const tools = new Map(securityTools().map((tool) => [tool.name, tool]));
  const baseline = json(await tools.get("security.scan_source")!.handler({}, { config }));
  assert.equal(baseline.findings.length, 2);
  assert.notEqual(baseline.findings[0].fingerprint, baseline.findings[1].fingerprint);

  await fs.writeFile(target, `\n\n// Added header comment\n${baseSource}\n`, "utf8");
  const comparison = json(
    await tools
      .get("security.compare_scans")!
      .handler({ baselinePath: baseline.reportPath }, { config })
  );
  assert.equal(comparison.resolved.length, 0);
  assert.equal(comparison.introduced.length, 0);
  assert.equal(comparison.remaining.length, 2);
});

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const dataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const checksum = crc32(dataBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(dataBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, dataBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(dataBuf.length, 20);
    central.writeUInt32LE(dataBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

test("security scan detects OWASP MASVS/CWE Android, iOS, WebView, crypto, SQLi, secrets, and storage rules", async () => {
  const config = await createTestConfig();
  await fs.mkdir(path.join(config.workspaceRoot, "android", "res", "xml"), { recursive: true });
  await fs.mkdir(path.join(config.workspaceRoot, "ios"), { recursive: true });

  await fs.writeFile(
    path.join(config.workspaceRoot, "android", "res", "xml", "network_security_config.xml"),
    `<network-security-config>
      <base-config cleartextTrafficPermitted="true">
        <trust-anchors>
          <certificates src="user" />
        </trust-anchors>
      </base-config>
    </network-security-config>`,
    "utf8"
  );

  await fs.writeFile(
    path.join(config.workspaceRoot, "android", "WebActivity.kt"),
    `class WebActivity {
      fun setup(webView: WebView, db: SQLiteDatabase, userId: String) {
        webView.settings.setJavaScriptEnabled(true)
        webView.addJavascriptInterface(Bridge(), "Native")
        val md = MessageDigest.getInstance("MD5")
        val cipher = Cipher.getInstance("AES/ECB/PKCS5Padding")
        db.rawQuery("SELECT * FROM users WHERE id = " + userId, null)
        Timber.d("user token=%s", userToken)
      }
      override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, err: SslError) {
        handler.proceed()
      }
    }`,
    "utf8"
  );

  await fs.writeFile(
    path.join(config.workspaceRoot, "ios", "Info.plist"),
    `<plist><dict>
      <key>NSExceptionAllowsInsecureHTTPLoads</key><true/>
      <key>NSAllowsArbitraryLoadsInWebContent</key><true/>
    </dict></plist>`,
    "utf8"
  );

  await fs.writeFile(
    path.join(config.workspaceRoot, "ios", "App.entitlements"),
    `<plist><dict><key>get-task-allow</key><true/></dict></plist>`,
    "utf8"
  );

  await fs.writeFile(
    path.join(config.workspaceRoot, "ios", "Legacy.swift"),
    `import UIKit
    let view = UIWebView()
    NSLog("session=%@", currentSession)
    let priv = "-----BEGIN RSA PRIVATE KEY-----"
    let slack = "xoxb-1234567890-abcdefghij"
    let awsTmp = "ASIA1234567890ABCDEF"
    let openai = "sk-proj-${"a".repeat(24)}"
    `,
    "utf8"
  );

  await fs.writeFile(
    path.join(config.workspaceRoot, "storage.ts"),
    `await AsyncStorage.setItem(
      "auth_token",
      jwtValue
    );`,
    "utf8"
  );

  const scan = securityTools().find((tool) => tool.name === "security.scan_source")!;
  const result = json(await scan.handler({}, { config }));
  const ids = new Set(result.findings.map((finding: { id: string }) => finding.id));

  for (const expectedId of [
    "MOBILOOP-ANDROID-USER-CA",
    "MOBILOOP-ANDROID-NSC-CLEARTEXT",
    "MOBILOOP-ANDROID-WEBVIEW-JS-BRIDGE",
    "MOBILOOP-WEBVIEW-SSL-BYPASS",
    "MOBILOOP-WEAK-CRYPTO",
    "MOBILOOP-SQL-INJECTION",
    "MOBILOOP-IOS-ATS-EXCEPTION",
    "MOBILOOP-IOS-ATS-WEBVIEW",
    "MOBILOOP-IOS-GET-TASK-ALLOW",
    "MOBILOOP-IOS-DEPRECATED-UIWEBVIEW",
    "MOBILOOP-INSECURE-LOCAL-STORAGE",
    "MOBILOOP-SENSITIVE-LOGGING",
    "MOBILOOP-HARDCODED-CREDENTIAL"
  ]) {
    assert.ok(ids.has(expectedId), `expected finding ${expectedId}`);
  }

  for (const finding of result.findings) {
    assert.match(finding.masvsId, /^MASVS-[A-Z]+-\d+$/);
    assert.match(finding.cwe, /^CWE-\d+$/);
  }
});

test("security.scan_dependencies audits npm, pub, cocoapods, and gradle lockfiles", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "": { name: "demo-app", version: "1.0.0" },
        "node_modules/crypto-js": {
          version: "4.1.1",
          resolved: "http://registry.example.test/crypto-js-4.1.1.tgz"
        },
        "node_modules/custom-git": {
          version: "git+https://github.com/org/repo.git"
        }
      }
    }),
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "pubspec.lock"),
    `packages:
  http:
    dependency: "direct main"
    description:
      name: http
      url: "https://pub.dev"
    source: hosted
    version: "0.12.2"
`,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "Podfile.lock"),
    `PODS:
  - AFNetworking (4.0.1)
EXTERNAL SOURCES:
  InternalKit:
    :git => "https://github.com/example/InternalKit.git"
`,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "gradle.lockfile"),
    `# Gradle lockfile
com.squareup.okhttp3:okhttp:4.8.0=compileClasspath
empty=
`,
    "utf8"
  );

  const tool = securityTools().find((entry) => entry.name === "security.scan_dependencies")!;
  const result = json(await tool.handler({}, { config }));
  assert.equal(result.lockfiles.length, 4);
  assert.ok(result.dependencyCount >= 5);
  const ids = new Set(result.findings.map((finding: { id: string }) => finding.id));
  assert.ok(ids.has("MOBILOOP-DEP-ADVISORY-CRYPTOJS"));
  assert.ok(ids.has("MOBILOOP-DEP-INSECURE-URL"));
  assert.ok(ids.has("MOBILOOP-DEP-UNPINNED"));
  assert.ok(ids.has("MOBILOOP-DEP-ADVISORY-DART-HTTP"));
  assert.ok(ids.has("MOBILOOP-DEP-DEPRECATED-AFNETWORKING"));
  assert.ok(ids.has("MOBILOOP-DEP-ADVISORY-OKHTTP3"));
  assert.ok(typeof result.reportPath === "string");
});

test("security.inspect_binary inspects APK and IPA archives safely with yauzl", async () => {
  const config = await createTestConfig();
  const apkPath = path.join(config.workspaceRoot, "app-debug.apk");
  await fs.writeFile(
    apkPath,
    buildZipBuffer([
      { name: "AndroidManifest.xml", content: Buffer.from([0x03, 0x00, 0x08, 0x00]) },
      { name: "classes.dex", content: Buffer.from("dex\n035\0") },
      { name: "classes2.dex", content: Buffer.from("dex\n035\0") },
      { name: "lib/arm64-v8a/gdbserver", content: Buffer.from("ELF") },
      {
        name: "res/xml/network_security_config.xml",
        content: `<network-security-config><base-config cleartextTrafficPermitted="true"><trust-anchors><certificates src="user"/></trust-anchors></base-config></network-security-config>`
      },
      {
        name: "assets/config.json",
        content: JSON.stringify({
          endpoint: "http://api.example.test/v1",
          googleKey: `AIza${"z".repeat(35)}`
        })
      }
    ])
  );

  const ipaPath = path.join(config.workspaceRoot, "Demo.ipa");
  await fs.writeFile(
    ipaPath,
    buildZipBuffer([
      {
        name: "Payload/Demo.app/Info.plist",
        content: `<plist><dict><key>NSAllowsArbitraryLoads</key><true/></dict></plist>`
      },
      {
        name: "Payload/Demo.app/embedded.mobileprovision",
        content: `<plist><dict><key>get-task-allow</key><true/></dict></plist>`
      },
      {
        name: "Payload/Demo.app/Demo.dSYM/Contents/Info.plist",
        content: `<plist><dict/></plist>`
      }
    ])
  );

  const tool = securityTools().find((entry) => entry.name === "security.inspect_binary")!;
  const apkReport = json(await tool.handler({ binaryPath: "app-debug.apk" }, { config }));
  assert.equal(apkReport.binaryType, "apk");
  assert.equal(apkReport.signed, false);
  assert.equal(apkReport.dexCount, 2);
  assert.equal(apkReport.hasNetworkSecurityConfig, true);
  assert.equal(apkReport.entryCount, 6);
  const apkIds = new Set(apkReport.findings.map((finding: { id: string }) => finding.id));
  assert.ok(apkIds.has("MOBILOOP-BINARY-UNSIGNED"));
  assert.ok(apkIds.has("MOBILOOP-BINARY-DEBUG-ARTIFACTS"));
  assert.ok(apkIds.has("MOBILOOP-BINARY-EMBEDDED-CREDENTIAL"));
  assert.ok(apkIds.has("MOBILOOP-ANDROID-USER-CA"));
  assert.ok(apkIds.has("MOBILOOP-CLEARTEXT-TRANSPORT"));

  const ipaReport = json(await tool.handler({ binaryPath: "Demo.ipa" }, { config }));
  assert.equal(ipaReport.binaryType, "ipa");
  const ipaIds = new Set(ipaReport.findings.map((finding: { id: string }) => finding.id));
  assert.ok(ipaIds.has("MOBILOOP-IOS-ATS-DISABLED"));
  assert.ok(ipaIds.has("MOBILOOP-IOS-GET-TASK-ALLOW"));
  assert.ok(ipaIds.has("MOBILOOP-BINARY-DSYM-LEAKAGE"));
  assert.ok(ipaIds.has("MOBILOOP-BINARY-UNSIGNED"));
});

test("security.export_sarif converts MobiLoop reports into valid SARIF 2.1.0", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "app.ts"),
    `fetch("http://api.example.test/data");\nconsole.log("token", userToken);\n`,
    "utf8"
  );

  const tools = new Map(securityTools().map((tool) => [tool.name, tool]));
  const scan = json(await tools.get("security.scan_source")!.handler({}, { config }));
  const exported = json(
    await tools.get("security.export_sarif")!.handler({ reportPath: scan.reportPath }, { config })
  );

  assert.equal(exported.resultCount, scan.findings.length);
  assert.ok(exported.ruleCount >= 2);
  const sarif = JSON.parse(await fs.readFile(exported.sarifPath, "utf8"));
  assert.equal(sarif.version, "2.1.0");
  assert.equal(sarif.$schema, "https://json.schemastore.org/sarif-2.1.0.json");
  assert.equal(sarif.runs.length, 1);
  assert.equal(sarif.runs[0].results.length, scan.findings.length);
  assert.equal(sarif.runs[0].tool.driver.rules.length, exported.ruleCount);
  const firstResult = sarif.runs[0].results[0];
  assert.ok(firstResult.ruleId);
  assert.ok(["error", "warning", "note"].includes(firstResult.level));
  assert.ok(firstResult.locations[0].physicalLocation.artifactLocation.uri);
  assert.ok(firstResult.fingerprints.primaryLocationLineHash);
  assert.match(firstResult.properties.masvsId, /^MASVS-/);
  assert.match(firstResult.properties.cwe, /^CWE-/);
});

async function createFakeAdb(
  dir: string,
  fixtures: {
    packageOutputs: Record<string, { exitCode?: number; stdout: string; stderr?: string }>;
    windowOutput: string;
    logFile?: string;
  }
): Promise<string> {
  const adbPath = path.join(dir, "fake-adb.mjs");
  const script = `#!/usr/bin/env node
import fs from "node:fs";
const fixtures = ${JSON.stringify(fixtures)};
const args = process.argv.slice(2);
if (fixtures.logFile) {
  fs.appendFileSync(fixtures.logFile, JSON.stringify(args) + "\\n");
}
let i = 0;
if (args[i] === "-s") {
  i += 2;
}
if (args[i] === "shell" && args[i + 1] === "dumpsys" && args[i + 2] === "package") {
  const pkg = args[i + 3] ?? "";
  const entry = fixtures.packageOutputs[pkg];
  if (!entry) {
    process.stdout.write("Unable to find package: " + pkg + "\\n");
    process.exit(0);
  }
  if (entry.stdout) process.stdout.write(entry.stdout);
  if (entry.stderr) process.stderr.write(entry.stderr);
  process.exit(entry.exitCode ?? 0);
}
if (args[i] === "shell" && args[i + 1] === "dumpsys" && args[i + 2] === "window" && args[i + 3] === "windows") {
  process.stdout.write(fixtures.windowOutput);
  process.exit(0);
}
process.stderr.write("Unexpected adb args: " + args.join(" ") + "\\n");
process.exit(1);
`;
  await fs.writeFile(adbPath, script, "utf8");
  await fs.chmod(adbPath, 0o755);
  return adbPath;
}

const VULNERABLE_PACKAGE_DUMPSYS = `Activity Resolver Table:
  Non-Data Actions:
      android.intent.action.MAIN:
        4c2a1b com.example.demo/.MainActivity filter 8d3e4f
          Action: "android.intent.action.MAIN"
          Category: "android.intent.category.LAUNCHER"

Packages:
  Package [com.example.demo] (deadbeef):
    userId=10250
    pkg=Package{123456 com.example.demo}
    codePath=/data/app/~~abc/com.example.demo-xyz
    versionCode=42 minSdk=24 targetSdk=34
    pkgFlags=[ DEBUGGABLE HAS_CODE ALLOW_CLEAR_USER_DATA ALLOW_BACKUP USES_CLEARTEXT_TRAFFIC TEST_ONLY ]
    Activities:
      com.example.demo/.MainActivity:
        exported=true
      com.example.demo/.AdminDebugActivity:
        exported=true
      com.example.demo/.GuardedActivity:
        exported=true
        permission=com.example.demo.INTERNAL_ACCESS
      com.example.demo/.PrivateActivity:
        exported=false
    Services:
      com.example.demo/.OpenSyncService exported=true permission=null
      com.example.demo/.ProtectedService exported=true permission=com.example.demo.SYNC_PERM
    User 0: ceDataInode=12345 installed=true
      runtime permissions:
        android.permission.CAMERA: granted=true, flags=[ USER_SET ]
        android.permission.ACCESS_FINE_LOCATION: granted=true, flags=[ USER_SET ]
        android.permission.RECORD_AUDIO: granted=false, flags=[ USER_SET ]
        android.permission.READ_SMS: granted=true, flags=[ USER_SET ]
        android.permission.INTERNET: granted=true
    debugExtra=Bearer super-secret-runtime-token-value
`;

const VULNERABLE_WINDOW_DUMPSYS = `WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{a1b2c3d u0 StatusBar}:
    mOwnerUid=10042 showForAllUsers=true package=com.android.systemui appop=NONE
    mAttrs={(0,0)(fillx72) ty=STATUS_BAR fl=NOT_FOCUSABLE HARDWARE_ACCELERATED}
  Window #1 Window{e4f5a6b u0 com.example.demo/com.example.demo.MainActivity}:
    mDisplayId=0 rootTaskId=15 mSession=Session{1111}
    mOwnerUid=10250 showForAllUsers=false package=com.example.demo appop=NONE
    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION
      fl=LAYOUT_IN_SCREEN LAYOUT_INSET_DECOR HARDWARE_ACCELERATED}
    mViewVisibility=0x0 mHasSurface=true isReadyForDisplay()=true
`;

const HARDENED_PACKAGE_DUMPSYS = `Activity Resolver Table:
  Non-Data Actions:
      android.intent.action.MAIN:
        9a8b7c com.example.hardened/.LauncherActivity filter 1d2e3f
          Action: "android.intent.action.MAIN"
          Category: "android.intent.category.LAUNCHER"

Packages:
  Package [com.example.hardened] (cafebabe):
    userId=10251
    versionCode=100 minSdk=26 targetSdk=34
    pkgFlags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]
    Activities:
      com.example.hardened/.LauncherActivity:
        exported=true
      com.example.hardened/.ProtectedActivity:
        exported=true
        permission=com.example.hardened.PERM_ADMIN
      com.example.hardened/.InternalActivity:
        exported=false
    User 0: ceDataInode=54321 installed=true
      runtime permissions:
        android.permission.CAMERA: granted=false, flags=[ USER_SET ]
        android.permission.INTERNET: granted=true
`;

const HARDENED_WINDOW_DUMPSYS = `WINDOW MANAGER WINDOWS (dumpsys window windows)
  Window #0 Window{1122334 u0 com.example.hardened/com.example.hardened.LauncherActivity}:
    mOwnerUid=10251 showForAllUsers=false package=com.example.hardened appop=NONE
    mAttrs={(0,0)(fillxfill) ty=BASE_APPLICATION
      fl=LAYOUT_IN_SCREEN FLAG_SECURE HARDWARE_ACCELERATED}
    mViewVisibility=0x0 mHasSurface=true
`;

test("security.check_runtime_android detects live dumpsys risks, ignores launcher/protected components, and integrates with SARIF and release_gate", async () => {
  const baseConfig = await createTestConfig();
  const adbLog = path.join(baseConfig.workspaceRoot, "adb-invocations.log");
  const fakeAdbPath = await createFakeAdb(baseConfig.workspaceRoot, {
    packageOutputs: {
      "com.example.demo": { stdout: VULNERABLE_PACKAGE_DUMPSYS }
    },
    windowOutput: VULNERABLE_WINDOW_DUMPSYS,
    logFile: adbLog
  });
  const config = { ...baseConfig, adbPath: fakeAdbPath };
  const tools = new Map(securityTools().map((tool) => [tool.name, tool]));

  const report = json(
    await tools.get("security.check_runtime_android")!.handler(
      {
        packageName: "com.example.demo",
        serial: "emulator-5554"
      },
      { config }
    )
  );

  assert.equal(report.kind, "mobiloop-runtime-security-scan");
  assert.equal(report.packageName, "com.example.demo");
  assert.equal(report.serial, "emulator-5554");
  assert.ok(typeof report.scannedAt === "string");
  assert.ok(typeof report.reportPath === "string");
  assert.ok(typeof report.rawDumpsysPath === "string");

  // Verify adb was called with -s emulator-5554 and read-only dumpsys commands
  const invocations = (await fs.readFile(adbLog, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as string[]);
  assert.deepEqual(invocations, [
    ["-s", "emulator-5554", "shell", "dumpsys", "package", "com.example.demo"],
    ["-s", "emulator-5554", "shell", "dumpsys", "window", "windows"]
  ]);

  // Verify raw dumpsys was saved and redacted
  const rawDumpsys = await fs.readFile(report.rawDumpsysPath, "utf8");
  assert.ok(rawDumpsys.includes("Package [com.example.demo]"));
  assert.ok(rawDumpsys.includes("dumpsys window windows"));
  assert.ok(!rawDumpsys.includes("super-secret-runtime-token-value"));
  assert.ok(rawDumpsys.includes("[REDACTED_TOKEN]"));

  const findingsById = new Map<string, any[]>();
  for (const finding of report.findings) {
    assert.equal(finding.path, "adb://com.example.demo/dumpsys");
    assert.ok(finding.line >= 1);
    assert.ok(finding.fingerprint.length === 16);
    assert.match(finding.masvsId, /^MASVS-[A-Z]+-\d+$/);
    assert.match(finding.cwe, /^CWE-\d+$/);
    const list = findingsById.get(finding.id) ?? [];
    list.push(finding);
    findingsById.set(finding.id, list);
  }

  assert.equal(findingsById.get("MOBILOOP-RUNTIME-DEBUGGABLE")?.[0].severity, "critical");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-DEBUGGABLE")?.[0].masvsId, "MASVS-RESILIENCE-2");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-DEBUGGABLE")?.[0].cwe, "CWE-489");

  assert.equal(findingsById.get("MOBILOOP-RUNTIME-ALLOW-BACKUP")?.[0].severity, "medium");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-ALLOW-BACKUP")?.[0].masvsId, "MASVS-STORAGE-2");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-ALLOW-BACKUP")?.[0].cwe, "CWE-921");

  assert.equal(findingsById.get("MOBILOOP-RUNTIME-CLEARTEXT")?.[0].severity, "high");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-CLEARTEXT")?.[0].masvsId, "MASVS-NETWORK-1");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-CLEARTEXT")?.[0].cwe, "CWE-319");

  assert.equal(findingsById.get("MOBILOOP-RUNTIME-TEST-ONLY")?.[0].severity, "low");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-TEST-ONLY")?.[0].masvsId, "MASVS-CODE-2");
  assert.equal(findingsById.get("MOBILOOP-RUNTIME-TEST-ONLY")?.[0].cwe, "CWE-489");

  // Only AdminDebugActivity and OpenSyncService should be flagged (not MainActivity, GuardedActivity, PrivateActivity, ProtectedService)
  const exportedFindings = findingsById.get("MOBILOOP-RUNTIME-EXPORTED-COMPONENT") ?? [];
  assert.equal(exportedFindings.length, 2);
  const exportedText = exportedFindings.map((entry) => entry.evidence).join("\n");
  assert.ok(exportedText.includes("com.example.demo/.AdminDebugActivity"));
  assert.ok(exportedText.includes("com.example.demo/.OpenSyncService"));
  assert.ok(!exportedText.includes("MainActivity"));
  assert.ok(!exportedText.includes("GuardedActivity"));
  assert.ok(!exportedText.includes("ProtectedService"));
  assert.ok(!exportedText.includes("PrivateActivity"));
  assert.equal(exportedFindings[0].severity, "medium");
  assert.equal(exportedFindings[0].masvsId, "MASVS-PLATFORM-1");
  assert.equal(exportedFindings[0].cwe, "CWE-926");

  // Granted dangerous permissions (CAMERA, ACCESS_FINE_LOCATION, READ_SMS; NOT RECORD_AUDIO which is granted=false)
  const permFinding = findingsById.get("MOBILOOP-RUNTIME-DANGEROUS-PERMISSIONS")?.[0];
  assert.ok(permFinding);
  assert.equal(permFinding.severity, "low");
  assert.equal(permFinding.masvsId, "MASVS-PLATFORM-1");
  assert.equal(permFinding.cwe, "CWE-250");
  assert.ok(permFinding.evidence.includes("android.permission.CAMERA"));
  assert.ok(permFinding.evidence.includes("android.permission.ACCESS_FINE_LOCATION"));
  assert.ok(permFinding.evidence.includes("android.permission.READ_SMS"));
  assert.ok(!permFinding.evidence.includes("RECORD_AUDIO"));

  // Missing FLAG_SECURE on active window
  const flagSecureFinding = findingsById.get("MOBILOOP-RUNTIME-MISSING-FLAG-SECURE")?.[0];
  assert.ok(flagSecureFinding);
  assert.equal(flagSecureFinding.severity, "low");
  assert.equal(flagSecureFinding.masvsId, "MASVS-STORAGE-2");
  assert.equal(flagSecureFinding.cwe, "CWE-200");

  assert.equal(report.summary.critical, 1);
  assert.equal(report.summary.high, 1);
  assert.equal(report.summary.medium, 3);
  assert.equal(report.summary.low, 3);

  // Verify security.export_sarif works seamlessly on mobiloop-runtime-security-scan
  const sarifResult = json(
    await tools.get("security.export_sarif")!.handler({ reportPath: report.reportPath }, { config })
  );
  assert.equal(sarifResult.resultCount, report.findings.length);
  assert.equal(sarifResult.ruleCount, 7);
  const sarifDoc = JSON.parse(await fs.readFile(sarifResult.sarifPath, "utf8"));
  assert.equal(sarifDoc.version, "2.1.0");
  assert.equal(sarifDoc.runs[0].results.length, report.findings.length);
  assert.equal(
    sarifDoc.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri,
    "adb://com.example.demo/dumpsys"
  );

  // Verify security.release_gate blocks on critical/high runtime findings
  const gateResult = json(
    await tools
      .get("security.release_gate")!
      .handler({ reportPath: report.reportPath, failAtOrAbove: "high" }, { config })
  );
  assert.equal(gateResult.kind, "mobiloop-security-release-gate");
  assert.equal(gateResult.passed, false);
  assert.equal(gateResult.blocked.length, 2);
  assert.deepEqual(gateResult.blocked.map((finding: { id: string }) => finding.id).sort(), [
    "MOBILOOP-RUNTIME-CLEARTEXT",
    "MOBILOOP-RUNTIME-DEBUGGABLE"
  ]);

  // Verify checkScreenSecureFlag: false skips window check
  const noWindowReport = json(
    await tools.get("security.check_runtime_android")!.handler(
      {
        packageName: "com.example.demo",
        checkScreenSecureFlag: false
      },
      { config }
    )
  );
  assert.ok(
    !noWindowReport.findings.some(
      (finding: { id: string }) => finding.id === "MOBILOOP-RUNTIME-MISSING-FLAG-SECURE"
    )
  );
});

test("security.check_runtime_android passes hardened package with zero findings and passes release_gate", async () => {
  const baseConfig = await createTestConfig();
  const fakeAdbPath = await createFakeAdb(baseConfig.workspaceRoot, {
    packageOutputs: {
      "com.example.hardened": { stdout: HARDENED_PACKAGE_DUMPSYS }
    },
    windowOutput: HARDENED_WINDOW_DUMPSYS
  });
  const config = { ...baseConfig, adbPath: fakeAdbPath };
  const tools = new Map(securityTools().map((tool) => [tool.name, tool]));

  const report = json(
    await tools
      .get("security.check_runtime_android")!
      .handler({ packageName: "com.example.hardened" }, { config })
  );

  assert.equal(report.kind, "mobiloop-runtime-security-scan");
  assert.equal(report.findings.length, 0);
  assert.deepEqual(report.summary, { critical: 0, high: 0, medium: 0, low: 0 });

  const gate = json(
    await tools
      .get("security.release_gate")!
      .handler({ reportPath: report.reportPath, failAtOrAbove: "high" }, { config })
  );
  assert.equal(gate.passed, true);
  assert.deepEqual(gate.blocked, []);

  const sarif = json(
    await tools.get("security.export_sarif")!.handler({ reportPath: report.reportPath }, { config })
  );
  assert.equal(sarif.resultCount, 0);
  assert.equal(sarif.ruleCount, 0);
});

test("security.check_runtime_android validates packageName and errors clearly when package is missing", async () => {
  const baseConfig = await createTestConfig();
  const fakeAdbPath = await createFakeAdb(baseConfig.workspaceRoot, {
    packageOutputs: {},
    windowOutput: ""
  });
  const config = { ...baseConfig, adbPath: fakeAdbPath };
  const tool = securityTools().find((entry) => entry.name === "security.check_runtime_android")!;

  await assert.rejects(
    () => tool.handler({ packageName: "com.example.demo; rm -rf /" }, { config }),
    /Invalid Android packageName/
  );
  await assert.rejects(
    () => tool.handler({ packageName: "123.invalid" }, { config }),
    /Invalid Android packageName/
  );
  await assert.rejects(
    () => tool.handler({ packageName: "com.missing.app" }, { config }),
    /not found|Unable to find package/i
  );
});
