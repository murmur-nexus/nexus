# nexus docs

The nexus documentation site, built with MkDocs and Material for MkDocs. Pages live in `content/`;
the navigation is in `mkdocs.yml`.

## Install tooling (pinned)

From the repository root:

```bash
python3 -m venv .venv-docs
source .venv-docs/bin/activate
pip install -r docs/requirements.txt
```

## Build (strict)

```bash
cd docs
mkdocs build --strict
```

The build fetches the artifact index from the latest `murmur-nexus/murmur-artifacts`
release, so it needs network access.

## Serve locally

```bash
cd docs
mkdocs serve
```

`docs/transit/` and `docs/adr/` are design documents, not part of the site. `docs/archive/` is
history: designs that were cut from nexus or never built as written, kept with their git history and
linked from no page of the site.
