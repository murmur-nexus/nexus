// A `mur` for PATH that runs the board's GitHub capsule without GitHub: `mur install --frozen`, and `mur run --workdir <dir>
// --task <file>` for a list of murmur/tool-github calls. It also knows `mur doctor --json --programs <names>`: a program in the
// shell.allow of the murmur.yaml it runs beside runs, every other is refused, unless GithubState.doctor says so. It answers as capsule-tool-calls 0.1.0 and tool-github 0.18.0 do:
// the grants come from the murmur.yaml of the folder it runs in, GitHub's state is one JSON file, GitHub's commits are a
// bare repository, and `push` and `fetch` move real commits between that and `repo_path`.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import type { Socket } from "node:net";
import path from "node:path";

export interface PullRequest {
  number: number;
  state: "open" | "closed";
  merged: boolean;
  merged_at: string | null;
  title: string;
  body: string;
  head_ref: string;
  base_ref: string;
  head_sha: string;
  mergeable_state: string;
  comments: { user: string; body: string; created_at: string }[];
  reviews: { user: string; state: string }[];
  merge_message?: string;
}

export interface Check {
  name: string;
  kind: "check_run" | "status";
  status: string;
  conclusion: string | null;
}

/** Fails the next `times` (default 1) calls of `op`; with `after`, the op takes effect first. */
export interface Failure {
  op: string;
  error_kind: string;
  http_status?: number;
  message: string;
  github_message?: string;
  times?: number;
  after?: boolean;
}

export interface GithubState {
  repo: string;
  defaultBranch: string;
  /** False: GitHub answers 404 for the repository, as for one the token cannot see. */
  visible: boolean;
  tokenValid: boolean;
  /** Permissions of the token; `checks` is the one a fine-grained token cannot have on a private repository. */
  may: { contents: boolean; workflows: boolean; pulls: boolean; actionsRead: boolean; actionsWrite: boolean; statuses: boolean; checks: boolean; comments: boolean };
  /** Parts of pr_view whose request fails for another reason than a permission, with the tool's words for it. */
  lost: Partial<Record<"checks" | "statuses" | "comments", { error_kind: string; http_status?: number; message: string }>>;
  prs: PullRequest[];
  /** Check runs and statuses by head commit; "*" answers for every other commit. */
  checks: Record<string, Check[]>;
  runs: { id: number; name: string; head_sha: string; status: string; conclusion: string | null }[];
  runsTotal: number | null;
  /** The jobs GitHub says a run has, when it is more than run_jobs gives. */
  jobsTotal: number | null;
  jobs: Record<string, { id: number; name: string; status: string; conclusion: string | null }[]>;
  logs: Record<string, string>;
  /** The trunk has a merge queue: a merge is refused with GitHub's words for it. */
  queue: boolean;
  queued: number[];
  fail: Failure[];
  /** `mur run` ends before the capsule writes a result, with this on stderr. */
  noResult: string | null;
  /** Seconds each `mur run` takes before it answers. */
  delay: number;
  /** `mur install --frozen` fails with this on stderr. */
  installFails: string | null;
  /** Where `mur doctor --programs` departs from what the manifest's shell.allow says. */
  doctor: {
    /** Programs refused though shell.allow lists them. */
    refuses: Record<string, { cause: string; reason: string; detail?: string }>;
    /** The manifest is refused with this message, and no program is started. */
    manifestRefused: string | null;
    /** It prints this instead of its JSON document; "" for nothing. */
    prints: string | null;
  };
}

export interface Call {
  op: string;
  input: Record<string, unknown>;
  error_kind: string | null;
  workdir: string;
}

export interface MurToolGithub {
  /** Put it first on PATH. */
  bin: string;
  /** The bare repository that is GitHub's copy. */
  remote: string;
  state(): GithubState;
  update(change: (s: GithubState) => void): void;
  /** Every tool-github call, in order. */
  calls(op?: string): Call[];
  /** Argument lists of every `mur` started. */
  runs(): string[][];
  /** Adds a pull request whose head is `branch` as the remote holds it. */
  openPr(branch: string, more?: Partial<PullRequest>): PullRequest;
  tip(branch: string): string | null;
}

