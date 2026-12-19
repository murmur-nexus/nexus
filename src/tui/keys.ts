import { parseTerminalReply } from "./terminalReplies.js";
import type { TerminalReply } from "./terminalReplies.js";

/** A decoded SGR mouse report. Coordinates are 0-based screen cells. */
export interface MouseEvent {
  kind: "press" | "drag" | "release";
  /** 0 left, 1 middle, 2 right. */
  button: number;
  x: number;
  y: number;
}

export interface KeyEvent {
  raw: string;
  // printable char or named key: "up","down","left","right","enter","backspace",
  // "delete","escape","tab","space","wheelup","wheeldown","mouse","unknown",
  // "paste" (raw is the pasted text exactly as received; see KeyDecoder)
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  /**
   * The Super (Cmd, Windows) modifier. Only kitty keyboard protocol reports
   * carry it, so absent means false.
   */
  super?: boolean;
  /** Set only for button reports — wheel ticks arrive as `wheelup`/`wheeldown`. */
  mouse?: MouseEvent;
}

// SGR mouse report tail, e.g. "<64;10;5M" -> Cb=64, Cx=10, Cy=5, terminator M.
const SGR_MOUSE_RE = /^<(\d+);(\d+);(\d+)([Mm])$/;

// A CSI sequence ends at a final byte in 0x40-0x7E; everything from 0x20-0x3F
// before it is parameter or intermediate bytes (the `<`, digits and `;` of an
// SGR mouse report among them).
function isCsiFinalByte(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return code >= 0x40 && code <= 0x7e;
}

/**
 * After ESC, the introducers of a string sequence: DCS `P`, OSC `]`, APC `_`, PM `^` and
 * SOS `X`. Each runs to ST (`ESC \\`) or BEL. A terminal sends them only as replies to a
 * query, never for a key; typed, `ESC P` alone is Alt+P.
 */
const STRING_INTRODUCERS = "P]_^X";

function isStringIntroducer(ch: string | undefined): boolean {
  return ch !== undefined && ch !== "" && STRING_INTRODUCERS.includes(ch);
}

/**
 * Where the string sequence starting at `start` ends: `complete` with its length through
 * ST or BEL, else not complete — cut off by the end of `raw`, or broken by an ESC that
 * starts something else.
 */
function stringSequenceEnd(raw: string, start: number): { complete: boolean; length: number } {
  for (let i = start + 2; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\x07") return { complete: true, length: i - start + 1 };
    if (ch === "\x1b") {
      if (raw[i + 1] === "\\") return { complete: true, length: i - start + 2 };
      return { complete: false, length: i - start };
    }
  }
  return { complete: false, length: raw.length - start };
}

/** Length of the escape sequence starting at `start`, which must be an ESC. */
function escapeSequenceLength(raw: string, start: number): number {
  const next = raw[start + 1];
  if (next === undefined) return 1; // lone ESC
  if (isStringIntroducer(next)) {
    // Unterminated, it was never a reply: ESC and the letter are Alt+letter, as typed.
    const end = stringSequenceEnd(raw, start);
    return end.complete ? end.length : 2;
  }
  if (next === "[") {
    let i = start + 2;
    while (i < raw.length && !isCsiFinalByte(raw[i])) i++;
    return i < raw.length ? i - start + 1 : raw.length - start;
  }
  if (next === "O") return Math.min(3, raw.length - start);
  return 2; // Alt+char
}

// One read from stdin is not one keypress. A terminal coalesces whatever
// arrived since the last read into a single chunk, so a wheel spin, a held
// arrow key, or a drag under mouse tracking all deliver several escape
// sequences at once — and parseKey, which matches its patterns anchored,
// reports the whole batch as a single "unknown" and the input is lost.
// Splitting first is what makes each of them its own event.
//
// A run of printable characters stays one token, so a paste still arrives as
// one event rather than as one per character.
export function splitKeySequences(raw: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\x1b") {
      const length = escapeSequenceLength(raw, i);
      tokens.push(raw.slice(i, i + length));
      i += length;
      continue;
    }
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      tokens.push(raw[i]);
      i++;
      continue;
    }
    let end = i;
    while (end < raw.length) {
      const c = raw.charCodeAt(end);
      if (c === 0x1b || c < 0x20 || c === 0x7f) break;
      end++;
    }
    tokens.push(raw.slice(i, end));
    i = end;
  }
  return tokens;
}

