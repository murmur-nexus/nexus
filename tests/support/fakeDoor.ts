// A stand-in murmur door for tests: a loopback HTTP server answering the agent card and
// the JSON-RPC methods nexus asks of a capsule, public or authenticated. Modeled on
// murmur-sdk-ts's own src/capsule/fakeDoor.testsupport.ts, which the SDK package does
// not ship, so it cannot be imported from here.
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeDoorOptions {
  sessionId: string;
  /** The card's `name`, which an authenticated door's `www-authenticate` names as its realm. Default "fake". */
  capsuleName?: string;
  /** Absent: a public door. Set: an authenticated door accepting exactly this bearer token. */
  token?: string;
  /** JSON-RPC method → scope. A valid token asking one of these methods gets 403 insufficient_scope naming that scope. */
  forbid?: Record<string, string>;
  /** The credential an `insufficient_scope` message names. Default "operator". */
  credentialName?: string;
  /**
   * Set: `ListTasks` answers these, in murmur's v1.0 wire shape and in the order given (the
   * most recently changed first), filtered by `params.status` and `statusTimestampAfter`
   * before paging, as murmur's door filters. Absent: `ListTasks` is not found, as before.
   */
  tasks?: readonly FakeDoorTask[];
  /**
   * Set: `SendMessage` answers this JSON-RPC error instead of a submitted task. murmur's door
   * refuses a message with `-32602` (for example one naming a waiting task in another
   * `contextId`) or `-32603` (one it accepted and could not hand to the session) —
   * agent-card.md#errors.
   */
  sendMessageError?: { code: number; message: string };
  /**
   * The wire state of the task `SendMessage` submits, read per message (a function may change
   * it between messages). Default `TASK_STATE_SUBMITTED`. `GetTask` answers each stored task's
   * state. `TASK_STATE_REJECTED` is what a standing capsule with a full queue answers, and, as
   * murmur's door does, such a task is never stored, so `GetTask` on its id answers `-32001`.
   */
  sendMessageState?: string | (() => string);
  /** True: each `SendMessage` gets its own task id, `tsk_1`, `tsk_2`, …. Default: every task is `tsk_1`. */
  distinctTaskIds?: boolean;
  /** Listen on this port of 127.0.0.1, so a door can come back at the same address. Default: a random port. */
  port?: number;
  /** Stream frames, already encoded (see {@link statusFrame} and friends), sent after a watch's `connection-ack`. */
  watchFrames?: readonly string[];
  /** True: a watch stays open after its frames until `endWatch()` or `close()`, with no `capsule-closed`. */
  holdWatch?: boolean;
  /** The member's effective `lifecycle.conversation`, as a watch's `connection-ack` carries it. Default "stateless". */
  conversationMode?: string;
  /**
   * Images `GET /attachments/<task-id>/<sha256>` serves, as murmur's door does
   * (streaming-protocol.md#attachment-bytes): 200 with the bytes; 401 on an authenticated
   * door without the right token; 404 for an unknown task or hash; 405 for any method but GET.
   */
  attachments?: readonly FakeDoorAttachment[];
  /**
   * True: each `SendMessage` the door accepts writes a {@link promptFrame} to every held watch
   * before it answers, and before it waits on `holdSend()`. A message naming a task is an
   * `answer` under that task, which the door then answers with; a refused or rejected message
   * writes none. Absent: no prompt is written.
   */
  prompts?: boolean;
}

/** One image the door serves. */
export interface FakeDoorAttachment {
  taskId: string;
  bytes: Uint8Array;
  mediaType: string;
  /** The hash it is served under. Default: the bytes' own sha256; set another to serve mismatched bytes. */
  sha256?: string;
}

/** The sha256 of `bytes`, as an attachment names it. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The `attachments` entry an artifact frame carries for `attachment`. */
export function attachmentEntry(attachment: FakeDoorAttachment): Record<string, unknown> {
  const sha256 = attachment.sha256 ?? sha256Hex(attachment.bytes);
  return {
    mediaType: attachment.mediaType,
    sizeBytes: attachment.bytes.byteLength,
    sha256,
    url: `/attachments/${attachment.taskId}/${sha256}`,
  };
}

/** One task as `ListTasks` lists it. */
export interface FakeDoorTask {
  id: string;
  contextId?: string;
  /** A `TASK_STATE_*` wire name. */
  state: string;
  /** `status.timestamp`, RFC 3339. Absent: the task carries none. */
  timestamp?: string;
  /** An input-required task's question, carried as the `prompt` artifact. */
  prompt?: string;
}

