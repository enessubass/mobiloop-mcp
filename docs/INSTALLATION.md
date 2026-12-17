# Installation And First Use

MobiLoop runs locally. No marketplace account, model API key, or hosted MobiLoop service is required. Your AI client supplies the reasoning. Android SDK, Xcode, framework SDKs, Appium, and drivers remain host prerequisites; MobiLoop does not bundle a universal emulator.

## Quick Start From npm (Recommended)

Use Node.js 20 or later. Run the MCP server directly with `npx` (published with SLSA `--provenance`):

```json
{
  "mcpServers": {
    "mobiloop": {
      "command": "npx",
      "args": ["-y", "mobiloop-mcp"],
      "env": {
        "MOBILOOP_WORKSPACE_ROOT": "/absolute/path/to/mobile-app"
      }
    }
  }
}
```

Or install globally (`npm install -g mobiloop-mcp`) or invoke the CLI via `npx`:

```bash
npx -y --package=mobiloop-mcp mobiloop setup --workspace /absolute/path/to/mobile-app --client codex --yes
npx -y --package=mobiloop-mcp mobiloop doctor --workspace /absolute/path/to/mobile-app --target android
```

## Install A Stable Source Checkout

Use Node.js 20 or later and Git. Keep the checkout at a stable path: generated MCP configurations point to its built server and the Node executable used by setup.

```bash
git clone https://github.com/enessubass/mobiloop-mcp.git
cd mobiloop-mcp
npm ci
npm run build
```

Both npm (`mobiloop-mcp`) and GHCR (`ghcr.io/enessubass/mobiloop-mcp`) releases are published alongside GitHub Release package/skill archives. Host execution (via `npx`/npm or a source checkout) is recommended for host-side mobile builds and real/emulated devices. Docker needs deliberate access to host SDKs/Appium; installing a container does not install them.

## One Setup Command

From the MobiLoop checkout, select the existing mobile project:

```bash
node dist/src/cli.js setup --workspace /absolute/path/to/mobile-app --client codex --yes
```

PowerShell supports the same arguments with quoted Windows paths:

```powershell
node .\dist\src\cli.js setup --workspace "C:\Projects\My Mobile App" --client vscode --yes
```

In an interactive terminal, `node dist/src/cli.js setup` asks for project, client, and confirmation. Non-interactive invocations require `--workspace`, `--client`, and `--yes`, or `--dry-run`.

| Client          | Project MCP configuration     | Skill directory                     |
| --------------- | ----------------------------- | ----------------------------------- |
| Codex           | `.codex/config.toml`          | `.agents/skills/mobiloop-mobile-qa` |
| Claude Code     | `.mcp.json`                   | `.claude/skills/mobiloop-mobile-qa` |
| Cursor          | `.cursor/mcp.json`            | `.agents/skills/mobiloop-mobile-qa` |
| VS Code/Copilot | portable `.mcp.json`          | `.agents/skills/mobiloop-mobile-qa` |
| Generic         | `.mobiloop/mcp.json` fragment | `.agents/skills/mobiloop-mobile-qa` |

For `generic`, import the fragment into your client's supported location; automatic discovery is not assumed. Client format support does not prove every model/client follows the skill correctly.

