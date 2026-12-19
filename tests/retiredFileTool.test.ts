// A manifest that still declares the file tool murmur-artifacts v0.33.0 retired is
// refused before launch, with one plain message, and is never rewritten.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { RETIRED_FILE_TOOL } from "../src/artifactNames.js";
import { explainMurFailure } from "../src/murDiagnostics.js";
import { declaresRetiredFileTool, retiredFileToolRefusal } from "../src/retiredFileTool.js";
import { getLaunchCallCount, getLastLaunchManifestPath, launchApp, resetFakeCapsuleScripts } from "./support/streamHarness.js";

const FOUR = "murmur/tool-read, murmur/tool-write, murmur/tool-edit and murmur/tool-find";

const RETIRED_MANIFEST = `name: old-capsule
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.4.0"
  - name: ${RETIRED_FILE_TOOL}
    runtime: tool
    version: "0.6.0"
  - name: murmur/hook-diff-summary
    runtime: hook
    version: "0.8.0"
`;

const CURRENT_MANIFEST = `name: new-capsule
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.7.0"
  - { name: murmur/tool-read, runtime: tool, version: "0.1.0" }
  - { name: murmur/tool-write, runtime: tool, version: "0.1.0" }
  - { name: murmur/tool-edit, runtime: tool, version: "0.1.0" }
  - { name: murmur/tool-find, runtime: tool, version: "0.1.0" }
lifecycle:
  conversation: threaded
  task_acceptance: queue
`;

describe("declaresRetiredFileTool", () => {
  test("true for a block or flow entry naming it", () => {
    assert.equal(declaresRetiredFileTool(RETIRED_MANIFEST), true);
    assert.equal(
      declaresRetiredFileTool(`artifacts:\n  - { name: ${RETIRED_FILE_TOOL}, runtime: tool, version: "0.11.0" }\n`),
      true,
    );
  });

  test("false for the four tools, or a name that only resembles it", () => {
    assert.equal(declaresRetiredFileTool(CURRENT_MANIFEST), false);
    for (const name of ["murmur/tool-edit", "murmur-tool-editor", "tool-editor", `${RETIRED_FILE_TOOL}x`, "local/tool-editor"]) {
      assert.equal(declaresRetiredFileTool(`artifacts:\n  - name: ${name}\n`), false, name);
    }
  });

  test("false when it is named anywhere but a top-level artifact entry", () => {
    assert.equal(declaresRetiredFileTool(`name: x\n# ${RETIRED_FILE_TOOL}\n`), false);
    assert.equal(declaresRetiredFileTool(`inference:\n  driver:\n    artifact: ${RETIRED_FILE_TOOL}\n`), false);
    assert.equal(declaresRetiredFileTool(`artifacts:\n  - ${RETIRED_FILE_TOOL}\n`), false);
    assert.equal(declaresRetiredFileTool(`artifacts:\n  name: ${RETIRED_FILE_TOOL}\n`), false);
  });

  test("false on an unreadable manifest or any other shape, which launch() reports", () => {
    for (const text of ["", "artifacts: [\n", "- a\n- b\n", "just a string", "artifacts: null\n", `artifacts:\n  - name: [${RETIRED_FILE_TOOL}\n`]) {
      assert.equal(declaresRetiredFileTool(text), false, JSON.stringify(text));
    }
  });
});

describe("retiredFileToolRefusal", () => {
  const message = retiredFileToolRefusal("/work/proj/murmur.yaml");

  test("names the manifest, the retired tool and the four that replaced it", () => {
    assert.ok(
      message.startsWith(
        `/work/proj/murmur.yaml declares ${RETIRED_FILE_TOOL}, which Murmur's default artifacts replaced in v0.33.0 with four tools: ${FOUR}.`,
      ),
      message,
    );
  });

  test("says nexus neither launches it nor changes the manifest", () => {
    assert.match(message, /Nexus does not launch a capsule built on murmur\/tool-editor, and it has not changed the manifest\./);
  });

  test("says how to regenerate it, in the manifest's own folder", () => {
    assert.ok(
      message.includes(
        "To regenerate it, move murmur.yaml, murmur.lock, instructions.md and compaction.md (if there is one) out of /work/proj, " +
          "then run `nexus` in that folder. It writes a new manifest with the four tools and a murmur/hook-diff-summary " +
          "that pairs with them. Copy back anything you had added to the old files.",
      ),
      message,
    );
  });

  test("gets no mur headline above it", () => {
    assert.equal(explainMurFailure(message), undefined);
  });

  test("S2: for murmur.yaml, reads exactly as before, with no rename", () => {
    assert.equal(
      message,
      "/work/proj/murmur.yaml declares murmur/tool-editor, which Murmur's default artifacts replaced in v0.33.0 " +
        "with four tools: murmur/tool-read, murmur/tool-write, murmur/tool-edit and murmur/tool-find. " +
        "Nexus does not launch a capsule built on murmur/tool-editor, and it has not changed the manifest.\n\n" +
        "To regenerate it, move murmur.yaml, murmur.lock, instructions.md and compaction.md (if there is one) " +
        "out of /work/proj, then run `nexus` in that folder. It writes a new manifest with the four tools and a " +
        "murmur/hook-diff-summary that pairs with them. Copy back anything you had added to the old files.",
    );
    assert.ok(!message.includes("rename"), message);

    const nested = retiredFileToolRefusal("/work/proj/sub/murmur.yaml");
    assert.ok(!nested.includes("rename"), nested);
    assert.ok(nested.includes("out of /work/proj/sub, then run"), nested);
  });

  test("S1: for another manifest name, says to move that file and rename the new murmur.yaml", () => {
    const other = retiredFileToolRefusal("/work/proj/other.yaml");
    assert.ok(other.startsWith(`/work/proj/other.yaml declares ${RETIRED_FILE_TOOL},`), other);
    assert.ok(
      other.includes(
        "To regenerate it, move other.yaml, murmur.lock, instructions.md and compaction.md (if there is one) out of /work/proj, " +
          "then run `nexus` in that folder.",
      ),
      other,
    );
    assert.ok(other.includes("named murmur.yaml: rename it to other.yaml to launch it with --manifest as before."), other);
    assert.ok(!other.includes("move murmur.yaml"), other);
    assert.equal(explainMurFailure(other), undefined);
  });

  test("S3: a relative manifest path names its folder as an absolute path", () => {
    const relative = retiredFileToolRefusal("other.yaml");
    assert.ok(relative.startsWith("other.yaml declares "), relative);
    assert.ok(
      relative.includes(
        `move other.yaml, murmur.lock, instructions.md and compaction.md (if there is one) out of ${process.cwd()}, then run`,
      ),
      relative,
    );
    assert.ok(!relative.includes("out of .,"), relative);
    const relativeDefault = retiredFileToolRefusal("murmur.yaml");
    assert.ok(!relativeDefault.includes("out of .,"), relativeDefault);
  });
});

