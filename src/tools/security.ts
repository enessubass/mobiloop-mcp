import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import yauzl from "yauzl";
import {
  arraySchema,
  booleanSchema,
  enumSchema,
  numberSchema,
  objectSchema,
  stringSchema
} from "../schema.js";
import { McpTool, ServerConfig, jsonResponse } from "../types.js";
import { writeArtifactJson, writeArtifactText } from "../utils/artifacts.js";
import {
  isPathForbidden,
  resolveWorkspacePath,
  resolveWorkspacePathAllowArtifacts,
  toWorkspaceRelative
} from "../utils/path-guard.js";
import { redactText } from "../utils/redaction.js";
import { runCommand } from "../utils/shell.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString,
  stringEnum
} from "../utils/validation.js";

type Severity = "critical" | "high" | "medium" | "low";
type Ecosystem = "npm" | "pub" | "cocoapods" | "gradle";
type BinaryType = "apk" | "aab" | "ipa";

interface SecurityFinding {
  id: string;
  severity: Severity;
  masvsId: string;
  cwe: string;
  title: string;
  path: string;
  line: number;
  evidence: string;
  remediation: string;
  fingerprint: string;
}

interface SecurityReport {
  kind: "mobiloop-security-scan";
  scannedAt: string;
  workspaceRoot: string;
  scannedFiles: number;
  skippedFiles: number;
  findings: SecurityFinding[];
  summary: Record<Severity, number>;
}

interface DependencyEntry {
  name: string;
  version: string;
  ecosystem: Ecosystem;
  source: string;
  resolved?: string;
}

interface DependencyAdvisory {
  ecosystem: Ecosystem;
  packageName: string;
  belowVersion?: string;
  id: string;
  severity: Severity;
  masvsId: string;
  cwe: string;
  title: string;
  remediation: string;
}

interface GenericSecurityReport {
  kind: string;
  findings: SecurityFinding[];
  summary?: Record<Severity, number>;
}

interface RuntimeAndroidSecurityReport {
  kind: "mobiloop-runtime-security-scan";
  scannedAt: string;
  packageName: string;
  serial?: string;
  findings: SecurityFinding[];
  summary: Record<Severity, number>;
  rawDumpsysPath: string;
}

const ANDROID_PACKAGE_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.]*$/;
const DANGEROUS_ANDROID_PERMISSIONS = [
  "android.permission.READ_CONTACTS",
  "android.permission.READ_SMS",
  "android.permission.RECEIVE_SMS",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_BACKGROUND_LOCATION",
  "android.permission.RECORD_AUDIO",
  "android.permission.CAMERA",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE"
] as const;

const DEFAULT_MAX_FILES = 800;
const MAX_FILES = 2_000;
const MAX_FILE_BYTES = 1_048_576;
const MAX_ARCHIVE_ENTRIES = 10_000;
const MAX_INSPECTED_TEXT_FILES = 200;
const MAX_ENTRY_READ_BYTES = 256 * 1024;
const MAX_TOTAL_ARCHIVE_READ_BYTES = 8 * 1024 * 1024;

const SOURCE_EXTENSIONS = new Set([
  ".dart",
  ".entitlements",
  ".gradle",
  ".h",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".kt",
  ".kts",
  ".m",
  ".mm",
  ".plist",
  ".properties",
  ".swift",
  ".ts",
  ".tsx",
  ".xml",
  ".yaml",
  ".yml"
]);
const IOS_SOURCE_EXTENSIONS = new Set([".h", ".m", ".mm", ".swift"]);
const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pubspec.lock",
  "Podfile.lock",
  "gradle.lockfile"
]);
const IGNORED_DIRECTORIES = new Set([
  ".git",
  ".gradle",
  ".mobiloop",
  ".next",
  ".dart_tool",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "Pods"
]);

const HARDCODED_CREDENTIAL_PATTERN =
  /\b(?:AIza[0-9A-Za-z_-]{35}|(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|sk_live_[A-Za-z0-9]{16,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g;
const PEM_PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/g;
const LITERAL_SECRET_PATTERN =
  /\b(?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*["'][^"'\s]{8,}["']/gi;
const CLEARTEXT_HTTP_PATTERN = /http:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/gi;

const DEPENDENCY_ADVISORIES: DependencyAdvisory[] = [
  {
    ecosystem: "npm",
    packageName: "crypto-js",
    belowVersion: "4.2.0",
    id: "MOBILOOP-DEP-ADVISORY-CRYPTOJS",
    severity: "high",
    masvsId: "MASVS-CRYPTO-1",
    cwe: "CWE-327",
    title: "Vulnerable crypto-js version (< 4.2.0, CVE-2023-46133)",
    remediation:
      "Upgrade crypto-js to >= 4.2.0 or migrate to platform-backed native cryptographic APIs."
  },
  {
    ecosystem: "npm",
    packageName: "react-native-webview",
    belowVersion: "11.0.0",
    id: "MOBILOOP-DEP-ADVISORY-RN-WEBVIEW",
    severity: "high",
    masvsId: "MASVS-PLATFORM-2",
    cwe: "CWE-1104",
    title: "Outdated react-native-webview version (< 11.0.0)",
    remediation: "Upgrade react-native-webview to a maintained >= 11.x/13.x release."
  },
  {
    ecosystem: "npm",
    packageName: "axios",
    belowVersion: "1.6.0",
    id: "MOBILOOP-DEP-ADVISORY-AXIOS",
    severity: "high",
    masvsId: "MASVS-NETWORK-1",
    cwe: "CWE-918",
    title: "Vulnerable axios version (< 1.6.0)",
    remediation: "Upgrade axios to >= 1.6.0 to remediate known SSRF/CSRF vulnerabilities."
  },
  {
    ecosystem: "npm",
    packageName: "lodash",
    belowVersion: "4.17.21",
    id: "MOBILOOP-DEP-ADVISORY-LODASH",
    severity: "high",
    masvsId: "MASVS-CODE-4",
    cwe: "CWE-1321",
    title: "Vulnerable lodash version (< 4.17.21)",
    remediation: "Upgrade lodash to >= 4.17.21 to fix prototype pollution vulnerabilities."
  },
  {
    ecosystem: "npm",
    packageName: "jsonwebtoken",
    belowVersion: "9.0.0",
    id: "MOBILOOP-DEP-ADVISORY-JWT",
    severity: "high",
    masvsId: "MASVS-AUTH-1",
    cwe: "CWE-347",
    title: "Outdated jsonwebtoken version (< 9.0.0)",
    remediation: "Upgrade jsonwebtoken to >= 9.0.0."
  },
  {
    ecosystem: "npm",
    packageName: "request",
    id: "MOBILOOP-DEP-DEPRECATED-REQUEST",
    severity: "medium",
    masvsId: "MASVS-CODE-2",
    cwe: "CWE-1104",
    title: "Deprecated npm package 'request'",
    remediation: "Replace deprecated 'request' with native fetch or a maintained TLS-safe client."
  },
  {
    ecosystem: "pub",
    packageName: "http",
    belowVersion: "0.13.0",
    id: "MOBILOOP-DEP-ADVISORY-DART-HTTP",
    severity: "medium",
    masvsId: "MASVS-NETWORK-1",
    cwe: "CWE-1104",
    title: "Outdated Dart http package (< 0.13.0)",
    remediation: "Upgrade Dart 'http' to >= 0.13.0 / 1.x with null safety and TLS updates."
  },
  {
    ecosystem: "cocoapods",
    packageName: "AFNetworking",
    id: "MOBILOOP-DEP-DEPRECATED-AFNETWORKING",
    severity: "medium",
    masvsId: "MASVS-NETWORK-1",
    cwe: "CWE-1104",
    title: "Deprecated CocoaPods library AFNetworking",
    remediation: "Migrate from discontinued AFNetworking to URLSession or Alamofire."
  },
  {
    ecosystem: "gradle",
    packageName: "com.squareup.okhttp:okhttp",
    id: "MOBILOOP-DEP-ADVISORY-OKHTTP",
    severity: "high",
    masvsId: "MASVS-NETWORK-1",
    cwe: "CWE-295",
    title: "Deprecated OkHttp 2.x dependency",
    remediation: "Migrate to com.squareup.okhttp3:okhttp >= 4.12.0."
  },
  {
    ecosystem: "gradle",
    packageName: "com.squareup.okhttp3:okhttp",
    belowVersion: "4.9.2",
    id: "MOBILOOP-DEP-ADVISORY-OKHTTP3",
    severity: "medium",
    masvsId: "MASVS-NETWORK-1",
    cwe: "CWE-295",
    title: "Outdated OkHttp 3/4 dependency (< 4.9.2)",
    remediation: "Upgrade com.squareup.okhttp3:okhttp to >= 4.12.0."
  }
];

export function securityTools(): McpTool[] {
  return [
    {
      name: "security.scan_source",
      description:
        "Scan mobile source and platform configuration for deterministic OWASP MASVS/CWE security signals without running target code.",
      inputSchema: objectSchema({ paths: arraySchema(stringSchema), maxFiles: numberSchema }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const paths = optionalStringArray(args, "paths");
        const maxFiles = boundedMaxFiles(optionalNumber(args, "maxFiles"));
        const report = await scanSource(config, paths, maxFiles);
        const reportPath = await writeArtifactJson(config, "security", "source-scan", report);
        return jsonResponse({ ...report, reportPath });
      }
    },
    {
      name: "security.generate_test_plan",
      description:
        "Generate a deterministic mobile security test plan from a source-scan report for an AI or engineer to execute.",
      inputSchema: objectSchema({ reportPath: stringSchema }, ["reportPath"]),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const report = await readSecurityReport(
          resolveWorkspacePathAllowArtifacts(config, requireString(args, "reportPath"))
        );
        const plan = createTestPlan(report);
        const planPath = await writeArtifactJson(config, "security", "test-plan", plan);
        return jsonResponse({ ...plan, planPath });
      }
    },
    {
      name: "security.compare_scans",
      description:
        "Re-run the deterministic source scan and compare it with a baseline report after fixes.",
      inputSchema: objectSchema(
        { baselinePath: stringSchema, paths: arraySchema(stringSchema), maxFiles: numberSchema },
        ["baselinePath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const baseline = await readSecurityReport(
          resolveWorkspacePathAllowArtifacts(config, requireString(args, "baselinePath"))
        );
        const current = await scanSource(
          config,
          optionalStringArray(args, "paths"),
          boundedMaxFiles(optionalNumber(args, "maxFiles"))
        );
        const baselineFingerprints = new Set(
          baseline.findings.map((finding) => finding.fingerprint)
        );
        const currentFingerprints = new Set(current.findings.map((finding) => finding.fingerprint));
        const resolved = baseline.findings.filter(
          (finding) => !currentFingerprints.has(finding.fingerprint)
        );
        const remaining = current.findings.filter((finding) =>
          baselineFingerprints.has(finding.fingerprint)
        );
        const introduced = current.findings.filter(
          (finding) => !baselineFingerprints.has(finding.fingerprint)
        );
        const comparison = {
          kind: "mobiloop-security-comparison",
          comparedAt: new Date().toISOString(),
          baselineSummary: baseline.summary,
          currentSummary: current.summary,
          resolved,
          remaining,
          introduced
        };
        const comparisonPath = await writeArtifactJson(
          config,
          "security",
          "scan-comparison",
          comparison
        );
        return jsonResponse({ ...comparison, comparisonPath });
      }
    },
    {
      name: "security.release_gate",
      description:
        "Evaluate a MobiLoop security report against a severity threshold before release or merge.",
      inputSchema: objectSchema(
        {
          reportPath: stringSchema,
          failAtOrAbove: enumSchema(["critical", "high", "medium", "low"])
        },
        ["reportPath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const report = await readAnySecurityReport(
          resolveWorkspacePathAllowArtifacts(config, requireString(args, "reportPath"))
        );
        const failAtOrAbove = stringEnum(
          args,
          "failAtOrAbove",
          ["critical", "high", "medium", "low"] as const,
          "high"
        );
        const blocked = report.findings.filter(
          (finding) => severityRank(finding.severity) >= severityRank(failAtOrAbove)
        );
        return jsonResponse({
          kind: "mobiloop-security-release-gate",
          passed: blocked.length === 0,
          failAtOrAbove,
          summary: report.summary ?? summarize(report.findings),
          blocked
        });
      }
    },
    {
      name: "security.scan_dependencies",
      description:
        "Audit mobile lockfiles (package-lock.json, pubspec.lock, Podfile.lock, gradle.lockfile) for insecure URLs, unpinned/git refs, and known vulnerable or deprecated packages.",
      inputSchema: objectSchema({ paths: arraySchema(stringSchema) }),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const paths = optionalStringArray(args, "paths");
        const report = await scanDependencies(config, paths);
        const reportPath = await writeArtifactJson(config, "security", "dependency-scan", report);
        return jsonResponse({ ...report, reportPath });
      }
    },
    {
      name: "security.inspect_binary",
      description:
        "Inspect an .apk, .aab, or .ipa archive safely without external tools for signing, debug artifacts, manifest/plist issues, and embedded secrets.",
      inputSchema: objectSchema({ binaryPath: stringSchema }, ["binaryPath"]),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const binaryPath = resolveWorkspacePathAllowArtifacts(
          config,
          requireString(args, "binaryPath")
        );
        const report = await inspectBinary(config, binaryPath);
        const reportPath = await writeArtifactJson(config, "security", "binary-inspection", report);
        return jsonResponse({ ...report, reportPath });
      }
    },
    {
      name: "security.export_sarif",
      description: "Convert a MobiLoop security report JSON into standard SARIF 2.1.0 format.",
      inputSchema: objectSchema({ reportPath: stringSchema, outputPath: stringSchema }, [
        "reportPath"
      ]),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const reportPath = resolveWorkspacePathAllowArtifacts(
          config,
          requireString(args, "reportPath")
        );
        const report = await readAnySecurityReport(reportPath);
        const sarif = buildSarifDocument(report);
        const serialized = `${JSON.stringify(sarif, null, 2)}\n`;
        const outputPath = optionalString(args, "outputPath");
        let sarifPath: string;
        if (outputPath) {
          sarifPath = resolveWorkspacePathAllowArtifacts(config, outputPath);
          await fs.mkdir(path.dirname(sarifPath), { recursive: true });
          await fs.writeFile(
            sarifPath,
            config.redactArtifacts ? redactText(serialized) : serialized,
            "utf8"
          );
        } else {
          sarifPath = await writeArtifactText(
            config,
            "security",
            "security-report",
            "sarif",
            serialized
          );
        }
        const run = sarif.runs[0];
        return jsonResponse({
          sarifPath,
          resultCount: run.results.length,
          ruleCount: run.tool.driver.rules.length
        });
      }
    },
    {
      name: "security.check_runtime_android",
      description:
        "Run read-only dynamic runtime security checks against an installed Android app via adb dumpsys (debuggable, backup, cleartext, exported components, dangerous permissions, FLAG_SECURE).",
      inputSchema: objectSchema(
        {
          packageName: stringSchema,
          serial: stringSchema,
          checkScreenSecureFlag: booleanSchema
        },
        ["packageName"]
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const packageName = requireString(args, "packageName");
        if (!ANDROID_PACKAGE_NAME_PATTERN.test(packageName)) {
          throw new Error(`Invalid Android packageName: ${packageName}`);
        }
        const serial = optionalString(args, "serial");
        const checkScreenSecureFlag = optionalBoolean(args, "checkScreenSecureFlag") ?? true;
        const report = await checkRuntimeAndroid(
          config,
          packageName,
          serial,
          checkScreenSecureFlag
        );
        const reportPath = await writeArtifactJson(
          config,
          "security",
          "runtime-android-scan",
          report
        );
        return jsonResponse({ ...report, reportPath });
      }
    }
  ];
}

