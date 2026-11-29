#!/usr/bin/env python3
"""Download the pinned Kokoro files the stock ONNX export reads, and verify them.

Uses `huggingface_hub.hf_hub_download` at the exact revision
`scripts/sowell/pack.py` pins (`hexgrad/Kokoro-82M@f3ff3571…`), so the export
that runs next reads these bytes from the same cache instead of fetching again.
Every file's SHA-256 is compared with `scripts/kokoro/models.json`; a mismatch
is deleted and fails the run, so a substituted or truncated checkpoint cannot
quietly become a narrator.

    HF_HOME=/opt/echomancer/models/.hf \\
      python3 scripts/kokoro/fetch_pinned.py --out /opt/echomancer/models/pinned

Re-running is a no-op for files that already match. `--force` re-downloads.
No torch, no Modal, and nothing here is imported by the app.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import shutil
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
MANIFEST = HERE / "models.json"


def sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def load_manifest() -> dict:
    data = json.loads(MANIFEST.read_text())
    if not isinstance(data, dict) or not data.get("files"):
        raise SystemExit(f"{MANIFEST} has no files")
    return data


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--out", required=True, help="flat copy of the verified files")
    parser.add_argument("--force", action="store_true", help="re-download every file")
    args = parser.parse_args(argv)

    try:
        from huggingface_hub import hf_hub_download
    except ImportError:
        print(
            "huggingface_hub is required: pip install -r "
            "scripts/kokoro/requirements-export.txt",
            file=sys.stderr,
        )
        return 2

    manifest = load_manifest()
    repo = str(manifest["repo"])
    revision = str(manifest["revision"])
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    failures = 0
    for entry in manifest["files"]:
        name = str(entry["name"])
        expect = str(entry["sha256"])
        flat = out_dir / name.replace("/", "_")
        if flat.is_file() and not args.force and sha256(flat) == expect:
            print(f"   ok       {name}")
            continue
        try:
            cached = Path(
                hf_hub_download(
                    repo_id=repo,
                    filename=name,
                    revision=revision,
                    force_download=args.force,
                )
            )
        except Exception as err:  # a network error is reported, not swallowed
            print(f"   FAILED   {name}: {err}", file=sys.stderr)
            failures += 1
            continue
        digest = sha256(cached)
        if digest != expect:
            flat.unlink(missing_ok=True)
            print(
                f"   FAILED   {name}: sha256 {digest} does not match the pinned {expect}",
                file=sys.stderr,
            )
            failures += 1
            continue
        shutil.copyfile(cached, flat)
        print(f"   ok       {name}")

    if failures:
        print(f"{failures} file(s) failed", file=sys.stderr)
        return 1
    print(f"all {len(manifest['files'])} files match {revision[:12]}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
