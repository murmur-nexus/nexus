// 49abd454: the grant an operator capsule's files describe, read from its own
// murmur.yaml or the reference grant; what changed since the last init; and
// the board tool's one line per writing verb.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { stringify } from "yaml";

import { DEFAULT_ARTIFACTS, UNPUBLISHED_OPERATOR_SKILL } from "../src/artifactNames.js";
import { BOARD_TOOL_VERBS, BOARD_TOOL_WRITE_LINES } from "../src/transit/boardTool/verbs.js";
import {
  formatGrantChange,
  grantChange,
  grantFromManifest,
  OPERATOR_MOVE_VERBS,
  OPERATOR_VERBS,
  referenceGrant,
} from "../src/transit/operator/grant.js";

const RELAY = DEFAULT_ARTIFACTS.toolTransitBoardRelay;
const SKILL = UNPUBLISHED_OPERATOR_SKILL;
const ALL = BOARD_TOOL_VERBS.map((v) => v.verb);

function manifest(artifacts: unknown): string {
  return stringify({ name: "ops", version: "1.0.0", artifacts });
}

function relay(config: unknown, name: string = RELAY): Record<string, unknown> {
  return { name, runtime: "tool", config };
}

test("referenceGrant: OPERATOR_VERBS as written, the read group expanded in table order, no board", () => {
  const g = referenceGrant(["Review", "Merge"]);
  assert.equal(g.source, "reference");
  assert.deepEqual(g.written, [...OPERATOR_VERBS]);
  assert.deepEqual(g.verbs, ["status", "needs", "ls", "show", "deliverables", "logs", "log", "history", "retry", "rerun", "park", "resolve", "log add"]);
  assert.deepEqual(g.protect, ["Review", "Merge"]);
  assert.equal(g.board, null);
  assert.ok(!g.verbs.some((v) => OPERATOR_MOVE_VERBS.includes(v)), "the reference grant holds no move verb");
});

test("grantFromManifest: the relay's config, groups expanded, the written list kept as written", () => {
  const r = grantFromManifest(
    manifest([
      { name: "murmur/driver-anthropic", runtime: "driver" },
      relay({ board: "/srv/shop", verbs: ["log add", "author", "read", "act"], protect: ["Merge", "Review"] }),
      { name: SKILL, runtime: "skill" },
      { name: 7, runtime: "tool" },
      "not an entry",
    ]),
  );
  assert.ok(r.ok, r.ok ? "" : r.reason);
  assert.deepEqual(r.artifacts, ["murmur/driver-anthropic", RELAY, SKILL], "every string name, in document order");
  assert.equal(r.grant.source, "manifest");
  assert.deepEqual(r.grant.written, ["log add", "author", "read", "act"]);
  assert.deepEqual(r.grant.verbs, ALL);
  assert.deepEqual(r.grant.protect, ["Merge", "Review"]);
  assert.equal(r.grant.board, "/srv/shop");

  const bare = grantFromManifest(manifest([relay({ board: "/srv/shop", verbs: ["mv", "read"] }, "other-scope/tool-transit-board-relay")]));
  assert.ok(bare.ok, bare.ok ? "" : bare.reason);
  assert.deepEqual(bare.artifacts, ["other-scope/tool-transit-board-relay"]);
  assert.deepEqual(bare.grant.verbs.slice(-1), ["mv"]);
  assert.deepEqual(bare.grant.protect, []);
});

test("grantFromManifest: every refusal is one reason", () => {
  const cases: [string, RegExp][] = [
    ["artifacts: [\n", /^does not parse as YAML: /],
    ["name: ops\n", /^has no artifacts: list$/],
    ["artifacts: 3\n", /^has no artifacts: list$/],
    ["- 1\n", /^has no artifacts: list$/],
    [manifest([{ name: "murmur/driver-anthropic" }]), /^declares no murmur\/tool-transit-board-relay entry, so it holds no grant$/],
    [manifest([relay({ board: "/a", verbs: ["read"] }), relay({ board: "/a", verbs: ["read"] })]), /^declares murmur\/tool-transit-board-relay more than once$/],
    [manifest([relay({ board: "/a", verbs: ["nope"] })]), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant names "nope" in verbs/],
    [manifest([relay({ board: "/a", verbs: ["read"], bogus: 1 })]), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant has an unknown key "bogus"/],
    [manifest([relay({ verbs: ["read"] })]), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant has no board/],
    [manifest([relay(undefined)]), /^has a grant the board tool refuses: nexus transit tool: the capsule's grant is missing/],
  ];
  for (const [text, want] of cases) {
    const r = grantFromManifest(text);
    assert.ok(!r.ok, text);
    assert.match(r.reason, want, text);
    assert.ok(!r.reason.includes("\n"), text);
  }
});

test("grantChange and formatGrantChange: added and removed, verbs in table order, stages in their grant's order", () => {
  const ref = referenceGrant(["Review", "Merge"]);
  const before = { verbs: [...ref.verbs], protect: ["Review", "Merge"] };
  assert.equal(formatGrantChange(grantChange(before, ref)), "unchanged since the last init");

  const widened = { ...ref, verbs: ALL };
  assert.equal(formatGrantChange(grantChange(before, widened)), "changed since the last init: verbs added mv, restart, stop, event, archive, add, edit, dep");

  const narrowed = { ...ref, verbs: ref.verbs.filter((v) => v !== "park"), protect: ["Review"] };
  assert.equal(formatGrantChange(grantChange(before, narrowed)), "changed since the last init: verbs removed park; protect removed Merge");

  const all = grantChange(
    { verbs: ["dep", "status", "log add"], protect: ["B", "A"] },
    { ...ref, verbs: ["status", "mv", "stop"], protect: ["C", "A"] },
  );
  assert.deepEqual(all, {
    verbsAdded: ["mv", "stop"],
    verbsRemoved: ["dep", "log add"],
    protectAdded: ["C"],
    protectRemoved: ["B"],
  });
  assert.equal(
    formatGrantChange(all),
    "changed since the last init: verbs added mv, stop; verbs removed dep, log add; protect added C; protect removed B",
  );
});

test("S10: BOARD_TOOL_WRITE_LINES has one line per writing verb, and render.ts no GRANT_ROWS", () => {
  assert.deepEqual(
    Object.keys(BOARD_TOOL_WRITE_LINES).sort(),
    BOARD_TOOL_VERBS.filter((v) => v.writes)
      .map((v) => v.verb)
      .sort(),
  );
  for (const [verb, text] of Object.entries(BOARD_TOOL_WRITE_LINES)) {
    assert.ok(text.trim() !== "", verb);
    assert.ok(!text.endsWith("."), verb);
    assert.ok(!text.includes("\n"), verb);
  }
  const render = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "transit", "operator", "render.ts"), "utf8");
  assert.ok(!render.includes("GRANT_ROWS"));
});

test("grant.ts and render.ts stay pure: no fs, no process", () => {
  for (const f of ["grant.ts", "render.ts"]) {
    const text = fs.readFileSync(path.join(import.meta.dirname, "..", "src", "transit", "operator", f), "utf8");
    assert.doesNotMatch(text, /from "node:(fs|child_process|process)"/, f);
    assert.doesNotMatch(text, /\bprocess\.\w/, f);
  }
});
