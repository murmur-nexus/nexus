// The words and the one decision a window watching a team member needs: what it says
// on arrival, what its input line says in each phase, and what it says when a request,
// a gap or the end of the watch arrives. Pure: no terminal, no door.
//
// A watched member belongs to its team, not to this window. Every string here says so
// in the user's terms — a member of a team — and none says "formation". A capsule that
// is no team's member (`nexus transit attach` on a single-capsule card) belongs to its
// card's run, and the words say that instead. A capsule a session handed work to (a
// member it called, or a sub-capsule it delegated to) belongs to that session.

import { safetyCheckLines } from "./components/SafetyCheckOverlay.js";
import type { SafetyCheckPrompt } from "./safetyCheck.js";
import type { TaskSnapshot } from "./client.js";
import type { AttachTarget, FormationMember } from "./capsuleRegistry.js";
import { formatAge } from "./formationView.js";

/**
 * How a watch ended: the user went back, the watch never got going, the member ended,
 * or (only between an App and `watchMember`) the user moved the watch to `to`. `member`
 * is the member watched last, set by `watchMember` on everything it resolves. A switch's
 * `skipped` holds the lines, as {@link skippedEndedLine} words them, for the members Tab
 * passed over on the way to `to`, in the order passed; the window opened on `to` commits
 * them.
 */
export type WatchOutcome =
  | { kind: "detached"; member?: FormationMember }
  | { kind: "failed"; reason: string; member?: FormationMember }
  | { kind: "ended"; reason: string; member?: FormationMember }
  | { kind: "switch"; to: FormationMember; skipped: readonly string[] };

/** Watch-only; asking whether to steer; steering (what is typed is sent). */
export type WatchPhase = "watching" | "confirm" | "steering";

/**
 * What Ctrl+C does to a watch: go back to the team's list it was opened from, leave
 * nexus altogether (`nexus transit attach`), or go back to the session whose hand-off
 * it was opened on. Either way the capsule carries on.
 */
export type WatchExit = "team" | "leave" | "session";

/**
 * Whose work the watched capsule is doing: its team's, its card's run's (a capsule that
 * is no team's member), or the session's that handed it the work.
 */
export type WatchOwner = "team" | "card" | "parent";

/** How a watch opens, beyond what it watches. */
export interface WatchStart {
  /** Open on the steer question, as if `s` had been pressed on arrival. */
  readonly askSteer?: boolean;
}

/** A team member, or a card's single capsule, this window only watches. */
export interface MemberWatch {
  /** `attachTarget(member.record)`. Never spread: its door token is non-enumerable. */
  readonly target: AttachTarget;
  /** `memberLabel(member)`: the roster name, or "unnamed member"; for a card's capsule, `card <n>`. */
  readonly member: string;
  /** Null for a capsule that is no team's member. */
  readonly formationId: string | null;
  /** What Ctrl+C does; default "team". */
  readonly exit?: WatchExit;
  /** Whose work it does; default "team" with a `formationId`, else "card". */
  readonly owner?: WatchOwner;
  /** The member's own folder, shown in the header only. Nothing is written under it. */
  readonly workdir?: string;
  /** Called once, when the watch is over and the window is gone from the screen. */
  readonly onDetach: (outcome: WatchOutcome) => void;
  /**
   * The member listed after `after`, or after the one watched now when `after` is absent;
   * undefined when no other is running. Tab walks it. Absent: Tab is not offered.
   */
  readonly nextMember?: (after?: FormationMember) => FormationMember | undefined;
  /**
   * Lines committed on this window before its arrival block, saying what Tab passed over
   * to reach this member.
   */
  readonly skipped?: readonly string[];
  /**
   * The window opens on the steer question rather than watching: `y` steers, any other
   * key leaves it watching.
   */
  readonly askSteer?: boolean;
}

export const WATCH_FOOTER_HINT = "[ctrl-c] back to the team";
export const WATCH_LEAVE_FOOTER_HINT = "[ctrl-c] leave";
export const WATCH_SESSION_FOOTER_HINT = "[ctrl-c] back to the session";
export const STEERING_FOOTER_HINT = "steering";
export const WATCH_SWITCH_FOOTER_HINT = "[tab] next member";
/** Why a watched member ended when it said so itself (`capsule-closed`). */
export const CLOSED_REASON = "it shut down";

