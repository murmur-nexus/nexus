import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawn } from "node:child_process";

import { MurCommandNotServedError, MurListingError, processStartToken, pidAlive } from "murmur-sdk-ts";
import {
  attachTarget,
  listRunningCapsules,
  capsuleUrl,
  capsuleReachable,
  stopCapsule,
  stopCapsuleByMethod,
  probeCapsuleDoor,
  readMachineCapsules,
  recordDoorToken,
  ENDED_REASON,
} from "../src/capsuleRegistry.js";
import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import {
  psFormationEntry,
  installMurStub,
  runningCapsule,
  servedWithout,
  type InstalledMurStub,
  type MurStubOptions,
  type NotListedEntry,
} from "./support/murStub.js";
import { capsuleRecord, formationId } from "./support/capsuleRecord.js";

// A mur that lists `ps --json` and refuses it with clap's exit 2.
const PS_EXITS_2: MurStubOptions = {
  commands: { ps: { exit: 2, stderr: "error: unexpected argument '--json' found\n\nUsage: mur ps [OPTIONS]\n" } },
};

let stderrLines: string[] = [];

// Every test asserts against lines captured here rather than the real stream, so a
// passing suite stays quiet.
console.error = (...args: unknown[]) => {
  stderrLines.push(args.map(String).join(" "));
};

// SIGKILL delivery is asynchronous from the caller's point of view: `pidAlive`
// checked in the same tick a kill was sent can still observe the old state under
// system load, so tests confirming a kill worked poll briefly rather than assert
// immediately.
async function waitUntilDead(pid: number, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!pidAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !pidAlive(pid);
}

afterEach(() => {
  stderrLines = [];
});

describe("listRunningCapsules — nexus's wrapper over murmur-sdk-ts", () => {
  // A stub `mur` first on $PATH for each test; restoring it puts $PATH back.
  let mur: InstalledMurStub;

  beforeEach(() => {
    mur = installMurStub();
  });

  afterEach(() => {
    mur.restore();
  });

  test("returns mur's capsules keyed by session id, running and unreachable alike, and prints nothing", async () => {
    mur.setRunning([
      runningCapsule({ session_id: "ses_live", records_dir: "/r/ses_live" }),
      runningCapsule({ session_id: "ses_quiet", status: "unreachable", records_dir: "/r/ses_quiet" }),
    ]);

    stderrLines = [];
    const running = await listRunningCapsules();
    assert.deepEqual([...running.keys()], ["ses_live", "ses_quiet"]);
    assert.equal(running.get("ses_live")?.status, "running");
    assert.equal(running.get("ses_quiet")?.status, "unreachable");
    assert.equal(running.get("ses_quiet")?.recordsDir, "/r/ses_quiet");
    assert.deepEqual(stderrLines, []);
    assert.ok(mur.calls().some((argv) => argv[0] === "ps" && argv[1] === "--json"), JSON.stringify(mur.calls()));
  });

  test("a mur that does not list `ps --json` rejects with MurCommandNotServedError, and is never asked to run it", async () => {
    mur.restore();
    mur = installMurStub({ servedCommands: servedWithout("mur ps --json") });

    await assert.rejects(listRunningCapsules(), (err: unknown) => {
      assert.ok(err instanceof MurCommandNotServedError, String(err));
      assert.equal(err.reason, "not-in-map");
      assert.equal(err.command, "mur ps --json");
      return true;
    });
    assert.deepEqual(mur.calls(), [["version", "--json"]]);
  });

  test("a mur that lists `ps --json` and exits 2 rejects with MurListingError, exit 2, naming it", async () => {
    mur.restore();
    mur = installMurStub(PS_EXITS_2);

    await assert.rejects(listRunningCapsules(), (err: unknown) => {
      assert.ok(err instanceof MurListingError, String(err));
      assert.equal(err.exitCode, 2);
      assert.equal(err.command, "mur ps --json");
      return true;
    });
  });
});

