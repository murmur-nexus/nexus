import fs from "node:fs";

import type { BoardEvent, BoardService, Card, Transition } from "./board/index.js";
import { cleanText } from "./cleanText.js";
import { shellQuote } from "./host/shell.js";
import { addressOf, stageTarget, type Preset } from "./preset/index.js";
import { EVERY_RUN_SOURCE, RERUN_FROM_MAIN_SOURCE, stageEntries, workspaceEntries, type StageEntry } from "./run/stageEntry.js";

// Whether a person's `restart <card> <stage>` would start the card over at an
// earlier stage without dropping work, as the needs list and `show` ask it
// before offering the line. It reads only the preset and the board's own
// records: no git, no fetch, no workspace provider, so it is safe on
// `status`'s path. `restart` still checks everything itself when it runs.
// Everything but `readRestartFacts` is pure.

/** What `restartRefusal` and `restartCandidates` read, gathered once per card by `readRestartFacts`. */
export interface RestartFacts {
  /** The card's events, oldest first. */
  events: readonly BoardEvent[];
  /** The card's transitions, oldest first. */
  transitions: readonly Transition[];
  /** Some live lease names the card. */
  running: boolean;
  /** The first such lease's track, when known; the running refusal names it. */
  runningTrack?: string | null;
  /** The workspace paths named by the card's `workspace-entered` events that exist on this host. */
  present: ReadonlySet<string>;
}

/** The card's events and transitions, whether a live lease names it, and which of its entered workspaces exist here. Reads only. */
export async function readRestartFacts(board: BoardService, card: Pick<Card, "cardId">): Promise<RestartFacts> {
  const events = await board.listEvents({ cardId: card.cardId });
  const transitions = await board.listTransitions(card.cardId);
  const live = (await board.liveLeases()).filter((l) => l.cardId === card.cardId);
  const present = new Set<string>();
  for (const path of new Set(stageEntries(events).map((e) => e.workspace))) {
    if (fs.existsSync(path)) present.add(path);
  }
  return { events, transitions, running: live.length > 0, runningTrack: live[0]?.track ?? null, present };
}

/** The `payload.reason` of the card's latest `card-stalled` event (the event's own `reason` when the payload has none); null when there is none. Pure. */
export function stallReason(facts: Pick<RestartFacts, "events">): string | null {
  for (let i = facts.events.length - 1; i >= 0; i--) {
    const e = facts.events[i];
    if (e.kind !== "card-stalled") continue;
    const p = e.payload;
    const reason = typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>).reason : undefined;
    if (typeof reason === "string") return reason;
    return e.reason;
  }
  return null;
}

const NAMED_RESTART = /\bnexus\s+transit\s+restart\s+(\S+)\s+(\S+)/g;
const QUOTES = /^['"`]+|['"`]+$/g;
const TRAILING = /[.,;:!?)]+$/;

/**
 * The stage a script names for this card by writing the line
 * `nexus transit restart <card> <stage>` in `text`: the address word of the
 * first such line whose card word is the card's number or id (a line naming
 * another card is skipped). Surrounding quotes and trailing `.,;:!?)` are
 * stripped from the address, then quotes once more; words after it are
 * ignored. Null when no line names the card, or its address comes out empty. Pure.
 */
export function namedRestart(text: string, card: Pick<Card, "number" | "cardId">): string | null {
  const re = new RegExp(NAMED_RESTART.source, "g");
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const [, cardWord, addressWord] = m;
    if (cardWord !== String(card.number) && cardWord !== card.cardId) {
      re.lastIndex = m.index + 1;
      continue;
    }
    const address = addressWord.replace(QUOTES, "").replace(TRAILING, "").replace(QUOTES, "");
    return address === "" ? null : address;
  }
  return null;
}

/** `nexus transit restart <n> <address>`, shell-quoted. Pure. */
export function restartLine(card: Pick<Card, "number">, address: string): string {
  return `nexus transit ${shellQuote(["restart", String(card.number), address])}`;
}

// ── restart's refusal lines ─────────────────────────────────────────────────
// `planRestart` and `restartRefusal` print these; each value is interpolated as
// given, so the caller decides what is cleaned.

/** The target comes after the card's stage. */
export function restartAfterLine(input: { number: number; stage: string; named: string }): string {
  const { number: n, stage, named } = input;
  return `card ${n} is in ${stage}, and ${named} comes after it; restart sends a card back to an earlier stage. nexus transit mv ${n} ${named} moves it forward`;
}

