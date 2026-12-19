// The browser tool's manifest and instructions text: the fresh build, the splice into an
// existing manifest (which must equal the fresh build), hand-edited manifests, refusals,
// the ~/.nexus/bin link (always under a temp home) and `/config`'s add with a fake install.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import {
  BROWSER_RESOURCES,
  TOOL_BROWSER_GITIGNORE_ENTRY,
  buildBrowserInstructionsSection,
  buildGitignore,
  buildInstructionsMd,
  buildManifestYaml,
  gitignoreCoversToolBrowser,
  requiredArtifacts,
  withBrowserGitignoreEntry,
  withLogsEntry,
} from "../src/manifestTemplate.js";
import type { BrowserToolValues, ManifestValues } from "../src/manifestTemplate.js";
import {
  addBrowserInstructions,
  addBrowserTool,
  addBrowserToProject,
  browserToolNotAddedWarning,
  manifestHasBrowserTool,
  placeBrowserLink,
  removeBrowserLink,
  removeBrowserToolFromLock,
  resolveBrowserToolVersion,
} from "../src/manifestBrowserTool.js";
import { BROWSER_TOOL_ARTIFACT, DEFAULT_ARTIFACTS } from "../src/artifactNames.js";
import { nexusBinDir } from "../src/browserDetect.js";
import type { BrowserFound } from "../src/browserDetect.js";
import type { InstallArtifactFn } from "../src/scaffold.js";
import type { ModelChoice } from "../src/modelTable.js";
import { DECLARING_DRIVERS } from "./fixtures/driverInferenceSettings.js";

const FIXTURES = new URL("./fixtures/browserBaseline/", import.meta.url);

function tmp(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-browser-manifest-")));
}

/**
 * The value set the baseline fixtures are rendered from: fake versions, except the driver's,
 * which is the snapshot's first version that declares the effort and thinking the manifest sets.
 */
function baselineValues(model: ModelChoice, github = false): ManifestValues {
  const artifactVersions = Object.fromEntries(
    requiredArtifacts(model).map((n, i) => [
      n,
      DECLARING_DRIVERS[n]?.version ?? (n === DEFAULT_ARTIFACTS.hookDiffSummary ? "0.13.4" : `0.${i + 1}.7`),
    ]),
  );
  return {
    name: "baseline-cap",
    model,
    artifactVersions,
    ...(github ? { githubTool: { repo: { owner: "acme", name: "widgets" }, version: "0.9.3" } } : {}),
  };
}

