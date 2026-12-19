import { test, describe } from "node:test";
import assert from "node:assert/strict";

import { checkUrlSafety } from "../src/urlSafety.js";

describe("checkUrlSafety", () => {
  test("loopback hostnames produce no warning", () => {
    assert.equal(checkUrlSafety("http://127.0.0.1:8080"), null);
    assert.equal(checkUrlSafety("http://localhost:8080"), null);
    assert.equal(checkUrlSafety("http://[::1]:8080"), null);
  });

  test("a 127.0.0.0/8 address other than 127.0.0.1 is still loopback", () => {
    assert.equal(checkUrlSafety("http://127.5.6.7:8080"), null);
  });

  test("non-loopback addresses produce a warning", () => {
    for (const url of ["http://0.0.0.0:8080", "http://192.168.1.5:8080", "http://example.com:8080"]) {
      const warning = checkUrlSafety(url);
      assert.notEqual(warning, null, url);
    }
  });

  test("warning detail states 'not loopback' and the consequences, without claiming verification", () => {
    const warning = checkUrlSafety("http://192.168.1.5:8080");
    assert.ok(warning);
    assert.match(warning!.detail, /not loopback/i);
    assert.match(warning!.detail, /event stream/i);
    assert.match(warning!.detail, /cancel/i);
    assert.doesNotMatch(warning!.detail, /verified/i);
    assert.doesNotMatch(warning!.detail, /confirmed unsafe/i);
  });

  test("an unparsable URL is treated as non-loopback rather than throwing", () => {
    assert.doesNotThrow(() => checkUrlSafety("not a url"));
    assert.notEqual(checkUrlSafety("not a url"), null);
  });
});
