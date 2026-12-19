import fs from "node:fs";
import type { Focusable, KeyEvent, ImagePlacement } from "../tui/index.js";
import { truncateToWidth, visibleWidth } from "../tui/index.js";
import { fitImageCells, itermImageSequence, kittyDeleteSequence, kittyImageChunks, wrapForTmux } from "../tui/inlineImage.js";
import type { ImageSupport } from "../tui/imageSupport.js";
import { attachmentLine } from "../attachments.js";
import type { AttachmentRef, AttachmentStatus } from "../attachments.js";
import { FORMAT_MEDIA_TYPE, imageDimensions } from "../imageDimensions.js";
import type { ImageDimensions } from "../imageDimensions.js";

/** The viewer's key line. */
const IMAGE_VIEWER_KEYS = "[←/→] older/newer  [o] open in viewer  [esc] back";

/** Why an image cannot be drawn by `support`, or null when it can. */
export function undrawableReason(support: ImageSupport, ref: AttachmentRef, dims: ImageDimensions | undefined): string | null {
  if (support.protocol === "none") return support.why;
  if (!dims) return "its bytes are not an image nexus can read";
  if (FORMAT_MEDIA_TYPE[dims.format] !== ref.mediaType) return `its bytes are ${dims.format}, not the ${ref.mediaType} the capsule named`;
  if (support.protocol === "kitty" && dims.format !== "png") return "the kitty graphics protocol draws PNG only here";
  return null;
}

interface ImageViewerDeps {
  /** Every image in the session, oldest first. */
  images: () => readonly AttachmentRef[];
  status: (ref: AttachmentRef) => AttachmentStatus;
  /** Fetches `ref` if it is not ready; the viewer redraws when it settles. */
  ensure: (ref: AttachmentRef) => Promise<unknown>;
  /** What this terminal draws with. Never `none`: such a terminal is not given a viewer. */
  support: ImageSupport;
  /** Rows the viewer has: the screen less its status row. */
  height: () => number;
  /** Places the image (null takes it down). */
  place: (placement: ImagePlacement | null) => void;
  /** `o`: opens `ref` with the system viewer. */
  openExternally: (ref: AttachmentRef) => void;
  requestRender: () => void;
  /** The kitty image id this viewer draws under. */
  imageId: number;
  readFile?: (path: string) => Uint8Array;
}

export interface ImageViewerExtras {
  /** Lines drawn above the key line, such as a safety check's own keys. */
  footer?: string[];
  /** Offered every key first; true consumes it. */
  handleKey?: (event: KeyEvent) => boolean;
}

/**
 * A full-screen view of one image at a time, over the session: a caption, the image, and
 * the keys. ←/→ walk every image in the session in order. The image itself is drawn by the
 * terminal after the frame (see TUI.showImage); this component draws only the text around
 * the space it takes, and says why when an image cannot be drawn.
 */
export class ImageViewer implements Focusable {
  focused = false;
  private index: number;
  private bytes: { path: string; data: Uint8Array; dims: ImageDimensions | undefined } | null = null;
  private closed = false;

  /** Told once the viewer closes, after the image is taken down. */
  onClose?: () => void;

  constructor(
    private readonly deps: ImageViewerDeps,
    start: AttachmentRef,
    private readonly extras: ImageViewerExtras = {},
  ) {
    const images = deps.images();
    const at = images.findIndex((r) => r.sha256 === start.sha256);
    this.index = at >= 0 ? at : Math.max(0, images.length - 1);
    this.fetchShown();
  }

  /** The image on screen. */
  get current(): AttachmentRef | undefined {
    return this.deps.images()[this.index];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.deps.place(null);
    this.onClose?.();
  }

  handleInput(event: KeyEvent): { consume: boolean } | void {
    if (this.extras.handleKey?.(event)) return { consume: true };
    const plain = !event.ctrl && !event.alt && !event.super;
    const count = this.deps.images().length;
    if (event.key === "left" && plain) {
      if (this.index > 0) this.move(this.index - 1);
    } else if (event.key === "right" && plain) {
      if (this.index < count - 1) this.move(this.index + 1);
    } else if (event.key === "o" && plain) {
      const ref = this.current;
      if (ref) this.deps.openExternally(ref);
    } else if (event.key === "escape" || event.key === "enter" || (event.key === "q" && plain)) {
      this.close();
    }
    return { consume: true };
  }

