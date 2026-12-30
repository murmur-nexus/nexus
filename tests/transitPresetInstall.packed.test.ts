// b5adc4e3: a packed preset installs as its folder does. S6 from a clean store by
// `<scope>/<name>@<version>`, S7 by path with `needs` and `verify --package`, S8 an edited or
// unsafe archive and a reference that does not resolve are refused before any value is filled,
// S10 a member whose pins mur refuses for its scope is reported and stops nothing else. Uses
// the stub mur and a scratch HOME and TMPDIR; the package is tests/fixtures/preset-packages/packable.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { runTransitCli } from "../src/transit/cli.js";
import type { TransitCliIo } from "../src/transit/command.js";
import { installPresetPackage, MACHINE_INSTALL_RECORD } from "../src/transit/presetPackage/index.js";
import { summaryJson } from "../src/transit/presetPackage/summary.js";
import type { ZipEntry } from "../src/transit/presetPackage/zip.js";
import { makeRepo } from "./support/gitRepo.js";
import { installMurStub } from "./support/murStub.js";
import { changedArchive, earlierSummary, editedArchive, priorSummary, storeArchive } from "./support/packedPreset.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-packed-install-test-")));
const ORIGINAL = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR };
process.env.HOME = path.join(TMP, "home");
fs.mkdirSync(path.join(process.env.HOME, ".murmur"), { recursive: true });
// Every temporary folder an install makes lands here, so the test can see none is left.
const SCRATCH_TMP = path.join(TMP, "tmp");
fs.mkdirSync(SCRATCH_TMP);
process.env.TMPDIR = SCRATCH_TMP;
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  process.env.HOME = ORIGINAL.HOME;
  if (ORIGINAL.TMPDIR === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = ORIGINAL.TMPDIR;
});

const FIXTURE = path.resolve(import.meta.dirname, "fixtures", "preset-packages", "packable");
const NAME = "preset-packable";
const VERSION = "0.3.0";
const ZIP = `${NAME}-${VERSION}.mur.zip`;
const REF = `local/${NAME}@${VERSION}`;
let counter = 0;

