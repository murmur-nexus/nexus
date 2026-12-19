// Every user-facing word for a wait nexus runs on a person's behalf.
//
// "Trigger" is a working name. The command word, the slash name, the folder name and
// every message that names the thing come from this module and nowhere else, so a
// rename touches one file. tests/triggers.noun.test.ts holds every other file under
// src/ to that.

import path from "node:path";

const NOUN = "trigger";
const NOUN_PLURAL = "triggers";
/** The word after `nexus` in a shell, and after `/` in the window. */
export const COMMAND_WORD = NOUN;

/** Relative to the work folder. */
export const TRIGGER_DIR = path.join(".nexus", NOUN_PLURAL);
/** Where a tool that is not the shell asks a window for one: relative to the work folder. */
export const INBOX_DIR = path.join(TRIGGER_DIR, "inbox");
/** The inbox as a manifest scope: relative to the work folder, always written with `/`. */
export const INBOX_SCOPE = INBOX_DIR.split(path.sep).join("/");
/** The default artifact a capsule asks a window to wait with, published from murmur-artifacts v0.46.0. */
export const TOOL_ARTIFACT = `murmur/tool-nexus-${NOUN}` as const;

/**
 * The section of a new capsule's instructions.md that tells the model to ask Nexus to wait,
 * with the tool named the way the model calls it. Ends without a blank line.
 */
export function capsuleInstructionsSection(toolName: string): string {
  return `## Waiting for something

When you are asked to wait for something, watch for it or act once it has happened,
ask Nexus to wait with \`${toolName}\`: do not sleep, poll or loop yourself. Call
\`list\` before \`add\`. Every ${NOUN} you add waits for the developer's approval in
the Nexus window unless Nexus is set to approve without asking; the answer to \`add\`
says which. Say it is not running until they approve it only when the answer says it
awaits approval. Its check runs on the host, outside this capsule, and a ${NOUN} lives
only while a Nexus window is open on this folder.
`;
}
/** The first line of every file: what it is, and what editing it does. */
export const FILE_COMMENT = `# nexus ${NOUN} file: state, not source. A hand edit makes it wait for a person's approval again.`;
/** The approval key's file name under `~/.nexus/`. */
export const KEY_FILE_NAME = `${NOUN}-approval.key`;
/** Overrides the approval key's path (tests set it per file). */
export const KEY_FILE_ENV = `NEXUS_${NOUN.toUpperCase()}_KEY_FILE`;
/** What the seal's HMAC covers, before the record's canonical JSON. */
export const SEAL_CONTEXT = `nexus-${NOUN}-approval/1\n`;

/** The saved-config key and settings-row key of the approval setting. */
export const APPROVAL_SETTING_KEY = `${NOUN}Approval` as const;
export const APPROVAL_SETTING_LABEL = "Trigger approval";
export const APPROVAL_ASK_HINT = `in a contained session a ${NOUN} waits until you approve it; an unconfined one never asks`;
export const APPROVAL_SKIP_HINT = "no ask in a contained session either: its capsule can start commands on this host";
/** Said on the settings row when the session is unconfined, so the setting is not what applies. */
export const UNCONFINED_APPROVAL_HINT = `this session runs unconfined, so ${NOUN_PLURAL} start without approval; the setting applies to contained sessions`;

export function triggerId(n: number): string {
  return `t${n}`;
}

// ── The slash entry and help ──────────────────────────────────────────────────

export const SLASH_DESCRIPTION = `Wait for a command to succeed; one line above the prompt shows the wait`;
export const SLASH_ARGUMENT_HINT = "add|list|show|cancel|renew|approve|refuse";
export const NOT_IN_THIS_WINDOW = `${NOUN_PLURAL} are not offered in this window`;

/** Where a check runs, said wherever a command can be added. */
const RUNS_WHERE = "a check runs on this host, as you, with the environment and credentials of the nexus window or transit daemon that runs it";
/** What an `--unconfined` capsule can do with the approval key. */
const UNCONFINED_KEY_NOTE = "a capsule launched --unconfined runs as you and can read the approval key, so it can approve its own requests";

/** The `nexus --help` lines, already indented for the Usage block. */
export const HELP_LINES = [
  `    $ nexus ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--wake <prompt>] [--scope project|session] [-w <dir>] (--until <command> | -- <command>)`,
  `                               Ask for a wait in <dir> until <command> exits 0; a person approves it in a nexus window`,
  `    $ nexus ${COMMAND_WORD} add [--for <d>] [--label <text>] [--wake <prompt>] [--scope project|session] [-w <dir>] (--every <d> | --cron "<expr>" | --at <time>)`,
  `                               Ask for one on a clock; --wake <prompt> wakes the capsule that approved it`,
  `    $ nexus ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [<action>] (--card <card> --reaches <stage> | [--card <card>] --on-event <name>)`,
  `                               Ask for one that reads a Transit board until a card reaches a stage, or an event is recorded`,
  `                               <action>: --wake <prompt>, or --transit-event <name> [--event-card <card>] (on any add: records the event on a card)`,
  `    $ nexus ${COMMAND_WORD} list|show <id>|cancel <id> [--yes] [-w <dir>]   List, show or cancel the ${NOUN_PLURAL} of <dir>, with no window open`,
  `                               ${RUNS_WHERE[0].toUpperCase()}${RUNS_WHERE.slice(1)}.`,
].join("\n");

