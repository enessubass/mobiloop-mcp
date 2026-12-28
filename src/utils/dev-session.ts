import crypto from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { spawn } from "cross-spawn";
import { ServerConfig } from "../types.js";
import { writeArtifactText } from "./artifacts.js";
import { redactText } from "./redaction.js";

export type DevSessionKind = "flutter" | "react-native" | "expo";
export type DevPackageManager = "pnpm" | "yarn" | "bun" | "npm";

export const MAX_DEV_SESSIONS = 4;
export const MAX_LOG_LINES = 200;

const DEFAULT_METRO_PORT = 8081;
const MIN_METRO_PORT = 1024;
const MAX_METRO_PORT = 65535;
const DEFAULT_WAIT_READY_MS = 15_000;
const MIN_WAIT_READY_MS = 500;
const MAX_WAIT_READY_MS = 120_000;
const DEFAULT_RELOAD_TIMEOUT_MS = 15_000;
const GRACEFUL_STOP_MS = 300;
const SIGTERM_GRACE_MS = 1_500;
const SIGKILL_GRACE_MS = 500;

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:@-]+$/;

export interface StartDevSessionOptions {
  kind: DevSessionKind;
  projectDir: string;
  deviceId?: string;
  sessionId?: string;
  metroPort?: number;
  waitReadyMs?: number;
  packageManager?: DevPackageManager;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  config: ServerConfig;
}

export interface DevSessionHandle {
  sessionId: string;
  kind: DevSessionKind;
  projectDir: string;
  pid: number | undefined;
  ready: boolean;
  appId?: string;
  metroPort?: number;
  deviceId?: string;
  startedAt: string;
  recentLogs: string[];
}

export interface DevSessionSummary extends DevSessionHandle {
  exited: boolean;
  exitCode: number | null;
}

export interface TriggerHotReloadOptions {
  sessionId: string;
  fullRestart?: boolean;
  timeoutMs?: number;
}

export interface HotReloadResult {
  sessionId: string;
  kind: DevSessionKind;
  reloaded: boolean;
  mode: "hot_reload" | "full_restart";
  transport: "flutter-daemon" | "flutter-stdin" | "metro-http" | "metro-http+stdin" | "metro-stdin";
  durationMs: number;
  message?: string;
  recentLogs: string[];
}

export interface StopDevSessionOptions {
  sessionId: string;
  config: ServerConfig;
}

export interface StopDevSessionResult {
  sessionId: string;
  stopped: boolean;
  exitCode: number | null;
  logPath: string;
}

interface PendingDaemonRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ManagedDevSession {
  sessionId: string;
  kind: DevSessionKind;
  projectDir: string;
  deviceId?: string;
  metroPort?: number;
  startedAt: string;
  child: ChildProcess;
  config: ServerConfig;
  ready: boolean;
  exited: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  appId?: string;
  nextRequestId: number;
  logs: string[];
  stdoutRemainder: string;
  stderrRemainder: string;
  pendingRequests: Map<number, PendingDaemonRequest>;
  readyWaiters: Set<() => void>;
  exitWaiters: Set<() => void>;
}

const sessions = new Map<string, ManagedDevSession>();

let exitCleanupRegistered = false;

function ensureExitCleanup(): void {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.once("exit", () => {
    for (const session of sessions.values()) {
      if (!session.exited) {
        killProcessGroup(session.child, "SIGTERM");
      }
    }
    sessions.clear();
  });
}

export function defaultDevCommand(options: {
  kind: DevSessionKind;
  deviceId?: string;
  metroPort: number;
  packageManager?: DevPackageManager;
}): { command: string; args: string[] } {
  if (options.kind === "flutter") {
    return {
      command: "flutter",
      args: ["run", "--machine", ...(options.deviceId ? ["-d", options.deviceId] : [])]
    };
  }
  if (options.kind === "expo") {
    return {
      command: "npx",
      args: ["expo", "start", "--port", String(options.metroPort)]
    };
  }
  if (options.packageManager) {
    const args =
      options.packageManager === "npm"
        ? ["start", "--", "--port", String(options.metroPort)]
        : ["start", "--port", String(options.metroPort)];
    return {
      command: options.packageManager,
      args
    };
  }
  return {
    command: "npx",
    args: ["react-native", "start", "--port", String(options.metroPort)]
  };
}

