// `/loop`: a front end over `add`, in the window only.
//
//   /loop [--for <d>] [--label <text>] [--scope project|session] <interval> <prompt>
//       add --every <interval> --wake <prompt>                 a clock: a model turn every fire
//   /loop [--for <d>] [--label <text>] <interval> until <command>: <prompt>
//       add --every <interval> --wake <prompt> -- <command>    checks without the model, wakes once
//
// A loop is about this window's capsule, so its scope is `session` unless `--scope
// project` says otherwise (the console applies that default). Options come before the
// interval; nothing after it is read as one. In the `until` form the command runs to the
// first `: ` outside quotes, and the rest is the prompt, verbatim. A `/name` in the prompt is text: it goes into the wake message, which always
// starts with `[`.

import { parseDuration } from "./clock.js";
import { parseTriggerCommand, type TriggerAddCommand, type TriggerUsageError } from "./parse.js";
import { TRIGGER_LIMITS } from "./record.js";
import * as words from "./words.js";

const isSpace = (c: string | undefined): boolean => c === " " || c === "\t" || c === "\n" || c === "\r";

/** Reads one word at `i`, honouring `"…"` and `'…'`; null when a quote is not closed. */
function readWord(text: string, i: number): { word: string; end: number } | null {
  let word = "";
  while (i < text.length && !isSpace(text[i])) {
    const c = text[i];
    if (c === `"` || c === `'`) {
      const close = text.indexOf(c, i + 1);
      if (close < 0) return null;
      word += text.slice(i + 1, close);
      i = close + 1;
    } else {
      word += c;
      i++;
    }
  }
  return { word, end: i };
}

function skipSpaces(text: string, i: number): number {
  while (i < text.length && isSpace(text[i])) i++;
  return i;
}

/** Where the first `: ` outside quotes starts in `text`; -1 when there is none. */
function colonOutsideQuotes(text: string): number {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === `"` || c === `'`) {
      quote = c;
    } else if (c === ":" && text[i + 1] === " ") {
      return i;
    }
  }
  return -1;
}

const refuse = (usage: string): TriggerUsageError => ({ usage, showUsage: true });

interface LoopParseOptions {
  now?: number;
}

/**
 * The `add` a `/loop` line stands for, or a usage error. Every usage error asks for the
 * loop usage (`showUsage`), which says what each form costs.
 */
export function parseLoopCommand(text: string, options: LoopParseOptions = {}): TriggerAddCommand | TriggerUsageError {
  let forText: string | null = null;
  let label: string | null = null;
  let scope: string | null = null;
  let i = skipSpaces(text, 0);
  while (text.startsWith("--", i)) {
    const read = readWord(text, i);
    if (!read) return refuse(words.USAGE_UNCLOSED_QUOTE);
    const eq = read.word.indexOf("=");
    const option = eq > 0 ? read.word.slice(0, eq) : read.word;
    if (option !== "--for" && option !== "--label" && option !== "--scope") return refuse(words.loopUnknownOption(read.word));
    let value: string;
    i = read.end;
    if (eq > 0) value = read.word.slice(eq + 1);
    else {
      i = skipSpaces(text, i);
      if (i >= text.length) return refuse(words.usageMissingValue(option));
      const next = readWord(text, i);
      if (!next) return refuse(words.USAGE_UNCLOSED_QUOTE);
      value = next.word;
      i = next.end;
    }
    if (option === "--for") forText = value;
    else if (option === "--scope") scope = value;
    else label = value;
    i = skipSpaces(text, i);
  }

  if (i >= text.length) return refuse(words.LOOP_NO_INTERVAL);
  let end = i;
  while (end < text.length && !isSpace(text[end])) end++;
  const interval = text.slice(i, end);
  const everyMs = parseDuration(interval);
  if (everyMs === null) return refuse(words.loopBadInterval(interval));
  const rest = text.slice(skipSpaces(text, end));
  if (rest.trim() === "") return refuse(words.LOOP_NO_PROMPT);

  const argv = ["add", "--every", interval];
  if (forText !== null) argv.push("--for", forText);
  if (scope !== null) argv.push("--scope", scope);

  if (rest === "until" || rest.startsWith("until ")) {
    const limits = TRIGGER_LIMITS.everyMs;
    if (everyMs < limits.min || everyMs > limits.max) return refuse(words.loopUntilInterval(interval));
    const body = rest.slice("until".length).replace(/^[ \t]+/, "");
    const colon = colonOutsideQuotes(body);
    if (colon < 0) return refuse(words.LOOP_UNTIL_NO_COLON);
    const command = body.slice(0, colon).trim();
    const prompt = body.slice(colon + 2);
    if (command === "") return refuse(words.LOOP_UNTIL_NO_COMMAND);
    if (prompt.trim() === "") return refuse(words.LOOP_NO_PROMPT);
    const defaultLabel = [...words.loopUntilLabel(command.replace(/\s+/g, " "))].slice(0, TRIGGER_LIMITS.labelDefaultChars).join("");
    argv.push("--label", label ?? defaultLabel, "--wake", prompt, "--", command);
  } else {
    const limits = TRIGGER_LIMITS.clockEveryMs;
    if (everyMs < limits.min || everyMs > limits.max) return refuse(words.loopClockInterval(interval));
    if (label !== null) argv.push("--label", label);
    argv.push("--wake", rest);
  }

  const parsed = parseTriggerCommand({ argv }, { now: options.now });
  if ("usage" in parsed) return refuse(parsed.usage);
  if (parsed.kind !== "add") return refuse(words.LOOP_NO_INTERVAL);
  return parsed;
}
