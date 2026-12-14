import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";
import { McpTool, ServerConfig, jsonResponse } from "../types.js";
import { arraySchema, booleanSchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import { AppiumClient } from "../utils/appium-client.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString
} from "../utils/validation.js";
import { resolveWorkspacePath, resolveWorkspacePathAllowArtifacts } from "../utils/path-guard.js";
import { runCommand } from "../utils/shell.js";
import { writeArtifactBuffer, writeArtifactJson, writeArtifactText } from "../utils/artifacts.js";
import { assertApiAllowed } from "../utils/api-allowlist.js";
import { classifyLogcat } from "../utils/log-classifier.js";
import {
  getNetworkCaptureSession,
  readCapturedExchanges,
  startNetworkCapture,
  stopNetworkCapture
} from "../utils/network-capture.js";

const MAX_API_RESPONSE_BYTES = 2 * 1024 * 1024;
const IOS_INTERACTIVE_PATTERN =
  /^XCUIElementType(?:Button|TextField|SecureTextField|Switch|Slider|Link|SearchField|Tab)$/;
const ANDROID_INTERACTIVE_PATTERN = /(?:Button|EditText|TextInput)/;

interface IgnoreRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface JsonAssertion {
  path: string;
  hasEquals: boolean;
  equals?: unknown;
  contains?: string;
  exists?: boolean;
}

interface JsonAssertionFailure {
  path: string;
  reason: string;
  expected?: unknown;
  actual?: unknown;
}

interface HeaderMismatch {
  header: string;
  expected: string;
  actual: string | null;
}

interface PerformanceMetrics {
  totalPssKb?: number;
  memoryMb?: number;
  javaHeapKb?: number;
  nativeHeapKb?: number;
  totalFrames?: number;
  jankyFrames?: number;
  jankRatio?: number;
  percentilesMs: {
    p50?: number;
    p90?: number;
    p95?: number;
    p99?: number;
  };
}