export function parseKey(raw: string): KeyEvent {
  // Ctrl+letter
  if (raw.length === 1) {
    const code = raw.charCodeAt(0);
    if (code >= 1 && code <= 26) {
      const letter = String.fromCharCode(code + 96);
      // Tab and Enter arrive as Ctrl+I and Ctrl+M; a terminal sends them for the keys themselves.
      if (code === 9) return { raw, key: "tab", ctrl: false, shift: false, alt: false };
      if (code === 13) return { raw, key: "enter", ctrl: false, shift: false, alt: false };
      return { raw, key: letter, ctrl: true, shift: false, alt: false };
    }
    if (code === 127) return { raw, key: "backspace", ctrl: false, shift: false, alt: false };
    if (code === 13)  return { raw, key: "enter",     ctrl: false, shift: false, alt: false };
    if (code === 27)  return { raw, key: "escape",    ctrl: false, shift: false, alt: false };
    // Ctrl+_ (and Ctrl+/ in most terminals); readline's undo key.
    if (code === 0x1f) return { raw, key: "_",        ctrl: true,  shift: false, alt: false };
    return { raw, key: raw, ctrl: false, shift: false, alt: false };
  }

  // Escape sequences
  if (raw[0] === "\x1b") {
    // Alt+Enter: ESC + CR (xterm, VTE, iTerm2 with Option as Meta, macOS Terminal).
    if (raw === "\x1b\r") return { raw, key: "enter", ctrl: false, shift: false, alt: true };
    // Alt+letter: ESC + single char
    if (raw.length === 2 && raw[1] !== "[" && raw[1] !== "O") {
      return { raw, key: raw[1], ctrl: false, shift: false, alt: true };
    }
    // CSI sequences
    if (raw[1] === "[" || raw[1] === "O") {
      const seq = raw.slice(2);

      if (raw[1] === "[") {
        const kitty = parseKittyKey(raw, seq);
        if (kitty) return kitty;
      }

      // SGR mouse reports: \x1b[<Cb;Cx;Cy(M|m)
      const mouseMatch = SGR_MOUSE_RE.exec(seq);
      if (mouseMatch) {
        const cb = Number(mouseMatch[1]);
        if ((cb & 64) !== 0) {
          const key = (cb & 1) === 0 ? "wheelup" : "wheeldown";
          return { raw, key, ctrl: false, shift: false, alt: false };
        }
        // Cb layout: low two bits pick the button, bit 5 marks motion (a drag,
        // since 1002 only reports motion with a button down), and the sequence's
        // terminator distinguishes press (M) from release (m).
        const kind = mouseMatch[4] === "m" ? "release" : (cb & 32) !== 0 ? "drag" : "press";
        const mouse: MouseEvent = {
          kind,
          button: cb & 3,
          x: Number(mouseMatch[2]) - 1,
          y: Number(mouseMatch[3]) - 1,
        };
        return { raw, key: "mouse", ctrl: false, shift: false, alt: false, mouse };
      }

      switch (seq) {
        case "A":  return { raw, key: "up",    ctrl: false, shift: false, alt: false };
        case "B":  return { raw, key: "down",  ctrl: false, shift: false, alt: false };
        case "C":  return { raw, key: "right", ctrl: false, shift: false, alt: false };
        case "D":  return { raw, key: "left",  ctrl: false, shift: false, alt: false };
        case "H":  return { raw, key: "home",  ctrl: false, shift: false, alt: false };
        case "F":  return { raw, key: "end",   ctrl: false, shift: false, alt: false };
        // Home/End as tmux and screen (1~ 4~) and rxvt (7~ 8~) send them.
        case "1~": case "7~": return { raw, key: "home", ctrl: false, shift: false, alt: false };
        case "4~": case "8~": return { raw, key: "end",  ctrl: false, shift: false, alt: false };
        case "3~": return { raw, key: "delete",ctrl: false, shift: false, alt: false };
        case "2~": return { raw, key: "insert",ctrl: false, shift: false, alt: false };
        case "5~": return { raw, key: "pageup",   ctrl: false, shift: false, alt: false };
        case "6~": return { raw, key: "pagedown", ctrl: false, shift: false, alt: false };
        // Shift+Tab (back-tab)
        case "Z":  return { raw, key: "tab",   ctrl: false, shift: true, alt: false };
        // Shift+arrows
        case "1;2A": return { raw, key: "up",    ctrl: false, shift: true, alt: false };
        case "1;2B": return { raw, key: "down",  ctrl: false, shift: true, alt: false };
        case "1;2C": return { raw, key: "right", ctrl: false, shift: true, alt: false };
        case "1;2D": return { raw, key: "left",  ctrl: false, shift: true, alt: false };
        // Alt+arrows
        case "1;3A": return { raw, key: "up",    ctrl: false, shift: false, alt: true };
        case "1;3B": return { raw, key: "down",  ctrl: false, shift: false, alt: true };
        case "1;3C": return { raw, key: "right", ctrl: false, shift: false, alt: true };
        case "1;3D": return { raw, key: "left",  ctrl: false, shift: false, alt: true };
        // Ctrl+arrows
        case "1;5A": return { raw, key: "up",    ctrl: true, shift: false, alt: false };
        case "1;5B": return { raw, key: "down",  ctrl: true, shift: false, alt: false };
        case "1;5C": return { raw, key: "right", ctrl: true, shift: false, alt: false };
        case "1;5D": return { raw, key: "left",  ctrl: true, shift: false, alt: false };
        // Shift/Ctrl Page Up/Down
        case "5;2~": return { raw, key: "pageup",   ctrl: false, shift: true, alt: false };
        case "5;5~": return { raw, key: "pageup",   ctrl: true,  shift: false, alt: false };
        case "6;2~": return { raw, key: "pagedown", ctrl: false, shift: true, alt: false };
        case "6;5~": return { raw, key: "pagedown", ctrl: true,  shift: false, alt: false };
        // Shift/Alt+Enter: CSI-u (a keyboard protocol is on) and xterm modifyOtherKeys.
        case "13;2u":
        case "27;2;13~": return { raw, key: "enter", ctrl: false, shift: true,  alt: false };
        case "13;3u":
        case "27;3;13~": return { raw, key: "enter", ctrl: false, shift: false, alt: true };
      }
      // Unmatched CSI/SS3 sequence — never fall through as literal text.
      return { raw, key: "unknown", ctrl: false, shift: false, alt: false };
    }
    // Bare ESC
    if (raw.length === 1) return { raw, key: "escape", ctrl: false, shift: false, alt: false };
    // Any other unmatched escape-derived sequence.
    return { raw, key: "unknown", ctrl: false, shift: false, alt: false };
  }

  return { raw, key: raw, ctrl: false, shift: false, alt: false };
}

