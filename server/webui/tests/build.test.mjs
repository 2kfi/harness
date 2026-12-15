import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const staticRoot = resolve(root, "../internal/httpapi/static");

async function readStatic(name) {
  return readFile(resolve(staticRoot, name));
}

test("embedded shell references only same-origin application assets", async () => {
  const html = await readStatic("index.html").then((value) => value.toString("utf8"));
  assert.match(html, /href="\/ui\/styles\.css"/);
  assert.match(html, /src="\/ui\/app\.js"/);
  assert.doesNotMatch(html, /https?:\/\//);
});

test("compiled client contains authenticated API and expected product sections", async () => {
  const js = gunzipSync(await readStatic("app.js.gz")).toString("utf8");
  assert.match(js, /X-CSRF-Token/);
  assert.match(js, /same-origin/);
  for (const section of ["Fleet & nodes", "Agents", "Workspaces", "Models & providers", "Approvals", "Shared knowledge"]) {
    assert.ok(js.includes(section), `compiled client is missing the ${section} section`);
  }
});

test("stylesheet includes responsive, focus-visible and reduced-motion support", async () => {
  const css = gunzipSync(await readStatic("styles.css.gz")).toString("utf8");
  assert.match(css, /@media\s*\(max-width:/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /prefers-reduced-motion/);
});


test("Team communication policy requests match the Server JSON contract", async () => {
  const js = gunzipSync(await readStatic("app.js.gz")).toString("utf8");
  assert.match(js, /communication_policy:\s*policy/);
});