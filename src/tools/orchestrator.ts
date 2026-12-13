import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { McpTool, ServerConfig, ToolContext, ToolResponse, jsonResponse } from "../types.js";
import {
  arraySchema,
  booleanSchema,
  enumSchema,
  numberSchema,
  objectSchema,
  stringSchema
} from "../schema.js";
import { appiumTools } from "./appium.js";
import { buildTools } from "./build.js";
import { deviceTools } from "./device.js";
import { flowTools } from "./flow.js";
import { iosTools } from "./ios.js";
import { loopTools } from "./loop.js";
import { verifyTools } from "./verify.js";
import { artifactRoot, safeRunId, writeArtifactJson } from "../utils/artifacts.js";
import { classifyLogcat } from "../utils/log-classifier.js";
import { redactJsonValue } from "../utils/redaction.js";
import { enforceToolSecurityPolicy } from "../utils/security-policy.js";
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

interface OrchestratorState {
  stateId: string;
  goal: string;
  platform: "android" | "ios";
  completedSteps: string[];
  apkPath?: string;
  appPath?: string;
  lastCompletedIteration: number;
  status: "running" | "passed" | "failed" | "cancelled";
  updatedAt: string;
}

interface ParallelTargetSpec {
  name: string;
  platform: "android" | "ios";
  params: Record<string, unknown>;
  runId: string;
}

interface ParallelTargetResult {
  name: string;
  platform: "android" | "ios";
  runId: string;
  artifactRoot: string;
  status: "passed" | "failed" | "skipped";
  passed: boolean;
  durationMs: number;
  reason?: string;
  failure?: string;
  result?: Record<string, unknown>;
}

