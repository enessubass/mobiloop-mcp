# Tool Reference

This document describes the public MCP surface at a product-contract level. The machine-readable source of truth is available through:

```bash
mobiloop list-tools --json
```

Each tool includes a `policy` block with risk metadata and derived MCP tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`):

```json
{
  "riskLevel": "read | write | device | network | git | dangerous",
  "requiresApproval": true,
  "allowedInCi": false,
  "allowedInInteractive": true,
  "writesWorkspace": true,
  "writesDevice": false,
  "networkAccess": false,
  "producesArtifacts": false,
  "approvalReason": "Why an agent should ask first"
}
```

MCP clients should use this metadata to decide when to ask for human approval. MobiLoop still enforces path, branch, timeout, output, SSRF/redirect, and API allowlist controls internally.

Secure mode enforces this metadata before calling high-impact handlers. Approvals can be satisfied via explicit `approval` payloads (with optional HMAC-SHA256 signatures via `MOBILOOP_APPROVAL_SECRET`) or interactively through native MCP elicitation (`elicitation/create`) when the connected MCP client supports elicitation. Trusted mode can also enforce approval with `requireApproval` or `MOBILOOP_REQUIRE_APPROVAL=true`.

## Protocol Features, Profiles & Transport

### Tool Profiles (`MOBILOOP_TOOL_PROFILE` / `toolProfile`)

Narrow the exposed tool list for focused agents and tighter context budgets:

| Profile    | Scope                                                                                                                                                                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all`      | All registered MobiLoop tools (default).                                                                                                                                                                                                                         |
| `qa`       | `env.*`, `device.*`, `ios.*`, `appium.*`, `verify.*`, `flow.*`, `loop.*`, `security.*`, `ci.*`, `policy.*`, `orchestrator.*`, plus read/detect and local hot-reload dev-session tools (`build.start_dev_session`, `build.hot_reload`, `build.stop_dev_session`). |
| `android`  | All non-iOS tools (excludes `ios.*`, `orchestrator.run_ios_validation_loop`, `build.build_flutter_ios_simulator`; includes `security.check_runtime_android`, `orchestrator.run_parallel_validation`, and `verify.*`).                                            |
| `ios`      | All non-Android tools (excludes `device.*`, `orchestrator.run_android_validation_loop`, Android APK/AAB builds, and `security.check_runtime_android`).                                                                                                           |
| `security` | `security.*` (including `security.check_runtime_android`), `ci.*`, `policy.*`, and workspace read/search/diff/patch code tools.                                                                                                                                  |
| `minimal`  | Compact 21-tool starter set for lightweight smoke QA and security checks.                                                                                                                                                                                        |

### Execution Modes (`MOBILOOP_EXECUTION_MODE` / `executionMode`)

- `interactive` (default): permits tools where `allowedInInteractive` is `true`.
- `ci`: blocks any tool whose policy sets `allowedInCi: false`.

### MCP Resources (`mobiloop://artifacts/...`)

MobiLoop exposes artifacts under `artifactsDir` through `resources/list` and `resources/read` using `mobiloop://artifacts/<relative-path>` URIs:

- Confined strictly inside `artifactsDir` after canonical symlink resolution.
- Binary media (`.png`, `.mp4`) is returned as base64 `blob` payloads.
- Text artifacts (`.json`, `.sarif`, `.md`, `.xml`, `.html`, `.log`, `.txt`) are redacted when `redactArtifacts` is enabled.

### MCP Prompts

Curated workflow prompts available via `prompts/list` and `prompts/get`:

| Prompt                     | Arguments                         | Purpose                                                                      |
| -------------------------- | --------------------------------- | ---------------------------------------------------------------------------- |
| `mobile-qa-smoke`          | `goal` (req), `platform` (opt)    | Evidence-backed mobile QA smoke validation workflow.                         |
| `mobile-security-audit`    | `threshold` (opt, default `high`) | Source, dependency, binary, and runtime security audit with release gate.    |
| `mobile-fix-and-retest`    | `symptom` (req), `platform` (opt) | Evidence-driven bug triage, minimal patch, and validation retest loop.       |
| `mobile-release-readiness` | `platform` (opt)                  | Full build, QA, performance, security gate, and CI report release checklist. |

