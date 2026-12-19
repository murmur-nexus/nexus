// `nexus skills add` and `nexus skills rm`, run in-process against a stand-in `mur`
// serving `install` and `list`. Every refusal leaves murmur.yaml byte-identical.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { SKILLS_USAGE, runSkillsCli } from "../src/skillsCli.js";
import { buildManifestYaml } from "../src/manifestTemplate.js";
import type { DefaultArtifactName } from "../src/artifactNames.js";
import { installMurStub } from "./support/murStub.js";
import type { InstalledMurStub } from "./support/murStub.js";

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const VERSIONS: Readonly<Partial<Record<DefaultArtifactName, string>>> = {
  "murmur/driver-anthropic": "0.10.0",
  "murmur/tool-read": "0.1.0",
  "murmur/tool-write": "0.1.0",
  "murmur/tool-edit": "0.1.0",
  "murmur/tool-find": "0.1.0",
  "murmur/hook-compact": "0.8.0",
  "murmur/hook-diff-summary": "0.13.0",
  "murmur/tool-corpus": "0.3.0",
  "murmur/tool-nexus-trigger": "0.1.0",
};
const GENERATED = buildManifestYaml({ name: "probe", model: "anthropic", artifactVersions: VERSIONS });

function project(manifest: string | null = GENERATED): { dir: string; manifestPath: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skillscli-")));
  roots.push(dir);
  const manifestPath = path.join(dir, "murmur.yaml");
  if (manifest !== null) fs.writeFileSync(manifestPath, manifest);
  return { dir, manifestPath };
}

async function run(argv: string[], cwd: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => { out += c; });
  stderr.on("data", (c) => { err += c; });
  const code = await runSkillsCli(argv, { cwd, env: process.env, stdout, stderr });
  return { code, out, err };
}

async function withStub(body: (stub: InstalledMurStub) => Promise<void>): Promise<void> {
  const stub = installMurStub();
  try {
    await body(stub);
  } finally {
    stub.restore();
  }
}

const REVIEW_NOTES_ITEM = '  - name: murmur/review-notes\n    runtime: skill\n    version: "0.3.1"\n';

/** GENERATED with the review-notes item after the last artifact item, before the blank line that precedes capabilities:. */
function withReviewNotes(text: string): string {
  const at = text.indexOf("\ncapabilities:\n");
  return `${text.slice(0, at)}${REVIEW_NOTES_ITEM}${text.slice(at)}`;
}

describe("S6: skills add installs, reads the pin and declares it", () => {
  test("add murmur/review-notes: install then list in the project folder, exactly the item spliced in, two lines", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      stub.setInstall("murmur/review-notes", { name: "murmur/review-notes", version: "0.3.1", runtime: "skill" });
      const { code, out, err } = await run(["add", "murmur/review-notes"], dir);
      assert.equal(code, 0, err);
      assert.deepEqual(stub.calls(), [["install", "murmur/review-notes"], ["list"]]);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), withReviewNotes(GENERATED));
      assert.equal(
        out,
        `Declared murmur/review-notes 0.3.1 (runtime: skill) in ${manifestPath}, the version murmur.lock pinned.\n`
          + "Restart the capsule to offer it to the model; in nexus, /review-notes sends it.\n",
      );
      assert.ok(err.includes("Installed murmur/review-notes@0.3.1"), "mur's output passes through to stderr");
    }));

  test("add local/greet-probe@0.1.0 passes the reference to install unchanged and declares 0.1.0", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project('name: probe\nversion: "0.1.0"\nartifacts: []\n');
      stub.setInstall("local/greet-probe@0.1.0", { name: "local/greet-probe", version: "0.1.0", runtime: "skill" });
      const { code, err } = await run(["add", "local/greet-probe@0.1.0"], dir);
      assert.equal(code, 0, err);
      assert.deepEqual(stub.calls()[0], ["install", "local/greet-probe@0.1.0"]);
      assert.equal(
        fs.readFileSync(manifestPath, "utf8"),
        'name: probe\nversion: "0.1.0"\nartifacts:\n  - name: local/greet-probe\n    runtime: skill\n    version: "0.1.0"\n',
      );
    }));

  test("--manifest from a sub folder installs in the manifest's folder", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      const sub = path.join(dir, "src");
      fs.mkdirSync(sub);
      stub.setInstall("murmur/review-notes", { name: "murmur/review-notes", version: "0.3.1", runtime: "skill" });
      const { code, err } = await run(["add", "murmur/review-notes", "--manifest", "../murmur.yaml"], sub);
      assert.equal(code, 0, err);
      assert.ok(fs.existsSync(path.join(dir, "murmur.lock")));
      assert.equal(fs.existsSync(path.join(sub, "murmur.lock")), false);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), withReviewNotes(GENERATED));
    }));
});

