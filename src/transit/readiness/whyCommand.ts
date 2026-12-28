// `nexus transit why <card>`: the one reason that holds a card, read from the board. For
// a card held by readiness it names the address, the capsule, the host and mur doctor's
// first error with its fix, from the readiness the board recorded: it runs no mur. It
// opens only an existing board and writes nothing.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { isFinished } from "../admission/index.js";
import { formatWait } from "../admission/format.js";
import type { BoardService, Card, ReadinessFinding } from "../board/index.js";
import type { CardRef } from "../cards/index.js";
import {
  hostProbeFor,
  machineRunningFor,
  openExistingBoard,
  parseCardRef,
  presetFileFor,
  UsageError,
  writeUsageError,
  type TransitCliIo,
} from "../command.js";
import { cleanText } from "../cleanText.js";
import { errorMessage, line } from "../../util.js";
import { TRANSIT_USAGE } from "../usage.js";
import { cardJson, refuse, writeJson, type CardJson } from "../json.js";
import { formatIssue, loadPreset, PresetLoadError, type Preset, type Stage } from "../preset/index.js";
import { currentTrack } from "../run/addressing.js";
import { explainAdmission } from "../run/admit.js";
import { latestTrackResults } from "../run/join.js";
import { readMergeQueue } from "../run/mergeQueue.js";
import { utcMinute } from "../run/progress.js";
import { findWaiting, waitingDetail } from "../waiting.js";
import { unreadyAddresses, type UnreadyAddress } from "./unready.js";

const PREFIX = "nexus transit why";

interface WhyHold {
  address: string;
  capsule: string;
  host: string;
  verdict: "refused" | "unchecked";
  /** When the verdict was recorded, epoch ms. */
  checkedAt: number;
  errors: ReadinessFinding[];
  reason: string | null;
}

/** What holds the card, as `why --json` prints it under `reason`. */
type WhyReason =
  | { kind: "archived"; at: number }
  | { kind: "finished"; stage: string }
  | { kind: "needs-person"; since: number; reason: string }
  | { kind: "merge-queue"; stage: string; target: string; position: number; state: string; why: string }
  | { kind: "running"; runs: { address: string; since: number | null }[] }
  | { kind: "unready"; holds: WhyHold[] }
  | { kind: "waiting-on-person"; detail: string }
  | { kind: "waiting"; address: string; rule: string; summary: string; release: string; text: string }
  | { kind: "none"; text: string };

interface WhyDocument {
  card: CardJson;
  reason: WhyReason;
}

/** The capsule addresses an idle card's next pass would claim at `stage`: the stage, its branch track, or each open fan-out track. */
async function nextAddresses(board: BoardService, card: Card, stage: Stage): Promise<string[]> {
  const work = stage.work;
  if (work.kind === "single") return work.executor.type === "roster" ? [stage.name] : [];
  if (work.kind !== "tracks") return [];
  const counts = await board.visitCounts(card.cardId);
  if (work.mode !== "fan_out") {
    const found = currentTrack(stage, counts);
    return "track" in found && found.track !== null && found.track.executor.type === "roster" ? [found.track.address] : [];
  }
  const live = new Set((await board.liveLeases()).filter((l) => l.cardId === card.cardId).map((l) => l.track));
  const results = new Set(latestTrackResults(await board.listReports(card.cardId, { stage: stage.name }), stage.name, counts.current.visit).map((r) => r.track));
  return work.tracks.filter((t) => t.executor.type === "roster" && !live.has(t.address) && !results.has(t.name)).map((t) => t.address);
}

/** `why`'s holds at `addresses`, in their order: the ones not ready. */
function holdsAt(unready: readonly UnreadyAddress[], addresses: readonly string[]): WhyHold[] {
  const at = new Map(unready.map((u) => [u.address, u]));
  return addresses.flatMap((address) => {
    const u = at.get(address);
    return u === undefined ? [] : [{ address, capsule: u.capsule, host: u.host, verdict: u.verdict, checkedAt: u.checkedAt, errors: u.errors, reason: u.reason }];
  });
}