/** Whether a task is still going: not yet started, working, or waiting for an answer. */
export function isLiveTask(t: TaskSnapshot): boolean {
  const { state } = t.status;
  return state === "submitted" || state === "working" || state === "input-required";
}

function stateWords(t: TaskSnapshot): string {
  switch (t.status.state) {
    case "submitted":
      return "waiting to start";
    case "input-required":
      return "waiting for an answer";
    default:
      return "working";
  }
}

function timeOf(t: TaskSnapshot): number {
  const ms = t.timestamp === undefined ? NaN : Date.parse(t.timestamp);
  return Number.isNaN(ms) ? -Infinity : ms;
}

/**
 * The block a watch opens with: what the member is working on, as its door answered
 * `ListTasks`, or why nexus could not ask. Live tasks only, newest first; a task with
 * no timestamp sorts last.
 */
export function formatArrival(
  member: string,
  formationId: string | null,
  tasks: readonly TaskSnapshot[] | { error: string },
  now: Date,
): string[] {
  const lead = formationId === null ? `Watching ${member} — ` : `Watching ${member} of team ${formationId} — `;
  const lines: string[] = [];
  if (!Array.isArray(tasks)) {
    lines.push(`${lead}nexus could not ask what it is working on: ${(tasks as { error: string }).error}`);
  } else {
    const live = (tasks as readonly TaskSnapshot[]).filter(isLiveTask).sort((a, b) => timeOf(b) - timeOf(a));
    if (live.length === 0) {
      lines.push(`${lead}it has no task in progress.`);
    } else {
      lines.push(`${lead}it is working on ${live.length} task${live.length === 1 ? "" : "s"}:`);
      for (const t of live) {
        const since = t.timestamp === undefined ? "" : ` · since ${formatAge(new Date(t.timestamp), now)}`;
        lines.push(`  task ${t.id} · ${stateWords(t)}${since}`);
      }
    }
  }
  lines.push(`What follows is what ${member}'s door still holds of its recent work, then everything live.`);
  return lines;
}

/** The footer's Ctrl+C hint for a watch that `exit`s that way. */
export function watchFooterHint(exit: WatchExit = "team"): string {
  return exit === "leave" ? WATCH_LEAVE_FOOTER_HINT : exit === "session" ? WATCH_SESSION_FOOTER_HINT : WATCH_FOOTER_HINT;
}

/** The sentence that says what Ctrl+C does, once the watch is over and the view stays up. */
export function exitLine(exit: WatchExit = "team"): string {
  if (exit === "leave") return "Ctrl+C to leave.";
  return exit === "session" ? "Ctrl+C to go back to the session." : "Ctrl+C to go back to the team.";
}

/** A watch's owner as {@link MemberWatch.owner} defaults it. */
export function watchOwnerOf(watch: Pick<MemberWatch, "owner" | "formationId">): WatchOwner {
  return watch.owner ?? (watch.formationId !== null ? "team" : "card");
}

/** Who a watched capsule's work came from, as the end of a sentence. */
function ownerWords(owner: WatchOwner): string {
  switch (owner) {
    case "team":
      return "its team";
    case "card":
      return "the card's run";
    case "parent":
      return "the session that handed it this work";
  }
}

/**
 * Whether the watched member keeps a conversation across its tasks, as its watch's
 * `connection-ack` says (`conversationMode`, its effective `lifecycle.conversation`).
 * "unknown" until that ack arrives, or for a mode nexus does not know.
 */
export type MemberConversation = "threaded" | "stateless" | "unknown";

export function memberConversationOf(mode: string): MemberConversation {
  return mode === "threaded" || mode === "stateless" ? mode : "unknown";
}

/**
 * Where a steering message goes: into the conversation of the task the member is working
 * on, or of the last task the watch knows of, or into the window's own conversation.
 */
export type SteeringTarget =
  | { kind: "in-flight"; taskId: string; contextId: string }
  | { kind: "last"; taskId: string; contextId: string }
  | { kind: "own"; contextId: string };

/** What the steer question and the steering lines say: the member's policy and where a message goes. */
export interface SteerContext {
  readonly conversation: MemberConversation;
  readonly target: SteeringTarget;
}

/**
 * The member's tasks as far as this window knows them: each one's conversation, whether
 * it is still going, and how recently it was heard of. A task's context id comes only
 * from `ListTasks`: no stream event carries one, since the SDK drops `statusUpdate`'s.
 */
