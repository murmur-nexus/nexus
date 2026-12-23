// The verbs on a `local` target: a board under `<boards_dir>/<board>/`, built from a package in
// the target's preset library or a packed preset in its user's mur store, driven by a daemon
// in a systemd user unit of its own (./ownUnit.ts), or a detached one, and described by the
// record `.nexus/transit/board/target.json`. Board writes go through the board service: the
// cap's event in the engine, and here
// the existing `resolve`, `stop`, `archive`, `mv` and `retry` verbs and the board log entry.
// `set` installs the board's own package again with the named values changed, then goes the
// way of a repeat provision; `mv` and `retry` are the board's own commands. Nothing here
// prints, stores or logs a `--set` value, nor a value of the environment the preset's
// `start_command` builds (only its names). With `--repo`, the board folder is a `git clone`
// of the project (./project.ts), and git never runs inside an existing folder except to
// read its origin with `git config --file`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { buildInfo } from "../../buildInfo.js";
import { openBoard, type BoardService } from "../board/index.js";
import { boardPaths } from "../board/paths.js";
import { toolKeyPath } from "../boardTool/serve.js";
import { commandHistory, openExistingBoard, parseCardRef, type InterventionSlot, type TransitCliIo } from "../command.js";
import { shellQuote } from "../host/shell.js";
import { errorDocument, type RefusalSlot, type TransitErrorCode } from "../json.js";
import { redactUrl } from "../workspace/git.js";
const DAEMON_LOG_FILE = "daemon.log";
import { defaultToolPort } from "../operator/render.js";
import { loadPreset, PresetLoadError, type Preset } from "../preset/index.js";
import { INSTALL_RECORD, readInstallRecord, readMatchingMachineRecord } from "../presetPackage/files.js";
import { readPackageSource } from "../presetPackage/readSource.js";
import { requirementProblems } from "../presetPackage/requires.js";
import { defaultPresetLibrary } from "../presetPackage/source.js";
import { valueText, type ParameterValue } from "../presetPackage/values.js";
import { packageTitle } from "../presetPackage/version.js";
import { DID_NOT_START, installedCredentials, installPresetPackage, spawnInstallCommand, type PresetInstallArtifact, type PresetInstallCredential, type PresetInstallOutcome } from "../presetPackage/command.js";
import { boundCapsules } from "../readiness/index.js";
import { CAPPED_EVENT, CapFileError, capAmount, readBoardCap, writeBoardCap, type BoardCap, type CapLimit } from "../run/cap.js";
import { daemonArgv } from "../run/daemonStart.js";
import { presetDigest } from "../run/presetReload.js";
import { loadStatus, statusJson } from "../statusView.js";
import { boardRunsCost } from "../trace/boardCost.js";
import { TRANSIT_USAGE_HINT } from "../usage.js";
import type { LocalTarget } from "./config.js";
import { controlGroupOf, DAEMON_EXITED_CODE, daemonGroupOf, SHARED_GROUP_CODE, sharedGroupHandOver } from "./daemonGroup.js";
import {
  TARGET_DOCUMENT_SCHEMA,
  type HandOverItem,
  type TargetCapJson,
  type TargetCardJson,
  type TargetDaemonGroup,
  type TargetDocument,
  type TargetHostCheck,
  type TargetLastProvision,
  type TargetParameter,
  type RetriedStep,
  type TargetReadiness,
  type TargetResult,
  type TargetSpendJson,
  type TargetStageJson,
  type TargetVerb,
} from "./document.js";
import { daemonEnviron, hostCheckChange, hostCheckHandOver, hostCheckLogOf, hostCheckNotRun, hostCheckRedactor, runHostCheck, type HostCheckEnvSource } from "./hostCheck.js";
import { capturedIo, lastLine, resolveTargetIo, sleep, TextSink, type ResolvedTargetIo } from "./io.js";
import { operatorJson, provisionOperator, resolveOperatorIo, stopOperator, type TargetOperatorIo } from "./operator.js";
import { readinessCheckFor, targetReadiness } from "./readinessChecks.js";
import { NO_OWN_UNIT_CODE, noOwnUnitHandOver, ownUnitService, type UnitStart } from "./ownUnit.js";
import { cloneRepo, folderProject, parseRepo, projectKey, type FolderProject, type ParsedRepo } from "./project.js";
import { readTargetRecord, TargetRecordError, valueDigests, writeTargetRecord, type TargetRecord } from "./record.js";
import { retryInstalls, unfinishedInstallsOf, type InstallRetry, type UnfinishedInstall } from "./retry.js";
import type { TargetRequest } from "./request.js";
import { missingScopes, neededScopes, scopeHandOver, SCOPES_UNREADABLE } from "./scopes.js";
import { runStartCommand } from "./startCommand.js";
import { carriedItems, isSettingItem, settingHandOver, stillOpen } from "./steer.js";

/** The board log entry teardown writes. */
export const TEARDOWN_LOG_ENTRY = "torn down by nexus transit target teardown";

/** What the board log entry of a `set` ends with, after what it changed. */
const SET_LOG_SUFFIX = "with nexus transit target set";

function refused(code: TransitErrorCode, message: string): TargetResult {
  return { code: 1, document: errorDocument(code, message) };
}

function hostOf(io: TransitCliIo): string {
  return io.hostName ?? os.hostname();
}

function clockOf(io: TransitCliIo): () => number {
  return io.clock ?? Date.now;
}

/** `<boards_dir>/<board>`. */
function boardProject(target: LocalTarget, board: string): string {
  return path.join(target.boardsDir, board);
}

class ScopeCeilingError extends Error {
  constructor(readonly outside: string[]) {
    super("scope ceiling");
  }
}

interface DocumentParts {
  verb: TargetVerb;
  target: LocalTarget;
  board: string;
  project: string;
  host: string;
  record: TargetRecord | null;
  state: TargetDocument["state"];
  changes: string[];
  /** Defaults to `[]`. */
  retried?: RetriedStep[];
  /** Defaults to null. */
  card?: TargetCardJson | null;
  daemon: TargetDocument["daemon"];
  ops: Pick<TargetOperatorIo, "alive">;
  cap: TargetCapJson;
  readiness: TargetReadiness | null;
  /** Defaults to null. */
  hostCheck?: TargetHostCheck | null;
  handOver: HandOverItem[];
  stages?: TargetStageJson[] | null;
  needsYou?: TargetDocument["needsYou"];
  spend?: TargetSpendJson | null;
  lastProvision?: TargetLastProvision | null;
  boardId?: string | null;
  preset?: TargetDocument["preset"];
  parameters?: TargetDocument["parameters"];
  /** Defaults to the record's. */
  repo?: string | null;
}

function documentOf(p: DocumentParts): TargetDocument {
  return {
    schema: TARGET_DOCUMENT_SCHEMA,
    verb: p.verb,
    target: p.target.name,
    route: "local",
    board: p.board,
    boardId: p.boardId ?? p.record?.boardId ?? null,
    project: p.project,
    repo: p.repo !== undefined ? p.repo : (p.record?.repo ?? null),
    host: p.host,
    state: p.state,
    preset: p.preset ?? (p.record === null ? null : { ...p.record.preset }),
    parameters: p.parameters ?? (p.record === null ? [] : p.record.parameters.map((x) => ({ ...x }))),
    changes: p.changes,
    retried: p.retried ?? [],
    card: p.card ?? null,
    daemon: p.daemon,
    operator: operatorJson(p.record?.operator ?? null, p.ops),
    cap: p.cap,
    readiness: p.readiness,
    hostCheck: p.hostCheck ?? null,
    handOver: p.handOver,
    stages: p.stages ?? null,
    needsYou: p.needsYou ?? null,
    spend: p.spend ?? null,
    lastProvision: p.lastProvision ?? null,
  };
}

/** The names the record keeps for the daemon `pid`, when provision started that one; else null. */
function daemonEnvOf(record: TargetRecord | null, pid: number): string[] | null {
  return record !== null && record.daemonPid === pid ? (record.daemonEnv ?? null) : null;
}

/** The document's `daemon` when none runs. */
const NO_DAEMON: TargetDocument["daemon"] = { running: false, pid: null, env: null, group: null };

/** What the line that moves a board's daemon into a unit of its own is built from. */
interface DaemonContext {
  target: LocalTarget;
  board: string;
  project: string;
  presetFile: string;
  /** The installed preset's `start_command`; null without one. */
  startCommand: string | null;
}

function daemonLogOf(project: string): string {
  return path.join(boardPaths(project).dir, DAEMON_LOG_FILE);
}

/** The group the record keeps for the daemon `pid`, when provision started that one; else null. */
function recordedGroup(record: TargetRecord | null, pid: number): string | null {
  return record !== null && record.daemonPid === pid ? (record.provisionGroup ?? null) : null;
}

