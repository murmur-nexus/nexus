// f369557b: the engine and `commit_identity`. After a run the card's unpushed
// commits are rewritten with the identity before the push (`commits-rewritten`),
// a rewrite that cannot be made is recorded once per reason
// (`commits-not-rewritten`) and changes nothing else, `commit_identity: false`
// behaves as before, scripts (apply, confirm_check, reverse) get the identity's
// variables, and `{{commit_identity}}` renders each of its three texts. Real
// git, real /bin/sh scripts, the in-process CLI for `mv`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { NEXUS_CO_AUTHOR, NO_COMMIT_IDENTITY_TEXT, coAuthorTrailer, renderCommitIdentity } from "../src/transit/commitIdentity.js";
import { defaultInterventionDeps } from "../src/transit/intervene/context.js";
import { formatEventLine } from "../src/transit/intervene/eventLine.js";
import { runReverseScript } from "../src/transit/intervene/reverse.js";
import type { PlannedReverse } from "../src/transit/intervene/plan.js";
import type { Preset } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  formatEntry,
  scriptEnv,
  type ConfirmCheckRequest,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";
import { cli, patchPreset, setStageKeys } from "./support/intervene.js";
import { NO_REPORT_STORE, PASSING_PREFLIGHT } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type RunProjectSpec, type StageSpec } from "./support/transitRun.js";

// Every git in this process runs without the user's own config. The global
// config names the project's identity, which the board's default author reads;
// no GIT_AUTHOR_* is set, so a script with no identity commits as git decides.
const GIT_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-identity-run-git-")));
fs.writeFileSync(path.join(GIT_HOME, "gitconfig"), "[user]\n\tname = Card Owner\n\temail = owner@example.invalid\n");
for (const name of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "TRANSIT_CO_AUTHOR"]) delete process.env[name];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: path.join(GIT_HOME, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", HOME: GIT_HOME });
const made: string[] = [GIT_HOME];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const OWNER = "Card Owner <owner@example.invalid>";
const NEXUS_LINE = coAuthorTrailer(NEXUS_CO_AUTHOR);
const CLAUDE_LINE = "Co-authored-by: Claude <noreply@anthropic.com>";
/** Evidence 4's Build script: one commit as another author, one with a co-author line of its own. */
const BUILD =
  'echo one > a.txt && git add a.txt && git -c user.name=build -c user.email=build@example.invalid commit -q -m "feat: one" && ' +
  `echo two > b.txt && git add b.txt && git commit -q -m "feat: two" -m "${CLAUDE_LINE}"`;

function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

interface World {
  repo: TestRepo;
  bare: string;
  dir: string;
  board: BoardService;
  preset: Preset;
  engine: TickEngine;
  launcher: FakeLauncher;
  cardId: string;
  clone: string;
  branch: string;
  events(kind: string): Promise<{ payload: unknown; kind: string }[]>;
  originLog(format: string): string[];
  close(): void;
}

async function world(
  name: string,
  stages: StageSpec[],
  opts: { identity?: unknown; stageKeys?: Record<string, Record<string, unknown>>; deliverableKinds?: string[]; template?: string } = {},
): Promise<World> {
  const repo = makeRepo(name);
  made.push(repo.parent);
  const base = path.join(repo.parent, "clones");
  const bare = path.join(repo.parent, "origin.git");
  const url = pathToFileURL(bare).href;
  repo.git(["clone", "-q", "--bare", repo.dir, bare], repo.parent);
  const project = makeRunProject({
    stages,
    gitClone: { repo: repo.dir, base, config: { push: "stage", origin: url } },
    ...(opts.deliverableKinds === undefined ? {} : { deliverableKinds: opts.deliverableKinds }),
    ...(opts.template === undefined ? {} : { template: opts.template }),
  });
  made.push(project.dir, project.workspaceRoot);
  if (opts.stageKeys !== undefined) setStageKeys(project.presetFile, opts.stageKeys);
  if (opts.identity !== undefined) patchPreset(project.presetFile, (_s, preset) => void (preset.commit_identity = opts.identity));
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  const launcher = fakeLauncher();
  const engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    reports: NO_REPORT_STORE,
    daemonId: dmn(1),
    preflight: PASSING_PREFLIGHT,
  });
  const [card] = await seedCards(board, [{ title: "Identity", stage: stages[0]!.name }]);
  const branch = `transit/${card.cardId}`;
  return {
    repo,
    bare,
    dir: project.dir,
    board,
    preset,
    engine,
    launcher,
    cardId: card.cardId,
    clone: path.join(base, card.cardId),
    branch,
    events: async (kind) => (await board.listEvents({ cardId: card.cardId })).filter((e) => e.kind === kind),
    originLog: (format) => repo.git(["log", "--reverse", `--format=${format}`, `main..${branch}`], bare).split("\n"),
    close: () => board.close(),
  };
}

