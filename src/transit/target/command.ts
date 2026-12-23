// `nexus transit target provision|set|mv|retry|status|teardown <target> --board <id> …`: fixed
// verbs, each printing exactly one JSON document on stdout. A `local` target runs the verb
// here (./local.ts); a `command` target runs it on another host through ./route.ts, whose
// child is this same command with `--request -`. Exit 0 the verb did its work (a hand-over
// to a person included), 1 refused or failed, 2 usage. cli.ts loads this module only for
// `target`.

import { parseArgs, type ParseArgsConfig } from "node:util";

type ParseArgsOptionsConfig = NonNullable<ParseArgsConfig["options"]>;

import { errorMessage } from "../../util.js";
import { commandActor } from "../actor.js";
import { checkReason, parseCardRef, UsageError, type TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { errorDocument, writeJson, type TransitErrorCode } from "../json.js";
import { readTargets, resolveTarget, TargetConfigError, targetsFilePath, type LocalTarget, type TargetSpec } from "./config.js";
import { TARGET_VERBS, type TargetResult, type TargetVerb } from "./document.js";
import { cardLocal, provisionLocal, setLocal, statusLocal, teardownLocal } from "./local.js";
import { parseRepo } from "./project.js";
import { boardIdProblem, parseLimit, parsePresetRef, parseTargetRequest, SET_NAME_PATTERN, stageProblem, TargetRequestError, type TargetRequest } from "./request.js";
import { runCommandTarget } from "./route.js";

export { TARGET_VERBS } from "./document.js";

const PREFIX = "nexus transit target";

/** The verbs that change a board as the person who ran them, whom the request names in `by`. */
const STEERING: ReadonlySet<TargetVerb> = new Set(["set", "mv", "retry"]);
/** What follows the target on the command line, by verb; none for a verb not here. */
const OPERANDS: Partial<Record<TargetVerb, readonly string[]>> = { mv: ["card", "stage"], retry: ["card"] };
/** The words after the verb that a wrong or missing word is answered with. */
const FORMS: Partial<Record<TargetVerb, string>> = {
  set: "<target> --board <id> --set <name>=<value>",
  mv: "<target> <card> <stage>[.<track>] --board <id>",
  retry: "<target> <card> --board <id>",
};

function fail(io: TransitCliIo, code: TransitErrorCode, message: string): number {
  io.stderr.write(`${message}\n`);
  writeJson(io.stdout, errorDocument(code, message));
  return code === "usage" ? 2 : 1;
}

class Usage extends Error {}

interface Parsed {
  target: string;
  /** From the flags; null under `--request -`. */
  request: TargetRequest | null;
}

/** Repeated `--set <name>=<value>` as a map. No message holds a value. */
function parseSets(verb: TargetVerb, raw: readonly string[]): Record<string, string> {
  const set: Record<string, string> = {};
  for (const pair of raw) {
    const eq = pair.indexOf("=");
    if (eq <= 0) throw new Usage(`${PREFIX} ${verb}: --set takes <name>=<value>`);
    const name = pair.slice(0, eq);
    if (!SET_NAME_PATTERN.test(name)) throw new Usage(`${PREFIX} ${verb}: --set ${JSON.stringify(name)} is not a parameter name`);
    if (Object.hasOwn(set, name)) throw new Usage(`${PREFIX} ${verb}: --set ${name} is given twice`);
    set[name] = pair.slice(eq + 1);
  }
  return set;
}

function parse(verb: TargetVerb, args: readonly string[]): Parsed | "help" {
  const options: ParseArgsOptionsConfig = {
    board: { type: "string" },
    request: { type: "string" },
    help: { type: "boolean", short: "h" },
  };
  if (verb === "provision") {
    options.preset = { type: "string" };
    options.set = { type: "string", multiple: true };
    options.operator = { type: "boolean" };
    options["max-cards"] = { type: "string" };
    options["max-tokens"] = { type: "string" };
    options.repo = { type: "string" };
  }
  if (verb === "set") options.set = { type: "string", multiple: true };
  if (verb === "mv" || verb === "retry") {
    options.yes = { type: "boolean" };
    options["dry-run"] = { type: "boolean" };
  }
  if (verb === "retry") options["from-main"] = { type: "boolean" };
  if (STEERING.has(verb)) options.reason = { type: "string" };
  let values: Record<string, string | boolean | string[] | undefined>;
  let positionals: string[];
  try {
    const parsed = parseArgs({ args: [...args], strict: true, allowPositionals: true, options });
    values = parsed.values as Record<string, string | boolean | string[] | undefined>;
    positionals = parsed.positionals;
  } catch (err) {
    throw new Usage(`${PREFIX} ${verb}: ${errorMessage(err)}`);
  }
  if (values.help === true) return "help";
  const form = `${PREFIX} ${verb} ${FORMS[verb] ?? "<target> --board <id>"}`;
  if (positionals.length === 0) throw new Usage(`${PREFIX} ${verb}: name the target: ${form}`);
  const operands = values.request === undefined ? (OPERANDS[verb] ?? []) : [];
  if (positionals.length > 1 + operands.length) {
    // A word too many after `set` is most likely a value typed without its --set, which no message holds.
    if (verb === "set") throw new Usage(`${PREFIX} set: takes one target and no other word: ${form}`);
    throw new Usage(`${PREFIX} ${verb}: unexpected argument ${JSON.stringify(positionals[1 + operands.length])}`);
  }
  const target = positionals[0];
  if (values.request !== undefined) {
    if (values.request !== "-") throw new Usage(`${PREFIX} ${verb}: --request takes only -, the request read from stdin`);
    const others = Object.keys(values).filter((k) => k !== "request" && values[k] !== undefined);
    if (others.length > 0) throw new Usage(`${PREFIX} ${verb}: --request - reads the whole request from stdin and takes no other flag; got --${others[0]}`);
    return { target, request: null };
  }
  if (typeof values.board !== "string") throw new Usage(`${PREFIX} ${verb}: --board <id> is required`);
  const idProblem = boardIdProblem(values.board);
  if (idProblem !== null) throw new Usage(`${PREFIX} ${verb}: --board: ${idProblem}`);
  if (positionals.length < 1 + operands.length) throw new Usage(`${PREFIX} ${verb}: name the ${operands[positionals.length - 1]}: ${form}`);
  const request: TargetRequest = { board: values.board };
  const sets = (values.set as string[] | undefined) ?? [];
  if (STEERING.has(verb)) {
    const reason = checkReason(`target ${verb}`, values.reason as string | undefined);
    if (reason !== undefined) request.reason = reason;
  }
  if (verb === "set") {
    if (sets.length === 0) throw new Usage(`${PREFIX} set: name a setting to change: --set <name>=<value>`);
    request.set = parseSets(verb, sets);
  }
  if (verb === "mv" || verb === "retry") {
    parseCardRef(`target ${verb}`, positionals[1]);
    request.card = positionals[1];
    if (verb === "mv") {
      const problem = stageProblem(positionals[2]);
      if (problem !== null) throw new Usage(`${PREFIX} mv: ${problem}`);
      request.to = positionals[2];
    }
    if (values["dry-run"] === true && values["from-main"] === true) {
      throw new Usage(`${PREFIX} retry: --dry-run cannot preview --from-main, which fetches into the workspace to plan`);
    }
    if (values.yes === true) request.yes = true;
    if (values["dry-run"] === true) request.dryRun = true;
    if (values["from-main"] === true) request.fromMain = true;
  }
  if (verb === "provision") {
    if (typeof values.preset !== "string") throw new Usage(`${PREFIX} provision: --preset <name>[@<version>] or <scope>/<name>@<version> is required`);
    const ref = parsePresetRef(values.preset);
    if ("problem" in ref) throw new Usage(`${PREFIX} provision: ${ref.problem}`);
    request.preset = ref;
    if (sets.length > 0) request.set = parseSets(verb, sets);
    if (values.operator === true) request.operator = true;
    for (const [flag, key] of [
      ["--max-cards", "maxCards"],
      ["--max-tokens", "maxTokens"],
    ] as const) {
      const text = values[flag.slice(2)];
      if (typeof text !== "string") continue;
      const limit = parseLimit(flag, text);
      if (limit !== null && typeof limit === "object") throw new Usage(`${PREFIX} provision: ${limit.problem}`);
      request[key] = limit;
    }
    if (typeof values.repo === "string") {
      const repo = parseRepo(values.repo);
      if ("problem" in repo) throw new Usage(`${PREFIX} provision: ${repo.problem}`);
      request.repo = values.repo;
    }
  }
  return { target, request };
}

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    stream.setEncoding("utf8");
    stream.on("data", (d: string) => (text += d));
    stream.on("end", () => resolve(text));
    stream.on("error", reject);
  });
}

