// The command guard an unconfined launch makes sure of: a `murmur/hook-command-guard`
// entry in the manifest's `artifacts:` list, carrying the example rule set from the
// hook's README as its `config:`.
//
// Under `--unconfined` the capsule runs as the operator, with nothing between the
// agent's shell and the host but the manifest's own policy hooks. So before such a
// launch nexus adds the guard when the manifest declares none, pinned at the version
// `mur install` wrote to murmur.lock. From then on the entry is the operator's: an
// entry already declared, under any scope and with any config, is never rewritten,
// re-pinned or reinstalled.
//
// A targeted line splice, never regeneration, in the house style of manifestSkills.ts:
// removing the inserted lines gives back the original bytes.

import { COMMAND_GUARD_ARTIFACT, toolNameOf } from "./artifactNames.js";
import type { LockedVersionResolution } from "./artifactPin.js";
import { registryUnreachable } from "./artifactSetup.js";
import { detectGitHubRateLimit } from "./githubRateLimit.js";
import { findDeclaredArtifacts } from "./manifestSkills.js";
import type { DeclaredArtifactItem } from "./manifestSkills.js";
import { explainMurFailure, parseMurDiagnostics } from "./murDiagnostics.js";

// The README's "Example config" block, from `on_unclear` to the last `reason`, at the
// column of the keys directly under `config:`. Written with String.raw so every
// regular expression reads exactly as the README spells it. The README's trailing
// comment on `program: [cargo, rustup]` is left out: nexus writes no `#`.
const README_EXAMPLE_CONFIG = String.raw`on_unclear: deny
deny_programs: [mkfs, "mkfs.*", mke2fs, wipefs]
rules:
  - name: recursive-force-delete
    program: rm
    all_flags: [[-r, -R, --recursive], [-f, --force]]
    reason: "rm -rf deletes without asking. Delete the files you mean by name, or ask the operator."
  - name: delete-system-path
    program: rm
    any_flag: [[-r, -R, --recursive]]
    path_is: ["/", "~", /bin, /boot, /etc, /home, /lib, /opt, /usr, /var]
    reason: "A recursive delete of the root, the home folder or a system folder."
  - name: force-push
    program: git
    subcommand: push
    any_flag: [[-f, --force], --force-with-lease, --force-if-includes, --mirror]
    reason: "A force push rewrites the remote's history. Push without force, or ask the operator."
  - name: force-push-refspec
    program: git
    subcommand: push
    any_arg: ['^\+']
    reason: "A refspec starting with + force-pushes that branch."
  - name: push-to-main
    program: git
    subcommand: push
    any_arg: ['^\+?([^:]*:)?(refs/heads/)?(main|master)$']
    reason: "Pushing to main or master is the operator's step. Push a feature branch instead."
  - name: cargo-publish
    program: [cargo, rustup]
    subcommand: publish
    unless: [[--dry-run, -n]]
    reason: "Publishing a crate cannot be undone. Run cargo publish --dry-run instead."
  - name: dd-to-device
    program: dd
    any_arg: ['^of=/dev/(sd|hd|vd|xvd|nvme|mmcblk|disk|md|dm-|loop|mapper/)']
    reason: "dd onto a device overwrites the disk."
patterns:
  - pattern: '(curl|wget)\b[^|;&\n]*\|\s*(sudo\s+(-\S+\s+)*)?(env\s+)?(ba|da|z|k)?sh\b'
    reason: "A download piped into a shell runs code nobody has read. Download it, read it, then run it."`;

/**
 * The guard's `artifacts:` entry, one string per line, with its `-` at column
 * `itemIndent`: name, `runtime: hook`, the quoted `version`, and the README's example
 * rules as its `config:`.
 */
export function buildCommandGuardEntry(version: string, itemIndent: number): string[] {
  const pad = " ".repeat(itemIndent);
  return [
    `${pad}- name: ${COMMAND_GUARD_ARTIFACT}`,
    `${pad}  runtime: hook`,
    `${pad}  version: "${version}"`,
    `${pad}  config:`,
    ...README_EXAMPLE_CONFIG.split("\n").map((line) => `${pad}    ${line}`),
  ];
}

