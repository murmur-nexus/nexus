// Helpers for the board tool's tests (e1d8aa46): a served board, a relay-like
// `call` through real fetch with the bearer key, and the CLI run in-process
// with a fixed clock so its JSON can be compared with the tool's answers.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import type { BoardToolAnswer } from "../../src/transit/boardTool/call.js";
import { startBoardToolServer, type BoardToolServer } from "../../src/transit/boardTool/serve.js";
import { boardPaths, openBoard } from "../../src/transit/board/index.js";
import { runTransitCli } from "../../src/transit/cli.js";
import { NO_EFFECTS } from "./intervene.js";
import { doltLog, rawCount } from "./transitBoard.js";

/** The clock every served command and every comparison run uses. */
export const FIXED_NOW = Date.UTC(2026, 10, 7, 12, 0, 0);

export const SES = "ses_0123456789abcdef0123456789abcdef";

export interface Grant {
  board?: unknown;
  verbs?: unknown;
  protect?: unknown;
  [key: string]: unknown;
}

export interface Served {
  server: BoardToolServer;
  key: string;
  url: string;
  lines: string[];
  /** One call as the relay makes it; `envelope` overrides fields of the default envelope. */
  call(config: unknown, input: unknown, envelope?: Record<string, unknown>): Promise<BoardToolAnswer>;
  raw(init: { method?: string; path?: string; headers?: Record<string, string>; body?: string }): Promise<{ status: number; body: unknown }>;
  close(): Promise<void>;
}

export async function serve(dir: string, opts: { presetFile?: string; interventions?: typeof NO_EFFECTS } = {}): Promise<Served> {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tool-key-"));
  const keyFile = path.join(keyDir, "tool.key");
  const lines: string[] = [];
  const server = await startBoardToolServer({
    projectDir: dir,
    ...(opts.presetFile === undefined ? {} : { presetFile: opts.presetFile }),
    port: 0,
    keyFile,
    io: { interventions: { ...NO_EFFECTS, ...(opts.interventions ?? {}) }, now: () => FIXED_NOW },
    log: (l) => lines.push(l),
  });
  const key = fs.readFileSync(keyFile, "utf8").trim();
  const url = `http://127.0.0.1:${server.port}`;
  const raw: Served["raw"] = async (init) => {
    const res = await fetch(`${url}${init.path ?? "/v1/call"}`, {
      method: init.method ?? "POST",
      headers: init.headers ?? {},
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Left as text.
    }
    return { status: res.status, body };
  };
  return {
    server,
    key,
    url,
    lines,
    raw,
    async call(config, input, envelope = {}) {
      const res = await raw({
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ envelope: 1, capsule: "ops-1", session: SES, config, input, ...envelope }),
      });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
      return res.body as BoardToolAnswer;
    },
    close: () => server.close(),
  };
}

/** `nexus transit <argv>` in-process, with NO_EFFECTS and FIXED_NOW. */
export async function run(dir: string, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(argv, {
    cwd: dir,
    stdout,
    stderr,
    interactive: false,
    confirm: async () => {
      throw new Error("confirm was called");
    },
    interventions: NO_EFFECTS,
    now: () => FIXED_NOW,
  });
  return { code, out, err };
}

/** The parsed `--json` document of `argv`. */
export async function runJson(dir: string, argv: string[]): Promise<unknown> {
  const r = await run(dir, argv);
  if (r.code !== 0) throw new Error(`${argv.join(" ")} exited ${r.code}: ${r.err}${r.out}`);
  return JSON.parse(r.out);
}

/** The parsed JSON lines of `argv`. */
export async function runLines(dir: string, argv: string[]): Promise<unknown[]> {
  const r = await run(dir, argv);
  if (r.code !== 0) throw new Error(`${argv.join(" ")} exited ${r.code}: ${r.err}`);
  return r.out
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l));
}

/** What a refusal must leave unchanged: the content file's commits and its stored events. */
export function boardCounts(dir: string): { commits: number; events: number } {
  const contentFile = contentFileOf(dir);
  return { commits: doltLog(contentFile).length, events: rawCount(contentFile, "SELECT count(*) FROM events") };
}

export function contentFileOf(dir: string): string {
  return boardPaths(dir).contentFile;
}

/** A card's id by number, read and closed. */
export async function cardIdOf(dir: string, number: number): Promise<string> {
  const board = await openBoard({ projectDir: dir, mustExist: true });
  try {
    const card = await board.findCard({ number });
    if (card === null) throw new Error(`no card ${number}`);
    return card.cardId;
  } finally {
    await board.close();
  }
}
