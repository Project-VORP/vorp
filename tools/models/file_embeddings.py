"""
File embeddings — turn a file into a 384-dim semantic vector.

This is the "what IS this thing" layer. Pure metadata (filename + path +
extension) goes in; a vector that captures the file's semantic identity
comes out. Two friends both editing "physics_pset_3.pdf" produce nearly-
identical vectors regardless of where the file lives on disk.

Strategy (cheap → expensive, fall back gracefully):
  1. Text part: filename + folder-name + extension → MiniLM text embedding
  2. Image (.jpg, .png, .heic, .gif): CLIP image embedding (slow, optional)
  3. Code (.py, .ts, .rs, .go, ...): first 4 KB as text via MiniLM (good enough
     for "this looks like a Python script about graphs")
  4. PDF / DOCX: first-page text extracted via PyPDF2 + MiniLM

For v0 we ship ONLY layer (1) — it's already useful and the model is small.
Layers 2-4 are placeholders; uncomment as you add the deps and the disk-size
budget allows.

OUTPUT CONTRACT: every embed call returns a 384-dim float32 vector. If the
underlying model dimensionality changes, this module must up/down-project to
preserve the contract — intent_predictor.py and the ONNX graph depend on it.
"""

from __future__ import annotations

from pathlib import Path

import numpy as np

# Sentence Transformers is heavy (~80 MB on disk). Lazy import so just
# importing this module from a downstream script doesn't pay the cost.
_text_model = None


EMB_DIM = 384  # must match IntentPredictor.FILE_EMB_DIM


def _load_text_model():
    """all-MiniLM-L6-v2 is 80 MB on disk, 384-dim output, fast on CPU."""
    global _text_model
    if _text_model is None:
        from sentence_transformers import SentenceTransformer
        _text_model = SentenceTransformer("sentence-transformers/all-MiniLM-L6-v2")
    return _text_model


def embed_text(text: str) -> np.ndarray:
    """384-dim float32. Use for filenames, code snippets, document first pages."""
    model = _load_text_model()
    vec = model.encode(text, convert_to_numpy=True, normalize_embeddings=True)
    return vec.astype(np.float32)


def embed_file_metadata(path: str | Path) -> np.ndarray:
    """The cheap path: filename + path + extension → 384-dim vector.

    Constructs a small text representation that captures the file's
    "human-readable identity" and embeds that. Examples:

        "filename: physics_assignment_3.pdf folder: school/physics ext: pdf"
        "filename: render_final_v2.mp4 folder: editing/clientA/proj9 ext: mp4"
        "filename: utils.py folder: src/python ext: py"

    The text framing matters more than you'd think — embedding the raw
    filename "utils.py" doesn't capture as much as "filename: utils.py
    folder: src/python ext: py".
    """
    p = Path(path)
    filename = p.name
    folder = "/".join(p.parts[-3:-1]) if len(p.parts) >= 2 else ""
    ext = p.suffix.lstrip(".").lower()
    text = f"filename: {filename} folder: {folder} ext: {ext}"
    return embed_text(text)


def embed_file_with_content(path: str | Path, max_bytes: int = 4096) -> np.ndarray:
    """Read first N bytes if the file looks textual; otherwise fall back
    to metadata-only. For code / Markdown / JSON this captures topic
    information; for binaries it returns the metadata embedding.

    Future: route .jpg/.png to a CLIP image encoder here.
    """
    p = Path(path)
    ext = p.suffix.lstrip(".").lower()
    textual = ext in {
        "py", "ts", "tsx", "js", "jsx", "rs", "go", "java", "c", "cpp", "h", "hpp",
        "md", "txt", "json", "yaml", "yml", "toml", "html", "css", "sh", "ps1",
    }
    if not textual:
        return embed_file_metadata(p)
    try:
        with open(p, "rb") as f:
            raw = f.read(max_bytes)
        # Best-effort decode; ignore errors so binary-ish files don't crash.
        body = raw.decode("utf-8", errors="ignore")
        meta = embed_file_metadata(p)
        content = embed_text(body[:2000])  # cap text length for speed
        # Average the two — keeps the dim, weights metadata + content equally.
        # Could be a learned combiner later.
        return ((meta + content) / 2).astype(np.float32)
    except OSError:
        return embed_file_metadata(p)


