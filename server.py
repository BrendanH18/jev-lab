#!/usr/bin/env python3
"""Jev Lab: a local server for the demos, the Workbench, and the API-key onboarding.

    uv run --locked server.py
    open http://127.0.0.1:8321

The TypeSafe API key stays on this server. The browser never sees it, and every request is checked
by jev/security.py so that other websites cannot drive this server or spend your credits. The server
itself is in jev/web.
"""

from __future__ import annotations

import os
import sys

from jev.config import Settings
from jev.web.app import VERSION, App
from jev.web.http import Server


def main() -> int:
    app = App(Settings())
    client, port = app.client, app.settings.port
    try:
        httpd = Server(app, port)
    except (OSError, OverflowError) as err:
        print("Could not listen on 127.0.0.1:%d (%s). Set PORT=<other port> and try again." % (port, err))
        return 1
    key_note = (
        ("API key from %s" % client.key_source) if client.configured else "no API key yet: connect one in the app"
    )
    print("\n  Jev Lab %s  →  http://127.0.0.1:%d" % (VERSION, port))
    print("  model %s via %s · %s" % (client.model, client.backend, key_note))
    print("  every call is live · spend guard $%.2f per run (JEV_LAB_BUDGET_USD)\n" % client.guard.budget_usd)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        try:
            print("\n  bye", flush=True)
        finally:  # also when the output goes to a program that Ctrl-C has ended already
            os._exit(0)  # a normal exit would first wait for the calls in flight, up to two minutes
    return 0


if __name__ == "__main__":
    sys.exit(main())
