"""Read and write the project's `.env` file safely.

The dashboard can save the TypeSafe API key here so it survives restarts. Before writing, the
server checks that the file cannot be committed by accident (it must be gitignored and not already
tracked), writes atomically, and sets owner-only permissions. Nothing here ever prints a key.
"""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import tempfile
from pathlib import Path
from typing import Dict, List, Optional

KEY_NAME = "TYPESAFE_API_KEY"
_LINE = re.compile(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$")
# A quoted value, optionally followed by a comment: KEY="value" # note. The quotes are not part of the value.
_QUOTED = re.compile(r"""(["'])(.*?)\1(?:\s+#.*)?""")
# A comment after an unquoted value starts at a space or tab followed by "#".
_COMMENT = re.compile(r"\s#")


class EnvFileError(Exception):
    pass


def parse(text: str) -> Dict[str, str]:
    values: Dict[str, str] = {}
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        m = _LINE.match(line)
        if not m:
            continue
        value = m.group(2)
        quoted = _QUOTED.fullmatch(value)
        if quoted:
            value = quoted.group(2)
        else:
            value = _COMMENT.split(value, 1)[0].rstrip()
        values[m.group(1)] = value
    return values


def read(path: Path) -> Dict[str, str]:
    try:
        return parse(path.read_text())
    except FileNotFoundError:
        return {}


def _git(root: Path, *args: str) -> Optional[subprocess.CompletedProcess]:
    if not shutil.which("git"):
        return None
    try:
        return subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return None


def _git_says(root: Path, *args: str) -> Optional[bool]:
    """A yes/no question for git, which answers with exit code 0 or 1. None when it could not answer."""
    result = _git(root, *args)
    return {0: True, 1: False}.get(result.returncode) if result else None


def in_git_repo(root: Path) -> bool:
    result = _git(root, "rev-parse", "--is-inside-work-tree")
    return bool(result and result.returncode == 0 and result.stdout.strip() == "true")


def _ignored(root: Path, name: str) -> Optional[bool]:
    return _git_says(root, "check-ignore", "-q", name)


def _tracked(root: Path, name: str) -> Optional[bool]:
    return _git_says(root, "ls-files", "--error-unmatch", name)


def _listed_in_gitignore(root: Path, name: str) -> bool:
    try:
        lines = [ln.strip() for ln in (root / ".gitignore").read_text().splitlines()]
    except FileNotFoundError:
        return False
    return any(ln in (name, "/" + name, name + "*", "*.env", ".env*") for ln in lines)


def tracked_by_git(root: Path, name: str = ".env") -> bool:
    return in_git_repo(root) and bool(_tracked(root, name))


def preflight(root: Path, name: str = ".env") -> List[str]:
    """Reasons the key must NOT be written. Empty list means it is safe to proceed."""
    problems = []
    if in_git_repo(root):
        tracked, ignored = _tracked(root, name), _ignored(root, name)
        unanswered = tracked is None or ignored is None
    else:
        # Outside a checkout, or without git installed, the .gitignore file itself is all there is to read. Inside one,
        # a git that fails (a timeout, or a folder it does not trust) must not pass for "not tracked".
        tracked, ignored = False, _listed_in_gitignore(root, name)
        unanswered = bool(shutil.which("git")) and any((p / ".git").exists() for p in (root, *root.parents))
    if unanswered:
        problems.append(
            "Git could not say whether %s is ignored. Run `git status` in the project folder to see why." % name
        )
    if tracked:
        problems.append("%s is tracked by git. Run `git rm --cached %s` first." % (name, name))
    if ignored is False:
        problems.append("%s is not listed in .gitignore, so it could be committed." % name)
    if not os.access(root, os.W_OK):
        problems.append("The project folder is not writable.")
    return problems


def _atomic_write(path: Path, text: str) -> None:
    fd, tmp = tempfile.mkstemp(prefix=".env.", dir=str(path.parent))
    try:
        os.fchmod(fd, stat.S_IRUSR | stat.S_IWUSR)
        with os.fdopen(fd, "w") as handle:
            handle.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)


def write_key(root: Path, key: str, name: str = ".env") -> Path:
    """Insert or replace TYPESAFE_API_KEY in `.env`, keeping every other line intact."""
    problems = preflight(root, name)
    if problems:
        raise EnvFileError(" ".join(problems))
    if not key or any(ch.isspace() for ch in key) or len(key) > 512:
        raise EnvFileError("That does not look like an API key.")
    path = root / name
    try:
        lines = path.read_text().splitlines()
    except FileNotFoundError:
        lines = []
    new_line = "%s=%s" % (KEY_NAME, key)
    replaced = False
    for i, line in enumerate(lines):
        m = _LINE.match(line)
        if m and m.group(1) == KEY_NAME:
            lines[i] = new_line
            replaced = True
    if not replaced:
        lines.append(new_line)
    _atomic_write(path, "\n".join(lines).rstrip("\n") + "\n")
    return path


def forget_key(root: Path, name: str = ".env") -> bool:
    """Remove the key line. Deletes the file if nothing else is in it. Returns True if a key was removed."""
    path = root / name
    if path.is_symlink() and KEY_NAME in read(path):  # replacing the link would leave the key in the file behind it
        raise EnvFileError("%s is a link to another file. Remove %s from that file yourself." % (name, KEY_NAME))
    try:
        lines = path.read_text().splitlines()
    except FileNotFoundError:
        return False
    kept = []
    removed = False
    for line in lines:
        m = _LINE.match(line)
        if m and m.group(1) == KEY_NAME:
            removed = True
            continue
        kept.append(line)
    if not removed:
        return False
    if any(ln.strip() for ln in kept):  # keep the user's other settings and comments
        _atomic_write(path, "\n".join(kept).rstrip("\n") + "\n")
    else:
        path.unlink()
    return True


def permissions_ok(path: Path) -> Optional[bool]:
    """None if the file does not exist; False if group/other can read it."""
    try:
        mode = path.stat().st_mode
    except FileNotFoundError:
        return None
    return not (mode & (stat.S_IRGRP | stat.S_IROTH | stat.S_IWGRP | stat.S_IWOTH))
