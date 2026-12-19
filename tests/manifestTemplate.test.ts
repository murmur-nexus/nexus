import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  generateName,
  validateName,
  buildManifestYaml,
  buildInstructionsMd,
  buildCompactionMd,
  buildGitignore,
  gitignoreCoversLogs,
  withLogsEntry,
  SHELL_RUNTIME_DIRS,
  requiredArtifacts,
  writeWizardFiles,
  buildGithubToolManifestEntry,
  buildGithubToolInstructionsSection,
  GITHUB_TOOL_PR_FOOTER,
  GITHUB_TOOL_MERGE_TRAILER,
  DIFF_SUMMARY_PAIRS_FROM,
  diffSummaryPairs,
  inferenceSettingsLines,
} from "../src/manifestTemplate.js";
import type { ManifestValues } from "../src/manifestTemplate.js";
import { DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { buildCommitAttributionSection, COMMIT_ATTRIBUTION_HEADING, NEXUS_CO_AUTHOR_LINE } from "../src/commitAttribution.js";
import { parse as parseYaml } from "yaml";
import type { DefaultArtifactName } from "../src/artifactNames.js";
import { API_MODEL_CHOICES, MODEL_TABLE } from "../src/modelTable.js";
import type { HttpModelEntry } from "../src/modelTable.js";

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "nexus-manifest-template-test-"));
}

