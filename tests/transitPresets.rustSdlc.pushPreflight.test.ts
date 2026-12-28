// preset-runtime-rust-sdlc's preflight of origin: with the login the stages have, git reads the trunk and a dry-run push is
// accepted, or the line names the host and the variable that holds the token. It creates nothing on origin.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { runStartCommand } from "../src/transit/target/startCommand.js";
import { startGitHttpServer, type GitHttpServer, type GitHttpUser } from "./support/gitHttpServer.js";
import { ENV, git, installWithExtraPrograms, noDefaultBoard, write, type World } from "./support/rustSdlcBoard.js";
import { board, daemons, NOTHING_STARTED, probes, programsWorld } from "./support/rustSdlcPrograms.js";

noDefaultBoard();
installWithExtraPrograms("python3,cmake");

const TOKEN = "ghp_Secret0123456789";
const ACCEPTED = "ok       a dry-run push to origin is accepted (write access; branch rules are not checked)";
const NOTE = "note     the board publishes straight to main, with no review and no CI gate other than its own check; a rule that requires a pull request does not show in a dry run, and the first landing would then stall at Ship";

const servers: GitHttpServer[] = [];
after(() => Promise.all(servers.map((s) => s.close())));

/** A programs world whose origin asks for the token, and an environment that holds it. */
async function httpWorld(name: string, answer: GitHttpUser["answer"] = 200): Promise<{ w: World; env: NodeJS.ProcessEnv; host: string }> {
  const w = programsWorld(name);
  const server = await startGitHttpServer({ root: w.dir, users: { "x-access-token": { password: TOKEN, answer } }, env: ENV });
  servers.push(server);
  git(w.origin, ["config", "http.receivepack", "true"]);
  git(w.project, ["remote", "set-url", "origin", `${server.url}/origin.git`]);
  return { w, env: { GITHUB_TOKEN: TOKEN, GIT_ALLOW_PROTOCOL: "file:http" }, host: server.url.replace("http://", "") };
}
const missing = (out: string): string[] => out.split("\n").filter((l) => l.startsWith("MISSING"));
const branches = (w: World): string => git(w.origin, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);

