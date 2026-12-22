// `nexus transit prove`: a run that starts no live capsule on a package (no --live, or
// --live with no planted or control canary), and --live on a plain preset, install
// nothing and call no mur.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { freshDir, listAll, prove } from "./support/prove.js";
import { standInJudge } from "./support/proveJudge.js";
import { RESEARCH, judgeIo, liveInstallHooks, researchPackage } from "./support/proveLiveInstall.js";

const c = liveInstallHooks();

test("S6: no --live, no planted or control canary, or a plain preset: nothing installed, no mur called", async () => {
  const jb = standInJudge();
  const jc = standInJudge();
  c.emptyTmp();
  // (a) No --live.
  const pkg = researchPackage();
  const a = await prove(pkg, ["."]);
  assert.equal(a.code, 0, a.out + a.err);
  assert.ok(!a.err.split("\n").some((l) => l.startsWith("prove: mur install")), a.err);

  // (b) --live with only steered canaries.
  const steeredOnly = researchPackage();
  for (const f of fs.readdirSync(path.join(steeredOnly, "proving", "cards"))) {
    if (/^(planted|control)-/.test(f)) fs.rmSync(path.join(steeredOnly, "proving", "cards", f));
  }
  const b = await prove(steeredOnly, [".", "--live"], judgeIo(jb));
  assert.equal(b.code, 0, b.out + b.err);
  assert.equal(jb.launches(), 0);
  assert.ok(!b.err.split("\n").some((l) => l.startsWith("prove: mur install")), b.err);

  // (c) --live on a plain copy of research.
  const plain = path.join(freshDir("nexus-prove-plain-"), "research");
  fs.cpSync(RESEARCH, plain, { recursive: true });
  fs.rmSync(path.join(plain, "package.yaml"));
  const plainRun = await prove(plain, [".", "--live"], judgeIo(jc));
  assert.equal(plainRun.code, 0, plainRun.out + plainRun.err);
  assert.equal(jc.launches(), 4);
  assert.ok(!plainRun.err.split("\n").some((l) => l.startsWith("prove: mur install")), plainRun.err);

  assert.deepEqual(c.stub.installCalls(), []);
  assert.deepEqual(c.stub.calls(), [], "no mur was called at all");
  assert.deepEqual(listAll(c.tmp), []);
});
