// S4: fetching an attachment from an authenticated door — the token, refusals, the cache.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { AttachmentFetchError, AttachmentStore, fetchAttachment, readAttachment } from "../src/attachments.js";
import type { AttachmentRef } from "../src/attachments.js";
import { attachmentEntry, startFakeDoor } from "./support/fakeDoor.js";
import { pngBytes } from "./support/images.js";

const TOKEN = "mdt_fetch_token_0123456789abcdef";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nexus-attfetch-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const png = pngBytes(1440, 900, 300);
const other = pngBytes(10, 10, 20);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const ref = (entry: Record<string, unknown>) => readAttachment(entry) as AttachmentRef;

async function door() {
  return startFakeDoor({
    sessionId: "ses_fetch",
    token: TOKEN,
    attachments: [
      { taskId: "tsk_1", bytes: png, mediaType: "image/png" },
      // Served under a hash its bytes do not have.
      { taskId: "tsk_1", bytes: other, mediaType: "image/png", sha256: "0".repeat(64) },
    ],
  });
}

async function reason(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof AttachmentFetchError, String(err));
    return err.reason;
  }
  assert.fail("expected the fetch to fail");
}

test("the right token: sent as a bearer, the bytes cached 0600 in a 0700 folder, with the size in pixels", async () => {
  const d = await door();
  try {
    const cacheDir = path.join(tmp, "ok", "attachments");
    const r = ref(attachmentEntry({ taskId: "tsk_1", bytes: png, mediaType: "image/png" }));
    const got = await fetchAttachment({ doorUrl: d.url, token: TOKEN, ref: r, cacheDir });
    assert.equal(got.path, path.join(cacheDir, `${r.sha256}.png`));
    assert.deepEqual({ w: got.width, h: got.height }, { w: 1440, h: 900 });
    assert.deepEqual(fs.readFileSync(got.path), Buffer.from(png));
    assert.equal(fs.statSync(got.path).mode & 0o777, 0o600);
    assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
    const gets = d.requests.filter((q) => q.path.startsWith("/attachments/"));
    assert.equal(gets.length, 1);
    assert.equal(gets[0].authorization, `Bearer ${TOKEN}`);
    assert.equal(gets[0].path, r.url);
    assert.deepEqual(fs.readdirSync(cacheDir), [`${r.sha256}.png`], "no temp file left");

    // S4: a second fetch of a cached sha makes no request.
    const again = await fetchAttachment({ doorUrl: d.url, token: TOKEN, ref: r, cacheDir });
    assert.equal(again.path, got.path);
    assert.equal(d.requests.filter((q) => q.path.startsWith("/attachments/")).length, 1);
  } finally {
    await d.close();
  }
});

test("a wrong token, an unknown sha and mismatched bytes each say why; nothing is written", async () => {
  const d = await door();
  try {
    const cacheDir = path.join(tmp, "bad");
    const r = ref(attachmentEntry({ taskId: "tsk_1", bytes: png, mediaType: "image/png" }));
    assert.equal(await reason(fetchAttachment({ doorUrl: d.url, token: "wrong", ref: r, cacheDir })), "the door refused the token");
    assert.equal(await reason(fetchAttachment({ doorUrl: d.url, ref: r, cacheDir })), "the door refused the token", "no token at all");
    const unknown = ref(attachmentEntry({ taskId: "tsk_1", bytes: pngBytes(3, 3), mediaType: "image/png" }));
    assert.equal(await reason(fetchAttachment({ doorUrl: d.url, token: TOKEN, ref: unknown, cacheDir })), "no longer served by the capsule");
    const mismatched = ref(attachmentEntry({ taskId: "tsk_1", bytes: other, mediaType: "image/png", sha256: "0".repeat(64) }));
    assert.equal(await reason(fetchAttachment({ doorUrl: d.url, token: TOKEN, ref: mismatched, cacheDir })), "the bytes do not match their sha256");
    assert.ok(!fs.existsSync(cacheDir) || fs.readdirSync(cacheDir).length === 0, "no file left");
  } finally {
    await d.close();
  }
});

