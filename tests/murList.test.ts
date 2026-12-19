// `mur list`'s table, read by its header, and the one run that prints it.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MUR_LIST_UNREADABLE, parseMurListTable, readMurList } from "../src/murList.js";
import { installMurStub } from "./support/murStub.js";

// The table `mur list --all` printed in a scratch HOME, recorded verbatim.
const RECORDED_ALL = `STORE    NAME                    VERSION  RUNTIME  PLATFORMS
project  local/greet-probe-0411  0.1.0    skill    —
global   local/greet-probe-0411  0.1.0    skill    —
`;

describe("parseMurListTable", () => {
  test("the recorded --all table: two rows, each with its store", () => {
    assert.deepEqual(parseMurListTable(RECORDED_ALL, "project"), {
      ok: true,
      rows: [
        { store: "project", name: "local/greet-probe-0411", version: "0.1.0", runtime: "skill" },
        { store: "global", name: "local/greet-probe-0411", version: "0.1.0", runtime: "skill" },
      ],
    });
  });

  test("the same rows without STORE take the default store", () => {
    const table = `NAME                    VERSION  RUNTIME  PLATFORMS
local/greet-probe-0411  0.1.0    skill    —
murmur/tool-read        0.6.0    tool     —
`;
    assert.deepEqual(parseMurListTable(table, "global"), {
      ok: true,
      rows: [
        { store: "global", name: "local/greet-probe-0411", version: "0.1.0", runtime: "skill" },
        { store: "global", name: "murmur/tool-read", version: "0.6.0", runtime: "tool" },
      ],
    });
  });

  test("No artifacts found. is no rows", () => {
    assert.deepEqual(parseMurListTable("No artifacts found.\n", "project"), { ok: true, rows: [] });
  });

  test("CONTRACTS and PLATFORMS holding \", \" leave name, version and runtime right", () => {
    const table = `STORE    NAME              VERSION  RUNTIME  PLATFORMS                    CONTRACTS
global   murmur/tool-read  0.6.0    tool     linux-x86_64, macos-aarch64  murmur:tool/read@1, murmur:fs@2
project  local/notes       1.2.3    skill    —                            —
`;
    assert.deepEqual(parseMurListTable(table, "project"), {
      ok: true,
      rows: [
        { store: "global", name: "murmur/tool-read", version: "0.6.0", runtime: "tool" },
        { store: "project", name: "local/notes", version: "1.2.3", runtime: "skill" },
      ],
    });
  });

  test("a header without NAME, VERSION and RUNTIME is refused", () => {
    assert.deepEqual(parseMurListTable("FOO BAR\n1 2\n", "project"), { ok: false, error: MUR_LIST_UNREADABLE });
  });

  test("a row with too few tokens is skipped", () => {
    const table = "NAME  VERSION  RUNTIME  PLATFORMS\nlocal/a  0.1.0\nlocal/b  0.2.0  skill  —\n";
    assert.deepEqual(parseMurListTable(table, "project"), {
      ok: true,
      rows: [{ store: "project", name: "local/b", version: "0.2.0", runtime: "skill" }],
    });
  });
});

describe("readMurList", () => {
  const dirs: string[] = [];
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  test("runs mur list --all once in its folder and reads both stores", () => {
    const stub = installMurStub();
    try {
      const project = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-murlist-"));
      dirs.push(project);
      stub.setList(project, [{ name: "local/a", version: "0.1.0", runtime: "skill" }]);
      stub.setList("global", [{ name: "local/b", version: "0.2.0", runtime: "skill" }]);
      const listed = readMurList({ cwd: project, env: process.env, all: true });
      assert.deepEqual(listed, {
        ok: true,
        rows: [
          { store: "project", name: "local/a", version: "0.1.0", runtime: "skill" },
          { store: "global", name: "local/b", version: "0.2.0", runtime: "skill" },
        ],
      });
      assert.deepEqual(stub.calls(), [["list", "--all"]]);
      assert.deepEqual(readMurList({ cwd: project, env: process.env, all: false }), {
        ok: true,
        rows: [{ store: "project", name: "local/a", version: "0.1.0", runtime: "skill" }],
      });
    } finally {
      stub.restore();
    }
  });

  test("a failing mur list is an error naming mur list and carrying its stderr", () => {
    const stub = installMurStub({ commands: { list: { exit: 1, stderr: "error[E-X-001]: boom\n" } } });
    try {
      assert.deepEqual(readMurList({ cwd: os.tmpdir(), env: process.env, all: true }), {
        ok: false,
        error: "mur list --all exited 1: error[E-X-001]: boom",
      });
    } finally {
      stub.restore();
    }
  });

  test("no mur on $PATH is an error naming mur list", () => {
    const listed = readMurList({ cwd: os.tmpdir(), env: { PATH: "/nonexistent" }, all: true });
    assert.deepEqual(listed, { ok: false, error: "mur list --all could not run: mur is not on $PATH" });
  });
});
