// c4598692: two runtime-rust-sdlc cards that both add a changelog entry run Build at once and both merge. The real Route, Guard
// and Ship scripts run on the boards of rustSdlcGithub.ts, against its stand-in GitHub, with a `cargo` that does nothing.
// Nexus's own rebase before Build (S7) is in transitRun.rebaseOnStart.test.ts.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { parse as parseYaml } from "yaml";

import { openBoard } from "../src/transit/board/index.js";
import { createTickEngine } from "../src/transit/run/index.js";
import { parseTouchList } from "../src/transit/touches.js";
import { fakeLauncher } from "./support/fakeLauncher.js";
import { NO_REPORT_STORE } from "./support/reportStore.js";
import { bash, commit, git, passed, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

const LOG = "CHANGELOG.md";
const CONTRACT = "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n";
const MARKER = /^(<{7}|\|{7}|={7}|>{7})/m;

/** Pushes one commit that writes `files` to GitHub's main. */
function pushTrunk(w: World, files: Record<string, string | Buffer>): void {
  const other = fs.mkdtempSync(path.join(w.dir, "trunk-"));
  git(w.dir, ["clone", "-q", `file://${w.github.remote}`, other]);
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(other, file)), { recursive: true });
    fs.writeFileSync(path.join(other, file), text);
  }
  git(other, ["add", "-A"]);
  git(other, ["commit", "-q", "-m", "trunk"]);
  git(other, ["push", "-q", "origin", "main"]);
}

const onTrunk = (w: World, file: string): string => git(w.github.remote, ["show", `main:${file}`]);
const inClone = (w: World, file = LOG): string => fs.readFileSync(path.join(w.clone, file), "utf8");
const times = (text: string, part: string): number => text.split(part).length - 1;

/** Moves the clone onto GitHub's main before the card has touched the changelog. */
function startFrom(w: World, files: Record<string, string | Buffer>): void {
  pushTrunk(w, files);
  git(w.clone, ["fetch", "-q", `file://${w.github.remote}`, "+main:refs/remotes/origin/main"]);
  git(w.clone, ["rebase", "-q", "origin/main"]);
}
/** rs_rebase onto GitHub's main as it is now. The clone fetches it with plain git, which takes a fraction of the stand-in's time. */
function rebase(w: World, options = ""): Promise<Ran> {
  git(w.clone, ["remote", "set-url", "origin", w.github.remote]);
  return w.lib(`rs_fetch_trunk && rs_rebase ${options}`);
}

let shared: { w: World; main: string; head: string } | undefined;
/** The one world of the tests that only rebase, set back to its start. They run one after another. */
function rebaseWorld(): World {
  if (shared === undefined) {
    const w = world("changelog-rebase");
    shared = { w, main: git(w.github.remote, ["rev-parse", "main"]), head: w.head() };
  }
  const { w, main, head } = shared;
  git(w.github.remote, ["update-ref", "refs/heads/main", main]);
  if (fs.existsSync(path.join(w.clone, ".git", "rebase-merge"))) git(w.clone, ["rebase", "--abort"]);
  git(w.clone, ["reset", "-q", "--hard", head]);
  fs.rmSync(path.join(w.clone, ".git", "info", "attributes"), { force: true });
  return w;
}

function setChangelogFiles(w: World, value: string): void {
  for (const conf of [path.join(w.board, "scripts", "board.conf"), path.join(w.clone, ".transit", "board.conf")]) {
    const text = fs.readFileSync(conf, "utf8");
    assert.match(text, /^RSDLC_CHANGELOG_FILES="CHANGELOG\.md"$/m);
    fs.writeFileSync(conf, text.replace(/^RSDLC_CHANGELOG_FILES=.*$/m, `RSDLC_CHANGELOG_FILES="${value}"`));
  }
}

