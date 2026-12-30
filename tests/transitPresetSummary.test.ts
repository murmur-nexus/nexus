// b5adc4e3 S2 and S3: `murmur-summary.json` (src/transit/presetPackage/summary.ts). S2 holds a
// roster's `roster` object to mur's own roster summary byte for byte; S3 shows the summary is a
// function of the archive's files alone, lists one variant per value of a setting a member's
// source names, and leaves every template unfilled. 14b746ae: the stages in order, the parameters
// each template names and each script's purpose, all new keys: without them the document is the
// text nexus 0.8.0 makes of the same files.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { presetSummary, summaryJson } from "../src/transit/presetPackage/summary.js";
import { hasOlderMergeQueues } from "../src/transit/presetPackage/archive.js";
import { earlierSummary, priorSummary, queueEarlierSummary } from "./support/packedPreset.js";
import { listPackageFiles } from "../src/transit/presetPackage/files.js";

// The golden constants LEAD, LOCK and EXPECTED of mur's roster summary tests, copied from
// crates/murmur-artifact/src/roster_summary.rs at murmur 513dfe17 (#578). One change: LEAD's
// gateway reads `${{{ credential.review }}}` where mur's reads `${REVIEW_KEY}`, because a preset
// reads a key only through a credential it declares. The gateway is not in the summary, so the
// roster object is unchanged by it.
const LEAD = `name: lead-capsule
version: 0.3.0
runtime: capsule
execution: static
requires:
  mur: 0.18.0
artifacts:
  - name: ana/driver-anthropic
    version: 0.1.0
    runtime: driver
    gateway:
      endpoint: http://127.0.0.1:9
      api_key: \${{{ credential.review }}}
  - name: ana/tool-search
    version: 1.2.0
    runtime: tool
capabilities:
  network:
    allow: [localhost, api.example.com]
  shell:
    allow: [git]
inference:
  transport: http
  model: test-model
  driver:
    artifact: ana/driver-anthropic
`;

const LOCK = `lock_version: 3
artifacts:
  - name: ana/driver-anthropic
    resolved_version: 0.1.0
    sha256:
      any: 1111111111111111111111111111111111111111111111111111111111111111
    origin: operator
  - name: ana/tool-search
    resolved_version: 1.2.0
    sha256:
      any: 2222222222222222222222222222222222222222222222222222222222222222
    origin: operator
`;

const EXPECTED = `{
  "name": "roster-review",
  "requires": {
    "mur": "0.18.0",
    "nexus": "1.0.0"
  },
  "roster": {
    "members": [
      {
        "capsule": {
          "name": "lead-capsule",
          "version": "0.3.0"
        },
        "entry": true,
        "name": "lead",
        "overrides": {
          "effort": "high",
          "model": "big-model"
        },
        "permissions": {
          "network": {
            "allow": [
              "localhost",
              "api.example.com"
            ]
          },
          "shell": {
            "allow": [
              "git"
            ]
          }
        },
        "pins": [
          {
            "name": "ana/driver-anthropic",
            "sha256": "1111111111111111111111111111111111111111111111111111111111111111",
            "version": "0.1.0"
          },
          {
            "name": "ana/tool-search",
            "sha256": "2222222222222222222222222222222222222222222222222222222222222222",
            "version": "1.2.0"
          }
        ],
        "reads_lead": false,
        "requires": {
          "mur": "0.18.0"
        },
        "source": "capsules/lead"
      },
      {
        "entry": false,
        "name": "helper",
        "overrides": {},
        "published": {
          "name": "ana/helper-capsule",
          "version": "0.1.0"
        },
        "reads_lead": true
      }
    ],
    "reachability": "all"
  },
  "schema": 1,
  "type": "roster",
  "version": "0.1.0"
}
`;

