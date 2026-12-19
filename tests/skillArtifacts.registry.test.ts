// The skill-artifacts provider in a real registry, with a stand-in `mur` serving
// `mur list`: what `/` reaches, what it lists as unreachable, and when it asks mur.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import type { CommandContext } from "../src/components/commandRegistry.js";
import { skillArtifactsProvider } from "../src/skillArtifacts.js";
import { runSlashCli } from "../src/slashCli.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { installMurStub } from "./support/murStub.js";
import type { InstalledMurStub, MurStubOptions } from "./support/murStub.js";

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

const MANIFEST = `name: probe
version: "0.1.0"

artifacts:
  - name: local/greet-probe
    runtime: skill
    version: "0.1.0"
  - name: murmur/tool-read
    runtime: tool
    version: "0.6.0"
  - name: notes
    runtime: skill
    source: ./skills/notes/
`;

function project(manifest = MANIFEST): { dir: string; manifestPath: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skillart-reg-")));
  roots.push(dir);
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, manifest);
  fs.mkdirSync(path.join(dir, "skills", "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "skills", "notes", "SKILL.md"),
    "---\nname: notes\ndescription: Takes notes on what the person names.\nmetadata:\n  version: \"0.1.0\"\n---\nTake notes on $ARGUMENTS\n",
  );
  return { dir, manifestPath };
}

function withStub(opts: MurStubOptions, body: (stub: InstalledMurStub) => Promise<void> | void): Promise<void> | void {
  const stub = installMurStub(opts);
  let result: Promise<void> | void;
  try {
    result = body(stub);
  } catch (err) {
    stub.restore();
    throw err;
  }
  if (result instanceof Promise) return result.finally(() => stub.restore());
  stub.restore();
}

function registry(dir: string, manifestPath: string | undefined): SlashRegistry {
  return new SlashRegistry(
    { cwd: dir, home: dir, env: process.env, config: DEFAULT_CONFIG, ...(manifestPath ? { manifestPath } : {}) },
    [builtinSlashProvider, skillArtifactsProvider],
  );
}

const listCalls = (stub: InstalledMurStub) => stub.calls().filter((argv) => argv[0] === "list");

function helpText(reg: SlashRegistry): string {
  const said: string[] = [];
  const ctx = {
    showSystemMessage: (text: string) => { said.push(text); },
    openConfig: () => {},
    listEntries: () => reg.entries(),
  } as unknown as CommandContext;
  reg.lookup("help")!.run([], ctx);
  return said.join("\n");
}

describe("S3: a declared, installed skill artifact is reachable", () => {
  test("/greet-probe and /murmur:greet-probe, /notes from its source, not tool-read; one mur list, again only when murmur.lock changes", () =>
    withStub({}, (stub) => {
      const { dir, manifestPath } = project();
      stub.setList(dir, [
        { name: "local/greet-probe", version: "0.1.0", runtime: "skill" },
        { name: "murmur/tool-read", version: "0.6.0", runtime: "tool" },
      ]);
      const reg = registry(dir, manifestPath);

      const greet = reg.lookup("greet-probe");
      assert.ok(greet);
      assert.equal(reg.lookup("murmur:greet-probe"), greet);
      assert.deepEqual(greet.addresses, ["greet-probe", "murmur:greet-probe"]);
      assert.equal(greet.kind, "skill artifact");
      assert.equal(greet.source, "murmur");
      assert.equal(greet.scope, "project");
      assert.equal(greet.rank, 150);
      assert.equal(greet.path, manifestPath);

      const notes = reg.lookup("notes");
      assert.ok(notes);
      assert.equal(notes.path, path.join(dir, "skills", "notes"));
      assert.match(notes.description, /local source/);

      assert.equal(reg.lookup("tool-read"), undefined);
      assert.equal(reg.lookup("murmur:tool-read"), undefined);
      assert.deepEqual(reg.takeNewWarnings(), []);
      assert.deepEqual(listCalls(stub), [["list", "--all"]]);

      assert.equal(reg.refresh(), false, "nothing changed: nothing listed");
      assert.equal(listCalls(stub).length, 1);

      fs.writeFileSync(path.join(dir, "murmur.lock"), "lock_version: 3\nartifacts:\n- name: local/greet-probe\n  resolved_version: 0.1.0\n");
      assert.equal(reg.refresh(), true, "a rewritten murmur.lock lists again");
      assert.equal(listCalls(stub).length, 2);
    }));
});

