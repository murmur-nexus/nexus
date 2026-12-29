// preset-runtime-rust-sdlc's seal when two cards added tests at one place: `lib.sh merge-tests` joins them and the seal accepts
// that merge, and nothing else the card does to the sealed file.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { bash, commit, git, write, type Ran } from "./support/rustSdlcBoard.js";
import { onTrunk, rewrite, sealed, type Sealed } from "./support/rustSdlcSeal.js";

const rustTest = (name: string): string => `#[test]\nfn ${name}() {\n    ${name}_body();\n}\n`;
const tests = (...names: string[]): string => names.map(rustTest).join("\n");
const CLI = "tests/cli.rs";

/** A sealed card that added a test between two of the trunk's, and a dependency that added one at the same place, merged up to the conflict. */
async function addedAtOnePlace(name: string): Promise<Sealed> {
  const w = await sealed(name, true, { file: CLI, trunk: tests("first", "last"), card: tests("first", "card", "last") });
  const tip = onTrunk(w, { [CLI]: tests("first", "dependency", "last") }, "transit/dep");
  git(w.clone, ["fetch", "-q", "origin", "transit/dep"]);
  git(w.clone, ["update-ref", `refs/remotes/nexus-transit/dependency/${tip}`, tip]);
  assert.throws(() => git(w.clone, ["merge", "-q", "--no-edit", "--no-ff", tip]));
  return w;
}
const mergeTests = (w: Sealed): Promise<Ran> => bash([".transit/lib.sh", "merge-tests"], w.clone, w.env);
const finish = (w: Sealed): void => void git(w.clone, ["commit", "-q", "--no-edit"]);
const redo = (w: Sealed, text: string): void => {
  write(path.join(w.clone, CLI), text);
  git(w.clone, ["add", CLI]);
};

describe("preset-runtime-rust-sdlc seal on joined tests", { concurrency: 8 }, () => {
  const joined: { name: string; after(w: Sealed): void; refused: boolean }[] = [
    { name: "a dependency's test joined by merge-tests passes", after: finish, refused: false },
    {
      name: "a later edit of the joined file is refused",
      after: (w) => {
        finish(w);
        commit(w.clone, CLI, tests("first", "card", "dependency"));
      },
      refused: true,
    },
    {
      name: "an edit inside the merge commit is refused",
      after: (w) => {
        redo(w, tests("first", "card", "dependency", "last").replace("card_body", "weaker"));
        finish(w);
      },
      refused: true,
    },
    {
      name: "a merge that drops the card's test is refused",
      after: (w) => {
        redo(w, tests("first", "dependency", "last"));
        finish(w);
      },
      refused: true,
    },
  ];
  for (const [i, c] of joined.entries()) {
    test(`${c.name}, also after every commit was rewritten`, async () => {
      const w = await addedAtOnePlace(`joined-${i}`);
      const before = w.head();
      const m = await mergeTests(w);
      assert.deepEqual([m.code, m.out], [0, `joined ${CLI}\n`], m.err);
      assert.equal(w.head(), before, "merge-tests does not commit");
      assert.equal(w.read(CLI), tests("first", "card", "dependency", "last"));
      c.after(w);
      for (const rewritten of [false, true]) {
        if (rewritten) rewrite(w);
        const r = await w.verify();
        assert.equal(r.code, c.refused ? 1 : 0, r.out + r.err);
        if (c.refused) assert.equal(r.out, `protected file ${CLI} changed since Plan sealed it\n`);
      }
    });
  }

  test("merge-tests names a test file it cannot join and leaves it in conflict", async () => {
    const w = await addedAtOnePlace("joined-not");
    git(w.clone, ["merge", "--abort"]);
    commit(w.clone, CLI, tests("first", "card", "last").replace("first_body", "card_first"));
    onTrunk(w, { [CLI]: tests("first", "last").replace("first_body", "trunk_first") });
    git(w.clone, ["fetch", "-q", "origin", "main"]);
    assert.throws(() => git(w.clone, ["merge", "-q", "--no-edit", "FETCH_HEAD"]));
    const m = await mergeTests(w);
    assert.deepEqual([m.code, m.out], [1, `cannot join ${CLI}\n`], m.err);
    assert.equal(git(w.clone, ["diff", "--name-only", "--diff-filter=U"]), CLI);
  });
});
