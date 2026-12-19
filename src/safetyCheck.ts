// murmur's prompt for a computer-use safety check (wit-interfaces.md#safety-checks): the
// runtime holds a tool call a driver flagged and asks a person, through the ordinary
// input-required state, whether to run it. The prompt is the only signal, so it is
// recognised by its exact shape and nothing looser.
import { stripUntrustedFence } from "./untrustedFence.js";

interface SafetyCheck {
  /** The check's code, or null where the prompt shows `-` for none. */
  code: string | null;
  message: string;
}

export interface SafetyCheckPrompt {
  tool: string;
  callId: string;
  checks: SafetyCheck[];
}

/** What the reply that acknowledges the checks says; murmur reads `yes`, `y`, `approve`, … */
export const SAFETY_CHECK_ALLOW = "yes";
/** What the reply that declines them says: anything but an acknowledgement declines. */
export const SAFETY_CHECK_REFUSE = "no";

const HEADER_RE = /^safety check on tool call '(.+)' \((.+)\):$/;
const CHECK_RE = /^(\S+): (.*)$/;
const FOOTER = "reply yes to acknowledge and run the action; any other reply declines it";

/** The safety check `prompt` asks about, or null when it is any other question. */
export function parseSafetyCheckPrompt(prompt: string): SafetyCheckPrompt | null {
  const lines = stripUntrustedFence(prompt).replace(/\r\n/g, "\n").split("\n").map((l) => l.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length > 0 && lines[0] === "") lines.shift();
  if (lines.length < 3) return null;
  const header = HEADER_RE.exec(lines[0]);
  if (!header || lines[lines.length - 1] !== FOOTER) return null;
  const checks: SafetyCheck[] = [];
  for (const line of lines.slice(1, -1)) {
    const check = CHECK_RE.exec(line);
    if (!check || check[2].trim() === "") return null;
    checks.push({ code: check[1] === "-" ? null : check[1], message: check[2] });
  }
  return { tool: header[1], callId: header[2], checks };
}
