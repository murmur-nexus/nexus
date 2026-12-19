// Coverage for App.doLaunch()'s murmur/tool-github reconciliation/gate wiring: a
// manifest that never declared the entry must never even call checkGithubToken, a
// manifest that already declares it but whose token doesn't resolve blocks the launch
// behind GithubTokenScreen (TTY) or ErrorScreen (non-TTY) — mirroring
// App.installPrompt.test.ts's structure for the analogous E-RUN-008 branch — and a
// GitHub workdir with a token gets the tool installed and the entry written, or, when
// the install fails, a launch without it and a warning.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const realPreflight = await import("../src/preflight.js");
let checkGithubTokenCalls = 0;
let checkGithubTokenResult: ReturnType<typeof realPreflight.checkGithubToken> = { ok: false, reason: "not set", hint: "hint" };

mock.module(new URL("../src/preflight.ts", import.meta.url).href, {
  namedExports: {
    ...realPreflight,
    checkGithubToken: () => {
      checkGithubTokenCalls++;
      return checkGithubTokenResult;
    },
  },
});

const { launchApp, resetFakeCapsuleScripts } = await import("./support/streamHarness.js");
const { buildCommitAttributionSection } = await import("../src/commitAttribution.js");

// An instructions.md as a launch leaves it: the commit-attribution section is
// already there, so the only edit a launch can make is tool-github's section.
const INSTRUCTIONS = "# test-capsule\n\n" + buildCommitAttributionSection() + "\n## Model\n\nSubscription.\n";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-githubtoken-test-"));
}

const PLAIN_MANIFEST = `name: test-capsule
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.2.0"

capabilities:
  env:
    allow:
      - HOME
      - PATH

inference:
  transport: process
  instruction_files: [AGENTS.md, CLAUDE.md]
`;

const MANIFEST_WITH_ENTRY = `name: test-capsule
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.2.0"
  - name: murmur/tool-github
    runtime: tool
    version: "0.2.0"
    gateway:
      endpoint: https://api.github.com
      api_key: \${GITHUB_TOKEN}
    config:
      config_version: 1
      repo: acme/widgets
      allow_merge: true
      merge_methods: [squash]
      pr_footer: "Generated with Murmur Nexus"
      merge_trailer: "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>"

capabilities:
  env:
    allow:
      - HOME
      - PATH

inference:
  transport: process
  instruction_files: [AGENTS.md, CLAUDE.md]
`;

function withStdinTTY<T>(value: boolean | undefined, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return fn().finally(() => {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
}

test("a manifest without the entry, in a non-GitHub workdir, never calls checkGithubToken", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  const dir = makeTmpDir();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, PLAIN_MANIFEST);
  fs.writeFileSync(path.join(dir, "instructions.md"), INSTRUCTIONS);

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir });
    assert.equal(checkGithubTokenCalls, 0);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    assert.equal((app as any).githubTokenScreen, null);
  });

  assert.equal(fs.readFileSync(manifestPath, "utf8"), PLAIN_MANIFEST);
});

test("TTY: a manifest that already has the entry, with a failing token, mounts GithubTokenScreen and blocks launch", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: false, reason: "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.", hint: "hint text" };
  const dir = makeTmpDir();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, MANIFEST_WITH_ENTRY);
  fs.writeFileSync(path.join(dir, "instructions.md"), INSTRUCTIONS);

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir });
    assert.ok(checkGithubTokenCalls >= 1);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.githubTokenScreen, "githubTokenScreen should be mounted");
    assert.equal(appAny.sessionScreen, null);
  });
});

test("non-TTY: the same failing-token case falls back to ErrorScreen with the reason and hint", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: false, reason: "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.", hint: "hint text" };
  const dir = makeTmpDir();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, MANIFEST_WITH_ENTRY);
  fs.writeFileSync(path.join(dir, "instructions.md"), INSTRUCTIONS);

  await withStdinTTY(false, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.errorScreen, "errorScreen should be mounted");
    assert.equal(appAny.githubTokenScreen, null);
  });
});

