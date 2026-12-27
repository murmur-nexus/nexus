// Test helpers for the Transit driver: a temp project holding a capsule folder and the
// one member roster that binds it (every model stage binds a roster folder), a
// briefing template and a preset built from a short spec, and cards seeded straight into
// its board.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import type { BoardService, StoredCard } from "../../src/transit/board/index.js";
import { loadPreset, type Preset } from "../../src/transit/preset/index.js";
import { makeProject } from "./transitBoard.js";

export const AGENT_MANIFEST = `name: local/stub-agent
version: 0.1.0
inference:
  model: stub
`;

/** AGENT_MANIFEST with `lifecycle.conversation: threaded`: a run of it keeps a conversation, so it can be resumed. */
export const THREADED_AGENT_MANIFEST = AGENT_MANIFEST + "lifecycle:\n  conversation: threaded\n";

/** No `inference:` block: a capsule that runs no model. */
export const PLAIN_MANIFEST = `name: local/stub-tool
version: 0.1.0
`;

export const TEMPLATE = `Your card:
{{card}}

Intent: {{stage_intent}}

Workspace: {{workspace}}

Notes from other stages:
{{notes}}
`;

export interface StageSpec {
  name: string;
  /**
   * Default "manifest": the one member roster `rosters/capsule`, whose member `lead` is the
   * project's `capsule/` folder. "plain-manifest": `rosters/plain`, whose member is
   * `capsule-plain/`. `{ capsule, version }`: a one member roster of that installed capsule, at
   * `rosters/installed-<n>`. `{ path }` is relative to the preset file (the panel roster is
   * written beside it). `null` is a stage where nothing runs.
   */
  roster?: "manifest" | "plain-manifest" | { path: string } | { capsule: string; version: string } | null;
  /** `true`: apply and reverse are both `true`. */
  script?: boolean | { apply: string; reverse?: string; timeoutSecs?: number };
  /** Deliverable kinds the stage produces; a post-condition's kind must be one. */
  produces?: string[];
  /** Deliverable kinds a card must hold to enter. */
  requires?: string[];
  /** `card_fields` that must have a value for a card to enter. */
  requiresFields?: string[];
  /** Written verbatim, as preset YAML: `{ deliverable_kind, non_empty?, sections? }`. */
  postConditions?: Record<string, unknown>[];
  reverseUnattended?: boolean;
  advanceOn?: "executor_success" | "external_confirmation" | "manual";
  confirmedBy?: string;
  confirmationTimeout?: string;
  /** Written as the stage's `confirm_check`: `command`, then `every`, `timeout_secs` and `on_failure` (verbatim) when given. */
  confirmCheck?: { command: string; every?: string; timeoutSecs?: number; onFailure?: Record<string, unknown> };
  /** Written verbatim as the stage's `unblock`. */
  unblock?: Record<string, unknown>;
  /** Written verbatim as the stage's `concurrency`. */
  concurrency?: number | "unlimited" | null;
  timeoutSecs?: number;
  /** Relative to the preset file, which is <project>/.nexus/transit/preset.yaml; default ../../templates/brief.md. */
  template?: string;
  preflight?: string[];
  /**
   * The stage's own provider: `tmpdir` is a tmpdir provider under `RunProject.workspaceRoot`,
   * the board's own root (so the board's provider key and directories); `own-tmpdir` is a tmpdir
   * provider under `RunProject.otherWorkspaceRoot`, a provider of the stage's own (another key,
   * other directories); `none` is no workspace.
   */
  workspace?: "tmpdir" | "own-tmpdir" | "none";
  newCardPosition?: "top" | "bottom";
  tracks?: boolean;
  maxVisits?: number;
  stageSlots?: number;
  epicSlots?: number;
  depsMustReachTerminal?: boolean;
  /** The stage's own tmpdir provider's budget; implies `workspace: "tmpdir"`. */
  budget?: number;
  /** Written as `release_workspace`. */
  releaseWorkspace?: boolean | { keep_branch: string };
  /** Written as `touches_from`: a deliverable kind the stage produces. */
  touchesFrom?: string;
  /** Written as `rebase_on_start`. */
  rebaseOnStart?: boolean;
  /** Written as `remove_build_output`. */
  removeBuildOutput?: boolean;
  /** Written as `measure_effect`. */
  measureEffect?: boolean;
}

