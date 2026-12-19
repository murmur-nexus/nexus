// The host probe: MemAvailable and MemTotal from /proc/meminfo, vCPUs from
// Node; available memory unknown (never guessed) without a MemAvailable line;
// and the NEXUS_TRANSIT_HOST_FACTS file that replaces it all in tests.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HOST_FACTS_ENV, NO_MEMAVAILABLE_REASON, defaultHostProbe } from "../src/transit/resources/index.js";

const DIR = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nexus-host-")));
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

function write(name: string, text: string): string {
  const file = path.join(DIR, name);
  fs.writeFileSync(file, text);
  return file;
}

test("a meminfo file gives MemAvailable and MemTotal in bytes, and vCPUs from Node", () => {
  const meminfoFile = write(
    "meminfo",
    "MemTotal:       16000000 kB\nMemFree:          100000 kB\nMemAvailable:    9000000 kB\nBuffers:           1000 kB\n",
  );
  assert.deepEqual(defaultHostProbe({}, { meminfoFile }).read(), {
    memAvailableBytes: 9000000 * 1024,
    memoryUnknown: null,
    memTotalBytes: 16000000 * 1024,
    vcpus: os.availableParallelism(),
    source: "measured",
  });
});

test("no meminfo file: available memory is unknown with the reason, the total from os.totalmem()", () => {
  assert.deepEqual(defaultHostProbe({}, { meminfoFile: path.join(DIR, "absent") }).read(), {
    memAvailableBytes: null,
    memoryUnknown: "no MemAvailable in /proc/meminfo (Transit reads available memory only on Linux)",
    memTotalBytes: os.totalmem(),
    vcpus: os.availableParallelism(),
    source: "measured",
  });
  assert.equal(NO_MEMAVAILABLE_REASON, "no MemAvailable in /proc/meminfo (Transit reads available memory only on Linux)");
});

test("a meminfo file without a MemAvailable line: unknown, with its own MemTotal", () => {
  const meminfoFile = write("meminfo-old", "MemTotal:        2048 kB\nMemFree:          1024 kB\n");
  const facts = defaultHostProbe({}, { meminfoFile }).read();
  assert.deepEqual([facts.memAvailableBytes, facts.memoryUnknown, facts.memTotalBytes], [null, NO_MEMAVAILABLE_REASON, 2048 * 1024]);
});

test("a facts file replaces the host; memAvailableBytes null makes memory unknown, naming the file", () => {
  const full = write("full.json", JSON.stringify({ memAvailableBytes: 5, memTotalBytes: 10, vcpus: 2 }));
  assert.deepEqual(defaultHostProbe({ [HOST_FACTS_ENV]: full }).read(), {
    memAvailableBytes: 5,
    memoryUnknown: null,
    memTotalBytes: 10,
    vcpus: 2,
    source: { file: full },
  });
  const unknown = write("unknown.json", JSON.stringify({ memAvailableBytes: null, memTotalBytes: 10, vcpus: 2 }));
  assert.deepEqual(defaultHostProbe({ [HOST_FACTS_ENV]: unknown }).read(), {
    memAvailableBytes: null,
    memoryUnknown: `NEXUS_TRANSIT_HOST_FACTS ${unknown} gives no memAvailableBytes`,
    memTotalBytes: 10,
    vcpus: 2,
    source: { file: unknown },
  });
});

test("a malformed facts file throws, naming the file", () => {
  const broken = write("broken.json", "{ not json");
  assert.throws(() => defaultHostProbe({ [HOST_FACTS_ENV]: broken }).read(), (err: Error) => err.message.includes(broken));
  const wrong = write("wrong.json", JSON.stringify({ memAvailableBytes: "lots", memTotalBytes: 10, vcpus: 2 }));
  assert.throws(() => defaultHostProbe({ [HOST_FACTS_ENV]: wrong }).read(), (err: Error) => err.message.includes(wrong) && err.message.includes("memAvailableBytes"));
  const noCpu = write("nocpu.json", JSON.stringify({ memAvailableBytes: 1, memTotalBytes: 10, vcpus: 0 }));
  assert.throws(() => defaultHostProbe({ [HOST_FACTS_ENV]: noCpu }).read(), /vcpus/);
});