export function verifyTools(): McpTool[] {
  return [
    {
      name: "verify.assert_screen_contains_text",
      description: "Assert current Appium page source contains expected text.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          text: stringSchema
        },
        ["sessionId", "text"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const text = requireString(args, "text");
        const source = await new AppiumClient({ serverUrl }).pageSource(sessionId);
        return jsonResponse({
          passed: screenContainsVisibleText(source, text),
          text,
          serverUrl,
          sessionId
        });
      }
    },
    {
      name: "verify.assert_no_crash_in_logcat",
      description: "Assert logcat or a saved log file has no crash signatures.",
      inputSchema: objectSchema(
        {
          serial: stringSchema,
          packageName: stringSchema,
          logPath: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const serial = optionalString(args, "serial");
        const rawPackageName = optionalString(args, "packageName");
        const packageName =
          rawPackageName !== undefined ? validateAndroidPackageName(rawPackageName) : undefined;
        const logPath = optionalString(args, "logPath");
        const logText = logPath
          ? await fs.readFile(resolveWorkspacePathAllowArtifacts(config, logPath), "utf8")
          : await pullLogcat(config, serial, packageName);
        const classification = classifyLogcat(logText);
        const evidencePath = await writeArtifactText(
          config,
          "verification",
          "logcat-crash-check",
          "log",
          logText
        );
        return jsonResponse({
          passed: classification.appCrashFindings.length === 0,
          findings: classification.appCrashFindings.map(
            (finding) => `${finding.lineNumber}: ${finding.line}`
          ),
          classification: classification as never,
          automationHealthy: classification.automationFindings.length === 0,
          serial,
          packageName,
          evidencePath,
          evidence: {
            label: "logcat-crash-check",
            timestamp: new Date().toISOString(),
            logPath: evidencePath
          }
        });
      }
    },
    {
      name: "verify.assert_appium_session_healthy",
      description:
        "Assert the Appium session and page source are reachable, distinguishing automation failures from app crashes.",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const health = await new AppiumClient({ serverUrl }).sessionHealth(sessionId);
        return jsonResponse({
          passed: health.healthy,
          serverUrl,
          sessionId,
          health,
          status: health.healthy ? "passed" : "automation_error",
          likelyRootCause: health.healthy ? "" : health.detail,
          nextSuggestedAction: health.healthy
            ? ""
            : "Recreate the Appium session and verify the platform driver before changing app code."
        });
      }
    },
    {
      name: "verify.assert_api_response",
      description:
        "Call an API and assert status, latency, headers, body substrings, JSON path assertions, and optional GraphQL error absence.",
      inputSchema: objectSchema(
        {
          url: stringSchema,
          method: stringSchema,
          headers: { type: "object", additionalProperties: { type: "string" } },
          body: stringSchema,
          expectedStatus: numberSchema,
          bodyContains: arraySchema(stringSchema),
          timeoutMs: numberSchema,
          maxDurationMs: numberSchema,
          expectedHeaders: { type: "object", additionalProperties: { type: "string" } },
          jsonAssertions: arraySchema(
            objectSchema(
              {
                path: stringSchema,
                equals: {},
                contains: stringSchema,
                exists: booleanSchema
              },
              ["path"]
            )
          ),
          failOnGraphqlErrors: booleanSchema
        },
        ["url"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const url = requireString(args, "url");
        assertApiAllowed(url, config.apiAllowlist);
        const method = optionalString(args, "method") ?? "GET";
        const headers = normalizeHeaders(args.headers, "headers");
        const body = optionalString(args, "body");
        const expectedStatus = optionalNumber(args, "expectedStatus") ?? 200;
        const bodyContains = optionalStringArray(args, "bodyContains") ?? [];
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 15_000;
        const maxDurationMs = optionalNumber(args, "maxDurationMs");
        const expectedHeaders = normalizeHeaders(args.expectedHeaders, "expectedHeaders");
        const jsonAssertions = parseJsonAssertions(args.jsonAssertions);
        const failOnGraphqlErrors = optionalBoolean(args, "failOnGraphqlErrors") ?? false;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const started = Date.now();
        try {
          const response = await fetch(url, {
            method,
            headers,
            body,
            redirect: "error",
            signal: controller.signal
          });
          const { text: responseText, truncated } = await readLimitedText(
            response,
            MAX_API_RESPONSE_BYTES
          );
          const durationMs = Date.now() - started;
          const missing = bodyContains.filter((entry) => !responseText.includes(entry));
          const durationExceeded = maxDurationMs !== undefined && durationMs > maxDurationMs;

          const headerMismatches: HeaderMismatch[] = [];
          for (const [headerName, expectedValue] of Object.entries(expectedHeaders)) {
            const actualValue = response.headers.get(headerName);
            if (actualValue === null || !actualValue.includes(expectedValue)) {
              headerMismatches.push({
                header: headerName,
                expected: expectedValue,
                actual: actualValue
              });
            }
          }

          let parsedJson: unknown;
          let jsonParseError: string | undefined;
          if (jsonAssertions.length > 0 || failOnGraphqlErrors) {
            try {
              parsedJson = JSON.parse(responseText);
            } catch (error) {
              jsonParseError = error instanceof Error ? error.message : String(error);
            }
          }

          const jsonAssertionFailures: JsonAssertionFailure[] = [];
          if (jsonAssertions.length > 0) {
            if (jsonParseError !== undefined) {
              jsonAssertionFailures.push({
                path: "$",
                reason: `Response body is not valid JSON: ${jsonParseError}`
              });
            } else {
              for (const assertion of jsonAssertions) {
                const failure = evaluateJsonAssertion(parsedJson, assertion);
                if (failure) jsonAssertionFailures.push(failure);
              }
            }
          }

          const graphqlErrors: unknown[] = [];
          if (failOnGraphqlErrors) {
            if (jsonParseError !== undefined) {
              graphqlErrors.push({ message: `Response body is not valid JSON: ${jsonParseError}` });
            } else if (
              parsedJson &&
              typeof parsedJson === "object" &&
              !Array.isArray(parsedJson) &&
              Array.isArray((parsedJson as Record<string, unknown>).errors) &&
              ((parsedJson as Record<string, unknown>).errors as unknown[]).length > 0
            ) {
              graphqlErrors.push(...((parsedJson as Record<string, unknown>).errors as unknown[]));
            }
          }

          const evidencePath = await writeArtifactText(
            config,
            "verification",
            "api-response",
            "txt",
            responseText
          );
          const passed =
            response.status === expectedStatus &&
            missing.length === 0 &&
            !durationExceeded &&
            headerMismatches.length === 0 &&
            jsonAssertionFailures.length === 0 &&
            graphqlErrors.length === 0;

          return jsonResponse({
            passed,
            status: response.status,
            expectedStatus,
            missingBodySubstrings: missing,
            truncated,
            durationMs,
            maxDurationMs,
            durationExceeded,
            headerMismatches,
            jsonAssertionFailures,
            graphqlErrors,
            evidencePath
          });
        } finally {
          clearTimeout(timer);
        }
      }
    },
    {
      name: "verify.collect_evidence",
      description: "Collect screenshot, page source, and logcat evidence where available.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          serial: stringSchema,
          packageName: stringSchema,
          prefix: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = optionalString(args, "sessionId");
        const serial = optionalString(args, "serial");
        const rawPackageName = optionalString(args, "packageName");
        const packageName =
          rawPackageName !== undefined ? validateAndroidPackageName(rawPackageName) : undefined;
        const prefix = optionalString(args, "prefix") ?? "evidence";
        const evidence: Record<string, string> = {};
        if (sessionId) {
          const client = new AppiumClient({ serverUrl });
          evidence.screenshotPath = await client.saveScreenshot(config, sessionId, prefix);
          evidence.sourcePath = await client.savePageSource(config, sessionId, prefix);
        }
        const logs = await pullLogcat(config, serial, packageName).catch(
          (error) => `logcat unavailable: ${error instanceof Error ? error.message : String(error)}`
        );
        evidence.logPath = await writeArtifactText(config, "logs", `${prefix}-logcat`, "log", logs);
        const classification = classifyLogcat(logs);
        return jsonResponse({
          serverUrl,
          sessionId,
          serial,
          packageName,
          evidence: {
            label: prefix,
            timestamp: new Date().toISOString(),
            ...evidence
          },
          classification: classification as never,
          likelyRootCause: classification.likelyRootCause,
          nextSuggestedAction: classification.nextSuggestedAction,
          status: classification.status
        });
      }
    },
    {
      name: "verify.assert_navigation_reached",
      description: "Assert a navigation target by expected Appium page source text.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          expectedText: stringSchema,
          sourceEvidencePrefix: stringSchema
        },
        ["sessionId", "expectedText"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const expectedText = requireString(args, "expectedText");
        const prefix = optionalString(args, "sourceEvidencePrefix") ?? "navigation";
        const client = new AppiumClient({ serverUrl });
        const source = await client.pageSource(sessionId);
        const sourcePath = await writeArtifactText(config, "sources", prefix, "xml", source);
        return jsonResponse({
          passed: screenContainsVisibleText(source, expectedText),
          expectedText,
          sourcePath
        });
      }
    },
    {
      name: "verify.assert_accessibility_labels",
      description:
        "Assert visible clickable or input-like nodes have accessible labels (text, label, name, content-desc, hint, or optionally resource-id).",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          sourcePath: stringSchema,
          requireSpokenLabel: booleanSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const sourcePath = optionalString(args, "sourcePath");
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = optionalString(args, "sessionId");
        const requireSpokenLabel = optionalBoolean(args, "requireSpokenLabel") ?? false;
        if (!sourcePath && !sessionId) {
          throw new Error("sessionId or sourcePath is required");
        }
        const source = sourcePath
          ? await fs.readFile(resolveWorkspacePathAllowArtifacts(config, sourcePath), "utf8")
          : await new AppiumClient({ serverUrl }).pageSource(sessionId!);
        const findings = accessibilityFindings(source, requireSpokenLabel);
        const evidencePath = await writeArtifactText(
          config,
          "verification",
          "accessibility-label-check",
          "xml",
          source
        );
        return jsonResponse({
          passed: findings.length === 0,
          requireSpokenLabel,
          findings,
          evidencePath
        });
      }
    },
    {
      name: "verify.collect_performance_metrics",
      description:
        "Collect Android memory (dumpsys meminfo) and frame jank metrics (dumpsys gfxinfo) and evaluate optional performance thresholds.",
      inputSchema: objectSchema(
        {
          packageName: stringSchema,
          serial: stringSchema,
          maxMemoryMb: numberSchema,
          maxJankRatio: numberSchema
        },
        ["packageName"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const packageName = validateAndroidPackageName(requireString(args, "packageName"));
        const serial = optionalString(args, "serial");
        const maxMemoryMb = optionalNumber(args, "maxMemoryMb");
        const maxJankRatio = optionalNumber(args, "maxJankRatio");
        const serialArgs = serial ? ["-s", serial] : [];

        const memResult = await runCommand(
          config.adbPath,
          [...serialArgs, "shell", "dumpsys", "meminfo", packageName],
          { cwd: config.workspaceRoot, config, allowFailure: true }
        );
        const gfxResult = await runCommand(
          config.adbPath,
          [...serialArgs, "shell", "dumpsys", "gfxinfo", packageName],
          { cwd: config.workspaceRoot, config, allowFailure: true }
        );

        const memText = `${memResult.stdout}\n${memResult.stderr}`;
        const gfxText = `${gfxResult.stdout}\n${gfxResult.stderr}`;
        const metrics = parsePerformanceMetrics(memText, gfxText);

        const memoryPassed =
          maxMemoryMb === undefined ||
          (metrics.memoryMb !== undefined && metrics.memoryMb <= maxMemoryMb);
        const jankPassed =
          maxJankRatio === undefined ||
          (metrics.jankRatio !== undefined && metrics.jankRatio <= maxJankRatio);
        const anyCommandSucceeded = memResult.exitCode === 0 || gfxResult.exitCode === 0;
        const passed = anyCommandSucceeded && memoryPassed && jankPassed;

        const rawOutput = [
          `=== dumpsys meminfo ${packageName} (exit=${memResult.exitCode ?? "null"}) ===`,
          memText.trim(),
          "",
          `=== dumpsys gfxinfo ${packageName} (exit=${gfxResult.exitCode ?? "null"}) ===`,
          gfxText.trim()
        ].join("\n");
        const rawArtifactPath = await writeArtifactText(
          config,
          "verification",
          "performance-dumpsys",
          "txt",
          rawOutput
        );

        const thresholds = {
          maxMemoryMb,
          maxJankRatio,
          memoryPassed,
          jankPassed
        };
        const report = {
          collectedAt: new Date().toISOString(),
          packageName,
          serial,
          passed,
          metrics,
          thresholds,
          rawArtifactPath
        };
        const artifactPath = await writeArtifactJson(
          config,
          "verification",
          "performance-metrics",
          report
        );
        return jsonResponse({
          passed,
          packageName,
          serial,
          metrics,
          thresholds,
          rawArtifactPath,
          artifactPath
        });
      }
    },
    {
      name: "verify.assert_screenshot_diff",
      description:
        "Compare two PNG screenshots and assert the pixel diff ratio is at or below maxDiffRatio.",
      inputSchema: objectSchema(
        {
          baselinePath: stringSchema,
          actualPath: stringSchema,
          maxDiffRatio: numberSchema,
          threshold: numberSchema,
          ignoreRegions: arraySchema(
            objectSchema(
              {
                x: numberSchema,
                y: numberSchema,
                width: numberSchema,
                height: numberSchema
              },
              ["x", "y", "width", "height"]
            )
          )
        },
        ["baselinePath", "actualPath"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const baselinePath = resolveWorkspacePathAllowArtifacts(
          config,
          requireString(args, "baselinePath")
        );
        const actualPath = resolveWorkspacePathAllowArtifacts(
          config,
          requireString(args, "actualPath")
        );
        const maxDiffRatio = optionalNumber(args, "maxDiffRatio") ?? 0.01;
        const threshold = optionalNumber(args, "threshold") ?? 0.1;
        const ignoreRegions = parseIgnoreRegions(args.ignoreRegions);
        const baseline = PNG.sync.read(await fs.readFile(baselinePath));
        const actual = PNG.sync.read(await fs.readFile(actualPath));
        if (baseline.width !== actual.width || baseline.height !== actual.height) {
          return jsonResponse({
            passed: false,
            reason: "dimension_mismatch",
            baseline: { width: baseline.width, height: baseline.height },
            actual: { width: actual.width, height: actual.height }
          });
        }
        const ignoredPixels = applyIgnoreRegions(
          baseline.data,
          actual.data,
          baseline.width,
          baseline.height,
          ignoreRegions
        );
        const diff = new PNG({ width: baseline.width, height: baseline.height });
        const diffPixels = pixelmatch(
          baseline.data,
          actual.data,
          diff.data,
          baseline.width,
          baseline.height,
          { threshold }
        );
        const totalPixels = baseline.width * baseline.height;
        const diffRatio = diffPixels / totalPixels;
        const diffPath = await writeArtifactBuffer(
          config,
          "verification",
          "screenshot-diff",
          "png",
          PNG.sync.write(diff)
        );
        return jsonResponse({
          passed: diffRatio <= maxDiffRatio,
          diffPixels,
          totalPixels,
          ignoredPixels,
          ignoredRegionsCount: ignoreRegions.length,
          diffRatio,
          maxDiffRatio,
          diffPath
        });
      }
    },
    {
      name: "verify.assert_sqlite_query",
      description: "Run a read-only sqlite query and assert exact output or expected substring.",
      inputSchema: objectSchema(
        {
          databasePath: stringSchema,
          query: stringSchema,
          expectedOutput: stringSchema,
          outputContains: stringSchema
        },
        ["databasePath", "query"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const databasePath = resolveWorkspacePath(config, requireString(args, "databasePath"));
        const query = requireString(args, "query");
        assertReadonlySql(query);
        const expectedOutput = optionalString(args, "expectedOutput");
        const outputContains = optionalString(args, "outputContains");
        const result = await runCommand(
          config.sqlitePath,
          ["-readonly", "-batch", databasePath, query],
          {
            cwd: config.workspaceRoot,
            config
          }
        );
        const output = result.stdout.trim();
        const passed =
          expectedOutput !== undefined
            ? output === expectedOutput
            : outputContains !== undefined
              ? output.includes(outputContains)
              : output.length > 0;
        return jsonResponse({
          passed,
          output,
          expectedOutput,
          outputContains
        });
      }
    },
    {
      name: "verify.hash_artifact",
      description: "Compute SHA-256 for a workspace artifact or evidence file.",
      inputSchema: objectSchema({ path: stringSchema }, ["path"]),
      async handler(input, { config }) {
        const args = asObject(input);
        const filePath = resolveWorkspacePathAllowArtifacts(config, requireString(args, "path"));
        const bytes = await fs.readFile(filePath);
        return jsonResponse({
          path: filePath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes: bytes.length
        });
      }
    },
    {
      name: "verify.start_network_capture",
      description:
        "Start a loopback HTTP capture proxy on 127.0.0.1 to record live mobile app requests and responses for an allowlisted targetOrigin.",
      inputSchema: objectSchema(
        {
          targetOrigin: stringSchema,
          port: numberSchema,
          captureId: stringSchema
        },
        ["targetOrigin"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const targetOrigin = requireString(args, "targetOrigin");
        const port = optionalNumber(args, "port");
        const captureId = optionalString(args, "captureId");
        const session = await startNetworkCapture(config, {
          targetOrigin,
          port,
          captureId
        });
        return jsonResponse({
          captureId: session.captureId,
          listenUrl: session.listenUrl,
          port: session.port,
          targetOrigin: session.targetOrigin,
          hint: "Point your Android app via device.reverse_port or iOS simulator base URL to listenUrl to capture live app traffic."
        });
      }
    },
    {
      name: "verify.stop_network_capture",
      description:
        "Stop an active loopback network capture proxy and persist the redacted capture log as a JSON artifact.",
      inputSchema: objectSchema({ captureId: stringSchema }, ["captureId"]),
      async handler(input, { config }) {
        const args = asObject(input);
        const captureId = requireString(args, "captureId");
        const result = await stopNetworkCapture(captureId, config);
        return jsonResponse(result);
      }
    },
    {
      name: "verify.assert_captured_requests",
      description:
        "Assert captured HTTP exchanges from an active network capture session or a saved capture artifact match expected filters and count bounds.",
      inputSchema: objectSchema(
        {
          captureId: stringSchema,
          capturePath: stringSchema,
          method: stringSchema,
          pathContains: stringSchema,
          expectedStatus: numberSchema,
          requestBodyContains: stringSchema,
          responseBodyContains: stringSchema,
          maxDurationMs: numberSchema,
          minCount: numberSchema,
          maxCount: numberSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const captureId = optionalString(args, "captureId");
        const capturePath = optionalString(args, "capturePath");
        if (!captureId && !capturePath) {
          throw new Error("captureId or capturePath is required");
        }
        const method = optionalString(args, "method")?.toUpperCase();
        const pathContains = optionalString(args, "pathContains");
        const expectedStatus = optionalNumber(args, "expectedStatus");
        const requestBodyContains = optionalString(args, "requestBodyContains");
        const responseBodyContains = optionalString(args, "responseBodyContains");
        const maxDurationMs = optionalNumber(args, "maxDurationMs");
        const minCount = optionalNumber(args, "minCount") ?? 1;
        const maxCount = optionalNumber(args, "maxCount");

        if (minCount < 0) {
          throw new Error("minCount must be >= 0");
        }
        if (maxCount !== undefined && maxCount < 0) {
          throw new Error("maxCount must be >= 0");
        }
        if (maxDurationMs !== undefined && maxDurationMs < 0) {
          throw new Error("maxDurationMs must be >= 0");
        }

        let captured;
        if (captureId && getNetworkCaptureSession(captureId)) {
          captured = await readCapturedExchanges(captureId, config);
        } else if (capturePath) {
          captured = await readCapturedExchanges(capturePath, config);
        } else {
          throw new Error(
            `Network capture session is not active: ${captureId}. Provide capturePath for a saved capture artifact.`
          );
        }

        const matches = captured.exchanges.filter((exchange) => {
          if (method !== undefined && exchange.method.toUpperCase() !== method) return false;
          if (pathContains !== undefined && !exchange.path.includes(pathContains)) return false;
          if (expectedStatus !== undefined && exchange.status !== expectedStatus) return false;
          if (
            requestBodyContains !== undefined &&
            !exchange.requestBodyPreview.includes(requestBodyContains)
          ) {
            return false;
          }
          if (
            responseBodyContains !== undefined &&
            !exchange.responseBodyPreview.includes(responseBodyContains)
          ) {
            return false;
          }
          if (maxDurationMs !== undefined && exchange.durationMs > maxDurationMs) return false;
          return true;
        });

        const matchCount = matches.length;
        const passed = matchCount >= minCount && (maxCount === undefined || matchCount <= maxCount);

        return jsonResponse({
          passed,
          matchCount,
          totalCaptured: captured.totalCaptured,
          minCount,
          maxCount,
          matches: matches.slice(0, 50)
        });
      }
    }
  ];
}

function validateAndroidPackageName(value: string): string {
  if (!/^[A-Za-z][A-Za-z0-9_.]*$/.test(value)) {
    throw new Error(`Invalid packageName: ${value}`);
  }
  return value;
}

async function pullLogcat(
  config: ServerConfig,
  serial?: string,
  packageName?: string
): Promise<string> {
  const serialArgs = serial ? ["-s", serial] : [];
  const pid = packageName ? await pidOf(config, serial, packageName) : undefined;
  const result = await runCommand(
    config.adbPath,
    [...serialArgs, "logcat", "-d", ...(pid ? ["--pid", pid] : [])],
    {
      cwd: config.workspaceRoot,
      config,
      allowFailure: true,
      maxOutputBytes: config.maxOutputBytes
    }
  );
  let combinedLogs = result.stdout + result.stderr;
  if (packageName) {
    const crashResult = await runCommand(
      config.adbPath,
      [...serialArgs, "logcat", "-b", "crash", "-d"],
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
  return combinedLogs;
}

async function pidOf(
  config: ServerConfig,
  serial: string | undefined,
  packageName: string
): Promise<string | undefined> {
  const serialArgs = serial ? ["-s", serial] : [];
  const result = await runCommand(config.adbPath, [...serialArgs, "shell", "pidof", packageName], {
    cwd: config.workspaceRoot,
    config,
    allowFailure: true
  });
  if (result.exitCode !== 0) return undefined;
  const pid = result.stdout.trim().split(/\s+/)[0];
  return pid && /^\d+$/.test(pid) ? pid : undefined;
}

function normalizeHeaders(value: unknown, fieldName = "headers"): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${fieldName} must be an object`);
  }
  const headers: Record<string, string> = {};
  for (const [key, headerValue] of Object.entries(value)) {
    if (typeof headerValue !== "string") {
      throw new Error(`${fieldName}.${key} must be a string`);
    }
    headers[key] = headerValue;
  }
  return headers;
}

function parseJsonAssertions(value: unknown): JsonAssertion[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("jsonAssertions must be an array");
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`jsonAssertions[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    const dotPath = requireString(record, "path");
    const contains = optionalString(record, "contains");
    const exists = optionalBoolean(record, "exists");
    const hasEquals =
      Object.prototype.hasOwnProperty.call(record, "equals") && record.equals !== undefined;
    return {
      path: dotPath,
      hasEquals,
      equals: record.equals,
      contains,
      exists
    };
  });
}

function evaluateJsonAssertion(
  root: unknown,
  assertion: JsonAssertion
): JsonAssertionFailure | undefined {
  const { found, value } = resolveJsonPath(root, assertion.path);

  if (assertion.exists !== undefined && found !== assertion.exists) {
    return {
      path: assertion.path,
      reason: assertion.exists ? "Expected path to exist" : "Expected path not to exist",
      expected: assertion.exists,
      actual: found
    };
  }

  if (assertion.hasEquals) {
    if (!found || !deepEqual(value, assertion.equals)) {
      return {
        path: assertion.path,
        reason: found ? "Value did not equal expected value" : "Path not found",
        expected: assertion.equals,
        actual: found ? value : undefined
      };
    }
  }

  if (assertion.contains !== undefined) {
    if (!found) {
      return {
        path: assertion.path,
        reason: "Path not found",
        expected: assertion.contains,
        actual: undefined
      };
    }
    const matched =
      typeof value === "string"
        ? value.includes(assertion.contains)
        : Array.isArray(value)
          ? value.some(
              (item) =>
                deepEqual(item, assertion.contains) || String(item).includes(assertion.contains!)
            )
          : (JSON.stringify(value)?.includes(assertion.contains) ?? false);
    if (!matched) {
      return {
        path: assertion.path,
        reason: "Value did not contain expected substring",
        expected: assertion.contains,
        actual: value
      };
    }
  }

  if (assertion.exists === undefined && !assertion.hasEquals && assertion.contains === undefined) {
    if (!found) {
      return {
        path: assertion.path,
        reason: "Expected path to exist",
        expected: true,
        actual: false
      };
    }
  }

  return undefined;
}

function resolveJsonPath(root: unknown, rawPath: string): { found: boolean; value: unknown } {
  const normalized = rawPath.replace(/\[(\d+)\]/g, ".$1").replace(/^\$\.?/, "");
  const segments = normalized.split(".").filter((segment) => segment.length > 0);
  if (segments.length === 0) {
    return { found: true, value: root };
  }
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      return { found: false, value: undefined };
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number(segment);
      if (index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, segment)) {
        return { found: false, value: undefined };
      }
      current = record[segment];
    }
  }
  return { found: true, value: current };
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((entry, index) => deepEqual(entry, right[index]));
  }
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (typeof left === "object" && typeof right === "object") {
    const leftObj = left as Record<string, unknown>;
    const rightObj = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftObj);
    const rightKeys = Object.keys(rightObj);
    if (leftKeys.length !== rightKeys.length) return false;
    return leftKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(rightObj, key) &&
        deepEqual(leftObj[key], rightObj[key])
    );
  }
  return false;
}

