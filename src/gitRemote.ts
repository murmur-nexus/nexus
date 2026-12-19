import fs from "node:fs";
import path from "node:path";

export interface GitRemoteRepo {
  readonly owner: string;
  readonly name: string;
}

// The GitHub remote URL forms `git remote -v` (and a plain `.git/config`) can hold.
const GITHUB_URL_PATTERNS: readonly RegExp[] = [
  /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(\.git)?$/,
  /^git@github\.com:([^/]+)\/([^/]+?)(\.git)?$/,
  /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(\.git)?$/,
];

function parseGithubUrl(url: string): GitRemoteRepo | undefined {
  const trimmed = url.trim();
  for (const re of GITHUB_URL_PATTERNS) {
    const match = re.exec(trimmed);
    if (match) return { owner: match[1], name: match[2] };
  }
  return undefined;
}

// A worktree's `.git` is a file pointing at the real gitdir elsewhere, rather than a
// directory — this repo itself is checked out as a worktree, so this case is not
// hypothetical.
function resolveGitDir(workdir: string): string | undefined {
  const dotGit = path.join(workdir, ".git");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(dotGit);
  } catch {
    return undefined;
  }
  if (stat.isDirectory()) return dotGit;
  if (!stat.isFile()) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(dotGit, "utf8");
  } catch {
    return undefined;
  }
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return undefined;
  const gitdir = match[1].trim();
  return path.isAbsolute(gitdir) ? gitdir : path.resolve(workdir, gitdir);
}

// A worktree's own private gitdir (.git/worktrees/<name>/) holds no `config` of its
// own — remotes live in the repository's shared gitdir, named by a `commondir` file
// inside the private one (this repo's own checkout is exactly such a worktree, so this
// case is not hypothetical either).
function resolveCommonGitDir(gitDir: string): string {
  try {
    const commondir = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    return path.isAbsolute(commondir) ? commondir : path.resolve(gitDir, commondir);
  } catch {
    return gitDir;
  }
}

/**
 * The GitHub `owner/name` this workdir's git `origin` remote points at, or undefined
 * when there is no `origin`, it is not a GitHub host, or its URL is malformed.
 *
 * Reads `.git/config` directly rather than shelling out to `git remote get-url` — a
 * local, synchronous file read that can never hang or need credentials, matching the
 * same "instant, local, filesystem-only" class as preflight.ts's other checks.
 */
export function detectGithubRemote(workdir: string): GitRemoteRepo | undefined {
  const gitDir = resolveGitDir(workdir);
  if (!gitDir) return undefined;
  const commonGitDir = resolveCommonGitDir(gitDir);
  let config: string;
  try {
    config = fs.readFileSync(path.join(commonGitDir, "config"), "utf8");
  } catch {
    return undefined;
  }
  const lines = config.split("\n");
  let inOrigin = false;
  for (const line of lines) {
    const sectionMatch = /^\s*\[(.+)\]\s*$/.exec(line);
    if (sectionMatch) {
      inOrigin = sectionMatch[1].trim() === 'remote "origin"';
      continue;
    }
    if (!inOrigin) continue;
    const urlMatch = /^\s*url\s*=\s*(.+)$/.exec(line);
    if (urlMatch) return parseGithubUrl(urlMatch[1]);
  }
  return undefined;
}
