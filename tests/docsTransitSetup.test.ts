// 57fd6eb5: the ignore lines on docs/content/how-to/set-up-transit-in-a-repository.md do what the
// page says. The three blocks below are the page's own, verbatim: change both together. Each block is
// applied to a scratch repository at its starting point, runtime-rust-sdlc is installed into it, a card
// file and run data are written, and git must then list the same process files in all three, with no
// board state, card file, run data or machine file. A `!` line under .nexus/transit/ brings the
// machine-local manifests back, which is the page's warning.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import { installMurStub } from "./support/murStub.js";

/** A project whose `.gitignore` names neither `.nexus/` nor `murmur.yaml` adds these lines. */
export const BLOCK_NEITHER = "/.nexus/transit/cards/\n/.nexus/transit-run/\n";
/** A project whose `.gitignore` has a `.nexus/` line replaces it with these. */
export const BLOCK_NEXUS = "/.nexus/*\n!/.nexus/transit/\n/.nexus/transit/cards/\n";
/** A project whose `.gitignore` has a `murmur.yaml` line replaces it with these. */
export const BLOCK_MURMUR = "/murmur.yaml\n/.nexus/transit/cards/\n/.nexus/transit-run/\n";

const ROOT = path.resolve(import.meta.dirname, "..");
const PAGE = path.join(ROOT, "docs", "content", "how-to", "set-up-transit-in-a-repository.md");
const PACKAGE = path.join(ROOT, "presets", "transit", "runtime-rust-sdlc");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-docs-transit-setup-")));
const HOME = path.join(TMP, "home");
fs.mkdirSync(path.join(HOME, ".rustup", "toolchains"), { recursive: true });
fs.mkdirSync(path.join(HOME, ".cargo"), { recursive: true });

// The person's git config, global ignore file and hooks never apply: the install's own git calls
// inherit these too.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.XDG_CONFIG_HOME = path.join(TMP, "xdg");
process.env.HOME = HOME;

const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  fs.rmSync(TMP, { recursive: true, force: true });
});

const CARD = "crd_0123456789abcdef0123456789abcdef";
// runtime-rust-sdlc 0.15.0 places both manifest sets; each set's four granting manifests are machine files.
const MACHINE_MANIFESTS = ["set1-process", "set2-http"].flatMap((set) =>
  ["builder", "planner", "reviewer", "verifier"].map((c) => `.nexus/transit/capsules/${set}/${c}/murmur.yaml`),
);
const SHIPPER = ".nexus/transit/capsules/set1-process/shipper/murmur.yaml";
const SHIPPER_2 = ".nexus/transit/capsules/set2-http/shipper/murmur.yaml";
const SCRIPT_CAPSULE = ".nexus/transit/capsules/github/murmur.yaml";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { encoding: "utf8" });
}

function status(dir: string): string[] {
  return git(dir, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).sort();
}

/** Makes a repository whose committed `.gitignore` is `start`, applies `final`, installs the preset, and adds a card file and run data. */
async function setUp(name: string, start: string, final: string): Promise<string> {
  const dir = path.join(TMP, name);
  fs.mkdirSync(dir);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  fs.writeFileSync(path.join(dir, ".gitignore"), start);
  git(dir, "add", ".gitignore");
  git(dir, "commit", "-q", "-m", "init");
  fs.writeFileSync(path.join(dir, ".gitignore"), final);

  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (out += c));
  const code = await runTransitCli(
    ["preset", "install", PACKAGE, "--project", dir, "--yes", "--no-install", "--set", "github_repo=example/proj"],
    { cwd: dir, stdout, stderr, interactive: false, hostName: "test-host", presetInstall: { env: {}, home: HOME } },
  );
  assert.ok(code === 0 || code === 1, `install exited ${code}\n${out}`);
  assert.ok(fs.existsSync(path.join(dir, ".nexus", "transit", ".preset-install.local.json")), out);

  fs.mkdirSync(path.join(dir, ".nexus", "transit", "cards"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".nexus", "transit", "cards", `${CARD}.toml`), `id = "${CARD}"\ntitle = "t"\n`);
  fs.mkdirSync(path.join(dir, ".nexus", "transit-run", "seals"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".nexus", "transit-run", "seals", "x.manifest"), "");
  return dir;
}

