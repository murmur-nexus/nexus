// bc2a0b15: the subscription pass and the deliverer against real fake doors on
// loopback: one task per event asked for, at least once and in order, retried
// with backoff while a door is down or refuses, never on the tick's path.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";

import { openBoard, type BoardService, type StoredCard } from "../src/transit/board/index.js";
import type { Preset } from "../src/transit/preset/index.js";
import type { TickReport } from "../src/transit/run/index.js";
import {
  a2aDeliverySend,
  createDeliverer,
  NEVER_TAKEN_ERROR,
  createSubscriptionFeed,
  type Deliverer,
  type SubscriptionEvent,
  type SubscriptionEventKind,
} from "../src/transit/subscriptions/index.js";
import { startFakeDoor, type FakeDoor, type FakeDoorOptions } from "./support/fakeDoor.js";
import { dmn, loadTestPreset, makeRunProject, seedCards, type StageSpec } from "./support/transitRun.js";

const STALLING: StageSpec[] = [{ name: "Build", script: { apply: "echo boom >&2; exit 1" } }, { name: "Done", roster: null }];
const EMPTY: TickReport = { entries: [], idle: true };
const BASE_MS = 20;

interface Rig {
  dir: string;
  board: BoardService;
  preset: Preset;
  cards: StoredCard[];
  deliverer: Deliverer;
  feed: ReturnType<typeof createSubscriptionFeed>;
  close(): Promise<void>;
}

async function rig(cardCount = 2): Promise<Rig> {
  const p = makeRunProject({ stages: STALLING, workspace: "none" });
  const board = await openBoard({ projectDir: p.dir });
  const cards = await seedCards(board, Array.from({ length: cardCount }, (_, i) => ({ title: `Card ${i + 1}`, stage: "Build" })));
  const preset = await loadTestPreset(p.presetFile);
  const deliverer = createDeliverer({ board, tokenFor: async () => undefined, backoffBaseMs: BASE_MS });
  const feed = createSubscriptionFeed({ board, projectDir: p.dir, preset, daemonId: dmn(1), kick: () => deliverer.kick() });
  return {
    dir: p.dir,
    board,
    preset,
    cards,
    deliverer,
    feed,
    async close() {
      await deliverer.stop(200);
      await board.close();
    },
  };
}

async function subscribe(board: BoardService, name: string, door: string, events: SubscriptionEventKind[]): Promise<void> {
  const event = await board.write((tx) =>
    tx.appendEvent({ cardId: null, kind: "subscriber-registered", payload: { name, door, events, replaced: false, actor: "test" }, needsHuman: false }),
  );
  await board.subscribe({ name, door, events, actor: "test", registrationEventId: event.eventId });
}

async function stall(board: BoardService, card: StoredCard, reason = `the apply script of "Build" failed (exit 1): boom`): Promise<string> {
  const event = await board.write((tx) => {
    tx.setCardStatus(card.cardId, "stalled");
    return tx.appendEvent({ cardId: card.cardId, kind: "card-stalled", payload: { reason, track: "Build", fence: 1 }, needsHuman: true, reason });
  });
  return event.eventId;
}

