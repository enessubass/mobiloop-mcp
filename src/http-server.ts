import crypto from "node:crypto";
import http from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadConfig } from "./config.js";
import { createMcpServer } from "./server.js";
import { allTools } from "./tools/index.js";
import { McpTool, ServerConfig } from "./types.js";
import { attachToolPolicies, filterToolsByProfile } from "./utils/tool-policy.js";
import { PACKAGE_VERSION } from "./version.js";

const DEFAULT_SERVER_NAME = "mobiloop-mcp";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 3847;
const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const ALLOWED_MCP_METHODS = new Set(["POST", "GET", "DELETE"]);

export interface HttpMcpServerOptions {
  name?: string;
  tools?: McpTool[];
  config?: ServerConfig;
  host?: string;
  port?: number;
  authToken?: string;
  maxBodyBytes?: number;
}

export interface HttpMcpServerHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  healthUrl: string;
  close(): Promise<void>;
}

type ReadJsonBodyResult =
  | { ok: true; parsedBody: unknown }
  | { ok: false; status: number; body: Record<string, unknown>; closeConnection?: boolean };

export async function startHttpMcpServer(
  options: HttpMcpServerOptions = {}
): Promise<HttpMcpServerHandle> {
  const name = options.name ?? DEFAULT_SERVER_NAME;
  const host = (options.host ?? DEFAULT_HOST).trim();
  const port = options.port ?? DEFAULT_PORT;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  if (!host) {
    throw new Error("HTTP MCP server host must be a non-empty string.");
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`HTTP MCP server port must be an integer between 0 and 65535 (got ${port}).`);
  }
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new Error(
      `HTTP MCP server maxBodyBytes must be a positive integer (got ${maxBodyBytes}).`
    );
  }

  const rawToken =
    options.authToken !== undefined ? options.authToken : process.env.MOBILOOP_HTTP_TOKEN;
  const authToken = rawToken && rawToken.length > 0 ? rawToken : undefined;

  if (!isLoopbackHost(host) && !authToken) {
    throw new Error(
      `Refusing to bind HTTP MCP server to non-loopback host "${host}" without an authToken. ` +
        "Provide authToken or set MOBILOOP_HTTP_TOKEN."
    );
  }

  const config = options.config ?? (await loadConfig());
  const resolvedTools = options.tools ?? allTools(config.toolPolicies);
  const exposedToolCount = filterToolsByProfile(
    attachToolPolicies(resolvedTools, config.toolPolicies),
    config.toolProfile ?? "all"
  ).length;

  const activeCleanups = new Set<() => void>();

  const server = http.createServer((req, res) => {
    void handleHttpRequest({
      req,
      res,
      name,
      tools: resolvedTools,
      config,
      exposedToolCount,
      authToken,
      maxBodyBytes,
      activeCleanups
    });
  });

  await listenServer(server, host, port);

  const address = server.address();
  const actualPort = typeof address === "object" && address !== null ? address.port : port;
  const urlHost = formatHostForUrl(host);
  const baseUrl = `http://${urlHost}:${actualPort}`;

  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = new Promise<void>((resolve, reject) => {
      for (const cleanup of [...activeCleanups]) {
        cleanup();
      }
      activeCleanups.clear();
      server.closeAllConnections?.();
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
    return closePromise;
  };

  return {
    server,
    host,
    port: actualPort,
    url: `${baseUrl}/mcp`,
    healthUrl: `${baseUrl}/health`,
    close
  };
}

interface RequestHandlerContext {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  name: string;
  tools: McpTool[];
  config: ServerConfig;
  exposedToolCount: number;
  authToken?: string;
  maxBodyBytes: number;
  activeCleanups: Set<() => void>;
}

