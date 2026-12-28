#!/bin/bash
# Helpers for every script here. Source it, never run it.

RS_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=stack.sh
. "$RS_HERE/stack.sh"
# shellcheck source=board.conf
if [ -f "$RS_HERE/board.conf" ]; then . "$RS_HERE/board.conf" || return 1; fi
RSDLC_COVERAGE="${RSDLC_COVERAGE:-off}"
[ -z "${RSDLC_TRUNK:-}" ] && [ -n "${RSDLC_TRUNK_BRANCH:-}" ] && STACK_TRUNK="$RSDLC_TRUNK_BRANCH"

rs_die() { printf '%s\n' "$*" >&2; exit 1; }

# The board folder.
rs_board() { if [ -n "${RSDLC_BOARD:-}" ]; then printf '%s' "$RSDLC_BOARD"; elif [ -d "$RS_HERE/../seals" ] || [ -f "$RS_HERE/../preset.yaml" ]; then (cd "$RS_HERE/.." && pwd); fi; }
rs_project() { local t; t="$(rs_board)"; [ -n "$t" ] && (cd "$t/../.." && pwd); }
# Run data lives outside the installed folder, so `preset verify` compares only installed files.
rs_data() { local p; p="$(rs_project)"; [ -n "$p" ] && printf '%s/.nexus/transit-run' "$p"; }

# From a confirm_check, where only $workspace is known.
rs_project_from_workspace() { printf '%s' "${RSDLC_PROJECT:-${workspace%-clones/*}}"; }

# The folder the regression comparison of this clone works in: both trees and both sides' target folders. After stack_env.
rs_regress_dir() { printf '%s/regress-%s' "${RSDLC_CACHE:?}" "${RSDLC_TARGET_KEY:?}"; }
# Removes that folder and what an earlier removal left of one. It is renamed first, so the next run never meets half of it.
rs_regress_drop() { # rs_regress_drop [detach]
  local dir how="${1:-}" remove='rm -rf -- "$@" || { chmod -R u+rwx "$@"; rm -rf -- "$@"; }'   # a test can leave a folder it may not write
  dir="$(rs_regress_dir)" || return 1
  [ ! -d "$dir" ] || mv -- "$dir" "$dir.gone.$$" 2>/dev/null
  set -- "$dir".gone.*
  [ -e "$1" ] || return 0
  if [ "$how" = detach ]; then ( set -m; bash -c "$remove" rm "$@" </dev/null >/dev/null 2>&1 & )
  else bash -c "$remove" rm "$@" </dev/null >/dev/null 2>&1; fi
}
# Has this script remove the folder however it ends, unless the script that started it does. Starts without an old one.
rs_regress_own() {
  [ -z "${RS_REGRESS_OWNED:-}" ] || return 0
  export RS_REGRESS_OWNED=1
  trap 'rs_regress_drop' EXIT
  trap 'trap - EXIT; rs_regress_drop detach; exit 1' INT TERM HUP
  rs_regress_drop
}

rs_note() { # rs_note <text>
  local p; p="$(rs_project)"; [ -z "$p" ] && return 0
  nexus transit log add "$1" --card "${card_id:-}" --project "$p" >/dev/null 2>&1 || true
}

rs_deliver() { [ -n "${TRANSIT_DELIVERABLES:-}" ] && printf '%s %s\n' "$1" "$2" >> "$TRANSIT_DELIVERABLES"; }

# The board's commits are unsigned: a script cannot answer a key's passphrase prompt, and the GitHub tool refuses to push a
rs_no_signing() {
  local n="${GIT_CONFIG_COUNT:-0}" i k v last=""
  for ((i = 0; i < n; i++)); do
    k="GIT_CONFIG_KEY_$i"; v="GIT_CONFIG_VALUE_$i"; k="${!k:-}"
    [ "${k,,}" != commit.gpgsign ] || last="${!v:-}"
  done
  [ "$last" != false ] || return 0   # a script that sourced this started us
  export "GIT_CONFIG_KEY_$n=commit.gpgsign" "GIT_CONFIG_VALUE_$n=false" "GIT_CONFIG_COUNT=$((n + 1))"
}
rs_no_signing

# The card in a commit subject: the last 8 characters of its ID. The first ones are a timestamp, which cards share.
rs_card_ref() { printf '%s' "${card_id:?}" | tail -c 8; }

