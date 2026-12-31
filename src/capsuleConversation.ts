// What a window joining a capsule that is already running needs to know: which conversation
// to continue, where its saved turns are, and which of the tasks the door will replay are
// already on screen. The capsule's door is asked about its tasks, murmur about its record,
// and nexus's own files about what a window saved. Nothing here writes.

import fs from "node:fs";
import path from "node:path";
import { listTasks, type TaskSnapshot } from "murmur-sdk-ts";

import { capsuleUrl, hasDoor, type CapsuleRecord } from "./capsuleRegistry.js";
import { getConversation, SessionNotFoundError, type Conversation } from "./client.js";
import { conversationToMessages } from "./components/conversationToMessages.js";
import { historyDir } from "./historyFiles.js";
import { loadOpenTurns } from "./openTurns.js";
import { presentationHistoryMessages, presentationHistorySummary } from "./presentationHistory.js";
import type { ResumeOptions } from "./App.js";
import type { ResumableSession } from "./sessionCatalog.js";
import type { Message } from "./state.js";
import { errorMessage } from "./util.js";

export interface JoinPlan {
  /** The conversation to continue. Absent when the capsule has run no task. */
  readonly resume?: ResumeOptions;
  /** The folder whose nexus-history files this window reads and writes. */
  readonly historyWorkdir: string;
  /** Ended tasks whose replayed events are not drawn. */
  readonly skip: ReadonlySet<string>;
  /** Ended turns of this conversation that nothing on disk holds. */
  readonly missing: number;
  /** Said at the top of the window, in order. */
  readonly notices: readonly string[];
  /** Whether some task of the capsule had not ended when the window joined. */
  readonly running: boolean;
}

export interface JoinOptions {
  /** Keep this conversation, whatever the door lists as newest. */
  readonly contextId?: string;
  /** Default: the capsule's work folder, or its parent (see `historyWorkdirFor`). */
  readonly historyWorkdir?: string;
}

const NO_TASK_NOTICE =
  "This capsule has run no task yet, so there is no history. What you send starts a new conversation.";

function noHistoryNotice(folder: string): string {
  return `No history of this conversation is saved in ${folder}. What follows is only what the capsule still holds of its recent work.`;
}

function partialHistoryNotice(folder: string, missing: number): string {
  return (
    `Part of this conversation is not saved in ${folder}: ${missing} of its turns. ` +
    "Those the capsule still holds follow, without the messages that started them."
  );
}

function recordUnreadNotice(err: unknown): string {
  return `nexus could not read murmur's record of this conversation: ${errorMessage(err).split("\n")[0]}`;
}

function otherConversationNotice(contextId: string): string {
  return (
    "This capsule has run more than one conversation, and this window continues the most recent. " +
    `To open the other: nexus --resume ${contextId}`
  );
}

/** How often a plan is rebuilt while tasks keep ending under it. */
const MAX_REREADS = 3;
/** How long `nexus attach` waits for one capsule's first prompt. */
const FIRST_PROMPT_TIMEOUT_MS = 2000;

const ENDED_STATES: ReadonlySet<string> = new Set(["completed", "failed", "canceled", "rejected"]);

const ended = (task: TaskSnapshot): boolean => ENDED_STATES.has(task.status.state);

/** The conversation of the most recently changed task that names one; `tasks` is in the door's order. */
export function newestContext(tasks: readonly TaskSnapshot[]): string | undefined {
  return tasks.find((task) => task.contextId)?.contextId;
}

function hasHistoryFiles(workdir: string, contextId: string): boolean {
  const { dir, safeId } = historyDir(workdir, contextId);
  return ["presentation-history.json", "open-turns.json"].some((name) => fs.existsSync(path.join(dir, `${safeId}-${name}`)));
}

/**
 * The folder whose history files belong to a capsule working in `workdir`. A plain
 * `mur run` in `<dir>` works in `<dir>/workdir`, and a nexus window opened on it from
 * `<dir>` saves under `<dir>`.
 */
function historyWorkdirFor(workdir: string, contextId: string): string {
  if (path.basename(workdir) !== "workdir" || hasHistoryFiles(workdir, contextId)) return workdir;
  const parent = path.dirname(workdir);
  return hasHistoryFiles(parent, contextId) ? parent : workdir;
}

function tasksOf(record: CapsuleRecord & { readonly url: string }, signal?: AbortSignal): Promise<TaskSnapshot[]> {
  // Read off the record itself: the token is non-enumerable and never copied.
  const token = record.doorToken;
  return listTasks(capsuleUrl(record.url), undefined, {
    ...(token ? { token } : {}),
    ...(signal ? { signal } : {}),
  });
}

/** murmur's record of a conversation, or undefined where it holds no message of it. */
async function recordedConversation(contextId: string): Promise<Conversation | undefined> {
  try {
    const conversation = await getConversation(contextId);
    return conversation.messages.length > 0 ? conversation : undefined;
  } catch (err) {
    if (err instanceof SessionNotFoundError) return undefined;
    throw err;
  }
}

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

