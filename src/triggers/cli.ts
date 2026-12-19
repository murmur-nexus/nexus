// `nexus <word> …` in a shell: acts on a work folder's trigger files directly, with no
// window open. `add` writes a request (unsealed, awaiting approval) that only a person
// approves, in a window; `list` and `show` read the folder and its lease file; `cancel`
// ends a trigger. Approving, refusing and renewing happen only in a window, so those
// are refused here and nothing is written. A shell never holds a lease and never seals.
//
// A cancel asks first: at a terminal `[y/N]`; without one (the capsule's shell, a script)
// it cancels nothing unless `--yes` was given.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { realBoardDeps, type TriggerBoardDeps } from "./board.js";
import { ADD_OPTIONS } from "./parse.js";
import { ApprovalKey, approvalKeyPath } from "./seal.js";
import { actOnShellRequest, isShellAnswer, parseShellRequest } from "./shell.js";
import { SHELL_RUNNER_ID, TriggerStore } from "./store.js";
import * as words from "./words.js";
import { errorMessage } from "../util.js";

interface TriggerCliIo {
  cwd: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** The wall clock; Date.now by default. */
  now?: () => number;
  /** Where the approval key is looked for (it is only read, to tell a changed record); process.env by default. */
  env?: NodeJS.ProcessEnv;
  /** Whether a person can be asked here; by default, when stdin and stdout are terminals. */
  interactive?: boolean;
  /** Asks `question` and says whether the answer was yes; by default one line from stdin. */
  confirm?: (question: string) => Promise<boolean>;
  /** How an add's board part is checked; Transit's own paths by default. */
  board?: TriggerBoardDeps;
}

/** Writes the question and reads one line: yes on `y` or `yes` in any case, no on end of input. */
function defaultConfirm(stdout: { write(text: string): unknown }): (question: string) => Promise<boolean> {
  return (question) =>
    new Promise((resolve) => {
      stdout.write(question);
      const rl = readline.createInterface({ input: process.stdin, terminal: false });
      let answered = false;
      rl.once("line", (line) => {
        answered = true;
        rl.close();
        resolve(/^(y|yes)$/i.test(line.trim()));
      });
      rl.once("close", () => {
        if (!answered) resolve(false);
      });
    });
}

function writeLines(stream: { write(text: string): unknown }, lines: readonly string[]): void {
  if (lines.length > 0) stream.write(lines.join("\n") + "\n");
}

export async function runTriggerCli(argv: readonly string[], io: TriggerCliIo): Promise<number> {
  // -w/--workdir is the shell's own; it is taken out before the rest is sent. Anything
  // after `--` is the command and is left alone.
  let workdir = io.cwd;
  const rest: string[] = [];
  const sep = argv.indexOf("--");
  const options = sep < 0 ? argv : argv.slice(0, sep);
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (arg === "-h" || arg === "--help") {
      io.stdout.write(words.CLI_USAGE + "\n");
      return 0;
    }
    if (arg === "-w" || arg === "--workdir") {
      const value = options[i + 1];
      if (value === undefined) {
        io.stderr.write(`${arg} needs a folder\n${words.CLI_USAGE}\n`);
        return 2;
      }
      workdir = path.resolve(io.cwd, value);
      i++;
      continue;
    }
    if (arg.startsWith("--workdir=")) {
      workdir = path.resolve(io.cwd, arg.slice("--workdir=".length));
      continue;
    }
    rest.push(arg);
    // An option's value is never read as -w or --help, whatever it says.
    if (ADD_OPTIONS.has(arg) && i + 1 < options.length) rest.push(options[++i]);
  }
  const command = sep < 0 ? null : argv.slice(sep + 1).join(" ");
  const send = command === null ? rest : [...rest, "--", command];

  const now = io.now ?? Date.now;
  const parsed = parseShellRequest(send, { now: now(), fromInbox: false });
  if (isShellAnswer(parsed)) {
    writeLines(io.stdout, parsed.out);
    writeLines(io.stderr, parsed.err);
    return parsed.exit;
  }

  let isDir = false;
  try {
    isDir = fs.statSync(workdir).isDirectory();
  } catch {
    // missing
  }
  if (!isDir) {
    io.stderr.write(words.cliWorkdirMissing(workdir) + "\n");
    return 1;
  }

  // The key is only read here, to tell a record changed outside nexus; a shell never seals.
  const key = new ApprovalKey(approvalKeyPath(io.env ?? process.env), workdir);
  const opened = TriggerStore.open(workdir, { key: key.refusal() === null ? key : null });
  if ("refused" in opened) {
    io.stderr.write(opened.refused + "\n");
    return 1;
  }
  const store = opened;
  try {
    const interactive = io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
    const answer = await actOnShellRequest(parsed, {
      workdir,
      store,
      now,
      by: SHELL_RUNNER_ID,
      board: io.board ?? realBoardDeps(),
      projectBase: io.cwd,
      confirm: interactive ? (io.confirm ?? defaultConfirm(io.stdout)) : null,
    });
    writeLines(io.stdout, answer.out);
    writeLines(io.stderr, answer.err);
    return answer.exit;
  } catch (err) {
    io.stderr.write(`${errorMessage(err)}\n`);
    return 1;
  } finally {
    store.close();
  }
}
