# VORP ML models

Python workspace for VORP's predictive layer. **Training happens in Python; inference runs in the desktop app via ONNX runtime** (no Python at runtime — that would bloat the install and conflict with the "small footprint" goal).

The principle from the architecture notes still holds: *the fastest byte is the byte you never send*. Every model in this folder exists to help VORP decide what NOT to transfer, what to pre-transfer, or what to discard.

## Layout

```
tools/models/
├── README.md                  # this file
├── requirements.txt           # pinned deps for training (torch, sklearn, etc.)
├── intent_predictor.py        # who-gets-this-file model (replaces the in-app heuristic)
├── file_embeddings.py         # filename / path / content → vector
├── recipient_embeddings.py    # friend graph → vector (collaborative filtering)
├── timing_predictor.py        # WHEN a candidate file is likely to be sent
├── cancellation_predictor.py  # given UI signals, P(user cancels send)
├── training/
│   ├── fetch_history.py       # pulls /api/transfers data for a user into a Parquet
│   ├── train_intent.py        # trains intent_predictor + exports ONNX
│   ├── train_embeddings.py    # trains the embedding heads
│   └── eval.py                # held-out accuracy + recall@K
├── export/
│   └── to_onnx.py             # generic torch.export → ONNX converter
└── inference_example/
    ├── rust_ort_demo.rs       # how to load + run a model from Rust (`ort` crate)
    └── js_onnx_demo.ts        # same, in JS (`onnxruntime-web`)
```

## Model layers (matches the architecture)

### 1. Intent prediction (`intent_predictor.py`)
**Question:** given a candidate file F and the user's friend list, which friend(s) are likely to receive it, and when?

**Input features:**
- File embedding (from `file_embeddings.py`)
- Recipient embeddings (one per candidate friend)
- Send-history stats per friend (frequency, recency, extension affinity)
- Time of day, day of week
- Current presence state (recipient online?)

**Output:** softmax over friends, plus calibrated probabilities and an expected-send-time-delta.

**Current shipping version:** logistic regression on 7 hand-engineered features (see `tools/predictor.py`). This module upgrades it.

### 2. File embeddings (`file_embeddings.py`)
**Question:** what IS this file, semantically?

Approach:
- Filename + path → small text embedding (Sentence Transformers MiniLM, ~80 MB)
- For images: CLIP image embedding (MobileCLIP, ~150 MB)
- For documents: first 4KB → text embedding
- For code: extension-aware tokenization

Output: 384-dim vector cached per file (`<config>/vorp/embeddings/`). Cheap to recompute on edit.

### 3. Recipient embeddings (`recipient_embeddings.py`)
**Question:** what do my friends DO with me?

Graph embedding (similar to Pinterest's PinSage or simpler matrix factorization) over the
send-history graph. Each friend gets a 64-dim vector that captures *their* interaction patterns
with you across files, timing, file types.

### 4. Timing prediction (`timing_predictor.py`)
**Question:** if this file is sent at all, *when*?

Time-since-detection regression. Lets the predictor decide whether to prestage NOW (high
probability + imminent) or just record interest (low probability or distant).

### 5. Cancellation prediction (`cancellation_predictor.py`)
**Question:** given the user's UI signals (hover cancel, alt-tab away, file dialog reopen),
P(cancel)?

Online binary classifier. Used to abort in-flight prestage when cancellation becomes likely
(saves bandwidth on speculative work).

## How training → deployment works

```
┌──────────────────────┐    ┌──────────────────────┐    ┌──────────────────────┐
│ fetch_history.py     │ →  │ train_*.py           │ →  │ export/to_onnx.py    │
│ (pulls /api/transfers│    │ (PyTorch/sklearn)    │    │ (saves .onnx file)   │
│  → parquet)          │    │                      │    │                      │
└──────────────────────┘    └──────────────────────┘    └──────────┬───────────┘
                                                                    │
                                                                    ↓
                                              ┌──────────────────────────────────────┐
                                              │ apps/desktop/src-tauri/models/*.onnx │
                                              │ bundled into the installer           │
                                              └──────────────────┬───────────────────┘
                                                                  │
                                                                  ↓
                                              ┌──────────────────────────────────────┐
                                              │ Rust `ort` crate OR JS               │
                                              │ `onnxruntime-web` loads + infers     │
                                              │ Replaces predictor.ts heuristic      │
                                              └──────────────────────────────────────┘
```

Per-user retraining can happen client-side too via online learning (gradient updates on each
new send), but the FIRST trained baseline ships from this directory.

## Getting started

```bash
cd tools/models
python -m venv .venv
.venv\Scripts\activate          # Windows
# or: source .venv/bin/activate  # macOS/Linux
pip install -r requirements.txt

# train the baseline intent predictor on a sample dataset:
python training/train_intent.py --data ../sample-history.parquet --epochs 50

# export to ONNX:
python export/to_onnx.py intent_predictor.pt intent_predictor.onnx

# verify inference matches Python:
python inference_example/sanity_check.py intent_predictor.onnx
```

## What's already in tree

- `tools/predictor.py` — the Python reference for the **currently-shipping** logistic-regression
  classifier (matches `apps/desktop/src/predictor.ts` exactly). Useful for sanity-checking the
  TS math; not the production model. New work in this folder *replaces* it.

## What to NOT build here

- Anything that runs at request-time on the server. The server stays small. ML is on-device.
- LLMs (full transformers >100M params). They're overkill for ranking + intent and conflict
  with the install-size goal. Sentence Transformers MiniLM and similar small encoder models are
  the right tool.
- "Universal" semantic file understanding (Premiere/PSD/Blender format parsers). Per-format,
  one at a time, only when a customer pays for it.
