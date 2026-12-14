import path from "node:path";
import { AppiumClient, Locator, LocatorStrategy } from "../utils/appium-client.js";
import { McpTool, jsonResponse } from "../types.js";
import { arraySchema, booleanSchema, numberSchema, objectSchema, stringSchema } from "../schema.js";
import {
  analyzeCodeFlow,
  buildReplayPlan,
  createScreenSignature,
  emptyFlowMemory,
  persistCodeFlowAnalysis,
  readFlowMemory,
  readScreenSource,
  recordFlowRun,
  screenSimilarity,
  upsertCheckpoint,
  writeFlowMemory,
  FlowAction,
  CodeFlowAnalysis
} from "../utils/flow-memory.js";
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
import { writeArtifactText } from "../utils/artifacts.js";
import { runCommand } from "../utils/shell.js";

const VALID_LOCATOR_STRATEGIES: readonly LocatorStrategy[] = [
  "accessibility id",
  "id",
  "xpath",
  "text",
  "class name",
  "android uiautomator",
  "ios predicate string",
  "-ios class chain",
  "css selector",
  "-android viewtag"
];

const PERMISSION_DISMISS_TEXTS = [
  "Allow",
  "While using the app",
  "Allow While Using App",
  "Only this time",
  "OK",
  "Continue",
  "İzin Ver",
  "Uygulamayı kullanırken",
  "Tamam",
  "Dismiss",
  "Not Now",
  "Don't Allow"
];

const GOAL_STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "into",
  "test",
  "tests",
  "flow",
  "app",
  "mobile",
  "user",
  "can",
  "should",
  "verify",
  "check",
  "screen",
  "ve",
  "ile",
  "bir",
  "için",
  "olan"
]);

