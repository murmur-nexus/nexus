import { hasDoor, readMachineCapsules } from "./capsuleRegistry.js";
import type { EndedMember, Formation, FormationMember, MachineCapsules } from "./capsuleRegistry.js";
import { murCannotListLines } from "./murCannotList.js";
import type { MemberState } from "./memberStates.js";

// ── Teams (Murmur formations), in the words nexus shows ─────────────────────
//
// A formation is a "team" here, a live member is "running", an unreachable one "not
// answering" and a gone one "ended". The `frm_` id is printed in full wherever it is
// the thing to copy. The team's entry member, as mur names it through murmur-sdk-ts,
// is its "lead": the one the team's task goes to. It is marked `(lead)` wherever
// members are listed or described.

/** A team id as `mur ps` prints it. */
export const FORMATION_ID_PATTERN = /^frm_[0-9a-f]{32}$/;

interface FormationCounts {
  readonly running: number;
  readonly notAnswering: number;
  readonly ended: number;
}

export function formationCounts(f: Formation): FormationCounts {
  const running = f.members.filter((m) => m.status === "running").length;
  return { running, notAnswering: f.members.length - running, ended: f.ended?.members.length ?? 0 };
}

/**
 * A summary's ended part, given `known` members known to have ended and whether this
 * mur reports ended members at all. Never a zero: none known from a mur that does not
 * report them is `ended unknown`, and none from one that does is nothing.
 */
function endedPart(known: number, reported: boolean): string[] {
  if (reported) return known > 0 ? [`${known} ended`] : [];
  return known > 0 ? [`${known} ended, more unknown`] : ["ended unknown"];
}

/** `"2 running · 1 not answering · 1 ended"`, naming only the non-zero counts after the first. */
export function formationSummary(f: Formation): string {
  const { running, notAnswering } = formationCounts(f);
  return [
    `${running} running`,
    ...(notAnswering > 0 ? [`${notAnswering} not answering`] : []),
    ...endedPart(f.ended?.members.length ?? 0, f.ended !== undefined),
  ].join(" · ");
}

/** What marks the team's lead after its name. */
export const LEAD_MARK = "(lead)";

/**
 * Whether `m` is the team's lead, the member mur names as its entry member. A listed
 * member is the lead exactly when its record says it is the entry; a name alone never
 * marks one. An ended member is the lead only when no listed member is, mur names the
 * entry member, and that name belongs to exactly one ended member.
 */
export function isLead(f: Formation, m: FormationMember | EndedMember): boolean {
  if (isListed(m)) return m.record.formationEntry;
  if (f.members.some((listed) => listed.record.formationEntry)) return false;
  if (f.entryMember === undefined || m.name !== f.entryMember) return false;
  return (f.ended?.members ?? []).filter((e) => e.name === f.entryMember).length === 1;
}

/** {@link memberLabel}, followed by {@link LEAD_MARK} for the team's lead. */
export function leadLabel(f: Formation, m: FormationMember | EndedMember): string {
  return isLead(f, m) ? `${memberLabel(m)} ${LEAD_MARK}` : memberLabel(m);
}

/**
 * The listed members by name: a named lead first, marked, then the others in member
 * order; at most `max` names, then `+N more` for the named rest and `+N unnamed` for
 * those with no name, an unnamed lead among them. Ended members are left out.
 */
export function memberNames(f: Formation, max = 4): string {
  const lead = f.members.find((m) => m.name !== undefined && isLead(f, m));
  const named = [
    ...(lead === undefined ? [] : [leadLabel(f, lead)]),
    ...f.members.flatMap((m) => (m.name === undefined || m === lead ? [] : [m.name])),
  ];
  const unnamed = f.members.filter((m) => m.name === undefined).length;
  return [
    ...named.slice(0, max),
    ...(named.length > max ? [`+${named.length - max} more`] : []),
    ...(unnamed > 0 ? [`+${unnamed} unnamed`] : []),
  ].join(", ");
}

