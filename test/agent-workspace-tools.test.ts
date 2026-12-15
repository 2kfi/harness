import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuiltinTools } from "../src/agent/tools.js";
import type { HarnessConfig } from "../src/config.js";
import { HarnessDB } from "../src/db.js";

test("workspace list, search, and precise edit tools stay inside the workspace", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-workspace-tools-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "harness-workspace-outside-"));
  const db = new HarnessDB(path.join(root, ".harness-state"));
  const config = {
    paths: { workspace: root },
    agent: { allowShell: false },
  } as HarnessConfig;
  const tools = new Map(createBuiltinTools(config, db, "workspace-tools").map(tool => [tool.definition.function.name, tool] as const));
  try {
    await fs.mkdir(path.join(root, "src", "nested"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules", "ignored"), { recursive: true });
    await fs.writeFile(path.join(root, "src", "nested", "example.ts"), "export const marker = 'needle';\nexport const target = 1;\n");
    await fs.writeFile(path.join(root, "node_modules", "ignored", "vendor.ts"), "needle must not be indexed");
    await fs.writeFile(path.join(outside, "secret.txt"), "needle outside");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "outside-link.txt"));

    const list = JSON.parse(await tools.get("workspace_list")!.execute({ path: ".", max_depth: 4, limit: 100 })) as {
      entries: Array<{ path: string; type: string }>;
    };
    assert.ok(list.entries.some(entry => entry.path === "src/nested/example.ts"));
    assert.equal(list.entries.some(entry => entry.path.startsWith("node_modules/")), false);
    assert.equal(list.entries.some(entry => entry.path === "outside-link.txt"), false);

    const search = JSON.parse(await tools.get("workspace_search")!.execute({ query: "needle", path: ".", limit: 20 })) as {
      matches: Array<{ path: string; line: number; text: string }>;
    };
    assert.equal(search.matches.length, 1);
    assert.equal(search.matches[0]?.path, "src/nested/example.ts");
    assert.equal(search.matches[0]?.line, 1);

    const edit = await tools.get("workspace_edit")!.execute({
      path: "src/nested/example.ts",
      old_text: "export const target = 1;",
      new_text: "export const target = 2;",
    });
    assert.match(edit, /one exact replacement/);
    assert.match(await fs.readFile(path.join(root, "src", "nested", "example.ts"), "utf8"), /target = 2/);

    await assert.rejects(
      tools.get("workspace_edit")!.execute({
        path: "src/nested/example.ts",
        old_text: "this exact block does not exist",
        new_text: "const marker",
      }),
      /old_text was not found/,
    );
    await assert.rejects(
      tools.get("workspace_read")!.execute({ path: "../secret.txt" }),
      /Path escapes workspace/,
    );
  } finally {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("workspace_edit refuses ambiguous duplicate replacements", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "harness-workspace-edit-"));
  const db = new HarnessDB(path.join(root, ".harness-state"));
  const config = { paths: { workspace: root }, agent: { allowShell: false } } as HarnessConfig;
  const edit = createBuiltinTools(config, db, "workspace-edit").find(tool => tool.definition.function.name === "workspace_edit");
  try {
    await fs.writeFile(path.join(root, "duplicate.txt"), "same value\nsame value\n");
    assert.ok(edit);
    await assert.rejects(
      edit.execute({ path: "duplicate.txt", old_text: "same value", new_text: "changed" }),
      /occurs more than once/,
    );
  } finally {
    db.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
