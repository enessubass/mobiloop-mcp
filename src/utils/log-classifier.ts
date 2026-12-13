export type EvidenceStatus =
  | "passed"
  | "app_bug"
  | "automation_error"
  | "environment_missing"
  | "remote_rules_not_deployed"
  | "test_data_missing"
  | "external_dependency"
  | "unknown_failure";

export interface LogFinding {
  category: string;
  status: EvidenceStatus;
  severity: "info" | "warning" | "error";
  lineNumber: number;
  line: string;
  summary: string;
}

export interface LogClassification {
  status: EvidenceStatus;
  likelyRootCause: string;
  nextSuggestedAction: string;
  appCrashFindings: LogFinding[];
  automationFindings: LogFinding[];
  externalDependencyFindings: LogFinding[];
  findings: LogFinding[];
}

const APP_CRASH_CATEGORIES = new Set([
  "app_crash",
  "anr",
  "ios_crash",
  "flutter_error",
  "react_native_error",
  "native_crash"
]);

const RULES: Array<{
  category: string;
  status: EvidenceStatus;
  severity: "info" | "warning" | "error";
  summary: string;
  pattern: RegExp;
}> = [
  {
    category: "firestore_permission",
    status: "remote_rules_not_deployed",
    severity: "error",
    summary: "Firestore permission denied or rules rejected the request.",
    pattern:
      /Firestore.*PERMISSION_DENIED|PERMISSION_DENIED.*Firestore|Missing or insufficient permissions/i
  },
  {
    category: "firebase_auth",
    status: "test_data_missing",
    severity: "error",
    summary: "Firebase Auth rejected credentials or test user state.",
    pattern:
      /FirebaseAuth.*(?:error|exception|failed|reject|invalid|denied|expired|disabled|not[- ]found|wrong[- ]password|unauthenticated)|(?:INVALID_LOGIN_CREDENTIALS|ERROR_INVALID_CREDENTIAL|ERROR_INVALID_EMAIL|ERROR_USER_NOT_FOUND|ERROR_WRONG_PASSWORD|wrong-password|user-not-found|invalid-credential)/i
  },
  {
    category: "automation_instrumentation",
    status: "automation_error",
    severity: "error",
    summary: "Appium/UiAutomator2/WebDriverAgent instrumentation failed independently of the app.",
    pattern:
      /(?:UiAutomator2|io\.appium|uiautomator|WebDriverAgent).*(?:error|exception|failed|failure|died|crash|timeout|terminated|refused|unable)|(?:error|exception|failed|died|crash|timeout).*(?:UiAutomator2|io\.appium|uiautomator|WebDriverAgent)|INSTRUMENTATION_(?:FAILED|STATUS:\s*Error|RESULT:\s*shortMsg)|Instrumentation.*(?:died|failed|error)/i
  },
  {
    category: "anr",
    status: "app_bug",
    severity: "error",
    summary: "Application Not Responding detected.",
    pattern: /ANR in |Input dispatching timed out/i
  },
  {
    category: "ios_crash",
    status: "app_bug",
    severity: "error",
    summary: "iOS application crash or watchdog termination detected.",
    pattern:
      /EXC_BAD_ACCESS|EXC_CRASH|Terminating app due to uncaught exception|NSInvalidArgumentException|Fatal error:|0x8badf00d|JetsamEvent|reason:\s*per-process-limit/i
  },
  {
    category: "flutter_error",
    status: "app_bug",
    severity: "error",
    summary: "Flutter/Dart runtime or widget error detected.",
    pattern:
      /EXCEPTION CAUGHT BY (?:WIDGETS|RENDERING|GESTURE|SERVICES|FOUNDATION)|FlutterError|RenderFlex overflowed|PlatformException|MissingPluginException|Null check operator used on a null value/i
  },
  {
    category: "react_native_error",
    status: "app_bug",
    severity: "error",
    summary: "React Native / Hermes / Metro error detected.",
    pattern:
      /ReactNativeJS.*(?:Error|Exception|Invariant Violation)|Unhandled JS Exception|Unable to load script|Could not connect to development server/i
  },
  {
    category: "native_crash",
    status: "app_bug",
    severity: "error",
    summary: "Native crash, JNI error, or OutOfMemoryError detected.",
    pattern: /OutOfMemoryError|JNI DETECTED ERROR|Abort message:/i
  },
  {
    category: "app_crash",
    status: "app_bug",
    severity: "error",
    summary: "Application crash signature detected.",
    pattern: /FATAL EXCEPTION|Unhandled Exception|Fatal signal \d+/i
  },
  {
    category: "play_services",
    status: "environment_missing",
    severity: "warning",
    summary: "Google Play Services or provider dependency appears missing or unhealthy.",
    pattern:
      /Google Play services.*(?:missing|out of date|unavailable|update|error|failed|incompatible)|GoogleApiAvailability.*(?:error|missing|unavailable|failed)|ProviderInstaller.*(?:failed|error|exception)|DynamiteModule.*(?:failed|not found|error)|GmsClient.*(?:failed|error|disconnected)/i
  },
  {
    category: "network",
    status: "external_dependency",
    severity: "warning",
    summary: "Network or remote service connectivity problem detected.",
    pattern:
      /UnknownHostException|SocketTimeoutException|SSLHandshakeException|ConnectException|ECONNREFUSED|ETIMEDOUT|Unable to resolve host|No route to host|NSURLErrorDomain/i
  },
  {
    category: "renderer",
    status: "app_bug",
    severity: "warning",
    summary: "Renderer or graphics warning detected.",
    pattern: /FlutterRenderer|EGL|OpenGLRenderer|Skia|SurfaceFlinger/i
  }
];

