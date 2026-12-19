// Child process for tests/triggers.lease.test.ts: a window over <folder> adds a project
// trigger, so it claims its lease (ttl <ttlMs>), says `claimed <expiresAt>` and keeps
// running, heartbeating nothing, until it is killed.
//
//   triggerLeaseChild.ts <folder> <ttlMs>
import { TriggerSet } from "../../src/triggers/runner.js";
import { ApprovalKey, approvalKeyPath } from "../../src/triggers/seal.js";
import { TriggerStore } from "../../src/triggers/store.js";

const [dir, ttl] = process.argv.slice(2);
if (!dir || !ttl) throw new Error("usage: triggerLeaseChild.ts <folder> <ttlMs>");
const ttlMs = Number(ttl);

const store = TriggerStore.open(dir, { key: new ApprovalKey(approvalKeyPath(), dir) });
if ("refused" in store) throw new Error(store.refused);
const set = new TriggerSet(
  {
    now: Date.now,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    // A check that never ends: the trigger stays waiting.
    runCheck: () => new Promise(() => {}),
  },
  { store, lease: { ttlMs, heartbeatMs: 3_600_000, scanMs: 3_600_000 } },
);
const added = set.add({ label: "held", command: "false", cwd: dir, everyMs: 60_000, forMs: 600_000 }, "person");
if ("refused" in added) throw new Error(added.refused);
const lease = store.read().leases.get(added.id)!;
process.stdout.write(`claimed ${lease.expiresAt}\n`);
setInterval(() => {}, 1_000);
