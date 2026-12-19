import { Writable } from "node:stream";

import { runTransitCli } from "../cli.js";
import { TRANSIT_USAGE_HINT } from "../usage.js";
import type { TransitCliIo } from "../command.js";
import { shellQuote } from "../host/shell.js";
import type { RefusalSlot } from "../json.js";
import { personLifts, withLift } from "../lift.js";
import type { BoardToolErrorCode } from "./call.js";
import { commandWords, verbArgv, type BoardToolInput, type BoardToolVerb } from "./verbs.js";
import { errorMessage, isRecord } from "../../util.js";

// One board tool verb run in-process as a named caller, and its output read
// into a result (ADR 0019). The board tool runs a verb this way when a capsule
// calls it.

/** What a verb's command did: its result read per the verb's kind, or its refusal. */
type VerbOutcome =
  | {
      ok: true;
      exit: 0;
      /** The command's JSON document, or its JSON lines, or null for a verb that prints text. */
      result: unknown;
      /** The command's stdout, trimmed, for a verb that prints text; else null. */
      output: string | null;
      /** The command's stdout, trimmed. */
      stdout: string;
    }
  | { ok: false; exit: number; code: BoardToolErrorCode; message: string };

/** How `execVerb` runs a verb: where, as whom, why, and with which CLI options. */
interface ExecVerbContext {
  projectDir: string;
  presetFile?: string | null;
  /** The reason a write records; required for a verb that writes. */
  reason: string | null;
  /** Who the command acts as (`TransitCliIo.actor`). */
  actor: string;
  /** A grant's `protect:`. */
  protect: readonly string[];
  /** The calling capsule, for a capsule-scoped verb. */
  capsule?: string;
  io?: Omit<Partial<TransitCliIo>, "cwd" | "stdout" | "stderr" | "actor" | "refusal" | "protectedStages" | "interactive" | "confirm">;
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function collector(): { stream: Writable; text: () => string } {
  let buf = "";
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, done) {
      buf += chunk.toString();
      done();
    },
  });
  return { stream, text: () => buf };
}

function parseJson(text: string): unknown {
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Runs `verb` with checked `input` in-process: the argv `verbArgv` builds, no
 * terminal, every question answered no, as `ctx.actor`, with `ctx.protect` as
 * the protected stages. A refusal is the command's JSON error document, else
 * its first refusal, else its stderr without the usage hint (`failed`). A
 * `protected-stage` refusal ends with the line naming the command a person
 * runs to make the move.
 */
export async function execVerb(verb: BoardToolVerb, input: BoardToolInput, ctx: ExecVerbContext): Promise<VerbOutcome> {
  const outcome = await runVerb(verb, input, ctx);
  if (outcome.ok || outcome.code !== "protected-stage") return outcome;
  return { ...outcome, message: withLift(outcome.message, personLifts(requestCommandLine(verb, input))) };
}

async function runVerb(verb: BoardToolVerb, input: BoardToolInput, ctx: ExecVerbContext): Promise<VerbOutcome> {
  const command = commandWords(verb, input);
  const out = collector();
  const err = collector();
  const refusal: RefusalSlot = { code: null, message: null };
  const argv = verbArgv(verb, input, {
    projectDir: ctx.projectDir,
    presetFile: ctx.presetFile ?? null,
    reason: ctx.reason,
    ...(ctx.capsule === undefined ? {} : { capsule: ctx.capsule }),
  });
  let exit: number;
  try {
    exit = await runTransitCli(argv, {
      ...(ctx.io ?? {}),
      cwd: ctx.projectDir,
      stdout: out.stream,
      stderr: err.stream,
      interactive: false,
      confirm: async () => false,
      actor: ctx.actor,
      protectedStages: ctx.protect,
      refusal,
    });
  } catch (e) {
    return { ok: false, exit: 1, code: "failed", message: `nexus transit ${command}: ${oneLine(errorMessage(e))}` };
  }
  const stdout = out.text().trim();

  if (exit !== 0) {
    const doc = parseJson(stdout);
    if (isRecord(doc) && isRecord(doc.error) && typeof doc.error.code === "string" && typeof doc.error.message === "string") {
      return { ok: false, exit, code: doc.error.code as BoardToolErrorCode, message: doc.error.message };
    }
    if (refusal.code !== null) return { ok: false, exit, code: refusal.code, message: refusal.message ?? "" };
    const text = err
      .text()
      .split("\n")
      .filter((l) => l !== TRANSIT_USAGE_HINT)
      .join("\n")
      .trim();
    return { ok: false, exit, code: "failed", message: text === "" ? `nexus transit ${command} exited ${exit}` : text };
  }

  let result: unknown = null;
  if (verb.result === "doc") {
    result = parseJson(stdout);
    if (result === undefined) return { ok: false, exit: 0, code: "failed", message: `nexus transit ${command} printed no JSON document` };
  } else if (verb.result === "lines") {
    const lines = stdout === "" ? [] : stdout.split("\n");
    const parsed = lines.map(parseJson);
    if (parsed.some((l) => l === undefined)) return { ok: false, exit: 0, code: "failed", message: `nexus transit ${command} printed a line that is not JSON` };
    result = parsed;
  }
  return { ok: true, exit: 0, result, output: verb.result === "text" ? stdout : null, stdout };
}

const DROPPED_FLAGS = ["--reason=", "--project=", "--preset=", "--capsule="];

/**
 * The command a call runs, as a person reads it: `nexus transit ` and the
 * shell-quoted words of `verbArgv`, without `--json`, `--yes`, `--reason=…`,
 * `--project=…`, `--preset=…`, `--capsule=…` and the `--` separator; e.g.
 * `nexus transit mv 1 Review`. Pure.
 */
export function requestCommandLine(verb: BoardToolVerb, input: BoardToolInput): string {
  const argv = verbArgv(verb, input, {
    projectDir: "/",
    presetFile: null,
    reason: verb.writes ? "-" : null,
    ...(verb.capsuleScoped ? { capsule: "-" } : {}),
  });
  const sep = argv.indexOf("--");
  const head = (sep === -1 ? argv : argv.slice(0, sep)).filter(
    (w) => w !== "--json" && w !== "--yes" && !DROPPED_FLAGS.some((flag) => w.startsWith(flag)),
  );
  const tail = sep === -1 ? [] : argv.slice(sep + 1);
  return `nexus transit ${shellQuote([...head, ...tail])}`;
}