async function scanSource(
  config: ServerConfig,
  configuredPaths: string[] | undefined,
  maxFiles: number
): Promise<SecurityReport> {
  const roots = (configuredPaths ?? [config.workspaceRoot]).map((entry) =>
    configuredPaths ? resolveWorkspacePath(config, entry) : entry
  );
  const files: string[] = [];
  let skippedFiles = 0;
  for (const root of roots) {
    skippedFiles += await collectSourceFiles(config, root, files, maxFiles);
  }
  const findings: SecurityFinding[] = [];
  let scannedFiles = 0;
  for (const filePath of files) {
    const stat = await fs.stat(filePath).catch(() => undefined);
    if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) {
      skippedFiles += 1;
      continue;
    }
    const source = await fs.readFile(filePath, "utf8").catch(() => undefined);
    if (source === undefined || source.includes("\u0000")) {
      skippedFiles += 1;
      continue;
    }
    scannedFiles += 1;
    findings.push(...findFindings(config, filePath, source));
  }
  sortFindings(findings);
  return {
    kind: "mobiloop-security-scan",
    scannedAt: new Date().toISOString(),
    workspaceRoot: config.workspaceRoot,
    scannedFiles,
    skippedFiles,
    findings,
    summary: summarize(findings)
  };
}

async function collectSourceFiles(
  config: ServerConfig,
  root: string,
  files: string[],
  maxFiles: number
): Promise<number> {
  if (root !== config.workspaceRoot && isPathForbidden(config, root)) {
    return 1;
  }
  const stat = await fs.lstat(root).catch(() => undefined);
  if (!stat || stat.isSymbolicLink()) return 1;
  if (stat.isFile()) {
    if (
      stat.size <= MAX_FILE_BYTES &&
      SOURCE_EXTENSIONS.has(path.extname(root).toLowerCase()) &&
      files.length < maxFiles
    ) {
      files.push(root);
      return 0;
    }
    return 1;
  }
  if (!stat.isDirectory()) return 1;

  let skipped = 0;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (let index = 0; index < entries.length; index += 1) {
    if (files.length >= maxFiles) {
      return skipped + (entries.length - index);
    }
    const entry = entries[index];
    const entryPath = path.join(root, entry.name);
    if (
      entry.isSymbolicLink() ||
      (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) ||
      isPathForbidden(config, entryPath)
    ) {
      skipped += 1;
      continue;
    }
    skipped += await collectSourceFiles(config, entryPath, files, maxFiles);
  }
  return skipped;
}

function createFindingRecorder(relativePath: string, lines: string[]) {
  const findings: SecurityFinding[] = [];
  const occurrenceCounts = new Map<string, number>();

  const add = (
    id: string,
    severity: Severity,
    masvsId: string,
    cwe: string,
    title: string,
    line: number,
    remediation: string,
    evidenceOverride?: string
  ) => {
    const rawEvidence = evidenceOverride ?? lines[line - 1] ?? "";
    const evidence = redactText(rawEvidence.trim().slice(0, 240));
    const normalizedEvidence = evidence.replace(/\s+/g, " ").trim();
    const baseKey = `${id}:${relativePath}:${normalizedEvidence}`;
    const occurrence = occurrenceCounts.get(baseKey) ?? 0;
    occurrenceCounts.set(baseKey, occurrence + 1);
    const fingerprintInput = occurrence === 0 ? baseKey : `${baseKey}#${occurrence}`;
    findings.push({
      id,
      severity,
      masvsId,
      cwe,
      title,
      path: relativePath,
      line,
      evidence,
      remediation,
      fingerprint: createHash("sha256").update(fingerprintInput).digest("hex").slice(0, 16)
    });
  };

  return { findings, add };
}

