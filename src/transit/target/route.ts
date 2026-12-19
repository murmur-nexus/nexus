// A `command` target: the same verb run on another host's own `local` target. This
// process spawns the target's configured argv plus six fixed words, writes the request
// as one JSON document on the child's stdin, and reads one JSON document back. The
// child's environment is an allowlist of this one's plus the target's literal `env:`;
// nothing the caller gave reaches an argv or a shell.

import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

import { errorDocument, type ErrorDocument } from "../json.js";
import type { CommandTarget } from "./config.js";
import { isErrorDocument, isTargetDocument, type TargetDocument, type TargetVerb } from "./document.js";
import { requestJson, type TargetRequest } from "./request.js";

/** The only variables of this process's environment a command target's child gets. */
const CHILD_ENV_ALLOW = ["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TMPDIR"] as const;

/** `parent`'s CHILD_ENV_ALLOW variables that are set, then `extra`. Nothing else. */
export function childEnv(parent: NodeJS.ProcessEnv, extra: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOW) {
    const v = parent[name];
    if (v !== undefined) out[name] = v;
  }
  for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}

/** The argv a command target spawns for `verb`: its `command`, then `transit target <verb> local --request -`. */
function childArgv(spec: Pick<CommandTarget, "command">, verb: TargetVerb): string[] {
  return [...spec.command, "transit", "target", verb, "local", "--request", "-"];
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

interface RouteIo {
  stderr: NodeJS.WritableStream;
  /** Default node's spawn. */
  spawn?: SpawnFn;
  /** The environment the allowlist is read from; default process.env. */
  env?: NodeJS.ProcessEnv;
}

function firstLine(text: string): string | null {
  return text.split(/\r?\n/).map((l) => l.trim()).find((l) => l !== "") ?? null;
}

/**
 * Runs `verb` on the command target `spec` and reads its answer. A target document comes
 * back with `target` set to this host's name for it and `route: "command"` (exit 0); an error
 * document as it came (exit 1); anything else, a child that cannot start, or one that runs
 * past `timeoutSecs` (it is killed), as `route-failed` (exit 1). The child's stderr passes
 * through to `io.stderr`.
 */
export function runCommandTarget(spec: CommandTarget, verb: TargetVerb, request: TargetRequest, io: RouteIo): Promise<{ code: number; document: TargetDocument | ErrorDocument }> {
  const argv = childArgv(spec, verb);
  const env = childEnv(io.env ?? process.env, spec.env);
  const fail = (why: string) => ({ code: 1, document: errorDocument("route-failed", `nexus transit target ${verb} ${spec.name}: ${why}`) });
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let child: ChildProcess;
    const done = (r: { code: number; document: TargetDocument | ErrorDocument }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    try {
      child = (io.spawn ?? nodeSpawn)(argv[0], argv.slice(1), { env, stdio: ["pipe", "pipe", "pipe"], shell: false });
    } catch (err) {
      resolve(fail(`the target's command could not be started: ${(err as Error).message}`));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, spec.timeoutSecs * 1000);
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
      io.stderr.write(d);
    });
    child.stdin?.on("error", () => undefined);
    child.on("error", (err) => done(fail(`the target's command could not be started: ${err.message}`)));
    child.on("close", (exit, signal) => {
      if (timedOut) {
        done(fail(`no answer within ${spec.timeoutSecs} s (timeout_secs); the command was killed`));
        return;
      }
      let doc: unknown;
      try {
        doc = JSON.parse(stdout.trim());
      } catch {
        const said = firstLine(stderr);
        const how = exit === null ? `killed by ${signal ?? "a signal"}` : `exit ${exit}`;
        done(fail(`the target printed no JSON document (${how})${said === null ? "" : `: ${said}`}`));
        return;
      }
      if (isErrorDocument(doc)) done({ code: 1, document: doc });
      else if (isTargetDocument(doc)) done({ code: 0, document: { ...doc, target: spec.name, route: "command" } });
      else done(fail("the target printed a JSON document that is neither a target document nor an error document"));
    });
    child.stdin?.end(`${JSON.stringify(requestJson(request))}\n`);
  });
}
