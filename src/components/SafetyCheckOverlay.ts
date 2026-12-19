import type { Focusable, KeyEvent } from "../tui/index.js";
import { truncateToWidth, wrapTextWithAnsi } from "../tui/index.js";
import { SAFETY_CHECK_ALLOW, SAFETY_CHECK_REFUSE } from "../safetyCheck.js";
import type { SafetyCheckPrompt } from "../safetyCheck.js";

/** Every C0 and C1 control character, ESC and DEL among them. */

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** `text` as one line with no control characters: what a capsule sends is never drawn raw. */
function safetyText(text: string): string {
  return text.replace(CONTROL_RE, "");
}

/** The panel's heading. */
const SAFETY_CHECK_HEADING = "safety check — the capsule waits for you before it runs this action";

/** The panel's lines, without styling, for a check and the screenshot line (null: none yet). */
export function safetyCheckLines(check: SafetyCheckPrompt, screenshot: string | null): string[] {
  const lines = [SAFETY_CHECK_HEADING, `action: ${safetyText(check.tool)} (${safetyText(check.callId)})`];
  for (const c of check.checks) {
    lines.push(c.code === null ? safetyText(c.message) : `${safetyText(c.code)}: ${safetyText(c.message)}`);
  }
  lines.push(screenshot ?? "no screenshot yet");
  lines.push(screenshot === null ? "[y] allow  [n] refuse" : "[y] allow  [n] refuse  [v] view screenshot");
  return lines;
}

/**
 * Stands in for the input area while a computer-use safety check holds a tool call: what
 * the check says, the action it holds and the last screenshot, answered with `y` or `n`.
 * It has no dismiss and takes no text: every other key is consumed and does nothing, so
 * nothing typed can be read by the capsule as an answer.
 */
export class SafetyCheckOverlay implements Focusable {
  focused = false;

  /** Told the reply to send: `yes` to allow, `no` to refuse. */
  onAnswer?: (reply: string) => void;
  /** `v`: open the screenshot. */
  onView?: () => void;

  constructor(
    private readonly check: SafetyCheckPrompt,
    /** The screenshot's line as of now, in `width` columns, or null when the session has none. */
    private readonly screenshot: (width?: number) => string | null,
  ) {}

  handleInput(event: KeyEvent): { consume: boolean } | void {
    const plain = !event.ctrl && !event.alt && !event.super;
    if (plain && event.key === "y") this.onAnswer?.(SAFETY_CHECK_ALLOW);
    else if (plain && event.key === "n") this.onAnswer?.(SAFETY_CHECK_REFUSE);
    else if (plain && event.key === "v" && this.screenshot() !== null) this.onView?.();
    return { consume: true };
  }

  render(width: number): string[] {
    const inner = Math.max(0, width - 2);
    const lines = safetyCheckLines(this.check, this.screenshot(inner));
    const out: string[] = [];
    out.push(" " + truncateToWidth(`\x1b[1;33m${lines[0]}\x1b[0m`, inner));
    for (const line of lines.slice(1, -2)) {
      for (const wrapped of wrapTextWithAnsi(line, inner)) out.push(" " + wrapped);
    }
    out.push(" " + truncateToWidth(`\x1b[2m${lines[lines.length - 2]}\x1b[0m`, inner));
    out.push("");
    out.push(" " + truncateToWidth(lines[lines.length - 1], inner));
    return out;
  }
}