export async function startDevSession(options: StartDevSessionOptions): Promise<DevSessionHandle> {
  if (sessions.size >= MAX_DEV_SESSIONS) {
    throw new Error(
      `Maximum active dev sessions (${MAX_DEV_SESSIONS}) reached. Stop an existing session before starting a new one.`
    );
  }

  const sessionId = validateSessionId(options.sessionId);
  if (sessions.has(sessionId)) {
    throw new Error(`Dev session '${sessionId}' is already active`);
  }

  const deviceId = validateDeviceId(options.deviceId);
  const validatedPort = validateMetroPort(options.metroPort);
  const metroPort =
    options.kind === "react-native" || options.kind === "expo" ? validatedPort : undefined;
  const waitReadyMs = clampDuration(
    options.waitReadyMs,
    DEFAULT_WAIT_READY_MS,
    MIN_WAIT_READY_MS,
    MAX_WAIT_READY_MS,
    "waitReadyMs"
  );

  const cmd = options.command
    ? { command: options.command, args: options.args ?? [] }
    : defaultDevCommand({
        kind: options.kind,
        deviceId,
        metroPort: validatedPort,
        packageManager: options.packageManager
      });

  ensureExitCleanup();

  const child = spawn(cmd.command, cmd.args, {
    cwd: options.projectDir,
    env: { ...process.env, ...options.env },
    detached: process.platform !== "win32",
    stdio: ["pipe", "pipe", "pipe"]
  });

  const session: ManagedDevSession = {
    sessionId,
    kind: options.kind,
    projectDir: options.projectDir,
    deviceId,
    metroPort,
    startedAt: new Date().toISOString(),
    child,
    config: options.config,
    ready: false,
    exited: false,
    exitCode: null,
    signal: null,
    nextRequestId: 0,
    logs: [],
    stdoutRemainder: "",
    stderrRemainder: "",
    pendingRequests: new Map(),
    readyWaiters: new Set(),
    exitWaiters: new Set()
  };

  sessions.set(sessionId, session);

  let spawnError: Error | undefined;
  let rejectSpawn: ((error: Error) => void) | undefined;

  child.on("error", (error) => {
    const wrapped = new Error(`Failed to start dev session '${sessionId}': ${error.message}`, {
      cause: error
    });
    spawnError = wrapped;
    session.exited = true;
    rejectPendingRequests(session, wrapped);
    sessions.delete(sessionId);
    notifyExitWaiters(session);
    if (rejectSpawn) {
      rejectSpawn(wrapped);
    }
  });

  child.stdout?.on("data", (chunk: Buffer) => {
    consumeStreamChunk(session, "stdout", chunk.toString("utf8"));
  });

  child.stderr?.on("data", (chunk: Buffer) => {
    consumeStreamChunk(session, "stderr", chunk.toString("utf8"));
  });

  child.on("close", (code, signal) => {
    flushStreamRemainders(session);
    session.exited = true;
    session.exitCode = code;
    session.signal = signal;
    const exitError = new Error(
      `Dev session '${sessionId}' exited (code: ${code ?? signal ?? "unknown"})`
    );
    rejectPendingRequests(session, exitError);
    notifyReadyWaiters(session);
    notifyExitWaiters(session);
  });

  await new Promise<void>((resolve, reject) => {
    if (spawnError) {
      reject(spawnError);
      return;
    }
    if (session.ready || session.exited) {
      resolve();
      return;
    }

    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.readyWaiters.delete(onStateChange);
      rejectSpawn = undefined;
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    };

    const onStateChange = (): void => {
      if (session.ready || session.exited) {
        finish();
      }
    };

    rejectSpawn = (error: Error) => finish(error);
    session.readyWaiters.add(onStateChange);

    const timer = setTimeout(() => {
      finish();
    }, waitReadyMs);
    timer.unref();
  });

  return toHandle(session);
}

