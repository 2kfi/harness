/** Conservative cross-model estimate. Exact tokenization is provider-specific. */
export function estimateTokens(value: string): number {
  let ascii = 0;
  let nonAscii = 0;
  for (const character of value) {
    if (character.codePointAt(0)! <= 0x7f) ascii++;
    else nonAscii++;
  }
  // Code and punctuation fragment more than prose; non-ASCII text can approach
  // one token per code point for common tokenizers. Bias upward intentionally.
  return Math.ceil(ascii / 2.6 + nonAscii);
}

export function messageTokens(messages: Array<{ content: string | null; tool_calls?: unknown[] }>): number {
  return messages.reduce((sum, message) => {
    const calls = message.tool_calls?.reduce<number>((total, call) => total + estimateTokens(JSON.stringify(call)), 0) ?? 0;
    return sum + estimateTokens(message.content ?? "") + calls + 6;
  }, 0);
}

export function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const head = Math.floor(maxChars * 0.76);
  const tail = maxChars - head;
  return `${value.slice(0, head)}\n\n[… clipped ${value.length - maxChars} chars …]\n\n${value.slice(-tail)}`;
}