const LINUX_BROWSER: BrowserToolValues = {
  version: "0.4.2",
  grant: "chromium",
  runtimeDirs: ["/home/you/.cache/ms-playwright/chromium_headless_shell-1/chrome-headless-shell-linux64", "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
};
const MAC_BROWSER: BrowserToolValues = { version: "0.4.2", grant: "chrome", runtimeDirs: [] };

const MODELS = ["anthropic", "claude-subscription"] as const;

describe("byte-identical without the browser", () => {
  for (const model of MODELS) {
    for (const github of [false, true]) {
      const stem = `${model}${github ? ".github" : ""}`;
      test(`${stem}: murmur.yaml and instructions.md are the baseline fixtures`, () => {
        const values = baselineValues(model, github);
        assert.equal(buildManifestYaml(values), fs.readFileSync(new URL(`${stem}.murmur.yaml`, FIXTURES), "utf8"));
        assert.equal(buildInstructionsMd(values), fs.readFileSync(new URL(`${stem}.instructions.md`, FIXTURES), "utf8"));
      });
    }
  }
});

describe("fresh build with the browser", () => {
  test("the entry is the last artifact, the grant follows bash, its runtime entry follows bash's, resources come last", () => {
    const values = { ...baselineValues("anthropic", true), browser: LINUX_BROWSER };
    const text = buildManifestYaml(values);
    const base = buildManifestYaml(baselineValues("anthropic", true));

    const entry = `  - name: ${BROWSER_TOOL_ARTIFACT}\n    runtime: tool\n    version: "0.4.2"\n\ncapabilities:\n`;
    assert.ok(text.includes(entry), text);
    assert.ok(text.includes("    allow:\n      - bash\n      - chromium\n    interpreter_runtime:\n"));
    assert.ok(
      text.includes(
        "            list_dir: true\n      - binary: chromium\n        dirs:\n" +
          `          - path: ${LINUX_BROWSER.runtimeDirs[0]}\n            list_dir: true\n` +
          "          - path: /proc\n            list_dir: true\n" +
          "          - path: /sys\n            list_dir: true\n" +
          "          - path: /etc/fonts\n            list_dir: true\n" +
          "          - path: /usr/share/fonts\n            list_dir: true\n  limits:\n",
      ),
      text,
    );
    assert.ok(
      text.includes(
        "    deadline_seconds: 1200\n  resources:\n    memory_bytes: 274877906944\n    cgroup_pids_max: 1024\n    cgroup_memory_bytes: 4294967296\n\ncontext:\n",
      ),
      text,
    );
    assert.equal(text.includes("#"), base.includes("#"));

    const doc = parseYaml(text);
    assert.equal(doc.artifacts.at(-1).name, BROWSER_TOOL_ARTIFACT);
    assert.deepEqual(doc.capabilities.shell.allow, ["bash", "chromium"]);
    assert.deepEqual(doc.capabilities.resources, {
      memory_bytes: BROWSER_RESOURCES.memoryBytes,
      cgroup_pids_max: BROWSER_RESOURCES.cgroupPidsMax,
      cgroup_memory_bytes: BROWSER_RESOURCES.cgroupMemoryBytes,
    });
    assert.equal(doc.capabilities.shell.interpreter_runtime[1].binary, "chromium");
  });

  test("Linux: the chromium interpreter_runtime entry lists the shell's folder, /proc, /sys and the font folders, each list_dir", () => {
    for (const github of [false, true]) {
      for (const model of MODELS) {
        const doc = parseYaml(buildManifestYaml({ ...baselineValues(model, github), browser: LINUX_BROWSER }));
        const entries = doc.capabilities.shell.interpreter_runtime.filter((e: { binary: string }) => e.binary === "chromium");
        assert.equal(entries.length, 1);
        assert.deepEqual(entries[0].dirs, [
          { path: LINUX_BROWSER.runtimeDirs[0], list_dir: true },
          { path: "/proc", list_dir: true },
          { path: "/sys", list_dir: true },
          { path: "/etc/fonts", list_dir: true },
          { path: "/usr/share/fonts", list_dir: true },
        ]);
      }
    }
  });

  test("the entry is exactly name, runtime and the locked version: no config:, no capabilities:", () => {
    const text = buildManifestYaml({ ...baselineValues("claude-subscription"), browser: LINUX_BROWSER });
    assert.ok(text.includes(`  - name: murmur/tool-browser\n    runtime: tool\n    version: "0.4.2"\n\n`), text);
    const entry = parseYaml(text).artifacts.find((a: { name: string }) => a.name === BROWSER_TOOL_ARTIFACT);
    assert.deepEqual(entry, { name: "murmur/tool-browser", runtime: "tool", version: "0.4.2" });
    const spliced = addBrowserTool(buildManifestYaml(baselineValues("anthropic", true)), MAC_BROWSER);
    const splicedEntry = parseYaml(spliced.text).artifacts.find((a: { name: string }) => a.name === BROWSER_TOOL_ARTIFACT);
    assert.deepEqual(splicedEntry, { name: "murmur/tool-browser", runtime: "tool", version: "0.4.2" });
  });

  test("no runtime dirs (macOS): no interpreter_runtime entry for the grant", () => {
    const text = buildManifestYaml({ ...baselineValues("claude-subscription"), browser: MAC_BROWSER });
    const doc = parseYaml(text);
    assert.deepEqual(doc.capabilities.shell.allow, ["bash", "chrome"]);
    assert.equal(doc.capabilities.shell.interpreter_runtime.length, 1);
    assert.equal(doc.capabilities.resources.cgroup_pids_max, 1024);
    assert.ok(text.includes("  resources:\n    memory_bytes: 274877906944\n    cgroup_pids_max: 1024\n    cgroup_memory_bytes: 4294967296\n\ninference:\n"), text);
  });

  test("instructions: ## A browser just before ## Model, after the GitHub section", () => {
    const text = buildInstructionsMd({ ...baselineValues("anthropic", true), browser: LINUX_BROWSER });
    const github = text.indexOf("## Pushing and opening pull requests");
    const browser = text.indexOf("## A browser");
    const model = text.indexOf("## Model");
    assert.ok(github !== -1 && github < browser && browser < model);
    assert.ok(text.includes(`${buildBrowserInstructionsSection("chromium")}\n## Model`));
  });

  test("the section says what the tool does, screenshots for layout only, not to run the grant, and .tool-browser/", () => {
    const section = buildBrowserInstructionsSection("google-chrome");
    assert.ok(section.startsWith("## A browser\n\n"));
    assert.match(section, /`tool-browser`/);
    assert.match(section, /headless/);
    assert.match(section, /screenshot only to check layout/);
    assert.match(section, /Do not\s+run `google-chrome` yourself/);
    assert.match(section, /`\.tool-browser\/`/);
    // One paragraph.
    assert.equal(section.trim().split("\n\n").length, 2);
  });
});

describe("splice equals fresh build", () => {
  for (const model of MODELS) {
    for (const github of [false, true]) {
      for (const browser of [LINUX_BROWSER, MAC_BROWSER]) {
        const name = `${model}${github ? " + github" : ""}, ${browser.runtimeDirs.length > 0 ? "with" : "without"} runtime dirs`;
        test(name, () => {
          const values = baselineValues(model, github);
          const spliced = addBrowserTool(buildManifestYaml(values), browser);
          assert.equal(spliced.refused, undefined);
          assert.equal(spliced.changed, true);
          assert.equal(spliced.text, buildManifestYaml({ ...values, browser }));

          const instructions = addBrowserInstructions(buildInstructionsMd(values), browser.grant);
          assert.equal(instructions.changed, true);
          assert.equal(instructions.text, buildInstructionsMd({ ...values, browser }));
        });
      }
    }
  }
});

describe("hand-edited manifests", () => {
  const HAND = `name: hand
version: "1.0.0"

artifacts:
  - name: local/driver
    runtime: driver
    version: "0.1.0"
  # a comment the person wrote
  - name: local/tool-x
    runtime: tool
    version: "0.2.0"

capabilities:
  shell:
    allow:
    - bash
    - git   # keep git
  resources:
    memory_bytes: 999999999999
    cgroup_pids_max: 64
  limits:
    deadline_seconds: 99

inference:
  transport: http
`;

  test("only targeted lines change: list at the key's indent, interpreter_runtime created, resources raised and added, never lowered", () => {
    const result = addBrowserTool(HAND, LINUX_BROWSER);
    assert.equal(result.refused, undefined);
    assert.equal(result.changed, true);
    assert.equal(
      result.text,
      `name: hand
version: "1.0.0"

artifacts:
  - name: local/driver
    runtime: driver
    version: "0.1.0"
  # a comment the person wrote
  - name: local/tool-x
    runtime: tool
    version: "0.2.0"
  - name: ${BROWSER_TOOL_ARTIFACT}
    runtime: tool
    version: "0.4.2"

capabilities:
  shell:
    allow:
    - bash
    - git   # keep git
    - chromium
    interpreter_runtime:
      - binary: chromium
        dirs:
          - path: ${LINUX_BROWSER.runtimeDirs[0]}
            list_dir: true
          - path: /proc
            list_dir: true
          - path: /sys
            list_dir: true
          - path: /etc/fonts
            list_dir: true
          - path: /usr/share/fonts
            list_dir: true
  resources:
    memory_bytes: 999999999999
    cgroup_pids_max: 1024
    cgroup_memory_bytes: 4294967296
  limits:
    deadline_seconds: 99

inference:
  transport: http
`,
    );
  });

  test("a grant already listed and an interpreter_runtime entry already naming it are left alone", () => {
    const text = `artifacts:
  - name: local/a
    runtime: tool
    version: "1.0.0"

capabilities:
  shell:
    allow:
      - chromium
    interpreter_runtime:
      - binary: chromium
        dirs:
          - path: /opt/hs
            list_dir: true
`;
    const result = addBrowserTool(text, LINUX_BROWSER);
    assert.equal(result.refused, undefined);
    const doc = parseYaml(result.text);
    assert.deepEqual(doc.capabilities.shell.allow, ["chromium"]);
    assert.equal(doc.capabilities.shell.interpreter_runtime.length, 1);
    assert.deepEqual(doc.capabilities.shell.interpreter_runtime[0].dirs, [{ path: "/opt/hs", list_dir: true }]);
    assert.equal(doc.capabilities.resources.memory_bytes, BROWSER_RESOURCES.memoryBytes);
  });

  test("an interpreter_runtime list for another binary gains the grant's entry after it", () => {
    const text = buildManifestYaml(baselineValues("anthropic"));
    const result = addBrowserTool(text, LINUX_BROWSER);
    const doc = parseYaml(result.text);
    assert.deepEqual(doc.capabilities.shell.interpreter_runtime.map((r: { binary: string }) => r.binary), ["bash", "chromium"]);
  });

  test("already declared: unchanged, byte for byte", () => {
    const text = buildManifestYaml({ ...baselineValues("anthropic"), browser: LINUX_BROWSER });
    const result = addBrowserTool(text, { ...LINUX_BROWSER, version: "9.9.9" });
    assert.deepEqual(result, { text, changed: false });
  });
});

describe("refusals leave the text unchanged", () => {
  const cases: [string, string, RegExp][] = [
    ["no capabilities", `artifacts:\n  - name: local/a\n    runtime: tool\n    version: "1"\n`, /no top-level capabilities/],
    ["no shell", `artifacts:\n  - name: local/a\n    runtime: tool\n    version: "1"\n\ncapabilities:\n  limits:\n    deadline_seconds: 5\n`, /no capabilities\.shell\.allow/],
    ["no allow", `artifacts: []\n\ncapabilities:\n  shell:\n    interpreter_runtime: []\n`, /no capabilities\.shell\.allow/],
    ["flow allow", `artifacts: []\n\ncapabilities:\n  shell:\n    allow: [bash]\n`, /one item per line/],
  ];
  for (const [name, text, reason] of cases) {
    test(name, () => {
      const result = addBrowserTool(text, LINUX_BROWSER);
      assert.equal(result.text, text);
      assert.equal(result.changed, false);
      assert.match(result.refused ?? "", reason);
    });
  }

  test("a splice the YAML parser would not read back right is refused", () => {
    // A resources value that is not a number is never raised, so the read-back check fails.
    const text = `artifacts:\n  - name: local/a\n    runtime: tool\n    version: "1"\n\ncapabilities:\n  shell:\n    allow:\n      - bash\n  resources:\n    memory_bytes: lots\n`;
    const result = addBrowserTool(text, MAC_BROWSER);
    assert.equal(result.text, text);
    assert.match(result.refused ?? "", /memory_bytes/);
  });
});

describe("instructions splice", () => {
  test("no ## Model, or the heading already there: unchanged", () => {
    assert.deepEqual(addBrowserInstructions("# x\n\nhello\n", "chromium"), { text: "# x\n\nhello\n", changed: false });
    const has = `# x\n\n## A browser\n\nmine\n\n## Model\n\nm\n`;
    assert.deepEqual(addBrowserInstructions(has, "chromium"), { text: has, changed: false });
  });

  test("hand-edited text keeps every other line", () => {
    const text = `# x\n\nmy own notes\n## Model\n\nm\n`;
    const result = addBrowserInstructions(text, "chromium");
    assert.equal(result.text, `# x\n\nmy own notes\n${buildBrowserInstructionsSection("chromium")}\n## Model\n\nm\n`);
  });
});

describe("manifestHasBrowserTool: a tool-browser of any scope under artifacts:", () => {
  test("murmur/, local/ or any other scope, quoted or not, with a trailing comment", () => {
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: ${BROWSER_TOOL_ARTIFACT}\n`), true);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: ${BROWSER_TOOL_ARTIFACT}   \n`), true);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: local/tool-browser\n    runtime: tool\n`), true);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: acme/tool-browser\n`), true);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: "local/tool-browser"\n`), true);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: local/tool-browser # mine\n`), true);
    assert.equal(manifestHasBrowserTool(`name: x\n\n# a comment\nartifacts:\n  - name: murmur/tool-read\n\n  - name: local/tool-browser\n`), true);
  });

  test("not another tool, a nested line, a comment, or text outside artifacts:", () => {
    assert.equal(manifestHasBrowserTool(`artifacts:\n    - name: ${BROWSER_TOOL_ARTIFACT}\n`), false);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: ${BROWSER_TOOL_ARTIFACT}-extra\n`), false);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: local/tool-browserish\n`), false);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  # - name: local/tool-browser\n`), false);
    assert.equal(manifestHasBrowserTool(`description: uses tool-browser\nartifacts:\n  - name: murmur/tool-read\n`), false);
    assert.equal(manifestHasBrowserTool(`artifacts:\n  - name: murmur/tool-read\nother:\n  - name: local/tool-browser\n`), false);
    assert.equal(manifestHasBrowserTool(`instructions: |\n  - name: local/tool-browser\n`), false);
  });

  test("addBrowserTool leaves a manifest with local/tool-browser unchanged", () => {
    const base = buildManifestYaml(baselineValues("anthropic"));
    const withLocal = base.replace("\ncapabilities:\n", `  - name: local/tool-browser\n    runtime: tool\n    version: "0.2.0"\n\ncapabilities:\n`);
    assert.notEqual(withLocal, base);
    assert.deepEqual(addBrowserTool(withLocal, LINUX_BROWSER), { text: withLocal, changed: false });
  });
});

