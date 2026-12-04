"""
Export a test intent_predictor.onnx for runtime verification.

This does NOT train a good model — it builds an IntentPredictor, runs a
handful of SGD steps on synthetic data so the weights aren't pure noise,
and exports to ONNX. The point is to produce a VALID ONNX graph with the
correct input/output contract (file_emb[384], recipient_emb[64],
hand_features[7] → logit) so the Rust tract-onnx runtime can be verified
end-to-end (load + infer) without needing real user history.

Writes to:
    %APPDATA%/vorp/models/intent_predictor.onnx   (Windows)
    ~/.config/vorp/models/intent_predictor.onnx   (Linux)
    ~/Library/Application Support/vorp/models/...  (macOS)

so the desktop runtime's onnx_predictor_load picks it up directly.

    python tools/models/export_test_model.py
"""

from __future__ import annotations

import os
import sys
from pathlib import Path

import torch

sys.path.append(str(Path(__file__).resolve().parent))
from intent_predictor import (
    IntentPredictor, export_to_onnx, loss_fn,
    FILE_EMB_DIM, RECIPIENT_EMB_DIM, HAND_FEATURE_DIM,
)


def config_models_dir() -> Path:
    """Mirror the Rust onnx_predictor::model_path() location."""
    if sys.platform == "win32":
        base = Path(os.environ.get("APPDATA", Path.home() / "AppData" / "Roaming"))
    elif sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    else:
        base = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    d = base / "vorp" / "models"
    d.mkdir(parents=True, exist_ok=True)
    return d


def main():
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--friends", default="",
                    help="comma-separated friend userIds to give random recipient "
                         "embeddings in the sidecar, so the in-app ONNX path can be "
                         "exercised against real friends without training")
    args = ap.parse_args()

    torch.manual_seed(0)
    model = IntentPredictor()

    # A few SGD steps on synthetic data: positive examples have a
    # distinctive hand-feature signature, negatives are random. Just
    # enough that the exported model produces non-degenerate scores.
    opt = torch.optim.Adam(model.parameters(), lr=1e-2)
    for _ in range(200):
        b = 32
        file_emb = torch.randn(b, FILE_EMB_DIM)
        rec_emb = torch.randn(b, RECIPIENT_EMB_DIM)
        hand = torch.randn(b, HAND_FEATURE_DIM)
        # Synthetic label: positive if the first hand feature is high.
        labels = (hand[:, 0] > 0.5).float()
        opt.zero_grad()
        logits = model(file_emb, rec_emb, hand)
        loss = loss_fn(logits, labels)
        loss.backward()
        opt.step()

    out = config_models_dir() / "intent_predictor.onnx"
    export_to_onnx(model, str(out))
    print(f"Exported test model → {out}")
    print(f"  size: {out.stat().st_size:,} bytes")

    # Sidecar so the app's onnx_predictor_meta → parseOnnxSidecar path is
    # exercisable. Real sidecars come from train_intent.py; this one holds
    # random vectors for whatever --friends ids were passed (empty table by
    # default, which the app treats as "no ONNX-scorable friends").
    import json
    sidecar = {
        "schemaVersion": 1,
        "fileEmb": {"kind": "hashed-v1", "dim": FILE_EMB_DIM},
        "recipientEmbDim": RECIPIENT_EMB_DIM,
        "recipients": {
            fid.strip(): [round(float(x), 6) for x in torch.randn(RECIPIENT_EMB_DIM).tolist()]
            for fid in args.friends.split(",") if fid.strip()
        },
    }
    meta_path = out.with_name("intent_predictor.meta.json")
    meta_path.write_text(json.dumps(sidecar), encoding="utf-8")
    print(f"Exported sidecar → {meta_path} ({len(sidecar['recipients'])} recipient embeddings)")

    # Sanity check via onnxruntime if available.
    try:
        import onnxruntime as ort
        import numpy as np
        sess = ort.InferenceSession(str(out))
        feed = {
            "file_emb": np.zeros((1, FILE_EMB_DIM), dtype=np.float32),
            "recipient_emb": np.zeros((1, RECIPIENT_EMB_DIM), dtype=np.float32),
            "hand_features": np.ones((1, HAND_FEATURE_DIM), dtype=np.float32),
        }
        logit = sess.run(["logit"], feed)[0]
        print(f"  onnxruntime sanity: logit={float(logit.flatten()[0]):.4f}")
    except ImportError:
        print("  (install onnxruntime for a Python-side sanity check)")


if __name__ == "__main__":
    main()
