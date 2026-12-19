// Tool renderer registry
//
// Maps tool/hook artifacts (source name + raw summary string) to transcript
// entries. Each registered renderer decides (a) whether an artifact is worth
// showing at all and, if so, into what item shape (classify), and (b) how to
// render it into fully-formatted lines ready to push into the transcript
// (render). AgentTask.ts calls classifyToolArtifact()/renderToolArtifact() —
// it has no per-tool knowledge of its own.
//
// The summary string is either a human-readable message or a (potentially
// truncated) JSON blob produced by the capsule runtime when the tool result
// carries a non-null data field.

import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../tui/index.js";
import { parseDiffSummary } from "../parseDiff.js";
import { renderDiff } from "./DiffView.js";
import { stripUntrustedFence, stripArtifactFence } from "../untrustedFence.js";
import { BROWSER_TOOL_ARTIFACT, DEFAULT_ARTIFACTS, toolNameOf } from "../artifactNames.js";
import { parseDelegateResult, parseMemberCallResult, sanitizeWireText } from "../handoffs.js";

// The bare names a capsule reports these artifacts by, which is what `source` carries.
const TOOL_READ = toolNameOf(DEFAULT_ARTIFACTS.toolRead);
const TOOL_WRITE = toolNameOf(DEFAULT_ARTIFACTS.toolWrite);
const TOOL_EDIT = toolNameOf(DEFAULT_ARTIFACTS.toolEdit);
const TOOL_FIND = toolNameOf(DEFAULT_ARTIFACTS.toolFind);
const HOOK_DIFF_SUMMARY = toolNameOf(DEFAULT_ARTIFACTS.hookDiffSummary);
const TOOL_GIT = toolNameOf(DEFAULT_ARTIFACTS.toolGit);
const TOOL_CREATE = toolNameOf(DEFAULT_ARTIFACTS.toolCreate);
const TOOL_REQUEST_INPUT = toolNameOf(DEFAULT_ARTIFACTS.toolRequestInput);
const TOOL_BROWSER = toolNameOf(BROWSER_TOOL_ARTIFACT);
// Offered by the runtime itself rather than installed, so they have no artifact name.
const CALL_MEMBER = "call-member";
const DELEGATE_TASK = "delegate-task";

// ── Public API ────────────────────────────────────────────────────────────────

interface ToolClassification {
  kind: string;
  /** Present only when this entry must land before the closing narrative text. */
  placement?: "before-closing-text";
}

interface ToolRenderer {
  match(source: string, summary: string): boolean;
  classify(source: string, summary: string): ToolClassification | null;
  render(source: string, summary: string, width: number): string[];
  /**
   * What a call to `toolName` is doing, in present tense, for the working line.
   * `input` is the call's input JSON, possibly only the start of it, or
   * `undefined` when none of it is known. `undefined` back means this renderer
   * does not handle `toolName`. Decided by the name alone, never a summary.
   */
  present?(toolName: string, input: string | undefined, context: PresentContext): string | undefined;
  /** The member or capsule a finished call handed work to and is still waiting on. */
  handOff?(summary: string): HandOff | undefined;
}

export interface PresentContext {
  /** The work folder; a path under it is shown relative to it. */
  workdir: string | undefined;
  /**
   * The turn's finished tool items before the current step, oldest first, as they
   * arrived (fenced). A phrase may name something an earlier result showed, such as
   * the button a browser ref points at.
   */
  earlier?: readonly { source: string; summary: string; fenceSource: string | null | undefined }[];
}

/** Work a call handed to another member or capsule, whose answer is still to come. */
export interface HandOff {
  name: string;
  callId: string;
}

const renderers = new Map<string, ToolRenderer>();

export function registerToolRenderer(kind: string, renderer: ToolRenderer): void {
  renderers.set(kind, renderer);
}

function findRenderer(source: string, summary: string): ToolRenderer | undefined {
  for (const renderer of renderers.values()) {
    if (renderer.match(source, summary)) return renderer;
  }
  return undefined;
}

/**
 * The working line's phrase for a call: the first registered renderer's own,
 * else `Using <toolName>`.
 */
export function presentToolCall(toolName: string, input: string | undefined, context: PresentContext): string {
  for (const renderer of renderers.values()) {
    const phrase = renderer.present?.(toolName, input, context);
    if (phrase !== undefined) return phrase;
  }
  return `Using ${toolName}`;
}

/** The hand-off a finished call's result says is still open, if any. */
export function toolHandOff(
  source: string,
  summary: string,
  fenceSource: string | null | undefined,
): HandOff | undefined {
  summary = stripArtifactFence(summary, fenceSource, source);
  return findRenderer(source, summary)?.handOff?.(summary);
}

export interface ToolOutcome {
  isError: boolean;
  exitCode: number | null;
  durationMs: number | null;
  /** `undefined` means the connected `mur` build predates this field and
   *  never reported it — distinct from `false` ("reported not truncated").
   *  Treat `undefined` the same as `false` for display: show nothing. */
  truncated: boolean | undefined;
  /** `null` on a hook artifact; a string on every real tool call. */
  toolCallId: string | null;
}

/** Reads the five outcome fields off an artifact's typed SDK fields.
 *  `undefined` means no outcome was reported at all — a runtime old enough
 *  to predate this frame shape. murmur-sdk-ts types `is_error`/`truncated`
 *  as `boolean | undefined`: `undefined` means the connected runtime never
 *  reported an outcome, distinct from a genuine `false`, so that presence
 *  check can be made directly against the typed field. */
export function parseArtifactOutcome(
  artifact: {
    exit_code: number | null;
    duration_ms: number | null;
    truncated: boolean | undefined;
    tool_call_id: string | null;
    is_error: boolean | undefined;
  },
): ToolOutcome | undefined {
  if (typeof artifact.is_error !== "boolean") return undefined;
  return {
    isError: artifact.is_error,
    exitCode: artifact.exit_code,
    durationMs: artifact.duration_ms,
    truncated: artifact.truncated === true,
    toolCallId: artifact.tool_call_id,
  };
}

/** How long a call must take before its duration earns a line's width. Under
 *  this a duration says only that the call was as quick as calls usually are,
 *  which is what showing no bracket at all says. */
