// 0b5fdb5f S3: the preset's optional `operator:` block, validated by the board
// tool's own grant rules (parseGrantRules), so every error is parseGrant's text
// for the same value, without its prefix, at `operator.<key>`.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { parseGrant, parseGrantRules } from "../src/transit/boardTool/grant.js";
import { OPERATOR_VERBS } from "../src/transit/operator/grant.js";
import { PresetLoadError, loadPreset } from "../src/transit/preset/index.js";
import { patchPreset } from "./support/intervene.js";
import { makeRunProject, type RunProject } from "./support/transitRun.js";

const made: RunProject[] = [];
after(() => {
  for (const p of made) {
    fs.rmSync(p.dir, { recursive: true, force: true });
    fs.rmSync(p.workspaceRoot, { recursive: true, force: true });
  }
});

/** Intake (manual) → Build → Review (manual) → Done. */
function project(): RunProject {
  const p = makeRunProject({
    stages: [
      { name: "Intake", roster: null, advanceOn: "manual" },
      { name: "Build", script: { apply: "exit 0" } },
      { name: "Review", roster: null, advanceOn: "manual" },
      { name: "Done", roster: null },
    ],
    workspace: "none",
  });
  made.push(p);
  return p;
}

function withOperator(p: RunProject, block: unknown): void {
  patchPreset(p.presetFile, (_stages, preset) => {
    if (block === undefined) delete preset.operator;
    else preset.operator = block;
  });
}

async function issues(file: string): Promise<{ field: string; message: string }[]> {
  try {
    await loadPreset(file);
  } catch (err) {
    if (err instanceof PresetLoadError) return err.issues.map((i) => ({ field: i.field, message: i.message }));
    throw err;
  }
  assert.fail("the preset loaded");
}

const GRANT_PREFIX = "nexus transit tool: the capsule's grant ";

/** parseGrant's refusal for `config` (with a board), without its prefix. */
function grantMessage(config: Record<string, unknown>): string {
  const r = parseGrant({ board: "/board", ...config });
  assert.equal(r.ok, false, `parseGrant accepted ${JSON.stringify(config)}`);
  assert.ok(!r.ok && r.message.startsWith(GRANT_PREFIX), !r.ok ? r.message : "");
  return !r.ok ? r.message.slice(GRANT_PREFIX.length) : "";
}

test("no block loads as operator: null; {} as nothing written", async () => {
  const p = project();
  assert.equal((await loadPreset(p.presetFile)).preset.operator, null);
  withOperator(p, null);
  assert.equal((await loadPreset(p.presetFile)).preset.operator, null);
  withOperator(p, {});
  assert.deepEqual((await loadPreset(p.presetFile)).preset.operator, { verbs: null, protect: [], guidance: null });
});

test("valid blocks keep their values as written", async () => {
  const p = project();
  withOperator(p, { verbs: ["read", "act", "dep", "add", "log add"] });
  assert.deepEqual((await loadPreset(p.presetFile)).preset.operator, {
    verbs: ["read", "act", "dep", "add", "log add"],
    protect: [],
    guidance: null,
  });
  withOperator(p, { protect: ["Review"] });
  assert.deepEqual((await loadPreset(p.presetFile)).preset.operator, { verbs: null, protect: ["Review"], guidance: null });
});

test("each bad value is exactly one issue, its message parseGrant's for the same value", async () => {
  const p = project();
  const reference = [...OPERATOR_VERBS];
  const cases: { block: unknown; field: string; message: string }[] = [
    { block: 3, field: "operator", message: "must be a mapping { verbs?, protect?, guidance? }; got 3" },
    {
      block: { verbs: ["read"], grant: ["all"] },
      field: "operator.grant",
      message: 'unknown key "grant" (allowed: verbs, protect, guidance)',
    },
    { block: { verbs: [] }, field: "operator.verbs", message: grantMessage({ verbs: [] }) },
    { block: { verbs: ["merge"] }, field: "operator.verbs", message: grantMessage({ verbs: ["merge"] }) },
    {
      block: { protect: ["Nowhere"] },
      field: "operator.protect",
      message: 'operator.protect names "Nowhere", which is not a stage of this preset; its stages are Intake, Build, Review, Done',
    },
    { block: { protect: "Intake" }, field: "operator.protect", message: grantMessage({ verbs: reference, protect: "Intake" }) },
  ];
  for (const c of cases) {
    withOperator(p, c.block);
    const found = await issues(p.presetFile);
    assert.deepEqual(found, [{ field: c.field, message: c.message }], JSON.stringify(c.block));
  }
  // The texts the card names, pinned once.
  assert.match(
    cases[3].message,
    /^names "merge" in verbs, which is not a verb; verbs holds verb names \(status, .*\) or the groups read, act and author$/,
  );
});

test("parseGrantRules gives parseGrant's verdicts: same sets on success, same text without the prefix on refusal", () => {
  const configs: Record<string, unknown>[] = [
    { verbs: ["read", "act", "log add"], protect: ["A"] },
    { verbs: ["status"] },
    { verbs: "read" },
    { verbs: ["read"], protect: [""] },
    {},
  ];
  for (const config of configs) {
    const grant = parseGrant({ board: "/b", ...config });
    const rules = parseGrantRules(config);
    assert.equal(rules.ok, grant.ok, JSON.stringify(config));
    if (rules.ok && grant.ok) {
      assert.deepEqual([...rules.verbs], [...grant.grant.verbs]);
      assert.deepEqual(rules.protect, grant.grant.protect);
    } else if (!rules.ok && !grant.ok) {
      assert.equal(GRANT_PREFIX + rules.message, grant.message);
    }
  }
});

test("the drivers' view: a preset whose only change is an operator: block loads every other field the same", async () => {
  const p = project();
  const plain = (await loadPreset(p.presetFile)).preset;
  withOperator(p, { verbs: ["act"], protect: ["Build"] });
  const withBlock = (await loadPreset(p.presetFile)).preset;
  assert.deepEqual({ ...withBlock, operator: null }, plain);
});
