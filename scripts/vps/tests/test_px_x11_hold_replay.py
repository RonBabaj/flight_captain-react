#!/usr/bin/env python3
"""Unit tests for px-x11-hold-replay helpers (no X11 / no inject)."""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
MOD_PATH = ROOT / "px-x11-hold-replay.py"
FIXTURE = ROOT / "fixtures" / "tiny-xi2-hold.xi2.txt"


def load_mod():
    spec = importlib.util.spec_from_file_location("px_x11_hold_replay", MOD_PATH)
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    spec.loader.exec_module(mod)
    return mod


class TestPxX11HoldReplay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.m = load_mod()

    def test_parse_and_plan_uses_valuators_when_root_stale(self):
        events = self.m.parse_sanitized(str(FIXTURE))
        plan = self.m.build_plan(events)
        self.assertEqual(plan["n_down"], 1)
        self.assertEqual(plan["n_up"], 1)
        self.assertEqual(plan["press"], [720.0, 598.0])
        self.assertEqual(plan["approach_ms"], 900)  # 1900-1000
        self.assertEqual(plan["hold_ms"], 7623)  # 9523-1900
        # First absolute move should be 800/700 not a stale dual-stream ghost.
        self.assertEqual(plan["steps"][0][2:], [800.0, 700.0])
        # Stale device-4 root at t=1050 should become 750/650 via valuators.
        self.assertIn([750.0, 650.0], [s[2:] for s in plan["steps"] if s[0] == "move"])

    def test_geometry_hit_with_toolbar_offset(self):
        press = [720.0, 598.0]
        chrome = (1400, 900, 0, 0)
        box = {"x": 466, "y": 443, "w": 468, "h": 102}
        geo = self.m.geometry_ok(press, chrome, captcha_box=box, toolbar_guess=87)
        self.assertTrue(geo["ok"], geo)
        self.assertTrue(geo["captcha_hit"])

    def test_geometry_abort_on_far_miss(self):
        press = [100.0, 100.0]
        chrome = (1400, 900, 0, 0)
        box = {"x": 466, "y": 443, "w": 468, "h": 102}
        geo = self.m.geometry_ok(press, chrome, captcha_box=box)
        self.assertFalse(geo["ok"])
        self.assertIn("press_misses_px_captcha_box", geo["reasons"])

    def test_daily_cap_and_wall_once(self):
        state = {"daily": {self.m.utc_day(): 4}, "walls": {"abc": "attempted"}}
        ok, reason = self.m.gate_cooldown_and_caps(state, "abc")
        self.assertFalse(ok)
        # Prefer wall-once reason over daily_cap when both apply.
        self.assertIn("already attempted", reason)
        # New wall, daily exhausted (default cap is 4)
        ok2, reason2 = self.m.gate_cooldown_and_caps(
            {"daily": {self.m.utc_day(): 4}, "walls": {}}, "new"
        )
        self.assertFalse(ok2)
        self.assertIn("daily_cap", reason2)

    def test_search_busy_flag(self):
        with tempfile.TemporaryDirectory() as td:
            busy = str(Path(td) / "search-busy")
            os.environ["SCRAPER_SEARCH_BUSY_FLAG"] = busy
            self.assertFalse(self.m.is_search_busy())
            Path(busy).write_text("1\n", encoding="utf-8")
            self.assertTrue(self.m.is_search_busy())
            Path(busy).unlink()
            self.assertFalse(self.m.is_search_busy())
            # Wait returns immediately when idle
            ok, reason = self.m.wait_for_search_idle(timeout_s=1, poll_s=0.1)
            self.assertTrue(ok)
            self.assertEqual(reason, "idle")
            Path(busy).write_text("1\n", encoding="utf-8")
            ok2, reason2 = self.m.wait_for_search_idle(timeout_s=0.4, poll_s=0.1)
            self.assertFalse(ok2)
            self.assertIn("search_busy timeout", reason2)
            os.environ.pop("SCRAPER_SEARCH_BUSY_FLAG", None)

    def test_lock_exclusive(self):
        with tempfile.TemporaryDirectory() as td:
            lock = str(Path(td) / "replay.lock")
            self.assertTrue(self.m.acquire_lock(lock, "a\n"))
            self.assertFalse(self.m.acquire_lock(lock, "b\n"))
            self.m.release_lock(lock)
            self.assertTrue(self.m.acquire_lock(lock, "c\n"))

    def test_gate_enabled_default_off(self):
        os.environ.pop("SCRAPER_PX_X11_REPLAY", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_KILL", None)
        os.environ["SCRAPER_PX_SOLVE_ATTEMPTS"] = "0"
        ok, reason = self.m.gate_enabled(require_flag=True)
        self.assertFalse(ok)
        self.assertIn("disabled", reason)
        ok2, _ = self.m.gate_enabled(require_flag=False)
        self.assertTrue(ok2)
        os.environ["SCRAPER_PX_X11_REPLAY_KILL"] = "1"
        ok3, reason3 = self.m.gate_enabled(require_flag=False)
        self.assertFalse(ok3)
        self.assertIn("kill_switch", reason3)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_KILL", None)

    def test_refuses_sync_in_xdotool_helper(self):
        with self.assertRaises(RuntimeError):
            self.m.xdotool("mousemove", "--sync", 1, 2, display=":99")

    def test_pick_flight_chrome_not_facebook(self):
        windows = [
            {"wid": "1", "title": "google-chrome-stable", "w": 10, "h": 10, "x": 10, "y": 10},
            {
                "wid": "16777218",
                "title": "Skyscanner - Google Chrome",
                "w": 1400,
                "h": 900,
                "x": 0,
                "y": 0,
            },
            {
                "wid": "2097154",
                "title": "Facebook - Google Chrome",
                "w": 945,
                "h": 1080,
                "x": 1450,
                "y": 0,
            },
        ]
        self.assertEqual(self.m.pick_flight_chrome_wid(windows), "16777218")
        # last-id trap from trial 3
        self.assertNotEqual(self.m.pick_flight_chrome_wid(windows), "2097154")


if __name__ == "__main__":
    unittest.main()