export class KnownTasks {
  private readonly tasks = new Map<string, { contextId: string; live: boolean; order: number }>();
  private counter = 0;

  /** A `ListTasks` answer, most recently changed first. Tasks it leaves out are kept. */
  noteListing(tasks: readonly TaskSnapshot[]): void {
    for (let i = tasks.length - 1; i >= 0; i--) {
      const t = tasks[i];
      if (t.id === "") continue;
      const known = this.tasks.get(t.id);
      const contextId = t.contextId !== "" ? t.contextId : (known?.contextId ?? "");
      this.tasks.set(t.id, { contextId, live: isLiveTask(t), order: ++this.counter });
    }
  }

  /**
   * A watch event of `taskId`'s. `live` is false for a final status, true for any other
   * status, and undefined for an event that is not a status.
   */
  noteEvent(taskId: string, live: boolean | undefined): void {
    if (taskId === "") return;
    const known = this.tasks.get(taskId);
    this.tasks.set(taskId, {
      contextId: known?.contextId ?? "",
      live: live ?? known?.live ?? true,
      order: ++this.counter,
    });
  }

  /** A task this window's own steering message started, under `contextId`. */
  noteSent(taskId: string, contextId: string): void {
    this.tasks.set(taskId, { contextId, live: true, order: ++this.counter });
  }

  /**
   * Where a steering message goes. Only a threaded member reads an earlier conversation:
   * every other one gets `ownContextId`.
   */
  target(conversation: MemberConversation, ownContextId: string): SteeringTarget {
    if (conversation !== "threaded") return { kind: "own", contextId: ownContextId };
    let live: [string, { contextId: string; order: number }] | undefined;
    let last: [string, { contextId: string; order: number }] | undefined;
    for (const entry of this.tasks) {
      const [, t] = entry;
      if (t.contextId === "") continue;
      if (t.live && (live === undefined || t.order > live[1].order)) live = entry;
      if (last === undefined || t.order > last[1].order) last = entry;
    }
    if (live) return { kind: "in-flight", taskId: live[0], contextId: live[1].contextId };
    if (last) return { kind: "last", taskId: last[0], contextId: last[1].contextId };
    return { kind: "own", contextId: ownContextId };
  }
}

/** Whether two targets send into the same conversation the same way. */
export function sameTarget(a: SteeringTarget, b: SteeringTarget): boolean {
  return a.kind === b.kind && a.contextId === b.contextId;
}

function teamsWork(owner: WatchOwner): string {
  switch (owner) {
    case "team":
      return "its team's work";
    case "card":
      return "the card's work";
    case "parent":
      return "the work it was handed";
  }
}

/** What a member that reads no earlier conversation, or may not, is said to see. */
function unthreadedBody(member: string, conversation: MemberConversation): string {
  return conversation === "stateless"
    ? `${member} starts every message from nothing: it will not see the work above. Say everything it needs.`
    : `nexus cannot tell yet whether ${member} remembers its earlier tasks, so say everything it needs.`;
}

function confirmBody(member: string, steer: SteerContext, owner: WatchOwner): string {
  if (steer.conversation !== "threaded") return unthreadedBody(member, steer.conversation);
  switch (steer.target.kind) {
    case "in-flight":
      return `What you send joins the task ${member} is working on, in its conversation, and can derail ${teamsWork(owner)}.`;
    case "last":
      return `What you send continues ${member}'s last task, in its conversation, and can derail ${teamsWork(owner)}.`;
    case "own":
      return `${member} remembers, but nexus has seen no task of its: what you send starts a new conversation, apart from ${teamsWork(owner)}.`;
  }
}

/** The line committed when steering starts: what the member will see of what is sent. */
export function steeringStartLine(
  member: string,
  conversation: MemberConversation,
  target: SteeringTarget,
  owner: WatchOwner = "team",
): string {
  const lead = `Steering ${member}. `;
  if (conversation !== "threaded") return lead + unthreadedBody(member, conversation);
  switch (target.kind) {
    case "in-flight":
      return `${lead}What you send joins the conversation of task ${target.taskId}, which it is working on for ${ownerWords(owner)}: the next task in that conversation reads what you send.`;
    case "last":
      return `${lead}What you send continues the conversation of its last task, ${target.taskId}: the next task in that conversation reads what you send.`;
    case "own":
      return `${lead}nexus has seen no task of ${member}'s, so what you send starts a new conversation with it, apart from ${teamsWork(owner)}.`;
  }
}