// Versions as `mur` would pin them; nexus never chooses one.
const VERSIONS: Readonly<Partial<Record<DefaultArtifactName, string>>> = {
  "murmur/driver-openai": "0.9.0",
  "murmur/driver-anthropic": "0.10.0",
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

function makeValues(overrides: Partial<ManifestValues> = {}): ManifestValues {
  return {
    name: "test-capsule",
    model: "anthropic",
    artifactVersions: VERSIONS,
    ...overrides,
  };
}

/** A directory holding the seed manifest writeWizardFiles writes over, as the scaffold leaves it. */
function makeSeededDir(): string {
  const dir = makeTmpDir();
  fs.writeFileSync(path.join(dir, "murmur.yaml"), 'name: test-capsule\nversion: "1.0.0"\n');
  return dir;
}

describe("validateName / generateName", () => {
  test("accepts a plain lowercase-alphanumeric-hyphen name", () => {
    assert.equal(validateName("my-capsule-1").valid, true);
  });

  test("rejects an empty name", () => {
    assert.equal(validateName("").valid, false);
  });

  test("rejects a name over 20 characters", () => {
    assert.equal(validateName("a".repeat(21)).valid, false);
    assert.equal(validateName("a".repeat(20)).valid, true);
  });

  test("rejects a name starting with a hyphen", () => {
    assert.equal(validateName("-abc").valid, false);
  });

  test("rejects uppercase and other invalid characters", () => {
    assert.equal(validateName("Abc").valid, false);
    assert.equal(validateName("abc_def").valid, false);
    assert.equal(validateName("abc def").valid, false);
  });

  test("generateName always produces a name that validateName accepts", () => {
    for (let i = 0; i < 50; i++) {
      const name = generateName();
      assert.equal(validateName(name).valid, true, `generated invalid name: ${name}`);
    }
  });
});

describe("buildManifestYaml", () => {
  test("never contains a comment character", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(!yaml.includes("#"));
  });

  test("lifecycle block is always queue/sleep with the 1200s grace period", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(yaml.includes("lifecycle:"));
    assert.ok(yaml.includes("task_acceptance: queue"));
    assert.ok(yaml.includes("after_task: sleep"));
    assert.ok(yaml.includes("shell_grace_secs: 1200"));
    assert.ok(!yaml.includes("task_acceptance: single"));
    assert.ok(!yaml.includes("after_task: exit"));
  });

  test("declares conversation: threaded, without which a task ignores the record its context names", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.match(yaml, /^  conversation: threaded$/m);
    // murmur's default, and the reason the line has to be written out.
    assert.ok(!yaml.includes("conversation: stateless"));
  });

  test("never declares a conversation record or trace settings", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(!yaml.includes("context.record"));
    assert.ok(!/^\s*record:/m.test(yaml));
    assert.ok(!yaml.includes("trace:"));
  });

  test("the shell is one bash tool that reads and executes from the host trees, on both transports", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      const caps = (parseYaml(buildManifestYaml(makeValues({ model }))) as { capabilities: Record<string, any> }).capabilities;
      // Each allow entry is offered to the model as a tool of its own, so bash alone.
      assert.deepEqual(caps.shell.allow, ["bash"], model);
      assert.deepEqual(
        caps.shell.interpreter_runtime,
        [{ binary: "bash", dirs: SHELL_RUNTIME_DIRS.map((path) => ({ path, list_dir: true })) }],
        model,
      );
      // What the agent builds or installs in the workdir runs too, which caps the
      // achieved class at advisory; the manifest declares that rather than a floor
      // it could not meet.
      assert.equal(caps.filesystem.workdir_exec, true, model);
      assert.equal(caps.containment, "advisory", model);
    }
  });

  test("a manifest for a first --unconfined run declares no containment, and keeps the rest of the shell grant", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      const yaml = buildManifestYaml(makeValues({ model, unconfined: true }));
      assert.ok(!/^\s*containment:/m.test(yaml), model);
      const caps = (parseYaml(yaml) as { capabilities: Record<string, any> }).capabilities;
      assert.equal(caps.containment, undefined, model);
      assert.equal(caps.filesystem.workdir_exec, true, model);
      assert.deepEqual(caps.shell.allow, ["bash"], model);
      assert.deepEqual(caps.limits, { deadline_seconds: 1200 }, model);
    }
  });

  test("gives every driver, tool and hook call a 1200s deadline", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      const caps = (parseYaml(buildManifestYaml(makeValues({ model }))) as { capabilities: Record<string, any> }).capabilities;
      assert.deepEqual(caps.limits, { deadline_seconds: 1200 }, model);
    }
  });

  test("grants no network reach: the provider host is not in capabilities.network.allow", () => {
    for (const model of API_MODEL_CHOICES) {
      const yaml = buildManifestYaml(makeValues({ model }));
      // The runtime reaches the inference endpoint itself, so an entry naming it
      // grants only unkeyed host access to tools and subprocesses — W-SEC-025.
      assert.ok(!/^\s*network:/m.test(yaml), `${model}: capabilities.network is declared`);
      assert.ok(
        !new RegExp(`^\\s*-\\s*${(MODEL_TABLE[model] as HttpModelEntry).endpoint}\\s*$`, "m").test(yaml),
        `${model}: the inference endpoint is listed as an allow entry`,
      );
    }
  });

  test("declares murmur/hook-diff-summary as a hook at the version mur pinned", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(
      yaml.includes(
        `  - name: murmur/hook-diff-summary\n    runtime: hook\n    version: "${VERSIONS["murmur/hook-diff-summary"]}"`,
      ),
    );
  });

  test("includes the tool-corpus config block verbatim", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(yaml.includes("config_version: 1"));
    assert.ok(yaml.includes("read_recent: { default: 10, max: 50 }"));
    assert.ok(yaml.includes("search: { default_k: 5, max_k: 25 }"));
    assert.ok(yaml.includes("prefix_map: { session-note: snt }"));
    assert.ok(yaml.includes("required: [text]"));
    assert.ok(yaml.includes("additionalProperties: false"));
  });

  describe("effort and thinking", () => {
    function inferenceOf(yaml: string): Record<string, unknown> {
      return (parseYaml(yaml) as { inference: Record<string, unknown> }).inference;
    }

    for (const choice of API_MODEL_CHOICES) {
      const entry = MODEL_TABLE[choice] as HttpModelEntry;

      test(`S1: ${choice} writes thinking: enabled beside model, and a driver block of only its artifact`, () => {
        const yaml = buildManifestYaml(makeValues({ model: choice }));
        assert.ok(yaml.includes(`\n  model: ${entry.model}\n  thinking: enabled\n`), "thinking sits right after model");
        const inference = inferenceOf(yaml);
        assert.equal(inference.thinking, "enabled");
        assert.equal(inference.thinking, entry.thinking);
        assert.equal("effort" in inference, false);
        assert.deepEqual(inference.driver, { artifact: entry.driverArtifact });
        const compaction = inference.compaction as Record<string, unknown>;
        assert.equal("thinking" in compaction, false, "compaction names its own model and inherits neither");
        assert.equal("effort" in compaction, false);
      });
    }

    test("S1: no manifest writes a driver config, reasoning_effort, or a nested thinking key", () => {
      for (const model of ["anthropic", "openai", "claude-subscription"] as const) {
        const yaml = buildManifestYaml(makeValues({ model }));
        assert.doesNotMatch(yaml, /^\s+config:\n\s+thinking:/m, model);
        assert.ok(!yaml.includes("reasoning_effort"), model);
        assert.doesNotMatch(yaml, /^ {3,}thinking:/m, model);
      }
    });

    test("S2: the Claude Code choice writes neither effort nor thinking, and a driver block of only its artifact", () => {
      const inference = inferenceOf(buildManifestYaml(makeValues({ model: "claude-subscription" })));
      assert.equal("thinking" in inference, false);
      assert.equal("effort" in inference, false);
      assert.deepEqual(inference.driver, { artifact: "murmur/driver-claude-code" });
    });

    test("inferenceSettingsLines is the thinking line for an entry that sets it, and nothing for one that does not", () => {
      assert.equal(inferenceSettingsLines(MODEL_TABLE.anthropic), "  thinking: enabled\n");
      assert.equal(inferenceSettingsLines(MODEL_TABLE.openai), "  thinking: enabled\n");
      assert.equal(inferenceSettingsLines(MODEL_TABLE["claude-subscription"]), "");
      assert.equal(inferenceSettingsLines({ ...MODEL_TABLE.anthropic, thinking: "disabled" }), "  thinking: disabled\n");
    });
  });

  test("anthropic choice writes all six linked fields consistently", () => {
    const yaml = buildManifestYaml(makeValues({ model: "anthropic" }));
    assert.ok(yaml.includes("model: claude-sonnet-5"));
    assert.ok(yaml.includes("artifact: murmur/driver-anthropic"));
    assert.match(
      yaml,
      /^  - name: murmur\/driver-anthropic\n    runtime: driver\n    version: "[^"]+"\n    gateway:\n      endpoint: https:\/\/api\.anthropic\.com\n      api_key: \$\{ANTHROPIC_API_KEY\}$/m,
    );
    assert.match(yaml, /compaction:\s*\n\s*model: claude-sonnet-5/);
  });

  test("openai choice writes all six linked fields consistently", () => {
    const yaml = buildManifestYaml(makeValues({ model: "openai" }));
    assert.ok(yaml.includes("model: gpt-5.6-luna"));
    assert.ok(yaml.includes("artifact: murmur/driver-openai"));
    assert.match(
      yaml,
      /^  - name: murmur\/driver-openai\n    runtime: driver\n    version: "[^"]+"\n    gateway:\n      endpoint: https:\/\/api\.openai\.com\/v1\n      api_key: \$\{OPENAI_API_KEY\}$/m,
    );
    assert.match(yaml, /compaction:\s*\n\s*model: gpt-5\.6-luna/);
  });

  test("the credential rides the driver entry, never inference, on either http choice", () => {
    for (const model of API_MODEL_CHOICES) {
      const yaml = buildManifestYaml(makeValues({ model }));
      const inference = yaml.slice(yaml.indexOf("\ninference:"), yaml.indexOf("\nlifecycle:"));
      // The gateway block is the only place a manifest names an upstream or a key;
      // either under inference is refused at load.
      assert.doesNotMatch(inference, /^\s+endpoint:/m, `${model}: inference names an endpoint`);
      assert.doesNotMatch(inference, /^\s+api_key:/m, `${model}: inference names a key`);
      assert.ok(yaml.includes("    gateway:\n"), `${model}: no gateway on the driver entry`);
    }
  });
});

