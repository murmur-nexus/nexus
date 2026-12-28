// `merge_dependencies`: a card may not ship a dependency's work that never merged.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { world } from "./support/mergeDependencies.js";

for (const what of ["cancelled", "removed from depends_on", "rewritten"] as const) {
  test(`a parent ${what}: the child cannot ship its code`, async () => {
    const w = await world(`merge-deps-${what.split(" ")[0]}`);
    await w.until(w.child, "Review complete");
    if (what === "cancelled") {
      await w.board.write((tx) => tx.archiveCard(w.parent.cardId));
    } else if (what === "removed from depends_on") {
      await w.board.write((tx) => tx.removeDependency(w.child.cardId, w.parent.cardId));
    } else {
      const clone = w.clone(w.parent);
      fs.writeFileSync(path.join(clone, "parent.txt"), "other\n");
      w.repo.git(["commit", "-q", "-a", "--amend", "-m", "rewritten"], clone);
      w.repo.git(["push", "-q", "-f", "origin", "HEAD:main"], clone);
      await w.board.write((tx) => tx.moveCard(w.parent.cardId, { stage: "Done" }));
    }
    await w.until(w.child, "Hold complete");
    await w.ship(w.child);
    await w.until(w.child, "Ship stalled");
    assert.match(await w.reason(w.child), /commits of card 1 .*may not ship/);
    assert.ok(!w.main().includes("child.txt"));

    // Taking the parent's commits off the branch lets it go on.
    w.repo.git(["fetch", "-q", "origin", "main"], w.clone(w.child));
    const own = w.repo.git(["log", "--format=%H", "--grep=child.txt", "-1"], w.clone(w.child));
    w.repo.git(["reset", "-q", "--hard", "FETCH_HEAD"], w.clone(w.child));
    w.repo.git(["cherry-pick", own], w.clone(w.child));
    await w.run("retry", "2", "--yes");
    await w.until(w.child, "Done idle");
    assert.ok(w.main().includes("child.txt"));
  });
}