/** The target is the card's own stage and track. */
export function restartSameStageLine(input: { number: number; stage: string }): string {
  const { number: n, stage } = input;
  return `card ${n} is already in ${stage}; restart sends a card back to an earlier stage. nexus transit rerun ${n} --from-main starts ${stage} over from the current main`;
}

/** The target is another track of the card's stage. */
export function restartOtherTrackLine(input: { number: number; stage: string; named: string }): string {
  const { number: n, stage, named } = input;
  return `card ${n} is in ${stage}; ${named} is another track of the same stage, and restart only sends a card back to an earlier stage. nexus transit mv ${n} ${named} changes its track`;
}

/** A run holds the card. */
export function restartRunningLine(input: { number: number; track: string; named: string }): string {
  const { number: n, track, named } = input;
  return (
    `card ${n} is running at ${track}; restart reads and resets the workspace only once nothing runs in it. ` +
    `nexus transit stop ${n} ends the run; then nexus transit restart ${n} ${named}`
  );
}

/** The target stage's workspace keeps no commits (`kind` is the provider kind, `tmpdir`). */
export function restartTmpdirLine(input: { number: number; path: string; kind: string; stage: string; named: string }): string {
  const { number: n, path, kind, stage, named } = input;
  return `card ${n}'s workspace ${path} is a ${kind}, which keeps no commits, so there is no main to start ${stage} from; nexus transit mv ${n} ${named} moves the card back without it`;
}

/**
 * What ends a work-lost refusal: restart at `first`, the first stage that
 * worked in the workspace, when it comes before the target; else restart at
 * `firstStage`, the preset's first stage.
 */
export function restartHint(input: { number: number; first: string | null; firstBeforeTarget: boolean; firstStage: string }): string {
  const { number: n, first, firstBeforeTarget, firstStage } = input;
  return first !== null && firstBeforeTarget
    ? `nexus transit restart ${n} ${first} starts the card over at ${first}, the first stage that worked in this workspace`
    : `nexus transit restart ${n} ${firstStage} starts the card over from ${firstStage}`;
}

// ── the check ───────────────────────────────────────────────────────────────

function payloadOf(e: BoardEvent): Record<string, unknown> | null {
  const p = e.payload;
  return typeof p === "object" && p !== null && !Array.isArray(p) ? (p as Record<string, unknown>) : null;
}

/**
 * The workspace's base as the board records it: its first entry's commit,
 * replaced by each later entry on it written at a new base (`rerun --from-main`,
 * a `fetch: every_run` clone) and by each `card-restarted` that reset it to one.
 */
function recordedBase(events: readonly BoardEvent[], workspace: string, first: StageEntry): string {
  let base = first.commit;
  for (const e of events) {
    const p = payloadOf(e);
    if (p === null) continue;
    if (e.kind === "card-restarted") {
      const ws = p.workspace as { path?: unknown } | null | undefined;
      const b = p.base as { commit?: unknown } | null | undefined;
      if (typeof ws === "object" && ws !== null && ws.path === workspace && typeof b === "object" && b !== null && typeof b.commit === "string") base = b.commit;
      continue;
    }
    if (p.source !== RERUN_FROM_MAIN_SOURCE && p.source !== EVERY_RUN_SOURCE) continue;
    const entry = workspaceEntries([e], workspace)[0];
    if (entry !== undefined) base = entry.commit;
  }
  return base;
}

/**
 * The line `restart` would refuse `<card> <address>` with, as far as the board
 * and the preset tell; null when it would not refuse on any of these grounds.
 * Checked in order: the address resolves (`stageTarget`); it is an earlier
 * stage; nothing runs in the card; the card has a `workspace-entered` for the
 * target stage, in a git workspace; that workspace is on this host, unless no
 * stage before the target worked in it; the target's last entry was clean;
 * and that entry is at the workspace's recorded base.
 *
 * Why that is enough: when the target stage's last entry is at the
 * workspace's recorded base and was clean, `startPointTip`'s `unmerged` from
 * that commit is empty and `dirty` is 0, so restart's work-lost check cannot
 * refuse. Anything else may refuse, so the list does not offer it. It never
 * calls git. Foreign, shelved and untrusted workspaces, and a reverse script
 * that fails, remain `restart`'s own refusals at run time. Every board or
 * preset value in the line is cleaned. Pure.
 */
