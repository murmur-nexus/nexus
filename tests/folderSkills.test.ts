// The skills a person already has on the host, found by nexus rather than the
// capsule. Every fixture is a temp HOME and project built here; the real HOME is
// never read.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { folderSkillsProvider, folderSkillLocations, parseSkillFile, projectDirs } from "../src/folderSkills.js";
import { SlashRegistry, builtinSlashProvider } from "../src/components/commandRegistry.js";
import type { SlashEntry, SlashWarning } from "../src/components/commandRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { NexusConfig } from "../src/config.js";

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const skill = (description: string, extra = ""): string => `---\ndescription: ${description}\n${extra}---\nBody of ${description}.\n`;

interface Fixture {
  root: string;
  home: string;
  repo: string;
  cwd: string;
  brokenPath: string;
}

function fixture(): Fixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-skills-"));
  roots.push(root);
  const home = path.join(root, "home");
  write(path.join(home, ".claude/skills/hello/SKILL.md"), skill("Claude hello"));
  write(path.join(home, ".claude/commands/greet.md"), "# Greet someone\n\nGreet $ARGUMENTS warmly.\n");
  write(path.join(home, ".claude/skills/synced/synced-copy/SKILL.md"), skill("claude.ai synced copy"));
  write(path.join(home, ".claude/skills/hidden/SKILL.md"), skill("Model only", "user-invocable: false\n"));
  const brokenPath = write(path.join(home, ".claude/skills/broken/SKILL.md"), "---\nname: broken\ndescription: never closed\n");
  write(path.join(home, ".claude/skills/hinted/SKILL.md"), skill("Convert a file", "argument-hint: [filename] [format]\n"));
  write(path.join(home, ".claude/skills/folder-name/SKILL.md"), skill("Renamed", "name: renamed\n"));
  write(path.join(home, ".claude/skills/README.md"), "not a skill: a file directly in a folder location\n");
  write(path.join(home, ".agents/skills/agent-skill/SKILL.md"), skill("Agents skill"));
  write(path.join(home, ".codex/skills/codex-skill/SKILL.md"), skill("Codex skill"));
  write(path.join(home, ".pi/agent/skills/pi-skill/SKILL.md"), skill("pi skill"));
  write(path.join(home, ".pi/agent/prompts/pi-prompt.md"), "---\ndescription: pi prompt\n---\nDo it.\n");
  write(path.join(home, ".nexus/skills/nexus-skill/SKILL.md"), skill("nexus skill"));

  const outer = path.join(root, "outer");
  write(path.join(outer, ".claude/skills/above/SKILL.md"), skill("Above the repo root"));
  const repo = path.join(outer, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  write(path.join(repo, ".claude/skills/proj/SKILL.md"), skill("Claude project skill"));
  write(path.join(repo, ".claude/skills/review/SKILL.md"), skill("Farther review"));
  const cwd = path.join(repo, "sub");
  write(path.join(cwd, ".claude/skills/review/SKILL.md"), skill("Nearer review"));
  return { root, home, repo, cwd, brokenPath };
}

function scan(fx: Fixture, config: Partial<NexusConfig> = {}, env: NodeJS.ProcessEnv = {}): { entries: SlashEntry[]; warnings: SlashWarning[] } {
  const warnings: SlashWarning[] = [];
  const entries = folderSkillsProvider.list({
    cwd: fx.cwd, home: fx.home, env, config: { ...DEFAULT_CONFIG, ...config },
    warn: (p, message) => warnings.push({ path: p, message }),
  });
  return { entries, warnings };
}

const names = (entries: readonly SlashEntry[], source?: string): string[] =>
  entries.filter((e) => source === undefined || e.source === source).map((e) => e.name).sort();

