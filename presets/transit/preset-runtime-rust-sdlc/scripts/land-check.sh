#!/bin/bash
# land-check.sh   Ship's check, run from the card's clone (.transit/) in the queue's checkout of the commit that would land:
# the trunk plus the cards ahead plus this card. Runs the project's whole test suite there, offline, from vendored
# dependencies, and exits with its code. Nothing is printed after a failure, so the card's note ends with the failing test.
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh" || exit 1
rs_drop_git_login   # the project's tests see neither the board's git login nor the token
export RSDLC_HOST=1
export RSDLC_CACHE="${RSDLC_CACHE:-$HOME/.cache/rsdlc}"
command -v flock >/dev/null || { echo "land-check: flock is not installed"; exit 1; }
mkdir -p "$RSDLC_CACHE" || exit 1

# A build slot of this run's own, the first free one, held until the script ends. Never the card's own build folder: the
# card's clone would then take the candidate's build as fresh.
slot=0
while :; do
  slot=$((slot + 1))
  [ "$slot" -le 100 ] || { echo "land-check: no free build slot under $RSDLC_CACHE (land-<n>.lock)"; exit 1; }
  exec 9>"$RSDLC_CACHE/land-$slot.lock" || exit 1
  flock -n 9 && break
done
export RSDLC_TARGET_KEY="land-$slot"
stack_env
RSDLC_VENDOR_DIR="$RSDLC_CACHE/vendor-land-$slot"   # its own: two candidates can have different lock files
mkdir -p "$RSDLC_VENDOR_DIR" && touch -- "$CARGO_TARGET_DIR" "$RSDLC_VENDOR_DIR"   # in use: Observe removes folders left unused for a week

# The slot's build folder holds what another candidate built, possibly after this checkout's files were written. Cargo
# rebuilds by modification time, so without this it can take that build as fresh and test the wrong code.
git ls-files -z | xargs -0 touch -c --

why="$(rs_vendor_prepare)" || { echo "$why"; exit 1; }
export CARGO_NET_OFFLINE=true
stack_test_all 9>&-   # nothing a test leaves running keeps the slot