/** What every usage block says of the event action, and of a board source. */
const EVENT_USAGE_NOTE = "--transit-event <name> [--event-card <card>] records a domain event on a card of the board in --project (the work folder by default) when it fires";
const BOARD_SOURCE_NOTE = "a board source reads that board every 30s (5s to 1h) for 8h (1m to 24h)";

export const USAGE = [
  `usage: ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] (--until <command> | -- <command>)`,
  `       ${COMMAND_WORD} add [--for <d>] [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] (--every <d> | --cron "<expr>")`,
  `       ${COMMAND_WORD} add [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] --at <time>`,
  `       ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] --card <card> --reaches <stage>`,
  `       ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--card <card>] --on-event <name>`,
  `       ${COMMAND_WORD} list | show <id> | cancel <id> [--yes] | renew <id> [--for <d>] | approve <id> | refuse <id>`,
  `       durations are <n>s, <n>m or <n>h; <time> is HH:MM, "YYYY-MM-DD HH:MM" or +<d>`,
  `       --scope project (the default) keeps running while a window or the transit daemon runs for this folder; session ends with this window`,
  `       ${EVENT_USAGE_NOTE}; ${BOARD_SOURCE_NOTE}`,
  `       a check runs on this host, as you, with the environment and credentials of the window or transit daemon that runs it; ${UNCONFINED_KEY_NOTE}`,
].join("\n");

export const CLI_USAGE = [
  `usage: nexus ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] [-w <dir>] (--until <command> | -- <command>)`,
  `       nexus ${COMMAND_WORD} add [--for <d>] [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] [-w <dir>] (--every <d> | --cron "<expr>")`,
  `       nexus ${COMMAND_WORD} add [--label <text>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [--scope project|session] [-w <dir>] --at <time>`,
  `       nexus ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [-w <dir>] --card <card> --reaches <stage>`,
  `       nexus ${COMMAND_WORD} add [--every <d>] [--for <d>] [--label <text>] [--project <dir>] [--wake <prompt> | --transit-event <name> [--event-card <card>]] [-w <dir>] [--card <card>] --on-event <name>`,
  `       nexus ${COMMAND_WORD} list | show <id> | cancel <id> [--yes]   [-w <dir>]`,
  `       renew, approve and refuse happen in a nexus window: /${COMMAND_WORD} renew <id> [--for <d>]`,
  `       durations are <n>s, <n>m or <n>h; <time> is HH:MM, "YYYY-MM-DD HH:MM" or +<d>; -w defaults to the current directory`,
  `       an add is a request: it waits until a person approves it in a nexus window open on <dir>`,
  `       --scope project (the default) runs while a nexus window is open on <dir> or a transit daemon runs for it; session ends with the window that approves it`,
  `       ${EVENT_USAGE_NOTE}, as nexus transit event does by hand, acting as the person who approves it; ${BOARD_SOURCE_NOTE}`,
  `       ${RUNS_WHERE}; ${UNCONFINED_KEY_NOTE}`,
].join("\n");

// ── Parse errors ──────────────────────────────────────────────────────────────
//
// None of these holds a usage block: whoever takes the command appends the usage of the
// place it was typed in (USAGE in the window, CLI_USAGE in a shell) when the parser asks.

export function usageUnknownSubcommand(word: string): string {
  return `unknown ${COMMAND_WORD} subcommand "${word}"`;
}
export function usageUnknownOption(option: string): string {
  return `unknown option ${option}`;
}
export function usageMissingValue(option: string): string {
  return `${option} needs a value`;
}
export function usageDuration(option: string, min: string, max: string, got: string): string {
  return `${option} takes a duration from ${min} to ${max}, written <n>s, <n>m or <n>h (got "${got}")`;
}
export function usageLabelTooLong(max: number): string {
  return `--label is at most ${max} characters`;
}
export const USAGE_LABEL_EMPTY = "--label may not be empty";
export const USAGE_NO_SEPARATOR = `the command goes after --until or " -- ": ${COMMAND_WORD} add [options] --until <command>, or ${COMMAND_WORD} add [options] -- <command>`;
export const USAGE_COMMAND_TWICE = "give the command once: --until <command> or -- <command>";
export const USAGE_NO_COMMAND = `the command is empty: ${COMMAND_WORD} add [options] --until <command>, or ${COMMAND_WORD} add [options] -- <command>`;
export const USAGE_COMMAND_NUL = "the command may not hold a NUL character";
export function usageCommandTooLong(max: number): string {
  return `the command is at most ${max} bytes`;
}
export function usageNeedsId(sub: string): string {
  return `${COMMAND_WORD} ${sub} needs an id, like t1`;
}
export function usageExtra(sub: string, extra: string): string {
  return `${COMMAND_WORD} ${sub} takes nothing more (got "${extra}")`;
}
export const USAGE_UNCLOSED_QUOTE = "a quote is not closed";

// ── Answers ───────────────────────────────────────────────────────────────────