describe("buildManifestYaml under transport: process", () => {
  const values = makeValues({ model: "claude-subscription" });

  test("declares no gateway: the harness reaches its provider itself", () => {
    // A `transport: process` driver entry may carry none of gateway/capabilities/config.
    assert.ok(!buildManifestYaml(values).includes("gateway:"));
  });

  test("declares the process transport, the driver artifact, and no provider fields", () => {
    const yaml = buildManifestYaml(values);
    assert.match(yaml, /^  transport: process$/m);
    assert.ok(yaml.includes("artifact: murmur/driver-claude-code"));
    assert.ok(
      yaml.includes(`  - name: murmur/driver-claude-code\n    runtime: driver\n    version: "${VERSIONS["murmur/driver-claude-code"]}"`),
    );
    // The harness reaches its provider itself, with its own login.
    assert.doesNotMatch(yaml, /^\s*endpoint:/m);
    assert.doesNotMatch(yaml, /^\s*api_key:/m);
    assert.doesNotMatch(yaml, /^\s*model:/m);
    // The only network grant is the host the driver says its harness needs.
    assert.equal(yaml.match(/^  network:\n    allow:\n((?:      - .*\n)+)/m)?.[1], "      - api.anthropic.com\n");
    assert.equal(yaml.match(/^\s*gateway:/gm), null);
  });

  test("declares every variable the driver requires, and nothing else", () => {
    const yaml = buildManifestYaml(values);
    // Omitting one is E-CAP-019 at launch, which refuses the capsule outright.
    assert.match(
      yaml,
      /^capabilities:\n  env:\n    allow:\n      - HOME\n      - PATH\n  harness:\n    paths:\n      - path: ~\/\.claude\n        access: read-write\n  network:\n    allow:\n      - api\.anthropic\.com\n  containment: advisory$/m,
    );
  });

  test("names nothing the harness's own context management makes inert", () => {
    const yaml = buildManifestYaml(values);
    assert.ok(!yaml.includes("hook-compact"));
    assert.ok(!yaml.includes("compaction:"));
    assert.ok(!yaml.includes("compaction.md"));
    assert.ok(!yaml.includes("max_tokens"));
    // A manifest error on this transport, never written on either.
    assert.ok(!yaml.includes("max_session_tokens"));
  });

  test("keeps the tools, the diff hook, the shell grant and the threaded lifecycle", () => {
    const yaml = buildManifestYaml(values);
    for (const tool of ["read", "write", "edit", "find"]) assert.ok(yaml.includes(`  - name: murmur/tool-${tool}`), tool);
    assert.ok(!yaml.includes("tool-code-graph"));
    assert.ok(yaml.includes("  - name: murmur/tool-corpus"));
    assert.ok(yaml.includes("  - name: murmur/hook-diff-summary"));
    assert.match(yaml, /^  conversation: threaded$/m);
    assert.match(yaml, /^      - bash$/m);
    assert.ok(!yaml.includes("max_turns"));
    assert.match(yaml, /^  system_prompt_file: \.\/instructions\.md$/m);
  });

  test("carries no comment character, like every manifest this writes", () => {
    assert.ok(!buildManifestYaml(values).includes("#"));
  });

  test("the instructions say the harness picks the model", () => {
    const md = buildInstructionsMd(values);
    assert.match(md, /subscription/);
    assert.match(md, /`claude`/);
    assert.ok(!md.includes("claude-sonnet-5"));
  });

  test("the instructions credit compaction to the harness, there being none to declare here", () => {
    const md = buildInstructionsMd(values);
    assert.match(md, /harness manages its own\s+context/);
    assert.match(md, /compacts it on its own schedule/);
    // The manifest names no compaction on this transport, so the instructions
    // must not describe one as something this capsule performs.
    assert.ok(!md.includes("outgrows the context budget"));
    assert.ok(!buildManifestYaml(values).includes("compaction:"));
  });
});

