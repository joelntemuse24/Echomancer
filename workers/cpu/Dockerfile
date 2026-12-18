# Modal CPU worker. Build context is the repository root:
#   docker build -f workers/cpu/Dockerfile .
# This image is not built by tests. Whisper weights are not downloaded here.
# The first QA task on a container fetches the faster-whisper `base` model.
#
# One interpreter. `python` and `pip` on PATH are the apt packages (Debian
# does not ship those names). Modal learns the version with `python -VV`,
# then adds layers that invoke that same interpreter with no PEP 668 flag:
#
#   RUN python -m pip install 'fastapi[standard]==0.115.6'
#
# Image builder 2024.10 also runs `uv pip install --system` for the client
# requirements. `--system` targets this apt interpreter, not a venv that
# happens to be first on PATH, and uv does not read pip.conf. Do not
# create a virtualenv in this image and do not pass add_python: both split
# the interpreter that section QA pins with TTS_QA_WHISPER_PYTHON.
#
# This container is the only user of its Python, so the Debian
# externally-managed marker is removed and both installers are told to
# proceed. That applies to every later `python -m pip` and `uv pip
# --system` layer, not only the FastAPI one.
#
# Do not assert pip's config lookup. That command does not read
# PIP_BREAK_SYSTEM_PACKAGES, and without its global-file flag it reads
# the user file rather than /etc/pip.conf. Bookworm pip 23.0.1 answers
# "No such key" for that lookup while a flagless
# `python3 -m pip install` of an installed pin succeeds. The build
# proves the install command Modal runs.

FROM node:22-bookworm-slim

COPY workers/cpu/requirements.txt /tmp/cpu-python-requirements.txt

ENV PIP_BREAK_SYSTEM_PACKAGES=1 \
    UV_BREAK_SYSTEM_PACKAGES=1

RUN printf '%s\n' '[global]' 'break-system-packages = true' > /etc/pip.conf

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    ffmpeg \
    xz-utils \
    python3 \
    python3-pip \
    python-is-python3 \
  && rm -rf /var/lib/apt/lists/* \
  && find /usr -name EXTERNALLY-MANAGED -delete \
  && pip3 install --break-system-packages -r /tmp/cpu-python-requirements.txt \
  && ln -sfn /usr/bin/pip3 /usr/local/bin/pip \
  && python -VV \
  && python3 -c "import os, sysconfig; from pathlib import Path; marker = Path(sysconfig.get_path('stdlib')) / 'EXTERNALLY-MANAGED'; assert not marker.exists(), marker; assert os.environ['PIP_BREAK_SYSTEM_PACKAGES'] == '1'; assert os.environ['UV_BREAK_SYSTEM_PACKAGES'] == '1'; import requests; from faster_whisper import WhisperModel" \
  && python3 -m pip install --disable-pip-version-check --dry-run --no-index 'requests==2.34.2'

# Bookworm's ffmpeg is 5.1. Its linear loudnorm is wrong under about 3
# seconds. The short-clip path does not use that filter. Sections of 3
# seconds and longer still do, so the binaries on PATH are BtbN's n8.1
# GPL static build (libmp3lame included). The floating `latest` asset
# and the BtbN/FFmpeg-Builds repository stopped resolving (404,
# 2026-12-16), so this is the dated n8.1 build of the November 2026
# month-end autobuild, which FFmpeg-Builds keeps for two years.
# FFMPEG_SHA256 is that asset's published digest. The build takes the
# matching line from the same release's checksums.sha256 and refuses
# the layer unless that line is this digest, then checks the tarball
# against it. Replacing the asset and the checksum file together does
# not satisfy the pin. Apt ffmpeg stays installed; only these two
# programs are replaced. PyAV keeps the apt libraries.
ARG FFMPEG_SHA256=3bd3f0fbc19de29dc1ab395ca8539cd4f202d6a95be6a7ff7a8e2ddb966f92da
ARG FFMPEG_STATIC_URL=https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz
ARG FFMPEG_STATIC_SUMS=https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/autobuild-2026-11-30-12-45/checksums.sha256
RUN curl -fsSL -o /tmp/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz "$FFMPEG_STATIC_URL" \
  && curl -fsSL -o /tmp/ffmpeg-checksums.sha256 "$FFMPEG_STATIC_SUMS" \
  && grep ' ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz$' /tmp/ffmpeg-checksums.sha256 > /tmp/ffmpeg-one.sha256 \
  && grep -qx "${FFMPEG_SHA256}  ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz" /tmp/ffmpeg-one.sha256 \
  && (cd /tmp && sha256sum -c ffmpeg-one.sha256) \
  && mkdir -p /tmp/ffmpeg-static \
  && tar -xJf /tmp/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz -C /tmp/ffmpeg-static \
  && install -m 755 /tmp/ffmpeg-static/*/bin/ffmpeg /usr/bin/ffmpeg \
  && install -m 755 /tmp/ffmpeg-static/*/bin/ffprobe /usr/bin/ffprobe \
  && rm -rf /tmp/ffmpeg-static /tmp/ffmpeg-n8.1.3-1018-g945159fc5b-linux64-gpl-8.1.tar.xz /tmp/ffmpeg-checksums.sha256 /tmp/ffmpeg-one.sha256 \
  && python3 -c "import re,subprocess; line=subprocess.check_output(['ffmpeg','-version'],text=True).splitlines()[0]; m=re.search(r'(\d+)\.(\d+)', line); assert m and (int(m.group(1)), int(m.group(2))) >= (6, 1), line"

# Cohere Transcribe 2 Nano for the OmniVoice clone reference cut (the
# `reference` task, src/lib/cpu/reference-dispatch.ts). The worker's own
# install script fetches the same pinned, hash-checked bundle and its
# Python packages into this apt interpreter. The sidecar finds the model
# through TTS_COHERE_NANO_DIR and runs on TTS_QA_WHISPER_PYTHON.
COPY scripts/install-cohere-nano.sh /tmp/install-cohere-nano.sh
RUN TTS_COHERE_NANO_DIR=/opt/cohere-transcribe-2-nano TTS_QA_WHISPER_PYTHON=/usr/bin/python3 \
    bash /tmp/install-cohere-nano.sh \
  && rm /tmp/install-cohere-nano.sh \
  && test -f /opt/cohere-transcribe-2-nano/encoder/model_with_timestamps.onnx \
  && python3 -c "import numpy, onnxruntime, tokenizers; from faster_whisper import WhisperModel"
ENV TTS_COHERE_NANO_DIR=/opt/cohere-transcribe-2-nano

WORKDIR /opt/echomancer

COPY package.json package-lock.json ./
RUN npm ci

COPY . .

ENV CPU_RUNNER=local
ENV WORKER=1
ENV FFMPEG_PATH=/usr/bin/ffmpeg
# Whisper must keep using apt python3 even if a later layer puts another
# interpreter earlier on PATH.
ENV TTS_QA_WHISPER_PYTHON=/usr/bin/python3

CMD ["node", "--import", "tsx", "src/worker/cpu-once.ts"]