### Progress Notifications & Cancellation

Long-running build and orchestrator tools emit MCP `notifications/progress` updates when the client supplies `_meta.progressToken` and honor `AbortSignal` cancellation cleanly between steps/iterations.

### Streamable HTTP Transport (`mobiloop serve-http`)

In addition to stdio (`mobiloop-mcp` and split `mobiloop-*-mcp` binaries), MobiLoop supports Streamable HTTP MCP serving:

```bash
MOBILOOP_WORKSPACE_ROOT=/absolute/path/to/mobile/app \
mobiloop serve-http --host 127.0.0.1 --port 3333 --profile qa
```

Binds to loopback (`127.0.0.1`) by default and supports bearer token authentication via `--token` or `MOBILOOP_HTTP_TOKEN` for remote or container-hosted clients.

## Code Tools

| Tool                  | Purpose                                             | Main Risk   | Approval |
| --------------------- | --------------------------------------------------- | ----------- | -------- |
| `code.read_file`      | Read a workspace file.                              | `read`      | No       |
| `code.search_code`    | Search workspace source with guarded path handling. | `read`      | No       |
| `code.apply_patch`    | Apply a unified diff inside `workspaceRoot`.        | `dangerous` | Yes      |
| `code.git_diff`       | Return current diff.                                | `read`      | No       |
| `code.create_branch`  | Create a branch matching `allowedBranchPattern`.    | `dangerous` | Yes      |
| `code.commit_changes` | Commit staged changes on an allowed branch.         | `dangerous` | Yes      |
| `code.open_pr`        | Open a pull request through `gh`.                   | `dangerous` | Yes      |

Failure cases include path escape, symlink escape, forbidden path match, invalid branch pattern, and failed patch validation.

## Environment Tools

| Tool                       | Purpose                                                                      | Main Risk | Approval |
| -------------------------- | ---------------------------------------------------------------------------- | --------- | -------- |
| `env.preflight`            | Check host tooling for Android, iOS, Flutter, React Native, Appium, and Git. | `read`    | No       |
| `env.compatibility_matrix` | Explain host/tool requirements per workflow.                                 | `read`    | No       |
| `env.ensure_appium`        | Check, install driver, or start Appium when requested.                       | `network` | Yes      |

`env.ensure_appium` can install Appium drivers and start a long-running process, so it requires approval. Secure mode accepts only host-configured loopback server settings and the `uiautomator2` or `xcuitest` driver names.

## Build Tools

Build tools support monorepo subdirectories via optional `projectDir`, Android build `flavor` selection, Expo & native iOS detection, and automatic `pnpm`/`yarn`/`bun`/`npm` JS package manager discovery.

| Tool                                | Purpose                                                                                               | Main Risk   | Approval |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------- | ----------- | -------- |
| `build.detect_project`              | Detect Flutter, React Native, Expo, Android Gradle, or iOS projects.                                  | `read`      | No       |
| `build.install_dependencies`        | Run package/dependency install for the detected project.                                              | `dangerous` | Yes      |
| `build.run_lint`                    | Run framework lint/analyze command.                                                                   | `dangerous` | Yes      |
| `build.run_unit_tests`              | Run unit tests.                                                                                       | `dangerous` | Yes      |
| `build.build_debug_apk`             | Build Android debug APK (supports `projectDir` and `flavor`).                                         | `dangerous` | Yes      |
| `build.build_release_candidate`     | Build release-candidate artifacts (supports `projectDir` and `flavor`).                               | `dangerous` | Yes      |
| `build.build_aab`                   | Build Android App Bundle (`.aab`) for Play Store distribution.                                        | `dangerous` | Yes      |
| `build.build_flutter_ios_simulator` | Build a Flutter iOS simulator `.app` bundle via `flutter build ios`.                                  | `dangerous` | Yes      |
| `build.start_dev_session`           | Start a long-running local Flutter or React Native Metro dev session (`allowedInCi: false`).          | `dangerous` | Yes      |
| `build.hot_reload`                  | Trigger an incremental hot reload (or restart) on an active local dev session (`allowedInCi: false`). | `device`    | No       |
| `build.stop_dev_session`            | Stop an active local dev session and persist session logs to artifacts (`allowedInCi: false`).        | `write`     | No       |
| `build.collect_build_logs`          | Read build logs from the current artifact root.                                                       | `read`      | No       |

