# Changelog

## [0.2.0] - 2026-12-14

### Highlights & Verification

- Expanded the guarded MCP surface from 83 to **122 tools**, backed by 302 automated tests (0 production or dev dependency vulnerabilities via `npm audit`), clean `.tgz` installation verification, Linux Docker container verification, live private Android/iOS bootstrap smoke tests, and live physical Android (Samsung Galaxy A71, Android 13) native Kotlin + Flutter E2E validation.
- Fixed `flow.replay_to_checkpoint` to support `appium.hide_keyboard`, hardened physical Android `adb shell` deep-link quoting (`&`/`#`) and identifier validation, and aligned CLI/`policy.list_tools` with `MOBILOOP_TOOL_PROFILE` and `MOBILOOP_EXECUTION_MODE`.
- Cleaned up CI workflows by removing the failing daily self-hosted cron schedule on `android-fixture-e2e.yml`, SHA-pinning its actions, and adding GitHub issue/PR templates.

### Hardening & Bootstrap

- Added explicit `bootstrap` and `setup --install-missing` prerequisite preparation with private Appium/driver and Android SDK installations, version/checksum pins, separate Android license consent, corporate proxy/CA env preservation, atomic managed profiles, safe rollback, and installer process-tree timeout cleanup.
- Hardened security boundaries with `rg --` argument safety, symlink-patch rejection, case-insensitive `forbiddenPathGlobs`, dangling symlink canonicalization, `redirect: "error"` SSRF protection, SQLite dot-command/multi-statement guards, `ios.build_app` approval policy, HMAC-SHA256 approval signatures (`MOBILOOP_APPROVAL_SECRET`), and broader secret/CLI redaction.
- Upgraded MCP protocol support with tool annotations (`readOnlyHint`, `destructiveHint`, `openWorldHint`), `MOBILOOP_TOOL_PROFILE` filtering (`all|qa|android|ios|security|minimal`), `executionMode` (`interactive|ci`), MCP Resources (`mobiloop://artifacts/...`), curated MCP Prompts, `notifications/progress`, `AbortSignal` cancellation, and VS Code/Windsurf/Antigravity setup presets.

### Wave 2 — Real-World Mobile Automation, AppSec & Reporting

- Expanded Appium, Android, iOS, and build tooling with WebView context discovery/switching, native alert handling, directional `scroll_until_visible`, `long_press`, `app_lifecycle`, `.mp4` screen recording, opt-in `includeImage` MCP `ImageContent`, physical iOS device support (`xcrun devicectl`), Android `build_aab`, `build_flutter_ios_simulator`, monorepo `projectDir`, and flavor discovery.
- Added OWASP MASVS/CWE mapping, lockfile dependency auditing (`security.scan_dependencies`), bounded APK/AAB/IPA inspection (`security.inspect_binary`), SARIF 2.1.0 export (`security.export_sarif`), masked visual diffs (`ignoreRegions`), Android `dumpsys` performance metrics (`verify.collect_performance_metrics`), structured API/GraphQL assertions, JUnit XML (`loop.export_junit`), and standalone HTML reports (`loop.export_html`).
- Added diff-based selective test targeting (`flow.select_scenarios_for_diff`), weighted noise-filtered checkpoints, multi-step `actionsToNext`, fallback-locator self-healing replay, and stateful resumable (`resume: true`) Android/iOS orchestrators.

### Wave 3 — Network Capture, Runtime AppSec, Streamable HTTP & Parallel Orchestration

- Added loopback allowlisted HTTP traffic capture (`verify.start_network_capture`, `verify.stop_network_capture`, `verify.assert_captured_requests`) with secret redaction and redirect passthrough.
- Added read-only Android runtime security posture auditing (`security.check_runtime_android`).
- Added Streamable HTTP MCP transport (`mobiloop serve-http`) with loopback defaults, Bearer token authentication, Origin validation, and `/health` endpoint.
- Added bounded concurrent multi-device orchestration (`orchestrator.run_parallel_validation`) with isolated per-target `runId` artifact roots and flake analytics.

### Wave 4 — Hot-Reload Inner Loops, AST Source-Flow, Native Elicitation & npm Provenance

