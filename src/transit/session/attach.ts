import { hasDoor, NO_DOOR_REASON, NOT_ANSWERING_REASON, readMachineCapsules } from "../../capsuleRegistry.js";
import type { CapsuleRecord, Formation, FormationMember, MachineCapsules } from "../../capsuleRegistry.js";
import { isLead, isWatchable, memberLabel, memberNames } from "../../formationView.js";
import { murCannotListLines } from "../../murCannotList.js";
import type { Card } from "../board/index.js";
import { pickRun, type CardRun } from "./cardRun.js";

// `nexus transit attach`: which running capsule a card's live run is, found in one read
// of the machine (`mur ps --json`, through Track A's `readMachineCapsules`), or why there
// is none to watch. Opens nothing: the command hands the target to Track A's watch view.

type CardAttachTarget =
  /** A single-capsule run with a door. `label` is `card <n>`, what the watch view calls it. */
  | { kind: "capsule"; record: CapsuleRecord & { readonly url: string }; label: string }
  /** A member of a multi-member run's team. */
  | { kind: "member"; formation: Formation; member: FormationMember };

export type CardAttachOutcome = { kind: "ready"; target: CardAttachTarget } | { kind: "refused"; line: string };

interface CardAttachInput {
  card: Card;
  /** `cardRuns(board, card)`. */
  runs: readonly CardRun[];
  /** `--member`: a member of the card's team. Default: its lead. */
  member?: string;
  /** `--track`: which run, when the card has several. */
  track?: string;
}

interface CardAttachDeps {
  /** Default `readMachineCapsules`. */
  readMachine?: () => Promise<MachineCapsules>;
}

const refused = (line: string): CardAttachOutcome => ({ kind: "refused", line });

/**
 * The capsule `nexus transit attach` watches for `input.card`, or the line that says why
 * there is none. Rejects only when the machine read fails for a reason other than a
 * `mur` that cannot list.
 */
export async function resolveCardAttach(input: CardAttachInput, deps: CardAttachDeps = {}): Promise<CardAttachOutcome> {
  const { card, runs } = input;
  const n = card.number;

  const live = runs.filter((r) => r.live);
  if (live.length === 0) {
    const last = runs.find((r) => r.id !== null);
    const hint =
      last?.id?.kind === "formation"
        ? "its team is not running, so there is nothing to attach to"
        : last?.id?.kind === "script"
          ? `its last run at ${last.address} was a script (${last.id.scriptId}), which has no session to attach to${last.output === null ? "" : `; its output is in ${last.output}`}`
          : last === undefined
            ? "no run of it has started"
            : "its session is not running, so there is nothing to attach to";
    return refused(`card ${n} is not running (${card.status} in ${card.stage}); ${hint}`);
  }

  const picked = pickRun(live, card, input.track, "live");
  if ("refused" in picked) return refused(picked.refused);
  const { run } = picked;
  if (run.id === null) return refused(`card ${n} is starting: its run has not launched yet; try again in a moment`);
  if (run.id.kind === "script") {
    return refused(
      `card ${n}'s run at ${run.address} is a script (${run.id.scriptId}): it has no session to attach to; its output is in ${run.output ?? "an unrecorded file"}`,
    );
  }

  let machine: MachineCapsules;
  try {
    machine = await (deps.readMachine ?? readMachineCapsules)();
  } catch (err) {
    const lines = murCannotListLines(err, `nexus transit attach ${n}`);
    if (lines === undefined) throw err;
    return refused(["nexus transit attach needs the capsules running on this machine, and cannot list them.", ...lines].join("\n"));
  }

  if (run.id.kind === "session") {
    const { sessionId } = run.id;
    if (input.member !== undefined) {
      return refused(`card ${n} runs a single capsule at ${run.address}; --member names a member of a team`);
    }
    const record = machine.capsules.get(sessionId);
    if (record === undefined) {
      return refused(`card ${n}'s run ${sessionId} is not listed by mur: it has ended, and the next tick routes its result`);
    }
    // `mur ps` lists a capsule with no door as `url: null`: there is nothing to watch.
    if (!hasDoor(record)) return refused(`card ${n}'s run ${sessionId} cannot be watched: ${NO_DOOR_REASON}`);
    return { kind: "ready", target: { kind: "capsule", record, label: `card ${n}` } };
  }

  const { formationId } = run.id;
  const formation = machine.formations.find((f) => f.formationId === formationId);
  if (formation === undefined) return refused(`card ${n}'s team ${formationId} is not running on this machine`);

  let member: FormationMember | undefined;
  if (input.member !== undefined) {
    const name = input.member;
    member = formation.members.find((m) => m.name === name);
    if (member === undefined) {
      const ended = formation.ended?.members.find((m) => m.name === name);
      if (ended !== undefined) return refused(`${name} of team ${formationId} has ended: ${ended.reason}`);
      return refused(`team ${formationId} has no member "${name}"; its members: ${memberNames(formation, 99)}`);
    }
  } else {
    member = formation.members.find((m) => isLead(formation, m));
    if (member === undefined) {
      return refused(
        `team ${formationId} has no running lead to attach to; name a member with --member: ${memberNames(formation, 99)}`,
      );
    }
  }
  if (!isWatchable(member, undefined)) {
    return refused(`${memberLabel(member)} of team ${formationId} is not answering: ${member.reason ?? NOT_ANSWERING_REASON}`);
  }
  if (!hasDoor(member.record)) {
    return refused(`${memberLabel(member)} of team ${formationId} cannot be watched: ${NO_DOOR_REASON}`);
  }
  return { kind: "ready", target: { kind: "member", formation, member } };
}