function findFindings(config: ServerConfig, filePath: string, source: string): SecurityFinding[] {
  const relativePath = toWorkspaceRelative(config, filePath);
  const lines = source.split(/\r?\n/);
  const { findings, add } = createFindingRecorder(relativePath, lines);
  const baseName = path.basename(filePath);
  const ext = path.extname(filePath).toLowerCase();

  // Hard-coded credentials & private keys
  forEachMatch(source, HARDCODED_CREDENTIAL_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-HARDCODED-CREDENTIAL",
      "critical",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Hard-coded credential",
      line,
      "Remove the credential, rotate it, and load it from a platform-approved secret store."
    )
  );
  forEachMatch(source, PEM_PRIVATE_KEY_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-HARDCODED-CREDENTIAL",
      "critical",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Hard-coded PEM private key",
      line,
      "Remove the embedded private key from source control, rotate it, and provision keys securely."
    )
  );
  forEachMatch(source, LITERAL_SECRET_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-LITERAL-SECRET",
      "high",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Literal secret-like value",
      line,
      "Use runtime secret injection and avoid committing credentials or session material."
    )
  );

  // Cleartext network transport
  const transportSource = /\.(?:plist|xml|entitlements)$/i.test(filePath)
    ? withoutStandardXmlMetadata(source)
    : /\.properties$/i.test(filePath)
      ? source.replace(/^[\t ]*[#!].*$/gm, (match) => " ".repeat(match.length))
      : source;
  forEachMatch(transportSource, CLEARTEXT_HTTP_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-CLEARTEXT-TRANSPORT",
      "high",
      "MASVS-NETWORK-1",
      "CWE-319",
      "Potential cleartext network transport",
      line,
      "Use HTTPS and pin or validate certificates where the threat model requires it."
    )
  );

  // Multi-line aware insecure local storage
  for (const lineNumber of findInsecureStorageLines(lines)) {
    add(
      "MOBILOOP-INSECURE-LOCAL-STORAGE",
      "high",
      "MASVS-STORAGE-1",
      "CWE-312",
      "Sensitive value may use general local storage",
      lineNumber,
      "Store credentials in Keychain, Android Keystore, or an encrypted platform-backed store."
    );
  }

  // Expanded sensitive logging
  forEachMatch(
    source,
    /(?:console\.log|Log\.[divew]|Timber\.[divew]|debugPrint|NSLog|os_log|print)\s*\([^\n]{0,140}(?:\b|_)(?:token|password|secret|session)(?:\b|_)/gi,
    (_match, line) =>
      add(
        "MOBILOOP-SENSITIVE-LOGGING",
        "medium",
        "MASVS-STORAGE-2",
        "CWE-532",
        "Sensitive value may be written to logs",
        line,
        "Remove sensitive logging and verify release builds suppress diagnostic output."
      )
  );

  // Android WebView JavaScript bridge risk
  if (
    /(?:setJavaScriptEnabled\s*\(\s*true\s*\)|javaScriptEnabled\s*=\s*true)/i.test(source) &&
    /\baddJavascriptInterface\s*\(/i.test(source)
  ) {
    forEachMatch(source, /\baddJavascriptInterface\s*\(/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-WEBVIEW-JS-BRIDGE",
        "high",
        "MASVS-PLATFORM-2",
        "CWE-749",
        "Android WebView enables JavaScript with a native JS bridge",
        line,
        "Restrict loaded origins to trusted HTTPS URLs, minimize @JavascriptInterface surface, and validate all bridged inputs."
      )
    );
  }

  // WebView SSL error bypass
  forEachMatch(source, /\bonReceivedSslError\b[\s\S]{0,400}\.proceed\s*\(\s*\)/g, (_match, line) =>
    add(
      "MOBILOOP-WEBVIEW-SSL-BYPASS",
      "critical",
      "MASVS-NETWORK-1",
      "CWE-295",
      "WebView ignores TLS/SSL certificate errors via proceed()",
      line,
      "Never call handler.proceed() on SSL errors; cancel the request and enforce strict TLS certificate validation."
    )
  );

  // Weak cryptography
  forEachMatch(
    source,
    /(?:MessageDigest\.getInstance\s*\(\s*["'](?:MD5|SHA-?1)["']\s*\)|Cipher\.getInstance\s*\(\s*["']AES\/ECB[^"']*["']\s*\))/gi,
    (_match, line) =>
      add(
        "MOBILOOP-WEAK-CRYPTO",
        "medium",
        "MASVS-CRYPTO-1",
        "CWE-327",
        "Weak cryptographic algorithm or insecure cipher mode",
        line,
        "Use SHA-256/SHA-512 for hashing and authenticated encryption such as AES/GCM/NoPadding."
      )
  );

  // SQL injection via rawQuery concatenation or template interpolation
  forEachMatch(
    source,
    /\brawQuery\s*\(\s*(?:[^,)\n]*\+[^,)\n]*|["'`][^"'`\n]*\$[A-Za-z_{][^"'`\n]*["'`])/g,
    (_match, line) =>
      add(
        "MOBILOOP-SQL-INJECTION",
        "high",
        "MASVS-CODE-4",
        "CWE-89",
        "Potential SQL injection in rawQuery()",
        line,
        "Use parameterized SQL queries with '?' placeholders and bind arguments separately."
      )
  );

  // AndroidManifest.xml checks
  if (baseName === "AndroidManifest.xml") {
    const manifestSource = withoutStandardXmlMetadata(source);
    forEachMatch(manifestSource, /android:debuggable\s*=\s*["']true["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-DEBUGGABLE",
        "high",
        "MASVS-RESILIENCE-2",
        "CWE-489",
        "Android app is debuggable",
        line,
        "Ensure release manifests set debuggable to false and verify the signed release artifact."
      )
    );
    forEachMatch(
      manifestSource,
      /android:usesCleartextTraffic\s*=\s*["']true["']/gi,
      (_match, line) =>
        add(
          "MOBILOOP-ANDROID-CLEARTEXT",
          "high",
          "MASVS-NETWORK-1",
          "CWE-319",
          "Android manifest permits cleartext traffic",
          line,
          "Disable cleartext traffic or narrowly scope a network security exception."
        )
    );
    forEachMatch(manifestSource, /android:allowBackup\s*=\s*["']true["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-BACKUP",
        "medium",
        "MASVS-STORAGE-2",
        "CWE-530",
        "Android backup is enabled",
        line,
        "Disable backup for sensitive data or confirm encrypted backup and exclusion rules."
      )
    );
    forEachMatch(manifestSource, /android:exported\s*=\s*["']true["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-EXPORTED",
        "medium",
        "MASVS-PLATFORM-1",
        "CWE-926",
        "Exported Android component needs review",
        line,
        "Require permissions and validate all external intents, extras, and deep-link inputs."
      )
    );
  }

  // Android network_security_config.xml checks
  if (
    ext === ".xml" &&
    (baseName.toLowerCase().includes("network_security_config") ||
      /<network-security-config\b/i.test(source))
  ) {
    const nscSource = withoutStandardXmlMetadata(source);
    forEachMatch(nscSource, /<certificates\b[^>]*\bsrc\s*=\s*["']user["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-USER-CA",
        "high",
        "MASVS-NETWORK-2",
        "CWE-295",
        "Android network security config trusts user-installed CAs",
        line,
        "Remove user CA trust anchors from release network_security_config.xml or scope them strictly to debug-overrides."
      )
    );
    forEachMatch(nscSource, /\bcleartextTrafficPermitted\s*=\s*["']true["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-NSC-CLEARTEXT",
        "high",
        "MASVS-NETWORK-1",
        "CWE-319",
        "Android network security config permits cleartext traffic",
        line,
        "Set cleartextTrafficPermitted to false and enforce HTTPS across all domains."
      )
    );
  }

  // iOS Info.plist checks
  if (baseName === "Info.plist") {
    const plistSource = withoutStandardXmlMetadata(source);
    forEachMatch(plistSource, /<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-ATS-DISABLED",
        "high",
        "MASVS-NETWORK-1",
        "CWE-319",
        "iOS App Transport Security is broadly disabled",
        line,
        "Remove NSAllowsArbitraryLoads and add only narrowly justified ATS exceptions."
      )
    );
    forEachMatch(
      plistSource,
      /<key>NSExceptionAllowsInsecureHTTPLoads<\/key>\s*<true\/>/gi,
      (_match, line) =>
        add(
          "MOBILOOP-IOS-ATS-EXCEPTION",
          "high",
          "MASVS-NETWORK-1",
          "CWE-319",
          "iOS ATS domain exception permits insecure HTTP loads",
          line,
          "Migrate the excepted domain to HTTPS and remove NSExceptionAllowsInsecureHTTPLoads."
        )
    );
    forEachMatch(
      plistSource,
      /<key>NSAllowsArbitraryLoadsInWebContent<\/key>\s*<true\/>/gi,
      (_match, line) =>
        add(
          "MOBILOOP-IOS-ATS-WEBVIEW",
          "medium",
          "MASVS-NETWORK-1",
          "CWE-319",
          "iOS ATS arbitrary loads enabled for web content",
          line,
          "Remove NSAllowsArbitraryLoadsInWebContent unless required for a general-purpose browser."
        )
    );
    forEachMatch(plistSource, /<key>UIFileSharingEnabled<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-FILE-SHARING",
        "medium",
        "MASVS-STORAGE-2",
        "CWE-552",
        "iOS file sharing is enabled",
        line,
        "Confirm shared documents contain no private application or user data."
      )
    );
  }

  // iOS entitlements checks
  if (ext === ".entitlements") {
    const entitlementsSource = withoutStandardXmlMetadata(source);
    forEachMatch(entitlementsSource, /<key>get-task-allow<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-GET-TASK-ALLOW",
        "medium",
        "MASVS-RESILIENCE-2",
        "CWE-489",
        "iOS get-task-allow entitlement is enabled",
        line,
        "Ensure release builds and provisioning profiles disable get-task-allow so debuggers cannot attach."
      )
    );
  }

  // Deprecated iOS UIWebView usage
  if (IOS_SOURCE_EXTENSIONS.has(ext)) {
    forEachMatch(source, /\bUIWebView\b/g, (_match, line) =>
      add(
        "MOBILOOP-IOS-DEPRECATED-UIWEBVIEW",
        "medium",
        "MASVS-PLATFORM-2",
        "CWE-477",
        "Deprecated UIWebView API usage",
        line,
        "Migrate from deprecated UIWebView to WKWebView with modern security controls."
      )
    );
  }

  return findings;
}

function findInsecureStorageLines(lines: string[]): number[] {
  const matchedLines: number[] = [];
  const storageApiRegex = /\b(?:AsyncStorage|SharedPreferences|UserDefaults|Hive|MMKV)\b/;
  const sensitiveKeyRegex = /(?:\b|_)(?:token|password|secret|session)(?:\b|_)/i;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (
      !storageApiRegex.test(line) ||
      trimmed.startsWith("import ") ||
      trimmed.startsWith("from ") ||
      trimmed.startsWith("package ") ||
      trimmed.startsWith("//") ||
      trimmed.startsWith("*")
    ) {
      continue;
    }
    const windowText = lines.slice(index, Math.min(lines.length, index + 3)).join("\n");
    if (sensitiveKeyRegex.test(windowText)) {
      matchedLines.push(index + 1);
    }
  }
  return matchedLines;
}

async function scanDependencies(
  config: ServerConfig,
  configuredPaths: string[] | undefined
): Promise<{
  kind: "mobiloop-dependency-scan";
  scannedAt: string;
  workspaceRoot: string;
  lockfiles: string[];
  dependencyCount: number;
  dependencies: DependencyEntry[];
  findings: SecurityFinding[];
  summary: Record<Severity, number>;
}> {
  const roots = (configuredPaths ?? [config.workspaceRoot]).map((entry) =>
    configuredPaths ? resolveWorkspacePath(config, entry) : entry
  );
  const lockfilePaths: string[] = [];
  for (const root of roots) {
    await collectLockfiles(config, root, lockfilePaths);
  }

  const dependencies: DependencyEntry[] = [];
  const findings: SecurityFinding[] = [];
  const relativeLockfiles: string[] = [];

  for (const lockfilePath of lockfilePaths) {
    const stat = await fs.stat(lockfilePath).catch(() => undefined);
    if (!stat || !stat.isFile() || stat.size > 10 * MAX_FILE_BYTES) continue;
    const content = await fs.readFile(lockfilePath, "utf8").catch(() => undefined);
    if (content === undefined) continue;
    const relativePath = toWorkspaceRelative(config, lockfilePath);
    relativeLockfiles.push(relativePath);
    const parsed = parseLockfile(path.basename(lockfilePath), relativePath, content);
    dependencies.push(...parsed.dependencies);
    findings.push(...auditDependencies(relativePath, parsed.dependencies, parsed.extraRisks));
  }

  sortFindings(findings);
  return {
    kind: "mobiloop-dependency-scan",
    scannedAt: new Date().toISOString(),
    workspaceRoot: config.workspaceRoot,
    lockfiles: relativeLockfiles,
    dependencyCount: dependencies.length,
    dependencies,
    findings,
    summary: summarize(findings)
  };
}

async function collectLockfiles(
  config: ServerConfig,
  root: string,
  lockfiles: string[]
): Promise<void> {
  if (root !== config.workspaceRoot && isPathForbidden(config, root)) return;
  const stat = await fs.lstat(root).catch(() => undefined);
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isFile()) {
    if (LOCKFILE_NAMES.has(path.basename(root))) {
      lockfiles.push(root);
    }
    return;
  }
  if (!stat.isDirectory()) return;
  const entries = await fs.readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    if (
      entry.isSymbolicLink() ||
      (entry.isDirectory() && IGNORED_DIRECTORIES.has(entry.name)) ||
      isPathForbidden(config, entryPath)
    ) {
      continue;
    }
    await collectLockfiles(config, entryPath, lockfiles);
  }
}

