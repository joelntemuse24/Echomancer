# Slim standalone OmniVoice container for SaladCloud.
#
# Same inference recipe as `modal/omnivoice_worker.py` at commit c770788 —
# Python 3.11, torch 2.8.0 / torchaudio 2.8.0 (cu129), omnivoice at the pinned
# upstream commit, soundfile 0.13.1, fp16 — with the things that only made the
# image big removed:
#
#   * no flashinfer-python and no `flashinfer download-kernels`. That pair
#     added 9.3 GB uncompressed. Attention falls back to PyTorch SDPA, which
#     is the model's default `attn_implementation`.
#   * no Hugging Face weights. `k2-fsa/OmniVoice` is downloaded into /tmp/hf
#     after the container starts, so the pull is ~3.3 GB instead of ~8 GB.
#     The OmniVoice snapshot already ships `audio_tokenizer/`, so
#     `bosonai/higgs-audio-v2-tokenizer` is never fetched a second time.
#   * no demo packages: gradio, pandas, scikit-learn, tensorboardX,
#     webdataset and librosa are skipped by installing omnivoice with
#     `--no-deps` and adding only what the inference imports touch.
#   * triton is uninstalled. Only torch.compile and inductor import it, and
#     this server never compiles. cuSPARSELt stays: it is a hard link
#     dependency of libtorch_cuda.so, so dropping it would fail at the first
#     CUDA call on the GPU node.
#   * headers, static archives, bundled tests and __pycache__ are stripped
#     from the venv.
#
# Weights are downloaded online, so HF_HUB_OFFLINE is deliberately unset.
# `USE_HUB_KERNELS=0` stops transformers from asking the Hub for
# `kernels-community/rotary` and friends, which is the `ValueError: Version 2
# not found, available versions: 1` failure the offline image hit.

FROM python:3.11-slim-bookworm AS build

ENV PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    PYTHONDONTWRITEBYTECODE=1

RUN apt-get update \
 && apt-get install --no-install-recommends -y ca-certificates git \
 && rm -rf /var/lib/apt/lists/*

ENV VIRTUAL_ENV=/opt/venv
RUN python -m venv "$VIRTUAL_ENV"
ENV PATH="$VIRTUAL_ENV/bin:$PATH"

ARG OMNIVOICE_COMMIT=4d5ed0f0621507e8aebd4560bde316549e85c553

# Order matters. torch comes from the cu129 index first so no later step can
# pull a CPU wheel; transformers then resolves tokenizers/huggingface-hub
# against the pins below.
RUN pip install --no-cache-dir \
      --index-url https://download.pytorch.org/whl/cu129 \
      torch==2.8.0 torchaudio==2.8.0

RUN pip install --no-cache-dir \
      transformers==5.3.0 \
      tokenizers==0.22.1 \
      huggingface_hub==1.3.0 \
      "numpy==2.2.6" \
      soundfile==0.13.1 \
      pydub==0.25.1 \
      accelerate==1.10.1 \
      safetensors==0.6.2 \
      fastapi==0.115.6 \
      uvicorn==0.34.0

# `--no-deps` is what keeps gradio, pandas, scikit-learn, tensorboardX,
# webdataset and librosa out. The next layer fails the build if one of them
# arrives anyway, so the image cannot silently grow back.
RUN pip install --no-cache-dir --no-deps \
      "omnivoice @ git+https://github.com/k2-fsa/OmniVoice.git@${OMNIVOICE_COMMIT}" \
 && python - <<'PY'
import importlib.util as u
banned = ["gradio", "pandas", "sklearn", "tensorboardX", "webdataset", "librosa"]
found = [name for name in banned if u.find_spec(name) is not None]
if found:
    raise SystemExit(f"demo packages got installed: {found}")
print("no demo packages present")
PY

# Prune. triton is 148 MB of compiler for torch.compile/inductor, which this
# server never calls; cuSPARSELt stays because libtorch_cuda.so links it.
# The CI smoke step proves the stack still imports and runs a matmul.
RUN pip uninstall -y triton \
 && find "$VIRTUAL_ENV" -type f -name '*.a' -delete \
 && find "$VIRTUAL_ENV" -type d -name include -prune -exec rm -rf {} + \
 && find "$VIRTUAL_ENV" -type d -name '__pycache__' -prune -exec rm -rf {} + \
 && find "$VIRTUAL_ENV" -type d -name tests -prune -exec rm -rf {} + \
 && find "$VIRTUAL_ENV" -type f -name '*.pyc' -delete \
 && du -sh "$VIRTUAL_ENV"


FROM python:3.11-slim-bookworm

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    PATH="/opt/venv/bin:$PATH" \
    VIRTUAL_ENV=/opt/venv \
    HF_HOME=/tmp/hf \
    HF_HUB_CACHE=/tmp/hf/hub \
    HF_HUB_ENABLE_HF_TRANSFER=0 \
    TOKENIZERS_PARALLELISM=false \
    USE_HUB_KERNELS=0 \
    PORT=8080 \
    HOST=::

RUN apt-get update \
 && apt-get install --no-install-recommends -y libgomp1 libsndfile1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=build /opt/venv /opt/venv

WORKDIR /app
COPY recipe.py server.py /app/

RUN useradd --uid 10001 --create-home --shell /usr/sbin/nologin omnivoice \
 && mkdir -p /tmp/hf \
 && chown -R 10001:10001 /tmp/hf /app

USER 10001
EXPOSE 8080

# Dual-stack IPv6 (:: with IPV6_V6ONLY=0) on 8080, which is what SaladCloud's
# Container Gateway connects to. /health answers 200 while the weights
# download; /ready flips to 200 once the model and warmup are done.
CMD ["python", "/app/server.py"]
