#!/bin/bash
# Sync: merges the trunk in before Build and leaves a conflict in progress for Build. Exit 99 goes back to Plan.
# Never rebase or push here: Nexus pushes the branch after the run.
cd "${workspace:?}" || exit 1
# shellcheck source=lib.sh
. "$(dirname "$0")/lib.sh"
mkdir -p .transit
grep -qx '.transit/' .git/info/exclude 2>/dev/null || echo '.transit/' >> .git/info/exclude
refuse() { # refuse <text...>   returns the card to Plan with the whole text as the note
  printf '%s\n' "$*" > .transit/seal-refusal.md
  rs_note "Sync refused this card: $(printf '%s' "$*" | tr '\n' ' ' | cut -c1-900)"
  printf 'Sync refused: %s\n' "$*" >&2
  exit 99
}
broke() { # broke <text...>   the script itself failed; no route, the card stalls
  rs_note "Sync could not run: $(printf '%s' "$*" | tr '\n' ' ' | cut -c1-900)"
  printf 'Sync could not run: %s\n' "$*" >&2
  exit 1
}

rs_fetch_trunk 2>.transit/fetch.err || broke "cannot fetch $STACK_TRUNK: $(rs_why .transit/fetch.err)"
# Commits may be made again here: a dependent merges this branch only after Build.
rs_signoff_hook || broke "could not write the sign-off hook"
rs_sign_branch || broke "could not sign the branch's commits"
conflicted="$(rs_merge_trunk)"
case $? in
  0) exit 0 ;;
  1)
    if [ "${kind:-}" = proof-gap ]; then
      git merge --abort >/dev/null 2>&1
      refuse "$STACK_TRUNK conflicts with the card in: $conflicted. A proof-gap card skips Build, so Plan makes its change again on the current $STACK_TRUNK."
    fi
    rs_note "Sync: $STACK_TRUNK conflicts in: $conflicted. The merge is in progress; Build finishes it."
    exit 0 ;;
  2) refuse "$STACK_TRUNK conflicts with the card in files only Plan may write: $conflicted. For each, take the trunk's version (git checkout origin/$STACK_TRUNK -- <file>), make Plan's change again and commit." ;;
  *) broke "cannot merge $STACK_TRUNK into the branch: $(rs_why .transit/merge.err)" ;;
esac
