// A stage's preflight probes: run after the claim and before the workspace,
// each tried up to three times; one that never passes stalls the card and
// launches nothing. No test here opens a socket or makes an HTTP request, and every
// `mur doctor` the credentials probe runs is the stub's.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import type { PreflightProbe } from "../src/transit/preset/index.js";
import {
  createTickEngine,
  defaultProbes,
  PREFLIGHT_ATTEMPTS,
  PREFLIGHT_NETWORK_TARGET,
  PREFLIGHT_REGISTRY_URL,
  PREFLIGHT_RETRY_MS,
  runPreflight,
  type PreflightCache,
  type PreflightProbeFn,
  type ProbeResult,
  type RunnableRoster,
  type TickEngine,
  type TickEntry,
} from "../src/transit/run/index.js";
import { createWorkspaceProvider } from "../src/transit/workspace/index.js";
import { REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { fakeLauncher, type FakeLauncher } from "./support/fakeLauncher.js";
import { installMurStub, type InstalledMurStub, type StubAnswer } from "./support/murStub.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

interface Setup {
  board: BoardService;
  engine: TickEngine;
  launcher: FakeLauncher;
  calls: PreflightProbe[];
  sleeps: number[];
  provisions: number;
  workspaceRoot: string;
}

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  stub?.restore();
  stub = null;
});

/**
 * `opts.manifest` is the stage capsule's murmur.yaml; `opts.probe` answers in place of `results`,
 * with the roster the engine asks about. With `opts.murBinary` the engine keeps its own default
 * probes, and `calls` stays empty.
 */
