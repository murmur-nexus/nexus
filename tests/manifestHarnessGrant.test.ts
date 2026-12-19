import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse } from "yaml";

import { readHarnessGrants, reconcileHarnessGrant } from "../src/manifestHarnessGrant.js";

const OLD = `name: quiet-harbor-123
version: "1.0.0"

artifacts:
  - name: murmur/driver-claude-code
    runtime: driver
    version: "0.9.0"

capabilities:
  env:
    allow:
      - HOME
      - PATH
  containment: advisory
  shell:
    allow:
      - bash

inference:
  transport: process
  system_prompt_file: ./instructions.md
  driver:
    artifact: murmur/driver-claude-code
`;

const grants = (text: string) => {
  const caps = parse(text).capabilities;
  return { paths: caps.harness?.paths, allow: caps.network?.allow };
};

describe("reconcileHarnessGrant", () => {
  test("adds the harness path and the Anthropic host to a manifest that has neither", () => {
    const result = reconcileHarnessGrant(OLD);
    assert.equal(result.changed, true);
    assert.equal(result.refused, undefined);
    assert.deepEqual(grants(result.text), {
      paths: [{ path: "~/.claude", access: "read-write" }],
      allow: ["api.anthropic.com"],
    });
    assert.equal(parse(result.text).capabilities.shell.allow[0], "bash");
  });

  test("changes only the inserted lines: the result is the input plus the grant, byte for byte", () => {
    const withFlow = OLD.replace("      - bash\n", "      - bash\n  limits: { deadline_seconds: 5 }\n").replace(
      "  system_prompt_file: ./instructions.md\n",
      "  system_prompt_file: ./instructions.md\n  instruction_files: [AGENTS.md, CLAUDE.md]\n",
    );
    const expected = withFlow.replace(
      "  limits: { deadline_seconds: 5 }\n",
      "  limits: { deadline_seconds: 5 }\n  harness:\n    paths:\n      - path: ~/.claude\n        access: read-write\n  network:\n    allow:\n      - api.anthropic.com\n",
    );
    assert.equal(reconcileHarnessGrant(withFlow).text, expected);
  });

  test("a flow list gets the host inserted before its bracket, an empty one is filled", () => {
    const flow = OLD.replace("  shell:\n", "  network:\n    allow: [ en.wikipedia.org, export.arxiv.org ]\n  shell:\n");
    assert.ok(reconcileHarnessGrant(flow).text.includes("    allow: [ en.wikipedia.org, export.arxiv.org, api.anthropic.com ]\n"));
    const empty = OLD.replace("  shell:\n", "  network:\n    allow: []\n  shell:\n");
    assert.ok(reconcileHarnessGrant(empty).text.includes("    allow: [api.anthropic.com]\n"));
    const paths = OLD.replace("  shell:\n", "  harness:\n    paths: []\n  shell:\n");
    assert.ok(reconcileHarnessGrant(paths).text.includes("    paths: [{ path: ~/.claude, access: read-write }]\n"));
  });

  test("keeps CRLF line endings and adds a missing final newline's worth of lines at the end", () => {
    const crlf = OLD.replace(/\n/g, "\r\n");
    const out = reconcileHarnessGrant(crlf).text;
    assert.ok(!/[^\r]\n/.test(out), "every line break is still CRLF");
    assert.equal(parse(out).capabilities.network.allow[0], "api.anthropic.com");
    const noCaps = OLD.slice(0, OLD.indexOf("capabilities:")) + OLD.slice(OLD.indexOf("inference:"));
    const bare = reconcileHarnessGrant(noCaps.trimEnd()).text;
    assert.equal(parse(bare).capabilities.harness.paths[0].path, "~/.claude");
  });

  test("a second pass changes nothing", () => {
    const once = reconcileHarnessGrant(OLD).text;
    const twice = reconcileHarnessGrant(once);
    assert.equal(twice.changed, false);
    assert.equal(twice.text, once);
  });

  test("keeps hand-written comments", () => {
    const text = OLD.replace("  containment: advisory\n", "  # advisory on purpose\n  containment: advisory\n");
    assert.ok(reconcileHarnessGrant(text).text.includes("# advisory on purpose"));
  });

  test("appends to an existing network.allow without touching its entries", () => {
    const text = OLD.replace("  shell:\n", "  network:\n    allow: [en.wikipedia.org]\n  shell:\n");
    assert.deepEqual(grants(reconcileHarnessGrant(text).text).allow, ["en.wikipedia.org", "api.anthropic.com"]);
  });

  test("appends to an existing harness.paths", () => {
    const text = OLD.replace("  shell:\n", "  harness:\n    paths:\n      - { path: ~/.cache/x, access: read }\n  shell:\n");
    assert.deepEqual(grants(reconcileHarnessGrant(text).text).paths, [
      { path: "~/.cache/x", access: "read" },
      { path: "~/.claude", access: "read-write" },
    ]);
  });

  test("leaves a manifest that already grants both byte-for-byte, a trailing-slash path and a URL entry included", () => {
    const text = OLD.replace(
      "  shell:\n",
      "  harness:\n    paths:\n      - { path: ~/.claude/, access: read-write }\n  network:\n    allow: [\"https://api.anthropic.com\"]\n  shell:\n",
    );
    const result = reconcileHarnessGrant(text);
    assert.equal(result.changed, false);
    assert.equal(result.text, text);
  });

  test("an http:// or non-443 entry does not admit the host, so the host is added", () => {
    for (const entry of ["http://api.anthropic.com", "api.anthropic.com:8443"]) {
      const text = OLD.replace("  shell:\n", `  network:\n    allow: ["${entry}"]\n  shell:\n`);
      assert.deepEqual(grants(reconcileHarnessGrant(text).text).allow, [entry, "api.anthropic.com"]);
    }
  });

  test("handles empty capabilities blocks written with no value", () => {
    const text = OLD.replace("  shell:\n", "  harness:\n  network:\n  shell:\n");
    const result = reconcileHarnessGrant(text);
    assert.equal(result.refused, undefined);
    assert.deepEqual(grants(result.text), { paths: [{ path: "~/.claude", access: "read-write" }], allow: ["api.anthropic.com"] });
  });

  test("a manifest with no capabilities block gets one", () => {
    const text = OLD.slice(0, OLD.indexOf("capabilities:")) + OLD.slice(OLD.indexOf("inference:"));
    assert.deepEqual(grants(reconcileHarnessGrant(text).text), {
      paths: [{ path: "~/.claude", access: "read-write" }],
      allow: ["api.anthropic.com"],
    });
  });

  test("refuses, and changes nothing, when the path is granted read-only", () => {
    const text = OLD.replace("  shell:\n", "  harness:\n    paths:\n      - { path: ~/.claude, access: read }\n  network:\n    allow: [api.anthropic.com]\n  shell:\n");
    const result = reconcileHarnessGrant(text);
    assert.equal(result.changed, false);
    assert.match(result.refused ?? "", /less access/);
  });

  test("refuses a network.allow that is not a list", () => {
    const text = OLD.replace("  shell:\n", "  network:\n    allow: api.anthropic.com\n  shell:\n");
    const result = reconcileHarnessGrant(text);
    assert.equal(result.changed, false);
    assert.match(result.refused ?? "", /not a list/);
  });

  test("leaves an http capsule, a local driver and an unparsable manifest alone", () => {
    const http = OLD.replace("transport: process", "transport: http").replace("murmur/driver-claude-code\n", "murmur/driver-anthropic\n");
    const local = OLD.replace("artifact: murmur/driver-claude-code", "artifact: local/my-driver");
    for (const text of [http, local, "name: [unterminated\n", "name: x\n"]) {
      const result = reconcileHarnessGrant(text);
      assert.equal(result.changed, false);
      assert.equal(result.text, text);
      assert.equal(result.refused, undefined);
    }
  });
});

describe("readHarnessGrants", () => {
  test("reads the harness paths with their access and the allowed hosts", () => {
    const text = [
      "capabilities:",
      "  harness:",
      "    paths:",
      "      - { path: ~/.claude, access: read-write }",
      "      - ~/.cache/x",
      "  network:",
      "    allow: [api.anthropic.com]",
      "",
    ].join("\n");
    assert.deepEqual(readHarnessGrants(text), {
      paths: ["~/.claude (read-write)", "~/.cache/x"],
      hosts: ["api.anthropic.com"],
    });
  });

  test("a manifest with no capabilities, or unreadable YAML, grants nothing", () => {
    assert.deepEqual(readHarnessGrants("name: x\n"), { paths: [], hosts: [] });
    assert.deepEqual(readHarnessGrants("a: [unclosed\n"), { paths: [], hosts: [] });
  });
});
