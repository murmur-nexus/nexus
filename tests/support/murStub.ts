// A stand-in `mur` first on $PATH, answering every command murmur-sdk-ts runs —
// `version --json`, `trace list --json`, `ps --json`, `token`, `conversation show --json`
// and `trace rm --json` — plus `--version`, nexus's own `stop <frm_id>`, readiness's
// `doctor --json` (run in the folder a capsule is checked from; with no setDoctor answer
// it prints the ready document of tests/fixtures/murDoctorJson.ts), Transit's `run --json --manifest`,
// `run --json --capsule --capsule-version` and `run --roster --json` (each serving the run
// from inside the stub process, each able to file a task report) and the report reader's
// `run --explain-scope --json`, by `--manifest=<path>` or by `--capsule --capsule-version`
// (an installed capsule, or a formation's entry member), and the skill commands' `list`
// (its table, by store), `install <ref>` (a canned pin), a bare project `install` or
// `install --frozen` (setProjectInstall, by working folder) and `nexus transit trace`'s `trace show`
// (its first lines: `── Session ──` and the session or path it was given), so nothing a test runs reaches the
// developer's own `mur`. Its `version --json` report lists the commands it serves, which is
// all the SDK judges it by. Modelled on murmur-sdk-ts's own test stub, which nexus cannot
// import. It knows no mur layout: every path it prints or removes is one a fixture handed it. Its state lives in one `state.json` beside it,
// and every call's argv and real working folder go to `calls.jsonl` and `cwds.jsonl`.
//
// The SDK keeps a found `commands` map per binary path for the life of the process, and
// nexus cannot reset it: a test that needs another map installs a new stub, never
// rewrites one in place.

import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { processStartToken, type MurCommand } from "murmur-sdk-ts";

import { READY } from "../fixtures/murDoctorJson.js";

export type StubCommand =
  | "trace list"
  | "trace show"
  | "ps"
  | "conversation show"
  | "trace rm"
  | "token"
  | "stop"
  | "doctor"
  | "run --explain-scope"
  | "list"
  | "install"
  | "run --help";

/** One artifact a `list` store holds (setList). */
export interface StubListRow {
  name: string;
  version: string;
  runtime: string;
}

/** A canned answer: with `exit`, write `stdout` (if any) and `stderr`, then exit with it; with only `stdout`, print it and exit 0. */
export interface StubAnswer {
  exit?: number;
  stderr?: string;
  stdout?: string;
  /** Honoured only by `doctor` answers given with setDoctor: wait this long before answering. */
  sleepMs?: number;
  /**
   * Honoured only by `doctor` answers given with setDoctor. Given instead of this answer when
   * the doctor process has `variable` set and the murmur.yaml in its folder, or for a roster folder
   * a source: member's murmur.yaml, names it, as mur
   * passes a driver's login check only the variables the manifest allows. The variable's value
   * is written to none of the stub's files.
   */
  whenEnv?: { variable: string; answer: StubAnswer };
}

/**
 * How one `run` behaves (setRun). It ends `delayMs` after its task arrives — a single capsule's
 * first `SendMessage`, a formation's `--task` at once — writing `stderr` and exiting `exit`.
 * `--deadline=N` ends it at N s with `error[E-RUN-053]` and exit 1; SIGTERM ends it with 143.
 */
export interface StubRunBehaviour {
  /** Default 0. */
  exit?: number;
  /** Default 50. */
  delayMs?: number;
  /**
   * When the clock of `--deadline=N` starts: with the stub's process (default), or, for a
   * single capsule, when its task arrives, so a slow launch takes nothing from the N seconds.
   */
  deadlineFrom?: "start" | "task";
  stderr?: string;
  /** Default a fresh `ses_` id per run. */
  sessionId?: string;
  /** Default a fresh `frm_` id per run (roster runs only). */
  formationId?: string;
  /** The readiness line's `name`; default "stub-capsule". */
  name?: string;
  /** The readiness line's `version`; default "0.1.0". */
  version?: string;
  /**
   * The task report the run files before it exits, at `<host_path>/reports/<sessionId>.json`,
   * where `host_path` is the tool-report row setExplainScope gave `reportScope`, and
   * `sessionId` the readiness line's `session_id`. An object is written as JSON, with the run's
   * session id as `session_id` when it has none; a string is written raw.
   */
  report?: object | string;
  /**
   * The setExplainScope key whose tool-report row `report` is filed under: default the run's
   * `--manifest`, or `<name>@<version>` of its `--capsule`. A roster run, which has neither,
   * names its entry member's `<scope>/<name>@<version>`.
   */
  reportScope?: string;
  /**
   * The capsule is not an agent: given `--deadline`, the run writes mur's E-IO-003 refusal to
   * stderr and exits 1 before its readiness line. Without `--deadline` it runs as usual.
   */
  noInference?: true;
  /** Every launch writes this to stderr and exits 1 before its readiness line. */
  refuse?: string;
  /**
   * A roster run's non-entry members, printed on its formation line in this order, each with
   * `pid: process.pid` and `url: "127.0.0.1:9"`. `sessionId` defaults to a fresh `ses_` id,
   * `workdir` to `/nowhere/formations/<formation_id>/<name>`. Default none.
   */
  peers?: { name: string; sessionId?: string; workdir?: string }[];
}