function of<K extends TickEntry["kind"]>(entries: TickEntry[], kind: K): Extract<TickEntry, { kind: K }>[] {
  return entries.filter((e) => e.kind === kind) as Extract<TickEntry, { kind: K }>[];
}

function lines(entries: TickEntry[]): string {
  return entries.map(formatEntry).join("\n");
}

async function step(w: { engine: TickEngine }): Promise<TickEntry[]> {
  const ticked = (await w.engine.tick()).entries;
  const drained = (await w.engine.drain()).entries;
  return [...ticked, ...drained];
}

const FORMAT = "%an <%ae>|%cn <%ce>|%(trailers:key=Co-authored-by,valueonly,separator=;)";

// ── The rewrite and the push ────────────────────────────────────────────────

test("commits-rewritten comes before workspace-pushed, and the pushed commit is its `to`", async () => {
  const w = await world("identity-run-rewrite", [{ name: "Build", script: { apply: BUILD } }, { name: "Done", roster: null }]);
  try {
    const entries = await step(w);
    const [rewrote] = of(entries, "commits-rewritten");
    assert.ok(rewrote, lines(entries));
    assert.equal(rewrote.rewritten, 2);
    const [pushed] = of(entries, "pushed");
    assert.equal(pushed!.commit, rewrote.to);
    assert.ok(entries.indexOf(rewrote) < entries.indexOf(pushed!));
    assert.equal(
      formatEntry(rewrote),
      `rewrote    card 1  Build  2 commits on ${w.branch} with the board's commit identity (${rewrote.from.slice(0, 12)} → ${rewrote.to.slice(0, 12)})`,
    );

    const all = (await w.board.listEvents({ cardId: w.cardId })).map((e) => e.kind);
    assert.ok(all.indexOf("commits-rewritten") < all.indexOf("workspace-pushed"), all.join(" "));
    const [event] = await w.events("commits-rewritten");
    assert.deepEqual(event!.payload, {
      stage: "Build",
      branch: w.branch,
      from: rewrote.from,
      to: rewrote.to,
      rewritten: 2,
      author: OWNER,
      trailer: NEXUS_LINE,
      actor: dmn(1),
    });
    assert.match(formatEventLine(event as never), /commits-rewritten {2}Build · rewrote 2 commits on transit\/crd_\S+ as Card Owner <owner@example\.invalid> \(/);

    assert.deepEqual(w.originLog(FORMAT), [
      `${OWNER}|${OWNER}|Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>`,
      `${OWNER}|${OWNER}|Claude <noreply@anthropic.com>;Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>`,
    ]);
    assert.equal(w.repo.git(["config", "user.email"], w.clone), "owner@example.invalid");
    assert.equal((await w.board.getCard(w.cardId)).stage, "Done");
  } finally {
    w.close();
  }
});

test("the deliverables commit is made first, with the identity, and the rewrite takes it along", async () => {
  const w = await world(
    "identity-run-deliverables",
    [
      {
        name: "A",
        script: { apply: `echo x > x.txt && git add x.txt && git commit -q -m "feat: x" && echo "# Spec" > doc.md && echo "specification doc.md" >> "$TRANSIT_DELIVERABLES"` },
        produces: ["specification"],
      },
      { name: "Done", roster: null },
    ],
    { deliverableKinds: ["specification"], stageKeys: { A: { commit_deliverables: true } } },
  );
  try {
    const entries = await step(w);
    assert.equal(of(entries, "warning").length, 0, lines(entries));
    assert.equal(of(entries, "commits-rewritten")[0]?.rewritten, 2, lines(entries));
    assert.deepEqual(w.originLog("%s|%an"), ["feat: x|Card Owner", "transit: A deliverables for card 1|Card Owner"]);
    const [doc] = (await w.board.listDeliverables(w.cardId)).filter((d) => d.uri === "doc.md");
    assert.equal(doc!.content.gitCommit, of(entries, "pushed")[0]!.commit, "the row names the commit that went out, after the rewrite");
    assert.deepEqual(w.originLog("%(trailers:key=Co-authored-by,valueonly)").filter((l) => l !== ""), [
      "Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>",
      "Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>",
    ]);
  } finally {
    w.close();
  }
});

test("commits-not-rewritten is written once per reason; the push is still made and the card still advances", async () => {
  const detach = (file: string) => `echo "$$" > ${file} && git add ${file} && git commit -q -m ${file} && git checkout -q --detach`;
  const w = await world("identity-run-skip", [
    { name: "A", script: { apply: detach("a.txt") } },
    { name: "B", script: { apply: detach("b.txt") } },
    { name: "Done", roster: null },
  ]);
  try {
    const first = await step(w);
    const reason = `HEAD is not on ${w.branch}`;
    assert.deepEqual(
      of(first, "warning").map((e) => e.message),
      [`card 1's commits were left as made: ${reason}`],
    );
    assert.equal(of(first, "pushed").length, 1, lines(first));
    assert.equal(of(first, "commits-rewritten").length, 0);
    const second = await step(w);
    assert.equal(of(second, "warning").length, 0, lines(second));
    assert.equal(of(second, "pushed").length, 1, lines(second));
    const skipped = await w.events("commits-not-rewritten");
    assert.equal(skipped.length, 1);
    assert.deepEqual(skipped[0]!.payload, { stage: "A", branch: w.branch, pending: 1, reason, actor: dmn(1) });
    assert.equal((await w.events("workspace-pushed")).length, 2);
    assert.equal((await w.board.getCard(w.cardId)).stage, "Done");
    assert.equal(w.originLog("%an").length, 1, "A's commit went out as made");
  } finally {
    w.close();
  }
});

test("commit_identity: false writes no event, copies the checkout's config and keeps every commit as made", async () => {
  const w = await world("identity-run-off", [{ name: "Build", script: { apply: BUILD } }, { name: "Done", roster: null }], { identity: false });
  try {
    w.repo.git(["config", "user.name", "Local Person"]);
    w.repo.git(["config", "user.email", "local@example.invalid"]);
    const entries = await step(w);
    assert.equal(of(entries, "commits-rewritten").length, 0, lines(entries));
    assert.equal((await w.events("commits-rewritten")).length, 0);
    assert.equal((await w.events("commits-not-rewritten")).length, 0);
    assert.deepEqual(w.originLog(FORMAT), [
      "build <build@example.invalid>|build <build@example.invalid>|",
      "Local Person <local@example.invalid>|Local Person <local@example.invalid>|Claude <noreply@anthropic.com>",
    ]);
    assert.equal(w.repo.git(["config", "user.email"], w.clone), "local@example.invalid");
    assert.equal(of(entries, "pushed")[0]!.commit, w.repo.git(["rev-parse", "HEAD"], w.clone));
  } finally {
    w.close();
  }
});

// ── Scripts ─────────────────────────────────────────────────────────────────

const ENV_KEYS = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "TRANSIT_CO_AUTHOR"];
const DUMP = (file: string) => ENV_KEYS.map((k) => `printf '%s=%s\\n' ${k} "\${${k}-<unset>}" >> '${file}'`).join(" && ");
const WITH = [
  "GIT_AUTHOR_NAME=Card Owner",
  "GIT_AUTHOR_EMAIL=owner@example.invalid",
  "GIT_COMMITTER_NAME=Card Owner",
  "GIT_COMMITTER_EMAIL=owner@example.invalid",
  `TRANSIT_CO_AUTHOR=${NEXUS_LINE}`,
];

