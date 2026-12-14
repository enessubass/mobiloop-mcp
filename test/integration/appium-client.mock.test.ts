import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { appiumTools } from "../../src/tools/appium.js";
import { AppiumClient } from "../../src/utils/appium-client.js";
import { createTestConfig, startMockAppium } from "../helpers.js";

for (const state of ["hidden", "visible", "unsupported", "invalid", "stuck"]) {
  test(`keyboard dismissal handles ${state} without blind taps or back actions`, async () => {
    let hides = 0;
    const mock = await startMockAppium({
      respond: (request) => {
        if (request.path.endsWith("/is_keyboard_shown")) {
          if (state === "unsupported") {
            return new Response(
              JSON.stringify({ value: { error: "unknown command", message: "Unsupported" } }),
              { status: 404 }
            );
          }
          const value =
            state === "invalid" ? null : state === "stuck" || (state === "visible" && hides === 0);
          return new Response(JSON.stringify({ value }));
        }
        if (request.path.endsWith("/hide_keyboard")) {
          hides += 1;
          return new Response(JSON.stringify({ value: null }));
        }
        return undefined;
      }
    });
    try {
      const result = new AppiumClient({ serverUrl: mock.serverUrl }).hideKeyboard("s1");
      if (state === "hidden" || state === "visible") {
        assert.deepEqual(await result, { hidden: true, changed: state === "visible" });
      } else {
        await assert.rejects(
          result,
          state === "stuck"
            ? /remains visible/
            : state === "invalid"
              ? /Invalid keyboard/
              : /unknown command/
        );
      }
      assert.equal(hides, state === "visible" || state === "stuck" ? 1 : 0);
      assert.ok(
        mock.requests.every(
          (request) => !request.path.endsWith("/back") && !request.path.endsWith("/click")
        )
      );
    } finally {
      await mock.close();
    }
  });
}

test("session health uses the active source endpoint instead of deprecated session metadata", async () => {
  const mock = await startMockAppium();
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    assert.equal((await client.sessionHealth("s1")).healthy, true);
    assert.equal((await client.sessionHealth("missing")).healthy, false);
    assert.ok(
      !mock.requests.some((request) => request.method === "GET" && request.path === "/session/s1")
    );
  } finally {
    mock.close();
  }
});

test("AppiumClient focuses and reacquires a Flutter field before clearing and typing", async () => {
  let focused = false;
  let typed = false;
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.path === "/session/s1/element") {
        return new Response(
          JSON.stringify({
            value: {
              "element-6066-11e4-a52e-4f735466cecf": focused ? "focused-field" : "unfocused-field"
            }
          })
        );
      }
      if (request.path === "/session/s1/element/unfocused-field/click") {
        focused = true;
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.path === "/session/s1/element/focused-field/value") {
        typed = focused;
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await client.fillText("s1", { strategy: "text", value: "Password" }, "fixture");
    assert.equal(typed, true);
    assert.ok(
      mock.requests.some((request) => request.path === "/session/s1/element/focused-field/clear")
    );
    assert.equal(
      mock.requests.some((request) => request.path === "/session/s1/element/unfocused-field/value"),
      false
    );
  } finally {
    mock.close();
  }
});

for (const failure of ["transient-stale", "permanent-stale", "other-error"]) {
  test(`AppiumClient text entry handles ${failure} with bounded recovery`, async () => {
    let attempts = 0;
    const mock = await startMockAppium({
      respond: (request) => {
        if (request.path === "/session/s1/element") {
          return new Response(
            JSON.stringify({
              value: {
                "element-6066-11e4-a52e-4f735466cecf": attempts ? "focused-field" : "initial-field"
              }
            })
          );
        }
        if (request.path.endsWith("/value")) {
          attempts += 1;
          const failed = failure !== "transient-stale" || attempts === 1;
          return new Response(
            JSON.stringify({
              value: failed
                ? {
                    error:
                      failure === "other-error" ? "invalid argument" : "stale element reference",
                    message: "Fixture typing error"
                  }
                : null
            }),
            { status: failed ? 400 : 200 }
          );
        }
        return undefined;
      }
    });
    try {
      const client = new AppiumClient({ serverUrl: mock.serverUrl });
      const fill = client.fillText("s1", { strategy: "text", value: "Password" }, "fixture", {
        clearFirst: false
      });
      if (failure === "transient-stale") {
        await fill;
        assert.ok(
          mock.requests.some(
            (request) => request.path === "/session/s1/element/focused-field/value"
          )
        );
      } else {
        await assert.rejects(
          fill,
          failure === "other-error" ? /invalid argument/ : /stale element reference/
        );
      }
      assert.equal(attempts, failure === "other-error" ? 1 : 2);
    } finally {
      mock.close();
    }
  });
}

