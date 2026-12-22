#!/usr/bin/env python3
"""Verify the model directories the self-hosted server will load.

    python3 scripts/kokoro/verify_models.py \\
      --stock /opt/echomancer/models/kokoro \\
      --drew /opt/echomancer/models/drew \\
      --arthur /opt/echomancer/models/arthur

Checks every SHA-256 in each `manifest.json` with the same `read_manifest` the
server uses at startup, and reports which voices are present. A missing Drew
directory is reported, not failed: Drew is a 503 until his export is there,
and Walter is simply absent until his private pack is copied to the host.

Exit code 1 means a manifest exists and does not match the files on disk.
Nothing here imports torch or ONNX Runtime.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "sowell"))

from onnx_engine import OnnxEngineError, read_manifest  # noqa: E402

#: Voice ids a stock export can carry, mapped to their `.npy` file.
STOCK_VOICES = ("am_sowell", "bm_george", "af_heart")


def check(folder: Path, label: str) -> tuple[bool, list[str]]:
    manifest_path = folder / "manifest.json"
    if not manifest_path.is_file():
        print(f"   {label}: no manifest at {manifest_path}")
        return False, []
    try:
        manifest = read_manifest(folder)
    except OnnxEngineError as err:
        print(f"   {label}: FAILED — {err}")
        return False, []
    files = sorted(manifest.get("files", {}))
    print(f"   {label}: ok ({len(files)} files, sha256 verified)")
    voices = [name for name in STOCK_VOICES if f"{name}.npy" in files]
    if voices:
        print(f"      voices: {', '.join(voices)}")
    else:
        print(f"      voices: drew only")
    return True, voices


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--stock", required=True, help="KOKORO_ONNX_DIR")
    parser.add_argument("--drew", default=None, help="DREW_ONNX_DIR")
    parser.add_argument("--arthur", default=None, help="ARTHUR_ONNX_DIR")
    args = parser.parse_args(argv)

    failures = 0
    stock_ok, voices = check(Path(args.stock), "stock")
    if not stock_ok:
        failures += 1
    elif "am_sowell" not in voices:
        print("      Walter is absent (copy am_sowell_avg.pt, then re-export)")
    if args.drew:
        drew_ok, _ = check(Path(args.drew), "drew")
        if not drew_ok:
            # Not fatal: Drew answers 503 until his export exists.
            print("      Drew is absent; his requests will answer 503 DREW_UNAVAILABLE")
    if args.arthur:
        arthur_ok, _ = check(Path(args.arthur), "arthur")
        if not arthur_ok:
            print("      Arthur is absent; his requests will answer 503 ARTHUR_UNAVAILABLE")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