async function handleHttpRequest(ctx: RequestHandlerContext): Promise<void> {
  const {
    req,
    res,
    name,
    tools,
    config,
    exposedToolCount,
    authToken,
    maxBodyBytes,
    activeCleanups
  } = ctx;

  const originHeader = headerValue(req.headers.origin);
  if (originHeader !== undefined && !isAllowedOrigin(originHeader)) {
    sendJson(res, 403, { error: "Forbidden origin" });
    return;
  }

  let pathname: string;
  try {
    pathname = new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    sendJson(res, 400, { error: "Invalid request URL" });
    return;
  }

  const method = (req.method ?? "GET").toUpperCase();

  if (pathname === "/health") {
    if (method !== "GET") {
      sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
      return;
    }
    sendJson(res, 200, {
      ok: true,
      name,
      version: PACKAGE_VERSION,
      transport: "streamable-http",
      toolCount: exposedToolCount,
      securityMode: config.securityMode,
      toolProfile: config.toolProfile ?? "all"
    });
    return;
  }

  if (pathname !== "/mcp") {
    sendJson(res, 404, { error: "Not Found" });
    return;
  }

  if (authToken !== undefined) {
    const authorization = headerValue(req.headers.authorization);
    if (!hasValidBearerToken(authorization, authToken)) {
      sendJson(res, 401, { error: "Unauthorized" }, { "WWW-Authenticate": "Bearer" });
      return;
    }
  }

  if (!ALLOWED_MCP_METHODS.has(method)) {
    sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET, POST, DELETE" });
    return;
  }

  let parsedBody: unknown;
  if (method === "POST") {
    const bodyResult = await readJsonBody(req, maxBodyBytes);
    if (!bodyResult.ok) {
      sendJson(
        res,
        bodyResult.status,
        bodyResult.body,
        bodyResult.closeConnection ? { Connection: "close" } : undefined
      );
      return;
    }
    parsedBody = bodyResult.parsedBody;
  }

  let cleanup: (() => void) | undefined;
  try {
    const created = await createMcpServer(name, tools, config);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      maxRequestBodySize: maxBodyBytes
    });

    let cleanedUp = false;
    cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (cleanup) activeCleanups.delete(cleanup);
      void Promise.allSettled([transport.close(), created.server.close()]);
    };
    activeCleanups.add(cleanup);
    res.once("close", cleanup);

    await created.server.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  } catch (error) {
    cleanup?.();
    if (!res.headersSent) {
      sendJson(res, 500, {
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : "Internal server error"
        },
        id: null
      });
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

function listenServer(server: http.Server, host: string, port: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

export function readJsonBody(
  req: http.IncomingMessage,
  maxBodyBytes: number
): Promise<ReadJsonBodyResult> {
  if (req.aborted || (req.destroyed && !req.complete)) {
    return Promise.resolve({
      ok: false,
      status: 400,
      closeConnection: true,
      body: {
        jsonrpc: "2.0",
        error: {
          code: -32700,
          message: "Request aborted while reading request body"
        },
        id: null
      }
    });
  }

  const contentLengthHeader = headerValue(req.headers["content-length"]);
  if (contentLengthHeader !== undefined) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      req.pause();
      return Promise.resolve({
        ok: false,
        status: 413,
        closeConnection: true,
        body: {
          jsonrpc: "2.0",
          error: {
            code: -32000,
            message: `Payload Too Large: request body exceeds ${maxBodyBytes} bytes`
          },
          id: null
        }
      });
    }
  }

  return new Promise<ReadJsonBodyResult>((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let ended = false;

    const finish = (result: ReadJsonBodyResult) => {
      if (settled) return;
      settled = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      resolve(result);
    };

    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > maxBodyBytes) {
        chunks.length = 0;
        req.pause();
        finish({
          ok: false,
          status: 413,
          closeConnection: true,
          body: {
            jsonrpc: "2.0",
            error: {
              code: -32000,
              message: `Payload Too Large: request body exceeds ${maxBodyBytes} bytes`
            },
            id: null
          }
        });
        return;
      }
      chunks.push(buffer);
    };

    const onEnd = () => {
      ended = true;
      const rawText = Buffer.concat(chunks).toString("utf8");
      if (rawText.trim() === "") {
        finish({
          ok: false,
          status: 400,
          body: {
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: "Parse error: Empty request body"
            },
            id: null
          }
        });
        return;
      }
      try {
        finish({ ok: true, parsedBody: JSON.parse(rawText) as unknown });
      } catch {
        finish({
          ok: false,
          status: 400,
          body: {
            jsonrpc: "2.0",
            error: {
              code: -32700,
              message: "Parse error: Invalid JSON"
            },
            id: null
          }
        });
      }
    };

    const onError = () => {
      chunks.length = 0;
      finish({
        ok: false,
        status: 400,
        body: {
          jsonrpc: "2.0",
          error: {
            code: -32700,
            message: "Failed to read request body"
          },
          id: null
        }
      });
    };

    const onAborted = () => {
      chunks.length = 0;
      finish({
        ok: false,
        status: 400,
        closeConnection: true,
        body: {
          jsonrpc: "2.0",
          error: {
            code: -32700,
            message: "Request aborted while reading request body"
          },
          id: null
        }
      });
    };

    const onClose = () => {
      if (!req.complete && !ended) {
        onAborted();
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.once("aborted", onAborted);
    req.once("close", onClose);
  });
}

function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.toLowerCase());
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[")) {
    return `[${host}]`;
  }
  return host;
}

function isAllowedOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]" ||
    hostname === "::1"
  );
}

function hasValidBearerToken(authorization: string | undefined, expectedToken: string): boolean {
  if (!authorization) return false;
  const prefix = "bearer ";
  if (authorization.length <= prefix.length) return false;
  if (authorization.slice(0, prefix.length).toLowerCase() !== prefix) return false;
  const providedToken = authorization.slice(prefix.length);
  const providedDigest = crypto.createHash("sha256").update(providedToken, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expectedToken, "utf8").digest();
  return (
    crypto.timingSafeEqual(providedDigest, expectedDigest) &&
    providedToken.length === expectedToken.length
  );
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: Record<string, unknown>,
  extraHeaders?: Record<string, string>
): void {
  if (res.writableEnded || res.destroyed || res.headersSent) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders
  });
  res.end(payload);
}
