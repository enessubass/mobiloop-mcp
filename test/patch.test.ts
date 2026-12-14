import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { codeTools } from "../src/tools/code.js";
import { extractPatchPaths, validateNewBranchName } from "../src/utils/git.js";
import { ServerConfig } from "../src/types.js";
import { createTestConfig } from "./helpers.js";

const exec = promisify(execFile);

test("extractPatchPaths finds diff paths", () => {
  const paths = extractPatchPaths(`diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-a
+b
`);
  assert.deepEqual(paths, ["src/a.ts"]);
});

test("extractPatchPaths includes renamed paths", () => {
  const paths = extractPatchPaths(`diff --git a/old.ts b/new.ts
similarity index 99%
rename from old.ts
rename to new.ts
`);
  assert.deepEqual([...new Set(paths)].sort(), ["new.ts", "old.ts"]);
});

test("validateNewBranchName enforces feature ai branch", () => {
  const config = {
    allowedBranchPattern: "^feature/ai-[A-Za-z0-9._/-]+$"
  } as ServerConfig;
  assert.doesNotThrow(() => validateNewBranchName(config, "feature/ai-login-flow"));
  assert.throws(() => validateNewBranchName(config, "main"), /allowedBranchPattern/);
});

test("code.search_code safely searches queries starting with hyphens", async () => {
  const config = await createTestConfig();
  await fs.writeFile(
    path.join(config.workspaceRoot, "sample.ts"),
    'export const flag = "--version";\n',
    "utf8"
  );
  const searchTool = codeTools().find((tool) => tool.name === "code.search_code")!;
  const response = await searchTool.handler({ query: "--version" }, { config });
  const payload = JSON.parse(
    response.content.map((entry) => ("text" in entry ? entry.text : "")).join("\n")
  ) as { count: number; results: string[] };
  assert.equal(payload.count, 1);
  assert.match(payload.results[0], /sample\.ts:1:/);
});

test("code.apply_patch rejects patches creating symbolic links (mode 120000)", async () => {
  const config = await createTestConfig();
  await exec("git", ["init", "-b", "feature/ai-symlink-check"], { cwd: config.workspaceRoot });
  const applyPatchTool = codeTools().find((tool) => tool.name === "code.apply_patch")!;
  const symlinkPatch = [
    "diff --git a/escape-link b/escape-link",
    "new file mode 120000",
    "index 0000000..1111111",
    "--- /dev/null",
    "+++ b/escape-link",
    "@@ -0,0 +1 @@",
    "+/etc/passwd"
  ].join("\n");

  await assert.rejects(
    () => applyPatchTool.handler({ patch: symlinkPatch }, { config }),
    /symbolic links \(mode 120000\) are not allowed/
  );
});
