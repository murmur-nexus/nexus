// A capsule whose door requires a token, reached through the real murmur-sdk-ts — no
// client.ts mock — against a loopback fake door. Running capsules and their tokens come
// from the stub `mur` (`mur ps --json`, `mur token`); every test gets its own HOME and
// PATH, restored afterwards, and nothing is written under ~/.murmur.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import path from "node:path";
import util from "node:util";

import { connect, pidAlive, processStartToken } from "murmur-sdk-ts";
import {
  attachTarget,
  hasDoor,
  listRunningCapsules,
  listRunningCapsulesQuietly,
  probeCapsuleDoor,
  recordDoorToken,
  stopCapsuleByMethod,
} from "../src/capsuleRegistry.js";
import { resolveResume } from "../src/resumeResolution.js";
import { resolveUrlDoorToken } from "../src/doorToken.js";
import { DOOR_METHODS, WATCH_SCOPE, startFakeDoor, type FakeDoor } from "./support/fakeDoor.js";
import { installMurStub, NO_COMMANDS_MAP, runningCapsule, type InstalledMurStub, type MurStubOptions } from "./support/murStub.js";

const T = "mdt_auth_token_0123456789abcdef";
const WRONG = "mdt_wrong_token_fedcba9876543210";

let home: string;
let workdir: string;
let prevHome: string | undefined;
let prevPath: string | undefined;
let mur: InstalledMurStub | undefined;
let doors: FakeDoor[] = [];
let stderrLines: string[] = [];
const realConsoleError = console.error;

beforeEach(() => {
  prevHome = process.env.HOME;
  prevPath = process.env.PATH;
  home = mkdtempSync(path.join(tmpdir(), "nexus-auth-home-"));
  workdir = mkdtempSync(path.join(tmpdir(), "nexus-auth-work-"));
  process.env.HOME = home;
  stderrLines = [];
  console.error = (...args: unknown[]) => {
    stderrLines.push(args.map(String).join(" "));
  };
});

afterEach(async () => {
  console.error = realConsoleError;
  for (const door of doors.splice(0)) await door.close();
  mur?.restore();
  mur = undefined;
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  process.env.PATH = prevPath;
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

function stub(opts?: MurStubOptions): InstalledMurStub {
  mur = installMurStub(opts);
  return mur;
}

/** A PATH holding no `mur` at all. */
function noMurOnPath(): void {
  const empty = mkdtempSync(path.join(tmpdir(), "nexus-auth-nomur-"));
  process.env.PATH = empty;
}

async function door(opts: Parameters<typeof startFakeDoor>[0]): Promise<FakeDoor> {
  const d = await startFakeDoor(opts);
  doors.push(d);
  return d;
}

function hostPort(url: string): string {
  return url.replace(/^http:\/\//, "");
}

/**
 * `mur ps --json` lists one capsule at `d` — this process stands in for it unless
 * `proc` names another — and `mur token` gives `token` for it, or no token.
 */
function listCapsule(
  m: InstalledMurStub,
  d: FakeDoor,
  sessionId: string,
  token: string | undefined,
  proc?: { pid: number; processStart: string },
): void {
  m.setRunning([
    runningCapsule({
      session_id: sessionId,
      url: hostPort(d.url),
      workdir,
      records_dir: path.join(home, "records", sessionId),
      ...(proc ? { pid: proc.pid, process_start: proc.processStart } : {}),
    }),
  ]);
  m.setToken(sessionId, token);
}

/** Runs `fn` with every string written to stdout or stderr (directly or via console) collected. */
async function capturingWrites<R>(fn: () => Promise<R>): Promise<{ result: R; writes: string[] }> {
  const writes: string[] = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  const realLog = console.log;
  const record = ((chunk: string | Uint8Array) => {
    // String chunks only: the test runner's own event stream is binary.
    if (typeof chunk === "string") writes.push(chunk);
    return true;
  }) as typeof process.stdout.write;
  process.stdout.write = record;
  process.stderr.write = record;
  console.log = (...args: unknown[]) => writes.push(args.map(String).join(" "));
  try {
    const result = await fn();
    return { result, writes: [...writes, ...stderrLines] };
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
    console.log = realLog;
  }
}

let liveChildren: { pid: number; processStart: string }[] = [];
afterEach(() => {
  for (const child of liveChildren.splice(0)) {
    if (processStartToken(child.pid) === child.processStart) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});

/** A stand-in capsule process, returned once it is running and its start time is readable. */
async function spawnChild(): Promise<{ pid: number; processStart: string }> {
  const child = spawn(process.execPath, ["-e", "process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)"], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
  });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("ready")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`stand-in exited early with ${code}`)));
  });
  child.stdout!.destroy();
  child.removeAllListeners();
  child.unref();
  const pid = child.pid!;
  let processStart = processStartToken(pid);
  const deadline = Date.now() + 5000;
  while (processStart === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    processStart = processStartToken(pid);
  }
  assert.ok(processStart, "the stand-in's start time is readable");
  const live = { pid, processStart };
  liveChildren.push(live);
  return live;
}

