// c1a4b55f: a preset package names the credentials it needs; each board picks the variable
// with --credential, keeps the one it recorded, or takes the default; the install says
// which are set (config.yaml credentials, then the environment) and never prints a value.
// S1 happy path, S2 two boards and upgrades, S3 a missing credential never stops the
// install or changes its exit, S4 a value is never printed or written, S5 refusals before
// writing, S7 a package that declares none installs as before.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { INSTALL_RECORD, type InstallRecord } from "../src/transit/presetPackage/index.js";
import { REFUSED_MISSING_ARTIFACT } from "./fixtures/murDoctorJson.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-credentials-test-")));
const ORIGINAL_HOME = process.env.HOME;
// `~` expands against this, and nothing a test does reaches the user's own home.
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
});

const REPO = path.resolve(import.meta.dirname, "..");
let counter = 0;

function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

type FileSpec = string | { text: string; mode: number };

function makePackage(files: Record<string, FileSpec>, name = "pkg"): string {
  const dir = freshDir(name);
  writeFiles(dir, files);
  return dir;
}

function writeFiles(dir: string, files: Record<string, FileSpec>): void {
  for (const [rel, spec] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof spec === "string" ? spec : spec.text);
    if (typeof spec !== "string") fs.chmodSync(file, spec.mode);
  }
}

/** A home with no ~/.murmur/config.yaml, or one whose config.yaml holds `config`. */
function scratchHome(config: string | null = null): string {
  const home = freshDir("home");
  if (config !== null) writeFiles(home, { ".murmur/config.yaml": config });
  return home;
}

const PRESET = `version: 2
name: "Demo"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/briefing.md
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

const MANIFEST = `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    gateway:
      endpoint: https://api.github.com
      api_key: \${{{ credential.github }}}
    config:
      repo: "{{ param.repo }}"
`;

const CREDENTIALS = `credentials:
  - name: github
    default: GITHUB_TOKEN
    description: "a token for {{ param.repo }}"
`;

/** S1's package: one parameter, one credential, named in a manifest gateway and a script. */
function credPackage(opts: { version?: string; credentials?: string; manifest?: string; env?: string } = {}): Record<string, FileSpec> {
  return {
    "package.yaml": `format: 1
name: cred
version: "${opts.version ?? "0.1.0"}"
parameters:
  - { name: repo, type: text, question: "Repo?" }