export const PASTE_START = "\x1b[200~";
export const PASTE_END = "\x1b[201~";

/**
 * How long an escape sequence cut off at the end of a read waits for the rest.
 * A terminal writes a whole report at once, so the rest of a cut one follows
 * within a scheduler tick; a lone Esc keypress is what is left when nothing does.
 */
export const ESCAPE_TIMEOUT_MS = 50;

/**
 * The longest unterminated tail held back for the next read. An SGR mouse report
 * on a very wide screen is under 20 characters; anything longer is not a cut
 * report, and decodes at once.
 */
export const MAX_HELD_ESCAPE = 32;

/**
 * The longest unterminated string sequence (a DCS or OSC reply) held for the next read.
 * The replies nexus asks for are well under this; anything longer decodes at once.
 */
export const MAX_HELD_STRING = 4096;

/** Whether `body` can still be the inside of an unterminated string sequence. */
function openStringBody(body: string): boolean {
  return !body.includes("\x07") && !body.includes("\x1b");
}

/**
 * Where an escape sequence that the end of `raw` cut off begins, or -1. That is
 * the last ESC when nothing follows it, or only `O`, or `[` and nothing but
 * parameter and intermediate bytes (0x20-0x3F) — what a CSI holds before its
 * final byte — or a string sequence (DCS, OSC, APC, PM, SOS) not yet ended by
 * ST or BEL.
 */
