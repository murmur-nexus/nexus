import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { buildScopeLines, renderCapsuleHeader } from "../src/screens/SessionScreen.js";
import type { ScopeInfo } from "../src/screens/SessionScreen.js";
import type { CapsuleHandle } from "../src/client.js";
import type { LaunchProfile } from "../src/launchProfile.js";
import type { ReportedHostPath } from "../src/hostPaths.js";
import { stripAnsi } from "../src/tui/utils.js";

function fakeCapsule(over: Partial<Record<"inferenceDriverArtifact" | "inferenceModel" | "inferenceEffort" | "inferenceThinking", string>> = {}): CapsuleHandle {
  return {
    name: "coding-agent",
    version: "1.0.0",
    sessionId: "abc123",
    pid: 4821,
    inferenceDriverArtifact: undefined,
    inferenceModel: undefined,
    inferenceEffort: undefined,
    inferenceThinking: undefined,
    ...over,
  } as unknown as CapsuleHandle;
}

function localProfile(overrides: Partial<LaunchProfile> = {}): LaunchProfile {
  return {
    workdir: "/space/proj",
    filesystemAllow: ["/space/proj", "/space/proj-worktrees"],
    kernelEnforced: true,
    enforcementNote: "kernel-enforced via Landlock (Linux 5.13+)",
    sealed: false,
    ...overrides,
  };
}

const HARNESS_GRANTS = { paths: ["~/.claude (read-write)"], hosts: ["api.anthropic.com"] };

describe("buildScopeLines", () => {
  test("two-path form: names both paths and the enforcement status", () => {
    const scope: ScopeInfo = { kind: "local", profile: localProfile() };
    const lines = buildScopeLines(scope);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /\/space\/proj/);
    assert.match(lines[0], /\/space\/proj-worktrees/);
    assert.match(lines[1], /Landlock/);
  });

  test("two-path form on a host with no kernel enforcement never claims protection", () => {
    const scope: ScopeInfo = {
      kind: "local",
      profile: localProfile({
        kernelEnforced: false,
        enforcementNote: "this platform has no kernel filesystem-enforcement equivalent — scope is by convention only, not kernel-enforced",
      }),
    };
    const lines = buildScopeLines(scope);
    assert.match(lines[1], /not active/);
    assert.match(lines[1], /convention only/);
  });

  test("sealed form: states no network, no exec, and omits the two-path form", () => {
    const scope: ScopeInfo = { kind: "local", profile: localProfile({ sealed: true }) };
    const lines = buildScopeLines(scope);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /no network/);
    assert.match(lines[0], /no exec/);
  });

  test("process transport: the harness line names what the manifest grants it", () => {
    const scope: ScopeInfo = { kind: "local", profile: localProfile(), harness: HARNESS_GRANTS };
    const lines = buildScopeLines(scope);
    assert.equal(lines.length, 3);
    assert.match(lines[1], /^enforcement: .*Landlock/);
    assert.doesNotMatch(lines[1], /tools only/);
    assert.equal(lines[2], "harness: confined by the manifest — ~/.claude (read-write), api.anthropic.com");
  });

  test("process transport with no grants says so", () => {
    const lines = buildScopeLines({ kind: "local", profile: localProfile(), harness: { paths: [], hosts: [] } });
    assert.equal(lines[2], "harness: confined by the manifest — no host paths or hosts");
  });

  test("process transport on a host with no kernel enforcement does not claim confinement", () => {
    const scope: ScopeInfo = {
      kind: "local",
      profile: localProfile({ kernelEnforced: false, enforcementNote: "scope is by convention only, not kernel-enforced" }),
      harness: HARNESS_GRANTS,
    };
    const lines = buildScopeLines(scope);
    assert.match(lines[1], /not active/);
    assert.equal(lines[2], "harness: grants declared, not kernel-enforced — ~/.claude (read-write), api.anthropic.com");
  });

  test("remote-not-applicable form: makes no scope claim", () => {
    const scope: ScopeInfo = { kind: "remote" };
    const lines = buildScopeLines(scope);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /not applicable/);
  });
});

