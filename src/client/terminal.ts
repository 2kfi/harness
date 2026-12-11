/** Remove untrusted terminal control characters before rendering text. */
export function stripTerminalControls(value: string): string {
  // Preserve line feed and tab for normal text layout; remove all other C0,
  // DEL, and C1 controls, including ESC, OSC, cursor, and screen-clear bytes.
  return value.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "");
}
