// The command guard entry an unconfined launch adds to a manifest (src/commandGuard.ts):
// its exact lines, where it is spliced, that an existing guard is never touched, and the
// sentences the launch shows when the guard is added or cannot be.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { parse } from "yaml";

import {
  COMMAND_GUARD_ADDED_TITLE,
  addCommandGuardDeclaration,
  buildCommandGuardEntry,
  commandGuardAddedNotice,
  commandGuardInstallCause,
  commandGuardRefusal,
  manifestDeclaresCommandGuard,
} from "../src/commandGuard.js";
import { COMMAND_GUARD_ARTIFACT } from "../src/artifactNames.js";
import { buildManifestYaml, requiredArtifacts } from "../src/manifestTemplate.js";
import { MODEL_TABLE } from "../src/modelTable.js";
import type { ModelChoice } from "../src/modelTable.js";
import { findDeclaredArtifacts } from "../src/manifestSkills.js";
import { COMMAND_GUARD_README_EXAMPLE } from "./fixtures/commandGuardReadmeExample.js";
import { MUR_INSTALL_NOT_PUBLISHED } from "./fixtures/murInstallNotPublished.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const README_CONFIG = (parse(COMMAND_GUARD_README_EXAMPLE) as any).artifacts[0].config;

function manifestFor(model: ModelChoice): string {
  const artifactVersions: Record<string, string> = {};
  for (const name of requiredArtifacts(model)) artifactVersions[name] = "0.13.0";
  return buildManifestYaml({ name: "guard-test", model, artifactVersions });
}

/** The text with the guard entry's lines taken out again. */
function withoutGuard(text: string, version: string, itemIndent = 2): string {
  const lines = text.split("\n");
  const at = lines.indexOf(`${" ".repeat(itemIndent)}- name: ${COMMAND_GUARD_ARTIFACT}`);
  assert.ok(at >= 0, "the guard entry is there");
  lines.splice(at, buildCommandGuardEntry(version, itemIndent).length);
  return lines.join("\n");
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lastArtifact(text: string): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const doc = parse(text) as any;
  return doc.artifacts[doc.artifacts.length - 1];
}