describe("renderCapsuleHeader", () => {
  test("includes the scope lines in the rendered box for a local session", () => {
    const rows = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "local", profile: localProfile() }, 100);
    const joined = rows.join("\n");
    assert.match(joined, /\/space\/proj-worktrees/);
    assert.match(joined, /Landlock/);
  });

  test("shows the remote line and no local scope claim for a remote session", () => {
    const rows = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "remote" }, 100);
    const joined = rows.join("\n");
    assert.match(joined, /not applicable/);
    assert.doesNotMatch(joined, /worktrees/);
  });

  test("omitting resumeInfo produces byte-identical output to before --continue/--resume existed", () => {
    const withoutArg = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "remote" }, 100);
    const withUndefined = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "remote" }, 100, undefined);
    assert.deepStrictEqual(withoutArg, withUndefined);
  });

  test("resumeInfo adds a distinguishable 'resumed' line absent from the fresh-session header", () => {
    const fresh = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "remote" }, 100);
    const resumed = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "remote" }, 100, {
      sessionId: "ses_abc123",
      messageCount: 4,
    });
    assert.doesNotMatch(fresh.join("\n"), /resumed/i);
    assert.match(resumed.join("\n"), /resumed/i);
    assert.match(resumed.join("\n"), /ses_abc123/);
    // The added line uses a color code distinct from the dim scope/workdir lines.
    assert.match(resumed.join("\n"), /\x1b\[38;5;214m/);
  });
});

describe("renderCapsuleHeader: effort and thinking (S11)", () => {
  const MODEL = { inferenceDriverArtifact: "murmur/driver-anthropic", inferenceModel: "claude-sonnet-5" };
  const secondRow = (over: Parameters<typeof fakeCapsule>[0], authLabel?: string): string =>
    stripAnsi(renderCapsuleHeader(fakeCapsule(over), "/space/proj", { kind: "remote" }, 200, undefined, undefined, authLabel)[3])
      .replace(/^│\s*|\s*│$/g, "");

  test("neither set: the header is the rows it was before effort and thinking existed", () => {
    const rows = renderCapsuleHeader(fakeCapsule(MODEL), "/space/proj", { kind: "remote" }, 100, undefined, undefined, "API key");
    assert.deepEqual(rows, [
      "",
      "╭───────────────────────────────────────────────────────────╮",
      "│  \x1b[32m∞\x1b[0m coding-agent@v1.0.0                                    │",
      "│  \x1b[2mmurmur/driver-anthropic  ·  claude-sonnet-5  ·  API key\x1b[0m  │",
      "│  \x1b[2m/space/proj\x1b[0m                                              │",
      "│  \x1b[2mremote session — filesystem scope not applicable\x1b[0m         │",
      "╰───────────────────────────────────────────────────────────╯",
      "",
    ]);
  });

  test("thinking only: `thinking <word>` after the model, before the auth label", () => {
    assert.equal(
      secondRow({ ...MODEL, inferenceThinking: "enabled" }, "API key"),
      "murmur/driver-anthropic  ·  claude-sonnet-5  ·  thinking enabled  ·  API key",
    );
  });

  test("effort only: `effort <word>` after the model", () => {
    assert.equal(secondRow({ ...MODEL, inferenceEffort: "high" }), "murmur/driver-anthropic  ·  claude-sonnet-5  ·  effort high");
  });

  test("both: effort, then thinking, then the auth label", () => {
    assert.equal(
      secondRow({ ...MODEL, inferenceEffort: "xhigh", inferenceThinking: "disabled" }, "subscription"),
      "murmur/driver-anthropic  ·  claude-sonnet-5  ·  effort xhigh  ·  thinking disabled  ·  subscription",
    );
  });
});

