import { type Component, type TUI, type KeyEvent, wrapStyled, wrapTextWithAnsi } from "../tui/index.js";
import type { EndedMember, Formation, FormationMember } from "../capsuleRegistry.js";
import {
  endedNote,
  endedNotice,
  formationCounts,
  formationSummary,
  isWatchable,
  nextWatchableMember,
  leadLabel,
  liveCounts,
  liveSummary,
  memberDetailLines,
  memberLabel,
  memberNames,
  memberState,
  memberStateWords,
  nothingToStopNotice,
  stopConfirmLine,
  stoppingLine,
  teamEndedLine,
  teamHasEnded,
} from "../formationView.js";
import type { MemberState, MemberStateSource } from "../memberStates.js";
import type { FormationStopReport } from "../formationStop.js";
import type { WatchOutcome, WatchStart } from "../watchMode.js";
import { errorMessage } from "../util.js";

// One running team: its members, and the details of the one chosen. It does no I/O of
// its own: what each member is doing comes from a `MemberStateSource`, `w` asks its
// host to watch a running member through `onWatch` (`s` too, with the steer question
// already asked), and `x` asks it to stop the whole team through `onStop`. The team's
// lead, the member mur names as its entry member, is marked `(lead)` in the title and
// on its row, and its details say its role. The members mur's census found no longer
// running are drawn ended after the listed ones; once every listed member has ended,
// the list says the team has ended.

export interface FormationScreenOptions {
  formation: Formation;
  /** What Esc on the member list does, as the footer says it. */
  backLabel: "go back" | "quit";
  /** Esc on the member list. */
  onBack: () => void;
  /** `q` or Ctrl+C, from either view. */
  onQuit: () => void;
  /**
   * `w` on a running member: the host watches it, and resolves once the user is back
   * here. `s` is the same, with `start.askSteer` set. Absent, `w` and `s` do nothing and
   * no footer offers them.
   */
  onWatch?: (
    member: FormationMember,
    nextMember: (after: FormationMember) => FormationMember | undefined,
    start?: WatchStart,
  ) => Promise<WatchOutcome>;
  /**
   * What each member is doing, kept current while the list is on screen. Resumed when
   * the screen is built; paused while a watch is up, from a stop's `y` until its report
   * is left, and whenever the screen is left. Absent, rows say what mur listed.
   */
  states?: MemberStateSource;
  /** `x` then `y` on the member list: stop the whole team. Absent, `x` does nothing and no footer offers it. */
  onStop?: (f: Formation) => Promise<FormationStopReport>;
  now?: Date;
}

/** Where a stop asked for with `x` stands. */
type StopStep =
  | { phase: "confirm"; ending: readonly FormationMember[] }
  | { phase: "stopping" }
  | { phase: "report"; report: FormationStopReport };

type Entry = FormationMember | EndedMember;

/** The member list's rows around its members and counter, each line wrapped to the width. */
interface ListChrome {
  /** The heading, with the team-has-ended line when the team has ended. */
  header: string[];
  /** Between the members and the counter: a blank and the ended note. */
  above: string[];
  /** Under the counter: the notice, the stop's question and the footer. */
  below: string[];
}

/**
 * Registers no input listener of its own: whoever puts it on screen passes keys to
 * {@link FormationScreen.handleKey}, so it can sit inside another screen as well as
 * stand alone.
 */
export class FormationScreen implements Component {
  private selected = 0;
  private showingDetails = false;
  // First row of the window drawn, moved only when the selection would leave it.
  private windowTop = 0;
  // While a watch this screen asked for is up, every key belongs to it.
  private watching = false;
  // One line above the footer, until the next key.
  private notice: string | undefined;
  private stop: StopStep | undefined;
  // Members this screen saw end while it watched them, by session id: drawn ended at
  // once, whatever the state source has caught up with.
  private readonly endedHere = new Map<string, string>();
  private readonly redraw = () => this.tui.requestRender();