export interface FakeDoorRequest {
  httpMethod: string;
  path: string;
  rpcMethod?: string;
  authorization?: string;
  /** The request's JSON-RPC `params`, as sent. */
  params?: Record<string, unknown>;
}

export interface FakeDoor {
  /** "http://127.0.0.1:<port>" */
  url: string;
  requests: FakeDoorRequest[];
  /** Replaces what `ListTasks` answers from now on. */
  setTasks(tasks: readonly FakeDoorTask[]): void;
  /** Writes `frame` to every held watch. */
  pushWatch(frame: string): void;
  /** Holds every `SendMessage` answer from now until the returned release is called. */
  holdSend(): () => void;
  /** Ends every held watch: with a `capsule-closed` frame first when `closed`, else just ends the stream. */
  endWatch(opts?: { closed?: boolean }): void;
  /** How many watch connections have closed, from either end. */
  watchesClosed(): number;
  close(): Promise<void>;
}

const STREAM_URI = "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1";
const DOOR_URI = "https://docs.murmur.nexus/reference/agent-card/#murmur-door-v1";
const CAPSULE_URI = "https://docs.murmur.nexus/reference/agent-card/#murmur-capsule-v1";

/** The door extension's `params.methods` on a public door, in the order murmur's agent-card.md (door extension) lists them. */
export const DOOR_METHODS: readonly string[] = [
  "SendMessage",
  "SendStreamingMessage",
  "murmur.WatchSession",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "SubscribeToTask",
  "murmur.StopSession",
];

/** The scope a `murmur.WatchSession` request needs: murmur names each scope after the method it reaches. */
export const WATCH_SCOPE = "murmur.WatchSession";

function capsuleExtension(sessionId: string): Record<string, unknown> {
  return { uri: CAPSULE_URI, required: false, params: { sessionId, tools: [], shell: true, network: true, planes: [] } };
}

/**
 * The card `GET /.well-known/agent-card.json` answers: an authenticated door's names no
 * session. An authenticated door lists the public door's methods, then `GetExtendedAgentCard`.
 */
