import {
  type Component,
  type Focusable,
  truncateToWidth,
  visibleWidth,
  padToWidth,
  wrapTextWithAnsi,
  wrapStyled,
  mapRowBetweenLayouts,
  type TUI,
} from "../tui/index.js";
import type { Message, DisplayItem } from "../state.js";
import type { CapsuleHandle, ResidueItem } from "../client.js";
import { UserMessage } from "../components/UserMessage.js";
import { AgentTask, imageRoom, imageRow } from "../components/AgentTask.js";
import { TextPacer, PACE_FRAME_MS } from "../components/textPacer.js";
import { isShellArtifact } from "../components/toolRegistry.js";
import { describeCurrentStep, formatWorkingLine, openHandOffs } from "../components/workingStep.js";
import { InputArea, inputMaxRows, type InputHistory, type InputMode, type SlashMenuSource } from "../components/InputArea.js";
import { InputRequiredOverlay } from "../components/InputRequiredOverlay.js";
import { SafetyCheckOverlay } from "../components/SafetyCheckOverlay.js";
import { KeyQuestion } from "../components/KeyQuestion.js";
import type { ImageViewer } from "../components/ImageViewer.js";
import { attachmentLine as defaultAttachmentLine, type AttachmentRef } from "../attachments.js";
import type { SafetyCheckPrompt } from "../safetyCheck.js";
import { ConfigOverlay, type BrowserRowState } from "../components/ConfigOverlay.js";
import { WarningMessage, WARNING_BG } from "../components/WarningMessage.js";
import { WatchLine } from "../components/WatchLine.js";
import { HandoffPanel } from "../components/HandoffPanel.js";
import type { HandoffRow } from "../handoffs.js";
import {
  STEERING_FOOTER_HINT,
  WATCH_SWITCH_FOOTER_HINT,
  watchFooterHint,
  type SteerContext,
  type WatchExit,
  type WatchOwner,
  type WatchPhase,
} from "../watchMode.js";
import type { LaunchProfile } from "../launchProfile.js";
import { formatHostPathsLine, type ReportedHostPath } from "../hostPaths.js";
import { estimateItemTokens, formatTokens } from "../tokens.js";
import { DEFAULT_CONFIG, type NexusConfig } from "../config.js";
import { findHarnessLoginFailure, harnessLoginFailureLines } from "../harnessLogin.js";
import { formatQuotaLine, mergeQuotaReport, type QuotaWindow } from "../quotaWindows.js";
import { triggerStripLines } from "../triggers/render.js";
import type { TriggerRecord, TriggerRunBy } from "../triggers/record.js";
import type { HarnessGrants } from "../manifestHarnessGrant.js";

// What the header's scope block should say: a local launch names its computed
// profile, a remote (--url) session makes no scope claim it didn't construct.
//
// `harness` marks an `inference.transport: process` capsule and carries what its
// manifest grants the harness process (`capabilities.harness.paths` and
// `capabilities.network.allow`). The harness runs under the same kernel
// confinement as the tools, so the header names those grants rather than a scope.
//
// `hostPaths` are the host folders murmur's global config lends this launch, as
// `mur run --explain-scope --json` reported them before it: shown, never chosen here.
//
// `unconfined` is a session with no containment at all: `requested` when nexus launched
// it with `--unconfined`, otherwise one mur reports unconfined without that flag (murmur's
// global config, or a reattach to a capsule an earlier window launched with it).
export type ScopeInfo =
  | { kind: "remote" }
  | {
      kind: "local";
      profile: LaunchProfile;
      harness?: HarnessGrants;
      hostPaths?: readonly ReportedHostPath[];
    }
  | { kind: "unconfined"; requested: boolean }
  // `nexus attach`: the capsule was launched elsewhere, under a manifest this window never reads.
  | { kind: "attached" };

// Marks the header as a resumed session (--continue/--resume) rather than a
// fresh one — absent entirely for a fresh launch.
interface ResumeHeaderInfo {
  /** The `ses_…` id of the run being continued — what the user named or picked. */
  sessionId: string;
  messageCount: number;
  /**
   * Whether this window took over a capsule that was still running, rather than
   * starting one that continues the record. Worth saying: the two look alike on
   * screen and differ in whether anything was restarted.
   */
  attached?: boolean;
}

// SessionScreen manages the terminal display in two separate zones:
//
//  SCROLL BUFFER  — warning (if any) + capsule header + settled messages,
//                   written once via tui.commit(). Scrolls naturally.
//  LIVE FRAME     — what render() returns: current task (if any) + input + footer.
//                   Only this small area is managed by the diff renderer.

// One tick drives both animations, at the rate the faster of them needs.
const SPINNER_INTERVAL_MS = 120;

// Exactly #0000FF in the xterm palette, so the colour is the one asked for on
// any terminal rather than only on one that speaks truecolor.
const BLUE = "\x1b[38;5;21m";

// A single character lit a shade above the dim of its neighbours, travelling
// right to left along the verb. Meant to be caught rather than watched: one
// pass takes about a second, and most of the cycle is the pause between passes.
const GLIMMER = "\x1b[0m\x1b[38;5;250m";
const GLIMMER_GAP_TICKS = 16;

// The mark on the working line, cycled slowly. It turns in and back out — holding
// two frames at each extreme, which is why ∞ and θ each appear twice. The capsule
// header shows it still, as HEADER_MARK.
const MARK_FRAMES = ["∞", "ʚ", "ϑ", "θ", "θ", "ϑ", "ʚ", "∞"];
const MARK_MS = 250;
const HEADER_MARK = "θ";

/** What a window watching a team member shows in place of, or alongside, its input. */
interface WatchState {
  phase: WatchPhase;
  member: string;
  requestPending: boolean;
  /** Whether Tab moves the watch to the next member: offered on the line and in the footer while watching. */
  canSwitch?: boolean;
  /** Whose work the watched capsule does; default "team". */
  owner?: WatchOwner;
  /** What Ctrl+C does: back to the team (default), leave nexus, or back to the session. */
  exit?: WatchExit;
  /** What the steer question says the member will see. Absent: its policy is not known. */
  steer?: SteerContext;
}

/** How long a burst of attachment changes waits before the transcript is redrawn. */
const ATTACHMENT_REDRAW_MS = 40;

/** The footer hint for opening the newest image. */
const VIEW_IMAGE_FOOTER_HINT = "[enter] view image";

// Long enough to notice, short enough not to become part of the furniture.
/**
 * One committed thing in the transcript. A message is kept as a model rather
 * than as rendered rows because an agent's working steps fold away a moment
 * after its answer lands and unfold again on a click — which means its rows have
 * to be redrawn in place, and scrollback rows are otherwise immutable. Anything
 * else keeps how to draw itself, because a new terminal width redraws it all.
 */
type TranscriptEntry =
  | { kind: "message"; msg: Message; expandedRuns: Set<number> }
  | { kind: "capsule-header" }
  | { kind: "lines"; render: (width: number) => string[] };

/** The transcript drawn at one width: its rows and where everything landed in them. */
interface TranscriptLayout {
  rows: string[];
  // First row of each entry, parallel to `entries`.
  entryStarts: number[];
  foldRows: Map<number, { entry: number; run: number }>;
  imageRows: Map<number, AttachmentRef>;
}

