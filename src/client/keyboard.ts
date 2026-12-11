import type { Key } from "node:readline";

export interface InputEdit {
  value: string;
  cursor: number;
  handled: boolean;
}

/** Pure input editing logic, deliberately separate from terminal rendering. */
export function editInput(value: string, cursor: number, character: string, key: Key): InputEdit {
  if (key.ctrl && key.name === "u") return { value: "", cursor: 0, handled: true };
  if (key.ctrl && key.name === "a") return { value, cursor: value.lastIndexOf("\n", cursor - 1) + 1, handled: true };
  if (key.ctrl && key.name === "e") {
    const end = value.indexOf("\n", cursor);
    return { value, cursor: end < 0 ? value.length : end, handled: true };
  }
  if (key.ctrl && key.name === "w") {
    const left = value.slice(0, cursor).replace(/\s+$/, "");
    const next = left.replace(/\S+$/, "");
    return { value: next + value.slice(cursor), cursor: next.length, handled: true };
  }
  if (key.name === "backspace") {
    return cursor > 0
      ? { value: value.slice(0, cursor - 1) + value.slice(cursor), cursor: cursor - 1, handled: true }
      : { value, cursor, handled: true };
  }
  if (key.name === "delete") {
    return cursor < value.length
      ? { value: value.slice(0, cursor) + value.slice(cursor + 1), cursor, handled: true }
      : { value, cursor, handled: true };
  }
  if (key.name === "left") return { value, cursor: Math.max(0, cursor - 1), handled: true };
  if (key.name === "right") return { value, cursor: Math.min(value.length, cursor + 1), handled: true };
  if (key.name === "home") return { value, cursor: value.lastIndexOf("\n", cursor - 1) + 1, handled: true };
  if (key.name === "end") {
    const end = value.indexOf("\n", cursor);
    return { value, cursor: end < 0 ? value.length : end, handled: true };
  }
  if (character && !key.ctrl && !key.meta && key.name !== "escape") {
    return { value: value.slice(0, cursor) + character + value.slice(cursor), cursor: cursor + character.length, handled: true };
  }
  return { value, cursor, handled: false };
}
