// The project a board on a target is a clone of: `provision --repo <git url | absolute path>`.
// `parseRepo` checks the caller's value (it reaches git only as one argv word after `--`),
// `projectKey` says which project a url or path names, `folderProject` reads what the board
// folder holds without running anything the folder's git config names, and `cloneRepo`
// makes the folder.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { failureLine } from "../failureLine.js";
import { GitTimeoutError, redactUrl, runGit, type GitResult } from "../workspace/git.js";
import { WorkspaceError } from "../workspace/errors.js";

/** The longest `--repo` value taken. */
export const REPO_MAX_LENGTH = 4096;
/** How long a clone may take, by default. */
export const CLONE_TIMEOUT_MS = 600_000;

const URL_SCHEMES = ["https", "http", "ssh", "git", "file"] as const;
const SCHEME_URL = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/s;
const TRANSPORT = /^[A-Za-z0-9][A-Za-z0-9+.-]*::/;
/** scp-like `[user@]host:path`: the part before the first `:` holds no `/`. */
const SCP_LIKE = /^((?:[^@/:\s]+@)?)([^@/:\s]+):(.+)$/s;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const REPO_PASSWORD_PROBLEM = "a git url may not carry a password; the target host's own git credentials are used";

/** A checked `--repo`: `repo` as given, `source` what git is given (`~/` expanded against `home`). */
export interface ParsedRepo {
  kind: "url" | "path";
  repo: string;
  source: string;
}

/**
 * `--repo`: a git url (`https://`, `http://`, `ssh://`, `git://`, `file://`, scp-like
 * `[user@]host:path`) or an absolute or `~/` path; `~` is expanded against `home`, the
 * home of the host that clones. A refusal never repeats a url's password.
 */
export function parseRepo(text: string, home: string = os.homedir()): ParsedRepo | { problem: string } {
  if (text === "") return { problem: "--repo takes a git url or an absolute path, got an empty value" };
  if (text.length > REPO_MAX_LENGTH) return { problem: `--repo takes at most ${REPO_MAX_LENGTH} characters, got ${text.length}` };
  if (CONTROL.test(text)) return { problem: "--repo may not hold a control character or a newline" };
  if (text.startsWith("-")) return { problem: "--repo may not start with -" };
  if (TRANSPORT.test(text)) return { problem: "--repo may not name a git transport (<transport>::<address>); give a git url or an absolute path" };
  const url = SCHEME_URL.exec(text);
  if (url !== null) {
    const scheme = url[1].toLowerCase();
    if (!(URL_SCHEMES as readonly string[]).includes(scheme)) return { problem: `--repo: a git url's scheme is one of ${URL_SCHEMES.join(", ")}` };
    const rest = url[2];
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const at = authority.lastIndexOf("@");
    if (at >= 0 && authority.slice(0, at).includes(":")) return { problem: REPO_PASSWORD_PROBLEM };
    if (scheme === "file") {
      if (authority !== "" || slash < 0) return { problem: "--repo: a file:// url names an absolute path (file:///<path>)" };
    } else {
      const host = at >= 0 ? authority.slice(at + 1) : authority;
      if (host === "") return { problem: `--repo: a ${scheme}:// url names a host` };
      if (slash < 0 || rest.slice(slash).replace(/\/+$/, "") === "") return { problem: `--repo: a ${scheme}:// url names a repository path after its host` };
    }
    return { kind: "url", repo: text, source: text };
  }
  if (text.startsWith("/")) return { kind: "path", repo: text, source: text };
  if (text.startsWith("~/")) return { kind: "path", repo: text, source: path.join(home, text.slice(2)) };
  if (SCP_LIKE.test(text)) return { kind: "url", repo: text, source: text };
  return { problem: `--repo takes a git url or an absolute or ~/ path, got the relative path ${JSON.stringify(text)}` };
}