/** One `host_paths` row as `mur run --explain-scope --json` prints it. */
export interface StubHostPath {
  path: string;
  declared: string;
  access: string;
  mechanism: string;
  credential_location: string | null;
}

/** What `run --explain-scope --json` answers for one key. */
export type StubExplainScope =
  | { stateStores?: StubStateStore[]; hostPaths?: unknown[] }
  | { exit: number; stderr?: string };

/** One `state_stores` row as `mur run --explain-scope --json` prints it. */
export interface StubStateStore {
  artifact: string;
  store: string;
  host_path: string;
}

/** A signal a `run` received. */
export interface StubRunSignal {
  sessionId: string;
  formationId: string | null;
  signal: string;
  /** Since that `mur run` started. */
  afterMs: number;
}

/** One `doctor` run: its argv after `mur`, its working directory's real path, and the roster.yaml and murmur.yaml there at the time, if any. */
export interface DoctorRun {
  args: string[];
  cwd: string;
  rosterYaml: string | null;
  murmurYaml: string | null;
}

export interface MurStubOptions {
  /** The report's `mur_version`, and what `--version` prints after `murmur-cli `. Default "nexus-stub". */
  murVersion?: string;
  /** The report's `commands`; `null` leaves `commands` out of the report. Default DOCUMENTED_COMMANDS. */
  servedCommands?: Record<string, number> | null;
  /** The report's `packages`, the WIT packages the stub says it serves. Default `[]`. */
  servedPackages?: { package: string; version: string }[];
  /** When set, `version --json` gives this canned answer instead of the report. */
  versionJson?: StubAnswer;
  /** When set, every served command (not `version --json` or `--version`) writes `stderr` and exits with this status. */
  exit?: number;
  stderr?: string;
  /** When set, every served command (not `version --json` or `--version`) prints this raw instead of its answer. */
  stdout?: string;
  /**
   * Per-command answers; each wins over the top-level fields. None applies to `version --json`
   * or `--version`. `stop` answers only by canned answer, defaulting to E-RUN-022.
   */
  commands?: Partial<Record<StubCommand, StubAnswer>>;
  /**
   * Whether the `--workdir` and `--context` entries of `run --help` say `With --roster`, as a
   * mur whose `mur run --roster` takes them (0.18.0 and later) does. Default true for both;
   * `false` makes both entries say nothing of `--roster`.
   */
  rosterFlags?: boolean | { workdir: boolean; context: boolean };
}

export interface InstalledMurStub {
  /** The stub's `mur`, mode 0o755. */
  bin: string;
  /** Rewrites the listing `trace list --workdir=<workdir>` prints, newest first. */
  setListing(workdir: string, sessions: object[], extra?: object): void;
  /** Makes `trace list --workdir=<workdir>` alone write `stderr` (mur's `error[E-…]` text) and exit 1. */
  setListingRefusal(workdir: string, stderr: string): void;
  /** What `ps --json` prints: `{ capsules, ...extra }`. Default `{ capsules: [] }`. */
  setRunning(capsules: object[], extra?: object): void;
  /** What `token <sessionId>` prints; undefined removes it. */
  setToken(sessionId: string, token: string | undefined): void;
  /** What `conversation show … -- <contextId> --json` prints, verbatim. */
  setConversation(contextId: string, shown: object): void;
  /** The directory `trace rm <sessionId> --workdir=<workdir>` removes as that session's session directory. */
  setSessionDir(workdir: string, sessionId: string, dir: string): void;
  /**
   * What `doctor` answers for `key`: an absolute directory (matched against the real path of
   * doctor's working directory) or `<scope>/<name>@<version>` (matched against the members of
   * the roster.yaml there), or `"*"` for any run nothing else matches. Each answer is given as
   * is. With no match, `doctor --json` prints the ready document and exits 0, and `doctor` without
   * `--json` refuses with E-ROS-007.
   */
  setDoctor(key: string, answer: StubAnswer): void;
  /** Every `doctor` run, oldest first. */
  doctorRuns(): DoctorRun[];
  /**
   * How `run` behaves for `key`: the absolute `--manifest` path, the absolute `--roster`
   * directory as passed, or `<name>@<version>` for `--capsule=<name> --capsule-version=<version>`.
   * Unset keys get the defaults of StubRunBehaviour.
   */
  setRun(key: string, behaviour: StubRunBehaviour): void;
  /**
   * What `run --explain-scope --json` answers for `key`: the absolute manifest path (matched
   * against `--manifest`), or `<scope>/<name>@<version>` (matched against `--capsule` and
   * `--capsule-version`, an installed capsule or a formation's entry member). A scope whose
   * `state_stores` are the rows given (and `host_paths`, printed only when given), or a canned
   * failure. Unset keys answer `state_stores: []` and print no `host_paths` key.
   */
  setExplainScope(key: string, answer: StubExplainScope): void;
  /**
   * What a store holds for `list`: `key` is an absolute project folder (matched against the
   * real path of `list`'s working directory) or `"global"`. `list` prints its working
   * directory's project rows, `-g` the global rows, and `--all` both behind a STORE column,
   * project rows first; an empty table is `No artifacts found.`.
   */
  setList(key: string, rows: StubListRow[]): void;
  /**
   * How `install <ref>` answers. A row is installed: appended to `<cwd>/murmur.lock` (created
   * as `lock_version: 3` with an empty `artifacts:` list) as `name` and `resolved_version`,
   * added to the working directory's project store, and `Installed <name>@<version>` written
   * to stderr. A StubAnswer is given as is. An unset ref refuses with E-REG-001.
   */
  setInstall(ref: string, answer: StubListRow | StubAnswer): void;
  /**
   * How a bare project `install` (argv `install` or `install --frozen`) answers: with
   * `cwdSuffix`, only when the real working folder ends with it (the longest matching suffix
   * wins); without one, everywhere else. Unset, it exits 0 and prints nothing.
   */
  setProjectInstall(answer: StubAnswer, cwdSuffix?: string): void;
  /** Every `install` call (any form), its argv and real working folder, oldest first. */
  installCalls(): { argv: string[]; cwd: string }[];
  /** The argv of every `run --json` (manifest or roster) that launched a run, oldest first. */
  runCalls(): string[][];
  /** The argv of every `run --explain-scope`, oldest first. */
  explainScopeCalls(): string[][];
  /** The `HOME` each `run --explain-scope` ran with (null when unset), oldest first. */
  explainScopeHomes(): (string | null)[];
  /** Every `SendMessage` a single-capsule run's door took, oldest first. */
  receivedMessages(): { sessionId: string; text: string; contextId: string | null; at: number }[];
  /** Every formation's task: `--task`'s file content when it names a file, else its text. */
  receivedTasks(): { formationId: string; task: string }[];
  /** Every signal a run received, oldest first. */
  runSignals(): StubRunSignal[];
  /** Every argv the stub was run with, oldest first. */
  calls(): string[][];
  /** Puts $PATH back as it was and removes the stub's directory. */
  restore(): void;
}

