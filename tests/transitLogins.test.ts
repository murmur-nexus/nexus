// Transit takes whether a process capsule's harness is installed and logged in from
// `mur doctor --json` and nowhere else (e773946b): mur's verdict stands, its findings come
// first, and Transit adds what to do about a harness mur reports. HOME is an empty folder
// for the whole file and no `claude` or `codex` is put anywhere, so a check of nexus's own
// would refuse every board here that mur calls ready.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { declaredDriver, harnessLoginFor, HARNESS_LOGINS, manifestLogin } from "../src/harnessLogins.js";
import { MODEL_TABLE } from "../src/modelTable.js";
import { openBoard } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { loadPreset } from "../src/transit/preset/index.js";
import {
  checkReadiness,
  createReadinessGate,
  harnessGuidance,
  harnessState,
  LOGIN_BLOCK,
  loginFindings,
  NEXUS_LOGIN_MISSING,
  NEXUS_LOGIN_UNCHECKED,
  type BoundCapsule,
  type DoctorFinding,
  type ReadinessReport,
} from "../src/transit/readiness/index.js";
import { defaultProbes, type ProbeResult } from "../src/transit/run/index.js";
import { targetReadiness } from "../src/transit/target/readinessChecks.js";
import { READY } from "./fixtures/murDoctorJson.js";
import { installMurStub, NO_COMMANDS_MAP, type InstalledMurStub, type StubAnswer } from "./support/murStub.js";
import { HOST, makeReadinessProject, manifestStage, type ReadinessProject } from "./support/readiness.js";
import { dmn, seedCards, writePanelRoster } from "./support/transitRun.js";

const TOKEN = "CLAUDE_CODE_OAUTH_TOKEN";
const FAKE_TOKEN = "fake-token-for-a-test";
const SCRATCH = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-logins-")));
const EMPTY_HOME = path.join(SCRATCH, "home");
fs.mkdirSync(EMPTY_HOME);
process.env.HOME = EMPTY_HOME;
delete process.env[TOKEN];
after(() => fs.rmSync(SCRATCH, { recursive: true, force: true }));

let stub: InstalledMurStub | null = null;
test.afterEach(() => {
  delete process.env[TOKEN];
  stub?.restore();
  stub = null;
});

const processManifest = (name: string, driver: string | null, allow: string[] | null = null) =>
  `name: local/${name}\nversion: 0.1.0\n` +
  (driver === null ? "" : `artifacts:\n  - name: ${driver}\n    runtime: driver\n    version: "0.3.0"\n`) +
  (allow === null ? "" : `capabilities:\n  env:\n    allow: [${allow.join(", ")}]\n`) +
  `inference:\n  transport: process\n` +
  (driver === null ? "" : `  driver:\n    artifact: ${driver}\n`);

const BUILD_YAML = processManifest("build", "murmur/driver-claude-code", ["HOME", "PATH", TOKEN]);
const BUILD_YAML_NOT_ALLOWED = processManifest("build", "murmur/driver-claude-code", ["HOME", "PATH"]);
const VERIFY_YAML = processManifest("verify", "murmur/driver-codex-cli");
const JUDGE_YAML = processManifest("judge", "acme/driver-mystery");
const YAMLS: Record<string, string> = { build: BUILD_YAML, verify: VERIFY_YAML, judge: JUDGE_YAML };

