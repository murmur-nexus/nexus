// c4598692: rs_merge_trunk of preset-runtime-rust-sdlc's lib.sh, run alone on a card's clone: a changelog both sides added to holds every
// entry under its own heading, and any other change to it conflicts. transitPresets.rustSdlc.changelog.test.ts runs the scripts
// that call it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { commit, git, GIT_ENV, inClone, LOG, OLD, pushTrunk, startFrom, type Repos } from "./support/rustSdlcChangelog.js";

const MARKER = /^(<{7}|\|{7}|={7}|>{7})/m;
const SCRIPTS = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc", "scripts");
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-rsdlc-changelog-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

interface Ran {
  code: number | null;
  err: string;
}
interface Clone extends Repos {
  /** Runs `body` in the clone with the package's lib.sh sourced, as Route, Sync and Guard source it. */
  lib(body: string): Promise<Ran>;
  head(): string;
}

/**
 * A bare origin and the card's clone one commit ahead of it, with the package's lib.sh and the file
 * it sources in .transit/. There is no board.conf, which lib.sh then does without: the one setting rs_merge_trunk reads comes from
 * the environment. transitPresets.rustSdlc.test.ts checks the line the install writes for it.
 */
function repos(): Clone {
  const dir = path.join(TMP, "repos");
  const seed = path.join(dir, "seed");
  fs.mkdirSync(seed, { recursive: true });
  git(seed, ["init", "-q", "-b", "main"]);
  commit(seed, "README.md", "tally\n");
  commit(seed, "src/shared.txt", "one\n");
  const remote = path.join(dir, "remote.git");
  git(dir, ["clone", "-q", "--bare", seed, remote]);
  const clone = path.join(dir, "clone");
  git(dir, ["clone", "-q", remote, clone]);
  git(clone, ["checkout", "-q", "-b", "transit/c1"]);
  fs.appendFileSync(path.join(clone, ".git", "info", "exclude"), ".transit/\n");
  commit(clone, "src/mine.txt", "mine\n");
  fs.mkdirSync(path.join(clone, ".transit"));
  for (const f of ["lib.sh", "stack.sh"]) fs.copyFileSync(path.join(SCRIPTS, f), path.join(clone, ".transit", f));
  const env: NodeJS.ProcessEnv = { ...GIT_ENV, RSDLC_CHANGELOG_FILES: LOG };
  for (const k of ["RSDLC_BOARD", "RSDLC_TRUNK"]) delete env[k];
  return {
    dir,
    clone,
    origin: remote,
    lib: (body) =>
      new Promise((resolve) => {
        execFile("bash", ["-c", `. .transit/lib.sh; ${body}`], { cwd: clone, env, encoding: "utf8" }, (err, _out, stderr) =>
          resolve({ code: err ? (typeof err.code === "number" ? err.code : null) : 0, err: stderr }),
        );
      }),
    head: () => git(clone, ["rev-parse", "HEAD"]),
  };
}

/** rs_merge_trunk of origin's main as it is now. */
const merge = (w: Clone, options = ""): Promise<Ran> => w.lib(`rs_fetch_trunk && rs_merge_trunk ${options}`);

let shared: { w: Clone; main: string; head: string } | undefined;
/** The one clone of these tests, set back to its start. They run one after another. */
function mergeWorld(): Clone {
  if (shared === undefined) {
    const w = repos();
    shared = { w, main: git(w.origin, ["rev-parse", "main"]), head: w.head() };
  }
  const { w, main, head } = shared;
  git(w.origin, ["update-ref", "refs/heads/main", main]);
  if (fs.existsSync(path.join(w.clone, ".git", "MERGE_HEAD"))) git(w.clone, ["merge", "--abort"]);
  git(w.clone, ["reset", "-q", "--hard", head]);
  fs.rmSync(path.join(w.clone, ".git", "info", "attributes"), { force: true });
  return w;
}