export function classifyLogcat(logText: string): LogClassification {
  const findings: LogFinding[] = [];
  const lines = logText.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    for (const rule of RULES) {
      if (!rule.pattern.test(line)) continue;
      findings.push({
        category: rule.category,
        status: rule.status,
        severity: rule.severity,
        lineNumber: index + 1,
        line: line.slice(0, 500),
        summary: rule.summary
      });
      break;
    }
  }

  const trimmed = findings.slice(0, 100);
  // Classify the full log: verbose warnings must not hide a later fatal event.
  const appCrashFindings = findings.filter((finding) => APP_CRASH_CATEGORIES.has(finding.category));
  const automationFindings = findings.filter((finding) => finding.status === "automation_error");
  const externalDependencyFindings = findings.filter((finding) =>
    [
      "environment_missing",
      "external_dependency",
      "remote_rules_not_deployed",
      "test_data_missing"
    ].includes(finding.status)
  );
  const errorFindings = findings.filter((finding) => finding.severity === "error");
  const effectiveFindings = errorFindings.length > 0 ? errorFindings : externalDependencyFindings;
  const status = highestStatus(effectiveFindings);
  return {
    status,
    likelyRootCause: likelyRootCause(status, effectiveFindings),
    nextSuggestedAction: nextSuggestedAction(status),
    appCrashFindings: appCrashFindings.slice(0, 100),
    automationFindings: automationFindings.slice(0, 100),
    externalDependencyFindings: externalDependencyFindings.slice(0, 100),
    findings: trimmed
  };
}

function highestStatus(findings: LogFinding[]): EvidenceStatus {
  const priority: EvidenceStatus[] = [
    "app_bug",
    "automation_error",
    "remote_rules_not_deployed",
    "test_data_missing",
    "environment_missing",
    "external_dependency"
  ];
  for (const status of priority) {
    if (findings.some((finding) => finding.status === status)) return status;
  }
  return findings.length === 0 ? "passed" : "unknown_failure";
}

function likelyRootCause(status: EvidenceStatus, findings: LogFinding[]): string {
  if (status === "passed") return "";
  const first = findings.find((finding) => finding.status === status) ?? findings[0];
  if (!first) return "No known crash or dependency signature found in collected logs.";
  return `${first.summary} First matching line ${first.lineNumber}: ${first.line}`;
}

function nextSuggestedAction(status: EvidenceStatus): string {
  switch (status) {
    case "passed":
      return "";
    case "app_bug":
      return "Inspect the app stack trace and fix the app code path before rerunning the flow.";
    case "automation_error":
      return "Recreate the Appium session, verify the platform driver, and rerun before changing app code.";
    case "remote_rules_not_deployed":
      return "Check staging Firebase/Firestore rules, test account permissions, and backend environment setup.";
    case "test_data_missing":
      return "Seed or reset deterministic test users/data before rerunning the scenario.";
    case "environment_missing":
      return "Fix emulator/device services such as Google Play Services before treating this as an app bug.";
    case "external_dependency":
      return "Verify network, API host, certificates, and staging service health.";
    default:
      return "Collect screenshot, page source, and focused logs around the failing step.";
  }
}
