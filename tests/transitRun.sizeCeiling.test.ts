// c247a673: a run mur stops at its size ceiling (E-RUN-013) stalls its card with a reason that names the ceiling, the
// largest folders of the card's work folder and what to do. nexus removes nothing. The board is the one of
// support/memoryRaise.ts, with the fake launcher: no mur, no model.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { FOLDER_SIZES_TIMEOUT_MS, largestFolders, sizeStopOf, sizeStopText, type FolderSizes } from "../src/transit/run/sizeCeiling.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { installedProject, pidOf, raiseDriver, scratchDir, stubMur, type RaiseDriver } from "./support/memoryRaise.js";
import { makeReportStore } from "./support/reportStore.js";

const made: string[] = [];
const mur = stubMur();
after(() => {
  mur.restore();
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function scratch(name: string): string {
  const dir = scratchDir(name);
  made.push(dir);
  return dir;
}

const breach = (observed: number, ceiling: number): string =>
  `error[E-RUN-013]: work folder, $HOME and $TMPDIR together grew to ${observed} bytes, past the ${ceiling} byte ceiling (capabilities.resources.workdir_max_bytes)`;
const COUNTED = "(capabilities.resources.workdir_max_bytes): the card's work folder and the run's own home and temporary folders count together";
const HUNDRED_GIB = 107374182400;

/** Writes `files`, each of so many bytes, below `dir`. */
function fill(dir: string, files: Record<string, number>): void {
  for (const [name, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), Buffer.alloc(bytes, 1));
  }
}

function script(dir: string, body: string): string {
  const file = path.join(dir, "du");
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

const files = (dir: string): string[] => (fs.readdirSync(dir, { recursive: true }) as string[]).sort();

interface Stalled {
  d: RaiseDriver;
  workdir: string;
  reason: string | null;
  /** How often `du` was started. */
  measured: () => number;
}

/** Runs the board's one card at Build, whose run leaves `leaves` and ends with `firstError`; then `check`. */
async function ended(
  name: string,
  opts: { leaves: Record<string, number>; firstError: string; report?: "success"; failFirstWrite?: boolean },
  check: (s: Stalled) => Promise<void> | void,
): Promise<void> {
  const dir = await installedProject(name, { installGiB: 5 });
  made.push(dir);
  const bin = scratch(`${name}-bin`);
  const realDu = execFileSync("sh", ["-c", "command -v du"], { encoding: "utf8" }).trim();
  script(bin, `echo ran >> "${bin}/du.log"\nexec ${realDu} "$@"`);
  let workdir = "";
  const launcher = fakeLauncher({
    pidOf,
    onLaunch: (request) => {
      assert.ok(request.workdir);
      workdir = request.workdir;
      fill(workdir, opts.leaves);
    },
  });
  const store = makeReportStore();
  made.push(store.stateDir);
  const d = await raiseDriver(dir, { hostGiB: 32, launcher, ...(opts.report === undefined ? {} : { reports: store.reader }) });
  const PATH = process.env.PATH;
  process.env.PATH = `${bin}:${PATH}`;
  try {
    await d.engine.tick();
    assert.equal(launcher.launches.length, 1);
    if (opts.report !== undefined) store.write(launcher.launches[0]!.reportSessionId, { outcome: opts.report, summary: "It is built." });
    launcher.end(0, { exitCode: 1, firstError: opts.firstError, endedAt: d.clock() });
    if (opts.failFirstWrite === true) {
      const writeFenced = d.board.writeFenced;
      d.board.writeFenced = () => {
        d.board.writeFenced = writeFenced;
        return Promise.reject(new Error("the board is busy"));
      };
      await d.engine.tick().catch(() => undefined);
      assert.equal(d.board.writeFenced, writeFenced, "the first write was tried, and failed");
    }
    await d.engine.tick();
    const stalls = (await d.board.listEvents({ cardId: d.cardId })).filter((e) => e.kind === "card-stalled");
    const reason = stalls.length === 0 ? null : ((stalls[0]!.payload as { reason: string }).reason);
    const log = path.join(bin, "du.log");
    await check({ d, workdir, reason, measured: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").length : 0) });
  } finally {
    process.env.PATH = PATH;
    await d.close();
  }
}

const LEAVES = { "target/CACHEDIR.TAG": 43, "target/debug/deps/tally": 3_000_000, "crates/tally/main.rs": 1_200_000, "README.md": 10 };

test("S7: a run past a 1 MiB ceiling stalls its card, naming the ceiling, target/ first, the rm command and the retry; every file is still there", async () => {
  await ended("s7", { leaves: LEAVES, firstError: breach(4_300_000, 1048576) }, async ({ d, workdir, reason, measured }) => {
    assert.ok(reason !== null, "the card stalled");
    const start =
      `the run was stopped at its size ceiling of 1 MiB ${COUNTED}. Largest folders in ${workdir}: target/ 3 MB, crates/ 1 MB. ` +
      `target/ is build output: remove it with rm -r ${workdir}/target, then run nexus transit retry 1. `;
    assert.equal(reason.slice(0, start.length), start);
    // What the reason said before is still there, after it.
    assert.ok(reason.slice(start.length).includes(`ended with exit code 1: ${breach(4_300_000, 1048576)}`), reason);
    assert.equal(measured(), 1);
    for (const [name, bytes] of Object.entries(LEAVES)) assert.equal(fs.statSync(path.join(workdir, name)).size, bytes, name);
    const card = (await d.board.listCards()).find((c) => c.cardId === d.cardId)!;
    assert.deepEqual([card.stage, card.status], ["Build", "stalled"]);
  });
});

test("S7: a reap whose write fails is retried without measuring again, with the same reason", async () => {
  await ended("s7-again", { leaves: LEAVES, firstError: breach(4_300_000, 1048576), failFirstWrite: true }, ({ workdir, reason, measured }) => {
    assert.ok(reason !== null);
    assert.ok(reason.startsWith(`the run was stopped at its size ceiling of 1 MiB ${COUNTED}. Largest folders in ${workdir}: target/ 3 MB`), reason);
    assert.equal(reason.split("size ceiling").length, 2, "said once");
    assert.equal(measured(), 1);
  });
});

const sizes = (over: Partial<FolderSizes> = {}): FolderSizes => ({
  folders: [
    { name: "target", bytes: 80_000_000_000, buildOutput: true },
    { name: ".git", bytes: 210_000_000, buildOutput: false },
    { name: "crates", bytes: 12_000_000, buildOutput: false },
  ],
  totalBytes: 81_000_000_000,
  problem: null,
  ...over,
});
const text = (over: Partial<Parameters<typeof sizeStopText>[0]> = {}): string =>
  sizeStopText({ stop: { observedBytes: HUNDRED_GIB + 1, ceilingBytes: HUNDRED_GIB }, workspace: "/w/c1", sizes: sizes(), cardNumber: 7, ...over });
const HEAD = `the run was stopped at its size ceiling of 100 GiB ${COUNTED}. `;

test("S8: the words of each case", () => {
  const largest = "Largest folders in /w/c1: target/ 80.0 GB, .git/ 210 MB, crates/ 12 MB";
  const remove = "target/ is build output: remove it with rm -r /w/c1/target, then run nexus transit retry 7";
  assert.equal(text(), `${HEAD}${largest}. ${remove}`);

  // The largest folder is no build output: no command removes it.
  const data = sizes({ folders: [{ name: "data", bytes: 80e9, buildOutput: false }, { name: "target", bytes: 9e9, buildOutput: true }] });
  assert.equal(text({ sizes: data }), `${HEAD}Largest folders in /w/c1: data/ 80.0 GB, target/ 9.0 GB. Look in /w/c1/data and remove what is not needed, then run nexus transit retry 7`);

  // Under half the ceiling: the size was elsewhere. Half of it is not under.
  const elsewhere =
    "Most of the size was in the run's own home and temporary folders, which the next run starts without: run nexus transit retry 7, and raise the ceiling in the stage's capsule manifest if it stops here again";
  assert.equal(text({ sizes: sizes({ totalBytes: HUNDRED_GIB / 2 - 1 }) }), `${HEAD}${largest}. ${elsewhere}`);
  assert.equal(text({ sizes: sizes({ totalBytes: HUNDRED_GIB / 2 }) }), `${HEAD}${largest}. ${remove}`);
  assert.equal(text({ sizes: { folders: [], totalBytes: 4096, problem: null } }), HEAD + elsewhere);

  // Not whole: the folders it has, and no claim about where the rest was.
  assert.equal(text({ sizes: sizes({ totalBytes: null, problem: "du was stopped after 10 s" }) }), `${HEAD}${largest} (du was stopped after 10 s, so there may be larger ones). ${remove}`);
  assert.equal(text({ sizes: sizes({ totalBytes: 1e9, problem: "du failed" }) }), `${HEAD}${largest} (du failed, so there may be larger ones). ${remove}`);
  assert.equal(
    text({ sizes: { folders: [], totalBytes: null, problem: "du was not found" } }),
    `${HEAD}The folders in /w/c1 could not be measured: du was not found. Look in /w/c1 and remove what is not needed, then run nexus transit retry 7`,
  );

  // No work folder, and a line without the numbers.
  assert.equal(text({ workspace: null, sizes: null }), `${HEAD}The run had no work folder that nexus can measure: run nexus transit retry 7`);
  assert.equal(text({ stop: { observedBytes: null, ceilingBytes: null } }), `the run was stopped at its size ceiling ${COUNTED}. ${largest}. ${remove}`);

  // The path in the command is quoted for a shell.
  const spaced = sizes({ folders: [{ name: "my target", bytes: 80e9, buildOutput: true }] });
  assert.match(text({ sizes: spaced }), /remove it with rm -r '\/w\/c1\/my target', then/);
});

test("S8: sizeStopOf reads mur's line, and no other", () => {
  assert.deepEqual(sizeStopOf(breach(43060742208, 42949672960)), { observedBytes: 43060742208, ceilingBytes: 42949672960 });
  assert.deepEqual(sizeStopOf("error[E-RUN-013]: too large"), { observedBytes: null, ceilingBytes: null });
  for (const line of [null, "", "error[E-RUN-012]: it grew to 2 bytes, past the 1 byte ceiling", `note: ${breach(2, 1)}`]) assert.equal(sizeStopOf(line), null, String(line));
});

test("S9: the three largest folders, a name with a space whole, a link to / not followed, build output by its marker", async () => {
  const dir = scratch("s9");
  fill(dir, { "my data/a": 4_000_000, "target/.rustc_info.json": 3_000_000, "docs/b": 2_000_000, "small/c": 10_000, "top-level-file": 9_000_000 });
  // A marker deeper down does not make its parent build output.
  fill(dir, { "my data/deep/CACHEDIR.TAG": 43 });
  fs.symlinkSync("/", path.join(dir, "root"));
  const before = files(path.join(dir, "my data"));
  const found = await largestFolders(dir);
  assert.equal(found.problem, null);
  assert.deepEqual(found.folders.map((f) => [f.name, f.buildOutput]), [["my data", false], ["target", true], ["docs", false]]);
  assert.ok(found.folders[0]!.bytes >= 4_000_000 && found.folders[0]!.bytes < 5_000_000, String(found.folders[0]!.bytes));
  assert.ok(found.totalBytes! >= 18_000_000 && found.totalBytes! < 25_000_000, String(found.totalBytes));
  assert.deepEqual(files(path.join(dir, "my data")), before);
});

test("S9: a du that hangs is killed at the limit, and the folder it printed is kept", async () => {
  assert.equal(FOLDER_SIZES_TIMEOUT_MS, 10_000);
  const dir = scratch("s9-hang");
  fill(dir, { "target/CACHEDIR.TAG": 43 });
  const bin = scratch("s9-hang-bin");
  // The line it was stopped in has no end, and does not count.
  const du = script(bin, `echo $$ > "${bin}/pid"\nfor d; do :; done\nprintf '2048\\t%s/target\\n9999999\\t%s/cra' "$d" "$d"\nexec sleep 60`);
  const started = Date.now();
  const found = await largestFolders(dir, { du, timeoutMs: 1000 });
  assert.ok(Date.now() - started < 20_000);
  assert.deepEqual(found, { folders: [{ name: "target", bytes: 2048 * 1024, buildOutput: true }], totalBytes: null, problem: "du was stopped after 1 s" });
  const pid = Number(fs.readFileSync(path.join(bin, "pid"), "utf8"));
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "no process is left");
});

test("S9: a du that is missing or fails still gives the ceiling and the retry", async () => {
  const dir = scratch("s9-fail");
  const bin = scratch("s9-fail-bin");
  const failing = script(bin, "echo 'du: it broke' >&2\nexit 1");
  const cases: [string, FolderSizes][] = [
    ["du was not found", await largestFolders(dir, { du: path.join(bin, "no-such-du") })],
    ["du failed: du: it broke", await largestFolders(dir, { du: failing })],
  ];
  for (const [problem, found] of cases) {
    assert.deepEqual(found, { folders: [], totalBytes: null, problem });
    const said = text({ workspace: dir, sizes: found });
    assert.ok(said.startsWith(`${HEAD}The folders in ${dir} could not be measured: ${problem}. `), said);
    assert.ok(said.endsWith("run nexus transit retry 7"), said);
  }
  // A work folder that is gone.
  const gone = await largestFolders(path.join(dir, "gone"));
  assert.deepEqual([gone.folders, gone.totalBytes], [[], null]);
  assert.match(gone.problem!, /^du failed: /);
  // Some lines and a failure: the lines count, the failure is told.
  const partly = script(bin, `for d; do :; done\nprintf 'not a line\\n0\\t%s/empty\\n1000\\t%s/kept\\n2000\\t%s\\n' "$d" "$d" "$d"\nexit 1`);
  assert.deepEqual(await largestFolders(dir, { du: partly }), { folders: [{ name: "kept", bytes: 1_024_000, buildOutput: false }], totalBytes: 2_048_000, problem: "du failed" });
});

test("S10: another error is not measured, and its reason is as it was", async () => {
  const other = "error[E-RUN-012]: the run was refused";
  await ended("s10-other", { leaves: LEAVES, firstError: other }, ({ d, reason, measured }) => {
    const id = (d.launcher.launches[0]!.runId as { formationId: string }).formationId;
    assert.equal(reason, `run ${id} ended with exit code 1: ${other}`);
    assert.equal(measured(), 0);
  });
});

test("S10: a run that filed a success report is not measured, also when its process ended with E-RUN-013", async () => {
  await ended("s10-success", { leaves: LEAVES, firstError: breach(4_300_000, 1048576), report: "success" }, async ({ d, reason, measured }) => {
    assert.equal(reason, null);
    assert.equal(measured(), 0);
    assert.deepEqual((await d.board.listReports(d.cardId)).map((r) => [r.outcome, r.summary]), [["success", "It is built."]]);
  });
});
