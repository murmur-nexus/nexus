// 607c272b S3: `{{ param.<name> }}` is filled in everywhere a package uses it and breaks
// nothing. In a YAML value the YAML library writes the new scalar, so any character is
// safe and the rest of the file stays byte for byte; in text (other files, YAML comments,
// block scalars) a value holding a quote, backslash, dollar, backtick or line break is
// refused, naming the parameter, the file and the line, and never escaped.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { parse as parseYaml } from "yaml";

import { runTransitCli } from "../src/transit/cli.js";
import {
  fillLine,
  fillNamedParameters,
  parameterPlaceholders,
  renderFile,
  renderPackageLayout,
  textOf,
  unknownParameterErrors,
  type SubstitutionValue,
} from "../src/transit/presetPackage/index.js";
import { installMurStub } from "./support/murStub.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preset-substitute-test-")));
const stub = installMurStub();
after(() => stub.restore());

const HOSTILE = 'a: b # c "d"';

function vals(entries: Record<string, string | boolean>): Map<string, SubstitutionValue> {
  return new Map(Object.entries(entries).map(([k, v]) => [k, { value: v, type: typeof v === "boolean" ? "boolean" : "text" }]));
}

function render(rel: string, text: string, values: Map<string, SubstitutionValue>) {
  const r = renderFile(rel, Buffer.from(text, "utf8"), values);
  return { text: r.bytes.toString("utf8"), packageErrors: r.packageErrors, refusals: r.refusals };
}

const YAML_VALUES = `# A file whose values alone use the parameter.
quoted: "{{ param.x }}"
plain: at:{{ param.x }}
around: "before {{ param.x }} after"
single: '{{param.x}}'
flow: { path: "{{ param.x }}", list_dir: true }   # a trailing comment
list:
  - "{{ param.x }}"
keep: "{{ card }} and {{ deliverables }}"
untouched: 42
`;

test("S3: every YAML value form is filled in and parses back to exactly the value, any character included", () => {
  for (const x of ["/srv/x", HOSTILE]) {
    const r = render("conf.yaml", YAML_VALUES, vals({ x }));
    assert.deepEqual([r.packageErrors, r.refusals], [[], []], x);
    const parsed = parseYaml(r.text);
    assert.deepEqual(parsed, {
      quoted: x,
      plain: `at:${x}`,
      around: `before ${x} after`,
      single: x,
      flow: { path: x, list_dir: true },
      list: [x],
      keep: "{{ card }} and {{ deliverables }}",
      untouched: 42,
    });
  }
});

test("S3: only the replaced scalars change; every other byte of the YAML file is the source's", () => {
  const r = render("conf.yaml", YAML_VALUES, vals({ x: "/srv/x" }));
  assert.equal(
    r.text,
    YAML_VALUES.replaceAll('"{{ param.x }}"', '"/srv/x"')
      .replace("at:{{ param.x }}", "at:/srv/x")
      .replace('"before {{ param.x }} after"', '"before /srv/x after"')
      .replace("'{{param.x}}'", "'/srv/x'"),
  );
  // With a value that needs quoting, the bytes around each scalar are still the source's.
  const hostile = render("conf.yaml", YAML_VALUES, vals({ x: HOSTILE }));
  const lines = hostile.text.split("\n");
  const source = YAML_VALUES.split("\n");
  assert.equal(lines.length, source.length);
  assert.equal(lines[0], source[0]);
  assert.equal(lines[5].endsWith("list_dir: true }   # a trailing comment"), true, lines[5]);
  assert.equal(lines[8], source[8]);
  assert.equal(lines[9], source[9]);
});

