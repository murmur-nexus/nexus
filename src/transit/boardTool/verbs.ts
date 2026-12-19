// The board tool's verbs (ADR 0019): each is one `nexus transit` command line,
// built here from the model's checked input and run in-process by call.ts. The
// served project and preset are fixed by `serve`; no input field reaches
// `--project`, `--preset` or any option a row does not list. Options are passed
// as `--name=value` and positionals after `--`, so no value is read as a flag.

/** A verb's group: the three a grant may name, and `log` for `log add`, which is granted by name alone. */
export type BoardToolGroup = "read" | "act" | "author" | "log";

/** The group names a grant's `verbs:` may hold; each expands to its verbs. */
export type BoardToolGrantGroup = Exclude<BoardToolGroup, "log">;

/**
 * What a field holds:
 * - `card`: a card number (JSON number) or a crd_ id, number or legacy id (string);
 * - `string`: non-blank text, at most 4000 characters, no NUL;
 * - `bool`: true or false;
 * - `int`: an integer, 1 or more;
 * - `address`: `<stage>[.<track>]`;
 * - `cards`: a list of `card`;
 * - `fields`: an object of field name to string or number;
 * - `names`: a list of `string`;
 * - `op`: `add` or `rm`.
 *
 * `cards`, `fields` and `names` also accept their value as JSON text of that
 * shape, decoded once and then checked as the decoded value (input.ts).
 */
export type BoardToolFieldType = "card" | "string" | "bool" | "int" | "address" | "cards" | "fields" | "names" | "op";

export interface BoardToolField {
  name: string;
  type: BoardToolFieldType;
  required: boolean;
}

/** How a verb's stdout becomes the answer's `result`: one JSON document, one per line, or text in `output`. */
type BoardToolResultKind = "doc" | "lines" | "text";

/** The model's input after `checkInput`: field name to value, `verb` and `reason` removed. */
export type BoardToolInput = Readonly<Record<string, unknown>>;

interface Built {
  /** Options in order, each `--<name>=<value>`, or `--<name>` for `true`. */
  opts: [string, string | true][];
  positionals: string[];
}

export interface BoardToolVerb {
  verb: string;
  group: BoardToolGroup;
  /** The command words before the options: `["dep"]` takes its op from the input; see `commandWords`. */
  command: readonly string[];
  fields: readonly BoardToolField[];
  result: BoardToolResultKind;
  /** `--json` is added. */
  json: boolean;
  /** `--yes` is added: the command asks before it removes anything, and a tool cannot answer. */
  yes: boolean;
  /** The verb changes the board: it needs a reason, and `--reason=` is added. */
  writes: boolean;
  /** The command takes `--preset`, so `serve --preset` is passed on. */
  preset: boolean;
  /** `--capsule=<the calling capsule>` is added, from the envelope and never from input, so the verb reads only the capsule's own rows. */
  capsuleScoped: boolean;
  /** @internal The verb's own options and positionals from checked input. */
  build: (input: BoardToolInput) => Built;
}

const f = (name: string, type: BoardToolFieldType, required = false): BoardToolField => ({ name, type, required });

/** A card value as the command reads it: a number's decimal text, a string as given. */
function cardText(value: unknown): string {
  return String(value);
}

function str(input: BoardToolInput, name: string): string | undefined {
  const v = input[name];
  return v === undefined ? undefined : typeof v === "number" ? String(v) : (v as string);
}

function opt(out: Built["opts"], name: string, value: string | undefined): void {
  if (value !== undefined) out.push([name, value]);
}

function flag(out: Built["opts"], name: string, value: unknown): void {
  if (value === true) out.push([name, true]);
}

function fieldOpts(out: Built["opts"], value: unknown): void {
  if (value === undefined) return;
  for (const [name, v] of Object.entries(value as Record<string, string | number>)) out.push(["field", `${name}=${String(v)}`]);
}

const cardOnly = (input: BoardToolInput): Built => ({ opts: [], positionals: [cardText(input.card)] });

function act(verb: string, yes: boolean, preset: boolean): BoardToolVerb {
  return { verb, group: "act", command: [verb], fields: [f("card", "card", true)], result: "text", json: false, yes, writes: true, preset, capsuleScoped: false, build: cardOnly };
}