/** One stage per folder named — `build` on Claude Code, `verify` on Codex, `judge` on acme/driver-mystery — then Done; each doctor answers READY. */
function board(...folders: ("build" | "verify" | "judge")[]): ReadinessProject {
  const p = makeReadinessProject(folders, [
    ...folders.map((f) => manifestStage(f[0].toUpperCase() + f.slice(1), f)),
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  for (const f of folders) fs.writeFileSync(path.join(p.folders[f], "murmur.yaml"), YAMLS[f]);
  stub = installMurStub();
  for (const f of folders) doctorAt(p, f, { exit: 0, stdout: READY });
  return p;
}

async function nexus(args: string[], extra: Partial<TransitCliIo> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(args, { cwd: os.tmpdir(), stdout, stderr, interactive: false, hostName: HOST, host: null, cgroups: null, ...extra });
  return { code, out, err };
}

/**
 * `answer` for doctor on `folder`'s capsule: readiness runs it in the roster folder that binds
 * the capsule, and the credentials probe in the member's own folder.
 */
function doctorAt(p: ReadinessProject, folder: string, answer: StubAnswer): void {
  stub!.setDoctor(p.rosterDirs[folder], answer);
  stub!.setDoctor(p.folders[folder], answer);
}

/** The `credentials` probe as the engine runs it, on the one member roster that binds `folder`. */
function probe(p: ReadinessProject, folder: string): Promise<ProbeResult> {
  const dir = p.rosterDirs[folder];
  return defaultProbes()("credentials", { kind: "roster", dir, file: path.join(dir, "roster.yaml") });
}

async function check(p: ReadinessProject): Promise<Extract<ReadinessReport, { kind: "checked" }>> {
  const preset = (await loadPreset(p.presetFile)).preset;
  const report = await checkReadiness(preset, { projectDir: p.dir, rerun: "nexus transit doctor", host: HOST });
  assert.ok(report.kind === "checked", JSON.stringify(report));
  return report;
}

// ── What mur reports about a harness, word for word ─────────────────────────

const MUR_LOGIN_FIX = "log the harness in as this user on this host — the process driver's reason above says how";
const MUR_CLAUDE_OUT: DoctorFinding = {
  severity: "error",
  code: "E-RUN-064",
  block: "harness",
  subject: "claude-code",
  message: "claude-code is not logged in for this user: claude is not signed in: run `claude auth login` as the user mur runs as",
  fix: MUR_LOGIN_FIX,
};
const MUR_CODEX_OUT: DoctorFinding = {
  severity: "error",
  code: "E-RUN-064",
  block: "harness",
  subject: "codex",
  message: "codex is not logged in for this user: codex is not signed in: run `codex login` as the user mur runs as",
  fix: MUR_LOGIN_FIX,
};
const MUR_CLAUDE_MISSING: DoctorFinding = {
  severity: "error",
  code: "E-RUN-006",
  block: "harness",
  subject: "claude",
  message: "harness binary 'claude', named by the process driver's describe(), was not found on this host",
  fix: "install the harness this capsule's process driver drives, or point inference.command at the executable to run",
};
const MUR_NOT_CHECKED: DoctorFinding = {
  severity: "warning",
  code: "W-RUN-013",
  block: "harness",
  subject: "claude-code",
  message: "the claude-code login could not be checked",
  fix: "run the harness by hand as the user mur runs as",
};

/** The doctor answer holding `findings`: refused with exit 1 when one is an error. */
function doctorSays(...findings: DoctorFinding[]): StubAnswer {
  const errors = findings.filter((f) => f.severity === "error").length;
  const exit = errors > 0 ? 1 : 0;
  return {
    exit,
    stdout: JSON.stringify({ verdict: errors > 0 ? "refused" : "ready", exit_code: exit, checks_passed: 1, errors, warnings: findings.length - errors, findings }),
  };
}

/** Claude Code logged out, until the token is set and the manifest allows its name. */
const OUT_UNTIL_TOKEN: StubAnswer = { ...doctorSays(MUR_CLAUDE_OUT), whenEnv: { variable: TOKEN, answer: { exit: 0, stdout: READY } } };

// ── What nexus adds, word for word ──────────────────────────────────────────

const CLAUDE_OUT =
  "Claude Code (murmur/driver-claude-code): not logged in as the user transit runs as; run `claude auth login`, or run `claude setup-token`, " +
  "export the token it prints as CLAUDE_CODE_OAUTH_TOKEN where transit runs, and list the name CLAUDE_CODE_OAUTH_TOKEN in the manifest's capabilities.env.allow";
const CODEX_OUT = "Codex (murmur/driver-codex-cli): not logged in as the user transit runs as; run `codex login`";
const CLAUDE_MISSING = "Claude Code (murmur/driver-claude-code): `claude` is not installed, so there is no harness to drive";
const CLAUDE_MISSING_FIX = "install Claude Code so `claude` is on PATH, then run `claude auth login`";

const nexusError = (subject: string, message: string, fix: string): DoctorFinding => ({ severity: "error", code: "nexus-login", block: "login", subject, message, fix });
/** A login finding as a one member roster's member `lead`, over `<folder>/murmur.yaml`, gets it. */
const ofLead = (folder: string, finding: DoctorFinding): DoctorFinding => ({ ...finding, message: `member lead (${folder}/murmur.yaml): ${finding.message}` });
const NEXUS_CLAUDE_OUT = ofLead("build", nexusError("claude-code", CLAUDE_OUT, "claude auth login"));
/** A probe's reason or why, as the credentials probe names a roster's member `lead`. */
const lead = (text: string) => `member lead: ${text}`;

/** An address's block as doctor and a driver print it. */
const block = (headline: string, ...findings: DoctorFinding[]) =>
  [headline, ...findings.flatMap((f) => [`    ${f.severity} ${f.code}  ${f.message}`, `      Fix: ${f.fix}`])].join("\n") + "\n";

// ── The table and the manifest readers ──────────────────────────────────────

test("the Claude Code login is the model table's with a setup token, and Codex has codex login only", () => {
  const claude = MODEL_TABLE["claude-subscription"];
  assert.ok(claude.transport === "process");
  assert.deepEqual(HARNESS_LOGINS, [
    {
      driverArtifact: claude.driverArtifact,
      label: claude.label,
      harnessBinary: claude.harnessBinary,
      harnessName: "claude-code",
      loginCommand: "claude auth login",
      setupToken: { command: "claude setup-token", variable: "CLAUDE_CODE_OAUTH_TOKEN" },
    },
    {
      driverArtifact: "murmur/driver-codex-cli",
      label: "Codex",
      harnessBinary: "codex",
      harnessName: "codex",
      loginCommand: "codex login",
      setupToken: null,
    },
  ]);
  assert.equal(DEFAULT_ARTIFACTS.driverCodexCli, "murmur/driver-codex-cli");
  assert.equal(harnessLoginFor("murmur/driver-codex-cli@0.3.0")?.label, "Codex");
  assert.equal(harnessLoginFor("murmur/driver-claude-code")?.label, "Claude Code");
  assert.equal(harnessLoginFor("acme/driver-mystery"), null);
});

test("declaredDriver: inference.driver.artifact wins, @version is stripped, one runtime: driver artifact is used, two or bad YAML give null", () => {
  assert.equal(
    declaredDriver("artifacts:\n  - name: murmur/driver-claude-code\n    runtime: driver\ninference:\n  transport: process\n  driver:\n    artifact: murmur/driver-codex-cli\n"),
    "murmur/driver-codex-cli",
  );
  assert.equal(declaredDriver("inference:\n  driver:\n    artifact: murmur/driver-codex-cli@0.3.0\n"), "murmur/driver-codex-cli");
  assert.equal(declaredDriver("artifacts:\n  - name: murmur/tool-read\n    runtime: tool\n  - name: murmur/driver-codex-cli@0.3.0\n    runtime: driver\ninference:\n  transport: process\n"), "murmur/driver-codex-cli");
  assert.equal(
    declaredDriver("artifacts:\n  - name: murmur/driver-claude-code\n    runtime: driver\n  - name: murmur/driver-codex-cli\n    runtime: driver\ninference:\n  transport: process\n"),
    null,
  );
  assert.equal(declaredDriver("inference: [unclosed\n  : :"), null);
  assert.equal(declaredDriver("name: local/x\n"), null);
});

test("manifestLogin: http or undeclared transport is none, even listing a process driver; process names the driver's login or unknown", () => {
  assert.deepEqual(manifestLogin("artifacts:\n  - name: murmur/driver-codex-cli\n    runtime: driver\ninference:\n  model: x\n"), { kind: "none" });
  assert.deepEqual(manifestLogin("artifacts:\n  - name: murmur/driver-claude-code\n    runtime: driver\ninference:\n  transport: http\n"), { kind: "none" });
  assert.deepEqual(manifestLogin("name: local/x\n"), { kind: "none" });
  const codex = manifestLogin(VERIFY_YAML);
  assert.ok(codex.kind === "harness" && codex.driver === "murmur/driver-codex-cli" && codex.login.label === "Codex");
  assert.deepEqual(manifestLogin(JUDGE_YAML), { kind: "unknown", driver: "acme/driver-mystery" });
  assert.deepEqual(manifestLogin(processManifest("none", null)), { kind: "unknown", driver: null });
});

// ── harnessState and harnessGuidance ────────────────────────────────────────

test("harnessState goes by code alone, missing before logged out before not checked", () => {
  const other: DoctorFinding = { ...MUR_CLAUDE_OUT, code: "E-RUN-011" };
  assert.deepEqual(harnessState([]), { kind: "silent" });
  assert.deepEqual(harnessState([other]), { kind: "silent" });
  assert.deepEqual(harnessState([other, MUR_NOT_CHECKED]), { kind: "not-checked", finding: MUR_NOT_CHECKED });
  assert.deepEqual(harnessState([MUR_NOT_CHECKED, MUR_CLAUDE_OUT]), { kind: "logged-out", finding: MUR_CLAUDE_OUT });
  // `inference.command` can name any binary.
  const wrapper = { ...MUR_CLAUDE_MISSING, subject: "/opt/my-claude" };
  assert.deepEqual(harnessState([MUR_NOT_CHECKED, MUR_CLAUDE_OUT, wrapper]), { kind: "not-installed", finding: wrapper });
});

test("harnessGuidance names the binary mur looked for, or the table's when mur names none", () => {
  const [claude, codex] = HARNESS_LOGINS;
  const missing = (subject: string | null) => ({ kind: "not-installed", finding: { ...MUR_CLAUDE_MISSING, subject } }) as const;
  assert.deepEqual(harnessGuidance(claude.driverArtifact, claude, missing("claude")), { message: CLAUDE_MISSING, fix: CLAUDE_MISSING_FIX });
  assert.deepEqual(harnessGuidance(claude.driverArtifact, claude, missing(null)), { message: CLAUDE_MISSING, fix: CLAUDE_MISSING_FIX });
  assert.equal(
    harnessGuidance(claude.driverArtifact, claude, missing("/opt/my-claude")).message,
    "Claude Code (murmur/driver-claude-code): `/opt/my-claude` is not installed, so there is no harness to drive",
  );
  assert.deepEqual(harnessGuidance(codex.driverArtifact, codex, { kind: "logged-out", finding: MUR_CODEX_OUT }), { message: CODEX_OUT, fix: "codex login" });
});

// ── S1–S3: Claude Code by a setup token ─────────────────────────────────────

test("S1: the setup token set and allowed, and no login anywhere: doctor calls Build ready, exits 0, and the probe passes", async () => {
  const p = board("build");
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  process.env[TOKEN] = FAKE_TOKEN;
  const [run, probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), probe(p, "build")]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.deepEqual(run.out.split("\n").slice(1), ["Build  ready  roster rosters/build", `1 ready, 0 refused, 0 unchecked of 1 capsule stages and tracks on ${HOST}`, ""]);
  assert.ok(!(run.out + run.err).includes("nexus-login"), run.out + run.err);
  assert.deepEqual(probed, { ok: true });
  assert.deepEqual(fs.readdirSync(EMPTY_HOME), []);
});

/** Build refused for a logged-out Claude Code, in doctor's text, its JSON and the probe. */
async function assertClaudeLoggedOut(p: ReadinessProject): Promise<void> {
  const [run, json, probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), nexus(["doctor", "--project", p.dir, "--json"]), probe(p, "build")]);
  assert.equal(run.code, 1, run.err);
  assert.ok(run.out.includes(block("Build  refused  roster rosters/build", MUR_CLAUDE_OUT, NEXUS_CLAUDE_OUT)), run.out);
  assert.equal(json.code, 1, json.err);
  const doc = JSON.parse(json.out);
  assert.equal(doc.verdict, "refused");
  const [build] = doc.stages;
  assert.deepEqual([build.address, build.verdict, build.errors, build.warnings], ["Build", "refused", [MUR_CLAUDE_OUT, NEXUS_CLAUDE_OUT], []]);
  assert.deepEqual(probed, { ok: false, reason: lead(CLAUDE_OUT) });
}

