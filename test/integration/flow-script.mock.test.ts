import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { flowTools } from "../../src/tools/flow.js";
import { appiumTools } from "../../src/tools/appium.js";
import { createTestConfig, startMockAppium } from "../helpers.js";

for (const entrypoint of ["appium.observe_screen", "flow.run_script"]) {
  for (const condition of ["text", "stable"]) {
    test(`${entrypoint} rejects an unmet ${condition} readiness condition`, async () => {
      const mock = await startMockAppium();
      try {
        const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
        const tool = [...appiumTools(), ...flowTools()].find((entry) => entry.name === entrypoint)!;
        const observation = {
          timeoutMs: 500,
          ...(condition === "text"
            ? { waitForAnyText: ["Missing readiness marker"] }
            : { waitForPackageIdle: true, stableMs: 1500 })
        };
        const input =
          entrypoint === "flow.run_script"
            ? {
                sessionId: "s1",
                delayMs: 0,
                steps: [
                  { action: "observe", ...observation },
                  { action: "tapText", text: "Giriş Yap" }
                ]
              }
            : { sessionId: "s1", ...observation };
        const result = await tool.handler(input, { config });
        const payload = JSON.parse(
          result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
        );
        assert.equal(payload.passed, false);
        assert.equal(
          mock.requests.some((request) => request.path.endsWith("/click")),
          false
        );
        if (entrypoint === "flow.run_script") assert.equal(payload.executed.length, 1);
        else assert.ok(payload.evidence.sourcePath);
      } finally {
        await mock.close();
      }
    });
  }
}

for (const entrypoint of ["appium.hide_keyboard", "flow.run_script"]) {
  test(`${entrypoint} verifies the keyboard state through the shared client`, async () => {
    let hidden = false;
    const mock = await startMockAppium({
      respond: (request) => {
        if (request.path.endsWith("/is_keyboard_shown"))
          return new Response(JSON.stringify({ value: !hidden }));
        if (request.path.endsWith("/hide_keyboard")) {
          hidden = true;
          return new Response(JSON.stringify({ value: null }));
        }
        return undefined;
      }
    });
    try {
      const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
      const tool = [...appiumTools(), ...flowTools()].find((entry) => entry.name === entrypoint)!;
      const result = await tool.handler(
        {
          sessionId: "s1",
          delayMs: 0,
          ...(entrypoint === "flow.run_script" ? { steps: [{ action: "hideKeyboard" }] } : {})
        },
        { config }
      );
      const payload = JSON.parse(
        result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
      );
      assert.equal(hidden, true);
      assert.notEqual(payload.passed, false);
    } finally {
      await mock.close();
    }
  });
}

for (const entrypoint of ["appium.type_text", "flow.run_script"]) {
  test(`${entrypoint} reacquires a text field replaced by clearing it`, async () => {
    let cleared = false;
    const mock = await startMockAppium({
      respond: (request) => {
        let value: unknown;
        if (request.path === "/session/s1/element") {
          value = { "element-6066-11e4-a52e-4f735466cecf": cleared ? "new-field" : "old-field" };
        } else if (request.path === "/session/s1/element/old-field/clear") {
          cleared = true;
          value = null;
        } else if (request.path === "/session/s1/element/old-field/value") {
          return new Response(
            JSON.stringify({
              value: { error: "stale element reference", message: "Field replaced after clearing" }
            }),
            { status: 404 }
          );
        } else if (request.path === "/session/s1/element/new-field/value") {
          value = null;
        } else {
          return undefined;
        }
        return new Response(JSON.stringify({ value }));
      }
    });
    const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
    try {
      const tool = [...appiumTools(), ...flowTools()].find((entry) => entry.name === entrypoint)!;
      const input =
        entrypoint === "appium.type_text"
          ? {
              sessionId: "s1",
              locator: { strategy: "text", value: "Password" },
              text: "fixture-value"
            }
          : {
              sessionId: "s1",
              delayMs: 0,
              steps: [
                {
                  action: "type",
                  locator: { strategy: "text", value: "Password" },
                  text: "fixture-value"
                }
              ]
            };
      const response = await tool.handler(input, { config });
      const result = JSON.parse(
        response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
      );
      assert.notEqual(result.passed, false);
      assert.ok(
        mock.requests.some((request) => request.path === "/session/s1/element/new-field/value")
      );
      assert.equal(
        mock.requests.some((request) => request.path === "/session/s1/element/old-field/value"),
        false
      );
    } finally {
      mock.close();
    }
  });
}

