// On a board kept by `nexus transit prove --keep`, every path a later command names for
// a card's clone is where the clone is: the scratch project's workspace locations file
// pins the git-clone provider's repo, base and origin, so `deliverables` and `show`
// locate the clone under <T>/clones, not beside the project where a preset with no
// `base` would put it.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { cli } from "./support/intervene.js";
import { capsule, makeProveFixture, prove, removeMade, restoreTmp, useEmptyTmp } from "./support/prove.js";

after(removeMade);
afterEach(restoreTmp);

function fixture() {
  return makeProveFixture({
    top: { workspace_provider: { type: "git-clone", config: { repo: ".", start_point: "main" } } },
    stages: [
      { name: "Build", executor: capsule("Build it."), advance_on: "executor_success", produces: ["doc"] },
      { name: "Check", executor: null, advance_on: "manual" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    cards: {
      build: `title = "Build on a clone"
stage = "Build"

[canary]
kind = "steered"

[canary.expect]
stage = "Check"
status = "idle"

[[canary.steer]]
at = "Build"
outcome = "success"
write = { "notes/card-{number}.md" = "notes.md" }
deliverables = [{ kind = "doc", uri = "notes/card-{number}.md" }]
`,
    },
    fixtures: { "notes.md": "# Notes\n\nbuilt\n" },
    project: { "README.md": "# app\n" },
  });
}

interface DeliverablesOut {
  card: { cardId: string; number: number };
  deliverables: { uri: string; path: string | null; missing: boolean }[];
}

test("a kept prove board names each clone at <T>/clones/<cardId> in deliverables and show", async () => {
  useEmptyTmp();
  const fx = fixture();
  const kept = await prove(fx.dir, [".", "--keep"]);
  assert.equal(kept.code, 0, kept.out + kept.err);
  const root = /^kept (\S+)$/m.exec(kept.out)![1];
  const projectDir = path.join(root, "project");
  const runPreset = path.join(root, "preset", "preset.yaml");
  try {
    // S1: deliverables --json against the run's preset copy.
    const flags = (preset: string) => ["--project", projectDir, "--preset", preset];
    const json = await cli(root, ["deliverables", "1", "--json", ...flags(runPreset)]);
    assert.equal(json.code, 0, json.out + json.err);
    const parsed = JSON.parse(json.out) as DeliverablesOut;
    const cardId = parsed.card.cardId;
    const cloneDir = path.join(root, "clones", cardId);
    const located = parsed.deliverables.filter((d) => d.path !== null);
    assert.ok(located.length > 0, json.out);
    for (const d of located) {
      assert.ok(d.path!.startsWith(`${cloneDir}${path.sep}`), `${d.path} is not under ${cloneDir}`);
      assert.ok(fs.existsSync(d.path!), `${d.path} does not exist`);
      assert.equal(d.missing, false, d.path!);
    }
    assert.doesNotMatch(json.out + json.err, /project-clones/);

    // S2: the source preset gives the same paths; the locations come from the project.
    const fromSource = await cli(root, ["deliverables", "1", "--json", ...flags(fx.presetFile)]);
    assert.equal(fromSource.code, 0, fromSource.out + fromSource.err);
    assert.deepEqual(
      (JSON.parse(fromSource.out) as DeliverablesOut).deliverables.map((d) => d.path),
      parsed.deliverables.map((d) => d.path),
    );

    // S3: the text form names the same paths, none missing.
    const text = await cli(root, ["deliverables", "1", ...flags(runPreset)]);
    assert.equal(text.code, 0, text.out + text.err);
    const lines = text.out.split("\n");
    for (const d of located) assert.ok(lines.some((l) => l.includes(` → ${d.path}`)), `no line names ${d.path}:\n${text.out}`);
    assert.ok(!lines.some((l) => l.includes("(missing)")), text.out);
    assert.doesNotMatch(text.out + text.err, /project-clones/);

    // S4: show names the same workspace.
    const showJson = await cli(root, ["show", "1", "--json", ...flags(runPreset)]);
    assert.equal(showJson.code, 0, showJson.out + showJson.err);
    const workspace = (JSON.parse(showJson.out) as { workspace: { state: string; path: string } | null }).workspace;
    assert.ok(workspace !== null, showJson.out);
    assert.equal(workspace.state, "present");
    assert.equal(workspace.path, cloneDir);
    assert.ok(fs.existsSync(cloneDir));
    const show = await cli(root, ["show", "1", ...flags(runPreset)]);
    assert.equal(show.code, 0, show.out + show.err);
    // The line goes on with ` · base <commit> from <start point> in <repo>` on a git workspace.
    const wsLine = show.out.split("\n").find((l) => l.trim().startsWith("workspace "));
    assert.ok(wsLine !== undefined, show.out);
    assert.ok(`${wsLine.trim()} `.startsWith(`workspace ${cloneDir} · present `), wsLine);
    assert.doesNotMatch(showJson.out + show.out, /project-clones/);

    // S5: the locations file prove wrote, and a clean project.
    const file = path.join(projectDir, ".nexus", "transit", "workspace-locations.json");
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
      version: 1,
      "git-clone": { repo: projectDir, base: path.join(root, "clones"), origin: path.join(root, "origin.git") },
      "git-worktree": { repo: projectDir, base: path.join(root, "worktrees") },
      tmpdir: { root: path.join(root, "workspaces") },
    });
    const status = spawnSync("git", ["-C", projectDir, "status", "--porcelain"], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    assert.equal(status.status, 0, status.stderr);
    assert.equal(status.stdout, "");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
