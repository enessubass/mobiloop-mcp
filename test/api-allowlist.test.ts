import test from "node:test";
import assert from "node:assert/strict";
import { assertApiAllowed } from "../src/utils/api-allowlist.js";

test("assertApiAllowed accepts localhost wildcard ports", () => {
  assert.doesNotThrow(() =>
    assertApiAllowed("http://127.0.0.1:3000/health", ["http://127.0.0.1:*"])
  );
  assert.doesNotThrow(() =>
    assertApiAllowed("http://localhost:8080/health", ["http://localhost:*"])
  );
});

test("assertApiAllowed rejects non-allowlisted origins", () => {
  assert.throws(
    () => assertApiAllowed("https://api.example.com/health", ["http://127.0.0.1:*"]),
    /not allowed/
  );
});

test("assertApiAllowed allows explicit staging host", () => {
  assert.doesNotThrow(() =>
    assertApiAllowed("https://staging.example.com/api/health", ["https://staging.example.com"])
  );
});

test("assertApiAllowed accepts IPv6 loopback wildcard ports", () => {
  assert.doesNotThrow(() => assertApiAllowed("http://[::1]:4723/status", ["http://[::1]:*"]));
  assert.doesNotThrow(() => assertApiAllowed("http://[::1]/health", ["http://[::1]:*"]));
});

test("assertApiAllowed rejects non-HTTP(S) protocols even when allowlist is empty", () => {
  assert.throws(() => assertApiAllowed("file:///etc/passwd", []), /protocol is not allowed/);
  assert.throws(
    () => assertApiAllowed("ftp://127.0.0.1/file.txt", ["*"]),
    /protocol is not allowed/
  );
  assert.throws(() => assertApiAllowed("javascript:alert(1)", []), /protocol is not allowed/);
});
