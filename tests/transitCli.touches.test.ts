// `nexus transit touches`: usage errors, refusals, replace, --file, --clear and
// unchanged, the two notes, a card with a card file, the history and diff
// lines, and a person's mv held by the touch lock until the declaration is
// cleared.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { cardJson } from "../src/transit/json.js";
import { cid, writeCardFile } from "./support/cardFiles.js";
import { cli } from "./support/intervene.js";
import { doltLog } from "./support/transitBoard.js";
import { makeRunProject, type RunProjectSpec } from "./support/transitRun.js";

function project(touchLock: RunProjectSpec["touchLock"] | null = { from: "Build", until: "Done" }) {
  return makeRunProject({
    workspace: "none",
    ...(touchLock === null ? {} : { touchLock }),
    stages: [
      { name: "Backlog", roster: null },
      { name: "Build", script: true },
      { name: "Review", script: true },
      { name: "Done", roster: null },
    ],
  });
}

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

async function cardOf(dir: string, n: number) {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return (await board.findCard({ number: n }))!;
  } finally {
    await board.close();
  }
}

async function commitCount(dir: string): Promise<number> {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return doltLog(board.paths.contentFile).length;
  } finally {
    await board.close();
  }
}

async function added(dir: string, ...titles: string[]): Promise<void> {
  for (const title of titles) {
    const r = await cli(dir, ["add", title]);
    assert.equal(r.code, 0, r.err);
  }
}

test("usage errors write nothing", async () => {
  const p = project();
  await added(p.dir, "One");
  const before = await commitCount(p.dir);
  const cases: [string[], RegExp][] = [
    [["touches"], /name a <card>/],
    [["touches", "1"], /give the card's paths, --file <path> or --clear/],
    [["touches", "1", "--clear", "src"], /--clear takes exactly one <card> and no paths; got 1 more argument/],
    [["touches", "1", "--clear", "--file", "t.txt"], /--clear and --file cannot be given together/],
    [["touches", "1", "src", "--file", "t.txt"], /--file takes exactly one <card> and no paths/],
    [["touches", "1", "2", "--file", "t.txt"], /--file takes exactly one <card>/],
    [["touches", "1", "3", "--clear"], /--clear takes exactly one <card>/],
    [["touches", "one", "src"], /"one" is not a crd_ id, a card number or a legacy id/],
    [["touches", "1", "src", "--reason", " "], /--reason needs text/],
    [["touches", "1", "src", "--bogus"], /bogus/],
  ];
  for (const [argv, message] of cases) {
    const r = await cli(p.dir, argv);
    assert.equal(r.code, 2, `${argv.join(" ")}: ${r.err}`);
    assert.match(r.err, message, argv.join(" "));
    assert.ok(r.err.includes(TRANSIT_USAGE_HINT), argv.join(" "));
  }
  assert.equal(await commitCount(p.dir), before);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, []);
});

