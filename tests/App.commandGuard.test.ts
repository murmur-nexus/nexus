// An unconfined launch makes sure the manifest declares murmur/hook-command-guard,
// through a real App on a fake capsule: the guard installed and declared once, a declared
// guard left byte for byte, nothing at all without --unconfined, the launch stopped with
// the manifest unchanged when the guard cannot be added, and a refused call shown in
// place of the call on the transcript.
import { test, describe, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";

const realPreflight = await import("../src/preflight.js");
let checkGithubTokenResult: ReturnType<typeof realPreflight.checkGithubToken> = { ok: false, reason: "not set", hint: "hint" };
mock.module(new URL("../src/preflight.ts", import.meta.url).href, {
  namedExports: { ...realPreflight, checkGithubToken: () => checkGithubTokenResult },
});

const {
  launchApp,
  runScenario,
  resetFakeCapsuleScripts,
  scriptEvents,
  getLaunchCallCount,
} = await import("./support/streamHarness.js");
const {
  COMMAND_GUARD_ADDED_TITLE,
  addCommandGuardDeclaration,
  buildCommandGuardEntry,
  commandGuardAddedNotice,
  commandGuardRefusal,
} = await import("../src/commandGuard.js");
const { buildManifestYaml, requiredArtifacts } = await import("../src/manifestTemplate.js");
const { findDeclaredArtifacts } = await import("../src/manifestSkills.js");
const { stripAnsi } = await import("../src/tui/index.js");
const { AgentTask } = await import("../src/components/AgentTask.js");
const { COMMAND_GUARD_README_EXAMPLE } = await import("./fixtures/commandGuardReadmeExample.js");
const { HOOK_REFUSAL_ARTIFACT } = await import("./fixtures/hookRefusalArtifact.js");
const { MUR_INSTALL_NOT_PUBLISHED } = await import("./fixtures/murInstallNotPublished.js");

import type { InstallArtifactFn } from "../src/scaffold.js";
import type { FakeEvent } from "./support/streamHarness.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const README_CONFIG = (parse(COMMAND_GUARD_README_EXAMPLE) as any).artifacts[0].config;
const GUARD = "murmur/hook-command-guard";

function subscriptionManifest(): string {
  const artifactVersions: Record<string, string> = {};
  for (const name of requiredArtifacts("claude-subscription")) artifactVersions[name] = "0.13.0";
  return buildManifestYaml({ name: "guard-app-test", model: "claude-subscription", artifactVersions });
}

function project(manifest: string, opts: { github?: boolean } = {}): { dir: string; manifestPath: string } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-command-guard-")));
  if (opts.github) {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(
      path.join(dir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n',
    );
  }
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, manifest);
  fs.writeFileSync(path.join(dir, "instructions.md"), "# guard-app-test\n\n## Model\n\nSubscription.\n");
  return { dir, manifestPath };
}

type InstallCall = [name: string, cwd: string];

