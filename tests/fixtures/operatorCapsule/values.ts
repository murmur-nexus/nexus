// Fixed values the operator capsule's golden files are rendered from
// (tests/transitOperator.render.test.ts). The versions are fake pins, except the
// drivers', which are the snapshot's first versions that declare the effort and
// thinking values the manifests set; this folder is exempt from the version guard.
import { referenceGrant } from "../../../src/transit/operator/grant.js";
import type { OperatorValues } from "../../../src/transit/operator/render.js";
import { DECLARING_DRIVERS } from "../driverInferenceSettings.js";

export const FAKE_VERSIONS: Readonly<Record<string, string>> = {
  "murmur/driver-anthropic": DECLARING_DRIVERS["murmur/driver-anthropic"].version,
  "murmur/driver-claude-code": DECLARING_DRIVERS["murmur/driver-claude-code"].version,
  "murmur/driver-openai": DECLARING_DRIVERS["murmur/driver-openai"].version,
  "murmur/hook-compact": "0.13.0",
  "murmur/tool-transit-board-relay": "0.1.0",
};

/** Only the pins `artifacts` names (`operatorArtifacts(model)`), in that order. */
export function pinsFor(artifacts: readonly string[]): Record<string, string> {
  return Object.fromEntries(artifacts.map((a) => [a, FAKE_VERSIONS[a]]));
}

export const GOLDEN_VALUES: Omit<OperatorValues, "versions" | "model"> = {
  name: "ops",
  board: "/srv/shop",
  grant: referenceGrant(["Review", "Merge"]),
  toolPort: 47391,
  keyFile: "/home/me/.nexus/transit/tool.key",
  operatorDir: "/srv/shop/.nexus/transit/operators/ops",
  workRoots: [{ root: "/srv/shop-clones", kind: "git-clone" }],
  rootNotes: [],
  firstStage: "Build",
};
