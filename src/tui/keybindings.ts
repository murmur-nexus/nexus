// Keybinding table
//
// Maps a key spec (as accepted by matchesKey — "pageup", "ctrl+c", "q", …) to
// a handler. TUI and App each register their own bindings at construction
// time instead of hardcoding an if-chain in their input-handling code.
//
// Dispatch walks registrations newest-first so the most recently constructed
// owner (in practice, always the single active TUI/App pair) wins a spec
// collision; a handler that declines to consume (e.g. "q" only quits when
// the input line is empty) falls through to older registrations, then to
// the caller's own fallback chain.

import type { KeyEvent } from "./keys.js";
import { matchesKey } from "./keys.js";

type KeyHandler = (event: KeyEvent) => { consume: boolean } | void;

interface Binding {
  spec: string;
  handler: KeyHandler;
}

const bindings: Binding[] = [];

/**
 * Adds a binding, and returns the function that removes exactly this registration.
 * Removing it twice is harmless; a caller that never leaves can ignore it.
 */
export function registerKeybinding(spec: string, handler: KeyHandler): () => void {
  const binding: Binding = { spec, handler };
  bindings.push(binding);
  return () => {
    const idx = bindings.indexOf(binding);
    if (idx >= 0) bindings.splice(idx, 1);
  };
}

export function dispatchKeybinding(event: KeyEvent): { consume: boolean } | void {
  for (let i = bindings.length - 1; i >= 0; i--) {
    const { spec, handler } = bindings[i];
    if (!matchesKey(event, spec)) continue;
    const result = handler(event);
    if (result?.consume) return result;
  }
}
