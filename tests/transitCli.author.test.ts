// `nexus transit add|edit|dep` (b0e44943, S1–S6, S8, S9): cards created and
// changed without a card file, through the importer's checks, one commit each.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { interventionActor } from "../src/transit/actor.js";
import { cardsDir } from "../src/transit/cards/index.js";
import { TRANSIT_USAGE_HINT } from "../src/transit/usage.js";
import { cid, writeCardFile } from "./support/cardFiles.js";
import { cli, machineWith, patchPreset, plantClaim } from "./support/intervene.js";
import { doltLog, plantLease } from "./support/transitBoard.js";
import { makeRunProject } from "./support/transitRun.js";

const CARD_FIELDS = [
  { name: "doc", type: "file" },
  { name: "due", type: "date" },
  { name: "kind", type: "select", options: ["feat", "fix"] },
  { name: "link", type: "url" },
  { name: "notes", type: "text" },
  { name: "size", type: "number" },
];

function project() {
  const p = makeRunProject({ stages: [{ name: "Backlog", roster: null }, { name: "Work", roster: null }], workspace: "none" });
  patchPreset(p.presetFile, (_stages, preset) => {
    preset.card_fields = CARD_FIELDS;
  });
  return p;
}

async function commits(dir: string) {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return doltLog(board.paths.contentFile);
  } finally {
    await board.close();
  }
}

async function cardOf(dir: string, n: number) {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    return (await board.findCard({ number: n }))!;
  } finally {
    await board.close();
  }
}

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

test("S1: add with every field, epic, stage and a dependency, then show reads it all back", async () => {
  const p = project();
  const first = await cli(p.dir, ["add", "First"]);
  assert.equal(first.code, 0, first.err);
  const [created, fieldsLine] = lines(first.out);
  assert.match(created, /^created {3}card 1 {2}crd_[0-9a-f]{32}$/);
  assert.equal(fieldsLine, `fields: checked against the card_fields of ${p.presetFile}`);

  const second = await cli(p.dir, [
    "add",
    "Second card",
    "--epic",
    "Epic A",
    "--stage",
    "Work",
    "--depends-on",
    "1",
    "--field",
    "doc=docs/a.md",
    "--field",
    "due=2026-11-01",
    "--field",
    "kind=fix",
    "--field",
    "link=https://example.com/x",
    "--field",
    "notes=a = b",
    "--field",
    "size=3.5",
  ]);
  assert.equal(second.code, 0, second.err);
  assert.match(lines(second.out)[0], /^created {3}card 2 {2}crd_/);

  const show = await cli(p.dir, ["show", "2"]);
  assert.equal(show.code, 0, show.err);
  const out = lines(show.out);
  assert.equal(out[0], "card 2  Second card");
  assert.match(out[1], /^stage {4}Work · idle/);
  assert.match(out[2], /· epic Epic A$/);
  const fields = out.slice(out.indexOf("fields") + 1, out.indexOf("depends on"));
  assert.deepEqual(fields, ["  doc  docs/a.md", "  due  2026-11-01", "  kind  fix", "  link  https://example.com/x", "  notes  a = b", "  size  3.5"]);
  assert.match(out[out.indexOf("depends on") + 1], /^ {2}card 1 {2}Backlog · idle {2}First$/);
  assert.ok(out.some((l) => /card-created {2}by nexus transit add {2}by .+ via nexus transit add$/.test(l)), show.out);
});

