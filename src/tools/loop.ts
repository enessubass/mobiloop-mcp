import fs from "node:fs/promises";
import path from "node:path";
import { McpTool, jsonResponse } from "../types.js";
import { arraySchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import {
  asObject,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString
} from "../utils/validation.js";
import { artifactRoot, ensureArtifactsDir, writeArtifactText } from "../utils/artifacts.js";
import { resolveWorkspacePathAllowArtifacts } from "../utils/path-guard.js";
import { redactJsonValue, redactText } from "../utils/redaction.js";

export type IterationOutcome = "passed" | "failed" | "other";

export interface FlakeMetrics {
  total: number;
  passed: number;
  failed: number;
  other: number;
  passRate: number;
  flakeCount: number;
  flakeRate: number;
  flakyGoals: string[];
  goalBreakdown: Array<{
    goal: string;
    total: number;
    passed: number;
    failed: number;
    flaky: boolean;
  }>;
}

interface ReadIterationsResult {
  records: Array<Record<string, unknown>>;
  corruptedLineCount: number;
}

export function loopTools(): McpTool[] {
  return [
    {
      name: "loop.record_iteration",
      description: "Append one build-test-verify loop iteration as JSONL evidence.",
      inputSchema: objectSchema(
        {
          iteration: numberSchema,
          goal: stringSchema,
          build: stringSchema,
          device: stringSchema,
          test_result: stringSchema,
          failure: stringSchema,
          root_cause: stringSchema,
          fix: stringSchema,
          retest: stringSchema,
          artifacts: arraySchema(stringSchema)
        },
        ["iteration", "goal", "test_result"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const iteration = optionalNumber(args, "iteration");
        if (iteration === undefined) throw new Error("iteration is required");
        const record = {
          timestamp: new Date().toISOString(),
          iteration,
          goal: requireString(args, "goal"),
          build: optionalString(args, "build") ?? "unknown",
          device: optionalString(args, "device") ?? "unknown",
          test_result: requireString(args, "test_result"),
          failure: optionalString(args, "failure"),
          root_cause: optionalString(args, "root_cause"),
          fix: optionalString(args, "fix"),
          retest: optionalString(args, "retest"),
          artifacts: optionalStringArray(args, "artifacts") ?? []
        };
        const persistedRecord = config.redactArtifacts ? redactJsonValue(record) : record;
        const dir = await ensureArtifactsDir(config, "loop");
        const filePath = path.join(dir, "iterations.jsonl");
        await fs.appendFile(filePath, `${JSON.stringify(persistedRecord)}\n`, "utf8");
        return jsonResponse({ recorded: true, filePath, record: persistedRecord as never });
      }
    },
    {
      name: "loop.generate_report",
      description: "Generate a Markdown report from recorded iterations with flake analytics.",
      inputSchema: objectSchema(
        {
          title: stringSchema,
          finalStatus: stringSchema,
          summary: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const title = optionalString(args, "title") ?? "MobiLoop Development Report";
        const finalStatus = optionalString(args, "finalStatus") ?? "unknown";
        const summary = optionalString(args, "summary") ?? "";
        const { records, corruptedLineCount } = await readIterations(artifactRoot(config));
        const analytics = computeFlakeMetrics(records);
        const markdown = renderReport(
          title,
          finalStatus,
          summary,
          records,
          analytics,
          corruptedLineCount
        );
        const reportPath = await writeArtifactText(
          config,
          "reports",
          "mobiloop-report",
          "md",
          markdown
        );
        return jsonResponse({
          reportPath,
          finalStatus,
          iterations: records.length,
          corruptedLineCount,
          analytics
        });
      }
    },
    {
      name: "loop.read_iterations",
      description:
        "Read recorded loop iterations resiliently and compute pass-rate and flake analytics.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const { records, corruptedLineCount } = await readIterations(artifactRoot(config));
        const analytics = computeFlakeMetrics(records);
        return jsonResponse({
          iterations: records as never,
          corruptedLineCount,
          analytics
        });
      }
    },
    {
      name: "loop.export_junit",
      description: "Convert recorded loop iterations into a standard JUnit XML report.",
      inputSchema: objectSchema(
        {
          suiteName: stringSchema,
          outputPath: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const suiteName = optionalString(args, "suiteName") ?? "MobiLoop Iterations";
        const outputPath = optionalString(args, "outputPath");
        const { records, corruptedLineCount } = await readIterations(artifactRoot(config));
        const analytics = computeFlakeMetrics(records);
        const xml = renderJunitXml(suiteName, records, analytics);
        let junitPath: string;
        if (outputPath) {
          junitPath = resolveWorkspacePathAllowArtifacts(config, outputPath);
          await fs.mkdir(path.dirname(junitPath), { recursive: true });
          await fs.writeFile(junitPath, config.redactArtifacts ? redactText(xml) : xml, "utf8");
        } else {
          junitPath = await writeArtifactText(config, "reports", "junit-report", "xml", xml);
        }
        return jsonResponse({
          junitPath,
          total: analytics.total,
          failures: analytics.failed,
          flaky: analytics.flakeCount,
          corruptedLineCount
        });
      }
    },
    {
      name: "loop.export_html",
      description:
        "Generate a self-contained dark-mode HTML Evidence Report from recorded loop iterations.",
      inputSchema: objectSchema(
        {
          title: stringSchema,
          outputPath: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const title = optionalString(args, "title") ?? "MobiLoop Evidence Report";
        const outputPath = optionalString(args, "outputPath");
        const { records, corruptedLineCount } = await readIterations(artifactRoot(config));
        const analytics = computeFlakeMetrics(records);
        let htmlPath: string;
        if (outputPath) {
          htmlPath = resolveWorkspacePathAllowArtifacts(config, outputPath);
          const html = renderHtmlReport(
            title,
            records,
            analytics,
            corruptedLineCount,
            path.dirname(htmlPath)
          );
          await fs.mkdir(path.dirname(htmlPath), { recursive: true });
          await fs.writeFile(htmlPath, config.redactArtifacts ? redactText(html) : html, "utf8");
        } else {
          const reportsDir = await ensureArtifactsDir(config, "reports");
          const html = renderHtmlReport(title, records, analytics, corruptedLineCount, reportsDir);
          htmlPath = await writeArtifactText(config, "reports", "evidence-report", "html", html);
        }
        return jsonResponse({
          htmlPath,
          total: analytics.total,
          passed: analytics.passed,
          failed: analytics.failed,
          flaky: analytics.flakeCount,
          corruptedLineCount
        });
      }
    }
  ];
}

async function readIterations(artifactsDir: string): Promise<ReadIterationsResult> {
  const filePath = path.join(artifactsDir, "loop", "iterations.jsonl");
  const raw = await fs.readFile(filePath, "utf8").catch(() => "");
  const records: Array<Record<string, unknown>> = [];
  let corruptedLineCount = 0;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as Record<string, unknown>);
      } else {
        corruptedLineCount += 1;
      }
    } catch {
      corruptedLineCount += 1;
    }
  }

  return { records, corruptedLineCount };
}