# Makes the branch's commits the trunk lacks again, unsigned (the board cannot answer a passphrase prompt) and, with
# RSDLC_SIGNOFF=on, signed off for their own author. Trees, authors, dates and messages stay, so the working tree does not
# change; a commit that needs none of this and whose parents stay keeps its ID.
rs_sign_branch() (
  base="$(git merge-base HEAD "origin/$STACK_TRUNK" 2>/dev/null)" || return 0
  old="$(git rev-parse HEAD)" || return 1
  commits="$(git rev-list --reverse --topo-order "$base..$old")" || return 1
  msg="$(mktemp)" || return 1; trap 'rm -f -- "$msg"' EXIT
  declare -A made=()
  for c in $commits; do
    raw="$(git cat-file commit "$c")" || return 1
    head="$(sed '/^$/q' <<< "$raw")"
    git cat-file commit "$c" | sed '1,/^$/d' > "$msg" || return 1
    change=0; parents=()
    for p in $(sed -n 's/^parent //p' <<< "$head"); do
      [ -z "${made[$p]:-}" ] || change=1
      parents+=(-p "${made[$p]:-$p}")
    done
    ! grep -q '^gpgsig' <<< "$head" || change=1
    mapfile -t who < <(git show -s --encoding=none --date=raw --format='%an%n%ae%n%ad%n%cn%n%ce%n%cd' "$c")
    [ "${#who[@]}" = 6 ] || return 1
    by="Signed-off-by: ${who[0]} <${who[1]}>"
    if [ "${RSDLC_SIGNOFF:-off}" = on ] && ! grep -qxF -- "$by" "$msg"; then
      git interpret-trailers --in-place --no-divider --trailer "$by" "$msg" || return 1
      change=1
    fi
    [ "$change" = 1 ] || continue
    encoding="$(sed -n 's/^encoding //p' <<< "$head")"
    made[$c]="$(GIT_AUTHOR_NAME="${who[0]}" GIT_AUTHOR_EMAIL="${who[1]}" GIT_AUTHOR_DATE="@${who[2]}" \
      GIT_COMMITTER_NAME="${who[3]}" GIT_COMMITTER_EMAIL="${who[4]}" GIT_COMMITTER_DATE="@${who[5]}" \
      git -c "i18n.commitEncoding=${encoding:-utf-8}" commit-tree "$(sed -n 's/^tree //p' <<< "$head")" "${parents[@]}" -F "$msg")" || return 1
  done
  new="${made[$old]:-$old}"
  [ "$new" = "$old" ] || git update-ref -m "board: sign the branch's commits" HEAD "$new" "$old"
)

# The reason in a file of error output: its first refusal, else its last line.
rs_why() {
  sed -E 's#(https?://)[^/@[:space:]]+@#\1#g' "$1" 2>/dev/null |
    awk 'hit == "" && /fatal:|error:|rejected|denied|refused/ { hit = $0 } NF { last = $0 } END { print (hit != "" ? hit : last) }' | cut -c1-600
}

# Passes the host run's record to Verify only when its `Commit:` line names the reviewed commit.
rs_host_record() {
  local f=.transit/host-result.md want="$1" got
  [ -f "$f" ] || return 0
  got="$(sed -n '1s/^Commit:[[:space:]]*\([0-9a-f]\{7,40\}\).*/\1/p' "$f")"
  if [ -n "$got" ] && [ "${want#"$got"}" != "$want" ]; then
    cp "$f" "$2/host-result.md" && echo "Verify gets the host record for $got."
  else
    echo "the host record is not given to Verify: its first line must be 'Commit: <sha>' naming the reviewed commit ${want:0:12}."
  fi
}

# True when origin is a repository on this machine.
rs_origin_local() { # rs_origin_local [url]
  local u="${1:-$(git remote get-url origin 2>/dev/null)}"
  case "$u" in file://*) return 0 ;; esac
  [ -n "$u" ] && [ -d "$u" ]
}

# Fetches the trunk and moves origin/<trunk>, also in a single-branch clone. Returns 1 with the reason on stderr.
rs_fetch_trunk() {
  local spec="+refs/heads/$STACK_TRUNK:refs/remotes/origin/$STACK_TRUNK"
  git fetch -q origin "$spec" || return 1
  git config --get-all remote.origin.fetch 2>/dev/null | grep -qxF "$spec" || git config --add remote.origin.fetch "$spec"
}

# For a script that runs the project's tests: of the GIT_CONFIG_* variables only commit.gpgsign=false stays, so git has no
# login of the board's, and the variable that holds the token is unset.
rs_drop_git_login() {
  local n="${GIT_CONFIG_COUNT:-0}" i
  for ((i = 0; i < n; i++)); do unset "GIT_CONFIG_KEY_$i" "GIT_CONFIG_VALUE_$i"; done
  unset GIT_CONFIG_PARAMETERS
  export GIT_CONFIG_KEY_0=commit.gpgsign GIT_CONFIG_VALUE_0=false GIT_CONFIG_COUNT=1
  [ -z "${RSDLC_GITHUB_CREDENTIAL:-}" ] || unset "$RSDLC_GITHUB_CREDENTIAL"
}

