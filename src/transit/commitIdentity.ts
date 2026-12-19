import { execFile } from "node:child_process";

// The one author and co-author every commit a Transit board causes carries
// (preset `commit_identity`). The preset's setting, how it resolves against
// the project checkout's own git identity, and the pure helpers the git-clone
// provider, the engine, scripts and briefings share. Running git here is
// limited to reading the checkout's `user.name` and `user.email`.

/** A git author or committer: `Name <email>`. */
export interface GitPerson {
  name: string;
  email: string;
}

/** `commit_identity` as loaded: off, or on with the preset's author (null: the checkout's) and co-author (null: none). */
export type CommitIdentityConfig = { enabled: false } | { enabled: true; author: GitPerson | null; coAuthor: GitPerson | null };

/** The identity a board's commits carry right now. `trailer` is the `Co-authored-by:` line, or null when there is no co-author. */
export interface ResolvedCommitIdentity {
  author: GitPerson;
  authorFrom: "preset" | "checkout" | "nexus";
  coAuthor: GitPerson | null;
  trailer: string | null;
}

/**
 * Nexus's own co-author: the no-reply address of the `nexus-by-murmur` GitHub
 * account, so GitHub credits that account on a commit without it being a
 * member of the repository. Also the author when neither the preset nor the
 * checkout names one.
 */
export const NEXUS_CO_AUTHOR: GitPerson = { name: "Nexus by Murmur", email: "332479982+nexus-by-murmur@users.noreply.github.com" };

/** What a preset without `commit_identity` (or with `{}`) gets. */
export const DEFAULT_COMMIT_IDENTITY: CommitIdentityConfig = { enabled: true, author: null, coAuthor: NEXUS_CO_AUTHOR };

