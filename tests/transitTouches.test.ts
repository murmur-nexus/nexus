// A card's touch declaration (src/transit/touches.ts): how an entry is
// normalised, every refusal, a touch-list file, and when two entries overlap.
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_TOUCH_ENTRIES,
  MAX_TOUCH_ENTRY_BYTES,
  normalizeTouchEntry,
  overlapOf,
  parseTouchList,
  readStoredTouches,
  storedTouches,
  touchDeclaration,
  touchListRefusal,
  touchesOverlap,
  touchesText,
} from "../src/transit/touches.js";

const GLOBS = "globs are not supported; name a file, or a directory that covers everything under it";

function ok(text: string): string {
  const r = normalizeTouchEntry(text);
  assert.ok(r.ok, `${JSON.stringify(text)} was refused: ${r.ok ? "" : r.why}`);
  return r.entry;
}

function why(text: string): string {
  const r = normalizeTouchEntry(text);
  assert.ok(!r.ok, `${JSON.stringify(text)} was accepted as ${r.ok ? r.entry : ""}`);
  return r.why;
}

test("normalise: trims, strips every leading ./ and one trailing /, keeps case", () => {
  assert.equal(ok("src/cli.rs"), "src/cli.rs");
  assert.equal(ok("  src/cli.rs \t"), "src/cli.rs");
  assert.equal(ok("./src/cli.rs"), "src/cli.rs");
  assert.equal(ok("././src"), "src");
  assert.equal(ok("src/"), "src");
  assert.equal(ok("./docs/"), "docs");
  assert.equal(ok("Src/X.rs"), "Src/X.rs", "case-sensitive, nothing rewritten");
  assert.equal(ok("a b/c d.txt"), "a b/c d.txt", "spaces inside are kept");
  assert.equal(ok(".github/workflows"), ".github/workflows", "a dot-file segment is not a . segment");
});

test("normalise: every refusal names why", () => {
  assert.match(why(""), /empty/);
  assert.match(why("   "), /empty/);
  assert.match(why("./"), /empty/);
  assert.match(why("/etc/passwd"), /absolute/);
  assert.match(why("/"), /absolute/);
  assert.match(why("a//b"), /empty path segment/);
  assert.match(why("src//"), /empty path segment/, "only one trailing / is stripped");
  assert.match(why("."), /"\." or "\.\." segment/);
  assert.match(why("a/./b"), /"\." or "\.\." segment/);
  assert.match(why("../x"), /"\." or "\.\." segment/);
  assert.match(why("a/.."), /"\." or "\.\." segment/);
  assert.match(why("a\0b"), /NUL/);
  assert.equal(why("src/*.rs"), GLOBS);
  assert.equal(why("src/?.rs"), GLOBS);
  assert.equal(why("src/[ab].rs"), GLOBS);
  assert.equal(ok("x".repeat(MAX_TOUCH_ENTRY_BYTES)), "x".repeat(MAX_TOUCH_ENTRY_BYTES));
  assert.match(why("x".repeat(MAX_TOUCH_ENTRY_BYTES + 1)), /longer than 1024 bytes/);
  assert.match(why("é".repeat(513)), /longer than 1024 bytes/, "bytes, not characters");
  assert.equal(ok(`./${"x".repeat(MAX_TOUCH_ENTRY_BYTES)}/`).length, MAX_TOUCH_ENTRY_BYTES, "the limit is after normalising");
});

test("a declaration is sorted and de-duplicated; empty is none; more than 500 entries is refused", () => {
  assert.deepEqual(touchDeclaration(["src/b.rs", "./src/a.rs", "src/a.rs", "src/b.rs/"]), { ok: true, entries: ["src/a.rs", "src/b.rs"] });
  assert.deepEqual(touchDeclaration([]), { ok: true, entries: [] });
  const many = Array.from({ length: MAX_TOUCH_ENTRIES }, (_, i) => `f${i}`);
  assert.equal(touchDeclaration(many).ok, true);
  const tooMany = touchDeclaration([...many, "one-more"]);
  assert.deepEqual(tooMany, { ok: false, why: "501 entries is more than 500" });
  const bad = touchDeclaration(["src/a.rs", "src/*.rs"]);
  assert.deepEqual(bad, { ok: false, why: GLOBS, entry: "src/*.rs" });
  assert.equal(touchListRefusal(bad as Extract<typeof bad, { ok: false }>), `"src/*.rs": ${GLOBS}`);
});

