// Joins a window's triggers to its screen, and answers the commands typed in the window.
//
// Only a change of state reaches the transcript: a request, a fire, a deadline, a
// check whose exit differs from the one before, and a cancel, approve or refuse the
// person did not type themselves (those they typed are answered in place). A check
// on its own adds nothing; the strip is redrawn after every event. Over a work folder,
// what another runner or a shell wrote is shown too: on the first scan, everything after
// the folder's `shownAt` (once, under one line saying so), and after that each new entry
// as a scan finds it; each request and each record changed outside nexus raises its
// approval block once; and a trigger in its last stretch says so once.

import path from "node:path";

import type { ResolvedBoard } from "./board.js";
import { parseLoopCommand } from "./loop.js";
import { parseTriggerCommand, formatDuration, type TriggerAddCommand, type TriggerParseInput } from "./parse.js";
import { isLive, type TriggerHistoryEntry, type TriggerOrigin, type TriggerRecord, type TriggerRunBy, type TriggerScope } from "./record.js";
import {
  addedDetails,
  labelLine,
  nearDeadline,
  triggerApprovalWarning,
  triggerChangeLine,
  triggerChangedWarning,
  triggerExpiredBlock,
  triggerFiredBlock,
  triggerListLines,
  triggerNearDeadlineLine,
  triggerReadingChangeLine,
  triggerShowLines,
} from "./render.js";
import type { TriggerAnySpec, TriggerEvent, TriggerFolderEvent, TriggerSet } from "./runner.js";
import { formatResetTime } from "../quotaWindows.js";
import * as words from "./words.js";

export interface TriggerSurface {
  /** The live triggers for the strip; `status` (over a work folder) says who runs each. */
  setTriggers(records: readonly TriggerRecord[], status?: ReadonlyMap<string, TriggerRunBy>): void;
  showLines(render: (width: number) => string[]): void;
  showSystemMessage(text: string): void;
  showWarning(title: string, detail: string): void;
  requestRender(): void;
}

/** What a command answers: printed by the shell that sent it, or shown in the window. */
export interface TriggerAnswer {
  exit: number;
  out: string[];
  err: string[];
  /**
   * Set when a cancel without `--yes` met a live trigger: nothing changed, and whoever
   * took the command may ask the person and send `cancel <id> --yes` on yes. `label` is
   * drawn as the strip draws it.
   */
  confirm?: { id: string; label: string };
}

interface TriggerConsoleOptions {
  /** The folder a check runs in. */
  cwd: string;
  now?: () => number;
  /**
   * Asked of a request awaiting approval as the window first sees it. True: the window
   * approves it now, and no approval block is shown. Only for a request this window
   * took from its own capsule's inbox; never for one another window or a shell wrote.
   */
  takeAutoApproval?: (id: string) => boolean;
}

const ok = (...out: string[]): TriggerAnswer => ({ exit: 0, out, err: [] });
const fail = (exit: number, ...err: string[]): TriggerAnswer => ({ exit, out: [], err });

export class TriggerConsole {
  private readonly now: () => number;
  private readonly unsubscribe: () => void;
  private readonly unsubscribeFolder: () => void;
  // Set while the person's own command is acted on: its answer says what happened.
  private answeringPerson = false;
  private stopped = false;
  // Whether this window said what project scope means yet.
  private scopeNoticed = false;
  // `<id>@<deadline>` of each trigger whose last stretch was said.
  private readonly nearSaid = new Set<string>();
  private stripSignature = "";

  constructor(
    private readonly set: TriggerSet,
    private readonly surface: TriggerSurface,
    private readonly options: TriggerConsoleOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.unsubscribe = set.onEvent((event) => this.show(event));
    this.unsubscribeFolder = set.onFolder((event) => this.showFolder(event));
  }