describe("preset-runtime-rust-sdlc's preflight of origin", { concurrency: 8 }, () => {
  test("an origin on this disk is read and dry-run pushed with no credential, and the trunk's state is said", async () => {
    const w = programsWorld("push-file");
    const before = branches(w);
    const r = await board(w, "preflight");
    assert.equal(r.code, 0, r.out + r.err);
    const out = r.out.split("\n");
    for (const line of ["ok       this host's git can read origin", ACCEPTED, NOTE]) assert.ok(out.includes(line), `${line}\n${r.out}`);
    assert.equal(branches(w), before);
    assert.equal(probes(w), "");
    assert.doesNotMatch(r.out + r.err, /git-credential/);
  });

  test("an ssh origin is asked of ssh, and no token is asked for", async () => {
    const w = programsWorld("push-ssh");
    write(path.join(w.bin, "ssh"), `#!/bin/sh\nfor a; do last="$a"; done\ncase "$last" in git-upload-pack*) exec git-upload-pack "${w.origin}" ;; git-receive-pack*) exec git-receive-pack "${w.origin}" ;; esac\nexit 1\n`, 0o755);
    git(w.project, ["remote", "set-url", "origin", "git@example.invalid:x/tally.git"]);
    const r = await board(w, "preflight", { GIT_ALLOW_PROTOCOL: "file:ssh", GIT_SSH: path.join(w.bin, "ssh"), GIT_SSH_VARIANT: "simple" });
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(r.out.split("\n").includes(ACCEPTED), r.out);
    assert.doesNotMatch(r.out + r.err, /git-credential/);
  });

  test("an origin that asks for a login takes the board's token, over a helper of the person's own, and the daemon gets the same login", async () => {
    const { w, env, host } = await httpWorld("push-token");
    const own = path.join(w.dir, "gitconfig");
    write(own, '[credential]\n\thelper = "!f() { echo username=someone; echo password=wrong; }; f"\n');
    const nexus = path.join(w.bin, "nexus");
    const [first, ...rest] = fs.readFileSync(nexus, "utf8").split("\n");
    write(nexus, [first, `[ "$2" != daemon ] || env -0 > "${w.dir}/daemon.env"`, ...rest].join("\n"), 0o755);
    const r = await board(w, "start", { ...env, GIT_CONFIG_GLOBAL: own });
    assert.equal(r.code, 0, r.out + r.err);
    assert.ok(r.out.split("\n").includes(ACCEPTED), r.out);
    assert.ok(!(r.out + r.err).includes(TOKEN));
    assert.equal(daemons(w).length, 1);
    assert.equal(fs.readFileSync(own, "utf8").includes(host), false, "no git config of the person's is written");

    // What the daemon starts, the merge queue's push included, has the login in its environment.
    const daemon = Object.fromEntries(
      fs.readFileSync(path.join(w.dir, "daemon.env"), "utf8").split("\0").filter(Boolean).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]),
    );
    assert.equal(Object.entries(daemon).some(([k, v]) => k.startsWith("GIT_CONFIG_") && v.includes(TOKEN)), false, "the token is in no setting");
    await new Promise<void>((resolve, reject) => execFile("git", ["push", "-q", "origin", "HEAD:refs/heads/by-the-daemon"], { cwd: w.project, env: daemon }, (err) => (err ? reject(err) : resolve())));
    assert.equal(w.tip("by-the-daemon"), git(w.project, ["rev-parse", "HEAD"]));
  });

  test("no token, a wrong one and a refused one name the host and the variable", async () => {
    const { w, env, host } = await httpWorld("push-none");
    for (const token of ["", "ghp_wrong"]) {
      const r = await board(w, "preflight", { ...env, GITHUB_TOKEN: token, HOME: path.join(w.dir, "no-home") });
      assert.equal(r.code, 1, r.out);
      const [line, ...more] = missing(r.out);
      assert.deepEqual(more, []);
      assert.ok(line.startsWith(`MISSING  git cannot read origin at ${host}: `), line);
      assert.ok(line.endsWith("; the token in GITHUB_TOKEN needs Contents write"), line);
      assert.ok(!(r.out + r.err).includes("ghp_wrong"), r.out);
    }
    const forbidden = await httpWorld("push-403", 403);
    const r = await board(forbidden.w, "preflight", forbidden.env);
    assert.match(missing(r.out)[0], new RegExp(`^MISSING {2}git cannot read origin at ${forbidden.host}: .*403.*; the token in GITHUB_TOKEN needs Contents write$`));
    assert.ok(!(r.out + r.err).includes(TOKEN));
    assert.equal(probes(w), "");
  });

  for (const [name, said, line] of [
    ["a protected branch", "remote: error: GH006: Protected branch update failed for refs/heads/transit-preflight.", /^MISSING {2}main cannot be pushed to on .+: remote: error: GH006: Protected branch update failed.*a project whose trunk requires a pull request cannot use this preset \(the token in GITHUB_TOKEN needs Contents write\)$/],
    ["a token that may only read", "fatal: unable to access 'https://x-access-token:SECRET@github.com/x/t.git/': The requested URL returned error: 403", /^MISSING {2}git cannot push to origin at .+: fatal: unable to access 'https:\/\/github\.com\/x\/t\.git\/': .*403; the token in GITHUB_TOKEN needs Contents write$/],
  ] as const) {
    test(`a dry run origin refuses is a line with git's words: ${name}`, async () => {
      const w = programsWorld(`push-refused-${name.split(" ")[1]}`);
      write(path.join(w.bin, "git"), `#!/bin/bash\ncase "$1 $2" in "push --dry-run") cat <<'END' >&2\n${said}\nEND\nexit 128 ;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, 0o755);
      const r = await board(w, "preflight");
      assert.equal(r.code, 1, r.out);
      assert.equal(missing(r.out).length, 1, r.out);
      assert.match(missing(r.out)[0], line);
      assert.ok(!(r.out + r.err).includes("SECRET"));
    });
  }

  test("75b24ee0: a reason of several lines is one part of the one stderr line", async () => {
    const w = programsWorld("one-line");
    write(path.join(w.bin, "mkdir"), `#!/bin/sh\nprintf 'mkdir: first warning\\r\\n\\n  mkdir:\\tsecond warning  \\n' >&2\nPATH="\${PATH#*:}" exec mkdir "$@"\n`, 0o755);
    write(path.join(w.bin, "git"), `#!/bin/bash\ncase "$*" in "fetch -q --no-tags origin "*) echo "fatal: no route" >&2; exit 128 ;; esac\nPATH="\${PATH#*:}" exec git "$@"\n`, 0o755);
    const r = await board(w, "preflight");
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /^MISSING {2}cannot check out main to compile its tests: mkdir: first warning\r\n\n {2}mkdir:\tsecond warning {2}\n/m, "the MISSING line keeps the reason as it came");
    assert.ok(r.err.includes("mkdir: first warning mkdir:\tsecond warning"), r.err);
    assert.ok(r.err.startsWith(`${NOTHING_STARTED}cannot check out main to compile its tests: `) && r.err.endsWith("fatal: no route\n"), r.err);
    assert.match(r.err, /^[^\r\n]+\n$/);
  });

  test("75b24ee0: target provision's start command run gives preflight's reasons", async () => {
    const { w, env, host } = await httpWorld("start-command");
    const logFile = path.join(w.dir, "daemon.log");
    const r = await runStartCommand({
      command: "bash .nexus/transit/scripts/board.sh start",
      projectDir: w.project,
      baseEnv: { ...w.env, ...env, GITHUB_TOKEN: "ghp_wrong", RUSTUP_TOOLCHAIN: "stable" },
      logFile,
      timeoutMs: 120_000,
    });
    assert.equal(r.ok, false);
    assert.ok(!r.ok && r.why.startsWith(`exited 1: ${NOTHING_STARTED}git cannot read origin at ${host}: `), JSON.stringify(r));
    const log = fs.readFileSync(logFile, "utf8").trimEnd().split("\n");
    assert.equal(log.filter((l) => l.startsWith("MISSING")).length, 1);
    assert.equal(`exited 1: ${log[log.length - 1]}`, !r.ok && r.why);
  });
});
