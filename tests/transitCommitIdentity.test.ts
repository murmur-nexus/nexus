// f369557b: the pure helpers of `commit_identity` (src/transit/commitIdentity.ts)
// and how an identity resolves against a checkout's own git config. The
// checkout is read with GIT_CONFIG_GLOBAL at a temp file, never the user's.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  coAuthorTrailer,
  commitConforms,
  DEFAULT_COMMIT_IDENTITY,
  formatGitPerson,
  hasTrailer,
  identityEnv,
  NEXUS_CO_AUTHOR,
  NO_COMMIT_IDENTITY_TEXT,
  parseGitPerson,
  readCheckoutIdentity,
  renderCommitIdentity,
  resolveCommitIdentity,
  withTrailer,
  type ResolvedCommitIdentity,
} from "../src/transit/commitIdentity.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const NEXUS_LINE = "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>";
const ADA = { name: "Ada Lovelace", email: "ada@example.com" };
const IDENTITY: ResolvedCommitIdentity = { author: ADA, authorFrom: "preset", coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE };

// ── Persons ─────────────────────────────────────────────────────────────────

test("parseGitPerson reads Name <email>, trimmed, and refuses anything else", () => {
  assert.deepEqual(parseGitPerson("Ada Lovelace <ada@example.com>"), ADA);
  assert.deepEqual(parseGitPerson("  Ada Lovelace   <ada@example.com>  "), ADA);
  assert.deepEqual(parseGitPerson("Bot <bot@localhost>"), { name: "Bot", email: "bot@localhost" }, "a dot is not required");
  assert.deepEqual(parseGitPerson(formatGitPerson(NEXUS_CO_AUTHOR)), NEXUS_CO_AUTHOR);
  for (const bad of [
    "",
    "no email",
    "<a@b.c>",
    "A <a@b> extra",
    'Bad"Name <a@b.c>',
    "Bad'Name <a@b.c>",
    "Bad`Name <a@b.c>",
    "Bad\\Name <a@b.c>",
    "Bad\tName <a@b.c>",
    "A <a b@c.d>",
    "A <ab.c>",
    "A <a@@b.c>",
    "A <a@b@c>",
    "A <@b.c>",
    "A <a@>",
    "A <a\"b@c>",
    "A <<a@b>>",
    "A > <a@b>",
    `${"n".repeat(101)} <a@b>`,
    `A <${"e".repeat(250)}@b.cd>`,
  ]) {
    assert.equal(parseGitPerson(bad), null, JSON.stringify(bad));
  }
  assert.notEqual(parseGitPerson(`${"n".repeat(100)} <a@b>`), null, "100 characters is allowed");
});

test("formatGitPerson and coAuthorTrailer", () => {
  assert.equal(formatGitPerson(ADA), "Ada Lovelace <ada@example.com>");
  assert.equal(coAuthorTrailer(NEXUS_CO_AUTHOR), NEXUS_LINE);
  assert.deepEqual(DEFAULT_COMMIT_IDENTITY, { enabled: true, author: null, coAuthor: NEXUS_CO_AUTHOR });
});

// ── Trailers ────────────────────────────────────────────────────────────────

test("withTrailer: a subject only gets a trailer paragraph of its own", () => {
  assert.equal(withTrailer("feat: one", NEXUS_LINE), `feat: one\n\n${NEXUS_LINE}\n`);
  assert.equal(withTrailer("feat: one\n", NEXUS_LINE), `feat: one\n\n${NEXUS_LINE}\n`);
});

test("withTrailer: subject and body, the body not being a trailer block", () => {
  assert.equal(withTrailer("feat: one\n\nWhy it is so.\n", NEXUS_LINE), `feat: one\n\nWhy it is so.\n\n${NEXUS_LINE}\n`);
});

test("withTrailer: an existing trailer block, and another co-author, take the line in the same block", () => {
  assert.equal(withTrailer("feat: one\n\nSigned-off-by: A <a@b>\n", NEXUS_LINE), `feat: one\n\nSigned-off-by: A <a@b>\n${NEXUS_LINE}\n`);
  const claude = "feat: two\n\nCo-authored-by: Claude <noreply@anthropic.com>\n";
  assert.equal(withTrailer(claude, NEXUS_LINE), `feat: two\n\nCo-authored-by: Claude <noreply@anthropic.com>\n${NEXUS_LINE}\n`);
});