  constructor(
    private tui: TUI,
    private opts: FormationScreenOptions,
  ) {
    opts.states?.resume(this.redraw);
  }

  private stateOf = (sessionId: string): MemberState | undefined => {
    const reason = this.endedHere.get(sessionId);
    if (reason !== undefined) return { kind: "ended", reason };
    return this.opts.states?.get(sessionId);
  };

  /** Whether `m` is drawn with a live state rather than mur's listed status. */
  private hasLive(m: FormationMember): boolean {
    return this.opts.states !== undefined || this.endedHere.has(m.record.sessionId);
  }

  /** `m`'s live state, or undefined while it is being checked (or when it has none). */
  private liveOf(m: FormationMember): MemberState | undefined {
    return this.hasLive(m) ? memberState(m, this.stateOf) : undefined;
  }

  /** Leaves the screen: nothing is probed while it is not on screen. */
  private leave(then: () => void): { consume: true } {
    this.opts.states?.pause();
    then();
    return this.handled();
  }

  /** Listed members, then the ones mur's census found ended, in the order drawn. */
  private entries(): Entry[] {
    return [...this.opts.formation.members, ...(this.opts.formation.ended?.members ?? [])];
  }

  /** Whether every listed member has ended, as the rows draw them. */
  private teamEnded(): boolean {
    return teamHasEnded(this.opts.formation, this.stateOf);
  }

  private handled(): { consume: true } {
    this.tui.requestRender();
    return { consume: true };
  }

  /** Draws `text` above the footer until the next key; no text clears it. */
  setNotice(text?: string): void {
    this.notice = text;
    this.tui.requestRender();
  }

  /** The member under the cursor, or shown in details. */
  private current(): Entry | undefined {
    return this.entries()[this.selected];
  }

  /** Whether the footer offers `w`: there is a host to watch with, and a running member to watch. */
  private offersWatch(): boolean {
    const entry = this.current();
    return this.opts.onWatch !== undefined && entry !== undefined && "record" in entry && isWatchable(entry, this.liveOf(entry));
  }

  /**
   * The member Tab moves a watch on `after` to: the next listed member, wrapping, that
   * mur lists running and nothing since says has ended or stopped answering. Undefined
   * when there is none but `after`.
   */
  nextWatchable(after: FormationMember): FormationMember | undefined {
    return nextWatchableMember(this.opts.formation, after, (m) => this.liveOf(m));
  }

  /** `w` on `entry`, or `s` with `askSteer`: the watch opens on the steer question. */
  private watch(entry: Entry, askSteer = false): void {
    const onWatch = this.opts.onWatch;
    if (!onWatch) return;
    const label = memberLabel(entry);
    const verb = askSteer ? "steer" : "watch";
    const state = "record" in entry ? this.liveOf(entry) : undefined;
    if (!("record" in entry) || state?.kind === "ended") {
      this.setNotice(`${label} has ended, so there is nothing to ${verb}.`);
      return;
    }
    if (entry.status !== "running" || state?.kind === "not-answering") {
      this.setNotice(`${label} is not answering, so there is nothing to ${verb}.`);
      return;
    }
    this.watching = true;
    // The watched member's own events say what it does; the others wait for the list.
    this.opts.states?.pause();
    void onWatch(entry, (after) => this.nextWatchable(after), askSteer ? { askSteer: true } : undefined)
      .then((outcome) => this.watched(entry, outcome))
      .catch((err: unknown) => {
        this.setNotice(`Could not watch ${label}: ${errorMessage(err)}`);
      })
      .finally(() => {
        this.watching = false;
        this.opts.states?.resume(this.redraw);
        this.tui.requestRender();
      });
  }

