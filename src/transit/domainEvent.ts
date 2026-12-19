import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { commandActor } from "./actor.js";
import { DOMAIN_EVENT_NAME, type Card } from "./board/index.js";
import type { CardRef } from "./cards/index.js";
import { checkReason, openExistingBoard, parseCardRef, UsageError, writeUsageError, type TransitCliIo } from "./command.js";
import { TRANSIT_USAGE } from "./usage.js";
import { PresetLoadError, formatIssue, loadPreset, type Preset } from "./preset/index.js";
import { badProtectEntry, protectedMoveRefusal } from "./boardTool/protect.js";
import { refuse } from "./json.js";
import { errorMessage, line } from "../util.js";

// `nexus transit event <name> --card <card>`: one `domain` event, a fact a person
// or a script asserts, written onto a card and never interpreted (ADR 0012). It
// moves no card and runs no mur: a card awaiting the event is confirmed by
// settleAwaiting on the next tick or daemon pass, and a name the preset lists
// under domain_events.needs_human raises a person as the board writes it.
// cli.ts loads this module only for `event`.

/** What the event does for the card it names, as the next tick will see it. */
type EventEffect =
  | { kind: "confirms"; stage: string; to: string | null }
  | { kind: "nothing-waiting"; why: string };

/** Whether `card` is awaiting `name` at a stage that advances on it, and if not, why not. */
export function eventEffect(preset: Preset, card: Card, name: string): EventEffect {
  const n = card.number;
  const stage = preset.stages.find((s) => s.name === card.stage);
  const nothing = (why: string): EventEffect => ({ kind: "nothing-waiting", why });
  if (card.archivedAt !== null) return nothing(`card ${n} is archived`);
  if (card.running) {
    const waitsForIt = stage !== undefined && stage.advanceOn === "external_confirmation" && stage.confirmedBy === name;
    return nothing(
      `card ${n} is running in ${card.stage}` +
        (waitsForIt ? "; an event recorded before its run ends does not confirm the wait that follows" : ""),
    );
  }
  if (card.status !== "awaiting") return nothing(`card ${n} is ${card.status} in ${card.stage}`);
  if (stage === undefined) return nothing(`card ${n} is awaiting in ${card.stage}, a stage the preset ${preset.file} does not have`);
  if (stage.advanceOn !== "external_confirmation") {
    return nothing(
      `card ${n} is awaiting in ${card.stage}, and ${card.stage} does not advance on external_confirmation in the preset ${preset.file}`,
    );
  }
  if (stage.confirmedBy !== name) return nothing(`card ${n} waits in ${card.stage} for "${stage.confirmedBy}", not "${name}"`);
  return { kind: "confirms", stage: stage.name, to: preset.stages[preset.stages.indexOf(stage) + 1]?.name ?? null };
}

/** Whether some stage's `confirmed_by` or a `domain_events.needs_human` entry names `name`. */
export function namedInPreset(preset: Preset, name: string): boolean {
  return preset.domainEvents.needsHuman.includes(name) || preset.stages.some((s) => s.confirmedBy === name);
}

/** The lines `nexus transit event` prints on stdout once the event is stored. */
export function formatEventOutcome(o: { name: string; number: number; eventId: string; effect: EventEffect; raised: boolean }): string[] {
  const lines = [`recorded "${o.name}" on card ${o.number} (${o.eventId})`];
  const { effect } = o;
  if (effect.kind === "confirms") {
    lines.push(
      `card ${o.number} was waiting for it in ${effect.stage}; the next tick confirms it and ` +
        (effect.to === null ? "completes it there" : `moves it on to ${effect.to}`),
    );
  } else {
    lines.push(`nothing was waiting on it: ${effect.why}`);
  }
  if (o.raised) lines.push(`card ${o.number} needs a person: the preset lists "${o.name}" under domain_events.needs_human`);
  return lines;
}

/**
 * `formatEventOutcome`'s first line read back: the event's name, its card's number and
 * its id; null for any other line.
 */
export function parseRecordedLine(text: string): { name: string; number: number; eventId: string } | null {
  const m = /^recorded "([a-z][a-z0-9-]*)" on card (\d+) \((evt_[0-9a-zA-Z_-]+)\)$/.exec(text);
  return m === null ? null : { name: m[1], number: Number(m[2]), eventId: m[3] };
}

/**
 * The preset the event command reads for `projectDir`, fresh from `presetFlag` (resolved
 * against the project) or the project's default file; or the lines that say why it is
 * missing or broken. The last refused line is the one the command heads with its name.
 */