describe("S7: every refusal leaves murmur.yaml byte-identical", () => {
  const unchanged = (manifestPath: string, before: string) => assert.equal(fs.readFileSync(manifestPath, "utf8"), before);

  test("an install failure: exit 1, murmur.yaml was not changed", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      stub.setInstall("local/nope@0.1.0", {
        exit: 1,
        stderr: "error[E-REG-001]: artifact local/nope@0.1.0 is not in the store, and no source serves the 'local' scope\n",
      });
      const { code, err } = await run(["add", "local/nope@0.1.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("error[E-REG-001]: artifact local/nope@0.1.0 is not in the store"), "mur's output is shown");
      assert.ok(err.includes(`mur install local/nope@0.1.0 exited 1; ${manifestPath} was not changed.`), err);
      assert.ok(err.includes("murmur.yaml was not changed"));
      unchanged(manifestPath, GENERATED);
    }));

  test("a tool runtime: exit 1, mur installed and pinned it, nexus declared nothing", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      stub.setInstall("murmur/tool-git", { name: "murmur/tool-git", version: "0.2.0", runtime: "tool" });
      const { code, err } = await run(["add", "murmur/tool-git"], dir);
      assert.equal(code, 1);
      assert.ok(
        err.includes("murmur/tool-git 0.2.0 has runtime tool, not skill: mur installed murmur/tool-git 0.2.0 and pinned it in murmur.lock, but nexus declared nothing."),
        err,
      );
      unchanged(manifestPath, GENERATED);
    }));

  test("no pin in murmur.lock, and no row in mur list: exit 1 each", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      stub.setInstall("local/quiet@1.0.0", { exit: 0 });
      let result = await run(["add", "local/quiet@1.0.0"], dir);
      assert.equal(result.code, 1);
      assert.ok(result.err.includes("pins no version of local/quiet"), result.err);
      fs.writeFileSync(path.join(dir, "murmur.lock"), "lock_version: 3\nartifacts:\n- name: local/quiet\n  resolved_version: 1.0.0\n");
      result = await run(["add", "local/quiet@1.0.0"], dir);
      assert.equal(result.code, 1);
      assert.ok(result.err.includes("mur list does not show local/quiet 1.0.0 in the project store"), result.err);
      unchanged(manifestPath, GENERATED);
    }));

  test("already declared: exit 1 before mur runs", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      const { code, err } = await run(["add", "murmur/tool-read@0.2.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("murmur/tool-read is already declared"), err);
      assert.ok(err.includes("version 0.1.0, runtime tool"), err);
      assert.ok(err.includes("nexus skills rm"), err);
      assert.deepEqual(stub.calls(), []);
      unchanged(manifestPath, GENERATED);
    }));

  test("a bare source: skill already holds the tool name: exit 1 before mur runs (E-CAP-020)", () =>
    withStub(async (stub) => {
      const manifest = 'name: probe\nversion: "0.1.0"\nartifacts:\n  - name: notes\n    runtime: skill\n    source: ./skills/notes/\n';
      const { dir, manifestPath } = project(manifest);
      const { code, err } = await run(["add", "local/notes@0.1.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("notes (version local source, runtime skill) is declared"), err);
      assert.ok(err.includes("under the tool name notes, which local/notes would share"), err);
      assert.ok(err.includes("E-CAP-020"), err);
      assert.ok(err.includes("run nexus skills rm notes first"), err);
      assert.ok(err.includes(`${manifestPath} was not changed.`), err);
      assert.deepEqual(stub.calls(), []);
      unchanged(manifestPath, manifest);
    }));

  test("a tool already holds the tool name: exit 1 before mur runs (E-CAP-020)", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      const { code, err } = await run(["add", "local/tool-read@0.1.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("murmur/tool-read (version 0.1.0, runtime tool) is declared"), err);
      assert.ok(err.includes("under the tool name tool-read, which local/tool-read would share"), err);
      assert.ok(err.includes("remove murmur/tool-read from the manifest first"), err);
      assert.ok(!err.includes("nexus skills rm"), err);
      assert.deepEqual(stub.calls(), []);
      unchanged(manifestPath, GENERATED);
    }));

  test("a reference without a scope, or with two versions: exit 2, no mur", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      for (const ref of ["review-notes", "a/b@1@2"]) {
        const { code, err } = await run(["add", ref], dir);
        assert.equal(code, 2, ref);
        assert.ok(err.includes(`${ref} is not a <scope>/<name>[@<version>] reference`), err);
      }
      assert.deepEqual(stub.calls(), []);
      unchanged(manifestPath, GENERATED);
    }));

  test("no manifest: exit 1", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project(null);
      const { code, err } = await run(["add", "local/x@0.1.0"], dir);
      assert.equal(code, 1);
      assert.equal(err, `nexus skills: no murmur.yaml at ${manifestPath}; run nexus here once to create one, or pass --manifest\n`);
      assert.deepEqual(stub.calls(), []);
      assert.equal(fs.existsSync(manifestPath), false);
    }));

  test("no mur on $PATH: exit 1", async () => {
    const { dir, manifestPath } = project();
    const saved = process.env.PATH;
    process.env.PATH = path.join(dir, "no-bin-here");
    try {
      const { code, err } = await run(["add", "local/x@0.1.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("mur install local/x@0.1.0 could not run: mur is not on $PATH."), err);
    } finally {
      process.env.PATH = saved;
    }
    unchanged(manifestPath, GENERATED);
  });

  test("a non-empty [ … ] artifacts: list: exit 1 before mur runs", () =>
    withStub(async (stub) => {
      const before = "name: probe\nartifacts: [{ name: murmur/tool-read, runtime: tool, version: \"0.1.0\" }]\n";
      const { dir, manifestPath } = project(before);
      const { code, err } = await run(["add", "local/x@0.1.0"], dir);
      assert.equal(code, 1);
      assert.ok(err.includes("[ … ] list"), err);
      assert.deepEqual(stub.calls(), []);
      unchanged(manifestPath, before);
    }));
});