  /** Back from a watch: on the list, on the member watched last, saying how it ended if it did not end well. */
  private watched(started: FormationMember, outcome: WatchOutcome): void {
    const last = (outcome.kind === "switch" ? outcome.to : outcome.member) ?? started;
    const at = this.entries().findIndex((e) => "record" in e && e.record.sessionId === last.record.sessionId);
    if (at !== -1) this.selected = at;
    this.showingDetails = false;
    const label = memberLabel(last);
    if (outcome.kind === "failed") this.setNotice(`Could not watch ${label}: ${outcome.reason}`);
    if (outcome.kind === "ended") {
      this.endedHere.set(last.record.sessionId, outcome.reason);
      this.opts.states?.markEnded(last.record.sessionId, outcome.reason);
      this.setNotice(endedNotice(label, outcome.reason));
    }
  }

  /** `x` on the list: ask first, naming the team and every member that has not ended. */
  private askStop(): void {
    const ending = this.opts.formation.members.filter((m) => this.liveOf(m)?.kind !== "ended");
    if (ending.length === 0) {
      this.setNotice(nothingToStopNotice(this.opts.formation.formationId));
      return;
    }
    this.stop = { phase: "confirm", ending };
  }

  private startStop(onStop: (f: Formation) => Promise<FormationStopReport>): void {
    const f = this.opts.formation;
    this.stop = { phase: "stopping" };
    this.opts.states?.pause();
    void onStop(f)
      .catch(
        (err: unknown): FormationStopReport => ({
          stopped: false,
          lines: [`Nexus could not stop team ${f.formationId}: ${errorMessage(err)}`],
        }),
      )
      .then((report) => {
        this.stop = { phase: "report", report };
        this.tui.requestRender();
      });
  }

  /** Keys while a stop is being asked, run or reported. */
  private stopKey(step: StopStep, event: KeyEvent): { consume: boolean } {
    switch (step.phase) {
      case "confirm":
        if (event.key === "y" && !event.ctrl && !event.alt && !event.super && this.opts.onStop) this.startStop(this.opts.onStop);
        else this.stop = undefined;
        return this.handled();
      case "stopping":
        // mur stop is under way: nothing leaves, or does anything, until it has answered.
        return { consume: true };
      case "report":
        if ((event.key === "q" && !event.super) || (event.ctrl && event.key === "c")) return this.leave(this.opts.onQuit);
        if (event.key === "escape") return this.leave(this.opts.onBack);
        if (event.key === "enter") {
          this.stop = undefined;
          this.showingDetails = false;
          this.opts.states?.resume(this.redraw);
        }
        return this.handled();
    }
  }

  handleKey(event: KeyEvent): { consume: boolean } | void {
    if (this.watching) return;
    if (this.stop) return this.stopKey(this.stop, event);
    if (this.notice !== undefined) {
      this.notice = undefined;
      this.tui.requestRender();
    }
    if ((event.key === "w" || event.key === "s") && !event.ctrl && !event.alt && !event.super && this.opts.onWatch) {
      const entry = this.current();
      if (entry !== undefined) this.watch(entry, event.key === "s");
      return this.handled();
    }
    if ((event.key === "q" && !event.super) || (event.ctrl && event.key === "c")) return this.leave(this.opts.onQuit);
    if (event.key === "escape") {
      if (!this.showingDetails) return this.leave(this.opts.onBack);
      this.showingDetails = false;
      return this.handled();
    }
    if (this.showingDetails) return;
    if (event.key === "x" && !event.ctrl && !event.alt && !event.super && this.opts.onStop) {
      this.askStop();
      return this.handled();
    }

    const count = this.entries().length;
    const last = count - 1;
    if (event.key === "tab") {
      // Shift+Tab goes up; both wrap, and ended rows are rows like any other.
      if (count > 0) this.selected = (this.selected + (event.shift ? count - 1 : 1)) % count;
      return this.handled();
    }
    if (event.key === "up" || event.key === "wheelup" || (event.key === "k" && !event.ctrl && !event.super)) {
      this.selected = Math.max(0, this.selected - 1);
      return this.handled();
    }
    if (event.key === "down" || event.key === "wheeldown" || (event.key === "j" && !event.ctrl && !event.super)) {
      this.selected = Math.max(0, Math.min(last, this.selected + 1));
      return this.handled();
    }
    if (event.key === "enter") {
      if (this.entries()[this.selected] !== undefined) this.showingDetails = true;
      return this.handled();
    }
  }

