// S8: the `credentials` preflight probe on a roster judges each `source:` member's manifest
// as it judges a single capsule's, and is unchecked only for what it cannot read: an installed
// member. The probe's cache key covers each member.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { defaultProbes, rosterCredentials, runPreflight, type PreflightCache, type ProbeResult } from "../src/transit/run/preflight.js";
import type { RunnableRoster } from "../src/transit/run/select.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-preflight-roster-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

function write(rel: string, text: string): string {
  const file = path.join(DIR, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

const ANTHROPIC =
  "name: local/api\nversion: 0.1.0\nartifacts:\n  - name: murmur/driver-anthropic\n    runtime: driver\n    version: \"0.5.0\"\ninference:\n  model: claude-haiku-4-5\n";
const UNKNOWN = "name: local/odd\nversion: 0.1.0\nartifacts:\n  - name: acme/driver-mystery\n    runtime: driver\ninference:\n  model: x\n";
const API = write("capsules/api/murmur.yaml", ANTHROPIC);
const ODD = write("capsules/odd/murmur.yaml", UNKNOWN);
write("capsules/api2/murmur.yaml", ANTHROPIC);

function roster(name: string, members: string): RunnableRoster {
  const file = write(`rosters/${name}/roster.yaml`, `roster_version: 1\nmembers:\n${members}`);
  return { kind: "roster", dir: path.dirname(file), file };
}
const source = (name: string, folder: string, entry = false) => `  - name: ${name}\n    source: ../../capsules/${folder}\n${entry ? "    entry: true\n" : ""}`;
const installed = (name: string, capsule: string, entry = false) => `  - name: ${name}\n    capsule: ${capsule}\n    version: 0.1.0\n${entry ? "    entry: true\n" : ""}`;

const MIXED = roster("mixed", source("lead", "api", true) + installed("peer", "local/peer") + source("odd", "odd"));
const INSTALLED_ONLY = roster("installed", installed("lead", "local/lead", true) + installed("peer", "local/peer"));

const neverConnect = async () => {
  throw new Error("no socket in this test");
};
const neverFetch = (async () => {
  throw new Error("no HTTP in this test");
}) as typeof fetch;
const home = fs.mkdtempSync(path.join(DIR, "home-"));
const probes = (env: NodeJS.ProcessEnv) => defaultProbes({ connect: neverConnect, fetch: neverFetch, env, home });

test("S8: a source: member is probed as a manifest; its failure fails the roster, naming the member", async () => {
  assert.deepEqual(await probes({})("credentials", MIXED), {
    ok: false,
    reason: "member lead: ANTHROPIC_API_KEY is set neither as credentials.ANTHROPIC_API_KEY in ~/.murmur/config.yaml nor in the environment",
  });
  assert.deepEqual(await probes({ ANTHROPIC_API_KEY: "sk-test" })("credentials", MIXED), { ok: true }, "one member checked passes it");
});

test("S8: a roster of installed members only is unchecked, naming each installed member once", async () => {
  assert.deepEqual(await probes({})("credentials", INSTALLED_ONLY), {
    ok: "unchecked",
    why:
      "member lead is the installed capsule local/lead@0.1.0, and transit reads a credential from a manifest file only; " +
      "member peer is the installed capsule local/peer@0.1.0, and transit reads a credential from a manifest file only",
  });
});

test("rosterCredentials: the first failure wins; members it could not judge are named with their reasons", async () => {
  const asked: string[] = [];
  const results: Record<string, ProbeResult> = {
    [API]: { ok: "unchecked", why: "api unknown" },
    [ODD]: { ok: false, reason: "odd failed" },
  };
  const probe = async (m: string) => (asked.push(m), results[m]);
  assert.deepEqual(await rosterCredentials(MIXED.kind === "roster" ? MIXED.file : "", probe), { ok: false, reason: "member odd: odd failed" });
  assert.deepEqual(asked, [API, ODD]);
  results[ODD] = { ok: "unchecked", why: "odd unknown" };
  assert.deepEqual(await rosterCredentials(MIXED.kind === "roster" ? MIXED.file : "", probe), {
    ok: "unchecked",
    why: "member lead: api unknown; member peer is the installed capsule local/peer@0.1.0, and transit reads a credential from a manifest file only; member odd: odd unknown",
  });
  const missing = await rosterCredentials(path.join(DIR, "nowhere", "roster.yaml"), probe);
  assert.equal(missing.ok, "unchecked");
});

test("S8: the preflight cache key covers each member, so rosters that differ only in a member's manifest share no result", async () => {
  const a = roster("cache-a", source("lead", "api", true));
  const b = roster("cache-b", source("lead", "api2", true));
  const same = roster("cache-same", source("lead", "api", true));
  const cache: PreflightCache = new Map();
  const seen: RunnableRoster[] = [];
  const probe = async (_p: unknown, r: RunnableRoster | null): Promise<ProbeResult> => (seen.push(r!), { ok: true });
  const run = (r: RunnableRoster) => runPreflight({ probes: ["credentials"], roster: r, probe, sleep: async () => undefined, cache });
  await run(a);
  await run(b);
  await run(same);
  assert.deepEqual(seen, [a, b], "a roster binding the same member manifests is answered from the cache");
});
