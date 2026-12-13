import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { ciTools } from "../src/tools/ci.js";
import { allTools } from "../src/tools/index.js";
import {
  attachToolPolicies,
  describeToolWithPolicy,
  filterToolsByProfile,
  policyForTool,
  toolAnnotationsForPolicy
} from "../src/utils/tool-policy.js";
import { createTestConfig } from "./helpers.js";

test("all tool names are unique and include core release groups", () => {
  const tools = allTools();
  const names = tools.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
  for (const required of [
    "env.preflight",
    "build.build_debug_apk",
    "device.install_app",
    "appium.create_session",
    "appium.hide_keyboard",
    "env.ensure_appium",
    "verify.assert_appium_session_healthy",
    "verify.collect_evidence",
    "flow.generate_test_scenarios",
    "flow.run_script",
    "flow.replay_to_checkpoint",
    "loop.generate_report",
    "ci.collect_artifact_manifest",
    "security.scan_source",
    "security.generate_test_plan",
    "security.compare_scans",
    "security.release_gate",
    "policy.list_tools",
    "orchestrator.run_android_validation_loop",
    "orchestrator.run_ios_validation_loop",
    "orchestrator.run_parallel_validation"
  ]) {
    assert.ok(names.includes(required), `${required} should be registered`);
  }
});

test("all tools expose policy metadata and high-impact tools require approval", () => {
  const tools = allTools();
  for (const tool of tools) {
    assert.ok(tool.policy, `${tool.name} should expose policy metadata`);
  }

  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  for (const requiredApproval of [
    "code.apply_patch",
    "device.clear_app_data",
    "appium.tap_coordinates",
    "appium.hide_keyboard",
    "build.run_lint",
    "build.run_unit_tests",
    "ios.build_app",
    "flow.run_script",
    "orchestrator.run_android_validation_loop",
    "orchestrator.run_ios_validation_loop",
    "orchestrator.run_parallel_validation"
  ]) {
    assert.equal(
      byName.get(requiredApproval)?.policy?.requiresApproval,
      true,
      `${requiredApproval} should require approval`
    );
  }

  assert.equal(byName.get("code.read_file")?.policy?.requiresApproval, false);
  assert.equal(byName.get("flow.generate_test_scenarios")?.policy?.requiresApproval, false);
});

test("tool descriptions can expose policy hints for generic MCP clients", () => {
  const tool = allTools().find((entry) => entry.name === "device.clear_app_data");
  assert.ok(tool);
  const description = describeToolWithPolicy(tool);
  assert.match(description, /\[approval required\]/);
  assert.match(description, /\[device mutation\]/);
});

test("approval-gated tools inject optional approval and __approval schema properties", () => {
  const byName = new Map(allTools().map((tool) => [tool.name, tool]));
  const applyPatch = byName.get("code.apply_patch");
  const iosBuild = byName.get("ios.build_app");
  const readFile = byName.get("code.read_file");

  assert.ok(applyPatch && iosBuild && readFile);
  assert.equal(iosBuild.policy?.riskLevel, "dangerous");
  assert.equal(iosBuild.policy?.writesWorkspace, true);

  const patchProps = applyPatch.inputSchema.properties as Record<string, unknown>;
  assert.ok("approval" in patchProps);
  assert.ok("__approval" in patchProps);
  assert.ok(
    !((applyPatch.inputSchema.required as string[] | undefined) ?? []).includes("approval")
  );

  const readProps = readFile.inputSchema.properties as Record<string, unknown>;
  assert.ok(!("approval" in readProps));
});

test("toolAnnotationsForPolicy derives MCP annotations from tool policy", () => {
  const byName = new Map(allTools().map((tool) => [tool.name, tool]));
  assert.deepEqual(toolAnnotationsForPolicy(byName.get("code.read_file")?.policy), {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false
  });
  assert.deepEqual(toolAnnotationsForPolicy(byName.get("code.apply_patch")?.policy), {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false
  });
  assert.deepEqual(toolAnnotationsForPolicy(byName.get("device.clear_app_data")?.policy), {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true
  });
  assert.deepEqual(toolAnnotationsForPolicy(byName.get("verify.assert_api_response")?.policy), {
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true
  });
});

