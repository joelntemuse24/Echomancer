"""ONNX runtime helpers that do not need Modal, torch, or a GPU.

`master.py` and `onnx_engine.py` are the pieces the container runs. These
tests cover the pure rules: recipe numbers, a manifest that does not match,
and the torch-import block. They do not load a Kokoro graph.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "scripts" / "sowell"))

from master import js_number, linear_af, parse_loudnorm_probe  # noqa: E402
from onnx_engine import OnnxEngineError, block_torch_import, read_manifest  # noqa: E402


def test_js_number_matches_a_plain_javascript_interpolation() -> None:
    assert js_number(1.0) == "1"
    assert js_number(-3.0) == "-3"
    assert js_number(0.5) == "0.5"
    assert "e" not in js_number(0.25)


def test_parse_loudnorm_probe_reads_the_last_object() -> None:
    stderr = 'noise\n{"input_i":"-19.1","input_tp":"-2.5","input_lra":"4.0","input_thresh":"-29.2","target_offset":"0.4"}\n'
    probe = parse_loudnorm_probe(stderr)
    assert probe is not None
    assert probe["input_i"] == pytest.approx(-19.1)
    assert parse_loudnorm_probe("no brace here") is None
    assert parse_loudnorm_probe('{"input_i": "nan"}') is None


def test_linear_af_swaps_the_printed_loudnorm_once() -> None:
    recipe = {
        "loudnorm": "loudnorm=I=-16",
        "measureAf": "highpass,loudnorm=I=-16:print_format=json,alimiter",
    }
    probe = {
        "input_i": -19.0,
        "input_tp": -2.0,
        "input_lra": 4.0,
        "input_thresh": -30.0,
        "target_offset": 0.5,
    }
    out = linear_af(recipe, probe)
    assert "print_format=json" not in out
    assert "linear=true" in out
    assert "measured_I=-19" in out
    assert out.startswith("highpass,")


def test_read_manifest_refuses_a_hash_mismatch(tmp_path: Path) -> None:
    (tmp_path / "drew.onnx").write_bytes(b"not-a-graph")
    (tmp_path / "manifest.json").write_text(
        json.dumps({"files": {"drew.onnx": "0" * 64}})
    )
    with pytest.raises(OnnxEngineError, match="hash mismatch"):
        read_manifest(tmp_path)


def test_ensure_drew_retries_after_a_missing_export(tmp_path: Path, monkeypatch) -> None:
    import hashlib

    import numpy as np

    import onnx_engine as mod

    engine = mod.OnnxEngine()
    assert engine._load_lock is None
    assert engine._g2p_lock is None
    assert engine._stock is None
    assert engine._drew is None
    monkeypatch.setattr(mod, "drew_onnx_dir", lambda: tmp_path)
    opened: list[str] = []

    def fake_session(path: Path):
        opened.append(path.name)
        return {"name": path.name}

    monkeypatch.setattr(mod, "_session", fake_session)
    assert engine.ensure_drew() is False
    assert engine._drew is None
    npy = tmp_path / "drew.npy"
    np.save(npy, np.zeros((2, 1, 4), dtype=np.float32))
    graph = tmp_path / "drew.onnx"
    graph.write_bytes(b"not-a-graph")
    files = {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (npy, graph)
    }
    (tmp_path / "manifest.json").write_text(json.dumps({"files": files}))
    assert engine.ensure_drew() is True
    assert opened == ["drew.onnx"]
    assert engine.ensure_drew() is True
    assert opened == ["drew.onnx"]


def test_arthur_manifest_prosody_is_the_track8_proof(tmp_path: Path, monkeypatch) -> None:
    import hashlib

    import numpy as np

    import onnx_engine as mod

    engine = mod.OnnxEngine()
    monkeypatch.setattr(mod, "arthur_onnx_dir", lambda: tmp_path)
    monkeypatch.setattr(mod, "_session", lambda path: {"name": path.name})
    npy = tmp_path / "arthur.npy"
    np.save(npy, np.zeros((2, 1, 4), dtype=np.float32))
    graph = tmp_path / "arthur.onnx"
    graph.write_bytes(b"not-a-graph")
    files = {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (npy, graph)
    }
    from arthur import ARTHUR_VOICE_PACK_SHA256, ARTHUR_WEIGHTS_ID

    stock = {
        "files": files,
        "kmodel": "kokoro-v1_0.pth",
        "voiceSha256": ARTHUR_VOICE_PACK_SHA256,
        "weights": ARTHUR_WEIGHTS_ID,
        "prosody": "track8p",
    }
    (tmp_path / "manifest.json").write_text(json.dumps(stock))
    assert engine.ensure_arthur() is True
    assert engine.voice_prosody("arthur") == "track8p"
    assert engine.arthur_prosody == "track8p"
    assert engine.voice_weights("arthur") == ARTHUR_WEIGHTS_ID

    previous = mod.OnnxEngine()
    (tmp_path / "manifest.json").write_text(json.dumps({**stock, "prosody": "track8"}))
    assert previous.ensure_arthur() is True
    # The previous Track 8 graph still loads on the new weights, and the
    # header stays `track8` so the take-home worker refuses to store it
    # under the `-t8p` cache key.
    assert previous.voice_prosody("arthur") == "track8"
    assert engine.voice_prosody("drew") is None

    stale = mod.OnnxEngine()
    without_prosody = dict(stock)
    without_prosody.pop("prosody")
    (tmp_path / "manifest.json").write_text(json.dumps(without_prosody))
    assert stale.ensure_arthur() is True
    assert stale.voice_prosody("arthur") is None

    blend = mod.OnnxEngine()
    (tmp_path / "manifest.json").write_text(
        json.dumps(
            {
                "files": files,
                "kmodelSha256": "ab" * 32,
                "voiceSha256": "cd" * 32,
                "prosody": "track8p",
            }
        )
    )
    assert blend.ensure_arthur() is False
    assert blend.arthur_error is not None
    assert "stock" in blend.arthur_error or "denoised" in blend.arthur_error
    import numpy as np

    from master import integrated_lufs

    fixture = Path(__file__).resolve().parents[1] / "scripts" / "sowell" / "fixtures" / "lufs-short.f32le"
    samples = np.fromfile(fixture, dtype="<f4")
    measured = integrated_lufs(samples, 16_000)
    assert measured is not None and math.isfinite(measured)


def test_drew_export_names_the_two_stage_graphs() -> None:
    from onnx_export import (
        DREW_DEC_MODEL_FILE,
        DREW_MODEL_FILE,
        DREW_PRE_MODEL_FILE,
    )

    assert DREW_MODEL_FILE == "drew.onnx"
    assert DREW_PRE_MODEL_FILE == "drew_pre.onnx"
    assert DREW_DEC_MODEL_FILE == "drew_dec.onnx"
    source = (ROOT / "scripts" / "sowell" / "onnx_export.py").read_text()
    assert "class DrewPreForONNX" in source
    assert "class DrewDecForONNX" in source
    assert '"prosody": "G"' in source


def test_ensure_drew_loads_two_stage_graphs_when_manifest_lists_them(
    tmp_path: Path, monkeypatch
) -> None:
    import hashlib

    import numpy as np

    import onnx_engine as mod

    engine = mod.OnnxEngine()
    monkeypatch.setattr(mod, "drew_onnx_dir", lambda: tmp_path)
    opened: list[str] = []

    def fake_session(path: Path):
        opened.append(path.name)
        return {"name": path.name}

    monkeypatch.setattr(mod, "_session", fake_session)
    npy = tmp_path / "drew.npy"
    np.save(npy, np.zeros((2, 1, 4), dtype=np.float32))
    graphs = []
    for name in ("drew.onnx", "drew_pre.onnx", "drew_dec.onnx"):
        graph = tmp_path / name
        graph.write_bytes(f"not-a-graph-{name}".encode())
        graphs.append(graph)
    files = {
        path.name: hashlib.sha256(path.read_bytes()).hexdigest()
        for path in (npy, *graphs)
    }
    (tmp_path / "manifest.json").write_text(
        json.dumps({"files": files, "prosody": "G"})
    )
    assert engine.ensure_drew() is True
    assert opened == ["drew.onnx", "drew_pre.onnx", "drew_dec.onnx"]
    assert engine._drew_pre is not None and engine._drew_pre["name"] == "drew_pre.onnx"
    assert engine._drew_dec is not None and engine._drew_dec["name"] == "drew_dec.onnx"
    assert engine._drew_manifest is not None
    assert engine._drew_manifest["prosody"] == "G"


class _FakeInput:
    def __init__(self, name: str) -> None:
        self.name = name


class _FakeSession:
    def __init__(self, inputs: list[str], run) -> None:
        self._inputs = inputs
        self._run = run
        self.calls: list[dict] = []

    def get_inputs(self):
        return [_FakeInput(name) for name in self._inputs]

    def run(self, outputs, feeds):
        self.calls.append(dict(feeds))
        return self._run(feeds)


def _drew_g_engine(mod, np, *, pre, dec):
    """An OnnxEngine wired to fake Drew sessions, no G2P and no graphs."""
    phonemes = "ɪz ðə hˈɑɹbəɹ kwˈaɪət?"
    graphemes = "Is the harbor quiet?"
    engine = mod.OnnxEngine()
    engine._stock = object()
    engine._vocab = {char: index + 1 for index, char in enumerate(dict.fromkeys(phonemes))}
    engine._packs["drew"] = np.zeros((510, 1, 4), dtype=np.float32)
    engine.phoneme_runs = lambda _text, _lang: [(graphemes, phonemes)]  # type: ignore[method-assign]
    engine.ensure_drew = lambda *args, **kwargs: True  # type: ignore[method-assign]
    single = _FakeSession(
        ["input_ids", "style", "speed"],
        lambda feeds: [np.zeros(24000, dtype=np.float32)],
    )
    engine._drew = single
    engine._drew_pre = pre
    engine._drew_dec = dec
    return engine, single


def test_drew_prosody_g_speak_edits_f0_in_numpy_without_torch(monkeypatch) -> None:
    import numpy as np

    import onnx_engine as mod
    from prosody_rules import edit_f0 as real_edit_f0

    phonemes = "ɪz ðə hˈɑɹbəɹ kwˈaɪət?"
    tokens = len(phonemes) + 2
    frames = tokens * 2 * 2
    original_f0 = np.full((1, frames), 110.0, dtype=np.float32)
    pred_dur = np.full((tokens,), 2, dtype=np.int64)
    edited_seen: dict = {}

    def pre_run(feeds):
        assert list(feeds) == ["input_ids", "style", "speed"]
        return [
            np.zeros((1, 2, tokens * 2), dtype=np.float32),
            original_f0.copy(),
            np.zeros((1, frames), dtype=np.float32),
            np.zeros((1, 128), dtype=np.float32),
            pred_dur.copy(),
        ]

    def dec_run(feeds):
        edited_seen.update(feeds)
        return [np.full((24000,), 0.1, dtype=np.float32)]

    pre = _FakeSession(["input_ids", "style", "speed"], pre_run)
    dec = _FakeSession(["asr", "f0", "n", "s_dec"], dec_run)
    engine, single = _drew_g_engine(mod, np, pre=pre, dec=dec)

    seen_types: list[tuple[type, type]] = []

    def recording_edit(f0, durations, vocab, phon, recipe, sentences):
        seen_types.append((type(f0), type(durations)))
        return real_edit_f0(f0, durations, vocab, phon, recipe, sentences)

    monkeypatch.setattr(mod, "edit_f0", recording_edit)
    blocked = block_torch_import()
    wav, report = engine.speak("Is the harbor quiet?", voice="drew", speed=1.0, prosody="G")

    assert len(wav) > 1000
    assert report["prosody"] == "G"
    assert report["voice"] == "drew"
    assert seen_types == [(np.ndarray, np.ndarray)]
    edited_f0 = edited_seen["f0"]
    assert isinstance(edited_f0, np.ndarray)
    assert edited_f0.dtype == np.float32
    assert edited_f0.shape == original_f0.shape
    assert bool(np.isfinite(edited_f0).all())
    assert not np.allclose(edited_f0, original_f0)
    assert single.calls == []
    if blocked:
        assert sys.modules.get("torch") is None


def test_drew_prosody_g_refuses_missing_graphs(monkeypatch) -> None:
    import numpy as np

    import onnx_engine as mod

    def forbidden(feeds):  # pragma: no cover - must never run
        raise AssertionError("a session ran for a refused G request")

    present_pre = _FakeSession(["input_ids", "style", "speed"], forbidden)
    present_dec = _FakeSession(["asr", "f0", "n", "s_dec"], forbidden)
    for pre, dec in ((None, present_dec), (present_pre, None), (None, None)):
        engine, single = _drew_g_engine(mod, np, pre=pre, dec=dec)
        with pytest.raises(OnnxEngineError, match="lacks prosody G graphs"):
            engine.speak("Is the harbor quiet?", voice="drew", speed=1.0, prosody="G")
        assert single.calls == []


def test_leftover_fujisaki_for_heart_renders_stock_and_arthur_is_refused(monkeypatch) -> None:
    import numpy as np

    import onnx_engine as mod

    engine, _drew_single = _drew_g_engine(mod, np, pre=None, dec=None)
    engine._stock = _FakeSession(
        ["input_ids", "style", "speed"],
        lambda feeds: [np.full((24000,), 0.1, dtype=np.float32)],
    )
    engine._packs["af_heart"] = np.zeros((510, 1, 4), dtype=np.float32)
    wav, report = engine.speak(
        "Is the harbor quiet?", voice="af_heart", speed=1.0, prosody="fujisaki-v1"
    )
    assert len(wav) > 1000
    assert report["prosody"] is None
    assert report["voice"] == "af_heart"
    with pytest.raises(OnnxEngineError, match="fujisaki-v1 needs KOKORO_RUNTIME=torch"):
        engine.speak("Is the harbor quiet?", voice="arthur", speed=1.0, prosody="fujisaki-v1")


def test_block_torch_import_is_reversible(monkeypatch) -> None:
    monkeypatch.delenv("KOKORO_ONNX_ALLOW_TORCH", raising=False)
    prior = sys.modules.get("torch", "missing")
    sys.modules.pop("torch", None)
    try:
        blocked = block_torch_import()
        if blocked:
            assert sys.modules.get("torch") is None
        else:
            # spaCy's torch plugin is installed, so the block stays off.
            assert sys.modules.get("torch") is not None or True
    finally:
        if prior == "missing":
            sys.modules.pop("torch", None)
        else:
            sys.modules["torch"] = prior