/** The live daemon `pid`'s control group, shared when it is `provisionGroup`; null when it does not read. */
function groupOf(t: ResolvedTargetIo, ctx: DaemonContext, pid: number, provisionGroup: string | null): TargetDaemonGroup | null {
  return daemonGroupOf({
    procRoot: t.procRoot,
    pid,
    provisionGroup,
    commandInput: {
      pid,
      board: ctx.board,
      project: ctx.project,
      daemonArgv: daemonArgv({ projectDir: ctx.project, presetFile: presetArg(ctx.project, ctx.presetFile), logFile: daemonLogOf(ctx.project), maxCapsules: ctx.target.maxCapsules }),
      startCommand: ctx.startCommand,
      machineFileSet: t.env.NEXUS_TRANSIT_MACHINE_FILE !== undefined,
    },
  });
}

function daemonOf(t: ResolvedTargetIo, ctx: DaemonContext, record: TargetRecord | null): TargetDocument["daemon"] {
  const holder = t.driverAlive(ctx.project);
  if (holder === null) return { ...NO_DAEMON };
  return { running: true, pid: holder.pid, env: daemonEnvOf(record, holder.pid), group: groupOf(t, ctx, holder.pid, recordedGroup(record, holder.pid)) };
}

function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** The last line written to `file` after its first `from` bytes (at most its last 64 KiB), any URL password redacted; null when none. */
function appendedLine(file: string, from: number): string | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const start = Math.max(from, size - 64 * 1024);
    if (size <= start) return null;
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const line = lastLine(buf.toString("utf8"));
    return line === null ? null : redactUrl(line);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function capFileOf(project: string): BoardCap | null {
  try {
    return readBoardCap(boardPaths(project));
  } catch (err) {
    if (err instanceof CapFileError) return null;
    throw err;
  }
}

/** The cap part of a document; the board's figures only when `board` is given. */
async function capJsonOf(project: string, board: BoardService | null, tokens: number | null = null): Promise<TargetCapJson> {
  const cap = capFileOf(project);
  const out: TargetCapJson = { maxCards: cap?.maxCards ?? null, maxTokens: cap?.maxTokens ?? null, cardsStarted: null, tokensUsed: null, held: null };
  if (board === null) return out;
  const claimed = await board.listEvents({ kinds: ["card-claimed"] });
  out.cardsStarted = new Set(claimed.map((e) => e.cardId).filter((c) => c !== null)).size;
  out.held = (await board.needsHuman()).filter((i) => i.kind === CAPPED_EVENT).length;
  if (tokens !== null) out.tokensUsed = tokens;
  else if (out.maxTokens !== null) {
    const cost = await boardRunsCost(board);
    out.tokensUsed = cost.total.inputTokens + cost.total.outputTokens;
  }
  return out;
}

function presetArg(project: string, presetFile: string): string | null {
  return path.resolve(presetFile) === path.join(boardPaths(project).transitDir, "preset.yaml") ? null : presetFile;
}

/** The `--set` values as a map, with every value of `sets` replaced in `text`. */
function redact(text: string, sets: Readonly<Record<string, string>>): string {
  let out = text;
  for (const v of Object.values(sets)) if (v.length >= 3) out = out.split(v).join("<the --set value>");
  return out;
}

/** A preset install refusal, worded without any `--set` value. */
function presetRefusal(problems: readonly string[], sets: Readonly<Record<string, string>>): string {
  const lines = problems.map((p) => {
    const m = /^parameter ([a-z][a-z0-9_]*):/.exec(p);
    if (m !== null && Object.hasOwn(sets, m[1]) && p.includes("from --set")) return `parameter ${m[1]}: the value given with --set is not one it takes (the value is not shown)`;
    return redact(p, sets);
  });
  return `the preset could not be installed: ${lines.join("; ")}`;
}

/**
 * A failed artifact pin's `why`: the step, the failing command (its argv, without the `cd`),
 * and the output line that says what failed, else its exit code, else why it did not start.
 */
function installFailedWhy(a: PresetInstallArtifact): string {
  const step = `pinning the artifacts of ${a.label}: ${shellQuote(a.command ?? [])}`;
  if (a.errorLine !== null) return `${step} failed: ${a.errorLine}`;
  if (a.exit !== null) return `${step} exited ${a.exit} and printed no error line`;
  const reason = a.detail?.startsWith(DID_NOT_START) === true ? a.detail.slice(DID_NOT_START.length) : "";
  return `${step} did not start: ${reason === "" ? "no reason given" : reason}`;
}

/** A failed artifact pin's code: the one in its `error[<code>]` line, else the first its output names. */
function installCode(a: PresetInstallArtifact): string | null {
  const m = a.errorLine === null ? null : /^error\[([EW]-[A-Z]+(?:-[A-Z]+)?-\d{3})\]/.exec(a.errorLine);
  return m?.[1] ?? a.codes[0] ?? null;
}

/** The hand-over items failed and undone artifact pins give. */
function installHandOver(artifacts: readonly PresetInstallArtifact[], host: string, scopeItems: HandOverItem[], allowed: string[] | null): HandOverItem[] {
  const out: HandOverItem[] = [];
  const covered = new Set(scopeItems.map((i) => i.subject));
  for (const a of artifacts) {
    if (a.status === "failed") {
      if (a.codes.includes("E-REG-018")) {
        const fresh = a.refusedScopes.filter((s) => !covered.has(s));
        for (const s of fresh) covered.add(s);
        out.push(...scopeHandOver(fresh, allowed, host, (s) => `mur refuses artifacts from the registry scope ${s}, which its allow list does not name (${a.label})`));
        if (a.refusedScopes.length > 0) continue;
      }
      const command = a.command === null ? null : a.cwd === null ? shellQuote(a.command) : `cd ${shellQuote([a.cwd])} && ${shellQuote(a.command)}`;
      out.push({ kind: "install", code: installCode(a), subject: a.label, why: installFailedWhy(a), command, runOn: host });
    } else if (a.status === "to-do") {
      out.push({ kind: "install", code: null, subject: a.label, why: `${a.label}: ${a.detail ?? a.what}`, command: null, runOn: host });
    }
  }
  return out;
}

/** Where an install looks a credential's variable up: mur's global config under `home`, then `env`. */
function credentialLookup(io: TransitCliIo): { env: NodeJS.ProcessEnv; home: string } {
  return { env: io.presetInstall?.env ?? process.env, home: io.presetInstall?.home ?? os.homedir() };
}

/**
 * One `credential` item for each credential the preset declares that is not set, with the
 * `mur config set` line `preset install` prints for it (any `--set` value in it redacted).
 */
function credentialHandOver(credentials: readonly PresetInstallCredential[], sets: Readonly<Record<string, string>>, host: string): HandOverItem[] {
  return credentials
    .filter((c) => !c.set)
    .map((c) => ({
      kind: "credential" as const,
      code: null,
      subject: c.name,
      why: `the preset's credential ${c.name} is read from ${c.variable}, which is set neither in mur's global config nor in the environment; then run provision again`,
      command: c.command === null ? null : redact(c.command, sets),
      runOn: host,
    }));
}

/** Scope items for the installed preset: each scope it needs that mur does not allow. Also returns a failed check when mur printed no allow list. */
async function scopeItems(t: ResolvedTargetIo, project: string, needed: readonly string[], host: string): Promise<{ items: HandOverItem[]; allowed: string[] | null; unreadable: boolean }> {
  if (needed.length === 0) return { items: [], allowed: null, unreadable: false };
  const allowed = await t.allowedScopes(project);
  if (allowed === null) return { items: [], allowed: null, unreadable: true };
  if (allowed === "*") return { items: [], allowed: null, unreadable: false };
  const missing = missingScopes(needed, allowed);
  return {
    items: scopeHandOver(missing, allowed, host, (s) => `the preset's capsules need artifacts from the registry scope ${s}, which mur's allow list does not name`),
    allowed,
    unreadable: false,
  };
}

/** Readiness of the installed preset, with the scope check's failure folded in as a check. */
async function readinessOf(
  t: ResolvedTargetIo,
  target: LocalTarget,
  preset: Preset | null,
  presetFile: string,
  project: string,
  host: string,
  scopesUnreadable: boolean,
): Promise<{ readiness: TargetReadiness; handOver: HandOverItem[] }> {
  let result: { readiness: TargetReadiness; handOver: HandOverItem[] };
  if (preset === null) {
    const check = readinessCheckFor(null, "preset", `the installed preset ${presetFile} does not load`);
    result = { readiness: { checked: false, verdict: "refused", failed: [check], warnings: [], cgroup: null }, handOver: [] };
    result.handOver.push({ kind: "readiness", code: "preset", subject: null, why: check.message, command: null, runOn: host });
  } else {
    result = targetReadiness(await t.readiness(preset, { projectDir: project, host, programs: target.programs }), { host });
  }
  if (scopesUnreadable) {
    const check = readinessCheckFor(null, "scopes", SCOPES_UNREADABLE);
    result.readiness.failed.push(check);
    result.readiness.verdict = "refused";
    result.handOver.push({ kind: "readiness", code: "scopes", subject: null, why: SCOPES_UNREADABLE, command: null, runOn: host });
  }
  return result;
}