export interface RunProjectSpec {
  stages: StageSpec[];
  maxConcurrentCapsules?: number;
  /** The board's provider; default tmpdir under a temp root outside the project. */
  workspace?: "tmpdir" | "none";
  /** The board's tmpdir provider's budget. */
  workspaceBudget?: number;
  template?: string;
  /** Names of the preset's `deliverable_kinds`. */
  deliverableKinds?: string[];
  /** The preset's `uncommitted_deliverables`, written right after `deliverable_kinds`. */
  uncommittedDeliverables?: { kind: string; reason: string }[];
  /** Written as the preset's `domain_events`. */
  domainEvents?: { needsHuman: string[] };
  /** Names of the preset's `card_fields`, each of type text. */
  cardFields?: string[];
  /** The board's provider is git-clone of `repo` into `base` (both absolute), budgeted by `workspaceBudget`; overrides `workspace`. */
  gitClone?: { repo: string; base: string; config?: Record<string, unknown> };
  /** The text written to `capsule/murmur.yaml`; default AGENT_MANIFEST. */
  manifest?: string;
  /** Written as the preset's `touch_lock`. */
  touchLock?: { from: string; until?: string };
  /** Written as the preset's `queue_order`. */
  queueOrder?: "furthest" | "longest_chain";
  /** Written as the preset's `parent_reset`. */
  parentReset?: { max_resets?: number };
  /** Written verbatim as the preset's `effect:`. */
  effect?: Record<string, unknown>;
}

export interface RunProject {
  dir: string;
  presetFile: string;
  /** `capsule/murmur.yaml`: the manifest of the default roster's one member. */
  manifest: string;
  /** `capsule-plain/murmur.yaml`. */
  plainManifest: string;
  /** `rosters/capsule`: the default roster's folder. */
  roster: string;
  /** The tmpdir provider's root. */
  workspaceRoot: string;
  /**
   * The root of the tmpdir provider a stage with `workspace: "own-tmpdir"` works in: a sibling of
   * `workspaceRoot`, made only when some stage selects it. Remove it where `workspaceRoot` is removed.
   */
  otherWorkspaceRoot: string;
}

/** A panel roster with two members, `lead` the entry, at `<dir>/rosters/panel`. */
export function writePanelRoster(dir: string): string {
  const rosterDir = path.join(dir, "rosters", "panel");
  fs.mkdirSync(rosterDir, { recursive: true });
  fs.writeFileSync(
    path.join(rosterDir, "roster.yaml"),
    "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n  - name: worker\n    capsule: local/demo-worker\n    version: 0.1.0\n",
  );
  return rosterDir;
}

