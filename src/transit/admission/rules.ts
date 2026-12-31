import { dependencyNames, shippingGate, stacksDependencies } from "../dependencyMerge.js";
import type { Card, CardField, Deliverable, Lease } from "../board/index.js";
import { providerKey, type Preset, type SkipRule, type Stage } from "../preset/index.js";
import {
  ADMISSION_RULES,
  type AdmissionDecision,
  type AdmissionFacts,
  type AdmissionRequest,
  type AdmissionRule,
  type AdmissionWait,
  type CardHolding,
  type GoneDeliverable,
  type WaitCard,
} from "./types.js";
import { cpuFit, memoryAdmission } from "../resources/fit.js";
import { formatGB } from "../resources/units.js";
import { overlapOf } from "../touches.js";

// The eight admission rules (spec §7C). Pure: each reads only the request and
// the facts it is handed. Every rule is a restriction, so the decision is the
// first refusal in ADMISSION_RULES order, and a gap in the facts refuses.
//
// A stage with `deps_must_reach_terminal` is a waiting stage: a card may enter
// it with unfinished dependencies and waits there, idle, until every one is
// finished, so `dependencies` applies to it only at `dispatch`. A card waiting
// on the requester (a dependent, see `dependentsOf`) never counts against it
// in the epic and stage slots or the touch lock: a dependent must never hold
// the slot or the paths its own dependency needs.
//
// A destination whose `skip_if` holds for the card does not run for it, so its
// own `requires` and `requires_fields` are waived there, at both points.

function indexOf(preset: Preset, stage: string): number | undefined {
  return preset.stages.find((s) => s.name === stage)?.index;
}

/** The stage and every later one have no work. A stage not in the preset is not terminal. */
export function isTerminalStage(preset: Preset, stage: string): boolean {
  const index = indexOf(preset, stage);
  if (index === undefined) return false;
  return preset.stages.slice(index).every((s) => s.work.kind === "none");
}

/** Archived, at a terminal stage, or `complete` at the preset's last stage. */
export function isFinished(preset: Preset, card: Pick<Card, "stage" | "status" | "archivedAt">): boolean {
  if (card.archivedAt !== null) return true;
  if (isTerminalStage(preset, card.stage)) return true;
  const last = preset.stages[preset.stages.length - 1];
  return last !== undefined && card.stage === last.name && card.status === "complete";
}

export { providerKey };

/** A copy of `facts` with card `cardId` at `stage`, `idle`: what the next decision sees after an admitted move. */
export function moveInFacts(facts: AdmissionFacts, cardId: string, stage: string): AdmissionFacts {
  return { ...facts, cards: facts.cards.map((c) => (c.cardId === cardId ? { ...c, stage, status: "idle" } : c)) };
}

/**
 * What a card holds: the kind of every current (not superseded) deliverable,
 * and every field with a non-blank value. With `gonePath`, a current
 * deliverable it gives a path for is gone (its file does not exist), and its
 * kind is not held while any deliverable of that kind is gone.
 */
export function holdingOf(
  deliverables: readonly Pick<Deliverable, "kind" | "name" | "uri" | "producedBy" | "supersededAt">[],
  fields: readonly CardField[],
  gonePath?: (d: Pick<Deliverable, "kind" | "name" | "uri" | "producedBy">) => string | null,
): CardHolding {
  const current = deliverables.filter((d) => d.supersededAt === null);
  const gone: GoneDeliverable[] = [];
  if (gonePath !== undefined) {
    for (const d of current) {
      const path = gonePath(d);
      if (path !== null) gone.push({ kind: d.kind, name: d.name, producedBy: d.producedBy, path });
    }
  }
  const goneKinds = new Set(gone.map((g) => g.kind));
  const set = fields.filter((f) => f.value !== null && f.value.trim() !== "");
  return {
    kinds: new Set(current.map((d) => d.kind).filter((kind) => !goneKinds.has(kind))),
    filled: new Set(set.map((f) => f.name)),
    values: new Map(set.map((f) => [f.name, f.value!.trim()])),
    gone,
  };
}

/**
 * Whether a stage's `skip_if` holds for a card holding `holding`: each field's
 * value is exactly one of its values (a field with no value matches none), the
 * card holds every `has` kind, and none of the `lacks` kinds.
 */