async function loadInstalled(presetFile: string): Promise<Preset | null> {
  try {
    return (await loadPreset(presetFile)).preset;
  } catch (err) {
    if (err instanceof PresetLoadError) return null;
    throw err;
  }
}

interface DaemonOutcome {
  daemon: TargetDocument["daemon"];
  startedPid: number | null;
  /** The names the start command set for the daemon started (`[]` without one); null when none was started. */
  daemonEnv: string[] | null;
  /** This process's control group, when it started a daemon and the group read; else null. */
  provisionGroup: string | null;
  /** The systemd user unit the daemon was started in; null when it was started without one, or none was started. */
  daemonUnit: string | null;
  changes: string[];
  handOver: HandOverItem[];
  /** The preset's host check as this provision ran it (or could not); null when the preset has none. */
  hostCheck: TargetHostCheck | null;
}

/** What the host check needs beside the board: the `--set` values and credential variables its words are redacted of, and the provision's clock. */
interface HostCheckContext {
  sets: Readonly<Record<string, string>>;
  /** The variables of the credentials the installed preset declares. */
  variables: readonly string[];
  clock: () => number;
}

/**
 * Starts the daemon unless a live driver holds the board, and waits for it to take the lock.
 * It is started in a systemd user unit of its own; on a Linux host where that cannot be done
 * it is started detached, and a running one is then a `no-own-unit` item, which a repeat
 * provision carries from `record` while that daemon lives.
 * When the installed preset names a `start_command`, that runs first, and the daemon is given
 * the environment it built at its `nexus transit daemon`; a start command that does not get
 * there starts nothing and becomes a `daemon` hand-over item. A started daemon that exits
 * before it takes the board, or is gone `daemonSettleMs` after it took it, is a `daemon-exited`
 * item. A live daemon that shares a systemd service's control group with the provision that
 * started it is a `shared-group` item. `record` gives a live daemon's names and group.
 *
 * When the installed preset names a `host_check`, it runs here with the board's environment:
 * a live daemon's own, else the start command's, else the target's. A live daemon is never
 * stopped for it; with none, a check that does not pass starts no daemon and becomes a
 * `host-check` item. A start command that fails leaves the check not run.
 */
async function ensureDaemon(
  t: ResolvedTargetIo,
  target: LocalTarget,
  board: string,
  project: string,
  presetFile: string,
  host: string,
  installed: Preset | null,
  record: TargetRecord | null,
  hc: HostCheckContext,
): Promise<DaemonOutcome> {
  const command = installed?.startCommand ?? null;
  const check = installed?.hostCheck ?? null;
  const ctx: DaemonContext = { target, board, project, presetFile, startCommand: command };
  const runCheck = (env: NodeJS.ProcessEnv, envSource: HostCheckEnvSource): Promise<TargetHostCheck> =>
    runHostCheck({ config: check!, projectDir: project, env, envSource, redact: hostCheckRedactor(hc.sets, hc.variables, env), clock: hc.clock });
  const live = t.driverAlive(project);
  if (live !== null) {
    // The start command never runs while a daemon lives: the check gets that daemon's environment.
    let hostCheck: TargetHostCheck | null = null;
    const changes: string[] = [];
    const handOver: HandOverItem[] = [];
    if (check !== null) {
      const own = daemonEnviron(t.procRoot, live.pid);
      hostCheck = await runCheck(own ?? t.env, own === null ? "target" : "daemon");
      changes.push(hostCheckChange(hostCheck));
      const item = hostCheckHandOver(hostCheck, { project, host, livePid: live.pid });
      if (item !== null) handOver.push(item);
    }
    const group = groupOf(t, ctx, live.pid, recordedGroup(record, live.pid));
    const shared = sharedGroupHandOver(group, live.pid, host);
    if (shared !== null) handOver.push(shared);
    const noUnit = record?.lastProvision.handOver.find((i) => i.kind === "daemon" && i.code === NO_OWN_UNIT_CODE && i.subject === String(live.pid));
    if (noUnit !== undefined) handOver.push(noUnit);
    return {
      daemon: { running: true, pid: live.pid, env: daemonEnvOf(record, live.pid), group },
      startedPid: null,
      daemonEnv: null,
      provisionGroup: null,
      daemonUnit: null,
      changes,
      handOver,
      hostCheck,
    };
  }
  const logFile = daemonLogOf(project);
  const changes: string[] = [];
  let env = t.env;
  let names: string[] = [];
  if (command !== null) {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const started = await runStartCommand({ command, projectDir: project, baseEnv: t.env, logFile, timeoutMs: t.startCommandTimeoutMs });
    if (!started.ok) {
      return {
        daemon: { ...NO_DAEMON },
        startedPid: null,
        daemonEnv: null,
        provisionGroup: null,
        daemonUnit: null,
        changes: [],
        hostCheck:
          check === null
            ? null
            : hostCheckNotRun(
                check,
                hc.clock(),
                "the board's start command did not reach the daemon, so the board's environment could not be built",
                hostCheckLogOf(project),
                hostCheckRedactor(hc.sets, hc.variables, t.env)(check.command),
              ),
        handOver: [
          {
            kind: "daemon",
            code: "start-command",
            subject: null,
            why: `the board's start command did not reach "nexus transit daemon" for this board: ${started.why}; what it said is in ${logFile}`,
            command: `cd ${shellQuote([project])} && ${command}`,
            runOn: host,
          },
        ],
      };
    }
    env = started.env;
    names = started.names;
    changes.push(`the daemon has the environment of the board's start command, which sets ${names.length === 0 ? "nothing new" : names.join(", ")}`);
  }
  let hostCheck: TargetHostCheck | null = null;
  if (check !== null) {
    hostCheck = await runCheck(env, command !== null ? "start-command" : "target");
    changes.push(hostCheckChange(hostCheck));
    const item = hostCheckHandOver(hostCheck, { project, host, livePid: null });
    if (item !== null) {
      // A host the preset says cannot do the work gets no daemon to claim cards that would stall.
      return { daemon: { ...NO_DAEMON }, startedPid: null, daemonEnv: null, provisionGroup: null, daemonUnit: null, changes, handOver: [item], hostCheck };
    }
  }
  const logFrom = fileSize(logFile);
  const start = { projectDir: project, presetFile: presetArg(project, presetFile), logFile, maxCapsules: target.maxCapsules, env };
  const inUnit: UnitStart = await t.startDaemonInUnit({ ...start, board, held: () => t.driverAlive(project) !== null });
  const daemonUnit = inUnit.kind === "started" ? ownUnitService(board) : null;
  /** Null for a daemon that had already exited when systemd was asked for its pid. */
  const pid = inUnit.kind === "started" ? inUnit.pid : await t.startDaemon(start);
  const who = pid === null ? "the daemon" : `the daemon (pid ${pid})`;
  if (inUnit.kind !== "started") changes.push(`started ${who}`);
  else if (inUnit.adopted) changes.push(`used the daemon already starting in ${daemonUnit}${pid === null ? "" : ` (pid ${pid})`}`);
  else changes.push(`started ${who} in ${daemonUnit}`);
  if (inUnit.kind === "started" && inUnit.skipped.length > 0) changes.push(`started it without ${inUnit.skipped.join(", ")}, which systemd does not take as variable names`);
  const noUnitItem = (daemonPid: number): HandOverItem[] =>
    inUnit.kind === "unavailable" ? [noOwnUnitHandOver({ reason: inUnit.reason, detail: inUnit.detail, board, pid: daemonPid, host })] : [];
  const provisionGroup = controlGroupOf(t.procRoot, "self");
  const restart = `nexus transit daemon --project ${shellQuote([project])}`;
  const exited = (what: string): DaemonOutcome => {
    const reason = appendedLine(logFile, logFrom);
    return {
      daemon: { ...NO_DAEMON },
      startedPid: pid,
      daemonEnv: names,
      provisionGroup,
      daemonUnit,
      changes,
      hostCheck,
      handOver: [
        {
          kind: "daemon",
          code: DAEMON_EXITED_CODE,
          subject: null,
          why: `${who} ${what}${reason === null ? "" : `: ${reason}`}; what it said is in ${logFile}`,
          command: restart,
          runOn: host,
        },
      ],
    };
  };
  const deadline = Date.now() + t.daemonStartWaitMs;
  let holder = t.driverAlive(project);
  while (holder === null) {
    if (pid === null || !t.pidAlive(pid)) return exited("exited before it took the board");
    if (Date.now() >= deadline) break;
    await sleep(t.pollMs);
    holder = t.driverAlive(project);
  }
  if (holder === null) {
    return {
      daemon: { ...NO_DAEMON },
      startedPid: pid,
      daemonEnv: names,
      provisionGroup,
      daemonUnit,
      changes,
      hostCheck,
      handOver: [
        {
          kind: "daemon",
          code: null,
          subject: null,
          why: `${who} did not take the board within ${Math.round(t.daemonStartWaitMs / 1000)} s; what it said is in ${logFile}`,
          command: restart,
          runOn: host,
        },
        ...noUnitItem(pid!),
      ],
    };
  }

  // Taken: look again a moment later, so a daemon that dies at once is not reported running.
  await sleep(t.daemonSettleMs);
  const again = t.driverAlive(project);
  if (again === null || again.pid !== holder.pid) return exited(`took the board and was gone ${t.daemonSettleMs / 1000} s later`);
  const group = groupOf(t, ctx, holder.pid, holder.pid === pid ? provisionGroup : null);
  const shared = sharedGroupHandOver(group, holder.pid, host);
  return {
    daemon: { running: true, pid: holder.pid, env: holder.pid === pid ? names : null, group },
    startedPid: pid,
    daemonEnv: names,
    provisionGroup,
    daemonUnit,
    changes,
    // Another provision may have won the board with a daemon that is in the unit.
    handOver: [...(shared === null ? [] : [shared]), ...(group?.unit === ownUnitService(board) ? [] : noUnitItem(holder.pid))],
    hostCheck,
  };
}