async function scriptAndCheckEnv(identity: unknown): Promise<{ script: string[]; check: string[] }> {
  const out = tmp("nexus-identity-env-");
  const file = path.join(out, "script.env");
  const spec: RunProjectSpec = {
    stages: [
      { name: "Build", script: { apply: DUMP(file) } },
      { name: "Merge", advanceOn: "external_confirmation", confirmedBy: "pr-merged", confirmCheck: { command: "exit 1" } },
      { name: "Done", roster: null },
    ],
  };
  const project = makeRunProject(spec);
  made.push(project.dir, project.workspaceRoot);
  if (identity !== undefined) patchPreset(project.presetFile, (_s, preset) => void (preset.commit_identity = identity));
  const board = await openBoard({ projectDir: project.dir });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const checks: ConfirmCheckRequest[] = [];
    const engine = await createTickEngine({
      board,
      preset,
      projectDir: project.dir,
      launcher: fakeLauncher(),
      reports: NO_REPORT_STORE,
      daemonId: dmn(1),
      preflight: PASSING_PREFLIGHT,
      checks: async (req) => {
        checks.push(req);
        return { exitCode: 1, signal: null, timedOut: false, stdout: "", stderr: "" };
      },
    });
    const [card] = await seedCards(board, [{ title: "Env", stage: "Build" }]);
    process.env.TRANSIT_CO_AUTHOR = "Co-authored-by: Leak <leak@example.invalid>";
    try {
      await step({ engine });
      assert.equal((await board.getCard(card.cardId)).stage, "Merge");
      // Awaiting at Merge, as a reaped run would leave it: the check runs on the next tick.
      await board.write((tx) => {
        tx.setCardStatus(card.cardId, "awaiting");
        tx.appendEvent({ cardId: card.cardId, kind: "card-awaiting", payload: { confirmedBy: "pr-merged" }, needsHuman: false });
      });
      await engine.tick();
    } finally {
      delete process.env.TRANSIT_CO_AUTHOR;
    }
    assert.equal(checks.length, 1, "the check ran once");
    const env = checks[0]!.env;
    return {
      script: fs.readFileSync(file, "utf8").trim().split("\n"),
      check: ENV_KEYS.map((k) => `${k}=${env[k] ?? "<unset>"}`),
    };
  } finally {
    board.close();
  }
}

