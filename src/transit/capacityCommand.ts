import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { type BoardService, type RunProfile } from "./board/index.js";
import { limitsReachedJson, limitsReachedLines } from "./capacityLimits.js";
import { suggestionLines } from "./capacitySuggestions.js";
import { CAPACITY_WAITING_HEADER, capacityWaitingLine } from "./statusView.js";
import { refuse, writeJson } from "./json.js";
import { TRANSIT_USAGE } from "./usage.js";
import { UsageError, hostProbeFor, machineRunningFor, openExistingBoard, writeUsageError, type TransitCliIo } from "./command.js";
import { PresetLoadError, formatIssue, loadPreset, type Executor, type Preset, type RosterExecutor, type Stage } from "./preset/index.js";
import { defaultPresetLibrary, limitSource } from "./presetPackage/index.js";
import {
  HOST_FACTS_ENV,
  PROFILE_MIN_RUNS,
  PROFILE_PERCENTILE,
  PROFILE_WINDOW,
  capsOf,
  capsuleKeyOf,
  expectedDemand,
  formatGB,
  formatMB,
  formatSize,
  hostMostMemoryBytes,
  learnedLimitsFile,
  percentile,
  readLearnedLimits,
  probeMeasurement,
  stillToGrow,
  type HostFacts,
  type HostLimits,
  type RunningDemand,
} from "./resources/index.js";
import { shownPath } from "./readiness/index.js";
import { boardRunning, capacityWaits, formatAge, reservationFor } from "./run/index.js";
import { errorMessage, line } from "../util.js";

/** The project directory of a lease file at `<project>/.nexus/transit/board/leases.sqlite`; the file itself otherwise. */
function projectOfLeaseFile(leaseFile: string): string {
  const dir = path.dirname(leaseFile);
  if (path.basename(dir) === "board" && path.basename(path.dirname(dir)) === "transit" && path.basename(path.dirname(path.dirname(dir))) === ".nexus") {
    return path.dirname(path.dirname(path.dirname(dir)));
  }
  return leaseFile;
}

function realpathOr(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

/** Each stage address with work, the executor it would run now. */
function addresses(preset: Preset): { stage: Stage; address: string; executor: Executor }[] {
  const out: { stage: Stage; address: string; executor: Executor }[] = [];
  for (const stage of preset.stages) {
    if (stage.work.kind === "single") out.push({ stage, address: stage.name, executor: stage.work.executor });
    else if (stage.work.kind === "tracks") {
      for (const track of stage.work.tracks) out.push({ stage, address: `${stage.name}.${track.name}`, executor: track.executor });
    }
  }
  return out;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1000)} s`;
}

/** What a whole Murmur scope holds besides the run's own process tree. */
const HELPERS = "the supervisor's helper processes";

/** `; ` and what the measured runs' figures do not count: their processes outside their own Murmur scopes. Empty when no run left any out. */
function leftOutText(measured: readonly RunProfile[]): string {
  const runs = measured.filter((p) => p.leftOutProcesses !== null);
  if (runs.length === 0) return "";
  const most = Math.max(...runs.map((p) => p.leftOutProcesses!));
  const bytes = runs.map((p) => p.leftOutBytes).filter((b) => b !== null);
  const who = most === 1 ? "mur's own launching process" : `up to ${most} processes of the run, mur's own launching one among them,`;
  const held = bytes.length === 0 ? "" : `, up to ${formatMB(Math.max(...bytes))}`;
  return `; ${who} not counted in ${runs.length} run${runs.length === 1 ? "" : "s"} (outside the scope${held})`;
}

/** A stage address with the newest rows its present capsule recorded there; `capsule` is null for a script. */
interface AddressProfiles {
  stage: Stage;
  address: string;
  capsule: { executor: RosterExecutor; key: string; profiles: RunProfile[] } | null;
}

