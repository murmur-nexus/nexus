// Commit ids as a person types them. doltlite prints and takes only full
// 40-hex hashes: its hash-of function refuses a prefix, and its binding's diff
// answers an unknown ref with nothing at all. So nexus prints the first 8
// digits and resolves a prefix itself, against `dolt_log`; a person's ref
// never reaches doltlite. Pure.

/** How many hex digits of a hash nexus prints. */
export const SHORT_HASH_LENGTH = 8;
/** The fewest hex digits a commit ref may give. */
export const MIN_COMMIT_PREFIX = 4;
/** What a commit ref may look like: 4 to 40 hex digits, any case. */
export const COMMIT_REF_PATTERN = /^[0-9a-f]{4,40}$/i;

export type PrefixMatch = { kind: "found"; hash: string } | { kind: "unknown" } | { kind: "ambiguous"; hashes: string[] };

export function shortHash(hash: string): string {
  return hash.slice(0, SHORT_HASH_LENGTH);
}

/**
 * The one hash in `hashes` that starts with `ref`, lower-cased. A ref that is
 * not 4 to 40 hex digits matches nothing. Ambiguous lists every match, in the
 * order of `hashes`.
 */
export function matchCommitPrefix(hashes: readonly string[], ref: string): PrefixMatch {
  if (!COMMIT_REF_PATTERN.test(ref)) return { kind: "unknown" };
  const prefix = ref.toLowerCase();
  const matches = hashes.filter((hash) => hash.toLowerCase().startsWith(prefix));
  if (matches.length === 0) return { kind: "unknown" };
  if (matches.length > 1) return { kind: "ambiguous", hashes: matches };
  return { kind: "found", hash: matches[0] };
}
