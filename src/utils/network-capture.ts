import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http, { IncomingMessage, Server, ServerResponse } from "node:http";
import { ServerConfig } from "../types.js";
import { assertApiAllowed } from "./api-allowlist.js";
import { writeArtifactJson } from "./artifacts.js";
import { resolveWorkspacePathAllowArtifacts } from "./path-guard.js";
import { redactText } from "./redaction.js";

const MAX_BODY_PREVIEW_BYTES = 256 * 1024;
const MAX_REQUEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_STORED_EXCHANGES = 500;
const UPSTREAM_TIMEOUT_MS = 30_000;

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "accept-encoding",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "upgrade"
]);

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "upgrade"
]);

const SENSITIVE_HEADER_PATTERN =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|x-auth-token|x-access-token|x-csrf-token|x-session-token|x-secret|proxy-authenticate|www-authenticate)$/i;

const SENSITIVE_HEADER_SUBSTRING_PATTERN = /(?:token|secret|api[-_]?key|password|cookie)/i;

export interface CapturedExchange {
  id: number;
  timestamp: string;
  method: string;
  path: string;
  targetUrl: string;
  status: number;
  durationMs: number;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  requestBodyPreview: string;
  responseBodyPreview: string;
  truncated: boolean;
  error?: string;
}

export interface NetworkCaptureSession {
  captureId: string;
  listenUrl: string;
  port: number;
  targetOrigin: string;
  startedAt: string;
  exchanges: CapturedExchange[];
  droppedCount: number;
  close(): Promise<void>;
}

export interface StartNetworkCaptureOptions {
  targetOrigin: string;
  port?: number;
  captureId?: string;
}

export interface NetworkCaptureArtifact {
  kind: "mobiloop-network-capture";
  captureId: string;
  targetOrigin: string;
  startedAt: string;
  stoppedAt: string;
  totalCaptured: number;
  droppedCount: number;
  exchanges: CapturedExchange[];
}

export interface StopNetworkCaptureResult {
  captureId: string;
  stopped: true;
  totalCaptured: number;
  artifactPath: string;
}

export interface ReadCapturedExchangesResult {
  source: "active_session" | "artifact_file";
  captureId?: string;
  artifactPath?: string;
  totalCaptured: number;
  droppedCount: number;
  exchanges: CapturedExchange[];
}

interface InternalCaptureSession extends NetworkCaptureSession {
  server: Server;
  nextExchangeId: number;
  closed: boolean;
}

const activeSessions = new Map<string, InternalCaptureSession>();

export async function startNetworkCapture(
  config: ServerConfig,
  options: StartNetworkCaptureOptions
): Promise<NetworkCaptureSession> {
  const normalizedOrigin = normalizeAndValidateTargetOrigin(options.targetOrigin, config);
  const requestedPort = validatePort(options.port);
  const captureId = normalizeCaptureId(options.captureId);

  if (activeSessions.has(captureId)) {
    throw new Error(`Network capture session already active: ${captureId}`);
  }

  const startedAt = new Date().toISOString();
  const exchanges: CapturedExchange[] = [];

  const sessionHolder: { current?: InternalCaptureSession } = {};

  const server = http.createServer((req, res) => {
    res.on("error", () => {
      // Ignore client disconnect errors (EPIPE/ECONNRESET) so they never crash the MCP server.
    });
    const active = sessionHolder.current;
    if (!active) {
      if (!res.writableEnded && !res.destroyed) {
        res.statusCode = 503;
        res.end("Capture session initializing");
      }
      return;
    }
    void handleProxyRequest(req, res, active, config);
  });

  const boundPort = await listenOnLoopback(server, requestedPort);
  server.unref();
  const listenUrl = `http://127.0.0.1:${boundPort}`;

  const closeServer = async (): Promise<void> => {
    const active = sessionHolder.current;
    if (!active || active.closed) return;
    active.closed = true;
    activeSessions.delete(captureId);
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections?.();
    });
  };

  const session: InternalCaptureSession = {
    captureId,
    listenUrl,
    port: boundPort,
    targetOrigin: normalizedOrigin,
    startedAt,
    exchanges,
    droppedCount: 0,
    nextExchangeId: 1,
    closed: false,
    server,
    close: closeServer
  };

  sessionHolder.current = session;
  activeSessions.set(captureId, session);
  return session;
}

export function getNetworkCaptureSession(captureId: string): NetworkCaptureSession | undefined {
  return activeSessions.get(captureId);
}