/** `base` is the file both start from, null for none; `card` is one commit per text. */
const SHAPES: { name: string; base: string | null; trunk: string; card: string[]; want: string }[] = [
  {
    name: "an entry each at the same place",
    base: OLD,
    trunk: OLD.replace("- Old", "- Trunk.\n- Old"),
    card: [OLD.replace("- Old", "- Card.\n- Old")],
    want: OLD.replace("- Old", "- Trunk.\n- Card.\n- Old"),
  },
  {
    name: "an entry the card reworded later",
    base: OLD,
    trunk: OLD.replace("- Old", "- Trunk.\n- Old"),
    card: [OLD.replace("- Old", "- Card, first wording.\n- Old"), OLD.replace("- Old", "- Card, final wording.\n- Old")],
    want: OLD.replace("- Old", "- Trunk.\n- Card, final wording.\n- Old"),
  },
  {
    name: "two version sections that share lines",
    base: "# Changelog\n\n## 0.1.0\n\n- Old.\n",
    trunk: "# Changelog\n\n## 0.3.0\n\nWhat changed:\n\n### Added\n\n- Trunk adds.\n\n### Fixed\n\n- Trunk fixes.\n\n## 0.1.0\n\n- Old.\n",
    card: ["# Changelog\n\n## 0.2.0\n\nWhat changed:\n\n### Added\n\n- Card adds.\n\n### Fixed\n\n- Card fixes.\n\n## 0.1.0\n\n- Old.\n"],
    want:
      "# Changelog\n\n## 0.3.0\n\nWhat changed:\n\n### Added\n\n- Trunk adds.\n\n### Fixed\n\n- Trunk fixes.\n\n" +
      "## 0.2.0\n\nWhat changed:\n\n### Added\n\n- Card adds.\n\n### Fixed\n\n- Card fixes.\n\n## 0.1.0\n\n- Old.\n",
  },
  {
    name: "the same new headings",
    base: "# Changelog\n\n## 0.1.0\n\n- Old.\n",
    trunk: "# Changelog\n\n## Unreleased\n\n### Fixed\n\n- Trunk.\n\n## 0.1.0\n\n- Old.\n",
    card: ["# Changelog\n\n## Unreleased\n\n### Fixed\n\n- Card.\n\n## 0.1.0\n\n- Old.\n"],
    want: "# Changelog\n\n## Unreleased\n\n### Fixed\n\n- Trunk.\n- Card.\n\n## 0.1.0\n\n- Old.\n",
  },
  {
    name: "the same two new headings",
    base: "# Changelog\n\n## 0.1.0\n\n- Old.\n",
    trunk: "# Changelog\n\n## Unreleased\n\n### Added\n\n- Trunk adds.\n\n### Fixed\n\n- Trunk fixes.\n\n## 0.1.0\n\n- Old.\n",
    card: ["# Changelog\n\n## Unreleased\n\n### Added\n\n- Card adds.\n\n### Fixed\n\n- Card fixes.\n\n## 0.1.0\n\n- Old.\n"],
    want:
      "# Changelog\n\n## Unreleased\n\n### Added\n\n- Trunk adds.\n- Card adds.\n\n### Fixed\n\n- Trunk fixes.\n\n### Fixed\n\n- Card fixes.\n\n## 0.1.0\n\n- Old.\n",
  },
  {
    name: "an entry the card removed again",
    base: OLD,
    trunk: OLD.replace("- Old", "- Trunk.\n- Old"),
    card: [OLD.replace("- Old", "- Card.\n- Old"), OLD],
    want: OLD.replace("- Old", "- Trunk.\n- Old"),
  },
  {
    name: "the first changelog of the project",
    base: null,
    trunk: "# Changelog\n\n- Trunk.\n",
    card: ["# Changelog\n\n- Card.\n"],
    want: "# Changelog\n\n- Trunk.\n- Card.\n",
  },
  {
    name: "a release cut on the trunk, while both also open a section under the version in work",
    base: "# Changelog\n\n## Unreleased\n\n## 0.1.0\n\n- Old.\n",
    trunk: "# Changelog\n\n## Unreleased\n\n### Security\n\n- Trunk, in work.\n\n## 0.3.0\n\n- Trunk, released.\n\n## 0.1.0\n\n- Old.\n",
    card: ["# Changelog\n\n## Unreleased\n\n### Fixed\n\n- Card, in work.\n\n## 0.2.0\n\n- Card, released.\n\n## 0.1.0\n\n- Old.\n"],
    want:
      "# Changelog\n\n## Unreleased\n\n### Security\n\n- Trunk, in work.\n\n### Fixed\n\n- Card, in work.\n\n" +
      "## 0.3.0\n\n- Trunk, released.\n\n## 0.2.0\n\n- Card, released.\n\n## 0.1.0\n\n- Old.\n",
  },
  {
    name: "paragraphs, and a # line in a code block",
    base: "# Changelog\n\nOld paragraph.\n",
    trunk: "# Changelog\n\nTrunk paragraph:\n\n```sh\n# a comment, not a heading\ntally --new\n```\n\nOld paragraph.\n",
    card: ["# Changelog\n\nCard paragraph.\n\nOld paragraph.\n"],
    want: "# Changelog\n\nTrunk paragraph:\n\n```sh\n# a comment, not a heading\ntally --new\n```\n\nCard paragraph.\n\nOld paragraph.\n",
  },
  {
    name: "version lines that are equal as numbers",
    base: "0.9\n- Old.\n",
    trunk: "1.1\n- Trunk.\n0.9\n- Old.\n",
    card: ["1.10\n- Card.\n0.9\n- Old.\n"],
    want: "1.1\n- Trunk.\n1.10\n- Card.\n0.9\n- Old.\n",
  },
  {
    name: "a file with CRLF line ends",
    base: "# Changelog\r\n\r\n- Old.\r\n",
    trunk: "# Changelog\r\n\r\n- Trunk.\r\n- Old.\r\n",
    card: ["# Changelog\r\n\r\n## 0.2.0\r\n\r\n- Card.\r\n\r\n- Old.\r\n"],
    want: "# Changelog\r\n\r\n- Trunk.\r\n\r\n## 0.2.0\r\n\r\n- Card.\r\n\r\n- Old.\r\n",
  },
];