  /**
   * Answers one command. Everything but an add with a board part acts before this
   * returns its promise; such an add first opens the board and loads its preset, and
   * writes nothing when either refuses.
   */
  async run(input: TriggerParseInput, origin: TriggerOrigin): Promise<TriggerAnswer> {
    return this.answer(input, origin);
  }

  /**
   * `run`, answered in place when it can be: only an add with a board part answers with a
   * promise. A window shows a plain add's answer before anything its first check causes.
   */
  answer(input: TriggerParseInput, origin: TriggerOrigin): TriggerAnswer | Promise<TriggerAnswer> {
    const parsed = parseTriggerCommand(input, { now: this.now() });
    if ("usage" in parsed) {
      // A command that is not the person's came from a shell: it gets the shell's usage.
      const usage = parsed.showUsage ? (origin === "person" ? words.USAGE : words.CLI_USAGE).split("\n") : [];
      return fail(2, ...parsed.usage.split("\n"), ...usage);
    }
    if (this.stopped) return fail(1, words.WINDOW_CLOSING);
    const unavailable = this.set.unavailable();
    if (unavailable !== null) return fail(1, words.notOffered(unavailable));
    // What another window, the daemon or a shell did meanwhile is read first.
    if (parsed.kind !== "add") this.set.scan();
    const now = this.now();
    switch (parsed.kind) {
      case "list":
        return ok(...triggerListLines(this.set.list(), now, this.set.persistent ? { status: this.set.status(), unreadable: this.set.unreadable() } : {}));
      case "show": {
        const unreadable = this.set.unreadableReason(parsed.id);
        if (unreadable !== null) return fail(1, words.unreadableLine(parsed.id, labelLine(unreadable)));
        const record = this.set.get(parsed.id);
        return record ? ok(...triggerShowLines(record, now)) : fail(1, words.noSuchTrigger(parsed.id));
      }
      case "renew": {
        if (origin !== "person") return fail(2, words.renewInWindow(parsed.id));
        const result = this.asPerson(origin, () => this.set.renew(parsed.id, parsed.forMs));
        if ("refused" in result) return fail(1, result.refused);
        return ok(words.renewedLine(result.id, labelLine(result.label), formatResetTime(result.lifetime.deadlineAt, now)));
      }
      case "approve":
      case "refuse": {
        if (origin !== "person") {
          return fail(2, parsed.kind === "approve" ? words.approveInWindow(parsed.id) : words.refuseInWindow(parsed.id));
        }
        const result = this.asPerson(origin, () => (parsed.kind === "approve" ? this.set.approve(parsed.id) : this.set.refuse(parsed.id)));
        if ("refused" in result) return fail(1, result.refused);
        return ok(parsed.kind === "approve" ? words.approvedLine(result.id, result.label) : words.refusedLine(result.id, result.label));
      }
      case "cancel": {
        if (!parsed.yes) {
          // Asking belongs to whoever took the command; this changes nothing and emits nothing.
          const record = this.set.get(parsed.id);
          if (!record) return fail(1, words.noSuchTrigger(parsed.id));
          if (!isLive(record)) return fail(1, words.alreadyEnded(record.id, record.state));
          const label = labelLine(record.label);
          return { exit: 1, out: [], err: [words.cancelNeedsYes(record.id, label)], confirm: { id: record.id, label } };
        }
        const result = this.asPerson(origin, () => this.set.cancel(parsed.id));
        if ("refused" in result) return fail(1, result.refused);
        return ok(words.cancelledLine(result.id, result.label));
      }
      case "add":
        if (!parsed.board) return this.addResolved(parsed, origin, null);
        return this.addWithBoard(parsed, origin);
    }
  }

  /** An add with a board part: the board is opened and its preset loaded first; a refusal writes nothing. */
  private async addWithBoard(parsed: TriggerAddCommand, origin: TriggerOrigin): Promise<TriggerAnswer> {
    const answer = await this.set.board.resolve(boardRequest(parsed, this.options.cwd));
    if ("refused" in answer) return fail(1, ...answer.refused);
    if (this.stopped) return fail(1, words.WINDOW_CLOSING);
    return this.addResolved(parsed, origin, answer);
  }

