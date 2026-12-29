#!/bin/bash
# Guard: the hashed files are unchanged and no passing test now fails (else exit 99, back to Build).
# Then builds the only things Verify gets: trunk and result sources without git, their programs, the contract and the
# file `commit`, the full sha it checked, which Verify's report names and Ship's precheck compares.
cd "${workspace:?}" || exit 1
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
export RSDLC_HOST=1
stack_env
rs_regress_own
P="$(rs_project)"; D="$(rs_data)"
mkdir -p "$D/evidence/$number" .transit
fail() { rs_note "Guard refused: $(printf '%s' "$*" | tr '\n' ' ' | cut -c1-900)"; printf 'Guard refused: %s\n' "$*" >&2; exit 99; }
broke() { rs_note "Guard could not finish: $(printf '%s' "$*" | tr '\n' ' ' | cut -c1-900)"; printf 'Guard could not finish: %s\n' "$*" >&2; exit 1; }

reviewed="$(git rev-parse HEAD)"   # before any merge: the commit Review read and a person ran at Host
rs_fetch_trunk 2>.transit/fetch.err || broke "cannot fetch $STACK_TRUNK: $(rs_why .transit/fetch.err)"
if [ -n "$(git rev-list HEAD..origin/$STACK_TRUNK 2>/dev/null | head -n 1)" ]; then
  conflicted="$(rs_merge_trunk)"
  case $? in
    0) ;;
    1) fail "merge conflict with $STACK_TRUNK, which moved under this card, in: $conflicted. The merge is in progress: edit the files so both changes are kept, git add them, git commit --no-edit, run the gate." ;;
    2) broke "$STACK_TRUNK conflicts with the card in files only Plan may write, so Build cannot resolve it: $conflicted. Re-plan it on the new trunk: nexus transit restart $number Plan" ;;
    *) broke "cannot merge $STACK_TRUNK into the branch: $(rs_why .transit/merge.err)" ;;
  esac
fi
[ -z "$(git status --porcelain)" ] || fail "uncommitted files in the clone: the change is not what was reviewed. Commit or remove them."
marked="$(rs_conflict_markers)"
[ -z "$marked" ] || fail "conflict markers are still in: $marked"
rs_sign_branch || broke "could not sign the branch's commits"

seal="$(rs_verify_seal "$D/seals/$card_id.manifest")" || fail "$seal"
held="$(rs_committed_contracts)"
[ -z "$held" ] || fail "a contract is in a commit and would reach the remote: $(tr '\n' ';' <<< "$held") Take it out of the commit that added it (git reset --soft to the commit before, then commit the rest again)."

regress="$(bash "$RS_HERE/regress.sh")"; rrc=$?
printf '%s\n' "$regress"
case "$rrc" in
  0) ;;
  3) fail "tests that pass on $STACK_TRUNK fail with this change: $(printf '%s' "$regress" | grep '^REGRESSED' | sed 's/^REGRESSED //' | head -n 12 | tr '\n' ';') Make them behave as on $STACK_TRUNK. If the card names a situation, it is the function situation() in .transit/checks.sh; a name after 'under' is the function variation_<name> in .transit/variations.sh." ;;
  *) broke "the regression comparison could not run: $(printf '%s' "$regress" | tail -n 1)" ;;
esac

: "${RSDLC_VERIFY_DIR:?board.conf sets no RSDLC_VERIFY_DIR}"
bundle="$RSDLC_VERIFY_DIR/bundles/$card_id"
case "$bundle" in /tmp/*|/private/tmp/*) broke "the verify folder $bundle is under /tmp, which a capsule cannot be granted" ;; esac
rm -rf -- "$bundle"
mkdir -p "$bundle/criteria" "$RSDLC_VERIFY_DIR/work" || broke "cannot create $bundle"
base="$(git merge-base HEAD "origin/$STACK_TRUNK")" || broke "no merge base with origin/$STACK_TRUNK"
clone="$PWD"
export_tree() { # export_tree <rev> <dir>
  mkdir -p "$2" && git -C "$clone" archive "$1" | tar -x -C "$2" || return 1
  local f
  for f in .cargo/config.toml .cargo/config; do
    [ -f "$clone/$f" ] && [ ! -f "$2/$f" ] && { mkdir -p "$2/.cargo"; cp "$clone/$f" "$2/$f"; }
  done
  return 0
}
export_tree "$base" "$bundle/main" && export_tree HEAD "$bundle/result" || broke "could not copy the source trees"
work="$(rs_regress_dir)" || broke "the regression comparison has no folder"
for side in main result; do
  mkdir -p "$bundle/bin/$side"
  log="$(mktemp)"; msgs="$(mktemp)"
  if ! (cd "$bundle/$side" && env -u CARGO_TARGET_DIR cargo build --workspace --bins --target-dir "$work/target-$side" --message-format=json >"$msgs" 2>"$log"); then
    why="$(grep -E '^error' "$log" | head -n 4 | tr '\n' ' ')"; rm -f "$log" "$msgs"
    [ "$side" = result ] && fail "the change does not build: $why"
    broke "$STACK_TRUNK does not build: $why"
  fi
  jq -r 'select(.reason=="compiler-artifact" and .executable!=null and (.target.kind|index("bin"))) | .executable' "$msgs" 2>/dev/null |
    while read -r exe; do cp -- "$exe" "$bundle/bin/$side/"; done
  rm -f "$log" "$msgs"
  rm -rf -- "$bundle/$side/target"
done
cp "$RS_CONTRACT" "$bundle/criteria/contract.md" || broke "could not copy the contract, so Verify has no criteria"
cp "$RS_HERE/variations.sh" "$bundle/variations.sh" || broke "could not copy variations.sh for Verify"
printf '%s\n' "$regress" | grep -E '^variation | \(under ' > "$D/evidence/$number/variations.log" || true
host="$(rs_host_record "$reviewed" "$bundle")"; [ -z "$host" ] || rs_note "Guard: $host"
guarded="$(git rev-parse HEAD)" && printf '%s\n' "$guarded" > "$bundle/commit" || broke "could not record the commit in $bundle"

cp .transit/*.md "$D/evidence/$number/" 2>/dev/null || true
rs_deliver guard "guarded:$guarded"
rs_note "Guarded $(git rev-parse --short HEAD): the sealed files are intact, nothing that passes on $STACK_TRUNK fails, and Verify has its folder."
exit 0