  private move(index: number): void {
    this.index = index;
    this.fetchShown();
    this.deps.requestRender();
  }

  private fetchShown(): void {
    const ref = this.current;
    if (!ref) return;
    const state = this.deps.status(ref).state;
    if (state === "unfetched" || state === "failed") {
      void this.deps.ensure(ref).then(() => this.deps.requestRender());
    }
  }

  /** The bytes of a ready image, read once while it is shown. */
  private load(path: string): { data: Uint8Array; dims: ImageDimensions | undefined } | null {
    if (this.bytes?.path === path) return this.bytes;
    try {
      const data = (this.deps.readFile ?? ((p: string) => fs.readFileSync(p)))(path);
      this.bytes = { path, data, dims: imageDimensions(data) };
      return this.bytes;
    } catch {
      return null;
    }
  }

  render(width: number): string[] {
    const height = Math.max(4, this.deps.height());
    const images = this.deps.images();
    const ref = images[this.index];
    const footer = this.extras.footer ?? [];
    const areaRows = Math.max(1, height - 2 - footer.length);
    const lines: string[] = [];

    const counter = images.length > 0 ? `  ${this.index + 1}/${images.length}` : "";
    const caption = ref ? attachmentLine(ref, this.deps.status(ref)) : "no image";
    const room = Math.max(0, width - 2 - visibleWidth(counter));
    const cut = visibleWidth(caption) > room ? `${truncateToWidth(caption, Math.max(0, room - 1))}…` : caption;
    lines.push(` \x1b[1m${cut}\x1b[0m\x1b[2m${counter}\x1b[0m`);

    let message: string | null = null;
    let placement: ImagePlacement | null = null;
    const status = ref ? this.deps.status(ref) : undefined;
    if (!ref || !status) message = "no image";
    else if (status.state === "fetching" || status.state === "unfetched") message = "fetching…";
    else if (status.state === "failed") message = `not fetched: ${status.reason}`;
    else {
      const loaded = this.load(status.path);
      const reason = loaded ? undrawableReason(this.deps.support, ref, loaded.dims) : "the cached file could not be read";
      if (reason !== null || !loaded?.dims) {
        message = `not drawn: ${reason ?? "its size could not be read"} — press o to open it in the viewer`;
      } else {
        placement = this.placementFor(ref, loaded.data, loaded.dims, width, areaRows);
      }
    }

    for (let r = 0; r < areaRows; r++) {
      if (message !== null && r === Math.floor(areaRows / 2)) {
        lines.push("  " + truncateToWidth(`\x1b[2m${message}\x1b[0m`, Math.max(0, width - 2)));
      } else {
        lines.push("");
      }
    }
    for (const line of footer) lines.push(" " + truncateToWidth(line, Math.max(0, width - 1)));
    lines.push(" " + truncateToWidth(`\x1b[2m${IMAGE_VIEWER_KEYS}\x1b[0m`, Math.max(0, width - 1)));

    if (!this.closed) this.deps.place(placement);
    return lines;
  }

  private placementFor(ref: AttachmentRef, data: Uint8Array, dims: ImageDimensions, width: number, areaRows: number): ImagePlacement {
    const { support } = this.deps;
    const fit = fitImageCells({ widthPx: dims.width, heightPx: dims.height }, { cols: Math.max(1, width - 2), rows: areaRows }, support.cell);
    const row = 1 + Math.floor((areaRows - fit.rows) / 2);
    const col = Math.max(0, Math.floor((width - fit.cols) / 2));
    const wrap = (seq: string) => (support.tmux ? wrapForTmux(seq) : seq);
    const id = this.deps.imageId;
    const key = `${ref.sha256}:${row}:${col}:${fit.cols}x${fit.rows}`;
    if (support.protocol === "kitty") {
      return {
        key,
        row,
        col,
        draw: kittyImageChunks(data, { id, cols: fit.cols, rows: fit.rows }).map(wrap),
        erase: wrap(kittyDeleteSequence(id)),
        tmux: support.tmux,
      };
    }
    return { key, row, col, draw: [wrap(itermImageSequence(data, fit))], tmux: support.tmux };
  }
}
