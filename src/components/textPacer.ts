import type { DisplayItem } from "../state.js";

/** Period of the live frame clock while text is still being revealed. */
export const PACE_FRAME_MS = 33;
/** A backlog this small is shown whole: normal streaming is never delayed. */
const PACE_PASSTHROUGH_CHARS = 80;
/** Every character is on screen no later than this long after it arrived. */
export const PACE_CATCHUP_MS = 1500;
/** Time constant of the drain: each frame reveals this fraction of the backlog. */
const PACE_DRAIN_MS = 500;
/** Slowest reveal rate while draining, in characters per second. */
const PACE_MIN_CPS = 400;

interface Arrival {
  at: number;
  /** Content length once this growth had arrived. */
  end: number;
}

interface TextState {
  content: string;
  complete: boolean;
  arrivals: Arrival[];
  revealed: number;
  lastView: number | null;
}

const WHITESPACE = /\s/;

/**
 * Meters streamed text onto the live frame. Text that arrives in a burst is
 * revealed at a steady pace on word boundaries; text that arrives at reading
 * speed passes straight through. Time is always an argument, never read here.
 */
export class TextPacer {
  private states = new Map<number, TextState>();

  /** Records what has arrived in each text item, by index, at `now`. */
  update(items: DisplayItem[], now: number): void {
    for (const index of [...this.states.keys()]) {
      if (items[index]?.kind !== "text") this.states.delete(index);
    }
    items.forEach((item, index) => {
      if (item.kind !== "text") return;
      let state = this.states.get(index);
      if (!state) {
        state = { content: "", complete: false, arrivals: [], revealed: 0, lastView: null };
        this.states.set(index, state);
      }
      const length = item.content.length;
      if (!item.content.startsWith(state.content)) {
        // Rewritten rather than extended: keep what is known to be there.
        state.arrivals = state.arrivals.filter((a) => a.end <= length);
        state.revealed = Math.min(state.revealed, length);
        state.content = item.content.slice(0, state.arrivals.at(-1)?.end ?? 0);
      }
      if (length > state.content.length) state.arrivals.push({ at: now, end: length });
      state.content = item.content;
      state.complete = item.complete;
    });
  }

  /** The items as they should be drawn at `now`; non-text items are passed through. */
  view(items: DisplayItem[], now: number): DisplayItem[] {
    return items.map((item, index) => {
      if (item.kind !== "text") return item;
      const state = this.states.get(index);
      if (!state || state.content !== item.content) return item;
      const revealed = this.advance(state, now);
      return {
        ...item,
        content: item.content.slice(0, revealed),
        complete: item.complete && revealed === item.content.length,
      };
    });
  }

  /** Whether the frame clock still has work: text unrevealed or still arriving. */
  pending(): boolean {
    for (const state of this.states.values()) {
      if (!state.complete || state.revealed < state.content.length) return true;
    }
    return false;
  }

  reset(): void {
    this.states.clear();
  }

  private advance(state: TextState, now: number): number {
    const { content, revealed } = state;
    const backlog = content.length - revealed;
    const dt = state.lastView === null ? PACE_FRAME_MS : Math.max(0, now - state.lastView);
    state.lastView = now;

    let target: number;
    if (backlog <= PACE_PASSTHROUGH_CHARS) {
      target = content.length;
    } else {
      const rate = Math.max(backlog / PACE_DRAIN_MS, PACE_MIN_CPS / 1000);
      target = Math.min(content.length, revealed + Math.floor(rate * dt));
      let snapped = target;
      while (snapped > revealed && !WHITESPACE.test(content[snapped] ?? " ")) snapped--;
      if (snapped > revealed) target = snapped;
    }

    for (const arrival of state.arrivals) {
      if (arrival.at + PACE_CATCHUP_MS <= now) target = Math.max(target, arrival.end);
    }
    state.arrivals = state.arrivals.filter((a) => a.end > target);
    state.revealed = Math.max(revealed, Math.min(target, content.length));
    return state.revealed;
  }
}