export function classifyIterationResult(value: unknown): IterationOutcome {
  const normalized = String(value ?? "")
    .trim()
    .toLowerCase();
  if (
    normalized === "pass" ||
    normalized === "passed" ||
    normalized === "ok" ||
    normalized === "success" ||
    normalized === "succeeded" ||
    normalized === "green"
  ) {
    return "passed";
  }
  if (
    normalized === "fail" ||
    normalized === "failed" ||
    normalized === "error" ||
    normalized === "crash" ||
    normalized === "crashed" ||
    normalized === "timeout" ||
    normalized === "timed_out" ||
    normalized === "red" ||
    normalized === "broken" ||
    normalized === "automation_error" ||
    normalized === "app_crash"
  ) {
    return "failed";
  }
  return "other";
}

export function computeFlakeMetrics(records: Array<Record<string, unknown>>): FlakeMetrics {
  let passed = 0;
  let failed = 0;
  let other = 0;

  const byGoal = new Map<string, { total: number; passed: number; failed: number }>();

  for (const record of records) {
    const outcome = classifyIterationResult(record.test_result);
    if (outcome === "passed") passed += 1;
    else if (outcome === "failed") failed += 1;
    else other += 1;

    const goal =
      typeof record.goal === "string" && record.goal.trim().length > 0
        ? record.goal.trim()
        : "default";
    const stats = byGoal.get(goal) ?? { total: 0, passed: 0, failed: 0 };
    stats.total += 1;
    if (outcome === "passed") stats.passed += 1;
    else if (outcome === "failed") stats.failed += 1;
    byGoal.set(goal, stats);
  }

  const goalBreakdown = [...byGoal.entries()].map(([goal, stats]) => ({
    goal,
    total: stats.total,
    passed: stats.passed,
    failed: stats.failed,
    flaky: stats.passed > 0 && stats.failed > 0
  }));

  const flakyGoals = goalBreakdown.filter((entry) => entry.flaky).map((entry) => entry.goal);
  const total = records.length;
  const passRate = total > 0 ? Number((passed / total).toFixed(4)) : 0;
  const flakeCount = flakyGoals.length;
  const flakeRate =
    goalBreakdown.length > 0 ? Number((flakeCount / goalBreakdown.length).toFixed(4)) : 0;

  return {
    total,
    passed,
    failed,
    other,
    passRate,
    flakeCount,
    flakeRate,
    flakyGoals,
    goalBreakdown
  };
}

