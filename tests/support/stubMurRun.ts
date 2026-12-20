// What the `transitRun.stubMur*` files share: `nexus transit run|tick` end to end through the
// SDK, with the stub mur serving each run from its own process.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";

import { openBoard } from "../../src/transit/board/index.js";
import { runTransitCli } from "../../src/transit/cli.js";
import { holdTimeouts } from "./heldTimeout.js";
import { runningCapsule, type InstalledMurStub } from "./murStub.js";
import { makeRunProject, seedCards, type RunProjectSpec, type SeedCard } from "./transitRun.js";
import { READY } from "../fixtures/murDoctorJson.js";

/** A temporary project with a seeded board. */
export async function project(spec: RunProjectSpec, cards: SeedCard[]) {
  const p = makeRunProject(spec);
  const board = await openBoard({ projectDir: p.dir });
  const seeded = await seedCards(board, cards);
  const { boardId } = await board.info();
  await board.close();
  return { ...p, cards: seeded, boardId };
}

/** Runs `nexus transit <args>`; `onOut` is given all of stdout so far each time it grows. */
export async function nexus(args: string[], cwd: string, onOut?: (out: string) => void): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => {
    out += c;
    onOut?.(out);
  });
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd, stdout, stderr });
  return { code, out, err };
}

/**
 * Runs `nexus transit <args>` whose one run transit itself stops at `secs`, and lets that
 * deadline pass only once the run is reported dispatched: its briefing taken, its lease written.
 */
export async function nexusToDeadline(t: TestContext, s: InstalledMurStub, args: string[], cwd: string, secs: number) {
  const deadline = holdTimeouts(t, secs * 1000);
  let dispatched!: () => void;
  const inFlight = new Promise<void>((resolve) => (dispatched = resolve));
  const running = nexus(args, cwd, (out) => {
    if (/^dispatched /m.test(out)) dispatched();
  });
  // A run that never starts settles `running`; its output then says why.
  const early = await Promise.race([inFlight, running]);
  assert.equal(early, undefined, early === undefined ? "" : early.out + early.err);
  assert.equal(deadline.count(), 1, `transit armed one ${secs}s deadline`);
  assert.deepEqual(s.runSignals(), [], "nothing is signalled before the deadline");
  deadline.fire(0);
  return running;
}

export function flagValue(argv: string[], name: string): string | undefined {
  return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
}

/** A tool-report store directory for the stub's explain-scope row. */
export function reportStoreDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-stub-reports-")));
}

export const LEAD = "local/demo-lead@0.1.0";
/** The session id the stub's formation readiness line gives its entry member. */
export const LEAD_SESSION = "ses_e1ead0000000000000000000000000";

export const INSTALLED = { capsule: "local/stub-agent", version: "0.1.0" } as const;
export const INSTALLED_KEY = "local/stub-agent@0.1.0";

/** A project whose Build stage runs the installed stub agent, admitted by the stub's doctor. */
export async function installedProject(stub: InstalledMurStub, build: { timeoutSecs?: number } = {}) {
  stub.setDoctor(INSTALLED_KEY, { exit: 0, stdout: READY });
  return project({ stages: [{ name: "Build", roster: INSTALLED, ...build }, { name: "Done", roster: null }] }, [
    { title: "Teach the dog to fetch", stage: "Build" },
  ]);
}

export async function cardEvents(projectDir: string, cardId: string) {
  const board = await openBoard({ projectDir });
  try {
    return await board.listEvents({ cardId });
  } finally {
    await board.close();
  }
}

// ── 9ec3df39: the sessions a run started, recorded at launch ───────────────

export const WORKER_A = "ses_a0000000000000000000000000000a";
export const WORKER_B = "ses_b0000000000000000000000000000b";

export function psCalls(s: InstalledMurStub, from = 0): number {
  return s.calls().slice(from).filter((argv) => argv[0] === "ps").length;
}

/** A records directory with an empty trace.jsonl, as mur would have named it. */
export function recordsDir(name: string): string {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-trace-records-")), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "trace.jsonl"), "");
  return dir;
}

/** The stub's roster run for `rosterDir` names peers worker-a and worker-b, and ps lists them with their records directories. */
export function teamRun(s: InstalledMurStub, rosterDir: string): { a: string; b: string } {
  const a = recordsDir(WORKER_A);
  const b = recordsDir(WORKER_B);
  s.setRun(rosterDir, {
    sessionId: LEAD_SESSION,
    peers: [
      { name: "worker-a", sessionId: WORKER_A, workdir: "/frm/worker-a" },
      { name: "worker-b", sessionId: WORKER_B, workdir: "/frm/worker-b" },
    ],
  });
  s.setRunning([
    runningCapsule({ session_id: WORKER_A, records_dir: a, capsule_name: "demo-worker", capsule_version: "0.2.0" }),
    runningCapsule({ session_id: WORKER_B, records_dir: b, capsule_name: "demo-worker", capsule_version: "0.2.0" }),
  ]);
  return { a, b };
}
