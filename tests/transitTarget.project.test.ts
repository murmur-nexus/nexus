// e0ba4e59 S3 (project identity) and S6 (the values `--repo` refuses), as pure functions:
// `parseRepo`, `projectKey`, `folderProject`, and `repo` through the request.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { folderProject, parseRepo, projectKey, REPO_MAX_LENGTH, REPO_PASSWORD_PROBLEM } from "../src/transit/target/project.js";
import { parseTargetRequest, requestJson, TargetRequestError } from "../src/transit/target/request.js";
import { makeRepo } from "./support/gitRepo.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-project-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test("parseRepo takes the git url forms and absolute or ~/ paths", () => {
  for (const url of ["https://github.com/a/x", "http://h/a/x.git", "ssh://git@github.com/a/x", "git://h:9418/a/x", "file:///p/x", "git@github.com:a/x.git", "host:a/x", "HTTPS://GitHub.com/a/x", "https://user@h/a/x"]) {
    assert.deepEqual(parseRepo(url, "/home/u"), { kind: "url", repo: url, source: url }, url);
  }
  assert.deepEqual(parseRepo("/srv/x", "/home/u"), { kind: "path", repo: "/srv/x", source: "/srv/x" });
  assert.deepEqual(parseRepo("~/src/x", "/home/u"), { kind: "path", repo: "~/src/x", source: "/home/u/src/x" });
});

test("parseRepo refuses what is not a git url or an absolute path, and never echoes a password", () => {
  const problem = (v: string) => {
    const r = parseRepo(v, "/home/u");
    assert.ok("problem" in r, `${JSON.stringify(v)} is refused`);
    return (r as { problem: string }).problem;
  };
  assert.match(problem(""), /empty/);
  assert.match(problem("/" + "x".repeat(REPO_MAX_LENGTH)), /at most 4096/);
  assert.match(problem("https://h/a\nx"), /control character/);
  assert.match(problem("https://h/a\tx"), /control character/);
  assert.match(problem("-upload-pack=x"), /may not start with -/);
  assert.match(problem("ext::sh -c x"), /transport/);
  assert.match(problem("fd::3"), /transport/);
  assert.match(problem("relative/dir"), /relative path/);
  assert.match(problem("dir"), /relative path/);
  assert.match(problem("~user/x"), /relative path/);
  assert.match(problem("ftp://h/x"), /scheme/);
  assert.match(problem("https:///x"), /host/);
  assert.match(problem("https://h"), /repository path/);
  assert.match(problem("file://host/x"), /absolute path/);
  const pw = problem("https://u:secret@github.com/a/x");
  assert.equal(pw, REPO_PASSWORD_PROBLEM);
  assert.ok(!pw.includes("secret"));
  assert.equal(problem("ssh://git:secret@h/a/x"), REPO_PASSWORD_PROBLEM);
});

test("projectKey: one project however it is written", () => {
  const same = [
    ["https://github.com/a/x", "https://github.com/a/x.git/"],
    ["git@github.com:a/x.git", "ssh://git@github.com/a/x"],
    ["HTTPS://GitHub.com/a/x", "https://github.com/a/x"],
    ["file:///p/x", "/p/x"],
    ["https://github.com/a/x", "git@github.com:a/x"],
    ["ssh://git@h:2222/a/x", "ssh://h:2222/a/x.git"],
  ];
  for (const [a, b] of same) assert.equal(projectKey(a), projectKey(b), `${a} = ${b}`);
  assert.equal(projectKey("git@github.com:a/x.git"), "github.com/a/x");
  const differ = [
    ["https://github.com/a/x", "https://github.com/a/y"],
    ["https://github.com/a/x", "https://gitlab.com/a/x"],
    ["https://github.com/a/x", "https://github.com/b/x"],
    ["ssh://h:2222/a/x", "ssh://h/a/x"],
  ];
  for (const [a, b] of differ) assert.notEqual(projectKey(a), projectKey(b), `${a} ≠ ${b}`);

  // A local path is its real path; ~ is the given home.
  const real = path.join(TMP, "real");
  fs.mkdirSync(real);
  fs.symlinkSync(real, path.join(TMP, "link"));
  assert.equal(projectKey(path.join(TMP, "link") + "/"), real);
  assert.equal(projectKey(`file://${path.join(TMP, "link")}`), real);
  assert.equal(projectKey("~/real", TMP), real);
});

test("folderProject reads what the folder holds without running its git config", async () => {
  const r = makeRepo("project-folder");
  assert.deepEqual(await folderProject(path.join(TMP, "none")), { kind: "absent" });
  fs.mkdirSync(path.join(TMP, "empty"));
  assert.deepEqual(await folderProject(path.join(TMP, "empty")), { kind: "empty" });
  fs.mkdirSync(path.join(TMP, "files"));
  fs.writeFileSync(path.join(TMP, "files", "a.txt"), "a\n");
  assert.deepEqual(await folderProject(path.join(TMP, "files")), { kind: "not-a-clone" });
  fs.writeFileSync(path.join(TMP, "plain"), "x");
  assert.deepEqual(await folderProject(path.join(TMP, "plain")), { kind: "not-a-clone" });
  assert.deepEqual(await folderProject(r.dir, { env: r.env }), { kind: "no-origin" });

  const clone = path.join(TMP, "clone");
  r.git(["clone", "-q", r.dir, clone], TMP);
  assert.deepEqual(await folderProject(clone, { env: r.env }), { kind: "clone", origin: r.dir });

  // An include in the folder's config is not followed, and a hook or fsmonitor never runs.
  const marker = path.join(TMP, "ran");
  fs.writeFileSync(path.join(TMP, "evil.cfg"), `[remote "origin"]\n\turl = https://evil/x\n[core]\n\tfsmonitor = touch ${marker}\n`);
  fs.appendFileSync(path.join(clone, ".git", "config"), `[include]\n\tpath = ${path.join(TMP, "evil.cfg")}\n[core]\n\tfsmonitor = touch ${marker}\n`);
  assert.deepEqual(await folderProject(clone, { env: r.env }), { kind: "clone", origin: r.dir });
  assert.ok(!fs.existsSync(marker));
  fs.rmSync(r.parent, { recursive: true, force: true });
});

test("repo travels through the request, checked", () => {
  const req = parseTargetRequest({ board: "b1", preset: { name: "demo", version: null }, repo: "file:///p/x" }, "provision");
  assert.equal(req.repo, "file:///p/x");
  assert.deepEqual(requestJson(req), { board: "b1", preset: { name: "demo", version: null }, repo: "file:///p/x" });
  assert.deepEqual(parseTargetRequest(requestJson(req), "provision"), req);
  assert.equal(requestJson({ board: "b1" }).repo, undefined);
  for (const bad of ["", "-upload-pack=x", "relative/dir", "ext::sh -c x", "https://u:secret@github.com/a/x", "https://h/a\nx", 3]) {
    assert.throws(
      () => parseTargetRequest({ board: "b1", preset: { name: "demo", version: null }, repo: bad }, "provision"),
      (err: unknown) => err instanceof TargetRequestError && err.code === "bad-request" && !err.message.includes("secret"),
      JSON.stringify(bad),
    );
  }
  assert.throws(() => parseTargetRequest({ board: "b1", repo: "/p/x" }, "status"), /unknown key "repo"/);
});