const SLOW_CALL_MS = 1000;

/** Whether an outcome has something to report: the call failed, the command it
 *  ran exited non-zero, the tool cut its own result short, or it took long
 *  enough to account for a pause. An ordinary call reports nothing, and a run
 *  of ordinary calls each trailing `[ok, 1ms]` says nothing many times over. */
function isRemarkable(outcome: ToolOutcome): boolean {
  return outcome.isError
    || (outcome.exitCode !== null && outcome.exitCode !== 0)
    || outcome.truncated === true
    || (outcome.durationMs !== null && outcome.durationMs >= SLOW_CALL_MS);
}

/** The bracket a tool bullet trails with, or `undefined` when there is
 *  nothing to show: no outcome was reported, the frame is a hook artifact
 *  (`toolCallId === null`) rather than an actual tool call, or the call went
 *  the way calls go — see `isRemarkable`.
 *  Segment order and inclusion mirror mur watch's own `artifact_header`
 *  (crates/murmur-cli/src/commands/watch.rs in the murmur repo): `ok`/
 *  `error` always when shown at all, `exit <n>` only when `exitCode !==
 *  null`, `<n>ms` only when `durationMs !== null`, `truncated` only when
 *  `truncated === true`. `isError` and `exitCode` are read independently
 *  — never let one imply the other. */
export function formatOutcomeBracket(outcome: ToolOutcome | undefined): string | undefined {
  if (!outcome || outcome.toolCallId === null) return undefined;
  if (!isRemarkable(outcome)) return undefined;
  const parts = [outcome.isError ? "error" : "ok"];
  if (outcome.exitCode !== null) parts.push(`exit ${outcome.exitCode}`);
  if (outcome.durationMs !== null) parts.push(`${outcome.durationMs}ms`);
  if (outcome.truncated) parts.push("truncated");
  return `[${parts.join(", ")}]`;
}

/** Decide whether/how an artifact should become a transcript item. `null` = render nothing. */
export function classifyToolArtifact(
  source: string,
  summary: string,
  fenceSource: string | null | undefined,
): ToolClassification | null {
  summary = stripArtifactFence(summary, fenceSource, source);
  const renderer = findRenderer(source, summary);
  if (!renderer) return { kind: "generic" };
  return renderer.classify(source, summary);
}

/**
 * Whether an artifact is a shell command, so a run of them can be summarised as
 * what they were rather than as a count of unnamed steps.
 */
export function isShellArtifact(source: string, summary: string): boolean {
  return shellMatch(source, stripUntrustedFence(summary));
}

