// The preset's queue_order key: the parsed value, its default, and every refusal.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { loadPresetText, PresetLoadError, type Preset } from "../src/transit/preset/index.js";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-queue-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const FILE = path.join(dir, "preset.yaml");

async function load(top: Record<string, unknown>): Promise<Preset> {
  const text = stringify({ version: 2, name: "Queue", ...top, stages: [{ name: "Done", executor: null, advance_on: "manual" }] });
  return (await loadPresetText(text, { file: FILE, baseDir: dir })).preset;
}

test("queue_order: absent is furthest; each value is itself", async () => {
  assert.equal((await load({})).queueOrder, "furthest");
  assert.equal((await load({ queue_order: "furthest" })).queueOrder, "furthest");
  assert.equal((await load({ queue_order: "longest_chain" })).queueOrder, "longest_chain");
});

for (const { value, got } of [
  { value: "shortest", got: '"shortest"' },
  { value: null, got: "nothing" },
  { value: 3, got: "3" },
  { value: ["furthest"], got: "a list" },
]) {
  test(`queue_order: ${JSON.stringify(value)} is refused`, async () => {
    await assert.rejects(load({ queue_order: value }), (err) => {
      assert.ok(err instanceof PresetLoadError, String(err));
      assert.deepEqual(
        err.issues.map((i) => [i.field, i.message]),
        [["queue_order", `queue_order must be furthest or longest_chain; got ${got}`]],
      );
      return true;
    });
  });
}