## Device And iOS Tools

Device and iOS tools separate read-only inspection from actions that mutate emulator, simulator, or physical device state. Physical iOS device workflows use `xcrun devicectl`.

| Group               | Read Tools                                                                                 | Mutating Tools                                                                                                                                                                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Android device      | `device.list_devices`, `device.list_avds`, `device.capture_screenshot`, `device.pull_logs` | `device.start_emulator`, `device.stop_emulator`, `device.install_app`, `device.uninstall_app`, `device.clear_app_data`, `device.grant_permissions`, `device.open_deep_link`, `device.reverse_port`, `device.set_location`, `device.launch_app`, `device.stop_app` |
| iOS simulator       | `ios.list_simulators`, `ios.capture_screenshot`, `ios.collect_logs`                        | `ios.boot_simulator`, `ios.shutdown_simulator`, `ios.erase_simulator`, `ios.build_app`, `ios.install_app`, `ios.launch_app`, `ios.open_url`, `ios.set_privacy`, `ios.set_location`                                                                                |
| iOS physical device | `ios.list_physical_devices`                                                                | `ios.install_physical_device_app`, `ios.launch_physical_device_app`                                                                                                                                                                                               |

## Appium Tools

Read/observe Appium tools (`appium.observe_screen`, `appium.get_page_source`, `appium.get_accessibility_tree`, `appium.get_window_size`, `appium.list_contexts`, `appium.wait_for_visible`, `appium.assert_visible`, `appium.assert_not_visible`) do not require approval; mutating and session-control Appium tools require approval. Secure mode rejects `serverUrl` overrides; configure `APPIUM_SERVER_URL` in the host environment.

| Tool                                                                            | Purpose                                                          | Notes                                                                                                                                     |
| ------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `appium.create_session`                                                         | Create a WebDriver session.                                      | Requires Appium server and platform driver.                                                                                               |
| `appium.delete_session`                                                         | End a session.                                                   | Safe cleanup.                                                                                                                             |
| `appium.observe_screen`                                                         | Capture screenshot/source and optional wait conditions.          | Supports `waitForAnyText`, `waitForPackageIdle`, stable source waits, and opt-in `includeImage: true` MCP `ImageContent`.                 |
| `appium.get_page_source`                                                        | Return current XML page source.                                  | Read-only inspection.                                                                                                                     |
| `appium.get_accessibility_tree`                                                 | Return structured accessibility summary with element `bounds`.   | Read-only inspection.                                                                                                                     |
| `appium.get_window_size`                                                        | Return active viewport width and height.                         | Read-only inspection.                                                                                                                     |
| `appium.list_contexts`                                                          | List native and WebView contexts (`NATIVE_APP`, `WEBVIEW_*`).    | Supports hybrid app automation.                                                                                                           |
| `appium.switch_context`                                                         | Switch active context between native and WebView.                | Approval required.                                                                                                                        |
| `appium.tap_by_text`                                                            | Tap exact-first text match.                                      | Returns the selected target.                                                                                                              |
| `appium.tap_by_accessibility_id`                                                | Tap by accessibility id.                                         | Preferred locator.                                                                                                                        |
| `appium.tap_by_resource_id`                                                     | Tap by Android resource id.                                      | Preferred locator.                                                                                                                        |
| `appium.tap_coordinates`                                                        | Tap coordinates.                                                 | Last resort; approval required.                                                                                                           |
| `appium.long_press`                                                             | Perform W3C Actions pointer long-press on a locator or point.    | Configurable hold `durationMs`.                                                                                                           |
| `appium.type_text`                                                              | Type text with `sendKeys`, `setValue`, or `adbKeyboard`.         | Flutter defaults should prefer `sendKeys`.                                                                                                |
| `appium.hide_keyboard`                                                          | Dismiss a visible software keyboard and verify it is hidden.     | Approval required; fails on unsupported drivers or a keyboard that remains visible. Never substitutes back or retries an application tap. |
| `appium.swipe`, `appium.go_back`                                                | Navigate the app.                                                | Device state mutation.                                                                                                                    |
| `appium.scroll_until_visible`                                                   | Scroll directionally until a locator becomes visible.            | Bounded swipe count; supports `css selector`, `-ios class chain`, and `-android viewtag`.                                                 |
| `appium.handle_alert`                                                           | Accept, dismiss, or read native system permission/alert dialogs. | Supports optional `buttonLabel`.                                                                                                          |
| `appium.app_lifecycle`                                                          | Activate, terminate, background, or query state of an app.       | Works across Android and iOS drivers.                                                                                                     |
| `appium.start_recording_screen`, `appium.stop_recording_screen`                 | Record on-device video evidence saved as `.mp4` artifacts.       | Exposed as `video/mp4` MCP resources.                                                                                                     |
| `appium.wait_for_visible`, `appium.assert_visible`, `appium.assert_not_visible` | Visibility checks.                                               | Evidence-friendly assertions; fatal session errors propagate immediately.                                                                 |

