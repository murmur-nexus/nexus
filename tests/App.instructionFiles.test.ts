// Coverage for App.doLaunch()'s manifest reconcile: a local launch adds
// `inference.instruction_files` to a manifest without it, in the same single write
// that adds the murmur/tool-github entry, and an `inference:` the splice cannot edit
// launches unchanged behind a warning.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const realPreflight = await import("../src/preflight.js");
let checkGithubTokenCalls = 0;
let checkGithubTokenResult: ReturnType<typeof realPreflight.checkGithubToken> = { ok: true };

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
const { reconcileInstructionFiles } = await import("../src/manifestInstructionFiles.js");
const { buildCommitAttributionSection, COMMIT_ATTRIBUTION_HEADING, NEXUS_CO_AUTHOR_LINE } = await import("../src/commitAttribution.js");
const { buildGithubToolInstructionsSection } = await import("../src/manifestTemplate.js");

const WARNING_TITLE = "Project instruction files not added";
const LINE = "instruction_files: [AGENTS.md, CLAUDE.md]";

// A nexus-written process manifest from before the key. It already grants the harness
// what its driver declares it needs, so a launch's only edit is the key.
const NEXUS_MANIFEST = `name: test-capsule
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
  harness:
    paths:
      - path: ~/.claude
        access: read-write
  network:
    allow:
      - api.anthropic.com

inference:
  transport: process
  max_turns: 100
  system_prompt_file: ./instructions.md
  driver:
    artifact: murmur/driver-claude-code

lifecycle:
  task_acceptance: queue
  queue_depth: 8
  after_task: sleep
  shell_grace_secs: 600
  conversation: threaded
`;

const WITH_KEY = NEXUS_MANIFEST.replace(
  "  system_prompt_file: ./instructions.md\n",
  `  system_prompt_file: ./instructions.md\n  ${LINE}\n`,
);

const FLOW_MANIFEST = `name: test-capsule
version: "1.0.0"
inference: {transport: process}
lifecycle:
  task_acceptance: queue
  after_task: sleep
  conversation: threaded
`;

// An instructions.md as a launch leaves it: the commit-attribution section is
// already there, so a launch has nothing to add to it.
const LEGACY_INSTRUCTIONS = "# test-capsule\n\n## Model\n\nSubscription.\n";
const INSTRUCTIONS = "# test-capsule\n\n" + buildCommitAttributionSection() + "\n## Model\n\nSubscription.\n";

const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/tool-github: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-app-instructionfiles-test-"));
}

/**
 * A temp project holding `manifest` and an instructions.md holding `instructions`
 * (none when null), with acme/widgets on GitHub as `origin` when `github`.
 */
function project(
  manifest: string,
  github = false,
  instructions: string | null = INSTRUCTIONS,
): { dir: string; manifestPath: string } {
  const dir = makeTmpDir();
  if (github) {
    fs.mkdirSync(path.join(dir, ".git"));
    fs.writeFileSync(
      path.join(dir, ".git", "config"),
      '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://github.com/acme/widgets.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
  }
  const manifestPath = path.join(dir, "murmur.yaml");
  fs.writeFileSync(manifestPath, manifest);
  if (instructions !== null) fs.writeFileSync(path.join(dir, "instructions.md"), instructions);
  return { dir, manifestPath };
}

function withStdinTTY<T>(value: boolean | undefined, fn: () => Promise<T>): Promise<T> {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true });
  return fn().finally(() => {
    if (descriptor) Object.defineProperty(process.stdin, "isTTY", descriptor);
    else delete (process.stdin as { isTTY?: boolean }).isTTY;
  });
}

type Warning = { title: string; detail: string };

/** Launches against `manifestPath` in `dir`, asserts the session mounted, and returns the launch's warnings. */
async function launch(
  dir: string,
  manifestPath: string,
  extra: Record<string, unknown> = {},
): Promise<Warning[]> {
  return withStdinTTY(true, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir, ...extra });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    try {
      assert.equal(appAny.githubTokenScreen, null);
      assert.equal(appAny.errorScreen, null);
      assert.ok(appAny.sessionScreen, "the session screen mounts");
      return [...appAny.launchWarnings] as Warning[];
    } finally {
      if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
    }
  });
}

const installWritingLock = async (_name: string, cwd: string) => {
  fs.writeFileSync(
    path.join(cwd, "murmur.lock"),
    "lock_version: 3\nartifacts:\n- name: murmur/tool-github\n  resolved_version: 0.2.0\n  sha256:\n    any: abc\n",
  );
  return { code: 0, signal: null };
};

test("S10: a launch adds the key once; a second launch writes nothing", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  const { dir, manifestPath } = project(NEXUS_MANIFEST);

  const first = await launch(dir, manifestPath);
  const afterFirst = fs.readFileSync(manifestPath, "utf8");
  assert.equal(afterFirst, reconcileInstructionFiles(NEXUS_MANIFEST).text);
  assert.equal(afterFirst, WITH_KEY);
  const mtime = fs.statSync(manifestPath).mtimeMs;

  await new Promise((resolve) => setTimeout(resolve, 20));
  resetFakeCapsuleScripts();
  const second = await launch(dir, manifestPath);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), afterFirst);
  assert.equal(fs.statSync(manifestPath).mtimeMs, mtime, "an unchanged manifest is not written");

  for (const warnings of [first, second]) assert.ok(!warnings.some((w) => w.title === WARNING_TITLE));
  assert.equal(checkGithubTokenCalls, 0);
});

