// How a driver keeps readiness: the verdicts the engine asks before it claims an
// address, the board records of them, and the lines that say when they change. Every
// driver starts it with the check it ran before opening the board. The daemon checks
// again right after it takes up an edited preset and at least every READINESS_RECHECK_MS.
//
// A mur that cannot run capsule stages at all pauses the daemon: it dispatches nothing
// new, and runs in flight still end and are judged. While paused it checks again when
// the preset file's bytes change and at least every READINESS_RECHECK_MS, and resumes on
// its own once a check is not refused. The pause is said on stdout, and the board records
// each capsule stage as unchecked with the refusal as its reason; the verdicts the engine
// asks for are still the ones from before it.

import type { BoardService } from "../board/index.js";
import type { Preset, PresetIssue } from "../preset/index.js";
import type { TickEngine } from "../run/engine.js";
import { applyPresetCheck, type PresetReloader } from "../run/presetReload.js";
import { boundCapsules } from "./capsules.js";
import { checkReadiness, type AddressReadiness, type ReadinessReport } from "./check.js";
import { presetContentDigest } from "./contentHash.js";
import { addressBlock, holdOf, stageLine } from "./format.js";
import { readinessChanges, readinessInput, readinessSignature } from "./record.js";
import type { ReadinessHold, StageReadinessView } from "./types.js";
import { newestByAddress } from "./unready.js";
import { line } from "../../util.js";

/** How often a daemon checks readiness when nothing else asked it to. */
export const READINESS_RECHECK_MS = 60_000;

type Checked = Extract<ReadinessReport, { kind: "checked" }>;

export interface ReadinessGate {
  /** Takes up the check a driver ran before opening the board: records it and prints what is not ready. */
  start(report: Checked): Promise<void>;
  /** What the engine asks; always answers from the newest verdicts. */
  view(): StageReadinessView;
  /** The daemon's beforeTick: reload, check when due, pause or resume. Rejects only when the check does. */
  beforeTick(): Promise<void>;
  paused(): boolean;
}

export interface ReadinessGateOptions {
  board: BoardService;
  /** The preset in force when the driver started. */
  preset: Preset;
  projectDir: string;
  /** The preset file, as the daemon names it in its output. */
  file: string;
  /** The daemon's reloader; null for tick and run, which never call beforeTick. */
  reloader: PresetReloader | null;
  reloads: { usePreset(preset: Preset, warnings?: readonly PresetIssue[]): boolean | void };
  engine: Pick<TickEngine, "holdDispatching">;
  io: { stdout: NodeJS.WritableStream; stderr: NodeJS.WritableStream };
  host: string;
  daemonId: string;
  /** The command the user ran, for a refusal's words. */
  rerun: string;
  /** Default `checkReadiness(preset, { projectDir, rerun, host })`. */
  check?: (preset: Preset) => Promise<ReadinessReport>;
  /** Epoch ms; default Date.now. */
  now?: () => number;
  /** Default READINESS_RECHECK_MS. */
  recheckMs?: number;
}

const PAUSED = `${"paused".padEnd(10)} the mur check failed; nothing is dispatched until it passes`;
const RESUMED = `${"resumed".padEnd(10)} the mur check passed`;
const NOT_CHECKED = "not checked yet";

function signatureOf(a: AddressReadiness, host: string): string {
  return readinessSignature(readinessInput(a, host));
}

