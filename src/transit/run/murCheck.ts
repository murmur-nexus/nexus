// Whether the mur a driver would run can run the preset's capsule stages at all, asked
// before the driver opens the board, again each time the daemon takes up an edited
// preset, and at least once a minute. It checks only what every capsule stage needs,
// so only it refuses the start or pauses a daemon:
//
// 1. Commands: the SDK's check of the `commands` map in that mur's `mur version --json`,
//    for every command Transit runs through the SDK for these stages, at the schema the
//    SDK reads. Nexus compares no versions.
// 2. `mur doctor --json` at schema 1, which nexus runs itself (readiness/), because the
//    SDK has no doctor command. Whether each capsule is ready is doctor's verdict, per
//    capsule, in readiness/check.ts.

import { execFile } from "node:child_process";

import { checkMurCommands, MurBinaryNotFoundError, MurCommandNotServedError, type MurCommand } from "murmur-sdk-ts";

import { murCannotListLines } from "../../murCannotList.js";
import type { Executor, Preset, PresetSpot, RosterExecutor } from "../preset/index.js";
import { DOCTOR_JSON_KEY, DOCTOR_JSON_SCHEMA } from "../readiness/doctorJson.js";

/** One command Transit runs through the SDK for the preset's capsule stages: why, and for which stage or `Stage.track` addresses. */
export interface TransitMurNeed {
  command: MurCommand;
  why: string;
  addresses: string[];
}

export type MurCheck =
  /**
   * `mur`: the path of the mur checked, and `murVersion` its report's `mur_version`; both
   * null when the preset has no capsule stage. `lines`: lines to print on stderr.
   */
  | { ok: true; mur: string | null; murVersion: string | null; lines: string[] }
  /** `lines`: the whole refusal, to print as is. */
  | { ok: false; kind: "commands" | "doctor-json"; lines: string[] };

export interface MurCheckDeps {
  /** The SDK's command check; returns the mur's path. Default `(c) => checkMurCommands(c)`. */
  checkCommands?: (commands: readonly MurCommand[]) => string;
  /** The parsed `mur version --json` report of `mur`. Default: run it, 5 s at most, never cached. */
  versionReport?: (mur: string) => unknown;
}

/** The first line of a start refusal; `<command>` is tick, run or daemon. */
export const MUR_REFUSAL_HEADLINE = "nexus transit <command>: the mur it would run cannot run this preset's capsule stages; nothing was dispatched";
/** The first line of `nexus transit doctor`'s refusal of the mur itself. */
export const DOCTOR_REFUSAL_HEADLINE = "nexus transit doctor: the mur it would run cannot check this preset's capsules";

/** How long `mur version --json` may take when it is read for `doctor --json`. */
const VERSION_TIMEOUT_MS = 5_000;
/** Where nexus's users get a mur. */
const MUR_RELEASES = "https://github.com/murmur-nexus/murmur/releases";

type Kind = "manifest" | "installed" | "roster";

// In table order: the order needs are listed and checked in.
const NEEDS: readonly { command: MurCommand; why: string; kinds: readonly Kind[] }[] = [
  { command: "mur run --json", why: "to launch a capsule", kinds: ["manifest", "installed"] },
  { command: "mur run --roster --json", why: "to launch a team", kinds: ["roster"] },
  { command: "mur ps --json", why: "to find a launched capsule and to stop one", kinds: ["manifest", "installed", "roster"] },
  { command: "mur token", why: "to reach a launched capsule's door", kinds: ["manifest", "installed", "roster"] },
  // Needed whatever require_report says: a concluded report decides whenever there is one.
  { command: "mur run --explain-scope --json", why: "to find each run's task report", kinds: ["manifest", "installed", "roster"] },
];

interface CapsuleSpot extends PresetSpot {
  address: string;
  executor: RosterExecutor;
}

/** Every stage and track that runs a capsule or a team, in preset order. */
function capsuleSpots(preset: Preset): CapsuleSpot[] {
  const out: CapsuleSpot[] = [];
  const add = (spot: PresetSpot, address: string, executor: Executor) => {
    if (executor.type === "roster") out.push({ ...spot, address, executor });
  };
  for (const stage of preset.stages) {
    const work = stage.work;
    if (work.kind === "single") add({ stage, track: null }, stage.name, work.executor);
    else if (work.kind === "tracks") for (const track of work.tracks) add({ stage, track }, track.address, track.executor);
  }
  return out;
}

/** The commands the preset's capsule executors need, in table order, each with the stages or tracks that need it. Script and empty stages need none. */
export function transitMurCommands(preset: Preset): TransitMurNeed[] {
  const spots = capsuleSpots(preset);
  const needs: TransitMurNeed[] = [];
  for (const need of NEEDS) {
    const addresses = spots.filter((s) => need.kinds.includes(s.executor.roster.kind)).map((s) => s.address);
    const unique = [...new Set(addresses)];
    if (unique.length > 0) needs.push({ command: need.command, why: need.why, addresses: unique });
  }
  return needs;
}

