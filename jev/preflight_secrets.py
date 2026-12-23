"""Bulk preflight: what a row would send to the model that it should not, or that the model would misread.

Each check receives a Row: the state Bulk would send for one row (workbench.job_state: a text row under "text", the
picture named under "photo" by its asset reference), the validated questions and the row's picture references. The first
group looks at every text in the row for things that should not leave the machine: credentials, card, bank and
national id numbers. The second looks at the text the questions point at for things the model misreads: words mixing
look-alike alphabets, hidden direction controls, long runs of one character, and a single field so long that every
question pays for it. Notes name question ids and paths only, never a value from the state. They are advisory and
never ask for a confirm.
"""

from __future__ import annotations

import re
import unicodedata
from functools import cached_property
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from . import advisory

Finding = Tuple[Optional[str], str]

CREDENTIAL_NAMES = {
    "password",
    "passwd",
    "pwd",
    "pass",
    "passcode",
    "pin",
    "secret",
    "client_secret",
    "api_key",
    "apikey",
    "api_token",
    "access_token",
    "auth_token",
    "refresh_token",
    "token",
    "private_key",
    "session_id",
    "authorization",
    "cookie",
}
ASKED = ("noul", "choice", "score")  # the question types whose pointed-at text the model reads
RUN_MIN = 20
HUGE_FIELD_CHARS = 8_000
SHOWN_PATHS = 3
_LOOSE_NAME = re.compile(r"[\s-]+")
# Each kind of key as (what it always contains, its pattern): most texts hold none of these, and looking for plain text
# first is much faster than trying a pattern at every character.
_SECRETS = [
    (part, re.compile(pattern))
    for part, pattern in (
        ("-----BEGIN ", r"-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----"),
        ("sk-", r"\bsk-(?:live-|proj-|ant-)?[A-Za-z0-9_-]{20,}"),
        ("k_live_", r"\b(?:sk|pk|rk)_live_[A-Za-z0-9]{16,}"),
        *(("gh%s_" % kind, r"\bgh%s_[A-Za-z0-9]{30,}" % kind) for kind in "pousr"),
        ("github_pat_", r"\bgithub_pat_[A-Za-z0-9_]{40,}"),
        ("AKIA", r"\bAKIA[0-9A-Z]{16}\b"),
        ("xox", r"\bxox[abpors]-[A-Za-z0-9-]{10,}"),
        ("AIza", r"\bAIza[0-9A-Za-z_-]{35}\b"),
        ("eyJ", r"\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"),
        ("Bearer", r"\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*"),
    )
]
# These two start with the digit itself, and check what comes before it second, so that the search can skip to digits.
_CARD = re.compile(r"\d(?<!\d\d)(?:[ -]?\d){12,18}(?!\d)")
_LINK_LOGIN = re.compile(r"\b[a-z][a-z0-9+.-]*://[^\s/:@]+:[^\s/@]+@", re.I)
_IBAN = re.compile(r"\b([A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,4})?)\b")
_IBAN_LENGTHS = {
    "AD": 24,
    "AT": 20,
    "BE": 16,
    "CH": 21,
    "CY": 28,
    "CZ": 24,
    "DE": 22,
    "DK": 18,
    "EE": 20,
    "ES": 24,
    "FI": 18,
    "FR": 27,
    "GB": 22,
    "GR": 27,
    "HR": 21,
    "HU": 28,
    "IE": 22,
    "IS": 26,
    "IT": 27,
    "LI": 21,
    "LT": 20,
    "LU": 20,
    "LV": 21,
    "MC": 27,
    "MT": 31,
    "NL": 18,
    "NO": 15,
    "PL": 28,
    "PT": 25,
    "RO": 24,
    "SE": 24,
    "SI": 19,
    "SK": 24,
}
_SSN = re.compile(r"(\d(?<![\d-]\d)\d{2})-(\d{2})-(\d{4})(?![\d-])")
_RUN = re.compile(r"(.)\1{%d,}" % (RUN_MIN - 1), re.S)
_WORD = re.compile(r"[^\W\d_]{2,}")
_BIDI = re.compile("[\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]")


# ---------- reading ----------


def _blank(value: Any) -> bool:
    if value is None:
        return True
    if isinstance(value, str):
        return not value.strip()
    if isinstance(value, (list, dict)):
        return len(value) == 0
    return False


def _strings(value: Any, route: str = "") -> Iterator[Tuple[str, str]]:
    """(path, text) for every text value inside `value`, paths written as questions write them."""
    if isinstance(value, str):
        yield route, value
    elif isinstance(value, dict):
        for key, item in value.items():
            yield from _strings(item, "%s.%s" % (route, key) if route else str(key))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            yield from _strings(item, "%s[%d]" % (route, index))


