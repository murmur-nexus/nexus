// --url accepts the address exactly as `mur ps` prints it: App normalises it
// once through capsuleUrl() before connect() and the safety check see it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { SessionScreen } from "../src/screens/SessionScreen.js";
import {
  launchApp,
  resetFakeCapsuleScripts,
  scriptEvents,
  getConnectCallCount,
  getLastConnectUrl,
} from "./support/streamHarness.js";

async function run(url: string, extraOpts: Record<string, unknown> = {}) {
  resetFakeCapsuleScripts();
  scriptEvents([]);
  const warnings: Array<{ title: string; detail: string }> = [];
  const original = SessionScreen.prototype.showWarning;
  SessionScreen.prototype.showWarning = function (title: string, detail: string) {
    warnings.push({ title, detail });
    return original.call(this, title, detail);
  };
  try {
    const { app } = await launchApp({ url, ...extraOpts });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((app as any).aliveTimer) clearInterval((app as any).aliveTimer);
    return { app, warnings };
  } finally {
    SessionScreen.prototype.showWarning = original;
  }
}

describe("--url address normalisation", () => {
  test("localhost:33363 connects as http://localhost:33363 with no warning", async () => {
    const { app, warnings } = await run("localhost:33363");
    assert.equal(getConnectCallCount(), 1);
    assert.equal(getLastConnectUrl(), "http://localhost:33363");
    assert.deepEqual(warnings, []);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((app as any).opts.url, "http://localhost:33363");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.ok((app as any).sessionScreen, "session reached");
  });

  test("127.0.0.1:41235 connects as http://127.0.0.1:41235 with no warning", async () => {
    const { warnings } = await run("127.0.0.1:41235");
    assert.equal(getLastConnectUrl(), "http://127.0.0.1:41235");
    assert.deepEqual(warnings, []);
  });

  test("http and https addresses pass through unchanged", async () => {
    await run("http://127.0.0.1:8080");
    assert.equal(getLastConnectUrl(), "http://127.0.0.1:8080");
    await run("https://capsule.example:443");
    assert.equal(getLastConnectUrl(), "https://capsule.example:443");
  });

  test("192.168.1.50:41235 connects and warns once, naming the normalised address", async () => {
    const { warnings } = await run("192.168.1.50:41235");
    assert.equal(getConnectCallCount(), 1);
    assert.equal(getLastConnectUrl(), "http://192.168.1.50:41235");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0].detail, /not loopback/i);
    assert.match(warnings[0].detail, /http:\/\/192\.168\.1\.50:41235/);
  });

  test("remoteHistoryWarning is shown at the top of the session, coexisting with the safety warning", async () => {
    const { warnings } = await run("192.168.1.50:41235", {
      remoteHistoryWarning: "The capsule at 192.168.1.50:41235 answers for session ses_x, but this project has no local record of it.",
    });
    assert.equal(warnings.length, 2);
    assert.match(warnings[0].detail, /not loopback/i);
    assert.equal(warnings[1].title, "History unavailable");
    assert.match(warnings[1].detail, /ses_x/);
  });

  test("localhost:33363 with no remoteHistoryWarning shows no history warning", async () => {
    const { warnings } = await run("localhost:33363");
    assert.deepEqual(warnings, []);
  });
});
