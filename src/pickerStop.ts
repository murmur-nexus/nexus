import type { TUI } from "./tui/index.js";
import { stopCapsuleByMethod } from "./capsuleRegistry.js";
import { cannotListMessage, murCannotListLines } from "./murCannotList.js";
import { listResumableSessions } from "./sessionCatalog.js";
import type { ResumableSession } from "./sessionCatalog.js";

/**
 * The picker's `x` on a row: stops the capsule still serving it, if any, and lists
 * the project's sessions again.
 *
 * The list is rebuilt by asking mur rather than edited in place, so what comes back is
 * what the next window would see: the note gone, the row still there, and the
 * conversation still resumable by launching. A `mur` that can no longer list leaves
 * the way Esc does, saying why once the screen is gone; any other failure rejects, and
 * the picker keeps the row.
 *
 * `notice` is the stop's one line, for the picker to draw itself, when a capsule was
 * stopped; nothing is written to the terminal under the picker, whose redraw would
 * erase it.
 */
export async function stopAndRelist(
  workdir: string,
  session: ResumableSession,
  tui: Pick<TUI, "stop">,
): Promise<{ sessions: ResumableSession[]; notice?: string }> {
  let notice: string | undefined;
  if (session.running) {
    notice = (await stopCapsuleByMethod(session.running)).line;
  }
  try {
    const sessions = await listResumableSessions(workdir);
    return notice === undefined ? { sessions } : { sessions, notice };
  } catch (err) {
    const lines = murCannotListLines(err, "nexus --resume");
    if (lines === undefined) throw err;
    tui.stop();
    process.stderr.write(cannotListMessage("nexus --resume", lines) + "\n");
    return process.exit(1);
  }
}