describe("recordDoorToken — found, none, or mur could not list", () => {
  const TOKEN = "mdt_record_token_0123456789abcdef";
  let mur: InstalledMurStub;
  afterEach(() => mur.restore());

  test("a listed token is found, non-enumerable", async () => {
    mur = installMurStub();
    mur.setRunning([runningCapsule({ session_id: "ses_launch", records_dir: "/r/ses_launch" })]);
    mur.setToken("ses_launch", TOKEN);
    const outcome = await recordDoorToken("ses_launch");
    assert.equal(outcome.kind, "found");
    assert.equal(outcome.kind === "found" && outcome.token, TOKEN);
    assert.deepEqual(Object.keys(outcome), ["kind"]);
    assert.ok(!JSON.stringify(outcome).includes(TOKEN));
    assert.deepEqual(stderrLines, []);
  });

  test("a session mur does not list is none", async () => {
    mur = installMurStub();
    mur.setRunning([runningCapsule({ session_id: "ses_other", records_dir: "/r/ses_other" })]);
    mur.setToken("ses_other", TOKEN);
    assert.deepEqual(await recordDoorToken("ses_launch"), { kind: "none" });
  });

  test("ps exiting 2 is cannot-list, with the MurListingError lines", async () => {
    mur = installMurStub(PS_EXITS_2);
    const outcome = await recordDoorToken("ses_launch");
    assert.deepEqual(outcome, {
      kind: "cannot-list",
      lines: [
        `The mur on $PATH, ${mur.bin}, could not answer \`mur ps --json\` (exit 2).`,
        "  error: unexpected argument '--json' found",
      ],
    });
    assert.deepEqual(stderrLines, [], "it never prints");
  });
});