async function addressProfiles(board: BoardService, preset: Preset): Promise<AddressProfiles[]> {
  const out: AddressProfiles[] = [];
  for (const { stage, address, executor } of addresses(preset)) {
    if (executor.type === "script") {
      out.push({ stage, address, capsule: null });
      continue;
    }
    const key = capsuleKeyOf(executor.roster);
    const profiles = await board.listRunProfiles({ address, capsuleKey: key, limit: PROFILE_WINDOW });
    out.push({ stage, address, capsule: { executor, key, profiles } });
  }
  return out;
}

function profileLines(stages: readonly AddressProfiles[]): string[] {
  const lines: string[] = [];
  for (const { stage, address, capsule } of stages) {
    if (capsule === null) {
      lines.push(`  ${address}  a script: it holds no capsule, and memory, CPU and spacing never hold it`);
      continue;
    }
    const { executor, key: capsuleKey, profiles } = capsule;
    let capsules = 1;
    try {
      capsules = reservationFor(executor);
    } catch {
      // The tick claims with 1 and stalls the card on the unreadable roster.
    }
    const caps = capsOf(executor.roster, capsules);
    const demand = expectedDemand({
      caps,
      profiles,
      spacingSetting: stage.startSpacingSecs,
      memorySetting: stage.expectedMemoryBytes,
      key: { address, capsuleKey },
    });
    const spacing =
      demand.spacingMs === null
        ? "no spacing"
        : `spacing ${seconds(demand.spacingMs)} (${demand.spacingSource === "setting" ? "start_spacing_secs" : `learned from ${demand.spacingRuns} runs`})`;
    const measuredProfiles = profiles.filter((p) => p.unmeasured === null);
    const whole = measuredProfiles.filter((p) => p.wholeScope === true).length;
    if (demand.source === "measured") {
      const ramps = profiles.filter((p) => p.unmeasured === null && p.rampMs !== null).map((p) => p.rampMs!);
      const ramp = ramps.length === 0 ? "ramp unknown" : `ramp ${seconds(percentile(ramps, PROFILE_PERCENTILE)!)}`;
      const counted =
        whole === 0
          ? ""
          : whole === measuredProfiles.length
            ? `, each counted as its whole Murmur scope with ${HELPERS}`
            : `, ${whole} counted as their whole Murmur scope with ${HELPERS}`;
      lines.push(
        `  ${address}  measured from ${demand.measuredRuns} runs${counted}: peak ${formatGB(demand.memoryBytes)}, ${demand.cores.toFixed(1)} cores, ${ramp}, ${spacing}${leftOutText(measuredProfiles)}`,
      );
      continue;
    }
    const from = demand.source === "setting" ? "expected_memory" : "caps";
    let text = `  ${address}  ${from} (${demand.measuredRuns} of ${PROFILE_MIN_RUNS} runs measured): ${formatSize(demand.memoryBytes)}, ${demand.cores.toFixed(1)} cores`;
    if (whole > 0) {
      text += whole === 1 ? `; 1 measured run counted as its whole Murmur scope with ${HELPERS}` : `; ${whole} measured runs counted as their whole Murmur scope with ${HELPERS}`;
    }
    text += leftOutText(measuredProfiles);
    const lastUnmeasured = profiles.find((p) => p.unmeasured !== null);
    if (lastUnmeasured !== undefined) text += `; last unmeasured: ${lastUnmeasured.unmeasured}`;
    if (demand.note !== undefined) text += `; ${demand.note}`;
    if (demand.spacingMs !== null) text += `; ${spacing}`;
    lines.push(text);
  }
  return lines.length === 0 ? ["  (no stage runs a capsule)"] : lines;
}

