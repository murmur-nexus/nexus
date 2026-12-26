// A stage's post_conditions against the deliverables one run attached: the
// exact failure texts, how a uri resolves, what counts as a section, and `unless`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { checkPostConditions, hasSection, resolveDeliverableUri } from "../src/transit/run/index.js";

const WS = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-postcond-")));
fs.writeFileSync(path.join(WS, "spec.md"), "# Spec\n\n## Scope\n\nOne slice.\n\n### deliverables ##\n\n- a file\n");
fs.writeFileSync(path.join(WS, "blank.md"), "  \n\t\n");
fs.writeFileSync(path.join(WS, "fenced.md"), "# Spec\n\n```md\n## Scope\n```\n");
fs.mkdirSync(path.join(WS, "dir"));

const SPEC = { deliverableKind: "specification", nonEmpty: true, sections: ["Scope", "Deliverables"] };

test("hasSection: an ATX heading of any level, trimmed, closing #s removed, compared ignoring case", () => {
  const text = fs.readFileSync(path.join(WS, "spec.md"), "utf8");
  assert.equal(hasSection(text, "Scope"), true);
  assert.equal(hasSection(text, "scope"), true);
  assert.equal(hasSection(text, "Deliverables"), true);
  assert.equal(hasSection(text, " deliverables "), true);
  assert.equal(hasSection(text, "Spec"), true);
  assert.equal(hasSection(text, "One slice."), false);
  assert.equal(hasSection("####### Seven\n", "Seven"), false);
  assert.equal(hasSection("#Scope\n", "Scope"), false);
  assert.equal(hasSection("   ###### Scope ###   \n", "Scope"), true);
  assert.equal(hasSection("Scope\n=====\n", "Scope"), false);
  assert.equal(hasSection(fs.readFileSync(path.join(WS, "fenced.md"), "utf8"), "Scope"), false, "a heading inside fenced code is not one");
});

test("a uri: file:// is a path, another scheme is refused, absolute is used, relative needs the workspace", () => {
  const abs = path.join(WS, "spec.md");
  assert.deepEqual(resolveDeliverableUri(pathToFileURL(abs).href, null), { path: abs });
  assert.deepEqual(resolveDeliverableUri("https://example.com/spec.md", WS), { problem: "https://example.com/spec.md is not a file transit can read" });
  assert.deepEqual(resolveDeliverableUri("s3:bucket/spec.md", WS), { problem: "s3:bucket/spec.md is not a file transit can read" });
  assert.deepEqual(resolveDeliverableUri(abs, null), { path: abs });
  assert.deepEqual(resolveDeliverableUri("spec.md", WS), { path: abs });
  assert.deepEqual(resolveDeliverableUri("spec.md", null), { problem: "spec.md is relative and the stage runs without a workspace" });
});

test("a deliverable with every section passes; presence alone passes when nothing else is asked", async () => {
  assert.deepEqual(
    await checkPostConditions({ conditions: [SPEC], deliverables: [{ name: "spec", kind: "specification", uri: "spec.md" }], workspace: WS }),
    [],
  );
  assert.deepEqual(
    await checkPostConditions({
      conditions: [{ deliverableKind: "specification", nonEmpty: false, sections: [] }],
      deliverables: [{ name: "spec", kind: "specification", uri: "https://example.com/not-read" }],
      workspace: null,
    }),
    [],
  );
});

test("the failure texts, exactly", async () => {
  const check = (uri: string, conditions = [SPEC], workspace: string | null = WS) =>
    checkPostConditions({ conditions, deliverables: [{ name: "spec", kind: "specification", uri }], workspace });

  assert.deepEqual(await checkPostConditions({ conditions: [SPEC], deliverables: [{ name: "x", kind: "other", uri: "spec.md" }], workspace: WS }), [
    'no deliverable of kind "specification" was attached',
  ]);
  assert.deepEqual(await check("missing.md"), [`deliverable "spec" (specification): ${path.join(WS, "missing.md")} does not exist`]);
  assert.deepEqual(await check("blank.md"), [`deliverable "spec" (specification): ${path.join(WS, "blank.md")} is empty`]);
  assert.deepEqual(await check("fenced.md"), [
    `deliverable "spec" (specification): ${path.join(WS, "fenced.md")} has no "Scope" section`,
    `deliverable "spec" (specification): ${path.join(WS, "fenced.md")} has no "Deliverables" section`,
  ]);
  assert.deepEqual(await check("https://example.com/spec.md"), ['deliverable "spec" (specification): https://example.com/spec.md is not a file transit can read']);
  assert.deepEqual(await check("spec.md", [SPEC], null), ['deliverable "spec" (specification): spec.md is relative and the stage runs without a workspace']);
  assert.deepEqual(await check("dir"), [`deliverable "spec" (specification): ${path.join(WS, "dir")} is a directory, not a file`]);
  // non_empty alone does not ask for sections; sections alone do not ask for content beyond them.
  assert.deepEqual(await check("blank.md", [{ deliverableKind: "specification", nonEmpty: false, sections: ["Scope"] }]), [
    `deliverable "spec" (specification): ${path.join(WS, "blank.md")} has no "Scope" section`,
  ]);
});