/** Every verb, in the order `help` lists them. */
export const BOARD_TOOL_VERBS: readonly BoardToolVerb[] = [
  {
    verb: "status",
    group: "read",
    command: ["status"],
    fields: [],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: true,
    capsuleScoped: false,
    build: () => ({ opts: [], positionals: [] }),
  },
  {
    verb: "needs",
    group: "read",
    command: ["needs"],
    fields: [],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: true,
    capsuleScoped: false,
    build: () => ({ opts: [], positionals: [] }),
  },
  {
    verb: "ls",
    group: "read",
    command: ["ls"],
    fields: [f("stage", "string"), f("all", "bool")],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "stage", str(input, "stage"));
      flag(opts, "all", input.all);
      return { opts, positionals: [] };
    },
  },
  {
    verb: "show",
    group: "read",
    command: ["show"],
    fields: [f("card", "card", true), f("at", "string")],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "at", str(input, "at"));
      return { opts, positionals: [cardText(input.card)] };
    },
  },
  {
    verb: "deliverables",
    group: "read",
    command: ["deliverables"],
    fields: [f("card", "card", true), f("kind", "string"), f("all", "bool")],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "kind", str(input, "kind"));
      flag(opts, "all", input.all);
      return { opts, positionals: [cardText(input.card)] };
    },
  },
  {
    verb: "logs",
    group: "read",
    command: ["logs"],
    fields: [f("card", "card", true), f("limit", "int")],
    result: "lines",
    json: true,
    yes: false,
    writes: false,
    preset: false,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "limit", str(input, "limit"));
      return { opts, positionals: [cardText(input.card)] };
    },
  },
  {
    verb: "log",
    group: "read",
    command: ["log"],
    fields: [f("card", "card"), f("actor", "string"), f("limit", "int"), f("at", "string")],
    result: "lines",
    json: true,
    yes: false,
    writes: false,
    preset: false,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      if (input.card !== undefined) opt(opts, "card", cardText(input.card));
      opt(opts, "actor", str(input, "actor"));
      opt(opts, "limit", str(input, "limit"));
      opt(opts, "at", str(input, "at"));
      return { opts, positionals: [] };
    },
  },
  {
    verb: "history",
    group: "read",
    command: ["history"],
    fields: [f("card", "card"), f("limit", "int")],
    result: "doc",
    json: true,
    yes: false,
    writes: false,
    preset: false,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "limit", str(input, "limit"));
      return { opts, positionals: input.card === undefined ? [] : [cardText(input.card)] };
    },
  },
  {
    verb: "mv",
    group: "act",
    command: ["mv"],
    fields: [f("card", "card", true), f("to", "address", true)],
    result: "text",
    json: false,
    yes: true,
    writes: true,
    preset: true,
    capsuleScoped: false,
    build: (input) => ({ opts: [], positionals: [cardText(input.card), input.to as string] }),
  },
  {
    verb: "restart",
    group: "act",
    command: ["restart"],
    fields: [f("card", "card", true), f("to", "address", true)],
    result: "text",
    json: false,
    yes: true,
    writes: true,
    preset: true,
    capsuleScoped: false,
    build: (input) => ({ opts: [], positionals: [cardText(input.card), input.to as string] }),
  },
  act("retry", true, true),
  act("rerun", true, true),
  act("park", false, false),
  {
    verb: "resolve",
    group: "act",
    command: ["resolve"],
    fields: [f("card", "card", true), f("note", "string")],
    result: "text",
    json: false,
    yes: false,
    writes: true,
    preset: false,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "note", str(input, "note"));
      return { opts, positionals: [cardText(input.card)] };
    },
  },
  act("stop", true, false),
  {
    verb: "event",
    group: "act",
    command: ["event"],
    fields: [f("name", "string", true), f("card", "card", true), f("note", "string")],
    result: "text",
    json: false,
    yes: false,
    writes: true,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [["card", cardText(input.card)]];
      opt(opts, "note", str(input, "note"));
      return { opts, positionals: [input.name as string] };
    },
  },
  act("archive", true, true),
  {
    verb: "add",
    group: "author",
    command: ["add"],
    fields: [f("title", "string", true), f("epic", "string"), f("stage", "string"), f("dependsOn", "cards"), f("fields", "fields")],
    result: "doc",
    json: true,
    yes: false,
    writes: true,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "epic", str(input, "epic"));
      opt(opts, "stage", str(input, "stage"));
      for (const c of (input.dependsOn as unknown[] | undefined) ?? []) opts.push(["depends-on", cardText(c)]);
      fieldOpts(opts, input.fields);
      return { opts, positionals: [input.title as string] };
    },
  },
  {
    verb: "edit",
    group: "author",
    command: ["edit"],
    fields: [f("card", "card", true), f("title", "string"), f("epic", "string"), f("fields", "fields"), f("unset", "names")],
    result: "text",
    json: false,
    yes: false,
    writes: true,
    preset: true,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      opt(opts, "title", str(input, "title"));
      opt(opts, "epic", str(input, "epic"));
      fieldOpts(opts, input.fields);
      for (const name of (input.unset as string[] | undefined) ?? []) opts.push(["unset", name]);
      return { opts, positionals: [cardText(input.card)] };
    },
  },
  {
    verb: "dep",
    group: "author",
    command: ["dep"],
    fields: [f("op", "op", true), f("card", "card", true), f("on", "card", true)],
    result: "text",
    json: false,
    yes: false,
    writes: true,
    preset: false,
    capsuleScoped: false,
    build: (input) => ({ opts: [["on", cardText(input.on)]], positionals: [cardText(input.card)] }),
  },
  {
    verb: "log add",
    group: "log",
    command: ["log", "add"],
    fields: [f("what", "string", true), f("card", "card")],
    result: "text",
    json: false,
    yes: false,
    writes: true,
    preset: false,
    capsuleScoped: false,
    build: (input) => {
      const opts: Built["opts"] = [];
      if (input.card !== undefined) opt(opts, "card", cardText(input.card));
      return { opts, positionals: [input.what as string] };
    },
  },
];

