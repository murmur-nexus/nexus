// `nexus transit prove`: the proving folder is checked whole before anything is made,
// the flags' usage errors exit 2, and a canary whose steers or expectation do not hold
// is UNMET with each problem named, the coverage still printed.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { FOUR_STAGES, listAll, makeProveFixture, prove, removeMade, restoreTmp, section, useEmptyTmp, type ProveFixtureSpec } from "./support/prove.js";

after(removeMade);
afterEach(restoreTmp);

const STAGES: Record<string, unknown>[] = [
  ...FOUR_STAGES.slice(0, 3),
  { name: "Ship", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
  FOUR_STAGES[3],
];

const CANARY = `[canary]\nkind = "steered"\n`;

/** One canary file `bad` in a fixture of its own; prove refuses it with exit 1, `<file>: <problem>`, and makes nothing. */
async function refused(text: string, problem: string | RegExp, spec: Partial<ProveFixtureSpec> = {}): Promise<void> {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({ stages: STAGES, cards: { bad: text }, ...spec });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  const rel = path.relative(fx.dir, fx.card("bad"));
  const lines = run.err.trimEnd().split("\n");
  const wanted = (l: string) => (typeof problem === "string" ? l === `${rel}: ${problem}` : l.startsWith(`${rel}: `) && problem.test(l.slice(rel.length + 2)));
  assert.ok(lines.some(wanted), `no line ${String(problem)} in:\n${run.err}`);
  assert.deepEqual(listAll(tmp), [], "nothing was created");
}

test("a canary file whose TOML does not parse is refused", async () => {
  await refused(`title = "x"\n[canary\n`, /^not valid TOML at line 2/);
});

test("an id key, a missing [canary] table and unknown or misplaced keys are refused", async () => {
  await refused(`id = "crd_0192a4b8c9d07e3f8a1b2c3d4e5f6a7b"\ntitle = "x"\n${CANARY}`, /^sets "id": nexus transit prove mints a crd_ id/);
  await refused(`title = "x"\n`, "has no [canary] table");
  await refused(`title = "x"\ncolour = "red"\n${CANARY}`, `unknown key "colour"`);
  await refused(`title = "x"\njudge = "Draft"\n${CANARY}`, `key "judge" belongs in the [canary] table`);
  await refused(`title = "x"\n${CANARY}title = "y"\n`, `[canary] key "title" belongs at the top level of the card file`);
});

test("an address the preset lacks and a steer at a stage that runs nothing are refused", async () => {
  await refused(`title = "x"\n${CANARY}[[canary.steer]]\nat = "Polish"\noutcome = "success"\n`, /^\[\[canary.steer\]\] 1: "Polish" is not an address of the preset/);
  await refused(`title = "x"\n${CANARY}[[canary.steer]]\nat = "Inbox"\noutcome = "success"\n`, /^\[\[canary.steer\]\] 1: "Inbox" runs nothing \(its executor is null\)/);
  await refused(`title = "x"\n${CANARY}[[canary.person]]\nat = "Inbox"\nmove = "Nowhere"\n`, /^\[\[canary.person\]\] 1: move "Nowhere" is not an address/);
});

test("a script steer that is not success or failed is refused", async () => {
  await refused(`title = "x"\n${CANARY}[[canary.steer]]\nat = "Ship"\noutcome = "rejected"\n`, `[[canary.steer]] 1: "Ship" runs a script, whose run ends success or failed, not rejected`);
});

test("a judge that is not a capsule address, and caught_by holding success, are refused", async () => {
  const planted = (extra: string) => `title = "x"\n[canary]\nkind = "planted"\ndefect = "a typo"\n${extra}`;
  await refused(planted(`judge = "Ship"\n`), `[canary] judge "Ship" runs a script; a judge is an address that runs a capsule`);
  await refused(planted(`judge = "Review"\ncaught_by = ["rejected", "success"]\n`), "[canary] caught_by must not hold success: a judge that passes the work caught nothing");
  await refused(`title = "x"\n[canary]\nkind = "steered"\njudge = "Review"\n`, "[canary] judge is only for a planted or control canary");
  await refused(`title = "x"\n[canary]\nkind = "planted"\njudge = "Review"\n`, "[canary] a planted canary needs a defect saying what was planted");
});

test("a write that escapes the workspace or names a missing fixture is refused", async () => {
  const steer = (write: string) => `title = "x"\n${CANARY}[[canary.steer]]\nat = "Draft"\noutcome = "success"\nwrite = { ${write} }\n`;
  await refused(steer(`"../out.md" = "a.md"`), `[[canary.steer]] 1 write: the workspace path "../out.md" must not hold a .. segment`, { fixtures: { "a.md": "a\n" } });
  await refused(steer(`"/etc/out.md" = "a.md"`), `[[canary.steer]] 1 write: the workspace path "/etc/out.md" must be a relative path`, { fixtures: { "a.md": "a\n" } });
  await refused(steer(`"out.md" = "../a.md"`), `[[canary.steer]] 1 write "out.md": the fixture "../a.md" must not hold a .. segment`, { fixtures: { "a.md": "a\n" } });
  await refused(steer(`"out.md" = "missing.md"`), `[[canary.steer]] 1 write "out.md": no fixture fixtures/missing.md`, { fixtures: { "a.md": "a\n" } });
});

// 45d4bddf: a steer's commit, files and patch keys.
const GIT_CLONE: Partial<ProveFixtureSpec> = { top: { workspace_provider: { type: "git-clone", config: { repo: ".", start_point: "main" } } } };
const steerAt = (at: string, extra: string) => `title = "x"\n${CANARY}[[canary.steer]]\nat = "${at}"\noutcome = "success"\n${extra}`;

test("a steer commit in a workspace that is not a git clone, or at a mur roster, is refused", async () => {
  await refused(
    steerAt("Draft", `commit = "c"\nfiles = { "a.txt" = "a" }\n`),
    `[[canary.steer]] 1 commit: "Draft" works in a tmpdir workspace; a steer commits only in a git-clone workspace`,
  );
  await refused(
    steerAt("Panel", `commit = "c"\nfiles = { "a.txt" = "a" }\n`),
    `[[canary.steer]] 1 commit: "Panel" runs a mur roster, which has no workspace; a steer commits only in a git-clone workspace`,
    {
      ...GIT_CLONE,
      stages: [
        {
          name: "Panel",
          executor: { type: "roster", roster: { path: "proving/fixtures/team" }, template: "templates/brief.md", stage_intent: "Judge it." },
          workspace_provider: { type: "none" },
          advance_on: "executor_success",
        },
        { name: "Done", executor: null, advance_on: "manual" },
      ],
      fixtures: {
        "team/roster.yaml":
          "roster_version: 1\nmembers:\n  - name: lead\n    capsule: local/demo-lead\n    version: 0.1.0\n    entry: true\n  - name: worker\n    capsule: local/demo-worker\n    version: 0.1.0\n",
      },
    },
  );
});

test("a blank commit message, or a commit with nothing to commit, is refused", async () => {
  await refused(steerAt("Draft", `commit = "  "\nfiles = { "a.txt" = "a" }\n`), `[[canary.steer]] 1 commit must be a message that is not blank`, GIT_CLONE);
  await refused(steerAt("Draft", `commit = 3\nfiles = { "a.txt" = "a" }\n`), `[[canary.steer]] 1 commit must be a message that is not blank`, GIT_CLONE);
  const nothing = `[[canary.steer]] 1 commit needs something to commit: files or patch (a write copy is never committed)`;
  await refused(steerAt("Draft", `commit = "c"\n`), nothing, GIT_CLONE);
  await refused(steerAt("Draft", `commit = "c"\nfiles = {}\n`), nothing, GIT_CLONE);
  await refused(steerAt("Draft", `commit = "c"\nwrite = { "a.txt" = "a.txt" }\n`), nothing, { ...GIT_CLONE, fixtures: { "a.txt": "a\n" } });
});

test("files that are not a table, escape the workspace, are not text or repeat a write are refused", async () => {
  await refused(steerAt("Draft", `files = "a.txt"\n`), `[[canary.steer]] 1 files must be a table of "<workspace path>" = "<content>"`, GIT_CLONE);
  await refused(steerAt("Draft", `files = { "../a.txt" = "a" }\n`), `[[canary.steer]] 1 files: the workspace path "../a.txt" must not hold a .. segment`, GIT_CLONE);
  await refused(steerAt("Draft", `files = { "/a.txt" = "a" }\n`), `[[canary.steer]] 1 files: the workspace path "/a.txt" must be a relative path`, GIT_CLONE);
  await refused(steerAt("Draft", `files = { "a.txt" = 1 }\n`), `[[canary.steer]] 1 files "a.txt": the content must be a string`, GIT_CLONE);
  await refused(steerAt("Draft", `write = { "a.txt" = "a.md" }\nfiles = { "a.txt" = "a" }\n`), `[[canary.steer]] 1 writes "a.txt" twice (write and files)`, {
    ...GIT_CLONE,
    fixtures: { "a.md": "a\n" },
  });
});

const DELETES = "diff --git a/README.md b/README.md\ndeleted file mode 100644\n--- a/README.md\n+++ /dev/null\n@@ -1 +0,0 @@\n-# app\n";
const RENAMES = "diff --git a/a.txt b/b.txt\nsimilarity index 100%\nrename from a.txt\nrename to b.txt\n";

test("a patch that is not a path, escapes fixtures/, is missing, or deletes or renames a file is refused", async () => {
  await refused(steerAt("Draft", `patch = 1\n`), `[[canary.steer]] 1 patch must be a path under fixtures/`, GIT_CLONE);
  await refused(steerAt("Draft", `patch = "../p.patch"\n`), `[[canary.steer]] 1 patch: the fixture "../p.patch" must not hold a .. segment`, GIT_CLONE);
  await refused(steerAt("Draft", `patch = "missing.patch"\n`), `[[canary.steer]] 1 patch: no fixture fixtures/missing.patch`, { ...GIT_CLONE, fixtures: { "a.md": "a\n" } });
  await refused(steerAt("Draft", `patch = "del.patch"\n`), `[[canary.steer]] 1 patch "del.patch" deletes or renames a file; a steer's patch may only add and change files`, {
    ...GIT_CLONE,
    fixtures: { "del.patch": DELETES },
  });
  await refused(steerAt("Draft", `patch = "mv.patch"\n`), `[[canary.steer]] 1 patch "mv.patch" deletes or renames a file; a steer's patch may only add and change files`, {
    ...GIT_CLONE,
    fixtures: { "mv.patch": RENAMES },
  });
});

test("every problem of a steer's new keys is printed, not just the first", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    stages: STAGES,
    cards: { bad: steerAt("Draft", `commit = "c"\nfiles = { "../a.txt" = 1 }\npatch = "missing.patch"\n`) },
  });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  const rel = path.relative(fx.dir, fx.card("bad"));
  for (const problem of [
    `[[canary.steer]] 1 files: the workspace path "../a.txt" must not hold a .. segment`,
    `[[canary.steer]] 1 files "../a.txt": the content must be a string`,
    `[[canary.steer]] 1 patch: no fixture fixtures/missing.patch`,
    `[[canary.steer]] 1 commit: "Draft" works in a tmpdir workspace; a steer commits only in a git-clone workspace`,
  ]) {
    assert.ok(run.err.split("\n").includes(`${rel}: ${problem}`), `no ${problem} in:\n${run.err}`);
  }
  assert.deepEqual(listAll(tmp), []);
});

