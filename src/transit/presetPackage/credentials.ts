// Which variable holds each credential a package names, per board. A credential is never a
// value here: only the name of the variable mur resolves in a manifest's `${VAR}`. Each
// comes from `--credential <name>=<VARIABLE>`, else the variable this board's last install
// recorded, else the package's default. Nothing here reads a credential's value or asks
// for anything.

import { CREDENTIAL_VARIABLE, type PackageCredential } from "./manifest.js";

/** Where a credential's variable came from. */
export type CredentialSource = "credential" | "recorded" | "default";

export interface ResolvedCredential {
  name: string;
  /** The variable the board reads; matches `CREDENTIAL_VARIABLE`. */
  variable: string;
  source: CredentialSource;
  /** The package's description, unfilled (it may hold `{{ param.<name> }}`). */
  description: string | null;
}

const VARIABLE_RULE = "is not a variable name mur reads: upper-case letters, digits and underscores, not starting with a digit";

/**
 * The variable of each declared credential, in declaration order: the `--credential`
 * flag, the recorded variable, then the default. Problems are refusals: a flag naming an
 * undeclared credential, a flag or recorded variable that is not a valid name. A recorded
 * credential the package no longer declares is ignored here (the caller reports it).
 */
export function resolveCredentials(
  declared: readonly PackageCredential[],
  opts: { flags: ReadonlyMap<string, string>; recorded: Readonly<Record<string, string>> },
): { credentials: ResolvedCredential[]; problems: string[] } {
  const problems: string[] = [];
  const names = declared.map((c) => c.name);
  for (const name of opts.flags.keys()) {
    if (!names.includes(name)) {
      problems.push(`credential ${name}: the package declares no credential ${name}; ${names.length === 0 ? "it declares none" : `it declares ${names.join(", ")}`}`);
    }
  }
  const credentials: ResolvedCredential[] = [];
  for (const c of declared) {
    const flag = opts.flags.get(c.name);
    const recorded = Object.hasOwn(opts.recorded, c.name) ? opts.recorded[c.name] : undefined;
    let variable: string;
    let source: CredentialSource;
    if (flag !== undefined) {
      if (!CREDENTIAL_VARIABLE.test(flag)) {
        problems.push(`credential ${c.name}: ${JSON.stringify(flag)} from --credential ${VARIABLE_RULE}`);
        continue;
      }
      variable = flag;
      source = "credential";
    } else if (recorded !== undefined) {
      if (typeof recorded !== "string" || !CREDENTIAL_VARIABLE.test(recorded)) {
        problems.push(`credential ${c.name}: ${JSON.stringify(recorded)} from the recorded value ${VARIABLE_RULE}; give another with --credential ${c.name}=<VARIABLE>`);
        continue;
      }
      variable = recorded;
      source = "recorded";
    } else {
      variable = c.default;
      source = "default";
    }
    credentials.push({ name: c.name, variable, source, description: c.description });
  }
  return { credentials, problems };
}

/** How a source is shown in the install's `credentials` section. */
export function credentialSourceLabel(source: CredentialSource): string {
  return source === "credential" ? "--credential" : source;
}

/**
 * The `mur config set` command that sets a credential's variable, as printed under "left
 * to do" when it is not set. `description` comes already filled (`fillLine`); null gives
 * `<value>`.
 */
export function credentialSetCommand(name: string, variable: string, description: string | null): string {
  return `mur config set -g credentials.${variable} <${description ?? "value"}>   # credential ${name} is not set`;
}
