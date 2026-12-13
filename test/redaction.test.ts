import assert from "node:assert/strict";
import fs from "node:fs/promises";
import test from "node:test";
import { jsonResponse, textResponse } from "../src/types.js";
import { writeArtifactJson, writeArtifactText } from "../src/utils/artifacts.js";
import { redactText, redactToolResponse } from "../src/utils/redaction.js";
import { createTestConfig } from "./helpers.js";

test("redactText removes common tokens and PII", () => {
  const googleLikeKey = `AIza${"12345678901234567890123456789012345"}`;
  const input = `Authorization: Bearer abc.def.ghi email root@example.com password=supersecret phone=+905551112233 ${googleLikeKey}`;
  const output = redactText(input);
  assert.match(output, /Bearer \[REDACTED_TOKEN\]/);
  assert.match(output, /\[REDACTED_EMAIL\]/);
  assert.match(output, /password=\[REDACTED_SECRET\]/);
  assert.match(output, /phone=\[REDACTED_PHONE\]/);
  assert.match(output, /\[REDACTED_GOOGLE_API_KEY\]/);
  assert.doesNotMatch(output, /root@example.com/);
  assert.doesNotMatch(output, /supersecret/);
  assert.doesNotMatch(output, /\+905551112233/);
});

test("writeArtifactText redacts text artifacts by default", async () => {
  const config = await createTestConfig();
  const artifactPath = await writeArtifactText(
    config,
    "logs",
    "redaction",
    "log",
    "token: abc123\nuser: root@example.com"
  );
  const content = await fs.readFile(artifactPath, "utf8");
  assert.match(content, /token: \[REDACTED_SECRET\]/);
  assert.match(content, /\[REDACTED_EMAIL\]/);
});

test("writeArtifactJson redacts values without corrupting the JSON artifact", async () => {
  const config = await createTestConfig();
  const artifactPath = await writeArtifactJson(config, "logs", "redaction", {
    apiKey: "AIza12345678901234567890123456789012345",
    email: "root@example.com"
  });
  const content = JSON.parse(await fs.readFile(artifactPath, "utf8"));
  assert.equal(content.apiKey, "[REDACTED_GOOGLE_API_KEY]");
  assert.equal(content.email, "[REDACTED_EMAIL]");
});

test("redactToolResponse redacts MCP text response content", () => {
  const response = redactToolResponse(
    textResponse("source contains root@example.com and Authorization: Bearer abc.def.ghi"),
    true
  );
  const text = response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  assert.match(text, /\[REDACTED_EMAIL\]/);
  assert.match(text, /Bearer \[REDACTED_TOKEN\]/);
  assert.doesNotMatch(text, /root@example.com/);
  assert.doesNotMatch(text, /abc\.def\.ghi/);
});

test("redactToolResponse preserves JSON tool response structure while redacting XML values", () => {
  const response = redactToolResponse(
    jsonResponse({
      findings: ['<node password="supersecret" content-desc="root@example.com" />']
    }),
    true
  );
  const text = response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  const parsed = JSON.parse(text) as { findings: string[] };

  assert.match(parsed.findings[0], /password="\[REDACTED_SECRET\]"/);
  assert.match(parsed.findings[0], /\[REDACTED_EMAIL\]/);
  assert.doesNotMatch(parsed.findings[0], /supersecret|root@example.com/);
});

test("redactToolResponse preserves MCP text response content when disabled", () => {
  const response = redactToolResponse(textResponse("root@example.com"), false);
  const text = response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n");
  assert.equal(text, "root@example.com");
});

test("redactText does not treat hostnames, package names, or class names as JWTs", () => {
  const output = redactText(
    "http://127.0.0.1:4723 com.example.mobiloop_flutter_login_demo android.widget.EditText"
  );
  assert.match(output, /127\.0\.0\.1/);
  assert.match(output, /com\.example\.mobiloop_flutter_login_demo/);
  assert.match(output, /android\.widget\.EditText/);
  assert.doesNotMatch(output, /\[REDACTED_JWT\]/);
});

test("redactText preserves logcat timestamps while redacting labeled phone numbers", () => {
  const output = redactText("05-11 08:40:48.414 I flutter : phone: +905551112233");
  assert.match(output, /05-11 08:40:48\.414/);
  assert.match(output, /phone: \[REDACTED_PHONE\]/);
});

test("redactText redacts modern API keys, GitHub/AWS tokens, PEM blocks, Basic auth, URL creds, and JWTs", () => {
  const openaiProj = `sk-proj-${"AbCdEf0123456789_-".repeat(2)}`;
  const anthropicKey = `sk-ant-${"api03_1234567890abcd".repeat(2)}`;
  const githubOauth = `gho_${"a1b2c3d4e5f6g7h8i9j0k1l2"}`;
  const awsTemp = `ASIA${"1234567890ABCDEF"}`;
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV";
  const pem = [
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEpAIBAAKCAQEAtokenBodyLine1",
    "MIIEpAIBAAKCAQEAtokenBodyLine2",
    "-----END RSA PRIVATE KEY-----"
  ].join("\n");
  const input = [
    openaiProj,
    anthropicKey,
    githubOauth,
    awsTemp,
    jwt,
    "Authorization: Basic dXNlcjpzZWNyZXQ=",
    "https://deploy-user:superpass@registry.example.com/pkg",
    pem
  ].join("\n");

  const output = redactText(input);
  assert.match(output, /\[REDACTED_OPENAI_KEY\]/);
  assert.match(output, /\[REDACTED_ANTHROPIC_KEY\]/);
  assert.match(output, /\[REDACTED_GITHUB_TOKEN\]/);
  assert.match(output, /\[REDACTED_AWS_ACCESS_KEY\]/);
  assert.match(output, /\[REDACTED_JWT\]/);
  assert.match(output, /Authorization: Basic \[REDACTED_TOKEN\]/);
  assert.match(output, /https:\/\/\[REDACTED_CREDENTIALS\]@registry\.example\.com\/pkg/);
  assert.match(output, /\[REDACTED_PRIVATE_KEY\]/);
  assert.doesNotMatch(output, /dXNlcjpzZWNyZXQ=|superpass|MIIEpAIBAAKCAQEAtokenBodyLine1/);
});
