import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { approvalSchema } from "../schema.js";
import {
  JsonObject,
  McpTool,
  ServerConfig,
  ToolPolicy,
  ToolProfile,
  ToolRiskLevel
} from "../types.js";

type PolicyOverride = Partial<ToolPolicy>;

export const MINIMAL_PROFILE_TOOLS: ReadonlySet<string> = new Set([
  "env.preflight",
  "build.detect_project",
  "code.read_file",
  "code.search_code",
  "code.apply_patch",
  "device.list_devices",
  "device.capture_screenshot",
  "ios.list_simulators",
  "ios.capture_screenshot",
  "appium.create_session",
  "appium.delete_session",
  "appium.observe_screen",
  "appium.tap_by_text",
  "appium.tap_by_accessibility_id",
  "appium.tap_by_resource_id",
  "appium.type_text",
  "appium.wait_for_visible",
  "verify.assert_screen_contains_text",
  "verify.collect_evidence",
  "security.scan_source",
  "security.release_gate",
  "loop.generate_report",
  "policy.list_tools"
]);

const SECURITY_PROFILE_CODE_TOOLS = new Set([
  "code.read_file",
  "code.search_code",
  "code.git_diff",
  "code.apply_patch"
]);

const QA_PROFILE_PREFIXES = [
  "env.",
  "device.",
  "ios.",
  "appium.",
  "verify.",
  "flow.",
  "loop.",
  "security.",
  "ci.",
  "policy.",
  "orchestrator."
];

const QA_PROFILE_EXTRA_TOOLS = new Set([
  "code.read_file",
  "code.search_code",
  "build.detect_project",
  "build.start_dev_session",
  "build.hot_reload",
  "build.stop_dev_session"
]);

const READ_POLICY: ToolPolicy = {
  riskLevel: "read",
  requiresApproval: false,
  allowedInCi: true,
  allowedInInteractive: true,
  writesWorkspace: false,
  writesDevice: false,
  networkAccess: false,
  producesArtifacts: false
};

export function attachToolPolicies(
  tools: McpTool[],
  overrides: Record<string, PolicyOverride> = {}
): McpTool[] {
  return tools.map((tool) => {
    const policy: ToolPolicy = { ...policyForTool(tool.name), ...(overrides[tool.name] ?? {}) };
    return {
      ...tool,
      inputSchema: policy.requiresApproval
        ? withApprovalProperties(tool.inputSchema)
        : tool.inputSchema,
      policy
    };
  });
}

export function toolAnnotationsForPolicy(policy?: ToolPolicy): ToolAnnotations {
  if (!policy) {
    return {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    };
  }
  const readOnlyHint =
    policy.riskLevel === "read" &&
    !policy.writesWorkspace &&
    !policy.writesDevice &&
    !policy.requiresApproval;
  const destructiveHint =
    policy.riskLevel === "dangerous" || policy.requiresApproval || policy.writesDevice;
  const openWorldHint = policy.networkAccess || policy.writesDevice;
  return {
    readOnlyHint,
    destructiveHint,
    openWorldHint
  };
}

export function filterToolsByProfile(tools: McpTool[], profile: ToolProfile = "all"): McpTool[] {
  if (profile === "all") return tools;
  return tools.filter((tool) => matchesToolProfile(tool.name, profile));
}

export function enforceExecutionModePolicy(tool: McpTool, config: ServerConfig): void {
  const executionMode = config.executionMode ?? "interactive";
  if (executionMode === "ci" && tool.policy?.allowedInCi === false) {
    throw new Error(
      `Tool "${tool.name}" is blocked by policy in executionMode "ci" (allowedInCi is false).`
    );
  }
  if (executionMode === "interactive" && tool.policy?.allowedInInteractive === false) {
    throw new Error(
      `Tool "${tool.name}" is blocked by policy in executionMode "interactive" (allowedInInteractive is false).`
    );
  }
}

