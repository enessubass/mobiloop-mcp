import { createHmac, timingSafeEqual } from "node:crypto";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/sdk/types.js";
import { ApprovalPayload, McpTool, ServerConfig } from "../types.js";
import { redactText } from "./redaction.js";

const APPROVAL_KEYS = new Set(["approval", "__approval"]);
const MAX_ELICITATION_PREVIEW_CHARS = 400;
const TRUNCATION_SUFFIX = "...(truncated)";

export function hasApprovalPayload(input: unknown): boolean {
  return extractApproval(input) !== undefined;
}

export function buildApprovalElicitation(
  tool: McpTool,
  input: unknown,
  redact: boolean
): ElicitRequestFormParams {
  const riskLevel = tool.policy?.riskLevel ?? "unknown";
  const reason = tool.policy?.approvalReason ?? "High-impact tool requires approval.";
  const preview = formatArgumentsPreview(input, redact);

  return {
    mode: "form",
    message: [
      `Approve execution of MobiLoop tool "${tool.name}"?`,
      `Risk level: ${riskLevel}`,
      `Reason: ${reason}`,
      `Arguments: ${preview}`
    ].join("\n"),
    requestedSchema: {
      type: "object",
      properties: {
        approved: {
          type: "boolean",
          title: "Approve action",
          description: "Allow MobiLoop to execute this high-impact tool."
        },
        reason: {
          type: "string",
          title: "Approval reason",
          description: "Optional audit note for why this action was approved."
        }
      },
      required: ["approved"]
    }
  };
}

export function enforceToolApproval(tool: McpTool, input: unknown, config: ServerConfig): void {
  if (!config.requireApproval || !tool.policy?.requiresApproval) {
    return;
  }
  const approval = extractApproval(input);
  if (!approval) {
    const signatureNote = hasApprovalSecret()
      ? " (HMAC-SHA256 approval.signature required because MOBILOOP_APPROVAL_SECRET is set)"
      : "";
    throw new Error(
      `Approval required for ${tool.name}: ${tool.policy.approvalReason ?? "high-impact tool"}${signatureNote}`
    );
  }
  validateApproval(tool.name, approval);
}

export function signApproval(
  toolName: string,
  approval: Pick<ApprovalPayload, "approvedBy" | "reason" | "expiresAt">,
  secret: string
): string {
  const payload = `${toolName}:${approval.approvedBy}:${approval.reason}:${approval.expiresAt ?? ""}`;
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

export function stripApproval(input: unknown): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  return Object.fromEntries(
    Object.entries(input as Record<string, unknown>).filter(([key]) => !APPROVAL_KEYS.has(key))
  );
}

function formatArgumentsPreview(input: unknown, redact: boolean): string {
  const stripped = stripApproval(input ?? {});
  let serialized: string;
  try {
    serialized = JSON.stringify(stripped) ?? "{}";
  } catch {
    serialized = String(stripped);
  }
  const safeText = redact ? redactText(serialized) : serialized;
  if (safeText.length <= MAX_ELICITATION_PREVIEW_CHARS) {
    return safeText;
  }
  return `${safeText.slice(0, MAX_ELICITATION_PREVIEW_CHARS - TRUNCATION_SUFFIX.length)}${TRUNCATION_SUFFIX}`;
}

function hasApprovalSecret(): boolean {
  const secret = process.env.MOBILOOP_APPROVAL_SECRET;
  return typeof secret === "string" && secret.length > 0;
}

function extractApproval(input: unknown): ApprovalPayload | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return undefined;
  }
  const raw =
    (input as Record<string, unknown>).approval ?? (input as Record<string, unknown>).__approval;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  return raw as ApprovalPayload;
}

function validateApproval(toolName: string, approval: ApprovalPayload): void {
  if (approval.approved !== true) {
    throw new Error(`Approval for ${toolName} must set approval.approved=true`);
  }
  if (typeof approval.approvedBy !== "string" || approval.approvedBy.trim().length === 0) {
    throw new Error(`Approval for ${toolName} must include approval.approvedBy`);
  }
  if (typeof approval.reason !== "string" || approval.reason.trim().length === 0) {
    throw new Error(`Approval for ${toolName} must include approval.reason`);
  }
  if (approval.expiresAt !== undefined) {
    const expiresAt = Date.parse(approval.expiresAt);
    if (!Number.isFinite(expiresAt)) {
      throw new Error(`Approval for ${toolName} has invalid approval.expiresAt`);
    }
    if (expiresAt < Date.now()) {
      throw new Error(`Approval for ${toolName} has expired`);
    }
  }
  const secret = process.env.MOBILOOP_APPROVAL_SECRET;
  if (typeof secret === "string" && secret.length > 0) {
    if (typeof approval.signature !== "string" || approval.signature.trim().length === 0) {
      throw new Error(
        `Approval for ${toolName} must include approval.signature (HMAC-SHA256) when MOBILOOP_APPROVAL_SECRET is set`
      );
    }
    const expected = Buffer.from(signApproval(toolName, approval, secret), "utf8");
    const provided = Buffer.from(approval.signature.trim().toLowerCase(), "utf8");
    if (expected.length !== provided.length || !timingSafeEqual(expected, provided)) {
      throw new Error(`Approval for ${toolName} has an invalid approval.signature`);
    }
  }
}
