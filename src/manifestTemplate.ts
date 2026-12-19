import fs from "node:fs";
import path from "node:path";

import { apiKeyReference, MODEL_TABLE } from "./modelTable.js";
import type { ModelChoice, ModelTableEntry } from "./modelTable.js";
import { BROWSER_TOOL_ARTIFACT, DEFAULT_ARTIFACTS, GITHUB_TOOL_ARTIFACT, toolNameOf } from "./artifactNames.js";
import type { DefaultArtifactName } from "./artifactNames.js";
import { instructionFilesLine } from "./manifestInstructionFiles.js";
import { capsuleInstructionsSection, INBOX_SCOPE } from "./triggers/words.js";
import { buildCommitAttributionSection, NEXUS_CO_AUTHOR_LINE } from "./commitAttribution.js";
import type { BrowserGrantName } from "./browserDetect.js";

// Name rules: 1-20 lowercase alphanumeric/hyphen characters, starting with an
// alphanumeric. The 20-character bound exists because prompt_cache_key is
// "<name>:<version>:<context-id>", capped at 64 characters by OpenAI:
// "1.0.0" (5 chars) + a 36-character ctx_/ses_-style id + 2 separator colons
// leaves 20 characters of headroom for the name, with 1 to spare.
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,19}$/;
const MAX_NAME_LENGTH = 20;

interface NameValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

export function validateName(name: string): NameValidationResult {
  if (name.length === 0) {
    return { valid: false, reason: "Name can't be empty." };
  }
  if (name.length > MAX_NAME_LENGTH) {
    return { valid: false, reason: `Name must be ${MAX_NAME_LENGTH} characters or fewer.` };
  }
  if (!/^[a-z0-9]/.test(name)) {
    return { valid: false, reason: "Name must start with a lowercase letter or digit." };
  }
  if (!NAME_PATTERN.test(name)) {
    return { valid: false, reason: "Name may only contain lowercase letters, digits, and hyphens." };
  }
  return { valid: true };
}

const ADJECTIVES = ["quiet", "amber", "brisk", "cedar", "coral", "dusky", "ember", "hazel", "lucid", "misty"];
const NOUNS = ["harbor", "meadow", "ridge", "summit", "thicket", "delta", "canyon", "grove", "atlas", "current"];

// Generates a name that always satisfies validateName() unmodified.
export function generateName(random: () => number = Math.random): string {
  const adjective = ADJECTIVES[Math.floor(random() * ADJECTIVES.length)];
  const noun = NOUNS[Math.floor(random() * NOUNS.length)];
  const suffix = Math.floor(random() * 900 + 100); // 3 digits, keeps total length within bounds
  const name = `${adjective}-${noun}-${suffix}`;
  return name.slice(0, MAX_NAME_LENGTH);
}

// The host trees bash may read and execute from. Each `capabilities.shell.allow`
// entry is offered to the model as a tool of its own, so the capsule allows bash
// alone and widens it here instead: one shell tool that runs any installed
// program, from git and grep to a test runner or a compiler. Writes stay inside
// the workdir and the session's own /tmp. A tree that does not exist on this host
// (/proc off Linux) grants nothing and is not an error.
export const SHELL_RUNTIME_DIRS = ["/usr", "/opt", "/etc", "/proc"] as const;

// The per-call budget, in seconds, for a driver, tool or hook call, whether it is
// computing or waiting on the host. The runtime's defaults are 600 for a driver
// call and 30 for a hook: a long reasoning turn can pass the first, and a
// compaction summary at high effort the second.
const CALL_DEADLINE_SECS = 1200;

// A shell command still running after this many seconds moves to the background
// and returns a work id. Long enough that a test suite or a build is never pushed
// there, so the agent has no reason to cut its own runs short; a command that
// hangs still frees the turn.
const SHELL_GRACE_SECS = 1200;

/** The repo and pinned tool version behind a `murmur/tool-github` manifest entry. */
export interface GithubToolValues {
  readonly repo: { readonly owner: string; readonly name: string };
  readonly version: string;
}

/**
 * The browser behind a `murmur/tool-browser` manifest entry: the version `mur install`
 * pinned, the name granted in `capabilities.shell.allow`, and that name's
 * `interpreter_runtime` dirs (none off Linux). See browserDetect.ts.
 */
export interface BrowserToolValues {
  readonly version: string;
  readonly grant: BrowserGrantName;
  readonly runtimeDirs: readonly string[];
}

/**
 * The `capabilities.resources` values a capsule with the browser tool needs, from
 * tool-browser's README "Resources" table. The runtime's 2 GiB `memory_bytes` default is
 * address space, not resident memory, and Chrome reserves more than that at start, so
 * every Chrome stops there; the cgroup values hold its process tree and its memory.
 */