## Security Tools

All findings are mapped to OWASP MASVS categories and CWE identifiers.

| Tool                             | Purpose                                                                                      | Main Risk | Approval |
| -------------------------------- | -------------------------------------------------------------------------------------------- | --------- | -------- |
| `security.scan_source`           | Deterministically scan source, Android manifests, and iOS plist settings (MASVS/CWE mapped). | `read`    | No       |
| `security.scan_dependencies`     | Audit `package-lock.json`, `pubspec.lock`, `Podfile.lock`, and `gradle.lockfile` advisories. | `read`    | No       |
| `security.inspect_binary`        | Inspect built `.apk`, `.aab`, and `.ipa` archives with bounded ZIP/entry limits.             | `read`    | No       |
| `security.check_runtime_android` | Read-only ADB runtime posture check (`debuggable`, `allowBackup`, cleartext, permissions).   | `device`  | No       |
| `security.generate_test_plan`    | Produce security validation work from a saved scan report.                                   | `read`    | No       |
| `security.compare_scans`         | Re-scan after a fix and compare with a baseline report.                                      | `read`    | No       |
| `security.release_gate`          | Evaluate a scan report at the selected severity threshold.                                   | `read`    | No       |
| `security.export_sarif`          | Export findings as SARIF 2.1.0 JSON for GitHub Code Scanning and CI security dashboards.     | `read`    | No       |

## Verification Tools

Verification tools produce structured artifacts and deterministic assertions instead of model claims.

| Tool                                   | Purpose & Evidence                                                                                                               |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `verify.assert_screen_contains_text`   | XML-parsed visible text assertion against Appium page source.                                                                    |
| `verify.assert_no_crash_in_logcat`     | Logcat artifact and multi-platform root-cause classification (Android, Flutter, React Native, Native/OOM/ANR).                   |
| `verify.assert_appium_session_healthy` | Session status and automation failure separation.                                                                                |
| `verify.assert_api_response`           | Allowlisted HTTP/GraphQL assertion with `jsonAssertions` (JSONPath), `expectedHeaders`, `maxDurationMs`, `failOnGraphqlErrors`.  |
| `verify.start_network_capture`         | Start a local loopback HTTP capture proxy forwarding requests to an allowlisted origin (approval required, `allowedInCi: true`). |
| `verify.stop_network_capture`          | Stop an active capture proxy session and persist captured request/response summaries to artifacts.                               |
| `verify.assert_captured_requests`      | Assert captured HTTP traffic by method, path, status, headers, or JSON body criteria (read-only).                                |
| `verify.collect_evidence`              | Unified screenshot/source/log evidence object with failure classification.                                                       |
| `verify.collect_performance_metrics`   | Collect Android `dumpsys meminfo` and `gfxinfo` memory/jank/frame-percentile metrics with optional thresholds.                   |
| `verify.assert_navigation_reached`     | Route/screen text assertion.                                                                                                     |
| `verify.assert_accessibility_labels`   | XML-parsed interactive accessibility label check across Android and iOS trees.                                                   |
| `verify.assert_screenshot_diff`        | Pixel comparison result supporting rectangular `ignoreRegions` masks for dynamic clocks/badges.                                  |
| `verify.assert_sqlite_query`           | Read-only SQLite query result (dot-command and multi-statement guarded).                                                         |
| `verify.hash_artifact`                 | SHA-256 hash for report integrity.                                                                                               |