export class SessionScreen implements Component {
  private liveTask: AgentTask | null = null;
  // Messages already sent to the capsule whose task has not started yet. Shown
  // under the live task so a send made mid-turn is visibly accepted rather than
  // appearing to have been swallowed.
  private queuedSends: string[] = [];
  private queuedKeysHint = true;
  private config: NexusConfig = DEFAULT_CONFIG;
  private entries: TranscriptEntry[] = [];
  // First scrollback row of each entry, parallel to `entries`.
  private entryStarts: number[] = [];
  // Rows committed above the session before its first entry, such as the launch
  // notices, as they were committed. Kept so a redraw can put them back, laid
  // out at the width of the moment.
  private preamble: string[] | null = null;
  // When the running turn began, and everything it has streamed — the working
  // line reports on both.
  private liveTaskStartedAt: number | null = null;
  private liveItems: DisplayItem[] = [];
  /** When each open hand-off of this turn was first seen, by call id, for the seconds it has waited. */
  private handOffOpenedAt = new Map<string, number>();
  private turnActive = false;
  // Scrollback row of each fold line, so a click can find the run it stands for.
  private foldRows = new Map<number, { entry: number; run: number }>();
  // Scrollback row of each image line, so a click can open the image it stands for.
  private imageRows = new Map<number, AttachmentRef>();
  // What an attachment's line says; the App supplies one that knows what was fetched.
  private attachmentLine: (ref: AttachmentRef, width: number) => string = (ref) => defaultAttachmentLine(ref, { state: "unfetched" });
  private attachmentRedrawTimer: ReturnType<typeof setTimeout> | null = null;
  private inputArea = new InputArea();
  private overlay: InputRequiredOverlay | ConfigOverlay | SafetyCheckOverlay | KeyQuestion | null = null;
  // The one-key question in the overlay slot, with the focus and input mode to give back
  // when it is answered. Anything else that takes or clears the slot answers it "no".
  private question: { question: KeyQuestion; focus: Focusable | null; mode: InputMode } | null = null;
  // The full-screen image view, drawn instead of everything else while open.
  private viewer: ImageViewer | null = null;
  // The rows the input area took in the last render; null when the overlay or
  // the watch line was drawn in its place.
  private inputSpan: { start: number; count: number } | null = null;
  private capsule: CapsuleHandle | null = null;

  // Spinner state for the live task
  private tick = 0;
  private spinnerTimer: ReturnType<typeof setInterval> | null = null;
  // Meters streamed text onto the live frame; its own clock repaints while a
  // reveal is in progress, independent of when chunks arrive.
  private pacer = new TextPacer();
  private paceTimer: ReturnType<typeof setInterval> | null = null;

  // Set while this screen shows a team member it only watches. Outside `steering` the
  // watch line takes the input area's place and its focus, so nothing typed is sent.
  private watch: WatchState | null = null;
  private leaveStops = false;
  private ctrlCLeaves = false;
  private watchLine: WatchLine | null = null;
  // The work this session handed on, drawn under the input; empty, it draws nothing.
  private handoffPanel = new HandoffPanel();
  // Set while a hand-off's watch has the screen: the transcript keeps its entries and
  // draws none of them until it is resumed.
  private transcriptSuspended = false;
  // The subscription's rate limit windows as last reported, drawn above the input.
  private quota: QuotaWindow[] = [];
  // The waits this window runs, drawn as a strip above the input while live.
  private triggers: readonly TriggerRecord[] = [];
  private triggerStatus: ReadonlyMap<string, TriggerRunBy> | undefined = undefined;
  // The containment banner's text; see setContainmentBanner.
  private containmentBanner: string | null = null;

  onSend?: (text: string) => void;
  onRespond?: (text: string) => void;
  onValueChange?: (value: string) => void;
  onSteerRequested?: () => void;
  onSteerConfirmed?: () => void;
  onSteerDeclined?: () => void;
  onBack?: () => void;
  onSwitch?: () => void;
  onHandoffOpen?: (rowId: string) => void;
  onHandoffDismiss?: (rowId: string) => void;
  /**
   * Enter on an empty prompt, or Enter while only watching: open the newest image.
   * Returns whether there was one.
   */
  onOpenNewestImage?: () => boolean;

  constructor(
    private tui: TUI,
    private workdir: string,
    private scope: ScopeInfo,
    private resumeInfo?: ResumeHeaderInfo,
    /** How this capsule reaches a model, when that is not implied by the model it names. */
    private authLabel?: string,
  ) {
    this.inputArea.onSubmit      = (v) => this.onSend?.(v);
    this.inputArea.onValueChange = (v) => this.onValueChange?.(v);
    this.inputArea.onClear       = () => this.onValueChange?.("");
    this.inputArea.onDownAtEmpty = () => { this.focusHandoffs(); };
    this.inputArea.onEmptySubmit = () => { this.onOpenNewestImage?.(); };
    this.handoffPanel.onOpen     = (id) => this.onHandoffOpen?.(id);
    this.handoffPanel.onDismiss  = (id) => this.onHandoffDismiss?.(id);
    this.handoffPanel.onLeave    = () => {
      this.returnFocus();
      this.tui.requestRender();
    };

    tui.setFocus(this.inputArea);
    this.inputArea.focused = true;
    this.inputArea.setMode("disabled");
  }

  /**
   * What the session's containment banner says, or `null` for none. Drawn in the live
   * frame on every render, above the input, so it never scrolls away.
   */
  setContainmentBanner(text: string | null): void {
    this.containmentBanner = text;
    this.tui.requestRender();
  }

  /** The waits to draw above the input; only live ones get a row. */
  setTriggers(records: readonly TriggerRecord[], status?: ReadonlyMap<string, TriggerRunBy>): void {
    this.triggers = records;
    this.triggerStatus = status;
    this.tui.requestRender();
  }

  /** Commits rows drawn at the current width, and again at each new width. */
  showLines(render: (width: number) => string[]): void {
    this.commitEntry(render);
  }

  // Commit a prominent warning block (dark red background) to the scroll buffer.
  showWarning(title: string, detail: string): void {
    this.commitEntry((w) => new WarningMessage(title, detail).render(w));
  }

  // Commit a locally-generated line (or lines, one per "\n") to the scroll
  // buffer — dim, indented like a tool bullet. Used by slash commands, which
  // never round-trip through the capsule.
  showSystemMessage(message: string | ((width: number) => string)): void {
    // A function is read again at each redraw, for a message whose words change after it
    // is committed — an image line that goes from fetching to fetched.
    const textOf = typeof message === "function" ? message : () => message;
    this.commitEntry((w) =>
      textOf(Math.max(0, w - 2))
        .split("\n")
        .flatMap((line) => wrapTextWithAnsi(line, Math.max(0, w - 2)))
        .map((line) => `  \x1b[2m${line}\x1b[0m`),
    );
  }

  // Commit a refusal notice (a send that was dropped rather than queued) to the scroll buffer.
  showRefusal(reason: string): void {
    this.commitEntry((w) => wrapTextWithAnsi(reason, w));
  }

  // Commit the list of detached shells / delegated children a cancelled task left
  // still running to the scroll buffer — a persistent fact about the session, not
  // part of the transient live frame.
  showResidue(residue: ResidueItem[]): void {
    const texts = residue.map((item) =>
      item.kind === "detached_shell"
        ? `still running: ${item.binary} — ${item.command}`
        : `still running: ${item.capsule}@v${item.version} (session ${item.childSessionId})`,
    );
    this.commitEntry((w) => texts.flatMap((text) => wrapStyled(text, w, "\x1b[2m", "  ")));
  }

  // Commit a one-time caveat that a cancel could not check for residue at all —
  // distinct from showResidue's confirmed-empty silence, so "nothing found" and
  // "didn't look" are never confused.
  showResidueUnsupported(): void {
    const text = "could not check for detached shells or delegated children — this mur does not report them.";
    this.commitEntry((w) => wrapStyled(text, w, "\x1b[2m", "  "));
  }

  setCapsule(capsule: CapsuleHandle | null): void {
    this.capsule = capsule;
    if (capsule) {
      this.inputArea.setMode("active");
      this.recordEntry({ kind: "capsule-header" });
      if (!this.transcriptSuspended) this.tui.commit(this.renderCapsuleHeaderLines());
    }
  }