describe("S2: readMachineCapsules — teams and standalone capsules from one listing", () => {
  const FRM = formationId("a");
  let mur: InstalledMurStub;

  beforeEach(() => {
    mur = installMurStub();
  });

  afterEach(() => {
    mur.restore();
  });

  // `mur ps --json` lists in session id order, newest first, and leaves out a record
  // whose process is gone: a member that has ended is in `capsules` only through its
  // team's census, and only from a mur that prints one.
  function teamCapsules(workStatus: "running" | "unreachable" = "running", leadExtra: object = {}): object[] {
    return [
      runningCapsule({ session_id: "ses_work", formation_id: FRM, formation_member: "worker", capsule_name: "demo-worker", status: workStatus, records_dir: "/r/ses_work" }),
      runningCapsule({ session_id: "ses_solo", capsule_name: "solo", capsule_version: "1.0.0", records_dir: "/r/ses_solo" }),
      runningCapsule({ session_id: "ses_lead", formation_id: FRM, formation_member: "lead", capsule_name: "demo-lead", records_dir: "/r/ses_lead", ...leadExtra }),
    ];
  }

  function listTeam(workStatus: "running" | "unreachable" = "running"): void {
    mur.setRunning(teamCapsules(workStatus));
  }

  const REVIEWER: NotListedEntry = { session_id: "ses_rev", formation_member: "reviewer", reason: "gone_without_ending", record_kept: true };
  const UNNAMED: NotListedEntry = { session_id: "ses_old", formation_member: null, reason: "ended", record_kept: false };

  function listTeamWithCensus(census: Parameters<typeof psFormationEntry>[1], leadExtra: object = {}): void {
    mur.setRunning(teamCapsules("running", leadExtra), { formations: [psFormationEntry(FRM, census)] });
  }

  test("groups members by team, by name, running; keeps the standalone capsule apart; prints nothing", async () => {
    listTeam();
    stderrLines = [];
    const machine = await readMachineCapsules();

    assert.equal(machine.formations.length, 1);
    const [team] = machine.formations;
    assert.equal(team.formationId, FRM);
    assert.deepEqual(team.members.map((m) => [m.name, m.status, m.record.sessionId]), [
      ["lead", "running", "ses_lead"],
      ["worker", "running", "ses_work"],
    ]);
    assert.equal(team.ended, undefined, "a mur that prints no census reports no ended member: unknown, not none");
    assert.deepEqual(machine.standalone.map((r) => r.sessionId), ["ses_solo"]);
    assert.deepEqual([...machine.capsules.keys()].sort(), ["ses_lead", "ses_solo", "ses_work"]);
    assert.equal(machine.capsules.get("ses_lead"), team.members[0].record, "the SDK's record itself, not a copy");
    assert.deepEqual(stderrLines, []);
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length, 1, "one listing");
  });

  test("a second read without a census finds ended members unknown again", async () => {
    listTeam();
    await readMachineCapsules();
    const again = await readMachineCapsules();
    assert.equal(again.formations[0].ended, undefined);
    assert.equal(again.formations[0].members.length, 2);
  });

  test("mur's census gives the ended members, named first, each with its reason in nexus's words", async () => {
    listTeam();
    const without = (await readMachineCapsules()).formations[0];
    const before = mur.calls().filter((argv) => argv[0] === "ps").length;
    listTeamWithCensus({ listed: 2, notListed: [UNNAMED, REVIEWER] });
    const [team] = (await readMachineCapsules()).formations;
    assert.deepEqual(team.ended, {
      members: [
        { name: "reviewer", sessionId: "ses_rev", reason: ENDED_REASON.gone_without_ending },
        { name: undefined, sessionId: "ses_old", reason: ENDED_REASON.ended },
      ],
      unreadableRoots: 0,
    });
    assert.deepEqual(
      team.members.map((m) => [m.name, m.status, m.record.sessionId]),
      without.members.map((m) => [m.name, m.status, m.record.sessionId]),
    );
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length - before, 1, "one listing");
  });

  test("an empty census is no ended member, not unknown", async () => {
    listTeamWithCensus({ listed: 2 });
    const [team] = (await readMachineCapsules()).formations;
    assert.deepEqual(team.ended, { members: [], unreadableRoots: 0 });
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length, 1, "one listing");
  });

  test("the roots mur could not read are carried", async () => {
    listTeamWithCensus({ listed: 2, notListed: [REVIEWER], searchedRoots: 3, unreadableRoots: 2 });
    const [team] = (await readMachineCapsules()).formations;
    assert.equal(team.ended?.unreadableRoots, 2);
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length, 1, "one listing");
  });

  test("a second read gives the same census", async () => {
    listTeamWithCensus({ listed: 2, notListed: [REVIEWER, UNNAMED] });
    const first = (await readMachineCapsules()).formations[0].ended;
    const again = (await readMachineCapsules()).formations[0].ended;
    assert.deepEqual(again, first);
    assert.equal(again?.members.length, 2);
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length, 2, "one listing per read");
  });

  test("the entry member mur names is carried: the team names it, and only its record is the entry", async () => {
    listTeamWithCensus({ listed: 2, notListed: [REVIEWER], entryMember: "lead" }, { formation_entry: true });
    const [team] = (await readMachineCapsules()).formations;
    assert.equal(team.entryMember, "lead");
    assert.equal(team.members.find((m) => m.name === "lead")?.record.formationEntry, true);
    assert.equal(team.members.find((m) => m.name === "worker")?.record.formationEntry, false);
    assert.equal(mur.calls().filter((argv) => argv[0] === "ps").length, 1, "one listing");
  });

  test("no entry member named, or no census at all, leaves the team without the key", async () => {
    listTeamWithCensus({ listed: 2, notListed: [REVIEWER] });
    const [named] = (await readMachineCapsules()).formations;
    assert.equal("entryMember" in named, false, "entry_member: null");
    listTeam();
    const [plain] = (await readMachineCapsules()).formations;
    assert.equal("entryMember" in plain, false, "no census");
  });

  test("a member mur lists as unreachable is not answering, with a reason", async () => {
    listTeam("unreachable");
    const [team] = (await readMachineCapsules()).formations;
    const worker = team.members.find((m) => m.name === "worker");
    assert.equal(worker?.status, "not-answering");
    assert.ok(worker?.reason && worker.reason.length > 0);
    assert.equal(team.members.find((m) => m.name === "lead")?.reason, undefined);
  });

  test("named members come first by name, then unnamed ones by session id, newest first", async () => {
    mur.setRunning([
      runningCapsule({ session_id: "ses_9", formation_id: FRM, records_dir: "/r/9" }),
      runningCapsule({ session_id: "ses_8", formation_id: FRM, formation_member: "zed", records_dir: "/r/8" }),
      runningCapsule({ session_id: "ses_7", formation_id: FRM, records_dir: "/r/7" }),
      runningCapsule({ session_id: "ses_6", formation_id: FRM, formation_member: "amy", records_dir: "/r/6" }),
    ]);
    const [team] = (await readMachineCapsules()).formations;
    assert.deepEqual(team.members.map((m) => m.record.sessionId), ["ses_6", "ses_8", "ses_9", "ses_7"]);
  });

  test("a member's door token stays on the record it carries", async () => {
    listTeam();
    mur.setToken("ses_lead", "tok_lead");
    const [team] = (await readMachineCapsules()).formations;
    assert.equal(team.members[0].record.doorToken, "tok_lead");
  });
});

