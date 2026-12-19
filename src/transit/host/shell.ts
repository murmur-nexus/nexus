// POSIX shell quoting for the commands nexus prints for a person to run or sends over ssh.

const PLAIN_WORD = /^[A-Za-z0-9_./:=@%+,-]+$/;

/** `words` as one POSIX shell line: each word single-quoted unless it is plain. */
export function shellQuote(words: readonly string[]): string {
  return words.map((w) => (w !== "" && PLAIN_WORD.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(" ");
}
