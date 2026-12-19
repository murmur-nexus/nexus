// The wake delivery queue: how a fire of a trigger whose action is `wake` reaches this
// window's capsule.
//
// The queue never holds a capsule. It reaches one only through WakeTarget, which the
// window implements, and asks the target what state its capsule is in each time it has a
// wake to deliver and whenever the window pokes it. First match wins:
//   gone                    nothing is sent; the window saves the message and says so
//   asking a safety check   held: that answer is the person's
//   asking a question       the wake answers it
//   busy                    held until no turn runs
//   idle                    the wake starts a task
// One wake is delivered at a time, first in first out across triggers, and a trigger
// holds at most one wake: a later fire replaces the held one.
//
// The message opens with a label (words.wakePrefix). It is not proof of where a message
// came from, and nothing decides anything from it: the window knows a wake by the path
// that sent it.

import { clockTime } from "./clock.js";
import { isLateFire, isRepeating, lastFire, type TriggerHistoryEntry, type TriggerPendingWake, type TriggerRecord } from "./record.js";
import { fireEventWords, fireLateness, labelLine } from "./render.js";
import type { TriggerEvent, TriggerFolderEvent, TriggerSet } from "./runner.js";
import * as words from "./words.js";
import { errorMessage } from "../util.js";

/** What the window's capsule is doing, asked at delivery time. */
export type WakeTargetState =
  | { kind: "gone"; reason: string }
  | { kind: "input-required"; taskId: string; safetyCheck: boolean }
  | { kind: "busy" }
  | { kind: "idle" };

/** One fire's wake: its message and what the window shows for it. */
export interface Wake {
  /** The trigger's id, `t1`. */
  id: string;
  label: string;
  prompt: string;
  /** The whole message sent to the capsule. */
  text: string;
  /** The transcript row's text: the message's first line, on one line. */
  line: string;
  /** The dim note under the row: the fire, when it was due and when it ran. */
  note: string;
  fire: number;
  dueAt: number;
  ranAt: number;
  repeating: boolean;
}

/** What handing a wake over came to. */
export type WakeOutcome =
  | { kind: "started"; taskId: string }
  | { kind: "answered"; taskId: string }
  /** The capsule declined the message (a full queue, `task_acceptance: none`). */
  | { kind: "refused"; reason: string }
  /** The send failed with the capsule still alive; the window showed the error. */
  | { kind: "failed"; reason: string }
  /** The capsule turned out to have ended; nothing was sent. */
  | { kind: "gone"; reason: string }
  /** The capsule's state changed before the hand-over; nothing was sent, and the wake waits again. */
  | { kind: "not-now" };

/** The window's capsule, as the queue may reach it. */
export interface WakeTarget {
  state(): WakeTargetState;
  /** Sends `wake.text` as a new task, through the window's own send path. */
  startTask(wake: Wake): Promise<WakeOutcome>;
  /** Answers the waiting task `taskId` with `wake.text`. */
  answer(taskId: string, wake: Wake): Promise<WakeOutcome>;
}

export interface WakeSurface {
  /** A dim transcript line: a held wake. */
  showSystemMessage(text: string): void;
  /** A refused wake. */
  showWarning(title: string, detail: string): void;
  /**
   * A wake not sent because the capsule has ended. The window saves `text` where a new
   * window in this folder sends it with one key, and says `title` and `detail` where
   * the person will see them.
   */
  showEnded(title: string, detail: string, text: string): void;
  /**
   * A wake left in the file for another conversation, taken by this window and not sent:
   * the window saves `text` as the newest prompt-history entry and shows `title` and
   * `detail` in place.
   */
  showSaved(title: string, detail: string, text: string): void;
  requestRender(): void;
}

interface WakeQueueOptions {
  now?: () => number;
}

interface Queued {
  wake: Wake;
  held: boolean;
}

/** The wake a fire of `record` sends, from its newest `fired` entry; null for a trigger that does not wake. */
export function wakeOf(record: TriggerRecord): Wake | null {
  if (record.action.kind !== "wake") return null;
  const fire = lastFire(record);
  if (!fire || fire.dueAt === undefined || fire.ranAt === undefined) return null;
  const prompt = record.action.prompt;
  const prefix = words.wakePrefix(record.label);
  const late = isLateFire(fire) ? words.lateWakeWords(fireLateness(fire)!, fire.missed ?? 1) : "";
  const text = `${prefix} ${prompt}\n\n${words.wakeFiredLine(record.id, clockTime(fire.ranAt), clockTime(fire.dueAt), fireEventWords(record), late)}`;
  return {
    id: record.id,
    label: record.label,
    prompt,
    text,
    line: labelLine(`${prefix} ${prompt}`),
    note: words.wakeRowNote(record.fires, clockTime(fire.dueAt), clockTime(fire.ranAt)),
    fire: record.fires,
    dueAt: fire.dueAt,
    ranAt: fire.ranAt,
    repeating: isRepeating(record),
  };
}

