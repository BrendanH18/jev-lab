"""Scoring answers the page already has: thresholds, policies, costs and slices. None of these calls the model."""

from __future__ import annotations

from ... import answersets, calibrate, cost, holdout, policy, prune, recalibrate, review, rules, slices
from ..app import App
from ..fields import bound, signal


def score_calibration(_app: App, body: dict) -> dict:
    return calibrate.evaluate(body.get("rows"), signal(body), bound(body))


def score_recalibration(_app: App, body: dict) -> dict:
    return recalibrate.evaluate(body.get("rows"), signal(body))


def score_policy(_app: App, body: dict) -> dict:
    return policy.evaluate(body.get("rows"), body.get("gates"), signal(body), body.get("rules"))


def tune_policy(_app: App, body: dict) -> dict:
    return policy.tune(body.get("rows"), body.get("questions"), signal(body), bound(body), body.get("rules"))


def prune_policy(_app: App, body: dict) -> dict:
    return prune.prune(
        body.get("rows"),
        body.get("questions"),
        signal(body),
        bound(body),
        body.get("target", 0.95),
        body.get("rules"),
        body.get("request"),
    )


def score_holdout(_app: App, body: dict) -> dict:
    return holdout.evaluate(
        body.get("rows"),
        body.get("questions"),
        signal(body),
        bound(body),
        body.get("folds", holdout.FOLDS),
        body.get("costs"),
        body.get("rules"),
    )


def fit_answer_sets(_app: App, body: dict) -> dict:
    return answersets.evaluate(
        body.get("rows"), body.get("coverage", 0.9), body.get("folds", holdout.FOLDS), body.get("field")
    )


def score_cost(_app: App, body: dict) -> dict:
    return cost.evaluate(
        body.get("rows"),
        body.get("questions"),
        signal(body),
        body.get("costs"),
        body.get("gates"),
        body.get("tune") is not False,
        body.get("rules"),
    )


def score_rules(_app: App, body: dict) -> dict:
    return rules.report(body.get("rules"), body.get("rows"), body.get("questions"))


def review_labels(_app: App, body: dict) -> dict:
    return review.evaluate(body.get("rows"), body.get("question"), body.get("threshold", 0.5), signal(body))


def score_slices(_app: App, body: dict) -> dict:
    return slices.evaluate(body.get("rows"), body.get("field"))


ROUTES = {
    ("POST", "/api/workbench/calibrate"): score_calibration,
    ("POST", "/api/workbench/recalibrate"): score_recalibration,
    ("POST", "/api/workbench/policy"): score_policy,
    ("POST", "/api/workbench/policy/tune"): tune_policy,
    ("POST", "/api/workbench/policy/prune"): prune_policy,
    ("POST", "/api/workbench/holdout"): score_holdout,
    ("POST", "/api/workbench/answersets"): fit_answer_sets,
    ("POST", "/api/workbench/cost"): score_cost,
    ("POST", "/api/workbench/rules"): score_rules,
    ("POST", "/api/workbench/review"): review_labels,
    ("POST", "/api/workbench/slices"): score_slices,
}