const PRESET = `version: 2
name: "Review"
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Review
    executor:
      type: roster
      roster: { path: rosters/review }
      template: templates/briefing.md
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

function files(entries: Record<string, string>): Map<string, Buffer> {
  return new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v, "utf8")]));
}

test("S2: a roster folder's roster object is mur's roster summary of it, byte for byte", () => {
  // mur's roster at the package root, as a roster folder of a preset: the lead's source climbs
  // back to the same capsules/lead.
  const summary = presetSummary(
    files({
      "package.yaml": 'format: 1\nname: preset-review\nversion: "0.1.0"\ncredentials:\n  - name: review\n    default: REVIEW_KEY\n',
      "preset.yaml": PRESET,
      "templates/briefing.md": "{{ card }}\n",
      "rosters/review/roster.yaml":
        "roster_version: 1\nmembers:\n  - name: lead\n    source: ../.././capsules/./lead\n    entry: true\n    model: big-model\n    effort: high\n  - name: helper\n    capsule: ana/helper-capsule\n    version: 0.1.0\n    reads_lead: true\nreachability: all\n",
      "capsules/lead/murmur.yaml": LEAD,
      "capsules/lead/murmur.lock": LOCK,
    }),
  );
  assert.ok(summary.ok, JSON.stringify(summary));
  const doc = JSON.parse(summary.text);
  assert.equal(doc.rosters.length, 1);
  assert.equal(doc.rosters[0].path, "rosters/review");
  assert.deepEqual(doc.rosters[0].stages, [{ stage: "Review", track: null }]);
  assert.equal(doc.rosters[0].variants.length, 1);
  assert.deepEqual(doc.rosters[0].variants[0].when, {});
  const expectedRoster = JSON.parse(EXPECTED).roster;
  // Serialized by the summary's own rule, then compared with mur's text of the same object.
  const ours = summaryJson(doc.rosters[0].variants[0].roster);
  const murs = `${JSON.stringify(expectedRoster, null, 2)}\n`;
  assert.equal(ours, murs);
  // mur's EXPECTED text, cut to its roster value and re-indented, is the same bytes.
  const block = EXPECTED.slice(EXPECTED.indexOf('  "roster": ') + '  "roster": '.length, EXPECTED.indexOf('  "schema"'));
  const cut = block.replace(/,\n$/, "\n").split("\n").map((l, i) => (i === 0 ? l : l.replace(/^ {2}/, ""))).join("\n");
  assert.equal(ours, cut);
});

const S3: Record<string, string> = {
  "package.yaml": `format: 1
name: preset-s3
version: "1.0.0"
parameters:
  - name: transport
    type: select
    question: "Which set?"
    options: [a, b]
    default: a
  - name: mem
    type: integer
    question: "Memory?"
    default: 1073741824
credentials:
  - name: key
    default: KEY
    when: { transport: b }
