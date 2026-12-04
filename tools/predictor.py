"""
Reference implementation of VORP's pre-stage predictor — Phase 2 classifier.

Mirrors apps/desktop/src/predictor.ts exactly. Useful for:
  - Sanity-checking the TypeScript math against a known-good reference.
  - Experimenting with feature changes / loss tweaks before porting.
  - Running on cached send-history dumps to evaluate prediction quality.

Run it:
    python tools/predictor.py
    # prints the learned weights and runs two demo predictions.

The classifier is logistic regression over 7 hand-engineered features
of (recipient, candidate file). Trained on the user's own send history
with negative samples drawn from non-recipient friends. ~50 weights
total. No scikit-learn etc., so you can read the math without
indirection; an optional sklearn cross-check is at the bottom.
"""

from __future__ import annotations

import math
import random
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Optional


# ─── Constants (must match predictor.ts) ────────────────────────────

THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000
RECENCY_HALF_LIFE_HOURS = 168  # one week

FEATURE_COUNT = 7
MIN_TRAINING_SENDS = 10
CLASSIFIER_THRESHOLD = 0.5  # sigmoid prob above which we pre-stage

# Training hyperparams.
LEARNING_RATE = 0.1
L2 = 0.01
EPOCHS = 100


# ─── Data shapes ────────────────────────────────────────────────────

@dataclass
class TransferHistoryItem:
    """One row from /api/transfers. Same field names as the TS interface."""
    transferId: str
    createdAt: str  # ISO 8601
    fileName: str
    fileSize: int
    direction: str  # "sent" or "received"
    receiverId: Optional[str] = None
    senderId: Optional[str] = None


@dataclass
class ClassifierModel:
    weights: list[float] = field(default_factory=lambda: [0.0] * FEATURE_COUNT)
    bias: float = 0.0
    trainedAt: int = 0
    positiveExamples: int = 0


@dataclass
class Suggestion:
    recipientId: str
    score: float


# ─── Feature engineering ────────────────────────────────────────────

def _ext_of(name: str) -> str:
    if "." not in name or name.endswith("."):
        return ""
    return name.rsplit(".", 1)[1].lower()


def _iso_to_ms(s: str) -> Optional[int]:
    try:
        dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000)
    except (ValueError, AttributeError):
        return None


def featurize(
    recipient_id: str,
    candidate_name: str,
    candidate_size: int,
    history: list[TransferHistoryItem],
    now_ms: int,
) -> list[float]:
    """The 7-feature vector for (recipient, candidate file).

    Index    Meaning
    -----    -------
      0      log(1 + sends to recipient in last 30 days)
      1      log(1 + sends of THIS extension to recipient, ever)
      2      1 if recipient historically active at this hour, else 0
      3      exp(-hours since last send to recipient / 168)  (1-week half-life)
      4      log(1 + total sends to recipient, ever)
      5      log(1 + candidate file size) / 32
      6      log(1 + total sends of this extension, across all recipients)
    """
    ext = _ext_of(candidate_name)
    hour_now = datetime.fromtimestamp(now_ms / 1000).hour

    sends_last_30d = 0
    sends_this_ext_to_recipient = 0
    total_to_recipient = 0
    total_of_ext_global = 0
    most_recent_ms = 0
    recipient_hours: set[int] = set()

    for t in history:
        if t.direction != "sent" or not t.receiverId:
            continue
        ts = _iso_to_ms(t.createdAt)
        if ts is None:
            continue
        file_ext = _ext_of(t.fileName or "")
        if ext and file_ext == ext:
            total_of_ext_global += 1
        if t.receiverId != recipient_id:
            continue
        total_to_recipient += 1
        if now_ms - ts <= THIRTY_DAYS_MS:
            sends_last_30d += 1
        if ext and file_ext == ext:
            sends_this_ext_to_recipient += 1
        if ts > most_recent_ms:
            most_recent_ms = ts
        recipient_hours.add(datetime.fromtimestamp(ts / 1000).hour)

    if most_recent_ms > 0:
        recency_hours = (now_ms - most_recent_ms) / 3_600_000
        recency_decay = math.exp(-recency_hours / RECENCY_HALF_LIFE_HOURS)
    else:
        recency_decay = 0.0

    return [
        math.log(1 + sends_last_30d),
        math.log(1 + sends_this_ext_to_recipient),
        1.0 if hour_now in recipient_hours else 0.0,
        recency_decay,
        math.log(1 + total_to_recipient),
        math.log(1 + candidate_size) / 32,
        math.log(1 + total_of_ext_global),
    ]


