import { writeSync } from "node:fs";
import { KeyDecoder, type KeyEvent } from "./keys.js";
import type { TerminalReply } from "./terminalReplies.js";
import { debugLogPath, debugSinks, formatHeldLine, formatReadLine, formatTimeoutLine } from "./debugLog.js";

export type InputHandler = (event: KeyEvent) => { consume: boolean } | void;

/** Told of every reply the terminal sends to a query; see terminalReplies.ts. */
export type ReplyListener = (reply: TerminalReply) => void;

const ENTER_ALT_SCREEN = "\x1b[?1049h";
const EXIT_ALT_SCREEN = "\x1b[?1049l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
// Button-event tracking (1002) + SGR encoding (1006) — not 1007 (alternate-scroll
// mode), which makes the terminal emit indistinguishable arrow-key sequences for
// wheel ticks instead of a parseable mouse report.
const ENABLE_MOUSE_TRACKING = "\x1b[?1002h\x1b[?1006h";
const DISABLE_MOUSE_TRACKING = "\x1b[?1006l\x1b[?1002l";
// Pasted text arrives between \x1b[200~ and \x1b[201~ (see KeyDecoder), so its
// line breaks — CR in raw mode — are not read as Enter.
const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
// kitty keyboard protocol, flag 1 (disambiguate): pushed onto the alternate
// screen's own mode stack, so it has to come after ENTER_ALT_SCREEN, and popped
// before leaving it. It is what lets Super/Cmd chords and Ctrl+Shift+letter
// reach nexus at all; terminals without the protocol ignore both sequences.
const ENABLE_KEYBOARD_PROTOCOL = "\x1b[>1u";
const DISABLE_KEYBOARD_PROTOCOL = "\x1b[<u";

// Module-level (not per-instance) so the restore runs exactly once even if a
// process exits with multiple Terminal instances ever having been started,
// and so it is reachable from process-level handlers registered only once.
let entered = false;
let restored = true;
let exitHandlersRegistered = false;

function rawWrite(data: string): void {
  try {
    writeSync(1, data);
  } catch {
    // stdout gone (e.g. reading end closed) — nothing more we can do.
  }
}

function restoreTerminal(): void {
  if (restored) return;
  restored = true;
  if (entered) {
    rawWrite(DISABLE_KEYBOARD_PROTOCOL + DISABLE_BRACKETED_PASTE + DISABLE_MOUSE_TRACKING + SHOW_CURSOR + EXIT_ALT_SCREEN);
    entered = false;
  }
  // Said again on the normal screen: the first time scrolled away with it.
  const logPath = debugLogPath();
  if (logPath) {
    try {
      writeSync(2, `nexus: debug log: ${logPath}\n`);
    } catch {
      // stderr gone.
    }
  }
}

function registerExitHandlers(): void {
  if (exitHandlersRegistered) return;
  exitHandlersRegistered = true;

  // The "exit" handler is what guarantees restore no matter how the process
  // ends — a plain process.exit() from anywhere, a signal, or a crash. The
  // signal/exception handlers below exist only to trigger an exit at all
  // (adding a listener for a signal suppresses Node's default terminating
  // behavior for it), not to perform the restore themselves.
  process.on("exit", () => restoreTerminal());

  process.on("SIGINT", () => process.exit(0));
  process.on("SIGTERM", () => process.exit(0));
  // A closed terminal sends SIGHUP. Its default action ends the process without an
  // `exit` event, so the exit handlers (the restore, and anything else registered on
  // `exit`) would never run; 129 is the conventional 128 + SIGHUP.
  process.on("SIGHUP", () => process.exit(129));

  process.on("uncaughtException", (err) => {
    restoreTerminal();
    process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exit(1);
  });
}

export class Terminal {
  private _width  = process.stdout.columns  ?? 80;
  private _height = process.stdout.rows     ?? 24;
  private handlers: InputHandler[] = [];
  private replyListeners: ReplyListener[] = [];
  private resizeHandler?: () => void;
  private rawDataHandler?: (chunk: string) => void;
  // A sequence cut off at the end of a read is held for the next one; a held
  // lone ESC that nothing follows is the Esc key, delivered on the timeout.
  private decoder = new KeyDecoder({
    onTimeout: (events) => {
      debugSinks().input?.line(formatTimeoutLine(events));
      this.dispatch(events);
    },
    // A reply is the terminal answering a query, never a keystroke: no key handler or
    // keybinding ever sees one.
    onReply: (reply) => {
      for (const listener of [...this.replyListeners]) listener(reply);
    },
  });

  get width()  { return this._width; }
  get height() { return this._height; }

  write(data: string): void {
    rawWrite(data);
  }


  start(onResize: () => void): void {
    // Handlers first: a signal that lands between entering the alternate screen
    // and registering them would take Node's default action and kill the
    // process with the terminal left unrestored.
    registerExitHandlers();
    // Before the alternate screen, so the log's path stays readable above it.
    debugSinks();
    if (!entered) {
      rawWrite(ENTER_ALT_SCREEN + HIDE_CURSOR + ENABLE_MOUSE_TRACKING + ENABLE_BRACKETED_PASTE + ENABLE_KEYBOARD_PROTOCOL);
      entered = true;
      restored = false;
    }

    this.resizeHandler = () => {
      this._width  = process.stdout.columns ?? 80;
      this._height = process.stdout.rows    ?? 24;
      onResize();
    };
    process.stdout.on("resize", this.resizeHandler);

    if (process.stdin.isTTY) {
      process.stdin.setRawMode(true);
    }
    process.stdin.resume();
    // UTF-8, not "binary" (latin1): a typed `∞` arrives as three bytes, and
    // decoding them one byte at a time turns one character into three pieces of
    // mojibake. Escape sequences are ASCII either way, so nothing about key
    // parsing changes, and Node's decoder holds back a character split across
    // two reads rather than emitting half of it.
    process.stdin.setEncoding("utf8");

    this.rawDataHandler = (chunk: string) => {
      // One chunk can carry several keypresses — see splitKeySequences.
      const events = this.decoder.feed(chunk);
      const log = debugSinks().input;
      if (log) {
        log.line(formatReadLine(chunk, events));
        const held = this.decoder.pendingEscape;
        if (held) log.line(formatHeldLine(held));
      }
      this.dispatch(events);
    };
    process.stdin.on("data", this.rawDataHandler);
  }

  /** Offers each event to the handlers in turn, until one consumes it. */
  private dispatch(events: KeyEvent[]): void {
    for (const event of events) {
      for (const h of this.handlers) {
        const result = h(event);
        if (result?.consume) break;
      }
    }
  }

  stop(): void {
    restoreTerminal();
    this.decoder.reset();

    if (this.resizeHandler) {
      process.stdout.removeListener("resize", this.resizeHandler);
    }
    if (this.rawDataHandler) {
      process.stdin.removeListener("data", this.rawDataHandler);
    }
    if (process.stdin.isTTY) {
      process.stdin.setRawMode(false);
    }
    process.stdin.pause();
  }

  /** Hears every terminal reply until the returned function is called. */
  addReplyListener(listener: ReplyListener): () => void {
    this.replyListeners.push(listener);
    return () => {
      const idx = this.replyListeners.indexOf(listener);
      if (idx >= 0) this.replyListeners.splice(idx, 1);
    };
  }

  addInputHandler(handler: InputHandler): void {
    this.handlers.push(handler);
  }
}
