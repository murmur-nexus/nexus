import { formatWait, type WaitCard } from "./admission/index.js";
import { readMergeQueue, type QueueRow } from "./run/mergeQueue.js";
import {
  type BoardService,
  type Card,
  type NeedsHumanItem,
  type StageNote,
  type Transition,
} from "./board/index.js";
import { cleanText } from "./cleanText.js";
import { hostProbeFor, machineRunningFor, type TransitCliIo } from "./command.js";
import { cardJson, needsPersonJson, rowRunIdJson, type CardJson, type NeedsPersonJson, type RunIdJson } from "./json.js";
import { addressOf, type Preset } from "./preset/index.js";
import { formatNeeds, needsJson, readNeeds, type NeedsJson, type NeedsView } from "./needs.js";
import { readResolved, resolvedHint, resolvedMoves, type ResolvedSection } from "./resolved.js";
import {
  capacityWaitsIn,
  cardAdmissionWaits,
  cardTrack,
  claimReportOf,
  dependencyWaitsIn,
  idleAdmissionWaits,
  idleWaitsOf,
  lockWaitsIn,
  readRunProgress,
  runningLine,
  utcMinute,
  type CapacityWaiting,
  type CardAdmissionWait,
  type IdleAdmissionWait,
} from "./run/index.js";
import { readStatusPreset, readWaiting, waitingDetail, type StatusPreset, type WaitingSection } from "./waiting.js";
import { errorMessage } from "../util.js";

// `nexus transit status`, read once into a view, then printed as text
// (`formatStatus`) or as one JSON document (`statusJson`). Kept off
// `./intervene/`, which pulls workspace providers onto `status`'s path.

/** The header of `status`'s cards a script stage's refusal sent back. */
export const SENT_BACK_HEADER = "sent back by a script";

/** The header of the cards `status` and `capacity` list as waiting on capacity. */
export const CAPACITY_WAITING_HEADER = "waiting on capacity";

/** The header of the idle cards `status` lists as waiting on their dependencies. */
export const DEPENDENCY_WAITING_HEADER = "waiting on dependencies";

/** The header of the cards `status` lists as waiting on the touch lock. */
export const LOCK_WAITING_HEADER = "waiting on locks";

/** `#<n> "<title>" (<stage>): <wait>`: one idle card admission holds (on capacity, or on its dependencies). */
export function capacityWaitingLine(w: IdleAdmissionWait): string {
  return `#${w.card.number} ${JSON.stringify(w.card.title)} (${w.stage.name}): ${formatWait(w.wait)}`;
}

/**
 * `#<n> "<title>" (<stage>): <wait>` for an idle card at dispatch, or
 * `#<n> "<title>" (<from>, to enter <to>): <wait>` for a complete card waiting
 * to be promoted.
 */
function lockWaitingLine(w: CardAdmissionWait): string {
  const where = w.point === "enter" ? `${w.from.name}, to enter ${w.to.name}` : w.to.name;
  return `#${w.card.number} ${JSON.stringify(w.card.title)} (${where}): ${formatWait(w.wait)}`;
}

/**
 * `status`'s cards held on the touch lock: idle cards at dispatch and complete
 * cards at their promotion. `computed: true` and empty when the preset has no
 * `touch_lock`. Shares the capacity waits' `computed: false` cases.
 */
type StatusLocks = { computed: true; waits: CardAdmissionWait[] } | { computed: false; why: string; printed: boolean };

/**
 * `status`'s cards waiting on capacity. `computed: false` with `printed` when
 * the text says `not computed` (the read failed), and without it when idle
 * cards exist but the preset could not be read, where the text says nothing.
 */
type StatusCapacity = { computed: true; waits: CapacityWaiting[] } | { computed: false; why: string; printed: boolean };

/**
 * `status`'s idle cards waiting on their dependencies, read with the capacity
 * waits and sharing their `computed: false` cases.
 */
type StatusDependencies = { computed: true; waits: IdleAdmissionWait[] } | { computed: false; why: string; printed: boolean };