export function incompleteEscapeStart(raw: string): number {
  const at = raw.lastIndexOf("\x1b");
  if (at < 0) return -1;
  // A string sequence still open at the end of the read, possibly with the ESC of its ST
  // already here and the `\\` still to come.
  const opener = at === raw.length - 1 ? raw.lastIndexOf("\x1b", at - 1) : at;
  if (opener >= 0 && isStringIntroducer(raw[opener + 1]) && raw.length - opener <= MAX_HELD_STRING) {
    if (openStringBody(raw.slice(opener + 2, at === raw.length - 1 && opener !== at ? at : raw.length))) return opener;
  }
  if (raw.length - at > MAX_HELD_ESCAPE) return -1;
  const tail = raw.slice(at + 1);
  if (tail === "" || tail === "O") return at;
  if (tail[0] !== "[") return -1;
  for (let i = 1; i < tail.length; i++) {
    const code = tail.charCodeAt(i);
    if (code < 0x20 || code > 0x3f) return -1;
  }
  return at;
}

/**
 * Turns stdin reads into key events. Text a terminal brackets as a paste
 * (with bracketed paste on) becomes one `"paste"` event whose `raw` is the
 * text exactly as received, so its line breaks are never read as Enter.
 *
 * A read is not a whole number of sequences: under load a terminal (or tmux)
 * can end one read in the middle of a mouse report. An escape sequence cut off
 * at the very end of a read is held and joined to the next read, so its tail
 * is never typed as text. Only the end of a read is held, so nothing that
 * arrived after it waits. A lone Esc looks exactly like the start of a cut
 * sequence; with `onTimeout`, a held fragment that nothing follows within
 * `timeoutMs` is decoded as it stands and handed to `onTimeout`.
 *
 * A paste stays open across reads until its end marker arrives, even when that
 * marker is split between two reads; a start marker split between two reads is
 * joined like any other cut sequence.
 *
 * A terminal's reply to a query (see terminalReplies.ts) is never a key: it goes
 * to `onReply`, or nowhere. A string sequence cut off at the end of a read is held
 * like any other; one that nothing ends before the timeout was typed, and decodes
 * as keys — `ESC P` alone is Alt+P.
 */
export class KeyDecoder {
  // The paste received so far; null outside a paste.
  private paste: string | null = null;
  // An unterminated escape sequence from the end of the last read.
  private held = "";
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly onTimeout?: (events: KeyEvent[]) => void;
  private readonly onReply?: (reply: TerminalReply) => void;
  private readonly timeoutMs: number;

  constructor(options: {
    onTimeout?: (events: KeyEvent[]) => void;
    /** Every terminal reply in the input, in order — never also delivered as a key. */
    onReply?: (reply: TerminalReply) => void;
    timeoutMs?: number;
  } = {}) {
    this.onTimeout = options.onTimeout;
    this.onReply = options.onReply;
    this.timeoutMs = options.timeoutMs ?? ESCAPE_TIMEOUT_MS;
  }

  /** The keys among `tokens`; each terminal reply goes to `onReply` instead. */
  private decode(tokens: string[]): KeyEvent[] {
    const events: KeyEvent[] = [];
    for (const token of tokens) {
      const reply = parseTerminalReply(token);
      if (reply) this.onReply?.(reply);
      else events.push(parseKey(token));
    }
    return events;
  }

  /** An unterminated escape sequence held from the end of the last read. */
  get pendingEscape(): string { return this.held; }

  feed(chunk: string): KeyEvent[] {
    this.cancelTimer();
    const events: KeyEvent[] = [];
    let rest = this.held + chunk;
    this.held = "";
    while (rest.length > 0) {
      if (this.paste !== null) {
        // Look back far enough to find an end marker split across reads.
        const from = Math.max(0, this.paste.length - (PASTE_END.length - 1));
        const buffer = this.paste + rest;
        const end = buffer.indexOf(PASTE_END, from);
        if (end < 0) {
          this.paste = buffer;
          return events;
        }
        const text = buffer.slice(0, end);
        this.paste = null;
        if (text.length > 0) events.push({ raw: text, key: "paste", ctrl: false, shift: false, alt: false });
        rest = buffer.slice(end + PASTE_END.length);
        continue;
      }
      const start = rest.indexOf(PASTE_START);
      let keys = start < 0 ? rest : rest.slice(0, start);
      if (start < 0) {
        const cut = incompleteEscapeStart(keys);
        if (cut >= 0) {
          this.held = keys.slice(cut);
          keys = keys.slice(0, cut);
        }
      }
      events.push(...this.decode(splitKeySequences(keys)));
      if (start < 0) break;
      this.paste = "";
      rest = rest.slice(start + PASTE_START.length);
    }
    if (this.held && this.onTimeout) {
      const onTimeout = this.onTimeout;
      this.timer = setTimeout(() => {
        this.timer = null;
        const flushed = this.flush();
        if (flushed.length > 0) onTimeout(flushed);
      }, this.timeoutMs);
      this.timer.unref?.();
    }
    return events;
  }

