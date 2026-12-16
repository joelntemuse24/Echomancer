#!/usr/bin/env python3
"""
Cohere Transcribe 2 Nano for the OmniVoice clone reference.

Reads audio on stdin, writes one JSON object to stdout, the same shape as
scripts/whisper-qa.py --words:

    {"ok": true, "text": "...", "words": [{"word": ..., "start": ..., "end": ...}], ...}
    {"ok": false, "error": "..."}

English, verbatim mode (fillers and repetitions kept, which is what the
reference clip actually says), with word timestamps from the model's own
alignment heads.

The inference code is the Apache-2.0 ONNX runtime published with
whisperian/cohere-transcribe-2.0-nano-onnx (see LICENSE and NOTICE.md here),
with two changes: audio is decoded by ffmpeg to 16 kHz mono float PCM, as the
Whisper sidecar does, and the log-mel front end is computed with numpy so the
worker does not need torch. The front end leaves out the model's dither
(1e-5 gaussian noise, drawn by torch's generator), which needs torch. On the
eight test samples the text and word list matched the torch front end on
float PCM; one word start in one sample moved by 0.10 s, the rest by at most
0.01 s.

The model directory is the bundle unpacked with the publisher's
unpack.py --timestamps. Every file this script reads is checked against the
SHA-256 pinned below before it is loaded.

Needs: numpy, onnxruntime, tokenizers, ffmpeg.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

TARGET_RATE = 16000
# Default intra-op thread count of the published runtime.
THREADS = 4
LANGUAGE = "en"
MODE = "verbatim"

# whisperian/cohere-transcribe-2.0-nano-onnx at revision
# 0f160e8363f4febc59b4d8524a12239995f25b5f, unpacked with --timestamps.
MODEL_SHA256 = {
    "config.json": "63b6eca45899281064203bea8bc91c19797d6f0c38d0bed12ba230839c5853f7",
    "processor_config.json": "c6b8badb39b4621af0348edf9c2fca088ff178d8b6e664933c5023ced493b773",
    "tokenizer.json": "e1d0e811976d86979b8d4320d26b52c626b45588b1d9bb39846613bdb054fee5",
    "frontend.f32": "9146ac7cbdcc9daa9d28e4ef7ee9959b44a6990a30e8af2698ead4ab49176f9f",
    "encoder/model_with_timestamps.onnx": "0978b13c8fc9389338e8df61bd10f8ad18176c97977ab37df6d9a14f233e28fb",
    "cache_init/model.onnx": "a890b3b7f34edc7a721852155380418f3cc95c8f88204c07a4005aa8756b7888",
    "cache_init/model.onnx.data": "dd3593f02f13bdce47c0c2be0ec510dc55cc22c811b76e6c7292ec7f773187ab",
    "decoder/model.onnx": "29a52b7c228dce41c68e9ca404449d29de05280aa237fe48c3ce655a6de3a8fa",
    "decoder/model.onnx.data": "71b41f9a8fc277cb8a7b84960341ade869e37b64f9707d37a914aab3163d3ae6",
    "alignment/model.onnx": "e8d96f56a20f784674850d326ff3db525b3e8671661a8d279c4c01b3529797a7",
    "alignment_tokenizer/tokenizer.json": "f8cc0473d6eddf38289a2084c3a12bbf211911ff95819fe5f3ee43c113bb1587",
}
GRAPHS = [
    "encoder/model_with_timestamps.onnx",
    "cache_init/model.onnx",
    "decoder/model.onnx",
    "alignment/model.onnx",
]


def emit(payload):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False))
    sys.stdout.flush()
    sys.exit(0)


def fail(message):
    emit({"ok": False, "error": str(message)[:400]})


def ffmpeg_bin():
    return os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg") or "ffmpeg"


def model_dir():
    explicit = os.environ.get("TTS_COHERE_NANO_DIR", "").strip()
    if explicit:
        return Path(explicit)
    return Path.cwd() / "models" / "cohere-transcribe-2-nano"


def decode_to_float(raw):
    import numpy as np

    # Decode from a file. An m4a pipe fails because the moov atom is at the end.
    tmp = tempfile.NamedTemporaryFile(prefix="cohere-in-", delete=False)
    try:
        tmp.write(raw)
        tmp.close()
        proc = subprocess.run(
            [ffmpeg_bin(), "-hide_banner", "-loglevel", "error",
             "-i", tmp.name, "-f", "f32le", "-ar", str(TARGET_RATE), "-ac", "1", "pipe:1"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=120,
        )
    finally:
        try:
            os.unlink(tmp.name)
        except OSError:
            pass
    if proc.returncode != 0 or not proc.stdout:
        raise RuntimeError("decode failed: " + proc.stderr.decode("utf-8", "ignore")[:200])
    audio = np.frombuffer(proc.stdout, dtype="<f4").copy()
    if len(audio) == 0:
        raise RuntimeError("decoded audio is empty")
    if not np.isfinite(audio).all():
        raise RuntimeError("decoded audio contains non-finite samples")
    return audio


def verify_model(directory):
    for name, expected in MODEL_SHA256.items():
        path = directory / name
        if not path.is_file():
            raise RuntimeError(f"model file missing: {path}")
        digest = hashlib.sha256()
        with path.open("rb") as stream:
            for block in iter(lambda: stream.read(1 << 20), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise RuntimeError(f"model file checksum mismatch: {name}")


def canonical(name):
    return name.removeprefix("input.").removeprefix("output.")


def run(session, values):
    outputs = session.run(None, {item.name: values[canonical(item.name)] for item in session.get_inputs()})
    return {canonical(item.name): value for item, value in zip(session.get_outputs(), outputs)}


def features(audio, tables, config):
    """Log-mel front end of transcribe.py, in numpy, without dither."""
    import numpy as np

    x = np.array(audio, dtype=np.float32, copy=True)
    valid = len(x) // config["hop_size"]
    if valid < 2:
        raise ValueError("Audio must contain at least two feature frames (20 ms).")
    x = np.concatenate((x[:1], x[1:] - config["preemphasis"] * x[:-1]))
    nfft = config["fft_size"]
    window_size = config["window_size"]
    hop = config["hop_size"]
    window = np.zeros(nfft, dtype=np.float32)
    offset = (nfft - window_size) // 2
    window[offset:offset + window_size] = tables[:window_size]
    padded = np.pad(x, (nfft // 2, nfft // 2), mode="constant")
    frames = 1 + (len(padded) - nfft) // hop
    index = np.arange(nfft)[None, :] + hop * np.arange(frames)[:, None]
    spectrum = np.fft.rfft(padded[index] * window[None, :], n=nfft, axis=1)
    mel = tables[window_size:].reshape(config["feature_bins"], -1)
    values = np.log(mel @ (spectrum.real ** 2 + spectrum.imag ** 2).T + 2 ** -24).T
    mask = np.arange(values.shape[0]) < valid
    masked = values * mask[:, None]
    mean = masked.sum(axis=0, keepdims=True) / valid
    variance = (((masked - mean) ** 2) * mask[:, None]).sum(axis=0, keepdims=True) / (valid - 1)
    values = (values - mean) / (np.sqrt(variance) + 1e-5)
    values *= mask[:, None]
    return {"input_features": values[None].astype(np.float32), "attention_mask": mask[None]}


def chunks(audio, config):
    import numpy as np

    start = 0
    maximum = config["max_chunk_samples"]
    window = config["energy_window_samples"]
    while start < len(audio):
        end = min(start + maximum, len(audio))
        if end < len(audio):
            search_start = max(start, end - config["boundary_search_samples"])
            candidates = range(search_start, end - window, window)
            end = min(candidates, key=lambda offset: float(np.mean(audio[offset:offset + window] ** 2)),
                      default=(search_start + end) // 2)
        yield audio[start:end]
        start = end


def decode_merged(decoder, cache, mask, prompt, config):
    import numpy as np

    values = dict(cache, cross_bias=np.where(mask[:, None, None, :], np.float32(0), np.float32(-1e4)))
    for item in decoder.get_inputs():
        if item.name.startswith("past_key_values."):
            values[item.name] = np.empty((1, int(item.shape[1]), 0, int(item.shape[3])), dtype=np.float32)
    tokens = prompt
    position = 0
    generated = []
    for _ in range(config["max_length"] - len(prompt)):
        values["input_ids"] = np.asarray([tokens], dtype=np.int64)
        values["position_ids"] = np.arange(position, position + len(tokens), dtype=np.int64)[None]
        outputs = run(decoder, values)
        token = int(outputs["logits"][0, -1].argmax())
        if token == config["eos_token_id"]:
            break
        generated.append(token)
        position += len(tokens)
        tokens = [token]
        for name, value in outputs.items():
            if name.startswith("present."):
                values["past_key_values." + name.removeprefix("present.")] = value
    else:
        print("Warning: generation reached the token limit before end-of-text.", file=sys.stderr)
    return generated


def decode_single_token(decoder, values, mask, prompt, config):
    import numpy as np

    values["encoder_outputs.attention_mask"] = mask
    for item in decoder.get_inputs():
        if "self_attention_cache" in item.name:
            shape = [1, int(item.shape[1]), 0, int(item.shape[3])]
            values[canonical(item.name)] = np.zeros(shape, dtype=np.float32)

    def step(token):
        values["decoder_input_ids"] = np.array([[token]], dtype=np.int64)
        result = run(decoder, values)
        values.update({key: value for key, value in result.items() if key.startswith("cache.")})
        return int(result["logits"].reshape(-1).argmax())

    for token in prompt:
        next_token = step(token)
    generated = []
    for _ in range(config["max_length"] - len(prompt)):
        if next_token == config["eos_token_id"]:
            break
        generated.append(next_token)
        next_token = step(next_token)
    else:
        print("Warning: generation reached the token limit before end-of-text.", file=sys.stderr)
    return generated


def transcribe_chunk(audio, config, tables, sessions, tokenizer, aligner, offset):
    encoder, initializer, decoder, alignment_head = sessions
    inputs = features(audio, tables, config)
    encoded = run(encoder, inputs)
    mask = encoded["attention_mask"]
    cache = run(initializer, {"encoder_outputs.last_hidden_state": encoded["last_hidden_state"],
                              "encoder_outputs.attention_mask": mask})
    alignment = run(alignment_head, {**inputs, "timestamp_hidden": encoded["timestamp_hidden"],
                                     "boundary_hidden": encoded["boundary_hidden"]})
    del encoded
    prompt = config["prompts"][LANGUAGE][MODE]
    if "position_ids" in {item.name for item in decoder.get_inputs()}:
        generated = decode_merged(decoder, cache, mask, prompt, config)
    else:
        generated = decode_single_token(decoder, cache, mask, prompt, config)
    text = tokenizer.decode(generated, skip_special_tokens=True).strip()
    words, warning = aligner.align(text, LANGUAGE, alignment, int(inputs["attention_mask"].sum()), offset)
    return text, words, warning


def main():
    started = time.time()
    raw = sys.stdin.buffer.read()
    if not raw:
        fail("no audio on stdin")
    try:
        audio = decode_to_float(raw)
    except Exception as exc:  # noqa: BLE001 - reported, never raised
        fail(exc)
    duration = len(audio) / float(TARGET_RATE)

    try:
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer
        from word_timestamps import WordAligner
    except Exception as exc:  # noqa: BLE001
        fail("cohere runtime not installed: %s" % exc)

    directory = model_dir()
    try:
        load_started = time.time()
        verify_model(directory)
        config = json.loads((directory / "config.json").read_text())["onnx_bundle"]
        if config["sample_rate"] != TARGET_RATE:
            raise RuntimeError("unexpected model sample rate")
        if len(audio) < 2 * config["hop_size"]:
            raise RuntimeError("audio shorter than 20 ms")
        ort.disable_telemetry_events()
        sessions = []
        for graph in GRAPHS:
            options = ort.SessionOptions()
            options.intra_op_num_threads = THREADS
            options.inter_op_num_threads = 1
            options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            options.enable_cpu_mem_arena = graph == "decoder/model.onnx"
            sessions.append(ort.InferenceSession(str(directory / graph), options,
                                                 providers=["CPUExecutionProvider"]))
        tokenizer = Tokenizer.from_file(str(directory / "tokenizer.json"))
        tables = np.fromfile(directory / "frontend.f32", dtype="<f4")
        aligner = WordAligner(directory, tokenizer, json.loads((directory / "processor_config.json").read_text()))
        load_sec = time.time() - load_started
    except Exception as exc:  # noqa: BLE001
        fail("model load failed: %s" % exc)

    try:
        stt_started = time.time()
        texts, words = [], []
        offset_samples = 0
        for chunk in chunks(audio, config):
            text, timed, _warning = transcribe_chunk(
                chunk, config, tables, sessions, tokenizer, aligner, offset_samples / TARGET_RATE)
            if text:
                texts.append(text)
            words.extend(timed)
            offset_samples += len(chunk)
        stt_sec = time.time() - stt_started
    except Exception as exc:  # noqa: BLE001
        fail("transcribe failed: %s" % exc)

    out_words = []
    for word in words:
        token = (word.get("word") or "").strip()
        if not token or word.get("start") is None or word.get("end") is None:
            continue
        out_words.append({"word": token, "start": round(float(word["start"]), 3),
                          "end": round(float(word["end"]), 3)})
    emit({
        "ok": True,
        "text": " ".join(texts).strip(),
        "model": "cohere-transcribe-2.0-nano-onnx",
        "audioSec": round(duration, 3),
        "loadSec": round(load_sec, 3),
        "sttSec": round(stt_sec, 3),
        "wallSec": round(time.time() - started, 3),
        "words": out_words,
    })


if __name__ == "__main__":
    main()