export async function triggerHotReload(options: TriggerHotReloadOptions): Promise<HotReloadResult> {
  const startedAt = Date.now();
  const session = sessions.get(options.sessionId);
  if (!session) {
    throw new Error(`Unknown dev session: ${options.sessionId}`);
  }
  if (session.exited) {
    throw new Error(
      `Dev session '${options.sessionId}' has already exited (code: ${session.exitCode ?? session.signal ?? "unknown"})`
    );
  }

  const fullRestart = options.fullRestart ?? false;
  const timeoutMs = clampDuration(
    options.timeoutMs,
    DEFAULT_RELOAD_TIMEOUT_MS,
    MIN_WAIT_READY_MS,
    MAX_WAIT_READY_MS,
    "timeoutMs"
  );
  const mode: "hot_reload" | "full_restart" = fullRestart ? "full_restart" : "hot_reload";

  if (session.kind === "flutter") {
    if (session.appId) {
      const response = await sendFlutterDaemonRequest(
        session,
        "app.restart",
        { appId: session.appId, fullRestart, pause: false },
        timeoutMs
      );
      if (response.error !== undefined && response.error !== null) {
        throw new Error(
          `Flutter ${mode} failed: ${typeof response.error === "string" ? response.error : JSON.stringify(response.error)}`
        );
      }
      const resultObj = isRecord(response.result) ? response.result : undefined;
      const code = typeof resultObj?.code === "number" ? resultObj.code : 0;
      const message = typeof resultObj?.message === "string" ? resultObj.message : undefined;
      if (code !== 0) {
        throw new Error(`Flutter ${mode} failed (code ${code})${message ? `: ${message}` : ""}`);
      }
      return {
        sessionId: session.sessionId,
        kind: session.kind,
        reloaded: true,
        mode,
        transport: "flutter-daemon",
        durationMs: Date.now() - startedAt,
        message,
        recentLogs: [...session.logs]
      };
    }

    if (!writeStdin(session, fullRestart ? "R\n" : "r\n")) {
      throw new Error(`Dev session '${session.sessionId}' stdin is not writable`);
    }
    return {
      sessionId: session.sessionId,
      kind: session.kind,
      reloaded: true,
      mode,
      transport: "flutter-stdin",
      durationMs: Date.now() - startedAt,
      recentLogs: [...session.logs]
    };
  }

  const metroPort = session.metroPort ?? DEFAULT_METRO_PORT;
  let httpOk = false;
  let httpError: unknown;
  try {
    const response = await fetch(`http://127.0.0.1:${metroPort}/reload`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs)
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.ok) {
      httpOk = true;
    } else {
      httpError = new Error(`Metro /reload responded with HTTP ${response.status}`);
    }
  } catch (error) {
    httpError = error;
  }

  if (!httpOk && !writeStdin(session, "r\n")) {
    const detail = httpError instanceof Error ? httpError.message : String(httpError ?? "failed");
    throw new Error(
      `Failed to trigger Metro reload on port ${metroPort} and stdin is not writable: ${detail}`,
      httpError instanceof Error ? { cause: httpError } : undefined
    );
  }

  const transport = httpOk ? "metro-http" : "metro-stdin";

  return {
    sessionId: session.sessionId,
    kind: session.kind,
    reloaded: true,
    mode,
    transport,
    durationMs: Date.now() - startedAt,
    recentLogs: [...session.logs]
  };
}

export async function stopDevSession(
  options: StopDevSessionOptions
): Promise<StopDevSessionResult> {
  const session = sessions.get(options.sessionId);
  if (!session) {
    throw new Error(`Unknown dev session: ${options.sessionId}`);
  }
  sessions.delete(options.sessionId);

  await terminateSessionProcess(session);

  const logContent = session.logs.length > 0 ? `${session.logs.join("\n")}\n` : "";
  const logPath = await writeArtifactText(
    options.config,
    "build",
    `dev-session-${session.sessionId}`,
    "log",
    logContent
  );

  return {
    sessionId: session.sessionId,
    stopped: true,
    exitCode: session.exitCode,
    logPath
  };
}

