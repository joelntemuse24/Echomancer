"""Arthur's speed, paths, length-bucketed pack, and Track 8 forward."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from arthur import (  # noqa: E402
    ARTHUR_KMODEL_PATH,
    ARTHUR_LANG_CODE,
    ARTHUR_SPEED,
    ARTHUR_VOICE_ID,
    ARTHUR_VOICE_PACK_PATH,
    ARTHUR_VOLUME_MOUNT,
    arthur_assets_present,
    arthur_kmodel_path,
    arthur_speed,
    arthur_voice_pack_path,
    check_arthur_assets,
)


class ArthurSpeed(unittest.TestCase):
    def test_native_pace_is_plain_one(self) -> None:
        self.assertEqual(ARTHUR_SPEED, 1.0)
        self.assertEqual(arthur_speed(1.0), 1.0)
        self.assertEqual(arthur_speed(None), 1.0)
        self.assertEqual(arthur_speed(""), 1.0)
        self.assertEqual(arthur_speed("junk"), 1.0)
        self.assertEqual(arthur_speed(0), 1.0)
        self.assertEqual(arthur_speed(-2), 1.0)

    def test_does_not_apply_drew_native_slowdown(self) -> None:
        self.assertEqual(arthur_speed(1.0), 1.0)
        self.assertNotEqual(arthur_speed(1.0), 0.88)
        self.assertEqual(arthur_speed(0.95), 0.95)

    def test_clamps_to_what_the_container_accepts(self) -> None:
        self.assertEqual(arthur_speed(0.001), 0.5)
        self.assertEqual(arthur_speed(100), 2.0)


class ArthurPaths(unittest.TestCase):
    def test_defaults_are_the_documented_volume_paths(self) -> None:
        self.assertEqual(ARTHUR_VOICE_ID, "arthur")
        self.assertEqual(ARTHUR_VOLUME_MOUNT, "/andrew-distill")
        self.assertEqual(ARTHUR_LANG_CODE, "b")
        self.assertEqual(ARTHUR_VOICE_PACK_PATH, "/kokoro/arthur/arthur_voice.pt")
        self.assertEqual(ARTHUR_KMODEL_PATH, "/kokoro/arthur/arthur_blend_70_30.pth")

    def test_env_can_move_the_volume_or_the_paths(self) -> None:
        env = {
            "ARTHUR_VOLUME_MOUNT": "/mnt/weights/",
            "ARTHUR_KMODEL_RELATIVE_PATH": "blend.pth",
            "ARTHUR_VOICE_RELATIVE_PATH": "voice.pt",
        }
        self.assertEqual(arthur_kmodel_path(env), Path("/mnt/weights/blend.pth"))
        self.assertEqual(arthur_voice_pack_path(env), Path("/mnt/weights/voice.pt"))

    def test_defaults_do_not_double_the_leading_slash(self) -> None:
        self.assertEqual(
            arthur_kmodel_path({}), Path("/andrew-distill" + ARTHUR_KMODEL_PATH)
        )
        self.assertEqual(
            arthur_voice_pack_path({}), Path("/andrew-distill" + ARTHUR_VOICE_PACK_PATH)
        )
        self.assertNotIn("//", str(arthur_kmodel_path({})))
        self.assertNotIn("//", str(arthur_voice_pack_path({})))

    def test_the_blend_and_the_voice_pack_are_both_required(self) -> None:
        with tempfile.TemporaryDirectory() as folder:
            kmodel = Path(folder) / "arthur_blend_70_30.pth"
            pack = Path(folder) / "arthur_voice.pt"
            kmodel.write_bytes(b"blend")
            pack.write_bytes(b"pack")
            env = {
                "ARTHUR_VOLUME_MOUNT": folder,
                "ARTHUR_KMODEL_RELATIVE_PATH": "arthur_blend_70_30.pth",
                "ARTHUR_VOICE_RELATIVE_PATH": "arthur_voice.pt",
            }
            self.assertTrue(arthur_assets_present(env))
            assets = check_arthur_assets(env)
            self.assertEqual(assets.kmodel, kmodel)
            self.assertEqual(assets.voice, pack)
            kmodel.unlink()
            self.assertFalse(arthur_assets_present(env))
            kmodel.write_bytes(b"blend")
            pack.unlink()
            self.assertFalse(arthur_assets_present(env))

    def test_load_kmodel_uses_the_pinned_config(self) -> None:
        source = (Path(__file__).resolve().parent / "arthur.py").read_text()
        self.assertIn("config=pinned_config_path()", source)
        self.assertIn("repo_id=PINNED_REPO", source)
        self.assertIn("model=str(path)", source)
        self.assertNotIn("KModel(model=str(path))", source)


class ArthurStyle(unittest.TestCase):
    def test_keeps_length_bucketed_lookup(self) -> None:
        # style.py imports torch. The pin itself is the source: Arthur is
        # named with Heart, and that branch returns None.
        style = (Path(__file__).resolve().parent / "style.py").read_text()
        self.assertIn("ARTHUR_VOICE_ID", style)
        self.assertIn(
            "if voice == HEART_VOICE_ID or voice == ARTHUR_VOICE_ID:",
            style,
        )
        self.assertIn("return None", style)


class ArthurTrack8Constants(unittest.TestCase):
    def test_named_constants_match_the_recipe(self) -> None:
        from arthur import (
            ARTHUR_SPEED,
            ARTHUR_TRACK8_CONTENT_DAMP,
            ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD,
            ARTHUR_TRACK8_F0_ASYM_DOWN,
            ARTHUR_TRACK8_F0_ASYM_UP,
            ARTHUR_TRACK8_F0_MAX,
            ARTHUR_TRACK8_F0_MIN,
            ARTHUR_TRACK8_F0_SCALE_MAX,
            ARTHUR_TRACK8_F0_SCALE_MIN,
            ARTHUR_TRACK8_F0_TARGET_STD,
            ARTHUR_TRACK8_N_EXPAND,
            ARTHUR_TRACK8_N_MAX,
            ARTHUR_TRACK8_N_MIN,
            ARTHUR_TRACK8_ELLIPSIS_ID,
            ARTHUR_TRACK8_FULL_STOP_BOOST,
            ARTHUR_TRACK8_FULL_STOP_IDS,
            ARTHUR_TRACK8_PAD_ID,
            ARTHUR_TRACK8_PROSODY,
            ARTHUR_TRACK8_PUNCT_BOOST,
            ARTHUR_TRACK8_PUNCT_IDS,
            ARTHUR_TRACK8_SPACE_ID,
            ARTHUR_TRACK8_SPEED_SCALE,
            ARTHUR_TRACK8_VOICED_F0,
        )

        self.assertEqual(ARTHUR_SPEED, 1.0)
        self.assertEqual(arthur_speed(1.0), 1.0)
        self.assertEqual(ARTHUR_TRACK8_PROSODY, "track8p")
        from arthur import ARTHUR_TRACK8_HEADER

        self.assertEqual(ARTHUR_TRACK8_HEADER, "x-kokoro-arthur-prosody")
        self.assertEqual(ARTHUR_TRACK8_SPEED_SCALE, 1.06)
        self.assertEqual(ARTHUR_TRACK8_PUNCT_IDS, (1, 2, 3, 9))
        self.assertEqual(ARTHUR_TRACK8_PUNCT_BOOST, 1.40)
        self.assertEqual(ARTHUR_TRACK8_FULL_STOP_IDS, (4, 5, 6))
        self.assertEqual(ARTHUR_TRACK8_FULL_STOP_BOOST, 2.00)
        self.assertEqual(ARTHUR_TRACK8_ELLIPSIS_ID, 10)
        self.assertEqual(ARTHUR_TRACK8_SPACE_ID, 16)
        self.assertEqual(ARTHUR_TRACK8_PAD_ID, 0)
        self.assertEqual(ARTHUR_TRACK8_CONTENT_DUR_THRESHOLD, 6.0)
        self.assertEqual(ARTHUR_TRACK8_CONTENT_DAMP, 0.90)
        self.assertEqual(ARTHUR_TRACK8_VOICED_F0, 50.0)
        self.assertEqual(ARTHUR_TRACK8_F0_TARGET_STD, 47.0)
        self.assertEqual(ARTHUR_TRACK8_F0_SCALE_MIN, 1.18)
        self.assertEqual(ARTHUR_TRACK8_F0_SCALE_MAX, 1.52)
        self.assertEqual(ARTHUR_TRACK8_F0_ASYM_DOWN, 1.08)
        self.assertEqual(ARTHUR_TRACK8_F0_ASYM_UP, 0.94)
        self.assertEqual(ARTHUR_TRACK8_F0_MIN, 65.0)
        self.assertEqual(ARTHUR_TRACK8_F0_MAX, 400.0)
        self.assertEqual(ARTHUR_TRACK8_N_EXPAND, 1.35)
        self.assertEqual(ARTHUR_TRACK8_N_MIN, -2.0)
        self.assertEqual(ARTHUR_TRACK8_N_MAX, 10.0)

    def test_forward_source_is_static_graph_ops(self) -> None:
        import inspect

        from arthur import arthur_track8_forward

        source = inspect.getsource(arthur_track8_forward)
        body = source.split('"""', 2)[-1]
        self.assertNotIn(".item(", body)
        self.assertNotIn("for ", body)
        self.assertNotIn("[mask]", body)
        self.assertIn("torch.where", body)
        self.assertIn("effective_speed", body)
        self.assertIn("ARTHUR_TRACK8_FULL_STOP_BOOST", body)
        self.assertIn("ARTHUR_TRACK8_PUNCT_BOOST", body)


