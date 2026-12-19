import { test } from "node:test";
import assert from "node:assert/strict";

import { DEFAULT_ARTIFACTS, GITHUB_TOOL_ARTIFACT, RETIRED_FILE_TOOL, toolNameOf } from "../src/artifactNames.js";

test("toolNameOf is the part after the scope, or the whole name when there is none", () => {
  assert.equal(toolNameOf("murmur/tool-read"), "tool-read");
  assert.equal(toolNameOf("x"), "x");
  assert.equal(toolNameOf("local/tool-x"), "tool-x");
  assert.equal(toolNameOf(GITHUB_TOOL_ARTIFACT), "tool-github");
});

test("every default artifact is named under the murmur scope, with no murmur- prefix on its bare name", () => {
  for (const name of Object.values(DEFAULT_ARTIFACTS)) {
    assert.match(name, /^murmur\/[a-z0-9]+(-[a-z0-9]+)*$/);
    assert.ok(!toolNameOf(name).startsWith("murmur-"), name);
  }
});

test("the GitHub tool is Murmur's default artifact, not one of nexus's own", () => {
  assert.equal(GITHUB_TOOL_ARTIFACT, "murmur/tool-github");
  assert.equal(GITHUB_TOOL_ARTIFACT, DEFAULT_ARTIFACTS.toolGithub);
});

test("the four file tools are default artifacts, and the single editor they replaced is not", () => {
  assert.deepEqual(
    [DEFAULT_ARTIFACTS.toolRead, DEFAULT_ARTIFACTS.toolWrite, DEFAULT_ARTIFACTS.toolEdit, DEFAULT_ARTIFACTS.toolFind],
    ["murmur/tool-read", "murmur/tool-write", "murmur/tool-edit", "murmur/tool-find"],
  );
  assert.equal(RETIRED_FILE_TOOL, "murmur/tool-editor");
  assert.ok(!(Object.values(DEFAULT_ARTIFACTS) as string[]).includes(RETIRED_FILE_TOOL));
});

test("the board tool's relay is the name murmur-artifacts publishes it under (dea3857e)", () => {
  assert.equal(DEFAULT_ARTIFACTS.toolTransitBoardRelay, "murmur/tool-transit-board-relay");
  assert.equal(toolNameOf(DEFAULT_ARTIFACTS.toolTransitBoardRelay), "tool-transit-board-relay");
});
