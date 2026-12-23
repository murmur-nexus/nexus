// What a preset package's capsules may reach: the `reach` of `preset needs` (needs.ts). Its
// types, and the one reader of a capsule's `allow` lists. The permissions are the
// `capabilities` of a manifest as `capsulePermissions` (summary.ts) gives them, templates as
// written.

import type { Json } from "./summary.js";

/** A permission written with a template. */
export interface TemplatedPermission {
  /** As the package writes it, and as it stands in `network` or `programs`. */
  value: string;
  /** The parameters that fill it, each once, in the order written. */
  settings: string[];
  /** What the chosen values make of it; null when a parameter in it has no value or is a path. */
  filled: string[] | null;
}

export interface CapsuleReach {
  /** `capabilities.network.allow`; null when nexus cannot read the capsule's manifest. */
  network: string[] | null;
  /** `capabilities.shell.allow`; null likewise. */
  programs: string[] | null;
  /** One entry per distinct templated text: a member's `reads_lead`, then `network`, then `programs`. */
  templated: TemplatedPermission[];
}

/** One member of a roster. `manifest` and `installed` are both null when a parameter with no value chooses it. */
export interface MemberReach extends CapsuleReach {
  name: string;
  /** Relative to the package, with `/` separators. */
  manifest: string | null;
  /** `<scope>/<name>@<version>`. Its manifest is inside the artifact, and is not read. */
  installed: string | null;
  /** Null when a parameter with no value decides it. */
  readsLead: boolean | null;
}

export interface RosterReach {
  /** The roster's folder in the package, as the summary writes it; "" for the package folder itself. */
  path: string;
  /** Every stage and track that binds it, in preset order. */
  stages: { stage: string | null; track: string | null }[];
  /** In roster order. */
  members: MemberReach[];
}

export interface ScriptCapsuleReach extends CapsuleReach {
  manifest: string;
}

export interface PresetReach {
  /** In preset order, each roster once. */
  rosters: RosterReach[];
  /** In `script_capsules` order, without those `conditional_files` leaves out. */
  scriptCapsules: ScriptCapsuleReach[];
}

function isMapping(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The items of `capabilities.<block>.allow`, in order; `[]` when there is none, null when it is not a list of names. */
export function allowedItems(permissions: Json, block: "network" | "shell"): string[] | null {
  if (!isMapping(permissions)) return null;
  const held = permissions[block] ?? null;
  if (held === null) return [];
  if (!isMapping(held)) return null;
  const allow = held.allow ?? null;
  if (allow === null) return [];
  if (!Array.isArray(allow)) return null;
  const items: string[] = [];
  for (const item of allow) {
    if (item === null || typeof item === "object") return null;
    // YAML reads the program `true` as a boolean.
    items.push(String(item));
  }
  return items;
}