- Added local Flutter and React Native Metro hot-reload dev-session tools (`build.start_dev_session`, `build.hot_reload`, `build.stop_dev_session`) with explicit tool policies (`allowedInCi: false`) and `qa`/`android`/`ios` profile support, bringing the public tool surface to 122 tools.
- Upgraded `flow.analyze_from_code` with syntax-aware AST + i18n source-flow analysis across TypeScript/JavaScript, Dart, Kotlin, and Swift.
- Added native MCP elicitation (`elicitation/create`) human approval support for interactive MCP clients alongside explicit approval payloads and HMAC signatures.
- Added a least-privilege npm publish workflow (`.github/workflows/publish-npm.yml`) with OIDC `--provenance` attestations, dry-run default on `workflow_dispatch`, version-tag verification, and full verification gates.

## 0.1.0-alpha.15 - 2026-10-15

- Added project-local `mobiloop setup` for Codex, Claude Code, Cursor, VS Code/Copilot, and generic MCP configurations, with bundled skill installation, previews, backups, conflict/symlink guards, and idempotency.
- Added a read-only `mobiloop doctor` with actionable missing-tool diagnostics and a portable `call --file` input option.
- Configured a bounded 30-minute Codex tool deadline for first mobile builds without changing approvals or shared run budgets; other client schemas remain unchanged.
- Fixed Windows command-shim execution using cross-spawn, removed shell-dependent test globs and package-check environment assignments, and added cross-platform package/first-use CI.
- Added opt-in Ubuntu/Windows hosted Android emulator E2E and React Native fixture scenario execution; physical-device validation remains outside this release scope.
- Made login examples preserve app data and carry actual authorization context, and replaced the incomplete Flutter quickstart with a complete first-use guide.
- Replaced the deprecated Appium session-health metadata probe with an active page-source check.
- Added explicit verified keyboard dismissal and made observation readiness timeouts fail instead of silently continuing dependent actions.
- Isolated hosted AVD state, bounded individual test-file lifetimes, and fixed Windows MCP teardown order and fixture Git line endings.
- Moved the blocking container vulnerability scan before GHCR publication and push the scanned local image without rebuilding it.
- Pinned the container's npm CLI to 12.2.0 and patched its bundled brace-expansion/undici dependencies to compatible fixed versions while preserving mobile-project npm commands.
- Added the MIT-licensed `mobiloop-mobile-qa` agent skill, installation guidance, and npm/Docker packaging without a marketplace dependency.
- Made Android and iOS orchestrators reject failed Appium assertions and visibility waits instead of reporting a successful validation.
- Preserved Android setup failures as structured iteration reports and numeric HTTP assertion failures as failed checks.
- Honored disabled Android evidence collection on failure paths.
- Kept Appium step arguments immutable so retries use the newly created session instead of a stale session ID.
- Supported Android input hints in semantic text locators, tap matching, and accessibility summaries, including Flutter text fields without text/content descriptions.
- Focused inputs and reacquired their elements after focus/clear changes so Flutter Android text entry and iOS secure-field replacements work in direct tools, scripted flows, and replay; stale entry references get at most one recovery attempt.
- Stopped treating caught Java exceptions and runtime diagnostics as crashes, retained explicit fatal/ANR detection beyond the displayed finding limit, and selected a blocking error rather than an earlier warning as the likely cause.
- Excluded standard plist DTD and Android namespace declarations from cleartext-transport signals without ignoring HTTP application values or changing evidence line numbers.
- Excluded XML license comments and properties documentation lines from transport signals while retaining executable/configured HTTP values and the Android debug cleartext finding.
- Added real MCP stdio coverage for approval enforcement, guarded patching, security retests, reporting, missing tools, and workspace/endpoint restrictions, plus Appium failure and cleanup regression tests.
- Updated the MCP SDK minimum and locked SDK/proxy-addr versions to address newly reported dependency advisories.

## 0.1.0-alpha.14 - 2026-09-23

- Kept structured MCP JSON responses valid while redacting nested XML, source, and log values.
- Limited accessibility-label findings to interactive or input-like nodes, excluding enabled layout containers that caused false positives.
- Revalidated the MCP stdio workflow against a live Genymotion Android device and installed MiniTakip application without entering data, creating records, clearing data, or retaining an Appium session.

## 0.1.0-alpha.13 - 2026-09-23

- Replaced the generic hero phone screenshot with a custom MobiLoop validation-console visual built around the included MiniTask fixture.
- Added a reusable MobiLoop loop-and-verification logo mark for the site header and browser icon.
- Extended static-site validation so the branded visual and logo must remain present in a release.

