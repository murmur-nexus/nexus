import fs from "node:fs";

// The single content writer (D3). Every BoardService opened on one content file
// in this process shares one queue, keyed by the file's real path, which runs
// one write at a time in arrival order. Across processes the content file's write lock
// serialises, and busy is retried (D4).

interface QueueEntry {
  tail: Promise<unknown>;
  refs: number;
}

const queues = new Map<string, QueueEntry>();

export class WriterQueue {
  private released = false;

  private constructor(
    private readonly key: string,
    private readonly entry: QueueEntry,
  ) {}

  /** Joins the queue for `file`, creating it if this is the first service on the file. */
  static acquire(file: string): WriterQueue {
    const key = fs.realpathSync(file);
    let entry = queues.get(key);
    if (!entry) {
      entry = { tail: Promise.resolve(), refs: 0 };
      queues.set(key, entry);
    }
    entry.refs++;
    return new WriterQueue(key, entry);
  }

  /** Runs `job` after every job queued before it on this file has settled. */
  run<T>(job: () => Promise<T>): Promise<T> {
    const result = this.entry.tail.then(job);
    this.entry.tail = result.catch(() => undefined);
    return result;
  }

  /** Leaves the queue; the last service to leave removes it. Idempotent. */
  release(): void {
    if (this.released) return;
    this.released = true;
    if (--this.entry.refs === 0 && queues.get(this.key) === this.entry) queues.delete(this.key);
  }
}

/** For tests: how many content files currently have a writer queue in this process. */
export function writerQueueCount(): number {
  return queues.size;
}
