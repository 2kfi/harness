import assert from "node:assert/strict";
import test from "node:test";
import { performance } from "node:perf_hooks";
import { stripTerminalControls } from "../src/client/terminal.js";

test("stripTerminalControls removes complete terminal control sequences", () => {
  assert.equal(
    stripTerminalControls("before\u001b[31mred\u001b[0m\u001b]0;title\u0007 after"),
    "beforered after",
  );
  assert.equal(
    stripTerminalControls("before\u001bPprivate\u001b\\ after"),
    "before after",
  );
  assert.equal(
    stripTerminalControls("before\u0090private\u009c after"),
    "before after",
  );
  assert.equal(
    stripTerminalControls("before\u009dtitle\u0007 after"),
    "before after",
  );
});

test("stripTerminalControls handles unterminated string controls in linear time", () => {
  const repeatedDCSOpeners = "\u001bP".repeat(200_000);
  const repeatedOSCOpeners = "\u009d".repeat(200_000);

  const startedAt = performance.now();
  assert.equal(stripTerminalControls(repeatedDCSOpeners), "P".repeat(200_000));
  assert.equal(stripTerminalControls(repeatedOSCOpeners), repeatedOSCOpeners);
  const elapsedMs = performance.now() - startedAt;

  // The former lazy regex took many seconds for a 400 KB DCS payload. Keep
  // enough margin for slower CI machines while still detecting that regression.
  assert.ok(elapsedMs < 2_000, \`control stripping took \${elapsedMs.toFixed(1)} ms\`);
});

test("stripTerminalControls preserves ordinary text after an unmatched opener", () => {
  assert.equal(
    stripTerminalControls("visible\u001bPunfinished\u001b[31m text"),
    "visiblePunfinished text",
  );
});