export function flowTools(): McpTool[] {
  return [
    {
      name: "flow.analyze_from_code",
      description:
        "Infer mobile screens, routes, transitions, i18n strings, and visible text candidates from source code.",
      inputSchema: objectSchema(
        {
          maxFiles: numberSchema,
          includeTests: booleanSchema,
          projectDir: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const analysis = await analyzeCodeFlow(config, {
          maxFiles: optionalNumber(args, "maxFiles"),
          includeTests: optionalBoolean(args, "includeTests"),
          projectDir: optionalString(args, "projectDir")
        });
        const artifacts = await persistCodeFlowAnalysis(config, analysis);
        return jsonResponse({ analysis: analysis as never, ...artifacts });
      }
    },
    {
      name: "flow.generate_test_scenarios",
      description:
        "Generate candidate mobile E2E scenarios from static source-flow analysis for an AI agent to execute/refine.",
      inputSchema: objectSchema(
        {
          goal: stringSchema,
          maxFiles: numberSchema,
          maxScenarios: numberSchema,
          includeNegativeCases: booleanSchema,
          includeTests: booleanSchema,
          projectDir: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const analysis = await analyzeCodeFlow(config, {
          maxFiles: optionalNumber(args, "maxFiles"),
          includeTests: optionalBoolean(args, "includeTests"),
          projectDir: optionalString(args, "projectDir")
        });
        const scenarios = generateScenariosFromAnalysis(analysis, {
          goal: optionalString(args, "goal"),
          maxScenarios: optionalNumber(args, "maxScenarios") ?? 10,
          includeNegativeCases: optionalBoolean(args, "includeNegativeCases") ?? true
        });
        const artifactPath = await writeArtifactText(
          config,
          "flow",
          "generated-test-scenarios",
          "json",
          JSON.stringify(
            {
              generatedAt: new Date().toISOString(),
              goal: optionalString(args, "goal"),
              analysis,
              scenarios
            },
            null,
            2
          )
        );
        return jsonResponse({
          generatedAt: new Date().toISOString(),
          goal: optionalString(args, "goal"),
          framework: analysis.framework,
          artifactPath,
          scenarios: scenarios as never,
          limitations: [
            "Scenarios are generated from static code heuristics and should be validated through Appium/runtime evidence.",
            "Prefer exact text/accessibility/resource-id locators before coordinate taps."
          ]
        });
      }
    },
    {
      name: "flow.select_scenarios_for_diff",
      description:
        "Select impacted mobile test scenarios from changed files (or git diff) using direct and 1-hop transition graph impact analysis.",
      inputSchema: objectSchema(
        {
          changedFiles: arraySchema(stringSchema),
          baseRef: stringSchema,
          goal: stringSchema,
          projectDir: stringSchema,
          maxScenarios: numberSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const explicitChanged = optionalStringArray(args, "changedFiles");
        const baseRef = optionalString(args, "baseRef");
        const goal = optionalString(args, "goal");
        const projectDir = optionalString(args, "projectDir");
        const maxScenarios = Math.max(1, Math.min(optionalNumber(args, "maxScenarios") ?? 10, 50));

        const changedFiles =
          explicitChanged !== undefined
            ? explicitChanged.map(normalizeRelPath).filter(Boolean)
            : await detectGitChangedFiles(config, baseRef);

        const analysis = await analyzeCodeFlow(config, { projectDir });
        const impact = computeDiffImpact(analysis, changedFiles);
        const allScenarios = generateScenariosFromAnalysis(analysis, {
          goal,
          maxScenarios: 50,
          includeNegativeCases: true
        });
        const matchedScenarios =
          changedFiles.length === 0
            ? []
            : allScenarios.filter((scenario) => scenarioMatchesImpact(scenario, impact));
        const selectedScenarios = matchedScenarios.slice(0, maxScenarios);
        const skippedCount = Math.max(0, allScenarios.length - selectedScenarios.length);

        return jsonResponse({
          changedFiles,
          ...(baseRef ? { baseRef } : {}),
          framework: analysis.framework,
          impactedScreens: impact.impactedScreens,
          impactedRoutes: impact.impactedRoutes,
          selectedScenarios: selectedScenarios as never,
          skippedCount
        });
      }
    },
    {
      name: "flow.run_script",
      description:
        "Run a high-level JSON flow DSL over an Appium session: waitText, tapText, tapAccessibilityId, tapResourceId, scrollToText, type, hideKeyboard, assertText, observe, collectEvidence, back, swipe, longPress, handleAlert, switchContext, checkpoint (with optional and retryCount support).",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          testName: stringSchema,
          steps: arraySchema({ type: "object", additionalProperties: true }),
          prefix: stringSchema,
          delayMs: numberSchema,
          stopOnFailure: booleanSchema
        },
        ["sessionId", "steps"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const client = new AppiumClient({ serverUrl });
        const steps = objectArray(args.steps);
        const delayMs = Math.max(0, Math.min(optionalNumber(args, "delayMs") ?? 300, 10_000));
        const stopOnFailure = optionalBoolean(args, "stopOnFailure") ?? true;
        const prefix = optionalString(args, "prefix") ?? "flow-script";
        const testName = optionalString(args, "testName") ?? "flow-script";
        const executed: Array<Record<string, unknown>> = [];
        const evidence: Array<Record<string, unknown>> = [];

        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index];
          const startedAt = new Date().toISOString();
          const retryCount = Math.max(
            0,
            Math.min(Math.floor(optionalNumber(step, "retryCount") ?? 0), 3)
          );
          const optional = optionalBoolean(step, "optional") ?? false;
          let attempts = 0;
          let succeeded = false;
          let lastError: unknown;
          let result: Record<string, unknown> | undefined;

          for (let attempt = 0; attempt <= retryCount; attempt += 1) {
            attempts = attempt + 1;
            try {
              result = await executeScriptStep(client, sessionId, step, {
                config,
                index,
                prefix,
                testName,
                serverUrl
              });
              succeeded = true;
              break;
            } catch (error) {
              lastError = error;
              if (attempt < retryCount) {
                await sleep(Math.min(500, Math.max(50, delayMs || 150)));
              }
            }
          }

          if (succeeded) {
            executed.push({
              index,
              startedAt,
              passed: true,
              ...(attempts > 1 ? { attempts } : {}),
              step: step as never,
              result: result as never
            });
            if (result && typeof result === "object" && "evidence" in result) {
              evidence.push((result as { evidence: Record<string, unknown> }).evidence);
            }
          } else {
            const failure = lastError instanceof Error ? lastError.message : String(lastError);
            if (optional) {
              executed.push({
                index,
                startedAt,
                passed: true,
                skipped: true,
                optional: true,
                ...(attempts > 1 ? { attempts } : {}),
                step: step as never,
                failure
              });
            } else {
              executed.push({
                index,
                startedAt,
                passed: false,
                ...(attempts > 1 ? { attempts } : {}),
                step: step as never,
                failure
              });
              if (stopOnFailure) {
                return jsonResponse({
                  passed: false,
                  serverUrl,
                  sessionId,
                  executed: executed as never,
                  evidence: evidence as never
                });
              }
            }
          }
          if (delayMs > 0) await sleep(delayMs);
        }

        return jsonResponse({
          passed: executed.every((entry) => entry.passed),
          serverUrl,
          sessionId,
          executed: executed as never,
          evidence: evidence as never
        });
      }
    },
    {
      name: "flow.record_checkpoint",
      description:
        "Record a runtime screen checkpoint from Appium source/session and optional action(s) needed to reach the next checkpoint.",
      inputSchema: objectSchema(
        {
          testName: stringSchema,
          name: stringSchema,
          checkpointId: stringSchema,
          order: numberSchema,
          source: stringSchema,
          sourcePath: stringSchema,
          screenshotPath: stringSchema,
          sessionId: stringSchema,
          serverUrl: stringSchema,
          prefix: stringSchema,
          actionToNext: { type: "object", additionalProperties: true },
          actionsToNext: arraySchema({ type: "object", additionalProperties: true })
        },
        ["testName", "name"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const testName = requireString(args, "testName");
        const name = requireString(args, "name");
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = optionalString(args, "sessionId");
        const prefix = optionalString(args, "prefix") ?? `flow-${testName}-${name}`;
        let source = optionalString(args, "source");
        let sourcePath = optionalString(args, "sourcePath");
        let screenshotPath = optionalString(args, "screenshotPath");

        if (sessionId) {
          const client = new AppiumClient({ serverUrl });
          source = await client.pageSource(sessionId);
          sourcePath = await writeArtifactText(config, "sources", prefix, "xml", source);
          screenshotPath =
            screenshotPath ?? (await client.saveScreenshot(config, sessionId, prefix));
        } else {
          source = await readScreenSource(config, { source, sourcePath });
          if (!sourcePath) {
            sourcePath = await writeArtifactText(config, "flow/sources", prefix, "xml", source);
          }
        }

        const actionToNext = optionalAction(args, "actionToNext");
        const actionsToNext = optionalActionArray(args, "actionsToNext");
        const signature = createScreenSignature(source);
        const result = await upsertCheckpoint(config, {
          id: optionalString(args, "checkpointId"),
          testName,
          name,
          order: optionalNumber(args, "order"),
          signature,
          actionToNext,
          actionsToNext,
          sourcePath,
          screenshotPath
        });
        return jsonResponse({
          memoryPath: result.memoryPath,
          checkpoint: result.checkpoint as never,
          signatureSummary: signatureSummary(signature) as never,
          evidence: {
            label: prefix,
            timestamp: new Date().toISOString(),
            screenshotPath,
            sourcePath
          }
        });
      }
    },
    {
      name: "flow.record_test_run",
      description:
        "Record the ordered checkpoint ids for a test run. The latest passed run becomes the default replay path.",
      inputSchema: objectSchema(
        {
          runId: stringSchema,
          testName: stringSchema,
          status: stringSchema,
          checkpointIds: arraySchema(stringSchema),
          artifacts: arraySchema(stringSchema),
          startedAt: stringSchema,
          finishedAt: stringSchema
        },
        ["testName", "status", "checkpointIds"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const checkpointIds = optionalStringArray(args, "checkpointIds") ?? [];
        if (checkpointIds.length === 0)
          throw new Error("checkpointIds must contain at least one checkpoint id");
        const result = await recordFlowRun(config, {
          id: optionalString(args, "runId"),
          testName: requireString(args, "testName"),
          status: requireString(args, "status"),
          checkpointIds,
          artifacts: optionalStringArray(args, "artifacts"),
          startedAt: optionalString(args, "startedAt"),
          finishedAt: optionalString(args, "finishedAt")
        });
        return jsonResponse({ memoryPath: result.memoryPath, run: result.run as never });
      }
    },
    {
      name: "flow.plan_replay",
      description:
        "Match the current screen against recorded checkpoints and return Appium actions needed to reach a target checkpoint.",
      inputSchema: objectSchema(
        {
          testName: stringSchema,
          targetCheckpointId: stringSchema,
          minimumScore: numberSchema,
          source: stringSchema,
          sourcePath: stringSchema,
          sessionId: stringSchema,
          serverUrl: stringSchema
        },
        []
      ),
      async handler(input, { config }) {
        const args = asObject(input ?? {});
        const source = await sourceFromInput(config, args);
        const signature = createScreenSignature(source);
        const memory = await readFlowMemory(config);
        const plan = buildReplayPlan(memory, signature, {
          testName: optionalString(args, "testName"),
          targetCheckpointId: optionalString(args, "targetCheckpointId"),
          minimumScore: optionalNumber(args, "minimumScore")
        });
        return jsonResponse({
          memoryPath: `${config.artifactsDir}/flow/memory.json`,
          currentSignature: signatureSummary(signature) as never,
          plan: plan as never
        });
      }
    },
    {
      name: "flow.replay_to_checkpoint",
      description:
        "Auto-advance an Appium session from a previously seen screen to the latest or requested checkpoint, with optional self-healing fallbacks, alert dismissal, and closed-loop target verification.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          testName: stringSchema,
          targetCheckpointId: stringSchema,
          minimumScore: numberSchema,
          dryRun: booleanSchema,
          delayMs: numberSchema,
          verifyCheckpoints: booleanSchema,
          autoDismissAlerts: booleanSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const client = new AppiumClient({ serverUrl });
        const source = await client.pageSource(sessionId);
        const signature = createScreenSignature(source);
        const memory = await readFlowMemory(config);
        const minimumScore = optionalNumber(args, "minimumScore") ?? 0.55;
        const plan = buildReplayPlan(memory, signature, {
          testName: optionalString(args, "testName"),
          targetCheckpointId: optionalString(args, "targetCheckpointId"),
          minimumScore
        });
        const dryRun = optionalBoolean(args, "dryRun") ?? false;
        const delayMs = Math.max(0, Math.min(optionalNumber(args, "delayMs") ?? 500, 10_000));
        const verifyCheckpoints = optionalBoolean(args, "verifyCheckpoints") ?? false;
        const autoDismissAlerts = optionalBoolean(args, "autoDismissAlerts") ?? false;
        const executed: Array<Record<string, unknown>> = [];

        if (!dryRun && !plan.alreadyAtTarget) {
          for (const action of plan.actions) {
            let stepResult: { healedWith?: Locator };
            let alertDismissed = false;
            try {
              stepResult = await executeReplayAction(client, sessionId, action);
            } catch (error) {
              if (!autoDismissAlerts) throw error;
              const dismissed = await tryAutoDismissAlert(client, sessionId);
              if (!dismissed) throw error;
              alertDismissed = true;
              stepResult = await executeReplayAction(client, sessionId, action);
            }
            executed.push({
              ...action,
              executed: true,
              ...(stepResult.healedWith ? { healedWith: stepResult.healedWith } : {}),
              ...(alertDismissed ? { alertDismissed: true } : {})
            });
            if (delayMs > 0) await sleep(delayMs);
          }
        }

        let verifiedTargetReached: boolean | undefined;
        let finalSimilarity: number | undefined;
        if (verifyCheckpoints && !dryRun) {
          if (plan.alreadyAtTarget) {
            finalSimilarity = plan.matched.score;
            verifiedTargetReached = true;
          } else {
            const targetCheckpoint = memory.checkpoints.find(
              (checkpoint) => checkpoint.id === plan.target.checkpointId
            );
            if (targetCheckpoint) {
              const afterSource = await client.pageSource(sessionId);
              const afterSignature = createScreenSignature(afterSource);
              finalSimilarity = Number(
                screenSimilarity(afterSignature, targetCheckpoint.signature).toFixed(4)
              );
              verifiedTargetReached = finalSimilarity >= minimumScore;
            }
          }
        }

        return jsonResponse({
          serverUrl,
          sessionId,
          dryRun,
          plan: plan as never,
          executed: executed as never,
          ...(verifyCheckpoints && !dryRun ? { verifiedTargetReached, finalSimilarity } : {})
        });
      }
    },
    {
      name: "flow.read_memory",
      description: "Read recorded flow checkpoints, runs, and code-flow analyses.",
      inputSchema: objectSchema({}),
      async handler(_input, { config }) {
        const memory = await readFlowMemory(config);
        return jsonResponse({
          memoryPath: `${config.artifactsDir}/flow/memory.json`,
          memory: memory as never
        });
      }
    },
    {
      name: "flow.clear_memory",
      description: "Clear flow memory under artifactsDir. This does not modify app source code.",
      inputSchema: objectSchema({ confirm: stringSchema }, ["confirm"]),
      async handler(input, { config }) {
        const args = asObject(input);
        if (requireString(args, "confirm") !== "clear-flow-memory") {
          throw new Error('confirm must be exactly "clear-flow-memory"');
        }
        const memoryPath = await writeFlowMemory(config, emptyFlowMemory());
        return jsonResponse({ cleared: true, memoryPath });
      }
    }
  ];
}

async function sourceFromInput(
  config: Parameters<typeof readFlowMemory>[0],
  args: Record<string, unknown>
): Promise<string> {
  const sessionId = optionalString(args, "sessionId");
  if (sessionId) {
    const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
    return new AppiumClient({ serverUrl }).pageSource(sessionId);
  }
  return readScreenSource(config, {
    source: optionalString(args, "source"),
    sourcePath: optionalString(args, "sourcePath")
  });
}

async function executeReplayAction(
  client: AppiumClient,
  sessionId: string,
  action: FlowAction & { fromCheckpointId?: string }
): Promise<{ healedWith?: Locator }> {
  const tool = normalizeActionTool(action.tool);
  const args = action.args ?? {};
  const fallbacks = action.fallbackLocators ?? [];
  const timeoutMs = optionalNumber(args, "timeoutMs") ?? 5_000;
  const fallbackTimeoutMs = Math.min(timeoutMs, 3_000);

  switch (tool) {
    case "appium.tap_by_text": {
      const text = requireString(args, "text");
      const matchMode = stringEnum(
        args,
        "matchMode",
        ["auto", "exact", "contains"] as const,
        "auto"
      );
      try {
        await tapByTextWithWait(client, sessionId, text, matchMode, timeoutMs);
        return {};
      } catch (primaryError) {
        return tryFallbackTap(client, sessionId, fallbacks, fallbackTimeoutMs, primaryError);
      }
    }
    case "appium.tap_by_accessibility_id": {
      const accessibilityId = requireString(args, "accessibilityId");
      try {
        await tapLocatorWithWait(
          client,
          sessionId,
          { strategy: "accessibility id", value: accessibilityId },
          timeoutMs
        );
        return {};
      } catch (primaryError) {
        return tryFallbackTap(client, sessionId, fallbacks, fallbackTimeoutMs, primaryError);
      }
    }
    case "appium.tap_by_resource_id": {
      const resourceId = requireString(args, "resourceId");
      try {
        await tapLocatorWithWait(
          client,
          sessionId,
          { strategy: "id", value: resourceId },
          timeoutMs
        );
        return {};
      } catch (primaryError) {
        return tryFallbackTap(client, sessionId, fallbacks, fallbackTimeoutMs, primaryError);
      }
    }
    case "appium.tap_coordinates": {
      const x = optionalNumber(args, "x");
      const y = optionalNumber(args, "y");
      if (x === undefined || y === undefined) throw new Error("tap_coordinates requires x and y");
      try {
        await client.pointerTap(sessionId, x, y);
        return {};
      } catch (primaryError) {
        return tryFallbackTap(client, sessionId, fallbacks, fallbackTimeoutMs, primaryError);
      }
    }
    case "appium.type_text": {
      const locator = locatorFromActionArgs(args);
      const text = requireString(args, "text");
      const clearFirst = optionalBoolean(args, "clearFirst") ?? true;
      const mode = stringEnum(
        args,
        "mode",
        ["sendKeys", "setValue", "adbKeyboard"] as const,
        "sendKeys"
      );
      try {
        await client.fillText(sessionId, locator, text, { clearFirst, mode });
        return {};
      } catch (primaryError) {
        if (fallbacks.length === 0) throw primaryError;
        for (const fallback of fallbacks) {
          try {
            const visible = await client.waitForVisible(sessionId, fallback, fallbackTimeoutMs);
            if (!visible.found) continue;
            await client.fillText(sessionId, fallback, text, { clearFirst, mode });
            return { healedWith: fallback };
          } catch {
            // Try next fallback locator.
          }
        }
        throw primaryError;
      }
    }
    case "appium.swipe": {
      const startX = optionalNumber(args, "startX");
      const startY = optionalNumber(args, "startY");
      const endX = optionalNumber(args, "endX");
      const endY = optionalNumber(args, "endY");
      if ([startX, startY, endX, endY].some((value) => value === undefined)) {
        throw new Error("swipe requires startX, startY, endX, and endY");
      }
      await client.swipe(
        sessionId,
        startX!,
        startY!,
        endX!,
        endY!,
        optionalNumber(args, "durationMs") ?? 500
      );
      return {};
    }
    case "appium.long_press": {
      const x = optionalNumber(args, "x");
      const y = optionalNumber(args, "y");
      if (x === undefined || y === undefined) throw new Error("long_press requires x and y");
      await client.longPress(sessionId, x, y, optionalNumber(args, "durationMs") ?? 1_000);
      return {};
    }
    case "appium.go_back":
      await client.back(sessionId);
      return {};
    case "appium.hide_keyboard":
      await client.hideKeyboard(sessionId);
      return {};
    case "appium.wait_for_visible":
    case "appium.assert_visible": {
      const locator = locatorFromActionArgs(args);
      const result = await client.waitForVisible(sessionId, locator, timeoutMs);
      if (result.found) return {};
      for (const fallback of fallbacks) {
        const healed = await client.waitForVisible(sessionId, fallback, fallbackTimeoutMs);
        if (healed.found) return { healedWith: fallback };
      }
      throw new Error(`Replay locator not visible: ${locator.strategy}:${locator.value}`);
    }
    default:
      throw new Error(`Unsupported replay action tool: ${action.tool}`);
  }
}

async function tapByTextWithWait(
  client: AppiumClient,
  sessionId: string,
  text: string,
  matchMode: "auto" | "exact" | "contains",
  timeoutMs: number
): Promise<void> {
  const visible = await client.waitForVisible(
    sessionId,
    { strategy: "text", value: text },
    timeoutMs
  );
  if (!visible.found) throw new Error(`Replay text not visible: ${text}`);
  const target = await client.findTextTapTarget(sessionId, text, matchMode);
  await client.clickElement(sessionId, target.elementId);
}

async function tapLocatorWithWait(
  client: AppiumClient,
  sessionId: string,
  locator: Locator,
  timeoutMs: number
): Promise<void> {
  if (locator.strategy === "text") {
    await tapByTextWithWait(client, sessionId, locator.value, "auto", timeoutMs);
    return;
  }
  const visible = await client.waitForVisible(sessionId, locator, timeoutMs);
  if (!visible.found || !visible.elementId) {
    throw new Error(`Replay locator not visible: ${locator.strategy}:${locator.value}`);
  }
  await client.clickElement(sessionId, visible.elementId);
}

async function tryFallbackTap(
  client: AppiumClient,
  sessionId: string,
  fallbacks: Locator[],
  timeoutMs: number,
  primaryError: unknown
): Promise<{ healedWith?: Locator }> {
  if (fallbacks.length === 0) throw primaryError;
  for (const fallback of fallbacks) {
    try {
      await tapLocatorWithWait(client, sessionId, fallback, timeoutMs);
      return { healedWith: fallback };
    } catch {
      // Try next fallback locator.
    }
  }
  throw primaryError;
}

async function tryAutoDismissAlert(client: AppiumClient, sessionId: string): Promise<boolean> {
  try {
    await client.acceptAlert(sessionId);
    return true;
  } catch {
    // No native WebDriver alert or accept unsupported.
  }
  try {
    await client.dismissAlert(sessionId);
    return true;
  } catch {
    // Fall back to scanning page source for common permission dialog buttons.
  }
  try {
    const source = await client.pageSource(sessionId);
    for (const candidate of PERMISSION_DISMISS_TEXTS) {
      if (!source.includes(candidate)) continue;
      try {
        const target = await client.findTextTapTarget(sessionId, candidate, "exact");
        await client.clickElement(sessionId, target.elementId);
        return true;
      } catch {
        // Try next candidate text.
      }
    }
  } catch {
    // Ignore page source failures during best-effort alert dismissal.
  }
  return false;
}

function normalizeActionTool(tool: string): string {
  const aliases: Record<string, string> = {
    tap_text: "appium.tap_by_text",
    tapByText: "appium.tap_by_text",
    tap_accessibility_id: "appium.tap_by_accessibility_id",
    tapAccessibilityId: "appium.tap_by_accessibility_id",
    tap_resource_id: "appium.tap_by_resource_id",
    tapResourceId: "appium.tap_by_resource_id",
    tap_coordinates: "appium.tap_coordinates",
    type_text: "appium.type_text",
    swipe: "appium.swipe",
    long_press: "appium.long_press",
    longPress: "appium.long_press",
    back: "appium.go_back",
    hide_keyboard: "appium.hide_keyboard",
    hideKeyboard: "appium.hide_keyboard",
    wait_visible: "appium.wait_for_visible"
  };
  return aliases[tool] ?? tool;
}

function locatorFromActionArgs(args: Record<string, unknown>): Locator {
  const locator = optionalObject(args, "locator");
  if (!locator) throw new Error("locator is required");
  return parseLocatorObject(locator);
}

function parseLocatorObject(raw: Record<string, unknown>): Locator {
  const strategy = stringEnum(raw, "strategy", VALID_LOCATOR_STRATEGIES);
  const value = requireString(raw, "value");
  return { strategy, value };
}

function optionalFallbackLocators(input: Record<string, unknown>): Locator[] | undefined {
  const raw = input.fallbackLocators;
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error("fallbackLocators must be an array");
  const parsed = raw.map((entry) => parseLocatorObject(asObject(entry)));
  return parsed.length > 0 ? parsed : undefined;
}

function optionalAction(input: Record<string, unknown>, key: string): FlowAction | undefined {
  const value = optionalObject(input, key);
  if (!value) return undefined;
  return parseFlowAction(value);
}

function optionalActionArray(
  input: Record<string, unknown>,
  key: string
): FlowAction[] | undefined {
  const raw = input[key];
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) throw new Error(`${key} must be an array`);
  const actions = raw.map((entry) => parseFlowAction(asObject(entry)));
  return actions.length > 0 ? actions : undefined;
}

