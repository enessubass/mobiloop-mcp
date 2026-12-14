import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { XMLParser } from "fast-xml-parser";
import { ServerConfig } from "../types.js";
import { Locator } from "./appium-client.js";
import { artifactRoot, ensureArtifactsDir, writeArtifactText } from "./artifacts.js";
import { resolveWorkspacePath, resolveWorkspacePathAllowArtifacts } from "./path-guard.js";
import { collectProjectStringConstants, extractAstFlow, tokenizeSource } from "./source-ast.js";

export interface FlowAction {
  tool: string;
  args?: Record<string, unknown>;
  description?: string;
  fallbackLocators?: Locator[];
}

export interface ScreenSignature {
  hash: string;
  tokens: string[];
  texts: string[];
  resourceIds: string[];
  contentDescriptions: string[];
  classes: string[];
  clickableTexts: string[];
}

export interface FlowCheckpoint {
  id: string;
  testName: string;
  name: string;
  order: number;
  signature: ScreenSignature;
  actionToNext?: FlowAction;
  actionsToNext?: FlowAction[];
  sourcePath?: string;
  screenshotPath?: string;
  createdAt: string;
  updatedAt: string;
}

export interface FlowRun {
  id: string;
  testName: string;
  status: string;
  checkpointIds: string[];
  artifacts: string[];
  startedAt: string;
  finishedAt?: string;
}

export interface CodeFlowAnalysis {
  generatedAt: string;
  framework: string;
  parserMode?: "ast";
  scannedFiles: number;
  i18nCount: number;
  screens: Array<{ name: string; file: string; line: number; confidence: number }>;
  routes: Array<{ route: string; target?: string; file: string; line: number; confidence: number }>;
  transitions: Array<{
    from?: string;
    to: string;
    trigger: string;
    file: string;
    line: number;
    confidence: number;
  }>;
  visibleTexts: Array<{ text: string; file: string; line: number }>;
  limitations: string[];
}

export interface FlowMemory {
  version: 1;
  updatedAt: string;
  checkpoints: FlowCheckpoint[];
  runs: FlowRun[];
  analyses: CodeFlowAnalysis[];
}

export interface ReplayPlan {
  matched: {
    checkpointId: string;
    checkpointName: string;
    order: number;
    score: number;
  };
  target: {
    checkpointId: string;
    checkpointName: string;
    order: number;
  };
  alreadyAtTarget: boolean;
  reason?: string;
  checkpointIds: string[];
  actions: Array<FlowAction & { fromCheckpointId: string; toCheckpointId?: string }>;
}

export function emptyFlowMemory(): FlowMemory {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    checkpoints: [],
    runs: [],
    analyses: []
  };
}

export async function readFlowMemory(config: ServerConfig): Promise<FlowMemory> {
  const raw = await fs.readFile(flowMemoryPath(config), "utf8").catch(() => undefined);
  if (!raw) return emptyFlowMemory();
  const parsed = JSON.parse(raw) as FlowMemory;
  return {
    version: 1,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
    checkpoints: Array.isArray(parsed.checkpoints) ? parsed.checkpoints : [],
    runs: Array.isArray(parsed.runs) ? parsed.runs : [],
    analyses: Array.isArray(parsed.analyses) ? parsed.analyses : []
  };
}