test("S2: no token: mur's E-RUN-064 unchanged, then nexus's error naming both ways in; the probe says the same", async () => {
  const p = board("build");
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  await assertClaudeLoggedOut(p);
  assert.doesNotMatch(`${NEXUS_CLAUDE_OUT.message} ${NEXUS_CLAUDE_OUT.fix}`, /host|provider/i);
  assert.equal(NEXUS_LOGIN_MISSING, "nexus-login");
  assert.equal(NEXUS_LOGIN_UNCHECKED, "nexus-login-unchecked");
  assert.equal(LOGIN_BLOCK, "login");
});

test("S2: target provision hands over two items, mur's and the login command", async () => {
  const p = board("build");
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  const { readiness, handOver } = targetReadiness(await check(p), { host: HOST });
  assert.equal(readiness.verdict, "refused");
  assert.deepEqual(handOver.map((h) => [h.code, h.command]), [["E-RUN-064", MUR_LOGIN_FIX], ["nexus-login", "claude auth login"]]);
});

test("S3: the token set, but its name not in capabilities.env.allow: refused as if it were not set", async () => {
  const p = board("build");
  fs.writeFileSync(path.join(p.folders.build, "murmur.yaml"), BUILD_YAML_NOT_ALLOWED);
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  process.env[TOKEN] = FAKE_TOKEN;
  await assertClaudeLoggedOut(p);
});