describe("writeWizardFiles under transport: process", () => {
  test("writes no compaction.md, because the manifest names none", () => {
    const dir = makeSeededDir();
    const files = writeWizardFiles(dir, makeValues({ model: "claude-subscription" }));
    assert.ok(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8").includes("transport: process"));
    assert.ok(fs.existsSync(path.join(dir, "instructions.md")));
    assert.equal(fs.existsSync(path.join(dir, "compaction.md")), false);
    assert.equal(files.compactionPath, undefined);
  });

  test("leaves an existing compaction.md it has no part in untouched", () => {
    const dir = makeSeededDir();
    fs.writeFileSync(path.join(dir, "compaction.md"), "someone else's\n");
    writeWizardFiles(dir, makeValues({ model: "claude-subscription" }));
    assert.equal(fs.readFileSync(path.join(dir, "compaction.md"), "utf8"), "someone else's\n");
  });
});

describe("instructions.md / compaction.md", () => {
  test("instructions.md is non-empty, multi-paragraph, and covers the required topics", () => {
    const md = buildInstructionsMd(makeValues());
    const paragraphs = md.split(/\n\n+/).filter((p) => p.trim().length > 0);
    assert.ok(paragraphs.length > 3);
    for (const heading of [
      "## What this capsule grants",
      "## Changing files",
      "## Saying what you are doing",
      "## The developer's git history",
      "## Commit attribution",
      "## Notes that outlive the session",
      "## Model",
    ]) {
      assert.ok(md.includes(heading), heading);
    }
    assert.ok(md.includes("`tool-corpus`"));
  });

  test("credits compaction to the runtime on a transport where the runtime performs it", () => {
    // makeValues() is `anthropic`, a transport: http entry.
    const md = buildInstructionsMd(makeValues());
    assert.match(md, /outgrows the context budget/);
    assert.ok(!md.includes("harness manages its own"));
    assert.match(buildManifestYaml(makeValues()), /^ {2}compaction:$/m);
  });

  test("tells the agent git runs through bash, and to keep it read-only", () => {
    const md = buildInstructionsMd(makeValues());
    assert.match(md, /You have `git` through bash/);
    assert.ok(md.includes("`diff`") && md.includes("`status`"));
    assert.ok(/do not commit, branch, stash, reset, or rebase/i.test(md));
  });

  test("puts the commit-attribution section after git history and before Notes, for every model, with or without tool-github", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      for (const githubTool of [undefined, { repo: { owner: "acme", name: "widgets" }, version: "0.2.0" }]) {
        const md = buildInstructionsMd(makeValues({ model, githubTool }));
        const label = `${model} githubTool=${githubTool !== undefined}`;
        const history = md.indexOf("## The developer's git history");
        const section = md.indexOf(COMMIT_ATTRIBUTION_HEADING);
        const notes = md.indexOf("## Notes that outlive the session");
        assert.ok(history !== -1 && history < section && section < notes, label);
        assert.equal(md.split(COMMIT_ATTRIBUTION_HEADING).length, 2, label);
        assert.ok(md.includes(`their own uncommitted changes in it.\n\n${buildCommitAttributionSection()}\n## Notes that outlive the session\n`), label);
      }
    }
  });

  test("declares no turn cap: murmur sets none, and a cap reports a long task as failed", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      assert.ok(!buildManifestYaml(makeValues({ model })).includes("max_turns"), model);
      assert.doesNotMatch(buildInstructionsMd(makeValues({ model })), /turns/, model);
    }
  });

  test("declares the four file tools right after the driver, and no code graph", () => {
    const yaml = buildManifestYaml(makeValues());
    const entries = (["murmur/tool-read", "murmur/tool-write", "murmur/tool-edit", "murmur/tool-find"] as const)
      .map((name) => `  - name: ${name}\n    runtime: tool\n    version: "${VERSIONS[name]}"\n`)
      .join("");
    assert.ok(yaml.includes(`${entries}  - name: murmur/hook-compact\n`));
    assert.ok(!yaml.includes("tool-code-graph"));
  });

  test("pairs the diff-summary hook with the write and edit tools it reads its targets from", () => {
    const yaml = buildManifestYaml(makeValues());
    for (const tool of ["read", "write", "edit", "find"]) assert.ok(yaml.includes(`  - name: murmur/tool-${tool}\n`), tool);
    const hook = /^ {2}- name: murmur\/hook-diff-summary\n {4}runtime: hook\n {4}version: "([^"]+)"$/m.exec(yaml);
    assert.ok(hook, "declares murmur/hook-diff-summary");
    assert.equal(diffSummaryPairs(hook[1]), true, hook[1]);

    assert.throws(
      () => buildManifestYaml(makeValues({ artifactVersions: { ...VERSIONS, "murmur/hook-diff-summary": "0.12.0" } })),
      {
        message:
          "murmur/hook-diff-summary 0.12.0 does not pair with murmur/tool-write and murmur/tool-edit; it needs 0.13.0 or later",
      },
    );
  });

  test("gives tool-corpus the durable store it writes into", () => {
    const yaml = buildManifestYaml(makeValues());
    // The corpus sits behind capabilities.state and never falls back to the
    // workdir — a corpus the agent can rewrite is worse than none — so without
    // the grant every operation answers `state_unavailable`. It goes on the
    // artifact's own entry; capsule-wide it reaches nothing and warns W-SEC-014.
    assert.match(
      yaml,
      /- name: murmur\/tool-corpus\n\s+runtime: tool\n\s+version: "[^"]+"\n\s+capabilities:\n\s+state: \{\}/,
    );
  });

  test("gives hook-diff-summary the workdir scope it needs to diff anything", () => {
    const yaml = buildManifestYaml(makeValues());
    // Hooks are preopened nothing by default, so without this the hook reads
    // neither snapshot and every diff comes out empty.
    assert.match(
      yaml,
      /- name: murmur\/hook-diff-summary\n\s+runtime: hook\n\s+version: "[^"]+"\n\s+capabilities:\n\s+filesystem:\n\s+scope: "\."/,
    );
  });

  test("instructions.md states what the capsule grants, not how to use each tool", () => {
    const md = buildInstructionsMd(makeValues());
    for (const tool of ["`tool-read`", "`tool-write`", "`tool-edit`", "`tool-find`", "`bash`"]) {
      assert.ok(md.includes(tool), `instructions name ${tool}`);
    }
    const flat = md.replace(/\s+/g, " ");
    assert.match(flat, /any program installed under \/usr or \/opt/);
    assert.match(flat, /refused with exit code 126/);
    assert.match(flat, /say what you needed instead of building a workaround/);
    // The tool schemas already carry their fields; the instructions do not repeat them.
    for (const gone of ["`start_line`", "`{old, new}`", "cat > path/to/file", "python3", "tool-code-graph", "line by line"]) {
      assert.ok(!md.includes(gone), `instructions no longer carry ${gone}`);
    }
  });

  test("instructions.md says a change made through bash does not show in the developer's diff", () => {
    const flat = buildInstructionsMd(makeValues()).replace(/\s+/g, " ");
    assert.match(flat, /shown to the developer as a diff in their terminal/);
    assert.match(flat, /A file changed through bash does not show there/);
  });

  test("raises queue_depth so a message sent mid-turn is queued, not rejected", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.match(yaml, /^  task_acceptance: queue$/m);
    const depth = /^\s*queue_depth:\s*(\d+)\s*$/m.exec(yaml);
    assert.ok(depth, "manifest declares lifecycle.queue_depth");
    assert.ok(Number(depth[1]) > 1, "the runtime default of 1 rejects the second concurrent send");
  });

  test("asks for the model's reasoning with inference.thinking, which both drivers withhold by default", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.match(yaml, /^inference:\n  transport: http\n  model: \S+\n  thinking: enabled\n/m);
  });

  test("compaction is nested under inference, where mur actually reads it", () => {
    const yaml = buildManifestYaml(makeValues());
    // At the top level mur parses it, ignores it, and warns W-SEC-019 — the
    // generated compaction.md would never be read.
    assert.doesNotMatch(yaml, /^compaction:/m);
    assert.match(yaml, /^inference:\n(?:  .*\n|    .*\n)*  compaction:\n    model: /m);
    assert.match(yaml, /^    system_prompt_file: \.\/compaction\.md$/m);
  });

  test("compaction.md is non-empty, multi-paragraph prose", () => {
    const md = buildCompactionMd(makeValues());
    const paragraphs = md.split(/\n\n+/).filter((p) => p.trim().length > 0);
    assert.ok(paragraphs.length > 1);
    assert.ok(md.length > 200);
  });
});

