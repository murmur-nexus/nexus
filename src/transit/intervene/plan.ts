import { admit, formatWait, providerKey } from "../admission/index.js";
import {
  type Card,
  type CardStatus,
  type Deliverable,
  type Lease,
  type NeedsHumanEntry,
  type Report,
  type StageNote,
  type Transition,
  type VisitCounts,
} from "../board/index.js";
import { addressOf, parseAddress, stageTarget, type Preset, type Stage, providerAt } from "../preset/index.js";
import {
  restartAfterLine,
  restartHint,
  restartOtherTrackLine,
  restartRunningLine,
  restartSameStageLine,
  restartTmpdirLine,
} from "../restartOffer.js";
import {
  currentTrack,
  entryAfterCrossing,
  entryRestore,
  gatherAdmissionFacts,
  presetProviders,
  rerunVisit,
  reverseOutputPath,
  stageEntryOf,
  trackBelongsTo,
  visitEntryTransition,
  workspaceEntries,
  WorkspaceHolders,
  type StageEntry,
} from "../run/index.js";
import { cardRuns } from "../session/cardRun.js";
import {
  DEFAULT_START_POINT,
  WorkspaceError,
  type ResetResult,
  type StartPointTip,
  type WorkspaceHandle,
  type WorkspaceKind,
  type WorkspaceProvider,
} from "../workspace/index.js";
import { mergeQueueOf } from "../run/mergeQueue.js";
import { protectedMoveRefusal } from "../boardTool/protect.js";
import type { TransitErrorCode } from "../json.js";
import type { InterventionContext } from "./context.js";
import { deliverableVersions, type DeliverableVersion } from "./deliverableVersions.js";
import { cardKeys } from "./keys.js";
import { cleanText as clean, utcMinute } from "./read.js";
import { retryContinuity } from "./retry.js";
import { reversedStages, reversedTracks } from "./reverse.js";
import {
  cardReleases,
  cardWorkspaces,
  foreignLine,
  isGitWorkspace,
  plannedReset,
  providerFor,
  shelfStoreOf,
  shelvedLine,
  stageWorkspace,
  workspaceRefusal,
  workspaceUnder,
  type CardWorkspace,
} from "./workspaces.js";

// Every intervention is a planner that only reads, and one executor
// (execute.ts) that acts on the plan. A plan says exactly what the command
// will stop, run, remove and write; `formatPlan` prints it before anything acts.

export interface PlannedStop {
  address: string;
  /** Null: the run was claimed and has not launched; its daemon stops the launch itself. */
  runId: string | null;
  since: number | null;
  /**
   * The run of a lease left on a card that is not running (`CardState.leftovers`):
   * its holder died, and the card's own status already says what became of it.
   * Stopping it alone does not make a plan destructive.
   */
  leftover?: boolean;
}

export interface PlannedReverse {
  stage: string;
  /** What is reversed: the stage, or `Stage.track` for one of its tracks. */
  address: string;
  /** The track reversed, or null for the stage itself. */
  track: string | null;
  /** `script`: the stage's or track's `reverse` script runs. `claims`: its run claims are removed, nothing runs. */
  kind: "script" | "claims";
  script: string | null;
  /** Where the script runs: the card's present workspace under the stage's (or track's) provider, else the project. */
  cwd: string;
  /** `cwd` when it is a workspace, else null. */
  workspace: string | null;
  timeoutSecs: number | null;
  reverseUnattended: boolean;
  confirmationBeforeReverse: boolean;
  /** Where a script reverse's stdout and stderr go (`reverseOutputPath`); null for `claims`. */
  output: string | null;
  /** The branch a `merge_queue` stage lands on; absent for every other stage. */
  landedOn?: string;
}

export interface PlannedWorkspace {
  path: string;
  kind: WorkspaceKind;
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  /** `previewReset`'s answer when the workspace is reset; null when it is not (it is missing), or when `resetAfterStop`. */
  reset: ResetResult | null;
  /**
   * Where the reset goes: the commit the card was at when it entered `address`
   * (the stage, or a branch card's `Stage.track`) from `from` (null: the card
   * was made there), and the uncommitted paths it entered with that the reset
   * puts back (`restore`; null when it entered with none). Null resets to the
   * base (clear, delete, tmpdir). `asBase`: `rerun --from-main`'s reset to
   * the tip of the start point, which becomes the workspace's base.
   */
  resetTo: { commit: string; address: string; from: string | null; restore: PlannedRestore | null; asBase?: true } | null;
  /** Reset without a preview, read only once the card's live run has stopped: a git workspace its capsule may be writing. */
  resetAfterStop: boolean;
  /**
   * The workspace is `shelved` (its card was parked): the executor makes it
   * again from its shelf first (`unshelve`), then resets it without a preview
   * and goes on as for a present one. Absent means false.
   */
  unshelve?: boolean;
  /** With `unshelve`, where its work is kept; else null or absent. */
  shelfStore?: string | null;
  /** Torn down after the reset. */
  remove: boolean;
  /** The card's own branch, which the teardown removes with a git worktree; else null. */
  branch: string | null;
}

/**
 * The uncommitted paths a card entered a stage with, saved at `ref` as `id`
 * (`workspace-entered`'s `snapshot`): `dirty` of them, the first of which are
 * `dirtyPaths`.
 */
interface PlannedRestore {
  id: string;
  ref: string;
  dirty: number;
  dirtyPaths: string[];
}

/**
 * A workspace `archive` gives back through its provider's own `teardown`:
 * never reset, never forced. A refusal or error keeps it and the archive goes
 * on. Not a PlannedWorkspace, whose refusal stalls the card.
 */
export interface PlannedRelease {
  path: string;
  kind: WorkspaceKind;
  provider: WorkspaceProvider;
  handle: WorkspaceHandle;
  /** `missing`: the provider holds a record but the directory is gone; teardown only forgets it. */
  state: "present" | "missing";
  /** The provider spec has a `budget`, so a kept workspace still holds a place in it. */
  budgeted: boolean;
}

/**
 * `rerun --from-main` (or `retry --from-main`): the tip of the workspace's
 * start point the reset goes to, fixed when the plan was read, and the visit's
 * entry the board write re-records at it (`reentry`; null when nothing ran in
 * the visit, so there is no entry).
 */
interface PlannedFromMain {
  /** Full object name of the tip the workspace is reset to and that becomes its base. */
  commit: string;
  /** The provider's configured `start_point`. */
  startPoint: string;
  source: StartPointTip["source"];
  /** The redacted origin URL, or the source checkout's path. */
  from: string;
  /** The workspace's base before the reset. */
  previousBase: string;
  workspace: string;
  kind: WorkspaceKind;
  reentry: { stage: string; track: string; visit: number } | null;
}

/**
 * `restart`: the earlier stage the card goes back to, and the workspace that
 * stage works in (`workspace`), which starts over from the tip of its
 * provider's `start_point`. `base` is that tip, fixed when the plan was read;
 * null when the workspace is not on this host (`absent` or `missing`), so the
 * target's next run makes it from `start_point` then.
 */
interface PlannedRestart {
  /** The earlier stage the card goes back to, and its track (a branch stage's), else null. */
  to: { stage: string; track: string | null };
  /** Where the card is before the restart. */
  from: { stage: string; track: string | null };
  /** The target stage's workspace. */
  workspace: string;
  kind: "git-clone" | "git-worktree";
  state: "present" | "absent" | "missing";
  /** The provider's configured `start_point` (`DEFAULT_START_POINT` when unset). */
  startPoint: string;
  /** Null unless `state` is `present`. */
  base: Pick<PlannedFromMain, "commit" | "startPoint" | "source" | "from" | "previousBase"> | null;
}

/** What the executor's board write does, one per command shape. */
type PlanWrite = "retry" | "rerun" | "stop" | "move" | "park" | "resolve" | "archive" | "delete" | "restart";