export function listDevSessions(): DevSessionSummary[] {
  return [...sessions.values()].map((session) => ({
    ...toHandle(session),
    exited: session.exited,
    exitCode: session.exitCode
  }));
}

export async function stopAllDevSessions(): Promise<void> {
  const active = [...sessions.values()];
  sessions.clear();
  await Promise.all(active.map((session) => terminateSessionProcess(session)));
}

async function terminateSessionProcess(session: ManagedDevSession): Promise<void> {
  rejectPendingRequests(
    session,
    new Error(`Dev session '${session.sessionId}' was stopped before responding`)
  );

  if (!session.exited) {
    if (session.kind === "flutter" && session.appId) {
      const id = ++session.nextRequestId;
      writeStdin(
        session,
        `${JSON.stringify([{ id, method: "app.stop", params: { appId: session.appId } }])}\n`
      );
    } else {
      writeStdin(session, "q\n");
    }
    await waitForSessionExit(session, GRACEFUL_STOP_MS);
  }

  if (!session.exited) {
    killProcessGroup(session.child, "SIGTERM");
    await waitForSessionExit(session, SIGTERM_GRACE_MS);
  }

  if (!session.exited) {
    killProcessGroup(session.child, "SIGKILL");
    await waitForSessionExit(session, SIGKILL_GRACE_MS);
  }

  try {
    session.child.stdin?.end();
  } catch {
    // Ignore already closed stdin.
  }
}

function sendFlutterDaemonRequest(
  session: ManagedDevSession,
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
): Promise<Record<string, unknown>> {
  const id = ++session.nextRequestId;
  const payload = `${JSON.stringify([{ id, method, params }])}\n`;

  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pendingRequests.delete(id);
      reject(
        new Error(
          `Timed out waiting ${timeoutMs}ms for Flutter daemon response to ${method} (id=${id})`
        )
      );
    }, timeoutMs);
    timer.unref();

    session.pendingRequests.set(id, { resolve, reject, timer });

    if (!writeStdin(session, payload)) {
      clearTimeout(timer);
      session.pendingRequests.delete(id);
      reject(new Error(`Dev session '${session.sessionId}' stdin is not writable`));
    }
  });
}

function consumeStreamChunk(
  session: ManagedDevSession,
  stream: "stdout" | "stderr",
  chunk: string
): void {
  const combined =
    (stream === "stdout" ? session.stdoutRemainder : session.stderrRemainder) + chunk;
  const lines = combined.split(/\r?\n/);
  const remainder = lines.pop() ?? "";
  if (stream === "stdout") {
    session.stdoutRemainder = remainder;
  } else {
    session.stderrRemainder = remainder;
  }
  for (const line of lines) {
    handleOutputLine(session, line);
  }
}

function flushStreamRemainders(session: ManagedDevSession): void {
  if (session.stdoutRemainder.length > 0) {
    const line = session.stdoutRemainder;
    session.stdoutRemainder = "";
    handleOutputLine(session, line);
  }
  if (session.stderrRemainder.length > 0) {
    const line = session.stderrRemainder;
    session.stderrRemainder = "";
    handleOutputLine(session, line);
  }
}

function handleOutputLine(session: ManagedDevSession, rawLine: string): void {
  const cleanLine = stripAnsi(rawLine);
  if (cleanLine.length === 0) return;

  const storedLine = session.config.redactArtifacts ? redactText(cleanLine) : cleanLine;
  session.logs.push(storedLine);
  if (session.logs.length > MAX_LOG_LINES) {
    session.logs.splice(0, session.logs.length - MAX_LOG_LINES);
  }

  if (session.kind === "flutter") {
    for (const msg of parseFlutterMachineLine(cleanLine)) {
      if (typeof msg.event === "string") {
        const params = isRecord(msg.params) ? msg.params : undefined;
        if (
          (msg.event === "app.start" || msg.event === "app.started") &&
          typeof params?.appId === "string" &&
          params.appId.length > 0
        ) {
          session.appId = params.appId;
        }
        if (msg.event === "app.started") {
          markReady(session);
        }
      }
      if (typeof msg.id === "number") {
        const pending = session.pendingRequests.get(msg.id);
        if (pending) {
          session.pendingRequests.delete(msg.id);
          clearTimeout(pending.timer);
          pending.resolve(msg);
        }
      }
    }
    return;
  }

  if (isMetroReadyLine(cleanLine)) {
    markReady(session);
  }
}