describe("buildGitignore", () => {
  test("is one # Nexus section: nexus state, capsule state, generated prompt files, logs", () => {
    const lines = buildGitignore().split("\n").filter((l) => l.trim().length > 0);
    assert.deepEqual(lines, ["# Nexus", "/.nexus/", "/.murmur/", "/compaction.md", "/instructions.md", "/task.md", "/logs/"]);
  });
});

describe("the logs entry in an existing .gitignore", () => {
  test("any common spelling of it counts as already there", () => {
    for (const entry of ["logs", "logs/", "/logs", "/logs/", "  /logs/  "]) {
      assert.equal(gitignoreCoversLogs(`node_modules/\n${entry}\n`), true, entry);
    }
    assert.equal(gitignoreCoversLogs("node_modules/\nlogs/*.txt\n/src/logs/\n"), false);
  });

  test("is added as a # Nexus section when the file has none", () => {
    assert.equal(withLogsEntry("node_modules/\n"), "node_modules/\n\n# Nexus\n/logs/\n");
    assert.equal(withLogsEntry("node_modules/"), "node_modules/\n\n# Nexus\n/logs/\n");
    assert.equal(withLogsEntry("node_modules/\n\n"), "node_modules/\n\n# Nexus\n/logs/\n");
    assert.equal(withLogsEntry(""), "# Nexus\n/logs/\n");
  });

  test("goes at the end of an existing # Nexus section, not the end of the file", () => {
    assert.equal(
      withLogsEntry("# Nexus\n.nexus\n.murmur/\n\n# Env\n.env\n"),
      "# Nexus\n.nexus\n.murmur/\n/logs/\n\n# Env\n.env\n",
    );
    assert.equal(withLogsEntry("# Nexus\n.nexus\n# Env\n.env\n"), "# Nexus\n.nexus\n/logs/\n# Env\n.env\n");
  });
});

