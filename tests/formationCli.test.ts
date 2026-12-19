import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { psFormationEntry, installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { formationId } from "./support/capsuleRecord.js";

// The real entry point, run the way scripts/run-tests.mjs runs a test file: the tsx in
// node_modules/.bin, stdin not a terminal, a temp HOME and a stub `mur` first on $PATH.
// Its cwd is an empty temp directory rather than the repo root, which keeps a
// murmur.yaml of its own, so "no manifest was written" can be seen. None of these runs
// writes anything, so they share one fixture and run at once, each test asserting on
// its own run; the piped `--resume` gets a stub of its own, a fresh copy of the records.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TSX = path.join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsx.cmd" : "tsx");
const ENTRY = path.join(ROOT, "src", "index.ts");
const FRM = formationId("e");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

let home: string;
let cwd: string;
// The stub the `--formation` runs ask, and the one the piped `--resume` asks.
let mur: InstalledMurStub;
let resumeMur: InstalledMurStub;

/** Runs nexus with `stub` first on $PATH. */
function nexus(stub: InstalledMurStub, ...args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(TSX, [ENTRY, ...args], {
      cwd,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${path.dirname(stub.bin)}${path.delimiter}${process.env.PATH ?? ""}`,
        NODE_TEST_CONTEXT: undefined,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c: string) => { stdout += c; });
    child.stderr.setEncoding("utf8").on("data", (c: string) => { stderr += c; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`nexus ${args.join(" ")} did not exit within 50s\n${stdout}\n${stderr}`));
    }, 50_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

// Two members of one team and a standalone capsule, as `mur ps --json` lists them:
// newest session id first. A member whose process is gone (pid 0x7fffffff) is not in
// it — `mur ps --json` leaves such a record out — so nexus never sees it.
function listMachine(stub: InstalledMurStub): void {
  stub.setRunning([
    runningCapsule({
      session_id: "ses_work",
      url: "localhost:41002",
      capsule_name: "demo-worker",
      formation_id: FRM,
      formation_member: "worker",
      records_dir: path.join(home, "r", "ses_work"),
    }),
    runningCapsule({
      session_id: "ses_solo",
      url: "localhost:42000",
      capsule_name: "solo",
      capsule_version: "1.0.0",
      records_dir: path.join(home, "r", "ses_solo"),
    }),
    runningCapsule({
      session_id: "ses_lead",
      url: "localhost:41001",
      capsule_name: "demo-lead",
      formation_id: FRM,
      formation_member: "lead",
      formation_entry: true,
      records_dir: path.join(home, "r", "ses_lead"),
    }),
  ], {
    formations: [
      psFormationEntry(FRM, {
        listed: 2,
        entryMember: "lead",
        notListed: [{ session_id: "ses_rev", formation_member: "reviewer", reason: "gone_without_ending", record_kept: true }],
        searchedRoots: 1,
        unreadableRoots: 0,
      }),
    ],
  });
}

function noManifestWritten(): void {
  assert.ok(!existsSync(path.join(cwd, "murmur.yaml")), "no murmur.yaml in the cwd");
  assert.ok(!existsSync(path.join(home, "murmur.yaml")), "no murmur.yaml in HOME");
  assert.deepEqual(readdirSync(cwd), [], "nothing at all written to the cwd");
}

const UNKNOWN = formationId("0");
let runs: { show: Run; unknown: Run; combined: Run; bare: Run; resume: Run };

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "nexus-formation-home-"));
  cwd = mkdtempSync(path.join(tmpdir(), "nexus-formation-cwd-"));
  mur = installMurStub();
  resumeMur = installMurStub();
  listMachine(mur);
  listMachine(resumeMur);
  const [show, unknown, combined, bare, resume] = await Promise.all([
    nexus(mur, "--formation", FRM),
    nexus(mur, "--formation", UNKNOWN),
    nexus(mur, "--formation", FRM, "--resume"),
    nexus(mur, "--formation"),
    nexus(resumeMur, "--resume"),
  ]);
  runs = { show, unknown, combined, bare, resume };
});

after(() => {
  // Installed second, restored first, so $PATH comes back as it was.
  resumeMur?.restore();
  mur?.restore();
  if (home) rmSync(home, { recursive: true, force: true });
  if (cwd) rmSync(cwd, { recursive: true, force: true });
});

describe("S7: nexus --formation, piped", () => {
  test("lists both members by name, the lead marked, with what they run and running, then the ended one with its reason, and writes no manifest", () => {
    const run = runs.show;
    assert.equal(run.code, 0, run.stderr);
    assert.deepEqual(run.stdout.trimEnd().split("\n"), [
      `Team ${FRM}: 2 running · 1 ended`,
      "  lead (lead)  demo-lead@0.1.0    running  ses_lead  localhost:41001",
      "  worker       demo-worker@0.1.0  running  ses_work  localhost:41002",
      "  reviewer     ended  ses_rev  it recorded no end: it was killed outright, its records could not be read, or it never wrote one",
      "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.",
    ]);
    assert.ok(run.stdout.split("\n").some((l) => l.startsWith("  lead (lead)  demo-lead@0.1.0")), run.stdout);
    assert.doesNotMatch(run.stdout, /solo/);
    assert.equal(run.stderr, "");
    noManifestWritten();
  });

  test("an unknown id exits 1 with the message on stderr and nothing on stdout", () => {
    const run = runs.unknown;
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, new RegExp(`^No team frm_0{32} is running on this machine: it has ended, or it never ran here\\.\\n`));
    assert.ok(run.stderr.includes(`(nexus --formation ${FRM})`), "and names the team that is running");
    noManifestWritten();
  });

  test("--formation with --resume exits 1 with the combination message", () => {
    const run = runs.combined;
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.equal(
      run.stderr,
      "--formation cannot be combined with --url, --resume or --continue: it only shows a running team.\n",
    );
    noManifestWritten();
  });

  test("a bare --formation exits 1 asking for a team id", () => {
    const run = runs.bare;
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^nexus --formation needs a team id \(frm_…\)\.\nTeams running on this machine:\n/);
    noManifestWritten();
  });
});

describe("S7: nexus --resume, piped, with a team running", () => {
  test("prints the Teams block first, the lead named first and marked, and names only the standalone capsule as a live capsule", () => {
    const run = runs.resume;
    assert.equal(run.code, 0, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    assert.deepEqual(lines.slice(0, 3), [
      "Teams running on this machine:",
      `  lead (lead), worker — 2 running · 1 ended  (nexus --formation ${FRM})`,
      "",
    ]);
    assert.ok(lines.some((l) => l.startsWith("  lead (lead), worker — ")), run.stdout);
    const live = lines.slice(lines.indexOf("Live capsules on this machine that no listed conversation accounts for:") + 1);
    assert.deepEqual(live, ["  solo  nexus --url localhost:42000"]);
    assert.doesNotMatch(run.stdout, /demo-lead|demo-worker/);
    assert.equal(
      resumeMur.calls().filter((argv) => argv[0] === "ps").length,
      1,
      "one listing of the machine serves the sessions, the unrecorded capsules and the teams",
    );
  });
});
