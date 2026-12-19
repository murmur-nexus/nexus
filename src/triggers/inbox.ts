// The inbox: how a tool that is not the Node shell asks a nexus window for a wait, by
// writing one small JSON file into `<work folder>/.nexus/<words>/inbox/`. The window
// takes each request by renaming it, answers it as `nexus <word>` would (the same exit
// code and lines), and writes the answer beside it. Protocol v1 is INBOX_PROTOCOL below
// and docs/content/reference/trigger-inbox.md, which a test holds to it.
//
// The folder is the capsule's to write, so nothing in it is trusted:
// - the folder is pinned (src/triggers/pinnedFolder.ts), so a link swapped in for it,
//   or for a request or an answer, never makes the window read, write, rename or delete
//   anything outside it;
// - only names that match the protocol's five patterns are touched;
// - a request that is a link, not a regular file, has another name, or is too large is
//   removed without an answer;
// - a request that does not parse is answered with a fixed reason, and no byte of it
//   reaches an answer beyond a field or op name of plain letters;
// - an add is written unsealed, awaiting a person's `/<word> approve`.
//
// Only a window reads the inbox, never the transit daemon, and it never makes the inbox:
// the writer does. Nothing here reaches the capsule or the model.

import path from "node:path";

import { realBoardDeps, type TriggerBoardDeps } from "./board.js";
import { PinnedFolder } from "./pinnedFolder.js";
import { actOnShellRequest, isShellAnswer, parseShellRequest, type ShellAnswer } from "./shell.js";
import type { TriggerStore } from "./store.js";
import { INBOX_DIR, malformedRequest } from "./words.js";
import { errorMessage } from "../util.js";

/** The history `by` of what the inbox writes. */
export const INBOX_RUNNER_ID = "inbox";

export const INBOX_LIMITS = { requestMaxBytes: 16384, leftoverMaxAgeMs: 60_000, requestsPerScan: 8 } as const;

/** Structured add fields, in the order structuredToArgv gives their flags. */
const ADD_FIELDS = ["every", "for", "label", "at", "cron", "wake", "scope", "reaches", "onEvent", "card", "transitEvent", "eventCard", "until"] as const;
type AddField = (typeof ADD_FIELDS)[number];

const FLAG_OF: Record<AddField, string> = {
  every: "--every",
  for: "--for",
  label: "--label",
  at: "--at",
  cron: "--cron",
  wake: "--wake",
  scope: "--scope",
  reaches: "--reaches",
  onEvent: "--on-event",
  card: "--card",
  transitEvent: "--transit-event",
  eventCard: "--event-card",
  until: "--until",
};

/** Each flag the structured form can give, and its field: `--` and `--until` are both `until`. */
export const STRUCTURED_FIELDS: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(ADD_FIELDS.map((field) => [FLAG_OF[field], field])),
  "--": "until",
  "--yes": "yes",
});

/** `add` options neither form takes from the inbox. */
export const LEFT_OUT_FLAGS: readonly string[] = Object.freeze(["--project"]);

/** Protocol v1, as data: the code reads its names, limits and ops from here. */
export const INBOX_PROTOCOL = {
  v: 1,
  folder: INBOX_DIR.split(path.sep).join("/"),
  rid: "^[0-9a-f]{16}$",
  files: {
    requestTmp: "<rid>.tmp",
    request: "<rid>.json",
    taken: "<rid>.taken",
    answerTmp: "<rid>.answer.tmp",
    answer: "<rid>.answer.json",
  },
  limits: { requestMaxBytes: INBOX_LIMITS.requestMaxBytes, leftoverMaxAgeMs: INBOX_LIMITS.leftoverMaxAgeMs, requestsPerScan: INBOX_LIMITS.requestsPerScan },
  request: {
    argv: ["v", "argv"],
    ops: {
      add: ["until", "every", "for", "label", "at", "cron", "wake", "scope", "reaches", "onEvent", "card", "transitEvent", "eventCard"],
      list: [],
      show: ["id"],
      cancel: ["id", "yes"],
    },
    leftOut: ["--project", "--workdir"],
  },
  answer: ["v", "exit", "out", "err"],
  exits: { "0": "done", "1": "refused", "2": "usage or malformed" },
} as const;

type Op = keyof typeof INBOX_PROTOCOL.request.ops;

/** A structured request, as readInboxRequest checked it. */
type StructuredRequest =
  | ({ v: 1; op: "add" } & Partial<Record<AddField, string>>)
  | { v: 1; op: "list" }
  | { v: 1; op: "show"; id?: string }
  | { v: 1; op: "cancel"; id?: string; yes?: boolean };

