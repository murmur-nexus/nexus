// `nexus transit target provision|status|teardown <target> --board <id> …`: three fixed
// verbs, each printing exactly one JSON document on stdout. A `local` target runs the verb
// here (./local.ts); a `command` target runs it on another host through ./route.ts, whose
// child is this same command with `--request -`. Exit 0 the verb did its work (a hand-over
// to a person included), 1 refused or failed, 2 usage. cli.ts loads this module only for
// `target`.

import { parseArgs, type ParseArgsConfig } from "node:util";

type ParseArgsOptionsConfig = NonNullable<ParseArgsConfig["options"]>;

import { errorMessage } from "../../util.js";
import type { TransitCliIo } from "../command.js";
import { TRANSIT_USAGE } from "../usage.js";
import { errorDocument, writeJson, type TransitErrorCode } from "../json.js";
import { readTargets, resolveTarget, TargetConfigError, targetsFilePath, type TargetSpec } from "./config.js";
import { TARGET_VERBS, type TargetVerb } from "./document.js";
import { provisionLocal, statusLocal, teardownLocal } from "./local.js";
import { parseRepo } from "./project.js";
import { boardIdProblem, parseLimit, parsePresetRef, parseTargetRequest, TargetRequestError, type TargetRequest } from "./request.js";
import { runCommandTarget } from "./route.js";

export { TARGET_VERBS } from "./document.js";

const PREFIX = "nexus transit target";
const SET_NAME = /^[a-z][a-z0-9_]*$/;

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
  if (positionals.length === 0) throw new Usage(`${PREFIX} ${verb}: name the target: ${PREFIX} ${verb} <target> --board <id>`);
  if (positionals.length > 1) throw new Usage(`${PREFIX} ${verb}: unexpected argument ${JSON.stringify(positionals[1])}`);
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
  const request: TargetRequest = { board: values.board };
  if (verb === "provision") {
    if (typeof values.preset !== "string") throw new Usage(`${PREFIX} provision: --preset <name>[@<version>] is required`);
    const ref = parsePresetRef(values.preset);
    if ("problem" in ref) throw new Usage(`${PREFIX} provision: ${ref.problem}`);
    request.preset = ref;
    const raw = (values.set as string[] | undefined) ?? [];
    if (raw.length > 0) {
      const set: Record<string, string> = {};
      for (const pair of raw) {
        const eq = pair.indexOf("=");
        if (eq <= 0) throw new Usage(`${PREFIX} provision: --set takes <name>=<value>`);
        const name = pair.slice(0, eq);
        if (!SET_NAME.test(name)) throw new Usage(`${PREFIX} provision: --set ${JSON.stringify(name)} is not a parameter name`);
        if (Object.hasOwn(set, name)) throw new Usage(`${PREFIX} provision: --set ${name} is given twice`);
        set[name] = pair.slice(eq + 1);
      }
      request.set = set;
    }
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
    if (err instanceof Usage) return fail(io, "usage", err.message);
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
    } else request = parsed.request;

    const result =
      spec.type === "command"
        ? await runCommandTarget(spec, v, request, { stderr: io.stderr, ...(io.target?.spawn === undefined ? {} : { spawn: io.target.spawn }) })
        : v === "provision"
          ? await provisionLocal(spec, request, io)
          : v === "status"
            ? await statusLocal(spec, request, io)
            : await teardownLocal(spec, request, io);
    writeJson(io.stdout, result.document);
    return result.code;
  } catch (err) {
    return fail(io, "failed", `${PREFIX} ${v}: ${errorMessage(err)}`);
  }
}