export const BROWSER_RESOURCES = {
  memoryBytes: 274877906944,
  cgroupPidsMax: 1024,
  cgroupMemoryBytes: 4294967296,
} as const;

export interface ManifestValues {
  readonly name: string;
  readonly model: ModelChoice;
  // The version `mur` pinned in murmur.lock for each of requiredArtifacts(model).
  // Nexus never picks one itself.
  readonly artifactVersions: Readonly<Partial<Record<DefaultArtifactName, string>>>;
  // Present only when a GitHub origin remote was detected *and* GITHUB_TOKEN
  // resolves — see manifestGithubTool.ts. Its version is the one `mur install
  // murmur/tool-github` pinned, read back from murmur.lock. Nexus never picks one itself.
  readonly githubTool?: GithubToolValues;
  // Present only when the person accepted the wizard's browser offer and `mur install
  // murmur/tool-browser` pinned a version — see manifestBrowserTool.ts.
  readonly browser?: BrowserToolValues;
  // True when the first run is `nexus --unconfined`: the manifest then declares no
  // `capabilities.containment`, because mur refuses an unconfined launch over one.
  readonly unconfined?: boolean;
}

/**
 * The default artifacts a capsule on `model` declares, in the order the manifest lists
 * them: the driver, the four file tools murmur-artifacts v0.33.0 ships (read, write,
 * edit, find), the compaction hook on http, the diff-summary hook that snapshots the
 * write and edit tools' calls, the corpus, and the trigger tool a capsule asks Nexus to
 * wait with. No code graph: every tool's description
 * goes out with every model call, and agents on coding tasks did not call it. The scaffold resolves
 * exactly these with `mur install`, and buildManifestYaml writes exactly these, so the
 * two lists cannot drift apart.
 *
 * The compaction hook is an http-only artifact: under `transport: process` the
 * harness manages its own context, `inference.compaction` does nothing, and an
 * artifact declared to serve it would be installed for a mechanism that never runs.
 */
export function requiredArtifacts(model: ModelChoice): readonly DefaultArtifactName[] {
  const entry = MODEL_TABLE[model];
  return [
    entry.driverArtifact,
    DEFAULT_ARTIFACTS.toolRead,
    DEFAULT_ARTIFACTS.toolWrite,
    DEFAULT_ARTIFACTS.toolEdit,
    DEFAULT_ARTIFACTS.toolFind,
    ...(entry.transport === "http" ? [DEFAULT_ARTIFACTS.hookCompact] : []),
    DEFAULT_ARTIFACTS.hookDiffSummary,
    DEFAULT_ARTIFACTS.toolCorpus,
    DEFAULT_ARTIFACTS.toolNexusTrigger,
  ];
}


/**
 * The oldest murmur/hook-diff-summary that pairs with the file tools. It snapshots
 * only calls named exactly tool-write or tool-edit; an older hook pairs with the
 * single editor tool the four replaced, and against these it produces an empty
 * summary rather than an error.
 */
export const DIFF_SUMMARY_PAIRS_FROM = "0.13.0";

/** The leading digits of each of a version's first three dotted parts, or undefined when one has none. */
function numericParts(version: string): readonly number[] | undefined {
  const parts = version.split(".");
  if (parts.length < 3) return undefined;
  const numbers: number[] = [];
  for (const part of parts.slice(0, 3)) {
    const digits = /^\d+/.exec(part);
    if (!digits) return undefined;
    numbers.push(Number(digits[0]));
  }
  return numbers;
}

/**
 * Whether a murmur/hook-diff-summary at `version` pairs with the write and edit file
 * tools: it is DIFF_SUMMARY_PAIRS_FROM or later, comparing major, minor and patch by
 * the leading digits of each. A version that does not read that way does not pair.
 */
export function diffSummaryPairs(version: string): boolean {
  const have = numericParts(version);
  const need = numericParts(DIFF_SUMMARY_PAIRS_FROM) as readonly number[];
  if (!have) return false;
  for (let i = 0; i < need.length; i++) {
    if (have[i] !== need[i]) return have[i] > need[i];
  }
  return true;
}