/**
 * Writes the cap a request asks for, and, where a limit was raised or removed, runs the
 * existing `resolve` on each card the cap held that now fits. Null when nothing changed.
 */
async function applyCap(
  board: BoardService,
  project: string,
  request: TargetRequest,
  io: TransitCliIo,
): Promise<string[]> {
  if (request.maxCards === undefined && request.maxTokens === undefined) return [];
  const paths = boardPaths(project);
  const old = capFileOf(project);
  const next: BoardCap = {
    maxCards: request.maxCards !== undefined ? request.maxCards : (old?.maxCards ?? null),
    maxTokens: request.maxTokens !== undefined ? request.maxTokens : (old?.maxTokens ?? null),
  };
  if (old !== null && old.maxCards === next.maxCards && old.maxTokens === next.maxTokens) return [];
  writeBoardCap(paths, next);
  const changes = [`set the board's cap: ${next.maxCards === null ? "no card limit" : `at most ${capAmount(next.maxCards, "cards")}`}, ${next.maxTokens === null ? "no token limit" : `at most ${capAmount(next.maxTokens, "tokens")}`}`];
  const raised = (limit: CapLimit): boolean => {
    const key = limit === "cards" ? "maxCards" : "maxTokens";
    return old !== null && old[key] !== null && (next[key] === null || next[key] > old[key]);
  };
  if (!raised("cards") && !raised("tokens")) return changes;

  // The cards the cap holds now, oldest number first, with the limit that held each.
  const held = (await board.needsHuman()).filter((i) => i.kind === CAPPED_EVENT);
  const capped = await board.listEvents({ kinds: [CAPPED_EVENT, "card-claimed"] });
  const limitOf = new Map<string, CapLimit>();
  const started = new Set<string>();
  const cappedEver = new Set<string>();
  for (const e of capped) {
    if (e.cardId === null) continue;
    if (e.kind === "card-claimed") started.add(e.cardId);
    else {
      cappedEver.add(e.cardId);
      const p = e.payload as { limit?: unknown } | null;
      if (p?.limit === "cards" || p?.limit === "tokens") limitOf.set(e.cardId, p.limit);
    }
  }
  const heldIds = new Set(held.map((i) => i.cardId));
  const archived = new Set((await board.listCards({ includeArchived: true })).filter((c) => c.archivedAt !== null).map((c) => c.cardId));
  // Let go by a person but not started yet: they will start, and count. An archived card never starts.
  const letGo = [...cappedEver].filter((c) => !heldIds.has(c) && !started.has(c) && !archived.has(c)).length;
  const cards = held.map((i) => i.card).sort((a, b) => a.number - b.number);
  let cardSlots = next.maxCards === null ? Infinity : next.maxCards - started.size - letGo;
  let tokensFit = true;
  if (raised("tokens") && next.maxTokens !== null) {
    const cost = await boardRunsCost(board);
    tokensFit = cost.total.inputTokens + cost.total.outputTokens < next.maxTokens;
  }
  const release: { number: number; note: string }[] = [];
  for (const card of cards) {
    const limit = limitOf.get(card.cardId);
    if (limit === "cards" && raised("cards") && cardSlots > 0) {
      cardSlots--;
      release.push({ number: card.number, note: next.maxCards === null ? "cap on cards removed" : `cap raised to ${capAmount(next.maxCards, "cards")}` });
    } else if (limit === "tokens" && raised("tokens") && tokensFit) {
      release.push({ number: card.number, note: next.maxTokens === null ? "cap on tokens removed" : `cap raised to ${capAmount(next.maxTokens, "tokens")}` });
    }
  }
  if (release.length === 0) return changes;
  const { runInterventionCommand } = await import("../intervene/commands.js");
  for (const r of release) {
    const c = capturedIo(io, project);
    const code = await runInterventionCommand("resolve", [String(r.number), "--note", r.note, "--project", project], c.io);
    if (code === 0) changes.push(`resolved card ${r.number}: ${r.note}`);
    else changes.push(`card ${r.number} was not resolved: ${lastLine(c.err.text) ?? `resolve exited ${code}`}`);
  }
  return changes;
}

function stateOf(handOver: readonly HandOverItem[]): "ready" | "needs-person" {
  return handOver.length === 0 ? "ready" : "needs-person";
}

function sameLastProvision(a: TargetLastProvision, b: TargetLastProvision): boolean {
  return JSON.stringify({ r: a.readiness, h: a.handOver }) === JSON.stringify({ r: b.readiness, h: b.handOver });
}

function operatorInput(project: string, presetFile: string, host: string, t: ResolvedTargetIo, io: TransitCliIo) {
  let real = project;
  try {
    real = fs.realpathSync(project);
  } catch {
    // not there yet
  }
  return {
    projectDir: project,
    realProjectDir: real,
    presetFile: presetArg(project, presetFile),
    boardDir: boardPaths(project).dir,
    keyFile: toolKeyPath(process.env, io.machineFile),
    toolPort: defaultToolPort(real),
    murConfigFile: t.murConfigFile,
    host,
    io,
  };
}

/** What a provision or a `set` installs: the library package or stored preset, the library, and the nexus installing it. */
function installSourceOf(target: LocalTarget, preset: NonNullable<TargetRequest["preset"]>, io: TransitCliIo): { source: string; library: string | null; nexusVersion: string } {
  return {
    source: preset.version === null ? preset.name : `${preset.name}@${preset.version}`,
    library: target.presets ?? io.presetLibrary ?? defaultPresetLibrary(),
    nexusVersion: io.nexusVersion ?? buildInfo().version,
  };
}

/**
 * Why the package asked for cannot be installed here, read before anything is made: what is
 * wrong with it, or the versions it needs and this host lacks as one problem. For a board that
 * is there already (`record`), a package that does not read, or one at another version than
 * the board's, gives none: neither says anything about the board.
 */
async function packageProblems(from: ReturnType<typeof installSourceOf>, project: string, record: TargetRecord | null): Promise<readonly string[]> {
  const read = readPackageSource(from.source, { cwd: project, library: from.library, namesOnly: true });
  if (!read.ok) return record === null ? read.problems : [];
  read.release();
  const { pkg } = read;
  if (record !== null && pkg.version !== record.preset.version) return [];
  const unmet = await requirementProblems(pkg, { nexusVersion: from.nexusVersion });
  return unmet.length === 0 ? [] : [unmet.join(" ")];
}

/**
 * A parameter as the record and the document hold it. A recorded value is shown only when
 * this provision made the clone (`cloned`): the record of a folder that was already there may
 * hold a `--set` value nobody committed.
 */
function targetParameter(p: PresetInstallOutcome["parameters"][number], cloned: boolean): TargetParameter {
  const shown = { name: p.name, source: p.source };
  if (!cloned || p.value === undefined) return shown;
  return { ...shown, value: typeof p.value === "string" ? redactUrl(p.value) : p.value };
}

/** A package installed on a board, or why it was not; a refusal wrote nothing. */
type BoardInstall = { ok: true; outcome: PresetInstallOutcome; needed: string[] } | { ok: false; refusal: TargetResult };

/**
 * Installs the package `from` into the board's folder, asking nothing: refused when
 * its capsules need a scope the target does not allow (`scope-refused`) or the install refuses
 * it (`preset`, worded without any value of `hidden`). `needed` is the scopes they need.
 */