test("S3: a scalar that is exactly one boolean placeholder becomes a YAML boolean; with text around it, a string", () => {
  const r = render("m.yaml", 'allow_merge: "{{ param.allow_merge }}"   # comment\nlabel: "merge={{ param.allow_merge }}"\n', vals({ allow_merge: true }));
  assert.equal(r.text, 'allow_merge: true   # comment\nlabel: "merge=true"\n');
  assert.deepEqual(parseYaml(r.text), { allow_merge: true, label: "merge=true" });
  const off = render("m.yaml", 'allow_merge: "{{ param.allow_merge }}"\n', vals({ allow_merge: false }));
  assert.equal(parseYaml(off.text).allow_merge, false);
  // A text value that looks like a boolean or a number stays a string.
  const t = render("m.yaml", 'a: "{{ param.x }}"\nb: "{{ param.n }}"\n', vals({ x: "true", n: "8" }));
  assert.deepEqual(parseYaml(t.text), { a: "true", b: "8" });
});

test("S3: a YAML comment and a block scalar are spliced as text", () => {
  const src = "# lands at {{ param.x }}\napply: |\n  run {{ param.x }} now\nk: v\n";
  const r = render("p.yaml", src, vals({ x: "/srv/x" }));
  assert.deepEqual([r.packageErrors, r.refusals], [[], []]);
  assert.equal(r.text, "# lands at /srv/x\napply: |\n  run /srv/x now\nk: v\n");
  assert.deepEqual(parseYaml(r.text), { apply: "run /srv/x now\n", k: "v" });
});

test("S3: Markdown and shell files are spliced as text", () => {
  const md = render("notes.md", "# Notes\n\nCommit as {{ param.x }}; keep {{ card }}.\n", vals({ x: "/srv/x" }));
  assert.equal(md.text, "# Notes\n\nCommit as /srv/x; keep {{ card }}.\n");
  const sh = render("go.sh", '#!/bin/sh\nDIR="{{ param.x }}"\necho "$DIR"\n', vals({ x: "/srv/x" }));
  assert.equal(sh.text, '#!/bin/sh\nDIR="/srv/x"\necho "$DIR"\n');
});