export async function loadProjectPreset(
  projectDir: string,
  presetFlag: string | undefined,
): Promise<{ preset: Preset; warnings: string[] } | { refused: string[] }> {
  const file = presetFlag === undefined ? path.join(projectDir, ".nexus", "transit", "preset.yaml") : path.resolve(projectDir, presetFlag);
  if (!fs.existsSync(file)) return { refused: [`no preset at ${file}; write one there, or name another file with --preset`] };
  try {
    const loaded = await loadPreset(file);
    return { preset: loaded.preset, warnings: loaded.warnings.map((w) => `warning: ${formatIssue(w)}`) };
  } catch (err) {
    if (!(err instanceof PresetLoadError)) throw err;
    return { refused: [...err.issues.map(formatIssue), `the preset ${file} did not load`] };
  }
}

/**
 * The preset the command reads, fresh from `--preset` or the project's default file.
 * Null once a missing or broken preset has been said.
 */
async function loadEventPreset(io: TransitCliIo, projectDir: string, flag: string | undefined): Promise<Preset | null> {
  const loaded = await loadProjectPreset(projectDir, flag === undefined ? undefined : path.resolve(io.cwd, flag));
  if ("refused" in loaded) {
    const { refused } = loaded;
    for (const text of refused.slice(0, -1)) line(io.stderr, text);
    line(io.stderr, `nexus transit event: ${refused[refused.length - 1]}`);
    return null;
  }
  for (const warning of loaded.warnings) line(io.stderr, warning);
  return loaded.preset;
}

/** `nexus transit event`. Resolves with the exit code: 0 recorded, 1 refused or failed, 2 usage. */
export async function runEventCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { card?: string; note?: string; reason?: string; project?: string; preset?: string; help?: boolean };
  let name: string;
  let ref: CardRef;
  let reason: string | undefined;
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: {
        card: { type: "string" },
        note: { type: "string" },
        reason: { type: "string" },
        project: { type: "string" },
        preset: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    const { positionals } = parsed;
    if (positionals.length === 0) throw new UsageError("nexus transit event: name one event: nexus transit event <name> --card <card>");
    if (positionals.length > 1) throw new UsageError(`nexus transit event: takes one event name, got ${positionals.length}`);
    name = positionals[0];
    if (!DOMAIN_EVENT_NAME.test(name)) {
      throw new UsageError(`nexus transit event: an event name is lowercase letters, digits and -, starting with a letter; got "${name}"`);
    }
    if (values.card === undefined) {
      throw new UsageError("nexus transit event: --card <card> is required: an event with no card confirms nothing and raises no one");
    }
    ref = parseCardRef("event", values.card);
    if (values.note !== undefined && values.note.trim() === "") throw new UsageError("nexus transit event: --note needs text");
    reason = checkReason("event", values.reason);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit event: ${errorMessage(err)}`);
  }

  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const board = await openExistingBoard(io, projectDir, "event", { reason });
  if (board === null) return 1;
  try {
    const found = await board.findCard(ref);
    if (found === null) {
      line(io.stderr, `nexus transit event: no card ${values.card} on the board`);
      return 1;
    }
    const preset = await loadEventPreset(io, projectDir, values.preset);
    if (preset === null) return 1;

    // Under a board tool grant, an event that would confirm a wait is a move: checked before it is stored.
    const protect = io.protectedStages ?? [];
    if (protect.length > 0) {
      const stages = preset.stages.map((s) => s.name);
      const before = eventEffect(preset, { ...found, running: await board.isRunning(found.cardId) }, name);
      const refusal =
        before.kind === "confirms"
          ? protectedMoveRefusal(stages, before.stage, before.to, protect, { card: found.number })
          : badProtectEntry(stages, protect);
      if (refusal !== null) {
        refuse(io, refusal.code, `nexus transit event: ${refusal.line}${refusal.code === "protected-stage" ? `; "${name}" was not recorded` : ""}`);
        return 1;
      }
    }

    const note = values.note ?? null;
    const { event, raised, card } = await board.appendDomainEvent(
      { name, cardId: found.cardId, payload: { note, actor: commandActor("event", io.actor) }, note },
      { needsHumanNames: preset.domainEvents.needsHuman },
    );
    const effect = eventEffect(preset, { ...card!, running: await board.isRunning(found.cardId) }, name);
    for (const text of formatEventOutcome({ name, number: card!.number, eventId: event.eventId, effect, raised })) line(io.stdout, text);
    if (!namedInPreset(preset, name)) {
      line(
        io.stderr,
        `warning: nothing in the preset ${preset.file} names "${name}": no stage's confirmed_by and no domain_events.needs_human entry`,
      );
    }
    return 0;
  } catch (err) {
    line(io.stderr, `nexus transit event: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}
