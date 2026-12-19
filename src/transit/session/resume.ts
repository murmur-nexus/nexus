import fs from "node:fs";

import type { ResumeOptions } from "../../App.js";
import { attachTarget, capsuleReachable, hasDoor } from "../../capsuleRegistry.js";
import type { AttachTarget, CapsuleRecord } from "../../capsuleRegistry.js";
import { resolveResume } from "../../resumeResolution.js";
import type { ResolveResumeArgs, ResumeOutcome } from "../../resumeResolution.js";
import type { Card, Report } from "../board/index.js";
import { manifestConversation, parseAddress, type Executor, type Preset } from "../preset/index.js";
import { transitContextId } from "../run/contextId.js";
import type { InferenceOverride } from "../../manifestOverlay.js";
import { prepareInferenceManifest, type PreparedInferenceManifest } from "../run/modelManifest.js";
import { pickRun, type CardRun } from "./cardRun.js";

// `nexus transit resume`: the card's stopped single-capsule session, resolved through
// nexus's own resume (`resolveResume`, what `nexus --resume <ses_…>` calls) into exactly
// what src/index.ts hands the App after it. A conversation only: nothing
// here writes to the board.

/** What `new App(tui, { config, manifestPath, workdir, resume, attach, conversationOnly })` takes. */
interface CardResumeTarget {
  manifestPath: string;
  workdir: string;
  resume: ResumeOptions;
  /** Set when the session's capsule is still serving and answers: reattach rather than relaunch. */
  attach?: AttachTarget;
  /**
   * Always: the chat relaunches the capsule for the conversation alone, so it answers every
   * message and stops when the chat is left (`AppOptions.conversationOnly`).
   */
  conversationOnly: true;
}

/**
 * Why a card's run cannot be resumed. `line` is the full sentence `nexus transit resume`
 * prints; `why` is a short reason with no card number, for surfaces that name the card
 * themselves; `retry` says whether a retry of the stage is the way on.
 */
interface CardResumeRefusal {
  kind: "refused";
  line: string;
  why: string;
  retry: boolean;
}

export type CardResumeOutcome = { kind: "ready"; target: CardResumeTarget } | CardResumeRefusal;

/** `checkCardResume`'s answer: everything decidable from the board and the manifest, before mur is asked. */
type CardResumeCheck =
  | { kind: "resumable"; run: CardRun; sessionId: string; manifestPath: string; workdir: string }
  | CardResumeRefusal;

interface CardResumeInput {
  preset: Preset;
  /** `board.info().boardId`: with the card id and address, it names the card's own conversation. */
  boardId: string;
  card: Card;
  /** `cardRuns(board, card)`. */
  runs: readonly CardRun[];
  /** `--track`: which run, when the card has several. */
  track?: string;
  /** Where a run with no recorded workspace ran. */
  projectDir: string;
}

interface CardResumeDeps {
  resolveResume?: (args: ResolveResumeArgs) => Promise<ResumeOutcome>;
  capsuleReachable?: (record: CapsuleRecord) => Promise<boolean>;
  /** Default `prepareInferenceManifest`: the manifest copy a run whose preset set its model, effort or thinking relaunches with. */
  prepareInferenceManifest?: (manifestPath: string, override: InferenceOverride) => PreparedInferenceManifest;
}

/**
 * The inference settings a run's preset set, as its start event recorded them: each value
 * whose source is `preset`, else null. A `thinking` other than `enabled` or `disabled` is null.
 */
export function presetOverrideOf(run: Pick<CardRun, "model" | "modelFrom" | "effort" | "effortFrom" | "thinking" | "thinkingFrom">): InferenceOverride {
  const thinking = run.thinkingFrom === "preset" && (run.thinking === "enabled" || run.thinking === "disabled") ? run.thinking : null;
  return {
    model: run.modelFrom === "preset" ? run.model : null,
    effort: run.effortFrom === "preset" ? run.effort : null,
    thinking,
  };
}

/** `model haiku, effort low`: the set values of `override`, in the order model, effort, thinking. */
function overrideWords(override: InferenceOverride): string {
  return (["model", "effort", "thinking"] as const)
    .filter((key) => override[key] !== null)
    .map((key) => `${key} ${override[key]}`)
    .join(", ");
}

