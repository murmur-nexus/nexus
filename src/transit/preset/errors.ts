// Problems with a preset, worded for the person who wrote it: where (file and line),
// which stage and track, which field, and what is wrong.

export interface PresetIssue {
  /** The absolute preset path, or the template file's path for a problem inside a template. */
  file: string;
  line?: number;
  column?: number;
  stage?: string;
  track?: string;
  /** Dotted path inside the stage or track (`on_outcome.rejected.return_to`), or from the top (`card_fields[2].options`). */
  field: string;
  message: string;
}

/** `<file>:<line>: stage "<S>", track "<t>", <field>: <message>`, leaving out what is absent. */
export function formatIssue(issue: PresetIssue): string {
  const where = issue.line === undefined ? issue.file : `${issue.file}:${issue.line}`;
  const parts: string[] = [];
  if (issue.stage !== undefined) parts.push(`stage ${JSON.stringify(issue.stage)}`);
  if (issue.track !== undefined) parts.push(`track ${JSON.stringify(issue.track)}`);
  parts.push(`${issue.field}: ${issue.message}`);
  return `${where}: ${parts.join(", ")}`;
}

/** By file, then line (file-level problems first), then field. */
export function sortIssues(issues: readonly PresetIssue[]): PresetIssue[] {
  return [...issues].sort(
    (a, b) =>
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.field < b.field ? -1 : a.field > b.field ? 1 : 0),
  );
}

/** A preset that did not load, with every problem found in it. */
export class PresetLoadError extends Error {
  readonly file: string;
  readonly issues: readonly PresetIssue[];

  constructor(file: string, issues: readonly PresetIssue[]) {
    const sorted = sortIssues(issues);
    const count = sorted.length === 1 ? "1 problem" : `${sorted.length} problems`;
    super([`Preset ${file} did not load: ${count}`, ...sorted.map(formatIssue)].join("\n"));
    this.name = "PresetLoadError";
    this.file = file;
    this.issues = sorted;
  }
}

export type YamlPath = (string | number)[];
type LineOf = (path: YamlPath) => { line: number; column: number } | undefined;

/** Where an issue sits: its stage and track, and the YAML path its field is relative to. */
export interface Scope {
  stage?: string;
  track?: string;
  base: YamlPath;
}

/** `["on_outcome", "rejected", "return_to"]` → `on_outcome.rejected.return_to`; `["tracks", 1, "name"]` → `tracks[1].name`. */
function fieldName(rel: YamlPath): string {
  let out = "";
  for (const part of rel) {
    if (typeof part === "number") out += `[${part}]`;
    else out += out === "" ? part : `.${part}`;
  }
  return out;
}

/** Collects issues for one preset file, placing each at the line of its value, or of the nearest mapping that holds it. */
export class IssueSink {
  readonly issues: PresetIssue[] = [];

  constructor(
    readonly file: string,
    private readonly lineOf: LineOf,
  ) {}

  /** The position of `path`, or of its nearest ancestor that exists. */
  locate(path: YamlPath): { line: number; column: number } | undefined {
    for (let n = path.length; n >= 0; n--) {
      const at = this.lineOf(path.slice(0, n));
      if (at !== undefined) return at;
    }
    return undefined;
  }

  /** An issue on `rel` under `scope`, placed at `at` (an absolute YAML path) when given. */
  add(scope: Scope, rel: YamlPath, message: string, at?: YamlPath): void {
    const pos = this.locate(at ?? [...scope.base, ...rel]);
    this.push({
      file: this.file,
      ...(pos === undefined ? {} : { line: pos.line, column: pos.column }),
      ...(scope.stage === undefined ? {} : { stage: scope.stage }),
      ...(scope.track === undefined ? {} : { track: scope.track }),
      field: fieldName(rel),
      message,
    });
  }

  push(issue: PresetIssue): void {
    this.issues.push(issue);
  }
}

/** Quotes a string taken from a user's file, so control characters show escaped. */
export function q(text: string): string {
  return JSON.stringify(text);
}