function parseFlowAction(value: Record<string, unknown>): FlowAction {
  const tool = requireString(value, "tool");
  const args = optionalObject(value, "args");
  const description = optionalString(value, "description");
  const fallbackLocators = optionalFallbackLocators(value);
  return {
    tool,
    args,
    description,
    ...(fallbackLocators ? { fallbackLocators } : {})
  };
}

async function executeScriptStep(
  client: AppiumClient,
  sessionId: string,
  step: Record<string, unknown>,
  options: {
    config: Parameters<typeof readFlowMemory>[0];
    index: number;
    prefix: string;
    testName: string;
    serverUrl: string;
  }
): Promise<Record<string, unknown>> {
  const action =
    optionalString(step, "action") ?? optionalString(step, "type") ?? optionalString(step, "tool");
  if (!action) throw new Error("flow script step requires action/type/tool");
  switch (normalizeScriptAction(action)) {
    case "waitText": {
      const text = requireString(step, "text");
      const timeoutMs = optionalNumber(step, "timeoutMs") ?? 10_000;
      const result = await client.waitForVisible(
        sessionId,
        { strategy: "text", value: text },
        timeoutMs
      );
      if (!result.found) throw new Error(`Text not visible: ${text}`);
      return { action: "waitText", text, timeoutMs, ...result };
    }
    case "tapText": {
      const text = requireString(step, "text");
      const matchMode = stringEnum(
        step,
        "matchMode",
        ["auto", "exact", "contains"] as const,
        "auto"
      );
      const timeoutMs = optionalNumber(step, "timeoutMs") ?? 10_000;
      const visible = await client.waitForVisible(
        sessionId,
        { strategy: "text", value: text },
        timeoutMs
      );
      if (!visible.found) throw new Error(`Text not visible: ${text}`);
      const target = await client.findTextTapTarget(sessionId, text, matchMode);
      await client.clickElement(sessionId, target.elementId);
      return { action: "tapText", text, matchMode, target: target as never };
    }
    case "tapAccessibilityId": {
      const accessibilityId =
        optionalString(step, "accessibilityId") ?? requireString(step, "value");
      const timeoutMs = optionalNumber(step, "timeoutMs") ?? 10_000;
      const visible = await client.waitForVisible(
        sessionId,
        { strategy: "accessibility id", value: accessibilityId },
        timeoutMs
      );
      if (!visible.found || !visible.elementId) {
        throw new Error(`Accessibility id not visible: ${accessibilityId}`);
      }
      await client.clickElement(sessionId, visible.elementId);
      return { action: "tapAccessibilityId", accessibilityId, elementId: visible.elementId };
    }
    case "tapResourceId": {
      const resourceId = optionalString(step, "resourceId") ?? requireString(step, "value");
      const timeoutMs = optionalNumber(step, "timeoutMs") ?? 10_000;
      const visible = await client.waitForVisible(
        sessionId,
        { strategy: "id", value: resourceId },
        timeoutMs
      );
      if (!visible.found || !visible.elementId) {
        throw new Error(`Resource id not visible: ${resourceId}`);
      }
      await client.clickElement(sessionId, visible.elementId);
      return { action: "tapResourceId", resourceId, elementId: visible.elementId };
    }
    case "scrollToText": {
      const text = requireString(step, "text");
      const maxSwipes = Math.max(
        1,
        Math.min(Math.floor(optionalNumber(step, "maxSwipes") ?? 6), 20)
      );
      const direction = stringEnum(
        step,
        "direction",
        ["down", "up", "left", "right"] as const,
        "down"
      );
      const durationMs = optionalNumber(step, "durationMs") ?? 500;
      const tap = optionalBoolean(step, "tap") ?? false;

      let found = (await client.pageSource(sessionId)).includes(text);
      let swipes = 0;

      if (!found) {
        const rect = await client
          .getWindowRect(sessionId)
          .catch(() => ({ x: 0, y: 0, width: 1080, height: 1920 }));
        const coords = swipeCoordinatesForDirection(rect, direction);
        for (let index = 0; index < maxSwipes; index += 1) {
          await client.swipe(
            sessionId,
            coords.startX,
            coords.startY,
            coords.endX,
            coords.endY,
            durationMs
          );
          swipes += 1;
          const source = await client.pageSource(sessionId);
          if (source.includes(text)) {
            found = true;
            break;
          }
        }
      }

      if (!found) {
        throw new Error(`Text not visible after ${swipes} swipes: ${text}`);
      }
      if (tap) {
        const target = await client.findTextTapTarget(sessionId, text, "auto");
        await client.clickElement(sessionId, target.elementId);
      }
      return { action: "scrollToText", text, direction, swipes, found: true, tapped: tap };
    }
    case "handleAlert": {
      const mode =
        step.mode !== undefined
          ? stringEnum(step, "mode", ["accept", "dismiss", "text"] as const)
          : stringEnum(step, "alertAction", ["accept", "dismiss", "text"] as const, "accept");
      if (mode === "accept") {
        await client.acceptAlert(sessionId);
        return { action: "handleAlert", mode };
      }
      if (mode === "dismiss") {
        await client.dismissAlert(sessionId);
        return { action: "handleAlert", mode };
      }
      const text = await client.getAlertText(sessionId);
      return { action: "handleAlert", mode, text };
    }
    case "switchContext": {
      const context = optionalString(step, "context") ?? requireString(step, "name");
      await client.switchContext(sessionId, context);
      return { action: "switchContext", context };
    }
    case "longPress": {
      const x = optionalNumber(step, "x");
      const y = optionalNumber(step, "y");
      if (x === undefined || y === undefined) {
        throw new Error("longPress requires x and y");
      }
      const durationMs = optionalNumber(step, "durationMs") ?? 1_000;
      await client.longPress(sessionId, x, y, durationMs);
      return { action: "longPress", x, y, durationMs };
    }
    case "type": {
      const locator = locatorFromActionArgs(step);
      const text = requireString(step, "text");
      const clearFirst = optionalBoolean(step, "clearFirst") ?? true;
      const mode = stringEnum(
        step,
        "mode",
        ["sendKeys", "setValue", "adbKeyboard"] as const,
        "sendKeys"
      );
      await client.fillText(sessionId, locator, text, { clearFirst, mode });
      return { action: "type", locator: locator as never, clearFirst, mode };
    }
    case "assertText": {
      const text = requireString(step, "text");
      const source = await client.pageSource(sessionId);
      if (!source.includes(text)) throw new Error(`Expected text not found: ${text}`);
      return { action: "assertText", text, passed: true };
    }
    case "hideKeyboard":
      return { action: "hideKeyboard", ...(await client.hideKeyboard(sessionId)) };
    case "observe":
    case "collectEvidence": {
      const label =
        optionalString(step, "label") ??
        `${options.prefix}-${String(options.index + 1).padStart(2, "0")}`;
      const minWaitMs = Math.max(0, Math.min(optionalNumber(step, "minWaitMs") ?? 0, 30_000));
      if (minWaitMs > 0) await sleep(minWaitMs);
      const timeoutMs = Math.max(
        500,
        Math.min(optionalNumber(step, "timeoutMs") ?? 10_000, 120_000)
      );
      const waitForAnyText = optionalStringArray(step, "waitForAnyText") ?? [];
      const readiness: Record<string, unknown> = {};
      if (waitForAnyText.length > 0) {
        const result = await client.waitForAnyText(sessionId, waitForAnyText, timeoutMs);
        readiness.waitForAnyText = result;
        if (!result.found) throw new Error("Observation timed out waiting for expected text");
      }
      if (optionalBoolean(step, "waitForPackageIdle") ?? false) {
        const result = await client.waitForStableSource(sessionId, {
          timeoutMs,
          stableMs: Math.max(500, Math.min(optionalNumber(step, "stableMs") ?? 1_000, 15_000))
        });
        readiness.waitForPackageIdle = result;
        if (!result.stable) throw new Error("Observation timed out waiting for a stable source");
      }
      const evidence = await client.saveObservation(options.config, sessionId, label);
      return { action: "collectEvidence", readiness, evidence: evidence as never };
    }
    case "checkpoint": {
      const name = optionalString(step, "name") ?? `checkpoint-${options.index + 1}`;
      const label = `${options.prefix}-${name}`;
      const source = await client.pageSource(sessionId);
      const sourcePath = await writeArtifactText(options.config, "sources", label, "xml", source);
      const screenshotPath = await client.saveScreenshot(options.config, sessionId, label);
      const signature = createScreenSignature(source);
      const result = await upsertCheckpoint(options.config, {
        testName: options.testName,
        name,
        order: optionalNumber(step, "order") ?? options.index + 1,
        signature,
        sourcePath,
        screenshotPath,
        actionToNext: optionalAction(step, "actionToNext"),
        actionsToNext: optionalActionArray(step, "actionsToNext")
      });
      return {
        action: "checkpoint",
        memoryPath: result.memoryPath,
        checkpoint: result.checkpoint as never,
        evidence: { label: name, timestamp: new Date().toISOString(), screenshotPath, sourcePath }
      };
    }
    case "back":
      await client.back(sessionId);
      return { action: "back" };
    case "swipe": {
      const startX = optionalNumber(step, "startX");
      const startY = optionalNumber(step, "startY");
      const endX = optionalNumber(step, "endX");
      const endY = optionalNumber(step, "endY");
      if ([startX, startY, endX, endY].some((value) => value === undefined)) {
        throw new Error("swipe requires startX, startY, endX, and endY");
      }
      const durationMs = optionalNumber(step, "durationMs") ?? 500;
      await client.swipe(sessionId, startX!, startY!, endX!, endY!, durationMs);
      return { action: "swipe", startX, startY, endX, endY, durationMs };
    }
    default:
      throw new Error(`Unsupported flow script action: ${action}`);
  }
}