/**
 * Whether any item is a command guard: the same bare name as COMMAND_GUARD_ARTIFACT,
 * under any scope (`local/hook-command-guard` counts), whatever its config.
 */
export function manifestDeclaresCommandGuard(items: readonly DeclaredArtifactItem[]): boolean {
  const guard = toolNameOf(COMMAND_GUARD_ARTIFACT);
  return items.some((item) => toolNameOf(item.name) === guard);
}

type AddCommandGuardResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly kind: "unreadable"; readonly reason: string }
  | { readonly ok: false; readonly kind: "declared" };

/**
 * The manifest with the guard's entry added after the last `artifacts:` item (before
 * any blank lines that follow it), or right under `artifacts:` when the list is
 * empty; `artifacts: []` becomes `artifacts:`. Refused as `unreadable`, with
 * findDeclaredArtifacts' reason, when nexus does not edit the list's form, and as
 * `declared` when a guard is already there.
 */
export function addCommandGuardDeclaration(manifestText: string, version: string): AddCommandGuardResult {
  const list = findDeclaredArtifacts(manifestText);
  if (!list.ok) return { ok: false, kind: "unreadable", reason: list.reason };
  if (manifestDeclaresCommandGuard(list.items)) return { ok: false, kind: "declared" };

  const lines = manifestText.split("\n");
  if (list.form === "empty-flow") {
    lines[list.keyLine] = lines[list.keyLine].replace(/^(artifacts:)\s*\[\s*\]/, "$1");
  }
  const at = list.items.length > 0 ? list.items[list.items.length - 1].end : list.keyLine + 1;
  lines.splice(at, 0, ...buildCommandGuardEntry(version, list.itemIndent));
  return { ok: true, text: lines.join("\n") };
}

/** Why `mur install murmur/hook-command-guard` gave no pin, as a clause for commandGuardRefusal. */
export function commandGuardInstallCause(failure: Extract<LockedVersionResolution, { ok: false }>): string {
  if (failure.spawnError !== undefined) return `\`mur\` could not be started (${failure.spawnError})`;
  if (detectGitHubRateLimit(failure.output)) {
    return `\`mur install ${COMMAND_GUARD_ARTIFACT}\` hit GitHub's rate limit; set GITHUB_TOKEN and try again`;
  }
  if (registryUnreachable(failure.output)) return "the artifact registry could not be reached";
  return `\`mur install ${COMMAND_GUARD_ARTIFACT}\` failed: ${installFailureReason(failure.output)}`;
}

// mur ends a failure with a `hint:` line on what to try, which is no cause: the
// reason is the headline nexus knows for the code, else mur's own error line, else
// (for output with no `error[…]` line, such as the empty-lock note) its last line.
function installFailureReason(output: string): string {
  const explained = explainMurFailure(output);
  if (explained !== undefined) return explained;
  const diagnostic = parseMurDiagnostics(output)[0];
  if (diagnostic !== undefined) return `${diagnostic.code}: ${diagnostic.message}`;
  const lastLine = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("hint:"))
    .at(-1);
  return lastLine ?? "mur printed nothing";
}

/** The error-screen text for an unconfined launch stopped because the guard could not be declared. */
export function commandGuardRefusal(manifestPath: string, cause: string): string {
  const clause = cause.replace(/\.+$/, "");
  return (
    `nexus --unconfined did not start: before an unconfined launch nexus declares ${COMMAND_GUARD_ARTIFACT} ` +
    `in ${manifestPath}, so that something refuses destructive commands before they run, and ${clause}. ` +
    "The manifest was not changed. Fix that and run nexus --unconfined again."
  );
}

/** The detail of the "Command guard added" notice a session opens with after the guard was declared. */
export function commandGuardAddedNotice(manifestPath: string, version: string): string {
  return (
    `nexus declared ${COMMAND_GUARD_ARTIFACT} ${version} in ${manifestPath} with the example rules from its README, ` +
    "because this session runs unconfined. The rules are that entry's config:; edit them there. " +
    "Nexus never changes a hook-command-guard entry that is already declared."
  );
}

/** The title of that notice. */
export const COMMAND_GUARD_ADDED_TITLE = "Command guard added";