describe("S4: installed skill artifacts the manifest does not declare are listed, never reached", () => {
  const setup = (stub: InstalledMurStub) => {
    const { dir, manifestPath } = project();
    stub.setList(dir, [
      { name: "local/greet-probe", version: "0.1.0", runtime: "skill" },
      { name: "local/dropped", version: "0.1.0", runtime: "skill" },
    ]);
    stub.setList("global", [{ name: "local/other-skill", version: "0.2.0", runtime: "skill" }]);
    return { dir, manifestPath };
  };

  test("in the registry: addresses [], an unreachable reason and add line, out of clashes and /help", () =>
    withStub({}, (stub) => {
      const { dir, manifestPath } = setup(stub);
      const reg = registry(dir, manifestPath);
      for (const address of ["other-skill", "murmur:other-skill", "dropped", "murmur:dropped"]) {
        assert.equal(reg.lookup(address), undefined, address);
      }
      const other = reg.entries().find((e) => e.name === "other-skill");
      const dropped = reg.entries().find((e) => e.name === "dropped");
      assert.ok(other && dropped);
      assert.deepEqual(other.addresses, []);
      assert.equal(other.scope, "user");
      assert.deepEqual(other.unreachable, {
        reason: "installed in the global store, not declared in murmur.yaml",
        hint: "nexus skills add local/other-skill@0.2.0",
      });
      assert.deepEqual(dropped.addresses, []);
      assert.equal(dropped.scope, "project");
      assert.deepEqual(dropped.unreachable, {
        reason: "installed in the project store, not declared in murmur.yaml",
        hint: "nexus skills add local/dropped@0.1.0",
      });
      assert.equal(reg.unreachableAt("other-skill"), other);
      assert.equal(reg.unreachableAt("murmur:dropped"), dropped);
      assert.deepEqual(reg.clashes(), []);
      const help = helpText(reg);
      assert.ok(help.includes("/greet-probe — Skill artifact local/greet-probe 0.1.0 · murmur"), help);
      assert.ok(!help.includes("other-skill") && !help.includes("dropped"), help);
    }));

  test("in nexus slash ls: a not reachable by /: section with each add line, and the JSON unreachable field", () =>
    withStub({}, async (stub) => {
      const { dir } = setup(stub);
      const run = async (argv: string[]) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (c) => { out += c; });
        stderr.on("data", (c) => { err += c; });
        const code = await runSlashCli(argv, { cwd: dir, home: dir, env: process.env, config: DEFAULT_CONFIG, stdout, stderr });
        return { code, out, err };
      };

      const table = await run(["ls"]);
      assert.equal(table.code, 0);
      assert.equal(table.err, "");
      assert.match(table.out, new RegExp(`^/greet-probe\\s+skill artifact\\s+murmur\\s+project\\s+${path.join(dir, "murmur.yaml")}$`, "m"));
      assert.match(table.out, /^-\s+skill artifact\s+murmur\s+user\s+-$/m);
      const section = table.out.slice(table.out.indexOf("\nnot reachable by /:\n"));
      assert.ok(section.length > 1, table.out);
      assert.ok(
        section.includes(
          "  dropped  (murmur, project)  installed in the project store, not declared in murmur.yaml\n      nexus skills add local/dropped@0.1.0\n",
        ),
        section,
      );
      assert.ok(
        section.includes(
          "  other-skill  (murmur, user)  installed in the global store, not declared in murmur.yaml\n      nexus skills add local/other-skill@0.2.0\n",
        ),
        section,
      );

      const json = await run(["ls", "--json"]);
      assert.equal(json.code, 0);
      const doc = JSON.parse(json.out) as { entries: { name: string; address: string | null; unreachable: unknown }[] };
      const other = doc.entries.find((e) => e.name === "other-skill");
      assert.deepEqual(other && { address: other.address, unreachable: other.unreachable }, {
        address: null,
        unreachable: { reason: "installed in the global store, not declared in murmur.yaml", hint: "nexus skills add local/other-skill@0.2.0" },
      });
      assert.equal(doc.entries.find((e) => e.name === "greet-probe")?.unreachable, null);

      // From another folder, --manifest names it, and the manifest is shown by its absolute path.
      const elsewhere = path.join(dir, "skills");
      const out = new PassThrough();
      let byFlag = "";
      out.on("data", (c) => { byFlag += c; });
      const code = await runSlashCli(["ls", "--manifest", path.join(dir, "murmur.yaml")], {
        cwd: elsewhere, home: dir, env: process.env, config: DEFAULT_CONFIG, stdout: out, stderr: new PassThrough(),
      });
      assert.equal(code, 0);
      assert.match(byFlag, /^\/greet-probe\s+skill artifact/m);
      assert.ok(byFlag.includes(`not declared in ${path.join(dir, "murmur.yaml")}\n      nexus skills add local/other-skill@0.2.0`), byFlag);
    }));
});