  /**
   * Rows the member list may use: the screen's height less the rows `chrome` draws
   * at `width`, wrapped lines counted row by row, and one row kept for the counter
   * whether or not it is drawn.
   */
  private listHeight(width: number, chrome: ListChrome = this.listChrome(width)): number {
    const taken = chrome.header.length + chrome.above.length + 1 + chrome.below.length;
    return Math.max(1, (this.tui.height || 24) - taken);
  }

  /** The list's rows around its members and counter, built once per render so the count and the drawing agree. */
  private listChrome(width: number): ListChrome {
    const f = this.opts.formation;
    const teamEnded = this.teamEnded();
    const esc = this.opts.backLabel === "quit" ? "Esc to quit." : "Esc to go back.";
    const footer = `Up/down to choose · Enter for details · ${this.offersWatch() ? "w to watch · s to steer · " : ""}${
      this.opts.onStop && !teamEnded ? "x to stop the team · " : ""
    }${esc}`;
    return {
      header: this.header(width, teamEnded ? teamEndedLine(f.formationId) : undefined),
      above: ["", ...wrapStyled(endedNote(f), width, "\x1b[2m")],
      below: [
        ...this.noticeLines(width),
        ...(this.stop?.phase === "confirm" ? wrapStyled(stopConfirmLine(f, this.stop.ending), width, "\x1b[1m") : []),
        ...wrapStyled(footer, width, "\x1b[2m"),
      ],
    };
  }

  render(width: number): string[] {
    if (this.stop?.phase === "stopping") {
      // Wrapped: the TUI cuts a row at the screen's edge, and every word of it is meant.
      return [...this.header(width), ...wrapTextWithAnsi(stoppingLine(this.opts.formation.formationId), width)];
    }
    if (this.stop?.phase === "report") return this.renderReport(this.stop.report, width);
    const entry = this.entries()[this.selected];
    if (this.showingDetails && entry !== undefined) return this.renderDetails(entry, width);
    return this.renderList(width);
  }

  private renderDetails(entry: Entry, width: number): string[] {
    const now = this.opts.now ?? new Date();
    return [
      "",
      `\x1b[1m${memberLabel(entry)}\x1b[0m`,
      "\x1b[2m──────────────────\x1b[0m",
      ...memberDetailLines(
        this.opts.formation,
        entry,
        now,
        "record" in entry && this.hasLive(entry) ? (this.liveOf(entry) ?? "checking") : undefined,
      ),
      "",
      ...this.noticeLines(width),
      ...wrapStyled(`${this.offersWatch() ? "w to watch · s to steer · " : ""}Esc to go back to the team.`, width, "\x1b[2m"),
    ];
  }

  private noticeLines(width: number): string[] {
    return this.notice === undefined ? [] : wrapStyled(this.notice, width, "\x1b[33m");
  }

  /**
   * The title, the team line with its summary, the rule and a blank; with `endedLine`,
   * the team-has-ended line, wrapped to `width`, between the rule and the blank. The
   * title and team line are headings, cut at the screen's edge rather than wrapped.
   */
  private header(width: number, endedLine?: string): string[] {
    const f = this.opts.formation;
    const live = this.opts.states !== undefined || this.endedHere.size > 0;
    // Never green: mur's census counts what one read found and never says a team is
    // complete, so a team of running members may still have ended ones not shown. Yellow
    // when a member is not answering or ended.
    const { notAnswering, ended } = live ? liveCounts(f, this.stateOf) : formationCounts(f);
    const colour = notAnswering + ended > 0 ? "\x1b[33m" : "";
    const summary = live ? liveSummary(f, this.stateOf) : formationSummary(f);
    return [
      "",
      `\x1b[1mTeam ${memberNames(f)}\x1b[0m`,
      `\x1b[2mteam ${f.formationId} · \x1b[0m${colour}${summary}\x1b[0m`,
      "\x1b[2m──────────────────\x1b[0m",
      ...(endedLine === undefined ? [] : wrapStyled(endedLine, width, "\x1b[1m")),
      "",
    ];
  }

