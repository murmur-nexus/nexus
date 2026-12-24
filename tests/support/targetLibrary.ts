// A preset library for the `nexus transit target` tests: package folders as
// `preset install` reads them (`package.yaml` format 1), each `<library>/<name>/`.
// `demo` runs script stages only and starts no capsule; `agent` and `scoped` bind one
// one member roster; `twoCapsulePackage` binds two; `transportPackage` and
// `transportCapsulePackage` are written differently under each value of a setting; `tmpdemo` gives its Build stage a tmpdir workspace.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import { doltliteLockFile } from "../../src/transit/board/doltliteFile.js";
import { boardPaths } from "../../src/transit/board/paths.js";
import { runTransitCli } from "../../src/transit/cli.js";
import type { TransitCliIo } from "../../src/transit/command.js";
import type { TargetIo } from "../../src/transit/target/io.js";
import { doltLog, rawCount } from "./transitBoard.js";

export type PackageFiles = Record<string, string | { text: string; mode: number }>;

/** Writes `files` under `<library>/<name>/`. */
export function writePackage(library: string, name: string, files: PackageFiles): string {
  const dir = path.join(library, name);
  for (const [rel, spec] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof spec === "string" ? spec : spec.text);
    if (typeof spec !== "string") fs.chmodSync(file, spec.mode);
  }
  return dir;
}

function packageYaml(name: string, version: string, parameters = ""): string {
  return `format: 1\nname: ${name}\nversion: "${version}"\n${parameters}`;
}

/** packageYaml for a package whose stages bind rosters, with the `requires.mur` that `rosterMurRequirement` asks for. */
function rosterPackageYaml(name: string, version: string, parameters = ""): string {
  return packageYaml(name, version, `requires: { mur: ">=0.18.0" }\n${parameters}`);
}

/** A roster.yaml with one `source:` member, `lead`, the entry. */
function oneMemberRoster(source: string): string {
  return `roster_version: 1\nmembers:\n  - name: lead\n    source: ${source}\n    entry: true\n`;
}

const GREETING = `parameters:
  - name: greeting
    type: text
    question: "How should the board greet?"
    default: hello
`;

/** Backlog (manual), Build (a script), Done (manual); no workspace. */
export const DEMO_PRESET = `version: 2
name: "Demo"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Build
    executor: { type: script, purpose: "Does nothing", apply: "true", reverse: "true" }
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

/** `demo`: script stages only, one parameter `greeting` with a default. */
export function demoPackage(version = "0.1.0"): PackageFiles {
  return {
    "package.yaml": packageYaml("demo", version, GREETING),
    "preset.yaml": DEMO_PRESET,
    "notes/greeting.txt": "{{ param.greeting }}\n",
  };
}

/** `tmpdemo`: demo's stages, Build with a tmpdir workspace under `root`. */
export function tmpdirPackage(root: string): PackageFiles {
  return {
    "package.yaml": packageYaml("tmpdemo", "0.1.0"),
    "preset.yaml": DEMO_PRESET.replace("workspace_provider: { type: none }", `workspace_provider: { type: tmpdir, config: { root: ${JSON.stringify(root)} } }`),
  };
}

/** A package with one roster stage, Work (`rosters/agent`, member `capsules/agent`), whose murmur.yaml declares `artifacts` (`<scope>/<name>@<version>`). */
export function capsulePackage(name: string, artifacts: string[], extra: { required?: string } = {}): PackageFiles {
  const list = artifacts
    .map((a) => {
      const at = a.lastIndexOf("@");
      return `  - name: ${a.slice(0, at)}\n    runtime: tool\n    version: "${a.slice(at + 1)}"\n`;
    })
    .join("");
  const required = extra.required === undefined ? "" : `parameters:\n  - name: ${extra.required}\n    type: text\n    question: "Needed?"\n`;
  return {
    "package.yaml": rosterPackageYaml(name, "0.1.0", required),
    "preset.yaml": `version: 2
