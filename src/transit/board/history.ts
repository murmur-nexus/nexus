// Board history: what each doltlite commit of the content file says. A write
// records what it changed in a ChangeJournal as it goes; the commit that ends
// it, or the deferred commit that ends a tick, turns the journal into one
// message, `<action> (<actor>): card <n> <words>; …`.

/** How the content store commits: each write in its own commit, or writes gathered until `commitPending`. */
export interface BoardHistory {
  mode: "each-write" | "deferred";
  /** The first word of each commit message, e.g. `tick`, `mv`, `import`. */
  action: string;
  /** Who acted: the committer, the parenthesised name in each message, and every written event's `actor`. */
  actor: string;
  /**
   * Why: a command's `--reason`. Stored as every written event's `actorReason`
   * and added to each commit message as a `Reason: …` paragraph. Null or absent: none.
   */
  reason?: string | null;
}

export const DEFAULT_BOARD_HISTORY: Readonly<BoardHistory> = Object.freeze({
  mode: "each-write",
  action: "write",
  actor: "nexus transit",
});

/** One doltlite commit the board made. */
export interface BoardCommit {
  hash: string;
  message: string;
  author: string;
}

interface JournalTransition {
  fromStage: string | null;
  fromTrack: string | null;
  toStage: string | null;
  toTrack: string | null;
}

interface JournalCard {
  cardId: string;
  number: number;
  /** Event kinds appended for the card, in order; a domain event reads `event <name>`. */
  events: string[];
  /** The card's last recorded transition. */
  transition: JournalTransition | null;
  /** Changes with no event that the message names in words, such as `touches set to src/a.rs`. */
  notes: string[];
}

interface JournalSnapshot {
  /** In first-touch order. */
  cards: JournalCard[];
  /** Events with no card: `event <name>` for a domain event, else the kind. */
  boardEvents: string[];
}

function eventWord(kind: string, name: string | null | undefined): string {
  return kind === "domain" ? `event ${name ?? "(unnamed)"}` : kind;
}

/** What one write, or a run of deferred writes, changed: the cards touched, their events and transitions. */
export class ChangeJournal {
  private readonly cards = new Map<string, JournalCard>();
  private readonly boardEvents: string[] = [];

  private entry(cardId: string, number: number): JournalCard {
    let card = this.cards.get(cardId);
    if (card === undefined) {
      card = { cardId, number, events: [], transition: null, notes: [] };
      this.cards.set(cardId, card);
    }
    return card;
  }

  /** A mutator changed the card, or a row of it. */
  touch(cardId: string, number: number): void {
    this.entry(cardId, number);
  }

  event(card: { cardId: string; number: number } | null, kind: string, name?: string | null): void {
    const word = eventWord(kind, name);
    if (card === null) this.boardEvents.push(word);
    else this.entry(card.cardId, card.number).events.push(word);
  }

  /** A change the message names in `text`, for one that appends no event. */
  note(card: { cardId: string; number: number }, text: string): void {
    this.entry(card.cardId, card.number).notes.push(text);
  }

  transition(card: { cardId: string; number: number }, transition: JournalTransition): void {
    this.entry(card.cardId, card.number).transition = { ...transition };
  }

  /** Appends `other`'s record to this one, as if its writes had come after. */
  merge(other: ChangeJournal): void {
    for (const card of other.cards.values()) {
      const mine = this.entry(card.cardId, card.number);
      mine.events.push(...card.events);
      mine.notes.push(...card.notes);
      if (card.transition !== null) mine.transition = { ...card.transition };
    }
    this.boardEvents.push(...other.boardEvents);
  }

  clear(): void {
    this.cards.clear();
    this.boardEvents.length = 0;
  }

  snapshot(): JournalSnapshot {
    return {
      cards: [...this.cards.values()].map((c) => ({
        ...c,
        events: [...c.events],
        notes: [...c.notes],
        transition: c.transition && { ...c.transition },
      })),
      boardEvents: [...this.boardEvents],
    };
  }
}