test("refusals: an invalid entry, an unknown card, an archived card, an unreadable or invalid file", async () => {
  const p = project();
  await added(p.dir, "One", "Two");
  const before = await commitCount(p.dir);
  const glob = await cli(p.dir, ["touches", "1", "src/a.rs", "src/*.rs"]);
  assert.equal(glob.code, 1);
  assert.equal(glob.err, 'nexus transit touches: "src/*.rs": globs are not supported; name a file, or a directory that covers everything under it; nothing was written\n');
  const abs = await cli(p.dir, ["touches", "1", "/etc"]);
  assert.equal(abs.code, 1);
  assert.match(abs.err, /^nexus transit touches: "\/etc": it is absolute/);
  const unknown = await cli(p.dir, ["touches", "9", "src"]);
  assert.equal(unknown.code, 1);
  assert.equal(unknown.err, "nexus transit touches: no card 9 on the board\n");

  const file = path.join(p.dir, "touch.txt");
  fs.writeFileSync(file, "src/a.rs\n# ok\n../up\n");
  const bad = await cli(p.dir, ["touches", "1", "--file", "touch.txt"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, new RegExp(`^nexus transit touches: ${file.replace(/[.]/g, "\\.")} line 3 "\\.\\./up": it has a "\\." or "\\.\\." segment`));
  const missing = await cli(p.dir, ["touches", "1", "--file", "nope.txt"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /nope\.txt cannot be read/);
  assert.equal(await commitCount(p.dir), before, "no refusal writes");

  const archived = await cli(p.dir, ["archive", "2", "--yes"]);
  assert.equal(archived.code, 0, archived.err);
  const onArchived = await cli(p.dir, ["touches", "2", "src"]);
  assert.equal(onArchived.code, 1);
  assert.equal(onArchived.err, "nexus transit touches: card 2 is archived\n");
});

test("replace, --file, --clear and unchanged; one commit per change and none for no change", async () => {
  const p = project();
  await added(p.dir, "One");
  const id = (await cardOf(p.dir, 1)).cardId;
  let commits = await commitCount(p.dir);

  const set = await cli(p.dir, ["touches", "1", "./src/b.rs", "src/a.rs", "src/a.rs/"]);
  assert.equal(set.code, 0, set.err);
  assert.deepEqual(lines(set.out), [`updated   card 1  ${id}  (touches)`, "touches  src/a.rs, src/b.rs"]);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, ["src/a.rs", "src/b.rs"]);
  assert.equal(await commitCount(p.dir), ++commits);

  const same = await cli(p.dir, ["touches", "1", "src/b.rs", "src/a.rs"]);
  assert.equal(same.code, 0, same.err);
  assert.deepEqual(lines(same.out), [`unchanged card 1  ${id}`, "touches  src/a.rs, src/b.rs"]);
  assert.equal(await commitCount(p.dir), commits, "unchanged commits nothing");

  const replaced = await cli(p.dir, ["touches", id, "docs"]);
  assert.equal(replaced.code, 0, replaced.err);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, ["docs"], "positional paths replace the whole declaration");
  assert.equal(await commitCount(p.dir), ++commits);

  fs.mkdirSync(path.join(p.dir, "sub"));
  fs.writeFileSync(path.join(p.dir, "sub", "touch.txt"), "# planned\n\nsrc/cli.rs\n./src/lib.rs\n");
  const fromFile = await cli(path.join(p.dir, "sub"), ["touches", "1", "--file", "touch.txt", "--project", p.dir]);
  assert.equal(fromFile.code, 0, fromFile.err);
  assert.equal(lines(fromFile.out)[1], "touches  src/cli.rs, src/lib.rs");

  const cleared = await cli(p.dir, ["touches", "1", "--clear", "--reason", "scope changed"]);
  assert.equal(cleared.code, 0, cleared.err);
  assert.deepEqual(lines(cleared.out), [`updated   card 1  ${id}  (touches)`, "touches  none"]);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, []);
  const board = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    const [last] = doltLog(board.paths.contentFile);
    assert.match(last!.message, /^touches \(.* via nexus transit touches\): card 1 touches cleared\n\nReason: scope changed$/);
    assert.deepEqual(cardJson(await board.getCard(id)).touches, []);
  } finally {
    await board.close();
  }
});

test("history names the change", async () => {
  const p = project();
  await added(p.dir, "One");
  assert.equal((await cli(p.dir, ["touches", "1", "src/a.rs", "src/c.rs"])).code, 0);
  const history = await cli(p.dir, ["history", "1"]);
  assert.equal(history.code, 0, history.err);
  assert.match(history.out, /touches \(.* via nexus transit touches\): card 1 touches set to src\/a\.rs, src\/c\.rs/);
});

