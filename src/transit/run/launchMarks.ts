// How a run's launch marks read on screen: the `dispatched` line, `show`'s run
// line and `logs`. Each takes epoch ms or a span in ms and is pure.

/** `HH:MM:SS.mmm UTC` of an epoch-ms instant. */
export function utcMillis(ms: number): string {
  return `${new Date(ms).toISOString().slice(11, 23)} UTC`;
}

/** A launch time in seconds to two decimals: `0.42s`. */
export function formatLaunch(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/** A run's length in whole seconds: `42s`, `4m07s`, `1h04m`. A negative span reads as `0s`. */
export function formatRunDuration(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}
