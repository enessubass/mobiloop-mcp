import assert from "node:assert/strict";
import test from "node:test";
import { classifyLogcat } from "../src/utils/log-classifier.js";

test("classifyLogcat detects Firestore permission failures as remote rules", () => {
  const result = classifyLogcat(
    "W/Firestore: PERMISSION_DENIED: Missing or insufficient permissions."
  );
  assert.equal(result.status, "remote_rules_not_deployed");
  assert.equal(result.externalDependencyFindings.length, 1);
  assert.match(result.likelyRootCause, /Firestore permission/i);
});

test("classifyLogcat distinguishes Appium instrumentation errors from app crashes", () => {
  const result = classifyLogcat(
    "E/Instrumentation: INSTRUMENTATION_STATUS: Error=UiAutomator2 died"
  );
  assert.equal(result.status, "automation_error");
  assert.equal(result.automationFindings.length, 1);
  assert.equal(result.appCrashFindings.length, 0);
});

test("classifyLogcat detects app crash signatures", () => {
  const result = classifyLogcat("E/AndroidRuntime: FATAL EXCEPTION: main");
  assert.equal(result.status, "app_bug");
  assert.equal(result.appCrashFindings.length, 1);
});

test("classifyLogcat keeps renderer-only warnings non-blocking", () => {
  const result = classifyLogcat(
    [
      "I/EGL_emulation: Opening libGLESv2_emulation.so",
      "W/HWUI: Failed to choose config with EGL_SWAP_BEHAVIOR_PRESERVED"
    ].join("\n")
  );
  assert.equal(result.status, "passed");
  assert.equal(result.likelyRootCause, "");
  assert.equal(result.nextSuggestedAction, "");
  assert.equal(result.findings.length, 2);
});

test("classifyLogcat does not treat caught exceptions or runtime diagnostics as crashes", () => {
  const result = classifyLogcat(
    [
      "10-15 15:35:10.300 8794 8826 D InteractionJankMonitor: java.lang.IllegalArgumentException: Must pass in a valid surface control",
      "E/Example: Caught java.lang.IllegalStateException: handled by fallback",
      "D/AndroidRuntime: Shutting down VM",
      "I/Example: Process: com.example.demo, PID: 8794"
    ].join("\n")
  );
  assert.equal(result.status, "passed");
  assert.equal(result.appCrashFindings.length, 0);
});

test("classifyLogcat retains fatal Java, native, Flutter, and ANR signatures", () => {
  for (const line of [
    "E/AndroidRuntime: FATAL EXCEPTION: main java.lang.IllegalArgumentException",
    "F/libc: Fatal signal 11 (SIGSEGV), code 1 in tid 1234",
    "E/flutter: [ERROR:flutter/runtime/dart_vm_initializer.cc] Unhandled Exception: StateError",
    "E/ActivityManager: ANR in com.example.demo"
  ]) {
    const result = classifyLogcat(line);
    assert.equal(result.status, "app_bug", line);
    assert.equal(result.appCrashFindings.length, 1, line);
  }
});

test("classifyLogcat detects fatal events after its displayed finding limit", () => {
  const result = classifyLogcat(
    [
      ...Array(150).fill("I/EGL_emulation: app_time_stats: avg=20ms"),
      "E/AndroidRuntime: FATAL EXCEPTION: main"
    ].join("\n")
  );
  assert.equal(result.status, "app_bug");
  assert.equal(result.findings.length, 100);
  assert.equal(result.appCrashFindings.length, 1);
  assert.equal(result.appCrashFindings[0].lineNumber, 151);
  assert.match(result.likelyRootCause, /FATAL EXCEPTION/);
});

test("classifyLogcat explains the blocking error instead of an earlier warning", () => {
  const result = classifyLogcat("W/EGL: warning\nE/AndroidRuntime: FATAL EXCEPTION: main");
  assert.match(result.likelyRootCause, /Application crash signature/);
  assert.doesNotMatch(result.likelyRootCause, /Renderer or graphics/);
});

test("classifyLogcat surfaces environment_missing and external_dependency when no error findings exist", () => {
  const playServices = classifyLogcat(
    "W/GooglePlayServicesUtil: Google Play services out of date. Requires 24000000"
  );
  assert.equal(playServices.status, "environment_missing");
  assert.match(playServices.likelyRootCause, /Google Play Services/i);

  const network = classifyLogcat("W/OkHttp: java.net.SocketTimeoutException: timeout");
  assert.equal(network.status, "external_dependency");
  assert.match(network.likelyRootCause, /Network or remote service/i);
});

test("classifyLogcat ignores normal UiAutomator2 and FirebaseAuth info logs", () => {
  const result = classifyLogcat(
    [
      "I/Appium: UiAutomator2 server started on port 8200",
      "I/ActivityManager: Start proc io.appium.uiautomator2.server",
      "D/FirebaseAuth: Notifying id token listeners about user"
    ].join("\n")
  );
  assert.equal(result.status, "passed");
  assert.equal(result.automationFindings.length, 0);
  assert.equal(result.externalDependencyFindings.length, 0);
});

test("classifyLogcat detects iOS crashes, WebDriverAgent failures, Flutter, RN, and native Android crashes", () => {
  for (const line of [
    "Exception Type: EXC_BAD_ACCESS (SIGSEGV)",
    "Exception Type: EXC_CRASH (SIGABRT)",
    "*** Terminating app due to uncaught exception 'NSInvalidArgumentException'",
    "MyApp/ViewController.swift:42: Fatal error: Unexpectedly found nil",
    "Exception Codes: 0x8badf00d",
    "JetsamEvent: reason: per-process-limit",
    "EXCEPTION CAUGHT BY WIDGETS LIBRARY: FlutterError",
    "A RenderFlex overflowed by 24 pixels on the right.",
    "PlatformException(sign_in_failed, error, null)",
    "MissingPluginException(No implementation found for method)",
    "Null check operator used on a null value",
    "E/ReactNativeJS: Invariant Violation: Element type is invalid",
    "E/AndroidRuntime: Unhandled JS Exception: TypeError",
    "E/ReactNative: Unable to load script. Make sure you're running Metro",
    "E/ReactNative: Could not connect to development server.",
    "E/AndroidRuntime: java.lang.OutOfMemoryError: Failed to allocate",
    "A/art: JNI DETECTED ERROR IN APPLICATION",
    "F/DEBUG: Abort message: 'Check failed'",
    "E/InputDispatcher: Input dispatching timed out (Waiting to send)"
  ]) {
    const result = classifyLogcat(line);
    assert.equal(result.status, "app_bug", line);
    assert.equal(result.appCrashFindings.length, 1, line);
  }

  const wda = classifyLogcat("E/XCUITest: WebDriverAgent failed to start on simulator");
  assert.equal(wda.status, "automation_error");
  assert.equal(wda.automationFindings.length, 1);

  const authFail = classifyLogcat("W/FirebaseAuth: Sign-in failed: INVALID_LOGIN_CREDENTIALS");
  assert.equal(authFail.status, "test_data_missing");
  assert.equal(authFail.externalDependencyFindings.length, 1);
});
