// What a terminal answers to the queries nexus writes to learn what it can do. A reply
// arrives on stdin interleaved with keystrokes, so the key decoder hands every token of
// this grammar here instead of to a key handler.

export type TerminalReply =
  /** DA1, `ESC [ ? … c`: the terminal is there and has read every query before it. */
  | { kind: "da1"; params: string }
  /** XTVERSION, `ESC P > | <name> ESC \`: the terminal's name and version. */
  | { kind: "xtversion"; name: string }
  /** `ESC [ 6 ; <h> ; <w> t`: a cell's size in pixels. */
  | { kind: "cell-size"; width: number; height: number }
  /** iTerm2's `ESC ] 1337 ; ReportCellSize=<h>;<w>[;<scale>]`, in points. */
  | { kind: "iterm-cell-size"; width: number; height: number; scale?: number }
  /** Any other string sequence (DCS, OSC, APC, PM, SOS): never a key, and nothing nexus asked. */
  | { kind: "other"; raw: string };

const DA1_RE = /^\x1b\[\?([0-9;]*)c$/;
const CELL_SIZE_RE = /^\x1b\[6;(\d+);(\d+)t$/;
const XTVERSION_RE = /^\x1bP>\|([^\x1b\x07]*)(?:\x1b\\|\x07)$/;
const ITERM_CELL_RE = /^\x1b\]1337;ReportCellSize=([0-9.]+);([0-9.]+)(?:;([0-9.]+))?(?:\x1b\\|\x07)$/;

/** The introducers of a string sequence after ESC: DCS `P`, OSC `]`, APC `_`, PM `^`, SOS `X`. */
const STRING_SEQUENCE_INTRODUCERS = "P]_^X";

/** Whether `token` is a complete string sequence: introducer, then anything up to ST or BEL. */
function isStringSequence(token: string): boolean {
  if (token.length < 3 || token[0] !== "\x1b" || !STRING_SEQUENCE_INTRODUCERS.includes(token[1])) return false;
  return token.endsWith("\x07") || (token.length >= 4 && token.endsWith("\x1b\\"));
}

/**
 * The reply `token` is, or undefined when it is not one — a key, a mouse report, or
 * anything else the key decoder should keep.
 */
export function parseTerminalReply(token: string): TerminalReply | undefined {
  if (token[0] !== "\x1b") return undefined;
  const da1 = DA1_RE.exec(token);
  if (da1) return { kind: "da1", params: da1[1] };
  const cell = CELL_SIZE_RE.exec(token);
  if (cell) return { kind: "cell-size", height: Number(cell[1]), width: Number(cell[2]) };
  if (!isStringSequence(token)) return undefined;
  const xt = XTVERSION_RE.exec(token);
  if (xt) return { kind: "xtversion", name: xt[1] };
  const iterm = ITERM_CELL_RE.exec(token);
  if (iterm) {
    const reply: TerminalReply = { kind: "iterm-cell-size", height: Number(iterm[1]), width: Number(iterm[2]) };
    if (iterm[3] !== undefined) reply.scale = Number(iterm[3]);
    return reply;
  }
  return { kind: "other", raw: token };
}
