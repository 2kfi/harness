import { gzip } from "node:zlib";
import { promisify } from "node:util";
import { mkdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const gzipAsync = promisify(gzip);
const root = dirname(fileURLToPath(import.meta.url));
const build = resolve(root, "../.build");
const out = resolve(root, "../../internal/httpapi/static");
await mkdir(out, { recursive: true });
await copyFile(resolve(root, "../index.html"), resolve(out, "index.html"));
const js = await readFile(resolve(build, "app.js"));
const css = await readFile(resolve(root, "../styles.css"));
await Promise.all([
  writeFile(resolve(out, "app.js.gz"), await gzipAsync(js, { level: 9, mtime: 0 })),
  writeFile(resolve(out, "styles.css.gz"), await gzipAsync(css, { level: 9, mtime: 0 }))
]);
process.stdout.write("Generated compressed Harness WebUI assets for the Go embed filesystem.\n");