// `capabilities` below the env block: the open shell, the workdir it may execute
// from, and the per-call deadline.
//
// `workdir_exec: true` lets the agent run what it builds or installs in the
// workdir, such as `.venv/bin/pytest` or `node_modules/.bin/tsc`. It caps the
// achieved containment class at advisory, so the manifest declares advisory
// rather than a floor it could not meet (W-SEC-011 names the cap at staging).
// `--sealed` takes all of it out again: see manifestOverlay.ts. A manifest written for
// a first `--unconfined` run leaves the containment line out: mur refuses that launch
// over any declared containment.
//
// With the browser tool, its grant follows bash, its interpreter_runtime entry follows
// bash's, and `resources:` comes last: the same fragments manifestBrowserTool.ts splices
// into an existing manifest.
function buildOpenShellCapabilities(browser?: BrowserToolValues, unconfined = false): string {
  const dirs = SHELL_RUNTIME_DIRS.map((dir) => `          - path: ${dir}\n            list_dir: true`).join("\n");
  return `${unconfined ? "" : "  containment: advisory\n"}  filesystem:
    workdir_exec: true
  shell:
    allow:
      - bash
${browser ? buildBrowserShellAllowLine(browser.grant, 6) : ""}    interpreter_runtime:
      - binary: bash
        dirs:
${dirs}
${browser && browser.runtimeDirs.length > 0 ? buildBrowserInterpreterRuntimeEntry(browser.grant, browser.runtimeDirs, 6) : ""}  limits:
    deadline_seconds: ${CALL_DEADLINE_SECS}
${browser ? buildBrowserResourcesBlock(2) : ""}`;
}

// How many sent-but-not-started tasks the capsule holds. The runtime's default
// of 1 rejects the second message sent during a turn, which is exactly what an
// interactive session does when a follow-up occurs to the developer mid-answer.
const QUEUE_DEPTH = 8;

// Builds murmur.yaml as a plain interpolated template literal, the same
// convention manifestOverlay.ts and the old DEFAULT_MANIFEST_YAML use — no YAML
// library, and never a `#` comment character anywhere in the output.
//
// It names no `mur_version` and no `deploy:` block: nexus never deploys, and the
// mur that runs the capsule is whichever one is installed.
export function buildManifestYaml(values: ManifestValues): string {
  const entry = MODEL_TABLE[values.model];
  const versions = new Map<DefaultArtifactName, string>();
  for (const name of requiredArtifacts(values.model)) {
    const version = values.artifactVersions[name];
    if (version === undefined) throw new Error(`no version for ${name}`);
    versions.set(name, version);
  }
  const version = (name: DefaultArtifactName): string => versions.get(name) as string;
  const diffSummaryVersion = version(DEFAULT_ARTIFACTS.hookDiffSummary);
  if (!diffSummaryPairs(diffSummaryVersion)) {
    throw new Error(
      `${DEFAULT_ARTIFACTS.hookDiffSummary} ${diffSummaryVersion} does not pair with ` +
        `${DEFAULT_ARTIFACTS.toolWrite} and ${DEFAULT_ARTIFACTS.toolEdit}; it needs ${DIFF_SUMMARY_PAIRS_FROM} or later`,
    );
  }
  const fileToolEntries = [
    DEFAULT_ARTIFACTS.toolRead,
    DEFAULT_ARTIFACTS.toolWrite,
    DEFAULT_ARTIFACTS.toolEdit,
    DEFAULT_ARTIFACTS.toolFind,
  ]
    .map((name) => `  - name: ${name}\n    runtime: tool\n    version: "${version(name)}"\n`)
    .join("");

  const compactionArtifact = versions.has(DEFAULT_ARTIFACTS.hookCompact)
    ? `  - name: ${DEFAULT_ARTIFACTS.hookCompact}
    runtime: hook
    version: "${version(DEFAULT_ARTIFACTS.hookCompact)}"
`
    : "";

  // `lifecycle.conversation: threaded` is what makes a task start from the record its
  // context id names. Every message nexus sends carries the session's id, so threaded
  // puts the session's earlier turns in front of the capsule — and the whole record
  // again after `nexus --continue`. Under murmur's `stateless` default the id is
  // recorded and every task begins empty, which is a capsule that forgets the message
  // before last. On `transport: process` the same line means the harness — not murmur —
  // carries that history, one harness session per context. The emitted YAML carries no
  // comments, so the reason lives here.

  const githubToolBlock = values.githubTool ? buildGithubToolManifestEntry(values.githubTool) : "";
  const browserToolBlock = values.browser ? buildBrowserToolManifestEntry(values.browser) : "";

  return `name: ${values.name}
version: "1.0.0"

artifacts:
  - name: ${entry.driverArtifact}
    runtime: driver
    version: "${version(entry.driverArtifact)}"
${buildGatewayBlock(entry)}${fileToolEntries}${compactionArtifact}  - name: ${DEFAULT_ARTIFACTS.hookDiffSummary}
    runtime: hook
    version: "${version(DEFAULT_ARTIFACTS.hookDiffSummary)}"
    capabilities:
      filesystem:
        scope: "."
  - name: ${DEFAULT_ARTIFACTS.toolCorpus}
    runtime: tool
    version: "${version(DEFAULT_ARTIFACTS.toolCorpus)}"
    capabilities:
      state: {}
    config:
      config_version: 1
      read_recent: { default: 10, max: 50 }
      search: { default_k: 5, max_k: 25 }
      prefix_map: { session-note: snt }
      types:
        note:
          schema_version: 1
          schema:
            type: object
            required: [text]
            properties:
              text: { type: string }
              tags: { type: array, items: { type: string } }
            additionalProperties: false
  - name: ${DEFAULT_ARTIFACTS.toolNexusTrigger}
    runtime: tool
    version: "${version(DEFAULT_ARTIFACTS.toolNexusTrigger)}"
    capabilities:
      filesystem:
        scope: ${INBOX_SCOPE}
${githubToolBlock}${browserToolBlock}
capabilities:
${buildEnvCapability(entry)}${buildHarnessCapability(entry)}${buildOpenShellCapabilities(values.browser, values.unconfined === true)}${buildContextBlock(entry)}
inference:
${buildInferenceBody(entry)}

lifecycle:
  task_acceptance: queue
  queue_depth: ${QUEUE_DEPTH}
  after_task: sleep
  shell_grace_secs: ${SHELL_GRACE_SECS}
  conversation: threaded
`;
}

