// What `nexus <word> …` answers, as lines and an exit code, for whoever asked: the shell
// (src/triggers/cli.ts), which prints them, and a window's inbox (src/triggers/inbox.ts),
// which writes them to an answer file. Both act on the work folder's store directly; a
// shell's and an inbox's writes are never sealed, so an add only ever asks.

import path from "node:path";

import type { ResolvedBoard, TriggerBoardDeps } from "./board.js";
import { addSpec, boardRequest, effectLines } from "./console.js";
import { ADD_OPTIONS, parseTriggerCommand } from "./parse.js";
import { TRIGGER_LIMITS, isLive, type TriggerRecord, type TriggerRunBy } from "./record.js";
import { labelLine, triggerListLines, triggerShowLines } from "./render.js";
import { buildTriggerRecord, endOn } from "./runner.js";
import { runByOf, type TriggerStore } from "./store.js";
import * as words from "./words.js";

/** What a request comes to: the exit code, and the lines for stdout and stderr. */
export interface ShellAnswer {
  exit: number;
  out: string[];
  err: string[];
}

/** A parsed request this module acts on. */
type Parsed = Exclude<ReturnType<typeof parseTriggerCommand>, { usage: string }>;

/** Where a request is acted on, and as whom. */
interface ShellContext {
  workdir: string;
  store: TriggerStore;
  now: () => number;
  /** The history `by` of what this writes: `cli` for a shell, `inbox` for a window's inbox. */
  by: string;
  board: TriggerBoardDeps;
  /** What a relative `--project` is resolved against. */
  projectBase: string;
  /** Asks a person; null: nobody can be asked here (no terminal). */
  confirm: ((question: string) => Promise<boolean>) | null;
  /**
   * Told of an add once it is written, awaiting approval. True: the window will approve it
   * itself, and the answer says so instead of asking for a person. Absent: a person approves.
   */
  autoApprove?: (id: string) => boolean;
}

function refusedWith(exit: number, ...err: string[]): ShellAnswer {
  return { exit, out: [], err };
}

/** Whether `argv` names `--project` before any `--`, skipping the values of options that take one. */
function namesProject(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") return false;
    if (arg === "--project" || arg.startsWith("--project=")) return true;
    if (ADD_OPTIONS.has(arg)) i++;
  }
  return false;
}

/**
 * Parses a request (the words after `nexus <word>`, `-w` already taken out), or answers
 * it at once: a usage error with exit 2 (and the shell's usage when the parser asks for
 * it), approve/refuse/renew with exit 2 and where to do them. From the inbox, an add that
 * names `--project` is answered exit 2.
 */
export function parseShellRequest(argv: readonly string[], options: { now: number; fromInbox: boolean }): Parsed | ShellAnswer {
  if (options.fromInbox && namesProject(argv)) return refusedWith(2, words.projectNotFromInbox());
  const parsed = parseTriggerCommand({ argv }, { now: options.now });
  if ("usage" in parsed) return refusedWith(2, parsed.usage, ...(parsed.showUsage ? words.CLI_USAGE.split("\n") : []));
  if (parsed.kind === "approve") return refusedWith(2, words.approveInWindow(parsed.id));
  if (parsed.kind === "refuse") return refusedWith(2, words.refuseInWindow(parsed.id));
  if (parsed.kind === "renew") return refusedWith(2, words.renewInWindow(parsed.id));
  if (options.fromInbox && parsed.kind === "add" && parsed.board && parsed.board.project !== null) {
    return refusedWith(2, words.projectNotFromInbox());
  }
  return parsed;
}

/** Whether `value` is an answer rather than a parsed request. */
export function isShellAnswer(value: Parsed | ShellAnswer): value is ShellAnswer {
  return "exit" in value;
}

/**
 * Acts on a parsed request against `ctx.store`: list, show, cancel or add. An add's
 * board part is resolved first, and a refusal writes nothing. Throws what the store
 * throws (a folder refused under it).
 */