describe("S8: skills rm removes exactly the declaration", () => {
  test("by bare and by scoped name: the pre-add bytes back, two lines, no mur, murmur.lock unchanged", () =>
    withStub(async (stub) => {
      const { dir, manifestPath } = project();
      stub.setInstall("murmur/review-notes", { name: "murmur/review-notes", version: "0.3.1", runtime: "skill" });
      for (const name of ["review-notes", "murmur/review-notes"]) {
        assert.equal((await run(["add", "murmur/review-notes"], dir)).code, 0);
        const lock = fs.readFileSync(path.join(dir, "murmur.lock"), "utf8");
        const callsBefore = stub.calls().length;
        const { code, out, err } = await run(["rm", name], dir);
        assert.equal(code, 0, err);
        assert.equal(fs.readFileSync(manifestPath, "utf8"), GENERATED, name);
        assert.equal(
          out,
          `Removed murmur/review-notes from ${manifestPath}. It stays installed: mur's store and murmur.lock are unchanged.\n`
            + "Restart the capsule to stop offering it to the model.\n",
        );
        assert.equal(stub.calls().length, callsBefore, "rm runs no mur command");
        assert.equal(fs.readFileSync(path.join(dir, "murmur.lock"), "utf8"), lock);
      }
    }));

  test("rm of a tool, of nothing declared, and of an ambiguous bare name: exit 1 each, unchanged", () =>
    withStub(async (stub) => {
      const dup = 'artifacts:\n  - name: a/dup\n    runtime: skill\n    version: "1"\n  - name: b/dup\n    runtime: skill\n    version: "2"\n  - name: murmur/tool-read\n    runtime: tool\n    version: "0.1.0"\n';
      const { dir, manifestPath } = project(dup);
      let result = await run(["rm", "tool-read"], dir);
      assert.equal(result.code, 1);
      assert.ok(result.err.includes("nexus skills rm removes only skill artifacts"), result.err);
      result = await run(["rm", "nothing-here"], dir);
      assert.equal(result.code, 1);
      assert.equal(result.err, `nexus skills: no skill artifact named nothing-here is declared in ${manifestPath}\n`);
      result = await run(["rm", "dup"], dir);
      assert.equal(result.code, 1);
      assert.ok(result.err.includes("a/dup, b/dup"), result.err);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), dup);
      assert.deepEqual(stub.calls(), []);
    }));

  test("removing the last skill leaves artifacts: []", () =>
    withStub(async () => {
      const { dir, manifestPath } = project('name: probe\nartifacts:\n  - name: local/only\n    runtime: skill\n    version: "0.1.0"\n');
      const { code } = await run(["rm", "only"], dir);
      assert.equal(code, 0);
      assert.equal(fs.readFileSync(manifestPath, "utf8"), "name: probe\nartifacts: []\n");
    }));
});

describe("usage and exit codes", () => {
  test("no verb, --help, -h and help print the usage and exit 0", async () => {
    for (const argv of [[], ["--help"], ["-h"], ["help"], ["add", "--help"]]) {
      const { code, out } = await run(argv, os.tmpdir());
      assert.equal(code, 0, argv.join(" "));
      assert.equal(out, SKILLS_USAGE);
    }
  });

  test("an unknown verb, flag or extra argument exits 2, naming it, with the usage on stderr", async () => {
    const cases: [string[], string][] = [
      [["ls"], "nexus skills: unknown command ls"],
      [["add", "--force", "a/b"], "nexus skills add: unknown flag --force"],
      [["rm", "a", "b"], "nexus skills rm: unexpected argument b"],
      [["add"], "nexus skills add: missing <scope>/<name>[@<version>]"],
      [["rm", "--manifest"], "nexus skills rm: --manifest needs a path"],
    ];
    for (const [argv, first] of cases) {
      const { code, err, out } = await run(argv, os.tmpdir());
      assert.equal(code, 2, argv.join(" "));
      assert.equal(out, "");
      assert.ok(err.startsWith(`${first}\n`), err);
      assert.ok(err.endsWith(SKILLS_USAGE));
    }
  });
});
