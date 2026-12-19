import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { parseArgs } from "node:util";

import { machineFilePath } from "../board/index.js";
import { errorMessage } from "../../util.js";
import { openExistingBoard, presetFileFor, UsageError, writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { runBoardToolCall, type BoardToolCallRecord, type BoardToolContext } from "./call.js";

// `nexus transit serve`: the board tool for one board, on 127.0.0.1 only
// (ADR 0019). Each call is `POST /v1/call` with `Authorization: Bearer <key>`,
// which the capsule's credential gateway attaches; the relay holds no key.
// Calls run one at a time, in the order they arrive. cli.ts loads this module
// only for `serve`.

/** The largest call body read. */
export const MAX_BODY_BYTES = 1024 * 1024;

const KEY_PATTERN = /^[0-9a-f]{64}$/;

/** Where `serve` keeps its key by default: `tool.key` beside the machine file, never in the project. */
export function toolKeyPath(env: NodeJS.ProcessEnv = process.env, machineFile?: string): string {
  return path.join(path.dirname(machineFile ?? machineFilePath(env)), "tool.key");
}

/**
 * The key in `file`, made when missing: 32 random bytes as 64 hex digits,
 * written 0600 and only if the file does not exist. An existing file must hold
 * exactly 64 hex digits (and a trailing newline at most).
 */
export function readOrCreateToolKey(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    const key = randomBytes(32).toString("hex");
    fs.writeFileSync(file, `${key}\n`, { mode: 0o600, flag: "wx" });
    return key;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  const text = fs.readFileSync(file, "utf8").replace(/\n$/, "");
  if (!KEY_PATTERN.test(text)) throw new Error(`${file} does not hold a board tool key (64 hex digits); remove it to make a new one`);
  return text;
}

/** A refusal `serve` makes itself, before any call runs: HTTP status, code and message. */
interface HttpRefusal {
  status: number;
  code: "not-found" | "method" | "too-large" | "unauthorized" | "bad-envelope";
  message: string;
}

interface BoardToolServerOptions {
  projectDir: string;
  presetFile?: string | null;
  /** 0 picks a free port. */
  port: number;
  /** The key, or the file holding it (`readOrCreateToolKey`); default `toolKeyPath()`. */
  key?: string;
  keyFile?: string;
  io?: BoardToolContext["io"];
  /** One line per call, as `formatCallLine` makes it. */
  log?: (line: string) => void;
  /** Epoch ms for the call lines; default Date.now. */
  now?: () => number;
}

export interface BoardToolServer {
  /** Always 127.0.0.1. */
  address: string;
  port: number;
  /** The key file, when the key came from one. */
  keyFile: string | null;
  /** Stops accepting calls, waits for the one in flight, and closes every connection. */
  close(): Promise<void>;
}

function utcSecond(ms: number): string {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}

/** `<YYYY-MM-DD HH:MM:SS> UTC  <actor or ->  <verb or ->  ok|refused <code>`. */
function formatCallLine(
  at: number,
  actor: string | null,
  answer: { ok: boolean; verb: string | null; error?: { code: string } },
): string {
  const verdict = !answer.ok
    ? `refused ${answer.error?.code ?? "failed"}`
    : "ok";
  return `${utcSecond(at)} UTC  ${actor ?? "-"}  ${answer.verb ?? "-"}  ${verdict}`;
}

function bearerMatches(header: string | undefined, key: Buffer): boolean {
  if (header === undefined || !header.startsWith("Bearer ")) return false;
  const given = Buffer.from(header.slice("Bearer ".length), "utf8");
  if (given.length !== key.length) return false;
  return timingSafeEqual(given, key);
}

/** Reads the body whole; past MAX_BODY_BYTES it keeps reading and discards, so the client still gets the 413. */
function readBody(req: http.IncomingMessage): Promise<{ body: Buffer; tooLarge: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        // A client that sends without end is cut off.
        if (size > 16 * MAX_BODY_BYTES) req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve({ body: Buffer.concat(chunks), tooLarge }));
    req.on("error", reject);
  });
}

function send(res: http.ServerResponse, status: number, value: unknown): void {
  const body = JSON.stringify(value);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  res.end(body);
}