// The marker a rendered artifact opens with, as every renderer draws it.
const MARKER = /^((?:\s|\x1b\[[0-9;]*m)*)·(?= )/;

/**
 * Render an artifact into fully-formatted transcript lines.
 *
 * `marker` replaces the bullet the first line opens with, which is how a step
 * still running is shown pulsing. Only a marker in the gutter is replaced — the
 * same position selection treats as frame rather than text — so a `·` inside a
 * label ("Changes · 1 file") is left alone.
 */
export function renderToolArtifact(
  source: string,
  summary: string,
  width: number,
  options?: { fenceSource?: string | null; outcome?: ToolOutcome; marker?: string },
): string[] {
  summary = stripArtifactFence(summary, options?.fenceSource, source);
  const renderer = findRenderer(source, summary);
  const lines = renderer
    ? renderer.render(source, summary, width)
    : [bulletLine(genericLabel(source, summary), width)];

  const bracket = formatOutcomeBracket(options?.outcome);
  if (bracket !== undefined && lines.length > 0) {
    lines[0] = appendOutcomeBracket(lines[0], bracket, width);
  }

  const marker = options?.marker;
  if (marker === undefined || lines.length === 0) return lines;
  return [lines[0].replace(MARKER, `$1${marker}`), ...lines.slice(1)];
}

/** A byte count for a status row: `512 B`, `3.1 KB`, `6.7 MB` (1024-based). */
export function formatInputSize(bytes: number): string {
  if (bytes < 1024) return `${Math.max(0, Math.floor(bytes))} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

/**
 * The one line for a tool call the model is still writing: the raw tool name
 * and the running size of its input. The size is omitted until a byte count
 * arrives; the name is cut with `…` before the size is.
 */
export function renderPendingToolCall(
  toolName: string,
  inputBytes: number | undefined,
  width: number,
  marker?: string,
): string[] {
  const size = inputBytes ? ` ${formatInputSize(inputBytes)}` : "";
  const line = bulletLine(`${toolName}…`, width, size);
  if (marker === undefined) return [line];
  return [line.replace(MARKER, `$1${marker}`)];
}

/** Append " [bracket]" to a rendered line, inserted before its trailing
 *  `\x1b[0m` reset (if present) so the bracket keeps the line's own dim/reset
 *  styling. Dropped entirely — rather than truncating the line or the
 *  bracket — when there is no room within `width` visible columns. */
function appendOutcomeBracket(line: string, bracket: string, width: number): string {
  const addition = ` ${bracket}`;
  if (visibleWidth(line) + visibleWidth(addition) > width) return line;
  const RESET = "\x1b[0m";
  if (line.endsWith(RESET)) {
    return line.slice(0, -RESET.length) + addition + RESET;
  }
  return line + addition;
}

/** A rendered bullet with the number of times in a row it happened, as
 *  ` ×3`. Unlike the outcome bracket the count is never dropped for want of
 *  room — it is part of what the line says, so the label is shortened to make
 *  space for it instead. */
export function appendRepeatCount(line: string, count: number, width: number): string {
  const suffix = ` ×${count}`;
  const RESET = "\x1b[0m";
  const reset = line.endsWith(RESET);
  const body = reset ? line.slice(0, -RESET.length) : line;
  const room = width - visibleWidth(suffix);
  const fitted = visibleWidth(body) > room
    ? `${truncateToWidth(body, Math.max(0, room - 1))}…`
    : body;
  return `${fitted}${suffix}${reset ? RESET : ""}`;
}

// ── Shared formatting helpers ────────────────────────────────────────────────

/** "  · label" — · at col 2, text at col 4, dimmed. Matches AgentTask's tool-item layout.
 *  `tail` is appended after the label and is never truncated: the label gives
 *  up columns for it first. When the width cannot hold the tail at all, the
 *  two are truncated together as one label. */
function bulletLine(text: string, width: number, tail = ""): string {
  const tailW = visibleWidth(tail);
  if (tailW > 0 && width - 4 - tailW >= 1) {
    const fit = width - 4 - tailW;
    const label = visibleWidth(text) > fit ? `${truncateToWidth(text, Math.max(0, fit - 1))}…` : text;
    return `  \x1b[2m· ${label}${tail}\x1b[0m`;
  }
  if (tailW > 0) return bulletLine(text + tail, width);
  const room = Math.max(0, width - 4);
  // An ellipsis where it was cut, so a label that ends mid-word reads as
  // shortened rather than as the whole of what the tool said.
  const label = visibleWidth(text) > room ? `${truncateToWidth(text, Math.max(0, room - 1))}…` : text;
  return `  \x1b[2m· ${label}\x1b[0m`;
}

/** Return the first line of a string, trimmed. Guards against embedded newlines
 *  in tool results that would break single-line label rendering. */
function firstLine(s: string): string {
  return s.split("\n")[0].trim();
}

function tryParseJson(s: string): Record<string, unknown> | null {
  if (!s.startsWith("{")) return null;
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Dim continuation lines under a bullet, wrapped to `width - 4`, as the shell renderer draws output. */
function continuationLines(text: string, width: number): string[] {
  const contentW = Math.max(0, width - 4);
  const out: string[] = [];
  for (const line of text.split("\n")) {
    for (const wrapped of wrapTextWithAnsi(line, contentW)) {
      out.push(`    \x1b[2m${wrapped}\x1b[0m`);
    }
  }
  return out;
}

/** One dim continuation line, cut with `…` to `width - 4`. */
function continuationLine(text: string, width: number): string {
  const room = Math.max(0, width - 4);
  const label = visibleWidth(text) > room ? `${truncateToWidth(text, Math.max(0, room - 1))}…` : text;
  return `    \x1b[2m${label}\x1b[0m`;
}

/** `1 <one>` or `<n> <many>`. */
function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * The fields of a call's input that have arrived, read from the whole JSON
 * when it parses and sniffed from the text when it is still coming. A string
 * has arrived once its closing quote has, a number once a `,` or `}` follows
 * it; until then the field reads `undefined`.
 */
interface CallInput {
  /** The parsed input, once the whole of it has arrived. */
  whole: Record<string, unknown> | null;
  string(key: string): string | undefined;
  number(key: string): number | undefined;
}

function readCallInput(input: string | undefined): CallInput {
  const text = input ?? "";
  const parsed = tryParseJson(text.trim());
  const whole = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  return {
    whole,
    string(key) {
      if (whole) return typeof whole[key] === "string" ? whole[key] : undefined;
      const m = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`).exec(text);
      if (!m) return undefined;
      try {
        return JSON.parse(`"${m[1]}"`) as string;
      } catch {
        return undefined;
      }
    },
    number(key) {
      if (whole) return typeof whole[key] === "number" ? whole[key] : undefined;
      const m = new RegExp(`"${key}"\\s*:\\s*(-?\\d+(?:\\.\\d+)?)\\s*[,}]`).exec(text);
      return m ? Number(m[1]) : undefined;
    },
  };
}

/** A path as the working line shows it: relative to the work folder when under it. */
function presentPath(path: string, context: PresentContext): string {
  const workdir = context.workdir?.replace(/\/+$/, "");
  if (workdir) {
    if (path === workdir) return ".";
    if (path.startsWith(`${workdir}/`)) return path.slice(workdir.length + 1);
  }
  return path.startsWith("./") ? path.slice(2) || "." : path;
}

// ── shell ─────────────────────────────────────────────────────────────────────
//
// Shell tool output always starts with "$ command" (prepended by capsule-runtime),
// regardless of `source`. Show the command bulleted; when there's output beyond
// the command and the trailing "Exit code: N" line, show it as dim continuation
// lines. Cap the number of output lines shown to 10 — enough to give a sense of
// what happened without letting one runaway command (e.g. a verbose build) blow
// up a single transcript entry to unbounded height.
const SHELL_OUTPUT_LINE_CAP = 10;

function shellMatch(_source: string, summary: string): boolean {
  return summary.trimStart().startsWith("$ ");
}

/**
 * A command line split into the commands it chains, one per entry, each keeping
 * the operator that joins it to the next (`cat a;`, `cd x &&`).
 *
 * Only top-level `;`, `&&` and `||` split: a pipeline is one command, and
 * anything inside quotes, `$(…)`, backticks, `(…)` or `{…}` is left whole, as is
 * a redirection like `2>&1`. A line this cannot read confidently — an unclosed
 * quote, say — comes back as the single entry it started as, so the worst case
 * is today's behaviour rather than a wrong split.
 */
export function splitShellChain(cmd: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: "'" | '"' | "`" | null = null;
  let start = 0;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === "\\" && quote !== "'") { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\") { i++; continue; }
    if (ch === "'" || ch === '"' || ch === "`") { quote = ch; continue; }
    if (ch === "(" || ch === "{") { depth++; continue; }
    if ((ch === ")" || ch === "}") && depth > 0) { depth--; continue; }
    if (depth > 0) continue;
    let op = "";
    if (ch === ";" && cmd[i + 1] !== ";") op = ";";
    else if (ch === "&" && cmd[i + 1] === "&") op = "&&";
    else if (ch === "|" && cmd[i + 1] === "|") op = "||";
    if (op === "") continue;
    const part = cmd.slice(start, i).trim();
    if (part === "") return [cmd.trim()];
    parts.push(op === ";" ? `${part};` : `${part} ${op}`);
    i += op.length - 1;
    start = i + 1;
  }
  if (quote || depth > 0) return [cmd.trim()];
  const tail = cmd.slice(start).trim();
  if (tail !== "") parts.push(tail);
  // A trailing `;` separates nothing; drop it rather than leave a dangling line.
  else if (parts.length > 0) parts[parts.length - 1] = parts[parts.length - 1].replace(/;$/, "");
  return parts.length > 0 ? parts : [cmd.trim()];
}

/** The non-empty lines between the command and its `Exit code:` line. A
 *  non-zero exit code is reported on the command, not as output. */
function shellOutputLines(lines: string[], exitLineIdx: number): string[] {
  return lines
    .slice(1, exitLineIdx >= 0 ? exitLineIdx : lines.length)
    .filter((l) => l.length > 0);
}

/** Whether a shell step is a chained command (`a; b`, `a && b`, `a || b`) that
 *  printed nothing, so it draws one line per command and no output. Takes the
 *  fence the same way `renderToolArtifact` does. */
export function isOutputlessShellChain(
  source: string,
  summary: string,
  fenceSource?: string | null,
): boolean {
  summary = stripArtifactFence(summary, fenceSource, source);
  const renderer = findRenderer(source, summary);
  if (renderer?.classify(source, summary)?.kind !== "shell") return false;
  const lines = summary.trim().split("\n");
  const exitLineIdx = lines.findIndex((l) => /^Exit code:\s*(-?\d+)/.test(l.trim()));
  if (shellOutputLines(lines, exitLineIdx).length > 0) return false;
  return splitShellChain(firstLine(summary.trim()).replace(/^\$\s+/, "")).length > 1;
}

function shellRender(_source: string, summary: string, width: number): string[] {
  const trimmed = summary.trim();
  const lines = trimmed.split("\n");
  const cmd = firstLine(trimmed);
  const exitLineIdx = lines.findIndex((l) => /^Exit code:\s*(-?\d+)/.test(l.trim()));
  const exitMatch = exitLineIdx >= 0 ? /^Exit code:\s*(-?\d+)/.exec(lines[exitLineIdx].trim()) : null;
  const code = exitMatch ? parseInt(exitMatch[1], 10) : 0;

  const outputLines = shellOutputLines(lines, exitLineIdx);

  // One line per chained command, so `a; b; c` reads as the three things it
  // ran rather than as the start of the first cut off with an ellipsis. The
  // rest hang under the first command's text, past its `$ `, so they read as
  // more of the command and not as its output.
  const commands = splitShellChain(cmd.replace(/^\$\s+/, ""));
  const exitTail = code !== 0 ? ` — exit ${code}` : "";
  const out: string[] = [bulletLine(`$ ${commands[0]}`, width, exitTail)];
  for (const more of commands.slice(1)) {
    const room = Math.max(0, width - 6);
    const label = visibleWidth(more) > room ? `${truncateToWidth(more, Math.max(0, room - 1))}…` : more;
    out.push(`      \x1b[2m${label}\x1b[0m`);
  }
  const shown = outputLines.slice(0, SHELL_OUTPUT_LINE_CAP);
  const contentW = Math.max(0, width - 4);
  for (const line of shown) {
    for (const wrapped of wrapTextWithAnsi(line, contentW)) {
      out.push(`    \x1b[2m${wrapped}\x1b[0m`);
    }
  }
  if (outputLines.length > SHELL_OUTPUT_LINE_CAP) {
    out.push(`    \x1b[2m… (${outputLines.length - SHELL_OUTPUT_LINE_CAP} more lines)\x1b[0m`);
  }
  return out;
}

// Interpreters whose `command` is a whole shell line, run with `-c`. Any other
// shell tool's `command` is only its binary's arguments, so it reads `Using <name>`.
const SHELL_INTERPRETERS = new Set(["bash", "sh", "zsh", "fish", "dash", "ksh"]);

function shellPresent(toolName: string, input: string | undefined): string | undefined {
  if (!SHELL_INTERPRETERS.has(toolName)) return undefined;
  const command = readCallInput(input).string("command")?.trim();
  if (!command) return "Running a command…";
  const [first, ...rest] = splitShellChain(command);
  const head = first.replace(/\s*(?:;|&&|\|\|)$/, "");
  return `Running ${head}${rest.length > 0 ? `, and ${rest.length} more` : ""}`;
}

// ── policy hook refusal ───────────────────────────────────────────────────────
//
// A call a blocking policy hook refused (murmur/hook-command-guard on `on-shell`,
// say) never ran. On `transport: process` the result the harness reports for it is
// the runtime's own text, unfenced, with is_error set:
//   Refused by policy hook '<hook>': <reason>\n\nThis call did not run. Retrying it unchanged will be refused again.
// Matched on that text alone, ahead of every renderer that matches by source, so a
// refused `bash` or `read` call shows the refusal rather than an empty command or
// file row. On `transport: http` the runtime sends no artifact for a refused call:
// the started row is dropped at stream end, and the reason is only in the trace.
// No `present`: while the call is pending it reads as the tool it is.
// `match` sees no outcome, so a call that succeeded but whose result starts with that
// exact text (a `read` of a file holding a saved refusal) also renders as a refusal.
// That is display only: the row carries no `[error, …]` bracket then.
const REFUSAL_RE = /^Refused by policy hook '([^']+)': /;
const REFUSAL_RETRY_PARAGRAPH = /\n\nThis call did not run\. Retrying it unchanged will be refused again\.\s*$/;

function refusalRender(_source: string, summary: string, width: number): string[] {
  const match = REFUSAL_RE.exec(summary);
  const hook = match ? match[1] : "a policy hook";
  const reason = summary.slice(match ? match[0].length : 0).replace(REFUSAL_RETRY_PARAGRAPH, "").trim();
  const lines = continuationLines(reason, width);
  const out = [bulletLine(`Refused by ${hook}`, width), ...lines.slice(0, SHELL_OUTPUT_LINE_CAP)];
  if (lines.length > SHELL_OUTPUT_LINE_CAP) {
    out.push(`    \x1b[2m… (${lines.length - SHELL_OUTPUT_LINE_CAP} more lines)\x1b[0m`);
  }
  return out;
}

registerToolRenderer("refusal", {
  match: (_source, summary) => REFUSAL_RE.test(summary),
  classify: () => ({ kind: "refusal" }),
  render: refusalRender,
});

registerToolRenderer("shell", {
  match: shellMatch,
  classify: () => ({ kind: "shell" }),
  render: shellRender,
  present: shellPresent,
});

// ── file tools ────────────────────────────────────────────────────────────────
//
// tool-read, tool-write, tool-edit and tool-find. Each is matched by its source
// alone, so a failed call — plain text, the tool's error message — renders under
// the same renderer as its success. What reaches nexus is the result's `data`, or
// its `summary` when there is none; the tool's `message`, the only part that names
// the file, never does, so a write or edit row cannot say which file it touched.
// The diff-summary hook's block below names the files instead.

// tool-read: `{"content", "total_lines"}` for a whole file; a ranged or cut read adds
// `start_line`/`end_line`, and a cut one a `truncated` note saying where to continue.
// A large `content` can arrive cut off mid-object, so the line numbers are sniffed
// when the JSON does not parse.
function readRender(_source: string, summary: string, width: number): string[] {
  const s = summary.trim();
  if (!s.startsWith("{")) return [bulletLine(firstLine(s), width)];
  const obj = tryParseJson(s);
  if (obj && "content" in obj && typeof obj.total_lines === "number") {
    const label = typeof obj.start_line === "number" && typeof obj.end_line === "number"
      ? `Read lines ${obj.start_line}-${obj.end_line} of ${obj.total_lines}`
      : `Read the whole file (${plural(Number(obj.total_lines), "line", "lines")})`;
    const out = [bulletLine(label, width)];
    if (typeof obj.truncated === "string") out.push(...continuationLines(obj.truncated, width));
    return out;
  }
  const sniff = (key: string): string | undefined => new RegExp(`"${key}"\\s*:\\s*(\\d+)`).exec(s)?.[1];
  const [start, end, total] = [sniff("start_line"), sniff("end_line"), sniff("total_lines")];
  if (start !== undefined && end !== undefined && total !== undefined) {
    return [bulletLine(`Read lines ${start}-${end} of ${total}`, width)];
  }
  if (total !== undefined) {
    return [bulletLine(`Read the whole file (${plural(Number(total), "line", "lines")})`, width)];
  }
  return [bulletLine("Read a file", width)];
}

function readPresent(toolName: string, input: string | undefined, context: PresentContext): string | undefined {
  if (toolName !== TOOL_READ) return undefined;
  const call = readCallInput(input);
  const path = call.string("path");
  if (path === undefined) return "Reading…";
  const [start, end] = [call.number("start_line"), call.number("end_line")];
  const range = start !== undefined && end !== undefined
    ? `, lines ${start} to ${end}`
    : start !== undefined ? `, from line ${start}` : "";
  return `Reading ${presentPath(path, context)}${range}`;
}

registerToolRenderer("read", {
  match: (source) => source === TOOL_READ,
  classify: () => ({ kind: "read" }),
  render: readRender,
  present: readPresent,
});

// tool-write: `<n> bytes written`.
const WRITE_RESULT_RE = /^(\d+) bytes written$/;

function writeRender(_source: string, summary: string, width: number): string[] {
  const s = summary.trim();
  const m = WRITE_RESULT_RE.exec(s);
  if (!m) return [bulletLine(firstLine(s), width)];
  const bytes = Number(m[1]);
  const size = bytes < 1024 ? plural(bytes, "byte", "bytes") : formatInputSize(bytes);
  return [bulletLine(`Wrote a file (${size})`, width)];
}

function writePresent(toolName: string, input: string | undefined, context: PresentContext): string | undefined {
  if (toolName !== TOOL_WRITE) return undefined;
  const path = readCallInput(input).string("path");
  return path === undefined ? "Writing…" : `Writing ${presentPath(path, context)}`;
}

registerToolRenderer("write", {
  match: (source) => source === TOOL_WRITE,
  classify: () => ({ kind: "edit" }),
  render: writeRender,
  present: writePresent,
});

// tool-edit: `<M> edits` (the tool writes `1 edits` for one); a failure names the
// failing edit as `edit <n> of <m>: …`, and the file is then unchanged.
const EDIT_RESULT_RE = /^(\d+) edits?$/;
const EDIT_FAILURE_RE = /^edit (\d+) of (\d+): (.+)$/;

function editToolRender(_source: string, summary: string, width: number): string[] {
  const s = summary.trim();
  const applied = EDIT_RESULT_RE.exec(s);
  if (applied) return [bulletLine(`Applied ${plural(Number(applied[1]), "edit", "edits")}`, width)];
  const failed = EDIT_FAILURE_RE.exec(firstLine(s));
  if (failed) return [bulletLine(`Edit ${failed[1]} of ${failed[2]} failed: ${failed[3]}`, width)];
  return [bulletLine(firstLine(s), width)];
}

// The number of changes is known only once the whole `edits` array has arrived.
function editPresent(toolName: string, input: string | undefined, context: PresentContext): string | undefined {
  if (toolName !== TOOL_EDIT) return undefined;
  const call = readCallInput(input);
  const path = call.string("path");
  if (path === undefined) return "Editing…";
  const edits = call.whole?.edits;
  const count = Array.isArray(edits) ? `, ${plural(edits.length, "change", "changes")}` : "";
  return `Editing ${presentPath(path, context)}${count}`;
}

registerToolRenderer("edit", {
  match: (source) => source === TOOL_EDIT,
  classify: () => ({ kind: "edit" }),
  render: editToolRender,
  present: editPresent,
});

// tool-find: `{"matches": [{path, line, text, …}]}`, with a `capped` note when the
// search stopped at one of its limits. The pattern is in the call, not the result,
// so it cannot be shown here.
const FIND_MATCHES_SHOWN = 5;

function findRender(_source: string, summary: string, width: number): string[] {
  const s = summary.trim();
  if (!s.startsWith("{")) return [bulletLine(firstLine(s), width)];
  const obj = tryParseJson(s);
  if (!obj || !Array.isArray(obj.matches)) {
    return [bulletLine(`Searched file contents${s.includes('"capped"') ? " (capped)" : ""}`, width)];
  }
  const matches = obj.matches as Array<Record<string, unknown>>;
  const capped = typeof obj.capped === "string" ? obj.capped : undefined;
  const files = new Set(matches.map((m) => m.path)).size;
  const header = matches.length === 0
    ? "Found no matches"
    : `Found ${plural(matches.length, "match", "matches")} in ${plural(files, "file", "files")}`;
  const out = [bulletLine(`${header}${capped !== undefined ? " (capped)" : ""}`, width)];
  for (const m of matches.slice(0, FIND_MATCHES_SHOWN)) {
    const text = firstLine(String(m.text ?? ""));
    out.push(continuationLine(`${String(m.path)}:${String(m.line)}: ${text}`, width));
  }
  if (matches.length > FIND_MATCHES_SHOWN) {
    out.push(continuationLine(`… (${matches.length - FIND_MATCHES_SHOWN} more matches)`, width));
  }
  if (capped !== undefined) out.push(...continuationLines(capped, width));
  return out;
}

function findPresent(toolName: string, input: string | undefined, context: PresentContext): string | undefined {
  if (toolName !== TOOL_FIND) return undefined;
  const call = readCallInput(input);
  const pattern = call.string("pattern");
  if (pattern === undefined) return "Searching…";
  const dir = call.string("dir");
  const glob = call.string("glob");
  const where = dir !== undefined ? ` in ${presentPath(dir, context)}` : glob !== undefined ? ` in ${glob}` : "";
  return `Searching for "${pattern}"${where}`;
}

registerToolRenderer("search", {
  match: (source) => source === TOOL_FIND,
  classify: () => ({ kind: "search" }),
  render: findRender,
  present: findPresent,
});

// ── diff summary ──────────────────────────────────────────────────────────────
//
// The hook-diff-summary hook: a full unified-diff render of what tool-write and
// tool-edit changed, spliced before the closing narrative text. A summary naming
// no files renders nothing.

registerToolRenderer("diff-summary", {
  match: (source) => source === HOOK_DIFF_SUMMARY,
  classify: (_source, summary) =>
    parseDiffSummary(summary).length === 0 ? null : { kind: "edit", placement: "before-closing-text" },
  render: (_source, summary, width) => renderDiff(parseDiffSummary(summary), width),
});

// ── git ───────────────────────────────────────────────────────────────────────

function gitMatch(source: string): boolean {
  return source === TOOL_GIT;
}

const GIT_PHRASES: Record<string, string> = {
  status: "Checking git status",
  diff: "Reading the git diff",
  log: "Reading the git log",
  show: "Reading a commit",
  add: "Staging files",
  commit: "Committing",
  push: "Pushing",
  pull: "Pulling",
  fetch: "Fetching",
  branch: "Working with branches",
  merge: "Merging",
  stash: "Stashing changes",
};

function gitPresent(toolName: string, input: string | undefined): string | undefined {
  if (toolName !== TOOL_GIT) return undefined;
  const call = readCallInput(input);
  const operation = call.string("operation");
  if (operation === undefined) return "Using git…";
  if (operation === "checkout" || operation === "switch") {
    const target = call.string("branch") ?? call.string("ref");
    return target !== undefined ? `Switching to ${target}` : "Switching branches";
  }
  return Object.hasOwn(GIT_PHRASES, operation) ? GIT_PHRASES[operation] : `Running git ${operation.replace(/_/g, " ")}`;
}

registerToolRenderer("git", {
  match: gitMatch,
  classify: () => ({ kind: "git" }),
  render: (_source, summary, width) => [bulletLine(gitLabel(summary), width)],
  present: gitPresent,
});

// ── create ────────────────────────────────────────────────────────────────────

function createMatch(source: string): boolean {
  return source === TOOL_CREATE;
}

registerToolRenderer("create", {
  match: createMatch,
  classify: () => ({ kind: "create" }),
  render: (_source, summary, width) => [bulletLine(createLabel(summary), width)],
  present: (toolName, input) => {
    if (toolName !== TOOL_CREATE) return undefined;
    const name = readCallInput(input).string("name");
    return name === undefined ? "Creating…" : `Creating tool ${name}`;
  },
});

// ── request-input ────────────────────────────────────────────────────────────

function requestInputMatch(source: string): boolean {
  return source === TOOL_REQUEST_INPUT;
}

registerToolRenderer("request-input", {
  match: requestInputMatch,
  classify: () => ({ kind: "request-input" }),
  render: (_source, _summary, width) => [bulletLine("input requested", width)],
  present: (toolName) => (toolName === TOOL_REQUEST_INPUT ? "Asking you a question" : undefined),
});

// ── browser ───────────────────────────────────────────────────────────────────
//
// murmur/tool-browser: one row per call. What reaches nexus is the result's `data`
// (or, failing that, its `summary`, `<action>: <first line of data>`). Every string
// on it comes from a web page — titles, URLs, accessible names, console text — so
// each line is put through sanitizeWireText before it is drawn.

const BROWSER_ACTIONS = [
  "open", "snapshot", "click", "type", "press", "select", "wait", "back", "console", "network", "screenshot", "close",
] as const;
const BROWSER_SUMMARY_PREFIX = new RegExp(`^(?:${BROWSER_ACTIONS.join("|")}): `);
// A change summary's console line, which starts like the summary form of `console`.
const BROWSER_CONSOLE_NOTE = /^console: \d+ new error/;
const BROWSER_CHANGE_FIRST = /^(?:url: |title: |changed: \+\d+ -\d+ lines|no visible change$|dialog: |console: \d+ new error)/;
const BROWSER_SCREENSHOT = /^saved (.+) \((\d+)x(\d+), (\d+) KB\)$/;
const BROWSER_NETWORK_ENTRY = /^\[(?:\d{3}|failed)\] /;
const BROWSER_DROPPED = /^… \d+ earlier entries dropped/;
const BROWSER_SHOWN = 5;
const BROWSER_EXACT: Readonly<Record<string, string>> = {
  "no new console messages": "No new console messages",
  "no failed requests": "No failed requests",
  "browser closed": "Closed the browser",
  "nothing to go back to": "Nothing to go back to",
};

/** A bullet whose text is never cut: it wraps onto dim continuation lines instead. */
function wrappedBullet(text: string, width: number): string[] {
  const contentW = Math.max(1, width - 4);
  const rows = text.split("\n").flatMap((line) => wrapTextWithAnsi(line, contentW));
  if (rows.length === 0) return [bulletLine("", width)];
  return [`  \x1b[2m· ${rows[0]}\x1b[0m`, ...rows.slice(1).map((row) => `    \x1b[2m${row}\x1b[0m`)];
}

/** Up to BROWSER_SHOWN lines as dim continuations, then `… (n more<unit>)`. */
function browserShown(lines: readonly string[], width: number, unit: string): string[] {
  const out = lines.slice(0, BROWSER_SHOWN).map((line) => continuationLine(line, width));
  if (lines.length > BROWSER_SHOWN) out.push(continuationLine(`… (${lines.length - BROWSER_SHOWN} more${unit})`, width));
  return out;
}

function browserRender(_source: string, summary: string, width: number): string[] {
  let text = summary.trim();
  if (BROWSER_SUMMARY_PREFIX.test(text) && !BROWSER_CONSOLE_NOTE.test(text)) text = text.replace(BROWSER_SUMMARY_PREFIX, "");
  let lines = text.split("\n").map(sanitizeWireText).filter((line) => line !== "");
  // The first result after a browser starts opens with its banner, and after a crash a
  // second `browser: the previous browser exited …` line; both sit above the result's
  // own text, error or not. They are wrapped, never cut: the banner says whether
  // Chrome's sandbox is on and why not.
  const banners: string[] = [];
  while (lines.length > 1 && lines[0].startsWith("browser: ")) {
    banners.push(lines[0]);
    lines = lines.slice(1);
  }
  const rows = browserBody(lines, width);
  if (banners.length === 0) return rows;
  return [rows[0], ...continuationLines(banners.join("\n"), width), ...rows.slice(1)];
}

function browserBody(lines: readonly string[], width: number): string[] {
  const first = lines[0] ?? "";

  const page = /^page: (.*)$/.exec(first);
  if (page) {
    // A leading space finds the separator after an empty title too.
    const body = ` ${page[1]}`;
    const split = body.lastIndexOf(" — ");
    const title = split === -1 ? "" : body.slice(0, split).trim();
    const url = split === -1 ? body.trim() : body.slice(split + 3).trim();
    const nodes = lines.slice(1).filter((line) => line.startsWith("- ")).length;
    const where = title === "" ? url : `"${title}" — ${url}`;
    const notes = lines.slice(1).filter((line) => line.startsWith("page still loading") || line.startsWith("… cut at "));
    return [bulletLine(`Read the page ${where} (${plural(nodes, "line", "lines")})`, width), ...notes.map((n) => continuationLine(n, width))];
  }

  if (BROWSER_CHANGE_FIRST.test(first)) {
    const url = lines.find((line) => line.startsWith("url: "))?.slice(5);
    const changed = lines.map((line) => /^changed: \+(\d+) -(\d+) lines$/.exec(line)).find((m) => m !== null);
    const label = url !== undefined
      ? `Went to ${url}`
      : changed
        ? `Changed the page (+${changed[1]} -${changed[2]} lines)`
        : "No visible change";
    const diff = lines.filter((line) => line.startsWith("+ ") || line.startsWith("- "));
    const notes = lines.filter((line) => line.startsWith("title: ") || line.startsWith("dialog: ") || line.startsWith("console: "));
    return [bulletLine(label, width), ...browserShown(diff, width, " lines"), ...notes.map((n) => continuationLine(n, width))];
  }

  const shot = lines.length === 1 ? BROWSER_SCREENSHOT.exec(first) : null;
  if (shot) return wrappedBullet(`Saved a screenshot: ${shot[1]} (${shot[2]}x${shot[3]}, ${shot[4]} KB)`, width);

  if (lines.length === 1 && Object.hasOwn(BROWSER_EXACT, first)) return [bulletLine(BROWSER_EXACT[first], width)];

  const dropped = lines.filter((line) => BROWSER_DROPPED.test(line));
  const entries = lines.filter((line) => line.startsWith("["));
  if (entries.length > 0 && entries.length + dropped.length === lines.length) {
    if (entries.every((line) => BROWSER_NETWORK_ENTRY.test(line)) && dropped.length === 0) {
      return [bulletLine(`${plural(entries.length, "failed request", "failed requests")}`, width), ...browserShown(entries, width, "")];
    }
    const errors = entries.filter((line) => line.startsWith("[error]") || line.startsWith("[exception]")).length;
    const label = `Read ${plural(entries.length, "console message", "console messages")}${errors > 0 ? `, ${plural(errors, "error", "errors")}` : ""}`;
    return [bulletLine(label, width), ...dropped.map((d) => continuationLine(d, width)), ...browserShown(entries, width, "")];
  }
  if (entries.length === 0 && dropped.length > 0 && dropped.length === lines.length) {
    return [bulletLine("Read 0 console messages", width), ...dropped.map((d) => continuationLine(d, width))];
  }

  // An error, or anything this does not know: all of it, never cut.
  return wrappedBullet(lines.join("\n"), width);
}

/** The accessible name the newest earlier browser result gave `ref`, sanitised. */
function browserRefName(ref: string, context: PresentContext): string | undefined {
  const marker = `[ref=${ref}]`;
  const earlier = context.earlier ?? [];
  for (let i = earlier.length - 1; i >= 0; i--) {
    const item = earlier[i];
    if (item.source !== TOOL_BROWSER) continue;
    const lines = stripArtifactFence(item.summary, item.fenceSource, item.source).split("\n");
    for (let j = lines.length - 1; j >= 0; j--) {
      if (!lines[j].includes(marker)) continue;
      const name = /"((?:[^"\\]|\\.)*)"/.exec(lines[j])?.[1];
      if (name === undefined) continue;
      const clean = sanitizeWireText(name.replace(/\\(.)/g, "$1"));
      if (clean !== "") return clean;
    }
  }
  return undefined;
}

