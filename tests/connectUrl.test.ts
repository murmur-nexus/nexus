// Real SDK connect() (no client.ts mock) behind capsuleUrl(): scheme errors
// name http/https, and a schemeless address with nothing listening is reported
// as not reachable rather than as a parse error.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";

import { connect, CapsuleNotReachableError } from "../src/client.js";
import { capsuleUrl } from "../src/capsuleRegistry.js";

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("connect() behind capsuleUrl()", () => {
  for (const url of ["ftp://host:1", "ws://host:1"]) {
    test(`${url} is rejected naming http or https`, async () => {
      await assert.rejects(connect(capsuleUrl(url)), (err: Error) => {
        assert.match(err.message, /http or https/);
        assert.ok(!(err instanceof CapsuleNotReachableError));
        return true;
      });
    });
  }

  test("a schemeless address nothing listens on is not reachable, not invalid", async () => {
    const port = await freePort();
    await assert.rejects(connect(capsuleUrl(`127.0.0.1:${port}`)), (err: Error) => {
      assert.ok(err instanceof CapsuleNotReachableError);
      assert.doesNotMatch(err.message, /Invalid/);
      return true;
    });
  });
});
