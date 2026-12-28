#!/bin/bash
# land-precheck.sh   Ship's precheck, in the card's clone: the clone's HEAD is the commit Guard recorded in its bundle and
# the one Verify's report names on its first line. Exit 0 all three are the same; 1 not, with one line on stderr.
# shellcheck source=board.conf
. "$(dirname "$0")/board.conf" || exit 1
refuse() { echo "land-precheck: $*" >&2; exit 1; }
: "${card_id:?}"
[ -n "${RSDLC_VERIFY_DIR:-}" ] || refuse "board.conf sets no RSDLC_VERIFY_DIR"
record="$RSDLC_VERIFY_DIR/bundles/$card_id/commit"
report="$RSDLC_VERIFY_DIR/work/$card_id/verification.md"

head="$(git rev-parse HEAD)" || refuse "cannot read the clone's HEAD"
[ -f "$record" ] || refuse "Guard's record of the commit is missing: $record"
[ -f "$report" ] || refuse "Verify's report is missing: $report"
guarded="$(head -n 1 "$record" | tr -d '\r')"
verified="$(sed -n '1s/^Commit:[[:space:]]*\([0-9a-f]\{40,\}\)[[:space:]]*$/\1/p' "$report")"
[ -n "$verified" ] || refuse "the first line of $report is not 'Commit: <the full sha>'"
[ "$guarded" = "$head" ] || refuse "the clone's HEAD is ${head:0:12}, and Guard's commit file holds ${guarded:0:12}"
[ "$verified" = "$head" ] || refuse "the clone's HEAD is ${head:0:12}, and verification.md names ${verified:0:12}"
exit 0
