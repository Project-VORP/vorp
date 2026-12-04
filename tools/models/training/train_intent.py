"""
Train the intent predictor against a user's history Parquet.

    python tools/models/training/train_intent.py \
        --data data/history.parquet \
        --epochs 50 \
        --out  ../intent_predictor.onnx

What it does (mirrors the existing logistic regression's training shape so
results are comparable):

  1. Load history (one row per "sent" transfer).
  2. For each historical send → 1 positive example.
  3. Sample 3 friends-who-weren't-the-recipient per send → negative examples.
  4. Build feature triples (file_emb, recipient_emb, hand_features) per example.
  5. Train the IntentPredictor MLP. Adam, BCE-with-logits, early-stop on
     held-out loss.
  6. Save .pt checkpoint + export ONNX for the desktop runtime to load.

Where embeddings come from: this version uses ONLY the metadata embedding
for files (no disk reads, fast). Recipient embeddings are a random-init
look-up that learns end-to-end with the MLP — slow start but fine on
hundreds-of-sends scale. Upgrade path is in recipient_embeddings.py.
"""

from __future__ import annotations

import argparse
import math
import random
from pathlib import Path

import numpy as np
import pandas as pd
import torch
import torch.nn as nn
from torch.utils.data import Dataset, DataLoader

# Local imports — works when run with `python -m tools.models.training.train_intent`
# OR via the explicit path-mangle in __main__.
try:
    from tools.models.intent_predictor import (
        IntentPredictor, export_to_onnx,
        FILE_EMB_DIM, RECIPIENT_EMB_DIM, HAND_FEATURE_DIM,
    )
    from tools.models.file_embeddings import (
        embed_file_metadata, hashed_file_embedding, HASHED_EMB_KIND,
    )
except ImportError:
    import sys
    sys.path.append(str(Path(__file__).resolve().parents[2]))
    from models.intent_predictor import (
        IntentPredictor, export_to_onnx,
        FILE_EMB_DIM, RECIPIENT_EMB_DIM, HAND_FEATURE_DIM,
    )
    from models.file_embeddings import (
        embed_file_metadata, hashed_file_embedding, HASHED_EMB_KIND,
    )


# ─── Hand feature extraction ────────────────────────────────────────────
# Same 7 features as the shipping predictor.ts / predictor.py so we can
# compare the MLP-with-embeddings against the heuristic apples-to-apples.

THIRTY_DAYS_MS         = 30 * 24 * 60 * 60 * 1000
RECENCY_HALF_LIFE_HRS  = 168


