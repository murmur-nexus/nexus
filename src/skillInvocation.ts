// The text of a skill sent to the capsule: its body with the arguments filled in,
// wrapped so the model reads it as a skill the person invoked. Pure text, no I/O.
//
// The placeholders are the SKILL.md format's, which every source shares; nothing
// here belongs to one harness. Nothing here runs anything either: a body's `!`
// lines are a harness feature that runs shell commands on the harness's host, and
// nexus sends them as written.

// One pass, so a substituted value is never scanned again. Greedy digits: `$10` is index 10.
const PLACEHOLDER = /\$ARGUMENTS\[(\d+)\]|\$ARGUMENTS|\$(\d+)|\$\{CLAUDE_SKILL_DIR\}|\{baseDir\}/g;

/** Whitespace-separated arguments; `"…"` and `'…'` hold whitespace and lose their quotes. */
export function splitSkillArguments(argumentText: string): string[] {
  const out: string[] = [];
  let current = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (const ch of argumentText) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) out.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (inToken) out.push(current);
  return out;
}

interface ExpandSkillOptions {
  /** Everything typed after the address, trimmed. */
  argumentText: string;
  /** Absolute path of the skill's folder as the capsule sees it; placeholders stay as written without it. */
  skillDir?: string;
}

/**
 * The body with `$ARGUMENTS`, `$ARGUMENTS[N]`, `$N` and the folder placeholders
 * filled in. A body that uses no argument placeholder gets the arguments appended
 * as `ARGUMENTS: …`, when there are any.
 */
export function expandSkillBody(body: string, opts: ExpandSkillOptions): string {
  let args: string[] | undefined;
  const nth = (n: string): string => (args ??= splitSkillArguments(opts.argumentText))[Number(n)] ?? "";
  let usedArguments = false;
  const expanded = body.replace(PLACEHOLDER, (match, indexed: string | undefined, positional: string | undefined) => {
    if (indexed !== undefined) {
      usedArguments = true;
      return nth(indexed);
    }
    if (match === "$ARGUMENTS") {
      usedArguments = true;
      return opts.argumentText;
    }
    if (positional !== undefined) {
      usedArguments = true;
      return nth(positional);
    }
    return opts.skillDir ?? match;
  });
  if (!usedArguments && opts.argumentText !== "") return `${expanded.trimEnd()}\n\nARGUMENTS: ${opts.argumentText}`;
  return expanded;
}

/** True when some line's first non-blank character is `!`, or the body holds an inline `` !` ``. */
export function hasBangLines(body: string): boolean {
  return body.includes("!`") || body.split(/\r?\n/).some((line) => line.trimStart().startsWith("!"));
}

/**
 * Where the skill's folder is for the capsule: copied to `dir`, not reachable
 * (the folder holds more than its instructions and could not be placed), or not
 * worth mentioning (a single-file skill, or a folder holding only its instructions).
 */
type SkillFolder = { kind: "placed"; dir: string } | { kind: "unavailable" } | { kind: "none" };

interface SkillInvocation {
  /** The transcript's compact row, for example `/hello banana · claude`. */
  line: string;
  name: string;
  source: string;
  argumentText: string;
  /** Already expanded. */
  body: string;
  folder: SkillFolder;
}

/**
 * The message a skill goes to the capsule as. Plain prose and marker lines, no
 * tags: inside the capsule's untrusted-content fence a system-looking tag reads as
 * a prompt injection (the fence is described in untrustedFence.ts).
 */
export function skillInvocationMessage(inv: SkillInvocation): string {
  const lines = [
    inv.line,
    "",
    `The person invoked the skill "${inv.name}" (from ${inv.source}) in nexus. Carry out its instructions, which follow between the marker lines.`,
    `Arguments: ${inv.argumentText === "" ? "none" : inv.argumentText}`,
  ];
  if (inv.folder.kind === "placed") lines.push(`Skill folder: ${inv.folder.dir}`);
  if (inv.folder.kind === "unavailable") {
    lines.push("Skill folder: not available to you; paths in the instructions that point into it cannot be read.");
  }
  if (hasBangLines(inv.body)) lines.push('Lines starting with "!" were not run.');
  // A body's blank lines next to its front block and at its end would only pad the markers.
  const body = inv.body.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  lines.push("", `--- begin skill ${inv.name} ---`, body, `--- end skill ${inv.name} ---`);
  return lines.join("\n");
}
