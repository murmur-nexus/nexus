// c4598692: two preset-runtime-rust-sdlc cards that both add a changelog entry run Build at once and both merge. The real Route, Guard
// and Ship scripts run on the boards of rustSdlcGithub.ts, against its stand-in GitHub, with a `cargo` that does nothing.
// The rebase alone is in transitPresets.rustSdlc.changelogRebase.test.ts, and Nexus's own before Build (S7) in
// transitRun.rebaseOnStart.test.ts.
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
import { inClone, LOG, OLD, pushTrunk, startFrom } from "./support/rustSdlcChangelog.js";
import { bash, commit, git, installOnly, passed, world, write, type Ran, type World } from "./support/rustSdlcGithub.js";
import { dmn, loadTestPreset, makeRunProject, seedCards } from "./support/transitRun.js";

installOnly("true");   // every world here merges on its own

const CONTRACT = "| C1 | new | --demo prints demo | scenario: run tally --demo | stdout is demo |\n";

const onTrunk = (w: World, file: string): string => git(w.github.remote, ["show", `main:${file}`]);
const times = (text: string, part: string): number => text.split(part).length - 1;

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

describe("preset-runtime-rust-sdlc changelogs", { concurrency: 8 }, () => {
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
});
