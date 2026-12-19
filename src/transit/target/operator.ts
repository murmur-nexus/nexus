// The operator `target provision --operator` starts for a board: the operator capsule
// `nexus transit operator init` writes, the board tool `nexus transit serve` gives it,
// and its door subscribed for escalations. Each step goes through TargetOperatorIo. The
// board tool key is made beside the machine file and never printed; the credential that
// carries it into the capsule is mur's, and a person stores it: provision only checks
// that it is there.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { pidAlive, spawnCapsule } from "murmur-sdk-ts";
import { parse as parseYaml } from "yaml";

import { readOrCreateToolKey } from "../boardTool/serve.js";
import type { TransitCliIo } from "../command.js";
import { OPERATOR_EVENTS, OPERATOR_TOOL_KEY_CREDENTIAL, operatorCredentialCommand } from "../operator/render.js";
import { spawnInstallCommand } from "../presetPackage/command.js";
import type { HandOverItem, TargetOperatorJson } from "./document.js";
import { capturedIo, lastLine } from "./io.js";
import type { OperatorRecord } from "./record.js";
import { errorMessage } from "../../util.js";

/** The operator's name on every board provision makes it for. */
const TARGET_OPERATOR_NAME = "operator";
/** Where `serve`, started by provision, logs, in the board directory. */
const SERVE_LOG_FILE = "serve.log";

type StepResult = { ok: true } | { ok: false; why: string };

export interface TargetOperatorIo {
  /** `nexus transit operator init` for the board, in-process with its output kept. */
  init(opts: { projectDir: string; presetFile: string | null; name: string; io: TransitCliIo }): Promise<StepResult>;
  /** Whether mur's config `configFile` sets `credentials.NEXUS_TRANSIT_TOOL_KEY`. */
  credentialSet(configFile: string): boolean;
  /** Starts `nexus transit serve` for the board, detached; resolves with its pid. */
  startServe(opts: { projectDir: string; port: number; presetFile: string | null; keyFile: string; logFile: string }): Promise<number>;
  /** `mur install` in the operator folder. */
  install(operatorDir: string): Promise<StepResult>;
  /**
   * Launches the operator capsule detached; resolves with its pid and door. `workdir` is the
   * first work root `operator init` names (where the cards' clones live), passed as
   * `--workdir`; null when the preset keeps no workspace, and mur picks its own.
   */
  launch(opts: { manifest: string; operatorDir: string; workdir: string | null }): Promise<{ pid: number; door: string }>;
  /** The first work root of the board's preset, as `operator init` finds it; null when it keeps none. */
  workRoot(opts: { projectDir: string; presetFile: string }): Promise<string | null>;
  /** `nexus transit subscribe <door> --name <name> --operator --events escalation` for the board. */
  subscribe(opts: { projectDir: string; door: string; name: string; io: TransitCliIo }): Promise<StepResult>;
  /** `nexus transit unsubscribe <name>` for the board. */
  unsubscribe(opts: { projectDir: string; name: string; io: TransitCliIo }): Promise<StepResult>;
  /** Stops the process `pid`. */
  stop(pid: number): void | Promise<void>;
  /** Whether `pid` is alive. */
  alive(pid: number): boolean;
}

function why(text: string, fallback: string): string {
  return lastLine(text) ?? fallback;
}

/** Whether mur's YAML config at `file` holds a non-empty `credentials.NEXUS_TRANSIT_TOOL_KEY`; false when it cannot be read. */
function murCredentialSet(file: string, name: string = OPERATOR_TOOL_KEY_CREDENTIAL): boolean {
  try {
    const doc = parseYaml(fs.readFileSync(file, "utf8")) as { credentials?: Record<string, unknown> } | null;
    const v = doc?.credentials?.[name];
    return typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null;
  } catch {
    return false;
  }
}