export function noSuchTrigger(id: string): string {
  return `no ${NOUN} ${id} in this window`;
}
export function alreadyEnded(id: string, state: string): string {
  return `${id} is already ${state}`;
}
export function notAwaitingApproval(id: string, state: string): string {
  return `${id} is not awaiting approval (it is ${state})`;
}
export function liveLimit(max: number): string {
  return `this window already holds ${max} live ${NOUN_PLURAL}; cancel one first (/${COMMAND_WORD} list)`;
}
export function awaitingLimit(max: number): string {
  return `${max} ${NOUN_PLURAL} already await approval in this window; nothing more is taken until one is answered`;
}
export const WINDOW_CLOSING = `this window is closing; no ${NOUN} is taken`;
export function approveInWindow(id: string): string {
  return `approve ${id} in the nexus window: /${COMMAND_WORD} approve ${id}`;
}
export function refuseInWindow(id: string): string {
  return `refuse ${id} in the nexus window: /${COMMAND_WORD} refuse ${id}`;
}
export const NO_TRIGGERS = `no ${NOUN_PLURAL} in this window`;
export function addedLine(id: string, label: string, every: string, ends: string): string {
  return `added ${NOUN} ${id} · ${label} · every ${every} · ends ${ends}`;
}
export function requestedLine(id: string): string {
  return `${NOUN} ${id} awaits approval in the nexus window: a person types /${COMMAND_WORD} approve ${id}`;
}
export function cancelledLine(id: string, label: string): string {
  return `cancelled ${NOUN} ${id} · ${label}`;
}
/** A cancel without --yes, where nobody can be asked: what the shell prints, and the window's cue to ask. */
export function cancelNeedsYes(id: string, label: string): string {
  return `cancel ${NOUN} ${id} · ${label}? nothing was cancelled; pass --yes to cancel it without a terminal`;
}
/** The window's one-key question, in the input's place. */
export function cancelQuestionKey(id: string, label: string): string {
  return `Cancel ${NOUN} ${id} · ${label}? y to cancel · any other key to keep it waiting`;
}
/** The question a shell at a terminal asks before it reads a line. */
export function cancelQuestionLine(id: string, label: string): string {
  return `Cancel ${NOUN} ${id} · ${label}? [y/N] `;
}
/** The window's answer to any key but `y`. */
export function keptLine(id: string, label: string): string {
  return `${NOUN} ${id} · ${label} keeps waiting; nothing was cancelled`;
}
/** A shell's answer to anything but yes at its `[y/N]`. */
export function cancelNotConfirmed(id: string): string {
  return `nothing was cancelled; ${id} keeps waiting`;
}
export function approvedLine(id: string, label: string): string {
  return `approved ${NOUN} ${id} · ${label} · its first check runs now`;
}
export function refusedLine(id: string, label: string): string {
  return `refused ${NOUN} ${id} · ${label} · it never ran`;
}
export function lapsedLine(id: string, label: string, within: string): string {
  return `${NOUN} ${id} · ${label} lapsed: nobody approved it within ${within}; it never ran`;
}
export function cliWorkdirMissing(dir: string): string {
  return `${dir} is not a folder`;
}

// ── The strip, the blocks and the record views ───────────────────────────────

export function awaitingApprovalStrip(id: string): string {
  return `awaiting approval: /${COMMAND_WORD} approve ${id}`;
}
export function moreLiveStrip(n: number): string {
  return `+${n} more · /${COMMAND_WORD} list`;
}
export const FIRED_TITLE = `${NOUN} fired`;
export const EXPIRED_TITLE = `${NOUN} ended at its deadline without firing`;
export function approvalTitle(id: string): string {
  return `${NOUN} ${id}: something in the work folder asks to run a command on this host`;
}
export const APPROVAL_WHERE = "It runs on this host, as you, outside the capsule, with the environment of the nexus window or transit daemon that runs it.";
export const APPROVAL_NOTHING_YET = "Nothing runs until you approve it.";
export function approvalAnswers(id: string): string {
  return `approve: /${COMMAND_WORD} approve ${id}\nrefuse:  /${COMMAND_WORD} refuse ${id}`;
}

// ── Clock sources (`--at`, `--cron`, `--every` with no command) ──────────────

