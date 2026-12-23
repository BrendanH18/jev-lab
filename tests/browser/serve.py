"""Start Jev Lab for the browser tests, isolated from this checkout's own data.

    python tests/browser/serve.py http://127.0.0.1:<stub port> [session budget in USD]

The server binds 127.0.0.1 on a free port and prints its port and temporary Workbench directory on its first line.
Every model call goes to the given loopback stub with a fake key. The project's .env is never read, and the temporary
directory is deleted on exit. The optional budget is JEV_LAB_BUDGET_USD for this server, so a spec can reach a spend
preview above the budget left with a few rows.
"""

from __future__ import annotations

import json
import shutil
import signal
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import jev.config  # noqa: E402
from jev import workbench  # noqa: E402
from jev.web.app import App  # noqa: E402
from jev.web.http import Server  # noqa: E402


def main() -> int:
    stub = sys.argv[1] if len(sys.argv) in (2, 3) else ""
    if urlparse(stub).hostname != "127.0.0.1":
        sys.exit("usage: serve.py http://127.0.0.1:<stub port> [session budget in USD]")
    budget = {"JEV_LAB_BUDGET_USD": sys.argv[2]} if len(sys.argv) == 3 else {}
    folder = Path(tempfile.mkdtemp(prefix="jev-browser-"))
    try:
        (folder / ".gitignore").write_text(".env\n")
        settings = jev.config.Settings(
            environ={
                "TYPESAFE_API_KEY": "sk-browser-test",
                "TYPESAFE_BASE_URL": stub,
                "TYPESAFE_DEFAULT_MODEL": "jev-1.14.0",
                "JEV_LAB_QUIET": "1",
                "JEV_LAB_RPM": "1000",  # a spec's tests may send more than 120 calls a minute between them
                **budget,
            },
            env_file=folder / ".env",
        )
        jev.config.WORKBENCH_DIR = workbench.WORKBENCH_DIR = folder / "workbench"
        # The test stops this process with SIGTERM: exit through the finally below, which deletes the directory.
        signal.signal(signal.SIGTERM, lambda *_args: sys.exit(0))
        httpd = Server(App(settings), 0)
        print(json.dumps({"port": httpd.server_port, "workbench_dir": str(workbench.WORKBENCH_DIR)}), flush=True)
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        return 0
    finally:
        shutil.rmtree(folder, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