## 0.1.0-alpha.12 - 2026-09-23

- Rebuilt the public documentation site around a real device validation run, release command, security boundaries, and operating reference.
- Read the MCP server version from the packaged `package.json` and added a regression test so initialize responses cannot drift from release metadata.

## 0.1.0-alpha.11 - 2026-09-23

- Shortened the MCP Registry description to satisfy its 100-character validation limit after the otherwise successful alpha.10 GHCR publication.
- Published the registry-compatible immutable follow-up release without rewriting the alpha.10 tag.

## 0.1.0-alpha.10 - 2026-09-23

- Added secure-by-default execution: project-local config is ignored unless a host explicitly selects trusted mode, approvals and redaction are mandatory in secure mode, and Appium endpoints are host-controlled.
- Closed symbolic-link workspace escapes and introduced structured JSON artifact redaction that preserves valid report files.
- Added the dependency-free `security.*` MCP server for deterministic mobile source/configuration signals, generated security test plans, post-fix scan comparison, and release gates.
- Hardened Docker and Compose defaults with a non-root runtime, read-only security service, dropped capabilities, no-new-privileges, and an isolated trusted-worktree profile.
- Pinned release workflow actions, reduced OIDC to the registry publishing job, made Trivy blocking for HIGH/CRITICAL findings, and verified the MCP publisher archive by SHA-256.
- Updated locked dependencies to remove all current npm audit findings and added an indexable GitHub Pages documentation site with sitemap, robots, metadata, and real Appium evidence.
- Fixed read-only Docker security scans so artifacts write to a dedicated host-controlled tmpfs mount without requiring a project-local `.mobiloop` directory.
- Fixed direct W3C `alwaysMatch` and `firstMatch` Appium capabilities, verified against an installed MiniTakip app on a Genymotion Galaxy S24 with Appium 3 and UiAutomator2.
- Added a static-site validation command, GitHub Pages deployment workflow, release documentation, and current metadata for the public documentation site.

## 0.1.0-alpha.9

- Added `buildSettings` and `xcodebuildArgs` pass-through support for `ios.build_app` and `orchestrator.run_ios_validation_loop`.
- Made iOS setup/build failures return structured orchestrator results instead of uncaught tool errors.
- Persisted failed iOS xcodebuild output to build artifacts before returning the classified setup failure.
- Changed command output limiting to keep the tail of long outputs, preserving the actual build failure lines for large Xcode/Gradle logs.
- Documented Apple Silicon simulator build settings for Flutter iOS validation loops.

## 0.1.0-alpha.8

- Added `orchestrator.run_ios_validation_loop` for iOS simulator build-install-launch-Appium validation loops.
- Updated `ios.build_app` to discover generated `.app` bundles under DerivedData and prioritize the scheme app over test runner apps.
- Added Flutter Android/iOS quickstart documentation and a Flutter iOS validation-loop example payload.
- Added mock Appium integration coverage for the iOS orchestrator path.

## 0.1.0-alpha.7

- Merged GitHub Actions major-version updates for `actions/checkout`, `actions/setup-node`, and `actions/upload-artifact`.
- Resolved the release workflow Node.js 20 action deprecation warning by moving to newer action majors.
- Accepted GitHub-hosted CI/CodeQL validation for the action update while the Android self-hosted runner remains unavailable.

## 0.1.0-alpha.6

- Added a source-only React Native login fixture with `testID`, `accessibilityLabel`, placeholder, and visible-text locator examples.
- Added React Native source-flow analysis coverage for screen, route, transition, and visible-text detection.
- Merged the Docker runtime update to `node:26-bookworm-slim` after local Docker smoke validation and main CI/CodeQL passed.
- Kept the GitHub Actions major-version bump open pending self-hosted Android runner validation.

## 0.1.0-alpha.5

- Added a real Genymotion/Appium run artifact for the native Android Kotlin login fixture.
- Fixed native fixture JVM target configuration so it builds under Android Studio JBR/JDK 21 hosts.
- Kept renderer-only logcat warnings non-blocking in log classification while preserving the warning findings.
- Added Dependabot and CodeQL workflows for dependency and static security scanning.
- Merged the npm development dependency update group after CI and CodeQL passed.
- Left the Docker Node 26 runtime bump and GitHub Actions major-version bump open pending explicit runtime/self-hosted runner validation.

