// `nexus skills`: declare a skill artifact in murmur.yaml, or remove its declaration.
//
// `add` lets `mur install` fetch and pin the artifact, then declares the version
// murmur.lock pinned; `mur install` itself never touches murmur.yaml. `rm` edits
// only murmur.yaml and runs no `mur` command. Every refusal leaves the manifest as
// it was. Listing is `nexus slash ls`, which lists every kind.

import fs from "node:fs";
import path from "node:path";

import { resolveInstallCwd } from "./artifactSetup.js";
import { toolNameOf } from "./artifactNames.js";
import { runInstallArtifact } from "./installRunner.js";
import { addSkillArtifactDeclaration, findDeclaredArtifacts, removeSkillArtifactDeclaration } from "./manifestSkills.js";
import { explainMurFailure } from "./murDiagnostics.js";
import { readMurList } from "./murList.js";
import { readLockedVersions } from "./murmurLock.js";
import { errorMessage } from "./util.js";

interface SkillsCliIo {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export const SKILLS_USAGE = `Usage
  $ nexus skills add <scope>/<name>[@<version>] [--manifest <path>]
  $ nexus skills rm <name> [--manifest <path>]

  add              Install a skill artifact with mur install, then declare the
                   version murmur.lock pinned in the manifest's artifacts: list
  rm               Remove a skill artifact's declaration (its scoped name, or the
                   name / shows); mur's store and murmur.lock are left alone
  --manifest, -m   The manifest to edit (default: ./murmur.yaml)

  A running capsule offers a change only after it restarts. nexus slash ls lists
  the skill artifacts / reaches, and the installed ones it does not.
`;

const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*(@[^\s@/]+)?$/;

export async function runSkillsCli(argv: string[], io: SkillsCliIo): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    io.stdout.write(SKILLS_USAGE);
    return 0;
  }
  if (verb !== "add" && verb !== "rm") {
    io.stderr.write(`nexus skills: unknown command ${verb}\n\n${SKILLS_USAGE}`);
    return 2;
  }

  let manifestFlag: string | undefined;
  const positional: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--help" || arg === "-h") {
      io.stdout.write(SKILLS_USAGE);
      return 0;
    }
    if (arg === "--manifest" || arg === "-m") {
      if (i + 1 >= rest.length) return usageError(io, verb, `${arg} needs a path`);
      manifestFlag = rest[++i];
    } else if (arg.startsWith("--manifest=")) {
      manifestFlag = arg.slice("--manifest=".length);
    } else if (arg.startsWith("-")) {
      return usageError(io, verb, `unknown flag ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length === 0) return usageError(io, verb, verb === "add" ? "missing <scope>/<name>[@<version>]" : "missing <name>");
  if (positional.length > 1) return usageError(io, verb, `unexpected argument ${positional[1]}`);

  const manifestPath = path.resolve(io.cwd, manifestFlag ?? "murmur.yaml");
  let manifestText: string;
  try {
    manifestText = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      io.stderr.write(`nexus skills: no murmur.yaml at ${manifestPath}; run nexus here once to create one, or pass --manifest\n`);
    } else {
      io.stderr.write(`nexus skills: cannot read ${manifestPath}: ${errorMessage(err)}\n`);
    }
    return 1;
  }

  return verb === "add" ? add(positional[0], manifestPath, manifestText, io) : remove(positional[0], manifestPath, manifestText, io);
}

function usageError(io: SkillsCliIo, verb: string, what: string): number {
  io.stderr.write(`nexus skills ${verb}: ${what}\n\n${SKILLS_USAGE}`);
  return 2;
}

async function add(ref: string, manifestPath: string, manifestText: string, io: SkillsCliIo): Promise<number> {
  if (!REFERENCE.test(ref)) {
    io.stderr.write(`nexus skills add: ${ref} is not a <scope>/<name>[@<version>] reference, for example local/review-notes@0.1.0\n\n${SKILLS_USAGE}`);
    return 2;
  }
  const at = ref.indexOf("@");
  const name = at === -1 ? ref : ref.slice(0, at);
  const unchanged = `${manifestPath} was not changed.`;
  const refuse = (message: string): number => {
    io.stderr.write(`nexus skills: ${message}\n`);
    return 1;
  };

  const list = findDeclaredArtifacts(manifestText);
  if (!list.ok) return refuse(`cannot declare ${name} in ${manifestPath}: ${list.reason}. ${unchanged}`);
  const declared = list.items.find((item) => item.name === name)
    ?? list.items.find((item) => toolNameOf(item.name) === toolNameOf(name));
  if (declared) {
    const how = `version ${declared.version ?? (declared.source === undefined ? "unset" : "local source")}, runtime ${declared.runtime ?? "unset"}`;
    if (declared.name === name) {
      return refuse(
        `${name} is already declared in ${manifestPath} (${how}); run nexus skills rm ${name} first to declare another version. ${unchanged}`,
      );
    }
    const first = declared.runtime === "skill"
      ? `run nexus skills rm ${declared.name} first to declare ${name} instead`
      : `remove ${declared.name} from the manifest first to declare ${name} instead`;
    return refuse(
      `${declared.name} (${how}) is declared in ${manifestPath} under the tool name ${toolNameOf(name)}, which ${name} would share: `
        + `the model calls each artifact by the part of its name after /, so mur refuses two artifacts with one tool name (E-CAP-020); ${first}. ${unchanged}`,
    );
  }

  const cwd = resolveInstallCwd(manifestPath, io.cwd);
  let output = "";
  let result;
  try {
    result = await runInstallArtifact(ref, cwd, (chunk) => {
      output += chunk;
      io.stderr.write(chunk);
    });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const why = code === "ENOENT" ? "mur is not on $PATH" : errorMessage(err);
    return refuse(`mur install ${ref} could not run: ${why}. ${unchanged}`);
  }
  if (result.code !== 0) {
    const how = result.code === null ? `was stopped by ${result.signal}` : `exited ${result.code}`;
    const explained = explainMurFailure(output);
    return refuse(`mur install ${ref} ${how}; ${unchanged}${explained === undefined ? "" : `\n${explained}`}`);
  }

  let version: string | undefined;
  try {
    version = readLockedVersions(fs.readFileSync(path.join(cwd, "murmur.lock"), "utf8")).get(name);
  } catch {
    // No murmur.lock: nothing pinned.
  }
  if (version === undefined) {
    return refuse(`mur install ${ref} succeeded, but ${path.join(cwd, "murmur.lock")} pins no version of ${name}, so nexus declared nothing. ${unchanged}`);
  }

  const installed = `mur installed ${name} ${version} and pinned it in murmur.lock, but nexus declared nothing`;
  const listed = readMurList({ cwd, env: io.env, all: false });
  if (!listed.ok) return refuse(`${listed.error}; ${installed}. ${unchanged}`);
  const row = listed.rows.find((r) => r.name === name && r.version === version);
  if (row === undefined) {
    return refuse(`mur list does not show ${name} ${version} in the project store (${installed}). ${unchanged}`);
  }
  if (row.runtime !== "skill") {
    return refuse(`${name} ${version} has runtime ${row.runtime}, not skill: ${installed}. ${unchanged}`);
  }

  // Read again: the manifest is written from what is on disk now, not from before the install.
  let current: string;
  try {
    current = fs.readFileSync(manifestPath, "utf8");
  } catch (err) {
    return refuse(`cannot read ${manifestPath}: ${errorMessage(err)}; ${installed}.`);
  }
  const edit = addSkillArtifactDeclaration(current, name, version);
  if (!edit.ok) {
    const why = edit.kind === "declared"
      ? edit.item.name === name ? `${name} is already declared there` : `${edit.item.name} declared there holds the tool name ${toolNameOf(name)}`
      : edit.reason;
    return refuse(`cannot declare ${name} in ${manifestPath}: ${why}; ${installed}. ${unchanged}`);
  }
  fs.writeFileSync(manifestPath, edit.text);
  io.stdout.write(
    `Declared ${name} ${version} (runtime: skill) in ${manifestPath}, the version murmur.lock pinned.\n`
      + `Restart the capsule to offer it to the model; in nexus, /${toolNameOf(name)} sends it.\n`,
  );
  return 0;
}

function remove(name: string, manifestPath: string, manifestText: string, io: SkillsCliIo): number {
  const refuse = (message: string): number => {
    io.stderr.write(`nexus skills: ${message}\n`);
    return 1;
  };
  const edit = removeSkillArtifactDeclaration(manifestText, name);
  if (!edit.ok) {
    switch (edit.kind) {
      case "unreadable":
        return refuse(`cannot edit ${manifestPath}: ${edit.reason}`);
      case "not-declared":
        return refuse(`no skill artifact named ${name} is declared in ${manifestPath}`);
      case "not-a-skill":
        return refuse(`${edit.item.name} is declared with runtime ${edit.item.runtime ?? "unset"}; nexus skills rm removes only skill artifacts`);
      case "ambiguous":
        return refuse(
          `${name} names more than one skill artifact declared in ${manifestPath}: ${edit.matches.map((m) => m.name).join(", ")}; pass the scoped name`,
        );
    }
  }
  fs.writeFileSync(manifestPath, edit.text);
  io.stdout.write(
    `Removed ${edit.item.name} from ${manifestPath}. It stays installed: mur's store and murmur.lock are unchanged.\n`
      + "Restart the capsule to stop offering it to the model.\n",
  );
  return 0;
}