  private addResolved(parsed: TriggerAddCommand, origin: TriggerOrigin, resolved: ResolvedBoard | null): TriggerAnswer {
    const spec = addSpec(parsed, this.options.cwd, resolved, this.set.persistent || parsed.scope !== undefined ? parsed.scope ?? "project" : undefined);
    const result = this.asPerson(origin, () => this.set.add(spec, origin));
    if ("refused" in result) return fail(1, result.refused);
    const effect = effectLines(resolved);
    if (result.state === "awaiting-approval") return ok(words.requestedLine(result.id), ...effect);
    return ok(this.addedLine(result, this.now()), ...effect, ...this.scopeNotice(result));
  }

  /**
   * `/loop <argumentText>`, typed by the person: it adds a trigger that wakes the
   * capsule, at once, and answers with what it costs. A usage error adds nothing.
   */
  loop(argumentText: string): TriggerAnswer {
    const now = this.now();
    const parsed = parseLoopCommand(argumentText, { now });
    if ("usage" in parsed) return fail(2, ...parsed.usage.split("\n"), ...words.LOOP_USAGE.split("\n"));
    if (this.stopped) return fail(1, words.WINDOW_CLOSING);
    const unavailable = this.set.unavailable();
    if (unavailable !== null) return fail(1, words.notOffered(unavailable));
    // A loop is about this window's capsule: it ends with the window unless told otherwise.
    const result = this.add(parsed, "person", parsed.scope ?? "session");
    if ("refused" in result) return fail(1, result.refused);
    const ends = formatResetTime(result.lifetime.deadlineAt, now);
    const notice = this.scopeNotice(result);
    if (result.source.kind !== "clock") return ok(words.loopStartedUntil(result.id, formatDuration(result.source.everyMs), ends), ...notice);
    const everyMs = result.source.clock.kind === "every" ? result.source.clock.everyMs : 0;
    const cheaper = formatDuration(Math.min(everyMs, 3_600_000));
    return ok(words.loopStartedClock(result.id, formatDuration(everyMs), ends, cheaper), ...notice);
  }

  private add(parsed: TriggerAddCommand, origin: TriggerOrigin, scope: TriggerScope) {
    const spec = addSpec(parsed, this.options.cwd, null, this.set.persistent || parsed.scope !== undefined ? scope : undefined);
    return this.asPerson(origin, () => this.set.add(spec, origin));
  }

  /** The first project trigger a window adds says, once, what project scope means. */
  private scopeNotice(record: TriggerRecord): string[] {
    if (!this.set.persistent || record.scope !== "project" || this.scopeNoticed) return [];
    this.scopeNoticed = true;
    return [words.PROJECT_SCOPE_NOTICE];
  }

  /** What a person's add answers. A first check may already have fired; it still says what was added. */
  private addedLine(record: TriggerRecord, now: number): string {
    const records = record.action.kind === "transit-event" ? ` · ${words.recordsWords(record.action.name, record.action.card.number)}` : "";
    if (record.source.kind === "board") {
      const line = words.boardAddedLine(record.id, record.label, formatDuration(record.source.everyMs), formatResetTime(record.lifetime.deadlineAt, now));
      return record.action.kind === "wake" ? `${line} · ${words.WAKES_ONCE}` : `${line}${records}`;
    }
    if (record.source.kind === "command") {
      const line = words.addedLine(record.id, record.label, formatDuration(record.source.everyMs), formatResetTime(record.lifetime.deadlineAt, now));
      return record.action.kind === "wake" ? `${line} · ${words.WAKES_ONCE}` : `${line}${records}`;
    }
    return words.addedClockLine(record.id, record.label, addedDetails(record, now));
  }