function stageYaml(stage: StageSpec, workspaceRoot: string, otherWorkspaceRoot: string): Record<string, unknown> {
  const out: Record<string, unknown> = { name: stage.name };
  if (stage.tracks) {
    out.mode = "branch";
    out.default_track = "a";
    out.tracks = [
      { name: "a", executor: { type: "roster", roster: { path: "../../rosters/capsule" }, template: "../../templates/brief.md", stage_intent: "a" } },
      { name: "b", executor: { type: "roster", roster: { path: "../../rosters/capsule" }, template: "../../templates/brief.md", stage_intent: "b" } },
    ];
  } else if (stage.script) {
    const script = stage.script === true ? { apply: "true" } : stage.script;
    out.executor = {
      type: "script",
      apply: script.apply,
      reverse: script.reverse ?? "true",
      ...(script.timeoutSecs === undefined ? {} : { timeout_secs: script.timeoutSecs }),
    };
  } else if (stage.roster === null) {
    out.executor = null;
  } else {
    const roster =
      stage.roster === undefined || stage.roster === "manifest"
        ? { path: "../../rosters/capsule" }
        : stage.roster === "plain-manifest"
          ? { path: "../../rosters/plain" }
          : "capsule" in stage.roster
            ? { path: `../../rosters/${installedRosterName(stage.roster)}` }
            : stage.roster;
    out.executor = {
      type: "roster",
      roster,
      template: stage.template ?? "../../templates/brief.md",
      stage_intent: `Do the ${stage.name} work.`,
      ...(stage.timeoutSecs === undefined ? {} : { timeout_secs: stage.timeoutSecs }),
    };
  }
  out.advance_on = stage.advanceOn ?? (stage.roster === null ? "manual" : "executor_success");
  if (stage.confirmedBy !== undefined) out.confirmed_by = stage.confirmedBy;
  if (stage.confirmationTimeout !== undefined) out.confirmation_timeout = stage.confirmationTimeout;
  if (stage.confirmCheck !== undefined) {
    out.confirm_check = {
      command: stage.confirmCheck.command,
      ...(stage.confirmCheck.every === undefined ? {} : { every: stage.confirmCheck.every }),
      ...(stage.confirmCheck.timeoutSecs === undefined ? {} : { timeout_secs: stage.confirmCheck.timeoutSecs }),
      ...(stage.confirmCheck.onFailure === undefined ? {} : { on_failure: stage.confirmCheck.onFailure }),
    };
  }
  if (stage.unblock !== undefined) out.unblock = stage.unblock;
  if (stage.concurrency !== undefined) out.concurrency = stage.concurrency;
  if (stage.preflight !== undefined) out.preflight = stage.preflight;
  if (stage.produces !== undefined) out.produces = stage.produces;
  if (stage.requires !== undefined) out.requires = stage.requires;
  if (stage.requiresFields !== undefined) out.requires_fields = stage.requiresFields;
  if (stage.postConditions !== undefined) out.post_conditions = stage.postConditions;
  if (stage.reverseUnattended !== undefined) out.reverse_unattended = stage.reverseUnattended;
  if (stage.newCardPosition !== undefined) out.new_card_position = stage.newCardPosition;
  if (stage.maxVisits !== undefined) out.max_visits = stage.maxVisits;
  if (stage.stageSlots !== undefined) out.stage_slots = stage.stageSlots;
  if (stage.epicSlots !== undefined) out.epic_slots = stage.epicSlots;
  if (stage.depsMustReachTerminal !== undefined) out.deps_must_reach_terminal = stage.depsMustReachTerminal;
  if (stage.releaseWorkspace !== undefined) out.release_workspace = stage.releaseWorkspace;
  if (stage.touchesFrom !== undefined) out.touches_from = stage.touchesFrom;
  if (stage.rebaseOnStart !== undefined) out.rebase_on_start = stage.rebaseOnStart;
  if (stage.removeBuildOutput !== undefined) out.remove_build_output = stage.removeBuildOutput;
  if (stage.measureEffect !== undefined) out.measure_effect = stage.measureEffect;
  if (stage.budget !== undefined) {
    out.workspace_provider = { type: "tmpdir", budget: stage.budget, config: { root: workspaceRoot } };
  } else if (stage.workspace !== undefined) {
    out.workspace_provider =
      stage.workspace === "none"
        ? { type: "none" }
        : { type: "tmpdir", config: { root: stage.workspace === "own-tmpdir" ? otherWorkspaceRoot : workspaceRoot } };
  }
  return out;
}

/** The text of a roster.yaml with one `source:` member, `name`, the entry. */
export function sourceRosterYaml(source: string, name = "lead", extra = ""): string {
  return `roster_version: 1\nmembers:\n  - name: ${name}\n    source: ${source}\n    entry: true\n${extra}`;
}

/**
 * A capsule folder at `<dir>/<folder>` holding `manifestText` as murmur.yaml and an empty
 * murmur.lock, and the one member roster at `<dir>/rosters/<roster>` that binds it. Returns the
 * manifest and the roster folder.
 */
export function writeSourceRoster(dir: string, folder: string, roster: string, manifestText: string, member = "lead"): { manifest: string; roster: string } {
  const capsuleDir = path.join(dir, folder);
  fs.mkdirSync(capsuleDir, { recursive: true });
  const manifest = path.join(capsuleDir, "murmur.yaml");
  fs.writeFileSync(manifest, manifestText);
  fs.writeFileSync(path.join(capsuleDir, "murmur.lock"), "");
  const rosterDir = path.join(dir, "rosters", roster);
  fs.mkdirSync(rosterDir, { recursive: true });
  fs.writeFileSync(path.join(rosterDir, "roster.yaml"), sourceRosterYaml(path.relative(rosterDir, capsuleDir), member));
  return { manifest, roster: rosterDir };
}

/** The folder name under `rosters/` of the one member roster of an installed capsule. */
function installedRosterName(installed: { capsule: string; version: string }): string {
  return `installed-${installed.capsule.replace(/[^a-z0-9]+/g, "-")}-${installed.version.replace(/[^a-z0-9]+/g, "-")}`;
}