  private renderCapsuleHeaderLines(): string[] {
    if (!this.capsule) return [];
    return renderCapsuleHeader(this.capsule, this.workdir, this.scope, this.tui.width, this.resumeInfo, HEADER_MARK, this.authLabel);
  }

  /**
   * Adds an entry, about to be committed at the end of history. The first one
   * takes a copy of whatever was committed above the session before it.
   */
  private recordEntry(entry: TranscriptEntry): void {
    if (this.entries.length === 0 && !this.transcriptSuspended && this.tui.historyLength > 0) {
      this.preamble = this.tui.historyRows(0, this.tui.historyLength);
    }
    this.entries.push(entry);
    this.entryStarts.push(this.tui.historyLength);
  }

  /** Records rows drawn at a given width as a transcript entry and draws them. */
  private commitEntry(render: (width: number) => string[]): void {
    this.recordEntry({ kind: "lines", render });
    if (!this.transcriptSuspended) this.tui.commit(render(this.tui.width));
  }

  /** Rows for one entry, at the current width. */
  private renderEntry(entry: TranscriptEntry): string[] {
    if (entry.kind === "capsule-header") return this.renderCapsuleHeaderLines();
    if (entry.kind === "lines") return entry.render(this.tui.width);
    return this.renderMessage(entry.msg, entry.expandedRuns).lines;
  }

  /** The preamble and every entry, drawn at the current width. */
  private layoutTranscript(): TranscriptLayout {
    const width = this.tui.width;
    const rows = (this.preamble ?? []).flatMap((row) => wrapTextWithAnsi(row, width));
    const entryStarts: number[] = [];
    const foldRows = new Map<number, { entry: number; run: number }>();
    const imageRows = new Map<number, AttachmentRef>();
    for (let i = 0; i < this.entries.length; i++) {
      const entry = this.entries[i];
      entryStarts.push(rows.length);
      let lines: string[];
      if (entry.kind === "message") {
        const drawn = this.renderMessage(entry.msg, entry.expandedRuns);
        for (const { run, offset } of drawn.folds) foldRows.set(rows.length + offset, { entry: i, run });
        for (const { ref, offset } of drawn.images) imageRows.set(rows.length + offset, ref);
        lines = drawn.lines;
      } else {
        lines = this.renderEntry(entry);
      }
      rows.push(...lines);
    }
    return { rows, entryStarts, foldRows, imageRows };
  }

  /**
   * Redraws the whole transcript — the only way a committed entry can change.
   * `mapRow` is handed to replaceHistory: where an old row went, for a redraw
   * that moves rows.
   */
  private rebuildTranscript(mapRow?: (oldRow: number) => number, layout?: TranscriptLayout): void {
    // Another view has the history; resumeTranscript() redraws everything.
    if (this.transcriptSuspended) return;
    const next = layout ?? this.layoutTranscript();
    this.entryStarts = next.entryStarts;
    this.foldRows = next.foldRows;
    this.imageRows = next.imageRows;
    this.tui.replaceHistory(next.rows, mapRow);
  }

  /**
   * Lays the transcript out again at the current width — for a terminal whose
   * width changed. Scrolled back, the entry at the top of the screen stays there;
   * following the live end, the view still does.
   */
  reflow(): void {
    if (this.transcriptSuspended) return;
    if (this.entries.length === 0 && this.preamble === null) return;
    const oldStarts = this.preamble ? [0, ...this.entryStarts] : [...this.entryStarts];
    const oldTotal = this.tui.historyLength;
    const layout = this.layoutTranscript();
    const newStarts = this.preamble ? [0, ...layout.entryStarts] : layout.entryStarts;
    const newTotal = layout.rows.length;
    this.rebuildTranscript(
      (row) => mapRowBetweenLayouts(oldStarts, oldTotal, newStarts, newTotal, row),
      layout,
    );
  }

  /** Notes where each of a message's fold lines landed, relative to `base`. */
  private recordFoldRows(entry: TranscriptEntry & { kind: "message" }, index: number, base: number): void {
    const drawn = this.renderMessage(entry.msg, entry.expandedRuns);
    for (const { run, offset } of drawn.folds) {
      this.foldRows.set(base + offset, { entry: index, run });
    }
    for (const { ref, offset } of drawn.images) this.imageRows.set(base + offset, ref);
  }

  /** The image whose line sits at scrollback row `historyRow`, if that row is one. */
  imageAt(historyRow: number): AttachmentRef | undefined {
    return this.imageRows.get(historyRow);
  }

  /** Sets what an attachment's line says, and redraws what is committed with it. */
  setAttachmentLine(line: (ref: AttachmentRef, width: number) => string): void {
    this.attachmentLine = line;
    this.attachmentsChanged();
  }

  /**
   * An attachment's status changed: committed rows are frozen strings, so the transcript
   * is drawn again — once per burst of changes, and only when it shows an image at all.
   */
  attachmentsChanged(): void {
    this.tui.requestRender();
    if (this.attachmentRedrawTimer) return;
    this.attachmentRedrawTimer = setTimeout(() => {
      this.attachmentRedrawTimer = null;
      if (this.entries.length > 0) this.rebuildTranscript();
    }, ATTACHMENT_REDRAW_MS);
    this.attachmentRedrawTimer.unref?.();
  }

  /** Every image in the session — committed turns, then the running one — oldest first, each once. */
  images(): AttachmentRef[] {
    const seen = new Set<string>();
    const out: AttachmentRef[] = [];
    const take = (items: readonly DisplayItem[]) => {
      for (const item of items) {
        if (item.kind !== "tool") continue;
        for (const ref of item.attachments ?? []) {
          if (seen.has(ref.sha256)) continue;
          seen.add(ref.sha256);
          out.push(ref);
        }
      }
    };
    for (const entry of this.entries) {
      if (entry.kind === "message" && entry.msg.role === "agent") take(entry.msg.items);
    }
    take(this.liveItems);
    return out;
  }

  /**
   * Folds or unfolds the message whose fold line sits at `historyRow`. Returns
   * whether that row was one.
   */
  toggleFoldAt(historyRow: number): boolean {
    const hit = this.foldRows.get(historyRow);
    if (hit === undefined) return false;
    const entry = this.entries[hit.entry];
    if (entry.kind !== "message") return false;
    if (entry.expandedRuns.has(hit.run)) entry.expandedRuns.delete(hit.run);
    else entry.expandedRuns.add(hit.run);
    this.rebuildTranscript();
    return true;
  }

  /**
   * Marks the committed user message `messageId` as refused by the capsule and redraws
   * the transcript, so the mark sits on the message itself. False when there is none.
   */
  markRefused(messageId: string): boolean {
    const entry = this.entries.find(
      (e): e is TranscriptEntry & { kind: "message" } =>
        e.kind === "message" && e.msg.role === "user" && e.msg.id === messageId,
    );
    if (!entry || entry.msg.role !== "user") return false;
    entry.msg.refused = true;
    this.rebuildTranscript();
    return true;
  }

  addSettledMessage(msg: Message): void {
    // Only an agent message settles the live task. A user message can be
    // committed while a task is still running — tearing the frame down there
    // makes the running task re-render from scratch below the new message,
    // which reads as the first task having been resent.
    if (msg.role !== "user") {
      this.stopSpinner();
      this.stopPacing();
    }

    // Folded from the outset. The steps were on screen as they happened, in the
    // live frame; committing them expanded only to fold them a moment later put
    // the whole turn — an end-of-turn diff included — on screen for an instant,
    // which read as a flash rather than as a summary.
    const entry: TranscriptEntry = { kind: "message", msg, expandedRuns: new Set() };
    this.recordEntry(entry);
    if (!this.transcriptSuspended) {
      this.recordFoldRows(entry, this.entries.length - 1, this.tui.historyLength);
      this.tui.commit(this.renderEntry(entry));
    }
    if (msg.role !== "user") this.liveTask = null;
  }