describe("which folders are read", () => {
  test("by default: nexus's own folders and Claude Code's, nothing else", () => {
    const fx = fixture();
    const { entries } = scan(fx);
    assert.deepEqual([...new Set(entries.map((e) => e.source))].sort(), ["claude", "nexus"]);
    assert.deepEqual(names(entries, "nexus"), ["nexus-skill"]);
    assert.deepEqual(names(entries, "claude"), ["greet", "hello", "hinted", "proj", "renamed", "review", "review", "synced-copy"]);

    const registry = new SlashRegistry({ cwd: fx.cwd, home: fx.home, env: {}, config: DEFAULT_CONFIG }, [builtinSlashProvider, folderSkillsProvider]);
    assert.deepEqual([...new Set(registry.entries().map((e) => e.source))].sort(), ["claude", "nexus"], "built-ins are source nexus");
    assert.ok(registry.lookup("help"));
  });

  test("control: switching on .agents, Codex and pi adds their skills and prompts", () => {
    const fx = fixture();
    const { entries } = scan(fx, { agentsSkills: "on", codexSkills: "on", piSkills: "on" });
    assert.deepEqual(names(entries, "agents"), ["agent-skill"]);
    assert.deepEqual(names(entries, "codex"), ["codex-skill"]);
    assert.deepEqual(names(entries, "pi"), ["pi-prompt", "pi-skill"]);
  });

  test("Claude Code switched off drops its skills; nexus's own are always read", () => {
    const { entries } = scan(fixture(), { claudeSkills: "off" });
    assert.deepEqual(names(entries), ["nexus-skill"]);
  });

  test("CODEX_HOME redirects Codex", () => {
    const fx = fixture();
    const elsewhere = path.join(fx.root, "codex-elsewhere");
    write(path.join(elsewhere, "skills/redirected/SKILL.md"), skill("Redirected codex"));
    const { entries } = scan(fx, { codexSkills: "on" }, { CODEX_HOME: elsewhere });
    assert.deepEqual(names(entries, "codex"), ["redirected"]);
  });

  test("each entry is a skill with its source, scope, rank and absolute path", () => {
    const fx = fixture();
    const { entries } = scan(fx, { agentsSkills: "on", codexSkills: "on", piSkills: "on" });
    const hello = entries.find((e) => e.name === "hello")!;
    assert.equal(hello.kind, "skill");
    assert.equal(hello.scope, "user");
    assert.equal(hello.rank, 200);
    assert.equal(hello.path, path.join(fx.home, ".claude/skills/hello/SKILL.md"));
    assert.equal(entries.find((e) => e.name === "greet")!.path, path.join(fx.home, ".claude/commands/greet.md"));
    const ranks = Object.fromEntries(entries.map((e) => [e.source, e.rank]));
    assert.deepEqual(ranks, { nexus: 100, claude: 200, agents: 300, codex: 400, pi: 500 });
  });
});

describe("what a file says about itself", () => {
  test("user-invocable: false keeps a skill out of /", () => {
    assert.ok(!names(scan(fixture()).entries).includes("hidden"));
  });

  test("an unclosed front block is one warning naming the file, and the rest survive", () => {
    const fx = fixture();
    const { entries, warnings } = scan(fx);
    assert.deepEqual(warnings, [{ path: fx.brokenPath, message: "front block is not closed" }]);
    assert.ok(!names(entries).includes("broken"));
    assert.ok(names(entries).includes("hello"));
  });

  test("argument-hint: [filename] [format] is kept as written, with no warning", () => {
    const { entries, warnings } = scan(fixture());
    assert.equal(entries.find((e) => e.name === "hinted")!.argumentHint, "[filename] [format]");
    assert.ok(!warnings.some((w) => w.path.includes("hinted")));
  });

  test("the name defaults to the folder or file name, and a front-block name overrides it", () => {
    const { entries } = scan(fixture());
    assert.ok(names(entries).includes("hello"), "folder name");
    assert.ok(names(entries).includes("greet"), "file name without .md");
    assert.ok(names(entries).includes("renamed"));
    assert.ok(!names(entries).includes("folder-name"));
  });

  test("a command file with no front block takes its first line as the description", () => {
    const { entries } = scan(fixture());
    assert.equal(entries.find((e) => e.name === "greet")!.description, "Greet someone");
  });

  test("a link that leads nowhere is one warning, and the scan goes on", () => {
    const fx = fixture();
    fs.symlinkSync(path.join(fx.root, "missing"), path.join(fx.home, ".claude/skills/dangling"));
    const { entries, warnings } = scan(fx);
    assert.equal(warnings.filter((w) => w.path.endsWith("dangling")).length, 1);
    assert.ok(names(entries).includes("hello"));
  });

  test("a linked skill folder is followed", () => {
    const fx = fixture();
    write(path.join(fx.root, "kept/linked/SKILL.md"), skill("Linked"));
    fs.symlinkSync(path.join(fx.root, "kept/linked"), path.join(fx.home, ".claude/skills/linked"));
    assert.ok(names(scan(fx).entries).includes("linked"));
  });
});