def _lookup(value: Any, path: str) -> List[Tuple[str, Any]]:
    """Every (path as written, value) a backtick path names, by lint._resolve's rules (a field name may hold dots)."""

    def walk(value: Any, rest: str) -> List[Any]:
        if rest == "":
            return [value]
        found: List[Any] = []
        if isinstance(value, dict):
            for key in value:
                if isinstance(key, str) and rest.startswith(key):
                    tail = rest[len(key) :]
                    if tail == "" or tail[0] in ".[":
                        found += walk(value[key], tail[1:] if tail.startswith(".") else tail)
        elif isinstance(value, list):
            step = re.match(r"\[(\d+)\]|(\d+)(?=$|[.\[])", rest)
            if step:
                index = int(step.group(1) or step.group(2))
                tail = rest[step.end() :]
                if index < len(value):
                    found += walk(value[index], tail[1:] if tail.startswith(".") else tail)
        return found

    return [(path, item) for item in walk(value, path)]


class Row:
    """One row as the checks read it. paths: the backtick paths in each question (lint._paths), which are the same
    on every row."""

    def __init__(self, state: Any, questions: Dict[str, dict], paths: Dict[str, List[str]], refs: set):
        self.state, self.questions, self.paths, self.refs = state, questions, paths, refs

    @cached_property
    def texts(self) -> List[Tuple[str, str]]:
        """(path, text) for every text in the state, picture references left out."""
        return [(path, text) for path, text in _strings(self.state) if text not in self.refs]

    @cached_property
    def asked(self) -> List[Tuple[Optional[str], str, str]]:
        """(question id, path, text) for the text each asked question points at on this row. When no question points
        at any path, every question reads the whole state: then every text in it, with no question id."""
        out: List[Tuple[Optional[str], str, str]] = []
        read: Dict[str, List[Tuple[str, str]]] = {}  # (path, text) by backtick path: questions often share one
        pointed = False
        for qid, question in self.questions.items():
            for path in self.paths[qid]:
                if path in self.refs:
                    continue
                pointed = True
                if question["type"] not in ASKED:
                    continue
                if path not in read:
                    read[path] = [
                        (inner, text)
                        for route, value in _lookup(self.state, path)
                        for inner, text in _strings(value, route)
                        if text not in self.refs
                    ]
                out += [(qid, inner, text) for inner, text in read[path]]
        return out if pointed else [(None, path, text) for path, text in self.texts]


def _first_per_question(found: Iterator[Tuple[Optional[str], str]]) -> List[Tuple[Optional[str], str]]:
    """The first (question id, path) for each question id, in order."""
    out: Dict[Optional[str], str] = {}
    for qid, path in found:
        out.setdefault(qid, path)
    return list(out.items())


def _asked_with(row: Row, test: Callable[[str], bool]) -> List[Tuple[Optional[str], str]]:
    """The first path whose text passes the test, for each question that points at one. Questions often point at
    the same text, which is tested once."""
    passed = {text: test(text) for text in {text for _qid, _path, text in row.asked}}
    return _first_per_question((qid, path) for qid, path, text in row.asked if passed[text])


def _place(path: str) -> str:
    return "`%s`" % path if path else "The row's text"


def _paths_with(row: Row, test: Callable[[str], bool]) -> List[str]:
    return list(dict.fromkeys(path for path, text in row.texts if test(text)))


def _where(paths: List[str]) -> str:
    shown = [_place(path) for path in paths[:SHOWN_PATHS]]
    more = len(paths) - len(shown)
    return ", ".join(shown) + (" and %d more" % more if more else "")


def _verb(paths: List[str]) -> str:
    return "holds" if len(paths) == 1 else "hold"


# ---------- what should not leave the machine ----------


def credentials_in_row(row: Row) -> List[Finding]:
    paths = _paths_with(row, lambda text: any(part in text and pattern.search(text) for part, pattern in _SECRETS))
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s text shaped like an API key, access token or private key; the run would send it "
            "to the model. Remove it from the row." % (_where(paths), _verb(paths)),
        )
    ]


def _credential_name(name: str) -> bool:
    return _LOOSE_NAME.sub("_", re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name)).lower() in CREDENTIAL_NAMES


def credential_fields(row: Row) -> List[Finding]:
    found: List[str] = []

    def walk(value: Any, route: str) -> None:
        if isinstance(value, dict):
            for key, item in value.items():
                path = "%s.%s" % (route, key) if route else str(key)
                if (
                    isinstance(key, str)
                    and _credential_name(key)
                    and not _blank(item)
                    and not isinstance(item, (dict, list))
                ):
                    found.append(path)
                walk(item, path)
        elif isinstance(value, list):
            for index, item in enumerate(value):
                walk(item, "%s[%d]" % (route, index))

    walk(row.state, "")
    if not found:
        return []
    return [
        (
            None,
            "%s %s named like a password or token and %s not empty; leave credentials out of the request."
            % (_where(found), "is a field" if len(found) == 1 else "are fields", "is" if len(found) == 1 else "are"),
        )
    ]


def login_in_link(row: Row) -> List[Finding]:
    paths = _paths_with(row, lambda text: "://" in text and bool(_LINK_LOGIN.search(text)))
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s a link with a user name and password in it; the run would send both to the "
            "model." % (_where(paths), _verb(paths)),
        )
    ]