export function skipRuleHolds(rule: SkipRule, holding: CardHolding): boolean {
  return (
    rule.fields.every((f) => {
      const value = holding.values.get(f.name);
      return value !== undefined && f.values.includes(value);
    }) &&
    rule.has.every((kind) => holding.kinds.has(kind)) &&
    !rule.lacks.some((kind) => holding.kinds.has(kind))
  );
}

/** The destination's `skip_if` holds for the card, so its own `requires` and `requires_fields` are waived. */
function skipWaives(destination: Stage, held: CardHolding): boolean {
  return destination.skipIf !== null && skipRuleHolds(destination.skipIf, held);
}

/** A copy of `facts` with card `cardId`'s holding replaced: what a decision sees after deliverables or fields were written. */
export function withHolding(facts: AdmissionFacts, cardId: string, holding: CardHolding): AdmissionFacts {
  return { ...facts, holdings: new Map(facts.holdings).set(cardId, holding) };
}

/**
 * Every card that depends on `cardId`, directly or through a chain of
 * dependencies, `cardId` itself excluded. Safe on a dependency cycle.
 */
export function dependentsOf(cards: readonly Card[], cardId: string): ReadonlySet<string> {
  const dependents = new Map<string, string[]>();
  for (const c of cards) {
    for (const dep of c.dependsOn) {
      const list = dependents.get(dep);
      if (list === undefined) dependents.set(dep, [c.cardId]);
      else list.push(c.cardId);
    }
  }
  const found = new Set<string>();
  const queue = [cardId];
  for (let i = 0; i < queue.length; i++) {
    for (const next of dependents.get(queue[i]) ?? []) {
      if (next === cardId || found.has(next)) continue;
      found.add(next);
      queue.push(next);
    }
  }
  return found;
}

function waitCard(card: Card): WaitCard {
  const named: WaitCard = { cardId: card.cardId, number: card.number, title: card.title, stage: card.stage };
  return card.archivedAt === null ? named : { ...named, archived: true };
}

function byNumber(cards: Iterable<Card>): WaitCard[] {
  return [...cards].sort((a, b) => a.number - b.number).map(waitCard);
}

function hasOrHave(n: number): string {
  return n === 1 ? "has" : "have";
}

function trackOnStage(track: string, stage: string): boolean {
  return track === stage || track.startsWith(`${stage}.`);
}

function isRunning(card: Card, live: readonly Lease[]): boolean {
  return card.running || live.some((l) => l.cardId === card.cardId);
}

function list(names: readonly string[]): string {
  return names.map((n) => JSON.stringify(n)).join(", ");
}

/** `A`, `A or B`, `A, B or C`. */
function orList(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}`;
}

function requires(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination } = req;
  const all = destination.requires;
  if (all.length === 0) return null;
  const dest = destination.name;
  const held = facts.holdings.get(card.cardId);
  if (held === undefined) {
    return {
      rule: "requires",
      summary: `${dest} requires deliverable kinds ${list(all)}, and the card's deliverables were not read`,
      heldBy: [],
      release: "when they can be read",
    };
  }
  if (skipWaives(destination, held)) return null;
  // A stage with work that releases the card's earlier workspaces tears them down in the
  // release pass, before it dispatches: a file there that is gone at dispatch was given back
  // on purpose, so it still counts as held.
  const released =
    req.point === "dispatch" && destination.releaseWorkspace && destination.work.kind !== "none"
      ? new Set((held.gone ?? []).map((g) => g.kind))
      : new Set<string>();
  const missing = all.filter((kind) => !held.kinds.has(kind) && !released.has(kind));
  if (missing.length === 0) return null;
  const n = missing.length;
  const producers = facts.preset.stages
    .filter((s) => s.index < destination.index && s.produces.some((kind) => missing.includes(kind)))
    .map((s) => s.name);
  const each = n === 1 ? "one" : "one of each";
  const summary = `${dest} requires ${n === 1 ? "a deliverable kind" : `${n} deliverable kinds`} the card does not hold: ${list(missing)}`;
  const gone = (held.gone ?? []).filter((g) => missing.includes(g.kind));
  if (gone.length === 0) {
    return {
      rule: "requires",
      summary,
      heldBy: [],
      release: producers.length > 0 ? `when a run of ${orList(producers)} attaches ${each}` : `when the card holds ${each}`,
    };
  }
  const files = gone.length === 1 ? "the file is" : "the files are";
  return {
    rule: "requires",
    summary:
      summary +
      gone.map((g) => `; its ${g.kind} ${JSON.stringify(g.name)} from ${g.producedBy} is gone: ${g.path} does not exist`).join(""),
    heldBy: [],
    release:
      producers.length > 0
        ? `when ${files} put back or a run of ${orList(producers)} attaches ${each} again`
        : `when ${files} put back or the card holds ${each} again`,
  };
}

