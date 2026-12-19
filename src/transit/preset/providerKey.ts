import type { WorkspaceProvider } from "./types.js";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

/** One provider instance: its type and its config with keys sorted at every depth. `budget` is not part of it. */
export function providerKey(provider: Pick<WorkspaceProvider, "type" | "config">): string {
  return `${provider.type}\n${JSON.stringify(canonical(provider.config))}`;
}