Setup keeps secure mode and captures only toolchain variables: `PATH`, `JAVA_HOME`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`, `DEVELOPER_DIR`, `APPIUM_HOME`. It copies no API keys or account tokens. Review machine-specific paths before sharing configuration. Default setup does not install SDKs/drivers. Setup never changes global client settings, starts servers, modifies app source/data, or authorizes future tool actions.

Reload the agent and review its MCP trust prompt. Confirm `policy.list_tools` and `build.detect_project` are callable. Codex setup writes `tool_timeout_sec = 1800` so first mobile builds and driver startup are not cut off by its default 60-second tool deadline; this is a per-call ceiling, not extra consent or a reset of the skill's shared run budget. See the [official OpenAI MCP configuration](https://learn.chatgpt.com/docs/extend/mcp). Other clients retain their own timeout settings; adjust them for long builds separately from MobiLoop command limits.

## Preview, Existing Settings, And Upgrades

```bash
node dist/src/cli.js setup --workspace /absolute/path/to/mobile-app --client cursor --dry-run
```

Setup parses and preserves unrelated servers/settings. New TOML sections are appended without removing comments. The same setup is idempotent. Invalid JSON/TOML, symbolic-link destinations, and conflicting MobiLoop entries/customized skills stop before writes. JSON client files must be strict JSON; JSONC requires manual review instead of silent comment removal.

After reviewing a conflict, use `--replace --yes` to intentionally update the MobiLoop entry or bundled skill. Exact original files are backed up under `.mobiloop/setup-backups/`; setup adds `.mobiloop/` to `.gitignore` if missing. Backups can contain credentials from existing configuration: keep them private. Other servers remain intact. Replacing a Codex entry may reserialize TOML comments, with the original retained in its backup. Extra skill files are not deleted.

## Optional Private Toolchain Preparation

The default remains read-only for prerequisites. Opt in explicitly, with a specific platform:

```bash
node dist/src/cli.js bootstrap --target android --dry-run
node dist/src/cli.js setup --workspace /absolute/path/to/mobile-app --client codex --install-missing --target android --yes
```

`bootstrap --target android|ios --yes` prepares tools without editing any project. `setup --install-missing` also writes client configuration/skill, but only if required preparation succeeds. Both support `--tools-dir /absolute/path/to/new-private-cache` and `--dry-run`; previews do not create files or download anything. Use the same cache path for subsequent setup/doctor commands.

The default cache is `~/.mobiloop/toolchains`. Existing SDKs and Appium homes are not upgraded or given additional drivers. If the required Appium driver is missing, a separate Appium 3.6.0 and UiAutomator2 7.2.2 (Android) or XCUITest 11.4.0 (iOS) are installed with private npm configuration/cache/home and `APPIUM_HOME`. Package lifecycle scripts are disabled. Downloads still depend on Google/npm availability and their packages; this is not an offline toolchain bundle.

Android searches the configured SDK, the conventional Android Studio SDK directory, then `PATH`. Working adb/emulator tools are reused without modifying their SDK packages. If missing, preparation can download Google's command-line tools, verify a pinned SHA-256, and install private platform-tools, emulator, API 35 and build-tools 35.0.0. New SDK installation requires a working JDK 21+ and **separate license consent**, after reviewing the [Android SDK terms](https://developer.android.com/studio/terms):

```bash
node dist/src/cli.js setup --workspace /absolute/path/to/mobile-app --client codex --install-missing --target android --accept-android-licenses --yes
```

`--yes` alone never accepts Android licenses. A working JDK 17+ is required when reusing SDK tools; the app may require another JDK/API/build-tools version. Framework SDKs (Flutter/React Native), project dependencies, system images and AVDs are not installed. No emulator/device is created, booted, reset, or erased. Verified automatic SDK downloads cover macOS arm64/x64, Linux x64, Windows x64; unsupported combinations need manual setup. Appium preparation requires Node 20.19+, 22.12+, or 24+, with npm; it never upgrades Node/Java.

For iOS, use `--target ios` on macOS. MobiLoop detects full Xcode and can set process-local `DEVELOPER_DIR` for the generated configuration. Full Xcode installation, Apple sign-in, first-launch/license acceptance and simulator runtime downloads remain manual. It never runs `sudo`, `brew`, global npm installation, `xcode-select --switch`, or shell startup edits.

Installation directories have stable, unique paths. Only a successful verified preparation atomically activates the target profile; a failed independent step rolls back newly created installations, leaves the prior profile intact, and returns nonzero with component results. Existing project configuration is not rewritten on preparation failure. Run normal setup without `--install-missing` to configure MobiLoop even while prerequisites remain incomplete. Existing entries that would change still require reviewed `--replace --yes` and retain exact backups.

After setup, reload the agent. To diagnose the same private toolchain from a terminal:

```bash
node dist/src/cli.js doctor --workspace /absolute/path/to/mobile-app --target android --managed-tools
# Add --tools-dir if a custom cache was used.
```

Managed profiles are loaded only with explicit opt-in; doctor never installs or starts anything. Bootstrap's `ready` means tool checks passed, not successful app builds, simulator runtimes, active devices or Appium sessions. Existing SDKs reused by bootstrap can still need project-specific packages, which doctor does not install.

Cache protections reject unowned nonempty directories, symlink redirects and concurrent installation. Do not point `--tools-dir` at an existing SDK, project checkout or shared writable directory. A hard kill/power loss can leave an unreferenced install and `.install-lock`: after verifying no bootstrap process remains, inspect/remove only that lock, then retry. Previous activated installs are intentionally retained because other client configurations may reference them; remove only known-unused private installation directories after checking those references. No destructive automatic cache cleanup is performed.

## Diagnose Prerequisites

```bash
node dist/src/cli.js doctor --workspace /absolute/path/to/mobile-app --target android
node dist/src/cli.js doctor --workspace /absolute/path/to/mobile-app --target ios --json
```

Targets: `android`, `ios`, `flutter`, `react-native`, `ci`, `all`. `all` checks every toolchain; choose a specific target if the machine does not need iOS/Flutter. Doctor returns nonzero for required failures and supplies repair guidance without mutating the host. Explicit device selection and an Appium session are still necessary to establish device/driver readiness.

Android: set `ANDROID_HOME`/`ANDROID_SDK_ROOT`, expose SDK `platform-tools` and `emulator` on `PATH`, use the project's supported JDK, and confirm `adb devices -l`. Android Studio's JBR can supply Java without a global installation. A Genymotion window alone does not prove responsive ADB/screen access.

iOS: use macOS, full Xcode and a simulator runtime. Set process-local `DEVELOPER_DIR` if Command Line Tools are globally selected. Configure the same environment for the GUI agent and Appium, not just a terminal they do not inherit.

Appium: use compatible UiAutomator2/XCUITest drivers and loopback, default `http://127.0.0.1:4723`. Use `--appium-url http://127.0.0.1:4725` in setup for another local port. Downloads require network access and authorization; existing tooling does not require a MobiLoop cloud service.