function parsePerformanceMetrics(memText: string, gfxText: string): PerformanceMetrics {
  const totalPssMatch =
    /TOTAL PSS:\s*(\d+)/i.exec(memText) ?? /^\s*TOTAL\s+(\d+)\s+\d+/m.exec(memText);
  const javaHeapMatch = /Java Heap:\s*(\d+)/i.exec(memText);
  const nativeHeapMatch = /Native Heap:\s*(\d+)/i.exec(memText);

  const totalPssKb = totalPssMatch ? Number(totalPssMatch[1]) : undefined;
  const memoryMb = totalPssKb !== undefined ? Number((totalPssKb / 1024).toFixed(2)) : undefined;
  const javaHeapKb = javaHeapMatch ? Number(javaHeapMatch[1]) : undefined;
  const nativeHeapKb = nativeHeapMatch ? Number(nativeHeapMatch[1]) : undefined;

  const totalFramesMatch = /Total frames rendered:\s*(\d+)/i.exec(gfxText);
  const jankyFramesMatch = /Janky frames:\s*(\d+)(?:\s*\(([\d.]+)%\))?/i.exec(gfxText);
  const totalFrames = totalFramesMatch ? Number(totalFramesMatch[1]) : undefined;
  const jankyFrames = jankyFramesMatch ? Number(jankyFramesMatch[1]) : undefined;
  let jankRatio: number | undefined;
  if (totalFrames !== undefined && totalFrames > 0 && jankyFrames !== undefined) {
    jankRatio = Number((jankyFrames / totalFrames).toFixed(4));
  } else if (jankyFramesMatch?.[2]) {
    jankRatio = Number((Number(jankyFramesMatch[2]) / 100).toFixed(4));
  }

  const p50Match = /50th percentile:\s*(\d+(?:\.\d+)?)ms/i.exec(gfxText);
  const p90Match = /90th percentile:\s*(\d+(?:\.\d+)?)ms/i.exec(gfxText);
  const p95Match = /95th percentile:\s*(\d+(?:\.\d+)?)ms/i.exec(gfxText);
  const p99Match = /99th percentile:\s*(\d+(?:\.\d+)?)ms/i.exec(gfxText);

  return {
    totalPssKb,
    memoryMb,
    javaHeapKb,
    nativeHeapKb,
    totalFrames,
    jankyFrames,
    jankRatio,
    percentilesMs: {
      p50: p50Match ? Number(p50Match[1]) : undefined,
      p90: p90Match ? Number(p90Match[1]) : undefined,
      p95: p95Match ? Number(p95Match[1]) : undefined,
      p99: p99Match ? Number(p99Match[1]) : undefined
    }
  };
}

