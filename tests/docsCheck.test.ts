// scripts/docs-check-lib.mjs: the links, anchors and `nexus transit` command names in the docs.
// Unit cases on scratch folders, then the same check over this repository, so a broken link or a
// removed command named in a live doc fails npm test.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  anchorsOf,
  checkCommandNames,
  checkLinks,
  docFileSets,
  formatReport,
  slugGithub,
  slugMkdocs,
} from "../scripts/docs-check-lib.mjs";
import { hasTransitCommand } from "../src/transit/usage.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const scratch: string[] = [];
after(() => {
  for (const dir of scratch) fs.rmSync(dir, { recursive: true, force: true });
});

/** A scratch repository holding `files` (path → text). */
function repo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-docs-check-"));
  scratch.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

const at = (dir: string, rel: string) => path.join(dir, rel);

test("slugMkdocs and slugGithub follow mkdocs' toc and GitHub", () => {
  assert.equal(slugMkdocs("What `mv`, `rerun` and `delete` do to the card's workspace"), "what-mv-rerun-and-delete-do-to-the-cards-workspace");
  assert.equal(slugGithub("What `mv`, `rerun` and `delete` do to the card's workspace"), "what-mv-rerun-and-delete-do-to-the-cards-workspace");
  assert.equal(slugMkdocs("The `min_nexus_version` key"), "the-min_nexus_version-key");
  assert.equal(slugGithub("The `min_nexus_version` key"), "the-min_nexus_version-key");
  assert.equal(slugMkdocs("Board copy — S1: a *stopped* board"), "board-copy-s1-a-stopped-board");
  assert.equal(slugGithub("Board copy — S1: a *stopped* board"), "board-copy--s1-a-stopped-board");
  assert.equal(slugMkdocs("See [the tool](x.md) <em>now</em>"), "see-the-tool-now");
});

test("a link to a missing file and to a missing anchor are findings, each on its line", () => {
  const dir = repo({
    "docs/content/index.md": "# Home\n\nSee [gone](nope.md).\n\nAnd [bad](page.md#no-such-heading).\n",
    "docs/content/page.md": "# Page\n\n## A heading\n",
  });
  const r = checkLinks(dir, [at(dir, "docs/content/index.md")]);
  assert.equal(r.links, 2);
  assert.equal(r.anchored, 1);
  assert.deepEqual(
    r.broken.map((f) => [f.line, f.text, f.why]),
    [
      [3, "nope.md", "no such file"],
      [5, "page.md#no-such-heading", "no anchor #no-such-heading in docs/content/page.md"],
    ],
  );
});

test("an anchor matches in either slug style, with inline code, underscores and repeated headings", () => {
  const dir = repo({
    "a.md": [
      "# Title",
      "## The `min_nexus_version` key",
      "## Board copy — S1",
      "## Repeat",
      "## Repeat",
      "## Repeat",
      "```markdown",
      "## Not a heading",
      "```",
    ].join("\n"),
    "b.md": [
      "[k](a.md#the-min_nexus_version-key)",
      "[mk](a.md#board-copy-s1) [gh](a.md#board-copy--s1)",
      "[r0](a.md#repeat) [r1](a.md#repeat_1) [r2](a.md#repeat-2)",
      "[fenced](a.md#not-a-heading)",
    ].join("\n"),
  });
  const anchors = anchorsOf(at(dir, "a.md"));
  for (const a of ["the-min_nexus_version-key", "board-copy-s1", "board-copy--s1", "repeat", "repeat_1", "repeat_2", "repeat-1", "repeat-2"]) {
    assert.ok(anchors.has(a), a);
  }
  const r = checkLinks(dir, [at(dir, "b.md")]);
  assert.equal(r.links, 7);
  assert.deepEqual(r.broken.map((f) => [f.line, f.text]), [[4, "a.md#not-a-heading"]]);
});

test("an explicit {#id} and an <a id> or <a name> are anchors", () => {
  const dir = repo({
    "a.md": '## Shown title {#custom-id}\n\n<a id="here"></a>\n\n<a name="there"></a>\n',
    "b.md": "[1](a.md#custom-id) [2](a.md#here) [3](a.md#there) [4](a.md#shown-title)\n",
  });
  const r = checkLinks(dir, [at(dir, "b.md")]);
  assert.equal(r.anchored, 4);
  assert.deepEqual(r.broken, []);
});

