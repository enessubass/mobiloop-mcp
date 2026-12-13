import fs from "node:fs/promises";
import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { loadConfig } from "./config.js";
import { McpTool, ServerConfig, errorResponse } from "./types.js";
import {
  buildApprovalElicitation,
  enforceToolApproval,
  hasApprovalPayload,
  stripApproval
} from "./utils/approval.js";
import { redactText, redactToolResponse } from "./utils/redaction.js";
import { enforceToolSecurityPolicy } from "./utils/security-policy.js";
import {
  attachToolPolicies,
  describeToolWithPolicy,
  filterToolsByProfile,
  toolAnnotationsForPolicy
} from "./utils/tool-policy.js";
import { PACKAGE_VERSION } from "./version.js";

const ARTIFACTS_URI_PREFIX = "mobiloop://artifacts/";
const MAX_LISTED_RESOURCES = 200;
const MAX_RESOURCE_WALK_DEPTH = 10;

interface PromptArgumentSpec {
  name: string;
  description: string;
  required: boolean;
}

interface PromptSpec {
  name: string;
  description: string;
  arguments: PromptArgumentSpec[];
  buildMessages: (args: Record<string, string>) => Array<{
    role: "user" | "assistant";
    content: { type: "text"; text: string };
  }>;
}

const CURATED_PROMPTS: PromptSpec[] = [
  {
    name: "mobile-qa-smoke",
    description: "Run an evidence-backed mobile QA smoke validation workflow.",
    arguments: [
      { name: "goal", description: "User flow or acceptance goal to validate", required: true },
      {
        name: "platform",
        description: "Target platform (android or ios, defaults to auto-detect)",
        required: false
      }
    ],
    buildMessages: (args) => {
      const goal = args.goal;
      const platform = args.platform || "android or ios (auto-detected)";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run a mobile QA smoke validation for goal: "${goal}" on platform: ${platform}.`
          }
        },
        {
          role: "assistant",
          content: {
            type: "text",
            text: [
              `I will validate "${goal}" (${platform}) using MobiLoop's evidence-backed QA workflow:`,
              "1. Check environment readiness with `env.preflight` and inspect the project with `build.detect_project`.",
              "2. Inspect available target devices/simulators (`device.list_devices` or `ios.list_simulators`) and confirm Appium session health.",
              "3. Execute the validation loop (`orchestrator.run_android_validation_loop` or `orchestrator.run_ios_validation_loop`) or scripted Appium steps (`appium.observe_screen`, `appium.wait_for_visible`, `appium.tap_by_text`, `appium.type_text`).",
              "4. Assert screen state and absence of crashes (`verify.assert_screen_contains_text`, `verify.assert_no_crash_in_logcat`, `verify.collect_evidence`).",
              "5. Record iteration evidence and produce a summary report via `loop.generate_report` (and `loop.export_junit` / `loop.export_html` if needed)."
            ].join("\n")
          }
        }
      ];
    }
  },
  {
    name: "mobile-security-audit",
    description: "Run a mobile source, dependency, and binary security audit with release gate.",
    arguments: [
      {
        name: "threshold",
        description: "Minimum severity threshold that fails the release gate (e.g. high, critical)",
        required: false
      }
    ],
    buildMessages: (args) => {
      const threshold = args.threshold || "high";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Perform a mobile security audit and enforce a release gate at severity threshold "${threshold}".`
          }
        },
        {
          role: "assistant",
          content: {
            type: "text",
            text: [
              `I will execute MobiLoop's mobile security audit workflow (threshold: ${threshold}):`,
              "1. Detect project structure via `build.detect_project` and scan workspace source with `security.scan_source`.",
              "2. Audit third-party mobile dependencies with `security.scan_dependencies` and inspect any built APK/IPA/AAB artifacts with `security.inspect_binary`.",
              `3. Evaluate the release gate via \`security.release_gate\` using threshold "${threshold}".`,
              "4. Export machine-readable findings via `security.export_sarif` and generate prioritized remediation steps with `security.generate_test_plan`."
            ].join("\n")
          }
        }
      ];
    }
  },
  {
    name: "mobile-fix-and-retest",
    description: "Diagnose a mobile failure from evidence, apply a minimal patch, and retest.",
    arguments: [
      {
        name: "symptom",
        description: "Observed mobile bug, crash, or failed flow",
        required: true
      },
      {
        name: "platform",
        description: "Target platform (android or ios, defaults to auto-detect)",
        required: false
      }
    ],
    buildMessages: (args) => {
      const symptom = args.symptom;
      const platform = args.platform || "android or ios (auto-detected)";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Investigate, fix, and retest mobile issue: "${symptom}" on platform: ${platform}.`
          }
        },
        {
          role: "assistant",
          content: {
            type: "text",
            text: [
              `I will follow MobiLoop's bounded fix-and-retest loop for "${symptom}" (${platform}):`,
              "1. Reproduce and collect fresh evidence (`appium.observe_screen`, `device.pull_logs` / `ios.collect_logs`, `verify.collect_evidence`).",
              "2. Inspect relevant source files (`code.search_code`, `code.read_file`) to pinpoint the root cause rather than guessing.",
              "3. Apply a minimal, targeted fix with `code.apply_patch` (requiring explicit approval when approval enforcement is enabled).",
              "4. Re-run lint, unit tests, and the platform validation loop (`orchestrator.run_android_validation_loop` or `orchestrator.run_ios_validation_loop`) to confirm the symptom is resolved with fresh evidence.",
              "5. Record the iteration outcome with `loop.record_iteration` and summarize changes and evidence in `loop.generate_report`."
            ].join("\n")
          }
        }
      ];
    }
  },
  {
    name: "mobile-release-readiness",
    description:
      "Validate build health, QA evidence, security release gate, and CI reports before release.",
    arguments: [
      {
        name: "platform",
        description: "Target platform (android, ios, or both; defaults to both)",
        required: false
      }
    ],
    buildMessages: (args) => {
      const platform = args.platform || "android and ios";
      return [
        {
          role: "user",
          content: {
            type: "text",
            text: `Assess mobile release readiness for platform: ${platform}.`
          }
        },
        {
          role: "assistant",
          content: {
            type: "text",
            text: [
              `I will run MobiLoop's release-readiness checklist for ${platform}:`,
              "1. Verify toolchain and project configuration (`env.preflight`, `build.detect_project`).",
              "2. Run static analysis, unit tests, and release/bundle builds (`build.run_lint`, `build.run_unit_tests`, `build.build_release_candidate` / `build.build_aab` / `ios.build_app`).",
              "3. Execute smoke validation and performance collection (`orchestrator.run_android_validation_loop` / `orchestrator.run_ios_validation_loop`, `verify.collect_performance_metrics`).",
              "4. Run security scans and enforce the gate (`security.scan_source`, `security.scan_dependencies`, `security.inspect_binary`, `security.release_gate`, `security.export_sarif`).",
              "5. Collect artifact manifest and publish CI reports (`ci.collect_artifact_manifest`, `loop.generate_report`, `loop.export_junit`, `loop.export_html`)."
            ].join("\n")
          }
        }
      ];
    }
  }
];

