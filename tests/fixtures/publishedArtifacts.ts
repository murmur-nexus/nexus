// Every artifact name the murmur-artifacts release v0.38.0 publishes, as its
// artifacts-index.json lists them under scope `murmur`, fetched on 2026-11-14 with
//
//   gh release download v0.38.0 -R murmur-nexus/murmur-artifacts -p artifacts-index.json
//
// A snapshot, not a live read: refresh it by hand when a release adds a name nexus
// wants to write (tests/transitOperator.published.test.ts checks against it).
//
// `murmur/tool-nexus-trigger` was added by hand, not from the v0.38.0 index: it first ships in
// v0.46.0, and a `mur install murmur/tool-nexus-trigger` pinned 0.1.0 signed by that release's
// build workflow. Replace this snapshot with a fresh index download when one is to hand.
//
// `murmur/driver-codex-cli` was added by hand too: it first ships in v0.39.0 (0.1.0), and the
// v0.55.0 artifacts-index.json, fetched on 2026-12-15, lists it at 0.3.0 (release v0.54.0).

/** `murmur/<name>` for each artifact the snapshot lists, sorted. */
export const PUBLISHED_DEFAULT_ARTIFACTS: readonly string[] = [
  "murmur/driver-anthropic",
  "murmur/driver-baseten",
  "murmur/driver-claude-code",
  "murmur/driver-codex-cli",
  "murmur/driver-deepseek",
  "murmur/driver-huggingface",
  "murmur/driver-moonshotai",
  "murmur/driver-openai",
  "murmur/driver-zai",
  "murmur/hook-command-guard",
  "murmur/hook-compact",
  "murmur/hook-debug",
  "murmur/hook-diff-summary",
  "murmur/hook-eval",
  "murmur/hook-grafana",
  "murmur/hook-memory",
  "murmur/hook-regression-verifier",
  "murmur/hook-shell-desc",
  "murmur/skill-create-manifest",
  "murmur/skill-investigation-checkpoint",
  "murmur/skill-publish-artifact",
  "murmur/tool-browser",
  "murmur/tool-code-coverage",
  "murmur/tool-code-graph",
  "murmur/tool-computer",
  "murmur/tool-corpus",
  "murmur/tool-create",
  "murmur/tool-edit",
  "murmur/tool-editor",
  "murmur/tool-find",
  "murmur/tool-git",
  "murmur/tool-github",
  "murmur/tool-nexus-trigger",
  "murmur/tool-read",
  "murmur/tool-registry-search",
  "murmur/tool-report",
  "murmur/tool-request-input",
  "murmur/tool-tavily",
  "murmur/tool-test-report",
  "murmur/tool-transit-board-relay",
  "murmur/tool-write",
];