function requiresFields(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination } = req;
  const all = destination.requiresFields;
  if (all.length === 0) return null;
  const dest = destination.name;
  const held = facts.holdings.get(card.cardId);
  if (held === undefined) {
    return {
      rule: "requires-fields",
      summary: `${dest} requires fields ${list(all)}, and the card's fields were not read`,
      heldBy: [],
      release: "when they can be read",
    };
  }
  if (skipWaives(destination, held)) return null;
  const empty = all.filter((field) => !held.filled.has(field));
  if (empty.length === 0) return null;
  const n = empty.length;
  return {
    rule: "requires-fields",
    summary: `${dest} requires ${n === 1 ? "a field" : `${n} fields`} that ${n === 1 ? "is" : "are"} empty on the card: ${list(empty)}`,
    heldBy: [],
    release: n === 1 ? "when it is set on the card" : "when each is set on the card",
  };
}

/**
 * Into a waiting stage (`deps_must_reach_terminal`) a card may enter with
 * unfinished dependencies and is held at `dispatch` until each is finished.
 * Into any other stage, at both points, each dependency must have cleared the
 * destination.
 */
function dependencies(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination } = req;
  // Past the shipping gate, only a run of the gate can show a held commit has landed.
  const held_ = req.point === "enter" ? facts.held?.get(card.cardId) : undefined;
  if (held_ !== undefined && held_.length > 0) {
    const gate = shippingGate(facts.preset);
    if (gate !== null && (destination.index > gate.index || isTerminalStage(facts.preset, destination.name))) {
      return {
        rule: "dependencies",
        summary: `the card's branch holds unmerged commits of ${dependencyNames(held_)}`,
        heldBy: byNumber(facts.cards.filter((c) => held_.some((h) => h.cardId === c.cardId))),
        release: `when "${gate.name}" runs and finds them in the start point, or off the branch`,
      };
    }
  }
  if (card.dependsOn.length === 0) return null;
  if (destination.depsMustReachTerminal && req.point === "enter") return null;
  const { preset } = facts;
  const destIndex = destination.index;
  const terminal = destination.depsMustReachTerminal;
  const byId = new Map(facts.cards.map((c) => [c.cardId, c]));
  let unsatisfied = 0;
  const held: Card[] = [];
  for (const id of card.dependsOn) {
    const dep = byId.get(id);
    // A dependency the facts do not hold is a gap, and a gap refuses.
    if (dep === undefined) {
      unsatisfied++;
      continue;
    }
    if (isFinished(preset, dep)) continue;
    const index = indexOf(preset, dep.stage);
    if (!terminal && dep.stage !== destination.name && index !== undefined && index > destIndex) continue;
    // A stacking merge queue orders the two itself: the card is tested behind it and lands after it.
    if (dep.stage === destination.name && stacksDependencies(destination)) continue;
    unsatisfied++;
    held.push(dep);
  }
  if (unsatisfied === 0) return null;
  const m = card.dependsOn.length;
  return terminal
    ? {
        rule: "dependencies",
        summary: `${unsatisfied} of ${m} dependencies ${hasOrHave(unsatisfied)} not reached a terminal stage (deps_must_reach_terminal)`,
        heldBy: byNumber(held),
        release: "when each reaches a terminal stage or is archived",
      }
    : {
        rule: "dependencies",
        summary: `${unsatisfied} of ${m} dependencies ${hasOrHave(unsatisfied)} not cleared ${destination.name}`,
        heldBy: byNumber(held),
        release: `when each has moved past ${destination.name}`,
      };
}