  /**
   * Rows for one message and the offset of each fold line within them, produced
   * in one pass so the recorded positions cannot drift from what was drawn.
   */
  private renderMessage(
    msg: Message,
    expandedRuns: Set<number>,
  ): { lines: string[]; folds: { run: number; offset: number }[]; images: { ref: AttachmentRef; offset: number }[] } {
    const width = this.tui.width;
    if (msg.role === "user") {
      const user = msg.invocation
        ? new UserMessage(msg.invocation.line, { refused: msg.refused, source: msg.invocation.source })
        : new UserMessage(msg.text, { refused: msg.refused });
      return { lines: user.render(width), folds: [], images: [] };
    }

    const lines: string[] = [];
    const folds: { run: number; offset: number }[] = [];
    const images: { ref: AttachmentRef; offset: number }[] = [];
    const attachmentLine = this.attachmentLine;
    // The turn's answer is its last block of text; everything earlier is
    // narration of the work, and only the answer is bulleted.
    const answer = [...msg.items].reverse().find((it) => it.kind === "text");
    const layout = this.config.thinkingLayout;
    const helperRemarks = this.config.helperRemarks;
    const draw = (items: DisplayItem[]) => {
      const laid = new AgentTask(msg.finalState, items, { answerItem: answer, layout, attachmentLine })
        .layoutRows(width);
      for (const { ref, offset } of laid.images) images.push({ ref, offset: lines.length + offset });
      lines.push(...laid.lines);
    };
    const fold = (run: number, summary: string, items: DisplayItem[]) => {
      const open = expandedRuns.has(run);
      folds.push({ run, offset: lines.length });
      lines.push(foldLine(summary, open, width, helperRemarks === "on"));
      // A folded run keeps its images in sight: each is something to open, not a step.
      if (!open) {
        for (const item of items) {
          if (item.kind !== "tool") continue;
          for (const ref of item.attachments ?? []) {
            images.push({ ref, offset: lines.length });
            lines.push(imageRow(attachmentLine(ref, imageRoom(width)), width));
          }
        }
      }
      lines.push("");
      if (open) draw(items);
    };

    if (layout === "linear") {
      for (const segment of segmentItems(msg.items)) {
        if (segment.kind === "narration") draw(segment.items);
        else fold(segment.run, runSummary(segment.items), segment.items);
      }
    } else {
      // Wrapped: the whole turn behind one line, with only the answer outside
      // it. Text that narrates a step is part of the work, not the conclusion,
      // so it folds away with the commands it describes.
      const work = msg.items.filter((it) => it !== answer);
      if (work.length > 0) fold(0, wrappedSummary(msg, work), work);
      if (answer) draw([answer]);
    }

    // A completed task says so by having answered. Only an outcome that is not
    // the expected one earns a line of its own.
    const status = buildStatusLine(
      msg.finalState,
      msg.reason,
      msg.interrupted === true,
      { driverArtifact: this.capsule?.inferenceDriverArtifact, sessionId: this.capsule?.sessionId },
      width,
    );
    lines.push(...status);

    // The streamed `items` already contain the answer text (rendered with the ◉ bullet and
    // thinking split). Only fall back to the authoritative `response` when nothing streamed
    // — otherwise the answer would appear twice.
    const hasStreamedText = msg.items.some((it) => it.kind === "text" && it.content.trim().length > 0);
    if (msg.finalState === "completed" && msg.response && !hasStreamedText) {
      for (const wrapped of wrapTextWithAnsi(msg.response, Math.max(0, width - 4))) {
        lines.push(`    ${wrapped}`);
      }
    }
    lines.push("");
    return { lines, folds, images };
  }

  /**
   * Whether a turn is in flight, which is not the same as having something to
   * show for it: the wait before the first event is the wait most worth
   * reporting, and there is no live task during it.
   */
  setTurnActive(active: boolean): void {
    if (active === this.turnActive) return;
    this.turnActive = active;
    if (active) {
      this.liveTaskStartedAt ??= Date.now();
      this.startSpinner();
    } else {
      this.liveTaskStartedAt = null;
      this.liveItems = [];
      this.handOffOpenedAt.clear();
      this.stopPacing();
    }
    this.tui.requestRender();
  }

  setLiveTask(_taskId: string, status: "working", items: DisplayItem[]): void {
    this.liveItems = items;
    for (const { callId } of openHandOffs(items)) {
      if (!this.handOffOpenedAt.has(callId)) this.handOffOpenedAt.set(callId, Date.now());
    }
    this.pacer.update(items, Date.now());
    this.startPacing();
    if (!this.liveTask) {
      this.liveTask = new AgentTask("working", items, { layout: this.config.thinkingLayout, attachmentLine: (ref, room) => this.attachmentLine(ref, room) });
      this.liveTaskStartedAt ??= Date.now();
      this.startSpinner();
    } else {
      this.liveTask.updateStatus(status);
      this.liveTask.updateItems(items);
    }
  }

  /** Applies a config change, redrawing the transcript it governs. */
  setConfig(config: NexusConfig): void {
    const wasLayout = this.config.thinkingLayout;
    const wasRemarks = this.config.helperRemarks;
    this.config = config;
    if (config.thinkingLayout !== wasLayout || config.helperRemarks !== wasRemarks) {
      // With nothing of its own committed yet there is nothing to redraw, and a
      // redraw would drop the rows committed above the session before it opened,
      // such as the launch notices.
      if (this.entries.length > 0) this.rebuildTranscript();
      // The running task's view is built once and updated in place; drop it so
      // the next event rebuilds it under the layout now in force. The clock and
      // the count belong to the turn, not the view, so they carry over.
      this.liveTask = null;
      this.stopPacing();
    }
    this.tui.requestRender();
  }

  /** `keysHint` false leaves out the queue's keys, for a window where they do nothing. */
  setQueuedSends(texts: string[], keysHint = true): void {
    this.queuedSends = texts;
    this.queuedKeysHint = keysHint;
  }

  clearLiveTask(): void {
    this.stopSpinner();
    this.stopPacing();
    this.liveTask = null;
    this.liveTaskStartedAt = null;
    this.liveItems = [];
    this.handOffOpenedAt.clear();
  }

  /**
   * Asks a one-key question in the input's place: `y` is yes, any other key no. The
   * focus and the input's mode come back as they were, and then `onAnswer` is told.
   * A question already open is answered no first; while a panel holds the slot, this
   * one is answered no at once.
   */
  askKey(question: string, onAnswer: (yes: boolean) => void): void {
    this.yieldQuestion();
    if (this.overlay) {
      onAnswer(false);
      return;
    }
    const keyQuestion = new KeyQuestion(question);
    const open = { question: keyQuestion, focus: this.tui.focus, mode: this.inputArea.getMode() };
    keyQuestion.onAnswer = (yes) => {
      if (this.question === open) this.closeQuestion(open);
      this.tui.requestRender();
      onAnswer(yes);
    };
    this.question = open;
    this.overlay = keyQuestion;
    this.focus(keyQuestion);
    this.inputArea.setMode("working");
    this.tui.requestRender();
  }

  /** Takes the open question down, giving back its focus and the input's mode. */
  private closeQuestion(open: { question: KeyQuestion; focus: Focusable | null; mode: InputMode }): void {
    this.question = null;
    if (this.overlay === open.question) this.overlay = null;
    this.inputArea.setMode(open.mode);
    this.focus(open.focus);
  }

  /** Something else takes or clears the slot: the open question, if any, is answered no. */
  private yieldQuestion(): void {
    const open = this.question;
    if (!open) return;
    this.closeQuestion(open);
    open.question.answer(false);
  }

  showInputRequired(prompt: string): void {
    this.yieldQuestion();
    this.stopSpinner();
    const overlay = new InputRequiredOverlay(prompt);
    overlay.onSubmit = (v) => this.onRespond?.(v);
    this.overlay = overlay;
    this.focus(overlay);
    overlay.focused = true;
    this.inputArea.setMode("working");
  }