export function makeRunProject(spec: RunProjectSpec): RunProject {
  const dir = makeProject("transit-run");
  const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-run-ws-")));
  const { manifest, roster } = writeSourceRoster(dir, "capsule", "capsule", spec.manifest ?? AGENT_MANIFEST);
  const plainManifest = writeSourceRoster(dir, "capsule-plain", "plain", PLAIN_MANIFEST).manifest;
  for (const s of spec.stages) {
    if (typeof s.roster !== "object" || s.roster === null || !("capsule" in s.roster)) continue;
    const rosterDir = path.join(dir, "rosters", installedRosterName(s.roster));
    fs.mkdirSync(rosterDir, { recursive: true });
    fs.writeFileSync(
      path.join(rosterDir, "roster.yaml"),
      `roster_version: 1\nmembers:\n  - name: lead\n    capsule: ${s.roster.capsule}\n    version: ${JSON.stringify(s.roster.version)}\n    entry: true\n`,
    );
  }
  fs.mkdirSync(path.join(dir, "templates"), { recursive: true });
  fs.writeFileSync(path.join(dir, "templates", "brief.md"), spec.template ?? TEMPLATE);
  if (spec.stages.some((s) => typeof s.roster === "object" && s.roster !== null && "path" in s.roster)) writePanelRoster(dir);

  const preset: Record<string, unknown> = { version: 2, name: "Run test", mode: "transit" };
  if (spec.maxConcurrentCapsules !== undefined) preset.max_concurrent_capsules = spec.maxConcurrentCapsules;
  if (spec.deliverableKinds !== undefined) preset.deliverable_kinds = spec.deliverableKinds.map((name) => ({ name }));
  if (spec.uncommittedDeliverables !== undefined) preset.uncommitted_deliverables = spec.uncommittedDeliverables;
  if (spec.domainEvents !== undefined) preset.domain_events = { needs_human: spec.domainEvents.needsHuman };
  if (spec.cardFields !== undefined) preset.card_fields = spec.cardFields.map((name) => ({ name, type: "text" }));
  if (spec.touchLock !== undefined) preset.touch_lock = spec.touchLock;
  if (spec.queueOrder !== undefined) preset.queue_order = spec.queueOrder;
  if (spec.parentReset !== undefined) preset.parent_reset = spec.parentReset;
  if (spec.effect !== undefined) preset.effect = spec.effect;
  const budget = spec.workspaceBudget === undefined ? {} : { budget: spec.workspaceBudget };
  preset.workspace_provider =
    spec.gitClone !== undefined
      ? { type: "git-clone", ...budget, config: { repo: spec.gitClone.repo, base: spec.gitClone.base, ...spec.gitClone.config } }
      : (spec.workspace ?? "tmpdir") === "none"
        ? { type: "none" }
        : { type: "tmpdir", ...budget, config: { root: workspaceRoot } };
  const otherWorkspaceRoot = `${workspaceRoot}-other`;
  if (spec.stages.some((s) => s.workspace === "own-tmpdir")) fs.mkdirSync(otherWorkspaceRoot, { recursive: true });
  preset.stages = spec.stages.map((s) => stageYaml(s, workspaceRoot, otherWorkspaceRoot));
  const presetFile = path.join(dir, ".nexus", "transit", "preset.yaml");
  fs.mkdirSync(path.dirname(presetFile), { recursive: true });
  fs.writeFileSync(presetFile, stringify(preset));
  return { dir, presetFile, manifest, plainManifest, roster, workspaceRoot, otherWorkspaceRoot };
}

/** Admits every roster and installed capsule without running mur. */
export async function loadTestPreset(file: string): Promise<Preset> {
  return (await loadPreset(file)).preset;
}

export interface SeedCard {
  title: string;
  stage: string;
  epic?: string;
  /** Indexes of earlier cards in the same list. */
  dependsOn?: number[];
}

/** Creates cards in order; positions follow creation order within a stage. */
export async function seedCards(board: BoardService, cards: SeedCard[]): Promise<StoredCard[]> {
  return board.write((tx) => {
    const made: StoredCard[] = [];
    for (const c of cards) {
      made.push(
        tx.createCard({
          title: c.title,
          stage: c.stage,
          ...(c.epic === undefined ? {} : { epic: c.epic }),
          ...(c.dependsOn === undefined ? {} : { dependsOn: c.dependsOn.map((i) => made[i].cardId) }),
        }),
      );
    }
    return made;
  });
}