// ── S4: the harness is not installed ────────────────────────────────────────

test("S4: mur does not find claude: its E-RUN-006 first, then how to install it, and the probe fails with that", async () => {
  const p = board("build");
  doctorAt(p, "build", doctorSays(MUR_CLAUDE_MISSING));
  const [run, probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), probe(p, "build")]);
  assert.equal(run.code, 1, run.err);
  const added = ofLead("build", nexusError("claude-code", CLAUDE_MISSING, CLAUDE_MISSING_FIX));
  assert.ok(run.out.includes(block("Build  refused  roster rosters/build", MUR_CLAUDE_MISSING, added)), run.out);
  assert.deepEqual(probed, { ok: false, reason: lead(CLAUDE_MISSING) });
});

// ── S5: a Codex-only board ──────────────────────────────────────────────────

test("S5: a board with only a Codex capsule never names Claude, logged out or ready, in doctor or the probe", async () => {
  const p = board("verify");
  doctorAt(p, "verify", doctorSays(MUR_CODEX_OUT));
  const ask = () => Promise.all([nexus(["doctor", "--project", p.dir]), probe(p, "verify")]);
  const [out, failed] = await ask();
  assert.equal(out.code, 1, out.err);
  assert.ok(out.out.includes(block("Verify  refused  roster rosters/verify", MUR_CODEX_OUT, ofLead("verify", nexusError("codex", CODEX_OUT, "codex login")))), out.out);
  assert.deepEqual(failed, { ok: false, reason: lead(CODEX_OUT) });

  doctorAt(p, "verify", { exit: 0, stdout: READY });
  const [ready, passed] = await ask();
  assert.equal(ready.code, 0, ready.err);
  assert.deepEqual(passed, { ok: true });

  for (const text of [out.out, out.err, ready.out, ready.err, JSON.stringify(failed), JSON.stringify(passed)]) {
    // The header names the stub's own path, in whatever temporary folder the runner has.
    assert.doesNotMatch(text.replaceAll(stub!.bin, "mur"), /claude/i);
  }
});