for (const s of SHAPES) {
  test(`S4: both sides' entries stand under their own headings: ${s.name}`, async () => {
    const w = mergeWorld();
    if (s.base !== null) startFrom(w, { [LOG]: s.base });
    s.card.forEach((text, n) => commit(w.clone, LOG, text, `card ${n}`));
    pushTrunk(w, { [LOG]: s.trunk });
    const card = w.head();
    const r = await merge(w);
    assert.equal(r.code, 0, r.err);
    assert.equal(inClone(w), s.want);
    assert.equal(git(w.clone, ["show", `HEAD:${LOG}`]), s.want.trimEnd());
    assert.equal(git(w.clone, ["status", "--porcelain"]), "");
    assert.doesNotMatch(inClone(w), MARKER);
    git(w.clone, ["merge-base", "--is-ancestor", "origin/main", "HEAD"]);
    git(w.clone, ["merge-base", "--is-ancestor", card, "HEAD"]);   // merged, never replayed
    assert.equal(inClone(w, "src/mine.txt"), "mine\n");
  });
}

test("S5: an entry added where the other side removed one, a renamed changelog and one that is not text are conflicts too", async () => {
  const removed = mergeWorld();
  startFrom(removed, { [LOG]: OLD });
  commit(removed.clone, LOG, OLD.replace("- Old", "- Card.\n- Old"));
  pushTrunk(removed, { [LOG]: OLD.replace("- Old entry.\n", "") });
  assert.equal((await merge(removed)).code, 1);

  const renamed = mergeWorld();
  startFrom(renamed, { [LOG]: OLD });
  fs.mkdirSync(path.join(renamed.clone, "docs"));
  git(renamed.clone, ["mv", LOG, "docs/CHANGELOG.md"]);
  commit(renamed.clone, "docs/CHANGELOG.md", OLD.replace("Old entry", "Old entry, as the card has it"));
  pushTrunk(renamed, { [LOG]: OLD.replace("Old entry", "Old entry, as trunk has it") });
  assert.equal((await merge(renamed)).code, 1);

  const binary = mergeWorld();
  startFrom(binary, { [LOG]: Buffer.from("a\0\n") });
  commit(binary.clone, LOG, "a\0\ncard\n");
  pushTrunk(binary, { [LOG]: Buffer.from("a\0\ntrunk\n") });
  assert.equal((await merge(binary)).code, 1);
});

test("S3: the attributes step gives the same file each time and keeps the lines it did not write", async () => {
  const w = mergeWorld();
  const file = path.join(w.clone, ".git", "info", "attributes");
  fs.writeFileSync(file, "*.lock -diff");   // no newline at the end
  const always = "/.config/test-classes.tsv merge=union\n/tests/*/main.rs merge=union\n/crates/*/tests/*/main.rs merge=union\n";
  const want = `*.lock -diff\n# changelogs: begin\nCHANGES.md merge=union\ndocs/NEWS.md merge=union\n${always}# changelogs: end\n`;
  for (let i = 0; i < 2; i++) {
    const r = await w.lib("rs_changelog_attributes CHANGES.md docs/NEWS.md");
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(file, "utf8"), want);
  }
});

test("S4: uncommitted work comes through Route's merge uncommitted, and a card with no commits is fast-forwarded to trunk's own tip", async () => {
  const w = mergeWorld();
  startFrom(w, { [LOG]: OLD });
  commit(w.clone, LOG, OLD.replace("- Old", "- First.\n- Old"));
  commit(w.clone, LOG, OLD.replace("- Old", "- Final.\n- Old"));
  fs.writeFileSync(path.join(w.clone, "src/staged.txt"), "staged\n");
  git(w.clone, ["add", "src/staged.txt"]);
  fs.writeFileSync(path.join(w.clone, "src/mine.txt"), "edited\n");
  pushTrunk(w, { [LOG]: OLD.replace("- Old", "- Trunk.\n- Old") });
  const before = git(w.clone, ["rev-parse", "origin/main"]);
  const r = await merge(w, "--autostash");
  assert.equal(r.code, 0, r.err);
  assert.equal(inClone(w), OLD.replace("- Old", "- Trunk.\n- Final.\n- Old"));
  assert.deepEqual(git(w.clone, ["diff", "--name-only", "HEAD"]).split("\n").sort(), ["src/mine.txt", "src/staged.txt"]);
  assert.equal(inClone(w, "src/mine.txt"), "edited\n");

  git(w.clone, ["reset", "-q", "--hard", before]);
  assert.equal((await merge(w)).code, 0);
  assert.equal(w.head(), git(w.clone, ["rev-parse", "origin/main"]));
});
