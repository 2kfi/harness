/** Remove untrusted terminal control sequences before rendering text. */

function stripStringControlSequences(value: string): string {
  const output: string[] = [];
  let plainStart = 0;
  let index = 0;

  // Scan each string-control payload once. In particular, do not use an
  // unanchored lazy regex: repeated unterminated introducers make that regex
  // rescan the same suffix for every opener.
  while (index < value.length) {
    const current = value.charCodeAt(index);
    const next = value.charCodeAt(index + 1);
    let openerLength = 0;
    let isOperatingSystemCommand = false;

    if (current === 0x1b) {
      if (next === 0x5d) {
        openerLength = 2;
        isOperatingSystemCommand = true;
      } else if (next === 0x50 || next === 0x5e || next === 0x5f || next === 0x58) {
        openerLength = 2;
      }
    } else if (current === 0x9d) {
      openerLength = 1;
      isOperatingSystemCommand = true;
    } else if (
      current === 0x90 ||
      current === 0x98 ||
      current === 0x9e ||
      current === 0x9f
    ) {
      openerLength = 1;
    }

    if (openerLength === 0) {
      index++;
      continue;
    }

    let end = index + openerLength;
    let terminated = false;
    while (end < value.length) {
      const code = value.charCodeAt(end);
      if (code === 0x9c || (isOperatingSystemCommand && code === 0x07)) {
        end++;
        terminated = true;
        break;
      }
      if (code === 0x1b && value.charCodeAt(end + 1) === 0x5c) {
        end += 2;
        terminated = true;
        break;
      }
      end++;
    }

    if (!terminated) {
      // Preserve an incomplete sequence as ordinary text. The final control
      // character pass removes its unmatched introducer and any embedded
      // controls. Stop scanning here so the remaining suffix is not revisited.
      output.push(value.slice(plainStart));
      return output.join("");
    }

    output.push(value.slice(plainStart, index));
    index = end;
    plainStart = end;
  }

  output.push(value.slice(plainStart));
  return output.join("");
}

export function stripTerminalControls(value: string): string {
  // Strip complete string controls with a bounded, single-pass scan, then CSI
  // and any remaining C0/C1 controls except line feed and tab.
  return stripStringControlSequences(value)
    .replace(/(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}