/** What the Plan capsule leaves in a clone, and the `cargo` the scripts find. */
function planned(w: World, clone: string, touch: string | null): void {
  write(path.join(w.github.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
  write(path.join(clone, ".transit", "contract.md"), CONTRACT);
  write(path.join(clone, ".transit", "plan.md"), "Demo.\n\nSplit: no\nTrack: Review.standard\n");
  if (touch !== null) write(path.join(clone, ".transit", "touch.txt"), touch);
}

interface Card {
  clone: string;
  own: string;
  run(script: string, ...args: string[]): Promise<Ran>;
  check(): Promise<Ran>;
}

/** Cards 1 and 2 of one world, each in its own clone with one commit to a file of its own. */
function twoCards(w: World): [Card, Card] {
  const second = path.join(w.dir, "proj-clones", "c2");
  fs.cpSync(w.clone, second, { recursive: true });
  git(second, ["branch", "-m", "transit/c2"]);
  git(second, ["mv", "src/mine.txt", "src/yours.txt"]);
  git(second, ["commit", "-q", "--amend", "-m", "change src/yours.txt"]);
  write(w.seal("c2.manifest"), "");
  const card = (n: number, clone: string, own: string): Card => {
    const env = { ...w.env, workspace: clone, card_id: `c${n}`, number: String(n), title: `Card ${n}` };
    return {
      clone,
      own,
      run: (script, ...args) => bash([path.join(clone, ".transit", script), ...args], clone, { ...env, RSDLC_BOARD: w.board }),
      check: () => bash([path.join(w.board, "scripts", "ship.sh"), "check"], w.project, env),
    };
  };
  return [card(1, w.clone, "src/mine.txt"), card(2, second, "src/yours.txt")];
}

/** Each card's declared files after Route, read as `nexus transit touches --file` reads them. */
async function routed(w: World, cards: Card[], shared: string[]): Promise<string[][]> {
  const out: string[][] = [];
  for (const c of cards) {
    planned(w, c.clone, [LOG, c.own, ...shared, ""].join("\n"));
    const r = await c.run("route.sh");
    assert.equal(r.code, 0, r.err);
    const list = parseTouchList(fs.readFileSync(path.join(c.clone, ".transit", "touch.txt"), "utf8"));
    assert.ok(list.ok);
    out.push(list.entries);
  }
  return out;
}

/** A board with the installed preset's touch lock, and one card at Route for each declaration. */
async function tickFromRoute(w: World, declared: string[][]) {
  const installed = parseYaml(fs.readFileSync(path.join(w.board, "preset.yaml"), "utf8")) as { touch_lock: { from: string; until?: string } };
  const project = makeRunProject({
    stages: [{ name: "Route" }, { name: "Build" }, { name: "Observe", script: true }, { name: "Done", roster: null }],
    touchLock: installed.touch_lock,
  });
  const board = await openBoard({ projectDir: project.dir });
  try {
    const ids = (await seedCards(board, declared.map((_, i) => ({ title: `Card ${i + 1}`, stage: "Route" })))).map((c) => c.cardId);
    await board.write((tx) => declared.forEach((paths, i) => void tx.setCardTouches(ids[i]!, paths)));
    const launcher = fakeLauncher();
    const engine = await createTickEngine({ board, preset: await loadTestPreset(project.presetFile), projectDir: project.dir, launcher, reports: NO_REPORT_STORE, daemonId: dmn(1) });
    await engine.tick(); // both run Route
    launcher.endAll({ exitCode: 0 });
    const { entries } = await engine.tick(); // both are promoted, as far as the lock lets them
    const stages = await Promise.all(ids.map(async (id) => (await board.getCard(id)).stage));
    return { stages, running: launcher.running().length, waits: entries.filter((e) => e.kind === "waiting") };
  } finally {
    await board.close();
    for (const dir of [project.dir, project.workspaceRoot]) fs.rmSync(dir, { recursive: true, force: true });
  }
}

const OLD = "# Changelog\n\n## Unreleased\n\n- Old entry.\n";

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
];

describe("runtime-rust-sdlc changelogs", { concurrency: 8 }, () => {
test("S1: two cards that both add a changelog entry run Build at once, and both merge with both entries on the trunk", async () => {
  const w = world("changelog-s1");
  startFrom(w, { [LOG]: OLD });
  const cards = twoCards(w);
  const declared = await routed(w, cards, []);
  assert.deepEqual(declared, [["src/mine.txt"], ["src/yours.txt"]]);
  const b = await tickFromRoute(w, declared);
  assert.deepEqual(b.stages, ["Build", "Build"]);
  assert.equal(b.running, 2);
  assert.deepEqual(b.waits, []);

  for (const [i, c] of cards.entries()) {
    commit(c.clone, LOG, OLD.replace("- Old", `- Entry of card ${i + 1}.\n- Old`), `feat(c${i + 1}): entry`);
    const r = await c.run("ship.sh");
    assert.equal(r.code, 0, r.err);
  }
  w.github.update(passed);
  for (const c of cards) {
    const r = await c.check();
    assert.equal(r.code, 1, r.err);   // merged; the next check sees it
  }
  for (const c of cards) {
    const r = await c.check();
    assert.equal(r.code, 0, r.err);
  }
  assert.deepEqual(w.github.state().prs.map((p) => p.merged), [true, true]);
  assert.equal(`${onTrunk(w, LOG)}\n`, "# Changelog\n\n## Unreleased\n\n- Entry of card 1.\n- Entry of card 2.\n- Old entry.\n");
  // Only the second card met a changelog that had moved, and it was proved again before its merge.
  assert.equal(fs.readFileSync(path.join(w.dir, "proofs.log"), "utf8"), "gate.sh\nregress.sh\n");
  w.clean();
});

test("S2: two cards that share another file still wait for each other, on that file only", async () => {
  const w = world("changelog-s2");
  startFrom(w, { [LOG]: OLD });
  const declared = await routed(w, twoCards(w), ["src/shared.rs"]);
  const b = await tickFromRoute(w, declared);
  assert.deepEqual(b.stages, ["Build", "Route"]);
  assert.equal(b.running, 1);
  assert.ok(b.waits.length > 0);
  for (const e of b.waits) {
    assert.ok(e.kind === "waiting");
    assert.equal(e.rule, "touch-lock");
    assert.deepEqual(e.wait.paths, ["src/shared.rs"]);
  }
});

const ROUTE: [name: string, files: string, before: string | null, after: string | null, calls: number, absent: boolean][] = [
  ["the name in any folder", "CHANGELOG.md", "src/a.rs\n ./CHANGELOG.md\ncrates/x/CHANGELOG.md\ndocs\nsrc/b.rs", "src/a.rs\ndocs\nsrc/b.rs\n", 1, false],
  ["nothing but the changelog", "CHANGELOG.md", "CHANGELOG.md\n", "", 1, false],
  ["no file", "CHANGELOG.md", null, null, 0, true],
  ["a path is one file", "docs/NEWS.md", "CHANGELOG.md\ndocs/NEWS.md\nNEWS.md\n", "CHANGELOG.md\nNEWS.md\n", 1, false],
  ["none", "none", "CHANGELOG.md\nsrc/a.rs\n", "CHANGELOG.md\nsrc/a.rs\n", 0, false],
  ["a comment is no path", "CHANGELOG.md", "# not docs/CHANGELOG.md\nsrc/a.rs\n", "# not docs/CHANGELOG.md\nsrc/a.rs\n", 0, false],
];
for (const [i, [name, files, before, after, calls, absent]] of ROUTE.entries()) {
  test(`S3: Route takes changelogs out of the declared files: ${name}`, async () => {
    const w = world(`changelog-s3-${i}`);
    setChangelogFiles(w, files);
    planned(w, w.clone, before);
    const r = await bash([path.join(w.clone, ".transit", "route.sh")], w.clone, { ...w.env, RSDLC_BOARD: w.board });
    assert.equal(r.code, 0, r.err);
    const file = path.join(w.clone, ".transit", "touch.txt");
    assert.equal(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null, after);
    const asked = fs.readFileSync(path.join(w.dir, "nexus.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
    const touches = asked.filter((a) => a[1] === "touches");
    assert.equal(touches.length, calls);
    for (const a of touches) assert.deepEqual(a, ["transit", "touches", "1", "--file", file, "--project", w.project]);
    const notes = w.notes().join("\n");
    assert.equal(/Plan wrote no \.transit\/touch\.txt/.test(notes), absent, notes);
    assert.doesNotMatch(notes, /could not take|CHANGELOG/);
  });
}

test("S5: a changelog line that trunk and the card both reworded is a conflict a person gets, with the clone as it was", async () => {
  const w = world("changelog-s5");
  startFrom(w, { [LOG]: OLD });
  commit(w.clone, LOG, OLD.replace("Old entry", "Old entry, as the card has it"));
  assert.equal((await w.ship()).code, 0);
  pushTrunk(w, { [LOG]: OLD.replace("Old entry", "Old entry, as trunk has it") });
  const before = w.head();
  const r = await w.check();
  assert.deepEqual([r.code, r.err], [2, "pull request #1 conflicts with main\n"]);
  assert.equal(w.head(), before);
  assert.equal(git(w.clone, ["status", "--porcelain"]), "");
  assert.match(w.notes().at(-1)!, /nexus transit restart 1 Plan/);
  assert.equal(fs.existsSync(path.join(w.dir, "proofs.log")), false);
});

test("S6: Guard keeps both entries, the card's in its final wording, while a conflict in another file goes back to Build", async () => {
  const w = world("changelog-s6");
  startFrom(w, { [LOG]: OLD });
  planned(w, w.clone, null);
  write(path.join(w.clone, ".transit", "regress.sh"), "#!/bin/bash\nexit 0\n");
  write(path.join(w.clone, LOG), OLD.replace("- Old", "- Card, first wording.\n- Old"));
  write(path.join(w.clone, "src/shared.txt"), "card\n");
  git(w.clone, ["add", "-A"]);
  git(w.clone, ["commit", "-q", "-m", "card"]);
  commit(w.clone, LOG, OLD.replace("- Old", "- Card, final wording.\n- Old"), "reword");
  pushTrunk(w, { [LOG]: OLD.replace("- Old", "- Trunk.\n- Old"), "src/shared.txt": "trunk\n" });

  const r = await bash([path.join(w.clone, ".transit", "guard.sh")], w.clone, { ...w.env, RSDLC_BOARD: w.board });
  assert.equal(r.code, 99, r.err);
  const note = w.notes().at(-1)!;
  assert.match(note, /in: src\/shared\.txt\. /);
  assert.doesNotMatch(note, /CHANGELOG/);
  const shared = git(w.clone, ["show", "HEAD:src/shared.txt"]);
  assert.match(shared, /^<{7} [\s\S]*^trunk$[\s\S]*^={7}$[\s\S]*^card$[\s\S]*^>{7} /m);
  const log = `${git(w.clone, ["show", `HEAD:${LOG}`])}\n`;
  assert.equal(log, OLD.replace("- Old", "- Trunk.\n- Card, final wording.\n- Old"));
  assert.equal(times(log, "first wording"), 0);
  assert.equal(git(w.clone, ["status", "--porcelain"]), "");
  assert.equal(inClone(w, ".git/info/attributes"), "# changelogs: begin\nCHANGELOG.md merge=union\n# changelogs: end\n");
});

// One after another, beside the tests above: they share a world.
describe("the rebase alone", { concurrency: 1 }, () => {
for (const s of SHAPES) {
  test(`S4: both sides' entries stand under their own headings: ${s.name}`, async () => {
    const w = rebaseWorld();
    if (s.base !== null) startFrom(w, { [LOG]: s.base });
    s.card.forEach((text, n) => commit(w.clone, LOG, text, `card ${n}`));
    pushTrunk(w, { [LOG]: s.trunk });
    const r = await rebase(w);
    assert.equal(r.code, 0, r.err);
    assert.equal(inClone(w), s.want);
    assert.equal(git(w.clone, ["show", `HEAD:${LOG}`]), s.want.trimEnd());
    assert.equal(git(w.clone, ["status", "--porcelain"]), "");
    assert.doesNotMatch(inClone(w), MARKER);
    git(w.clone, ["merge-base", "--is-ancestor", "origin/main", "HEAD"]);
    assert.equal(inClone(w, "src/mine.txt"), "mine\n");
  });
}

test("S5: an entry added where the other side removed one, a renamed changelog and one that is not text are conflicts too", async () => {
  const removed = rebaseWorld();
  startFrom(removed, { [LOG]: OLD });
  commit(removed.clone, LOG, OLD.replace("- Old", "- Card.\n- Old"));
  pushTrunk(removed, { [LOG]: OLD.replace("- Old entry.\n", "") });
  assert.equal((await rebase(removed)).code, 1);

  const renamed = rebaseWorld();
  startFrom(renamed, { [LOG]: OLD });
  fs.mkdirSync(path.join(renamed.clone, "docs"));
  git(renamed.clone, ["mv", LOG, "docs/CHANGELOG.md"]);
  commit(renamed.clone, "docs/CHANGELOG.md", OLD.replace("Old entry", "Old entry, as the card has it"));
  pushTrunk(renamed, { [LOG]: OLD.replace("Old entry", "Old entry, as trunk has it") });
  assert.equal((await rebase(renamed)).code, 1);

  const binary = rebaseWorld();
  startFrom(binary, { [LOG]: Buffer.from("a\0\n") });
  commit(binary.clone, LOG, "a\0\ncard\n");
  pushTrunk(binary, { [LOG]: Buffer.from("a\0\ntrunk\n") });
  assert.equal((await rebase(binary)).code, 1);
});

test("S3: the attributes step gives the same file each time and keeps the lines it did not write", async () => {
  const w = rebaseWorld();
  const file = path.join(w.clone, ".git", "info", "attributes");
  write(file, "*.lock -diff");   // no newline at the end
  const want = "*.lock -diff\n# changelogs: begin\nCHANGES.md merge=union\ndocs/NEWS.md merge=union\n# changelogs: end\n";
  for (let i = 0; i < 2; i++) {
    const r = await w.lib("rs_changelog_attributes CHANGES.md docs/NEWS.md");
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(file, "utf8"), want);
  }
});

test("S4: uncommitted work comes through Route's rebase uncommitted, and a card with no commits stays on trunk's own tip", async () => {
  const w = rebaseWorld();
  startFrom(w, { [LOG]: OLD });
  commit(w.clone, LOG, OLD.replace("- Old", "- First.\n- Old"));
  commit(w.clone, LOG, OLD.replace("- Old", "- Final.\n- Old"));
  write(path.join(w.clone, "src/staged.txt"), "staged\n");
  git(w.clone, ["add", "src/staged.txt"]);
  write(path.join(w.clone, "src/mine.txt"), "edited\n");
  pushTrunk(w, { [LOG]: OLD.replace("- Old", "- Trunk.\n- Old") });
  const r = await rebase(w, "--autostash");
  assert.equal(r.code, 0, r.err);
  assert.equal(inClone(w), OLD.replace("- Old", "- Trunk.\n- Final.\n- Old"));
  assert.deepEqual(git(w.clone, ["diff", "--name-only", "HEAD"]).split("\n").sort(), ["src/mine.txt", "src/staged.txt"]);
  assert.equal(inClone(w, "src/mine.txt"), "edited\n");

  git(w.clone, ["reset", "-q", "--hard", "origin/main"]);
  const tip = w.head();
  assert.equal((await w.lib("rs_changelog_keep")).code, 0);
  assert.equal(w.head(), tip);
});
});
});