  /**
   * Opens the safety check panel over the input area: `y` and `n` answer through
   * `onRespond`, as a typed answer would, and `v` calls `onView`. `screenshot` is read at
   * every render, so its line follows the fetch. Taken down by {@link hideInputRequired}.
   */
  showSafetyCheck(check: SafetyCheckPrompt, screenshot: (width?: number) => string | null, onView?: () => void): void {
    this.yieldQuestion();
    this.stopSpinner();
    const overlay = new SafetyCheckOverlay(check, screenshot);
    overlay.onAnswer = (reply) => this.onRespond?.(reply);
    overlay.onView = () => onView?.();
    this.overlay = overlay;
    this.focus(overlay);
    overlay.focused = true;
    this.inputArea.setMode("working");
    this.tui.requestRender();
  }

  /** Whether the safety check panel is open. */
  get safetyCheckShown(): boolean {
    return this.overlay instanceof SafetyCheckOverlay;
  }

  /** Puts `viewer` over the whole session, with the keys, until it closes. */
  showImageViewer(viewer: ImageViewer): void {
    this.viewer?.close();
    this.viewer = viewer;
    const onClose = viewer.onClose;
    viewer.onClose = () => {
      onClose?.();
      if (this.viewer !== viewer) return;
      this.viewer = null;
      this.returnFocus();
      this.tui.requestRender();
    };
    this.focus(viewer);
    this.tui.requestRender();
  }

  /** Closes the image view, if one is open. */
  closeImageViewer(): void {
    this.viewer?.close();
  }

  /** Whether the image view, or a panel that takes every key, has the screen. */
  get modalOpen(): boolean {
    return this.viewer !== null || this.safetyCheckShown;
  }

  /** Opens the `/config` panel over the input area. */
  showConfigOverlay(
    config: NexusConfig,
    onChange: (next: NexusConfig) => void,
    browser?: { state: BrowserRowState; onAdd: (overlay: ConfigOverlay) => void },
    unconfined = false,
  ): void {
    this.yieldQuestion();
    const overlay = new ConfigOverlay(config, { ...(browser ? { browser: browser.state } : {}), unconfined });
    overlay.onChange = onChange;
    if (browser) overlay.onAddBrowser = () => browser.onAdd(overlay);
    overlay.onClose = () => {
      this.overlay = null;
      this.focus(this.inputArea);
      this.inputArea.focused = true;
      this.inputArea.setMode("active");
      this.tui.requestRender();
    };
    this.overlay = overlay;
    this.focus(overlay);
    this.inputArea.setMode("working");
    this.tui.requestRender();
  }

  hideInputRequired(): void {
    this.yieldQuestion();
    // A screenshot opened from the safety panel goes with the panel.
    if (this.overlay instanceof SafetyCheckOverlay) this.closeImageViewer();
    this.overlay = null;
    if (this.watchOnly()) {
      this.focus(this.watchLine);
      return;
    }
    this.focus(this.inputArea);
    this.inputArea.focused = true;
  }

  setInputMode(mode: "active" | "working" | "disabled"): void {
    // Watch-only: the input stays disabled and unfocused, whatever is asked of it.
    if (this.watchOnly()) return;
    // A question gives the input this mode back when it is answered.
    if (this.question) this.question.mode = mode;
    if (!this.overlay) {
      this.inputArea.setMode(mode);
      // A chosen hand-off keeps the focus until the panel gives it back.
      if (mode === "active" && !this.handoffPanel.focused) this.focus(this.inputArea);
    }
  }

  /**
   * Shows a team member this window only watches, or (null) a session like any other.
   * In `watching` and `confirm` the watch line replaces the input area and has the
   * focus; in `steering` the input area is active and focused, as in any session.
   */
  setWatch(state: WatchState | null): void {
    this.watch = state === null ? null : { ...state };
    if (state === null) {
      this.watchLine = null;
      if (!this.overlay) {
        this.focus(this.inputArea);
        this.inputArea.focused = true;
        this.inputArea.setMode(this.capsule ? "active" : "disabled");
      }
      this.tui.requestRender();
      return;
    }
    if (!this.watchLine) {
      const line = new WatchLine(state.member);
      line.onSteerRequested = () => this.onSteerRequested?.();
      line.onSteerConfirmed = () => this.onSteerConfirmed?.();
      line.onSteerDeclined = () => this.onSteerDeclined?.();
      line.onBack = () => this.onBack?.();
      line.onSwitch = () => this.onSwitch?.();
      line.onDown = () => { this.focusHandoffs(); };
      line.onEnter = () => { this.onOpenNewestImage?.(); };
      this.watchLine = line;
    }
    this.watchLine.setMember(state.member);
    this.watchLine.setPhase(state.phase);
    this.watchLine.setRequestPending(state.requestPending);
    this.watchLine.setCanSwitch(state.canSwitch === true);
    this.watchLine.setExit(state.exit ?? "team", state.owner ?? "team");
    this.watchLine.setSteer(state.steer);
    if (state.phase === "steering") {
      if (!this.overlay) {
        this.focus(this.inputArea);
        this.inputArea.focused = true;
        this.inputArea.setMode("active");
      }
    } else {
      this.inputArea.setMode("disabled");
      // A redraw of the watching line leaves a chosen hand-off chosen.
      const keepPanel = this.handoffPanel.focused && state.phase === "watching";
      if (!this.overlay && !keepPanel && !this.viewer) this.focus(this.watchLine);
    }
    this.tui.requestRender();
  }

  /** Whether leaving with `q` stops the capsule rather than leaving it serving: the footer names it so. */
  setLeaveStops(stops: boolean): void {
    this.leaveStops = stops;
    this.tui.requestRender();
  }

  /**
   * Whether Ctrl+C only leaves the capsule rather than stopping it — a capsule reached
   * by address, which this window leaves running: the footer names it so.
   */
  setCtrlCLeaves(leaves: boolean): void {
    this.ctrlCLeaves = leaves;
    this.tui.requestRender();
  }

  /** Moves the TUI's focus, unless a hand-off's watch has the screen and its keys. */
  private focus(component: Focusable | null): void {
    if (this.transcriptSuspended) return;
    this.tui.setFocus(component);
  }

  /** The work this session handed on, in tree order; none hides the panel. */
  setHandoffs(rows: readonly HandoffRow[], now: number): void {
    this.handoffPanel.setRows(rows, now);
    if (rows.length === 0 && this.handoffPanel.focused) this.returnFocus();
    this.tui.requestRender();
  }

  /**
   * Gives the hand-off panel the focus, on its first row. False, and nothing changes,
   * when nothing has been handed on.
   */
  focusHandoffs(): boolean {
    if (this.handoffPanel.rowCount === 0) return false;
    this.handoffPanel.selectFirst();
    this.focus(this.handoffPanel);
    this.tui.requestRender();
    return true;
  }

  /** The focus back where keys go when no hand-off is chosen: the overlay, the watch line, or the input. */
  returnFocus(): void {
    if (this.viewer) {
      this.focus(this.viewer);
    } else if (this.overlay) {
      this.focus(this.overlay);
    } else if (this.watchOnly() && this.watchLine) {
      this.focus(this.watchLine);
    } else {
      this.focus(this.inputArea);
      this.inputArea.focused = true;
    }
  }

  /**
   * From now on the transcript keeps what is committed without drawing it: another view
   * has the history. {@link resumeTranscript} draws it all again.
   */
  suspendTranscript(): void {
    this.transcriptSuspended = true;
  }

  /** Draws the whole transcript again, everything committed while suspended included. */
  resumeTranscript(): void {
    this.transcriptSuspended = false;
    this.rebuildTranscript();
  }

