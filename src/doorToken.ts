import { capsuleUrl } from "murmur-sdk-ts";
import type { CapsuleRecord } from "murmur-sdk-ts";

import { hasDoor } from "./capsuleRegistry.js";
import { isLoopbackHostname } from "./urlSafety.js";

// ── Door tokens ──────────────────────────────────────────────────────────────
//
// A capsule whose manifest declares `network.authentication` serves only its public
// card without a bearer token. For a capsule on this machine `mur token` gives its
// operator token (murmur-sdk-ts puts it on the listed record as `doorToken`), and nexus
// presents that itself; a `--url` capsule gets `MURMUR_DOOR_TOKEN` first, as
// `mur watch --url` does. The token reaches the wire
// only as the SDK's `token` option — nothing here prints, stores or describes it.

/** The environment variable `--url` presents as the door token, as `mur watch --url` does. */
export const DOOR_TOKEN_ENV = "MURMUR_DOOR_TOKEN";

/** Where a `--url` token came from: `MURMUR_DOOR_TOKEN`, or a capsule `mur` lists at that address. */
type DoorTokenOrigin = "env" | "record";

/** A token for a `--url` door. `token` is non-enumerable, so logging or spreading this never shows it. */
export interface UrlDoorToken {
  readonly origin: DoorTokenOrigin;
  readonly token: string;
}

/** A {@link UrlDoorToken} holding `token` non-enumerably. */
export function urlDoorToken(origin: DoorTokenOrigin, token: string): UrlDoorToken {
  const result = { origin } as { origin: DoorTokenOrigin; token: string };
  Object.defineProperty(result, "token", { value: token, enumerable: false, writable: false, configurable: false });
  return result;
}

/** `protocol//host` of an address in any form `mur ps` or a user writes it, or undefined if it does not parse. */
function doorKey(address: string): string | undefined {
  try {
    const parsed = new URL(capsuleUrl(address));
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return undefined;
  }
}

/**
 * The token `--url <url>` presents: `MURMUR_DOOR_TOKEN` when it is a non-empty string,
 * otherwise the door token of the newest running record whose address is the same door
 * as `url` (same scheme and `host:port` once both are given a scheme), otherwise none.
 */
export function resolveUrlDoorToken(
  url: string,
  env: Readonly<Record<string, string | undefined>>,
  records: Iterable<CapsuleRecord>,
): UrlDoorToken | undefined {
  const fromEnv = env[DOOR_TOKEN_ENV];
  if (typeof fromEnv === "string" && fromEnv !== "") return urlDoorToken("env", fromEnv);

  const wanted = doorKey(url);
  if (wanted === undefined) return undefined;
  let newest: CapsuleRecord | undefined;
  for (const record of records) {
    if (typeof record.doorToken !== "string" || record.doorToken === "") continue;
    // A record with no door (`url: null`) is no door's record.
    if (!hasDoor(record) || doorKey(record.url) !== wanted) continue;
    if (!newest || Date.parse(record.startedAt) > Date.parse(newest.startedAt)) newest = record;
  }
  return newest?.doorToken ? urlDoorToken("record", newest.doorToken) : undefined;
}

/**
 * Why `token` must not be sent to `url`, or undefined when it may: https to any host, http only to a loopback host.
 *
 * murmur's own rule for a key it sends over http, in manifest.md's gateway endpoint
 * validation: plain http only to `localhost` or a loopback IP literal, never to
 * `0.0.0.0`, a private range or `[::ffff:127.0.0.1]`. `url` is normalised with
 * `capsuleUrl`, so a schemeless address is plain http. Anything else, an address that
 * does not parse included, is refused. The message never contains the token.
 */