  /** Decodes the held fragment as it stands, and lets it go. */
  flush(): KeyEvent[] {
    this.cancelTimer();
    const held = this.held;
    this.held = "";
    return this.decode(splitKeySequences(held));
  }

  /** Drops a half-received paste and any held fragment. */
  reset(): void {
    this.cancelTimer();
    this.paste = null;
    this.held = "";
  }

  private cancelTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}

// kitty keyboard protocol report: CSI code[:alternates] [; modifiers[:event]] [; text] u
// https://sw.kovidgoyal.net/kitty/keyboard-protocol/
const KITTY_KEY_RE = /^(\d+)(?::[\d:]*)?(?:;(\d*)(?::(\d+))?)?(?:;[\d:]*)?u$/;

const KITTY_SHIFT = 1;
const KITTY_ALT = 2;
const KITTY_CTRL = 4;
const KITTY_SUPER = 8;
// Caps Lock and Num Lock: state, not a chord.
const KITTY_LOCKS = 64 | 128;

/**
 * kitty's codes for functional keys that have no Unicode code point, from the
 * protocol's "Functional key definitions" table. With flag 1 on, the keypad's
 * keys arrive as CSI-u reports with these codes.
 */
export const KITTY_KEY = {
  KP_0: 57399, KP_1: 57400, KP_2: 57401, KP_3: 57402, KP_4: 57403,
  KP_5: 57404, KP_6: 57405, KP_7: 57406, KP_8: 57407, KP_9: 57408,
  KP_DECIMAL: 57409, KP_DIVIDE: 57410, KP_MULTIPLY: 57411, KP_SUBTRACT: 57412,
  KP_ADD: 57413, KP_ENTER: 57414, KP_EQUAL: 57415, KP_SEPARATOR: 57416,
  KP_LEFT: 57417, KP_RIGHT: 57418, KP_UP: 57419, KP_DOWN: 57420,
  KP_PAGE_UP: 57421, KP_PAGE_DOWN: 57422, KP_HOME: 57423, KP_END: 57424,
  KP_INSERT: 57425, KP_DELETE: 57426,
  MEDIA_PLAY: 57428,
} as const;

// kitty's private-use range: keypad, media and lone modifier keys, F13-F35.
const KITTY_PRIVATE_FIRST = 57344;
const KITTY_PRIVATE_LAST = 63743;

// Keypad keys that type a character, as the same key does with the protocol off.
const KITTY_KEYPAD_TEXT: Record<number, string> = {
  [KITTY_KEY.KP_0]: "0", [KITTY_KEY.KP_1]: "1", [KITTY_KEY.KP_2]: "2", [KITTY_KEY.KP_3]: "3",
  [KITTY_KEY.KP_4]: "4", [KITTY_KEY.KP_5]: "5", [KITTY_KEY.KP_6]: "6", [KITTY_KEY.KP_7]: "7",
  [KITTY_KEY.KP_8]: "8", [KITTY_KEY.KP_9]: "9",
  [KITTY_KEY.KP_DECIMAL]: ".", [KITTY_KEY.KP_DIVIDE]: "/", [KITTY_KEY.KP_MULTIPLY]: "*",
  [KITTY_KEY.KP_SUBTRACT]: "-", [KITTY_KEY.KP_ADD]: "+", [KITTY_KEY.KP_EQUAL]: "=",
  [KITTY_KEY.KP_SEPARATOR]: ",",
};