`,
  "preset.yaml": PRESET.replace("rosters/review", "rosters/build"),
  "templates/briefing.md": "{{ card }}\n",
  "rosters/build/roster.yaml": "roster_version: 1\nmembers:\n  - name: builder\n    source: ../../capsules/{{ param.transport }}/builder\n    entry: true\n",
  "capsules/a/builder/murmur.yaml": 'name: builder-a\nversion: "0.1.0"\nruntime: capsule\nartifacts:\n  - { name: ana/tool-read, runtime: tool, version: "0.6.0" }\ncapabilities:\n  resources:\n    cgroup_memory_bytes: "{{ param.mem }}"\n',
  "capsules/a/builder/murmur.lock": "lock_version: 3\nartifacts:\n  - name: ana/tool-read\n    resolved_version: 0.6.0\n    sha256: { any: aaaa }\n",
  "capsules/b/builder/murmur.yaml":
    'name: builder-b\nversion: "0.1.0"\nruntime: capsule\nartifacts:\n  - name: ana/driver-anthropic\n    runtime: driver\n    version: "0.2.0"\n    gateway: { endpoint: "https://example.com", api_key: "${{{ credential.key }}}" }\ncapabilities:\n  resources:\n    cgroup_memory_bytes: "{{ param.mem }}"\n',
  "capsules/b/builder/murmur.lock": "lock_version: 3\nartifacts:\n  - name: ana/driver-anthropic\n    resolved_version: 0.2.0\n    sha256: { any: bbbb }\n",
};

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-summary-test-")));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

/** The package S3 describes, copied into a fresh folder and read back as its files. */
function copyAndRead(name: string): Map<string, Buffer> {
  const dir = path.join(TMP, name);
  for (const [rel, text] of Object.entries(S3)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  const out = new Map<string, Buffer>([["package.yaml", fs.readFileSync(path.join(dir, "package.yaml"))]]);
  for (const f of listPackageFiles(dir).files) out.set(f.rel, f.bytes);
  return out;
}

test("S3: the summary is the files' alone, lists every variant and leaves templates unfilled", () => {
  const home = process.env.HOME;
  const first = presetSummary(copyAndRead("one"));
  let second;
  try {
    process.env.HOME = path.join(TMP, "other-home");
    process.env.KEY = "sk-secret-value";
    second = presetSummary(copyAndRead("two"));
  } finally {
    process.env.HOME = home;
    delete process.env.KEY;
  }
  assert.ok(first.ok, JSON.stringify(first));
  assert.ok(second.ok);
  assert.equal(first.text, second.text, "the same text under another HOME, environment and folder");
  // No absolute path: the only strings starting with / are the JSON pointers of `templated` and `templated_parameters`.
  assert.doesNotMatch(first.text.replace(/"templated": \[[^\]]*\]/g, "").replace(/"templated_parameters": \{[^}]*\}/g, ""), /"\//, "no absolute path");
  assert.doesNotMatch(first.text, new RegExp(TMP));
  assert.doesNotMatch(first.text, /sk-secret-value/);

  const doc = JSON.parse(first.text);
  assert.equal(doc.schema, 1);
  assert.equal(doc.type, "preset");
  assert.equal(doc.name, "preset-s3");
  assert.deepEqual(doc.credentials, [{ name: "key", default: "KEY", description: null, when: { transport: "b" } }]);
  const [roster] = doc.rosters;
  assert.deepEqual(
    roster.variants.map((v: { when: unknown }) => v.when),
    [{ transport: "a" }, { transport: "b" }],
  );
  assert.deepEqual(
    roster.variants.map((v: { roster: { members: { source: string }[] } }) => v.roster.members[0].source),
    ["capsules/a/builder", "capsules/b/builder"],
  );
  for (const v of roster.variants) {
    assert.deepEqual(v.templated, ["/members/0/permissions/resources/cgroup_memory_bytes"]);
    assert.deepEqual(v.templated_parameters, { "/members/0/permissions/resources/cgroup_memory_bytes": ["mem"] });
    assert.equal(v.roster.members[0].permissions.resources.cgroup_memory_bytes, "{{ param.mem }}");
  }
  assert.deepEqual(roster.variants[1].roster.members[0].pins, [{ name: "ana/driver-anthropic", sha256: "bbbb", version: "0.2.0" }]);
  // The settings, every key present, with the question the install asks.
  assert.deepEqual(doc.settings[0], {
    auto: null,
    contains: null,
    create: null,
    default: "a",
    default_from: null,
    exists: null,
    machine: false,
    max: null,
    min: null,
    name: "transport",
    options: ["a", "b"],
    pattern: null,
    question: "Which set?",
    system_packages: null,
    type: "select",
  });
  // Keys sorted at every depth.
  assert.equal(first.text, summaryJson(doc));
});

test("S3: a setting in a source path must declare its values, and the problem names the file and field", () => {
  const entries = { ...S3 };
  entries["package.yaml"] = S3["package.yaml"].replace("type: select\n    question: \"Which set?\"\n    options: [a, b]", 'type: text\n    question: "Which set?"');
  const summary = presetSummary(files(entries));
  assert.equal(summary.ok, false);
  assert.ok(
    (summary as { problems: string[] }).problems.includes(
      "rosters/build/roster.yaml: members[0].source: transport is used in a roster source path, so it must declare its values: make it a select",
    ),
    JSON.stringify(summary),
  );
});

/** The summary of S3's files with `stages` as the preset's stages (YAML list items) and `extra` files. */
function withStages(stages: string, extra: Record<string, string> = {}) {
  const summary = presetSummary(files({ ...S3, "preset.yaml": `version: 2\nname: "Kinds"\nstages:\n${stages}`, ...extra }));
  assert.ok(summary.ok, JSON.stringify(summary));
  return { doc: JSON.parse(summary.text), summary };
}

const ROSTER_RUN = "{ type: roster, roster: { path: rosters/build }, template: templates/briefing.md }";
const scriptRun = (more = "") => `{ type: script, purpose: "Runs it", apply: "true", reverse: "true"${more} }`;

test("14b746ae: each stage has its kind and what serves it, in the preset's order", () => {
  const { doc } = withStages(`  - { name: Start, executor: null, advance_on: manual }
  - { name: Work, executor: ${ROSTER_RUN} }
  - { name: Check, executor: ${scriptRun()} }
  - name: ByScript
    mode: branch
    default_track: quick
    tracks:
      - { name: slow, executor: { type: roster, roster: { path: ./rosters/build/roster.yaml }, template: templates/briefing.md } }
      - { name: quick, executor: ${scriptRun()} }
  - name: Both
    mode: fan_out
    tracks:
      - { name: a, executor: ${scriptRun()} }
      - { name: b, executor: ${ROSTER_RUN} }
  - name: Scripts
    mode: fan_out
    tracks: [{ name: a, executor: ${scriptRun()} }]
  - { name: Chosen, executor: { type: "{{ param.transport }}" } }
  - { name: Approve, executor: null, advance_on: manual }
  - { name: Done, executor: null, advance_on: manual }
