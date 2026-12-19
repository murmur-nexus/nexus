// Reading the host folders murmur's global config lends a launch: the `host_paths` array
// of `mur run --explain-scope --json`, parsed strictly, and the header line drawn from it.
// The command is run directly, on the binary the SDK resolves, whatever schema the `mur`
// lists for it.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { formatHostPathsLine, parseHostPaths, readReportedHostPaths } from "../src/hostPaths.js";
import type { ReportedHostPath } from "../src/hostPaths.js";
import { DOCUMENTED_COMMANDS, installMurStub, type InstalledMurStub } from "./support/murStub.js";

const CARGO_ROW = { path: "/home/me/.cargo", declared: "~/.cargo", access: "read-write", mechanism: "landlock", credential_location: null };
const GH_ROW = {
  path: "/home/me/.config/gh",
  declared: "/home/me/.config/gh",
  access: "read",
  mechanism: "bind",
  credential_location: "~/.config/gh/hosts.yml",
};
const CARGO: ReportedHostPath = { path: "/home/me/.cargo", declared: "~/.cargo", access: "read-write", mechanism: "landlock", credentialLocation: null };
const GH: ReportedHostPath = {
  path: "/home/me/.config/gh",
  declared: "/home/me/.config/gh",
  access: "read",
  mechanism: "bind",
  credentialLocation: "~/.config/gh/hosts.yml",
};

describe("parseHostPaths", () => {
  test("a report without the key lends nothing", () => {
    assert.deepEqual(parseHostPaths({ state_stores: [], configured_artifacts: [] }), { kind: "reported", paths: [] });
  });

  test("an empty list lends nothing", () => {
    assert.deepEqual(parseHostPaths({ host_paths: [] }), { kind: "reported", paths: [] });
  });

  test("two entries are mapped in murmur's order, credential location included", () => {
    assert.deepEqual(parseHostPaths({ host_paths: [CARGO_ROW, GH_ROW] }), { kind: "reported", paths: [CARGO, GH] });
    assert.deepEqual(parseHostPaths({ host_paths: [GH_ROW, CARGO_ROW] }), { kind: "reported", paths: [GH, CARGO] });
  });

  test("a report that is not an object is unavailable", () => {
    for (const scope of [null, [], "text", 3, undefined]) {
      assert.equal(parseHostPaths(scope).kind, "unavailable", JSON.stringify(scope));
    }
  });

  test("host_paths that is not a list is unavailable", () => {
    for (const value of [null, {}, "~/.cargo", 1]) {
      assert.equal(parseHostPaths({ host_paths: value }).kind, "unavailable", JSON.stringify(value));
    }
  });

  test("each malformed element is unavailable, naming its index", () => {
    const malformed: Record<string, unknown>[] = [
      { ...CARGO_ROW, path: "" },
      { ...CARGO_ROW, path: 7 },
      { ...CARGO_ROW, path: undefined },
      { ...CARGO_ROW, declared: "" },
      { ...CARGO_ROW, declared: null },
      { ...CARGO_ROW, access: "write" },
      { ...CARGO_ROW, access: "READ" },
      { ...CARGO_ROW, access: undefined },
      { ...CARGO_ROW, mechanism: null },
      { ...CARGO_ROW, mechanism: undefined },
      { ...CARGO_ROW, credential_location: 3 },
      { ...CARGO_ROW, credential_location: undefined },
    ];
    for (const row of malformed) {
      const report = parseHostPaths({ host_paths: [GH_ROW, row] });
      assert.equal(report.kind, "unavailable", JSON.stringify(row));
      assert.match((report as { reason: string }).reason, /host_paths\[1\]/);
    }
    const notObject = parseHostPaths({ host_paths: ["~/.cargo"] });
    assert.equal(notObject.kind, "unavailable");
    assert.match((notObject as { reason: string }).reason, /host_paths\[0\]/);
  });
});

describe("formatHostPathsLine", () => {
  test("none: no line", () => {
    assert.equal(formatHostPathsLine([]), undefined);
  });

  test("each resolved path and its access, in murmur's order", () => {
    assert.equal(formatHostPathsLine([CARGO]), "host paths: /home/me/.cargo (read-write)");
    assert.equal(formatHostPathsLine([CARGO, GH]), "host paths: /home/me/.cargo (read-write), /home/me/.config/gh (read)");
    assert.equal(formatHostPathsLine([GH, CARGO]), "host paths: /home/me/.config/gh (read), /home/me/.cargo (read-write)");
  });
});