const UNRECOGNIZED = "error: unrecognized subcommand\n\nUsage: mur <COMMAND>\n";

/**
 * What the stub's `run --help` prints: clap's long help, with `--context`, `--resume` and
 * `--workdir` entries; `--workdir`'s and `--context`'s end with a `With --roster` line when
 * `rosterFlags` says so.
 */
export function stubRunHelp(rosterFlags: { workdir: boolean; context: boolean }): string {
  return [
    "Launch a capsule",
    "",
    "Usage: mur run [OPTIONS]",
    "",
    "Options:",
    "      --roster [<PATH>]",
    "          Launch the formation a roster declares",
    "",
    "      --context <CONTEXT>",
    "          The conversation context id of the task",
    ...(rosterFlags.context ? ["          With --roster, passed to the entry member only"] : []),
    "",
    "      --resume <SESSION>",
    "          Resume a session",
    "",
    "      --workdir <WORKDIR>",
    "          Mount a directory as the capsule's accessible workspace",
    ...(rosterFlags.workdir ? ["          With --roster, the entry member's work folder; every other member works in its own"] : []),
    "",
    "      --deadline <SECONDS>",
    "          With --roster, the formation's one deadline",
    "",
  ].join("\n");
}

/**
 * The `commands` map murmur documents for `mur version --json`
 * (`docs/content/reference/cli.md#machine-interface`): each key as typed after `mur`.
 * `run --explain-scope --json` is at schema 3, the schema murmur-sdk-ts reads (a stub that
 * models an older mur names 2 itself); every other key is at schema 1.
 */
export const DOCUMENTED_COMMANDS: Readonly<Record<string, number>> = Object.freeze({
  "control show --json": 1,
  "conversation ls --json": 1,
  "conversation show --json": 1,
  "doctor --json": 1,
  "eval show --json": 1,
  "precompile --json": 1,
  "ps --json": 1,
  "run --explain-scope --json": 3,
  "run --json": 1,
  "run --roster --json": 1,
  token: 1,
  "trace list --json": 1,
  "trace rm --json": 1,
  "version --json": 1,
});

/** DOCUMENTED_COMMANDS without the key of each of `commands`: the command without its leading `mur `. */
export function servedWithout(...commands: MurCommand[]): Record<string, number> {
  const map = { ...DOCUMENTED_COMMANDS };
  for (const command of commands) delete map[command.replace(/^mur /, "")];
  return map;
}

/**
 * A mur whose `mur version --json` report has no `commands` map. Every other command
 * answers clap's exit 2, so a test that wrongly runs one past the SDK's check gets the
 * wrong error.
 */
export const NO_COMMANDS_MAP: MurStubOptions = {
  servedCommands: null,
  exit: 2,
  stderr: UNRECOGNIZED,
};

/** A mur with no `version` subcommand: `version --json` and every other command answer clap's exit 2. */
export const NO_VERSION_REPORT: MurStubOptions = {
  versionJson: { exit: 2, stderr: "error: unrecognized subcommand 'version'\n\nUsage: mur <COMMAND>\n" },
  exit: 2,
  stderr: "error: unrecognized subcommand 'version'\n\nUsage: mur <COMMAND>\n",
};