/** A daemon id distinct per `n`. */
export function dmn(n: number): string {
  return `dmn_${n.toString(16).padStart(32, "0")}`;
}

export interface TracksProjectSpec {
  /** One agent capsule per name, at `<dir>/capsule/<name>/murmur.yaml`, bound by the one member roster `<dir>/rosters/<name>`. */
  manifests: string[];
  /** Raw preset stages, written as given; see `rosterExec`. */
  stages: Record<string, unknown>[];
  maxConcurrentCapsules?: number;
  /** The board's provider; default tmpdir under a temp root outside the project. */
  workspace?: "tmpdir" | "none";
  /** More top-level preset keys, such as `deliverable_kinds`. */
  top?: Record<string, unknown>;
  /** Manifest text per name, instead of the default agent manifest. */
  manifestText?: Record<string, string>;
}

export interface TracksProject {
  dir: string;
  presetFile: string;
  /** Absolute manifest path per name. */
  manifests: Record<string, string>;
  /** Absolute roster folder per name. */
  rosters: Record<string, string>;
  workspaceRoot: string;
}

/** A roster executor for the roster of `manifest` (a name given to makeTracksProject), as preset YAML. */
export function rosterExec(manifest: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "roster",
    roster: { path: `../../rosters/${manifest}` },
    template: "../../templates/brief.md",
    stage_intent: `Do the ${manifest} work.`,
    ...extra,
  };
}

/** A temp project whose preset stages are written verbatim, for tracks, exits and caps. */
export function makeTracksProject(spec: TracksProjectSpec): TracksProject {
  const dir = makeProject("transit-tracks");
  const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-transit-run-ws-")));
  const manifests: Record<string, string> = {};
  const rosters: Record<string, string> = {};
  for (const name of spec.manifests) {
    const text = spec.manifestText?.[name] ?? `name: local/${name}\nversion: 0.1.0\ninference:\n  model: stub\n`;
    ({ manifest: manifests[name], roster: rosters[name] } = writeSourceRoster(dir, path.join("capsule", name), name, text));
  }
  fs.mkdirSync(path.join(dir, "templates"), { recursive: true });
  fs.writeFileSync(path.join(dir, "templates", "brief.md"), TEMPLATE);
  const preset: Record<string, unknown> = { version: 2, name: "Tracks test", mode: "transit" };
  if (spec.maxConcurrentCapsules !== undefined) preset.max_concurrent_capsules = spec.maxConcurrentCapsules;
  Object.assign(preset, spec.top ?? {});
  preset.workspace_provider = (spec.workspace ?? "tmpdir") === "none" ? { type: "none" } : { type: "tmpdir", config: { root: workspaceRoot } };
  preset.stages = spec.stages;
  const presetFile = path.join(dir, ".nexus", "transit", "preset.yaml");
  fs.mkdirSync(path.dirname(presetFile), { recursive: true });
  fs.writeFileSync(presetFile, stringify(preset));
  return { dir, presetFile, manifests, rosters, workspaceRoot };
}

/** A card at Build, whose `apply` script one tick has dispatched for real (`/bin/sh`), and the engine that holds it. */
export async function dispatchedScript(apply: string, opts: { title?: string } = {}) {
  const { openBoard } = await import("../../src/transit/board/index.js");
  const { createTickEngine } = await import("../../src/transit/run/index.js");
  const { fakeLauncher } = await import("./fakeLauncher.js");
  const { NO_REPORT_STORE, PASSING_PREFLIGHT } = await import("./reportStore.js");
  const project = makeRunProject({ stages: [{ name: "Build", script: { apply } }, { name: "Done", roster: null }] });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const [card] = await seedCards(board, [{ title: opts.title ?? "Script card", stage: "Build" }]);
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher: fakeLauncher(),
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const dispatched = (await engine.tick()).entries.find((e) => e.kind === "dispatched");
  if (dispatched?.kind !== "dispatched" || dispatched.output === null) throw new Error("the script was not dispatched");
  return { project, board, preset, card, engine, scriptId: dispatched.runId, output: dispatched.output, workspace: dispatched.workspace };
}
