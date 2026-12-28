// preset-runtime-rust-sdlc's git-credential.sh: git's helper for origin. It gives the board's token, from the environment or
// mur's config file, to origin's host only, and never puts it in an argument, a file or stderr.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { startGitHttpServer } from "./support/gitHttpServer.js";
import { ENV, git, world, write, type World } from "./support/rustSdlcBoard.js";

const TOKEN = "ghp_Secret0123456789";
const PRINTED = `username=x-access-token\npassword=${TOKEN}\n`;

interface Helper extends World {
  script: string;
  home: string;
  /** One call of the helper, as git makes it. */
  ask(input?: string, env?: NodeJS.ProcessEnv, op?: string, flags?: string[]): { code: number | null; out: string; err: string };
  /** What mur's config file holds. */
  config(text: string): void;
}

/** A board whose project's origin is `url`, with a home of its own and no token in the environment. */
function helper(name: string, url = "https://user@GitHub.example:8443/x/tally.git"): Helper {
  const w = world(name);
  git(w.project, ["remote", "set-url", "origin", url]);
  const home = path.join(w.dir, "home");
  fs.mkdirSync(home);
  const script = path.join(w.board, "scripts", "git-credential.sh");
  return {
    ...w,
    script,
    home,
    ask(input = "protocol=https\nhost=github.example:8443\n\n", env = {}, op = "get", flags = []) {
      const r = spawnSync("bash", [...flags, script, op], { cwd: w.dir, env: { ...w.env, HOME: home, ...env }, input, encoding: "utf8" });
      return { code: r.status, out: r.stdout, err: r.stderr };
    },
    config: (text) => write(path.join(home, ".murmur", "config.yaml"), text),
  };
}

const SILENT = { code: 1, out: "", err: "" };

