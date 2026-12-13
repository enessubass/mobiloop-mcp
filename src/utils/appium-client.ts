import fs from "node:fs/promises";
import { XMLParser } from "fast-xml-parser";
import { ServerConfig } from "../types.js";
import { writeArtifactBuffer, writeArtifactText } from "./artifacts.js";
import { redactText } from "./redaction.js";

export type LocatorStrategy =
  | "accessibility id"
  | "id"
  | "xpath"
  | "text"
  | "class name"
  | "android uiautomator"
  | "ios predicate string"
  | "-ios class chain"
  | "css selector"
  | "-android viewtag";

export interface Locator {
  strategy: LocatorStrategy;
  value: string;
}

export type TextMatchMode = "auto" | "exact" | "contains";

export interface TextTapTarget {
  elementId: string;
  matchType: string;
  matchedAttribute: string;
  matchedText: string;
  strategy: "xpath" | "text";
  selector: string;
}

export interface EvidenceArtifact {
  label: string;
  timestamp: string;
  screenshotPath?: string;
  sourcePath?: string;
  logPath?: string;
}

export interface AppiumRequestOptions {
  serverUrl: string;
  timeoutMs?: number;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

export class AppiumClient {
  constructor(private readonly options: AppiumRequestOptions) {}

  async createSession(
    capabilities: Record<string, unknown>
  ): Promise<{ sessionId: string; value: unknown }> {
    const body = capabilities.capabilities
      ? capabilities
      : capabilities.alwaysMatch || capabilities.firstMatch
        ? { capabilities }
        : { capabilities: { alwaysMatch: capabilities, firstMatch: [{}] } };
    const response = await this.request("POST", "/session", body);
    const sessionId = readSessionId(response);
    return { sessionId, value: response };
  }

  async deleteSession(sessionId: string): Promise<unknown> {
    return this.request("DELETE", `/session/${sessionId}`);
  }

  async pageSource(sessionId: string): Promise<string> {
    const value = await this.request("GET", `/session/${sessionId}/source`);
    if (typeof value !== "string") {
      throw new Error("Appium source response was not a string");
    }
    return value;
  }

  async screenshotBase64(sessionId: string): Promise<string> {
    const value = await this.request("GET", `/session/${sessionId}/screenshot`);
    if (typeof value !== "string") {
      throw new Error("Appium screenshot response was not a string");
    }
    return value;
  }

  async saveScreenshot(config: ServerConfig, sessionId: string, prefix: string): Promise<string> {
    const base64 = await this.screenshotBase64(sessionId);
    return writeArtifactBuffer(config, "screenshots", prefix, "png", Buffer.from(base64, "base64"));
  }

  async savePageSource(config: ServerConfig, sessionId: string, prefix: string): Promise<string> {
    const source = await this.pageSource(sessionId);
    return writeArtifactText(config, "sources", prefix, "xml", source);
  }

  async saveObservation(
    config: ServerConfig,
    sessionId: string,
    prefix: string
  ): Promise<EvidenceArtifact> {
    const timestamp = new Date().toISOString();
    const [screenshotPath, sourcePath] = await Promise.all([
      this.saveScreenshot(config, sessionId, prefix),
      this.savePageSource(config, sessionId, prefix)
    ]);
    return { label: prefix, timestamp, screenshotPath, sourcePath };
  }

  async findElement(sessionId: string, locator: Locator): Promise<string> {
    const using = locatorUsing(locator);
    const value = await this.request("POST", `/session/${sessionId}/element`, {
      using: using.using,
      value: using.value
    });
    return elementId(value);
  }

  async findElements(sessionId: string, locator: Locator): Promise<string[]> {
    const using = locatorUsing(locator);
    const value = await this.request("POST", `/session/${sessionId}/elements`, {
      using: using.using,
      value: using.value
    });
    if (!Array.isArray(value)) return [];
    return value.map(elementId);
  }

