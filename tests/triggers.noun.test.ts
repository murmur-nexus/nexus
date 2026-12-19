// S16: the working name lives in one module. No string literal anywhere else under
// src/ holds the word — identifiers and comments may, and so may module specifiers in
// import and export lines. Transit's SQL triggers are a different thing.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALLOWED = new Set(["src/triggers/words.ts", "src/transit/board/migrations.ts", "src/transit/board/doltlite.ts"]);
const WORD = /trigger/i;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    return e.name.endsWith(".ts") ? [full] : [];
  });
}

/** Whether `node` is a module specifier: of an import or export line, a dynamic import, or an import type. */
function isSpecifier(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) return parent.moduleSpecifier === node;
  if (ts.isCallExpression(parent) && parent.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  if (ts.isLiteralTypeNode(parent) && parent.parent && ts.isImportTypeNode(parent.parent)) return true;
  return false;
}

function offenders(file: string): string[] {
  const text = fs.readFileSync(file, "utf8");
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      if (WORD.test(node.text) && !isSpecifier(node)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart());
        found.push(`${path.relative(root, file)}:${line + 1}: ${JSON.stringify(node.text)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("no string literal outside words.ts holds the word", () => {
  const files = sourceFiles(path.join(root, "src")).filter((f) => !ALLOWED.has(path.relative(root, f).split(path.sep).join("/")));
  assert.ok(files.length > 100, "the scan reads the source tree");
  const found = files.flatMap(offenders);
  assert.deepEqual(found, []);
});

test("the scan catches each kind of literal it is meant to", () => {
  const dir = fs.mkdtempSync(path.join(root, "node_modules", ".noun-scan-"));
  try {
    const file = path.join(dir, "probe.ts");
    fs.writeFileSync(
      file,
      [
        `import { x } from "./triggers/words.js";`,
        `// a trigger in a comment is fine`,
        `const TriggerSet = 1;`,
        `const a = "a trigger";`,
        `const b = 'Trigger';`,
        "const c = `no ${a} TRIGGER`;",
        "const d = `trigger`;",
        `const e = await import("./triggers/cli.js");`,
      ].join("\n"),
    );
    assert.deepEqual(offenders(file).map((o) => o.split(":")[1]), ["4", "5", "6", "7"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
