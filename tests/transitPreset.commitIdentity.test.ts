// f369557b: the preset's `commit_identity` key: its defaults, every refusal
// with its exact message and field, and the load warning for a manifest that
// merges through murmur/tool-github with a merge_trailer that disagrees.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { stringify } from "yaml";

import { GITHUB_TOOL_ARTIFACT } from "../src/artifactNames.js";
import { DEFAULT_COMMIT_IDENTITY, NEXUS_CO_AUTHOR } from "../src/transit/commitIdentity.js";
import { manifestGithubMerge } from "../src/transit/preset/manifest.js";
import { loadPresetText, PresetLoadError, type PresetIssue } from "../src/transit/preset/index.js";

const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-commit-identity-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.mkdirSync(path.join(dir, "templates"));
fs.writeFileSync(path.join(dir, "templates", "brief.md"), "{{card}}\n\n{{commit_identity}}\n");

const FILE = path.join(dir, "preset.yaml");
const NEXUS_LINE = "Co-authored-by: Nexus by Murmur <332479982+nexus-by-murmur@users.noreply.github.com>";
const UNSET = Symbol("unset");

function presetText(identity: unknown, stages?: Record<string, unknown>[]): string {
  const doc: Record<string, unknown> = {
    version: 2,
    name: "Identity",
    mode: "transit",
    ...(identity === UNSET ? {} : { commit_identity: identity }),
    stages: stages ?? [
      { name: "Build", executor: { type: "script", apply: "true", reverse: "true" }, advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ],
  };
  return stringify(doc);
}

async function load(identity: unknown, stages?: Record<string, unknown>[]) {
  return loadPresetText(presetText(identity, stages), { file: FILE, baseDir: dir });
}

async function refusals(identity: unknown): Promise<Array<{ field: string; message: string }>> {
  try {
    await load(identity);
  } catch (err) {
    assert.ok(err instanceof PresetLoadError, String(err));
    return err.issues.map((i) => ({ field: i.field, message: i.message }));
  }
  assert.fail("expected the preset to be refused");
}

const AUTHOR_MSG = (got: string) => `commit_identity.author must be "Name <email>", such as "Ada Lovelace <ada@example.com>"; got ${got}`;
const CO_MSG = (got: string) => `commit_identity.co_author must be "Name <email>" or false; got ${got}`;

// ── The setting ─────────────────────────────────────────────────────────────

test("absent and {} give the defaults; false switches it off", async () => {
  assert.deepEqual((await load(UNSET)).preset.commitIdentity, DEFAULT_COMMIT_IDENTITY);
  assert.deepEqual((await load({})).preset.commitIdentity, { enabled: true, author: null, coAuthor: NEXUS_CO_AUTHOR });
  assert.deepEqual((await load(false)).preset.commitIdentity, { enabled: false });
});

test("both strings are parsed; co_author: false drops the co-author; an omitted co_author is Nexus", async () => {
  assert.deepEqual((await load({ author: "Board Bot <bot@example.invalid>", co_author: "Helper <helper@example.invalid>" })).preset.commitIdentity, {
    enabled: true,
    author: { name: "Board Bot", email: "bot@example.invalid" },
    coAuthor: { name: "Helper", email: "helper@example.invalid" },
  });
  assert.deepEqual((await load({ co_author: false })).preset.commitIdentity, { enabled: true, author: null, coAuthor: null });
  assert.deepEqual((await load({ author: "Board Bot <bot@example.invalid>" })).preset.commitIdentity, {
    enabled: true,
    author: { name: "Board Bot", email: "bot@example.invalid" },
    coAuthor: NEXUS_CO_AUTHOR,
  });
});

// ── Refusals ────────────────────────────────────────────────────────────────

test("a value that is neither false nor a mapping is refused at commit_identity", async () => {
  for (const [value, got] of [
    [true, "true"],
    ["x", '"x"'],
    [3, "3"],
    [["a"], "a list"],
  ] as const) {
    assert.deepEqual(await refusals(value), [
      { field: "commit_identity", message: `commit_identity must be false or a mapping { author?, co_author? }; got ${got}` },
    ]);
  }
});

test("the empty key is refused with its own message", async () => {
  assert.deepEqual(await refusals(null), [
    { field: "commit_identity", message: "commit_identity is empty: leave the key out for the defaults, or write false to switch it off" },
  ]);
});

test("an unknown key is refused through the usual key check", async () => {
  assert.deepEqual(await refusals({ email: "a@b.c" }), [{ field: "commit_identity.email", message: 'unknown key "email" (allowed: author, co_author)' }]);
});

test("an author that is not a person is refused at commit_identity.author", async () => {
  for (const [value, got] of [
    [false, "false"],
    ["", '""'],
    ["no email", '"no email"'],
    ["A <a@b> extra", '"A <a@b> extra"'],
    ['Bad"Name <a@b.c>', '"Bad\\"Name <a@b.c>"'],
    ["A <a b@c.d>", '"A <a b@c.d>"'],
  ] as const) {
    assert.deepEqual(await refusals({ author: value }), [{ field: "commit_identity.author", message: AUTHOR_MSG(got) }], String(value));
  }
});

test("a co_author that is neither a person nor false is refused at commit_identity.co_author", async () => {
  assert.deepEqual(await refusals({ co_author: true }), [{ field: "commit_identity.co_author", message: CO_MSG("true") }]);
  assert.deepEqual(await refusals({ co_author: 3 }), [{ field: "commit_identity.co_author", message: CO_MSG("3") }]);
});

test("several problems in one preset are all reported", async () => {
  const byField = (a: { field: string }, b: { field: string }) => (a.field < b.field ? -1 : a.field > b.field ? 1 : 0);
  assert.deepEqual((await refusals({ author: "no email", co_author: 3, extra: 1 })).sort(byField), [
    { field: "commit_identity.author", message: AUTHOR_MSG('"no email"') },
    { field: "commit_identity.co_author", message: CO_MSG("3") },
    { field: "commit_identity.extra", message: 'unknown key "extra" (allowed: author, co_author)' },
  ]);
});

test("{{commit_identity}} is an allowed placeholder, and the unknown-placeholder text lists it after workspace", async () => {
  await load(UNSET, [
    { name: "Build", executor: { type: "roster", roster: { path: writeManifest("plain", null) }, template: "templates/brief.md" }, advance_on: "executor_success" },
    { name: "Done", executor: null, advance_on: "manual" },
  ]);
  fs.writeFileSync(path.join(dir, "templates", "bad.md"), "{{nope}}\n");
  try {
    await load(UNSET, [
      { name: "Build", executor: { type: "roster", roster: { path: "rosters/plain" }, template: "templates/bad.md" }, advance_on: "executor_success" },
      { name: "Done", executor: null, advance_on: "manual" },
    ]);
    assert.fail("expected a refusal");
  } catch (err) {
    assert.ok(err instanceof PresetLoadError);
    assert.ok(err.issues[0]!.message.endsWith(", stage_intent, notes, workspace, commit_identity)"), err.issues[0]!.message);
  }
});

// ── The tool-github merge_trailer warning ───────────────────────────────────

/**
 * Writes `capsules/<name>/murmur.yaml`, a capsule manifest with a tool-github entry carrying
 * `config` (none when null), and `rosters/<name>/roster.yaml`, whose one member runs it.
 * Returns the roster folder, relative to the preset.
 */
function writeManifest(name: string, config: Record<string, unknown> | null): string {
  const artifacts: Record<string, unknown>[] = [{ name: "murmur/tool-report", runtime: "tool", version: "0.9.0" }];
  if (config !== null) artifacts.push({ name: GITHUB_TOOL_ARTIFACT, runtime: "tool", version: "0.6.0", config });
  fs.mkdirSync(path.join(dir, "capsules", name), { recursive: true });
  fs.writeFileSync(manifestOf(name), stringify({ name: "local/agent", version: "0.1.0", inference: { model: "m" }, artifacts }));
  fs.mkdirSync(path.join(dir, "rosters", name), { recursive: true });
  fs.writeFileSync(path.join(dir, "rosters", name, "roster.yaml"), `roster_version: 1\nmembers:\n  - name: agent\n    source: ../../capsules/${name}\n    entry: true\n`);
  return `rosters/${name}`;
}

/** The manifest of roster folder `roster` (as `writeManifest` returned it), or of capsule `name`. */
function manifestOf(roster: string): string {
  return path.join(dir, "capsules", path.basename(roster), "murmur.yaml");
}

function rosterStages(roster: string, tracks = false): Record<string, unknown>[] {
  const executor = { type: "roster", roster: { path: roster }, template: "templates/brief.md" };
  const build = tracks
    ? {
        name: "Build",
        mode: "branch",
        default_track: "a",
        tracks: [
          { name: "a", executor },
          { name: "b", executor: { type: "script", apply: "true", reverse: "true" } },
        ],
        advance_on: "executor_success",
      }
    : { name: "Build", executor, advance_on: "executor_success" };
  return [build, { name: "Done", executor: null, advance_on: "manual" }];
}

async function mergeWarnings(identity: unknown, roster: string, tracks = false): Promise<PresetIssue[]> {
  return (await load(identity, rosterStages(roster, tracks))).warnings.filter((w) => w.field === "commit_identity");
}

test("manifestGithubMerge reads allow_merge and merge_trailer of the tool-github entry", () => {
  assert.equal(manifestGithubMerge("name: x\nartifacts: []\n"), null);
  assert.equal(manifestGithubMerge(":\n  - ["), null);
  const text = (config: Record<string, unknown>) => stringify({ artifacts: [{ name: GITHUB_TOOL_ARTIFACT, config }] });
  assert.deepEqual(manifestGithubMerge(text({ allow_merge: true, merge_trailer: "T" })), { allowMerge: true, mergeTrailer: "T" });
  assert.deepEqual(manifestGithubMerge(text({ allow_merge: "true", merge_trailer: "  " })), { allowMerge: false, mergeTrailer: null });
  assert.deepEqual(manifestGithubMerge(stringify({ artifacts: [{ name: GITHUB_TOOL_ARTIFACT }] })), { allowMerge: false, mergeTrailer: null });
});

test("a merging manifest with no merge_trailer warns, at the roster path line, naming the board's line", async () => {
  const m = writeManifest("no-trailer", { allow_merge: true });
  const text = presetText(UNSET, rosterStages(m));
  const [w, ...rest] = (await loadPresetText(text, { file: FILE, baseDir: dir })).warnings.filter((x) => x.field === "commit_identity");
  assert.deepEqual(rest, []);
  assert.equal(
    w!.message,
    `${manifestOf(m)} merges pull requests through murmur/tool-github with no merge_trailer, so its merge commits carry no Co-authored-by line; ` +
      `set merge_trailer: "${NEXUS_LINE}" on that entry`,
  );
  assert.equal(w!.stage, "Build");
  assert.equal(w!.track, undefined);
  assert.equal(w!.file, FILE);
  assert.equal(typeof w!.line, "number");
  const lines = text.split("\n");
  assert.ok(lines[w!.line! - 1]!.includes("path:"), lines[w!.line! - 1]);
});

test("a merging manifest with another merge_trailer warns, naming both; a track's names the track", async () => {
  const m = writeManifest("other-trailer", { allow_merge: true, merge_trailer: "Co-authored-by: Someone <s@example.invalid>" });
  const [w] = await mergeWarnings({ co_author: "Helper <helper@example.invalid>" }, m, true);
  assert.equal(
    w!.message,
    `${manifestOf(m)} adds merge_trailer "Co-authored-by: Someone <s@example.invalid>" when it merges through murmur/tool-github, ` +
      `not the board's co-author line "Co-authored-by: Helper <helper@example.invalid>" (commit_identity); ` +
      `set merge_trailer: "Co-authored-by: Helper <helper@example.invalid>" on that entry`,
  );
  assert.equal(w!.stage, "Build");
  assert.equal(w!.track, "a");
});

test("a merge_trailer with no board co-author warns, for false and for co_author: false", async () => {
  const m = writeManifest("stale-trailer", { allow_merge: true, merge_trailer: NEXUS_LINE });
  const expected = `${manifestOf(m)} still adds merge_trailer "${NEXUS_LINE}" when it merges through murmur/tool-github, though commit_identity sets no co-author`;
  assert.deepEqual((await mergeWarnings(false, m)).map((w) => w.message), [expected]);
  assert.deepEqual((await mergeWarnings({ co_author: false }, m)).map((w) => w.message), [expected]);
});

test("no warning for a matching trailer, for allow_merge false or absent, or with no trailer on either side", async () => {
  assert.deepEqual(await mergeWarnings(UNSET, writeManifest("match", { allow_merge: true, merge_trailer: NEXUS_LINE })), []);
  assert.deepEqual(await mergeWarnings(UNSET, writeManifest("no-merge", { allow_merge: false })), []);
  assert.deepEqual(await mergeWarnings(UNSET, writeManifest("absent", { repo: "o/r" })), []);
  assert.deepEqual(await mergeWarnings(false, writeManifest("none", { allow_merge: true })), []);
  assert.deepEqual(await mergeWarnings(UNSET, writeManifest("no-github", null)), []);
});
