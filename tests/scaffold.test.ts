import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { formatScaffoldFailure, scaffoldCapsule } from "../src/scaffold.js";
import type { InstallArtifactFn, ScaffoldProgress } from "../src/scaffold.js";
import { requiredArtifacts } from "../src/manifestTemplate.js";
import { parseMurDiagnostics } from "../src/murDiagnostics.js";
import { readLockedVersions } from "../src/murmurLock.js";
import { parse as parseYaml } from "yaml";

function makeTmpDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-scaffold-test-")));
}

/** Every path under `dir`, with each file's bytes, for comparing a directory before and after. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "";
        walk(full);
      } else {
        out[rel] = fs.readFileSync(full, "latin1");
      }
    }
  };
  walk(dir);
  return out;
}

// Stands in for `mur install <name>`: checks it runs against the seed, installs a
// payload under .murmur/artifacts/<scope>/<name>/<version>/ and appends the lock
// entry mur would write.
const VERSIONS: Record<string, string> = {
  "murmur/driver-anthropic": "0.10.0",
  "murmur/driver-openai": "0.9.0",
  "murmur/driver-claude-code": "0.4.0",
  "murmur/tool-read": "0.1.0",
  "murmur/tool-write": "0.1.0",
  "murmur/tool-edit": "0.1.0",
  "murmur/tool-find": "0.1.0",
  "murmur/hook-compact": "0.8.0",
  "murmur/hook-diff-summary": "0.13.0",
  "murmur/tool-corpus": "0.3.0",
  "murmur/tool-nexus-trigger": "0.1.0",
};

interface Call {
  readonly name: string;
  readonly cwd: string;
}

/** Where mur keeps the payload of `name` (scoped) at `version` in a project store. */
function payloadPath(dir: string, name: string, version: string): string {
  return path.join(dir, ".murmur", "artifacts", ...name.split("/"), version, `${name.split("/")[1]}-${version}.mur.zip`);
}

function fakeInstall(
  opts: {
    failOn?: string;
    output?: string;
    noLockEntryFor?: string;
    /** Versions to pin in place of VERSIONS'. */
    versions?: Record<string, string>;
    /** Runs after the payload of `name` is written, before the outcome is decided. */
    afterPayload?: (name: string, cwd: string) => void;
  } = {},
): {
  install: InstallArtifactFn;
  calls: Call[];
} {
  const calls: Call[] = [];
  const install: InstallArtifactFn = async (name, cwd, onOutput) => {
    calls.push({ name, cwd });
    const versions = { ...VERSIONS, ...opts.versions };
    assert.ok(fs.existsSync(path.join(cwd, "murmur.yaml")), "mur install finds the project by its murmur.yaml");
    // A second run never overlaps the first.
    assert.equal(calls.filter((c) => c.name === name).length, 1);
    const payload = payloadPath(cwd, name, versions[name]);
    fs.mkdirSync(path.dirname(payload), { recursive: true });
    fs.writeFileSync(payload, `payload of ${name}\n`);
    opts.afterPayload?.(name, cwd);
    if (name === opts.failOn) {
      onOutput(opts.output ?? "");
      return { code: 1, signal: null };
    }
    const lockPath = path.join(cwd, "murmur.lock");
    if (!fs.existsSync(lockPath)) fs.writeFileSync(lockPath, "lock_version: 3\nartifacts:\n");
    if (name !== opts.noLockEntryFor) {
      fs.appendFileSync(
        lockPath,
        `- name: ${name}\n  resolved_version: ${versions[name]}\n  sha256:\n    any: abc\n  origin: operator\n  owner_id: 190196424\n`,
      );
    }
    onOutput(`Installed ${name}@${versions[name]} from github:murmur-nexus/murmur-artifacts\n`);
    return { code: 0, signal: null };
  };
  return { install, calls };
}

const NO_FIT_OUTPUT =
  "error[E-REG-001]: no version of murmur/tool-read in github:murmur-nexus/murmur-artifacts fits WIT level 1, the level this mur serves; the newest is 0.7.0, built for level 2\n" +
  "  hint: upgrade mur to one that serves WIT level 2\n";

