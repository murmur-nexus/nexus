// f3316fa8 S1: the kernel really kills a run at its memory limit, and the board raises it.
// A board installed from tests/fixtures/preset-packages/memory-raise on a host of 2 GiB with
// the default 1 GiB reserve and 2 capsules: Build's `auto` limit is 512 MiB and the host's
// ceiling 1 GiB. Build binds the one member roster rosters/build; its "team" is
// tests/support/memoryStandIn.mjs under `systemd-run --user --scope -p MemoryMax=<the limit of the
// launched roster's lead manifest>`, which the raised run reads from the launch copy (d565e242 S9), whose command needs
// about 700 MiB. No mur and no model; the real cgroupReader samples the scope every 200 ms.
// Skips, naming why, on a host without delegated user cgroups.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { parse } from "yaml";

import { cgroupReader, LEARNED_LIMITS_FILE, readLearnedLimits } from "../src/transit/resources/index.js";
import { readRoster } from "../src/transit/preset/rosterMembers.js";
import type { FormationLaunchRequest, LaunchedRun, RunEnd, RunLauncher } from "../src/transit/run/index.js";
import { hex32 } from "./support/fakeLauncher.js";
import { GiB, MiB, entriesOf, installedProject, raiseDriver, stubMur, transitPath } from "./support/memoryRaise.js";
import { makeReportStore, reportFile } from "./support/reportStore.js";

const STAND_IN = path.resolve(import.meta.dirname, "support", "memoryStandIn.mjs");

/** Why this host cannot run the test; null when it can. */
function skipReason(): string | null {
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

const children: ChildProcess[] = [];
const made: string[] = [];
const mur = stubMur();
after(() => {
  // Each stand-in leads its own process group, its child in it: stop them all.
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

/**
 * A RunLauncher that runs the stand-in under a transient user scope whose MemoryMax is the
 * `cgroup_memory_bytes` of the roster's lead manifest: what mur does with a member's limit.
 * `rosters` records each roster folder launched. The stand-in is detached, so it leads a
 * process group its child joins.
 */
function scopeLauncher(reports: { stateDir: string }): RunLauncher & { limits: number[]; rosters: string[] } {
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
      // OOMPolicy=continue: systemd's default for a scope stops the whole unit once the kernel
      // kills a process in it, which would end the stand-in before it reports the kill.
      const scope = ["--user", "--scope", "--quiet", "-p", `MemoryMax=${bytes}`, "-p", "MemorySwapMax=0", "-p", "OOMPolicy=continue"];
      const child = spawn("systemd-run", [...scope, process.execPath, STAND_IN], {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          ...process.env,
          STAND_IN_MIB: "700",
          STAND_IN_REPORT_FILE: path.join(reports.stateDir, "reports", `${sessionId}.json`),
          STAND_IN_REPORT_TEXT: JSON.stringify(reportFile(sessionId, { outcome: "success", summary: "built" })),
        },
      });
      children.push(child);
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

test("S1: the kernel kills Build's command at its 512 MiB auto limit; the board raises it to 1 GiB, runs Build again, learns 1 GiB, and the card moves on", { timeout: 50_000 }, async (t) => {
  const skip = skipReason();
  if (skip !== null) {
    t.skip(skip);
    return;
  }
  const dir = await installedProject("cgroup", { installGiB: 2 });
  made.push(dir);
  const installed = parse(fs.readFileSync(transitPath(dir, "capsules", "builder", "murmur.yaml"), "utf8")) as { capabilities: { resources: { cgroup_memory_bytes: number } } };
  assert.equal(installed.capabilities.resources.cgroup_memory_bytes, 512 * MiB, "auto: (2 GiB − 1 GiB) ÷ 2");
  const store = makeReportStore();
  made.push(store.stateDir);
  const launcher = scopeLauncher(store);
  const d = await raiseDriver(dir, { hostGiB: 2, launcher, cgroups: cgroupReader(), sampleEveryMs: 200, reports: store.reader, clock: Date.now });
  try {
    const first = await d.engine.tick();
    assert.equal(entriesOf(first, "dispatched").length, 1, JSON.stringify(first.entries, null, 2));
    assert.deepEqual(launcher.limits, [512 * MiB]);

    await d.engine.whenAnyRunEnds();
    const second = await d.engine.tick();
    const [ended] = entriesOf(second, "ended");
    assert.equal(ended?.exitCode, 1, JSON.stringify(second.entries, null, 2));
    const [raised] = entriesOf(second, "memory-raised");
    assert.ok(raised, `no raise: ${JSON.stringify(second.entries, null, 2)}`);
    assert.deepEqual([raised.fromBytes, raised.toBytes, raised.rerun], [512 * MiB, GiB, true]);
    assert.equal(entriesOf(second, "dispatched").length, 1, "Build runs again in the same tick");
    assert.deepEqual(launcher.limits, [512 * MiB, GiB], "at 1 GiB, from the launch copy of the roster");
    assert.equal(launcher.rosters[0], transitPath(dir, "rosters", "build"));
    assert.match(path.basename(path.dirname(launcher.rosters[1]!)), /^nexus-roster-[0-9a-f]{24}$/);

    const events = await d.board.listEvents({ cardId: d.cardId });
    const done = events.find((e) => e.kind === "formation-stop")!.payload as { memoryLimit: { bytes: number; source: string; reached: { by: string; oomKills: number; peakBytes: number | null } } };
    assert.equal(done.memoryLimit.bytes, 512 * MiB);
    assert.equal(done.memoryLimit.source, "auto");
    assert.ok(["cgroup", "both"].includes(done.memoryLimit.reached.by), JSON.stringify(done.memoryLimit));
    assert.ok(done.memoryLimit.reached.oomKills >= 1);
    assert.ok(done.memoryLimit.reached.peakBytes !== null && done.memoryLimit.reached.peakBytes > 400 * MiB, JSON.stringify(done.memoryLimit));
    const memoryRaised = events.filter((e) => e.kind === "memory-raised").map((e) => e.payload as Record<string, unknown>);
    assert.deepEqual(
      memoryRaised.map((p) => [p.fromBytes, p.toBytes, p.rerun, p.raisesThisVisit, p.capsule]),
      [[512 * MiB, GiB, true, 1, "mr-builder"]],
    );
    const learned = readLearnedLimits(transitPath(dir));
    assert.ok(learned.ok);
    assert.equal(learned.limits.memory.Build?.["mr-builder"]?.limitBytes, 1073741824);
    assert.match(fs.readFileSync(transitPath(dir, LEARNED_LIMITS_FILE), "utf8"), /"limitBytes": 1073741824/);

    await d.engine.whenAnyRunEnds();
    const third = await d.engine.tick();
    assert.deepEqual(
      third.entries.filter((e) => e.kind === "ended" || e.kind === "advanced").map((e) => e.kind),
      ["ended", "advanced"],
      JSON.stringify(third.entries, null, 2),
    );
    assert.equal(entriesOf(third, "ended")[0]?.exitCode, 0);
    assert.equal((await d.board.getCard(d.cardId)).stage, "Done");
    assert.deepEqual(await d.board.needsHuman(), []);
  } finally {
    await d.close();
  }
});
