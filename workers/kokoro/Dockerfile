# Portable Kokoro CPU image for Drew, Walter, George, and Heart.
# ONNX Runtime only: no torch, no CUDA, no Modal. Cloud Run, Koyeb, and
# Scaleway all run this image. `modal/sowell_worker.py` stays the Modal
# fallback and is not built from this file.
#
# Weights are private and are not copied here. Supply them one of two ways
# (see docs/kokoro-cloudrun.md):
#
#   * Runtime: mount a bucket at /opt/kokoro/models, or set KOKORO_WEIGHTS_URL
#     to an https tar.gz (bearer KOKORO_WEIGHTS_TOKEN). The archive root is
#     kokoro/ and drew/.
#   * Build: a BuildKit secret, which lands in the image layer and not in
#     the git tree.
#
#     docker build -f workers/kokoro/Dockerfile \
#       --secret id=kokoro_weights,src=./kokoro-weights.tar.gz .
#
# A build with no secret still produces an image. It refuses to serve until
# the files show up at startup.

FROM python:3.11-slim-bookworm

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    espeak-ng \
    ffmpeg \
  && rm -rf /var/lib/apt/lists/*

ENV HF_HOME=/opt/hf \
    HF_HUB_DISABLE_TELEMETRY=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/opt/echomancer/scripts/sowell:/opt/echomancer/scripts/kokoro \
    KOKORO_MODELS_DIR=/opt/kokoro/models \
    KOKORO_ONNX_DIR=/opt/kokoro/models/kokoro \
    DREW_ONNX_DIR=/opt/kokoro/models/drew \
    KOKORO_ONNX_THREADS=1 \
    KOKORO_SERVE=dedicated \
    PORT=8080 \
    OMP_NUM_THREADS=1 \
    OPENBLAS_NUM_THREADS=1 \
    MKL_NUM_THREADS=1 \
    NUMEXPR_NUM_THREADS=1 \
    VECLIB_MAXIMUM_THREADS=1 \
    KMP_BLOCKTIME=0 \
    OMP_WAIT_POLICY=PASSIVE

WORKDIR /opt/echomancer

COPY scripts/kokoro/requirements.txt /tmp/kokoro-requirements.txt
# misaki[en] pulls spacy-curated-transformers → torch + CUDA wheels.
# The serving process is ONNX-only; leaving torch installed lets thinc
# import it (~several GB RSS, OpenMP pools at os.cpu_count()) and kills
# the 8×1 packing. Uninstall the whole stack, not just the spaCy plugin.
RUN pip install --no-cache-dir -r /tmp/kokoro-requirements.txt \
  && pkgs=$(pip freeze | sed -n 's/==.*//p' | grep -E '^(torch|torchvision|torchaudio|triton|curated-transformers|spacy-curated-transformers|nvidia-.+|cuda-toolkit|cuda-bindings|cuda-pathfinder)$' || true) \
  && if [ -n "$pkgs" ]; then echo "$pkgs" | xargs pip uninstall -y; fi \
  && python -c "import importlib.util; assert importlib.util.find_spec('torch') is None, 'torch must not remain in the image'" \
  && python -c "import onnxruntime as o; assert 'CPUExecutionProvider' in o.get_available_providers()" \
  && python -c "import en_core_web_sm, spacy; spacy.load('en_core_web_sm')"

COPY scripts/sowell /opt/echomancer/scripts/sowell
COPY scripts/kokoro /opt/echomancer/scripts/kokoro

# Optional private weights. The secret is not stored; the extracted files are.
RUN --mount=type=secret,id=kokoro_weights,required=false \
    if [ -f /run/secrets/kokoro_weights ]; then \
      mkdir -p /opt/kokoro/models \
      && tar -xzf /run/secrets/kokoro_weights -C /opt/kokoro/models \
      && test -f /opt/kokoro/models/kokoro/manifest.json; \
    else \
      echo "no kokoro_weights secret; weights come from a mount or KOKORO_WEIGHTS_URL"; \
    fi

EXPOSE 8080
CMD ["python", "/opt/echomancer/scripts/kokoro/serve.py"]