async function installOnBoard(
  target: LocalTarget,
  name: string,
  from: ReturnType<typeof installSourceOf>,
  opts: { sets: Readonly<Record<string, string>>; hidden: Readonly<Record<string, string>>; project: string; host: string; noInstall: boolean },
  io: TransitCliIo,
): Promise<BoardInstall> {
  const credentials = credentialLookup(io);
  let needed: string[] = [];
  let outcome: PresetInstallOutcome;
  try {
    outcome = await installPresetPackage(
      {
        ...from,
        namesOnly: true,
        projectDir: opts.project,
        cwd: opts.project,
        sets: new Map(Object.entries(opts.sets)),
        credentialEnv: credentials.env,
        credentialHome: credentials.home,
        noInstall: opts.noInstall,
        ask: null,
        answers: new TextSink(),
        run: io.presetInstall?.run ?? spawnInstallCommand,
        hostName: opts.host,
        readiness: false,
        inspect: (rendered, dir) => {
          needed = neededScopes(rendered, dir);
          if (target.scopes !== null) {
            const outside = needed.filter((s) => !target.scopes!.includes(s));
            if (outside.length > 0) throw new ScopeCeilingError(outside);
          }
        },
      },
      () => undefined,
    );
  } catch (err) {
    if (err instanceof ScopeCeilingError) {
      return {
        ok: false,
        refusal: refused(
          "scope-refused",
          `the preset ${name} needs artifacts from the registry scope${err.outside.length === 1 ? "" : "s"} ${err.outside.join(", ")}, which target ${target.name} does not allow (its scopes: ${target.scopes!.join(", ") || "none"})`,
        ),
      };
    }
    throw err;
  }
  if (outcome.refused !== null) return { ok: false, refusal: refused("preset", presetRefusal(outcome.refused, opts.hidden)) };
  return { ok: true, outcome, needed };
}

/** `target provision` on a local target. */
export async function provisionLocal(target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  const t = resolveTargetIo(io);
  const ops = resolveOperatorIo(io);
  const host = hostOf(io);
  const now = clockOf(io);
  const project = boardProject(target, request.board);
  const preset = request.preset!;
  const sets = request.set ?? {};
  let record: TargetRecord | null;
  try {
    record = readTargetRecord(project);
  } catch (err) {
    if (err instanceof TargetRecordError) return refused("failed", `nexus transit target provision: ${err.message}`);
    throw err;
  }
  if (record !== null) {
    if (record.state === "archived") return refused("board-archived", `board ${request.board} was torn down; choose another id`);
    const steer = `nexus transit target set <target> --board ${request.board}`;
    const differs: string[] = [];
    if (record.preset.name !== preset.name) differs.push(`it holds the preset ${record.preset.name}, not ${preset.name}`);
    else if (preset.version !== null && preset.version !== record.preset.version) differs.push(`it holds ${record.preset.name} ${record.preset.version ?? "(no version)"}, not ${preset.version}`);
    const asked = valueDigests(sets);
    const names = [...new Set([...Object.keys(asked), ...Object.keys(record.valueDigests)])].sort().filter((n) => asked[n] !== record.valueDigests[n]);
    if (names.length > 0) differs.push(`the --set value${names.length === 1 ? "" : "s"} of ${names.join(", ")} differ${names.length === 1 ? "s" : ""} from the one${names.length === 1 ? "" : "s"} it was provisioned with`);
    if (differs.length > 0) {
      // Only settings differ: `set` changes those. The target's name and the values stay the reader's to fill in:
      // a command target's far side knows itself as `local`, and a value is never printed.
      const way = names.length > 0 && differs.length === 1 ? `to change ${names.length === 1 ? "it" : "them"}, run ${steer} ${names.map((n) => `--set ${n}=<value>`).join(" ")}, or` : "tear it down first, or";
      return refused("board-exists", `board ${request.board} exists on target ${target.name}: ${differs.join("; ")}; ${way} choose another id`);
    }
  }

  // The project: with --repo the folder must be absent, empty, or a clone of that project.
  let repo: ParsedRepo | null = null;
  let folder: FolderProject | null = null;
  if (request.repo !== undefined) {
    const home = t.env.HOME ?? os.homedir();
    const parsed = parseRepo(request.repo, home);
    if ("problem" in parsed) return refused("bad-request", `nexus transit target provision: ${parsed.problem}`);
    repo = parsed;
    folder = await folderProject(project, { env: t.env });
    const same = folder.kind === "clone" && projectKey(folder.origin, home) === projectKey(parsed.repo, home);
    const fresh = folder.kind === "absent" || folder.kind === "empty";
    if (!same && (!fresh || record !== null)) {
      const holds =
        folder.kind === "clone" ? redactUrl(folder.origin) : folder.kind === "no-origin" ? "a git clone with no origin" : "no git clone";
      return refused("other-project", `the board folder ${project} holds ${holds}, not ${request.repo}; tear the board down or choose another id`);
    }
  }

  // The package and the versions it needs, before anything is cloned, made or started.
  const from = installSourceOf(target, preset, io);
  const problems = await packageProblems(from, project, record);
  if (problems.length > 0) return refused("preset", presetRefusal(problems, sets));
  if (record !== null) {
    const again: Reprovision = { verb: "provision", changes: [], settingItems: record.lastProvision.handOver.filter(isSettingItem), fresh: new Set(), hidden: sets };
    return reprovision(target, request, io, record, project, t, ops, host, now, again);
  }

  // 1–3. The folder (a clone with --repo), the scope ceiling, the install.
  let made: boolean;
  let cloned = false;
  let restoreEmpty = false;
  if (repo !== null && folder !== null && (folder.kind === "absent" || folder.kind === "empty")) {
    const clone = await cloneRepo(repo.source, project, { env: t.env, timeoutMs: t.cloneTimeoutMs });
    if (!clone.ok) return cloneFailed(target, request, repo, project, host, clone.why, ops);
    made = true;
    cloned = true;
    restoreEmpty = folder.kind === "empty";
  } else {
    made = !fs.existsSync(project);
    fs.mkdirSync(project, { recursive: true });
  }
  const removeIfMade = () => {
    if (!made) return;
    fs.rmSync(project, { recursive: true, force: true });
    if (restoreEmpty) fs.mkdirSync(project, { recursive: true });
  };
  let done: BoardInstall;
  try {
    done = await installOnBoard(target, preset.name, from, { sets, hidden: sets, project, host, noInstall: false }, io);
  } catch (err) {
    removeIfMade();
    throw err;
  }
  if (!done.ok) {
    removeIfMade();
    return done.refusal;
  }
  const { outcome, needed } = done;
  const presetFile = outcome.presetFile!;
  const changes: string[] = [];
  if (cloned) changes.push(`cloned ${request.repo} into ${project}`);
  else if (made) changes.push(`created the board folder ${project}`);
  changes.push(`installed ${preset.name}${outcome.package!.version === null ? "" : ` ${outcome.package!.version}`} into ${boardPaths(project).transitDir}`);
  for (const a of outcome.artifacts) if (a.status === "done") changes.push(`pinned the artifacts of ${a.label} (${a.what.split(" (")[0]})`);

  // 2 (the allow list) and 3 (failed pins) as hand-over items.
  const scopes = await scopeItems(t, project, needed, host);
  const handOver: HandOverItem[] = [...scopes.items, ...installHandOver(outcome.artifacts, host, scopes.items, scopes.allowed), ...credentialHandOver(outcome.credentials, sets, host)];

  // 4–5. The board and its cap.
  let boardId: string;
  let cap: TargetCapJson;
  const board = await openBoard({ projectDir: project, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history: commandHistory("target provision", { actor: io.actor }) });
  try {
    boardId = (await board.info()).boardId;
    changes.push(`created the board ${boardId}`);
    changes.push(...(await applyCap(board, project, request, io)));
    cap = await capJsonOf(project, board);
  } finally {
    await board.close();
  }

  // 6. Readiness.
  const installed = await loadInstalled(presetFile);
  const ready = await readinessOf(t, target, installed, presetFile, project, host, scopes.unreadable);
  handOver.push(...ready.handOver);

  // 7. The daemon, after the preset's start command when it names one.
  const daemon = await ensureDaemon(t, target, request.board, project, presetFile, host, installed, null, {
    sets,
    variables: outcome.credentials.map((c) => c.variable),
    clock: now,
  });
  changes.push(...daemon.changes);
  handOver.push(...daemon.handOver);

  // 8. The operator.
  let operator: TargetRecord["operator"] = null;
  if (request.operator === true) {
    const op = await provisionOperator(null, operatorInput(project, presetFile, host, t, io), ops);
    operator = op.record;
    changes.push(...op.changes);
    handOver.push(...op.handOver);
  }

  // 9. The record.
  const at = now();
  const next: TargetRecord = {
    schema: 1,
    board: request.board,
    boardId,
    state: "provisioned",
    preset: { name: preset.name, version: outcome.package!.version },
    presetFile,
    valueDigests: valueDigests(sets),
    parameters: outcome.parameters.map((p) => targetParameter(p, cloned)),
    operator,
    daemonPid: daemon.startedPid,
    repo: request.repo ?? null,
    daemonEnv: daemon.daemonEnv,
    provisionGroup: daemon.provisionGroup,
    daemonUnit: daemon.daemonUnit,
    ...(daemon.hostCheck === null ? {} : { hostCheck: daemon.hostCheck }),
    unfinishedInstalls: outcome.artifacts
      .filter((a): a is PresetInstallArtifact & { status: "failed" | "to-do" } => a.status === "failed" || a.status === "to-do")
      .map((a) => ({ key: a.key, label: a.label, status: a.status })),
    createdAt: at,
    archivedAt: null,
    lastProvision: { at, readiness: ready.readiness, handOver },
  };
  writeTargetRecord(project, next);
  return {
    code: 0,
    document: documentOf({
      verb: "provision",
      target,
      board: request.board,
      project,
      host,
      record: next,
      state: stateOf(handOver),
      changes,
      daemon: daemon.daemon,
      ops,
      cap,
      readiness: ready.readiness,
      hostCheck: daemon.hostCheck,
      handOver,
      repo: request.repo ?? null,
    }),
  };
}

