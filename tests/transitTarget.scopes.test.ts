// f19c466b S4: registry scopes in `target provision`. A scope the preset's capsules need
// that mur's allow list does not name is handed to a person with the one command that
// widens the list (provision never writes mur's config); an install that fails with
// E-REG-018 for the same scope adds no second item; a scope outside the target's own
// ceiling (`scopes:` in targets.yaml) refuses before anything is written. Doctor answers
// from the stub mur (ready), the pins and the daemon are faked.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseAllowedScopes, SCOPES_UNREADABLE } from "../src/transit/target/scopes.js";
import { installMurStub } from "./support/murStub.js";
import { capsulePackage, fakeDaemon, runTarget, writePackage } from "./support/targetLibrary.js";

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-target-scopes-")));
const MACHINE_DIR = path.join(TMP, "machine");
fs.mkdirSync(MACHINE_DIR);
const MACHINE_FILE = path.join(MACHINE_DIR, "machine.sqlite");
const ORIGINAL_MACHINE = process.env.NEXUS_TRANSIT_MACHINE_FILE;
process.env.NEXUS_TRANSIT_MACHINE_FILE = MACHINE_FILE;
const LIBRARY = path.join(TMP, "lib");
writePackage(LIBRARY, "scoped", capsulePackage("scoped", ["acme/tool-x@0.1.0", "murmur/tool-read@0.3.0"]));
const stub = installMurStub({ murVersion: "99.0.0" });
after(() => {
  stub.restore();
  if (ORIGINAL_MACHINE === undefined) delete process.env.NEXUS_TRANSIT_MACHINE_FILE;
  else process.env.NEXUS_TRANSIT_MACHINE_FILE = ORIGINAL_MACHINE;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const HOST = "host-s";
const E_REG_018 =
  "Resolving acme/tool-x@0.1.0\nerror[E-REG-018]: acme/tool-x@0.1.0 cannot be fetched: the scope 'acme' is not allowed, and only the global config can allow it\n  hint: mur config set -g registry.scopes.allow acme,murmur\n";

function ioWith(opts: { allowed: string[] | "*" | null; installExit?: number }) {
  const daemon = fakeDaemon(5200);
  const installs: string[][] = [];
  return {
    daemon,
    installs,
    io: {
      cwd: TMP,
      machineFile: MACHINE_FILE,
      presetLibrary: LIBRARY,
      hostName: HOST,
      presetInstall: {
        run: async (argv: string[]) => {
          installs.push(argv);
          return opts.installExit === undefined || opts.installExit === 0 ? { exit: 0, stdout: "", stderr: "" } : { exit: opts.installExit, stdout: "", stderr: E_REG_018 };
        },
      },
      target: { ...daemon.io, allowedScopes: async () => opts.allowed },
    },
  };
}

const project = (board: string) => path.join(MACHINE_DIR, "boards", board);

test("a scope mur does not allow is handed over with the command that allows it", async () => {
  const { io, daemon } = ioWith({ allowed: ["murmur"] });
  const r = await runTarget(["provision", "local", "--board", "s-1", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.deepEqual(
    r.doc.handOver.map((h: any) => ({ kind: h.kind, code: h.code, subject: h.subject, command: h.command, runOn: h.runOn })),
    [{ kind: "scope", code: "E-REG-018", subject: "acme", command: "mur config set -g registry.scopes.allow acme,murmur", runOn: HOST }],
  );
  assert.match(r.doc.handOver[0].why, /acme/);
  assert.equal(daemon.starts.length, 1, "the board stays and runs");
});

test("an install refused with E-REG-018 for the same scope adds no second item", async () => {
  const { io, installs } = ioWith({ allowed: ["murmur"], installExit: 1 });
  const r = await runTarget(["provision", "local", "--board", "s-2", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(installs.length, 1);
  const acme = r.doc.handOver.filter((h: any) => h.subject === "acme");
  assert.equal(acme.length, 1, JSON.stringify(r.doc.handOver));
  assert.equal(acme[0].command, "mur config set -g registry.scopes.allow acme,murmur");
  assert.deepEqual(r.doc.handOver.map((h: any) => h.kind), ["scope"], "the refused pin is the scope item, not an install item too");
});

test("with the allow list unknown, an E-REG-018 install failure still names the scope, with no command that could narrow the list", async () => {
  const { io } = ioWith({ allowed: null, installExit: 1 });
  const r = await runTarget(["provision", "local", "--board", "s-3", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  const scope = r.doc.handOver.filter((h: any) => h.kind === "scope");
  assert.deepEqual(scope.map((h: any) => [h.subject, h.command]), [["acme", null]]);
  // mur printed no allow list: a failed readiness check worded as such, never a crash.
  const check = r.doc.readiness.failed.find((c: any) => c.code === "scopes");
  assert.equal(check.message, SCOPES_UNREADABLE);
  assert.equal(r.doc.readiness.verdict, "refused");
  assert.ok(r.doc.handOver.some((h: any) => h.kind === "readiness" && h.code === "scopes" && h.why === SCOPES_UNREADABLE));
});

test("every scope allowed (*) hands nothing over", async () => {
  const { io } = ioWith({ allowed: "*" });
  const r = await runTarget(["provision", "local", "--board", "s-4", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc.handOver, []);
  assert.equal(r.doc.state, "ready");
});

test("a scope outside the target's ceiling refuses with scope-refused and writes nothing", async () => {
  fs.writeFileSync(path.join(MACHINE_DIR, "targets.yaml"), "targets:\n  local:\n    type: local\n    scopes: [murmur]\n");
  try {
    const { io, daemon, installs } = ioWith({ allowed: ["acme", "murmur"] });
    const r = await runTarget(["provision", "local", "--board", "s-5", "--preset", "scoped"], io);
    assert.equal(r.code, 1, r.out + r.err);
    assert.equal(r.doc.error.code, "scope-refused");
    assert.match(r.doc.error.message, /registry scope acme, which target local does not allow \(its scopes: murmur\)/);
    assert.ok(!fs.existsSync(project("s-5")), "<boards_dir>/<id> does not exist");
    assert.equal(daemon.starts.length, 0);
    assert.deepEqual(installs, []);
  } finally {
    fs.rmSync(path.join(MACHINE_DIR, "targets.yaml"));
  }
});

// The four first lines `mur config scopes` prints. Source: murmur's
// docs/content/reference/cli.md#mur-config-scopes ("mur config scopes" table). `*` never
// appears on the first line, only on a file's own line.
const SCOPES_DEFAULT = "Allowed scopes: murmur (no config file sets registry.scopes.allow)\n/home/u/.murmur/config.yaml  (not set)\n";
const SCOPES_LIST = "Allowed scopes: acme, murmur\n/home/u/.murmur/config.yaml  acme, murmur\n";
const SCOPES_EVERY = "Allowed scopes: every scope\n/home/u/.murmur/config.yaml  *, every scope\n";
const SCOPES_NONE = "Allowed scopes: no scope\n/home/u/.murmur/config.yaml  murmur\n/work/.murmur/config.yaml  (empty)\n";

test("parseAllowedScopes reads each of the four first lines mur config scopes prints", () => {
  assert.deepEqual(parseAllowedScopes(SCOPES_DEFAULT), ["murmur"]);
  assert.deepEqual(parseAllowedScopes(SCOPES_LIST), ["acme", "murmur"]);
  assert.equal(parseAllowedScopes(SCOPES_EVERY), "*");
  assert.deepEqual(parseAllowedScopes(SCOPES_NONE), []);
  assert.deepEqual(parseAllowedScopes("Allowed scopes: murmur, acme, murmur (from /home/u/.murmur/config.yaml)"), ["acme", "murmur"]);
  // Not mur's output; kept as a synonym of every scope.
  assert.equal(parseAllowedScopes("Allowed scopes: *\n"), "*");
  assert.equal(parseAllowedScopes("error: unrecognized subcommand 'scopes'\n"), null);
  assert.equal(parseAllowedScopes(""), null);
});

test("mur allowing every scope hands no scope over", async () => {
  const { io } = ioWith({ allowed: parseAllowedScopes(SCOPES_EVERY) });
  const r = await runTarget(["provision", "local", "--board", "s-6", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.deepEqual(r.doc.handOver.filter((h: any) => h.kind === "scope"), []);
  assert.equal(r.doc.state, "ready");
});

test("mur allowing no scope hands every needed scope over, each with the command that allows them all", async () => {
  const { io } = ioWith({ allowed: parseAllowedScopes(SCOPES_NONE) });
  const r = await runTarget(["provision", "local", "--board", "s-7", "--preset", "scoped"], io);
  assert.equal(r.code, 0, r.out + r.err);
  assert.equal(r.doc.state, "needs-person");
  assert.deepEqual(
    r.doc.handOver.filter((h: any) => h.kind === "scope").map((h: any) => [h.subject, h.command]),
    [
      ["acme", "mur config set -g registry.scopes.allow acme,murmur"],
      ["murmur", "mur config set -g registry.scopes.allow acme,murmur"],
    ],
  );
});