interface ParsedLockfile {
  dependencies: DependencyEntry[];
  extraRisks: Array<{
    id: string;
    severity: Severity;
    masvsId: string;
    cwe: string;
    title: string;
    line: number;
    evidence: string;
    remediation: string;
  }>;
}

function parseLockfile(baseName: string, relativePath: string, content: string): ParsedLockfile {
  if (baseName === "package-lock.json") {
    return parsePackageLock(relativePath, content);
  }
  if (baseName === "pubspec.lock") {
    return parsePubspecLock(relativePath, content);
  }
  if (baseName === "Podfile.lock") {
    return parsePodfileLock(relativePath, content);
  }
  if (baseName === "gradle.lockfile") {
    return parseGradleLockfile(relativePath, content);
  }
  return { dependencies: [], extraRisks: [] };
}

function parsePackageLock(source: string, content: string): ParsedLockfile {
  const dependencies: DependencyEntry[] = [];
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(content) as Record<string, unknown>;
  } catch {
    return { dependencies, extraRisks: [] };
  }

  const seen = new Set<string>();
  const packages = parsed.packages;
  if (packages && typeof packages === "object" && !Array.isArray(packages)) {
    for (const [pkgPath, rawEntry] of Object.entries(packages as Record<string, unknown>)) {
      if (pkgPath === "" || !rawEntry || typeof rawEntry !== "object") continue;
      const entry = rawEntry as Record<string, unknown>;
      const segments = pkgPath.split("node_modules/");
      const inferredName = segments[segments.length - 1];
      const name =
        typeof entry.name === "string" && entry.name.length > 0 ? entry.name : inferredName;
      const version = typeof entry.version === "string" ? entry.version : "";
      const resolved = typeof entry.resolved === "string" ? entry.resolved : undefined;
      if (!name) continue;
      const key = `${name}@${version}@${resolved ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      dependencies.push({ name, version, ecosystem: "npm", source, resolved });
    }
  } else if (
    parsed.dependencies &&
    typeof parsed.dependencies === "object" &&
    !Array.isArray(parsed.dependencies)
  ) {
    const visitDeps = (map: Record<string, unknown>) => {
      for (const [name, rawEntry] of Object.entries(map)) {
        if (!rawEntry || typeof rawEntry !== "object") continue;
        const entry = rawEntry as Record<string, unknown>;
        const version = typeof entry.version === "string" ? entry.version : "";
        const resolved = typeof entry.resolved === "string" ? entry.resolved : undefined;
        const key = `${name}@${version}@${resolved ?? ""}`;
        if (!seen.has(key)) {
          seen.add(key);
          dependencies.push({ name, version, ecosystem: "npm", source, resolved });
        }
        if (entry.dependencies && typeof entry.dependencies === "object") {
          visitDeps(entry.dependencies as Record<string, unknown>);
        }
      }
    };
    visitDeps(parsed.dependencies as Record<string, unknown>);
  }

  return { dependencies, extraRisks: [] };
}

function parsePubspecLock(source: string, content: string): ParsedLockfile {
  const dependencies: DependencyEntry[] = [];
  const lines = content.split(/\r?\n/);
  let inPackages = false;
  let currentName: string | undefined;
  let currentVersion = "";
  let currentSourceType = "";
  let currentUrl: string | undefined;

  const flush = () => {
    if (!currentName) return;
    const resolved =
      currentUrl ??
      (currentSourceType === "git" || currentSourceType === "path"
        ? `${currentSourceType}:`
        : undefined);
    dependencies.push({
      name: currentName,
      version: currentVersion,
      ecosystem: "pub",
      source,
      resolved
    });
    currentName = undefined;
    currentVersion = "";
    currentSourceType = "";
    currentUrl = undefined;
  };

  for (const line of lines) {
    if (/^packages:\s*$/.test(line)) {
      inPackages = true;
      continue;
    }
    if (inPackages && /^\S/.test(line) && !line.trim().startsWith("#")) {
      flush();
      inPackages = false;
      continue;
    }
    if (!inPackages) continue;

    const pkgMatch = /^ {2}([A-Za-z0-9_.-]+):\s*$/.exec(line);
    if (pkgMatch) {
      flush();
      currentName = pkgMatch[1];
      continue;
    }
    if (!currentName) continue;

    const versionMatch = /^\s+version:\s*["']?([^"'\s]+)["']?/.exec(line);
    if (versionMatch) {
      currentVersion = versionMatch[1];
      continue;
    }
    const sourceMatch = /^\s+source:\s*["']?([^"'\s]+)["']?/.exec(line);
    if (sourceMatch) {
      currentSourceType = sourceMatch[1];
      continue;
    }
    const urlMatch = /^\s+url:\s*["']?([^"'\s]+)["']?/.exec(line);
    if (urlMatch) {
      currentUrl = urlMatch[1];
    }
  }
  flush();
  return { dependencies, extraRisks: [] };
}

function parsePodfileLock(source: string, content: string): ParsedLockfile {
  const dependencies: DependencyEntry[] = [];
  const extraRisks: ParsedLockfile["extraRisks"] = [];
  const lines = content.split(/\r?\n/);
  let section = "";

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const sectionMatch = /^([A-Z][A-Z ]+):\s*$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1];
      continue;
    }
    if (section === "PODS") {
      const podMatch = /^ {2}- ([^\s(]+)\s+\(([^)]+)\)/.exec(line);
      if (podMatch) {
        const rawName = podMatch[1].replace(/^["']|["']$/g, "");
        const rootName = rawName.split("/")[0];
        dependencies.push({
          name: rootName,
          version: podMatch[2],
          ecosystem: "cocoapods",
          source
        });
      }
    } else if (section === "EXTERNAL SOURCES" || section === "CHECKOUT OPTIONS") {
      if (/:http\s*=>|http:\/\/(?!localhost\b|127\.0\.0\.1\b)/i.test(line)) {
        extraRisks.push({
          id: "MOBILOOP-DEP-INSECURE-URL",
          severity: "high",
          masvsId: "MASVS-NETWORK-1",
          cwe: "CWE-319",
          title: "CocoaPods dependency uses cleartext HTTP URL",
          line: index + 1,
          evidence: line.trim(),
          remediation: "Use HTTPS URLs with pinned versions or commit hashes for CocoaPods sources."
        });
      } else if (/:git\s*=>/i.test(line) && !/:commit\s*=>/i.test(line)) {
        extraRisks.push({
          id: "MOBILOOP-DEP-UNPINNED",
          severity: "medium",
          masvsId: "MASVS-CODE-2",
          cwe: "CWE-1104",
          title: "CocoaPods external git dependency is not pinned to a commit",
          line: index + 1,
          evidence: line.trim(),
          remediation: "Pin external git pods to an immutable commit hash or released version."
        });
      }
    }
  }
  return { dependencies, extraRisks };
}

function parseGradleLockfile(source: string, content: string): ParsedLockfile {
  const dependencies: DependencyEntry[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("empty=")) continue;
    const coordinate = line.split("=")[0];
    const parts = coordinate.split(":");
    if (parts.length < 3) continue;
    const name = `${parts[0]}:${parts[1]}`;
    const version = parts.slice(2).join(":");
    dependencies.push({ name, version, ecosystem: "gradle", source });
  }
  return { dependencies, extraRisks: [] };
}

function auditDependencies(
  relativePath: string,
  dependencies: DependencyEntry[],
  extraRisks: ParsedLockfile["extraRisks"]
): SecurityFinding[] {
  const { findings, add } = createFindingRecorder(relativePath, []);

  for (const risk of extraRisks) {
    add(
      risk.id,
      risk.severity,
      risk.masvsId,
      risk.cwe,
      risk.title,
      risk.line,
      risk.remediation,
      risk.evidence
    );
  }

  for (const dep of dependencies) {
    const resolved = dep.resolved ?? "";
    if (/^http:\/\/(?!localhost\b|127\.0\.0\.1\b|\[::1\])/i.test(resolved)) {
      add(
        "MOBILOOP-DEP-INSECURE-URL",
        "high",
        "MASVS-NETWORK-1",
        "CWE-319",
        `Dependency '${dep.name}' resolves over insecure HTTP`,
        1,
        "Switch the package registry or dependency URL to HTTPS and regenerate the lockfile.",
        `${dep.name}@${dep.version} (${resolved})`
      );
    }

    const versionLower = dep.version.trim().toLowerCase();
    const isUnpinned =
      versionLower === "" ||
      versionLower === "*" ||
      versionLower === "latest" ||
      versionLower === "any" ||
      versionLower.endsWith("-snapshot") ||
      versionLower.includes("+") ||
      /^(?:git(?:\+https?|\+ssh)?:|github:|ssh:|file:|http:)/i.test(versionLower) ||
      /^(?:git(?:\+https?|\+ssh)?:|github:|git:\/\/)/i.test(resolved);

    if (isUnpinned) {
      add(
        "MOBILOOP-DEP-UNPINNED",
        "medium",
        "MASVS-CODE-2",
        "CWE-1104",
        `Unpinned or mutable dependency '${dep.name}'`,
        1,
        "Pin dependencies to exact immutable release versions in the lockfile.",
        `${dep.name}@${dep.version || "unversioned"}${resolved ? ` (${resolved})` : ""}`
      );
    }

    for (const advisory of DEPENDENCY_ADVISORIES) {
      if (advisory.ecosystem !== dep.ecosystem) continue;
      if (advisory.packageName.toLowerCase() !== dep.name.toLowerCase()) continue;
      if (!advisory.belowVersion || isVersionLessThan(dep.version, advisory.belowVersion)) {
        add(
          advisory.id,
          advisory.severity,
          advisory.masvsId,
          advisory.cwe,
          advisory.title,
          1,
          advisory.remediation,
          `${dep.name}@${dep.version}`
        );
      }
    }
  }

  return findings;
}

function isVersionLessThan(actual: string, target: string): boolean {
  const actualParts = parseSemverTuple(actual);
  const targetParts = parseSemverTuple(target);
  if (!actualParts || !targetParts) return false;
  for (let index = 0; index < 3; index += 1) {
    if (actualParts[index] < targetParts[index]) return true;
    if (actualParts[index] > targetParts[index]) return false;
  }
  return false;
}

function parseSemverTuple(raw: string): [number, number, number] | undefined {
  const cleaned = raw.trim().replace(/^[v^~>=<\s]+/, "");
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(cleaned);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2] ?? "0"), Number(match[3] ?? "0")];
}

async function inspectBinary(
  config: ServerConfig,
  binaryPath: string
): Promise<{
  kind: "mobiloop-binary-inspection";
  inspectedAt: string;
  binaryPath: string;
  binaryType: BinaryType;
  entryCount: number;
  truncatedEntries: boolean;
  signed: boolean;
  dexCount: number;
  hasNetworkSecurityConfig: boolean;
  inspectedTextEntries: number;
  findings: SecurityFinding[];
  summary: Record<Severity, number>;
}> {
  const stat = await fs.stat(binaryPath).catch(() => undefined);
  if (!stat || !stat.isFile()) {
    throw new Error(`Binary archive not found: ${binaryPath}`);
  }
  const ext = path.extname(binaryPath).toLowerCase();
  if (ext !== ".apk" && ext !== ".aab" && ext !== ".ipa") {
    throw new Error(`Unsupported binary extension '${ext}'. Expected .apk, .aab, or .ipa`);
  }

  const displayBinaryPath = isInsideWorkspaceSafe(config, binaryPath)
    ? toWorkspaceRelative(config, binaryPath)
    : path.basename(binaryPath);

  const zipfile = await openZip(binaryPath);
  const findings: SecurityFinding[] = [];
  const entryNames: string[] = [];
  let truncatedEntries = false;
  let inspectedTextEntries = 0;
  let totalBytesRead = 0;
  let hasAndroidManifest = false;
  let hasAabManifest = false;
  let hasBundleConfig = false;
  let hasApkV1Signature = false;
  let hasIpaInfoPlist = false;
  let hasIpaCodeSignature = false;
  let hasIpaProvisioning = false;
  let hasNetworkSecurityConfig = false;
  let dexCount = 0;
  let reportedDsymLeak = false;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (err) reject(err);
        else resolve();
      };

      zipfile.on("error", (err: Error) => finish(err));
      zipfile.on("end", () => finish());
      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        if (entryNames.length >= MAX_ARCHIVE_ENTRIES) {
          truncatedEntries = true;
          finish();
          return;
        }
        const normalizedName = entry.fileName.replace(/\\/g, "/");
        entryNames.push(normalizedName);

        if (/(?:^|\/)\.\.(?:\/|$)/.test(normalizedName) || normalizedName.startsWith("/")) {
          const rec = createFindingRecorder(`${displayBinaryPath}!/${normalizedName}`, []);
          rec.add(
            "MOBILOOP-BINARY-ZIP-SLIP",
            "high",
            "MASVS-CODE-4",
            "CWE-22",
            "Archive contains path traversal entry",
            1,
            "Rebuild the archive without relative '..' or absolute entry paths.",
            normalizedName
          );
          findings.push(...rec.findings);
        }

        if (normalizedName === "AndroidManifest.xml") hasAndroidManifest = true;
        if (normalizedName === "base/manifest/AndroidManifest.xml") hasAabManifest = true;
        if (normalizedName === "BundleConfig.pb") hasBundleConfig = true;
        if (/^META-INF\/[^/]+\.(?:RSA|DSA|EC)$/i.test(normalizedName)) hasApkV1Signature = true;
        if (/^(?:base\/dex\/)?classes\d*\.dex$/i.test(normalizedName)) dexCount += 1;
        if (/^res\/xml\/.*network_security_config.*\.xml$/i.test(normalizedName)) {
          hasNetworkSecurityConfig = true;
        }
        if (/^Payload\/[^/]+\.app\/Info\.plist$/i.test(normalizedName)) hasIpaInfoPlist = true;
        if (/^Payload\/[^/]+\.app\/_CodeSignature\/CodeResources$/i.test(normalizedName)) {
          hasIpaCodeSignature = true;
        }
        if (/^Payload\/[^/]+\.app\/embedded\.mobileprovision$/i.test(normalizedName)) {
          hasIpaProvisioning = true;
        }

        if (/^lib\/[^/]+\/(?:gdbserver|gdb\.setup|libjdwp\.so)$/i.test(normalizedName)) {
          const rec = createFindingRecorder(`${displayBinaryPath}!/${normalizedName}`, []);
          rec.add(
            "MOBILOOP-BINARY-DEBUG-ARTIFACTS",
            "high",
            "MASVS-RESILIENCE-2",
            "CWE-489",
            "Debug binary artifact packaged inside mobile archive",
            1,
            "Strip native debuggers (gdbserver/libjdwp) from release APK/AAB builds.",
            normalizedName
          );
          findings.push(...rec.findings);
        }

        if (!reportedDsymLeak && /\.dSYM(?:\/|$)/i.test(normalizedName)) {
          reportedDsymLeak = true;
          const rec = createFindingRecorder(`${displayBinaryPath}!/${normalizedName}`, []);
          rec.add(
            "MOBILOOP-BINARY-DSYM-LEAKAGE",
            "medium",
            "MASVS-RESILIENCE-2",
            "CWE-489",
            "Debug symbol bundle (.dSYM) packaged inside IPA",
            1,
            "Exclude .dSYM symbol bundles from the IPA archive and upload them separately to crash reporting.",
            normalizedName
          );
          findings.push(...rec.findings);
        }

        const shouldInspectText =
          !normalizedName.endsWith("/") &&
          inspectedTextEntries < MAX_INSPECTED_TEXT_FILES &&
          entry.uncompressedSize <= MAX_ENTRY_READ_BYTES &&
          totalBytesRead < MAX_TOTAL_ARCHIVE_READ_BYTES &&
          isInspectableArchiveTextEntry(normalizedName);

        if (!shouldInspectText) {
          zipfile.readEntry();
          return;
        }

        inspectedTextEntries += 1;
        readZipEntryBounded(
          zipfile,
          entry,
          Math.min(MAX_ENTRY_READ_BYTES, MAX_TOTAL_ARCHIVE_READ_BYTES - totalBytesRead)
        )
          .then((buffer) => {
            totalBytesRead += buffer.length;
            if (buffer.length > 0 && !buffer.includes(0)) {
              const text = buffer.toString("utf8");
              findings.push(
                ...scanArchiveEntryText(
                  `${displayBinaryPath}!/${normalizedName}`,
                  normalizedName,
                  text
                )
              );
            }
            zipfile.readEntry();
          })
          .catch(() => {
            // Skip unreadable/corrupt individual entry without failing the whole archive scan.
            zipfile.readEntry();
          });
      });

      zipfile.readEntry();
    });
  } finally {
    try {
      zipfile.close();
    } catch {
      // Ignore already-closed archive.
    }
  }

  const binaryType: BinaryType =
    ext === ".ipa" ? "ipa" : ext === ".aab" || (hasAabManifest && hasBundleConfig) ? "aab" : "apk";

  let signed: boolean;
  if (binaryType === "apk") {
    signed = hasApkV1Signature;
    if (!hasAndroidManifest) {
      const rec = createFindingRecorder(displayBinaryPath, []);
      rec.add(
        "MOBILOOP-BINARY-MISSING-MANIFEST",
        "high",
        "MASVS-CODE-1",
        "CWE-345",
        "APK archive is missing AndroidManifest.xml",
        1,
        "Verify the APK build artifact integrity before distribution.",
        displayBinaryPath
      );
      findings.push(...rec.findings);
    }
    if (!hasApkV1Signature) {
      const rec = createFindingRecorder(displayBinaryPath, []);
      rec.add(
        "MOBILOOP-BINARY-UNSIGNED",
        "medium",
        "MASVS-CODE-1",
        "CWE-345",
        "APK does not contain v1 META-INF signature files",
        1,
        "Sign release APKs with a release keystore and verify v2/v3 APK Signature Scheme via apksigner.",
        displayBinaryPath
      );
      findings.push(...rec.findings);
    }
  } else if (binaryType === "aab") {
    signed = hasApkV1Signature;
    if (!hasAabManifest) {
      const rec = createFindingRecorder(displayBinaryPath, []);
      rec.add(
        "MOBILOOP-BINARY-MISSING-MANIFEST",
        "high",
        "MASVS-CODE-1",
        "CWE-345",
        "AAB archive is missing base/manifest/AndroidManifest.xml",
        1,
        "Verify the Android App Bundle build artifact before upload.",
        displayBinaryPath
      );
      findings.push(...rec.findings);
    }
  } else {
    signed = hasIpaCodeSignature || hasIpaProvisioning;
    if (!hasIpaInfoPlist) {
      const rec = createFindingRecorder(displayBinaryPath, []);
      rec.add(
        "MOBILOOP-BINARY-MISSING-PLIST",
        "high",
        "MASVS-CODE-1",
        "CWE-345",
        "IPA archive is missing Payload/*.app/Info.plist",
        1,
        "Verify the iOS archive structure before distribution.",
        displayBinaryPath
      );
      findings.push(...rec.findings);
    }
    if (!hasIpaCodeSignature) {
      const rec = createFindingRecorder(displayBinaryPath, []);
      rec.add(
        "MOBILOOP-BINARY-UNSIGNED",
        "medium",
        "MASVS-CODE-1",
        "CWE-345",
        "IPA archive is missing _CodeSignature/CodeResources",
        1,
        "Sign the iOS app bundle with a valid distribution certificate and provisioning profile.",
        displayBinaryPath
      );
      findings.push(...rec.findings);
    }
  }

  sortFindings(findings);
  return {
    kind: "mobiloop-binary-inspection",
    inspectedAt: new Date().toISOString(),
    binaryPath: displayBinaryPath,
    binaryType,
    entryCount: entryNames.length,
    truncatedEntries,
    signed,
    dexCount,
    hasNetworkSecurityConfig,
    inspectedTextEntries,
    findings,
    summary: summarize(findings)
  };
}

function isInspectableArchiveTextEntry(normalizedName: string): boolean {
  const lower = normalizedName.toLowerCase();
  const isTextExt =
    /\.(?:json|xml|plist|txt|properties|yaml|yml|cfg|conf|env|js|entitlements|mobileprovision)$/.test(
      lower
    );
  if (!isTextExt) return false;
  if (lower.startsWith("assets/") || lower.startsWith("res/raw/")) return true;
  if (lower.startsWith("res/xml/") && lower.includes("network_security_config")) return true;
  if (/^payload\/[^/]+\.app\//i.test(normalizedName)) return true;
  return false;
}

function scanArchiveEntryText(
  findingPath: string,
  entryName: string,
  text: string
): SecurityFinding[] {
  const lines = text.split(/\r?\n/);
  const { findings, add } = createFindingRecorder(findingPath, lines);
  const lowerName = entryName.toLowerCase();

  forEachMatch(text, HARDCODED_CREDENTIAL_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-BINARY-EMBEDDED-CREDENTIAL",
      "critical",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Hard-coded credential embedded in packaged binary asset",
      line,
      "Remove embedded credentials from packaged assets and rotate the exposed secret."
    )
  );
  forEachMatch(text, PEM_PRIVATE_KEY_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-BINARY-EMBEDDED-CREDENTIAL",
      "critical",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Private key embedded in packaged binary asset",
      line,
      "Remove private keys from application packages and rotate affected keys immediately."
    )
  );
  forEachMatch(text, LITERAL_SECRET_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-BINARY-EMBEDDED-SECRET",
      "high",
      "MASVS-STORAGE-1",
      "CWE-798",
      "Secret-like literal embedded in packaged binary asset",
      line,
      "Remove static secrets from bundled configuration files and fetch session tokens dynamically."
    )
  );

  const transportText = /\.(?:plist|xml|entitlements|mobileprovision)$/i.test(lowerName)
    ? withoutStandardXmlMetadata(text)
    : text;
  forEachMatch(transportText, CLEARTEXT_HTTP_PATTERN, (_match, line) =>
    add(
      "MOBILOOP-CLEARTEXT-TRANSPORT",
      "high",
      "MASVS-NETWORK-1",
      "CWE-319",
      "Cleartext HTTP endpoint embedded in packaged asset",
      line,
      "Replace HTTP endpoints with HTTPS before releasing the binary."
    )
  );

  if (lowerName.includes("network_security_config") && lowerName.endsWith(".xml")) {
    const nscText = withoutStandardXmlMetadata(text);
    forEachMatch(nscText, /<certificates\b[^>]*\bsrc\s*=\s*["']user["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-USER-CA",
        "high",
        "MASVS-NETWORK-2",
        "CWE-295",
        "Packaged Android network security config trusts user-installed CAs",
        line,
        "Remove user CA trust anchors from release builds."
      )
    );
    forEachMatch(nscText, /\bcleartextTrafficPermitted\s*=\s*["']true["']/gi, (_match, line) =>
      add(
        "MOBILOOP-ANDROID-NSC-CLEARTEXT",
        "high",
        "MASVS-NETWORK-1",
        "CWE-319",
        "Packaged Android network security config permits cleartext traffic",
        line,
        "Set cleartextTrafficPermitted to false for release builds."
      )
    );
  }

  if (lowerName.endsWith("/info.plist") || lowerName === "info.plist") {
    const plistText = withoutStandardXmlMetadata(text);
    forEachMatch(plistText, /<key>NSAllowsArbitraryLoads<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-ATS-DISABLED",
        "high",
        "MASVS-NETWORK-1",
        "CWE-319",
        "Packaged Info.plist broadly disables iOS App Transport Security",
        line,
        "Remove NSAllowsArbitraryLoads from release Info.plist."
      )
    );
    forEachMatch(
      plistText,
      /<key>NSExceptionAllowsInsecureHTTPLoads<\/key>\s*<true\/>/gi,
      (_match, line) =>
        add(
          "MOBILOOP-IOS-ATS-EXCEPTION",
          "high",
          "MASVS-NETWORK-1",
          "CWE-319",
          "Packaged Info.plist permits insecure HTTP loads for an excepted domain",
          line,
          "Migrate the excepted domain to HTTPS and remove NSExceptionAllowsInsecureHTTPLoads."
        )
    );
    forEachMatch(plistText, /<key>UIFileSharingEnabled<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-FILE-SHARING",
        "medium",
        "MASVS-STORAGE-2",
        "CWE-552",
        "Packaged Info.plist enables iOS file sharing",
        line,
        "Disable UIFileSharingEnabled unless document sharing is an intentional feature."
      )
    );
  }

  if (lowerName.endsWith(".entitlements") || lowerName.endsWith("embedded.mobileprovision")) {
    forEachMatch(text, /<key>get-task-allow<\/key>\s*<true\/>/gi, (_match, line) =>
      add(
        "MOBILOOP-IOS-GET-TASK-ALLOW",
        "medium",
        "MASVS-RESILIENCE-2",
        "CWE-489",
        "Packaged iOS provisioning/entitlements enables get-task-allow",
        line,
        "Use a release/distribution provisioning profile with get-task-allow set to false."
      )
    );
  }

  return findings;
}

function openZip(filePath: string): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: false }, (err, zipfile) => {
      if (err || !zipfile) {
        reject(err ?? new Error(`Unable to open ZIP archive: ${filePath}`));
        return;
      }
      resolve(zipfile);
    });
  });
}

function readZipEntryBounded(
  zipfile: yauzl.ZipFile,
  entry: yauzl.Entry,
  maxBytes: number
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) {
        reject(err ?? new Error(`Failed to open archive entry: ${entry.fileName}`));
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      let done = false;

      const finish = (error?: Error) => {
        if (done) return;
        done = true;
        if (error) reject(error);
        else resolve(Buffer.concat(chunks, total));
      };

      stream.on("data", (chunk: Buffer) => {
        if (done) return;
        if (total + chunk.length > maxBytes) {
          const remaining = maxBytes - total;
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            total += remaining;
          }
          stream.destroy();
          finish();
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      stream.on("end", () => finish());
      stream.on("error", (streamErr: Error) => finish(streamErr));
    });
  });
}

function isInsideWorkspaceSafe(config: ServerConfig, resolvedPath: string): boolean {
  const rel = path.relative(config.workspaceRoot, resolvedPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function buildSarifDocument(report: GenericSecurityReport) {
  const rulesById = new Map<
    string,
    {
      id: string;
      name: string;
      shortDescription: { text: string };
      help: { text: string };
      defaultConfiguration: { level: "error" | "warning" | "note" };
      properties: {
        severity: Severity;
        masvsId: string;
        cwe: string;
        tags: string[];
      };
    }
  >();

  const results = report.findings.map((finding) => {
    const masvsId = finding.masvsId || "MASVS-CODE-1";
    const cwe = finding.cwe || "CWE-693";
    const level = sarifLevel(finding.severity);
    if (!rulesById.has(finding.id)) {
      rulesById.set(finding.id, {
        id: finding.id,
        name: finding.id,
        shortDescription: { text: finding.title },
        help: { text: finding.remediation },
        defaultConfiguration: { level },
        properties: {
          severity: finding.severity,
          masvsId,
          cwe,
          tags: ["security", "mobile", masvsId, cwe]
        }
      });
    }
    return {
      ruleId: finding.id,
      level,
      message: {
        text: `${finding.title}. ${finding.remediation}`
      },
      locations: [
        {
          physicalLocation: {
            artifactLocation: {
              uri: finding.path.replace(/\\/g, "/")
            },
            region: {
              startLine: Math.max(1, finding.line || 1)
            }
          }
        }
      ],
      fingerprints: {
        primaryLocationLineHash: finding.fingerprint
      },
      partialFingerprints: {
        primaryLocationLineHash: finding.fingerprint
      },
      properties: {
        severity: finding.severity,
        masvsId,
        cwe,
        evidence: finding.evidence
      }
    };
  });

  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "MobiLoop Security Engine",
            informationUri: "https://enessubass.github.io/mobiloop-mcp/",
            rules: [...rulesById.values()]
          }
        },
        results
      }
    ]
  };
}

function sarifLevel(severity: Severity): "error" | "warning" | "note" {
  if (severity === "critical" || severity === "high") return "error";
  if (severity === "medium") return "warning";
  return "note";
}

function withoutStandardXmlMetadata(source: string): string {
  // Mask only standard declaration contexts, preserving evidence line numbers.
  const mask = (match: string) => match.replace(/[^\r\n]/g, " ");
  return source
    .replace(/<!--[\s\S]*?-->/g, mask)
    .replace(
      /<!DOCTYPE\s+plist\s+PUBLIC\s+(["'])-\/\/Apple\/\/DTD PLIST 1\.0\/\/EN\1\s+(["'])http:\/\/www\.apple\.com\/DTDs\/PropertyList-1\.0\.dtd\2\s*>/g,
      mask
    )
    .replace(
      /\bxmlns(?::[A-Za-z_][\w.-]*)?\s*=\s*(["'])http:\/\/schemas\.android\.com\/(?:apk\/res\/(?:android|auto)|tools)\1/g,
      mask
    );
}

function createTestPlan(report: SecurityReport): Record<string, unknown> {
  const ids = new Set(report.findings.map((finding) => finding.id));
  const tests = [
    testCase(
      "SEC-001",
      "Release transport verification",
      "high",
      "Run the release build through login and API flows; capture traffic and verify no cleartext request is emitted.",
      "All remote traffic uses TLS and invalid certificates are rejected."
    ),
    testCase(
      "SEC-002",
      "Authentication boundary checks",
      "high",
      "Exercise unauthenticated launch, logout, expired-token, and account-switch paths on an emulator or device.",
      "Protected screens and APIs reject missing, expired, or cross-account credentials."
    ),
    testCase(
      "SEC-003",
      "Sensitive-data persistence review",
      "high",
      "Inspect app storage after login, logout, and process restart using platform tools.",
      "Tokens and credentials are absent from general preferences, logs, screenshots, and backups."
    )
  ];
  if (
    ids.has("MOBILOOP-ANDROID-CLEARTEXT") ||
    ids.has("MOBILOOP-ANDROID-DEBUGGABLE") ||
    ids.has("MOBILOOP-ANDROID-USER-CA") ||
    ids.has("MOBILOOP-ANDROID-NSC-CLEARTEXT")
  ) {
    tests.push(
      testCase(
        "SEC-101",
        "Android release manifest gate",
        "high",
        "Build a release APK and inspect the merged manifest or package metadata.",
        "The release artifact is not debuggable and does not permit broad cleartext traffic."
      )
    );
  }
  if (ids.has("MOBILOOP-ANDROID-BACKUP") || ids.has("MOBILOOP-ANDROID-EXPORTED")) {
    tests.push(
      testCase(
        "SEC-102",
        "Android component and backup validation",
        "medium",
        "Attempt external intents against exported components and validate backup/exclusion behavior on a test device.",
        "Untrusted intents are rejected and sensitive data is not recoverable through backup."
      )
    );
  }
  if (
    ids.has("MOBILOOP-IOS-ATS-DISABLED") ||
    ids.has("MOBILOOP-IOS-ATS-EXCEPTION") ||
    ids.has("MOBILOOP-IOS-FILE-SHARING")
  ) {
    tests.push(
      testCase(
        "SEC-201",
        "iOS transport and file-sharing validation",
        "high",
        "Install a release build, test a plaintext endpoint, and inspect Files-app exposure.",
        "ATS blocks plaintext traffic and shared files do not disclose private data."
      )
    );
  }
  if (ids.has("MOBILOOP-SENSITIVE-LOGGING")) {
    tests.push(
      testCase(
        "SEC-301",
        "Runtime log redaction",
        "medium",
        "Capture Android logcat or iOS simulator logs while authenticating and failing requests.",
        "Logs contain no credentials, tokens, passwords, or session identifiers."
      )
    );
  }
  if (ids.has("MOBILOOP-ANDROID-WEBVIEW-JS-BRIDGE") || ids.has("MOBILOOP-WEBVIEW-SSL-BYPASS")) {
    tests.push(
      testCase(
        "SEC-401",
        "WebView origin and TLS validation",
        "critical",
        "Load an untrusted origin and a self-signed TLS endpoint inside the app WebView.",
        "Untrusted certificates are rejected and JavaScript bridges are inaccessible to third-party origins."
      )
    );
  }
  return {
    kind: "mobiloop-security-test-plan",
    generatedAt: new Date().toISOString(),
    sourceReportSummary: report.summary,
    tests
  };
}

function testCase(
  id: string,
  title: string,
  severity: Severity,
  procedure: string,
  expected: string
) {
  return { id, title, severity, procedure, expected };
}

async function readSecurityReport(filePath: string): Promise<SecurityReport> {
  const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as Partial<SecurityReport>;
  if (
    parsed.kind !== "mobiloop-security-scan" ||
    !Array.isArray(parsed.findings) ||
    !parsed.summary
  ) {
    throw new Error("reportPath must reference a MobiLoop security.scan_source JSON report");
  }
  return parsed as SecurityReport;
}

async function readAnySecurityReport(filePath: string): Promise<GenericSecurityReport> {
  const parsed = JSON.parse(await fs.readFile(filePath, "utf8")) as Partial<GenericSecurityReport>;
  const supportedKinds = new Set([
    "mobiloop-security-scan",
    "mobiloop-dependency-scan",
    "mobiloop-binary-inspection",
    "mobiloop-runtime-security-scan"
  ]);
  if (
    typeof parsed.kind !== "string" ||
    !supportedKinds.has(parsed.kind) ||
    !Array.isArray(parsed.findings)
  ) {
    throw new Error(
      "reportPath must reference a MobiLoop security scan, dependency scan, binary inspection, or runtime security scan JSON report"
    );
  }
  return parsed as GenericSecurityReport;
}

async function checkRuntimeAndroid(
  config: ServerConfig,
  packageName: string,
  serial: string | undefined,
  checkScreenSecureFlag: boolean
): Promise<RuntimeAndroidSecurityReport> {
  const serialArgs = serial ? ["-s", serial] : [];
  const pkgResult = await runCommand(
    config.adbPath,
    [...serialArgs, "shell", "dumpsys", "package", packageName],
    {
      cwd: config.workspaceRoot,
      config,
      allowFailure: true
    }
  );

  const combinedPkgOutput = `${pkgResult.stdout}\n${pkgResult.stderr}`;
  if (
    /Unable to find package:/i.test(combinedPkgOutput) ||
    (pkgResult.exitCode !== 0 && pkgResult.stdout.trim().length === 0) ||
    pkgResult.stdout.trim().length === 0
  ) {
    const detail = (pkgResult.stderr.trim() || pkgResult.stdout.trim()).slice(0, 400);
    throw new Error(
      `Android package '${packageName}' not found or dumpsys package failed${detail ? `: ${detail}` : ""}`
    );
  }

  let windowStdout: string | undefined;
  if (checkScreenSecureFlag) {
    const winResult = await runCommand(
      config.adbPath,
      [...serialArgs, "shell", "dumpsys", "window", "windows"],
      {
        cwd: config.workspaceRoot,
        config,
        allowFailure: true
      }
    );
    if (winResult.stdout.trim().length > 0) {
      windowStdout = winResult.stdout;
    }
  }

  let rawDumpsys = pkgResult.stdout;
  let windowLineOffset = 0;
  if (windowStdout !== undefined) {
    const separator = rawDumpsys.endsWith("\n") ? "\n" : "\n\n";
    const prefix = `${rawDumpsys}${separator}=== dumpsys window windows ===\n`;
    windowLineOffset = prefix.split(/\r?\n/).length - 1;
    rawDumpsys = `${prefix}${windowStdout}`;
  }

  const rawDumpsysPath = await writeArtifactText(
    config,
    "security",
    "runtime-android-dumpsys",
    "txt",
    redactText(rawDumpsys)
  );

  const findingPath = `adb://${packageName}/dumpsys`;
  const allLines = rawDumpsys.split(/\r?\n/);
  const { findings, add } = createFindingRecorder(findingPath, allLines);

  analyzeRuntimePackageDumpsys(packageName, pkgResult.stdout.split(/\r?\n/), add);

  if (windowStdout !== undefined) {
    analyzeRuntimeWindowDumpsys(packageName, windowStdout.split(/\r?\n/), windowLineOffset, add);
  }

  sortFindings(findings);
  return {
    kind: "mobiloop-runtime-security-scan",
    scannedAt: new Date().toISOString(),
    packageName,
    serial,
    findings,
    summary: summarize(findings),
    rawDumpsysPath
  };
}

type FindingAdder = ReturnType<typeof createFindingRecorder>["add"];

function analyzeRuntimePackageDumpsys(
  packageName: string,
  lines: string[],
  add: FindingAdder
): void {
  const flagFirstLines = new Map<string, number>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    for (const match of line.matchAll(/\b(?:pkgFlags|privateFlags|flags)\s*=\s*\[([^\]]*)\]/gi)) {
      const tokens = match[1]
        .trim()
        .split(/\s+/)
        .map((token) => token.toUpperCase());
      for (const flag of ["DEBUGGABLE", "ALLOW_BACKUP", "USES_CLEARTEXT_TRAFFIC", "TEST_ONLY"]) {
        if (tokens.includes(flag) && !flagFirstLines.has(flag)) {
          flagFirstLines.set(flag, index + 1);
        }
      }
    }
  }

  const debuggableLine = flagFirstLines.get("DEBUGGABLE");
  if (debuggableLine !== undefined) {
    add(
      "MOBILOOP-RUNTIME-DEBUGGABLE",
      "critical",
      "MASVS-RESILIENCE-2",
      "CWE-489",
      "Installed Android app is debuggable at runtime",
      debuggableLine,
      'Set android:debuggable="false" for release builds and verify the signed release artifact before distribution.'
    );
  }

  const allowBackupLine = flagFirstLines.get("ALLOW_BACKUP");
  if (allowBackupLine !== undefined) {
    add(
      "MOBILOOP-RUNTIME-ALLOW-BACKUP",
      "medium",
      "MASVS-STORAGE-2",
      "CWE-921",
      "Installed Android app permits backup (ALLOW_BACKUP)",
      allowBackupLine,
      'Set android:allowBackup="false" or enforce strict fullBackupContent/dataExtractionRules exclusions for sensitive data.'
    );
  }

  const cleartextLine = flagFirstLines.get("USES_CLEARTEXT_TRAFFIC");
  if (cleartextLine !== undefined) {
    add(
      "MOBILOOP-RUNTIME-CLEARTEXT",
      "high",
      "MASVS-NETWORK-1",
      "CWE-319",
      "Installed Android app permits cleartext network traffic",
      cleartextLine,
      "Disable android:usesCleartextTraffic and enforce HTTPS via network_security_config.xml."
    );
  }

  const testOnlyLine = flagFirstLines.get("TEST_ONLY");
  if (testOnlyLine !== undefined) {
    add(
      "MOBILOOP-RUNTIME-TEST-ONLY",
      "low",
      "MASVS-CODE-2",
      "CWE-489",
      "Installed Android app has TEST_ONLY flag enabled",
      testOnlyLine,
      'Ensure release builds are not packaged with android:testOnly="true" or IDE test-only flags.'
    );
  }

  // Exported components without a protecting permission (excluding MAIN/LAUNCHER activity)
  const launcherComponents = collectLauncherComponents(packageName, lines);
  const reportedComponents = new Set<string>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!/\bexported\s*=\s*true\b/i.test(line)) continue;

    const lineIndent = leadingSpaces(line);
    let headerIndex = index;
    let componentName = extractComponentName(packageName, line);

    if (!componentName) {
      let targetIndent = lineIndent;
      for (let prev = index - 1; prev >= 0; prev -= 1) {
        const prevLine = lines[prev];
        const prevTrimmed = prevLine.trim();
        if (!prevTrimmed) break;
        const prevIndent = leadingSpaces(prevLine);
        if (prevIndent < targetIndent) {
          targetIndent = prevIndent;
          if (isDumpsysSectionHeader(prevTrimmed)) break;
          const candidate = extractComponentName(packageName, prevLine);
          if (candidate) {
            componentName = candidate;
            headerIndex = prev;
            break;
          }
        }
      }
    }

    const foreignMatch = /(?:^|[\s{(])([A-Za-z][A-Za-z0-9_.]*)\/\.?[A-Za-z0-9_.$]+/.exec(
      lines[headerIndex]
    );
    if (foreignMatch && foreignMatch[1] !== packageName) {
      continue;
    }

    const headerIndent = leadingSpaces(lines[headerIndex]);
    const blockLines = [lines[headerIndex]];
    for (let next = headerIndex + 1; next < lines.length; next += 1) {
      const nextLine = lines[next];
      if (!nextLine.trim()) break;
      if (leadingSpaces(nextLine) <= headerIndent) break;
      blockLines.push(nextLine);
    }
    const blockText = blockLines.join("\n");

    const normalized = componentName
      ? normalizeComponentName(packageName, componentName)
      : undefined;

    if (
      (normalized && launcherComponents.has(normalized)) ||
      /\bandroid\.intent\.action\.MAIN\b/i.test(blockText) ||
      /\bandroid\.intent\.category\.LAUNCHER\b/i.test(blockText)
    ) {
      continue;
    }

    if (hasProtectingPermission(blockText)) {
      continue;
    }

    const dedupKey = normalized ?? `line:${index + 1}`;
    if (reportedComponents.has(dedupKey)) {
      continue;
    }
    reportedComponents.add(dedupKey);

    const displayComponent = normalized ?? line.trim();
    add(
      "MOBILOOP-RUNTIME-EXPORTED-COMPONENT",
      "medium",
      "MASVS-PLATFORM-1",
      "CWE-926",
      `Exported Android component without protecting permission: ${displayComponent}`,
      index + 1,
      'Set android:exported="false" if external access is unnecessary, or require a signature/custom android:permission and validate all incoming intents.',
      normalized ? `${normalized} (exported=true, no permission)` : line.trim()
    );
  }

  // Granted high-privilege runtime permissions
  const dangerousSet = new Set<string>(DANGEROUS_ANDROID_PERMISSIONS);
  const grantedDangerous: string[] = [];
  const seenGranted = new Set<string>();
  let firstDangerousLine = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = /\b(android\.permission\.[A-Z0-9_]+)\s*:\s*granted\s*=\s*true\b/i.exec(line);
    if (!match) continue;
    const permName = match[1];
    const canonical = [...dangerousSet].find(
      (entry) => entry.toLowerCase() === permName.toLowerCase()
    );
    if (!canonical || seenGranted.has(canonical)) continue;
    seenGranted.add(canonical);
    grantedDangerous.push(canonical);
    if (firstDangerousLine === 0) {
      firstDangerousLine = index + 1;
    }
  }

  if (grantedDangerous.length > 0) {
    add(
      "MOBILOOP-RUNTIME-DANGEROUS-PERMISSIONS",
      "low",
      "MASVS-PLATFORM-1",
      "CWE-250",
      "High-privilege runtime permissions granted to installed Android app",
      firstDangerousLine,
      "Review granted high-privilege permissions for least privilege, remove unnecessary permissions from AndroidManifest.xml, and request sensitive permissions just-in-time.",
      `Granted sensitive permissions: ${grantedDangerous.join(", ")}`
    );
  }
}