test("a deliverable of a kind the preset does not declare is refused", async () => {
  await refused(
    `title = "x"\n${CANARY}[[canary.steer]]\nat = "Draft"\noutcome = "success"\ndeliverables = [{ kind = "poem", uri = "p.md" }]\n`,
    `[[canary.steer]] 1 deliverables 1: kind "poem" is not one of the preset's deliverable_kinds (doc)`,
  );
});

test("a person step with both or neither of move and event is refused", async () => {
  await refused(`title = "x"\n${CANARY}[[canary.person]]\nat = "Inbox"\nmove = "Draft"\nevent = "merged"\n`, `[[canary.person]] 1 needs exactly one of "move" and "event"`);
  await refused(`title = "x"\n${CANARY}[[canary.person]]\nat = "Inbox"\n`, `[[canary.person]] 1 needs exactly one of "move" and "event"`);
});

test("an unknown depends_on name and a dependency cycle are refused", async () => {
  await refused(`title = "x"\ndepends_on = ["ghost"]\n${CANARY}`, /^depends_on names "ghost", which is not a canary in /);
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    stages: STAGES,
    cards: { a: `title = "a"\ndepends_on = ["b"]\n${CANARY}`, b: `title = "b"\ndepends_on = ["a"]\n${CANARY}` },
  });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1);
  assert.ok(run.err.includes(`${path.join("proving", "cards", "a.toml")}: depends_on makes a cycle: a → b → a`), run.err);
  assert.deepEqual(listAll(tmp), []);
});

