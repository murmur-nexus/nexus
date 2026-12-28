#!/bin/bash
# git-credential.sh <get|store|erase>   git's credential helper for origin, run from the board (board.sh sets it). For `get`
# it reads git's attributes on stdin and prints the board's token only for the scheme and host of origin's URL. Exit 0
# printed; 1 nothing printed, with at most one line on stderr. The token is never an argument, in a file or on stderr.
set +x
[ "${1:-}" = get ] || exit 1

protocol="" host=""
while IFS= read -r line || [ -n "$line" ]; do
  [ -n "$line" ] || break
  case "$line" in protocol=*) protocol="${line#protocol=}" ;; host=*) host="${line#host=}" ;; esac
done

# True when the request is for the host of origin's fetch or push URL, with its port and without the login a URL holds.
for_origin() {
  local project url rest
  project="$(cd "$(dirname "$0")/../../.." && pwd)" || return 1
  while IFS= read -r url; do
    case "$url" in *://*) ;; *) continue ;; esac
    rest="${url#*://}"; rest="${rest%%/*}"; rest="${rest##*@}"
    [ "${url%%://*}" = "$protocol" ] && [ -n "$rest" ] && [ "${rest,,}" = "${host,,}" ] && return 0
  done < <(unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR
           git -C "$project" remote get-url --all origin 2>/dev/null; git -C "$project" remote get-url --push --all origin 2>/dev/null)
  return 1
}
for_origin || exit 1

name='{{ credential.github }}'   # the variable's name, never its value
file="$HOME/.murmur/config.yaml"

# Sets token to the value of credentials.<name> in mur's config file. Returns 1 when the file holds none, 2 when it holds
# one that cannot be read for certain: only a plain, single quoted or double quoted value on one line is read.
from_config() {
  local line value="" found=0 block=0
  local quoted='^"([^"\\]*)"([[:space:]]+#.*)?$' single="^'([^']*)'([[:space:]]+#.*)?\$"
  [ -f "$file" ] && [ -r "$file" ] || return 1
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    if [ "$block" = 0 ]; then
      [[ $line =~ ^credentials:[[:space:]]*$ ]] && block=1
      [[ $line =~ ^credentials:[[:space:]]*[^[:space:]#] ]] && return 2   # the whole block in flow form
      continue
    fi
    [[ $line =~ ^[[:space:]]*(#.*)?$ ]] && continue
    if [ "$found" = 1 ]; then
      [[ $line =~ ^"  "[[:space:]] ]] && return 2   # the value goes on over this line
      break
    fi
    [[ $line =~ ^[[:space:]] ]] || break
    case "$line" in "  $name:"|"  $name: "*) found=1; value="${line#"  $name:"}" ;; esac
  done < "$file"
  [ "$found" = 1 ] || return 1
  value="${value#"${value%%[![:space:]]*}"}"; value="${value%"${value##*[![:space:]]}"}"
  case "$value" in
    ""|"~"|null|Null|NULL|"#"*) return 1 ;;
    '"'*) [[ $value =~ $quoted ]] || return 2; token="${BASH_REMATCH[1]}" ;;
    "'"*) [[ $value =~ $single ]] || return 2; token="${BASH_REMATCH[1]}" ;;
    "["*|"]"*|"{"*|"}"*|","*|"|"*|">"*|"&"*|"*"*|"!"*|"%"*|"@"*|'`'*|"- "*|"? "*|": "*) return 2 ;;
    *[[:space:]]*|*:) return 2 ;;
    *) token="$value" ;;
  esac
  [ -n "$token" ] || return 1
}

token=""
[[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] && token="${!name:-}"
if [ -z "$token" ]; then
  from_config; rc=$?
  case "$rc" in
    0) ;;
    2) echo "git-credential.sh: cannot read credentials.$name in $file for certain: write it with mur config set -g credentials.$name, or export $name" >&2; exit 1 ;;
    *) echo "git-credential.sh: no $name in the environment or in $file" >&2; exit 1 ;;
  esac
fi
case "$token" in *$'\n'*|*$'\r'*) echo "git-credential.sh: $name holds more than one line" >&2; exit 1 ;; esac
printf 'username=x-access-token\npassword=%s\n' "$token"
