import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

import { readMachineCapsules, stopCapsuleByMethod, type CapsuleRecord, type MachineCapsules, type StopReport } from "../../capsuleRegistry.js";
import { getConversation } from "../../client.js";
import { stopFormation, type FormationStopReport } from "../../formationStop.js";
import type { BoardService } from "../board/index.js";
import type { Preset } from "../preset/index.js";
import { spawnScript, stopScriptGroup, type ScriptStopReport } from "../run/index.js";
import { createWorkspaceProvider, type WorkspaceProvider } from "../workspace/index.js";
import { errorMessage } from "../../util.js";

// What every intervention command acts with: the board, the preset (when the
// command loads one), and the effects it may have outside the board, each one
// injectable so tests drive the commands without a mur or a terminal.

/** How long a person's lease lives if the command dies holding it; `expire()` then frees it. */
export const INTERVENTION_TTL_MS = 600_000;

interface ScriptRequest {
  script: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Where stdout and stderr go, appended; created 0600 in a 0700 directory. Null: they are not kept. */
  outputFile: string | null;
}

interface ScriptResult {
  /** Null when the script was ended by a signal. */
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stderr: string;
}

interface ShellRequest {
  shell: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface InterventionDeps {
  /** One `mur ps --json`: every capsule on this machine. */
  readMachine: () => Promise<MachineCapsules>;
  /** The door's session stop, then SIGTERM, then SIGKILL, as `mur stop` does. */
  stopCapsule: (record: CapsuleRecord) => Promise<StopReport>;
  /** Exactly `mur stop <frm_id>`. Never rejects. */
  stopFormation: (formationId: string) => Promise<FormationStopReport>;
  /** Rejects with SessionNotFoundError when mur has no such context. */
  getConversation: (contextId: string) => Promise<unknown>;
  /** `/bin/sh -c <script>`. */
  runScript: (req: ScriptRequest) => Promise<ScriptResult>;
  /** Ends a script run's whole process group (`stopScriptGroup`). Never rejects. */
  stopScript: (scriptId: string) => Promise<ScriptStopReport>;
  /** A shell with stdio inherited; resolves when it exits. */
  spawnShell: (req: ShellRequest) => Promise<{ code: number | null; signal: string | null }>;
  workspace: typeof createWorkspaceProvider;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface InterventionContext {
  board: BoardService;
  preset: Preset | null;
  projectDir: string;
  command: string;
  actor: string;
  deps: InterventionDeps;
  /**
   * Stages a move may not enter, leave forward or pass (`TransitCliIo.protectedStages`, a board
   * tool grant's `protect:`); absent or empty, nothing is protected.
   */
  protect?: readonly string[];
  /**
   * `resolve` only, which plans with no preset: the board's preset when it
   * loads, else null. A card left stalled lists its stage's `unblock` from it
   * (`resolvedHint`'s `unblockFrom`).
   */
  unblockFrom?: Preset | null;
  /** @internal Providers made for this command, by providerKey. */
  providers?: Map<string, Promise<WorkspaceProvider | null>>;
}

/** A reverse script, through the one script runner, its output in `req.outputFile`. */
export async function defaultRunScript(req: ScriptRequest): Promise<ScriptResult> {
  try {
    const run = await spawnScript({ script: req.script, cwd: req.cwd, env: req.env, timeoutMs: req.timeoutMs, outputFile: req.outputFile });
    const end = await run.ended;
    return { code: end.exitCode, signal: end.signal, timedOut: end.stoppedByTransit === "deadline", stderr: end.stderr };
  } catch (err) {
    return { code: 127, signal: null, timedOut: false, stderr: errorMessage(err) };
  }
}

function defaultSpawnShell(req: ShellRequest): Promise<{ code: number | null; signal: string | null }> {
  return new Promise((resolve) => {
    const child = spawn(req.shell, [], { cwd: req.cwd, env: req.env, stdio: "inherit" });
    // The shell has the terminal: Ctrl-C is the shell's, not this process's to die of.
    const ignore = () => undefined;
    process.on("SIGINT", ignore);
    const done = (result: { code: number | null; signal: string | null }) => {
      process.off("SIGINT", ignore);
      resolve(result);
    };
    child.on("error", () => done({ code: 127, signal: null }));
    child.on("close", (code, signal) => done({ code, signal }));
  });
}

export function defaultInterventionDeps(): InterventionDeps {
  return {
    readMachine: () => readMachineCapsules(),
    stopCapsule: (record) => stopCapsuleByMethod(record),
    stopFormation: (formationId) => stopFormation(formationId),
    getConversation: (contextId) => getConversation(contextId),
    runScript: defaultRunScript,
    stopScript: (scriptId) => stopScriptGroup(scriptId),
    spawnShell: defaultSpawnShell,
    workspace: createWorkspaceProvider,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: Date.now,
  };
}

/**
 * The daemon id a person's intervention holds leases under: `dmn_` and the
 * first 32 hex digits of `sha256("nexus-transit-intervention/1\n" + realpath(projectDir))`.
 * It never equals `daemonIdFor(projectDir)`, so a driver's reconcile never
 * adopts an intervention's lease.
 */
export function interventionDaemonId(projectDir: string): string {
  let real = projectDir;
  try {
    real = fs.realpathSync(projectDir);
  } catch {
    // A project that is not there: the id of the path as given.
  }
  const digest = createHash("sha256").update(`nexus-transit-intervention/1\n${real}`).digest("hex");
  return `dmn_${digest.slice(0, 32)}`;
}

export { interventionActor } from "../actor.js";