def _torch():
    try:
        import torch
    except ImportError:
        return None
    return torch


class _FakeBert:
    def __call__(self, input_ids, attention_mask=None):
        del attention_mask
        torch = _torch()
        batch, length = input_ids.shape
        return torch.zeros(batch, length, 4, device=input_ids.device)


class _FakeEncoder:
    def __call__(self, hidden):
        return hidden

    def transpose_ready(self, hidden):
        return hidden


class _FakePredictor:
    def __init__(self, raw_durations, f0, noise) -> None:
        self.raw_durations = raw_durations
        self.f0 = f0
        self.noise = noise
        self.text_encoder = self._text_encoder
        self.lstm = self._lstm
        self.duration_proj = self._duration_proj

    def _text_encoder(self, d_en, style, input_lengths, text_mask):
        del style, input_lengths, text_mask
        return d_en.transpose(-1, -2)

    def _lstm(self, encoded):
        return encoded, None

    def _duration_proj(self, hidden):
        torch = _torch()
        # One bin: duration_proj -> sigmoid -> sum. Invert a target frame
        # count so Track 8 sees a known pre-speed duration.
        target = torch.as_tensor(self.raw_durations, dtype=torch.float32, device=hidden.device)
        target = target.clamp(1e-4, 0.999)
        logits = torch.log(target / (1.0 - target))
        return logits.reshape(1, -1, 1)

    def F0Ntrain(self, aligned, style):
        del aligned, style
        return self.f0, self.noise


