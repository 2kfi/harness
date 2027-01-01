#!/usr/bin/env node
import { main } from "../cli/main.js";
import { VERSION } from "../version.js";
import { stripTerminalControls } from "../client/terminal.js";

const args = process.argv.slice(2);
if (args[0] === "--version" || args[0] === "-v") {
  console.log(VERSION);
} else if (args[0] === "--help" || args[0] === "-h") {
  console.log(
    "Harness Worker " + VERSION + "\n\n" +
    "Usage:\n" +
    "  harness-worker [--host HOST] [--port PORT]  Start the headless Worker API\n" +
    "  harness-worker --version                    Show version\n" +
    "  harness-worker --help                       Show this help\n\n" +
    "The Worker reads its configuration and state from HARNESS_HOME."
  );
} else {
  main(["worker", "start", ...args]).catch(error => {
    console.error("[harness-worker] " + stripTerminalControls(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  });
}
