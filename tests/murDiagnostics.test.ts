import { test } from "node:test";
import assert from "node:assert/strict";

import { explainMurDiagnostic, explainMurFailure, parseMurDiagnostics } from "../src/murDiagnostics.js";

const E_RUN_008 =
  "error[E-RUN-008]: missing artifacts: murmur/tool-x@1.0.0, ana/y@2.0.0\n" +
  "  hint: run `mur install` to install all manifest dependencies\n";
const E_RUN_003_ENTRY = "error[E-RUN-003]: murmur.lock missing artifact entry for 'murmur/tool-editor'\n";
const E_RUN_003_LOCK_VERSION =
  "error[E-RUN-003]: invalid murmur.lock: unsupported lock_version 2 (expected 3) — delete murmur.lock and run `mur install` to regenerate it\n";
const E_MAN_003_BARE =
  "error[E-MAN-003]: murmur.yaml: invalid artifact name in 'artifacts[0].name': 'murmur-tool-editor' is not a full artifact name: an artifact is named <scope>/<name>\n" +
  "  hint: name it with its scope: 'murmur/tool-editor' for one Murmur publishes, '<owner>/murmur-tool-editor' for one published from github.com/<owner>, or 'local/murmur-tool-editor' for one installed from a .mur.zip file\n";
const E_MAN_003_MUR_VERSION =
  "error[E-MAN-003]: murmur.yaml: 'mur_version' is not a top-level key — the mur release a deploy installs is pinned as 'deploy.mur_version'\n" +
  "  hint: move the pin under deploy: as deploy.mur_version — only mur deploy reads it, to choose the mur it installs on the target\n";
const E_WIT_LEVEL_001 =
  "error[E-WIT-LEVEL-001]: artifact 'murmur/tool-editor@0.7.0' does not fit WIT level 1, the level this mur serves: it imports murmur:tool/types@0.2.0, and level 1 has murmur:tool@0.1.0\n" +
  "  hint: pin murmur/tool-editor@0.6.0, the newest version that fits WIT level 1\n";
const E_REG_001_NO_FIT =
  "error[E-REG-001]: no version of murmur/tool-editor in github:murmur-nexus/murmur-artifacts fits WIT level 1, the level this mur serves; the newest is 0.7.0, built for level 2\n";
const E_REG_006 =
  "error[E-REG-006]: github:murmur-nexus/murmur-artifacts did not answer: 403 Forbidden: API rate limit exceeded for 1.2.3.4\n";
const E_REG_007 =
  "error[E-REG-007]: 'murmur-tool-editor' is not a full artifact name: an artifact is named <scope>/<name>\n";

test("parses each of mur's diagnostics with its code, message and hint", () => {
  assert.deepEqual(parseMurDiagnostics(E_RUN_008), [
    {
      code: "E-RUN-008",
      message: "missing artifacts: murmur/tool-x@1.0.0, ana/y@2.0.0",
      hint: "run `mur install` to install all manifest dependencies",
    },
  ]);
  assert.deepEqual(parseMurDiagnostics(E_RUN_003_ENTRY), [
    { code: "E-RUN-003", message: "murmur.lock missing artifact entry for 'murmur/tool-editor'" },
  ]);
  assert.equal(parseMurDiagnostics(E_RUN_003_LOCK_VERSION)[0].code, "E-RUN-003");
  assert.match(parseMurDiagnostics(E_RUN_003_LOCK_VERSION)[0].message, /unsupported lock_version 2/);

  const [bare] = parseMurDiagnostics(E_MAN_003_BARE);
  assert.equal(bare.code, "E-MAN-003");
  assert.match(bare.message, /is not a full artifact name/);
  assert.match(bare.hint ?? "", /^name it with its scope: 'murmur\/tool-editor'/);

  const [murVersion] = parseMurDiagnostics(E_MAN_003_MUR_VERSION);
  assert.match(murVersion.message, /'mur_version' is not a top-level key/);
  assert.match(murVersion.hint ?? "", /^move the pin under deploy:/);

  const [wit] = parseMurDiagnostics(E_WIT_LEVEL_001);
  assert.equal(wit.code, "E-WIT-LEVEL-001");
  assert.match(wit.hint ?? "", /pin murmur\/tool-editor@0\.6\.0/);

  assert.equal(parseMurDiagnostics(E_REG_001_NO_FIT)[0].code, "E-REG-001");
  assert.equal(parseMurDiagnostics(E_REG_001_NO_FIT)[0].hint, undefined);
  assert.equal(parseMurDiagnostics(E_REG_006)[0].code, "E-REG-006");
});

test("finds diagnostics embedded in the SDK's launch-failure text", () => {
  const reason =
    "spawnCapsule: `mur run` exited before emitting the JSON readiness line (code 1, signal null)\n" +
    "Captured stderr:\n" +
    "  " + E_MAN_003_BARE;
  const [d] = parseMurDiagnostics(reason);
  assert.equal(d.code, "E-MAN-003");
  assert.ok(d.hint);
});

test("a hint belongs only to the error it follows", () => {
  const ds = parseMurDiagnostics(E_RUN_003_ENTRY + E_RUN_008);
  assert.equal(ds.length, 2);
  assert.equal(ds[0].hint, undefined);
  assert.equal(ds[1].hint, "run `mur install` to install all manifest dependencies");
});

test("text with no diagnostic parses to nothing", () => {
  assert.deepEqual(parseMurDiagnostics(""), []);
  assert.deepEqual(parseMurDiagnostics("Could not reach the capsule: connect ECONNREFUSED"), []);
  assert.deepEqual(parseMurDiagnostics("error: something else\n  hint: not mur's"), []);
});

test("each version-surface refusal has its headline", () => {
  const headline = (text: string) => explainMurDiagnostic(parseMurDiagnostics(text)[0]);
  assert.equal(headline(E_WIT_LEVEL_001), "An artifact does not fit the WIT level the installed mur serves.");
  assert.equal(headline(E_REG_001_NO_FIT), "No published version of this artifact fits the installed mur.");
  assert.equal(headline(E_MAN_003_BARE), "This manifest names an artifact without its scope.");
  assert.equal(headline(E_REG_007), "This manifest names an artifact without its scope.");
  assert.equal(
    headline(E_MAN_003_MUR_VERSION),
    "This manifest pins mur_version at the top level; mur reads it only as deploy.mur_version.",
  );
  assert.equal(headline(E_REG_006), "The artifact source did not answer.");
});

test("anything else has no headline", () => {
  const headline = (text: string) => explainMurDiagnostic(parseMurDiagnostics(text)[0]);
  assert.equal(headline(E_RUN_008), undefined);
  assert.equal(headline(E_RUN_003_ENTRY), undefined);
  assert.equal(headline("error[E-REG-001]: could not resolve 'murmur/tool-editor'"), undefined);
  assert.equal(headline("error[E-MAN-003]: manifest is missing required field `name`"), undefined);
});

test("explainMurFailure gives the first headline in the text", () => {
  assert.equal(
    explainMurFailure("Captured stderr:\n" + E_RUN_008 + E_MAN_003_MUR_VERSION + E_REG_006),
    "This manifest pins mur_version at the top level; mur reads it only as deploy.mur_version.",
  );
  assert.equal(explainMurFailure(E_RUN_008), undefined);
  assert.equal(explainMurFailure("plain transport error"), undefined);
});
