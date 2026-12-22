// b0563b32: a preset package that binds a mur roster, from tests/fixtures/preset-packages/roster-set/.
// `{{ param.x }}` in its roster.yaml, the `source:` path included, is filled at `preset install`;
// `preset verify` compares the filled roster.yaml like any file; `preset needs` reads the chosen
// member's manifest; a `source:` that leaves the package is refused; and a package that binds a
// roster must ask for the mur whose `mur run --roster` takes --workdir and --context.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import type { PresetNeedsDocument } from "../src/transit/presetPackage/needs.js";
import { rosterMurRequirement } from "../src/transit/presetPackage/requires.js";
import { ROSTER_LEAD_FOLDER_MUR } from "../src/transit/run/murCheck.js";
import { installMurStub } from "./support/murStub.js";

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "roster-set");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-roster-test-")));
const ORIGINAL_HOME = process.env.HOME;
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(process.env.HOME);
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = path.join(TMP, "machine.sqlite");
/** `mur --version` meets the package's `requires.mur`. */
const stub = installMurStub({ murVersion: ROSTER_LEAD_FOLDER_MUR });
const LIBRARY = path.join(TMP, "library");
fs.mkdirSync(LIBRARY);
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL_HOME;
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

let counter = 0;
function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** A copy of the fixture with `edit` applied to each named file's text. */
function variant(edits: Record<string, (text: string) => string> = {}): string {
  const dir = freshDir("pkg");
  fs.cpSync(FIXTURE, dir, { recursive: true });
  for (const [rel, edit] of Object.entries(edits)) {
    const file = path.join(dir, rel);
    fs.writeFileSync(file, edit(fs.readFileSync(file, "utf8")));
  }
  return dir;
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function cli(argv: string[], io: Partial<TransitCliIo> = {}): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetLibrary: LIBRARY,
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }) },
    ...io,
  });
  return { code, out, err };
}

const install = (pkg: string, project: string, sets: string[] = []) =>
  cli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", ...sets.flatMap((s) => ["--set", s])]);

async function needs(pkg: string, sets: string[] = []): Promise<PresetNeedsDocument> {
  const r = await cli(["preset", "needs", pkg, ...sets.flatMap((s) => ["--set", s]), "--json"]);
  assert.equal(r.code, 0, r.err);
  return JSON.parse(r.out) as PresetNeedsDocument;
}

test("S11: install fills the roster.yaml's source and model, and preset verify reports a match", async () => {
  const project = freshDir("project");
  const r = await install(FIXTURE, project, ["transport=set2-http", "build_model=m-x"]);
  assert.equal(r.code, 0, r.out + r.err);
  const roster = fs.readFileSync(path.join(project, ".nexus", "transit", "rosters", "build", "roster.yaml"), "utf8");
  assert.match(roster, /source: \.\.\/\.\.\/capsules\/set2-http\/build\n/);
  assert.match(roster, /model: "m-x"\n/);
  assert.ok(!roster.includes("{{"), roster);

  const verify = await cli(["preset", "verify", "--project", project]);
  assert.equal(verify.code, 0, verify.out + verify.err);
  assert.match(verify.out, /matches: \d+ files as installed\n$/);
});

test("S11: preset needs reads the member the transport chooses, and names transport when it has no value", async () => {
  const http = await needs(FIXTURE, ["transport=set2-http"]);
  assert.deepEqual(http.capsules, [{ manifest: "capsules/set2-http/build/murmur.yaml", installed: null, driver: { artifact: "murmur/driver-anthropic", version: "0.26.0" } }]);
  assert.deepEqual(http.credentials.map((c) => [c.name, c.manifests]), [["ANTHROPIC_API_KEY", ["capsules/set2-http/build/murmur.yaml"]]]);
  assert.deepEqual(http.harnessLogins, []);
  assert.deepEqual(http.unresolved, []);

  const process = await needs(FIXTURE);
  assert.deepEqual(process.capsules.map((c) => c.manifest), ["capsules/set1-process/build/murmur.yaml"]);
  assert.deepEqual(process.harnessLogins.map((l) => [l.driver, l.harness]), [["murmur/driver-claude-code", "claude-code"]]);

  const open = variant({ "package.yaml": (t) => t.replace("    default: set1-process\n", "") });
  const undecided = await needs(open);
  assert.deepEqual(undecided.capsules, [], "a member chosen by a parameter with no value gives no capsule");
  assert.deepEqual(undecided.unresolved, ["transport"]);
});

