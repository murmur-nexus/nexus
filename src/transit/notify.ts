import { isFinished } from "./admission/index.js";
import type { BoardEvent, BoardService, Card, NeedsHumanItem, Transition } from "./board/index.js";
import type { NotifyOn, Preset } from "./preset/index.js";
import { spawnScript, type TickEntry } from "./run/index.js";
import { automaticEntry, findWaiting, readWaitingFacts, waitingDetail, type WaitingFacts } from "./waiting.js";
import { errorMessage } from "../util.js";

// A preset's `notify:` command (preset spec "Notify"): run on the host when a
// card enters a state a person should hear about, once per entry. An entry is
// a key naming the record that opened it (the raise, the run's move, the
// `card-awaiting` event, the finishing move), stored on the `card-notified`
// event written after the command ends. The keys already told are folded from
// those events, so a restarted driver tells nobody twice; a driver killed while
// a command runs may send that one again. A needs_human item is told under the key of
// its opening raise. The driver runs a pass after every
// tick and drain (src/transit/run/loop.ts); the interventions run none.

/** How long a notify command may run before its process group is ended. */
export const NOTIFY_TIMEOUT_SECS = 30;

interface NotifyState {
  card: Card;
  state: NotifyOn;
  /** Names this entry into `state`; see `notifyStates`. */
  key: string;
  /** What the command is told, as `nexus transit status` prints it. */
  reason: string;
}

interface FinishedFacts {
  card: Card;
  /** Oldest first. */
  transitions: readonly Transition[];
  /** In event id order. */
  events: readonly BoardEvent[];
}

/**
 * The finishing record when the board, not a person, finished the card: the
 * later of its latest transition and its latest `card-completed` event (the
 * event on a tie), when that is an `advanced` or `routed` transition or the
 * event. Null otherwise.
 */
function finishedBy(f: FinishedFacts): string | null {
  const transition = f.transitions.at(-1) ?? null;
  let completed: BoardEvent | null = null;
  for (const e of f.events) if (e.kind === "card-completed") completed = e;
  if (completed !== null && (transition === null || completed.at >= transition.at)) return completed.eventId;
  if (transition !== null && (transition.outcome === "advanced" || transition.outcome === "routed")) return transition.transitionId;
  return null;
}

/**
 * The states cards are in now, for the states the preset's `notify.on` lists:
 * needs_human by the item's `since`, waiting in `findWaiting`'s order, done by
 * card number. `waiting` holds `readWaitingFacts`' candidates, `finished` the
 * cards not archived that `isFinished`. Keys:
 * - needs_human: `needs_human:<sinceEventId>`, the raise that opened the item;
 * - waiting: `waiting:<transitionId>` of the run's move into a stage where
 *   nothing runs, or `waiting:<eventId>` of the latest `card-awaiting` event
 *   (`waiting:awaiting@<updatedAt>` with none);
 * - done: `done:<transitionId or eventId>` of the finishing record.
 * Empty when the preset has no notify. Pure.
 */
export function notifyStates(input: {
  preset: Preset;
  needsHuman: readonly NeedsHumanItem[];
  waiting: readonly WaitingFacts[];
  finished: readonly FinishedFacts[];
  now: number;
}): NotifyState[] {
  const { preset, now } = input;
  const on = new Set(preset.notify?.on ?? []);
  const out: NotifyState[] = [];
  if (on.has("needs_human")) {
    const items = [...input.needsHuman].sort((a, b) => a.since - b.since || a.card.number - b.card.number);
    for (const item of items) out.push({ card: item.card, state: "needs_human", key: `needs_human:${item.sinceEventId}`, reason: item.reason });
  }
  if (on.has("waiting")) {
    const facts = new Map(input.waiting.map((f) => [f.card.cardId, f]));
    for (const w of findWaiting(preset, input.waiting)) {
      let key: string;
      if (w.kind === "manual") {
        key = `waiting:${automaticEntry(w.card, facts.get(w.card.cardId)!.transitions)!.transitionId}`;
      } else {
        let anchor: BoardEvent | null = null;
        for (const e of facts.get(w.card.cardId)!.events) if (e.kind === "card-awaiting") anchor = e;
        key = `waiting:${anchor?.eventId ?? `awaiting@${w.card.updatedAt}`}`;
      }
      out.push({ card: w.card, state: "waiting", key, reason: waitingDetail(w, now) });
    }
  }
  if (on.has("done")) {
    const finished = input.finished
      .filter((f) => f.card.archivedAt === null && isFinished(preset, f.card))
      .sort((a, b) => a.card.number - b.card.number);
    for (const f of finished) {
      const id = finishedBy(f);
      if (id !== null) out.push({ card: f.card, state: "done", key: `done:${id}`, reason: `reached "${f.card.stage}"` });
    }
  }
  return out;
}

/** The keys already told, `${cardId}\n${key}`, from the `card-notified` events among `events`, added to `into`. Pure. */
export function notifiedKeys(events: readonly BoardEvent[], into: Set<string> = new Set()): Set<string> {
  for (const e of events) {
    if (e.kind !== "card-notified" || e.cardId === null) continue;
    const key = (e.payload as { key?: unknown } | null)?.key;
    if (typeof key === "string") into.add(`${e.cardId}\n${key}`);
  }
  return into;
}

/** `base`, then card_id, number, title, stage, reason, board and state, each replacing a variable of its name. Pure. */
export function notifyEnv(base: NodeJS.ProcessEnv, s: NotifyState, projectDir: string): NodeJS.ProcessEnv {
  return {
    ...base,
    card_id: s.card.cardId,
    number: String(s.card.number),
    title: s.card.title,
    stage: s.card.stage,
    reason: s.reason,
    board: projectDir,
    state: s.state,
  };
}