test("withTrailer: the same line in another case is already there, and the message is unchanged", () => {
  const msg = "feat: one\n\nco-authored-by: nexus BY murmur <332479982+NEXUS-BY-MURMUR@users.noreply.github.com>";
  assert.equal(hasTrailer(msg, NEXUS_LINE), true);
  assert.equal(withTrailer(msg, NEXUS_LINE), msg);
});

test("withTrailer: a subject alone is never a trailer block, even when it looks like one", () => {
  assert.equal(hasTrailer(NEXUS_LINE, NEXUS_LINE), false);
  assert.equal(withTrailer(NEXUS_LINE, NEXUS_LINE), `${NEXUS_LINE}\n\n${NEXUS_LINE}\n`);
  assert.equal(hasTrailer(`feat: x\n\n${NEXUS_LINE}\n\nmore text`, NEXUS_LINE), false, "only the last paragraph counts");
});

test("withTrailer: CRLF and trailing blank lines are normalised", () => {
  assert.equal(withTrailer("feat: one\r\n\r\nBody\r\n\r\n\r\n", NEXUS_LINE), `feat: one\n\nBody\n\n${NEXUS_LINE}\n`);
  assert.equal(hasTrailer(`feat: one\r\n\r\n${NEXUS_LINE}\r\n`, NEXUS_LINE), true);
});

test("withTrailer is idempotent", () => {
  for (const msg of ["feat: one", "feat: one\n\nBody", "feat: two\n\nCo-authored-by: Claude <noreply@anthropic.com>\n", "x\r\n\r\n\r\n"]) {
    const once = withTrailer(msg, NEXUS_LINE);
    assert.equal(withTrailer(once, NEXUS_LINE), once, JSON.stringify(msg));
    assert.equal(hasTrailer(once, NEXUS_LINE), true);
  }
});

// ── Conformance and environment ─────────────────────────────────────────────

test("commitConforms: author and committer exactly the identity's author, and the trailer when there is one", () => {
  const good = { author: ADA, committer: ADA, message: `feat: one\n\n${NEXUS_LINE}\n` };
  assert.equal(commitConforms(good, IDENTITY), true);
  assert.equal(commitConforms({ ...good, message: "feat: one\n" }, IDENTITY), false);
  assert.equal(commitConforms({ ...good, committer: { name: "Ada Lovelace", email: "ADA@example.com" } }, IDENTITY), false);
  assert.equal(commitConforms({ ...good, author: { name: "ada lovelace", email: "ada@example.com" } }, IDENTITY), false);
  assert.equal(commitConforms({ ...good, message: "feat: one\n" }, { ...IDENTITY, coAuthor: null, trailer: null }), true);
});

test("identityEnv: the author four times, the trailer when there is one, nothing for null", () => {
  assert.deepEqual(identityEnv(null), {});
  assert.deepEqual(identityEnv(IDENTITY), {
    GIT_AUTHOR_NAME: "Ada Lovelace",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Ada Lovelace",
    GIT_COMMITTER_EMAIL: "ada@example.com",
    TRANSIT_CO_AUTHOR: NEXUS_LINE,
  });
  assert.deepEqual(identityEnv({ ...IDENTITY, coAuthor: null, trailer: null }), {
    GIT_AUTHOR_NAME: "Ada Lovelace",
    GIT_AUTHOR_EMAIL: "ada@example.com",
    GIT_COMMITTER_NAME: "Ada Lovelace",
    GIT_COMMITTER_EMAIL: "ada@example.com",
  });
});

