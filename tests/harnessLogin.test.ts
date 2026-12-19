import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { findHarnessLoginFailure, harnessLoginFailureLines, HARNESS_TURN_FAILED_CODE } from "../src/harnessLogin.js";
import { MODEL_TABLE, SUBSCRIPTION_MODEL_CHOICE } from "../src/modelTable.js";
import type { ModelTableEntry, ProcessModelEntry } from "../src/modelTable.js";
import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";

const NOT_LOGGED_IN = "error[E-RUN-033]: the harness turn failed (harness-error): Not logged in · Please run /login";
const subscription = MODEL_TABLE[SUBSCRIPTION_MODEL_CHOICE] as ProcessModelEntry;

const acme = {
  transport: "process",
  label: "Acme",
  driverArtifact: "acme/driver-acme" as typeof DEFAULT_ARTIFACTS.driverClaudeCode,
  harnessBinary: "acme",
  loginCommand: "acme auth login",
  notLoggedInText: "please authenticate",
  harnessNeeds: { paths: [], hosts: [] },
} satisfies ProcessModelEntry;
const acmeTable: Readonly<Record<string, ModelTableEntry>> = { acme };

describe("findHarnessLoginFailure", () => {
  test("the code it keys on is the harness-turn-failed code", () => {
    assert.equal(HARNESS_TURN_FAILED_CODE, "E-RUN-033");
  });

  test("recognises the Claude Code not-logged-in reason as the subscription entry", () => {
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN), subscription);
  });

  test("matches the text case-insensitively", () => {
    assert.equal(findHarnessLoginFailure("error[E-RUN-033]: the harness turn failed (harness-error): not logged in"), subscription);
    assert.equal(findHarnessLoginFailure("error[E-RUN-033]: NOT LOGGED IN"), subscription);
  });

  test("leaves every other E-RUN-033 kind alone", () => {
    for (const reason of [
      "error[E-RUN-033]: the harness turn failed (max-turns): the harness stopped after 40 turns",
      "error[E-RUN-033]: the harness turn failed (quota): usage limit reached",
      "error[E-RUN-033]: the harness turn failed (auth): Invalid API key · Fix external API key",
    ]) {
      assert.equal(findHarnessLoginFailure(reason), undefined, reason);
    }
  });

  test("needs the code: Not logged in under another code, or none, is not recognised", () => {
    assert.equal(findHarnessLoginFailure("error[E-RUN-034]: Not logged in · Please run /login"), undefined);
    assert.equal(findHarnessLoginFailure("Not logged in · Please run /login"), undefined);
    // The code must be a whole token, not part of a longer one.
    assert.equal(findHarnessLoginFailure("error[E-RUN-0331]: Not logged in"), undefined);
  });

  test("matches the capsule's driver, with or without a version", () => {
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, "murmur/driver-claude-code"), subscription);
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, "murmur/driver-claude-code@1.2.3"), subscription);
  });

  test("a driver nexus has no entry for never gets another harness's login command", () => {
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, "acme/driver-other"), undefined);
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, DEFAULT_ARTIFACTS.driverAnthropic), undefined);
  });

  test("with no driver named, the text alone decides", () => {
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, undefined), subscription);
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, ""), subscription);
  });

  test("a second harness is recognised from a table entry alone", () => {
    const reason = "error[E-RUN-033]: the harness turn failed (harness-error): Please authenticate first";
    assert.equal(findHarnessLoginFailure(reason, undefined, acmeTable), acme);
    assert.equal(findHarnessLoginFailure(reason, "acme/driver-acme@0.1.0", acmeTable), acme);
    assert.equal(findHarnessLoginFailure(reason, "murmur/driver-claude-code", acmeTable), undefined);
    // Each harness's own text: Claude Code's reason means nothing to the acme entry.
    assert.equal(findHarnessLoginFailure(NOT_LOGGED_IN, undefined, acmeTable), undefined);
    // The default table has no entry for acme's text.
    assert.equal(findHarnessLoginFailure(reason), undefined);
  });
});

describe("harnessLoginFailureLines", () => {
  for (const entry of [subscription, acme]) {
    test(`words the ${entry.label} failure from its entry`, () => {
      const { headline, guidance } = harnessLoginFailureLines(entry, "session-abcdef0123456789");
      assert.equal(headline, "the harness inside the capsule could not find a login");
      assert.equal(guidance.length, 2);
      assert.equal(
        guidance[0],
        `If \`${entry.harnessBinary}\` works in your terminal, the capsule could not reach that login. That is a bug: report it with session session-abcdef0123456789.`,
      );
      assert.equal(guidance[1], `Otherwise run \`${entry.loginCommand}\` in a terminal, then send the message again.`);
      for (const line of [headline, ...guidance]) assert.ok(!line.includes("/login"), line);
    });

    test(`${entry.label}: with no session id, the bug report needs none`, () => {
      for (const sessionId of [undefined, ""]) {
        const { guidance } = harnessLoginFailureLines(entry, sessionId);
        assert.ok(guidance[0].endsWith("That is a bug: report it."), guidance[0]);
        assert.ok(!guidance[0].includes("session"), guidance[0]);
      }
    });
  }

  test("names claude only because the subscription entry does", () => {
    const { guidance } = harnessLoginFailureLines(acme, undefined);
    assert.ok(guidance.every((line) => !line.includes("claude")));
    assert.match(guidance[0], /`acme`/);
    assert.match(guidance[1], /`acme auth login`/);
  });
});
