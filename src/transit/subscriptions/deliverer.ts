import { A2ATaskNotFoundError, getTask, sendTask } from "murmur-sdk-ts";

import { A2AUnauthorizedError, listRunningCapsulesQuietly } from "../../capsuleRegistry.js";
import { resolveUrlDoorToken } from "../../doorToken.js";
import type { BoardService } from "../board/index.js";
import { formatDeliveryTask } from "./message.js";
import type { SubscriptionEvent } from "./types.js";
import { errorMessage } from "../../util.js";

// Sends each subscriber's queued deliveries to its door, off the tick path: one
// worker per subscriber with a pending delivery, one send in flight per worker,
// the queue in order. A delivery is done only once the door accepted the task
// and did not reject it; until then its row stays in the lease file, so the
// next driver delivers it under the same id. A failing head is retried with
// backoff and blocks the rows behind it.

/** How long one send (SendMessage, then GetTask) may take. */
export const DELIVERY_SEND_TIMEOUT_MS = 10_000;
/** How long `stop` waits for the deliveries in flight before aborting them. */
export const DELIVERY_STOP_GRACE_MS = 3000;
/** The first retry's wait; each later one doubles, up to DELIVERY_BACKOFF_MAX_MS. */
export const DELIVERY_BACKOFF_BASE_MS = 1000;
export const DELIVERY_BACKOFF_MAX_MS = 60_000;
/** How long a door's token, read from `mur ps`, is reused. */
export const DOOR_TOKEN_CACHE_MS = 30_000;

/** The wait before the next attempt after `failures` failed in a row (n ≥ 1): `min(60 s, base × 2^(n−1))`. */
export function deliveryBackoffMs(failures: number, base: number = DELIVERY_BACKOFF_BASE_MS): number {
  const n = Math.max(1, Math.floor(failures));
  return Math.min(DELIVERY_BACKOFF_MAX_MS, base * 2 ** (n - 1));
}

export type DeliveryResult = { ok: true; taskId: string } | { ok: false; error: string; unauthorized?: boolean };

/** Sends one task to a door. Never rejects. */
export type DeliverySend = (
  door: string,
  text: string,
  opts: { token?: string; timeoutMs: number; signal: AbortSignal },
) => Promise<DeliveryResult>;

/** The error of a delivery the door answered with a task it never took. */
export const NEVER_TAKEN_ERROR = "the door rejected the task: it never took it (a full queue or a closing session)";

/**
 * The default send: `sendTask`, then `getTask` on its id, since `sendTask`
 * returns only the id and a standing capsule whose queue is full (or whose
 * session is closing) answers at once with a task already `rejected`. murmur
 * never stores a task it refuses at the door, so GetTask on that id answers
 * task-not-found (`-32001`): that, like a `rejected` state, is a failure. Any
 * other state, or a GetTask that fails otherwise (a timeout, the network), is a
 * delivery. A SendMessage that fails is a failure, `unauthorized` for a 401.
 */
export const a2aDeliverySend: DeliverySend = async (door, text, opts) => {
  const request = { ...(opts.token === undefined ? {} : { token: opts.token }), timeoutMs: opts.timeoutMs, signal: opts.signal };
  let taskId: string;
  try {
    taskId = await sendTask(door, text, request);
  } catch (err) {
    return { ok: false, error: errorMessage(err), ...(err instanceof A2AUnauthorizedError ? { unauthorized: true } : {}) };
  }
  try {
    const status = await getTask(door, taskId, request);
    if (status.state === "rejected") return { ok: false, error: `the door rejected the task: ${status.reason}` };
  } catch (err) {
    if (err instanceof A2ATaskNotFoundError) return { ok: false, error: NEVER_TAKEN_ERROR };
    // The door took the task; a status it cannot give is no refusal.
  }
  return { ok: true, taskId };
};

/** The token of the capsule `mur ps` lists at `door`, if any; MURMUR_DOOR_TOKEN is not read. */
export async function recordDoorTokenFor(door: string): Promise<string | undefined> {
  return resolveUrlDoorToken(door, {}, await listRunningCapsulesQuietly())?.token;
}

export interface DelivererOptions {
  board: BoardService;
  send?: DeliverySend;
  /** The bearer token for a door; default `recordDoorTokenFor`. Cached per door for DOOR_TOKEN_CACHE_MS. */
  tokenFor?: (door: string) => Promise<string | undefined>;
  now?: () => number;
  backoffBaseMs?: number;
  sendTimeoutMs?: number;
}

export interface Deliverer {
  /** Makes sure every subscriber with a pending delivery has a worker. Returns at once. */
  kick(): void;
  /**
   * Stops: no wait for a retry's backoff any more, and no new worker. The
   * deliveries already due are still sent until `graceMs` ends; then what is in
   * flight is aborted, its row left pending with no failure recorded. Resolves
   * once every worker has ended; nothing it started keeps the process alive.
   */
  stop(graceMs?: number): Promise<void>;
}

/** `message` with every occurrence of `token` blanked, should a door echo it. */
function scrub(message: string, token: string | undefined): string {
  return token === undefined || token === "" ? message : message.split(token).join("***");
}