/** The six forms of `add`, for a missing or doubled source. */
const ADD_FORMS = [
  `${COMMAND_WORD} add [options] --every <d> -- <command>`,
  `${COMMAND_WORD} add [options] --every <d>`,
  `${COMMAND_WORD} add [options] --at <time>`,
  `${COMMAND_WORD} add [options] --cron "<expr>"`,
  `${COMMAND_WORD} add [options] --card <card> --reaches <stage>`,
  `${COMMAND_WORD} add [options] [--card <card>] --on-event <name>`,
].join(", ");
export const USAGE_NO_SOURCE = `say when it fires, in one of six forms: ${ADD_FORMS}`;
export function usageTwoSources(a: string, b: string): string {
  return `give one source, not both ${a} and ${b}: ${ADD_FORMS}`;
}
export function usageClockWithCommand(option: string): string {
  return `${option} is a clock and takes no command (no -- <command> and no --until): ${ADD_FORMS}`;
}
export const USAGE_AT_FOR = "--at takes no --for: it lasts until its time";
export function usageEveryWithCommand(got: string): string {
  return `--every with a command takes a duration from 1s to 1h; without a command (a clock) it takes 1m to 24h (got "${got}")`;
}
export function usageEveryClock(got: string): string {
  return `--every without a command is a clock and takes a duration from 1m to 24h; with -- <command> it takes 1s to 1h (got "${got}")`;
}
export function usageClockFor(got: string): string {
  return `--for of a repeating clock takes a duration from 1m to 24h, 8h by default (got "${got}")`;
}
export function usageAt(got: string): string {
  return `--at takes HH:MM, YYYY-MM-DD HH:MM, YYYY-MM-DDTHH:MM or +<d>, after now and at most 24h from now (got "${got}")`;
}
export function usageAtRange(got: string, when: string): string {
  return `--at must fall after now and at most 24h from now (got "${got}", which is ${when})`;
}
export function usageCronFields(got: string): string {
  return `--cron takes five fields, minute hour day-of-month month day-of-week, like "0 9 * * 1-5" (got "${got}")`;
}
export function usageCronMacro(got: string): string {
  return `--cron takes no macro like ${got}; write the five fields, like "0 9 * * *"`;
}
export function usageCronField(field: string, range: string, got: string): string {
  return `--cron ${field} takes ${range}, as *, numbers, a-b, lists with , and steps with / (got "${got}")`;
}
export function usageCronNeverDue(expr: string, deadline: string): string {
  return `--cron "${expr}" is not due before its deadline ${deadline}; give a longer --for or another expression`;
}
export function usageEveryNeverDue(every: string, deadline: string): string {
  return `--every ${every} is not due before its deadline ${deadline}; give a longer --for`;
}
export const USAGE_WAKE_EMPTY = "--wake needs a prompt: it may not be empty";
export const USAGE_WAKE_NUL = "--wake may not hold a NUL character";
export function usageWakeTooLong(max: number): string {
  return `--wake is at most ${max} bytes`;
}

/** A clock source in words: `every 5m`, `at 17:00`, `cron 0 9 * * 1-5`. */
export function everyWords(every: string): string {
  return `every ${every}`;
}
export function atWords(time: string): string {
  return `at ${time}`;
}
export function cronWords(expr: string): string {
  return `cron ${expr}`;
}
/** The cron source with its zone, as `show` and the approval block print it. */
export function cronZoneWords(expr: string, tz: string): string {
  return `cron ${expr} (${tz})`;
}
export const COMMAND_SOURCE_WORDS = "command";
export function nextWords(time: string): string {
  return `next ${time}`;
}
export function endsWords(time: string): string {
  return `ends ${time}`;
}
export function firesWords(n: number): string {
  return `${n} ${n === 1 ? "fire" : "fires"}`;
}
export const WAKES_EACH_FIRE = "wakes the model each fire";
export const WAKES_ONCE = "wakes the model once";
export const WAKES = "wakes the model";
export const WAKES_LIST = "wakes";
export const WAKE_HELD_STRIP = "wake held";
/** A person's clock add: `details` is the source, next and end, and what a fire wakes, as the strip says them. */
export function addedClockLine(id: string, label: string, details: string): string {
  return details === "" ? `added ${NOUN} ${id} · ${label}` : `added ${NOUN} ${id} · ${label} · ${details}`;
}
export const REACHED_DEADLINE_TITLE = `${NOUN} reached its deadline`;
export function firedTimes(n: number): string {
  return `fired ${n} ${n === 1 ? "time" : "times"}`;
}
export function neverFired(source: string): string {
  return `${source} · it never came due`;
}
export function dueRanLine(due: string, ran: string): string {
  return `due ${due} · ran ${ran}`;
}
export function lateWords(late: string): string {
  return `(${late} late)`;
}
export function approvalClockTitle(id: string): string {
  return `${NOUN} ${id}: something in the work folder asks for a ${NOUN} on a clock`;
}
export const APPROVAL_CLOCK_WHERE = "Nothing happens until you approve it.";
export const WAKE_COST_REPEATING = "wakes the capsule each time it fires; each wake is a model turn";
export const WAKE_COST_ONCE = "wakes the capsule once";
export const TELLS_PERSON = "tells you when it fires; nothing reaches the capsule";

// ── Waking the capsule ───────────────────────────────────────────────────────
//
// A wake message opens with the prefix "[trigger: <label>] ", built from NOUN below so a
// rename renames it. The prefix is a label for the reader, not proof of where a message
// came from: nothing in nexus reads a message's text to decide that.

const WAKE_PREFIX_OPEN = `[${NOUN}: `;

