// One window in the saved-turns race of tests/presentationHistory.test.ts.
//   argv: <workdir> <contextId> <name> <turns>
//   out: "ready", then after any message in: one save after each of its turns, and exit
import { savePresentationHistory } from "../../src/presentationHistory.js";
import type { Message } from "../../src/state.js";

const [workdir, contextId, name, turns] = process.argv.slice(2);
if (!workdir || !contextId || !name || !turns) throw new Error("usage: savedTurnsRaceChild.ts <workdir> <contextId> <name> <turns>");

process.once("message", () => {
  const messages: Message[] = [];
  for (let i = 0; i < Number(turns); i++) {
    const taskId = `${name}-${i}`;
    messages.push(
      { id: `u-${taskId}`, role: "user", text: taskId },
      { id: `a-${taskId}`, role: "agent", taskId, finalState: "completed", items: [{ kind: "text", content: taskId, complete: true }] },
    );
    savePresentationHistory(workdir, contextId, messages);
  }
  process.disconnect();
});
process.send?.("ready");
