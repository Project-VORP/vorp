"""
Pull a user's send history out of the VORP API into a Parquet on disk.

Used as the input to train_intent.py + train_embeddings.py. Each row is
one historical send; the trainer joins these with friend embeddings and
file embeddings to build training examples.

The API endpoint is `/api/transfers`, JWT-authed. Pass the JWT via env
(VORP_JWT) so it doesn't end up in shell history.

    export VORP_JWT="eyJhbGciOiJIUzI1NiIs..."
    python tools/models/training/fetch_history.py --out ../data/history.parquet
"""

from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

import pandas as pd
import requests


API_BASE_DEFAULT = "https://projectvorp.com/api"


def fetch(api_base: str, jwt: str) -> list[dict]:
    """GET /api/transfers and return the raw list. Returns sender-side
    sends only — receiver-side rows are filtered out (those are noise for
    intent prediction)."""
    r = requests.get(
        f"{api_base}/transfers",
        headers={"Authorization": f"Bearer {jwt}"},
        timeout=30,
    )
    r.raise_for_status()
    payload = r.json()
    transfers = payload.get("transfers", [])
    return [t for t in transfers if t.get("direction") == "sent"]


def to_parquet(rows: list[dict], out_path: Path) -> None:
    if not rows:
        print("No 'sent' rows in history. Nothing to train on yet.", file=sys.stderr)
        sys.exit(1)
    df = pd.DataFrame(rows)
    # Light cleaning: drop columns we don't need, ensure types.
    keep = ["transferId", "createdAt", "fileName", "fileSize", "receiverId"]
    df = df[[c for c in keep if c in df.columns]].copy()
    df["createdAt"] = pd.to_datetime(df["createdAt"], errors="coerce")
    df["fileSize"] = pd.to_numeric(df["fileSize"], errors="coerce").fillna(0).astype("int64")
    df = df.dropna(subset=["createdAt", "receiverId"]).reset_index(drop=True)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    df.to_parquet(out_path, index=False)
    print(f"Wrote {len(df):,} rows → {out_path}")
    print(df.head())
    print("\ntop 10 recipients by send count:")
    print(df["receiverId"].value_counts().head(10))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--api", default=API_BASE_DEFAULT, help="API base URL")
    ap.add_argument("--out", required=True, type=Path, help="output .parquet path")
    args = ap.parse_args()

    jwt = os.environ.get("VORP_JWT")
    if not jwt:
        print("Set VORP_JWT env var (paste the desktop app's JWT from localStorage).",
              file=sys.stderr)
        sys.exit(2)

    rows = fetch(args.api, jwt)
    to_parquet(rows, args.out)


if __name__ == "__main__":
    main()