test("note: a preset without touch_lock holds nothing back", async () => {
  const p = project(null);
  await added(p.dir, "One");
  const r = await cli(p.dir, ["touches", "1", "src"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(lines(r.out)[2], "note: the preset has no touch_lock, so this declaration holds nothing back");
  // A preset that cannot be read drops the notes and never refuses the write.
  fs.writeFileSync(p.presetFile, "version: 2\nstages: nope\n");
  const unread = await cli(p.dir, ["touches", "1", "src/x"]);
  assert.equal(unread.code, 0, unread.err);
  assert.equal(lines(unread.out).length, 2);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, ["src/x"]);
});

test("note: other cards already inside the span hold overlapping paths", async () => {
  const p = project();
  await added(p.dir, "One", "Two", "Three");
  for (const n of ["1", "2", "3"]) assert.equal((await cli(p.dir, ["mv", n, "Build", "--yes"])).code, 0);
  assert.equal((await cli(p.dir, ["touches", "1", "src/a.rs"])).code, 0);
  assert.equal((await cli(p.dir, ["touches", "2", "src"])).code, 0);
  const r = await cli(p.dir, ["touches", "3", "src/a.rs/x.rs"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(lines(r.out)[2], "note: #1, #2 also hold the touch lock on overlapping paths; cards already past Build do not wait for each other");
  // Outside the span, no note.
  await added(p.dir, "Four");
  const outside = await cli(p.dir, ["touches", "4", "src"]);
  assert.equal(lines(outside.out).length, 2, outside.out);
});

test("a card with a card file is allowed, and an import keeps the declaration and the unknown key", async () => {
  const p = project();
  const file = writeCardFile(cardsDir(p.dir), cid(1), `id = "${cid(1)}"\ntitle = "Filed"\ntouches = ["from/file"]\n`);
  assert.equal((await cli(p.dir, ["import"])).code, 0);
  assert.deepEqual((await cardOf(p.dir, 1)).touches, [], "import does not read touches");
  const r = await cli(p.dir, ["touches", "1", "src/a.rs"]);
  assert.equal(r.code, 0, r.err);
  fs.writeFileSync(file, `id = "${cid(1)}"\ntitle = "Filed again"\ntouches = ["from/file"]\n`);
  const reimport = await cli(p.dir, ["import"]);
  assert.equal(reimport.code, 0, reimport.err);
  const card = await cardOf(p.dir, 1);
  assert.equal(card.title, "Filed again");
  assert.deepEqual(card.touches, ["src/a.rs"], "re-import does not wipe the declaration");
  const board = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    assert.match((await board.getUnknownKeys(card.cardId)) ?? "", /touches/, "a touches key in a card file stays an unknown key");
  } finally {
    await board.close();
  }
});

test("mv is refused by the touch lock, then allowed once the declaration is cleared; the declaration survives a backward move", async () => {
  const p = project();
  await added(p.dir, "One", "Two");
  assert.equal((await cli(p.dir, ["touches", "1", "src/a.rs"])).code, 0);
  assert.equal((await cli(p.dir, ["mv", "1", "Review", "--yes"])).code, 0);
  assert.equal((await cli(p.dir, ["touches", "2", "./src/a.rs", "src/c.rs"])).code, 0);
  const refused = await cli(p.dir, ["mv", "2", "Build", "--yes"]);
  assert.equal(refused.code, 1);
  assert.match(
    refused.err,
    /card 2 cannot enter Build: touch-lock: the card's paths overlap 1 card holding the touch lock \(Build to Done\): "src\/a\.rs"; held by #1 "One" \(Review\); released when each reaches Done or a terminal stage, is archived, or moves back before Build/,
  );
  assert.equal((await cardOf(p.dir, 2)).stage, "Backlog");
  const show = await cli(p.dir, ["show", "1"]);
  assert.ok(lines(show.out).includes("touches  src/a.rs · holds the touch lock"), show.out);
  const showJson = await cli(p.dir, ["ls", "--json"]);
  assert.match(showJson.out, /"touches":\["src\/a\.rs"\]/);

  assert.equal((await cli(p.dir, ["touches", "2", "--clear"])).code, 0);
  const moved = await cli(p.dir, ["mv", "2", "Build", "--yes"]);
  assert.equal(moved.code, 0, moved.err);
  assert.equal((await cardOf(p.dir, 2)).stage, "Build");

  // A backward move does not clear a declaration.
  assert.equal((await cli(p.dir, ["mv", "1", "Backlog", "--yes"])).code, 0, "back before from");
  assert.deepEqual((await cardOf(p.dir, 1)).touches, ["src/a.rs"]);
  const showBack = await cli(p.dir, ["show", "1"]);
  assert.ok(lines(showBack.out).includes("touches  src/a.rs"), showBack.out);
});
