import { ToolResponse } from "../types.js";

const REDACTION_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  {
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]"
  },
  {
    pattern: /(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi,
    replacement: "$1[REDACTED_CREDENTIALS]@"
  },
  {
    pattern: /(Authorization:\s*)Basic\s+[A-Za-z0-9+/=]+/gi,
    replacement: "$1Basic [REDACTED_TOKEN]"
  },
  { pattern: /Bearer\s+[A-Za-z0-9._~+/=-]+/g, replacement: "Bearer [REDACTED_TOKEN]" },
  { pattern: /AIza[0-9A-Za-z_-]{35}/g, replacement: "[REDACTED_GOOGLE_API_KEY]" },
  { pattern: /(?:AKIA|ASIA)[0-9A-Z]{16}/g, replacement: "[REDACTED_AWS_ACCESS_KEY]" },
  { pattern: /gh[pousr]_[A-Za-z0-9_]{20,}/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { pattern: /github_pat_[A-Za-z0-9_]{20,}/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
  { pattern: /sk-ant-[A-Za-z0-9_-]{20,}/g, replacement: "[REDACTED_ANTHROPIC_KEY]" },
  {
    pattern: /sk-(?:(?:proj|live|test)-)?[A-Za-z0-9_-]{20,}/g,
    replacement: "[REDACTED_OPENAI_KEY]"
  },
  { pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]"
  },
  {
    pattern:
      /\b(password|passwd|pwd|secret|token|api[_-]?key|session[_-]?cookie)(["'\s:=]+)([^"',\s}]+)/gi,
    replacement: "$1$2[REDACTED_SECRET]"
  },
  {
    pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
    replacement: "[REDACTED_EMAIL]"
  },
  {
    pattern: /\b(phone|mobile|tel|telephone)(["'\s:=]+)(\+?[0-9][0-9\s().-]{7,}[0-9])/gi,
    replacement: "$1$2[REDACTED_PHONE]"
  },
  {
    pattern: /\B\+[1-9]\d{7,14}\b/g,
    replacement: "[REDACTED_PHONE]"
  }
];

export function redactText(value: string): string {
  let redacted = value;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    redacted = redacted.replace(pattern, replacement);
  }
  return redacted;
}

export function redactJsonValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactJsonValue(entry)) as T;
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, redactJsonValue(entry)])
    ) as T;
  }
  return value;
}

export function redactToolResponse(response: ToolResponse, redact: boolean): ToolResponse {
  if (!redact) return response;
  return {
    ...response,
    content: response.content.map((entry) =>
      "text" in entry && typeof entry.text === "string"
        ? { ...entry, text: redactResponseText(entry.text) }
        : entry
    )
  };
}

function redactResponseText(text: string): string {
  try {
    // Tool handlers serialize structured results as JSON text. Redact the parsed values so
    // patterns inside XML, source, or log strings cannot invalidate the enclosing JSON.
    return JSON.stringify(redactJsonValue(JSON.parse(text)), null, 2);
  } catch {
    return redactText(text);
  }
}