  async findTextTapTarget(
    sessionId: string,
    text: string,
    matchMode: TextMatchMode = "auto"
  ): Promise<TextTapTarget> {
    const literal = xpathLiteral(text);
    const attrs = ["content-desc", "text", "label", "name", "hint"];
    const exactPredicate = attrs.map((attr) => `@${attr}=${literal}`).join(" or ");
    const containsPredicate = attrs.map((attr) => `contains(@${attr}, ${literal})`).join(" or ");
    const candidates: Array<Omit<TextTapTarget, "elementId">> = [];

    if (matchMode !== "contains") {
      candidates.push(
        {
          matchType: "exact:clickable",
          matchedAttribute: "any",
          matchedText: text,
          strategy: "xpath",
          selector: `//*[@clickable='true' and (${exactPredicate})]`
        },
        {
          matchType: "exact:clickable-ancestor",
          matchedAttribute: "any",
          matchedText: text,
          strategy: "xpath",
          selector: `//*[@clickable='true' and .//*[${exactPredicate}]]`
        },
        {
          matchType: "exact",
          matchedAttribute: "any",
          matchedText: text,
          strategy: "xpath",
          selector: `//*[${exactPredicate}]`
        }
      );
    }

    if (matchMode !== "exact") {
      candidates.push(
        {
          matchType: "contains:clickable",
          matchedAttribute: "any",
          matchedText: text,
          strategy: "xpath",
          selector: `//*[@clickable='true' and (${containsPredicate})]`
        },
        {
          matchType: "contains:clickable-ancestor",
          matchedAttribute: "any",
          matchedText: text,
          strategy: "xpath",
          selector: `//*[@clickable='true' and .//*[${containsPredicate}]]`
        }
      );
    }

    for (const candidate of candidates) {
      try {
        const elementId = await this.findElement(sessionId, {
          strategy: "xpath",
          value: candidate.selector
        });
        return { ...candidate, elementId };
      } catch (error) {
        if (!isElementNotFoundError(error)) {
          throw error;
        }
        // Try the next, more permissive candidate.
      }
    }

    const elementId = await this.findElement(sessionId, { strategy: "text", value: text });
    return {
      elementId,
      matchType: "text-locator-fallback",
      matchedAttribute: "text",
      matchedText: text,
      strategy: "text",
      selector: text
    };
  }