/** The kinds that say what happened to a card, each written without its `card-` prefix. */
const HEADLINE_KINDS: ReadonlyMap<string, string> = new Map([
  ...[
    "card-created",
    "card-advanced",
    "card-routed",
    "card-reversed",
    "card-moved",
    "card-stalled",
    "card-awaiting",
    "card-completed",
    "card-held",
    "card-joined",
    "card-archived",
    "card-deleted",
    "card-retried",
    "card-rerun",
    "card-restarted",
    "card-parked",
    "card-parent-reset",
    "card-stopped",
    "card-updated",
    "card-claimed",
    "card-capped",
  ].map((kind): [string, string] => [kind, kind.slice("card-".length)]),
  ["needs-human-resolved", "resolved"],
  ["lease-expired", "expired"],
  ["log-entry", "logged"],
  ["effect-met", "effect met"],
  ["effect-missed", "effect missed"],
  ["effect-not-measurable", "effect not measurable"],
  ["memory-raised", "memory raised"],
  ["limits-not-read", "limits not read"],
]);

/** Headline words that follow every other word of the card's part: an effect is recorded before the move its run made, but reads after it. */
const TRAILING_WORDS: ReadonlySet<string> = new Set(["effect met", "effect missed", "effect not measurable"]);

/** Words that take ` <from>→<to>` from the card's last transition. */
const MOVING_WORDS: ReadonlySet<string> = new Set(["advanced", "routed", "reversed", "moved"]);

/** At most this many cards are named in one message. */
const COMMIT_CARD_LIMIT = 20;

const SWEPT_PENDING_TRAILER =
  "Also carries board changes another writer made and had not committed yet (usually a tick in progress).";

function place(stage: string | null, track: string | null): string {
  if (stage === null) return "(off the board)";
  return track === null ? stage : `${stage}.${track}`;
}

function stripCard(kind: string): string {
  return kind.startsWith("card-") ? kind.slice("card-".length) : kind;
}

function cardPart(card: JournalCard): string {
  const words: string[] = [];
  const trailing: string[] = [];
  for (const kind of card.events) {
    const word = HEADLINE_KINDS.get(kind);
    if (word === undefined) continue;
    const into = TRAILING_WORDS.has(word) ? trailing : words;
    if (!into.includes(word)) into.push(word);
  }
  if (words.length === 0 && trailing.length === 0 && card.events.length > 0) words.push(stripCard(card.events[0]));
  const t = card.transition;
  if (t !== null) {
    let last = words.length - 1;
    while (last >= 0 && !MOVING_WORDS.has(words[last])) last--;
    if (last >= 0) words[last] = `${words[last]} ${place(t.fromStage, t.fromTrack)}→${place(t.toStage, t.toTrack)}`;
  }
  words.push(...trailing);
  for (const note of card.notes) if (!words.includes(note)) words.push(note);
  if (words.length === 0) words.push("changed");
  return `card ${card.number} ${words.join(", ")}`;
}

/**
 * The commit message for one write or one tick: `<action> (<actor>): <part>; …`,
 * one part per card in first-touch order (at most COMMIT_CARD_LIMIT, then
 * `and <k> more cards`), then the cardless events. A non-null `reason` adds a
 * `Reason: <reason>` paragraph, its line breaks turned to spaces; `sweptPending`
 * then adds a paragraph saying the commit also carries another writer's changes.
 */
export function formatCommitMessage(input: {
  action: string;
  actor: string;
  journal: ChangeJournal | JournalSnapshot;
  sweptPending: boolean;
  reason?: string | null;
}): string {
  const journal = input.journal instanceof ChangeJournal ? input.journal.snapshot() : input.journal;
  const parts = journal.cards.slice(0, COMMIT_CARD_LIMIT).map(cardPart);
  const more = journal.cards.length - COMMIT_CARD_LIMIT;
  if (more > 0) parts.push(`and ${more} more card${more === 1 ? "" : "s"}`);
  parts.push(...journal.boardEvents);
  const head = `${input.action} (${input.actor}): ${parts.length === 0 ? "board changed" : parts.join("; ")}`;
  const paragraphs = [head];
  if (input.reason !== undefined && input.reason !== null) paragraphs.push(`Reason: ${input.reason.replace(/[\r\n]/g, " ")}`);
  if (input.sweptPending) paragraphs.push(SWEPT_PENDING_TRAILER);
  return paragraphs.join("\n\n");
}

/** The `--author` doltlite records for `actor`: `<actor> <nexus-transit@localhost>`, with `<`, `>` and line breaks blanked. */
export function commitAuthor(actor: string): string {
  const name = actor.replace(/[<>\r\n]/g, " ").trim();
  return `${name === "" ? "nexus transit" : name} <nexus-transit@localhost>`;
}