function swipeCoordinatesForDirection(
  rect: { x: number; y: number; width: number; height: number },
  direction: "down" | "up" | "left" | "right"
): { startX: number; startY: number; endX: number; endY: number } {
  const centerX = Math.round(rect.x + rect.width * 0.5);
  const centerY = Math.round(rect.y + rect.height * 0.5);
  switch (direction) {
    case "down":
      return {
        startX: centerX,
        startY: Math.round(rect.y + rect.height * 0.78),
        endX: centerX,
        endY: Math.round(rect.y + rect.height * 0.25)
      };
    case "up":
      return {
        startX: centerX,
        startY: Math.round(rect.y + rect.height * 0.25),
        endX: centerX,
        endY: Math.round(rect.y + rect.height * 0.78)
      };
    case "right":
      return {
        startX: Math.round(rect.x + rect.width * 0.8),
        startY: centerY,
        endX: Math.round(rect.x + rect.width * 0.2),
        endY: centerY
      };
    case "left":
      return {
        startX: Math.round(rect.x + rect.width * 0.2),
        startY: centerY,
        endX: Math.round(rect.x + rect.width * 0.8),
        endY: centerY
      };
  }
}

function normalizeScriptAction(value: string): string {
  const aliases: Record<string, string> = {
    "appium.wait_for_visible": "waitText",
    "appium.tap_by_text": "tapText",
    "appium.tap_by_accessibility_id": "tapAccessibilityId",
    "appium.tap_by_resource_id": "tapResourceId",
    "appium.type_text": "type",
    "appium.long_press": "longPress",
    "appium.handle_alert": "handleAlert",
    "appium.switch_context": "switchContext",
    "verify.assert_screen_contains_text": "assertText",
    "verify.collect_evidence": "collectEvidence",
    wait_text: "waitText",
    tap_text: "tapText",
    tap_accessibility_id: "tapAccessibilityId",
    tap_resource_id: "tapResourceId",
    scroll_to_text: "scrollToText",
    handle_alert: "handleAlert",
    switch_context: "switchContext",
    long_press: "longPress",
    assert_text: "assertText",
    collect_evidence: "collectEvidence"
  };
  return aliases[value] ?? value;
}

