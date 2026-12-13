import fs from "node:fs";
import path from "node:path";
import { ServerConfig } from "../types.js";

export function resolveWorkspacePath(config: ServerConfig, userPath: string): string {
  const resolved = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(config.workspaceRoot, userPath);
  assertInsideWorkspace(config, resolved);
  assertNotForbidden(config, resolved);
  return resolved;
}

export function resolveWorkspacePathAllowArtifacts(config: ServerConfig, userPath: string): string {
  const resolved = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    : path.resolve(config.workspaceRoot, userPath);
  if (isInsideRoot(config.artifactsDir, resolved)) {
    return resolved;
  }
  if (isInsideRoot(config.workspaceRoot, resolved)) {
    assertNotForbidden(config, resolved);
    return resolved;
  }
  throw new Error(`Path escapes workspaceRoot and artifactsDir: ${resolved}`);
}

export function assertInsideWorkspace(config: ServerConfig, resolvedPath: string): void {
  const relative = path.relative(config.workspaceRoot, resolvedPath);
  if (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative))) {
    throw new Error(`Path escapes workspaceRoot: ${resolvedPath}`);
  }

  const canonicalRoot = resolveExistingPath(config.workspaceRoot);
  const canonicalPath = resolveExistingPath(resolvedPath);
  const canonicalRelative = path.relative(canonicalRoot, canonicalPath);
  if (
    canonicalRelative !== "" &&
    (canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative))
  ) {
    throw new Error(`Path escapes workspaceRoot through a symbolic link: ${resolvedPath}`);
  }
}

function isInsideRoot(root: string, resolvedPath: string): boolean {
  const relative = path.relative(root, resolvedPath);
  if (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative))) {
    return false;
  }

  const canonicalRoot = resolveExistingPath(root);
  const canonicalPath = resolveExistingPath(resolvedPath);
  const canonicalRelative = path.relative(canonicalRoot, canonicalPath);
  return !(
    canonicalRelative !== "" &&
    (canonicalRelative.startsWith("..") || path.isAbsolute(canonicalRelative))
  );
}

export function isPathForbidden(
  config: ServerConfig,
  resolvedPath: string,
  caseInsensitive = isCaseInsensitivePlatform()
): boolean {
  return findForbiddenMatch(config, resolvedPath, caseInsensitive) !== undefined;
}

export function assertNotForbidden(
  config: ServerConfig,
  resolvedPath: string,
  caseInsensitive = isCaseInsensitivePlatform()
): void {
  const match = findForbiddenMatch(config, resolvedPath, caseInsensitive);
  if (match) {
    throw new Error(`Path is blocked by forbiddenPathGlobs (${match.pattern}): ${match.relative}`);
  }
}

function findForbiddenMatch(
  config: ServerConfig,
  resolvedPath: string,
  caseInsensitive: boolean
): { pattern: string; relative: string } | undefined {
  const canonicalRoot = resolveExistingPath(config.workspaceRoot);
  const candidates = [
    toPosix(path.relative(config.workspaceRoot, resolvedPath)),
    toPosix(path.relative(canonicalRoot, resolveExistingPath(resolvedPath)))
  ];
  for (const relative of new Set(candidates)) {
    const basename = path.posix.basename(relative);
    for (const pattern of config.forbiddenPathGlobs) {
      if (
        matchesGlob(relative, pattern, caseInsensitive) ||
        (!pattern.includes("/") && matchesGlob(basename, pattern, caseInsensitive))
      ) {
        return { pattern, relative };
      }
    }
  }
  return undefined;
}

export function toWorkspaceRelative(config: ServerConfig, resolvedPath: string): string {
  assertInsideWorkspace(config, resolvedPath);
  return toPosix(
    path.relative(resolveExistingPath(config.workspaceRoot), resolveExistingPath(resolvedPath))
  );
}

export function matchesGlob(value: string, pattern: string, caseInsensitive = false): boolean {
  const normalizedValue = toPosix(value);
  const normalizedPattern = toPosix(pattern);
  const regex = globToRegex(normalizedPattern, caseInsensitive);
  return regex.test(normalizedValue);
}

function globToRegex(pattern: string, caseInsensitive = false): RegExp {
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    const next = pattern[index + 1];
    const afterNext = pattern[index + 2];
    if (char === "*" && next === "*" && afterNext === "/") {
      source += "(?:.*/)?";
      index += 2;
    } else if (char === "*" && next === "*") {
      source += ".*";
      index += 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += escapeRegex(char);
    }
  }
  source += "$";
  return new RegExp(source, caseInsensitive ? "i" : "");
}

function escapeRegex(char: string): string {
  return /[\\^$+?.()|[\]{}]/.test(char) ? `\\${char}` : char;
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

function isCaseInsensitivePlatform(): boolean {
  return process.platform === "darwin" || process.platform === "win32";
}

const MAX_SYMLINK_DEPTH = 40;

function resolveExistingPath(candidate: string, depth = 0): string {
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Too many levels of symbolic links while resolving: ${candidate}`);
  }
  let current = path.resolve(candidate);
  const missingSegments: string[] = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(current), ...missingSegments);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const linkStat = safeLstat(current);
      if (linkStat?.isSymbolicLink()) {
        const rawTarget = fs.readlinkSync(current);
        const resolvedTarget = path.resolve(path.dirname(current), rawTarget);
        return resolveExistingPath(path.join(resolvedTarget, ...missingSegments), depth + 1);
      }
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...missingSegments);
      missingSegments.unshift(path.basename(current));
      current = parent;
    }
  }
}

function safeLstat(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch {
    return undefined;
  }
}
