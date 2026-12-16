/**
 * The complete, non-empty lines of a `.jsonl` file's text. The text after the last `\n` is an append still in
 * progress (a copy may be writing while a test reads), so it is dropped. A complete line is returned as it is: one
 * that fails to parse is a real error for the caller's `JSON.parse` to throw.
 */
export function completeLines(text: string): string[] {
  const end = text.lastIndexOf('\n');
  if (end < 0) return [];
  return text
    .slice(0, end)
    .split('\n')
    .filter((line) => line !== '');
}
