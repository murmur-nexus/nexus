// `nexus --unconfined`: the banner wording for each containment report, the flag
// combinations refused before anything starts, the reattach refusal, that no config
// file can turn it on, and that `--help` describes it.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { containmentBanner, unconfinedFlagConflict, unconfinedReattachRefusal } from "../src/unconfined.js";
import { loadConfig } from "../src/config.js";

const CONFLICT =
  "--unconfined cannot be combined with --url, --formation or --sealed: it applies only to a capsule nexus launches here, and it gives up the containment --sealed asks for.";

describe("containmentBanner", () => {
  test("mur reports unconfined, flag given", () => {
    assert.equal(
      containmentBanner(true, { reported: true, unconfined: true }),
      "UNCONFINED — mur reports this session runs as you",
    );
  });

  test("mur reports unconfined, flag not given", () => {
    assert.equal(
      containmentBanner(false, { reported: true, unconfined: true }),
      "UNCONFINED — mur reports this session runs as you",
    );
  });

  test("flag given, mur reports contained", () => {
    assert.equal(
      containmentBanner(true, { reported: true, unconfined: false }),
      "--unconfined was asked for, but mur reports this session contained",
    );
  });

  test("flag given, mur did not report, for each reason", () => {
    for (const reason of ["listing-failed", "not-listed", "no-unconfined-key"] as const) {
      assert.equal(
        containmentBanner(true, { reported: false, reason, detail: "mur said nothing" }),
        `--unconfined was asked for, but mur did not report this session's containment (${reason}): mur said nothing`,
      );
    }
  });

  test("flag given, no containment on the handle at all", () => {
    assert.equal(containmentBanner(true, undefined), "--unconfined was asked for, but mur did not report this session's containment");
  });

  test("no flag: a contained, unreported or missing report shows nothing", () => {
    assert.equal(containmentBanner(false, { reported: true, unconfined: false }), null);
    assert.equal(containmentBanner(false, { reported: false, reason: "not-listed", detail: "x" }), null);
    assert.equal(containmentBanner(false, undefined), null);
  });
});

describe("unconfinedFlagConflict", () => {
  test("refuses --unconfined with --url, --formation or --sealed", () => {
    assert.equal(unconfinedFlagConflict({ unconfined: true, url: "http://127.0.0.1:1", sealed: false }), CONFLICT);
    assert.equal(unconfinedFlagConflict({ unconfined: true, formation: "x", sealed: false }), CONFLICT);
    assert.equal(unconfinedFlagConflict({ unconfined: true, sealed: true }), CONFLICT);
    assert.equal(unconfinedFlagConflict({ unconfined: true, url: "", formation: "", sealed: true }), CONFLICT);
  });

  test("--unconfined alone is accepted", () => {
    assert.equal(unconfinedFlagConflict({ unconfined: true, sealed: false }), undefined);
  });

  test("without --unconfined nothing is refused here", () => {
    assert.equal(unconfinedFlagConflict({ unconfined: false, url: "http://x", formation: "x", sealed: true }), undefined);
  });
});

test("unconfinedReattachRefusal names the running session", () => {
  assert.equal(
    unconfinedReattachRefusal("ses_abc"),
    "--unconfined launches a capsule, but session ses_abc is still running, so nexus would reattach to it and launch nothing. Stop it first, or leave out --unconfined.",
  );
});

test("the nexus config file has no unconfined setting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unconfined-config-"));
  try {
    const file = path.join(dir, "nexus-config.json");
    fs.writeFileSync(file, JSON.stringify({ unconfined: true }));
    const config = loadConfig(file);
    assert.equal(Object.hasOwn(config, "unconfined"), false, JSON.stringify(config));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const repoRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const indexTs = path.join(repoRoot, "src", "index.ts");
const tsxLoader = import.meta.resolve("tsx");

function runNexus(cwd: string, home: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", tsxLoader, indexTs, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, TMPDIR: home },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("the nexus command", () => {
  test("--help describes --unconfined", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unconfined-help-")));
    try {
      const { code, stdout, stderr } = await runNexus(repoRoot, home, ["--help"]);
      assert.equal(code, 0, stderr);
      assert.ok(stdout.includes("--unconfined"), stdout);
      assert.ok(stdout.includes("No containment"), stdout);
      assert.ok(stdout.includes("adds murmur/hook-command-guard to the manifest when it has none"), stdout);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  test("--unconfined with --sealed, --url or --formation exits 1 with the conflict and writes nothing", async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unconfined-home-")));
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-unconfined-project-")));
    try {
      for (const extra of [["--sealed"], ["--url", "http://127.0.0.1:1"], ["--formation", "x"]]) {
        const { code, stderr } = await runNexus(project, home, ["--unconfined", ...extra]);
        assert.equal(code, 1, `${extra.join(" ")}: ${stderr}`);
        assert.equal(stderr.trim(), CONFLICT);
        assert.deepEqual(fs.readdirSync(project), []);
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(project, { recursive: true, force: true });
    }
  });
});
