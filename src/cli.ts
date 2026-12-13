#!/usr/bin/env node
import fs from "node:fs/promises";
import { loadConfig } from "./config.js";
import { allTools } from "./tools/index.js";
import { enforceToolApproval, stripApproval } from "./utils/approval.js";
import { redactText, redactToolResponse } from "./utils/redaction.js";
import { enforceToolSecurityPolicy } from "./utils/security-policy.js";
import {
  describeToolWithPolicy,
  enforceExecutionModePolicy,
  filterToolsByProfile
} from "./utils/tool-policy.js";
import { runSetup } from "./setup.js";
import { runDoctor } from "./doctor.js";
import { runBootstrap } from "./bootstrap.js";
import { startHttpMcpServer } from "./http-server.js";
import { PACKAGE_VERSION } from "./version.js";

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ["help", "--help", "-h"].includes(command)) {
    printHelp();
    return;
  }
  if (["--version", "-v"].includes(command)) {
    console.log(PACKAGE_VERSION);
    return;
  }
  if (["setup", "doctor", "bootstrap", "serve-http"].includes(command) && args.includes("--help"))
    return printHelp();
  if (command === "setup") return runSetup(args);
  if (command === "doctor") return runDoctor(args);
  if (command === "bootstrap") return runBootstrap(args);
  if (command === "serve-http") return runServeHttp(args);

  if (command === "list-tools") {
    const config = await loadConfig();
    const tools = filterToolsByProfile(allTools(config.toolPolicies), config.toolProfile ?? "all");
    if (args.includes("--json")) {
      console.log(
        JSON.stringify(
          tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            policy: tool.policy
          })),
          null,
          2
        )
      );
      return;
    }
    for (const tool of tools) {
      console.log(`${tool.name}\t${describeToolWithPolicy(tool)}`);
    }
    return;
  }

  if (command === "call") {
    const [toolName, rawJson = "{}", inputPath] = args;
    if (!toolName) throw new Error("Usage: mobiloop call <tool.name> '<json-args>'");
    const config = await loadConfig();
    const tool = filterToolsByProfile(
      allTools(config.toolPolicies),
      config.toolProfile ?? "all"
    ).find((entry) => entry.name === toolName);
    if (!tool) throw new Error(`Unknown tool: ${toolName}`);
    if (rawJson === "--file" && !inputPath) throw new Error("--file requires a JSON input path");
    const input = JSON.parse(rawJson === "--file" ? await fs.readFile(inputPath, "utf8") : rawJson);
    enforceExecutionModePolicy(tool, config);
    enforceToolSecurityPolicy(tool, input, config);
    enforceToolApproval(tool, input, config);
    const response = redactToolResponse(
      await tool.handler(stripApproval(input), { config }),
      config.redactArtifacts
    );
    if (response.isError) {
      const message = response.content
        .map((entry) => ("text" in entry ? entry.text : ""))
        .join("\n");
      throw new Error(message || "Tool returned an error");
    }
    for (const entry of response.content) {
      if ("text" in entry) process.stdout.write(`${entry.text}\n`);
    }
    return;
  }

  if (command === "generate-scenarios") {
    const goal = args.join(" ").trim();
    const config = await loadConfig();
    const tool = filterToolsByProfile(
      allTools(config.toolPolicies),
      config.toolProfile ?? "all"
    ).find((entry) => entry.name === "flow.generate_test_scenarios");
    if (!tool) throw new Error("flow.generate_test_scenarios is not registered");
    const input = { goal: goal || undefined };
    enforceExecutionModePolicy(tool, config);
    enforceToolSecurityPolicy(tool, input, config);
    enforceToolApproval(tool, input, config);
    const response = redactToolResponse(
      await tool.handler(stripApproval(input), { config }),
      config.redactArtifacts
    );
    if (response.isError) {
      const message = response.content
        .map((entry) => ("text" in entry ? entry.text : ""))
        .join("\n");
      throw new Error(message || "Tool returned an error");
    }
    for (const entry of response.content) {
      if ("text" in entry) process.stdout.write(`${entry.text}\n`);
    }
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

function parseServeHttpArgs(args: string[]): {
  host: string;
  port: number;
  tokenEnv: string;
} {
  let host = "127.0.0.1";
  let port = 3847;
  let tokenEnv = "MOBILOOP_HTTP_TOKEN";

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    let flag = token;
    let inlineValue: string | undefined;
    const eqIndex = token.indexOf("=");
    if (eqIndex !== -1) {
      flag = token.slice(0, eqIndex);
      inlineValue = token.slice(eqIndex + 1);
    }

    const consumeValue = (flagName: string): string => {
      if (inlineValue !== undefined) {
        if (inlineValue.length === 0) {
          throw new Error(`${flagName} requires a non-empty value`);
        }
        return inlineValue;
      }
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`${flagName} requires a value`);
      }
      i += 1;
      return next;
    };

    if (flag === "--host") {
      host = consumeValue("--host").trim();
      if (!host) throw new Error("--host must be non-empty");
    } else if (flag === "--port") {
      const rawPort = consumeValue("--port").trim();
      if (!/^\d+$/.test(rawPort)) {
        throw new Error(`--port must be an integer between 0 and 65535 (got "${rawPort}")`);
      }
      const parsedPort = Number(rawPort);
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        throw new Error(`--port must be an integer between 0 and 65535 (got "${rawPort}")`);
      }
      port = parsedPort;
    } else if (flag === "--token-env") {
      tokenEnv = consumeValue("--token-env").trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv)) {
        throw new Error(
          `--token-env must be a valid environment variable name (got "${tokenEnv}")`
        );
      }
    } else {
      throw new Error(`Unknown serve-http option: ${token}`);
    }
  }

  return { host, port, tokenEnv };
}

