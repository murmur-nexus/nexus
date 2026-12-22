// The run's copy keeps every `.murmur/` project store byte for byte, for a plain preset and
// for a package alike: a `--live` judge capsule resolves its artifacts from the store beside
// its manifest (where `preset install` put them), so a copy without it would leave the judge
// unable to start and its verdict inconclusive. Only `.git` and the board's own paths are
// left out of the copy.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { stringify as stringifyYaml } from "yaml";

import { buildInfo } from "../src/buildInfo.js";
import { listPackageFiles } from "../src/transit/presetPackage/index.js";
import { prepareProveRun, renderPackageSource, resolveProveSource } from "../src/transit/prove/source.js";
import { readRoster } from "../src/transit/preset/rosterMembers.js";
import type { FormationLaunchRequest, RunLauncher } from "../src/transit/run/index.js";
import { removeJudgeStores, standInJudge } from "./support/proveJudge.js";
import { FOUR_STAGES, freshDir, listAll, makeProveFixture, makeProvePackage, prove, removeMade, restoreTmp, useEmptyTmp } from "./support/prove.js";

const RESEARCH = path.resolve(import.meta.dirname, "..", "presets", "transit", "research");
const NEXUS_VERSION = buildInfo().version;

after(() => {
  removeJudgeStores();
  removeMade();
});
afterEach(restoreTmp);

const CANARY = `title = "Say hello"
stage = "Draft"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
status = "idle"

[[canary.steer]]
at = "Draft"
outcome = "success"

[[canary.steer]]
at = "Review"
outcome = "success"
`;

function put(file: string, bytes: Buffer | string, mode?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  if (mode !== undefined) fs.chmodSync(file, mode);
}

const noWarn = (line: string) => assert.fail(`unexpected warning: ${line}`);