describe("S5: what mur cannot show", () => {
  test("a declared skill missing from both stores is unreachable with hint mur install, and no warning", () =>
    withStub({}, (stub) => {
      const { dir, manifestPath } = project();
      stub.setList(dir, []);
      const reg = registry(dir, manifestPath);
      const greet = reg.entries().find((e) => e.name === "greet-probe");
      assert.ok(greet);
      assert.deepEqual(greet.addresses, []);
      assert.deepEqual(greet.unreachable, { reason: "declared in murmur.yaml but not installed", hint: "mur install" });
      assert.deepEqual(reg.takeNewWarnings(), []);
    }));

  test("a mur list that exits 1: one warning naming mur list, and only source: entries", () =>
    withStub({ commands: { list: { exit: 1, stderr: "error[E-X-001]: store unreadable\n" } } }, (_stub) => {
      const { dir, manifestPath } = project();
      const reg = registry(dir, manifestPath);
      const warnings = reg.takeNewWarnings();
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].path, manifestPath);
      assert.equal(warnings[0].message, "mur list --all exited 1: error[E-X-001]: store unreadable");
      assert.deepEqual(
        reg.entries().filter((e) => e.kind === "skill artifact").map((e) => e.name),
        ["notes"],
      );
    }));

  test("a table nexus cannot read: one warning", () =>
    withStub({ commands: { list: { stdout: "FOO BAR\nx y\n" } } }, () => {
      const { dir, manifestPath } = project();
      const reg = registry(dir, manifestPath);
      assert.deepEqual(reg.takeNewWarnings(), [{ path: manifestPath, message: "mur list printed a table nexus cannot read" }]);
    }));

  test("a manifest that does not parse: one warning naming it, nothing listed from it, no mur list", () =>
    withStub({}, (stub) => {
      const { dir, manifestPath } = project("artifacts: [\n");
      const reg = registry(dir, manifestPath);
      const warnings = reg.takeNewWarnings();
      assert.equal(warnings.length, 1);
      assert.equal(warnings[0].path, manifestPath);
      assert.equal(reg.entries().filter((e) => e.kind === "skill artifact").length, 0);
      assert.deepEqual(listCalls(stub), []);
    }));
});

describe("S10: a window not launched from a manifest", () => {
  test("has no skill artifact entry, and mur list is never run", () =>
    withStub({}, (stub) => {
      const { dir } = project();
      stub.setList(dir, [{ name: "local/greet-probe", version: "0.1.0", runtime: "skill" }]);
      const reg = registry(dir, undefined);
      reg.refresh(true);
      assert.equal(reg.entries().filter((e) => e.kind === "skill artifact").length, 0);
      assert.deepEqual(listCalls(stub), []);
    }));

  test("a manifest path with no file yet (the wizard's) lists nothing and runs no mur list", () =>
    withStub({}, (stub) => {
      const { dir } = project();
      const reg = registry(dir, path.join(dir, "nested", "murmur.yaml"));
      assert.equal(reg.entries().filter((e) => e.kind === "skill artifact").length, 0);
      assert.deepEqual(reg.takeNewWarnings(), []);
      assert.deepEqual(listCalls(stub), []);
    }));
});
