import fs from "node:fs";

import type { AddErrorCode } from "../authorCommand.js";
import type { TransitErrorCode } from "../json.js";
import { BoardError, BoardFileError, openBoard } from "../board/index.js";
import { hasTransitCommand } from "../usage.js";
import type { TransitCliIo } from "../command.js";
import { personLifts, withLift } from "../lift.js";
import { boardLogJson, logEntryActor } from "../logCommand.js";
import { execVerb, requestCommandLine } from "./exec.js";
import { CAPSULE_NAME, SESSION_ID, boardToolActor } from "./identity.js";
import { parseGrant, type BoardToolGrant } from "./grant.js";
import { checkInput } from "./input.js";
import { BOARD_TOOL_VERBS, commandWords, findVerb, type BoardToolFieldType, type BoardToolGroup } from "./verbs.js";
import { isRecord } from "../../util.js";

// One board tool call (ADR 0019): the relay's envelope checked step by step,
// then the verb's command run in-process under the capsule's name. Nothing
// opens the board for writing before the command runs, so every refusal up to
// there writes nothing.

/** The codes the tool itself refuses with, before or instead of running a command. */
type BoardToolRefusalCode =
  | "bad-envelope"
  | "bad-identity"
  | "bad-grant"
  | "wrong-board"
  | "unknown-verb"
  | "not-granted"
  | "bad-input"
  | "no-reason"
  | "unavailable"
  | "protected-stage";

/** Every `error.code` an answer may carry: the tool's own, a command's `--json` code, or `add`'s card-layer reason. */
export type BoardToolErrorCode = BoardToolRefusalCode | TransitErrorCode | AddErrorCode;

export type BoardToolAnswer =
  | {
      ok: true;
      verb: string;
      effect: "read" | "mutate";
      /** The command's JSON document, or its JSON lines, or null for a verb that prints text. */
      result: unknown;
      /** The command's stdout, trimmed, for a verb that prints text; else null. */
      output: string | null;
      /** For a write, every board log entry it made (`nexus transit log --json`'s shape); for a read, empty. */
      logged: unknown[];
    }
  | {
      ok: false;
      verb: string | null;
      effect: "none";
      error: { code: BoardToolErrorCode; message: string };
      /** The command's exit code, when it ran. */
      exit?: number;
    };

/** What `serve` fixes for every call: the project, its preset, and the CLI options its commands run with. */
export interface BoardToolContext {
  projectDir: string;
  presetFile?: string | null;
  /** Passed to every command the tool runs (tests: `interventions`, `boardOptions`, `machineFile`, `now`). */
  io?: Omit<Partial<TransitCliIo>, "cwd" | "stdout" | "stderr" | "actor" | "refusal" | "protectedStages" | "interactive" | "confirm">;
}

export { CAPSULE_NAME, SESSION_ID, boardToolActor } from "./identity.js";

interface BoardToolHelp {
  board: string;
  verbs: { verb: string; group: BoardToolGroup; fields: Record<string, { type: BoardToolFieldType; required: boolean }> }[];
  protect: readonly string[];
}

/** `help`'s result: the granted verbs, in table order, each with its fields. */
export function boardToolHelp(grant: BoardToolGrant): BoardToolHelp {
  return {
    board: grant.board,
    verbs: BOARD_TOOL_VERBS.filter((v) => grant.verbs.has(v.verb)).map((v) => ({
      verb: v.verb,
      group: v.group,
      fields: Object.fromEntries(v.fields.map((fl) => [fl.name, { type: fl.type, required: fl.required }])),
    })),
    protect: [...grant.protect],
  };
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, " ").trim();
}

function refused(verb: string | null, code: BoardToolErrorCode, message: string, exit?: number): BoardToolAnswer {
  return { ok: false, verb, effect: "none", error: { code, message }, ...(exit === undefined ? {} : { exit }) };
}

/** A call's answer, and the actor it ran (or would have run) as; null before the identity is known. */
export interface BoardToolCallRecord {
  answer: BoardToolAnswer;
  actor: string | null;
}