function analyzeRuntimeWindowDumpsys(
  packageName: string,
  lines: string[],
  lineOffset: number,
  add: FindingAdder
): void {
  const pkgPrefixRegex = new RegExp(`(?:^|[\\s{(/])${escapeRegExp(packageName)}\\/[A-Za-z0-9_.$]+`);
  const pkgAttrExactRegex = new RegExp(`\\bpackage=${escapeRegExp(packageName)}(?![A-Za-z0-9_.])`);
  const reportedWindows = new Set<string>();

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!/^\s*(?:Window\s+#\d+\s+)?Window\{[^}]+\}/.test(line)) {
      continue;
    }

    const headerIndent = leadingSpaces(line);
    const blockLines = [line];
    let next = index + 1;
    while (next < lines.length) {
      const nextLine = lines[next];
      if (!nextLine.trim()) {
        next += 1;
        continue;
      }
      if (/^\s*(?:Window\s+#\d+\s+)?Window\{[^}]+\}/.test(nextLine)) {
        break;
      }
      if (leadingSpaces(nextLine) <= headerIndent) {
        break;
      }
      blockLines.push(nextLine);
      next += 1;
    }

    const blockText = blockLines.join("\n");
    const pkgAttrMatch = /\bpackage=([A-Za-z][A-Za-z0-9_.]*)/.exec(blockText);
    if (pkgAttrMatch && pkgAttrMatch[1] !== packageName) {
      index = next - 1;
      continue;
    }

    const matchesPackage = pkgAttrExactRegex.test(blockText) || pkgPrefixRegex.test(line);
    if (!matchesPackage) {
      index = next - 1;
      continue;
    }

    if (/\bmRemoved=true\b/i.test(blockText) || /\bmViewVisibility=0x8\b/i.test(blockText)) {
      index = next - 1;
      continue;
    }

    const hasFlagSecure =
      /\bFLAG_SECURE\b/i.test(blockText) || /\bfl=[^\n}]*\bSECURE\b/.test(blockText);

    if (!hasFlagSecure) {
      const headerEvidence = line.trim();
      if (!reportedWindows.has(headerEvidence)) {
        reportedWindows.add(headerEvidence);
        add(
          "MOBILOOP-RUNTIME-MISSING-FLAG-SECURE",
          "low",
          "MASVS-STORAGE-2",
          "CWE-200",
          "Active Android window does not set FLAG_SECURE",
          lineOffset + index + 1,
          "Set WindowManager.LayoutParams.FLAG_SECURE on sensitive activities to prevent screenshots, screen recording, and recent-apps thumbnail leakage.",
          headerEvidence
        );
      }
    }

    index = next - 1;
  }
}

