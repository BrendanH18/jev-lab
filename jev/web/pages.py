"""The pages and static files: the top bar, theme and status each page arrives with, and asset versions.

Scripts and styles are requested under /v/<asset version>/, so a browser keeps them without asking again. Modules
import each other by relative path, which keeps a page's whole import graph on the version the page was served with.
"""

from __future__ import annotations

import base64
import functools
import hashlib
import json
import mimetypes
import os
import re
from pathlib import Path
from typing import Iterable, Optional

from .app import App
from .response import Response, json_response

PAGES = {
    "/": "index.html",
    "/shield": "shield.html",
    "/dispatch": "dispatch.html",
    "/autopilot": "autopilot.html",
    "/claims": "claims.html",
    "/reviews": "reviews.html",
    "/counter": "counter.html",
    "/find": "find.html",
    "/play": "play.html",
    "/workbench": "workbench.html",
}
IMMUTABLE = "private, max-age=31536000, immutable"
VERSIONED_ASSET = re.compile(r"/v/([0-9a-f]{16})(/(?:js|css)/.+)")
STATIC_IMPORT = re.compile(r'^(?:import|export)\b[^;"]*"\./([\w-]+\.js)";', re.MULTILINE)

# Shows a stored light or dark choice before the first paint; static/js/theme.js (THEME_KEY) owns it from there. It is
# the only inline script, and the policy below names it by its hash.
THEME_SCRIPT = (
    'try{const t=localStorage.getItem("jev:theme");'
    'if(t==="light"||t==="dark")document.documentElement.setAttribute("data-theme",t)}catch{}'
)
CSP = (
    "default-src 'self'; "
    "script-src 'self' 'sha256-%s'; "
    "style-src 'self'; "
    "img-src 'self' data:; "
    "connect-src 'self'; "
    "font-src 'none'; "
    "object-src 'none'; "
    "base-uri 'none'; "
    "form-action 'none'; "
    "frame-ancestors 'none'; "
    "require-trusted-types-for 'script'"
) % base64.b64encode(hashlib.sha256(THEME_SCRIPT.encode()).digest()).decode()


def _stamp(stat: os.stat_result) -> tuple:
    return stat.st_mtime_ns, stat.st_size


def read_assets(static: Path) -> tuple[str, dict]:
    """The asset version, which changes whenever a file in static/js or static/css is added, removed or edited, and
    the stamp of each file it covers by URL path."""
    stamps = {}
    for folder in ("css", "js"):
        with os.scandir(static / folder) as entries:
            stamps.update(("/%s/%s" % (folder, e.name), _stamp(e.stat())) for e in entries if e.is_file())
    return hashlib.sha256(repr(sorted(stamps.items())).encode()).hexdigest()[:16], stamps


def _is_current(app: App, version: str, path: str, file: str) -> bool:
    """Whether `file` is what `version` names, so its browser may keep it. A page asks for a dozen files at once, so
    this checks the one file against the stamps its page was rendered with rather than reading the folders again."""
    if app.assets is None:  # a page from before this server started
        app.assets = read_assets(app.static)
    current, stamps = app.assets
    return version == current and stamps.get(path) == _stamp(os.stat(file))


@functools.lru_cache(maxsize=32)
def module_graph(folder: Path, entry: str, _version: str) -> tuple:
    """Every module `entry` imports at load, directly or not, so the page can ask for all of them at once instead of
    finding each level after parsing the one above."""
    found = [entry]
    for name in found:
        found += [m for m in STATIC_IMPORT.findall((folder / name).read_text(encoding="utf-8")) if m not in found]
    return tuple(dict.fromkeys(found[1:]))


def top_bar(static: Path, path: str) -> str:
    """The shared top bar with `path` marked as the current page."""
    bar = (static / "partials" / "topbar.html").read_text(encoding="utf-8")
    bar = bar.replace('<a href="%s"' % path, '<a href="%s" aria-current="page"' % path)
    demo = re.search(r'<a href="%s" aria-current="page" class="demo"><b>(.*?)</b>' % re.escape(path), bar)
    if demo:
        bar = bar.replace(">Demos</button>", ' class="current"><span>Demos / </span>%s</button>' % demo[1])
    return bar


def render_page(app: App, path: str) -> bytes:
    """A page with everything its first paint needs: the top bar, the stored theme, the session token and the status."""
    html = (app.static / PAGES[path]).read_text(encoding="utf-8")
    app.assets = read_assets(app.static)
    version = app.assets[0]
    entry = re.search(r'<script type="module" src="/js/([\w-]+\.js)"', html)
    modules = module_graph(app.static / "js", entry[1], version) if entry else ()
    head = (
        '<meta name="jev-csrf" content="%s">\n<script type="application/json" id="jev-status">%s</script>\n%s</head>'
    ) % (
        app.token,
        json.dumps(app.status()).replace("<", "\\u003c"),
        "".join('<link rel="modulepreload" href="/js/%s">\n' % name for name in modules),
    )
    # The theme script goes ahead of the stylesheet, because a script after one waits for it.
    html = html.replace("<head>", "<head>\n<script>%s</script>" % THEME_SCRIPT, 1)
    html = html.replace("</head>", head, 1).replace("<body>", "<body>\n" + top_bar(app.static, path), 1)
    return re.sub(r'\b(href|src)="/(css|js)/', r'\1="/v/%s/\2/' % version, html).encode()


def static_file(static: Path, path: str) -> Optional[str]:
    """The file under `static` that a URL path names, or None. Symlinks are resolved before the containment check,
    and its separator excludes sibling folders that share a prefix."""
    root = os.path.realpath(static)
    try:
        file = os.path.realpath(os.path.join(root, path.lstrip("/")))
    except ValueError:  # a NUL byte
        return None
    return file if file.startswith(root + os.sep) and os.path.isfile(file) else None


def respond(app: App, path: str, if_none_match: Iterable[str]) -> Response:
    """A page or a static file. Neither needs the session token: a page is where the browser gets it."""
    if path in PAGES:
        return Response(200, render_page(app, path), "text/html; charset=utf-8")
    versioned = VERSIONED_ASSET.fullmatch(path)
    file = static_file(app.static, versioned[2] if versioned else path)
    if file is None:
        return json_response(404, {"error": "Not found"})
    content_type = mimetypes.guess_type(file)[0] or "application/octet-stream"
    is_html = content_type in ("text/html", "application/xhtml+xml")
    if content_type.startswith("text/") or content_type.endswith("javascript"):
        content_type += "; charset=utf-8"
    data = Path(file).read_bytes()
    if is_html:
        return Response(200, data, content_type)
    # A page older than the last edit gets today's file, which its browser must not keep under the old version. Checked
    # after reading, so an edit in between counts.
    current = bool(versioned) and _is_current(app, versioned[1], versioned[2], file)
    cache = IMMUTABLE if current else "no-cache"
    etag = '"%s"' % hashlib.sha256(data).hexdigest()
    condition = ",".join(if_none_match)
    tags = (tag.strip().removeprefix("W/") for tag in condition.split(","))
    if condition.strip() == "*" or etag in tags:
        return Response(304, b"", cache=cache, etag=etag)
    return Response(200, data, content_type, cache, etag)