export interface CreatedMcpServer {
  server: Server;
  config: ServerConfig;
  exposedTools: McpTool[];
}

export async function createMcpServer(
  name: string,
  tools: McpTool[],
  explicitConfig?: ServerConfig
): Promise<CreatedMcpServer> {
  const config = explicitConfig ?? (await loadConfig());
  const exposedTools = filterToolsByProfile(
    attachToolPolicies(tools, config.toolPolicies),
    config.toolProfile ?? "all"
  );
  const toolByName = new Map(exposedTools.map((tool) => [tool.name, tool]));
  const promptByName = new Map(CURATED_PROMPTS.map((prompt) => [prompt.name, prompt]));

  const server = new Server(
    {
      name,
      version: PACKAGE_VERSION
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {}
      }
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: exposedTools.map((tool) => ({
      name: tool.name,
      description: describeToolWithPolicy(tool),
      inputSchema: tool.inputSchema,
      annotations: toolAnnotationsForPolicy(tool.policy)
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const tool = toolByName.get(request.params.name);
    if (!tool) {
      return errorResponse(`Unknown tool: ${request.params.name}`);
    }
    if (extra?.signal?.aborted) {
      return redactToolResponse(
        errorResponse(`Tool call cancelled before execution: ${tool.name}`),
        config.redactArtifacts
      );
    }
    try {
      const input = request.params.arguments ?? {};
      enforceExecutionModePolicy(tool, config);
      enforceToolSecurityPolicy(tool, input, config);
      if (config.requireApproval && tool.policy?.requiresApproval && !hasApprovalPayload(input)) {
        const elicitationCaps = server.getClientCapabilities()?.elicitation;
        const supportsElicitation = Boolean(
          elicitationCaps &&
          (elicitationCaps.form !== undefined || Object.keys(elicitationCaps).length === 0)
        );
        if (supportsElicitation) {
          const elicitation = await server.elicitInput(
            buildApprovalElicitation(tool, input, config.redactArtifacts),
            extra?.signal ? { signal: extra.signal } : undefined
          );
          if (elicitation.action !== "accept" || elicitation.content?.approved !== true) {
            throw new Error(
              `Approval declined via MCP elicitation for ${tool.name} (action=${elicitation.action})`
            );
          }
        } else {
          enforceToolApproval(tool, input, config);
        }
      } else {
        enforceToolApproval(tool, input, config);
      }

      const progressToken = extra?._meta?.progressToken;
      const reportProgress =
        progressToken !== undefined
          ? async (progress: number, total?: number, message?: string): Promise<void> => {
              try {
                await server.notification({
                  method: "notifications/progress",
                  params: {
                    progressToken,
                    progress,
                    ...(total !== undefined ? { total } : {}),
                    ...(message !== undefined ? { message } : {})
                  }
                });
              } catch {
                // Ignore progress notification delivery errors so tool execution continues.
              }
            }
          : undefined;

      return redactToolResponse(
        await tool.handler(stripApproval(input), {
          config,
          signal: extra?.signal,
          reportProgress
        }),
        config.redactArtifacts
      );
    } catch (error) {
      return redactToolResponse(errorResponse(error), config.redactArtifacts);
    }
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: await listArtifactResources(config.artifactsDir)
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) =>
    readArtifactResource(request.params.uri, config)
  );

  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: CURATED_PROMPTS.map((prompt) => ({
      name: prompt.name,
      description: prompt.description,
      arguments: prompt.arguments
    }))
  }));

  server.setRequestHandler(GetPromptRequestSchema, async (request) => {
    const prompt = promptByName.get(request.params.name);
    if (!prompt) {
      throw new Error(`Unknown prompt: ${request.params.name}`);
    }
    const rawArgs = request.params.arguments ?? {};
    const resolvedArgs: Record<string, string> = {};
    for (const argSpec of prompt.arguments) {
      const value = rawArgs[argSpec.name];
      if (argSpec.required && (!value || value.trim() === "")) {
        throw new Error(`Missing required prompt argument: ${argSpec.name}`);
      }
      if (typeof value === "string" && value.trim() !== "") {
        resolvedArgs[argSpec.name] = value.trim();
      }
    }
    return {
      description: prompt.description,
      messages: prompt.buildMessages(resolvedArgs)
    };
  });

  return { server, config, exposedTools };
}