# The changelog files (RSDLC_CHANGELOG_FILES) are left out of the touch lock, so two cards can add to one at once. A name
rs_is_changelog() { # rs_is_changelog <path>
  local c
  for c in ${RSDLC_CHANGELOG_FILES:-}; do
    case "$c" in */*) [ "$1" != "${c#/}" ] || return 0 ;; *) [ "${1##*/}" != "$c" ] || return 0 ;; esac
  done
  return 1
}
# Gives the files that match a pattern git's built-in union driver in this clone, which keeps both sides, and takes it from
rs_changelog_attributes() { # rs_changelog_attributes [pattern...]
  local file c
  file="$(git rev-parse --git-path info/attributes)"; mkdir -p "$(dirname "$file")"
  { [ ! -f "$file" ] || sed -e '/^# changelogs: begin$/,/^# changelogs: end$/d' -e '$a\' "$file"
    echo "# changelogs: begin"
    for c in "$@"; do printf '%s merge=union\n' "$c"; done
    echo "# changelogs: end"; } > "$file.new" && mv "$file.new" "$file"
}
# Prints <path> with what trunk and the card each added since <base>, trunk's first. Returns 1 when one side changed or
rs_changelog_merge() { # rs_changelog_merge <base> <path>
  local d=.transit/changelog
  git cat-file -e "origin/$STACK_TRUNK:$2" 2>/dev/null && git cat-file -e "HEAD:$2" 2>/dev/null || return 1
  git cat-file blob "$1:$2" 2>/dev/null | sed -e '$a\' > "$d/base"
  git cat-file blob "origin/$STACK_TRUNK:$2" | sed -e '$a\' > "$d/trunk"
  git cat-file blob "HEAD:$2" | sed -e '$a\' > "$d/card"
  git merge-file -p --diff3 --marker-size=40 "$d/trunk" "$d/base" "$d/card" > "$d/merged" 2>/dev/null
  [ $? -lt 128 ] || return 1   # below that it is the number of conflicts
  rs_changelog_join < "$d/merged"
}
# Rebases the card onto trunk and keeps both sides' changelog entries. Returns 1, with the rebase stopped, on any other
rs_rebase() { # rs_rebase [git rebase option...]
  local base f n=0 joined=()
  mkdir -p .transit/changelog; rm -f -- .transit/changelog/*.path
  base="$(git merge-base HEAD "origin/$STACK_TRUNK")"
  while IFS= read -r f; do
    rs_is_changelog "$f" || continue
    n=$((n + 1))
    rs_changelog_merge "$base" "$f" > ".transit/changelog/$n" || continue
    printf '%s\n' "$f" > ".transit/changelog/$n.path"; joined+=("\"/$f\"")
  done < <(comm -12 <(git -c core.quotePath=false log --format= --no-renames --name-only "$base..HEAD" 2>/dev/null | sort -u) \
                    <(git -c core.quotePath=false diff --no-renames --name-only "$base" "origin/$STACK_TRUNK" 2>/dev/null | sort -u))
  rs_changelog_attributes "${joined[@]}"
  git rebase -q "$@" "origin/$STACK_TRUNK" >/dev/null 2>&1 || return 1
  rs_changelog_keep
}
# After the rebase. Git replays commit by commit, so an entry the card reworded in a later commit would stand there twice:
rs_changelog_keep() {
  local p f files=()
  rs_changelog_attributes ${RSDLC_CHANGELOG_FILES:-}
  [ "$(git rev-parse HEAD)" != "$(git rev-parse "origin/$STACK_TRUNK")" ] || return 0
  for p in .transit/changelog/*.path; do
    [ -f "$p" ] || continue
    f="$(cat "$p")"
    [ ! -L "$f" ] && git diff --quiet HEAD -- "$f" && ! cmp -s "${p%.path}" "$f" || continue
    cp -- "${p%.path}" "$f" && files+=("$f")
  done
  [ "${#files[@]}" -eq 0 ] || git commit -q --amend --no-edit --allow-empty --only -- "${files[@]}"
}
# Reads that merge and prints the file. Where both sides added lines, the lines they share at the top are printed once. The
rs_changelog_join() {
  awk '
    # depth: 2 for "## ", 99 for a line that is no heading, such as a # line in a code block
    function add(a, i, s) {
      if (s ~ /^[ \t]*(```|~~~)/) fence = !fence
      a[i] = s ""   # a string: 1.1 and 1.10 are two lines
      a[i, "depth"] = !fence && match(s, /^#+[ \t]/) ? RLENGTH - 1 : 99
    }
    function empty(s) { return s == "" || s == "\r" }
    function gap() { print(last ~ /\r$/ ? "\r" : "") }   # a blank line that ends as the line before it does
    # Prints a run without the blank lines at its end, and one blank line before it where it needs one to stand apart.
    function part(a, from, to,   i, end) {
      for (end = to; end >= from && empty(a[end]);) end--
      if (end >= from) {
        if (!empty(last) && !empty(a[from]) && (a[from, "depth"] < 99 ? cut || seam : cut && a[from] !~ /^[ \t]*([-*+]|[0-9]+[.)])[ \t]/)) gap()
        for (i = from; i <= end; i++) print a[i]
        last = a[end]; seam = 1; cut = 0
      }
      if (end < to) cut = 1
    }
    function run(a, from, to,   i) {
      for (i = from + 1; i <= to && a[i, "depth"] >= a[from, "depth"];) i++
      part(a, from, i - 1); return i
    }
    function hunk(   p, i, j, blank) {
      for (p = 0; p < t && p < n && T[p + 1] == C[p + 1];) { last = T[++p]; print last }
      blank = (t > p && empty(T[t])) || (n > p && empty(C[n]))
      seam = cut = 0; i = j = p + 1
      while (i <= t || j <= n) {
        if (j > n || (i <= t && T[i, "depth"] >= C[j, "depth"])) i = run(T, i, t); else j = run(C, j, n)
      }
      if (blank && !empty(last)) { gap(); last = "" }
    }
    function bar(c,   s) { s = c; while (length(s) < 40) s = s c; return s }
    BEGIN { o = bar("<"); b = bar("|"); e = bar("="); c = bar(">"); last = "" }
    { k = substr($0, 1, 40) }
    side == 0 && k == o { side = 1; t = n = fence = 0; next }
    side == 1 && k == b { side = 2; next }
    side == 2 && k == e && length($0) < 42 { side = 3; fence = 0; next }
    side == 2 { bad = 1; exit 1 }
    side == 3 && k == c { hunk(); side = 0; next }
    side == 1 { add(T, ++t, $0); next }
    side == 3 { add(C, ++n, $0); next }
    { print; last = $0 }
    END { exit bad }
  '
}

# Plan's commit subjects start `plan(` or `plan:`.
rs_rebase_keep_markers() {
  local files="" f odd n=0
  give_up() { git rebase --abort >/dev/null 2>&1; printf '%s' "$1"; return 1; }
  while [ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]; do
    n=$((n + 1)); [ "$n" -le 20 ] || { give_up "the rebase did not finish"; return 1; }
    odd="$(git status --porcelain | grep -E '^(DD|AU|UD|UA|DU) ' | cut -c4- | tr '\n' ' ')"
    [ -z "$odd" ] || { give_up "a file was deleted or renamed on one side and changed on the other: $odd"; return 1; }
    for f in $(git diff --name-only --diff-filter=U); do
      ! stack_protected "$f" || { give_up "the conflict is in $f, which only Plan may write"; return 1; }
      grep -q '^<<<<<<< ' "$f" 2>/dev/null || { give_up "$f conflicts and holds no markers to resolve"; return 1; }
      git add -- "$f" || { give_up "could not stage $f"; return 1; }
      case " $files " in *" $f "*) ;; *) files="$files $f" ;; esac
    done
    GIT_EDITOR=true git rebase --continue >/dev/null 2>&1 || true
  done
  [ -n "$files" ] || { printf 'the rebase stopped without a conflicted file'; return 1; }
  printf '%s' "${files# }"
}
rs_conflict_markers() {
  git diff --no-renames -U0 "origin/$STACK_TRUNK" 2>/dev/null |
    awk '/^\+\+\+ /{ f = substr($0, 7); next } /^\+(<<<<<<< |>>>>>>> )/{ print f }' | sort -u | tr '\n' ' ' | sed 's/ $//'
}
rs_is_plan_commit() { case "$(git log -1 --format=%s "$1")" in [Pp]lan\(*|[Pp]lan:*) return 0 ;; esac; return 1; }

# Files Plan changed but does not own. A later Route checks only Plan's own commits.
rs_plan_stray() {
  local c f own="$STACK_PROTECTED_RE|$STACK_REGISTRY_RE"
  if [ ! -f "$(rs_data)/seals/${card_id:?}.manifest" ]; then
    git diff --name-only --no-renames "origin/$STACK_TRUNK" | grep -Ev "$own" | while read -r f; do
      rs_only_adds_lines "origin/$STACK_TRUNK" HEAD "$f" || echo "$f"
    done
    return 0
  fi
  for c in $(git rev-list --reverse "origin/$STACK_TRUNK..HEAD"); do
    rs_is_plan_commit "$c" || continue
    git diff-tree --no-commit-id --name-only --no-renames -r --root "$c" | grep -Ev "$own" | while read -r f; do
      rs_only_adds_lines "$c^" "$c" "$f" || echo "$f"
    done
  done | sort -u
  return 0
}

# True when Plan may add lines to <file> and only added some.
rs_only_adds_lines() {
  printf '%s' "$3" | grep -Eq "$STACK_APPEND_RE" || return 1
  git cat-file -e "$1:$3" 2>/dev/null && git cat-file -e "$2:$3" 2>/dev/null || return 1
  [ "$(git diff --numstat --no-renames "$1" "$2" -- "$3" | cut -f2)" = 0 ]
}

# On a later Route, protected files that someone other than Plan changed.
rs_outside_plan_protected() {
  local c f
  [ -f "$(rs_data)/seals/${card_id:?}.manifest" ] || return 0
  for c in $(git rev-list --reverse "origin/$STACK_TRUNK..HEAD"); do
    rs_is_plan_commit "$c" && continue
    for f in $(git diff-tree --no-commit-id --name-only -r --root "$c"); do stack_protected "$f" && echo "$f"; done
  done | sort -u
  return 0
}

# Vendors locked dependencies once per Cargo.lock so a capsule can build offline.
rs_vendor_prepare() {
  stack_needs_vendor || return 0
  local vendor="${RSDLC_VENDOR_DIR:-${RSDLC_CACHE:-$HOME/.cache/rsdlc}/vendor}" proj dir; proj="$(rs_project)"
  dir="$vendor/$(printf '%s' "$proj" | sha1sum | cut -c1-10)"
  stack_vendor "$dir" || { echo "could not vendor the dependencies (cargo vendor --locked failed)"; return 1; }
  stack_vendor_config "$dir"
  grep -qx '.cargo/' .git/info/exclude 2>/dev/null || echo '.cargo/' >> .git/info/exclude
}
# End to end coverage may not fall below the floor last seen on trunk.
rs_floor_file() { printf '%s/ratchet/coverage%s' "$(rs_board)" "${1:+-$1}"; }   # rs_floor_file [capsule]: the capsule's floor leaves out the ns_ proofs
rs_coverage_ok() { # rs_coverage_ok <pct>   prints a message and returns 1 when below the floor
  local floor; floor="$(cat "$(rs_floor_file)" 2>/dev/null)"; [ -n "$floor" ] || return 0
  awk -v p="$1" -v f="$floor" 'BEGIN{exit !(p+0.5 < f)}' && { echo "end to end line coverage fell from $floor% (trunk) to $1%: the new code is not covered by the end to end proofs"; return 1; }
  return 0
}
rs_coverage_raise() { # rs_coverage_raise <pct> [capsule]   keep the higher of the floor and trunk's coverage
  local f; f="$(rs_floor_file "${2:-}")"; mkdir -p "$(dirname "$f")"
  awk -v p="$1" -v f="$(cat "$f" 2>/dev/null || echo 0)" 'BEGIN{exit !(p+0>f+0)}' && echo "$1" > "$f"
}

# The contract is a table: | id | kind | claim | proof | threshold |, kind one of new, keep, host, perf.
rs_rows() {
  awk -F'|' '
    function trim(s){gsub(/^[ \t]+|[ \t]+$/,"",s); gsub(/`/,"",s); return s}
    /^\|[ \t]*C[0-9][A-Za-z0-9_-]*[ \t]*\|/ {
      claim=""; for (i=4; i<=NF-3; i++) claim = claim (i>4 ? "|" : "") $i
      print trim($2) "|" trim($3) "|" trim($(NF-2)) "|" trim($(NF-1)) "|" trim(claim)
    }
  ' "$1"
}

# `keep` proofs that plan.md's `## Ran here` does not show as PASS.
rs_unran_keeps() { # rs_unran_keeps <contract> <plan.md>
  local row proof fn
  rs_rows "$1" | while IFS='|' read -r _ kind proof _; do
    [ "$kind" = keep ] || continue
    fn="${proof##*::}"
    case "$fn" in ns_*|host_*|perf_*) continue ;; esac
    awk '/^##[ \t]+Ran here/ { on = 1; next } /^##[ \t]/ { on = 0 } on' "$2" 2>/dev/null | grep -F "$fn" | grep -q 'PASS' && continue
    echo "$proof"
  done
}

# How many tests a `cargo test` or `cargo nextest run` command selects; fails when that cannot be told.
rs_count_tests() { # rs_count_tests <command>
  local w a tool i out rc args=() tail=()
  mapfile -t w < <(printf '%s' "$1" | xargs printf '%s\n' 2>/dev/null)
  case "${w[*]:0:3}" in
    "cargo nextest run") tool=nextest; i=3 ;;
    "cargo test "*|"cargo test") tool=test; i=2 ;;
    *) return 1 ;;
  esac
  while [ "$i" -lt "${#w[@]}" ]; do
    a="${w[$i]}"; i=$((i+1))
    case "$a" in
      -p|--package|-E|--filterset|--filter-expr|-P|--profile|-F|--features|--test|--run-ignored) args+=("$a" "${w[$i]:-}"); i=$((i+1)) ;;
      --package=*|--filterset=*|--filter-expr=*|--profile=*|--features=*|--test=*|--run-ignored=*) args+=("$a") ;;
      --all-features|--no-default-features|--workspace|--tests|--lib|--bins|--offline|--locked) args+=("$a") ;;
      --no-fail-fast|--no-capture|--nocapture|-q|--quiet) ;;
      --) for a in "${w[@]:$i}"; do case "$a" in --nocapture) ;; --exact) tail+=("$a") ;; -*) return 1 ;; *) tail+=("$a") ;; esac; done; break ;;
      -*) return 1 ;;
      *) args+=("$a") ;;
    esac
  done
  if [ "$tool" = test ]; then
    out="$(cargo test "${args[@]}" -- --list "${tail[@]}" </dev/null 2>/dev/null)" || return 1
    printf '%s\n' "$out" | grep -c ': test$' || true
    return 0
  fi
  out="$(cargo nextest list "${args[@]}" --message-format json ${tail[@]:+-- "${tail[@]}"} </dev/null 2>/dev/null)"; rc=$?
  [ "$rc" = 94 ] && { echo 0; return 0; }   # a filter naming no binary
  [ "$rc" = 0 ] || return 1
  printf '%s' "$out" | jq '[."rust-suites"[].testcases[] | select(."filter-match".status == "matches")] | length'
}

# Prints "none <command>" or "unknown <command>" for each `test (guard)` command that is not seen to run a test.
rs_guard_tests() { # rs_guard_tests <contract>
  local cmd n
  grep -E '^\|[[:space:]]*C[0-9][A-Za-z0-9_-]*[[:space:]]*\|' "$1" | grep -F 'test (guard)' | grep -oE '`cargo (nextest run|test)( [^`]*)?`' | tr -d '`' |
    while IFS= read -r cmd; do
      if n="$(rs_count_tests "$cmd")"; then [ "$n" != 0 ] || echo "none $cmd"
      else echo "unknown $cmd"; fi
    done
}

RS_CONTRACT=.transit/contract.md
rs_contracts() { [ ! -f "$RS_CONTRACT" ] || echo "$RS_CONTRACT"; }

# Contracts in the commits the board would push, as "<short sha> <path>": the card's contract under any name,
rs_committed_contracts() {
  local want="" c blob path
  [ ! -f "$RS_CONTRACT" ] || want="$(git hash-object -- "$RS_CONTRACT")"
  for c in $(git rev-list --reverse "origin/$STACK_TRUNK..HEAD"); do
    git -c core.quotePath=false diff-tree -c --no-commit-id --no-renames --diff-filter=AM -r --root "$c" | while IFS=$'\t' read -r blob path; do
      blob="$(awk '{ print $(NF-1) }' <<< "$blob")"   # a merge commit's line names one blob per parent before its own
      if [ "$blob" != "$want" ]; then
        case "$path" in contracts/*.md) ;; *) continue ;; esac
        [ -n "$(rs_rows <(git cat-file blob "$blob"))" ] || continue
      fi
      echo "$(git rev-parse --short "$c") $path"
    done
  done
}

# Where Observe puts the contracts of merged cards for Plan to read, outside /tmp and the clones: one folder per board,
rs_contract_shelf() { printf '%s/contracts/%s' "${RSDLC_VERIFY_DIR:?}" "$(printf '%s' "$1" | tr / _)"; }

rs_lint() {
  local cardkind="${kind:-}"   # the card's kind, before `kind` below becomes a claim's
  local f="$1" n=0 id kind proof thr claim file fn ids="" bad=0 src
  [ -f "$f" ] || { echo "$f: no such contract"; return 1; }
  while IFS='|' read -r id kind proof thr claim; do
    n=$((n+1))
    case " $ids " in *" $id "*) echo "$f $id: duplicate claim id"; bad=1;; esac; ids="$ids $id"
    case "$kind" in new|keep|host|perf) ;; *) echo "$f $id: kind \"$kind\" is not new, keep, host or perf"; bad=1;; esac
    [ -z "$claim" ] && { echo "$f $id: the claim is empty"; bad=1; }
    case "$thr" in ""|TBD|tbd|-) echo "$f $id: no threshold; say what number or output passes"; bad=1;; esac
    if ! printf '%s' "$proof" | grep -Eq '^[a-z][a-z0-9_]*::[a-z0-9_]+$'; then
      echo "$f $id: proof \"$proof\" must be check::<name> or <test file>::<function>"; bad=1; continue
    fi
    case "$proof" in check::*)
      case "$kind" in host|perf) echo "$f $id: a $kind claim cannot be a one-time check: name a test"; bad=1 ;; esac
      grep -Eq "^${proof#check::} *\(\)" .transit/checks.sh 2>/dev/null || { echo "$f $id: .transit/checks.sh has no function ${proof#check::}"; bad=1; }
      continue ;;
    esac
    file="$(stack_proof_file "$proof")"; fn="$(stack_proof_fn "$proof")"
    if [ ! -f "$file" ]; then echo "$f $id: proof file $file does not exist"; bad=1; continue; fi
    if ! grep -Eq "fn[[:space:]]+$fn[[:space:]]*\(" "$file"; then echo "$f $id: $file has no function $fn"; bad=1; continue; fi
    if [ "$kind" = keep ] && [ "${RSDLC_HOST:-0}" = 1 ] && [ "$cardkind" != proof-gap ] && [ "$cardkind" != contract-change ] \
       && ! git show "origin/$STACK_TRUNK:$file" 2>/dev/null | grep -Eq "fn[[:space:]]+$fn[[:space:]]*\("; then
      echo "$f $id: a keep claim cannot add a test (it would pass with or without the change): use check::<name> or a test main already has"; bad=1
    fi
    case "$kind" in
      perf) case "$fn" in ${STACK_PERF_PREFIX}*) ;; *) echo "$f $id: a perf proof's function must start with ${STACK_PERF_PREFIX}"; bad=1;; esac ;;
      host) case "$fn" in ${STACK_HOST_PREFIX}*) ;; *) echo "$f $id: a host proof's function must start with ${STACK_HOST_PREFIX}"; bad=1;; esac ;;
      *) case "$fn" in ${STACK_PERF_PREFIX}*|${STACK_HOST_PREFIX}*) echo "$f $id: a $kind proof must not start with ${STACK_PERF_PREFIX} or ${STACK_HOST_PREFIX}"; bad=1;; esac ;;
    esac
    case "$kind" in perf|host)
      src="$(grep -B3 -E "fn[[:space:]]+$fn[[:space:]]*\(" "$file")"
      printf '%s' "$src" | grep -q '#\[ignore' || { echo "$f $id: $kind proofs must be marked #[ignore]"; bad=1; } ;;
    esac
  done < <(rs_rows "$f")
  [ "$n" -eq 0 ] && { echo "$f: no claims; the table needs rows starting | C1 |"; bad=1; }
  return $bad
}

rs_claims_table() { # rs_claims_table "<gate output>" "<mutation output>"
  local c id kind proof thr claim res wo
  echo '| Claim | Kind | Proof | Threshold | Result | Without the card'"'"'s code |'
  echo '|---|---|---|---|---|---|'
  for c in $(rs_contracts); do
    while IFS='|' read -r id kind proof thr claim; do
      res="$(printf '%s\n' "$1" | grep -E "^(PASS|FAIL|HAND|SKIP)  $id " | head -n 1 | cut -c1-4)"
      case "$res" in PASS) res="PASS";; HAND) res="HANDED OVER";; FAIL) res="FAIL";; *) res="-";; esac
      wo="$(printf '%s\n' "$2" | grep -E "^(OK|BAD|SKIP)  *$id " | head -n 1)"
      case "$wo" in *"fails without"*) wo="fails";; *"passes without"*) wo="passes (keep)";; *) wo="-";; esac
      printf '| %s: %s | %s | `%s` | %s | %s | %s |\n' "$id" "$(printf '%s' "$claim" | sed 's/|/\\|/g')" "$kind" "$proof" "$(printf '%s' "$thr" | sed 's/|/\\|/g')" "$res" "$wo"
    done < <(rs_rows "$c")
  done
}

# The manifest holds sha256 of every protected file the card added or changed, plus .transit/checks.sh.
rs_manifest_now() { # prints "<sha256>  <path>" for protected files this card changed against main
  local p
  { git diff --name-only origin/$STACK_TRUNK 2>/dev/null; git ls-files -o --exclude-standard 2>/dev/null; } | sort -u | while read -r p; do
    [ -f "$p" ] || continue
    if stack_protected "$p"; then sha256sum "$p"; fi
  done
  [ ! -f .transit/checks.sh ] || sha256sum .transit/checks.sh
}

rs_verify_seal() {
  local m="$1" bad=0 p want got lock
  [ -f "$m" ] || { echo "no seal manifest at $m"; return 1; }
  while read -r want p; do
    got="$(sha256sum "$p" 2>/dev/null | cut -d' ' -f1)"
    [ "$got" = "$want" ] || { echo "protected file $p changed since Plan sealed it"; bad=1; }
  done < "$m"
  if [ -f .transit/checks.sh ] && ! grep -q '  .transit/checks.sh$' "$m"; then
    echo ".transit/checks.sh appeared after Route: only Plan writes it"; bad=1
  fi
  while read -r p; do
    stack_protected "$p" || continue
    case "$p" in tests/*|crates/*/tests/*) continue ;; esac
    grep -q "  $p\$" "$m" || { echo "protected file $p changed but was never sealed"; bad=1; }
  done < <({ git diff --name-only origin/$STACK_TRUNK; git ls-files -o --exclude-standard; } 2>/dev/null | sort -u)
  return $bad
}

# A card may add to existing tests, not weaken them, unless its kind is contract-change.
rs_weakened() {
  [ "${kind:-}" = contract-change ] && return 0
  local st p n src gone added ignored
  git diff --name-status --no-renames "origin/$STACK_TRUNK" 2>/dev/null | while read -r st p; do
    printf '%s' "$p" | grep -Eq '^(crates/[^/]+/)?tests/' || continue
    printf '%s' "$p" | grep -Eq '(^|/)tests/(golden|fixtures)/' && continue
    case "$st" in
      D) echo "$p: deleted" ;;
      M) n="$(git diff "origin/$STACK_TRUNK" -- "$p" | grep -E '^-' | grep -Ecv '^--- |^-[[:space:]]*$')"
         [ "$n" = 0 ] || echo "$p: $n existing line(s) changed or removed" ;;
    esac
  done
  src="$(git diff "origin/$STACK_TRUNK" -- . ':(exclude,glob)**/tests/**' ':(exclude,glob)tests/**' 2>/dev/null)"
  gone="$(printf '%s\n' "$src" | grep -Ec '^-[[:space:]]*#\[(tokio::)?test')"
  added="$(printf '%s\n' "$src" | grep -Ec '^\+[[:space:]]*#\[(tokio::)?test')"
  ignored="$(printf '%s\n' "$src" | grep -Ec '^\+[[:space:]]*#\[ignore')"
  [ "$gone" -le "$added" ] || echo "sources: $((gone - added)) test function(s) removed"
  [ "$ignored" = 0 ] || echo "sources: $ignored test(s) newly marked ignored"
}

rs_new_tests() {
  git diff --no-renames -U3 "origin/$STACK_TRUNK" -- '*.rs' 2>/dev/null | awk '
    /^\+\+\+ / { file = substr($0, 7); armed = 0; next }
    /^\+[ \t]*#\[(tokio::)?test/ { armed = 1; next }
    armed && /^[+ ][ \t]*(pub(\([a-z]+\))? )?(async )?fn [A-Za-z0-9_]+/ {
      line = $0; sub(/.*fn /, "", line); sub(/[^A-Za-z0-9_].*/, "", line); print file, line; armed = 0 }'
}
rs_removed_test_count() { git diff --no-renames "origin/$STACK_TRUNK" -- '*.rs' 2>/dev/null | grep -Ec '^-[[:space:]]*#\[(tokio::)?test'; }
# The line that says which regression a new test guards.
rs_guard_line() { # rs_guard_line <file> <function>
  # shellcheck disable=SC2046
  cat .transit/plan.md .transit/verdict.md $(rs_contracts) 2>/dev/null | grep -E "(^|[^A-Za-z0-9_])$(basename "$1" .rs)(\\.rs)?::$2\`? +guards: *[^ ]" | head -n 1   # the path form <dir>/<file>.rs::<fn> too
}
# New tests that are neither a claim's proof nor a regress test with a named regression.
rs_unaccounted_tests() {
  local f fn proofs c
  proofs="$(for c in $(rs_contracts); do rs_rows "$c" | cut -d'|' -f3; done)"
  rs_new_tests | while read -r f fn; do
    [ -n "$fn" ] || continue
    if printf '%s' "$f" | grep -Eq '^(crates/[^/]+/)?tests/' && ! printf '%s' "$f" | grep -Eq "$STACK_REGRESS_RE"; then
      printf '%s\n' "$proofs" | grep -qx "$(basename "$f" .rs)::$fn" || echo "$f::$fn is a new test that no claim names: make it a claim's proof, or remove it"
    fi
    [ -n "$(rs_guard_line "$f" "$fn")" ] || echo "$f::$fn has no line '- $(basename "$f" .rs)::$fn guards: <the regression no existing test catches>' under ## Tests"
  done
}