  async clickElement(sessionId: string, element: string): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/element/${element}/click`, {});
  }

  async clearElement(sessionId: string, element: string): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/element/${element}/clear`, {});
  }

  async fillText(
    sessionId: string,
    locator: Locator,
    text: string,
    options: { clearFirst?: boolean; mode?: "sendKeys" | "setValue" | "adbKeyboard" } = {}
  ): Promise<void> {
    let element = await this.findElement(sessionId, locator);
    await this.clickElement(sessionId, element);
    element = await this.findElement(sessionId, locator);
    if (options.clearFirst ?? true) {
      await this.clearElement(sessionId, element);
      // Clearing a Flutter field can replace its native accessibility element on iOS.
      element = await this.findElement(sessionId, locator);
    }
    const enter = async (target: string): Promise<void> => {
      if (options.mode === "setValue") {
        await this.setElementValue(sessionId, target, text);
      } else if (options.mode === "adbKeyboard") {
        await this.adbInputText(sessionId, target, text);
      } else {
        await this.typeText(sessionId, target, text);
      }
    };
    try {
      await enter(element);
    } catch (error) {
      if (!(error instanceof Error) || !/stale element reference/i.test(error.message)) throw error;
      // Focusing a secure field can replace it again; retry only the rejected entry once.
      await enter(await this.findElement(sessionId, locator));
    }
  }

  async typeText(sessionId: string, element: string, text: string): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/element/${element}/value`, {
      text,
      value: [...text]
    });
  }

  async setElementValue(sessionId: string, element: string, text: string): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/appium/element/${element}/value`, {
      text,
      value: [...text]
    });
  }

  async adbInputText(sessionId: string, element: string, text: string): Promise<unknown> {
    await this.clickElement(sessionId, element);
    return this.executeScript(sessionId, "mobile: shell", [
      {
        command: "input",
        args: ["text", escapeAdbInputText(text)]
      }
    ]);
  }

  async back(sessionId: string): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/back`, {});
  }

  async hideKeyboard(sessionId: string): Promise<{ hidden: true; changed: boolean }> {
    const endpoint = `/session/${sessionId}/appium/device`;
    const shown = await this.request("GET", `${endpoint}/is_keyboard_shown`);
    if (typeof shown !== "boolean") throw new Error("Invalid keyboard visibility response");
    if (!shown) return { hidden: true, changed: false };
    await this.request("POST", `${endpoint}/hide_keyboard`, {});
    const deadline = Date.now() + 3000;
    do {
      const visible = await this.request("GET", `${endpoint}/is_keyboard_shown`);
      if (visible === false) return { hidden: true, changed: true };
      if (visible !== true) throw new Error("Invalid keyboard visibility response");
      await sleep(200);
    } while (Date.now() < deadline);
    throw new Error("Keyboard remains visible after hide request");
  }

  async pointerTap(sessionId: string, x: number, y: number): Promise<unknown> {
    return this.pointerAction(sessionId, [
      { type: "pointerMove", duration: 0, x, y },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 80 },
      { type: "pointerUp", button: 0 }
    ]);
  }

  async swipe(
    sessionId: string,
    startX: number,
    startY: number,
    endX: number,
    endY: number,
    durationMs: number
  ): Promise<unknown> {
    return this.pointerAction(sessionId, [
      { type: "pointerMove", duration: 0, x: startX, y: startY },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration: 50 },
      { type: "pointerMove", duration: durationMs, x: endX, y: endY },
      { type: "pointerUp", button: 0 }
    ]);
  }

  async getWindowRect(
    sessionId: string
  ): Promise<{ x: number; y: number; width: number; height: number }> {
    const value = await this.request("GET", `/session/${sessionId}/window/rect`);
    if (!value || typeof value !== "object") {
      throw new Error("Appium window rect response was invalid");
    }
    const rect = value as Record<string, unknown>;
    const x = typeof rect.x === "number" && Number.isFinite(rect.x) ? rect.x : 0;
    const y = typeof rect.y === "number" && Number.isFinite(rect.y) ? rect.y : 0;
    const width = rect.width;
    const height = rect.height;
    if (
      typeof width !== "number" ||
      !Number.isFinite(width) ||
      width <= 0 ||
      typeof height !== "number" ||
      !Number.isFinite(height) ||
      height <= 0
    ) {
      throw new Error("Appium window rect response was missing valid width and height");
    }
    return { x, y, width, height };
  }

  async listContexts(sessionId: string): Promise<string[]> {
    const value = await this.request("GET", `/session/${sessionId}/contexts`);
    if (!Array.isArray(value)) {
      throw new Error("Appium contexts response was not an array");
    }
    return value.filter((entry): entry is string => typeof entry === "string");
  }

  async switchContext(sessionId: string, name: string): Promise<void> {
    await this.request("POST", `/session/${sessionId}/context`, { name });
  }

  async getAlertText(sessionId: string): Promise<string> {
    const value = await this.request("GET", `/session/${sessionId}/alert/text`);
    if (typeof value !== "string") {
      throw new Error("Appium alert text response was not a string");
    }
    return value;
  }

  async acceptAlert(sessionId: string): Promise<void> {
    await this.request("POST", `/session/${sessionId}/alert/accept`, {});
  }

  async dismissAlert(sessionId: string): Promise<void> {
    await this.request("POST", `/session/${sessionId}/alert/dismiss`, {});
  }

  async longPress(sessionId: string, x: number, y: number, durationMs = 800): Promise<void> {
    const duration = Math.max(0, Math.min(Math.round(durationMs), 30_000));
    await this.pointerAction(sessionId, [
      { type: "pointerMove", duration: 0, x, y },
      { type: "pointerDown", button: 0 },
      { type: "pause", duration },
      { type: "pointerUp", button: 0 }
    ]);
  }

  async startRecordingScreen(
    sessionId: string,
    options?: Record<string, unknown>
  ): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/appium/start_recording_screen`, {
      options: options ?? {}
    });
  }

  async stopRecordingScreen(sessionId: string, options?: Record<string, unknown>): Promise<string> {
    const value = await this.request("POST", `/session/${sessionId}/appium/stop_recording_screen`, {
      options: options ?? {}
    });
    if (typeof value !== "string") {
      throw new Error("Appium stop_recording_screen response was not a base64 string");
    }
    return value;
  }

  async appLifecycle(
    sessionId: string,
    action: "activate" | "terminate" | "background" | "open_url",
    params: { appId?: string; seconds?: number; url?: string; packageName?: string }
  ): Promise<unknown> {
    if (action === "activate") {
      if (!params.appId) throw new Error("appId is required for activate action");
      return this.executeScript(sessionId, "mobile: activateApp", [
        { appId: params.appId, bundleId: params.appId }
      ]);
    }
    if (action === "terminate") {
      if (!params.appId) throw new Error("appId is required for terminate action");
      return this.executeScript(sessionId, "mobile: terminateApp", [
        { appId: params.appId, bundleId: params.appId }
      ]);
    }
    if (action === "background") {
      return this.request("POST", `/session/${sessionId}/appium/app/background`, {
        seconds: params.seconds ?? 3
      });
    }
    if (!params.url) throw new Error("url is required for open_url action");
    if (params.packageName) {
      return this.executeScript(sessionId, "mobile: deepLink", [
        { url: params.url, package: params.packageName }
      ]);
    }
    return this.request("POST", `/session/${sessionId}/url`, { url: params.url });
  }

  async waitForVisible(
    sessionId: string,
    locator: Locator,
    timeoutMs: number
  ): Promise<{ found: boolean; elementId?: string }> {
    const started = Date.now();
    do {
      try {
        const found = await this.findElement(sessionId, locator);
        return { found: true, elementId: found };
      } catch (error) {
        if (!isElementNotFoundError(error)) {
          throw error;
        }
        const remaining = timeoutMs - (Date.now() - started);
        if (remaining <= 0) break;
        await sleep(Math.min(500, remaining));
      }
    } while (Date.now() - started < timeoutMs);
    return { found: false };
  }

  async waitForAnyText(
    sessionId: string,
    texts: string[],
    timeoutMs: number
  ): Promise<{ found: boolean; matchedText?: string }> {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const source = await this.pageSource(sessionId);
      const matchedText = texts.find((text) => source.includes(text));
      if (matchedText) return { found: true, matchedText };
      await sleep(500);
    }
    return { found: false };
  }

  async waitForStableSource(
    sessionId: string,
    options: { timeoutMs: number; stableMs: number; intervalMs?: number }
  ): Promise<{ stable: boolean; observedMs: number }> {
    const started = Date.now();
    const intervalMs = options.intervalMs ?? 500;
    let previous = "";
    let stableSince = Date.now();
    while (Date.now() - started < options.timeoutMs) {
      const source = await this.pageSource(sessionId);
      if (source === previous) {
        if (Date.now() - stableSince >= options.stableMs) {
          return { stable: true, observedMs: Date.now() - started };
        }
      } else {
        previous = source;
        stableSince = Date.now();
      }
      await sleep(intervalMs);
    }
    return { stable: false, observedMs: Date.now() - started };
  }

  async sessionHealth(sessionId: string): Promise<{ healthy: boolean; detail: string }> {
    try {
      await this.pageSource(sessionId);
      return { healthy: true, detail: "session page source is reachable" };
    } catch (error) {
      return { healthy: false, detail: error instanceof Error ? error.message : String(error) };
    }
  }

  async accessibilitySummary(
    sessionId: string,
    options: { maxDepth?: number; includeBounds?: boolean } = {}
  ): Promise<unknown> {
    const source = await this.pageSource(sessionId);
    const parsed = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "",
      textNodeName: "#text"
    }).parse(source);
    const maxDepth = Math.max(1, Math.min(options.maxDepth ?? 12, 30));
    const includeBounds = options.includeBounds ?? true;
    return summarizeXml(parsed, 0, maxDepth, includeBounds);
  }

  private async pointerAction(
    sessionId: string,
    actions: Array<Record<string, unknown>>
  ): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/actions`, {
      actions: [
        {
          type: "pointer",
          id: "finger1",
          parameters: { pointerType: "touch" },
          actions
        }
      ]
    });
  }

  private async executeScript(
    sessionId: string,
    script: string,
    args: unknown[]
  ): Promise<unknown> {
    return this.request("POST", `/session/${sessionId}/execute/sync`, { script, args });
  }

  private async request(method: string, route: string, body?: unknown): Promise<unknown> {
    const url = appiumUrl(this.options.serverUrl, route);
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(url, {
        method,
        headers: body === undefined ? undefined : { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal
      });
      text = await response.text();
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`Appium ${method} ${route} timed out after ${timeoutMs}ms`, {
          cause: error
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new Error(
        `Appium ${method} ${route} failed (${response.status}): ${redactText(text.slice(0, 1000))}`
      );
    }
    let payload: unknown = {};
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch (error) {
        throw new Error(
          `Appium ${method} ${route} returned invalid JSON (${response.status}): ${redactText(text.slice(0, 500))}`,
          { cause: error }
        );
      }
    }
    if (payload && typeof payload === "object" && "value" in payload) {
      const value = (payload as { value: unknown }).value;
      if (isWebDriverError(value)) {
        throw new Error(`${value.error}: ${value.message}`);
      }
      return value;
    }
    return payload;
  }
}

export function locatorFromInput(input: Record<string, unknown>): Locator {
  const locator = input.locator;
  if (!locator || typeof locator !== "object" || Array.isArray(locator)) {
    throw new Error("locator must be an object");
  }
  const raw = locator as Record<string, unknown>;
  if (typeof raw.strategy !== "string" || typeof raw.value !== "string") {
    throw new Error("locator.strategy and locator.value are required strings");
  }
  return { strategy: raw.strategy as LocatorStrategy, value: raw.value };
}

export async function readFileIfExists(filePath: string): Promise<string | undefined> {
  return fs.readFile(filePath, "utf8").catch(() => undefined);
}

function appiumUrl(serverUrl: string, route: string): string {
  const base = new URL(serverUrl);
  const basePath = base.pathname.endsWith("/") ? base.pathname.slice(0, -1) : base.pathname;
  base.pathname = `${basePath}${route}`;
  return base.toString();
}

function readSessionId(response: unknown): string {
  if (response && typeof response === "object" && "sessionId" in response) {
    const sessionId = (response as { sessionId: unknown }).sessionId;
    if (typeof sessionId === "string" && sessionId.length > 0) return sessionId;
  }
  throw new Error("Could not read Appium sessionId");
}

function elementId(value: unknown): string {
  if (!value || typeof value !== "object") {
    throw new Error("Element response was empty");
  }
  const record = value as Record<string, unknown>;
  const id = record["element-6066-11e4-a52e-4f735466cecf"] ?? record.ELEMENT;
  if (typeof id !== "string") {
    throw new Error("Element id was missing from Appium response");
  }
  return id;
}

function locatorUsing(locator: Locator): { using: string; value: string } {
  if (locator.strategy === "text") {
    const value = xpathLiteral(locator.value);
    return {
      using: "xpath",
      value: `//*[@text=${value} or @label=${value} or @name=${value} or @hint=${value} or contains(@content-desc, ${value})]`
    };
  }
  if (locator.strategy === "android uiautomator") {
    return { using: "-android uiautomator", value: locator.value };
  }
  if (locator.strategy === "ios predicate string") {
    return { using: "-ios predicate string", value: locator.value };
  }
  if (locator.strategy === "-ios class chain") {
    return { using: "-ios class chain", value: locator.value };
  }
  if (locator.strategy === "css selector") {
    return { using: "css selector", value: locator.value };
  }
  if (locator.strategy === "-android viewtag") {
    return { using: "-android viewtag", value: locator.value };
  }
  return { using: locator.strategy, value: locator.value };
}

