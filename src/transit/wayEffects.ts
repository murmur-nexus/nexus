import type { Card } from "./board/index.js";
import type { Executor, Preset, Stage } from "./preset/index.js";

// What each command the needs list offers keeps and what it drops, said in one
// line from the preset alone: no git, no mur, no workspace provider, so
// `status` stays cheap. The exact counts come from `retry --dry-run`, which
// plans through the intervention planner. Pure, and kept off the intervention
// planner and the workspace providers, as
// ./needs.ts is.

/** The line for a command nexus does not recognise as one of its own for this card. */
export const UNKNOWN_WAY_EFFECT = "a command of the preset; nexus cannot say what it keeps or drops";

/**
 * `command`'s words as a POSIX shell splits them for the quoting `shellQuote`
 * writes: spaces separate words, a single-quoted run is literal and joins the
 * word it touches, and `\'` outside quotes is a literal quote. Null when a
 * quote is left open.
 */
function shellWords(command: string): string[] | null {
  const words: string[] = [];
  let word = "";
  let inWord = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'") {
      const close = command.indexOf("'", i + 1);
      if (close === -1) return null;
      word += command.slice(i + 1, close);
      inWord = true;
      i = close;
    } else if (c === "\\" && command[i + 1] === "'") {
      word += "'";
      inWord = true;
      i++;
    } else if (c === " ") {
      if (inWord) words.push(word);
      word = "";
      inWord = false;
    } else {
      word += c;
      inWord = true;
    }
  }
  if (inWord) words.push(word);
  return words;
}

function stageOf(preset: Preset | null, name: string): Stage | undefined {
  return preset?.stages.find((s) => s.name === name);
}

/** The workspace provider types a run at `stage` uses: each track's, or the stage's own. */
function providerTypes(stage: Stage): string[] {
  if (stage.work.kind === "tracks") return stage.work.tracks.map((t) => t.effectiveWorkspaceProvider.type);
  return [stage.effectiveWorkspaceProvider.type];
}

/** What a rerun of `stage` removes, named by its workspace. */
function workOf(preset: Preset | null, stageName: string): string {
  const stage = stageOf(preset, stageName);
  if (stage === undefined) return `this visit's work at ${stageName}`;
  const types = providerTypes(stage);
  if (types.some((t) => t === "git-clone" || t === "git-worktree")) return `this visit's commits and deliverables at ${stageName}`;
  if (types.some((t) => t === "tmpdir" || t === "object-prefix")) return `this visit's files and deliverables at ${stageName}`;
  return `this visit's deliverables at ${stageName}`;
}

type RunKind = "capsule" | "script" | "team" | "mixed";

function executorKind(e: Executor): Exclude<RunKind, "mixed"> {
  if (e.type === "script") return "script";
  return e.roster.kind === "roster" ? "team" : "capsule";
}

/** What runs at the stage: one kind when every executor there is of it, else `mixed` (also with no preset or an unknown stage). */
function runKindOf(preset: Preset | null, stageName: string): RunKind {
  const stage = stageOf(preset, stageName);
  if (stage === undefined) return "mixed";
  const executors = stage.work.kind === "single" ? [stage.work.executor] : stage.work.kind === "tracks" ? stage.work.tracks.map((t) => t.executor) : [];
  const kinds = new Set(executors.map(executorKind));
  return kinds.size === 1 ? [...kinds][0] : "mixed";
}

/** The stage part of an address as written: what comes before the first `.`. */
function stagePart(address: string): string {
  const dot = address.indexOf(".");
  return dot === -1 ? address : address.slice(0, dot);
}

interface Parsed {
  verb: string;
  /** The positional words after the verb (the card first, where it takes one). */
  args: string[];
  flags: Set<string>;
  /** `event`'s `--card` value. */
  card: string | null;
}

const VERB_ARITY: Readonly<Record<string, number>> = {
  retry: 1,
  rerun: 1,
  mv: 2,
  restart: 2,
  park: 1,
  resolve: 1,
  event: 1,
};

