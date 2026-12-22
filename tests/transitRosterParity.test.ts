// A team stage does everything a single capsule stage does (b0563b32). One spec, two boards:
// a stage bound to `roster: { manifest: capsules/x/murmur.yaml }`, and the same stage bound to
// `roster: { path: rosters/x }`, a roster whose one member is `source: ../../capsules/x`, its
// entry. Each check gives the same outcome for both; only the start event's kind and the run
// id's kind differ, and a roster's per-member messages name the member.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { retryContinuity } from "../src/transit/intervene/retry.js";
import { checkReportKinds } from "../src/transit/preset/reportKinds.js";
import { loadPreset, type Preset } from "../src/transit/preset/index.js";
import { boundCapsules, loginFindings, type DoctorFinding } from "../src/transit/readiness/index.js";
import { presetContentDigest } from "../src/transit/readiness/contentHash.js";
import { createTickEngine, defaultProbes, transitContextId } from "../src/transit/run/index.js";
import { runInferenceOf } from "../src/transit/run/runModel.js";
import { cardRuns } from "../src/transit/session/cardRun.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { installMurStub } from "./support/murStub.js";
import { makeReportStore } from "./support/reportStore.js";
import { makeProject } from "./support/transitBoard.js";
import { dmn, seedCards, TEMPLATE } from "./support/transitRun.js";

const stub = installMurStub();
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-roster-parity-")));
const EMPTY_HOME = path.join(SCRATCH, "home");
fs.mkdirSync(EMPTY_HOME);
after(() => {
  stub.restore();
  fs.rmSync(SCRATCH, { recursive: true, force: true });
});

type Form = "manifest" | "roster";
const FORMS: readonly Form[] = ["manifest", "roster"];

const THREADED = "name: local/x\nversion: 0.1.0\ninference:\n  model: stub\n  effort: high\nlifecycle:\n  conversation: threaded\n";
const STATELESS = "name: local/x\nversion: 0.1.0\ninference:\n  model: stub\n  effort: high\n";
const ROSTER = "roster_version: 1\nmembers:\n  - name: x\n    source: ../../capsules/x\n    entry: true\n";

interface Board {
  form: Form;
  dir: string;
  presetFile: string;
  /** `<dir>/capsules/x/murmur.yaml`. */
  manifest: string;
  workspaceRoot: string;
}

/** A project whose Build stage binds capsules/x in `form`, then Done; capsules/x/murmur.yaml holds `manifest`. */
function board(form: Form, manifest: string, opts: { produces?: string[] } = {}): Board {
  const dir = makeProject(`roster-parity-${form}`);
  const workspaceRoot = fs.realpathSync(fs.mkdtempSync(path.join(SCRATCH, "ws-")));
  const capsule = path.join(dir, "capsules", "x");
  fs.mkdirSync(capsule, { recursive: true });
  fs.writeFileSync(path.join(capsule, "murmur.yaml"), manifest);
  fs.mkdirSync(path.join(dir, "rosters", "x"), { recursive: true });
  fs.writeFileSync(path.join(dir, "rosters", "x", "roster.yaml"), ROSTER);
  fs.mkdirSync(path.join(dir, "templates"), { recursive: true });
  fs.writeFileSync(path.join(dir, "templates", "brief.md"), TEMPLATE);
  const roster = form === "manifest" ? { manifest: "../../capsules/x/murmur.yaml" } : { path: "../../rosters/x" };
  const build: Record<string, unknown> = {
    name: "Build",
    executor: { type: "roster", roster, template: "../../templates/brief.md", stage_intent: "Do the Build work." },
    advance_on: "executor_success",
  };
  if (opts.produces !== undefined) build.produces = opts.produces;
  const preset = {
    version: 2,
    name: "Parity",
    mode: "transit",
    ...(opts.produces === undefined ? {} : { deliverable_kinds: opts.produces.map((name) => ({ name })) }),
    workspace_provider: { type: "tmpdir", config: { root: workspaceRoot } },
    stages: [build, { name: "Done", executor: null, advance_on: "manual" }],
  };
  const presetFile = path.join(dir, ".nexus", "transit", "preset.yaml");
  fs.mkdirSync(path.dirname(presetFile), { recursive: true });
  fs.writeFileSync(presetFile, stringify(preset));
  return { form, dir, presetFile, manifest: path.join(capsule, "murmur.yaml"), workspaceRoot };
}