function accessibilityFindings(source: string, requireSpokenLabel = false): string[] {
  const trimmed = source.trim();
  if (!trimmed.startsWith("<") || XMLValidator.validate(trimmed) !== true) {
    return accessibilityFindingsRegexFallback(source, requireSpokenLabel);
  }

  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "@_",
    textNodeName: "#text",
    parseAttributeValue: false,
    parseTagValue: false
  }).parse(trimmed);

  const labelAttrs = requireSpokenLabel
    ? ["text", "label", "name", "content-desc", "hint"]
    : ["text", "label", "name", "content-desc", "hint", "resource-id"];
  const findings: string[] = [];

  visitElement(parsed);
  return findings.slice(0, 100);

  function visitElement(node: unknown, tagName?: string): void {
    if (findings.length >= 100) return;
    if (Array.isArray(node)) {
      for (const entry of node) {
        visitElement(entry, tagName);
      }
      return;
    }
    if (typeof node === "string") {
      if (tagName && isInteractiveNode(tagName, {}) && node.trim().length === 0) {
        findings.push(formatAccessibilityNode(tagName, {}));
      }
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;

    if (tagName) {
      const attrs: Record<string, string> = {};
      for (const [key, value] of Object.entries(record)) {
        if (key.startsWith("@_") && typeof value === "string") {
          attrs[key.slice(2)] = value;
        }
      }

      // Skip hidden subtrees
      if (
        attrs["visible"]?.toLowerCase() === "false" ||
        attrs["displayed"]?.toLowerCase() === "false" ||
        attrs["importantForAccessibility"]?.toLowerCase() === "nohidedescendants"
      ) {
        return;
      }

      const skipSelf = attrs["importantForAccessibility"]?.toLowerCase() === "no";
      if (!skipSelf && isInteractiveNode(tagName, attrs)) {
        const hasAttrLabel = labelAttrs.some((attr) => {
          const val = attrs[attr];
          return typeof val === "string" && val.trim().length > 0;
        });
        const textNode = record["#text"];
        const hasTextContent = typeof textNode === "string" && textNode.trim().length > 0;
        if (!hasAttrLabel && !hasTextContent) {
          findings.push(formatAccessibilityNode(tagName, attrs));
        }
      }
    }

    for (const [key, value] of Object.entries(record)) {
      if (key.startsWith("@_") || key === "#text" || key === "?xml") continue;
      if (value !== null && value !== undefined) {
        visitElement(value, key);
      }
    }
  }
}