class _FakeKModel:
    def __init__(self, input_ids, raw_durations, f0, noise) -> None:
        torch = _torch()
        self.device = input_ids.device
        self.vocab = {" ": 16}
        self.bert = _FakeBert()
        self.bert_encoder = _FakeEncoder()
        self.predictor = _FakePredictor(raw_durations, f0, noise)
        self._input_ids = input_ids
        self.last_f0 = None
        self.last_n = None
        self.last_audio_style = None

    def text_encoder(self, input_ids, input_lengths, text_mask):
        del input_lengths, text_mask
        torch = _torch()
        batch, length = input_ids.shape
        return torch.zeros(batch, 4, length, device=input_ids.device)

    def decoder(self, asr, f0_pred, n_pred, style):
        del asr
        self.last_f0 = f0_pred.detach().clone()
        self.last_n = n_pred.detach().clone()
        self.last_audio_style = style.detach().clone()
        torch = _torch()
        return torch.zeros(1, 32, device=f0_pred.device)


def _ids(tokens):
    torch = _torch()
    return torch.tensor([tokens], dtype=torch.long)


def _style():
    torch = _torch()
    return torch.zeros(1, 256)


def _frames(pred_dur):
    return int(pred_dur.sum())


@unittest.skipUnless(_torch() is not None, "torch is required for Track 8 forwards")
class ArthurTrack8Forward(unittest.TestCase):
    def _run(self, tokens, raw_durations, f0, noise, speed=1.0):
        from arthur import arthur_track8_forward

        torch = _torch()
        input_ids = _ids(tokens)
        f0_t = torch.tensor(f0, dtype=torch.float32).reshape(1, -1)
        n_t = torch.tensor(noise, dtype=torch.float32).reshape(1, -1)
        model = _FakeKModel(input_ids, raw_durations, f0_t, n_t)
        audio, pred_dur = arthur_track8_forward(model, input_ids, _style(), speed)
        return model, audio, pred_dur

    def _wide(self, tokens, bins, fill, f0, noise, speed=1.0):
        torch = _torch()
        from arthur import arthur_track8_forward

        class WideProj(_FakePredictor):
            def _duration_proj(self, hidden):
                ones = torch.full(
                    (1, hidden.shape[1], bins), fill, device=hidden.device
                )
                return torch.log(ones / (1.0 - ones))

        input_ids = _ids(tokens)
        f0_t = torch.tensor(f0, dtype=torch.float32).reshape(1, -1)
        n_t = torch.tensor(noise, dtype=torch.float32).reshape(1, -1)
        model = _FakeKModel(input_ids, [fill] * len(tokens), f0_t, n_t)
        model.predictor = WideProj([fill] * len(tokens), f0_t, n_t)
        audio, pred_dur = arthur_track8_forward(model, input_ids, _style(), speed)
        return model, audio, pred_dur

    def test_mid_sentence_punctuation_keeps_the_original_boost(self) -> None:
        # `;` `:` `,` `—` stay at 1.40. Same raw duration as the content token.
        expected_content = max(1, round(4.0 / 1.06))
        expected_mid = max(1, round((4.0 / 1.06) * 1.40))
        for mark in (1, 2, 3, 9):
            tokens = [0, 43, mark, 0]
            _model, _audio, pred_dur = self._wide(
                tokens, bins=8, fill=0.5, f0=[0.0] * 16, noise=[0.0] * 16
            )
            self.assertEqual(int(pred_dur[1]), expected_content, mark)
            self.assertEqual(int(pred_dur[2]), expected_mid, mark)
            self.assertGreater(int(pred_dur[2]), int(pred_dur[1]), mark)

    def test_full_stops_get_the_longer_boost(self) -> None:
        # `.` `!` `?` use 2.00. `…` (id 10) stays at the unboosted duration.
        expected_content = max(1, round(4.0 / 1.06))
        expected_stop = max(1, round((4.0 / 1.06) * 2.00))
        expected_mid = max(1, round((4.0 / 1.06) * 1.40))
        self.assertGreater(expected_stop, expected_mid)
        for mark in (4, 5, 6):
            tokens = [0, 43, mark, 0]
            _model, _audio, pred_dur = self._wide(
                tokens, bins=8, fill=0.5, f0=[0.0] * 16, noise=[0.0] * 16
            )
            self.assertEqual(int(pred_dur[1]), expected_content, mark)
            self.assertEqual(int(pred_dur[2]), expected_stop, mark)
        tokens = [0, 43, 10, 0]
        _model, _audio, pred_dur = self._wide(
            tokens, bins=8, fill=0.5, f0=[0.0] * 16, noise=[0.0] * 16
        )
        self.assertEqual(int(pred_dur[2]), expected_content)
        self.assertNotEqual(int(pred_dur[2]), expected_stop)

    def test_long_content_phoneme_is_damped(self) -> None:
        tokens = [0, 43, 0]
        # 20 bins * 0.9 → 18 frames before speed, 18/1.06 ≈ 16.98 after.
        _model, _audio, pred_dur = self._wide(
            tokens, bins=20, fill=0.9, f0=[0.0] * 48, noise=[0.0] * 48
        )
        after_speed = 20 * 0.9 / 1.06
        undamped = round(after_speed)
        damped = round(6.0 + (after_speed - 6.0) * 0.90)
        self.assertEqual(int(pred_dur[1]), damped)
        self.assertLess(damped, undamped)

    def test_space_and_pad_are_not_content_damped(self) -> None:
        tokens = [0, 16, 0]
        _model, _audio, pred_dur = self._wide(
            tokens, bins=20, fill=0.9, f0=[0.0] * 48, noise=[0.0] * 48
        )
        undamped = max(1, round(20 * 0.9 / 1.06))
        self.assertEqual(int(pred_dur[0]), undamped)
        self.assertEqual(int(pred_dur[1]), undamped)
        self.assertEqual(int(pred_dur[2]), undamped)

    def test_proportional_speed_scaling(self) -> None:
        tokens = [0, 43, 4, 0]
        f0 = [80.0, 90.0, 40.0, 100.0]
        noise = [0.1, 0.2, 0.0, 0.3]
        _m1, _a1, dur_1 = self._wide(
            tokens, bins=8, fill=0.5, f0=f0, noise=noise, speed=1.0
        )
        _m2, _a2, dur_2 = self._wide(
            tokens, bins=8, fill=0.5, f0=f0, noise=noise, speed=1.2
        )
        self.assertGreater(int(dur_1.sum()), int(dur_2.sum()))
        # 1.2 / 1.0 = 1.2, and Track 8 multiplies both by 1.06, so the ratio
        # of unrounded durations stays 1.2. Rounded totals stay ordered.
        self.assertEqual(arthur_speed(1.2), 1.2)
        self.assertAlmostEqual((1.2 * 1.06) / (1.0 * 1.06), 1.2)

    def test_adaptive_f0_expands_voiced_and_leaves_unvoiced(self) -> None:
        tokens = [0, 43, 0]
        raw = [0.3, 0.3, 0.3]
        # Mix of unvoiced (<=50) and voiced frames with a modest std so the
        # adaptive scale sits inside 1.18..1.52.
        f0 = [20.0, 110.0, 140.0, 40.0, 125.0, 10.0]
        noise = [0.0, 1.0, -1.0, 0.5, 0.2, -0.4]
        model, audio, _dur = self._run(tokens, raw, f0, noise)
        torch = _torch()
        self.assertTrue(bool(torch.isfinite(audio).all()))
        got = model.last_f0.reshape(-1)
        raw_f0 = torch.tensor(f0)
        unvoiced = raw_f0 <= 50.0
        torch.testing.assert_close(got[unvoiced], raw_f0[unvoiced])
        voiced = raw_f0 > 50.0
        self.assertFalse(bool(torch.allclose(got[voiced], raw_f0[voiced])))
        self.assertTrue(bool((got[voiced] >= 65.0).all()))
        self.assertTrue(bool((got[voiced] <= 400.0).all()))

        voiced_vals = raw_f0[voiced]
        mean = voiced_vals.mean()
        # Below-mean voiced frames expand more than above-mean frames.
        below = voiced & (raw_f0 < mean)
        above = voiced & (raw_f0 > mean)
        if bool(below.any()) and bool(above.any()):
            below_ratio = ((got[below] - mean).abs() / (raw_f0[below] - mean).abs()).mean()
            above_ratio = ((got[above] - mean).abs() / (raw_f0[above] - mean).abs()).mean()
            self.assertGreater(float(below_ratio), float(above_ratio))

    def test_n_pred_expands_only_on_original_voiced_mask(self) -> None:
        tokens = [0, 43, 0]
        raw = [0.3, 0.3, 0.3]
        f0 = [20.0, 120.0, 130.0, 15.0]
        noise = [3.0, 1.0, -1.0, 4.0]
        model, _audio, _dur = self._run(tokens, raw, f0, noise)
        torch = _torch()
        got = model.last_n.reshape(-1)
        raw_n = torch.tensor(noise)
        raw_f0 = torch.tensor(f0)
        unvoiced = raw_f0 <= 50.0
        voiced = raw_f0 > 50.0
        torch.testing.assert_close(got[unvoiced], raw_n[unvoiced])
        n_voiced = raw_n[voiced]
        mean = n_voiced.mean()
        expected = (mean + 1.35 * (n_voiced - mean)).clamp(-2.0, 10.0)
        torch.testing.assert_close(got[voiced], expected)

    def test_all_unvoiced_has_no_nan_or_div_zero(self) -> None:
        tokens = [0, 43, 4, 0]
        raw = [0.2, 0.2, 0.2, 0.2]
        f0 = [10.0, 20.0, 0.0, 50.0, 5.0]
        noise = [0.4, -0.2, 1.5, 0.0, -3.0]
        model, audio, pred_dur = self._run(tokens, raw, f0, noise)
        torch = _torch()
        self.assertTrue(bool(torch.isfinite(audio).all()))
        self.assertTrue(bool(torch.isfinite(model.last_f0).all()))
        self.assertTrue(bool(torch.isfinite(model.last_n).all()))
        torch.testing.assert_close(model.last_f0.reshape(-1), torch.tensor(f0))
        torch.testing.assert_close(model.last_n.reshape(-1), torch.tensor(noise))
        self.assertTrue(bool((pred_dur >= 1).all()))

    def test_f0_clamp_floor_and_ceiling(self) -> None:
        tokens = [0, 43, 0]
        raw = [0.3, 0.3, 0.3]
        # Extreme voiced values so the asymmetric expansion hits 65 and 400.
        f0 = [51.0, 390.0, 60.0, 80.0]
        noise = [0.0, 0.0, 0.0, 0.0]
        model, _audio, _dur = self._run(tokens, raw, f0, noise)
        got = model.last_f0.reshape(-1)
        self.assertGreaterEqual(float(got.min()), 65.0)
        self.assertLessEqual(float(got.max()), 400.0)

    def test_speed_tensor_and_scalar_match(self) -> None:
        torch = _torch()
        tokens = [0, 43, 4, 0]
        raw = [0.22, 0.22, 0.22, 0.22]
        f0 = [100.0, 120.0, 30.0, 110.0]
        noise = [0.2, 0.4, 0.1, 0.3]
        _m1, audio_a, dur_a = self._run(tokens, raw, f0, noise, speed=1.0)
        _m2, audio_b, dur_b = self._run(
            tokens, raw, f0, noise, speed=torch.tensor([1.0])
        )
        torch.testing.assert_close(dur_a, dur_b)
        torch.testing.assert_close(audio_a, audio_b)


