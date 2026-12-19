// A launch that murmur-sdk-ts refuses because of the mur on $PATH shows nexus's own
// lines on the error screen, never the SDK's message, which tells a library caller to
// pass murBinary.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { launchApp, resetFakeCapsuleScripts, scriptLaunchError } from "./support/streamHarness.js";

import { MurBinaryNotFoundError, MurCommandNotServedError } from "murmur-sdk-ts";
import { murCannotListLines } from "../src/murCannotList.js";

describe("App: a launch refused for the mur on $PATH", () => {
  test("a mur that does not serve `mur run --json`: exactly murCannotListLines on the error screen", async () => {
    resetFakeCapsuleScripts();
    const err = new MurCommandNotServedError("/m", "$PATH", "mur run --json", "not-in-map");
    scriptLaunchError(err);
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reason: string = (app as any).errorScreen?.reason;
    assert.equal(reason, murCannotListLines(err, "nexus")?.join("\n"));
    assert.ok(!reason.includes("murBinary"), reason);
  });

  test("no mur on $PATH: says so first", async () => {
    resetFakeCapsuleScripts();
    scriptLaunchError(new MurBinaryNotFoundError());
    const { app } = await launchApp();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const reason: string = (app as any).errorScreen?.reason;
    assert.equal(reason.split("\n")[0], "There is no mur on $PATH.");
    assert.ok(!reason.includes("murBinary"), reason);
  });
});