describe("writeWizardFiles", () => {
  test("writes the manifest over the seed, and instructions and compaction beside it", () => {
    const dir = makeSeededDir();
    const files = writeWizardFiles(dir, makeValues());

    assert.equal(fs.readFileSync(files.manifestPath, "utf8"), buildManifestYaml(makeValues()));
    assert.ok(fs.existsSync(path.join(dir, "instructions.md")));
    assert.ok(fs.existsSync(path.join(dir, "compaction.md")));
  });

  test("seeds .gitignore when the directory has none", () => {
    const dir = makeSeededDir();
    const files = writeWizardFiles(dir, makeValues());

    assert.equal(files.gitignorePath, path.join(dir, ".gitignore"));
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), buildGitignore());
  });

  test("adds only the logs entry to an existing .gitignore and still writes the manifest", () => {
    const dir = makeSeededDir();
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");

    const files = writeWizardFiles(dir, makeValues());

    assert.equal(files.gitignorePath, path.join(dir, ".gitignore"));
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules/\n\n# Nexus\n/logs/\n");
    assert.ok(fs.readFileSync(path.join(dir, "murmur.yaml"), "utf8").includes("artifacts:"));
  });

  test("leaves an existing .gitignore that already covers logs untouched", () => {
    const dir = makeSeededDir();
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\nlogs/\n");

    const files = writeWizardFiles(dir, makeValues());

    assert.equal(files.gitignorePath, undefined);
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules/\nlogs/\n");
  });

  test("creates logs/ when the directory has none", () => {
    const dir = makeSeededDir();

    writeWizardFiles(dir, makeValues());

    assert.ok(fs.statSync(path.join(dir, "logs")).isDirectory());
  });

  test("keeps an existing logs/ and its contents, and still ignores it", () => {
    const dir = makeSeededDir();
    fs.mkdirSync(path.join(dir, "logs"));
    fs.writeFileSync(path.join(dir, "logs", "app.log"), "kept\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");

    writeWizardFiles(dir, makeValues());

    assert.equal(fs.readFileSync(path.join(dir, "logs", "app.log"), "utf8"), "kept\n");
    assert.ok(gitignoreCoversLogs(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")));
  });

  test("refuses an existing instructions.md, and removes what it created before throwing", () => {
    const dir = makeSeededDir();
    fs.writeFileSync(path.join(dir, "instructions.md"), "pre-existing\n");
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");

    assert.throws(() => writeWizardFiles(dir, makeValues()), (err: NodeJS.ErrnoException) => err.code === "EEXIST");

    assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), "pre-existing\n");
    assert.equal(fs.existsSync(path.join(dir, "compaction.md")), false);
    assert.equal(fs.existsSync(path.join(dir, "logs")), false);
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "node_modules/\n");
  });

  test("refuses an existing compaction.md, and removes the instructions.md it wrote", () => {
    const dir = makeSeededDir();
    fs.writeFileSync(path.join(dir, "compaction.md"), "pre-existing\n");

    assert.throws(() => writeWizardFiles(dir, makeValues()), (err: NodeJS.ErrnoException) => err.code === "EEXIST");

    assert.equal(fs.existsSync(path.join(dir, "instructions.md")), false);
    assert.equal(fs.existsSync(path.join(dir, ".gitignore")), false);
    assert.equal(fs.readFileSync(path.join(dir, "compaction.md"), "utf8"), "pre-existing\n");
  });
});

