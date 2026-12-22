#!/usr/bin/env bash
# Fetch and verify the Kokoro models the self-hosted server reads.
#
#   bash scripts/kokoro/setup-models.sh            # stock Kokoro, George, Heart
#   bash scripts/kokoro/setup-models.sh --drew     # also export Drew
#   bash scripts/kokoro/setup-models.sh --arthur   # also export Arthur
#
# Writes, under $KOKORO_MODELS_DIR (default /opt/echomancer/models):
#
#   kokoro/  kokoro-v1_0.onnx  bm_george.npy  af_heart.npy  vocab.json
#            manifest.json                  (+ am_sowell.npy when the pack is here)
#   drew/    drew.onnx  drew.npy  manifest.json   (only with --drew)
#   arthur/  arthur.onnx  arthur.npy  manifest.json   (only with --arthur)
#
# Inputs:
#
#   PYTHON             interpreter with scripts/kokoro/requirements-export.txt
#                      (needs torch to run the exporter). Default `python3`.
#   WALTER_PACK        voices/sowell/am_sowell_avg.pt, the private file that is
#                      NOT in this repository. Copy it to the host to serve
#                      Walter. Without it Walter is simply absent.
#   DREW_KMODEL        Drew checkpoint, with --drew.
#   DREW_VOICE_PACK    Drew voice pack, with --drew.
#   ARTHUR_KMODEL      Arthur checkpoint, with --arthur.
#   ARTHUR_VOICE_PACK  Arthur voice pack, with --arthur.
#
# Every pinned download is checked against scripts/kokoro/models.json before
# the exporter reads it, and every export writes a manifest.json whose SHA-256s
# the server verifies again at load. This script never deploys and never talks
# to Modal.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
MODELS_DIR="${KOKORO_MODELS_DIR:-/opt/echomancer/models}"
WALTER_PACK="${WALTER_PACK:-$MODELS_DIR/.cache/am_sowell_avg.pt}"
WALTER_MANIFEST="${WALTER_MANIFEST:-$ROOT/voices/sowell/manifest.json}"
WITH_DREW=0
WITH_ARTHUR=0
for arg in "$@"; do
  case "$arg" in
    --drew) WITH_DREW=1 ;;
    --arthur) WITH_ARTHUR=1 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

PYTHON="${PYTHON:-python3}"
STOCK_DIR="$MODELS_DIR/kokoro"
DREW_DIR="$MODELS_DIR/drew"
ARTHUR_DIR="$MODELS_DIR/arthur"
CACHE_DIR="$MODELS_DIR/.cache"
mkdir -p "$STOCK_DIR" "$CACHE_DIR"
export HF_HOME="${HF_HOME:-$MODELS_DIR/.hf}"

echo "== verifying pinned Kokoro files"
"$PYTHON" "$ROOT/scripts/kokoro/fetch_pinned.py" --out "$CACHE_DIR"

echo
echo "== exporting the stock Kokoro graph to $STOCK_DIR"
if [[ -f "$WALTER_PACK" ]]; then
  echo "   Walter pack found at $WALTER_PACK"
  "$PYTHON" "$ROOT/scripts/sowell/onnx_export.py" local \
    --out "$STOCK_DIR" --pack "$WALTER_PACK" --manifest "$WALTER_MANIFEST" >/dev/null
else
  echo "   no Walter pack at $WALTER_PACK (Walter will be absent)"
  "$PYTHON" "$ROOT/scripts/sowell/onnx_export.py" local --out "$STOCK_DIR" >/dev/null
fi

if [[ "$WITH_DREW" == "1" ]]; then
  : "${DREW_KMODEL:?set DREW_KMODEL to the Drew checkpoint path}"
  : "${DREW_VOICE_PACK:?set DREW_VOICE_PACK to the Drew voice pack path}"
  echo
  echo "== exporting Drew to $DREW_DIR"
  # The exporter reads the same env names the container used.
  DREW_VOLUME_MOUNT="$(dirname "$(dirname "$DREW_KMODEL")")" \
  DREW_KMODEL_RELATIVE_PATH="/$(basename "$(dirname "$DREW_KMODEL")")/$(basename "$DREW_KMODEL")" \
  DREW_VOICE_RELATIVE_PATH="/$(basename "$(dirname "$DREW_VOICE_PACK")")/$(basename "$DREW_VOICE_PACK")" \
  DREW_ONNX_DIR="$DREW_DIR" \
    "$PYTHON" "$ROOT/scripts/sowell/onnx_export.py" drew --out "$DREW_DIR" >/dev/null
fi

if [[ "$WITH_ARTHUR" == "1" ]]; then
  : "${ARTHUR_KMODEL:?set ARTHUR_KMODEL to the Arthur checkpoint path}"
  : "${ARTHUR_VOICE_PACK:?set ARTHUR_VOICE_PACK to the Arthur voice pack path}"
  echo
  echo "== exporting Arthur to $ARTHUR_DIR"
  ARTHUR_VOLUME_MOUNT="$(dirname "$(dirname "$ARTHUR_KMODEL")")" \
  ARTHUR_KMODEL_RELATIVE_PATH="/$(basename "$(dirname "$ARTHUR_KMODEL")")/$(basename "$ARTHUR_KMODEL")" \
  ARTHUR_VOICE_RELATIVE_PATH="/$(basename "$(dirname "$ARTHUR_VOICE_PACK")")/$(basename "$ARTHUR_VOICE_PACK")" \
  ARTHUR_ONNX_DIR="$ARTHUR_DIR" \
    "$PYTHON" "$ROOT/scripts/sowell/onnx_export.py" arthur --out "$ARTHUR_DIR" >/dev/null
fi

echo
echo "== verifying every manifest the server will read"
"$PYTHON" "$ROOT/scripts/kokoro/verify_models.py" \
  --stock "$STOCK_DIR" --drew "$DREW_DIR" --arthur "$ARTHUR_DIR"

cat <<EOF

Done. The server reads:

  KOKORO_ONNX_DIR=$STOCK_DIR
  DREW_ONNX_DIR=$DREW_DIR
  ARTHUR_ONNX_DIR=$ARTHUR_DIR

Start it with scripts/kokoro/ecosystem.config.cjs; see
docs/kokoro-local-runbook.md for the install and the worker env.
EOF