/** tool-github's `pr_footer`: the line appended to every pull request body it opens. */
export const GITHUB_TOOL_PR_FOOTER = "Generated with Murmur Nexus";
/** tool-github's `merge_trailer`: the trailer line added to every merge commit it makes. */
export const GITHUB_TOOL_MERGE_TRAILER = NEXUS_CO_AUTHOR_LINE;

// murmur/tool-github's manifest entry. One `GITHUB_TOKEN` serves both uses: mur's
// artifact source reads it to raise GitHub's rate limit (githubRateLimit.ts), and the
// gateway attaches it to tool-github's requests. A token without write permission
// still resolves, so the entry is added, but `push` and `pr_*` then fail with
// `upstream_forbidden`. tool-github sends no footer and no trailer by default, which
// is why both are set. `allow_merge: true` with `merge_methods: [squash]` is nexus's
// own policy, not the tool's — squash is what "push this branch, open a PR and merge
// it" needs to land a single commit on the default branch; every other key is left
// at the tool's default. Reused by both a fresh wizard build (buildManifestYaml) and
// existing-manifest reconciliation (manifestGithubTool.ts), so both produce
// byte-identical text for the same inputs.
export function buildGithubToolManifestEntry(githubTool: GithubToolValues): string {
  return `  - name: ${GITHUB_TOOL_ARTIFACT}
    runtime: tool
    version: "${githubTool.version}"
    gateway:
      endpoint: https://api.github.com
      api_key: \${GITHUB_TOKEN}
    config:
      config_version: 1
      repo: ${githubTool.repo.owner}/${githubTool.repo.name}
      allow_merge: true
      merge_methods: [squash]
      pr_footer: "${GITHUB_TOOL_PR_FOOTER}"
      merge_trailer: "${GITHUB_TOOL_MERGE_TRAILER}"
`;
}

// murmur/tool-browser's manifest entry: no config, no capabilities of its own. What it
// needs is the capsule's — the browser grant and the resources — written by
// buildOpenShellCapabilities. Shared by the fresh build and manifestBrowserTool.ts.
export function buildBrowserToolManifestEntry(browser: Pick<BrowserToolValues, "version">): string {
  return `  - name: ${BROWSER_TOOL_ARTIFACT}
    runtime: tool
    version: "${browser.version}"
`;
}

/** The browser's `shell.allow` item, at `indent` spaces. */
export function buildBrowserShellAllowLine(grant: BrowserGrantName, indent: number): string {
  return `${" ".repeat(indent)}- ${grant}\n`;
}

/** The browser's `interpreter_runtime` list item, its `-` at `indent` spaces. */
export function buildBrowserInterpreterRuntimeEntry(
  grant: BrowserGrantName,
  runtimeDirs: readonly string[],
  indent: number,
): string {
  const pad = " ".repeat(indent);
  const dirs = runtimeDirs.map((dir) => `${pad}    - path: ${dir}\n${pad}      list_dir: true\n`).join("");
  return `${pad}- binary: ${grant}\n${pad}  dirs:\n${dirs}`;
}

