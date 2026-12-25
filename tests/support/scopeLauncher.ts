// A RunLauncher that starts tests/support/memoryStandIn.mjs in place of a capsule, with a real
// kernel memory limit: no mur and no model. For tests/transitRun.memoryRaise.cgroup.test.ts and
// tests/support/unitDaemon.ts. Linux with a systemd user manager only (userScopeSkipReason).
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { readRoster } from "../../src/transit/preset/rosterMembers.js";
import type { FormationLaunchRequest, LaunchedRun, RunEnd, RunLauncher } from "../../src/transit/run/index.js";
import { hex32 } from "./fakeLauncher.js";
import { reportFile } from "./reportStore.js";

const STAND_IN = path.resolve(import.meta.dirname, "memoryStandIn.mjs");

/** Why this host cannot run a stand-in under a scope with a memory limit; null when it can. */
export function userScopeSkipReason(): string | null {
  if (process.platform !== "linux") return `not Linux (${process.platform}): the kernel's cgroup memory limit is Linux's`;
  const which = spawnSync("sh", ["-c", "command -v systemd-run"], { encoding: "utf8" });
  if (which.status !== 0 || which.stdout.trim() === "") return "no systemd-run on PATH";
  const probe = spawnSync("systemd-run", ["--user", "--scope", "--quiet", "-p", "MemoryMax=64M", "-p", "MemorySwapMax=0", "true"], { encoding: "utf8", timeout: 20_000 });
  if (probe.status !== 0) {
    const first = (probe.stderr ?? "").split("\n").find((l) => l.trim() !== "") ?? probe.error?.message ?? `exit ${probe.status}`;
    return `systemd-run --user --scope with MemoryMax failed, so this host delegates no user cgroups: ${first}`;
  }
  let own = "";
  try {
    own = fs.readFileSync("/proc/self/cgroup", "utf8");
  } catch {
    // Read below as no line.
  }
  if (!own.split("\n").some((l) => l.startsWith("0::"))) return "/proc/self/cgroup has no 0:: line: no cgroup v2 hierarchy";
  return null;
}

/** Stops each stand-in still running: each leads its own process group, its child in it. */
export function killStandIns(children: readonly ChildProcess[]): void {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
}

export interface ScopeLauncherOptions {
  /** Each stand-in started is added here, for killStandIns. */
  children: ChildProcess[];
  /**
   * The stand-in's control group. `transient` (default): a scope systemd names. `murmur`: one
   * named as mur names a run's, `murmur-<pid>-0.scope` for the run's own pid. `none`: the
   * launching process's own group, with no memory limit. `member`: as `mur run --roster` runs
   * a member. The launched `sh` stays in the launching process's group, the stand-in is its
   * child in `murmur-<pid>-0.scope` for the child's pid, and the `sh` ends a second after it.
   */
  scope?: StandInScope;
}

type StandInScope = "transient" | "murmur" | "none" | "member";

const IN_MURMUR_SCOPE = 'exec systemd-run --user --scope --unit="murmur-$$-0.scope" "$@"';

/** The argv that runs the stand-in; every form but `member` execs, so the child's pid is the stand-in's. */
function standInArgv(scope: StandInScope, bytes: number): string[] {
  const standIn = [process.execPath, STAND_IN];
  if (scope === "none") return standIn;
  // OOMPolicy=continue: systemd's default for a scope stops the whole unit once the kernel
  // kills a process in it, which would end the stand-in before it reports the kill.
  const limits = ["--quiet", "-p", `MemoryMax=${bytes}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue"];
  if (scope === "transient") return ["systemd-run", "--user", "--scope", ...limits, ...standIn];
  if (scope === "member") return ["sh", "-c", `sh -c '${IN_MURMUR_SCOPE}' sh "$@"; code=$?; sleep 1; exit $code`, "sh", ...limits, ...standIn];
  return ["sh", "-c", IN_MURMUR_SCOPE, "sh", ...limits, ...standIn];
}

/**
 * A RunLauncher that runs the stand-in under a user scope whose MemoryMax is the
 * `cgroup_memory_bytes` of the roster's lead manifest: what mur does with a member's limit.
 * `rosters` records each roster folder launched. The stand-in is detached, so it leads a
 * process group its child joins.
 */
export function scopeLauncher(reports: { stateDir: string }, opts: ScopeLauncherOptions): RunLauncher & { limits: number[]; rosters: string[] } {
  const limits: number[] = [];
  const rosters: string[] = [];
  let n = 0;
  return {
    limits,
    rosters,
    async launchFormation(request: FormationLaunchRequest): Promise<LaunchedRun> {
      const lead = readRoster(path.join(request.rosterDir, "roster.yaml")).members.find((m) => m.entry);
      assert.ok(lead !== undefined && lead.form === "source", "a source: lead");
      const manifest = parse(fs.readFileSync(lead.manifest, "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: number } } };
      const bytes = manifest.capabilities.resources.cgroup_memory_bytes;
      limits.push(bytes);
      rosters.push(request.rosterDir);
      const formationId = `frm_${hex32(++n)}`;
      const sessionId = `ses_${hex32(n)}`;
      const startedAt = Date.now();
      const [program, ...args] = standInArgv(opts.scope ?? "transient", bytes);
      const child = spawn(program, args, {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          STAND_IN_MIB: "700",
          STAND_IN_REPORT_FILE: path.join(reports.stateDir, "reports", `${sessionId}.json`),
          STAND_IN_REPORT_TEXT: JSON.stringify(reportFile(sessionId, { outcome: "success", summary: "built" })),
        },
      });
      opts.children.push(child);
      let stderr = "";
      child.stderr!.on("data", (c) => (stderr += c));
      const ended = new Promise<RunEnd>((resolve) =>
        child.on("close", (code, signal) =>
          resolve({ exitCode: code, signal, firstError: stderr.split("\n").find((l) => l.trim() !== "") ?? null, stoppedByTransit: null, endedAt: Date.now() }),
        ),
      );
      return {
        pid: child.pid ?? null,
        runId: { formationId },
        sessions: [{ member: lead.name, entry: true, sessionId, recordsDir: null, workdirRoot: request.workdir ?? request.rosterDir, capsule: "mr-builder", version: "0.1.0" }],
        reportSessionId: sessionId,
        taskId: null,
        deadlineEnforcedBy: "transit",
        readiness: { startedAt, readyAt: startedAt },
        ended,
        async stop() {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGTERM");
          await ended;
        },
      };
    },
  };
}
