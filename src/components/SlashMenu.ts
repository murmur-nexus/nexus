import type { ResolvedSlashEntry } from "./commandRegistry.js";
import { truncateToWidth, visibleWidth } from "../tui/index.js";

/** One row of the `/` list: the entry, the address it is shown and filled under, and its match tier. */
interface SlashMenuItem {
  entry: ResolvedSlashEntry;
  address: string;
  /** 0: an address starts with the typed text. 1: an address only contains it. */
  tier: 0 | 1;
}

/** Rows the list shows at once; the rest are reached by moving the selection. */
export const SLASH_MENU_ROWS = 8;

/**
 * The entries reachable under `query` (the text after the `/`), prefix matches
 * first, then substring matches. Each tier keeps the registry's order, which
 * already says which entry wins a name, so nothing here re-sorts by name.
 * A shadowed entry has no address and cannot be typed, so it never shows.
 */
export function matchSlashEntries(entries: readonly ResolvedSlashEntry[], query: string): SlashMenuItem[] {
  const q = query.toLowerCase();
  const prefix: SlashMenuItem[] = [];
  const contains: SlashMenuItem[] = [];
  for (const entry of entries) {
    if (entry.addresses.length === 0) continue;
    const lowered = entry.addresses.map((a) => a.toLowerCase());
    const starts = lowered.findIndex((a) => a.startsWith(q));
    if (starts >= 0) {
      prefix.push({ entry, address: entry.addresses[starts], tier: 0 });
      continue;
    }
    const inside = lowered.findIndex((a) => a.includes(q));
    if (inside >= 0) contains.push({ entry, address: entry.addresses[inside], tier: 1 });
  }
  return [...prefix, ...contains];
}

const dim = (s: string): string => `\x1b[2m${s}\x1b[0m`;

/**
 * `/name  description  · source`, never wider than `width`. The description
 * gives way first, then the name's padding; only the entry's own name,
 * description and source are drawn.
 */
export function formatSlashMenuRow(item: SlashMenuItem, nameWidth: number, width: number, selected: boolean): string {
  const lead = selected ? "  ❯ " : "    ";
  const name = "/" + item.address;
  const pad = " ".repeat(Math.max(0, nameWidth - visibleWidth(name)));
  const shownName = selected ? `\x1b[1m${name}\x1b[0m` : name;
  const source = item.entry.source;
  const tail = "  " + dim("· " + source);
  const description = item.entry.description.replace(/\s+/g, " ").trim();

  const avail = width - visibleWidth(lead + name + pad + "  ") - visibleWidth("  · " + source);
  if (description && avail >= 2) {
    const shown = visibleWidth(description) <= avail
      ? description
      : truncateToWidth(description, avail - 1) + "…";
    return lead + shownName + pad + "  " + dim(shown) + tail;
  }

  let row = lead + shownName + pad + tail;
  if (visibleWidth(row) > width) row = lead + shownName + tail;
  if (visibleWidth(row) > width) row = truncateToWidth(row, width) + "\x1b[0m";
  return row;
}

/** The selection and scroll window over a list of matches. */
export class SlashMenu {
  private list: SlashMenuItem[] = [];
  private index = 0;
  private offset = 0;

  setItems(items: SlashMenuItem[]): void {
    this.list = items;
    this.index = 0;
    this.offset = 0;
  }

  items(): readonly SlashMenuItem[] {
    return this.list;
  }

  move(delta: number): void {
    const n = this.list.length;
    if (n === 0) return;
    this.index = (((this.index + delta) % n) + n) % n;
    if (this.index < this.offset) this.offset = this.index;
    else if (this.index >= this.offset + SLASH_MENU_ROWS) this.offset = this.index - SLASH_MENU_ROWS + 1;
  }

  selected(): SlashMenuItem | undefined {
    return this.list[this.index];
  }

  render(width: number): string[] {
    const visible = this.list.slice(this.offset, this.offset + SLASH_MENU_ROWS);
    const nameWidth = Math.max(0, ...visible.map((item) => visibleWidth("/" + item.address)));
    return visible.map((item, i) => formatSlashMenuRow(item, nameWidth, width, this.offset + i === this.index));
  }
}