# ─── Hashed embedding ("hashed-v1") — the deployable path ───────────────
#
# MiniLM embeddings can't run inside the desktop app (no text encoder on
# device), so models meant for on-device inference train on THIS embedding
# instead: feature hashing over the same "filename: X folder: Y ext: Z"
# framing. The TypeScript twin lives in apps/desktop/src/predictor.ts
# (hashedFileEmb) and MUST stay byte-for-byte compatible — both sides are
# pinned by the parity test in apps/desktop/src/predictor.test.ts. If you
# change the algorithm, bump the sidecar `fileEmb.kind` and change both.

HASHED_EMB_DIM = 384
HASHED_EMB_KIND = "hashed-v1"


def _frame_file_text(file_path: str) -> str:
    """Mirror of predictor.ts frameFileText — deliberately NOT pathlib, so
    both languages split identically."""
    parts = [p for p in file_path.replace("\\", "/").split("/") if p]
    filename = parts[-1] if parts else ""
    folder = "/".join(parts[-3:-1])
    dot = filename.rfind(".")
    ext = filename[dot + 1:].lower() if 0 < dot < len(filename) - 1 else ""
    return f"filename: {filename} folder: {folder} ext: {ext}".lower()


def _utf16_units(s: str) -> list[int]:
    """The string as UTF-16 code units — the unit JS strings are made of.
    Astral chars (emoji) become surrogate PAIRS, exactly as charCodeAt
    sees them, so trigram windows line up with the TS implementation."""
    b = s.encode("utf-16-le")
    return [b[i] | (b[i + 1] << 8) for i in range(0, len(b), 2)]


def _fnv1a32(units: list[int]) -> int:
    """FNV-1a over UTF-16 code units (matches JS charCodeAt iteration)."""
    h = 0x811C9DC5
    for u in units:
        h ^= u
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def hashed_file_embedding(file_path: str) -> np.ndarray:
    """384-dim L2-normalized float32 vector. Deterministic, no ML deps."""
    text = _frame_file_text(file_path)
    units = _utf16_units(text)
    v = np.zeros(HASHED_EMB_DIM, dtype=np.float64)

    def add(tok: list[int]) -> None:
        idx = _fnv1a32(tok) % HASHED_EMB_DIM
        sign = 1.0 if (_fnv1a32(tok + [0x01]) & 1) == 1 else -1.0
        v[idx] += sign

    import re
    for w in re.split(r"[^a-z0-9]+", text):
        if w:
            add(_utf16_units(w))
    for i in range(len(units) - 2):
        add(units[i:i + 3])
    norm = float(np.sqrt((v * v).sum()))
    if norm > 0:
        v /= norm
    return v.astype(np.float32)


# ─── Smoke test ─────────────────────────────────────────────────────────

if __name__ == "__main__":
    samples = [
        "C:/Users/Aditya/Downloads/physics_assignment_3.pdf",
        "C:/Users/Aditya/Downloads/UNIT 1 LEC NOTES.pdf",
        "C:/Users/Aditya/Documents/code/utils.py",
        "C:/Users/Aditya/Pictures/meme_2026_05_23.jpg",
    ]
    print("Embedding 4 example file paths (metadata only, no disk access)…")
    for s in samples:
        v = embed_file_metadata(s)
        print(f"  {Path(s).name:35s} → shape {v.shape}, first 5 dims {v[:5].round(3).tolist()}")
    # Quick pairwise similarity — the two PDFs should be more similar to each
    # other than to the .py or .jpg.
    embs = np.stack([embed_file_metadata(s) for s in samples])
    print("\npairwise cosine similarity:")
    print(embs @ embs.T)
