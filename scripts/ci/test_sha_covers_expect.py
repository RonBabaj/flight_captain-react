#!/usr/bin/env python3
"""Unit tests for sha_covers_expect (no network required for prefix/exact)."""
from __future__ import annotations

import importlib.util
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent
MOD_PATH = ROOT / "sha_covers_expect.py"


def load_mod():
    spec = importlib.util.spec_from_file_location("sha_covers_expect", MOD_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class TestShaCoversExpect(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_mod()

    def test_exact_match(self):
        ok, msg = self.m.covers("abc123", "abc123", "o/r")
        self.assertTrue(ok, msg)

    def test_prefix_match(self):
        full = "9a780a444c843ced3ac78ecadf37bad61149e249"
        ok, msg = self.m.covers(full, full[:12], "o/r")
        self.assertTrue(ok, msg)

    def test_compare_ahead_is_cover(self):
        with mock.patch("urllib.request.urlopen") as urlopen:
            resp = mock.MagicMock()
            resp.__enter__.return_value = resp
            resp.read.return_value = b'{"status":"ahead"}'
            # json.load reads from the context manager as a file-like
            import io

            resp = mock.MagicMock()
            cm = mock.MagicMock()
            cm.__enter__.return_value = io.BytesIO(b'{"status":"ahead"}')
            cm.__exit__.return_value = False
            urlopen.return_value = cm
            ok, msg = self.m.covers("aaaa", "bbbbbbbbbbbb", "o/r")
            self.assertTrue(ok, msg)
            self.assertIn("ahead", msg)

    def test_compare_behind_is_not_cover(self):
        import io

        with mock.patch("urllib.request.urlopen") as urlopen:
            cm = mock.MagicMock()
            cm.__enter__.return_value = io.BytesIO(b'{"status":"behind"}')
            cm.__exit__.return_value = False
            urlopen.return_value = cm
            with mock.patch("subprocess.run") as run:
                run.return_value = mock.Mock(returncode=1)
                ok, msg = self.m.covers("aaaa", "bbbbbbbbbbbb", "o/r")
                self.assertFalse(ok, msg)


if __name__ == "__main__":
    unittest.main()