test("flow.run_script stops dependent actions after an unmet assertion", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = flowTools().find((entry) => entry.name === "flow.run_script")!;
    const result = await tool.handler(
      {
        sessionId: "s1",
        delayMs: 0,
        steps: [
          { action: "assertText", text: "Checkout complete" },
          { action: "tapText", text: "Giriş Yap" },
          { action: "collectEvidence", label: "should-not-run" }
        ]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, false);
    assert.equal(payload.executed.length, 1);
    assert.equal(payload.executed[0].passed, false);
    assert.equal(
      mock.requests.some((request) => request.method === "POST"),
      false
    );
    assert.equal(
      mock.requests.some((request) => request.path.endsWith("/screenshot")),
      false
    );
  } finally {
    mock.close();
  }
});

test("flow.run_script executes wait, type, tap, assert, and evidence steps against mock Appium", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = flowTools().find((entry) => entry.name === "flow.run_script");
    assert.ok(tool);
    const result = await tool.handler(
      {
        sessionId: "s1",
        serverUrl: mock.serverUrl,
        delayMs: 0,
        steps: [
          { action: "waitText", text: "Giriş Yap", timeoutMs: 1000 },
          {
            action: "type",
            locator: { strategy: "text", value: "E-posta" },
            text: "root@example.com",
            mode: "sendKeys"
          },
          { action: "tapText", text: "Giriş Yap", matchMode: "exact" },
          { action: "assertText", text: "Ana Sayfa" },
          { action: "collectEvidence", label: "mock-flow" }
        ]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.executed.length, 5);
    assert.ok(payload.evidence[0].screenshotPath);
    assert.ok(mock.requests.some((request) => request.path === "/session/s1/element/email/value"));
  } finally {
    await mock.close();
  }
});

test("flow.run_script supports new DSL actions: tapAccessibilityId, tapResourceId, scrollToText, handleAlert, switchContext, longPress", async () => {
  let swipeCount = 0;
  let switchedContext = "";
  const alertCalls: string[] = [];

  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/window/rect") {
        return new Response(JSON.stringify({ value: { x: 0, y: 0, width: 1080, height: 1920 } }));
      }
      if (request.method === "POST" && request.path === "/session/s1/actions") {
        swipeCount += 1;
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "GET" && request.path === "/session/s1/source") {
        const xml =
          swipeCount >= 2
            ? `<hierarchy><node text="Bottom Item" clickable="true" /></hierarchy>`
            : `<hierarchy><node text="Top Item" /></hierarchy>`;
        return new Response(JSON.stringify({ value: xml }));
      }
      if (request.method === "GET" && request.path === "/session/s1/alert/text") {
        alertCalls.push("text");
        return new Response(JSON.stringify({ value: "Allow notifications?" }));
      }
      if (request.method === "POST" && request.path === "/session/s1/alert/accept") {
        alertCalls.push("accept");
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "POST" && request.path === "/session/s1/alert/dismiss") {
        alertCalls.push("dismiss");
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "POST" && request.path === "/session/s1/context") {
        switchedContext = String(request.body.name ?? "");
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = flowTools().find((entry) => entry.name === "flow.run_script")!;
    const result = await tool.handler(
      {
        sessionId: "s1",
        delayMs: 0,
        steps: [
          { action: "tapAccessibilityId", accessibilityId: "nav_home" },
          { action: "tapResourceId", resourceId: "com.demo:id/submit" },
          { action: "scrollToText", text: "Bottom Item", maxSwipes: 4, direction: "down" },
          { action: "handleAlert", mode: "text" },
          { action: "handleAlert", mode: "accept" },
          { action: "handleAlert", mode: "dismiss" },
          { action: "switchContext", context: "WEBVIEW_1" },
          { action: "longPress", x: 300, y: 600, durationMs: 900 }
        ]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.executed.length, 8);
    assert.equal(payload.executed[2].result.swipes, 2);
    assert.equal(payload.executed[3].result.text, "Allow notifications?");
    assert.deepEqual(alertCalls, ["text", "accept", "dismiss"]);
    assert.equal(switchedContext, "WEBVIEW_1");
  } finally {
    await mock.close();
  }
});