/** The wake a window took from the file: its message as the firing runner built it. */
function wakeFromPending(record: TriggerRecord, pending: TriggerPendingWake): Wake | null {
  if (record.action.kind !== "wake") return null;
  const prompt = record.action.prompt;
  return {
    id: record.id,
    label: record.label,
    prompt,
    text: pending.text,
    line: labelLine(`${words.wakePrefix(record.label)} ${prompt}`),
    note: words.wakeRowNote(pending.fire, clockTime(pending.dueAt), clockTime(pending.ranAt)),
    fire: pending.fire,
    dueAt: pending.dueAt,
    ranAt: pending.ranAt,
    repeating: isRepeating(record),
  };
}

/** The `fired` entry a pending wake came from. */
function fireOf(record: TriggerRecord, pending: TriggerPendingWake): TriggerHistoryEntry | null {
  return record.history.find((h) => h.event === "fired" && h.dueAt === pending.dueAt && h.ranAt === pending.ranAt) ?? null;
}

const describe = (err: unknown): string => (errorMessage(err));

export class WakeQueue {
  private readonly now: () => number;
  private readonly queue: Queued[] = [];
  private readonly unsubscribe: () => void;
  private readonly unsubscribeFolder: () => void;
  private delivering = false;
  private stopped = false;

  constructor(
    private readonly set: TriggerSet,
    private readonly target: WakeTarget,
    private readonly surface: WakeSurface,
    options: WakeQueueOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.unsubscribe = set.onEvent((event) => this.onEvent(event));
    this.unsubscribeFolder = set.onFolder((event) => this.onFolder(event));
  }

  /** Queues a wake taken from the file for this window's capsule. */
  push(wake: Wake): void {
    if (this.stopped) return;
    this.enqueue(wake);
  }

  /** The wakes waiting, oldest first. */
  pending(): Wake[] {
    return this.queue.map((q) => q.wake);
  }

  /** The window's cue that its capsule's state changed: deliver what can be delivered now. */
  poke(): void {
    this.drain();
  }

  /** Drops every waiting wake and stops listening; nothing is sent after. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.unsubscribeFolder();
    this.queue.length = 0;
  }

  /**
   * A wake another runner left in the file, which this window took. Its own
   * conversation's goes in line; another's is not sent: saved for the person, who is told.
   */
  private onFolder(event: TriggerFolderEvent): void {
    if (this.stopped || event.kind !== "pending-wake") return;
    if (event.here) {
      const wake = wakeFromPending(event.record, event.wake);
      if (wake) this.enqueue(wake);
      return;
    }
    const fire = fireOf(event.record, event.wake);
    const late = fire && isLateFire(fire) ? fireLateness(fire) : null;
    this.surface.showSaved(words.wakeNotHereTitle(event.record.id, labelLine(event.record.label), late), words.WAKE_SAVED_HERE, event.wake.text);
    this.surface.requestRender();
  }

  private onEvent(event: TriggerEvent): void {
    if (this.stopped) return;
    if (event.kind === "cancelled") {
      this.dropCancelled(event.record.id);
      return;
    }
    if (event.kind !== "fired" || event.wakeHere === false) return;
    const wake = wakeOf(event.record);
    if (wake) this.enqueue(wake);
  }

  /**
   * A cancelled trigger's waiting wake is not sent: the person stopped it. A wake whose
   * hand-over is already in flight is out of the queue and goes on. A trigger that
   * reached its deadline keeps its waiting wake, which fired inside its lifetime.
   */
  private dropCancelled(id: string): void {
    const at = this.queue.findIndex((q) => q.wake.id === id);
    if (at < 0) return;
    const [{ wake }] = this.queue.splice(at, 1);
    this.set.noteWake(id, "wake-undelivered", words.TRIGGER_CANCELLED_DETAIL, this.now(), { dueAt: wake.dueAt, ranAt: wake.ranAt });
    this.surface.requestRender();
  }

  private enqueue(wake: Wake): void {
    const earlier = this.queue.find((q) => q.wake.id === wake.id);
    if (earlier) {
      // One held wake per trigger: the newer fire replaces it, in its place in line.
      const older = earlier.wake;
      earlier.wake = wake;
      this.set.noteWake(wake.id, "wake-coalesced", words.coalescedDetail(older.fire, wake.fire), this.now(), { dueAt: older.dueAt, ranAt: older.ranAt });
    } else {
      this.queue.push({ wake, held: false });
    }
    this.drain();
  }