export async function stopNetworkCapture(
  captureId: string,
  config: ServerConfig
): Promise<StopNetworkCaptureResult> {
  const session = activeSessions.get(captureId);
  if (!session) {
    throw new Error(`Unknown or already stopped network capture session: ${captureId}`);
  }

  await session.close();

  const totalCaptured = session.exchanges.length + session.droppedCount;
  const payload: NetworkCaptureArtifact = {
    kind: "mobiloop-network-capture",
    captureId: session.captureId,
    targetOrigin: session.targetOrigin,
    startedAt: session.startedAt,
    stoppedAt: new Date().toISOString(),
    totalCaptured,
    droppedCount: session.droppedCount,
    exchanges: session.exchanges
  };

  const artifactPath = await writeArtifactJson(config, "network", session.captureId, payload);
  return {
    captureId: session.captureId,
    stopped: true,
    totalCaptured,
    artifactPath
  };
}

export async function stopAllNetworkCaptures(): Promise<void> {
  const sessions = [...activeSessions.values()];
  await Promise.all(sessions.map((session) => session.close().catch(() => undefined)));
}

export async function readCapturedExchanges(
  captureIdOrPath: string,
  config: ServerConfig
): Promise<ReadCapturedExchangesResult> {
  const active = activeSessions.get(captureIdOrPath);
  if (active) {
    return {
      source: "active_session",
      captureId: active.captureId,
      totalCaptured: active.exchanges.length + active.droppedCount,
      droppedCount: active.droppedCount,
      exchanges: [...active.exchanges]
    };
  }

  const resolvedPath = resolveWorkspacePathAllowArtifacts(config, captureIdOrPath);
  const rawText = await fs.readFile(resolvedPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid network capture artifact JSON at ${resolvedPath}`, { cause: error });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid network capture artifact format at ${resolvedPath}`);
  }

  const record = parsed as Record<string, unknown>;
  if (record.kind !== undefined && record.kind !== "mobiloop-network-capture") {
    throw new Error(
      `Unsupported network capture artifact kind "${String(record.kind)}" at ${resolvedPath}`
    );
  }

  if (!Array.isArray(record.exchanges)) {
    throw new Error(`Network capture artifact is missing exchanges array at ${resolvedPath}`);
  }

  const exchanges = record.exchanges as CapturedExchange[];
  const droppedCount = typeof record.droppedCount === "number" ? record.droppedCount : 0;
  const totalCaptured =
    typeof record.totalCaptured === "number" ? record.totalCaptured : exchanges.length;

  return {
    source: "artifact_file",
    captureId: typeof record.captureId === "string" ? record.captureId : undefined,
    artifactPath: resolvedPath,
    totalCaptured,
    droppedCount,
    exchanges
  };
}