describe("project folders", () => {
  test("stop at the repo root: a skill above it is absent", () => {
    const fx = fixture();
    assert.deepEqual(projectDirs(fx.cwd), [fx.cwd, fx.repo]);
    assert.ok(!names(scan(fx).entries).includes("above"));
  });

  test("outside any repo, only the working folder is read", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-norepo-"));
    roots.push(dir);
    const deep = path.join(dir, "a", "b");
    fs.mkdirSync(deep, { recursive: true });
    assert.deepEqual(projectDirs(deep), [deep]);
  });

  test("a .git file (a worktree) marks the root too", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-worktree-"));
    roots.push(dir);
    write(path.join(dir, ".git"), "gitdir: /elsewhere\n");
    const deep = path.join(dir, "x");
    fs.mkdirSync(deep);
    assert.deepEqual(projectDirs(deep), [deep, dir]);
  });

  test("the nearer folder shadows the farther one", () => {
    const fx = fixture();
    const registry = new SlashRegistry({ cwd: fx.cwd, home: fx.home, env: {}, config: DEFAULT_CONFIG }, [folderSkillsProvider]);
    const review = registry.lookup("review")!;
    assert.equal(review.description, "Nearer review");
    assert.equal(review.scope, "project");
    const farther = registry.entries().find((e) => e.description === "Farther review")!;
    assert.deepEqual(farther.addresses, []);
    assert.equal(farther.shadowedBy, "/claude:review");
  });

  test("locations: project nearest first, then user; a folder reached twice is listed once, as user", () => {
    const fx = fixture();
    const locations = folderSkillLocations({ cwd: fx.cwd, home: fx.home, env: {}, config: DEFAULT_CONFIG });
    const scopes = locations.map((l) => l.scope);
    assert.deepEqual(scopes, [...scopes].sort((a, b) => (a === b ? 0 : a === "project" ? -1 : 1)));
    assert.equal(locations[0].dir, path.join(fx.cwd, ".claude/skills"));

    // A session started in HOME reaches ~/.claude/skills both as project and as user.
    const atHome = folderSkillLocations({ cwd: fx.home, home: fx.home, env: {}, config: DEFAULT_CONFIG });
    const claudeSkills = atHome.filter((l) => l.dir === path.join(fx.home, ".claude/skills"));
    assert.deepEqual(claudeSkills.map((l) => l.scope), ["user"]);
  });
});

describe("parseSkillFile", () => {
  test("no front block: the fallback name and the first line, stripped of #s", () => {
    const r = parseSkillFile("\n\n## Review the diff\nmore\n", "review");
    assert.deepEqual(r, { ok: true, skill: { name: "review", description: "Review the diff", userInvocable: true, body: "\n\n## Review the diff\nmore\n" } });
  });

  test("a body description is cut to 200 characters", () => {
    const r = parseSkillFile("x".repeat(300), "long");
    assert.ok(r.ok && r.skill.description.length === 200);
  });

  test("front block fields, and the body after it", () => {
    const r = parseSkillFile("---\nname: tidy\ndescription: \"Tidy up\"\nargument-hint: '<path>'\ndisable-model-invocation: true\n---\nDo the tidy.\n", "x");
    assert.deepEqual(r, { ok: true, skill: { name: "tidy", description: "Tidy up", argumentHint: "<path>", userInvocable: true, body: "Do the tidy.\n" } });
  });

  test("a front block with no description falls back to the body", () => {
    const r = parseSkillFile("---\nname: tidy\n---\n# Tidy things\n", "x");
    assert.ok(r.ok);
    assert.equal(r.skill.description, "Tidy things");
  });

  test("an unclosed front block is refused", () => {
    assert.deepEqual(parseSkillFile("---\nname: x\n", "x"), { ok: false, reason: "front block is not closed" });
  });

  test("YAML that does not parse falls back to plain key: value lines", () => {
    const r = parseSkillFile("---\nname: conv\ndescription: Convert: a file\nargument-hint: [filename] [format]\n---\nbody\n", "x");
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.skill.name, "conv");
    assert.equal(r.skill.description, "Convert: a file");
    assert.equal(r.skill.argumentHint, "[filename] [format]");
  });

  test("a front block that is not a mapping is refused", () => {
    const r = parseSkillFile("---\n- one\n- two\n---\nbody\n", "x");
    assert.equal(r.ok, false);
  });

  test("a name that cannot be typed after / is refused, naming it", () => {
    const r = parseSkillFile("---\nname: two words\n---\nbody\n", "x");
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, /two words/);
    assert.equal(parseSkillFile("---\nname: a:b\n---\n", "x").ok, false);
    assert.equal(parseSkillFile("body", "-dash").ok, false);
  });

  test("user-invocable: false, \"false\", true, and anything else", () => {
    const inv = (v: string) => parseSkillFile(`---\nuser-invocable: ${v}\n---\nbody\n`, "x");
    assert.equal((inv("false") as { skill: { userInvocable: boolean } }).skill.userInvocable, false);
    assert.equal((inv('"false"') as { skill: { userInvocable: boolean } }).skill.userInvocable, false);
    assert.equal((inv("true") as { skill: { userInvocable: boolean } }).skill.userInvocable, true);
    assert.equal(inv("maybe").ok, false);
    assert.equal(inv("3").ok, false);
  });

  test("an empty front block is no fields at all", () => {
    const r = parseSkillFile("---\n---\nHello there\n", "greet");
    assert.ok(r.ok);
    assert.equal(r.skill.name, "greet");
    assert.equal(r.skill.description, "Hello there");
  });
});