  /**
   * Stops listening and stops the set: in memory every live trigger ends; over a work
   * folder project triggers are released and this window's session triggers end.
   */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.unsubscribe();
    this.unsubscribeFolder();
    this.set.stop();
  }

  private asPerson<T>(origin: TriggerOrigin, act: () => T): T {
    const before = this.answeringPerson;
    this.answeringPerson = origin === "person";
    try {
      return act();
    } finally {
      this.answeringPerson = before;
    }
  }

  private show(event: TriggerEvent): void {
    const { record } = event;
    switch (event.kind) {
      case "requested": {
        const warning = triggerApprovalWarning(record);
        this.surface.showWarning(warning.title, warning.detail);
        break;
      }
      case "fired":
        // A wake's row (or its held, answered or undelivered line) is the visible event.
        if (record.action.kind !== "wake") this.surface.showLines((width) => triggerFiredBlock(record, width, undefined, event.eventOutcome));
        break;
      case "expired":
        if (record.startedAt === null) this.surface.showSystemMessage(words.lapsedLine(record.id, record.label, formatDuration(record.lifetime.forMs)));
        else this.surface.showLines((width) => triggerExpiredBlock(record, width));
        break;
      case "changed":
        if (event.previousExit !== undefined) this.surface.showSystemMessage(triggerChangeLine(record, event.previousExit));
        else if (event.readingChange !== undefined) this.surface.showSystemMessage(triggerReadingChangeLine(record, event.readingChange));
        break;
      case "cancelled":
        if (!this.answeringPerson) this.surface.showSystemMessage(words.cancelledLine(record.id, record.label));
        break;
      case "approved":
        if (!this.answeringPerson) this.surface.showSystemMessage(words.approvedLine(record.id, record.label));
        break;
      case "refused":
        if (!this.answeringPerson) this.surface.showSystemMessage(words.refusedLine(record.id, record.label));
        break;
      case "renewed":
        if (!this.answeringPerson) this.surface.showSystemMessage(words.renewedLine(record.id, labelLine(record.label), formatResetTime(record.lifetime.deadlineAt, this.now())));
        break;
      case "added":
      case "check":
      case "wake":
        break;
    }
    this.redraw(true);
  }

  /** Puts the live triggers on the strip; `force` redraws even when nothing it shows changed. */
  private redraw(force: boolean): void {
    const live = this.set.live();
    const status = this.set.persistent ? this.set.status() : undefined;
    const now = this.now();
    const signature = JSON.stringify([
      live.map((r) => [r.id, r.state, r.checks, r.lastExit, r.fires, r.nextDueAt, r.lifetime.deadlineAt, r.history.length, nearDeadline(r, now)]),
      status ? [...status.entries()] : null,
    ]);
    if (!force && signature === this.stripSignature) return;
    this.stripSignature = signature;
    if (status) this.surface.setTriggers(live, status);
    else this.surface.setTriggers(live);
    this.surface.requestRender();
  }

  /** What the folder says: others' entries, requests and changed records, and the end of a scan. */
  private showFolder(event: TriggerFolderEvent): void {
    if (this.stopped) return;
    switch (event.kind) {
      case "seen":
        if (event.catchUp) this.surface.showSystemMessage(words.CATCH_UP_HEADER);
        for (const item of event.items) this.showEntry(item.record, item.entry);
        this.redraw(true);
        break;
      case "needs-approval": {
        if (!event.changed && this.options.takeAutoApproval?.(event.record.id)) {
          // After the scan that found it has finished: approving writes the record.
          const id = event.record.id;
          queueMicrotask(() => {
            if (!this.stopped) this.set.approve(id);
          });
          break;
        }
        const warning = event.changed ? triggerChangedWarning(event.record) : triggerApprovalWarning(event.record);
        this.surface.showWarning(warning.title, warning.detail);
        break;
      }
      case "pending-wake":
        break;
      case "scanned": {
        const now = this.now();
        for (const record of this.set.live()) {
          if (!nearDeadline(record, now)) continue;
          const key = `${record.id}@${record.lifetime.deadlineAt}`;
          if (this.nearSaid.has(key)) continue;
          this.nearSaid.add(key);
          this.surface.showSystemMessage(triggerNearDeadlineLine(record, now));
        }
        this.redraw(false);
        break;
      }
    }
  }

  /** One entry another runner or a shell wrote, as this window would have shown it. */
  private showEntry(record: TriggerRecord, entry: TriggerHistoryEntry): void {
    const label = labelLine(record.label);
    switch (entry.event) {
      case "fired":
        // A wake's delivery (or the warning that it was not sent) is the visible event.
        if (record.action.kind !== "wake") this.surface.showLines((width) => triggerFiredBlock(record, width, entry));
        break;
      case "expired":
        if (record.startedAt === null) this.surface.showSystemMessage(words.lapsedLine(record.id, label, formatDuration(record.lifetime.forMs)));
        else this.surface.showLines((width) => triggerExpiredBlock(record, width));
        break;
      case "cancelled":
        this.surface.showSystemMessage(entry.detail ? `${words.cancelledLine(record.id, label)} · ${entry.detail}` : words.cancelledLine(record.id, label));
        break;
      case "wake-undelivered":
        this.surface.showSystemMessage(words.wakeUndeliveredLine(record.id, label, entry.detail));
        break;
      default:
        break;
    }
  }
}