/** `"<name>"` from an earlier snapshot, else the bare ref, else undefined. */
function browserTarget(ref: string | undefined, context: PresentContext): string | undefined {
  if (ref === undefined) return undefined;
  const name = browserRefName(ref, context);
  return name !== undefined ? `"${name}"` : sanitizeWireText(ref);
}

function browserOpenTarget(url: string, context: PresentContext): string {
  const clean = sanitizeWireText(url);
  if (clean.startsWith("file://")) {
    let filePath = clean.slice("file://".length);
    try {
      filePath = decodeURI(filePath);
    } catch {
      // Not percent-encoded the way a URL should be; shown as written.
    }
    const shown = presentPath(filePath, context);
    if (shown !== filePath) return shown;
  }
  return presentPath(clean, context);
}

function browserPresent(toolName: string, input: string | undefined, context: PresentContext): string | undefined {
  if (toolName !== TOOL_BROWSER) return undefined;
  const call = readCallInput(input);
  const action = call.string("action");
  const str = (key: string): string | undefined => {
    const v = call.string(key);
    return v === undefined ? undefined : sanitizeWireText(v);
  };
  switch (action) {
    case undefined:
      return "Using the browser…";
    case "open": {
      const url = call.string("url");
      return url === undefined ? "Opening…" : `Opening ${browserOpenTarget(url, context)}`;
    }
    case "snapshot":
      return call.string("ref") !== undefined ? "Reading part of the page" : "Reading the page";
    case "click": {
      const target = browserTarget(call.string("ref"), context);
      return target === undefined ? "Clicking…" : `Clicking ${target}`;
    }
    case "type": {
      const target = browserTarget(call.string("ref"), context);
      return target === undefined ? "Typing…" : `Typing into ${target}`;
    }
    case "press": {
      const key = str("key");
      return key === undefined ? "Pressing a key…" : `Pressing ${key}`;
    }
    case "select": {
      const value = str("value");
      return value === undefined ? "Choosing…" : `Choosing "${value}"`;
    }
    case "wait": {
      const text = str("text");
      if (text !== undefined) return `Waiting for "${text}"`;
      const target = browserTarget(call.string("ref"), context);
      if (target !== undefined) return `Waiting for ${target}`;
      const ms = call.number("ms");
      return ms !== undefined ? `Waiting ${ms} ms` : "Waiting…";
    }
    case "back":
      return "Going back";
    case "console":
      return "Reading the console";
    case "network":
      return "Checking failed requests";
    case "screenshot":
      return call.whole?.full_page === true ? "Taking a screenshot of the whole page" : "Taking a screenshot";
    case "close":
      return "Closing the browser";
    default:
      return "Using the browser…";
  }
}