async function handleProxyRequest(
  req: IncomingMessage,
  res: ServerResponse,
  session: InternalCaptureSession,
  config: ServerConfig
): Promise<void> {
  const startedAtMs = Date.now();
  const timestamp = new Date(startedAtMs).toISOString();
  const method = (req.method ?? "GET").toUpperCase();
  const rawPath = req.url && req.url.length > 0 ? req.url : "/";
  const shouldRedact = config.redactArtifacts;

  if (!rawPath.startsWith("/")) {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "Only origin-form request paths are allowed" }));
    return;
  }

  let targetUrlObj: URL;
  try {
    targetUrlObj = new URL(`${session.targetOrigin}${rawPath}`);
  } catch {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "Invalid request path" }));
    return;
  }

  if (targetUrlObj.origin !== session.targetOrigin) {
    res.statusCode = 400;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: "Target origin mismatch" }));
    return;
  }

  const targetUrl = targetUrlObj.toString();
  const capturedRequestHeaders = captureIncomingHeaders(req.headers, shouldRedact);

  let requestBodyBuffer: Buffer;
  let requestBodyTooLarge: boolean;
  try {
    const readReq = await readIncomingBody(req, MAX_REQUEST_BODY_BYTES);
    requestBodyBuffer = readReq.buffer;
    requestBodyTooLarge = readReq.exceededLimit;
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    recordExchange(session, {
      timestamp,
      method,
      path: maybeRedact(rawPath, shouldRedact),
      targetUrl: maybeRedact(targetUrl, shouldRedact),
      status: 400,
      durationMs: Date.now() - startedAtMs,
      requestHeaders: capturedRequestHeaders,
      responseHeaders: {},
      requestBodyPreview: "",
      responseBodyPreview: "",
      truncated: false,
      error: maybeRedact(errorMessage, shouldRedact)
    });
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Failed to read request body" }));
    }
    return;
  }

  const requestTruncated = requestBodyBuffer.length > MAX_BODY_PREVIEW_BYTES || requestBodyTooLarge;
  const requestPreviewRaw = requestBodyBuffer.subarray(0, MAX_BODY_PREVIEW_BYTES).toString("utf8");
  const requestBodyPreview = maybeRedact(requestPreviewRaw, shouldRedact);

  if (requestBodyTooLarge) {
    const errorMessage = `Request body exceeded ${MAX_REQUEST_BODY_BYTES} bytes limit`;
    recordExchange(session, {
      timestamp,
      method,
      path: maybeRedact(rawPath, shouldRedact),
      targetUrl: maybeRedact(targetUrl, shouldRedact),
      status: 413,
      durationMs: Date.now() - startedAtMs,
      requestHeaders: capturedRequestHeaders,
      responseHeaders: {},
      requestBodyPreview,
      responseBodyPreview: "",
      truncated: true,
      error: errorMessage
    });
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.statusCode = 413;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: errorMessage }));
    }
    return;
  }

  const forwardHeaders = buildForwardRequestHeaders(req.headers);
  const canSendBody = method !== "GET" && method !== "HEAD" && requestBodyBuffer.length > 0;

  try {
    const upstreamResponse = await fetch(targetUrl, {
      method,
      headers: forwardHeaders,
      body: canSendBody ? Uint8Array.from(requestBodyBuffer) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)
    });

    const capturedResponseHeaders = captureUpstreamHeaders(upstreamResponse.headers, shouldRedact);
    writeUpstreamHeadersToResponse(upstreamResponse, res);

    const { previewText: rawResponsePreview, truncated: responseTruncated } =
      await forwardUpstreamBodyAndCapturePreview(upstreamResponse, res, MAX_BODY_PREVIEW_BYTES);

    const responseBodyPreview = maybeRedact(rawResponsePreview, shouldRedact);

    recordExchange(session, {
      timestamp,
      method,
      path: maybeRedact(rawPath, shouldRedact),
      targetUrl: maybeRedact(targetUrl, shouldRedact),
      status: upstreamResponse.status,
      durationMs: Date.now() - startedAtMs,
      requestHeaders: capturedRequestHeaders,
      responseHeaders: capturedResponseHeaders,
      requestBodyPreview,
      responseBodyPreview,
      truncated: requestTruncated || responseTruncated
    });

    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  } catch (error) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    recordExchange(session, {
      timestamp,
      method,
      path: maybeRedact(rawPath, shouldRedact),
      targetUrl: maybeRedact(targetUrl, shouldRedact),
      status: 502,
      durationMs: Date.now() - startedAtMs,
      requestHeaders: capturedRequestHeaders,
      responseHeaders: {},
      requestBodyPreview,
      responseBodyPreview: "",
      truncated: requestTruncated,
      error: maybeRedact(errorMessage, shouldRedact)
    });

    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "Upstream request failed", detail: errorMessage }));
    } else if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

function recordExchange(
  session: InternalCaptureSession,
  entry: Omit<CapturedExchange, "id">
): void {
  const exchange: CapturedExchange = {
    id: session.nextExchangeId,
    ...entry
  };
  session.nextExchangeId += 1;

  if (session.exchanges.length >= MAX_STORED_EXCHANGES) {
    session.exchanges.shift();
    session.droppedCount += 1;
  }
  session.exchanges.push(exchange);
}