test("renderCommitIdentity: every text exactly", () => {
  assert.equal(renderCommitIdentity(null, true), "This board sets no commit identity: commit as the workspace's git config says.");
  assert.equal(renderCommitIdentity(null, false), NO_COMMIT_IDENTITY_TEXT);
  const end =
    " End every commit message with the line `Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>` " +
    "as its own last paragraph: pass it as the last `-m` (not `--trailer`, which fails in a capsule).";
  const configured =
    "Commits on this card's branch are made as `Ada Lovelace <ada@example.com>`. The clone's git config already names that author, " +
    "so commit with a plain `git commit`, without `--author`, `-c user.name` or `-c user.email`.";
  const plain =
    "Commits on this card's branch are made as `Ada Lovelace <ada@example.com>`: commit with " +
    "`git -c user.name='Ada Lovelace' -c user.email='ada@example.com' commit`, without `--author`.";
  assert.equal(renderCommitIdentity(IDENTITY, true), configured + end);
  assert.equal(renderCommitIdentity(IDENTITY, false), plain + end);
  const none = { ...IDENTITY, coAuthor: null, trailer: null };
  assert.equal(renderCommitIdentity(none, true), configured);
  assert.equal(renderCommitIdentity(none, false), plain);
});

// ── Resolution ──────────────────────────────────────────────────────────────

function checkout(config: Record<string, string>): { dir: string; env: NodeJS.ProcessEnv } {
  const parent = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-commit-identity-")));
  made.push(parent);
  const gitconfig = path.join(parent, "gitconfig");
  fs.writeFileSync(gitconfig, "");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: parent, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1" };
  const dir = path.join(parent, "proj");
  execFileSync("git", ["init", "-q", dir], { env });
  for (const [key, value] of Object.entries(config)) execFileSync("git", ["-C", dir, "config", key, value], { env });
  return { dir, env };
}

test("resolveCommitIdentity: the checkout's identity, the global config counting", async () => {
  const c = checkout({ "user.name": "Card Owner", "user.email": "owner@example.invalid" });
  assert.deepEqual(await readCheckoutIdentity(c.dir, { env: c.env }), { name: "Card Owner", email: "owner@example.invalid" });
  assert.deepEqual(await resolveCommitIdentity(DEFAULT_COMMIT_IDENTITY, c.dir, { env: c.env }), {
    author: { name: "Card Owner", email: "owner@example.invalid" },
    authorFrom: "checkout",
    coAuthor: NEXUS_CO_AUTHOR,
    trailer: NEXUS_LINE,
  });
  const g = checkout({});
  fs.writeFileSync(g.env.GIT_CONFIG_GLOBAL!, "[user]\n\tname = Global Person\n\temail = global@example.invalid\n");
  assert.equal((await resolveCommitIdentity(DEFAULT_COMMIT_IDENTITY, g.dir, { env: g.env }))?.author.email, "global@example.invalid");
});

test("resolveCommitIdentity: only user.name set falls back to Nexus", async () => {
  const c = checkout({ "user.name": "Card Owner" });
  assert.equal(await readCheckoutIdentity(c.dir, { env: c.env }), null);
  const got = await resolveCommitIdentity(DEFAULT_COMMIT_IDENTITY, c.dir, { env: c.env });
  assert.deepEqual(got, { author: NEXUS_CO_AUTHOR, authorFrom: "nexus", coAuthor: NEXUS_CO_AUTHOR, trailer: NEXUS_LINE });
});

test("resolveCommitIdentity: the preset's author wins, the trailer is kept for a self co-author, and off is null", async () => {
  const c = checkout({ "user.name": "Card Owner", "user.email": "owner@example.invalid" });
  const bot = { name: "Board Bot", email: "bot@example.invalid" };
  assert.deepEqual(await resolveCommitIdentity({ enabled: true, author: bot, coAuthor: null }, c.dir, { env: c.env }), {
    author: bot,
    authorFrom: "preset",
    coAuthor: null,
    trailer: null,
  });
  assert.deepEqual(await resolveCommitIdentity({ enabled: true, author: bot, coAuthor: bot }, c.dir, { env: c.env }), {
    author: bot,
    authorFrom: "preset",
    coAuthor: bot,
    trailer: "Co-authored-by: Board Bot <bot@example.invalid>",
  });
  assert.equal(await resolveCommitIdentity({ enabled: false }, c.dir, { env: c.env }), null);
});
