// 285a527a: what the trunk's CI says about a failure the change could have caused, and every doubt about one that looks
// unrelated: Ship leaves the card with the owner only when each failing item is unrelated. The rest is in unrelatedCi.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { CARD_TEST, cargo, ciFails, crates, goesToBuild, nextest, shippedAndFailed, stamped, touch, waits, type FailedJob } from "./support/rustSdlcCi.js";
import { git, installOnly, type World } from "./support/rustSdlcGithub.js";

installOnly("true");

const base = (w: World): string => git(w.clone, ["rev-parse", "origin/main"]);

describe("a CI failure in doubt at Ship", { concurrency: 8 }, () => {
  test("S9: a related test that also fails on the trunk commit waits, and any other goes to Build", async () => {
    const trunk = async (name: string, jobs: FailedJob[]): Promise<World> => {
      const w = await shippedAndFailed(crates(name), "cli::help prints");
      ciFails(w, base(w), { 3: jobs });
      return w;
    };
    const waitsFor = async (w: World, why: RegExp): Promise<void> => {
      assert.equal((await w.check()).code, 1);
      assert.equal(w.github.calls("run_rerun_failed").length, 1);
      ciFails(w, w.head(), { 5: [{ id: 21, name: "suite", log: nextest("cli::help prints") }] });
      assert.equal((await w.check()).code, 2);
      assert.match(waits(w)[0], why);
      assert.deepEqual(w.moves(), []);
      w.clean();
    };
    await Promise.all([
      trunk("s9-same", [{ id: 7, name: "other", log: nextest("cli::help prints") }]).then((w) => waitsFor(w, new RegExp(`Check \`suite\`: cli::help prints, which also fails on main at ${base(w).slice(0, 7)}\\.`))),
      trunk("s9-check", [{ id: 7, name: "suite", log: stamped("test result: FAILED") }]).then((w) => waitsFor(w, new RegExp(`Check \`suite\`: cli::help prints, this check also fails on main at ${base(w).slice(0, 7)}\\.`))),
      trunk("s9-other", [{ id: 7, name: "suite", log: nextest("cli::help other") }]).then((w) => goesToBuild(w, "another test of the check")),
      trunk("s9-other-check", [{ id: 7, name: "docs", log: stamped("test result: FAILED") }]).then((w) => goesToBuild(w, "another check with no test")),
    ]);
  });

  test("S9: a trunk GitHub cannot be asked about is a tool failure, never a move", async () => {
    const w = await shippedAndFailed(crates("s9-refused"), "cli::help prints");
    ciFails(w, base(w), { 3: [] });
    w.github.update((s) => void delete s.jobs["3"]);
    const r = await w.check();
    assert.equal(r.code, 3, r.err);
    assert.match(r.err, /^cannot read the failed CI run of pull request #1: run_jobs: GitHub answered HTTP 404/);
    assert.deepEqual(w.moves(), []);
    assert.equal(w.github.calls("run_rerun_failed").length, 0);
    w.clean();
  });

  test("S10: any doubt goes to Build: the touch list, the build files, cargo and the logs", async () => {
    const lockfile = { [CARD_TEST]: "#[test]\nfn prints() {}\n", "Cargo.lock": "version = 4\n# changed\n" };
    const unrelated: FailedJob = { id: 11, name: "suite", log: nextest("runtime guest::refuses") };
    const related: FailedJob = { id: 12, name: "cli", log: nextest("cli::help prints") };
    const cases: [string, (w: World) => void, Record<string, string>?][] = [
      ["no-touch-list", (w) => touch(w, null)],
      ["lockfile", () => {}, lockfile],
      ["no-metadata", (w) => cargo(w, null)],
      ["no-test-named", (w) => ciFails(w, w.head(), { 5: [{ ...unrelated, log: stamped("test result: FAILED") }] })],
      ["related-job", (w) => ciFails(w, w.head(), { 5: [unrelated, related] })],
      ["related-run", (w) => ciFails(w, w.head(), { 5: [unrelated], 6: [related] })],
      ["no-log", (w) => ciFails(w, w.head(), { 5: [unrelated, { id: 12, name: "cli" }] })],
    ];
    await Promise.all(
      cases.map(async ([name, change, files]) => {
        const w = await shippedAndFailed(crates(`s10-${name}`, {}, files));
        change(w);
        await goesToBuild(w, name);
      }),
    );
  });
});
