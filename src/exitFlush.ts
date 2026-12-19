/**
 * Work that must happen however the process ends: a plain `process.exit()`, a signal
 * the terminal turns into one (SIGINT, SIGTERM, SIGHUP), or a quit path's own exit.
 *
 * One `exit` listener runs every registered flush synchronously, in registration
 * order. An `exit` listener cannot wait, so a flush must do its work with sync calls.
 * A flush that throws does not keep the others from running.
 */

const flushes: Array<() => void> = [];
let installed = false;

function runFlushes(): void {
  for (const flush of [...flushes]) {
    try {
      flush();
    } catch {
      // The process is ending: one failed flush must not cost the others theirs.
    }
  }
}

/** Runs `flush` when the process exits. Returns a function that unregisters it; calling that twice is safe. */
export function onProcessExit(flush: () => void): () => void {
  if (!installed) {
    installed = true;
    process.on("exit", runFlushes);
  }
  // A wrapper per registration, so the same function registered twice is removed once per call.
  const entry = () => flush();
  flushes.push(entry);
  return () => {
    const at = flushes.indexOf(entry);
    if (at >= 0) flushes.splice(at, 1);
  };
}
