// `nexus attach` through the real src/index.ts, over a stub `mur` and a loopback door, run
// from an empty folder with stdin not a terminal. None of the runs writes anything, so
// they share one fixture and run at once, except the listing that reads a prompt.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { savePresentationHistory } from "../src/presentationHistory.js";
import { psFormationEntry, installMurStub, runningCapsule, type InstalledMurStub } from "./support/murStub.js";
import { formationId } from "./support/capsuleRecord.js";
import { startFakeDoor, type FakeDoor } from "./support/fakeDoor.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENTRY = path.join(ROOT, "src", "index.ts");
const TSX = import.meta.resolve("tsx");
const FRM = formationId("d");
const TOKEN = "mdt_attach_token_0123456789abcdef";
const id = (tail: string) => "ses_" + tail.padStart(32, "0");
// mur's order is session id descending, so these are @1 to @5.
const SOLO = id("5abcd");
const MEMBER = id("4beef");
const LEAD = id("3feed");
const DOORLESS = id("2abcd");
const QUIET = id("1cafe");
const PROMPT = "Fix the flaky login test that fails every third run on the build machine and then some";
const USAGE =
  "Usage\n" +
  "  $ nexus attach              List the capsules running on this machine\n" +
  "  $ nexus attach <session>    Open a window on one: @1, a ses_ id, or its last 4 or more characters\n";

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

let home: string;
let cwd: string;
let project: string;
let door: FakeDoor;
const stubs: InstalledMurStub[] = [];