/** The document of a provision whose clone failed: nothing is left behind, and a person clones it with this host's credentials. */
function cloneFailed(target: LocalTarget, request: TargetRequest, repo: ParsedRepo, project: string, host: string, why: string, ops: TargetOperatorIo): TargetResult {
  const handOver: HandOverItem[] = [
    {
      kind: "clone",
      code: "git-clone",
      subject: repo.repo,
      why: `git clone of ${repo.repo} into ${project} failed: ${why}; clone it on this host with this host's git credentials, then run provision again`,
      command: shellQuote(["git", "clone", "--", repo.source, project]),
      runOn: host,
    },
  ];
  return {
    code: 0,
    document: documentOf({
      verb: "provision",
      target,
      board: request.board,
      project,
      host,
      record: null,
      state: "needs-person",
      changes: [],
      daemon: { ...NO_DAEMON },
      ops,
      cap: { maxCards: null, maxTokens: null, cardsStarted: null, tokensUsed: null, held: null },
      readiness: null,
      handOver,
      boardId: null,
      preset: request.preset === undefined ? null : { ...request.preset },
      repo: repo.repo,
    }),
  };
}

/** What `reprovision` carries on from: a repeat provision, or a `set` that has just installed the changed settings. */
interface Reprovision {
  verb: "provision" | "set";
  /** What the verb did so far. */
  changes: readonly string[];
  /** The setting items (steer.ts) to hand over, as far as they still hold once the daemon was seen to. */
  settingItems: readonly HandOverItem[];
  /** The capsules, by key, whose artifacts are pinned for the first time, after a change of the preset. */
  fresh: ReadonlySet<string>;
  /** The `--set` values no output may hold, by any name. */
  hidden: Readonly<Record<string, string>>;
}

/**
 * A provision of a board that exists with the same preset and values, and the rest of a `set`:
 * only the cap, the installs that did not finish last time (run again), an added operator, a
 * dead daemon and readiness.
 */
async function reprovision(
  target: LocalTarget,
  request: TargetRequest,
  io: TransitCliIo,
  record: TargetRecord,
  project: string,
  t: ResolvedTargetIo,
  ops: TargetOperatorIo,
  host: string,
  now: () => number,
  from: Reprovision,
): Promise<TargetResult> {
  const changes: string[] = [...from.changes];
  const handOver: HandOverItem[] = [];
  const next: TargetRecord = { ...record, operator: record.operator === null ? null : { ...record.operator } };

  // The cap: the board is opened only when the request changes it, so a re-run that changes nothing writes nothing.
  let cap: TargetCapJson;
  const old = capFileOf(project);
  const capAsked = request.maxCards !== undefined || request.maxTokens !== undefined;
  const capChanges =
    capAsked &&
    (old === null ||
      (request.maxCards !== undefined && request.maxCards !== old.maxCards) ||
      (request.maxTokens !== undefined && request.maxTokens !== old.maxTokens));
  if (capChanges) {
    const board = await openBoard({ projectDir: project, mustExist: true, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history: commandHistory("target provision", { actor: io.actor }) });
    try {
      changes.push(...(await applyCap(board, project, request, io)));
      cap = await capJsonOf(project, board);
    } finally {
      await board.close();
    }
  } else cap = await capJsonOf(project, null);

  // Scopes, then the installs that did not finish last time, then credentials and readiness, again.
  const installed = await loadInstalled(record.presetFile);
  const scopes = await scopeItems(t, project, installed === null ? [] : neededScopes(installed, project), host);
  handOver.push(...scopes.items);
  // Unfinished means the install command itself did not finish when provision last ran it;
  // doctor's findings never choose a retry. Readiness is read after it, so doctor sees what it installed.
  let recorded: UnfinishedInstall[] | undefined = record.unfinishedInstalls;
  let retry: InstallRetry | null = null;
  if (installed !== null) {
    const capsules = boundCapsules(installed, project);
    recorded = unfinishedInstallsOf(record, capsules);
    next.unfinishedInstalls = recorded;
    if (recorded.length > 0) {
      retry = await retryInstalls(capsules, recorded, io.presetInstall?.run ?? spawnInstallCommand, from.fresh);
      next.unfinishedInstalls = retry.unfinished;
      changes.push(...retry.changes);
      handOver.push(...installHandOver(retry.artifacts, host, scopes.items, scopes.allowed));
    }
  }
  const credentials = installedCredentials(boardPaths(project).transitDir, credentialLookup(io));
  handOver.push(...credentialHandOver(credentials, from.hidden, host));
  const ready = await readinessOf(t, target, installed, record.presetFile, project, host, scopes.unreadable);
  handOver.push(...ready.handOver);

  const daemon = await ensureDaemon(t, target, request.board, project, record.presetFile, host, installed, record, {
    sets: from.hidden,
    variables: credentials.map((c) => c.variable),
    clock: now,
  });
  changes.push(...daemon.changes);
  handOver.push(...daemon.handOver, ...stillOpen(from.settingItems, { project, livePid: daemon.daemon.pid }));
  if (daemon.startedPid !== null || daemon.daemonUnit !== null) {
    next.daemonPid = daemon.startedPid;
    next.daemonEnv = daemon.daemonEnv;
    next.provisionGroup = daemon.provisionGroup;
    next.daemonUnit = daemon.daemonUnit;
  }
  // A check that ran is kept; a record's check the preset no longer names is cleared. Without either, the key is left as it was.
  let hostCheckWritten = false;
  if (daemon.hostCheck !== null) {
    next.hostCheck = daemon.hostCheck;
    hostCheckWritten = true;
  } else if (record.hostCheck !== undefined && record.hostCheck !== null) {
    next.hostCheck = null;
    hostCheckWritten = true;
  }

  if (request.operator === true || record.operator !== null) {
    const op = await provisionOperator(record.operator, operatorInput(project, record.presetFile, host, t, io), ops);
    next.operator = op.record;
    changes.push(...op.changes);
    handOver.push(...op.handOver);
  }

  const last: TargetLastProvision = { at: now(), readiness: ready.readiness, handOver };
  const operatorChanged = JSON.stringify(next.operator) !== JSON.stringify(record.operator);
  // Against the list read from the record (derived for an older one), so an older record with nothing unfinished is not rewritten for the key alone.
  const unfinishedChanged = JSON.stringify(next.unfinishedInstalls) !== JSON.stringify(recorded);
  if (changes.length > 0 || operatorChanged || hostCheckWritten || unfinishedChanged || !sameLastProvision(last, record.lastProvision)) {
    next.lastProvision = last;
    writeTargetRecord(project, next);
  }
  return {
    code: 0,
    document: documentOf({
      verb: from.verb,
      target,
      board: request.board,
      project,
      host,
      record: next,
      state: stateOf(handOver),
      changes,
      retried: retry?.retried ?? [],
      daemon: daemon.daemon,
      ops,
      cap,
      readiness: ready.readiness,
      hostCheck: daemon.hostCheck,
      handOver,
      repo: request.repo ?? next.repo ?? null,
    }),
  };
}

function noBoard(target: LocalTarget, board: string, project: string): TargetResult {
  return refused("no-board", `no board ${board} on target ${target.name}: ${boardPaths(project).targetFile} does not exist`);
}

function readRecordOrRefuse(target: LocalTarget, board: string, project: string, verb: TargetVerb): TargetRecord | TargetResult {
  try {
    return readTargetRecord(project) ?? noBoard(target, board, project);
  } catch (err) {
    if (err instanceof TargetRecordError) return refused("failed", `nexus transit target ${verb}: ${err.message}`);
    throw err;
  }
}

/** The record of a board `set`, `mv` or `retry` may act on, or the refusal of one that is not there or was torn down. */
function readLiveRecordOrRefuse(target: LocalTarget, board: string, project: string, verb: TargetVerb): TargetRecord | TargetResult {
  const read = readRecordOrRefuse(target, board, project, verb);
  if ("document" in read || read.state !== "archived") return read;
  return refused("board-archived", `board ${board} was torn down; nothing on it can be changed`);
}

/** What the last install left as the value of each parameter: the project's, with this machine's on top. Null without an install record. */
function installedValues(transitDir: string): Record<string, ParameterValue> | null {
  const tracked = readInstallRecord(transitDir);
  return tracked === null ? null : { ...tracked.values, ...(readMatchingMachineRecord(transitDir, tracked)?.values ?? {}) };
}

/**
 * `target set` on a local target: installs the board's own package again, at the board's
 * version, with the named values changed, brings the record in line, then goes on as a repeat
 * provision. It never stops or signals a daemon.
 */
