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

    def test_wall_once_preferred_over_caps(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "180"
        state = {
            "attempts": [now - 10, now - 5],
            "walls": {"abc": "attempted"},
        }
        ok, reason = self.m.gate_cooldown_and_caps(state, "abc", now=now)
        self.assertFalse(ok)
        # Prefer wall-once reason over cooldown/window when both apply.
        self.assertIn("already attempted", reason)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)

    def test_short_cooldown_between_attempts(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "180"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "2"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "6"
        # Recent success still blocks a *new* wall for the short gap.
        state = {
            "attempts": [now - 60],
            "last_ok_at": now - 60,
            "walls": {"old": "cleared"},
        }
        ok, reason = self.m.gate_cooldown_and_caps(state, "new-wall", now=now)
        self.assertFalse(ok)
        self.assertIn("cooldown after attempt", reason)
        # After 180s, new wall is allowed (window still has room).
        ok2, reason2 = self.m.gate_cooldown_and_caps(state, "new-wall", now=now + 181)
        self.assertTrue(ok2, reason2)
        # Fail-only legacy last_fail_at also counts when attempts empty.
        fail_only = {"attempts": [], "last_fail_at": now - 30, "walls": {}}
        ok3, reason3 = self.m.gate_cooldown_and_caps(fail_only, "new", now=now)
        self.assertFalse(ok3)
        self.assertIn("cooldown after attempt", reason3)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_window_cap_and_rolloff(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_S"] = "1800"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "2"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "6"
        os.environ.pop("SCRAPER_PX_X11_REPLAY_DAILY_CAP", None)
        # Two attempts inside the 30m window → blocked
        state = {"attempts": [now - 600, now - 60], "walls": {}}
        ok, reason = self.m.gate_cooldown_and_caps(state, "new", now=now)
        self.assertFalse(ok)
        self.assertIn("window_cap", reason)
        # Oldest rolls off past 30m → allowed again
        state_rolled = {"attempts": [now - 1801, now - 60], "walls": {}}
        ok2, reason2 = self.m.gate_cooldown_and_caps(state_rolled, "new", now=now)
        self.assertTrue(ok2, reason2)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_ceiling_cap_blocks_even_when_window_ok(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_S"] = "1800"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "2"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_S"] = "86400"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "6"
        os.environ.pop("SCRAPER_PX_X11_REPLAY_DAILY_CAP", None)
        # Only one in short window, but 6 within 24h → ceiling
        attempts = [now - 2000 - 3600 * i for i in range(6)]
        state = {"attempts": attempts, "walls": {}}
        ok, reason = self.m.gate_cooldown_and_caps(state, "new", now=now)
        self.assertFalse(ok)
        self.assertIn("ceiling_cap", reason)
        # One ages out of 24h → allowed
        attempts2 = [now - 86401] + [now - 2000 - 3600 * i for i in range(5)]
        ok2, reason2 = self.m.gate_cooldown_and_caps(
            {"attempts": attempts2, "walls": {}}, "new", now=now
        )
        self.assertTrue(ok2, reason2)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_migrate_legacy_daily_state(self):
        now = 1_700_000_000.0  # fixed epoch
        today = self.m.datetime.fromtimestamp(now, tz=self.m.timezone.utc).strftime("%Y-%m-%d")
        yesterday_ts = now - 86400
        yesterday = self.m.datetime.fromtimestamp(
            yesterday_ts, tz=self.m.timezone.utc
        ).strftime("%Y-%m-%d")
        with tempfile.TemporaryDirectory() as td:
            path = str(Path(td) / "x11-replay-state.json")
            Path(path).write_text(
                json.dumps(
                    {
                        "daily": {today: 1, yesterday: 2},
                        "walls": {"old": "failed"},
                        "last_fail_at": now - 90000,
                    }
                ),
                encoding="utf-8",
            )
            # Freeze "now" inside migrate via load → migrate_state uses time.time();
            # call migrate_state directly for deterministic assertions.
            raw = json.loads(Path(path).read_text(encoding="utf-8"))
            migrated = self.m.migrate_state(raw, now=now)
            self.assertTrue(migrated.get("_daily_migrated"))
            self.assertEqual(len(migrated["attempts"]), 3)
            self.assertEqual(migrated["walls"]["old"], "failed")
            # Today's synthetic attempt sits near now → counts in short window
            self.assertEqual(
                self.m.count_attempts_in_window(migrated["attempts"], now, 1800), 1
            )
            # Persist path: load_state should rewrite file with attempts[]
            # (use real clock; just ensure shape migration works on disk)
            Path(path).write_text(json.dumps(raw), encoding="utf-8")
            loaded = self.m.load_state(path)
            self.assertIsInstance(loaded.get("attempts"), list)
            disk = json.loads(Path(path).read_text(encoding="utf-8"))
            self.assertIsInstance(disk.get("attempts"), list)
            self.assertTrue(disk.get("_daily_migrated"))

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