function renderReport(
  title: string,
  finalStatus: string,
  summary: string,
  records: Array<Record<string, unknown>>,
  analytics: FlakeMetrics,
  corruptedLineCount: number
): string {
  const lines = [
    `# ${title}`,
    "",
    `Generated: ${new Date().toISOString()}`,
    `Final status: ${finalStatus}`,
    ""
  ];
  if (summary) {
    lines.push("## Summary", "", summary, "");
  }
  lines.push(
    "## Analytics",
    "",
    `- Total iterations: ${analytics.total}`,
    `- Passed: ${analytics.passed}`,
    `- Failed: ${analytics.failed}`,
    `- Pass rate: ${(analytics.passRate * 100).toFixed(1)}%`,
    `- Flaky goals: ${analytics.flakeCount} (${(analytics.flakeRate * 100).toFixed(1)}%)`
  );
  if (analytics.flakyGoals.length > 0) {
    lines.push(`- Flaky goal names: ${analytics.flakyGoals.join(", ")}`);
  }
  if (corruptedLineCount > 0) {
    lines.push(`- Skipped corrupted JSONL lines: ${corruptedLineCount}`);
  }
  lines.push("", "## Iterations", "");
  if (records.length === 0) {
    lines.push("No iterations recorded.", "");
    return lines.join("\n");
  }
  for (const record of records) {
    lines.push(
      `### Iteration ${record.iteration ?? "?"}`,
      "",
      `- Goal: ${record.goal ?? ""}`,
      `- Build: ${record.build ?? "unknown"}`,
      `- Device: ${record.device ?? "unknown"}`,
      `- Test result: ${record.test_result ?? "unknown"}`,
      `- Failure: ${record.failure ?? ""}`,
      `- Root cause: ${record.root_cause ?? ""}`,
      `- Fix: ${record.fix ?? ""}`,
      `- Retest: ${record.retest ?? ""}`
    );
    const artifacts = Array.isArray(record.artifacts) ? record.artifacts : [];
    if (artifacts.length > 0) {
      lines.push("- Artifacts:");
      for (const artifact of artifacts) {
        lines.push(`  - ${artifact}`);
      }
    }
    lines.push("");
  }
  return lines.join("\n");
}