/** The `resources:` key and the three values tool-browser needs, the key at `indent` spaces. */
export function buildBrowserResourcesBlock(indent: number): string {
  const pad = " ".repeat(indent);
  return `${pad}resources:\n${buildBrowserResourceLines(indent + 2).join("")}`;
}

/** The YAML keys BROWSER_RESOURCES are written under, in the order they are written. */
export const BROWSER_RESOURCE_KEYS = [
  ["memory_bytes", BROWSER_RESOURCES.memoryBytes],
  ["cgroup_pids_max", BROWSER_RESOURCES.cgroupPidsMax],
  ["cgroup_memory_bytes", BROWSER_RESOURCES.cgroupMemoryBytes],
] as const;

function buildBrowserResourceLines(indent: number): string[] {
  return BROWSER_RESOURCE_KEYS.map(([key, value]) => `${" ".repeat(indent)}${key}: ${value}\n`);
}

const BROWSER_TOOL = toolNameOf(BROWSER_TOOL_ARTIFACT);

/** The instructions.md section describing tool-browser, shown only when it is wired in. */
export function buildBrowserInstructionsSection(grant: BrowserGrantName): string {
  return `## A browser

\`${BROWSER_TOOL}\` opens web pages and files in the working directory in a headless
browser and reads them back as text: the page's structure, what an action changed,
console messages and failed requests. Take a screenshot only to check layout. Do not
run \`${grant}\` yourself: it is granted only so the browser tool can start it. The
tool keeps its files in \`.tool-browser/\` in the working directory.
`;
}

// The instructions name each tool by the bare name the capsule offers it to the model
// under, which is the name the model calls it by.
const READ_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolRead);
const WRITE_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolWrite);
const EDIT_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolEdit);
const FIND_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolFind);
const CORPUS_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolCorpus);
const TRIGGER_TOOL = toolNameOf(DEFAULT_ARTIFACTS.toolNexusTrigger);

/** The instructions.md section describing tool-github, shown only when it is wired in. */
export function buildGithubToolInstructionsSection(): string {
  return `## Pushing and opening pull requests

\`git push\`, \`git fetch\`, \`git pull\` and \`gh\` do not work in this capsule — there is no git
credential and no \`gh\` login here. Push, fetch, and open or merge pull requests only through
\`${toolNameOf(GITHUB_TOOL_ARTIFACT)}\`.

- **Fetch to see what is on GitHub.** Call \`fetch\` \`{branch?}\` (the repo's default branch
  when omitted). Like \`git fetch\`, it updates \`origin/<branch>\` and never touches your
  branches or working tree; merge or rebase onto \`origin/<branch>\` yourself. Fetch after
  every merge, before starting new work from the default branch.
- **Push takes a commit SHA, not a branch.** Commit as usual, run \`git rev-parse HEAD\` to
  get the SHA, then call \`push\` with \`{head_sha, remote_branch}\`.
- **Open the pull request** with \`pr_create\` \`{title, body?, head, base, draft?}\`. It returns
  \`{number, url, head_sha}\`; share the \`url\` with the developer.
- **Merge only what you have seen.** Call \`pr_view\` \`{number}\` and take its \`head_sha\`,
  then call \`pr_merge\` with \`{number, expected_head_sha}\`. If it answers \`head_moved\`,
  the pull request changed since you looked: call \`pr_view\` again and re-check before
  merging. Never retry a merge blind.
`;
}

// The credential gateway on the driver's own entry: the runtime holds the key, the
// driver never sees it, and every call it makes to `gateway.endpoint` goes out with
// the header that artifact's `upstream_auth:` names. Required on a `transport: http`
// driver, and refused on a `transport: process` one — that harness reaches its
// provider itself, with its own login.
//
// `gateway.endpoint` is the network grant for those requests on its own, which is
// why `capabilities.network.allow` names no provider host: an entry there would
// grant every tool and shell subprocess unkeyed reach to it instead, and mur
// reports that as W-SEC-025.
function buildGatewayBlock(entry: ModelTableEntry): string {
  if (entry.transport !== "http") return "";
  return `    gateway:
      endpoint: ${entry.endpoint}
      api_key: ${apiKeyReference(entry)}
`;
}

// `capabilities.env.allow` is the whole environment the harness process starts
// with, and a variable the driver's describe() requires but the manifest omits
// refuses the launch with E-CAP-019. HOME is what locates the login store the
// harness authenticates out of; PATH is what an npm-shaped install needs to start
// at all. An http capsule declares neither: its key reaches the provider through
// the runtime's own credential path, never through a guest's environment.
function buildEnvCapability(entry: ModelTableEntry): string {
  if (entry.transport !== "process") return "";
  return `  env:
    allow:
      - HOME
      - PATH
`;
}