/** `tick`, `run` or `daemon` from `nexus transit <command> …`. */
function commandWord(rerun: string): string {
  return /^nexus transit (\S+)/.exec(rerun)?.[1] ?? rerun;
}

function quotedList(addresses: readonly string[]): string {
  return addresses.map((a) => JSON.stringify(a)).join(", ");
}

/** The refusal's first line for the command in `rerun`. */
function headline(rerun: string): string {
  const word = commandWord(rerun);
  return word === "doctor" ? DOCTOR_REFUSAL_HEADLINE : MUR_REFUSAL_HEADLINE.replace("<command>", word);
}

/** The refusal for a mur the SDK will not run these commands with. */
function commandRefusal(err: MurBinaryNotFoundError | MurCommandNotServedError, needs: readonly TransitMurNeed[], rerun: string): string[] {
  const said = murCannotListLines(err, rerun) ?? [err.message];
  const lines = [headline(rerun), said[0]];
  if (err instanceof MurCommandNotServedError) {
    const need = needs.find((n) => n.command === err.command);
    if (need !== undefined) {
      const stages = need.addresses.length === 1 ? "stage" : "stages";
      lines.push(`Transit runs \`${need.command}\` ${need.why}, for ${stages} ${quotedList(need.addresses)}.`);
    }
  }
  lines.push(...said.slice(1));
  if (err instanceof MurCommandNotServedError && err.reason === "other-schema" && err.served !== undefined && err.served > err.needed) {
    lines.push(`Or use a nexus built on a murmur-sdk-ts that reads schema ${err.served}.`);
  }
  return lines;
}

/** `<mur> version --json`, parsed; undefined when it fails or prints no JSON. */
function readVersionReport(mur: string): Promise<unknown> {
  return new Promise((resolve) => {
    execFile(mur, ["version", "--json"], { encoding: "utf8", timeout: VERSION_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
      if (err !== null) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(undefined);
      }
    });
  });
}

function record(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Whether `report` serves `mur doctor --json` at the schema nexus reads, and the report's `mur_version`. */
function doctorJsonServed(mur: string, report: unknown, rerun: string): { ok: true; murVersion: string | null } | { ok: false; lines: string[] } {
  const doc = record(report);
  const version = typeof doc?.mur_version === "string" ? doc.mur_version : null;
  const who = `${mur} (${version === null ? "no mur_version" : `mur_version ${JSON.stringify(version)}`})`;
  const commands = record(doc?.commands);
  const schema = commands?.[DOCTOR_JSON_KEY];
  if (schema === DOCTOR_JSON_SCHEMA) return { ok: true, murVersion: version };
  const middle =
    typeof schema === "number"
      ? `${who} serves \`mur doctor --json\` at schema ${schema}, and this nexus reads schema ${DOCTOR_JSON_SCHEMA}.`
      : `${who} does not serve \`mur doctor --json\`: the \`commands\` map of its \`mur version --json\` has no ${JSON.stringify(DOCTOR_JSON_KEY)}. ` +
        `Nexus reads \`mur doctor --json\` at schema ${DOCTOR_JSON_SCHEMA} to check each capsule this preset binds.`;
  return {
    ok: false,
    lines: [headline(rerun), middle, `Install a mur that serves it from ${MUR_RELEASES} and put it first on $PATH.`],
  };
}

/**
 * Whether the mur a driver would run can run `preset`'s capsule stages at all: the
 * commands they need, then `mur doctor --json` at schema 1. `rerun` is the command
 * the user ran (`nexus transit daemon --project …`), for the refusal's words. A preset
 * with no capsule stage resolves and runs no mur. Rejects only on an error that is
 * not a mur refusal.
 */
export async function checkPresetMur(preset: Preset, opts: { rerun: string; deps?: MurCheckDeps }): Promise<MurCheck> {
  const needs = transitMurCommands(preset);
  if (needs.length === 0) return { ok: true, mur: null, murVersion: null, lines: [] };

  const checkCommands = opts.deps?.checkCommands ?? ((c: readonly MurCommand[]) => checkMurCommands(c));
  let mur: string;
  try {
    mur = checkCommands(needs.map((n) => n.command));
  } catch (err) {
    if (err instanceof MurBinaryNotFoundError || err instanceof MurCommandNotServedError) {
      return { ok: false, kind: "commands", lines: commandRefusal(err, needs, opts.rerun) };
    }
    throw err;
  }

  const report = await (opts.deps?.versionReport ?? readVersionReport)(mur);
  const served = doctorJsonServed(mur, report, opts.rerun);
  if (!served.ok) return { ok: false, kind: "doctor-json", lines: served.lines };
  return { ok: true, mur, murVersion: served.murVersion, lines: [] };
}