test("parseTouchList: one entry per line, comments and blanks skipped, CRLF read", () => {
  const text = "# the files Plan expects\n\nsrc/cli.rs\n  ./src/lib.rs  \r\n   # indented comment\nsrc/cli.rs\ndocs/\n";
  assert.deepEqual(parseTouchList(text), { ok: true, entries: ["docs", "src/cli.rs", "src/lib.rs"] });
  assert.deepEqual(parseTouchList(""), { ok: true, entries: [] });
  assert.deepEqual(parseTouchList("# nothing\n\n"), { ok: true, entries: [] });
});

test("parseTouchList: the first invalid line refuses the whole list, with its 1-based number", () => {
  const r = parseTouchList("src/a.rs\n# fine\n\n/abs/path\nsrc/*.rs\n");
  assert.equal(r.ok, false);
  assert.ok(!r.ok);
  assert.equal(r.line, 4);
  assert.equal(r.entry, "/abs/path");
  assert.match(r.why, /absolute/);
  assert.equal(touchListRefusal(r), `line 4 "/abs/path": ${r.why}`);
  const glob = parseTouchList("src/*.rs");
  assert.ok(!glob.ok);
  assert.equal(touchListRefusal(glob), `line 1 "src/*.rs": ${GLOBS}`);
  const many = parseTouchList(Array.from({ length: 501 }, (_, i) => `f${i}`).join("\n"));
  assert.deepEqual(many, { ok: false, why: "501 entries is more than 500" });
});

test("touchesOverlap: equal, either a directory above the other; a shared prefix that is not a directory is not", () => {
  assert.equal(touchesOverlap("src/cli.rs", "src/cli.rs"), true);
  assert.equal(touchesOverlap("src", "src/x"), true);
  assert.equal(touchesOverlap("src/x", "src"), true);
  assert.equal(touchesOverlap("src", "src/a/b/c.rs"), true);
  assert.equal(touchesOverlap("src/cli.rs", "src/cli.rsx"), false);
  assert.equal(touchesOverlap("src/cli.rsx", "src/cli.rs"), false);
  assert.equal(touchesOverlap("src", "srcs/x"), false);
  assert.equal(touchesOverlap("Src/x", "src/x"), false, "case-sensitive");
  assert.equal(touchesOverlap("src/a.rs", "src/b.rs"), false);
});

test("overlapOf: the entries of mine that overlap some entry of theirs, sorted", () => {
  assert.deepEqual(overlapOf(["src/c.rs", "src/a.rs", "docs"], ["src/a.rs", "docs/x.md"]), ["docs", "src/a.rs"]);
  assert.deepEqual(overlapOf(["src"], ["src/a.rs", "src/b.rs"]), ["src"]);
  assert.deepEqual(overlapOf(["src/a.rs"], ["src"]), ["src/a.rs"]);
  assert.deepEqual(overlapOf(["src/a.rs"], ["src/b.rs"]), []);
  assert.deepEqual(overlapOf([], ["src"]), []);
  assert.deepEqual(overlapOf(["src"], []), []);
});

test("stored form: a JSON array, NULL for none; NULL and malformed values read as none", () => {
  assert.equal(storedTouches([]), null);
  assert.equal(storedTouches(["a", "b"]), '["a","b"]');
  assert.deepEqual(readStoredTouches('["a","b"]'), ["a", "b"]);
  assert.deepEqual(readStoredTouches(null), []);
  assert.deepEqual(readStoredTouches(""), []);
  assert.deepEqual(readStoredTouches("not json"), []);
  assert.deepEqual(readStoredTouches('{"a":1}'), []);
  assert.deepEqual(readStoredTouches('["a",2,null]'), ["a"]);
});

test("touchesText: joined, none, and at most n then and N more", () => {
  assert.equal(touchesText([]), "none");
  assert.equal(touchesText(["a", "b"]), "a, b");
  assert.equal(touchesText(["a", "b", "c"], 2), "a, b, and 1 more");
});