Continue with the [Flutter quickstart](QUICKSTART_FLUTTER.md), [skill workflow](SKILLS.md), and [test strategy](TEST_STRATEGY.md).

## Validation

`npm test` covers preservation, backups, idempotency, previews, unsafe destinations, missing-tool diagnostics, and generated-config MCP startup. Bootstrap tests additionally inject npm, driver, SDK and partial-download failures, verify profile/config preservation and owned process-tree timeout cleanup, and reject checksum/ZIP traversal/symlink/duplicate attacks. `npm run test:install` packs and installs the built project in a clean temporary directory with spaces, then runs setup, doctor, MCP discovery, and approval checks from that installed copy. It uses no global installation and removes its temporary workspace.

`npm run test:bootstrap -- --yes` is an explicit network smoke test, not part of `npm test`. It needs an existing working Android SDK/JDK, installs private Appium/UiAutomator2, starts its own loopback server on an unused port, verifies idempotent setup and unchanged existing SDK/Appium metadata, then cleans up its own server/files. It does not accept SDK licenses or claim device readiness.

On macOS, `npm run test:bootstrap -- --target ios --yes` repeats that smoke test with full Xcode and a private XCUITest driver, without starting a simulator.

Formats were checked against official [Codex MCP](https://developers.openai.com/codex/mcp/), [Codex skills](https://developers.openai.com/codex/skills/), [Claude MCP](https://code.claude.com/docs/en/mcp), [Cursor MCP](https://cursor.com/docs/context/mcp), [Cursor skills](https://cursor.com/docs/skills), and [VS Code MCP](https://code.visualstudio.com/docs/agent-customization/mcp-servers) documentation. Client trust and approvals remain enabled.