// What the driver's describe() says the harness needs beyond the capsule's own grants:
// `capabilities.harness.paths` for its directories and `capabilities.network.allow` for
// its hosts. Both are required on `transport: process`; without them the launch is
// refused with E-CAP-021. An http capsule declares neither (see buildGatewayBlock).
// `nexus transit operator init` writes the same lines into an operator's manifest.
export function buildHarnessCapability(entry: ModelTableEntry): string {
  if (entry.transport !== "process") return "";
  const paths = entry.harnessNeeds.paths
    .map((need) => `      - path: ${need.path}\n        access: ${need.access}\n`)
    .join("");
  const hosts = entry.harnessNeeds.hosts.map((host) => `      - ${host}\n`).join("");
  return `  harness:
    paths:
${paths}  network:
    allow:
${hosts}`;
}

// `context.max_tokens` is read by the compaction the runtime performs, which only
// happens on `transport: http`. Under `transport: process` it parses and does
// nothing, so writing it would promise a ceiling nothing enforces.
function buildContextBlock(entry: ModelTableEntry): string {
  if (entry.transport !== "http") return "";
  return `
context:
  max_tokens: 200000
`;
}

/**
 * The entry's effort and thinking as direct children of `inference:`, indented two spaces,
 * each line ending in a newline; "" when the entry sets neither. The wizard and
 * `nexus transit operator init` both write them through this one function.
 */
export function inferenceSettingsLines(entry: ModelTableEntry): string {
  return entry.thinking === undefined ? "" : `  thinking: ${entry.thinking}\n`;
}

// The `inference:` body, indented two spaces, with no trailing newline.
//
// No `max_turns`: murmur sets no turn cap of its own, and a cap reports a long
// task that reaches it as failed. The call deadline and the session bound it.
//
// Under `transport: process` there is no model: the harness reaches its provider
// with its own login and picks whatever model that subscription defaults to.
// `inference.max_session_tokens` is a manifest error on that transport and is never
// written on either. The upstream and the key live on the driver entry's `gateway:`
// block, which is the only place a manifest names them.
//
// `inference.compaction` names its own model, so it inherits neither `effort` nor
// `thinking` and none is written there.
//
// `instruction_files` is written on both transports: murmur appends each listed
// work-folder file to the system prompt after instructions.md, and nexus lists the
// two names coding agents read their project rules from.
function buildInferenceBody(entry: ModelTableEntry): string {
  const common = `  system_prompt_file: ./instructions.md
${instructionFilesLine(2)}
  driver:
    artifact: ${entry.driverArtifact}`;

  if (entry.transport === "process") {
    return `  transport: process
${inferenceSettingsLines(entry)}${common}`;
  }

  return `  transport: http
  model: ${entry.model}
${inferenceSettingsLines(entry)}${common}
  compaction:
    model: ${entry.compactionModel}
    system_prompt_file: ./compaction.md`;
}

export function buildInstructionsMd(values: ManifestValues): string {
  const entry = MODEL_TABLE[values.model];
  return `# ${values.name}

You are an interactive coding assistant running inside a Murmur capsule, talking
with a developer through nexus. Work directly in the current working directory:
read files, edit them, run commands, and report back in plain language what you
did and why.

## What this capsule grants

\`bash\` runs a whole shell line. It runs any program installed under /usr or
/opt, and programs you build or install in the working directory. A program
anywhere else is refused with exit code 126. Writes stay inside the
working directory and the session's temporary folder. \`${READ_TOOL}\`,
\`${WRITE_TOOL}\`, \`${EDIT_TOOL}\` and \`${FIND_TOOL}\` read, write, edit and search
files.

When you need something this capsule does not grant, say what you needed
instead of building a workaround.

## Changing files

Each \`${WRITE_TOOL}\` and \`${EDIT_TOOL}\` call is shown to the developer as a diff
in their terminal. A file changed through bash does not show there, so make
your changes through those two tools.

## Saying what you are doing

Put one short line before each group of related steps: what you are about to
do and why it is next. The developer reads that line while you work, and the
commands fold away behind it. The closing summary needs no such line.

## The developer's git history

You have \`git\` through bash. Read-only git — \`diff\`, \`status\`, \`log\`,
\`show\`, \`blame\` — is fine. Do not commit, branch, stash, reset, or rebase
unless the developer asks you to. Their working tree is real work, often with
their own uncommitted changes in it.

${buildCommitAttributionSection()}
## Notes that outlive the session

\`${CORPUS_TOOL}\` keeps notes across sessions with this capsule. Its \`note\` type,
with tags, is for a decision or a finding you would want back later; scratch
output does not belong there.

${buildCompactionParagraph(entry)}

${capsuleInstructionsSection(TRIGGER_TOOL)}
${values.githubTool ? buildGithubToolInstructionsSection() + "\n" : ""}${values.browser ? buildBrowserInstructionsSection(values.browser.grant) + "\n" : ""}## Model

${buildModelParagraph(entry)}
`;
}

