// Slash entry registry
//
// Everything a `/` typed in the input area can reach. The registry holds
// providers, and each provider lists entries: nexus's own commands come from
// the built-in provider here, and every other kind (folder skills today, more
// later) is a provider registered from its own module. Nothing in this file,
// in App.ts or in the CLI knows what kind an entry is or which harness it came
// from — a new kind is a new `registerSlashProvider` call.

import { type NexusConfig, DEFAULT_CONFIG } from "../config.js";
import type { PlacedFiles } from "../capsuleFiles.js";
import {
  COMMAND_WORD as TRIGGER_WORD,
  LOOP_ARGUMENT_HINT,
  LOOP_DESCRIPTION,
  LOOP_NOT_HERE,
  LOOP_WORD,
  NOT_IN_THIS_WINDOW as TRIGGERS_NOT_HERE,
  SLASH_ARGUMENT_HINT as TRIGGER_HINT,
  SLASH_DESCRIPTION as TRIGGER_DESCRIPTION,
} from "../triggers/words.js";
import { errorMessage } from "../util.js";

export type SlashScope = "built-in" | "project" | "user";

export interface CommandContext {
  /** Append a locally-generated line (or lines, one per "\n") to the transcript. */
  showSystemMessage(text: string): void;
  /** Open the settings panel. */
  openConfig(): void;
  /** Choose among the work this session handed on, or say there is none. */
  openTasks(): void;
  /** Every entry the registry holds, resolved (for /help). */
  listEntries(): readonly ResolvedSlashEntry[];
  /** What was typed after "/", up to the first whitespace: `hello`, `claude:hello`. */
  readonly address: string;
  /** Everything typed after the address, trimmed. */
  readonly argumentText: string;
  /** The transcript row a send shows instead of its text: `/hello banana · claude`. */
  readonly line: string;
  /**
   * Sends `text` as this window's next message (the steered message while steering a
   * watched member). The transcript shows `line` rather than the text, with each of
   * `notes` as a line under it.
   */
  send(message: { text: string; notes?: readonly string[] }): void;
  /**
   * Copies `sourceDir` where the capsule can read it, under the key's own folder
   * (`/`-separated segments). `unavailable` when this window has no work folder on
   * this machine; then nothing is written.
   */
  placeForCapsule(sourceDir: string, key: string): PlacedFiles;
  /**
   * Runs a trigger subcommand typed in this window (`argumentText`), as the person, and
   * shows its answer. Unset in a window that holds no triggers (a watched member).
   */
  runTrigger?(argumentText: string): void;
  /**
   * Runs `/loop <argumentText>` as the person and shows its answer. Unset in a window that
   * holds no triggers (a watched member).
   */
  runLoop?(argumentText: string): void;
}

export interface SlashEntry {
  /** Typed after "/"; never contains ":" or whitespace. */
  name: string;
  description: string;
  argumentHint?: string;
  /** "built-in", "skill", … — shown, never branched on. */
  kind: string;
  /** "nexus", "claude", …; never contains ":". The `<source>:` of a qualified address. */
  source: string;
  scope: SlashScope;
  /** Absolute path of the file the entry came from; undefined for built-ins. */
  path?: string;
  /** Provider-declared order among sources for a clashing bare name; lower wins. */
  rank: number;
  /**
   * Set when the entry is known but `/` cannot reach it: it takes no address, shadows
   * nothing and joins no clash, and is listed only to say why and what would fix it.
   */
  unreachable?: { reason: string; hint?: string };
  run(args: string[], ctx: CommandContext): void;
}

export interface SlashWarning {
  path: string;
  message: string;
}

export interface SlashScanContext {
  cwd: string;
  home: string;
  env: NodeJS.ProcessEnv;
  config: NexusConfig;
  /**
   * The manifest this window's capsule is launched from; undefined for a window whose
   * capsule was not (a --url capsule, a watched member).
   */
  manifestPath?: string;
  /** Reports a file the provider skipped. It never stops the scan. */
  warn(path: string, message: string): void;
}

export interface SlashProvider {
  id: string;
  list(ctx: SlashScanContext): SlashEntry[];
  /** Cheap stat-only signature; when present and unchanged, refresh() skips list(). */
  fingerprint?(ctx: Omit<SlashScanContext, "warn">): string;
}

export interface ResolvedSlashEntry extends SlashEntry {
  /** Without the leading "/"; bare first when held; [] when shadowed or unreachable. */
  addresses: string[];
  /** "/claude:review" — the address of the entry that shadows it. */
  shadowedBy?: string;
}

interface SlashClash {
  name: string;
  /** "/claude:dup" for the entry holding the bare name, or "/help" for a built-in. */
  resolvesTo: string;
  others: ResolvedSlashEntry[];
}

