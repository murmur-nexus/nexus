// Stopping a whole team runs exactly `<mur> stop <frm_id>` with the first mur on $PATH,
// and reports what it said — or that there is no mur, and what is needed. `mur stop`
// prints text for people, so `mur version --json` lists no key for it, and no command is
// looked up first: a mur that cannot stop a team says so itself.
import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { MurBinaryNotFoundError } from "murmur-sdk-ts";
import { formationStopReport, stopFormation } from "../src/formationStop.js";
import { installMurStub, NO_COMMANDS_MAP, type InstalledMurStub } from "./support/murStub.js";
import { formationId } from "./support/capsuleRecord.js";

const FRM = formationId("9");
const HEADLINE = `Nexus cannot stop team ${FRM}: it stops a team with mur stop, and cannot use the mur on $PATH.`;
const ESC = /\x1b/;
const NEEDS = "Nexus needs a mur whose `mur version --json` lists the commands nexus runs.";

let stubs: InstalledMurStub[] = [];
afterEach(() => {
  for (const stub of stubs.splice(0).reverse()) stub.restore();
});
function stub(opts: Parameters<typeof installMurStub>[0]): InstalledMurStub {
  const s = installMurStub(opts);
  stubs.push(s);
  return s;
}

describe("S5: stopFormation runs mur stop <frm_id>, and says which mur could not", () => {
  test("exit 0: stopped, with mur's lines indented, and exactly `stop <frm_id>` run", async () => {
    const s = stub({
      commands: {
        stop: {
          exit: 0,
          stdout: `stopped:  ${FRM}\nlauncher: pid 41, SIGTERM\nmember:   ses_a  demo-lead@0.1.0  formation_ended\n`,
        },
      },
    });
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, true);
    assert.deepEqual(report.lines, [
      `mur stop ended team ${FRM}. It said:`,
      `  stopped:  ${FRM}`,
      "  launcher: pid 41, SIGTERM",
      "  member:   ses_a  demo-lead@0.1.0  formation_ended",
    ]);
    assert.notEqual(report.notRunning, true);
    assert.deepEqual(s.calls(), [["stop", FRM]], "nothing else is run");
  });

  test("exit 1 with the formation-shaped E-RUN-024: not stopped, with the code and message", async () => {
    // cli.md#mur-stop-formation documents this message and no hint.
    stub({
      commands: {
        stop: {
          exit: 1,
          stderr: `error[E-RUN-024]: formation ${FRM} could not be ended: 1 of its members were still running 25 seconds later: ses_b\n`,
        },
      },
    });
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, false);
    assert.deepEqual(report.lines, [
      `mur stop could not end team ${FRM} (exit 1). It said:`,
      `  E-RUN-024: formation ${FRM} could not be ended: 1 of its members were still running 25 seconds later: ses_b`,
    ]);
    assert.notEqual(report.notRunning, true, "E-RUN-024 is a team that could not be ended, not one that had gone");
  });

  test("exit 1 with murmur's documented E-RUN-024 example: the code, message and hint", async () => {
    // diagnostics.md#e-run-024, verbatim.
    stub({
      commands: {
        stop: {
          exit: 1,
          stderr:
            "error[E-RUN-024]: ses_019f01a940ce7761854e768ecbe3d399 could not be ended: SIGTERM to pid 48213 was refused: Operation not permitted (os error 1)\n" +
            "  hint: the capsule is still running and its record is kept; the process may belong to another user\n",
        },
      },
    });
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, false);
    assert.deepEqual(report.lines, [
      `mur stop could not end team ${FRM} (exit 1). It said:`,
      "  E-RUN-024: ses_019f01a940ce7761854e768ecbe3d399 could not be ended: SIGTERM to pid 48213 was refused: Operation not permitted (os error 1)",
      "  hint: the capsule is still running and its record is kept; the process may belong to another user",
    ]);
    assert.notEqual(report.notRunning, true);
  });

  test("the stub's own default is E-RUN-022, reported the same way, and marked not running", async () => {
    stub({});
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, false);
    assert.deepEqual(report.lines, [
      `mur stop could not end team ${FRM} (exit 1). It said:`,
      `  E-RUN-022: no member of formation ${FRM} is running on this machine`,
    ]);
    assert.equal(report.notRunning, true);
  });

  test("exit 1 with no diagnostic: the first stderr line", async () => {
    stub({ commands: { stop: { exit: 1, stderr: "\nboom\nmore\n" } } });
    const report = await stopFormation(FRM);
    assert.deepEqual(report.lines, [`mur stop could not end team ${FRM} (exit 1). It said:`, "  boom"]);
    assert.notEqual(report.notRunning, true);
  });

  test("a mur with no commands map is still asked to stop, and nothing else is run", async () => {
    const s = stub({ ...NO_COMMANDS_MAP, commands: { stop: { exit: 0, stdout: "stopped\n" } } });
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, true);
    assert.deepEqual(report.lines, [`mur stop ended team ${FRM}. It said:`, "  stopped"]);
    assert.deepEqual(s.calls(), [["stop", FRM]]);
  });

  test("a mur without a stop says so itself, and nexus shows what it said", async () => {
    stub({ commands: { stop: { exit: 2, stderr: "error: unrecognized subcommand 'stop'\n\nUsage: mur <COMMAND>\n" } } });
    const report = await stopFormation(FRM);
    assert.equal(report.stopped, false);
    assert.deepEqual(report.lines, [
      `mur stop could not end team ${FRM} (exit 2). It said:`,
      "  error: unrecognized subcommand 'stop'",
    ]);
  });

  test("no mur on $PATH at all", async () => {
    const empty = mkdtempSync(path.join(tmpdir(), "nexus-no-mur-"));
    const before = process.env.PATH;
    process.env.PATH = empty;
    try {
      const report = await stopFormation(FRM);
      assert.equal(report.stopped, false);
      assert.deepEqual(report.lines, [
        HEADLINE,
        "There is no mur on $PATH.",
        NEEDS,
        "To use one, put its directory first on $PATH:",
        `  PATH=<directory holding that mur>:$PATH nexus --formation ${FRM}`,
      ]);
    } finally {
      process.env.PATH = before;
      rmSync(empty, { recursive: true, force: true });
    }
  });

  test("escape sequences mur printed are stripped", async () => {
    stub({ commands: { stop: { exit: 0, stdout: `\x1b[1mstopped:\x1b[0m  ${FRM}\n\x1b]8;;https://x\x07link\x1b]8;;\x07\n` } } });
    const report = await stopFormation(FRM);
    assert.deepEqual(report.lines, [`mur stop ended team ${FRM}. It said:`, `  stopped:  ${FRM}`, "  link"]);
    for (const line of report.lines) assert.doesNotMatch(line, ESC, JSON.stringify(line));
  });

  test("never rejects, even for a passed binary that does not exist", async () => {
    const report = await stopFormation(FRM, { murBinary: "/nonexistent/mur" });
    assert.equal(report.stopped, false);
    assert.equal(report.lines[0], HEADLINE);
    assert.equal(report.lines[1], "There is no usable mur at /nonexistent/mur: it is not an executable file.");
    assert.equal(report.lines[2], NEEDS);
  });
});

