import { test, describe } from "node:test";
import assert from "node:assert/strict";
import util from "node:util";

import { DOOR_TOKEN_ENV, doorRefusalMessage, doorTokenTransportRefusal, resolveUrlDoorToken } from "../src/doorToken.js";
import type { DoorContext, DoorRefusal, UrlDoorToken } from "../src/doorToken.js";
import type { CapsuleRecord } from "../src/capsuleRegistry.js";
import { capsuleRecord } from "./support/capsuleRecord.js";
import { WATCH_SCOPE } from "./support/fakeDoor.js";

const TOKEN = "mdt_secret_0123456789abcdef";

// `doorToken` is non-enumerable, as the SDK defines it, so a spread of the record would drop it.
function record(url: string, startedAt: string, doorToken?: string): CapsuleRecord {
  return capsuleRecord({ sessionId: `ses_${startedAt}`, url, startedAt, doorToken });
}

describe("resolveUrlDoorToken", () => {
  test("a non-empty MURMUR_DOOR_TOKEN wins over a matching record", () => {
    const found = resolveUrlDoorToken("127.0.0.1:4000", { [DOOR_TOKEN_ENV]: "from-env" }, [
      record("127.0.0.1:4000", "2026-01-01T00:00:00Z", "from-record"),
    ]);
    assert.equal(found?.origin, "env");
    assert.equal(found?.token, "from-env");
  });

  test("an empty MURMUR_DOOR_TOKEN counts as unset", () => {
    const found = resolveUrlDoorToken("127.0.0.1:4000", { [DOOR_TOKEN_ENV]: "" }, [
      record("127.0.0.1:4000", "2026-01-01T00:00:00Z", "from-record"),
    ]);
    assert.equal(found?.origin, "record");
    assert.equal(found?.token, "from-record");
  });

  test("matches a record across address forms", () => {
    const records = [record("127.0.0.1:4000", "2026-01-01T00:00:00Z", "from-record")];
    for (const url of ["127.0.0.1:4000", "http://127.0.0.1:4000", "http://127.0.0.1:4000/"]) {
      assert.equal(resolveUrlDoorToken(url, {}, records)?.token, "from-record", url);
    }
    assert.equal(
      resolveUrlDoorToken("http://localhost:4000", {}, [record("localhost:4000", "2026-01-01T00:00:00Z", "t")])?.token,
      "t",
    );
  });

  test("the newest of two matching records wins", () => {
    const records = [
      record("127.0.0.1:4000", "2026-01-01T00:00:00Z", "older"),
      record("http://127.0.0.1:4000", "2026-03-01T00:00:00Z", "newer"),
      record("127.0.0.1:4000", "2026-02-01T00:00:00Z", "middle"),
    ];
    assert.equal(resolveUrlDoorToken("127.0.0.1:4000", {}, records)?.token, "newer");
  });

  test("no match gives undefined: another port, another host, a record without a token, an unparseable url", () => {
    const records = [
      record("127.0.0.1:4001", "2026-01-01T00:00:00Z", "other-port"),
      record("localhost:4000", "2026-01-01T00:00:00Z", "other-host"),
      record("127.0.0.1:4000", "2026-01-01T00:00:00Z"),
    ];
    assert.equal(resolveUrlDoorToken("127.0.0.1:4000", {}, records), undefined);
    assert.equal(resolveUrlDoorToken("http://[::1", {}, records), undefined);
    assert.equal(resolveUrlDoorToken("127.0.0.1:4000", {}, []), undefined);
  });

  test("the token is hidden from JSON.stringify, util.inspect, Object.keys and spreading", () => {
    for (const found of [
      resolveUrlDoorToken("127.0.0.1:4000", { [DOOR_TOKEN_ENV]: TOKEN }, []),
      resolveUrlDoorToken("127.0.0.1:4000", {}, [record("127.0.0.1:4000", "2026-01-01T00:00:00Z", TOKEN)]),
    ]) {
      assert.ok(found);
      assert.equal(found.token, TOKEN);
      assert.ok(!JSON.stringify(found).includes(TOKEN));
      assert.ok(!util.inspect(found, { depth: 8 }).includes(TOKEN));
      assert.deepEqual(Object.keys(found), ["origin"]);
      assert.equal(({ ...found } as { token?: string }).token, undefined);
    }
  });
});

