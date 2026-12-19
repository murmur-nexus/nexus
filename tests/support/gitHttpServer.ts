// A local smart-HTTP git server with Basic auth, for tests that need origin to
// ask for a credential: a Node `http` server on 127.0.0.1 that runs git's own
// `git-http-backend` as a CGI per request. Each user answers 200 (served),
// 403 or 404; a missing or wrong `Authorization` header gets 401 with a Basic
// challenge, as GitHub's does for a private repository.
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

export interface GitHttpUser {
  password: string;
  /** 200 serves the repository; 403 and 404 answer that status instead. */
  answer: 200 | 403 | 404;
}

export interface GitHttpRequest {
  /** The Basic-auth user name the request carried, right password or not; null without one. */
  user: string | null;
  status: number;
}

export interface GitHttpServer {
  /** `http://127.0.0.1:<port>`; a repository `<root>/x.git` is `${url}/x.git`. */
  url: string;
  requests: GitHttpRequest[];
  close(): Promise<void>;
}

function backendPath(env: NodeJS.ProcessEnv): string {
  let execPath: string;
  try {
    execPath = execFileSync("git", ["--exec-path"], { env, encoding: "utf8" }).trim();
  } catch (err) {
    throw new Error(`startGitHttpServer: git --exec-path failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  const backend = path.join(execPath, "git-http-backend");
  if (!fs.existsSync(backend)) throw new Error(`startGitHttpServer: git-http-backend not found at ${backend}; this test needs git's smart-HTTP backend`);
  return backend;
}

function basicAuth(header: string | undefined): { user: string; password: string } | null {
  const m = /^Basic\s+(\S+)$/i.exec(header ?? "");
  if (m === null) return null;
  const decoded = Buffer.from(m[1]!, "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return null;
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

/** Splits CGI output into its headers (and `Status:`) and body. */
function parseCgi(out: Buffer): { status: number; headers: Array<[string, string]>; body: Buffer } {
  let end = out.indexOf("\r\n\r\n");
  let sep = 4;
  const lf = out.indexOf("\n\n");
  if (end < 0 || (lf >= 0 && lf < end)) {
    end = lf;
    sep = 2;
  }
  if (end < 0) return { status: 502, headers: [], body: out };
  let status = 200;
  const headers: Array<[string, string]> = [];
  for (const line of out.subarray(0, end).toString("latin1").split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 500;
    else headers.push([name, value]);
  }
  return { status, headers, body: out.subarray(end + sep) };
}

export async function startGitHttpServer(opts: {
  root: string;
  users: Record<string, GitHttpUser>;
  env?: NodeJS.ProcessEnv;
}): Promise<GitHttpServer> {
  const baseEnv = opts.env ?? process.env;
  const backend = backendPath(baseEnv);
  const requests: GitHttpRequest[] = [];

  const server = http.createServer((req, res) => {
    const auth = basicAuth(req.headers.authorization);
    const record = (status: number) => requests.push({ user: auth?.user ?? null, status });
    const known = auth === null ? undefined : opts.users[auth.user];
    if (known === undefined || known.password !== auth!.password) {
      req.resume();
      record(401);
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="test"', "Content-Type": "text/plain" });
      res.end("authentication required\n");
      return;
    }
    if (known.answer !== 200) {
      req.resume();
      record(known.answer);
      res.writeHead(known.answer, { "Content-Type": "text/plain" });
      res.end(known.answer === 403 ? "forbidden\n" : "not found\n");
      return;
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_PROJECT_ROOT: opts.root,
      GIT_HTTP_EXPORT_ALL: "1",
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.replace(/^\?/, ""),
      REQUEST_METHOD: req.method ?? "GET",
      CONTENT_TYPE: req.headers["content-type"] ?? "",
      REMOTE_USER: auth!.user,
      REMOTE_ADDR: "127.0.0.1",
      GATEWAY_INTERFACE: "CGI/1.1",
      SERVER_PROTOCOL: "HTTP/1.1",
    };
    if (req.headers["content-length"] !== undefined) env.CONTENT_LENGTH = req.headers["content-length"];
    if (req.headers["content-encoding"] !== undefined) env.HTTP_CONTENT_ENCODING = req.headers["content-encoding"];
    if (req.headers["git-protocol"] !== undefined) env.HTTP_GIT_PROTOCOL = String(req.headers["git-protocol"]);
    const child = spawn(backend, [], { env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", () => undefined);
    child.stdin.on("error", () => undefined);
    req.pipe(child.stdin);
    child.on("error", (err) => {
      record(500);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`git-http-backend failed: ${err.message}\n`);
    });
    child.on("close", () => {
      if (res.writableEnded) return;
      const { status, headers, body } = parseCgi(Buffer.concat(out));
      record(status);
      res.statusCode = status;
      for (const [name, value] of headers) res.setHeader(name, value);
      res.end(body);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