/** One live run of a running card, as `status`'s `running` section prints it. */
interface StatusRunning {
  card: Card;
  /** `Lease.track`: `Stage` or `Stage.track`. */
  address: string;
  /** The claim's time, else the lease's, else now. */
  since: number;
  ageMs: number;
  runId: RunIdJson | null;
  /** A script run's output file; null for any other run, or a script whose claim recorded none. */
  output: string | null;
  progress: string;
}

/** A card whose current stage it entered because a script stage refused it (`on_outcome.rejected.return_to`). */
interface StatusSentBack {
  card: Card;
  /** The stage it was sent back to: its current stage. */
  stage: string;
  /** The address of the script stage that refused it. */
  from: string;
  /** When it was sent back. */
  at: number;
  /** The refusing run's script id, as the transition recorded it. */
  scriptId: string | null;
  /** The refusal's stage note, or null when it is gone (cleared, or replaced by a later visit's success). */
  note: string | null;
}

/**
 * The script refusal that brought `card` into its current stage, or null. The
 * move that counts is the latest one into the card's stage that was not a
 * stall; it must be a `routed` `return_to` a script's `rejected` made. Its note
 * is the stage note for the card's stage from the refusing address. Pure.
 */
export function sentBackOf(card: Card, transitions: readonly Transition[], notes: readonly StageNote[]): StatusSentBack | null {
  let entry: Transition | undefined;
  for (const t of transitions) if (t.outcome !== "stalled" && t.toStage === card.stage) entry = t;
  if (entry === undefined) return null;
  if (entry.outcome !== "routed" || entry.exit !== "return_to" || entry.scriptId === null || entry.reportOutcome !== "rejected") return null;
  if (entry.fromStage === null) return null;
  const from = addressOf(entry.fromStage, entry.fromTrack);
  const note = notes.find((n) => n.stage === card.stage && n.originStage === from);
  return { card, stage: card.stage, from, at: entry.at, scriptId: entry.scriptId, note: note?.body ?? null };
}

export interface StatusView {
  /** The needs list (needs.ts): every point where only a person moves a card on, with its commands. */
  needs: NeedsView;
  /** The open needs-a-person items, oldest first. */
  needsHuman: NeedsHumanItem[];
  /** Null when no card could be waiting on a person. */
  waiting: WaitingSection | null;
  resolved: ResolvedSection;
  dependencies: StatusDependencies;
  locks: StatusLocks;
  capacity: StatusCapacity;
  /** The cards in each merge queue, head first; absent when there is none. */
  mergeQueue?: QueueRow[];
  /** By card number, then address. */
  running: StatusRunning[];
  /** The idle cards a script's refusal sent back to their stage (`sentBackOf`), by card number. */
  sentBack: StatusSentBack[];
  /** With `opts.tracks`, `cardTrack` of every card a section names, with the preset only when a section read it; else empty. */
  tracks: Map<string, string | null>;
}

/**
 * Reads every section once. The preset (`presetFile`) is read at most once,
 * only when the needs list, the waiting or resolved cards of `status --json`
 * or the idle admission waits (`waiting on dependencies`, `waiting on
 * capacity`) have a candidate. The admission facts are read at most once. Runs
 * no mur and writes nothing.
 */
