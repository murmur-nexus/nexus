// c1a4b55f S6: `nexus transit preset install` warns, under "readiness", where a capsule bound
// to a stage that produces deliverables cannot file a kind it produces (its tool-report
// lists other kinds, it has no tool-report, or its kinds are malformed), notes capsules it
// cannot read the kinds of, and adds the fix to "left to do". None of it changes the exit.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-kinds-test-")));
const ORIGINAL_HOME = process.env.HOME;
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

function writeFiles(dir: string, files: Record<string, string>): void {
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
}

interface Ran {
  code: number;
  out: string;
  err: string;
}

async function install(pkg: string, project: string, extra: string[] = []): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["preset", "install", pkg, "--project", project, "--yes", ...extra], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    presetInstall: { run: async () => ({ exit: 0, stdout: "", stderr: "" }), env: {}, home: process.env.HOME! },
  });
  return { code, out, err };
}

function manifest(name: string, report: string | null): string {
  return `name: ${name}
version: "0.1.0"
runtime: capsule
artifacts:
  - { name: murmur/tool-read, runtime: tool, version: "0.5.0" }
${report ?? ""}`;
}

/** A one member roster whose lead is `capsules/<name>`. */
const sourceRoster = (name: string) => `roster_version: 1\nmembers:\n  - name: lead\n    source: ../../capsules/${name}\n    entry: true\n`;

const stage = (name: string, produces: string, roster: string) => `  - name: ${name}
    executor:
      type: roster
      roster: ${roster}
      template: templates/briefing.md
    advance_on: executor_success
    produces: [${produces}]
`;

/** S6: a planner listing only plan, an open builder, a branch stage with a no-report manifest and an installed lead, a malformed checker. */
const S6: Record<string, string> = {
  "package.yaml": 'format: 1\nname: kinds\nversion: "0.1.0"\nrequires: { mur: ">=0.18.0" }\n',
  "preset.yaml": `version: 2
name: "Kinds"
deliverable_kinds:
  - { name: plan, label: "Plan" }
  - { name: touch-list, label: "Touch list" }
  - { name: risk, label: "Risk" }
  - { name: record, label: "Record" }
  - { name: change, label: "Change" }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
${stage("Plan", "plan, touch-list", "{ path: rosters/planner }")}${stage("Build", "record", "{ path: rosters/builder }")}  - name: Ship
    mode: branch
    default_track: bot
    tracks:
      - name: bot
        executor:
          type: roster
          roster: { path: rosters/bot }
          template: templates/briefing.md
      - name: team
        executor:
          type: roster
          roster: { path: rosters/team }
          template: templates/briefing.md
    advance_on: executor_success
    produces: [change]
${stage("Check", "plan", "{ path: rosters/checker }")}${stage("Recheck", "touch-list, risk", "{ path: rosters/planner }")}  - name: Done
    executor: null
    advance_on: manual
`,
  "capsules/planner/murmur.yaml": manifest(
    "planner",
    "  - name: murmur/tool-report\n    runtime: tool\n    version: \"0.9.0\"\n    config:\n      config_version: 1\n      deliverables:\n        kinds: [plan]\n",
  ),
  "capsules/builder/murmur.yaml": manifest("builder", '  - { name: murmur/tool-report, runtime: tool, version: "0.9.0" }\n'),
  "capsules/bot/murmur.yaml": manifest("bot", null),
  "capsules/checker/murmur.yaml": manifest(
    "checker",
    "  - name: murmur/tool-report\n    runtime: tool\n    version: \"0.9.0\"\n    config:\n      deliverables: { kinds: plan }\n",
  ),
  "rosters/planner/roster.yaml": sourceRoster("planner"),
  "rosters/builder/roster.yaml": sourceRoster("builder"),
  "rosters/bot/roster.yaml": sourceRoster("bot"),
  "rosters/checker/roster.yaml": sourceRoster("checker"),
  "rosters/team/roster.yaml": "roster_version: 1\nmembers:\n  - name: lead\n    capsule: demo/team\n    version: \"0.1.0\"\n    entry: true\n",
  "templates/briefing.md": "{{ card }}\n",
};

function section(out: string, heading: string): string[] {
  const lines = out.split("\n");
  const start = lines.indexOf(heading) + 1;
  let end = start;
  while (end < lines.length && !/^[a-z][a-z ]+$/.test(lines[end]) && lines[end] !== "") end++;
  return lines.slice(start, end);
}

test("S6: each produced kind a bound capsule cannot file is warned once per capsule and kind, naming its stages; the fix is left to do; exit 0", async () => {
  const pkg = freshDir("kinds");
  writeFiles(pkg, S6);
  const project = freshDir("project");
  const r = await install(pkg, project);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  for (const rel of Object.keys(S6).filter((f) => f !== "package.yaml")) assert.ok(fs.existsSync(path.join(project, ".nexus", "transit", rel)), rel);
  assert.ok(fs.existsSync(path.join(project, ".nexus", "transit", INSTALL_RECORD)));

  const readiness = section(r.out, "readiness");
  const kindLines = readiness.filter((l) => /cannot file deliverable kind|^ {2}unchecked: /.test(l));
  assert.deepEqual(kindLines, [
    '  warning: manifest .nexus/transit/capsules/planner/murmur.yaml cannot file deliverable kind "touch-list" (produced by stage "Plan"; stage "Recheck"): its tool-report lists deliverables.kinds plan, so a report naming touch-list is refused',
    '  warning: manifest .nexus/transit/capsules/bot/murmur.yaml cannot file deliverable kind "change" (produced by stage "Ship", track "bot"): it declares no tool-report artifact',
    '  warning: manifest .nexus/transit/capsules/checker/murmur.yaml cannot file deliverable kind "plan" (produced by stage "Check"): its tool-report\'s deliverables.kinds is not a list of kind names, which tool-report refuses as config_invalid',
    '  warning: manifest .nexus/transit/capsules/planner/murmur.yaml cannot file deliverable kind "risk" (produced by stage "Recheck"): its tool-report lists deliverables.kinds plan, so a report naming risk is refused',
    '  unchecked: capsule demo/team@0.1.0 (stage "Ship", track "team"): transit reads tool-report kinds from a manifest file only',
  ]);
  // The kinds lines come before the doctor text.
  const firstDoctor = readiness.findIndex((l) => /^ {2}host test-host/.test(l));
  assert.ok(firstDoctor > readiness.indexOf(kindLines[kindLines.length - 1]), readiness.join("\n"));
  assert.doesNotMatch(r.out, /builder\/murmur\.yaml cannot file/);
  assert.doesNotMatch(r.out, /cannot file deliverable kind "plan" \(produced by stage "Plan"/);

  assert.deepEqual(section(r.out, "left to do"), [
    "  - add touch-list, risk to deliverables.kinds in the tool-report entry of .nexus/transit/capsules/planner/murmur.yaml",
    "  - add a murmur/tool-report artifact to .nexus/transit/capsules/bot/murmur.yaml",
    "  - fix deliverables.kinds in the tool-report entry of .nexus/transit/capsules/checker/murmur.yaml: a list of kind names, plan among them",
  ]);
});

test("S6: the shipped research preset prints no kind warning", async () => {
  const project = freshDir("research");
  execFileSync("git", ["init", "-q", "-b", "main", project]);
  const r = await install(path.join(REPO, "presets", "transit", "research"), project, ["--no-install"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.doesNotMatch(r.out, /cannot file deliverable kind/);
  assert.doesNotMatch(r.out, /^ {2}unchecked: /m);
});
