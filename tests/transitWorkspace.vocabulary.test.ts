// ADR 0012's standing check: outside the git providers, the workspace
// module never needs version-control words. Comments are scanned too.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MODULE_DIR = path.join("src", "transit", "workspace");
const EXEMPT = new Set(["gitWorktree.ts", "gitClone.ts", "git.ts"]);
const WORDS = /\b(branch(es)?|commit(s|ted)?|repo(s|sitory|sitories)?)\b/i;
const PR = /\bPRs?\b/;

interface Finding {
  file: string;
  line: number;
  text: string;
}

function tsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) tsFiles(abs, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(abs);
  }
  return out;
}

/** Every line of a non-exempt `.ts` file under `<root>/src/transit/workspace/` that names a version-control word. */
function scanVocabulary(root: string): Finding[] {
  const findings: Finding[] = [];
  for (const abs of tsFiles(path.join(root, MODULE_DIR)).sort()) {
    if (EXEMPT.has(path.basename(abs))) continue;
    // `dolt-branch` is a preset provider type (ADR 0012) the factory must name.
    // `commit:`, `commits:` and `DroppedCommit` are the reset contract's field and
    // type names (card cc1a2453), which every provider fills; prose still may not use the words.
    // `keep-branch` (a teardown refusal) and `repo:` (`KeptBranch`'s field) are the keep-branch
    // contract's names (card 1bb37af1), which the git-clone provider fills.
    // `branch:` and `"committed"` are the push and commitFiles results' names (card 615d3b0e).
    // `not-on-branch` is a rebase refusal's name (card c7ee7201), which the git-clone provider fills.
    const lines = fs
      .readFileSync(abs, "utf8")
      .replaceAll("dolt-branch", "")
      .replaceAll("keep-branch", "")
      .replaceAll("not-on-branch", "")
      .replaceAll('"committed"', "")
      .replace(/\bDroppedCommit\b|\bcommits?(?=\??: )|\brepo(?=\??: )|\bbranch(?=\??: )/g, "")
      .split("\n");
    lines.forEach((text, i) => {
      if (WORDS.test(text) || PR.test(text)) findings.push({ file: path.relative(root, abs), line: i + 1, text: text.trim() });
    });
  }
  return findings;
}

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

test("the workspace module outside gitWorktree.ts, gitClone.ts and git.ts has no version-control vocabulary", () => {
  assert.ok(tsFiles(path.join(repoRoot, MODULE_DIR)).length >= 9, "the scan found the module");
  const findings = scanVocabulary(repoRoot);
  assert.deepEqual(findings, [], findings.map((f) => `${f.file}:${f.line}: ${f.text}`).join("\n"));
});

test("control: a planted word is reported at its file and line, and gitWorktree.ts is exempt", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-workspace-vocab-test-")));
  made.push(root);
  const dir = path.join(root, MODULE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "x.ts"), "export const a = 1;\n// the branch to use\nexport const b = 2;\n");
  fs.writeFileSync(path.join(dir, "gitWorktree.ts"), "// the branch, the commit and the repo\n");
  fs.writeFileSync(path.join(dir, "factory.ts"), 'export const t = "dolt-branch";\n// reports the repository\n');
  fs.writeFileSync(path.join(dir, "y.ts"), "// open a PR\n// a prefix, a comment\n");
  fs.writeFileSync(path.join(dir, "z.ts"), "export interface DroppedCommit { commit: string }\nconst r = { commits: [] };\n// the commits it drops\n");
  fs.writeFileSync(path.join(dir, "w.ts"), 'export interface K { repo: string; r?: "keep-branch" }\n// the repo it names, on a branch\n');
  assert.deepEqual(scanVocabulary(root), [
    { file: path.join(MODULE_DIR, "factory.ts"), line: 2, text: "// reports the repository" },
    { file: path.join(MODULE_DIR, "w.ts"), line: 2, text: "// the repo it names, on a branch" },
    { file: path.join(MODULE_DIR, "x.ts"), line: 2, text: "// the branch to use" },
    { file: path.join(MODULE_DIR, "y.ts"), line: 1, text: "// open a PR" },
    { file: path.join(MODULE_DIR, "z.ts"), line: 3, text: "// the commits it drops" },
  ]);
});