async function waitUntilDead(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !pidAlive(pid);
}

// S10: the fake door refuses and describes itself as murmur's door does
// (agent-card.md, "What the door answers" and the door extension).
describe("the fake door, as murmur's door answers", () => {
  const rpc = (method: string) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} });
  const post = (d: FakeDoor, method: string, authorization?: string) =>
    fetch(`${d.url}/`, {
      method: "POST",
      headers: { "content-type": "application/json", "a2a-version": "1.0", ...(authorization ? { authorization } : {}) },
      body: rpc(method),
    });
  type Refusal = { error: unknown; message: unknown };

  test("no Authorization: 401 unauthenticated, realm only", async () => {
    const d = await door({ sessionId: "ses_auth", token: T, capsuleName: "proj" });
    const res = await post(d, "GetTask");
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="proj"');
    const body = (await res.json()) as Refusal;
    assert.equal(body.error, "unauthenticated");
    assert.ok(typeof body.message === "string" && body.message !== "");
    assert.deepEqual(Object.keys(body).sort(), ["error", "message"]);
  });

  test("a wrong token: 401 invalid_token", async () => {
    const d = await door({ sessionId: "ses_auth", token: T, capsuleName: "proj" });
    const res = await post(d, "GetTask", "Bearer wrong");
    assert.equal(res.status, 401);
    assert.equal(res.headers.get("www-authenticate"), 'Bearer realm="proj", error="invalid_token"');
    const body = (await res.json()) as Refusal;
    assert.equal(body.error, "invalid_token");
    assert.ok(typeof body.message === "string" && body.message !== "");
    assert.deepEqual(Object.keys(body).sort(), ["error", "message"]);
  });

  test("the right token without the scope: 403 insufficient_scope naming the credential and scope", async () => {
    const d = await door({
      sessionId: "ses_auth",
      token: T,
      capsuleName: "proj",
      forbid: { "murmur.WatchSession": WATCH_SCOPE },
      credentialName: "watcher",
    });
    const res = await post(d, "murmur.WatchSession", `Bearer ${T}`);
    assert.equal(res.status, 403);
    assert.equal(
      res.headers.get("www-authenticate"),
      `Bearer realm="proj", error="insufficient_scope", scope="${WATCH_SCOPE}"`,
    );
    assert.deepEqual(await res.json(), {
      error: "insufficient_scope",
      message: `credential 'watcher' does not reach ${WATCH_SCOPE}`,
    });
  });

  test("the door extension lists murmur's eight methods, and an authenticated door adds GetExtendedAgentCard", async () => {
    assert.deepEqual(DOOR_METHODS, [
      "SendMessage",
      "SendStreamingMessage",
      "murmur.WatchSession",
      "GetTask",
      "ListTasks",
      "CancelTask",
      "SubscribeToTask",
      "murmur.StopSession",
    ]);
    const methodsOf = (card: { capabilities: { extensions: { uri: string; params?: { methods?: string[] } }[] } }) =>
      card.capabilities.extensions.find((e) => e.uri.endsWith("#murmur-door-v1"))?.params?.methods;

    const pub = await door({ sessionId: "ses_pub" });
    const pubCard = await (await fetch(`${pub.url}/.well-known/agent-card.json`)).json();
    assert.deepEqual(methodsOf(pubCard), [...DOOR_METHODS]);

    const auth = await door({ sessionId: "ses_auth", token: T, capsuleName: "proj" });
    const authCard = await (await fetch(`${auth.url}/.well-known/agent-card.json`)).json();
    assert.deepEqual(methodsOf(authCard), [...DOOR_METHODS, "GetExtendedAgentCard"]);
    assert.equal(authCard.name, "proj");

    const extended = (await (await post(auth, "GetExtendedAgentCard", `Bearer ${T}`)).json()) as { result: never };
    assert.deepEqual(methodsOf(extended.result), [...DOOR_METHODS, "GetExtendedAgentCard"]);
  });
});