interface ScenarioCandidate {
  scenario: Record<string, unknown>;
  relevanceScore: number;
  priorityRank: number;
}

function generateScenariosFromAnalysis(
  analysis: CodeFlowAnalysis,
  options: { goal?: string; maxScenarios: number; includeNegativeCases: boolean }
): Array<Record<string, unknown>> {
  const goalKeywords = extractGoalKeywords(options.goal);
  const candidates: ScenarioCandidate[] = [];
  const seenIds = new Set<string>();

  const textsByFile = new Map<string, string[]>();
  for (const entry of analysis.visibleTexts) {
    const list = textsByFile.get(entry.file) ?? [];
    list.push(entry.text);
    textsByFile.set(entry.file, list);
  }
  const screensByName = new Map<string, CodeFlowAnalysis["screens"][number]>();
  for (const screen of analysis.screens) {
    if (!screensByName.has(screen.name.toLocaleLowerCase("en-US"))) {
      screensByName.set(screen.name.toLocaleLowerCase("en-US"), screen);
    }
  }
  const routeByName = new Map<string, CodeFlowAnalysis["routes"][number]>();
  for (const route of analysis.routes) {
    if (!routeByName.has(route.route.toLocaleLowerCase("en-US"))) {
      routeByName.set(route.route.toLocaleLowerCase("en-US"), route);
    }
  }

  const visibleTexts = uniqueStrings(analysis.visibleTexts.map((entry) => entry.text));
  const clickableRegex =
    /giriş|login|sign in|log in|register|sign up|kayıt|devam|continue|next|ileri|başla|start|save|kaydet|submit|send|gönder|checkout|pay|ödeme|buy|satın|add|ekle|profile|profil|settings|ayarlar|logout|çıkış|confirm|onayla|open|aç/i;
  const clickableEntries = analysis.visibleTexts.filter(
    (entry) => clickableRegex.test(entry.text) || scoreTextAgainstGoal(entry.text, goalKeywords) > 0
  );
  const formHints = visibleTexts.filter((text) =>
    /email|e-posta|password|şifre|phone|telefon|name|ad|soyad|username|kullanıcı|code|otp|search|ara|address|adres|card|kart/i.test(
      text
    )
  );

  const pushCandidate = (
    id: string,
    scenario: Record<string, unknown>,
    relevanceScore: number,
    priorityRank: number
  ): void => {
    if (seenIds.has(id)) return;
    seenIds.add(id);
    candidates.push({
      scenario: {
        id,
        ...scenario,
        ...(goalKeywords.length > 0 ? { relevanceScore } : {})
      },
      relevanceScore,
      priorityRank
    });
  };

  // 1. Launch smoke test
  const firstFiles = analysis.screens.slice(0, 2).map((screen) => screen.file);
  const firstScreenTexts = uniqueStrings(firstFiles.flatMap((file) => textsByFile.get(file) ?? []));
  const launchTexts = (firstScreenTexts.length > 0 ? firstScreenTexts : visibleTexts).slice(0, 2);
  pushCandidate(
    "launch-smoke",
    {
      title: "Launch smoke test",
      goal: options.goal ?? "Verify app launches into a stable first screen",
      priority: "P0",
      relatedFiles: uniqueStrings(firstFiles),
      relatedScreens: analysis.screens.slice(0, 2).map((screen) => screen.name),
      steps: [
        { action: "observe", waitForPackageIdle: true },
        ...launchTexts.map((text) => ({ action: "assertText", text })),
        { action: "collectEvidence", label: "launch-smoke" }
      ],
      assertions: ["No app crash in logcat", "At least one expected first-screen text is visible"]
    },
    goalKeywords.length > 0 ? 5 : 100,
    0
  );

  // 2. Transition-based navigation journeys (using directed from -> to edges + i18n/visible texts)
  const rankedTransitions = analysis.transitions
    .map((transition) => {
      const targetRoute = routeByName.get(transition.to.toLocaleLowerCase("en-US"));
      const targetScreen =
        screensByName.get(transition.to.toLocaleLowerCase("en-US")) ??
        (targetRoute?.target
          ? screensByName.get(targetRoute.target.toLocaleLowerCase("en-US"))
          : undefined);
      const sourceTexts = uniqueStrings(textsByFile.get(transition.file) ?? []);
      const targetTexts = targetScreen
        ? uniqueStrings(textsByFile.get(targetScreen.file) ?? [])
        : [];
      const relevance =
        scoreTextAgainstGoal(
          [
            transition.from ?? "",
            transition.to,
            targetScreen?.name ?? "",
            transition.file,
            ...sourceTexts.slice(0, 5),
            ...targetTexts.slice(0, 5)
          ].join(" "),
          goalKeywords
        ) + 4;
      return { transition, targetRoute, targetScreen, sourceTexts, targetTexts, relevance };
    })
    .sort((left, right) => right.relevance - left.relevance);

  for (const item of rankedTransitions.slice(0, 12)) {
    const fromLabel = item.transition.from ?? path.posix.basename(item.transition.file);
    const toLabel = item.targetScreen?.name ?? item.transition.to;
    const id = `transition-${slug(fromLabel)}-to-${slug(toLabel)}`;
    const triggerText =
      item.sourceTexts.find((text) => scoreTextAgainstGoal(text, goalKeywords) > 0) ??
      item.sourceTexts.find((text) => clickableRegex.test(text)) ??
      item.sourceTexts[0];
    const targetAssertText = item.targetTexts[0];
    const isGoalMatch = goalKeywords.length > 0 && item.relevance > 4;
    const steps: Array<Record<string, unknown>> = [{ action: "observe", waitForPackageIdle: true }];
    if (triggerText) {
      steps.push(
        { action: "waitText", text: triggerText },
        { action: "tapText", text: triggerText, matchMode: "auto" }
      );
    }
    steps.push({ action: "observe", waitForPackageIdle: true });
    if (targetAssertText) {
      steps.push({ action: "assertText", text: targetAssertText });
    }
    steps.push({ action: "collectEvidence", label: id });

    const relatedFiles = uniqueStrings(
      [item.transition.file, item.targetScreen?.file, item.targetRoute?.file].filter(
        (entry): entry is string => Boolean(entry)
      )
    );
    const relatedScreens = uniqueStrings(
      [item.transition.from, item.targetScreen?.name].filter((entry): entry is string =>
        Boolean(entry)
      )
    );
    const relatedRoutes = uniqueStrings(
      [
        item.targetRoute?.route,
        item.transition.to.startsWith("/") ? item.transition.to : undefined
      ].filter((entry): entry is string => Boolean(entry))
    );

    pushCandidate(
      id,
      {
        title: `Navigate from ${fromLabel} to ${toLabel}`,
        ...(options.goal ? { goal: options.goal } : {}),
        priority: isGoalMatch ? "P0" : "P1",
        source: `${item.transition.file}:${item.transition.line}`,
        trigger: item.transition.trigger,
        relatedFiles,
        relatedScreens,
        relatedRoutes,
        steps,
        assertions: [
          `Navigation transition (${item.transition.trigger}) reaches ${toLabel}`,
          "Appium session remains healthy and no crash occurs"
        ]
      },
      item.relevance,
      isGoalMatch ? 0 : 1
    );
  }

  // 3. Interactive text / CTA scenarios (including resolved i18n texts)
  const rankedClickables = uniqueBy(clickableEntries, (entry) =>
    entry.text.toLocaleLowerCase("en-US")
  )
    .map((entry) => {
      const fileScreens = analysis.screens
        .filter((screen) => screen.file === entry.file)
        .map((screen) => screen.name);
      const relevance =
        scoreTextAgainstGoal(`${entry.text} ${entry.file} ${fileScreens.join(" ")}`, goalKeywords) +
        3;
      return { entry, fileScreens, relevance };
    })
    .sort((left, right) => right.relevance - left.relevance);

  for (const item of rankedClickables.slice(0, 8)) {
    const id = `tap-${slug(item.entry.text)}`;
    const isGoalMatch = goalKeywords.length > 0 && item.relevance > 3;
    pushCandidate(
      id,
      {
        title: `Tap "${item.entry.text}" and verify navigation does not crash`,
        priority: isGoalMatch ? "P0" : "P1",
        source: `${item.entry.file}:${item.entry.line}`,
        relatedFiles: [item.entry.file],
        relatedScreens: item.fileScreens,
        steps: [
          { action: "waitText", text: item.entry.text },
          { action: "tapText", text: item.entry.text, matchMode: "auto" },
          { action: "observe", waitForPackageIdle: true },
          { action: "collectEvidence", label: `after-${slug(item.entry.text)}` }
        ],
        assertions: ["Appium session remains healthy", "No app crash in logcat"]
      },
      item.relevance,
      isGoalMatch ? 0 : 1
    );
  }

  // 4. Screen-level verification scenarios (for screens with visible/i18n texts)
  const rankedScreens = analysis.screens
    .map((screen) => {
      const screenTexts = uniqueStrings(textsByFile.get(screen.file) ?? []);
      const relevance =
        scoreTextAgainstGoal(
          `${screen.name} ${screen.file} ${screenTexts.slice(0, 6).join(" ")}`,
          goalKeywords
        ) + 2;
      return { screen, screenTexts, relevance };
    })
    .sort((left, right) => right.relevance - left.relevance);

  for (const item of rankedScreens.slice(0, 12)) {
    const id = `screen-${slug(item.screen.name)}`;
    const isGoalMatch = goalKeywords.length > 0 && item.relevance > 2;
    const screenRoutes = analysis.routes
      .filter((route) => route.target === item.screen.name || route.file === item.screen.file)
      .map((route) => route.route);
    pushCandidate(
      id,
      {
        title: `Verify ${item.screen.name} renders expected content`,
        priority: isGoalMatch ? "P1" : "P2",
        source: `${item.screen.file}:${item.screen.line}`,
        relatedFiles: [item.screen.file],
        relatedScreens: [item.screen.name],
        relatedRoutes: uniqueStrings(screenRoutes),
        steps: [
          { action: "observe", waitForPackageIdle: true },
          ...item.screenTexts.slice(0, 2).map((text) => ({ action: "assertText", text })),
          { action: "collectEvidence", label: id }
        ],
        assertions: [`${item.screen.name} displays expected UI markers without crashes`]
      },
      item.relevance,
      isGoalMatch ? 1 : 2
    );
  }

  // 5. Negative form validation scenario
  if (options.includeNegativeCases && formHints.length > 0) {
    const formFiles = uniqueStrings(
      analysis.visibleTexts
        .filter((entry) => formHints.includes(entry.text))
        .map((entry) => entry.file)
    );
    const formScreens = uniqueStrings(
      analysis.screens
        .filter((screen) => formFiles.includes(screen.file))
        .map((screen) => screen.name)
    );
    const submitText = rankedClickables[0]?.entry.text;
    const relevance =
      scoreTextAgainstGoal(
        `validation form error invalid empty ${formHints.join(" ")} ${formScreens.join(" ")}`,
        goalKeywords
      ) + 3;
    pushCandidate(
      "form-validation-empty-submit",
      {
        title: "Form validation rejects empty submit",
        priority: "P1",
        relatedFiles: formFiles,
        relatedScreens: formScreens,
        steps: [
          ...(submitText ? [{ action: "tapText", text: submitText, matchMode: "auto" }] : []),
          { action: "collectEvidence", label: "empty-submit-validation" }
        ],
        assertions: [
          "Validation message is visible",
          "No remote mutation should be required for invalid input"
        ],
        candidates: { formHints: formHints.slice(0, 10) }
      },
      relevance,
      1
    );
  }

  // 6. Route reachability scenarios
  const rankedRoutes = analysis.routes
    .map((route) => {
      const targetScreen = route.target
        ? screensByName.get(route.target.toLocaleLowerCase("en-US"))
        : undefined;
      const routeTexts = uniqueStrings([
        ...(textsByFile.get(route.file) ?? []),
        ...(targetScreen ? (textsByFile.get(targetScreen.file) ?? []) : [])
      ]);
      const relevance =
        scoreTextAgainstGoal(
          `${route.route} ${route.target ?? ""} ${route.file} ${routeTexts.slice(0, 5).join(" ")}`,
          goalKeywords
        ) + 1;
      return { route, targetScreen, routeTexts, relevance };
    })
    .sort((left, right) => right.relevance - left.relevance);

  for (const item of rankedRoutes.slice(0, 12)) {
    const id = `route-${slug(item.route.route)}`;
    const isGoalMatch = goalKeywords.length > 0 && item.relevance > 1;
    pushCandidate(
      id,
      {
        title: `Reach route ${item.route.route}`,
        priority: isGoalMatch ? "P1" : "P2",
        source: `${item.route.file}:${item.route.line}`,
        route: item.route.route,
        target: item.route.target,
        relatedFiles: uniqueStrings(
          [item.route.file, item.targetScreen?.file].filter((entry): entry is string =>
            Boolean(entry)
          )
        ),
        relatedScreens: uniqueStrings(
          [item.route.target].filter((entry): entry is string => Boolean(entry))
        ),
        relatedRoutes: [item.route.route],
        steps: [
          { action: "observe", waitForPackageIdle: true },
          ...item.routeTexts.slice(0, 1).map((text) => ({ action: "assertText", text })),
          { action: "collectEvidence", label: id }
        ],
        assertions: ["Navigation target can be reached from a known checkpoint"]
      },
      item.relevance,
      isGoalMatch ? 1 : 2
    );
  }

  candidates.sort((left, right) => {
    if (goalKeywords.length > 0 && right.relevanceScore !== left.relevanceScore) {
      return right.relevanceScore - left.relevanceScore;
    }
    if (left.priorityRank !== right.priorityRank) {
      return left.priorityRank - right.priorityRank;
    }
    return right.relevanceScore - left.relevanceScore;
  });

  const limit = Math.max(1, Math.min(options.maxScenarios, 50));
  return candidates.slice(0, limit).map((entry) => entry.scenario);
}

