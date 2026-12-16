#!/usr/bin/env bash
# Cohere Transcribe 2 Nano for the OmniVoice clone reference
# (scripts/cohere-nano/cohere-reference.py). Run from the app directory as the
# user that runs the worker.
#
# Downloads the packed ONNX bundle whisperian/cohere-transcribe-2.0-nano-onnx
# at a pinned revision (~340 MB), checks each download against its SHA-256,
# unpacks it with the publisher's unpack.py --timestamps (which checks the
# restored files again), and installs the Python packages the sidecar needs.
# Peak disk use is the download plus the unpacked model (~860 MB).
set -euo pipefail

REPO="whisperian/cohere-transcribe-2.0-nano-onnx"
REV="0f160e8363f4febc59b4d8524a12239995f25b5f"
DEST="${TTS_COHERE_NANO_DIR:-$PWD/models/cohere-transcribe-2-nano}"
PY="${TTS_QA_WHISPER_PYTHON:-python3}"

if [[ -d "$DEST" ]]; then
  echo "==> $DEST already exists; remove it first to reinstall"
  exit 0
fi

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
SRC="$TMP/src"

# path sha256
FILES=(
  "LICENSE cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
  "NOTICE.md 04a97d8d67c65624225f57f43a505157ec20eb997070364bc628c118c76ce374"
  "config.json 116dbc63cec3d0e1b0400ae0cc97e834b6e8367229179e69c83798c566786a4f"
  "tokenizer.json e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5"
  "tokenizer_config.json 9acb489676f6933e83f121cb0974d1f055b283dca5b7bf7c99cc647c7942abc3"
  "special_tokens_map.json d385b32b139031cd70ae6d5010b6ad47803e4e5e672418a8e2a10353eddb09bf"
  "preprocessor_config.json 6efc3c0f3c7ad0957a09aaa4e0f895fef3d18d53104f235a04a9ce9fc2e65a22"
  "processor_config.json c6b8badb39b4621af0348edf9c2fca088ff178d8b6e664933c5023ced493b773"
  "generation_config.json 66f1c7bee7c16a0ec29b660a9c178693aa3aebc527b5b49491eae5485f947bf4"
  "frontend.f32 9146ac7cbdcc9daa9d28e4ef7ee9959b44a6990a30e8af2698ead4ab49176f9f"
  "unpack.py 4b01e7992bbae3c0cea7ca8910639b2c39f225bf5a0e5caef4e59d8e0b4fb67d"
  "encoder/model.onnx b691c5c0c0c446a8fd6b44de428eff7041c0f49ca06c86ccb7fd0f9b5effaa33"
  "encoder/model.onnx.data.bsgz c1bbe19608d61f0296c2c3e54b7423e68ead2a347bef7350dd688d5f434d4ea9"
  "encoder/model_with_timestamps.onnx 0978b13c8fc9389338e8df61bd10f8ad18176c97977ab37df6d9a14f233e28fb"
  "cache_init/model.onnx a890b3b7f34edc7a721852155380418f3cc95c8f88204c07a4005aa8756b7888"
  "cache_init/model.onnx.data.bsgz 95a43b7152f665fe9616e9fa5886bed9f3ed9b69bb99b214d4b811c4d2213cc6"
  "decoder/model.onnx 29a52b7c228dce41c68e9ca404449d29de05280aa237fe48c3ce655a6de3a8fa"
  "decoder/model.onnx.data.bsgz eedfd7c657c4ac80c3d81348776754c6d99d62d7480e07b7f0394064800c6225"
  "alignment/model.onnx e8d96f56a20f784674850d326ff3db525b3e8671661a8d279c4c01b3529797a7"
  "alignment_tokenizer/tokenizer.json f8cc0473d6eddf38289a2084c3a12bbf211911ff95819fe5f3ee43c113bb1587"
  "alignment_tokenizer/tokenizer_config.json 0c661b8af99274bf302673793b8e85ae90050d330a8be42cf121f61c64c75f68"
)

echo "==> download ${REPO}@${REV}"
for entry in "${FILES[@]}"; do
  read -r path sha <<< "$entry"
  mkdir -p "$SRC/$(dirname "$path")"
  curl -fsSL -o "$SRC/$path" "https://huggingface.co/${REPO}/resolve/${REV}/${path}"
  echo "$sha  $SRC/$path" | sha256sum -c --quiet -
done

echo "==> unpack -> $DEST"
mkdir -p "$(dirname "$DEST")"
"$PY" "$SRC/unpack.py" --source "$SRC" --output "$DEST" --timestamps

echo "==> python packages"
"$PY" -m pip install "numpy>=2,<3" "onnxruntime>=1.28,<2" "tokenizers>=0.21,<1"

echo "done: $DEST"
