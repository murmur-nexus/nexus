// Finds SQL and SQLite bindings in TypeScript source, so a test can hold the
// line that both live only under src/transit/board/ (ADR 0010, spec §4.1).
// Files are parsed with the TypeScript compiler, so comments are never scanned
// and only real string literals and imports are.
import fs from "node:fs";
import path from "node:path";

import ts from "typescript";

export interface Finding {
  file: string;
  line: number;
  text: string;
  rule: "sql-literal" | "binding-import";
}

const BINDING_MODULE = /^(better-sqlite3|node:sqlite|sqlite3|sqlite|@dolthub\/doltlite)(\/.*)?$/;

// UPPERCASE statement shapes. The board module writes SQL keywords in
// uppercase, so prose and identifiers elsewhere in src/ do not match.
const SQL_SHAPES: readonly RegExp[] = [
  /\bSELECT\b[\s\S]*\bFROM\b/,
  /\bINSERT\s+(OR\s+\w+\s+)?INTO\b/,
  /\bUPDATE\s+\w+\s+SET\b/,
  /\bDELETE\s+FROM\b/,
  /\b(CREATE|DROP|ALTER)\s+(TABLE|INDEX|VIEW|TRIGGER)\b/,
  /\bPRAGMA\s+\w+/,
  /\bBEGIN\s+(IMMEDIATE|EXCLUSIVE|DEFERRED|TRANSACTION)\b/,
  /\bATTACH\s+(DATABASE\b|['"])/,
];

// The database clock (D6). Case-insensitive: SQL is.
const CLOCK_SQL =
  /\bCURRENT_TIMESTAMP\b|\bCURRENT_DATE\b|\bCURRENT_TIME\b|\bdatetime\s*\(|\bdate\s*\(|\btime\s*\(|\bjulianday\s*\(|\bunixepoch\s*\(|\bstrftime\s*\(|'now'/i;

function walkTs(dir: string, skip: (abs: string) => boolean, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (skip(abs)) continue;
    if (entry.isDirectory()) walkTs(abs, skip, out);
    else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name)) out.push(abs);
  }
  return out;
}

interface Literal {
  line: number;
  text: string;
}

interface Parsed {
  literals: Literal[];
  imports: Literal[];
}

function parse(file: string): Parsed {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const lineOf = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const literals: Literal[] = [];
  const imports: Literal[] = [];
  const moduleRef = (spec: ts.Node | undefined, at: ts.Node) => {
    if (spec && ts.isStringLiteralLike(spec) && BINDING_MODULE.test(spec.text)) imports.push({ line: lineOf(at), text: spec.text });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      moduleRef(node.moduleSpecifier, node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      moduleRef(node.moduleReference.expression, node);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
        (ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === "require" &&
          node.expression.name.text === "resolve"))
    ) {
      moduleRef(node.arguments[0], node);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      moduleRef(node.argument.literal, node);
    }

    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      literals.push({ line: lineOf(node), text: node.text });
    } else if (ts.isTemplateExpression(node)) {
      // Each piece on its own, and the static text joined, so a statement split
      // around a substitution is still seen whole.
      literals.push({ line: lineOf(node.head), text: node.head.text });
      for (const span of node.templateSpans) literals.push({ line: lineOf(span.literal), text: span.literal.text });
      literals.push({ line: lineOf(node), text: [node.head.text, ...node.templateSpans.map((s) => s.literal.text)].join(" ? ") });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { literals, imports };
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

/**
 * Every SQL statement literal and SQLite binding import in `<rootDir>/src`,
 * except under `allowDir` (relative to `rootDir`). Paths in findings are
 * relative to `rootDir`.
 */
export function scanForSql(rootDir: string, opts: { allowDir: string }): Finding[] {
  const allow = path.resolve(rootDir, opts.allowDir);
  const skip = (abs: string) => abs === allow || abs.startsWith(allow + path.sep);
  const findings: Finding[] = [];
  for (const file of walkTs(path.join(rootDir, "src"), skip)) {
    const rel = path.relative(rootDir, file);
    const { literals, imports } = parse(file);
    for (const imp of imports) findings.push({ file: rel, line: imp.line, text: imp.text, rule: "binding-import" });
    const seen = new Set<number>();
    for (const lit of literals) {
      if (seen.has(lit.line) || !SQL_SHAPES.some((re) => re.test(lit.text))) continue;
      seen.add(lit.line);
      findings.push({ file: rel, line: lit.line, text: oneLine(lit.text), rule: "sql-literal" });
    }
  }
  return findings;
}

/**
 * Every string literal under `dir` that calls the database clock (D6). Every
 * literal counts, not only whole statements, because a statement can be put
 * together from fragments.
 */
export function scanForClockSql(dir: string): Finding[] {
  const findings: Finding[] = [];
  for (const file of walkTs(path.resolve(dir), () => false)) {
    for (const lit of parse(file).literals) {
      if (CLOCK_SQL.test(lit.text)) findings.push({ file, line: lit.line, text: oneLine(lit.text), rule: "sql-literal" });
    }
  }
  return findings;
}

export function formatFindings(findings: readonly Finding[]): string {
  return findings.map((f) => `${f.file}:${f.line} ${f.rule} ${f.text}`).join("\n");
}