function isInteractiveNode(tagName: string, attrs: Record<string, string>): boolean {
  if (attrs["clickable"]?.toLowerCase() === "true") return true;
  if (attrs["checkable"]?.toLowerCase() === "true") return true;
  const iosType = attrs["type"] ?? "";
  if (IOS_INTERACTIVE_PATTERN.test(iosType) || IOS_INTERACTIVE_PATTERN.test(tagName)) {
    return true;
  }
  const className = attrs["class"] ?? "";
  if (ANDROID_INTERACTIVE_PATTERN.test(className) || ANDROID_INTERACTIVE_PATTERN.test(tagName)) {
    return true;
  }
  return false;
}

function formatAccessibilityNode(tagName: string, attrs: Record<string, string>): string {
  const attrParts = Object.entries(attrs).map(([key, value]) => `${key}="${value}"`);
  const rendered =
    attrParts.length > 0 ? `<${tagName} ${attrParts.join(" ")} />` : `<${tagName} />`;
  return rendered.slice(0, 500);
}

function accessibilityFindingsRegexFallback(source: string, requireSpokenLabel: boolean): string[] {
  const findings: string[] = [];
  const nodeRegex =
    /<[^!?][^>]*(?:clickable="true"|checkable="true"|type="XCUIElementType(?:Button|TextField|SecureTextField|Switch|Slider|Link|SearchField|Tab)"|class="[^"]*(?:Button|EditText|TextInput)[^"]*")[^>]*>/g;
  const nameRegex = requireSpokenLabel
    ? /\b(?:text|label|name|content-desc|hint)="([^"]+)"/g
    : /\b(?:text|label|name|content-desc|hint|resource-id)="([^"]+)"/g;
  const matches = source.match(nodeRegex) ?? [];
  for (const node of matches) {
    if (
      /\b(?:visible|displayed)="false"/i.test(node) ||
      /\bimportantForAccessibility="(?:no|noHideDescendants)"/i.test(node)
    ) {
      continue;
    }
    let hasLabel = false;
    for (const match of node.matchAll(nameRegex)) {
      if (match[1] && match[1].trim().length > 0) {
        hasLabel = true;
        break;
      }
    }
    if (!hasLabel) {
      findings.push(node.slice(0, 500));
    }
  }
  return findings.slice(0, 100);
}

