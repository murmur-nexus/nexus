// `nexus transit prove <package>` with the proving set beside the package folder, in
// `<package folder>.proving/`: it is run from a copy, as it is, and neither folder is
// written. A set in both places, or in neither, is refused before anything is created.
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import {
  FOUR_STAGES,
  freshDir,
  listAll,
  makeProveFixture,
  makeProvePackage,
  prove,
  removeMade,
  restoreTmp,
  snapshot,
  useEmptyTmp,
  type ProvePackageSpec,
} from "./support/prove.js";

const SAVED_PATH = process.env.PATH;
let mur: InstalledMurStub;

before(() => {
  mur = installMurStub();
  process.env.PATH = `${path.dirname(mur.bin)}:/usr/bin:/bin`;
});
after(() => {
  process.env.PATH = SAVED_PATH;
  mur.restore();
  removeMade();
});
afterEach(restoreTmp);

/** A canary that goes from Draft to Done, Draft's steer copying the fixture `note.txt`. */
const CANARY = `title = "Say {{ param.greeting }}"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"
write = { "note.txt" = "note.txt" }

[[canary.steer]]
at = "Review"
outcome = "success"
`;

function makePackage(spec: Partial<ProvePackageSpec> = {}) {
  return makeProvePackage({
    stages: FOUR_STAGES,
    cards: { greet: CANARY },
    fixtures: { "note.txt": "hello\n" },
    project: { "README.md": "# Test project\n", "docs/guide.md": "# Guide\n" },
    package: { name: "kit-pkg", parameters: [{ name: "greeting", type: "text", question: "What greeting?", default: "hello" }] },
    kit: "beside",
    ...spec,
  });
}

test("a package with its set beside it proves; the report names the files beside the package; both folders are unchanged", async () => {
  const fx = makePackage();
  const pkg = snapshot(fx.dir);
  const kit = snapshot(fx.proving);
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, [".", "--json"]);
  assert.equal(run.code, 0, run.out + run.err);
  const doc = JSON.parse(run.out);
  assert.equal(doc.proving, `${fx.dir}.proving`);
  assert.equal(doc.canaries[0].file, fx.card("greet"));
  assert.deepEqual(snapshot(fx.dir), pkg, "the package folder is unchanged");
  assert.deepEqual(snapshot(fx.proving), kit, "the kit is unchanged");
  assert.deepEqual(listAll(tmp), [], "nothing is left in TMPDIR");
});

test("the set beside a package is copied as it is: no placeholder is filled in, and its fixtures and test project are used", async () => {
  const fx = makePackage();
  const tmp = useEmptyTmp();
  const out = path.join(freshDir("nexus-prove-kit-out-"), "out");
  const run = await prove(fx.dir, [".", "--out", out, "--keep"]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(fs.readFileSync(path.join(out, "evidence", "card-1-greet.md"), "utf8").split("\n")[0], "# Card 1: Say {{ param.greeting }}");
  const root = /^kept (\S+)$/m.exec(run.out)![1];
  const copy = path.join(root, `${path.basename(fx.dir)}.proving`);
  assert.deepEqual(snapshot(copy), snapshot(fx.proving));
  // `docs/` is the board's own only inside a preset folder.
  assert.equal(fs.readFileSync(path.join(root, "project", "docs", "guide.md"), "utf8"), "# Guide\n");
  const written = listAll(root).filter((p) => path.basename(p) === "note.txt" && !p.startsWith(`${path.basename(fx.dir)}.proving`));
  assert.ok(written.length > 0, "the steer copied its fixture into a workspace");
  fs.rmSync(root, { recursive: true, force: true });
  assert.deepEqual(listAll(tmp), []);
});

test("a set both beside and inside a package is refused before anything is created", async () => {
  const fx = makePackage();
  fs.cpSync(fx.proving, path.join(fx.dir, "proving"), { recursive: true });
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.equal(run.err, `nexus transit prove: ${fx.dir}.proving and ${path.join(fx.dir, "proving")} both hold a proving set; keep one\n`);
  assert.deepEqual(listAll(tmp), []);
});

test("a package with no proving set is refused before anything is created, naming both places", async () => {
  const fx = makePackage({ proving: false, kit: "inside" });
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.out, "");
  assert.equal(
    run.err,
    `nexus transit prove: no proving set for the package ${fx.dir}; put its canaries in ${fx.dir}.proving/cards, or in ${path.join(fx.dir, "proving")}/cards\n`,
  );
  assert.deepEqual(listAll(tmp), []);
});

test("a plain preset does not use a <folder>.proving beside it", async () => {
  const fx = makeProveFixture({ stages: FOUR_STAGES, cards: null, proving: false });
  const other = makeProveFixture({ stages: FOUR_STAGES, cards: { greet: CANARY.replace("{{ param.greeting }}", "hello") }, fixtures: { "note.txt": "hello\n" } });
  const beside = `${fx.dir}.proving`;
  fs.cpSync(other.proving, beside, { recursive: true });
  const tmp = useEmptyTmp();
  const run = await prove(fx.dir, ["."]);
  fs.rmSync(beside, { recursive: true });
  assert.equal(run.code, 1, run.out + run.err);
  assert.equal(run.err, "proving: no proving folder; a preset proves itself with proving/cards/<canary>.toml beside its preset file\n");
  assert.deepEqual(listAll(tmp), []);
});