function parseFlutterMachineLine(line: string): Array<Record<string, unknown>> {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[") && !trimmed.startsWith("{")) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      return parsed.filter(isRecord);
    }
    if (isRecord(parsed)) {
      return [parsed];
    }
    return [];
  } catch {
    return [];
  }
}

function isMetroReadyLine(line: string): boolean {
  return (
    /Welcome to Metro/i.test(line) ||
    /Metro waiting on/i.test(line) ||
    /Waiting on https?:\/\//i.test(line)
  );
}

function markReady(session: ManagedDevSession): void {
  if (session.ready) return;
  session.ready = true;
  notifyReadyWaiters(session);
}

function notifyReadyWaiters(session: ManagedDevSession): void {
  for (const waiter of [...session.readyWaiters]) {
    waiter();
  }
}

function notifyExitWaiters(session: ManagedDevSession): void {
  for (const waiter of [...session.exitWaiters]) {
    waiter();
  }
}

function waitForSessionExit(session: ManagedDevSession, timeoutMs: number): Promise<void> {
  if (session.exited) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.exitWaiters.delete(onExit);
      resolve();
    };
    const onExit = (): void => {
      if (session.exited) finish();
    };
    session.exitWaiters.add(onExit);
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
  });
}

function rejectPendingRequests(session: ManagedDevSession, error: Error): void {
  for (const [id, pending] of session.pendingRequests.entries()) {
    clearTimeout(pending.timer);
    session.pendingRequests.delete(id);
    pending.reject(error);
  }
}

function writeStdin(session: ManagedDevSession, data: string): boolean {
  const stdin = session.child.stdin;
  if (!stdin || stdin.destroyed || !stdin.writable) {
    return false;
  }
  try {
    stdin.write(data);
    return true;
  } catch {
    return false;
  }
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return;
      }
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may have already exited.
  }
}

function toHandle(session: ManagedDevSession): DevSessionHandle {
  return {
    sessionId: session.sessionId,
    kind: session.kind,
    projectDir: session.projectDir,
    pid: session.child.pid,
    ready: session.ready,
    ...(session.appId !== undefined ? { appId: session.appId } : {}),
    ...(session.metroPort !== undefined ? { metroPort: session.metroPort } : {}),
    ...(session.deviceId !== undefined ? { deviceId: session.deviceId } : {}),
    startedAt: session.startedAt,
    recentLogs: [...session.logs]
  };
}

function validateSessionId(sessionId?: string): string {
  if (sessionId === undefined) {
    return `dev-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  }
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(
      `Invalid sessionId '${sessionId}': must contain only letters, numbers, dashes, or underscores (1-64 chars)`
    );
  }
  return sessionId;
}

function validateMetroPort(metroPort?: number): number {
  if (metroPort === undefined) return DEFAULT_METRO_PORT;
  if (!Number.isInteger(metroPort) || metroPort < MIN_METRO_PORT || metroPort > MAX_METRO_PORT) {
    throw new Error(
      `Invalid metroPort '${metroPort}': must be an integer between ${MIN_METRO_PORT} and ${MAX_METRO_PORT}`
    );
  }
  return metroPort;
}

function validateDeviceId(deviceId?: string): string | undefined {
  if (deviceId === undefined) return undefined;
  if (deviceId.length === 0 || deviceId.startsWith("-") || !DEVICE_ID_PATTERN.test(deviceId)) {
    throw new Error(`Invalid deviceId: ${deviceId}`);
  }
  return deviceId;
}

function clampDuration(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string
): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`${name} must be a finite number`);
  }
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function stripAnsi(value: string): string {
  const escape = String.fromCharCode(27);
  return value.replace(new RegExp(`${escape}\\[[0-9;]*m`, "g"), "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