export async function loadStatus(
  board: BoardService,
  io: Pick<TransitCliIo, "host" | "machineFile">,
  opts: { projectDir: string; presetFile: string; now: number; tracks?: boolean },
): Promise<StatusView> {
  const { presetFile, now } = opts;
  let loaded: Promise<StatusPreset> | undefined;
  const preset = () => (loaded ??= readStatusPreset(presetFile));
  const needsHuman = await board.needsHuman();
  const waiting = await readWaiting(board, { presetFile, preset });
  const resolved = await readResolved(board, { preset });
  const { dependencies, locks, capacity } = await readStatusAdmission(board, io, preset, now);
  const running = await readRunning(board, now);
  const mergeQueue = await readStatusQueue(board, preset);
  const queue = mergeQueue.length === 0 ? {} : { mergeQueue };
  const sentBack = await readSentBack(board);
  const needs = await readNeeds(board, { projectDir: opts.projectDir, presetFile, now, preset });

  const tracks = new Map<string, string | null>();
  if (opts.tracks !== true) return { ...queue, needs, needsHuman, waiting, resolved, dependencies, locks, capacity, running, sentBack, tracks };
  const read = loaded === undefined ? null : await loaded;
  const readPreset: Preset | null = read?.ok === true ? read.preset : null;
  const named: Card[] = [
    ...needsHuman.map((i) => i.card),
    ...(waiting?.computed === true ? waiting.cards.map((w) => w.card) : []),
    ...resolved.cards.map((r) => r.card),
    ...(dependencies.computed ? dependencies.waits.map((w) => w.card) : []),
    ...(locks.computed ? locks.waits.map((w) => w.card) : []),
    ...(capacity.computed ? capacity.waits.map((w) => w.card) : []),
  ];
  for (const card of named) {
    if (!tracks.has(card.cardId)) tracks.set(card.cardId, cardTrack(card, await board.visitCounts(card.cardId), readPreset));
  }
  return { ...queue, needs, needsHuman, waiting, resolved, dependencies, locks, capacity, running, sentBack, tracks };
}

/** The merge queues; empty without idle cards or a readable preset with a merge_queue stage. */
async function readStatusQueue(board: BoardService, preset: () => Promise<StatusPreset>): Promise<QueueRow[]> {
  if ((await board.listCards({ status: "idle" })).length === 0) return [];
  const loaded = await preset();
  return loaded.ok ? readMergeQueue(board, loaded.preset) : [];
}

/**
 * The cards admission holds, read once and split into those waiting on
 * dependencies, on the touch lock and on capacity. The dependency and capacity
 * sections name idle cards at dispatch; the lock section also names complete
 * cards waiting to be promoted, and only when the preset has `touch_lock`.
 * Only when some candidate exists and the preset loads is anything worked out.
 */
async function readStatusAdmission(
  board: BoardService,
  io: Pick<TransitCliIo, "host" | "machineFile">,
  preset: () => Promise<StatusPreset>,
  now: number,
): Promise<{ dependencies: StatusDependencies; locks: StatusLocks; capacity: StatusCapacity }> {
  const empty = { computed: true as const, waits: [] };
  const idle = await board.listCards({ status: "idle", running: false });
  const complete = await board.listCards({ status: "complete" });
  if (idle.length === 0 && complete.length === 0) return { dependencies: empty, locks: empty, capacity: empty };
  const loaded = await preset();
  if (!loaded.ok) {
    const unread = { computed: false as const, why: loaded.why, printed: false };
    // Without idle cards the idle sections are empty whatever the preset says, as before.
    return idle.length === 0 ? { dependencies: empty, locks: unread, capacity: empty } : { dependencies: unread, locks: unread, capacity: unread };
  }
  const p = loaded.preset;
  const idleAtWork = idle.some((c) => p.stages.some((s) => s.name === c.stage && s.work.kind !== "none"));
  const locking = p.touchLock !== null && (idleAtWork || complete.length > 0);
  if (!idleAtWork && !locking) return { dependencies: empty, locks: empty, capacity: empty };
  const opts = { board, preset: p, host: hostProbeFor(io), running: machineRunningFor(io, now) };
  try {
    if (!locking) {
      const waits = await idleAdmissionWaits(opts);
      return { dependencies: { computed: true, waits: dependencyWaitsIn(waits) }, locks: empty, capacity: { computed: true, waits: capacityWaitsIn(waits) } };
    }
    const all = await cardAdmissionWaits(opts);
    const waits = idleWaitsOf(all);
    return {
      dependencies: { computed: true, waits: dependencyWaitsIn(waits) },
      locks: { computed: true, waits: lockWaitsIn(all) },
      capacity: { computed: true, waits: capacityWaitsIn(waits) },
    };
  } catch (err) {
    const failed = { computed: false as const, why: errorMessage(err), printed: true };
    return { dependencies: failed, locks: failed, capacity: failed };
  }
}

