"""
Intent predictor — who will the user send this file to, and when?

Architecture: small MLP head over concatenated features:

    [ file_emb (384) | recipient_emb (64) | hand_features (7) ]  →  MLP  →  score

For K candidate recipients, run the head K times and softmax. Top-1 is the
predicted recipient; the probability gates whether to actually prestage.

Designed so you can swap any of the three feature blocks independently:
  - replace file_emb with a different encoder (CLIP, code embeddings) without
    touching the rest
  - upgrade recipient_emb to a richer graph embedding
  - retire or extend the hand features as data accumulates

The current in-app classifier uses ONLY the 7 hand features (no embeddings).
This module is the upgrade target — once trained + exported to ONNX, the
desktop app loads it via the `ort` crate (Rust) and replaces predictor.ts's
hand-rolled scorer.
"""

from __future__ import annotations

from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F


# ─── Dimensions — must match the embedding modules ──────────────────────

FILE_EMB_DIM      = 384       # Sentence-Transformers MiniLM default
RECIPIENT_EMB_DIM = 64        # matrix-factorized friend embeddings
HAND_FEATURE_DIM  = 7         # same 7 features the shipping logistic regression uses

# Hidden layer width. Kept small intentionally — the input is already a
# semantically dense vector, so a fat MLP just overfits on per-user data
# (typical user: hundreds of sends, not millions). Two layers + dropout.
HIDDEN_DIM        = 128


@dataclass
class IntentInput:
    """One scoring example: (this file, this candidate recipient)."""
    file_emb: torch.Tensor           # shape [FILE_EMB_DIM]
    recipient_emb: torch.Tensor      # shape [RECIPIENT_EMB_DIM]
    hand_features: torch.Tensor      # shape [HAND_FEATURE_DIM]


class IntentPredictor(nn.Module):
    """Score one (file, recipient) pair. Higher = more likely to send."""

    def __init__(
        self,
        file_emb_dim: int = FILE_EMB_DIM,
        recipient_emb_dim: int = RECIPIENT_EMB_DIM,
        hand_dim: int = HAND_FEATURE_DIM,
        hidden_dim: int = HIDDEN_DIM,
        dropout: float = 0.2,
    ):
        super().__init__()
        in_dim = file_emb_dim + recipient_emb_dim + hand_dim
        self.net = nn.Sequential(
            nn.Linear(in_dim, hidden_dim),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim, hidden_dim // 2),
            nn.ReLU(inplace=True),
            nn.Dropout(dropout),
            nn.Linear(hidden_dim // 2, 1),
        )

    def forward(
        self,
        file_emb: torch.Tensor,       # [B, FILE_EMB_DIM]
        recipient_emb: torch.Tensor,  # [B, RECIPIENT_EMB_DIM]
        hand_features: torch.Tensor,  # [B, HAND_FEATURE_DIM]
    ) -> torch.Tensor:
        """Returns shape [B] — raw logits. Apply sigmoid for probability."""
        x = torch.cat([file_emb, recipient_emb, hand_features], dim=-1)
        return self.net(x).squeeze(-1)

    # Convenience for ranking K recipients in one forward pass.
    def rank_recipients(
        self,
        file_emb: torch.Tensor,            # [FILE_EMB_DIM]
        recipient_embs: torch.Tensor,      # [K, RECIPIENT_EMB_DIM]
        hand_features: torch.Tensor,       # [K, HAND_FEATURE_DIM]
    ) -> torch.Tensor:
        """Returns [K] probabilities."""
        K = recipient_embs.shape[0]
        file_emb_repeated = file_emb.unsqueeze(0).expand(K, -1)
        logits = self.forward(file_emb_repeated, recipient_embs, hand_features)
        return torch.sigmoid(logits)


def loss_fn(predictions: torch.Tensor, labels: torch.Tensor) -> torch.Tensor:
    """Binary cross-entropy with logits. labels: 0/1, predictions: raw logits."""
    return F.binary_cross_entropy_with_logits(predictions, labels.float())


# ─── ONNX export helper (kept here so training scripts can call it) ─────

def export_to_onnx(model: IntentPredictor, out_path: str) -> None:
    """Export with the same dim contracts the docs promise. The exported
    graph takes three named inputs and produces one named output, matching
    what the Rust tract-onnx runtime in the desktop app looks up by name.

    Exported with a STATIC batch of 1 (no dynamic_axes). The desktop runtime
    scores exactly one (file, recipient) pair per call, so batch is always 1,
    and a fully static graph is what tract can shape-analyse: a symbolic batch
    dim leaves the input Concat's shape undetermined and tract's optimizer
    rejects it ("Failed analyse for node node_cat InferenceConcat"). For
    batched evaluation in Python, run the torch model directly — only this
    deployment artifact needs to load in tract."""
    model.eval()
    dummy_file = torch.zeros(1, FILE_EMB_DIM)
    dummy_recipient = torch.zeros(1, RECIPIENT_EMB_DIM)
    dummy_hand = torch.zeros(1, HAND_FEATURE_DIM)
    torch.onnx.export(
        model,
        (dummy_file, dummy_recipient, dummy_hand),
        out_path,
        input_names=["file_emb", "recipient_emb", "hand_features"],
        output_names=["logit"],
        opset_version=17,
    )


# ─── Smoke test ─────────────────────────────────────────────────────────

if __name__ == "__main__":
    model = IntentPredictor()
    file_emb = torch.randn(FILE_EMB_DIM)
    recipient_embs = torch.randn(5, RECIPIENT_EMB_DIM)
    hand_features = torch.randn(5, HAND_FEATURE_DIM)
    scores = model.rank_recipients(file_emb, recipient_embs, hand_features)
    print(f"random-init scores for 5 friends: {scores.detach().tolist()}")
    print(f"top friend index: {torch.argmax(scores).item()}")
    print(f"model parameter count: {sum(p.numel() for p in model.parameters()):,}")
