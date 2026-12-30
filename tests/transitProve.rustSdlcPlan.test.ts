// 322f83ba: preset-runtime-rust-sdlc's canaries of Plan's post-conditions, proved: a report with no contract and no split, a
// split with briefs, and a split without any.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { makeGhStub, type GhStub } from "./support/ghStub.js";
import { installMurStub, type InstalledMurStub } from "./support/murStub.js";
import { freshDir, prove, removeMade, section } from "./support/prove.js";

const PACKAGE = path.resolve(import.meta.dirname, "..", "presets", "transit", "preset-runtime-rust-sdlc");
const SAVED = { ...process.env };
let mur: InstalledMurStub;
let gh: GhStub;

before(() => {
  mur = installMurStub({ murVersion: "99.0.0" });
  gh = makeGhStub();
  process.env.PATH = `${path.dirname(mur.bin)}:${gh.dir}:/usr/bin:/bin`;
  process.env.HOME = freshDir("nexus-prove-plan-home-");
  process.env.TMPDIR = freshDir("nexus-prove-plan-tmp-");
});

after(() => {
  for (const key of Object.keys(process.env)) if (!(key in SAVED)) delete process.env[key];
  Object.assign(process.env, SAVED);
  mur.restore();
  fs.rmSync(gh.dir, { recursive: true, force: true });
  removeMade();
});

test("the canaries of Plan's post-conditions are met", async () => {
  const machine = freshDir("nexus-prove-plan-machine-");
  fs.mkdirSync(path.join(machine, "rustup", "toolchains"), { recursive: true });
  const sets = {
    rustup_home: path.join(machine, "rustup"),
    cargo_home: path.join(machine, "cargo"),
    vendor_dir: path.join(machine, "vendor"),
    verify_dir: path.join(machine, "verify"),
  };
  const copy = path.join(freshDir("nexus-prove-plan-pkg-"), "preset-runtime-rust-sdlc");
  fs.cpSync(PACKAGE, copy, { recursive: true });
  fs.cpSync(`${PACKAGE}.proving`, `${copy}.proving`, { recursive: true });
  const cards = path.join(`${copy}.proving`, "cards");
  const ends = { "plan-incomplete": "Plan stalled", "plan-splits": "Route awaiting", "plan-split-no-briefs": "Plan stalled" };
  for (const card of fs.readdirSync(cards)) if (!Object.hasOwn(ends, path.basename(card, ".toml"))) fs.rmSync(path.join(cards, card));
  assert.equal(fs.readdirSync(cards).length, 3);

  const run = await prove(path.dirname(copy), [copy, ...Object.entries(sets).flatMap(([k, v]) => ["--set", `${k}=${v}`])]);
  assert.equal(run.code, 0, run.out + run.err);
  const canaries = section(run.out, "canaries\n").join("\n");
  for (const [name, end] of Object.entries(ends)) assert.match(canaries, new RegExp(`^ {2}met +${name} +card \\d+ +ended ${end}$`, "m"));
});
