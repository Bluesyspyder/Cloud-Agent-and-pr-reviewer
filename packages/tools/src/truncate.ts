/**
 * Long tool output fills the context window fast (one `npm install` log can be
 * 50k tokens). Keep a little of the start (where commands usually report what
 * they're doing) and most of the end (where errors and test summaries are),
 * and say how much was cut so the model knows the output isn't complete.
 */
export function truncateMiddle(text: string, maxChars = 10_000, headChars = 1_000): string {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - (maxChars - headChars));
  const removed = text.length - head.length - tail.length;
  return `${head}\n\n[... ${removed} characters removed ...]\n\n${tail}`;
}

/** Quote a string for a POSIX shell (bash): wrap in '...' and escape inner quotes. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