function extractGoalKeywords(goal?: string): string[] {
  if (!goal) return [];
  const words = goal
    .toLocaleLowerCase("en-US")
    .split(/[^a-z0-9çğıöşü]+/i)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2 && !GOAL_STOP_WORDS.has(word));
  return uniqueStrings(words);
}

function scoreTextAgainstGoal(text: string, goalKeywords: string[]): number {
  if (goalKeywords.length === 0 || !text) return 0;
  const lowered = text.toLocaleLowerCase("en-US");
  let score = 0;
  for (const keyword of goalKeywords) {
    if (lowered.includes(keyword)) {
      score += 10;
    }
  }
  return score;
}

interface DiffImpact {
  changedFiles: Set<string>;
  impactedFiles: Set<string>;
  impactedScreens: string[];
  impactedRoutes: string[];
  impactedScreenSet: Set<string>;
  impactedRouteSet: Set<string>;
  impactedTexts: Set<string>;
}

async function detectGitChangedFiles(
  config: Parameters<typeof readFlowMemory>[0],
  baseRef?: string
): Promise<string[]> {
  if (baseRef !== undefined) {
    if (baseRef.startsWith("-") || /[\0\r\n]/.test(baseRef)) {
      throw new Error(`Invalid baseRef: ${baseRef}`);
    }
    const result = await runCommand("git", ["diff", "--name-only", baseRef], {
      cwd: config.workspaceRoot,
      config,
      allowFailure: true
    });
    if (result.exitCode !== 0) return [];
    return uniqueStrings(result.stdout.split(/\r?\n/).map(normalizeRelPath).filter(Boolean));
  }

  let result = await runCommand("git", ["diff", "--name-only", "HEAD"], {
    cwd: config.workspaceRoot,
    config,
    allowFailure: true
  });
  if (result.exitCode !== 0) {
    result = await runCommand("git", ["diff", "--name-only"], {
      cwd: config.workspaceRoot,
      config,
      allowFailure: true
    });
  }
  if (result.exitCode !== 0) return [];
  return uniqueStrings(result.stdout.split(/\r?\n/).map(normalizeRelPath).filter(Boolean));
}

