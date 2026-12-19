// S6 and S9 (e1d8aa46): `nexus transit serve` answers only an authorised
// POST /v1/call, on 127.0.0.1 alone, one call at a time; the command keeps its
// key 0600 beside the machine file, reuses it on restart, and exits 0 on SIGINT.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { openBoard } from "../src/transit/board/index.js";
import { MAX_BODY_BYTES, readOrCreateToolKey, toolKeyPath } from "../src/transit/boardTool/serve.js";
import { SES, boardCounts, serve, type Served } from "./support/boardTool.js";
import { makeRunProject, seedCards } from "./support/transitRun.js";

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");

const servers: Served[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
after(async () => {
  for (const s of servers) await s.close();
  for (const c of children) if (c.exitCode === null) c.kill("SIGKILL");
});

async function project(): Promise<string> {
  const p = makeRunProject({ stages: [{ name: "Build", roster: null }, { name: "Done", roster: null }], workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  try {
    await seedCards(board, [{ title: "one", stage: "Build" }]);
  } finally {
    await board.close();
  }
  return p.dir;
}

test("S6: only an authorised POST /v1/call is answered; every other request is refused by status, and an envelope is checked", async () => {
  const dir = await project();
  const s = await serve(dir);
  servers.push(s);
  assert.equal(s.server.address, "127.0.0.1");
  const counts = boardCounts(dir);
  const config = { board: dir, verbs: ["read"] };
  const body = JSON.stringify({ envelope: 1, capsule: "ops-1", session: SES, config, input: { verb: "ls" } });
  const json = { "content-type": "application/json" };

  for (const authorization of [undefined, `Bearer ${"0".repeat(64)}`, "Bearer ", `bearer ${s.key}`, s.key]) {
    const res = await s.raw({ headers: { ...json, ...(authorization === undefined ? {} : { authorization }) }, body });
    assert.equal(res.status, 401, String(authorization));
    assert.equal((res.body as { error: { code: string } }).error.code, "unauthorized");
    assert.ok(!JSON.stringify(res.body).includes(s.key));
  }
  const auth = { ...json, authorization: `Bearer ${s.key}` };
  const get = await s.raw({ method: "GET", headers: auth });
  assert.equal(get.status, 405);
  assert.equal((get.body as { error: { code: string } }).error.code, "method");
  const other = await s.raw({ path: "/v1/other", headers: auth, body });
  assert.equal(other.status, 404);
  assert.equal((other.body as { error: { code: string } }).error.code, "not-found");
  const big = await s.raw({ headers: auth, body: " ".repeat(MAX_BODY_BYTES + 10) });
  assert.equal(big.status, 413);
  assert.equal((big.body as { error: { code: string } }).error.code, "too-large");
  const garbled = await s.raw({ headers: auth, body: "{not json" });
  assert.equal(garbled.status, 400);
  assert.equal((garbled.body as { error: { code: string } }).error.code, "bad-envelope");

  const answers: [Record<string, unknown>, string][] = [
    [{ envelope: undefined }, "bad-envelope"],
    [{ envelope: 2 }, "bad-envelope"],
    [{ session: "ses_123" }, "bad-identity"],
    [{ session: "ses_0123456789ABCDEF0123456789abcdef" }, "bad-identity"],
    [{ capsule: "ops\n1" }, "bad-identity"],
    [{ capsule: "" }, "bad-identity"],
  ];
  for (const [envelope, code] of answers) {
    const answer = await s.call(config, { verb: "ls" }, envelope);
    assert.ok(!answer.ok, JSON.stringify(envelope));
    assert.equal(answer.error.code, code, JSON.stringify({ envelope, answer }));
  }

  const linesBefore = s.lines.length;
  const [a, b] = await Promise.all([s.call(config, { verb: "ls" }), s.call(config, { verb: "status" })]);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.equal(b.ok, true, JSON.stringify(b));
  const pair = s.lines.slice(linesBefore).map((l) => l.split("  ")[2]);
  assert.deepEqual(pair, ["ls", "status"]);
  for (const l of s.lines) {
    assert.match(l, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC {2}\S.* {2}\S+ {2}(ok|refused \S+)$/);
    assert.ok(!l.includes(s.key));
  }
  assert.deepEqual(boardCounts(dir), counts);
  await s.close();
});

test("readOrCreateToolKey: 64 hex digits, 0600, made once and reused; a file holding anything else is refused", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-tool-key-"));
  const file = path.join(dir, "sub", "tool.key");
  const key = readOrCreateToolKey(file);
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(readOrCreateToolKey(file), key);
  fs.writeFileSync(path.join(dir, "bad.key"), "secret\n");
  assert.throws(() => readOrCreateToolKey(path.join(dir, "bad.key")), /does not hold a board tool key/);
  assert.equal(toolKeyPath({ NEXUS_TRANSIT_MACHINE_FILE: "/srv/m/machine.sqlite" }), "/srv/m/tool.key");
});

interface Child {
  child: ChildProcessWithoutNullStreams;
  out: () => string;
  err: () => string;
  exited: Promise<number | null>;
}

function nexus(cwd: string, machineFile: string, args: string[]): Child {
  const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, "transit", ...args], {
    cwd,
    env: { ...process.env, NEXUS_TRANSIT_MACHINE_FILE: machineFile },
  });
  children.push(child);
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => (out += d.toString()));
  child.stderr.on("data", (d: Buffer) => (err += d.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("close", (code) => resolve(code)));
  return { child, out: () => out, err: () => err, exited };
}

