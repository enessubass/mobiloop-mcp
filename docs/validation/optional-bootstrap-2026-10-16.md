# Optional Toolchain Bootstrap Validation

Scope: local `codex/optional-toolchain-bootstrap`, based on alpha.15. This is an unreleased change, not evidence of a new published package or passing hosted CI run.

## Environment And Results

- macOS arm64, Node v25.8.0, existing Android Studio SDK/JBR 21 and full Xcode 26.2.
- `npm test`: 156 tests, 155 passed, one Windows-only existing batch test skipped on macOS; zero failures. New Windows installer command/environment behavior is covered with injected commands, not a real Windows installation.
- `npm run test:bootstrap -- --target android --yes`: real, fresh private Appium 3.6.0 and UiAutomator2 7.2.2 installation passed. Its own loopback server became ready; setup was idempotent.
- `npm run test:bootstrap -- --target ios --yes`: real, fresh private Appium 3.6.0 and XCUITest 11.4.0 installation passed against existing full Xcode; its own loopback server became ready; setup was idempotent.
- Both smoke tests used temporary tool/workspace directories containing spaces and verified unchanged existing Android SDK `packages.xml` and Appium extension manifest fingerprints. Their own server processes and temporary directories were removed afterwards.
- `npm run test:install`: packed application installed in a clean temporary directory; 83 MCP tools were discoverable, approval denial held, project setup was idempotent, and CI-target doctor passed. An initial sandboxed attempt failed DNS lookup; the network-authorized retry passed.
- Build/typecheck, lint, formatting, static site metadata and dependency audit passed. Runtime dependency audit reported zero known vulnerabilities at validation time, not a guarantee of vulnerability-free dependencies.

## Failure And Safety Coverage

Deterministic tests cover npm install, driver install, SDK package installation and partial-download failures, all-or-nothing activation, old profile/config/skill/ignore preservation, owned staging cleanup, reuse, missing license consent, unsupported OS/architecture/Node, invalid environment paths, cache ownership/symlinks/locks, Windows command suffixes/Path casing, bounded command output, process-tree timeouts and cancellation that stops subsequent installation.

Archive tests reject checksum mismatch, traversal, absolute/drive paths, symlink entries, reserved Windows filenames, case-insensitive duplicates and overwrites. Google download URLs, byte/entry limits, private installer homes, empty separate npm user/global config files, registry selection and disabled lifecycle scripts are enforced in code.

The first real Appium install exposed npm rejecting a shared user/global config file. Separate private config files fixed it, with a regression assertion and subsequent passing real installs.

## Deliberate Limits

No physical device, simulator boot, app install, app-data mutation, Xcode installation/global selection change or Android license acceptance occurred in this validation. UI sessions/app scenarios were not rerun for this CLI-only change. Existing Android tools were reused; a complete fresh Google SDK download/license/package-install sequence was covered by failure-injected tests, not executed against Google's servers. SDK archive/version pins were taken from the official Android download page. New SDK installation still requires explicit license consent and a working JDK 21+.

Bootstrap readiness is tool-level only. Working Appium version/driver discovery or `/status` does not prove platform driver session readiness, app build compatibility, security completeness, simulator image availability or all target applications working. Java, Xcode, framework SDKs, emulator images and project-specific SDK/JDK requirements remain separate. Linux and Windows live installation/hosted matrix verification remain outside this local validation.