// ── S6: a driver nexus does not know ────────────────────────────────────────

test("S6: on a driver transit knows no login for, silence is a warning and an unchecked probe", async () => {
  const p = board("judge");
  const [run, probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), probe(p, "judge")]);
  assert.equal(run.code, 0, run.err);
  const unchecked: DoctorFinding = {
    severity: "warning",
    code: "nexus-login-unchecked",
    block: "login",
    subject: "acme/driver-mystery",
    message: "member lead (judge/murmur.yaml): transit knows no login for acme/driver-mystery, so it is not checked",
    fix: "check that the harness acme/driver-mystery drives is logged in as the user transit runs as",
  };
  assert.ok(run.out.includes(block("Judge  ready  roster rosters/judge", unchecked)), run.out);
  assert.deepEqual(probed, {
    ok: "unchecked",
    why: lead(`${path.join(p.folders.judge, "murmur.yaml")} declares acme/driver-mystery, a driver whose login transit does not know`),
  });
});

test("S6: what mur says of an unknown driver's harness stands alone, and fails the probe when it is a problem", async () => {
  const p = board("judge");
  const file = path.join(p.folders.judge, "murmur.yaml");
  const out: DoctorFinding = { ...MUR_CLAUDE_OUT, subject: "mystery", message: "mystery is not logged in for this user: run `mystery login`" };
  doctorAt(p, "judge", doctorSays(out));
  const ask = () => Promise.all([check(p), probe(p, "judge")]);
  const [{ addresses: [refused] }, failed] = await ask();
  assert.deepEqual([refused.verdict, refused.errors, refused.warnings], ["refused", [out], []]);
  assert.deepEqual(failed, { ok: false, reason: lead(`acme/driver-mystery: ${out.message}`) });

  const notChecked: DoctorFinding = { ...MUR_NOT_CHECKED, subject: "mystery" };
  doctorAt(p, "judge", doctorSays(notChecked));
  const [ready] = (await check(p)).addresses;
  assert.deepEqual([ready.verdict, ready.errors, ready.warnings], ["ready", [], [notChecked]]);

  // A process manifest naming no driver: the probe's reason names the manifest instead.
  fs.writeFileSync(file, processManifest("judge", null));
  doctorAt(p, "judge", doctorSays(out));
  const [{ addresses: [unnamed] }, unnamedProbe] = await ask();
  assert.deepEqual([unnamed.errors, unnamed.warnings], [[out], []]);
  assert.deepEqual(unnamedProbe, { ok: false, reason: lead(`${file}: ${out.message}`) });
});

