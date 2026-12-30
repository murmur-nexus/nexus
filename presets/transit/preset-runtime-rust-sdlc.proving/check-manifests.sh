#!/bin/bash
# check-manifests.sh [--show]   The maintainer's self test of the package, beside it and not in it (`nexus transit prove`
# runs the canaries; it cannot run this).
# capsules/set1-process/<role>/murmur.yaml and capsules/set2-http/<role>/murmur.yaml may differ only in the lines listed in
# manifest-differences/<role>.txt, beside this script, ("<" set1-process only, ">" set2-http only), so a change made to one set and not the
# other is caught. One difference is normalised first: set1-process also allows the linkers ld.bfd and ld.lld, whose dotted
# names the HTTP provider refuses as tool names. Each role's instructions.md is the same text in both sets, and no manifest
# names a system prompt: mur reads instructions.md beside murmur.yaml. --show prints what each role differs in now.
# Exit 0 in step, 1 drifted.
kit="$(cd "$(dirname "$0")" && pwd)" || exit 2
cd "${kit%.proving}" || exit 2
fail=0
for dir in capsules/set1-process/*/; do
  role="$(basename "$dir")"
  a="capsules/set1-process/$role/murmur.yaml"; b="capsules/set2-http/$role/murmur.yaml"
  [ -f "$a" ] && [ -f "$b" ] || { echo "FAIL  $role: a manifest is missing in one set"; fail=1; continue; }
  got="$(diff <(sed 's/ ld\.bfd, ld\.lld,//' "$a") "$b" | grep '^[<>]')"
  if [ "${1:-}" = --show ]; then printf '== %s\n%s\n' "$role" "$got"; continue; fi
  want="$kit/manifest-differences/$role.txt"
  [ -f "$want" ] || { echo "FAIL  $role: no list at $want"; fail=1; continue; }
  if [ "$got" = "$(cat "$want")" ]; then echo "PASS  $role"; else
    echo "FAIL  $role: the two sets differ in lines the package does not list (- listed, + found):"
    diff -u "$want" <(printf '%s\n' "$got") | tail -n +3 | sed 's/^/      /'; fail=1
  fi
done
for dir in capsules/set1-process/*/; do
  role="$(basename "$dir")"
  a="capsules/set1-process/$role/instructions.md"; b="capsules/set2-http/$role/instructions.md"
  if [ ! -s "$a" ] || [ ! -s "$b" ]; then echo "FAIL  $role: instructions.md is missing or empty in a set"; fail=1
  elif cmp -s "$a" "$b"; then echo "PASS  $role instructions.md is the same in both sets"
  else echo "FAIL  $role: instructions.md differs between the sets"; fail=1; fi
done
if grep -n 'system_prompt' capsules/set1-process/*/murmur.yaml capsules/set2-http/*/murmur.yaml; then
  echo "FAIL  a manifest names a system prompt; the capsule's instructions are instructions.md beside it"; fail=1
fi
# 0.8.3 (round 12, card 8): the planner runs its proofs, so it needs more turns than the 60 it had; a lower number is a regression.
for f in capsules/set1-process/planner/murmur.yaml capsules/set2-http/planner/murmur.yaml; do
  n="$(sed -n 's/^  max_turns: *\([0-9]*\).*/\1/p' "$f" | head -n 1)"
  if [ "${n:-0}" -ge 120 ]; then echo "PASS  planner max_turns $n in $f"; else echo "FAIL  planner max_turns is ${n:-unset} in $f (floor 120)"; fail=1; fi
done
for dir in capsules/set2-http/*/; do
  [ -d "capsules/set1-process/$(basename "$dir")" ] || { echo "FAIL  $(basename "$dir"): only in the set2-http set"; fail=1; }
done
exit "$fail"