test("a launch grants the harness what its driver declares it needs, once", async () => {
  resetFakeCapsuleScripts();
  const bare = NEXUS_MANIFEST.replace(/  harness:\n[\s\S]*?      - api\.anthropic\.com\n/, "");
  assert.ok(!bare.includes("harness:") && !bare.includes("api.anthropic.com"));
  const { dir, manifestPath } = project(bare);

  await launch(dir, manifestPath);
  // Grants plus the instruction-files key: exactly the current nexus-written manifest.
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);
  const mtime = fs.statSync(manifestPath).mtimeMs;

  await new Promise((resolve) => setTimeout(resolve, 20));
  resetFakeCapsuleScripts();
  await launch(dir, manifestPath);
  assert.equal(fs.statSync(manifestPath).mtimeMs, mtime, "a manifest that grants both is not written");
});

test("a launch with the harness path granted read-only warns and leaves the grant alone", async () => {
  resetFakeCapsuleScripts();
  const readOnly = WITH_KEY.replace("access: read-write", "access: read");
  const { dir, manifestPath } = project(readOnly);

  const warnings = await launch(dir, manifestPath);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), readOnly);
  assert.equal(warnings.filter((w) => w.title === "Harness access not added").length, 1, JSON.stringify(warnings));
});

test("S10: a manifest that opted out with instruction_files: [] is never written", async () => {
  resetFakeCapsuleScripts();
  const optedOut = WITH_KEY.replace(LINE, "instruction_files: []");
  const { dir, manifestPath } = project(optedOut);
  const mtime = fs.statSync(manifestPath).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));

  const warnings = await launch(dir, manifestPath);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), optedOut);
  assert.equal(fs.statSync(manifestPath).mtimeMs, mtime);
  assert.ok(!warnings.some((w) => w.title === WARNING_TITLE));
});

test("S11: a flow-style inference: launches unchanged behind one warning naming the manifest and the line", async () => {
  resetFakeCapsuleScripts();
  const { dir, manifestPath } = project(FLOW_MANIFEST);

  const warnings = await launch(dir, manifestPath);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), FLOW_MANIFEST);
  const ours = warnings.filter((w) => w.title === WARNING_TITLE);
  assert.equal(ours.length, 1, JSON.stringify(warnings));
  assert.ok(ours[0].detail.includes(manifestPath));
  assert.ok(ours[0].detail.includes(LINE));
});

test("S12a: GitHub workdir with a token: one write carries both the tool-github entry and the key", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath } = project(NEXUS_MANIFEST, true);
  const calls: string[] = [];
  const writes: string[] = [];
  const realWrite = fs.writeFileSync;
  const spy = mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    if (args[0] === manifestPath) writes.push(String(args[1]));
    return realWrite(...args);
  });

  try {
    await launch(dir, manifestPath, {
      installArtifact: async (name: string, cwd: string) => {
        calls.push(name);
        return installWritingLock(name, cwd);
      },
    });
  } finally {
    spy.mock.restore();
  }

  assert.deepEqual(calls, ["murmur/tool-github"]);
  assert.equal(checkGithubTokenCalls, 1);
  assert.equal(writes.length, 1, "the manifest is written once");
  const manifest = fs.readFileSync(manifestPath, "utf8");
  assert.equal(writes[0], manifest);
  assert.match(manifest, /^  - name: murmur\/tool-github\n    runtime: tool\n    version: "0\.2\.0"\n/m);
  assert.ok(manifest.includes(`  system_prompt_file: ./instructions.md\n  ${LINE}\n`));
});

test("S12b: a failed tool-github install still writes the key, and only the key", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath } = project(NEXUS_MANIFEST, true);

  const warnings = await launch(dir, manifestPath, {
    installArtifact: async (_name: string, _cwd: string, onOutput: (chunk: string) => void) => {
      onOutput(REGISTRY_UNREACHABLE);
      return { code: 1, signal: null };
    },
  });

  assert.equal(checkGithubTokenCalls, 1);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);
  assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), INSTRUCTIONS);
  assert.equal(warnings.filter((w) => w.title === "GitHub tool not added").length, 1);
  assert.ok(!warnings.some((w) => w.title === WARNING_TITLE));
});

test("S12c: no remote and no entry: the key is still added, and the token is never checked", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  const { dir, manifestPath } = project(NEXUS_MANIFEST);

  await launch(dir, manifestPath);

  assert.equal(checkGithubTokenCalls, 0);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);
});