/** Writes the stub and puts its directory first on $PATH. */
export function installMurStub(opts: MurStubOptions = {}): InstalledMurStub {
  const dir = mkdtempSync(path.join(tmpdir(), "nexus-mur-stub-"));
  const bin = path.join(dir, "mur");
  const script = path.join(dir, "stub.mjs");
  const callsFile = path.join(dir, "calls.jsonl");
  const cwdsFile = path.join(dir, "cwds.jsonl");
  const doctorFile = path.join(dir, "doctor.jsonl");
  const stateFile = path.join(dir, "state.json");
  const messagesFile = path.join(dir, "messages.jsonl");
  const tasksFile = path.join(dir, "tasks.jsonl");
  const signalsFile = path.join(dir, "signals.jsonl");
  const explainHomesFile = path.join(dir, "explain-homes.jsonl");
  const murVersion = opts.murVersion ?? "nexus-stub";
  const rosterFlags =
    typeof opts.rosterFlags === "object" ? opts.rosterFlags : { workdir: opts.rosterFlags ?? true, context: opts.rosterFlags ?? true };
  const servedCommands = opts.servedCommands === undefined ? DOCUMENTED_COMMANDS : opts.servedCommands;
  const packages = opts.servedPackages ?? [];
  const report =
    servedCommands === null
      ? { mur_version: murVersion, commit: null, wit_level: 1, packages }
      : { mur_version: murVersion, commit: null, wit_level: 1, packages, commands: servedCommands };

  writeFileSync(
    script,
    `import fs from "node:fs";
import http from "node:http";
import crypto from "node:crypto";
const opts = ${JSON.stringify(opts)};
const murVersion = ${JSON.stringify(murVersion)};
const versionReport = ${JSON.stringify(JSON.stringify(report, null, 2) + "\n")};
const stateFile = ${JSON.stringify(stateFile)};
const runHelp = ${JSON.stringify(stubRunHelp(rosterFlags))};
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + "\\n");
fs.appendFileSync(${JSON.stringify(cwdsFile)}, JSON.stringify({ argv: args, cwd: fs.realpathSync(process.cwd()) }) + "\\n");

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return {};
  }
}
function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
}
// A flag's value, as --name=value or --name value, before any "--".
function flag(name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") break;
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
    if (args[i] === name) return args[i + 1];
  }
  return undefined;
}
function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\\n");
}
function fail(code, message) {
  process.stderr.write("error[" + code + "]: " + message + "\\n");
  process.exitCode = 1;
}
function answer(canned) {
  if (canned.exit !== undefined) {
    if (canned.stdout !== undefined) process.stdout.write(canned.stdout);
    process.stderr.write(canned.stderr ?? "");
    process.exitCode = canned.exit;
    return true;
  }
  if (canned.stdout !== undefined) {
    process.stdout.write(canned.stdout);
    return true;
  }
  return false;
}

// An installed capsule's key: \`<name>@<version>\`.
function installedKey() {
  return flag("--capsule") + "@" + flag("--capsule-version");
}

// \`run --json --manifest\`, \`run --json --capsule --capsule-version\` and \`run --roster --json\`:
// the run lives in this process. Each record goes to its own append-only file, since two runs
// may be writing at once.
function serveRun(state) {
  const roster = flag("--roster");
  const manifest = flag("--manifest");
  const single = roster === undefined ? (manifest ?? installedKey()) : undefined;
  const behaviour = (state.runs ?? {})[roster ?? single] ?? {};
  const deadline = flag("--deadline");
  if (behaviour.refuse !== undefined || (behaviour.noInference && deadline !== undefined)) {
    const text = behaviour.refuse ?? "error[E-IO-003]: --deadline requires an agent capsule: this manifest has no inference: block";
    process.stderr.write(text.endsWith("\\n") ? text : text + "\\n");
    process.exitCode = 1;
    return;
  }
  const hex = () => crypto.randomBytes(16).toString("hex");
  const sessionId = behaviour.sessionId ?? "ses_" + hex();
  const name = behaviour.name ?? "stub-capsule";
  const version = behaviour.version ?? "0.1.0";
  const started = Date.now();
  let formationId = null;
  let ending = false;
  const end = (code, text) => {
    if (ending) return;
    ending = true;
    if (text) process.stderr.write(text.endsWith("\\n") ? text : text + "\\n");
    process.exit(code);
  };
  const fileReport = () => {
    const reportScope = behaviour.reportScope ?? single;
    if (behaviour.report === undefined || reportScope === undefined) return;
    const scope = (state.explainScope ?? {})[reportScope];
    const row = (scope?.stateStores ?? []).find((r) => r.artifact === "tool-report" || r.artifact.endsWith("/tool-report"));
    if (row === undefined) return;
    const text =
      typeof behaviour.report === "string"
        ? behaviour.report
        : JSON.stringify({ session_id: sessionId, ...behaviour.report }, null, 2);
    fs.mkdirSync(row.host_path + "/reports", { recursive: true });
    fs.writeFileSync(row.host_path + "/reports/" + sessionId + ".json", text);
  };
  const finish = () =>
    setTimeout(() => {
      fileReport();
      end(behaviour.exit ?? 0, behaviour.stderr);
    }, behaviour.delayMs ?? 50);
  process.on("SIGTERM", () => {
    fs.appendFileSync(${JSON.stringify(signalsFile)}, JSON.stringify({ sessionId, formationId, signal: "SIGTERM", afterMs: Date.now() - started }) + "\\n");
    end(143);
  });
  const armDeadline = () => {
    if (deadline !== undefined) setTimeout(() => end(1, "error[E-RUN-053]: deadline reached"), Number(deadline) * 1000);
  };
  if (behaviour.deadlineFrom !== "task" || roster !== undefined) armDeadline();

  if (roster !== undefined) {
    formationId = behaviour.formationId ?? "frm_" + hex();
    const task = flag("--task");
    const text = task !== undefined && fs.existsSync(task) ? fs.readFileSync(task, "utf8") : (task ?? "");
    fs.appendFileSync(${JSON.stringify(tasksFile)}, JSON.stringify({ formationId, task: text }) + "\\n");
    const at = deadline === undefined ? null : { at: new Date(started + Number(deadline) * 1000).toISOString(), secs: Number(deadline) };
    const peers = (behaviour.peers ?? []).map((p) => ({
      name: p.name,
      pid: process.pid,
      session_id: p.sessionId ?? "ses_" + hex(),
      url: "127.0.0.1:9",
      workdir: p.workdir ?? "/nowhere/formations/" + formationId + "/" + p.name,
    }));
    process.stdout.write(JSON.stringify({ deadline: at, entry: "lead", formation_id: formationId, peers }) + "\\n");
    process.stdout.write(
      JSON.stringify({
        url: "127.0.0.1:9",
        pid: process.pid,
        session_id: sessionId,
        name,
        version,
        workdir: flag("--workdir") ?? roster,
        records_dir: "/nowhere/" + sessionId,
        formation_id: formationId,
      }) + "\\n",
    );
    finish();
    return;
  }

  let tasks = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let rpc = {};
      try {
        rpc = JSON.parse(body);
      } catch {
        // Answered below as not found.
      }
      res.setHeader("content-type", "application/json");
      if (req.method !== "POST" || rpc.method !== "SendMessage") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "method not found" } }));
        return;
      }
      const message = rpc.params?.message ?? {};
      const text = (message.parts ?? []).map((part) => part.text ?? "").join("");
      const contextId = message.contextId ?? null;
      fs.appendFileSync(${JSON.stringify(messagesFile)}, JSON.stringify({ sessionId, text, contextId, at: Date.now() }) + "\\n");
      const id = "tsk_" + hex();
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { task: { id, contextId: contextId ?? "ctx_stub", status: { state: "TASK_STATE_SUBMITTED" } } } }));
      if (++tasks === 1) {
        if (behaviour.deadlineFrom === "task") armDeadline();
        finish();
      }
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const port = server.address().port;
    process.stdout.write(JSON.stringify({ url: "127.0.0.1:" + port, pid: process.pid, session_id: sessionId, name, version }) + "\\n");
  });
}

let command;
if (args[0] === "run" && args.includes("--explain-scope") && args.includes("--json")) command = "run --explain-scope";
else if (args[0] === "run" && args.includes("--json") && !args.includes("--help")) command = "run";
else if (args[0] === "run" && args.includes("--help")) command = "run --help";
else if (args[0] === "trace" && args[1] === "list" && args.includes("--json")) command = "trace list";
else if (args[0] === "trace" && args[1] === "show") command = "trace show";
else if (args[0] === "ps" && args.includes("--json")) command = "ps";
else if (args[0] === "token") command = "token";
else if (args[0] === "conversation" && args[1] === "show" && args.includes("--json")) command = "conversation show";
else if (args[0] === "trace" && args[1] === "rm" && args.includes("--json")) command = "trace rm";
else if (args[0] === "stop") command = "stop";
else if (args[0] === "doctor") command = "doctor";
else if (args[0] === "list") command = "list";
else if (args[0] === "install") command = "install";

if (args[0] === "--version") {
  process.stdout.write("murmur-cli " + murVersion + "\\n");
} else if (args[0] === "version" && args[1] === "--json") {
  if (opts.versionJson === undefined || !answer(opts.versionJson)) process.stdout.write(versionReport);
} else if (command === undefined) {
  process.stderr.write(${JSON.stringify(UNRECOGNIZED)});
  process.exitCode = 2;
} else if (answer(opts.commands?.[command] ?? {})) {
  // A per-command answer.
} else if (answer({ exit: opts.exit, stderr: opts.stderr, stdout: opts.stdout })) {
  // A top-level answer.
} else {
  const state = readState();
  if (command === "run") {
    serveRun(state);
  } else if (command === "run --help") {
    process.stdout.write(runHelp);
  } else if (command === "run --explain-scope") {
    fs.appendFileSync(${JSON.stringify(explainHomesFile)}, JSON.stringify(process.env.HOME ?? null) + "\\n");
    const manifest = flag("--manifest");
    const scope = (state.explainScope ?? {})[manifest ?? installedKey()];
    if (scope !== undefined && scope.exit !== undefined) {
      answer({ exit: scope.exit, stderr: scope.stderr ?? "" });
    } else {
      print({
        ...(manifest === undefined ? {} : { manifest }),
        state_stores: scope?.stateStores ?? [],
        configured_artifacts: [],
        ...(scope?.hostPaths === undefined ? {} : { host_paths: scope.hostPaths }),
      });
    }
  } else if (command === "list") {
    const lists = state.lists ?? {};
    const project = lists[fs.realpathSync(process.cwd())] ?? [];
    const global = lists.global ?? [];
    const all = args.includes("--all");
    const rows = all
      ? [...project.map((r) => ["project", r]), ...global.map((r) => ["global", r])]
      : (args.includes("-g") || args.includes("--global") ? global : project).map((r) => [null, r]);
    if (rows.length === 0) {
      process.stdout.write("No artifacts found.\\n");
    } else {
      const table = [[...(all ? ["STORE"] : []), "NAME", "VERSION", "RUNTIME", "PLATFORMS"]];
      for (const [store, r] of rows) table.push([...(all ? [store] : []), r.name, r.version, r.runtime, "—"]);
      const widths = table[0].map((_, c) => Math.max(...table.map((row) => row[c].length)));
      for (const row of table) process.stdout.write(row.map((cell, c) => (c === row.length - 1 ? cell : cell.padEnd(widths[c]))).join("  ") + "\\n");
    }
  } else if (command === "install" && (args[1] === undefined || (args[1] === "--frozen" && args.length === 2))) {
    const cwd = fs.realpathSync(process.cwd());
    const answers = state.projectInstalls ?? {};
    const suffix = Object.keys(answers)
      .filter((s) => s !== "" && cwd.endsWith(s))
      .sort((a, b) => b.length - a.length)[0];
    const canned = suffix !== undefined ? answers[suffix] : answers[""];
    if (canned !== undefined) answer(canned);
  } else if (command === "install") {
    const ref = args[1];
    const canned = (state.installs ?? {})[ref];
    if (canned === undefined) {
      fail("E-REG-001", "artifact " + ref + " is not in the store, and no source serves its scope");
    } else if (canned.name !== undefined) {
      const cwd = fs.realpathSync(process.cwd());
      const lock = cwd + "/murmur.lock";
      if (!fs.existsSync(lock)) fs.writeFileSync(lock, "lock_version: 3\\nartifacts:\\n");
      fs.appendFileSync(lock, "- name: " + canned.name + "\\n  resolved_version: " + canned.version + "\\n");
      const lists = state.lists ?? {};
      lists[cwd] = [...(lists[cwd] ?? []), { name: canned.name, version: canned.version, runtime: canned.runtime }];
      state.lists = lists;
      writeState(state);
      process.stderr.write("Installed " + canned.name + "@" + canned.version + "\\n");
    } else {
      answer(canned);
    }
  } else if (command === "stop") {
    fail("E-RUN-022", "no member of formation " + args[1] + " is running on this machine");
  } else if (command === "doctor") {
    const cwd = fs.realpathSync(process.cwd());
    let rosterYaml = null;
    try {
      rosterYaml = fs.readFileSync(cwd + "/roster.yaml", "utf8");
    } catch {
      // No roster.yaml here.
    }
    let murmurYaml = null;
    try {
      murmurYaml = fs.readFileSync(cwd + "/murmur.yaml", "utf8");
    } catch {
      // No murmur.yaml here.
    }
    fs.appendFileSync(${JSON.stringify(doctorFile)}, JSON.stringify({ args, cwd, rosterYaml, murmurYaml }) + "\\n");
    const doctor = state.doctor ?? {};
    let canned = doctor[cwd];
    if (canned === undefined && rosterYaml !== null) {
      const capsules = [...rosterYaml.matchAll(/^\\s*-?\\s*capsule:\\s*"?([^"\\s#]+)"?/gm)].map((m) => m[1]);
      const versions = [...rosterYaml.matchAll(/^\\s*-?\\s*version:\\s*"?([^"\\s#]+)"?/gm)].map((m) => m[1]);
      canned = capsules.map((c, i) => doctor[c + "@" + versions[i]]).find((a) => a !== undefined);
    }
    if (canned === undefined) canned = doctor["*"];
    if (canned === undefined && args.includes("--json")) canned = { exit: 0, stdout: ${JSON.stringify(`${READY}\n`)} };
    if (canned === undefined) {
      canned = {
        exit: 1,
        stderr: "[mur doctor] error[E-ROS-007]: stub: no doctor answer for " + cwd + "\\n  hint: call setDoctor\\n",
      };
    }
    const when = canned.whenEnv;
    // A roster passes each source: member only the variables that member's manifest allows.
    let allowing = murmurYaml;
    if (allowing === null && rosterYaml !== null) {
      allowing = [...rosterYaml.matchAll(/^\\s*-?\\s*source:\\s*"?([^"\\s#]+)"?/gm)]
        .map((m) => { try { return fs.readFileSync(cwd + "/" + m[1] + "/murmur.yaml", "utf8"); } catch { return ""; } })
        .join("\\n");
    }
    if (when !== undefined && process.env[when.variable] && allowing !== null && allowing.includes(when.variable)) canned = when.answer;
    if (canned.sleepMs) setTimeout(() => answer(canned), canned.sleepMs);
    else answer(canned);
  } else if (command === "trace list") {
    const workdir = flag("--workdir");
    const refusal = (state.listingRefusals ?? {})[workdir];
    if (refusal !== undefined) {
      answer({ exit: 1, stderr: refusal });
    } else {
      const listing = (state.listings ?? {})[workdir] ?? { workdir_root: workdir, records_group: "/nowhere", sessions: [] };
      // mur leaves out a session whose records directory is gone.
      print({ ...listing, sessions: listing.sessions.filter((s) => fs.existsSync(s.records_dir)) });
    }
  } else if (command === "trace show") {
    process.stdout.write("── Session ──\\nsession:    " + args[2] + "\\n");
  } else if (command === "ps") {
    print(state.running ?? { capsules: [] });
  } else if (command === "token") {
    const id = args[1];
    const token = (state.tokens ?? {})[id];
    const listed = (state.running?.capsules ?? []).some((c) => c.session_id === id);
    if (token !== undefined) process.stdout.write(token + "\\n");
    else if (listed) fail("E-RUN-048", "session " + id + " has a public door");
    else fail("E-RUN-022", "no running session matches " + id);
  } else if (command === "conversation show") {
    const dash = args.indexOf("--");
    const id = dash !== -1 ? args[dash + 1] : args.slice(2).find((a) => !a.startsWith("--"));
    const shown = (state.conversations ?? {})[id];
    const record = flag("--record");
    if (shown !== undefined && (record === undefined || record === shown.record)) print(shown);
    else fail("E-CNV-001", "no context '" + id + "' in any record store");
  } else if (command === "trace rm") {
    const id = args[2];
    const workdir = flag("--workdir");
    const listing = (state.listings ?? {})[workdir];
    const at = (listing?.sessions ?? []).findIndex((s) => s.session_id === id);
    const entry = at === -1 ? undefined : listing.sessions[at];
    const dirs = (state.sessionDirs ?? {})[workdir] ?? {};
    const sessionDir = dirs[id];
    if (entry === undefined && sessionDir === undefined) {
      fail("E-TRC-002", "session " + id + " not found");
    } else if (entry?.running === true) {
      fail("E-RUN-024", "session " + id + " is still running (pid 1); nothing was removed");
    } else {
      const removedSessionDir = sessionDir !== undefined && fs.existsSync(sessionDir) ? sessionDir : null;
      const removedRecordsDir = entry !== undefined && fs.existsSync(entry.records_dir) ? entry.records_dir : null;
      if (removedSessionDir !== null) fs.rmSync(removedSessionDir, { recursive: true, force: true });
      if (removedRecordsDir !== null) fs.rmSync(removedRecordsDir, { recursive: true, force: true });
      if (entry !== undefined) listing.sessions.splice(at, 1);
      delete dirs[id];
      writeState(state);
      print({ session_id: id, records_dir: removedRecordsDir, session_dir: removedSessionDir, running_record: null });
    }
  }
}
`,
  );
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);

  interface State {
    listings?: Record<string, unknown>;
    listingRefusals?: Record<string, string>;
    running?: unknown;
    tokens?: Record<string, string>;
    conversations?: Record<string, unknown>;
    sessionDirs?: Record<string, Record<string, string>>;
    doctor?: Record<string, StubAnswer>;
    runs?: Record<string, StubRunBehaviour>;
    explainScope?: Record<string, StubExplainScope>;
    lists?: Record<string, StubListRow[]>;
    installs?: Record<string, StubListRow | StubAnswer>;
    /** By working-folder suffix; "" answers every folder no suffix matches. */
    projectInstalls?: Record<string, StubAnswer>;
  }
  const readState = (): State => {
    try {
      return JSON.parse(readFileSync(stateFile, "utf8")) as State;
    } catch {
      // Nothing written yet.
      return {};
    }
  };
  const update = (change: (state: State) => void): void => {
    const state = readState();
    change(state);
    writeFileSync(stateFile, JSON.stringify(state));
  };

  const prevPath = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${prevPath ?? ""}`;

  return {
    bin,
    setListing(workdir, sessions, extra = {}) {
      update((state) => {
        state.listings = { ...state.listings, [workdir]: { workdir_root: workdir, records_group: "/nowhere", sessions, ...extra } };
      });
    },
    setListingRefusal(workdir, stderr) {
      update((state) => {
        state.listingRefusals = { ...state.listingRefusals, [workdir]: stderr };
      });
    },
    setRunning(capsules, extra = {}) {
      update((state) => {
        state.running = { capsules, ...extra };
      });
    },
    setToken(sessionId, token) {
      update((state) => {
        const tokens = { ...state.tokens };
        if (token === undefined) delete tokens[sessionId];
        else tokens[sessionId] = token;
        state.tokens = tokens;
      });
    },
    setConversation(contextId, shown) {
      update((state) => {
        state.conversations = { ...state.conversations, [contextId]: shown };
      });
    },
    setSessionDir(workdir, sessionId, sessionDir) {
      update((state) => {
        const dirs = state.sessionDirs ?? {};
        dirs[workdir] = { ...dirs[workdir], [sessionId]: sessionDir };
        state.sessionDirs = dirs;
      });
    },
    setDoctor(key, answer) {
      // doctor matches its working directory by real path.
      const at = path.isAbsolute(key) && existsSync(key) ? realpathSync(key) : key;
      update((state) => {
        state.doctor = { ...state.doctor, [at]: answer };
      });
    },
    setRun(key, behaviour) {
      update((state) => {
        state.runs = { ...state.runs, [key]: behaviour };
      });
    },
    setExplainScope(key, answer) {
      update((state) => {
        state.explainScope = { ...state.explainScope, [key]: answer };
      });
    },
    setList(key, rows) {
      // list matches its working directory by real path.
      const at = path.isAbsolute(key) && existsSync(key) ? realpathSync(key) : key;
      update((state) => {
        state.lists = { ...state.lists, [at]: rows };
      });
    },
    setInstall(ref, answer) {
      update((state) => {
        state.installs = { ...state.installs, [ref]: answer };
      });
    },
    setProjectInstall(answer, cwdSuffix) {
      update((state) => {
        state.projectInstalls = { ...state.projectInstalls, [cwdSuffix ?? ""]: answer };
      });
    },
    installCalls() {
      return (readJsonLines(cwdsFile) as { argv: string[]; cwd: string }[]).filter((c) => c.argv[0] === "install");
    },
    runCalls() {
      return (readJsonLines(callsFile) as string[][]).filter(
        (argv) => argv[0] === "run" && argv.includes("--json") && !argv.includes("--explain-scope"),
      );
    },
    explainScopeCalls() {
      return (readJsonLines(callsFile) as string[][]).filter((argv) => argv[0] === "run" && argv.includes("--explain-scope"));
    },
    explainScopeHomes() {
      return readJsonLines(explainHomesFile) as (string | null)[];
    },
    receivedMessages() {
      return readJsonLines(messagesFile) as { sessionId: string; text: string; contextId: string | null; at: number }[];
    },
    receivedTasks() {
      return readJsonLines(tasksFile) as { formationId: string; task: string }[];
    },
    runSignals() {
      return readJsonLines(signalsFile) as StubRunSignal[];
    },
    doctorRuns() {
      let text: string;
      try {
        text = readFileSync(doctorFile, "utf8");
      } catch {
        return [];
      }
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as DoctorRun);
    },
    calls() {
      let text: string;
      try {
        text = readFileSync(callsFile, "utf8");
      } catch {
        return [];
      }
      return text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as string[]);
    },
    restore() {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function readJsonLines(file: string): unknown[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as unknown);
}

/** One entry of the listing, the way `mur trace list --json` prints it. */
export function listedSession(
  id: string,
  recordsDir: string,
  startedMs: number,
  contextId: string | undefined,
): object {
  return {
    session_id: id,
    records_dir: recordsDir,
    started_at: new Date(startedMs).toISOString(),
    context_id: contextId ?? null,
    running: false,
  };
}

/** One capsule, with every key `mur ps --json` prints for it; this process stands in for it unless overridden. */
export function runningCapsule(overrides: object = {}): object {
  return {
    session_id: "ses_abc",
    url: "127.0.0.1:40551",
    pid: process.pid,
    process_start: processStartToken(process.pid),
    capsule_name: "demo",
    capsule_version: "0.1.0",
    workdir: "/tmp/demo",
    outlives_launcher: true,
    started_at: "2026-01-01T00:00:00Z",
    status: "running",
    records_dir: "/nowhere/ses_abc",
    formation_id: null,
    formation_member: null,
    formation_entry: false,
    ...overrides,
  };
}

/** One `not_listed` member of a {@link psFormationEntry}, as mur prints it. */
export interface NotListedEntry {
  session_id: string;
  formation_member: string | null;
  reason: "ended" | "gone_without_ending";
  record_kept: boolean;
}

/**
 * One `formations[]` entry of `mur ps --json`, in mur's key order, for
 * `setRunning(capsules, { formations: [...] })`. This census is in murmur's current CLI
 * reference and not in every mur: a mur without it prints no `formations` key, which
 * `setRunning` without `extra` stands for.
 *
 * `listed` must equal the number of `capsules` entries carrying `formationId`, or the
 * SDK rejects the listing; once `formations` is present, every formation the capsules
 * carry needs an entry. `ended` and `gone_without_ending` are counted from `notListed`,
 * which is sorted by session id, newest first, as mur sorts it. `entry_member` is null
 * unless given.
 */
export function psFormationEntry(
  formationId: string,
  opts: {
    listed: number;
    notListed?: NotListedEntry[];
    entryMember?: string | null;
    searchedRoots?: number;
    unreadableRoots?: number;
  },
): object {
  const notListed = [...(opts.notListed ?? [])].sort((a, b) =>
    a.session_id < b.session_id ? 1 : a.session_id > b.session_id ? -1 : 0,
  );
  return {
    formation_id: formationId,
    entry_member: opts.entryMember ?? null,
    listed: opts.listed,
    ended: notListed.filter((m) => m.reason === "ended").length,
    gone_without_ending: notListed.filter((m) => m.reason === "gone_without_ending").length,
    not_listed: notListed,
    searched_roots: opts.searchedRoots ?? 1,
    unreadable_roots: opts.unreadableRoots ?? 0,
  };
}

/**
 * What `mur conversation show --json` prints for one context. With neither
 * `createdMs` nor `messages` there is no record: `header` is null and `messages` empty,
 * which with a `harnessSession` is a conversation only the harness holds.
 */
export function shownConversation(
  contextId: string,
  opts: {
    createdMs?: number;
    messages?: object[];
    harnessSession?: { sessionId?: string; harness?: string; driver?: string; createdMs?: number; updatedMs?: number };
  } = {},
): object {
  const hasRecord = opts.createdMs !== undefined || opts.messages !== undefined;
  const h = opts.harnessSession;
  return {
    record: "default",
    context_id: contextId,
    dir: `/nowhere/${contextId}`,
    header: hasRecord ? { created_ms: opts.createdMs ?? 0 } : null,
    messages: opts.messages ?? [],
    harness_session:
      h === undefined
        ? null
        : {
            session_id: h.sessionId ?? "harness-session",
            harness: h.harness ?? "claude-code",
            driver: h.driver ?? "process-driver",
            created_ms: h.createdMs ?? 0,
            updated_ms: h.updatedMs ?? h.createdMs ?? 0,
          },
  };
}