test("every deliverable of the kind is checked, and every condition reports", async () => {
  const failures = await checkPostConditions({
    conditions: [SPEC, { deliverableKind: "plan", nonEmpty: false, sections: [] }],
    deliverables: [
      { name: "spec", kind: "specification", uri: "spec.md" },
      { name: "draft", kind: "specification", uri: "blank.md" },
    ],
    workspace: WS,
  });
  assert.deepEqual(failures, [`deliverable "draft" (specification): ${path.join(WS, "blank.md")} is empty`, 'no deliverable of kind "plan" was attached']);
});

test("a kind-only condition fails when the deliverable's file does not exist; a present file, a non-file uri and an unresolvable one pass", async () => {
  const kindOnly = { deliverableKind: "specification", nonEmpty: false, sections: [] };
  assert.deepEqual(
    await checkPostConditions({
      conditions: [kindOnly],
      deliverables: [
        { name: "gone", kind: "specification", uri: "gone.md" },
        { name: "here", kind: "specification", uri: "spec.md" },
        { name: "web", kind: "specification", uri: "https://example.com/spec" },
        { name: "abs", kind: "specification", uri: path.join(WS, "nope.md") },
      ],
      workspace: WS,
    }),
    [`deliverable "gone" (specification): ${path.join(WS, "gone.md")} does not exist`, `deliverable "abs" (specification): ${path.join(WS, "nope.md")} does not exist`],
  );
  assert.deepEqual(
    await checkPostConditions({ conditions: [kindOnly], deliverables: [{ name: "rel", kind: "specification", uri: "gone.md" }], workspace: null }),
    [],
  );
});

// ── unless ──

const SPLIT = {
  deliverableKind: "contract",
  nonEmpty: true,
  sections: [],
  unless: { deliverableKind: "plan", line: "Split: yes", needsFiles: ".transit/split/*.md" },
};
const NO_CONTRACT = 'no deliverable of kind "contract" was attached';
const NO_BRIEF = 'deliverable "plan" (plan) says "Split: yes", but no file with content matches .transit/split/*.md';
const PLAN = { name: "plan", kind: "plan", uri: "plan.md" };

/** A new workspace holding `files`. */
function workspace(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(WS, "unless-"));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}
const BRIEF = { ".transit/split/01.md": "# One\n\nDo it.\n" };
const checkSplit = (dir: string | null, deliverables = [PLAN], conditions = [SPLIT]) => checkPostConditions({ conditions, deliverables, workspace: dir });

/** Whether Route's own grep takes `text` for a split. */
function routeSplits(text: string): boolean {
  const found = spawnSync("grep", ["-qi", "^Split: *yes"], { input: text });
  assert.ok(found.status === 0 || found.status === 1, String(found.error ?? found.stderr));
  return found.status === 0;
}

test("unless: a line that says it, and a file with content, stand in for the condition's own kind", async () => {
  for (const text of ["# Plan\n\nSplit: yes\n", "split:yes", "SPLIT:   YES, 3\n", "a\r\nSplit: yes\r\nb\r\n", "```\nSplit: yes\n```\n", "Split: yesterday\n"]) {
    assert.equal(routeSplits(text), true, JSON.stringify(text));
    assert.deepEqual(await checkSplit(workspace({ "plan.md": text, ...BRIEF })), [], JSON.stringify(text));
  }
  // Its own kind is not looked at.
  const missing = { name: "contract", kind: "contract", uri: "gone.md" };
  assert.deepEqual(await checkSplit(workspace({ "plan.md": "Split: yes\n", ...BRIEF }), [PLAN, missing]), []);
});

