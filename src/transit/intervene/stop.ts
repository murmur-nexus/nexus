import { readMachineCapsules, stopCapsuleByMethod, type MachineCapsules } from "../../capsuleRegistry.js";
import { stopFormation } from "../../formationStop.js";
import { murCannotListLines } from "../../murCannotList.js";
import { stopScriptGroup, type ScriptStopReport } from "../run/script.js";
import type { InterventionDeps } from "./context.js";
import { errorMessage } from "../../util.js";

// Stopping one run and everything it started: a team with `mur stop <frm_…>`,
// a single capsule with its session stop (the door, then SIGTERM, then
// SIGKILL, as `mur stop` does), a script by ending its process group.

/** Transit stopped the run; it had already ended; or it may still be running. */
export type RunStopState = "stopped" | "already-ended" | "not-stopped";

export interface RunStopResult {
  address: string;
  runId: string;
  state: RunStopState;
  /** True only when the run is confirmed ended: `state !== "not-stopped"`. */
  ended: boolean;
  lines: string[];
}

export type RunStopDeps = Pick<InterventionDeps, "readMachine" | "stopCapsule" | "stopFormation" | "stopScript">;

/** The stops on this host, through `murBinary` or the first `mur` on $PATH. */
export function defaultRunStopDeps(murBinary?: string): RunStopDeps {
  return {
    readMachine: () => readMachineCapsules(murBinary === undefined ? undefined : { murBinary }),
    stopCapsule: (record) => stopCapsuleByMethod(record),
    stopFormation: (formationId) => stopFormation(formationId, murBinary === undefined ? {} : { murBinary }),
    stopScript: (scriptId) => stopScriptGroup(scriptId),
  };
}

/** What a script stop did: a group that was gone, or whose pid is now another process, had already ended. */
export function scriptStopState(report: ScriptStopReport): RunStopState {
  if (!report.ended) return "not-stopped";
  return report.line.includes("had already ended") || report.line.includes("is now another process") ? "already-ended" : "stopped";
}

function result(address: string, runId: string, state: RunStopState, lines: string[]): RunStopResult {
  return { address, runId, state, ended: state !== "not-stopped", lines };
}

function message(err: unknown): string {
  return errorMessage(err);
}

/** Reads the machine once, however many runs ask: the same promise every time. */
export function machineOnce(deps: Pick<RunStopDeps, "readMachine">): () => Promise<MachineCapsules> {
  let read: Promise<MachineCapsules> | null = null;
  return () => {
    read ??= deps.readMachine();
    return read;
  };
}

/**
 * Stops one run. `machine` reads `mur ps --json` (once per command, see
 * `machineOnce`); `rerun` is the nexus command line a mur that cannot list
 * capsules is told to run again. Never rejects.
 */
export async function stopRun(
  run: { address: string; runId: string; rerun?: string },
  deps: RunStopDeps,
  machine: () => Promise<MachineCapsules> = machineOnce(deps),
): Promise<RunStopResult> {
  const { address, runId } = run;
  if (runId.startsWith("scr_")) {
    const report = await deps.stopScript(runId);
    return result(address, runId, scriptStopState(report), [report.line]);
  }
  if (runId.startsWith("frm_")) {
    const report = await deps.stopFormation(runId);
    if (report.stopped) return result(address, runId, "stopped", [...report.lines]);
    if (report.notRunning === true) {
      return result(address, runId, "already-ended", [`team ${runId} had already ended: mur stop found none of its members running`]);
    }
    return result(address, runId, "not-stopped", [...report.lines]);
  }
  let capsules: MachineCapsules;
  try {
    capsules = await machine();
  } catch (err) {
    const first = murCannotListLines(err, run.rerun ?? "nexus transit stop")?.[0] ?? message(err);
    return result(address, runId, "not-stopped", [first]);
  }
  const record = capsules.capsules.get(runId);
  if (record === undefined) {
    return result(address, runId, "already-ended", [`run ${runId} was not listed by mur: it had already ended`]);
  }
  try {
    const report = await deps.stopCapsule(record);
    const state = report.process.kind === "ended" ? "stopped" : report.process.kind === "already-gone" ? "already-ended" : "not-stopped";
    return result(address, runId, state, [report.line]);
  } catch (err) {
    return result(address, runId, "not-stopped", [message(err)]);
  }
}