# ─── Logistic regression ────────────────────────────────────────────

def sigmoid(x: float) -> float:
    """Numerically stable sigmoid — naive 1/(1+exp(-x)) overflows."""
    if x >= 0:
        return 1.0 / (1.0 + math.exp(-x))
    e = math.exp(x)
    return e / (1.0 + e)


def train_classifier(
    history: list[TransferHistoryItem],
    friend_ids: list[str],
    now_ms: int,
    rng: Optional[random.Random] = None,
) -> Optional[ClassifierModel]:
    """Train per-user logistic regression. Returns None below MIN_TRAINING_SENDS."""
    if rng is None:
        rng = random.Random()
    sends = [t for t in history if t.direction == "sent" and t.receiverId]
    if len(sends) < MIN_TRAINING_SENDS:
        return None
    if len(friend_ids) < 2:
        return None

    # Build (features, label) examples. 1 positive + 3 negatives per send.
    examples: list[tuple[list[float], int]] = []
    for send in sends:
        cand_name = send.fileName or ""
        cand_size = send.fileSize or 0
        examples.append((
            featurize(send.receiverId, cand_name, cand_size, history, now_ms),
            1,
        ))
        neg_pool = [f for f in friend_ids if f != send.receiverId]
        rng.shuffle(neg_pool)
        for neg in neg_pool[:3]:
            examples.append((
                featurize(neg, cand_name, cand_size, history, now_ms),
                0,
            ))

    weights = [0.0] * FEATURE_COUNT
    bias = 0.0

    # Plain SGD. Convex problem, well-behaved at this scale.
    for _ in range(EPOCHS):
        for features, label in examples:
            z = bias + sum(w * f for w, f in zip(weights, features))
            pred = sigmoid(z)
            err = pred - label
            for i in range(FEATURE_COUNT):
                weights[i] -= LEARNING_RATE * (err * features[i] + L2 * weights[i])
            bias -= LEARNING_RATE * err

    return ClassifierModel(
        weights=weights,
        bias=bias,
        trainedAt=now_ms,
        positiveExamples=len(sends),
    )


def score_with_classifier(
    model: ClassifierModel,
    recipient_id: str,
    file_name: str,
    file_size: int,
    history: list[TransferHistoryItem],
    now_ms: int,
) -> float:
    features = featurize(recipient_id, file_name, file_size, history, now_ms)
    z = model.bias + sum(w * f for w, f in zip(model.weights, features))
    return sigmoid(z)


def top_suggestion(
    file_path: str,
    file_size: int,
    history: list[TransferHistoryItem],
    friend_ids: list[str],
    model: Optional[ClassifierModel],
    now_ms: int,
) -> Optional[Suggestion]:
    file_name = file_path.replace("\\", "/").rsplit("/", 1)[-1]
    if model is None or not friend_ids:
        return None  # heuristic fallback omitted here; see predictor.ts:rank
    best: Optional[Suggestion] = None
    for fid in friend_ids:
        s = score_with_classifier(model, fid, file_name, file_size, history, now_ms)
        if best is None or s > best.score:
            best = Suggestion(recipientId=fid, score=s)
    if best is None or best.score < CLASSIFIER_THRESHOLD:
        return None
    return best