function collectLauncherComponents(packageName: string, lines: string[]): Set<string> {
  const launcherComponents = new Set<string>();
  let inMainActionBlockIndent: number | null = null;
  let currentComponent: { name: string; indent: number } | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      inMainActionBlockIndent = null;
      currentComponent = null;
      continue;
    }
    const indent = leadingSpaces(line);

    if (inMainActionBlockIndent !== null && indent <= inMainActionBlockIndent) {
      inMainActionBlockIndent = null;
    }
    if (currentComponent !== null && indent <= currentComponent.indent) {
      currentComponent = null;
    }

    if (/^android\.intent\.action\.MAIN\s*:/i.test(trimmed)) {
      inMainActionBlockIndent = indent;
      continue;
    }

    const comp = extractComponentName(packageName, line);
    if (comp) {
      const normalized = normalizeComponentName(packageName, comp);
      if (
        inMainActionBlockIndent !== null ||
        /\bandroid\.intent\.action\.MAIN\b/i.test(line) ||
        /\bandroid\.intent\.category\.LAUNCHER\b/i.test(line)
      ) {
        launcherComponents.add(normalized);
      }
      currentComponent = { name: normalized, indent };
      continue;
    }

    if (
      currentComponent &&
      (/\bandroid\.intent\.action\.MAIN\b/i.test(line) ||
        /\bandroid\.intent\.category\.LAUNCHER\b/i.test(line))
    ) {
      launcherComponents.add(currentComponent.name);
    }
  }

  return launcherComponents;
}