export interface InterventionPlan {
  command: string;
  card: Card;
  /** What the planner read; the executor refuses when the card no longer matches. */
  seen: { stage: string; status: CardStatus; visit: number; eventId: string | null };
  /** Lease addresses seized before anything acts. */
  keys: string[];
  stops: PlannedStop[];
  reverses: PlannedReverse[];
  deliverables: Deliverable[];
  /** Every record of the card, superseded ones included, so the plan's version numbers are the ones `deliverables --all` prints. */
  cardDeliverables: Deliverable[];
  notes: StageNote[];
  workspaces: PlannedWorkspace[];
  /** `archive`'s teardowns, run after `workspaces` and before the board write. */
  releases: PlannedRelease[];
  /** `archive`, and the `retry` of a parked card: the card's shelved workspaces, whose shelf it leaves alone; absent for every other command. */
  shelved?: { path: string; store: string }[];
  move: { from: string; fromTrack: string | null; to: string; toTrack: string | null; outcome: "reversed" | "manual" } | null;
  status: CardStatus | null;
  archive: boolean;
  delete: { dependents: Card[] } | null;
  /** The "It keeps:" items, in order. */
  keeps: string[];
  /** Printed on stderr before the plan. */
  warnings: string[];
  write: PlanWrite;
  /** The preset file, named by the reverse gate's refusal. */
  presetFile: string | null;
  /** `retry` that continues: the session and conversation the next tick relaunches under. */
  continues: { sessionId: string; contextId: string } | null;
  /** `retry` that fell back to a rerun. */
  degraded: { from: "retry"; reason: string } | null;
  /**
   * A rerun (or a retry that fell back to one) whose stage workspace is
   * present and whose previewed reset would discard nothing, so it is not in
   * `workspaces`: its path, whether it is a git workspace, and the address the
   * reset went to (the visit's entry: the stage, or a branch card's
   * `Stage.track`), null when it went to the base. Null or absent otherwise.
   */
  unchangedWorkspace?: { path: string; git: boolean; entered: string | null } | null;
  /** `rerun --from-main` or `retry --from-main`; else null (or absent, on a plan built by hand). */
  fromMain?: PlannedFromMain | null;
  /** `restart`; else null (or absent, on a plan built by hand). */
  restart?: PlannedRestart | null;
  /** `resolve`'s note. */
  note: string | null;
}

export type PlanOutcome =
  | { kind: "plan"; plan: InterventionPlan }
  /** Refused: printed on stderr as `nexus transit <command>: <line>`, or as it is when `raw`; exit 1. */
  | { kind: "refused"; line: string; raw?: boolean; code?: TransitErrorCode }
  /** Nothing to do: printed on stdout; exit 0. */
  | { kind: "nothing"; line: string };

interface CardState {
  card: Card;
  counts: VisitCounts;
  open: NeedsHumanEntry | null;
  /** The card's live leases. */
  live: Lease[];
  /** `live` when the card is running (`Card.running`), else none. */
  running: Lease[];
  /**
   * `live` when the card is not running: leases left on a non-idle card by a
   * holder whose release never came (a dead driver or person's command). Not a
   * run; retry and park take them over.
   */
  leftovers: Lease[];
  seen: InterventionPlan["seen"];
}

async function cardState(ctx: InterventionContext, card: Card): Promise<CardState> {
  const { board } = ctx;
  const counts = await board.visitCounts(card.cardId);
  const [open] = await board.needsHuman({ cardId: card.cardId });
  const live = (await board.liveLeases()).filter((l) => l.cardId === card.cardId);
  return {
    card,
    counts,
    open: open ?? null,
    live,
    running: card.running ? live : [],
    leftovers: card.running ? [] : live,
    seen: { stage: card.stage, status: card.status, visit: counts.current.visit, eventId: open?.eventId ?? null },
  };
}

function stopsOf(live: readonly Lease[], leftover = false): PlannedStop[] {
  return live.map((l) => ({
    address: l.track,
    runId: l.sessionId ?? l.formationId ?? l.scriptId ?? null,
    since: l.acquiredAt,
    ...(leftover ? { leftover: true } : {}),
  }));
}