function decoded(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

function localKey(p: string): string {
  let out: string;
  try {
    out = fs.realpathSync(p);
  } catch {
    out = path.resolve(p);
  }
  return out.length > 1 ? out.replace(/\/+$/, "") : out;
}

function remoteKey(host: string, repoPath: string): string {
  let p = repoPath.replace(/^\/+/, "").replace(/\/+$/, "");
  if (p.endsWith(".git")) p = p.slice(0, -4).replace(/\/+$/, "");
  return `${host.toLowerCase()}/${p}`;
}

/**
 * Which project `repo` names. A remote url: the lower-cased host (with its port), `/`, and
 * the path without its leading and trailing `/` or a trailing `.git`; scheme and user are
 * dropped. A `file://` url or a path: its real path (resolved when it does not exist),
 * without a trailing `/`. Anything else is its own key.
 */
export function projectKey(repo: string, home: string = os.homedir()): string {
  const url = SCHEME_URL.exec(repo);
  if (url !== null) {
    const scheme = url[1].toLowerCase();
    const rest = url[2];
    if (scheme === "file") return localKey(decoded(rest.replace(/^[^/]*/, "")) || "/");
    const slash = rest.indexOf("/");
    const authority = slash < 0 ? rest : rest.slice(0, slash);
    const host = authority.slice(authority.lastIndexOf("@") + 1);
    return remoteKey(host, slash < 0 ? "" : rest.slice(slash));
  }
  if (repo.startsWith("/")) return localKey(repo);
  if (repo.startsWith("~/")) return localKey(path.join(home, repo.slice(2)));
  const scp = SCP_LIKE.exec(repo);
  if (scp !== null) return remoteKey(scp[2], scp[3]);
  return repo;
}

/** What the board folder holds. */
export type FolderProject =
  | { kind: "absent" }
  | { kind: "empty" }
  | { kind: "not-a-clone" }
  | { kind: "no-origin" }
  | { kind: "clone"; origin: string };

/**
 * What `dir` holds. The origin is read with `git config --file <dir>/.git/config`, never by
 * repository discovery, so nothing the folder's git config names (hooks, fsmonitor,
 * includes) runs.
 */
export async function folderProject(dir: string, opts: { env?: NodeJS.ProcessEnv; gitBinary?: string } = {}): Promise<FolderProject> {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    throw err;
  }
  if (!st.isDirectory()) return { kind: "not-a-clone" };
  if (fs.readdirSync(dir).length === 0) return { kind: "empty" };
  const gitDir = path.join(dir, ".git");
  const gst = fs.lstatSync(gitDir, { throwIfNoEntry: false });
  if (gst === undefined || !gst.isDirectory()) return { kind: "not-a-clone" };
  const config = path.join(gitDir, "config");
  if (!fs.existsSync(config)) return { kind: "no-origin" };
  const r = await runGit({ env: opts.env, gitBinary: opts.gitBinary }, path.dirname(dir), ["config", "--file", config, "--get", "remote.origin.url"]);
  const origin = r.code === 0 ? r.stdout.trim() : "";
  return origin === "" ? { kind: "no-origin" } : { kind: "clone", origin };
}

/** How a clone went: done, or the words of why not. */
type CloneResult = { ok: true } | { ok: false; why: string };

/**
 * `git clone --quiet -- <source> <project>`, run from `project`'s parent. On a failure any
 * folder git left is removed (when `project` was not there before) or emptied (when it was
 * an empty folder).
 */
export async function cloneRepo(source: string, project: string, opts: { env?: NodeJS.ProcessEnv; gitBinary?: string; timeoutMs?: number } = {}): Promise<CloneResult> {
  const existed = fs.existsSync(project);
  const parent = path.dirname(project);
  fs.mkdirSync(parent, { recursive: true });
  let why: string | null = null;
  try {
    const r: GitResult = await runGit({ env: opts.env, gitBinary: opts.gitBinary, timeoutMs: opts.timeoutMs ?? CLONE_TIMEOUT_MS }, parent, ["clone", "--quiet", "--", source, project]);
    if (r.code !== 0) {
      const line = failureLine(r.stderr, r.stdout);
      why = line === null ? `git exited ${r.code} and printed no error line` : redactUrl(line);
    }
  } catch (err) {
    if (err instanceof GitTimeoutError) why = `it ran past ${Math.round(err.timeoutMs / 1000)} s`;
    else if (err instanceof WorkspaceError) why = err.message;
    else throw err;
  }
  if (why === null) return { ok: true };
  if (!existed) fs.rmSync(project, { recursive: true, force: true });
  else if (fs.existsSync(project)) for (const e of fs.readdirSync(project)) fs.rmSync(path.join(project, e), { recursive: true, force: true });
  return { ok: false, why };
}
