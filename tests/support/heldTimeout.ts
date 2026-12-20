// Puts one deadline in a test's hands: the code under test asks for a timeout of a known
// length, and the test says when it passes. How long anything takes then decides nothing.
import type { TestContext } from "node:test";

export interface HeldTimeouts {
  /** How many timeouts of exactly `ms` were asked for so far. */
  count(): number;
  /** Runs the callback of the `index`th one, as if its time had passed. */
  fire(index: number): void;
}

/**
 * Until the test ends, a global `setTimeout` of exactly `ms` does not run by itself; `onHeld`
 * is told of each. Every other delay runs as usual, so a retry or a poll never hangs.
 */
export function holdTimeouts(t: TestContext, ms: number, onHeld: () => void = () => {}): HeldTimeouts {
  const real = globalThis.setTimeout;
  const held: (() => void)[] = [];
  const hold = (callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) => {
    if (delay !== ms) return real(callback, delay, ...args);
    held.push(() => callback(...args));
    onHeld();
    // A real handle, so clearTimeout and unref work on it; it never keeps the file open.
    return real(() => {}, 2 ** 31 - 1).unref();
  };
  t.mock.method(globalThis, "setTimeout", hold as typeof setTimeout);
  return { count: () => held.length, fire: (index) => held[index]() };
}