describe(".gitignore entry for .tool-browser/", () => {
  test("buildGitignore() is the same bytes as before; with browser the entry is the section's last line", () => {
    const before = "# Nexus\n/.nexus/\n/.murmur/\n/compaction.md\n/instructions.md\n/task.md\n/logs/\n";
    assert.equal(buildGitignore(), before);
    assert.equal(buildGitignore({}), before);
    assert.equal(buildGitignore({ browser: false }), before);
    assert.equal(buildGitignore({ browser: true }), `${before}${TOOL_BROWSER_GITIGNORE_ENTRY}\n`);
    assert.equal(TOOL_BROWSER_GITIGNORE_ENTRY, "/.tool-browser/");
  });

  test("fresh equals splice", () => {
    assert.equal(withBrowserGitignoreEntry(buildGitignore()), buildGitignore({ browser: true }));
  });

  test("gitignoreCoversToolBrowser accepts the four spellings, and only those", () => {
    for (const line of [".tool-browser", ".tool-browser/", "/.tool-browser", "/.tool-browser/", "  /.tool-browser/  "]) {
      assert.equal(gitignoreCoversToolBrowser(`node_modules\n${line}\n`), true, line);
    }
    for (const text of ["", "tool-browser\n", "/.tool-browser/x\n", "# /.tool-browser/\n", ".tool-browser-old\n"]) {
      assert.equal(gitignoreCoversToolBrowser(text), false, text);
    }
  });

  test("withBrowserGitignoreEntry: end of a # Nexus section, else a new section, built the way withLogsEntry is", () => {
    assert.equal(withBrowserGitignoreEntry("node_modules\n\n# Nexus\n/.nexus/\n\n# Mine\ndist\n"), "node_modules\n\n# Nexus\n/.nexus/\n/.tool-browser/\n\n# Mine\ndist\n");
    assert.equal(withBrowserGitignoreEntry("node_modules\n"), "node_modules\n\n# Nexus\n/.tool-browser/\n");
    assert.equal(withBrowserGitignoreEntry("node_modules"), "node_modules\n\n# Nexus\n/.tool-browser/\n");
    assert.equal(withBrowserGitignoreEntry(""), "# Nexus\n/.tool-browser/\n");
    for (const text of ["node_modules\n", "", "# Nexus\n/.nexus/\n"]) {
      assert.equal(withBrowserGitignoreEntry(text), withLogsEntry(text).replace("/logs/", "/.tool-browser/"));
    }
  });
});