const defaultOperatorIo: TargetOperatorIo = {
  async init({ projectDir, presetFile, name, io }) {
    const { runOperatorCommand } = await import("../operator/command.js");
    const c = capturedIo(io, projectDir);
    const code = await runOperatorCommand(["init", "--project", projectDir, "--name", name, ...(presetFile === null ? [] : ["--preset", presetFile])], c.io);
    return code === 0 ? { ok: true } : { ok: false, why: why(c.err.text, why(c.out.text, `operator init exited ${code}`)) };
  },
  credentialSet: (file) => murCredentialSet(file),
  async startServe({ projectDir, port, presetFile, keyFile, logFile }) {
    const fd = fs.openSync(logFile, "a");
    try {
      const args = [
        ...process.execArgv,
        process.argv[1],
        "transit",
        "serve",
        "--port",
        String(port),
        "--project",
        projectDir,
        "--key-file",
        keyFile,
        ...(presetFile === null ? [] : ["--preset", presetFile]),
      ];
      const child = spawn(process.execPath, args, { detached: true, stdio: ["ignore", fd, fd], cwd: projectDir });
      child.unref();
      if (child.pid === undefined) throw new Error("nexus transit serve did not start");
      return child.pid;
    } finally {
      fs.closeSync(fd);
    }
  },
  async install(operatorDir) {
    const r = await spawnInstallCommand(["mur", "install"], operatorDir);
    return r.exit === 0 ? { ok: true } : { ok: false, why: why(r.stderr, why(r.stdout, r.exit === null ? "mur install did not start" : `mur install exited ${r.exit}`)) };
  },
  async launch({ manifest, workdir }) {
    const launched = await spawnCapsule(manifest, { ...(workdir === null ? {} : { workdir }), detached: true });
    launched.process.unref();
    launched.process.stdout?.destroy();
    launched.process.stderr?.destroy();
    return { pid: launched.pid, door: launched.url };
  },
  async workRoot({ projectDir, presetFile }) {
    const [{ findWorkRoots }, { loadPreset }] = await Promise.all([import("../operator/command.js"), import("../preset/index.js")]);
    const { preset } = await loadPreset(presetFile);
    const { roots } = await findWorkRoots(preset, projectDir);
    return roots[0]?.root ?? null;
  },
  async subscribe({ projectDir, door, name, io }) {
    const { runSubscribeCommand } = await import("../subscriptions/command.js");
    const c = capturedIo(io, projectDir);
    const code = await runSubscribeCommand([door, "--name", name, "--operator", "--events", OPERATOR_EVENTS, "--project", projectDir], c.io);
    return code === 0 ? { ok: true } : { ok: false, why: why(c.err.text, `nexus transit subscribe exited ${code}`) };
  },
  async unsubscribe({ projectDir, name, io }) {
    const { runUnsubscribeCommand } = await import("../subscriptions/command.js");
    const c = capturedIo(io, projectDir);
    const code = await runUnsubscribeCommand([name, "--project", projectDir], c.io);
    return code === 0 ? { ok: true } : { ok: false, why: why(c.err.text, `nexus transit unsubscribe exited ${code}`) };
  },
  stop(pid) {
    try {
      process.kill(pid, "SIGTERM");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
  },
  alive: (pid) => pidAlive(pid),
};

export function resolveOperatorIo(io: Pick<TransitCliIo, "target">): TargetOperatorIo {
  return { ...defaultOperatorIo, ...(io.target?.operator ?? {}) };
}

/** The operator part of a target document. */
export function operatorJson(record: OperatorRecord | null, ops: Pick<TargetOperatorIo, "alive">): TargetOperatorJson {
  if (record === null) return { requested: false, state: "not-requested", running: false, name: null, door: null };
  const running = record.state === "running" && record.capsulePid !== null && ops.alive(record.capsulePid);
  return { requested: true, state: record.state, running, name: record.name, door: record.door };
}

interface OperatorStepInput {
  projectDir: string;
  /** Real path of the project, as `operator init` names the board. */
  realProjectDir: string;
  presetFile: string | null;
  /** The board directory, where serve logs. */
  boardDir: string;
  keyFile: string;
  toolPort: number;
  murConfigFile: string;
  host: string;
  io: TransitCliIo;
}

function errorText(err: unknown): string {
  return errorMessage(err);
}

/**
 * Brings the operator to running, from where `previous` left it: init (once), the tool key,
 * the credential check (waiting for a person when it is missing), then serve, `mur install`,
 * the capsule and the subscription. A step that fails stops what this call started and
 * leaves the record `failed` with its words. A running operator whose processes are alive
 * is left as it is.
 */
export async function provisionOperator(
  previous: OperatorRecord | null,
  input: OperatorStepInput,
  ops: TargetOperatorIo,
): Promise<{ record: OperatorRecord; changes: string[]; handOver: HandOverItem[] }> {
  const changes: string[] = [];
  const handOver: HandOverItem[] = [];
  const record: OperatorRecord = previous === null
    ? { name: TARGET_OPERATOR_NAME, state: "failed", why: null, initialized: false, toolPort: input.toolPort, keyFile: input.keyFile, servePid: null, capsulePid: null, door: null, subscriber: null }
    : { ...previous };
  const alive = (pid: number | null) => pid !== null && ops.alive(pid);
  if (record.state === "running" && alive(record.capsulePid) && (record.servePid === null || alive(record.servePid))) return { record, changes, handOver };

  if (!record.initialized) {
    let init: StepResult;
    try {
      init = await ops.init({ projectDir: input.projectDir, presetFile: input.presetFile, name: record.name, io: input.io });
    } catch (err) {
      init = { ok: false, why: errorText(err) };
    }
    if (!init.ok) {
      record.state = "failed";
      record.why = `operator init: ${init.why}`;
      changes.push(`the operator was not written: ${init.why}`);
      return { record, changes, handOver };
    }
    record.initialized = true;
    changes.push(`wrote the operator capsule ${path.join(input.projectDir, ".nexus", "transit", "operators", record.name)}`);
  }

  const keyExisted = fs.existsSync(record.keyFile);
  readOrCreateToolKey(record.keyFile);
  if (!keyExisted) changes.push(`made the board tool key file ${record.keyFile}`);

  if (!ops.credentialSet(input.murConfigFile)) {
    if (record.state !== "waiting-for-person") changes.push(`the operator waits for ${OPERATOR_TOOL_KEY_CREDENTIAL} in mur's config`);
    record.state = "waiting-for-person";
    record.why = `credentials.${OPERATOR_TOOL_KEY_CREDENTIAL} is not set in ${input.murConfigFile}`;
    handOver.push({
      kind: "credential",
      code: null,
      subject: OPERATOR_TOOL_KEY_CREDENTIAL,
      why: `the operator capsule reaches the board tool with the key in ${record.keyFile}, which mur gives it as the credential ${OPERATOR_TOOL_KEY_CREDENTIAL}; then run provision again`,
      command: operatorCredentialCommand(record.keyFile),
      runOn: input.host,
    });
    return { record, changes, handOver };
  }

  // What an earlier run left: stopped before starting again, so the port and the name are free.
  if (record.subscriber !== null) {
    await ops.unsubscribe({ projectDir: input.projectDir, name: record.subscriber, io: input.io }).catch(() => undefined);
    record.subscriber = null;
  }
  for (const pid of [record.capsulePid, record.servePid]) if (alive(pid)) await ops.stop(pid!);
  record.capsulePid = null;
  record.servePid = null;
  record.door = null;

  const operatorDir = path.join(input.projectDir, ".nexus", "transit", "operators", record.name);
  const started: number[] = [];
  const failed = async (step: string, words: string) => {
    for (const pid of started.reverse()) await Promise.resolve(ops.stop(pid)).catch(() => undefined);
    record.state = "failed";
    record.why = `${step}: ${words}`;
    record.servePid = null;
    record.capsulePid = null;
    record.door = null;
    changes.push(`the operator did not start: ${step}: ${words}`);
    return { record, changes, handOver };
  };
  // Where the cards' clones live, as `operator init` named it in the operator's instructions.
  let workdir: string | null;
  try {
    workdir = await ops.workRoot({ projectDir: input.realProjectDir, presetFile: input.presetFile ?? path.join(input.projectDir, ".nexus", "transit", "preset.yaml") });
  } catch (err) {
    return failed("the operator's work folder", errorText(err));
  }
  let servePid: number;
  try {
    servePid = await ops.startServe({ projectDir: input.projectDir, port: record.toolPort, presetFile: input.presetFile, keyFile: record.keyFile, logFile: path.join(input.boardDir, SERVE_LOG_FILE) });
  } catch (err) {
    return failed("nexus transit serve", errorText(err));
  }
  started.push(servePid);
  changes.push(`started nexus transit serve on port ${record.toolPort} (pid ${servePid})`);
  let installed: StepResult;
  try {
    installed = await ops.install(operatorDir);
  } catch (err) {
    installed = { ok: false, why: errorText(err) };
  }
  if (!installed.ok) return failed("mur install", installed.why);
  changes.push(`installed the operator's artifacts (mur install in ${operatorDir})`);
  let launched: { pid: number; door: string };
  try {
    launched = await ops.launch({ manifest: path.join(operatorDir, "murmur.yaml"), operatorDir, workdir });
  } catch (err) {
    return failed("the operator capsule", errorText(err));
  }
  started.push(launched.pid);
  changes.push(`launched the operator capsule (pid ${launched.pid})`);
  let subscribed: StepResult;
  try {
    subscribed = await ops.subscribe({ projectDir: input.projectDir, door: launched.door, name: record.name, io: input.io });
  } catch (err) {
    subscribed = { ok: false, why: errorText(err) };
  }
  if (!subscribed.ok) return failed("nexus transit subscribe", subscribed.why);
  changes.push(`subscribed the operator ${record.name} at ${launched.door} for ${OPERATOR_EVENTS} events`);
  record.state = "running";
  record.why = null;
  record.servePid = servePid;
  record.capsulePid = launched.pid;
  record.door = launched.door;
  record.subscriber = record.name;
  return { record, changes, handOver };
}

/** Stops a provisioned operator: unsubscribe, the capsule, then serve. Returns what it did. */
export async function stopOperator(record: OperatorRecord, input: { projectDir: string; io: TransitCliIo }, ops: TargetOperatorIo): Promise<{ record: OperatorRecord; changes: string[] }> {
  const changes: string[] = [];
  const next: OperatorRecord = { ...record };
  if (next.subscriber !== null) {
    const r = await ops.unsubscribe({ projectDir: input.projectDir, name: next.subscriber, io: input.io }).catch((err) => ({ ok: false as const, why: errorText(err) }));
    if (r.ok) changes.push(`unsubscribed the operator ${next.subscriber}`);
    next.subscriber = null;
  }
  if (next.capsulePid !== null && ops.alive(next.capsulePid)) {
    await ops.stop(next.capsulePid);
    changes.push(`stopped the operator capsule (pid ${next.capsulePid})`);
  }
  if (next.servePid !== null && ops.alive(next.servePid)) {
    await ops.stop(next.servePid);
    changes.push(`stopped nexus transit serve (pid ${next.servePid})`);
  }
  if (next.state !== "stopped" || changes.length > 0) {
    next.state = "stopped";
    next.why = null;
    next.capsulePid = null;
    next.servePid = null;
  }
  return { record: next, changes };
}
