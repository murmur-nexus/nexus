// The inbox protocol v1 (acff45f7 S3, S11): the code's protocol data is pinned to a literal
// here and to the JSON on the docs page; every option `add` takes is either a structured
// field or left out; the structured form maps onto the shell's flags in a fixed order.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { INBOX_LIMITS, INBOX_PROTOCOL, INBOX_RUNNER_ID, LEFT_OUT_FLAGS, STRUCTURED_FIELDS, readInboxRequest, structuredToArgv } from "../src/triggers/inbox.js";
import { ADD_OPTIONS } from "../src/triggers/parse.js";
import { INBOX_DIR } from "../src/triggers/words.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("S11: the protocol is pinned", () => {
  test("INBOX_PROTOCOL is exactly protocol v1", () => {
    assert.deepEqual(INBOX_PROTOCOL, {
      v: 1,
      folder: ".nexus/triggers/inbox",
      rid: "^[0-9a-f]{16}$",
      files: { requestTmp: "<rid>.tmp", request: "<rid>.json", taken: "<rid>.taken", answerTmp: "<rid>.answer.tmp", answer: "<rid>.answer.json" },
      limits: { requestMaxBytes: 16384, leftoverMaxAgeMs: 60000, requestsPerScan: 8 },
      request: {
        argv: ["v", "argv"],
        ops: {
          add: ["until", "every", "for", "label", "at", "cron", "wake", "scope", "reaches", "onEvent", "card", "transitEvent", "eventCard"],
          list: [],
          show: ["id"],
          cancel: ["id", "yes"],
        },
        leftOut: ["--project", "--workdir"],
      },
      answer: ["v", "exit", "out", "err"],
      exits: { "0": "done", "1": "refused", "2": "usage or malformed" },
    });
    assert.deepEqual(INBOX_LIMITS, INBOX_PROTOCOL.limits);
    assert.equal(INBOX_PROTOCOL.folder, INBOX_DIR.split(path.sep).join("/"));
    assert.equal(INBOX_RUNNER_ID, "inbox");
  });

  test("the docs page holds the same protocol between its markers", () => {
    const page = fs.readFileSync(path.join(root, "docs/content/reference/trigger-inbox.md"), "utf8");
    const m = /<!-- inbox-protocol-v1 -->\n```json\n([\s\S]*?)\n```\n<!-- \/inbox-protocol-v1 -->/.exec(page);
    assert.ok(m, "the page has the protocol block between its markers");
    assert.deepEqual(JSON.parse(m[1]), INBOX_PROTOCOL);
  });

  test("the docs nav lists the page", () => {
    const nav = fs.readFileSync(path.join(root, "docs/mkdocs.yml"), "utf8");
    assert.match(nav, /^\s+- Trigger inbox: reference\/trigger-inbox\.md$/m);
  });
});

describe("S3: fields", () => {
  test("every add option is a structured field or left out, and only --project is left out", () => {
    assert.deepEqual([...LEFT_OUT_FLAGS], ["--project"]);
    for (const option of ADD_OPTIONS) {
      assert.ok(Object.hasOwn(STRUCTURED_FIELDS, option) || LEFT_OUT_FLAGS.includes(option), option);
    }
    assert.equal(STRUCTURED_FIELDS["--"], "until");
    assert.equal(STRUCTURED_FIELDS["--until"], "until");
    assert.equal(STRUCTURED_FIELDS["--yes"], "yes");
    // Each field a structured op takes stands for a flag, and back.
    const fields = new Set(Object.values(STRUCTURED_FIELDS));
    for (const field of INBOX_PROTOCOL.request.ops.add) assert.ok(fields.has(field), field);
  });

  test("structuredToArgv: the fields present, in the fixed flag order", () => {
    assert.deepEqual(
      structuredToArgv({ v: 1, op: "add", until: "u", eventCard: "ec", transitEvent: "te", card: "c", onEvent: "oe", reaches: "r", scope: "s", wake: "w", cron: "cr", at: "a", label: "l", for: "f", every: "e" }),
      ["add", "--every", "e", "--for", "f", "--label", "l", "--at", "a", "--cron", "cr", "--wake", "w", "--scope", "s", "--reaches", "r", "--on-event", "oe", "--card", "c", "--transit-event", "te", "--event-card", "ec", "--until", "u"],
    );
    assert.deepEqual(structuredToArgv({ v: 1, op: "add", until: "true" }), ["add", "--until", "true"]);
    assert.deepEqual(structuredToArgv({ v: 1, op: "list" }), ["list"]);
    assert.deepEqual(structuredToArgv({ v: 1, op: "show", id: "t2" }), ["show", "t2"]);
    assert.deepEqual(structuredToArgv({ v: 1, op: "cancel", id: "t2" }), ["cancel", "t2"]);
    assert.deepEqual(structuredToArgv({ v: 1, op: "cancel", id: "t2", yes: true }), ["cancel", "t2", "--yes"]);
    assert.deepEqual(structuredToArgv({ v: 1, op: "cancel", id: "t2", yes: false }), ["cancel", "t2"]);
  });

  test("readInboxRequest: both forms, and the argv form passed through as given", () => {
    const bytes = (v: unknown) => Buffer.from(JSON.stringify(v));
    assert.deepEqual(readInboxRequest(bytes({ v: 1, argv: ["add", "--", "a", "b"] })), { argv: ["add", "--", "a", "b"] });
    assert.deepEqual(readInboxRequest(bytes({ op: "show", id: "t1", v: 1 })), { argv: ["show", "t1"] });
    assert.deepEqual(readInboxRequest(bytes({ v: 1, op: "show" })), { argv: ["show"] });
  });
});