describe("scaffoldCapsule, resolved", () => {
  for (const model of ["anthropic", "claude-subscription"] as const) {
    test(`${model}: has mur pick every version, one at a time, and writes them into the manifest`, async () => {
      const dir = makeTmpDir();
      const { install, calls } = fakeInstall();
      const progress: ScaffoldProgress[] = [];

      const result = await scaffoldCapsule(dir, { name: "s1", model }, { installArtifact: install, onProgress: (p) => progress.push(p) });

      assert.equal(result.status, "written");
      if (result.status !== "written") return;
      const names = requiredArtifacts(model);
      assert.equal(calls.length, model === "anthropic" ? 9 : 8);
      assert.deepEqual(calls, names.map((name) => ({ name, cwd: dir })));
      assert.ok(!names.includes("murmur/hook-compact") || model === "anthropic");
      assert.deepEqual(result.versions, names.map((name) => ({ name, version: VERSIONS[name] })));
      assert.deepEqual(
        progress,
        names.flatMap((name) => [
          { kind: "resolving", name },
          { kind: "resolved", name, version: VERSIONS[name] },
        ]),
      );

      const yaml = fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8");
      const lock = readLockedVersions(fs.readFileSync(path.join(dir, "murmur.lock"), "utf8"));
      for (const name of names) {
        assert.ok(yaml.includes(`  - name: ${name}\n    runtime: `), name);
        assert.ok(yaml.includes(`version: "${lock.get(name)}"`), name);
      }
      assert.ok(!yaml.includes("mur_version"));
      assert.doesNotMatch(yaml, /^deploy:/m);
      assert.match(yaml, /^name: s1$/m);

      assert.equal(result.files.manifestPath, path.join(dir, "murmur.yaml"));
      assert.ok(fs.existsSync(path.join(dir, "instructions.md")));
      assert.equal(fs.existsSync(path.join(dir, "compaction.md")), model === "anthropic");
      assert.ok(fs.statSync(path.join(dir, "logs")).isDirectory());
      assert.ok(fs.existsSync(path.join(dir, ".gitignore")));
    });
  }
});

