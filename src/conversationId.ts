// The conversation every message of one nexus session joins.
//
// A capsule takes a task's context id from the A2A message that carries it and mints
// a fresh `ctx_…` for any message that arrives without one. Sending no id therefore
// makes every message its own conversation: nothing the user typed earlier is in the
// record the next task loads, and there is no single id a later launch could name.
// One id, held for the life of the session and sent with every message, makes the
// session and the conversation the same thing — which is what lets `--continue` and
// `--resume` mean "carry on where this left off", and what lets one row of the
// resume picker stand for one run.
//
// Whether the capsule *starts from* that record is the manifest's policy, not this
// id's: `lifecycle.conversation: threaded` loads it, `stateless` (murmur's default)
// records the id and begins empty. Manifests nexus generates declare `threaded`.

/**
 * A fresh conversation id in murmur's own shape: `ctx_` followed by 32 lowercase hex
 * digits of a UUIDv7.
 *
 * Version 7 rather than 4 so ids sort chronologically the way the capsule's own do —
 * `~/.murmur/conversations/<capsule>/` then lists oldest to newest under a plain
 * lexical sort, and nothing has to parse a timestamp to put a listing in order.
 */
export function mintConversationId(now: number = Date.now(), randomBytes = defaultRandomBytes): string {
  const bytes = randomBytes(16);
  // 48-bit big-endian milliseconds, then the version and variant bits UUIDv7 fixes.
  bytes[0] = (now / 2 ** 40) & 0xff;
  bytes[1] = (now / 2 ** 32) & 0xff;
  bytes[2] = (now / 2 ** 24) & 0xff;
  bytes[3] = (now / 2 ** 16) & 0xff;
  bytes[4] = (now / 2 ** 8) & 0xff;
  bytes[5] = now & 0xff;
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return `ctx_${hex}`;
}

function defaultRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

/**
 * The conversation this launch runs under: the resumed one when there is one, a fresh
 * one otherwise.
 *
 * A resume reuses the id rather than copying the record into a new one, so a
 * conversation returned to many times stays one file that grows — the resume list
 * keeps showing it under the session that started it, and the capsule loads the
 * whole of it rather than the last launch's slice.
 */
export function conversationIdForLaunch(resumedContextId: string | undefined): string {
  return resumedContextId ?? mintConversationId();
}
