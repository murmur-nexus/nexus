import { capsuleUrl } from "murmur-sdk-ts";

import { isLoopbackHostname } from "../../urlSafety.js";
import { SUBSCRIPTION_EVENT_KINDS, type SubscriptionEventKind } from "./types.js";

// The inputs of `nexus transit subscribe`, checked before anything is opened.
// Each parser throws an Error whose message a person can act on. Pure.

export const SUBSCRIBER_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** A subscriber name: lowercase letters, digits, `.`, `_` and `-`, starting with a letter or digit, at most 64 characters. */
export function parseSubscriberName(text: string): string {
  if (!SUBSCRIBER_NAME_PATTERN.test(text)) {
    throw new Error(
      `a subscriber name is 1 to 64 lowercase letters, digits, ".", "_" or "-", starting with a letter or digit; got ${JSON.stringify(text)}`,
    );
  }
  return text;
}

/**
 * A subscriber's door: a capsule on this host, written as a URL or as `mur ps`
 * prints it (`127.0.0.1:41234`). The scheme must be http or https and the host a
 * loopback address, with no path beyond `/`, no query, fragment or credentials.
 * Returns `protocol//host`, no trailing slash.
 */
export function parseSubscriberDoor(text: string): string {
  const raw = text.trim();
  let url: URL;
  try {
    url = new URL(capsuleUrl(raw));
  } catch {
    throw new Error(`the door ${JSON.stringify(text)} is not an address: give a capsule's door as mur ps prints it, or as http://127.0.0.1:<port>`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`the door ${JSON.stringify(text)} must be an http or https address, got ${url.protocol}`);
  }
  if (!isLoopbackHostname(url.hostname)) {
    throw new Error(`the door ${JSON.stringify(text)} must be a capsule on this host, at a loopback address (127.0.0.1, localhost or [::1])`);
  }
  if (url.username !== "" || url.password !== "") throw new Error(`the door ${JSON.stringify(text)} must not carry credentials`);
  if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
    throw new Error(`the door ${JSON.stringify(text)} must be the capsule's address alone, with no path, query or fragment`);
  }
  return `${url.protocol}//${url.host}`;
}

/** `--events`: a comma list of kinds, de-duplicated and kept in SUBSCRIPTION_EVENT_KINDS order. */
export function parseSubscriptionKinds(text: string): SubscriptionEventKind[] {
  const known = SUBSCRIPTION_EVENT_KINDS.join(", ");
  const wanted = new Set<string>();
  for (const part of text.split(",")) {
    const kind = part.trim();
    if (kind === "") throw new Error(`--events has an empty entry in ${JSON.stringify(text)}; the kinds are ${known}`);
    if (!(SUBSCRIPTION_EVENT_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`--events: "${kind}" is not an event kind; the kinds are ${known}`);
    }
    wanted.add(kind);
  }
  return SUBSCRIPTION_EVENT_KINDS.filter((k) => wanted.has(k));
}