function matchesToolProfile(toolName: string, profile: ToolProfile): boolean {
  switch (profile) {
    case "all":
      return true;
    case "security":
      return (
        toolName.startsWith("security.") ||
        toolName.startsWith("ci.") ||
        toolName.startsWith("policy.") ||
        SECURITY_PROFILE_CODE_TOOLS.has(toolName)
      );
    case "android":
      return (
        !toolName.startsWith("ios.") &&
        toolName !== "orchestrator.run_ios_validation_loop" &&
        toolName !== "build.build_flutter_ios_simulator"
      );
    case "ios":
      return (
        !toolName.startsWith("device.") &&
        toolName !== "orchestrator.run_android_validation_loop" &&
        toolName !== "build.build_debug_apk" &&
        toolName !== "build.build_release_candidate" &&
        toolName !== "build.build_aab" &&
        toolName !== "security.check_runtime_android"
      );
    case "qa":
      return (
        QA_PROFILE_PREFIXES.some((prefix) => toolName.startsWith(prefix)) ||
        QA_PROFILE_EXTRA_TOOLS.has(toolName)
      );
    case "minimal":
      return MINIMAL_PROFILE_TOOLS.has(toolName);
  }
}

function withApprovalProperties(schema: JsonObject): JsonObject {
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) {
    return schema;
  }
  const existing = properties as JsonObject;
  if ("approval" in existing && "__approval" in existing) {
    return schema;
  }
  const approvalDef = approvalSchema();
  return {
    ...schema,
    properties: {
      ...existing,
      approval: existing.approval ?? approvalDef,
      __approval: existing.__approval ?? approvalDef
    }
  };
}

export function policyForTool(toolName: string): ToolPolicy {
  const policy = policyForPrefix(toolName);
  const merged = { ...policy, ...explicitPolicy(toolName) };
  if (!merged.requiresApproval && merged.approvalReason === undefined) {
    delete merged.approvalReason;
  }
  return merged;
}

export function describeToolWithPolicy(tool: McpTool): string {
  const policy = tool.policy;
  if (!policy) return tool.description;
  const tags = [
    policy.requiresApproval ? "approval required" : undefined,
    policy.writesDevice ? "device mutation" : undefined,
    policy.writesWorkspace ? "workspace write" : undefined,
    policy.networkAccess ? "network" : undefined,
    policy.riskLevel !== "read" ? `risk:${policy.riskLevel}` : undefined
  ].filter(Boolean);
  return tags.length > 0 ? `[${tags.join("][")}] ${tool.description}` : tool.description;
}

function policyForPrefix(toolName: string): ToolPolicy {
  if (toolName.startsWith("code.")) return writePolicy("write", true);
  if (toolName.startsWith("build.")) return writePolicy("network", true);
  if (toolName.startsWith("device.")) return devicePolicy(false);
  if (toolName.startsWith("ios.")) return devicePolicy(false);
  if (toolName.startsWith("appium.")) return devicePolicy(true);
  if (toolName.startsWith("security.")) return artifactPolicy("read");
  if (toolName.startsWith("verify.")) return artifactPolicy("read");
  if (toolName.startsWith("flow.")) return artifactPolicy("read");
  if (toolName.startsWith("loop.")) return artifactPolicy("read");
  if (toolName.startsWith("ci.")) return writePolicy("network", false);
  if (toolName.startsWith("orchestrator.")) return devicePolicy(true);
  return READ_POLICY;
}