export function orchestratorTools(): McpTool[] {
  const callableTools = [
    ...buildTools(),
    ...deviceTools(),
    ...iosTools(),
    ...appiumTools(),
    ...verifyTools(),
    ...flowTools(),
    ...loopTools()
  ];
  const byName = new Map(callableTools.map((tool) => [tool.name, tool]));

  const androidLoopTool: McpTool = {
    name: "orchestrator.run_android_validation_loop",
    description:
      "Run build -> install -> Appium scripted test -> verification -> evidence -> loop record for Android.",
    inputSchema: objectSchema(
      {
        goal: stringSchema,
        kind: stringSchema,
        projectDir: stringSchema,
        packageName: stringSchema,
        apkPath: stringSchema,
        serial: stringSchema,
        avdName: stringSchema,
        appiumCapabilities: { type: "object", additionalProperties: true },
        appiumSteps: arraySchema({ type: "object", additionalProperties: true }),
        expectedTexts: arraySchema(stringSchema),
        apiChecks: arraySchema({ type: "object", additionalProperties: true }),
        installDependencies: booleanSchema,
        runLint: booleanSchema,
        runUnitTests: booleanSchema,
        buildDebugApk: booleanSchema,
        installApp: booleanSchema,
        clearAppData: booleanSchema,
        collectEvidence: booleanSchema,
        flowReplayBeforeSteps: booleanSchema,
        flowReplayTestName: stringSchema,
        flowReplayTargetCheckpointId: stringSchema,
        flowReplayMinimumScore: numberSchema,
        maxTestIterations: numberSchema,
        iterationOffset: numberSchema,
        resume: booleanSchema,
        stateId: stringSchema
      },
      ["goal"]
    ),
    async handler(input, context) {
      const args = asObject(input);
      const goal = requireString(args, "goal");
      const started = Date.now();
      const maxIterations = Math.max(
        1,
        Math.min(optionalNumber(args, "maxTestIterations") ?? context.config.maxTestIterations, 20)
      );
      const iterationOffset = optionalNumber(args, "iterationOffset") ?? 0;
      const maxRuntimeMs = Math.max(0, context.config.maxRuntimeMinutes) * 60_000;
      const resume = optionalBoolean(args, "resume") ?? false;
      const stateId = resolveStateId("android", goal, optionalString(args, "stateId"));
      const statePath = orchestratorStatePath(context.config, stateId);
      const priorState = resume ? await readOrchestratorState(statePath) : undefined;
      const resumed = Boolean(priorState);
      const completedSteps = new Set<string>(priorState?.completedSteps ?? []);
      const skippedSteps: string[] = [];
      const results: Array<Record<string, unknown>> = [];
      let sessionId: string | undefined;
      let apkPath = optionalString(args, "apkPath") ?? priorState?.apkPath;
      let lastCompletedIteration = priorState?.lastCompletedIteration ?? iterationOffset;
      let lastFailure: string | undefined;
      let stoppedEarlyReason: string | undefined;
      const progressTotal = 5 + maxIterations;

      const persistState = async (status: OrchestratorState["status"]): Promise<void> => {
        await writeOrchestratorState(context.config, statePath, {
          stateId,
          goal,
          platform: "android",
          completedSteps: [...completedSteps],
          apkPath,
          lastCompletedIteration,
          status,
          updatedAt: new Date().toISOString()
        });
      };

      try {
        if (context.signal?.aborted) {
          stoppedEarlyReason = "cancelled";
          lastFailure = "Validation loop cancelled by caller";
          await persistState("cancelled");
          return jsonResponse({
            passed: false,
            goal,
            failure: lastFailure,
            stoppedEarlyReason,
            iterations: results,
            status: "cancelled",
            likelyRootCause: "Validation loop cancelled via AbortSignal.",
            nextSuggestedAction:
              "Resume the validation loop with resume: true and the same stateId when ready.",
            blockingExternalDependency: false,
            stateId,
            statePath,
            resumed,
            skippedSteps,
            apkPath,
            durationMs: Date.now() - started
          });
        }

        await persistState("running");
        await context.reportProgress?.(0, progressTotal, "Starting Android validation loop");

        const kind = optionalString(args, "kind");
        const projectDir = optionalString(args, "projectDir");
        if (optionalBoolean(args, "installDependencies") ?? false) {
          if (completedSteps.has("installDependencies")) {
            skippedSteps.push("installDependencies");
          } else {
            await context.reportProgress?.(1, progressTotal, "Installing project dependencies");
            await callJson(byName, "build.install_dependencies", { kind, projectDir }, context);
            completedSteps.add("installDependencies");
            await persistState("running");
          }
        }
        if (optionalBoolean(args, "runLint") ?? true) {
          if (completedSteps.has("lint")) {
            skippedSteps.push("lint");
          } else {
            await context.reportProgress?.(2, progressTotal, "Running lint");
            await callJson(byName, "build.run_lint", { kind, projectDir }, context);
            completedSteps.add("lint");
            await persistState("running");
          }
        }
        if (optionalBoolean(args, "runUnitTests") ?? true) {
          if (completedSteps.has("unitTests")) {
            skippedSteps.push("unitTests");
          } else {
            await context.reportProgress?.(3, progressTotal, "Running unit tests");
            await callJson(byName, "build.run_unit_tests", { kind, projectDir }, context);
            completedSteps.add("unitTests");
            await persistState("running");
          }
        }
        if (!apkPath && (optionalBoolean(args, "buildDebugApk") ?? true)) {
          if (completedSteps.has("build")) {
            skippedSteps.push("build");
          } else {
            await context.reportProgress?.(4, progressTotal, "Building debug APK");
            const build = await callJson(
              byName,
              "build.build_debug_apk",
              { kind, projectDir },
              context
            );
            const apkPaths = Array.isArray(build.apkPaths)
              ? build.apkPaths.filter((entry) => typeof entry === "string")
              : [];
            apkPath = apkPaths[0] as string | undefined;
            if (!apkPath) {
              throw new Error("Debug APK build succeeded but no APK path was discovered");
            }
            completedSteps.add("build");
            await persistState("running");
          }
        } else if (resumed && completedSteps.has("build")) {
          skippedSteps.push("build");
        }

        await context.reportProgress?.(5, progressTotal, "Preparing Android target device");
        const avdName = optionalString(args, "avdName");
        let serial = optionalString(args, "serial");
        if (avdName) {
          const startedEmulator = await callJson(
            byName,
            "device.start_emulator",
            { avdName, serial, waitForBoot: true },
            context
          );
          if (!serial && typeof startedEmulator.serial === "string") {
            serial = startedEmulator.serial;
          }
        }
        const packageName = optionalString(args, "packageName");
        if (apkPath && (optionalBoolean(args, "installApp") ?? true)) {
          await callJson(byName, "device.install_app", { apkPath, serial }, context);
        }

        for (let index = 1; index <= maxIterations; index += 1) {
          if (context.signal?.aborted) {
            stoppedEarlyReason = "cancelled";
            lastFailure = lastFailure ?? "Validation loop cancelled by caller";
            break;
          }
          if (Date.now() - started >= maxRuntimeMs) {
            stoppedEarlyReason = "max_runtime_exceeded";
            lastFailure =
              lastFailure ??
              `Validation loop stopped: maxRuntimeMinutes (${context.config.maxRuntimeMinutes}m) budget exceeded`;
            break;
          }
          const iteration = iterationOffset + index;
          await context.reportProgress?.(
            5 + index - 1,
            progressTotal,
            `Running Android validation iteration ${iteration} (${index}/${maxIterations})`
          );
          const artifacts: string[] = [];
          const checks: Array<Record<string, unknown>> = [];
          try {
            if (packageName && (optionalBoolean(args, "clearAppData") ?? true)) {
              await callJson(byName, "device.clear_app_data", { packageName, serial }, context);
            }
            const capabilities = objectValue(args.appiumCapabilities);
            if (capabilities) {
              const session = await callJson(
                byName,
                "appium.create_session",
                { capabilities },
                context
              );
              sessionId = typeof session.sessionId === "string" ? session.sessionId : undefined;
            }
            if (
              sessionId &&
              (optionalBoolean(args, "flowReplayBeforeSteps") ??
                Boolean(optionalString(args, "flowReplayTestName")))
            ) {
              await callJson(
                byName,
                "flow.replay_to_checkpoint",
                {
                  sessionId,
                  testName: optionalString(args, "flowReplayTestName"),
                  targetCheckpointId: optionalString(args, "flowReplayTargetCheckpointId"),
                  minimumScore: optionalNumber(args, "flowReplayMinimumScore")
                },
                context
              );
            }
            await runAppiumSteps(byName, objectArray(args.appiumSteps), sessionId, context);

            for (const expectedText of stringArray(args.expectedTexts)) {
              if (!sessionId)
                throw new Error("expectedTexts requires appiumCapabilities/sessionId");
              const check = await callJson(
                byName,
                "verify.assert_screen_contains_text",
                { sessionId, text: expectedText },
                context
              );
              checks.push({
                tool: "verify.assert_screen_contains_text",
                expectedText,
                result: check
              });
            }
            for (const apiCheck of objectArray(args.apiChecks)) {
              const check = await callJson(byName, "verify.assert_api_response", apiCheck, context);
              checks.push({ tool: "verify.assert_api_response", result: check });
            }
            if (sessionId) {
              const check = await callJson(
                byName,
                "verify.assert_appium_session_healthy",
                { sessionId },
                context
              );
              checks.push({ tool: "verify.assert_appium_session_healthy", result: check });
            }
            if (packageName) {
              const check = await callJson(
                byName,
                "verify.assert_no_crash_in_logcat",
                { serial, packageName },
                context
              );
              checks.push({ tool: "verify.assert_no_crash_in_logcat", result: check });
            }

            const failed = checks.filter((check) => resultFailed(check.result));
            const failureAnalysis = analyzeFailedChecks(failed);
            if (optionalBoolean(args, "collectEvidence") ?? true) {
              const evidence = await callJson(
                byName,
                "verify.collect_evidence",
                { sessionId, serial, packageName, prefix: `iteration-${iteration}` },
                context
              );
              artifacts.push(...artifactValues(evidence));
            }
            const passed = failed.length === 0;
            const record = await callJson(
              byName,
              "loop.record_iteration",
              {
                iteration,
                goal,
                build: apkPath ? "success" : "not_run",
                device: serial ?? avdName ?? "default",
                test_result: passed ? "passed" : "failed",
                failure: passed ? "" : JSON.stringify(failed),
                root_cause: passed ? "" : failureAnalysis.likelyRootCause,
                fix: passed ? "" : failureAnalysis.nextSuggestedAction,
                retest: passed ? "passed" : "pending",
                artifacts
              },
              context
            );
            results.push({ iteration, passed, checks, artifacts, record, failureAnalysis });
            lastCompletedIteration = iteration;
            await persistState(passed ? "passed" : "running");
            await context.reportProgress?.(
              5 + index,
              progressTotal,
              `Android iteration ${iteration} ${passed ? "passed" : "failed"}`
            );
            if (passed) {
              return jsonResponse({
                passed: true,
                goal,
                iterations: results,
                status: "passed",
                likelyRootCause: "",
                nextSuggestedAction: "",
                blockingExternalDependency: false,
                stateId,
                statePath,
                resumed,
                skippedSteps,
                apkPath,
                durationMs: Date.now() - started
              });
            }
            lastFailure = JSON.stringify(failed);
            if (failureAnalysis.blockingExternalDependency === true) {
              stoppedEarlyReason = "blocking_external_dependency";
              break;
            }
          } catch (error) {
            lastFailure = error instanceof Error ? error.message : String(error);
            const failureAnalysis = analyzeErrorMessage(lastFailure);
            const evidence =
              (optionalBoolean(args, "collectEvidence") ?? true)
                ? await callJson(
                    byName,
                    "verify.collect_evidence",
                    { sessionId, serial, packageName, prefix: `iteration-${iteration}-failure` },
                    context
                  ).catch((e) => ({
                    evidenceCollectionError: e instanceof Error ? e.message : String(e)
                  }))
                : {};
            const artifacts = artifactValues(evidence);
            await callJson(
              byName,
              "loop.record_iteration",
              {
                iteration,
                goal,
                build: apkPath ? "success" : "unknown",
                device: serial ?? avdName ?? "default",
                test_result: "failed",
                failure: lastFailure,
                root_cause: failureAnalysis.likelyRootCause,
                fix: failureAnalysis.nextSuggestedAction,
                retest: "pending",
                artifacts
              },
              context
            ).catch(() => undefined);
            results.push({
              iteration,
              passed: false,
              failure: lastFailure,
              evidence,
              failureAnalysis
            });
            lastCompletedIteration = iteration;
            await persistState("running");
            if (failureAnalysis.blockingExternalDependency === true) {
              stoppedEarlyReason = "blocking_external_dependency";
              break;
            }
          } finally {
            if (sessionId) {
              await callJson(byName, "appium.delete_session", { sessionId }, context).catch(
                () => undefined
              );
              sessionId = undefined;
            }
          }
        }
        const finalStatus = stoppedEarlyReason === "cancelled" ? "cancelled" : "failed";
        await persistState(finalStatus);
        await context.reportProgress?.(
          progressTotal,
          progressTotal,
          `Android validation loop finished (${finalStatus})`
        );
        return jsonResponse({
          passed: false,
          goal,
          failure: lastFailure,
          stoppedEarlyReason,
          iterations: results,
          ...(stoppedEarlyReason === "cancelled"
            ? {
                status: "cancelled",
                likelyRootCause: "Validation loop cancelled via AbortSignal.",
                nextSuggestedAction:
                  "Resume the validation loop with resume: true and the same stateId when ready.",
                blockingExternalDependency: false
              }
            : summarizeIterations(results)),
          stateId,
          statePath,
          resumed,
          skippedSteps,
          apkPath,
          durationMs: Date.now() - started
        });
      } catch (error) {
        lastFailure = errorMessage(error);
        const failureAnalysis = analyzeErrorMessage(lastFailure);
        const iteration = iterationOffset + 1;
        await persistState("failed").catch(() => undefined);
        await callJson(
          byName,
          "loop.record_iteration",
          {
            iteration,
            goal,
            build: apkPath ? "success" : "failed",
            device: optionalString(args, "serial") ?? optionalString(args, "avdName") ?? "default",
            test_result: "failed",
            failure: lastFailure,
            root_cause: failureAnalysis.likelyRootCause,
            fix: failureAnalysis.nextSuggestedAction,
            retest: "pending",
            artifacts: []
          },
          context
        ).catch(() => undefined);
        return jsonResponse({
          passed: false,
          goal,
          failure: lastFailure,
          iterations: [{ iteration, passed: false, failure: lastFailure, failureAnalysis }],
          ...failureAnalysis,
          setupFailure: true,
          stateId,
          statePath,
          resumed,
          skippedSteps,
          apkPath,
          durationMs: Date.now() - started
        });
      } finally {
        if (sessionId) {
          await callJson(byName, "appium.delete_session", { sessionId }, context).catch(
            () => undefined
          );
        }
      }
    }
  };

  const iosLoopTool: McpTool = {
    name: "orchestrator.run_ios_validation_loop",
    description:
      "Run iOS simulator build -> install/launch -> Appium XCUITest scripted test -> verification -> evidence -> loop record.",
    inputSchema: objectSchema(
      {
        goal: stringSchema,
        kind: stringSchema,
        projectDir: stringSchema,
        workspace: stringSchema,
        project: stringSchema,
        scheme: stringSchema,
        configuration: stringSchema,
        sdk: stringSchema,
        destination: stringSchema,
        derivedDataPath: stringSchema,
        buildSettings: { type: "object", additionalProperties: true },
        xcodebuildArgs: arraySchema(stringSchema),
        appPath: stringSchema,
        bundleId: stringSchema,
        simulatorDevice: stringSchema,
        device: stringSchema,
        appiumCapabilities: { type: "object", additionalProperties: true },
        appiumSteps: arraySchema({ type: "object", additionalProperties: true }),
        expectedTexts: arraySchema(stringSchema),
        installDependencies: booleanSchema,
        runLint: booleanSchema,
        runUnitTests: booleanSchema,
        buildIosApp: booleanSchema,
        bootSimulator: booleanSchema,
        installApp: booleanSchema,
        launchApp: booleanSchema,
        collectEvidence: booleanSchema,
        captureSimulatorScreenshot: booleanSchema,
        collectSimulatorLogs: booleanSchema,
        simulatorLogLast: stringSchema,
        simulatorLogPredicate: stringSchema,
        evidenceTimeoutMs: numberSchema,
        flowReplayBeforeSteps: booleanSchema,
        flowReplayTestName: stringSchema,
        flowReplayTargetCheckpointId: stringSchema,
        flowReplayMinimumScore: numberSchema,
        maxTestIterations: numberSchema,
        iterationOffset: numberSchema,
        resume: booleanSchema,
        stateId: stringSchema
      },
      ["goal"]
    ),
    async handler(input, context) {
      const args = asObject(input);
      const goal = requireString(args, "goal");
      const started = Date.now();
      const maxIterations = Math.max(
        1,
        Math.min(optionalNumber(args, "maxTestIterations") ?? context.config.maxTestIterations, 20)
      );
      const iterationOffset = optionalNumber(args, "iterationOffset") ?? 0;
      const maxRuntimeMs = Math.max(0, context.config.maxRuntimeMinutes) * 60_000;
      const resume = optionalBoolean(args, "resume") ?? false;
      const stateId = resolveStateId("ios", goal, optionalString(args, "stateId"));
      const statePath = orchestratorStatePath(context.config, stateId);
      const priorState = resume ? await readOrchestratorState(statePath) : undefined;
      const resumed = Boolean(priorState);
      const completedSteps = new Set<string>(priorState?.completedSteps ?? []);
      const skippedSteps: string[] = [];
      const results: Array<Record<string, unknown>> = [];
      let sessionId: string | undefined;
      let appPath = optionalString(args, "appPath") ?? priorState?.appPath;
      let lastCompletedIteration = priorState?.lastCompletedIteration ?? iterationOffset;
      let lastFailure: string | undefined;
      let stoppedEarlyReason: string | undefined;
      const simulatorDevice =
        optionalString(args, "simulatorDevice") ?? optionalString(args, "device");
      const device = simulatorDevice ?? "booted";
      const bundleId = optionalString(args, "bundleId");
      const progressTotal = 5 + maxIterations;

      const persistState = async (status: OrchestratorState["status"]): Promise<void> => {
        await writeOrchestratorState(context.config, statePath, {
          stateId,
          goal,
          platform: "ios",
          completedSteps: [...completedSteps],
          appPath,
          lastCompletedIteration,
          status,
          updatedAt: new Date().toISOString()
        });
      };

      try {
        if (context.signal?.aborted) {
          stoppedEarlyReason = "cancelled";
          lastFailure = "Validation loop cancelled by caller";
          await persistState("cancelled");
          return jsonResponse({
            passed: false,
            goal,
            failure: lastFailure,
            stoppedEarlyReason,
            iterations: results,
            status: "cancelled",
            likelyRootCause: "Validation loop cancelled via AbortSignal.",
            nextSuggestedAction:
              "Resume the validation loop with resume: true and the same stateId when ready.",
            blockingExternalDependency: false,
            stateId,
            statePath,
            resumed,
            skippedSteps,
            appPath,
            durationMs: Date.now() - started
          });
        }

        await persistState("running");
        await context.reportProgress?.(0, progressTotal, "Starting iOS validation loop");

        const kind = optionalString(args, "kind");
        const projectDir = optionalString(args, "projectDir");
        if (optionalBoolean(args, "installDependencies") ?? false) {
          if (completedSteps.has("installDependencies")) {
            skippedSteps.push("installDependencies");
          } else {
            await context.reportProgress?.(1, progressTotal, "Installing project dependencies");
            await callJson(byName, "build.install_dependencies", { kind, projectDir }, context);
            completedSteps.add("installDependencies");
            await persistState("running");
          }
        }
        if (optionalBoolean(args, "runLint") ?? false) {
          if (completedSteps.has("lint")) {
            skippedSteps.push("lint");
          } else {
            await context.reportProgress?.(2, progressTotal, "Running lint");
            await callJson(byName, "build.run_lint", { kind, projectDir }, context);
            completedSteps.add("lint");
            await persistState("running");
          }
        }
        if (optionalBoolean(args, "runUnitTests") ?? false) {
          if (completedSteps.has("unitTests")) {
            skippedSteps.push("unitTests");
          } else {
            await context.reportProgress?.(3, progressTotal, "Running unit tests");
            await callJson(byName, "build.run_unit_tests", { kind, projectDir }, context);
            completedSteps.add("unitTests");
            await persistState("running");
          }
        }
        if (!appPath && (optionalBoolean(args, "buildIosApp") ?? true)) {
          if (completedSteps.has("build")) {
            skippedSteps.push("build");
          } else {
            await context.reportProgress?.(4, progressTotal, "Building iOS app");
            const build = await callJson(
              byName,
              "ios.build_app",
              {
                workspace: optionalString(args, "workspace"),
                project: optionalString(args, "project"),
                scheme: optionalString(args, "scheme"),
                configuration: optionalString(args, "configuration"),
                sdk: optionalString(args, "sdk"),
                destination: optionalString(args, "destination"),
                derivedDataPath: optionalString(args, "derivedDataPath"),
                buildSettings: optionalObject(args, "buildSettings"),
                xcodebuildArgs: optionalStringArray(args, "xcodebuildArgs")
              },
              context
            );
            const appPaths = Array.isArray(build.appPaths)
              ? build.appPaths.filter((entry) => typeof entry === "string")
              : [];
            appPath = appPaths[0] as string | undefined;
            if (!appPath) {
              throw new Error("iOS build succeeded but no .app bundle was discovered");
            }
            completedSteps.add("build");
            await persistState("running");
          }
        } else if (resumed && completedSteps.has("build")) {
          skippedSteps.push("build");
        }

        await context.reportProgress?.(5, progressTotal, "Preparing iOS simulator");
        if (simulatorDevice && (optionalBoolean(args, "bootSimulator") ?? true)) {
          await callJson(
            byName,
            "ios.boot_simulator",
            { device: simulatorDevice, waitForBoot: true },
            context
          );
        }
        if (appPath && (optionalBoolean(args, "installApp") ?? true)) {
          await callJson(byName, "ios.install_app", { device, appPath }, context);
        }
        if (bundleId && (optionalBoolean(args, "launchApp") ?? true)) {
          await callJson(
            byName,
            "ios.launch_app",
            { device, bundleId, terminateRunning: true },
            context
          );
        }

        for (let index = 1; index <= maxIterations; index += 1) {
          if (context.signal?.aborted) {
            stoppedEarlyReason = "cancelled";
            lastFailure = lastFailure ?? "Validation loop cancelled by caller";
            break;
          }
          if (Date.now() - started >= maxRuntimeMs) {
            stoppedEarlyReason = "max_runtime_exceeded";
            lastFailure =
              lastFailure ??
              `Validation loop stopped: maxRuntimeMinutes (${context.config.maxRuntimeMinutes}m) budget exceeded`;
            break;
          }
          const iteration = iterationOffset + index;
          await context.reportProgress?.(
            5 + index - 1,
            progressTotal,
            `Running iOS validation iteration ${iteration} (${index}/${maxIterations})`
          );
          const artifacts: string[] = [];
          const checks: Array<Record<string, unknown>> = [];
          try {
            if (shouldCreateAppiumSession(args)) {
              const session = await callJson(
                byName,
                "appium.create_session",
                { capabilities: iosAppiumCapabilities(args, appPath, bundleId, simulatorDevice) },
                context
              );
              sessionId = typeof session.sessionId === "string" ? session.sessionId : undefined;
            }
            if (
              sessionId &&
              (optionalBoolean(args, "flowReplayBeforeSteps") ??
                Boolean(optionalString(args, "flowReplayTestName")))
            ) {
              await callJson(
                byName,
                "flow.replay_to_checkpoint",
                {
                  sessionId,
                  testName: optionalString(args, "flowReplayTestName"),
                  targetCheckpointId: optionalString(args, "flowReplayTargetCheckpointId"),
                  minimumScore: optionalNumber(args, "flowReplayMinimumScore")
                },
                context
              );
            }
            await runAppiumSteps(byName, objectArray(args.appiumSteps), sessionId, context);

            for (const expectedText of stringArray(args.expectedTexts)) {
              if (!sessionId)
                throw new Error("expectedTexts requires appiumCapabilities/sessionId");
              const check = await callJson(
                byName,
                "verify.assert_screen_contains_text",
                { sessionId, text: expectedText },
                context
              );
              checks.push({
                tool: "verify.assert_screen_contains_text",
                expectedText,
                result: check
              });
            }
            if (sessionId) {
              const check = await callJson(
                byName,
                "verify.assert_appium_session_healthy",
                { sessionId },
                context
              );
              checks.push({ tool: "verify.assert_appium_session_healthy", result: check });
            }

            const failed = checks.filter((check) => resultFailed(check.result));
            if (optionalBoolean(args, "collectEvidence") ?? true) {
              const evidence = await collectIosEvidence(
                byName,
                args,
                sessionId,
                device,
                `iteration-${iteration}`,
                context
              );
              artifacts.push(...evidence.artifacts);
              if (evidence.logPath) {
                const logText = await fs.readFile(evidence.logPath, "utf8").catch(() => "");
                const classification = classifyLogcat(logText);
                checks.push({
                  tool: "verify.assert_no_crash_in_ios_logs",
                  result: {
                    passed: classification.appCrashFindings.length === 0,
                    findings: classification.appCrashFindings.map(
                      (finding) => `${finding.lineNumber}: ${finding.line}`
                    ),
                    classification,
                    logPath: evidence.logPath
                  }
                });
              }
              checks.push({
                tool: "orchestrator.collect_ios_evidence",
                result: {
                  passed: evidence.errors.length === 0,
                  evidenceErrors: evidence.errors,
                  optionalEvidenceErrors: evidence.optionalErrors
                }
              });
            }
            const evidenceFailed = checks.filter((check) => resultFailed(check.result));
            const failureAnalysis = analyzeFailedChecks(
              evidenceFailed.length ? evidenceFailed : failed
            );
            const passed = evidenceFailed.length === 0;
            const record = await callJson(
              byName,
              "loop.record_iteration",
              {
                iteration,
                goal,
                build: appPath ? "success" : "not_run",
                device,
                test_result: passed ? "passed" : "failed",
                failure: passed ? "" : JSON.stringify(evidenceFailed),
                root_cause: passed ? "" : failureAnalysis.likelyRootCause,
                fix: passed ? "" : failureAnalysis.nextSuggestedAction,
                retest: passed ? "passed" : "pending",
                artifacts
              },
              context
            );
            results.push({
              iteration,
              passed,
              checks,
              artifacts,
              record,
              failureAnalysis,
              appPath,
              bundleId
            });
            lastCompletedIteration = iteration;
            await persistState(passed ? "passed" : "running");
            await context.reportProgress?.(
              5 + index,
              progressTotal,
              `iOS iteration ${iteration} ${passed ? "passed" : "failed"}`
            );
            if (passed) {
              return jsonResponse({
                passed: true,
                goal,
                iterations: results,
                status: "passed",
                likelyRootCause: "",
                nextSuggestedAction: "",
                blockingExternalDependency: false,
                stateId,
                statePath,
                resumed,
                skippedSteps,
                appPath,
                durationMs: Date.now() - started
              });
            }
            lastFailure = JSON.stringify(evidenceFailed);
            if (failureAnalysis.blockingExternalDependency === true) {
              stoppedEarlyReason = "blocking_external_dependency";
              break;
            }
          } catch (error) {
            lastFailure = error instanceof Error ? error.message : String(error);
            const failureAnalysis = analyzeErrorMessage(lastFailure);
            const evidence =
              (optionalBoolean(args, "collectEvidence") ?? true)
                ? await collectIosEvidence(
                    byName,
                    args,
                    sessionId,
                    device,
                    `iteration-${iteration}-failure`,
                    context
                  ).catch((e) => ({
                    artifacts: [],
                    errors: [e instanceof Error ? e.message : String(e)],
                    optionalErrors: []
                  }))
                : { artifacts: [], errors: [], optionalErrors: [] };
            await callJson(
              byName,
              "loop.record_iteration",
              {
                iteration,
                goal,
                build: appPath ? "success" : "unknown",
                device,
                test_result: "failed",
                failure: lastFailure,
                root_cause: failureAnalysis.likelyRootCause,
                fix: failureAnalysis.nextSuggestedAction,
                retest: "pending",
                artifacts: evidence.artifacts
              },
              context
            ).catch(() => undefined);
            results.push({
              iteration,
              passed: false,
              failure: lastFailure,
              evidence,
              failureAnalysis,
              appPath,
              bundleId
            });
            lastCompletedIteration = iteration;
            await persistState("running");
            if (failureAnalysis.blockingExternalDependency === true) {
              stoppedEarlyReason = "blocking_external_dependency";
              break;
            }
          } finally {
            if (sessionId) {
              await callJson(byName, "appium.delete_session", { sessionId }, context).catch(
                () => undefined
              );
              sessionId = undefined;
            }
          }
        }
        const finalStatus = stoppedEarlyReason === "cancelled" ? "cancelled" : "failed";
        await persistState(finalStatus);
        await context.reportProgress?.(
          progressTotal,
          progressTotal,
          `iOS validation loop finished (${finalStatus})`
        );
        return jsonResponse({
          passed: false,
          goal,
          failure: lastFailure,
          stoppedEarlyReason,
          iterations: results,
          ...(stoppedEarlyReason === "cancelled"
            ? {
                status: "cancelled",
                likelyRootCause: "Validation loop cancelled via AbortSignal.",
                nextSuggestedAction:
                  "Resume the validation loop with resume: true and the same stateId when ready.",
                blockingExternalDependency: false
              }
            : summarizeIterations(results)),
          stateId,
          statePath,
          resumed,
          skippedSteps,
          appPath,
          durationMs: Date.now() - started
        });
      } catch (error) {
        lastFailure = errorMessage(error);
        const failureAnalysis = analyzeErrorMessage(lastFailure);
        const iteration = iterationOffset + 1;
        await persistState("failed").catch(() => undefined);
        await callJson(
          byName,
          "loop.record_iteration",
          {
            iteration,
            goal,
            build: appPath ? "success" : "failed",
            device,
            test_result: "failed",
            failure: lastFailure,
            root_cause: failureAnalysis.likelyRootCause,
            fix: failureAnalysis.nextSuggestedAction,
            retest: "pending",
            artifacts: artifactValues(lastFailure)
          },
          context
        ).catch(() => undefined);
        return jsonResponse({
          passed: false,
          goal,
          failure: lastFailure,
          iterations: [
            {
              iteration,
              passed: false,
              failure: lastFailure,
              failureAnalysis,
              appPath,
              bundleId
            }
          ],
          ...failureAnalysis,
          setupFailure: true,
          stateId,
          statePath,
          resumed,
          skippedSteps,
          appPath,
          durationMs: Date.now() - started
        });
      } finally {
        if (sessionId) {
          await callJson(byName, "appium.delete_session", { sessionId }, context).catch(
            () => undefined
          );
        }
      }
    }
  };

  const parallelValidationTool: McpTool = {
    name: "orchestrator.run_parallel_validation",
    description:
      "Run multiple Android and/or iOS validation loops concurrently with bounded parallelism and isolated per-target runIds and artifacts.",
    inputSchema: objectSchema(
      {
        goal: stringSchema,
        targets: {
          type: "array",
          minItems: 1,
          maxItems: 16,
          items: objectSchema(
            {
              name: stringSchema,
              platform: enumSchema(["android", "ios"]),
              params: { type: "object", additionalProperties: true }
            },
            ["name", "platform"]
          )
        },
        maxConcurrency: numberSchema,
        stopOnFirstFailure: booleanSchema
      },
      ["goal", "targets"]
    ),
    async handler(input, context) {
      const args = asObject(input);
      const goal = requireString(args, "goal");
      if (!Array.isArray(args.targets) || args.targets.length < 1 || args.targets.length > 16) {
        throw new Error("targets must be an array with 1 to 16 target entries");
      }
      const rawConcurrency = optionalNumber(args, "maxConcurrency") ?? 2;
      const maxConcurrency = Math.max(1, Math.min(Math.floor(rawConcurrency), 4));
      const stopOnFirstFailure = optionalBoolean(args, "stopOnFirstFailure") ?? false;
      const started = Date.now();
      const baseRunId = safeRunId(context.config.runId?.trim() || `parallel-${started}`);

      const usedSlugs = new Set<string>();
      const parsedTargets: ParallelTargetSpec[] = args.targets.map((rawTarget, index) => {
        if (!rawTarget || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
          throw new Error(`targets[${index}] must be an object`);
        }
        const targetObj = rawTarget as Record<string, unknown>;
        const name = requireString(targetObj, "name");
        const platform = stringEnum(targetObj, "platform", ["android", "ios"]);
        const params = optionalObject(targetObj, "params") ?? {};
        const baseSlug = safeRunId(name);
        let uniqueSlug = baseSlug;
        let suffix = 2;
        while (usedSlugs.has(uniqueSlug)) {
          uniqueSlug = `${baseSlug}-${suffix}`;
          suffix += 1;
        }
        usedSlugs.add(uniqueSlug);
        const runId = safeRunId(`${baseRunId}-${uniqueSlug}`);
        return { name, platform, params, runId };
      });

      const results: ParallelTargetResult[] = new Array(parsedTargets.length);
      let nextIndex = 0;
      let completedCount = 0;
      let failureDetected = false;

      const runTargetAt = async (index: number): Promise<void> => {
        const target = parsedTargets[index];
        const childConfig: ServerConfig = {
          ...context.config,
          runId: target.runId
        };
        const childArtifactRoot = artifactRoot(childConfig);

        if (context.signal?.aborted) {
          results[index] = {
            name: target.name,
            platform: target.platform,
            runId: target.runId,
            artifactRoot: childArtifactRoot,
            status: "skipped",
            passed: false,
            durationMs: 0,
            reason: "cancelled"
          };
          completedCount += 1;
          await context.reportProgress?.(
            completedCount,
            parsedTargets.length,
            `Skipped target ${target.name} (cancelled) [${completedCount}/${parsedTargets.length}]`
          );
          return;
        }

        if (stopOnFirstFailure && failureDetected) {
          results[index] = {
            name: target.name,
            platform: target.platform,
            runId: target.runId,
            artifactRoot: childArtifactRoot,
            status: "skipped",
            passed: false,
            durationMs: 0,
            reason: "stopOnFirstFailure"
          };
          completedCount += 1;
          await context.reportProgress?.(
            completedCount,
            parsedTargets.length,
            `Skipped target ${target.name} (stopOnFirstFailure) [${completedCount}/${parsedTargets.length}]`
          );
          return;
        }

        const targetStarted = Date.now();
        const childContext: ToolContext = {
          config: childConfig,
          signal: context.signal
        };
        const childParams: Record<string, unknown> = {
          ...target.params,
          goal:
            typeof target.params.goal === "string" && target.params.goal.trim() !== ""
              ? target.params.goal
              : goal
        };
        const delegateTool = target.platform === "android" ? androidLoopTool : iosLoopTool;

        try {
          const response = await delegateTool.handler(childParams, childContext);
          const rawText = response.content
            .map((entry) => ("text" in entry ? entry.text : ""))
            .join("\n");
          if (response.isError) {
            failureDetected = true;
            results[index] = {
              name: target.name,
              platform: target.platform,
              runId: target.runId,
              artifactRoot: childArtifactRoot,
              status: "failed",
              passed: false,
              durationMs: Date.now() - targetStarted,
              failure: rawText || `${delegateTool.name} returned an error`
            };
          } else {
            const parsed = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {};
            const targetPassed = parsed.passed === true;
            if (!targetPassed) {
              failureDetected = true;
            }
            const failureText =
              !targetPassed && typeof parsed.failure === "string" ? parsed.failure : undefined;
            results[index] = {
              name: target.name,
              platform: target.platform,
              runId: target.runId,
              artifactRoot: childArtifactRoot,
              status: targetPassed ? "passed" : "failed",
              passed: targetPassed,
              durationMs: Date.now() - targetStarted,
              ...(failureText ? { failure: failureText } : {}),
              result: parsed
            };
          }
        } catch (error) {
          failureDetected = true;
          results[index] = {
            name: target.name,
            platform: target.platform,
            runId: target.runId,
            artifactRoot: childArtifactRoot,
            status: "failed",
            passed: false,
            durationMs: Date.now() - targetStarted,
            failure: errorMessage(error)
          };
        }

        completedCount += 1;
        await context.reportProgress?.(
          completedCount,
          parsedTargets.length,
          `Finished target ${target.name} (${results[index].status}) [${completedCount}/${parsedTargets.length}]`
        );
      };

      const workerCount = Math.min(maxConcurrency, parsedTargets.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (nextIndex < parsedTargets.length) {
          const current = nextIndex;
          nextIndex += 1;
          await runTargetAt(current);
        }
      });
      await Promise.all(workers);

      const totalTargets = parsedTargets.length;
      const passedTargets = results.filter((entry) => entry.status === "passed").length;
      const failedTargets = results.filter((entry) => entry.status === "failed").length;
      const skippedTargets = results.filter((entry) => entry.status === "skipped").length;
      const passed = failedTargets === 0 && skippedTargets === 0 && passedTargets === totalTargets;
      const durationMs = Date.now() - started;

      const summary = {
        goal,
        passed,
        totalTargets,
        passedTargets,
        failedTargets,
        skippedTargets,
        maxConcurrency,
        durationMs,
        results
      };
      const summaryPath = await writeArtifactJson(
        context.config,
        "orchestrator",
        "parallel-validation",
        summary
      );
      return jsonResponse({
        ...summary,
        summaryPath
      });
    }
  };

  return [androidLoopTool, iosLoopTool, parallelValidationTool];
}