function renderJunitXml(
  suiteName: string,
  records: Array<Record<string, unknown>>,
  analytics: FlakeMetrics
): string {
  const flakySet = new Set(analytics.flakyGoals);
  const timestamp = new Date().toISOString();
  const cases = records.map((record, index) => {
    const iteration = record.iteration ?? index + 1;
    const goal =
      typeof record.goal === "string" && record.goal.trim().length > 0
        ? record.goal.trim()
        : `iteration-${iteration}`;
    const device = typeof record.device === "string" ? record.device : "unknown";
    const build = typeof record.build === "string" ? record.build : "unknown";
    const outcome = classifyIterationResult(record.test_result);
    const isFlaky = flakySet.has(goal);
    const classname = `mobiloop.${device}.${build}`;
    const name = `${goal} [iteration ${iteration}]`;

    const children: string[] = [];
    if (isFlaky) {
      children.push(
        `      <properties>`,
        `        <property name="flaky" value="true" />`,
        `      </properties>`
      );
    }
    if (outcome === "failed") {
      const failureMsg = String(record.failure ?? record.test_result ?? "Test failed");
      const rootCause = typeof record.root_cause === "string" ? record.root_cause : "failure";
      const details = [
        record.failure ? `Failure: ${String(record.failure)}` : "",
        record.root_cause ? `Root cause: ${String(record.root_cause)}` : "",
        record.fix ? `Fix: ${String(record.fix)}` : "",
        record.retest ? `Retest: ${String(record.retest)}` : ""
      ]
        .filter(Boolean)
        .join("\n");
      children.push(
        `      <failure message="${escapeXmlAttr(failureMsg)}" type="${escapeXmlAttr(rootCause)}">${escapeXmlText(details || failureMsg)}</failure>`
      );
    }

    if (children.length === 0) {
      return `    <testcase classname="${escapeXmlAttr(classname)}" name="${escapeXmlAttr(name)}" />`;
    }
    return [
      `    <testcase classname="${escapeXmlAttr(classname)}" name="${escapeXmlAttr(name)}">`,
      ...children,
      `    </testcase>`
    ].join("\n");
  });

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<testsuites name="${escapeXmlAttr(suiteName)}" tests="${analytics.total}" failures="${analytics.failed}" errors="0">`,
    `  <testsuite name="${escapeXmlAttr(suiteName)}" tests="${analytics.total}" failures="${analytics.failed}" errors="0" timestamp="${escapeXmlAttr(timestamp)}">`,
    ...cases,
    `  </testsuite>`,
    `</testsuites>`,
    ""
  ].join("\n");
}

function renderHtmlReport(
  title: string,
  records: Array<Record<string, unknown>>,
  analytics: FlakeMetrics,
  corruptedLineCount: number,
  reportDir: string
): string {
  const flakySet = new Set(analytics.flakyGoals);
  const generatedAt = new Date().toISOString();

  const rows =
    records.length === 0
      ? `<tr><td colspan="7" class="empty">No loop iterations recorded.</td></tr>`
      : records
          .map((record, index) => {
            const iteration = String(record.iteration ?? index + 1);
            const goal = String(record.goal ?? "");
            const build = String(record.build ?? "unknown");
            const device = String(record.device ?? "unknown");
            const rawResult = String(record.test_result ?? "unknown");
            const outcome = classifyIterationResult(rawResult);
            const isFlaky = flakySet.has(goal.trim());
            const badgeClass =
              outcome === "passed"
                ? "badge-pass"
                : outcome === "failed"
                  ? "badge-fail"
                  : "badge-neutral";
            const flakyBadge = isFlaky ? ` <span class="badge badge-flaky">flaky</span>` : "";
            const rootCause = record.root_cause
              ? `<span class="badge badge-cause">${escapeHtml(String(record.root_cause))}</span>`
              : `<span class="muted">—</span>`;
            const detailsParts: string[] = [];
            if (record.failure) {
              detailsParts.push(
                `<div><strong>Failure:</strong> ${escapeHtml(String(record.failure))}</div>`
              );
            }
            if (record.fix) {
              detailsParts.push(
                `<div><strong>Fix:</strong> ${escapeHtml(String(record.fix))}</div>`
              );
            }
            if (record.retest) {
              detailsParts.push(
                `<div><strong>Retest:</strong> ${escapeHtml(String(record.retest))}</div>`
              );
            }
            const detailsHtml =
              detailsParts.length > 0 ? detailsParts.join("") : `<span class="muted">—</span>`;

            const artifacts = Array.isArray(record.artifacts)
              ? record.artifacts.map((entry) => String(entry))
              : [];
            const artifactsHtml =
              artifacts.length > 0
                ? `<ul class="artifact-list">${artifacts
                    .map((artifact) => renderArtifactLink(artifact, reportDir))
                    .join("")}</ul>`
                : `<span class="muted">—</span>`;

            return `<tr>
  <td>#${escapeHtml(iteration)}</td>
  <td>${escapeHtml(goal)}</td>
  <td><span class="meta">${escapeHtml(build)}</span><br/><span class="muted">${escapeHtml(device)}</span></td>
  <td><span class="badge ${badgeClass}">${escapeHtml(rawResult)}</span>${flakyBadge}</td>
  <td>${rootCause}</td>
  <td>${detailsHtml}</td>
  <td>${artifactsHtml}</td>
</tr>`;
          })
          .join("\n");

  const corruptedBanner =
    corruptedLineCount > 0
      ? `<div class="warning-banner">Skipped ${corruptedLineCount} corrupted JSONL line(s) while loading iterations.</div>`
      : "";

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0f172a;
      --panel: #1e293b;
      --border: #334155;
      --text: #e2e8f0;
      --muted: #94a3b8;
      --pass: #22c55e;
      --fail: #ef4444;
      --flaky: #f59e0b;
      --accent: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    .container { max-width: 1200px; margin: 0 auto; }
    header { margin-bottom: 24px; }
    h1 { margin: 0 0 6px; font-size: 1.75rem; }
    .subtitle { color: var(--muted); font-size: 0.9rem; }
    .cards {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px;
      margin-bottom: 24px;
    }
    .card {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .card-label { color: var(--muted); font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .card-value { font-size: 1.6rem; font-weight: 700; margin-top: 4px; }
    .val-pass { color: var(--pass); }
    .val-fail { color: var(--fail); }
    .val-flaky { color: var(--flaky); }
    .warning-banner {
      background: rgba(245, 158, 11, 0.15);
      border: 1px solid var(--flaky);
      color: #fde68a;
      padding: 10px 14px;
      border-radius: 8px;
      margin-bottom: 18px;
      font-size: 0.9rem;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    th, td {
      text-align: left;
      padding: 12px 14px;
      border-bottom: 1px solid var(--border);
      vertical-align: top;
      font-size: 0.9rem;
    }
    th { background: #0b1220; color: var(--muted); font-weight: 600; }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.78rem;
      font-weight: 600;
    }
    .badge-pass { background: rgba(34, 197, 94, 0.18); color: #86efac; }
    .badge-fail { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
    .badge-flaky { background: rgba(245, 158, 11, 0.2); color: #fcd34d; }
    .badge-cause { background: rgba(56, 189, 248, 0.16); color: #7dd3fc; }
    .badge-neutral { background: rgba(148, 163, 184, 0.2); color: #cbd5e1; }
    .muted { color: var(--muted); font-size: 0.85rem; }
    .empty { text-align: center; color: var(--muted); padding: 24px; }
    .artifact-list { margin: 0; padding-left: 16px; }
    a { color: var(--accent); text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <h1>${escapeHtml(title)}</h1>
      <div class="subtitle">Generated at ${escapeHtml(generatedAt)}</div>
    </header>
    ${corruptedBanner}
    <section class="cards">
      <div class="card"><div class="card-label">Total</div><div class="card-value">${analytics.total}</div></div>
      <div class="card"><div class="card-label">Passed</div><div class="card-value val-pass">${analytics.passed}</div></div>
      <div class="card"><div class="card-label">Failed</div><div class="card-value val-fail">${analytics.failed}</div></div>
      <div class="card"><div class="card-label">Flaky Goals</div><div class="card-value val-flaky">${analytics.flakeCount}</div></div>
      <div class="card"><div class="card-label">Pass Rate</div><div class="card-value">${(analytics.passRate * 100).toFixed(1)}%</div></div>
      <div class="card"><div class="card-label">Flake Rate</div><div class="card-value">${(analytics.flakeRate * 100).toFixed(1)}%</div></div>
    </section>
    <table>
      <thead>
        <tr>
          <th>Iter</th>
          <th>Goal</th>
          <th>Build / Device</th>
          <th>Result</th>
          <th>Root Cause</th>
          <th>Details</th>
          <th>Artifacts</th>
        </tr>
      </thead>
      <tbody>
${rows}
      </tbody>
    </table>
  </div>
</body>
</html>
`;
}

function renderArtifactLink(artifact: string, reportDir: string): string {
  const trimmed = artifact.trim();
  if (/^(?:javascript|data|vbscript):/i.test(trimmed)) {
    return `<li><code>${escapeHtml(trimmed)}</code></li>`;
  }
  const href = path.isAbsolute(trimmed)
    ? path.relative(reportDir, trimmed).split(path.sep).join("/")
    : trimmed.split(path.sep).join("/");
  const label = path.basename(trimmed) || trimmed;
  return `<li><a href="${escapeHtml(href)}">${escapeHtml(label)}</a></li>`;
}

function escapeXmlText(value: string): string {
  return stripInvalidXmlChars(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeXmlAttr(value: string): string {
  return escapeXmlText(value).replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function stripInvalidXmlChars(value: string): string {
  // Remove illegal XML 1.0 control characters while keeping tab, LF, CR.
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, "");
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