function computeDiffImpact(analysis: CodeFlowAnalysis, changedFiles: string[]): DiffImpact {
  const normalizedChanged = new Set(changedFiles.map(normalizeRelPath).filter(Boolean));
  const fileMatchesChanged = (file: string): boolean => {
    const normalized = normalizeRelPath(file);
    if (normalizedChanged.has(normalized)) return true;
    for (const changed of normalizedChanged) {
      if (normalized.endsWith(`/${changed}`) || changed.endsWith(`/${normalized}`)) return true;
    }
    return false;
  };

  // Bidirectional aliases between routes and screen targets
  const routeToTarget = new Map<string, string>();
  const targetToRoutes = new Map<string, string[]>();
  const screenByLower = new Map<string, CodeFlowAnalysis["screens"][number]>();
  const routeByLower = new Map<string, CodeFlowAnalysis["routes"][number]>();

  for (const screen of analysis.screens) {
    screenByLower.set(screen.name.toLocaleLowerCase("en-US"), screen);
  }
  for (const route of analysis.routes) {
    routeByLower.set(route.route.toLocaleLowerCase("en-US"), route);
    if (route.target) {
      routeToTarget.set(route.route.toLocaleLowerCase("en-US"), route.target);
      const list = targetToRoutes.get(route.target.toLocaleLowerCase("en-US")) ?? [];
      list.push(route.route);
      targetToRoutes.set(route.target.toLocaleLowerCase("en-US"), list);
    }
  }

  const directScreens = new Set<string>();
  const directRoutes = new Set<string>();
  const impactedScreens = new Set<string>();
  const impactedRoutes = new Set<string>();
  const impactedFiles = new Set<string>(normalizedChanged);

  const addScreen = (name: string, intoDirect = false): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const canonical = screenByLower.get(trimmed.toLocaleLowerCase("en-US"))?.name ?? trimmed;
    impactedScreens.add(canonical);
    if (intoDirect) directScreens.add(canonical.toLocaleLowerCase("en-US"));
    const screenObj = screenByLower.get(canonical.toLocaleLowerCase("en-US"));
    if (screenObj) impactedFiles.add(normalizeRelPath(screenObj.file));
    for (const linkedRoute of targetToRoutes.get(canonical.toLocaleLowerCase("en-US")) ?? []) {
      impactedRoutes.add(linkedRoute);
      if (intoDirect) directRoutes.add(linkedRoute.toLocaleLowerCase("en-US"));
    }
  };

  const addRoute = (routeName: string, intoDirect = false): void => {
    const trimmed = routeName.trim();
    if (!trimmed) return;
    const routeObj = routeByLower.get(trimmed.toLocaleLowerCase("en-US"));
    const canonical = routeObj?.route ?? trimmed;
    impactedRoutes.add(canonical);
    if (intoDirect) directRoutes.add(canonical.toLocaleLowerCase("en-US"));
    if (routeObj) {
      impactedFiles.add(normalizeRelPath(routeObj.file));
      if (routeObj.target) addScreen(routeObj.target, intoDirect);
    }
  };

  // Direct mapping from changed files
  for (const screen of analysis.screens) {
    if (fileMatchesChanged(screen.file)) {
      addScreen(screen.name, true);
    }
  }
  for (const route of analysis.routes) {
    if (fileMatchesChanged(route.file)) {
      addRoute(route.route, true);
    }
  }

  const isDirectlyImpactedNode = (nodeName?: string): boolean => {
    if (!nodeName) return false;
    const lower = nodeName.toLocaleLowerCase("en-US");
    if (directScreens.has(lower) || directRoutes.has(lower)) return true;
    const mappedTarget = routeToTarget.get(lower);
    if (mappedTarget && directScreens.has(mappedTarget.toLocaleLowerCase("en-US"))) return true;
    return false;
  };

  const addTransitionEndpoint = (endpoint: string): void => {
    const lower = endpoint.toLocaleLowerCase("en-US");
    if (routeByLower.has(lower)) {
      addRoute(endpoint, false);
    } else if (screenByLower.has(lower)) {
      addScreen(endpoint, false);
    } else if (endpoint.startsWith("/")) {
      addRoute(endpoint, false);
    } else {
      addScreen(endpoint, false);
    }
  };

  // 1-hop incoming and outgoing transition graph expansion
  for (const transition of analysis.transitions) {
    const fileChanged = fileMatchesChanged(transition.file);
    const fromDirect = isDirectlyImpactedNode(transition.from);
    const toDirect = isDirectlyImpactedNode(transition.to);

    if (fileChanged || fromDirect) {
      if (transition.from) addTransitionEndpoint(transition.from);
      addTransitionEndpoint(transition.to);
    }
    if (toDirect) {
      if (transition.from) addTransitionEndpoint(transition.from);
      addTransitionEndpoint(transition.to);
    }
  }

  const impactedTexts = new Set<string>();
  for (const entry of analysis.visibleTexts) {
    const normalizedFile = normalizeRelPath(entry.file);
    if (fileMatchesChanged(entry.file) || impactedFiles.has(normalizedFile)) {
      impactedTexts.add(entry.text.toLocaleLowerCase("en-US"));
    }
  }

  const sortedScreens = [...impactedScreens].sort();
  const sortedRoutes = [...impactedRoutes].sort();
  return {
    changedFiles: normalizedChanged,
    impactedFiles,
    impactedScreens: sortedScreens,
    impactedRoutes: sortedRoutes,
    impactedScreenSet: new Set(sortedScreens.map((entry) => entry.toLocaleLowerCase("en-US"))),
    impactedRouteSet: new Set(sortedRoutes.map((entry) => entry.toLocaleLowerCase("en-US"))),
    impactedTexts
  };
}