# Regress proofs this card added or changed.
rs_regress_files() {
  { git diff --name-only "origin/$STACK_TRUNK" 2>/dev/null; git ls-files -o --exclude-standard 2>/dev/null; } | sort -u \
    | grep -E "$STACK_REGRESS_RE" | while read -r f; do [ -f "$f" ] && echo "$f"; done
}

# One "sha256  path" line per regress proof Review wrote.
rs_lock_check() {
  local lock="$1" h p bad=0 now
  while read -r h p; do
    case "$h" in ''|'#'*) continue ;; esac
    [ -f "$p" ] && [ "$(sha256sum "$p" | cut -d' ' -f1)" = "$h" ] || { echo "$p changed or is gone since Review locked it"; bad=1; }
  done < "$lock"
  for now in $(rs_regress_files); do
    grep -q "  $now\$" "$lock" || { echo "$now was added or changed after Review locked the proofs"; bad=1; }
  done
  return $bad
}

if [ "${BASH_SOURCE[0]}" = "$0" ] && [ "${1:-}" = lock ]; then
  cd "$(git rev-parse --show-toplevel)" || exit 2
  mkdir -p .transit
  { echo "# regress proofs this card added (sha256  path)"; rs_regress_files | xargs -r sha256sum; } > .transit/proof-lock.txt
  cat .transit/proof-lock.txt
fi

if [ "${BASH_SOURCE[0]}" = "$0" ] && [ "${1:-}" = contracts ]; then
  cd "$(git rev-parse --show-toplevel)" || exit 2
  shelf="$(rs_contract_shelf "$(dirname "$(pwd -P)")")"
  mkdir -p .transit/earlier && rm -f -- .transit/earlier/*.md
  cp "$shelf/"*.md .transit/earlier/ 2>/dev/null || { echo "no earlier contracts on this board"; exit 0; }
  ls .transit/earlier
fi