describe("version surface", () => {
  test("requiredArtifacts lists each choice's driver, then the tools and hooks in manifest order", () => {
    assert.deepEqual(requiredArtifacts("anthropic"), [
      "murmur/driver-anthropic",
      "murmur/tool-read",
      "murmur/tool-write",
      "murmur/tool-edit",
      "murmur/tool-find",
      "murmur/hook-compact",
      "murmur/hook-diff-summary",
      "murmur/tool-corpus",
      "murmur/tool-nexus-trigger",
    ]);
    assert.deepEqual(requiredArtifacts("openai"), [
      "murmur/driver-openai",
      "murmur/tool-read",
      "murmur/tool-write",
      "murmur/tool-edit",
      "murmur/tool-find",
      "murmur/hook-compact",
      "murmur/hook-diff-summary",
      "murmur/tool-corpus",
      "murmur/tool-nexus-trigger",
    ]);
    assert.deepEqual(requiredArtifacts("claude-subscription"), [
      "murmur/driver-claude-code",
      "murmur/tool-read",
      "murmur/tool-write",
      "murmur/tool-edit",
      "murmur/tool-find",
      "murmur/hook-diff-summary",
      "murmur/tool-corpus",
      "murmur/tool-nexus-trigger",
    ]);
  });

  test("the manifest declares exactly requiredArtifacts, in that order, at their versions", () => {
    for (const model of ["anthropic", "openai", "claude-subscription"] as const) {
      const yaml = buildManifestYaml(makeValues({ model }));
      const declared = [...yaml.matchAll(/^ {2}- name: (\S+)\n {4}runtime: \w+\n {4}version: "([^"]+)"$/gm)].map(
        (m) => [m[1], m[2]],
      );
      assert.deepEqual(
        declared,
        requiredArtifacts(model).map((name) => [name, VERSIONS[name]]),
        model,
      );
    }
  });

  test("writes no mur_version and no deploy: block, on any choice", () => {
    for (const model of ["anthropic", "openai", "claude-subscription"] as const) {
      const yaml = buildManifestYaml(makeValues({ model, githubTool: { repo: { owner: "a", name: "b" }, version: "0.2.0" } }));
      assert.ok(!yaml.includes("mur_version"), model);
      assert.doesNotMatch(yaml, /^deploy:/m, model);
    }
  });

  test("throws when a required artifact has no version", () => {
    const { "murmur/tool-corpus": _omitted, ...rest } = VERSIONS;
    assert.throws(() => buildManifestYaml(makeValues({ artifactVersions: rest })), /no version for murmur\/tool-corpus/);
    // The compaction hook is only required on an http transport.
    const { "murmur/hook-compact": _compact, ...noCompact } = VERSIONS;
    assert.doesNotThrow(() => buildManifestYaml(makeValues({ model: "claude-subscription", artifactVersions: noCompact })));
    assert.throws(() => buildManifestYaml(makeValues({ artifactVersions: noCompact })), /no version for murmur\/hook-compact/);
  });

  test("grants the trigger tool the inbox folder and nothing else, and the instructions name it", () => {
    for (const model of ["anthropic", "openai", "claude-subscription"] as const) {
      const yaml = buildManifestYaml(makeValues({ model }));
      const entry =
        '  - name: murmur/tool-nexus-trigger\n    runtime: tool\n    version: "0.1.0"\n' +
        "    capabilities:\n      filesystem:\n        scope: .nexus/triggers/inbox\n";
      assert.ok(yaml.includes(entry), model);
      assert.ok(buildInstructionsMd(makeValues({ model })).includes("`tool-nexus-trigger`"), model);
    }
  });

  test("names every default artifact by its scoped name", () => {
    const yaml = buildManifestYaml(makeValues());
    for (const name of requiredArtifacts("anthropic")) assert.ok(yaml.includes(`  - name: ${name}\n`), name);
    assert.doesNotMatch(yaml, /murmur-(driver|tool|hook)-/);
    assert.ok(yaml.includes(`artifact: ${DEFAULT_ARTIFACTS.driverAnthropic}`));
  });

  test("the instructions name each tool the way the model calls it", () => {
    const md = buildInstructionsMd(makeValues({ githubTool: { repo: { owner: "a", name: "b" }, version: "0.2.0" } }));
    for (const tool of ["`tool-read`", "`tool-write`", "`tool-edit`", "`tool-find`", "`tool-corpus`", "`tool-github`"]) {
      assert.ok(md.includes(tool), tool);
    }
    assert.ok(!md.includes("murmur-tool"));
    assert.ok(!md.includes("murmur/"));
  });
});

describe("diffSummaryPairs", () => {
  test(`pairs from ${DIFF_SUMMARY_PAIRS_FROM}`, () => {
    for (const v of ["0.13.0", "0.13.1", "1.0.0", "0.14.0-dev"]) assert.equal(diffSummaryPairs(v), true, v);
  });

  test("does not pair an older or unreadable version", () => {
    for (const v of ["0.12.0", "0.9.9", "abc", "", "0.13", "x.13.0"]) assert.equal(diffSummaryPairs(v), false, v);
  });
});