const PROGRAM = String.raw`
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
class Exit extends Error {
  constructor(code, text) { super(text); Object.assign(this, { code, text }); }
}
function mur(argv) {
let warned = "";
fs.appendFileSync(path.join(DIR, "mur.log"), JSON.stringify(argv) + "\n");
const stateFile = path.join(DIR, "state.json");
const S = JSON.parse(fs.readFileSync(stateFile, "utf8"));
const save = () => fs.writeFileSync(stateFile, JSON.stringify(S, null, 1));
const remote = path.join(DIR, "remote.git");
function git(cwd, args, opts) {
  const env = Object.assign({}, process.env, (opts && opts.env) || {});
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete env[k];
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", input: opts && opts.input });
  if (r.status !== 0 && !(opts && opts.try)) throw new Error("git " + args.join(" ") + ": " + r.stderr);
  return r.status === 0 ? r.stdout.trim() : null;
}
const tip = (b) => git(remote, ["rev-parse", "-q", "--verify", "refs/heads/" + b + "^{commit}"], { try: true });
const die = (text) => { throw new Exit(1, warned + text + "\n"); };

if (argv[0] === "doctor") {
  if (argv[1] !== "--json" || argv[2] !== "--programs" || argv.length !== 4) die("error[E-CLI-001]: the stand-in does not know: mur " + argv.join(" "));
  const D = S.doctor;
  if (D.prints !== null) return D.prints;
  const allow = require(YAML_PATH).parse(fs.readFileSync("murmur.yaml", "utf8")).capabilities.shell.allow.map(String);
  // What it starts for these; every other program is asked for its --version.
  const PROBES = { python3: ["python3", "-c", "pass"], node: ["node", "-e", "0"], cargo: ["cargo", "build", "--offline", "--quiet", "--manifest-path", "hello/Cargo.toml", "--target-dir", "hello/target"] };
  const probed = argv[3].split(",").map((program) => {
    const listed = allow.includes(program);
    const why = !listed ? { cause: "not-in-shell-allow", reason: program + " is not in capabilities.shell.allow" } : D.refuses[program];
    return Object.assign({ program, status: why ? "refused" : "runs", in_shell_allow: listed, probe: PROBES[program] || [program, "--version"], cause: null, reason: null, grant: null, detail: null }, why);
  });
  const refused = D.manifestRefused !== null;
  const findings = [{ severity: "warning", code: "W-SEC-024", message: "a warning", fix: null }].concat(refused ? [{ severity: "error", code: "E-CAP-023", message: D.manifestRefused, fix: null }] : []);
  return JSON.stringify({ verdict: refused ? "refused" : "ready", exit_code: refused ? 1 : 0, errors: refused ? 1 : 0, findings, programs: refused ? null : { probed } }) + "\n";
}
const locked = /- name: murmur\/tool-github\n(?:(?!- name:)[\s\S])*?resolved_version: *(\S+)/.exec(fs.readFileSync("murmur.lock", "utf8"));
const installed = path.join(".murmur", "artifacts", "murmur", "tool-github", locked ? locked[1] : "none");
if (argv[0] === "install") {
  if (argv[1] !== "--frozen") die("error[E-CLI-001]: the stand-in installs with --frozen only");
  if (S.installFails) die("resolving murmur/tool-github\n    " + S.installFails + "\n    hint: a hint");
  fs.mkdirSync(installed, { recursive: true });
  return;
}
if (argv[0] !== "run" || argv[1] !== "--workdir" || argv[3] !== "--task") die("error[E-CLI-001]: the stand-in does not know: mur " + argv.join(" "));
if (!fs.existsSync(installed)) die("error[E-ART-001]: murmur/tool-github is not installed");
const workdir = argv[2];
// Loading the YAML parser is most of a run's time, so one text is parsed once.
const manifestText = fs.readFileSync("murmur.yaml", "utf8");
const parsed = path.join(DIR, "manifest." + require("node:crypto").createHash("sha256").update(manifestText).digest("hex") + ".json");
if (!fs.existsSync(parsed)) fs.writeFileSync(parsed, JSON.stringify(require(YAML_PATH).parse(manifestText)));
const manifest = JSON.parse(fs.readFileSync(parsed, "utf8"));
const config = manifest.artifacts.find((a) => a.name === "murmur/tool-github").config;
warned = "[capsule-runtime] warning[W-SEC-030]: unmetered\n";
if (S.noResult) die("\nstatus:  failed\n\n" + S.noResult + "\n  hint: a hint");

class Refused extends Error {
  constructor(kind, message, http, github, more) { super(message); Object.assign(this, { kind, http, github, more }); }
}
const refuse = (kind, message, more) => { throw new Refused(kind, message, undefined, undefined, more); };
const http = (code, text, detail) => {
  const kind = { 401: "upstream_unauthorized", 403: "upstream_forbidden", 404: "not_found" }[code] || "upstream_error";
  throw new Refused(kind, "GitHub answered HTTP " + code + ": " + text + (detail ? " (" + detail + ")" : ""), code, text);
};
const need = (permission) => { if (!S.may[permission]) http(403, "Resource not accessible by personal access token"); };
const allowed = (key) => { if (config[key] !== true && String(config[key]) !== "true") refuse("operation_not_allowed", "this tool's config: does not set " + key + ": true"); };
const seen = () => { if (!S.tokenValid) http(401, "Bad credentials"); if (!S.visible) http(404, "Not Found"); };
const url = (n) => "https://github.com/" + S.repo + "/pull/" + n;
const pull = (n) => { seen(); const pr = S.prs.find((p) => p.number === n); if (!pr) http(404, "Not Found"); live(pr); return pr; };
function live(pr) { if (pr.state === "open") { const t = tip(pr.head_ref); if (t) pr.head_sha = t; } }
function text(input) {
  if (input.body_file === undefined) return input.body || "";
  if (path.isAbsolute(input.body_file)) refuse("invalid_input", "body_file is an absolute path");
  const file = path.join(workdir, input.body_file);
  if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") === "") refuse("invalid_input", "body_file " + input.body_file + " is missing or empty");
  return fs.readFileSync(file, "utf8");
}
function repository(input) {
  const dir = path.join(workdir, input.repo_path || ".");
  if (git(dir, ["rev-parse", "--git-dir"], { try: true }) !== "." && !fs.existsSync(path.join(dir, ".git"))) refuse("repo_unreadable", "no repository at " + (input.repo_path || "."));
  return dir;
}
const short = (s) => s.slice(0, 7);
const sha40 = (s) => /^[0-9a-f]{40}$/.test(s || "");
// The end of a log as the tool gives it: at most 65536 bytes, with a first line that says what was cut.
function cutLog(log, tail) {
  const lines = log.replace(/^\ufeff/, "").replace(/\n$/, "").split("\n"), total = lines.length;
  let kept = lines.slice(-tail), out;
  for (;; kept = kept.slice(1)) {
    out = (kept.length < total ? ["[tool-github: " + (total - kept.length) + " lines cut, showing the last " + kept.length + " of " + total + " lines]"] : []).concat(kept).join("\n");
    if (Buffer.byteLength(out) <= 65536 || kept.length === 1) return { log: out, truncated: kept.length < total, lines_total: total, lines_returned: kept.length };
  }
}
const keepHead = (pr) => git(remote, ["update-ref", "refs/pull/" + pr.number + "/head", pr.head_sha]);

const ops = {
  branch_view(i) { if (!S.tokenValid) http(401, "Bad credentials"); const t = S.visible ? tip(i.branch) : null; return { branch: i.branch, exists: t !== null, head_sha: t }; },
  pr_list(i) {
    seen();
    const all = S.prs.slice().reverse().filter((p) => (i.state || "open") === "all" || p.state === (i.state || "open"));
    all.forEach(live);
    // GitHub ignores a head without an owner.
    const head = i.head && i.head.includes(":") ? i.head : null;
    const prs = all.filter((p) => (!head || head === S.repo.split("/")[0] + ":" + p.head_ref) && (!i.base || i.base === p.base_ref));
    return { prs: prs.map((p) => ({ number: p.number, state: p.state, title: p.title, head_ref: p.head_ref, base_ref: p.base_ref, head_sha: p.head_sha, merged: p.merged, merged_at: p.merged_at, url: url(p.number) })) };
  },
  pr_view(i) {
    const p = pull(i.number), missing = [];
    const refused = { error_kind: "upstream_forbidden", http_status: 403, message: "GitHub answered HTTP 403: Resource not accessible by personal access token" };
    const read = (part, field, needs) => { const why = S.lost[part] || (S.may[part] ? null : refused); if (why) missing.push(Object.assign({ field, needs }, why)); return !why; };
    const held = S.checks[p.head_sha] || S.checks["*"] || [];
    const runs = read("checks", "checks", "Checks: read") ? held.filter((c) => c.kind === "check_run").slice(0, 30) : null;
    const statuses = read("statuses", "checks", "Commit statuses: read") ? held.filter((c) => c.kind === "status") : null;
    const checks = runs || statuses ? (runs || []).concat(statuses || []) : null;
    const comments = read("comments", "comments", "Pull requests: read") ? p.comments : null;
    return { number: p.number, state: p.state, merged: p.merged, merged_at: p.merged_at, title: p.title, body: p.body, url: url(p.number), head_ref: p.head_ref, base_ref: p.base_ref, draft: false, mergeable: p.mergeable_state !== "dirty", mergeable_state: p.mergeable_state, head_sha: p.head_sha, checks, reviews: p.reviews, comments, unverified_commits: 1, missing };
  },
  pr_create(i) {
    seen(); const body = text(i); need("pulls");
    const head = tip(i.head);
    if (!head) http(422, "Validation Failed", "head: invalid");
    if (S.prs.some((p) => p.state === "open" && p.head_ref === i.head && p.base_ref === i.base)) http(422, "Validation Failed", "A pull request already exists for " + i.head);
    const p = { number: Math.max(0, ...S.prs.map((x) => x.number)) + 1, state: "open", merged: false, merged_at: null, title: i.title, body, head_ref: i.head, base_ref: i.base, head_sha: head, mergeable_state: "clean", comments: [], reviews: [] };
    S.prs.push(p); keepHead(p);
    return { number: p.number, url: url(p.number), head_sha: head, body_file: i.body_file, body_bytes: body.length, body_verified: true };
  },
  pr_edit(i) { const p = pull(i.number); if (i.body_file === undefined && i.body === undefined && i.title === undefined) refuse("invalid_input", "nothing to edit"); const body = text(i); need("pulls"); if (i.title) p.title = i.title; if (body) p.body = body; return { number: p.number, url: url(p.number), head_sha: p.head_sha, state: p.state, body_file: i.body_file, body_verified: true }; },
  pr_close(i) {
    allowed("allow_close_pr"); const p = pull(i.number);
    if (p.merged) refuse("conflict", "PR #" + p.number + " is merged; a merged pull request cannot be closed");
    const already = p.state === "closed"; need("pulls");
    if (i.comment) p.comments.push({ user: "board", body: i.comment, created_at: "2026-01-01T00:00:00Z" });
    p.state = "closed"; keepHead(p);
    return { number: p.number, url: url(p.number), state: "closed", head_ref: p.head_ref, head_sha: p.head_sha, already_closed: already, comment_url: null };
  },
  branch_delete(i) {
    allowed("allow_delete_branch"); seen();
    if (i.branch.toLowerCase() === S.defaultBranch) refuse("operation_not_allowed", "'" + i.branch + "' is the default branch");
    const t = tip(i.branch); if (!t) return { branch: i.branch, deleted: false, head_sha: null };
    need("contents"); git(remote, ["update-ref", "-d", "refs/heads/" + i.branch]);
    return { branch: i.branch, deleted: true, head_sha: t };
  },
  push(i) {
    seen(); const dir = repository(i), b = i.remote_branch;
    if (!sha40(i.head_sha)) refuse("invalid_input", "head_sha must be 40 hex");
    if (b === S.defaultBranch) allowed("allow_push_default_branch");
    if (git(dir, ["cat-file", "-e", i.head_sha + "^{commit}"], { try: true }) === null) refuse("repo_unreadable", "no commit " + i.head_sha);
    const now = tip(b), lease = i.expected_remote_sha;
    if (lease && lease !== (now || "0".repeat(40))) refuse("remote_moved", "the lease expected '" + b + "' to " + (/^0+$/.test(lease) ? "not exist" : "be at " + short(lease)) + ", but it " + (now ? "is at " + short(now) : "does not exist") + "; the branch did not move. Read it again with branch_view before retrying", { remote_sha: now, expected_remote_sha: lease });
    const fresh = git(dir, ["rev-list", i.head_sha]).split("\n").filter((c) => git(remote, ["cat-file", "-e", c], { try: true }) === null);
    for (const c of fresh) {
      if (/^gpgsig/m.test(git(dir, ["cat-file", "commit", c]).split("\n\n")[0])) refuse("invalid_input", "commit " + c + " carries a gpgsig header and GitHub would not keep it, so the push is refused");
    }
    need("contents");
    if (!S.may.workflows && fresh.some((c) => git(dir, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", c]).includes(".github/workflows/"))) http(403, "Resource not accessible by personal access token");
    if (now && git(remote, ["cat-file", "-e", now], { try: true }) !== null && now !== i.head_sha) {
      const ff = git(dir, ["merge-base", "--is-ancestor", now, i.head_sha], { try: true }) !== null;
      if (!ff) { if (i.force !== true) refuse("conflict", "not a fast forward"); allowed("allow_force_push"); }
    }
    git(dir, ["push", "-q", "--force", remote, i.head_sha + ":refs/heads/" + b]);
    for (const p of S.prs) if (p.state === "open" && p.head_ref === b) { p.head_sha = i.head_sha; keepHead(p); }
    return { remote_branch: b, head_sha: i.head_sha, created: now === null, previous_sha: now, objects_uploaded: fresh.length };
  },
  fetch(i) {
    seen(); const dir = repository(i); need("contents");
    const from = i.number ? "refs/pull/" + i.number + "/head" : "refs/heads/" + (i.branch || S.defaultBranch);
    const to = "refs/remotes/origin/" + (i.number ? "pull/" + i.number + "/head" : i.branch || S.defaultBranch);
    const now = git(remote, ["rev-parse", "-q", "--verify", from], { try: true });
    if (!now) http(404, "Not Found");
    const before = git(dir, ["rev-parse", "-q", "--verify", to], { try: true });
    git(dir, ["fetch", "-q", "--no-tags", "--update-shallow"].concat(i.depth ? ["--depth", String(i.depth)] : [], ["file://" + remote, "+" + from + ":" + to]));
    return { branch: i.branch, number: i.number, remote_ref: to, head_sha: now, previous_sha: before, objects_written: 1 };
  },
  run_list(i) { seen(); need("actionsRead"); const runs = S.runs.filter((r) => r.head_sha === i.head_sha || r.head_sha === "*"); return { head_sha: i.head_sha, total_count: S.runsTotal === null ? runs.length : S.runsTotal, runs }; },
  run_jobs(i) { seen(); need("actionsRead"); const jobs = S.jobs[i.run_id]; if (!jobs) http(404, "Not Found"); return { run_id: i.run_id, total_count: S.jobsTotal === null ? jobs.length : S.jobsTotal, jobs }; },
  job_log(i) { seen(); need("actionsRead"); const log = S.logs[i.job_id]; if (log === undefined) http(404, "Not Found"); return Object.assign({ job_id: i.job_id }, cutLog(log, i.tail_lines || 500)); },
  run_rerun_failed(i) { allowed("allow_rerun"); seen(); need("actionsWrite"); const r = S.runs.find((x) => x.id === i.run_id); if (!r) http(404, "Not Found"); r.status = "queued"; r.conclusion = null; return { run_id: r.id, url: url(0) }; },
  pr_merge(i) {
    allowed("allow_merge");
    const method = i.method || config.merge_methods[0];
    if (!config.merge_methods.includes(method)) refuse("operation_not_allowed", "'" + method + "' is not in this tool's config: merge_methods");
    if (!sha40(i.expected_head_sha)) refuse("invalid_input", "expected_head_sha must be 40 hex");
    const p = pull(i.number); need("pulls"); need("contents");
    const cannot = (words) => { throw new Refused("not_mergeable", "GitHub reports this pull request is not mergeable", 405, words); };
    if (p.head_sha !== i.expected_head_sha) throw new Refused("head_moved", "the pull request's head moved since it was read; read the current head with pr_view and pass it as expected_head_sha", 409, "Head branch was modified. Review and try the merge again.");
    if (S.queue) cannot("Changes must be made through the merge queue");
    if (p.state !== "open" || p.mergeable_state === "dirty") cannot("Pull Request is not mergeable");
    if (p.mergeable_state === "blocked") cannot("At least 1 approving review is required by reviewers with write access.");
    if (p.mergeable_state === "behind") cannot("Head branch is out of date. Review and try the merge again.");
    const base = tip(p.base_ref), tree = git(remote, ["merge-tree", "--write-tree", base, p.head_sha]).split("\n")[0];
    const who = { GIT_AUTHOR_NAME: "g", GIT_AUTHOR_EMAIL: "g@x", GIT_COMMITTER_NAME: "g", GIT_COMMITTER_EMAIL: "g@x" };
    const made = git(remote, ["commit-tree", tree, "-p", base, "-F", "-"], { env: who, input: p.title + " (#" + p.number + ")\n\n" + (i.message || p.body) });
    git(remote, ["update-ref", "refs/heads/" + p.base_ref, made]); keepHead(p);
    Object.assign(p, { state: "closed", merged: true, merged_at: new Date().toISOString(), merge_message: i.message });
    return { number: p.number, url: url(p.number), merged: true, merge_sha: made };
  },
  pr_enqueue(i) {
    allowed("allow_merge"); const p = pull(i.number); need("pulls");
    const no = (words) => refuse("not_mergeable", "GitHub refused to queue PR #" + p.number + ": " + words + "; a base branch with no merge queue refuses this, and pr_merge merges such a pull request directly");
    if (p.state !== "open") refuse("conflict", "PR #" + p.number + " is closed");
    if (p.head_sha !== i.expected_head_sha) refuse("head_moved", "the pull request's head moved since it was read");
    if (!S.queue) no("The base branch has no merge queue");
    if (S.queued.includes(p.number)) no("The pull request is already in the queue");
    S.queued.push(p.number);
    return { number: p.number, url: url(p.number), queued: true, position: S.queued.length };
  },
};

function answer(input) {
  const f = S.fail.find((x) => x.op === input.op);
  const broken = () => {
    f.times = (f.times || 1) - 1; if (f.times <= 0) S.fail.splice(S.fail.indexOf(f), 1);
    throw new Refused(f.error_kind, f.message, f.http_status, f.github_message, f.error_kind === "body_mismatch" ? { number: S.prs.length && S.prs[S.prs.length - 1].number, url: url(S.prs.length && S.prs[S.prs.length - 1].number) } : undefined);
  };
  if (f && !f.after) broken();
  // What tool-github reads as absent.
  const clean = Object.fromEntries(Object.entries(input).filter(([, v]) => !["", 0, false, null].includes(v)));
  if (!ops[input.op]) refuse("invalid_input", '"op" must be one of ' + Object.keys(ops).join(", "));
  const data = ops[input.op](clean);
  if (f) broken();
  return Object.assign({ ok: true }, data);
}

const result = { outcome: "passed", failed_call: null, error: null, calls: [] };
let task;
try { task = JSON.parse(fs.readFileSync(argv[4], "utf8")); } catch (e) { result.outcome = "failed"; result.error = "task refused: " + e.message; task = { calls: [] }; }
for (const [index, call] of task.calls.entries()) {
  const entry = { index, id: null, tool: call.tool, input: call.input, status: "passed", summary: "", data: null, data_path: null, truncated: false, attachments: [], metadata: {}, error: null };
  let kind = null;
  try {
    if (call.tool !== "tool-github") throw new Error("no tool " + call.tool);
    entry.data = JSON.stringify(answer(call.input));
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    kind = e.kind;
    entry.status = kind === "invalid_input" ? "failed" : "error"; entry.summary = entry.error = e.message;
    const data = { ok: false, error_kind: kind, message: e.message };
    if (e.http) { data.http_status = e.http; data.request = { method: "POST", path: "/repos/" + S.repo, credential: "gateway", status: e.http, github_message: e.github || "" }; }
    entry.data = JSON.stringify(Object.assign(data, e.more || {}));
    result.outcome = "failed"; result.failed_call = index;
  }
  result.calls.push(entry);
  fs.appendFileSync(path.join(DIR, "calls.log"), JSON.stringify({ op: call.input.op, input: call.input, error_kind: kind, workdir }) + "\n");
  if (kind) break;
}
save();
fs.mkdirSync(path.join(workdir, "out"), { recursive: true });
fs.writeFileSync(path.join(workdir, "out", "result.txt"), JSON.stringify(result));
if (result.outcome !== "passed") die("status:  failed\nerror[E-RUN-006]: wasm trap\n   0: 0x1234 - capsule.wasm!run\nerror: wasm backtrace");
}

// One process answers every run of a test: starting node for each would be most of the test's time. A request is the number of
// arguments, the working folder and the arguments, each ended by a NUL; the answer is a line with the exit code and the stream,
// 1 or 2, then what goes to that stream.
require("node:net").createServer((socket) => {
  let asked = "", stopped = false;
  socket.on("error", () => { stopped = true; });
  socket.on("data", (chunk) => {
    asked += chunk;
    const fields = asked.split("\0");
    if (fields.length < Number(fields[0]) + 3) return;
    const { delay } = JSON.parse(fs.readFileSync(path.join(DIR, "state.json"), "utf8"));
    setTimeout(() => { if (!stopped) answer(fields); }, delay * 1000);
  });
  socket.on("close", () => { stopped = true; });   // the caller was stopped at its time limit
  const answer = (fields) => {
    let code = 0, text = "", stream = 2;
    try { process.chdir(fields[1]); const out = mur(fields.slice(2, -1)); if (out !== undefined) { text = out; stream = 1; } } catch (e) { code = e instanceof Exit ? e.code : 70; text = e instanceof Exit ? e.text : String(e.stack) + "\n"; }
    socket.end(code + " " + stream + "\n" + text);
  };
}).listen(0, "127.0.0.1", function () {
  fs.writeFileSync(path.join(DIR, "port.new"), this.address().port + "\n");
  fs.renameSync(path.join(DIR, "port.new"), path.join(DIR, "port"));
});
process.stdin.on("end", () => process.exit(0)).resume();   // the test process is gone
`;