# ─── Demo / sanity-check ────────────────────────────────────────────

def _demo_history(now_ms: int) -> tuple[list[TransferHistoryItem], list[str]]:
    """Fake history with two clear patterns the model should learn:
    user sends .dng files to alice and .pdf files to bob, never crossed."""
    friends = ["alice", "bob", "carol", "dave"]
    history: list[TransferHistoryItem] = []
    base = datetime.fromtimestamp(now_ms / 1000)
    for i in range(20):
        ts = (base - timedelta(days=i)).isoformat()
        history.append(TransferHistoryItem(
            transferId=f"a{i}", createdAt=ts,
            fileName=f"shot_{i}.dng", fileSize=12_000_000,
            direction="sent", receiverId="alice",
        ))
    for i in range(15):
        ts = (base - timedelta(days=i)).isoformat()
        history.append(TransferHistoryItem(
            transferId=f"b{i}", createdAt=ts,
            fileName=f"contract_{i}.pdf", fileSize=200_000,
            direction="sent", receiverId="bob",
        ))
    return history, friends


def _sklearn_crosscheck(history: list[TransferHistoryItem], friend_ids: list[str], now_ms: int) -> None:
    """Optional: fit the same examples with scikit-learn and print its
    weights side-by-side. Verifies the hand-rolled SGD converges to
    roughly the same solution."""
    try:
        from sklearn.linear_model import LogisticRegression  # type: ignore
        import numpy as np  # type: ignore
    except ImportError:
        print("(install scikit-learn + numpy for a side-by-side cross-check)")
        return

    rng = random.Random(42)
    sends = [t for t in history if t.direction == "sent" and t.receiverId]
    X, y = [], []
    for send in sends:
        cand_name, cand_size = send.fileName or "", send.fileSize or 0
        X.append(featurize(send.receiverId, cand_name, cand_size, history, now_ms))
        y.append(1)
        neg_pool = [f for f in friend_ids if f != send.receiverId]
        rng.shuffle(neg_pool)
        for neg in neg_pool[:3]:
            X.append(featurize(neg, cand_name, cand_size, history, now_ms))
            y.append(0)

    clf = LogisticRegression(C=1 / L2, max_iter=1000, solver="lbfgs")
    clf.fit(np.array(X), np.array(y))
    print()
    print("scikit-learn reference (same examples, same L2):")
    print(f"  bias    = {clf.intercept_[0]:+.3f}")
    print(f"  weights = {[round(w, 3) for w in clf.coef_[0]]}")


def main() -> None:
    now_ms = int(time.time() * 1000)
    history, friends = _demo_history(now_ms)

    model = train_classifier(history, friends, now_ms, rng=random.Random(42))
    assert model is not None, "demo history is above MIN_TRAINING_SENDS"

    feature_names = [
        "log(1 + sends_last_30d)",
        "log(1 + sends_this_ext_to_recipient)",
        "hour_match",
        "recency_decay",
        "log(1 + total_to_recipient)",
        "log(1 + file_size) / 32",
        "log(1 + total_of_ext_global)",
    ]
    print(f"trained on {model.positiveExamples} sends")
    print(f"bias  = {model.bias:+.3f}")
    print("weights:")
    for name, w in zip(feature_names, model.weights):
        print(f"  {w:+.3f}  {name}")

    print()
    s = top_suggestion("/dl/shot_new.dng", 12_000_000, history, friends, model, now_ms)
    print(f"new .dng     -> {s}   (expected: alice)")
    s = top_suggestion("/dl/contract_new.pdf", 200_000, history, friends, model, now_ms)
    print(f"new .pdf     -> {s}   (expected: bob)")
    s = top_suggestion("/dl/random.txt", 1_000, history, friends, model, now_ms)
    print(f"random .txt  -> {s}   (expected: None, no signal)")

    _sklearn_crosscheck(history, friends, now_ms)


if __name__ == "__main__":
    main()
