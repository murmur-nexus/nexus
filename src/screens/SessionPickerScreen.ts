import path from "node:path";
import type { Component, TUI, InputHandler, KeyEvent } from "../tui/index.js";
import { wrapStyled } from "../tui/index.js";
import type { ResumableSession } from "../sessionCatalog.js";
import type { CapsuleRecord, Formation, FormationMember } from "../capsuleRegistry.js";
import type { WatchOutcome, WatchStart } from "../watchMode.js";
import type { MemberStateSource } from "../memberStates.js";
import type { FormationStopReport } from "../formationStop.js";
import { formatEmptyResume } from "../emptyResume.js";
import { formatAge, formationCounts, formationStartedAt, formationSummary, memberNames } from "../formationView.js";
import { FormationScreen } from "./FormationScreen.js";
import { stripUntrustedFence } from "../untrustedFence.js";
import { stripTurnReminder } from "../turnReminder.js";
import { sanitizeWireText } from "../handoffs.js";

// The list `nexus --resume` opens with no id: this project's sessions, newest at the
// top and selected, so a bare Enter continues where the user last was. Shown in place
// of the printed list `nexus sessions` used to produce, which named conversations the
// launch could not be given by hand. Teams running on this machine, when there are
// any, come first: Enter on one opens its member list, which only shows.

export interface SessionPickerScreenOptions {
  sessions: readonly ResumableSession[];
  onPick: (session: ResumableSession) => void;
  onCancel: () => void;
  /**
   * Stops the capsule a row left running, and answers with the list as it stands
   * afterwards and, when a capsule was stopped, the stop's one line for the picker to
   * show. Only ever called for a row that has one.
   */
  onStop?: (session: ResumableSession) => Promise<{ sessions: readonly ResumableSession[]; notice?: string }>;
  /** Where the empty state says it looked. */
  workdir?: string;
  /** Live capsules no listed session accounts for, named when there are no sessions. */
  unrecorded?: readonly CapsuleRecord[];
  /** Teams running on this machine, listed above the sessions. Absent or empty, there is no Teams section. */
  formations?: readonly Formation[];
  /**
   * Watches a running member of an opened team, resolving once the user is back. The
   * picker is off screen meanwhile, and its listener lets every key through to the watch.
   * `start.askSteer` (`s` rather than `w`) opens it on the steer question.
   */
  onWatch?: (
    formation: Formation,
    member: FormationMember,
    nextMember: (after: FormationMember) => FormationMember | undefined,
    start?: WatchStart,
  ) => Promise<WatchOutcome>;
  /** A fresh source of live member states for each team opened. Absent, members show what mur listed. */
  memberStates?: (f: Formation) => MemberStateSource;
  /**
   * Stops a whole opened team (`x` then `y` in its member list). A team stopped with
   * exit 0 is gone from the Teams section once its member list is left.
   */
  onStopFormation?: (f: Formation) => Promise<FormationStopReport>;
  now?: Date;
}

/** The rows a render draws around the list: the heading above it, and the stop's line and footer below. */
interface PickerChrome {
  header: string[];
  below: string[];
}