describe("App launch on a manifest", () => {
  function writeManifest(text: string, fileName = "murmur.yaml"): { manifestPath: string; workdir: string } {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-retired-file-tool-"));
    const manifestPath = path.join(workdir, fileName);
    fs.writeFileSync(manifestPath, text);
    return { manifestPath, workdir };
  }

  test("declaring the retired tool is refused before launch, installs nothing and leaves the manifest as it was", async () => {
    resetFakeCapsuleScripts();
    const { manifestPath, workdir } = writeManifest(RETIRED_MANIFEST);
    const before = fs.readFileSync(manifestPath);
    const installs: string[] = [];

    const { app, tui } = await launchApp({
      manifestPath,
      workdir,
      installArtifact: async (name: string) => {
        installs.push(name);
        return { code: 0, signal: null };
      },
    });

    assert.ok(app.errorScreen, "an error screen is shown");
    const text = (app.errorScreen.render(400) as string[]).join("\n");
    assert.ok(text.includes(manifestPath), text);
    assert.ok(text.includes(RETIRED_FILE_TOOL), text);
    assert.ok(text.includes(FOUR), text);
    assert.ok(text.includes("To regenerate it, move murmur.yaml, murmur.lock, instructions.md"), text);
    // The error screen replaces the startup screen rather than sitting above it.
    assert.deepEqual(tui.children, [app.errorScreen]);
    assert.equal(getLaunchCallCount(), 0);
    assert.deepEqual(installs, []);
    assert.ok(fs.readFileSync(manifestPath).equals(before), "the manifest is byte-identical");
    assert.deepEqual(fs.readdirSync(workdir), ["murmur.yaml"]);
  });

  test("S4: a manifest launched by another name is refused with that name to move", async () => {
    resetFakeCapsuleScripts();
    const { manifestPath, workdir } = writeManifest(RETIRED_MANIFEST, "other.yaml");
    const before = fs.readFileSync(manifestPath);
    const installs: string[] = [];

    const { app, tui } = await launchApp({
      manifestPath,
      workdir,
      installArtifact: async (name: string) => {
        installs.push(name);
        return { code: 0, signal: null };
      },
    });
    if (app.aliveTimer) clearInterval(app.aliveTimer);

    assert.ok(app.errorScreen, "an error screen is shown");
    const text = (app.errorScreen.render(400) as string[]).join("\n");
    assert.ok(text.includes("move other.yaml, murmur.lock"), text);
    assert.ok(!text.includes("move murmur.yaml"), text);
    assert.deepEqual(tui.children, [app.errorScreen]);
    assert.equal(getLaunchCallCount(), 0);
    assert.deepEqual(installs, []);
    assert.ok(fs.readFileSync(manifestPath).equals(before), "the manifest is byte-identical");
    assert.deepEqual(fs.readdirSync(workdir), ["other.yaml"]);
  });

  test("declaring the four tools reaches launch()", async () => {
    resetFakeCapsuleScripts();
    const { manifestPath, workdir } = writeManifest(CURRENT_MANIFEST);

    const { app } = await launchApp({ manifestPath, workdir });
    // The harness's own teardown hangs off the first test that launched, which is
    // the one above; this launch's liveness poll is cleared here instead.
    if (app.aliveTimer) clearInterval(app.aliveTimer);

    assert.equal(app.errorScreen, null);
    assert.equal(getLaunchCallCount(), 1);
    assert.ok(getLastLaunchManifestPath(), "launch() was given a manifest");
  });
});
