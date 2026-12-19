// S3: readAttachments keeps exactly the entries murmur sends, in order.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readAttachments, defaultAttachmentsDir, attachmentCachePath, ATTACHMENT_MEDIA_TYPES } from "../src/attachments.js";

const sha = (c: string) => c.repeat(64);
const good = (c: string, mediaType = "image/png") => ({ mediaType, sizeBytes: 100, sha256: sha(c), url: `/attachments/tsk_1/${sha(c)}` });

test("valid entries are kept in order, bad ones beside them dropped", () => {
  const raw = {
    attachments: [
      good("a"),
      { ...good("b"), url: `http://evil.example/attachments/tsk_1/${sha("b")}` },
      { ...good("c"), url: `/elsewhere/${sha("c")}` },
      { ...good("d"), url: `//evil.example/attachments/x` },
      { ...good("e"), sha256: "E".repeat(64) },
      { ...good("f"), sha256: "f".repeat(63) },
      good("1", "image/svg+xml"),
      { ...good("2"), sizeBytes: -1 },
      { ...good("3"), sizeBytes: 1.5 },
      { ...good("4"), sizeBytes: "100" },
      null,
      "nope",
      good("5", "image/jpeg"),
      good("6", "image/gif"),
      good("7", "image/webp"),
      { ...good("8"), sizeBytes: 0 },
    ],
  };
  assert.deepEqual(readAttachments(raw).map((r) => r.sha256[0]), ["a", "5", "6", "7", "8"]);
  assert.deepEqual(readAttachments(raw)[0], good("a"));
});

test("a missing key, a non-array, or [] gives []", () => {
  assert.deepEqual(readAttachments({}), []);
  assert.deepEqual(readAttachments({ attachments: [] }), []);
  assert.deepEqual(readAttachments({ attachments: "x" }), []);
  assert.deepEqual(readAttachments(undefined), []);
  assert.deepEqual(readAttachments(null), []);
});

test("the cache folder and file names", () => {
  assert.equal(defaultAttachmentsDir("/home/u"), "/home/u/.nexus/attachments");
  assert.deepEqual(ATTACHMENT_MEDIA_TYPES, ["image/png", "image/jpeg", "image/gif", "image/webp"]);
  const exts = ATTACHMENT_MEDIA_TYPES.map((m) => attachmentCachePath("/c", good("a", m) as never));
  assert.deepEqual(exts, [`/c/${sha("a")}.png`, `/c/${sha("a")}.jpg`, `/c/${sha("a")}.gif`, `/c/${sha("a")}.webp`]);
});