describe("doorRefusalMessage", () => {
  const URL_ = "http://127.0.0.1:4000";
  const WIRE_NAMES = ["GetExtendedAgentCard", "SendMessage", "CancelTask", "murmur.WatchSession", "murmur.StopSession"];

  const refusals: DoorRefusal[] = [
    { status: 401, tokenPresented: false, reason: "unauthenticated" },
    { status: 401, tokenPresented: true, reason: "invalid_token" },
    { status: 403, tokenPresented: true, reason: "insufficient_scope", scope: WATCH_SCOPE },
    { status: 403, tokenPresented: true, reason: "peer_not_accepted" },
  ];
  const contexts: DoorContext[] = [
    { url: URL_, via: "url", origin: "none" },
    { url: URL_, via: "url", origin: "env" },
    { url: URL_, via: "url", origin: "record" },
    { url: URL_, via: "local", origin: "none" },
    { url: URL_, via: "local", origin: "record" },
  ];

  for (const refusal of refusals) {
    for (const context of contexts) {
      const label = `${refusal.status} presented=${refusal.tokenPresented} scope=${refusal.scope ?? "-"} via=${context.via} origin=${context.origin}`;
      test(label, () => {
        const message = doorRefusalMessage(refusal, context);
        assert.ok(message.includes(URL_), "names the address");
        assert.ok(message.includes(`HTTP ${refusal.status}`), "names the status");
        assert.equal(message.includes(DOOR_TOKEN_ENV), context.via === "url", "MURMUR_DOOR_TOKEN exactly for --url");
        if (context.via === "local") assert.ok(message.includes("`mur ps`"), "a local message points at mur ps");
        // A scope is a method name in murmur, so it is named once, as the scope, and is
        // the only method name the message holds.
        let rest = message;
        if (refusal.scope) {
          assert.ok(message.includes(`the scope ${refusal.scope}.`), "names the scope");
          assert.equal(message.split(refusal.scope).length - 1, 1, "names the scope once");
          rest = message.replace(`the scope ${refusal.scope}.`, "");
        }
        for (const wire of WIRE_NAMES) assert.ok(!rest.includes(wire), `no ${wire}`);
        assert.ok(!message.includes("Bearer"));
        assert.ok(!message.includes("[redacted]"));
        assert.ok(!message.includes("\n"), "one line");
      });
    }
  }

  test("a 401 with a token says which token was not accepted", () => {
    const refusal: DoorRefusal = { status: 401, tokenPresented: true };
    assert.match(doorRefusalMessage(refusal, { url: URL_, via: "url", origin: "env" }), /the token in MURMUR_DOOR_TOKEN/);
    assert.match(
      doorRefusalMessage(refusal, { url: URL_, via: "url", origin: "record" }),
      /door token from this machine's running record/,
    );
    assert.match(doorRefusalMessage(refusal, { url: URL_, via: "local", origin: "record" }), /mur ps/);
  });

  test("a local tokenless 401 on a mur that could not list says which mur, not that the record holds none", () => {
    const cannotList = ["The mur on $PATH, /m, could not answer `mur ps --json` (exit 2).", "  error: unexpected argument '--json' found"];
    const message = doorRefusalMessage({ status: 401, tokenPresented: false }, { url: URL_, via: "local", origin: "none", cannotList });
    assert.equal(
      message,
      [
        `The capsule at ${URL_} requires a door token, and nexus could not read it: mur could not list this machine's running capsules (HTTP 401).`,
        ...cannotList,
      ].join("\n"),
    );
    assert.ok(!message.includes("holds none"));
    // Without cannotList, the record's account stands.
    assert.match(doorRefusalMessage({ status: 401, tokenPresented: false }, { url: URL_, via: "local", origin: "none" }), /holds none/);
  });

  test("--url with nothing presented points at mur token", () => {
    const message = doorRefusalMessage({ status: 401, tokenPresented: false }, { url: URL_, via: "url", origin: "none" });
    assert.match(message, /mur token/);
    assert.match(message, /MURMUR_DOOR_TOKEN=\$\(mur token/);
  });
});

describe("doorTokenTransportRefusal", () => {
  const fromEnv = resolveUrlDoorToken("http://203.0.113.7:9", { [DOOR_TOKEN_ENV]: TOKEN }, [])!;
  const fromRecord: UrlDoorToken = resolveUrlDoorToken("http://203.0.113.7:9", {}, [
    record("http://203.0.113.7:9", "2026-01-01T00:00:00Z", TOKEN),
  ])!;

  test("https to any host, or http to a loopback host, may carry the token", () => {
    const allowed = [
      "http://localhost:41873",
      "localhost:41873",
      "http://127.0.0.1:1",
      "http://127.9.8.7:1",
      "http://[::1]:1",
      "https://door.example.com:8443",
      "https://203.0.113.7:9",
    ];
    for (const url of allowed) {
      for (const token of [fromEnv, fromRecord]) {
        assert.equal(doorTokenTransportRefusal(url, token), undefined, `${url} (${token.origin})`);
      }
    }
  });

  test("plain http to any other host, another scheme, or an address that does not parse is refused", () => {
    const refused = [
      "http://203.0.113.7:9",
      "203.0.113.7:9",
      "http://0.0.0.0:1",
      "http://[::ffff:127.0.0.1]:1",
      "http://192.168.1.5:1",
      "http://localhost.example.com:1",
      "ftp://localhost:1",
      "not a url",
    ];
    for (const url of refused) {
      for (const token of [fromEnv, fromRecord]) {
        const message = doorTokenTransportRefusal(url, token);
        assert.ok(message, `${url} (${token.origin}) is refused`);
        assert.ok(message.includes(url), `names ${url}`);
        assert.ok(!message.includes(TOKEN), "never the token");
      }
    }
  });

  test("the env token's refusal names MURMUR_DOOR_TOKEN, why, and what to do, and says to unset it", () => {
    const message = doorTokenTransportRefusal("http://203.0.113.7:9", fromEnv)!;
    assert.ok(message.includes("http://203.0.113.7:9"), message);
    assert.ok(message.includes(`the door token in ${DOOR_TOKEN_ENV}`), message);
    assert.ok(message.includes("plain http"), message);
    assert.ok(message.includes("unencrypted"), message);
    assert.ok(message.includes("loopback"), message);
    assert.ok(message.includes("https"), message);
    assert.ok(message.includes("`ssh -L 9:localhost:9 203.0.113.7` and then `nexus --url localhost:9`"), message);
    assert.ok(message.includes(`unset ${DOOR_TOKEN_ENV}`), message);
    assert.ok(!message.includes(TOKEN));
  });

  test("the record token's refusal names the running record, and does not mention MURMUR_DOOR_TOKEN", () => {
    const message = doorTokenTransportRefusal("http://203.0.113.7:9", fromRecord)!;
    assert.ok(message.includes("the door token from this machine's running record of it"), message);
    assert.ok(message.includes("plain http"), message);
    assert.ok(message.includes("unencrypted"), message);
    assert.ok(message.includes("ssh -L 9:localhost:9 203.0.113.7"), message);
    assert.ok(!message.includes(DOOR_TOKEN_ENV), message);
    assert.ok(!message.includes(TOKEN));
  });
});