test("AppiumClient locates and taps Flutter Android inputs exposed only by their hint", async () => {
  const mock = await startMockAppium({
    respond: (request) => {
      if (!request.path.endsWith("/element")) return undefined;
      const found = String(request.body.value).includes("@hint='E-posta'");
      return new Response(
        JSON.stringify({
          value: found
            ? { "element-6066-11e4-a52e-4f735466cecf": "email-hint" }
            : { error: "no such element", message: "Input has only a hint" }
        }),
        { status: found ? 200 : 404 }
      );
    }
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    const input = await client.findElement("s1", { strategy: "text", value: "E-posta" });
    assert.equal(input, "email-hint");
    const target = await client.findTextTapTarget("s1", "E-posta", "exact");
    assert.equal(target.elementId, "email-hint");
    assert.equal(target.matchedAttribute, "any");
    assert.equal(target.matchType, "exact:clickable");
    await client.typeText("s1", input, "invalid");
    assert.ok(
      mock.requests.some((request) => request.path === "/session/s1/element/email-hint/value")
    );
  } finally {
    mock.close();
  }
});

test("AppiumClient uses exact-first tap matching before contains fallback", async () => {
  const mock = await startMockAppium();
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    const target = await client.findTextTapTarget("s1", "Giriş Yap", "auto");
    assert.equal(target.elementId, "login");
    assert.equal(target.matchType, "exact:clickable");
    assert.match(String(mock.requests[0]?.body.value), /@content-desc='Giriş Yap'/);
  } finally {
    await mock.close();
  }
});

test("AppiumClient maps native mobile locator strategy names to WebDriver strategy names", async () => {
  const mock = await startMockAppium();
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await client.findElement("s1", {
      strategy: "android uiautomator",
      value: 'new UiSelector().className("android.widget.EditText").instance(0)'
    });
    const request = mock.requests.at(-1);
    assert.equal(request?.body.using, "-android uiautomator");
  } finally {
    await mock.close();
  }
});

test("AppiumClient wraps direct W3C capabilities in the capabilities envelope", async () => {
  const mock = await startMockAppium();
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await client.createSession({
      alwaysMatch: { platformName: "Android", "appium:automationName": "UiAutomator2" },
      firstMatch: [{}]
    });
    assert.deepEqual(mock.requests.at(-1)?.body, {
      capabilities: {
        alwaysMatch: { platformName: "Android", "appium:automationName": "UiAutomator2" },
        firstMatch: [{}]
      }
    });
  } finally {
    await mock.close();
  }
});

test("AppiumClient enforces HTTP request timeout", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  try {
    const client = new AppiumClient({ serverUrl: "http://mock-appium.local", timeoutMs: 25 });
    await assert.rejects(client.pageSource("s1"), /timed out after 25ms/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AppiumClient handles non-JSON HTML error responses without SyntaxError", async () => {
  const mock = await startMockAppium({
    respond: () =>
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "content-type": "text/html" }
      })
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await assert.rejects(
      client.pageSource("s1"),
      /Appium GET \/session\/s1\/source failed \(502\):.*502 Bad Gateway/
    );
  } finally {
    mock.close();
  }
});

