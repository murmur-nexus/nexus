// A fake door to try subscriptions by hand: `npx tsx tests/support/fakeDoorServe.ts <port>`
// listens on 127.0.0.1:<port> and prints one JSON line per SendMessage it takes,
// {"at":<epoch ms>,"text":<the message text>}. It exits on SIGINT or SIGTERM.
import { startFakeDoor, type FakeDoor } from "./fakeDoor.js";

const port = Number(process.argv[2]);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write("usage: npx tsx tests/support/fakeDoorServe.ts <port>\n");
  process.exit(2);
}

let printed = 0;
const door: FakeDoor = await startFakeDoor({ sessionId: "ses_fake_door_serve", port, distinctTaskIds: true });
process.stderr.write(`fake door listening on ${door.url}\n`);

/** Prints each SendMessage not printed yet. */
function flush(): void {
  const sends = door.requests.filter((r) => r.rpcMethod === "SendMessage");
  for (; printed < sends.length; printed++) {
    const message = sends[printed].params?.message as { parts?: { text?: unknown }[] } | undefined;
    const text = message?.parts?.map((p) => (typeof p.text === "string" ? p.text : "")).join("") ?? "";
    process.stdout.write(`${JSON.stringify({ at: Date.now(), text })}\n`);
  }
}
const poll = setInterval(flush, 50);

async function shutdown(): Promise<void> {
  clearInterval(poll);
  flush();
  await door.close();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