async function until(what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const by = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > by) assert.fail(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The events the door was sent, parsed out of each SendMessage's task text. */
function received(door: FakeDoor): SubscriptionEvent[] {
  return door.requests
    .filter((r) => r.rpcMethod === "SendMessage")
    .map((r) => {
      const text = ((r.params?.message as { parts: { text: string }[] }).parts[0].text);
      const lines = text.split("\n");
      return JSON.parse(lines[3]) as SubscriptionEvent;
    });
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((r) => server.close(() => r()));
  return port;
}

/** A TCP server that accepts and never answers. */
async function hangingDoor(): Promise<{ url: string; connections: () => number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let count = 0;
  const server = net.createServer((socket) => {
    count++;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    connections: () => count,
    close: () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  };
}

async function door(opts: Partial<FakeDoorOptions> = {}): Promise<FakeDoor> {
  return startFakeDoor({ sessionId: "ses_door", distinctTaskIds: true, ...opts });
}

test("a door subscribed to stalled gets one task per stall, with the event's fields; needs_human is not sent to it", async () => {
  const r = await rig(2);
  const d = await door();
  try {
    await subscribe(r.board, "ops", d.url, ["stalled"]);
    const first = await stall(r.board, r.cards[0]);
    const second = await stall(r.board, r.cards[1], "second reason");
    assert.deepEqual(await r.feed.pass(EMPTY), []);
    await until("two deliveries", async () => (await r.board.listSubscribers())[0].delivered === 2);
    const got = received(d);
    assert.equal(got.length, 2);
    assert.deepEqual(got[0], {
      transitEvent: 1,
      id: `stalled:${first}`,
      kind: "stalled",
      board: r.dir,
      card: { cardId: r.cards[0].cardId, number: 1, title: "Card 1", stage: "Build" },
      address: "Build",
      reason: `the apply script of "Build" failed (exit 1): boom`,
      outcome: null,
      logEntry: { eventId: first, kind: "card-stalled", at: got[0].logEntry.at },
    });
    assert.equal(got[1].id, `stalled:${second}`);
    assert.equal(got[1].card?.number, 2);
    const text = (d.requests.find((q) => q.rpcMethod === "SendMessage")!.params!.message as { parts: { text: string }[] }).parts[0].text;
    assert.match(text, /^Transit stalled on card 1 at Build: the apply script of "Build" failed \(exit 1\): boom\n\n```json\n/);
    assert.ok(d.requests.some((q) => q.rpcMethod === "GetTask"), "the deliverer reads the task's state");

    const [state] = await r.board.listSubscribers();
    assert.equal(state.pending, 0);
    assert.deepEqual(state.lastDelivery?.deliveryId, `stalled:${second}`);
    assert.equal(state.lastDelivery?.taskId, "tsk_2");

    // A second pass sends nothing again.
    await r.feed.pass(EMPTY);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(received(d).length, 2);
  } finally {
    await r.close();
    await d.close();
  }
});

test("a door that is down receives the event once it is back on the same port, under the same id", async () => {
  const r = await rig(1);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let d: FakeDoor | null = null;
  try {
    await subscribe(r.board, "ops", url, ["stalled"]);
    const eventId = await stall(r.board, r.cards[0]);
    await r.feed.pass(EMPTY);
    await until("a failed attempt", async () => (await r.board.listSubscribers())[0].failing !== null);
    const [failing] = await r.board.listSubscribers();
    assert.equal(failing.pending, 1);
    assert.equal(failing.delivered, 0);
    assert.ok(failing.failing!.lastError !== null);

    d = await door({ port });
    await until("the delivery", async () => (await r.board.listSubscribers())[0].delivered === 1);
    assert.deepEqual(received(d).map((e) => e.id), [`stalled:${eventId}`]);
    assert.equal((await r.board.listSubscribers())[0].failing, null);
  } finally {
    await r.close();
    await d?.close();
  }
});

test("control: a door that accepts and never answers does not delay the pass; stop aborts it within grace and the row stays pending", async () => {
  const r = await rig(1);
  const hang = await hangingDoor();
  try {
    await subscribe(r.board, "ops", hang.url, ["stalled"]);
    await stall(r.board, r.cards[0]);
    const started = Date.now();
    await r.feed.pass(EMPTY);
    assert.ok(Date.now() - started < 1000, `the pass took ${Date.now() - started} ms`);
    await until("the send to reach the door", () => hang.connections() > 0);
    // A second pass while the send hangs is just as quick.
    const again = Date.now();
    await stall(r.board, r.cards[0], "again");
    await r.feed.pass(EMPTY);
    assert.ok(Date.now() - again < 1000);

    const stopping = Date.now();
    await r.deliverer.stop(300);
    assert.ok(Date.now() - stopping < 2000, `stop took ${Date.now() - stopping} ms`);
    const [state] = await r.board.listSubscribers();
    assert.equal(state.pending, 2);
    assert.equal(state.delivered, 0);
    assert.equal(state.failing, null, "an aborted send records no failure");
    assert.equal((await r.board.nextDelivery("ops"))!.attempts, 0);
  } finally {
    await r.close();
    await hang.close();
  }
});

test("two subscribers both receive it; a third subscribed to other kinds does not, and its cursor still moves", async () => {
  const r = await rig(1);
  const a = await door();
  const b = await door();
  const c = await door();
  try {
    await subscribe(r.board, "a", a.url, ["stalled"]);
    await subscribe(r.board, "b", b.url, ["needs_human", "stalled"]);
    await subscribe(r.board, "c", c.url, ["done"]);
    const eventId = await stall(r.board, r.cards[0]);
    await r.feed.pass(EMPTY);
    await until("a and b", async () => {
      const s = await r.board.listSubscribers();
      return s[0].delivered === 1 && s[1].delivered === 2;
    });
    assert.deepEqual(received(a).map((e) => e.id), [`stalled:${eventId}`]);
    assert.deepEqual(received(b).map((e) => e.id), [`stalled:${eventId}`, `needs_human:${eventId}`]);
    assert.deepEqual(received(c), []);
    const third = (await r.board.listSubscribers())[2];
    assert.equal(third.cursor, eventId);
    assert.equal(third.pending, 0);
  } finally {
    await r.close();
    await Promise.all([a.close(), b.close(), c.close()]);
  }
});

test("a rejected task is retried with backoff, and the deliveries behind it wait their turn", async () => {
  const r = await rig(2);
  let sends = 0;
  const d = await door({ sendMessageState: () => (++sends <= 2 ? "TASK_STATE_REJECTED" : "TASK_STATE_SUBMITTED") });
  try {
    await subscribe(r.board, "ops", d.url, ["stalled"]);
    const first = await stall(r.board, r.cards[0]);
    const second = await stall(r.board, r.cards[1]);
    await r.feed.pass(EMPTY);
    await until("both delivered", async () => (await r.board.listSubscribers())[0].delivered === 2);
    assert.deepEqual(received(d).map((e) => e.id), [`stalled:${first}`, `stalled:${first}`, `stalled:${first}`, `stalled:${second}`]);
    const [state] = await r.board.listSubscribers();
    assert.equal(state.failing, null);
    assert.equal(state.lastDelivery?.deliveryId, `stalled:${second}`);
  } finally {
    await r.close();
    await d.close();
  }
});

/** A door that accepts SendMessage with a submitted task, then drops the connection of every GetTask. */
async function getTaskDroppingDoor(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => (body += c.toString()));
    req.on("end", () => {
      const rpc = JSON.parse(body) as { id: unknown; method: string };
      if (rpc.method === "GetTask") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { task: { id: "tsk_9", contextId: "ctx_1", status: { state: "TASK_STATE_SUBMITTED" } } } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

test("a2aDeliverySend: a rejected task the door never took fails; a submitted one, or a GetTask lost to the network, is delivered", async () => {
  const opts = () => ({ timeoutMs: 5000, signal: new AbortController().signal });
  // murmur answers a full queue with a rejected task it never stores, so GetTask on it is -32001.
  const busy = await door({ sendMessageState: "TASK_STATE_REJECTED" });
  const open = await door();
  const dropping = await getTaskDroppingDoor();
  try {
    assert.deepEqual(await a2aDeliverySend(busy.url, "hello", opts()), { ok: false, error: NEVER_TAKEN_ERROR });
    assert.deepEqual(
      busy.requests.map((r) => r.rpcMethod),
      ["SendMessage", "GetTask"],
    );
    assert.deepEqual(await a2aDeliverySend(open.url, "hello", opts()), { ok: true, taskId: "tsk_1" });
    assert.deepEqual(await a2aDeliverySend(dropping.url, "hello", opts()), { ok: true, taskId: "tsk_9" });
  } finally {
    await Promise.all([busy.close(), open.close(), dropping.close()]);
  }
});

test("a failure streak becomes exactly one failed and one recovered event, however many retries run", async () => {
  const r = await rig(1);
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  let d: FakeDoor | null = null;
  try {
    await subscribe(r.board, "ops", url, ["stalled"]);
    await stall(r.board, r.cards[0]);
    const entries = [...(await r.feed.pass(EMPTY))];
    await until("three failed attempts", async () => ((await r.board.listSubscribers())[0].failing?.attempts ?? 0) >= 3);
    for (let i = 0; i < 3; i++) entries.push(...(await r.feed.pass(EMPTY)));
    await until("more failed attempts", async () => ((await r.board.listSubscribers())[0].failing?.attempts ?? 0) >= 4);
    entries.push(...(await r.feed.pass(EMPTY)));

    d = await door({ port });
    await until("the delivery", async () => (await r.board.listSubscribers())[0].delivered === 1);
    for (let i = 0; i < 3; i++) entries.push(...(await r.feed.pass(EMPTY)));

    const log = await r.board.listEvents();
    const failed = log.filter((e) => e.kind === "subscriber-delivery-failed");
    const recovered = log.filter((e) => e.kind === "subscriber-delivery-recovered");
    assert.equal(failed.length, 1);
    assert.equal(recovered.length, 1);
    assert.equal(failed[0].cardId, r.cards[0].cardId);
    assert.equal(recovered[0].cardId, r.cards[0].cardId);
    assert.ok(failed[0].eventId < recovered[0].eventId);
    const fp = failed[0].payload as Record<string, unknown>;
    assert.equal(fp.name, "ops");
    assert.equal(fp.door, url);
    assert.match(String(fp.deliveryId), /^stalled:evt_/);
    assert.ok(typeof fp.error === "string" && fp.error !== "");
    const rp = recovered[0].payload as Record<string, unknown>;
    assert.ok(typeof rp.failedForMs === "number" && rp.failedForMs >= 0);
    assert.ok(typeof rp.attempts === "number" && rp.attempts >= 4);

    const subscriberEntries = entries.filter((e) => e.kind === "subscriber");
    assert.equal(subscriberEntries.length, 2);
    assert.match(JSON.stringify(subscriberEntries[0]), /"state":"failing"/);
    assert.match(JSON.stringify(subscriberEntries[1]), /"state":"recovered"/);
    // Neither is delivered to the subscriber itself.
    assert.deepEqual(received(d).map((e) => e.kind), ["stalled"]);
  } finally {
    await r.close();
    await d?.close();
  }
});

test("a preset reload and a host-capacity hold are written once, and reach a subscriber that asked for them", async () => {
  const r = await rig(1);
  const d = await door();
  try {
    await subscribe(r.board, "ops", d.url, ["preset_reloaded", "capacity_held"]);
    const card = r.cards[0];
    const wait = (ceiling: "memory" | "stage"): TickReport => ({
      idle: true,
      entries: [
        {
          kind: "waiting",
          cardId: card.cardId,
          number: card.number,
          stage: "Build",
          address: "Build",
          rule: "capacity",
          point: "dispatch",
          to: null,
          wait: { rule: "capacity", summary: "s", heldBy: [], release: "when", ceiling },
          reason: `held: ${ceiling}`,
        },
      ],
    });
    r.feed.usePreset(r.preset, [{}]);
    await r.feed.pass(wait("memory"));
    await r.feed.pass(wait("memory"));
    await r.feed.pass(wait("stage"));
    await until("two deliveries", async () => (await r.board.listSubscribers())[0].delivered === 2);
    const log = await r.board.listEvents();
    const reloads = log.filter((e) => e.kind === "preset-reloaded");
    assert.equal(reloads.length, 1);
    assert.deepEqual(reloads[0].payload, { file: r.preset.file, stages: ["Build", "Done"], warnings: 1, actor: dmn(1) });
    const holds = log.filter((e) => e.kind === "card-capacity-held");
    assert.equal(holds.length, 1);
    assert.deepEqual(holds[0].payload, { address: "Build", rule: "capacity", ceiling: "memory", reason: "held: memory", actor: dmn(1) });
    assert.deepEqual(received(d).map((e) => [e.kind, e.reason, e.card?.number ?? null]), [
      ["preset_reloaded", `the preset ${r.preset.file} was reloaded`, null],
      ["capacity_held", "held: memory", 1],
    ]);
  } finally {
    await r.close();
    await d.close();
  }
});