// Two host folders as `mur run --explain-scope --json` reports them, in murmur's order.
const HOST_PATHS: readonly ReportedHostPath[] = [
  { path: "/home/me/.cargo", declared: "~/.cargo", access: "read-write", mechanism: "landlock", credentialLocation: null },
  { path: "/home/me/.config/gh", declared: "/home/me/.config/gh", access: "read", mechanism: "landlock", credentialLocation: "gh" },
];
const HOST_PATHS_LINE = "host paths: /home/me/.cargo (read-write), /home/me/.config/gh (read)";

describe("buildScopeLines: host paths", () => {
  test("a local scope ends with the host paths line, after the enforcement line", () => {
    const before = buildScopeLines({ kind: "local", profile: localProfile() });
    const lines = buildScopeLines({ kind: "local", profile: localProfile(), hostPaths: HOST_PATHS });
    assert.deepEqual(lines, [...before, HOST_PATHS_LINE]);
  });

  test("a harness scope puts it after the harness line", () => {
    const before = buildScopeLines({ kind: "local", profile: localProfile(), harness: HARNESS_GRANTS });
    const lines = buildScopeLines({ kind: "local", profile: localProfile(), harness: HARNESS_GRANTS, hostPaths: HOST_PATHS });
    assert.match(before.at(-1)!, /^harness: confined by the manifest/);
    assert.deepEqual(lines, [...before, HOST_PATHS_LINE]);
  });

  test("a sealed scope puts it after the sealed line", () => {
    const lines = buildScopeLines({ kind: "local", profile: localProfile({ sealed: true }), hostPaths: HOST_PATHS });
    assert.deepEqual(lines, ["sealed: no network, no exec", HOST_PATHS_LINE]);
  });

  test("none reported, or none given, leaves the lines exactly as they were", () => {
    for (const profile of [localProfile(), localProfile({ sealed: true }), localProfile({ kernelEnforced: false })]) {
      for (const harness of [undefined, HARNESS_GRANTS]) {
        const plain = buildScopeLines({ kind: "local", profile, ...(harness ? { harness } : {}) });
        const empty = buildScopeLines({ kind: "local", profile, ...(harness ? { harness } : {}), hostPaths: [] });
        assert.deepEqual(empty, plain);
        assert.ok(plain.every((line) => !line.startsWith("host paths:")));
      }
    }
    assert.deepEqual(buildScopeLines({ kind: "remote" }), ["remote session — filesystem scope not applicable"]);
  });

  test("an empty host paths list draws a header byte-identical to one without", () => {
    const plain = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "local", profile: localProfile() }, 100);
    const empty = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "local", profile: localProfile(), hostPaths: [] }, 100);
    assert.deepStrictEqual(empty, plain);
  });

  test("a narrow header wraps the line but keeps every entry", () => {
    const rows = renderCapsuleHeader(fakeCapsule(), "/space/proj", { kind: "local", profile: localProfile(), hostPaths: HOST_PATHS }, 40);
    const text = rows.map((row) => stripAnsi(row).replace(/[│╭╮╰╯─]/g, "").trim()).join(" ");
    for (const piece of ["host paths:", "/home/me/.cargo", "(read-write),", "/home/me/.config/gh", "(read)"]) {
      assert.ok(text.includes(piece), `header lost ${piece}: ${text}`);
    }
    for (const row of rows) assert.ok(stripAnsi(row).length <= 40, `row wider than the terminal: ${row}`);
  });
});

describe("buildScopeLines — unconfined", () => {
  test("launched with --unconfined: no filesystem scope", () => {
    assert.deepEqual(buildScopeLines({ kind: "unconfined", requested: true }), [
      "scope: none — launched with --unconfined: no filesystem scope",
    ]);
  });

  test("reported unconfined by mur without the flag", () => {
    assert.deepEqual(buildScopeLines({ kind: "unconfined", requested: false }), [
      "scope: none — mur reports this session unconfined",
    ]);
  });
});