name: "${name}"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/agent }
      template: templates/brief.md
      stage_intent: "Do the work."
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
    "rosters/agent/roster.yaml": oneMemberRoster("../../capsules/agent"),
    "capsules/agent/murmur.yaml": `name: local/agent\nversion: "0.1.0"\nruntime: capsule\ninference:\n  model: stub\n${list === "" ? "" : `artifacts:\n${list}`}`,
    "templates/brief.md": "# Brief\n\n{{ card }}\n",
  };
}

/**
 * A package with two roster stages: Backlog (manual), Plan (`rosters/plan`, member
 * `capsules/plan`), Build (`rosters/build`, member `capsules/build`), Done (manual). Each
 * capsule folder carries a `murmur.lock`, so its install is `mur install --frozen`.
 */
export function twoCapsulePackage(name: string): PackageFiles {
  const stage = (stageName: string, dir: string) => `  - name: ${stageName}
    executor:
      type: roster
      roster: { path: rosters/${dir} }
      template: templates/brief.md
      stage_intent: "Do the ${dir}."
    advance_on: executor_success
`;
  const manifest = (dir: string) => `name: local/${dir}\nversion: "0.1.0"\nruntime: capsule\ninference:\n  model: stub\nartifacts:\n  - name: murmur/tool-read\n    runtime: tool\n    version: "0.3.0"\n`;
  return {
    "package.yaml": rosterPackageYaml(name, "0.1.0"),
    "preset.yaml": `version: 2
name: "${name}"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
${stage("Plan", "plan")}${stage("Build", "build")}  - name: Done
    executor: null
    advance_on: manual
`,
    "rosters/plan/roster.yaml": oneMemberRoster("../../capsules/plan"),
    "rosters/build/roster.yaml": oneMemberRoster("../../capsules/build"),
    "capsules/plan/murmur.yaml": manifest("plan"),
    "capsules/plan/murmur.lock": "version = 1\n",
    "capsules/build/murmur.yaml": manifest("build"),
    "capsules/build/murmur.lock": "version = 1\n",
    "templates/brief.md": "# Brief\n\n{{ card }}\n",
  };
}

const TRANSPORT = `parameters:
  - name: transport
    type: text
    pattern: '^(set1-process|set2-http)$'
    question: "Which transport?"
    default: set1-process
`;

/**
 * `transport`: Backlog (manual), Build (a script the setting `transport` picks: it fails under
 * `set1-process` and passes under `set2-http`), Done (manual). `build` adds keys to Build.
 */