test("filterToolsByProfile narrows tool lists for focused profiles", () => {
  const tools = allTools();
  assert.equal(filterToolsByProfile(tools, "all").length, tools.length);

  const securityNames = filterToolsByProfile(tools, "security").map((tool) => tool.name);
  assert.ok(securityNames.includes("security.scan_source"));
  assert.ok(securityNames.includes("code.read_file"));
  assert.ok(!securityNames.includes("device.start_emulator"));

  const androidNames = filterToolsByProfile(tools, "android").map((tool) => tool.name);
  assert.ok(androidNames.includes("device.list_devices"));
  assert.ok(androidNames.includes("orchestrator.run_android_validation_loop"));
  assert.ok(!androidNames.some((name) => name.startsWith("ios.")));
  assert.ok(!androidNames.includes("orchestrator.run_ios_validation_loop"));

  const iosNames = filterToolsByProfile(tools, "ios").map((tool) => tool.name);
  assert.ok(iosNames.includes("ios.list_simulators"));
  assert.ok(iosNames.includes("orchestrator.run_ios_validation_loop"));
  assert.ok(!iosNames.some((name) => name.startsWith("device.")));
  assert.ok(!iosNames.includes("orchestrator.run_android_validation_loop"));

  const minimalNames = filterToolsByProfile(tools, "minimal").map((tool) => tool.name);
  assert.ok(minimalNames.length < tools.length / 2);
  assert.ok(minimalNames.includes("env.preflight"));
  assert.ok(minimalNames.includes("security.scan_source"));
});

test("ci.create_github_annotations writes artifact file and ci.write_github_step_summary blocks forbidden sourcePath", async () => {
  const config = await createTestConfig();
  await fs.writeFile(path.join(config.workspaceRoot, ".env"), "API_KEY=secret123\n", "utf8");
  const tools = new Map(ciTools().map((tool) => [tool.name, tool]));

  const annotationsResult = await tools
    .get("ci.create_github_annotations")!
    .handler({ level: "error", title: "Security", findings: ["Cleartext endpoint"] }, { config });
  const parsed = JSON.parse(
    annotationsResult.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
  ) as { emitted: string[]; artifactPath: string };
  assert.equal(parsed.emitted.length, 1);
  assert.match(parsed.emitted[0], /^::error title=Security::Cleartext endpoint$/);
  assert.equal(path.basename(path.dirname(parsed.artifactPath)), "ci");
  assert.ok(path.basename(parsed.artifactPath).endsWith("-github-annotations.txt"));
  assert.equal((await fs.readFile(parsed.artifactPath, "utf8")).trim(), parsed.emitted[0]);

  await assert.rejects(
    () => tools.get("ci.write_github_step_summary")!.handler({ sourcePath: ".env" }, { config }),
    /forbiddenPathGlobs/
  );
});