async function buildPlan(
  record: CapsuleRecord & { readonly url: string },
  opts: JoinOptions,
): Promise<{ plan: JoinPlan; taskCount: number }> {
  let tasks = await tasksOf(record);
  const running = () => tasks.some((task) => !ended(task));
  const contextId = opts.contextId ?? newestContext(tasks);
  if (contextId === undefined) {
    const plan: JoinPlan = {
      historyWorkdir: opts.historyWorkdir ?? record.workdir,
      skip: new Set(),
      missing: 0,
      notices: [NO_TASK_NOTICE],
      running: running(),
    };
    return { plan, taskCount: tasks.length };
  }

  const endedHere = (): Set<string> =>
    new Set(tasks.filter((task) => task.contextId === contextId && ended(task)).map((task) => task.id));

  let conversation: Conversation | undefined;
  let recordNotice: string | undefined;
  let historyWorkdir: string;
  let saved: Message[];
  let openIds: Set<string>;
  // A task that ends between the listing and the reads would be drawn twice or not at all,
  // so the reads are repeated until no task of this conversation ended under them.
  for (let reread = 0; ; reread++) {
    const before = endedHere();
    conversation = undefined;
    recordNotice = undefined;
    try {
      conversation = await recordedConversation(contextId);
    } catch (err) {
      recordNotice = recordUnreadNotice(err);
    }
    historyWorkdir = opts.historyWorkdir ?? historyWorkdirFor(record.workdir, contextId);
    saved = presentationHistoryMessages(historyWorkdir, contextId) ?? [];
    openIds = new Set(loadOpenTurns(historyWorkdir, contextId, saved).map((turn) => turn.taskId));
    tasks = await tasksOf(record);
    if (reread >= MAX_REREADS || sameIds(before, endedHere())) break;
  }

  const savedIds = new Set(saved.flatMap((m) => (m.role === "agent" ? [m.taskId] : [])));
  const skip = new Set(
    tasks
      .filter((task) => ended(task) && (task.contextId !== contextId || conversation !== undefined || savedIds.has(task.id)))
      .map((task) => task.id),
  );
  const missing = [...endedHere()].filter((id) => !skip.has(id) && !openIds.has(id)).length;

  const notices = recordNotice === undefined ? [] : [recordNotice];
  if (missing > 0) {
    const nothing = conversation === undefined && saved.length === 0 && openIds.size === 0;
    notices.push(nothing ? noHistoryNotice(historyWorkdir) : partialHistoryNotice(historyWorkdir, missing));
  }
  const plan: JoinPlan = {
    resume: { sessionId: record.sessionId, contextId, ...(conversation ? { conversation } : {}) },
    historyWorkdir,
    skip,
    missing,
    notices,
    running: running(),
  };
  return { plan, taskCount: tasks.length };
}

/** What a window joining `record` needs. Rejects when its door cannot list its tasks. */
export async function planJoin(
  record: CapsuleRecord & { readonly url: string },
  opts: JoinOptions = {},
): Promise<JoinPlan> {
  return (await buildPlan(record, opts)).plan;
}

async function readFirstPrompt(record: CapsuleRecord, signal: AbortSignal): Promise<string | undefined> {
  if (!hasDoor(record)) return undefined;
  const contextId = newestContext(await tasksOf(record, signal));
  if (contextId === undefined) return undefined;
  let conversation: Conversation | undefined;
  try {
    conversation = await recordedConversation(contextId);
  } catch {
    conversation = undefined;
  }
  const first = conversation ? conversationToMessages(conversation).find((m) => m.role === "user") : undefined;
  if (first?.role === "user" && first.text.trim() !== "") return first.text.trim();
  return presentationHistorySummary(historyWorkdirFor(record.workdir, contextId), contextId)?.firstPrompt;
}

/**
 * The first prompt of the conversation {@link planJoin} would continue. Never rejects:
 * any failure, and no answer within two seconds, is `undefined`.
 */
export async function firstPromptOf(record: CapsuleRecord): Promise<string | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(undefined);
    }, FIRST_PROMPT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readFirstPrompt(record, controller.signal).catch(() => undefined), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The plan for `--resume` or `--continue` reattaching to `record`, with the history of the
 * folder nexus runs in. Undefined when the door cannot list its tasks or has run none:
 * the reattach then goes on the session as the catalog names it. `named` is what the
 * person typed; a `ctx_` id keeps that conversation.
 */
export async function reattachPlan(
  record: CapsuleRecord & { readonly url: string },
  session: ResumableSession,
  opts: { readonly workdir: string; readonly named?: string },
): Promise<JoinPlan | undefined> {
  let built: { plan: JoinPlan; taskCount: number };
  try {
    built = await buildPlan(record, {
      historyWorkdir: opts.workdir,
      ...(opts.named?.startsWith("ctx_") ? { contextId: opts.named } : {}),
    });
  } catch {
    return undefined;
  }
  const { plan, taskCount } = built;
  if (taskCount === 0 || !plan.resume) return undefined;
  return {
    ...plan,
    // The header names the row the person chose.
    resume: { ...plan.resume, sessionId: session.sessionId },
    notices:
      plan.resume.contextId === session.contextId
        ? plan.notices
        : [...plan.notices, otherConversationNotice(session.contextId)],
  };
}