export async function writeFlowMemory(config: ServerConfig, memory: FlowMemory): Promise<string> {
  const dir = await ensureArtifactsDir(config, "flow");
  const filePath = path.join(dir, "memory.json");
  const tempPath = path.join(
    dir,
    `.memory-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  memory.updatedAt = new Date().toISOString();
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(memory, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.unlink(tempPath).catch(() => undefined);
    throw error;
  }
  return filePath;
}

export function flowMemoryPath(config: ServerConfig): string {
  return path.join(artifactRoot(config), "flow", "memory.json");
}

export function createScreenSignature(source: string): ScreenSignature {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: "",
    textNodeName: "#text"
  });
  const parsed = parser.parse(source);
  const texts = new Set<string>();
  const resourceIds = new Set<string>();
  const contentDescriptions = new Set<string>();
  const classes = new Set<string>();
  const clickableTexts = new Set<string>();
  const tokens = new Set<string>();

  visit(parsed);

  const sortedTokens = [...tokens].sort();
  const hash = crypto.createHash("sha256").update(sortedTokens.join("\n")).digest("hex");
  return {
    hash,
    tokens: sortedTokens,
    texts: [...texts].sort(),
    resourceIds: [...resourceIds].sort(),
    contentDescriptions: [...contentDescriptions].sort(),
    classes: [...classes].sort(),
    clickableTexts: [...clickableTexts].sort()
  };

  function visit(node: unknown, tagName?: string): void {
    if (Array.isArray(node)) {
      for (const entry of node) visit(entry, tagName);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const pkg = firstString(record.package);
    const nodeType = firstString(record.type) ?? tagName;
    if (pkg === "com.android.systemui" || nodeType === "XCUIElementTypeStatusBar") {
      return;
    }

    const rawText = firstString(record.text, record.label, record.name);
    const rawContentDesc = firstString(record["content-desc"], record.contentDescription);
    const resourceId = firstString(record["resource-id"], record.resourceId);
    const className = firstString(record.class, record.className, record.type);
    const clickable = String(record.clickable ?? "").toLowerCase() === "true";
    const enabledNotFalse = String(record.enabled ?? "true").toLowerCase() !== "false";
    const accessibleTrue = String(record.accessible ?? "").toLowerCase() === "true";
    const enabledTrue = String(record.enabled ?? "").toLowerCase() === "true";
    const isIosInteractive =
      enabledNotFalse &&
      Boolean(
        (nodeType &&
          /^XCUIElementType(?:Button|Link|Cell|Switch|Tab|SegmentedControl|MenuItem)$/i.test(
            nodeType
          )) ||
        (accessibleTrue && enabledTrue)
      );

    const text = rawText ? sanitizeVolatileText(rawText) : undefined;
    const contentDesc = rawContentDesc ? sanitizeVolatileText(rawContentDesc) : undefined;

    if (text) addValue(texts, tokens, "text", text, true);
    if (contentDesc) addValue(contentDescriptions, tokens, "content", contentDesc, true);
    if (resourceId) addValue(resourceIds, tokens, "id", resourceId, true);
    if (className) addValue(classes, tokens, "class", className, false);
    if ((clickable || isIosInteractive) && (text || contentDesc)) {
      const clickableLabel = text ?? contentDesc ?? "";
      clickableTexts.add(clickableLabel);
      const normalizedClickable = normalizeValue(clickableLabel);
      if (normalizedClickable) tokens.add(`clickable:${normalizedClickable}`);
    }

    for (const [key, value] of Object.entries(record)) {
      if (value && typeof value === "object") visit(value, key);
    }
  }
}

export function screenSimilarity(left: ScreenSignature, right: ScreenSignature): number {
  const leftTokens = new Set(left.tokens);
  const rightTokens = new Set(right.tokens);
  if (leftTokens.size === 0 && rightTokens.size === 0) return 0;
  if (left.hash === right.hash) return 1;
  let intersectionWeight = 0;
  let unionWeight = 0;
  for (const token of leftTokens) {
    const weight = tokenWeight(token);
    unionWeight += weight;
    if (rightTokens.has(token)) intersectionWeight += weight;
  }
  for (const token of rightTokens) {
    if (!leftTokens.has(token)) {
      unionWeight += tokenWeight(token);
    }
  }
  return unionWeight === 0 ? 0 : intersectionWeight / unionWeight;
}

function tokenWeight(token: string): number {
  if (token.startsWith("class:")) return 0.4;
  if (token.includes(":word:")) return 1.5;
  if (token.startsWith("id:") || token.startsWith("clickable:") || token.startsWith("text:")) {
    return 3.0;
  }
  if (token.startsWith("content:")) return 2.5;
  return 1.0;
}

function sanitizeVolatileText(value: string): string | undefined {
  let cleaned = value.trim();
  if (!cleaned) return undefined;
  // Strip UUIDs
  cleaned = cleaned.replace(
    /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
    " "
  );
  // Strip clock times (e.g. 12:34, 09:41 AM, 23:59:59)
  cleaned = cleaned.replace(/\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*(?:am|pm))?\b/gi, " ");
  // Strip percentages (e.g. 98%, 12.5%)
  cleaned = cleaned.replace(/(^|\s)[+-]?\d+(?:[.,]\d+)?\s*%(?=\s|$|[,.;:!?)])/g, "$1 ");
  // Strip currency values (e.g. $12.99, ₺150, €45,50, 150 TL, USD 20)
  cleaned = cleaned.replace(
    /(?:[$€£₺¥₹]\s*\d[\d.,]*|\d[\d.,]*\s*[$€£₺¥₹]|(?:USD|EUR|TRY|GBP|TL)\s*\d[\d.,]*|\b\d[\d.,]*\s*(?:USD|EUR|TRY|GBP|TL)\b)/gi,
    " "
  );
  // Strip standalone numbers (e.g. 42, 1,234.56)
  cleaned = cleaned.replace(/(^|\s)[+-]?\d[\d.,]*(?=\s|$|[,.;:!?)])/g, "$1 ");
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return undefined;
  return cleaned;
}

export async function readScreenSource(
  config: ServerConfig,
  input: { source?: string; sourcePath?: string }
): Promise<string> {
  if (input.source) return input.source;
  if (!input.sourcePath) throw new Error("source or sourcePath is required");
  const filePath = resolveWorkspacePathAllowArtifacts(config, input.sourcePath);
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error("sourcePath must point to a file");
  if (stat.size > 5_000_000) throw new Error("sourcePath is too large");
  return fs.readFile(filePath, "utf8");
}

export async function upsertCheckpoint(
  config: ServerConfig,
  input: {
    id?: string;
    testName: string;
    name: string;
    order?: number;
    signature: ScreenSignature;
    actionToNext?: FlowAction;
    actionsToNext?: FlowAction[];
    sourcePath?: string;
    screenshotPath?: string;
  }
): Promise<{ memoryPath: string; checkpoint: FlowCheckpoint }> {
  const memory = await readFlowMemory(config);
  const now = new Date().toISOString();
  const id =
    input.id ??
    stableCheckpointId(
      input.testName,
      input.name,
      input.order ?? nextOrder(memory, input.testName)
    );
  const existing = memory.checkpoints.find((checkpoint) => checkpoint.id === id);
  const checkpoint: FlowCheckpoint = {
    id,
    testName: input.testName,
    name: input.name,
    order: input.order ?? existing?.order ?? nextOrder(memory, input.testName),
    signature: input.signature,
    actionToNext: input.actionToNext,
    actionsToNext:
      input.actionsToNext && input.actionsToNext.length > 0 ? input.actionsToNext : undefined,
    sourcePath: input.sourcePath,
    screenshotPath: input.screenshotPath,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now
  };
  memory.checkpoints = existing
    ? memory.checkpoints.map((entry) => (entry.id === id ? checkpoint : entry))
    : [...memory.checkpoints, checkpoint];
  const memoryPath = await writeFlowMemory(config, memory);
  return { memoryPath, checkpoint };
}

export async function recordFlowRun(
  config: ServerConfig,
  input: {
    id?: string;
    testName: string;
    status: string;
    checkpointIds: string[];
    artifacts?: string[];
    startedAt?: string;
    finishedAt?: string;
  }
): Promise<{ memoryPath: string; run: FlowRun }> {
  const memory = await readFlowMemory(config);
  const now = new Date().toISOString();
  const run: FlowRun = {
    id: input.id ?? `${slug(input.testName)}-${now.replace(/[:.]/g, "-")}`,
    testName: input.testName,
    status: input.status,
    checkpointIds: input.checkpointIds,
    artifacts: input.artifacts ?? [],
    startedAt: input.startedAt ?? now,
    finishedAt: input.finishedAt ?? now
  };
  memory.runs.push(run);
  const memoryPath = await writeFlowMemory(config, memory);
  return { memoryPath, run };
}

export function buildReplayPlan(
  memory: FlowMemory,
  current: ScreenSignature,
  input: {
    testName?: string;
    targetCheckpointId?: string;
    minimumScore?: number;
  } = {}
): ReplayPlan {
  const checkpoints = input.testName
    ? memory.checkpoints.filter((checkpoint) => checkpoint.testName === input.testName)
    : memory.checkpoints;
  if (checkpoints.length === 0) throw new Error("No flow checkpoints are recorded yet");

  const minimumScore = input.minimumScore ?? 0.55;
  const best = checkpoints
    .map((checkpoint) => ({ checkpoint, score: screenSimilarity(current, checkpoint.signature) }))
    .sort((left, right) => right.score - left.score)[0];
  if (!best || best.score < minimumScore) {
    throw new Error(`Current screen did not match a recorded checkpoint above ${minimumScore}`);
  }

  const pathIds = resolveReplayPath(memory, best.checkpoint.testName, input.targetCheckpointId);
  const matchedIndex = pathIds.indexOf(best.checkpoint.id);
  if (matchedIndex < 0) {
    throw new Error(`Matched checkpoint ${best.checkpoint.id} is not in the selected replay path`);
  }
  const targetId = input.targetCheckpointId ?? pathIds[pathIds.length - 1];
  const target = memory.checkpoints.find((checkpoint) => checkpoint.id === targetId);
  if (!target) throw new Error(`Target checkpoint was not found: ${targetId}`);
  const targetIndex = pathIds.indexOf(target.id);
  if (targetIndex < 0)
    throw new Error(`Target checkpoint ${target.id} is not in the selected replay path`);

  const actionCheckpoints = pathIds
    .slice(matchedIndex, Math.max(matchedIndex, targetIndex))
    .map((id) => memory.checkpoints.find((checkpoint) => checkpoint.id === id))
    .filter((entry): entry is FlowCheckpoint => Boolean(entry));
  const actions = actionCheckpoints.flatMap((checkpoint, index) => {
    const stepActions =
      checkpoint.actionsToNext && checkpoint.actionsToNext.length > 0
        ? checkpoint.actionsToNext
        : checkpoint.actionToNext
          ? [checkpoint.actionToNext]
          : [];
    const toCheckpointId = actionCheckpoints[index + 1]?.id ?? pathIds[matchedIndex + index + 1];
    return stepActions.map((action) => ({
      ...action,
      fromCheckpointId: checkpoint.id,
      toCheckpointId
    }));
  });

  if (targetIndex < matchedIndex) {
    return {
      matched: {
        checkpointId: best.checkpoint.id,
        checkpointName: best.checkpoint.name,
        order: best.checkpoint.order,
        score: Number(best.score.toFixed(4))
      },
      target: {
        checkpointId: target.id,
        checkpointName: target.name,
        order: target.order
      },
      alreadyAtTarget: false,
      reason: "target_behind_current_screen",
      checkpointIds: [],
      actions: []
    };
  }

  return {
    matched: {
      checkpointId: best.checkpoint.id,
      checkpointName: best.checkpoint.name,
      order: best.checkpoint.order,
      score: Number(best.score.toFixed(4))
    },
    target: {
      checkpointId: target.id,
      checkpointName: target.name,
      order: target.order
    },
    alreadyAtTarget: targetIndex === matchedIndex,
    checkpointIds: pathIds.slice(matchedIndex, targetIndex + 1),
    actions: targetIndex === matchedIndex ? [] : actions
  };
}

export async function analyzeCodeFlow(
  config: ServerConfig,
  input: { maxFiles?: number; includeTests?: boolean; projectDir?: string } = {}
): Promise<CodeFlowAnalysis> {
  const scanRoot = input.projectDir
    ? resolveWorkspacePath(config, input.projectDir)
    : config.workspaceRoot;
  const framework = await detectFramework(scanRoot);
  const maxFiles = Math.max(1, Math.min(input.maxFiles ?? 500, 5000));
  const includeTests = input.includeTests ?? false;
  const collected: CollectedFiles = {
    sourceFiles: [],
    navXmlFiles: [],
    i18nFiles: []
  };
  await collectSourceFiles(scanRoot, collected, { includeTests, maxFiles });

  const i18nStrings = await loadI18nStrings(collected.i18nFiles);

  const analysis: CodeFlowAnalysis = {
    generatedAt: new Date().toISOString(),
    framework,
    parserMode: "ast",
    scannedFiles: collected.sourceFiles.length + collected.navXmlFiles.length,
    i18nCount: Object.keys(i18nStrings).length,
    screens: [],
    routes: [],
    transitions: [],
    visibleTexts: [],
    limitations: [
      "Static analysis is heuristic. Dynamic feature flags, server-driven UI, reflection, and generated navigation code may need runtime checkpoints.",
      "Use Appium checkpoint recording to turn these candidates into deterministic replay paths."
    ]
  };

  // Pass 1: load source files and collect cross-file string constants
  const loadedFiles: Array<{
    relative: string;
    relativeToScanRoot: string;
    content: string;
  }> = [];
  for (const filePath of collected.sourceFiles) {
    const content = await fs.readFile(filePath, "utf8").catch(() => "");
    if (!content) continue;
    loadedFiles.push({
      relative: toPosix(path.relative(config.workspaceRoot, filePath)),
      relativeToScanRoot: toPosix(path.relative(scanRoot, filePath)),
      content
    });
  }

  const globalSymbols = collectProjectStringConstants(
    loadedFiles.map((entry) => ({ filePath: entry.relative, content: entry.content }))
  );

  // Pass 2: syntax-aware, comment-safe AST extraction with cross-file constant resolution
  for (const entry of loadedFiles) {
    const ast = extractAstFlow(entry.relative, entry.content, globalSymbols);
    analysis.screens.push(...ast.screens);
    analysis.routes.push(...ast.routes);
    analysis.transitions.push(...ast.transitions);
    analysis.visibleTexts.push(...ast.visibleTexts);

    const fileScreens = ast.screens.map((screen) => ({ name: screen.name, line: screen.line }));
    detectExpoRouterFileRoute(
      entry.content,
      entry.relative,
      entry.relativeToScanRoot,
      analysis,
      fileScreens
    );

    if (Object.keys(i18nStrings).length > 0) {
      for (const ref of ast.i18nReferences) {
        const resolved = i18nStrings[ref.key]?.trim();
        if (resolved && resolved.length >= 2 && resolved.length <= 120 && !/[{};]/.test(resolved)) {
          analysis.visibleTexts.push({
            text: resolved,
            file: entry.relative,
            line: ref.line
          });
        }
      }
    }
  }

  for (const xmlPath of collected.navXmlFiles) {
    const relative = toPosix(path.relative(config.workspaceRoot, xmlPath));
    const content = await fs.readFile(xmlPath, "utf8").catch(() => "");
    if (!content) continue;
    detectAndroidNavigationXml(content, relative, analysis, i18nStrings);
  }

  analysis.screens = uniqueBy(
    analysis.screens,
    (entry) => `${entry.file}:${entry.line}:${entry.name}`
  ).slice(0, 300);
  analysis.routes = uniqueBy(
    analysis.routes,
    (entry) => `${entry.file}:${entry.line}:${entry.route}:${entry.target ?? ""}`
  ).slice(0, 300);
  analysis.transitions = uniqueBy(
    analysis.transitions,
    (entry) => `${entry.file}:${entry.line}:${entry.from ?? ""}:${entry.to}:${entry.trigger}`
  ).slice(0, 500);
  analysis.visibleTexts = uniqueBy(
    analysis.visibleTexts,
    (entry) => `${entry.file}:${entry.line}:${entry.text}`
  ).slice(0, 500);
  return analysis;
}

export async function persistCodeFlowAnalysis(
  config: ServerConfig,
  analysis: CodeFlowAnalysis
): Promise<{ jsonPath: string; markdownPath: string; memoryPath: string }> {
  const jsonPath = await writeArtifactText(
    config,
    "flow",
    "code-flow-analysis",
    "json",
    JSON.stringify(analysis, null, 2)
  );
  const markdownPath = await writeArtifactText(
    config,
    "flow",
    "code-flow-analysis",
    "md",
    renderCodeFlowAnalysis(analysis)
  );
  const memory = await readFlowMemory(config);
  memory.analyses.push(analysis);
  memory.analyses = memory.analyses.slice(-20);
  const memoryPath = await writeFlowMemory(config, memory);
  return { jsonPath, markdownPath, memoryPath };
}

export function renderCodeFlowAnalysis(analysis: CodeFlowAnalysis): string {
  const lines = [
    "# Code Flow Analysis",
    "",
    `Generated: ${analysis.generatedAt}`,
    `Framework: ${analysis.framework}`,
    ...(analysis.parserMode ? [`Parser mode: ${analysis.parserMode}`] : []),
    `Scanned files: ${analysis.scannedFiles}`,
    `Resolved i18n strings: ${analysis.i18nCount ?? 0}`,
    "",
    "## Screens",
    ""
  ];
  for (const screen of analysis.screens.slice(0, 100)) {
    lines.push(`- ${screen.name} (${screen.file}:${screen.line}, confidence ${screen.confidence})`);
  }
  lines.push("", "## Routes", "");
  for (const route of analysis.routes.slice(0, 100)) {
    lines.push(
      `- ${route.route}${route.target ? ` -> ${route.target}` : ""} (${route.file}:${route.line})`
    );
  }
  lines.push("", "## Transitions", "");
  for (const transition of analysis.transitions.slice(0, 150)) {
    const edge = transition.from ? `${transition.from} -> ${transition.to}` : transition.to;
    lines.push(`- ${edge} [${transition.trigger}] (${transition.file}:${transition.line})`);
  }
  lines.push("", "## Visible Text Candidates", "");
  for (const visibleText of analysis.visibleTexts.slice(0, 150)) {
    lines.push(`- "${visibleText.text}" (${visibleText.file}:${visibleText.line})`);
  }
  lines.push("", "## Limitations", "");
  for (const limitation of analysis.limitations) {
    lines.push(`- ${limitation}`);
  }
  lines.push("");
  return lines.join("\n");
}

function resolveReplayPath(
  memory: FlowMemory,
  testName: string,
  targetCheckpointId?: string
): string[] {
  const successfulRuns = memory.runs
    .filter(
      (run) =>
        run.testName === testName &&
        run.checkpointIds.length > 0 &&
        ["passed", "success"].includes(run.status)
    )
    .slice()
    .reverse();
  const latestRun =
    successfulRuns[0] ??
    memory.runs
      .filter((run) => run.testName === testName && run.checkpointIds.length > 0)
      .slice()
      .reverse()[0];
  if (latestRun) {
    if (targetCheckpointId && !latestRun.checkpointIds.includes(targetCheckpointId)) {
      throw new Error(
        `Target checkpoint ${targetCheckpointId} is not in latest run ${latestRun.id}`
      );
    }
    return latestRun.checkpointIds;
  }
  const ordered = memory.checkpoints
    .filter((checkpoint) => checkpoint.testName === testName)
    .sort((left, right) => left.order - right.order)
    .map((checkpoint) => checkpoint.id);
  if (targetCheckpointId && !ordered.includes(targetCheckpointId)) {
    throw new Error(`Target checkpoint ${targetCheckpointId} is not in recorded checkpoint order`);
  }
  return ordered;
}

function addValue(
  target: Set<string>,
  tokens: Set<string>,
  prefix: string,
  value: string,
  includeWords: boolean
): void {
  const normalized = normalizeValue(value);
  if (!normalized) return;
  target.add(value.trim());
  tokens.add(`${prefix}:${normalized}`);
  if (includeWords) {
    for (const part of normalized.split(/\s+/).filter(Boolean)) {
      if (part.length >= 2) tokens.add(`${prefix}:word:${part}`);
    }
  }
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function normalizeValue(value: string): string {
  return value.toLocaleLowerCase("en-US").replace(/\s+/g, " ").trim();
}

function nextOrder(memory: FlowMemory, testName: string): number {
  const orders = memory.checkpoints
    .filter((checkpoint) => checkpoint.testName === testName)
    .map((checkpoint) => checkpoint.order);
  return orders.length === 0 ? 1 : Math.max(...orders) + 1;
}

function stableCheckpointId(testName: string, name: string, order: number): string {
  return `${slug(testName)}-${String(order).padStart(3, "0")}-${slug(name)}`;
}

function slug(value: string): string {
  return (
    value
      .toLocaleLowerCase("en-US")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "flow"
  );
}

async function detectFramework(root: string): Promise<string> {
  const hasPubspec = await exists(path.join(root, "pubspec.yaml"));
  if (hasPubspec) return "flutter";
  const packageJson = await fs.readFile(path.join(root, "package.json"), "utf8").catch(() => "");
  if (/(?:react-native|expo-router|"expo")/.test(packageJson)) return "react-native";
  if (await isAndroidProject(root)) return "android";
  if (await isIosProject(root)) return "ios";
  return "unknown";
}

async function isAndroidProject(root: string): Promise<boolean> {
  if (await exists(path.join(root, "android"))) return true;
  const androidMarkers = [
    "settings.gradle",
    "settings.gradle.kts",
    "build.gradle",
    "build.gradle.kts",
    path.join("app", "src", "main", "AndroidManifest.xml")
  ];
  for (const marker of androidMarkers) {
    if (await exists(path.join(root, marker))) return true;
  }
  return false;
}

async function isIosProject(root: string): Promise<boolean> {
  if (await exists(path.join(root, "ios"))) return true;
  if (await exists(path.join(root, "Package.swift"))) return true;
  const entries = await fs.readdir(root).catch(() => []);
  return entries.some((entry) => /\.(?:xcodeproj|xcworkspace)$/.test(entry));
}

async function exists(filePath: string): Promise<boolean> {
  return fs.access(filePath).then(
    () => true,
    () => false
  );
}

interface CollectedFiles {
  sourceFiles: string[];
  navXmlFiles: string[];
  i18nFiles: string[];
}

async function collectSourceFiles(
  dir: string,
  output: CollectedFiles,
  options: { includeTests: boolean; maxFiles: number }
): Promise<void> {
  const rawEntries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const entries = rawEntries.slice().sort((left, right) => {
    if (left.name < right.name) return -1;
    if (left.name > right.name) return 1;
    return 0;
  });

  for (const entry of entries) {
    if (entry.name.startsWith(".") && ![".storybook"].includes(entry.name)) continue;
    const filePath = path.join(dir, entry.name);
    const posixPath = toPosix(filePath);
    if (entry.isDirectory()) {
      if (
        ["node_modules", "dist", "build", ".dart_tool", ".gradle", "Pods", ".mobiloop"].includes(
          entry.name
        )
      ) {
        continue;
      }
      if (!options.includeTests && ["test", "tests", "__tests__"].includes(entry.name)) continue;
      await collectSourceFiles(filePath, output, options);
    } else if (entry.isFile()) {
      if (isI18nFile(posixPath, entry.name)) {
        if (output.i18nFiles.length < 200) output.i18nFiles.push(filePath);
        continue;
      }
      if (/(?:^|\/)res\/navigation\/[^/]+\.xml$/i.test(posixPath)) {
        if (output.navXmlFiles.length < 200) output.navXmlFiles.push(filePath);
        continue;
      }
      if (
        output.sourceFiles.length < options.maxFiles &&
        /\.(dart|kt|java|swift|m|mm|js|jsx|ts|tsx)$/.test(entry.name) &&
        !/\.(?:g|freezed|gr)\.dart$/i.test(entry.name)
      ) {
        output.sourceFiles.push(filePath);
      }
    }
  }
}

function isI18nFile(posixPath: string, fileName: string): boolean {
  if (/(?:^|\/)res\/values[^/]*\/strings\.xml$/i.test(posixPath)) return true;
  if (/\.arb$/i.test(fileName)) return true;
  if (/^Localizable\.strings$/i.test(fileName)) return true;
  if (/(?:^|\/)(?:locales|i18n)\/.+\.json$/i.test(posixPath)) return true;
  return false;
}

async function loadI18nStrings(i18nFiles: string[]): Promise<Record<string, string>> {
  const strings: Record<string, string> = {};
  const sortedFiles = i18nFiles.slice().sort((left, right) => {
    const score = (filePath: string): number => {
      const normalized = toPosix(filePath).toLowerCase();
      if (/\/values\/strings\.xml$/.test(normalized)) return 0;
      if (/(?:^|\/|_)(?:en|en_us|en-us)\.(?:arb|json)$/.test(normalized)) return 1;
      if (/\/en\.lproj\/localizable\.strings$/.test(normalized)) return 1;
      return 2;
    };
    const diff = score(left) - score(right);
    if (diff !== 0) return diff;
    return left < right ? -1 : left > right ? 1 : 0;
  });

  for (const filePath of sortedFiles) {
    const content = await fs.readFile(filePath, "utf8").catch(() => "");
    if (!content) continue;
    const lower = toPosix(filePath).toLowerCase();
    if (lower.endsWith("strings.xml")) {
      for (const match of content.matchAll(
        /<string\s+[^>]*name\s*=\s*["']([^"']+)["'][^>]*>([\s\S]{0,500}?)<\/string>/g
      )) {
        const key = match[1]?.trim();
        const value = decodeXmlEntities(match[2] ?? "").trim();
        if (key && value && !(key in strings)) {
          strings[key] = value;
        }
      }
    } else if (lower.endsWith(".arb")) {
      try {
        const parsed = JSON.parse(content) as Record<string, unknown>;
        for (const [key, value] of Object.entries(parsed)) {
          if (key.startsWith("@") || typeof value !== "string") continue;
          const trimmed = value.trim();
          if (trimmed && !(key in strings)) strings[key] = trimmed;
        }
      } catch {
        // Ignore malformed ARB file.
      }
    } else if (lower.endsWith("localizable.strings")) {
      const stripped = content.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      for (const match of stripped.matchAll(/"((?:[^"\\]|\\.)+)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/g)) {
        const key = unescapeQuoted(match[1] ?? "").trim();
        const value = unescapeQuoted(match[2] ?? "").trim();
        if (key && value && !(key in strings)) strings[key] = value;
      }
    } else if (lower.endsWith(".json")) {
      try {
        const parsed = JSON.parse(content) as unknown;
        flattenLocaleJson(parsed, "", strings);
      } catch {
        // Ignore malformed locale JSON.
      }
    }
  }
  return strings;
}

function flattenLocaleJson(value: unknown, prefix: string, out: Record<string, string>): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed) {
        if (!(fullKey in out)) out[fullKey] = trimmed;
        if (prefix && !(key in out)) out[key] = trimmed;
      }
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      flattenLocaleJson(entry, fullKey, out);
    }
  }
}

const XML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'"
};

function decodeXmlEntities(value: string): string {
  return value
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/&(amp|lt|gt|quot|apos);/g, (entity) => XML_ENTITIES[entity] ?? entity);
}

function unescapeQuoted(value: string): string {
  return value.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\");
}

function buildLineIndex(content: string): number[] {
  const starts = [0];
  for (let index = 0; index < content.length; index += 1) {
    if (content.charCodeAt(index) === 10) starts.push(index + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let low = 0;
  let high = lineStarts.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (lineStarts[mid] <= offset) low = mid + 1;
    else high = mid - 1;
  }
  return high + 1;
}

function detectExpoRouterFileRoute(
  content: string,
  file: string,
  relativeToScanRoot: string,
  analysis: CodeFlowAnalysis,
  fileScreens: Array<{ name: string; line: number }>
): void {
  const match = relativeToScanRoot.match(/^(?:src\/)?app\/(.+)\.(?:tsx|jsx)$/);
  if (!match?.[1]) return;
  const rawRoutePath = match[1];
  const segments = rawRoutePath.split("/");
  const leaf = segments[segments.length - 1];
  if (!leaf || leaf.startsWith("_") || leaf.startsWith("+")) return;

  let route = `/${rawRoutePath}`;
  if (route === "/index") {
    route = "/";
  } else if (route.endsWith("/index")) {
    route = route.slice(0, -"/index".length) || "/";
  }

  const tokens = tokenizeSource(content, path.extname(file));
  let defaultExport: string | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    if (
      tokens[i].kind === "ident" &&
      tokens[i].value === "export" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "default"
    ) {
      if (
        tokens[i + 2]?.kind === "ident" &&
        tokens[i + 2]?.value === "function" &&
        tokens[i + 3]?.kind === "ident" &&
        /^[A-Z]/.test(tokens[i + 3].value)
      ) {
        defaultExport = tokens[i + 3].value;
        break;
      }
      if (tokens[i + 2]?.kind === "ident" && /^[A-Z]/.test(tokens[i + 2].value)) {
        defaultExport = tokens[i + 2].value;
        break;
      }
    }
  }

  const derivedName =
    defaultExport ??
    `${leaf
      .replace(/^\[|\]$/g, "")
      .replace(/(^|[^a-zA-Z0-9]+)([a-zA-Z0-9])/g, (_m, _sep, ch: string) =>
        ch.toUpperCase()
      )}Screen`;

  if (!fileScreens.some((screen) => screen.name === derivedName)) {
    analysis.screens.push({ name: derivedName, file, line: 1, confidence: 0.82 });
    fileScreens.push({ name: derivedName, line: 1 });
  }
  analysis.routes.push({
    route,
    target: derivedName,
    file,
    line: 1,
    confidence: 0.88
  });
}

function detectAndroidNavigationXml(
  content: string,
  file: string,
  analysis: CodeFlowAnalysis,
  i18nStrings: Record<string, string>
): void {
  const lineStarts = buildLineIndex(content);
  const idToName = new Map<string, string>();
  const nodeBlocks: Array<{
    name: string;
    id?: string;
    startOffset: number;
    endOffset: number;
    body: string;
  }> = [];

  for (const match of content.matchAll(
    /<(fragment|activity|dialog)\b([\s\S]{0,1200}?)(?:\/>|>([\s\S]{0,4000}?)<\/\1>)/g
  )) {
    if (match.index === undefined) continue;
    const attrs = match[2] ?? "";
    const inner = match[3] ?? "";
    const id = attrs.match(/android:id\s*=\s*"@\+?id\/([^"]+)"/)?.[1];
    const fullClass = attrs.match(/android:name\s*=\s*"([^"]+)"/)?.[1];
    const shortClass = fullClass ? fullClass.split(".").pop() : undefined;
    const label = attrs.match(/android:label\s*=\s*"([^"]+)"/)?.[1];
    const screenName = shortClass ?? id;
    const line = lineNumberAt(lineStarts, match.index);

    if (id && screenName) idToName.set(id, screenName);
    if (screenName) {
      analysis.screens.push({ name: screenName, file, line, confidence: 0.85 });
      analysis.routes.push({
        route: id ?? screenName,
        target: shortClass ?? screenName,
        file,
        line,
        confidence: 0.84
      });
      nodeBlocks.push({
        name: screenName,
        id,
        startOffset: match.index,
        endOffset: match.index + match[0].length,
        body: inner
      });
    }

    if (label) {
      const stringKey = label.match(/^@string\/([A-Za-z0-9_]+)$/)?.[1];
      const resolvedLabel = stringKey ? i18nStrings[stringKey] : label;
      if (resolvedLabel && !resolvedLabel.startsWith("@") && resolvedLabel.length >= 2) {
        analysis.visibleTexts.push({ text: resolvedLabel, file, line });
      }
    }
  }

  for (const block of nodeBlocks) {
    for (const actionMatch of block.body.matchAll(/<action\b([\s\S]{0,600}?)\/?>/g)) {
      const actionAttrs = actionMatch[1] ?? "";
      const destinationId = actionAttrs.match(/app:destination\s*=\s*"@\+?id\/([^"]+)"/)?.[1];
      if (!destinationId) continue;
      const actionId = actionAttrs.match(/android:id\s*=\s*"@\+?id\/([^"]+)"/)?.[1];
      const offsetInFile =
        block.startOffset +
        Math.max(0, content.slice(block.startOffset, block.endOffset).indexOf(actionMatch[0]));
      analysis.transitions.push({
        from: block.name,
        to: idToName.get(destinationId) ?? destinationId,
        trigger: actionId ? `nav_xml:${actionId}` : "nav_xml.action",
        file,
        line: lineNumberAt(lineStarts, offsetInFile),
        confidence: 0.86
      });
    }
  }
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function uniqueBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  const output: T[] = [];
  for (const item of items) {
    const value = key(item);
    if (seen.has(value)) continue;
    seen.add(value);
    output.push(item);
  }
  return output;
}