async function runningLines(board: BoardService, running: readonly RunningDemand[], now: number): Promise<string[]> {
  if (running.length === 0) return ["  (none)"];
  const own = realpathOr(board.paths.leaseFile);
  const lines: string[] = [];
  for (const r of running) {
    const mine = r.leaseFile === null || realpathOr(r.leaseFile) === own;
    let who = `${projectOfLeaseFile(r.leaseFile ?? "")} ${r.track}`;
    if (mine) {
      const card = await board.findCard({ cardId: r.cardId });
      who = card === null ? `${r.cardId} (${r.track})` : `#${card.number} ${JSON.stringify(card.title)} (${r.track})`;
    }
    const holds = r.memoryCurrentBytes === null ? "unknown" : formatGB(r.memoryCurrentBytes);
    const still = formatGB(stillToGrow([r]));
    lines.push(`  ${who}  holds ${holds}, may still use ${still}, ${r.coresExpected.toFixed(1)} cores, running ${formatAge(now - r.acquiredAt)}`);
  }
  const held = running.reduce((sum, r) => sum + (r.memoryCurrentBytes ?? 0), 0);
  const cores = running.reduce((sum, r) => sum + r.coresExpected, 0);
  lines.push(`  total  ${running.length} run${running.length === 1 ? "" : "s"} hold ${formatGB(held)} measured, may still use ${formatGB(stillToGrow(running))}, ${cores.toFixed(1)} cores expected`);
  return lines;
}

/**
 * The `learned limits` section: the memory limits the board learned
 * (`.nexus/transit/learned-limits.json`), one line per address and capsule, the preset's
 * addresses first and in its order, then any other, sorted.
 */
export function learnedLimitLines(input: { projectDir: string; preset: Preset; facts: HostFacts | null; limits: HostLimits }): string[] {
  const transitDir = path.join(input.projectDir, ".nexus", "transit");
  const lines = [`  from ${shownPath(learnedLimitsFile(transitDir), input.projectDir)}; delete it, or an entry, or --set the parameter, to undo`];
  const read = readLearnedLimits(transitDir);
  if (!read.ok) return [...lines, `  not read: ${read.why}`];
  const order = addresses(input.preset).map((a) => a.address);
  const learned = Object.keys(read.limits.memory);
  const sorted = [...order.filter((a) => learned.includes(a)), ...learned.filter((a) => !order.includes(a)).sort()];
  const most = input.facts === null ? null : hostMostMemoryBytes(input.facts, input.limits);
  for (const address of sorted) {
    const capsules = read.limits.memory[address];
    for (const capsule of Object.keys(capsules).sort()) {
      const { limitBytes, reachedBytes } = capsules[capsule];
      let text = `  ${address}  ${capsule}  learned: ${formatSize(limitBytes)} after a run reached ${formatSize(reachedBytes)}`;
      if (most !== null && limitBytes > most) text += `; this host gives at most ${formatSize(most)}, so runs here start at ${formatSize(most)}`;
      lines.push(text);
    }
  }
  return lines.length === 1 ? [...lines, "  (none)"] : lines;
}

/**
 * `nexus transit capacity`: 0 printed, 1 no board or preset, 2 usage. `--json` prints what each
 * stage's runs reached of their limits and nothing else, so it reads no host facts and no machine file.
 */
