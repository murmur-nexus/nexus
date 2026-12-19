// Attach and resume are two mechanisms (spec §9.2): attach opens Track A's watch view,
// resume opens nexus's own resume. Neither resolver imports the other's session code,
// and nothing in src/transit/session/ takes a parameter that chooses between them.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const sessionDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "src", "transit", "session");

/** Every `import … from "…"` and `import("…")` statement in `file`, whole, with its specifier. */
function imports(file: string): { statement: string; from: string }[] {
  const text = fs.readFileSync(path.join(sessionDir, file), "utf8");
  const found: { statement: string; from: string }[] = [];
  for (const m of text.matchAll(/^\s*(?:import|export)\b[^;]*?from\s+"([^"]+)"/gms)) found.push({ statement: m[0], from: m[1] });
  for (const m of text.matchAll(/import\(\s*"([^"]+)"\s*\)/g)) found.push({ statement: m[0], from: m[1] });
  return found;
}

test("attach.ts imports none of resume's session code", () => {
  const found = imports("attach.ts");
  assert.ok(found.length > 0);
  for (const { statement, from } of found) {
    assert.doesNotMatch(from, /resumeResolution|sessionCatalog|\/resume\.js$/, statement);
    if (/\/App\.js$/.test(from)) assert.doesNotMatch(statement, /ResumeOptions/, statement);
  }
});

test("resume.ts imports none of attach's session code", () => {
  const found = imports("resume.ts");
  assert.ok(found.length > 0);
  for (const { statement, from } of found) assert.doesNotMatch(from, /memberWatch|watchMode|memberStates|\/attach\.js$/, statement);
});

test("no export of src/transit/session/ takes a parameter that chooses between attach and resume", () => {
  const files = fs.readdirSync(sessionDir).filter((f) => f.endsWith(".ts"));
  assert.deepEqual(files.sort(), ["attach.ts", "cardRun.ts", "commands.ts", "resume.ts", "status.ts"]);
  for (const file of files) {
    const text = fs.readFileSync(path.join(sessionDir, file), "utf8");
    for (const m of text.matchAll(/^export (?:async )?function (\w+)\(([^)]*)\)/gm)) {
      assert.doesNotMatch(m[2], /\b(kind|mode|mechanism|verb)\s*:\s*"?(attach|resume)/, `${file}: ${m[1]}`);
      assert.doesNotMatch(m[2], /"attach"\s*\|\s*"resume"|"resume"\s*\|\s*"attach"/, `${file}: ${m[1]}`);
    }
    assert.doesNotMatch(text, /"attach"\s*\|\s*"resume"|"resume"\s*\|\s*"attach"/, `${file} declares a choice between the two`);
  }
  // cardRun.ts, the one shared module, reads the board and touches no capsule.
  for (const { from } of imports("cardRun.ts")) assert.match(from, /^\.\.\/(board|run)\//, from);
});
