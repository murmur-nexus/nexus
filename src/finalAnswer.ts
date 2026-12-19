import type { DisplayItem } from "./state.js";

/**
 * Makes the last streamed text item the task's accepted answer. A task an
 * `on-task-end` hook reopened streams the rejected attempt's text ahead of the
 * accepted one in the same item; when that item ends with the final `response`,
 * the item becomes the response alone. Anything else comes back unchanged (the
 * same array).
 */
export function reconcileAnswer(items: DisplayItem[], response: string | undefined): DisplayItem[] {
  const answer = response?.trim() ?? "";
  if (answer === "") return items;

  let index = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].kind === "text") { index = i; break; }
  }
  if (index < 0) return items;

  const item = items[index] as Extract<DisplayItem, { kind: "text" }>;
  const text = item.content.trim();
  if (text === answer || !text.endsWith(answer)) return items;

  const next = [...items];
  next[index] = { ...item, content: answer, complete: true };
  return next;
}