test("AppiumClient waitForVisible rethrows fatal session errors instead of returning found false", async () => {
  const mock = await startMockAppium({
    respond: () =>
      new Response(
        JSON.stringify({
          value: { error: "invalid session id", message: "Session is dead" }
        }),
        { status: 404 }
      )
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await assert.rejects(
      client.waitForVisible("dead", { strategy: "text", value: "Login" }, 100),
      /invalid session id/i
    );
  } finally {
    mock.close();
  }
});

test("AppiumClient findTextTapTarget bounds XPath queries to at most 5 tiers plus fallback", async () => {
  const mock = await startMockAppium({
    respond: (request) => {
      if (!request.path.endsWith("/element")) return undefined;
      return new Response(
        JSON.stringify({ value: { error: "no such element", message: "Missing" } }),
        { status: 404 }
      );
    }
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    await assert.rejects(client.findTextTapTarget("s1", "Nonexistent", "auto"), /no such element/);
    assert.equal(mock.requests.length, 6);
  } finally {
    mock.close();
  }
});

test("AppiumClient accessibilitySummary preserves deeper trees and bounds", async () => {
  const deepXml =
    "<l1><l2><l3><l4><l5><l6><l7><l8>" +
    '<android.widget.Button text="Deep CTA" clickable="true" bounds="[10,20][300,80]" />' +
    "</l8></l7></l6></l5></l4></l3></l2></l1>";
  const mock = await startMockAppium({
    respond: (request) =>
      request.path.endsWith("/source")
        ? new Response(JSON.stringify({ value: deepXml }))
        : undefined
  });
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    const summary = JSON.stringify(await client.accessibilitySummary("s1"));
    assert.match(summary, /Deep CTA/);
    assert.match(summary, /\[10,20\]\[300,80\]/);
  } finally {
    mock.close();
  }
});

test("appium.observe_screen returns MCP image content only when includeImage is true", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  try {
    const tool = appiumTools().find((entry) => entry.name === "appium.observe_screen")!;
    const withoutImage = await tool.handler({ sessionId: "s1" }, { config });
    assert.equal(withoutImage.content.length, 1);
    assert.equal(withoutImage.content[0].type, "text");

    const withImage = await tool.handler({ sessionId: "s1", includeImage: true }, { config });
    assert.equal(withImage.content.length, 2);
    assert.equal(withImage.content[0].type, "text");
    assert.equal(withImage.content[1].type, "image");
    assert.equal(
      "mimeType" in withImage.content[1] ? withImage.content[1].mimeType : "",
      "image/png"
    );
  } finally {
    mock.close();
  }
});

test("AppiumClient supports -ios class chain, css selector, and -android viewtag locator strategies", async () => {
  const mock = await startMockAppium();
  try {
    const client = new AppiumClient({ serverUrl: mock.serverUrl });
    const strategies = [
      {
        strategy: "-ios class chain" as const,
        value: "**/XCUIElementTypeButton[`label == 'Save'`]"
      },
      { strategy: "css selector" as const, value: "button.submit" },
      { strategy: "-android viewtag" as const, value: "login_cta" }
    ];
    for (const locator of strategies) {
      await client.findElement("s1", locator);
      const last = mock.requests.at(-1);
      assert.equal(last?.body.using, locator.strategy);
      assert.equal(last?.body.value, locator.value);
    }
  } finally {
    mock.close();
  }
});

