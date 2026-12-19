// A call a policy hook refused, as the transcript draws it: the hook's name and its
// whole reason in place of the call, never the runtime's retry warning, and never
// mistaken for a shell command or a file tool's result.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import {
  classifyToolArtifact,
  isShellArtifact,
  parseArtifactOutcome,
  renderToolArtifact,
} from "../src/components/toolRegistry.js";
import { stripAnsi } from "../src/tui/index.js";
import { HOOK_REFUSAL_ARTIFACT, HOOK_REFUSAL_REASON } from "./fixtures/hookRefusalArtifact.js";

const fixture = HOOK_REFUSAL_ARTIFACT;
const summary = fixture.content;

function render(source: string, text: string, width = 100): string[] {
  return renderToolArtifact(source, text, width, {
    fenceSource: fixture.fence_source,
    outcome: parseArtifactOutcome(fixture as Parameters<typeof parseArtifactOutcome>[0]),
  }).map(stripAnsi);
}

describe("classify", () => {
  test("the captured refusal is a refusal", () => {
    assert.deepEqual(classifyToolArtifact(fixture.tool_name, summary, fixture.fence_source), { kind: "refusal" });
  });

  test("the plain runtime text is a refusal under bash and under read", () => {
    for (const source of ["bash", "read"]) {
      assert.deepEqual(classifyToolArtifact(source, "Refused by policy hook 'x': because", null), { kind: "refusal" }, source);
    }
  });

  test("a refusal is not a shell artifact", () => {
    assert.equal(isShellArtifact(fixture.tool_name, summary), false);
  });

  test("shell output that mentions Refused is still shell", () => {
    const shell = "$ grep Refused x\nRefused\nExit code: 0";
    assert.deepEqual(classifyToolArtifact("bash", shell, null), { kind: "shell" });
    assert.equal(isShellArtifact("bash", shell), true);
    assert.equal(render("bash", shell)[0].trim().startsWith("· $ grep Refused x"), true);
  });
});

describe("render", () => {
  test("the hook's name with the error bracket, then the whole reason, without the retry paragraph", () => {
    const lines = render(fixture.tool_name, summary);
    assert.match(lines[0], /^ {2}· Refused by hook-command-guard \[error, /);
    const reason = lines.slice(1).map((l) => l.trim()).join(" ");
    assert.ok(
      reason.includes(
        "rules[0] (recursive-force-delete): rm -rf deletes without asking. Delete the files you mean by name, or ask the operator.; matched",
      ),
      reason,
    );
    assert.ok(reason.includes("`rm -rf ./scratch`"), reason);
    assert.equal(reason, HOOK_REFUSAL_REASON);
    assert.ok(lines.every((l) => !l.includes("Retrying it unchanged")), lines.join("\n"));
    assert.ok(lines.every((l) => !l.includes("…")), "nothing is cut");
  });

  test("a narrow width wraps the reason rather than cutting it", () => {
    const lines = render(fixture.tool_name, summary, 40);
    assert.equal(lines.slice(1).map((l) => l.trim()).join(" ").replace(/\s+/g, " "), HOOK_REFUSAL_REASON.replace(/\s+/g, " "));
  });

  test("a long reason is capped at ten lines with a count of the rest", () => {
    const long = `Refused by policy hook 'h': ${Array.from({ length: 14 }, (_, i) => `line ${i}`).join("\n")}`;
    const lines = render("bash", long);
    assert.equal(lines.length, 1 + 10 + 1);
    assert.equal(lines.at(-1)!.trim(), "… (4 more lines)");
  });
});