test("a script stage and a confirm_check get the identity's variables, and no TRANSIT_CO_AUTHOR leaks in", async () => {
  const on = await scriptAndCheckEnv(undefined);
  assert.deepEqual(on.script, WITH);
  assert.deepEqual(on.check, WITH);

  const noCo = await scriptAndCheckEnv({ author: "Board Bot <bot@example.invalid>", co_author: false });
  const bot = ["GIT_AUTHOR_NAME=Board Bot", "GIT_AUTHOR_EMAIL=bot@example.invalid", "GIT_COMMITTER_NAME=Board Bot", "GIT_COMMITTER_EMAIL=bot@example.invalid"];
  assert.deepEqual(noCo.script, [...bot, "TRANSIT_CO_AUTHOR=<unset>"]);
  assert.deepEqual(noCo.check, [...bot, "TRANSIT_CO_AUTHOR=<unset>"]);

  const off = await scriptAndCheckEnv(false);
  const unset = ENV_KEYS.map((k) => `${k}=<unset>`);
  assert.deepEqual(off.script, unset);
  assert.deepEqual(off.check, unset);
});

test("scriptEnv: no field and no base value replaces the identity's variables", () => {
  const identity = { author: { name: "Card Owner", email: "owner@example.invalid" }, authorFrom: "checkout" as const, coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE };
  const card = { cardId: "crd_1", number: 1, title: "t", stage: "Build", epic: null };
  const fields = [
    { name: "GIT_AUTHOR_NAME", type: "text" as const, value: "field" },
    { name: "TRANSIT_CO_AUTHOR", type: "text" as const, value: "field" },
  ];
  const base = { GIT_AUTHOR_EMAIL: "base@example.invalid", TRANSIT_CO_AUTHOR: "base", KEEP: "1" };
  const env = scriptEnv(card, fields as never, null, base, null, null, identity);
  assert.deepEqual(ENV_KEYS.map((k) => `${k}=${env[k]}`), WITH);
  assert.equal(env.KEEP, "1");
  const off = scriptEnv(card, [], null, base, null, null, null);
  assert.equal(off.GIT_AUTHOR_EMAIL, "base@example.invalid", "with no identity base's GIT_* stay");
  assert.equal(off.TRANSIT_CO_AUTHOR, undefined);
  assert.equal(scriptEnv(card, [], null, base, null, null, { ...identity, coAuthor: null, trailer: null }).TRANSIT_CO_AUTHOR, undefined);
});

