// 448c8392 S12: the preset's optional top-level `host_check: { command, timeout_secs? }`, a
// read-only check of the host that only `target provision` runs: carried as `hostCheck`
// ({ command, timeoutSecs }, timeout 120 by default, at most 600), null when absent or null.
// A bare string, a blank command, a timeout outside 1..600 and an unknown key are each one
// issue at their own path.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

import { PresetLoadError, loadPreset, type PresetIssue } from "../src/transit/preset/index.js";
import { makeRunProject } from "./support/transitRun.js";

const P = makeRunProject({ stages: [{ name: "Build", script: { apply: "exit 0" } }, { name: "Done", roster: null }], workspace: "none" });
const BASE = fs.readFileSync(P.presetFile, "utf8");
after(() => fs.rmSync(P.dir, { recursive: true, force: true }));

/** The preset file with `host_check` written as the YAML source `raw` (nothing when undefined). */
function withCheck(raw: string | undefined): void {
  fs.writeFileSync(P.presetFile, raw === undefined ? BASE : `${BASE}host_check: ${raw}\n`);
}

async function issues(): Promise<PresetIssue[]> {
  try {
    await loadPreset(P.presetFile);
  } catch (err) {
    if (err instanceof PresetLoadError) return [...err.issues];
    throw err;
  }
  assert.fail("the preset loaded");
}

test("a mapping with a command is carried, with timeout_secs 120 by default and up to 600", async () => {
  withCheck('{ command: "true" }');
  assert.deepEqual((await loadPreset(P.presetFile)).preset.hostCheck, { command: "true", timeoutSecs: 120 });
  withCheck('{ command: "test -x /usr/bin/cc", timeout_secs: 600 }');
  assert.deepEqual((await loadPreset(P.presetFile)).preset.hostCheck, { command: "test -x /usr/bin/cc", timeoutSecs: 600 });
  withCheck("\n  command: pkg-config --exists libseccomp\n  timeout_secs: 1");
  assert.deepEqual((await loadPreset(P.presetFile)).preset.hostCheck, { command: "pkg-config --exists libseccomp", timeoutSecs: 1 });
});

test("absent or null, hostCheck is null", async () => {
  withCheck(undefined);
  assert.equal((await loadPreset(P.presetFile)).preset.hostCheck, null);
  withCheck("null");
  assert.equal((await loadPreset(P.presetFile)).preset.hostCheck, null);
});

test("each wrong shape is one issue at its own path", async () => {
  const cases: { raw: string; field: string; message: RegExp }[] = [
    { raw: '"make check"', field: "host_check", message: /^host_check must be a mapping \{ command: <shell line>, timeout_secs\?: 1\.\.600 \}, a read-only check of the host run by target provision; got / },
    { raw: "[a]", field: "host_check", message: /^host_check must be a mapping/ },
    { raw: "{ timeout_secs: 30 }", field: "host_check.command", message: /^host_check needs command: <shell line>/ },
    { raw: '{ command: "  " }', field: "host_check.command", message: /^host_check needs command: <shell line>/ },
    { raw: '{ command: "true", timeout_secs: 0 }', field: "host_check.timeout_secs", message: /^host_check\.timeout_secs must be an integer from 1 to 600/ },
    { raw: '{ command: "true", timeout_secs: 601 }', field: "host_check.timeout_secs", message: /^host_check\.timeout_secs must be an integer from 1 to 600/ },
    { raw: '{ command: "true", timeout_secs: "30" }', field: "host_check.timeout_secs", message: /^host_check\.timeout_secs must be an integer from 1 to 600/ },
    { raw: '{ command: "true", every: 5m }', field: "host_check.every", message: /unknown key "every" \(allowed: command, timeout_secs\)/ },
  ];
  for (const c of cases) {
    withCheck(c.raw);
    const found = await issues();
    assert.equal(found.length, 1, `${c.raw}: ${found.map((i) => `${i.field}: ${i.message}`).join("\n")}`);
    assert.equal(found[0].field, c.field, c.raw);
    assert.match(found[0].message, c.message, c.raw);
  }
});
