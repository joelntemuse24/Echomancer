"""Kokoro on ONNX Runtime, with no torch import.

``KOKORO_RUNTIME=onnx`` selects this engine. The image default is torch
(``engine.py``); ONNX is the opt-in.

One process, one ``InferenceSession`` per model, shared by every request.
ONNX Runtime releases the GIL in ``run`` and a session may be run from
several threads at once, so N concurrent requests on N vCPUs each get one
intra-op thread (`KOKORO_ONNX_THREADS`, default 1). Measured on Modal cpu=2
(4 vCPU): 4 x 1 thread gives 1.57x the audio per second of the torch
engine's 1 x 4 threads. G2P (misaki + spaCy) is not proven thread-safe, so it
runs under a lock; it is ~0.2% of a section's time.

Chunks are the torch engine's chunks: the same misaki G2P, the same
``phoneme_runs.iter_phoneme_runs``, the same vocab, the same pinned style
row, the same Drew speed mapping. Drew Prosody G runs on the two-stage
export (``drew_pre.onnx`` / ``drew_dec.onnx``): F0 is edited in pure numpy
between the predictor and the decoder graphs, with no torch import.
Arthur's Fujisaki still needs the L4 torch graph.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import threading
import time
import wave
from pathlib import Path

import numpy as np

from arthur import (
    ARTHUR_ONNX_KMODEL,
    ARTHUR_VOICE_PACK_SHA256,
    ARTHUR_WEIGHTS_ID,
)
from phoneme_runs import PHONEME_CAP, Tokenizer, iter_phoneme_runs, spoken_words_match, words
from pronounce import install_pronunciations, prepare_kokoro_text
from oov_phonemes import cover_empty_word_phonemes, ensure_espeak_fallback
from prosody_rules import PROSODY_G, edit_f0, plan_chunks

MAX_CHARS = 2000
SAMPLE_RATE = 24_000

SOWELL_VOICE_ID = "am_sowell"
HEART_VOICE_ID = "af_heart"
DREW_VOICE_ID = "drew"
ARTHUR_VOICE_ID = "arthur"
STOCK_VOICES = (SOWELL_VOICE_ID, HEART_VOICE_ID)

DREW_MODEL_FILE = "drew.onnx"
DREW_PRE_MODEL_FILE = "drew_pre.onnx"
DREW_DEC_MODEL_FILE = "drew_dec.onnx"

STOCK_DIR = Path(os.environ.get("KOKORO_ONNX_DIR", "/opt/sowell/onnx"))


class OnnxEngineError(RuntimeError):
    pass


def onnx_threads() -> int:
    raw = os.environ.get("KOKORO_ONNX_THREADS", "1")
    try:
        n = int(raw)
    except ValueError:
        n = 1
    return max(1, min(n, os.cpu_count() or 1))


def drew_onnx_dir(env: dict | None = None) -> Path:
    """Drew's export lives on the volume, next to his checkpoint."""
    env = env if env is not None else os.environ
    explicit = env.get("DREW_ONNX_DIR")
    if explicit:
        return Path(explicit)
    mount = env.get("DREW_VOLUME_MOUNT", "/andrew-distill")
    rel = env.get("DREW_ONNX_RELATIVE_DIR", "/kokoro/retrain_v3/stageA/onnx")
    return Path(mount + rel)


def arthur_onnx_dir(env: dict | None = None) -> Path:
    """Arthur's export lives on the volume, next to his checkpoint."""
    env = env if env is not None else os.environ
    explicit = env.get("ARTHUR_ONNX_DIR")
    if explicit:
        return Path(explicit)
    mount = env.get("ARTHUR_VOLUME_MOUNT", env.get("DREW_VOLUME_MOUNT", "/andrew-distill"))
    rel = env.get("ARTHUR_ONNX_RELATIVE_DIR", "/kokoro/arthur/onnx")
    return Path(mount + rel)


def _sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def _require_arthur_export(manifest: dict) -> None:
    """Refuse a previous blend export even when its files match their hashes."""
    if manifest.get("kmodel") != ARTHUR_ONNX_KMODEL:
        raise OnnxEngineError(
            "Arthur ONNX export is not stock "
            + ARTHUR_ONNX_KMODEL
            + ": "
            + str(manifest.get("kmodel") or "missing")
        )
    if manifest.get("voiceSha256") != ARTHUR_VOICE_PACK_SHA256:
        raise OnnxEngineError("Arthur ONNX export is not the denoised voice pack")
    if manifest.get("weights") != ARTHUR_WEIGHTS_ID:
        raise OnnxEngineError(
            "Arthur ONNX export weights are "
            + str(manifest.get("weights") or "missing")
            + ", not "
            + ARTHUR_WEIGHTS_ID
        )


