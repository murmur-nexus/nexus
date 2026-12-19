// Whether this terminal draws images, and with which protocol. The answer comes from what
// the terminal says about itself when asked, never from an environment variable that
// merely suggests it: a terminal that draws nothing and is sent an image escape prints
// garbage, so anything short of a clear answer is `none`.
import { execFile } from "node:child_process";
import type { TerminalReply } from "./terminalReplies.js";
import type { ReplyListener } from "./terminal.js";

type ImageProtocol = "kitty" | "iterm" | "none";

export interface ImageSupport {
  protocol: ImageProtocol;
  /** Inside tmux: every image escape must be wrapped for its passthrough. */
  tmux: boolean;
  /** A cell's size in pixels, when the terminal reported it. */
  cell?: { width: number; height: number };
  /** Why this protocol, in words a person can act on. */
  why: string;
}

/** What tmux says about the pane nexus runs in, or why it could not be asked. */
type TmuxAnswers =
  | {
      /** The pane's effective `allow-passthrough`. */
      passthrough: string;
      /** `#{client_termtype}`: what the terminal under tmux answered as. */
      termtype: string;
      cellWidth?: number;
      cellHeight?: number;
    }
  | { error: string };

interface ImageSupportInput {
  env: Readonly<Record<string, string | undefined>>;
  /** Every reply the terminal sent to the queries, in order. Outside tmux only. */
  replies: readonly TerminalReply[];
  /** tmux's answers, when `env.TMUX` is set. */
  tmux?: TmuxAnswers;
}

/** The queries written outside tmux: XTVERSION, iTerm2's cell size, the cell size, then DA1. */
export const IMAGE_SUPPORT_QUERIES = "\x1b[>0q\x1b]1337;ReportCellSize\x07\x1b[16t\x1b[c";

/** How long detection waits for the DA1 reply that ends it. */
const IMAGE_QUERY_TIMEOUT_MS = 300;

const TMUX_FORMAT = "#{allow-passthrough}\t#{client_termtype}\t#{client_cell_width}\t#{client_cell_height}";

/** The protocol a terminal that answers as `name` speaks, if any. */
function protocolForName(name: string): Exclude<ImageProtocol, "none"> | undefined {
  const bare = name.trim().replace(/^xterm-/i, "");
  if (/^(kitty|ghostty)/i.test(bare)) return "kitty";
  if (/^(iTerm2|WezTerm)/i.test(bare)) return "iterm";
  return undefined;
}

const PROTOCOL_WORDS: Record<Exclude<ImageProtocol, "none">, string> = {
  kitty: "the kitty graphics protocol",
  iterm: "iTerm2 inline images",
};

function positive(n: number | undefined): number | undefined {
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Decides from the terminal's (or tmux's) answers. Pure: no I/O. */
export function decideImageSupport(input: ImageSupportInput): ImageSupport {
  if (input.env.TMUX) return decideUnderTmux(input.tmux);

  const name = input.replies.find((r): r is Extract<TerminalReply, { kind: "xtversion" }> => r.kind === "xtversion")?.name;
  const cellReply = input.replies.find((r): r is Extract<TerminalReply, { kind: "cell-size" }> => r.kind === "cell-size");
  const itermCell = input.replies.find((r): r is Extract<TerminalReply, { kind: "iterm-cell-size" }> => r.kind === "iterm-cell-size");
  const cell = cellReply && positive(cellReply.width) && positive(cellReply.height)
    ? { width: cellReply.width, height: cellReply.height }
    : itermCell && positive(itermCell.width) && positive(itermCell.height)
      ? { width: itermCell.width * (positive(itermCell.scale) ?? 1), height: itermCell.height * (positive(itermCell.scale) ?? 1) }
      : undefined;
  const withCell = (support: ImageSupport): ImageSupport => (cell ? { ...support, cell } : support);

  const named = name !== undefined ? protocolForName(name) : undefined;
  if (named) {
    return withCell({ protocol: named, tmux: false, why: `this terminal answered as ${name}, which draws ${PROTOCOL_WORDS[named]}` });
  }
  if (itermCell) {
    return withCell({ protocol: "iterm", tmux: false, why: "this terminal answered iTerm2's cell size query, so it draws iTerm2 inline images" });
  }
  if (name !== undefined) {
    return { protocol: "none", tmux: false, why: `this terminal did not say it draws images (it answered as ${name})` };
  }
  if (input.replies.length > 0) {
    return { protocol: "none", tmux: false, why: "this terminal did not say it draws images (it did not give its name)" };
  }
  return { protocol: "none", tmux: false, why: "this terminal did not answer the capability query" };
}