/** Committed before a steering message whose target is not the one said last. */
export function steeringChangedLine(member: string, target: SteeringTarget): string {
  switch (target.kind) {
    case "in-flight":
      return `This message joins the conversation of task ${target.taskId}, which ${member} is working on now.`;
    case "last":
      return `This message continues the conversation of ${member}'s last task, ${target.taskId}.`;
    case "own":
      return `This message starts a new conversation with ${member}.`;
  }
}

/** Committed when the listing taken before a steering message failed. */
export function listingFailedLine(member: string, reason: string): string {
  return `nexus could not ask ${member} what it is working on: ${reason}. This message goes by what the watch has seen.`;
}

/**
 * The line drawn in place of the input while watching or asking; "" while steering.
 * `canSwitch` offers Tab, for a watch that was given a way to the next member. `exit`
 * is what Ctrl+C does; `owner` is whose work the capsule does.
 * `steer` is what the steer question says the member will see; absent, the member's
 * policy is not known yet.
 */
export function watchLine(
  phase: WatchPhase,
  member: string,
  requestPending: boolean,
  canSwitch = false,
  exit: WatchExit = "team",
  owner: WatchOwner = "team",
  steer?: SteerContext,
): string {
  const tab = canSwitch ? " · Tab for the next member" : "";
  const leave =
    exit === "leave"
      ? "Ctrl+C to leave; it keeps running"
      : exit === "session"
        ? "Esc or Ctrl+C to go back to the session"
        : "Ctrl+C to go back to the team";
  switch (phase) {
    case "watching":
      return requestPending
        ? `  watching ${member} — it is waiting for an answer · s to steer and answer it${tab} · ${leave}`
        : `  watching ${member} — nothing you type is sent · s to steer${tab} · ${leave}`;
    case "confirm":
      return `  Steer ${member}? ${confirmBody(member, steer ?? { conversation: "unknown", target: { kind: "own", contextId: "" } }, owner)} y to steer · any other key to keep watching`;
    case "steering":
      return "";
  }
}

/** What is committed when the watched member asks a question and this window is not steering. */
export function requestLines(member: string, prompt: string, owner: WatchOwner = "team"): string[] {
  return [
    `${member} is waiting for an answer:`,
    ...prompt.split("\n"),
    `That question came from ${ownerWords(owner)}. Answering it is steering: press s.`,
  ];
}

/**
 * What is committed when the watched member is stopped by a safety check and this window is
 * not steering: the action it holds, the checks and the last screenshot, in the panel's own
 * words, with nothing the capsule sent drawn raw.
 */
export function safetyCheckRequestLines(
  member: string,
  check: SafetyCheckPrompt,
  screenshotLine: string | null,
  owner: WatchOwner = "team",
): string[] {
  const lines = safetyCheckLines(check, screenshotLine);
  return [
    `${member} is waiting for a safety check:`,
    // The panel's heading and key line say what only an open panel can do.
    ...lines.slice(1, -1),
    `That check came from ${ownerWords(owner)}. Answering it is steering: press s.`,
  ];
}

/** Said when the door's buffer no longer starts at its first event. */
export function gapNotice(member: string): string {
  return `Earlier events are gone: ${member}'s door keeps only its most recent ones, so this starts partway through.`;
}

/** Said when the watch ends while the view stays up. */
export function closedNotice(member: string, reason?: string, exit: WatchExit = "team"): string[] {
  return [
    // A reason that already ends a sentence is not given a second full stop.
    reason === undefined ? `${member} has shut down.` : `The watch on ${member} ended: ${reason.replace(/\.$/, "")}.`,
    exitLine(exit),
  ];
}

/** What Tab says of a member it passed over because its process has ended. */
export function skippedEndedLine(member: string, reason: string): string {
  return `${member} has ended (${reason}), so Tab skipped it.`;
}

/** Committed when Tab finds no other member to move the watch to. */
export function noOneToSwitchToLine(formationId: string): string {
  return `No other member of team ${formationId} is running, so there is no one to switch to.`;
}

/** Said on the member list when the member being watched ended; drawn by the list, so its words live there. */
export { endedNotice } from "./formationView.js";