/** Creates GitHub's copy of `seed` (branch `main` and every other branch of it) and the `mur` that answers for it, under `dir`. */
export function installMurToolGithub(dir: string, seed: string, repo = "example/tally"): MurToolGithub {
  const bin = path.join(dir, "bin");
  const remote = path.join(dir, "remote.git");
  fs.mkdirSync(bin, { recursive: true });
  execFileSync("git", ["clone", "-q", "--bare", seed, remote], { stdio: "pipe" });
  // GitHub gives out any commit it holds.
  execFileSync("git", ["-C", remote, "config", "uploadpack.allowAnySHA1InWant", "true"], { stdio: "pipe" });
  const stateFile = path.join(dir, "state.json");
  const initial: GithubState = {
    repo,
    defaultBranch: "main",
    visible: true,
    tokenValid: true,
    may: { contents: true, workflows: true, pulls: true, actionsRead: true, actionsWrite: true, statuses: true, checks: true, comments: true },
    lost: {},
    prs: [],
    checks: {},
    runs: [],
    runsTotal: null,
    jobsTotal: null,
    jobs: {},
    logs: {},
    queue: false,
    queued: [],
    fail: [],
    noResult: null,
    delay: 0,
    installFails: null,
    doctor: { refuses: {}, manifestRefused: null, prints: null },
  };
  fs.writeFileSync(stateFile, JSON.stringify(initial));
  fs.writeFileSync(path.join(dir, "calls.log"), "");
  fs.writeFileSync(path.join(dir, "mur.log"), "");
  const yaml = path.resolve(import.meta.dirname, "..", "..", "node_modules", "yaml");
  fs.writeFileSync(path.join(dir, "mur.cjs"), `const DIR = ${JSON.stringify(dir)}, YAML_PATH = ${JSON.stringify(yaml)};\n${PROGRAM}`);
  const server = spawn(process.execPath, [path.join(dir, "mur.cjs")], { stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
  server.unref();
  (server.stdin as Socket).unref();
  const program = [
    "#!/bin/bash",
    `until [ -s "${dir}/port" ]; do sleep 0.02; done`,
    `read -r port < "${dir}/port"`,
    'exec 3<>"/dev/tcp/127.0.0.1/$port" || exit 70',
    `printf '%s\\0' "$#" "$PWD" "$@" >&3`,
    "read -r code stream <&3; cat <&3 >&\"$stream\"",
    'exit "$code"',
  ];
  fs.writeFileSync(path.join(bin, "mur"), `${program.join("\n")}\n`, { mode: 0o755 });
  const lines = (file: string) => fs.readFileSync(path.join(dir, file), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const state = () => JSON.parse(fs.readFileSync(stateFile, "utf8")) as GithubState;
  const update = (change: (s: GithubState) => void) => {
    const s = state();
    change(s);
    fs.writeFileSync(stateFile, JSON.stringify(s));
  };
  const tip = (branch: string): string | null => {
    try {
      return execFileSync("git", ["-C", remote, "rev-parse", "-q", "--verify", `refs/heads/${branch}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    } catch {
      return null;
    }
  };
  return {
    bin,
    remote,
    state,
    update,
    tip,
    calls: (op) => (lines("calls.log") as Call[]).filter((c) => !op || c.op === op),
    runs: () => lines("mur.log") as string[][],
    openPr(branch, more = {}) {
      const s = state();
      const pr: PullRequest = { number: Math.max(0, ...s.prs.map((p) => p.number)) + 1, state: "open", merged: false, merged_at: null, title: "t", body: "b", head_ref: branch, base_ref: "main", head_sha: tip(branch) ?? "", mergeable_state: "clean", comments: [], reviews: [], ...more };
      execFileSync("git", ["-C", remote, "update-ref", `refs/pull/${pr.number}/head`, pr.head_sha], { stdio: "pipe" });
      update((x) => void x.prs.push(pr));
      return pr;
    },
  };
}