function decideUnderTmux(answers: TmuxAnswers | undefined): ImageSupport {
  if (!answers) return { protocol: "none", tmux: true, why: "tmux was not asked whether it passes images through" };
  if ("error" in answers) {
    return { protocol: "none", tmux: true, why: `tmux did not say whether it passes images through (${answers.error})` };
  }
  const passthrough = answers.passthrough.trim();
  if (passthrough !== "on" && passthrough !== "all") {
    return { protocol: "none", tmux: true, why: "tmux passthrough is off (set -g allow-passthrough on)" };
  }
  const termtype = answers.termtype.trim();
  const named = termtype !== "" ? protocolForName(termtype) : undefined;
  if (!named) {
    return {
      protocol: "none",
      tmux: true,
      why: termtype === ""
        ? "the terminal under tmux did not say what it is"
        : `the terminal under tmux did not say it draws images (it answered as ${termtype})`,
    };
  }
  const width = positive(answers.cellWidth);
  const height = positive(answers.cellHeight);
  const support: ImageSupport = {
    protocol: named,
    tmux: true,
    why: `the terminal under tmux answered as ${termtype}, which draws ${PROTOCOL_WORDS[named]}, and tmux passes it through`,
  };
  if (width && height) support.cell = { width, height };
  return support;
}

/** Writes queries and hears the replies: the terminal, or a test's double. */
interface QueryTerminal {
  write(data: string): void;
  addReplyListener(listener: ReplyListener): () => void;
}

interface DetectImageSupportDeps {
  /** Runs `tmux` with these arguments and resolves with its stdout. Default: execFile, 1 s timeout. */
  runTmux?: (args: string[]) => Promise<string>;
  timeoutMs?: number;
}

function runTmuxDefault(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("tmux", args, { timeout: 1000 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

/** Asks tmux for the values {@link decideImageSupport} reads under tmux. */
export async function askTmux(env: Readonly<Record<string, string | undefined>>, runTmux = runTmuxDefault): Promise<TmuxAnswers> {
  const args = ["display-message", "-p"];
  if (env.TMUX_PANE) args.push("-t", env.TMUX_PANE);
  args.push(TMUX_FORMAT);
  try {
    const [passthrough = "", termtype = "", w = "", h = ""] = (await runTmux(args)).replace(/\n$/, "").split("\t");
    const answers: TmuxAnswers = { passthrough, termtype };
    if (w !== "" && Number.isFinite(Number(w))) answers.cellWidth = Number(w);
    if (h !== "" && Number.isFinite(Number(h))) answers.cellHeight = Number(h);
    return answers;
  } catch (err) {
    return { error: err instanceof Error ? err.message.split("\n")[0] : String(err) };
  }
}

/** Writes the queries and collects replies until DA1 answers or the timeout passes. */
function queryTerminal(terminal: QueryTerminal, timeoutMs: number): Promise<TerminalReply[]> {
  return new Promise((resolve) => {
    const replies: TerminalReply[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    let remove: () => void = () => {};
    const done = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      remove();
      resolve(replies);
    };
    remove = terminal.addReplyListener((reply) => {
      replies.push(reply);
      // DA1 is answered last, after every query before it has been read.
      if (reply.kind === "da1") done();
    });
    timer = setTimeout(done, timeoutMs);
    terminal.write(IMAGE_SUPPORT_QUERIES);
  });
}

let cached: Promise<ImageSupport> | null = null;

/**
 * Finds out once per process whether the terminal draws images. Nothing is asked until
 * the first call, which is the first time an image is opened. Outside tmux the terminal is
 * queried; inside tmux it is not — tmux would answer for itself — and tmux is asked about
 * the pane and the terminal it last heard from instead. `terminal` null means a terminal
 * that passes no replies on, which is `none`.
 */
export function detectImageSupport(
  terminal: QueryTerminal | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: DetectImageSupportDeps = {},
): Promise<ImageSupport> {
  cached ??= (async () => {
    if (env.TMUX) return decideImageSupport({ env, replies: [], tmux: await askTmux(env, deps.runTmux) });
    if (!terminal) return decideImageSupport({ env, replies: [] });
    return decideImageSupport({ env, replies: await queryTerminal(terminal, deps.timeoutMs ?? IMAGE_QUERY_TIMEOUT_MS) });
  })();
  return cached;
}

/** Forgets the cached answer, so the next {@link detectImageSupport} asks again. For tests. */
export function forgetImageSupport(): void {
  cached = null;
}