async function runAppiumSteps(
  byName: Map<string, McpTool>,
  steps: Record<string, unknown>[],
  sessionId: string | undefined,
  context: ToolContext
): Promise<void> {
  for (const step of steps) {
    const tool = optionalString(step, "tool") ?? optionalString(step, "name");
    if (!tool || !tool.startsWith("appium.")) {
      throw new Error("Each appiumSteps item must have an appium.* tool");
    }
    const rawArgs = { ...(objectValue(step.args) ?? step) };
    delete rawArgs.tool;
    delete rawArgs.name;
    if (sessionId && rawArgs.sessionId === undefined) {
      rawArgs.sessionId = sessionId;
    }
    const result = await callJson(byName, tool, rawArgs, context);
    if (resultFailed(result) || result.found === false) {
      throw new Error(`${tool} failed: ${JSON.stringify(result)}`);
    }
  }
}

async function callJson(
  byName: Map<string, McpTool>,
  toolName: string,
  args: Record<string, unknown>,
  context: ToolContext
): Promise<Record<string, unknown>> {
  const tool = byName.get(toolName);
  if (!tool) throw new Error(`Unknown orchestrator tool: ${toolName}`);
  const cleaned = cleanUndefined(args);
  enforceToolSecurityPolicy(tool, cleaned, context.config);
  const response: ToolResponse = await tool.handler(cleaned, context);
  if (response.isError) {
    throw new Error(
      response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
  }
  const text = response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function resolveStateId(platform: "android" | "ios", goal: string, explicit?: string): string {
  if (explicit && explicit.trim() !== "") {
    return (
      explicit
        .trim()
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .slice(0, 120) || `${platform}-default`
    );
  }
  const slug =
    goal
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "loop";
  const hash = crypto.createHash("sha256").update(`${platform}:${goal}`).digest("hex").slice(0, 8);
  return `${platform}-${slug}-${hash}`;
}

function orchestratorStatePath(config: ServerConfig, stateId: string): string {
  const safeId = stateId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "default";
  return path.join(artifactRoot(config), "orchestrator", `${safeId}-state.json`);
}

async function readOrchestratorState(filePath: string): Promise<OrchestratorState | undefined> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<OrchestratorState>;
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.completedSteps)) {
      return undefined;
    }
    return {
      stateId: typeof parsed.stateId === "string" ? parsed.stateId : "default",
      goal: typeof parsed.goal === "string" ? parsed.goal : "",
      platform: parsed.platform === "ios" ? "ios" : "android",
      completedSteps: parsed.completedSteps.filter(
        (step): step is string => typeof step === "string"
      ),
      apkPath: typeof parsed.apkPath === "string" ? parsed.apkPath : undefined,
      appPath: typeof parsed.appPath === "string" ? parsed.appPath : undefined,
      lastCompletedIteration:
        typeof parsed.lastCompletedIteration === "number" ? parsed.lastCompletedIteration : 0,
      status:
        parsed.status === "passed" ||
        parsed.status === "failed" ||
        parsed.status === "cancelled" ||
        parsed.status === "running"
          ? parsed.status
          : "running",
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString()
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return undefined;
    }
    return undefined;
  }
}