export async function setLocal(target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  const t = resolveTargetIo(io);
  const host = hostOf(io);
  const project = boardProject(target, request.board);
  const { transitDir } = boardPaths(project);
  const sets = request.set!;
  const names = Object.keys(sets).sort();
  const record = readLiveRecordOrRefuse(target, request.board, project, "set");
  if ("document" in record) return record;

  // 1. The board opens for a write, so a copy moved out to a backup is refused before anything is written.
  const refusal: RefusalSlot = { code: null, message: null };
  const openHere = () => openExistingBoard({ ...capturedIo(io, project).io, refusal }, project, "target set", { writes: true, actor: request.by, reason: request.reason });
  const notOpened = () => refused(refusal.code ?? "failed", refusal.message ?? `the board in ${project} did not open`);
  const opened = await openHere();
  if (opened === null) return notOpened();
  await opened.close();

  // 2. What is installed now. Without its record the other values would fall back to their defaults.
  const before = installedValues(transitDir);
  if (before === null) {
    return refused("preset", `the preset could not be installed: ${path.join(transitDir, INSTALL_RECORD)} does not read, so the board's other settings are not known`);
  }
  const digestBefore = presetDigest(record.presetFile);
  // Every value someone gave with --set, now or before this run, under names that only keep them apart.
  const hidden: Record<string, string> = { ...sets };
  for (const name of Object.keys(record.valueDigests)) if (Object.hasOwn(before, name)) hidden[`${name} before`] = valueText(before[name]);

  // 3. The install. A library package that has a version the board's has not would change the version too.
  const from = installSourceOf(target, record.preset, io);
  const source = record.preset.version === null ? readPackageSource(from.source, { cwd: project, library: from.library, namesOnly: true }) : null;
  if (source?.ok === true) source.release();
  if (source?.ok === true && source.pkg.version !== null) {
    return refused("preset", `the preset could not be installed: the library holds ${packageTitle(source.pkg.name, source.pkg.version)}, not ${record.preset.name} with no version`);
  }
  const done = await installOnBoard(target, record.preset.name, from, { sets, hidden, project, host, noInstall: true }, io);
  if (!done.ok) return done.refusal;
  const { files, parameters } = done.outcome;

  // 4. What it changed: values, digests the record lacked, files.
  const after = installedValues(transitDir) ?? {};
  const digests = valueDigests(sets);
  const changed = Object.keys(after).sort().filter((n) => after[n] !== before[n]);
  const stale = names.filter((n) => !changed.includes(n) && digests[n] !== record.valueDigests[n]);
  const written = files.filter((f) => f.action === "wrote" || f.action === "refreshed" || (f.action === "removed" && f.fromDisk)).map((f) => f.rel);
  const settingLines: string[] = [];
  if (changed.length > 0) settingLines.push(`changed the setting${changed.length === 1 ? "" : "s"} ${changed.join(", ")}`);
  if (stale.length > 0) settingLines.push(`updated the provision record for ${stale.join(", ")}`);
  const fileLines = written.length === 0 ? [] : [`updated ${written.join(", ")} in ${transitDir}`];
  const changes = [...settingLines, ...fileLines];

  const presetReloads = presetDigest(record.presetFile) !== digestBefore;
  const items = settingHandOver({ files, names, project, presetFile: record.presetFile, presetReloads, livePid: t.driverAlive(project)?.pid ?? null, host });
  const settingItems = [...items, ...carriedItems(record.lastProvision.handOver, { files, fresh: items, presetReloads })];

  // 5. The record at once, with every capsule still to pin: a run killed while pinning leaves one that matches the preset.
  let next = record;
  const fresh = new Set<string>();
  if (changes.length > 0) {
    const sourceOf = new Map(parameters.map((p) => [p.name, p.source]));
    next = {
      ...record,
      valueDigests: { ...record.valueDigests, ...digests },
      parameters: [
        ...record.parameters.map((p) => (names.includes(p.name) ? { name: p.name, source: "set" } : p)),
        ...names.filter((n) => !record.parameters.some((p) => p.name === n)).map((n) => ({ name: n, source: sourceOf.get(n) ?? "set" })),
      ],
      lastProvision: { ...record.lastProvision, handOver: [...record.lastProvision.handOver.filter((i) => !isSettingItem(i)), ...settingItems] },
    };
    const installed = changed.length > 0 || written.length > 0 ? await loadInstalled(record.presetFile) : null;
    if (installed !== null) {
      const capsules = boundCapsules(installed, project);
      const failedBefore = new Set(unfinishedInstallsOf(record, capsules).filter((u) => u.status === "failed").map((u) => u.key));
      for (const c of capsules) if (!failedBefore.has(c.key)) fresh.add(c.key);
      next.unfinishedInstalls = capsules.map((c) => ({ key: c.key, label: c.label, status: "failed" }));
    }
    writeTargetRecord(project, next);
    const board = await openHere();
    if (board === null) return notOpened();
    try {
      await board.appendLogEntry({ what: `${(settingLines.length > 0 ? settingLines : fileLines).join("; ")} ${SET_LOG_SUFFIX}` });
    } finally {
      await board.close();
    }
  }

  // 6. The rest is a repeat provision's.
  return reprovision(target, request, io, next, project, t, resolveOperatorIo(io), host, clockOf(io), { verb: "set", changes, settingItems, fresh, hidden });
}

/**
 * `target mv` and `target retry` on a local target: the board's own command, run here as the
 * caller, and what it said. It refuses what that command refuses, in its words, and has no
 * terminal, so it needs `--yes` where that does.
 */
export async function cardLocal(verb: "mv" | "retry", target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  const t = resolveTargetIo(io);
  const host = hostOf(io);
  const project = boardProject(target, request.board);
  const record = readLiveRecordOrRefuse(target, request.board, project, verb);
  if ("document" in record) return record;

  const refusal: RefusalSlot = { code: null, message: null };
  const intervention: InterventionSlot = { outcome: null };
  const captured = capturedIo(io, project);
  const { runInterventionCommand } = await import("../intervene/commands.js");
  const args = [
    `--project=${project}`,
    `--preset=${record.presetFile}`,
    ...(request.yes === true ? ["--yes"] : []),
    ...(request.dryRun === true ? ["--dry-run"] : []),
    ...(request.fromMain === true ? ["--from-main"] : []),
    ...(request.reason === undefined ? [] : [`--reason=${request.reason}`]),
    "--",
    request.card!,
    ...(verb === "mv" ? [request.to!] : []),
  ];
  const code = await runInterventionCommand(verb, args, { ...captured.io, actor: request.by, refusal, intervention });
  const linesOf = (text: string) => text.split("\n").filter((l, i, all) => l !== TRANSIT_USAGE_HINT && !(i === all.length - 1 && l === ""));
  const lines = linesOf(captured.out.text);
  const warnings = linesOf(captured.err.text);
  if (code !== 0) {
    if (refusal.code !== null) return refused(refusal.code, refusal.message ?? "");
    const said = [...lines, ...warnings].join("\n");
    return refused("failed", said === "" ? `nexus transit ${verb} exited ${code}` : said);
  }

  const board = await openBoard({ projectDir: project, mustExist: true, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history: commandHistory(`target ${verb}`, { actor: request.by }) });
  let cap: TargetCapJson;
  let card: TargetCardJson;
  try {
    const now = await board.findCard(parseCardRef(`target ${verb}`, request.card!));
    if (now === null) return refused("no-card", `nexus transit ${verb}: card ${request.card!} is no longer on the board`);
    card = { id: now.cardId, number: now.number, stage: now.stage, status: now.status, outcome: intervention.outcome ?? "done", by: request.by!, lines, warnings };
    cap = await capJsonOf(project, board);
  } finally {
    await board.close();
  }
  const startCommand = (await loadInstalled(record.presetFile))?.startCommand ?? null;
  const daemon = daemonOf(t, { target, board: request.board, project, presetFile: record.presetFile, startCommand }, record);
  const handOver = currentHandOver(record, daemon, project, host);
  const did = verb === "mv" ? `moved card ${card.number} to ${request.to!}` : `retried card ${card.number} in ${card.stage}`;
  return {
    code: 0,
    document: documentOf({
      verb,
      target,
      board: request.board,
      project,
      host,
      record,
      state: stateOf(handOver),
      changes: card.outcome === "done" ? [did] : [],
      card,
      daemon,
      ops: resolveOperatorIo(io),
      cap,
      readiness: null,
      handOver,
    }),
  };
}

/**
 * What is still handed over of what the last provision or `set` found, with `daemon` as it is
 * now. A live daemon's group is read now: a persisted shared-group item gives way to the live
 * one. A dead daemon's item stays; its command still works, the kill of a gone pid being
 * harmless. Nothing once the board is torn down.
 */