const refused = (line: string, why: string, retry: boolean): CardResumeRefusal => ({ kind: "refused", line, why, retry });

/** The executor the preset runs at `address`, or null when it names no stage or track of it. */
function executorAt(preset: Preset, address: string): Executor | null {
  const { stage: stageName, track } = parseAddress(address);
  const stage = preset.stages.find((s) => s.name === stageName);
  if (stage === undefined) return null;
  if (stage.work.kind === "single") return track === null ? stage.work.executor : null;
  if (stage.work.kind === "tracks") return stage.work.tracks.find((t) => t.name === track)?.executor ?? null;
  return null;
}

/**
 * Whether `input.card`'s stopped run can be resumed, as far as the board and the stage's
 * manifest say: synchronous, and never runs mur. A manifest that cannot be read or whose
 * `lifecycle.conversation` is not understood does not refuse here; the lookup decides.
 */
export function checkCardResume(
  input: CardResumeInput,
  deps: { readManifest?: (file: string) => string } = {},
): CardResumeCheck {
  const { card, preset } = input;
  const n = card.number;

  if (card.running) return refused(`card ${n} is still running; nexus transit attach ${n} watches it`, "its run is still going", false);
  // An idle card may be claimed by the next tick, and a relaunched capsule would share
  // its workspace with that fresh run.
  if (card.status === "idle") {
    return refused(
      `card ${n} is idle in ${card.stage}, and the next tick may run it; resume a card once its run has stopped`,
      "it is idle, and the next tick may run it",
      false,
    );
  }

  const stopped = input.runs.filter((r) => !r.live && r.id !== null);
  if (stopped.length === 0) {
    return refused(
      `card ${n} has no session to resume at ${card.stage}: no run of it there has started`,
      `no run of it at ${card.stage} has started`,
      false,
    );
  }
  const picked = pickRun(stopped, card, input.track, "stopped");
  if ("refused" in picked) return refused(picked.refused, `it has no single stopped run at ${card.stage} to resume`, false);
  const { run } = picked;
  const id = run.id!;

  if (id.kind === "script") {
    return refused(
      `card ${n}'s run at ${run.address} was a script (${id.scriptId}): a script is not resumed; nexus transit retry ${n} runs it again`,
      "its run was a script, which is not resumed",
      true,
    );
  }
  if (id.kind === "formation") {
    return refused(
      `card ${n} ran as team ${id.formationId} at ${run.address}, and mur cannot relaunch a team under a session ` +
        "(mur run --roster refuses --resume), so there is no session to resume",
      "it ran as a team, which mur cannot relaunch under a session",
      false,
    );
  }
  const { sessionId } = id;

  // A run under any other context ran under the one every card at the address once
  // shared: its conversation holds other cards' turns, and under process transport its
  // harness session may be another card's, in another workspace (E-RUN-036).
  const own = transitContextId(input.boardId, card.cardId, run.address);
  if (run.contextId !== null && run.contextId !== own) {
    return refused(
      `card ${n}'s session ${sessionId} ran under conversation ${run.contextId}, which every card at ${run.address} shared, ` +
        `not under card ${n}'s own conversation ${own}; nexus transit retry ${n} reruns the stage instead`,
      `its session ran under the conversation every card at ${run.address} shared`,
      true,
    );
  }

  const executor = executorAt(preset, run.address);
  if (executor === null || executor.type !== "roster" || executor.roster.kind !== "manifest") {
    return refused(
      `${run.address} is not run by a single manifest in ${preset.file}, so there is nothing for nexus to relaunch`,
      `${run.address} is not run by a single manifest`,
      false,
    );
  }
  const manifestPath = executor.roster.manifest;

  // A stateless capsule's tasks append to no conversation (murmur's default when the
  // manifest sets none), so nothing can continue its run.
  if (readConversation(manifestPath, deps.readManifest) === "stateless") {
    return refused(
      `card ${n} cannot be resumed at ${run.address}: its capsule keeps no conversation ` +
        `(${manifestPath} does not set lifecycle.conversation: threaded); nexus transit retry ${n} runs the stage again`,
      "this stage's capsule keeps no conversation",
      true,
    );
  }

  if (run.workspace !== null && !fs.existsSync(run.workspace)) {
    return refused(`card ${n}'s workspace ${run.workspace} is gone`, `its workspace ${run.workspace} is gone`, false);
  }

  return { kind: "resumable", run, sessionId, manifestPath, workdir: run.workspace ?? input.projectDir };
}

