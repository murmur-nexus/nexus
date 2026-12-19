import { randomFillSync } from "node:crypto";

// UUID v7 ids in simple form (32 lowercase hex digits), optionally behind a typed
// prefix. Layout (RFC 9562 §5.7): 48-bit unix-ms timestamp, version nibble 7,
// 12 bits rand_a, variant bits 10, 62 bits rand_b. The 74 random bits double as a
// counter for `nextIdAfter` (RFC 9562 §6.2, method 2).

type IdPrefix = "crd" | "brd" | "evt" | "dmn" | "prf";

const V7_HEX = /^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;
export const CARD_ID_PATTERN = /^crd_[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/;

const MAX_TIMESTAMP = 2 ** 48 - 1;
const COUNTER_BITS = 74n;

export function newId(prefix: IdPrefix | null, now: number): string {
  if (!Number.isSafeInteger(now) || now < 0 || now > MAX_TIMESTAMP) {
    throw new TypeError(`a v7 id needs a non-negative integer millisecond timestamp below 2^48, got ${now}`);
  }
  const bytes = new Uint8Array(16);
  randomFillSync(bytes, 6, 10);
  let ts = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }
  bytes[6] = 0x70 | (bytes[6] & 0x0f);
  bytes[8] = 0x80 | (bytes[8] & 0x3f);
  const hex = Buffer.from(bytes).toString("hex");
  return prefix === null ? hex : `${prefix}_${hex}`;
}

/**
 * The smallest-step successor of a v7 id: same prefix, same timestamp, counter
 * bits plus one, version and variant kept. On the (2^74-to-1) counter overflow
 * the timestamp moves forward by one and the counter restarts at zero.
 */
export function nextIdAfter(id: string): string {
  const sep = id.lastIndexOf("_");
  const prefix = sep === -1 ? "" : id.slice(0, sep + 1);
  const hex = id.slice(sep + 1);
  if (!V7_HEX.test(hex)) throw new TypeError(`not a v7 id in simple form: ${id}`);

  let timestamp = BigInt(`0x${hex.slice(0, 12)}`);
  const randA = BigInt(`0x${hex.slice(13, 16)}`);
  const randB = BigInt(`0x${hex.slice(16, 32)}`) & ((1n << 62n) - 1n);
  let counter = ((randA << 62n) | randB) + 1n;
  if (counter >> COUNTER_BITS !== 0n) {
    counter = 0n;
    timestamp += 1n;
  }
  const nextA = counter >> 62n;
  const nextB = (2n << 62n) | (counter & ((1n << 62n) - 1n));
  const out =
    timestamp.toString(16).padStart(12, "0") +
    "7" +
    nextA.toString(16).padStart(3, "0") +
    nextB.toString(16).padStart(16, "0");
  return prefix + out;
}

export function isV7Hex(hex: string): boolean {
  return V7_HEX.test(hex);
}