function epicSlots(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination, point } = req;
  const k = destination.epicSlots;
  const epic = card.epic;
  if (k === null || epic === null) return null;
  const { preset } = facts;
  // A card waiting on this one never holds a slot against it.
  const dependents = dependentsOf(facts.cards, card.cardId);
  const ahead: Card[] = [];
  for (const other of facts.cards) {
    if (other.cardId === card.cardId || other.epic !== epic || dependents.has(other.cardId) || isFinished(preset, other)) continue;
    const index = indexOf(preset, other.stage);
    if (index === undefined || index < destination.index) continue;
    if (index > destination.index) {
      ahead.push(other);
      continue;
    }
    // In the destination: at `enter` everyone already there is ahead; at
    // `dispatch` only an idle, unclaimed card queued behind this one is not.
    const behind =
      point === "dispatch" &&
      other.status === "idle" &&
      !isRunning(other, facts.live) &&
      (other.position > card.position || (other.position === card.position && other.number > card.number));
    if (!behind) ahead.push(other);
  }
  if (ahead.length < k) return null;
  return {
    rule: "epic-slots",
    summary: `epic "${epic}" has ${ahead.length} of ${k} slots taken in ${destination.name} or a later stage`,
    heldBy: byNumber(ahead),
    release: "when one of them reaches a terminal stage or is archived",
  };
}

/** Whether `stage` is inside the preset's touch-lock span; false when the preset has no `touch_lock`. */
export function inTouchSpan(preset: Preset, stage: string): boolean {
  const lock = preset.touchLock;
  if (lock === null) return false;
  const index = indexOf(preset, stage);
  const from = indexOf(preset, lock.from);
  if (index === undefined || from === undefined || index < from) return false;
  if (lock.until === null) return true;
  const until = indexOf(preset, lock.until);
  return until === undefined || index < until;
}

/**
 * The stage's `skip_if` holds for `holding`: the stage does not run for the
 * card, the same test the engine's bypass uses. False with no rule or no
 * holding; a stage where nothing runs carries no `skip_if`, so is never skipped.
 */
export function skipsStage(stage: Stage, holding: CardHolding | undefined): boolean {
  return stage.skipIf !== null && holding !== undefined && skipRuleHolds(stage.skipIf, holding);
}

/**
 * The first stage of the touch-lock span (`from` up to, not including, `until`)
 * that the card does not skip; null when the preset has no `touch_lock` or the
 * card skips every stage of the span. Without a holding nothing is skipped, so
 * it is `from`'s stage. Read from what the card holds now: between its current
 * stage and this one every stage is skipped, so no run writes in between.
 */
export function touchLockStart(preset: Preset, holding: CardHolding | undefined): Stage | null {
  if (preset.touchLock === null) return null;
  const span = preset.stages.filter((s) => inTouchSpan(preset, s.name)).sort((a, b) => a.index - b.index);
  return span.find((s) => !skipsStage(s, holding)) ?? null;
}

/**
 * Whether `card` holds the touch lock on its declaration: it declares paths, is
 * not archived, and sits inside the span at or past its start (`touchLockStart`
 * for `holding`; `from` without one). With `until`, every stage from the start
 * to `until` holds, a stage where nothing runs and a later skipped stage
 * included: the author named where the lock ends. Without `until`, a card at a
 * terminal stage, or `complete` at the last one, holds nothing (`isFinished`).
 */
export function holdsTouchLock(
  preset: Preset,
  card: Pick<Card, "stage" | "status" | "archivedAt" | "touches">,
  holding?: CardHolding,
): boolean {
  const lock = preset.touchLock;
  if (lock === null || card.touches.length === 0 || card.archivedAt !== null || !inTouchSpan(preset, card.stage)) return false;
  if (lock.until === null && isFinished(preset, card)) return false;
  const start = touchLockStart(preset, holding);
  const index = indexOf(preset, card.stage);
  return start !== null && index !== undefined && index >= start.index;
}

/**
 * The cards holding the touch lock against `card` were it at `stageIndex`: every
 * other card that holds the lock (`holdsTouchLock`, with its holding from
 * `facts.holdings` when given), is not one of its
 * dependents, declares a path overlapping the card's, and sits at `stageIndex`
 * or later. In
 * that stage itself, `behind` exempts a card queued behind. Empty when the
 * preset has no `touch_lock` or the card declares nothing.
 */