function extractComponentName(packageName: string, line: string): string | undefined {
  const escapedPkg = escapeRegExp(packageName);
  const slashMatch = new RegExp(
    `(?:^|[\\s{(:])(${escapedPkg}\\/\\.?[A-Za-z0-9_.$]+)(?=[\\s}):,]|$)`
  ).exec(line);
  if (slashMatch) {
    return slashMatch[1];
  }
  const classMatch = new RegExp(
    `(?:^|[\\s{(])(${escapedPkg}\\.(?:[a-z0-9_]+\\.)*[A-Z][A-Za-z0-9_$]*)(?=[\\s}):,]|$)`
  ).exec(line);
  if (classMatch) {
    return classMatch[1];
  }
  return undefined;
}

function normalizeComponentName(packageName: string, raw: string): string {
  const slashIndex = raw.indexOf("/");
  if (slashIndex !== -1) {
    const pkg = raw.slice(0, slashIndex);
    const cls = raw.slice(slashIndex + 1);
    if (cls.startsWith(`${pkg}.`)) {
      return `${pkg}/${cls.slice(pkg.length)}`;
    }
    return `${pkg}/${cls}`;
  }
  if (raw.startsWith(`${packageName}.`)) {
    return `${packageName}/${raw.slice(packageName.length)}`;
  }
  return raw;
}