describe("capsuleUrl", () => {
  test("gives a record's bare host:port a scheme, and leaves one that has it alone", () => {
    assert.equal(capsuleUrl("localhost:33363"), "http://localhost:33363");
    assert.equal(capsuleUrl("127.0.0.1:40551"), "http://127.0.0.1:40551");
    assert.equal(capsuleUrl("http://127.0.0.1:40551"), "http://127.0.0.1:40551");
  });
});

describe("attachTarget — unconfined", () => {
  test("carries mur's unconfined: true", () => {
    assert.equal(attachTarget(capsuleRecord({ unconfined: true })).unconfined, true);
    assert.equal(attachTarget(capsuleRecord({ unconfined: false })).unconfined, false);
  });

  test("has no unconfined key when the record has none", () => {
    assert.equal("unconfined" in attachTarget(capsuleRecord()), false);
  });
});

describe("capsuleReachable", () => {
  test("asks the capsule itself and compares the session_id it names", async () => {
    const r = { sessionId: "ses_abc", url: "127.0.0.1:40551" } as CapsuleRecord;
    const answers = (async () => ({ ok: true, json: async () => ({ session_id: "ses_abc" }) })) as unknown as typeof fetch;
    assert.equal(await capsuleReachable(r, answers), true);
  });
});

// The methods a door that serves murmur.StopSession answers, and the card shape it
// serves, as murmur's docs/content/reference/agent-card.md shows them: the door,
// capsule and stream extensions, in that order. Code under test finds an extension by
// its URI suffix, never by its position.
const STOP_CARD_METHODS = [
  "SendMessage",
  "SendStreamingMessage",
  "murmur.WatchSession",
  "GetTask",
  "ListTasks",
  "CancelTask",
  "SubscribeToTask",
  "murmur.StopSession",
];