test("Wave 2 tool policy registry classifies read/observe and mutating tools accurately", () => {
  const readTools = [
    "appium.get_window_size",
    "appium.list_contexts",
    "device.list_avds",
    "ios.list_physical_devices",
    "flow.select_scenarios_for_diff",
    "security.scan_dependencies",
    "security.inspect_binary",
    "security.export_sarif",
    "verify.collect_performance_metrics",
    "loop.export_junit",
    "loop.export_html"
  ];
  for (const name of readTools) {
    const policy = policyForTool(name);
    assert.equal(policy.requiresApproval, false, `${name} should not require approval`);
    assert.equal(policy.writesDevice, false, `${name} should not write device`);
    assert.equal(policy.allowedInCi, true, `${name} should be allowed in CI`);
  }

  const mutatingTools = [
    "appium.switch_context",
    "appium.handle_alert",
    "appium.scroll_until_visible",
    "appium.long_press",
    "appium.start_recording_screen",
    "appium.stop_recording_screen",
    "appium.app_lifecycle",
    "device.open_deep_link",
    "device.reverse_port",
    "device.set_location",
    "device.launch_app",
    "device.stop_app",
    "ios.open_url",
    "ios.set_privacy",
    "ios.set_location",
    "ios.erase_simulator",
    "ios.install_physical_device_app",
    "ios.launch_physical_device_app",
    "build.build_aab",
    "build.build_flutter_ios_simulator"
  ];
  for (const name of mutatingTools) {
    const policy = policyForTool(name);
    assert.equal(policy.requiresApproval, true, `${name} should require approval`);
    assert.equal(policy.allowedInCi, false, `${name} should default to allowedInCi: false`);
  }

  assert.equal(policyForTool("device.reverse_port").networkAccess, true);
  assert.equal(policyForTool("build.build_aab").writesWorkspace, true);
  assert.equal(policyForTool("build.build_flutter_ios_simulator").writesWorkspace, true);

  const syntheticTools = attachToolPolicies(
    [
      "build.build_aab",
      "build.build_flutter_ios_simulator",
      "security.scan_dependencies",
      "security.inspect_binary",
      "security.export_sarif",
      "verify.collect_performance_metrics",
      "flow.select_scenarios_for_diff",
      "loop.export_junit",
      "loop.export_html"
    ].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: [{ type: "text", text: "{}" }] })
    }))
  );

  const androidProfile = filterToolsByProfile(syntheticTools, "android").map((t) => t.name);
  assert.ok(androidProfile.includes("build.build_aab"));
  assert.ok(!androidProfile.includes("build.build_flutter_ios_simulator"));

  const iosProfile = filterToolsByProfile(syntheticTools, "ios").map((t) => t.name);
  assert.ok(iosProfile.includes("build.build_flutter_ios_simulator"));
  assert.ok(!iosProfile.includes("build.build_aab"));

  const securityProfile = filterToolsByProfile(syntheticTools, "security").map((t) => t.name);
  assert.ok(securityProfile.includes("security.scan_dependencies"));
  assert.ok(securityProfile.includes("security.inspect_binary"));
  assert.ok(securityProfile.includes("security.export_sarif"));

  const qaProfile = filterToolsByProfile(syntheticTools, "qa").map((t) => t.name);
  assert.ok(qaProfile.includes("verify.collect_performance_metrics"));
  assert.ok(qaProfile.includes("flow.select_scenarios_for_diff"));
  assert.ok(qaProfile.includes("loop.export_junit"));
  assert.ok(qaProfile.includes("loop.export_html"));
});

test("Wave 3 tool policy registry and profile filtering classify all 5 Wave 3 tools accurately", () => {
  assert.deepEqual(policyForTool("verify.start_network_capture"), {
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
  });

  assert.deepEqual(policyForTool("verify.stop_network_capture"), {
    riskLevel: "write",
    requiresApproval: false,
    allowedInCi: true,
    allowedInInteractive: true,
    writesWorkspace: true,
    writesDevice: false,
    networkAccess: false,
    producesArtifacts: true
  });

  assert.deepEqual(policyForTool("verify.assert_captured_requests"), {
    riskLevel: "read",
    requiresApproval: false,
    allowedInCi: true,
    allowedInInteractive: true,
    writesWorkspace: false,
    writesDevice: false,
    networkAccess: false,
    producesArtifacts: false
  });

  assert.deepEqual(policyForTool("security.check_runtime_android"), {
    riskLevel: "device",
    requiresApproval: false,
    allowedInCi: true,
    allowedInInteractive: true,
    writesWorkspace: true,
    writesDevice: false,
    networkAccess: false,
    producesArtifacts: true
  });

  assert.deepEqual(policyForTool("orchestrator.run_parallel_validation"), {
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
  });

  const wave3SyntheticTools = attachToolPolicies(
    [
      "verify.start_network_capture",
      "verify.stop_network_capture",
      "verify.assert_captured_requests",
      "security.check_runtime_android",
      "orchestrator.run_parallel_validation"
    ].map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: [{ type: "text", text: "{}" }] })
    }))
  );

  const qaNames = filterToolsByProfile(wave3SyntheticTools, "qa").map((t) => t.name);
  assert.ok(qaNames.includes("verify.start_network_capture"));
  assert.ok(qaNames.includes("verify.stop_network_capture"));
  assert.ok(qaNames.includes("verify.assert_captured_requests"));
  assert.ok(qaNames.includes("orchestrator.run_parallel_validation"));
  assert.ok(qaNames.includes("security.check_runtime_android"));

  const androidNames = filterToolsByProfile(wave3SyntheticTools, "android").map((t) => t.name);
  assert.ok(androidNames.includes("security.check_runtime_android"));
  assert.ok(androidNames.includes("orchestrator.run_parallel_validation"));
  assert.ok(androidNames.includes("verify.start_network_capture"));
  assert.ok(androidNames.includes("verify.stop_network_capture"));
  assert.ok(androidNames.includes("verify.assert_captured_requests"));

  const iosNames = filterToolsByProfile(wave3SyntheticTools, "ios").map((t) => t.name);
  assert.ok(!iosNames.includes("security.check_runtime_android"));
  assert.ok(iosNames.includes("orchestrator.run_parallel_validation"));
  assert.ok(iosNames.includes("verify.start_network_capture"));

  const securityNames = filterToolsByProfile(wave3SyntheticTools, "security").map((t) => t.name);
  assert.ok(securityNames.includes("security.check_runtime_android"));
  assert.ok(!securityNames.includes("orchestrator.run_parallel_validation"));
});

