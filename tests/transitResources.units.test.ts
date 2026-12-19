// Byte sizes as a preset writes them (capacity.memory_reserve), and as Transit prints them.
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatGB, formatSize, parseByteSize } from "../src/transit/resources/index.js";

test("parseByteSize reads plain bytes, decimal units and binary units, with or without a space", () => {
  const cases: [string | number, number][] = [
    ["0", 0],
    ["1024", 1024],
    [512, 512],
    [1.9, 1],
    ["10B", 10],
    ["1KB", 1000],
    ["1.5 MB", 1_500_000],
    ["2GB", 2e9],
    ["1TB", 1e12],
    ["1KiB", 1024],
    ["512 MiB", 512 * 2 ** 20],
    ["1GiB", 2 ** 30],
    ["1.5GiB", 1.5 * 2 ** 30],
    ["2 TiB", 2 * 2 ** 40],
    ["0.5", 0],
    ["1.25 KB", 1250],
    [".5KiB", 512],
  ];
  for (const [text, bytes] of cases) assert.equal(parseByteSize(text), bytes, String(text));
});

test("parseByteSize rounds down to whole bytes", () => {
  assert.equal(parseByteSize("1.0009KB"), 1000);
  assert.equal(parseByteSize("0.3 KiB"), 307);
});

test("parseByteSize refuses negatives, unknown units and other text", () => {
  for (const text of ["-1", "-1GiB", "1 gib", "1GIB", "1 G", "1Gb", "GiB", "", "1  GiB", "1e3", "one GiB", "1,5GiB", "∞"]) {
    assert.throws(() => parseByteSize(text), TypeError, JSON.stringify(text));
  }
  assert.throws(() => parseByteSize(-5), TypeError);
  assert.throws(() => parseByteSize(Number.NaN), TypeError);
});

test("formatGB prints one decimal of 1e9 bytes, never below zero", () => {
  assert.equal(formatGB(1.7e9), "1.7 GB");
  assert.equal(formatGB(926_258_176), "0.9 GB");
  assert.equal(formatGB(0), "0.0 GB");
  assert.equal(formatGB(-5e9), "0.0 GB");
  assert.equal(formatGB(1_099_511_627_776), "1099.5 GB");
});

test("formatSize names an exact GiB or MiB, and falls back to GB", () => {
  assert.equal(formatSize(2 ** 30), "1 GiB");
  assert.equal(formatSize(4 * 2 ** 30), "4 GiB");
  assert.equal(formatSize(512 * 2 ** 20), "512 MiB");
  assert.equal(formatSize(1536 * 2 ** 20), "1536 MiB");
  assert.equal(formatSize(2e9), "2.0 GB");
  assert.equal(formatSize(0), "0.0 GB");
});