/** Seizes the card's leftover leases and stops their runs, so a command can act on a card a dead holder left. */
function takeOver(plan: InterventionPlan, leftovers: readonly Lease[]): void {
  if (leftovers.length === 0) return;
  plan.keys = [...new Set([...plan.keys, ...leftovers.map((l) => l.track)])].sort();
  const planned = new Set(plan.stops.map((s) => s.address));
  plan.stops.push(...stopsOf(leftovers, true).filter((s) => !planned.has(s.address)));
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

async function keepsOf(ctx: InterventionContext, card: Card, notesFor: string | null): Promise<string[]> {
  const fields = await ctx.board.getFields(card.cardId);
  const deps = await ctx.board.listDependencies(card.cardId);
  const keeps = ["the title", "the epic", `${fields.length} field(s)`, plural(deps.length, "dependency", "dependencies")];
  if (notesFor !== null && (await ctx.board.listStageNotes(card.cardId, { stage: notesFor })).length > 0) {
    keeps.push(`the notes for "${notesFor}"`);
  }
  keeps.push("the card's history");
  return keeps;
}

function emptyPlan(ctx: InterventionContext, st: CardState, write: PlanWrite): InterventionPlan {
  return {
    command: ctx.command,
    card: st.card,
    seen: st.seen,
    keys: [],
    stops: [],
    reverses: [],
    deliverables: [],
    cardDeliverables: [],
    notes: [],
    workspaces: [],
    releases: [],
    move: null,
    status: null,
    archive: false,
    delete: null,
    keeps: [],
    warnings: [],
    write,
    presetFile: ctx.preset?.file ?? null,
    continues: null,
    degraded: null,
    unchangedWorkspace: null,
    fromMain: null,
    restart: null,
    note: null,
  };
}

function stageOf(preset: Preset, name: string): Stage | undefined {
  return preset.stages.find((s) => s.name === name);
}

function notInPreset(preset: Preset, stage: string): PlanOutcome {
  return { kind: "refused", line: `stage "${stage}" is not in the preset ${preset.file}` };
}

function archivedLine(card: Card, command: string): PlanOutcome {
  return { kind: "refused", line: `card ${card.number} is archived; nexus transit ${command} does not act on an archived card` };
}

function needPreset(ctx: InterventionContext): Preset {
  if (ctx.preset === null) throw new TypeError(`nexus transit ${ctx.command} needs a preset`);
  return ctx.preset;
}

/** The branch track the card is on in `stage`; null for any other stage. */
function branchTrack(stage: Stage | undefined, counts: VisitCounts): string | null {
  if (stage === undefined || stage.work.kind !== "tracks" || stage.work.mode !== "branch") return null;
  const chosen = currentTrack(stage, counts);
  return "track" in chosen ? (chosen.track?.name ?? null) : null;
}

/**
 * The card's present workspace at `address`, or null (the script then runs in
 * the project). A shelved one refuses: the script would run without the work
 * it reverses.
 */
async function presentWorkspace(
  ctx: InterventionContext,
  card: Card,
  stage: Stage,
  track: string | null,
  address: string,
): Promise<string | null | { refused: string }> {
  try {
    const ws = await workspaceUnder(ctx, card, providerAt(stage, track), address);
    if (ws !== null && ws.description.state === "present") return ws.handle.path;
    if (ws !== null && ws.description.state === "shelved") return { refused: shelvedLine(card, ws.handle.path) };
  } catch {
    // No workspace to run in.
  }
  return null;
}

/**
 * What reversing `stage` does: one entry for a stage without tracks; for a
 * stage with tracks, one per track that produced output on the card, in
 * declaration order, or one stage-level `claims` entry when none did. A script
 * runs its `reverse`; a roster's run claims are removed.
 */
async function plannedReverses(
  ctx: InterventionContext,
  card: Card,
  stage: Stage,
  facts: { reports: readonly Report[]; deliverables: readonly Deliverable[]; live: readonly Lease[] },
): Promise<PlannedReverse[] | { refused: string }> {
  const flags = { stage: stage.name, reverseUnattended: stage.reverseUnattended, confirmationBeforeReverse: stage.confirmationBeforeReverse };
  const queue = mergeQueueOf(stage);
  const claims = (address: string, track: string | null): PlannedReverse => ({
    ...flags,
    ...(queue === null ? {} : { landedOn: queue.target }),
    address,
    track,
    kind: "claims",
    script: null,
    cwd: ctx.projectDir,
    workspace: null,
    timeoutSecs: null,
    output: null,
  });
  if (stage.work.kind === "single" && stage.work.executor.type === "script") {
    const workspace = await presentWorkspace(ctx, card, stage, null, stage.name);
    if (workspace !== null && typeof workspace === "object") return workspace;
    return [
      {
        ...flags,
        address: stage.name,
        track: null,
        kind: "script",
        script: stage.work.executor.reverse,
        cwd: workspace ?? ctx.projectDir,
        workspace,
        timeoutSecs: stage.work.executor.timeoutSecs,
        output: reverseOutputPath(ctx.projectDir, card.cardId, stage.name, ctx.deps.now()),
      },
    ];
  }
  const tracks = reversedTracks(stage, card.cardId, facts);
  if (tracks.length === 0) return [claims(stage.name, null)];
  const reverses: PlannedReverse[] = [];
  for (const track of tracks) {
    if (track.executor.type !== "script") {
      reverses.push(claims(track.address, track.name));
      continue;
    }
    const workspace = await presentWorkspace(ctx, card, stage, track.name, track.address);
    if (workspace !== null && typeof workspace === "object") return workspace;
    reverses.push({
      ...flags,
      address: track.address,
      track: track.name,
      kind: "script",
      script: track.executor.reverse,
      cwd: workspace ?? ctx.projectDir,
      workspace,
      timeoutSecs: track.executor.timeoutSecs,
      output: reverseOutputPath(ctx.projectDir, card.cardId, track.address, ctx.deps.now()),
    });
  }
  return reverses;
}

// ── retry, rerun ────────────────────────────────────────────────────────────

async function rerunPlan(ctx: InterventionContext, st: CardState, verb: string, fromMain = false): Promise<PlanOutcome> {
  const preset = needPreset(ctx);
  const { card } = st;
  if (card.archivedAt !== null) return archivedLine(card, ctx.command);
  const stage = stageOf(preset, card.stage);
  if (stage === undefined) return notInPreset(preset, card.stage);
  if (stage.work.kind === "none") return { kind: "refused", line: `stage "${stage.name}" runs nothing, so there is nothing to ${verb}` };
  const plan = emptyPlan(ctx, st, "rerun");
  plan.keys = cardKeys(preset, card, st.counts, st.live);
  plan.stops = [...stopsOf(st.running), ...stopsOf(st.leftovers, true)];
  plan.cardDeliverables = await ctx.board.listDeliverables(card.cardId, { includeSuperseded: true });
  const stageDeliverables = plan.cardDeliverables.filter((d) => trackBelongsTo(d.producedBy, stage.name));
  plan.notes = await ctx.board.listStageNotes(card.cardId, { stage: stage.name });
  if (fromMain) {
    const planned = await fromMainReset(ctx, preset, st, stage, stageDeliverables);
    if ("refused" in planned) return { kind: "refused", line: planned.refused };
    plan.deliverables = planned.deliverables;
    plan.workspaces = [planned.workspace];
    plan.fromMain = planned.fromMain;
    plan.status = "idle";
    plan.keeps = await keepsOf(ctx, card, null);
    return { kind: "plan", plan };
  }
  const ws = await stageWorkspace(preset, card, st.counts, ctx);
  const live = st.live.length > 0;
  let reset: Awaited<ReturnType<typeof plannedReset>>;
  // Whether the reset was previewed, and where it went: lets the plan say the workspace holds nothing to discard.
  let previewed: { entered: string | null } | null = null;
  const shelved = ws !== null && ws.description.state === "shelved";
  if (ws !== null && shelved && verb === "retry" && card.status === "parked") {
    // A parked card's retry leaves its shelved workspace, and what the stage produced in it, alone:
    // the next dispatch builds it back as it was shelved.
    plan.deliverables = [];
    plan.status = "idle";
    plan.shelved = [{ path: ws.handle.path, store: shelfStoreOf(ws)! }];
    plan.keeps = [...(await keepsOf(ctx, card, null)), `the shelved work of workspace ${ws.handle.path} (in ${shelfStoreOf(ws)}), which the next run restores`];
    return { kind: "plan", plan };
  }
  if (ws !== null && (ws.description.state === "present" || shelved) && isGitWorkspace(ws)) {
    // A git workspace undoes one visit: its entry is the reset's target, and
    // only that visit's deliverables go (a report from before visits were
    // recorded keeps its deliverables).
    const path = ws.handle.path;
    const [events, transitions, reports] = await Promise.all([
      ctx.board.listEvents({ cardId: card.cardId }),
      ctx.board.listTransitions(card.cardId),
      ctx.board.listReports(card.cardId),
    ]);
    const stages = preset.stages.map((s) => s.name);
    const visit = rerunVisit(card, transitions, events, { stages, stage: stage.name });
    const visitOf = new Map(reports.map((r) => [r.reportId, r.visit]));
    plan.deliverables = visit === null ? [] : stageDeliverables.filter((d) => visitOf.get(d.reportId) === visit);
    const entry = visit === null ? null : stageEntryOf(events, { stage: stage.name, visit, workspace: path });
    const checked = checkEntry(card, entry, visit !== null, path, { command: "rerun", stage: stage.name, firstStage: firstStageOf(preset, card) });
    if ("refused" in checked) return { kind: "refused", line: checked.refused };
    if (checked.entry === null) reset = { workspace: null };
    else {
      const to = resetToOf(card, transitions, checked.entry, checked.restore);
      reset = await plannedReset(ws, card, ctx.command, live, to, checked.refuseGone);
      previewed = { entered: to.address };
    }
  } else {
    plan.deliverables = stageDeliverables;
    reset = await plannedReset(ws, card, ctx.command, live);
    previewed = { entered: null };
  }
  if ("refused" in reset) return { kind: "refused", line: reset.refused };
  if (reset.workspace !== null) plan.workspaces = [reset.workspace];
  else if (previewed !== null && ws !== null && ws.description.state === "present") {
    plan.unchangedWorkspace = { path: ws.handle.path, git: isGitWorkspace(ws), entered: previewed.entered };
  }
  plan.status = "idle";
  plan.keeps = await keepsOf(ctx, card, null);
  return { kind: "plan", plan };
}

/** `<rerun|retry> <n> --from-main`'s way back: the same command without the flag. */
function withoutIt(ctx: InterventionContext, card: Card): string {
  return `nexus transit ${ctx.command} ${card.number} without it`;
}

/** The `start_point` a provider spec configures, as the provider reads it. */
function startPointOf(ws: CardWorkspace): string {
  const named = ws.spec.config?.start_point;
  return typeof named === "string" ? named : DEFAULT_START_POINT;
}

/**
 * `--from-main`'s reset: the card's present git workspace at its current
 * stage, reset to the tip of the provider's `start_point` as it is now, which
 * becomes the workspace's base. Fixed here, once (`startPointTip`, whose fetch
 * into the workspace is the only write before confirmation). Refuses, with
 * nothing reset, when a run holds the card, when the stage has no present git
 * workspace, when `checkEntry` refuses the visit's entry, when the card
 * entered with uncommitted paths (made on the old base), and when the card's
 * branch holds commits from before this visit that the tip does not contain.
 */
async function fromMainReset(
  ctx: InterventionContext,
  preset: Preset,
  st: CardState,
  stage: Stage,
  stageDeliverables: readonly Deliverable[],
): Promise<{ workspace: PlannedWorkspace; fromMain: PlannedFromMain; deliverables: Deliverable[] } | { refused: string }> {
  const { card } = st;
  const n = card.number;
  if (st.live.length > 0) {
    return {
      refused:
        `card ${n} is running at ${st.live[0].track}; --from-main reads and resets the workspace only once nothing runs in it. ` +
        `nexus transit stop ${n} ends the run; then nexus transit ${ctx.command} ${n} --from-main`,
    };
  }
  const ws = await stageWorkspace(preset, card, st.counts, ctx);
  if (ws === null) return { refused: `stage "${stage.name}" provisions no workspace, so --from-main has nothing to reset; ${withoutIt(ctx, card)}` };
  const path = ws.handle.path;
  if (!isGitWorkspace(ws)) {
    return { refused: `card ${n}'s workspace ${path} is a ${ws.provider.kind}, which keeps no commits, so --from-main has nothing to reset; ${withoutIt(ctx, card)}` };
  }
  const { state } = ws.description;
  if (state === "foreign") return { refused: foreignLine(card, path, ctx.command) };
  // --from-main reads start_point's tip into the workspace before anything is confirmed: it must be there.
  if (state === "shelved") return { refused: shelvedLine(card, path) };
  if (state !== "present") {
    return { refused: `card ${n}'s workspace ${path} is ${state} on this host, so --from-main has nothing to reset; ${withoutIt(ctx, card)}` };
  }
  const [events, transitions, reports] = await Promise.all([
    ctx.board.listEvents({ cardId: card.cardId }),
    ctx.board.listTransitions(card.cardId),
    ctx.board.listReports(card.cardId),
  ]);
  const visit = rerunVisit(card, transitions, events, { stages: preset.stages.map((s) => s.name), stage: stage.name });
  const visitOf = new Map(reports.map((r) => [r.reportId, r.visit]));
  const deliverables = visit === null ? [] : stageDeliverables.filter((d) => visitOf.get(d.reportId) === visit);
  const found = visit === null ? null : stageEntryOf(events, { stage: stage.name, visit, workspace: path });
  const checked = checkEntry(card, found, visit !== null, path, { command: "rerun", stage: stage.name, firstStage: firstStageOf(preset, card) });
  if ("refused" in checked) return checked;
  const entry = checked.entry;
  const startPoint = startPointOf(ws);
  if (entry !== null && entry.dirty !== null && entry.dirty > 0) {
    return {
      refused:
        `card ${n} entered ${entry.track} with ${entry.dirty} uncommitted path(s) in ${path}: ${entryPathsShown(entry.dirty, entry.dirtyPaths)}; ` +
        `they were made on ${entry.commit.slice(0, 12)}, and --from-main cannot carry them onto ${clean(startPoint)}, so it will not reset the workspace. ` +
        `nexus transit ${ctx.command} ${n} without --from-main resets to where the card entered ${entry.track} and puts them back`,
    };
  }
  let tip: StartPointTip | null;
  try {
    tip = await ws.provider.startPointTip(ws.handle, entry === null ? {} : { since: entry.commit });
  } catch (err) {
    if (!(err instanceof WorkspaceError)) throw err;
    if (err.reason === "foreign") return { refused: foreignLine(card, path, ctx.command) };
    return { refused: workspaceRefusal(card, path, err.message) };
  }
  if (tip === null) {
    return { refused: `card ${n}'s workspace ${path} is a ${ws.provider.kind}, which keeps no commits, so --from-main has nothing to reset; ${withoutIt(ctx, card)}` };
  }
  if (tip.unmerged.length > 0) {
    const shown = tip.unmerged.slice(0, FROM_MAIN_COMMITS_SHOWN).map((c) => `${c.commit.slice(0, 12)} ${clean(c.subject)}`);
    return {
      refused:
        `card ${n}'s branch holds ${tip.unmerged.length} commit(s) from before this visit to ${stage.name} that ${clean(tip.startPoint)} at ${tip.commit.slice(0, 12)} does not contain: ` +
        `${shown.join("; ")}${tip.unmerged.length > shown.length ? "; …" : ""}; --from-main would drop them, so it will not reset the workspace. ` +
        `Merge them into ${clean(tip.startPoint)} first, or nexus transit ${ctx.command} ${n} without --from-main resets to where the card entered ${stage.name}`,
    };
  }
  const reset = await plannedReset(ws, card, ctx.command, false, {
    commit: tip.commit,
    address: entry?.track ?? stage.name,
    from: null,
    restore: null,
    asBase: true,
  });
  if ("refused" in reset) return reset;
  if (reset.workspace === null) throw new TypeError(`a --from-main reset of ${path} was not planned`);
  return {
    workspace: reset.workspace,
    deliverables,
    fromMain: {
      commit: tip.commit,
      startPoint: tip.startPoint,
      source: tip.source,
      from: tip.from,
      previousBase: tip.previousBase,
      workspace: path,
      kind: ws.provider.kind,
      reentry: entry === null ? null : { stage: entry.stage, track: entry.track, visit: entry.visit },
    },
  };
}

function firstStageOf(preset: Preset, card: Card): string {
  return preset.stages[0]?.name ?? card.stage;
}

/**
 * An entry that passed `checkEntry`: null when nothing ran there; else the
 * entry, the saved uncommitted paths the reset puts back (`restore`, null when
 * it entered with none), and the refusal when the workspace no longer holds
 * them (`refuseGone`).
 */
type CheckedEntry =
  | { entry: null }
  | { entry: StageEntry; restore: PlannedRestore | null; refuseGone?: (why: string) => string };

/** What an entry check is for: a rerun of `stage`, or a backward move to `target`. */
type EntryCheckFor =
  | { command: "rerun"; stage: string; firstStage: string }
  | { command: "mv"; target: string; firstStage: string; claimedStage: string | null };

/**
 * Whether a git workspace at `path` can be reset to `entry`, the
 * `workspace-entered` event a rerun or a backward move resets to. Null with
 * nothing `dispatched`: nothing ran there, so nothing is reset. With the
 * uncommitted paths the card entered with when they were saved (`restore`),
 * and `refuseGone`, the refusal when the workspace no longer holds them.
 * Refuses when the point is not known (a run from before nexus recorded
 * entries), or when the card entered with uncommitted work a reset could not
 * put back. Every entry a rerun or a move resets to passes through here. Pure.
 */
function checkEntry(
  card: Pick<Card, "number">,
  entry: StageEntry | null,
  dispatched: boolean,
  path: string,
  why: EntryCheckFor,
): CheckedEntry | { refused: string } {
  const clearHint = `nexus transit restart ${card.number} ${why.firstStage} starts the card over from ${why.firstStage}`;
  const rerun = why.command === "rerun";
  const back = rerun ? "" : `a move back to ${why.target} `;
  if (entry === null) {
    if (!dispatched) return { entry: null };
    return {
      refused: rerun
        ? `card ${card.number}'s visit to ${why.stage} started before nexus recorded where a card enters a stage, ` +
          `so a rerun cannot tell this stage's commits in ${path} from earlier stages'; it will not reset the workspace to its base. ${clearHint}`
        : `card ${card.number}'s visit to ${why.claimedStage ?? why.target} started before nexus recorded where a card enters a stage, ` +
          `so ${back}cannot tell the commits in ${path} that came after ${why.target} from ${why.target}'s own; it will not move the card. ${clearHint}`,
    };
  }
  if (entry.dirty === null) {
    return {
      refused:
        `card ${card.number} entered ${entry.track} when nexus would not run git status in ${path} (${clean(entry.untrusted ?? "untrusted")}), ` +
        `so whether earlier stages left uncommitted work there is not known; ` +
        (rerun ? `a rerun will not reset the workspace. ${clearHint}` : `${back}will not reset the workspace, so it will not move the card. ${clearHint}`),
    };
  }
  const entered = `card ${card.number} entered ${entry.track} with ${entry.dirty} uncommitted path(s) in ${path}: ${entryPathsShown(entry.dirty, entry.dirtyPaths)}`;
  const restorable = entryRestore(entry) === "restorable";
  if (entry.dirty > 0 && !restorable) {
    return {
      refused:
        `${entered}; ` +
        (rerun
          ? `a rerun cannot put them back after resetting, so it will not reset the workspace. ${clearHint}`
          : `${back}cannot put them back after resetting, so it will not move the card. ${clearHint}`),
    };
  }
  const restore: PlannedRestore | null =
    restorable && entry.snapshot !== null && entry.snapshotRef !== null
      ? { id: entry.snapshot, ref: entry.snapshotRef, dirty: entry.dirty, dirtyPaths: entry.dirtyPaths }
      : null;
  if (restore === null) return { entry, restore };
  return {
    entry,
    restore,
    refuseGone: (why) =>
      `${entered}; nexus saved them at ${clean(restore.ref)}, but the workspace no longer holds them there (${clean(why)}), ` +
      (rerun
        ? `so a rerun cannot put them back after resetting and will not reset the workspace. ${clearHint}`
        : `so ${back}cannot put them back after resetting and will not move the card. ${clearHint}`),
  };
}

/** The first `ENTRY_DIRTY_SHOWN` of an entry's uncommitted paths, joined, with `, …` when it had more. */
function entryPathsShown(dirty: number, dirtyPaths: readonly string[]): string {
  const shown = dirtyPaths.slice(0, ENTRY_DIRTY_SHOWN).map((p) => clean(p));
  return shown.join(", ") + (dirty > shown.length ? ", …" : "");
}

/**
 * The reset to `entry`: its commit and address, the address the card entered
 * that visit from (null: it was made there), and the saved uncommitted paths
 * it puts back.
 */
function resetToOf(
  card: Card,
  transitions: readonly Transition[],
  entry: StageEntry,
  restore: PlannedRestore | null,
): NonNullable<PlannedWorkspace["resetTo"]> {
  const t = visitEntryTransition(card, transitions, entry.stage, entry.visit);
  const from = t === null || t.fromStage === null ? null : addressOf(t.fromStage, t.fromTrack);
  return { commit: entry.commit, address: entry.track, from, restore };
}

/**
 * The card's git workspaces a backward move to `target` resets: each present
 * one with a `workspace-entered` event since the card's latest crossing beyond
 * `target` (`entryAfterCrossing`), reset to that entry. A workspace with no
 * entry and no run since then is left alone; one with a run but no entry
 * refuses, as does an entry the shared check refuses. The workspace at `skip`
 * is not looked at: `restart` decides its own.
 */
async function reverseWorkspaces(
  ctx: InterventionContext,
  preset: Preset,
  st: CardState,
  target: Stage,
  skip: string | null = null,
): Promise<{ workspaces: PlannedWorkspace[] } | { refused: string }> {
  const { card } = st;
  const [events, transitions] = await Promise.all([ctx.board.listEvents({ cardId: card.cardId }), ctx.board.listTransitions(card.cardId)]);
  const stages = preset.stages.map((s) => s.name);
  const workspaces: PlannedWorkspace[] = [];
  const seen = new Set<string>();
  for (const spec of presetProviders(preset)) {
    const ws = await workspaceUnder(ctx, card, spec, card.stage);
    if (ws === null || !isGitWorkspace(ws) || seen.has(ws.handle.path) || ws.handle.path === skip) continue;
    seen.add(ws.handle.path);
    const { state } = ws.description;
    if (state !== "present" && state !== "foreign" && state !== "shelved") continue;
    const path = ws.handle.path;
    const key = providerKey(spec);
    const runsIn = (address: string) => {
      const { stage, track } = parseAddress(address);
      const at = stageOf(preset, stage);
      return at !== undefined && providerKey(providerAt(at, track)) === key;
    };
    const since = entryAfterCrossing(card, transitions, events, { stages, target: target.name, workspace: path, runsIn });
    const checked = checkEntry(card, since.entry, since.dispatched, path, {
      command: "mv",
      target: target.name,
      firstStage: firstStageOf(preset, card),
      claimedStage: since.claimedStage,
    });
    if ("refused" in checked) return checked;
    if (checked.entry === null) continue;
    const reset = await plannedReset(
      ws,
      card,
      ctx.command,
      st.live.length > 0,
      resetToOf(card, transitions, checked.entry, checked.restore),
      checked.refuseGone,
    );
    if ("refused" in reset) return reset;
    if (reset.workspace !== null) workspaces.push(reset.workspace);
  }
  return { workspaces };
}

/** With `fromMain`, the workspace is reset to the tip of its start point instead of the visit's entry (`fromMainReset`). */
export async function planRerun(ctx: InterventionContext, input: { card: Card; fromMain?: boolean }): Promise<PlanOutcome> {
  return rerunPlan(ctx, await cardState(ctx, input.card), "rerun", input.fromMain === true);
}

/** With `fromMain`, never continues the session: it is `rerun --from-main`, marked degraded from retry. */
export async function planRetry(ctx: InterventionContext, input: { card: Card; ref?: string; fromMain?: boolean }): Promise<PlanOutcome> {
  const preset = needPreset(ctx);
  const st = await cardState(ctx, input.card);
  const { card } = st;
  if (card.archivedAt !== null) return archivedLine(card, ctx.command);
  if (st.running.length > 0) {
    return {
      kind: "refused",
      line: `card ${card.number} is running at ${st.running[0].track}; there is nothing to retry. nexus transit stop ${card.number} ends it`,
    };
  }
  const stage = stageOf(preset, card.stage);
  if (stage === undefined) return notInPreset(preset, card.stage);
  if (stage.work.kind === "none") return { kind: "refused", line: `stage "${stage.name}" runs nothing, so there is nothing to retry` };

  if (input.fromMain === true) {
    const rerun = await rerunPlan(ctx, st, "retry", true);
    if (rerun.kind !== "plan") return rerun;
    const fromMain = rerun.plan.fromMain!;
    rerun.plan.warnings.push(
      `warning: retry --from-main does not continue card ${card.number}'s session: it reruns "${stage.name}" from ${clean(fromMain.startPoint)} at ${fromMain.commit.slice(0, 12)} instead.`,
    );
    rerun.plan.degraded = { from: "retry", reason: `--from-main restarts the stage from ${fromMain.startPoint}` };
    return rerun;
  }

  const { boardId } = await ctx.board.info();
  const continuity = await retryContinuity(
    { preset, card, counts: st.counts, runs: await cardRuns(ctx.board, card), boardId, ref: input.ref },
    ctx.deps,
  );
  if (continuity.kind === "unknown") return { kind: "refused", line: continuity.lines.join("\n"), raw: true };
  if (continuity.kind === "continue") {
    const plan = emptyPlan(ctx, st, "retry");
    plan.status = "idle";
    plan.continues = { sessionId: continuity.sessionId, contextId: continuity.contextId };
    plan.keeps = await keepsOf(ctx, card, null);
    takeOver(plan, st.leftovers);
    return { kind: "plan", plan };
  }
  const rerun = await rerunPlan(ctx, st, "retry");
  if (rerun.kind === "refused") {
    return { kind: "refused", line: `card ${card.number} cannot be continued (${continuity.why}) and cannot be rerun: ${rerun.line}` };
  }
  if (rerun.kind !== "plan") return rerun;
  rerun.plan.warnings.push(
    `warning: retry cannot continue card ${card.number}: ${continuity.why}. It reruns "${stage.name}" from the start instead.`,
  );
  rerun.plan.degraded = { from: "retry", reason: continuity.why };
  return rerun;
}

// ── stop, park, resolve, archive ────────────────────────────────────────────

export async function planStop(ctx: InterventionContext, input: { card: Card }): Promise<PlanOutcome> {
  const st = await cardState(ctx, input.card);
  if (st.live.length === 0) return { kind: "nothing", line: `card ${st.card.number} is not running; nothing to stop` };
  const plan = emptyPlan(ctx, st, "stop");
  plan.keys = [...new Set(st.live.map((l) => l.track))].sort();
  plan.stops = stopsOf(st.live);
  plan.status = "stalled";
  plan.keeps = await keepsOf(ctx, st.card, null);
  return { kind: "plan", plan };
}

export async function planPark(ctx: InterventionContext, input: { card: Card }): Promise<PlanOutcome> {
  const st = await cardState(ctx, input.card);
  const { card } = st;
  if (card.archivedAt !== null) return archivedLine(card, ctx.command);
  if (st.running.length > 0) {
    return { kind: "refused", line: `card ${card.number} is running; nexus transit stop ${card.number} ends it before it is parked` };
  }
  const plan = emptyPlan(ctx, st, "park");
  plan.status = "parked";
  takeOver(plan, st.leftovers);
  return { kind: "plan", plan };
}

export async function planResolve(ctx: InterventionContext, input: { card: Card; note?: string }): Promise<PlanOutcome> {
  const st = await cardState(ctx, input.card);
  if (st.open === null) return { kind: "nothing", line: `card ${st.card.number} needs no person; nothing to resolve` };
  const plan = emptyPlan(ctx, st, "resolve");
  plan.note = input.note ?? "resolve";
  return { kind: "plan", plan };
}

/**
 * Archive: stop the card's runs, tear down every workspace a preset provider
 * holds a record of (`cardReleases`), archive the card. On an archived card it
 * retries the teardown of what is still on disk, and there is nothing to do
 * when nothing is (or no preset was read).
 */
export async function planArchive(ctx: InterventionContext, input: { card: Card }): Promise<PlanOutcome> {
  const st = await cardState(ctx, input.card);
  const archived = st.card.archivedAt !== null;
  const found = ctx.preset === null ? { releases: [], warnings: [], shelved: [] } : await cardReleases(ctx.preset, st.card, ctx);
  if (archived && found.releases.length === 0) return { kind: "nothing", line: `card ${st.card.number} is already archived` };
  const plan = emptyPlan(ctx, st, "archive");
  // The card's stage keys, as delete takes, so no daemon dispatches
  // the card into a workspace between the stale check and its teardown.
  plan.keys = cardKeys(ctx.preset, st.card, st.counts, st.live);
  plan.stops = stopsOf(st.live);
  plan.releases = found.releases;
  plan.shelved = found.shelved;
  plan.warnings = found.warnings;
  plan.archive = !archived;
  plan.keeps = [
    ...(await keepsOf(ctx, st.card, null)),
    ...found.shelved.map((s) => `the shelved work of workspace ${s.path} (in ${s.store})`),
  ];
  return { kind: "plan", plan };
}

// ── delete ──────────────────────────────────────────────────────────────────

export async function planDelete(ctx: InterventionContext, input: { card: Card }): Promise<PlanOutcome> {
  const preset = needPreset(ctx);
  const st = await cardState(ctx, input.card);
  const { card } = st;
  const plan = emptyPlan(ctx, st, "delete");
  plan.keys = cardKeys(preset, card, st.counts, st.live);
  plan.stops = stopsOf(st.live);
  const ws = await cardWorkspaces(preset, card, ctx, st.live.length > 0);
  if ("refused" in ws) return { kind: "refused", line: ws.refused };
  plan.workspaces = ws.workspaces;
  const dependents: Card[] = [];
  for (const id of await ctx.board.listDependents(card.cardId)) {
    const dependent = await ctx.board.findCard({ cardId: id });
    if (dependent !== null) dependents.push(dependent);
  }
  dependents.sort((a, b) => a.number - b.number);
  plan.delete = { dependents };
  plan.keeps = ["the card's history"];
  return { kind: "plan", plan };
}

// ── mv, restart ───────────────────────────────────────────────────────

/**
 * The stage and track `<stage>[.<track>]` names, as a move reads it: a branch
 * stage needs a track or a `default_track`, a fan-out stage takes none, and
 * the address must resolve in the preset. `mv` and `restart` share it.
 */
function targetOf(preset: Preset, address: string): { to: Stage; toTrack: string | null } | Extract<PlanOutcome, { kind: "refused" }> {
  const target = stageTarget(preset, address);
  return "line" in target ? { kind: "refused", line: target.line } : target;
}

/** The board tool grant's protected-stage refusal of moving the card to `to`, or null. */
function protectRefusal(ctx: InterventionContext, preset: Preset, card: Card, to: Stage): PlanOutcome | null {
  const protect = ctx.protect ?? [];
  if (protect.length === 0) return null;
  const refusal = protectedMoveRefusal(
    preset.stages.map((s) => s.name),
    card.stage,
    to.name,
    protect,
    { card: card.number },
  );
  return refusal === null ? null : { kind: "refused", line: refusal.line, code: refusal.code };
}

/** A forward move admission refuses, and the backward move's gate, are worked out here; nothing is written. */
export async function planMove(
  ctx: InterventionContext,
  input: { card: Card; target: string },
): Promise<PlanOutcome> {
  const preset = needPreset(ctx);
  const st = await cardState(ctx, input.card);
  const { card } = st;

  const target = targetOf(preset, input.target);
  if ("kind" in target) return target;
  const { to, toTrack } = target;

  const from = stageOf(preset, card.stage);
  const guarded = protectRefusal(ctx, preset, card, to);
  if (guarded !== null) return guarded;
  const fromTrack = branchTrack(from, st.counts);
  if (card.stage === to.name && fromTrack === toTrack) {
    return { kind: "nothing", line: `card ${card.number} is already in ${addressOf(to.name, toTrack)}` };
  }
  const backward = from !== undefined && to.index < from.index;

  if (!backward && card.stage !== to.name) {
    const facts = await gatherAdmissionFacts({
      board: ctx.board,
      preset,
      machine: null,
      holders: new WorkspaceHolders((spec) => providerFor(ctx, spec)),
    });
    const decision = admit(
      { card, destination: to, point: "enter", capsules: 0, manual: true, provider: providerAt(to, toTrack) },
      facts,
    );
    if (!decision.admitted) return { kind: "refused", line: `card ${card.number} cannot enter ${to.name}: ${formatWait(decision.wait)}` };
  }

  const plan = emptyPlan(ctx, st, "move");
  plan.keys = cardKeys(preset, card, st.counts, st.live);
  plan.stops = stopsOf(st.live);
  if (backward) {
    const deliverables = await ctx.board.listDeliverables(card.cardId, { includeSuperseded: true });
    const reports = await ctx.board.listReports(card.cardId);
    const facts = { reports, deliverables, live: st.live };
    const reversed = reversedStages(preset, card, to, facts);
    for (const stage of reversed) {
      const reverses = await plannedReverses(ctx, card, stage, facts);
      if ("refused" in reverses) return { kind: "refused", line: reverses.refused };
      plan.reverses.push(...reverses);
    }
    plan.cardDeliverables = deliverables;
    plan.deliverables = deliverables.filter((d) => reversed.some((s) => trackBelongsTo(d.producedBy, s.name)));
    const ws = await reverseWorkspaces(ctx, preset, st, to);
    if ("refused" in ws) return { kind: "refused", line: ws.refused };
    plan.workspaces = ws.workspaces;
  }
  plan.move = {
    from: card.stage,
    fromTrack,
    to: to.name,
    toTrack,
    outcome: backward ? "reversed" : "manual",
  };
  plan.status = "idle";
  plan.keeps = await keepsOf(ctx, card, backward ? to.name : null);
  return { kind: "plan", plan };
}

/**
 * `restart <card> <stage>[.<track>]`: send the card back to an earlier stage
 * and start it over there from the current tip of the start point of the
 * workspace that stage works in. The backward move's plan (reverse each stage
 * passed, remove their deliverables, reset other workspaces to their entries),
 * with the target workspace reset to the tip read here, which becomes its base,
 * and a `manual` transition, so no plain rerun of the target can go back to the
 * old base before it runs. Reads only, apart from `startPointTip`'s fetch into
 * the clone. Refuses, with nothing changed, a target that is not earlier, a run
 * in the card, a target with no git workspace, and work from before the card
 * last entered the target that the tip lacks.
 */
export async function planRestart(ctx: InterventionContext, input: { card: Card; target: string }): Promise<PlanOutcome> {
  const preset = needPreset(ctx);
  const st = await cardState(ctx, input.card);
  const { card } = st;
  const n = card.number;
  if (card.archivedAt !== null) return archivedLine(card, ctx.command);
  const from = stageOf(preset, card.stage);
  if (from === undefined) return notInPreset(preset, card.stage);
  const target = targetOf(preset, input.target);
  if ("kind" in target) return target;
  const { to, toTrack } = target;
  const named = clean(input.target);
  const fromTrack = branchTrack(from, st.counts);
  const refused = (line: string): PlanOutcome => ({ kind: "refused", line });

  if (to.index > from.index) {
    return refused(restartAfterLine({ number: n, stage: card.stage, named }));
  }
  if (to.index === from.index) {
    return refused(
      toTrack === fromTrack
        ? restartSameStageLine({ number: n, stage: card.stage })
        : restartOtherTrackLine({ number: n, stage: card.stage, named }),
    );
  }
  const guarded = protectRefusal(ctx, preset, card, to);
  if (guarded !== null) return guarded;
  if (st.live.length > 0) {
    return refused(restartRunningLine({ number: n, track: st.live[0].track, named }));
  }

  const address = addressOf(to.name, toTrack);
  const ws = await workspaceUnder(ctx, card, providerAt(to, toTrack), address);
  const without = `nexus transit mv ${n} ${named} moves the card back without it`;
  if (ws === null) return refused(`stage "${to.name}" works in no workspace, so there is no main to start it from; ${without}`);
  const path = ws.handle.path;
  const shownPath = clean(path);
  const tmpdirLine = restartTmpdirLine({ number: n, path: shownPath, kind: ws.provider.kind, stage: to.name, named });
  if (!isGitWorkspace(ws)) return refused(tmpdirLine);
  const { state } = ws.description;
  if (state === "foreign") return refused(foreignLine(card, path, ctx.command));
  if (state === "shelved") return refused(shelvedLine(card, path));

  // Earlier work: what stages before the target did in this workspace, which a
  // restart at the target does not redo, so must never drop.
  const entries = workspaceEntries(await ctx.board.listEvents({ cardId: card.cardId }), path);
  const stages = preset.stages.map((s) => s.name);
  const beforeTarget = (stage: string) => {
    const at = stages.indexOf(stage);
    return at >= 0 && at < to.index;
  };
  const first = entries[0]?.stage ?? null;
  const hint = restartHint({ number: n, first, firstBeforeTarget: first !== null && beforeTarget(first), firstStage: firstStageOf(preset, card) });
  const earlierStageWorked = entries.some((e) => beforeTarget(e.stage));
  const startPoint = startPointOf(ws);

  let tip: StartPointTip | null = null;
  if (state === "present") {
    const last = entries.filter((e) => e.stage === to.name).at(-1) ?? null;
    try {
      tip = await ws.provider.startPointTip(ws.handle, last === null ? {} : { since: last.commit });
    } catch (err) {
      if (!(err instanceof WorkspaceError)) throw err;
      if (err.reason === "foreign") return refused(foreignLine(card, path, ctx.command));
      return refused(workspaceRefusal(card, path, err.message));
    }
    if (tip === null) return refused(tmpdirLine);
    const commits = last !== null || earlierStageWorked ? tip.unmerged : [];
    const dirty = last === null ? 0 : last.dirty;
    if (commits.length > 0 || dirty !== 0) {
      const parts: string[] = [];
      if (commits.length > 0) {
        const shown = commits.slice(0, FROM_MAIN_COMMITS_SHOWN).map((c) => `${c.commit.slice(0, 12)} ${clean(c.subject)}`);
        parts.push(`${commits.length} commit(s) (${shown.join("; ")}${commits.length > shown.length ? "; …" : ""})`);
      }
      if (dirty === null) parts.push(`uncommitted paths it entered ${to.name} with that nexus could not read`);
      else if (dirty > 0) parts.push(`${dirty} uncommitted path(s) it entered ${to.name} with`);
      return refused(
        `card ${n}'s workspace ${shownPath} holds work from before it last entered ${to.name} that ${clean(tip.startPoint)} at ${tip.commit.slice(0, 12)} does not contain: ` +
          `${parts.join(", and ")}; restarting at ${to.name} would start ${to.name} without them. ${hint}`,
      );
    }
  } else if (earlierStageWorked) {
    return refused(
      `card ${n}'s workspace ${shownPath} is ${state} on this host, so restart cannot tell whether ${clean(startPoint)} holds the work stages before ${to.name} did there. ${hint}`,
    );
  }

  const plan = emptyPlan(ctx, st, "restart");
  plan.keys = cardKeys(preset, card, st.counts, st.live);
  const deliverables = await ctx.board.listDeliverables(card.cardId, { includeSuperseded: true });
  const reports = await ctx.board.listReports(card.cardId);
  const facts = { reports, deliverables, live: st.live };
  const reversed = reversedStages(preset, card, to, facts);
  for (const stage of reversed) {
    const reverses = await plannedReverses(ctx, card, stage, facts);
    if ("refused" in reverses) return refused(reverses.refused);
    plan.reverses.push(...reverses);
  }
  plan.cardDeliverables = deliverables;
  plan.deliverables = deliverables.filter((d) => reversed.some((s) => trackBelongsTo(d.producedBy, s.name)));
  if (tip !== null) {
    const reset = await plannedReset(ws, card, ctx.command, false, { commit: tip.commit, address, from: null, restore: null, asBase: true });
    if ("refused" in reset) return refused(reset.refused);
    if (reset.workspace === null) throw new TypeError(`a restart reset of ${path} was not planned`);
    plan.workspaces.push(reset.workspace);
  } else if (state === "missing") {
    plan.workspaces.push({
      path,
      kind: ws.provider.kind,
      provider: ws.provider,
      handle: ws.handle,
      reset: null,
      resetTo: null,
      resetAfterStop: false,
      remove: true,
      branch: null,
    });
  }
  const others = await reverseWorkspaces(ctx, preset, st, to, path);
  if ("refused" in others) return refused(others.refused);
  plan.workspaces.push(...others.workspaces);
  plan.move = { from: card.stage, fromTrack, to: to.name, toTrack, outcome: "manual" };
  plan.status = "idle";
  plan.keeps = await keepsOf(ctx, card, to.name);
  plan.restart = {
    to: { stage: to.name, track: toTrack },
    from: { stage: card.stage, track: fromTrack },
    workspace: path,
    kind: ws.provider.kind === "git-worktree" ? "git-worktree" : "git-clone",
    state,
    startPoint,
    base:
      tip === null
        ? null
        : { commit: tip.commit, startPoint: tip.startPoint, source: tip.source, from: tip.from, previousBase: tip.previousBase },
  };
  return { kind: "plan", plan };
}

// ── Printing a plan ─────────────────────────────────────────────────────────

/**
 * True when the plan stops a running card's run, runs a reverse script, reverses a stage,
 * removes a deliverable, a note or a workspace path, tears a workspace down,
 * or deletes, clears or restarts the card.
 */
export function isDestructive(plan: InterventionPlan): boolean {
  return (
    plan.stops.some((s) => !s.leftover) ||
    plan.reverses.length > 0 ||
    plan.deliverables.length > 0 ||
    plan.notes.length > 0 ||
    plan.workspaces.length > 0 ||
    plan.releases.length > 0 ||
    plan.delete !== null ||
    plan.write === "restart"
  );
}

function joinKeeps(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
}

/** At most this many dropped commits are listed under a reset line. */
const PLAN_COMMIT_LIMIT = 20;

/** At most this many of an entry's uncommitted paths are named in a rerun or move refusal. */
const ENTRY_DIRTY_SHOWN = 5;

/** What `restart`'s plan says of the card's pull request, after `It keeps:`. */
const RESTART_PULL_REQUEST_LINE = "Nexus does not close or change the card's pull request; a reverse script of the preset or a person does that.";

/** At most this many unmerged commits are named in a `--from-main` or `restart` refusal. */
const FROM_MAIN_COMMITS_SHOWN = 5;

/** What a planned teardown does, as the plan says it: only the provider's teardown decides. */
function releaseLine(r: PlannedRelease): string {
  const path = clean(r.path);
  if (r.state === "missing") return `  forget workspace ${path} (${r.kind}): its directory is already gone`;
  switch (r.kind) {
    case "git-clone":
      return `  tear down workspace ${path} (git-clone) unless it holds uncommitted or unpushed work, which keeps it`;
    case "git-worktree":
      return `  tear down workspace ${path} (git-worktree) unless it holds uncommitted work or is locked, which keeps it`;
    case "tmpdir":
      return `  remove workspace ${path} (tmpdir) and everything in it`;
  }
}

/**
 * One line per file a plan removes: records grouped by producer, kind and uri,
 * groups in order of first appearance. A group of one is one record's line; a
 * group of several names the newest record and lists its versions, newest
 * first, with their states (`deliverableVersions`). Versions are counted over
 * every record of the card (`card`, plus any of `deliverables` it lacks), so a
 * kind two stages produce is numbered as `deliverables --all` numbers it. Pure.
 */
function deliverableRemovalLines(deliverables: readonly Deliverable[], card: readonly Deliverable[]): string[] {
  const removed = new Set(deliverables.map((d) => d.deliverableId));
  const known = new Set(card.map((d) => d.deliverableId));
  const all = [...card, ...deliverables.filter((d) => !known.has(d.deliverableId))];
  const groups = new Map<string, DeliverableVersion[]>();
  for (const v of deliverableVersions(all)) {
    if (!removed.has(v.deliverable.deliverableId)) continue;
    const d = v.deliverable;
    const key = JSON.stringify([d.producedBy, d.kind, d.uri]);
    const group = groups.get(key);
    if (group) group.push(v);
    else groups.set(key, [v]);
  }
  const lines: string[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) {
      const d = group[0].deliverable;
      const superseded = d.supersededAt === null ? "" : ", superseded";
      lines.push(`  remove deliverable "${clean(d.name)}" (${clean(d.kind)}, from ${d.producedBy}${superseded}): ${clean(d.uri)}`);
      continue;
    }
    const newestFirst = [...group].sort((a, b) => b.version - a.version);
    const d = newestFirst[0].deliverable;
    const versions = newestFirst.map((v) => `v${v.version} ${v.state}`).join(", ");
    lines.push(
      `  remove deliverable "${clean(d.name)}" (${clean(d.kind)}, from ${d.producedBy}): ${clean(d.uri)} — ${group.length} versions: ${versions}`,
    );
  }
  return lines;
}