/** The argv a structured request stands for: its fields as the shell's flags, in a fixed order. */
export function structuredToArgv(body: StructuredRequest): string[] {
  switch (body.op) {
    case "add": {
      const argv = ["add"];
      for (const field of ADD_FIELDS) {
        const value = body[field];
        if (typeof value === "string") argv.push(FLAG_OF[field], value);
      }
      return argv;
    }
    case "list":
      return ["list"];
    case "show":
      return body.id === undefined ? ["show"] : ["show", body.id];
    case "cancel":
      return [...(body.id === undefined ? ["cancel"] : ["cancel", body.id]), ...(body.yes === true ? ["--yes"] : [])];
  }
}

const NAME = /^[A-Za-z]{1,32}$/;

/** `<what> <name>` when the name is plain letters, else `<what>` alone: nothing else of a request is echoed. */
function named(what: string, name: unknown): string {
  return typeof name === "string" && NAME.test(name) ? `${what} ${name}` : what;
}

/** A request's bytes as the argv it stands for, or the fixed reason it cannot be read. */
export function readInboxRequest(bytes: Uint8Array): { argv: string[] } | { malformed: string } {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { malformed: "not UTF-8" };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { malformed: "not JSON" };
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { malformed: "not a JSON object" };
  const obj = body as Record<string, unknown>;
  if (!Object.hasOwn(obj, "v") || obj.v !== 1) return { malformed: "v is not 1" };
  const hasArgv = Object.hasOwn(obj, "argv");
  const hasOp = Object.hasOwn(obj, "op");
  if (hasArgv && hasOp) return { malformed: "give argv or op, not both" };
  if (!hasArgv && !hasOp) return { malformed: "no argv and no op" };

  if (hasArgv) {
    for (const key of Object.keys(obj)) {
      if (!(INBOX_PROTOCOL.request.argv as readonly string[]).includes(key)) return { malformed: named("unknown field", key) };
    }
    const argv = obj.argv;
    if (!Array.isArray(argv)) return { malformed: "argv is not a list of words" };
    if (argv.length === 0) return { malformed: "argv is empty" };
    if (!argv.every((word) => typeof word === "string")) return { malformed: "argv is not a list of words" };
    return { argv: [...(argv)] };
  }

  const op = obj.op;
  if (typeof op !== "string" || !Object.hasOwn(INBOX_PROTOCOL.request.ops, op)) return { malformed: named("unknown op", op) };
  const fields = INBOX_PROTOCOL.request.ops[op as Op] as readonly string[];
  for (const key of Object.keys(obj)) {
    if (key === "v" || key === "op") continue;
    if (!fields.includes(key)) return { malformed: named("unknown field", key) };
  }
  for (const field of fields) {
    if (!Object.hasOwn(obj, field)) continue;
    const value = obj[field];
    if (field === "yes") {
      if (typeof value !== "boolean") return { malformed: "yes is not true or false" };
    } else if (typeof value !== "string") {
      return { malformed: `${field} is not text` };
    }
  }
  return { argv: structuredToArgv(obj as unknown as StructuredRequest) };
}

/** Which of the five patterns a name is, and its rid; null for any other name. */
function kindOf(name: string): { rid: string; kind: keyof typeof INBOX_PROTOCOL.files } | null {
  const m = /^([0-9a-f]{16})(\.tmp|\.json|\.taken|\.answer\.tmp|\.answer\.json)$/.exec(name);
  if (!m) return null;
  const kind = ({ ".tmp": "requestTmp", ".json": "request", ".taken": "taken", ".answer.tmp": "answerTmp", ".answer.json": "answer" } as const)[
    m[2] as ".tmp" | ".json" | ".taken" | ".answer.tmp" | ".answer.json"
  ];
  return { rid: m[1], kind };
}

function fileName(kind: keyof typeof INBOX_PROTOCOL.files, rid: string): string {
  return INBOX_PROTOCOL.files[kind].replace("<rid>", rid);
}

/** The inbox's parts under the work folder. */
const INBOX_PARTS = INBOX_DIR.split(path.sep);

export interface TriggerInboxOptions {
  workdir: string;
  store: TriggerStore;
  now: () => number;
  /** How an add's board part is checked; Transit's own paths by default (built on first use). */
  board?: TriggerBoardDeps;
  /**
   * Asked of each add once it is written awaiting approval. True: the window approves it
   * itself (it has noted the id), and the answer says so. Absent: only a person approves.
   */
  autoApprove?: (id: string) => boolean;
  /** @internal Test seams. `fileNow`: the clock leftovers' mtimes are compared with; Date.now by default. */
  internals?: {
    procFd?: boolean;
    afterPin?: () => void;
    beforeTake?: (name: string) => void;
    afterTake?: (name: string) => void;
    fileNow?: () => number;
  };
}

function errorText(err: unknown): string {
  return errorMessage(err);
}

/** One window's reader of its work folder's inbox. */
export class TriggerInbox {
  private readonly workdir: string;
  private running: Promise<void> | null = null;
  private stopped = false;
  private boardDeps: TriggerBoardDeps | null;