describe("the link in <home>/.nexus/bin", () => {
  test("created with a 0700 folder, kept when it points at the target, replaced when it points elsewhere", () => {
    const home = tmp();
    const target = path.join(home, "shell");
    fs.writeFileSync(target, "");
    const link = { name: "chromium" as const, target };

    assert.deepEqual(placeBrowserLink(link, home), { ok: true, created: true });
    const at = path.join(nexusBinDir(home), "chromium");
    assert.equal(fs.readlinkSync(at), target);
    assert.equal(fs.statSync(nexusBinDir(home)).mode & 0o777, 0o700);

    assert.deepEqual(placeBrowserLink(link, home), { ok: true, created: false });

    fs.rmSync(at);
    fs.symlinkSync("/elsewhere", at);
    assert.deepEqual(placeBrowserLink(link, home), { ok: true, created: true });
    assert.equal(fs.readlinkSync(at), target);
  });

  test("a file in the way is refused, named and left untouched", () => {
    const home = tmp();
    fs.mkdirSync(nexusBinDir(home), { recursive: true });
    const at = path.join(nexusBinDir(home), "chromium");
    fs.writeFileSync(at, "mine");
    const result = placeBrowserLink({ name: "chromium", target: "/x" }, home);
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.reason.includes(at));
    assert.equal(fs.readFileSync(at, "utf8"), "mine");
  });

  test("removeBrowserLink removes only a link to the target", () => {
    const home = tmp();
    const link = { name: "chromium" as const, target: "/t" };
    placeBrowserLink(link, home);
    const at = path.join(nexusBinDir(home), "chromium");
    removeBrowserLink({ name: "chromium", target: "/other" }, home);
    assert.ok(fs.lstatSync(at).isSymbolicLink());
    removeBrowserLink(link, home);
    assert.equal(fs.existsSync(at) || isLink(at), false);
    // A plain file is never removed.
    fs.writeFileSync(at, "mine");
    removeBrowserLink(link, home);
    assert.equal(fs.readFileSync(at, "utf8"), "mine");
  });
});

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