/** Both boards of one spec, manifest form first. */
function boards(manifest: string, opts: { produces?: string[] } = {}): Board[] {
  return FORMS.map((form) => board(form, manifest, opts));
}

async function load(b: Board) {
  return loadPreset(b.presetFile);
}

function buildExecutor(preset: Preset) {
  const stage = preset.stages.find((s) => s.name === "Build")!;
  assert.ok(stage.work.kind === "single");
  const executor = stage.work.executor;
  assert.ok(executor.type === "roster");
  return executor;
}

// ── Dispatch, routing, conversation and model, through the tick engine ─────────

interface Ran {
  form: Form;
  /** Per card, in order: the launch's request, run id kind and start event. */
  launches: { kind: string; workdir: string | null; contextId: string; ownContextId: string; claimedWorkspace: unknown; startKind: string; inference: unknown }[];
  stages: { status: string; stage: string }[];
  runs: { model: string | null; modelFrom: string | null; effort: string | null; effortFrom: string | null; idKind: string | undefined }[];
  /** retryContinuity on the blocked card, threaded and then stateless; session ids are `<s>`. */
  threaded: unknown;
  stateless: unknown;
}

/** Card 1 reports success, card 2 blocked; then `retry` is judged on card 2. */
async function run(b: Board): Promise<Ran> {
  const preset = (await load(b)).preset;
  const store = makeReportStore();
  const launcher = fakeLauncher();
  let service: BoardService | null = null;
  try {
    service = await openBoard({ projectDir: b.dir });
    const bs = service;
    const engine = await createTickEngine({ reports: store.reader, board: bs, preset, projectDir: b.dir, launcher, daemonId: dmn(1) });
    const boardId = (await bs.info()).boardId;
    const out: Ran = { form: b.form, launches: [], stages: [], runs: [], threaded: null, stateless: null };

    for (const [i, outcome] of (["success", "blocked"] as const).entries()) {
      const [card] = await seedCards(bs, [{ title: `card ${outcome}`, stage: "Build" }]);
      await engine.tick();
      const launch = launcher.launches[i];
      assert.ok(launch !== undefined, `${b.form}: card ${i + 1} was not launched`);
      store.write(launch.reportSessionId, { outcome });
      launcher.end(i);
      await engine.tick();
      const events = await bs.listEvents({ cardId: card.cardId });
      const claimed = events.find((e) => e.kind === "card-claimed")!.payload as Record<string, unknown>;
      const start = events.find((e) => e.kind === "capsule-spawned" || e.kind === "formation-start")!;
      out.launches.push({
        kind: launch.kind,
        workdir: launch.request.workdir,
        contextId: launch.request.contextId,
        ownContextId: transitContextId(boardId, card.cardId, "Build"),
        claimedWorkspace: claimed.workspace,
        startKind: start.kind,
        inference: runInferenceOf(start.kind === "formation-start" ? "formation" : "session", start.payload as Record<string, unknown>),
      });
      const now = await bs.getCard(card.cardId);
      out.stages.push({ status: now.status, stage: now.stage });
      // Read as at Build: an advanced card's runs there are not its stage's any more.
      const [last] = (await cardRuns(bs, { ...now, stage: "Build" })).filter((r) => r.id !== null).slice(-1);
      out.runs.push({ model: last.model, modelFrom: last.modelFrom, effort: last.effort, effortFrom: last.effortFrom, idKind: last.id?.kind });

      if (outcome === "blocked") {
        const judge = async () => {
          const c = await bs.getCard(card.cardId);
          const result = await retryContinuity(
            { preset, card: c, counts: await bs.visitCounts(c.cardId), runs: await cardRuns(bs, c), boardId },
            { getConversation: async () => ({ messages: [] }) },
          );
          return JSON.parse(JSON.stringify(result).replaceAll(launch.reportSessionId, "<s>"));
        };
        out.threaded = await judge();
        fs.writeFileSync(b.manifest, STATELESS);
        out.stateless = await judge();
      }
    }
    launcher.endAll();
    await engine.drain();
    return out;
  } finally {
    await service?.close();
    fs.rmSync(store.stateDir, { recursive: true, force: true });
  }
}

