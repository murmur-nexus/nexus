// Byte sizes as a preset writes them, and as Transit prints them.

const UNITS: Readonly<Record<string, number>> = {
  "": 1,
  B: 1,
  KB: 1e3,
  MB: 1e6,
  GB: 1e9,
  TB: 1e12,
  KiB: 2 ** 10,
  MiB: 2 ** 20,
  GiB: 2 ** 30,
  TiB: 2 ** 40,
};

const SIZE = /^(\d+(?:\.\d+)?|\.\d+)\s?([A-Za-z]*)$/;

/**
 * A non-negative integer or decimal, optionally followed by `B`, `KB`, `MB`,
 * `GB`, `TB` (powers of 1000) or `KiB`, `MiB`, `GiB`, `TiB` (powers of 1024),
 * with or without one space between. Rounded down to whole bytes. Throws on
 * anything else, negatives included.
 */
export function parseByteSize(text: string | number): number {
  if (typeof text === "number") {
    if (!Number.isFinite(text) || text < 0) throw new TypeError(`a size must be a non-negative number of bytes, got ${text}`);
    return Math.floor(text);
  }
  if (typeof text !== "string") throw new TypeError(`a size must be a string or a number, got ${String(text)}`);
  const match = SIZE.exec(text.trim());
  const unit = match === null ? undefined : UNITS[match[2]];
  if (match === null || unit === undefined) {
    throw new TypeError(`${JSON.stringify(text)} is not a size: write a number with B, KB, MB, GB, TB, KiB, MiB, GiB or TiB`);
  }
  const bytes = Math.floor(Number(match[1]) * unit);
  if (!Number.isSafeInteger(bytes)) throw new TypeError(`${JSON.stringify(text)} is too large a size`);
  return bytes;
}

/** `<bytes / 1e9, one decimal> GB`; a negative count prints as 0.0 GB. */
export function formatGB(bytes: number): string {
  return `${(Math.max(0, bytes) / 1e9).toFixed(1)} GB`;
}

/** `<bytes / 1e6, rounded> MB`; a negative count prints as 0 MB. */
export function formatMB(bytes: number): string {
  return `${Math.max(0, Math.round(bytes / 1e6))} MB`;
}

/** `<n> GiB` or `<n> MiB` for an exact multiple of 2^30 or 2^20, else `formatGB`. */
export function formatSize(bytes: number): string {
  if (bytes > 0 && bytes % 2 ** 30 === 0) return `${bytes / 2 ** 30} GiB`;
  if (bytes > 0 && bytes % 2 ** 20 === 0) return `${bytes / 2 ** 20} MiB`;
  return formatGB(bytes);
}