function xpathLiteral(value: string): string {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return `concat(${value
    .split("'")
    .map((part) => `'${part}'`)
    .join(`, "'", `)})`;
}

function escapeAdbInputText(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\s/g, "%s")
    .replace(/[&<>|;$'"`]/g, "\\$&");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isWebDriverError(value: unknown): value is { error: string; message: string } {
  return Boolean(
    value &&
    typeof value === "object" &&
    typeof (value as { error?: unknown }).error === "string" &&
    typeof (value as { message?: unknown }).message === "string"
  );
}

function isElementNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  if (
    /invalid session id|session not created|no such session|session deleted|unknown command|unsupported operation|timed out/i.test(
      message
    )
  ) {
    return false;
  }
  return /no such element|stale element reference|NoSuchElementError|cannot be found/i.test(
    message
  );
}

function summarizeXml(node: unknown, depth = 0, maxDepth = 12, includeBounds = true): unknown {
  if (depth > maxDepth) return "[truncated]";
  if (Array.isArray(node)) {
    return node.slice(0, 50).map((entry) => summarizeXml(entry, depth, maxDepth, includeBounds));
  }
  if (!node || typeof node !== "object") return node;
  const record = node as Record<string, unknown>;
  const summary: Record<string, unknown> = {};
  const keys = [
    "class",
    "type",
    "resource-id",
    "content-desc",
    "text",
    "label",
    "name",
    "value",
    "hint",
    "enabled",
    "visible",
    "accessible",
    "clickable",
    ...(includeBounds ? ["bounds", "rect", "x", "y", "width", "height"] : [])
  ];
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== "") summary[key] = record[key];
  }
  const childEntries = Object.entries(record)
    .filter(([key]) => !key.startsWith("@") && !["#text"].includes(key))
    .flatMap(([key, value]) =>
      typeof value === "object"
        ? [{ [key]: summarizeXml(value, depth + 1, maxDepth, includeBounds) }]
        : []
    );
  if (childEntries.length > 0) summary.children = childEntries.slice(0, 50);
  return summary;
}