/** Starts the board tool server on 127.0.0.1:`port`. Rejects with the listen error (EADDRINUSE) when the port is taken. */
export async function startBoardToolServer(opts: BoardToolServerOptions): Promise<BoardToolServer> {
  const keyFile = opts.key === undefined ? (opts.keyFile ?? toolKeyPath()) : null;
  const keyText = opts.key ?? readOrCreateToolKey(keyFile!);
  if (!KEY_PATTERN.test(keyText)) throw new TypeError("the board tool key must be 64 hex digits");
  const key = Buffer.from(keyText, "utf8");
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => undefined);
  const ctx: BoardToolContext = { projectDir: opts.projectDir, presetFile: opts.presetFile ?? null, ...(opts.io === undefined ? {} : { io: opts.io }) };

  // Calls run one at a time, in arrival order.
  let queue: Promise<void> = Promise.resolve();
  let closing = false;

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse, bodyRead: Promise<{ body: Buffer; tooLarge: boolean }>): Promise<void> => {
    const refuseHttp = (r: HttpRefusal) => {
      log(formatCallLine(now(), null, { ok: false, verb: null, error: { code: r.code } }));
      send(res, r.status, { error: { code: r.code, message: r.message } });
    };
    let read: { body: Buffer; tooLarge: boolean };
    try {
      read = await bodyRead;
    } catch {
      res.destroy();
      return;
    }
    const url = (req.url ?? "/").split("?")[0];
    if (url !== "/v1/call") return refuseHttp({ status: 404, code: "not-found", message: `nexus transit serve: no ${url}; calls are POST /v1/call` });
    if (req.method !== "POST") return refuseHttp({ status: 405, code: "method", message: `nexus transit serve: /v1/call takes POST, not ${req.method}` });
    if (!bearerMatches(req.headers.authorization, key)) {
      return refuseHttp({ status: 401, code: "unauthorized", message: "nexus transit serve: the call carries no valid key" });
    }
    if (read.tooLarge) return refuseHttp({ status: 413, code: "too-large", message: `nexus transit serve: the call is larger than ${MAX_BODY_BYTES} bytes` });
    let envelope: unknown;
    try {
      envelope = JSON.parse(read.body.toString("utf8"));
    } catch {
      return refuseHttp({ status: 400, code: "bad-envelope", message: "nexus transit serve: the call body is not JSON" });
    }
    let record: BoardToolCallRecord;
    try {
      record = await runBoardToolCall(envelope, ctx);
    } catch (err) {
      record = {
        answer: { ok: false, verb: null, effect: "none", error: { code: "failed", message: `nexus transit tool: ${errorMessage(err).replace(/\s*\n\s*/g, " ")}` } },
        actor: null,
      };
    }
    log(formatCallLine(now(), record.actor, record.answer));
    send(res, 200, record.answer);
  };

  const server = http.createServer((req, res) => {
    const bodyRead = readBody(req);
    if (closing) {
      bodyRead.then(
        () => send(res, 503, { error: { code: "closing", message: "nexus transit serve: shutting down" } }),
        () => res.destroy(),
      );
      return;
    }
    queue = queue.then(() => handle(req, res, bodyRead)).catch(() => undefined);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(opts.port, "127.0.0.1");
  });
  const bound = server.address();
  if (bound === null || typeof bound === "string") throw new Error("the board tool server has no address");

  return {
    address: bound.address,
    port: bound.port,
    keyFile,
    async close() {
      closing = true;
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      await queue;
      server.closeIdleConnections();
      server.closeAllConnections();
      await closed;
    },
  };
}

/** `nexus transit serve --port <n> [--project <dir>] [--preset <file>] [--key-file <path>]`. Runs until SIGINT or SIGTERM. */
export async function runServeCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { port?: string; project?: string; preset?: string; "key-file"?: string; help?: boolean };
  let port: number;
  try {
    values = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: {
        port: { type: "string" },
        project: { type: "string" },
        preset: { type: "string" },
        "key-file": { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    }).values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (values.port === undefined) throw new UsageError("nexus transit serve: --port <n> is required (0 picks a free port)");
    if (!/^\d+$/.test(values.port) || Number(values.port) > 65535) {
      throw new UsageError(`nexus transit serve: --port must be an integer from 0 to 65535, got "${values.port}"`);
    }
    port = Number(values.port);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit serve: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "serve");
  if (board === null) return 1;
  await board.close();
  let presetFile: string | null = null;
  if (values.preset !== undefined) {
    presetFile = presetFileFor(io, projectDir, values.preset);
    if (!fs.existsSync(presetFile)) {
      io.stderr.write(`nexus transit serve: no preset at ${presetFile}\n`);
      return 1;
    }
  }
  const keyFile = values["key-file"] === undefined ? toolKeyPath(process.env, io.machineFile) : path.resolve(io.cwd, values["key-file"]);

  let stop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => {
    stop = resolve;
  });
  const onSignal = () => stop();
  let server: BoardToolServer;
  try {
    server = await startBoardToolServer({
      projectDir,
      presetFile,
      port,
      keyFile,
      ...(io.interventions === undefined && io.boardOptions === undefined
        ? {}
        : { io: { ...(io.interventions === undefined ? {} : { interventions: io.interventions }), ...(io.boardOptions === undefined ? {} : { boardOptions: io.boardOptions }) } }),
      log: (text) => io.stdout.write(`${text}\n`),
      ...(io.now === undefined ? {} : { now: io.now }),
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") {
      io.stderr.write(`nexus transit serve: port ${port} on 127.0.0.1 is already in use\n`);
      return 1;
    }
    io.stderr.write(`nexus transit serve: ${errorMessage(err)}\n`);
    return 1;
  }
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    io.stdout.write(`serving the board tool for ${projectDir} on http://127.0.0.1:${server.port}\n`);
    io.stdout.write(`key: ${keyFile}\n`);
    await stopped;
    await server.close();
    return 0;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}
