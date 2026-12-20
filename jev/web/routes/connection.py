"""The connection: status, the API key and the model."""

from __future__ import annotations

from ... import envfile
from ...client import JevClient, is_versioned
from ..app import App, BadRequest


def status(app: App, _body: dict) -> dict:
    return app.status()


def save_key(app: App, body: dict) -> dict:
    """Use a key for this run once TypeSafe accepts it and, with `save`, write it to .env."""
    key = body.get("key")
    key = key.strip() if isinstance(key, str) else ""
    if not key:
        raise BadRequest("Paste an API key first.")
    if not (key.isascii() and key.isprintable()):  # it could not be sent in a header
        raise BadRequest("That does not look like an API key.")
    with app.key_lock:
        # Checked on a client of its own, so a run in progress never sends calls with a key TypeSafe has not accepted.
        models = JevClient(app.settings, app.client.guard, api_key=key).models().get("models", [])
        app.client.set_api_key(key)
        saved, save_error = _write_key(app, key, bool(body.get("replace"))) if body.get("save") else (False, None)
    return {"saved": saved, "save_error": save_error, "models": models, **app.status()}


def _write_key(app: App, key: str, replace: bool) -> tuple[bool, str | None]:
    """Whether the key was saved, and otherwise why not. The key stays active for this run either way."""
    client, env_file = app.client, app.settings.env_file
    client.reload_settings()
    existing = client.settings.file_values.get(envfile.KEY_NAME)
    if existing and existing != key and not replace:
        return False, (
            "A different key is already saved in .env. Use “Forget key” first "
            "(or send replace: true). The new key is active for this run only."
        )
    try:
        envfile.write_key(env_file.parent, key, env_file.name)
    except envfile.EnvFileError as err:
        return False, str(err)
    except OSError as err:
        return False, "Could not write .env: %s" % (err.strerror or "unknown error")
    client.reload_settings()
    # Environment settings still take precedence over .env. Keep the validated key
    # active for this run when the launching shell supplied a different one.
    client.set_api_key(key if client.settings.api_key != key else None)
    return True, None


def forget_key(app: App, _body: dict) -> dict:
    client, env_file = app.client, app.settings.env_file
    with app.key_lock:
        client.set_api_key(None)
        try:
            removed = envfile.forget_key(env_file.parent, env_file.name)
        finally:  # even when .env could not be changed, no call in this run uses the key again
            client.reload_settings()
            for values in (client.settings.environ, client.settings.file_values):
                values.pop(envfile.KEY_NAME, None)
    return {**app.status(), "removed_from_file": removed}


def models(app: App, _body: dict) -> dict:
    return app.client.models()


def check_model(app: App, model: str) -> None:
    """BadRequest unless this key can use `model`: the configured or current model, a listed name, or a versioned id.

    GET /v1/models currently lists only the aliases; versioned ids are accepted whether or not they appear in the
    list (https://docs.typesafe.ai/models#list-models)."""
    client = app.client
    if not model or model in (client.settings.model, client.model) or is_versioned(model):
        return
    names = [m.get("name") for m in client.models().get("models", [])]
    if model not in names:
        raise BadRequest(
            "%s is not available to this key. Choose one of: %s, or a versioned id such as "
            "jev-1.14.0." % (model, ", ".join(names))
        )


def choose_model(app: App, body: dict) -> dict:
    """Choose the model for this server run. An empty value returns to TYPESAFE_DEFAULT_MODEL."""
    model = str(body.get("model") or "").strip()
    check_model(app, model)
    app.client.set_model(model if model != app.client.settings.model else None)
    return app.status()


ROUTES = {
    ("GET", "/api/status"): status,
    ("POST", "/api/key"): save_key,
    ("POST", "/api/key/forget"): forget_key,
    ("GET", "/api/models"): models,
    ("POST", "/api/model"): choose_model,
}