test("a manifest gated on its token gets the key before the token screen shows", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  checkGithubTokenResult = { ok: false, reason: "GITHUB_TOKEN is not set; this capsule's tool-github needs it to launch.", hint: "hint text" };
  const { dir, manifestPath } = project(NEXUS_MANIFEST, true);
  await withStdinTTY(true, async () => {
    // A failing token with no entry adds no entry and does not gate.
    const { app } = await launchApp({ manifestPath, workdir: dir });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.sessionScreen);
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);

  // The same manifest with the entry gates, and has already been written.
  const entry =
    '  - name: murmur/tool-github\n    runtime: tool\n    version: "0.2.0"\n    gateway:\n      endpoint: https://api.github.com\n      api_key: ${GITHUB_TOKEN}\n    config:\n      config_version: 1\n      repo: acme/widgets\n';
  const withEntry = NEXUS_MANIFEST.replace('    version: "0.2.0"\n\n', `    version: "0.2.0"\n${entry}\n`);
  fs.writeFileSync(manifestPath, withEntry);
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  await withStdinTTY(true, async () => {
    const { app } = await launchApp({ manifestPath, workdir: dir });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const appAny = app as any;
    assert.ok(appAny.githubTokenScreen, "the token screen gates the launch");
    if (appAny.aliveTimer) clearInterval(appAny.aliveTimer);
  });
  assert.equal(checkGithubTokenCalls, 1);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), reconcileInstructionFiles(withEntry).text);
  assert.ok(fs.readFileSync(manifestPath, "utf8").includes(LINE));
});

test("commit attribution: a non-GitHub launch adds the section to an instructions.md without it", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenCalls = 0;
  const { dir, manifestPath } = project(NEXUS_MANIFEST, false, LEGACY_INSTRUCTIONS);

  await launch(dir, manifestPath);

  const md = fs.readFileSync(path.join(dir, "instructions.md"), "utf8");
  assert.equal(md, INSTRUCTIONS);
  assert.ok(md.split("\n").includes(COMMIT_ATTRIBUTION_HEADING));
  assert.ok(md.includes(NEXUS_CO_AUTHOR_LINE));
  assert.equal(checkGithubTokenCalls, 0);
  // The manifest is exactly what it is without the attribution reconcile.
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);

  // A second launch writes neither file.
  const mtime = fs.statSync(path.join(dir, "instructions.md")).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  resetFakeCapsuleScripts();
  await launch(dir, manifestPath);
  assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), INSTRUCTIONS);
  assert.equal(fs.statSync(path.join(dir, "instructions.md")).mtimeMs, mtime);
});

test("commit attribution: a GitHub launch that adds tool-github leaves both sections, in one write each", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenResult = { ok: true };
  const legacy = project(NEXUS_MANIFEST, true, LEGACY_INSTRUCTIONS);
  const current = project(NEXUS_MANIFEST, true, INSTRUCTIONS);
  const instructionsPath = path.join(legacy.dir, "instructions.md");
  const writes: string[] = [];
  const realWrite = fs.writeFileSync;
  const spy = mock.method(fs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
    if (args[0] === instructionsPath) writes.push(String(args[1]));
    return realWrite(...args);
  });
  try {
    await launch(legacy.dir, legacy.manifestPath, { installArtifact: installWritingLock });
  } finally {
    spy.mock.restore();
  }
  resetFakeCapsuleScripts();
  await launch(current.dir, current.manifestPath, { installArtifact: installWritingLock });

  const md = fs.readFileSync(instructionsPath, "utf8");
  assert.equal(writes.length, 1, "instructions.md is written once");
  // The attribution section goes in first; tool-github's reconcile then splices its
  // own section in right after it, as it splices it in after whatever precedes ## Model.
  assert.equal(
    md,
    "# test-capsule\n\n" + buildCommitAttributionSection() + buildGithubToolInstructionsSection() + "\n## Model\n\nSubscription.\n",
  );
  assert.equal(md, fs.readFileSync(path.join(current.dir, "instructions.md"), "utf8"));
  // The manifest is exactly what it is without the attribution reconcile.
  const manifest = fs.readFileSync(legacy.manifestPath, "utf8");
  assert.match(manifest, /^  - name: murmur\/tool-github\n/m);
  assert.equal(manifest, fs.readFileSync(current.manifestPath, "utf8"));
});

test("commit attribution: a failed tool-github install still adds the section", async () => {
  resetFakeCapsuleScripts();
  checkGithubTokenResult = { ok: true };
  const { dir, manifestPath } = project(NEXUS_MANIFEST, true, LEGACY_INSTRUCTIONS);

  await launch(dir, manifestPath, {
    installArtifact: async (_name: string, _cwd: string, onOutput: (chunk: string) => void) => {
      onOutput(REGISTRY_UNREACHABLE);
      return { code: 1, signal: null };
    },
  });

  assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), INSTRUCTIONS);
  assert.equal(fs.readFileSync(manifestPath, "utf8"), WITH_KEY);
});

test("commit attribution: a project without instructions.md still has none after a launch", async () => {
  for (const github of [false, true]) {
    resetFakeCapsuleScripts();
    checkGithubTokenResult = { ok: true };
    const { dir, manifestPath } = project(NEXUS_MANIFEST, github, null);

    await launch(dir, manifestPath, { installArtifact: installWritingLock });

    assert.equal(fs.existsSync(path.join(dir, "instructions.md")), false, `github=${github}`);
  }
});