registerToolRenderer("browser", {
  match: (source) => source === TOOL_BROWSER,
  classify: () => ({ kind: "browser" }),
  render: browserRender,
  present: browserPresent,
});

// ── hand-offs ────────────────────────────────────────────────────────────────
//
// call-member and delegate-task return at once, saying who took the work; the
// answer arrives in the same conversation after the turn ends. Their rows draw as
// the generic fallback does. A call-member `busy` is still open — the runtime
// keeps offering the member the task until its deadline — while `failed` and
// `rejected` close it, and a refusal is plain text. A call-member result has
// the runtime's note on the line after the closing fence; the shared parsers in
// handoffs.ts read the JSON object past it.

function handOffOf(name: string | undefined, callId: string | undefined): HandOff | undefined {
  if (name === undefined || callId === undefined) return undefined;
  name = sanitizeWireText(name);
  return name === "" ? undefined : { name, callId };
}

registerToolRenderer("call-member", {
  match: (source) => source === CALL_MEMBER,
  classify: () => ({ kind: "generic" }),
  render: (source, summary, width) => [bulletLine(genericLabel(source, summary), width)],
  present: (toolName, input) => {
    if (toolName !== CALL_MEMBER) return undefined;
    const member = readCallInput(input).string("member");
    return member === undefined ? "Asking a member…" : `Asking ${member}`;
  },
  handOff: (summary) => {
    const result = parseMemberCallResult(summary);
    if (!result || (result.status !== "started" && result.status !== "busy")) return undefined;
    return handOffOf(result.member, result.call_id);
  },
});

