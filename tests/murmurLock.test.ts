import { test } from "node:test";
import assert from "node:assert/strict";

import { readLockedVersions } from "../src/murmurLock.js";

const LOCK = `lock_version: 3
artifacts:
- name: murmur/tool-editor
  resolved_version: 0.6.0
  sha256:
    any: 0a1b2c
  origin: operator
  owner_id: 190196424
- name: murmur/tool-code-graph
  resolved_version: 0.2.0
  sha256:
    platforms:
      linux-x86_64: 3d4e5f
      darwin-aarch64: 6a7b8c
  origin: operator
  owner_id: 190196424
- name: ana/tool-x
  resolved_version: '1.0'
  sha256:
    any: abc
- name: murmur/tool-github
  resolved_version: "2.0.0"
  sha256:
    any: def
  origin: operator
`;

test("maps each entry's name to its resolved_version, any or platform-tagged, quoted or not", () => {
  assert.deepEqual(
    [...readLockedVersions(LOCK)],
    [
      ["murmur/tool-editor", "0.6.0"],
      ["murmur/tool-code-graph", "0.2.0"],
      ["ana/tool-x", "1.0"],
      ["murmur/tool-github", "2.0.0"],
    ],
  );
});

test("reads list items that are indented under artifacts:", () => {
  const indented = `lock_version: 3
artifacts:
  - name: murmur/tool-editor
    resolved_version: 0.6.0
    sha256:
      any: 0a1b2c
  - name: murmur/hook-compact
    resolved_version: 0.8.0
`;
  assert.deepEqual(
    [...readLockedVersions(indented)],
    [
      ["murmur/tool-editor", "0.6.0"],
      ["murmur/hook-compact", "0.8.0"],
    ],
  );
});

test("skips an entry with no resolved_version", () => {
  const lock = `lock_version: 3
artifacts:
- name: murmur/tool-editor
  sha256:
    any: 0a1b2c
- name: murmur/tool-corpus
  resolved_version: 0.3.0
`;
  assert.deepEqual([...readLockedVersions(lock)], [["murmur/tool-corpus", "0.3.0"]]);
});

test("reads a resolved_version that comes before name", () => {
  const lock = `artifacts:\n- resolved_version: 0.3.0\n  name: murmur/tool-corpus\n`;
  assert.equal(readLockedVersions(lock).get("murmur/tool-corpus"), "0.3.0");
});

test("ignores keys outside the artifacts list", () => {
  const lock = `lock_version: 3\nother:\n- name: not/an-artifact\n  resolved_version: 9.9.9\nartifacts: []\n`;
  assert.equal(readLockedVersions(lock).size, 0);
});

test("an empty string gives an empty map", () => {
  assert.equal(readLockedVersions("").size, 0);
});