async function setup(
  stage: StageSpec,
  cards: number,
  results: ProbeResult[] | ((n: number) => ProbeResult),
  opts: { manifest?: string; probe?: PreflightProbeFn; murBinary?: string } = {},
): Promise<Setup> {
  const project = makeRunProject({ stages: [stage, { name: "Done", roster: null }], ...(opts.manifest === undefined ? {} : { manifest: opts.manifest }) });
  const board = await openBoard({ projectDir: project.dir });
  const preset = await loadTestPreset(project.presetFile);
  await seedCards(board, Array.from({ length: cards }, (_, i) => ({ title: `Card ${i + 1}`, stage: stage.name })));
  const launcher = fakeLauncher();
  const calls: PreflightProbe[] = [];
  const sleeps: number[] = [];
  const s: Setup = { board, engine: null as unknown as TickEngine, launcher, calls, sleeps, provisions: 0, workspaceRoot: project.workspaceRoot };
  const preflight: PreflightProbeFn = async (probe, roster) => {
    calls.push(probe);
    if (opts.probe !== undefined) return opts.probe(probe, roster);
    const n = calls.length - 1;
    return typeof results === "function" ? results(n) : results[Math.min(n, results.length - 1)];
  };
  const workspace: typeof createWorkspaceProvider = async (spec, ctx) => {
    const real = await createWorkspaceProvider(spec, ctx);
    if (real === null) return null;
    return {
      ...real,
      entryPoint: (h, o) => real.entryPoint(h, o),
      fileCommit: (h, rel) => real.fileCommit(h, rel),
      readBlob: (h, blob) => real.readBlob(h, blob),
      provision: (req) => {
        s.provisions++;
        return real.provision(req);
      },
    } as typeof real;
  };
  s.engine = await createTickEngine({
    board,
    preset,
    projectDir: project.dir,
    launcher,
    daemonId: dmn(1),
    reports: NO_REPORT_STORE,
    ...(opts.murBinary === undefined ? { preflight } : { murBinary: opts.murBinary }),
    workspace,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return s;
}

const FAIL: ProbeResult = { ok: false, reason: "no network: github.com:443 could not be reached (ENOTFOUND)" };

test("a probe that fails twice and then passes lets the card dispatch, after 3 calls and 2 sleeps of 2000 ms", async () => {
  const s = await setup({ name: "Build", preflight: ["network"] }, 1, [FAIL, FAIL, { ok: true }]);
  try {
    const t = await s.engine.tick();
    assert.deepEqual(t.entries.map((e) => e.kind), ["dispatched"]);
    assert.deepEqual(s.calls, ["network", "network", "network"]);
    assert.deepEqual(s.sleeps, [PREFLIGHT_RETRY_MS, PREFLIGHT_RETRY_MS]);
    assert.equal(PREFLIGHT_RETRY_MS, 2000);
    assert.equal(s.launcher.launches.length, 1);
  } finally {
    await s.board.close();
  }
});

test("a probe that never passes stalls every card claimed at the stage this tick, probed once, launching and provisioning nothing", async () => {
  const s = await setup({ name: "Build", preflight: ["network", "registry"], concurrency: 2 }, 2, [FAIL]);
  try {
    const t = await s.engine.tick();
    const reason = `preflight network failed after ${PREFLIGHT_ATTEMPTS} attempts: ${FAIL.ok === false ? FAIL.reason : ""}`;
    assert.equal(reason, "preflight network failed after 3 attempts: no network: github.com:443 could not be reached (ENOTFOUND)");
    const stalled = t.entries.filter((e): e is Extract<TickEntry, { kind: "stalled" }> => e.kind === "stalled");
    assert.deepEqual(stalled.map((e) => [e.number, e.reason]), [[1, reason], [2, reason]]);
    assert.deepEqual(s.calls, ["network", "network", "network"], "the registry probe never ran, and network ran once for both");
    assert.equal(s.launcher.launches.length, 0);
    assert.equal(s.provisions, 0);
    assert.deepEqual(await s.board.liveLeases(), []);
    const human = await s.board.needsHuman();
    assert.deepEqual(human.map((h) => h.reason), [reason, reason]);
    for (const card of await s.board.listCards()) {
      assert.equal(card.status, "stalled");
      const kinds = (await s.board.listEvents({ cardId: card.cardId })).map((e) => e.kind);
      assert.deepEqual(kinds, ["error", "card-stalled"]);
    }
  } finally {
    await s.board.close();
  }
});

test("an unchecked probe passes, with one warning per stage across ticks", async () => {
  const s = await setup({ name: "Build", preflight: ["credentials"] }, 2, [{ ok: "unchecked", why: "the manifest names no driver transit knows" }]);
  try {
    const t1 = await s.engine.tick();
    assert.deepEqual(t1.entries.filter((e) => e.kind === "warning"), [
      { kind: "warning", stage: "Build", message: "preflight credentials not checked: the manifest names no driver transit knows" },
    ]);
    assert.equal(s.launcher.launches.length, 2);
    s.launcher.endAll();
    const t2 = await s.engine.tick();
    assert.equal(t2.entries.filter((e) => e.kind === "warning").length, 0);
  } finally {
    await s.board.close();
  }
});

test("a registry probe that fails all three attempts stalls the card", async () => {
  const s = await setup({ name: "Build", preflight: ["registry"] }, 1, (n) => (n < 3 ? { ok: false, reason: "registry unreachable: x answered 503" } : { ok: true }));
  try {
    await s.engine.tick();
    assert.equal(s.calls.length, 3);
    const [card] = await s.board.listCards();
    assert.equal(card.status, "stalled");
  } finally {
    await s.board.close();
  }
});

// ── The default probes ───────────────────────────────────────────────────

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preflight-probes-")));

function manifest(name: string, text: string): RunnableRoster {
  const file = path.join(DIR, `${name}.yaml`);
  fs.writeFileSync(file, text);
  return { kind: "manifest", manifest: file };
}

function home(name: string, config?: string): string {
  const dir = path.join(DIR, `home-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  if (config !== undefined) {
    fs.mkdirSync(path.join(dir, ".murmur"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".murmur", "config.yaml"), config);
  }
  return dir;
}

const PROCESS_TEXT =
  "name: local/coder\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-claude-code\n    runtime: driver\n    version: \"0.5.0\"\ninference:\n  transport: process\n  model: haiku\n";
const PROCESS = manifest("process", PROCESS_TEXT);
const ANTHROPIC = manifest(
  "anthropic",
  "name: local/api\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-anthropic\n    runtime: driver\n    version: \"0.5.0\"\n  - name: murmur/tool-report\n    runtime: tool\ninference:\n  model: claude-haiku-4-5\n",
);
const UNKNOWN = manifest("unknown", "name: local/odd\nversion: 0.1.0\nartifacts:\n  - name: acme/driver-mystery\n    runtime: driver\ninference:\n  model: x\n");
const ROSTER: RunnableRoster = { kind: "roster", dir: path.join(DIR, "panel"), file: path.join(DIR, "panel", "roster.yaml") };

const neverConnect = async () => {
  throw new Error("no socket in this test");
};
const neverFetch = (async () => {
  throw new Error("no HTTP in this test");
}) as typeof fetch;

test("credentials: an anthropic manifest needs ANTHROPIC_API_KEY, from the config's credentials or the environment", async () => {
  const base = { connect: neverConnect, fetch: neverFetch };
  const none = await defaultProbes({ ...base, env: {}, home: home("api-none") })("credentials", ANTHROPIC);
  assert.deepEqual(none, { ok: false, reason: "ANTHROPIC_API_KEY is set neither as credentials.ANTHROPIC_API_KEY in ~/.murmur/config.yaml nor in the environment" });
  const blank = await defaultProbes({ ...base, env: { ANTHROPIC_API_KEY: "  " }, home: home("api-none") })("credentials", ANTHROPIC);
  assert.equal(blank.ok, false);
  assert.deepEqual(await defaultProbes({ ...base, env: { ANTHROPIC_API_KEY: "sk-test" }, home: home("api-none") })("credentials", ANTHROPIC), { ok: true });
  const configHome = home("api-config", "credentials:\n  ANTHROPIC_API_KEY: sk-from-config\n");
  assert.deepEqual(await defaultProbes({ ...base, env: {}, home: configHome })("credentials", ANTHROPIC), { ok: true });
});

test("credentials: an unknown driver, an unreadable manifest and a roster are unchecked", async () => {
  const probes = defaultProbes({ connect: neverConnect, fetch: neverFetch, env: {}, home: home("unchecked") });
  const unknown = await probes("credentials", UNKNOWN);
  assert.deepEqual(unknown, { ok: "unchecked", why: `${UNKNOWN.kind === "manifest" ? UNKNOWN.manifest : ""} declares no driver whose credential transit knows` });
  const missing = await probes("credentials", { kind: "manifest", manifest: path.join(DIR, "missing.yaml") });
  assert.equal(missing.ok, "unchecked");
  assert.match(missing.ok === "unchecked" ? missing.why : "", /could not be read \(ENOENT\)/);
  assert.equal((await probes("credentials", ROSTER)).ok, "unchecked");
});

// On a process manifest the probe asks `mur doctor --json` about the driver's harness.

const CODEX_TEXT =
  "name: local/verify\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-codex-cli\n    runtime: driver\n    version: \"0.3.0\"\n" +
  "inference:\n  transport: process\n  driver:\n    artifact: murmur/driver-codex-cli\n";
const MYSTERY = manifest(
  "mystery",
  "name: local/judge\nversion: 0.1.0\nartifacts:\n  - name: acme/driver-mystery\n    runtime: driver\ninference:\n  transport: process\n  driver:\n    artifact: acme/driver-mystery\n",
);
const NO_DRIVER = manifest("no-driver", "name: local/bare\nversion: 0.1.0\ninference:\n  transport: process\n");

const manifestOf = (r: RunnableRoster) => (r.kind === "manifest" ? r.manifest : "");

/** A doctor refusal carrying one harness finding. */
const refusal = (code: string, subject: string, message: string): StubAnswer => ({
  exit: 1,
  stdout: JSON.stringify({
    verdict: "refused",
    exit_code: 1,
    checks_passed: 0,
    errors: 1,
    warnings: 0,
    findings: [{ severity: "error", code, block: "harness", subject, message, fix: "as the message says" }],
  }),
});
const CODEX_OUT = refusal("E-RUN-064", "codex", "codex is not logged in for this user: codex is not signed in: run `codex login` as the user mur runs as");
const CODEX_REASON = "Codex (murmur/driver-codex-cli): not logged in as the user transit runs as; run `codex login`";

const probes = () => defaultProbes({ connect: neverConnect, fetch: neverFetch });

test("credentials: a process manifest not named murmur.yaml is checked from a temporary copy, and passes when mur finds nothing wrong", async () => {
  stub = installMurStub();
  assert.deepEqual(await probes()("credentials", PROCESS), { ok: true });
  const runs = stub.doctorRuns();
  assert.equal(runs.length, 1);
  assert.deepEqual(runs[0].args, ["doctor", "--json"]);
  assert.equal(runs[0].murmurYaml, PROCESS_TEXT);
  assert.notEqual(runs[0].cwd, DIR);
  assert.equal(fs.existsSync(runs[0].cwd), false, "the copy is removed");
});

test("credentials: a murmur.yaml is checked in its own folder, and a logged-out or missing harness fails", async () => {
  const dir = path.join(DIR, "codex-own");
  fs.mkdirSync(dir);
  const file = path.join(dir, "murmur.yaml");
  fs.writeFileSync(file, CODEX_TEXT);
  stub = installMurStub();
  stub.setDoctor(dir, CODEX_OUT);
  const ask = () => probes()("credentials", { kind: "manifest", manifest: file });
  assert.deepEqual(await ask(), { ok: false, reason: CODEX_REASON });
  assert.deepEqual(stub.doctorRuns().map((r) => r.cwd), [dir]);
  stub.setDoctor(dir, refusal("E-RUN-006", "codex", "harness binary 'codex', named by the process driver's describe(), was not found on this host"));
  assert.deepEqual(await ask(), { ok: false, reason: "Codex (murmur/driver-codex-cli): `codex` is not installed, so there is no harness to drive" });
});

test("credentials: a refusal that is not about the harness never fails the probe", async () => {
  stub = installMurStub();
  stub.setDoctor("*", { exit: 1, stdout: REFUSED_MISSING_ARTIFACT });
  assert.deepEqual(await probes()("credentials", PROCESS), { ok: true });
});

test("credentials: with no mur on the probe's PATH a process manifest is unchecked, not failed", async () => {
  stub = installMurStub();
  const r = await defaultProbes({ connect: neverConnect, fetch: neverFetch, env: { PATH: path.join(DIR, "nowhere") } })("credentials", PROCESS);
  assert.deepEqual(r, { ok: "unchecked", why: `${manifestOf(PROCESS)}: the harness login is not checked: mur could not be run (ENOENT)` });
  assert.deepEqual(stub.doctorRuns(), []);
});

test("credentials: a process manifest whose copy cannot be made is unchecked", async () => {
  stub = installMurStub();
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = path.join(DIR, "no-such-tmp");
  try {
    const r = await probes()("credentials", PROCESS);
    assert.equal(r.ok, "unchecked");
    assert.match(r.ok === "unchecked" ? r.why : "", /: the harness login is not checked: the folder mur doctor --json checks could not be made: ENOENT/);
  } finally {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  }
});

test("credentials: a process manifest on an unknown driver, or naming none, is unchecked when mur says nothing about it", async () => {
  stub = installMurStub();
  assert.deepEqual(await probes()("credentials", MYSTERY), {
    ok: "unchecked",
    why: `${manifestOf(MYSTERY)} declares acme/driver-mystery, a driver whose login transit does not know`,
  });
  assert.deepEqual(await probes()("credentials", NO_DRIVER), { ok: "unchecked", why: `${manifestOf(NO_DRIVER)} names no driver, so no login is checked` });
});

test("a credentials stage on a logged-out Codex manifest stalls its card after 3 attempts with the Codex login reason, launching nothing", async () => {
  stub = installMurStub();
  stub.setDoctor("*", CODEX_OUT);
  const s = await setup({ name: "Verify", preflight: ["credentials"] }, 1, [], { manifest: CODEX_TEXT, probe: probes() });
  try {
    await s.engine.tick();
    const [card] = await s.board.listCards();
    assert.equal(card.status, "stalled");
    assert.deepEqual((await s.board.needsHuman()).map((x) => x.reason), [`preflight credentials failed after 3 attempts: ${CODEX_REASON}`]);
    assert.equal(s.launcher.launches.length, 0);
    assert.deepEqual(s.calls, ["credentials", "credentials", "credentials"]);
    assert.equal(stub.doctorRuns().length, 3);
  } finally {
    await s.board.close();
  }
});

test("the engine's own probes ask its murBinary, not the mur on PATH", async () => {
  const pathBefore = process.env.PATH;
  stub = installMurStub();
  stub.setDoctor("*", CODEX_OUT);
  const pathWithStub = process.env.PATH;
  process.env.PATH = pathBefore;
  try {
    const s = await setup({ name: "Verify", preflight: ["credentials"] }, 1, [], { manifest: CODEX_TEXT, murBinary: stub.bin });
    try {
      await s.engine.tick();
      assert.deepEqual((await s.board.needsHuman()).map((x) => x.reason), [`preflight credentials failed after 3 attempts: ${CODEX_REASON}`]);
      assert.equal(stub.doctorRuns().length, 3);
      assert.equal(s.launcher.launches.length, 0);
    } finally {
      await s.board.close();
    }
  } finally {
    process.env.PATH = pathWithStub;
  }
});

test("credentials on an installed capsule is unchecked and names it", async () => {
  const probes = defaultProbes({ connect: neverConnect, fetch: neverFetch, env: {}, home: home("installed") });
  const asked: (RunnableRoster | null)[] = [];
  const probe: PreflightProbeFn = (p, roster) => {
    asked.push(roster);
    return probes(p, roster);
  };
  const cache: PreflightCache = new Map();
  const judge: RunnableRoster = { kind: "installed", capsule: "local/judge", version: "0.1.0" };
  const run = (roster: RunnableRoster) => runPreflight({ probes: ["credentials"], roster, probe, sleep: async () => {}, cache });

  const outcome = await run(judge);
  assert.equal(outcome.ok, true);
  const unchecked = outcome.ok === true ? outcome.unchecked : [];
  assert.equal(unchecked.length, 1);
  assert.equal(unchecked[0].probe, "credentials");
  assert.ok(unchecked[0].why.includes("local/judge@0.1.0 is an installed capsule"), unchecked[0].why);

  await run({ kind: "installed", capsule: "local/judge", version: "0.1.0" });
  await run({ kind: "installed", capsule: "local/judge", version: "0.2.0" });
  assert.deepEqual(
    asked.map((r) => (r?.kind === "installed" ? `${r.capsule}@${r.version}` : null)),
    ["local/judge@0.1.0", "local/judge@0.2.0"],
  );
  assert.equal(cache.size, 2);
});

test("network: a TCP connection to github.com:443, and the error code when it cannot be made", async () => {
  const targets: [string, number, number][] = [];
  const up = defaultProbes({
    connect: async (host, port, timeoutMs) => {
      targets.push([host, port, timeoutMs]);
    },
    fetch: neverFetch,
  });
  assert.deepEqual(await up("network", PROCESS), { ok: true });
  assert.deepEqual(targets, [[PREFLIGHT_NETWORK_TARGET.host, PREFLIGHT_NETWORK_TARGET.port, 5000]]);
  assert.deepEqual(PREFLIGHT_NETWORK_TARGET, { host: "github.com", port: 443 });
  const down = defaultProbes({
    connect: async () => {
      throw Object.assign(new Error("getaddrinfo ENOTFOUND github.com"), { code: "ENOTFOUND" });
    },
    fetch: neverFetch,
  });
  assert.deepEqual(await down("network", PROCESS), { ok: false, reason: "no network: github.com:443 could not be reached (ENOTFOUND)" });
});

test("registry: a GET of the registry passes below 500, and says what it answered otherwise", async () => {
  const asked: string[] = [];
  const answering = (status: number) =>
    (async (url: string | URL | Request) => {
      asked.push(String(url));
      return new Response(null, { status });
    }) as typeof fetch;
  assert.deepEqual(await defaultProbes({ connect: neverConnect, fetch: answering(200) })("registry", PROCESS), { ok: true });
  assert.deepEqual(await defaultProbes({ connect: neverConnect, fetch: answering(404) })("registry", PROCESS), { ok: true });
  assert.deepEqual(await defaultProbes({ connect: neverConnect, fetch: answering(503) })("registry", PROCESS), {
    ok: false,
    reason: `registry unreachable: ${PREFLIGHT_REGISTRY_URL} answered 503`,
  });
  assert.deepEqual(asked, [PREFLIGHT_REGISTRY_URL, PREFLIGHT_REGISTRY_URL, PREFLIGHT_REGISTRY_URL]);
  const silent = (async () => {
    throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
  }) as typeof fetch;
  assert.deepEqual(await defaultProbes({ connect: neverConnect, fetch: silent })("registry", PROCESS), {
    ok: false,
    reason: `registry unreachable: ${PREFLIGHT_REGISTRY_URL} did not answer: ECONNRESET`,
  });
});