/** The board an add names: `--project` against the work folder, else the work folder; and its cards and names as typed. */
export function boardRequest(parsed: TriggerAddCommand, workdir: string) {
  const board = parsed.board!;
  return {
    project: path.resolve(workdir, board.project ?? "."),
    card: parsed.watch !== undefined ? board.card : null,
    stage: parsed.watch?.kind === "reaches-stage" ? parsed.watch.stage : null,
    event: board.event,
  };
}

/** What a runner adds for a parsed add: its source, its action, and the board part as the board resolved it. */
export function addSpec(parsed: TriggerAddCommand, cwd: string, resolved: ResolvedBoard | null, scope: TriggerScope | undefined): TriggerAnySpec {
  const extra = {
    ...(parsed.wake === undefined ? {} : { wake: parsed.wake }),
    ...(scope === undefined ? {} : { scope }),
    ...(resolved?.event ? { event: { kind: "transit-event" as const, project: resolved.project, name: resolved.event.name, card: resolved.event.card, confirms: resolved.event.confirms, raises: resolved.event.raises } } : {}),
  };
  if (parsed.watch !== undefined) {
    const card = resolved?.card ?? null;
    const watch = parsed.watch;
    const label =
      parsed.label ?? (watch.kind === "reaches-stage" ? words.reachesLabel(card?.number ?? 0, watch.stage) : words.onEventLabel(watch.name, card?.number ?? null));
    return {
      label,
      board: { kind: "board", project: resolved?.project ?? cwd, card, everyMs: parsed.everyMs },
      condition: structuredClone(watch),
      forMs: parsed.forMs,
      ...extra,
    };
  }
  if (parsed.clock !== undefined) return { label: parsed.label, clock: parsed.clock, forMs: parsed.forMs, ...extra };
  return { label: parsed.label, command: parsed.command, cwd, everyMs: parsed.everyMs, forMs: parsed.forMs, ...extra };
}

/** The line(s) an add with a transit-event action answers after its first: what the preset says the event can do. */
export function effectLines(resolved: ResolvedBoard | null): string[] {
  const event = resolved?.event;
  if (!resolved || !event) return [];
  const lines: string[] = [];
  if (event.confirms) lines.push(words.effectConfirms(event.card.number, event.confirms.stage, event.confirms.to));
  if (event.raises) lines.push(words.effectRaises(event.name, event.card.number));
  if (lines.length === 0) lines.push(words.effectNothing(resolved.presetFile, event.name));
  return lines;
}