  /** What `mur stop` said, once it has answered. */
  private renderReport(report: FormationStopReport, width: number): string[] {
    const f = this.opts.formation;
    const esc = this.opts.backLabel === "quit" ? "Esc to quit." : "Esc to go back.";
    return [
      "",
      `\x1b[1mTeam ${memberNames(f)}\x1b[0m`,
      `\x1b[2mteam ${f.formationId} · ${report.stopped ? "stopped" : "not stopped"}\x1b[0m`,
      "\x1b[2m──────────────────\x1b[0m",
      ...report.lines.flatMap((line) => wrapStyled(line, width)),
      "",
      ...wrapStyled(`Enter for the member list · ${esc}`, width, "\x1b[2m"),
    ];
  }

  /** A listed member's state, coloured as its row draws it; a live state when the screen has one. */
  private statusText(m: FormationMember): string {
    if (!this.hasLive(m)) return m.status === "running" ? "\x1b[32m● running\x1b[0m" : "\x1b[33m● not answering\x1b[0m";
    const state = this.liveOf(m);
    const words = `● ${memberStateWords(state)}`;
    switch (state?.kind) {
      case "working":
        return `\x1b[32m${words}\x1b[0m`;
      case "waiting":
        return `\x1b[35m${words}\x1b[0m`;
      case "not-answering":
        return `\x1b[33m${words}\x1b[0m`;
      default:
        return `\x1b[2m${words}\x1b[0m`;
    }
  }

  private renderList(width: number): string[] {
    const f = this.opts.formation;
    const entries = this.entries();
    const chrome = this.listChrome(width);

    const visible = this.listHeight(width, chrome);
    if (this.selected < this.windowTop) this.windowTop = this.selected;
    if (this.selected >= this.windowTop + visible) this.windowTop = this.selected - visible + 1;
    const windowTop = Math.min(this.windowTop, Math.max(0, entries.length - visible));
    const shown = entries.slice(windowTop, windowTop + visible);

    const labelWidth = Math.max(0, ...entries.map((e) => leadLabel(f, e).length));
    const runsWidth = Math.max(0, ...f.members.map((m) => runsText(m).length));
    const rows = shown.map((e, index) => {
      const isSelected = windowTop + index === this.selected;
      const label = leadLabel(f, e).padEnd(labelWidth);
      if (!("record" in e)) {
        return `\x1b[2m${isSelected ? "›" : " "} ${label}  ended\x1b[0m`;
      }
      if (this.liveOf(e)?.kind === "ended") {
        return `\x1b[2m${isSelected ? "›" : " "} ${label}  ${runsText(e).padEnd(runsWidth)}  ended\x1b[0m`;
      }
      const line = `${label}  ${runsText(e).padEnd(runsWidth)}  ${this.statusText(e)}`;
      return isSelected ? `\x1b[1m› ${line}\x1b[0m` : `  ${line}`;
    });

    const hiddenAbove = windowTop;
    const hiddenBelow = entries.length - (windowTop + shown.length);
    const counter =
      hiddenAbove > 0 || hiddenBelow > 0
        ? `\x1b[2m${hiddenAbove > 0 ? `↑ ${hiddenAbove} above  ` : ""}${hiddenBelow > 0 ? `↓ ${hiddenBelow} below` : ""}\x1b[0m`
        : "";

    return [...chrome.header, ...rows, ...chrome.above, ...(counter ? [counter] : []), ...chrome.below];
  }
}

function runsText(m: FormationMember): string {
  return `runs ${m.record.capsuleName}@${m.record.capsuleVersion}`;
}
