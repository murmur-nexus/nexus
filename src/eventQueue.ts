import type { A2AEvent } from "./client.js";

/**
 * An async iterable a producer pushes into and one consumer drains.
 *
 * The capsule's event feed is session-wide: one `watchSession` connection
 * carries every task's events, discriminated by task id. Each task's consumer
 * still wants to read a stream of only its own events, in order, and to end when
 * that task does — so the watch dispatcher fans out into one of these per task.
 *
 * Bounded only by how fast the consumer drains; a task's events are a turn's
 * worth, and the alternative to buffering them is dropping them.
 */
export class EventQueue implements AsyncIterable<A2AEvent> {
  private pending: A2AEvent[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(event: A2AEvent): void {
    if (this.closed) return;
    this.pending.push(event);
    this.flushWaiter();
  }

  /** Ends the iteration once everything already pushed has been read. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flushWaiter();
  }

  private flushWaiter(): void {
    const wake = this.wake;
    this.wake = null;
    wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<A2AEvent> {
    while (true) {
      while (this.pending.length > 0) {
        yield this.pending.shift() as A2AEvent;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }
}