test("both forms dispatch with the card's workspace and its own conversation, route success and blocked alike, judge retry alike and record the same model", async () => {
  const [sb, tb] = boards(THREADED);
  const single = await run(sb);
  const team = await run(tb);

  for (const [r, b] of [[single, sb], [team, tb]] as const) {
    for (const l of r.launches) {
      assert.ok(l.workdir?.startsWith(b.workspaceRoot + path.sep), `${r.form}: ${l.workdir} is under the board's provider root`);
      assert.equal(l.contextId, l.ownContextId, `${r.form}: the run goes under the card's own conversation`);
      assert.ok(l.workdir !== null, `${r.form}: the run is given a --workdir`);
      assert.equal(l.workdir, l.claimedWorkspace, `${r.form}: the --workdir is the card's claimed workspace`);
    }
    // The two cards' conversations are their own.
    assert.notEqual(r.launches[0].contextId, r.launches[1].contextId);
  }
  // Only the run kind and the start event's kind differ.
  assert.deepEqual(single.launches.map((l) => [l.kind, l.startKind]), [["single", "capsule-spawned"], ["single", "capsule-spawned"]]);
  assert.deepEqual(team.launches.map((l) => [l.kind, l.startKind]), [["formation", "formation-start"], ["formation", "formation-start"]]);
  assert.deepEqual(single.runs.map((r) => r.idKind), ["session", "session"]);
  assert.deepEqual(team.runs.map((r) => r.idKind), ["formation", "formation"]);

  // success advances, blocked stalls.
  assert.deepEqual(single.stages, [{ status: "idle", stage: "Done" }, { status: "stalled", stage: "Build" }]);
  assert.deepEqual(team.stages, single.stages);

  // model and effort recorded: the session's own keys, and the team lead's memberSettings.
  const recorded = { model: "stub", modelFrom: "manifest", effort: "high", effortFrom: "manifest", thinking: null, thinkingFrom: null };
  for (const r of [single, team]) for (const l of r.launches) assert.deepEqual(l.inference, recorded, r.form);
  assert.deepEqual(
    team.runs.map(({ idKind: _, ...rest }) => rest),
    single.runs.map(({ idKind: _, ...rest }) => rest),
  );
  assert.deepEqual(single.runs[0], { model: "stub", modelFrom: "manifest", effort: "high", effortFrom: "manifest", idKind: "session" });

  // retry: threaded continues under the card's conversation; stateless reruns with the same reason.
  assert.deepEqual(single.threaded, { kind: "continue", sessionId: "<s>", contextId: single.launches[1].ownContextId });
  assert.deepEqual(team.threaded, { kind: "continue", sessionId: "<s>", contextId: team.launches[1].ownContextId });
  const gone = (r: Ran, dir: string) => ({
    ...(r.stateless as { kind: string; why: string }),
    why: (r.stateless as { why: string }).why.replaceAll(dir, "<project>"),
  });
  assert.deepEqual(gone(single, sb.dir), gone(team, tb.dir));
  assert.deepEqual(gone(single, sb.dir), {
    kind: "gone",
    why: "its capsule keeps no conversation (<project>/capsules/x/murmur.yaml does not set lifecycle.conversation: threaded), so session <s> cannot be continued",
  });
});

// ── What preflight, readiness, preset load and install read ─────────────────

const HTTP_ANTHROPIC =
  "name: local/x\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-anthropic\n    runtime: driver\n    version: \"0.3.0\"\n" +
  "inference:\n  transport: http\n  model: claude-x\n  driver:\n    artifact: murmur/driver-anthropic\n";

test("the credentials probe judges a roster's source member as it judges the manifest, naming the member", async () => {
  const [single, team] = await Promise.all(boards(HTTP_ANTHROPIC).map(async (b) => buildExecutor((await load(b)).preset).roster));
  const missing = defaultProbes({ env: {}, home: EMPTY_HOME, mur: stub.bin });
  const bare = await missing("credentials", single);
  assert.deepEqual(bare, {
    ok: false,
    reason: "ANTHROPIC_API_KEY is set neither as credentials.ANTHROPIC_API_KEY in ~/.murmur/config.yaml nor in the environment",
  });
  assert.deepEqual(await missing("credentials", team), { ok: false, reason: `member x: ${(bare as { reason: string }).reason}` });

  const set = defaultProbes({ env: { ANTHROPIC_API_KEY: "test-key-not-real" }, home: EMPTY_HOME, mur: stub.bin });
  assert.deepEqual(await set("credentials", single), { ok: true });
  assert.deepEqual(await set("credentials", team), { ok: true });
});

