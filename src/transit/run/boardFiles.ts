// `board_files`: at every stage start in a git-clone workspace the tick engine
// copies the board's current files into the card's clone
// (`WorkspaceProvider.refreshBoardFiles`). This module holds the event it writes
// and the text a stall gives. Pure.

/** At least one board file was created or changed in the card's clone. */
export const BOARD_FILES_EVENT = "board-files-refreshed";

/** At most this many files are listed on a `board-files-refreshed` event (`files`); `count` holds them all. */
export const BOARD_FILES_LIMIT = 20;

/** How every stall for board files that could not be refreshed begins. */
export const BOARD_FILES_STALL_PREFIX = "the board's files could not be refreshed in the card's clone";

/** The stall reason for a refresh that was refused or failed: nothing ran. */
export function boardFilesStallReason(message: string, cardNumber: number): string {
  return `${BOARD_FILES_STALL_PREFIX}: ${message}; nothing ran. Fix it, then run nexus transit retry ${cardNumber}`;
}
