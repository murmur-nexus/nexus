"""Publish the docs for agents: llms.txt, llms-full.txt and a markdown twin of every page.

All three are generated from the pages on each build, so they need no upkeep.
A twin sits at its page's address plus `.md` (`concepts/teams/` pairs with
`concepts/teams.md`, the site root with `index.md`), which is what the
CloudFront function on docs.murmur.nexus rewrites a markdown request to.
"""

from __future__ import annotations

import posixpath
import re
from pathlib import Path
from urllib.parse import urlsplit

from mkdocs.plugins import event_priority

_SNIPPET = re.compile(r'^([ \t]*)--8<--[ \t]+"([^"]+)"[ \t]*$', re.MULTILINE)
_LINK = re.compile(r"\]\((?![a-z][a-z0-9+.-]*:|/|#)([^)\s#]+\.md)(#[^)\s]*)?\)")

# src_uri -> (title, page url, markdown), and the navigation, for one build.
_pages: dict = {}
_nav: list = []


def on_pre_build(config):
    _pages.clear()


def on_nav(nav, config, files):
    _nav[:] = nav.items
    return nav


# Last, so that macros have expanded the version variables.
@event_priority(-100)
def on_page_markdown(markdown, page, config, files):
    docs_dir = Path(config["docs_dir"])

    def snippet(match):
        indent, name = match.groups()
        text = (docs_dir / name).read_text(encoding="utf-8").rstrip("\n")
        return "\n".join(indent + line if line else line for line in text.split("\n"))

    _pages[page.file.src_uri] = (page.title, page.url, _SNIPPET.sub(snippet, markdown))
    return markdown


def _twin(url: str) -> str:
    trimmed = url.strip("/")
    return f"{trimmed}.md" if trimmed else "index.md"


def on_post_page(output, page, config):
    base = urlsplit(config["site_url"]).path
    tag = f'<link rel="alternate" type="text/markdown" href="{base}{_twin(page.url)}">\n'
    return output.replace("</head>", f"{tag}</head>", 1)


def _description(markdown: str) -> str:
    """The first paragraph of prose, on one line and without link targets."""
    for block in re.split(r"\n\s*\n", markdown):
        text = block.strip()
        if text and not text.startswith(("#", "!", "|", "`", "-", "*", "<", ">")):
            return " ".join(re.sub(r"\[([^\]]*)\]\([^)]*\)", r"\1", text).split())
    return ""


def on_post_build(config):
    site_dir = Path(config["site_dir"])
    site_url = config["site_url"]
    base = urlsplit(site_url).path

    bodies = {}
    for src_uri, (title, url, markdown) in _pages.items():

        def absolute(match, folder=posixpath.dirname(src_uri)):
            target = posixpath.normpath(posixpath.join(folder, match.group(1)))
            if target not in _pages:
                return match.group(0)
            return f"]({base}{_twin(_pages[target][1])}{match.group(2) or ''})"

        bodies[src_uri] = _LINK.sub(absolute, markdown).strip()
        twin = site_dir / _twin(url)
        twin.parent.mkdir(parents=True, exist_ok=True)
        twin.write_text(bodies[src_uri] + "\n", encoding="utf-8")

    index = [f"# {config['site_name']}", "", f"> {config['site_description']}", ""]
    ordered = []

    def walk(items, heading):
        pages = [item for item in items if item.is_page]
        if pages:
            index.extend([f"## {heading}", ""])
            for page in pages:
                src_uri = page.file.src_uri
                ordered.append(src_uri)
                title, url, markdown = _pages[src_uri]
                description = _description(markdown)
                line = f"- [{title}]({base}{_twin(url)})"
                index.append(f"{line}: {description}" if description else line)
            index.append("")
        for item in items:
            if item.is_section:
                walk(item.children, item.title)

    walk(_nav, "Start here")
    index.extend(["## Optional", "", f"- [Every page in one file]({base}llms-full.txt)", ""])
    (site_dir / "llms.txt").write_text("\n".join(index), encoding="utf-8")

    full = [f"Source: {site_url}{_pages[s][1]}\n\n{bodies[s]}\n" for s in ordered]
    (site_dir / "llms-full.txt").write_text("\n---\n\n".join(full), encoding="utf-8")
