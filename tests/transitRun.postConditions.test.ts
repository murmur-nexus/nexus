// A stage's post_conditions against the deliverables one run attached: the
// exact failure texts, how a uri resolves, and what counts as a section.
import { test } from "node:test";
import assert from "node:assert/strict";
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