  /**
   * Whether a `q` pressed now belongs to the prompt and may leave: no overlay is
   * open, this is not a watch-only window, the input area has the focus, and it
   * is not disabled. While a turn runs the input is focused in `working` mode, so
   * this holds then too. Whether the prompt is empty is the caller's to check.
   */
  promptTakesQuit(): boolean {
    return (
      this.overlay === null &&
      !this.watchOnly() &&
      this.tui.focus === this.inputArea &&
      this.inputArea.getMode() !== "disabled"
    );
  }

  /** Watching or asking whether to steer: nothing typed may reach the input area. */
  private watchOnly(): boolean {
    return this.watch !== null && this.watch.phase !== "steering";
  }

  /** Stops every repaint timer this screen runs, for a screen leaving the TUI for good. */
  stopTimers(): void {
    this.stopSpinner();
    this.stopPacingTimer();
    if (this.attachmentRedrawTimer) {
      clearTimeout(this.attachmentRedrawTimer);
      this.attachmentRedrawTimer = null;
    }
  }

  /** Where the input's `/` list gets its entries; null turns the list off. */
  setSlashSource(source: SlashMenuSource | null): void {
    this.inputArea.setSlashSource(source);
  }

  /** Where the input saves what is sent and Up finds earlier prompts; null keeps none. */
  setPromptHistory(history: InputHistory | null): void {
    this.inputArea.setHistory(history);
  }

  get currentInputValue(): string {
    return this.inputArea.value;
  }

  /** Merges a harness report of rate limit windows into those shown; does not request a render. */
  applyQuotaReport(report: readonly QuotaWindow[]): void {
    this.quota = mergeQuotaReport(this.quota, report);
  }

  // render() only produces the LIVE FRAME — never history.
  render(width: number): string[] {
    // The image view has the whole screen; nothing of the session is drawn under it.
    if (this.viewer) {
      this.inputSpan = null;
      return this.viewer.render(width);
    }
    const lines: string[] = [];

    if (this.containmentBanner !== null) lines.push(...renderContainmentBanner(this.containmentBanner, width));
    if (this.liveTask) {
      this.liveTask.setTick(this.tick);
      this.liveTask.updateItems(this.pacer.view(this.liveItems, Date.now()));
      lines.push(...this.liveTask.render(width));
    }
    if (this.turnActive || this.liveTask) {
      lines.push(this.workingLine(width));
      lines.push("");
    }

    for (const text of this.queuedSends) {
      const label = "  queued  ";
      lines.push(`\x1b[2m${label}${truncateToWidth(text.replace(/\s+/g, " "), Math.max(0, width - label.length))}\x1b[0m`);
    }
    if (this.queuedSends.length > 0) {
      if (this.queuedKeysHint) {
        lines.push(`\x1b[2m${truncateToWidth("  Ctrl+C discards the queue · Ctrl+S sends the next message now", width)}\x1b[0m`);
      }
      lines.push("");
    }

    const quotaLine = formatQuotaLine(this.quota, Date.now(), width);
    if (quotaLine !== null) lines.push(quotaLine);
    const running = this.handoffPanel.runningCounts();
    const parts: string[] = [];
    if (running.tasks > 0) parts.push(`${running.tasks} background ${running.tasks === 1 ? "task" : "tasks"} running`);
    if (running.capsules > 0) parts.push(`${running.capsules} background ${running.capsules === 1 ? "capsule" : "capsules"} running`);
    if (parts.length > 0) lines.push(`\x1b[2m${truncateToWidth("  " + parts.join(" · "), width)}\x1b[0m`);
    for (const line of triggerStripLines(this.triggers, Date.now(), width, this.triggerStatus)) lines.push(line);

    this.inputSpan = null;
    if (this.overlay) {
      for (const line of this.overlay.render(width, inputMaxRows(this.tui.height))) lines.push(line);
    } else if (this.watchOnly() && this.watchLine) {
      for (const line of this.watchLine.render(width)) lines.push(line);
    } else {
      // Always one empty row between whatever precedes the input and the input itself.
      if (lines.length === 0 || lines[lines.length - 1] !== "") lines.push("");
      const rows = this.inputArea.render(width, inputMaxRows(this.tui.height));
      this.inputSpan = { start: lines.length, count: rows.length };
      for (const line of rows) lines.push(line);
    }
    for (const line of this.handoffPanel.render(width)) lines.push(line);

    lines.push("\x1b[2m" + "─".repeat(width) + "\x1b[0m");
    lines.push(this.renderFooter(width));
    return lines;
  }

  /**
   * A click on a row of the last render. Only the input area takes one, and a
   * click that moves its cursor also gives it the keyboard back.
   */
  handleClick(x: number, row: number): boolean {
    const span = this.inputSpan;
    if (!span || row < span.start || row >= span.start + span.count) return false;
    if (!this.inputArea.handleClick(x, row - span.start)) return false;
    if (this.tui.focus !== this.inputArea) {
      this.tui.setFocus(this.inputArea);
      this.inputArea.focused = true;
    }
    return true;
  }

  /**
   * The turn's own line: the step in progress, how long the turn has been going,
   * and how much has come back.
   *
   * The mark is the capsule's, in blue rather than green — the same turning
   * shape says the same thing about a turn that it says about the session. The
   * count is an estimate; see tokens.ts for why it is not a tokenizer.
   */
  private workingLine(width: number): string {
    const frame = Math.floor((this.tick * SPINNER_INTERVAL_MS) / MARK_MS);
    const mark = MARK_FRAMES[frame % MARK_FRAMES.length];
    const seconds = this.liveTaskStartedAt === null
      ? 0
      : Math.floor((Date.now() - this.liveTaskStartedAt) / 1000);
    const tokens = estimateItemTokens(this.liveItems);
    const phrase = describeCurrentStep(this.liveItems, {
      workdir: this.workdir,
      now: Date.now(),
      openedAt: this.handOffOpenedAt,
    });
    // Nothing has come back yet, so there is nothing to count.
    const tail = tokens === 0 ? `(${seconds}s)` : `(${seconds}s · ${formatTokens(tokens)})`;
    return formatWorkingLine(`${BLUE}${mark}`, phrase, tail, width, (p) => glimmer(p, this.tick));
  }

  private startSpinner(): void {
    if (this.spinnerTimer) return;
    this.tick = 0;
    this.spinnerTimer = setInterval(() => {
      // Free-running. Each animation takes its own modulo, so they cannot fall
      // out of phase with one another the way a shared wrap made possible.
      this.tick += 1;
      this.tui.requestRender();
    }, SPINNER_INTERVAL_MS);
    // A repaint timer should never be the reason the process stays alive.
    this.spinnerTimer.unref?.();
  }

  private startPacing(): void {
    if (this.paceTimer || !this.pacer.pending()) return;
    this.paceTimer = setInterval(() => {
      if (!this.pacer.pending()) {
        this.stopPacingTimer();
        return;
      }
      this.tui.requestRender();
    }, PACE_FRAME_MS);
    this.paceTimer.unref?.();
  }

  private stopPacingTimer(): void {
    if (this.paceTimer) {
      clearInterval(this.paceTimer);
      this.paceTimer = null;
    }
  }

  private stopPacing(): void {
    this.stopPacingTimer();
    this.pacer.reset();
  }