test("flow.run_script honors per-step retryCount and optional flag", async () => {
  let assertAttempts = 0;
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/source") {
        assertAttempts += 1;
        const xml =
          assertAttempts >= 2
            ? `<hierarchy><node text="Ready Now" /></hierarchy>`
            : `<hierarchy><node text="Loading" /></hierarchy>`;
        return new Response(JSON.stringify({ value: xml }));
      }
      if (
        request.method === "POST" &&
        request.path === "/session/s1/element" &&
        String(request.body.value ?? "").includes("Popup Dismiss")
      ) {
        return new Response(
          JSON.stringify({ value: { error: "no such element", message: "Not found" } }),
          { status: 404 }
        );
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = flowTools().find((entry) => entry.name === "flow.run_script")!;
    const result = await tool.handler(
      {
        sessionId: "s1",
        delayMs: 0,
        steps: [
          { action: "tapText", text: "Popup Dismiss", timeoutMs: 100, optional: true },
          { action: "assertText", text: "Ready Now", retryCount: 2 }
        ]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.executed[0].skipped, true);
    assert.equal(payload.executed[0].optional, true);
    assert.equal(payload.executed[1].passed, true);
    assert.equal(payload.executed[1].attempts, 2);
  } finally {
    await mock.close();
  }
});

test("flow.record_checkpoint and script checkpoint capture pageSource only once", async () => {
  let sourceReads = 0;
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/source") {
        sourceReads += 1;
        return new Response(
          JSON.stringify({
            value: `<hierarchy><node text="Capture ${sourceReads}" clickable="true" /></hierarchy>`
          })
        );
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const recordTool = flowTools().find((entry) => entry.name === "flow.record_checkpoint")!;
    const recResult = await recordTool.handler(
      { sessionId: "s1", testName: "single-capture", name: "step-1" },
      { config }
    );
    const recPayload = JSON.parse(
      recResult.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(sourceReads, 1);
    const savedXml = await fs.readFile(recPayload.evidence.sourcePath, "utf8");
    assert.ok(savedXml.includes("Capture 1"));

    const scriptTool = flowTools().find((entry) => entry.name === "flow.run_script")!;
    const scriptResult = await scriptTool.handler(
      {
        sessionId: "s1",
        delayMs: 0,
        testName: "single-capture",
        steps: [{ action: "checkpoint", name: "step-2" }]
      },
      { config }
    );
    const scriptPayload = JSON.parse(
      scriptResult.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(sourceReads, 2);
    const savedStepXml = await fs.readFile(scriptPayload.evidence[0].sourcePath, "utf8");
    assert.ok(savedStepXml.includes("Capture 2"));
  } finally {
    await mock.close();
  }
});

test("flow.replay_to_checkpoint heals via fallbackLocators and verifies target checkpoint", async () => {
  let currentScreen = "login";
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/source") {
        const xml =
          currentScreen === "login"
            ? `<hierarchy><node text="Welcome" /><node resource-id="new_login_btn" text="Sign In" clickable="true" /></hierarchy>`
            : `<hierarchy><node text="Dashboard" /><node resource-id="home_feed" /></hierarchy>`;
        return new Response(JSON.stringify({ value: xml }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element") {
        if (request.body.using === "id" && request.body.value === "old_login_btn") {
          return new Response(
            JSON.stringify({ value: { error: "no such element", message: "Old id missing" } }),
            { status: 404 }
          );
        }
        if (request.body.using === "id" && request.body.value === "new_login_btn") {
          return new Response(
            JSON.stringify({ value: { "element-6066-11e4-a52e-4f735466cecf": "healed-btn" } })
          );
        }
      }
      if (request.method === "POST" && request.path === "/session/s1/element/healed-btn/click") {
        currentScreen = "dashboard";
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const recordTool = flowTools().find((entry) => entry.name === "flow.record_checkpoint")!;
    await recordTool.handler(
      {
        testName: "heal-flow",
        name: "Login",
        order: 1,
        source: `<hierarchy><node text="Welcome" /><node resource-id="new_login_btn" text="Sign In" clickable="true" /></hierarchy>`,
        actionToNext: {
          tool: "appium.tap_by_resource_id",
          args: { resourceId: "old_login_btn", timeoutMs: 100 },
          fallbackLocators: [{ strategy: "id", value: "new_login_btn" }]
        }
      },
      { config }
    );
    await recordTool.handler(
      {
        testName: "heal-flow",
        name: "Dashboard",
        order: 2,
        source: `<hierarchy><node text="Dashboard" /><node resource-id="home_feed" /></hierarchy>`
      },
      { config }
    );

    const replayTool = flowTools().find((entry) => entry.name === "flow.replay_to_checkpoint")!;
    const result = await replayTool.handler(
      {
        sessionId: "s1",
        testName: "heal-flow",
        delayMs: 0,
        verifyCheckpoints: true
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.executed.length, 1);
    assert.deepEqual(payload.executed[0].healedWith, { strategy: "id", value: "new_login_btn" });
    assert.equal(payload.verifiedTargetReached, true);
    assert.equal(payload.finalSimilarity, 1);
  } finally {
    await mock.close();
  }
});

test("flow.replay_to_checkpoint autoDismissAlerts accepts blocking alert and retries failed step", async () => {
  let alertBlocking = true;
  let currentScreen = "step1";
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/source") {
        const xml =
          currentScreen === "step1"
            ? `<hierarchy><node text="Step One" /><node resource-id="btn_next" clickable="true" /></hierarchy>`
            : `<hierarchy><node text="Step Two" /></hierarchy>`;
        return new Response(JSON.stringify({ value: xml }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element") {
        if (alertBlocking) {
          return new Response(
            JSON.stringify({ value: { error: "no such element", message: "Blocked by alert" } }),
            { status: 404 }
          );
        }
        return new Response(
          JSON.stringify({ value: { "element-6066-11e4-a52e-4f735466cecf": "next-el" } })
        );
      }
      if (request.method === "POST" && request.path === "/session/s1/alert/accept") {
        alertBlocking = false;
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element/next-el/click") {
        currentScreen = "step2";
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const recordTool = flowTools().find((entry) => entry.name === "flow.record_checkpoint")!;
    await recordTool.handler(
      {
        testName: "alert-flow",
        name: "Step1",
        order: 1,
        source: `<hierarchy><node text="Step One" /><node resource-id="btn_next" clickable="true" /></hierarchy>`,
        actionToNext: {
          tool: "appium.tap_by_resource_id",
          args: { resourceId: "btn_next", timeoutMs: 100 }
        }
      },
      { config }
    );
    await recordTool.handler(
      {
        testName: "alert-flow",
        name: "Step2",
        order: 2,
        source: `<hierarchy><node text="Step Two" /></hierarchy>`
      },
      { config }
    );

    const replayTool = flowTools().find((entry) => entry.name === "flow.replay_to_checkpoint")!;
    const result = await replayTool.handler(
      {
        sessionId: "s1",
        testName: "alert-flow",
        delayMs: 0,
        autoDismissAlerts: true,
        verifyCheckpoints: true
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.executed.length, 1);
    assert.equal(payload.executed[0].alertDismissed, true);
    assert.equal(payload.verifiedTargetReached, true);
  } finally {
    await mock.close();
  }
});

test("flow.generate_test_scenarios ranks by goal and flow.select_scenarios_for_diff maps 1-hop transition impact", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "package.json"),
    JSON.stringify({ dependencies: { "react-native": "0.76.5" } }),
    "utf8"
  );
  await fs.mkdir(path.join(config.workspaceRoot, "src"), { recursive: true });
  await fs.writeFile(
    path.join(config.workspaceRoot, "src", "LoginScreen.tsx"),
    `
      export function LoginScreen({ navigation }) {
        navigation.navigate("Home");
        return <Text>Sign In</Text>;
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "src", "HomeScreen.tsx"),
    `
      export function HomeScreen({ navigation }) {
        navigation.navigate("Profile");
        return <Text>Home Feed</Text>;
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "src", "ProfileScreen.tsx"),
    `
      export function ProfileScreen() {
        return <Text>Edit Profile</Text>;
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "src", "SettingsScreen.tsx"),
    `
      export function SettingsScreen() {
        return <Text>Dark Mode</Text>;
      }
    `,
    "utf8"
  );
  await fs.writeFile(
    path.join(config.workspaceRoot, "src", "Navigator.tsx"),
    `
      function AppNav() {
        return (
          <>
            <Stack.Screen name="Login" component={LoginScreen} />
            <Stack.Screen name="Home" component={HomeScreen} />
            <Stack.Screen name="Profile" component={ProfileScreen} />
            <Stack.Screen name="Settings" component={SettingsScreen} />
          </>
        );
      }
    `,
    "utf8"
  );

  const genTool = flowTools().find((entry) => entry.name === "flow.generate_test_scenarios")!;
  const genRes = await genTool.handler(
    { goal: "Edit Profile navigation", maxScenarios: 6 },
    { config }
  );
  const genPayload = JSON.parse(
    genRes.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
  );
  assert.ok(genPayload.scenarios.length > 0);
  assert.match(JSON.stringify(genPayload.scenarios[0]), /Profile/i);

  const diffTool = flowTools().find((entry) => entry.name === "flow.select_scenarios_for_diff")!;
  const diffRes = await diffTool.handler(
    { changedFiles: ["src/HomeScreen.tsx"], maxScenarios: 10 },
    { config }
  );
  const diffPayload = JSON.parse(
    diffRes.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
  );

  assert.deepEqual(diffPayload.changedFiles, ["src/HomeScreen.tsx"]);
  assert.ok(diffPayload.impactedScreens.includes("HomeScreen"));
  assert.ok(diffPayload.impactedScreens.includes("LoginScreen"));
  assert.ok(diffPayload.impactedScreens.includes("ProfileScreen"));
  assert.equal(diffPayload.impactedScreens.includes("SettingsScreen"), false);
  assert.ok(diffPayload.impactedRoutes.includes("Home"));
  assert.ok(diffPayload.impactedRoutes.includes("Profile"));
  assert.ok(diffPayload.selectedScenarios.length > 0);
  assert.ok(diffPayload.skippedCount > 0);
});

test("flow.run_script type action supports css selector and -ios class chain locators", async () => {
  const seenLocators: Array<{ using: unknown; value: unknown }> = [];
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "POST" && request.path === "/session/s1/element") {
        seenLocators.push({ using: request.body.using, value: request.body.value });
        return new Response(
          JSON.stringify({ value: { "element-6066-11e4-a52e-4f735466cecf": "el-1" } })
        );
      }
      if (request.method === "POST" && request.path === "/session/s1/element/el-1/clear") {
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element/el-1/value") {
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = flowTools().find((entry) => entry.name === "flow.run_script")!;
    const result = await tool.handler(
      {
        sessionId: "s1",
        delayMs: 0,
        steps: [
          {
            action: "type",
            locator: { strategy: "css selector", value: "input[name='email']" },
            text: "qa@example.com",
            clearFirst: false
          },
          {
            action: "type",
            locator: {
              strategy: "-ios class chain",
              value: "**/XCUIElementTypeTextField[`name == 'search'`]"
            },
            text: "shoes",
            clearFirst: false
          },
          {
            action: "type",
            locator: {
              strategy: "-android viewtag",
              value: "promo_code_input"
            },
            text: "SAVE20",
            clearFirst: false
          }
        ]
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(payload.passed, true);
    assert.equal(payload.executed.length, 3);
    assert.ok(
      seenLocators.some(
        (entry) => entry.using === "css selector" && entry.value === "input[name='email']"
      )
    );
    assert.ok(
      seenLocators.some(
        (entry) =>
          entry.using === "-ios class chain" &&
          entry.value === "**/XCUIElementTypeTextField[`name == 'search'`]"
      )
    );
    assert.ok(
      seenLocators.some(
        (entry) => entry.using === "-android viewtag" && entry.value === "promo_code_input"
      )
    );
  } finally {
    await mock.close();
  }
});

test("flow.replay_to_checkpoint executes appium.hide_keyboard actions", async () => {
  let keyboardHidden = false;
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/source") {
        const xml = keyboardHidden
          ? `<hierarchy><node text="Ready Screen" resource-id="ready_root" /></hierarchy>`
          : `<hierarchy><node text="Form Screen" resource-id="form_root" /></hierarchy>`;
        return new Response(JSON.stringify({ value: xml }));
      }
      if (request.method === "POST" && request.path === "/session/s1/appium/device/hide_keyboard") {
        keyboardHidden = true;
        return new Response(JSON.stringify({ value: null }));
      }
      if (
        request.method === "GET" &&
        request.path === "/session/s1/appium/device/is_keyboard_shown"
      ) {
        return new Response(JSON.stringify({ value: !keyboardHidden }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const recordTool = flowTools().find((entry) => entry.name === "flow.record_checkpoint")!;
    const runTool = flowTools().find((entry) => entry.name === "flow.record_test_run")!;
    const replayTool = flowTools().find((entry) => entry.name === "flow.replay_to_checkpoint")!;

    await recordTool.handler(
      {
        testName: "keyboard-replay",
        checkpointId: "cp-form",
        name: "Form",
        source: `<hierarchy><node text="Form Screen" resource-id="form_root" /></hierarchy>`,
        actionsToNext: [{ tool: "appium.hide_keyboard", args: {} }]
      },
      { config }
    );
    await recordTool.handler(
      {
        testName: "keyboard-replay",
        checkpointId: "cp-ready",
        name: "Ready",
        source: `<hierarchy><node text="Ready Screen" resource-id="ready_root" /></hierarchy>`
      },
      { config }
    );
    await runTool.handler(
      {
        testName: "keyboard-replay",
        status: "passed",
        checkpointIds: ["cp-form", "cp-ready"]
      },
      { config }
    );

    const result = await replayTool.handler(
      {
        sessionId: "s1",
        testName: "keyboard-replay",
        targetCheckpointId: "cp-ready",
        delayMs: 0,
        verifyCheckpoints: true
      },
      { config }
    );
    const payload = JSON.parse(
      result.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
    );
    assert.equal(keyboardHidden, true);
    assert.equal(payload.executed.length, 1);
    assert.equal(payload.verifiedTargetReached, true);
  } finally {
    await mock.close();
  }
});