## 0.1.0-alpha.4

Release pipeline correction.

- Disabled automatic SBOM release-asset uploads in the GHCR workflow; the SBOM is still uploaded as a workflow artifact.
- Re-published the alpha line so GHCR image publish, SBOM artifact upload, and Trivy scan can complete from the corrected workflow.

## 0.1.0-alpha.3

Alpha fixture and artifact layout release.

- Added a native Android Kotlin login fixture with stable resource ids, accessibility labels, and validation/home screens.
- Added run-scoped artifact roots through `runId` and `MOBILOOP_RUN_ID`, writing evidence under `.mobiloop/runs/<runId>`.
- Updated artifact readers, manifests, reports, build log collection, env preflight, and flow memory to use the same run-scoped root.
- Added artifact pathing tests for legacy and run-scoped layouts.
- Improved static source-flow detection for native Android projects without an `android/` wrapper directory.
- Added native Android fixture packaging entries for npm/GHCR distribution.
- Sanitized GitHub step summaries and PR comment bodies when redaction is enabled.
- Clarified documentation for run-scoped artifacts and current fixture coverage.

## 0.1.0-alpha.2

Follow-up alpha hardening release.

- Fixed native Appium locator translation so `android uiautomator` and `ios predicate string` inputs are sent to WebDriver as `-android uiautomator` and `-ios predicate string`.
- Added regression coverage for native mobile locator strategy mapping.
- Narrowed JWT redaction to avoid masking normal hostnames, package names, class names, and localhost URLs in evidence.
- Narrowed phone redaction to avoid masking logcat timestamps while still redacting labeled phone values.
- Added sanitized real-run Android evidence for the Flutter login fixture under `examples/artifacts/real-runs/flutter-login-android`.
- Fixed the Flutter login fixture widget test import for `ValueKey`.
- Tightened npm and Docker package contents so generated Flutter `.dart_tool`, `build`, and `pubspec.lock` outputs are excluded while example evidence logs remain included.
- Added the Firestore permission sample log artifact referenced by the examples documentation.

## 0.1.0-alpha.1

Initial alpha release.

- Added deterministic self-hosted Android fixture E2E readiness with optional AVD boot, device listing, nightly schedule, and PR label gate.
- Added GHCR SBOM artifact generation and non-blocking Trivy image scan during image publishing.
- Added policy hint tags to MCP/CLI tool descriptions for clients that do not call `policy.list_tools`.
- Added CLI fallback wrapper (`mobiloop call`, `mobiloop list-tools`, `mobiloop generate-scenarios`).
- Added generated E2E scenario candidates and high-level flow script execution.
- Improved Appium exact-first text tapping, Flutter-friendly text input modes, readiness waits, and clicked-target reporting.
- Added Appium server bootstrap helper, session health assertion, common evidence schema, and logcat root-cause classification.
- Added machine-readable tool policy metadata, config schema, CLI policy listing, lint/format checks, and expanded production documentation.
- Added server-side approval enforcement, `policy.list_tools`, runtime config schema validation, and default redaction for text artifacts, command output, and MCP/CLI text responses.
- Added mock Appium integration tests for Appium client, flow script execution, and Android orchestrator happy path.
- Added a self-hosted Android fixture E2E workflow for the Flutter login demo.
- Added sample artifacts and a minimal Flutter login fixture for local MobiLoop trials.
- Made Java preflight context-aware so Flutter target checks warn instead of blocking solely on a missing global `java`.
- Branded the project as MobiLoop MCP with `mobiloop-*` binaries, `MOBILOOP_*` env vars, and `.mobiloop` artifacts.
- Added GitHub Actions CI and GHCR image publishing workflow.
- Added guarded MCP tools for code, environment, build, Android device, iOS simulator, Appium, verification, flow memory, loop reporting, CI, and orchestration.
- Added source-flow analysis for Flutter, React Native, Android, and iOS codebases.
- Added runtime checkpoint memory and replay-to-checkpoint support for repeated mobile test setup flows.
- Added Docker packaging for the MCP runtime.
- Added examples for Android validation loops, flow-memory replay, and GitHub Actions/self-hosted runner setup.
- Added tests for path safety, patch parsing, API allowlisting, config safety, and flow replay planning.
