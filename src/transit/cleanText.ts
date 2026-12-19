// The one sanitiser for author text transit prints. It lives on its own so
// the run engine and the read commands can share it without importing each other.

/** Author text made safe for one terminal line: CSI sequences and C0/C1 controls removed, a tab made a space. */
export function cleanText(text: string): string {
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\t/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}