def read_manifest(folder: Path, verify: bool = True) -> dict:
    path = folder / "manifest.json"
    if not path.is_file():
        raise OnnxEngineError(f"ONNX export missing: {path}")
    manifest = json.loads(path.read_text())
    if verify:
        for name, digest in manifest.get("files", {}).items():
            file = folder / name
            if not file.is_file():
                raise OnnxEngineError(f"ONNX export file missing: {file}")
            if _sha256(file) != digest:
                raise OnnxEngineError(f"ONNX export hash mismatch: {file}")
    return manifest


def block_torch_import() -> bool:
    """Keep torch out of this process. Returns True when the block is in place.

    spaCy's ``thinc`` imports torch at import time *if it is installed*, and
    the image keeps CPU torch for the fallback runtime and the exporter. That
    one import costs ~1 GB of RSS per process for nothing: misaki's G2P never
    calls it. ``sys.modules["torch"] = None`` turns thinc's ``import torch``
    into the ImportError it already handles. Skipped when torch is already
    loaded (a test, or the torch runtime in the same process).
    """
    import sys

    if os.environ.get("KOKORO_ONNX_ALLOW_TORCH") == "1":
        return False
    if sys.modules.get("torch") is not None:
        return False
    # spaCy loads this plugin on startup and it imports torch unconditionally.
    # The lean image uninstalls it (misaki only needs it for trf=True); if it
    # is present, blocking torch would break spaCy, so leave torch alone.
    import importlib.util

    if importlib.util.find_spec("spacy_curated_transformers") is not None:
        return False
    sys.modules["torch"] = None  # type: ignore[assignment]
    return True


def _session(path: Path):
    import onnxruntime as ort

    options = ort.SessionOptions()
    options.intra_op_num_threads = onnx_threads()
    options.inter_op_num_threads = 1
    options.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    options.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    # The CPU arena keeps the largest activation set it ever saw (a 510-phoneme
    # run) for the life of the process. With four worker processes that is the
    # difference between sizing the container for four peaks or for one.
    # Measured on the 4-section bench: arena ON was faster (46 s vs 62 s) AND lower peak (1.5 vs 2.0 GB, malloc fragmentation without it), so it stays on; KOKORO_ONNX_ARENA=0 turns it off.
    options.enable_cpu_mem_arena = os.environ.get("KOKORO_ONNX_ARENA", "1") != "0"
    # Measured on Modal with 4 concurrent Drew sections: mem pattern off and
    # the arena growing by the request (not the next power of two) dropped
    # the container peak from 5.9 GB to 5.0 GB. 1 is kSameAsRequested.
    options.enable_mem_pattern = False
    options.add_session_config_entry("session.arena_extend_strategy", "1")
    return ort.InferenceSession(str(path), options, providers=["CPUExecutionProvider"])


def drew_speed(requested: object) -> float:
    from drew import drew_speed as mapped

    return mapped(requested)


def arthur_speed(requested: object) -> float:
    from arthur import arthur_speed as mapped

    return mapped(requested)


