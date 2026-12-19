// A skill artifact typed as `/name args` asks the capsule's runtime to load it, in
// one message whose transcript row is the compact one; an installed skill the
// manifest does not declare sends nothing and says why. The dispatch knows no kind.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchApp, resetFakeCapsuleScripts, scriptEvents, getStreamedPayloads, type FakeEvent } from "./support/streamHarness.js";
import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import { skillArtifactsProvider } from "../src/skillArtifacts.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { installMurStub } from "./support/murStub.js";

const stub = installMurStub();
const roots: string[] = [];
after(() => {
  stub.restore();
  for (const r of roots) fs.rmSync(r, { recursive: true, force: true });
});

const plain = (lines: readonly string[]) => lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const history = (tui: any): string[] => plain(tui.history as string[]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const transcript = (tui: any): string => history(tui).map((r) => r.trim()).join(" ").replace(/\s+/g, " ");

const status = (taskId: string, state: string, final = false): FakeEvent =>
  ({ type: "TaskStatusUpdateEvent", taskId, status: { state }, final });
const completes: FakeEvent[] = [
  { type: "TaskTextOutputEvent", taskId: "tsk_s", text: "done", final: true },
  status("tsk_s", "completed", true),
];

const MANIFEST = `name: probe
version: "0.1.0"

artifacts:
  - name: local/greet-probe
    runtime: skill
    version: "0.1.0"
  - name: murmur/tool-read
    runtime: tool
    version: "0.6.0"
  - name: notes
    runtime: skill
    source: ./skills/notes/
`;

/** S3's project, plus an installed global skill the manifest does not declare. */
function fixture(): { dir: string; registry: SlashRegistry } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-skillart-")));
  roots.push(dir);
  fs.writeFileSync(path.join(dir, "murmur.yaml"), MANIFEST);
  fs.mkdirSync(path.join(dir, "skills", "notes"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "skills", "notes", "SKILL.md"),
    "---\nname: notes\ndescription: Takes notes on what the person names.\nmetadata:\n  version: \"0.1.0\"\n---\nTake notes on $ARGUMENTS\n",
  );
  stub.setList(dir, [
    { name: "local/greet-probe", version: "0.1.0", runtime: "skill" },
    { name: "murmur/tool-read", version: "0.6.0", runtime: "tool" },
  ]);
  stub.setList("global", [{ name: "local/other-skill", version: "0.2.0", runtime: "skill" }]);
  const registry = new SlashRegistry(
    { cwd: dir, home: dir, env: process.env, config: DEFAULT_CONFIG, manifestPath: path.join(dir, "murmur.yaml") },
    [builtinSlashProvider, skillArtifactsProvider],
  );
  return { dir, registry };
}

async function payloadAt(n: number): Promise<string> {
  for (let i = 0; i < 100 && getStreamedPayloads().length <= n; i++) await wait(20);
  const payload = getStreamedPayloads()[n];
  assert.ok(payload !== undefined, `no payload #${n}`);
  return payload;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stop(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
  app.sessionScreen?.clearLiveTask();
}

describe("S9: /name asks the capsule's runtime to load the skill artifact", () => {
  test("the invocation message with its arguments, then the turn reminder; /notes from its local source; compact rows only", async () => {
    const { dir, registry } = fixture();
    resetFakeCapsuleScripts();
    scriptEvents(completes);
    scriptEvents(completes);
    const { app, tui } = await launchApp({ workdir: dir, slashRegistry: registry });
    after(() => stop(app));
    assert.ok(app.sessionScreen, "the session screen is up");

    app.sessionScreen.onSend('/greet-probe banana "big apple"');
    const first = await payloadAt(0);
    await wait(150);
    assert.equal(
      first,
      [
        '/greet-probe banana "big apple" · murmur',
        "",
        'The person invoked the skill artifact "local/greet-probe" (version 0.1.0) in nexus. Load its instructions now: call the skill "greet-probe" by name, or read its SKILL.md at the path MURMUR.md lists under Installed Skills. Then carry them out.',
        'Arguments: banana "big apple"',
        'In its instructions, $ARGUMENTS stands for all of the arguments, and $0, $1, … (or $ARGUMENTS[0], $ARGUMENTS[1], …) for each one counted from 0: $0 = "banana", $1 = "big apple".',
        'If this capsule has no skill named "greet-probe", say so and stop: it was declared after the capsule started, and the capsule must be restarted to offer it.',
      ].join("\n"),
    );

    app.sessionScreen.onSend("/notes");
    const second = await payloadAt(1);
    await wait(150);
    assert.ok(second.startsWith("/notes · murmur\n\n"), second);
    assert.ok(second.includes('"notes" (local source) in nexus.'), second);
    assert.ok(second.includes("\nArguments: none\n"), second);
    assert.ok(!second.includes("$ARGUMENTS"), second);

    const rows = history(tui);
    assert.equal(rows.filter((r) => r.trim() === '› /greet-probe banana "big apple" · murmur').length, 1, rows.join("\n"));
    assert.equal(rows.filter((r) => r.trim() === "› /notes · murmur").length, 1, rows.join("\n"));
    assert.equal(rows.filter((r) => r.trim().startsWith("›")).length, 2, rows.join("\n"));
    assert.ok(!transcript(tui).includes("Load its instructions"), "no message text in the transcript");
    assert.equal(stub.calls().filter((argv) => argv[0] === "list").length, 1, "the sends asked mur nothing more");
  });
});

describe("S4: an installed skill the manifest does not declare", () => {
  test("/other-skill hi sends nothing and says why, with the add line", async () => {
    const { dir, registry } = fixture();
    resetFakeCapsuleScripts();
    scriptEvents(completes);
    const { app, tui } = await launchApp({ workdir: dir, slashRegistry: registry });
    after(() => stop(app));
    const before = getStreamedPayloads().length;

    app.sessionScreen.onSend("/other-skill hi");
    await wait(250);
    assert.equal(getStreamedPayloads().length, before, "no payload");
    // System lines wrap at the terminal's width, so the transcript is read as one text.
    assert.ok(
      transcript(tui).includes(
        "› /other-skill hi /other-skill is not reachable: installed in the global store, not declared in murmur.yaml. nexus skills add local/other-skill@0.2.0",
      ),
      transcript(tui),
    );
    assert.equal(history(tui).filter((r) => r.trim() === "nexus skills add local/other-skill@0.2.0").length, 1, "the hint is its own line");

    app.sessionScreen.onSend("/nothing-at-all");
    await wait(150);
    assert.ok(transcript(tui).includes("Unknown command: /nothing-at-all"), transcript(tui));
    assert.equal(getStreamedPayloads().length, before);
  });
});