export function doorTokenTransportRefusal(url: string, token: UrlDoorToken): string | undefined {
  let parsed: URL | undefined;
  try {
    parsed = new URL(capsuleUrl(url));
  } catch {
    parsed = undefined;
  }
  if (parsed?.protocol === "https:") return undefined;
  if (parsed?.protocol === "http:" && isLoopbackHostname(parsed.hostname)) return undefined;

  const which =
    token.origin === "env" ? `the door token in ${DOOR_TOKEN_ENV}` : "the door token from this machine's running record of it";
  const port = parsed?.port || "<port>";
  const host = parsed?.hostname.replace(/^\[(.*)\]$/, "$1") || "<host>";
  const lines = [
    `Nexus will not send ${which} to ${url}. ` +
      "A door token goes only over https, or over plain http to this machine's loopback address " +
      "(localhost, 127.0.0.0/8 or [::1]); plain http to any other address would carry it unencrypted.",
    "Reach the capsule over https, or through a tunnel to a loopback port, for example " +
      `\`ssh -L ${port}:localhost:${port} ${host}\` and then \`nexus --url localhost:${port}\`.`,
  ];
  if (token.origin === "env") lines.push(`If the capsule's door needs no token, unset ${DOOR_TOKEN_ENV}.`);
  return lines.join("\n");
}

/** What a door said when it refused a request: the HTTP status and challenge, never the token. */
export interface DoorRefusal {
  readonly status: 401 | 403;
  readonly reason?: string;
  readonly scope?: string;
  readonly tokenPresented: boolean;
}

/**
 * The window a refusal happened in. `via: "url"` is a capsule reached with `--url`, whose
 * user supplies the token; `via: "local"` is one this machine's running record names,
 * whose token nexus read itself.
 */
export interface DoorContext {
  readonly url: string;
  readonly via: "url" | "local";
  readonly origin: DoorTokenOrigin | "none";
  /** Set when nexus had no token because `mur` could not list: nexus's lines saying why. */
  readonly cannotList?: readonly string[];
}

/**
 * One plain-English account of a refused door request. Names the address and the HTTP
 * status, and `MURMUR_DOOR_TOKEN` only for a `--url` window; every local message points
 * at `mur ps` instead, since a local capsule's user never handles its token. Never
 * contains a token, or a wire method name other than a 403's scope (murmur names
 * scopes after the method they reach).
 */
export function doorRefusalMessage(refusal: DoorRefusal, context: DoorContext): string {
  const { url, via } = context;
  const status = `HTTP ${refusal.status}`;

  if (refusal.status === 403) {
    const scope = refusal.scope ? ` It needs the scope ${refusal.scope}.` : "";
    if (via === "url") {
      return (
        `The capsule at ${url} accepted the door token but refused this request (${status}).${scope} ` +
        `Set ${DOOR_TOKEN_ENV} to a token that carries ${refusal.scope ? "that scope" : "it"}, such as the ` +
        `operator token \`mur token <session>\` prints on the machine running it.`
      );
    }
    return (
      `The capsule at ${url} accepted the door token from its running record but refused this request (${status}).${scope} ` +
      `\`mur ps\` lists what is running.`
    );
  }

  if (!refusal.tokenPresented || context.origin === "none") {
    if (via === "url") {
      return (
        `The capsule at ${url} requires a door token, and nexus had none to present (${status}). ` +
        `Set ${DOOR_TOKEN_ENV} to one of its tokens — on the machine running it: ` +
        `${DOOR_TOKEN_ENV}=$(mur token <session>) nexus --url ${url}`
      );
    }
    if (context.cannotList) {
      return [
        `The capsule at ${url} requires a door token, and nexus could not read it: ` +
          `mur could not list this machine's running capsules (${status}).`,
        ...context.cannotList,
      ].join("\n");
    }
    return (
      `The capsule at ${url} requires a door token, and its running record holds none (${status}). ` +
      `\`mur ps\` lists what is running.`
    );
  }

  if (via === "url") {
    const which =
      context.origin === "env" ? `the token in ${DOOR_TOKEN_ENV}` : "the door token from this machine's running record of it";
    return (
      `The capsule at ${url} did not accept ${which} (${status}). ` +
      `A door token is good only for the session that minted it — on the machine running it, ` +
      `\`mur token <session>\` prints the current one; set ${DOOR_TOKEN_ENV} to that.`
    );
  }
  return (
    `The capsule at ${url} did not accept the door token from its running record (${status}). ` +
    `The record may be from an earlier session at that address; \`mur ps\` lists what is running.`
  );
}
