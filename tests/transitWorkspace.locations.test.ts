// The workspace locations file: a project without one locates every workspace as its
// preset says; a valid one pins only the keys it names for each provider type; an
// unusable one is refused by name and never ignored.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  WORKSPACE_LOCATIONS_FILE,
  WorkspaceError,
  createWorkspaceProvider,
  locatedSpec,
  readWorkspaceLocations,
  workspaceLocationsPath,
  writeWorkspaceLocations,
  type WorkspaceLocations,
  type WorkspaceProviderSpec,
} from "../src/transit/workspace/index.js";
import { makeRepo, type TestRepo } from "./support/gitRepo.js";

const made: string[] = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

function repo(): TestRepo {
  const r = makeRepo("locations");
  made.push(r.parent);
  return r;
}

function scratchDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

const CARD = "crd_locations1";

test("S6: a project without the locations file locates every workspace as before", async () => {
  const r = repo();
  assert.equal(fs.existsSync(path.join(r.dir, WORKSPACE_LOCATIONS_FILE)), false);
  assert.equal(readWorkspaceLocations(r.dir), null);

  const clone = await createWorkspaceProvider({ type: "git-clone", config: { repo: "." } }, { projectDir: r.dir, env: r.env });
  assert.ok(clone !== null);
  assert.equal(
    clone.locate({ cardId: CARD, stage: "Build" }).path,
    path.join(path.dirname(r.dir), path.basename(r.dir) + "-clones", CARD),
  );

  const root = scratchDir("nexus-locations-root-");
  const dir = await createWorkspaceProvider({ type: "tmpdir", config: { root } }, { projectDir: r.dir });
  assert.ok(dir !== null);
  assert.equal(dir.locate({ cardId: CARD, stage: "Build" }).path, path.join(root, CARD));

  assert.equal(await createWorkspaceProvider({ type: "none" }, { projectDir: r.dir }), null);
});

test("S7: locatedSpec puts only the pinned keys over the preset's config", () => {
  const locations: WorkspaceLocations = {
    "git-clone": { repo: "/t/project", base: "/t/clones", origin: "/t/origin.git" },
    tmpdir: { root: "/t/workspaces" },
  };
  const spec: WorkspaceProviderSpec = {
    type: "git-clone",
    config: { repo: ".", base: "../elsewhere", branch_prefix: "card/", start_point: "main", fetch: true },
  };
  assert.deepEqual(locatedSpec(spec, locations), {
    type: "git-clone",
    config: { repo: "/t/project", base: "/t/clones", origin: "/t/origin.git", branch_prefix: "card/", start_point: "main", fetch: true },
  });
  assert.deepEqual(spec.config!.base, "../elsewhere", "the given spec is not changed");
  assert.deepEqual(locatedSpec({ type: "tmpdir" }, locations), { type: "tmpdir", config: { root: "/t/workspaces" } });

  const none: WorkspaceProviderSpec = { type: "none" };
  assert.equal(locatedSpec(none, locations), none);
  const worktree: WorkspaceProviderSpec = { type: "git-worktree", config: { repo: "." } };
  assert.equal(locatedSpec(worktree, locations), worktree, "a type with no entry comes back as is");
  assert.equal(locatedSpec(spec, null), spec);
  const partial = locatedSpec(spec, { "git-clone": { base: "/t/clones" } as WorkspaceLocations["git-clone"] });
  assert.deepEqual(partial.config, { ...spec.config, base: "/t/clones" }, "a partial entry pins only its keys");
});

test("S7: a valid file round-trips, and a preset base elsewhere locates under the pinned base", async () => {
  const r = repo();
  const base = scratchDir("nexus-locations-base-");
  const locations: WorkspaceLocations = { "git-clone": { repo: r.dir, base, origin: r.dir }, tmpdir: { root: base } };
  const file = writeWorkspaceLocations(r.dir, locations);
  assert.equal(file, workspaceLocationsPath(r.dir));
  assert.equal(file, path.join(r.dir, ".nexus", "transit", "workspace-locations.json"));
  assert.equal(fs.readFileSync(file, "utf8"), JSON.stringify({ version: 1, ...locations }, null, 2) + "\n");
  assert.deepEqual(readWorkspaceLocations(r.dir), locations);

  const clone = await createWorkspaceProvider(
    { type: "git-clone", config: { repo: ".", base: "../elsewhere", start_point: "main" } },
    { projectDir: r.dir, env: r.env },
  );
  assert.ok(clone !== null);
  assert.equal(clone.locate({ cardId: CARD, stage: "Build" }).path, path.join(base, CARD));
});

const UNUSABLE: [string, string][] = [
  ["not JSON", "{ version: 1"],
  ["version 2", JSON.stringify({ version: 2 })],
  ["no version", JSON.stringify({ tmpdir: { root: "/t/workspaces" } })],
  ["not an object", JSON.stringify([1])],
  ["a relative base", JSON.stringify({ version: 1, "git-clone": { base: "../clones" } })],
  ["depth under git-clone", JSON.stringify({ version: 1, "git-clone": { depth: "1" } })],
  ["an unknown type key", JSON.stringify({ version: 1, "dolt-branch": { base: "/t/branches" } })],
  ["a number value", JSON.stringify({ version: 1, tmpdir: { root: 7 } })],
  ["an entry that is not an object", JSON.stringify({ version: 1, tmpdir: "/t/workspaces" })],
];

for (const [what, text] of UNUSABLE) {
  test(`S8: a locations file with ${what} is refused by name`, async () => {
    const r = repo();
    const file = workspaceLocationsPath(r.dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const refused = (err: unknown): boolean => {
      assert.ok(err instanceof WorkspaceError, String(err));
      assert.equal(err.reason, "invalid-config");
      assert.equal(err.path, file);
      assert.ok(err.message.includes(file), err.message);
      return true;
    };
    assert.throws(() => readWorkspaceLocations(r.dir), refused);
    await assert.rejects(createWorkspaceProvider({ type: "git-clone", config: { repo: "." } }, { projectDir: r.dir, env: r.env }), refused);
    // The file is refused whatever the spec's type: it is never ignored.
    await assert.rejects(createWorkspaceProvider({ type: "none" }, { projectDir: r.dir }), refused);
  });
}

test("S8: a locations file that cannot be read is refused by name", async () => {
  const r = repo();
  const file = workspaceLocationsPath(r.dir);
  fs.mkdirSync(file, { recursive: true });
  await assert.rejects(createWorkspaceProvider({ type: "tmpdir" }, { projectDir: r.dir }), (err: unknown) => {
    assert.ok(err instanceof WorkspaceError, String(err));
    assert.equal(err.reason, "invalid-config");
    assert.equal(err.path, file);
    assert.match(err.message, /cannot be read/);
    return true;
  });
});
