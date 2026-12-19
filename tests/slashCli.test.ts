// `nexus slash ls`, run in-process against a temp HOME and project built here.
import { test, describe, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runSlashCli } from "../src/slashCli.js";
import { registerSlashProvider } from "../src/components/commandRegistry.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import type { NexusConfig } from "../src/config.js";

const roots: string[] = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true }); });

function write(file: string, text: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

function fixture(): { home: string; cwd: string; paths: Record<string, string> } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-slashcli-"));
  roots.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "repo");
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
  const paths = {
    demo: write(path.join(cwd, ".claude/skills/demo/SKILL.md"), "---\ndescription: Demo project skill\n---\nSay hello.\n"),
    dupClaude: write(path.join(home, ".claude/skills/dup/SKILL.md"), "---\ndescription: claude dup\n---\nx\n"),
    dupAgents: write(path.join(home, ".agents/skills/dup/SKILL.md"), "---\ndescription: agents dup\n---\nx\n"),
    userDemo: write(path.join(home, ".claude/skills/demo/SKILL.md"), "---\ndescription: User demo\n---\nx\n"),
  };
  return { home, cwd, paths };
}

async function run(argv: string[], fx: { home: string; cwd: string }, config: Partial<NexusConfig> = { agentsSkills: "on" }) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => { out += c; });
  stderr.on("data", (c) => { err += c; });
  const code = await runSlashCli(argv, { cwd: fx.cwd, home: fx.home, env: {}, config: { ...DEFAULT_CONFIG, ...config }, stdout, stderr });
  return { code, out, err };
}