registerToolRenderer("delegate-task", {
  match: (source) => source === DELEGATE_TASK,
  classify: () => ({ kind: "generic" }),
  render: (source, summary, width) => [bulletLine(genericLabel(source, summary), width)],
  present: (toolName, input) => {
    if (toolName !== DELEGATE_TASK) return undefined;
    const capsule = readCallInput(input).string("capsule");
    return capsule === undefined ? "Handing off…" : `Handing off to ${capsule}`;
  },
  handOff: (summary) => {
    const result = parseDelegateResult(summary);
    if (!result || result.status !== "started") return undefined;
    return handOffOf(result.capsule, result.delegation_id);
  },
});

// ── Per-tool label helpers (fallback sniffing for truncated JSON) ──────────────

function gitLabel(summary: string): string {
  const s = summary.trim();

  if (s.startsWith("{")) {
    try {
      const obj = JSON.parse(s) as Record<string, unknown>;
      if (typeof obj.short_hash === "string") {
        return `commit ${obj.short_hash.slice(0, 7)}`;
      }
      if (typeof obj.hash === "string" && !("entries" in obj)) {
        return `commit ${(obj.hash).slice(0, 7)}`;
      }
      if (Array.isArray(obj.entries)) return "git status";
      if ("diff" in obj) return "git diff";
      if (typeof obj.name === "string") return `branch ${obj.name}`;
      if (typeof obj.stash_ref === "string") return "stash pushed";
    } catch {
      // Truncated JSON — keyword detection
    }
    if (s.includes('"short_hash"')) {
      const m = /"short_hash"\s*:\s*"([^"]+)"/.exec(s);
      return m ? `commit ${m[1].slice(0, 7)}` : "git commit";
    }
    if (s.includes('"hash"')) return "git commit";
    if (s.includes('"entries"')) return "git status";
    if (s.includes('"diff"')) return "git diff";
    if (s.includes('"name"')) return "git branch";
    return "git";
  }

  return s || "git";
}

function createLabel(summary: string): string {
  const s = summary.trim();
  if (s.startsWith("Created ")) return s.replace(/\/$/, "");
  return s || "create";
}

// ── Fallback for unregistered tools ─────────────────────────────────────────

function genericLabel(source: string, summary: string): string {
  const s = firstLine(summary.trim());
  if (!s || s.startsWith("{") || s.startsWith("[")) {
    return `Using the ${formatToolName(source)} tool`;
  }
  if (s.length > 80) return s.slice(0, 79) + "…";
  return s.replace(/:(\d+)$/, "");
}

function formatToolName(name: string): string {
  return name.replace(/^(?:tool|hook)-/, "").replace(/-/g, " ");
}
