// `mur`'s CLI errors, as it prints them to stderr:
//
//   error[E-MAN-003]: murmur.yaml: invalid artifact name in 'artifacts[0].name': ...
//     hint: name it with its scope: ...
//
// They are found wherever they sit in a line, because a launch failure reaches
// nexus wrapped in the SDK's own text ("Captured stderr:" and the like).

export interface MurDiagnostic {
  readonly code: string;
  readonly message: string;
  readonly hint?: string;
}

const ERROR_RE = /error\[(E(?:-[A-Z]+)+-\d{3})\]: (.*)/;
const HINT_RE = /^\s+hint: (.*)/;

/** Every `error[CODE]: message` in `text`, each with the first `hint:` line that follows it before the next error. */
export function parseMurDiagnostics(text: string): MurDiagnostic[] {
  const diagnostics: { code: string; message: string; hint?: string }[] = [];
  let current: { code: string; message: string; hint?: string } | undefined;
  for (const line of text.split(/\r?\n/)) {
    const error = ERROR_RE.exec(line);
    if (error) {
      current = { code: error[1], message: error[2].trimEnd() };
      diagnostics.push(current);
      continue;
    }
    // An `error[` line that is not a diagnostic still closes the one before it.
    if (line.includes("error[")) {
      current = undefined;
      continue;
    }
    const hint = HINT_RE.exec(line);
    if (hint && current && current.hint === undefined) current.hint = hint[1].trimEnd();
  }
  return diagnostics;
}

/** A plain-language headline for the refusals a developer can meet on the version surface, or undefined. */
export function explainMurDiagnostic(d: MurDiagnostic): string | undefined {
  switch (d.code) {
    case "E-WIT-LEVEL-001":
      return "An artifact does not fit the WIT level the installed mur serves.";
    case "E-REG-001":
      return d.message.includes("fits WIT level")
        ? "No published version of this artifact fits the installed mur."
        : undefined;
    case "E-REG-007":
      return "This manifest names an artifact without its scope.";
    case "E-MAN-003":
      if (d.message.includes("is not a full artifact name")) return "This manifest names an artifact without its scope.";
      if (d.message.includes("'mur_version' is not a top-level key")) {
        return "This manifest pins mur_version at the top level; mur reads it only as deploy.mur_version.";
      }
      return undefined;
    case "E-REG-006":
      return "The artifact source did not answer.";
    default:
      return undefined;
  }
}

/** The headline of the first diagnostic in `text` that has one. */
export function explainMurFailure(text: string): string | undefined {
  for (const d of parseMurDiagnostics(text)) {
    const headline = explainMurDiagnostic(d);
    if (headline !== undefined) return headline;
  }
  return undefined;
}