// A driver declared with `source:`. Every mur that serves `doctor --json` refuses a scope on a
// `source:` entry, so the driver has a bare name, which is never one transit knows a login for.
const LOCAL_SOURCE_YAML =
  "name: local/build\nversion: 0.1.0\n" +
  "artifacts:\n  - name: driver-claude-code\n    runtime: driver\n    local_source: true\n    source: ./driver\n" +
  "inference:\n  transport: process\n  driver:\n    artifact: driver-claude-code\n";
const LOCAL_SOURCE_UNCHECKED: DoctorFinding = {
  severity: "warning",
  code: "nexus-login-unchecked",
  block: "login",
  subject: "driver-claude-code",
  message: "member lead (build/murmur.yaml): transit knows no login for driver-claude-code, so it is not checked",
  fix: "check that the harness driver-claude-code drives is logged in as the user transit runs as",
};
/** What a mur that recognizes `source:` only on skill and tool entries says of any `source:` driver. */
const MUR_NO_SOURCE_DRIVER: DoctorFinding = {
  severity: "error",
  code: "E-MAN-003",
  block: "project",
  subject: null,
  message:
    "murmur.yaml: invalid artifact declaration at index 0: artifact 'driver-claude-code' declares 'source:' on 'runtime: driver'; " +
    "'source:' is recognized only on 'runtime: skill' and 'runtime: tool' entries",
  fix: "",
};

test("local source driver: when mur reports nothing, the stage is ready with a warning naming the driver and the probe is unchecked", async () => {
  const p = board("build", "verify");
  const file = path.join(p.folders.build, "murmur.yaml");
  fs.writeFileSync(file, LOCAL_SOURCE_YAML);
  const [run, report, local, installed] = await Promise.all([nexus(["doctor", "--project", p.dir]), check(p), probe(p, "build"), probe(p, "verify")]);
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.includes(block("Build  ready  roster rosters/build", LOCAL_SOURCE_UNCHECKED)), run.out);
  // The same silence about an installed driver means mur checked it and found it logged in.
  assert.deepEqual(
    report.addresses.map((a) => [a.address, a.verdict, a.errors, a.warnings]),
    [
      ["Build", "ready", [], [LOCAL_SOURCE_UNCHECKED]],
      ["Verify", "ready", [], []],
    ],
  );
  assert.deepEqual(local, { ok: "unchecked", why: lead(`${file} declares driver-claude-code, a driver whose login transit does not know`) });
  assert.deepEqual(installed, { ok: true });
});

test("local source driver: when mur refuses the manifest itself, transit adds its warning and no error", async () => {
  const p = board("build");
  const file = path.join(p.folders.build, "murmur.yaml");
  fs.writeFileSync(file, LOCAL_SOURCE_YAML);
  doctorAt(p, "build", doctorSays(MUR_NO_SOURCE_DRIVER));
  const [report, probed] = await Promise.all([check(p), probe(p, "build")]);
  const [build] = report.addresses;
  assert.deepEqual([build.verdict, build.errors, build.warnings], ["refused", [MUR_NO_SOURCE_DRIVER], [LOCAL_SOURCE_UNCHECKED]]);
  assert.deepEqual(probed, { ok: "unchecked", why: lead(`${file} declares driver-claude-code, a driver whose login transit does not know`) });
});

// ── S7: mur could not say ───────────────────────────────────────────────────

