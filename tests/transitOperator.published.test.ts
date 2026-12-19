// S3 (25ca5ae8): every artifact name nexus can write, in DEFAULT_ARTIFACTS or in
// an operator manifest, is one a murmur-artifacts release publishes; the
// unpublished operator skill is in neither list.
import { test } from "node:test";
import assert from "node:assert/strict";

import { parse } from "yaml";

import { DEFAULT_ARTIFACTS, UNPUBLISHED_OPERATOR_SKILL } from "../src/artifactNames.js";
import { MODEL_TABLE, type ModelChoice } from "../src/modelTable.js";
import { grantFromManifest, referenceGrant, type OperatorGrant } from "../src/transit/operator/grant.js";
import { buildOperatorManifest, operatorArtifacts, type OperatorValues } from "../src/transit/operator/render.js";
import { GOLDEN_VALUES, pinsFor } from "./fixtures/operatorCapsule/values.js";
import { PUBLISHED_DEFAULT_ARTIFACTS } from "./fixtures/publishedArtifacts.js";
import { DECLARING_DRIVERS } from "./fixtures/driverInferenceSettings.js";

const DEFAULTS: readonly string[] = Object.values(DEFAULT_ARTIFACTS);

/** A grant as `grantFromManifest` reads it from a relay entry with this config. */
function grantOf(config: Record<string, unknown>): OperatorGrant {
  const r = grantFromManifest(
    `artifacts:\n  - name: ${DEFAULT_ARTIFACTS.toolTransitBoardRelay}\n    runtime: tool\n    config: ${JSON.stringify({ board: "/srv/shop", ...config })}\n`,
  );
  assert.ok(r.ok, r.ok ? "" : r.reason);
  return r.grant;
}

const WIDE = ["read", "act", "author", "log add"];
const GRANTS: [string, OperatorGrant][] = [
  ["reference", referenceGrant(["Review", "Merge"])],
  ["widened", grantOf({ verbs: WIDE, protect: ["Review", "Merge"] })],
];

test("the snapshot is sorted, scoped and free of duplicates", () => {
  assert.deepEqual([...PUBLISHED_DEFAULT_ARTIFACTS].sort(), [...PUBLISHED_DEFAULT_ARTIFACTS]);
  assert.equal(new Set(PUBLISHED_DEFAULT_ARTIFACTS).size, PUBLISHED_DEFAULT_ARTIFACTS.length);
  for (const n of PUBLISHED_DEFAULT_ARTIFACTS) assert.match(n, /^murmur\/[a-z0-9]+(-[a-z0-9]+)*$/);
});

test("S3: every DEFAULT_ARTIFACTS name is published", () => {
  for (const name of DEFAULTS) assert.ok(PUBLISHED_DEFAULT_ARTIFACTS.includes(name), `${name} is in no published index`);
});

test("S3: every artifact an operator manifest can declare is published and a default artifact", () => {
  for (const model of Object.keys(MODEL_TABLE) as ModelChoice[]) {
    for (const [label, grant] of GRANTS) {
      const v: OperatorValues = { ...GOLDEN_VALUES, model, versions: pinsFor(operatorArtifacts(model)), grant };
      const doc = parse(buildOperatorManifest(v)) as { artifacts: { name: string }[]; inference: { driver: { artifact: string } } };
      const names = [...doc.artifacts.map((a) => a.name), doc.inference.driver.artifact];
      for (const name of names) {
        assert.ok(PUBLISHED_DEFAULT_ARTIFACTS.includes(name), `${model}, ${label}: ${name} is not published`);
        assert.ok(DEFAULTS.includes(name), `${model}, ${label}: ${name} is not in DEFAULT_ARTIFACTS`);
      }
    }
  }
});

test("S3: the unpublished operator skill is in neither list", () => {
  assert.ok(!PUBLISHED_DEFAULT_ARTIFACTS.includes(UNPUBLISHED_OPERATOR_SKILL));
  assert.ok(!DEFAULTS.includes(UNPUBLISHED_OPERATOR_SKILL));
});

test("166439d5 S5: every operator manifest that sets thinking pins a driver version that declares it for its model", () => {
  for (const model of Object.keys(MODEL_TABLE) as ModelChoice[]) {
    const v: OperatorValues = { ...GOLDEN_VALUES, model, versions: pinsFor(operatorArtifacts(model)) };
    const doc = parse(buildOperatorManifest(v)) as {
      artifacts: { name: string; version: string }[];
      inference: { model?: string; thinking?: string; driver: { artifact: string } };
    };
    if (doc.inference.thinking === undefined) continue;
    const driver = DECLARING_DRIVERS[doc.inference.driver.artifact];
    assert.ok(driver, `${model}: ${doc.inference.driver.artifact} is not in the snapshot`);
    assert.equal(doc.artifacts.find((a) => a.name === doc.inference.driver.artifact)?.version, driver.version, model);
    assert.ok(driver.models[doc.inference.model ?? ""]?.thinking.includes(doc.inference.thinking), `${model}: thinking ${doc.inference.thinking} is declared`);
  }
});