const providers: SlashProvider[] = [];

/** Adds a provider, replacing any with the same id. Returns a call that removes it again. */
export function registerSlashProvider(provider: SlashProvider): () => void {
  const at = providers.findIndex((p) => p.id === provider.id);
  if (at >= 0) providers[at] = provider;
  else providers.push(provider);
  return () => {
    const i = providers.indexOf(provider);
    if (i >= 0) providers.splice(i, 1);
  };
}

function listSlashProviders(): readonly SlashProvider[] {
  return [...providers];
}

const SCOPE_ORDER: Record<SlashScope, number> = { "built-in": 0, project: 1, user: 2 };

/**
 * The one place a clashing name is decided. Entries arrive in discovery order
 * (provider order, then each provider's own order) and leave in resolution order:
 * scope, then rank, then discovery. A built-in takes only its bare name; anything
 * else takes `<source>:<name>`, and the bare name too while it is free. An entry
 * whose qualified address is already taken is shadowed and reachable at no address.
 * An unreachable entry takes no address and is no part of any clash.
 */
export function resolveSlashEntries(entries: readonly SlashEntry[]): {
  entries: ResolvedSlashEntry[];
  byAddress: Map<string, ResolvedSlashEntry>;
  clashes: SlashClash[];
} {
  const sorted = entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) =>
      SCOPE_ORDER[a.entry.scope] - SCOPE_ORDER[b.entry.scope]
      || a.entry.rank - b.entry.rank
      || a.index - b.index)
    .map(({ entry }) => entry);

  const byAddress = new Map<string, ResolvedSlashEntry>();
  const resolved: ResolvedSlashEntry[] = [];
  for (const entry of sorted) {
    const out: ResolvedSlashEntry = { ...entry, addresses: [] };
    if (entry.unreachable) {
      resolved.push(out);
      continue;
    }
    if (entry.scope === "built-in") {
      const holder = byAddress.get(entry.name);
      if (holder) out.shadowedBy = `/${entry.name}`;
      else {
        out.addresses.push(entry.name);
        byAddress.set(entry.name, out);
      }
    } else {
      const qualified = `${entry.source}:${entry.name}`;
      if (byAddress.has(qualified)) {
        out.shadowedBy = `/${qualified}`;
      } else {
        if (!byAddress.has(entry.name)) {
          out.addresses.push(entry.name);
          byAddress.set(entry.name, out);
        }
        out.addresses.push(qualified);
        byAddress.set(qualified, out);
      }
    }
    resolved.push(out);
  }

  const byName = new Map<string, ResolvedSlashEntry[]>();
  for (const entry of resolved) {
    if (entry.unreachable) continue;
    const group = byName.get(entry.name);
    if (group) group.push(entry);
    else byName.set(entry.name, [entry]);
  }
  const clashes: SlashClash[] = [];
  for (const [name, group] of byName) {
    if (group.length < 2) continue;
    const winner = byAddress.get(name)!;
    const resolvesTo = winner.scope === "built-in" ? `/${name}` : `/${winner.source}:${name}`;
    clashes.push({ name, resolvesTo, others: group.filter((e) => e !== winner) });
  }

  return { entries: resolved, byAddress, clashes };
}

const BUILTIN_ENTRIES: SlashEntry[] = [
  {
    name: "help",
    description: "List available commands",
    kind: "built-in",
    source: "nexus",
    scope: "built-in",
    rank: 0,
    run: (_args, ctx) => {
      const lines = ctx
        .listEntries()
        .filter((e) => e.addresses.length > 0)
        .map((e) => `/${e.addresses[0]} — ${e.description}${e.scope === "built-in" ? "" : ` · ${e.source}`}`);
      ctx.showSystemMessage(lines.join("\n"));
    },
  },
  {
    name: "config",
    description: "Open settings",
    kind: "built-in",
    source: "nexus",
    scope: "built-in",
    rank: 0,
    run: (_args, ctx) => {
      ctx.openConfig();
    },
  },
  {
    name: "tasks",
    description: "Show the work this session handed on",
    kind: "built-in",
    source: "nexus",
    scope: "built-in",
    rank: 0,
    run: (_args, ctx) => ctx.openTasks(),
  },
  {
    name: TRIGGER_WORD,
    description: TRIGGER_DESCRIPTION,
    argumentHint: TRIGGER_HINT,
    kind: "built-in",
    source: "nexus",
    scope: "built-in",
    rank: 0,
    run: (_args, ctx) => {
      if (ctx.runTrigger) ctx.runTrigger(ctx.argumentText);
      else ctx.showSystemMessage(TRIGGERS_NOT_HERE);
    },
  },
  {
    // A built-in holds its bare name before any skill, so `/loop` is always this one; a
    // harness's own loop skill is reached only at its qualified address (`/claude:loop`).
    name: LOOP_WORD,
    description: LOOP_DESCRIPTION,
    argumentHint: LOOP_ARGUMENT_HINT,
    kind: "built-in",
    source: "nexus",
    scope: "built-in",
    rank: 0,
    run: (_args, ctx) => {
      if (ctx.runLoop) ctx.runLoop(ctx.argumentText);
      else ctx.showSystemMessage(LOOP_NOT_HERE);
    },
  },
];