test("S11: a source: path that leaves the package is refused, naming the roster file and the member", async () => {
  const pkg = variant({ "rosters/build/roster.yaml": (t) => t.replace("source: ../../capsules/{{ param.transport }}/build", "source: ../../../outside/build") });
  const project = freshDir("project");
  const r = await install(pkg, project);
  assert.equal(r.code, 1, r.out + r.err);
  assert.ok(
    r.err.includes(
      "rosters/build/roster.yaml: member lead: source ../../../outside/build lies outside the package; every file a preset names must be inside the package folder, or it would not travel with it",
    ),
    r.err,
  );
  assert.equal(fs.existsSync(path.join(project, ".nexus", "transit", "preset.yaml")), false);
});

const REQUIREMENT =
  `preset.yaml: stage "Build" binds a roster, whose lead takes its work folder and conversation from mur run --roster --workdir/--context; ` +
  `set requires: { mur: ">=${ROSTER_LEAD_FOLDER_MUR}" } in package.yaml (mur ${ROSTER_LEAD_FOLDER_MUR} is the first release that has them)`;

test("S12: a package that binds a roster without requires.mur at the roster release is refused at install", async () => {
  for (const edit of [(t: string) => t.replace(/^requires: .*\n/m, ""), (t: string) => t.replace(/^requires: .*\n/m, 'requires: { mur: ">=0.17.0" }\n')]) {
    const project = freshDir("project");
    const r = await install(variant({ "package.yaml": edit }), project);
    assert.equal(r.code, 1, r.out + r.err);
    assert.ok(r.err.includes(REQUIREMENT), r.err);
    assert.equal(fs.existsSync(path.join(project, ".nexus", "transit", "preset.yaml")), false);
  }
});

test("rosterMurRequirement: one problem naming the first roster stage or track; none without a roster or with the release", () => {
  const text = fs.readFileSync(path.join(FIXTURE, "preset.yaml"), "utf8");
  const pkg = (mur: string | null) => ({ dir: FIXTURE, preset: "preset.yaml", requires: { mur, nexus: null } });
  assert.deepEqual(rosterMurRequirement(pkg(null), text), [REQUIREMENT]);
  assert.deepEqual(rosterMurRequirement(pkg(">=0.17.9"), text), [REQUIREMENT]);
  assert.deepEqual(rosterMurRequirement(pkg(`>=${ROSTER_LEAD_FOLDER_MUR}`), text), []);
  assert.deepEqual(rosterMurRequirement(pkg(">=1.0.0"), text), []);
  const none = text.replace(/\nstages:\n[\s\S]*$/, "\nstages:\n  - name: Done\n    executor: null\n    advance_on: manual\n");
  assert.ok(!none.includes("type: roster"));
  assert.deepEqual(rosterMurRequirement(pkg(null), none), []);
  const track = text.replace(
    "    executor:\n      type: roster\n      roster: { path: rosters/build }\n      template: templates/briefing.md\n      stage_intent: \"Build it.\"\n",
    "    mode: branch\n    tracks:\n      - name: team\n        executor: { type: roster, roster: { path: rosters/build }, template: templates/briefing.md }\n",
  );
  assert.deepEqual(rosterMurRequirement(pkg(null), track), [REQUIREMENT.replace('stage "Build"', 'stage "Build", track "team"')]);
});