function freshDir(name: string): string {
  const dir = path.join(TMP, `${name}-${++counter}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

interface Ran {
  code: number;
  out: string;
  err: string;
  runs: { argv: string[]; cwd: string | undefined }[];
  asked: string[];
}

type Run = (argv: string[], cwd?: string) => { exit: number; stdout: string; stderr: string };

async function cli(argv: string[], io: Partial<TransitCliIo> = {}, run: Run = () => ({ exit: 0, stdout: "", stderr: "" })): Promise<Ran> {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c) => (out += c));
  stderr.on("data", (c) => (err += c));
  const runs: Ran["runs"] = [];
  const asked: string[] = [];
  const code = await runTransitCli(argv, {
    cwd: TMP,
    stdout,
    stderr,
    interactive: false,
    hostName: "test-host",
    ask: async (prompt) => {
      asked.push(prompt);
      return "";
    },
    presetInstall: {
      run: async (cmd, cwd) => {
        runs.push({ argv: cmd, cwd });
        return run(cmd, cwd);
      },
    },
    ...io,
  });
  return { code, out, err, runs, asked };
}

function transit(project: string, ...rel: string[]): string {
  return path.join(project, ".nexus", "transit", ...rel);
}

/** Every file under `dir`, relative, sorted. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(d, e.name), r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

function leftTemp(): string[] {
  return fs.readdirSync(SCRATCH_TMP).filter((n) => n.startsWith("nexus-preset-"));
}

/** The fixture packed once, as `preset pack` writes it. */
const PACKED = await (async () => {
  const out = freshDir("packed");
  const r = await cli(["preset", "pack", FIXTURE, "--out", out]);
  assert.equal(r.code, 0, r.err);
  return path.join(out, ZIP);
})();
const PACKED_BYTES = fs.readFileSync(PACKED);

const STORED = storeArchive(PACKED_BYTES, process.env.HOME!, REF);

/** An archive whose entries `change` edits, in a folder of its own, with no `.sha256`. */
function edited(change: (entries: ZipEntry[]) => ZipEntry[], name = ZIP): string {
  const file = path.join(freshDir("edited"), name);
  fs.writeFileSync(file, changedArchive(PACKED_BYTES, change));
  return file;
}

/** The same with one entry's text changed by `edit`. */
function editedEntry(entry: string, edit: (text: string) => string): string {
  const file = path.join(freshDir("edited"), ZIP);
  fs.writeFileSync(file, editedArchive(PACKED_BYTES, entry, edit));
  return file;
}

test("S6: a packed preset installs from a clean store by name and version, as its folder does", async () => {
  const repo = makeRepo("packed-store").dir;
  const r = await cli(["preset", "install", REF, "--project", repo, "--yes"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  assert.deepEqual(leftTemp(), [], "no nexus-preset- folder is left");

  // The folder install, for comparison.
  const byFolder = makeRepo("packed-folder").dir;
  const f = await cli(["preset", "install", FIXTURE, "--project", byFolder, "--yes"]);
  assert.equal(f.code, 0, `${f.out}\n${f.err}`);
  const placed = filesUnder(transit(repo));
  assert.deepEqual(placed, filesUnder(transit(byFolder)));
  for (const rel of placed) {
    if (rel === MACHINE_INSTALL_RECORD) continue;
    assert.deepEqual(fs.readFileSync(transit(repo, rel)), fs.readFileSync(transit(byFolder, rel)), rel);
  }
  assert.notEqual(fs.statSync(transit(repo, "scripts", "route.sh")).mode & 0o111, 0, "route.sh stays executable");

  // The machine record names the archive; a later verify reads it again.
  const local = JSON.parse(fs.readFileSync(transit(repo, MACHINE_INSTALL_RECORD), "utf8"));
  assert.equal(local.source, STORED);

  // mur install --frozen once in each installed member folder.
  const frozen = r.runs.filter((x) => x.argv.join(" ") === "mur install --frozen").map((x) => x.cwd);
  assert.deepEqual([...frozen].sort(), [transit(repo, "capsules", "set-a", "builder"), transit(repo, "capsules", "set-a", "planner")]);
  assert.deepEqual(r.runs.map((x) => x.argv.join(" ")), f.runs.map((x) => x.argv.join(" ")));

  const v = await cli(["preset", "verify", "--project", repo]);
  assert.equal(v.code, 0, `${v.out}\n${v.err}`);
  assert.match(v.out, new RegExp(`installed from ${NAME} ${VERSION.replaceAll(".", "\\.")} \\(${STORED.replaceAll(".", "\\.")}\\)`));
  const p = await cli(["preset", "verify", "--project", repo, "--package", REF]);
  assert.equal(p.code, 0, `${p.out}\n${p.err}`);
  assert.deepEqual(leftTemp(), []);
});

test("S7: by path, with needs and verify --package reading the archive", async () => {
  const repo = makeRepo("packed-path").dir;
  const r = await cli(["preset", "install", PACKED, "--project", repo, "--yes"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const local = JSON.parse(fs.readFileSync(transit(repo, MACHINE_INSTALL_RECORD), "utf8"));
  assert.equal(local.source, PACKED);

  const fromZip = await cli(["preset", "needs", PACKED, "--json"]);
  const fromFolder = await cli(["preset", "needs", FIXTURE, "--json"]);
  assert.equal(fromZip.code, 0, fromZip.err);
  assert.equal(fromFolder.code, 0, fromFolder.err);
  assert.deepEqual(JSON.parse(fromZip.out), JSON.parse(fromFolder.out));

  const v = await cli(["preset", "verify", "--project", repo, "--package", PACKED]);
  assert.equal(v.code, 0, `${v.out}\n${v.err}`);
  assert.match(v.out, new RegExp(`^package ${PACKED.replaceAll(".", "\\.")} \\(`, "m"));
  assert.deepEqual(leftTemp(), []);
});

test("14b746ae: an archive packed by an earlier nexus, whose summary lacks the new keys, still opens", async () => {
  const file = editedEntry("murmur-summary.json", earlierSummary);
  const repo = makeRepo("packed-earlier").dir;
  const r = await cli(["preset", "install", file, "--project", repo, "--yes"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const n = await cli(["preset", "needs", file, "--json"]);
  assert.equal(n.code, 0, n.err);
  assert.equal(n.out, (await cli(["preset", "needs", PACKED, "--json"])).out);
  assert.deepEqual(leftTemp(), []);
});

test("an archive packed by nexus 0.9.0 to 0.11.0, whose settings carry no question, still opens", async () => {
  const file = editedEntry("murmur-summary.json", priorSummary);
  const repo = makeRepo("packed-prior").dir;
  const r = await cli(["preset", "install", file, "--project", repo, "--yes"]);
  assert.equal(r.code, 0, `${r.out}\n${r.err}`);
  const n = await cli(["preset", "needs", file, "--json"]);
  assert.equal(n.code, 0, n.err);
  assert.equal(n.out, (await cli(["preset", "needs", PACKED, "--json"])).out);
  assert.deepEqual(leftTemp(), []);
});

const REFUSED: { what: string; source: () => string; problem: RegExp; env?: Record<string, string>; install?: (repo: string) => string }[] = [
  {
    what: "one byte of murmur-summary.json changed",
    source: () => editedEntry("murmur-summary.json", (t) => t.replace('"schema": 1', '"schema": 2')),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "a summary whose settings lack questions, with one byte changed",
    source: () => editedEntry("murmur-summary.json", (t) => priorSummary(t).replace('"timeout_secs": 60', '"timeout_secs": 61')),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "a summary with a question on some settings only",
    source: () =>
      editedEntry("murmur-summary.json", (t) => {
        const doc = JSON.parse(t);
        delete doc.settings[0].question;
        return summaryJson(doc);
      }),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "an earlier nexus's summary with one byte changed",
    source: () => editedEntry("murmur-summary.json", (t) => earlierSummary(t).replace('"timeout_secs": 60', '"timeout_secs": 61')),
    problem: /murmur-summary\.json does not match the package's files: line \d+ is " {6}\\"timeout_secs\\": 61," in the archive, " {6}\\"timeout_secs\\": 60," from its files/,
  },
  {
    what: "an earlier nexus's summary over a changed script",
    source: () => {
      const file = path.join(freshDir("edited"), ZIP);
      const earlier = editedArchive(PACKED_BYTES, "murmur-summary.json", earlierSummary);
      fs.writeFileSync(file, editedArchive(earlier, "preset.yaml", (t) => t.replace("bash scripts/route.sh", "sh scripts/route.sh")));
      return file;
    },
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "a summary with stages and none of the other new keys",
    source: () =>
      editedEntry("murmur-summary.json", (t) => summaryJson({ ...JSON.parse(earlierSummary(t)), stages: JSON.parse(t).stages })),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "a summary with every new key but stages",
    source: () =>
      editedEntry("murmur-summary.json", (t) => {
        const { stages: _stages, ...rest } = JSON.parse(t);
        return summaryJson(rest);
      }),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "a member's murmur.yaml changed with the summary kept",
    source: () => editedEntry("capsules/set-a/planner/murmur.yaml", (t) => t.replace("allow: [bash, git]", "allow: [bash, git, curl]")),
    problem: /murmur-summary\.json does not match the package's files/,
  },
  {
    what: "murmur.yaml changed to version 9.9.9",
    source: () => editedEntry("murmur.yaml", (t) => t.replace(`version: ${VERSION}`, "version: 9.9.9")),
    problem: /murmur\.yaml does not match package\.yaml/,
  },
  {
    what: "a wrong .sha256",
    source: () => {
      const dir = freshDir("wrong-sha");
      fs.writeFileSync(path.join(dir, ZIP), PACKED_BYTES);
      fs.writeFileSync(path.join(dir, `${NAME}-${VERSION}.sha256`), `${"0".repeat(64)}\n`);
      return path.join(dir, ZIP);
    },
    problem: /its sha256 is [0-9a-f]{64}, but .*\.sha256 records 0{64}/,
  },
  { what: "an entry ../escape", source: () => edited((es) => [...es, { name: "../escape", bytes: Buffer.from("x"), executable: false }]), problem: /entry '\.\.\/escape' has an unsafe path/ },
  { what: "an entry /abs", source: () => edited((es) => [...es, { name: "/abs", bytes: Buffer.from("x"), executable: false }]), problem: /entry '\/abs' is an absolute path/ },
  {
    what: "a symlink entry",
    source: () => {
      const file = edited((es) => [...es, { name: "zz-link", bytes: Buffer.from("/etc/passwd"), executable: false }]);
      const zip = fs.readFileSync(file);
      // zz-link sorts last: its central header is the last one.
      const end = zip.length - 22;
      let at = zip.readUInt32LE(end + 16);
      for (let i = 1; i < zip.readUInt16LE(end + 10); i++) at += 46 + zip.readUInt16LE(at + 28) + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
      zip.writeUInt32LE((0o120777 << 16) >>> 0, at + 38);
      fs.writeFileSync(file, zip);
      return file;
    },
    problem: /entry 'zz-link' is a symlink/,
  },
  {
    what: "a duplicate entry",
    source: () => edited((es) => [...es, { name: "./package.yaml", bytes: Buffer.from("format: 1\n"), executable: false }]),
    problem: /names the same path as entry/,
  },
  {
    what: "a total over MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES",
    source: () => PACKED,
    env: { MURMUR_MAX_ARTIFACT_DECOMPRESSED_BYTES: "1024" },
    problem: /past the 1024-byte decompression ceiling/,
  },
  {
    what: "a store reference with no version",
    source: () => `local/${NAME}`,
    problem: new RegExp(`local/${NAME} names no version: give local/${NAME}@<version>; the store holds ${VERSION.replaceAll(".", "\\.")}`),
  },
  {
    what: "a store reference to an absent version",
    source: () => `local/${NAME}@9.9.9`,
    problem: new RegExp(`local/${NAME}@9\\.9\\.9 is not in the store: there is no .+/\\.murmur/artifacts/local/${NAME}/9\\.9\\.9/${NAME}-9\\.9\\.9\\.mur\\.zip(, and no .+)?; store it with mur install -g <folder>/${NAME}-9\\.9\\.9\\.mur\\.zip$`, "m"),
    // With a project, its store is named too.
    install: (repo) => `, and no ${path.join(repo, ".murmur", "artifacts", "local", NAME, "9.9.9", `${NAME}-9.9.9.mur.zip`)};`,
  },
  {
    what: "a store reference in a scope a source can serve",
    source: () => `acme/${NAME}@9.9.9`,
    problem: new RegExp(`acme/${NAME}@9\\.9\\.9 is not in the store: there is no .+; install it with mur install -g acme/${NAME}@9\\.9\\.9$`, "m"),
  },
  {
    what: "a store folder holding another package's archive",
    source: () => {
      storeArchive(PACKED_BYTES, process.env.HOME!, "local/preset-other@1.0.0");
      return "local/preset-other@1.0.0";
    },
    problem: new RegExp(`the reference names preset-other@1\\.0\\.0, but the archive holds ${NAME} ${VERSION.replaceAll(".", "\\.")}`),
  },
];

for (const { what, source, problem, env, install } of REFUSED) {
  test(`S8: ${what} is refused before any value is filled`, async () => {
    const before = { ...process.env };
    Object.assign(process.env, env ?? {});
    try {
      const repo = makeRepo("packed-refused").dir;
      const src = source();
      // Interactive and without --yes: a value would be asked for, were anything filled.
      const r = await cli(["preset", "install", src, "--project", repo], { interactive: true });
      assert.equal(r.code, 1, `${r.out}\n${r.err}`);
      assert.match(r.err, /^nexus transit preset install: /);
      assert.match(r.err, problem);
      if (install !== undefined) assert.ok(r.err.includes(install(repo)), r.err);
      assert.match(r.err, /nothing was written/);
      assert.equal(fs.existsSync(transit(repo)), false, "no .nexus/transit/");
      assert.deepEqual(r.asked, [], "nothing is asked");
      assert.deepEqual(r.runs, [], "no mur command runs");
      const n = await cli(["preset", "needs", src, "--json"]);
      assert.equal(n.code, 1, n.out);
      assert.equal(n.out, "");
      assert.match(n.err, problem);
      assert.deepEqual(leftTemp(), []);
    } finally {
      for (const k of Object.keys(env ?? {})) {
        if (before[k] === undefined) delete process.env[k];
        else process.env[k] = before[k];
      }
    }
  });
}

test("S10: a member whose pins mur refuses for their scope is reported with the scope, and the other members are still pinned", async () => {
  const repo = makeRepo("packed-scope").dir;
  const planner = transit(repo, "capsules", "set-a", "planner");
  const refuse: Run = (_argv, cwd) =>
    cwd === planner ? { exit: 1, stdout: "", stderr: "error[E-REG-018]: the scope 'acme' is not allowed\n" } : { exit: 0, stdout: "", stderr: "" };
  const r = await cli(["preset", "install", REF, "--project", repo, "--yes"], {}, refuse);
  assert.equal(r.code, 1, "a failed pin fails the install, as for a folder");
  assert.match(r.out, /^ {2}failed {4}.*mur install --frozen in \.\.\/\.\.\/capsules\/set-a\/planner: error\[E-REG-018\]: the scope 'acme' is not allowed$/m);
  assert.match(r.out, /^ {12}the scope 'acme' is not allowed on this host: mur config scopes shows which file sets registry\.scopes\.allow$/m);
  assert.equal(r.out.split("mur config scopes").length - 1, 1, "the hint follows the failed line once");
  assert.match(r.out, /^ {2}done {6}.*mur install --frozen in \.\.\/\.\.\/capsules\/set-a\/builder$/m);
  assert.deepEqual(
    r.runs.map((x) => x.cwd).filter((c) => c !== undefined).sort(),
    [transit(repo, "capsules", "set-a", "builder"), planner],
  );

  // The outcome, as target provision reads it.
  const again = makeRepo("packed-scope-outcome").dir;
  const plannerAgain = transit(again, "capsules", "set-a", "planner");
  const outcome = await installPresetPackage(
    {
      source: REF,
      projectDir: again,
      cwd: TMP,
      library: null,
      sets: new Map(),
      noInstall: false,
      ask: null,
      answers: new PassThrough(),
      run: async (_argv, cwd) => (cwd === plannerAgain ? { exit: 1, stdout: "", stderr: "error[E-REG-018]: the scope 'acme' is not allowed\n" } : { exit: 0, stdout: "", stderr: "" }),
      hostName: "test-host",
      host: null,
    },
    () => {},
  );
  const failed = outcome.artifacts.filter((a) => a.status === "failed");
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].refusedScopes, ["acme"]);
  assert.deepEqual(failed[0].codes, ["E-REG-018"]);
  assert.equal(failed[0].cwd, plannerAgain);
  assert.ok(outcome.artifacts.some((a) => a.status === "done"), "the other member is pinned");
  assert.ok(outcome.afterInstall.includes("commit .nexus/transit/ and push"), "left to do is printed as for a folder");
  assert.deepEqual(leftTemp(), []);
});
