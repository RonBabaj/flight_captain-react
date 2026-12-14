#!/usr/bin/env python3
"""Unit tests for px-x11-hold-replay helpers (no X11 / no inject)."""
from __future__ import annotations

import importlib.util
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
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

    def test_geometry_abort_on_unpainted_px_widget(self):
        """WebGL-dead PX leaves #px-captcha with height 0 — do not burn Hold tries."""
        press = [720.0, 598.0]
        chrome = (1400, 900, 0, 0)
        box = {"x": 466, "y": 443, "w": 468, "h": 0}
        geo = self.m.geometry_ok(press, chrome, captcha_box=box)
        self.assertFalse(geo["ok"])
        self.assertTrue(any("px_captcha_box_height_too_small" in r for r in geo["reasons"]))

    def test_cleared_wall_never_retries(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        state = {
            "attempts": [now - 10],
            "walls": {"abc": {"status": "cleared", "attempts": 1, "last_at": now - 10}},
        }
        ok, reason = self.m.gate_cooldown_and_caps(state, "abc", now=now)
        self.assertFalse(ok)
        self.assertIn("cleared", reason)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)

    def test_same_wall_vs_new_wall_gap(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "180"
        os.environ["SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MIN_S"] = "5"
        os.environ["SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MAX_S"] = "10"
        os.environ["SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "9"
        # Same wall after a fail: short gap — blocked at +3s, allowed at +6s (>= min 5).
        same = {
            "attempts": [now - 3],
            "walls": {"w1": {"status": "failed", "attempts": 1, "last_at": now - 3}},
        }
        ok, reason = self.m.gate_cooldown_and_caps(same, "w1", now=now)
        self.assertFalse(ok)
        self.assertIn("same_wall_gap", reason)
        ok2, reason2 = self.m.gate_cooldown_and_caps(same, "w1", now=now + 3)
        self.assertTrue(ok2, reason2)
        # New wall after recent attempt: still needs 180s.
        state_new = {
            "attempts": [now - 60],
            "last_ok_at": now - 60,
            "walls": {"old": {"status": "cleared", "attempts": 1, "last_at": now - 60}},
        }
        ok3, reason3 = self.m.gate_cooldown_and_caps(state_new, "brand-new", now=now)
        self.assertFalse(ok3)
        self.assertIn("cooldown after attempt", reason3)
        ok4, reason4 = self.m.gate_cooldown_and_caps(state_new, "brand-new", now=now + 181)
        self.assertTrue(ok4, reason4)
        # choose_same_wall_gap_s stays in [5, 10]
        rng = __import__("random").Random(0)
        for _ in range(20):
            g = self.m.choose_same_wall_gap_s(rng=rng)
            self.assertGreaterEqual(g, 5.0)
            self.assertLessEqual(g, 10.0)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MIN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_SAME_WALL_GAP_MAX_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_wall_attempts_cap_at_three(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        os.environ["SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "9"
        state = {
            "attempts": [now - 10, now - 9, now - 8],
            "walls": {"w1": {"status": "failed", "attempts": 3, "last_at": now - 8}},
        }
        ok, reason = self.m.gate_cooldown_and_caps(state, "w1", now=now)
        self.assertFalse(ok)
        self.assertIn("attempts exhausted", reason)
        # Two used → third still allowed
        state2 = {
            "attempts": [now - 10, now - 9],
            "walls": {"w1": {"status": "failed", "attempts": 2, "last_at": now - 9}},
        }
        ok2, reason2 = self.m.gate_cooldown_and_caps(state2, "w1", now=now)
        self.assertTrue(ok2, reason2)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_window_ceiling_allow_full_wall_budget(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_S"] = "1800"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_S"] = "86400"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "9"
        os.environ.pop("SCRAPER_PX_X11_REPLAY_DAILY_CAP", None)
        # Two prior → third still fits window=3
        state = {"attempts": [now - 600, now - 300], "walls": {}}
        ok, reason = self.m.gate_cooldown_and_caps(state, "new", now=now)
        self.assertTrue(ok, reason)
        # Three prior → window blocks
        state3 = {"attempts": [now - 600, now - 300, now - 60], "walls": {}}
        ok3, reason3 = self.m.gate_cooldown_and_caps(state3, "new", now=now)
        self.assertFalse(ok3)
        self.assertIn("window_cap", reason3)
        # Ceiling 9: nine in 24h blocks even with room in a fresh short window spacing
        attempts = [now - 2000 - 3600 * i for i in range(9)]
        ok9, reason9 = self.m.gate_cooldown_and_caps(
            {"attempts": attempts, "walls": {}}, "new", now=now
        )
        self.assertFalse(ok9)
        self.assertIn("ceiling_cap", reason9)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)

    def test_post_restart_reserve_bypasses_ceiling(self):
        now = 1_700_000_000.0
        os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_S"] = "1800"
        os.environ["SCRAPER_PX_X11_REPLAY_WINDOW_CAP"] = "3"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_S"] = "86400"
        os.environ["SCRAPER_PX_X11_REPLAY_CEILING_CAP"] = "9"
        os.environ["SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS"] = "3"
        os.environ.pop("SCRAPER_PX_X11_REPLAY_DAILY_CAP", None)
        attempts = [now - 2000 - 3600 * i for i in range(9)]
        with tempfile.TemporaryDirectory() as td:
            stamp = Path(td) / "chrome-restarted-at"
            # Restart just before now — reserve should open.
            stamp.write_text(
                datetime.fromtimestamp(now - 30, tz=timezone.utc).isoformat(),
                encoding="utf-8",
            )
            os.environ["SCRAPER_CHROME_RESTARTED_AT"] = str(stamp)
            ok, reason = self.m.gate_cooldown_and_caps(
                {"attempts": attempts, "walls": {}}, "post-restart-wall", now=now
            )
            self.assertTrue(ok, reason)
            self.assertIn("post_restart_reserve", reason)
            # After wall budget of attempts since restart, reserve is spent.
            since = [now - 10, now - 5, now - 1]
            ok2, reason2 = self.m.gate_cooldown_and_caps(
                {"attempts": attempts + since, "walls": {}},
                "post-restart-wall",
                now=now,
            )
            self.assertFalse(ok2)
            self.assertTrue(
                "ceiling_cap" in reason2 or "window_cap" in reason2,
                reason2,
            )
            os.environ.pop("SCRAPER_CHROME_RESTARTED_AT", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WINDOW_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_S", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_CEILING_CAP", None)
        os.environ.pop("SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS", None)

    def test_migrate_legacy_daily_and_oneshot_walls(self):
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
                        "walls": {"old": "failed", "done": "cleared"},
                        "last_fail_at": now - 90000,
                    }
                ),
                encoding="utf-8",
            )
            raw = json.loads(Path(path).read_text(encoding="utf-8"))
            migrated = self.m.migrate_state(raw, now=now)
            self.assertTrue(migrated.get("_daily_migrated"))
            self.assertTrue(migrated.get("_walls_migrated"))
            self.assertEqual(len(migrated["attempts"]), 3)
            self.assertEqual(migrated["walls"]["old"]["status"], "failed")
            self.assertEqual(migrated["walls"]["old"]["attempts"], 1)
            self.assertEqual(migrated["walls"]["done"]["status"], "cleared")
            self.assertEqual(migrated["walls"]["done"]["attempts"], 1)
            self.assertEqual(
                self.m.count_attempts_in_window(migrated["attempts"], now, 1800), 1
            )
            # Failed legacy wall with 1 attempt can still retry under cap=3
            os.environ["SCRAPER_PX_X11_REPLAY_COOLDOWN_S"] = "0"
            os.environ["SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS"] = "3"
            ok, reason = self.m.gate_cooldown_and_caps(migrated, "old", now=now)
            self.assertTrue(ok, reason)
            os.environ.pop("SCRAPER_PX_X11_REPLAY_COOLDOWN_S", None)
            os.environ.pop("SCRAPER_PX_X11_REPLAY_WALL_ATTEMPTS", None)
            Path(path).write_text(json.dumps(raw), encoding="utf-8")
            loaded = self.m.load_state(path)
            self.assertIsInstance(loaded.get("attempts"), list)
            disk = json.loads(Path(path).read_text(encoding="utf-8"))
            self.assertIsInstance(disk.get("attempts"), list)
            self.assertIsInstance(disk["walls"]["old"], dict)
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

    def test_decide_search_busy_gate_allows_hold_on_live_captcha(self):
        # Deadlock fix: scrape waits for Hold while holding search-busy + captcha-v2.
        self.assertEqual(
            self.m.decide_search_busy_gate(busy=False, captcha_up=False),
            "proceed",
        )
        self.assertEqual(
            self.m.decide_search_busy_gate(busy=False, captcha_up=True),
            "proceed",
        )
        self.assertEqual(
            self.m.decide_search_busy_gate(busy=True, captcha_up=True),
            "proceed_busy_with_captcha",
        )
        self.assertEqual(
            self.m.decide_search_busy_gate(busy=True, captcha_up=False),
            "wait_idle",
        )

    def test_write_sky_quiet_extends_and_never_shortens(self):
        with tempfile.TemporaryDirectory() as td:
            quiet = str(Path(td) / "sky-quiet-until")
            gen = str(Path(td) / "sky-wall-cleared-gen")
            block = str(Path(td) / "sky-block-until")
            os.environ["SCRAPER_SKY_QUIET_UNTIL"] = quiet
            os.environ["SCRAPER_SKY_WALL_CLEARED_GEN"] = gen
            os.environ["SCRAPER_SKY_BLOCK_UNTIL"] = block
            os.environ["SCRAPER_SKY_POST_CLEAR_QUIET_MS"] = "60000"
            os.environ["SCRAPER_SKY_PX_BURN_COOLDOWN_MS"] = "120000"
            ok, msg = self.m.write_sky_quiet("exhaust")
            self.assertTrue(ok, msg)
            first_line = Path(quiet).read_text(encoding="utf-8").strip()
            first = int(first_line.split()[0])
            self.assertIn("exhaust", first_line)
            self.assertFalse(Path(gen).exists(), "exhaust must not stamp wall-cleared-gen")
            block_raw = Path(block).read_text(encoding="utf-8").strip()
            self.assertGreater(int(float(block_raw.split()[0])), 0, "exhaust must stamp sky-block-until")
            # Pretend a longer quiet already exists — must not shrink.
            Path(quiet).write_text(f"{first + 120_000}\n", encoding="utf-8")
            ok2, _ = self.m.write_sky_quiet("exhaust")
            self.assertTrue(ok2)
            second = int(Path(quiet).read_text(encoding="utf-8").strip().split()[0])
            self.assertGreaterEqual(second, first + 120_000)
            ok3, _ = self.m.write_sky_quiet("post-clear")
            self.assertTrue(ok3)
            self.assertTrue(Path(gen).exists(), "post-clear must stamp wall-cleared-gen")
            os.environ.pop("SCRAPER_SKY_QUIET_UNTIL", None)
            os.environ.pop("SCRAPER_SKY_WALL_CLEARED_GEN", None)
            os.environ.pop("SCRAPER_SKY_BLOCK_UNTIL", None)
            os.environ.pop("SCRAPER_SKY_POST_CLEAR_QUIET_MS", None)
            os.environ.pop("SCRAPER_SKY_PX_BURN_COOLDOWN_MS", None)

    def test_quiet_ms_for_reason_burn_vs_post_clear(self):
        os.environ["SCRAPER_SKY_POST_CLEAR_QUIET_MS"] = "60000"
        os.environ["SCRAPER_SKY_PX_BURN_COOLDOWN_MS"] = "9000000"
        self.assertEqual(self.m.quiet_ms_for_reason("post-clear"), 60000)
        self.assertEqual(self.m.quiet_ms_for_reason("exhaust"), 9000000)
        self.assertEqual(self.m.quiet_ms_for_reason("burn"), 9000000)
        os.environ.pop("SCRAPER_SKY_POST_CLEAR_QUIET_MS", None)
        os.environ.pop("SCRAPER_SKY_PX_BURN_COOLDOWN_MS", None)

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

    def test_thin_approach_keeps_press_and_shortens_path(self):
        steps = [("move", i * 20, i, i) for i in range(40)]
        steps.append(("down", 900, 720, 598))
        steps.append(("up", 8523, 720, 598))
        thin = self.m.thin_approach_steps(steps, max_points=6)
        self.assertLessEqual(sum(1 for s in thin if s[0] != "up"), 6)
        self.assertEqual(thin[-2][0], "down")
        self.assertEqual(thin[-1][0], "up")
        self.assertEqual(thin[-2][2:], (720, 598))

    def test_approach_timing_rejects_x_stall(self):
        self.assertTrue(self.m.approach_timing_faithful(1100, 981))
        self.assertTrue(self.m.approach_timing_faithful(2000, 981))
        # 2026-12-13 23:50Z PASS cleared at 9505ms / 981ms.
        self.assertTrue(self.m.approach_timing_faithful(9505, 981))
        # 2026-12-14 stall: 981ms plan stretched to 22s and the wall stayed up.
        self.assertFalse(self.m.approach_timing_faithful(22499, 981))
        self.assertFalse(self.m.approach_timing_faithful(400, 981))
        self.assertFalse(self.m.approach_timing_faithful(None, 981))

    def test_sigstop_pids_exclude_facebook_chrome(self):
        # Pure split: ollama may be frozen; FB Chrome must not be (shared DISPLAY).
        self.assertEqual(self.m._hold_pause_pids.__doc__.split("\n")[0].startswith("PIDs to SIGSTOP"), True)
        with open(self.m.__file__, encoding="utf-8") as fh:
            src = fh.read()
        pause = src.split("def _hold_pause_pids", 1)[1].split("def _renice_pids", 1)[0]
        self.assertNotIn("_fb_monitor_chrome_pids", pause)
        self.assertIn("_ollama_llama_pids", pause)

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

    def test_focus_flight_chrome_never_uses_tail_last_facebook(self):
        """Focus must target Flight wid even when Facebook would be search|tail -1."""
        windows = [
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
        calls = []

        def fake_snapshot(_display):
            return windows

        def fake_check_call(cmd, env=None):  # noqa: ARG001
            calls.append(list(cmd))

        def fake_check_output(cmd, env=None, text=False):  # noqa: ARG001
            if cmd[:2] == ["xdotool", "getwindowfocus"]:
                return "16777218"
            raise AssertionError(f"unexpected check_output {cmd}")

        self.m._xdotool_window_snapshot = fake_snapshot
        self.m.subprocess.check_call = fake_check_call
        self.m.subprocess.check_output = fake_check_output
        wid = self.m.focus_flight_chrome(":99")
        self.assertEqual(wid, "16777218")
        activated = [c for c in calls if c[1] == "windowactivate"]
        self.assertTrue(activated, calls)
        for c in activated:
            self.assertEqual(c[-1], "16777218")
            self.assertNotEqual(c[-1], "2097154")

    def test_chrome_cold_remaining_ms_iso_and_epoch(self):
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as td:
            p = Path(td) / "chrome-restarted-at"
            os.environ["SCRAPER_CHROME_RESTARTED_AT"] = str(p)
            os.environ["SCRAPER_CHROME_COLD_MS"] = "900000"
            # Fresh ISO restart → cold remaining > 0
            p.write_text(datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S+00:00") + "\n")
            left = self.m.chrome_cold_remaining_ms()
            self.assertGreater(left, 800000)
            self.assertLessEqual(left, 900000)
            # Ancient epoch ms → cold expired
            p.write_text("1000000000000\n")
            self.assertEqual(self.m.chrome_cold_remaining_ms(), 0)

    def test_ensure_captcha_document_focus_retries_until_has_focus(self):
        calls = {"n": 0}
        orig_activate = self.m.activate_tab
        orig_focus = self.m.focus_flight_chrome
        orig_doc = self.m.captcha_document_focus
        orig_sleep = self.m.time.sleep

        def fake_activate(cdp, tab_id):  # noqa: ARG001
            calls["n"] += 1

        def fake_focus(display, wid=None):  # noqa: ARG001
            return wid or "1"

        def fake_doc_focus(cdp):  # noqa: ARG001
            # Fail once, then succeed — mirrors cold-restart blur then settle.
            if calls["n"] < 2:
                return {"ok": True, "hasFocus": False, "visibilityState": "visible"}
            return {"ok": True, "hasFocus": True, "visibilityState": "visible", "hasPx": True}

        try:
            self.m.activate_tab = fake_activate
            self.m.focus_flight_chrome = fake_focus
            self.m.captcha_document_focus = fake_doc_focus
            self.m.time.sleep = lambda _s: None
            out = self.m.ensure_captcha_document_focus(
                "http://cdp", "tab1", ":99", "16777218", attempts=3
            )
            self.assertTrue(out.get("hasFocus"))
            self.assertGreaterEqual(calls["n"], 2)
        finally:
            self.m.activate_tab = orig_activate
            self.m.focus_flight_chrome = orig_focus
            self.m.captcha_document_focus = orig_doc
            self.m.time.sleep = orig_sleep

    def test_focus_err_is_cdp_hang(self):
        self.assertTrue(self.m._focus_err_is_cdp_hang({"ok": False, "cdp_hang": True}))
        self.assertTrue(self.m._focus_err_is_cdp_hang({"ok": False, "err": "timeout"}))
        self.assertTrue(
            self.m._focus_err_is_cdp_hang({"ok": False, "err": "TimeoutExpired: timed out"})
        )
        self.assertFalse(self.m._focus_err_is_cdp_hang({"ok": True, "hasFocus": True}))
        self.assertFalse(self.m._focus_err_is_cdp_hang({"ok": False, "reason": "captcha_tabs=0"}))

    def test_ensure_focus_aborts_on_cdp_hang(self):
        calls = {"n": 0}
        orig_activate = self.m.activate_tab
        orig_focus = self.m.focus_flight_chrome
        orig_doc = self.m.captcha_document_focus
        orig_sleep = self.m.time.sleep

        def fake_activate(cdp, tab_id):  # noqa: ARG001
            calls["n"] += 1

        def fake_focus(display, wid=None):  # noqa: ARG001
            return wid or "1"

        def fake_doc_focus(cdp):  # noqa: ARG001
            return {"ok": False, "cdp_hang": True, "err": "timeout"}

        orig_click = self.m._xdotool_click_content
        try:
            self.m.activate_tab = fake_activate
            self.m.focus_flight_chrome = fake_focus
            self.m.captcha_document_focus = fake_doc_focus
            self.m._xdotool_click_content = lambda *a, **k: None
            self.m.time.sleep = lambda _s: None
            out = self.m.ensure_captcha_document_focus(
                "http://cdp", "tab1", ":99", "16777218", attempts=3
            )
            self.assertTrue(out.get("cdp_hang"))
            # Must not burn all 3 attempts when CDP is hung.
            self.assertEqual(calls["n"], 1)
        finally:
            self.m.activate_tab = orig_activate
            self.m.focus_flight_chrome = orig_focus
            self.m.captcha_document_focus = orig_doc
            self.m._xdotool_click_content = orig_click
            self.m.time.sleep = orig_sleep


if __name__ == "__main__":
    unittest.main()