describe("buildCommandGuardEntry", () => {
  test("opens with the name, runtime: hook, the quoted version and config:, and writes no #", () => {
    const lines = buildCommandGuardEntry("0.1.0", 2);
    assert.deepEqual(lines.slice(0, 8), [
      "  - name: murmur/hook-command-guard",
      "    runtime: hook",
      '    version: "0.1.0"',
      "    config:",
      "      on_unclear: deny",
      '      deny_programs: [mkfs, "mkfs.*", mke2fs, wipefs]',
      "      rules:",
      "        - name: recursive-force-delete",
    ]);
    assert.ok(lines.every((line) => !line.includes("#")), lines.join("\n"));
  });

  test("its config lines are the README's, in order, but for the cargo comment", () => {
    const readme = COMMAND_GUARD_README_EXAMPLE.split("\n");
    const from = readme.indexOf("      on_unclear: deny");
    const expected = readme.slice(from).filter((l) => l !== "").map((l) => l.replace(/\s+# .*$/, ""));
    assert.deepEqual(buildCommandGuardEntry("0.1.0", 2).slice(4), expected);
  });

  test("parses to the README's config", () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const parsed = parse(`artifacts:\n${buildCommandGuardEntry("0.1.0", 2).join("\n")}\n`) as any;
    assert.deepEqual(parsed.artifacts[0], { name: COMMAND_GUARD_ARTIFACT, runtime: "hook", version: "0.1.0", config: README_CONFIG });
  });

  test("another item indent shifts every line by the difference", () => {
    const two = buildCommandGuardEntry("0.1.0", 2);
    assert.deepEqual(buildCommandGuardEntry("0.1.0", 0), two.map((l) => l.slice(2)));
    assert.deepEqual(buildCommandGuardEntry("0.1.0", 4), two.map((l) => `  ${l}`));
  });
});

describe("addCommandGuardDeclaration on the manifest nexus writes", () => {
  for (const model of Object.keys(MODEL_TABLE) as ModelChoice[]) {
    test(`${model}: the guard is the last item, with the README config, and removing it gives the original`, () => {
      const original = manifestFor(model);
      const result = addCommandGuardDeclaration(original, "0.1.0");
      assert.ok(result.ok, JSON.stringify(result));
      assert.deepEqual(lastArtifact(result.text), { name: COMMAND_GUARD_ARTIFACT, runtime: "hook", version: "0.1.0", config: README_CONFIG });
      assert.equal(withoutGuard(result.text, "0.1.0"), original);
      // The blank line ahead of capabilities: stays where it was.
      assert.ok(result.text.includes('reason: "A download piped into a shell runs code nobody has read. Download it, read it, then run it."\n\ncapabilities:'));
    });
  }
});

describe("addCommandGuardDeclaration on other list forms", () => {
  test("column-0 items give a column-0 entry", () => {
    const original = "name: x\nartifacts:\n- name: murmur/tool-read\n  runtime: tool\n  version: \"0.2.0\"\n\ninference:\n  transport: process\n";
    const result = addCommandGuardDeclaration(original, "0.1.0");
    assert.ok(result.ok);
    assert.ok(result.text.includes("\n- name: murmur/hook-command-guard\n  runtime: hook\n"), result.text);
    assert.equal(withoutGuard(result.text, "0.1.0", 0), original);
    assert.deepEqual(lastArtifact(result.text).config, README_CONFIG);
  });

  test("artifacts: [] becomes artifacts: with the entry under it", () => {
    const original = "name: x\nartifacts: []\ninference:\n  transport: process\n";
    const result = addCommandGuardDeclaration(original, "0.1.0");
    assert.ok(result.ok);
    assert.ok(result.text.startsWith("name: x\nartifacts:\n  - name: murmur/hook-command-guard\n"), result.text);
    assert.equal(withoutGuard(result.text, "0.1.0"), "name: x\nartifacts:\ninference:\n  transport: process\n");
    assert.deepEqual(lastArtifact(result.text).config, README_CONFIG);
  });

  test("an empty artifacts: gets the entry under it", () => {
    const original = "name: x\nartifacts:\ninference:\n  transport: process\n";
    const result = addCommandGuardDeclaration(original, "0.1.0");
    assert.ok(result.ok);
    assert.equal(withoutGuard(result.text, "0.1.0"), original);
    assert.equal(lastArtifact(result.text).name, COMMAND_GUARD_ARTIFACT);
  });
});

describe("a guard already declared is never touched", () => {
  test("the hand-edited README entry is declared", () => {
    const added = addCommandGuardDeclaration(manifestFor("claude-subscription"), "0.1.0");
    assert.ok(added.ok);
    const edited = added.text
      .replace('version: "0.1.0"\n    config:', 'version: "0.0.9"\n    config:')
      .replace("reason: \"dd onto a device overwrites the disk.\"", "reason: \"mine\"  # mine");
    assert.notEqual(edited, added.text);
    assert.deepEqual(addCommandGuardDeclaration(edited, "0.1.0"), { ok: false, kind: "declared" });
  });

  test("local/hook-command-guard is declared", () => {
    const text = "artifacts:\n  - name: local/hook-command-guard\n    runtime: hook\n    version: \"0.1.0\"\n";
    assert.deepEqual(addCommandGuardDeclaration(text, "0.1.0"), { ok: false, kind: "declared" });
  });

  test("a guard with config: {} is declared", () => {
    const text = "artifacts:\n  - name: murmur/hook-command-guard\n    runtime: hook\n    version: \"0.1.0\"\n    config: {}\n";
    assert.deepEqual(addCommandGuardDeclaration(text, "0.1.0"), { ok: false, kind: "declared" });
  });

  test("manifestDeclaresCommandGuard reads bare names", () => {
    const list = findDeclaredArtifacts("artifacts:\n  - name: acme/hook-command-guard\n  - name: murmur/tool-read\n");
    assert.ok(list.ok);
    assert.equal(manifestDeclaresCommandGuard(list.items), true);
    const none = findDeclaredArtifacts("artifacts:\n  - name: murmur/hook-command-guards\n");
    assert.ok(none.ok);
    assert.equal(manifestDeclaresCommandGuard(none.items), false);
  });
});

describe("a list nexus does not edit is unreadable", () => {
  for (const [label, text] of [
    ["no artifacts: key", "name: x\ninference:\n  transport: process\n"],
    ["a non-empty flow list", "name: x\nartifacts: [{ name: murmur/tool-read }]\n"],
    ["YAML that does not parse", "name: x\nartifacts:\n  - name: [\n"],
  ] as const) {
    test(label, () => {
      const list = findDeclaredArtifacts(text);
      assert.equal(list.ok, false);
      assert.deepEqual(addCommandGuardDeclaration(text, "0.1.0"), {
        ok: false,
        kind: "unreadable",
        reason: (list as { reason: string }).reason,
      });
    });
  }
});

describe("the sentences", () => {
  test("commandGuardRefusal reads exactly", () => {
    assert.equal(
      commandGuardRefusal("/w/murmur.yaml", "the artifact registry could not be reached"),
      "nexus --unconfined did not start: before an unconfined launch nexus declares murmur/hook-command-guard in /w/murmur.yaml, so that something refuses destructive commands before they run, and the artifact registry could not be reached. The manifest was not changed. Fix that and run nexus --unconfined again.",
    );
  });

  test("a cause ending in a period gives no ..", () => {
    const text = commandGuardRefusal("/w/murmur.yaml", "`mur install murmur/hook-command-guard` failed: Something broke.");
    assert.ok(!text.includes(".."), text);
    assert.ok(text.includes("failed: Something broke. The manifest was not changed."), text);
  });

  test("commandGuardAddedNotice reads exactly", () => {
    assert.equal(COMMAND_GUARD_ADDED_TITLE, "Command guard added");
    assert.equal(
      commandGuardAddedNotice("/w/murmur.yaml", "0.1.0"),
      "nexus declared murmur/hook-command-guard 0.1.0 in /w/murmur.yaml with the example rules from its README, because this session runs unconfined. The rules are that entry's config:; edit them there. Nexus never changes a hook-command-guard entry that is already declared.",
    );
  });
});

// mur's output for each install failure the launch words.
const REGISTRY_UNREACHABLE =
  "error[E-REG-006]: could not look up murmur/hook-command-guard: github:murmur-nexus/murmur-artifacts did not answer — request failed: io: Connection refused\n" +
  "  hint: the source's answer is shown above; fix the source or its credentials and retry\n";
const NOT_PUBLISHED = MUR_INSTALL_NOT_PUBLISHED;

describe("commandGuardInstallCause", () => {
  test("mur could not be started", () => {
    assert.equal(
      commandGuardInstallCause({ ok: false, output: "", spawnError: "spawn mur ENOENT" }),
      "`mur` could not be started (spawn mur ENOENT)",
    );
  });

  test("the registry did not answer", () => {
    assert.equal(commandGuardInstallCause({ ok: false, output: REGISTRY_UNREACHABLE }), "the artifact registry could not be reached");
  });

  test("GitHub's rate limit", () => {
    const output = "error[E-REG-006]: could not look up murmur/hook-command-guard: API rate limit exceeded for 1.2.3.4\n";
    assert.equal(
      commandGuardInstallCause({ ok: false, output }),
      "`mur install murmur/hook-command-guard` hit GitHub's rate limit; set GITHUB_TOKEN and try again",
    );
  });

  test("any other failure names mur's error, not the hint after it", () => {
    const cause = commandGuardInstallCause({ ok: false, output: NOT_PUBLISHED });
    assert.ok(cause.startsWith("`mur install murmur/hook-command-guard` failed: E-REG-001: "), cause);
    assert.ok(cause.includes("lists no murmur/hook-command-guard"), cause);
    assert.ok(!cause.includes("hint:"), cause);
    assert.ok(!cause.includes("check the name"), cause);
  });

  test("a code nexus has a headline for gives the headline", () => {
    const output =
      "error[E-REG-001]: no version of murmur/hook-command-guard fits WIT level 2\n  hint: upgrade mur or pin an older version\n";
    assert.equal(
      commandGuardInstallCause({ ok: false, output }),
      "`mur install murmur/hook-command-guard` failed: No published version of this artifact fits the installed mur.",
    );
  });

  test("output with no error line skips a trailing hint", () => {
    assert.equal(
      commandGuardInstallCause({ ok: false, output: "fetching index\nsomething went wrong\n  hint: try again\n" }),
      "`mur install murmur/hook-command-guard` failed: something went wrong",
    );
  });

  test("a lock without the guard names that", () => {
    assert.equal(
      commandGuardInstallCause({ ok: false, output: "\nmur install exited 0 but murmur.lock has no entry for murmur/hook-command-guard" }),
      "`mur install murmur/hook-command-guard` failed: mur install exited 0 but murmur.lock has no entry for murmur/hook-command-guard",
    );
  });

  test("silence says so", () => {
    assert.equal(commandGuardInstallCause({ ok: false, output: "" }), "`mur install murmur/hook-command-guard` failed: mur printed nothing");
  });
});
