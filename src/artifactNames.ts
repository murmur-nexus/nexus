// The one place a default artifact's name is spelled. A manifest names an
// artifact as <scope>/<name>; the `murmur` scope is Murmur's own default
// artifacts. A running capsule reports and offers every artifact by its bare
// name — the part after the `/` — so the transcript renderers match
// toolNameOf(...) of these, never the scoped form.
import { TOOL_ARTIFACT as TRIGGER_TOOL_ARTIFACT } from "./triggers/words.js";

export const DEFAULT_ARTIFACTS = {
  driverAnthropic: "murmur/driver-anthropic",
  driverOpenai: "murmur/driver-openai",
  driverClaudeCode: "murmur/driver-claude-code",
  /** The Codex CLI process driver; Transit names its harness login (harnessLogins.ts) but offers it nowhere. */
  driverCodexCli: "murmur/driver-codex-cli",
  toolRead: "murmur/tool-read",
  toolWrite: "murmur/tool-write",
  toolEdit: "murmur/tool-edit",
  toolFind: "murmur/tool-find",
  toolCorpus: "murmur/tool-corpus",
  /** Asks Nexus to wait through the trigger inbox (inbox protocol v1); published from murmur-artifacts v0.46.0. */
  toolNexusTrigger: TRIGGER_TOOL_ARTIFACT,
  hookCompact: "murmur/hook-compact",
  hookDiffSummary: "murmur/hook-diff-summary",
  toolGit: "murmur/tool-git",
  toolCreate: "murmur/tool-create",
  toolRequestInput: "murmur/tool-request-input",
  toolGithub: "murmur/tool-github",
  hookCommandGuard: "murmur/hook-command-guard",
  toolBrowser: "murmur/tool-browser",
  /** The board tool's relay (ADR 0019), published from murmur-artifacts; `nexus transit operator init` declares it. */
  toolTransitBoardRelay: "murmur/tool-transit-board-relay",
} as const;

export type DefaultArtifactName = (typeof DEFAULT_ARTIFACTS)[keyof typeof DEFAULT_ARTIFACTS];

/**
 * The operator skill no murmur-artifacts release publishes. It is named only so
 * `nexus transit operator init` can tell a person to remove it from a kept
 * murmur.yaml; nexus never declares, resolves or installs it.
 */
export const UNPUBLISHED_OPERATOR_SKILL = "murmur/skill-transit-operator";

/**
 * The single file tool murmur-artifacts v0.33.0 removed, replaced there by
 * toolRead, toolWrite, toolEdit and toolFind. It is named only so a manifest still
 * declaring it is refused at launch (see src/retiredFileTool.ts); nexus never
 * installs it, scaffolds it or renders its calls.
 */
export const RETIRED_FILE_TOOL = "murmur/tool-editor";

/**
 * The GitHub tool: a Murmur default artifact, installed from the registry with
 * `mur install` on the launch that adds it (manifestGithubTool.ts). It is not one of
 * requiredArtifacts(): a capsule declares it only in a GitHub workdir with a token.
 */
export const GITHUB_TOOL_ARTIFACT = DEFAULT_ARTIFACTS.toolGithub;

/**
 * The command guard: a Murmur default hook that refuses a shell command matching an
 * operator-written rule before it runs. An unconfined launch adds it to a manifest
 * that has none (commandGuard.ts); it is not one of requiredArtifacts().
 */
export const COMMAND_GUARD_ARTIFACT = DEFAULT_ARTIFACTS.hookCommandGuard;

/**
 * The browser tool: a Murmur default artifact that drives a headless Chrome or Chromium
 * already on the host. Added by the first-run wizard or `/config` when nexus finds a
 * browser the capsule can start (browserDetect.ts, manifestBrowserTool.ts); it is not one
 * of requiredArtifacts().
 */
export const BROWSER_TOOL_ARTIFACT = DEFAULT_ARTIFACTS.toolBrowser;

/** The bare name a capsule reports an artifact by: the part after the first `/`, or the whole name when it has none. */
export function toolNameOf(name: string): string {
  const slash = name.indexOf("/");
  return slash === -1 ? name : name.slice(slash + 1);
}
