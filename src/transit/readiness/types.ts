// What the run engine asks readiness: whether an address it would claim is held on
// this host, and why. Kept apart so the engine imports nothing else of readiness/.
// Imports nothing from run/.

/** Why the capsule at an address may not be claimed on this host. */
export interface ReadinessHold {
  /** The stage, or `Stage.track`. */
  address: string;
  /** The capsule's label: `manifest <path>`, `roster <dir>` or `capsule <name>@<version>`. */
  capsule: string;
  verdict: "refused" | "unchecked";
  /** The host name the verdict was reached on. */
  host: string;
  /** `<code> <message>` of the first error for refused; why doctor gave no document for unchecked. */
  reason: string;
}

export interface StageReadinessView {
  /** Null for a ready address and for one the preset in force does not bind to a capsule. */
  holdFor(address: string): ReadinessHold | null;
}