export function createDeliverer(opts: DelivererOptions): Deliverer {
  const { board } = opts;
  const send = opts.send ?? a2aDeliverySend;
  const tokenFor = opts.tokenFor ?? recordDoorTokenFor;
  const now = opts.now ?? Date.now;
  const base = opts.backoffBaseMs ?? DELIVERY_BACKOFF_BASE_MS;
  const sendTimeoutMs = opts.sendTimeoutMs ?? DELIVERY_SEND_TIMEOUT_MS;

  const workers = new Map<string, { self: object; done: Promise<void> }>();
  const scans = new Set<Promise<void>>();
  const inFlight = new Set<AbortController>();
  const sleepers = new Set<() => void>();
  const tokens = new Map<string, { token: string | undefined; at: number }>();
  /** Bumped by every kick, so a worker that found its queue empty before the kick looks again. */
  let kicks = 0;
  let stopping = false;
  /** Set once the grace has ended: workers return at their next step. */
  let halted = false;

  async function token(door: string): Promise<string | undefined> {
    const cached = tokens.get(door);
    if (cached !== undefined && now() - cached.at < DOOR_TOKEN_CACHE_MS) return cached.token;
    let found: string | undefined;
    try {
      found = await tokenFor(door);
    } catch {
      found = undefined;
    }
    tokens.set(door, { token: found, at: now() });
    return found;
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer);
        sleepers.delete(wake);
        resolve();
      };
      const timer = setTimeout(wake, ms);
      sleepers.add(wake);
    });
  }

  /** Resolves with `undefined` once `signal` aborts; never rejects. */
  function untilAborted(signal: AbortSignal): Promise<undefined> {
    return new Promise((resolve) => {
      if (signal.aborted) resolve(undefined);
      else signal.addEventListener("abort", () => resolve(undefined), { once: true });
    });
  }

  async function work(name: string, self: object): Promise<void> {
    try {
      for (;;) {
        if (halted) return;
        const seenKicks = kicks;
        const head = await board.nextDelivery(name);
        if (halted) return;
        if (head === null) {
          // A kick since the read may have queued rows the read missed.
          if (seenKicks !== kicks && !stopping) continue;
          return;
        }
        const wait = head.nextAttemptAt - now();
        if (wait > 0) {
          if (stopping) return;
          await sleep(wait);
          continue;
        }
        const controller = new AbortController();
        inFlight.add(controller);
        let doorToken: string | undefined;
        let result: DeliveryResult;
        try {
          doorToken = await Promise.race([token(head.door), untilAborted(controller.signal)]);
          const text = formatDeliveryTask(JSON.parse(head.body) as SubscriptionEvent);
          result = controller.signal.aborted
            ? { ok: false, error: "aborted" }
            : await send(head.door, text, { ...(doorToken === undefined ? {} : { token: doorToken }), timeoutMs: sendTimeoutMs, signal: controller.signal });
        } catch (err) {
          result = { ok: false, error: errorMessage(err) };
        } finally {
          inFlight.delete(controller);
        }
        if (result.ok) {
          await board.markDelivered(name, head.deliveryId, result.taskId);
          continue;
        }
        // An aborted send is no failure of the door: the row stays as it was.
        if (controller.signal.aborted) return;
        if (result.unauthorized === true) tokens.delete(head.door);
        await board.markDeliveryFailed(name, head.deliveryId, scrub(result.error, doorToken), now() + deliveryBackoffMs(head.failures + 1, base));
        if (stopping) return;
      }
    } catch {
      // A board read or write failed: the row stays pending for the next kick.
    } finally {
      if (workers.get(name)?.self === self) workers.delete(name);
    }
  }

  function startWorker(name: string): void {
    if (workers.has(name) || stopping) return;
    const self = {};
    // Set before work() runs, so a worker that ends at once still finds itself here.
    const entry: { self: object; done: Promise<void> } = { self, done: Promise.resolve() };
    workers.set(name, entry);
    entry.done = work(name, self);
  }

  async function scan(): Promise<void> {
    const subscribers = await board.listSubscribers();
    for (const s of subscribers) if (s.pending > 0) startWorker(s.name);
  }

  return {
    kick() {
      if (stopping) return;
      kicks++;
      const p: Promise<void> = scan()
        .catch(() => {
          // The next kick scans again.
        })
        .finally(() => scans.delete(p));
      scans.add(p);
    },
    async stop(graceMs = DELIVERY_STOP_GRACE_MS) {
      stopping = true;
      for (const wake of [...sleepers]) wake();
      let graceTimer: NodeJS.Timeout | undefined;
      const graceOver = new Promise<void>((resolve) => {
        graceTimer = setTimeout(resolve, graceMs);
      });
      const settled = (async () => {
        await Promise.all([...scans]);
        // A worker may start another round of reads; wait until none is left.
        while (workers.size > 0) await Promise.all([...workers.values()].map((w) => w.done));
      })();
      await Promise.race([settled, graceOver]);
      clearTimeout(graceTimer);
      halted = true;
      for (const controller of [...inFlight]) controller.abort();
      for (const wake of [...sleepers]) wake();
      await settled;
    },
  };
}