// Stands in for `mur install`: pins `version` for whatever it is asked, or fails.
function fakeInstall(opts: { version?: string; fail?: string; spawn?: string } = {}): { install: InstallArtifactFn; calls: { name: string; cwd: string }[] } {
  const calls: { name: string; cwd: string }[] = [];
  const install: InstallArtifactFn = async (name, cwd, onOutput) => {
    calls.push({ name, cwd });
    if (opts.spawn !== undefined) throw new Error(opts.spawn);
    if (opts.fail !== undefined) {
      onOutput(opts.fail);
      return { code: 1, signal: null };
    }
    const lock = path.join(cwd, "murmur.lock");
    if (!fs.existsSync(lock)) fs.writeFileSync(lock, "lock_version: 3\nartifacts:\n");
    fs.appendFileSync(lock, `- name: ${name}\n  resolved_version: ${opts.version ?? "0.4.2"}\n  sha256:\n    any: abc\n`);
    return { code: 0, signal: null };
  };
  return { install, calls };
}

test("resolveBrowserToolVersion installs murmur/tool-browser with no version and reads the pin back", async () => {
  const dir = tmp();
  const { install, calls } = fakeInstall({ version: "0.7.1" });
  assert.deepEqual(await resolveBrowserToolVersion(dir, install), { ok: true, version: "0.7.1" });
  assert.deepEqual(calls, [{ name: BROWSER_TOOL_ARTIFACT, cwd: dir }]);
  const failed = await resolveBrowserToolVersion(dir, fakeInstall({ fail: "boom\n" }).install);
  assert.equal(failed.ok, false);
});