async function writeOrchestratorState(
  config: ServerConfig,
  filePath: string,
  state: OrchestratorState
): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const safeState = config.redactArtifacts ? redactJsonValue(state) : state;
  await fs.writeFile(filePath, `${JSON.stringify(safeState, null, 2)}\n`, "utf8");
}

function cleanUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function objectArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is Record<string, unknown> =>
    Boolean(entry && typeof entry === "object" && !Array.isArray(entry))
  );
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function shouldCreateAppiumSession(args: Record<string, unknown>): boolean {
  return Boolean(
    objectValue(args.appiumCapabilities) ||
    objectArray(args.appiumSteps).length > 0 ||
    stringArray(args.expectedTexts).length > 0 ||
    optionalBoolean(args, "flowReplayBeforeSteps") ||
    optionalString(args, "flowReplayTestName")
  );
}

function iosAppiumCapabilities(
  args: Record<string, unknown>,
  appPath: string | undefined,
  bundleId: string | undefined,
  simulatorDevice: string | undefined
): Record<string, unknown> {
  const supplied = objectValue(args.appiumCapabilities) ?? {};
  const capabilities: Record<string, unknown> = {
    platformName: "iOS",
    "appium:automationName": "XCUITest",
    ...supplied
  };
  if (
    simulatorDevice &&
    !("appium:deviceName" in capabilities) &&
    !("deviceName" in capabilities)
  ) {
    capabilities["appium:deviceName"] = simulatorDevice;
  }
  if (bundleId && !("appium:bundleId" in capabilities) && !("bundleId" in capabilities)) {
    capabilities["appium:bundleId"] = bundleId;
  }
  if (appPath && !bundleId && !("appium:app" in capabilities) && !("app" in capabilities)) {
    capabilities["appium:app"] = appPath;
  }
  return capabilities;
}