/** Each grantable group's verbs, in table order. */
export const BOARD_TOOL_GROUPS: Readonly<Record<BoardToolGrantGroup, readonly string[]>> = {
  read: BOARD_TOOL_VERBS.filter((v) => v.group === "read").map((v) => v.verb),
  act: BOARD_TOOL_VERBS.filter((v) => v.group === "act").map((v) => v.verb),
  author: BOARD_TOOL_VERBS.filter((v) => v.group === "author").map((v) => v.verb),
};

/**
 * One line per writing verb on what it does to a card, as the operator capsule's
 * instructions and README state it: no trailing period, no newline.
 */
export const BOARD_TOOL_WRITE_LINES: Readonly<Record<string, string>> = {
  mv: "Move a card to another stage or track; a backward move reverses each stage it passes that produced output, removing its deliverables and notes and resetting the card's clone, so uncommitted work is lost",
  restart:
    "Send a card back to an earlier stage and start it over from the current tip of its workspace's start point, discarding and recording the commits that tip lacks; refused when it would drop earlier stages' work. Nexus does not close the card's pull request",
  retry: "Continue a card's stopped session at its stage; reruns the stage when the session is gone",
  rerun: "Remove the stage's deliverables, notes and workspace changes, so the next tick runs it from the start",
  park: "Stop anything from running the card until a retry",
  resolve: "End the card's needs-a-person item; the card stays where it is",
  stop: "End a card's run and everything it started, mid-turn; the card is left stalled",
  event: "Tell the board an outside event happened to a card, such as a merge; it can confirm a card's wait and move it on",
  archive: "Stop a card's runs, tear down its workspaces and take it off the board; a workspace with uncommitted or unpushed work is kept",
  add: "Create a card with its fields, in the stage you name as `stage`, else in the board's first stage",
  edit: "Change a card's title, epic or fields; its next stage works from the new values",
  dep: "Add or remove a card's dependency on another card",
  "log add": "Record something done outside a board command, such as a repair in a card's clone",
};

export function findVerb(name: string): BoardToolVerb | undefined {
  return BOARD_TOOL_VERBS.find((v) => v.verb === name);
}

/** The command words a call runs as, which the actor names: `dep add`/`dep rm` from the input's op, else the row's words. */
export function commandWords(verb: BoardToolVerb, input: BoardToolInput): string {
  if (verb.verb === "dep") return `dep ${input.op === "rm" ? "rm" : "add"}`;
  return verb.command.join(" ");
}

/**
 * The `nexus transit` argv for one call: the command words, `--json`, `--yes`,
 * `--reason=`, the verb's options, `--capsule=` (a capsule-scoped verb, from
 * `ctx.capsule`), `--project=` (and `--preset=` when served with one and the
 * command takes it), then `--` and the positionals. Pure; `input` must have
 * passed `checkInput`.
 */
export function verbArgv(
  verb: BoardToolVerb,
  input: BoardToolInput,
  ctx: { projectDir: string; presetFile?: string | null; reason?: string | null; capsule?: string },
): string[] {
  const argv = commandWords(verb, input).split(" ");
  if (verb.json) argv.push("--json");
  if (verb.yes) argv.push("--yes");
  if (verb.writes) {
    if (ctx.reason === undefined || ctx.reason === null) throw new TypeError(`board tool verb ${verb.verb} needs a reason`);
    argv.push(`--reason=${ctx.reason}`);
  }
  const built = verb.build(input);
  for (const [name, value] of built.opts) argv.push(value === true ? `--${name}` : `--${name}=${value}`);
  if (verb.capsuleScoped) {
    if (ctx.capsule === undefined || ctx.capsule === "") throw new TypeError(`board tool verb ${verb.verb} needs the calling capsule`);
    argv.push(`--capsule=${ctx.capsule}`);
  }
  argv.push(`--project=${ctx.projectDir}`);
  if (verb.preset && ctx.presetFile !== undefined && ctx.presetFile !== null) argv.push(`--preset=${ctx.presetFile}`);
  argv.push("--", ...built.positionals);
  return argv;
}