test("a reverse script gets the identity's variables, through runReverseScript and through mv", async () => {
  const seen: NodeJS.ProcessEnv[] = [];
  const reverse: PlannedReverse = {
    stage: "B",
    address: "B",
    track: null,
    kind: "script",
    script: "true",
    cwd: os.tmpdir(),
    workspace: null,
    timeoutSecs: null,
    reverseUnattended: true,
    confirmationBeforeReverse: false,
    output: null,
  };
  const identity = { author: { name: "Card Owner", email: "owner@example.invalid" }, authorFrom: "checkout" as const, coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE };
  const runScript = async (req: { env: NodeJS.ProcessEnv }) => {
    seen.push(req.env);
    return { code: 0, signal: null, timedOut: false, stdout: "", stderr: "" };
  };
  const card = { cardId: "crd_1", number: 1, title: "t", stage: "B", epic: null };
  await runReverseScript(reverse, card, [], { runScript } as never, identity);
  assert.deepEqual(ENV_KEYS.map((k) => `${k}=${seen[0]![k]}`), WITH);

  const out = tmp("nexus-identity-reverse-");
  const file = path.join(out, "reverse.env");
  const project = makeRunProject({
    stages: [
      { name: "A", script: true },
      { name: "B", script: { apply: "true", reverse: DUMP(file) }, reverseUnattended: true },
      { name: "Done", roster: null },
    ],
  });
  made.push(project.dir, project.workspaceRoot);
  const board = await openBoard({ projectDir: project.dir });
  try {
    const preset = await loadTestPreset(project.presetFile);
    const engine = await createTickEngine({ board, preset, projectDir: project.dir, launcher: fakeLauncher(), reports: NO_REPORT_STORE, daemonId: dmn(1), preflight: PASSING_PREFLIGHT });
    const [c] = await seedCards(board, [{ title: "Rev", stage: "A" }]);
    await step({ engine });
    await step({ engine });
    assert.equal((await board.getCard(c.cardId)).stage, "Done");
    const mv = await cli(project.dir, ["mv", "1", "A", "--yes"], { interventions: { runScript: defaultInterventionDeps().runScript } });
    assert.equal(mv.code, 0, mv.err + mv.out);
    assert.deepEqual(fs.readFileSync(file, "utf8").trim().split("\n"), WITH);
  } finally {
    board.close();
  }
});

// ── {{commit_identity}} ─────────────────────────────────────────────────────

function briefingOf(launcher: FakeLauncher): string {
  const launch = launcher.launches[0]!;
  return launch.kind === "single" ? launch.request.briefing : fs.readFileSync(launch.request.briefingFile, "utf8");
}

test("{{commit_identity}} renders the configured, the plain and the off text", async () => {
  const owner = { name: "Card Owner", email: "owner@example.invalid" };
  const identity = { author: owner, authorFrom: "checkout" as const, coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE };

  const clone = await world("identity-run-brief", [{ name: "Build" }, { name: "Done", roster: null }], { template: "{{commit_identity}}" });
  try {
    await clone.engine.tick();
    assert.equal(briefingOf(clone.launcher), renderCommitIdentity(identity, true));
    assert.match(briefingOf(clone.launcher), /already names that author/);
  } finally {
    clone.close();
  }

  for (const [identityKey, expected] of [
    [undefined, renderCommitIdentity(identity, false)],
    [false, NO_COMMIT_IDENTITY_TEXT],
  ] as const) {
    const project = makeRunProject({ stages: [{ name: "Build" }, { name: "Done", roster: null }], template: "{{commit_identity}}" });
    made.push(project.dir, project.workspaceRoot);
    if (identityKey !== undefined) patchPreset(project.presetFile, (_s, preset) => void (preset.commit_identity = identityKey));
    const board = await openBoard({ projectDir: project.dir });
    try {
      const launcher = fakeLauncher();
      const engine = await createTickEngine({
        board,
        preset: await loadTestPreset(project.presetFile),
        projectDir: project.dir,
        launcher,
        reports: NO_REPORT_STORE,
        daemonId: dmn(1),
        preflight: PASSING_PREFLIGHT,
      });
      await seedCards(board, [{ title: "Brief", stage: "Build" }]);
      await engine.tick();
      assert.equal(briefingOf(launcher), expected);
      launcher.endAll();
      await engine.drain();
    } finally {
      board.close();
    }
  }
});