export async function actOnShellRequest(parsed: Parsed, ctx: ShellContext): Promise<ShellAnswer> {
  const { store, workdir, now } = ctx;
  switch (parsed.kind) {
    case "list": {
      const read = store.read();
      const at = now();
      const records: TriggerRecord[] = [];
      const status = new Map<string, TriggerRunBy>();
      const unreadable: { id: string; reason: string }[] = [];
      for (const entry of read.entries) {
        if (!entry.record) {
          unreadable.push({ id: entry.id, reason: entry.unreadable });
          continue;
        }
        records.push(entry.record);
        const runBy = runByOf(entry.record, entry.sealed, read.leases.get(entry.id), null, at);
        if (runBy) status.set(entry.id, runBy);
      }
      return { exit: 0, out: triggerListLines(records, at, { status, unreadable, none: words.noTriggersIn(workdir) }), err: [] };
    }
    case "show": {
      const entry = store.read().entries.find((e) => e.id === parsed.id);
      if (!entry) return refusedWith(1, words.noSuchTriggerIn(parsed.id, workdir));
      if (!entry.record) return refusedWith(1, words.unreadableLine(entry.id, labelLine(entry.unreadable)));
      return { exit: 0, out: triggerShowLines(entry.record, now()), err: [] };
    }
    case "cancel": {
      const entry = store.read().entries.find((e) => e.id === parsed.id);
      if (!entry) return refusedWith(1, words.noSuchTriggerIn(parsed.id, workdir));
      if (!entry.record) return refusedWith(1, words.unreadableLine(entry.id, labelLine(entry.unreadable)));
      const record = entry.record;
      if (!isLive(record)) return refusedWith(1, words.alreadyEnded(record.id, record.state));
      const label = labelLine(record.label);
      if (!parsed.yes) {
        if (ctx.confirm === null) return refusedWith(1, words.cancelNeedsYes(record.id, label));
        if (!(await ctx.confirm(words.cancelQuestionLine(record.id, label)))) {
          return { exit: 1, out: [words.cancelNotConfirmed(record.id)], err: [] };
        }
      }
      const at = now();
      const result = store.control(record.id, at, (r) => {
        if (!isLive(r)) return false;
        endOn(r, "cancelled", null, at, undefined, ctx.by);
      }, "never");
      if (!result.ok) {
        const current = result.record;
        return refusedWith(1, current ? words.alreadyEnded(current.id, current.state) : words.noSuchTriggerIn(record.id, workdir));
      }
      return { exit: 0, out: [words.cancelledLine(record.id, label)], err: [] };
    }
    case "add": {
      // An add's board part is checked against the board first: a refusal writes nothing.
      let resolved: ResolvedBoard | null = null;
      if (parsed.board) {
        // A relative --project is against the asker's directory; none is the work folder.
        const request = boardRequest(parsed, workdir);
        if (parsed.board.project !== null) request.project = path.resolve(ctx.projectBase, parsed.board.project);
        const answer = await ctx.board.resolve(request);
        if ("refused" in answer) return refusedWith(1, ...answer.refused);
        resolved = answer;
      }
      const at = now();
      const spec = addSpec(parsed, workdir, resolved, parsed.scope ?? "project");
      const result = store.add({
        now: at,
        seal: false,
        build: (n, folder) => {
          const live = folder.filter(isLive);
          if (live.length >= TRIGGER_LIMITS.liveMax) return { refused: words.liveLimit(TRIGGER_LIMITS.liveMax) };
          if (live.filter((r) => r.state === "awaiting-approval").length >= TRIGGER_LIMITS.awaitingMax) {
            return { refused: words.awaitingLimit(TRIGGER_LIMITS.awaitingMax) };
          }
          return buildTriggerRecord(spec, "capsule", words.triggerId(n), at, { by: ctx.by, owner: null, conversation: null, shownAt: null });
        },
      });
      if ("refused" in result) return refusedWith(1, result.refused);
      const id = result.record.id;
      const line = ctx.autoApprove?.(id) === true ? words.addedAutoApproved(id, workdir) : words.requestedInFolder(id, workdir);
      return { exit: 0, out: [line, ...effectLines(resolved)], err: [] };
    }
  }
  return refusedWith(2);
}
