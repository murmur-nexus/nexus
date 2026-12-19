// A preset's unblock commands (preset spec "Unblock commands"): a stage's
// `unblock` and a confirm check's `on_failure`, each `{ commands, hide }`.
// The needs list offers the preset's commands, filled in for the card, before
// the built-in suggestions it did not hide, and the confirm check's raise
// reason names them. Pure: no file system, no board, no mur.

import type { Card } from "../board/index.js";
import type { Stage, UnblockSuggestion } from "./types.js";

/** The placeholders a command may hold, as `{{ name }}` with optional inner spaces. */
export const UNBLOCK_PLACEHOLDERS = ["card.number", "card.id"] as const;

const PLACEHOLDER = /\{\{\s*(card\.number|card\.id)\s*\}\}/g;

/** Why `command`'s placeholders are not valid, one message each; empty when they are. */
export function unblockPlaceholderIssues(command: string): string[] {
  const issues: string[] = [];
  const allowed = UNBLOCK_PLACEHOLDERS.map((p) => `{{ ${p} }}`).join(" and ");
  let from = 0;
  for (;;) {
    const open = command.indexOf("{{", from);
    if (open === -1) break;
    const close = command.indexOf("}}", open + 2);
    if (close === -1) {
      issues.push(`"{{" at character ${open + 1} has no closing "}}"; the placeholders are ${allowed}`);
      break;
    }
    const name = command.slice(open + 2, close).trim();
    if (!(UNBLOCK_PLACEHOLDERS as readonly string[]).includes(name)) {
      issues.push(`{{ ${name} }} is not a placeholder here; the placeholders are ${allowed}`);
    }
    from = close + 2;
  }
  return issues;
}

/** `command` with each placeholder replaced: the card's decimal number or its `crd_` id, both shell-safe. */
export function renderUnblockCommand(command: string, card: Pick<Card, "number" | "cardId">): string {
  return command.replace(PLACEHOLDER, (_, name: string) => (name === "card.number" ? String(card.number) : card.cardId));
}

/** `"wait"`: any needs item for a card at the stage. `"check-failed"`: the item that stage's confirm_check raised. */
export type UnblockSituation = "wait" | "check-failed";

export interface EffectiveUnblock {
  /** Unfilled, in order: the check's `on_failure` commands first, then the stage's. */
  commands: string[];
  hide: ReadonlySet<UnblockSuggestion>;
}

/**
 * What applies to a card at `stage` in `situation`: for `"wait"`, the stage's
 * `unblock`; for `"check-failed"`, the check's `on_failure` commands then the
 * stage's, hiding what either hides. No commands and nothing hidden for an
 * unknown stage or one with no block.
 */
export function effectiveUnblock(stage: Stage | undefined, situation: UnblockSituation): EffectiveUnblock {
  const own = stage?.unblock ?? null;
  const check = situation === "check-failed" ? (stage?.confirmCheck?.onFailure ?? null) : null;
  return {
    commands: [...(check?.commands ?? []), ...(own?.commands ?? [])],
    hide: new Set([...(check?.hide ?? []), ...(own?.hide ?? [])]),
  };
}

/** A built-in suggestion's command line, with the name that hides it. */
export interface TaggedCommand {
  suggestion: UnblockSuggestion;
  command: string;
}

/**
 * The commands a needs item lists: the preset's, filled in for the card, then
 * each built-in not hidden, each exact line once (its first place). Never
 * empty: `nexus transit resolve <n>` when nothing is left.
 */
export function applyUnblock(builtins: readonly TaggedCommand[], effective: EffectiveUnblock, card: Pick<Card, "number" | "cardId">): string[] {
  const out: string[] = [];
  const add = (line: string) => {
    if (!out.includes(line)) out.push(line);
  };
  for (const command of effective.commands) add(renderUnblockCommand(command, card));
  for (const b of builtins) if (!effective.hide.has(b.suggestion)) add(b.command);
  return out.length > 0 ? out : [`nexus transit resolve ${card.number}`];
}

/** Where a confirm check's raise reason turns from what happened to what to do; the needs list rewrites what follows it. */
export const CHECK_RAISE_TAIL_MARKER = " Fix the check, or ";

/**
 * The end of a confirm check's raise reason: ` Fix the check, or ` and, joined
 * by `; or `, `run: <command>` for each (already filled in) command, then,
 * unless the event is hidden, `record the event by hand: nexus transit event
 * <confirmedBy> --card <number>`. ` Fix the check.` when there is nothing to offer.
 */
export function checkRaiseTail(input: { confirmedBy: string; number: number; commands: readonly string[]; hideEvent: boolean }): string {
  const parts = input.commands.map((c) => `run: ${c}`);
  if (!input.hideEvent) parts.push(`record the event by hand: nexus transit event ${input.confirmedBy} --card ${input.number}`);
  return parts.length === 0 ? " Fix the check." : `${CHECK_RAISE_TAIL_MARKER}${parts.join("; or ")}`;
}