function cardWithMethods(sessionId: string, methods: string[]): Record<string, unknown> {
  return {
    name: "demo",
    description: "Murmur capsule demo 0.1.0",
    version: "0.1.0",
    supportedInterfaces: [{ url: "http://127.0.0.1:40551", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: {
      streaming: true,
      pushNotifications: false,
      extendedAgentCard: false,
      extensions: [
        {
          uri: "https://docs.murmur.nexus/reference/agent-card/#murmur-door-v1",
          required: false,
          params: { methods, peerTasks: false },
        },
        {
          uri: "https://docs.murmur.nexus/reference/agent-card/#murmur-capsule-v1",
          required: false,
          params: { sessionId, tools: [], shell: false, network: false, planes: [] },
        },
        {
          uri: "https://docs.murmur.nexus/reference/streaming-protocol/#murmur-stream-v1",
          required: false,
          params: { frames: ["text", "thinking", "tool-call-started", "tool-call-progress", "artifact", "gap", "lagged", "connection-ack", "capsule-closed"] },
        },
      ],
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const refuses = (async () => {
  throw new Error("ECONNREFUSED");
}) as unknown as typeof fetch;

const METHOD_NOT_FOUND = { code: -32601, message: "Method not found" };

// A capsule's door: serves `card` at the agent-card path and answers every POST with
// `answer(<the request's JSON-RPC id>)`. Each call is recorded as `GET agent-card` or
// `POST <method>`, so a test can assert both which path ran and what it asked for.
function stubDoor(card: unknown, answer: (id: unknown) => unknown): { fetchImpl: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/.well-known/agent-card.json")) {
      calls.push("GET agent-card");
      return jsonResponse(card);
    }
    const body = JSON.parse(String(init?.body)) as { id: unknown; method: string };
    calls.push(`POST ${body.method}`);
    return jsonResponse(answer(body.id));
  }) as typeof fetch;
  return { fetchImpl, calls };
}

let liveChildren: { pid: number; processStart: string }[] = [];

afterEach(() => {
  for (const child of liveChildren) {
    if (processStartToken(child.pid) === child.processStart) {
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
  }
  liveChildren = [];
});

// A stand-in capsule process, returned only once it is confirmed alive, its
// `/proc/<pid>/stat` start time is readable, and (with `ignoreSigterm`) its SIGTERM
// handler is installed — the child says `ready` only after installing it. A fixed
// sleep was not enough under parallel load: a SIGTERM arriving before the handler
// killed the child at once, which the pid path reports as `already-gone`.
async function spawnLiveChild(ignoreSigterm: boolean): Promise<{ pid: number; processStart: string }> {
  const script = `${ignoreSigterm ? "process.on('SIGTERM', () => {}); " : ""}process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)`;
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  await new Promise<void>((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.includes("ready")) resolve();
    });
    child.once("exit", (code) => reject(new Error(`stand-in exited early with ${code}`)));
    child.once("error", reject);
  });
  child.stdout!.destroy();
  child.removeAllListeners();
  child.unref();

  const pid = child.pid!;
  const deadline = Date.now() + 5000;
  let processStart = processStartToken(pid);
  while ((!pidAlive(pid) || processStart === undefined) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    processStart = processStartToken(pid);
  }
  assert.equal(pidAlive(pid), true, "the stand-in is running");
  assert.notEqual(processStart, undefined, "the stand-in's start time is readable");
  const live = { pid, processStart: processStart! };
  liveChildren.push(live);
  return live;
}

// The highest allowed pid, never allocated while this suite runs.
const NEVER_PID = 0x7fffffff;

describe("probeCapsuleDoor", () => {
  test("names the session the public card's capsule extension names", async () => {
    const { fetchImpl } = stubDoor(cardWithMethods("ses_v1", STOP_CARD_METHODS), () => ({}));
    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", undefined, fetchImpl), { kind: "session", sessionId: "ses_v1" });
  });

  test("a public door is read from its card alone, even when a token is passed", async () => {
    const { fetchImpl, calls } = stubDoor(cardWithMethods("ses_v1", STOP_CARD_METHODS), () => ({}));
    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", "tok", fetchImpl), { kind: "session", sessionId: "ses_v1" });
    assert.deepEqual(calls, ["GET agent-card"]);
  });

  test("no-session for an empty card or an empty session id; silent for a throwing fetch or a 404", async () => {
    const empty = stubDoor({}, () => ({})).fetchImpl;
    const emptyId = stubDoor(cardWithMethods("", STOP_CARD_METHODS), () => ({})).fetchImpl;
    const notFound = (async () => new Response("not found", { status: 404 })) as typeof fetch;

    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", undefined, empty), { kind: "no-session" });
    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", undefined, emptyId), { kind: "no-session" });
    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", undefined, refuses), { kind: "silent" });
    assert.deepEqual(await probeCapsuleDoor("127.0.0.1:40551", undefined, notFound), { kind: "silent" });
  });
});

describe("stopCapsule (pid signal)", () => {
  test("ends a process this one did not spawn", async () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" });
    child.unref();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pidAlive(child.pid!), true, "the stand-in is running");

    const processStart = processStartToken(child.pid!)!;
    await stopCapsule({ pid: child.pid!, processStart }, 5000);
    assert.equal(pidAlive(child.pid!), false);
  });
});


// A card whose methods include no stop nexus asks: older slash-named methods, and no
// murmur.StopSession among them.
const NO_STOP_METHODS = ["message/send", "message/stream", "stream/watch", "tasks/get", "tasks/cancel", "session/stop"];

function stopAnswer(sessionId: string, canceled: string[]): (id: unknown) => unknown {
  return (id) => ({ jsonrpc: "2.0", id, result: { session_id: sessionId, canceled, residue: [] } });
}