function scenarioMatchesImpact(scenario: Record<string, unknown>, impact: DiffImpact): boolean {
  const relatedFiles = asStringList(scenario.relatedFiles);
  for (const file of relatedFiles) {
    const normalized = normalizeRelPath(file);
    if (impact.impactedFiles.has(normalized)) return true;
  }

  const source = typeof scenario.source === "string" ? scenario.source.split(":")[0] : undefined;
  if (source && impact.impactedFiles.has(normalizeRelPath(source))) return true;

  const relatedScreens = asStringList(scenario.relatedScreens);
  for (const screen of relatedScreens) {
    if (impact.impactedScreenSet.has(screen.toLocaleLowerCase("en-US"))) return true;
  }

  const target = typeof scenario.target === "string" ? scenario.target : undefined;
  if (target && impact.impactedScreenSet.has(target.toLocaleLowerCase("en-US"))) return true;

  const relatedRoutes = asStringList(scenario.relatedRoutes);
  const route = typeof scenario.route === "string" ? scenario.route : undefined;
  for (const candidateRoute of [...relatedRoutes, ...(route ? [route] : [])]) {
    if (impact.impactedRouteSet.has(candidateRoute.toLocaleLowerCase("en-US"))) return true;
  }

  if (Array.isArray(scenario.steps)) {
    for (const step of scenario.steps) {
      if (step && typeof step === "object" && "text" in step && typeof step.text === "string") {
        if (impact.impactedTexts.has(step.text.toLocaleLowerCase("en-US"))) return true;
      }
    }
  }

  return false;
}

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function normalizeRelPath(filePath: string): string {
  return filePath.trim().split("\\").join("/").replace(/^\.\//, "");
}

function objectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> =>
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
  );
}

function uniqueStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const output: string[] = [];
  for (const value of values) {
    const normalized = value.trim();
    const key = normalized.toLocaleLowerCase("en-US");
    if (!normalized || seen.has(key)) continue;
    seen.add(key);
    output.push(normalized);
  }
  return output;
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

function signatureSummary(
  signature: ReturnType<typeof createScreenSignature>
): Record<string, unknown> {
  return {
    hash: signature.hash,
    texts: signature.texts.slice(0, 20),
    contentDescriptions: signature.contentDescriptions.slice(0, 20),
    resourceIds: signature.resourceIds.slice(0, 20),
    clickableTexts: signature.clickableTexts.slice(0, 20),
    tokenCount: signature.tokens.length
  };
}

function slug(value: string): string {
  return (
    value
      .toLocaleLowerCase("en-US")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "scenario"
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