test("S7: a login mur could not check leaves Build ready with mur's warning once, and the probe unchecked", async () => {
  const p = board("build");
  doctorAt(p, "build", doctorSays(MUR_NOT_CHECKED));
  const [run, probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), probe(p, "build")]);
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.includes(block("Build  ready  roster rosters/build", MUR_NOT_CHECKED)), run.out);
  assert.equal(run.out.split("W-RUN-013").length, 2, run.out);
  assert.ok(!run.out.includes("nexus-login"), run.out);
  assert.deepEqual(probed, { ok: "unchecked", why: lead(`${path.join(p.folders.build, "murmur.yaml")}: ${MUR_NOT_CHECKED.message}`) });
});

test("S7: a doctor that prints no JSON leaves Build unchecked with no nexus-login, and the probe unchecked", async () => {
  const p = board("build", "judge");
  for (const f of Object.keys(p.folders)) doctorAt(p, f, { exit: 0, stdout: "Doctor says hello\n" });
  const [run, report, ...probed] = await Promise.all([nexus(["doctor", "--project", p.dir]), check(p), probe(p, "build"), probe(p, "judge")]);
  assert.equal(run.code, 1, run.err);
  const [build, judge] = report.addresses;
  assert.deepEqual([build.verdict, build.errors, build.warnings], ["unchecked", [], []]);
  assert.deepEqual([judge.verdict, judge.errors, judge.warnings.map((w) => w.code)], ["unchecked", [], ["nexus-login-unchecked"]]);
  assert.ok(run.out.includes("Build  unchecked  roster rosters/build: mur doctor --json printed no JSON document\nJudge  unchecked  "), run.out);
  for (const [i, f] of ["build", "judge"].entries()) {
    assert.deepEqual(probed[i], {
      ok: "unchecked",
      why: lead(`${path.join(p.folders[f], "murmur.yaml")}: the harness login is not checked: mur doctor --json printed no JSON document`),
    });
  }
});

test("a mur that cannot run capsule stages is the only verdict: no login finding beside it", async () => {
  const p = board("build");
  stub!.restore();
  stub = installMurStub(NO_COMMANDS_MAP);
  const preset = (await loadPreset(p.presetFile)).preset;
  const report = await checkReadiness(preset, { projectDir: p.dir, rerun: "nexus transit doctor", host: HOST });
  assert.equal(report.kind, "mur-refused");
  assert.ok(!JSON.stringify(report).includes("nexus-login"), JSON.stringify(report));
  assert.deepEqual(stub.doctorRuns(), []);
});

// ── S8: the drivers ─────────────────────────────────────────────────────────

async function seeded(p: ReadinessProject): Promise<void> {
  const b = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(b, [
      { title: "Build card", stage: "Build" },
      { title: "Verify card", stage: "Verify" },
    ]);
  } finally {
    await b.close();
  }
}

test("S8: a tick holds a logged-out Build, says what to do on stderr, and claims and launches nothing", async () => {
  const p = board("build", "verify");
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  doctorAt(p, "verify", doctorSays(MUR_CODEX_OUT));
  await seeded(p);
  const run = await nexus(["tick", "--project", p.dir]);
  assert.equal(run.code, 0, run.err);
  assert.ok(run.out.includes(`unready    Build  roster rosters/build is refused on ${HOST}: E-RUN-064 ${MUR_CLAUDE_OUT.message}\n`), run.out);
  assert.ok(run.err.includes(block("Build  refused  roster rosters/build", MUR_CLAUDE_OUT, NEXUS_CLAUDE_OUT)), run.err);
  assert.ok(run.err.includes(block("Verify  refused  roster rosters/verify", MUR_CODEX_OUT, ofLead("verify", nexusError("codex", CODEX_OUT, "codex login")))), run.err);
  assert.deepEqual(stub!.runCalls(), []);
  const b = await openBoard({ projectDir: p.dir });
  try {
    const cards = await b.listCards();
    assert.deepEqual(cards.map((c) => [c.stage, c.status]).sort(), [["Build", "idle"], ["Verify", "idle"]]);
    assert.deepEqual(await b.liveLeases(), []);
  } finally {
    await b.close();
  }
});