async function runServeHttp(args: string[]): Promise<void> {
  const { host, port, tokenEnv } = parseServeHttpArgs(args);
  const rawToken = process.env[tokenEnv];
  const authToken = rawToken && rawToken.length > 0 ? rawToken : "";

  const handle = await startHttpMcpServer({
    host,
    port,
    authToken
  });

  console.log(
    JSON.stringify(
      {
        ok: true,
        transport: "streamable-http",
        host: handle.host,
        port: handle.port,
        url: handle.url,
        healthUrl: handle.healthUrl,
        authEnabled: authToken.length > 0,
        tokenEnv: authToken.length > 0 ? tokenEnv : null
      },
      null,
      2
    )
  );

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    handle
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch((error) => {
        console.error(
          redactText(
            `Failed to shut down on ${signal}: ${error instanceof Error ? error.message : String(error)}`
          )
        );
        process.exit(1);
      });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

function printHelp(): void {
  console.log(`MobiLoop CLI

Usage:
  mobiloop --version
  mobiloop setup --workspace <project> --client codex|claude|cursor|vscode|windsurf|antigravity|generic --yes
  mobiloop setup --workspace <project> --client codex --dry-run
  mobiloop setup --workspace <project> --client codex --replace --yes
  mobiloop setup --workspace <project> --client codex --install-missing --target android --yes [--accept-android-licenses]
  mobiloop bootstrap --target android|ios --yes [--tools-dir <private-cache>] [--accept-android-licenses]
  mobiloop bootstrap --target android|ios --dry-run
  mobiloop doctor --workspace <project> --target android|ios|flutter|react-native|ci|all [--json]
  mobiloop doctor --workspace <project> --target android|ios --managed-tools [--tools-dir <private-cache>]
  mobiloop serve-http [--host 127.0.0.1] [--port 3847] [--token-env MOBILOOP_HTTP_TOKEN]
  mobiloop list-tools
  mobiloop list-tools --json
  mobiloop call <tool.name> '<json-args>'
  mobiloop call <tool.name> --file approved-input.json
  mobiloop generate-scenarios [goal text]

Environment:
  MOBILOOP_WORKSPACE_ROOT=/absolute/path/to/mobile/app
  MOBILOOP_CONFIG=/absolute/path/to/mobiloop.config.json
  MOBILOOP_SECURITY_MODE=secure|trusted
  MOBILOOP_TOOL_PROFILE=all|qa|android|ios|security|minimal
  MOBILOOP_EXECUTION_MODE=interactive|ci
  MOBILOOP_APPROVAL_SECRET=<hmac-secret>
  MOBILOOP_HTTP_TOKEN=<bearer-token>
  APPIUM_SERVER_URL=http://127.0.0.1:4723
`);
}

main().catch((error) => {
  console.error(redactText(error instanceof Error ? error.message : String(error)));
  process.exit(1);
});
