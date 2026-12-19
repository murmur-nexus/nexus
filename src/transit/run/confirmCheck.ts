import { checkRaiseTail } from "../preset/unblock.js";
import { firstStderrLine, spawnScript } from "./script.js";
import { errorMessage } from "../../util.js";

// A stage's confirm_check (preset spec "Awaiting"): a shell line the driver
// runs on the host, on a schedule, while a card waits at an
// `external_confirmation` stage. It is a fact source, not a judge (ADR 0012,
// ADR 0013): the runtime reads only its exit status, and on exit 0 records the
// stage's `confirmed_by` domain event on the card, the same opaque event a
// person types with `nexus transit event`. What that event means is still
// `settleAwaiting`'s alone to decide.

/** Every this many failures in a row, the check raises a person (unless the card already has an open item). */
export const CHECK_RAISE_EVERY = 3;
/** The most characters of a confirmed check's note: its first non-blank stdout line. */
export const CHECK_NOTE_MAX = 500;

export interface ConfirmCheckRequest {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSecs: number;
}

export interface ConfirmCheckEnd {
  exitCode: number | null;
  signal: string | null;
  /** True when transit ended the check at its timeout. */
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

/** Runs one check to its end. Never rejects: a check that cannot start resolves exit 127 with the error as its stderr. */
export type ConfirmCheckRunner = (req: ConfirmCheckRequest) => Promise<ConfirmCheckEnd>;

/** What one check said: the outside thing happened, has not yet, or the check itself failed. */
export type CheckResult =
  | { result: "confirmed"; note: string | null }
  | { result: "not-yet" }
  | { result: "failed"; failure: string };

function message(err: unknown): string {
  return errorMessage(err);
}

/** The ConfirmCheckRunner on this host: `spawnScript` with stdout captured, no output file, and the check's timeout. */
export function hostConfirmCheckRunner(): ConfirmCheckRunner {
  return async (req) => {
    try {
      const run = await spawnScript({
        script: req.command,
        cwd: req.cwd,
        env: req.env,
        timeoutMs: req.timeoutSecs * 1000,
        outputFile: null,
        captureStdout: true,
      });
      const end = await run.ended;
      return {
        exitCode: end.exitCode,
        signal: end.signal,
        timedOut: end.stoppedByTransit === "deadline",
        stdout: end.stdout ?? "",
        stderr: end.stderr,
      };
    } catch (err) {
      return { exitCode: 127, signal: null, timedOut: false, stdout: "", stderr: message(err) };
    }
  };
}

function cut(text: string, max: number): string {
  const chars = [...text];
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

/**
 * What a check's end says, by its exit status alone: a timeout failed, exit 0
 * confirmed (the note is the first non-blank stdout line, trimmed and cut to
 * CHECK_NOTE_MAX, or null), exit 1 is not yet, any other exit or a signal
 * failed. Pure.
 */
export function judgeCheck(end: ConfirmCheckEnd, timeoutSecs: number): CheckResult {
  if (end.timedOut) return { result: "failed", failure: `timed out after ${timeoutSecs}s` };
  if (end.exitCode === 0) {
    const line = firstStderrLine(end.stdout);
    return { result: "confirmed", note: line === null ? null : cut(line, CHECK_NOTE_MAX) };
  }
  if (end.exitCode === 1) return { result: "not-yet" };
  if (end.exitCode !== null) {
    const line = firstStderrLine(end.stderr);
    return { result: "failed", failure: line === null ? `exit ${end.exitCode}` : `exit ${end.exitCode}: ${line}` };
  }
  if (end.signal !== null) return { result: "failed", failure: `by ${end.signal}` };
  return { result: "failed", failure: "ended with neither an exit status nor a signal" };
}

/** One failed check of a streak: when it ran (epoch ms, the driver's clock) and how it failed. */
export interface CheckFailure {
  at: number;
  failure: string;
}

interface CardSchedule {
  key: string;
  lastAt: number;
  streak: number;
  /** The streak's last CHECK_RAISE_EVERY failures, oldest first. */
  recent: CheckFailure[];
}

/**
 * When each waiting card's check is next due, and its failure streak. In
 * memory only: a restarted driver checks every waiting card at once and counts
 * failures from zero. `key` names the wait being checked (the wait's anchor and
 * the command); a card seen under a different key starts over.
 */
export class CheckSchedule {
  private readonly cards = new Map<string, CardSchedule>();

  /** True on first sight of `cardId` under `key`, or once `everySecs` has passed since its last check. */
  due(cardId: string, key: string, now: number, everySecs: number): boolean {
    const card = this.cards.get(cardId);
    return card === undefined || card.key !== key || now - card.lastAt >= everySecs * 1000;
  }

  /** Records a check at `now` and returns the failure streak: 0 after `confirmed` or `not-yet`, one more after `failed`. */
  record(cardId: string, key: string, result: CheckResult, now: number): number {
    let card = this.cards.get(cardId);
    if (card === undefined || card.key !== key) {
      card = { key, lastAt: now, streak: 0, recent: [] };
      this.cards.set(cardId, card);
    }
    card.lastAt = now;
    if (result.result === "failed") {
      card.streak += 1;
      card.recent = [...card.recent, { at: now, failure: result.failure }].slice(-CHECK_RAISE_EVERY);
    } else {
      card.streak = 0;
      card.recent = [];
    }
    return card.streak;
  }

  /** The current streak's last CHECK_RAISE_EVERY failures, oldest first. */
  recentFailures(cardId: string): CheckFailure[] {
    return [...(this.cards.get(cardId)?.recent ?? [])];
  }

  /** Forgets every card not in `cardIds`. */
  retain(cardIds: Iterable<string>): void {
    const keep = new Set(cardIds);
    for (const cardId of [...this.cards.keys()]) if (!keep.has(cardId)) this.cards.delete(cardId);
  }
}

/** `secs` in its largest whole unit: `5m`, `30s`, `2h`, `7d`; `90s` stays `90s`. */
export function formatInterval(secs: number): string {
  if (secs > 0 && secs % 86400 === 0) return `${secs / 86400}d`;
  if (secs > 0 && secs % 3600 === 0) return `${secs / 3600}h`;
  if (secs > 0 && secs % 60 === 0) return `${secs / 60}m`;
  return `${secs}s`;
}

/**
 * The reason of the needs_human raise after `failures` failed checks in a row:
 * one line, ending with `checkRaiseTail`. `commands` are the preset's, already
 * filled in for the card; `hideEvent` drops the hand-recorded event. With
 * neither, the tail offers only `nexus transit event`.
 */
export function checkRaiseReason(input: {
  confirmedBy: string;
  stage: string;
  number: number;
  failures: number;
  lastFailure: string;
  everySecs: number;
  commands?: readonly string[];
  hideEvent?: boolean;
}): string {
  return (
    `confirm_check for "${input.confirmedBy}" has failed ${input.failures} times in a row on card ${input.number} in ${input.stage} ` +
    `(last: ${input.lastFailure}); the card still waits, and the check runs every ${formatInterval(input.everySecs)}.` +
    checkRaiseTail({ confirmedBy: input.confirmedBy, number: input.number, commands: input.commands ?? [], hideEvent: input.hideEvent ?? false })
  );
}