export const builtinSlashProvider: SlashProvider = {
  id: "builtin",
  list: () => BUILTIN_ENTRIES,
  fingerprint: () => "builtin",
};

registerSlashProvider(builtinSlashProvider);

const VALID_NAME = /^[^\s:]+$/;

interface ProviderState {
  fingerprint: string | undefined;
  entries: SlashEntry[];
}

/**
 * The entries one window can reach, scanned when built and again on refresh().
 * Built by the entry point and handed to App, so what a session offers never
 * depends on whose home directory the code happens to run in.
 */
export class SlashRegistry {
  private readonly providers: readonly SlashProvider[];
  private ctx: Omit<SlashScanContext, "warn">;
  private states = new Map<SlashProvider, ProviderState>();
  private resolved: ReturnType<typeof resolveSlashEntries> = { entries: [], byAddress: new Map(), clashes: [] };
  private pending: SlashWarning[] = [];
  private handedOut = new Set<string>();

  constructor(ctx: Omit<SlashScanContext, "warn">, providers: readonly SlashProvider[] = listSlashProviders()) {
    this.ctx = ctx;
    this.providers = [...providers];
    this.refresh(true);
  }

  /** nexus's own commands alone: no provider that reads the disk. */
  static builtinsOnly(config: NexusConfig = DEFAULT_CONFIG): SlashRegistry {
    return new SlashRegistry({ cwd: "/", home: "/", env: {}, config }, [builtinSlashProvider]);
  }

  /**
   * Lists again every provider whose fingerprint changed (or that has none).
   * Returns true when any provider was listed.
   */
  refresh(force = false): boolean {
    let listed = false;
    const all: SlashEntry[] = [];
    for (const provider of this.providers) {
      const previous = this.states.get(provider);
      const fingerprint = this.fingerprintOf(provider);
      if (!force && previous && fingerprint !== undefined && previous.fingerprint === fingerprint) {
        all.push(...previous.entries);
        continue;
      }
      listed = true;
      const entries = this.listProvider(provider);
      this.states.set(provider, { fingerprint, entries });
      all.push(...entries);
    }
    if (listed) this.resolved = resolveSlashEntries(all);
    return listed;
  }

  entries(): readonly ResolvedSlashEntry[] {
    return this.resolved.entries;
  }

  /** The entry at `address` (without the "/"), bare or `<source>:<name>`. */
  lookup(address: string): ResolvedSlashEntry | undefined {
    return this.resolved.byAddress.get(address);
  }

  clashes(): readonly SlashClash[] {
    return this.resolved.clashes;
  }

  /** The unreachable entry `address` names, bare or `<source>:<name>`; for saying why nothing ran. */
  unreachableAt(address: string): ResolvedSlashEntry | undefined {
    return this.resolved.entries.find((e) => e.unreachable && (e.name === address || `${e.source}:${e.name}` === address));
  }

  /** Warnings not handed out before; each (path, message) is handed out once. */
  takeNewWarnings(): SlashWarning[] {
    const out = this.pending;
    this.pending = [];
    return out;
  }

  setConfig(config: NexusConfig): void {
    this.ctx = { ...this.ctx, config };
    this.refresh(true);
  }

  private fingerprintOf(provider: SlashProvider): string | undefined {
    if (!provider.fingerprint) return undefined;
    try {
      return provider.fingerprint(this.ctx);
    } catch {
      return undefined;
    }
  }

  private listProvider(provider: SlashProvider): SlashEntry[] {
    const warn = (path: string, message: string): void => {
      const key = `${path}\0${message}`;
      if (this.handedOut.has(key)) return;
      this.handedOut.add(key);
      this.pending.push({ path, message });
    };
    let listed: SlashEntry[];
    try {
      listed = provider.list({ ...this.ctx, warn });
    } catch (err) {
      warn(`provider ${provider.id}`, errorMessage(err));
      return [];
    }
    return listed.filter((entry) => {
      if (VALID_NAME.test(entry.name) && VALID_NAME.test(entry.source)) return true;
      warn(entry.path ?? `provider ${provider.id}`, `"${entry.source}:${entry.name}" is not a usable address`);
      return false;
    });
  }
}
