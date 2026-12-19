import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  buildCommitAttributionSection,
  COMMIT_ATTRIBUTION_HEADING,
  NEXUS_CO_AUTHOR_LINE,
  reconcileCommitAttribution,
} from "../src/commitAttribution.js";
import { buildInstructionsMd } from "../src/manifestTemplate.js";
import type { ManifestValues } from "../src/manifestTemplate.js";
import { MODEL_TABLE } from "../src/modelTable.js";
import type { ModelChoice } from "../src/modelTable.js";

const SECTION = buildCommitAttributionSection();

function allValues(): { label: string; values: ManifestValues }[] {
  const out: { label: string; values: ManifestValues }[] = [];
  for (const model of Object.keys(MODEL_TABLE) as ModelChoice[]) {
    for (const githubTool of [undefined, { repo: { owner: "acme", name: "widgets" }, version: "0.2.0" }]) {
      out.push({
        label: `${model} githubTool=${githubTool !== undefined}`,
        values: { name: "test-capsule", model, artifactVersions: {}, githubTool },
      });
    }
  }
  return out;
}

describe("the commit-attribution section", () => {
  test("starts with its heading and ends in exactly one newline", () => {
    assert.ok(SECTION.startsWith(`${COMMIT_ATTRIBUTION_HEADING}\n\n`));
    assert.ok(SECTION.endsWith("\n") && !SECTION.endsWith("\n\n"));
    assert.equal(COMMIT_ATTRIBUTION_HEADING, "## Commit attribution");
  });

  test("carries the co-author line verbatim, on its own line and as the last -m", () => {
    assert.equal(NEXUS_CO_AUTHOR_LINE, "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>");
    assert.ok(SECTION.split("\n").some((line) => line.trim() === NEXUS_CO_AUTHOR_LINE));
    assert.ok(SECTION.includes(`-m "${NEXUS_CO_AUTHOR_LINE}"`));
    assert.ok(SECTION.includes("last `-m`"));
  });

  test("says --trailer fails in this capsule", () => {
    assert.ok(SECTION.includes("`--trailer`"));
    assert.match(SECTION, /the commit fails/);
  });

  test("applies only when the developer asks for a commit, and is policy, not the developer's words", () => {
    assert.match(SECTION, /When the developer asks you to commit/);
    assert.match(SECTION, /not something the developer said/);
    assert.match(SECTION, /when you are not committing\s+there is nothing to mention about it/);
  });

  test("holds no tag-like text but the address, no `turns`, and no # but the heading", () => {
    const tags = SECTION.match(/<[^<>\s]+>/g) ?? [];
    assert.ok(tags.length > 0);
    for (const tag of tags) assert.equal(tag, "<nexus@murmur.nexus>");
    assert.doesNotMatch(SECTION, /turns/);
    assert.equal(SECTION.split("#").length - 1, 2, "only the heading's two #");
  });
});

describe("reconcileCommitAttribution", () => {
  test("leaves every wizard-built instructions.md unchanged", () => {
    for (const { label, values } of allValues()) {
      const md = buildInstructionsMd(values);
      const result = reconcileCommitAttribution(md);
      assert.equal(result.changed, false, label);
      assert.equal(result.text, md, label);
    }
  });

  test("puts a removed section back byte-for-byte, and is idempotent", () => {
    for (const { label, values } of allValues()) {
      const md = buildInstructionsMd(values);
      const without = md.replace(`${SECTION}\n`, "");
      assert.notEqual(without, md, label);
      assert.ok(!without.includes(COMMIT_ATTRIBUTION_HEADING), label);
      const once = reconcileCommitAttribution(without);
      assert.equal(once.changed, true, label);
      assert.equal(once.text, md, label);
      const twice = reconcileCommitAttribution(once.text);
      assert.equal(twice.changed, false, label);
      assert.equal(twice.text, once.text, label);
    }
  });

  test("leaves text with the heading alone, a trailing \\r included", () => {
    for (const text of [
      "# x\n\n## Commit attribution\n\nmy own words\n",
      "# x\r\n\r\n## Commit attribution\r\n\r\nmy own words\r\n",
    ]) {
      assert.deepEqual(reconcileCommitAttribution(text), { text, changed: false });
    }
  });

  test("leaves a reworded paragraph that kept the co-author line alone", () => {
    const text = `# x\n\n## Signing\n\nEnd commits with ${NEXUS_CO_AUTHOR_LINE} please.\n\n## Model\n\nSubscription.\n`;
    assert.deepEqual(reconcileCommitAttribution(text), { text, changed: false });
  });

  test("goes before ## Model when there is no git-history heading", () => {
    const result = reconcileCommitAttribution("# test-capsule\n\n## Model\n\nSubscription.\n");
    assert.equal(result.changed, true);
    assert.equal(result.text, `# test-capsule\n\n${SECTION}\n## Model\n\nSubscription.\n`);
  });

  test("goes before the heading after git history, even when ## Model comes first", () => {
    const input = "# x\n\n## Model\n\nm\n\n## The developer's git history\n\nh\n\n## Other\n\no\n";
    assert.equal(
      reconcileCommitAttribution(input).text,
      `# x\n\n## Model\n\nm\n\n## The developer's git history\n\nh\n\n${SECTION}\n## Other\n\no\n`,
    );
  });

  test("goes at the end when git history is the last heading", () => {
    assert.equal(
      reconcileCommitAttribution("# x\n\n## The developer's git history\n\nh\n").text,
      `# x\n\n## The developer's git history\n\nh\n\n${SECTION}`,
    );
  });

  test("is appended to text with neither heading, ending in one newline", () => {
    assert.equal(reconcileCommitAttribution("Be terse.\n").text, `Be terse.\n\n${SECTION}`);
    assert.equal(reconcileCommitAttribution("Be terse.\n\n\n").text, `Be terse.\n\n${SECTION}`);
    assert.equal(reconcileCommitAttribution("Be terse.").text, `Be terse.\n\n${SECTION}`);
  });

  test("an empty file gets just the section", () => {
    assert.deepEqual(reconcileCommitAttribution(""), { text: SECTION, changed: true });
  });

  test("keeps a missing final newline missing when inserting before a heading", () => {
    assert.equal(
      reconcileCommitAttribution("# x\n\n## Model\n\nSubscription.").text,
      `# x\n\n${SECTION}\n## Model\n\nSubscription.`,
    );
  });

  test("adds the blank line a heading right after content lacked", () => {
    assert.equal(reconcileCommitAttribution("# x\nintro\n## Model\nm\n").text, `# x\nintro\n\n${SECTION}\n## Model\nm\n`);
  });

  test("uses \\r\\n for the inserted lines when the file does", () => {
    const crlf = (s: string): string => s.replace(/\n/g, "\r\n");
    const input = crlf("# test-capsule\n\n## Model\n\nSubscription.\n");
    const result = reconcileCommitAttribution(input);
    assert.equal(result.text, crlf(`# test-capsule\n\n${SECTION}\n## Model\n\nSubscription.\n`));
    assert.ok(!/[^\r]\n/.test(result.text), "no bare \\n");
    assert.equal(reconcileCommitAttribution(result.text).changed, false);

    for (const { label, values } of allValues()) {
      const md = crlf(buildInstructionsMd(values));
      const without = md.replace(crlf(`${SECTION}\n`), "");
      assert.equal(reconcileCommitAttribution(without).text, md, label);
    }
  });
});