`);
  const none = { roster: null, script: null, tracks: [] };
  const build = "rosters/build";
  assert.deepEqual(doc.stages, [
    { name: "Start", kind: "person", ...none },
    { name: "Work", kind: "roster", ...none, roster: build },
    { name: "Check", kind: "script", ...none, script: 0 },
    {
      name: "ByScript",
      kind: "script",
      ...none,
      tracks: [
        { name: "slow", kind: "roster", roster: build, script: null, default: false },
        { name: "quick", kind: "script", roster: null, script: 1, default: true },
      ],
    },
    {
      name: "Both",
      kind: "roster",
      ...none,
      tracks: [
        { name: "a", kind: "script", roster: null, script: 2, default: false },
        { name: "b", kind: "roster", roster: build, script: null, default: false },
      ],
    },
    { name: "Scripts", kind: "script", ...none, tracks: [{ name: "a", kind: "script", roster: null, script: 3, default: false }] },
    { name: "Chosen", kind: null, ...none },
    { name: "Approve", kind: "person", ...none },
    { name: "Done", kind: "resting", ...none },
  ]);
  assert.deepEqual(doc.rosters.map((r: { path: string }) => r.path), [build]);
  assert.deepEqual(doc.scripts.map((s: { stage: string }) => s.stage), ["Check", "ByScript", "Both", "Scripts"]);

  // The last stage rests only when nothing runs there.
  const ends = withStages(`  - { name: Work, executor: ${ROSTER_RUN} }\n  - { name: End, executor: ${scriptRun()} }\n`).doc;
  assert.deepEqual(ends.stages.map((s: { kind: string }) => s.kind), ["roster", "script"]);
});

test("14b746ae: templated_parameters names each template's parameters once, in order of first use, and earlierText has no new key", () => {
  const { doc, summary } = withStages(
    `  - { name: Work, executor: ${ROSTER_RUN} }
  - { name: Two, executor: { type: script, purpose: "For {{ param.mem }}", apply: "a {{ param.transport }} {{param.mem}} {{ param.transport }}", reverse: "say {{ card }}", timeout_secs: "{{ param.mem }}" } }
  - { name: Bare, executor: { type: script, apply: "true", reverse: "true" } }
`,
  );
  assert.deepEqual(doc.scripts[0].templated, ["/apply", "/purpose", "/reverse", "/timeout_secs"]);
  assert.deepEqual(doc.scripts[0].templated_parameters, { "/apply": ["transport", "mem"], "/purpose": ["mem"], "/reverse": [], "/timeout_secs": ["mem"] });
  assert.equal(doc.scripts[0].purpose, "For {{ param.mem }}", "as written");
  assert.equal(doc.scripts[1].purpose, null);
  assert.deepEqual([doc.scripts[1].templated, doc.scripts[1].templated_parameters], [[], {}]);
  const earlier = JSON.parse(summary.earlierText);
  assert.equal(Object.hasOwn(earlier, "stages"), false);
  assert.deepEqual(earlier.scripts[0].templated, ["/apply", "/reverse", "/timeout_secs"], "an earlier nexus reads no purpose");
  assert.doesNotMatch(summary.earlierText, /templated_parameters|purpose/);
});

test("a preset with a merge_queue stage packs: its commands are listed, and a preset without one has no such key", () => {
  const { doc, summary } = withStages(`  - { name: Work, executor: ${ROSTER_RUN} }
  - name: Land
    executor: { type: merge_queue, target: main, precheck: "git diff --quiet", check: "cargo nextest run {{ param.transport }}", timeout_secs: 1800, stack_dependencies: true }
    concurrency: 4
  - { name: Done, executor: null }