export interface NotifyResult {
  /** Exited 0 within its bound. */
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** The first non-blank stderr line; for a command that did not start, why. */
  firstError: string | null;
}

export type NotifyRun = (req: { command: string; cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number }) => Promise<NotifyResult>;

/** Runs the command as a script stage's apply runs, its stdout dropped. Never rejects. */
export const hostNotifyRun: NotifyRun = async (req) => {
  try {
    const run = await spawnScript({ script: req.command, cwd: req.cwd, env: req.env, timeoutMs: req.timeoutMs, outputFile: null });
    const end = await run.ended;
    const timedOut = end.stoppedByTransit === "deadline";
    return {
      ok: end.exitCode === 0 && end.signal === null && !timedOut,
      exitCode: end.exitCode,
      signal: end.signal,
      timedOut,
      firstError: end.firstError,
    };
  } catch (err) {
    return { ok: false, exitCode: null, signal: null, timedOut: false, firstError: errorMessage(err) };
  }
};

/**
 * Why a command failed: `failed (exit N)`, `failed (signal S)` or `failed
 * (timed out after Ns)`, each followed by `: <first stderr line>` when there is
 * one; `did not start: <message>` when there is neither an exit code nor a signal.
 */
export function notifyFailure(r: NotifyResult, timeoutMs: number): string {
  const first = r.firstError === null ? "" : `: ${r.firstError}`;
  if (r.timedOut) return `failed (timed out after ${timeoutMs / 1000}s)${first}`;
  if (r.exitCode === null && r.signal === null) return `did not start: ${r.firstError ?? "no reason given"}`;
  if (r.exitCode === null) return `failed (signal ${r.signal})${first}`;
  return `failed (exit ${r.exitCode})${first}`;
}

interface Notifier {
  /** Later passes notify by `preset`'s `notify`. */
  usePreset(preset: Preset): void;
  /** Runs the command for every state entered and not yet told. Never rejects; [] when the preset has no notify. */
  pass(): Promise<TickEntry[]>;
}

async function readFinished(board: BoardService, preset: Preset): Promise<FinishedFacts[]> {
  const out: FinishedFacts[] = [];
  for (const card of await board.listCards()) {
    if (card.archivedAt !== null || !isFinished(preset, card)) continue;
    out.push({ card, transitions: await board.listTransitions(card.cardId), events: await board.listEvents({ cardId: card.cardId }) });
  }
  return out;
}

export function createNotifier(opts: {
  board: BoardService;
  projectDir: string;
  preset: Preset;
  now?: () => number;
  run?: NotifyRun;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}): Notifier {
  const { board, projectDir } = opts;
  const now = opts.now ?? Date.now;
  const run = opts.run ?? hostNotifyRun;
  const timeoutMs = opts.timeoutMs ?? NOTIFY_TIMEOUT_SECS * 1000;
  let preset = opts.preset;
  /** The last event folded into `told`; unset until the first pass reads the whole log. */
  let cursor: string | undefined;
  const told = new Set<string>();

  return {
    usePreset(next) {
      preset = next;
    },
    async pass() {
      const current = preset;
      const notify = current.notify;
      if (notify === null) return [];
      let states: NotifyState[];
      try {
        const fresh = await board.listEvents(cursor === undefined ? {} : { after: cursor });
        notifiedKeys(fresh, told);
        if (fresh.length > 0) cursor = fresh[fresh.length - 1].eventId;
        const on = new Set(notify.on);
        states = notifyStates({
          preset: current,
          needsHuman: on.has("needs_human") ? await board.needsHuman() : [],
          waiting: on.has("waiting") ? await readWaitingFacts(board) : [],
          finished: on.has("done") ? await readFinished(board, current) : [],
          now: now(),
        }).filter((s) => !told.has(`${s.card.cardId}\n${s.key}`));
      } catch (err) {
        return [{ kind: "warning", stage: "notify", message: `the notify pass failed: ${errorMessage(err)}` }];
      }

      const results = await Promise.all(
        states.map((s) =>
          run({ command: notify.command, cwd: projectDir, env: notifyEnv(opts.env ?? process.env, s, projectDir), timeoutMs }).catch(
            (err): NotifyResult => ({ ok: false, exitCode: null, signal: null, timedOut: false, firstError: errorMessage(err) }),
          ),
        ),
      );

      // Told only once recorded: the next pass folds these events into `told`.
      const entries: TickEntry[] = [];
      states.forEach((s, i) => {
        const r = results[i];
        const { cardId, number, stage } = s.card;
        entries.push(
          r.ok
            ? { kind: "notified", cardId, number, stage, state: s.state, reason: s.reason }
            : { kind: "warning", stage, message: `the notify command for card ${number} (${s.state}) ${notifyFailure(r, timeoutMs)}` },
        );
      });
      for (const [i, s] of states.entries()) {
        const r = results[i];
        try {
          await board.write((tx) =>
            tx.appendEvent({
              cardId: s.card.cardId,
              kind: "card-notified",
              payload: { state: s.state, key: s.key, reason: s.reason, ok: r.ok, exitCode: r.exitCode, signal: r.signal, timedOut: r.timedOut, firstError: r.firstError },
              needsHuman: false,
            }),
          );
        } catch (err) {
          entries.push({
            kind: "warning",
            stage: s.card.stage,
            message: `could not record the notification of card ${s.card.number} (${s.state}): ${errorMessage(err)}`,
          });
        }
      }
      return entries;
    },
  };
}