  private stopSpinner(): void {
    if (this.spinnerTimer) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = null;
    }
  }

  private renderFooter(width: number): string {
    // Built from pieces that drop in a fixed order when the line will not fit,
    // lowest rank first: decoration goes before information, and reference
    // details before the keys that say how to get out. Dropping the capsule's
    // identity while keeping the word "murmur" had it backwards.
    //   murmur    coding-agent@v1.0.0  pid:4821  session:abc123    [wheel/PgUp/PgDn] scroll  [q] detach  [ctrl-c] stop
    const LABEL = 1;
    const pieces: { text: string; group: "identity" | "hints"; rank: number }[] = [];
    if (this.capsule) {
      const { name, version, sessionId, pid } = this.capsule;
      pieces.push({ text: `${name}@v${version}`, group: "identity", rank: 6 });
      pieces.push({ text: pid != null ? `pid:${pid}` : "remote", group: "identity", rank: 4 });
      pieces.push({ text: `session:${sessionId.slice(0, 8)}`, group: "identity", rank: 3 });
    }
    pieces.push({ text: "[wheel/PgUp/PgDn] scroll", group: "hints", rank: 2 });
    // The first to go when the line is short: a convenience, not a way out.
    const enterOpens = this.watchOnly() || (this.overlay === null && this.inputArea.value === "");
    if (enterOpens && this.images().length > 0) pieces.push({ text: VIEW_IMAGE_FOOTER_HINT, group: "hints", rank: 0 });
    if (this.watch) {
      // A watched member is its team's (or its card's): no key here detaches or stops
      // it, so neither is offered. Ctrl-C only goes back to the team, or leaves.
      if (this.watch.phase === "steering") pieces.push({ text: STEERING_FOOTER_HINT, group: "hints", rank: 6 });
      if (this.watch.phase === "watching" && this.watch.canSwitch) {
        pieces.push({ text: WATCH_SWITCH_FOOTER_HINT, group: "hints", rank: 6 });
      }
      pieces.push({ text: watchFooterHint(this.watch.exit), group: "hints", rank: 7 });
    } else {
      // Named for what each one does to the capsule, since that is now the whole
      // difference between them: q leaves it serving, Ctrl-C ends it. In a chat that
      // stops its capsule on every way out, q only leaves.
      pieces.push({ text: this.leaveStops ? "[q] leave" : "[q] detach", group: "hints", rank: 5 });
      pieces.push({ text: this.ctrlCLeaves ? "[ctrl-c] leave" : "[ctrl-c] stop", group: "hints", rank: 7 });
    }

    const leftPlain = this.capsule ? "murmur" : "murmur  initializing…";
    const ranks = [LABEL, ...pieces.map((p) => p.rank)].sort((a, b) => a - b);

    const assemble = (floor: number) => {
      const kept = pieces.filter((p) => p.rank >= floor);
      const groups = (["identity", "hints"] as const)
        .map((g) => kept.filter((p) => p.group === g).map((p) => p.text).join("  "))
        .filter((text) => text !== "");
      const right = groups.join("    ");
      const label = LABEL >= floor ? leftPlain : "";
      const gap = label !== "" && right !== "" ? 4 : 0;
      return { right, label, total: visibleWidth(label) + gap + visibleWidth(right) };
    };

    let chosen = assemble(ranks[0]);
    for (const floor of ranks) {
      chosen = assemble(floor);
      if (chosen.total <= width) break;
    }

    const right = truncateToWidth(chosen.right, width);
    const rightCols = visibleWidth(right);
    const styledRight = right === "" ? "" : `\x1b[2m${right}\x1b[0m`;
    if (chosen.label === "") return padToWidth("", width - rightCols) + styledRight;
    const styledLabel = this.capsule ? `\x1b[1m${chosen.label}\x1b[0m` : `\x1b[2m${chosen.label}\x1b[0m`;
    return padToWidth(truncateToWidth(styledLabel, width - rightCols), width - rightCols) + styledRight;
  }
}

// ── Status line ───────────────────────────────────────────────────────────────

// A harness with no login fails its turn with a hint to run a command of its
// own UI, which nexus does not have. That failure gets nexus's own wording, with
// the harness's text kept dimmed underneath for reporting. Every other failure
// keeps its single line.
// The containment banner's rows: the text wrapped to `width` on the warning palette,
// ⚠ at column 2 and the text at column 4, as a WarningMessage title is drawn.
function renderContainmentBanner(text: string, width: number): string[] {
  const BRIGHT = "\x1b[97m";
  const ENDFG = "\x1b[39m";
  const RESET = "\x1b[0m";
  // The UNCONFINED notice is one row; the launch-problem notices carry detail and wrap.
  const rows = text.startsWith("UNCONFINED") ? [truncateToWidth(text, Math.max(1, width - 4))] : wrapTextWithAnsi(text, Math.max(1, width - 4));
  return rows.map((line, i) =>
    WARNING_BG + padToWidth(i === 0 ? `  ${BRIGHT}⚠${ENDFG} ${BRIGHT}${line}${ENDFG}` : `    ${BRIGHT}${line}${ENDFG}`, width) + RESET,
  );
}

function buildStatusLine(
  finalState: "completed" | "failed" | "cancelled",
  reason: string | undefined,
  interrupted: boolean,
  harness: { driverArtifact?: string; sessionId?: string },
  width: number,
): string[] {
  if (interrupted) {
    // A turn nexus stopped following, not one the capsule reported failing: wrapped
    // like `failed:` below, under its own marker.
    const text = reason ? `interrupted: ${reason}` : "interrupted";
    return wrapTextWithAnsi(text, Math.max(1, width - 4)).map((row, i) =>
      i === 0 ? `  \x1b[33m◌\x1b[0m ${row}` : `    ${row}`,
    );
  }
  if (finalState === "completed") {
    return [];
  }
  if (finalState === "cancelled") {
    return [`  \x1b[33m◉\x1b[0m cancelled`];
  }
  const loginFailure = reason ? findHarnessLoginFailure(reason, harness.driverArtifact) : undefined;
  if (reason && loginFailure) {
    const { headline, guidance } = harnessLoginFailureLines(loginFailure, harness.sessionId);
    const wrapWidth = Math.max(0, width - 4);
    const lines = wrapTextWithAnsi(`failed: ${headline}`, Math.max(1, wrapWidth)).map((row, i) =>
      i === 0 ? `  \x1b[31m●\x1b[0m ${row}` : `    ${row}`,
    );
    for (const text of guidance) {
      for (const wrapped of wrapTextWithAnsi(text, wrapWidth)) lines.push(`    ${wrapped}`);
    }
    for (const wrapped of wrapTextWithAnsi(`raw error: ${reason}`, wrapWidth)) {
      lines.push(`    \x1b[2m${wrapped}\x1b[0m`);
    }
    return lines;
  }
  if (!reason) return [`  \x1b[31m●\x1b[0m failed`];
  // Wrapped like the harness-login lines above: `failed: ` opens the first
  // row after the marker, and the rest continues indented under it.
  return wrapTextWithAnsi(`failed: ${reason}`, Math.max(1, width - 4)).map((row, i) =>
    i === 0 ? `  \x1b[31m●\x1b[0m ${row}` : `    ${row}`,
  );
}

// ── Capsule info box ──────────────────────────────────────────────────────────
//
//   ╭──────────────────────────────────────────────────╮
//   │  › name@v1.0.0                                   │   blue ›, normal name@version
//   │  murmur/driver-openai  ·  gpt-5.4-mini           │   dim, if available
//   │  /path/to/workdir                                │   dim, working directory
//   ╰──────────────────────────────────────────────────╯
//
// Builds the header's scope lines from a ScopeInfo:
//  - remote: a single line stating the scope is not applicable to this session
//    (there is no local profile backing one).
//  - local, sealed: a single line stating no network / no exec.
//  - local, not sealed: two lines — the exact paths in scope, then whether this
//    host can enforce that scope at the kernel level (never phrased as if
//    enforcement is active when it is not).
//  - local, process transport: a further line names what the manifest grants the
//    harness, and says so when the host cannot enforce it.
//  - attached: a single line saying the scope was set at launch.
//  - unconfined: a single line saying there is no scope, and whether nexus asked
//    for that or mur reports it.
export function buildScopeLines(scope: ScopeInfo): string[] {
  if (scope.kind === "remote") {
    return ["remote session — filesystem scope not applicable"];
  }
  if (scope.kind === "unconfined") {
    return scope.requested
      ? ["scope: none — launched with --unconfined: no filesystem scope"]
      : ["scope: none — mur reports this session unconfined"];
  }
  if (scope.kind === "attached") {
    return ["scope: set when the capsule was launched"];
  }
  const { profile } = scope;
  const hostPathsLine = formatHostPathsLine(scope.hostPaths ?? []);
  if (profile.sealed) {
    return hostPathsLine === undefined ? ["sealed: no network, no exec"] : ["sealed: no network, no exec", hostPathsLine];
  }
  const lines = [
    `scope: ${profile.filesystemAllow.join(", ")}`,
    profile.kernelEnforced
      ? `enforcement: ${profile.enforcementNote}`
      : `enforcement: not active — ${profile.enforcementNote}`,
  ];
  if (scope.harness) {
    const granted = [...scope.harness.paths, ...scope.harness.hosts].join(", ") || "no host paths or hosts";
    lines.push(
      profile.kernelEnforced
        ? `harness: confined by the manifest — ${granted}`
        : `harness: grants declared, not kernel-enforced — ${granted}`,
    );
  }
  if (hostPathsLine !== undefined) lines.push(hostPathsLine);
  return lines;
}