test("Wave 4 tool policy registry and profile filtering classify dev-session tools accurately", () => {
  assert.deepEqual(policyForTool("build.start_dev_session"), {
    riskLevel: "dangerous",
    requiresApproval: true,
    allowedInCi: false,
    allowedInInteractive: true,
    writesWorkspace: true,
    writesDevice: true,
    networkAccess: true,
    producesArtifacts: false,
    approvalReason: "Starts a long-running local Flutter or Metro development session."
  });

  assert.deepEqual(policyForTool("build.hot_reload"), {
    riskLevel: "device",
    requiresApproval: false,
    allowedInCi: false,
    allowedInInteractive: true,
    writesWorkspace: false,
    writesDevice: true,
    networkAccess: false,
    producesArtifacts: false
  });

  assert.deepEqual(policyForTool("build.stop_dev_session"), {
    riskLevel: "write",
    requiresApproval: false,
    allowedInCi: false,
    allowedInInteractive: true,
    writesWorkspace: true,
    writesDevice: false,
    networkAccess: false,
    producesArtifacts: true
  });

  const wave4ToolNames = ["build.start_dev_session", "build.hot_reload", "build.stop_dev_session"];
  const wave4SyntheticTools = attachToolPolicies(
    wave4ToolNames.map((name) => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {} },
      handler: async () => ({ content: [{ type: "text", text: "{}" }] })
    }))
  );

  const byName = new Map(wave4SyntheticTools.map((tool) => [tool.name, tool]));
  assert.ok(
    "approval" in
      (byName.get("build.start_dev_session")!.inputSchema.properties as Record<string, unknown>)
  );
  assert.ok(
    !(
      "approval" in
      (byName.get("build.hot_reload")!.inputSchema.properties as Record<string, unknown>)
    )
  );
  assert.ok(
    !(
      "approval" in
      (byName.get("build.stop_dev_session")!.inputSchema.properties as Record<string, unknown>)
    )
  );

  for (const profile of ["all", "qa", "android", "ios"] as const) {
    const names = filterToolsByProfile(wave4SyntheticTools, profile).map((tool) => tool.name);
    for (const toolName of wave4ToolNames) {
      assert.ok(names.includes(toolName), `${toolName} should be included in '${profile}' profile`);
    }
  }

  for (const profile of ["security", "minimal"] as const) {
    const names = filterToolsByProfile(wave4SyntheticTools, profile).map((tool) => tool.name);
    for (const toolName of wave4ToolNames) {
      assert.ok(
        !names.includes(toolName),
        `${toolName} should be excluded from '${profile}' profile`
      );
    }
  }
});