/** A stub `mur install` that pins each name it is given at `versions[name]` in murmur.lock. */
function pinningInstall(calls: InstallCall[], versions: Record<string, string>): InstallArtifactFn {
  return async (name, cwd) => {
    calls.push([name, cwd]);
    const lockPath = path.join(cwd, "murmur.lock");
    const before = fs.existsSync(lockPath) ? fs.readFileSync(lockPath, "utf8") : "lock_version: 3\nartifacts:\n";
    fs.writeFileSync(lockPath, `${before}- name: ${name}\n  resolved_version: ${versions[name]}\n  sha256:\n    any: abc\n`);
    return { code: 0, signal: null };
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function stop(app: any): void {
  if (app.aliveTimer) clearInterval(app.aliveTimer);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function guardWarnings(app: any): Array<{ title: string; detail: string }> {
  return app.launchWarnings.filter((w: { title: string }) => w.title === COMMAND_GUARD_ADDED_TITLE);
}

/** The text with the guard entry's lines taken out again. */
function withoutGuard(text: string, version: string): string {
  const lines = text.split("\n");
  const at = lines.indexOf(`  - name: ${GUARD}`);
  assert.ok(at >= 0, "the guard entry is there");
  lines.splice(at, buildCommandGuardEntry(version, 2).length);
  return lines.join("\n");
}

/** The S1 launch: an unconfined launch that adds the guard at 0.1.0. */
async function addGuard(): Promise<{ dir: string; manifestPath: string; original: string; added: string }> {
  resetFakeCapsuleScripts();
  scriptEvents([]);
  const original = subscriptionManifest();
  const { dir, manifestPath } = project(original);
  const calls: InstallCall[] = [];
  const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true, installArtifact: pinningInstall(calls, { [GUARD]: "0.1.0" }) });
  stop(app);
  return { dir, manifestPath, original, added: fs.readFileSync(manifestPath, "utf8") };
}

describe("S1: an unconfined launch adds the guard", () => {
  test("installs it once, declares it last with the README config, says so, and launches", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const original = subscriptionManifest();
    const { dir, manifestPath } = project(original);
    const calls: InstallCall[] = [];
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true, installArtifact: pinningInstall(calls, { [GUARD]: "0.1.0" }) });
    try {
      assert.deepEqual(calls, [[GUARD, dir]]);
      assert.equal(app.errorScreen, null);
      assert.ok(app.sessionScreen, "the session opens");
      assert.equal(getLaunchCallCount(), 1);
      assert.deepEqual(guardWarnings(app), [{ title: "Command guard added", detail: commandGuardAddedNotice(manifestPath, "0.1.0") }]);
    } finally {
      stop(app);
    }
    const text = fs.readFileSync(manifestPath, "utf8");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const artifacts = (parse(text) as any).artifacts;
    assert.deepEqual(artifacts.at(-1), { name: GUARD, runtime: "hook", version: "0.1.0", config: README_CONFIG });
    assert.ok(text.includes('    version: "0.1.0"\n    config:\n      on_unclear: deny\n'), text);
    assert.equal(withoutGuard(text, "0.1.0"), original);
  });

  test("a GitHub workdir with a token: guard and tool-github added in one write, the guard first", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    checkGithubTokenResult = { ok: true };
    const original = subscriptionManifest();
    const { dir, manifestPath } = project(original, { github: true });
    const calls: InstallCall[] = [];
    const writes: string[] = [];
    const realWrite = fs.writeFileSync;
    const spy = mock.method(fs, "writeFileSync", ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (file === manifestPath) writes.push(String(file));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (realWrite as any)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      const { app } = await launchApp({
        manifestPath,
        workdir: dir,
        unconfined: true,
        installArtifact: pinningInstall(calls, { [GUARD]: "0.1.0", "murmur/tool-github": "0.2.0" }),
      });
      stop(app);
      assert.ok(app.sessionScreen, "the session opens");
      assert.equal(guardWarnings(app).length, 1);
    } finally {
      spy.mock.restore();
      checkGithubTokenResult = { ok: false, reason: "not set", hint: "hint" };
    }
    assert.deepEqual(calls, [[GUARD, dir], ["murmur/tool-github", dir]]);
    assert.equal(writes.length, 1, "the manifest is written once");
    const text = fs.readFileSync(manifestPath, "utf8");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const names = (parse(text) as any).artifacts.map((a: { name: string }) => a.name);
    assert.ok(names.indexOf(GUARD) >= 0 && names.indexOf(GUARD) < names.indexOf("murmur/tool-github"), names.join(", "));
    const list = findDeclaredArtifacts(text);
    assert.ok(list.ok);
  });
});

describe("S3: a declared guard is the operator's", () => {
  test("a hand-edited guard is left byte for byte, with no install and no notice", async () => {
    const { dir, manifestPath, added } = await addGuard();
    const edited = added
      .replace('    version: "0.1.0"\n    config:\n      on_unclear', '    version: "0.0.9"\n    config:\n      on_unclear')
      .replace('reason: "dd onto a device overwrites the disk."', 'reason: "Not onto a disk, please."')
      .replace(/        - name: cargo-publish\n(?: {10}.*\n)+/, "")
      .replace("      on_unclear: deny\n", "      on_unclear: deny  # mine\n");
    assert.notEqual(edited, added);
    assert.ok(!edited.includes("cargo-publish"));
    fs.writeFileSync(manifestPath, edited);
    assert.deepEqual(addCommandGuardDeclaration(edited, "0.1.0"), { ok: false, kind: "declared" });

    resetFakeCapsuleScripts();
    scriptEvents([]);
    // launchApp's default installArtifact throws, so any install would fail the launch.
    const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
    try {
      assert.equal(app.errorScreen, null);
      assert.ok(app.sessionScreen, "the session opens");
      assert.equal(getLaunchCallCount(), 1);
      assert.deepEqual(guardWarnings(app), []);
    } finally {
      stop(app);
    }
    assert.equal(fs.readFileSync(manifestPath, "utf8"), edited);
  });
});