describe("probeCapsuleDoor", () => {
  test("an authenticated door without a token is token-required, and only its card is read", async () => {
    const d = await door({ sessionId: "ses_auth", token: T });
    assert.deepEqual(await probeCapsuleDoor(d.url), { kind: "token-required" });
    assert.deepEqual(d.requests.map((r) => r.httpMethod), ["GET"]);
  });

  test("with the right token it names the session", async () => {
    const d = await door({ sessionId: "ses_auth", token: T });
    assert.deepEqual(await probeCapsuleDoor(d.url, T), { kind: "session", sessionId: "ses_auth" });
    const post = d.requests.find((r) => r.httpMethod === "POST");
    assert.equal(post?.rpcMethod, "GetExtendedAgentCard");
    assert.equal(post?.authorization, `Bearer ${T}`);
  });

  test("a wrong token is refused with 401 and carries no message", async () => {
    const d = await door({ sessionId: "ses_auth", token: T });
    const probe = await probeCapsuleDoor(d.url, WRONG);
    assert.equal(probe.kind, "refused");
    assert.ok(probe.kind === "refused");
    assert.equal(probe.refusal.status, 401);
    assert.equal(probe.refusal.tokenPresented, true);
    assert.equal(probe.refusal.reason, "invalid_token");
    assert.ok(!JSON.stringify(probe).includes(WRONG));
  });

  test("a public door names its session from the card alone, with or without a token", async () => {
    const d = await door({ sessionId: "ses_pub" });
    assert.deepEqual(await probeCapsuleDoor(d.url), { kind: "session", sessionId: "ses_pub" });
    assert.deepEqual(await probeCapsuleDoor(d.url, T), { kind: "session", sessionId: "ses_pub" });
    assert.ok(d.requests.every((r) => r.httpMethod === "GET" && r.authorization === undefined));
    assert.ok(!d.requests.some((r) => r.rpcMethod === "GetExtendedAgentCard"));
  });
});

describe("resolveResume --url against a door that requires a token", () => {
  test("no token: an error naming 401, MURMUR_DOOR_TOKEN and mur token, and no wire name", async () => {
    stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    const outcome = await resolveResume({ continueFlag: false, url: hostPort(d.url), workdir });
    assert.equal(outcome.kind, "error");
    assert.ok(outcome.kind === "error");
    assert.match(outcome.message, /401/);
    assert.match(outcome.message, /requires a door token/);
    assert.match(outcome.message, /MURMUR_DOOR_TOKEN/);
    assert.match(outcome.message, /mur token/);
    assert.ok(outcome.message.includes(d.url), "names the address with its scheme");
    for (const wire of ["GetExtendedAgentCard", "WatchSession", "SendMessage", "Bearer"]) {
      assert.ok(!outcome.message.includes(wire), `no ${wire}`);
    }
  });

  test("a wrong token from MURMUR_DOOR_TOKEN: an error naming the variable, never the token", async () => {
    stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    const urlDoorToken = resolveUrlDoorToken(d.url, { MURMUR_DOOR_TOKEN: WRONG }, []);
    const outcome = await resolveResume({ continueFlag: false, url: d.url, workdir, urlDoorToken });
    assert.equal(outcome.kind, "error");
    assert.ok(outcome.kind === "error");
    assert.match(outcome.message, /the token in MURMUR_DOOR_TOKEN/);
    assert.ok(!outcome.message.includes(WRONG));
  });

  test("the right token from MURMUR_DOOR_TOKEN: the session it names, with no history here", async () => {
    stub().setListing(workdir, []);
    const d = await door({ sessionId: "ses_auth", token: T });
    const urlDoorToken = resolveUrlDoorToken(d.url, { MURMUR_DOOR_TOKEN: T }, []);
    const outcome = await resolveResume({ continueFlag: false, url: d.url, workdir, urlDoorToken });
    assert.equal(outcome.kind, "remoteNoHistory");
    assert.ok(outcome.kind === "remoteNoHistory");
    assert.equal(outcome.sessionId, "ses_auth");
  });

  test("the token of a capsule mur lists at that address", async () => {
    const m = stub();
    m.setListing(workdir, []);
    const d = await door({ sessionId: "ses_auth", token: T });
    listCapsule(m, d, "ses_auth", T);
    const listed = await listRunningCapsulesQuietly();
    const elsewhere = resolveUrlDoorToken(`localhost:${new URL(d.url).port}`, {}, listed);
    assert.equal(elsewhere, undefined, "localhost is not the address mur lists");
    const fromRecord = resolveUrlDoorToken(d.url, {}, listed);
    assert.equal(fromRecord?.origin, "record");
    assert.equal(fromRecord?.token, T);
    const outcome = await resolveResume({ continueFlag: false, url: hostPort(d.url), workdir, urlDoorToken: fromRecord });
    assert.equal(outcome.kind, "remoteNoHistory");
    assert.ok(outcome.kind === "remoteNoHistory");
    assert.equal(outcome.sessionId, "ses_auth");
  });
});