  constructor(private readonly options: TriggerInboxOptions) {
    this.workdir = path.resolve(options.workdir);
    this.boardDeps = options.board ?? null;
  }

  /** One pass over the inbox. Never throws; a call while one runs gets that run's promise; nothing after stop(). */
  poll(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) return this.running;
    const run = this.pass()
      .catch(() => {
        // The folder changed under the pass; the next one looks again.
      })
      .finally(() => {
        if (this.running === run) this.running = null;
      });
    this.running = run;
    return run;
  }

  /** No poll does anything after this. A pass under way finishes the request it holds. */
  stop(): void {
    this.stopped = true;
  }

  private get board(): TriggerBoardDeps {
    this.boardDeps ??= realBoardDeps();
    return this.boardDeps;
  }

  private async pass(): Promise<void> {
    const internals = this.options.internals ?? {};
    const opened = PinnedFolder.open(this.workdir, INBOX_PARTS, { create: false, internals: { procFd: internals.procFd, afterPin: internals.afterPin } });
    if (!(opened instanceof PinnedFolder)) return;
    const pin = opened;
    try {
      const names = pin.readdir().sort();
      const fileNow = (internals.fileNow ?? Date.now)();
      const requests: string[] = [];
      for (const name of names) {
        const kind = kindOf(name);
        if (!kind) continue;
        if (this.sweepIfOld(pin, name, fileNow)) continue;
        if (kind.kind === "request") requests.push(kind.rid);
      }
      for (const rid of requests.slice(0, INBOX_PROTOCOL.limits.requestsPerScan)) {
        if (this.stopped) return;
        await this.take(pin, rid);
      }
    } finally {
      pin.close();
    }
  }

  /** Removes a leftover older than the limit; true when it was removed (or is gone). */
  private sweepIfOld(pin: PinnedFolder, name: string, fileNow: number): boolean {
    let stat;
    try {
      stat = pin.lstat(name);
    } catch {
      return false;
    }
    if (stat === null) return true;
    if (fileNow - stat.mtimeMs <= INBOX_PROTOCOL.limits.leftoverMaxAgeMs) return false;
    this.remove(pin, name, stat.isDirectory());
    return true;
  }

  private remove(pin: PinnedFolder, name: string, directory: boolean): void {
    try {
      if (directory) pin.rmdirEmpty(name);
      else pin.unlink(name);
    } catch {
      // gone already, or the folder went away
    }
  }

  private async take(pin: PinnedFolder, rid: string): Promise<void> {
    const internals = this.options.internals ?? {};
    const request = fileName("request", rid);
    const taken = fileName("taken", rid);
    internals.beforeTake?.(request);
    try {
      pin.rename(request, taken);
    } catch {
      // Another window took it, or it cannot be taken.
      return;
    }
    internals.afterTake?.(request);
    const bytes = pin.readSmall(taken, INBOX_PROTOCOL.limits.requestMaxBytes, { singleLink: true });
    if (bytes === null) return;
    if (!Buffer.isBuffer(bytes)) {
      let directory = false;
      try {
        directory = pin.lstat(taken)?.isDirectory() ?? false;
      } catch {
        // the folder went away
      }
      this.remove(pin, taken, directory);
      return;
    }
    this.remove(pin, taken, false);
    const answer = await this.answer(bytes);
    this.writeAnswer(pin, rid, answer);
  }

  private async answer(bytes: Buffer): Promise<ShellAnswer> {
    const read = readInboxRequest(bytes);
    if ("malformed" in read) return { exit: 2, out: [], err: [malformedRequest(read.malformed)] };
    try {
      const parsed = parseShellRequest(read.argv, { now: this.options.now(), fromInbox: true });
      if (isShellAnswer(parsed)) return parsed;
      return await actOnShellRequest(parsed, {
        workdir: this.workdir,
        store: this.options.store,
        now: this.options.now,
        by: INBOX_RUNNER_ID,
        board: this.board,
        projectBase: this.workdir,
        confirm: null,
        ...(this.options.autoApprove ? { autoApprove: this.options.autoApprove } : {}),
      });
    } catch (err) {
      return { exit: 1, out: [], err: [errorText(err)] };
    }
  }

  /** tmp, fsync, rename; any failure drops the answer. */
  private writeAnswer(pin: PinnedFolder, rid: string, answer: ShellAnswer): void {
    const tmp = fileName("answerTmp", rid);
    const body = JSON.stringify({ v: INBOX_PROTOCOL.v, exit: answer.exit, out: answer.out, err: answer.err }) + "\n";
    try {
      try {
        pin.unlink(tmp);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      pin.createExclusive(tmp, body, 0o644);
      pin.rename(tmp, fileName("answer", rid));
    } catch {
      // dropped: the writer times out
    }
  }
}
