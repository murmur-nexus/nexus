// A board installed from tests/fixtures/preset-packages/memory-raise, whose Build capsule's
// memory limit is the `auto: memory` parameter build_memory_bytes, and a tick engine over it
// with planted cgroup samples, a fake host and the fake launcher (f3316fa8).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { openBoard, type BoardService } from "../../src/transit/board/index.js";
import { runTransitCli } from "../../src/transit/cli.js";
import type { TransitCliIo } from "../../src/transit/command.js";
import type { Preset } from "../../src/transit/preset/index.js";
import type { CgroupReader, CgroupSample, HostFacts, HostProbe } from "../../src/transit/resources/index.js";
import { createTickEngine, type RunLauncher, type RunReportReader, type TickEngine, type TickEntry, type TickReport } from "../../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./fakeLauncher.js";
import { installMurStub, type InstalledMurStub } from "./murStub.js";
import { NO_REPORT_STORE } from "./reportStore.js";
import { fakeClock } from "./transitBoard.js";
import { dmn, loadTestPreset, seedCards } from "./transitRun.js";

export const GiB = 2 ** 30;
export const MiB = 2 ** 20;
export const MEMORY_RAISE_FIXTURE = path.resolve(import.meta.dirname, "..", "fixtures", "preset-packages", "memory-raise");
/** The installed Build manifest, relative to `.nexus/transit/`. */
export const BUILD_MANIFEST = "capsules/builder/murmur.yaml";
export const T0 = 1_790_000_000_000;

/** Host facts with `totalGiB` of memory, all of it available. */
export function hostFacts(totalGiB: number, over: Partial<HostFacts> = {}): HostFacts {
  return { memAvailableBytes: totalGiB * GiB, memoryUnknown: null, memTotalBytes: totalGiB * GiB, vcpus: 8, source: "measured", ...over };
}

export function fakeHost(facts: HostFacts): HostProbe & { facts: HostFacts } {
  const host = {
    facts,
    read: () => ({ ...host.facts }),
  };
  return host;
}

/**
 * Puts the stub mur first on $PATH for this test file, so `preset install` never runs the
 * real one; restore it in `after`.
 */
export function stubMur(): InstalledMurStub {
  return installMurStub({ murVersion: "99.0.0" });
}

export function scratchDir(name: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `nexus-memory-raise-${name}-`)));
}

export interface Ran {
  code: number;
  out: string;
  err: string;
}

/** `nexus transit <argv>` in-process, with `host` as the host it reads. */
export async function nexus(argv: string[], opts: { cwd: string; host?: HostProbe | null; home?: string }): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const io: Partial<TransitCliIo> = {
    hostName: "test-host",
    presetInstall: { env: {}, home: opts.home ?? opts.cwd, run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    host: opts.host ?? null,
  };
  const code = await runTransitCli(argv, { cwd: opts.cwd, stdout, stderr, interactive: false, ...io });
  return { code, out, err };
}

/**
 * A git project with the fixture installed under a host of `installGiB` total memory: with
 * the fixture's 1 GiB reserve and 2 capsules, `auto` is (installGiB − 1) ÷ 2 GiB.
 */
export async function installedProject(name: string, opts: { installGiB: number; sets?: Record<string, string>; pkg?: string }): Promise<string> {
  const dir = scratchDir(name);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  const sets = Object.entries(opts.sets ?? {}).flatMap(([k, v]) => ["--set", `${k}=${v}`]);
  const ran = await nexus(["preset", "install", opts.pkg ?? MEMORY_RAISE_FIXTURE, "--project", dir, "--yes", "--no-install", ...sets], {
    cwd: dir,
    host: fakeHost(hostFacts(opts.installGiB)),
  });
  if (ran.code !== 0) throw new Error(`preset install failed (${ran.code}):\n${ran.out}\n${ran.err}`);
  return dir;
}

export function transitPath(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

export interface RaiseDriver {
  project: string;
  board: BoardService;
  preset: Preset;
  launcher: FakeLauncher;
  engine: TickEngine;
  host: (HostProbe & { facts: HostFacts }) | null;
  clock: () => number;
  /** What the fake cgroup reader answers for each pid. */
  samples: Map<number, CgroupSample>;
  cardId: string;
  close(): Promise<void>;
}

/** A measured sample of a run in its own Murmur scope, with `kills` oom_kill events there (none: no memory.events). */
export function scopeSample(pid: number, peakBytes: number, kills?: number): CgroupSample {
  const scope = `/app/murmur-${pid}-0.scope`;
  return {
    measured: true,
    memoryCurrentBytes: Math.floor(peakBytes / 2),
    memoryPeakBytes: peakBytes,
    cpuUsec: 1_000_000,
    units: [scope],
    wholeScopes: [scope],
    ...(kills === undefined ? {} : { oomKills: { [scope]: kills } }),
  };
}

/** The pid of launch `i`. */
export function pidOf(i: number): number {
  return 7000 + i;
}

export async function raiseDriver(
  project: string,
  opts: {
    /** Null for no host: the host rules are off. */
    hostGiB: number | null;
    launcher?: FakeLauncher | RunLauncher;
    cards?: number;
    stage?: string;
    cgroups?: CgroupReader;
    sampleEveryMs?: number;
    /** Default NO_REPORT_STORE: the exit code decides. */
    reports?: RunReportReader;
    /** Default a fake clock at T0. */
    clock?: () => number;
  },
): Promise<RaiseDriver> {
  const preset = await loadTestPreset(transitPath(project, "preset.yaml"));
  const clock = opts.clock ?? fakeClock(T0);
  const board = await openBoard({ projectDir: project, clock });
  const [card] = await seedCards(board, Array.from({ length: opts.cards ?? 1 }, (_, i) => ({ title: `card ${i + 1}`, stage: opts.stage ?? "Build" })));
  const host = opts.hostGiB === null ? null : fakeHost(hostFacts(opts.hostGiB));
  const samples = new Map<number, CgroupSample>();
  const cgroups: CgroupReader = opts.cgroups ?? { sample: (pids) => samples.get(pids[0]!) ?? { measured: false, reason: "no sample planted" } };
  const launcher = (opts.launcher ?? fakeLauncher({ pidOf })) as FakeLauncher;
  const engine = await createTickEngine({
    reports: opts.reports ?? NO_REPORT_STORE,
    board,
    preset,
    projectDir: project,
    launcher,
    daemonId: dmn(1),
    clock,
    host,
    cgroups,
    presetLibrary: null,
    ...(opts.sampleEveryMs === undefined ? {} : { sampleEveryMs: opts.sampleEveryMs }),
  });
  return {
    project,
    board,
    preset,
    launcher,
    engine,
    host,
    clock,
    samples,
    cardId: card.cardId,
    async close() {
      if (typeof launcher.endAll === "function") launcher.endAll({ endedAt: clock() });
      await engine.drain();
      await board.close();
    },
  };
}

export function entriesOf<K extends TickEntry["kind"]>(report: TickReport, kind: K): Extract<TickEntry, { kind: K }>[] {
  return report.entries.filter((e): e is Extract<TickEntry, { kind: K }> => e.kind === kind);
}
