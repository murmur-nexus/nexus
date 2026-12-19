import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildRateLimitGuidance,
  detectGitHubRateLimit,
  githubTokenState,
} from "../src/githubRateLimit.js";

// Verbatim `mur install` output for a manifest artifact that could not be resolved
// because the unauthenticated hourly budget was spent.
const RATE_LIMITED_OUTPUT = [
  " murmur/hook-diff-summary@0.7.0",
  "    error[E-REG-001]: could not resolve 'murmur/hook-diff-summary'",
  '      github:murmur-nexus/murmur-artifacts — HTTP 403: {"message":"API rate limit exceeded for 181.63.26.88. (But here\'s the good news: Authenticated requests get a higher rate limit. Check out the documentation for more details.)","documentation_url":"https://docs.github.com/rest/overview/resources-in-the-rest-api#rate-limiting"}',
  "",
  "      hint: run `mur doctor` to check your source configuration",
].join("\n");

test("the rate-limited install output is recognised", () => {
  assert.equal(detectGitHubRateLimit(RATE_LIMITED_OUTPUT), true);
});

test("a burst-throttled install is recognised too", () => {
  const output = "    error[E-REG-001]: could not resolve 'x'\n      HTTP 403: You have exceeded a secondary rate limit.";
  assert.equal(detectGitHubRateLimit(output), true);
});

test("other resolution failures are not read as rate limits", () => {
  const notFound = [
    "    error[E-REG-001]: could not resolve 'murmur/tool-editor'",
    "      github:murmur-nexus/murmur-artifacts — HTTP 404: Not Found",
  ].join("\n");
  assert.equal(detectGitHubRateLimit(notFound), false);
  // A 403 on a private repository is a permission problem, not a budget one.
  assert.equal(detectGitHubRateLimit("HTTP 403: Must have admin rights to Repository."), false);
  assert.equal(detectGitHubRateLimit("resolving dependencies\nerror: registry unreachable"), false);
});

test("token state reports what mur install would actually authenticate with", () => {
  assert.equal(githubTokenState({ GITHUB_TOKEN: "ghp_abc" }), "present");
  assert.equal(githubTokenState({ GH_TOKEN: "ghp_abc" }), "gh-token-only");
  assert.equal(githubTokenState({}), "absent");
  // Set-but-empty reaches GitHub as an unauthenticated request, so it is not "present".
  assert.equal(githubTokenState({ GITHUB_TOKEN: "   " }), "absent");
  assert.equal(githubTokenState({ GITHUB_TOKEN: "", GH_TOKEN: "ghp_abc" }), "gh-token-only");
});

test("guidance without a token names the variable, the export and the retry", () => {
  const joined = buildRateLimitGuidance("absent", "mur install").join("\n");
  assert.ok(joined.includes("GitHub rate limit reached"));
  assert.ok(joined.includes("export GITHUB_TOKEN="));
  assert.ok(joined.includes("mur install"));
});

test("guidance for a gh-only environment renames the variable rather than asking for a new token", () => {
  const joined = buildRateLimitGuidance("gh-token-only", "mur install").join("\n");
  assert.ok(joined.includes('export GITHUB_TOKEN="$GH_TOKEN"'));
  assert.ok(!joined.includes("gh auth token"));
});

test("guidance with a token set says to wait rather than to authenticate again", () => {
  const joined = buildRateLimitGuidance("present", "cd /work && mur install").join("\n");
  assert.ok(joined.includes("GITHUB_TOKEN is set"));
  assert.ok(!joined.includes("export GITHUB_TOKEN="));
  assert.ok(joined.includes("cd /work && mur install"));
});