/** `[<noun>: <label>]`, with `]` as `)` and line breaks as spaces inside the brackets. */
export function wakePrefix(label: string): string {
  return `${WAKE_PREFIX_OPEN}${label.replace(/\]/g, ")").replace(/\r\n|\r|\n/g, " ")}]`;
}
/** The last line of a wake message. */
export function wakeFiredLine(id: string, ran: string, due: string, event: string, late = ""): string {
  return `${id} fired at ${ran} (due ${due})${late}: ${event}`;
}
export function wakeEventCommand(n: number, command: string, lastOutput: string | null): string {
  const check = `check ${n} of \`${command}\` exited 0`;
  return lastOutput ? `${check}. Last output: ${lastOutput}` : check;
}
export function wakeEventEvery(n: number, every: string): string {
  return `fire ${n}, every ${every}`;
}
export function wakeEventCron(n: number, expr: string): string {
  return `fire ${n}, cron ${expr}`;
}
export function wakeEventAt(time: string): string {
  return `due at ${time}`;
}
/** The dim note under a wake's row. */
export function wakeRowNote(fire: number, due: string, ran: string): string {
  return `fire ${fire} · due ${due} · ran ${ran}`;
}
export function wakeHeldBusy(id: string, label: string): string {
  return `${id} ${label}: wake held until the capsule's response ends`;
}
export function wakeHeldSafety(id: string, label: string): string {
  return `${id} ${label}: wake held, the capsule is asking you a safety check`;
}
export function wakeAnsweredLine(line: string, id: string): string {
  return `↳ ${line} · answered the capsule's question · ${id}`;
}
export const HELD_BUSY_DETAIL = "the capsule's response is running";
export const HELD_SAFETY_DETAIL = "the capsule is asking a safety check";
export function startedTaskDetail(taskId: string): string {
  return `started task ${taskId}`;
}
export function answeredTaskDetail(taskId: string): string {
  return `answered task ${taskId}`;
}
export function coalescedDetail(older: number, newer: number): string {
  return `fire ${older} replaced by fire ${newer}`;
}
export function endedDetail(reason: string): string {
  return `the capsule has ended (${reason})`;
}
export function refusedDetail(reason: string): string {
  return `the capsule refused it: ${reason}`;
}
export function failedDetail(reason: string): string {
  return `it could not be sent: ${reason}`;
}
/** The history detail of a waiting wake dropped because the person cancelled its trigger. */
export const TRIGGER_CANCELLED_DETAIL = `the ${NOUN} was cancelled`;
/** The history detail of a wake trigger ended because its capsule did. */
export const CAPSULE_ENDED_DETAIL = "the capsule ended";
export function wakeEndedTitle(id: string, label: string, reason: string): string {
  return `${NOUN} ${id} ${label} fired, and nothing was sent: the capsule has ended (${reason})`;
}
export const WAKE_SAVED = "Its message is saved: start nexus in this folder and press ↑ to send it to a new capsule.";
/** The error screen's launch-warning title for each wake not sent. */
export const WAKE_ENDED_SCREEN_TITLE = `A ${NOUN} could not wake the capsule`;
export function wakeRefusedTitle(id: string, label: string): string {
  return `${NOUN} ${id} ${label} fired, and the capsule would not take its message`;
}
export function wakeNotSentDetail(reason: string, repeating: boolean): string {
  return repeating ? `${reason}\nNothing was sent. It keeps running; its next fire tries again.` : `${reason}\nNothing was sent.`;
}

// ── /loop ─────────────────────────────────────────────────────────────────────

export const LOOP_WORD = "loop";
export const LOOP_DESCRIPTION = "Wake the capsule on a clock, or once a command succeeds (each clock wake costs a model turn)";
export const LOOP_ARGUMENT_HINT = "<interval> [until <command>:] <prompt>";
export const LOOP_NOT_HERE = `/${LOOP_WORD} needs a window that runs its own capsule`;
export const LOOP_USAGE = [
  `/${LOOP_WORD} <interval> <prompt>`,
  `    wakes the capsule with <prompt> every <interval> (1m to 24h). Each wake is a model turn and costs tokens.`,
  `/${LOOP_WORD} <interval> until <command>: <prompt>`,
  `    runs <command> every <interval> (1s to 1h) without the model, and wakes the capsule once when it exits 0. The cheaper way to wait.`,
  `options before <interval>: --for <d> (until 8h by default, 30m with until; at most 24h), --label <text>, --scope session|project (session by default: it ends with this window)`,
  `see every loop: /${COMMAND_WORD} list · stop one: /${COMMAND_WORD} cancel <id>`,
].join("\n");
export const LOOP_NO_INTERVAL = `/${LOOP_WORD} needs an interval and a prompt`;
export function loopBadInterval(got: string): string {
  return `/${LOOP_WORD} takes an interval written <n>s, <n>m or <n>h (got "${got}")`;
}
export function loopClockInterval(got: string): string {
  return `a plain /${LOOP_WORD} wakes the model each time, so its interval is 1m to 24h (got "${got}"); to check more often, use until <command>:`;
}
export function loopUntilInterval(got: string): string {
  return `/${LOOP_WORD} … until checks its command every 1s to 1h (got "${got}")`;
}
export const LOOP_NO_PROMPT = `/${LOOP_WORD} needs a prompt after the interval`;
export const LOOP_UNTIL_NO_COLON = `/${LOOP_WORD} … until needs ": " between the command and the prompt: /${LOOP_WORD} <interval> until <command>: <prompt>`;
export const LOOP_UNTIL_NO_COMMAND = `/${LOOP_WORD} … until needs a command before ": "`;
export function loopUnknownOption(option: string): string {
  return `/${LOOP_WORD} takes --for, --label and --scope before the interval (got "${option}")`;
}
export function loopStartedClock(id: string, every: string, ends: string, cheaperEvery: string): string {
  return `${id} loops every ${every} until ${ends} · each fire wakes the model (a turn, and its tokens) · cheaper: /${LOOP_WORD} ${cheaperEvery} until <command>: <prompt> · stop: /${COMMAND_WORD} cancel ${id}`;
}
export function loopStartedUntil(id: string, every: string, ends: string): string {
  return `${id} checks every ${every} without the model and wakes it once · ends ${ends} · stop: /${COMMAND_WORD} cancel ${id}`;
}
export function loopUntilLabel(command: string): string {
  return `until ${command}`;
}