/**
 * What a durable note protects context from, in the terms that transport runs
 * on. Under `transport: http` the runtime performs the compaction itself, on
 * the budget `context.max_tokens` sets and with compaction.md as its prompt, so
 * the instructions can speak of it as something this capsule does. Under
 * `transport: process` the manifest declares no compaction at all: the harness
 * manages its own context and compacts it when it decides to, answering to
 * nothing here for what it drops. The advice is the same on both; promising the
 * wrong mechanism is what makes it untrustworthy.
 */
function buildCompactionParagraph(entry: ModelTableEntry): string {
  if (entry.transport === "process") {
    return `A note also outlives compaction. The harness manages its own context and
compacts it on its own schedule — nothing in this capsule is consulted about
what it keeps, so write down anything you would want back afterwards while
you still have it.`;
  }
  return `A note also outlives compaction. This conversation is summarised once it
outgrows the context budget, and a note is how something comes through that
pass verbatim rather than as a line in the summary.`;
}

/** The opening sentence of the instructions' Model section, in the terms that transport runs on. */
function buildModelParagraph(entry: ModelTableEntry): string {
  if (entry.transport === "process") {
    return `This capsule runs on a ${entry.label} subscription: the \`${entry.harnessBinary}\` CLI
drives the conversation and picks the model, and none of the developer's own
configuration is loaded into it.`;
  }
  return `This capsule talks to ${entry.label} (\`${entry.model}\`).`;
}

export function buildCompactionMd(values: ManifestValues): string {
  return `# Compaction instructions for ${values.name}

When the conversation is compacted, produce a summary that lets the capsule
pick the task back up without re-reading everything that came before. Favor
concrete facts over impressions: which files were opened and changed, which
commands were run and what they returned, which approaches were already tried
and ruled out, and what the developer explicitly asked for versus what was
inferred along the way.

Preserve anything that would be expensive to reconstruct — the shape of a bug
that took several tool calls to isolate, the specific reason an earlier
approach was abandoned, any file paths, identifiers, or command output that a
later turn is likely to need verbatim. Drop narration, restated tool output
that doesn't add information, and back-and-forth that resolved without
lasting consequence.

Keep the summary as a plain prose account, not a transcript replay — the goal
is a briefing a fresh reader could act on, not a compressed log of everything
that happened.
`;
}

// The capsule runtime writes shell output too long to return into logs/ at the
// top of the working directory. Anchored, so a logs/ deeper in the project is
// not swept up with it.
const LOGS_GITIGNORE_ENTRY = "/logs/";

// tool-browser keeps each browser's profile, log and screenshots under .tool-browser/
// in the working directory and never removes an ended session's folder.
export const TOOL_BROWSER_GITIGNORE_ENTRY = "/.tool-browser/";

/** The `# Nexus` section for a fresh .gitignore; with `browser`, its last line ignores .tool-browser/. */
export function buildGitignore(opts: { browser?: boolean } = {}): string {
  return `# Nexus
/.nexus/
/.murmur/
/compaction.md
/instructions.md
/task.md
${LOGS_GITIGNORE_ENTRY}
${opts.browser ? `${TOOL_BROWSER_GITIGNORE_ENTRY}\n` : ""}`;
}

function gitignoreHasLine(text: string, spellings: readonly string[]): boolean {
  return text.split(/\r?\n/).some((line) => spellings.includes(line.trim()));
}

/** Whether .gitignore text already ignores the top-level logs directory, in any common spelling. */
export function gitignoreCoversLogs(text: string): boolean {
  return gitignoreHasLine(text, ["logs", "logs/", "/logs", "/logs/"]);
}

/** Whether .gitignore text already ignores tool-browser's work folder, in any common spelling. */
export function gitignoreCoversToolBrowser(text: string): boolean {
  return gitignoreHasLine(text, [".tool-browser", ".tool-browser/", "/.tool-browser", "/.tool-browser/"]);
}

/**
 * Adds `entry` to existing .gitignore text: at the end of its `# Nexus` section when it
 * has one, otherwise as a new `# Nexus` section at the end.
 */
