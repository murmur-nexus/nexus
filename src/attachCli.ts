// `nexus attach`: the capsules running on this machine, and a window on one of them, from
// any folder. The window leaves its capsule running however it is left, and nothing here
// reads or writes the folder nexus runs in.

import os from "node:os";

import { App } from "./App.js";
import { inMurOrder, resolveCapsuleAddress } from "./capsuleAddress.js";
import { firstPromptOf, planJoin, type JoinPlan } from "./capsuleConversation.js";
import {
  attachTarget,
  capsuleReachable,
  hasDoor,
  NO_DOOR_REASON,
  NOT_ANSWERING_REASON,
  readMachineCapsules,
  type CapsuleRecord,
  type MachineCapsules,
} from "./capsuleRegistry.js";
import { hasTerminal, NO_TERMINAL_MESSAGE } from "./cliFlags.js";
import { SlashRegistry } from "./components/commandRegistry.js";
import { loadConfig } from "./config.js";
// Imported for their registration: the folder-skills and skill-artifacts providers
// join the slash registry when these modules load.
import "./folderSkills.js";
import "./skillArtifacts.js";
import { formatAge, formatFormationsList } from "./formationView.js";
import { murCannotListLines } from "./murCannotList.js";
import { PromptHistory } from "./promptHistory.js";
import { Terminal, TUI } from "./tui/index.js";
import { stripTurnReminder } from "./turnReminder.js";
import { stripUntrustedFence } from "./untrustedFence.js";
import { errorMessage, line } from "./util.js";

interface AttachCliIo {
  stdin: { isTTY?: boolean };
  stdout: NodeJS.WritableStream & { isTTY?: boolean };
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
}

const ATTACH_USAGE = `Usage
  $ nexus attach              List the capsules running on this machine
  $ nexus attach <session>    Open a window on one: @1, a ses_ id, or its last 4 or more characters
`;

/** How many capsules are asked for their first prompt at once. */
const PROMPTS_AT_ONCE = 8;
const PROMPT_WIDTH = 60;

/** The exit code to end with. Once a window is open it never resolves: `App` exits the process. */
export async function runAttachCli(argv: string[], io: AttachCliIo): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout.write(ATTACH_USAGE);
    return 0;
  }
  if (argv.length > 1 || argv.some((arg) => arg.startsWith("-"))) {
    io.stderr.write(ATTACH_USAGE);
    return 2;
  }
  const [address] = argv;
  const rerun = address === undefined ? "nexus attach" : `nexus attach ${address}`;

  let machine: MachineCapsules;
  try {
    machine = await readMachineCapsules();
  } catch (err) {
    const lines = murCannotListLines(err, rerun);
    if (lines === undefined) throw err;
    line(io.stderr, [`${rerun} needs the capsules running on this machine, and cannot list them.`, ...lines].join("\n"));
    return 1;
  }
  return address === undefined ? list(machine, io) : openWindow(address, machine, io);
}

async function list(machine: MachineCapsules, io: AttachCliIo): Promise<number> {
  const teams = machine.formations.filter((f) => f.members.length > 0);
  const ordered = inMurOrder(machine.capsules.values());
  const standalone = ordered.filter((record) => record.formationId === undefined);
  const now = new Date();

  const rows = await mapAtMost(PROMPTS_AT_ONCE, standalone, async (record) => {
    const row = capsuleRow(record, ordered.indexOf(record) + 1, now);
    // One listed as unreachable is never dialled.
    const reason = listedUnreachable(record);
    if (reason !== undefined) return `${row}  unreachable: ${reason}`;
    if (!(await capsuleReachable(record))) return `${row}  unreachable: ${NOT_ANSWERING_REASON}`;
    return `${row}  ${promptText(await firstPromptOf(record))}`;
  });

  if (rows.length === 0) {
    rows.push(teams.length > 0 ? "No capsule outside a team is running on this machine." : "No capsule is running on this machine.");
  }
  if (teams.length > 0) rows.push("", ...formatFormationsList(teams));
  line(io.stdout, rows.join("\n"));
  return 0;
}

async function openWindow(address: string, machine: MachineCapsules, io: AttachCliIo): Promise<number> {
  const refuse = (message: string, code = 1): number => {
    line(io.stderr, `nexus attach: ${message}`);
    return code;
  };

  const found = resolveCapsuleAddress(address, machine.capsules.values());
  if (found.kind === "refused") {
    refuse(found.message);
    const ordered = inMurOrder(machine.capsules.values());
    const now = new Date();
    for (const record of found.candidates) {
      const reason = listedUnreachable(record);
      const mark = reason === undefined ? "" : `  unreachable: ${reason}`;
      line(io.stderr, `  ${capsuleRow(record, ordered.indexOf(record) + 1, now)}${mark}`);
    }
    return 1;
  }

  const { record } = found;
  const { sessionId, formationId } = record;
  if (formationId !== undefined) {
    const member = record.formationMember ?? "an unnamed member";
    return refuse(`${sessionId} is ${member} of team ${formationId}. To watch or steer it: nexus --formation ${formationId}`);
  }
  const cannot = (reason: string) => refuse(`${sessionId} cannot be attached to: ${reason}`);
  if (!hasDoor(record)) return cannot(NO_DOOR_REASON);
  if (record.status === "unreachable" || !(await capsuleReachable(record))) return cannot("it is not answering");

  if (!hasTerminal(io.stdin, io.stdout)) {
    line(io.stderr, NO_TERMINAL_MESSAGE);
    return 2;
  }

  let join: JoinPlan;
  try {
    join = await planJoin(record);
  } catch (err) {
    return refuse(`could not read what ${sessionId} is working on: ${errorMessage(err).split("\n")[0]}`);
  }

  const config = loadConfig();
  const tui = new TUI(new Terminal());
  tui.start();
  const app = new App(tui, {
    attach: attachTarget(record),
    leaveOnly: true,
    join,
    resume: join.resume,
    workdir: record.workdir,
    config,
    promptHistory: new PromptHistory(record.workdir),
    slashRegistry: new SlashRegistry({ cwd: record.workdir, home: os.homedir(), env: io.env, config }),
  });
  tui.addChild(app.root);
  tui.requestRender();
  return new Promise<number>(() => {});
}

/** Why the listing itself says a capsule cannot be reached, or undefined when it lists it as running with a door. */
function listedUnreachable(record: CapsuleRecord): string | undefined {
  if (!hasDoor(record)) return NO_DOOR_REASON;
  return record.status === "unreachable" ? NOT_ANSWERING_REASON : undefined;
}

function capsuleRow(record: CapsuleRecord, ordinal: number, now: Date): string {
  return [
    `@${ordinal}`,
    record.sessionId,
    `${record.capsuleName}@${record.capsuleVersion}`,
    record.workdir,
    formatAge(new Date(record.startedAt), now),
  ].join("  ");
}

/** A first prompt on one line, cut to {@link PROMPT_WIDTH} characters. */
function promptText(prompt: string | undefined): string {
  const text = stripTurnReminder(stripUntrustedFence(prompt ?? ""))
    // A prompt is text someone typed: no control character of it reaches the terminal.
    .replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ")
    .trim();
  if (text === "") return "(no recorded prompt)";
  const chars = [...text];
  return chars.length > PROMPT_WIDTH ? `${chars.slice(0, PROMPT_WIDTH - 1).join("")}…` : text;
}

/** `run` over every item, at most `limit` at a time, results in the items' order. */
async function mapAtMost<T, R>(limit: number, items: readonly T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const at = next++;
      results[at] = await run(items[at]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
