// The text of a skill sent to the capsule: argument substitution, the `!` check, and
// the wrapped message, compared exactly.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import {
  expandSkillBody,
  hasBangLines,
  skillInvocationMessage,
  splitSkillArguments,
} from "../src/skillInvocation.js";

const expand = (body: string, argumentText: string, skillDir?: string) =>
  expandSkillBody(body, { argumentText, ...(skillDir !== undefined ? { skillDir } : {}) });

describe("S2: expandSkillBody", () => {
  test("$ARGUMENTS is the argument text as typed", () => {
    assert.equal(expand("Say $ARGUMENTS", "a  b"), "Say a  b");
  });

  test("$N counts from 0, and quotes hold whitespace", () => {
    assert.equal(expand("$0 then $1, $2.", 'banana "big apple"'), "banana then big apple, .");
  });

  test("$ARGUMENTS[N] is the Nth argument", () => {
    assert.equal(expand("$ARGUMENTS[1]", "x y"), "y");
  });

  test("a body with no argument placeholder gets the arguments appended", () => {
    assert.equal(expand("Plain body", "banana"), "Plain body\n\nARGUMENTS: banana");
  });

  test("and no arguments leaves it unchanged", () => {
    assert.equal(expand("Plain body", ""), "Plain body");
  });

  test("a missing argument is empty, and nothing is appended when a placeholder was used", () => {
    assert.equal(expand("Use $1", ""), "Use ");
  });

  test("a substituted value is never scanned again", () => {
    assert.equal(expand("$0", "'$1 ${CLAUDE_SKILL_DIR}'"), "$1 ${CLAUDE_SKILL_DIR}");
  });

  test("digits are greedy: $10 is the eleventh argument", () => {
    const args = Array.from({ length: 11 }, (_, i) => `a${i}`).join(" ");
    assert.equal(expand("$10", args), "a10");
  });

  test("the folder placeholders become the skill's folder when it is given, and stay as written otherwise", () => {
    const body = "Read ${CLAUDE_SKILL_DIR}/x and {baseDir}/y";
    assert.equal(expand(body, "", "/w/.nexus/sent/claude/x"), "Read /w/.nexus/sent/claude/x/x and /w/.nexus/sent/claude/x/y");
    assert.equal(expand(body, ""), body);
  });

  test("a folder placeholder is not an argument placeholder", () => {
    assert.equal(expand("In {baseDir}", "go", "/d"), "In /d\n\nARGUMENTS: go");
  });

  test("named arguments and the session id are left alone", () => {
    assert.equal(expand("$name in ${CLAUDE_SESSION_ID}", ""), "$name in ${CLAUDE_SESSION_ID}");
  });
});

describe("splitSkillArguments", () => {
  test("splits on whitespace outside quotes and removes the quotes", () => {
    assert.deepEqual(splitSkillArguments('a "b c" \'d e\' f'), ["a", "b c", "d e", "f"]);
  });

  test("an empty quoted argument is kept; nothing gives no arguments", () => {
    assert.deepEqual(splitSkillArguments('a "" b'), ["a", "", "b"]);
    assert.deepEqual(splitSkillArguments(""), []);
  });
});

describe("hasBangLines", () => {
  test("a line whose first non-blank character is !, or an inline !`", () => {
    assert.equal(hasBangLines("!git status"), true);
    assert.equal(hasBangLines("first\n   ! indented"), true);
    assert.equal(hasBangLines("Inline: !`date`"), true);
  });

  test("an exclamation inside a line is not one", () => {
    assert.equal(hasBangLines("Hello! World!"), false);
    assert.equal(hasBangLines(""), false);
  });
});

describe("skillInvocationMessage", () => {
  const base = { line: "/hello banana · claude", name: "hello", source: "claude", argumentText: "banana" };

  test("placed: the folder is named", () => {
    assert.equal(
      skillInvocationMessage({ ...base, body: "Reply banana", folder: { kind: "placed", dir: "/w/.nexus/sent/claude/hello" } }),
      [
        "/hello banana · claude",
        "",
        'The person invoked the skill "hello" (from claude) in nexus. Carry out its instructions, which follow between the marker lines.',
        "Arguments: banana",
        "Skill folder: /w/.nexus/sent/claude/hello",
        "",
        "--- begin skill hello ---",
        "Reply banana",
        "--- end skill hello ---",
      ].join("\n"),
    );
  });

  test("unavailable, with ! lines", () => {
    assert.equal(
      skillInvocationMessage({ ...base, body: "!git status\nThen say banana.", folder: { kind: "unavailable" } }),
      [
        "/hello banana · claude",
        "",
        'The person invoked the skill "hello" (from claude) in nexus. Carry out its instructions, which follow between the marker lines.',
        "Arguments: banana",
        "Skill folder: not available to you; paths in the instructions that point into it cannot be read.",
        'Lines starting with "!" were not run.',
        "",
        "--- begin skill hello ---",
        "!git status",
        "Then say banana.",
        "--- end skill hello ---",
      ].join("\n"),
    );
  });

  test("none, no arguments: no folder line and no blank left behind", () => {
    assert.equal(
      skillInvocationMessage({ ...base, line: "/hello · claude", argumentText: "", body: "\nJust this.\n", folder: { kind: "none" } }),
      [
        "/hello · claude",
        "",
        'The person invoked the skill "hello" (from claude) in nexus. Carry out its instructions, which follow between the marker lines.',
        "Arguments: none",
        "",
        "--- begin skill hello ---",
        "Just this.",
        "--- end skill hello ---",
      ].join("\n"),
    );
  });

  test("none, with an inline ! command", () => {
    assert.equal(
      skillInvocationMessage({ ...base, body: "Today is !`date`", folder: { kind: "none" } }),
      [
        "/hello banana · claude",
        "",
        'The person invoked the skill "hello" (from claude) in nexus. Carry out its instructions, which follow between the marker lines.',
        "Arguments: banana",
        'Lines starting with "!" were not run.',
        "",
        "--- begin skill hello ---",
        "Today is !`date`",
        "--- end skill hello ---",
      ].join("\n"),
    );
  });

  test("no tags in what nexus adds", () => {
    const text = skillInvocationMessage({ ...base, body: "x", folder: { kind: "unavailable" } });
    assert.doesNotMatch(text.replace("x", ""), /<[a-z/][^>]*>/i);
  });
});