export function createReadinessGate(opts: ReadinessGateOptions): ReadinessGate {
  const { board, projectDir, file, reloader, reloads, engine, io, host, daemonId } = opts;
  const now = opts.now ?? Date.now;
  const recheckMs = opts.recheckMs ?? READINESS_RECHECK_MS;
  const check = opts.check ?? ((p: Preset) => checkReadiness(p, { projectDir, rerun: opts.rerun, host }));

  let preset = opts.preset;
  // The capsule key each address of the preset in force runs, and its label.
  let bound = boundOf(preset);
  // The newest verdict of each address, by address.
  let verdicts = new Map<string, AddressReadiness>();
  let started = false;
  let paused = false;
  let checkedAt = 0;
  // True from a preset's take-up until a check of it is applied: check at once, and record its content.
  let tookUp = false;
  // The refusal last printed while paused, so an identical one is not printed again.
  let printed: string | null = null;

  function boundOf(p: Preset): Map<string, { key: string; label: string }> {
    const out = new Map<string, { key: string; label: string }>();
    for (const capsule of boundCapsules(p, projectDir)) for (const at of capsule.addresses) out.set(at.address, { key: capsule.key, label: capsule.label });
    return out;
  }

  const view: StageReadinessView = {
    holdFor(address: string): ReadinessHold | null {
      const capsule = bound.get(address);
      if (capsule === undefined) return null;
      const verdict = verdicts.get(address);
      if (verdict === undefined || verdict.capsule.key !== capsule.key) {
        return { address, capsule: capsule.label, verdict: "unchecked", host, reason: NOT_CHECKED };
      }
      return holdOf(verdict, host);
    },
  };

  /** Writes the verdicts the board does not hold yet, compared with each address's newest record from any host. */
  async function recordChanges(addresses: readonly AddressReadiness[]): Promise<void> {
    const changes = readinessChanges(newestByAddress(await board.stageReadiness()), { addresses: [...addresses] }, host);
    if (changes.length > 0) await board.recordStageReadiness(changes, daemonId);
  }

  /** Records every capsule stage as unchecked because the mur itself was refused; `verdicts` stays as it is. */
  async function recordRefusal(lines: readonly string[]): Promise<void> {
    const reason = (lines.length > 1 ? lines.slice(1) : lines).join(" ");
    await recordChanges(
      boundCapsules(preset, projectDir).flatMap((capsule) =>
        capsule.addresses.map((at): AddressReadiness => ({ ...at, capsule, verdict: "unchecked", errors: [], warnings: [], reason })),
      ),
    );
  }

  /** Records, prints and takes up a checked result. `first`: print only what is not ready. */
  async function apply(report: Checked, first: boolean): Promise<void> {
    const before = verdicts;
    verdicts = new Map(report.addresses.map((a) => [a.address, a]));
    const recordContent = tookUp || first;
    tookUp = false;

    await recordChanges(report.addresses);
    if (recordContent) {
      const content = presetContentDigest(preset, projectDir);
      const latest = await board.latestPresetContent(host);
      if (latest?.digest !== content.digest) await board.recordPresetContent({ host, digest: content.digest, files: content.files }, daemonId);
    }

    for (const a of report.addresses) {
      const old = before.get(a.address);
      const changed = first ? a.verdict !== "ready" : old === undefined || signatureOf(old, host) !== signatureOf(a, host);
      if (!changed) continue;
      line(io.stdout, stageLine(a, host));
      if (a.verdict === "refused") for (const l of addressBlock(a)) line(io.stderr, l);
    }
  }

  function refuse(lines: readonly string[]): void {
    const text = lines.join("\n");
    if (text === printed) return;
    printed = text;
    for (const l of lines) line(io.stderr, l);
  }

  /** Applies a reload as the daemon always has, taking a loaded preset up when `reloads` accepts it; true when it did. */
  function takeUp(loaded: Parameters<typeof applyPresetCheck>[0]): boolean {
    let accepted = false;
    applyPresetCheck(
      loaded,
      file,
      {
        usePreset(next, warnings) {
          const answer = reloads.usePreset(next, warnings);
          if (answer === false) return false;
          accepted = true;
          preset = next;
          bound = boundOf(next);
          tookUp = true;
          return answer;
        },
      },
      io,
    );
    return accepted;
  }

  /** Reads the preset file and takes up an edited preset; true when one was taken up. */
  async function reload(): Promise<boolean> {
    if (reloader === null) return false;
    const reloaded = await reloader.check();
    if (reloaded.kind === "unchanged") return false;
    return takeUp(reloaded);
  }

  async function runCheck(): Promise<void> {
    checkedAt = now();
    const result = await check(preset);
    if (result.kind === "mur-refused") {
      if (!paused) {
        printed = null;
        paused = true;
        refuse(result.lines);
        engine.holdDispatching(true);
        line(io.stdout, PAUSED);
      } else {
        refuse(result.lines);
      }
      await recordRefusal(result.lines);
      return;
    }
    if (paused) {
      paused = false;
      printed = null;
      engine.holdDispatching(false);
      line(io.stdout, RESUMED);
    }
    await apply(result, false);
  }

  return {
    view: () => view,
    paused: () => paused,
    async start(report) {
      if (started) throw new Error("the readiness gate was started twice");
      started = true;
      checkedAt = now();
      await apply(report, true);
    },
    async beforeTick() {
      if (paused) {
        const digestBefore = reloader?.examined() ?? null;
        await reload();
        const edited = reloader !== null && reloader.examined() !== digestBefore;
        if (!edited && !tookUp && now() - checkedAt < recheckMs) return;
        await runCheck();
        return;
      }
      await reload();
      if (!tookUp && now() - checkedAt < recheckMs) return;
      await runCheck();
    },
  };
}