${opts.credentials ?? CREDENTIALS}requires: { mur: ">=0.18.0" }
`,
    "preset.yaml": PRESET,
    "rosters/agent/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/agent\n    entry: true\n",
    "capsules/agent/murmur.yaml": opts.manifest ?? MANIFEST,
    "capsules/agent/murmur.lock": "lock_version: 3\nartifacts: []\n",
    "templates/briefing.md": "# Briefing\n\n{{ card }}\n",
    "scripts/env.sh": { text: opts.env ?? "#!/bin/sh\nexport TOKEN_NAME={{ credential.github }}\n", mode: 0o755 },
  };
}

interface Ran {
  code: number;
  out: string;
  err: string;
  runs: { argv: string[]; cwd: string | undefined }[];
}

interface InstallIo {
  env?: NodeJS.ProcessEnv;
  home?: string;
}

async function cli(argv: string[], io: InstallIo = {}, extra: Partial<TransitCliIo> = {}): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const runs: Ran["runs"] = [];
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: {
      run: async (cmd, cwd) => {
        runs.push({ argv: cmd, cwd });
        return { exit: 0, stdout: "", stderr: "" };
      },
      env: io.env ?? {},
      home: io.home ?? scratchHome(),
    },
    ...extra,
  });
  return { code, out, err, runs };
}

function install(pkg: string, project: string, extra: string[] = [], io: InstallIo = {}): Promise<Ran> {
  return cli(["preset", "install", pkg, "--project", project, "--yes", ...extra], io);
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

function record(project: string): InstallRecord {
  return JSON.parse(fs.readFileSync(transit(project, INSTALL_RECORD), "utf8")) as InstallRecord;
}

function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

function apiKey(project: string): string {
  const m = parseYaml(fs.readFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "utf8")) as { artifacts: { gateway?: { api_key?: string } }[] };
  return m.artifacts[0].gateway!.api_key!;
}

function assertRefusedBeforeWriting(r: Ran, project: string, ...patterns: RegExp[]): void {
  assert.equal(r.code, 1, `${r.out}\n${r.err}`);
  for (const p of patterns) assert.match(r.err, p);
  assert.match(r.err, /nothing was written/);
  assert.equal(fs.existsSync(transit(project)), false, "no .nexus/transit/ is made");
  assert.deepEqual(r.runs, [], "no install command ran");
}

/** The lines under "left to do". */
function leftToDo(out: string): string[] {
  const lines = out.split("\n");
  return lines.slice(lines.indexOf("left to do") + 1).filter((l) => l !== "");
}

test("S1: a declared credential renders its variable into the manifest and a script, is recorded, and shows as set", async () => {
  const pkg = makePackage(credPackage());
  const project = freshDir("project");
  const r = await install(pkg, project, ["--set", "repo=o/n"], { env: { GITHUB_TOKEN: "x" } });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(apiKey(project), "${GITHUB_TOKEN}");
  assert.equal(fs.readFileSync(transit(project, "scripts", "env.sh"), "utf8"), "#!/bin/sh\nexport TOKEN_NAME=GITHUB_TOKEN\n");
  for (const f of filesUnder(transit(project))) assert.doesNotMatch(fs.readFileSync(transit(project, f), "utf8"), /\{\{\s*credential\./, f);
  assert.deepEqual(record(project).credentials, { github: "GITHUB_TOKEN" });
  const headings = r.out.split("\n").filter((l) => /^[a-z][a-z ]+$/.test(l));
  assert.deepEqual(headings, ["parameters", "credentials", "files", "git", "artifacts", "readiness", "left to do"]);
  assert.match(r.out, /^ {2}github +GITHUB_TOKEN +default +set$/m);
  assert.doesNotMatch(r.out, /mur config set/);
});

test("S2: two boards read two variables; a reinstall keeps the recorded one; an upgrade keeps it; a dropped credential is forgotten", async () => {
  const pkg = makePackage(credPackage());
  const a = freshDir("board-a");
  const b = freshDir("board-b");
  const ra = await install(pkg, a, ["--set", "repo=o/a"]);
  const rb = await install(pkg, b, ["--set", "repo=o/b", "--credential", "github=GITHUB_TOKEN_FORGE"]);
  assert.equal(ra.code, 0, `${ra.out}\n${ra.err}`);
  assert.equal(rb.code, 0, `${rb.out}\n${rb.err}`);
  assert.equal(apiKey(a), "${GITHUB_TOKEN}");
  assert.equal(apiKey(b), "${GITHUB_TOKEN_FORGE}");
  assert.equal(fs.readFileSync(transit(b, "scripts", "env.sh"), "utf8"), "#!/bin/sh\nexport TOKEN_NAME=GITHUB_TOKEN_FORGE\n");
  assert.deepEqual(record(a).credentials, { github: "GITHUB_TOKEN" });
  assert.deepEqual(record(b).credentials, { github: "GITHUB_TOKEN_FORGE" });
  assert.match(ra.out, /^ {2}github +GITHUB_TOKEN +default +not set$/m);
  assert.match(rb.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +not set$/m);

  // Reinstall B with no flag: the recorded variable, the manifest unchanged.
  const again = await install(pkg, b);
  assert.equal(again.code, 0, `${again.out}\n${again.err}`);
  assert.match(again.out, /^ {2}github +GITHUB_TOKEN_FORGE +recorded +not set$/m);
  assert.match(again.out, /^ {2}unchanged +capsules\/agent\/murmur\.yaml$/m);
  assert.equal(apiKey(b), "${GITHUB_TOKEN_FORGE}");

  // A new flag rewrites and records.
  const other = await install(pkg, b, ["--credential", "github=GITHUB_TOKEN_OTHER"]);
  assert.equal(other.code, 0, `${other.out}\n${other.err}`);
  assert.match(other.out, /^ {2}refreshed +capsules\/agent\/murmur\.yaml$/m);
  assert.equal(apiKey(b), "${GITHUB_TOKEN_OTHER}");
  assert.deepEqual(record(b).credentials, { github: "GITHUB_TOKEN_OTHER" });

  // An upgrade whose default changed keeps A's recorded variable.
  const v2 = makePackage(credPackage({ version: "0.2.0", credentials: CREDENTIALS.replace("default: GITHUB_TOKEN", "default: GH_TOKEN") }), "cred-v2");
  const up = await install(v2, a);
  assert.equal(up.code, 0, `${up.out}\n${up.err}`);
  assert.match(up.out, /\(upgrade from 0\.1\.0\)/);
  assert.match(up.out, /^ {2}github +GITHUB_TOKEN +recorded +not set$/m);
  assert.equal(apiKey(a), "${GITHUB_TOKEN}");
  assert.deepEqual(record(a).credentials, { github: "GITHUB_TOKEN" });

  // A version that drops the credential forgets it.
  const v3 = makePackage(
    credPackage({ version: "0.3.0", credentials: "", manifest: MANIFEST.replace("${{{ credential.github }}}", "${GITHUB_TOKEN}"), env: "#!/bin/sh\n" }),
    "cred-v3",
  );
  const dropped = await install(v3, a);
  assert.equal(dropped.code, 0, `${dropped.out}\n${dropped.err}`);
  assert.match(dropped.out, /^credentials\n {2}forgotten github \(this version no longer declares it\)$/m);
  assert.deepEqual(record(a).credentials, {});
});

test("S3: a missing credential is reported with the command to set it; it never stops the install or changes its exit", async () => {
  const pkg = makePackage(credPackage());
  const flag = ["--set", "repo=o/n", "--credential", "github=GITHUB_TOKEN_FORGE"];

  const missing = freshDir("missing");
  const r = await install(pkg, missing, flag, { env: {}, home: scratchHome() });
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.ok(fs.existsSync(transit(missing, "capsules", "agent", "murmur.yaml")));
  assert.deepEqual(record(missing).credentials, { github: "GITHUB_TOKEN_FORGE" });
  assert.match(r.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +not set$/m);
  assert.deepEqual(
    leftToDo(r.out).filter((l) => l.includes("mur config set")),
    ["  - mur config set -g credentials.GITHUB_TOKEN_FORGE <a token for o/n>   # credential github is not set"],
  );

  // Set in ~/.murmur/config.yaml.
  const inConfig = freshDir("in-config");
  const c = await install(pkg, inConfig, flag, { env: {}, home: scratchHome('credentials:\n  GITHUB_TOKEN_FORGE: "x"\n') });
  assert.equal(c.code, 0, `${c.out}\n${c.err}`);
  assert.match(c.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +set$/m);
  assert.doesNotMatch(c.out, /mur config set/);

  // Set in the environment.
  const inEnv = freshDir("in-env");
  const e = await install(pkg, inEnv, flag, { env: { GITHUB_TOKEN_FORGE: "x" }, home: scratchHome() });
  assert.match(e.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +set$/m);
  assert.doesNotMatch(e.out, /mur config set/);

  // Blank in both is not set.
  const blank = freshDir("blank");
  const bl = await install(pkg, blank, flag, { env: { GITHUB_TOKEN_FORGE: "  " }, home: scratchHome('credentials:\n  GITHUB_TOKEN_FORGE: ""\n') });
  assert.equal(bl.code, 0, `${bl.out}\n${bl.err}`);
  assert.match(bl.out, /^ {2}github +GITHUB_TOKEN_FORGE +--credential +not set$/m);

  // No description: <value>.
  const bare = makePackage(credPackage({ credentials: "credentials:\n  - { name: github, default: GITHUB_TOKEN }\n" }), "bare");
  const bareProject = freshDir("bare-project");
  const nd = await install(bare, bareProject, ["--set", "repo=o/n"]);
  assert.equal(nd.code, 0, `${nd.out}\n${nd.err}`);
  assert.ok(leftToDo(nd.out).includes("  - mur config set -g credentials.GITHUB_TOKEN <value>   # credential github is not set"), nd.out);

  // A refused readiness exits 1 whether or not the credential is set: the credential never decides it.
  for (const env of [{}, { GITHUB_TOKEN_FORGE: "x" }]) {
    const refused = freshDir("refused");
    stub.setDoctor(transit(refused, "rosters", "agent"), { stdout: REFUSED_MISSING_ARTIFACT, exit: 1 });
    const rr = await install(pkg, refused, flag, { env, home: scratchHome() });
    assert.equal(rr.code, 1, rr.out);
    assert.ok(fs.existsSync(transit(refused, INSTALL_RECORD)));
  }
});

test("S4: a credential's value is never printed, recorded or written", async () => {
  const CONFIG_SENTINEL = "c1a4-sentinel-config-7f3e";
  const ENV_SENTINEL = "c1a4-sentinel-env-91ab";
  const pkg = makePackage(credPackage());
  const runs: { project: string; r: Ran }[] = [];
  for (const io of [
    { env: {}, home: scratchHome(`credentials:\n  GITHUB_TOKEN: "${CONFIG_SENTINEL}"\n`) },
    { env: { GITHUB_TOKEN: ENV_SENTINEL }, home: scratchHome() },
    { env: { GITHUB_TOKEN: ENV_SENTINEL }, home: scratchHome(`credentials:\n  GITHUB_TOKEN: "${CONFIG_SENTINEL}"\n`) },
    { env: { OTHER: ENV_SENTINEL }, home: scratchHome(`credentials:\n  OTHER: "${CONFIG_SENTINEL}"\n`) },
  ]) {
    const project = freshDir("sentinel");
    runs.push({ project, r: await install(pkg, project, ["--set", "repo=o/n"], io) });
  }
  assert.match(runs[0].r.out, /^ {2}github +GITHUB_TOKEN +default +set$/m);
  assert.match(runs[1].r.out, /^ {2}github +GITHUB_TOKEN +default +set$/m);
  assert.match(runs[3].r.out, /^ {2}github +GITHUB_TOKEN +default +not set$/m);
  for (const { project, r } of runs) {
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    for (const s of [CONFIG_SENTINEL, ENV_SENTINEL]) {
      assert.ok(!r.out.includes(s) && !r.err.includes(s), "not in the output");
      for (const f of filesUnder(transit(project))) assert.ok(!fs.readFileSync(transit(project, f), "utf8").includes(s), f);
    }
  }
});

test("S5: an unknown or ill-formed --credential, an unknown {{ credential.x }} and a placeholder in a key are refused before writing", async () => {
  const pkg = makePackage(credPackage());
  const repo = ["--set", "repo=o/n"];
  let project = freshDir("refused");
  assertRefusedBeforeWriting(
    await install(pkg, project, [...repo, "--credential", "gitlab=X"]),
    project,
    /credential gitlab: the package declares no credential gitlab; it declares github/,
  );
  const none = makePackage(credPackage({ credentials: "", manifest: MANIFEST.replace("${{{ credential.github }}}", "${GITHUB_TOKEN}"), env: "#!/bin/sh\n" }), "none");
  project = freshDir("refused");
  assertRefusedBeforeWriting(await install(none, project, [...repo, "--credential", "gitlab=X"]), project, /credential gitlab: the package declares no credential gitlab; it declares none/);
  project = freshDir("refused");
  assertRefusedBeforeWriting(
    await install(pkg, project, [...repo, "--credential", "github=gh-token"]),
    project,
    /credential github: "gh-token" from --credential is not a variable name mur reads: upper-case letters, digits and underscores, not starting with a digit/,
  );
  const unknown = makePackage(credPackage({ env: "#!/bin/sh\nexport T={{ credential.gitlab }}\n" }), "unknown");
  project = freshDir("refused");
  assertRefusedBeforeWriting(await install(unknown, project, repo), project, /scripts\/env\.sh line 2: \{\{ credential\.gitlab \}\} names no credential the package declares/);
  const keyed = makePackage({ ...credPackage(), "extra.yaml": '"{{ credential.github }}": 1\n' }, "keyed");
  project = freshDir("refused");
  assertRefusedBeforeWriting(await install(keyed, project, repo), project, /extra\.yaml line 1: \{\{ credential\.github \}\} stands in a mapping key/);
});

test("S5: every package.yaml credentials error is refused before writing, naming its field and line", async () => {
  const cases: [string, RegExp][] = [
    ["credentials: github\n", /package\.yaml line 6: credentials: must be a list/],
    ["credentials:\n  - github\n", /package\.yaml line 7: credentials\[0\]: must be a mapping \(name, default, description\)/],
    ["credentials:\n  - { name: github, default: GITHUB_TOKEN, scope: repo }\n", /credentials\[0\]\.scope: unknown key; a credential takes name, default, description/],
    ["credentials:\n  - { default: GITHUB_TOKEN }\n", /line 7: credentials\[0\]: name is required/],
    ["credentials:\n  - { name: GitHub, default: GITHUB_TOKEN }\n", /credentials\[0\]\.name: must be lower-case letters, digits and underscores, starting with a letter, got "GitHub"/],
    ["credentials:\n  - { name: github, default: GITHUB_TOKEN }\n  - { name: github, default: GH_TOKEN }\n", /line 8: credentials\[1\]\.name: github is declared twice/],
    ["credentials:\n  - { name: github }\n", /credentials\[0\]: default is required/],
    [
      "credentials:\n  - { name: github, default: gh_token }\n",
      /credentials\[0\]\.default: must be a variable name mur reads: upper-case letters, digits and underscores, not starting with a digit, got "gh_token"/,
    ],
    ["credentials:\n  - { name: github, default: GITHUB_TOKEN, description: 3 }\n", /credentials\[0\]\.description: must be a non-empty string/],
    ['credentials:\n  - { name: github, default: GITHUB_TOKEN, description: "  " }\n', /credentials\[0\]\.description: must be a non-empty string/],
    [
      'credentials:\n  - { name: github, default: GITHUB_TOKEN, description: "for {{ param.nope }}" }\n',
      /package\.yaml credentials\[0\]\.description: \{\{ param\.nope \}\} names no parameter the package declares/,
    ],
    [
      `${CREDENTIALS}after_install:\n  - "set {{ credential.gitlab }}"\n`,
      /package\.yaml after_install\[0\]: \{\{ credential\.gitlab \}\} names no credential the package declares/,
    ],
  ];
  for (const [credentials, pattern] of cases) {
    const pkg = makePackage(credPackage({ credentials }), "bad");
    const project = freshDir("refused");
    assertRefusedBeforeWriting(await install(pkg, project, ["--set", "repo=o/n"]), project, pattern);
  }
  // A credential may share a parameter's name.
  const shared = makePackage(credPackage({ credentials: "credentials:\n  - { name: repo, default: REPO_TOKEN }\n", env: "#!/bin/sh\nexport T={{ credential.repo }} R={{ param.repo }}\n", manifest: MANIFEST.replace("${{{ credential.github }}}", "${X}") }), "shared");
  const project = freshDir("shared");
  const r = await install(shared, project, ["--set", "repo=o/n"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.equal(fs.readFileSync(transit(project, "scripts", "env.sh"), "utf8"), "#!/bin/sh\nexport T=REPO_TOKEN R=o/n\n");
});

test("S5: --credential without = and a repeated --credential are usage errors (exit 2), writing nothing", async () => {
  const pkg = makePackage(credPackage());
  for (const [flags, pattern] of [
    [["--credential", "github"], /--credential takes <name>=<VARIABLE>, got "github"/],
    [["--credential", "=X"], /--credential takes <name>=<VARIABLE>, got "=X"/],
    [["--credential", "github=A", "--credential", "github=B"], /--credential github is given twice/],
  ] as const) {
    const project = freshDir("usage");
    const r = await install(pkg, project, ["--set", "repo=o/n", ...flags]);
    assert.equal(r.code, 2, `${r.out}\n${r.err}`);
    assert.match(r.err, pattern);
    assert.ok(r.err.includes(TRANSIT_USAGE_HINT));
    assert.equal(fs.existsSync(transit(project)), false);
  }
});

test("S7: a package that declares no credentials installs as before: no section, literal ${GITHUB_TOKEN} kept, --credential refused", async () => {
  // The fixture is a bare preset folder; its roster stages need a newer mur, which only a package.yaml can require.
  const coding = freshDir("coding-pkg");
  fs.cpSync(path.join(REPO, "tests", "fixtures", "transit", "presets", "coding-pipeline"), coding, { recursive: true });
  fs.writeFileSync(path.join(coding, "package.yaml"), 'format: 1\nname: coding-pipeline\nversion: "0.1.0"\nrequires: { mur: ">=0.18.0" }\n');
  const project = freshDir("coding");
  const r = await install(coding, project, ["--no-install"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.doesNotMatch(r.out, /^credentials$/m);
  const headings = r.out.split("\n").filter((l) => /^[a-z][a-z ]+$/.test(l));
  assert.deepEqual(headings, ["parameters", "files", "git", "artifacts", "readiness", "left to do"]);
  const rel = ["capsules", "coding-agent", "murmur.yaml"];
  assert.ok(fs.readFileSync(transit(project, ...rel)).equals(fs.readFileSync(path.join(coding, ...rel))), "the manifest is copied byte for byte");
  assert.deepEqual(record(project).credentials, {});
  const refused = freshDir("coding-refused");
  assertRefusedBeforeWriting(await install(coding, refused, ["--no-install", "--credential", "github=X"]), refused, /credential github: the package declares no credential github; it declares none/);
});

// b5adc4e3 S9: `credentials[].when` selects a credential by the parameter values, as
// `conditional_files[].when` selects files. Every credential renders; install reports, checks and
// lists under "left to do" only the selected ones, and `preset needs` lists those, naming in
// `unresolved` a parameter with no value that decides one.
const SELECTED_MANIFEST = `name: agent
version: "0.1.0"
runtime: capsule
artifacts:
  - name: murmur/tool-github
    runtime: tool
    version: "0.6.0"
    gateway:
      endpoint: https://api.github.com
      api_key: \${{{ credential.gh }}}
    config:
      repo: "{{ param.repo }}"
      key: "\${{{ credential.key }}}"