function screenContainsVisibleText(source: string, expected: string): boolean {
  const visibleValues = extractVisibleScreenTexts(source);
  if (visibleValues !== undefined) {
    return visibleValues.some((value) => value.includes(expected));
  }
  return source.includes(expected);
}

function extractVisibleScreenTexts(source: string): string[] | undefined {
  const trimmed = source.trim();
  if (!trimmed.startsWith("<")) return undefined;
  if (XMLValidator.validate(trimmed) !== true) return undefined;
  const parsed = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    textNodeName: "#text",
    parseAttributeValue: false,
    parseTagValue: false
  }).parse(trimmed);
  const values: string[] = [];
  const visibleKeys = ["text", "content-desc", "label", "name", "value", "hint", "#text"];
  visit(parsed);
  return values;

  function visit(node: unknown): void {
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    for (const key of visibleKeys) {
      const value = record[key];
      if (typeof value === "string" && value.length > 0) {
        values.push(value);
      } else if (typeof value === "number") {
        values.push(String(value));
      }
    }
    for (const [key, value] of Object.entries(record)) {
      if (value && typeof value === "object" && !visibleKeys.includes(key)) {
        visit(value);
      }
    }
  }
}

async function readLimitedText(
  response: Response,
  maxBytes: number
): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) {
    const raw = await response.text();
    const buf = Buffer.from(raw, "utf8");
    if (buf.length > maxBytes) {
      return { text: buf.subarray(0, maxBytes).toString("utf8"), truncated: true };
    }
    return { text: raw, truncated: false };
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = Buffer.from(value);
      if (total + chunk.length > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(chunk);
      total += chunk.length;
    }
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks, total).toString("utf8"), truncated };
}