const NAME_MAX = 100;
const EMAIL_MAX = 254;
// Quotes, backticks and backslashes would need escaping in YAML, in shell `-c` text or in git headers.
const UNSAFE = /[<>"'`\\]/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const PERSON = /^(.*)<([^<>]*)>$/s;

/**
 * `Name <email>` as a person, or null. The text is trimmed; nothing may follow
 * `>`. The name is trimmed, non-empty, at most 100 characters; the email at
 * most 254, with exactly one `@` and text on both sides, no whitespace. Neither
 * may hold `<`, `>`, a quote, a backtick, a backslash or a control character.
 * A dot in the email is not required. Pure.
 */
export function parseGitPerson(text: string): GitPerson | null {
  if (typeof text !== "string") return null;
  const m = PERSON.exec(text.trim());
  if (m === null) return null;
  const name = m[1].trim();
  const email = m[2];
  if (name === "" || name.length > NAME_MAX || UNSAFE.test(name) || CONTROL.test(name)) return null;
  if (email.length > EMAIL_MAX || UNSAFE.test(email) || CONTROL.test(email) || /\s/.test(email)) return null;
  const at = email.split("@");
  if (at.length !== 2 || at[0] === "" || at[1] === "") return null;
  return { name, email };
}

/** `Name <email>`. Pure. */
export function formatGitPerson(p: GitPerson): string {
  return `${p.name} <${p.email}>`;
}

/** `Co-authored-by: Name <email>`. Pure. */
export function coAuthorTrailer(p: GitPerson): string {
  return `Co-authored-by: ${formatGitPerson(p)}`;
}

const CO_AUTHOR_LINE = /^co-authored-by:\s*.*<([^>]+)>\s*$/i;
const TRAILER_LINE = /^[A-Za-z0-9-]+:\s/;

/** The message's paragraphs (split on blank lines), `\r\n` read as `\n`, with leading and trailing blank lines dropped. */
function paragraphs(message: string): string[][] {
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const out: string[][] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (line.trim() === "") {
      if (current.length > 0) out.push(current);
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) out.push(current);
  return out;
}

function trailerEmail(trailer: string): string | null {
  const m = CO_AUTHOR_LINE.exec(trailer.trim());
  return m === null ? null : m[1].trim().toLowerCase();
}

/**
 * Whether the message's trailer block (its last paragraph, when it has at
 * least two: a subject is never a trailer block) holds a `Co-authored-by:`
 * line whose email is the trailer's, ignoring case. Pure.
 */
export function hasTrailer(message: string, trailer: string): boolean {
  const want = trailerEmail(trailer);
  if (want === null) return false;
  const paras = paragraphs(message);
  if (paras.length < 2) return false;
  return paras[paras.length - 1].some((line) => {
    const m = CO_AUTHOR_LINE.exec(line);
    return m !== null && m[1].trim().toLowerCase() === want;
  });
}

/**
 * The message with `trailer` as a line of its trailer block: unchanged when
 * `hasTrailer`; else `\r\n` read as `\n` and trailing whitespace dropped, then
 * the trailer appended to the last paragraph when that is a trailer block (at
 * least two paragraphs, every line `Key: value`), or as a paragraph of its
 * own. Ends with one `\n`. Idempotent. Pure.
 */
export function withTrailer(message: string, trailer: string): string {
  if (hasTrailer(message, trailer)) return message;
  const text = message.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  if (text === "") return `${trailer}\n`;
  const paras = paragraphs(text);
  const last = paras[paras.length - 1];
  const block = paras.length >= 2 && last.every((line) => TRAILER_LINE.test(line));
  return `${text}${block ? "\n" : "\n\n"}${trailer}\n`;
}

function samePerson(a: GitPerson, b: GitPerson): boolean {
  return a.name === b.name && a.email === b.email;
}

/** Whether a commit's author and committer are exactly the identity's author, and its message carries the trailer when there is one. Pure. */
export function commitConforms(c: { author: GitPerson; committer: GitPerson; message: string }, identity: ResolvedCommitIdentity): boolean {
  if (!samePerson(c.author, identity.author) || !samePerson(c.committer, identity.author)) return false;
  return identity.trailer === null || hasTrailer(c.message, identity.trailer);
}

/**
 * The variables a script gets: `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`,
 * `GIT_COMMITTER_NAME`, `GIT_COMMITTER_EMAIL` (the author) and, when there is a
 * co-author, `TRANSIT_CO_AUTHOR` (the trailer line). Empty for null. Pure.
 */
export function identityEnv(identity: ResolvedCommitIdentity | null): Record<string, string> {
  if (identity === null) return {};
  const env: Record<string, string> = {
    GIT_AUTHOR_NAME: identity.author.name,
    GIT_AUTHOR_EMAIL: identity.author.email,
    GIT_COMMITTER_NAME: identity.author.name,
    GIT_COMMITTER_EMAIL: identity.author.email,
  };
  if (identity.trailer !== null) env[CO_AUTHOR_VAR] = identity.trailer;
  return env;
}

/** The script variable holding the co-author line. */
export const CO_AUTHOR_VAR = "TRANSIT_CO_AUTHOR";

/** `'text'` for a POSIX shell; a `'` in it (a checkout's own name may hold one) closes, escapes and reopens. Pure. */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** `{{commit_identity}}` for a board with `commit_identity: false`, and for a briefing given no text. */
export const NO_COMMIT_IDENTITY_TEXT = "This board sets no commit identity: commit as the workspace's git config says.";

/**
 * What `{{commit_identity}}` tells the capsule. `configured`: the run's
 * workspace is a git-clone whose config Transit wrote, so a plain
 * `git commit` is right. Pure.
 */
export function renderCommitIdentity(identity: ResolvedCommitIdentity | null, configured: boolean): string {
  if (identity === null) return NO_COMMIT_IDENTITY_TEXT;
  const a = `\`${formatGitPerson(identity.author)}\``;
  const head = configured
    ? `Commits on this card's branch are made as ${a}. The clone's git config already names that author, so commit with a plain \`git commit\`, without \`--author\`, \`-c user.name\` or \`-c user.email\`.`
    : `Commits on this card's branch are made as ${a}: commit with \`git -c user.name=${shellQuote(identity.author.name)} -c user.email=${shellQuote(identity.author.email)} commit\`, without \`--author\`.`;
  if (identity.trailer === null) return head;
  return `${head} End every commit message with the line \`${identity.trailer}\` as its own last paragraph: pass it as the last \`-m\` (not \`--trailer\`, which fails in a capsule).`;
}

/** `git config --get <key>` in `dir` with plain git (global config included); null when unset, empty or git fails. */
function gitConfigGet(dir: string, key: string, opts: { gitBinary?: string; env?: NodeJS.ProcessEnv }): Promise<string | null> {
  const env: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete env[name];
  return new Promise((resolve) => {
    execFile(opts.gitBinary ?? "git", ["-C", dir, "config", "--get", key], { env, encoding: "utf8" }, (err, stdout) => {
      if (err !== null) return resolve(null);
      const value = stdout.replace(/\n$/, "").trim();
      resolve(value === "" ? null : value);
    });
  });
}

/**
 * The checkout's own `user.name` and `user.email`, as `git config` reads them
 * in `dir` (the global config counts); null unless both are set and non-empty.
 */
export async function readCheckoutIdentity(dir: string, opts: { gitBinary?: string; env?: NodeJS.ProcessEnv } = {}): Promise<GitPerson | null> {
  const [name, email] = await Promise.all([gitConfigGet(dir, "user.name", opts), gitConfigGet(dir, "user.email", opts)]);
  if (name === null || email === null) return null;
  return { name, email };
}

/**
 * The identity a board's commits carry: null when `commit_identity: false`;
 * else the preset's author, or the checkout's, or Nexus's, with the
 * preset's co-author and its trailer. The trailer is kept even when the
 * co-author is the author.
 */
export async function resolveCommitIdentity(
  config: CommitIdentityConfig,
  checkoutDir: string,
  opts: { gitBinary?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<ResolvedCommitIdentity | null> {
  if (!config.enabled) return null;
  let author: GitPerson;
  let authorFrom: ResolvedCommitIdentity["authorFrom"];
  if (config.author !== null) {
    author = config.author;
    authorFrom = "preset";
  } else {
    const checkout = await readCheckoutIdentity(checkoutDir, opts);
    if (checkout !== null) {
      author = checkout;
      authorFrom = "checkout";
    } else {
      author = NEXUS_CO_AUTHOR;
      authorFrom = "nexus";
    }
  }
  const coAuthor = config.coAuthor;
  return { author, authorFrom, coAuthor, trailer: coAuthor === null ? null : coAuthorTrailer(coAuthor) };
}

/** A stable key for an identity (author and trailer), for caching what was made with it. Pure. */
export function commitIdentityKey(identity: ResolvedCommitIdentity | null | undefined): string | null {
  if (identity === null || identity === undefined) return null;
  return `${formatGitPerson(identity.author)}\n${identity.trailer ?? ""}`;
}
