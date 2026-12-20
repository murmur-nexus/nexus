// 2267e750: `npm run check:presets` (scripts/check-presets.mjs) fails a preset package that changed
// without a new version. Each case builds small packages in a scratch repository, tags it as a
// release, and runs the script against it as a child process. The check is never run against this
// repository here: a shallow clone has no tags.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parse } from "yaml";

import { packageFolders } from "../scripts/check-presets-lib.mjs";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "check-presets.mjs");

const ALPHA = "presets/transit/alpha";
const BETA = "presets/transit/beta";

function write(r: TestRepo, rel: string, text: string, mode = 0o644): void {
  const file = path.join(r.dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  fs.chmodSync(file, mode);
}

function setVersion(r: TestRepo, dir: string, version: string): void {
  write(r, `${dir}/package.yaml`, `format: 1\nname: ${path.basename(dir)}\nversion: "${version}"\n`);
}

/** A repository with `alpha` 0.1.0 (package.yaml, a script, README, CHANGELOG) and `beta` (no package.yaml), tagged v1.0.0. */
function released(name: string): TestRepo {
  const r = makeRepo(`check-presets-${name}`);
  setVersion(r, ALPHA, "0.1.0");
  write(r, `${ALPHA}/preset.yaml`, "version: 2\nname: alpha\n");
  write(r, `${ALPHA}/README.md`, "# alpha\n");
  write(r, `${ALPHA}/CHANGELOG.md`, "## 0.1.0\n\nFirst.\n");
  write(r, `${ALPHA}/scripts/run.sh`, "#!/bin/sh\n", 0o755);
  write(r, `${BETA}/preset.yaml`, "version: 2\nname: beta\n");
  write(r, `${BETA}/README.md`, "# beta\n");
  write(r, ".gitignore", `/${ALPHA}/build/\n`);
  r.git(["add", "-A"]);
  r.git(["commit", "-q", "-m", "presets"]);
  r.git(["tag", "v1.0.0"]);
  return r;
}

interface Run {
  code: number | null;
  out: string;
  err: string;
}

function check(r: TestRepo, ...args: string[]): Run {
  const p = spawnSync(process.execPath, [SCRIPT, "--root", r.dir, ...args], { env: r.env, encoding: "utf8" });
  return { code: p.status, out: p.stdout, err: p.stderr };
}

function lines(run: Run): string[] {
  return run.out.split("\n");
}

const BUMP_ALPHA = `      Bump the version in ${ALPHA}/package.yaml and add an entry for it to ${ALPHA}/CHANGELOG.md.`;

test("unchanged since the release tag: every package ok, exit 0", () => {
  const r = released("same");
  const run = check(r);
  assert.equal(run.code, 0, run.out + run.err);
  assert.deepEqual(lines(run), [
    "preset packages compared with v1.0.0",
    "ok    alpha 0.1.0: the same as in v1.0.0",
    "ok    beta (no version): the same as in v1.0.0",
    "2 packages checked, 0 failed",
    "",
  ]);
});

test("one README line without a bump fails, naming the package, the file and the way out; a new version passes", () => {
  const r = released("readme");
  fs.appendFileSync(path.join(r.dir, ALPHA, "README.md"), "one more line\n");
  const run = check(r);
  assert.equal(run.code, 1, run.out + run.err);
  const out = lines(run);
  assert.ok(out.includes("FAIL  alpha 0.1.0: its files differ from 0.1.0 in v1.0.0"), run.out);
  assert.ok(out.includes("        changed README.md"), run.out);
  assert.ok(out.includes(BUMP_ALPHA), run.out);
  assert.ok(out.includes("ok    beta (no version): the same as in v1.0.0"), run.out);
  assert.equal(out.at(-2), "2 packages checked, 1 failed");

  setVersion(r, ALPHA, "0.2.0");
  const bumped = check(r);
  assert.equal(bumped.code, 0, bumped.out + bumped.err);
  assert.ok(lines(bumped).includes("ok    alpha 0.2.0: a version not released yet"), bumped.out);
});

test("an uncommitted new file, a removed file, a changed mode and an edit to CHANGELOG.md alone each fail", () => {
  const r = released("kinds");
  const reset = () => {
    r.git(["reset", "-q", "--hard"]);
    r.git(["clean", "-fdq"]);
  };
  const cases: [string, () => void, string][] = [
    ["added", () => write(r, `${ALPHA}/extra.txt`, "x\n"), "        added   extra.txt"],
    ["removed", () => r.git(["rm", "-q", `${ALPHA}/README.md`]), "        removed README.md"],
    ["removed from disk alone", () => fs.rmSync(path.join(r.dir, ALPHA, "README.md")), "        removed README.md"],
    ["mode", () => fs.chmodSync(path.join(r.dir, ALPHA, "scripts", "run.sh"), 0o644), "        changed scripts/run.sh"],
    ["changelog", () => fs.appendFileSync(path.join(r.dir, ALPHA, "CHANGELOG.md"), "More.\n"), "        changed CHANGELOG.md"],
  ];
  for (const [what, change, line] of cases) {
    reset();
    change();
    const run = check(r);
    assert.equal(run.code, 1, `${what}\n${run.out}${run.err}`);
    assert.ok(lines(run).includes(line), `${what}\n${run.out}`);
  }
});

test("a changed file that git ignores does not count", () => {
  const r = released("ignored");
  write(r, `${ALPHA}/build/out.txt`, "built\n");
  const run = check(r);
  assert.equal(run.code, 0, run.out + run.err);
});

test("two packages, each failing in turn, with the other reported ok", () => {
  const r = released("two");
  fs.appendFileSync(path.join(r.dir, BETA, "README.md"), "x\n");
  const betaFails = check(r);
  assert.equal(betaFails.code, 1, betaFails.out);
  assert.ok(lines(betaFails).includes("ok    alpha 0.1.0: the same as in v1.0.0"), betaFails.out);
  assert.ok(lines(betaFails).includes("FAIL  beta (no version): its files differ from those in v1.0.0"), betaFails.out);

  r.git(["checkout", "-q", "--", BETA]);
  fs.appendFileSync(path.join(r.dir, ALPHA, "README.md"), "x\n");
  const alphaFails = check(r);
  assert.equal(alphaFails.code, 1, alphaFails.out);
  assert.ok(lines(alphaFails).includes("FAIL  alpha 0.1.0: its files differ from 0.1.0 in v1.0.0"), alphaFails.out);
  assert.ok(lines(alphaFails).includes("ok    beta (no version): the same as in v1.0.0"), alphaFails.out);
});

test("an edit after a bump was merged passes against the tags alone and fails against --base", () => {
  const r = released("base");
  setVersion(r, ALPHA, "0.2.0");
  r.git(["commit", "-qam", "bump"]);
  fs.appendFileSync(path.join(r.dir, ALPHA, "README.md"), "later\n");
  const tagsOnly = check(r);
  assert.equal(tagsOnly.code, 0, tagsOnly.out + tagsOnly.err);
  const withBase = check(r, "--base", "HEAD");
  assert.equal(withBase.code, 1, withBase.out + withBase.err);
  assert.equal(lines(withBase)[0], "preset packages compared with v1.0.0, HEAD");
  assert.ok(lines(withBase).includes("FAIL  alpha 0.2.0: its files differ from 0.2.0 in HEAD"), withBase.out);
  assert.ok(lines(withBase).includes("        changed README.md"), withBase.out);
});

test("a package with no version: unchanged passes, changed fails, given a version passes; a new one with no version fails", () => {
  const r = released("noversion");
  assert.equal(check(r).code, 0);
  fs.appendFileSync(path.join(r.dir, BETA, "preset.yaml"), "# x\n");
  const changed = check(r);
  assert.equal(changed.code, 1, changed.out);
  assert.ok(lines(changed).includes("        changed preset.yaml"), changed.out);
  assert.ok(lines(changed).includes(`      Give it a version in ${BETA}/package.yaml (it has none to bump) and add an entry for it to ${BETA}/CHANGELOG.md.`), changed.out);

  setVersion(r, BETA, "0.1.0");
  const versioned = check(r);
  assert.equal(versioned.code, 0, versioned.out);
  assert.ok(lines(versioned).includes("ok    beta 0.1.0: a version not released yet"), versioned.out);

  write(r, "presets/transit/gamma/preset.yaml", "version: 2\nname: gamma\n");
  const fresh = check(r);
  assert.equal(fresh.code, 1, fresh.out);
  assert.ok(lines(fresh).includes("FAIL  gamma (no version): a new package needs a version"), fresh.out);
});

test("a check that cannot compare exits 2 with the reason on stderr", () => {
  const r = released("cannot");
  const badBase = check(r, "--base", "nope");
  assert.equal(badBase.code, 2);
  assert.equal(badBase.out, "");
  assert.equal(badBase.err, "check:presets: --base nope is not a commit in this checkout\n");

  const bogus = check(r, "--bogus");
  assert.equal(bogus.code, 2);
  assert.match(bogus.err, /^check:presets: .*--bogus/);

  r.git(["tag", "-d", "v1.0.0"]);
  const noTag = check(r);
  assert.equal(noTag.code, 2);
  assert.match(noTag.err, /^check:presets: no release tag v<version> in this checkout.*git fetch --tags/);
  // A tag that is not v<major>.<minor>.<patch> is not a release.
  r.git(["tag", "v1-rc"]);
  assert.equal(check(r).code, 2);
  assert.equal(check(r, "--base", "HEAD").code, 0);
});

test("the package folders are the outermost folders holding a package.yaml or a preset.yaml", () => {
  assert.deepEqual(
    packageFolders(["presets/transit/a/package.yaml", "presets/transit/a/sub/preset.yaml", "presets/transit/b/preset.yaml", "presets/transit/b/README.md", "presets/README.md"]),
    ["presets/transit/a", "presets/transit/b"],
  );
});

test("CI runs the check with every tag: on pull requests and pushes to main with --base, and before a release is built", () => {
  const check = parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", "check-presets.yml"), "utf8"));
  assert.ok("pull_request" in check.on);
  assert.deepEqual(check.on.push.branches, ["main"]);
  const steps = check.jobs.check.steps as Record<string, any>[];
  assert.equal(steps.find((s) => String(s.uses).startsWith("actions/checkout"))!.with["fetch-depth"], 0);
  const run = steps.find((s) => String(s.run ?? "").includes("npm run check:presets"));
  assert.ok(run, "a step runs npm run check:presets");
  assert.match(run!.run, /--base/);
  assert.match(run!.env.BASE, /github\.event_name == 'push' && github\.event\.before/);

  const release = parse(fs.readFileSync(path.join(ROOT, ".github", "workflows", "release.yml"), "utf8"));
  const build = release.jobs.build.steps as Record<string, any>[];
  const nexus = build.find((s) => String(s.uses).startsWith("actions/checkout") && s.with?.path === "nexus")!;
  assert.equal(nexus.with["fetch-depth"], 0);
  const names = build.map((s) => s.name);
  const at = build.findIndex((s) => s.run === "npm run check:presets");
  assert.ok(at >= 0, "the release runs npm run check:presets");
  assert.equal(build[at].name, "Check the preset packages");
  assert.equal(build[at]["working-directory"], "nexus");
  assert.ok(at > names.indexOf("Install") && at < names.indexOf("Test"), "after Install, before Test");
});