class OnnxEngine:
    def __init__(self) -> None:
        # Locks and ORT sessions are created in ``open_sessions``, after a
        # memory snapshot restores. A lock or an InferenceSession thread pool
        # captured in the snapshot is tied to the process that took it.
        self._g2p_lock: threading.Lock | None = None
        self._load_lock: threading.Lock | None = None
        self._g2p: dict = {}
        self._vocab: dict[str, int] = {}
        self._stock = None
        self._stock_onnx: Path | None = None
        self._drew = None
        self._drew_pre = None
        self._drew_dec = None
        self._drew_manifest: dict | None = None
        self._arthur = None
        self._arthur_manifest: dict | None = None
        self._packs: dict[str, np.ndarray] = {}
        self._drew_error: str | None = None
        self._arthur_error: str | None = None
        self.init_count = 0

    def _ensure_locks(self) -> None:
        if self._load_lock is None:
            self._load_lock = threading.Lock()
            self._g2p_lock = threading.Lock()

    # ---- loading ---------------------------------------------------------
    def load_assets(
        self, stock_dir: Path | None = None, verify: bool = True, require_all: bool = True
    ) -> None:
        """Packs, vocab, and G2P. No ORT session and no lock.

        This is what ``@modal.enter(snap=True)`` may call. ``open_sessions``
        builds the sessions after restore.

        ``require_all`` is the image's rule: every stock voice must be in the
        directory, because the deployed app promises all of them. The
        self-hosted server passes ``False`` so a host without Walter's private
        pack still serves Drew, Arthur, and Heart instead of refusing to boot;
        a voice whose pack is absent answers a clear error rather than a
        KeyError.
        """
        if self._vocab:
            return
        folder = stock_dir or STOCK_DIR
        manifest = read_manifest(folder, verify=verify)
        self._vocab = json.loads((folder / "vocab.json").read_text())
        missing: list[str] = []
        for voice in STOCK_VOICES:
            path = folder / f"{voice}.npy"
            if path.is_file():
                self._packs[voice] = np.load(path)
            elif require_all:
                missing.append(str(path))
        if missing:
            raise OnnxEngineError("ONNX export file missing: " + ", ".join(missing))
        self._stock_onnx = folder / "kokoro-v1_0.onnx"
        self.torch_blocked = block_torch_import()
        from misaki import en, espeak

        for lang in ("a", "b"):
            british = lang == "b"
            try:
                fallback = espeak.EspeakFallback(british=british)
            except Exception:  # same as KPipeline: OOD words are skipped
                fallback = None
            g2p = en.G2P(trf=False, british=british, fallback=fallback, unk="")
            install_pronunciations(g2p)
            ensure_espeak_fallback(g2p, british=british)
            self._g2p[lang] = g2p
        self._manifest = manifest

    def open_sessions(self) -> None:
        """Create the locks and the stock ORT session. Safe after restore."""
        self._ensure_locks()
        assert self._load_lock is not None
        with self._load_lock:
            if self._stock is not None:
                return
            if self._stock_onnx is None:
                raise OnnxEngineError("runtime assets are not loaded")
            self._stock = _session(self._stock_onnx)
            self.init_count += 1

    def load(self, stock_dir: Path | None = None, verify: bool = True) -> None:
        """Assets and sessions, for a process that is not snapshotted."""
        self.load_assets(stock_dir, verify=verify)
        self.open_sessions()

    def load_drew(self, folder: Path | None = None, verify: bool = True) -> bool:
        return self.ensure_drew(folder, verify=verify)

    def ensure_drew(self, folder: Path | None = None, verify: bool = True) -> bool:
        """Load Drew's session. A miss is retried on the next call.

        A snapshot taken before the export exists restores ``_drew is None``.
        The following request tries again under the load lock, so the book
        does not 503 until a new snapshot.
        """
        self._ensure_locks()
        assert self._load_lock is not None
        with self._load_lock:
            if self._drew is not None:
                return True
            try:
                folder = folder or drew_onnx_dir()
                manifest = read_manifest(folder, verify=verify)
                self._packs[DREW_VOICE_ID] = np.load(folder / "drew.npy")
                self._drew = _session(folder / DREW_MODEL_FILE)
                self._drew_manifest = manifest
                # Two-stage graphs are present only on a fresh export. An
                # older manifest loads the single graph alone; a Prosody G
                # request then refuses in `speak` instead of dropping the
                # contour.
                files = manifest.get("files", {}) if isinstance(manifest, dict) else {}
                self._drew_pre = (
                    _session(folder / DREW_PRE_MODEL_FILE)
                    if DREW_PRE_MODEL_FILE in files
                    else None
                )
                self._drew_dec = (
                    _session(folder / DREW_DEC_MODEL_FILE)
                    if DREW_DEC_MODEL_FILE in files
                    else None
                )
                self._drew_error = None
                return True
            except Exception as err:  # missing export → caller decides
                self._drew = None
                self._drew_pre = None
                self._drew_dec = None
                self._drew_manifest = None
                self._drew_error = str(err)
                return False

    @property
    def drew_loaded(self) -> bool:
        return self._drew is not None

    @property
    def drew_error(self) -> str | None:
        return self._drew_error

    def load_arthur(self, folder: Path | None = None, verify: bool = True) -> bool:
        return self.ensure_arthur(folder, verify=verify)

    def ensure_arthur(self, folder: Path | None = None, verify: bool = True) -> bool:
        """Load Arthur's session. A miss is retried on the next call."""
        self._ensure_locks()
        assert self._load_lock is not None
        with self._load_lock:
            if self._arthur is not None:
                return True
            try:
                folder = folder or arthur_onnx_dir()
                manifest = read_manifest(folder, verify=verify)
                _require_arthur_export(manifest)
                self._packs[ARTHUR_VOICE_ID] = np.load(folder / "arthur.npy")
                self._arthur = _session(folder / "arthur.onnx")
                self._arthur_manifest = manifest
                self._arthur_error = None
                return True
            except Exception as err:
                self._arthur = None
                self._arthur_manifest = None
                self._arthur_error = str(err)
                return False

    @property
    def arthur_loaded(self) -> bool:
        return self._arthur is not None

    @property
    def arthur_error(self) -> str | None:
        return self._arthur_error

    def voice_prosody(self, voice: str) -> str | None:
        """Arthur's loaded ONNX manifest `prosody`, or None for other voices.

        A Track 8 export records `"prosody": "track8p"`. An older export omits
        the field or still says `"track8"`, and the HTTP layer then reports
        that value, so the worker refuses to store the take under `-t8p`.
        """
        if voice != ARTHUR_VOICE_ID:
            return None
        manifest = self._arthur_manifest or {}
        raw = manifest.get("prosody")
        if raw is None or raw == "":
            return None
        return str(raw)

    def voice_weights(self, voice: str) -> str | None:
        """Arthur's loaded ONNX manifest `weights`, or None for other voices.

        A stock export records `"weights": "kokoro-v1_0-denoised"`. A blend
        export is refused at load, so this is the proof the worker stores.
        """
        if voice != ARTHUR_VOICE_ID:
            return None
        manifest = self._arthur_manifest or {}
        raw = manifest.get("weights")
        if raw is None or raw == "":
            return None
        return str(raw)

    @property
    def arthur_prosody(self) -> str | None:
        return self.voice_prosody(ARTHUR_VOICE_ID)

    # ---- speech ----------------------------------------------------------
    def phoneme_runs(self, text: str, lang: str) -> list[tuple[str, str]]:
        self._ensure_locks()
        assert self._g2p_lock is not None
        with self._g2p_lock:
            _, tokens = self._g2p[lang](text)
            cover_empty_word_phonemes(tokens, self._g2p[lang], british=(lang == "b"))
        runs = []
        for graphemes, phonemes in iter_phoneme_runs(Tokenizer, tokens):
            if not phonemes:
                continue
            if len(phonemes) > PHONEME_CAP:
                raise OnnxEngineError(
                    f"phoneme run is {len(phonemes)}, over {PHONEME_CAP}; refusing to drop text"
                )
            runs.append((graphemes, phonemes))
        if not spoken_words_match(Tokenizer, tokens):
            raise OnnxEngineError("spoken text does not match the request")
        return runs

    def speak(self, text: str, voice: str = SOWELL_VOICE_ID, speed: float = 1.0, prosody: str | None = None):
        started = time.perf_counter()
        if prosody == "fujisaki-v1":
            if voice in STOCK_VOICES:
                # Fujisaki is Arthur-only. Heart and Walter render the
                # stock forward here and report no Fujisaki prosody.
                prosody = ""
            else:
                # The exported graph returns waveform and duration only. F0
                # is inside the graph, so this runtime cannot apply
                # Arthur's Fujisaki edit. Refusing keeps a stock take out
                # of the Fujisaki cache key. (Drew fujisaki-v1 is remapped
                # to G by the HTTP layer before it reaches this engine.)
                raise OnnxEngineError("prosody fujisaki-v1 needs KOKORO_RUNTIME=torch")
        cleaned = " ".join(prepare_kokoro_text(text).split())
        if not cleaned:
            raise OnnxEngineError("empty text")
        if len(cleaned) > MAX_CHARS:
            raise OnnxEngineError(f"{len(cleaned)} characters exceeds the {MAX_CHARS} cap")
        if self._stock is None:
            raise OnnxEngineError("runtime is not loaded")
        if voice == DREW_VOICE_ID:
            if not self.ensure_drew():
                raise OnnxEngineError(self._drew_error or "Drew ONNX export is not loaded")
            session, kokoro_speed, lang = self._drew, drew_speed(speed), "a"
        elif voice == ARTHUR_VOICE_ID:
            if not self.ensure_arthur():
                raise OnnxEngineError(self._arthur_error or "Arthur ONNX export is not loaded")
            session, kokoro_speed, lang = self._arthur, arthur_speed(speed), "b"
        elif voice in STOCK_VOICES:
            session, kokoro_speed = self._stock, 1.0
            lang = "a"
        else:
            raise OnnxEngineError(f"voice {voice!r} is not allowed")
        use_drew_g = voice == DREW_VOICE_ID and prosody == "G"
        if use_drew_g and (self._drew_pre is None or self._drew_dec is None):
            # Never fall back to the stock single-stage take: it has no G
            # contour, and storing it under the G cache key would replay it
            # as if the rules had run.
            raise OnnxEngineError(
                "Drew ONNX export lacks prosody G graphs; re-run export_drew_onnx"
            )
        pack = self._packs.get(voice)
        if pack is None:
            # The self-hosted server may run without Walter's private pack.
            # Say which voice is absent; never speak another one in its place.
            raise OnnxEngineError(
                f"{voice} is not loaded on this host (no {voice}.npy in the model directory)"
            )
        runs = self.phoneme_runs(cleaned, lang)
        # Same sentence plan as the torch engine: kinds come from the joined
        # graphemes, so a sentence split across runs keeps one declination
        # and the yes/no rise lands only on the run holding the terminator.
        plans = plan_chunks(runs) if use_drew_g else None
        pieces: list[np.ndarray] = []
        spoken: list[str] = []
        chunk_seconds: list[float] = []
        first_audio = 0.0
        render_started = time.perf_counter()
        names = [i.name for i in session.get_inputs()]
        pre_names = [i.name for i in self._drew_pre.get_inputs()] if use_drew_g else []
        dec_names = [i.name for i in self._drew_dec.get_inputs()] if use_drew_g else []
        for run_index, (graphemes, phonemes) in enumerate(runs):
            ids = [self._vocab[p] for p in phonemes if p in self._vocab]
            ids = [0, *ids, 0]
            style = np.asarray(pack[len(phonemes) - 1], dtype=np.float32).reshape(1, -1)
            ids_arr = np.asarray([ids], dtype=np.int64)
            speed_arr = np.asarray([kokoro_speed], dtype=np.float32)
            if use_drew_g:
                pre_out = self._drew_pre.run(
                    None,
                    {pre_names[0]: ids_arr, pre_names[1]: style, pre_names[2]: speed_arr},
                )
                asr, f0, n, s_dec, pred_dur = (
                    pre_out[0],
                    pre_out[1],
                    pre_out[2],
                    pre_out[3],
                    pre_out[4],
                )
                edited = edit_f0(
                    f0,
                    pred_dur,
                    self._vocab,
                    phonemes,
                    PROSODY_G,
                    plans[run_index] if plans is not None else (),
                )
                edited_f0 = np.ascontiguousarray(edited, dtype=np.float32).reshape(
                    np.asarray(f0).shape
                )
                out = self._drew_dec.run(
                    None,
                    {
                        dec_names[0]: np.asarray(asr, dtype=np.float32),
                        dec_names[1]: edited_f0,
                        dec_names[2]: np.asarray(n, dtype=np.float32),
                        dec_names[3]: np.asarray(s_dec, dtype=np.float32),
                    },
                )[0]
            else:
                out = session.run(
                    None,
                    {names[0]: ids_arr, names[1]: style, names[2]: speed_arr},
                )[0]
            audio = np.asarray(out, dtype=np.float32).reshape(-1)
            pieces.append(audio)
            spoken.append(graphemes)
            chunk_seconds.append(round(audio.size / SAMPLE_RATE, 4))
            if first_audio == 0.0:
                first_audio = time.perf_counter() - render_started
        if not pieces:
            raise OnnxEngineError("Kokoro returned no audio")
        joined = " ".join(spoken)
        audio = np.concatenate(pieces)
        if audio.size < SAMPLE_RATE // 10 or not bool(np.isfinite(audio).all()):
            raise OnnxEngineError("audio is empty or non-finite")
        elapsed = time.perf_counter() - started
        report = {
            "chars": len(cleaned),
            "samples": int(audio.size),
            "seconds": round(audio.size / SAMPLE_RATE, 3),
            "wallSeconds": round(elapsed, 3),
            "loadSeconds": 0.0,
            "firstAudioSeconds": round(first_audio, 3),
            "threads": onnx_threads(),
            "initCount": self.init_count,
            "initializedThisCall": False,
            "spokenWords": len(words(joined)),
            "voice": voice,
            "speed": kokoro_speed,
            "styleIndex": None,
            # Drew G on the two-stage export; stock otherwise. The worker
            # stamps this as `x-kokoro-prosody`, and a take without it is
            # not stored under the G cache key.
            "prosody": "G" if use_drew_g else None,
            # Track 8 proof comes from the loaded Arthur manifest, not from
            # this process's env. An older export omits it.
            "arthurProsody": self.voice_prosody(voice),
            "arthurWeights": self.voice_weights(voice),
            "runtime": "onnx",
            "chunkSeconds": chunk_seconds,
        }
        return wav_bytes(audio), report


def wav_bytes(audio: np.ndarray) -> bytes:
    """Same quantisation as ``engine._wav_bytes``: clamp, x32767, round."""
    pcm = np.round(np.clip(audio, -1.0, 1.0) * 32767.0).astype(np.int16)
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(SAMPLE_RATE)
        handle.writeframes(pcm.tobytes())
    return buffer.getvalue()
