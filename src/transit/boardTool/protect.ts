// A board tool grant's `protect:` stages (ADR 0019): a move made under the
// grant may not take a card into a protected stage, nor forward out of or past
// one. Backward moves and moves within the stages before one are untouched. A
// new card may enter the first stage even when it is protected — it has passed
// nothing — and leaving it forward stays refused. The commands that move a card
// (mv, restart, add, an event confirming a wait) call this only when their caller
// set `protectedStages`; a person's commands never do.

interface ProtectRefusal {
  code: "protected-stage" | "bad-grant";
  line: string;
}

const WHY = "is a protected stage in this capsule's grant";

/** The first `protect` entry that is not one of `stages`, as a `bad-grant` refusal; null when all are stages. */
export function badProtectEntry(stages: readonly string[], protect: readonly string[]): ProtectRefusal | null {
  const bad = protect.find((p) => !stages.includes(p));
  if (bad === undefined) return null;
  return {
    code: "bad-grant",
    line: `the capsule's grant protects ${JSON.stringify(bad)}, which is not a stage of this board's preset; its stages are ${stages.join(", ")}`,
  };
}

/**
 * Whether a move under a grant protecting `protect` is refused. `stages` are the
 * preset's stage names in order; `from` is the card's stage, null for a new card
 * (which enters at the first stage); `to` is the stage it would reach, or null
 * when it would complete in `from` (a confirmed wait in the last stage), which
 * leaves `from` forward. Refused when `to` is protected, or when the move goes
 * forward and some protected stage lies between `from` (included) and `to` (excluded).
 * A new card may enter the first stage even when it is protected — it has passed
 * nothing — and leaving it forward stays refused. A bad grant is refused first.
 * `card` labels the line: `card <n>`, else `a new card` or `the card`. Pure.
 */
export function protectedMoveRefusal(
  stages: readonly string[],
  from: string | null,
  to: string | null,
  protect: readonly string[],
  opts: { card?: number } = {},
): ProtectRefusal | null {
  if (protect.length === 0) return null;
  const bad = badProtectEntry(stages, protect);
  if (bad !== null) return bad;
  const who = opts.card !== undefined ? `card ${opts.card}` : from === null ? "a new card" : "the card";
  if (to === null) {
    if (from !== null && protect.includes(from)) return { code: "protected-stage", line: `${who} cannot leave ${from} forward: ${from} ${WHY}` };
    return null;
  }
  const newCardAtFirstStage = from === null && to === stages[0];
  if (protect.includes(to) && !newCardAtFirstStage) return { code: "protected-stage", line: `${who} cannot enter ${to}: ${to} ${WHY}` };
  // A stage the preset does not have sits before every stage, so any protected one before `to` is passed.
  const c = from === null ? 0 : stages.indexOf(from);
  const t = stages.indexOf(to);
  if (t <= c) return null;
  for (let p = Math.max(c, 0); p < t; p++) {
    const stage = stages[p];
    if (!protect.includes(stage)) continue;
    if (p === c && from !== null) return { code: "protected-stage", line: `${who} cannot leave ${stage} forward: ${stage} ${WHY}` };
    return { code: "protected-stage", line: `${who} cannot pass ${stage} on its way to ${to}: ${stage} ${WHY}` };
  }
  return null;
}