function runLocal(verb: TargetVerb, target: LocalTarget, request: TargetRequest, io: TransitCliIo): Promise<TargetResult> {
  switch (verb) {
    case "provision":
      return provisionLocal(target, request, io);
    case "set":
      return setLocal(target, request, io);
    case "mv":
    case "retry":
      return cardLocal(verb, target, request, io);
    case "status":
      return statusLocal(target, request, io);
    case "teardown":
      return teardownLocal(target, request, io);
  }
}

/** `nexus transit target <verb> …`. */
export async function runTargetCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  const [verb, ...rest] = args;
  if (verb === "--help" || verb === "-h") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  if (verb === undefined) return fail(io, "usage", `${PREFIX}: name a verb: ${TARGET_VERBS.join(", ")}`);
  if (!(TARGET_VERBS as readonly string[]).includes(verb)) return fail(io, "usage", `${PREFIX}: unknown verb ${JSON.stringify(verb)}; the verbs are ${TARGET_VERBS.join(", ")}`);
  const v = verb as TargetVerb;
  let parsed: Parsed | "help";
  try {
    parsed = parse(v, rest);
  } catch (err) {
    if (err instanceof Usage || err instanceof UsageError) return fail(io, "usage", err.message);
    throw err;
  }
  if (parsed === "help") {
    io.stdout.write(TRANSIT_USAGE);
    return 0;
  }
  try {
    let spec: TargetSpec;
    try {
      spec = resolveTarget(readTargets(targetsFilePath(process.env, io.machineFile)), parsed.target);
    } catch (err) {
      if (err instanceof TargetConfigError) return fail(io, err.code, err.message);
      throw err;
    }
    let request: TargetRequest;
    if (parsed.request === null) {
      if (spec.type !== "local") {
        return fail(io, "bad-request", `${PREFIX} ${v}: target ${spec.name} is a command target; a request is answered only by a local target, so it is never forwarded again`);
      }
      const text = await readAll(io.target?.stdin ?? process.stdin);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        return fail(io, "bad-request", `${PREFIX} ${v}: the request on stdin is not one JSON document`);
      }
      try {
        request = parseTargetRequest(json, v);
      } catch (err) {
        if (err instanceof TargetRequestError) return fail(io, err.code, `${PREFIX} ${v}: ${err.message}`);
        throw err;
      }
    } else {
      request = parsed.request;
      if (STEERING.has(v)) request.by = commandActor(`target ${v}`, io.actor);
    }

    const result =
      spec.type === "command"
        ? await runCommandTarget(spec, v, request, { stderr: io.stderr, ...(io.target?.spawn === undefined ? {} : { spawn: io.target.spawn }) })
        : await runLocal(v, spec, request, io);
    writeJson(io.stdout, result.document);
    return result.code;
  } catch (err) {
    return fail(io, "failed", `${PREFIX} ${v}: ${errorMessage(err)}`);
  }
}