## Flow, Loop, CI, Policy, And Orchestrator

| Tool                                       | Purpose                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `flow.analyze_from_code`                   | Syntax-aware AST-backed source-flow & i18n discovery (Flutter/Dart, React Native/TS/JS, Expo Router, Compose/Kotlin, SwiftUI/UIKit). |
| `flow.generate_test_scenarios`             | AI-ready scenario candidates from source analysis.                                                                                   |
| `flow.select_scenarios_for_diff`           | Diff-based selective test targeting from `git diff` / changed files.                                                                 |
| `flow.run_script`                          | High-level flow DSL runner.                                                                                                          |
| `flow.record_checkpoint`                   | Persist a weighted, noise-filtered runtime checkpoint (supports single `actionToNext` or multi-step `actionsToNext`).                |
| `flow.record_test_run`                     | Mark a checkpoint path as passed or failed.                                                                                          |
| `flow.plan_replay`                         | Plan replay to a checkpoint without executing.                                                                                       |
| `flow.replay_to_checkpoint`                | Closed-loop self-healing replay with `fallbackLocators` and optional `autoDismissAlerts`.                                            |
| `flow.read_memory`, `flow.clear_memory`    | Inspect or reset flow memory.                                                                                                        |
| `loop.record_iteration`                    | Append structured loop iteration JSONL.                                                                                              |
| `loop.read_iterations`                     | Read loop history with resilient JSONL parsing.                                                                                      |
| `loop.generate_report`                     | Generate Markdown report with flake rate & per-goal analytics.                                                                       |
| `loop.export_junit`                        | Export recorded loop iterations as JUnit XML for CI test tab integration.                                                            |
| `loop.export_html`                         | Export a standalone HTML evidence report with flake metrics and artifact links.                                                      |
| `ci.collect_artifact_manifest`             | Build CI artifact manifest.                                                                                                          |
| `ci.write_github_step_summary`             | Write GitHub step summary.                                                                                                           |
| `ci.comment_pr`                            | Comment on a PR.                                                                                                                     |
| `ci.create_github_annotations`             | Create GitHub annotation JSON/workflow commands.                                                                                     |
| `policy.list_tools`                        | Return runtime tool list with risk policies and approval requirements.                                                               |
| `orchestrator.run_android_validation_loop` | Stateful, resumable (`resume: true`, `stateId`) Android build-install-Appium-verify loop.                                            |
| `orchestrator.run_ios_validation_loop`     | Stateful, resumable (`resume: true`, `stateId`) iOS simulator build-install-Appium-verify loop.                                      |
| `orchestrator.run_parallel_validation`     | Concurrent multi-device Android/iOS validation orchestrator with bounded worker pool and isolated per-target `runId`s.               |

## Critical Tool Contracts

### `appium.tap_by_text`

Input:

```json
{
  "sessionId": "string",
  "serverUrl": "string optional",
  "text": "string",
  "matchMode": "auto | exact | contains"
}
```

Output:

