// `mur install` resolves every declared artifact through GitHub's REST API, which
// allows 60 requests an hour to an unauthenticated caller and counts them against the
// originating IP address rather than a user — so a shared address, a VPN exit, or a
// manifest with a handful of artifacts can exhaust the budget on a first run. A token
// raises the same budget to 5,000 requests an hour.
//
// Murmur already reads that token: the GitHub artifact source uses the `token` of the
// matching source in ~/.murmur/config.yaml and falls back to the `GITHUB_TOKEN`
// environment variable, which `mur install` inherits from this process. Nothing has to
// be configured for a bare `export GITHUB_TOKEN=…` to take effect — so the whole fix a
// rate-limited user needs is the variable, which is what the guidance below asks for.

// GitHub's own wording, returned in the JSON body of the 403 that `mur install` prints
// verbatim inside its `E-REG-006` failure. Matching the message rather than the status
// keeps this from firing on the other things a 403 means (a private repo, a revoked
// token), which authenticating would not fix.
const PRIMARY_RATE_LIMIT = /API rate limit exceeded/i;
// The separate limit GitHub applies to bursts, whose message never says "API".
const SECONDARY_RATE_LIMIT = /secondary rate limit/i;

/**
 * Whether `mur install` output reports a GitHub rate limit. Reads the combined stdout
 * and stderr the install streamed, not an exception: resolution failures arrive as
 * `mur`'s own printed diagnostic and a non-zero exit code.
 */
export function detectGitHubRateLimit(output: string): boolean {
  return PRIMARY_RATE_LIMIT.test(output) || SECONDARY_RATE_LIMIT.test(output);
}

/**
 * What the environment offers `mur install` for authentication.
 *
 * `gh-token-only` is worth distinguishing from `absent`: `GH_TOKEN` is the gh CLI's
 * convention and a user who has it set reasonably expects it to count, but murmur's
 * artifact source reads `GITHUB_TOKEN` alone, so that environment is still an
 * unauthenticated one.
 */
type GitHubTokenState = "present" | "gh-token-only" | "absent";

function nonEmpty(value: string | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function githubTokenState(env: NodeJS.ProcessEnv = process.env): GitHubTokenState {
  if (nonEmpty(env.GITHUB_TOKEN)) return "present";
  if (nonEmpty(env.GH_TOKEN)) return "gh-token-only";
  return "absent";
}

/**
 * The rate-limit explanation and the steps out of it, as render-ready lines.
 *
 * `instruction` is the same install command the screen already displays, so the retry
 * step and the heading name one command rather than two.
 *
 * Re-running is deliberately the last step and the exported variable the first: this
 * process cannot pick up an `export` performed in another terminal after it started,
 * so retrying in place would resolve unauthenticated all over again.
 */
export function buildRateLimitGuidance(state: GitHubTokenState, instruction: string): string[] {
  const lines = [
    "\x1b[1mGitHub rate limit reached\x1b[0m",
    "Artifacts resolve through GitHub's API, which allows 60 requests an hour without",
    "credentials — counted per IP address, so other machines on this network share it.",
    "A token raises the limit to 5,000 requests an hour.",
    "",
  ];

  if (state === "present") {
    // Authenticating is not the answer twice. Either the personal budget is genuinely
    // spent, or the token never reached the request — a value that is set but empty
    // after trimming, or one scoped to a different host, both read as unauthenticated.
    lines.push(
      "\x1b[2mGITHUB_TOKEN is set in this environment.\x1b[0m",
      "If it is valid, its own hourly budget is spent — wait for the window to reset,",
      "then run:",
      "",
      `  \x1b[1m${instruction}\x1b[0m`,
    );
    return lines;
  }

  if (state === "gh-token-only") {
    lines.push(
      "\x1b[2mGH_TOKEN is set, but mur reads GITHUB_TOKEN.\x1b[0m",
      "Export the value under the name mur reads, then run the install again:",
      "",
      "  \x1b[1mexport GITHUB_TOKEN=\"$GH_TOKEN\"\x1b[0m",
      `  \x1b[1m${instruction}\x1b[0m`,
    );
    return lines;
  }

  lines.push(
    "Export a token, then run the install again:",
    "",
    "  \x1b[1mexport GITHUB_TOKEN=$(gh auth token)\x1b[0m   \x1b[2m# or a token from github.com/settings/tokens\x1b[0m",
    `  \x1b[1m${instruction}\x1b[0m`,
    "",
    "\x1b[2mPublic artifacts need no scopes on the token — only the higher limit.\x1b[0m",
  );
  return lines;
}