test("S8: the gate's recheck keeps a logged-out Build held and releases it once the token is set", async () => {
  const p = board("build", "verify");
  doctorAt(p, "build", OUT_UNTIL_TOKEN);
  const preset = (await loadPreset(p.presetFile)).preset;
  const first = await check(p);
  const b = await openBoard({ projectDir: p.dir });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.resume();
  const clock = { now: 1_800_000_000_000 };
  try {
    const gate = createReadinessGate({
      board: b,
      preset,
      projectDir: p.dir,
      file: p.presetFile,
      reloader: null,
      reloads: { usePreset: () => true },
      engine: { holdDispatching: () => {} },
      io: { stdout, stderr },
      host: HOST,
      daemonId: dmn(1),
      rerun: "nexus transit daemon",
      now: () => clock.now,
      recheckMs: 1000,
    });
    await gate.start(first);
    assert.equal(gate.view().holdFor("Verify"), null);
    assert.equal(gate.view().holdFor("Build")?.verdict, "refused");

    clock.now += 1000;
    await gate.beforeTick();
    assert.equal(gate.view().holdFor("Build")?.verdict, "refused");

    process.env[TOKEN] = FAKE_TOKEN;
    clock.now += 1000;
    await gate.beforeTick();
    assert.equal(gate.view().holdFor("Build"), null);
    assert.ok(out.includes(`ready      Build  roster rosters/build on ${HOST}\n`), out);
  } finally {
    await b.close();
  }
});

// ── S10: the token's value is never printed ─────────────────────────────────

test("S10: the token's value appears in no output of doctor, its JSON, tick or the probe, ready or refused", async () => {
  const sentinel = "SECRET-SENTINEL-e773";
  const p = board("build");
  await openBoard({ projectDir: p.dir }).then((b) => b.close());
  process.env[TOKEN] = sentinel;
  for (const [yaml, verdict] of [[BUILD_YAML, "ready"], [BUILD_YAML_NOT_ALLOWED, "refused"]]) {
    fs.writeFileSync(path.join(p.folders.build, "murmur.yaml"), yaml);
    doctorAt(p, "build", OUT_UNTIL_TOKEN);
    const [probed, ...runs] = await Promise.all([
      probe(p, "build"),
      nexus(["doctor", "--project", p.dir, "--json"]),
      nexus(["doctor", "--project", p.dir]),
      nexus(["tick", "--project", p.dir]),
    ]);
    assert.equal(JSON.parse(runs[0].out).verdict, verdict);
    const said = [...runs.flatMap((r) => [r.out, r.err]), JSON.stringify(probed)];
    for (const text of said) assert.ok(!text.includes(sentinel), text);
  }
  // Nor does the stub keep it.
  const dir = path.dirname(stub!.bin);
  for (const f of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, f), "utf8").includes(sentinel), f);
});

// ── Rosters and http ────────────────────────────────────────────────────────

test("a roster stage and an http manifest stage get no login finding; an unreadable manifest gets none either", async () => {
  const p = makeReadinessProject(["api"], [
    manifestStage("Api", "api"),
    {
      name: "Team",
      executor: { type: "roster", roster: { path: "../../rosters/panel" }, template: "../../templates/brief.md", stage_intent: "t" },
      advance_on: "executor_success",
      workspace_provider: { type: "none" },
    },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  const rosterDir = writePanelRoster(p.dir);
  // A process manifest beside the roster is not what the roster runs.
  fs.writeFileSync(path.join(rosterDir, "murmur.yaml"), VERIFY_YAML);
  fs.writeFileSync(path.join(p.folders.api, "murmur.yaml"), "name: local/api\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-codex-cli\n    runtime: driver\ninference:\n  model: x\n");
  stub = installMurStub();
  stub.setDoctor("*", { exit: 0, stdout: READY });
  const report = await check(p);
  for (const a of report.addresses) {
    assert.deepEqual([a.address, a.verdict, a.errors, a.warnings], [a.address, "ready", [], []]);
  }
  const missing = path.join(SCRATCH, "missing");
  const unreadable: BoundCapsule = { key: `roster:${missing}`, kind: "roster", label: "roster missing", path: missing, dir: missing, addresses: [] };
  assert.deepEqual(loginFindings(unreadable, [MUR_CODEX_OUT]), []);
  const installedDir = path.join(SCRATCH, "installed-roster");
  fs.mkdirSync(installedDir, { recursive: true });
  fs.writeFileSync(path.join(installedDir, "roster.yaml"), "roster_version: 1\nmembers:\n  - name: x\n    capsule: local/x\n    version: 1.0.0\n    entry: true\n");
  const installed: BoundCapsule = { key: `roster:${installedDir}`, kind: "roster", label: "roster installed-roster", path: installedDir, dir: installedDir, addresses: [] };
  assert.deepEqual(loginFindings(installed, [MUR_CODEX_OUT]), []);
});