/** Answers one board tool call: envelope v1 in, one answer out, with the actor it was made as for `serve`'s call log. Rejects only when the board cannot be read. */
export async function runBoardToolCall(envelope: unknown, ctx: BoardToolContext): Promise<BoardToolCallRecord> {
  // 1. The envelope.
  if (!isRecord(envelope) || envelope.envelope !== 1) {
    const got = isRecord(envelope) ? JSON.stringify(envelope.envelope ?? null) : "no object";
    return {
      answer: refused(null, "bad-envelope", `nexus transit tool: the call must be a JSON object with "envelope": 1, got ${got}`),
      actor: null,
    };
  }
  // 2. Who is calling.
  const { capsule, session } = envelope;
  if (typeof capsule !== "string" || !CAPSULE_NAME.test(capsule)) {
    return { answer: refused(null, "bad-identity", `nexus transit tool: capsule must be a capsule name, got ${JSON.stringify(capsule ?? null)}`), actor: null };
  }
  if (typeof session !== "string" || !SESSION_ID.test(session)) {
    return {
      answer: refused(null, "bad-identity", `nexus transit tool: session must be ses_ and 32 lowercase hex digits, got ${JSON.stringify(session ?? null)}`),
      actor: null,
    };
  }
  const who = `capsule ${capsule} session ${session}`;
  // 3. The grant.
  const parsed = parseGrant(envelope.config);
  if (!parsed.ok) return { answer: refused(null, "bad-grant", parsed.message), actor: who };
  const { grant } = parsed;
  // 4. The board it names is the one served.
  const served = realpathOrNull(ctx.projectDir) ?? ctx.projectDir;
  const named = realpathOrNull(grant.board);
  if (named !== served) {
    return {
      answer: refused(
        null,
        "wrong-board",
        `nexus transit tool: the capsule's grant names the board ${grant.board}${named === null ? " (no such directory)" : ""}, but this tool serves ${ctx.projectDir}`,
      ),
      actor: who,
    };
  }
  // 5. The verb.
  const input = envelope.input;
  if (!isRecord(input) || typeof input.verb !== "string") {
    return { answer: refused(null, "bad-input", 'nexus transit tool: input must be an object with a "verb"; "help" lists the verbs this capsule holds'), actor: who };
  }
  if (input.verb === "help") {
    return {
      answer: { ok: true, verb: "help", effect: "read", result: boardToolHelp(grant), output: null, logged: [] },
      actor: who,
    };
  }
  const verb = findVerb(input.verb);
  if (verb === undefined) {
    return {
      answer: refused(
        null,
        "unknown-verb",
        `nexus transit tool: ${JSON.stringify(input.verb).slice(0, 80)} is not a board tool verb; verbs: help, ${BOARD_TOOL_VERBS.map((v) => v.verb).join(", ")}`,
      ),
      actor: who,
    };
  }
  // 6. Granted. From here the log names the verb's command (`dep`'s op once its input is checked).
  const asVerb = boardToolActor(capsule, session, verb.command.join(" "));
  if (!grant.verbs.has(verb.verb)) {
    const list = BOARD_TOOL_VERBS.filter((v) => grant.verbs.has(v.verb)).map((v) => v.verb);
    const asked = checkInput(verb, input);
    const lift = personLifts(asked.ok ? requestCommandLine(verb, asked.input) : `nexus transit ${verb.command.join(" ")}`);
    return {
      answer: refused(verb.verb, "not-granted", withLift(`nexus transit tool: ${verb.verb} is not granted to capsule ${capsule}; granted: ${list.join(", ")}`, lift)),
      actor: asVerb,
    };
  }
  // 7. Its input.
  const checked = checkInput(verb, input);
  if (!checked.ok) return { answer: refused(verb.verb, checked.code, checked.message), actor: asVerb };
  const command = commandWords(verb, checked.input);
  const actor = boardToolActor(capsule, session, command);
  // 8. The command is there.
  if (!hasTransitCommand(verb.command[0])) {
    return { answer: refused(verb.verb, "unavailable", `nexus transit tool: this nexus has no ${verb.command[0]} command`), actor };
  }

  const boardIo = ctx.io ?? {};

  // 9. For a write, the newest event before it, read and closed.
  let before: string | undefined;
  if (verb.writes) {
    try {
      const board = await openBoard({ projectDir: ctx.projectDir, mustExist: true, ...boardIo.boardOptions });
      try {
        before = (await board.boardLog({ limit: 1 })).at(-1)?.event.eventId;
      } finally {
        await board.close();
      }
    } catch (err) {
      if (err instanceof BoardFileError && err.reason === "missing") {
        return { answer: refused(verb.verb, "no-board", `nexus transit tool: no board in ${ctx.projectDir}`), actor };
      }
      if (err instanceof BoardError) return { answer: refused(verb.verb, "board-unreadable", `nexus transit tool: ${oneLine(err.message)}`), actor };
      throw err;
    }
  }

  // 10–12. The command, in-process, under the capsule's name, and its result or refusal.
  const outcome = await execVerb(verb, checked.input, {
    projectDir: ctx.projectDir,
    presetFile: ctx.presetFile ?? null,
    reason: checked.reason,
    actor,
    protect: grant.protect,
    capsule,
    io: boardIo,
  });
  if (!outcome.ok) return { answer: refused(verb.verb, outcome.code, outcome.message, outcome.exit), actor };

  const logged: unknown[] = [];
  if (verb.writes) {
    const board = await openBoard({ projectDir: ctx.projectDir, mustExist: true, ...boardIo.boardOptions });
    try {
      for (const item of await board.boardLog(before === undefined ? {} : { after: before })) {
        if (logEntryActor(item.event) === actor) logged.push(JSON.parse(boardLogJson(item)));
      }
    } finally {
      await board.close();
    }
  }
  return {
    answer: { ok: true, verb: verb.verb, effect: verb.writes ? "mutate" : "read", result: outcome.result, output: outcome.output, logged },
    actor,
  };
}
