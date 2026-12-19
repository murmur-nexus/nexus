// Opens the session view on one running team member, or on a capsule a session handed
// work to, watch-only, in place of the screen it was chosen from (if any), and puts that
// screen back when the watch is over.

import type { Component, TUI } from "./tui/index.js";
import { App } from "./App.js";
import { attachTarget, hasDoor, NO_DOOR_REASON } from "./capsuleRegistry.js";
import type { Formation, FormationMember } from "./capsuleRegistry.js";
import { memberLabel } from "./formationView.js";
import type { NexusConfig } from "./config.js";
import type { SlashRegistry } from "./components/commandRegistry.js";
import type { InputHistory } from "./components/InputArea.js";
import type { WatchExit, WatchOutcome } from "./watchMode.js";
import type { HandoffTarget } from "./handoffReach.js";

/**
 * Watches `member` until the user goes back, the watch cannot start, or the member ends.
 * A member with no door ({@link hasDoor}) cannot start one: this resolves `failed` with
 * {@link NO_DOOR_REASON} and opens nothing.
 * `host` leaves the TUI for the duration and is back among its children, exactly as it
 * was, when the promise resolves; a null `host` (`nexus transit attach`, which opens the
 * watch straight away) is neither removed nor added. The App gets no workdir, manifest,
 * url, attach or resume: it owns nothing, so it cancels, stops and records nothing.
 * `exit` is what Ctrl+C says it does (default: back to the team).
 *
 * With `nextMember`, Tab moves the watch to `nextMember(<member watched now>)`, or past
 * it to the first after it whose process has not ended (App's switchMember asks): a new
 * watch-only App opens on it straight away, and `host` stays off screen. The lines
 * saying which ended members Tab passed over open that new window, before its arrival
 * block. What this resolves is never a switch, and always names the member watched last.
 *
 * With `askSteer`, the window opened on `member` starts on the steer question. A window
 * Tab opens never does: Tab only moves a watch that is watching, so the question was
 * answered first.
 */
export function watchMember(
  tui: TUI,
  host: Component | null,
  formation: Formation,
  member: FormationMember,
  opts: {
    config: NexusConfig;
    slashRegistry?: SlashRegistry;
    promptHistory?: InputHistory;
    nextMember?: (after: FormationMember) => FormationMember | undefined;
    exit?: WatchExit;
    askSteer?: boolean;
  },
): Promise<WatchOutcome> {
  return new Promise((resolve) => {
    if (host !== null) tui.removeChild(host);
    const open = (current: FormationMember, skipped?: readonly string[], askSteer?: boolean): void => {
      const { record } = current;
      // A member with no door cannot be watched: the watch fails before it starts.
      if (!hasDoor(record)) {
        if (host !== null) tui.addChild(host);
        tui.requestRender();
        resolve({ kind: "failed", reason: NO_DOOR_REASON, member: current });
        return;
      }
      const { nextMember } = opts;
      const app = new App(tui, {
        config: opts.config,
        ...(opts.slashRegistry !== undefined ? { slashRegistry: opts.slashRegistry } : {}),
        ...(opts.promptHistory !== undefined ? { promptHistory: opts.promptHistory } : {}),
        watch: {
          // The record itself goes in, never a copy: its door token is non-enumerable.
          target: attachTarget(record),
          member: memberLabel(current),
          formationId: formation.formationId,
          workdir: current.record.workdir,
          ...(opts.exit !== undefined ? { exit: opts.exit } : {}),
          nextMember: nextMember ? (after) => nextMember(after ?? current) : undefined,
          ...(skipped !== undefined ? { skipped } : {}),
          ...(askSteer ? { askSteer } : {}),
          onDetach: (outcome) => {
            if (outcome.kind === "switch") {
              open(outcome.to, outcome.skipped);
              return;
            }
            if (host !== null) tui.addChild(host);
            tui.requestRender();
            resolve({ ...outcome, member: current });
          },
        },
      });
      // The App connects asynchronously, so it cannot detach before it is mounted here.
      tui.addChild(app.root);
      tui.requestRender();
    };
    open(member, undefined, opts.askSteer);
  });
}

/**
 * Watches the capsule a session handed work to, watch-only, until the user goes back to
 * that session (`host`), the watch cannot start, or the capsule ends. A member opens the
 * same watch the team screen opens, with no Tab; a sub-capsule opens one owned by the
 * session that handed it its work. Ctrl+C and Esc go back to the session. `host` leaves
 * the TUI for the duration and is back, exactly as it was, when the promise resolves.
 */
export function watchHandoff(
  tui: TUI,
  host: Component,
  target: HandoffTarget,
  opts: { config: NexusConfig; slashRegistry?: SlashRegistry },
): Promise<WatchOutcome> {
  if (target.kind === "member") {
    return watchMember(tui, host, target.formation, target.member, {
      config: opts.config,
      ...(opts.slashRegistry !== undefined ? { slashRegistry: opts.slashRegistry } : {}),
      exit: "session",
    });
  }
  const { record } = target;
  // A capsule with no door cannot be watched: the watch fails and `host` never leaves.
  if (!hasDoor(record)) return Promise.resolve({ kind: "failed", reason: NO_DOOR_REASON });
  return new Promise((resolve) => {
    tui.removeChild(host);
    const app = new App(tui, {
      config: opts.config,
      ...(opts.slashRegistry !== undefined ? { slashRegistry: opts.slashRegistry } : {}),
      watch: {
        // The record itself goes in, never a copy: its door token is non-enumerable.
        target: attachTarget(record),
        member: target.label,
        formationId: null,
        owner: "parent",
        exit: "session",
        workdir: target.record.workdir,
        onDetach: (outcome) => {
          tui.addChild(host);
          tui.requestRender();
          resolve(outcome);
        },
      },
    });
    tui.addChild(app.root);
    tui.requestRender();
  });
}