describe("murmur/tool-github manifest entry", () => {
  const GITHUB_TOOL = { repo: { owner: "acme", name: "widgets" }, version: "0.2.0" };

  test("buildManifestYaml omits the entry when githubTool is absent", () => {
    const yaml = buildManifestYaml(makeValues());
    assert.ok(!yaml.includes("tool-github"));
  });

  test("buildManifestYaml includes the entry, repo and gateway when githubTool is set", () => {
    const yaml = buildManifestYaml(makeValues({ githubTool: GITHUB_TOOL }));
    assert.ok(yaml.includes("  - name: murmur/tool-github\n"));
    assert.match(yaml, /gateway:\n\s*endpoint: https:\/\/api\.github\.com\n\s*api_key: \$\{GITHUB_TOKEN\}/);
    assert.match(yaml, /repo: acme\/widgets/);
    assert.match(yaml, /allow_merge: true/);
    assert.match(yaml, /merge_methods: \[squash\]/);
    assert.match(yaml, /version: "0\.2\.0"/);
    assert.ok(!yaml.includes("#"));
  });

  test("buildGithubToolManifestEntry is exactly the murmur/tool-github entry", () => {
    assert.equal(
      buildGithubToolManifestEntry(GITHUB_TOOL),
      [
        "  - name: murmur/tool-github",
        "    runtime: tool",
        '    version: "0.2.0"',
        "    gateway:",
        "      endpoint: https://api.github.com",
        "      api_key: ${GITHUB_TOKEN}",
        "    config:",
        "      config_version: 1",
        "      repo: acme/widgets",
        "      allow_merge: true",
        "      merge_methods: [squash]",
        '      pr_footer: "Generated with Murmur Nexus"',
        '      merge_trailer: "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>"',
        "",
      ].join("\n"),
    );
  });

  test("buildGithubToolManifestEntry names neither the old tool nor its token", () => {
    const entry = buildGithubToolManifestEntry(GITHUB_TOOL);
    assert.ok(!entry.includes("nexus-tool-github"));
    assert.ok(!entry.includes("NEXUS_GITHUB_TOKEN"));
  });

  test("the entry's footer and trailer parse as YAML to the exact strings", () => {
    const parsed = parseYaml(`artifacts:\n${buildGithubToolManifestEntry(GITHUB_TOOL)}`) as {
      artifacts: { config: Record<string, unknown> }[];
    };
    const config = parsed.artifacts[0].config;
    assert.equal(config.pr_footer, "Generated with Murmur Nexus");
    assert.equal(config.merge_trailer, "Co-authored-by: Nexus by Murmur <nexus@murmur.nexus>");
    assert.equal(config.pr_footer, GITHUB_TOOL_PR_FOOTER);
    assert.equal(config.merge_trailer, GITHUB_TOOL_MERGE_TRAILER);
  });

  test("tool-github's merge trailer is nexus's co-author line", () => {
    assert.equal(GITHUB_TOOL_MERGE_TRAILER, NEXUS_CO_AUTHOR_LINE);
  });

  test("the instructions name tool-github and pr_create's draft flag", () => {
    const section = buildGithubToolInstructionsSection();
    assert.ok(section.includes("`tool-github`"));
    assert.ok(section.includes("draft?"));
  });

  test("buildInstructionsMd omits the pushing/PR section when githubTool is absent", () => {
    const md = buildInstructionsMd(makeValues());
    assert.ok(!md.includes("## Pushing and opening pull requests"));
  });

  test("buildInstructionsMd includes the pushing/PR section, before Model, when githubTool is set", () => {
    const md = buildInstructionsMd(makeValues({ githubTool: GITHUB_TOOL }));
    assert.ok(md.includes("## Pushing and opening pull requests"));
    assert.ok(md.includes(buildGithubToolInstructionsSection().trim().split("\n")[0]));
    assert.ok(md.indexOf("## Pushing and opening pull requests") < md.indexOf("## Model"));
    assert.ok(md.includes("git push") && md.includes("gh"));
  });

  test("buildInstructionsMd's github section names the SHA-first push and the seen-head merge", () => {
    const section = buildGithubToolInstructionsSection();
    assert.ok(section.includes("git rev-parse HEAD"));
    assert.ok(section.includes("{head_sha, remote_branch}"));
    assert.ok(section.includes("{title, body?, head, base, draft?}"));
    assert.ok(section.includes("{number, url, head_sha}"));
    assert.ok(section.includes("{number, expected_head_sha}"));
    assert.ok(section.includes("head_moved"));
    assert.ok(section.includes("url"));
  });

  test("buildInstructionsMd's github section says nothing about attribution or the trailer", () => {
    const section = buildGithubToolInstructionsSection();
    assert.ok(!section.includes("Co-authored-by"));
    assert.ok(!section.includes("Generated with Murmur Nexus"));
    for (const word of ["trailer", "footer", "co-author", "attribution"]) {
      assert.ok(!section.toLowerCase().includes(word), word);
    }
  });
});

describe("buildManifestYaml lists the project's instruction files", () => {
  const LINE = "  instruction_files: [AGENTS.md, CLAUDE.md]";
  const choicesOn = (transport: string) =>
    (Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]).filter((model) => MODEL_TABLE[model].transport === transport);

  for (const transport of ["http", "process"] as const) {
    test(`S${transport === "http" ? 1 : 2}: every transport: ${transport} choice declares inference.instruction_files right after system_prompt_file`, () => {
      const choices = choicesOn(transport);
      assert.ok(choices.length > 0, `no ${transport} choice in MODEL_TABLE`);
      for (const model of choices) {
        const yaml = buildManifestYaml(makeValues({ model }));
        const inference = (parseYaml(yaml) as { inference: { instruction_files?: unknown; compaction?: { instruction_files?: unknown } } })
          .inference;
        assert.deepEqual(inference.instruction_files, ["AGENTS.md", "CLAUDE.md"], model);
        assert.equal(inference.compaction?.instruction_files, undefined, model);
        assert.ok(yaml.includes(`  system_prompt_file: ./instructions.md\n${LINE}\n`), model);
        assert.equal(yaml.split("\n").filter((l) => l.includes("instruction_files")).length, 1, model);
      }
    });
  }

  test("S4: instructions.md names neither AGENTS.md nor CLAUDE.md, for any choice or GitHub tool", () => {
    for (const model of Object.keys(MODEL_TABLE) as (keyof typeof MODEL_TABLE)[]) {
      for (const githubTool of [undefined, { repo: { owner: "a", name: "b" }, version: "0.2.0" }]) {
        const md = buildInstructionsMd(makeValues({ model, githubTool }));
        const label = `${model} github=${!!githubTool}`;
        assert.ok(!md.includes("AGENTS.md"), label);
        assert.ok(!md.includes("CLAUDE.md"), label);
      }
    }
  });
});