// S8: looking up a `--url` token never makes `--url` need a `mur` it did not need before.
describe("listRunningCapsulesQuietly, when mur cannot list", () => {
  const cases: Array<{ name: string; setUp: () => void; catalogRefused: boolean }> = [
    { name: "no mur on PATH", setUp: noMurOnPath, catalogRefused: true },
    { name: "a mur with no commands map", setUp: () => void stub(NO_COMMANDS_MAP), catalogRefused: true },
    {
      name: "mur ps refusing with E-RUN-028",
      setUp: () => {
        stub({ commands: { ps: { exit: 1, stderr: "error[E-RUN-028]: the running-capsule registry cannot be read\n" } } })
          .setListing(workdir, []);
      },
      // findResumableSession finds no session in the listing and returns before `mur ps`.
      catalogRefused: false,
    },
  ];

  for (const c of cases) {
    test(`${c.name}: [] with nothing written, no token, and --url still resolves`, async () => {
      c.setUp();
      const d = await door({ sessionId: "ses_pub" });
      const { result, writes } = await capturingWrites(() => listRunningCapsulesQuietly());
      assert.deepEqual(result, []);
      assert.deepEqual(writes, []);

      const urlDoorToken = resolveUrlDoorToken(d.url, {}, result);
      assert.equal(urlDoorToken, undefined);
      const outcome = await resolveResume({ continueFlag: false, url: d.url, workdir, urlDoorToken });
      assert.equal(outcome.kind, "remoteNoHistory");
      assert.ok(outcome.kind === "remoteNoHistory");
      assert.equal(outcome.sessionId, "ses_pub");
      assert.equal(outcome.catalogRefusal !== undefined, c.catalogRefused, "catalogRefusal");
    });
  }
});

// S5: a capsule nexus launched takes its token from `mur token`, through the SDK's listing.
describe("recordDoorToken", () => {
  test("found with the token mur gives for a listed session, none for an unlisted one, nothing written", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_launch", token: T });
    listCapsule(m, d, "ses_launch", T);
    const { result, writes } = await capturingWrites(async () => [
      await recordDoorToken("ses_launch"),
      await recordDoorToken("ses_missing"),
    ]);
    const [found, missing] = result;
    assert.equal(found.kind, "found");
    assert.equal(found.kind === "found" && found.token, T);
    assert.ok(!JSON.stringify(found).includes(T), "the token is non-enumerable");
    assert.deepEqual(missing, { kind: "none" });
    assert.deepEqual(writes, []);
    assert.ok(m.calls().some((c) => c[0] === "token" && c[1] === "ses_launch"));
  });

  const failing: Array<{ name: string; setUp: (d: FakeDoor) => void }> = [
    { name: "no mur on PATH", setUp: noMurOnPath },
    { name: "a mur with no commands map", setUp: (d) => listCapsule(stub(NO_COMMANDS_MAP), d, "ses_launch", T) },
    {
      name: "mur token failing with a code other than E-RUN-048/E-RUN-022",
      setUp: (d) =>
        listCapsule(
          stub({ commands: { token: { exit: 1, stderr: "error[E-RUN-040]: the token could not be read\n" } } }),
          d,
          "ses_launch",
          T,
        ),
    },
  ];
  for (const c of failing) {
    test(`${c.name}: cannot-list with nexus's lines, never a rejection, nothing written`, async () => {
      const d = await door({ sessionId: "ses_launch", token: T });
      c.setUp(d);
      const { result, writes } = await capturingWrites(() => recordDoorToken("ses_launch"));
      assert.equal(result.kind, "cannot-list");
      const lines = result.kind === "cannot-list" ? result.lines : [];
      assert.ok(lines.length > 0 && lines[0].startsWith("The"), JSON.stringify(lines));
      assert.ok(lines.every((l) => !l.includes(T) && !l.includes("murBinary")), JSON.stringify(lines));
      assert.deepEqual(writes, []);
    });
  }
});