test("a manifest that already has the entry, with a passing token, launches normally", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const dir = makeTmpDir();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, MANIFEST_WITH_ENTRY);
  fs.writeFileSync(path.join(dir, "instructions.md"), INSTRUCTIONS);

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.githubTokenScreen, null);
    assert.ok(appAny.sessionScreen, "sessionScreen should be mounted once the launch proceeds");
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
});

// mur's output for `mur install murmur/tool-github` with the source unreachable.
const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";

/** A temp project whose `origin` is acme/widgets on GitHub, holding `manifest` and an instructions.md. */
function githubWorkdir(manifest: string): { dir: string; manifestPath: string; instructionsPath: string } {
  const dir = makeTmpDir();
  fs.mkdirSync(path.join(dir, ".git"));
  fs.writeFileSync(
    path.join(dir, ".git", "config"),
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  );
  const manifestPath = path.join(dir, "murmur.yaml");
  const instructionsPath = path.join(dir, "instructions.md");
  fs.writeFileSync(manifestPath, manifest);
  fs.writeFileSync(instructionsPath, INSTRUCTIONS);
  return { dir, manifestPath, instructionsPath };
}

type InstallCall = [name: string, cwd: string];

test("GitHub workdir with a token: the tool is installed and the pinned entry and section are written", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath, instructionsPath } = githubWorkdir(PLAIN_MANIFEST);
  const calls: InstallCall[] = [];

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      installArtifact: async (name, cwd) => {
        calls.push([name, cwd]);
        fs.writeFileSync(
          path.join(cwd, "murmur.lock"),
          "lock_version: 3\nartifacts:\n- name: murmur/tool-github\n  resolved_version: 0.2.0\n  sha256:\n    any: abc\n",
        );
        return { code: 0, signal: null };
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.githubTokenScreen, null);
    assert.ok(appAny.sessionScreen, "sessionScreen should be mounted once the launch proceeds");
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  assert.deepEqual(calls, [["murmur/tool-github", dir]]);
  assert.equal(checkGithubTokenCalls, 1);
  const manifest = fs.readFileSync(manifestPath, "utf8");
  assert.match(manifest, /^  - name: murmur\/tool-github\n    runtime: tool\n    version: "0\.2\.0"\n/m);
  assert.match(manifest, /^      repo: acme\/widgets$/m);
  assert.ok(fs.readFileSync(instructionsPath, "utf8").includes("## Pushing and opening pull requests\n"));
});

test("GitHub workdir with a token: a failed install writes nothing and launches with a warning", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath, instructionsPath } = githubWorkdir(PLAIN_MANIFEST);
  let calls = 0;

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      installArtifact: async (_name, _cwd, onOutput) => {
        calls++;
        onOutput(REGISTRY_UNREACHABLE);
        return { code: 1, signal: null };
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.equal(appAny.githubTokenScreen, null);
    assert.ok(appAny.sessionScreen, "the launch proceeds without the tool");
    assert.deepEqual(
      appAny.launchWarnings.filter((w: { title: string }) => w.title === "GitHub tool not added"),
      [
        {
          title: "GitHub tool not added",
          detail:
            "The artifact registry could not be reached, so murmur/tool-github was not installed and this session cannot push or open pull requests. Nexus tries again the next time it launches here.",
        },
      ],
    );
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), PLAIN_MANIFEST);
  assert.equal(fs.readFileSync(instructionsPath, "utf8"), INSTRUCTIONS);
});

test("GitHub workdir whose manifest already has the entry: no install runs", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath } = githubWorkdir(MANIFEST_WITH_ENTRY);
  let calls = 0;

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      installArtifact: async () => {
        calls++;
        return { code: 0, signal: null };
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.sessionScreen);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), MANIFEST_WITH_ENTRY);
});

test("a non-GitHub workdir with a token: no install runs", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const dir = makeTmpDir();
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, PLAIN_MANIFEST);
  fs.writeFileSync(path.join(dir, "instructions.md"), INSTRUCTIONS);
  let calls = 0;

  await withStdinTTY(true, async () => {
    const { app } = await launchApp({
      manifestPath,
      workdir: dir,
      installArtifact: async () => {
        calls++;
        return { code: 0, signal: null };
      },
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.sessionScreen);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });

  assert.equal(calls, 0);
  assert.equal(checkGithubTokenCalls, 0);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), PLAIN_MANIFEST);
});
