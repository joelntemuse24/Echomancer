"""Arthur's speed, paths, and length-bucketed pack. No torch model load."""

from __future__ import annotations

import sys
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
    arthur_kmodel_path,
    arthur_speed,
    arthur_voice_pack_path,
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
        self.assertEqual(ARTHUR_KMODEL_PATH, "/kokoro/arthur/arthur_kmodel.pth")
        self.assertEqual(ARTHUR_VOICE_PACK_PATH, "/kokoro/arthur/arthur_voice.pt")

    def test_env_can_move_the_volume_or_the_paths(self) -> None:
        env = {
            "ARTHUR_VOLUME_MOUNT": "/mnt/weights/",
            "ARTHUR_KMODEL_RELATIVE_PATH": "/custom/model.pth",
            "ARTHUR_VOICE_RELATIVE_PATH": "voice.pt",
        }
        self.assertEqual(arthur_kmodel_path(env), Path("/mnt/weights/custom/model.pth"))
        self.assertEqual(arthur_voice_pack_path(env), Path("/mnt/weights/voice.pt"))

    def test_defaults_do_not_double_the_leading_slash(self) -> None:
        self.assertEqual(
            arthur_kmodel_path({}), Path("/andrew-distill" + ARTHUR_KMODEL_PATH)
        )
        self.assertNotIn("//", str(arthur_kmodel_path({})))


class ArthurStyle(unittest.TestCase):
    def test_keeps_length_bucketed_lookup(self) -> None:
        # style.py imports torch. The pin itself is the source: Arthur is
        # named with George and Heart, and that branch returns None.
        style = (Path(__file__).resolve().parent / "style.py").read_text()
        self.assertIn("ARTHUR_VOICE_ID", style)
        self.assertIn(
            "if voice == GEORGE_VOICE_ID or voice == HEART_VOICE_ID or voice == ARTHUR_VOICE_ID:",
            style,
        )
        self.assertIn("return None", style)


if __name__ == "__main__":
    unittest.main()
