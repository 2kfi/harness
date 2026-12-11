/** Remove untrusted terminal control sequences before rendering text. */
export function stripTerminalControls(value: string): string {
  // Strip complete ANSI CSI, OSC, and string-control sequences first so their
  // printable parameters do not leak into the transcript. Then remove every
  // remaining C0/C1 control except line feed and tab.
  return value
    .replace(/(?:\u001B\[|\u009B)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(?:\u001B\]|\u009D)[^\u0007\u001B\u009C]*(?:\u0007|\u001B\\|\u009C)/g, "")
    .replace(/(?:\u001B[P^_X]|\u0090|\u0098|\u009E|\u009F)[\s\S]*?(?:\u001B\\|\u009C)/g, "")
    .replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}