function truncate(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (max <= 1) return "";
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

export class SessionPickerScreen implements Component {
  private handler: InputHandler;
  private sessions: readonly ResumableSession[];
  private selected = 0;
  // The row a first `x` has armed, if any. Held by session id rather than position
  // so moving the selection cannot land the confirmation on a different capsule.
  private armedStopId: string | null = null;
  // Rows whose capsule is being stopped: SIGTERM is answered at the capsule's own
  // pace, and a row that looked unchanged for those seconds would read as a key that
  // did nothing.
  private stopping = new Set<string>();
  // What the last stop said, drawn above the footer until the next key.
  private notice: string | undefined;
  // First row of the window currently drawn, moved only when the selection would
  // otherwise fall outside it — so the list holds still while the cursor moves
  // through what is already on screen.
  private windowTop = 0;
  // Selectable ahead of the sessions: index `i < formations.length` is a team, and
  // the sessions follow.
  private formations: readonly Formation[];
  // The team whose member list is open, which then has every key and the whole screen.
  private openTeam: FormationScreen | undefined;
  // While a watch started from an opened team is up, the picker takes no key.
  private watchPending = false;

  constructor(
    private tui: TUI,
    private opts: SessionPickerScreenOptions,
  ) {
    this.sessions = opts.sessions;
    this.formations = opts.formations ?? [];
    if (this.formations.length > 0 && this.sessions.length > 0) this.selected = this.formations.length;
    this.handler = (event) => this.handleKey(event);
    tui.addInputListener(this.handler);
  }

  destroy(): void {
    this.tui.removeInputListener(this.handler);
  }

  /** Replaces the list — after a stop — keeping the cursor on the row it was on. */
  setSessions(sessions: readonly ResumableSession[]): void {
    const teams = this.formations.length;
    const onTeam = this.selected < teams;
    const wasOn = this.currentSession()?.sessionId;
    this.sessions = sessions;
    if (!onTeam) {
      const stillThere = sessions.findIndex((s) => s.sessionId === wasOn);
      this.selected =
        stillThere === -1 ? Math.min(this.selected, Math.max(0, teams + sessions.length - 1)) : teams + stillThere;
    }
    this.tui.requestRender();
  }

  /** The session row selected, or undefined on a team row. */
  private currentSession(): ResumableSession | undefined {
    return this.sessions[this.selected - this.formations.length];
  }

  private openFormation(formation: Formation): void {
    const { onWatch, onStopFormation } = this.opts;
    let stopped = false;
    this.openTeam = new FormationScreen(this.tui, {
      formation,
      backLabel: "go back",
      now: this.opts.now,
      states: this.opts.memberStates?.(formation),
      onWatch: onWatch
        ? (member, nextMember, start) => {
            this.watchPending = true;
            return onWatch(formation, member, nextMember, start).finally(() => {
              this.watchPending = false;
            });
          }
        : undefined,
      onStop: onStopFormation
        ? async (f) => {
            const report = await onStopFormation(f);
            if (report.stopped) stopped = true;
            return report;
          }
        : undefined,
      onBack: () => {
        this.openTeam = undefined;
        if (stopped) this.forgetTeam(formation);
        this.tui.requestRender();
      },
      onQuit: () => this.opts.onCancel(),
    });
    this.tui.requestRender();
  }

  /** Drops a team that was stopped, keeping the selection on a row that exists. */
  private forgetTeam(formation: Formation): void {
    const at = this.formations.indexOf(formation);
    if (at === -1) return;
    this.formations = this.formations.filter((f) => f !== formation);
    const last = this.formations.length + this.sessions.length - 1;
    if (this.selected > at) this.selected--;
    this.selected = Math.max(0, Math.min(this.selected, last));
  }

  private move(to: number): void {
    this.selected = to;
    // Any movement takes back an armed stop: the confirmation was for the row the
    // user was looking at when they asked.
    this.armedStopId = null;
    this.tui.requestRender();
  }

  private handleKey(event: KeyEvent): { consume: boolean } | void {
    if (this.watchPending) return;
    if (this.openTeam) return this.openTeam.handleKey(event);
    if (this.notice !== undefined) {
      this.notice = undefined;
      this.tui.requestRender();
    }
    const last = this.formations.length + this.sessions.length - 1;

    if (event.key === "up" || (event.key === "k" && !event.ctrl && !event.super)) {
      this.move(Math.max(0, this.selected - 1));
      return { consume: true };
    }
    if (event.key === "down" || (event.key === "j" && !event.ctrl && !event.super)) {
      this.move(Math.min(last, this.selected + 1));
      return { consume: true };
    }
    // Stopping takes two presses, the way quitting does: one keystroke should not
    // end a capsule that may be mid-turn for someone else's window.
    if (event.key === "x" && !event.ctrl && !event.super) {
      const session = this.currentSession();
      if (!session?.running || this.stopping.has(session.sessionId)) return { consume: true };
      if (this.armedStopId === session.sessionId) {
        this.armedStopId = null;
        this.stopping.add(session.sessionId);
        this.tui.requestRender();
        void this.opts
          .onStop?.(session)
          .then(({ sessions, notice }) => {
            this.stopping.delete(session.sessionId);
            this.notice = notice;
            this.setSessions(sessions);
          })
          .catch(() => {
            this.stopping.delete(session.sessionId);
            this.tui.requestRender();
          });
        return { consume: true };
      }
      this.armedStopId = session.sessionId;
      this.tui.requestRender();
      return { consume: true };
    }
    // The terminal reports wheel ticks as their own keys, so the list scrolls the
    // way the rest of the app does rather than ignoring the mouse.
    if (event.key === "wheelup") {
      this.move(Math.max(0, this.selected - 1));
      return { consume: true };
    }
    if (event.key === "wheeldown") {
      this.move(Math.min(last, this.selected + 1));
      return { consume: true };
    }
    if (event.key === "enter") {
      const team = this.formations[this.selected];
      if (team) {
        this.openFormation(team);
        return { consume: true };
      }
      const session = this.currentSession();
      if (session) this.opts.onPick(session);
      return { consume: true };
    }
    if (event.key === "escape" || (event.key === "q" && !event.super) || (event.ctrl && event.key === "c")) {
      this.opts.onCancel();
      return { consume: true };
    }
  }

  /**
   * The rows around the list, built once per render so the count and the drawing
   * agree: the heading above, and below it the last stop's line and the footer,
   * each wrapped to the terminal.
   */
  private listChrome(width: number): PickerChrome {
    return {
      header: ["", "\x1b[1mResume a session\x1b[0m", "\x1b[2m──────────────────\x1b[0m", ""],
      below: [...this.noticeRows(width), ...this.footerRows(width)],
    };
  }

  /**
   * Rows the list itself may use, once the chrome has taken its own: the heading,
   * the blank under the list, one row kept for the counter, and the rows below.
   */
  private listHeight(chrome: PickerChrome): number {
    const taken = chrome.header.length + 1 + 1 + chrome.below.length;
    return Math.max(2, (this.tui.height || 24) - taken);
  }

  render(width: number): string[] {
    if (this.openTeam) return this.openTeam.render(width);
    const sessions = this.sessions;
    const now = this.opts.now ?? new Date();

    const chrome = this.listChrome(width);
    const header = chrome.header;

    if (this.formations.length > 0) return this.renderWithTeams(width, chrome, now);

    if (sessions.length === 0) {
      return [
        ...header,
        ...formatEmptyResume(this.opts.workdir ?? process.cwd(), this.opts.unrecorded ?? []),
        "",
        "\x1b[2mPress any key to exit.\x1b[0m",
      ];
    }

    // Two rows per session: the id it is named by, then what was said in it.
    const perEntry = 2;
    const visible = Math.max(1, Math.floor(this.listHeight(chrome) / perEntry));
    if (this.selected < this.windowTop) this.windowTop = this.selected;
    if (this.selected >= this.windowTop + visible) this.windowTop = this.selected - visible + 1;
    const windowTop = Math.min(this.windowTop, Math.max(0, sessions.length - visible));
    const shown = sessions.slice(windowTop, windowTop + visible);

    const rows: string[] = [];
    shown.forEach((session, index) => {
      rows.push(...this.sessionRows(session, windowTop + index === this.selected, width, now));
    });

    const hiddenAbove = windowTop;
    const hiddenBelow = sessions.length - (windowTop + shown.length);
    const counter =
      hiddenAbove > 0 || hiddenBelow > 0
        ? `\x1b[2m${hiddenAbove > 0 ? `↑ ${hiddenAbove} newer  ` : ""}${hiddenBelow > 0 ? `↓ ${hiddenBelow} older` : ""}\x1b[0m`
        : "";

    return [...header, ...rows, "", ...(counter ? [counter] : []), ...chrome.below];
  }

  /**
   * The last stop's line, wrapped to the terminal directly above the footer: yellow
   * when it could not stop, dim otherwise.
   */
  private noticeRows(width: number): string[] {
    if (this.notice === undefined) return [];
    return wrapStyled(this.notice, width, this.notice.startsWith("could not stop") ? "\x1b[33m" : "\x1b[2m");
  }

  /** The footer for the row in hand, wrapped to the terminal: a team's, or a session's. */
  private footerRows(width: number): string[] {
    if (this.selected < this.formations.length) {
      return wrapStyled("Up/down to choose · Enter to see its members · Esc to quit.", width, "\x1b[2m");
    }
    return this.sessionFooterRows(width);
  }

  /** A session's two rows: the id it is named by, then what was said in it. */
  private sessionRows(session: ResumableSession, isSelected: boolean, width: number, now: Date): string[] {
    const rows: string[] = [];
    // Runs are named only when there is more than one, since a row standing for a
    // single run has nothing to disclose and the count would just be noise.
    const runs = session.sessionIds.length;
    // A conversation filed under another session root than the project folder — what
    // a bare `mur run` here leaves — says which; resuming it relaunches there.
    const project = path.resolve(this.opts.workdir ?? process.cwd());
    const root = path.resolve(session.workdir);
    const meta = [
      formatAge(session.createdAt, now),
      `${session.messageCount} message${session.messageCount === 1 ? "" : "s"}`,
      ...(runs > 1 ? [`${runs} runs`] : []),
      ...(root !== project ? [`${path.relative(project, root)}/`] : []),
    ].join(" · ");
    // A capsule still serving this conversation is the one thing on a row that is
    // true right now rather than a record of the past, so it is the one thing not
    // dimmed: picking it reattaches instead of launching.
    const live = this.stopping.has(session.sessionId)
      ? "  \x1b[33m● stopping…\x1b[0m"
      : session.running
        ? "  \x1b[32m● running\x1b[0m"
        : "";
    const idLine = `${session.sessionId}  \x1b[2m${meta}\x1b[0m${live}`;
    rows.push(isSelected ? `\x1b[1m› ${idLine}\x1b[0m` : `  ${idLine}`);
    // The prompt is indented under its id so the two read as one entry, and
    // truncated to the terminal rather than wrapped so every row stays one line.
    // Stripped again here, not only where the catalog read it: a fence tag drawn
    // into the list would be text the user never wrote, offered as their own.
    const prompt = session.firstPrompt
      ? truncate(sanitizeWireText(stripTurnReminder(stripUntrustedFence(session.firstPrompt))), Math.max(8, width - 6))
      : "(no recorded prompt)";
    rows.push(`\x1b[2m    ${prompt}\x1b[0m`);
    return rows;
  }

  /** The footer for a session row, wrapped to the terminal. */
  private sessionFooterRows(width: number): string[] {
    // The footer says what the keys do to the row in hand: `x` means nothing on a
    // row with no capsule running, and an armed stop replaces the line entirely so
    // the confirmation is the only thing being asked.
    const current = this.currentSession();
    const armed = this.armedStopId !== null && current?.sessionId === this.armedStopId;
    return armed
      ? wrapStyled(`Press x again to stop the capsule running ${current?.sessionId}.`, width, "\x1b[33m")
      : wrapStyled(`Up/down to choose · Enter to resume${current?.running ? " · x stop its capsule" : ""} · Esc to quit.`, width, "\x1b[2m");
  }

  /** A team's two rows: who is in it and how many are running, then its id and age. */
  private teamRows(formation: Formation, isSelected: boolean, now: Date): string[] {
    // Never green: mur's census counts what one read found and never says a team is
    // complete, so a team of running members may still have ended ones not shown. Yellow
    // when a member is not answering or ended.
    const { notAnswering, ended } = formationCounts(formation);
    const colour = notAnswering + ended > 0 ? "\x1b[33m" : "";
    const line = `${memberNames(formation)}  ${colour}● ${formationSummary(formation)}\x1b[0m`;
    return [
      isSelected ? `\x1b[1m› ${line}\x1b[0m` : `  ${line}`,
      `\x1b[2m    team ${formation.formationId} · started ${formatAge(formationStartedAt(formation), now)}\x1b[0m`,
    ];
  }

  /**
   * The list with a Teams section above the sessions, windowed as one list: a section's
   * heading is drawn while any of its rows is on screen.
   */
  private renderWithTeams(width: number, chrome: PickerChrome, now: Date): string[] {
    const teams = this.formations;
    const sessions = this.sessions;
    const total = teams.length + sessions.length;
    const empty =
      sessions.length === 0 ? formatEmptyResume(this.opts.workdir ?? process.cwd(), this.opts.unrecorded ?? []) : [];

    // Beyond the picker's own chrome: the Teams heading, and the blank and heading
    // before the sessions — plus the empty state, when it stands in for them.
    const height = Math.max(2, this.listHeight(chrome) - 3 - empty.length);
    const perEntry = 2;
    const visible = Math.max(1, Math.floor(height / perEntry));
    if (this.selected < this.windowTop) this.windowTop = this.selected;
    if (this.selected >= this.windowTop + visible) this.windowTop = this.selected - visible + 1;
    const windowTop = Math.min(this.windowTop, Math.max(0, total - visible));
    const windowEnd = Math.min(total, windowTop + visible);

    const rows: string[] = [];
    if (windowTop < teams.length) {
      rows.push("\x1b[1mTeams running on this machine\x1b[0m");
      for (let i = windowTop; i < Math.min(windowEnd, teams.length); i++) {
        rows.push(...this.teamRows(teams[i], i === this.selected, now));
      }
    }
    const firstSession = Math.max(windowTop, teams.length);
    if (firstSession < windowEnd || (sessions.length === 0 && windowEnd === total)) {
      if (rows.length > 0) rows.push("");
      rows.push("\x1b[1mSessions of this project\x1b[0m");
      for (let i = firstSession; i < windowEnd; i++) {
        rows.push(...this.sessionRows(sessions[i - teams.length], i === this.selected, width, now));
      }
      rows.push(...empty);
    }

    const hiddenAbove = windowTop;
    const hiddenBelow = total - windowEnd;
    const counter =
      hiddenAbove > 0 || hiddenBelow > 0
        ? `\x1b[2m${hiddenAbove > 0 ? `↑ ${hiddenAbove} above  ` : ""}${hiddenBelow > 0 ? `↓ ${hiddenBelow} below` : ""}\x1b[0m`
        : "";
    return [...chrome.header, ...rows, "", ...(counter ? [counter] : []), ...chrome.below];
  }
}