test("a non-loopback http door with a token is refused before any request", async () => {
  const calls: unknown[] = [];
  const fetchImpl = (async (...args: unknown[]) => { calls.push(args); throw new Error("must not be called"); }) as typeof fetch;
  const r = ref(attachmentEntry({ taskId: "tsk_1", bytes: png, mediaType: "image/png" }));
  const err = await fetchAttachment({ doorUrl: "http://192.0.2.10:7000", token: TOKEN, ref: r, cacheDir: path.join(tmp, "remote"), fetchImpl })
    .then(() => assert.fail("expected a refusal"), (e: unknown) => e as AttachmentFetchError);
  assert.ok(err instanceof AttachmentFetchError);
  assert.match(err.reason, /plain http/);
  assert.match(err.message, /Nexus will not send/);
  assert.ok(!err.message.includes(TOKEN) && !err.reason.includes(TOKEN), "the token is never in a message");
  assert.equal(calls.length, 0, "the door logs no request");
});

test("the url resolves against the door's origin only, with redirects refused", async () => {
  const seen: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    seen.push({ url: String(url), init });
    return new Response(Buffer.from(png), { status: 200 });
  }) as unknown as typeof fetch;
  const r = ref(attachmentEntry({ taskId: "tsk_9", bytes: png, mediaType: "image/png" }));
  await fetchAttachment({ doorUrl: "localhost:7811", token: TOKEN, ref: r, cacheDir: path.join(tmp, "origin"), fetchImpl });
  assert.equal(seen[0].url, `http://localhost:7811${r.url}`);
  assert.equal(seen[0].init.redirect, "error");
  assert.ok(seen[0].init.signal instanceof AbortSignal);
});

test("a body over the cap is refused", async () => {
  const fetchImpl = (async () => new Response(Buffer.from(png), { status: 200 })) as unknown as typeof fetch;
  const r = ref(attachmentEntry({ taskId: "tsk_1", bytes: png, mediaType: "image/png" }));
  assert.match(await reason(fetchAttachment({ doorUrl: "http://127.0.0.1:1", ref: r, cacheDir: path.join(tmp, "cap"), fetchImpl, maxBytes: 10 })), /larger than/);
});

test("the store fetches one at a time and reports each status", async () => {
  const d = await door();
  try {
    const changes: string[] = [];
    const store = new AttachmentStore({ cacheDir: path.join(tmp, "store"), door: () => ({ url: d.url, token: TOKEN }) });
    const r = ref(attachmentEntry({ taskId: "tsk_1", bytes: png, mediaType: "image/png" }));
    const missing = ref(attachmentEntry({ taskId: "tsk_1", bytes: pngBytes(4, 4), mediaType: "image/png" }));
    store.onChange = () => changes.push(`${store.status(r.sha256).state}/${store.status(missing.sha256).state}`);
    assert.equal(store.status(r.sha256).state, "unfetched");
    store.queue(r);
    store.queue(missing);
    store.queue(r);
    await store.idle();
    assert.equal(store.status(r.sha256).state, "ready");
    assert.deepEqual(store.status(missing.sha256), { state: "failed", reason: "no longer served by the capsule" });
    assert.deepEqual(changes, ["fetching/unfetched", "fetching/fetching", "ready/fetching", "ready/failed"]);
    assert.equal(sha(fs.readFileSync((store.status(r.sha256) as { path: string }).path)), r.sha256);
    const noDoor = new AttachmentStore({ cacheDir: path.join(tmp, "nodoor"), door: () => ({ url: undefined }) });
    assert.deepEqual(await noDoor.ensure(r), { state: "failed", reason: "no capsule door to fetch it from" });
  } finally {
    await d.close();
  }
});