function normalizeAndValidateTargetOrigin(targetOrigin: string, config: ServerConfig): string {
  let parsed: URL;
  try {
    parsed = new URL(targetOrigin);
  } catch (error) {
    throw new Error(`Invalid targetOrigin URL: ${targetOrigin}`, { cause: error });
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    throw new Error(`Unsupported targetOrigin protocol: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error("targetOrigin must not contain embedded credentials");
  }

  assertApiAllowed(parsed.origin, config.apiAllowlist);
  return parsed.origin;
}

function validatePort(port: number | undefined): number {
  if (port === undefined) return 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`port must be an integer between 0 and 65535, got: ${port}`);
  }
  return port;
}

function normalizeCaptureId(captureId: string | undefined): string {
  if (captureId === undefined) {
    return `capture-${Date.now()}-${randomUUID().slice(0, 8)}`;
  }
  const trimmed = captureId.trim();
  if (trimmed.length === 0) {
    throw new Error("captureId must not be empty");
  }
  return trimmed;
}

function listenOnLoopback(server: Server, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Failed to determine bound loopback port"));
        return;
      }
      resolve(address.port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function parseConnectionHeaderTokens(connectionValue: string | string[] | undefined): Set<string> {
  const tokens = new Set<string>();
  if (!connectionValue) return tokens;
  const raw = Array.isArray(connectionValue) ? connectionValue.join(",") : connectionValue;
  for (const part of raw.split(",")) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed.length > 0) {
      tokens.add(trimmed);
    }
  }
  return tokens;
}

function buildForwardRequestHeaders(headers: http.IncomingHttpHeaders): Headers {
  const connectionTokens = parseConnectionHeaderTokens(headers.connection);
  const forwarded = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || connectionTokens.has(lower)) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const entry of value) {
        forwarded.append(key, entry);
      }
    } else {
      forwarded.set(key, value);
    }
  }
  return forwarded;
}

function writeUpstreamHeadersToResponse(upstreamResponse: Response, res: ServerResponse): void {
  if (res.headersSent || res.writableEnded || res.destroyed) return;
  res.statusCode = upstreamResponse.status;
  const connectionTokens = parseConnectionHeaderTokens(
    upstreamResponse.headers.get("connection") ?? undefined
  );

  for (const [key, value] of upstreamResponse.headers.entries()) {
    const lower = key.toLowerCase();
    if (
      lower === "set-cookie" ||
      HOP_BY_HOP_RESPONSE_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    res.setHeader(key, value);
  }

  const setCookies =
    typeof upstreamResponse.headers.getSetCookie === "function"
      ? upstreamResponse.headers.getSetCookie()
      : [];
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }
}

async function readIncomingBody(
  req: IncomingMessage,
  maxBytes: number
): Promise<{ buffer: Buffer; exceededLimit: boolean }> {
  if (req.aborted || (req.destroyed && !req.complete)) {
    throw new Error("Client aborted request body");
  }

  return new Promise<{ buffer: Buffer; exceededLimit: boolean }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let exceededLimit = false;
    let settled = false;
    let ended = false;

    const cleanup = (): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };

    const finishResolve = (value: { buffer: Buffer; exceededLimit: boolean }): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      chunks.length = 0;
      cleanup();
      reject(error);
    };

    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        exceededLimit = true;
        return;
      }
      chunks.push(buf);
    };

    const onEnd = (): void => {
      ended = true;
      finishResolve({
        buffer: Buffer.concat(chunks),
        exceededLimit
      });
    };

    const onError = (error: Error): void => {
      finishReject(error);
    };

    const onAborted = (): void => {
      finishReject(new Error("Client aborted request body"));
    };

    const onClose = (): void => {
      if (!req.complete && !ended) {
        finishReject(new Error("Client closed connection before request body completed"));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.once("aborted", onAborted);
    req.once("close", onClose);
  });
}

async function forwardUpstreamBodyAndCapturePreview(
  upstreamResponse: Response,
  res: ServerResponse,
  maxPreviewBytes: number
): Promise<{ previewText: string; truncated: boolean }> {
  if (!upstreamResponse.body) {
    return { previewText: "", truncated: false };
  }

  const reader = upstreamResponse.body.getReader();
  const previewChunks: Buffer[] = [];
  let previewBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;

      const chunk = Buffer.from(value);
      if (previewBytes < maxPreviewBytes) {
        const remaining = maxPreviewBytes - previewBytes;
        if (chunk.length <= remaining) {
          previewChunks.push(chunk);
          previewBytes += chunk.length;
        } else {
          previewChunks.push(chunk.subarray(0, remaining));
          previewBytes += remaining;
          truncated = true;
        }
      } else {
        truncated = true;
      }

      if (!res.writableEnded && !res.destroyed && !res.writableFinished) {
        try {
          res.write(chunk);
        } catch {
          // Ignore write errors if the client disconnected mid-stream.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }

  return {
    previewText: Buffer.concat(previewChunks, previewBytes).toString("utf8"),
    truncated
  };
}

function captureIncomingHeaders(
  headers: http.IncomingHttpHeaders,
  shouldRedact: boolean
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    const raw = Array.isArray(value) ? value.join(", ") : value;
    result[key.toLowerCase()] = redactHeaderValue(key, raw, shouldRedact);
  }
  return result;
}

function captureUpstreamHeaders(headers: Headers, shouldRedact: boolean): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of headers.entries()) {
    const lower = key.toLowerCase();
    if (lower === "set-cookie") continue;
    result[lower] = redactHeaderValue(lower, value, shouldRedact);
  }
  const setCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  if (setCookies.length > 0) {
    result["set-cookie"] = redactHeaderValue("set-cookie", setCookies.join("; "), shouldRedact);
  }
  return result;
}

function redactHeaderValue(name: string, value: string, shouldRedact: boolean): string {
  if (!shouldRedact) return value;
  const lower = name.toLowerCase();
  if (lower === "authorization" || lower === "proxy-authorization") {
    if (/^Bearer\s+/i.test(value)) {
      return "Bearer [REDACTED_TOKEN]";
    }
    if (/^Basic\s+/i.test(value)) {
      return "Basic [REDACTED_TOKEN]";
    }
    return "[REDACTED_HEADER]";
  }
  if (SENSITIVE_HEADER_PATTERN.test(lower) || SENSITIVE_HEADER_SUBSTRING_PATTERN.test(lower)) {
    return "[REDACTED_HEADER]";
  }
  return redactText(value);
}

function maybeRedact(value: string, shouldRedact: boolean): string {
  return shouldRedact ? redactText(value) : value;
}
