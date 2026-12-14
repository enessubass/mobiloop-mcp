# Physical Android Validation (Samsung Galaxy A71) - 2026-12-14

Scope: live physical-device verification of MobiLoop `0.2.0` against a USB-connected **Samsung Galaxy A71 (`SM_A715F`, serial `RZ8R20Q28ZB`, Android 13 / API 33)** on macOS arm64 (Node `v25.8.0`). Only isolated demo fixtures (`com.example.mobiloopnative` and `com.example.mobiloop_flutter_login_demo`) were installed and tested; both demo APKs and temporary `adb reverse` rules were cleanly removed after each run.

## Summary

| Suite                                                     | Result | Verified Evidence                                                                                                                                      |
| --------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Native Android Kotlin demo (`com.example.mobiloopnative`) | Passed | APK binary inspection (`16` entries, signed), install/launch/stop/clear/uninstall, `includeImage` PNG (`64,116` b64 bytes), `&`/`#` deep link          |
| Live Android 13 Runtime AppSec + SARIF 2.1.0              | Passed | Detected `MOBILOOP-RUNTIME-DEBUGGABLE` (critical) and `MOBILOOP-RUNTIME-MISSING-FLAG-SECURE` (low); exported valid 2-result `.sarif`                   |
| Live Android 13 Performance & Crash Buffer                | Passed | Parsed Samsung OneUI `dumpsys meminfo`/`gfxinfo`: `49.64 MB` (`50,834 KB` PSS), Java/Native heap, `p50-p99`; `-b crash` logcat clean                   |
| `adb reverse` + Loopback Network Capture Proxy            | Passed | Forwarded `tcp:18765` → loopback capture proxy, asserted live HTTP exchange, verified `Bearer` token redaction, persisted network JSON                 |
| Native Kotlin Live Appium 3.6.0 + UiAutomator2 UI E2E     | Passed | `1080x2400` window, `NATIVE_APP` context, inline `ImageContent`, invalid/valid login (`tap_by_text` `604 ms`), XML tag guard, `502,899` B `.mp4` video |
| Flutter Demo AST + Diff Select + Android Orchestrator     | Passed | `parserMode: "ast"`, `flow.select_scenarios_for_diff`, full `orchestrator.run_android_validation_loop` (`Ana Sayfa`, `Hoş geldiniz`)                   |
| Flutter Demo `flow.run_script` + Self-Healing Replay      | Passed | 8-step DSL (with `optional: true`), `app_lifecycle`, closed-loop self-healing (`nonexistent-broken-a11y-id` → `text:"Giriş Yap"`, `similarity: 1.0`)   |

## Bug Caught And Fixed During Hardware Run

- `flow.replay_to_checkpoint` did not handle `appium.hide_keyboard` in `executeReplayAction`, blocking multi-step form replays on real devices where the soft keyboard obscures the submit button. Added `appium.hide_keyboard` (`hide_keyboard`/`hideKeyboard` aliases) to `src/tools/flow.ts` with a regression test in `test/integration/flow-script.mock.test.ts`, then re-verified end-to-end on the physical Galaxy A71.

## Boundaries

- Physical iPhone `install`/`launch` was not executed live (no physical iPhone attached); `ios.list_physical_devices` (`xcrun devicectl`) returned `available: true` on the macOS host and iOS private bootstrap (`appium@3.6.0`, `xcuitest@11.4.0`) passed live.
- Raw evidence artifacts under `.mobiloop/runs/physical-a71-*` remain local and gitignored.