async function waitFor(what: () => boolean, label: () => string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (!what()) {
    if (Date.now() > until) throw new Error(`timed out waiting: ${label()}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

function lanAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return null;
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

test("S9: nexus transit serve checks its flags, refuses a project with no board, serves until SIGINT, and reuses its key", async () => {
  const dir = await project();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-serve-"));
  const machineFile = path.join(scratch, "m", "machine.sqlite");
  const keyFile = path.join(scratch, "m", "tool.key");

  const usage = await Promise.all([[], ["--port", "abc"], ["--port", "70000"]].map(async (extra) => {
    const c = nexus(dir, machineFile, ["serve", ...extra]);
    return { code: await c.exited, err: c.err() };
  }));
  for (const u of usage) assert.equal(u.code, 2, u.err);
  assert.match(usage[0].err, /--port <n> is required/);

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-serve-empty-"));
  const none = nexus(empty, machineFile, ["serve", "--port", "0"]);
  assert.equal(await none.exited, 1);
  assert.match(none.err(), /^nexus transit: no board in .*: .*content\.doltlite does not exist\n$/);

  const first = nexus(dir, machineFile, ["serve", "--port", "0"]);
  await waitFor(() => /key: .*\n/.test(first.out()), () => first.out() + first.err());
  const serving = /^serving the board tool for (.*) on http:\/\/127\.0\.0\.1:(\d+)\nkey: (.*)\n/.exec(first.out());
  assert.ok(serving, first.out());
  assert.equal(serving[1], dir);
  assert.equal(serving[3], keyFile);
  const port = Number(serving[2]);
  const key = fs.readFileSync(keyFile, "utf8").trim();
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

  const res = await fetch(`http://127.0.0.1:${port}/v1/call`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({ envelope: 1, capsule: "ops-1", session: SES, config: { board: dir, verbs: ["read"] }, input: { verb: "ls" } }),
  });
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as { ok: boolean }).ok, true);
  await waitFor(() => / {2}ls {2}ok\n/.test(first.out()), () => first.out());
  assert.ok(!first.out().includes(key));

  const lan = lanAddress();
  if (lan !== null) assert.equal(await connects(lan, port), false, `reachable on ${lan}`);

  const taken = nexus(dir, machineFile, ["serve", "--port", String(port)]);
  assert.equal(await taken.exited, 1);
  assert.equal(taken.err(), `nexus transit serve: port ${port} on 127.0.0.1 is already in use\n`);

  first.child.kill("SIGINT");
  assert.equal(await first.exited, 0, first.err());

  const second = nexus(dir, machineFile, ["serve", "--port", "0"]);
  await waitFor(() => /key: .*\n/.test(second.out()), () => second.out() + second.err());
  assert.equal(fs.readFileSync(keyFile, "utf8").trim(), key);
  second.child.kill("SIGTERM");
  assert.equal(await second.exited, 0, second.err());
});