export function touchLockHolders(
  card: Card,
  stageIndex: number,
  facts: Pick<AdmissionFacts, "preset" | "cards"> & { holdings?: ReadonlyMap<string, CardHolding> },
  behind: (other: Card) => boolean = () => false,
): Card[] {
  const { preset } = facts;
  if (preset.touchLock === null || card.touches.length === 0) return [];
  // A card waiting on this one never holds the lock against it.
  const dependents = dependentsOf(facts.cards, card.cardId);
  const holders: Card[] = [];
  for (const other of facts.cards) {
    if (preset.touchLock.passDependencies && card.dependsOn.includes(other.cardId)) continue;
    if (other.cardId === card.cardId || dependents.has(other.cardId) || !holdsTouchLock(preset, other, facts.holdings?.get(other.cardId))) continue;
    const index = indexOf(preset, other.stage);
    if (index === undefined || index < stageIndex) continue;
    if (overlapOf(card.touches, other.touches).length === 0) continue;
    if (index === stageIndex && behind(other)) continue;
    holders.push(other);
  }
  return holders;
}

/**
 * The cards `touch_lock.stack` puts `card` behind: those in the merge queue at
 * `until`, not yet past it, whose paths overlap the card's and that are not
 * already among its dependencies or its dependents.
 */
export function queuedOverlaps(card: Card, cards: readonly Card[], preset: Preset): Card[] {
  const queue = preset.touchLock?.until ?? null;
  if (queue === null || card.touches.length === 0) return [];
  const dependents = dependentsOf(cards, card.cardId);
  return cards
    .filter(
      (other) =>
        other.cardId !== card.cardId &&
        other.stage === queue &&
        other.status === "idle" &&
        other.archivedAt === null &&
        !card.dependsOn.includes(other.cardId) &&
        !dependents.has(other.cardId) &&
        overlapOf(card.touches, other.touches).length > 0,
    )
    .sort((a, b) => a.number - b.number);
}

/** At most `max` names quoted, then `and N more`. */
function listAtMost(names: readonly string[], max: number): string {
  const shown = list(names.slice(0, max));
  return names.length > max ? `${shown}, and ${names.length - max} more` : shown;
}

/** Whether `card` at `destination` would hold the touch lock: a stage it skips before the lock starts is free. */
function takesTouchLock(facts: AdmissionFacts, card: Card, destination: Stage): boolean {
  if (card.touches.length === 0 || !inTouchSpan(facts.preset, destination.name)) return false;
  const start = touchLockStart(facts.preset, facts.holdings.get(card.cardId));
  return start !== null && destination.index >= start.index;
}

/** Idle with nothing running: in the stage, but not started. */
function isQueued(card: Card, live: readonly Lease[]): boolean {
  return card.status === "idle" && !isRunning(card, live);
}

/**
 * When the card's wait for the touch lock began, or null when it has no turn to
 * take: it does not wait, or a taken lock or another rule still holds it back.
 * Capacity does not count, since it holds back whichever card is first.
 */
function lockTurn(card: Card, facts: AdmissionFacts): string | null {
  const wait = facts.lockWaits?.get(card.cardId);
  if (wait === undefined || wait.next === null) return null;
  const { destination, provider } = wait.next;
  if (touchLockHolders(card, destination.index, facts, (other) => isQueued(other, facts.live)).length > 0) return null;
  const req: AdmissionRequest = { card, destination, point: "dispatch", capsules: 0, provider };
  const held = ADMISSION_RULES.some((rule) => rule !== "touch-lock" && rule !== "capacity" && RULES[rule](req, facts) !== null);
  return held ? null : wait.since;
}

/** Whether `a` starts before `b` in one stage: the older turn at the touch lock, then position, then number. */
function startsBefore(a: Card, b: Card, facts: AdmissionFacts): boolean {
  const turnA = lockTurn(a, facts);
  const turnB = lockTurn(b, facts);
  if (turnA !== turnB) return turnB === null || (turnA !== null && turnA < turnB);
  return a.position < b.position || (a.position === b.position && a.number < b.number);
}

/**
 * The cards a free touch lock belongs to before `req.card`: each has waited
 * longer, declares an overlapping path, and could go this moment. One that
 * something else still holds back does not count, nor does a dependency or a
 * dependent of the card, so the line cannot deadlock. A person's move ignores it.
 */