test("every problem of every file is printed, not just the first", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({ stages: STAGES, cards: { one: `title = "x"\n`, two: `title = "y"\nhue = 1\n${CANARY}` } });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1);
  assert.deepEqual(run.err.trimEnd().split("\n"), [
    `${path.join("proving", "cards", "one.toml")}: has no [canary] table`,
    `${path.join("proving", "cards", "two.toml")}: unknown key "hue"`,
  ]);
  assert.deepEqual(listAll(tmp), []);
});

test("a preset with no proving folder, or an empty cards/ folder, is one problem line", async () => {
  let tmp = useEmptyTmp();
  const none = makeProveFixture({ stages: STAGES, cards: null, proving: false });
  let run = await prove(none.dir, ["preset.yaml"]);
  assert.equal(run.code, 1);
  assert.deepEqual(run.err.trimEnd().split("\n"), [`proving: no proving folder; a preset proves itself with proving/cards/<canary>.toml beside its preset file`]);
  assert.deepEqual(listAll(tmp), []);

  tmp = useEmptyTmp();
  const empty = makeProveFixture({ stages: STAGES, cards: {} });
  run = await prove(empty.dir, ["."]);
  assert.equal(run.code, 1);
  assert.deepEqual(run.err.trimEnd().split("\n"), [`${path.join("proving", "cards")}: holds no canary card files (<canary>.toml)`]);
  assert.deepEqual(listAll(tmp), []);
});