export async function runCapacityCommand(args: readonly string[], io: TransitCliIo): Promise<number> {
  let values: { project?: string; preset?: string; json?: boolean; help?: boolean };
  try {
    const parsed = parseArgs({
      args: [...args],
      strict: true,
      allowPositionals: true,
      options: { project: { type: "string" }, preset: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    values = parsed.values;
    if (values.help) {
      io.stdout.write(TRANSIT_USAGE);
      return 0;
    }
    if (parsed.positionals.length > 0) throw new UsageError(`nexus transit capacity: takes no arguments, got "${parsed.positionals[0]}"`);
  } catch (err) {
    return writeUsageError(io, err instanceof UsageError ? err.message : `nexus transit capacity: ${errorMessage(err)}`);
  }

  const json = values.json === true;
  const projectDir = path.resolve(io.cwd, values.project ?? ".");
  const presetFile = values.preset === undefined ? path.join(projectDir, ".nexus", "transit", "preset.yaml") : path.resolve(io.cwd, values.preset);
  const board = await openExistingBoard(io, projectDir, "capacity", { json });
  if (board === null) return 1;
  try {
    if (!fs.existsSync(presetFile)) {
      line(io.stderr, `nexus transit capacity: no preset at ${presetFile}; write one there, or name another file with --preset`);
      return 1;
    }
    let preset: Preset;
    try {
      const loaded = await loadPreset(presetFile);
      for (const warning of loaded.warnings) line(io.stderr, `warning: ${formatIssue(warning)}`);
      preset = loaded.preset;
    } catch (err) {
      if (!(err instanceof PresetLoadError)) throw err;
      for (const issue of err.issues) line(io.stderr, formatIssue(issue));
      line(io.stderr, `nexus transit capacity: the preset ${presetFile} did not load`);
      return 1;
    }

    const stages = await addressProfiles(board, preset);
    const capsuleStages = stages.flatMap(({ address, capsule }) => (capsule === null ? [] : [{ address, roster: capsule.executor.roster, profiles: capsule.profiles }]));
    if (json) {
      writeJson(io.stdout, limitsReachedJson(capsuleStages));
      return 0;
    }

    const now = (io.now ?? Date.now)();
    const probe = hostProbeFor(io);
    const out: string[] = ["host"];
    const limits = preset.capacity;
    let vcpus: number | null = null;
    let hostFacts: HostFacts | null = null;
    if (probe === null) {
      out.push("  host rules are off for this command");
    } else {
      const facts = probe.read();
      hostFacts = facts;
      vcpus = facts.vcpus;
      if (facts.source !== "measured") out.push(`  host facts from ${HOST_FACTS_ENV} ${facts.source.file}, not measured`);
      const reserve = `reserve ${limits.memoryReserveText} (capacity.memory_reserve)`;
      out.push(
        facts.memAvailableBytes === null
          ? `  memory  not checked: ${facts.memoryUnknown ?? "available memory is unknown"}; ${formatGB(facts.memTotalBytes)} total; ${reserve}`
          : `  memory  ${formatGB(facts.memAvailableBytes)} available of ${formatGB(facts.memTotalBytes)}; ${reserve}`,
      );
      out.push(`  cpu  ${facts.vcpus} vCPUs × ${limits.cpuFactor} = ${(facts.vcpus * limits.cpuFactor).toFixed(1)} cores (capacity.cpu_factor)`);
    }
    const measurement = probeMeasurement();
    out.push(
      measurement.available
        ? "  measurement  runs are measured from their cgroup; a run in its own Murmur scope is counted whole, the supervisor's helper processes included; mur's own launching process is not counted when it runs outside that scope"
        : `  measurement  unavailable: ${measurement.reason}; expected peaks are each capsule's caps`,
    );
    out.push("  a driver's --max-capsules number is its own and is not shown here");

    const machineRunning = machineRunningFor(io, now);
    const running = machineRunning ?? boardRunning(await board.liveLeases());
    out.push("", "running", ...(await runningLines(board, running, now)));
    out.push("", "profiles", ...profileLines(stages));
    out.push("", "limits reached", ...limitsReachedLines(capsuleStages));
    out.push(
      "",
      "suggested limits",
      ...suggestionLines({
        projectDir,
        addresses: capsuleStages,
        vcpus,
        limits: limitSource(path.join(projectDir, ".nexus", "transit"), { library: io.presetLibrary ?? defaultPresetLibrary() }),
      }),
    );
    out.push("", "learned limits", ...learnedLimitLines({ projectDir, preset, facts: hostFacts, limits }));
    const waiting = (await capacityWaits({ board, preset, host: probe, running: machineRunning })).map(capacityWaitingLine);
    out.push("", CAPACITY_WAITING_HEADER, ...(waiting.length === 0 ? ["  (none)"] : waiting.map((w) => `  ${w}`)));
    io.stdout.write(out.map((l) => `${l}\n`).join(""));
    return 0;
  } catch (err) {
    refuse(io, "failed", `nexus transit capacity: ${errorMessage(err)}`);
    return 1;
  } finally {
    await board.close();
  }
}

