#!/usr/bin/env node
import { main } from "./main.js";
import { stripTerminalControls } from "../client/terminal.js";

main().catch(error => {
  console.error("[harness] " + stripTerminalControls(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