function explicitPolicy(toolName: string): PolicyOverride {
  switch (toolName) {
    case "code.read_file":
    case "code.search_code":
    case "code.git_diff":
    case "build.detect_project":
    case "build.collect_build_logs":
    case "env.preflight":
    case "env.compatibility_matrix":
    case "device.list_devices":
    case "device.list_avds":
    case "device.capture_screenshot":
    case "device.pull_logs":
    case "ios.list_simulators":
    case "ios.list_physical_devices":
    case "ios.capture_screenshot":
    case "ios.collect_logs":
    case "appium.observe_screen":
    case "appium.get_page_source":
    case "appium.get_accessibility_tree":
    case "appium.get_window_size":
    case "appium.list_contexts":
    case "appium.wait_for_visible":
    case "appium.assert_visible":
    case "appium.assert_not_visible":
    case "verify.assert_screen_contains_text":
    case "verify.assert_no_crash_in_logcat":
    case "verify.assert_appium_session_healthy":
    case "verify.assert_navigation_reached":
    case "verify.assert_accessibility_labels":
    case "verify.assert_screenshot_diff":
    case "verify.collect_performance_metrics":
    case "verify.hash_artifact":
    case "flow.analyze_from_code":
    case "flow.generate_test_scenarios":
    case "flow.select_scenarios_for_diff":
    case "flow.plan_replay":
    case "flow.read_memory":
    case "security.scan_dependencies":
    case "security.inspect_binary":
    case "security.export_sarif":
    case "loop.read_iterations":
    case "ci.collect_artifact_manifest":
      return {
        ...artifactPolicy("read"),
        requiresApproval: false,
        writesDevice: false,
        networkAccess: false,
        approvalReason: undefined
      };
    case "env.ensure_appium":
      return {
        ...writePolicy("network", true),
        approvalReason: "Can install Appium drivers or start an Appium server when requested."
      };
    case "flow.record_checkpoint":
    case "flow.record_test_run":
    case "loop.record_iteration":
    case "loop.generate_report":
    case "loop.export_junit":
    case "loop.export_html":
    case "ci.write_github_step_summary":
    case "ci.create_github_annotations":
      return { ...artifactPolicy("write"), writesWorkspace: true };
    case "verify.assert_api_response":
      return { ...artifactPolicy("network"), networkAccess: true };
    case "verify.start_network_capture":
      return {
        riskLevel: "network",
        requiresApproval: true,
        allowedInCi: true,
        allowedInInteractive: true,
        writesWorkspace: false,
        writesDevice: false,
        networkAccess: true,
        producesArtifacts: false,
        approvalReason:
          "Starts a local loopback HTTP capture proxy forwarding requests to an allowlisted origin."
      };
    case "verify.stop_network_capture":
      return {
        riskLevel: "write",
        requiresApproval: false,
        allowedInCi: true,
        allowedInInteractive: true,
        writesWorkspace: true,
        writesDevice: false,
        networkAccess: false,
        producesArtifacts: true
      };
    case "verify.assert_captured_requests":
      return readPolicy(false);
    case "security.check_runtime_android":
      return {
        riskLevel: "device",
        requiresApproval: false,
        allowedInCi: true,
        allowedInInteractive: true,
        writesWorkspace: true,
        writesDevice: false,
        networkAccess: false,
        producesArtifacts: true
      };
    case "code.apply_patch":
      return { ...approval("Modifies source files inside workspaceRoot."), writesWorkspace: true };
    case "code.create_branch":
    case "code.commit_changes":
    case "code.open_pr":
      return {
        ...approval("Changes repository state or publishes repository metadata."),
        writesWorkspace: true
      };
    case "build.install_dependencies":
      return {
        ...approval("Installs dependencies and may reach package registries."),
        writesWorkspace: true,
        networkAccess: true
      };
    case "build.build_release_candidate":
      return { ...approval("Creates release candidate artifacts."), writesWorkspace: true };
    case "build.run_lint":
    case "build.run_unit_tests":
    case "build.build_debug_apk":
    case "build.build_aab":
    case "build.build_flutter_ios_simulator":
      return {
        ...approval("Executes project-controlled build or test scripts."),
        writesWorkspace: true,
        producesArtifacts: true
      };
    case "build.start_dev_session":
      return {
        riskLevel: "dangerous",
        requiresApproval: true,
        allowedInCi: false,
        allowedInInteractive: true,
        writesWorkspace: true,
        writesDevice: true,
        networkAccess: true,
        producesArtifacts: false,
        approvalReason: "Starts a long-running local Flutter or Metro development session."
      };
    case "build.hot_reload":
      return {
        riskLevel: "device",
        requiresApproval: false,
        allowedInCi: false,
        allowedInInteractive: true,
        writesWorkspace: false,
        writesDevice: true,
        networkAccess: false,
        producesArtifacts: false,
        approvalReason: undefined
      };
    case "build.stop_dev_session":
      return {
        riskLevel: "write",
        requiresApproval: false,
        allowedInCi: false,
        allowedInInteractive: true,
        writesWorkspace: true,
        writesDevice: false,
        networkAccess: false,
        producesArtifacts: true,
        approvalReason: undefined
      };
    case "ios.build_app":
      return {
        ...approval("Builds an iOS app with xcodebuild and executes project build scripts."),
        writesWorkspace: true,
        writesDevice: false,
        producesArtifacts: true
      };
    case "device.install_app":
    case "device.uninstall_app":
    case "device.clear_app_data":
    case "device.grant_permissions":
    case "device.start_emulator":
    case "device.stop_emulator":
    case "device.open_deep_link":
    case "device.set_location":
    case "device.launch_app":
    case "device.stop_app":
    case "ios.boot_simulator":
    case "ios.shutdown_simulator":
    case "ios.install_app":
    case "ios.launch_app":
    case "ios.open_url":
    case "ios.set_privacy":
    case "ios.set_location":
    case "ios.install_physical_device_app":
    case "ios.launch_physical_device_app":
      return { ...approval("Mutates simulator, emulator, or device state."), writesDevice: true };
    case "device.reverse_port":
      return {
        ...approval("Forwards network ports between Android device and host."),
        writesDevice: true,
        networkAccess: true
      };
    case "ios.erase_simulator":
      return {
        ...approval("Erases all data and settings on an iOS simulator."),
        writesDevice: true
      };
    case "appium.switch_context":
    case "appium.handle_alert":
    case "appium.scroll_until_visible":
    case "appium.long_press":
    case "appium.start_recording_screen":
    case "appium.stop_recording_screen":
    case "appium.app_lifecycle":
      return {
        ...approval("Mutates active mobile app or Appium session state."),
        writesDevice: true,
        producesArtifacts: true
      };
    case "appium.tap_coordinates":
      return {
        ...approval("Uses coordinate interaction, which is intentionally a last-resort action."),
        writesDevice: true
      };
    case "flow.run_script":
    case "flow.replay_to_checkpoint":
    case "orchestrator.run_android_validation_loop":
    case "orchestrator.run_ios_validation_loop":
      return {
        ...approval("Runs a multi-step automation loop that can mutate app and device state."),
        writesDevice: true
      };
    case "orchestrator.run_parallel_validation":
      return {
        riskLevel: "dangerous",
        requiresApproval: true,
        allowedInCi: true,
        allowedInInteractive: true,
        writesWorkspace: true,
        writesDevice: true,
        networkAccess: true,
        producesArtifacts: true,
        approvalReason:
          "Runs multiple build, device, and Appium validation loops concurrently across target devices."
      };
    case "flow.clear_memory":
      return { ...approval("Deletes flow-memory state."), writesWorkspace: true };
    case "ci.comment_pr":
      return { ...approval("Writes to a pull request over the network."), networkAccess: true };
    default:
      return {};
  }
}

function readPolicy(producesArtifacts: boolean): ToolPolicy {
  return {
    ...READ_POLICY,
    producesArtifacts
  };
}

function artifactPolicy(riskLevel: ToolRiskLevel): ToolPolicy {
  return {
    ...READ_POLICY,
    riskLevel,
    producesArtifacts: true
  };
}

function writePolicy(riskLevel: ToolRiskLevel, requiresApproval: boolean): ToolPolicy {
  return {
    ...READ_POLICY,
    riskLevel,
    requiresApproval,
    writesWorkspace: true,
    networkAccess: riskLevel === "network",
    approvalReason: requiresApproval
      ? "Can change files, dependencies, or repository state."
      : undefined
  };
}

function devicePolicy(requiresApproval: boolean): ToolPolicy {
  return {
    ...READ_POLICY,
    riskLevel: requiresApproval ? "dangerous" : "device",
    requiresApproval,
    writesDevice: true,
    producesArtifacts: true,
    approvalReason: requiresApproval ? "Can execute a bounded device automation loop." : undefined
  };
}

function approval(approvalReason: string): PolicyOverride {
  return {
    riskLevel: "dangerous",
    requiresApproval: true,
    allowedInCi: false,
    allowedInInteractive: true,
    approvalReason
  };
}
