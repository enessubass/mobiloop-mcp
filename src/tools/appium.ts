import fs from "node:fs/promises";
import { Buffer } from "node:buffer";
import { AppiumClient, Locator, TextMatchMode, locatorFromInput } from "../utils/appium-client.js";
import { writeArtifactBuffer } from "../utils/artifacts.js";
import { McpTool, jsonResponse } from "../types.js";
import {
  arraySchema,
  booleanSchema,
  enumSchema,
  numberSchema,
  objectSchema,
  stringSchema
} from "../schema.js";
import {
  asObject,
  optionalBoolean,
  optionalNumber,
  optionalString,
  optionalStringArray,
  requireString,
  stringEnum,
  unknownJsonObject
} from "../utils/validation.js";

export function appiumTools(): McpTool[] {
  return [
    {
      name: "appium.create_session",
      description: "Create an Appium session. Pass W3C capabilities or raw capabilities object.",
      inputSchema: objectSchema(
        {
          serverUrl: stringSchema,
          capabilities: { type: "object", additionalProperties: true }
        },
        ["capabilities"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const capabilities = unknownJsonObject(args, "capabilities");
        const result = await new AppiumClient({ serverUrl }).createSession(capabilities);
        return jsonResponse({
          serverUrl,
          sessionId: result.sessionId,
          value: result.value as never
        });
      }
    },
    {
      name: "appium.delete_session",
      description: "Delete an Appium session.",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const value = await new AppiumClient({ serverUrl }).deleteSession(sessionId);
        return jsonResponse({ serverUrl, sessionId, value: value as never });
      }
    },
    {
      name: "appium.observe_screen",
      description:
        "Capture screenshot and page source for the current Appium session, optionally waiting for app UI readiness.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          prefix: stringSchema,
          waitForAnyText: arraySchema(stringSchema),
          waitForPackageIdle: booleanSchema,
          minWaitMs: numberSchema,
          stableMs: numberSchema,
          timeoutMs: numberSchema,
          includeImage: booleanSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const prefix = optionalString(args, "prefix") ?? "appium-observe";
        const includeImage = optionalBoolean(args, "includeImage") ?? false;
        const client = new AppiumClient({ serverUrl });
        const minWaitMs = Math.max(0, Math.min(optionalNumber(args, "minWaitMs") ?? 0, 30_000));
        if (minWaitMs > 0) await sleep(minWaitMs);
        const timeoutMs = Math.max(
          500,
          Math.min(optionalNumber(args, "timeoutMs") ?? 10_000, 120_000)
        );
        const waitForAnyText = optionalStringArray(args, "waitForAnyText") ?? [];
        const readiness: Record<string, unknown> = {};
        let passed = true;
        if (waitForAnyText.length > 0) {
          const result = await client.waitForAnyText(sessionId, waitForAnyText, timeoutMs);
          readiness.waitForAnyText = result;
          passed = passed && result.found;
        }
        if (optionalBoolean(args, "waitForPackageIdle") ?? false) {
          const result = await client.waitForStableSource(sessionId, {
            timeoutMs,
            stableMs: Math.max(500, Math.min(optionalNumber(args, "stableMs") ?? 1_000, 15_000))
          });
          readiness.waitForPackageIdle = result;
          passed = passed && result.stable;
        }
        const evidence = await client.saveObservation(config, sessionId, prefix);
        const payload = {
          serverUrl,
          sessionId,
          passed,
          screenshotPath: evidence.screenshotPath,
          sourcePath: evidence.sourcePath,
          evidence,
          readiness
        };
        if (includeImage && evidence.screenshotPath) {
          const imageBytes = await fs.readFile(evidence.screenshotPath);
          return {
            content: [
              { type: "text", text: JSON.stringify(payload, null, 2) },
              { type: "image", data: imageBytes.toString("base64"), mimeType: "image/png" }
            ]
          };
        }
        return jsonResponse(payload);
      }
    },
    {
      name: "appium.get_page_source",
      description: "Return raw Appium page source XML.",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const source = await new AppiumClient({ serverUrl }).pageSource(sessionId);
        return jsonResponse({ serverUrl, sessionId, source });
      }
    },
    {
      name: "appium.get_accessibility_tree",
      description: "Return a compact accessibility summary parsed from page source.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          maxDepth: numberSchema,
          includeBounds: booleanSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const maxDepth = optionalNumber(args, "maxDepth");
        const includeBounds = optionalBoolean(args, "includeBounds");
        const tree = await new AppiumClient({ serverUrl }).accessibilitySummary(sessionId, {
          maxDepth,
          includeBounds
        });
        return jsonResponse({ serverUrl, sessionId, tree: tree as never });
      }
    },
    {
      name: "appium.tap_by_text",
      description:
        "Tap a visible element by text with exact-first matching before contains fallback.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          text: stringSchema,
          matchMode: stringSchema,
          timeoutMs: numberSchema
        },
        ["sessionId", "text"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const text = requireString(args, "text");
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 10_000;
        const matchMode = stringEnum(
          args,
          "matchMode",
          ["auto", "exact", "contains"] as const,
          "auto"
        );
        const client = new AppiumClient({ serverUrl });
        const wait = await client.waitForVisible(
          sessionId,
          { strategy: "text", value: text },
          timeoutMs
        );
        if (!wait.found) throw new Error(`Text not visible: ${text}`);
        const tapTarget = await client.findTextTapTarget(
          sessionId,
          text,
          matchMode as TextMatchMode
        );
        await client.clickElement(sessionId, tapTarget.elementId);
        return jsonResponse({
          serverUrl,
          sessionId,
          tapped: true,
          text,
          matchMode,
          target: tapTarget as never
        });
      }
    },
    {
      name: "appium.tap_by_accessibility_id",
      description: "Tap by accessibility id.",
      inputSchema: objectSchema(
        { sessionId: stringSchema, serverUrl: stringSchema, accessibilityId: stringSchema },
        ["sessionId", "accessibilityId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const accessibilityId = requireString(args, "accessibilityId");
        const client = new AppiumClient({ serverUrl });
        const element = await client.findElement(sessionId, {
          strategy: "accessibility id",
          value: accessibilityId
        });
        await client.clickElement(sessionId, element);
        return jsonResponse({ serverUrl, sessionId, tapped: true, accessibilityId });
      }
    },
    {
      name: "appium.tap_by_resource_id",
      description: "Tap by Android resource id or Appium id locator.",
      inputSchema: objectSchema(
        { sessionId: stringSchema, serverUrl: stringSchema, resourceId: stringSchema },
        ["sessionId", "resourceId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const resourceId = requireString(args, "resourceId");
        const client = new AppiumClient({ serverUrl });
        const element = await client.findElement(sessionId, { strategy: "id", value: resourceId });
        await client.clickElement(sessionId, element);
        return jsonResponse({ serverUrl, sessionId, tapped: true, resourceId });
      }
    },
    {
      name: "appium.tap_coordinates",
      description: "Tap screen coordinates. Use only when semantic locators are unavailable.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          x: numberSchema,
          y: numberSchema
        },
        ["sessionId", "x", "y"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const x = optionalNumber(args, "x");
        const y = optionalNumber(args, "y");
        if (x === undefined || y === undefined) throw new Error("x and y are required");
        await new AppiumClient({ serverUrl }).pointerTap(sessionId, x, y);
        return jsonResponse({ serverUrl, sessionId, tapped: true, x, y });
      }
    },
    {
      name: "appium.hide_keyboard",
      description:
        "Hide a visible software keyboard and verify it is hidden; never sends a generic back action.",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const result = await new AppiumClient({ serverUrl }).hideKeyboard(sessionId);
        return jsonResponse({ serverUrl, sessionId, ...result });
      }
    },
    {
      name: "appium.type_text",
      description:
        "Type text into an element located by accessibility id, id, xpath, text, or native selector.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          locator: extendedLocatorSchema(),
          text: stringSchema,
          mode: stringSchema,
          clearFirst: booleanSchema
        },
        ["sessionId", "locator", "text"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const text = requireString(args, "text");
        const clearFirst = optionalBoolean(args, "clearFirst") ?? true;
        const mode = stringEnum(
          args,
          "mode",
          ["sendKeys", "setValue", "adbKeyboard"] as const,
          "sendKeys"
        );
        const locator = locatorFromInput(args);
        const client = new AppiumClient({ serverUrl });
        await client.fillText(sessionId, locator, text, { clearFirst, mode });
        return jsonResponse({
          serverUrl,
          sessionId,
          typed: true,
          locator: locator as never,
          clearFirst,
          mode
        });
      }
    },
    {
      name: "appium.swipe",
      description: "Perform a touch swipe by coordinates.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          startX: numberSchema,
          startY: numberSchema,
          endX: numberSchema,
          endY: numberSchema,
          durationMs: numberSchema
        },
        ["sessionId", "startX", "startY", "endX", "endY"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const startX = optionalNumber(args, "startX");
        const startY = optionalNumber(args, "startY");
        const endX = optionalNumber(args, "endX");
        const endY = optionalNumber(args, "endY");
        const durationMs = optionalNumber(args, "durationMs") ?? 500;
        if ([startX, startY, endX, endY].some((value) => value === undefined)) {
          throw new Error("startX, startY, endX, endY are required");
        }
        await new AppiumClient({ serverUrl }).swipe(
          sessionId,
          startX!,
          startY!,
          endX!,
          endY!,
          durationMs
        );
        return jsonResponse({
          serverUrl,
          sessionId,
          swiped: true,
          startX,
          startY,
          endX,
          endY,
          durationMs
        });
      }
    },
    {
      name: "appium.go_back",
      description: "Send Android/iOS back navigation to the Appium session.",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        await new AppiumClient({ serverUrl }).back(sessionId);
        return jsonResponse({ serverUrl, sessionId, back: true });
      }
    },
    {
      name: "appium.wait_for_visible",
      description: "Wait until a locator becomes visible.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          locator: extendedLocatorSchema(),
          timeoutMs: numberSchema
        },
        ["sessionId", "locator"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 10_000;
        const locator = locatorFromInput(args);
        const result = await new AppiumClient({ serverUrl }).waitForVisible(
          sessionId,
          locator,
          timeoutMs
        );
        return jsonResponse({
          serverUrl,
          sessionId,
          locator: locator as never,
          timeoutMs,
          ...result
        });
      }
    },
    {
      name: "appium.assert_visible",
      description:
        "Assert that a locator is visible. Returns passed false instead of throwing when not visible.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          locator: extendedLocatorSchema(),
          timeoutMs: numberSchema
        },
        ["sessionId", "locator"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 5_000;
        const locator = locatorFromInput(args);
        const result = await new AppiumClient({ serverUrl }).waitForVisible(
          sessionId,
          locator,
          timeoutMs
        );
        return jsonResponse({
          passed: result.found,
          serverUrl,
          sessionId,
          locator: locator as never,
          timeoutMs
        });
      }
    },
    {
      name: "appium.assert_not_visible",
      description: "Assert that a locator is not visible within timeout.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          serverUrl: stringSchema,
          locator: extendedLocatorSchema(),
          timeoutMs: numberSchema
        },
        ["sessionId", "locator"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const timeoutMs = optionalNumber(args, "timeoutMs") ?? 2_000;
        const locator = locatorFromInput(args);
        const result = await new AppiumClient({ serverUrl }).waitForVisible(
          sessionId,
          locator,
          timeoutMs
        );
        return jsonResponse({
          passed: !result.found,
          serverUrl,
          sessionId,
          locator: locator as never,
          timeoutMs
        });
      }
    },
    {
      name: "appium.get_window_size",
      description: "Get the current session window rectangle (x, y, width, height).",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const rect = await new AppiumClient({ serverUrl }).getWindowRect(sessionId);
        return jsonResponse({ serverUrl, sessionId, ...rect });
      }
    },
    {
      name: "appium.list_contexts",
      description: "List available Appium contexts (NATIVE_APP, WEBVIEW_*, etc.).",
      inputSchema: objectSchema({ sessionId: stringSchema, serverUrl: stringSchema }, [
        "sessionId"
      ]),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const contexts = await new AppiumClient({ serverUrl }).listContexts(sessionId);
        return jsonResponse({ serverUrl, sessionId, contexts });
      }
    },
    {
      name: "appium.switch_context",
      description: "Switch the active Appium context (e.g. NATIVE_APP or WEBVIEW_*).",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          context: stringSchema,
          serverUrl: stringSchema
        },
        ["sessionId", "context"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const context = requireString(args, "context");
        await new AppiumClient({ serverUrl }).switchContext(sessionId, context);
        return jsonResponse({ serverUrl, sessionId, context, switched: true });
      }
    },
    {
      name: "appium.handle_alert",
      description: "Read alert text, accept, or dismiss an active native alert dialog.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          action: enumSchema(["text", "accept", "dismiss"]),
          serverUrl: stringSchema
        },
        ["sessionId", "action"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const action = stringEnum(args, "action", ["text", "accept", "dismiss"] as const);
        const client = new AppiumClient({ serverUrl });
        if (action === "text") {
          const text = await client.getAlertText(sessionId);
          return jsonResponse({ serverUrl, sessionId, action, text });
        }
        if (action === "accept") {
          await client.acceptAlert(sessionId);
          return jsonResponse({ serverUrl, sessionId, action, handled: true });
        }
        await client.dismissAlert(sessionId);
        return jsonResponse({ serverUrl, sessionId, action, handled: true });
      }
    },
    {
      name: "appium.scroll_until_visible",
      description:
        "Scroll the screen in a direction until a locator or text becomes visible, up to maxSwipes.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          locator: extendedLocatorSchema(),
          text: stringSchema,
          direction: enumSchema(["down", "up", "left", "right"]),
          maxSwipes: numberSchema,
          durationMs: numberSchema,
          timeoutMs: numberSchema,
          serverUrl: stringSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const text = optionalString(args, "text");
        let targetLocator: Locator;
        if (args.locator !== undefined && args.locator !== null) {
          targetLocator = locatorFromInput(args);
        } else if (text && text.length > 0) {
          targetLocator = { strategy: "text", value: text };
        } else {
          throw new Error("Either locator or text is required");
        }
        const direction = stringEnum(
          args,
          "direction",
          ["down", "up", "left", "right"] as const,
          "down"
        );
        const maxSwipes = Math.max(
          1,
          Math.min(Math.round(optionalNumber(args, "maxSwipes") ?? 6), 20)
        );
        const durationMs = Math.max(
          100,
          Math.min(Math.round(optionalNumber(args, "durationMs") ?? 450), 5_000)
        );
        const timeoutMs = Math.max(
          500,
          Math.min(Math.round(optionalNumber(args, "timeoutMs") ?? 30_000), 120_000)
        );
        const client = new AppiumClient({ serverUrl });
        let windowRect = { x: 0, y: 0, width: 1080, height: 1920 };
        try {
          windowRect = await client.getWindowRect(sessionId);
        } catch {
          // Fall back to default 1080x1920 viewport if window/rect is unavailable.
        }
        const coords = computeScrollSwipe(windowRect, direction);
        const started = Date.now();
        let swipesPerformed = 0;
        for (let attempt = 0; attempt <= maxSwipes; attempt += 1) {
          const check = await client.waitForVisible(sessionId, targetLocator, 0);
          if (check.found) {
            return jsonResponse({
              serverUrl,
              sessionId,
              found: true,
              swipesPerformed,
              elementId: check.elementId,
              direction,
              windowRect
            });
          }
          if (attempt === maxSwipes || Date.now() - started >= timeoutMs) {
            break;
          }
          await client.swipe(
            sessionId,
            coords.startX,
            coords.startY,
            coords.endX,
            coords.endY,
            durationMs
          );
          swipesPerformed += 1;
        }
        return jsonResponse({
          serverUrl,
          sessionId,
          found: false,
          swipesPerformed,
          direction,
          windowRect
        });
      }
    },
    {
      name: "appium.long_press",
      description: "Perform a W3C touch pointer long press at screen coordinates.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          x: numberSchema,
          y: numberSchema,
          durationMs: numberSchema,
          serverUrl: stringSchema
        },
        ["sessionId", "x", "y"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const x = optionalNumber(args, "x");
        const y = optionalNumber(args, "y");
        if (x === undefined || y === undefined) throw new Error("x and y are required");
        const durationMs = optionalNumber(args, "durationMs") ?? 800;
        await new AppiumClient({ serverUrl }).longPress(sessionId, x, y, durationMs);
        return jsonResponse({ serverUrl, sessionId, longPressed: true, x, y, durationMs });
      }
    },
    {
      name: "appium.start_recording_screen",
      description: "Start recording the device screen during an Appium session.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          timeLimitSeconds: numberSchema,
          serverUrl: stringSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const rawTimeLimit = optionalNumber(args, "timeLimitSeconds");
        const timeLimit =
          rawTimeLimit !== undefined
            ? Math.max(1, Math.min(Math.round(rawTimeLimit), 1800))
            : undefined;
        const options = timeLimit !== undefined ? { timeLimit } : undefined;
        const value = await new AppiumClient({ serverUrl }).startRecordingScreen(
          sessionId,
          options
        );
        return jsonResponse({
          serverUrl,
          sessionId,
          recording: true,
          timeLimitSeconds: timeLimit,
          value: value as never
        });
      }
    },
    {
      name: "appium.stop_recording_screen",
      description: "Stop screen recording and save the MP4 video artifact.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          prefix: stringSchema,
          serverUrl: stringSchema
        },
        ["sessionId"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const prefix = optionalString(args, "prefix") ?? "appium-recording";
        const base64 = await new AppiumClient({ serverUrl }).stopRecordingScreen(sessionId);
        const buffer = Buffer.from(base64, "base64");
        const videoPath = await writeArtifactBuffer(config, "videos", prefix, "mp4", buffer);
        return jsonResponse({
          serverUrl,
          sessionId,
          videoPath,
          bytes: buffer.length
        });
      }
    },
    {
      name: "appium.app_lifecycle",
      description:
        "Control app lifecycle in an Appium session: activate, terminate, background, or open_url.",
      inputSchema: objectSchema(
        {
          sessionId: stringSchema,
          action: enumSchema(["activate", "terminate", "background", "open_url"]),
          appId: stringSchema,
          seconds: numberSchema,
          url: stringSchema,
          packageName: stringSchema,
          serverUrl: stringSchema
        },
        ["sessionId", "action"]
      ),
      async handler(input, { config }) {
        const args = asObject(input);
        const serverUrl = optionalString(args, "serverUrl") ?? config.appiumServerUrl;
        const sessionId = requireString(args, "sessionId");
        const action = stringEnum(args, "action", [
          "activate",
          "terminate",
          "background",
          "open_url"
        ] as const);
        const appId = optionalString(args, "appId");
        const seconds = optionalNumber(args, "seconds");
        const rawUrl = optionalString(args, "url");
        const packageName = optionalString(args, "packageName");
        if ((action === "activate" || action === "terminate") && !appId) {
          throw new Error(`appId is required for ${action}`);
        }
        if (action === "background" && seconds !== undefined && (seconds < 0 || seconds > 300)) {
          throw new Error("seconds must be between 0 and 300");
        }
        let validatedUrl: string | undefined;
        if (action === "open_url") {
          if (!rawUrl) throw new Error("url is required for open_url");
          validatedUrl = validateDeepLinkUrl(rawUrl);
        }
        const value = await new AppiumClient({ serverUrl }).appLifecycle(sessionId, action, {
          appId,
          seconds,
          url: validatedUrl,
          packageName
        });
        return jsonResponse({
          serverUrl,
          sessionId,
          action,
          appId,
          seconds: action === "background" ? (seconds ?? 3) : seconds,
          url: validatedUrl,
          packageName,
          value: value as never
        });
      }
    }
  ];
}

