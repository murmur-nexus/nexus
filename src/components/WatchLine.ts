import type { Focusable, KeyEvent } from "../tui/index.js";
import { wrapStyled } from "../tui/index.js";
import { watchLine } from "../watchMode.js";
import type { SteerContext, WatchExit, WatchOwner, WatchPhase } from "../watchMode.js";

/**
 * Stands in for the input area while a team member is only watched: a dim line that
 * says nothing typed is sent, or asks whether to steer, wrapped to the width rather
 * than cut, every row keeping its two-space indent. It swallows every key it is
 * given, so nothing typed can reach the input area behind it. Ctrl+C never gets here —
 * the App's binding takes it first.
 */
export class WatchLine implements Focusable {
  focused = false;
  private phase: WatchPhase = "watching";
  private requestPending = false;
  private canSwitch = false;
  private exit: WatchExit = "team";
  private owner: WatchOwner = "team";
  private steer: SteerContext | undefined;

  onSteerRequested?: () => void;
  onSteerConfirmed?: () => void;
  onSteerDeclined?: () => void;
  onBack?: () => void;
  /** Tab while watching: move the watch to the next member. Shift+Tab does nothing. */
  onSwitch?: () => void;
  /** Down while watching: go to whatever lies below the line. */
  onDown?: () => void;
  /** Enter while watching: open the newest image. */
  onEnter?: () => void;

  constructor(private member: string) {}

  setMember(member: string): void {
    this.member = member;
  }

  setPhase(phase: WatchPhase): void {
    this.phase = phase;
  }

  setRequestPending(pending: boolean): void {
    this.requestPending = pending;
  }

  setCanSwitch(canSwitch: boolean): void {
    this.canSwitch = canSwitch;
  }

  /** What Ctrl+C does, and whose work the watched capsule does: both only change the words. */
  setExit(exit: WatchExit, owner: WatchOwner): void {
    this.exit = exit;
    this.owner = owner;
  }

  /** What the steer question says the member will see; undefined while its policy is not known. */
  setSteer(steer: SteerContext | undefined): void {
    this.steer = steer;
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    if (this.phase === "watching") {
      if (event.key === "s" && !event.ctrl && !event.alt && !event.super) this.onSteerRequested?.();
      else if (event.key === "escape") this.onBack?.();
      else if (event.key === "tab" && !event.shift && this.canSwitch) this.onSwitch?.();
      else if (event.key === "down" && !event.ctrl && !event.alt) this.onDown?.();
      else if (event.key === "enter" && !event.shift && !event.alt) this.onEnter?.();
      return { consume: true };
    }
    if (this.phase === "confirm") {
      if (event.key === "y" && !event.ctrl && !event.alt && !event.super) this.onSteerConfirmed?.();
      else this.onSteerDeclined?.();
      return { consume: true };
    }
  }

  render(width: number): string[] {
    const line = watchLine(this.phase, this.member, this.requestPending, this.canSwitch, this.exit, this.owner, this.steer);
    // Steering: the input area is drawn instead, and there is nothing to say.
    if (line === "") return [];
    const indent = line.match(/^ */)![0];
    return wrapStyled(line.slice(indent.length), width, "\x1b[2m", indent);
  }
}