describe("scaffoldCapsule lists the project's instruction files", () => {
  for (const model of ["anthropic", "claude-subscription"] as const) {
    test(`S3: ${model}: the written murmur.yaml declares inference.instruction_files`, async () => {
      const dir = makeTmpDir();
      const { install } = fakeInstall();

      const result = await scaffoldCapsule(dir, { name: "s3", model }, { installArtifact: install, onProgress: () => {} });

      assert.equal(result.status, "written");
      const manifest = parseYaml(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8")) as { inference: { instruction_files?: unknown } };
      assert.deepEqual(manifest.inference.instruction_files, ["AGENTS.md", "CLAUDE.md"]);
    });
  }
});

describe("scaffoldCapsule, blocked", () => {
  for (const file of ["murmur.yaml", "instructions.md", "compaction.md", "murmur.lock"]) {
    test(`an existing ${file} blocks it before anything is created or run`, async () => {
      const dir = makeTmpDir();
      fs.writeFileSync(path.join(dir, file), "pre-existing\n");
      const before = snapshot(dir);
      const { install, calls } = fakeInstall();

      const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

      assert.deepEqual(result, { status: "blocked", existing: [path.join(dir, file)] });
      assert.equal(calls.length, 0);
      assert.deepEqual(snapshot(dir), before);
    });
  }

  test("compaction.md does not block a process transport, which writes none", async () => {
    const dir = makeTmpDir();
    fs.writeFileSync(path.join(dir, "compaction.md"), "someone else's\n");
    const { install } = fakeInstall();

    const result = await scaffoldCapsule(dir, { name: "s1", model: "claude-subscription" }, { installArtifact: install });

    assert.equal(result.status, "written");
    assert.equal(fs.readFileSync(path.join(dir, "compaction.md"), "utf8"), "someone else's\n");
  });
});

describe("scaffoldCapsule, failed", () => {
  test("a refused second artifact leaves the directory exactly as it was", async () => {
    const dir = makeTmpDir();
    const before = snapshot(dir);
    const { install, calls } = fakeInstall({ failOn: "murmur/tool-read", output: NO_FIT_OUTPUT });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(calls.length, 2);
    assert.equal(result.artifact, "murmur/tool-read");
    assert.equal(result.command, "mur install murmur/tool-read");
    assert.equal(result.output, NO_FIT_OUTPUT);
    assert.deepEqual(result.diagnostics.map((d) => d.code), ["E-REG-001"]);
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(snapshot(dir), before);
    assert.equal(fs.existsSync(path.join(dir, "murmur.yaml")), false);
    assert.equal(fs.existsSync(path.join(dir, "murmur.lock")), false);
    assert.equal(fs.existsSync(path.join(dir, ".murmur")), false);
  });

  test("a pinned murmur/hook-diff-summary older than 0.13.0 fails plainly and leaves the directory as it was", async () => {
    const dir = makeTmpDir();
    const before = snapshot(dir);
    const { install, calls } = fakeInstall({ versions: { "murmur/hook-diff-summary": "0.12.0" } });
    const progress: ScaffoldProgress[] = [];

    const result = await scaffoldCapsule(
      dir,
      { name: "s1", model: "anthropic" },
      { installArtifact: install, onProgress: (p) => progress.push(p) },
    );

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    // It stops at the hook: tool-corpus, after it, is never installed.
    assert.deepEqual(calls.at(-1)?.name, "murmur/hook-diff-summary");
    assert.ok(!calls.some((c) => c.name === "murmur/tool-corpus"));
    assert.ok(!progress.some((p) => p.kind === "resolved" && p.name === "murmur/hook-diff-summary"));
    assert.equal(result.artifact, "murmur/hook-diff-summary");
    assert.equal(result.command, "mur install murmur/hook-diff-summary");
    assert.equal(
      result.output,
      "mur pinned murmur/hook-diff-summary 0.12.0, which reads no file from murmur/tool-write or murmur/tool-edit; " +
        "they need 0.13.0 or later, so the diff summary would always be empty.",
    );
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(snapshot(dir), before);
    assert.ok(formatScaffoldFailure(result).includes(result.output));
  });

  test("a pinned murmur/hook-diff-summary at 0.13.0 is written into the manifest", async () => {
    const dir = makeTmpDir();
    const { install } = fakeInstall({ versions: { "murmur/hook-diff-summary": "0.13.0" } });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "claude-subscription" }, { installArtifact: install });

    assert.equal(result.status, "written");
    const yaml = fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8");
    assert.ok(yaml.includes('  - name: murmur/hook-diff-summary\n    runtime: hook\n    version: "0.13.0"\n'));
  });

  test("keeps a .murmur/ that was already there, byte for byte, removing only the artifacts/ it created", async () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".murmur"));
    fs.writeFileSync(path.join(dir, ".murmur", "config.yaml"), "registry:\n  sources: []\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
    const before = snapshot(dir);
    const { install } = fakeInstall({ failOn: "murmur/tool-read", output: NO_FIT_OUTPUT });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(snapshot(dir), before);
    assert.equal(fs.existsSync(path.join(dir, ".murmur", "artifacts")), false);
  });

  test("removes the payloads it installed into a .murmur/artifacts/ that was already there, and keeps the rest", async () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, ".murmur", "artifacts", "murmur"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".murmur", "config.yaml"), "registry:\n  sources: []\n");
    fs.mkdirSync(path.join(dir, ".murmur", "artifacts", "ana", "x", "1.0.0"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".murmur", "artifacts", "ana", "x", "1.0.0", "x-1.0.0.mur.zip"), "ana's payload\n");
    const before = snapshot(dir);
    const { install, calls } = fakeInstall({ failOn: "murmur/tool-read", output: NO_FIT_OUTPUT });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.deepEqual(calls.map((c) => c.name), ["murmur/driver-anthropic", "murmur/tool-read"]);
    assert.deepEqual(snapshot(dir), before);
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.equal(formatScaffoldFailure(result).at(-1), "Removed what this run added; the directory is as it was.");
  });

  test("names a payload that was there before and that the run rewrote, and leaves it", async () => {
    const dir = makeTmpDir();
    const payload = payloadPath(dir, "murmur/driver-anthropic", VERSIONS["murmur/driver-anthropic"]);
    fs.mkdirSync(path.dirname(payload), { recursive: true });
    fs.writeFileSync(payload, "old");
    const { install } = fakeInstall({
      failOn: "murmur/tool-read",
      output: NO_FIT_OUTPUT,
      afterPayload: (name, cwd) => {
        if (name === "murmur/driver-anthropic") fs.writeFileSync(payloadPath(cwd, name, VERSIONS[name]), "rewritten payload");
      },
    });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(fs.readFileSync(payload, "utf8"), "rewritten payload");
    assert.equal(fs.existsSync(path.join(dir, "murmur.yaml")), false);
    assert.equal(fs.existsSync(path.join(dir, "murmur.lock")), false);
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [payload] });
    assert.deepEqual(formatScaffoldFailure(result).slice(-2), [
      "Removed what this run added, except:",
      `  ${payload} was there before and this run changed or deleted it`,
    ]);
  });

  test("names a path it added and could not remove, and not the folders above it", { skip: process.getuid?.() === 0 }, async () => {
    const dir = makeTmpDir();
    const payload = payloadPath(dir, "murmur/driver-anthropic", VERSIONS["murmur/driver-anthropic"]);
    const { install } = fakeInstall({
      failOn: "murmur/tool-read",
      output: NO_FIT_OUTPUT,
      afterPayload: (name, cwd) => {
        if (name === "murmur/driver-anthropic") fs.chmodSync(path.dirname(payloadPath(cwd, name, VERSIONS[name])), 0o555);
      },
    });

    try {
      const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

      assert.equal(result.status, "failed");
      if (result.status !== "failed") return;
      assert.deepEqual(result.leftovers, { notRemoved: [{ path: payload, error: "EACCES" }], changed: [] });
      assert.deepEqual(formatScaffoldFailure(result).slice(-2), [
        "Removed what this run added, except:",
        `  could not remove ${payload}: EACCES`,
      ]);
      assert.equal(fs.existsSync(path.join(dir, "murmur.yaml")), false);
      assert.equal(fs.existsSync(path.join(dir, "murmur.lock")), false);
    } finally {
      fs.chmodSync(path.dirname(payload), 0o755);
    }
  });

  test("an E-WIT-LEVEL-001 is parsed into the failure's diagnostics", async () => {
    const dir = makeTmpDir();
    const output =
      "error[E-WIT-LEVEL-001]: artifact 'murmur/driver-anthropic@0.10.0' does not fit WIT level 1, the level this mur serves: it imports murmur:driver/types@0.4.0, and level 1 has murmur:driver@0.3.0\n" +
      "  hint: pin murmur/driver-anthropic@0.9.0\n";
    const { install } = fakeInstall({ failOn: "murmur/driver-anthropic", output });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.deepEqual(result.diagnostics, [
      {
        code: "E-WIT-LEVEL-001",
        message:
          "artifact 'murmur/driver-anthropic@0.10.0' does not fit WIT level 1, the level this mur serves: it imports murmur:driver/types@0.4.0, and level 1 has murmur:driver@0.3.0",
        hint: "pin murmur/driver-anthropic@0.9.0",
      },
    ]);
  });

  test("a run that exits 0 without pinning the artifact is a failure naming it", async () => {
    const dir = makeTmpDir();
    const { install } = fakeInstall({ noLockEntryFor: "murmur/tool-corpus" });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.artifact, "murmur/tool-corpus");
    assert.equal(result.output, "mur install exited 0 but murmur.lock has no entry for murmur/tool-corpus");
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("a mur that cannot be started is a failure that asks about PATH", async () => {
    const dir = makeTmpDir();
    const install: InstallArtifactFn = () => Promise.reject(Object.assign(new Error("spawn mur ENOENT"), { code: "ENOENT" }));

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.equal(result.artifact, "murmur/driver-anthropic");
    assert.equal(result.output, "`mur` could not be started: spawn mur ENOENT — is mur on PATH?");
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(fs.readdirSync(dir), []);
  });

  test("a signal is a failure too", async () => {
    const dir = makeTmpDir();
    const install: InstallArtifactFn = async () => ({ code: null, signal: "SIGTERM" });

    const result = await scaffoldCapsule(dir, { name: "s1", model: "anthropic" }, { installArtifact: install });

    assert.equal(result.status, "failed");
    if (result.status !== "failed") return;
    assert.deepEqual(result.leftovers, { notRemoved: [], changed: [] });
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe("formatScaffoldFailure", () => {
  const NO_LEFTOVERS = { notRemoved: [], changed: [] };

  test("says what failed, explains mur's diagnostic, quotes it with its hint, and that the directory is as it was", () => {
    const lines = formatScaffoldFailure({
      artifact: "murmur/tool-read",
      command: "mur install murmur/tool-read",
      output: NO_FIT_OUTPUT,
      diagnostics: parseMurDiagnostics(NO_FIT_OUTPUT),
      leftovers: NO_LEFTOVERS,
    });
    assert.deepEqual(lines, [
      "Could not resolve murmur/tool-read: `mur install murmur/tool-read` failed.",
      "No published version of this artifact fits the installed mur.",
      "error[E-REG-001]: no version of murmur/tool-read in github:murmur-nexus/murmur-artifacts fits WIT level 1, the level this mur serves; the newest is 0.7.0, built for level 2",
      "  hint: upgrade mur to one that serves WIT level 2",
      "Removed what this run added; the directory is as it was.",
    ]);
  });

  test("with no diagnostic, shows at most the last 20 lines of output", () => {
    const output = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\n\n");
    const lines = formatScaffoldFailure({ artifact: "a/b", command: "mur install a/b", output, diagnostics: [], leftovers: NO_LEFTOVERS });
    assert.equal(lines[0], "Could not resolve a/b: `mur install a/b` failed.");
    assert.deepEqual(lines.slice(1, -1), Array.from({ length: 20 }, (_, i) => `line ${i + 10}`));
    assert.equal(lines.at(-1), "Removed what this run added; the directory is as it was.");
  });

  test("adds the token guidance when GitHub rate-limited the source", () => {
    const output = "error[E-REG-006]: github:murmur-nexus/murmur-artifacts did not answer: 403: API rate limit exceeded for 1.2.3.4\n";
    const lines = formatScaffoldFailure({
      artifact: "murmur/driver-anthropic",
      command: "mur install murmur/driver-anthropic",
      output,
      diagnostics: parseMurDiagnostics(output),
      leftovers: NO_LEFTOVERS,
    });
    assert.equal(lines[1], "The artifact source did not answer.");
    assert.ok(lines.some((l) => l.includes("GITHUB_TOKEN")));
    assert.equal(lines.at(-1), "Removed what this run added; the directory is as it was.");
  });

  test("ends on what the rollback could not remove, then what the run changed", () => {
    const lines = formatScaffoldFailure({
      artifact: "a/b",
      command: "mur install a/b",
      output: "boom\n",
      diagnostics: [],
      leftovers: { notRemoved: [{ path: "/p/a", error: "EBUSY" }], changed: ["/p/b"] },
    });
    assert.deepEqual(lines.slice(-3), [
      "Removed what this run added, except:",
      "  could not remove /p/a: EBUSY",
      "  /p/b was there before and this run changed or deleted it",
    ]);
    assert.ok(!lines.includes("Removed what this run added; the directory is as it was."));
  });
});

describe("scaffoldCapsule with the real spawn", () => {
  test("runs exactly `mur install <name>` from the project directory", async () => {
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-fake-mur-"));
    const logPath = path.join(binDir, "calls.log");
    // Records each call, then appends the lock entry for $2 as mur would.
    fs.writeFileSync(
      path.join(binDir, "mur"),
      `#!/bin/sh
echo "$# [$*] $(pwd)" >> "${logPath}"
[ -f murmur.yaml ] || exit 9
[ -f murmur.lock ] || printf 'lock_version: 3\\nartifacts:\\n' > murmur.lock
printf -- '- name: %s\\n  resolved_version: 1.2.3\\n' "$2" >> murmur.lock
echo "Installed $2@1.2.3"
`,
      { mode: 0o755 },
    );
    const dir = makeTmpDir();
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath ?? ""}`;
    try {
      const result = await scaffoldCapsule(dir, { name: "s1", model: "claude-subscription" });
      assert.equal(result.status, "written");
    } finally {
      process.env.PATH = prevPath;
    }
    assert.deepEqual(
      fs.readFileSync(logPath, "utf8").trim().split("\n"),
      requiredArtifacts("claude-subscription").map((name) => `2 [install ${name}] ${dir}`),
    );
    assert.match(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8"), /version: "1\.2\.3"/);
  });
});
