import {copyFile,mkdir} from "node:fs/promises";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const root=dirname(fileURLToPath(import.meta.url));
const out=resolve(root,"../../internal/httpapi/static");
await mkdir(out,{recursive:true});
await copyFile(resolve(root,"../index.html"),resolve(out,"index.html"));
await copyFile(resolve(root,"../styles.css"),resolve(out,"styles.css"));
console.log("Copied WebUI shell and styles into embedded Go assets.");