`);
  assert.deepEqual(doc.merge_queues, [
    {
      stage: "Land",
      track: null,
      target: "main",
      precheck: "git diff --quiet",
      check: "cargo nextest run {{ param.transport }}",
      timeout_secs: 1800,
      stack_dependencies: true,
      purpose: null,
      concurrency: 4,
      templated: ["/check"],
      templated_parameters: { "/check": ["transport"] },
    },
  ]);
  assert.deepEqual(doc.stages.map((s: { kind: string }) => s.kind), ["roster", "merge_queue", "resting"]);
  assert.deepEqual(doc.stages[1], { name: "Land", kind: "merge_queue", roster: null, script: null, tracks: [] });
  assert.doesNotMatch(summary.priorText, /merge_queues/);
  assert.doesNotMatch(summary.earlierText, /merge_queues/);
  const plain = withStages(`  - { name: Work, executor: ${ROSTER_RUN} }\n  - { name: Check, executor: ${scriptRun()} }\n`);
  assert.equal(Object.hasOwn(plain.doc, "merge_queues"), false);
});

test("a merge queue lists its purpose and its stage's concurrency, templates included, and the text of nexus 0.14.0 to 0.16.0 has neither", () => {
  const { doc, summary } = withStages(`  - { name: Work, executor: ${ROSTER_RUN} }
  - name: Land
    executor: { type: merge_queue, target: main, check: "cargo nextest run", purpose: "Tests each card on {{ param.transport }} and the cards ahead of it, then pushes it", timeout_secs: 1800 }
    concurrency: "{{ param.mem }}"
  - { name: Done, executor: null }
`);
  const [queue] = doc.merge_queues;
  assert.equal(queue.purpose, "Tests each card on {{ param.transport }} and the cards ahead of it, then pushes it", "as written");
  assert.equal(queue.concurrency, "{{ param.mem }}");
  assert.deepEqual(queue.templated, ["/concurrency", "/purpose"]);
  assert.deepEqual(queue.templated_parameters, { "/concurrency": ["mem"], "/purpose": ["transport"] });
  const older = JSON.parse(summary.queueEarlierText);
  assert.deepEqual(Object.keys(older.merge_queues[0]).filter((k) => k === "purpose" || k === "concurrency"), []);
  assert.equal(summary.queueEarlierText, queueEarlierSummary(summary.text));
  assert.notEqual(summary.queueEarlierText, summary.text);
  assert.match(summary.queueEarlierText, /"question"/, "an archive of nexus 0.12.0 or later carries the questions");
  assert.equal(hasOlderMergeQueues(summary.queueEarlierText), true, "the archive opens with the older text");
  assert.equal(hasOlderMergeQueues(summary.text), false);
  assert.equal(hasOlderMergeQueues(JSON.stringify({ merge_queues: [] })), false);
  assert.equal(hasOlderMergeQueues("not json"), false);
  const none = withStages(`  - { name: Work, executor: ${ROSTER_RUN} }\n  - { name: Check, executor: ${scriptRun()} }\n`).summary;
  assert.equal(none.queueEarlierText, none.text, "a preset without a queue has one text");
});

test("14b746ae: without the new keys the summary is the text nexus 0.8.0 makes of the same files", () => {
  const dir = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "packable");
  const read = new Map<string, Buffer>([["package.yaml", fs.readFileSync(path.join(dir, "package.yaml"))]]);
  for (const f of listPackageFiles(dir).files) read.set(f.rel, f.bytes);
  const summary = presetSummary(read);
  assert.ok(summary.ok, JSON.stringify(summary));
  // What nexus 0.8.0 packed from tests/fixtures/preset-packages/packable: pack it with that release again when the fixture changes.
  const packedBy080 = fs.readFileSync(path.resolve(import.meta.dirname, "fixtures", "preset-summary", "packable-0.8.0.json"), "utf8");
  assert.equal(summary.earlierText, packedBy080);
  assert.equal(earlierSummary(summary.text), packedBy080);
  // What nexus 0.9.0 to 0.11.0 made: the same text, and no setting asks its question.
  assert.equal(summary.priorText, priorSummary(summary.text));
  assert.doesNotMatch(summary.priorText, /"question"/);
  assert.match(summary.text, /"question"/);
  assert.equal(JSON.parse(summary.text).schema, 1);
});