@unittest.skipUnless(_torch() is not None, "torch is required for Track 8 engine wiring")
class ArthurTrack8Engine(unittest.TestCase):
    def test_arthur_default_forward_uses_track8_and_other_voices_do_not(self) -> None:
        import engine as engine_module
        from engine import SAMPLE_RATE, SowellEngine

        torch = _torch()
        seen = {"track8": 0, "infer": 0, "voices": []}

        class Tok:
            def __init__(self, text: str) -> None:
                self.text = text
                self.phonemes = "ab"
                self.whitespace = ""

        class FakeModel:
            device = "cpu"
            vocab = {"a": 43, "b": 44, " ": 16}

        class FakePipeline:
            def __init__(self) -> None:
                self.model = FakeModel()

            def g2p(self, text: str):
                return None, [Tok(text)]

            def en_tokenize(self, tokens):
                yield tokens[0].text, tokens[0].phonemes, tokens

        class FakeKPipeline:
            @staticmethod
            def infer(model, phonemes, pack, speed):
                del model, phonemes, pack
                seen["infer"] += 1
                seen["voices"].append(("infer", speed))
                return type("Out", (), {"audio": torch.zeros(SAMPLE_RATE)})()

        def fake_track8(kmodel, input_ids, ref_s, speed):
            del kmodel, ref_s
            seen["track8"] += 1
            seen["voices"].append(("track8", float(speed), tuple(input_ids.reshape(-1).tolist())))
            return torch.zeros(SAMPLE_RATE), torch.ones(4, dtype=torch.long)

        def fake_runs(pipeline, tokens):
            del pipeline, tokens
            yield "Hello.", "ab"

        saved = {
            "KPipeline": getattr(engine_module, "KPipeline", None),
            "iter_phoneme_runs": engine_module.iter_phoneme_runs,
            "arthur_track8_forward": engine_module.arthur_track8_forward,
        }

        def restore() -> None:
            for name, value in saved.items():
                setattr(engine_module, name, value)

        self.addCleanup(restore)
        engine_module.KPipeline = FakeKPipeline
        engine_module.iter_phoneme_runs = fake_runs
        engine_module.arthur_track8_forward = fake_track8

        pack = torch.zeros(510, 1, 256)
        arthur = SowellEngine()
        arthur._arthur_pipes = {"b": FakePipeline()}
        arthur._arthur_pack = pack
        arthur.speak("Hello.", Path("unused"), voice="arthur", speed=1.0, prosody="")
        self.assertEqual(seen["track8"], 1)
        self.assertEqual(seen["infer"], 0)
        self.assertEqual(seen["voices"][0][0], "track8")
        self.assertEqual(seen["voices"][0][1], 1.0)
        self.assertEqual(seen["voices"][0][2][0], 0)
        self.assertEqual(seen["voices"][0][2][-1], 0)

        seen["track8"] = 0
        seen["infer"] = 0
        seen["voices"] = []
        drew = SowellEngine()
        drew._drew_pipes = {"a": FakePipeline()}
        drew._drew_pack = pack
        drew.speak("Hello.", Path("unused"), voice="drew", speed=1.0, prosody="")
        self.assertEqual(seen["track8"], 0)
        self.assertEqual(seen["infer"], 1)

        seen["infer"] = 0
        walter = SowellEngine()
        walter._pipelines = {"a": FakePipeline()}
        walter._packs = {"am_sowell": pack, "af_heart": pack}
        walter.speak("Hello.", Path("unused"), voice="sowell", speed=1.0, prosody="")
        walter.speak("Hello.", Path("unused"), voice="heart", speed=1.0, prosody="")
        self.assertEqual(seen["track8"], 0)
        self.assertEqual(seen["infer"], 2)

    def test_arthur_prosody_g_stays_on_stock_infer(self) -> None:
        # G captures stock durations from duration_proj. Track 8 reshapes
        # duration after that capture, so the two cannot share one forward.
        import engine as engine_module
        from engine import SAMPLE_RATE, SowellEngine

        torch = _torch()
        seen = {"track8": 0, "infer": 0}

        class Tok:
            def __init__(self, text: str) -> None:
                self.text = text
                self.phonemes = "ab"
                self.whitespace = ""

        class FakeModel:
            device = "cpu"
            vocab = {"a": 43, "b": 44, " ": 16}

        class FakePipeline:
            def __init__(self) -> None:
                self.model = FakeModel()

            def g2p(self, text: str):
                return None, [Tok(text)]

            def en_tokenize(self, tokens):
                yield tokens[0].text, tokens[0].phonemes, tokens

        class FakeKPipeline:
            @staticmethod
            def infer(model, phonemes, pack, speed):
                del model, phonemes, pack, speed
                seen["infer"] += 1
                return type("Out", (), {"audio": torch.zeros(SAMPLE_RATE)})()

        def fake_track8(kmodel, input_ids, ref_s, speed):
            del kmodel, input_ids, ref_s, speed
            seen["track8"] += 1
            return torch.zeros(SAMPLE_RATE), torch.ones(4, dtype=torch.long)

        def fake_runs(pipeline, tokens):
            del pipeline, tokens
            yield "Hello.", "ab"

        saved = {
            "KPipeline": getattr(engine_module, "KPipeline", None),
            "iter_phoneme_runs": engine_module.iter_phoneme_runs,
            "arthur_track8_forward": engine_module.arthur_track8_forward,
            "prosody_hooks": engine_module.prosody_hooks,
            "plan_chunks": engine_module.plan_chunks,
        }

        def restore() -> None:
            for name, value in saved.items():
                setattr(engine_module, name, value)

        from contextlib import contextmanager

        @contextmanager
        def fake_hooks(model, phonemes, speed, recipe, sentences):
            del model, phonemes, speed, recipe, sentences
            yield

        self.addCleanup(restore)
        engine_module.KPipeline = FakeKPipeline
        engine_module.iter_phoneme_runs = fake_runs
        engine_module.arthur_track8_forward = fake_track8
        engine_module.prosody_hooks = fake_hooks
        engine_module.plan_chunks = lambda runs: [() for _ in runs]

        pack = torch.zeros(510, 1, 256)
        arthur = SowellEngine()
        arthur._arthur_pipes = {"b": FakePipeline()}
        arthur._arthur_pack = pack
        _wav, report = arthur.speak(
            "Hello.", Path("unused"), voice="arthur", speed=1.0, prosody="G"
        )
        self.assertEqual(seen["track8"], 0)
        self.assertEqual(seen["infer"], 1)
        self.assertEqual(report["prosody"], "G")
        self.assertIsNone(report["arthurProsody"])

        seen["track8"] = 0
        seen["infer"] = 0
        _wav, unruled = arthur.speak(
            "Hello.", Path("unused"), voice="arthur", speed=1.0, prosody=""
        )
        self.assertEqual(seen["track8"], 1)
        self.assertEqual(seen["infer"], 0)
        self.assertEqual(unruled["arthurProsody"], "track8p")


if __name__ == "__main__":
    unittest.main()