/** A member's name, or `unnamed member` for one mur names none for. */
export function memberLabel(m: Pick<FormationMember | EndedMember, "name">): string {
  return m.name ?? "unnamed member";
}

/** When the team's earliest listed member started; undefined for a team with none listed. */
export function formationStartedAt(f: Formation): Date | undefined {
  const times = f.members.map((m) => Date.parse(m.record.startedAt)).filter((t) => !Number.isNaN(t));
  return times.length === 0 ? undefined : new Date(Math.min(...times));
}

/** How long ago `date` was: `Ns ago`, `Nm ago`, `Nh ago` or `Nd ago`, as the session picker says it. */
export function formatAge(date: Date | undefined, now: Date): string {
  if (!date) return "unknown age";
  const sec = Math.max(0, Math.floor((now.getTime() - date.getTime()) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

/** The teams as plain lines, each with the command that opens it; [] for none. */
export function formatFormationsList(formations: readonly Formation[]): string[] {
  if (formations.length === 0) return [];
  return [
    "Teams running on this machine:",
    ...formations.map(
      (f) => `  ${memberNames(f)} — ${formationSummary(f)}  (nexus --formation ${f.formationId})`,
    ),
  ];
}

/** Said under the member list: what the ended members shown can and cannot include. */
export function endedNote(f: Formation): string {
  if (f.ended === undefined) return "This mur does not report members that have ended, so none is shown.";
  const n = f.ended.unreadableRoots;
  if (n > 0) {
    return `mur could not read ${n} ${n === 1 ? "place" : "places"} it looks for members that have ended, so some may not be shown.`;
  }
  return "Ended members are the ones mur found; a member that left no record or trace where mur looks is not shown.";
}

function statusWords(m: FormationMember): string {
  return m.status === "running" ? "running" : "not answering";
}

/** `nexus --formation <id>`'s listing, for a stdin that is not a terminal. */
export function formatFormationMembers(f: Formation): string[] {
  const ended = f.ended?.members ?? [];
  const labelWidth = Math.max(0, ...[...f.members, ...ended].map((m) => leadLabel(f, m).length));
  const runsWidth = Math.max(0, ...f.members.map((m) => runs(m).length));
  return [
    `Team ${f.formationId}: ${formationSummary(f)}`,
    ...f.members.map(
      (m) =>
        `  ${leadLabel(f, m).padEnd(labelWidth)}  ${runs(m).padEnd(runsWidth)}  ${statusWords(m)}  ${m.record.sessionId}  ${address(m.record)}`,
    ),
    ...ended.map((m) => `  ${leadLabel(f, m).padEnd(labelWidth)}  ended  ${m.sessionId}  ${m.reason}`),
    endedNote(f),
  ];
}

/** Where a member is reached, as `mur ps` lists it, or `no door` for one listed with `url: null`. */
function address(record: FormationMember["record"]): string {
  return hasDoor(record) ? record.url : "no door";
}

function runs(m: FormationMember): string {
  return `${m.record.capsuleName}@${m.record.capsuleVersion}`;
}

function isListed(m: FormationMember | EndedMember): m is FormationMember {
  return "record" in m;
}

function detail(label: string, value: string): string {
  return `${label.padEnd(9)}${value}`;
}

/**
 * What choosing a member shows: what it runs, its state and where it is. Nothing to act
 * on. With `state` (its door's live answer, as the member list draws it, or "checking"
 * before its first answer), the `Status` line says that; without, mur's listed status.
 * The team's lead has a `Role` line after `Status`.
 */
export function memberDetailLines(
  f: Formation,
  m: FormationMember | EndedMember,
  now: Date,
  state?: MemberState | "checking",
): string[] {
  const role = isLead(f, m) ? [detail("Role", "lead: the team's task goes to it")] : [];
  if (!isListed(m)) {
    return [
      detail("Status", `ended: ${m.reason}`),
      ...role,
      detail("Session", m.sessionId),
      detail("Team", f.formationId),
    ];
  }
  const { record } = m;
  return [
    detail("Runs", runs(m)),
    detail(
      "Status",
      state !== undefined
        ? memberStatusDetail(state === "checking" ? undefined : state)
        : m.status === "running"
          ? "running"
          : `not answering: ${m.reason ?? "no reason given"}`,
    ),
    ...role,
    detail("Session", record.sessionId),
    detail("Address", address(record)),
    detail("Started", formatAge(new Date(record.startedAt), now)),
    detail("Folder", record.workdir),
    ...(record.recordsDir ? [detail("Records", record.recordsDir)] : []),
    detail("Team", f.formationId),
  ];
}

/** Why `--formation` cannot run with the other flags given, or undefined when it can. */
export function formationFlagConflict(flags: { url?: string; resume?: string; continue?: boolean }): string | undefined {
  if (flags.url !== undefined || flags.resume !== undefined || flags.continue === true) {
    return "--formation cannot be combined with --url, --resume or --continue: it only shows a running team.";
  }
  return undefined;
}

type FormationResolution = { kind: "show"; formation: Formation } | { kind: "error"; message: string };

/**
 * The running team `given` names, read from this machine once. Every error message
 * ends with the teams that are running, so the id to pass is on screen. A `mur` that
 * cannot list is an error in nexus's words; any other failure rejects.
 */
export async function resolveFormation(
  given: string,
  read: () => Promise<MachineCapsules> = readMachineCapsules,
): Promise<FormationResolution> {
  const id = given.trim();
  let machine: MachineCapsules;
  try {
    machine = await read();
  } catch (err) {
    const rerun = id === "" ? "nexus --formation" : `nexus --formation ${id}`;
    const lines = murCannotListLines(err, rerun);
    if (lines === undefined) throw err;
    return {
      kind: "error",
      message: [`${rerun} needs the capsules running on this machine, and cannot list them.`, ...lines].join("\n"),
    };
  }

  const running = machine.formations.filter((f) => f.members.length > 0);
  const runningList = running.length > 0 ? formatFormationsList(running).join("\n") : "No team is running on this machine.";

  if (id === "") return { kind: "error", message: `nexus --formation needs a team id (frm_…).\n${runningList}` };
  if (!FORMATION_ID_PATTERN.test(id)) {
    return {
      kind: "error",
      message:
        `"${id}" is not a team id: a team id is frm_ followed by 32 lowercase hex digits, as mur ps prints it.\n` +
        runningList,
    };
  }
  const formation = machine.formations.find((f) => f.formationId === id);
  if (formation === undefined) {
    return {
      kind: "error",
      message: `No team ${id} is running on this machine: it has ended, or it never ran here.\n${runningList}`,
    };
  }
  return { kind: "show", formation };
}

// ── Live states, stopping and the end of a watch, in the words the member list shows ──

/**
 * The state a member is drawn with: ended when the source says so, not answering when
 * mur listed it unreachable, otherwise what its door last answered (undefined: checking).
 */
export function memberState(
  m: FormationMember,
  state: (sessionId: string) => MemberState | undefined,
): MemberState | undefined {
  const s = state(m.record.sessionId);
  if (s?.kind === "ended") return s;
  if (m.status === "not-answering") return { kind: "not-answering", reason: m.reason ?? "mur lists it as unreachable" };
  return s;
}

function onTasks(words: string, tasks: number): string {
  return tasks === 1 ? words : `${words} on ${tasks} tasks`;
}

/** The words a member's row shows; "checking…" for a member not probed yet. */
export function memberStateWords(state: MemberState | undefined): string {
  if (state === undefined) return "checking…";
  switch (state.kind) {
    case "working":
      return onTasks("working", state.tasks);
    case "waiting":
      return onTasks("waiting for input", state.tasks);
    case "idle":
      return "idle";
    case "not-answering":
      return "not answering";
    case "ended":
      return "ended";
  }
}

/** The details view's `Status` value. */
export function memberStatusDetail(state: MemberState | undefined): string {
  if (state?.kind === "not-answering") return `not answering: ${state.reason}`;
  if (state?.kind === "ended") return `ended: ${state.reason}`;
  return memberStateWords(state);
}

export interface LiveCounts {
  readonly working: number;
  readonly waiting: number;
  readonly idle: number;
  readonly notAnswering: number;
  readonly ended: number;
  readonly checking: number;
}

/** How many of the team's members are in each state, the members found ended earlier counted as ended. */
export function liveCounts(f: Formation, state: (sessionId: string) => MemberState | undefined): LiveCounts {
  const counts = { working: 0, waiting: 0, idle: 0, notAnswering: 0, ended: f.ended?.members.length ?? 0, checking: 0 };
  for (const m of f.members) {
    const s = memberState(m, state);
    if (s === undefined) counts.checking++;
    else if (s.kind === "not-answering") counts.notAnswering++;
    else counts[s.kind]++;
  }
  return counts;
}

/** `"1 working · 1 waiting for input · 1 idle"`: the non-zero counts, in that order. */
export function liveSummary(f: Formation, state: (sessionId: string) => MemberState | undefined): string {
  const c = liveCounts(f, state);
  const counted = (pairs: [number, string][]): string[] => pairs.filter(([n]) => n > 0).map(([n, words]) => `${n} ${words}`);
  return [
    ...counted([
      [c.working, "working"],
      [c.waiting, "waiting for input"],
      [c.idle, "idle"],
      [c.notAnswering, "not answering"],
    ]),
    ...endedPart(c.ended, f.ended !== undefined),
    ...counted([[c.checking, "checking"]]),
  ].join(" · ");
}

/**
 * Whether every listed member of the team has ended, as the member list draws them. The
 * members mur's census found ended never make this true on their own.
 */
export function teamHasEnded(f: Formation, state: (sessionId: string) => MemberState | undefined): boolean {
  return f.members.length > 0 && f.members.every((m) => memberState(m, state)?.kind === "ended");
}

/** Said on the member list once {@link teamHasEnded}. */
export function teamEndedLine(formationId: string): string {
  return `Team ${formationId} has ended: none of its members is running.`;
}

/** Whether a watch can be opened on `m`: mur lists it running, and nothing since says it ended or stopped answering. */
export function isWatchable(m: FormationMember, state: MemberState | undefined): boolean {
  return m.status === "running" && state?.kind !== "ended" && state?.kind !== "not-answering";
}

/**
 * The first member listed after `after`, wrapping round, that {@link isWatchable} says a
 * watch can be opened on, given each member's live state from `state`; undefined when
 * none but `after` is. What Tab walks.
 */
export function nextWatchableMember(
  f: Formation,
  after: FormationMember,
  state: (m: FormationMember) => MemberState | undefined,
): FormationMember | undefined {
  const members = f.members;
  const at = members.findIndex((m) => m.record.sessionId === after.record.sessionId);
  for (let i = 1; i <= members.length; i++) {
    const m = members[(at + i) % members.length];
    if (m.record.sessionId === after.record.sessionId) continue;
    if (isWatchable(m, state(m))) return m;
  }
  return undefined;
}

function members(n: number): string {
  return `${n} member${n === 1 ? "" : "s"}`;
}

/** The question `x` asks: the team, how many members `mur stop` will end, and who. */
export function stopConfirmLine(f: Formation, ending: readonly FormationMember[]): string {
  return (
    `Stop team ${f.formationId}? mur stop will end its ${members(ending.length)}: ${ending.map(memberLabel).join(", ")}. ` +
    "y to stop · any other key to keep it running"
  );
}

/** Said instead of asking, when every listed member has already ended. */
export function nothingToStopNotice(formationId: string): string {
  return `Every member of team ${formationId} listed here has ended, so there is nothing to stop.`;
}

/** Shown in place of the member list while `mur stop` runs. */
export function stoppingLine(formationId: string): string {
  return `Stopping team ${formationId} with mur stop. Members its launcher started wind down within 40 seconds; a member started by hand is stopped on its own after that, which can take longer.`;
}

/** Said on the member list when the member being watched ended. */
export function endedNotice(member: string, reason: string): string {
  return `${member} ended while you were watching it: ${reason.replace(/\.$/, "")}.`;
}