```json
{
  "tapped": true,
  "sessionId": "APPIUM_SESSION_ID",
  "text": "Giriş Yap",
  "target": {
    "elementId": "element-id",
    "matchType": "exact:content-desc:clickable",
    "matchedAttribute": "content-desc",
    "matchedText": "Giriş Yap"
  }
}
```

Failure cases: session not reachable, text not visible, Appium element lookup failure, click failure.

### `flow.run_script`

Input:

```json
{
  "sessionId": "string",
  "serverUrl": "string optional",
  "testName": "login-smoke",
  "stopOnFailure": true,
  "steps": [
    { "action": "waitText", "text": "Giriş Yap" },
    { "action": "tapText", "text": "Giriş Yap", "matchMode": "exact" },
    { "action": "assertText", "text": "Ana Sayfa" },
    { "action": "collectEvidence", "label": "login-result" }
  ]
}
```

Output:

```json
{
  "passed": true,
  "sessionId": "APPIUM_SESSION_ID",
  "executed": [{ "index": 0, "passed": true }],
  "evidence": [{ "label": "login-result", "screenshotPath": "...", "sourcePath": "..." }]
}
```

The `hideKeyboard` action uses `appium.hide_keyboard` semantics. Follow it with `observe` and `waitForPackageIdle: true` when a keyboard transition changes the layout before a tap. Unsupported keyboard commands are failures, not silent fallbacks.

Keyboard visibility and dismissal depend on the platform driver. Genymotion with Appium's non-visual IME can report a shown keyboard that UiAutomator2 cannot dismiss; this remains a reported driver failure. Use stable-source observation when no dismissal is needed, not an unverified back-action fallback. Observation timeouts return `passed: false`; flow readiness failures stop dependent actions.

Failure cases: unsupported action, missing locator/text, visibility timeout, assertion failure, keyboard dismissal failure, evidence collection failure.

### `verify.collect_evidence`

Input:

```json
{
  "sessionId": "string optional",
  "serverUrl": "string optional",
  "serial": "string optional",
  "packageName": "string optional",
  "prefix": "login-result"
}
```

Output:

```json
{
  "evidence": {
    "label": "login-result",
    "timestamp": "ISO-8601",
    "screenshotPath": ".mobiloop/screenshots/...",
    "sourcePath": ".mobiloop/sources/...",
    "logPath": ".mobiloop/logs/..."
  },
  "status": "passed | app_bug | automation_error | environment_missing | remote_rules_not_deployed | test_data_missing | external_dependency | unknown_failure",
  "likelyRootCause": "string",
  "nextSuggestedAction": "string"
}
```

Text artifacts and MCP/CLI text responses are redacted when `redactArtifacts` is enabled.

### `orchestrator.run_android_validation_loop`

Input:

```json
{
  "goal": "Validate login flow",
  "kind": "flutter",
  "apkPath": "build/app/outputs/flutter-apk/app-debug.apk",
  "packageName": "com.example.app",
  "runLint": false,
  "runUnitTests": false,
  "buildDebugApk": false,
  "resume": false,
  "stateId": "android-login-smoke",
  "appiumCapabilities": {
    "platformName": "Android",
    "appium:automationName": "UiAutomator2"
  },
  "appiumSteps": [
    {
      "tool": "appium.wait_for_visible",
      "args": { "locator": { "strategy": "text", "value": "Login" } }
    }
  ],
  "expectedTexts": ["Home"],
  "approval": {
    "approved": true,
    "approvedBy": "human-or-ci",
    "reason": "Run Android validation on emulator"
  }
}
```

Output:

```json
{
  "passed": true,
  "status": "passed",
  "iterations": [],
  "likelyRootCause": "",
  "nextSuggestedAction": "",
  "blockingExternalDependency": false,
  "stateId": "android-login-smoke",
  "resumed": false,
  "skippedSteps": [],
  "durationMs": 12345
}
```

Pass `resume: true` with the same `stateId` to skip already-completed setup/build steps and reuse cached build outputs after a failure or cancellation.

Failure cases: build failure, APK not found, install failure, Appium session failure, failed assertion, classified external dependency, `maxRuntimeMinutes` budget exceeded, `AbortSignal` cancellation.