`;

function selectedPackage(credentials: string): Record<string, FileSpec> {
  return {
    ...credPackage({ manifest: SELECTED_MANIFEST, env: "#!/bin/sh\nexport T={{ credential.gh }}\n" }),
    "package.yaml": `format: 1
name: cred
version: "0.1.0"
parameters:
  - { name: repo, type: text, question: "Repo?" }
  - { name: transport, type: select, question: "Which set?", options: [a, b] }
${credentials}requires: { mur: ">=0.18.0" }
`,
  };
}

const SELECTED = `credentials:
  - name: gh
    default: GH_TOKEN
  - name: key
    default: KEY
    when: { transport: b }
    description: "an API key for set b"
`;

test("S9: a credential whose when does not hold is rendered, and neither reported nor left to do", async () => {
  const pkg = makePackage(selectedPackage(SELECTED), "selected");
  for (const transport of ["a", "b"]) {
    const project = freshDir(`selected-${transport}`);
    const r = await install(pkg, project, ["--set", "repo=o/n", "--set", `transport=${transport}`], { env: {}, home: scratchHome() });
    assert.equal(r.code, 0, `${r.out}\n${r.err}`);
    const section = r.out.slice(r.out.indexOf("\ncredentials\n"), r.out.indexOf("\nfiles\n"));
    assert.match(section, /^ {2}gh +GH_TOKEN +default +not set$/m);
    const todo = leftToDo(r.out).filter((l) => l.includes("mur config set"));
    if (transport === "a") {
      assert.doesNotMatch(section, /key/);
      assert.deepEqual(todo, ["  - mur config set -g credentials.GH_TOKEN <value>   # credential gh is not set"]);
    } else {
      assert.match(section, /^ {2}key +KEY +default +not set$/m);
      assert.deepEqual(todo, [
        "  - mur config set -g credentials.GH_TOKEN <value>   # credential gh is not set",
        "  - mur config set -g credentials.KEY <an API key for set b>   # credential key is not set",
      ]);
    }
    // Every credential renders, selected or not.
    const manifest = parseYaml(fs.readFileSync(transit(project, "capsules", "agent", "murmur.yaml"), "utf8")) as { artifacts: { config: { key: string } }[] };
    assert.equal(manifest.artifacts[0].config.key, "${KEY}");
    assert.equal(apiKey(project), "${GH_TOKEN}");
  }
});

test("S9: a credential's when is checked as a conditional_files when, naming its field", async () => {
  const cases: [string, RegExp][] = [
    [SELECTED.replace("when: { transport: b }", "when: { nope: x }"), /credentials\[1\]\.when\.nope: names no parameter the package declares; it declares repo, transport/],
    [SELECTED.replace("when: { transport: b }", "when: { transport: c }"), /credentials\[1\]\.when\.transport: transport is a select parameter: must be one of the options a, b, got "c"/],
    [SELECTED.replace("when: { transport: b }", "when: {}"), /credentials\[1\]\.when: must name at least one parameter/],
  ];
  for (const [credentials, pattern] of cases) {
    const pkg = makePackage(selectedPackage(credentials), "bad-when");
    const project = freshDir("refused-when");
    assertRefusedBeforeWriting(await install(pkg, project, ["--set", "repo=o/n", "--set", "transport=a"]), project, pattern);
  }
});

test("S9: preset needs lists a selected credential, and names in unresolved a parameter with no value that decides one", async () => {
  const pkg = makePackage(selectedPackage(SELECTED), "needs");
  const needs = async (...sets: string[]) => {
    const r = await cli(["preset", "needs", pkg, ...sets.flatMap((s) => ["--set", s]), "--json"]);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out) as { credentials: { name: string; declaredAs: string[] }[]; unresolved: string[] };
  };
  const a = await needs("repo=o/n", "transport=a");
  assert.deepEqual(a.credentials.map((c) => c.name), ["GH_TOKEN"]);
  assert.deepEqual(a.unresolved, []);
  const b = await needs("repo=o/n", "transport=b");
  assert.deepEqual(b.credentials.map((c) => [c.name, c.declaredAs]), [["GH_TOKEN", ["gh"]], ["KEY", ["key"]]]);
  const open = await needs("repo=o/n");
  assert.deepEqual(open.credentials.map((c) => c.name), ["GH_TOKEN", "KEY"]);
  assert.ok(open.unresolved.includes("transport"), JSON.stringify(open));
});