describe("stopCapsuleByMethod", () => {
  test("S1: the door cancels the session's tasks first, then the process ends on SIGTERM", async () => {
    const child = await spawnLiveChild(false);
    let aliveAtDoor: boolean | undefined;
    const { fetchImpl, calls } = stubDoor(cardWithMethods("ses_v1", STOP_CARD_METHODS), (id) => {
      aliveAtDoor = pidAlive(child.pid);
      return stopAnswer("ses_v1", ["task_a", "task_b"])(id);
    });

    stderrLines = [];
    const report = await stopCapsuleByMethod(capsuleRecord({ sessionId: "ses_v1", ...child }), fetchImpl);
    assert.deepEqual(calls, ["GET agent-card", "POST murmur.StopSession"]);
    assert.equal(aliveAtDoor, true, "the door is asked before any signal");
    assert.equal(await waitUntilDead(child.pid), true, "a door that canceled every task still leaves the process to end");
    assert.deepEqual(report, {
      door: { kind: "canceled", taskIds: ["task_a", "task_b"] },
      process: { kind: "ended", signal: "SIGTERM" },
      line: "stopped ses_v1: its door canceled 2 tasks; the process ended on SIGTERM",
    });
    assert.deepEqual(stderrLines, [], "the stop prints nothing: the line is the caller's to show");
  });

  test("S2: a card whose methods include no stop gets no door request, and its process still ends", async () => {
    // Ignores SIGTERM, so the grace runs out and the process ends on SIGKILL.
    const child = await spawnLiveChild(true);
    const { fetchImpl, calls } = stubDoor(cardWithMethods("ses_fallback", NO_STOP_METHODS), (id) => ({
      jsonrpc: "2.0",
      id,
      error: METHOD_NOT_FOUND,
    }));

    stderrLines = [];
    const report = await stopCapsuleByMethod(
      capsuleRecord({ sessionId: "ses_fallback", url: "127.0.0.1:40552", ...child }),
      fetchImpl,
      2000,
      300,
    );
    assert.ok(calls.every((c) => !c.startsWith("POST")), JSON.stringify(calls));
    assert.deepEqual(report, {
      door: { kind: "failed", reason: "its card offers no way to cancel its tasks" },
      process: { kind: "ended", signal: "SIGKILL" },
      line: "stopped ses_fallback: its card offers no way to cancel its tasks; the process ended on SIGKILL after 0.3s",
    });
    assert.equal(await waitUntilDead(child.pid), true);
    assert.deepEqual(stderrLines, []);
  });

  test("S3: a process that ignores SIGTERM ends on SIGKILL after the grace", async () => {
    const child = await spawnLiveChild(true);
    const { fetchImpl, calls } = stubDoor(cardWithMethods("ses_v1", STOP_CARD_METHODS), stopAnswer("ses_v1", []));

    stderrLines = [];
    const report = await stopCapsuleByMethod(capsuleRecord({ sessionId: "ses_v1", ...child }), fetchImpl, 2000, 300);
    assert.deepEqual(calls, ["GET agent-card", "POST murmur.StopSession"]);
    assert.deepEqual(report, {
      door: { kind: "canceled", taskIds: [] },
      process: { kind: "ended", signal: "SIGKILL" },
      line: "stopped ses_v1: its door canceled no task; the process ended on SIGKILL after 0.3s",
    });
    assert.equal(await waitUntilDead(child.pid), true);
    assert.deepEqual(stderrLines, []);
  });

  test("S4: a door that does not answer still leaves the process to end", async () => {
    const child = await spawnLiveChild(false);

    stderrLines = [];
    const report = await stopCapsuleByMethod(
      capsuleRecord({ sessionId: "ses_unreachable", url: "127.0.0.1:40553", ...child }),
      refuses,
    );
    assert.deepEqual(report, {
      door: { kind: "failed", reason: "its door did not answer" },
      process: { kind: "ended", signal: "SIGTERM" },
      line: "stopped ses_unreachable: its door did not answer; the process ended on SIGTERM",
    });
    assert.equal(await waitUntilDead(child.pid), true);
    assert.deepEqual(stderrLines, []);
  });

  test("S5: an empty method list, a refused fetch, an unreadable card, or a door that refuses the stop each name why, with the pid already gone", async () => {
    const notFound = () => ({ jsonrpc: "2.0", id: 1, error: METHOD_NOT_FOUND });
    const cases = [
      // The SDK refuses before any request when the card does not offer a stop.
      { name: "methods: []", door: stubDoor(cardWithMethods("ses_v1", []), notFound), posts: 0, reason: "its card offers no way to cancel its tasks" },
      { name: "ECONNREFUSED", door: { fetchImpl: refuses, calls: [] as string[] }, posts: 0, reason: "its door did not answer" },
      // No readable door extension leaves the SDK not knowing what is served, so it asks.
      { name: "malformed card", door: stubDoor({ capabilities: { extensions: 5 } }, notFound), posts: 1, reason: "its door refused to cancel its tasks (error -32601)" },
      { name: "door answers -32601", door: stubDoor(cardWithMethods("ses_v1", STOP_CARD_METHODS), notFound), posts: 1, reason: "its door refused to cancel its tasks (error -32601)" },
    ];

    for (const { name, door, posts, reason } of cases) {
      stderrLines = [];
      const report = await stopCapsuleByMethod(
        capsuleRecord({ sessionId: "ses_v1", pid: NEVER_PID, processStart: "irrelevant" }),
        door.fetchImpl,
      );
      assert.deepEqual(
        report,
        {
          door: { kind: "failed", reason },
          process: { kind: "already-gone" },
          line: `ses_v1 was already stopped: ${reason}; the process had already exited`,
        },
        name,
      );
      assert.equal(door.calls.filter((c) => c.startsWith("POST")).length, posts, `${name}: ${JSON.stringify(door.calls)}`);
      assert.deepEqual(stderrLines, [], name);
    }
  });

  test("S6: reports a refusal without ever claiming a stop, when the pid's identity cannot be confirmed", async () => {
    // A live pid whose start-time token cannot be read is "unverified", not "gone" —
    // stopCapsule then falls to a door probe, which here (a throwing fetchImpl) also
    // cannot confirm identity, so the process step is refused. `fs.readFileSync` is
    // patched only for this pid's `/proc/<pid>/stat` to force that unreadable state
    // deterministically, since a live process's stat is otherwise always readable.
    const child = await spawnLiveChild(false);

    const originalReadFileSync = fs.readFileSync;
    // @ts-expect-error — overload signature not needed for this narrow patch
    fs.readFileSync = (target: unknown, ...rest: unknown[]) => {
      if (String(target).includes(`/${child.pid}/stat`)) {
        throw new Error("simulated unreadable /proc/<pid>/stat");
      }
      return (originalReadFileSync as (...args: unknown[]) => unknown)(target, ...rest);
    };

    stderrLines = [];
    let report: Awaited<ReturnType<typeof stopCapsuleByMethod>>;
    try {
      report = await stopCapsuleByMethod(
        capsuleRecord({ sessionId: "ses_refused", url: "127.0.0.1:40554", pid: child.pid }),
        refuses,
        100,
      );
    } finally {
      fs.readFileSync = originalReadFileSync;
    }

    assert.equal(report.process.kind, "refused");
    const reason = (report.process as { reason: string }).reason;
    assert.equal(typeof reason, "string");
    assert.ok(reason.length > 0);
    assert.equal(
      report.line,
      `could not stop ses_refused: its door did not answer; the process is still running: ${reason}`,
      "the line never claims a stop happened",
    );
    assert.deepEqual(stderrLines, []);
  });

  test("S6b: reports already-gone, not a claimed stop, for a dead pid", async () => {
    stderrLines = [];
    const report = await stopCapsuleByMethod(
      capsuleRecord({
        sessionId: "ses_gone",
        url: "127.0.0.1:40555",
        pid: NEVER_PID,
        processStart: processStartToken(NEVER_PID) ?? "irrelevant",
      }),
      refuses,
    );
    assert.deepEqual(report, {
      door: { kind: "failed", reason: "its door did not answer" },
      process: { kind: "already-gone" },
      line: "ses_gone was already stopped: its door did not answer; the process had already exited",
    });
    assert.deepEqual(stderrLines, []);
  });
});
