import path from "node:path";
import { parseArgs } from "node:util";

import { commandActor } from "../actor.js";
import { openExistingBoard, UsageError, writeUsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { cleanText } from "../cleanText.js";
import { writeJson } from "../json.js";
import { formatAge, utcMinute } from "../run/index.js";
import { type SubscriberState, DEFAULT_SUBSCRIPTION_KINDS, SUBSCRIPTION_EVENT_KINDS, type SubscriptionEventKind } from "./types.js";
import { parseSubscriberDoor, parseSubscriberName, parseSubscriptionKinds } from "./validate.js";
import { errorMessage, line } from "../../util.js";

function kindList(kinds: readonly string[]): string {
  return kinds.join(", ");
}

/**
 * The kinds a registration asks for: `--events` (default every kind but `escalation`), with
 * `escalation` added for an operator. Throws UsageError when `--events` names `escalation`
 * without `--operator`.
 */
function registrationKinds(events: string | undefined, operator: boolean): SubscriptionEventKind[] {
  const asked = events === undefined ? [...DEFAULT_SUBSCRIPTION_KINDS] : parseSubscriptionKinds(events);
  if (!operator && asked.includes("escalation")) throw new UsageError("nexus transit subscribe: escalation is delivered to operators: add --operator");
  return operator ? SUBSCRIPTION_EVENT_KINDS.filter((k) => k === "escalation" || asked.includes(k)) : asked;
}

/** `nexus transit subscribe <door> --name <name> [--operator] [--events <kinds>] [--project <dir>]`. 0 done, 1 refused, 2 usage. */
export async function runSubscribeCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { name?: string; events?: string; operator?: boolean; project?: string; help?: boolean };
  let name: string;
  let door: string;
  let events: SubscriptionEventKind[];
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        name: { type: "string" },
        events: { type: "string" },
        operator: { type: "boolean" },
        project: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length !== 1) {
      throw new UsageError(
        `nexus transit subscribe: give one door, the capsule's address: nexus transit subscribe <door> --name <name>; got ${parsed.positionals.length}`,
      );
    }
    if (values.name === undefined) throw new UsageError("nexus transit subscribe: --name <name> is required: it is how unsubscribe and subscribers name it");
    name = parseSubscriberName(values.name);
    door = parseSubscriberDoor(parsed.positionals[0]);
    events = registrationKinds(values.events, values.operator === true);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit subscribe: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "subscribe");
  if (board === null) return 1;
  try {
    const actor = commandActor("subscribe", io.actor);
    const operator = values.operator === true;
    const replaced = (await board.listSubscribers()).some((s) => s.name === name);
    const event = await board.write((tx) =>
      tx.appendEvent({
        cardId: null,
        kind: "subscriber-registered",
        payload: { name, door, events, replaced, ...(operator ? { operator: true } : {}), actor },
        needsHuman: false,
      }),
    );
    const result = await board.subscribe({ name, door, events, actor, registrationEventId: event.eventId, operator });
    line(
      io.stdout,
      `${result.replaced ? "updated" : "subscribed"} ${operator ? "operator " : ""}${name}: ${door} (events: ${kindList(events)}); ` +
        "events stored from now on are sent to it once a tick, run or daemon passes over the board" +
        (operator ? "; it is also sent each card that starts needing a person" : ""),
    );
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit subscribe: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

/** `nexus transit unsubscribe <name> [--project <dir>]`. 0 removed, 1 no such subscriber or failed, 2 usage. */
export async function runUnsubscribeCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; help?: boolean };
  let name: string;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { project: { type: "string" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length !== 1) {
      throw new UsageError(`nexus transit unsubscribe: name one subscriber: nexus transit unsubscribe <name>; got ${parsed.positionals.length}`);
    }
    name = parseSubscriberName(parsed.positionals[0]);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit unsubscribe: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "unsubscribe");
  if (board === null) return 1;
  try {
    const actor = commandActor("unsubscribe", io.actor);
    const { removed, dropped } = await board.unsubscribe(name);
    if (removed === null) {
      line(io.stderr, `nexus transit unsubscribe: no subscriber "${name}" on this board`);
      return 1;
    }
    await board.write((tx) =>
      tx.appendEvent({ cardId: null, kind: "subscriber-removed", payload: { name, door: removed.door, dropped, actor }, needsHuman: false }),
    );
    line(io.stdout, `unsubscribed ${name}; dropped ${dropped} pending deliver${dropped === 1 ? "y" : "ies"}`);
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit unsubscribe: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

function firstLine(s: string): string {
  return s.split(/\r?\n/)[0];
}

/** The text `nexus transit subscribers` prints: `no subscribers`, or a header and detail lines per subscriber. Pure. */
function formatSubscribers(subscribers: readonly SubscriberState[], now: number): string[] {
  if (subscribers.length === 0) return ["no subscribers"];
  const lines: string[] = [];
  for (const s of subscribers) {
    const operator = s.operator ? "  operator" : "";
    lines.push(`${s.name}  ${s.door}${operator}  events ${kindList(s.events)}  since ${utcMinute(s.registeredAt)} by ${cleanText(s.registeredBy)}`);
    const last = s.lastDelivery;
    lines.push(
      last === null
        ? "    delivered none yet"
        : `    delivered ${s.delivered}, last ${utcMinute(last.at)} (${last.deliveryId}, task ${last.taskId === null ? "?" : cleanText(last.taskId)})`,
    );
    if (s.pending > 0) {
      const next = s.nextAttemptAt === null ? 0 : Math.max(0, Math.ceil((s.nextAttemptAt - now) / 1000));
      lines.push(`    pending ${s.pending}, oldest ${formatAge(now - (s.oldestPendingAt ?? now))}, next attempt in ${next}s`);
    }
    if (s.failing !== null) {
      const error = s.failing.lastError === null ? "none recorded" : cleanText(firstLine(s.failing.lastError));
      lines.push(`    failing since ${utcMinute(s.failing.since)}: ${s.failing.attempts} attempts; last error: ${error}`);
    }
  }
  return lines;
}

/**
 * `nexus transit subscribers [--json] [--project <dir>]`. Reads only. Under
 * `--json` (cli.ts runs it through its JSON wrapper, which turns a refusal into
 * an error document) one JSON array of SubscriberState.
 */
export async function runSubscribersCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; json?: boolean; help?: boolean };
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: false,
      options: { project: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
  } catch (err) {
    return writeUsageError(io, `nexus transit subscribers: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "subscribers");
  if (board === null) return 1;
  try {
    const subscribers = (await board.listSubscribers()) as SubscriberState[];
    if (values.json) writeJson(io.stdout, subscribers);
    else for (const text of formatSubscribers(subscribers, (io.now ?? Date.now)())) line(io.stdout, text);
    return 0;
  } finally {
    await board.close();
  }
}