def hand_features(
    recipient_id: str,
    candidate_size: int,
    candidate_ext: str,
    history: pd.DataFrame,
    now_ms: int,
) -> np.ndarray:
    """7-vector matching the shipping logistic regression."""
    cand = history[history["receiverId"] == recipient_id]
    sends_last_30d = int(((now_ms - cand["createdAt"].astype("int64") // 1_000_000) <= THIRTY_DAYS_MS).sum())
    sends_this_ext_to_recipient = int(
        (cand["fileName"].str.lower().str.endswith(f".{candidate_ext}") if candidate_ext else False).sum()
    ) if candidate_ext else 0
    total_to_recipient = len(cand)
    total_of_ext_global = int(
        (history["fileName"].str.lower().str.endswith(f".{candidate_ext}") if candidate_ext else False).sum()
    ) if candidate_ext else 0

    if len(cand):
        last_ts_ms = int(cand["createdAt"].max().value // 1_000_000)
        recency_hrs = (now_ms - last_ts_ms) / 3_600_000
        recency_decay = math.exp(-recency_hrs / RECENCY_HALF_LIFE_HRS)
        hours_seen = set((cand["createdAt"].dt.hour).tolist())
    else:
        recency_decay = 0.0
        hours_seen = set()
    hour_now = pd.Timestamp(now_ms, unit="ms").hour
    hour_match = 1.0 if hour_now in hours_seen else 0.0

    return np.array([
        math.log(1 + sends_last_30d),
        math.log(1 + sends_this_ext_to_recipient),
        hour_match,
        recency_decay,
        math.log(1 + total_to_recipient),
        math.log(1 + candidate_size) / 32,
        math.log(1 + total_of_ext_global),
    ], dtype=np.float32)


# ─── Recipient embedding lookup (learned alongside the head) ────────────

class RecipientLookup(nn.Module):
    """Pure embedding table. friend_id (string) → RECIPIENT_EMB_DIM vector,
    learned end-to-end. Far simpler than a graph encoder; works fine on
    per-user data."""

    def __init__(self, friend_ids: list[str]):
        super().__init__()
        self.id_to_idx = {fid: i for i, fid in enumerate(friend_ids)}
        self.embeddings = nn.Embedding(len(friend_ids), RECIPIENT_EMB_DIM)
        nn.init.normal_(self.embeddings.weight, std=0.1)

    def forward(self, friend_ids: list[str]) -> torch.Tensor:
        idx = torch.tensor([self.id_to_idx[f] for f in friend_ids], dtype=torch.long)
        return self.embeddings(idx)


# ─── Dataset ────────────────────────────────────────────────────────────

class IntentDataset(Dataset):
    def __init__(
        self,
        history: pd.DataFrame,
        friend_ids: list[str],
        neg_per_pos: int = 3,
        seed: int = 42,
        embed_fn=hashed_file_embedding,
    ):
        rng = random.Random(seed)
        self.examples: list[tuple[np.ndarray, str, np.ndarray, int]] = []

        for _, send in history.iterrows():
            cand_name = send["fileName"]
            cand_size = int(send["fileSize"])
            cand_ext = cand_name.rsplit(".", 1)[-1].lower() if "." in cand_name else ""
            cand_path = f"unknown/{cand_name}"  # path not in history yet; placeholder
            file_emb = embed_fn(cand_path)
            now_ms = int(send["createdAt"].value // 1_000_000)

            # Positive
            hands_pos = hand_features(send["receiverId"], cand_size, cand_ext, history, now_ms)
            self.examples.append((file_emb, send["receiverId"], hands_pos, 1))

            # Negatives — friends who weren't the actual recipient
            others = [f for f in friend_ids if f != send["receiverId"]]
            rng.shuffle(others)
            for neg in others[:neg_per_pos]:
                hands_neg = hand_features(neg, cand_size, cand_ext, history, now_ms)
                self.examples.append((file_emb, neg, hands_neg, 0))

    def __len__(self) -> int:
        return len(self.examples)

    def __getitem__(self, i):
        return self.examples[i]


# ─── Training loop ──────────────────────────────────────────────────────

def train(
    data_path: Path,
    out_onnx: Path,
    epochs: int = 50,
    batch_size: int = 64,
    lr: float = 1e-3,
    emb: str = "hashed",
):
    df = pd.read_parquet(data_path)
    print(f"Loaded {len(df):,} historical sends from {data_path}")
    friend_ids = sorted(df["receiverId"].unique().tolist())
    print(f"{len(friend_ids)} unique recipients in history")
    if len(df) < 10:
        raise RuntimeError("Not enough history to train (need ≥10 sends).")
    if len(friend_ids) < 2:
        raise RuntimeError("Need at least 2 distinct recipients to train.")

    # "hashed" is the deployable path: the desktop app computes the same
    # embedding on-device (predictor.ts hashedFileEmb), so the exported
    # model actually runs at inference time. "minilm" is offline-only —
    # useful as a quality ceiling to compare against, but the app can't
    # reproduce it (no on-device text encoder), so nothing trained with
    # it should ship.
    embed_fn = hashed_file_embedding if emb == "hashed" else embed_file_metadata
    dataset = IntentDataset(df, friend_ids, embed_fn=embed_fn)
    n = len(dataset)
    n_train = int(n * 0.9)
    train_set, val_set = torch.utils.data.random_split(
        dataset, [n_train, n - n_train],
        generator=torch.Generator().manual_seed(42),
    )

    def collate(batch):
        fes, rids, hands, labels = zip(*batch)
        return (
            torch.from_numpy(np.stack(fes)),
            list(rids),
            torch.from_numpy(np.stack(hands)),
            torch.tensor(labels, dtype=torch.float32),
        )

    train_loader = DataLoader(train_set, batch_size=batch_size, shuffle=True, collate_fn=collate)
    val_loader   = DataLoader(val_set,   batch_size=batch_size, shuffle=False, collate_fn=collate)

    model = IntentPredictor()
    recipients = RecipientLookup(friend_ids)
    params = list(model.parameters()) + list(recipients.parameters())
    opt = torch.optim.Adam(params, lr=lr)
    loss_fn = nn.BCEWithLogitsLoss()

    best_val = float("inf")
    best_state = None
    for epoch in range(epochs):
        model.train()
        train_losses = []
        for fes, rids, hands, labels in train_loader:
            opt.zero_grad()
            r_embs = recipients(rids)
            logits = model(fes, r_embs, hands)
            loss = loss_fn(logits, labels)
            loss.backward()
            opt.step()
            train_losses.append(loss.item())

        model.eval()
        val_losses, correct = [], 0
        with torch.no_grad():
            for fes, rids, hands, labels in val_loader:
                r_embs = recipients(rids)
                logits = model(fes, r_embs, hands)
                loss = loss_fn(logits, labels)
                val_losses.append(loss.item())
                correct += ((torch.sigmoid(logits) > 0.5).float() == labels).sum().item()
        val_loss = float(np.mean(val_losses)) if val_losses else float("nan")
        acc = correct / len(val_set) if len(val_set) else 0
        print(f"epoch {epoch+1:3d}/{epochs}  train_loss={np.mean(train_losses):.4f}  val_loss={val_loss:.4f}  val_acc={acc:.3f}")

        if val_loss < best_val:
            best_val = val_loss
            best_state = {k: v.clone() for k, v in model.state_dict().items()}

    print(f"\nBest val loss: {best_val:.4f}")
    if best_state is not None:
        model.load_state_dict(best_state)

    out_onnx.parent.mkdir(parents=True, exist_ok=True)
    export_to_onnx(model, str(out_onnx))
    print(f"Exported ONNX → {out_onnx}")
    pt_path = out_onnx.with_suffix(".pt")
    torch.save({"model": model.state_dict(), "recipients": recipients.state_dict()}, pt_path)
    print(f"Saved checkpoint → {pt_path}")

    # Sidecar: the learned recipient-embedding table, exported for the
    # desktop runtime. The ONNX graph takes recipient_emb as an INPUT, so
    # without this table the app cannot score anyone — it used to live
    # only inside the .pt checkpoint. Schema is validated by
    # predictor.ts::parseOnnxSidecar; keep the two in sync.
    meta_path = out_onnx.with_name("intent_predictor.meta.json")
    import json
    with torch.no_grad():
        table = {
            fid: [round(float(x), 6) for x in recipients([fid]).squeeze(0).tolist()]
            for fid in friend_ids
        }
    meta = {
        "schemaVersion": 1,
        "fileEmb": {"kind": HASHED_EMB_KIND if emb == "hashed" else "minilm", "dim": FILE_EMB_DIM},
        "recipientEmbDim": RECIPIENT_EMB_DIM,
        "recipients": table,
        "trainedAt": pd.Timestamp.utcnow().isoformat(),
        "positives": int(len(df)),
    }
    meta_path.write_text(json.dumps(meta), encoding="utf-8")
    print(f"Exported sidecar → {meta_path} ({len(table)} recipient embeddings)")
    if emb != "hashed":
        print("WARNING: minilm embeddings can't be computed on-device; this "
              "model is for offline comparison only and the app will reject "
              "the sidecar (fileEmb.kind != hashed-v1).")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, type=Path, help="Parquet from fetch_history.py")
    ap.add_argument("--out",  required=True, type=Path, help="output .onnx path")
    ap.add_argument("--epochs", type=int, default=50)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--emb", choices=["hashed", "minilm"], default="hashed",
                    help="file-embedding source; only 'hashed' models can run on-device")
    args = ap.parse_args()
    train(args.data, args.out, args.epochs, args.batch_size, args.lr, args.emb)


if __name__ == "__main__":
    main()
