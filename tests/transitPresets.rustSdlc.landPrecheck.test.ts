// preset-runtime-rust-sdlc's land-precheck.sh: a card is tested for landing only when its clone's HEAD is the commit Guard
// recorded and the one Verify's report names on its first line. The scripts run on the boards of rustSdlcBoard.ts.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { bash, commit, setVerifyDir, world, write, type Ran, type World } from "./support/rustSdlcBoard.js";

// Guard refuses a verify folder under /tmp, where the other folders of a world are.
const VERIFY = fs.mkdtempSync("/var/tmp/nexus-rsdlc-precheck-");
after(() => fs.rmSync(VERIFY, { recursive: true, force: true }));

interface Checked extends World {
  record: string;
  report: string;
  precheck(): Promise<Ran>;
}

/** A card whose Guard record and Verify report both name the clone's HEAD. */
function checkedWorld(name: string): Checked {
  const w = world(name);
  const verify = path.join(VERIFY, name);
  setVerifyDir(w, verify);
  const record = path.join(verify, "bundles", "c1", "commit");
  const report = path.join(verify, "work", "c1", "verification.md");
  write(record, `${w.head()}\n`);
  write(report, `Commit: ${w.head()}\n\n## Criteria\n`);
  return { ...w, record, report, precheck: () => bash([path.join(w.clone, ".transit", "land-precheck.sh")], w.clone, w.env) };
}

describe("preset-runtime-rust-sdlc's landing precheck", { concurrency: 8 }, () => {
  test("Guard records the commit it passed, and the precheck passes for that commit", async () => {
    const w = checkedWorld("precheck-guard");
    fs.rmSync(path.dirname(w.record), { recursive: true });
    write(path.join(w.bin, "cargo"), "#!/bin/sh\nexit 0\n", 0o755);
    write(path.join(w.clone, ".transit", "contract.md"), "| C1 | new | prints demo | run it | exit 0 |\n");
    const guard = await bash([path.join(w.clone, ".transit", "guard.sh")], w.clone, { ...w.env, RSDLC_BOARD: w.board });
    assert.equal(guard.code, 0, guard.err);
    assert.equal(fs.readFileSync(w.record, "utf8"), `${w.head()}\n`);
    write(w.report, `Commit: ${w.head()}\n`);
    const r = await w.precheck();
    assert.deepEqual([r.code, r.out, r.err], [0, "", ""]);
  });

  const REFUSED: [what: string, spoil: (w: Checked) => void, says: RegExp][] = [
    ["the branch gained a commit after Guard", (w) => void commit(w.clone, "src/later.txt", "later\n"), /the clone's HEAD is \w{12}, and Guard's commit file holds \w{12}$/],
    ["verification.md is of an earlier commit", (w) => write(w.report, `Commit: ${"0".repeat(40)}\n`), /the clone's HEAD is \w{12}, and verification\.md names 0{12}$/],
    ["verification.md has no Commit line", (w) => write(w.report, "## Criteria\n"), /the first line of \S+verification\.md is not 'Commit: <the full sha>'$/],
    ["the Commit line is not the first", (w) => write(w.report, `\nCommit: ${w.head()}\n`), /is not 'Commit: <the full sha>'$/],
    ["the Commit line holds a short sha", (w) => write(w.report, `Commit: ${w.head().slice(0, 12)}\n`), /is not 'Commit: <the full sha>'$/],
    ["verification.md is missing", (w) => fs.rmSync(w.report), /Verify's report is missing: /],
    ["Guard's record is missing", (w) => fs.rmSync(w.record), /Guard's record of the commit is missing: /],
  ];
  for (const [i, [what, spoil, says]] of REFUSED.entries()) {
    test(`exit 1 with one line when ${what}`, async () => {
      const w = checkedWorld(`precheck-${i}`);
      spoil(w);
      const r = await w.precheck();
      assert.equal(r.code, 1, r.err);
      assert.equal(r.out, "");
      assert.match(r.err, /^land-precheck: [^\n]+\n$/);
      assert.match(r.err.trimEnd(), says);
    });
  }
});
