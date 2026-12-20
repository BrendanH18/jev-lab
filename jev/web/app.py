"""One running Jev Lab: the settings, client and in-memory demo state that request handlers share.

server.py builds one App, and each test builds its own. Handlers take it as their first argument, so nothing here is
a module global.
"""

from __future__ import annotations

import os
import threading
import time
from pathlib import Path
from typing import Optional

from .. import envfile, security
from ..approvals import Approvals
from ..autopilot import Autopilot
from ..client import JevClient, price_per_input_token, supports_box
from ..config import PROJECT_ROOT, Settings
from ..play import Games
from ..world import World

VERSION = "0.3.0"
STATIC = PROJECT_ROOT / "static"
MAX_BODY_BYTES = 12 * 1024 * 1024  # room for a few base64 photos
GIT_CHECK_SECONDS = 60


class BadRequest(Exception):
    """The request cannot be used as sent. The browser gets a 400 with this message."""


class App:
    """`settings` is required so that only server.py reads the project's own .env. `settings.env_file` is also the
    file the API key is saved to."""

    def __init__(
        self,
        settings: Settings,
        client: Optional[JevClient] = None,
        *,
        static: Path = STATIC,
        max_body_bytes: int = MAX_BODY_BYTES,
    ):
        self.settings = settings
        self.client = client or JevClient(settings)
        self.static = static
        self.max_body_bytes = max_body_bytes
        self.token = security.new_token()  # in every page, and required on every /api/ request
        self.world = World()  # Dispatch's world, which Shield and Claims read
        self.approvals = Approvals(self.world)
        self.autopilot = Autopilot(self.client)
        self.games = Games(self.client)
        self.key_lock = threading.Lock()  # one key change at a time, so a failed one restores the right key
        self.assets: Optional[tuple[str, dict]] = None  # the last page's asset version and stamps (jev/web/pages.py)
        self._git_checked: Optional[tuple] = None

    def status(self) -> dict:
        """What the top bar and the connection dialog show. Never includes the key."""
        client = self.client
        return {
            "version": VERSION,
            "configured": client.configured,
            "key_source": client.key_source,
            "model": client.model,
            "model_source": client.model_source,
            "default_model": client.settings.model,
            "supports_box": supports_box(client.model),
            "backend": client.backend,
            "price_per_mtok_input": price_per_input_token(client.model) * 1_000_000,
            "spend": client.guard.snapshot(),
            "env": self.env_status(),
        }

    def env_status(self) -> dict:
        problems, git_repo = self._git_checks()
        return {
            "path": ".env",
            "exists": self.settings.env_file.exists(),
            "perms_ok": envfile.permissions_ok(self.settings.env_file),
            "git_repo": git_repo,
            "problems": problems,
            "can_save": not problems,
        }

    def _git_checks(self) -> tuple[list, bool]:
        """The `.env` preflight and whether this is a git checkout, for display. Each takes several git processes, and
        every page and every POST asks for the status, so the answer is kept until a file git reads here changes, for
        at most GIT_CHECK_SECONDS. Saving a key runs its own preflight (jev/envfile.py) and never trusts this one."""
        root, name = self.settings.env_file.parent, self.settings.env_file.name
        stamps = []
        for watched in ("", ".gitignore", ".git", ".git/index", ".git/info/exclude"):
            try:
                stamps.append(os.stat(root / watched).st_mtime_ns)
            except OSError:
                stamps.append(None)
        known = self._git_checked
        if known and known[0] == stamps and time.monotonic() - known[1] < GIT_CHECK_SECONDS:
            return known[2]
        result = (envfile.preflight(root, name), envfile.in_git_repo(root))
        self._git_checked = (stamps, time.monotonic(), result)
        return result