function hasProtectingPermission(blockText: string): boolean {
  if (/\bpermission\s*=\s*(?!null\b|none\b|""|''|\s|$)([A-Za-z0-9_.$]+)/i.test(blockText)) {
    return true;
  }
  const hasReadPerm = /\breadPermission\s*=\s*(?!null\b|none\b|""|''|\s|$)([A-Za-z0-9_.$]+)/i.test(
    blockText
  );
  const hasWritePerm =
    /\bwritePermission\s*=\s*(?!null\b|none\b|""|''|\s|$)([A-Za-z0-9_.$]+)/i.test(blockText);
  return hasReadPerm && hasWritePerm;
}

function isDumpsysSectionHeader(trimmed: string): boolean {
  return /^(?:Activities|Services|Receivers|Providers|Registered ContentProviders|ContentProvider Authorities|Packages|Activity Resolver Table|Service Resolver Table|Receiver Resolver Table):$/i.test(
    trimmed
  );
}

function leadingSpaces(line: string): number {
  let count = 0;
  while (count < line.length && (line[count] === " " || line[count] === "\t")) {
    count += line[count] === "\t" ? 2 : 1;
  }
  return count;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function forEachMatch(
  source: string,
  pattern: RegExp,
  callback: (match: string, line: number) => void
): void {
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    callback(match[0], source.slice(0, index).split("\n").length);
  }
}

function boundedMaxFiles(value: number | undefined): number {
  return Math.max(1, Math.min(value ?? DEFAULT_MAX_FILES, MAX_FILES));
}

function sortFindings(findings: SecurityFinding[]): void {
  findings.sort((left, right) => {
    const severity = severityRank(right.severity) - severityRank(left.severity);
    return severity || left.path.localeCompare(right.path) || left.line - right.line;
  });
}

function summarize(findings: SecurityFinding[]): Record<Severity, number> {
  return findings.reduce(
    (summary, finding) => ({ ...summary, [finding.severity]: summary[finding.severity] + 1 }),
    { critical: 0, high: 0, medium: 0, low: 0 } as Record<Severity, number>
  );
}

function severityRank(severity: Severity): number {
  return { low: 1, medium: 2, high: 3, critical: 4 }[severity];
}