export function transportPackage(version = "0.1.0", name = "transport", build = ""): PackageFiles {
  return {
    "package.yaml": packageYaml(name, version, TRANSPORT),
    "preset.yaml": `version: 2
name: "Transport"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Build
${build}    executor: { type: script, purpose: "Runs the chosen transport", apply: "sh .nexus/transit/transports/{{ param.transport }}/run.sh", reverse: "true" }
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
    "transports/set1-process/run.sh": "exit 1\n",
    "transports/set2-http/run.sh": "exit 0\n",
  };
}

/**
 * `transportcaps`: one roster stage, Work, bound to `rosters/work`, whose member is
 * `capsules/<transport>`, both folders placed, each with a `murmur.lock`. Its briefing template holds the setting `note`,
 * which the preset file does not.
 */
export function transportCapsulePackage(): PackageFiles {
  const manifest = (dir: string, artifact: string) => `name: local/${dir}\nversion: "0.1.0"\nruntime: capsule\ninference:\n  model: stub\nartifacts:\n  - name: ${artifact}\n    runtime: tool\n    version: "0.3.0"\n`;
  return {
    "package.yaml": rosterPackageYaml("transportcaps", "0.1.0", `${TRANSPORT}  - name: note
    type: text
    question: "What should every briefing say?"
    default: "nothing yet"
`),
    "preset.yaml": `version: 2
name: "Transport capsules"
mode: transit
workspace_provider: { type: none }
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: roster
      roster: { path: rosters/work }
      template: templates/brief.md
      stage_intent: "Do the work."
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`,
    "rosters/work/roster.yaml": oneMemberRoster("../../capsules/{{ param.transport }}"),
    "capsules/set1-process/murmur.yaml": manifest("set1-process", "murmur/tool-read"),
    "capsules/set1-process/murmur.lock": "version = 1\n",
    "capsules/set2-http/murmur.yaml": manifest("set2-http", "acme/tool-http"),
    "capsules/set2-http/murmur.lock": "version = 1\n",
    "templates/brief.md": "# Brief\n\n{{ param.note }}\n\n{{ card }}\n",
  };
}

/** A library under `root` holding `demo` 0.1.0. */
export function makeTargetLibrary(root: string): string {
  const library = path.join(root, "lib");
  writePackage(library, "demo", demoPackage());
  return library;
}

/**
 * Every file under `dir` with its size, mtime and bytes' sha, sorted, for "nothing changed".
 * A `.content.doltlite.creating-<pid>-<hex>-lock` file is left out: the process that
 * created the board writes it, empty, some tens of milliseconds after the board file is
 * published and closed (doltlite's sidecar lock of the temporary file), so under load it
 * can appear after a run has returned. The next open ignores it (transitBoard.files.test.ts).
 */
export function treeFingerprint(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (/^\.content\.doltlite\.creating-\d+-[0-9a-f]+-lock$/.test(e.name)) continue;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = fs.statSync(p);
        out.push(`${path.relative(dir, p)} ${st.size} ${st.mtimeMs} ${createHash("sha256").update(fs.readFileSync(p)).digest("hex")}`);
      } else out.push(`${path.relative(dir, p)} (other)`);
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * `treeFingerprint` of a board's project, for "nothing changed" on a board this process has
 * opened. The content file is compared by its commits and its count of uncommitted changes,
 * not by its bytes: a closed doltlite connection rewrites `content.doltlite` and its lock
 * file when it is garbage collected, which can be at any moment of a later run.
 */
export function boardFingerprint(project: string): string[] {
  const { contentFile } = boardPaths(project);
  const skipped = [contentFile, doltliteLockFile(contentFile)].map((f) => `${path.relative(project, f)} `);
  const files = treeFingerprint(project).filter((l) => !skipped.some((s) => l.startsWith(s)));
  if (!fs.existsSync(contentFile)) return files;
  const commits = doltLog(contentFile).map((c) => `commit ${c.hash} ${c.committer} ${c.message}`);
  return [...files, ...commits, `uncommitted changes: ${rawCount(contentFile, "SELECT count(*) FROM dolt_status")}`];
}

/** Every file under `dir`, as text, for "this string is in none of them". */
export function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p).includes(needle)) hits.push(p);
    }
  };
  walk(dir);
  return hits;
}

// ── Running the verbs in-process ────────────────────────────────────────────


class Collect extends Writable {
  text = "";
  override _write(chunk: Buffer | string, _e: BufferEncoding, done: () => void): void {
    this.text += chunk.toString();
    done();
  }
}

/** The unit seams of a host with no systemd units, for every test that does not test them. */
export const NO_UNITS: Pick<TargetIo, "startDaemonInUnit" | "stopDaemonUnit"> = {
  startDaemonInUnit: async () => ({ kind: "not-linux" }),
  stopDaemonUnit: async () => "gone",
};

export interface TargetRun {
  code: number;
  out: string;
  err: string;
  /** stdout parsed as one JSON document; null when it is not one. */
  doc: any;
}

/**
 * `nexus transit target <argv>` through runTransitCli, its output kept. The nexus version is
 * a fixed one unless `io` gives its own, so a provision starts no git to read the checkout's.
 * No systemd unit is started or stopped unless `io.target` gives those seams: the daemon is
 * started as on a host that is not Linux.
 */
export async function runTarget(argv: string[], io: Partial<TransitCliIo> = {}): Promise<TargetRun> {
  const out = new Collect();
  const err = new Collect();
  const code = await runTransitCli(["target", ...argv], { cwd: io.cwd ?? process.cwd(), stdout: out, stderr: err, interactive: false, nexusVersion: "1.0.0", ...io, target: { ...NO_UNITS, ...io.target } });
  let doc: any = null;
  try {
    doc = JSON.parse(out.text);
  } catch {
    doc = null;
  }
  return { code, out: out.text, err: err.text, doc };
}

/**
 * A proc root that is never created: under it no control group reads, so no test looks at
 * `/proc/<pid>` of a fake pid that may be a real process on the host.
 */
export const NO_PROC_ROOT = path.join(os.tmpdir(), "nexus-no-proc-root-never-created");

/** Writes `<dir>/<key>/cgroup` as the cgroup v2 line `0::<path>` for each entry (`self` or a pid), and returns `dir`. */
export function fakeProcRoot(dir: string, groups: Record<string | number, string>): string {
  for (const [key, group] of Object.entries(groups)) {
    fs.mkdirSync(path.join(dir, key), { recursive: true });
    fs.writeFileSync(path.join(dir, key, "cgroup"), `0::${group}\n`);
  }
  return dir;
}

/**
 * A stand-in daemon: `startDaemon` records each start (its environment included) and returns pids from `firstPid` up;
 * the started board then has a "live driver" until `stop(project)`, or SIGTERM through
 * `signal` when `releaseOnTerm` (default true). A pid is alive while it holds a board.
 * `exitAtOnce`: the next start appends that line to its log, and its pid is never alive and
 * never takes the board. `goneAfterTake`: the next start holds the board for one
 * `driverAlive` look, then is gone. Its `io` reads control groups under NO_PROC_ROOT and
 * does not wait to re-check a taken board.
 */
export function fakeDaemon(firstPid = 4242) {
  let next = firstPid;
  const live = new Map<string, number>();
  /** Boards whose holder lets go after the next look. */
  const once = new Map<string, number>();
  const starts: { projectDir: string; presetFile: string | null; logFile: string; maxCapsules?: string | null; env?: NodeJS.ProcessEnv }[] = [];
  const signals: { pid: number; signal: string }[] = [];
  const state: { releaseOnTerm: boolean; exitAtOnce: string | null; goneAfterTake: boolean } = { releaseOnTerm: true, exitAtOnce: null, goneAfterTake: false };
  const io: Pick<TargetIo, "startDaemon" | "driverAlive" | "signal" | "procRoot" | "pidAlive" | "daemonSettleMs"> = {
    startDaemon(opts) {
      starts.push({ ...opts });
      const pid = next++;
      if (state.exitAtOnce !== null) {
        fs.mkdirSync(path.dirname(opts.logFile), { recursive: true });
        fs.appendFileSync(opts.logFile, `${state.exitAtOnce}\n`);
        state.exitAtOnce = null;
        return pid;
      }
      live.set(opts.projectDir, pid);
      if (state.goneAfterTake) {
        once.set(opts.projectDir, pid);
        state.goneAfterTake = false;
      }
      return pid;
    },
    driverAlive(projectDir) {
      const pid = live.get(projectDir);
      if (pid === undefined) return null;
      if (once.get(projectDir) === pid) {
        once.delete(projectDir);
        live.delete(projectDir);
      }
      return { pid };
    },
    signal(pid, signal) {
      signals.push({ pid, signal });
      if (signal === "SIGTERM" && state.releaseOnTerm) for (const [dir, p] of live) if (p === pid) live.delete(dir);
    },
    procRoot: NO_PROC_ROOT,
    pidAlive: (pid) => [...live.values()].includes(pid),
    daemonSettleMs: 0,
  };
  return {
    io,
    starts,
    signals,
    state,
    /** The board's driver goes away, as a daemon that died. */
    stop(projectDir: string) {
      live.delete(projectDir);
    },
    /** A driver holds the board with `pid`. */
    hold(projectDir: string, pid: number) {
      live.set(projectDir, pid);
    },
  };
}
