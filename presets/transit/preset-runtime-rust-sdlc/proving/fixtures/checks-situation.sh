situation() { local d rc=0; d="$(mktemp -d /tmp/tally-situation.XXXXXX)"; cp -r . "$d/tree"; ( cd "$d/tree" && "$@" ) || rc=$?; rm -r -- "$d"; return $rc; }