function parse(command: string): Parsed | null {
  const words = shellWords(command);
  if (words === null || words.length < 3 || words[0] !== "nexus" || words[1] !== "transit") return null;
  const verb = words[2];
  const arity = VERB_ARITY[verb];
  if (arity === undefined) return null;
  const allowed = new Set(["--yes", ...(verb === "retry" || verb === "rerun" ? ["--from-main"] : [])]);
  const args: string[] = [];
  const flags = new Set<string>();
  let card: string | null = null;
  const rest = words.slice(3);
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i];
    if (verb === "event" && w === "--card") {
      if (card !== null || i + 1 >= rest.length) return null;
      card = rest[++i];
    } else if (w.startsWith("-")) {
      if (!allowed.has(w)) return null;
      flags.add(w);
    } else {
      args.push(w);
    }
  }
  if (args.length !== arity) return null;
  if (verb === "event" && card === null) return null;
  return { verb, args, flags, card };
}

/** What the needs list knows of the situation a command is offered in. */
interface WayContext {
  /**
   * Set when the card is stalled: a forward `mv` then also says it
   * skips the stage's post_conditions, and, when they are what failed
   * (`postConditionsFailed`), that nothing checks them again.
   */
  stalled?: { postConditionsFailed: boolean };
}

/**
 * The clause a forward move off a stalled card adds about the stage's
 * post_conditions, ending in `; `; empty when the card is not stalled or the
 * stage has none (a preset built by hand may leave the field out).
 */
function postConditionsClause(stage: Stage | undefined, context: WayContext | undefined): string {
  const stalled = context?.stalled;
  if (stalled === undefined || stage === undefined || (stage.postConditions ?? []).length === 0) return "";
  return stalled.postConditionsFailed
    ? `skips ${stage.name}'s failed post_conditions, which nothing checks again; `
    : `skips ${stage.name}'s post_conditions, which nothing checks; `;
}

/**
 * What `command` keeps and drops for `card`, one line. Recognised only when it
 * is `nexus transit <verb>` naming this card (its number or its `crd_` id)
 * with no word but the verb's own, `--yes`, and, on retry and rerun,
 * `--from-main`; anything else is UNKNOWN_WAY_EFFECT. With `context.stalled`,
 * a forward `mv` off a stage with post_conditions says it skips
 * them (`postConditionsClause`). Pure.
 */
export function wayEffect(preset: Preset | null, card: Pick<Card, "number" | "cardId" | "stage">, command: string, context?: WayContext): string {
  const p = parse(command);
  if (p === null) return UNKNOWN_WAY_EFFECT;
  const names = (word: string | null) => word === String(card.number) || word === card.cardId;
  if (!names(p.verb === "event" ? p.card : p.args[0])) return UNKNOWN_WAY_EFFECT;
  const n = card.number;
  const S = card.stage;
  const work = () => workOf(preset, S);
  const preview = ` Preview: nexus transit retry ${n} --dry-run`;
  switch (p.verb) {
    case "retry":
    case "rerun": {
      if (p.flags.has("--from-main")) {
        return `restarts ${S} from the current tip of its start point: drops ${work()}; refuses if earlier stages' commits would go`;
      }
      if (p.verb === "rerun") return `drops ${work()}; keeps earlier stages' commits, and ${S}'s conversation if mur still has it`;
      switch (runKindOf(preset, S)) {
        case "capsule":
          return `keeps everything if ${S}'s session can be continued; else drops ${work()} and starts a new conversation.${preview}`;
        case "script":
          return `reruns ${S}'s script: drops ${work()}; a script keeps no conversation.${preview}`;
        case "team":
          return `keeps everything if the session of ${S}'s team lead can be continued; else drops ${work()} and starts a new conversation.${preview}`;
        default:
          return `continues ${S}'s session when it can; else drops ${work()}.${preview}`;
      }
    }
    case "mv":
    case "restart": {
      const T = p.args[1];
      const from = stageOf(preset, S);
      const to = stageOf(preset, stagePart(T));
      if (from === undefined || to === undefined || to.name === from.name) return UNKNOWN_WAY_EFFECT;
      if (p.verb === "restart") {
        return `drops the commits the start point's tip lacks and the deliverables of ${to.name} and every stage after it; ${T} starts over from that tip`;
      }
      if (to.index > from.index) return `drops nothing: keeps every commit, deliverable and ${S}'s conversation; ${postConditionsClause(from, context)}${T} runs next`;
      return `drops the commits and deliverables of every stage after ${to.name}; keeps ${to.name}'s own and earlier work`;
    }
    case "park":
      return `drops nothing: keeps every commit, deliverable and conversation; nothing runs the card until nexus transit retry ${n}`;
    case "resolve":
      return "drops nothing: ends the needs-a-person item; the card stays where it is";
    case "event":
      return `drops nothing: records ${p.args[0]} on the card`;
  }
  return UNKNOWN_WAY_EFFECT;
}