describe("S4: without --unconfined nothing changes", () => {
  test("a manifest with no guard is left without one", async () => {
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const original = subscriptionManifest();
    const { dir, manifestPath } = project(original);
    const { app } = await launchApp({ manifestPath, workdir: dir });
    try {
      assert.ok(app.sessionScreen, "the session opens");
      assert.equal(getLaunchCallCount(), 1);
      assert.deepEqual(guardWarnings(app), []);
    } finally {
      stop(app);
    }
    assert.equal(fs.readFileSync(manifestPath, "utf8"), original);
  });

  test("a manifest with a guard keeps it", async () => {
    const { dir, manifestPath, added } = await addGuard();
    resetFakeCapsuleScripts();
    scriptEvents([]);
    const { app } = await launchApp({ manifestPath, workdir: dir });
    try {
      assert.ok(app.sessionScreen, "the session opens");
      assert.equal(getLaunchCallCount(), 1);
      assert.deepEqual(guardWarnings(app), []);
    } finally {
      stop(app);
    }
    assert.equal(fs.readFileSync(manifestPath, "utf8"), added);
  });
});

const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/hook-command-guard: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";
const NOT_PUBLISHED = MUR_INSTALL_NOT_PUBLISHED;

describe("S5: a failed install stops the launch and writes nothing", () => {
  // A manifest without inference.instruction_files, so the instruction-files edit has
  // something to write too.
  const withoutInstructionFiles = (): string => subscriptionManifest().replace("  instruction_files: [AGENTS.md, CLAUDE.md]\n", "");

  const failures: Array<[label: string, install: InstallArtifactFn, cause: string]> = [
    [
      "the registry did not answer",
      async (_n, _c, onOutput) => {
        onOutput(REGISTRY_UNREACHABLE);
        return { code: 1, signal: null };
      },
      "the artifact registry could not be reached",
    ],
    [
      "no version is published",
      async (_n, _c, onOutput) => {
        onOutput(NOT_PUBLISHED);
        return { code: 1, signal: null };
      },
      // mur's error line, code first; never the hint line that follows it.
      "`mur install murmur/hook-command-guard` failed: E-REG-001: " +
        NOT_PUBLISHED.split("\n")[0].replace("error[E-REG-001]: ", ""),
    ],
    [
      "mur cannot be started",
      async () => {
        throw new Error("spawn mur ENOENT");
      },
      "`mur` could not be started (spawn mur ENOENT)",
    ],
    [
      "mur exits 0 but the lock has no guard",
      async (_n, cwd) => {
        fs.writeFileSync(path.join(cwd, "murmur.lock"), "lock_version: 3\nartifacts:\n");
        return { code: 0, signal: null };
      },
      "`mur install murmur/hook-command-guard` failed: mur install exited 0 but murmur.lock has no entry for murmur/hook-command-guard",
    ],
  ];

  for (const [label, install, cause] of failures) {
    test(label, async () => {
      resetFakeCapsuleScripts();
      scriptEvents([]);
      const original = withoutInstructionFiles();
      assert.ok(!original.includes("instruction_files"));
      const { dir, manifestPath } = project(original);
      const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true, installArtifact: install });
      try {
        assert.ok(app.errorScreen, "the launch ends on the error screen");
        assert.equal(app.errorScreen.reason, commandGuardRefusal(manifestPath, cause));
        assert.equal(getLaunchCallCount(), 0);
      } finally {
        stop(app);
      }
      assert.equal(fs.readFileSync(manifestPath, "utf8"), original);
    });
  }
});