test("S2: add --json prints the card as one JSON object; refusals are JSON errors on stdout with nothing on stderr", async () => {
  const p = project();
  const made = await cli(p.dir, ["add", "Json card", "--field", "size=3", "--json"]);
  assert.equal(made.code, 0, made.err);
  assert.equal(made.err, "");
  assert.equal(lines(made.out).length, 1);
  const doc = JSON.parse(made.out) as { card: Record<string, unknown>; fields: unknown; fieldsCheckedAgainst: unknown };
  assert.deepEqual(Object.keys(doc), ["card", "fields", "fieldsCheckedAgainst"]);
  assert.deepEqual(Object.keys(doc.card), [
    "cardId",
    "number",
    "title",
    "stage",
    "status",
    "running",
    "archivedAt",
    "epic",
    "legacyId",
    "position",
    "dependsOn",
    "touches",
    "createdAt",
    "updatedAt",
  ]);
  assert.equal(doc.card.number, 1);
  assert.equal(doc.card.title, "Json card");
  assert.equal(doc.card.stage, "Backlog");
  assert.equal(doc.card.running, false);
  assert.deepEqual(doc.fields, [{ name: "size", type: "number", value: "3" }]);
  assert.equal(doc.fieldsCheckedAgainst, p.presetFile);

  const undeclared = await cli(p.dir, ["add", "Bad", "--field", "extra=1", "--json"]);
  assert.equal(undeclared.code, 1);
  assert.equal(undeclared.err, "");
  const error = JSON.parse(undeclared.out) as { error: { code: string; message: string } };
  assert.equal(error.error.code, "undeclared-field");
  // As the text prints it (docs/content/reference/cli.md, "Errors").
  assert.match(error.error.message, /^nexus transit add: field "extra" is not declared in the preset's card_fields/);
  const text = await cli(p.dir, ["add", "Bad", "--field", "extra=1"]);
  assert.equal(text.err, `${error.error.message}\n`);

  for (const argv of [["add", "--json"], ["add", "--json", "--bogus", "x"], ["add", "x", "--field", "noequals", "--json"]]) {
    const usage = await cli(p.dir, argv);
    assert.equal(usage.code, 2, argv.join(" "));
    assert.equal(usage.err, "");
    assert.equal((JSON.parse(usage.out) as { error: { code: string } }).error.code, "usage");
  }

  const usage = JSON.parse((await cli(p.dir, ["add", "--json"])).out) as { error: { message: string } };
  assert.match(usage.error.message, /^nexus transit add: takes exactly one title/);

  const missingPreset = await cli(p.dir, ["add", "x", "--preset", "nowhere.yaml", "--json"]);
  assert.equal(missingPreset.code, 1);
  assert.equal((JSON.parse(missingPreset.out) as { error: { code: string } }).error.code, "preset");
  assert.equal((await commits(p.dir)).filter((c) => c.message.startsWith("add (")).length, 1, "only the first add wrote");
});

test("S3: edit prints what changed; show names a change made while the card runs; an identical edit is unchanged with no commit", async () => {
  const p = project();
  assert.equal((await cli(p.dir, ["add", "Running card", "--field", "notes=a"])).code, 0);
  const card = await cardOf(p.dir, 1);
  const board = await openBoard({ projectDir: p.dir, mustExist: true });
  try {
    await plantClaim(board, card.cardId, { track: "Backlog" });
    plantLease(board.paths.leaseFile, {
      cardId: card.cardId,
      track: "Backlog",
      daemonId: "dmn_test",
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      sessionId: "ses_planted",
    });
  } finally {
    await board.close();
  }

  const edit = await cli(p.dir, ["edit", "1", "--title", "Renamed", "--field", "kind=feat", "--unset", "notes"]);
  assert.equal(edit.code, 0, edit.err);
  assert.deepEqual(lines(edit.out), [
    `updated   card 1  ${card.cardId}  (fields.kind, fields.notes, title)`,
    "          note: card 1 is running; the run in flight keeps what it was briefed with, and the card's next stage reads the new values",
    `fields: checked against the card_fields of ${p.presetFile}`,
  ]);

  const show = await cli(p.dir, ["show", "1"], { interventions: { readMachine: async () => machineWith("ses_planted") } });
  assert.equal(show.code, 0, show.err);
  const changed = lines(show.out).find((l) => l.startsWith("changed while running: "));
  assert.ok(changed !== undefined, show.out);
  assert.match(
    changed,
    new RegExp(
      `^changed while running: fields\\.kind, fields\\.notes, title by ${interventionActor("edit")} at \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC; ` +
        "the run in flight keeps what it was briefed with, and the card's next stage reads the new values$",
    ),
  );

  const before = (await commits(p.dir)).length;
  const again = await cli(p.dir, ["edit", "1", "--title", "Renamed", "--field", "kind=feat"]);
  assert.equal(again.code, 0, again.err);
  assert.equal(lines(again.out)[0], `unchanged card 1  ${card.cardId}`);
  assert.equal((await commits(p.dir)).length, before);
});

test("S4: an undeclared field exits 1 with the message an import of the same field gets", async () => {
  const p = project();
  assert.equal((await cli(p.dir, ["add", "Card"])).code, 0);
  const edit = await cli(p.dir, ["edit", "1", "--field", "extra=x"]);
  assert.equal(edit.code, 1);
  assert.equal(edit.out, "");
  const elsewhere = fs.mkdtempSync(path.join(p.dir, "files-"));
  const file = writeCardFile(elsewhere, cid(50), `id = "${cid(50)}"\ntitle = "t"\n[fields]\nextra = "x"\n`);
  const imported = await cli(p.dir, ["import", file]);
  assert.equal(imported.code, 1);
  const refusedLine = lines(imported.err).find((l) => l.startsWith("refused   "))!;
  const importMessage = refusedLine.slice(`refused   ${file}: `.length);
  assert.equal(lines(edit.err).length, 1);
  assert.equal(edit.err, `nexus transit edit: ${importMessage}\n`);
});

test("S5: edit and dep refuse a card that has a card file in the project's card folder", async () => {
  const p = project();
  writeCardFile(cardsDir(p.dir), cid(1), `id = "${cid(1)}"\ntitle = "Filed"\n`);
  assert.equal((await cli(p.dir, ["import"])).code, 0);
  assert.equal((await cli(p.dir, ["add", "Other"])).code, 0);
  const before = (await commits(p.dir)).length;
  const message = `card 1 has a card file, .nexus/transit/cards/${cid(1)}.toml, and its next import would undo this change; change the file instead`;
  const edit = await cli(p.dir, ["edit", "1", "--title", "x"]);
  assert.equal(edit.code, 1);
  assert.equal(edit.err, `nexus transit edit: ${message}\n`);
  const dep = await cli(p.dir, ["dep", "add", cid(1), "--on", "2"]);
  assert.equal(dep.code, 1);
  assert.equal(dep.err, `nexus transit dep add: ${message}\n`);
  // The other side of an edge may have a file.
  assert.equal((await cli(p.dir, ["dep", "add", "2", "--on", "1"])).code, 0);
  assert.equal((await commits(p.dir)).length, before + 1);
  assert.equal(fs.readFileSync(path.join(cardsDir(p.dir), `${cid(1)}.toml`), "utf8"), `id = "${cid(1)}"\ntitle = "Filed"\n`);
});

test("S6: dep add and rm, idempotent, self edge, cycle and a missing card", async () => {
  const p = project();
  for (const title of ["A", "B", "C"]) assert.equal((await cli(p.dir, ["add", title])).code, 0);
  const [a, b] = [await cardOf(p.dir, 1), await cardOf(p.dir, 2)];
  const added = await cli(p.dir, ["dep", "add", "1", "--on", "2"]);
  assert.equal(added.code, 0, added.err);
  assert.deepEqual(lines(added.out), [`updated   card 1  ${a.cardId}  (depends_on)`]);
  const again = await cli(p.dir, ["dep", "add", "1", "--on", b.cardId]);
  assert.deepEqual(lines(again.out), [`unchanged card 1  ${a.cardId}`, "          note: card 1 already depends on card 2"]);
  assert.equal(again.code, 0);

  const cycle = await cli(p.dir, ["dep", "add", "2", "--on", "1"]);
  assert.equal(cycle.code, 1);
  assert.equal(cycle.err, `nexus transit dep add: "depends_on" would close a cycle: card 2 → card 1 → card 2; a card cannot wait on itself\n`);
  const self = await cli(p.dir, ["dep", "add", "3", "--on", "3"]);
  assert.equal(self.code, 1);
  assert.match(self.err, /^nexus transit dep add: "depends_on" names the card's own id crd_/);
  const missing = await cli(p.dir, ["dep", "add", "1", "--on", "9"]);
  assert.equal(missing.code, 1);
  assert.equal(missing.err, "nexus transit dep add: no card 9 on the board\n");

  const removed = await cli(p.dir, ["dep", "rm", "1", "--on", "2"]);
  assert.equal(removed.code, 0, removed.err);
  assert.deepEqual(lines(removed.out), [`updated   card 1  ${a.cardId}  (depends_on)`]);
  const gone = await cli(p.dir, ["dep", "rm", "1", "--on", "2"]);
  assert.deepEqual(lines(gone.out), [`unchanged card 1  ${a.cardId}`, "          note: card 1 does not depend on card 2"]);
  assert.equal((await cardOf(p.dir, 1)).dependsOn.length, 0);
});

test("S8: four commands make four commits, each authored by the person via its command", async () => {
  const p = project();
  assert.equal((await cli(p.dir, ["add", "One"])).code, 0);
  assert.equal((await cli(p.dir, ["add", "Two", "--depends-on", "1"])).code, 0);
  assert.equal((await cli(p.dir, ["edit", "2", "--title", "Two, renamed"])).code, 0);
  assert.equal((await cli(p.dir, ["dep", "rm", "2", "--on", "1"])).code, 0);
  const log = (await commits(p.dir)).filter((c) => /^(add|edit|dep (add|rm)) \(/.test(c.message));
  assert.deepEqual(
    log.map((c) => c.committer),
    [interventionActor("dep rm"), interventionActor("edit"), interventionActor("add"), interventionActor("add")],
  );
  assert.deepEqual(
    log.map((c) => c.message),
    [
      `dep rm (${interventionActor("dep rm")}): card 2 updated`,
      `edit (${interventionActor("edit")}): card 2 updated`,
      `add (${interventionActor("add")}): card 2 created`,
      `add (${interventionActor("add")}): card 1 created`,
    ],
  );
  const history = await cli(p.dir, ["history"]);
  assert.equal(history.code, 0, history.err);
  assert.ok(history.out.includes(`dep rm (${interventionActor("dep rm")}): card 2 updated`), history.out);
});

test("S9: usage errors exit 2 with the reason and the usage hint on stderr", async () => {
  const p = project();
  assert.equal((await cli(p.dir, ["add", "One"])).code, 0);
  const cases: [argv: string[], reason: RegExp][] = [
    [["add"], /^nexus transit add: takes exactly one title/],
    [["add", "a", "b"], /^nexus transit add: takes exactly one title/],
    [["add", "a", "--field", "noequals"], /^nexus transit add: --field "noequals" has no "="/],
    [["add", "a", "--field", "=x"], /^nexus transit add: --field "=x" has no field name/],
    [["add", "a", "--field", "notes=1", "--field", "notes=2"], /^nexus transit add: --field names "notes" twice/],
    [["add", "a", "--depends-on", "first"], /^nexus transit add: "first" is not a crd_ id/],
    [["add", "a", "--bogus"], /^nexus transit add: /],
    [["edit", "1"], /^nexus transit edit: nothing to change/],
    [["edit", "--title", "x"], /^nexus transit edit: takes exactly one <card>/],
    [["edit", "1", "--field", "notes=x", "--unset", "notes"], /^nexus transit edit: field "notes" is given to both --field and --unset/],
    [["edit", "one", "--title", "x"], /^nexus transit edit: "one" is not a crd_ id/],
    [["dep"], /^nexus transit dep: name add or rm/],
    [["dep", "link", "1", "--on", "2"], /^nexus transit dep: "link" is not add or rm/],
    [["dep", "add", "1"], /^nexus transit dep add: --on <card> is required/],
    [["dep", "rm", "1", "2", "--on", "3"], /^nexus transit dep rm: takes exactly one <card>/],
    [["dep", "add", "1", "--on", "x"], /^nexus transit dep add: "x" is not a crd_ id/],
  ];
  const before = (await commits(p.dir)).length;
  for (const [argv, reason] of cases) {
    const run = await cli(p.dir, argv);
    assert.equal(run.code, 2, argv.join(" "));
    assert.equal(run.out, "", argv.join(" "));
    const err = lines(run.err);
    assert.equal(err.length, 2, `${argv.join(" ")}: ${run.err}`);
    assert.match(err[0], reason, argv.join(" "));
    assert.equal(err[1], TRANSIT_USAGE_HINT);
  }
  assert.equal((await commits(p.dir)).length, before);
});