function parseIgnoreRegions(value: unknown): IgnoreRegion[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("ignoreRegions must be an array");
  }
  return value.map((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`ignoreRegions[${index}] must be an object`);
    }
    const record = entry as Record<string, unknown>;
    const x = optionalNumber(record, "x");
    const y = optionalNumber(record, "y");
    const width = optionalNumber(record, "width");
    const height = optionalNumber(record, "height");
    if (
      x === undefined ||
      y === undefined ||
      width === undefined ||
      height === undefined ||
      width < 0 ||
      height < 0
    ) {
      throw new Error(
        `ignoreRegions[${index}] requires finite x, y, width (>= 0), and height (>= 0)`
      );
    }
    return {
      x: Math.floor(x),
      y: Math.floor(y),
      width: Math.floor(width),
      height: Math.floor(height)
    };
  });
}

function applyIgnoreRegions(
  baselineData: Buffer,
  actualData: Buffer,
  imageWidth: number,
  imageHeight: number,
  regions: IgnoreRegion[]
): number {
  if (regions.length === 0) return 0;
  const masked = new Set<number>();
  for (const region of regions) {
    const startX = Math.max(0, region.x);
    const endX = Math.min(imageWidth, region.x + region.width);
    const startY = Math.max(0, region.y);
    const endY = Math.min(imageHeight, region.y + region.height);
    for (let y = startY; y < endY; y += 1) {
      for (let x = startX; x < endX; x += 1) {
        const pixelIndex = y * imageWidth + x;
        if (masked.has(pixelIndex)) continue;
        masked.add(pixelIndex);
        const offset = pixelIndex * 4;
        baselineData[offset] = 0;
        baselineData[offset + 1] = 0;
        baselineData[offset + 2] = 0;
        baselineData[offset + 3] = 255;
        actualData[offset] = 0;
        actualData[offset + 1] = 0;
        actualData[offset + 2] = 0;
        actualData[offset + 3] = 255;
      }
    }
  }
  return masked.size;
}

function assertReadonlySql(query: string): void {
  if (/\/\*|\*\//.test(query)) {
    throw new Error("Block comments are not allowed in read-only SQL queries");
  }
  if (/^\s*\./m.test(query)) {
    throw new Error("SQLite dot-commands are not allowed in read-only SQL queries");
  }
  const withoutTrailingSemicolon = query.trim().replace(/;\s*$/, "");
  if (withoutTrailingSemicolon.includes(";")) {
    throw new Error("Multi-statement SQL queries are not allowed");
  }
  const normalized = withoutTrailingSemicolon
    .replace(/^\s*--.*$/gm, "")
    .trim()
    .toLowerCase();
  if (
    !normalized.startsWith("select") &&
    !normalized.startsWith("with") &&
    !normalized.startsWith("pragma")
  ) {
    throw new Error("Only read-only SELECT, WITH, or PRAGMA queries are allowed");
  }
  const forbidden =
    /\b(insert|update|delete|drop|alter|create|replace|attach|detach|vacuum|reindex|truncate)\b/i;
  if (forbidden.test(normalized)) {
    throw new Error("Query contains a forbidden write/schema keyword");
  }
}
