// Escape sequences that draw an image in the terminal itself, for the two protocols that
// terminals advertise: kitty's graphics protocol (kitty, Ghostty) and iTerm2's inline
// images (iTerm2, WezTerm). Nothing here decides whether a terminal speaks either one —
// see imageSupport.ts — and nothing here may be written to a terminal that does not.

const ESC = "\x1b";
const ST = `${ESC}\\`;
const BEL = "\x07";

/** The longest base64 payload one kitty graphics escape may carry. */
export const KITTY_CHUNK_BYTES = 4096;

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/**
 * The escapes that transmit and place a PNG with kitty's graphics protocol, one per
 * chunk of at most {@link KITTY_CHUNK_BYTES} base64 bytes. The first carries the whole
 * control data (`a=T` transmit and place, `f=100` PNG, `q=2` no replies) and every chunk
 * but the last `m=1`. Returned as chunks so each can be wrapped for tmux on its own.
 */
export function kittyImageChunks(png: Uint8Array, opts: { id: number; cols: number; rows: number }): string[] {
  const data = base64(png);
  const pieces: string[] = [];
  for (let at = 0; at < data.length; at += KITTY_CHUNK_BYTES) pieces.push(data.slice(at, at + KITTY_CHUNK_BYTES));
  if (pieces.length === 0) pieces.push("");
  return pieces.map((chunk, i) => {
    const more = i < pieces.length - 1 ? 1 : 0;
    const control = i === 0
      ? `a=T,f=100,i=${opts.id},c=${opts.cols},r=${opts.rows},q=2,m=${more}`
      : `m=${more}`;
    return `${ESC}_G${control};${chunk}${ST}`;
  });
}

/** The kitty escape that deletes image `id` and every placement of it. */
export function kittyDeleteSequence(id: number): string {
  return `${ESC}_Ga=d,d=I,i=${id}${ST}`;
}

/** The iTerm2 inline-image escape for `bytes`, scaled into `cols` x `rows` cells. */
export function itermImageSequence(bytes: Uint8Array, opts: { cols: number; rows: number }): string {
  return `${ESC}]1337;File=inline=1;size=${bytes.byteLength};width=${opts.cols};height=${opts.rows};preserveAspectRatio=1:${base64(bytes)}${BEL}`;
}

/**
 * Wraps one escape in tmux's passthrough, which hands it to the terminal underneath. tmux
 * drops it unless the pane has `allow-passthrough` on, which is why detection asks first.
 */
export function wrapForTmux(seq: string): string {
  return `${ESC}Ptmux;${seq.replace(/\x1b/g, `${ESC}${ESC}`)}${ST}`;
}

/** A cell's size in pixels; terminals that do not report it are taken as 1 wide : 2 high. */
interface CellSize {
  width: number;
  height: number;
}

const DEFAULT_CELL: CellSize = { width: 8, height: 16 };

/**
 * The cells an image of `px` pixels takes inside an `area` of cells, keeping its aspect
 * ratio. Never larger than the area and never above one image pixel per screen pixel, so a
 * small image is not blown up into blocks. At least one cell each way.
 */
export function fitImageCells(
  px: { widthPx: number; heightPx: number },
  area: { cols: number; rows: number },
  cell?: CellSize,
): { cols: number; rows: number } {
  const c = cell && cell.width > 0 && cell.height > 0 ? cell : DEFAULT_CELL;
  const maxCols = Math.max(1, Math.floor(area.cols));
  const maxRows = Math.max(1, Math.floor(area.rows));
  const w = Math.max(1, px.widthPx);
  const h = Math.max(1, px.heightPx);
  // Screen pixels per image pixel: whichever of the area's two sides binds, capped at 1.
  const scale = Math.min(1, (maxCols * c.width) / w, (maxRows * c.height) / h);
  const cols = Math.min(maxCols, Math.max(1, Math.round((w * scale) / c.width)));
  const rows = Math.min(maxRows, Math.max(1, Math.round((h * scale) / c.height)));
  return { cols, rows };
}
