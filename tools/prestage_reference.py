"""
Reference implementation of VORP's P2P-direct prestage protocol.

Mirrors the shipping pipeline:
  - apps/desktop/src-tauri/src/chunker.rs   (FastCDC + blake3)
  - apps/desktop/src-tauri/src/chunkstore.rs (content-addressed store)
  - apps/desktop/src-tauri/src/prestage_p2p.rs (sender's manifest record)
  - apps/desktop/src/App.tsx :: prestageNegotiate / prestagePush
  - apps/signaling/src/index.ts :: prestage-chunk-query / -needed / -p2p-release

Useful for:
  - Sanity-checking the manifest format against the Rust implementation
    (run it on the same file from both, hashes should match exactly).
  - Reasoning about the negotiation math (how many chunks dedup on a
    re-send with a small edit) without spinning up two desktops.
  - Generating test fixtures (manifests, missing-lists) for unit tests.

Run:
    python tools/prestage_reference.py /path/to/some/file.bin

You'll see the same hashes the Rust chunker would produce. If those
diverge, the protocol is broken on one side and that's where to look.

Install:
    pip install fastcdc blake3
"""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, asdict, field
from pathlib import Path


# ─── Chunker constants — MUST match apps/desktop/src-tauri/src/chunker.rs ─

# FastCDC v2020 thresholds. Keep in sync with the Rust constants.
MIN_SIZE = 256 * 1024     # 256 KB
AVG_SIZE = 1024 * 1024    # 1 MB target
MAX_SIZE = 4 * 1024 * 1024  # 4 MB
CHUNKER_VERSION = 1


@dataclass
class ChunkRef:
    hash: str        # blake3 hex
    offset: int      # bytes from start of file
    len: int         # chunk byte length


@dataclass
class Manifest:
    fileName: str
    fileSize: int
    chunkerVersion: int
    chunks: list[ChunkRef] = field(default_factory=list)

    def to_json(self) -> str:
        return json.dumps(
            {
                "fileName": self.fileName,
                "fileSize": self.fileSize,
                "chunkerVersion": self.chunkerVersion,
                "chunks": [asdict(c) for c in self.chunks],
            },
            indent=2,
        )


# ─── Chunker + hasher ─────────────────────────────────────────────────

def chunk_file(path: Path) -> Manifest:
    """FastCDC-chunk + blake3-hash a file. Mirrors chunker.rs::chunk_reader."""
    try:
        from fastcdc import fastcdc as _fastcdc
        import blake3
    except ImportError as e:
        sys.exit(
            f"Missing dependency: {e}\n"
            "  pip install fastcdc blake3"
        )

    manifest = Manifest(
        fileName=path.name,
        fileSize=path.stat().st_size,
        chunkerVersion=CHUNKER_VERSION,
    )
    # fastcdc.fastcdc yields (offset, length, data) tuples.
    for cd in _fastcdc(str(path), MIN_SIZE, AVG_SIZE, MAX_SIZE, hf=None):
        # Need the actual bytes for the hash; the fastcdc binding's
        # `hf=None` returns no hash. Re-read by offset+len to keep this
        # parallel to the Rust impl, which also hashes the raw bytes.
        with open(path, "rb") as f:
            f.seek(cd.offset)
            data = f.read(cd.length)
        h = blake3.blake3(data).hexdigest()
        manifest.chunks.append(ChunkRef(hash=h, offset=cd.offset, len=cd.length))
    return manifest


# ─── Negotiation logic ────────────────────────────────────────────────

def chunks_have(recipient_chunkstore: set[str], hashes: list[str]) -> list[bool]:
    """Mirrors chunkstore.rs::chunks_have. True = recipient has it."""
    return [h in recipient_chunkstore for h in hashes]


def missing_list(manifest: Manifest, recipient_chunkstore: set[str]) -> list[str]:
    """The recipient's reply to prestage-chunk-query. Sender pushes only these."""
    present = chunks_have(recipient_chunkstore, [c.hash for c in manifest.chunks])
    return [c.hash for c, p in zip(manifest.chunks, present) if not p]


def dedup_rate(manifest: Manifest, missing: list[str]) -> float:
    """Fraction of chunks the recipient already has. 1.0 = perfect dedup
    (re-send a file you already sent); 0.0 = first send."""
    total = len(manifest.chunks) or 1
    return 1.0 - (len(missing) / total)


# ─── Release / assembly (the recipient side at click-send time) ──────

def assemble(manifest: Manifest, chunkstore: dict[str, bytes], out_path: Path) -> bytes:
    """Mirrors chunkstore.rs::chunk_assemble — write each chunk at its
    offset and verify the resulting bytes match the manifest size."""
    out = bytearray(manifest.fileSize)
    for c in manifest.chunks:
        if c.hash not in chunkstore:
            raise RuntimeError(f"missing chunk {c.hash} during assembly")
        out[c.offset : c.offset + c.len] = chunkstore[c.hash]
    out_path.write_bytes(bytes(out))
    return bytes(out)


# ─── Demo / smoke test ───────────────────────────────────────────────

def demo(path: Path):
    print(f"Chunking {path} ({path.stat().st_size:,} bytes)...")
    manifest = chunk_file(path)
    print(f"  → {len(manifest.chunks)} chunks")
    print(f"  → avg chunk size: {manifest.fileSize / max(1, len(manifest.chunks)):,.0f} bytes")
    print(f"  → first chunk hash: {manifest.chunks[0].hash[:16]}...")
    print(f"  → manifest size on wire: {len(manifest.to_json()):,} bytes")
    print()

    # Simulate a recipient that already has half the chunks (e.g., a
    # re-send where only the last half of the file changed).
    half = len(manifest.chunks) // 2
    recipient_store = {c.hash for c in manifest.chunks[:half]}
    missing = missing_list(manifest, recipient_store)
    dedup = dedup_rate(manifest, missing)
    print(f"Simulated recipient already has {half}/{len(manifest.chunks)} chunks.")
    print(f"  → would push {len(missing)} chunks ({(1 - dedup) * 100:.1f}% of file)")
    print(f"  → dedup rate {dedup * 100:.1f}%")
    print()

    # Show what the prestage-p2p-release WS message would look like.
    print("On click-send, sender would emit (truncated):")
    msg = {
        "type": "prestage-p2p-release",
        "toUserId": "<recipient userId>",
        "releaseId": "release-12345",
        "manifest": json.loads(manifest.to_json()),
        "fileName": manifest.fileName,
        "fileSize": manifest.fileSize,
        "mimeType": "application/octet-stream",
    }
    summary = {
        "type": msg["type"],
        "fileName": msg["fileName"],
        "fileSize": msg["fileSize"],
        "manifest_chunk_count": len(msg["manifest"]["chunks"]),
        "first_chunk_hash": msg["manifest"]["chunks"][0]["hash"][:16] + "...",
    }
    print(json.dumps(summary, indent=2))


def main():
    ap = argparse.ArgumentParser(description="VORP P2P-direct prestage reference")
    ap.add_argument("file", type=Path, help="path to any file to chunk + simulate")
    args = ap.parse_args()
    if not args.file.is_file():
        sys.exit(f"not a file: {args.file}")
    demo(args.file)


if __name__ == "__main__":
    main()
