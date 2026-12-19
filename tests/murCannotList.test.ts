import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  MurBinaryNotFoundError,
  MurCommandNotServedError,
  MurListingError,
  SessionNotFoundError,
  type MurCommandNotServedReason,
} from "murmur-sdk-ts";

import * as murCannotList from "../src/murCannotList.js";
import { murCannotListLines } from "../src/murCannotList.js";

const RERUN = "nexus --resume";

const onPath = ["To use one, put its directory first on $PATH:", `  PATH=<directory holding that mur>:$PATH ${RERUN}`];
const needsPs = ["Nexus needs a mur that serves `mur ps --json` at schema 1.", ...onPath];
const needsAny = ["Nexus needs a mur whose `mur version --json` lists the commands nexus runs.", ...onPath];

const notServed = (
  reason: MurCommandNotServedReason,
  found?: { served?: number; murVersion?: string; detail?: string },
): MurCommandNotServedError => new MurCommandNotServedError("/m", "$PATH", "mur ps --json", reason, found);

/** The rows another `mur` first on $PATH cures: no mur, or one that does not say it serves the command. */
const onPathCases: Array<[name: string, err: Error, lines: string[]]> = [
  ["no mur on $PATH", new MurBinaryNotFoundError(), ["There is no mur on $PATH.", ...needsAny]],
  [
    "a named mur that is not executable",
    new MurBinaryNotFoundError("/opt/gone/mur"),
    ["There is no usable mur at /opt/gone/mur: it is not an executable file.", ...needsAny],
  ],
  [
    "a mur that gave no version report",
    notServed("no-version-report", { detail: "exit 2" }),
    [
      "The mur on $PATH, /m, gave no `mur version --json` report, so it does not say whether it serves `mur ps --json`.",
      ...needsPs,
    ],
  ],
  [
    "a mur whose report has no commands map",
    notServed("no-commands-map", { murVersion: "nexus-stub" }),
    [
      "The mur on $PATH, /m (mur_version nexus-stub), has no `commands` map in its `mur version --json`, so it does not say whether it serves `mur ps --json`.",
      ...needsPs,
    ],
  ],
  [
    "a mur whose map does not list the command",
    notServed("not-in-map"),
    ["The mur on $PATH, /m, does not serve `mur ps --json`: its `mur version --json` does not list it.", ...needsPs],
  ],
  [
    "a mur that serves the command at another schema",
    notServed("other-schema", { served: 2 }),
    ["The mur on $PATH, /m, serves `mur ps --json` at schema 2, and nexus reads schema 1.", ...needsPs],
  ],
  [
    "a mur passed by the caller",
    new MurCommandNotServedError("/m", "passed by the caller", "mur ps --json", "not-in-map"),
    ["The mur, /m, does not serve `mur ps --json`: its `mur version --json` does not list it.", ...needsPs],
  ],
];

const cases: Array<[name: string, err: Error, lines: string[]]> = [
  ...onPathCases,
  [
    "a served command that clap refuses with exit 2",
    new MurListingError(
      "/m",
      "mur ps --json",
      "mur refused",
      2,
      "error: unexpected argument '--json' found\n\nUsage: mur ps [OPTIONS]",
    ),
    ["The mur on $PATH, /m, could not answer `mur ps --json` (exit 2).", "  error: unexpected argument '--json' found"],
  ],
  [
    "a mur that refuses with an E- code",
    new MurListingError("/m", "mur trace list --json", "mur refused", 1, "error[E-TRC-001]: x\n  hint: y"),
    ["The mur on $PATH, /m, could not answer `mur trace list --json` (exit 1, E-TRC-001).", "  error[E-TRC-001]: x"],
  ],
  [
    "a mur with no exit status and nothing on stderr",
    new MurListingError("/m", "mur ps --json", "killed", null, ""),
    ["The mur on $PATH, /m, could not answer `mur ps --json` (no exit status)."],
  ],
];

describe("murCannotListLines", () => {
  for (const [name, err, lines] of cases) {
    test(`${name}: the exact lines`, () => {
      assert.deepEqual(murCannotListLines(err, RERUN), lines);
    });
  }

  test("the module exports exactly its two functions", () => {
    assert.deepEqual(Object.keys(murCannotList).sort(), ["cannotListMessage", "murCannotListLines"]);
  });

  test("every reason the SDK gives is worded, each ending with how to put another mur first on $PATH", () => {
    const reasons: Record<MurCommandNotServedReason, true> = {
      "no-version-report": true,
      "no-commands-map": true,
      "not-in-map": true,
      "other-schema": true,
    };
    for (const reason of Object.keys(reasons) as MurCommandNotServedReason[]) {
      const lines = murCannotListLines(notServed(reason, { served: 2 }), RERUN);
      assert.ok(lines, reason);
      assert.deepEqual(lines.slice(1), needsPs, reason);
    }
  });

  test("anything but mur's three failures is not nexus's to explain", () => {
    for (const err of [new TypeError("x"), new SessionNotFoundError("ctx_a"), new Error("x")]) {
      assert.equal(murCannotListLines(err, RERUN), undefined, String(err));
    }
  });

  test("no line names murBinary, a branch, a release or a version, and none carries the SDK's message, a stack or ANSI codes", () => {
    for (const [name, err] of cases) {
      const lines = murCannotListLines(err, RERUN);
      assert.ok(lines, name);
      for (const line of lines) {
        assert.ok(!line.includes("murBinary"), line);
        assert.ok(!/\bmain\b/.test(line), line);
        assert.ok(!/release/i.test(line), line);
        assert.ok(!/\d+\.\d+/.test(line), line);
        assert.ok(!line.includes("failed (binary:"), line);
        assert.ok(!/^\s+at /.test(line), line);
        assert.ok(!line.includes(err.message), line);
        assert.ok(!/\x1b\[/.test(line), line);
      }
    }
  });

  test("a coloured first stderr line reaches the user without its escape codes", () => {
    const err = new MurListingError("/m", "mur trace rm --json", "mur refused", 1, "\x1b[31merror[E-RUN-024]\x1b[0m: busy");
    assert.deepEqual(murCannotListLines(err, RERUN)?.[1], "  error[E-RUN-024]: busy");
  });
});
