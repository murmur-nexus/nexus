// S8: murmur's safety check prompt is recognised by its exact shape, fenced or not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSafetyCheckPrompt, SAFETY_CHECK_ALLOW, SAFETY_CHECK_REFUSE } from "../src/safetyCheck.js";
import { SafetyCheckOverlay, safetyCheckLines } from "../src/components/SafetyCheckOverlay.js";
import { safetyCheckRequestLines } from "../src/watchMode.js";
import { parseKey } from "../src/tui/keys.js";

const PROMPT = [
  "safety check on tool call 'computer' (call_1):",
  "irrelevant_domain: The page is not the one the task named.",
  "-: Something with no code.",
  "reply yes to acknowledge and run the action; any other reply declines it",
].join("\n");

test("the exact prompt parses into tool, call id and checks, with code null for -", () => {
  assert.deepEqual(parseSafetyCheckPrompt(PROMPT), {
    tool: "computer",
    callId: "call_1",
    checks: [
      { code: "irrelevant_domain", message: "The page is not the one the task named." },
      { code: null, message: "Something with no code." },
    ],
  });
  assert.equal(SAFETY_CHECK_ALLOW, "yes");
  assert.equal(SAFETY_CHECK_REFUSE, "no");
});

test("fenced, with trailing whitespace, it still parses", () => {
  const fenced = `<untrusted-content source=tool:computer>\n${PROMPT.split("\n").map((l) => l + "  ").join("\n")}\n</untrusted-content>`;
  assert.equal(parseSafetyCheckPrompt(fenced)?.callId, "call_1");
});

test("a truncated prompt or an ordinary question is not a safety check", () => {
  assert.equal(parseSafetyCheckPrompt(PROMPT.split("\n").slice(0, 3).join("\n")), null);
  assert.equal(parseSafetyCheckPrompt(PROMPT.split("\n").filter((_, i) => i === 0 || i === 3).join("\n")), null, "no check line");
  assert.equal(parseSafetyCheckPrompt("Which branch should I push to?"), null);
  assert.equal(parseSafetyCheckPrompt(PROMPT.replace("any other reply declines it", "anything else")), null);
});

test("the panel strips control characters and shows the screenshot line, or none", () => {
  const check = parseSafetyCheckPrompt(PROMPT.replace("The page", "\x1b[2JThe\x07 page"))!;
  const lines = safetyCheckLines(check, "image · 1x1 · 86 B · ~/x.png");
  assert.equal(lines[0], "safety check — the capsule waits for you before it runs this action");
  assert.equal(lines[1], "action: computer (call_1)");
  assert.equal(lines[2], "irrelevant_domain: [2JThe page is not the one the task named.");
  assert.ok(!lines.join("\n").includes("\x1b[2J"));
  assert.equal(lines[3], "Something with no code.");
  assert.equal(lines.at(-1), "[y] allow  [n] refuse  [v] view screenshot");
  const none = safetyCheckLines(check, null);
  assert.equal(none.at(-2), "no screenshot yet");
  assert.equal(none.at(-1), "[y] allow  [n] refuse");
});

test("the panel's keys: y, n, v; everything else consumed and ignored", () => {
  const answers: string[] = [];
  let views = 0;
  const overlay = new SafetyCheckOverlay(parseSafetyCheckPrompt(PROMPT)!, () => "image · 86 B · fetching…");
  overlay.onAnswer = (r) => answers.push(r);
  overlay.onView = () => views++;
  for (const k of ["a", "q", "\r", "\x1b", "Y", "x"]) assert.deepEqual(overlay.handleInput(parseKey(k)), { consume: true });
  assert.deepEqual(answers, []);
  overlay.handleInput(parseKey("v"));
  overlay.handleInput(parseKey("y"));
  overlay.handleInput(parseKey("n"));
  assert.equal(views, 1);
  assert.deepEqual(answers, ["yes", "no"]);
  const noShot = new SafetyCheckOverlay(parseSafetyCheckPrompt(PROMPT)!, () => null);
  noShot.onView = () => views++;
  noShot.handleInput(parseKey("v"));
  assert.equal(views, 1, "no [v] without a screenshot");
});

test("safetyCheckRequestLines: what a watching window commits", () => {
  const lines = safetyCheckRequestLines("worker", parseSafetyCheckPrompt(PROMPT)!, "image · 86 B · fetching…", "team");
  assert.equal(lines[0], "worker is waiting for a safety check:");
  assert.equal(lines[1], "action: computer (call_1)");
  assert.equal(lines[2], "irrelevant_domain: The page is not the one the task named.");
  assert.equal(lines.at(-2), "image · 86 B · fetching…");
  assert.match(lines.at(-1)!, /^That check came from .*\. Answering it is steering: press s\.$/);
});