export function restartRefusal(preset: Preset, card: Card, address: string, facts: RestartFacts): string | null {
  const n = card.number;
  const named = cleanText(address);
  const target = stageTarget(preset, address);
  if ("line" in target) return cleanText(target.line);
  const { to, toTrack } = target;
  const from = preset.stages.find((s) => s.name === card.stage);
  if (from === undefined) return `stage "${cleanText(card.stage)}" is not in the preset ${cleanText(preset.file)}`;
  const C = cleanText(card.stage);
  const T = cleanText(to.name);

  if (to.index > from.index) return restartAfterLine({ number: n, stage: C, named });
  if (to.index === from.index) {
    const cardTrack = facts.transitions.at(-1)?.toTrack ?? null;
    return toTrack === cardTrack ? restartSameStageLine({ number: n, stage: C }) : restartOtherTrackLine({ number: n, stage: C, named });
  }
  if (facts.running) return restartRunningLine({ number: n, track: cleanText(facts.runningTrack ?? card.stage), named });

  const ofStage = stageEntries(facts.events).filter((e) => e.stage === to.name);
  const branchTrack = to.work.kind === "tracks" && to.work.mode === "branch" && toTrack !== null ? addressOf(to.name, toTrack) : null;
  const last = (branchTrack === null ? undefined : ofStage.filter((e) => e.track === branchTrack).at(-1)) ?? ofStage.at(-1);
  if (last === undefined) {
    return `nexus has no record of a workspace ${T} worked in for card ${n}; nexus transit mv ${n} ${named} moves the card back without a restart`;
  }
  if (last.kind !== "git-clone" && last.kind !== "git-worktree") {
    return restartTmpdirLine({ number: n, path: cleanText(last.workspace), kind: cleanText(last.kind), stage: T, named });
  }

  const W = last.workspace;
  const shownW = cleanText(W);
  const entries = workspaceEntries(facts.events, W);
  const indexOf = (stage: string) => preset.stages.findIndex((s) => s.name === stage);
  const beforeTarget = (stage: string) => {
    const at = indexOf(stage);
    return at >= 0 && at < to.index;
  };
  const first = entries[0];
  const hint = restartHint({
    number: n,
    first: cleanText(first.stage),
    firstBeforeTarget: beforeTarget(first.stage),
    firstStage: cleanText(preset.stages[0]?.name ?? card.stage),
  });

  if (!facts.present.has(W)) {
    const earlier = entries.find((e) => beforeTarget(e.stage));
    if (earlier === undefined) return null;
    return `card ${n}'s workspace ${shownW} is not on this host, and ${cleanText(earlier.stage)} worked in it before ${T}, so restart cannot tell whether its start point holds that work. ${hint}`;
  }
  if (last.dirty !== 0) {
    const what = last.dirty === null ? "uncommitted paths nexus could not read" : `${last.dirty} uncommitted path(s)`;
    return `card ${n} entered ${T} with ${what}; restarting at ${T} would start ${T} without them. ${hint}`;
  }
  const base = recordedBase(facts.events, W, first);
  if (last.commit !== base) {
    return (
      `card ${n} entered ${T} at ${cleanText(last.commit.slice(0, 12))}, which is not its workspace ${shownW}'s base ${cleanText(base.slice(0, 12))}: ` +
      `the work from before it entered ${T} is kept only if its start point holds it, which restart itself checks. ${hint}`
    );
  }
  return null;
}

/**
 * The addresses the card can be restarted at, nearest stage first: each stage
 * before the card's that it has a `workspace-entered` for (a branch stage by
 * its latest entry's track address, any other by its name), kept only when
 * `restartRefusal` returns null. Each stage once. Pure.
 */
export function restartCandidates(preset: Preset, card: Card, facts: RestartFacts): string[] {
  const from = preset.stages.find((s) => s.name === card.stage);
  if (from === undefined) return [];
  const latest = new Map<string, StageEntry>();
  for (const e of stageEntries(facts.events)) latest.set(e.stage, e);
  const out: string[] = [];
  for (let i = from.index - 1; i >= 0; i--) {
    const stage = preset.stages[i];
    const entry = latest.get(stage.name);
    if (entry === undefined) continue;
    const address = stage.work.kind === "tracks" && stage.work.mode === "branch" ? entry.track : stage.name;
    if (restartRefusal(preset, card, address, facts) === null) out.push(address);
  }
  return out;
}