describe("readReportedHostPaths", () => {
  let stubs: InstalledMurStub[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    for (const s of stubs.splice(0).reverse()) s.restore();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function stub(opts: Parameters<typeof installMurStub>[0] = {}): InstalledMurStub {
    const s = installMurStub(opts);
    stubs.push(s);
    return s;
  }
  function project(): { dir: string; manifest: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "nexus-hostpaths-"));
    dirs.push(dir);
    const manifest = path.join(dir, "murmur.yaml");
    writeFileSync(manifest, "name: hp\nversion: 0.1.0\n");
    return { dir, manifest };
  }

  test("asks with --manifest=<absolute> from the given cwd, and --workdir= only when given", async () => {
    const s = stub();
    const { dir, manifest } = project();
    s.setExplainScope(manifest, { hostPaths: [CARGO_ROW] });

    const report = await readReportedHostPaths({ manifestPath: "murmur.yaml", cwd: dir });
    assert.deepEqual(report, { kind: "reported", paths: [CARGO] });
    const withWorkdir = await readReportedHostPaths({ manifestPath: manifest, workdir: dir });
    assert.deepEqual(withWorkdir, { kind: "reported", paths: [CARGO] });

    assert.deepEqual(s.explainScopeCalls(), [
      ["run", "--explain-scope", "--json", `--manifest=${manifest}`],
      ["run", "--explain-scope", "--json", `--manifest=${manifest}`, `--workdir=${dir}`],
    ]);
  });

  test("passes the given env: the HOME mur runs with is the caller's", async () => {
    const s = stub();
    const { dir, manifest } = project();
    await readReportedHostPaths({ manifestPath: manifest, env: { ...process.env, HOME: dir } });
    assert.deepEqual(s.explainScopeHomes(), [dir]);
  });

  test("the default answer and an empty list both report none", async () => {
    const s = stub();
    const { manifest } = project();
    assert.deepEqual(await readReportedHostPaths({ manifestPath: manifest }), { kind: "reported", paths: [] });
    s.setExplainScope(manifest, { hostPaths: [] });
    assert.deepEqual(await readReportedHostPaths({ manifestPath: manifest }), { kind: "reported", paths: [] });
  });

  test("a non-zero exit is unavailable, carrying mur's stderr", async () => {
    const s = stub();
    const { manifest } = project();
    s.setExplainScope(manifest, {
      exit: 1,
      stderr: "error[E-CFG-004]: ~/.murmur/config.yaml: host_paths[0] (~/.cargo): /tmp/x/.cargo does not exist\n",
    });
    const report = await readReportedHostPaths({ manifestPath: manifest });
    assert.equal(report.kind, "unavailable");
    const reason = (report as { reason: string }).reason;
    assert.match(reason, /exited 1/);
    assert.match(reason, /error\[E-CFG-004\]: ~\/\.murmur\/config\.yaml: host_paths\[0\] \(~\/\.cargo\): \/tmp\/x\/\.cargo does not exist$/);
  });

  test("stdout that is not one JSON object is unavailable", async () => {
    stub({ commands: { "run --explain-scope": { exit: 0, stdout: "scope: advisory\n", stderr: "warning[W-SEC-035]: …\n" } } });
    const { manifest } = project();
    const report = await readReportedHostPaths({ manifestPath: manifest });
    assert.equal(report.kind, "unavailable");
    assert.match((report as { reason: string }).reason, /JSON/);
  });

  test("warnings on stderr are ignored when stdout is the report", async () => {
    stub({
      commands: {
        "run --explain-scope": { exit: 0, stdout: JSON.stringify({ host_paths: [GH_ROW] }), stderr: "warning[W-SEC-035]: something\n" },
      },
    });
    const { manifest } = project();
    assert.deepEqual(await readReportedHostPaths({ manifestPath: manifest }), { kind: "reported", paths: [GH] });
  });

  test("a mur binary that is not there is unavailable, and nothing rejects", async () => {
    const { dir, manifest } = project();
    const report = await readReportedHostPaths({ manifestPath: manifest, murBinary: path.join(dir, "no-such-mur") });
    assert.equal(report.kind, "unavailable");
    assert.match((report as { reason: string }).reason, /no-such-mur/);
  });

  test("a mur that lists the command at another schema is read all the same", async () => {
    const s = stub({ servedCommands: { ...DOCUMENTED_COMMANDS, "run --explain-scope --json": 2 } });
    const { manifest } = project();
    s.setExplainScope(manifest, { hostPaths: [CARGO_ROW, GH_ROW] });
    assert.deepEqual(await readReportedHostPaths({ manifestPath: manifest }), { kind: "reported", paths: [CARGO, GH] });
  });
});