test("a link into this repository on GitHub is checked as a file of the checkout", () => {
  const dir = repo({
    "docs/content/spec.md": "# Spec\n\n## Kept\n",
    "docs/content/ref.md": [
      "[ok](https://github.com/murmur-nexus/nexus/blob/main/docs/content/spec.md)",
      "[anchor](https://github.com/murmur-nexus/nexus/blob/main/docs/content/spec.md#kept)",
      "[gone](https://github.com/murmur-nexus/nexus/blob/main/docs/content/moved-away.md)",
    ].join("\n"),
  });
  const r = checkLinks(dir, [at(dir, "docs/content/ref.md")]);
  assert.equal(r.links, 3);
  assert.deepEqual(
    r.broken.map((f) => [f.line, f.why]),
    [[3, "no such file"]],
  );
});

test("links in fenced code, in inline code, external URLs and {{ placeholders are not followed", () => {
  const dir = repo({
    "a.md": [
      "```text",
      "[x](missing-in-fence.md)",
      "```",
      "  ~~~",
      "  [y](missing-in-tilde-fence.md)",
      "  ~~~",
      "Inline `[z](missing-in-code.md)` stays code.",
      "[ext](https://example.com/x) [mail](mailto:a@b.c) [other](https://github.com/someone/else/blob/main/x.md)",
      "[tpl]({{ v.page }}/x.md)",
      "[same](#top) [ref]: also-missing-not-a-def",
      "",
      "[def]: missing-def.md",
      "# Top",
    ].join("\n"),
  });
  const r = checkLinks(dir, [at(dir, "a.md")]);
  assert.deepEqual(r.broken.map((f) => [f.line, f.text]), [[12, "missing-def.md"]]);
  assert.equal(r.links, 2);
});

test("an unknown nexus transit word is a finding, alone and inside a|b; a message prefix is not counted", () => {
  const dir = repo({
    "a.md": [
      "Run `nexus transit status` or nexus transit frobnicate.",
      "`nexus transit retry|wibble <card>`",
      "It prints `nexus transit tool: listening` and `nexus transit <command>` and `nexus transit --help`.",
      "```",
      "nexus transit inside-a-fence",
      "```",
    ].join("\n"),
  });
  const known = new Set(["status", "retry"]);
  const r = checkCommandNames([at(dir, "a.md")], (w) => known.has(w));
  assert.equal(r.names, 4);
  assert.deepEqual(
    r.unknown.map((f) => [f.line, f.text, f.why]),
    [
      [1, "nexus transit frobnicate", "not a nexus transit command"],
      [2, "nexus transit wibble", "not a nexus transit command"],
    ],
  );
});

test("formatReport prints the summary, one line per finding relative to the root, and the count", () => {
  const dir = repo({ "README.md": "[gone](nope.md)\n" });
  const sets = docFileSets(dir);
  assert.deepEqual(sets, { live: [at(dir, "README.md")] });
  const links = checkLinks(dir, sets.live);
  const names = checkCommandNames(sets.live, () => true);
  assert.equal(
    formatReport({ root: dir, sets, links, names }),
    "docs check: 1 files, 1 links (0 with an anchor), 0 nexus transit command names\n" +
      "README.md:1: nope.md: no such file\n" +
      "broken: 1\n",
  );
});

test("docFileSets reads the live docs, and never docs/site", () => {
  const sets = docFileSets(ROOT);
  const rel = (files: string[]) => files.map((f) => path.relative(ROOT, f));
  const live = rel(sets.live);
  for (const f of ["README.md", "presets/transit/README.md", "docs/README.md", "docs/content/index.md", "docs/content/includes/abbreviations.md"]) {
    assert.ok(live.includes(f), f);
  }
  for (const f of live) {
    assert.ok(!/(^|\/)(site|node_modules|dist|\.nexus)\//.test(f), f);
  }
});

test("this repository's docs: every link and anchor resolves", () => {
  const sets = docFileSets(ROOT);
  const r = checkLinks(ROOT, sets.live);
  assert.deepEqual(r.broken.map((f) => `${path.relative(ROOT, f.file)}:${f.line}: ${f.text}: ${f.why}`), []);
  assert.ok(r.links > 100, `followed ${r.links} links`);
});

test("this repository's live docs name only nexus transit commands nexus has", () => {
  const r = checkCommandNames(docFileSets(ROOT).live, hasTransitCommand);
  assert.deepEqual(r.unknown.map((f) => `${path.relative(ROOT, f.file)}:${f.line}: ${f.text}`), []);
  assert.ok(r.names > 50, `found ${r.names} names`);
});

test("the docs site does not name internal docs folders", () => {
  const site = docFileSets(ROOT).live.filter((f) => f.startsWith(path.join(ROOT, "docs", "content") + path.sep));
  assert.ok(site.length > 10, `read ${site.length} site pages`);
  for (const f of site) {
    assert.ok(!/docs\/(adr|archive|transit)\b/.test(fs.readFileSync(f, "utf8")), path.relative(ROOT, f));
  }
});