// ── The work folder's store, its key, and who runs what ──────────────────────

export function usageScope(got: string): string {
  return `--scope takes project or session (got "${got}")`;
}
export function folderRefused(dir: string): string {
  return `${dir} is a link or not a folder`;
}
export function notOffered(reason: string): string {
  return `${NOT_IN_THIS_WINDOW}: ${reason}`;
}
export function keyRefusedNotFile(file: string): string {
  return `the approval key ${file} is a link or not a regular file`;
}
export function keyRefusedMode(file: string, mode: string): string {
  return `the approval key ${file} is readable or writable by others (mode ${mode}); it must be 0600`;
}
export function keyRefusedContent(file: string): string {
  return `the approval key ${file} does not hold 64 hex digits`;
}
export function keyInsideWorkdir(file: string): string {
  return `the approval key ${file} is inside this work folder, which the capsule can write`;
}
export function noSuchTriggerIn(id: string, dir: string): string {
  return `no ${NOUN} ${id} in ${dir}`;
}
export function noTriggersIn(dir: string): string {
  return `no ${NOUN_PLURAL} in ${dir}`;
}
/** A shell's add. */
export function requestedInFolder(id: string, dir: string): string {
  return `${NOUN} ${id} awaits approval: a person types /${COMMAND_WORD} approve ${id} in a nexus window open on ${dir}`;
}
/** The answer to an add a window approves without asking (see the `triggerApproval` setting). */
export function addedAutoApproved(id: string, dir: string): string {
  return `${NOUN} ${id} added in ${dir}: this nexus window approves it without asking, so it starts within a moment`;
}
export function busyFolder(dir: string): string {
  return `the ${NOUN} folder ${dir} is busy; try again`;
}

// The inbox's answers.
export function malformedRequest(reason: string): string {
  return `the ${NOUN} request cannot be read: ${reason}`;
}
/** An inbox request that names another board: the window would read it before anyone approved anything. */
export function projectNotFromInbox(): string {
  return `--project is not taken from the ${NOUN} inbox: a request reads only this work folder's board; give --project to nexus ${COMMAND_WORD} add in the capsule's shell instead`;
}

/** History details. */
export function claimedByWindow(pid: number): string {
  return `nexus window pid ${pid}`;
}
export function claimedByDaemon(pid: number): string {
  return `transit daemon pid ${pid}`;
}
export const RELEASED_WINDOW_CLOSED = "the window closed";
export const RELEASED_DAEMON_STOPPED = "the transit daemon stopped";
export const WINDOW_GONE_DETAIL = "its window is gone";
export const DEADLINE_PASSED_UNRUN = "its deadline passed while no process ran it";
export const NOT_RUNNING_HERE_DETAIL = "the capsule that asked is not running in this window";

/** The first project add in a window says this once. */
export const PROJECT_SCOPE_NOTICE = `project ${NOUN_PLURAL} keep their place when this window closes: they run while a nexus window is open on this folder or a transit daemon runs for it, and pause otherwise`;

// `list`: who runs each one.
export const RUN_BY_THIS_WINDOW = "run by this window";
function onHost(host: string | null): string {
  return host ? ` on ${host}` : "";
}
export function runByWindow(pid: number | null, host: string | null): string {
  return `run by a nexus window${pid !== null ? ` (pid ${pid})` : ""}${onHost(host)}`;
}
export function runByDaemon(pid: number | null, host: string | null): string {
  return `run by the transit daemon${pid !== null ? ` (pid ${pid})` : ""}${onHost(host)}`;
}
export const PAUSED_PROJECT = "paused: no nexus window is open on this folder and no transit daemon runs for it";
export const PAUSED_SESSION = "paused: the window that owns it is gone; the next runner ends it";
export function changedOutside(id: string): string {
  return `changed outside nexus · not run · approve again: /${COMMAND_WORD} approve ${id}`;
}
export function awaitsInWindow(id: string): string {
  return `awaits approval in a nexus window: /${COMMAND_WORD} approve ${id}`;
}
export function unreadableLine(id: string, reason: string): string {
  return `${id} · unreadable: ${reason} · not run`;
}