export function renderCapsuleHeader(
  capsule: CapsuleHandle,
  workdir: string,
  scope: ScopeInfo,
  termWidth: number,
  resumeInfo?: ResumeHeaderInfo,
  mark: string = MARK_FRAMES[0],
  authLabel?: string,
): string[] {
  const GREEN  = "\x1b[32m";
  const AMBER  = "\x1b[38;5;214m";
  const RESET  = "\x1b[0m";

  // "∞ name@vX.Y.Z" — the mark, then name@version. Every frame of the mark is
  // one column wide, so the box does not breathe with it.
  const nameVersion = `${capsule.name}@v${capsule.version}`;
  const line1Plain  = `${mark} ${nameVersion}`;
  const line1       = `${GREEN}${mark}${RESET} ${nameVersion}`;

  // Optional inference info: driver · model · effort · thinking · how it is paid
  // for, effort and thinking only when the manifest sets them. A capsule that
  // names no model picks one through the harness it drives, so the label is the
  // only thing on this line that says which way the session reaches a model.
  const infoParts: string[] = [];
  if (capsule.inferenceDriverArtifact) infoParts.push(capsule.inferenceDriverArtifact);
  if (capsule.inferenceModel) infoParts.push(capsule.inferenceModel);
  if (capsule.inferenceEffort) infoParts.push(`effort ${capsule.inferenceEffort}`);
  if (capsule.inferenceThinking) infoParts.push(`thinking ${capsule.inferenceThinking}`);
  if (authLabel) infoParts.push(authLabel);
  const line2 = infoParts.length > 0 ? infoParts.join("  ·  ") : undefined;

  // Working directory, always shown.
  const line3 = workdir;

  // Scope/enforcement lines — dim, one per entry from buildScopeLines.
  const scopeLines = buildScopeLines(scope);

  // Resumed-session marker — absent entirely for a fresh launch, so the
  // fresh-session header stays byte-identical to before this line existed.
  const resumeLine = resumeInfo
    ? `↺ ${resumeInfo.attached ? "attached to" : "resumed"} session ${resumeInfo.sessionId} · ${resumeInfo.messageCount} messages`
    : undefined;

  // Box sizing: fit content + 4 inner padding (2 each side), cap at terminal width.
  const contentW = Math.max(
    visibleWidth(line1Plain),
    line2 ? visibleWidth(line2) : 0,
    visibleWidth(line3),
    resumeLine ? visibleWidth(resumeLine) : 0,
    ...scopeLines.map(visibleWidth),
  );
  const innerW = Math.min(contentW + 4, termWidth - 2);
  // A line longer than the box wraps onto rows of its own inside it. Every
  // frame of the mark is one column wide, so the row count holds as it turns.
  const textW = Math.max(1, innerW - 2);

  const rows: string[] = ["", `╭${"─".repeat(innerW)}╮`];
  const boxed = (lines: string[]): void => {
    for (const row of lines) {
      rows.push(`│  ${row}${" ".repeat(Math.max(0, innerW - 2 - visibleWidth(row)))}│`);
    }
  };

  boxed(wrapTextWithAnsi(line1, textW));
  if (line2) boxed(wrapStyled(line2, textW, "\x1b[2m"));
  boxed(wrapStyled(line3, textW, "\x1b[2m"));
  for (const line of scopeLines) boxed(wrapStyled(line, textW, "\x1b[2m"));
  if (resumeLine) boxed(wrapStyled(resumeLine, textW, AMBER));

  rows.push(`╰${"─".repeat(innerW)}╯`, "");
  return rows;
}

/**
 * `text` with one character lit, moving right to left, against the dim the
 * caller has already opened. Between passes nothing is lit, which is most of the
 * time — the point is that the line looks alive without asking to be read.
 */
export function glimmer(text: string, tick: number): string {
  const chars = [...text];
  const lit = chars.length - 1 - (tick % (chars.length + GLIMMER_GAP_TICKS));
  if (lit < 0) return text;
  return chars
    .map((ch, i) => (i === lit ? `${GLIMMER}${ch}\x1b[0m\x1b[2m` : ch))
    .join("");
}

// ── Folding each run of steps ─────────────────────────────────────────────────
//
// A turn interleaves what the model says with what it does: a line naming the
// step, the commands that carry it out, the next line, the next commands. The
// saying is the account of the turn and stays; each run of doing folds in place
// into one line that says what it was, so the shape of the turn survives while
// its mechanics stay out of the way.

type Segment =
  | { kind: "narration"; items: DisplayItem[] }
  | { kind: "steps"; items: DisplayItem[]; run: number };

/** Splits a message's items into runs of steps and the narration between them. */
function segmentItems(items: DisplayItem[]): Segment[] {
  const segments: Segment[] = [];
  let run = 0;
  for (const item of items) {
    const isStep = item.kind === "tool" || item.kind === "pending";
    const last = segments[segments.length - 1];
    if (last && (last.kind === "steps") === isStep) {
      last.items.push(item);
      continue;
    }
    segments.push(isStep ? { kind: "steps", items: [item], run: run++ } : { kind: "narration", items: [item] });
  }
  return segments;
}

/** What a run of steps was, said in the terms of what it actually ran. */
export function runSummary(items: DisplayItem[]): string {
  const shell = items.filter(
    (it) => it.kind === "tool" && isShellArtifact(it.source, it.summary),
  ).length;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (shell === items.length) return `Ran ${plural(shell, "shell command")}`;
  if (shell === 0) return `Ran ${plural(items.length, "tool call")}`;
  return `Ran ${plural(shell, "shell command")} and ${plural(items.length - shell, "tool call")}`;
}

/** The wrapped layout's one line for a whole turn's work. */
function wrappedSummary(msg: Message, work: DisplayItem[]): string {
  if (msg.role !== "agent" || msg.durationMs == null) {
    return runSummary(work.filter((it) => it.kind === "tool"));
  }
  const seconds = Math.max(1, Math.round(msg.durationMs / 1000));
  return `Worked for ${seconds} second${seconds === 1 ? "" : "s"}`;
}

// Names the setting that decides how much of a turn is folded, rather than
// restating that the line can be clicked — the +/- already says that, and which
// layout is in force is the thing a reader is more likely to want changed.
const FOLD_HINT = "[Thinking layout ➜ /config]";

/** The clickable line that stands in for a folded run. */
function foldLine(summary: string, open: boolean, width: number, helperRemarks: boolean): string {
  const marker = open ? "-" : "+";
  const label = helperRemarks ? `${summary}  ${FOLD_HINT}` : summary;
  return `  \x1b[2m${marker} ${truncateToWidth(label, Math.max(0, width - 4))}\x1b[0m`;
}
