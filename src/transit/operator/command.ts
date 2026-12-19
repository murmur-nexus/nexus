import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { DEFAULT_ARTIFACTS, UNPUBLISHED_OPERATOR_SKILL } from "../../artifactNames.js";
import { resolveLockedVersion } from "../../artifactPin.js";
import { buildRateLimitGuidance, detectGitHubRateLimit, githubTokenState } from "../../githubRateLimit.js";
import { runInstallArtifact } from "../../installRunner.js";
import { reconcileHarnessGrant } from "../../manifestHarnessGrant.js";
import { validateName } from "../../manifestTemplate.js";
import { DEFAULT_MODEL_CHOICE, MODEL_TABLE, type ModelChoice } from "../../modelTable.js";
import { explainMurDiagnostic, parseMurDiagnostics } from "../../murDiagnostics.js";
import type { InstallArtifactFn } from "../../scaffold.js";
import { boardPaths } from "../board/index.js";
import { badProtectEntry } from "../boardTool/protect.js";
import { toolKeyPath } from "../boardTool/serve.js";
import { errorMessage, line } from "../../util.js";
import { presetFileFor, UsageError, workspaceProjectRefusal, writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { formatIssue, loadPreset, PresetLoadError, type Preset } from "../preset/index.js";
import { DirectoryProvider, GitCloneProvider, GitWorktreeProvider, createWorkspaceProvider } from "../workspace/index.js";
import type { WorkspaceKind } from "../workspace/types.js";
import { formatFileOutcome, initOwns, placeOperatorFiles, readRecordedGrant } from "./files.js";
import {
  describeGrant,
  formatGrantChange,
  grantChange,
  grantFromManifest,
  operatorGrantOf,
  referenceGrant,
  sameGrant,
  type OperatorGrant,
  type RecordedGrant,
} from "./grant.js";
import {
  buildOperatorInstructions,
  buildOperatorManifest,
  buildOperatorReadme,
  defaultToolPort,
  operatorArtifacts,
  operatorNextCommands,
  protectedStages,
  type OperatorValues,
} from "./render.js";

// `nexus transit operator init`: writes a ready operator capsule into
// <project>/.nexus/transit/operators/<name>/ and starts nothing. Its only process
// is `mur install <artifact>`, in a staging directory of its own, to learn the
// versions mur picks; it never runs a capsule, never opens the board and never
// registers a subscription. The files describe the grant the preset's
// `operator:` block states, else the grant in the operator's own murmur.yaml,
// else the reference grant for a new operator. cli.ts loads this module only
// for `operator`.

const PREFIX = "nexus transit operator";

/** The lines of mur's output kept when it printed no diagnostic, as the first-run scaffold keeps them. */
const OUTPUT_TAIL_LINES = 20;

interface InitFlags {
  name: string;
  projectDir: string;
  presetFlag: string | undefined;
  model: ModelChoice;
  toolPort: number | null;
}

function parseInitFlags(args: readonly string[], io: TransitCliIo): InitFlags | "help" {
  const { values, positionals } = parseArgs({
    args: [...args],
    strict: true,
    allowPositionals: true,
    options: {
      name: { type: "string" },
      project: { type: "string" },
      preset: { type: "string" },
      model: { type: "string" },
      "tool-port": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return "help";
  if (positionals.length > 0) throw new UsageError(`${PREFIX} init: unexpected argument "${positionals[0]}"`);
  const name = values.name ?? "operator";
  const valid = validateName(name);
  if (!valid.valid) throw new UsageError(`${PREFIX} init: --name ${JSON.stringify(name)}: ${valid.reason ?? "not a valid name"}`);
  const choices = Object.keys(MODEL_TABLE);
  const model = values.model ?? DEFAULT_MODEL_CHOICE;
  if (!choices.includes(model)) throw new UsageError(`${PREFIX} init: --model must be one of ${choices.join(", ")}, got ${JSON.stringify(model)}`);
  let toolPort: number | null = null;
  const rawPort = values["tool-port"];
  if (rawPort !== undefined) {
    if (!/^\d+$/.test(rawPort) || Number(rawPort) < 1 || Number(rawPort) > 65535) {
      throw new UsageError(`${PREFIX} init: --tool-port must be an integer from 1 to 65535, got ${JSON.stringify(rawPort)}`);
    }
    toolPort = Number(rawPort);
  }
  return {
    name,
    projectDir: path.resolve(io.cwd, values.project ?? "."),
    presetFlag: values.preset,
    model: model as ModelChoice,
    toolPort,
  };
}

/** Why `mur install <artifact>` failed, as the first-run scaffold words a failed resolve, ending in `nothing was written`. */
function resolveFailureLines(artifact: string, output: string, spawnError: string | undefined): string[] {
  const command = `mur install ${artifact}`;
  const lines = [`${PREFIX}: could not resolve ${artifact}: \`${command}\` failed.`];
  if (spawnError !== undefined) {
    lines.push(`\`mur\` could not be started: ${spawnError} — is mur on PATH?`);
  } else {
    const diagnostics = parseMurDiagnostics(output);
    const headline = diagnostics[0] === undefined ? undefined : explainMurDiagnostic(diagnostics[0]);
    if (headline !== undefined) lines.push(headline);
    for (const d of diagnostics) {
      lines.push(`error[${d.code}]: ${d.message}`);
      if (d.hint !== undefined) lines.push(`  hint: ${d.hint}`);
    }
    if (diagnostics.length === 0) lines.push(...output.split(/\r?\n/).filter((l) => l.trim() !== "").slice(-OUTPUT_TAIL_LINES));
    if (detectGitHubRateLimit(output)) lines.push(...buildRateLimitGuidance(githubTokenState(), command));
  }
  if (artifact === DEFAULT_ARTIFACTS.toolTransitBoardRelay) {
    lines.push(
      `${artifact} is the board tool's relay, published from murmur-artifacts; no capsule can reach the board tool until \`mur install ${artifact}\` succeeds.`,
    );
  }
  lines.push("nothing was written");
  return lines;
}

type Resolved = { ok: true; versions: Record<string, string> } | { ok: false; lines: string[] };

/**
 * The version mur picks for each artifact, in order, resolved in a fresh staging
 * directory under the system's temporary folder that is always removed again. An
 * artifact that fails stops it.
 */
async function resolveVersions(name: string, artifacts: readonly string[], installArtifact: InstallArtifactFn): Promise<Resolved> {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-operator-"));
  try {
    fs.writeFileSync(path.join(staging, "murmur.yaml"), `name: ${name}\nversion: "1.0.0"\n`);
    const versions: Record<string, string> = {};
    // One at a time: every install upserts the same murmur.lock.
    for (const artifact of artifacts) {
      const r = await resolveLockedVersion(artifact, staging, installArtifact);
      if (!r.ok) return { ok: false, lines: resolveFailureLines(artifact, r.output, r.spawnError) };
      versions[artifact] = r.version;
    }
    return { ok: true, versions };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function realpathOrSame(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Where the preset's workspaces live: one root per distinct provider of a stage or
 * track that runs work, skipping `none`, first found first. A provider that will not
 * build is a note, never a failure. Runs git read-only and contacts no remote.
 */
export async function findWorkRoots(preset: Preset, projectDir: string): Promise<{ roots: { root: string; kind: WorkspaceKind }[]; notes: string[] }> {
  const specs: { label: string; spec: Preset["stages"][number]["effectiveWorkspaceProvider"] }[] = [];
  for (const stage of preset.stages) {
    if (stage.work.kind === "single") specs.push({ label: stage.name, spec: stage.effectiveWorkspaceProvider });
    if (stage.work.kind === "tracks") {
      for (const track of stage.work.tracks) specs.push({ label: track.address, spec: track.effectiveWorkspaceProvider });
    }
  }
  const seen = new Set<string>();
  const roots: { root: string; kind: WorkspaceKind }[] = [];
  const notes: string[] = [];
  for (const { label, spec } of specs) {
    if (spec.type === "none") continue;
    const key = JSON.stringify([spec.type, spec.config]);
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const provider = await createWorkspaceProvider(spec, { projectDir });
      if (provider === null) continue;
      let root: string;
      if (provider instanceof DirectoryProvider) root = provider.root;
      else if (provider instanceof GitCloneProvider || provider instanceof GitWorktreeProvider) root = provider.base;
      else continue;
      if (!roots.some((r) => r.root === root)) roots.push({ root, kind: provider.kind });
    } catch (err) {
      notes.push(`note: could not find where ${label}'s workspaces live: ${errorMessage(err)}`);
    }
  }
  return { roots, notes };
}

/** `nexus transit operator <args>`; the only subcommand is `init`. */
export async function runOperatorCommand(
  args: readonly string[],
  io: TransitCliIo,
  deps: { installArtifact?: InstallArtifactFn } = {},
): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  if (sub !== "init") return writeUsageError(io, `${PREFIX}: the only subcommand is init`);

  // 1. Flags.
  let flags: InitFlags;
  try {
    const parsed = parseInitFlags(rest, io);
    if (parsed === "help") {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    flags = parsed;
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `${PREFIX} init: ${errorMessage(err)}`);
  }
  const given = flags.projectDir;

  // 2. Not a card's workspace.
  const refusal = workspaceProjectRefusal(given);
  if (refusal !== null) {
    line(io.stderr, `nexus transit: ${refusal}`);
    return 1;
  }

  // 3. A board, checked by its content file alone; never opened.
  const { contentFile } = boardPaths(given);
  if (!fs.existsSync(contentFile)) {
    line(io.stderr, `nexus transit: no board in ${given}: ${contentFile} does not exist`);
    return 1;
  }
  const board = fs.realpathSync(given);

  // 4. The preset.
  const presetFile = presetFileFor(io, given, flags.presetFlag);
  if (!fs.existsSync(presetFile)) {
    line(io.stderr, `${PREFIX}: no preset at ${presetFile}; write one there, or name another file with --preset`);
    return 1;
  }
  let preset: Preset;
  try {
    preset = (await loadPreset(presetFile)).preset;
  } catch (err) {
    line(io.stderr, `${PREFIX}: the preset ${presetFile} did not load`);
    if (err instanceof PresetLoadError) {
      for (const issue of err.issues) line(io.stderr, `  ${formatIssue(issue)}`);
    } else {
      line(io.stderr, `  ${errorMessage(err)}`);
    }
    return 1;
  }

  // 5. The folder, if it exists, is a directory.
  const operatorDir = path.join(board, ".nexus", "transit", "operators", flags.name);
  if (fs.existsSync(operatorDir) || isLink(operatorDir)) {
    let isDir = false;
    try {
      isDir = fs.statSync(operatorDir).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      line(io.stderr, `${PREFIX}: ${operatorDir} exists and is not a directory; move it away, or pick another --name`);
      return 1;
    }
  }

  // 5b. The grant: the preset's operator: block, else the operator's own murmur.yaml's, else the reference grant.
  const manifestFile = path.join(operatorDir, "murmur.yaml");
  const existing = fs.existsSync(manifestFile) || isLink(manifestFile);
  const fromPreset = operatorGrantOf(preset);
  let grant: OperatorGrant;
  if (fromPreset !== null && (!existing || initOwns(operatorDir, "murmur.yaml"))) {
    grant = fromPreset;
  } else if (!existing) {
    grant = referenceGrant(protectedStages(preset));
  } else {
    let read: ReturnType<typeof grantFromManifest>;
    try {
      read = grantFromManifest(fs.readFileSync(manifestFile, "utf8"));
    } catch (err) {
      read = { ok: false, reason: `cannot be read: ${errorMessage(err)}` };
    }
    if (!read.ok) {
      line(io.stderr, `${PREFIX}: ${manifestFile} ${read.reason}`);
      line(io.stderr, fromPreset === null ? "fix it, or move it away to start again from the reference grant" : "fix it, or move it away to write it from the preset");
      line(io.stderr, "nothing was written");
      return 1;
    }
    // A file a person changed stays only while it holds the preset's grant, so the
    // instructions and README never describe a grant the manifest does not hold.
    if (fromPreset !== null && !sameGrant(read.grant, fromPreset)) {
      line(io.stderr, `${PREFIX}: ${manifestFile} was changed since operator init wrote it, and the grant it holds is not the preset's operator: block`);
      line(io.stderr, `  murmur.yaml: ${describeGrant(read.grant)}`);
      line(io.stderr, `  preset:      ${describeGrant(fromPreset)}`);
      line(io.stderr, `make them the same (the relay's config: in murmur.yaml, or operator: in ${presetFile}), or move murmur.yaml away to write it from the preset`);
      line(io.stderr, "nothing was written");
      return 1;
    }
    grant = fromPreset ?? read.grant;
    if (read.grant.board !== null && realpathOrSame(read.grant.board) !== board) {
      line(
        io.stderr,
        `note: murmur.yaml grants the board ${read.grant.board}, not ${board}; the board tool refuses every call until they match. The fresh murmur.yaml.new grants ${board}.`,
      );
    }
    const bad = badProtectEntry(
      preset.stages.map((st) => st.name),
      read.grant.protect,
    );
    if (bad !== null) line(io.stderr, `note: ${bad.line}; the board tool refuses every move under this grant until murmur.yaml is fixed`);
  }

  // 6. The versions mur picks.
  const artifacts = operatorArtifacts(flags.model);
  const resolved = await resolveVersions(flags.name, artifacts, deps.installArtifact ?? runInstallArtifact);
  if (!resolved.ok) {
    for (const l of resolved.lines) line(io.stderr, l);
    return 1;
  }

  // 7. Where the clones live.
  const { roots, notes } = await findWorkRoots(preset, board);
  for (const n of notes) line(io.stderr, n);

  // 8. Render and place.
  const values: OperatorValues = {
    name: flags.name,
    model: flags.model,
    versions: resolved.versions,
    board,
    grant,
    presetFile,
    toolPort: flags.toolPort ?? defaultToolPort(board),
    keyFile: toolKeyPath(process.env, io.machineFile),
    operatorDir,
    workRoots: roots,
    rootNotes: notes,
    firstStage: preset.stages[0].name,
  };
  const files = {
    "murmur.yaml": buildOperatorManifest(values),
    "instructions.md": buildOperatorInstructions(values),
    "README.md": buildOperatorReadme(values),
  };
  const previous: RecordedGrant = readRecordedGrant(operatorDir) ?? {
    verbs: [...referenceGrant([]).verbs],
    protect: protectedStages(preset),
  };
  let outcomes;
  try {
    fs.mkdirSync(operatorDir, { recursive: true });
    outcomes = placeOperatorFiles(operatorDir, files, { verbs: [...grant.verbs], protect: [...grant.protect] });
  } catch (err) {
    line(io.stderr, `${PREFIX}: could not write ${operatorDir}: ${errorMessage(err)}`);
    return 1;
  }

  // 9. What was written, and what to run.
  for (const o of outcomes) line(io.stdout, formatFileOutcome(o));
  line(io.stdout, `versions: ${artifacts.map((a) => `${a} ${resolved.versions[a]}`).join(", ")}`);
  line(
    io.stdout,
    grant.source === "preset"
      ? `grant: the preset's operator: block in ${presetFile}`
      : existing
        ? `grant: read from ${manifestFile}`
        : "grant: the reference grant (a new operator)",
  );
  line(io.stdout, `verbs: ${grant.verbs.join(", ")}`);
  line(io.stdout, `protected stages: ${grant.protect.length === 0 ? "none" : grant.protect.join(", ")}`);
  if (existing) line(io.stdout, formatGrantChange(grantChange(previous, grant)));
  const manifestOutcome = outcomes.find((o) => o.file === manifestFile);
  if (manifestOutcome?.action === "kept") for (const n of keptManifestNotes(manifestFile)) line(io.stderr, n);
  line(io.stdout, "nothing was started and nothing was subscribed. To run it, on this host:");
  operatorNextCommands(values).forEach((cmd, i) => line(io.stdout, `  ${i + 1}. ${cmd}`));
  line(io.stdout, `The same steps, and how to attach from another machine and stop it, are in ${path.join(operatorDir, "README.md")}.`);
  return 0;
}

/**
 * What a kept murmur.yaml still needs that murmur.yaml.new has: removing the
 * unpublished skill, and the harness grant of its own process driver. A file that
 * cannot be read, or holds no grant, gets no note. The file is only read.
 */
function keptManifestNotes(manifestFile: string): string[] {
  let text: string;
  try {
    text = fs.readFileSync(manifestFile, "utf8");
  } catch {
    return [];
  }
  const read = grantFromManifest(text);
  if (!read.ok) return [];
  const notes: string[] = [];
  if (read.artifacts.includes(UNPUBLISHED_OPERATOR_SKILL)) {
    notes.push(
      `note: murmur.yaml declares ${UNPUBLISHED_OPERATOR_SKILL}, which no release publishes, so mur install fails until that entry is removed; murmur.yaml.new has none`,
    );
  }
  if (reconcileHarnessGrant(text).changed) {
    notes.push(
      "note: murmur.yaml was kept and lacks the harness grant its driver needs, so mur refuses its launch with E-CAP-021; copy capabilities.harness and capabilities.network from murmur.yaml.new",
    );
  }
  return notes;
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}