test("unless: with no such line the condition is checked as if it had none; what Route's grep does not find is no split", async () => {
  for (const text of ["Split: no\n", " Split: yes\n", "**Split: yes**\n", "", "Split:\tyes\n", "SPLIT: \tYES, 3\n", "a\rSplit: yes\n", "a\u2028Split: yes\n", "Splits: yes\n"]) {
    assert.equal(routeSplits(text), false, JSON.stringify(text));
    const dir = workspace({ "plan.md": text, "contract.md": "C1\n", "blank.md": "\n", ...BRIEF });
    assert.deepEqual(await checkSplit(dir), [NO_CONTRACT], JSON.stringify(text));
    assert.deepEqual(await checkSplit(dir, [PLAN, { name: "contract", kind: "contract", uri: "contract.md" }]), []);
    assert.deepEqual(await checkSplit(dir, [PLAN, { name: "contract", kind: "contract", uri: "blank.md" }]), [
      `deliverable "contract" (contract): ${path.join(dir, "blank.md")} is empty`,
    ]);
  }
  const dir = workspace({ "plan.md": "Split: yes\n", ...BRIEF });
  assert.deepEqual(await checkSplit(dir, []), [NO_CONTRACT], "no plan");
  assert.deepEqual(await checkSplit(dir, [{ ...PLAN, uri: "gone.md" }]), [NO_CONTRACT], "a plan that names a missing file");
  assert.deepEqual(await checkSplit(dir, [{ ...PLAN, uri: "https://example.com/plan.md" }]), [NO_CONTRACT], "a plan transit cannot read");
});

test("unless: the line without a file with content fails, whether or not the condition's own kind was attached", async () => {
  const split = { "plan.md": "Split: yes\n", "contract.md": "C1\n" };
  assert.deepEqual(await checkSplit(workspace(split)), [NO_BRIEF], "no folder");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/01.md": "" })), [NO_BRIEF], "an empty file");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/.x.md": "x\n" })), [NO_BRIEF], "a hidden file");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/01.txt": "x\n" })), [NO_BRIEF], "another ending");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/d.md/x.txt": "x\n" })), [NO_BRIEF], "a folder");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/01xmd": "x\n" })), [NO_BRIEF], "a dot is a dot");
  const contract = { name: "contract", kind: "contract", uri: "contract.md" };
  assert.deepEqual(await checkSplit(workspace(split), [PLAN, contract]), [NO_BRIEF], "a contract attached");
  assert.deepEqual(await checkSplit(workspace({ ...split, ".transit/split/01.md": "", ".transit/split/02.md": "x" })), [], "one of two has content");
});

test("unless: needs_files may name one file, and a hidden one", async () => {
  const naming = (needsFiles: string) => [{ ...SPLIT, unless: { ...SPLIT.unless, needsFiles } }];
  const dir = workspace({ "plan.md": "Split: yes\n", "split.md": "x\n", ".notes.md": "x\n" });
  assert.deepEqual(await checkSplit(dir, [PLAN], naming("split.md")), []);
  assert.deepEqual(await checkSplit(dir, [PLAN], naming(".n*.md")), []);
  assert.deepEqual(await checkSplit(dir, [PLAN], naming("other.md")), ['deliverable "plan" (plan) says "Split: yes", but no file with content matches other.md']);
});

test("unless: every character of the line but white space stands for itself", async () => {
  const conditions = [{ ...SPLIT, unless: { ...SPLIT.unless, line: "Done (a.b)?" } }];
  assert.deepEqual(await checkSplit(workspace({ "plan.md": "done   (A.B)? yes\n", ...BRIEF }), [PLAN], conditions), []);
  assert.deepEqual(await checkSplit(workspace({ "plan.md": "Done aXb\n", ...BRIEF }), [PLAN], conditions), [NO_CONTRACT]);
});

test("unless: no workspace, the same text once, and the last plan decides", async () => {
  const dir = workspace({ "plan.md": "Split: yes\n", "whole.md": "Split: no\n" });
  assert.deepEqual(await checkSplit(null, [{ ...PLAN, uri: path.join(dir, "plan.md") }]), [
    'deliverable "plan" (plan) says "Split: yes", but the stage runs without a workspace to hold .transit/split/*.md',
  ]);
  assert.deepEqual(await checkSplit(dir, [PLAN], [SPLIT, { ...SPLIT, deliverableKind: "touch-list" }]), [NO_BRIEF]);
  const whole = { ...PLAN, uri: "whole.md" };
  assert.deepEqual(await checkSplit(dir, [PLAN, whole]), [NO_CONTRACT]);
  assert.deepEqual(await checkSplit(dir, [whole, PLAN]), [NO_BRIEF]);
});