const CLAUDE_CODE =
  "name: local/x\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-claude-code\n    runtime: driver\n    version: \"0.3.0\"\n" +
  "inference:\n  transport: process\n  driver:\n    artifact: murmur/driver-claude-code\n";

/** mur's word for a logged-out Claude Code, as doctor prints it. */
const MUR_CLAUDE_OUT: DoctorFinding = {
  severity: "error",
  code: "E-RUN-064",
  block: "harness",
  subject: "claude-code",
  message: "claude-code is not logged in for this user: claude is not signed in: run `claude auth login` as the user mur runs as",
  fix: "log the harness in as this user on this host — the process driver's reason above says how",
};

test("a roster's source member gets the login finding its manifest gets, prefixed by the member", async () => {
  const found = await Promise.all(
    boards(CLAUDE_CODE).map(async (b) => {
      const [capsule, ...rest] = boundCapsules((await load(b)).preset, b.dir);
      assert.deepEqual(rest, []);
      return loginFindings(capsule, [MUR_CLAUDE_OUT], b.dir);
    }),
  );
  const [single, team] = found;
  assert.equal(single.length, 1);
  assert.equal(single[0].code, "nexus-login");
  assert.deepEqual(team, [{ ...single[0], message: `member x (capsules/x/murmur.yaml): ${single[0].message}` }]);
  // Logged in: neither has one.
  for (const b of boards(CLAUDE_CODE)) {
    const [capsule] = boundCapsules((await load(b)).preset, b.dir);
    assert.deepEqual(loginFindings(capsule, [], b.dir), []);
  }
});

const MERGING =
  "name: local/x\nversion: 0.1.0\ninference:\n  model: stub\nartifacts:\n  - name: murmur/tool-report\n    runtime: tool\n    version: \"0.9.0\"\n" +
  "  - name: murmur/tool-github\n    runtime: tool\n    version: \"0.6.0\"\n    config:\n      allow_merge: true\n";

test("preset load warns of a merging lead with no merge_trailer as it warns of the manifest, at the executor's line", async () => {
  const warned = await Promise.all(
    boards(MERGING).map(async (b) => {
      const ws = (await load(b)).warnings.filter((w) => w.field === "commit_identity");
      assert.equal(ws.length, 1, JSON.stringify(ws));
      const [w] = ws;
      assert.ok(w.message.startsWith(`${b.manifest} merges pull requests through murmur/tool-github with no merge_trailer`), w.message);
      const line = fs.readFileSync(b.presetFile, "utf8").split("\n")[w.line! - 1]!;
      assert.ok(line.includes(b.form === "manifest" ? "manifest:" : "path:"), line);
      return { stage: w.stage, track: w.track, field: w.field, message: w.message.replace(b.manifest, "<manifest>") };
    }),
  );
  assert.deepEqual(warned[1], warned[0]);
  assert.equal(warned[0].stage, "Build");
});

test("install's report-kind check reads a source lead's tool-report as it reads the manifest's", async () => {
  const checked = await Promise.all(
    boards(THREADED, { produces: ["spec"] }).map(async (b) => {
      const result = checkReportKinds((await load(b)).preset);
      return JSON.parse(JSON.stringify(result).replaceAll(b.manifest, "<manifest>"));
    }),
  );
  assert.deepEqual(checked[0], {
    gaps: [{ manifest: "<manifest>", kind: "spec", addresses: [{ stage: "Build", track: null }], why: { kind: "no-report-tool" } }],
    unchecked: [],
  });
  assert.deepEqual(checked[1], checked[0]);
});

test("the preset's content digest covers the capsule's manifest in both forms, so editing it changes the digest", async () => {
  for (const b of boards(THREADED)) {
    const preset = (await load(b)).preset;
    const before = presetContentDigest(preset, b.dir);
    const entry = before.files.find((f) => f.path === path.join("capsules", "x", "murmur.yaml"));
    assert.ok(entry !== undefined && entry.sha256 !== null, `${b.form}: ${JSON.stringify(before.files)}`);
    fs.writeFileSync(b.manifest, STATELESS);
    const afterEdit = presetContentDigest(preset, b.dir);
    assert.notEqual(afterEdit.digest, before.digest, b.form);
    assert.notEqual(afterEdit.files.find((f) => f.path === entry.path)?.sha256, entry.sha256, b.form);
  }
});