test("appium.get_window_size, list_contexts, switch_context, and handle_alert tools work end-to-end", async () => {
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/window/rect") {
        return new Response(JSON.stringify({ value: { x: 0, y: 0, width: 390, height: 844 } }));
      }
      if (request.method === "GET" && request.path === "/session/s1/contexts") {
        return new Response(JSON.stringify({ value: ["NATIVE_APP", "WEBVIEW_com.demo"] }));
      }
      if (request.method === "POST" && request.path === "/session/s1/context") {
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "GET" && request.path === "/session/s1/alert/text") {
        return new Response(JSON.stringify({ value: "Allow notifications?" }));
      }
      if (
        request.method === "POST" &&
        (request.path === "/session/s1/alert/accept" ||
          request.path === "/session/s1/alert/dismiss")
      ) {
        return new Response(JSON.stringify({ value: null }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tools = new Map(appiumTools().map((tool) => [tool.name, tool]));
  try {
    const rectRes = await tools
      .get("appium.get_window_size")!
      .handler({ sessionId: "s1" }, { config });
    const rectJson = JSON.parse((rectRes.content[0] as { text: string }).text);
    assert.deepEqual(
      { x: rectJson.x, y: rectJson.y, width: rectJson.width, height: rectJson.height },
      { x: 0, y: 0, width: 390, height: 844 }
    );

    const ctxRes = await tools
      .get("appium.list_contexts")!
      .handler({ sessionId: "s1" }, { config });
    const ctxJson = JSON.parse((ctxRes.content[0] as { text: string }).text);
    assert.deepEqual(ctxJson.contexts, ["NATIVE_APP", "WEBVIEW_com.demo"]);

    const switchRes = await tools
      .get("appium.switch_context")!
      .handler({ sessionId: "s1", context: "WEBVIEW_com.demo" }, { config });
    const switchJson = JSON.parse((switchRes.content[0] as { text: string }).text);
    assert.equal(switchJson.switched, true);
    assert.deepEqual(mock.requests.find((r) => r.path === "/session/s1/context")?.body, {
      name: "WEBVIEW_com.demo"
    });

    const alertTextRes = await tools
      .get("appium.handle_alert")!
      .handler({ sessionId: "s1", action: "text" }, { config });
    assert.equal(
      JSON.parse((alertTextRes.content[0] as { text: string }).text).text,
      "Allow notifications?"
    );

    const acceptRes = await tools
      .get("appium.handle_alert")!
      .handler({ sessionId: "s1", action: "accept" }, { config });
    assert.equal(JSON.parse((acceptRes.content[0] as { text: string }).text).handled, true);

    const dismissRes = await tools
      .get("appium.handle_alert")!
      .handler({ sessionId: "s1", action: "dismiss" }, { config });
    assert.equal(JSON.parse((dismissRes.content[0] as { text: string }).text).handled, true);
  } finally {
    mock.close();
  }
});

test("appium.scroll_until_visible swipes until element appears and falls back when window/rect fails", async () => {
  let swipes = 0;
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/window/rect") {
        return new Response(
          JSON.stringify({ value: { error: "unknown command", message: "No rect" } }),
          { status: 404 }
        );
      }
      if (request.method === "POST" && request.path === "/session/s1/actions") {
        swipes += 1;
        return new Response(JSON.stringify({ value: null }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element") {
        if (swipes >= 2) {
          return new Response(
            JSON.stringify({ value: { "element-6066-11e4-a52e-4f735466cecf": "target-row" } })
          );
        }
        return new Response(
          JSON.stringify({ value: { error: "no such element", message: "Not yet visible" } }),
          { status: 404 }
        );
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tool = appiumTools().find((entry) => entry.name === "appium.scroll_until_visible")!;
  try {
    const res = await tool.handler(
      { sessionId: "s1", text: "Footer Item", direction: "down", maxSwipes: 5, durationMs: 300 },
      { config }
    );
    const json = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(json.found, true);
    assert.equal(json.swipesPerformed, 2);
    assert.equal(json.elementId, "target-row");
    assert.deepEqual(json.windowRect, { x: 0, y: 0, width: 1080, height: 1920 });
  } finally {
    mock.close();
  }
});

test("appium.scroll_until_visible returns found false after maxSwipes exhausted", async () => {
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.method === "GET" && request.path === "/session/s1/window/rect") {
        return new Response(JSON.stringify({ value: { x: 0, y: 0, width: 400, height: 800 } }));
      }
      if (request.method === "POST" && request.path === "/session/s1/element") {
        return new Response(
          JSON.stringify({ value: { error: "no such element", message: "Missing" } }),
          { status: 404 }
        );
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tool = appiumTools().find((entry) => entry.name === "appium.scroll_until_visible")!;
  try {
    const res = await tool.handler(
      {
        sessionId: "s1",
        locator: { strategy: "accessibility id", value: "never-here" },
        direction: "right",
        maxSwipes: 3
      },
      { config }
    );
    const json = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(json.found, false);
    assert.equal(json.swipesPerformed, 3);
    assert.deepEqual(json.windowRect, { x: 0, y: 0, width: 400, height: 800 });
  } finally {
    mock.close();
  }
});

test("appium.long_press sends W3C pointer actions with requested hold duration", async () => {
  const mock = await startMockAppium();
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tool = appiumTools().find((entry) => entry.name === "appium.long_press")!;
  try {
    const res = await tool.handler(
      { sessionId: "s1", x: 150, y: 320, durationMs: 1200 },
      { config }
    );
    const json = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(json.longPressed, true);
    const actionReq = mock.requests.find((r) => r.path === "/session/s1/actions");
    const pointer = (actionReq?.body.actions as Array<Record<string, unknown>>)[0];
    assert.deepEqual(pointer.actions, [
      { type: "pointerMove", duration: 0, x: 150, y: 320 },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 1200 },
      { type: "pointerUp", button: 0 }
    ]);
  } finally {
    mock.close();
  }
});

test("appium.start_recording_screen and stop_recording_screen write MP4 artifact to videos/", async () => {
  const fakeMp4 = Buffer.from("ftypisom-mock-video-bytes");
  const mock = await startMockAppium({
    respond: (request) => {
      if (request.path === "/session/s1/appium/start_recording_screen") {
        return new Response(JSON.stringify({ value: "" }));
      }
      if (request.path === "/session/s1/appium/stop_recording_screen") {
        return new Response(JSON.stringify({ value: fakeMp4.toString("base64") }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tools = new Map(appiumTools().map((tool) => [tool.name, tool]));
  try {
    const startRes = await tools
      .get("appium.start_recording_screen")!
      .handler({ sessionId: "s1", timeLimitSeconds: 90 }, { config });
    const startJson = JSON.parse((startRes.content[0] as { text: string }).text);
    assert.equal(startJson.recording, true);
    assert.deepEqual(mock.requests.find((r) => r.path.endsWith("/start_recording_screen"))?.body, {
      options: { timeLimit: 90 }
    });

    const stopRes = await tools
      .get("appium.stop_recording_screen")!
      .handler({ sessionId: "s1", prefix: "checkout-flow" }, { config });
    const stopJson = JSON.parse((stopRes.content[0] as { text: string }).text);
    assert.equal(stopJson.bytes, fakeMp4.length);
    assert.equal(path.basename(path.dirname(stopJson.videoPath)), "videos");
    assert.ok(stopJson.videoPath.endsWith(".mp4"));
    const saved = await fs.readFile(stopJson.videoPath);
    assert.deepEqual(saved, fakeMp4);
  } finally {
    mock.close();
  }
});

test("appium.app_lifecycle supports activate, terminate, background, open_url, and rejects unsafe URLs", async () => {
  const mock = await startMockAppium({
    respond: (request) => {
      if (
        request.path === "/session/s1/execute/sync" ||
        request.path === "/session/s1/appium/app/background" ||
        request.path === "/session/s1/url"
      ) {
        return new Response(JSON.stringify({ value: true }));
      }
      return undefined;
    }
  });
  const config = await createTestConfig({ appiumServerUrl: mock.serverUrl });
  const tool = appiumTools().find((entry) => entry.name === "appium.app_lifecycle")!;
  try {
    await tool.handler(
      { sessionId: "s1", action: "activate", appId: "com.example.app" },
      { config }
    );
    assert.deepEqual(mock.requests.at(-1)?.body, {
      script: "mobile: activateApp",
      args: [{ appId: "com.example.app", bundleId: "com.example.app" }]
    });

    await tool.handler(
      { sessionId: "s1", action: "terminate", appId: "com.example.app" },
      { config }
    );
    assert.deepEqual(mock.requests.at(-1)?.body, {
      script: "mobile: terminateApp",
      args: [{ appId: "com.example.app", bundleId: "com.example.app" }]
    });

    await tool.handler({ sessionId: "s1", action: "background", seconds: 5 }, { config });
    assert.equal(mock.requests.at(-1)?.path, "/session/s1/appium/app/background");
    assert.deepEqual(mock.requests.at(-1)?.body, { seconds: 5 });

    await tool.handler(
      {
        sessionId: "s1",
        action: "open_url",
        url: "myapp://product/42?ref=push&tab=specs",
        packageName: "com.example.app"
      },
      { config }
    );
    assert.deepEqual(mock.requests.at(-1)?.body, {
      script: "mobile: deepLink",
      args: [{ url: "myapp://product/42?ref=push&tab=specs", package: "com.example.app" }]
    });

    await tool.handler(
      { sessionId: "s1", action: "open_url", url: "https://example.com/welcome" },
      { config }
    );
    assert.equal(mock.requests.at(-1)?.path, "/session/s1/url");
    assert.deepEqual(mock.requests.at(-1)?.body, { url: "https://example.com/welcome" });

    await assert.rejects(
      tool.handler(
        { sessionId: "s1", action: "open_url", url: "myapp://open;rm -rf /" },
        { config }
      ),
      /disallowed shell|whitespace|control/i
    );
    await assert.rejects(
      tool.handler(
        { sessionId: "s1", action: "open_url", url: "myapp://open\nwhoami" },
        { config }
      ),
      /whitespace|control/i
    );
    await assert.rejects(
      tool.handler({ sessionId: "s1", action: "open_url", url: "not-a-url" }, { config }),
      /valid scheme/i
    );
  } finally {
    mock.close();
  }
});