/** The manifest's `lifecycle.conversation`; `unknown` when it cannot be read. */
function readConversation(manifestPath: string, read?: (file: string) => string): "threaded" | "stateless" | "unknown" {
  let text: string;
  try {
    text = (read ?? ((file: string) => fs.readFileSync(file, "utf8")))(manifestPath);
  } catch {
    return "unknown";
  }
  return manifestConversation(text);
}

/**
 * Whether `show` hints `nexus transit resume` for `run`: a stopped session of a card
 * `checkCardResume` would resume at that run's address, which no `success` report
 * concluded (a stage's old run after a move back). False without a preset.
 */
export function offersResume(args: {
  preset: Preset | null;
  boardId: string;
  card: Card;
  runs: readonly CardRun[];
  run: CardRun;
  projectDir: string;
  reports: readonly Report[];
}): boolean {
  const { preset, run } = args;
  if (preset === null || run.live || run.id === null || run.id.kind !== "session") return false;
  const sessionId = run.id.sessionId;
  if (args.reports.some((r) => r.sessionId === sessionId && r.outcome === "success")) return false;
  const checked = checkCardResume({
    preset,
    boardId: args.boardId,
    card: args.card,
    runs: args.runs,
    projectDir: args.projectDir,
    track: run.address,
  });
  return checked.kind === "resumable" && checked.run.address === run.address;
}

/**
 * What `nexus transit resume` opens for `input.card`, or the refusal that
 * says why it cannot. `checkCardResume` decides first; only then is mur asked. Rejects only
 * as `resolveResume` does for an unexpected error.
 */
export async function resolveCardResume(input: CardResumeInput, deps: CardResumeDeps = {}): Promise<CardResumeOutcome> {
  const checked = checkCardResume(input);
  if (checked.kind === "refused") return checked;
  const { run, sessionId, manifestPath, workdir } = checked;
  const n = input.card.number;

  const outcome = await (deps.resolveResume ?? resolveResume)({ continueFlag: false, resumeId: sessionId, workdir });
  if (outcome.kind === "error" && outcome.notFound !== true) return refused(outcome.message, outcome.message, false);
  if (outcome.kind !== "resume") {
    return refused(
      `card ${n} cannot be resumed at ${run.address}: nexus finds no conversation for session ${sessionId} under ${workdir}; ` +
        `nexus transit retry ${n} runs the stage again`,
      "nexus finds no conversation for its session",
      true,
    );
  }

  const { session } = outcome;
  const reachable = deps.capsuleReachable ?? capsuleReachable;
  // The record itself goes to `capsuleReachable`, and `attachTarget` carries its door token on.
  // A running capsule with no door is never dialled: it is not reachable, as one that does not answer.
  const { running } = session;
  const attach = running && hasDoor(running) && (await reachable(running)) ? attachTarget(running) : undefined;

  // A run whose preset set its model, effort or thinking continues on them: the same copy the engine launched.
  let launchManifest = manifestPath;
  const override = presetOverrideOf(run);
  if (override.model !== null || override.effort !== null || override.thinking !== null) {
    const prepared = (deps.prepareInferenceManifest ?? prepareInferenceManifest)(manifestPath, override);
    if (!prepared.ok) {
      const settings = overrideWords(override);
      return refused(
        `card ${n} cannot be resumed at ${run.address}: the manifest with the inference settings its run used (${settings}) could not be prepared: ${prepared.reason}`,
        `the manifest with the inference settings its run used (${settings}) could not be prepared`,
        false,
      );
    }
    launchManifest = prepared.manifestPath;
  }

  return {
    kind: "ready",
    target: {
      manifestPath: launchManifest,
      workdir,
      resume: { sessionId: session.sessionId, contextId: session.contextId, conversation: outcome.conversation },
      ...(attach === undefined ? {} : { attach }),
      conversationOnly: true,
    },
  };
}
