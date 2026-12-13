import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runBootstrapCommand } from "../src/bootstrap-process.js";

test("bootstrap process bounds output and closes stdin", async () => {
  const result = await runBootstrapCommand({
    command: process.execPath,
    args: [
      "-e",
      "process.stdin.resume(); process.stdin.on('end', () => console.log('x'.repeat(32000)))"
    ],
    env: process.env,
    cwd: os.tmpdir(),
    timeoutMs: 3000
  });
  assert.equal(result.code, 0);
  assert.equal(result.output.length, 16384);
});
test("bootstrap process timeout stops descendants before returning for rollback", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-process-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const marker = path.join(root, "late-write");
  const grandchild = `process.on('SIGTERM',()=>{}); setTimeout(()=>require('node:fs').writeFileSync(${JSON.stringify(marker)},'late'),1500); setInterval(()=>{},10000)`;
  const parent = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(grandchild)}],{stdio:'inherit'}); setInterval(()=>{},10000)`;
  const result = await runBootstrapCommand({
    command: process.execPath,
    args: ["-e", parent],
    env: process.env,
    cwd: root,
    timeoutMs: 300
  });
  assert.equal(result.code, 124);
  await new Promise((resolve) => setTimeout(resolve, 1600));
  await assert.rejects(fs.access(marker));
});
test("bootstrap process distinguishes cancellation from a command timeout", async () => {
  const signal = setTimeout(() => process.emit("SIGINT"), 200);
  try {
    const result = await runBootstrapCommand({
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},10000)"],
      env: process.env,
      cwd: os.tmpdir(),
      timeoutMs: 3000
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.code, 124);
  } finally {
    clearTimeout(signal);
  }
});
