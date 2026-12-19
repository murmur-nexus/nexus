// bc2a0b15: `nexus transit subscribe|unsubscribe|subscribers`, and the drivers
// sending a subscribed door the board's events: `tick` delivers what its pass
// queued, a delivery left pending by one driver goes out with the next, a daemon
// tells its subscribers of a preset reload, and notify works beside them.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";

import Database from "better-sqlite3";

import { openBoard, type BoardService } from "../src/transit/board/index.js";
import { runTransitCli } from "../src/transit/cli.js";
import { TRANSIT_USAGE } from "../src/transit/usage.js";
import type { TransitCliIo } from "../src/transit/command.js";
import type { SubscriberState, SubscriptionEvent } from "../src/transit/subscriptions/index.js";
import { startFakeDoor, type FakeDoor } from "./support/fakeDoor.js";
import { patchPreset } from "./support/intervene.js";
import { makeProject } from "./support/transitBoard.js";
import { makeRunProject, seedCards, type SeedCard, type StageSpec } from "./support/transitRun.js";

const STALLING: StageSpec[] = [{ name: "Build", script: { apply: "echo boom >&2; exit 1" } }, { name: "Done", roster: null }];
const LOG_COMMAND = 'echo "$state|$number" >> "$board/notify.log"';

interface Run {
  code: number;
  out: string;
  err: string;
}

/** Runs the CLI with no `mur ps` behind the deliverer's token lookup and a short backoff. */
async function cli(dir: string, argv: string[], extra: Partial<TransitCliIo> = {}): Promise<Run> {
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
    subscriptionDelivery: { tokenFor: async () => undefined, backoffBaseMs: 10 },
    ...extra,
  });
  return { code, out, err };
}

async function project(cards: SeedCard[] = [{ title: "Stall me", stage: "Build" }], notify?: Record<string, unknown>) {
  const p = makeRunProject({ stages: STALLING, workspace: "none" });
  if (notify !== undefined) patchPreset(p.presetFile, (_stages, preset) => void (preset.notify = notify));
  const board = await openBoard({ projectDir: p.dir });
  await seedCards(board, cards);
  await board.close();
  return p;
}

