import type { TaskPromptEvent } from "./client.js";

/**
 * What a user turn shows for a prompt off the stream: its text, then how many images came
 * with it. `undefined` when it holds neither, so there is nothing to show.
 */
export function promptText(event: TaskPromptEvent): string | undefined {
  const blank = event.text.trim() === "";
  if (event.images <= 0) return blank ? undefined : event.text;
  const images = event.images === 1 ? "[1 image]" : `[${event.images} images]`;
  return blank ? images : `${event.text}\n${images}`;
}