async function collectIosEvidence(
  byName: Map<string, McpTool>,
  args: Record<string, unknown>,
  sessionId: string | undefined,
  device: string,
  prefix: string,
  context: ToolContext
): Promise<{ artifacts: string[]; errors: string[]; optionalErrors: string[]; logPath?: string }> {
  const artifacts: string[] = [];
  const errors: string[] = [];
  const optionalErrors: string[] = [];
  let logPath: string | undefined;
  if (sessionId) {
    await callJson(
      byName,
      "appium.observe_screen",
      {
        sessionId,
        prefix,
        waitForAnyText: stringArray(args.expectedTexts),
        timeoutMs: optionalNumber(args, "evidenceTimeoutMs")
      },
      context
    )
      .then((evidence) => artifacts.push(...artifactValues(evidence)))
      .catch((error) => errors.push(`appium evidence: ${errorMessage(error)}`));
  }
  if (optionalBoolean(args, "captureSimulatorScreenshot") ?? true) {
    await callJson(byName, "ios.capture_screenshot", { device, prefix }, context)
      .then((evidence) => artifacts.push(...artifactValues(evidence)))
      .catch((error) => errors.push(`simulator screenshot: ${errorMessage(error)}`));
  }
  if (optionalBoolean(args, "collectSimulatorLogs") ?? true) {
    await callJson(
      byName,
      "ios.collect_logs",
      {
        device,
        last: optionalString(args, "simulatorLogLast"),
        predicate: optionalString(args, "simulatorLogPredicate"),
        prefix: `${prefix}-ios-sim`
      },
      context
    )
      .then((evidence) => {
        artifacts.push(...artifactValues(evidence));
        if (typeof evidence.logPath === "string") {
          logPath = evidence.logPath;
        }
      })
      .catch((error) => optionalErrors.push(`simulator logs: ${errorMessage(error)}`));
  }
  return { artifacts, errors, optionalErrors, logPath };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function resultFailed(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const passed = (value as { passed?: unknown }).passed;
  return passed === false;
}

function artifactValues(value: unknown): string[] {
  const output: string[] = [];
  collect(value);
  return output;

  function collect(entry: unknown): void {
    if (typeof entry === "string" && /[/\\].+\.[A-Za-z0-9]+$/.test(entry)) {
      output.push(entry);
    } else if (Array.isArray(entry)) {
      for (const child of entry) collect(child);
    } else if (entry && typeof entry === "object") {
      for (const child of Object.values(entry)) collect(child);
    }
  }
}

function analyzeFailedChecks(failed: Array<Record<string, unknown>>): Record<string, unknown> {
  for (const check of failed) {
    const result = objectValue(check.result);
    const classification = objectValue(result?.classification);
    if (classification) {
      return {
        status: optionalString(classification, "status") ?? "unknown_failure",
        likelyRootCause:
          optionalString(classification, "likelyRootCause") ??
          "Verification failed with classified evidence.",
        nextSuggestedAction:
          optionalString(classification, "nextSuggestedAction") ??
          "Inspect collected evidence and rerun.",
        blockingExternalDependency: isExternalStatus(optionalString(classification, "status"))
      };
    }
    const status = typeof result?.status === "string" ? result.status : undefined;
    if (status) {
      return {
        status,
        likelyRootCause: optionalString(result ?? {}, "likelyRootCause") ?? "Verification failed.",
        nextSuggestedAction:
          optionalString(result ?? {}, "nextSuggestedAction") ??
          "Inspect collected evidence and rerun.",
        blockingExternalDependency: isExternalStatus(status)
      };
    }
  }
  return {
    status: failed.length > 0 ? "unknown_failure" : "passed",
    likelyRootCause:
      failed.length > 0
        ? "One or more verification checks failed without a classifier result."
        : "",
    nextSuggestedAction:
      failed.length > 0 ? "Collect screenshot, page source, and logs for the failed step." : "",
    blockingExternalDependency: false
  };
}

function analyzeErrorMessage(message: string): Record<string, unknown> {
  if (
    /xcodebuild|iOS build failed|BUILD FAILED|linking in object file|Failed to find matching arch|built for 'iOS'|iOS-simulator|CocoaPods|pod install|No such module/i.test(
      message
    )
  ) {
    return {
      status: "app_bug",
      likelyRootCause: message,
      nextSuggestedAction:
        "Fix the iOS project build settings, simulator architecture, CocoaPods dependencies, or native binary slices before rerunning the iOS validation loop.",
      blockingExternalDependency: false
    };
  }
  if (/appium|session|uiautomator|instrumentation/i.test(message)) {
    return {
      status: "automation_error",
      likelyRootCause: message,
      nextSuggestedAction:
        "Recreate the Appium session and verify the platform driver before changing app code.",
      blockingExternalDependency: false
    };
  }
  if (
    /permission_denied|firestore|firebase|google play|UnknownHostException|SocketTimeoutException|SSLHandshakeException|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|ECONNRESET|EAI_AGAIN|unable to resolve host|fetch failed/i.test(
      message
    )
  ) {
    return {
      status: "external_dependency",
      likelyRootCause: message,
      nextSuggestedAction:
        "Check staging services, test data, emulator services, and remote credentials/rules.",
      blockingExternalDependency: true
    };
  }
  return {
    status: "unknown_failure",
    likelyRootCause: message,
    nextSuggestedAction: "Inspect the failed tool output and collected evidence.",
    blockingExternalDependency: false
  };
}

function summarizeIterations(iterations: Array<Record<string, unknown>>): Record<string, unknown> {
  const last = iterations
    .slice()
    .reverse()
    .find((iteration) => objectValue(iteration.failureAnalysis));
  const analysis = objectValue(last?.failureAnalysis);
  if (!analysis) {
    return {
      status: "unknown_failure",
      likelyRootCause: "Validation loop failed without classified evidence.",
      nextSuggestedAction: "Inspect iteration records and artifacts.",
      blockingExternalDependency: false
    };
  }
  return {
    status: optionalString(analysis, "status") ?? "unknown_failure",
    likelyRootCause: optionalString(analysis, "likelyRootCause") ?? "Validation loop failed.",
    nextSuggestedAction:
      optionalString(analysis, "nextSuggestedAction") ?? "Inspect iteration records and artifacts.",
    blockingExternalDependency: optionalBoolean(analysis, "blockingExternalDependency") ?? false
  };
}

function isExternalStatus(status: string | undefined): boolean {
  return Boolean(
    status &&
    [
      "remote_rules_not_deployed",
      "test_data_missing",
      "environment_missing",
      "external_dependency"
    ].includes(status)
  );
}