/** The block a destructive plan prints before anything acts, one string per line. Pure. */
export function formatPlan(plan: InterventionPlan): string[] {
  const { card } = plan;
  const lines = [`card ${card.number} "${clean(card.title)}" — nexus transit ${plan.command} will:`];
  for (const stop of plan.stops) {
    lines.push(
      stop.runId === null
        ? `  stop the run starting at ${stop.address} (it has not launched yet)`
        : `  stop run ${stop.runId} at ${stop.address}${stop.since === null ? "" : `, in flight since ${utcMinute(stop.since)}`}`,
    );
  }
  for (const reverse of plan.reverses) {
    lines.push(
      reverse.kind === "script"
        ? `  run the reverse script of "${reverse.address}" in ${reverse.cwd}; its output goes to ${reverse.output}`
        : reverse.landedOn !== undefined
          ? `  reverse "${reverse.stage}": remove its run claims (anything it landed on ${reverse.landedOn} stays there)`
          : reverse.track !== null
            ? `  reverse "${reverse.address}": remove its run claims (a roster track gets no reverse task in this build)`
            : `  reverse "${reverse.stage}": remove its run claims (a roster stage gets no reverse task in this build)`,
    );
  }
  lines.push(...deliverableRemovalLines(plan.deliverables, plan.cardDeliverables));
  for (const note of plan.notes) lines.push(`  remove the note for "${note.stage}" from "${note.originStage}"`);
  for (const ws of plan.workspaces) {
    const git = ws.kind === "git-worktree" || ws.kind === "git-clone";
    const to =
      ws.resetTo === null
        ? null
        : `${ws.path} to ${ws.resetTo.commit} — where the card entered ${ws.resetTo.address}${ws.resetTo.from === null ? "" : ` from ${ws.resetTo.from}`}`;
    const restore = ws.resetTo?.restore ?? null;
    // `<to>: discard …`, or with a restore `<to>, then restore …; discard …`.
    const then =
      restore === null
        ? ": "
        : `, then restore ${restore.dirty} uncommitted path(s) it entered with: ${entryPathsShown(restore.dirty, restore.dirtyPaths)}; `;
    if (ws.unshelve === true) {
      lines.push(`  restore workspace ${ws.path} from its shelf in ${clean(ws.shelfStore ?? "its provider's shelf")}, then`);
      lines.push(
        to === null
          ? `  reset workspace ${ws.path}: discard every changed path and commit since its base`
          : ws.resetTo?.asBase === true
            ? `  reset workspace ${ws.path} to ${ws.resetTo.commit} and make it the workspace's base`
            : `  reset workspace ${to}${then}discard every changed path and commit made since`,
      );
    } else if (ws.resetAfterStop) {
      lines.push(
        to === null
          ? `  reset workspace ${ws.path}: discard every changed path and commit since its base, read once the run has stopped`
          : `  reset workspace ${to}${then}discard every changed path and commit made since, read once the run has stopped`,
      );
    } else if (ws.reset !== null) {
      const k = ws.reset.discarded.length;
      const n = ws.reset.commits.length;
      // `--from-main`'s tip, or restart's: the reset that makes it the base.
      const fromMain = ws.resetTo?.asBase === true ? (plan.fromMain ?? plan.restart?.base ?? null) : null;
      lines.push(
        !git
          ? `  reset workspace ${ws.path}: remove ${k} path(s):`
          : fromMain !== null
            ? `  reset workspace ${ws.path} to ${fromMain.commit} — the tip of ${clean(fromMain.startPoint)} now, ` +
              `${fromMain.source === "origin" ? "fetched from" : "read in"} ${clean(fromMain.from)} — ` +
              `and make it the workspace's base in place of ${fromMain.previousBase.slice(0, 12)}: ` +
              `discard ${k} changed path(s) and ${n} commit(s) ${clean(fromMain.startPoint)} does not contain:`
            : to !== null
            ? `  reset workspace ${to}${then}discard ${k} changed path(s) and ${n} commit(s) made since:`
            : `  reset workspace ${ws.path}: discard ${k} changed path(s) and ${n} commit(s) since ${ws.reset.detail.baseCommit ?? "its base"}:`,
      );
      for (const c of ws.reset.commits.slice(0, PLAN_COMMIT_LIMIT)) lines.push(`      commit ${c.commit.slice(0, 12)} ${clean(c.subject)}`);
      if (n > PLAN_COMMIT_LIMIT) lines.push(`      … and ${n - PLAN_COMMIT_LIMIT} more commit(s)`);
      for (const p of ws.reset.discarded) lines.push(`      ${clean(p)}`);
    }
    if (ws.remove) {
      const forget = plan.restart?.state === "missing" && plan.restart.workspace === ws.path;
      lines.push(
        forget
          ? `  forget workspace ${clean(ws.path)} (${ws.kind}): its directory is already gone`
          : `  remove workspace ${ws.path} (${ws.kind}${ws.branch === null ? "" : `, branch ${ws.branch}`})`,
      );
    }
  }
  const restart = plan.restart ?? null;
  if (restart !== null && restart.state === "absent") {
    lines.push(
      `  workspace ${clean(restart.workspace)} is not on this host; ${restart.to.stage}'s next run makes it from the tip of ${clean(restart.startPoint)} then, not from the card's old branch`,
    );
  }
  for (const r of plan.releases) lines.push(releaseLine(r));
  if (plan.move !== null) {
    lines.push(`  move the card from ${addressOf(plan.move.from, plan.move.fromTrack)} to ${addressOf(plan.move.to, plan.move.toTrack)}, idle`);
  } else if (plan.status === "idle" && card.status !== "idle") {
    lines.push(`  set the card idle in ${card.stage}`);
  } else if (plan.status === "stalled") {
    lines.push(`  mark the card stalled in ${card.stage}, needing a person`);
  } else if (plan.status === "parked") {
    lines.push(`  park the card in ${card.stage}`);
  }
  if (plan.archive) lines.push("  archive the card");
  if (plan.delete !== null) {
    const parts = ["  delete the card", ...plan.delete.dependents.map((d) => `card ${d.number} "${clean(d.title)}" no longer depends on it`)];
    lines.push(parts.join("; "));
  }
  if (plan.keeps.length > 0) lines.push(`It keeps: ${joinKeeps(plan.keeps)}.`);
  if (restart !== null) lines.push(RESTART_PULL_REQUEST_LINE);
  return lines;
}