/**
 * Each live lease of a running card: how long since its claim, and the last
 * progress its capsule asserted, or a script's id and output file. Reads
 * report files only; runs no mur.
 */
async function readRunning(board: BoardService, now: number): Promise<StatusRunning[]> {
  const leases = await board.liveLeases();
  const rows: StatusRunning[] = [];
  for (const lease of leases) {
    const card = await board.findCard({ cardId: lease.cardId });
    // A leftover lease on a non-idle card is not a run (D2).
    if (card === null || !card.running) continue;
    const claim = (await board.listEvents({ cardId: lease.cardId }))
      .filter((e) => {
        if (e.kind !== "card-claimed") return false;
        const payload = e.payload as { track?: unknown; fence?: unknown } | null;
        return payload?.track === lease.track && payload?.fence === lease.fence;
      })
      .at(-1);
    const since = claim?.at ?? lease.acquiredAt ?? now;
    const payload = claim?.payload as { scriptId?: unknown; output?: unknown } | undefined;
    const scriptId = typeof payload?.scriptId === "string" ? payload.scriptId : null;
    const output = scriptId !== null && typeof payload?.output === "string" ? payload.output : null;
    const progress =
      claim === undefined
        ? "progress not readable: the run has not been dispatched yet"
        : scriptId !== null
          ? `script ${scriptId}, output in ${output ?? "an unrecorded file"}`
          : await readRunProgress(claimReportOf(claim.payload), now);
    const runId = rowRunIdJson(lease) ?? (scriptId === null ? null : { kind: "script" as const, id: scriptId });
    rows.push({ card, address: lease.track, since, ageMs: now - since, runId, output, progress });
  }
  rows.sort((a, b) => a.card.number - b.card.number || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  return rows;
}

/** Every idle card (running or not, not archived) a script's refusal sent back to its stage, by card number. */
async function readSentBack(board: BoardService): Promise<StatusSentBack[]> {
  const rows: StatusSentBack[] = [];
  for (const card of await board.listCards({ status: "idle" })) {
    const row = sentBackOf(card, await board.listTransitions(card.cardId), await board.listStageNotes(card.cardId, { stage: card.stage }));
    if (row !== null) rows.push(row);
  }
  rows.sort((a, b) => a.card.number - b.card.number);
  return rows;
}

function formatLockWaits(section: StatusLocks): string {
  if (!section.computed) return section.printed ? `\n${LOCK_WAITING_HEADER}\nnot computed: ${section.why}\n` : "";
  if (section.waits.length === 0) return "";
  return `\n${LOCK_WAITING_HEADER}\n${section.waits.map((w) => `${lockWaitingLine(w)}\n`).join("")}`;
}

function formatAdmissionWaits(header: string, section: StatusCapacity | StatusDependencies): string {
  if (!section.computed) return section.printed ? `\n${header}\nnot computed: ${section.why}\n` : "";
  if (section.waits.length === 0) return "";
  return `\n${header}\n${section.waits.map((w) => `${capacityWaitingLine(w)}\n`).join("")}`;
}

function formatQueue(rows: readonly QueueRow[]): string {
  if (rows.length === 0) return "";
  const lines = rows.map((r) => `${cleanText(r.stage)}  ${r.position}  card ${r.card.number}  ${r.state}: ${cleanText(r.why)}\n`);
  return `\nmerge queue\n${lines.join("")}`;
}

function formatRunning(rows: readonly StatusRunning[]): string {
  if (rows.length === 0) return "";
  const lines = rows.map((r) => `${runningLine({ number: r.card.number, address: r.address, ageMs: r.ageMs, progress: r.progress })}\n`);
  return `\nrunning\n${lines.join("")}`;
}

function formatSentBack(rows: readonly StatusSentBack[]): string {
  if (rows.length === 0) return "";
  const lines = rows.map((r) => {
    const head = `card ${r.card.number}  ${cleanText(r.stage)}  from ${cleanText(r.from)}  ${utcMinute(r.at)}  ${cleanText(r.card.title)}\n`;
    const body = r.note === null ? ["no note: it was cleared"] : r.note.split(/\r\n|\r|\n/).map((line) => cleanText(line));
    return head + body.map((line) => `    ${line}\n`).join("");
  });
  return `\n${SENT_BACK_HEADER}\n${lines.join("")}`;
}

/** `status`'s text, every section in order: the needs list first. Pure. */
export function formatStatus(view: StatusView): string {
  return (
    formatNeeds(view.needs) +
    formatAdmissionWaits(DEPENDENCY_WAITING_HEADER, view.dependencies) +
    formatLockWaits(view.locks) +
    formatAdmissionWaits(CAPACITY_WAITING_HEADER, view.capacity) +
    formatSentBack(view.sentBack) +
    formatQueue(view.mergeQueue ?? []) +
    formatRunning(view.running)
  );
}

// ── JSON ────────────────────────────────────────────────────────────────────

type Computed<T> = { computed: true; cards: T[] } | { computed: false; why: string };

interface StatusWaitingJson {
  card: CardJson;
  track: string | null;
  kind: "manual" | "awaiting" | "unconfirmable";
  since: number;
  detail: string;
  next: string | null;
  confirmedBy: string | null;
  timeoutSecs: number | null;
  confirmedAt: number | null;
  checkEverySecs: number | null;
}

interface StatusCapacityJson {
  card: CardJson;
  track: string | null;
  reason: string;
  rule: string;
  summary: string;
  release: string;
  ceiling: string | null;
  heldBy: { cardId: string; number: number; title: string; stage: string; archived: boolean }[];
}

interface StatusDependencyJson {
  card: CardJson;
  track: string | null;
  reason: string;
  rule: string;
  summary: string;
  release: string;
  heldBy: { cardId: string; number: number; title: string; stage: string; archived: boolean }[];
}

interface StatusLockJson {
  card: CardJson;
  track: string | null;
  /** `dispatch` for an idle card in its stage, `enter` for a complete card waiting to be promoted. */
  point: "enter" | "dispatch";
  /** The stage admission decides for: the card's own at `dispatch`, the one it would enter at `enter`. */
  to: string;
  reason: string;
  rule: string;
  summary: string;
  release: string;
  /** The card's declared paths that overlap the holders'. */
  paths: string[];
  heldBy: { cardId: string; number: number; title: string; stage: string; archived: boolean }[];
}

export interface StatusJson {
  /** The needs list, equal to `needs --json`'s document. */
  needsYou: NeedsJson;
  needsPerson: ({ card: CardJson; track: string | null } & NeedsPersonJson)[];
  waitingOnPerson: Computed<StatusWaitingJson>;
  resolved: { card: CardJson; track: string | null; since: number; moves: string[]; hint: string }[];
  waitingOnDependencies: Computed<StatusDependencyJson>;
  waitingOnLocks: Computed<StatusLockJson>;
  waitingOnCapacity: Computed<StatusCapacityJson>;
  running: { card: CardJson; address: string; since: number; ageMs: number; runId: RunIdJson | null; output: string | null; progress: string }[];
  /** The cards in each merge queue, head first; absent when there is none. */
  mergeQueue?: { card: CardJson; stage: string; target: string; position: number; state: QueueRow["state"]; why: string }[];
  /** The cards a script's refusal sent back, as the `sent back by a script` section. */
  sentBack: { card: CardJson; stage: string; from: string; at: number; scriptId: string | null; note: string | null }[];
}

function heldByJson(w: WaitCard): StatusCapacityJson["heldBy"][number] {
  return { cardId: w.cardId, number: w.number, title: w.title, stage: w.stage, archived: w.archived === true };
}

/** `status --json`'s document. `now` words each waiting card's `detail` as the text does. Pure. */
export function statusJson(view: StatusView, now: number): StatusJson {
  const track = (card: Card) => view.tracks.get(card.cardId) ?? null;
  const waiting: Computed<StatusWaitingJson> =
    view.waiting === null
      ? { computed: true, cards: [] }
      : !view.waiting.computed
        ? { computed: false, why: view.waiting.why }
        : {
            computed: true,
            cards: view.waiting.cards.map((w) => ({
              card: cardJson(w.card),
              track: track(w.card),
              kind: w.kind,
              since: w.since,
              detail: waitingDetail(w, now),
              next: w.kind === "awaiting" ? null : w.next,
              confirmedBy: w.kind === "awaiting" ? w.confirmedBy : null,
              timeoutSecs: w.kind === "awaiting" ? w.timeoutSecs : null,
              confirmedAt: w.kind === "awaiting" ? w.confirmedAt : null,
              checkEverySecs: w.kind === "awaiting" ? w.checkEverySecs : null,
            })),
          };
  const { preset } = view.resolved;
  const resolved = [...view.resolved.cards]
    .sort((a, b) => a.since - b.since || a.card.number - b.card.number)
    .map(({ card, since }) => ({
      card: cardJson(card),
      track: track(card),
      since,
      moves: resolvedMoves(card, preset),
      hint: resolvedHint(card, preset),
    }));
  const dependencies: Computed<StatusDependencyJson> = !view.dependencies.computed
    ? { computed: false, why: view.dependencies.why }
    : {
        computed: true,
        cards: view.dependencies.waits.map((w) => ({
          card: cardJson(w.card),
          track: track(w.card),
          reason: formatWait(w.wait),
          rule: w.wait.rule,
          summary: w.wait.summary,
          release: w.wait.release,
          heldBy: w.wait.heldBy.map(heldByJson),
        })),
      };
  const locks: Computed<StatusLockJson> = !view.locks.computed
    ? { computed: false, why: view.locks.why }
    : {
        computed: true,
        cards: view.locks.waits.map((w) => ({
          card: cardJson(w.card),
          track: track(w.card),
          point: w.point,
          to: w.to.name,
          reason: formatWait(w.wait),
          rule: w.wait.rule,
          summary: w.wait.summary,
          release: w.wait.release,
          paths: [...(w.wait.paths ?? [])],
          heldBy: w.wait.heldBy.map(heldByJson),
        })),
      };
  const capacity: Computed<StatusCapacityJson> = !view.capacity.computed
    ? { computed: false, why: view.capacity.why }
    : {
        computed: true,
        cards: view.capacity.waits.map((w) => ({
          card: cardJson(w.card),
          track: track(w.card),
          reason: formatWait(w.wait),
          rule: w.wait.rule,
          summary: w.wait.summary,
          release: w.wait.release,
          ceiling: w.wait.ceiling ?? null,
          heldBy: w.wait.heldBy.map(heldByJson),
        })),
      };
  return {
    needsYou: needsJson(view.needs),
    needsPerson: view.needsHuman.map((item) => ({
      card: cardJson(item.card),
      track: track(item.card),
      ...needsPersonJson(item),
    })),
    waitingOnPerson: waiting,
    resolved,
    waitingOnDependencies: dependencies,
    waitingOnLocks: locks,
    waitingOnCapacity: capacity,
    running: view.running.map((r) => ({
      card: cardJson(r.card),
      address: r.address,
      since: r.since,
      ageMs: r.ageMs,
      runId: r.runId,
      output: r.output,
      progress: r.progress,
    })),
    ...(view.mergeQueue === undefined
      ? {}
      : { mergeQueue: view.mergeQueue.map((r) => ({ card: cardJson(r.card), stage: r.stage, target: r.target, position: r.position, state: r.state, why: r.why })) }),
    sentBack: view.sentBack.map((r) => ({ card: cardJson(r.card), stage: r.stage, from: r.from, at: r.at, scriptId: r.scriptId, note: r.note })),
  };
}