// The strip's suffixes.
export const STRIP_RUN_BY_DAEMON = "run by the daemon";
export const STRIP_RUN_BY_WINDOW = "run by another window";
export const STRIP_PAUSED = "paused";
export const STRIP_CHANGED = "changed outside nexus";
export function renewHint(id: string): string {
  return `renew: /${COMMAND_WORD} renew ${id}`;
}
export function nearDeadlineLine(id: string, label: string, ends: string, left: string): string {
  return `${id} ${label} ends at ${ends}, in ${left} · ${renewHint(id)}`;
}

// The approval block of a record whose seal does not verify.
export function changedTitle(id: string): string {
  return `${NOUN} ${id} was changed outside nexus: it does not run until you approve it again`;
}

// Renewal.
export function renewedDetail(ends: string): string {
  return `ends ${ends}`;
}
export function renewedLine(id: string, label: string, ends: string): string {
  return `renewed ${NOUN} ${id} · ${label} · ends ${ends}`;
}
export function renewEnded(id: string, state: string): string {
  return `${id} is already ${state}; add it again`;
}
export function renewAwaiting(id: string): string {
  return `${id} awaits approval; approve it first`;
}
export function renewChanged(id: string): string {
  return `${id} was changed outside nexus; approve it first: /${COMMAND_WORD} approve ${id}`;
}
export function renewAt(id: string, time: string): string {
  return `${id} fires at ${time}; an --at ${NOUN} has no deadline to renew`;
}
export function renewInWindow(id: string): string {
  return `renew ${id} in a nexus window: /${COMMAND_WORD} renew ${id}`;
}
export function renewForRange(min: string, max: string, got: string): string {
  return `--for of this ${NOUN} takes a duration from ${min} to ${max} (got "${got}")`;
}

// Late fires.
export function lateFireLine(late: string, missed: number): string {
  return missed > 1 ? `late by ${late} · ${missed} due times missed while no process ran it · fired once` : `late by ${late} · fired once`;
}
export function lateWakeWords(late: string, missed: number): string {
  return missed > 1 ? `, late by ${late}, ${missed} due times missed` : `, late by ${late}`;
}
export function lateShowWords(late: string, missed: number): string {
  return missed > 1 ? `(late by ${late}, ${missed} missed)` : `(late by ${late})`;
}

// What a window shows when it opens, and wakes that waited in the file.
export const CATCH_UP_HEADER = `while no window showed this folder's ${NOUN_PLURAL}:`;
export function wakeNotHereTitle(id: string, label: string, late: string | null): string {
  return `${NOUN} ${id} ${label} fired${late ? ` (late by ${late})` : ""}, and nothing was sent: ${NOT_RUNNING_HERE_DETAIL}`;
}
export const WAKE_SAVED_HERE = "Its message is saved: press ↑ to send it to this capsule.";

// The transit daemon's lines.
export function daemonWatching(dir: string): string {
  return `${NOUN_PLURAL}: watching ${dir}`;
}
export function daemonFired(id: string, label: string, detail: string | null): string {
  return `${NOUN} ${id} · ${label}: fired${detail ? ` (${detail})` : ""}`;
}
export function daemonExpired(id: string, label: string): string {
  return `${NOUN} ${id} · ${label}: reached its deadline`;
}
export function daemonChanged(id: string, label: string): string {
  return `${NOUN} ${id} · ${label}: changed outside nexus, not run`;
}
export function daemonRefused(reason: string): string {
  return `warning: no ${NOUN_PLURAL} are run: ${reason}`;
}
export function wakeUndeliveredLine(id: string, label: string, detail: string | null): string {
  return `${id} ${label}: a wake was not sent${detail ? `: ${detail}` : ""}`;
}

// ── Transit boards: a board source, and the transit-event action ─────────────

// Usage errors.
export const USAGE_REACHES_NO_CARD = "--reaches needs --card <card>: the card whose stage it waits for";
export const USAGE_TWO_ACTIONS = "give one action: --wake <prompt> or --transit-event <name>";
export const USAGE_EVENT_NO_CARD = "--transit-event needs a card: --event-card <card>, or --card <card>";
export const USAGE_EVENT_CARD_ALONE = "--event-card names the card of --transit-event";
export const USAGE_CARD_ALONE = "--card names the card of --reaches, --on-event or --transit-event";
export const USAGE_PROJECT_ALONE = "--project names the board of --reaches, --on-event or --transit-event";
export function usageEmpty(option: string): string {
  return `${option} may not be empty`;
}
export function usageEventName(got: string): string {
  return `an event name is lowercase letters, digits and -, starting with a letter (got "${got}")`;
}
export function usageBoardEvery(got: string): string {
  return `--every of a board source takes a duration from 5s to 1h (got "${got}")`;
}
export function usageBoardFor(got: string): string {
  return `--for of a board source takes a duration from 1m to 24h, 8h by default (got "${got}")`;
}

// Refusals at add.
export function noCardOnBoard(ref: string, dir: string): string {
  return `no card ${ref} on the board at ${dir}`;
}
export function notAStage(stage: string, file: string, stages: readonly string[]): string {
  return `"${stage}" is not a stage of the preset ${file}; its stages are ${stages.join(", ")}`;
}