/** The reason that holds `card`, the first that applies in `why`'s order. */
async function whyReason(opts: { board: BoardService; preset: Preset; card: Card; projectDir: string; io: TransitCliIo; now: number }): Promise<WhyReason> {
  const { board, preset, card, io, now } = opts;
  if (card.archivedAt !== null) return { kind: "archived", at: card.archivedAt };
  if (isFinished(preset, card)) return { kind: "finished", stage: card.stage };

  const [item] = await board.needsHuman({ cardId: card.cardId });
  if (item !== undefined) return { kind: "needs-person", since: item.since, reason: item.reason };

  const row = (await readMergeQueue(board, preset)).find((r) => r.card.cardId === card.cardId);
  if (row !== undefined) {
    let why = row.why;
    // A card the driver has not looked at since it arrived may be held by admission rather than by the queue.
    if (row.state === "waiting" && why === "waits for the driver's next pass") {
      const admission = await explainAdmission({ board, preset, cardId: card.cardId, host: hostProbeFor(io), running: machineRunningFor(io, now) });
      if (admission !== null && !admission.decision.admitted) why = formatWait(admission.decision.wait);
    }
    return { kind: "merge-queue", stage: row.stage, target: row.target, position: row.position, state: row.state, why };
  }

  const leases = (await board.liveLeases()).filter((l) => l.cardId === card.cardId);
  if (leases.length > 0) return { kind: "running", runs: leases.map((l) => ({ address: l.track, since: l.acquiredAt })) };

  const stage = preset.stages.find((s) => s.name === card.stage);
  const idleWithWork = card.status === "idle" && stage !== undefined && stage.work.kind !== "none";
  if (idleWithWork) {
    const addresses = await nextAddresses(board, card, stage);
    if (addresses.length > 0) {
      const holds = holdsAt(unreadyAddresses(await board.stageReadiness(), preset, opts.projectDir), addresses);
      if (holds.length > 0) return { kind: "unready", holds };
    }
  }

  const waiting = findWaiting(preset, [
    { card, transitions: await board.listTransitions(card.cardId), events: await board.listEvents({ cardId: card.cardId }) },
  ]);
  if (waiting.length > 0) return { kind: "waiting-on-person", detail: waitingDetail(waiting[0], now) };

  const admission = await explainAdmission({ board, preset, cardId: card.cardId, host: hostProbeFor(io), running: machineRunningFor(io, now) });
  if (admission !== null && !admission.decision.admitted) {
    const wait = admission.decision.wait;
    return { kind: "waiting", address: admission.destination.name, rule: wait.rule, summary: wait.summary, release: wait.release, text: formatWait(wait) };
  }

  return {
    kind: "none",
    text: idleWithWork
      ? "nothing holds it; a running driver claims it at its next pass"
      : `nothing holds it that why can see; nexus transit show ${card.number} has the rest`,
  };
}

/** `why`'s text for `reason`, after the card line. */
function whyLines(reason: WhyReason): string[] {
  switch (reason.kind) {
    case "archived":
      return [`archived ${utcMinute(reason.at)}; nothing runs it`];
    case "finished":
      return [`finished at ${cleanText(reason.stage)}; nothing runs it`];
    case "needs-person":
      return [`needs a person since ${utcMinute(reason.since)}:`, ...reason.reason.split(/\r?\n/).map((l) => `    ${cleanText(l)}`)];
    case "merge-queue":
      return [`number ${reason.position} in the merge queue at ${cleanText(reason.stage)} (to ${cleanText(reason.target)}), ${reason.state}: ${cleanText(reason.why)}`];
    case "running":
      return reason.runs.map((r) => `running at ${cleanText(r.address)} since ${r.since === null ? "an unrecorded time" : utcMinute(r.since)}`);
    case "unready":
      return reason.holds.flatMap((h) => {
        const lines = [`held at ${cleanText(h.address)}: ${cleanText(h.capsule)} is ${h.verdict} on ${cleanText(h.host)} (checked ${utcMinute(h.checkedAt)})`];
        if (h.verdict === "refused") {
          const first = h.errors[0];
          if (first !== undefined) {
            lines.push(`    ${cleanText(first.code)}: ${cleanText(first.message)}`, `    Fix: ${cleanText(first.fix)}`);
            const more = h.errors.length - 1;
            if (more > 0) lines.push(`    and ${more} more error${more === 1 ? "" : "s"}; nexus transit doctor lists them`);
          }
        } else {
          lines.push(`    ${cleanText(h.reason ?? "")}`);
        }
        return lines;
      });
    case "waiting-on-person":
      return [`waiting on a person: ${reason.detail}`];
    case "waiting":
      return [`waiting at ${cleanText(reason.address)}: ${reason.text}`];
    case "none":
      return [reason.text];
  }
}

/** `nexus transit why <card>`: 0 having said the reason, 1 refused, 2 on a usage error. */
export async function runWhyCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; json?: boolean; help?: boolean };
  let ref: CardRef;
  let refText: string;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { project: { type: "string" }, preset: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length !== 1) {
      throw new UsageError(
        parsed.positionals.length === 0
          ? `${PREFIX}: name one card: a crd_ id, a number or a legacy id`
          : `${PREFIX}: takes one card, got ${parsed.positionals.length}`,
      );
    }
    refText = parsed.positionals[0];
    ref = parseCardRef("why", refText);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `${PREFIX}: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "why");
  if (board === null) return 1;
  try {
    const card = await board.findCard(ref);
    if (card === null) {
      refuse(io, "no-card", `${PREFIX}: no card ${refText} on the board`);
      return 1;
    }
    const presetFile = presetFileFor(io, projectDir, values.preset);
    if (!fs.existsSync(presetFile)) {
      refuse(io, "failed", `${PREFIX}: no preset at ${presetFile}; write one there, or name another file with --preset`);
      return 1;
    }
    let preset: Preset;
    try {
      preset = (await loadPreset(presetFile)).preset;
    } catch (err) {
      if (err instanceof PresetLoadError) {
        for (const issue of err.issues) line(io.stderr, formatIssue(issue));
        refuse(io, "failed", `${PREFIX}: the preset ${presetFile} did not load`);
        return 1;
      }
      throw err;
    }
    const now = (io.now ?? io.clock ?? Date.now)();
    const reason = await whyReason({ board, preset, card, projectDir, io, now });
    if (values.json === true) {
      writeJson(io.stdout, { card: cardJson(card), reason } satisfies WhyDocument);
    } else {
      line(io.stdout, `card ${card.number}  ${cleanText(card.stage)}  ${card.status}  ${cleanText(card.title)}`);
      for (const l of whyLines(reason)) line(io.stdout, l);
    }
    return 0;
  } catch (err) {
    refuse(io, "failed", `${PREFIX}: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
