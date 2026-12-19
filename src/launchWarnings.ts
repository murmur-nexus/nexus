import { WarningMessage } from "./components/WarningMessage.js";

export interface LaunchWarning {
  readonly title: string;
  readonly detail: string;
}

// The warning blocks a failure screen shows, in the order given. An empty list
// yields no rows at all, so a screen with nothing to warn about renders as it
// would without this block.
export function renderLaunchWarnings(warnings: readonly LaunchWarning[], width: number): string[] {
  return warnings.flatMap((w) => new WarningMessage(w.title, w.detail).render(width));
}
