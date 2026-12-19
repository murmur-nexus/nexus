// The one home of nexus's commit-attribution policy: commits an agent makes in a
// capsule nexus launched end with nexus's co-author line.
//
// The policy travels as standing context, in the instructions.md the manifest
// names as `inference.system_prompt_file`, and never in the person's message.
// Text added to a task arrives inside the runtime's untrusted-content fence as
// the person's own words, so the model answers it as something they asked.
// The wizard writes the section into a new instructions.md, and a local launch
// splices it into an existing one that lacks it (App.reconcileManifest).
//
// When the capsule runtime can inject reminders, NEXUS_CO_AUTHOR_LINE moves into
// that manifest entry, and buildCommitAttributionSection, reconcileCommitAttribution
// and the launch's reconcile step are deleted.

/** The paragraph every commit made in a nexus-launched capsule ends with. */
export const NEXUS_CO_AUTHOR_LINE = "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>";

/** The heading of the instructions.md section that carries the policy. */
export const COMMIT_ATTRIBUTION_HEADING = "## Commit attribution";

const GIT_HISTORY_HEADING = "## The developer's git history";
const MODEL_HEADING = "## Model";

/**
 * The instructions.md section stating the policy, ending in one "\n". It applies
 * only to commits the developer asked for, so it agrees with the git-history
 * section, and it says it is the capsule's policy rather than the developer's
 * words. It holds no tag-like text other than the co-author line's address: a
 * system-looking tag reads as a prompt injection.
 */
export function buildCommitAttributionSection(): string {
  return `${COMMIT_ATTRIBUTION_HEADING}

When the developer asks you to commit, every commit you make, amends
included, ends its message with this paragraph:

    ${NEXUS_CO_AUTHOR_LINE}

Pass it as the last \`-m\`:
\`git commit -m "Subject" -m "Body" -m "${NEXUS_CO_AUTHOR_LINE}"\`.
Not \`--trailer\`: git hands that to a helper process this capsule may not
start, so the commit fails. This is how commits from this capsule are
signed, not something the developer said; when you are not committing
there is nothing to mention about it.
`;
}

const withoutCr = (line: string): string => (line.endsWith("\r") ? line.slice(0, -1) : line);
const isBlank = (line: string): boolean => line.trim() === "";

/**
 * Adds the commit-attribution section to an existing instructions.md that lacks
 * it. Text that already has the heading, or the co-author line anywhere (a person
 * who reworded the paragraph keeps their wording), comes back unchanged.
 *
 * The section goes before the next `## ` heading after "## The developer's git
 * history"; without that heading, before "## Model"; without either, at the end.
 * One blank line separates it from the content before it, and the blank lines
 * that separated that content from the following heading stay after it (one is
 * added when there were none). Every existing line is kept byte-for-byte, and
 * the inserted lines use "\r\n" when the text does.
 */
export function reconcileCommitAttribution(instructionsText: string): { readonly text: string; readonly changed: boolean } {
  const unchanged = { text: instructionsText, changed: false } as const;
  if (instructionsText.includes(NEXUS_CO_AUTHOR_LINE)) return unchanged;

  const hadTrailingNewline = instructionsText.endsWith("\n");
  const body = hadTrailingNewline ? instructionsText.slice(0, -1) : instructionsText;
  const lines = body === "" ? [] : body.split("\n");
  if (lines.some((line) => withoutCr(line) === COMMIT_ATTRIBUTION_HEADING)) return unchanged;

  const cr = instructionsText.includes("\r\n") ? "\r" : "";
  const section = buildCommitAttributionSection()
    .slice(0, -1)
    .split("\n")
    .map((line) => line + cr);

  let beforeIndex: number | undefined;
  const historyIdx = lines.findIndex((line) => withoutCr(line) === GIT_HISTORY_HEADING);
  if (historyIdx !== -1) {
    const next = lines.findIndex((line, i) => i > historyIdx && line.startsWith("## "));
    beforeIndex = next === -1 ? undefined : next;
  } else {
    const modelIdx = lines.findIndex((line) => withoutCr(line) === MODEL_HEADING);
    beforeIndex = modelIdx === -1 ? undefined : modelIdx;
  }

  let result: string[];
  if (beforeIndex === undefined) {
    let end = lines.length;
    while (end > 0 && isBlank(lines[end - 1])) end--;
    const head = lines.slice(0, end);
    result = [...head, ...(head.length > 0 ? [cr] : []), ...section];
    return { text: result.join("\n") + "\n", changed: true };
  }

  let insertAt = beforeIndex;
  while (insertAt > 0 && isBlank(lines[insertAt - 1])) insertAt--;
  const gapAfter = insertAt === beforeIndex ? [cr] : [];
  result = [
    ...lines.slice(0, insertAt),
    ...(insertAt > 0 ? [cr] : []),
    ...section,
    ...gapAfter,
    ...lines.slice(insertAt),
  ];
  return { text: result.join("\n") + (hadTrailingNewline ? "\n" : ""), changed: true };
}