function nexus(stub: InstalledMurStub, ...args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", TSX, ENTRY, ...args], {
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

const record = (sessionId: string, overrides: object) =>
  runningCapsule({
    session_id: sessionId,
    records_dir: path.join(home, "r", sessionId),
    workdir: project,
    capsule_name: "coder",
    ...overrides,
  });

function teamRecords(): object[] {
  return [
    record(MEMBER, { url: "127.0.0.1:9", formation_id: FRM, formation_member: "worker" }),
    record(LEAD, { url: "127.0.0.1:9", formation_id: FRM, formation_member: "lead", formation_entry: true }),
  ];
}
const census = { formations: [psFormationEntry(FRM, { listed: 2, entryMember: "lead" })] };

type Name =
  | "list" | "teamsOnly" | "nothing" | "nothingNamed" | "cannotList" | "ambiguous" | "unknown" | "zero" | "high"
  | "short" | "address" | "doorless" | "quiet" | "member" | "noTerminal" | "two" | "flag" | "help" | "shortHelp";
let runs: Record<Name, Run>;

before(async () => {
  home = mkdtempSync(path.join(tmpdir(), "nexus-attach-home-"));
  cwd = mkdtempSync(path.join(tmpdir(), "nexus-attach-cwd-"));
  project = mkdtempSync(path.join(tmpdir(), "nexus-attach-project-"));
  door = await startFakeDoor({
    sessionId: SOLO,
    token: TOKEN,
    tasks: [{ id: "tsk_1", contextId: "ctx_solo", state: "TASK_STATE_COMPLETED" }],
  });
  savePresentationHistory(project, "ctx_solo", [
    { id: "u-1", role: "user", text: PROMPT },
    { id: "a-tsk_1", role: "agent", taskId: "tsk_1", finalState: "completed", items: [] },
  ]);
  const [mur, teams, empty, broken] = [installMurStub(), installMurStub(), installMurStub(), installMurStub({
    commands: { ps: { exit: 1, stderr: "error[E-RUN-028]: the records could not be read\n" } },
  })];
  stubs.push(mur, teams, empty, broken);
  mur.setRunning(
    [
      record(SOLO, { url: door.url.replace(/^http:\/\//, "") }),
      ...teamRecords(),
      record(DOORLESS, { url: null }),
      record(QUIET, { url: "127.0.0.1:9", status: "unreachable" }),
    ],
    census,
  );
  mur.setToken(SOLO, TOKEN);
  teams.setRunning(teamRecords(), census);

  const invocations: Record<Exclude<Name, "list">, Promise<Run>> = {
    teamsOnly: nexus(teams, "attach"),
    nothing: nexus(empty, "attach"),
    nothingNamed: nexus(empty, "attach", "@1"),
    cannotList: nexus(broken, "attach"),
    ambiguous: nexus(mur, "attach", "abcd"),
    unknown: nexus(mur, "attach", "zzzz"),
    zero: nexus(mur, "attach", "@0"),
    high: nexus(mur, "attach", "@99"),
    short: nexus(mur, "attach", "bcd"),
    address: nexus(mur, "attach", "127.0.0.1:9"),
    doorless: nexus(mur, "attach", "@4"),
    quiet: nexus(mur, "attach", "cafe"),
    member: nexus(mur, "attach", "beef"),
    noTerminal: nexus(mur, "attach", "@1"),
    two: nexus(mur, "attach", "@1", "@2"),
    flag: nexus(mur, "attach", "--json"),
    help: nexus(mur, "attach", "--help"),
    shortHelp: nexus(mur, "attach", "-h"),
  };
  const names = Object.keys(invocations) as (keyof typeof invocations)[];
  const results = await Promise.all(names.map((name) => invocations[name]));
  runs = Object.fromEntries(names.map((name, i) => [name, results[i]])) as Record<Name, Run>;
  // Alone, after the others: it asks the door for a first prompt and gives up after two seconds,
  // which a host busy starting the other runs can use up.
  runs.list = await nexus(mur, "attach");
});

after(async () => {
  // Restored in reverse, so $PATH comes back as it was.
  for (const stub of stubs.reverse()) stub.restore();
  await door?.close();
  for (const dir of [home, cwd, project]) if (dir) rmSync(dir, { recursive: true, force: true });
});

const AGE = "\\d+d ago";
const rowPattern = (ordinal: number, sessionId: string, folder: string) =>
  `@${ordinal}  ${sessionId}  coder@0\\.1\\.0  ${folder.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}  ${AGE}`;

describe("S2: nexus attach lists", () => {
  test("S2: standalone capsules in mur's order, the unreachable marked, no member rows, then the teams", () => {
    const run = runs.list;
    assert.equal(run.code, 0, run.stderr);
    const lines = run.stdout.trimEnd().split("\n");
    assert.match(lines[0], new RegExp(`^${rowPattern(1, SOLO, project)}  ${PROMPT.slice(0, 59)}…$`));
    assert.match(lines[1], new RegExp(`^${rowPattern(4, DOORLESS, project)}  unreachable: it has no door$`));
    assert.match(lines[2], new RegExp(`^${rowPattern(5, QUIET, project)}  unreachable: mur could not confirm it is serving its session$`));
    assert.equal(lines.length, 6, run.stdout);
    assert.deepEqual(lines.slice(3, 5), ["", "Teams running on this machine:"]);
    assert.ok(lines[5].startsWith("  lead (lead), worker — ") && lines[5].endsWith(`(nexus --formation ${FRM})`), lines[5]);
    assert.ok(!run.stdout.includes(MEMBER) && !run.stdout.includes(LEAD), run.stdout);
    assert.ok(!(run.stdout + run.stderr).includes(TOKEN), "no token");
    assert.deepEqual(readdirSync(cwd), [], "nothing written where nexus ran");
  });

  test("S2: only teams, and nothing at all", () => {
    assert.equal(runs.teamsOnly.code, 0, runs.teamsOnly.stderr);
    assert.match(runs.teamsOnly.stdout, /^No capsule outside a team is running on this machine\.\n\nTeams running on this machine:\n/);
    assert.equal(runs.nothing.code, 0, runs.nothing.stderr);
    assert.equal(runs.nothing.stdout, "No capsule is running on this machine.\n");
  });

  test("S2: a mur that cannot list", () => {
    const run = runs.cannotList;
    assert.equal(run.code, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /^nexus attach needs the capsules running on this machine, and cannot list them\.\n/);
    assert.match(run.stderr, /could not answer/);
  });
});

/** A refusal's message line, after checking it exited 1 with nothing on stdout. */
function refusal(run: Run): string[] {
  assert.equal(run.code, 1, run.stderr);
  assert.equal(run.stdout, "");
  assert.ok(!run.stderr.includes(TOKEN));
  return run.stderr.trimEnd().split("\n");
}

describe("S4: a name that names no one capsule", () => {
  test("S4: ambiguous lists the matches, without prompts", () => {
    const lines = refusal(runs.ambiguous);
    assert.equal(lines[0], "nexus attach: 'abcd' matches 2 running capsules: give more characters");
    assert.equal(lines.length, 3);
    assert.match(lines[1], new RegExp(`^  ${rowPattern(1, SOLO, project)}$`));
    assert.match(lines[2], new RegExp(`^  ${rowPattern(4, DOORLESS, project)}  unreachable: it has no door$`));
  });

  test("S4: unknown and @99 list every standalone capsule", () => {
    for (const [run, name] of [[runs.unknown, "zzzz"], [runs.high, "@99"]] as const) {
      const lines = refusal(run);
      assert.equal(lines[0], `nexus attach: '${name}' names no running capsule`);
      assert.deepEqual(lines.slice(1).map((l) => l.split("  ")[2]), [SOLO, DOORLESS, QUIET]);
    }
  });

  test("S4: @0, a short suffix, a host:port and nothing running", () => {
    assert.deepEqual(refusal(runs.zero), ["nexus attach: '@0' is not an ordinal: use @1, @2, …"]);
    assert.deepEqual(refusal(runs.short), ["nexus attach: 'bcd' is too short to name a session: give at least its last 4 characters"]);
    assert.deepEqual(refusal(runs.address), [
      "nexus attach: '127.0.0.1:9' is not a session name: use @1, a ses_ id, or its last 4 or more characters",
    ]);
    assert.deepEqual(refusal(runs.nothingNamed), ["nexus attach: No capsule is running on this machine."]);
  });
});

describe("S5: a capsule that cannot be attached to", () => {
  test("S5: no door, not answering, and a team member", () => {
    assert.deepEqual(refusal(runs.doorless), [`nexus attach: ${DOORLESS} cannot be attached to: it has no door`]);
    assert.deepEqual(refusal(runs.quiet), [`nexus attach: ${QUIET} cannot be attached to: it is not answering`]);
    assert.deepEqual(refusal(runs.member), [
      `nexus attach: ${MEMBER} is worker of team ${FRM}. To watch or steer it: nexus --formation ${FRM}`,
    ]);
  });
});

describe("S6: no terminal, usage and help", () => {
  test("S6: no terminal opens nothing", () => {
    const run = runs.noTerminal;
    assert.equal(run.code, 2, run.stderr);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr, "nexus: the nexus window needs a terminal, and stdin or stdout is not one; nothing was started\n");
  });

  test("S6: two names or an unknown option is the usage, exit 2", () => {
    for (const run of [runs.two, runs.flag]) {
      assert.equal(run.code, 2);
      assert.equal(run.stdout, "");
      assert.equal(run.stderr, USAGE);
    }
  });

  test("S6: --help and -h print the usage, exit 0", () => {
    for (const run of [runs.help, runs.shortHelp]) {
      assert.equal(run.code, 0);
      assert.equal(run.stdout, USAGE);
    }
  });
});
