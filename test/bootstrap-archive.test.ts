import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { downloadAndroidTools, extractAndroidTools } from "../src/bootstrap-archive.js";

function zip(entries: { name: string; mode?: number }[]) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(name.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(0x0314, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt16LE(name.length, 28);
    directory.writeUInt32LE(((entry.mode ?? 0o100755) << 16) >>> 0, 38);
    directory.writeUInt32LE(offset, 42);
    local.push(header, name);
    central.push(directory, name);
    offset += header.length + name.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(central).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, ...central, end]);
}
async function fixture(t: TestContext, entries: { name: string; mode?: number }[]) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mobiloop-zip-")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const archive = path.join(root, "tools.zip");
  const destination = path.join(root, "out");
  const data = zip(entries);
  await fs.writeFile(archive, data);
  await fs.mkdir(destination);
  return { archive, destination, sha: createHash("sha256").update(data).digest("hex") };
}
test("Android ZIP is checksum verified before any extracted files are written", async (t) => {
  const f = await fixture(t, [{ name: "cmdline-tools/bin/sdkmanager" }]);
  await assert.rejects(
    extractAndroidTools(f.archive, f.destination, "0".repeat(64)),
    /SHA-256 mismatch/
  );
  assert.deepEqual(await fs.readdir(f.destination), []);
  await extractAndroidTools(f.archive, f.destination, f.sha);
  assert.equal(
    (await fs.stat(path.join(f.destination, "cmdline-tools", "bin", "sdkmanager"))).isFile(),
    true
  );
});
for (const entry of [
  { name: "../escape" },
  { name: "/absolute" },
  { name: "cmdline-tools/../../escape" },
  { name: "cmdline-tools/C:/escape" },
  { name: "cmdline-tools/bin/CON" },
  { name: "cmdline-tools/bin/file." },
  { name: "cmdline-tools/bin/link", mode: 0o120777 },
  { name: "unexpected/sdkmanager" }
]) {
  test(`Android ZIP rejects unsafe entry ${entry.name}`, async (t) => {
    const f = await fixture(t, [entry]);
    await assert.rejects(extractAndroidTools(f.archive, f.destination, f.sha));
    assert.deepEqual(await fs.readdir(f.destination), []);
  });
}
test("Android ZIP rejects case-insensitive duplicates and existing destination files", async (t) => {
  const f = await fixture(t, [
    { name: "cmdline-tools/bin/tool" },
    { name: "cmdline-tools/bin/TOOL" }
  ]);
  await assert.rejects(extractAndroidTools(f.archive, f.destination, f.sha), /duplicate/);
  const safe = await fixture(t, [{ name: "cmdline-tools/bin/tool" }]);
  await fs.mkdir(path.join(safe.destination, "cmdline-tools", "bin"), { recursive: true });
  await fs.writeFile(path.join(safe.destination, "cmdline-tools", "bin", "tool"), "keep");
  await assert.rejects(extractAndroidTools(safe.archive, safe.destination, safe.sha), /EEXIST/);
  assert.equal(
    await fs.readFile(path.join(safe.destination, "cmdline-tools", "bin", "tool"), "utf8"),
    "keep"
  );
});
test("Android downloader refuses third-party URLs without making a network request", async () => {
  for (const url of [
    "http://dl.google.com/android/repository/tools.zip",
    "https://evil.example/tools.zip",
    "https://dl.google.com/unrelated.zip"
  ])
    await assert.rejects(downloadAndroidTools(url, "unused"), /Only official/);
});