function lockLineAhead(req: AdmissionRequest, facts: AdmissionFacts): Card[] {
  const { card, destination, point } = req;
  if (point !== "enter" || req.manual === true || facts.lockWaits === undefined) return [];
  const own = facts.lockWaits.get(card.cardId)?.since ?? null;
  const dependents = dependentsOf(facts.cards, card.cardId);
  const withoutLine = { ...facts, lockWaits: undefined };
  return facts.cards.filter((other) => {
    const wait = facts.lockWaits!.get(other.cardId);
    if (wait === undefined || wait.next === null || other.cardId === card.cardId) return false;
    if (other.status !== "complete" || other.archivedAt !== null || isRunning(other, facts.live)) return false;
    if (own !== null && own <= wait.since) return false;
    if (overlapOf(card.touches, other.touches).length === 0) return false;
    const { destination: next, provider } = wait.next;
    // From an earlier stage the card would not keep `other` out.
    if (destination.index < next.index || !takesTouchLock(facts, other, next)) return false;
    if (dependents.has(other.cardId) || dependentsOf(facts.cards, other.cardId).has(card.cardId)) return false;
    return admit({ card: other, destination: next, point: "enter", capsules: 0, provider }, withoutLine).admitted;
  });
}

/**
 * Whether a refusal starts a wait for the touch lock. At `dispatch` a card held
 * only by idle cards ahead of it in its own stage does not wait: nobody has the
 * lock yet, and its wait must not outrank theirs.
 */
export function waitsForTakenLock(req: AdmissionRequest, wait: AdmissionWait, facts: AdmissionFacts): boolean {
  if (wait.rule !== "touch-lock") return false;
  if (req.point === "enter") return true;
  const byId = new Map(facts.cards.map((c) => [c.cardId, c]));
  return wait.heldBy.some((h) => {
    const holder = byId.get(h.cardId);
    return holder === undefined || holder.stage !== req.destination.name || !isQueued(holder, facts.live);
  });
}

/**
 * A card may not enter or be dispatched in a stage of the touch-lock span while
 * an unfinished card in that stage or a later one in the span declares an
 * overlapping path. Mirrors `epicSlots`: the same dependents guard and, at
 * `dispatch`, an exemption for an idle, unclaimed card queued behind, here by
 * `startsBefore`. Applies to a person's move too. A lock nobody holds goes to
 * the card that waited longest (`lockLineAhead`). The lock applies from the card's first span
 * stage it does not skip (`touchLockStart`); one skipping every span stage
 * neither waits nor holds.
 */
function touchLock(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination, point } = req;
  const lock = facts.preset.touchLock;
  if (lock === null || !takesTouchLock(facts, card, destination)) return null;
  const holders = touchLockHolders(
    card,
    destination.index,
    facts,
    (other) => point === "dispatch" && isQueued(other, facts.live) && startsBefore(card, other, facts),
  );
  const span = lock.until === null ? `${lock.from} onward` : `${lock.from} to ${lock.until}`;
  if (holders.length === 0) {
    const ahead = lockLineAhead(req, facts);
    if (ahead.length === 0) return null;
    const paths = [...new Set(ahead.flatMap((c) => overlapOf(card.touches, c.touches)))].sort();
    const n = ahead.length;
    return {
      rule: "touch-lock",
      summary: `the card's paths overlap ${n} card${n === 1 ? " that has" : "s that have"} waited longer for the touch lock (${span}): ${listAtMost(paths, 5)}`,
      heldBy: byNumber(ahead),
      release: "when each has had the lock, or stops waiting for it",
      paths,
    };
  }
  const paths = [...new Set(holders.flatMap((h) => overlapOf(card.touches, h.touches)))].sort();
  const n = holders.length;
  return {
    rule: "touch-lock",
    summary: `the card's paths overlap ${n} card${n === 1 ? "" : "s"} holding the touch lock (${span}): ${listAtMost(paths, 5)}`,
    heldBy: byNumber(holders),
    release: `when each reaches ${lock.until === null ? "" : `${lock.until} or `}a terminal stage, is archived, or moves back before ${lock.from}`,
    paths,
  };
}

