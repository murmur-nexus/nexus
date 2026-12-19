// `nexus --unconfined`: what the flag refuses to combine with, and what the session's
// banner says about its containment.
//
// The banner reads what murmur reports for the session (`CapsuleHandle.containment`,
// from `mur ps --json`), never the flag alone: a launch asked to run unconfined may
// still run contained, and murmur's own config can make a launch unconfined that
// nexus never asked for. The flag only changes the wording when murmur's report is
// not "unconfined".

import type { AchievedContainment } from "./client.js";

/** The banner line for a session, or `null` when there is nothing to say. */
export function containmentBanner(requested: boolean, reported: AchievedContainment | undefined): string | null {
  if (reported?.reported === true && reported.unconfined) return "UNCONFINED — mur reports this session runs as you";
  if (!requested) return null;
  if (reported === undefined) return "--unconfined was asked for, but mur did not report this session's containment";
  if (reported.reported) return "--unconfined was asked for, but mur reports this session contained";
  return `--unconfined was asked for, but mur did not report this session's containment (${reported.reason}): ${reported.detail}`;
}

/** The refusal for `--unconfined` given with a flag it cannot go with, else `undefined`. */
export function unconfinedFlagConflict(flags: {
  unconfined: boolean;
  url?: string;
  formation?: string;
  sealed: boolean;
}): string | undefined {
  if (!flags.unconfined) return undefined;
  if (flags.url === undefined && flags.formation === undefined && !flags.sealed) return undefined;
  return (
    "--unconfined cannot be combined with --url, --formation or --sealed: it applies only to a capsule " +
    "nexus launches here, and it gives up the containment --sealed asks for."
  );
}

/** The refusal for `--unconfined` on a resumed session that is still running. */
export function unconfinedReattachRefusal(sessionId: string): string {
  return (
    `--unconfined launches a capsule, but session ${sessionId} is still running, so nexus would reattach ` +
    "to it and launch nothing. Stop it first, or leave out --unconfined."
  );
}
