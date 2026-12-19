import { shellQuote } from "../host/shell.js";
import { personLifts, withLift } from "../lift.js";
import { addressOf } from "../preset/index.js";
import { isDestructive, type InterventionPlan, type PlannedReverse } from "./plan.js";

// Whether a printed plan goes ahead: the undo-script gate, then --yes, then a
// person at a terminal. The undo-script gate refuses, without a terminal, a
// plan that would run the reverse script of a stage setting
// reverse_unattended: false; a reverse that only removes run claims runs
// nothing and is never gated. Nothing here prints the plan itself.

interface ConfirmIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  interactive: boolean;
  confirm: (question: string) => Promise<boolean>;
}

/** The first reverse in the plan that runs a script on a stage setting `reverse_unattended: false`. */
export function gatedReverse(plan: InterventionPlan): PlannedReverse | undefined {
  return plan.reverses.find((r) => r.kind === "script" && !r.reverseUnattended);
}

/**
 * Why the plan is refused without a terminal, ending with the lift line naming
 * the command a person runs at one; null when no reverse script is gated.
 */
export function reverseGateRefusal(plan: InterventionPlan): string | null {
  const gated = gatedReverse(plan);
  if (gated === undefined) return null;
  const n = plan.card.number;
  const first = `nexus transit ${plan.command}: card ${n}: this runs the reverse script of "${gated.address}", and stage "${gated.stage}" sets reverse_unattended: false, so it runs only with a person at a terminal; nothing was changed. To run it without one, set reverse_unattended: true on "${gated.stage}" in ${plan.presetFile ?? "the preset"}.`;
  const command =
    (plan.command === "mv" || plan.command === "restart") && plan.move !== null
      ? `nexus transit ${shellQuote([plan.command, String(n), addressOf(plan.move.to, plan.move.toTrack)])}`
      : `nexus transit ${shellQuote([plan.command, String(n)])}`;
  return withLift(first, personLifts(command));
}

export async function confirmPlan(io: ConfirmIo, plan: InterventionPlan, opts: { yes: boolean }): Promise<{ go: true } | { go: false; code: 1 }> {
  const n = plan.card.number;
  const refusal = reverseGateRefusal(plan);
  if (refusal !== null && !io.interactive) {
    io.stderr.write(`${refusal}\n`);
    return { go: false, code: 1 };
  }
  if (!isDestructive(plan) && !plan.reverses.some((r) => r.confirmationBeforeReverse)) return { go: true };
  if (opts.yes) return { go: true };
  if (io.interactive) {
    if (await io.confirm("Proceed? [y/N] ")) return { go: true };
    io.stdout.write("nothing was changed\n");
    return { go: false, code: 1 };
  }
  io.stderr.write(
    `nexus transit ${plan.command}: card ${n}: this removes what is listed above; pass --yes to do it without a terminal. Nothing was changed.\n`,
  );
  return { go: false, code: 1 };
}
