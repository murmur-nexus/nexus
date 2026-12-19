// Pure verdict logic and the result-line format for the doltlite lost-write matrix. Imports no binding.

/** A pinned scenario with fewer acknowledged writes than this proves nothing. */
export const FLOOR_ACKED = 100;

/** Peer patterns that run a version-control call; the control must lose under each. */
export const VC_PATTERNS = Object.freeze(["add", "commit", "gc"]);

/**
 * @typedef {"content" | "add" | "commit" | "gc"} Pattern
 * @typedef {"threads" | "procs"} Shape
 * @typedef {"pinned" | "control"} Build
 * @typedef {{
 *   build: Build, moduleName: string, version: string, shape: Shape, pattern: Pattern,
 *   configuredSecs: number, secs: number, shortRun: boolean,
 *   acked: number, final: number, regressions: number,
 *   firstRegression: { got: number, after: number } | null,
 *   writerErrors: number, firstWriterError: string | null,
 *   peerOk: number, peerErrors: number, firstPeerError: string | null,
 * }} LostWriteResult
 * @typedef {"lost" | "phantom" | "inconclusive" | "clean"} Kind
 * @typedef {{ ok: boolean, kind: Kind, message: string }} Judgement
 */

/**
 * @param {Pick<LostWriteResult, "pattern" | "shape" | "acked" | "final" | "regressions" | "peerOk">} result
 * @returns {Kind}
 */
function kindOf(result) {
  if (result.regressions > 0 || result.final < result.acked) return "lost";
  if (result.final > result.acked) return "phantom";
  if (result.acked < FLOOR_ACKED) return "inconclusive";
  if (VC_PATTERNS.includes(result.pattern) && result.peerOk < 1) return "inconclusive";
  return "clean";
}

/**
 * Judges one scenario. Pinned, and the control's content-only scenario, must be clean; the
 * control's version-control scenarios must lose, or the matching pinned result proves nothing.
 * @param {Pick<LostWriteResult, "pattern" | "shape" | "acked" | "final" | "regressions" | "peerOk">} result
 * @param {Build} build
 * @returns {Judgement}
 */
export function judgeLostWrite(result, build) {
  const kind = kindOf(result);
  const where = `${result.pattern}/${result.shape}`;
  const numbers = `acked=${result.acked} final=${result.final} regressions=${result.regressions} peer_ok=${result.peerOk}`;
  if (build === "control" && VC_PATTERNS.includes(result.pattern)) {
    return kind === "lost"
      ? { ok: true, kind, message: `control ${where} lost writes as expected (${numbers})` }
      : {
          ok: false, kind,
          message: `positive control did not go red: the pinned ${where} result proves nothing (control was ${kind}: ${numbers})`,
        };
  }
  if (kind === "clean") return { ok: true, kind, message: `${build} ${where} kept every acknowledged write (${numbers})` };
  const why = {
    lost: "lost acknowledged writes",
    phantom: "holds more writes than were acknowledged",
    inconclusive: result.acked < FLOOR_ACKED
      ? `made fewer than ${FLOOR_ACKED} acknowledged writes`
      : "peer never completed a version-control operation",
  }[kind];
  const label = build === "control" ? "negative control (harness invents losses?)" : build;
  return { ok: false, kind, message: `${label} ${where} ${why} (${numbers})` };
}

/**
 * One line per scenario, modelled on the 2026-09-24 spike's.
 * @param {LostWriteResult} result
 * @param {Judgement} judgement
 * @returns {string}
 */
export function formatResultLine(result, judgement) {
  let line =
    `lostwrite build=${result.build} version=${result.version} shape=${result.shape} pattern=${result.pattern} ` +
    `secs=${result.secs} acked=${result.acked} final=${result.final} regressions=${result.regressions} ` +
    `writer_err=${result.writerErrors} peer_ok=${result.peerOk} peer_err=${result.peerErrors} => ${judgement.kind.toUpperCase()}`;
  if (result.firstRegression) line += ` (first: got ${result.firstRegression.got} after ${result.firstRegression.after})`;
  line += judgement.ok ? " [ok]" : " [NOT OK]";
  if (result.firstWriterError) line += ` writer_first_err=${JSON.stringify(result.firstWriterError)}`;
  if (result.firstPeerError) line += ` peer_first_err=${JSON.stringify(result.firstPeerError)}`;
  if (result.shortRun) line += " short-run";
  return line;
}

/**
 * The run's closing diagnostic.
 * @param {Array<{ result: LostWriteResult, judgement: Judgement }>} entries
 * @param {number} secs the configured DOLTLITE_CONTRACT_SECS
 * @returns {string}
 */
export function formatSummary(entries, secs) {
  const pinned = entries.filter((e) => e.result.build === "pinned");
  const controlVc = entries.filter((e) => e.result.build === "control" && VC_PATTERNS.includes(e.result.pattern));
  const clean = pinned.filter((e) => e.judgement.kind === "clean").length;
  const red = controlVc.filter((e) => e.judgement.kind === "lost").length;
  let line = `summary pinned_clean=${clean}/${pinned.length} control_vc_red=${red}/${controlVc.length} secs=${secs}`;
  if (secs < 60) line += " not a verdict run";
  return line;
}