test("usage errors exit 2: --repeat without --live, --repeat 0, --deadline 0, no preset", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({ stages: STAGES, cards: { ok: `title = "x"\n${CANARY}` } });
  for (const [argv, wanted] of [
    [[".", "--repeat", "2"], /--repeat runs the planted and control canaries again, and only --live runs them/],
    [[".", "--live", "--repeat", "0"], /--repeat must be a whole number from 1 to 20, got "0"/],
    [[".", "--live", "--repeat", "21"], /--repeat must be a whole number from 1 to 20/],
    [[".", "--deadline", "0"], /--deadline must be a whole number from 1 up, got "0"/],
    [[], /name a preset/],
  ] as const) {
    const run = await prove(fx.dir, [...argv]);
    assert.equal(run.code, 2, `${argv.join(" ")}: ${run.err}`);
    assert.match(run.err, wanted);
    assert.match(run.err, /Run "nexus transit --help" for the full usage\./);
  }
  const json = await prove(fx.dir, [".", "--json", "--deadline", "x"]);
  assert.equal(json.code, 2);
  assert.equal(json.err, "");
  assert.equal(JSON.parse(json.out).error.code, "usage");
  assert.deepEqual(listAll(tmp), []);
});

test("an unsteered capsule stage, a steer never reached and a wrong expect are each UNMET, and coverage is still printed", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    stages: FOUR_STAGES,
    cards: {
      unsteered: `title = "Nothing steers Draft"\nstage = "Draft"\n${CANARY}`,
      "never-reached": `title = "Review is never reached"\nstage = "Draft"\n${CANARY}
[[canary.steer]]
at = "Draft"
outcome = "failed"

[[canary.steer]]
at = "Review"
outcome = "success"
`,
      "wrong-expect": `title = "It ends at Done"\nstage = "Draft"\n${CANARY}
[canary.expect]
stage = "Review"

[[canary.steer]]
at = "Draft"
outcome = "success"
summary = "drafted"

[[canary.steer]]
at = "Review"
outcome = "success"
`,
    },
  });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.err);
  const canaries = section(run.out, "canaries");
  assert.deepEqual(canaries, [
    "canaries",
    "  UNMET    never-reached  card 1  ended Draft stalled",
    "           problem: the steer at Review was never used",
    "  UNMET    unsteered      card 2  ended Draft stalled",
    "           problem: no steer for Draft (run 1)",
    "  UNMET    wrong-expect   card 3  ended Done idle",
    "           problem: expected Review, ended Done idle",
  ]);
  for (const head of ["stages: ", "outcomes: ", "loops: ", "forward exits: ", "caps: ", "gates: ", "judges"]) {
    assert.ok(run.out.includes(`\n\n${head}`), `no ${head} section in:\n${run.out}`);
  }
  assert.ok(run.out.includes("  exercised      Draft failed  2  stall\n"), run.out);
  assert.ok(run.out.includes("  not exercised  Review rejected  0  → Draft (return_to, back)\n"), run.out);
  assert.ok(run.out.includes("  no judges: no canary is planted or control\n"), run.out);
  assert.match(run.out.trimEnd().split("\n").at(-1)!, /^cleaned up /);
  assert.deepEqual(listAll(tmp), []);
});

test("a person step whose command refuses is the canary's problem, with the command's first line", async () => {
  const tmp = useEmptyTmp();
  const fx = makeProveFixture({
    stages: [FOUR_STAGES[0], { ...(FOUR_STAGES[1] as object), requires_fields: ["topic"] }, ...FOUR_STAGES.slice(2)],
    cards: {
      held: `title = "No topic"\n${CANARY}
[[canary.person]]
at = "Inbox"
move = "Draft"
`,
    },
  });
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  const rows = section(run.out, "canaries");
  assert.equal(rows[1], "  UNMET    held  card 1  ended Inbox idle");
  assert.match(rows[2], /^ {11}problem: nexus transit mv refused: /);
  assert.deepEqual(listAll(tmp), []);
});