// Keypad keys that act, under the names the legacy decoder gives the main keys.
const KITTY_KEYPAD_NAMED: Record<number, string> = {
  [KITTY_KEY.KP_ENTER]: "enter",
  [KITTY_KEY.KP_LEFT]: "left", [KITTY_KEY.KP_RIGHT]: "right",
  [KITTY_KEY.KP_UP]: "up", [KITTY_KEY.KP_DOWN]: "down",
  [KITTY_KEY.KP_PAGE_UP]: "pageup", [KITTY_KEY.KP_PAGE_DOWN]: "pagedown",
  [KITTY_KEY.KP_HOME]: "home", [KITTY_KEY.KP_END]: "end",
  [KITTY_KEY.KP_INSERT]: "insert", [KITTY_KEY.KP_DELETE]: "delete",
};

const KITTY_NAMED: Record<number, string> = { 27: "escape", 13: "enter", 9: "tab", 127: "backspace" };

// Ctrl+[, Ctrl+I and Ctrl+M are the bytes ESC, TAB and CR with the protocol
// off, so with Ctrl alone they keep acting as those keys.
const KITTY_CTRL_ALIASES: Record<string, string> = { "[": "escape", i: "tab", m: "enter" };

/**
 * Decodes a kitty CSI-u key report into the event a terminal without the
 * protocol gives for the same key, or returns undefined when `seq` is not one.
 */
function parseKittyKey(raw: string, seq: string): KeyEvent | undefined {
  const match = KITTY_KEY_RE.exec(seq);
  if (!match) return undefined;
  const code = Number(match[1]);
  const mods = match[2] ? Number(match[2]) - 1 : 0;
  const eventType = match[3] ? Number(match[3]) : 1;
  const unknown: KeyEvent = { raw, key: "unknown", ctrl: false, shift: false, alt: false };
  // Hyper and Meta have no meaning here, and a release (3) is not a keypress.
  if (mods < 0 || (mods & ~(KITTY_SHIFT | KITTY_ALT | KITTY_CTRL | KITTY_SUPER | KITTY_LOCKS)) !== 0) return unknown;
  if (eventType !== 1 && eventType !== 2) return unknown;

  const shift = (mods & KITTY_SHIFT) !== 0;
  const alt = (mods & KITTY_ALT) !== 0;
  const ctrl = (mods & KITTY_CTRL) !== 0;
  const sup = (mods & KITTY_SUPER) !== 0;
  const chord = (key: string): KeyEvent => {
    const event: KeyEvent = { raw, key, ctrl, shift, alt };
    if (sup) event.super = true;
    return event;
  };

  const keypadNamed = KITTY_KEYPAD_NAMED[code];
  if (keypadNamed !== undefined) return chord(keypadNamed);
  const keypadText = KITTY_KEYPAD_TEXT[code];
  if (keypadText === undefined && code >= KITTY_PRIVATE_FIRST && code <= KITTY_PRIVATE_LAST) return unknown;
  if (code > 0x10ffff) return unknown;

  const ch = keypadText ?? String.fromCodePoint(code);
  if ((mods & ~KITTY_LOCKS) === KITTY_CTRL && keypadText === undefined) {
    const alias = KITTY_CTRL_ALIASES[ch];
    if (alias !== undefined) return { raw, key: alias, ctrl: false, shift: false, alt: false };
  }
  const named = keypadText === undefined ? KITTY_NAMED[code] : undefined;
  const key = named ?? ch;
  const cp = ch.codePointAt(0)!;
  const printable = named === undefined && cp >= 0x20 && !(cp >= 0x7f && cp < 0xa0);
  // An unmodified printable key is plain text, so it carries the character as
  // its raw and an Input types it like any other keypress.
  if (printable && !shift && !alt && !ctrl && !sup) return { raw: key, key, ctrl, shift, alt };
  return chord(key);
}

export function matchesKey(
  event: KeyEvent,
  spec: string,
): boolean {
  // spec examples: "ctrl+c", "enter", "escape", "up", "q", "super+z"
  const parts = spec.toLowerCase().split("+");
  const wantCtrl  = parts.includes("ctrl");
  const wantAlt   = parts.includes("alt");
  const wantShift = parts.includes("shift");
  const wantSuper = parts.includes("super");
  const keyPart   = parts.find((p) => !["ctrl", "alt", "shift", "super"].includes(p)) ?? "";

  return (
    event.key.toLowerCase() === keyPart &&
    event.ctrl  === wantCtrl &&
    event.alt   === wantAlt &&
    event.shift === wantShift &&
    (event.super ?? false) === wantSuper
  );
}