test("S3: the text rule refuses a quote, backslash, dollar, backtick, NUL or line break, naming parameter, file and line", () => {
  const cases: [string, string][] = [
    ['a"b', '"'],
    ["a'b", "'"],
    ["a\\b", "\\"],
    ["a$b", "$"],
    ["a`b", "`"],
    ["a\nb", "a line break"],
    ["a\0b", "a NUL"],
  ];
  for (const [value, held] of cases) {
    const r = render("scripts/board.conf", "# settings\n\nEMAIL={{ param.git_email }}\n", vals({ git_email: value }));
    assert.deepEqual(r.refusals, [
      `parameter git_email: its value holds ${held} and lands in scripts/board.conf line 3 as text; ` +
        "a value written into a script or text file may not hold a quote, backslash, dollar, backtick or line break",
    ]);
  }
  // In YAML, the same characters are fine in a value and refused in a comment or block scalar.
  const yaml = render("p.yaml", 'v: "{{ param.x }}"\n# {{ param.x }}\nrun: |\n  x {{ param.x }}\n', vals({ x: 'say "hi"' }));
  assert.equal(yaml.refusals.length, 2);
  assert.match(yaml.refusals[0], /parameter x: its value holds " and lands in p\.yaml line 2 in a comment, as text/);
  assert.match(yaml.refusals[1], /parameter x: its value holds " and lands in p\.yaml line 4 inside a block scalar, as text/);
});

test("S3: unknown parameters, a placeholder in a key, and a YAML file that does not parse are package errors with file and line", () => {
  assert.deepEqual(render("a.md", "x\n{{ param.typo }}\n", vals({ x: "1" })).packageErrors, ["a.md line 2: {{ param.typo }} names no parameter the package declares"]);
  assert.match(render("k.yaml", 'a: 1\n"{{ param.x }}": 2\n', vals({ x: "1" })).packageErrors[0], /^k\.yaml line 2: \{\{ param\.x \}\} stands in a mapping key/);
  assert.match(render("k.yaml", "a: 1\nb: {{ param.x }}\n", vals({ x: "1" })).packageErrors[0], /^k\.yaml line 2: .*a parameter may stand only in a value: write "\{\{ param\.x \}\}"/);
  assert.match(render("bad.yaml", 'a: "{{ param.x }}"\n  b: [\n', vals({ x: "1" })).packageErrors[0], /^bad\.yaml line \d+: does not parse as YAML before substitution/);
  const files = [{ rel: "one.md", bytes: Buffer.from("{{ param.a }} {{ param.zz }}\n") }];
  assert.deepEqual(unknownParameterErrors(files, new Set(["a"])), ["one.md line 1: {{ param.zz }} names no parameter the package declares"]);
});

test("S3: a file holding a NUL or invalid UTF-8 is copied byte for byte and never searched", () => {
  const binary = Buffer.concat([Buffer.from("{{ param.x }}"), Buffer.from([0, 1, 2])]);
  assert.equal(textOf(binary), null);
  assert.ok(renderFile("blob.bin", binary, vals({ x: "y" })).bytes.equals(binary));
  const latin1 = Buffer.from([0x7b, 0x7b, 0x20, 0xe9, 0x20, 0x7d, 0x7d]);
  assert.ok(renderFile("old.txt", latin1, vals({})).bytes.equals(latin1));
});

test("S3: spaces inside the braces are optional, and other {{ … }} stay", () => {
  const r = render("t.md", "{{param.x}} {{  param.x  }} {{ x }} {{ card }} {{ deliverables.plan }}\n", vals({ x: "v" }));
  assert.equal(r.text, "v v {{ x }} {{ card }} {{ deliverables.plan }}\n");
  assert.equal(fillLine('token on {{ param.x }} "quoted" $ok', vals({ x: "o/n" })), 'token on o/n "quoted" $ok');
});

// c1a4b55f: `{{ credential.<name> }}` becomes the bare variable name, under the same scalar,
// key and comment rules, and the three-argument calls behave as before.
const creds = (entries: Record<string, string>) => new Map(Object.entries(entries));

function renderWith(rel: string, text: string, values: Map<string, SubstitutionValue>, credentials: Map<string, string>) {
  const r = renderFile(rel, Buffer.from(text, "utf8"), values, credentials);
  return { text: r.bytes.toString("utf8"), packageErrors: r.packageErrors, refusals: r.refusals };
}

test("c1a4b55f: a credential renders as its variable name: ${{{ credential.x }}} in a plain scalar, quoted, block, comment and text", () => {
  const forge = creds({ github: "GITHUB_TOKEN_FORGE" });
  const yaml = `gateway:
  api_key: \${{{ credential.github }}}
  quoted: "{{ credential.github }}"
  mixed: "{{ param.x }}:{{ credential.github }}"   # reads {{ credential.github }}
  script: |
    echo "$\{{{ credential.github }}}"
`;
  const r = renderWith("m.yaml", yaml, vals({ x: "o/n" }), forge);
  assert.deepEqual([r.packageErrors, r.refusals], [[], []]);
  assert.equal(
    r.text,
    `gateway:
  api_key: \${GITHUB_TOKEN_FORGE}
  quoted: "GITHUB_TOKEN_FORGE"
  mixed: "o/n:GITHUB_TOKEN_FORGE"   # reads GITHUB_TOKEN_FORGE
  script: |
    echo "$\{GITHUB_TOKEN_FORGE}"
`,
  );
  const parsed = parseYaml(r.text) as { gateway: Record<string, string> };
  assert.equal(parsed.gateway.api_key, "${GITHUB_TOKEN_FORGE}");
  assert.equal(parsed.gateway.quoted, "GITHUB_TOKEN_FORGE");
  // A credential named TRUE is still text.
  assert.equal(parseYaml(renderWith("b.yaml", 'v: "{{ credential.t }}"\n', vals({}), creds({ t: "TRUE" })).text).v, "TRUE");
  assert.equal(renderWith("env.sh", "export T={{ credential.github }}\n", vals({}), forge).text, "export T=GITHUB_TOKEN_FORGE\n");
  // The default spelling gives the byte-for-byte literal an older package wrote.
  assert.equal(renderWith("m.yaml", "api_key: ${{{ credential.github }}}\n", vals({}), creds({ github: "GITHUB_TOKEN" })).text, "api_key: ${GITHUB_TOKEN}\n");
});

test("c1a4b55f: a credential in a key or outside a scalar, or naming nothing declared, is a package error", () => {
  const gh = creds({ github: "GITHUB_TOKEN" });
  assert.match(renderWith("k.yaml", 'a: 1\n"{{ credential.github }}": 2\n', vals({}), gh).packageErrors[0], /^k\.yaml line 2: \{\{ credential\.github \}\} stands in a mapping key/);
  assert.match(
    renderWith("k.yaml", "a: 1\nb: {{ credential.github }}\n", vals({}), gh).packageErrors[0],
    /^k\.yaml line 2: \{\{ credential\.github \}\} stands outside any scalar value .*: write "\{\{ credential\.github \}\}"/,
  );
  assert.deepEqual(renderWith("a.md", "x\n{{ credential.gitlab }}\n", vals({}), gh).packageErrors, ["a.md line 2: {{ credential.gitlab }} names no credential the package declares"]);
  // With no credentials map, a credential placeholder names nothing declared.
  assert.deepEqual(render("a.md", "{{ credential.github }}\n", vals({})).packageErrors, ["a.md line 1: {{ credential.github }} names no credential the package declares"]);
  const files = [{ rel: "one.md", bytes: Buffer.from("{{ param.a }} {{ credential.gh }} {{ credential.zz }} {{ param.zz }}\n") }];
  assert.deepEqual(unknownParameterErrors(files, new Set(["a"]), new Set(["gh"])), [
    "one.md line 1: {{ credential.zz }} names no credential the package declares",
    "one.md line 1: {{ param.zz }} names no parameter the package declares",
  ]);
  assert.deepEqual(unknownParameterErrors([{ rel: "p.md", bytes: Buffer.from("{{ param.a }}\n") }], new Set(["a"])), []);
});

test("c1a4b55f: fillLine fills both namespaces and leaves an unknown one as written; the old calls are unchanged", () => {
  assert.equal(
    fillLine("mur config set -g credentials.{{ credential.github }} <for {{ param.x }}> {{ credential.none }}", vals({ x: "o/n" }), creds({ github: "GITHUB_TOKEN" })),
    "mur config set -g credentials.GITHUB_TOKEN <for o/n> {{ credential.none }}",
  );
  assert.equal(fillLine("{{ param.x }} {{ credential.github }}", vals({ x: "o/n" })), "o/n {{ credential.github }}");
  assert.equal(render("t.md", "{{ param.x }}\n", vals({ x: "v" })).text, "v\n");
});

// The same through the command: a package with the parameter in every place, installed
// with a plain path, with the hostile value, and the YAML-only variant with the hostile value.
const PRESET = `version: 2
name: "Substitute"
# preset comment {{ param.x }}
stages:
  - name: Backlog
    executor: null
    advance_on: manual
  - name: Work
    executor:
      type: script
      apply: |
        echo {{ param.x }}
      reverse: "true"
    advance_on: executor_success
  - name: Done
    executor: null
    advance_on: manual
`;

function makePackage(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(TMP, "pkg-"));
  fs.writeFileSync(path.join(dir, "package.yaml"), 'format: 1\nname: subst\nversion: "1.0.0"\nparameters:\n  - { name: x, type: text, question: "X?" }\n');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

async function install(pkg: string, x: string): Promise<{ code: number; out: string; err: string; project: string }> {
  const project = fs.mkdtempSync(path.join(TMP, "project-"));
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const code = await runTransitCli(["preset", "install", pkg, "--project", project, "--yes", "--no-install", "--set", `x=${x}`], {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
  });
  return { code, out, err, project };
}

const FULL = {
  "preset.yaml": PRESET,
  "conf.yaml": YAML_VALUES,
  "notes.md": "Read {{ param.x }} first.\n",
  "scripts/go.sh": '#!/bin/sh\nexec ls "{{ param.x }}"\n',
};

test("S3: through the command, /srv/x lands everywhere; the hostile value installs the YAML-only package and refuses the full one", async () => {
  const full = makePackage(FULL);
  const ok = await install(full, "/srv/x");
  assert.equal(ok.code, 0, `${ok.out}\n${ok.err}`);
  const t = (...rel: string[]) => fs.readFileSync(path.join(ok.project, ".nexus", "transit", ...rel), "utf8");
  assert.match(t("preset.yaml"), /# preset comment \/srv\/x/);
  assert.match(t("preset.yaml"), /echo \/srv\/x/);
  assert.equal(parseYaml(t("conf.yaml")).quoted, "/srv/x");
  assert.equal(t("notes.md"), "Read /srv/x first.\n");
  assert.equal(t("scripts/go.sh"), '#!/bin/sh\nexec ls "/srv/x"\n');

  const yamlOnly = makePackage({ "preset.yaml": PRESET.replace("# preset comment {{ param.x }}\n", "").replace("echo {{ param.x }}", "echo hi"), "conf.yaml": YAML_VALUES.replace("{{ card }} and {{ deliverables }}", "kept") });
  const hostileOk = await install(yamlOnly, HOSTILE);
  assert.equal(hostileOk.code, 0, `${hostileOk.out}\n${hostileOk.err}`);
  const conf = parseYaml(fs.readFileSync(path.join(hostileOk.project, ".nexus", "transit", "conf.yaml"), "utf8"));
  assert.equal(conf.quoted, HOSTILE);
  assert.equal(conf.flow.path, HOSTILE);
  assert.equal(conf.around, `before ${HOSTILE} after`);

  const refused = await install(full, HOSTILE);
  assert.equal(refused.code, 1);
  for (const where of ["preset.yaml line 3 in a comment", "preset.yaml line 12 inside a block scalar", "notes.md line 1 as text", "scripts/go.sh line 2 as text"]) {
    assert.ok(refused.err.includes(`parameter x: its value holds " and lands in ${where}`), `${where}\n${refused.err}`);
  }
  assert.match(refused.err, /nothing was written/);
  assert.equal(fs.existsSync(path.join(refused.project, ".nexus")), false);
});

test("3ff5c639: leave keeps each named parameter's placeholder exactly as written, and is not unknown", () => {
  const values = new Map<string, SubstitutionValue>([
    ["x", { value: "/srv/x", type: "path" }],
    ["repo", { value: "o/n", type: "text" }],
    ["merge", { value: true, type: "boolean" }],
  ]);
  const yaml = [
    "# a comment {{ param.x }} and {{ param.repo }}",
    'only: "{{ param.x }}/work"',
    "single: '{{param.x}}'",
    "plain: at:{{ param.x }}",
    'mixed: "{{ param.repo }} at {{ param.x }}"',
    "flow: { root: \"{{ param.x }}\", merge: \"{{ param.merge }}\" }",
    "block: |",
    "  Read {{ param.x }}/bundles for {{ param.repo }}.",
    "",
  ].join("\n");
  const r = renderFile("conf.yaml", Buffer.from(yaml), values, new Map(), { leave: new Set(["x"]) });
  assert.deepEqual(r.packageErrors, []);
  assert.deepEqual(r.refusals, []);
  const out = r.bytes.toString("utf8");
  assert.deepEqual(out.split("\n"), [
    "# a comment {{ param.x }} and o/n",
    'only: "{{ param.x }}/work"',
    "single: '{{param.x}}'",
    "plain: at:{{ param.x }}",
    'mixed: "o/n at {{ param.x }}"',
    'flow: { root: "{{ param.x }}", merge: true }',
    "block: |",
    "  Read {{ param.x }}/bundles for o/n.",
    "",
  ]);

  // Only left placeholders: the bytes are the input's, YAML or text; a value the text rule would refuse is never checked.
  const onlyLeft = 'a: "{{ param.x }}"\nb: \'{{param.x}}\'   # {{ param.x }}\n';
  const hostile = new Map<string, SubstitutionValue>([["x", { value: 'it"s', type: "path" }]]);
  assert.equal(renderFile("a.yaml", Buffer.from(onlyLeft), hostile, new Map(), { leave: new Set(["x"]) }).bytes.toString(), onlyLeft);
  const sh = 'DIR="{{ param.x }}"\n';
  const t = renderFile("machine.conf", Buffer.from(sh), hostile, new Map(), { leave: new Set(["x"]) });
  assert.deepEqual([t.bytes.toString(), t.packageErrors, t.refusals], [sh, [], []]);

  // A left name need not be declared; an unknown one that is not left still is an error.
  const unknown = renderFile("a.md", Buffer.from("{{ param.gone }} {{ param.nope }}"), values, new Map(), { leave: new Set(["gone"]) });
  assert.deepEqual(unknown.packageErrors, ["a.md line 1: {{ param.nope }} names no parameter the package declares"]);

  // Without leave, nothing changes.
  assert.equal(render("conf.yaml", yaml, values).text.includes("{{ param."), false);
  assert.deepEqual(parameterPlaceholders(Buffer.from(yaml)), ["x", "repo", "merge"]);
});

test("3ff5c639: fillNamedParameters fills only the parameters it is given and leaves every other {{ … }}", () => {
  const text = 'root: "{{ param.x }}/w"\nkeep: "{{ param.y }}"\ncred: ${{{ credential.c }}}\nnote: |\n  {{ param.x }} {{ card }}\n';
  const r = fillNamedParameters("preset.yaml", Buffer.from(text), new Map([["x", { value: "/a b", type: "path" }]]));
  assert.deepEqual(r.packageErrors, []);
  assert.equal(r.bytes.toString(), 'root: "/a b/w"\nkeep: "{{ param.y }}"\ncred: ${{{ credential.c }}}\nnote: |\n  /a b {{ card }}\n');
});

test("3ff5c639: renderPackageLayout keeps the preset tracked with machine placeholders left, and splits machine files", () => {
  const files = [
    { rel: "preset.yaml", text: 'name: "{{ param.repo }}"\nroot: "{{ param.x }}/w"\n' },
    { rel: "capsules/a/murmur.yaml", text: 'dirs: ["{{ param.x }}"]\nrepo: "{{ param.repo }}"\n' },
    { rel: "scripts/machine.conf", text: 'DIR="{{ param.x }}"\n' },
    { rel: "scripts/board.conf", text: 'REPO="{{ param.repo }}"\n' },
    { rel: "logo.bin", text: "\0{{ param.x }}" },
  ].map((f) => ({ rel: f.rel, bytes: Buffer.from(f.text), executable: false }));
  const typed = new Map<string, SubstitutionValue>([
    ["x", { value: "/home/u/x", type: "path" }],
    ["repo", { value: "o/n", type: "text" }],
  ]);
  const layout = renderPackageLayout(files, typed, new Map(), { presetRel: "preset.yaml", machine: new Set(["x"]) });
  assert.deepEqual(layout.problems, []);
  const text = (list: typeof layout.tracked) => Object.fromEntries(list.map((f) => [f.rel, f.bytes.toString()]));
  assert.deepEqual(text(layout.tracked), {
    "preset.yaml": 'name: "o/n"\nroot: "{{ param.x }}/w"\n',
    "scripts/board.conf": 'REPO="o/n"\n',
    "logo.bin": "\0{{ param.x }}",
  });
  assert.deepEqual(text(layout.machine), { "capsules/a/murmur.yaml": 'dirs: ["/home/u/x"]\nrepo: "o/n"\n', "scripts/machine.conf": 'DIR="/home/u/x"\n' });
  assert.equal(text(layout.full)["preset.yaml"], 'name: "o/n"\nroot: "/home/u/x/w"\n');
  // No machine parameter: every file tracked, as fully rendered.
  const plain = renderPackageLayout(files.slice(3), typed, new Map(), { presetRel: "preset.yaml", machine: new Set() });
  assert.deepEqual(plain.tracked.map((f) => f.rel), ["scripts/board.conf", "logo.bin"]);
  assert.deepEqual(plain.machine, []);
});
