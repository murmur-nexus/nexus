// `nexus transit prove` on a git-clone board: the scratch project is a git repository
// with a bare origin beside it, both in the run's temporary folder, and the provider's
// repo, base and origin are pointed there, so a clone that fetches and pushes never
// reaches the origin the preset names.
import { after, afterEach, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import { openBoard } from "../src/transit/board/index.js";
import { capsule, freshDir, listAll, makeProveFixture, prove, removeMade, restoreTmp, useEmptyTmp } from "./support/prove.js";

const SAVED_PATH = process.env.PATH;
after(removeMade);
afterEach(() => {
  restoreTmp();
  process.env.PATH = SAVED_PATH;
});

const ORIGIN = "https://github.invalid/acme/app.git";

function fixture() {
  return makeProveFixture({
    top: {
      workspace_provider: {
        type: "git-clone",
        config: { repo: ".", start_point: "main", fetch: true, push: "stage", origin: ORIGIN },
      },
    },
    stages: [
      { name: "Build", executor: capsule("Build it."), advance_on: "executor_success", produces: ["doc"] },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
    cards: {
      build: `title = "Build on a clone"
stage = "Build"

[canary]
kind = "steered"

[canary.expect]
stage = "Done"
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

/** A `git` first on PATH that logs each command line (its folder, then its arguments) and runs the real one. */
function loggingGit(): string {
  const dir = freshDir("nexus-prove-git-");
  const log = path.join(dir, "git.log");
  const real = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].find((p) => fs.existsSync(p))!;
  fs.writeFileSync(path.join(dir, "git"), `#!/bin/sh\nprintf '%s %s\\n' "$PWD" "$*" >> '${log}'\nexec '${real}' "$@"\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${SAVED_PATH}`;
  return log;
}

test("a steered stage on git-clone with fetch and push: stage pushes to the scratch origin, every workspace under the temporary folder", async () => {
  const log = loggingGit();
  const tmp = useEmptyTmp();
  const fx = fixture();
  const kept = await prove(fx.dir, [".", "--keep"]);
  assert.equal(kept.code, 0, kept.out + kept.err);
  const root = /^kept (\S+)$/m.exec(kept.out)![1];
  assert.ok(root.startsWith(`${tmp}${path.sep}nexus-prove-`), root);

  const board = await openBoard({ projectDir: path.join(root, "project"), mustExist: true });
  try {
    const events = await board.listEvents({});
    const pushed = events.filter((e) => e.kind === "workspace-pushed");
    assert.equal(pushed.length, 1, events.map((e) => e.kind).join(", "));
    const url = String((pushed[0].payload as { url: unknown }).url);
    assert.ok(url.includes(root), `the push went to ${url}`);
    const workspaces = events
      .map((e) => (e.payload as { workspace?: unknown; path?: unknown } | null) ?? {})
      .flatMap((p) => [p.workspace, p.path])
      .filter((w): w is string => typeof w === "string" && path.isAbsolute(w));
    assert.ok(workspaces.length > 0, "a workspace was recorded");
    for (const w of workspaces) assert.ok(w.startsWith(`${root}${path.sep}`), `${w} is outside ${root}`);
    for (const e of events) assert.doesNotMatch(JSON.stringify(e.payload), /github\.invalid/, e.kind);
    const [card] = await board.listCards({ includeArchived: true });
    assert.deepEqual([card.stage, card.status], ["Done", "idle"]);
  } finally {
    await board.close();
  }
  const lines = fs.readFileSync(log, "utf8").trimEnd().split("\n");
  assert.ok(lines.some((l) => / push /.test(l)), "git pushed");
  for (const l of lines) assert.doesNotMatch(l, /github\.invalid/, l);
  assert.ok(fs.existsSync(path.join(root, "origin.git")));
  fs.rmSync(root, { recursive: true, force: true });

  const run = await prove(fx.dir, ["."]);
  assert.equal(run.code, 0, run.out + run.err);
  assert.match(run.out.trimEnd().split("\n").at(-1)!, /^cleaned up /);
  assert.deepEqual(listAll(tmp), [], "the temporary folder is gone");
  for (const l of fs.readFileSync(log, "utf8").trimEnd().split("\n")) assert.doesNotMatch(l, /github\.invalid/, l);
});
