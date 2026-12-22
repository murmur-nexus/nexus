// b298cdfa: what a preset-runtime-rust-sdlc board writes to GitHub. A pull request title is `<commit type>: <card title>`, a commit
// subject is `<commit type>(<last 8 characters of the card ID>): <card title>`, and no `#<number>` points at somebody's issue.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { CO_AUTHOR, PACKAGE, TITLE, git, passed, world, write, type World } from "./support/rustSdlcGithub.js";

// A real card ID's shape: its first characters are a timestamp.
const CARD = "crd_019b3f2a6c7e7d10a1b2c3d48a29a045";

/** The commit command an installed capsule's instructions.md gives it, its two placeholders filled, staging everything. */
function commitCommand(w: World, role: "planner" | "builder", title: string): string {
  const text = fs.readFileSync(path.join(w.board, "capsules", "set1-process", role, "instructions.md"), "utf8");
  const found = /`git add [^`]*? && (git commit -m "[^`]*")`/.exec(text);
  assert.ok(found, `${role}/instructions.md gives no commit command`);
  return `git add -A && ${found[1].replace("<commit type>", "feat").replace("<card title>", title)}`;
}

test("ship opens `<type>: <title>` from commits that name the last 8 characters of the card ID", async () => {
  const w = world("form", { card: CARD, merge: "owner" });
  const subject = () => git(w.clone, ["log", "-1", "--format=%s"]);

  write(path.join(w.clone, "tests", "keeps_demo.rs"), "x\n");
  execFileSync("sh", ["-c", commitCommand(w, "planner", "A demo flag")], { cwd: w.clone, env: w.env, stdio: "pipe" });
  assert.equal(subject(), "plan(8a29a045): A demo flag");

  write(path.join(w.clone, "src", "more.txt"), "x\n");
  execFileSync("sh", ["-c", commitCommand(w, "builder", "A demo flag")], { cwd: w.clone, env: w.env, stdio: "pipe" });
  assert.equal(subject(), "feat(8a29a045): A demo flag");

  const r = await w.ship();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(w.github.state().prs.map((p) => p.title), [`feat: ${TITLE}`]);
  assert.deepEqual(git(w.github.remote, ["log", "-2", "--format=%s", `transit/${CARD}`]).split("\n"), ["feat(8a29a045): A demo flag", "plan(8a29a045): A demo flag"]);
  w.clean();
});

test("a card with no commit type ships as a chore", async () => {
  const w = world("form-chore", { card: CARD, merge: "owner" });
  assert.equal((await w.ship({ commit_type: "" })).code, 0);
  assert.equal(w.github.state().prs[0].title, `chore: ${TITLE}`);
  w.clean();
});

test("no #<number> reaches the pull request's body or the merge message, and the rest of the text stays", async () => {
  const w = world("form-body", { card: CARD });
  write(path.join(w.clone, ".transit", "pr-body.md"), "## Findings\n\n#3 is done\ncard #1, (#2) #4 #5; fixes #12, #3/#4, _#5_, ##6.\n`#[ignore]` a&#39;b x.md#7 r#1 owner/repo#16\n");
  w.github.update(passed);
  const r = await w.ship();
  assert.equal(r.code, 0, r.err);
  const pr = w.github.state().prs[0];
  const body = "## Findings\n\n3 is done\ncard # 1, (# 2) # 4 # 5; fixes # 12, # 3/# 4, _# 5_, ## 6.\n`#[ignore]` a&#39;b x.md#7 r#1 owner/repo#16\n";
  assert.equal(pr.merged, true);
  assert.equal(pr.body, body);
  assert.equal(pr.merge_message, `${body}\n\n${CO_AUTHOR}\n`);
  w.clean();

  // Ship stops before it pushes when it cannot read the card's pull requests. The rescue capsule then sends this file.
  const unread = world("form-body-unread", { card: CARD });
  write(path.join(unread.clone, ".transit", "pr-body.md"), "fixes #12\n");
  unread.github.update((s) => void s.fail.push({ op: "pr_list", error_kind: "not_found", http_status: 404, message: "GitHub answered HTTP 404: Not Found" }));
  assert.equal((await unread.ship()).code, 0);
  assert.match(unread.notes().join("\n"), /could not read this card's pull requests/);
  assert.deepEqual(unread.github.state().prs, []);
  assert.equal(fs.readFileSync(path.join(unread.clone, ".transit", "pr-body.md"), "utf8"), "fixes # 12\n");
  unread.clean();
});

test("no file of the package builds a subject or a title with a card number", () => {
  const found: string[] = [];
  for (const e of fs.readdirSync(PACKAGE, { recursive: true, withFileTypes: true })) {
    // The changelog says what older versions did.
    if (!e.isFile() || e.name === "CHANGELOG.md" || e.name.endsWith(".wasm")) continue;
    const file = path.join(e.parentPath, e.name);
    fs.readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (/[\w>}]\(#/.test(line)) found.push(`${path.relative(PACKAGE, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});