### `orchestrator.run_ios_validation_loop`

Input:

```json
{
  "goal": "Validate login flow on iOS",
  "kind": "flutter",
  "workspace": "ios/Runner.xcworkspace",
  "scheme": "Runner",
  "buildSettings": {
    "ARCHS": "arm64",
    "EXCLUDED_ARCHS": ""
  },
  "simulatorDevice": "iPhone 15",
  "bundleId": "com.example.app",
  "runLint": true,
  "runUnitTests": true,
  "buildIosApp": true,
  "bootSimulator": true,
  "installApp": true,
  "launchApp": true,
  "resume": false,
  "stateId": "ios-login-smoke",
  "appiumCapabilities": {
    "platformName": "iOS",
    "appium:automationName": "XCUITest",
    "appium:deviceName": "iPhone 15",
    "appium:bundleId": "com.example.app"
  },
  "appiumSteps": [
    {
      "tool": "appium.wait_for_visible",
      "args": { "locator": { "strategy": "text", "value": "Login" } }
    }
  ],
  "expectedTexts": ["Home"],
  "approval": {
    "approved": true,
    "approvedBy": "human-or-ci",
    "reason": "Run iOS validation on simulator"
  }
}
```

Output:

```json
{
  "passed": true,
  "status": "passed",
  "iterations": [],
  "likelyRootCause": "",
  "nextSuggestedAction": "",
  "blockingExternalDependency": false,
  "stateId": "ios-login-smoke",
  "resumed": false,
  "skippedSteps": [],
  "durationMs": 12345
}
```

`buildSettings` is converted to `KEY=value` xcodebuild command-line settings. `xcodebuildArgs` can be used for additional explicit xcodebuild arguments when a host or project needs them.

Failure cases: `xcodebuild` failure, `.app` bundle not found, simulator boot/install/launch failure, Appium XCUITest session failure, failed assertion, missing Xcode/Appium/XCUITest host setup.

### `orchestrator.run_parallel_validation`

Runs 1 to 16 Android and/or iOS validation loops concurrently with a bounded worker pool (`maxConcurrency`, default `2`, clamped `1..4`). Each target executes with an isolated child `runId` (`<baseRunId>-<targetName>`) so screenshots, logs, checkpoints, and loop records never collide across parallel devices.

Input:

```json
{
  "goal": "Validate login flow across device matrix",
  "maxConcurrency": 2,
  "stopOnFirstFailure": false,
  "targets": [
    {
      "name": "pixel-7",
      "platform": "android",
      "params": {
        "serial": "emulator-5554",
        "packageName": "com.example.app",
        "expectedTexts": ["Home"]
      }
    },
    {
      "name": "iphone-15",
      "platform": "ios",
      "params": {
        "simulatorDevice": "iPhone 15",
        "bundleId": "com.example.app",
        "expectedTexts": ["Home"]
      }
    }
  ],
  "approval": {
    "approved": true,
    "approvedBy": "human-or-ci",
    "reason": "Run parallel validation matrix across Android and iOS targets"
  }
}
```

Output:

```json
{
  "goal": "Validate login flow across device matrix",
  "passed": true,
  "totalTargets": 2,
  "passedTargets": 2,
  "failedTargets": 0,
  "skippedTargets": 0,
  "maxConcurrency": 2,
  "durationMs": 18420,
  "summaryPath": ".mobiloop/orchestrator/...-parallel-validation.json",
  "results": [
    {
      "name": "pixel-7",
      "platform": "android",
      "runId": "parallel-...-pixel-7",
      "artifactRoot": ".mobiloop/runs/parallel-...-pixel-7",
      "status": "passed",
      "passed": true,
      "durationMs": 9200
    }
  ]
}
```

Set `stopOnFirstFailure: true` to skip remaining unstarted targets (`status: "skipped"`) once any target fails. Caller `AbortSignal` cancellations also skip unstarted targets cleanly and emit per-target progress notifications.