function currentHandOver(record: TargetRecord, daemon: TargetDocument["daemon"], project: string, host: string): HandOverItem[] {
  if (record.state === "archived") return [];
  const open = stillOpen(record.lastProvision.handOver, { project, livePid: daemon.pid });
  if (!daemon.running) return open;
  const shared = sharedGroupHandOver(daemon.group, daemon.pid!, host);
  return [...open.filter((i) => !(i.kind === "daemon" && i.code === SHARED_GROUP_CODE)), ...(shared === null ? [] : [shared])];
}

/** `target status` on a local target: reads the board and changes nothing. */
export async function statusLocal(target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  const t = resolveTargetIo(io);
  const ops = resolveOperatorIo(io);
  const host = hostOf(io);
  const project = boardProject(target, request.board);
  const read = readRecordOrRefuse(target, request.board, project, "status");
  if ("code" in read && "document" in read) return read;
  const record = read;
  if (!fs.existsSync(boardPaths(project).contentFile)) return noBoard(target, request.board, project);
  const board = await openBoard({ projectDir: project, mustExist: true, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history: commandHistory("target status", { actor: io.actor }) });
  try {
    const nowMs = (io.now ?? io.clock ?? Date.now)();
    const preset = await loadInstalled(record.presetFile);
    const cards = await board.listCards();
    const stages: TargetStageJson[] = [];
    const names = preset === null ? [...new Set(cards.map((c) => c.stage))] : preset.stages.map((s) => s.name);
    for (const stage of names) {
      const here = cards.filter((c) => c.stage === stage && c.archivedAt === null);
      stages.push({
        stage,
        cards: here.length,
        idle: here.filter((c) => c.status === "idle" && !c.running).length,
        running: here.filter((c) => c.running).length,
        awaiting: here.filter((c) => c.status === "awaiting").length,
        stalled: here.filter((c) => c.status === "stalled").length,
      });
    }
    const view = await loadStatus(board, io, { projectDir: project, presetFile: record.presetFile, now: nowMs, tracks: true });
    const needsYou = statusJson(view, nowMs).needsYou;
    const cost = await boardRunsCost(board);
    const spend: TargetSpendJson = {
      inputTokens: cost.total.inputTokens,
      outputTokens: cost.total.outputTokens,
      cacheReadTokens: cost.total.cacheReadTokens,
      cacheWriteTokens: cost.total.cacheWriteTokens,
      runs: cost.total.runs,
      sessions: cost.total.sessions,
      counted: cost.total.counted,
      notCounted: cost.notCounted.length,
    };
    const cap = await capJsonOf(project, board, cost.total.inputTokens + cost.total.outputTokens);
    const daemon = daemonOf(t, { target, board: request.board, project, presetFile: record.presetFile, startCommand: preset?.startCommand ?? null }, record);
    const handOver = currentHandOver(record, daemon, project, host);
    return {
      code: 0,
      document: documentOf({
        verb: "status",
        target,
        board: request.board,
        project,
        host,
        record,
        state: record.state === "archived" ? "archived" : stateOf(handOver),
        changes: [],
        daemon,
        ops,
        cap,
        readiness: null,
        hostCheck: record.hostCheck ?? null,
        handOver,
        stages,
        needsYou,
        spend,
        lastProvision: record.lastProvision,
      }),
    };
  } finally {
    await board.close();
  }
}

/** `target teardown` on a local target: stops everything, archives every card, and keeps every file. */
export async function teardownLocal(target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  const t = resolveTargetIo(io);
  const ops = resolveOperatorIo(io);
  const host = hostOf(io);
  const now = clockOf(io);
  const project = boardProject(target, request.board);
  const read = readRecordOrRefuse(target, request.board, project, "teardown");
  if ("code" in read && "document" in read) return read;
  let record = read;
  const ctx: DaemonContext = { target, board: request.board, project, presetFile: record.presetFile, startCommand: (await loadInstalled(record.presetFile))?.startCommand ?? null };
  const doc = (state: TargetDocument["state"], changes: string[], handOver: HandOverItem[], cap: TargetCapJson) =>
    documentOf({ verb: "teardown", target, board: request.board, project, host, record, state, changes, daemon: daemonOf(t, ctx, record), ops, cap, readiness: null, handOver });
  if (record.state === "archived") return { code: 0, document: doc("archived", [], [], await capJsonOf(project, null)) };

  const changes: string[] = [];
  const failure = (message: string): TargetResult => {
    writeTargetRecord(project, record);
    return refused("failed", `nexus transit target teardown: ${message}${changes.length === 0 ? "" : `; done before it: ${changes.join("; ")}`}`);
  };
  const { runInterventionCommand } = await import("../intervene/commands.js");
  const intervene = async (verb: "stop" | "archive", number: number, extra: string[] = []): Promise<string | null> => {
    const c = capturedIo(io, project);
    const code = await runInterventionCommand(verb, [String(number), "--yes", "--project", project, ...extra], c.io);
    return code === 0 ? null : (lastLine(c.err.text) ?? lastLine(c.out.text) ?? `${verb} exited ${code}`);
  };
  const openHere = () =>
    openBoard({ projectDir: project, mustExist: true, ...io.boardOptions, ...(io.clock === undefined ? {} : { clock: io.clock }), history: commandHistory("target teardown", { actor: io.actor }) });
  const listCards = async (filter: { running?: boolean }) => {
    const board = await openHere();
    try {
      return (await board.listCards()).filter((c) => c.archivedAt === null && (filter.running !== true || c.running)).sort((a, b) => a.number - b.number);
    } finally {
      await board.close();
    }
  };

  // 1. The operator.
  if (record.operator !== null && record.operator.state !== "stopped") {
    const stopped = await stopOperator(record.operator, { projectDir: project, io }, ops);
    record = { ...record, operator: stopped.record };
    changes.push(...stopped.changes);
  }

  // 2. Each running card, with the existing stop.
  for (const card of await listCards({ running: true })) {
    const why = await intervene("stop", card.number);
    if (why !== null) return failure(`stop of card ${card.number} failed: ${why}`);
    changes.push(`stopped card ${card.number}`);
  }

  // 3. The daemon.
  const holder = t.driverAlive(project);
  // Kept in the record, so a teardown that is run again still knows of a unit a person started the daemon in.
  const unit = ownUnitService(request.board);
  if (record.daemonUnit == null && holder !== null && groupOf(t, ctx, holder.pid, null)?.unit === unit) record = { ...record, daemonUnit: unit };
  if (holder !== null) {
    // To the daemon alone, which then drains: `systemctl stop` signals every process in the
    // unit, and kills them after 90 s in the middle of a drain.
    t.signal(holder.pid, "SIGTERM");
    const deadline = Date.now() + t.daemonStopWaitMs;
    let still = t.driverAlive(project);
    while (still !== null && Date.now() < deadline) {
      await sleep(t.pollMs);
      still = t.driverAlive(project);
    }
    if (still !== null) {
      changes.push(`sent SIGTERM to the daemon (pid ${holder.pid})`);
      writeTargetRecord(project, record);
      const handOver: HandOverItem[] = [
        {
          kind: "daemon",
          code: null,
          subject: String(still.pid),
          why: `the daemon (pid ${still.pid}) still holds the board ${Math.round(t.daemonStopWaitMs / 1000)} s after SIGTERM; stop it, then run teardown again`,
          command: `kill ${still.pid}`,
          runOn: host,
        },
      ];
      return { code: 0, document: doc("needs-person", changes, handOver, await capJsonOf(project, null)) };
    }
    changes.push(`stopped the daemon (pid ${holder.pid})`);
  }
  if (record.daemonUnit != null) {
    const ended = await t.stopDaemonUnit({ board: request.board, project, env: t.env });
    if (ended === "stopped") changes.push(`stopped the unit ${unit}`);
    if (ended === "still-running") {
      writeTargetRecord(project, record);
      const handOver: HandOverItem[] = [
        {
          kind: "daemon",
          code: null,
          subject: unit,
          why: `the daemon let the board go, but its systemd unit ${unit} is still running after systemctl was asked to stop it; stop it, then run teardown again`,
          command: `systemctl --user stop ${unit}`,
          runOn: host,
        },
      ];
      return { code: 0, document: doc("needs-person", changes, handOver, await capJsonOf(project, null)) };
    }
  }

  // 4. Every card not archived, with the existing archive, which releases its clone.
  for (const card of await listCards({})) {
    const why = await intervene("archive", card.number, ["--preset", record.presetFile]);
    if (why !== null) return failure(`archive of card ${card.number} failed: ${why}`);
    changes.push(`archived card ${card.number}`);
  }

  // 5–6. The log entry and the record.
  const board = await openHere();
  let cap: TargetCapJson;
  try {
    await board.appendLogEntry({ what: TEARDOWN_LOG_ENTRY });
    changes.push(`wrote the board log entry "${TEARDOWN_LOG_ENTRY}"`);
    cap = await capJsonOf(project, board);
  } finally {
    await board.close();
  }
  record = { ...record, state: "archived", archivedAt: now() };
  writeTargetRecord(project, record);
  return { code: 0, document: doc("archived", changes, [], cap) };
}