function publicCard(authenticated: boolean, sessionId: string, capsuleName: string): Record<string, unknown> {
  const extensions: Record<string, unknown>[] = [
    {
      uri: DOOR_URI,
      required: false,
      params: { methods: authenticated ? [...DOOR_METHODS, "GetExtendedAgentCard"] : [...DOOR_METHODS], peerTasks: false },
    },
    { uri: STREAM_URI, required: false },
  ];
  if (!authenticated) extensions.push(capsuleExtension(sessionId));
  const card: Record<string, unknown> = {
    name: capsuleName,
    version: "0.1.0",
    description: "a fake murmur door",
    supportedInterfaces: [{ url: "http://127.0.0.1/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: authenticated, extensions },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [],
  };
  if (authenticated) {
    card.securitySchemes = { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } };
    card.securityRequirements = [{ schemes: { bearer: { list: [] } } }];
  }
  return card;
}

/** What `GetExtendedAgentCard` answers: the public card with the capsule extension added. */
function extendedCard(sessionId: string, capsuleName: string): Record<string, unknown> {
  const card = publicCard(true, sessionId, capsuleName);
  const caps = card.capabilities as { extensions: Record<string, unknown>[] };
  caps.extensions = [...caps.extensions, capsuleExtension(sessionId)];
  return card;
}

const sessionFrame = (payload: Record<string, unknown>) => ({
  message: {
    messageId: `msg_${String(payload.frame)}`,
    role: "ROLE_AGENT",
    parts: [{ mediaType: "text/plain", text: String(payload.frame) }],
    metadata: { [STREAM_URI]: payload },
  },
});

function sse(result: unknown): string {
  return `data: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result })}\n\n`;
}

/** A watch frame: `taskId`'s status, as murmur streams it. `prompt` is an input-required task's question. */
export function statusFrame(taskId: string, state: string, prompt?: string): string {
  const status: Record<string, unknown> = { state };
  if (prompt !== undefined) {
    status.message = { messageId: `msg_${taskId}_prompt`, role: "ROLE_AGENT", parts: [{ text: prompt, mediaType: "text/plain" }] };
  }
  return sse({ statusUpdate: { taskId, contextId: "ctx_team", status } });
}

/** A watch frame carrying one of murmur's stream frames (`text`, `tool-call-started`, …) for `taskId`. */
function taskStreamFrame(taskId: string, payload: Record<string, unknown>): string {
  return sse({
    statusUpdate: {
      taskId,
      contextId: "ctx_team",
      status: { state: "TASK_STATE_WORKING" },
      metadata: { [STREAM_URI]: payload },
    },
  });
}

/** A watch frame: the message a client sent `taskId`, as murmur's `task-prompt` frame. */
export function promptFrame(
  taskId: string,
  text: string,
  {
    contextId = "ctx_team",
    kind = "task",
    images = 0,
    origin = "event",
    caller = "public",
    callerName = null,
  }: { contextId?: string; kind?: string; images?: number; origin?: string; caller?: string | null; callerName?: string | null } = {},
): string {
  return sse({
    statusUpdate: {
      taskId,
      contextId,
      status: { state: kind === "answer" ? "TASK_STATE_WORKING" : "TASK_STATE_SUBMITTED", timestamp: new Date().toISOString() },
      metadata: { [STREAM_URI]: { frame: "task-prompt", kind, text, images, origin, caller, callerName } },
    },
  });
}

/** A watch frame: a chunk of `taskId`'s text. */
export function textFrame(taskId: string, text: string): string {
  return taskStreamFrame(taskId, { frame: "text", text, final: false });
}

/**
 * A watch frame: `taskId`'s tool call `toolCallId` answered, as murmur's `artifact` frame,
 * with `attachments` exactly as given (see {@link attachmentEntry}).
 */
export function artifactFrame(
  taskId: string,
  opts: { toolName: string; toolCallId: string; content?: string; attachments?: readonly Record<string, unknown>[] },
): string {
  return taskStreamFrame(taskId, {
    frame: "artifact",
    toolName: opts.toolName,
    content: opts.content ?? "",
    fenceSource: null,
    toolCallId: opts.toolCallId,
    isError: false,
    durationMs: 1,
    exitCode: null,
    truncated: false,
    attachments: opts.attachments ?? [],
  });
}

/** A watch frame: `taskId` started a tool call. */
export function toolCallStartedFrame(taskId: string, toolCallId: string, toolName: string): string {
  return taskStreamFrame(taskId, { frame: "tool-call-started", toolCallId, toolName });
}

/** A watch frame: the door's replay starts after the session's first event. */
export function gapFrame(firstAvailableId = 513): string {
  return sse(sessionFrame({ frame: "gap", firstAvailableId }));
}

// agent-card.md#list-tasks: `pageSize` "An integer from `1`. Absent: `50`. Above `100`:
// `100`"; below `1`, or not an integer, is `-32602`.
export const LIST_TASKS_DEFAULT_PAGE_SIZE = 50;
export const LIST_TASKS_MAX_PAGE_SIZE = 100;

/** One task as murmur's `ListTasks` answers it, artifacts included. */
function wireTask(t: FakeDoorTask): Record<string, unknown> {
  const status: Record<string, unknown> = { state: t.state };
  if (t.timestamp !== undefined) status.timestamp = t.timestamp;
  return {
    id: t.id,
    contextId: t.contextId ?? "ctx_team",
    status,
    artifacts: t.prompt === undefined ? [] : [{ artifactId: "prompt", parts: [{ text: t.prompt, mediaType: "text/plain" }] }],
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export function startFakeDoor(opts: FakeDoorOptions): Promise<FakeDoor> {
  const requests: FakeDoorRequest[] = [];
  let tasks = opts.tasks;
  /** Task id → the wire state SendMessage gave it, for GetTask. */
  const submitted = new Map<string, string>();
  /** How many SendMessage tasks this door answered, for distinct task ids. */
  let sent = 0;
  // The `nextPageToken`s this door answered, each naming the offset its page starts at.
  const pageTokens = new Map<string, number>();
  const heldWatches = new Set<ServerResponse>();
  let closedWatches = 0;
  /** Set while {@link FakeDoor.holdSend} holds: settles when its release is called. */
  let sendHeld: Promise<void> | undefined;
  const authenticated = opts.token !== undefined;
  const capsuleName = opts.capsuleName ?? "fake";
  const realm = `Bearer realm="${capsuleName}"`;

  const server = createServer(async (req, res) => {
    const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const path = req.url ?? "/";

    if (path.startsWith("/attachments/")) {
      requests.push({ httpMethod: req.method ?? "", path, authorization });
      if (req.method !== "GET") {
        sendJson(res, 405, { error: "method_not_allowed" });
        return;
      }
      if (authenticated && authorization !== `Bearer ${opts.token}`) {
        sendJson(res, 401, { error: "unauthenticated" }, { "www-authenticate": realm });
        return;
      }
      const [, , taskId, sha] = path.split("/");
      const found = (opts.attachments ?? []).find(
        (a) => a.taskId === taskId && (a.sha256 ?? sha256Hex(a.bytes)) === sha,
      );
      if (!found) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }
      res.writeHead(200, { "content-type": found.mediaType, "content-length": String(found.bytes.byteLength) });
      res.end(Buffer.from(found.bytes));
      return;
    }

    if (req.method === "GET" && path === "/.well-known/agent-card.json") {
      requests.push({ httpMethod: "GET", path, authorization });
      sendJson(res, 200, publicCard(authenticated, opts.sessionId, capsuleName));
      return;
    }
    if (req.method !== "POST" || path !== "/") {
      requests.push({ httpMethod: req.method ?? "", path, authorization });
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    let rpc: { id?: unknown; method?: unknown; params?: unknown } = {};
    try {
      rpc = JSON.parse(await readBody(req)) as typeof rpc;
    } catch {
      rpc = {};
    }
    const method = typeof rpc.method === "string" ? rpc.method : undefined;
    const id = rpc.id ?? null;
    const entry: FakeDoorRequest = { httpMethod: "POST", path, rpcMethod: method, authorization };
    if (typeof rpc.params === "object" && rpc.params !== null) {
      entry.params = rpc.params as Record<string, unknown>;
    }
    requests.push(entry);

    // Refusals as murmur's door gives them (agent-card.md, "What the door answers").
    if (authenticated) {
      if (authorization === undefined) {
        sendJson(
          res,
          401,
          { error: "unauthenticated", message: "this door requires a bearer token" },
          { "www-authenticate": realm },
        );
        return;
      }
      if (authorization !== `Bearer ${opts.token}`) {
        sendJson(
          res,
          401,
          { error: "invalid_token", message: "the bearer token is not one this session minted" },
          { "www-authenticate": `${realm}, error="invalid_token"` },
        );
        return;
      }
      const scope = method !== undefined ? opts.forbid?.[method] : undefined;
      if (scope !== undefined) {
        sendJson(
          res,
          403,
          { error: "insufficient_scope", message: `credential '${opts.credentialName ?? "operator"}' does not reach ${scope}` },
          { "www-authenticate": `${realm}, error="insufficient_scope", scope="${scope}"` },
        );
        return;
      }
    }

    const result = (value: unknown) => sendJson(res, 200, { jsonrpc: "2.0", id, result: value });
    const error = (code: number, message: string) => sendJson(res, 200, { jsonrpc: "2.0", id, error: { code, message } });

    switch (method) {
      case "GetExtendedAgentCard":
        if (authenticated) result(extendedCard(opts.sessionId, capsuleName));
        else error(-32004, "this door serves no extended agent card");
        return;
      case "SendMessage": {
        const message = (entry.params?.message ?? {}) as { taskId?: string; contextId?: string; parts?: { text?: string }[] };
        const answered = opts.prompts === true ? message.taskId : undefined;
        const accept = () => {
          const stateOpt = opts.sendMessageState;
          const state = typeof stateOpt === "function" ? stateOpt() : (stateOpt ?? "TASK_STATE_SUBMITTED");
          const taskId = answered ?? (opts.distinctTaskIds === true ? `tsk_${++sent}` : "tsk_1");
          return { state, taskId };
        };
        let accepted: ReturnType<typeof accept> | undefined;
        // A prompt names its task, so the task is taken before the answer is held.
        if (opts.prompts === true && !opts.sendMessageError) {
          accepted = accept();
          if (accepted.state !== "TASK_STATE_REJECTED") {
            const text = (message.parts ?? []).map((part) => part.text ?? "").join("");
            const frame = promptFrame(accepted.taskId, text, {
              contextId: message.contextId,
              kind: answered === undefined ? "task" : "answer",
            });
            for (const watch of heldWatches) watch.write(frame);
          }
        }
        if (sendHeld) await sendHeld;
        if (opts.sendMessageError) {
          error(opts.sendMessageError.code, opts.sendMessageError.message);
          return;
        }
        const { state, taskId } = accepted ?? accept();
        // murmur refuses a message it has no room for with a `TASK_STATE_REJECTED` task it never
        // enqueues (`start_task` in murmur's crates/capsule-runtime/src/identity.rs; agent-card.md,
        // "Status timestamps": "a refused TASK_STATE_REJECTED task the door never took"), so a
        // later GetTask on that id answers task-not-found. Every other state is stored.
        if (state === "TASK_STATE_REJECTED") submitted.delete(taskId);
        else submitted.set(taskId, state);
        result({ task: { id: taskId, contextId: "ctx_1", status: { state } } });
        return;
      }
      case "GetTask": {
        const taskId = typeof entry.params?.id === "string" ? entry.params.id : "";
        const state = submitted.get(taskId);
        if (state === undefined) error(-32001, `task not found: ${taskId}`);
        else result({ id: taskId, contextId: "ctx_1", status: { state } });
        return;
      }
      case "CancelTask":
        result({ id: "tsk_1", contextId: "ctx_1", status: { state: "TASK_STATE_CANCELED" } });
        return;
      case "murmur.StopSession":
        result({ session_id: opts.sessionId, canceled: [], residue: [] });
        return;
      case "ListTasks":
        if (tasks === undefined) {
          error(-32601, `method not found: ${String(method)}`);
          return;
        }
        {
          // agent-card.md#list-tasks, parameter by parameter.
          const params = entry.params ?? {};
          const { status, pageSize, pageToken, statusTimestampAfter } = params;
          let used = LIST_TASKS_DEFAULT_PAGE_SIZE;
          if (pageSize !== undefined) {
            if (typeof pageSize !== "number" || !Number.isInteger(pageSize) || pageSize < 1) {
              error(-32602, "pageSize must be an integer from 1");
              return;
            }
            used = Math.min(pageSize, LIST_TASKS_MAX_PAGE_SIZE);
          }
          let offset = 0;
          if (pageToken !== undefined && pageToken !== "") {
            const issued = typeof pageToken === "string" ? pageTokens.get(pageToken) : undefined;
            if (issued === undefined) {
              error(-32602, "pageToken is not a nextPageToken this door answered");
              return;
            }
            offset = issued;
          }
          let cutoff: number | undefined;
          if (statusTimestampAfter !== undefined && statusTimestampAfter !== null) {
            cutoff = typeof statusTimestampAfter === "string" ? Date.parse(statusTimestampAfter) : NaN;
            if (Number.isNaN(cutoff)) {
              error(-32602, "statusTimestampAfter must be an RFC 3339 timestamp, such as 2026-10-13T09:00:00Z");
              return;
            }
          }
          const matches = tasks.filter(
            (t) =>
              (typeof status !== "string" || t.state === status) &&
              // Inclusive; a task with no timestamp never meets a cutoff.
              (cutoff === undefined || (t.timestamp !== undefined && Date.parse(t.timestamp) >= cutoff)),
          );
          const page = matches.slice(offset, offset + used);
          const more = offset + used < matches.length;
          let nextPageToken = "";
          if (more) {
            nextPageToken = `page_${pageTokens.size + 1}`;
            pageTokens.set(nextPageToken, offset + used);
          }
          result({ tasks: page.map(wireTask), nextPageToken, pageSize: used, totalSize: matches.length });
        }
        return;
      case "murmur.WatchSession":
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.on("close", () => {
          heldWatches.delete(res);
          closedWatches++;
        });
        res.write(sse(sessionFrame({ frame: "connection-ack", role: "observer", conversationMode: opts.conversationMode ?? "stateless" })));
        for (const frame of opts.watchFrames ?? []) res.write(frame);
        if (opts.holdWatch) {
          heldWatches.add(res);
          return;
        }
        res.end(sse(sessionFrame({ frame: "capsule-closed" })));
        return;
      default:
        error(-32601, `method not found: ${String(method)}`);
    }
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        requests,
        setTasks: (next) => {
          tasks = next;
        },
        pushWatch: (frame) => {
          for (const res of heldWatches) res.write(frame);
        },
        holdSend: () => {
          let release!: () => void;
          sendHeld = new Promise<void>((done) => (release = done));
          return () => {
            sendHeld = undefined;
            release();
          };
        },
        endWatch: ({ closed = false } = {}) => {
          for (const res of [...heldWatches]) {
            heldWatches.delete(res);
            if (closed) res.end(sse(sessionFrame({ frame: "capsule-closed" })));
            else res.end();
          }
        },
        watchesClosed: () => closedWatches,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