function extendedLocatorSchema() {
  return objectSchema(
    {
      strategy: enumSchema([
        "accessibility id",
        "id",
        "xpath",
        "text",
        "class name",
        "android uiautomator",
        "ios predicate string",
        "-ios class chain",
        "css selector",
        "-android viewtag"
      ]),
      value: stringSchema
    },
    ["strategy", "value"]
  );
}

function computeScrollSwipe(
  rect: { x: number; y: number; width: number; height: number },
  direction: "down" | "up" | "left" | "right"
): { startX: number; startY: number; endX: number; endY: number } {
  const centerX = Math.round(rect.x + rect.width * 0.5);
  const centerY = Math.round(rect.y + rect.height * 0.5);
  const topY = Math.round(rect.y + rect.height * 0.25);
  const bottomY = Math.round(rect.y + rect.height * 0.75);
  const leftX = Math.round(rect.x + rect.width * 0.2);
  const rightX = Math.round(rect.x + rect.width * 0.8);
  if (direction === "down") {
    return { startX: centerX, startY: bottomY, endX: centerX, endY: topY };
  }
  if (direction === "up") {
    return { startX: centerX, startY: topY, endX: centerX, endY: bottomY };
  }
  if (direction === "right") {
    return { startX: rightX, startY: centerY, endX: leftX, endY: centerY };
  }
  return { startX: leftX, startY: centerY, endX: rightX, endY: centerY };
}

function validateDeepLinkUrl(url: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed !== url) {
    throw new Error("url must be a non-empty string without leading or trailing whitespace");
  }
  if (hasControlOrWhitespace(url)) {
    throw new Error("url must not contain whitespace or control characters");
  }
  if (/[`$;|<>\\'"()]/.test(url)) {
    throw new Error("url contains disallowed shell characters");
  }
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/.test(url)) {
    throw new Error("url must start with a valid scheme such as https:// or myapp://");
  }
  try {
    new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  return url;
}

function hasControlOrWhitespace(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return /\s/.test(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
