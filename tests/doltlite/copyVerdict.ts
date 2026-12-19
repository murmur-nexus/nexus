// Pure verdict logic for the board-copy contract (boardCopy.test.ts S2): how one copy of a content
// file taken while a daemon writes is classified. Imports no binding and no board module.
import { createHash } from "node:crypto";

export type CopyOutcome = "refused" | "consistent" | "silently-wrong";

/** What opening and reading one copy showed. */
export type CopyObservation =
  | { opened: false; error: string }
  | {
      opened: true;
      /** The first read on the copy that threw, else null. */
      readError: string | null;
      /** Card 51's `n` read on the source just before the copy began: every write acknowledged by then. */
      n0: number;
      /** Card 51's `n` on the copy; null when it could not be read. */
      nCopy: number | null;
      /** The copy's newest commit hash; null when its history could not be read. */
      head: string | null;
      /** How many commits the copy's history holds. */
      logLength: number;
      /** `logDigest(hashes)` of the copy's commit hashes, newest first. */
      logDigest: string;
    };

/** sha256 of commit hashes, newest first, joined by `\n`. */
export function logDigest(hashes: readonly string[]): string {
  return createHash("sha256").update(hashes.join("\n")).digest("hex");
}

/**
 * True iff `head` is in `finalLog` (newest first) and the history from `head` back to the root is
 * `logLength` commits long with the same digest: the copy's history is a tail of the final one.
 */
export function isHistoryTail(head: string | null, logLength: number, logDigestValue: string, finalLog: readonly string[]): boolean {
  if (head === null) return false;
  const at = finalLog.indexOf(head);
  if (at < 0) return false;
  const tail = finalLog.slice(at);
  return tail.length === logLength && logDigest(tail) === logDigestValue;
}

/**
 * `refused` when the copy did not open; `consistent` when it opened, read without error, holds a
 * tail of the source's final history, every write acknowledged before the copy began, and nothing
 * past the source's final state; otherwise `silently-wrong`, naming the first check that failed.
 */
export function classifyCopy(
  obs: CopyObservation,
  final: { log: readonly string[]; n: number },
): { outcome: CopyOutcome; reason: string } {
  if (!obs.opened) return { outcome: "refused", reason: `opening threw: ${obs.error}` };
  if (obs.readError !== null) return { outcome: "silently-wrong", reason: `opened, then a read threw: ${obs.readError}` };
  if (obs.head === null || !final.log.includes(obs.head)) {
    return { outcome: "silently-wrong", reason: `head ${obs.head ?? "(none)"} is not in the source's final history` };
  }
  if (!isHistoryTail(obs.head, obs.logLength, obs.logDigest, final.log)) {
    const expected = final.log.length - final.log.indexOf(obs.head);
    return {
      outcome: "silently-wrong",
      reason: `history is not a tail of the source's: ${obs.logLength} commits from head ${obs.head.slice(0, 8)}, the source has ${expected} with a ${expected === obs.logLength ? "different digest" : "different length"}`,
    };
  }
  if (obs.nCopy === null || obs.nCopy < obs.n0) {
    return { outcome: "silently-wrong", reason: `lost acknowledged write: n=${obs.nCopy ?? "(none)"} on the copy, ${obs.n0} acknowledged before the copy began` };
  }
  if (obs.nCopy > final.n) {
    return { outcome: "silently-wrong", reason: `phantom write: n=${obs.nCopy} on the copy, the source ended at ${final.n}` };
  }
  return { outcome: "consistent", reason: `opened with a tail of the final history and n=${obs.nCopy} (${obs.n0}..${final.n})` };
}

/** Live copies pass only when none was silently wrong. */
export function judgeLiveCopies(tally: Record<CopyOutcome, number>): { verdict: "refused-or-consistent" | "silently-wrong"; message: string } {
  const total = tally.refused + tally.consistent + tally["silently-wrong"];
  const counts = `${total} copies: ${tally.refused} refused, ${tally.consistent} consistent, ${tally["silently-wrong"]} silently wrong`;
  if (tally["silently-wrong"] > 0) return { verdict: "silently-wrong", message: `a copy taken while a daemon writes can open wrong (${counts})` };
  return { verdict: "refused-or-consistent", message: `every copy taken while a daemon writes was refused or consistent (${counts})` };
}

export interface CopyLineInput {
  scenario: string;
  method: "whole" | "chunked";
  secs: number;
  copies: number;
  overlaps: number;
  tally: Record<CopyOutcome, number>;
  firstRefusal: string | null;
  firstWrong: string | null;
}

/** One `boardcopy …` result line (printed by `t.diagnostic` as `# boardcopy …`), in the style of `formatResultLine` in verdict.mjs. */
export function formatCopyLine(input: CopyLineInput): string {
  const judged = judgeLiveCopies(input.tally);
  let line =
    `boardcopy scenario=${input.scenario} method=${input.method} secs=${input.secs} copies=${input.copies} overlaps=${input.overlaps} ` +
    `refused=${input.tally.refused} consistent=${input.tally.consistent} silently_wrong=${input.tally["silently-wrong"]} ` +
    `=> ${judged.verdict.toUpperCase()}`;
  if (input.firstRefusal !== null) line += ` (first refusal: ${input.firstRefusal})`;
  if (input.firstWrong !== null) line += ` (first wrong: ${input.firstWrong})`;
  return line;
}