function withNexusEntry(text: string, entry: string): string {
  const lines = text.split("\n");
  const heading = lines.findIndex((line) => line.trim() === "# Nexus");
  if (heading !== -1) {
    let end = heading + 1;
    while (end < lines.length && lines[end].trim() !== "" && !lines[end].startsWith("#")) end++;
    lines.splice(end, 0, entry);
    return lines.join("\n");
  }
  if (text === "") return `# Nexus\n${entry}\n`;
  const base = text.endsWith("\n") ? text : text + "\n";
  const gap = base.endsWith("\n\n") ? "" : "\n";
  return `${base}${gap}# Nexus\n${entry}\n`;
}

/** Adds the logs entry to existing .gitignore text (see withNexusEntry). */
export function withLogsEntry(text: string): string {
  return withNexusEntry(text, LOGS_GITIGNORE_ENTRY);
}

/** Adds the .tool-browser/ entry to existing .gitignore text (see withNexusEntry). */
export function withBrowserGitignoreEntry(text: string): string {
  return withNexusEntry(text, TOOL_BROWSER_GITIGNORE_ENTRY);
}

export interface WrittenWizardFiles {
  readonly manifestPath: string;
  readonly instructionsPath: string;
  // Undefined under `transport: process`, where the manifest names no compaction
  // for it to hold instructions for.
  readonly compactionPath?: string;
  // Set when .gitignore was written or had an entry added; undefined when an
  // existing one already covered what it needs and was left as-is.
  readonly gitignorePath?: string;
}

// Writes the capsule's files into `dir`: murmur.yaml over the seed the caller already
// holds there, then instructions.md and — where the manifest names it — compaction.md,
// neither of which may already exist. Checking that nothing is in the way, and owning
// murmur.yaml before and after, is the caller's part: see scaffold.ts.
//
// A `transport: process` manifest declares no compaction, because the harness
// manages its own context, so no compaction.md is written for it: a file the
// capsule never reads is one more thing to keep in step with nothing.
//
// .gitignore is seeded alongside them but never stands in their way: the directory
// being seeded is the developer's own project, which very often already has one. An
// existing .gitignore only ever gains the logs entry, and with the browser tool the
// .tool-browser/ entry, each only when it does not already have one. logs/ is
// created if it is missing.
//
// On a throw, everything this call created other than murmur.yaml is removed again
// before the error propagates, and nothing that existed before it has been changed.
export function writeWizardFiles(dir: string, values: ManifestValues): WrittenWizardFiles {
  const manifestPath = path.join(dir, "murmur.yaml");
  const instructionsPath = path.join(dir, "instructions.md");
  const compactionPath =
    MODEL_TABLE[values.model].transport === "http" ? path.join(dir, "compaction.md") : undefined;
  const gitignorePath = path.join(dir, ".gitignore");
  const logsDir = path.join(dir, "logs");

  const created: string[] = [];
  let createdLogsDir = false;
  let wroteGitignore = false;
  let updatedGitignore = false;
  try {
    fs.writeFileSync(manifestPath, buildManifestYaml(values));
    fs.writeFileSync(instructionsPath, buildInstructionsMd(values), { flag: "wx" });
    created.push(instructionsPath);
    if (compactionPath) {
      fs.writeFileSync(compactionPath, buildCompactionMd(values), { flag: "wx" });
      created.push(compactionPath);
    }
    try {
      fs.writeFileSync(gitignorePath, buildGitignore({ browser: values.browser !== undefined }), { flag: "wx" });
      created.push(gitignorePath);
      wroteGitignore = true;
    } catch (err) {
      // A .gitignore that already exists is the expected case, not a failure.
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!fs.existsSync(logsDir)) {
      fs.mkdirSync(logsDir);
      createdLogsDir = true;
    }
    // Last, so nothing after it can fail and leave the developer's file changed.
    if (!wroteGitignore) {
      const before = fs.readFileSync(gitignorePath, "utf8");
      let text = before;
      if (!gitignoreCoversLogs(text)) text = withLogsEntry(text);
      if (values.browser !== undefined && !gitignoreCoversToolBrowser(text)) text = withBrowserGitignoreEntry(text);
      if (text !== before) {
        fs.writeFileSync(gitignorePath, text);
        updatedGitignore = true;
      }
    }
  } catch (err) {
    for (const p of created) fs.rmSync(p, { force: true });
    if (createdLogsDir) fs.rmSync(logsDir, { recursive: true, force: true });
    throw err;
  }

  return {
    manifestPath,
    instructionsPath,
    ...(compactionPath ? { compactionPath } : {}),
    ...(wroteGitignore || updatedGitignore ? { gitignorePath } : {}),
  };
}