describe("browserToolNotAddedWarning", () => {
  test("title, why, no browser this session, /config offers it again", () => {
    const w = browserToolNotAddedWarning({ output: "error: something broke\n" });
    assert.equal(w.title, "Browser tool not added");
    assert.match(w.detail, /something broke/);
    assert.match(w.detail, /This session has no browser; \/config offers it again\./);
  });
  test("spawn error, rate limit, link refusal", () => {
    assert.match(browserToolNotAddedWarning({ output: "", spawnError: "ENOENT" }).detail, /could not be started \(ENOENT\)/);
    assert.match(
      browserToolNotAddedWarning({ output: "HTTP 403: API rate limit exceeded for 1.2.3.4" }).detail,
      /rate limit/,
    );
    assert.match(browserToolNotAddedWarning({ output: "", reason: "/h/.nexus/bin/chromium exists" }).detail, /^\/h\/\.nexus\/bin\/chromium exists\./);
  });
  test("mur's error line, not the hint printed after it", () => {
    // What a mur that runs tools only as WASM printed for the registry's native tool-browser.
    const output =
      "error[E-REG-012]: murmur/tool-browser@0.1.0 declares implementation: native in its murmur.yaml; murmur runs tools only as WASM components, so the store refuses it\n" +
      "  hint: install a release of the artifact built as WASM — mur build refuses the same manifest with E-BLD-007\n";
    assert.equal(
      browserToolNotAddedWarning({ output }).detail,
      "`mur install murmur/tool-browser` failed: error[E-REG-012]: murmur/tool-browser@0.1.0 declares implementation: native in its murmur.yaml; murmur runs tools only as WASM components, so the store refuses it. This session has no browser; /config offers it again.",
    );
  });
});

test("removeBrowserToolFromLock removes only that entry", () => {
  const lock = `lock_version: 3\nartifacts:\n- name: murmur/tool-read\n  resolved_version: 0.1.0\n- name: ${BROWSER_TOOL_ARTIFACT}\n  resolved_version: 0.4.2\n  sha256:\n    any: abc\n- name: murmur/tool-find\n  resolved_version: 0.1.0\n`;
  assert.equal(
    removeBrowserToolFromLock(lock).text,
    `lock_version: 3\nartifacts:\n- name: murmur/tool-read\n  resolved_version: 0.1.0\n- name: murmur/tool-find\n  resolved_version: 0.1.0\n`,
  );
});