def _luhn(digits: str) -> bool:
    total = 0
    for index, ch in enumerate(reversed(digits)):
        value = int(ch)
        if index % 2:
            value = value * 2 - 9 if value > 4 else value * 2
        total += value
    return total % 10 == 0


def _card(text: str) -> bool:
    for match in _CARD.finditer(text):
        digits = re.sub(r"[ -]", "", match.group(0))
        if 13 <= len(digits) <= 19 and _luhn(digits):
            return True
    return False


def card_numbers(row: Row) -> List[Finding]:
    paths = _paths_with(row, _card)
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s a number that passes the payment-card checksum; mask card numbers before a run."
            % (_where(paths), _verb(paths)),
        )
    ]


def _iban_valid(text: str) -> bool:
    compact = text.replace(" ", "")
    if _IBAN_LENGTHS.get(compact[:2]) != len(compact):
        return False
    moved = compact[4:] + compact[:4]
    digits = "".join(str(int(ch, 36)) for ch in moved)
    return int(digits) % 97 == 1


def bank_account_numbers(row: Row) -> List[Finding]:
    paths = _paths_with(row, lambda text: any(_iban_valid(m.group(1)) for m in _IBAN.finditer(text)))
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s an IBAN with a valid check number; mask bank account numbers before a run."
            % (_where(paths), _verb(paths)),
        )
    ]


def _ssn(text: str) -> bool:
    for match in _SSN.finditer(text):
        area, group, serial = match.groups()
        if area not in ("000", "666") and not area.startswith("9") and group != "00" and serial != "0000":
            return True
    return False


def national_id_numbers(row: Row) -> List[Finding]:
    paths = _paths_with(row, _ssn)
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s a number shaped like a US Social Security number (123-45-6789); mask it before "
            "a run." % (_where(paths), _verb(paths)),
        )
    ]


# ---------- what the model misreads ----------


def _script(ch: str) -> Optional[str]:
    try:
        name = unicodedata.name(ch)
    except ValueError:
        return None
    for script in ("LATIN", "CYRILLIC", "GREEK"):
        if name.startswith(script):
            return script
    return None


def _mixed_word(text: str) -> bool:
    if text.isascii():
        return False  # Latin letters only
    for match in _WORD.finditer(text):
        scripts = {_script(ch) for ch in match.group(0)} - {None}
        if "LATIN" in scripts and len(scripts) > 1:
            return True
    return False


def mixed_script_words(row: Row) -> List[Finding]:
    return [
        (
            qid,
            "%s on this row has a word mixing Latin letters with look-alike Cyrillic or Greek ones; the model may "
            "read it as another word, and exact matches in code miss it." % _place(path),
        )
        for qid, path in _asked_with(row, _mixed_word)
    ]


def direction_controls(row: Row) -> List[Finding]:
    paths = _paths_with(row, lambda text: not text.isascii() and bool(_BIDI.search(text)))
    if not paths:
        return []
    return [
        (
            None,
            "%s on this row %s invisible text-direction controls, which can make text read differently from how "
            "it shows on screen." % (_where(paths), _verb(paths)),
        )
    ]


def repeated_character_runs(row: Row) -> List[Finding]:
    found = _asked_with(row, lambda text: any(not m.group(1).isspace() for m in _RUN.finditer(text)))
    return [
        (
            qid,
            "%s on this row repeats one character %d or more times in a row; the run pays for padding that tells "
            "the model nothing." % (_place(path), RUN_MIN),
        )
        for qid, path in found
    ]


def huge_pointed_field(row: Row) -> List[Finding]:
    lengths: Dict[Tuple[Optional[str], str], int] = {}
    for qid, path, text in row.asked:
        lengths[(qid, path)] = max(lengths.get((qid, path), 0), len(text))
    found = ((qid, path) for (qid, path), size in lengths.items() if size > HUGE_FIELD_CHARS)
    return [
        (
            qid,
            "%s on this row is over %s characters; the question pays to read all of it on every run. Point it at "
            "a shorter field or trim the text." % (_place(path), format(HUGE_FIELD_CHARS, ",")),
        )
        for qid, path in _first_per_question(found)
    ]


# Check IDs are stable in reports.
CHECKS = {
    "credentials_in_row": credentials_in_row,
    "credential_fields": credential_fields,
    "login_in_link": login_in_link,
    "card_numbers": card_numbers,
    "bank_account_numbers": bank_account_numbers,
    "national_id_numbers": national_id_numbers,
    "mixed_script_words": mixed_script_words,
    "direction_controls": direction_controls,
    "repeated_character_runs": repeated_character_runs,
    "huge_pointed_field": huge_pointed_field,
}


def findings(row: Row, number: int) -> List[dict]:
    """Return advisory notes with positions and paths only."""
    out = []
    for code, results in advisory.run_checks(CHECKS, row):
        if results is None:
            out.append(
                {
                    "row": number,
                    "question": None,
                    "code": "preflight-secrets/" + advisory.FAILED,
                    "message": advisory.failure_message(code),
                }
            )
            continue
        out.extend(
            {"row": number, "question": question, "code": "preflight-secrets/" + code, "message": message}
            for question, message in results
        )
    return out