describe("attachTarget and the handle it connects", () => {
  test("keeps the record's door token, hidden, and connects with it", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    listCapsule(m, d, "ses_auth", T);
    const record = (await listRunningCapsules()).get("ses_auth");
    assert.ok(record && hasDoor(record), "mur lists the capsule, with its door");

    const target = attachTarget(record);
    assert.equal(target.url, d.url);
    assert.equal(target.doorToken, T);
    assert.ok(!JSON.stringify(target).includes(T));
    assert.ok(!util.inspect(target, { depth: 8 }).includes(T));
    assert.ok(!Object.keys(target).includes("doorToken"));

    const handle = await connect(target.url, { token: target.doorToken });
    assert.equal(handle.sessionId, "ses_auth");
    assert.equal(handle.sessionIdIsSynthetic, false);
  });

  test("a capsule mur gives no token for gives a target without one", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    listCapsule(m, d, "ses_auth", undefined);
    const record = (await listRunningCapsules()).get("ses_auth");
    assert.ok(record && hasDoor(record));
    assert.equal(record.doorToken, undefined);
    assert.equal("doorToken" in attachTarget(record), false);
  });

  test("send, cancel, watch and stop all present the token; the card GET never does", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    listCapsule(m, d, "ses_auth", T);
    const listed = (await listRunningCapsules()).get("ses_auth");
    assert.ok(listed && hasDoor(listed));
    const target = attachTarget(listed);
    const handle = await connect(target.url, { token: target.doorToken });
    const before = d.requests.length;

    await handle.sendTask("hello", { token: target.doorToken });
    await handle.cancelTask("tsk_1", { token: target.doorToken });
    for await (const event of handle.watchSession({ token: target.doorToken })) {
      assert.ok(event);
      break;
    }
    await handle.stopSession({ token: target.doorToken });

    const methods = d.requests.slice(before).map((r) => r.rpcMethod);
    for (const m of ["SendMessage", "CancelTask", "murmur.WatchSession", "murmur.StopSession"]) {
      assert.ok(methods.includes(m), `the door saw ${m}`);
    }
    for (const r of d.requests) {
      if (r.httpMethod === "POST") assert.equal(r.authorization, `Bearer ${T}`, `${r.rpcMethod} carries the token`);
      else assert.equal(r.authorization, undefined, "the card GET carries no token");
    }
  });
});

describe("stopCapsuleByMethod on a capsule whose door requires a token", () => {
  test("with the listed token: the door cancels, the process ends, and the stop line never shows it", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    const child = await spawnChild();
    listCapsule(m, d, "ses_auth", T, child);
    const record = (await listRunningCapsules()).get("ses_auth");
    assert.ok(record);
    assert.equal(record.doorToken, T);

    stderrLines = [];
    const report = await stopCapsuleByMethod(record, fetch, 2000, 500);
    assert.equal(report.door.kind, "canceled");
    assert.equal(report.process.kind, "ended");
    assert.ok(await waitUntilDead(child.pid));
    const stop = d.requests.find((r) => r.rpcMethod === "murmur.StopSession");
    assert.equal(stop?.authorization, `Bearer ${T}`);
    assert.match(report.line, /^stopped ses_auth: its door canceled no task; the process ended on SIGTERM$/);
    assert.ok(!report.line.includes(T));
    assert.deepEqual(stderrLines, [], "the stop prints nothing");
  });

  test("without a door token: the door step fails in plain words, and the process still ends", async () => {
    const m = stub();
    const d = await door({ sessionId: "ses_auth", token: T });
    const child = await spawnChild();
    listCapsule(m, d, "ses_auth", undefined, child);
    const record = (await listRunningCapsules()).get("ses_auth");
    assert.ok(record);
    assert.equal(record.doorToken, undefined);
    const report = await stopCapsuleByMethod(record, fetch, 2000, 500);
    assert.equal(report.door.kind, "failed");
    assert.ok(report.door.kind === "failed");
    assert.match(report.door.reason, /requires a door token/);
    assert.ok(!/StopSession|GetExtendedAgentCard|SendMessage|CancelTask/.test(report.door.reason));
    assert.ok(!d.requests.some((r) => r.authorization?.startsWith("Bearer ")), "no token was presented");
    assert.equal(report.process.kind, "ended");
    assert.ok(await waitUntilDead(child.pid));
  });
});