function checkIgnoreSource(dir: string, rel: string): string {
  return git(dir, "check-ignore", "-v", rel).split("\t")[0];
}

test("the page holds each ignore block verbatim, in a fenced block", () => {
  const page = fs.readFileSync(PAGE, "utf8");
  for (const block of [BLOCK_NEITHER, BLOCK_NEXUS, BLOCK_MURMUR]) assert.ok(page.includes("```\n" + block + "```\n"), `page lacks:\n${block}`);
  for (const anchor of ["where-the-board-runs", "what-is-committed", "ignore-lines", "provision-the-board-on-the-linux-host", "work-from-a-second-device", "what-ci-should-skip"]) {
    assert.match(page, new RegExp(`^#+ .*\\{ #${anchor} \\}$`, "m"), anchor);
  }
});

test("each starting point lists the same process files and no card file, board state, run data or machine file", async () => {
  const neither = await setUp("neither", "target/\n", "target/\n" + BLOCK_NEITHER);
  const nexus = await setUp("nexus", "target/\n.nexus/\n", "target/\n" + BLOCK_NEXUS);
  const murmur = await setUp("murmur", "target/\nmurmur.yaml\n", "target/\n" + BLOCK_MURMUR);

  const listed = status(neither);
  assert.ok(listed.includes("M .gitignore") || listed.includes(" M .gitignore"), listed.join("\n"));
  for (const line of listed.filter((l) => !l.endsWith(" .gitignore"))) assert.match(line, /^\?\? \.nexus\/transit\//, line);
  assert.ok(listed.includes(`?? ${SHIPPER}`), "the shipper's manifest is committed");
  assert.ok(listed.includes(`?? ${SHIPPER_2}`), "the other set's shipper manifest is committed too");
  assert.ok(listed.includes(`?? ${SCRIPT_CAPSULE}`), "and the scripts' GitHub capsule");
  assert.ok(listed.includes("?? .nexus/transit/.preset-install.json"));
  for (const line of listed) {
    assert.doesNotMatch(line, /\/board\/|\/cards\/|transit-run|\.preset-install\.local\.json|machine\.conf|proving\//, line);
  }
  for (const m of MACHINE_MANIFESTS) assert.ok(!listed.includes(`?? ${m}`), m);

  assert.deepEqual(status(nexus), listed);
  assert.deepEqual(status(murmur), listed);

  for (const dir of [neither, nexus, murmur]) {
    assert.match(checkIgnoreSource(dir, MACHINE_MANIFESTS[0]), /^\.git\/info\/exclude:\d+:\/\.nexus\/transit\/capsules\/set1-process\/builder\/murmur\.yaml$/);
    assert.match(checkIgnoreSource(dir, `.nexus/transit/cards/${CARD}.toml`), /^\.gitignore:\d+:\/\.nexus\/transit\/cards\/$/);
  }
  assert.match(checkIgnoreSource(neither, ".nexus/transit-run/seals/x.manifest"), /^\.gitignore:\d+:\/\.nexus\/transit-run\/$/);
  assert.match(checkIgnoreSource(nexus, ".nexus/transit-run/seals/x.manifest"), /^\.gitignore:\d+:\/\.nexus\/\*$/);

  // An unanchored murmur.yaml line, left as it was, hides the committed capsule manifests from the commit.
  const unanchored = await setUp("unanchored", "target/\nmurmur.yaml\n", "target/\nmurmur.yaml\n" + BLOCK_NEITHER);
  assert.deepEqual(
    status(unanchored),
    listed.filter((l) => ![SHIPPER, SHIPPER_2, SCRIPT_CAPSULE].some((m) => l === `?? ${m}`)),
  );

  // The page's warning: a .gitignore negation beats .git/info/exclude and surfaces the machine files.
  fs.appendFileSync(path.join(murmur, ".gitignore"), "!/.nexus/transit/**/murmur.yaml\n");
  const negated = status(murmur);
  for (const m of MACHINE_MANIFESTS) assert.ok(negated.includes(`?? ${m}`), `${m} untracked under the negation\n${negated.join("\n")}`);
});
