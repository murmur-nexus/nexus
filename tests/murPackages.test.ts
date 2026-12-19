// Which WIT packages the mur on PATH serves, read from `mur version --json`'s `packages`.
// The browser offer that depends on murmur:process is in browserDetect.test.ts.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MUR_PROCESS_PACKAGE, parseMurPackages, readMurPackages } from "../src/murPackages.js";
import { installMurStub } from "./support/murStub.js";
import { MUR_VERSION_WITH_PROCESS, MUR_VERSION_WITHOUT_PROCESS } from "./fixtures/murVersionPackages.js";

describe("parseMurPackages", () => {
  test("a report that lists murmur:process", () => {
    const r = parseMurPackages(MUR_VERSION_WITH_PROCESS);
    assert.ok(r.ok);
    assert.ok(r.packages.has(MUR_PROCESS_PACKAGE));
    assert.ok(r.packages.has("murmur:tool"));
  });

  test("a report that does not", () => {
    const r = parseMurPackages(MUR_VERSION_WITHOUT_PROCESS);
    assert.ok(r.ok);
    assert.ok(!r.packages.has(MUR_PROCESS_PACKAGE));
    assert.ok(r.packages.has("murmur:tool"));
  });

  test("no packages key serves nothing; malformed entries are skipped", () => {
    const none = parseMurPackages('{"mur_version":"x"}');
    assert.ok(none.ok);
    assert.equal(none.packages.size, 0);
    const odd = parseMurPackages('{"packages":[{"package":"murmur:process"},{"version":"1"},null,"murmur:shell",{"package":7}]}');
    assert.ok(odd.ok);
    assert.deepEqual([...odd.packages], ["murmur:process"]);
  });

  test("not JSON, not an object, or packages not a list: refused, naming the problem", () => {
    assert.deepEqual(parseMurPackages("murmur-cli 1"), { ok: false, error: "mur version --json printed something that is not JSON" });
    assert.deepEqual(parseMurPackages("[]"), { ok: false, error: "mur version --json printed JSON that is not an object" });
    assert.deepEqual(parseMurPackages("null"), { ok: false, error: "mur version --json printed JSON that is not an object" });
    assert.deepEqual(parseMurPackages('{"packages":"murmur:process"}'), {
      ok: false,
      error: 'mur version --json printed a "packages" that is not a list',
    });
  });
});

// The stub is a node script; on a heavily loaded host it can take longer than the
// production default to answer, so these calls wait longer.
const STUB_TIMEOUT = { timeoutMs: 60_000 };

describe("readMurPackages with the stub mur", () => {
  test("reads the stub's packages", (t) => {
    const stub = installMurStub({ servedPackages: [{ package: MUR_PROCESS_PACKAGE, version: "0.1.0" }] });
    t.after(() => stub.restore());
    const r = readMurPackages(STUB_TIMEOUT);
    assert.ok(r.ok);
    assert.deepEqual([...r.packages], [MUR_PROCESS_PACKAGE]);
  });

  test("the stub's default lists no packages", (t) => {
    const stub = installMurStub();
    t.after(() => stub.restore());
    const r = readMurPackages(STUB_TIMEOUT);
    assert.ok(r.ok);
    assert.equal(r.packages.size, 0);
  });

  test("a mur that exits non-zero", (t) => {
    const stub = installMurStub({ versionJson: { exit: 2, stderr: "error: unrecognized subcommand 'version'\n" } });
    t.after(() => stub.restore());
    assert.deepEqual(readMurPackages(STUB_TIMEOUT), { ok: false, error: "mur version --json exited 2: error: unrecognized subcommand 'version'" });
  });

  test("no mur on PATH", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-no-mur-"));
    try {
      assert.deepEqual(readMurPackages({ env: { PATH: empty } }), {
        ok: false,
        error: "mur version --json could not run: mur is not on $PATH",
      });
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
});