describe("nexus slash ls", () => {
  test("a table of every entry with its path, then what each clashing name resolves to", async () => {
    const fx = fixture();
    const { code, out, err } = await run(["ls"], fx);
    assert.equal(code, 0);
    assert.equal(err, "");
    const lines = out.split("\n");
    assert.match(lines[0], /^ADDRESS\s+KIND\s+SOURCE\s+SCOPE\s+PATH$/);
    assert.match(out, /^\/help\s+built-in\s+nexus\s+built-in\s+-$/m);
    assert.match(out, new RegExp(`^/demo\\s+skill\\s+claude\\s+project\\s+${fx.paths.demo}$`, "m"));
    assert.match(out, new RegExp(`^-\\s+skill\\s+claude\\s+user\\s+${fx.paths.userDemo}$`, "m"), "a shadowed entry has no address");
    assert.match(out, new RegExp(`^/agents:dup\\s+skill\\s+agents\\s+user\\s+${fx.paths.dupAgents}$`, "m"));
    // Columns line up: every row's KIND starts where the header's does.
    const kindAt = lines[0].indexOf("KIND");
    for (const row of lines.slice(1, lines.indexOf(""))) assert.equal(row.slice(kindAt - 2, kindAt), "  ", row);

    assert.match(out, /\nclashing names:\n/);
    assert.match(out, /^  \/demo → \/claude:demo  \(claude, project\)$/m);
    assert.match(out, new RegExp(`^      shadowed ${fx.paths.userDemo}  \\(claude, user\\)$`, "m"));
    assert.match(out, /^  \/dup → \/claude:dup  \(claude, user\)$/m);
    assert.match(out, /^      also \/agents:dup  \(agents, user\)$/m);
  });

  test("--json is one document with entries, clashes and warnings", async () => {
    const fx = fixture();
    const { code, out } = await run(["ls", "--json"], fx);
    assert.equal(code, 0);
    const doc = JSON.parse(out);
    assert.deepEqual(Object.keys(doc), ["entries", "clashes", "warnings"]);
    const help = doc.entries.find((x: { name: string }) => x.name === "help");
    assert.deepEqual(help, {
      name: "help", address: "/help", addresses: ["/help"], kind: "built-in", source: "nexus", scope: "built-in",
      path: null, description: "List available commands", argumentHint: null, shadowedBy: null, unreachable: null,
    });
    const shadowed = doc.entries.find((x: { path: string | null }) => x.path === fx.paths.userDemo);
    assert.equal(shadowed.address, null);
    assert.deepEqual(shadowed.addresses, []);
    assert.equal(shadowed.shadowedBy, "/claude:demo");
    const dup = doc.clashes.find((c: { name: string }) => c.name === "dup");
    assert.deepEqual(dup, { name: "dup", resolvesTo: "/claude:dup", others: [{ address: "/agents:dup", source: "agents", scope: "user", path: fx.paths.dupAgents }] });
    assert.deepEqual(doc.warnings, []);
  });

  test("a provider of a new kind appears in both outputs and slots in by its rank", async () => {
    const fx = fixture();
    const unregister = registerSlashProvider({
      id: "fake-widgets",
      list: () => [{
        name: "dup", description: "a widget", kind: "widget", source: "fake", scope: "user", rank: 250,
        path: "/widgets/dup", run: () => {},
      }],
    });
    try {
      const text = await run(["ls"], fx);
      assert.match(text.out, /^\/fake:dup\s+widget\s+fake\s+user\s+\/widgets\/dup$/m);
      assert.match(text.out, /^  \/dup → \/claude:dup  \(claude, user\)\n      also \/fake:dup  \(fake, user\)\n      also \/agents:dup  \(agents, user\)$/m);

      const doc = JSON.parse((await run(["ls", "--json"], fx)).out);
      const dupOthers = doc.clashes.find((c: { name: string }) => c.name === "dup").others.map((o: { source: string }) => o.source);
      assert.deepEqual(dupOthers, ["fake", "agents"], "between claude (200) and agents (300)");
      assert.ok(doc.entries.some((x: { kind: string }) => x.kind === "widget"));
    } finally {
      unregister();
    }
    assert.doesNotMatch((await run(["ls"], fx)).out, /fake/);
  });

  test("an unreachable entry has no address, joins no clash, and is listed under not reachable by /: with its hint", async () => {
    const fx = fixture();
    const unregister = registerSlashProvider({
      id: "fake-unreachable",
      list: () => [
        {
          name: "dup", description: "a gadget", kind: "gadget", source: "fake", scope: "user", rank: 250,
          unreachable: { reason: "not wired up here", hint: "wire it up" }, run: () => assert.fail("never run"),
        },
        {
          name: "lonely", description: "a gadget", kind: "gadget", source: "fake", scope: "project", rank: 250,
          unreachable: { reason: "no hint for this one" }, run: () => assert.fail("never run"),
        },
      ],
    });
    try {
      const text = await run(["ls"], fx);
      assert.match(text.out, /^-\s+gadget\s+fake\s+user\s+-$/m);
      assert.doesNotMatch(text.out, /also .*fake/, "no clash names it");
      assert.ok(
        text.out.endsWith(
          "\nnot reachable by /:\n  lonely  (fake, project)  no hint for this one\n  dup  (fake, user)  not wired up here\n      wire it up\n",
        ),
        text.out,
      );

      const doc = JSON.parse((await run(["ls", "--json"], fx)).out);
      const dup = doc.entries.find((x: { kind: string; name: string }) => x.kind === "gadget" && x.name === "dup");
      assert.deepEqual(
        { address: dup.address, addresses: dup.addresses, unreachable: dup.unreachable },
        { address: null, addresses: [], unreachable: { reason: "not wired up here", hint: "wire it up" } },
      );
      const lonely = doc.entries.find((x: { name: string }) => x.name === "lonely");
      assert.deepEqual(lonely.unreachable, { reason: "no hint for this one", hint: null });
      assert.equal(doc.entries.find((x: { name: string }) => x.name === "help").unreachable, null);
      const dupClash = doc.clashes.find((c: { name: string }) => c.name === "dup");
      assert.ok(!dupClash.others.some((o: { source: string }) => o.source === "fake"));
    } finally {
      unregister();
    }
  });

  test("--manifest names the manifest whose skill artifacts are listed; a missing one lists none", async () => {
    const fx = fixture();
    for (const argv of [["ls", "--manifest", "nowhere/murmur.yaml"], ["ls", "-m", "/nowhere/murmur.yaml"], ["ls", "--manifest=x.yaml"]]) {
      const { code, err } = await run(argv, fx);
      assert.equal(code, 0, argv.join(" "));
      assert.equal(err, "");
    }
    const { code, err } = await run(["ls", "--manifest"], fx);
    assert.equal(code, 2);
    assert.match(err, /^nexus slash ls: --manifest needs a path\n/);
  });

  test("a broken file is one stderr line, and ls still succeeds", async () => {
    const fx = fixture();
    const broken = write(path.join(fx.home, ".claude/skills/broken/SKILL.md"), "---\nname: broken\n");
    const { code, out, err } = await run(["ls"], fx);
    assert.equal(code, 0);
    assert.equal(err, `nexus: skipped ${broken}: front block is not closed\n`);
    assert.match(out, /\/demo/);

    const json = await run(["ls", "--json"], fx);
    assert.deepEqual(JSON.parse(json.out).warnings, [{ path: broken, message: "front block is not closed" }]);
    assert.equal(json.err, `nexus: skipped ${broken}: front block is not closed\n`);
  });
});

describe("nexus slash usage", () => {
  test("no verb, or --help, prints usage and exits 0", async () => {
    const fx = fixture();
    for (const argv of [[], ["--help"]]) {
      const { code, out, err } = await run(argv, fx);
      assert.equal(code, 0);
      assert.match(out, /nexus slash ls \[--json\] \[--manifest <path>\]/);
      assert.equal(err, "");
    }
  });

  test("an unknown verb exits 2 naming it, with usage on stderr", async () => {
    const { code, out, err } = await run(["rm"], fixture());
    assert.equal(code, 2);
    assert.equal(out, "");
    assert.match(err, /^nexus slash: unknown command rm\n/);
    assert.match(err, /nexus slash ls \[--json\]/);
  });

  test("an unknown flag after ls exits 2 naming it", async () => {
    const { code, out, err } = await run(["ls", "--yaml"], fixture());
    assert.equal(code, 2);
    assert.equal(out, "");
    assert.match(err, /--yaml/);
  });
});
