"""Request checks that keep the local server private to the browser on this machine.

Threat model: the server holds a paid API key and runs on 127.0.0.1. The attacks that reach a
loopback server are web pages you happen to visit (CSRF) and DNS rebinding (a hostile site whose
DNS record points at 127.0.0.1). Defences, in the order they run:

1. Host allow-list. Only loopback names on our port are served, which defeats DNS rebinding.

Pages and static files need no more than that. Every /api/ request and every POST also passes:

2. Fetch Metadata. Browsers send `Sec-Fetch-Site`; anything but `same-origin` / `none` is refused.
3. Origin check. When an `Origin` header is present it must be one of ours.
4. Session token. The request must carry `X-Jev-Token`, a random value that only pages served by
   this process contain. It is a custom header, so browsers preflight it, and a cross-origin page
   can neither read the token nor pass the preflight. API reads need it too: GET /api/models calls
   TypeSafe with the user's key.
5. JSON only. Request bodies must be `application/json`, which rules out plain HTML form posts.

This mirrors Go 1.25's `http.CrossOriginProtection` plus the token as belt-and-braces.
"""

from __future__ import annotations

import re
import secrets
from typing import Mapping, Optional

LOOPBACK_HOSTS = ("127.0.0.1", "localhost", "[::1]")
# One of those names, alone or with a port. Anything else after the name is refused, not ignored.
_HOST = re.compile(r"(?:%s)(?::([0-9]{1,5}))?" % "|".join(map(re.escape, LOOPBACK_HOSTS)))
TOKEN_HEADER = "X-Jev-Token"


def new_token() -> str:
    return secrets.token_urlsafe(32)


def host_allowed(host_header: Optional[str], port: int) -> bool:
    match = _HOST.fullmatch((host_header or "").strip().lower())
    return bool(match) and (match[1] is None or int(match[1]) == port)


def allowed_origins(port: int) -> tuple:
    return tuple("http://%s:%d" % (name, port) for name in LOOPBACK_HOSTS)


def is_json(content_type: Optional[str]) -> bool:
    """True for the application/json media type itself, with or without parameters such as a charset."""
    return (content_type or "").partition(";")[0].strip().lower() == "application/json"


def check_request(
    method: str, headers: Mapping[str, str], token: str, port: int, *, is_api: bool = True, has_body: bool = False
) -> Optional[str]:
    """Return None when the request may proceed, otherwise a short reason for the 403."""
    if not host_allowed(headers.get("Host"), port):
        return "host"
    if method == "GET" and not is_api:
        return None
    site = (headers.get("Sec-Fetch-Site") or "").strip().lower()
    if site and site not in ("same-origin", "none"):
        return "sec-fetch-site"
    origin = (headers.get("Origin") or "").strip().lower()
    if origin and origin not in allowed_origins(port):  # "null" included
        return "origin"
    supplied = headers.get(TOKEN_HEADER) or ""
    # compare_digest raises on non-ASCII text; the token is ASCII, so such a header can never match.
    if not supplied or not supplied.isascii() or not secrets.compare_digest(supplied, token):
        return "token"
    if has_body and not is_json(headers.get("Content-Type")):
        return "content-type"
    return None


REASONS = {
    "host": "Refused: this server only answers requests addressed to localhost (DNS-rebinding guard).",
    "sec-fetch-site": "Refused: cross-site request (Sec-Fetch-Site).",
    "origin": "Refused: request came from another origin.",
    "token": "Refused: missing or stale session token. Reload the page.",
    "content-type": "Refused: request bodies must be application/json.",
}
