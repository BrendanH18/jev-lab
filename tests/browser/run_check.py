"""Run scripts/check.py with the browser server's temporary Workbench directory."""

from __future__ import annotations

import runpy
import sys
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from jev import config, envfile, workbench  # noqa: E402

if __name__ == "__main__":
    config.WORKBENCH_DIR = workbench.WORKBENCH_DIR = Path(sys.argv.pop(1))
    with mock.patch.object(envfile, "read", return_value={}):
        runpy.run_path(str(ROOT / "scripts" / "check.py"), run_name="__main__")