describe("addBrowserToProject (/config)", () => {
  function project(manifest: string, instructions?: string): { dir: string; manifestPath: string; home: string } {
    const dir = tmp();
    const manifestPath = path.join(dir, "murmur.yaml");
    fs.writeFileSync(manifestPath, manifest);
    if (instructions !== undefined) fs.writeFileSync(path.join(dir, "instructions.md"), instructions);
    return { dir, manifestPath, home: path.join(dir, "home") };
  }
  function found(target: string): BrowserFound {
    return {
      kind: "found",
      label: "Chrome's headless shell",
      program: target,
      grant: "chromium",
      link: { name: "chromium", target },
      runtimeDirs: [path.dirname(target), "/proc", "/sys", "/etc/fonts", "/usr/share/fonts"],
    };
  }

  test("added: link placed, tool installed in the manifest's folder, manifest and instructions spliced to the fresh build", async () => {
    const values = baselineValues("claude-subscription");
    const { dir, manifestPath, home } = project(buildManifestYaml(values), buildInstructionsMd(values));
    const f = found("/opt/hs/chrome-headless-shell");
    const { install, calls } = fakeInstall({ version: "0.4.2" });

    const result = await addBrowserToProject(manifestPath, f, { installArtifact: install, home, cwd: "/" });
    assert.deepEqual(result, { kind: "added", version: "0.4.2" });
    assert.deepEqual(calls, [{ name: BROWSER_TOOL_ARTIFACT, cwd: dir }]);
    assert.equal(fs.readlinkSync(path.join(nexusBinDir(home), "chromium")), "/opt/hs/chrome-headless-shell");
    const browser = { version: "0.4.2", grant: "chromium" as const, runtimeDirs: f.runtimeDirs };
    assert.equal(fs.readFileSync(manifestPath, "utf8"), buildManifestYaml({ ...values, browser }));
    assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), buildInstructionsMd({ ...values, browser }));
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "# Nexus\n/.tool-browser/\n");
  });

  test("added: an existing .gitignore gains the entry at the end of its # Nexus section, one that covers it is left alone", async () => {
    const values = baselineValues("anthropic");
    {
      const { dir, manifestPath, home } = project(buildManifestYaml(values));
      fs.writeFileSync(path.join(dir, ".gitignore"), buildGitignore());
      await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall().install, home });
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), buildGitignore({ browser: true }));
    }
    {
      const { dir, manifestPath, home } = project(buildManifestYaml(values));
      fs.writeFileSync(path.join(dir, ".gitignore"), "dist\n.tool-browser\n");
      await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall().install, home });
      assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "dist\n.tool-browser\n");
    }
  });

  test("a local/tool-browser counts as declared: already, nothing installed, nothing written", async () => {
    const base = buildManifestYaml(baselineValues("anthropic"));
    const text = base.replace("\ncapabilities:\n", `  - name: local/tool-browser\n    runtime: tool\n    version: "0.2.0"\n\ncapabilities:\n`);
    const { dir, manifestPath, home } = project(text);
    const { install, calls } = fakeInstall();
    assert.deepEqual(await addBrowserToProject(manifestPath, found("/t"), { installArtifact: install, home }), { kind: "already" });
    assert.equal(calls.length, 0);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), text);
    assert.equal(fs.existsSync(path.join(dir, ".gitignore")), false);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
  });

  test("a write that fails puts murmur.yaml, instructions.md, .gitignore, the lock and the link back", async () => {
    const values = baselineValues("anthropic");
    const text = buildManifestYaml(values);
    const instructions = buildInstructionsMd(values);
    const { dir, manifestPath, home } = project(text, instructions);
    const lockBefore = "lock_version: 3\nartifacts:\n- name: murmur/tool-read\n  resolved_version: 0.1.0\n";
    fs.writeFileSync(path.join(dir, "murmur.lock"), lockBefore);
    // A read-only .gitignore: the manifest and instructions are written first, then the
    // .gitignore write fails.
    fs.writeFileSync(path.join(dir, ".gitignore"), "dist\n");
    fs.chmodSync(path.join(dir, ".gitignore"), 0o444);
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall().install, home });
    assert.equal(result.kind, "failed");
    assert.ok(result.kind === "failed" && result.warning.title === "Browser tool not added", JSON.stringify(result));
    assert.equal(fs.readFileSync(manifestPath, "utf8"), text);
    assert.equal(fs.readFileSync(path.join(dir, "instructions.md"), "utf8"), instructions);
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "dist\n");
    assert.equal(fs.readFileSync(path.join(dir, "murmur.lock"), "utf8"), lockBefore);
    assert.equal(isLink(path.join(nexusBinDir(home), "chromium")), false);
  });

  test("already declared: nothing installed or written", async () => {
    const text = buildManifestYaml({ ...baselineValues("anthropic"), browser: LINUX_BROWSER });
    const { manifestPath, home } = project(text);
    const { install, calls } = fakeInstall();
    assert.deepEqual(await addBrowserToProject(manifestPath, found("/t"), { installArtifact: install, home }), { kind: "already" });
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
  });

  test("refused before anything else when the manifest cannot take the splice", async () => {
    const text = `name: x\nartifacts: []\n`;
    const { dir, manifestPath, home } = project(text);
    const { install, calls } = fakeInstall();
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: install, home });
    assert.equal(result.kind, "refused");
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(path.join(home, ".nexus")), false);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), text);
    assert.equal(fs.existsSync(path.join(dir, "murmur.lock")), false);
  });

  test("failed install: the link it created is removed, nothing written, a warning back", async () => {
    const values = baselineValues("anthropic");
    const text = buildManifestYaml(values);
    const { manifestPath, home } = project(text, buildInstructionsMd(values));
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall({ fail: "error: no fit\n" }).install, home });
    assert.equal(result.kind, "failed");
    assert.ok(result.kind === "failed" && result.warning.title === "Browser tool not added");
    assert.equal(isLink(path.join(nexusBinDir(home), "chromium")), false);
    assert.equal(fs.readFileSync(manifestPath, "utf8"), text);
    assert.equal(fs.existsSync(path.join(path.dirname(manifestPath), ".gitignore")), false);
  });

  test("a .gitignore that cannot be read is left alone, and the add still succeeds", async () => {
    const { dir, manifestPath, home } = project(buildManifestYaml(baselineValues("anthropic")));
    fs.mkdirSync(path.join(dir, ".gitignore"));
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall().install, home });
    assert.equal(result.kind, "added");
    assert.ok(fs.statSync(path.join(dir, ".gitignore")).isDirectory());
  });

  test("a failed add leaves an existing .gitignore byte-identical", async () => {
    const { dir, manifestPath, home } = project(buildManifestYaml(baselineValues("anthropic")));
    fs.writeFileSync(path.join(dir, ".gitignore"), "dist\n");
    await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall({ fail: "error[E-REG-012]: native\n" }).install, home });
    assert.equal(fs.readFileSync(path.join(dir, ".gitignore"), "utf8"), "dist\n");
  });

  test("a link already in place before is kept on failure", async () => {
    const { manifestPath, home } = project(buildManifestYaml(baselineValues("anthropic")));
    placeBrowserLink({ name: "chromium", target: "/t" }, home);
    await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall({ spawn: "ENOENT" }).install, home });
    assert.equal(fs.readlinkSync(path.join(nexusBinDir(home), "chromium")), "/t");
  });

  test("a link refusal fails without installing", async () => {
    const { manifestPath, home } = project(buildManifestYaml(baselineValues("anthropic")));
    fs.mkdirSync(nexusBinDir(home), { recursive: true });
    fs.writeFileSync(path.join(nexusBinDir(home), "chromium"), "mine");
    const { install, calls } = fakeInstall();
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: install, home });
    assert.equal(result.kind, "failed");
    assert.equal(calls.length, 0);
  });

  test("a splice that refuses after the install takes the lock entry and the link back out", async () => {
    const text = buildManifestYaml(baselineValues("anthropic"));
    const { dir, manifestPath, home } = project(text);
    const lockBefore = "lock_version: 3\nartifacts:\n- name: murmur/tool-read\n  resolved_version: 0.1.0\n";
    fs.writeFileSync(path.join(dir, "murmur.lock"), lockBefore);
    // The placeholder dry run passes; the pinned version written into the entry
    // (`version: """`) does not parse, so the read-back refuses the real splice.
    const result = await addBrowserToProject(manifestPath, found("/t"), { installArtifact: fakeInstall({ version: '"' }).install, home });
    assert.equal(result.kind, "refused");
    assert.equal(fs.readFileSync(manifestPath, "utf8"), text);
    assert.equal(fs.readFileSync(path.join(dir, "murmur.lock"), "utf8"), lockBefore);
    assert.equal(isLink(path.join(nexusBinDir(home), "chromium")), false);
    assert.equal(fs.existsSync(path.join(dir, ".gitignore")), false);
  });
});