describe("S6: an artifacts: list nexus does not edit stops the launch before any install", () => {
  for (const [label, manifest] of [
    ["no artifacts: key", "name: guard-app-test\nversion: \"1.0.0\"\ninference:\n  transport: process\n  instruction_files: [AGENTS.md, CLAUDE.md]\n"],
    ["a non-empty flow list", "name: guard-app-test\nversion: \"1.0.0\"\nartifacts: [{ name: murmur/tool-read, runtime: tool }]\ninference:\n  transport: process\n"],
    ["YAML that does not parse", "name: guard-app-test\nartifacts:\n  - name: [\ninference:\n  transport: process\n"],
  ] as const) {
    test(label, async () => {
      resetFakeCapsuleScripts();
      scriptEvents([]);
      const { dir, manifestPath } = project(manifest);
      const list = findDeclaredArtifacts(manifest);
      assert.equal(list.ok, false);
      const reason = (list as { reason: string }).reason;
      assert.deepEqual(addCommandGuardDeclaration(manifest, "0.1.0"), { ok: false, kind: "unreadable", reason });
      // launchApp's default installArtifact throws: the refusal must come before it.
      const { app } = await launchApp({ manifestPath, workdir: dir, unconfined: true });
      try {
        assert.ok(app.errorScreen, "the launch ends on the error screen");
        assert.equal(
          app.errorScreen.reason,
          commandGuardRefusal(manifestPath, `nexus cannot add an entry to its artifacts: list: ${reason}`),
        );
        assert.equal(getLaunchCallCount(), 0);
      } finally {
        stop(app);
      }
      assert.equal(fs.readFileSync(manifestPath, "utf8"), manifest);
    });
  }
});

describe("S8: a refused call on the transcript", () => {
  test("shows the refusal where the call started, before the reply, and the turn completes", async () => {
    resetFakeCapsuleScripts();
    const events: FakeEvent[] = [
      { type: "TaskToolCallStartedEvent", taskId: "t1", toolCallId: "c1", toolName: "bash" },
      { type: "TaskArtifactUpdateEvent", taskId: "t1", artifact: { ...HOOK_REFUSAL_ARTIFACT, tool_call_id: "c1" } },
      { type: "TaskTextOutputEvent", taskId: "t1", text: "I did not delete it.", final: true },
      { type: "TaskStatusUpdateEvent", taskId: "t1", status: { state: "completed" }, final: true },
    ];
    const { dir, manifestPath } = project(subscriptionManifest());
    const result = await runScenario(events, "delete scratch", 300, { manifestPath, workdir: dir });
    try {
      assert.equal(result.app.errorScreen, null);
      // The refusal replaced the pending row in place, where the call started.
      const pendingAt = result.liveTaskSnapshots.find((s) => s.some((i) => i.kind === "pending"))!;
      const index = pendingAt.findIndex((i) => i.kind === "pending");
      const replaced = result.liveTaskSnapshots.find((s) => s.some((i) => i.kind === "tool"))!;
      assert.equal(replaced[index].kind, "tool");

      const last = result.messages[result.messages.length - 1];
      assert.equal(last.role, "agent");
      assert.equal(last.finalState, "completed");
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      assert.deepEqual(last.items.map((i: any) => i.kind), ["tool", "text"]);

      // The committed turn, as its fold opens: the refusal, then the reply.
      const lines = new AgentTask("completed", last.items, { layout: "linear" }).render(100).map(stripAnsi);
      const refused = lines.findIndex((l) => l.includes("· Refused by hook-command-guard"));
      const reply = lines.findIndex((l) => l.includes("I did not delete it."));
      assert.ok(refused >= 0, lines.join("\n"));
      assert.ok(reply > refused, lines.join("\n"));
      const transcript = lines.join("\n");
      assert.ok(transcript.includes("rules[0] (recursive-force-delete)"), transcript);
      assert.ok(transcript.includes("rm -rf ./scratch"), transcript);
      assert.ok(!transcript.includes("Retrying it unchanged"), transcript);

      // The committed transcript itself: the turn ended, nothing pending, no nexus error.
      const committed = result.commits.flat().map(stripAnsi).join("\n");
      assert.ok(committed.includes("I did not delete it."), committed);
      assert.ok(!result.finalLiveFrame.map(stripAnsi).some((l) => l.includes("bash…")), "no pending row is left");
    } finally {
      stop(result.app);
    }
  });
});
