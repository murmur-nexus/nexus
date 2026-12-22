// `nexus transit prove --live` on a preset package: before the first canary, the live
// judge roster's source member gets `mur install` (`--frozen` with a murmur.lock) in its
// folder of the run's copy, and the package folder is never written.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { listAll, prove, section, snapshot } from "./support/prove.js";
import { escapeRegExp, judgeIo, liveInstallHooks, lockText, researchPackage } from "./support/proveLiveInstall.js";

const c = liveInstallHooks();

test("S1: --live on a package installs the judge's artifacts in the run's copy before the first launch", async () => {
  const pkg = researchPackage();
  const j = c.judgeThenTmp();
  const atLaunch: number[] = [];
  const launchFormation = j.launcher.launchFormation.bind(j.launcher);
  j.launcher.launchFormation = async (req) => {
    atLaunch.push(c.stub.installCalls().length);
    return launchFormation(req);
  };
  const run = await prove(pkg, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(section(run.out, "canaries").filter((l) => l.startsWith("  met ")).length, 12, run.out);
  const installs = c.stub.installCalls();
  assert.equal(installs.length, 1, JSON.stringify(installs));
  assert.deepEqual(installs[0].argv, ["install"]);
  assert.match(installs[0].cwd, new RegExp(`^${escapeRegExp(c.tmp)}/nexus-prove-[^/]+/preset/capsules/editor-agent$`));
  assert.equal(atLaunch[0], 1, "the install ran before the first launch");
  assert.ok(run.err.includes("prove: mur install in the run's copy of capsules/editor-agent: done\n"), run.err);
  assert.deepEqual(listAll(c.tmp), []);
});

test("S2: with a murmur.lock the install is --frozen, in the copy, and the package is not written", async () => {
  const pkg = researchPackage();
  fs.writeFileSync(path.join(pkg, "capsules", "editor-agent", "murmur.lock"), lockText({ "murmur/driver-claude-code": "0.11.0", "murmur/tool-report": "0.9.0" }));
  const before = snapshot(pkg);
  const j = c.judgeThenTmp();
  const run = await prove(pkg, [".", "--live"], judgeIo(j));
  assert.equal(run.code, 0, run.out + run.err);
  assert.deepEqual(snapshot(pkg), before);
  const installs = c.stub.installCalls();
  assert.equal(installs.length, 1);
  assert.deepEqual(installs[0].argv, ["install", "--frozen"]);
  assert.ok(installs[0].cwd.startsWith(`${c.tmp}/nexus-prove-`), installs[0].cwd);
  assert.ok(run.err.includes("prove: mur install --frozen in the run's copy of capsules/editor-agent: done\n"), run.err);
  assert.deepEqual(listAll(c.tmp), []);
});