function stageSlots(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination } = req;
  const k = destination.stageSlots;
  if (req.point === "dispatch" || k === null || req.manual === true) return null;
  // A card waiting on this one never holds a slot against it.
  const dependents = dependentsOf(facts.cards, card.cardId);
  const residents = facts.cards.filter(
    (c) => c.cardId !== card.cardId && c.archivedAt === null && c.stage === destination.name && !dependents.has(c.cardId),
  );
  if (residents.length < k) return null;
  return {
    rule: "stage-slots",
    summary: `${destination.name} holds ${residents.length} of ${k} cards (stage_slots)`,
    heldBy: byNumber(residents),
    release: `when a card leaves ${destination.name}`,
  };
}

function workspaceBudget(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  const { card, destination } = req;
  const provider = req.provider ?? destination.effectiveWorkspaceProvider;
  if (destination.work.kind === "none" || provider.type === "none" || provider.budget === null) return null;
  const count = facts.workspaces.get(providerKey(provider));
  if (count === undefined || "problem" in count) {
    const problem = count === undefined ? "holders were not counted" : count.problem;
    return {
      rule: "workspace-budget",
      summary: `the ${provider.type} workspace provider's budget cannot be counted: ${problem}`,
      heldBy: [],
      release: "when the provider can be read again",
    };
  }
  if (count.holders.has(card.cardId) || count.holders.size < provider.budget) return null;
  return {
    rule: "workspace-budget",
    summary: `the ${provider.type} workspace provider holds ${count.holders.size} of ${provider.budget} workspaces (budget)`,
    heldBy: byNumber(facts.cards.filter((c) => count.holders.has(c.cardId))),
    release: "when one of those workspaces is torn down",
  };
}

function capacity(req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  if (req.point !== "dispatch") return null;
  const { card, destination } = req;
  const need = req.capsules;
  const byId = new Map(facts.cards.map((c) => [c.cardId, c]));
  const cardsOf = (ids: Iterable<string>): Card[] => [...new Set(ids)].flatMap((id) => byId.get(id) ?? []);

  const c = destination.concurrency;
  if (c !== null) {
    const running = new Set(
      facts.live.filter((l) => l.cardId !== card.cardId && trackOnStage(l.track, destination.name)).map((l) => l.cardId),
    );
    if (running.size >= c) {
      return {
        rule: "capacity",
        ceiling: "stage",
        summary: `${destination.name} is running ${running.size} of ${c} cards (${
          destination.concurrencySource === "default" ? "concurrency, the default for a script stage" : "concurrency"
        })`,
        heldBy: byNumber(cardsOf(running)),
        release: `when a run in ${destination.name} ends`,
      };
    }
  }

  const projectMax = facts.preset.maxConcurrentCapsules;
  if (projectMax !== null) {
    const inUse = facts.live.reduce((sum, l) => sum + l.capsules, 0);
    if (need > projectMax) {
      return {
        rule: "capacity",
        ceiling: "project",
        summary: `this run needs ${need} capsules, more than max_concurrent_capsules ${projectMax}`,
        heldBy: [],
        release: `only if max_concurrent_capsules is raised to ${need} or more`,
      };
    }
    if (inUse + need > projectMax) {
      return {
        rule: "capacity",
        ceiling: "project",
        summary: `the project has ${inUse} of ${projectMax} capsules in use (max_concurrent_capsules) and this run needs ${need}`,
        heldBy: byNumber(cardsOf(facts.live.map((l) => l.cardId))),
        release: "when runs on this board end",
      };
    }
  }

  const machine = facts.machine;
  if (machine !== null) {
    if (need > machine.max) {
      return {
        rule: "capacity",
        ceiling: "machine",
        summary: `this run needs ${need} capsules, more than --max-capsules ${machine.max}`,
        heldBy: [],
        release: `only if --max-capsules is raised to ${need} or more`,
      };
    }
    if (machine.inUse + need > machine.max) {
      const across = `across ${machine.boards} board${machine.boards === 1 ? "" : "s"}`;
      return {
        rule: "capacity",
        ceiling: "machine",
        summary:
          machine.inUse >= machine.max
            ? `machine capacity: --max-capsules ${machine.max} in use ${across}`
            : `machine capacity: ${machine.inUse} of --max-capsules ${machine.max} in use ${across} and this run needs ${need}`,
        // The runs in the way may be on other boards.
        heldBy: [],
        release: "when a run on this machine ends",
      };
    }
  }
  return hostCapacity(req, facts, cardsOf);
}

