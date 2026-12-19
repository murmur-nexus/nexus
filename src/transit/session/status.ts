import { readMachineCapsules } from "../../capsuleRegistry.js";
import type { CapsuleRecord, Formation, MachineCapsules } from "../../capsuleRegistry.js";
import { endedNote, isLead, leadLabel, liveSummary, memberState, memberStateWords } from "../../formationView.js";
import { createMemberProbe } from "../../memberStates.js";
import type { MemberState } from "../../memberStates.js";
import { murCannotListLines } from "../../murCannotList.js";
import type { Card } from "../board/index.js";
import { cleanText } from "../cleanText.js";
import { formatLaunch, formatRunDuration, scriptGroupRunning } from "../run/index.js";
import { runIdText, type CardRun } from "./cardRun.js";

// `nexus transit show`'s run block: each run of the card at its stage, and for a live
// one what its capsule, or each member of its team, is doing now. One read of the
// machine and one round of probes, in Track A's words; nothing new names a state.

export type CardRunStatus =
  | { run: CardRun; kind: "starting" }
  | { run: CardRun; kind: "capsule"; state: MemberState | "unlisted" }
  | { run: CardRun; kind: "team"; formation: Formation; states: Map<string, MemberState> }
  | { run: CardRun; kind: "team-gone" }
  /** A released single-capsule run. */
  | { run: CardRun; kind: "stopped" }
  /** A script run: `running` while its lease is live and its process group leader is the one it started. */
  | { run: CardRun; kind: "script"; running: boolean }
  /** `mur` cannot list: `lines` are `murCannotListLines`'. */
  | { run: CardRun; kind: "unknown"; lines: string[] };

interface CardRunStatusDeps {
  /** Default `readMachineCapsules`. */
  readMachine?: () => Promise<MachineCapsules>;
  /** Default `createMemberProbe()`. */
  probe?: (record: CapsuleRecord) => Promise<MemberState>;
  /** The command named in `murCannotListLines`' rerun line; default `nexus transit show`. */
  rerun?: string;
  /** Whether a script's process group is still running. Default `scriptGroupRunning`. */
  scriptRunning?: (scriptId: string) => Promise<boolean>;
}

/**
 * What each of `runs` is doing. The machine is read once, and only when a run needs it:
 * a released session is `stopped` and a run not launched yet is `starting` without
 * asking mur. Then every listed record that will be printed is probed once, in
 * parallel. Rejects only when the machine read fails for a reason other than a `mur`
 * that cannot list.
 */
export async function readCardRunStatus(runs: readonly CardRun[], deps: CardRunStatusDeps = {}): Promise<CardRunStatus[]> {
  // A script is a host process group, not a capsule: it never needs mur.
  const needsMachine = (r: CardRun) => r.id !== null && r.id.kind !== "script" && (r.live || r.id.kind === "formation");
  let machine: MachineCapsules | null = null;
  let cannotList: string[] | null = null;
  if (runs.some(needsMachine)) {
    try {
      machine = await (deps.readMachine ?? readMachineCapsules)();
    } catch (err) {
      const lines = murCannotListLines(err, deps.rerun ?? "nexus transit show");
      if (lines === undefined) throw err;
      cannotList = lines;
    }
  }

  const probe = deps.probe ?? createMemberProbe();
  return Promise.all(
    runs.map(async (run): Promise<CardRunStatus> => {
      if (run.id === null) return { run, kind: "starting" };
      if (run.id.kind === "script") {
        return { run, kind: "script", running: run.live && (await (deps.scriptRunning ?? scriptGroupRunning)(run.id.scriptId)) };
      }
      if (run.id.kind === "session" && !run.live) return { run, kind: "stopped" };
      if (cannotList !== null) return { run, kind: "unknown", lines: cannotList };
      if (run.id.kind === "session") {
        const record = machine!.capsules.get(run.id.sessionId);
        return { run, kind: "capsule", state: record === undefined ? "unlisted" : await probe(record) };
      }
      const formationId = run.id.formationId;
      const formation = machine!.formations.find((f) => f.formationId === formationId);
      if (formation === undefined) return { run, kind: "team-gone" };
      const states = new Map<string, MemberState>();
      await Promise.all(
        formation.members.map(async (m) => {
          states.set(m.record.sessionId, await probe(m.record));
        }),
      );
      return { run, kind: "team", formation, states };
    }),
  );
}

export { cleanText };

const RUN = "run      ";

