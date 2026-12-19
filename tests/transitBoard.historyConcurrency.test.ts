// S3: a daemon-like ticker committing per pass and a person running 50 `mv`
// commands at once, on one board, in two processes. Every mv lands in a commit
// of its own, every tick commit is counted, and the lease file stays stock
// SQLite. The control runs the same with no busy retries, and the same checker
// must report the lost moves.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard, type BusyPolicy } from "../src/transit/board/index.js";
import { doltLog, rawCount } from "./support/transitBoard.js";
import { makeRunProject } from "./support/transitRun.js";

const SUPPORT = path.join(path.dirname(fileURLToPath(import.meta.url)), "support");
const BUSY_TEXT = "the board database stayed busy";

interface TickerCounts {
  passes: number;
  acked: number;
  writeFailures: number;
  commits: number;
  nullCommits: number;
  commitFailures: number;
  gcCollected: number;
  gcBusy: number;
  gcFailures: number;
}

interface MoverLine {
  k: number;
  code: number;
  out: string;
  err: string;
}

function runChild(script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(SUPPORT, script), ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(out) : reject(new Error(`${script} exited ${code}: ${err}`))));
  });
}

interface Outcome {
  dir: string;
  ticker: TickerCounts;
  movers: MoverLine[];
}

async function race(busy: Partial<BusyPolicy>): Promise<Outcome> {
  const project = makeRunProject({
    stages: ["Inbox", "Next", "P", "Q"].map((name) => ({ name, roster: null })),
    workspace: "none",
  });
  const board = await openBoard({ projectDir: project.dir });
  try {
    await board.write((tx) => {
      for (let k = 1; k <= 50; k++) tx.createCard({ title: `card ${k}`, stage: "Inbox" });
      for (let k = 51; k <= 55; k++) tx.createCard({ title: `card ${k}`, stage: "P" });
    });
  } finally {
    await board.close();
  }
  const stopFile = path.join(project.dir, "stop");
  const busyJson = JSON.stringify(busy);
  const ticker = runChild("historyTicker.ts", [project.dir, stopFile, busyJson]);
  // Give the ticker its first passes before the person starts.
  await new Promise((r) => setTimeout(r, 300));
  let movers: MoverLine[];
  try {
    movers = (await runChild("historyMover.ts", [project.dir, busyJson]))
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as MoverLine);
  } finally {
    fs.writeFileSync(stopFile, "");
  }
  return { dir: project.dir, ticker: JSON.parse((await ticker).trim()) as TickerCounts, movers };
}

/** Every way the outcome falls short of "each mv landed once, in a commit of its own; every tick commit counted". */
async function check({ dir, ticker, movers }: Outcome): Promise<string[]> {
  const problems: string[] = [];
  const board = await openBoard({ projectDir: dir, history: { mode: "deferred", action: "check", actor: "the test" } });
  let stages: Map<number, string>;
  let n: string | null;
  try {
    if ((await board.commitPending()) !== null) problems.push("changes were left uncommitted after both processes ended");
    stages = new Map((await board.listCards()).map((c) => [c.number, c.stage]));
    const tracked = (await board.listCards()).find((c) => c.number === 51)!;
    n = (await board.getFields(tracked.cardId)).find((f) => f.name === "n")?.value ?? null;
  } finally {
    await board.close();
  }
  const { contentFile, leaseFile } = board.paths;
  if (rawCount(contentFile, "SELECT count(*) FROM dolt_status") !== 0) problems.push("dolt_status is not empty");
  const log = doltLog(contentFile).map((c) => c.message);
  for (let k = 1; k <= 50; k++) {
    const line = movers.find((m) => m.k === k);
    if (line?.code !== 0) problems.push(`mv ${k} exited ${line?.code}: ${line?.err.trim()}`);
    else if (!line.out.includes(`card ${k} moved from Inbox to Next`)) problems.push(`mv ${k} said: ${line.out.trim()}`);
    if (stages.get(k) !== "Next") problems.push(`card ${k} is in ${stages.get(k)}, not Next`);
    const commits = log.filter((m) => m.startsWith("mv (") && m.split("\n")[0].includes(`: card ${k} moved Inbox→Next`));
    if (commits.length !== 1) problems.push(`card ${k}'s move is in ${commits.length} commits`);
  }
  const mvCommits = log.filter((m) => m.startsWith("mv (")).length;
  if (mvCommits !== 50) problems.push(`${mvCommits} mv commits, not 50`);
  const tickCommits = log.filter((m) => m.startsWith("tick (daemon dmn_test):")).length;
  if (tickCommits !== ticker.commits) problems.push(`${tickCommits} tick commits, the ticker made ${ticker.commits}`);
  if (n !== String(ticker.acked)) problems.push(`card 51's n is ${n}, the ticker acknowledged ${ticker.acked} passes`);
  if (ticker.gcCollected + ticker.gcBusy < 1) problems.push("no GC ran");
  if (fs.readFileSync(leaseFile).subarray(0, 16).toString("latin1") !== "SQLite format 3\0") problems.push("leases.sqlite is not stock SQLite");
  if (fs.readFileSync(contentFile).subarray(0, 4).toString("latin1") !== "CTLD") problems.push("content.doltlite does not start CTLD");
  return problems;
}

test("S3: 50 mv commands beside a committing ticker each land in one commit of their own; every tick commit is counted", async () => {
  const started = performance.now();
  const outcome = await race({});
  console.log(`real: ${Math.round(performance.now() - started)} ms, ticker ${JSON.stringify(outcome.ticker)}`);
  const problems = await check(outcome);
  assert.deepEqual(problems, [], `ticker: ${JSON.stringify(outcome.ticker)}`);
  assert.ok(outcome.ticker.commits > 0, JSON.stringify(outcome.ticker));
  assert.equal(outcome.ticker.writeFailures + outcome.ticker.commitFailures, 0, JSON.stringify(outcome.ticker));
});

test("S3 control: with no busy retries the same checker reports a lost mv, with the busy error and no commit", async () => {
  const outcome = await race({ maxAttempts: 1, busyTimeoutMs: 0 });
  const problems = await check(outcome);
  console.log(`control: ${problems.length} problems, first: ${problems[0]}`);
  if (problems.length === 0) assert.fail("control did not go red: the concurrency result proves nothing");
  const busy = outcome.movers.filter((m) => m.code === 1 && m.err.includes(BUSY_TEXT));
  assert.ok(busy.length > 0, `no mv failed busy: ${problems.join("; ")}`);
  for (const { k } of busy) {
    assert.ok(problems.includes(`card ${k} is in Inbox, not Next`), `card ${k} moved anyway: ${problems.join("; ")}`);
    assert.ok(problems.includes(`card ${k}'s move is in 0 commits`), problems.join("; "));
  }
});