async function withBoard<T>(dir: string, fn: (board: BoardService) => Promise<T>): Promise<T> {
  const board = await openBoard({ projectDir: dir });
  try {
    return await fn(board);
  } finally {
    await board.close();
  }
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function received(door: FakeDoor): SubscriptionEvent[] {
  return door.requests
    .filter((r) => r.rpcMethod === "SendMessage")
    .map((r) => JSON.parse((r.params?.message as { parts: { text: string }[] }).parts[0].text.split("\n")[3]) as SubscriptionEvent);
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

async function subscribers(dir: string): Promise<SubscriberState[]> {
  const run = await cli(dir, ["subscribers", "--json", "--project", dir]);
  assert.equal(run.code, 0, run.err);
  return JSON.parse(run.out) as SubscriberState[];
}

test("subscribe, subscribers, unsubscribe: their text, exit codes and events, and the preset never touched", async () => {
  const p = await project();
  const before = sha256(p.presetFile);
  const { dir } = p;

  const none = await cli(dir, ["subscribers", "--project", dir]);
  assert.deepEqual(none, { code: 0, out: "no subscribers\n", err: "" });

  const sub = await cli(dir, ["subscribe", "127.0.0.1:47123", "--name", "ops", "--events", "done,stalled", "--project", dir], { actor: "ops-capsule" });
  assert.equal(sub.code, 0, sub.err);
  assert.equal(
    sub.out,
    "subscribed ops: http://127.0.0.1:47123 (events: stalled, done); events stored from now on are sent to it once a tick, run or daemon passes over the board\n",
  );
  const upd = await cli(dir, ["subscribe", "http://localhost:47124/", "--name", "ops", "--project", dir]);
  assert.equal(upd.code, 0, upd.err);
  assert.match(upd.out, /^updated ops: http:\/\/localhost:47124 \(events: needs_human, waiting, stalled, run_finished, done, preset_reloaded, capacity_held\); /);

  const listed = await cli(dir, ["subscribers", "--project", dir]);
  assert.equal(listed.code, 0, listed.err);
  const lines = listed.out.trimEnd().split("\n");
  assert.equal(lines.length, 2, listed.out);
  assert.match(lines[0], /^ops {2}http:\/\/localhost:47124 {2}events needs_human, waiting, stalled, run_finished, done, preset_reloaded, capacity_held {2}since \d{4}-\d\d-\d\d \d\d:\d\d UTC by ops-capsule$/);
  assert.equal(lines[1], "    delivered none yet");

  const [json] = await subscribers(dir);
  assert.deepEqual(Object.keys(json), [
    "name", "door", "events", "registeredAt", "registeredBy", "cursor", "delivered", "lastDelivery", "pending", "oldestPendingAt", "nextAttemptAt", "failing",
    // 156ea74e: whether it is an operator.
    "operator",
  ]);
  assert.equal(json.operator, false);
  assert.equal(json.registeredBy, "ops-capsule");
  assert.match(String(json.cursor), /^evt_/);

  const gone = await cli(dir, ["unsubscribe", "nobody", "--project", dir]);
  assert.deepEqual(gone, { code: 1, out: "", err: 'nexus transit unsubscribe: no subscriber "nobody" on this board\n' });
  const unsub = await cli(dir, ["unsubscribe", "ops", "--project", dir]);
  assert.deepEqual(unsub, { code: 0, out: "unsubscribed ops; dropped 0 pending deliveries\n", err: "" });
  assert.equal((await cli(dir, ["subscribers", "--project", dir])).out, "no subscribers\n");
  assert.deepEqual(await subscribers(dir), []);

  await withBoard(dir, async (board) => {
    const events = (await board.listEvents()).filter((e) => e.kind.startsWith("subscriber-"));
    assert.deepEqual(events.map((e) => e.kind), ["subscriber-registered", "subscriber-registered", "subscriber-removed"]);
    assert.deepEqual(events[0].payload, { name: "ops", door: "http://127.0.0.1:47123", events: ["stalled", "done"], replaced: false, actor: "ops-capsule" });
    assert.equal((events[1].payload as { replaced: boolean }).replaced, true);
    assert.match(String((events[2].payload as { actor: string }).actor), /via nexus transit unsubscribe$/);
    assert.deepEqual((events[2].payload as { dropped: number }).dropped, 0);
    assert.equal(events[0].cardId, null);
    assert.equal(events[0].actor, "ops-capsule");
    const history = await board.history();
    assert.ok(history.commits.some((c) => c.message.startsWith("subscribe (ops-capsule): subscriber-registered")), history.commits.map((c) => c.message).join("\n"));
  });
  assert.equal(sha256(p.presetFile), before, "registration never touches the preset");
  assert.ok(TRANSIT_USAGE.includes("nexus transit subscribe    <door> --name <name>"));
});

test("70fdc6e9 S9: the frozen preset's operator line subscribes; the claim window's lease columns stay NULL and out of --json", async () => {
  const p = await project();
  const { dir } = p;
  // scripts/board.sh of the frozen runtime-rust-sdlc preset.
  const sub = await cli(dir, ["subscribe", "127.0.0.1:47123", "--name", "operator", "--operator", "--events", "escalation", "--project", dir]);
  assert.equal(sub.code, 0, sub.err);
  const [first] = await subscribers(dir);
  assert.equal(first.operator, true);
  assert.deepEqual(first.events, ["escalation"]);
  assert.ok(!Object.hasOwn(first, "operatorEventId"), JSON.stringify(first));

  const again = await cli(dir, ["subscribe", "127.0.0.1:47124", "--name", "operator", "--operator", "--events", "escalation", "--project", dir]);
  assert.equal(again.code, 0, again.err);
  const [second] = await subscribers(dir);
  assert.equal(second.operator, true);
  assert.equal(second.door, "http://127.0.0.1:47124");
  assert.ok(!Object.hasOwn(second, "operatorEventId"));

  const db = new Database(path.join(dir, ".nexus", "transit", "board", "leases.sqlite"), { fileMustExist: true, readonly: true });
  try {
    const row = db.prepare("SELECT operator, operator_event_id, door_silent_since, door_probed_at FROM subscribers WHERE name = 'operator'").get();
    assert.deepEqual({ ...(row as object) }, { operator: 1, operator_event_id: null, door_silent_since: null, door_probed_at: null });
  } finally {
    db.close();
  }
});

test("refusals: usage errors exit 2, a door not on this host says so, no board exits 1; under --json an error document", async () => {
  const p = await project();
  const { dir } = p;
  const usage = async (argv: string[], pattern: RegExp) => {
    const run = await cli(dir, [...argv, "--project", dir]);
    assert.equal(run.code, 2, `${argv.join(" ")}: ${run.err}`);
    assert.equal(run.out, "");
    assert.match(run.err, pattern);
  };
  await usage(["subscribe", "https://example.com", "--name", "x"], /the door "https:\/\/example.com" must be a capsule on this host, at a loopback address/);
  await usage(["subscribe", "127.0.0.1:1"], /--name <name> is required/);
  await usage(["subscribe", "--name", "x"], /give one door/);
  await usage(["subscribe", "127.0.0.1:1", "127.0.0.1:2", "--name", "x"], /give one door/);
  await usage(["subscribe", "127.0.0.1:1", "--name", "Bad Name"], /subscriber name/);
  await usage(["subscribe", "127.0.0.1:1", "--name", "x", "--events", "stalled,nope"], /"nope" is not an event kind; the kinds are needs_human, waiting/);
  await usage(["unsubscribe"], /name one subscriber/);
  await usage(["subscribers", "extra"], /nexus transit subscribers: /);

  const empty = makeProject("subscribe-none");
  const noBoard = await cli(empty, ["subscribe", "127.0.0.1:1", "--name", "x", "--project", empty]);
  assert.equal(noBoard.code, 1);
  assert.match(noBoard.err, /^nexus transit: no board in /);
  assert.equal((await cli(empty, ["unsubscribe", "x", "--project", empty])).code, 1);

  const jsonUsage = await cli(dir, ["subscribers", "--json", "--bogus", "--project", dir]);
  assert.equal(jsonUsage.code, 2);
  assert.equal(jsonUsage.err, "");
  const doc = JSON.parse(jsonUsage.out) as { error: { code: string; message: string } };
  assert.equal(doc.error.code, "usage");
  assert.equal(jsonUsage.out.split("\n").length, 2, "one document on one line");
  const jsonNoBoard = await cli(empty, ["subscribers", "--json", "--project", empty]);
  assert.equal(jsonNoBoard.code, 1);
  assert.equal((JSON.parse(jsonNoBoard.out) as { error: { code: string } }).error.code, "no-board");
  assert.ok(!fs.existsSync(path.join(empty, ".nexus", "transit", "board", "leases.sqlite")), "no board is created");
});

test("tick over a stalling board delivers the stall to a subscribed door, and subscribers shows it", async () => {
  const p = await project();
  const door = await startFakeDoor({ sessionId: "ses_ops", distinctTaskIds: true });
  try {
    const sub = await cli(p.dir, ["subscribe", door.url, "--name", "ops", "--events", "stalled", "--project", p.dir]);
    assert.equal(sub.code, 0, sub.err);
    const tick = await cli(p.dir, ["tick", "--project", p.dir]);
    assert.equal(tick.code, 0, tick.err);
    assert.match(tick.out, /^stalled {4}card 1 {2}Build/m);
    const got = received(door);
    assert.equal(got.length, 1, JSON.stringify(door.requests));
    assert.equal(got[0].kind, "stalled");
    assert.equal(got[0].card?.number, 1);
    assert.equal(got[0].board, p.dir);
    assert.match(got[0].reason, /^the apply script of "Build" failed \(exit 1\): boom/);

    const listed = await cli(p.dir, ["subscribers", "--project", p.dir]);
    assert.match(listed.out, new RegExp(`\\n {4}delivered 1, last \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC \\(${got[0].id.replace(/[.:-]/g, "\\$&")}, task tsk_1\\)\\n$`));
    const [state] = await subscribers(p.dir);
    assert.equal(state.delivered, 1);
    assert.equal(state.pending, 0);
  } finally {
    await door.close();
  }
});

test("a delivery left pending by a tick whose door was down goes out with the next tick, under the same id", async () => {
  const p = await project([
    { title: "One", stage: "Build" },
  ]);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const sub = await cli(p.dir, ["subscribe", url, "--name", "ops", "--events", "stalled", "--project", p.dir]);
  assert.equal(sub.code, 0, sub.err);
  const first = await cli(p.dir, ["tick", "--project", p.dir]);
  assert.equal(first.code, 0, first.err);
  // The send fails after the tick's last pass, so the next driver's first pass logs the streak.
  assert.doesNotMatch(first.out, /^subscriber /m);
  const [pending] = await subscribers(p.dir);
  assert.equal(pending.pending, 1);
  assert.equal(pending.delivered, 0);
  assert.ok(pending.failing !== null);
  const listed = await cli(p.dir, ["subscribers", "--project", p.dir]);
  assert.match(listed.out, /\n {4}pending 1, oldest \d+s, next attempt in \d+s\n {4}failing since .+ UTC: \d+ attempts; last error: .+\n$/);

  const door = await startFakeDoor({ sessionId: "ses_ops", port, distinctTaskIds: true });
  try {
    await new Promise((r) => setTimeout(r, 100));
    const second = await cli(p.dir, ["tick", "--project", p.dir]);
    assert.equal(second.code, 0, second.err);
    const got = received(door);
    assert.equal(got.length, 1);
    assert.match(got[0].id, /^stalled:evt_/);
    const [state] = await subscribers(p.dir);
    assert.equal(state.delivered, 1);
    assert.equal(state.lastDelivery?.deliveryId, got[0].id);
    assert.equal(state.pending, 0);
    assert.equal(state.failing, null);
    await withBoard(p.dir, async (board) => {
      const log = await board.listEvents();
      const stalled = log.find((e) => e.kind === "card-stalled")!;
      assert.equal(got[0].id, `stalled:${stalled.eventId}`);
    });
    const third = await cli(p.dir, ["tick", "--project", p.dir]);
    assert.equal(third.code, 0, third.err);
    const lines = `${second.out}${third.out}`.split("\n").filter((l) => l.startsWith("subscriber "));
    assert.equal(lines.length, 2, `${second.out}${third.out}`);
    assert.match(lines[0], /^subscriber ops {2}failing: delivery to http:\/\/127\.0\.0\.1:\d+ failed: .+; retrying with backoff$/);
    assert.match(lines[1], /^subscriber ops {2}recovered: delivered to http:\/\/127\.0\.0\.1:\d+ after failing for \d+s$/);
    const logs = await cli(p.dir, ["logs", "1", "--project", p.dir]);
    assert.equal(logs.out.split("\n").filter((l) => / subscriber-delivery-failed {2}ops /.test(l)).length, 1, logs.out);
    assert.equal(logs.out.split("\n").filter((l) => / subscriber-delivery-recovered {2}ops /.test(l)).length, 1, logs.out);
  } finally {
    await door.close();
  }
});

test("a daemon tells a subscriber of a preset reload; notify and a subscriber both fire once per stall", async () => {
  const p = await project([{ title: "Stall me", stage: "Build" }], { command: LOG_COMMAND });
  const door = await startFakeDoor({ sessionId: "ses_ops", distinctTaskIds: true });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  try {
    const sub = await cli(p.dir, ["subscribe", door.url, "--name", "ops", "--events", "stalled,preset_reloaded", "--project", p.dir]);
    assert.equal(sub.code, 0, sub.err);
    const daemon = runTransitCli(["daemon", "--project", p.dir, "--interval", "1"], {
      cwd: p.dir,
      stdout,
      stderr,
      interactive: false,
      subscriptionDelivery: { tokenFor: async () => undefined, backoffBaseMs: 10 },
    });
    const until = async (what: string, ok: () => boolean) => {
      const by = Date.now() + 20_000;
      while (!ok()) {
        if (Date.now() > by) assert.fail(`timed out waiting for ${what}\nstdout:\n${out}\nstderr:\n${err}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    try {
      await until("the stall's delivery", () => received(door).some((e) => e.kind === "stalled"));
      patchPreset(p.presetFile, (stages) => void (stages[0].concurrency = 2));
      await until("the reload", () => /^preset {5}reloaded from /m.test(out));
      await until("the reload's delivery", () => received(door).some((e) => e.kind === "preset_reloaded"));
    } finally {
      process.emit("SIGINT");
    }
    assert.equal(await daemon, 0, err);
    const kinds = received(door).map((e) => e.kind);
    assert.deepEqual(kinds, ["stalled", "preset_reloaded"]);
    const reload = received(door)[1];
    assert.equal(reload.card, null);
    assert.equal(reload.reason, `the preset ${p.presetFile} was reloaded`);
    const notified = fs.readFileSync(path.join(p.dir, "notify.log"), "utf8").split("\n").filter((l) => l !== "");
    assert.deepEqual(notified, ["needs_human|1"]);
    await withBoard(p.dir, async (board) => {
      const log = await board.listEvents();
      assert.equal(log.filter((e) => e.kind === "preset-reloaded").length, 1);
      assert.equal(log.filter((e) => e.kind === "card-notified").length, 1);
    });
  } finally {
    await door.close();
  }
});