function teamLines(formation: Formation, states: Map<string, MemberState>): string[] {
  const stateOf = (sessionId: string) => states.get(sessionId);
  const listed = [...formation.members].sort((a, b) => Number(isLead(formation, b)) - Number(isLead(formation, a)));
  const ended = formation.ended?.members ?? [];
  const labels = [...listed, ...ended].map((m) => leadLabel(formation, m));
  const labelWidth = Math.max(0, ...labels.map((l) => l.length));
  const words = listed.map((m) => memberStateWords(memberState(m, stateOf)));
  const wordsWidth = Math.max(ended.length > 0 ? "ended".length : 0, ...words.map((w) => w.length));
  return [
    ...listed.map((m, i) => `  ${labels[i].padEnd(labelWidth)}  ${words[i].padEnd(wordsWidth)}  ${m.record.sessionId}`),
    ...ended.map((m, i) => `  ${labels[listed.length + i].padEnd(labelWidth)}  ${"ended".padEnd(wordsWidth)}  ${m.sessionId}  ${m.reason}`),
    `  ${endedNote(formation)}`,
  ];
}

/**
 * What a launched run's first line ends with: a capsule or team's launch time, then how
 * long the run ran, or has been running while its lease is live. Measured from `readyAt`,
 * else from `startedAt`. Nothing is shown that the events do not record.
 */
function timingText(run: CardRun, now: number): string {
  const { startedAt, readyAt, endedAt } = run.timing;
  let text = "";
  if (run.id?.kind !== "script") {
    text += startedAt !== null && readyAt !== null ? ` · launch ${formatLaunch(readyAt - startedAt)}` : " · launch not recorded";
  }
  const from = readyAt ?? startedAt;
  if (from !== null && endedAt !== null) text += ` · ran ${formatRunDuration(endedAt - from)}`;
  else if (from !== null && run.live) text += ` · running ${formatRunDuration(now - from)}`;
  return text;
}

function runLines(card: Pick<Card, "number">, status: CardRunStatus, resumeHint: (run: CardRun) => boolean, now: number): string[] {
  const lines = runStateLines(card, status, resumeHint);
  if (status.kind === "starting" || status.run.id === null) return lines;
  const [first, ...rest] = lines;
  return [`${first}${timingText(status.run, now)}`, ...rest];
}

/**
 * What a run's first line says after `run      <address> · <kind> <id> · `
 * (after `run      <address> · ` for a run not launched yet), without the
 * launch and duration marks. Pure.
 */
export function runStateWords(card: Pick<Card, "number">, status: CardRunStatus, resumeHint: (run: CardRun) => boolean): string {
  const { run } = status;
  if (status.kind === "starting" || run.id === null) return "starting: its run has not launched yet";
  const output = run.output === null ? "" : ` · output ${run.output}`;
  switch (status.kind) {
    case "script":
      if (status.running) return `running${output}`;
      return run.live ? "not running: its process group has ended" : `ended${output}`;
    case "stopped":
      return resumeHint(run) ? `stopped (nexus transit resume ${card.number})` : "stopped";
    case "capsule":
      return status.state === "unlisted" ? "not listed by mur: it has ended" : memberStateWords(status.state);
    case "team-gone":
      return "not running on this machine";
    case "unknown":
      return "members unknown: mur cannot list the capsules on this machine";
    case "team": {
      const stateOf = (sessionId: string) => status.states.get(sessionId);
      return liveSummary(status.formation, stateOf);
    }
  }
}

function runStateLines(card: Pick<Card, "number">, status: CardRunStatus, resumeHint: (run: CardRun) => boolean): string[] {
  const { run } = status;
  const at = `${RUN}${run.address}`;
  const words = runStateWords(card, status, resumeHint);
  if (status.kind === "starting" || run.id === null) return [`${at} · ${words}`];
  const first = `${at} · ${run.id.kind === "session" ? "session" : run.id.kind === "script" ? "script" : "team"} ${runIdText(run.id)} · ${words}`;
  if (status.kind === "unknown") return [first, ...status.lines.map((l) => `  ${l}`)];
  if (status.kind === "team") return [first, ...teamLines(status.formation, status.states)];
  return [first];
}

/**
 * The card's header, then one run block per status in order, or `run      none at <stage>`.
 * A stopped run hints the resume command only where `resumeHint` holds for it
 * (`offersResume`). A launched run's first line ends with its launch time and how long it
 * ran, or has been running at `now` (epoch ms). Pure.
 */
export function formatCardRun(
  card: Card,
  statuses: readonly CardRunStatus[],
  resumeHint: (run: CardRun) => boolean,
  now: number,
): string[] {
  return [
    `card ${card.number}  ${cleanText(card.title)}`,
    `stage    ${card.stage} · ${card.status}${card.running ? " · running" : ""}`,
    ...(statuses.length === 0 ? [`${RUN}none at ${card.stage}`] : statuses.flatMap((s) => runLines(card, s, resumeHint, now))),
  ];
}