export async function runMcpServer(name: string, tools: McpTool[]): Promise<void> {
  const { server } = await createMcpServer(name, tools);
  await server.connect(new StdioServerTransport());
}

export function runAndExitOnError(name: string, tools: McpTool[]): void {
  runMcpServer(name, tools).catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`
    );
    process.exit(1);
  });
}

function enforceExecutionModePolicy(tool: McpTool, config: ServerConfig): void {
  const executionMode = config.executionMode ?? "interactive";
  if (executionMode === "ci" && tool.policy?.allowedInCi === false) {
    throw new Error(
      `Tool "${tool.name}" is blocked by policy in executionMode "ci" (allowedInCi is false).`
    );
  }
  if (executionMode === "interactive" && tool.policy?.allowedInInteractive === false) {
    throw new Error(
      `Tool "${tool.name}" is blocked by policy in executionMode "interactive" (allowedInInteractive is false).`
    );
  }
}

interface ListedResourceEntry {
  uri: string;
  name: string;
  mimeType: string;
  mtimeMs: number;
}

async function listArtifactResources(
  artifactsDir: string
): Promise<Array<{ uri: string; name: string; mimeType: string }>> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await fs.realpath(artifactsDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return [];
    }
    throw error;
  }

  const collected: ListedResourceEntry[] = [];
  const visitedDirs = new Set<string>([canonicalRoot]);
  await walkArtifactDir(canonicalRoot, canonicalRoot, 0, visitedDirs, collected);
  collected.sort(
    (left, right) => right.mtimeMs - left.mtimeMs || left.uri.localeCompare(right.uri)
  );
  return collected.slice(0, MAX_LISTED_RESOURCES).map(({ uri, name, mimeType }) => ({
    uri,
    name,
    mimeType
  }));
}

async function walkArtifactDir(
  canonicalRoot: string,
  currentDir: string,
  depth: number,
  visitedDirs: Set<string>,
  output: ListedResourceEntry[]
): Promise<void> {
  if (depth > MAX_RESOURCE_WALK_DEPTH) return;
  const entries = await fs.readdir(currentDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    let canonicalTarget: string;
    try {
      canonicalTarget = await fs.realpath(fullPath);
    } catch {
      continue;
    }
    if (!isStrictlyInside(canonicalRoot, canonicalTarget)) {
      continue;
    }
    let stats;
    try {
      stats = await fs.stat(canonicalTarget);
    } catch {
      continue;
    }
    if (stats.isDirectory()) {
      if (visitedDirs.has(canonicalTarget)) continue;
      visitedDirs.add(canonicalTarget);
      await walkArtifactDir(canonicalRoot, canonicalTarget, depth + 1, visitedDirs, output);
    } else if (stats.isFile()) {
      const posixRelative = path.relative(canonicalRoot, canonicalTarget).split(path.sep).join("/");
      const encodedPath = posixRelative
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      output.push({
        uri: `${ARTIFACTS_URI_PREFIX}${encodedPath}`,
        name: posixRelative,
        mimeType: mimeTypeForPath(canonicalTarget),
        mtimeMs: stats.mtimeMs
      });
    }
  }
}

async function readArtifactResource(uri: string, config: ServerConfig) {
  if (!uri.startsWith(ARTIFACTS_URI_PREFIX)) {
    throw new Error(`Unsupported resource URI: ${uri}`);
  }
  const rawRelative = uri.slice(ARTIFACTS_URI_PREFIX.length);
  if (!rawRelative || rawRelative.includes("\0")) {
    throw new Error(`Invalid artifact resource URI: ${uri}`);
  }
  const rawSegments = rawRelative.split("/");
  const decodedSegments: string[] = [];
  for (const segment of rawSegments) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error(`Malformed percent-encoding in resource URI: ${uri}`);
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new Error(`Resource URI escapes artifactsDir: ${uri}`);
    }
    decodedSegments.push(decoded);
  }

  const lexicalTarget = path.resolve(config.artifactsDir, ...decodedSegments);
  if (!isStrictlyInside(path.resolve(config.artifactsDir), lexicalTarget)) {
    throw new Error(`Resource URI escapes artifactsDir: ${uri}`);
  }

  let canonicalRoot: string;
  let canonicalTarget: string;
  try {
    canonicalRoot = await fs.realpath(config.artifactsDir);
    canonicalTarget = await fs.realpath(lexicalTarget);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Artifact resource not found: ${uri}`, { cause: error });
    }
    throw error;
  }

  if (!isStrictlyInside(canonicalRoot, canonicalTarget)) {
    throw new Error(`Resource URI escapes artifactsDir through a symbolic link: ${uri}`);
  }

  const stats = await fs.stat(canonicalTarget);
  if (!stats.isFile()) {
    throw new Error(`Artifact resource is not a file: ${uri}`);
  }

  const mimeType = mimeTypeForPath(canonicalTarget);
  if (isBinaryMimeType(mimeType)) {
    const bytes = await fs.readFile(canonicalTarget);
    return {
      contents: [
        {
          uri,
          mimeType,
          blob: bytes.toString("base64")
        }
      ]
    };
  }

  const rawText = await fs.readFile(canonicalTarget, "utf8");
  return {
    contents: [
      {
        uri,
        mimeType,
        text: config.redactArtifacts ? redactText(rawText) : rawText
      }
    ]
  };
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function mimeTypeForPath(filePath: string): string {
  switch (path.extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".mp4":
      return "video/mp4";
    case ".json":
    case ".sarif":
      return "application/json";
    case ".md":
    case ".markdown":
      return "text/markdown";
    case ".xml":
      return "application/xml";
    case ".html":
    case ".htm":
      return "text/html";
    default:
      return "text/plain";
  }
}

function isBinaryMimeType(mimeType: string): boolean {
  return mimeType === "image/png" || mimeType === "video/mp4";
}
