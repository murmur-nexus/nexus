// `mur doctor --json` documents, in the shape the mur that serves `"doctor --json": 1`
// prints (checked live against murmur main b0d4c42e, mur_version 0.11.0-dev, on
// 2026-11-08): one object on stdout, errors first in print order, then warnings.

/** A ready capsule: nothing found. */
export const READY = JSON.stringify({ verdict: "ready", exit_code: 0, checks_passed: 1, errors: 0, warnings: 0, findings: [] });

/** The E-RUN-008 finding real mur prints for an artifact pinned at a version that is not installed. */
export const MISSING_ARTIFACT_FINDING = {
  severity: "error",
  code: "E-RUN-008",
  block: "artifacts",
  subject: "murmur/tool-git@0.3.0",
  message: "murmur/tool-git@0.3.0 — missing",
  fix: "mur install murmur/tool-git@0.3.0",
} as const;

/** A capsule refused for a missing artifact; mur exits 1 with it. */
export const REFUSED_MISSING_ARTIFACT = JSON.stringify({
  verdict: "refused",
  exit_code: 1,
  checks_passed: 0,
  errors: 1,
  warnings: 0,
  findings: [MISSING_ARTIFACT_FINDING],
});

/** A second error after the first, as a refused capsule with two problems has. */
export const WIT_LEVEL_FINDING = {
  severity: "error",
  code: "E-WIT-LEVEL-001",
  block: "artifacts",
  subject: "murmur/driver-claude-code@0.9.0",
  message: "murmur/driver-claude-code@0.9.0 — built against murmur:driver/process@0.4.0, this mur serves murmur:driver@0.5.0",
  fix: "murmur/driver-claude-code: pin a release built against murmur:driver@0.5.0 in murmur.yaml, then run mur install",
} as const;

/**
 * The W-REG-004 warning (a declared artifact pinned from a runtime pull), worded as
 * murmur's diagnostics reference gives it; doctor counts it and refuses nothing.
 */
export const REGISTRY_WARNING_FINDING = {
  severity: "warning",
  code: "W-REG-004",
  block: "artifacts",
  subject: "ana/demo-skill@0.1.0",
  message: "ana/demo-skill@0.1.0 — pulled at runtime by session ses_0190a1b2c3d4",
  fix: "mur install ana/demo-skill@0.1.0",
} as const;

/** Ready, with one warning. */
export const READY_WITH_WARNING = JSON.stringify({
  verdict: "ready",
  exit_code: 0,
  checks_passed: 1,
  errors: 0,
  warnings: 1,
  findings: [REGISTRY_WARNING_FINDING],
});

/** Refused with two errors and a warning, in mur's order. */
export const REFUSED_TWO_ERRORS = JSON.stringify({
  verdict: "refused",
  exit_code: 1,
  checks_passed: 0,
  errors: 2,
  warnings: 1,
  findings: [MISSING_ARTIFACT_FINDING, WIT_LEVEL_FINDING, REGISTRY_WARNING_FINDING],
});