  private drain(): void {
    while (!this.stopped && !this.delivering) {
      const state = this.target.state();
      if (state.kind === "gone") {
        this.dropAll(state.reason);
        return;
      }
      const head = this.queue[0];
      if (!head) return;
      if (state.kind === "input-required" && state.safetyCheck) {
        this.holdAll(words.HELD_SAFETY_DETAIL, words.wakeHeldSafety);
        return;
      }
      if (state.kind === "busy") {
        this.holdAll(words.HELD_BUSY_DETAIL, words.wakeHeldBusy);
        return;
      }
      this.queue.shift();
      this.deliver(head.wake, state);
    }
  }

  /** Whether the trigger was cancelled, other than by its capsule ending (that wake is saved, not dropped). */
  private cancelledByPerson(id: string): boolean {
    const record = this.set.get(id);
    if (record?.state !== "cancelled") return false;
    const ended = [...record.history].reverse().find((h) => h.event === "cancelled");
    return ended?.detail !== words.CAPSULE_ENDED_DETAIL;
  }

  private holdAll(detail: string, line: (id: string, label: string) => string): void {
    for (const q of this.queue) {
      if (q.held) continue;
      q.held = true;
      this.set.noteWake(q.wake.id, "wake-held", detail, this.now(), { dueAt: q.wake.dueAt, ranAt: q.wake.ranAt });
      this.surface.showSystemMessage(line(q.wake.id, labelLine(q.wake.label)));
    }
    this.surface.requestRender();
  }

  /** The capsule has ended: nothing waiting is sent, and every trigger that wakes it ends. */
  private dropAll(reason: string): void {
    for (const q of this.queue.splice(0)) this.notSentEnded(q.wake, reason);
    this.set.cancelWaking(words.CAPSULE_ENDED_DETAIL);
    this.surface.requestRender();
  }

  private notSentEnded(wake: Wake, reason: string): void {
    this.set.noteWake(wake.id, "wake-undelivered", words.endedDetail(reason), this.now(), { dueAt: wake.dueAt, ranAt: wake.ranAt });
    this.surface.showEnded(words.wakeEndedTitle(wake.id, labelLine(wake.label), reason), words.WAKE_SAVED, wake.text);
  }

  private deliver(wake: Wake, state: Extract<WakeTargetState, { kind: "idle" | "input-required" }>): void {
    this.delivering = true;
    const handedAt = this.now();
    let pending: Promise<WakeOutcome>;
    try {
      pending = state.kind === "input-required" ? this.target.answer(state.taskId, wake) : this.target.startTask(wake);
    } catch (err) {
      pending = Promise.resolve({ kind: "failed", reason: describe(err) });
    }
    pending
      .then(
        (outcome) => this.settle(wake, outcome, handedAt),
        (err: unknown) => this.settle(wake, { kind: "failed", reason: describe(err) }, handedAt),
      )
      .finally(() => {
        this.delivering = false;
        this.drain();
      });
  }

  private settle(wake: Wake, outcome: WakeOutcome, handedAt: number): void {
    const fire = { dueAt: wake.dueAt, ranAt: wake.ranAt };
    switch (outcome.kind) {
      case "started":
        this.set.noteWake(wake.id, "woke", words.startedTaskDetail(outcome.taskId), handedAt, fire);
        break;
      case "answered":
        this.set.noteWake(wake.id, "woke", words.answeredTaskDetail(outcome.taskId), handedAt, fire);
        break;
      case "refused":
        this.set.noteWake(wake.id, "wake-undelivered", words.refusedDetail(outcome.reason), this.now(), fire);
        if (!this.stopped) this.surface.showWarning(words.wakeRefusedTitle(wake.id, labelLine(wake.label)), words.wakeNotSentDetail(outcome.reason, wake.repeating));
        break;
      case "failed":
        // The window showed the error as it shows any failed send.
        this.set.noteWake(wake.id, "wake-undelivered", words.failedDetail(outcome.reason), this.now(), fire);
        break;
      case "gone":
        if (this.stopped) {
          this.set.noteWake(wake.id, "wake-undelivered", words.endedDetail(outcome.reason), this.now(), fire);
        } else {
          this.notSentEnded(wake, outcome.reason);
        }
        break;
      case "not-now":
        if (this.stopped) break;
        // Not sent: back to the head of the line, to be held or delivered on the next look,
        // unless a newer fire of the same trigger is already waiting.
        // A trigger cancelled while the hand-over was being tried is not sent after all.
        {
          const newer = this.queue.find((q) => q.wake.id === wake.id);
          if (newer) this.set.noteWake(wake.id, "wake-coalesced", words.coalescedDetail(wake.fire, newer.wake.fire), this.now(), fire);
          else if (this.cancelledByPerson(wake.id)) this.set.noteWake(wake.id, "wake-undelivered", words.TRIGGER_CANCELLED_DETAIL, this.now(), fire);
          else this.queue.unshift({ wake, held: false });
        }
        break;
    }
    if (!this.stopped) this.surface.requestRender();
  }
}
