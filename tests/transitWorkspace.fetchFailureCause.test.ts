// Naming why a fetch from origin was refused, from git's own words (GitHub's
// real texts), and keeping URL credentials and GitHub tokens out of every
// message. Pure functions.
import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyFetchFailure, describeFetchFailure, FETCH_FAILURE_TEXT, redactUrl } from "../src/transit/workspace/index.js";

const NO_CREDENTIALS = "fatal: could not read Username for 'https://github.com': terminal prompts disabled";
const REFUSED = "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/o/r.git/'";
const FORBIDDEN =
  "remote: Permission to o/r.git denied to u.\nfatal: unable to access 'https://github.com/o/r.git/': The requested URL returned error: 403";
const WRITE_DENIED = "remote: Write access to repository not granted.";
const NOT_FOUND = "remote: Repository not found.\nfatal: repository 'https://github.com/o/r.git/' not found";
const MISSING_PATH = "fatal: '/x/origin.git' does not appear to be a git repository";

test("classifyFetchFailure names each cause from GitHub's own words, and nothing for a missing local path", () => {
  assert.equal(classifyFetchFailure(NO_CREDENTIALS), "no-credentials");
  assert.equal(classifyFetchFailure("fatal: could not read Password for 'https://u@github.com': No such device"), "no-credentials");
  assert.equal(classifyFetchFailure(REFUSED), "credentials-refused");
  assert.equal(classifyFetchFailure("fatal: unable to access 'https://h/r.git/': The requested URL returned error: 401"), "credentials-refused");
  assert.equal(classifyFetchFailure(FORBIDDEN), "wrong-scope");
  assert.equal(classifyFetchFailure(WRITE_DENIED), "wrong-scope");
  assert.equal(classifyFetchFailure(NOT_FOUND), "no-access");
  assert.equal(classifyFetchFailure("fatal: unable to access 'https://h/r.git/': The requested URL returned error: 404"), "no-access");
  assert.equal(classifyFetchFailure(MISSING_PATH), null);
  assert.equal(classifyFetchFailure("git did not finish in 300 s"), null);
  assert.equal(classifyFetchFailure("fatal: unable to access 'https://h/': Could not resolve host: h"), null);
});

test("describeFetchFailure: a classified failure is `<label>: <what to do>; git said: <words>`, else git's words on one line", () => {
  assert.equal(describeFetchFailure(NO_CREDENTIALS), `no credentials: ${FETCH_FAILURE_TEXT["no-credentials"]}; git said: ${NO_CREDENTIALS}`);
  assert.equal(
    describeFetchFailure(REFUSED),
    `credential refused: ${FETCH_FAILURE_TEXT["credentials-refused"]}; git said: remote: Invalid username or password.; fatal: Authentication failed for 'https://github.com/o/r.git/'`,
  );
  assert.match(describeFetchFailure(FORBIDDEN), /^wrong scope: .*\(HTTP 403\).*; git said: remote: Permission to o\/r\.git denied to u\.; fatal: /);
  assert.match(describeFetchFailure(NOT_FOUND), /^no access: .*private repository.*; git said: remote: Repository not found\.; /);
  assert.equal(describeFetchFailure(`${MISSING_PATH}\nfatal: Could not read from remote repository.`), `${MISSING_PATH}; fatal: Could not read from remote repository.`);
  assert.equal(
    describeFetchFailure("fatal: could not read Username for 'https://x-access-token:ghp_abc123@github.com': terminal prompts disabled"),
    `no credentials: ${FETCH_FAILURE_TEXT["no-credentials"]}; git said: fatal: could not read Username for 'https://***@github.com': terminal prompts disabled`,
  );
  for (const text of Object.values(FETCH_FAILURE_TEXT)) assert.ok(text.length > 40 && !text.includes("\n"), text);
  assert.match(FETCH_FAILURE_TEXT["no-credentials"], /gh auth setup-git/);
});

test("redactUrl replaces URL userinfo and every GitHub token shape; a plain path and an scp-style URL are left alone", () => {
  const cases = [
    ["https://x-access-token:ghp_abc123@github.com/o/r.git", "https://***@github.com/o/r.git"],
    ["token github_pat_11ABC_def", "token ***"],
    ["gho_x1", "***"],
    ["a ghs_y2 b", "a *** b"],
    ["(ghu_z3)", "(***)"],
    ["ghr_w4.", "***."],
  ] as const;
  for (const [input, expected] of cases) {
    const out = redactUrl(input);
    assert.equal(out, expected);
    assert.doesNotMatch(out, /gh[pousr]_[A-Za-z0-9]|github_pat_/);
  }
  assert.equal(redactUrl("/a/b"), "/a/b");
  assert.equal(redactUrl("git@github.com:o/r.git"), "git@github.com:o/r.git");
  assert.equal(redactUrl("ghp_ alone stays, ghx_abc too"), "ghp_ alone stays, ghx_abc too");
});