test("S12: a plain preset's copy keeps .murmur/ byte for byte with its modes, and leaves out .git and the board's own paths", async () => {
  const fx = makeProveFixture({ stages: FOUR_STAGES, cards: { hello: CANARY } });
  const store = path.join(fx.dir, "capsule", ".murmur", "store");
  const wasm = path.join(fx.dir, "capsule", ".murmur", "artifacts", "murmur", "x", "0.1.0", "x.wasm");
  put(store, randomBytes(4096));
  put(wasm, randomBytes(8192), 0o644);
  const link = path.join(fx.dir, "capsule", ".murmur", "current");
  fs.symlinkSync("artifacts/murmur/x/0.1.0", link);
  put(path.join(fx.dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  put(path.join(fx.dir, "board", "content.db"), randomBytes(64));
  put(path.join(fx.dir, "docs", "card-1", "a.md"), "# a\n");
  put(path.join(fx.dir, ".preset-install.json"), "{}\n");

  const tmp = useEmptyTmp();
  const prepared = await prepareProveRun({
    source: { kind: "plain", dir: fx.dir, presetFile: fx.presetFile },
    files: null,
    cwd: fx.dir,
    nexusVersion: NEXUS_VERSION,
    warn: noWarn,
  });
  assert.ok(prepared.ok, prepared.ok ? "" : prepared.lines.join("\n"));
  const run = prepared.run;
  try {
    assert.ok(run.root.startsWith(`${tmp}${path.sep}nexus-prove-`), run.root);
    for (const src of [store, wasm]) {
      const copied = path.join(run.copyDir, path.relative(fx.dir, src));
      assert.ok(fs.existsSync(copied), copied);
      assert.ok(fs.readFileSync(copied).equals(fs.readFileSync(src)), copied);
      assert.equal(fs.statSync(copied).mode & 0o7777, fs.statSync(src).mode & 0o7777, copied);
    }
    // A symlink in a store is copied as a symlink, its target text as it is.
    const copiedLink = path.join(run.copyDir, "capsule", ".murmur", "current");
    assert.ok(fs.lstatSync(copiedLink).isSymbolicLink());
    assert.equal(fs.readlinkSync(copiedLink), "artifacts/murmur/x/0.1.0");
    for (const gone of [".git", "board", "docs", ".preset-install.json"]) {
      assert.equal(fs.existsSync(path.join(run.copyDir, gone)), false, gone);
    }
  } finally {
    fs.rmSync(run.root, { recursive: true, force: true });
  }
  assert.deepEqual(listAll(tmp), []);
});

test("S13: a package's copy holds its rendered files and its .murmur/ stores as they are; preset install's file list still has no .murmur", async () => {
  const text = stringifyYaml({
    version: 2,
    name: "__NAME__",
    mode: "transit",
    workspace_provider: { type: "tmpdir" },
    deliverable_kinds: [{ name: "doc" }],
    card_fields: [{ name: "topic", type: "text" }],
    stages: FOUR_STAGES,
  }).replace("__NAME__", `"{{ param.greeting }}"`);
  const fx = makeProvePackage({
    stages: FOUR_STAGES,
    cards: { hello: CANARY },
    presetText: text,
    package: { name: "store-pkg", parameters: [{ name: "greeting", type: "text", question: "What greeting?" }] },
  });
  const store = path.join(fx.dir, "capsule", ".murmur", "store");
  // Held as it is, never rendered: a placeholder in a store stays a placeholder.
  put(store, Buffer.concat([randomBytes(2048), Buffer.from("{{ param.greeting }}"), randomBytes(16)]));

  const resolved = resolveProveSource(fx.dir, ".");
  assert.ok(resolved.ok && resolved.source.kind === "package", resolved.ok ? resolved.source.kind : resolved.lines.join("\n"));
  const source = resolved.source;
  if (source.kind !== "package") return;
  const rendered = await renderPackageSource(source.pkg, new Map([["greeting", "hello"]]), { projectDir: fx.dir });
  assert.ok(rendered.ok, rendered.ok ? "" : rendered.lines.join("\n"));

  const tmp = useEmptyTmp();
  const prepared = await prepareProveRun({ source, files: rendered.files, cwd: fx.dir, nexusVersion: NEXUS_VERSION, warn: noWarn });
  assert.ok(prepared.ok, prepared.ok ? "" : prepared.lines.join("\n"));
  const run = prepared.run;
  try {
    const copied = path.join(run.copyDir, "capsule", ".murmur", "store");
    assert.ok(fs.existsSync(copied), copied);
    assert.ok(fs.readFileSync(copied).equals(fs.readFileSync(store)));
    assert.match(fs.readFileSync(run.runPresetFile, "utf8"), /^name: "?hello"?$/m);
    assert.equal(fs.existsSync(path.join(run.copyDir, "package.yaml")), false, "the copy is the rendered preset, not the package");
  } finally {
    fs.rmSync(run.root, { recursive: true, force: true });
  }
  assert.deepEqual(listAll(tmp), []);

  const listed = listPackageFiles(fx.dir);
  assert.deepEqual(
    listed.files.filter((f) => f.rel.split("/").includes(".murmur")).map((f) => f.rel),
    [],
  );
});

test("S14: a --live judge roster's lead finds the project store beside its manifest in the copy", async () => {
  const copyDir = path.join(freshDir("nexus-prove-research-"), "research");
  fs.cpSync(RESEARCH, copyDir, { recursive: true });
  // A plain preset, as `preset install` leaves one: no package.yaml, so prove installs nothing.
  fs.rmSync(path.join(copyDir, "package.yaml"));
  const source = path.join(copyDir, "capsules", "editor-agent", ".murmur", "store");
  put(source, randomBytes(4096));
  const expected = fs.readFileSync(source);

  const j = standInJudge();
  const seen: (Buffer | null)[] = [];
  const proveLauncher: RunLauncher = {
    async launchFormation(req: FormationLaunchRequest) {
      const lead = readRoster(path.join(req.rosterDir, "roster.yaml")).entry;
      const store = lead.form === "source" ? path.join(lead.folder, ".murmur", "store") : null;
      seen.push(store !== null && fs.existsSync(store) ? fs.readFileSync(store) : null);
      return j.launcher.launchFormation(req);
    },
  };

  const tmp = useEmptyTmp();
  const run = await prove(copyDir, [".", "--live"], { proveLauncher, proveReports: j.store.reader });
  assert.equal(run.code, 0, run.out + run.err);
  assert.equal(j.launches(), 4);
  assert.equal(seen.length, 4);
  for (const bytes of seen) assert.ok(bytes !== null && bytes.equals(expected), "the judge's store is missing or differs from the source's");
  for (const m of j.manifests) assert.ok(m.startsWith(`${tmp}${path.sep}nexus-prove-`), m);
  assert.deepEqual(listAll(tmp), []);
});
