# Limitations

- Hosted CI validates the package and unit/integration suites, not a live Android emulator or iOS Simulator/device loop.
- Real Android E2E requires a self-hosted runner or local machine with Android SDK (`adb`, `emulator`) and Appium.
- iOS Simulator and physical-device automation (`xcrun simctl`, `xcrun devicectl`, `xcodebuild`) require macOS with Xcode. Physical iOS devices additionally require Apple signing/provisioning, trusted pairing, and Developer Mode on the host.
- Android and iOS validation orchestrators (including parallel multi-device execution) exist, but broad real-device matrix coverage across frameworks and OS versions still requires dedicated E2E runs.
- Source-driven scenario generation uses TypeScript/Dart/Swift/Kotlin AST analysis and i18n string extraction, but remains a starting point that should be executed and refined against live app evidence.
- Flow memory can misidentify screens if checkpoints are weak or predominantly dynamic.
- Loopback HTTP network capture (`verify.start_network_capture`) intercepts traffic routed to an allowlisted origin, but does not perform TLS MITM decryption or bypass certificate pinning on production HTTPS traffic.
- Text artifact, captured network header/body, and MCP/CLI text response redaction exists, but screenshot/video OCR redaction and project-specific secret patterns still require host-side controls.
- Tool policy metadata, `executionMode` (`interactive` / `ci`) gates, native MCP elicitation, and HMAC-SHA256 signed approvals (`MOBILOOP_APPROVAL_SECRET`) are enforced server-side, but interactive approval UX still depends on MCP client elicitation support (and signed-approval mode intentionally disables unsigned elicitation).
- Validation orchestrators validate and classify failures; autonomous patch-and-retest remains an agent-layer workflow guarded by approval and review.
- The mobile QA skill provides agent instructions. Following its budgets and reporting rules depends on the client/model; the server continues to enforce its own tool policies and guards.