// Default labels.
export function reachesLabel(n: number, stage: string): string {
  return `card ${n} reaches ${stage}`;
}
export function onEventLabel(name: string, n: number | null): string {
  return n === null ? `"${name}" on any card` : `"${name}" on card ${n}`;
}

// The add answer.
export function boardAddedLine(id: string, label: string, every: string, ends: string): string {
  return `added ${NOUN} ${id} · ${label} · checks the board every ${every} · ends ${ends}`;
}
/** What a transit-event action adds to the add answer, `list` and `show`. */
export function recordsWords(name: string, n: number): string {
  return `records "${name}" on card ${n}`;
}
/** The strip's short form of a transit-event action. */
export function recordsStrip(name: string): string {
  return `→ ${name}`;
}
export function effectConfirms(n: number, stage: string, to: string | null): string {
  return `it can confirm card ${n}'s wait in ${stage} and ${to === null ? "complete it there" : `move it on to ${to}`}`;
}
export function effectRaises(name: string, n: number): string {
  return `the preset lists "${name}" under domain_events.needs_human: it raises a person on card ${n}`;
}
export function effectNothing(file: string, name: string): string {
  return `nothing in the preset ${file} names "${name}": no stage's confirmed_by and no domain_events.needs_human entry`;
}

// Readings of a board source: `lastOutput`, and the change line.
export function cardInStage(n: number, stage: string): string {
  return `card ${n} is in ${stage}`;
}
export function cardArchived(n: number): string {
  return `card ${n} is archived`;
}
export function cardGone(n: number): string {
  return `card ${n} is no longer on the board`;
}
export function noEventYet(name: string, n: number | null): string {
  return n === null ? `no "${name}" on any card yet` : `no "${name}" on card ${n} yet`;
}
export function boardUnreadable(message: string): string {
  return `could not read the board: ${message}`;
}
/** The `changed` history detail of a card that moved. */
export function cardMoved(n: number, from: string, to: string): string {
  return `card ${n} moved from ${from} to ${to}`;
}
/** The change line's tail of a card that moved. */
export function cardNowIn(n: number, to: string, from: string): string {
  return `card ${n} is now in ${to} (was in ${from})`;
}
/** The change detail and line tail of any other reading that changed. */
export function readingChanged(now: string, was: string): string {
  return `${now} (was: ${was})`;
}

// The fire.
export function reachedLine(n: number, title: string, stage: string, check: number): string {
  return `card ${n} · ${title} reached ${stage} (check ${check})`;
}
export function eventSeenLine(name: string, n: number, eventId: string, actor: string | null): string {
  return `"${name}" was recorded on card ${n} (${eventId})${actor ? ` by ${actor}` : ""}`;
}
/** The first line `nexus transit event` prints, rebuilt from the history of a fire another runner wrote. */
export function recordedLine(name: string, n: number, eventId: string): string {
  return `recorded "${name}" on card ${n} (${eventId})`;
}
export function eventRecordedDetail(eventId: string, n: number): string {
  return `${eventId} on card ${n}`;
}
export function nothingRecorded(message: string): string {
  return `nothing was recorded: ${message}`;
}
export function recordByHand(command: string): string {
  return `record it by hand: ${command}`;
}
function shellWord(word: string): string {
  return /^[A-Za-z0-9_\-./:@%+=,]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;
}
/** The command a person types to record the event a fire stands for. */
export function byHandEventCommand(name: string, n: number, project: string): string {
  return `nexus transit event ${shellWord(name)} --card ${n} --project ${shellWord(project)}`;
}
/** Who a fire's event is recorded as: the person's name, then the ${NOUN}. */
export function eventActor(user: string | null, id: string): string {
  return user ? `${user} via nexus ${COMMAND_WORD} ${id}` : `nexus ${COMMAND_WORD} ${id}`;
}
/** The event's `--reason` and `--note`: which ${NOUN}, and what fired it. */
export function eventNote(id: string, label: string, event: string): string {
  return `${NOUN} ${id} · ${label}: ${event}`;
}

// The approval block.
export function approvalEventTitle(id: string): string {
  return `${NOUN} ${id}: something in the work folder asks to record an event on a Transit board`;
}
export function approvalBoardTitle(id: string): string {
  return `${NOUN} ${id}: something in the work folder asks to watch a Transit board`;
}
export function approvalEffectConfirms(n: number, stage: string, to: string | null): string {
  return `That can confirm card ${n}'s wait in ${stage} and ${to === null ? "complete it there" : `move it on to ${to}`}.`;
}
export function approvalEffectRaises(name: string, n: number): string {
  return `That raises a person on card ${n}: the preset lists "${name}" under domain_events.needs_human.`;
}
export function approvalEffectNothing(name: string): string {
  return `Nothing in the board's preset names "${name}": it confirms no wait and raises no one.`;
}
export const APPROVAL_BOARD_WHERE = "Reading the board runs nothing; nothing happens until you approve it.";

// The transit daemon.
export function daemonRecorded(id: string, label: string, line: string): string {
  return `${NOUN} ${id} · ${label}: ${line}`;
}
export function daemonNotRecorded(id: string, label: string, message: string): string {
  return `${NOUN} ${id} · ${label}: ${nothingRecorded(message)}`;
}