describe("preset-runtime-rust-sdlc's git credential helper", { concurrency: 8 }, () => {
  test("it answers get for the host of origin's fetch and push URLs, and for no other", () => {
    const w = helper("cred-host");
    const env = { GITHUB_TOKEN: TOKEN };
    assert.deepEqual(w.ask(undefined, env), { code: 0, out: PRINTED, err: "" });
    assert.deepEqual(w.ask("protocol=https\nhost=GITHUB.EXAMPLE:8443", env), { code: 0, out: PRINTED, err: "" });
    for (const input of ["protocol=https\nhost=github.example\n\n", "protocol=http\nhost=github.example:8443\n\n", "protocol=https\nhost=evil.example\n\n", "protocol=https\n\n", ""]) {
      assert.deepEqual(w.ask(input, env), SILENT, input);
    }
    for (const op of ["store", "erase", ""]) assert.deepEqual(w.ask(undefined, env, op), SILENT, op);
    git(w.project, ["remote", "set-url", "--push", "origin", "https://push.example/x/tally.git"]);
    assert.deepEqual(w.ask("protocol=https\nhost=push.example\n\n", env), { code: 0, out: PRINTED, err: "" });
    // What a caller's GIT_DIR names is not asked for the origin.
    assert.deepEqual(w.ask(undefined, { ...env, GIT_DIR: path.join(w.origin) }), { code: 0, out: PRINTED, err: "" });
  });

  test("an origin that is a path, a file URL or an ssh address has no host to answer for", () => {
    for (const [i, url] of ["/srv/tally.git", "file:///srv/tally.git", "git@github.example:x/tally.git"].entries()) {
      const w = helper(`cred-local-${i}`, url);
      for (const input of ["protocol=https\nhost=github.example\n\n", "protocol=file\nhost=\n\n", "protocol=ssh\nhost=github.example\n\n"]) {
        assert.deepEqual(w.ask(input, { GITHUB_TOKEN: TOKEN }), SILENT, `${url} ${input}`);
      }
    }
  });

  test("the environment comes first, then the config file", () => {
    const w = helper("cred-order");
    w.config(`credentials:\n  OTHER: no\n  GITHUB_TOKEN: ghp_of_the_file\nnext:\n  GITHUB_TOKEN: no\n`);
    assert.equal(w.ask(undefined, { GITHUB_TOKEN: TOKEN }).out, PRINTED);
    assert.equal(w.ask(undefined, { GITHUB_TOKEN: "" }).out, "username=x-access-token\npassword=ghp_of_the_file\n");
  });

  test("a plain, single quoted or double quoted value of one line is read", () => {
    const w = helper("cred-read");
    for (const [i, value] of [TOKEN, `"${TOKEN}"`, `'${TOKEN}'`, `"${TOKEN}" # mine`, `  '${TOKEN}'  `].entries()) {
      w.config(`# comment\ncredentials:\n\n  # another\n  GITHUB_TOKEN: ${value}\n  LATER: x\n`);
      assert.deepEqual(w.ask(), { code: 0, out: PRINTED, err: "" }, `value ${i}: ${value}`);
    }
  });

  test("a value that cannot be read for certain prints nothing, and one line names the variable and the file", () => {
    const w = helper("cred-closed");
    const forms = [
      `credentials:\n  GITHUB_TOKEN: |\n    ${TOKEN}\n`,
      `credentials:\n  GITHUB_TOKEN: >-\n    ${TOKEN}\n`,
      `credentials:\n  GITHUB_TOKEN: ${TOKEN}\n    more\n`,
      `credentials: { GITHUB_TOKEN: ${TOKEN} }\n`,
      `credentials:\n  GITHUB_TOKEN: [${TOKEN}]\n`,
      `credentials:\n  GITHUB_TOKEN: &t ${TOKEN}\n`,
      `credentials:\n  GITHUB_TOKEN: *t\n`,
      `credentials:\n  GITHUB_TOKEN: !!str ${TOKEN}\n`,
      `credentials:\n  GITHUB_TOKEN: "ghp_\\x41"\n`,
      `credentials:\n  GITHUB_TOKEN: ${TOKEN} and more\n`,
      `credentials:\n  GITHUB_TOKEN: ${TOKEN} # mine\n`,
      `credentials:\n  GITHUB_TOKEN: "${TOKEN}\n`,
      `credentials:\n  GITHUB_TOKEN: '${TOKEN}\n`,
    ];
    for (const form of forms) {
      w.config(form);
      const r = w.ask();
      assert.deepEqual([r.code, r.out], [1, ""], form);
      assert.match(r.err, /^git-credential\.sh: [^\n]*GITHUB_TOKEN[^\n]*config\.yaml[^\n]*\n$/, form);
      assert.ok(!r.err.includes(TOKEN), form);
    }
  });

  test("no token anywhere is one line that names the variable", () => {
    const w = helper("cred-none");
    for (const text of [null, "", "credentials:\n  OTHER: x\n", "credentials:\n  GITHUB_TOKEN: ~\n", "other:\n  GITHUB_TOKEN: x\n"]) {
      if (text !== null) w.config(text);
      const r = w.ask();
      assert.deepEqual([r.code, r.out], [1, ""], String(text));
      assert.match(r.err, /^git-credential\.sh: no GITHUB_TOKEN in the environment or in [^\n]*config\.yaml\n$/);
    }
  });

  test("a trace of the script shows nothing of the token", () => {
    const w = helper("cred-trace");
    w.config(`credentials:\n  GITHUB_TOKEN: ${TOKEN}\n`);
    for (const env of [{}, { GITHUB_TOKEN: TOKEN }]) {
      const r = w.ask(undefined, env, "get", ["-x"]);
      assert.equal(r.out, PRINTED);
      assert.ok(!r.err.includes(TOKEN), r.err);
    }
  });

  test("git reads and pushes an origin that asks for the token, from a board whose path has a space, and only that origin", async () => {
    const w = world("cred a space");
    const server = await startGitHttpServer({ root: w.dir, users: { "x-access-token": { password: TOKEN, answer: 200 } }, env: ENV });
    after(() => server.close());
    git(w.origin, ["config", "http.receivepack", "true"]);
    git(w.project, ["remote", "set-url", "origin", `${server.url}/origin.git`]);
    const script = path.join(w.board, "scripts", "git-credential.sh");
    const env: NodeJS.ProcessEnv = {
      ...w.env,
      GITHUB_TOKEN: TOKEN,
      GIT_ALLOW_PROTOCOL: "file:http",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "",
      GIT_CONFIG_KEY_1: "credential.helper",
      GIT_CONFIG_VALUE_1: `!bash '${script}'`,
    };
    const run = (args: string[]): Promise<string> =>
      new Promise((resolve, reject) => execFile("git", args, { cwd: w.project, env, encoding: "utf8" }, (err, out, stderr) => (err ? reject(new Error(stderr)) : resolve(out))));
    assert.match(await run(["ls-remote", "origin", "refs/heads/main"]), /refs\/heads\/main/);
    await run(["push", "-q", "origin", "HEAD:refs/heads/from-the-board"]);
    assert.equal(w.tip("from-the-board"), git(w.project, ["rev-parse", "HEAD"]));
    assert.ok(server.requests.some((r) => r.user === "x-access-token" && r.status === 200));
  });
});