describe("S5: formationStopReport on hand-built outcomes", () => {
  test("killed by a signal", () => {
    const report = formationStopReport(FRM, { kind: "ran", code: null, signal: "SIGTERM", stdout: `stopped:  ${FRM}\n`, stderr: "" });
    assert.deepEqual(report, {
      stopped: false,
      lines: [`mur stop could not end team ${FRM} (killed by SIGTERM). It said:`, `  stopped:  ${FRM}`],
    });
  });

  test("a non-zero exit keeps mur's stdout before its errors; escapes go from stderr too", () => {
    const report = formationStopReport(FRM, {
      kind: "ran",
      code: 1,
      signal: null,
      stdout: `stopped:  ${FRM}\nmember:   ses_b  demo-worker@0.1.0  still running\n`,
      stderr: `\x1b[31merror[E-RUN-024]\x1b[0m: formation ${FRM} could not be ended: ses_b\n`,
    });
    assert.deepEqual(report.lines, [
      `mur stop could not end team ${FRM} (exit 1). It said:`,
      `  stopped:  ${FRM}`,
      "  member:   ses_b  demo-worker@0.1.0  still running",
      `  E-RUN-024: formation ${FRM} could not be ended: ses_b`,
    ]);
  });

  test("exit 0 is the only stopped", () => {
    assert.equal(formationStopReport(FRM, { kind: "ran", code: 0, signal: null, stdout: "", stderr: "" }).stopped, true);
    assert.equal(formationStopReport(FRM, { kind: "ran", code: 2, signal: null, stdout: "", stderr: "" }).stopped, false);
  });

  test("cannot-run: the SDK's errors in nexus's words", () => {
    const missing = formationStopReport(FRM, { kind: "cannot-run", error: new MurBinaryNotFoundError() });
    assert.deepEqual(missing.lines.slice(0, 3), [HEADLINE, "There is no mur on $PATH.", NEEDS]);
    const gone = formationStopReport(FRM, { kind: "cannot-run", error: new MurBinaryNotFoundError("/x/mur") });
    assert.deepEqual(gone.lines.slice(0, 3), [HEADLINE, "There is no usable mur at /x/mur: it is not an executable file.", NEEDS]);
  });
});
