// `nexus slash`: what `/` reaches in a session started here, without starting one.
//
// It builds the same registry the session does, from the same providers, and
// prints every entry with where it came from and what each clashing name resolves
// to. It reads the disk and `mur list`, and writes nothing.

import path from "node:path";

import type { NexusConfig } from "./config.js";
import { SlashRegistry } from "./components/commandRegistry.js";
import type { ResolvedSlashEntry } from "./components/commandRegistry.js";
// Imported for their registration: the folder-skills and skill-artifacts providers
// join the registry when these modules load.
import "./folderSkills.js";
import "./skillArtifacts.js";

interface SlashCliIo {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  config: NexusConfig;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

const SLASH_USAGE = `Usage
  $ nexus slash ls [--json] [--manifest <path>]

  ls               List every entry \`/\` reaches here: its address, kind, source,
                   scope and file, what each clashing name resolves to, and the
                   entries it cannot reach, with why
  --json           Print one JSON document instead of a table
  --manifest, -m   The manifest a session here launches from, whose skill
                   artifacts \`/\` reaches (default: ./murmur.yaml)
`;

export async function runSlashCli(argv: string[], io: SlashCliIo): Promise<number> {
  const [verb, ...rest] = argv;
  if (verb === undefined || verb === "--help" || verb === "-h" || verb === "help") {
    io.stdout.write(SLASH_USAGE);
    return 0;
  }
  if (verb !== "ls") {
    io.stderr.write(`nexus slash: unknown command ${verb}\n\n${SLASH_USAGE}`);
    return 2;
  }

  let json = false;
  let manifest: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === "--json") json = true;
    else if (arg === "--manifest" || arg === "-m") {
      if (i + 1 >= rest.length) {
        io.stderr.write(`nexus slash ls: ${arg} needs a path\n\n${SLASH_USAGE}`);
        return 2;
      }
      manifest = rest[++i];
    } else if (arg.startsWith("--manifest=")) manifest = arg.slice("--manifest=".length);
    else if (arg === "--help" || arg === "-h") {
      io.stdout.write(SLASH_USAGE);
      return 0;
    } else {
      const what = arg.startsWith("-") ? "unknown flag" : "unexpected argument";
      io.stderr.write(`nexus slash ls: ${what} ${arg}\n\n${SLASH_USAGE}`);
      return 2;
    }
  }

  const manifestPath = path.resolve(io.cwd, manifest ?? "murmur.yaml");
  const registry = new SlashRegistry({ cwd: io.cwd, home: io.home, env: io.env, config: io.config, manifestPath });
  const warnings = registry.takeNewWarnings();
  for (const w of warnings) io.stderr.write(`nexus: skipped ${w.path}: ${w.message}\n`);

  io.stdout.write(json ? `${JSON.stringify(slashJson(registry, warnings), null, 2)}\n` : slashTable(registry));
  return 0;
}

function addressOf(entry: ResolvedSlashEntry): string | null {
  return entry.addresses.length > 0 ? `/${entry.addresses[0]}` : null;
}

function slashJson(registry: SlashRegistry, warnings: readonly { path: string; message: string }[]): unknown {
  return {
    entries: registry.entries().map((e) => ({
      name: e.name,
      address: addressOf(e),
      addresses: e.addresses.map((a) => `/${a}`),
      kind: e.kind,
      source: e.source,
      scope: e.scope,
      path: e.path ?? null,
      description: e.description,
      argumentHint: e.argumentHint ?? null,
      shadowedBy: e.shadowedBy ?? null,
      unreachable: e.unreachable ? { reason: e.unreachable.reason, hint: e.unreachable.hint ?? null } : null,
    })),
    clashes: registry.clashes().map((c) => ({
      name: c.name,
      resolvesTo: c.resolvesTo,
      others: c.others.map((o) => ({ address: addressOf(o), source: o.source, scope: o.scope, path: o.path ?? null })),
    })),
    warnings: warnings.map((w) => ({ path: w.path, message: w.message })),
  };
}

function slashTable(registry: SlashRegistry): string {
  const rows: string[][] = [["ADDRESS", "KIND", "SOURCE", "SCOPE", "PATH"]];
  for (const e of registry.entries()) {
    rows.push([addressOf(e) ?? "-", e.kind, e.source, e.scope, e.path ?? "-"]);
  }
  const widths = rows[0].map((_, col) => Math.max(...rows.map((r) => r[col].length)));
  const lines = rows.map((r) =>
    r.map((cell, col) => (col === r.length - 1 ? cell : cell.padEnd(widths[col]))).join("  "),
  );

  const clashes = registry.clashes();
  if (clashes.length > 0) {
    lines.push("", "clashing names:");
    for (const clash of clashes) {
      const winner = registry.lookup(clash.name)!;
      lines.push(`  /${clash.name} → ${clash.resolvesTo}  (${winner.source}, ${winner.scope})`);
      for (const other of clash.others) {
        const address = addressOf(other);
        lines.push(
          address !== null
            ? `      also ${address}  (${other.source}, ${other.scope})`
            : `      shadowed ${other.path ?? "-"}  (${other.source}, ${other.scope})`,
        );
      }
    }
  }

  const unreachable = registry.entries().filter((e) => e.unreachable);
  if (unreachable.length > 0) {
    lines.push("", "not reachable by /:");
    for (const e of unreachable) {
      lines.push(`  ${e.name}  (${e.source}, ${e.scope})  ${e.unreachable!.reason}`);
      if (e.unreachable!.hint) lines.push(`      ${e.unreachable!.hint}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