/**
 * The host rules, after every count ceiling: memory (hard, but an
 * unmeasured need passes on an idle host and memory is off where the host
 * reports none available), then CPU (soft: a run with nothing else running is
 * always admitted), then the
 * stage's start spacing. Only at dispatch, for a run with a demand, when the
 * facts read the host. Nothing here ever stops a running run.
 */
function hostCapacity(req: AdmissionRequest, facts: AdmissionFacts, cardsOf: (ids: Iterable<string>) => Card[]): AdmissionWait | null {
  const host = facts.host;
  const demand = req.demand;
  if (req.point !== "dispatch" || host === null || demand == null || req.capsules <= 0) return null;
  const { card, destination } = req;
  const { limits, running } = host;

  const measured = demand.source === "measured";
  const memory = memoryAdmission({
    memAvailableBytes: host.facts.memAvailableBytes,
    reserveBytes: limits.memoryReserveBytes,
    running,
    needBytes: demand.memoryBytes,
    measured,
  });
  if (!memory.admitted) {
    return {
      rule: "capacity",
      ceiling: "memory",
      summary:
        `memory: this run may need ${formatGB(demand.memoryBytes)}; ${formatGB(memory.freeBytes)} is free after a ` +
        `${limits.memoryReserveText} reserve and what running capsules may still use`,
      heldBy: [],
      // Nothing running: only a measured need, or no memory above the reserve,
      // gets here. Something running: an unmeasured need also starts once the
      // machine is idle (the idle-host rule).
      release:
        running.length === 0
          ? "when memory used outside Transit frees, or capacity.memory_reserve is lowered"
          : measured
            ? "when memory frees"
            : "when memory frees, or once no capsule runs on this machine",
    };
  }

  const cpu = cpuFit(host.facts.vcpus, limits.cpuFactor, running, demand.cores);
  if (!cpu.fits) {
    return {
      rule: "capacity",
      ceiling: "cpu",
      summary:
        `cpu: running capsules are expected to use ${cpu.runningCores.toFixed(1)} cores and this run ${demand.cores.toFixed(1)}; ` +
        `this host allows ${host.facts.vcpus} vCPUs × ${limits.cpuFactor} = ${cpu.budget.toFixed(1)}`,
      heldBy: [],
      release: "when a run on this machine ends",
    };
  }

  const spacing = demand.spacingMs ?? 0;
  if (spacing > 0) {
    let newest: Lease | null = null;
    for (const l of facts.live) {
      if (l.cardId === card.cardId || !trackOnStage(l.track, destination.name) || l.acquiredAt === null) continue;
      if (newest === null || l.acquiredAt > newest.acquiredAt!) newest = l;
    }
    if (newest !== null) {
      const elapsed = Math.max(0, host.now - newest.acquiredAt!);
      if (elapsed < spacing) {
        const source = demand.spacingSource === "setting" ? "start_spacing_secs" : `learned from ${demand.spacingRuns} runs`;
        const stage = destination.name;
        return {
          rule: "capacity",
          ceiling: "spacing",
          summary:
            `spacing: a run of ${stage} started ${Math.floor(elapsed / 1000)} s ago, and runs of ${stage} start at least ` +
            `${Math.round(spacing / 1000)} s apart (${source})`,
          heldBy: byNumber(cardsOf([newest.cardId])),
          release: `in ${Math.ceil((spacing - elapsed) / 1000)} s`,
        };
      }
    }
  }
  return null;
}

const RULES: Record<AdmissionRule, (req: AdmissionRequest, facts: AdmissionFacts) => AdmissionWait | null> = {
  requires,
  "requires-fields": requiresFields,
  dependencies,
  "epic-slots": epicSlots,
  "touch-lock": touchLock,
  "stage-slots": stageSlots,
  "workspace-budget": workspaceBudget,
  capacity,
};

/** Rule `rule` alone: the wait it imposes on `req`, or null when it lets the card through. */
export function checkRule(rule: AdmissionRule, req: AdmissionRequest, facts: AdmissionFacts): AdmissionWait | null {
  return RULES[rule](req, facts);
}

/** The first refusal in ADMISSION_RULES order, or admitted. */
export function admit(req: AdmissionRequest, facts: AdmissionFacts): AdmissionDecision {
  for (const rule of ADMISSION_RULES) {
    const wait = checkRule(rule, req, facts);
    if (wait !== null) return { admitted: false, wait };
  }
  return { admitted: true };
}

